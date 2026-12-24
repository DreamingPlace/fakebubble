import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import { WebCloudBudgetClient, type WebBudgetRPC } from '../../../../apps/server/cloudflare/web-budget-client.ts';
import { installCost66 } from '../../../../apps/server/budget/web-cost66-schema.ts';
import { installCost66b, pendingSettlements } from '../../../../apps/server/budget/web-cost66b-schema.ts';
import { WEB_REQUEUE_LIMIT } from '../../../../apps/server/budget/web-dispatch-ledger.ts';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import type { WebRuntimeStore as WebStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { cloudBudget } from '../../fixtures/cloud-budget.ts';
import { modelFixture } from '../../fixtures/model-choice.ts';

type Phase = 'draft' | 'review' | 'speech';
/**
 * Where the process dies: its shared reserve request is lost before, or answered after, it reached the budget; `reuse` is the read of
 * a reservation that an earlier restart left; `sent` is the provider call itself.
 */
type Crash = `${'before' | 'after' | 'reuse'}-${Phase}` | 'sent';

/**
 * One reply on production's path (one generation call for draft and review), the real local ledgers and the real shared budget. The
 * process can die at a shared reserve: the stage then hangs there for ever, and `restart` starts a new process on the same database.
 */
function replies(t: TestContext, options: { rateLimited?: boolean } = {}) {
  // A dead process keeps its lease timers: when the test is over its hanging stages end, before the database closes.
  const hanging: (() => void)[] = [];
  const settled = () => new Promise((resolve) => setTimeout(resolve, 10));
  t.after(async () => {
    for (const end of hanging) end();
    await settled();
  });
  const f = modelFixture(t, {
    singleCall: true,
    fetch: async (call, _n, request) => {
      if (crash === 'sent') await died();
      if (options.rateLimited) return new Response('{}', { status: 429 });
      return Response.json(
        call.tool === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request),
      );
    },
  });
  installCost66(f.store);
  installCost66b(f.store);
  const shared = cloudBudget(f.clock);
  const log: string[] = [];
  let crash: Crash | null = null;
  let late = () => {};
  const died = () => {
    crash = null;
    return new Promise<never>((_, reject) => hanging.push(() => reject(new Error('PROCESS_DIED'))));
  };
  const phaseOf = (id: string) => (JSON.parse(id) as string[])[2] as Phase;
  const rpc: WebBudgetRPC = {
    read: async (id, fingerprint) => {
      if (crash === `reuse-${phaseOf(id)}`) await died();
      log.push(`read:${phaseOf(id)}`);
      return shared.read(id, fingerprint);
    },
    reserve: async (id, provider, fingerprint, micros) => {
      if (crash === `before-${phaseOf(id)}`) {
        late = () => shared.reserve(id, provider, fingerprint, micros);
        await died();
      }
      shared.reserve(id, provider, fingerprint, micros);
      log.push(`reserve:${phaseOf(id)}`);
      if (crash === `after-${phaseOf(id)}`) await died();
    },
    settle: async (id, fingerprint, micros, receipt) => {
      const open = shared.read(id, fingerprint)?.charged_micros === null;
      shared.settle(id, fingerprint, micros, receipt);
      if (open) log.push(`settle:${phaseOf(id)}:${micros === 0 ? 'zero' : 'billed'}`);
    },
  };
  let runner = f.runnerWith(new WebCloudBudgetClient(rpc));
  const start = () =>
    new WebProviderExecutor(f.store as unknown as WebStore, f.clock, runner, {
      hold: () => {},
      settled: async () => {},
    });
  let executor = start();
  f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  const pass = async (ms = 1_000) => {
    executor.managedPass('unsent-restart');
    await settled();
    f.advance(ms);
  };
  return {
    f,
    log,
    pass,
    /** The reserve request that was lost with the process reaches the budget after all. */
    lateReserve: () => late(),
    cancel: () => executor.cancelManaged('operation', 'principal'),
    /** Runs the next stage until the process dies at `at`. */
    async dieAt(at: Crash) {
      crash = at;
      for (let i = 0; crash && i < 6; i++) await pass();
      assert.equal(crash, null, `the process reached ${at}`);
    },
    /** A new process on the same database, once the old one's lease has run out. */
    async restart() {
      runner = f.runnerWith(new WebCloudBudgetClient(rpc));
      executor = start();
      f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
      await settled();
    },
    async until(status: string, limit = 12) {
      for (let i = 0; f.status() !== status && i < limit; i++) await pass();
      assert.equal(f.status(), status);
      await pass();
    },
    attempts: () =>
      f
        .all<{ phase: string; state: string; outcome: string | null }>(
          "SELECT phase,state,outcome FROM web_provider_attempts WHERE operation_id='operation' ORDER BY phase,ordinal",
        )
        .map((row) => `${row.phase}:${row.outcome ?? row.state}`),
    pending: () => pendingSettlements(f.store)!.map((key) => key.phase),
    newPolicy: (policyHash: string) => Object.assign((runner as unknown as { text: object }).text, { policyHash }),
    /** What is still held anywhere: the provider ledger's money, the running slots and the shared budget. */
    held: () => ({
      money: f.get<{ n: number }>('SELECT sum(held_micros) n FROM web_provider_spending')!.n,
      slots: f.get<{ n: number }>('SELECT sum(reserved) n FROM web_external_budgets')!.n,
      shared: shared.summary().reduce((sum, row) => sum + row.heldMicros, 0),
    }),
    spent: () => ({
      local: f.get<{ n: number }>('SELECT sum(spent_micros) n FROM web_provider_spending')!.n,
      shared: shared.summary().reduce((sum, row) => sum + row.spentMicros, 0),
    }),
    count: (entry: string) => log.filter((line) => line === entry).length,
  };
}
const NOTHING = { money: 0, slots: 0, shared: 0 };
const UNSENT = ['draft:not_dispatched', 'review:not_dispatched'];

for (const at of ['before-draft', 'after-draft', 'before-review', 'after-review'] as const)
  test(`a restart ${at.replace('-', ' the shared reserve of the ')}: the text is reserved again and sent once, and the reply is published`, async (t) => {
    const r = replies(t);
    await r.dieAt(at);
    assert.deepEqual(r.attempts(), ['draft:not_sent', 'review:not_sent']);
    assert.equal(r.f.calls.length, 0, 'nothing was sent');
    await r.restart();
    await r.until('published');
    assert.equal(r.f.calls.length, 2, 'one draft and one review call');
    for (const phase of ['draft', 'review'])
      assert.equal(r.count(`reserve:${phase}`), 1, `${phase}: the reservation the restart left is used, not doubled`);
    assert.deepEqual(r.held(), NOTHING);
    assert.equal(r.spent().shared, r.spent().local);
  });

/** While it exists no text stage can be claimed: a re-queued reply stays in the queue. */
const CLAIM_FAULT = `CREATE TRIGGER claim_fault BEFORE UPDATE OF status ON web_operations WHEN NEW.status='text_running'
  BEGIN SELECT RAISE(ABORT,'CLAIM_STORAGE_FAULT'); END`;

/** Every way a reply can end after a restart found its calls reserved and never sent. */
const ENDS: Record<string, (r: ReturnType<typeof replies>) => Promise<void>> = {
  'the deadline passed before the restart': async (r) => {
    r.f.advance(WEB_LIMITS.operationDeadlineMs);
    await r.restart();
    await r.until('failed');
  },
  'the restarts used up the re-queue bound': async (r) => {
    for (let i = 0; i < WEB_REQUEUE_LIMIT; i++) {
      await r.restart();
      await r.dieAt('reuse-draft');
    }
    await r.restart();
    await r.until('failed');
  },
  'the player cancels once the reply is queued again': async (r) => {
    await r.restart();
    r.f.store.db.exec(CLAIM_FAULT);
    await r.pass();
    assert.deepEqual([r.f.status(), r.attempts()], ['queued', UNSENT]);
    assert.deepEqual([r.held().money, r.held().slots], [0, 0]);
    r.cancel();
    await r.pass();
    assert.equal(r.f.status(), 'cancelled');
  },
};
for (const [name, end] of Object.entries(ENDS))
  for (const at of ['after-draft', 'after-review'] as const)
    test(`${name}, died ${at}: hold, slots and reservations come back once, nothing is sent`, async (t) => {
      const r = replies(t);
      await r.dieAt(at);
      assert.ok(r.held().money > 0 && r.held().shared > 0);
      await end(r);
      assert.equal(r.f.calls.length, 0, 'nothing was sent');
      assert.deepEqual(r.attempts(), UNSENT);
      assert.deepEqual(r.held(), NOTHING);
      const settled = at === 'after-draft' ? ['settle:draft:zero'] : ['settle:draft:zero', 'settle:review:zero'];
      assert.deepEqual(r.log.filter((line) => line.startsWith('settle')).sort(), settled);
      // Nothing comes back twice, whatever runs again.
      await r.restart();
      await r.pass();
      assert.deepEqual(r.held(), NOTHING);
      assert.deepEqual(r.log.filter((line) => line.startsWith('settle')).sort(), settled);
      assert.deepEqual(r.spent(), { local: 0, shared: 0 });
    });

test('a call that was sent when the process died is UNKNOWN: held, never sent again, never given back', async (t) => {
  const r = replies(t);
  await r.dieAt('sent');
  assert.deepEqual(r.attempts(), ['draft:sent', 'review:sent']);
  const before = r.held();
  await r.restart();
  await r.until('failed');
  await r.restart();
  await r.pass();
  assert.equal(r.f.calls.length, 1, 'the lost call only');
  assert.deepEqual(r.attempts(), ['draft:unknown', 'review:unknown']);
  assert.deepEqual(r.held(), { ...before, slots: 0 }, 'the money stays held, the running slots are free');
  assert.deepEqual(r.log, ['reserve:draft', 'reserve:review'], 'nothing is settled');
});

test('a reserve still on its way when its reply ends: no start reads it for 10 minutes, then one read settles it at zero, or marks it if it never landed', async (t) => {
  for (const lands of [true, false]) {
    const r = replies(t);
    await r.dieAt('before-review');
    r.f.advance(WEB_LIMITS.operationDeadlineMs);
    await r.restart();
    await r.until('failed');
    assert.deepEqual(r.held(), NOTHING);
    assert.deepEqual(r.pending(), ['review'], 'the reservation may still be on its way');
    if (lands) {
      r.lateReserve();
      assert.ok(r.held().shared > 0);
    }
    const reads = r.count('read:review');
    await r.restart();
    assert.deepEqual([r.count('read:review'), r.pending()], [reads, ['review']], 'a start does not ask again yet');
    r.f.advance(10 * 60_000);
    for (let i = 0; i < 2; i++) {
      await r.restart();
      assert.deepEqual(r.held(), NOTHING);
      assert.deepEqual(r.pending(), []);
    }
    assert.equal(r.count('settle:review:zero'), lands ? 1 : 0);
    // Settling reads the entry again before it writes.
    assert.equal(r.count('read:review') - reads, lands ? 2 : 1);
  }
});

test('a changed request does not use the reservation of the one before: nothing is sent and everything comes back', async (t) => {
  const r = replies(t);
  await r.dieAt('after-review');
  // The new version of the generation Worker writes with another prompt policy.
  r.newPolicy('f'.repeat(64));
  await r.restart();
  await r.until('failed');
  assert.equal(r.f.calls.length, 0);
  assert.deepEqual(r.held(), NOTHING);
  assert.equal(r.count('settle:draft:zero') + r.count('settle:review:zero'), 2);
});

test('voice: a clip reserved and never sent is reserved again and spoken once; published as text instead, its reservation comes back', async (t) => {
  for (const spoken of [true, false]) {
    const r = replies(t);
    await r.dieAt('after-speech');
    assert.equal(r.attempts().at(-1), 'speech:not_sent');
    await r.restart();
    if (!spoken) r.f.store.db.exec(CLAIM_FAULT.replace('text_running', 'audio_running'));
    await r.until('published', 30);
    assert.equal(r.count('reserve:speech'), 1);
    assert.equal(r.attempts().at(-1), spoken ? 'speech:succeeded' : 'speech:not_dispatched');
    assert.equal(r.count(spoken ? 'settle:speech:billed' : 'settle:speech:zero'), 1);
    assert.deepEqual(r.held(), NOTHING);
    assert.equal(r.spent().shared, r.spent().local);
  }
});

test('a reply that ends while its call waits to be sent again after HTTP 429 gives everything back once', async (t) => {
  const r = replies(t, { rateLimited: true });
  await r.pass();
  await r.pass(0);
  assert.equal(r.f.status(), 'queued');
  assert.ok(r.attempts().includes('draft:not_sent'));
  r.cancel();
  await r.pass();
  await r.restart();
  assert.deepEqual(r.held(), NOTHING);
  assert.deepEqual(r.spent(), { local: 0, shared: 0 });
});

test('a reply that ended before its never-sent calls were released gives them back once, at the next pass and start', async (t) => {
  const r = replies(t);
  await r.dieAt('after-review');
  // What an older version left: the reply over, its running slots back, the attempts still waiting to be sent.
  r.f.store.run(
    `UPDATE web_operations SET status='failed',quota_state='released',stage_version=stage_version+1,lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,
    lease_expires_at=NULL`,
  );
  r.f.store.run(
    "UPDATE web_external_attempts SET dispatch_state='known',outcome='not_dispatched',settled_at=created_at",
  );
  r.f.store.run('UPDATE web_external_budgets SET reserved=0');
  await r.restart();
  await r.pass();
  assert.deepEqual([r.held().money, r.attempts()], [0, UNSENT]);
  r.f.advance(10 * 60_000);
  await r.restart();
  assert.deepEqual(r.held(), NOTHING);
  assert.equal(r.f.calls.length, 0);
});

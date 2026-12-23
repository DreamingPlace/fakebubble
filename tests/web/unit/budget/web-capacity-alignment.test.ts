import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import { parseWebConcurrency } from '../../../../config/web-concurrency.ts';
import { installWebByok } from '../../../../apps/server/byok/web-byok-schema.ts';
import { WebDispatchLedger } from '../../../../apps/server/budget/web-dispatch-ledger.ts';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import type { WebRuntimeStore as WebStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { modelFixture, NOW } from '../../fixtures/model-choice.ts';

/**
 * The stored provider limits (web_external_budgets.capacity) follow the configured concurrency on the managed path, the one the
 * business Durable Object runs. The rows are written at 20 / 4 here, then an executor starts with other values, as after a deploy.
 */
type Fixture = ReturnType<typeof modelFixture>;

function setup(t: test.TestContext, fetch?: Parameters<typeof modelFixture>[1]['fetch']) {
  const f: Fixture = modelFixture(t, {
    chosen: null,
    fetch:
      fetch ??
      ((call, _n, request) =>
        Response.json(call.tool === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request))),
  });
  installWebByok(f.store, NOW, 20);
  f.store.run("UPDATE web_external_budgets SET capacity=CASE stage WHEN 'text' THEN 20 ELSE 4 END");
  f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  const lines: string[] = [];
  t.mock.method(console, 'log', (line: string) => {
    if (line.includes('web_external_capacity_aligned')) lines.push(line);
  });
  const configure = (maxTextRunning: number, maxAudioRunning: number) =>
    Object.assign(f.store, { concurrency: parseWebConcurrency({ maxTextRunning, maxAudioRunning }) });
  /** A new object after a deploy: the same store, a new executor. */
  const start = () => {
    const executor = new WebProviderExecutor(f.store as unknown as WebStore, f.clock, f.runner, {
      hold: () => {},
      settled: async () => {},
    });
    t.after(() => executor.close());
    return executor;
  };
  const capacities = () =>
    Object.fromEntries(
      f
        .all<{ id: string; capacity: number }>(
          "SELECT provider||'.'||stage||'.'||phase id,capacity FROM web_external_budgets ORDER BY 1",
        )
        .map((row) => [row.id, row.capacity]),
    );
  const reserved = () =>
    f.get<{ reserved: number }>(
      "SELECT reserved FROM web_external_budgets WHERE provider='deepseek' AND stage='text' AND phase='draft'",
    )!.reserved;
  return { f, lines, configure, start, capacities, reserved };
}
const settle = async (done: () => boolean) => {
  for (let i = 0; i < 500 && !done(); i++) await turn();
  assert.ok(done(), 'the work in flight finished');
};

test('managed path: every stored row follows the variables, player-key rows and any other row included, with one log line', async (t) => {
  const s = setup(t);
  // No code creates a Grok review row today (Grok never reviews); a row the table can hold is aligned all the same.
  new WebDispatchLedger(s.f.store as unknown as WebStore, s.f.clock).configureBudget({
    provider: 'xai',
    stage: 'text',
    phase: 'review',
    capacity: 20,
  });
  s.configure(30, 13);
  const executor = s.start();
  executor.managedPass('deploy');
  const text = [
    'byok.text.draft',
    'byok.text.review',
    'deepseek.text.draft',
    'deepseek.text.review',
    'gemini.text.draft',
    'gemini.text.review',
    'xai.text.draft',
    'xai.text.review',
  ];
  assert.deepEqual(s.capacities(), {
    ...Object.fromEntries(text.map((id) => [id, 30])),
    'fish.audio.speech': 13,
  });
  assert.deepEqual(
    s.lines.map((line) => JSON.parse(line)),
    [
      {
        event: 'web_external_capacity_aligned',
        rows: { ...Object.fromEntries(text.map((id) => [id, '20->30'])), 'fish.audio.speech': '4->13' },
      },
    ],
  );
  // Nothing changes any more: neither later passes nor another restart with the same variables write a line.
  await settle(() => executor.managedHeartbeat === null);
  executor.managedPass('deploy');
  await executor.close();
  s.start().managedPass('deploy');
  assert.equal(s.lines.length, 1);
});

test('no line when the stored rows already match, and only the changed row is named when one differs', (t) => {
  const s = setup(t);
  s.configure(20, 4);
  s.start().managedPass('same');
  assert.deepEqual(s.lines, []);
  s.f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  s.configure(20, 5);
  s.start().managedPass('voice');
  assert.deepEqual(s.lines, ['{"event":"web_external_capacity_aligned","rows":{"fish.audio.speech":"4->5"}}']);
});

test('a limit below the calls in flight waits: nothing throws, no call is dropped, the row is lowered once they finish', async (t) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  // Registered first: a failed assertion must not leave the executor waiting for the gated call.
  t.after(() => release());
  let started = 0;
  const s = setup(t, async (call, _n, request) => {
    started++;
    await gate;
    return Response.json(
      call.tool === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request),
    );
  });
  s.configure(20, 4);
  const executor = s.start();
  executor.managedPass('lower');
  await settle(() => started === 1);
  // Two more calls hold a ticket outside the scheduler (a preview or a rehearsal does), so three are taken.
  s.f.store.run(
    "UPDATE web_external_budgets SET reserved=reserved+2 WHERE provider='deepseek' AND stage='text' AND phase='draft'",
  );
  assert.equal(s.reserved(), 3);

  s.configure(2, 4);
  assert.doesNotThrow(() => executor.managedPass('lower'));
  assert.equal(executor.lastError, null);
  assert.deepEqual([s.capacities()['deepseek.text.draft'], s.reserved()], [20, 3], 'left as it is, tickets kept');
  assert.equal(s.capacities()['gemini.text.draft'], 2, 'a row with room is lowered at once');
  assert.equal(s.lines.length, 1);
  assert.equal(s.lines[0]!.includes('deepseek.text.draft'), false, 'the waiting row is not reported as changed');
  executor.managedPass('lower');
  assert.equal(s.lines.length, 1, 'waiting writes no line');

  s.f.store.run(
    "UPDATE web_external_budgets SET reserved=reserved-2 WHERE provider='deepseek' AND stage='text' AND phase='draft'",
  );
  release();
  await settle(() => executor.managedHeartbeat === null && s.reserved() === 0);
  assert.equal(
    s.f.get<{ n: number }>("SELECT count(*) n FROM web_external_attempts WHERE outcome='succeeded' AND phase='draft'")!
      .n,
    1,
    'the call in flight was answered and recorded',
  );
  executor.managedPass('lower');
  assert.equal(s.capacities()['deepseek.text.draft'], 2);
  assert.equal(s.lines.length, 2);
  assert.deepEqual(JSON.parse(s.lines[1]!).rows, { 'deepseek.text.draft': '20->2' });
});

test('a storage fault on one row stops neither the pass nor the other rows; the next pass aligns it', (t) => {
  const s = setup(t);
  s.f.store.db.exec(`CREATE TRIGGER align_fault BEFORE UPDATE OF capacity ON web_external_budgets
    WHEN OLD.provider='deepseek' AND OLD.phase='draft' BEGIN SELECT RAISE(ABORT,'fault'); END`);
  s.configure(30, 13);
  const executor = s.start();
  assert.doesNotThrow(() => executor.managedPass('fault'));
  assert.equal(executor.lastError, 'INTERNAL_ERROR', 'the fault is visible, not swallowed');
  assert.deepEqual(
    [
      s.capacities()['deepseek.text.draft'],
      s.capacities()['deepseek.text.review'],
      s.capacities()['fish.audio.speech'],
    ],
    [20, 30, 13],
  );
  s.f.store.db.exec('DROP TRIGGER align_fault');
  executor.managedPass('fault');
  assert.equal(s.capacities()['deepseek.text.draft'], 30);
  assert.deepEqual(JSON.parse(s.lines.at(-1)!).rows, { 'deepseek.text.draft': '20->30' });
});

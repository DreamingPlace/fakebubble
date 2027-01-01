import assert from 'node:assert/strict';
import { WebSecurityCounters, installWebAdminActions } from '../../../apps/server/admin/web-admin-actions.ts';
import type { WebAccountAdmin } from '../../../apps/server/admin/web-account-admin.ts';
import { WebSystemAdmin, type WebSystemOps } from '../../../apps/server/admin/web-system-admin.ts';
import {
  consoleUnknownCalls,
  installWebUnknownCalls,
  unknownCallCode,
} from '../../../apps/server/admin/web-unknown-calls.ts';
import type { WebProviderBudget } from '../../../apps/server/budget/web-provider-budget.ts';
import { reconciledReceipt, SHARED_ENTRY_MISSING } from '../../../apps/server/budget/web-unknown-bill.ts';
import type { Store } from '../../../apps/server/platform/store.ts';
import { DomainError } from '../../../packages/domain/errors.ts';

type Auth = { cookie: string; csrf: string; origin: string };
type ConsoleFixture = {
  store: Store;
  clock: { now(): number };
  admin: WebAccountAdmin;
  budget: WebProviderBudget;
};

/** What 系统状态 and these checks ask of a shared budget, the local ledger or the budget object's. */
type SharedLedger = Pick<WebProviderBudget, 'settle'> & {
  read(id: string, fingerprint: string): unknown;
  summary(): Array<{ provider: string; spentMicros: number; heldMicros: number }>;
};

/**
 * 系统状态 on a console runner's own store, clock and accounts: the owner's list of unknown calls and its settle action, with the
 * shared budget's read and settle forwarded to the fixture's budget, the settles counted; `down` makes the reads fail. Build it before
 * the run, as the business object does at its start, so the cause a call notes when it goes UNKNOWN lands where the list reads it.
 */
export function consoleSystem(f: Omit<ConsoleFixture, 'budget'> & { budget: SharedLedger }) {
  installWebAdminActions(f.store);
  installWebUnknownCalls(f.store);
  const sharedSettles: Array<{ id: string; micros: number }> = [];
  const outage = { down: false };
  const ops: WebSystemOps = {
    flags: () => ({
      signupBonus: true,
      playerModelChoice: true,
      playerTextModels: ['deepseek'],
      voiceModel: 's3-pro',
      chatReview: false,
      turnstile: false,
      alerts: false,
      alertMailBindingPresent: false,
      alertRecipientSet: false,
    }),
    migrations: () => ({ active: 'inline', inline: [], r2: [] }),
    budget: async () => [],
    retention: async () => ({ failing: 0, oldestAgeBucket: null, lastSuccessAt: null }),
    renewPrices: () => [],
    shared: {
      read: async (id, fingerprint) => {
        if (outage.down) throw new Error('offline RPC');
        return f.budget.read(id, fingerprint);
      },
      settleAttempt: async () => assert.fail('a console call is not a live attempt'),
      settle: async (id, fingerprint, micros, receipt) => {
        sharedSettles.push({ id, micros });
        f.budget.settle(id, fingerprint, micros, receipt);
      },
    },
  };
  const system = new WebSystemAdmin(f.store, f.clock, f.admin, {
    ops,
    security: new WebSecurityCounters(f.store, f.clock),
    emailKey: Buffer.alloc(32, 7),
  });
  return { system, sharedSettles, outage };
}

type Ledger = {
  table:
    | 'web_character_preview_attempts'
    | 'web_review_compare_attempts'
    | 'web_rehearsal_calls'
    | 'web_speech_admin_calls'
    | 'web_clip_direction_calls'
    | 'web_cocreation_tidy_calls'
    | 'web_card_tidy_calls'
    | 'web_cocreation_wording_calls';
  /** Fixed SQL selecting the one UNKNOWN row under test. */
  where: string;
  args: unknown[];
};
type Row = {
  state: string;
  outcome: string | null;
  charged_micros: number | null;
  held_micros: number;
  receipt_json: string | null;
  /** A console runner's marker column (absent on a paid-call executor's row). */
  output_hash?: string | null;
  /** A paid-call executor's own cause (absent on a console runner's row). */
  error_code?: string | null;
  shared_settled: number;
  settled_at: number | null;
  model: string;
  budget_id: string;
  fingerprint: string;
  created_at: number;
};
const rowOf = (f: Pick<ConsoleFixture, 'store'>, ledger: Ledger) =>
  f.store.get<Row>(`SELECT * FROM ${ledger.table} WHERE ${ledger.where}`, ...(ledger.args as never[]))!;
const spending = (f: Pick<ConsoleFixture, 'store'>, provider: string) => ({
  ...f.store.get<{ held_micros: number; spent_micros: number }>(
    'SELECT held_micros,spent_micros FROM web_provider_spending WHERE provider=?',
    provider,
  )!,
});
const tickets = (f: Pick<ConsoleFixture, 'store'>) =>
  !f.store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_external_budgets'")
    ? null
    : f.store.all<{
        provider: string;
        stage: string;
        phase: string;
        reserved: number;
      }>('SELECT provider,stage,phase,reserved FROM web_external_budgets ORDER BY provider,stage,phase');

/**
 * One UNKNOWN console call, listed and settled by the owner exactly as a live call is (see unknownResolve): the list shows its
 * source, provider, stage, model, held amount and cause and nothing that names a player, a run or a call; a settle at a lower
 * billed amount moves the local hold to spent at that amount, makes the row a known failed bill with the reconciled receipt, settles
 * the shared reservation once at the same amount, and leaves the running slots alone (a console runner's ticket came back when the
 * call went UNKNOWN; a paid-call executor takes none). A console runner's marker is cleared; an executor's row keeps its own cause.
 * The same click again answers the same; another click is refused; the ledger's next recovery settles nothing more.
 */
export async function assertSettlesLikeLive(
  f: ConsoleFixture & { auth: Auth },
  system: ReturnType<typeof consoleSystem>,
  ledger: Ledger,
  expected: {
    source: 'preview' | 'compare' | 'rehearsal' | 'speech' | 'clip' | 'tidy' | 'card' | 'wordings';
    provider: string;
    stage: 'draft' | 'review' | 'judge' | 'speech' | 'text';
    cause: string;
    /** The model the list shows, when it is not the row's own ('' for a call on a player's co-creation). */
    model?: string;
    /** Ids the list must not carry (the run's, the preview's, the player's). */
    secrets: string[];
    recover: () => Promise<unknown>;
  },
) {
  const before = rowOf(f, ledger);
  assert.equal(before.state, 'unknown');
  const held = before.held_micros;
  assert.ok(held > 0);
  const view = system.system.unknownCalls(f.auth, {});
  const listed = view.calls.filter((call) => call.source === expected.source);
  assert.equal(listed.length, 1, 'listed once');
  const call = listed[0]!;
  assert.match(call.code, /^U-[0-9A-F]{5}-[0-9A-F]{5}$/);
  assert.deepEqual(
    {
      source: call.source,
      provider: call.provider,
      stage: call.stage,
      model: call.model,
      heldMicros: call.heldMicros,
      errorCode: call.errorCode,
      httpStatus: call.httpStatus,
    },
    {
      source: expected.source,
      provider: expected.provider,
      stage: expected.stage,
      model: expected.model ?? before.model,
      heldMicros: held,
      errorCode: expected.cause,
      httpStatus: null,
    },
  );
  const text = JSON.stringify(view);
  for (const secret of [...expected.secrets, before.budget_id, before.fingerprint])
    assert.ok(!text.includes(secret), 'no id in the list');

  const spendingBefore = spending(f, expected.provider);
  const ticketsBefore = tickets(f);
  const shared = f.budget.read(before.budget_id, before.fingerprint)!;
  assert.deepEqual([shared.state, shared.held_micros], ['sent', held], 'the shared reservation is still held');

  // More than held is refused and changes nothing.
  await assert.rejects(
    system.system.unknownResolve(f.auth, {
      requestId: 'console-too-much',
      code: call.code,
      settledMicros: held + 1,
    }),
    (error: unknown) => error instanceof DomainError && error.code === 'INVALID_REQUEST',
  );
  assert.deepEqual(rowOf(f, ledger), before);

  const settled = Math.floor(held / 3);
  const done = await system.system.unknownResolve(f.auth, {
    requestId: 'console-settle',
    code: call.code,
    settledMicros: settled,
  });
  assert.deepEqual(done, {
    code: call.code,
    heldMicros: held,
    settledMicros: settled,
    duplicate: false,
  });
  const after = rowOf(f, ledger);
  assert.deepEqual(
    [after.state, after.outcome, after.charged_micros, after.receipt_json, after.shared_settled],
    ['known', 'failed', settled, JSON.stringify(reconciledReceipt(held, settled)), 1],
  );
  if ('output_hash' in before) assert.equal(after.output_hash, null, 'the marker is cleared');
  else assert.equal(after.error_code, expected.cause, 'the executor row keeps its own cause');
  assert.equal(after.settled_at, f.clock.now());
  assert.deepEqual(spending(f, expected.provider), {
    held_micros: spendingBefore.held_micros - held,
    spent_micros: spendingBefore.spent_micros + settled,
  });
  assert.deepEqual(tickets(f), ticketsBefore, 'the running slot was given back when the call went UNKNOWN, not again');
  const sharedAfter = f.budget.read(before.budget_id, before.fingerprint)!;
  assert.deepEqual([sharedAfter.state, sharedAfter.charged_micros], ['known', settled]);
  assert.deepEqual(system.sharedSettles, [{ id: before.budget_id, micros: settled }]);
  const resolution = f.store.get<{ held_micros: number; settled_micros: number }>(
    'SELECT held_micros,settled_micros FROM web_unknown_resolutions',
  )!;
  assert.deepEqual([resolution.held_micros, resolution.settled_micros], [held, settled]);
  assert.equal(
    f.store.get<{ n: number }>("SELECT count(*) n FROM web_admin_audit WHERE action='unknown-resolve'")!.n,
    1,
  );

  // Settles once: the same click answers the same; any other is refused; nothing moves.
  const again = await system.system.unknownResolve(f.auth, {
    requestId: 'console-settle',
    code: call.code,
    settledMicros: settled,
  });
  assert.deepEqual(again, { ...done, duplicate: true });
  await assert.rejects(
    system.system.unknownResolve(f.auth, {
      requestId: 'console-settle-2',
      code: call.code,
      settledMicros: 'held',
    }),
    (error: unknown) => error instanceof DomainError && error.code === 'UNKNOWN_CALL_NOT_FOUND',
  );
  await expected.recover();
  assert.deepEqual(rowOf(f, ledger), after);
  assert.equal(spending(f, expected.provider).held_micros, spendingBefore.held_micros - held);
  assert.equal(system.sharedSettles.length, 1, 'the shared budget was settled once');
  const listAfter = system.system.unknownCalls(f.auth, {});
  assert.deepEqual([listAfter.calls.filter((c) => c.source === expected.source).length, listAfter.resolved], [0, 1]);
}

/**
 * One UNKNOWN console call that the shared budget has no entry for (its reserve never landed, so the provider was never called). For
 * 10 minutes its reserve may still arrive, and every amount is refused. After that any amount but 0 is refused, and so is every amount while the budget can't be read; a refusal changes nothing. At 0 the row is settled
 * at once with the fixed code in its receipt: the local hold goes back, the shared budget is not asked to settle, and no recovery
 * pass has anything left to do.
 */
export async function assertSettlesOnlyAtZero(
  f: Omit<ConsoleFixture, 'budget' | 'admin'> & { budget: SharedLedger; auth: Auth },
  { system, sharedSettles, outage }: ReturnType<typeof consoleSystem>,
  ledger: Ledger,
  expected: { provider: string; recover: () => Promise<unknown>; tick: (ms: number) => void },
) {
  const before = rowOf(f, ledger);
  const held = before.held_micros;
  assert.equal(before.state, 'unknown');
  assert.equal(f.budget.read(before.budget_id, before.fingerprint), undefined, 'the shared budget has no entry');
  const { code } = consoleUnknownCalls(f.store)
    .filter((call) => call.row.budget_id === before.budget_id)
    .map((call) => ({ code: unknownCallCode(call.ref) }))[0]!;
  const spendingBefore = spending(f, expected.provider);
  const ticketsBefore = tickets(f);
  const sharedBefore = f.budget.summary();
  const resolve = (requestId: string, settledMicros: number | 'held') =>
    system.unknownResolve(f.auth, { requestId, code, settledMicros });
  const unchanged = () => {
    assert.deepEqual(rowOf(f, ledger), before);
    assert.deepEqual(spending(f, expected.provider), spendingBefore);
    assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM web_unknown_resolutions')!.n, 0);
  };
  // Exactly 10 minutes old is not older than that.
  expected.tick(before.created_at + 600_000 - f.clock.now());
  for (const [n, amount] of ([0, 1, 'held'] as const).entries()) {
    await assert.rejects(resolve(`too-recent-${n}`, amount), { code: 'UNKNOWN_CALL_TOO_RECENT' });
    unchanged();
  }
  expected.tick(1);
  for (const [n, amount] of ([1, Math.floor(held / 3), held, 'held'] as const).entries()) {
    await assert.rejects(resolve(`not-sent-${n}`, amount), { code: 'UNKNOWN_CALL_NOT_SENT' });
    unchanged();
  }
  outage.down = true;
  await assert.rejects(resolve('settle-at-zero', 0), { code: 'BUDGET_UNAVAILABLE' });
  unchanged();
  outage.down = false;

  // Three clicks at once, two of them the same: all find the call and read the budget, and the first one settles it.
  const done = { code, heldMicros: held, settledMicros: 0, duplicate: false };
  const clicks = [resolve('settle-at-zero', 0), resolve('settle-at-zero', 0), resolve('settle-again', 0)] as const;
  await assert.rejects(clicks[2], { code: 'UNKNOWN_CALL_NOT_FOUND' });
  assert.deepEqual(await Promise.all([clicks[0], clicks[1]]), [done, { ...done, duplicate: true }]);
  const after = rowOf(f, ledger);
  assert.deepEqual(
    [after.state, after.outcome, after.charged_micros, after.receipt_json, after.shared_settled],
    ['known', 'failed', 0, JSON.stringify(reconciledReceipt(held, 0, SHARED_ENTRY_MISSING)), 1],
  );
  assert.deepEqual(spending(f, expected.provider), {
    held_micros: spendingBefore.held_micros - held,
    spent_micros: spendingBefore.spent_micros,
  });
  assert.deepEqual(tickets(f), ticketsBefore);
  assert.deepEqual(await resolve('settle-at-zero', 0), { ...done, duplicate: true });
  await expected.recover();
  assert.deepEqual(rowOf(f, ledger), after);
  assert.deepEqual(sharedSettles, [], 'the shared budget is not asked to settle');
  assert.deepEqual(f.budget.summary(), sharedBefore, 'the shared budget counts what it counted');
}

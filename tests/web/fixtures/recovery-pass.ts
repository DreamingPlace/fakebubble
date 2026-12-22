import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { Store } from '../../../apps/server/platform/store.ts';
import { DomainError } from '../../../packages/domain/errors.ts';

/** The recovery log lines written from here on, as written. */
export function recoveryLines(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, 'error', (line: unknown) => void lines.push(String(line)));
  return lines;
}
/** A shared settle that refuses the reservations in `refused` with a code and lists every one it was asked for. */
export function refusingSettle() {
  const refused = new Set<string>();
  const asked: string[] = [];
  return {
    refused,
    asked,
    check(id: string) {
      asked.push(id);
      if (refused.has(id)) throw new DomainError('WEB_SHARED_RECEIPT_INVALID');
    },
  };
}
/**
 * One recovery pass over known bills of which the FIRST cannot be settled: every other one is settled, each is asked for once, the
 * failed one stays pending, and one log line names the ledger and the count per code, nothing else. The next pass asks for it once
 * more, and settles it when the budget accepts it.
 */
export async function assertRecoversPastAFailure(
  lines: string[],
  settle: ReturnType<typeof refusingSettle>,
  ledger: {
    source: string;
    /** The reservation ids of the known bills the shared budget has not accepted, in the ledger's own order. */
    pending: () => string[];
    recover: () => Promise<unknown>;
  },
) {
  const ids = ledger.pending();
  assert.ok(ids.length > 1, 'more than one bill to settle');
  const [bad] = ids;
  settle.refused.clear();
  settle.refused.add(bad!);
  settle.asked.length = lines.length = 0;
  assert.deepEqual(await ledger.recover(), { recovered: ids.length - 1, failed: 1 });
  assert.deepEqual(ledger.pending(), [bad], 'only the failed bill stays pending');
  assert.deepEqual([...settle.asked].sort(), [...ids].sort(), 'each bill is asked for once in a pass');
  const line = { event: 'web_recovery_rows_failed', source: ledger.source, codes: { WEB_SHARED_RECEIPT_INVALID: 1 } };
  assert.deepEqual(lines, [JSON.stringify(line)]);
  settle.refused.clear();
  settle.asked.length = 0;
  assert.deepEqual(await ledger.recover(), { recovered: 1, failed: 0 });
  assert.deepEqual([ledger.pending(), settle.asked, lines.length], [[], [bad], 1]);
}

/** The shared budget of a recovery: `missing` reservations have no entry, `down` fails every read, `lost` fails a settle. */
export function patchySharedBudget() {
  const missing = new Set<string>();
  const lost = new Set<string>();
  const reads: string[] = [];
  const settles: string[] = [];
  const state = { down: false };
  return {
    missing,
    lost,
    reads,
    settles,
    state,
    read(id: string) {
      reads.push(id);
      if (state.down) throw new DomainError('WEB_BUDGET_UNAVAILABLE');
      return missing.has(id) ? undefined : {};
    },
    settle(id: string) {
      settles.push(id);
      if (missing.has(id)) throw new DomainError('WEB_SHARED_RECEIPT_INVALID');
      if (lost.has(id)) throw new DomainError('WEB_BUDGET_UNAVAILABLE');
    },
  };
}
/**
 * A known bill the shared budget has no entry for waits while its reserve may still be on its way (10 minutes), and while the budget
 * can't be read. After that one pass marks it settled locally: one log line with the fixed code, no money moved, never asked again.
 * A bill just as old that has an entry is settled as ever.
 */
export async function assertMarksAMissingEntry(
  lines: string[],
  shared: ReturnType<typeof patchySharedBudget>,
  ledger: {
    source: string;
    table: string;
    store: Store;
    clock: { now(): number };
    recover: () => Promise<unknown>;
    tick: (ms: number) => void;
  },
) {
  const { store, source, table } = ledger;
  const pending = () =>
    store
      .all<{ budget_id: string }>(
        `SELECT budget_id FROM ${table} WHERE state='known' AND shared_settled=0 ORDER BY rowid`,
      )
      .map((row) => row.budget_id);
  const pass = async () => {
    shared.reads.length = shared.settles.length = lines.length = 0;
    return ledger.recover();
  };
  const failed = (codes: Record<string, number>) =>
    JSON.stringify({ event: 'web_recovery_rows_failed', source, codes });
  while (pending().length > 2) {
    shared.lost.clear();
    for (const id of pending().slice(0, 2)) shared.lost.add(id);
    await pass();
  }
  const [gone, late] = pending() as [string, string];
  shared.missing.add(gone);
  shared.lost.add(late);
  const row = () => ({ ...store.get<Record<string, unknown>>(`SELECT * FROM ${table} WHERE budget_id=?`, gone)! });
  const spending = () => store.all('SELECT * FROM web_provider_spending ORDER BY provider');
  const before = row(),
    spent = spending();
  const createdAt = before.created_at as number;

  // Exactly 10 minutes old is not older than that.
  ledger.tick(createdAt + 600_000 - ledger.clock.now());
  assert.deepEqual(await pass(), { recovered: 0, failed: 2 });
  assert.deepEqual(shared.settles, [late], 'a bill without an entry is not offered to the settle');
  assert.deepEqual(lines, [failed({ WEB_SHARED_RECEIPT_MISSING: 1, WEB_BUDGET_UNAVAILABLE: 1 })]);
  assert.deepEqual(pending(), [gone, late]);

  // Every bill is older than 10 minutes, and the budget can't be read: nothing is marked and nothing is settled.
  ledger.tick(600_001);
  shared.state.down = true;
  assert.deepEqual(await pass(), { recovered: 0, failed: 2 });
  assert.deepEqual([pending(), shared.settles], [[gone, late], []]);
  assert.deepEqual(row(), before);

  shared.state.down = false;
  shared.lost.clear();
  assert.deepEqual(await pass(), { recovered: 2, failed: 0 });
  assert.deepEqual(
    [pending(), shared.settles],
    [[], [late]],
    'only the bill with an entry is settled in the shared budget',
  );
  assert.deepEqual(lines, [
    JSON.stringify({ event: 'web_recovery_rows_marked', source, codes: { SHARED_ENTRY_MISSING: 1 } }),
  ]);
  assert.deepEqual(row(), { ...before, shared_settled: 1 });
  assert.deepEqual(spending(), spent, 'no money moves');
  assert.deepEqual(await pass(), { recovered: 0, failed: 0 });
  assert.deepEqual([shared.reads, shared.settles, lines], [[], [], []], 'it is never asked for again');
}

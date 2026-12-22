import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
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

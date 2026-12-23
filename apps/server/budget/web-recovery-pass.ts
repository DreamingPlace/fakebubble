import type { BusinessStore } from '../platform/store-contract.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import {
  markSharedRow,
  settleSharedRow,
  SHARED_ENTRY_MISSING,
  type UnknownLedger,
  type UnknownSource,
} from './web-unknown-bill.ts';

/** A fixed, safe code for whatever ended a call: a DomainError's code (or a message that is a code), else `fallback`. Never a message. */
export function causeCode(error: unknown, fallback: string) {
  const code = (error as { code?: unknown } | null)?.code ?? (error instanceof Error ? error.message : '');
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : fallback;
}

/** What one recovery pass did: the rows it recovered and the rows that failed and stay pending. */
export interface RecoveryTally {
  recovered: number;
  failed: number;
}
type PassSource = 'live' | UnknownSource;
/** Counts one pass and writes its log lines: the ledger and how many rows per code, never an id. */
function passTally(source: PassSource) {
  const tally: RecoveryTally = { recovered: 0, failed: 0 };
  const failures: Record<string, number> = {};
  let missing = 0;
  return {
    recovered(outcome: unknown) {
      tally.recovered++;
      if (outcome === SHARED_ENTRY_MISSING) missing++;
    },
    failed(error: unknown) {
      const code = causeCode(error, 'RECOVERY_FAILED');
      failures[code] = (failures[code] ?? 0) + 1;
      tally.failed++;
    },
    end() {
      const write = (event: string, codes: Record<string, number>) =>
        console.error(JSON.stringify({ event, source, codes }));
      if (missing > 0) write('web_recovery_rows_marked', { [SHARED_ENTRY_MISSING]: missing });
      if (tally.failed > 0) write('web_recovery_rows_failed', failures);
      return tally;
    },
  };
}
/**
 * One recovery pass of a ledger: every row is recovered on its own, one after the other, so a row that fails stays pending and never
 * stops the rows after it. A pass with failures writes one log line, and so does a pass that marked rows the shared budget has no
 * entry for (see `settleOrMarkMissing`). A failed row is not a reason to come back early: the caller keeps its own next due time.
 */
export async function recoverEach(source: PassSource, rows: Iterable<() => unknown>): Promise<RecoveryTally> {
  const pass = passTally(source);
  for (const recover of rows)
    try {
      pass.recovered(await recover());
    } catch (error) {
      pass.failed(error);
    }
  return pass.end();
}
/** The same pass for a shared budget in this process, whose calls do not wait. */
export function recoverEachNow(source: PassSource, rows: Iterable<() => void>): RecoveryTally {
  const pass = passTally(source);
  for (const recover of rows)
    try {
      pass.recovered(recover());
    } catch (error) {
      pass.failed(error);
    }
  return pass.end();
}

/** How long after a row was reserved its reserve request may still reach the shared budget. */
const RESERVE_IN_FLIGHT_MS = 10 * 60_000;
/** While this holds, a missing entry in the shared budget does not mean that the reserve never landed. */
export const reserveMayLand = (reservedAt: number, now: number) => now - reservedAt <= RESERVE_IN_FLIGHT_MS;
/**
 * Recover one known bill that the shared budget has not accepted. Without an entry there is nothing to settle: a row older than
 * RESERVE_IN_FLIGHT_MS was never reserved and never will be, so `mark` settles it locally only and the answer is
 * SHARED_ENTRY_MISSING; a younger row waits. A failed read marks and settles nothing.
 */
export async function settleOrMarkMissing(row: {
  reservedAt: number;
  now: number;
  read: () => unknown;
  settle: () => unknown;
  mark: () => void;
}): Promise<typeof SHARED_ENTRY_MISSING | undefined> {
  if (await row.read()) {
    await row.settle();
    return undefined;
  }
  ensure(!reserveMayLand(row.reservedAt, row.now), 'WEB_SHARED_RECEIPT_MISSING');
  row.mark();
  return SHARED_ENTRY_MISSING;
}
/** The two operations of the shared budget that a recovery needs. */
export interface RecoveryBudget {
  read(id: string, fingerprint: string): unknown;
  settle(id: string, fingerprint: string, micros: number, receipt: unknown): void | Promise<void>;
}
/** `settleOrMarkMissing` for a row of a console ledger. A row on the owner's own key was never in the shared budget: nothing is read. */
export async function recoverSharedRow<Row>(
  store: BusinessStore,
  ledger: UnknownLedger<Row>,
  row: Row,
  now: number,
  budget: RecoveryBudget,
) {
  const settle = () => settleSharedRow(store, ledger, row, (...args) => budget.settle(...args));
  if (!ledger.holder(row)) return settle();
  const { budget_id, fingerprint, created_at } = row as { budget_id: string; fingerprint: string; created_at: number };
  return settleOrMarkMissing({
    reservedAt: created_at,
    now,
    read: () => budget.read(budget_id, fingerprint),
    settle,
    mark: () => markSharedRow(store, ledger, row),
  });
}

const PASS_ROWS = 16;
/**
 * The known bills of a console ledger that the shared budget has not accepted yet, at most PASS_ROWS a pass. Each pass starts after
 * the last row of the one before and wraps round, so rows that keep failing never keep the others out.
 */
export class UnsettledBills<Row> {
  private readonly table: string;
  private after = 0;
  /** `table` is a fixed name in the ledger's own code. */
  constructor(table: string) {
    if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new Error('WEB_RECOVERY_TABLE_INVALID');
    this.table = table;
  }
  next(store: BusinessStore): Row[] {
    const rows = store.all<Row & { recovery_row: number }>(
      `SELECT rowid recovery_row,* FROM ${this.table} WHERE state='known' AND shared_settled=0
      ORDER BY rowid<=?,rowid LIMIT ${PASS_ROWS}`,
      this.after,
    );
    this.after = rows.at(-1)?.recovery_row ?? 0;
    return rows;
  }
}

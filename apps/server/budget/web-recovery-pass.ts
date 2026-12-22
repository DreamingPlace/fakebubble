import type { BusinessStore } from '../platform/store-contract.ts';
import type { UnknownSource } from './web-unknown-bill.ts';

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
/**
 * One recovery pass of a ledger: every row is recovered on its own, one after the other, so a row that fails stays pending and never
 * stops the rows after it. A pass with failures writes one log line: the ledger and how many rows failed with each code, never an id.
 * A failed row is not a reason to come back early: the caller keeps its own next due time.
 */
export async function recoverEach(
  source: 'live' | UnknownSource,
  rows: Iterable<() => unknown>,
): Promise<RecoveryTally> {
  const codes: Record<string, number> = {};
  const tally: RecoveryTally = { recovered: 0, failed: 0 };
  for (const recover of rows)
    try {
      await recover();
      tally.recovered++;
    } catch (error) {
      const code = causeCode(error, 'RECOVERY_FAILED');
      codes[code] = (codes[code] ?? 0) + 1;
      tally.failed++;
    }
  if (tally.failed > 0) console.error(JSON.stringify({ event: 'web_recovery_rows_failed', source, codes }));
  return tally;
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

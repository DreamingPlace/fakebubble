import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore, SQLInputValue } from '../platform/store-contract.ts';

/** Why a bill counts as settled although the shared budget never took it: the budget has no entry for its reservation. */
export const SHARED_ENTRY_MISSING = 'SHARED_ENTRY_MISSING';
/**
 * The receipt of a call the owner settled from the provider's bill (已按账单核对): what was held and what the bill said, and
 * SHARED_ENTRY_MISSING when the shared budget has no entry to settle.
 */
export const reconciledReceipt = (
  heldMicros: number,
  settledMicros: number,
  sharedEntry?: typeof SHARED_ENTRY_MISSING,
) => ({
  reconciled: true,
  source: 'provider_bill',
  settledMicros,
  heldMicros,
  ...(sharedEntry ? { sharedEntry } : {}),
});
/** What a request answers whose call the owner settled that way: there is no result, and it is not sent again. */
export const PAID_CALL_RECONCILED = 'PAID_CALL_RECONCILED';
/** Whether a known bill's stored receipt is that one: the owner settled the call, the provider never answered it. */
export function reconciledByOwner(receiptJson: string | null) {
  if (receiptJson === null) return false;
  const receipt = JSON.parse(receiptJson) as Partial<ReturnType<typeof reconciledReceipt>> | null;
  return receipt?.reconciled === true && receipt.source === 'provider_bill';
}
/**
 * 已按账单核对, the part every ledger shares (a live call's attempt or a console call's row), inside the caller's transaction once it
 * has checked that the row is UNKNOWN: the amount is 0 to the held amount; the row becomes a known failed bill at that amount with
 * the reconciled receipt; the local hold goes to spent at that amount. `also` is the ledger's own fixed extra assignments. Returns
 * the receipt.
 */
export function settleUnknownBill(
  store: BusinessStore,
  row: {
    table: string;
    where: string;
    key: readonly SQLInputValue[];
    also: string;
    provider: string;
    heldMicros: number;
  },
  settledMicros: number,
  now: number,
  sharedEntry?: typeof SHARED_ENTRY_MISSING,
) {
  ensure(
    Number.isSafeInteger(settledMicros) && settledMicros >= 0 && settledMicros <= row.heldMicros,
    'WEB_PROVIDER_RECEIPT_INVALID',
  );
  const receipt = reconciledReceipt(row.heldMicros, settledMicros, sharedEntry);
  ensure(
    store.run(
      `UPDATE ${row.table} SET state='known',outcome='failed',${row.also}charged_micros=?,receipt_json=?,settled_at=?
      WHERE ${row.where} AND state='unknown'`,
      settledMicros,
      JSON.stringify(receipt),
      now,
      ...row.key,
    ).changes === 1,
    'WEB_PROVIDER_ATTEMPT_STALE',
  );
  ensure(
    store.run(
      `UPDATE web_provider_spending SET held_micros=held_micros-?,spent_micros=spent_micros+?
      WHERE provider=? AND held_micros>=?`,
      row.heldMicros,
      settledMicros,
      row.provider,
      row.heldMicros,
    ).changes === 1,
    'WEB_PROVIDER_BUDGET_CONFLICT',
  );
  return receipt;
}

/** Where a console call was made: the owner's list names it before the stage. */
export type UnknownSource = 'preview' | 'compare' | 'rehearsal' | 'speech' | 'clip' | 'tidy' | 'card' | 'wordings';
/** The stage the owner's list shows for a console call. */
export type UnknownStage = 'draft' | 'review' | 'judge' | 'speech' | 'text';

/**
 * A ledger of paid calls made in the console (the runners of 单次预演, 审核对比 and 多轮预演, and the paid-call executors of 朗读,
 * 按反馈重录, 整理 and 生成) whose UNKNOWN rows the owner settles in 系统状态 → 未确认的调用. Each row carries `held_micros`,
 * `state`, `budget_id`, `fingerprint`, `charged_micros`, `receipt_json`, `shared_settled`, `model` and `created_at`.
 */
export interface UnknownLedger<Row> {
  /** Which ledger this is (a fixed word): with the primary key it makes the call's short code. */
  source: UnknownSource;
  /** A fixed table name in the ledger's own code. */
  table: string;
  /** The table's primary-key columns. */
  key: readonly string[];
  /**
   * The provider of the row's local hold and shared reservation, or null when it holds no money of the owner's (a call on the
   * owner's own key): such a row is not listed and has no bill to check.
   */
  holder(row: Row): string | null;
  /** The provider the call went to (a fixed word). */
  provider(row: Row): string;
  /** The stage the owner's list shows. */
  stage(row: Row): UnknownStage;
  /** The ledger's code for a row that must be a known bill and is not one. */
  unconfirmed: string;
  /** The list leaves the model out (a co-creation call). */
  hideModel?: boolean;
  /** The cause the row itself keeps for going UNKNOWN; without it the list reads the noted cause. */
  cause?(row: Row): string | null;
  /** Fixed assignments (each followed by a comma) the settle adds to the row, e.g. clearing a marker. */
  settleAlso?: string;
  /** Runs in the settle's transaction after the bill is recorded, with the row as it was (UNKNOWN). */
  afterSettle?(store: BusinessStore, row: Row): void;
}
const identifier = /^[a-z][a-z0-9_]*$/;
function checked<Row>(ledger: UnknownLedger<Row>) {
  if (![ledger.table, ...ledger.key].every((name) => identifier.test(name)))
    throw new Error('WEB_UNKNOWN_LEDGER_INVALID');
  return ledger;
}
const whereKey = (columns: readonly string[]) => columns.map((column) => `${column}=?`).join(' AND ');
/** The values of the row's primary key, in the ledger's key order. */
export const keyOf = <Row>(ledger: { key: readonly string[] }, row: Row) =>
  ledger.key.map((column) => (row as Record<string, unknown>)[column] as SQLInputValue);
/** The ledger's row with these primary-key values (in the ledger's key order), or undefined. */
export function ledgerRow<Row>(store: BusinessStore, ledger: UnknownLedger<Row>, key: readonly SQLInputValue[]) {
  const { table, key: columns } = checked(ledger);
  return store.get<Row>(`SELECT * FROM ${table} WHERE ${whereKey(columns)}`, ...key);
}

/**
 * 已按账单核对 for a console call, exactly as for a live call (WebProviderOffline.reconcileUnknown): the owner checked the
 * provider's bill and settles the UNKNOWN row at `settled` (0 to the held amount). In one transaction the row becomes a known failed
 * bill with the reconciled receipt, the local hold goes to spent at that amount, and the ledger's own `afterSettle` runs. The shared
 * budget is settled afterwards by `settleSharedRow`; with `sharedEntry` it has no entry for the call, and the row is settled at once.
 */
export function reconcileUnknownRow<Row extends { held_micros: number }>(
  store: BusinessStore,
  ledger: UnknownLedger<Row>,
  key: readonly SQLInputValue[],
  settled: number,
  now: number,
  sharedEntry?: typeof SHARED_ENTRY_MISSING,
) {
  const { table, key: columns } = checked(ledger);
  return store.transaction(() => {
    const row = ledgerRow(store, ledger, key);
    ensure(row && (row as Record<string, unknown>).state === 'unknown', 'WEB_PROVIDER_ATTEMPT_STALE');
    const holder = ledger.holder(row);
    // A call on the owner's own key holds nothing of the owner's: there is no bill to check.
    ensure(holder, 'WEB_PROVIDER_ATTEMPT_STALE');
    settleUnknownBill(
      store,
      {
        table,
        where: whereKey(columns),
        key,
        also: `${ledger.settleAlso ?? ''}${sharedEntry ? 'shared_settled=1,' : ''}`,
        provider: holder,
        heldMicros: row.held_micros,
      },
      settled,
      now,
      sharedEntry,
    );
    ledger.afterSettle?.(store, row);
    return { heldMicros: row.held_micros, settledMicros: settled, provider: holder };
  });
}

/**
 * Settle a known bill of a console ledger in the shared budget, once: the flag is set only after the budget accepted it. A row that
 * holds no money of the owner's (the owner's own key) was never in the shared budget and is settled by definition.
 */
export async function settleSharedRow<Row>(
  store: BusinessStore,
  ledger: UnknownLedger<Row>,
  row: Row,
  settle: (id: string, fingerprint: string, micros: number, receipt: unknown) => void | Promise<void>,
) {
  checked(ledger);
  const fields = row as Record<string, unknown>;
  if (fields.shared_settled) return;
  ensure(
    fields.state === 'known' && fields.charged_micros !== null && fields.receipt_json !== null,
    ledger.unconfirmed,
  );
  if (ledger.holder(row))
    await settle(
      fields.budget_id as string,
      fields.fingerprint as string,
      fields.charged_micros as number,
      JSON.parse(fields.receipt_json as string),
    );
  markSharedRow(store, ledger, row);
}
/** The known bill needs nothing more from the shared budget. */
export function markSharedRow<Row>(store: BusinessStore, ledger: UnknownLedger<Row>, row: Row) {
  store.run(
    `UPDATE ${ledger.table} SET shared_settled=1 WHERE ${whereKey(ledger.key)} AND state='known'`,
    ...keyOf(ledger, row),
  );
}

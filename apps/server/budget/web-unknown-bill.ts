import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore, SQLInputValue } from '../platform/store-contract.ts';

/** The receipt of a call the owner settled from the provider's bill (已按账单核对): what was held and what the bill said. */
export const reconciledReceipt = (heldMicros: number, settledMicros: number) => ({
  reconciled: true,
  source: 'provider_bill',
  settledMicros,
  heldMicros,
});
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
) {
  ensure(
    Number.isSafeInteger(settledMicros) && settledMicros >= 0 && settledMicros <= row.heldMicros,
    'WEB_PROVIDER_RECEIPT_INVALID',
  );
  const receipt = reconciledReceipt(row.heldMicros, settledMicros);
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

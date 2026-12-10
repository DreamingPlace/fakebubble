import type { BusinessStore } from '../platform/store-contract.ts';
import { noteUnknownCode } from '../admin/web-unknown-calls.ts';

/**
 * Part 54: an UNKNOWN provider call keeps its MONEY (held_micros stays held until the owner checks the bill) but it does not keep
 * its RUNNING-SLOT ticket. The ticket (web_external_budgets.reserved) bounds how many calls run at once; before this part an
 * UNKNOWN call kept it forever, so every call killed at the timeout permanently removed one of the 20 text / 4 voice slots and
 * after enough of them every reply failed at the claim, at any volume.
 *
 * A row that went UNKNOWN carries this marker in usage_json (an unknown row has no usage yet), so the ticket is freed exactly
 * once, however the row got there, and a legacy UNKNOWN row (no marker) is recognised and freed by healLegacyUnknownTickets.
 */
export const TICKET_FREED = '{"ticketFreed":true}';

type Selector = { operationId: string; stage?: 'text' | 'audio'; phase?: string; ordinal?: number };

/** sent -> unknown for the matching rows, freeing each ticket. Returns how many rows changed. */
export function markExternalAttemptsUnknown(store: BusinessStore, selector: Selector): number {
  const rows = store.all<{ stage: string; phase: string; ordinal: number; provider: string }>(
    `SELECT stage,phase,ordinal,provider FROM web_external_attempts
    WHERE operation_id=? AND dispatch_state='sent'
      ${selector.stage === undefined ? '' : 'AND stage=?'}
      ${selector.phase === undefined ? '' : 'AND phase=?'}
      ${selector.ordinal === undefined ? '' : 'AND ordinal=?'}`,
    selector.operationId,
    ...(selector.stage === undefined ? [] : [selector.stage]),
    ...(selector.phase === undefined ? [] : [selector.phase]),
    ...(selector.ordinal === undefined ? [] : [selector.ordinal]),
  );
  let changed = 0;
  for (const row of rows) {
    const updated = store.run(
      `UPDATE web_external_attempts SET dispatch_state='unknown',usage_json=?
      WHERE operation_id=? AND stage=? AND phase=? AND ordinal=? AND dispatch_state='sent'`,
      TICKET_FREED,
      selector.operationId,
      row.stage,
      row.phase,
      row.ordinal,
    ).changes;
    if (updated === 1) {
      store.run(
        `UPDATE web_external_budgets SET reserved=reserved-1 WHERE provider=? AND stage=? AND phase=? AND reserved>0`,
        row.provider,
        row.stage,
        row.phase,
      );
      changed++;
    }
  }
  return changed;
}

/** UNKNOWN rows written before this part still hold a ticket: free each once. Cheap (indexed by state); safe to repeat. */
export function healLegacyUnknownTickets(store: BusinessStore): number {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_external_attempts'")) return 0;
  const rows = store.all<{ operation_id: string; stage: string; phase: string; ordinal: number; provider: string }>(
    "SELECT operation_id,stage,phase,ordinal,provider FROM web_external_attempts WHERE dispatch_state='unknown' AND usage_json IS NULL LIMIT 500",
  );
  for (const row of rows) {
    const updated = store.run(
      `UPDATE web_external_attempts SET usage_json=?
      WHERE operation_id=? AND stage=? AND phase=? AND ordinal=? AND dispatch_state='unknown' AND usage_json IS NULL`,
      TICKET_FREED,
      row.operation_id,
      row.stage,
      row.phase,
      row.ordinal,
    ).changes;
    if (updated === 1)
      store.run(
        `UPDATE web_external_budgets SET reserved=reserved-1 WHERE provider=? AND stage=? AND phase=? AND reserved>0`,
        row.provider,
        row.stage,
        row.phase,
      );
  }
  return rows.length;
}

/**
 * Part 66b: a PROVIDER call left `sent` by a reply that has already ended. Before 66b, a reply ended by a restart mid-call marked
 * only its external row UNKNOWN; the provider ledger's row stayed `sent` for ever, its money held and missing from 未确认的调用.
 * Each such row becomes UNKNOWN once (money still held, never retried), with its reason for the owner. Cheap: the `sent` rows are
 * read through web_cost66_attempts_state (only calls in flight, a handful) and joined by primary key. Returns how many changed.
 */
export function healEndedSentCalls(store: BusinessStore, now: number): number {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_provider_attempts'")) return 0;
  const rows = store.all<{ operation_id: string; phase: string; ordinal: number }>(
    `SELECT a.operation_id,a.phase,a.ordinal FROM web_provider_attempts a JOIN web_operations o ON o.id=a.operation_id
    WHERE a.state='sent' AND o.status IN ('published','cancelled','failed') LIMIT 100`,
  );
  let changed = 0;
  for (const row of rows)
    store.transaction(() => {
      if (
        store.run(
          "UPDATE web_provider_attempts SET state='unknown' WHERE operation_id=? AND phase=? AND ordinal=? AND state='sent'",
          row.operation_id,
          row.phase,
          row.ordinal,
        ).changes === 1
      ) {
        noteUnknownCode(
          store,
          { operationId: row.operation_id, phase: row.phase, ordinal: row.ordinal },
          'WEB_REPLY_ENDED_UNCONFIRMED',
          now,
        );
        changed++;
      }
    });
  return changed;
}

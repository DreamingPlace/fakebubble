import type { BusinessStore } from '../platform/store-contract.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { FINAL_OPERATION_STATUSES } from '../admission/web-operation-status.ts';
import { queuePendingSettlement } from './web-cost66b-schema.ts';
import type { BudgetAttemptKey } from './web-provider-budget-contract.ts';

/**
 * A provider call that was reserved but certainly never sent: its attempt is still `not_sent`, and the call only starts after the
 * `sent` mark commits. Its local hold comes back at once, and the attempt stays as `known`, `not_dispatched`, charged nothing, so that
 * its reservation in the shared budget can still be found. That reservation then goes one of two ways, once:
 *   - the stage was re-queued and is claimed again: the attempt is held again and uses the same reservation;
 *   - the reply ended without it: the reservation is settled at zero (see WebProviderExecutor.returnUnsent and recoverKnown).
 * A call that was sent, or may have been, never comes here.
 */
type Store = BusinessStore;
const ended = `status IN (${FINAL_OPERATION_STATUSES.map((status) => `'${status}'`).join(',')})`;

/** The attempt of a call that was reserved, never sent, and has its local hold back. */
export const isReleasedUnsent = (row: { state: string; outcome?: string | null }) =>
  row.state === 'known' && row.outcome === 'not_dispatched';

/**
 * Records a never-sent attempt and gives its local hold back, once (only a `not_sent` row moves); its shared reservation is queued for
 * settlement. Run it in the caller's transaction. With `drift` (a reply that is ended by force), a hold that is no longer counted is
 * noted there instead of refused.
 */
export function releaseUnsentCall(store: Store, key: BudgetAttemptKey, now: number, drift?: string[]) {
  const at = [key.operationId, key.phase, key.ordinal] as const;
  const row = store.get<{ provider: string; held_micros: number }>(
    `SELECT provider,held_micros FROM web_provider_attempts WHERE operation_id=? AND phase=? AND ordinal=? AND state='not_sent'`,
    ...at,
  );
  ensure(row, 'WEB_PROVIDER_ATTEMPT_STALE');
  store.run(
    `UPDATE web_provider_attempts SET state='known',outcome='not_dispatched',usage_units=0,charged_micros=0,receipt_json='{}',settled_at=?
    WHERE operation_id=? AND phase=? AND ordinal=? AND state='not_sent'`,
    now,
    ...at,
  );
  const returned = store.run(
    'UPDATE web_provider_spending SET held_micros=held_micros-? WHERE provider=? AND held_micros>=?',
    row.held_micros,
    row.provider,
    row.held_micros,
  ).changes;
  if (returned !== 1) {
    if (!drift) throw new DomainError('WEB_PROVIDER_BUDGET_CONFLICT');
    drift.push('provider_hold');
  }
  // A call on the player's own key was never reserved in the shared budget.
  if (row.provider !== 'byok') queuePendingSettlement(store, key);
}

/** Every attempt of an ending reply that was never sent. */
export function releaseUnsentCalls(store: Store, operationId: string, now: number, drift?: string[]) {
  for (const row of store.all<{ phase: string; ordinal: number }>(
    "SELECT phase,ordinal FROM web_provider_attempts WHERE operation_id=? AND +state='not_sent'",
    operationId,
  ))
    releaseUnsentCall(store, { operationId, ...row }, now, drift);
}

/** The reply has ended, so no claim can use the reservation of a call it never sent any more. */
export const replyEnded = (store: Pick<Store, 'get'>, operationId: string) =>
  !!store.get(`SELECT 1 FROM web_operations WHERE id=? AND ${ended}`, operationId);

/** The never-sent calls of a reply: the ones whose shared reservation, if one was made, goes back when the reply has ended. */
export const releasedUnsentCalls = (store: Pick<Store, 'all'>, operationId: string) =>
  store.all<BudgetAttemptKey>(
    `SELECT operation_id operationId,phase,ordinal FROM web_provider_attempts
    WHERE operation_id=? AND +state='known' AND outcome='not_dispatched' AND provider<>'byok' ORDER BY phase,ordinal`,
    operationId,
  );

/** Every known bill the shared budget should have, for a start without the settlement queue. */
export const settleableCalls = (store: Pick<Store, 'all'>) =>
  store.all<BudgetAttemptKey>(
    `SELECT operation_id operationId,phase,ordinal FROM web_provider_attempts WHERE state='known' AND provider<>'byok'
    AND (outcome IN ('succeeded','failed') OR outcome='not_dispatched' AND operation_id IN (SELECT id FROM web_operations WHERE ${ended}))`,
  );

/** The stage went back to the queue after a restart proved that its open calls were never sent (see WebDispatchLedger.recover). */
export const stageRequeued = (store: Pick<Store, 'get'>, operationId: string, stage: 'text' | 'audio') =>
  !!store.get(
    "SELECT 1 FROM web_stage_attempts WHERE operation_id=? AND stage=? AND provider_request_id LIKE 'requeue:%' LIMIT 1",
    operationId,
    stage,
  );

/**
 * Attempts still `not_sent` after their reply ended (written before the end of a reply released them): each is released once. Cheap:
 * `not_sent` rows are read through web_cost66_attempts_state (only calls about to be sent). Returns how many were released.
 */
export function healEndedUnsentCalls(store: Store, now: number): number {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_provider_attempts'")) return 0;
  const rows = store.all<BudgetAttemptKey>(
    `SELECT a.operation_id operationId,a.phase,a.ordinal FROM web_provider_attempts a JOIN web_operations o ON o.id=a.operation_id
    WHERE a.state='not_sent' AND o.${ended} LIMIT 100`,
  );
  for (const key of rows) store.transaction(() => releaseUnsentCall(store, key, now, []));
  return rows.length;
}

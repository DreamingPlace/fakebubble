import { WEB_LIMITS } from '../../../config/web-v1.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { metricsEnabled } from './web-stage-metrics.ts';
import { holdsLaneSql } from './web-operation-status.ts';

const installed = (store: Pick<BusinessStore, 'get'>, name: string) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);

/**
 * When the queue wait (WEB_LIMITS.queueWaitMs) of the queued reply in row `o` runs out; NULL while another reply of the same player
 * holds the lane. Waiting behind the player's own reply is not counted: the wait starts when the reply could first run, which is when it
 * was queued, or later when the last reply that held the lane ended. A reply that ended without ever starting held nothing, so it does
 * not restart the wait. The operation deadline is unaffected.
 */
export function queueWaitEndsSql(store: Pick<BusinessStore, 'get'>, o: string): string {
  const published = installed(store, 'web_publications')
    ? '(SELECT p.published_at FROM web_publications p WHERE p.operation_id=b.id)'
    : 'NULL';
  const ended =
    metricsEnabled(store) && installed(store, 'web_reply_ends')
      ? `(SELECT e.ended_at FROM web_reply_ends e JOIN web_operation_metrics m ON m.operation_id=e.operation_id
          WHERE e.operation_id=b.id AND m.text_started_at IS NOT NULL)`
      : 'NULL';
  // A reply that ended after `o` was admitted was itself admitted less than two deadlines before it: the history is not walked.
  return `CASE WHEN (SELECT count(*) FROM web_operations b WHERE b.principal_id=${o}.principal_id AND b.id<>${o}.id
      AND ${holdsLaneSql('b.')})>=${WEB_LIMITS.maxPrincipalActive} THEN NULL
    ELSE max(${o}.text_queued_at,coalesce((SELECT max(coalesce(${published},${ended})) FROM web_operations b
      WHERE b.principal_id=${o}.principal_id AND b.id<>${o}.id AND b.status IN ('published','cancelled','failed')
      AND b.created_at>${o}.created_at-${2 * WEB_LIMITS.operationDeadlineMs}),0))+${WEB_LIMITS.queueWaitMs} END`;
}

/** Whether the queued reply `operationId` has waited its whole queue wait. */
export function queueWaitOver(store: Pick<BusinessStore, 'get'>, operationId: string, now: number): boolean {
  return !!store.get(
    `SELECT 1 FROM web_operations o WHERE o.id=? AND ${queueWaitEndsSql(store, 'o')}<=?`,
    operationId,
    now,
  );
}

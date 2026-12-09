/**
 * Part 66: the statuses of web_operations (the CHECK of migration 100, unchanged since), split into the ones still in flight and the
 * final ones. `status NOT IN (final)` cannot use an index, so on the alarm's hot path it read EVERY reply ever kept (measured: each
 * idle alarm ran it ~20 times, a full scan of web_operations each, ~1.4M rows per alarm at production size). `status IN (in flight)`
 * walks the (status, ...) indexes of migrations 100-102 and reads only the replies still in flight. Same rows, same answer.
 * tests/web/unit/web-operation-status-66.test.ts checks the split against the stored CHECK.
 */
export const FINAL_OPERATION_STATUSES = ['published', 'cancelled', 'failed'] as const;
export const OPEN_OPERATION_STATUSES = [
  'queued',
  'text_running',
  'text_ready',
  'audio_pending',
  'audio_running',
  'ready_to_publish',
  'retryable_failed',
  'unknown',
] as const;
const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(',');
/** = `status NOT IN ('published','cancelled','failed')`, index-driven. `alias` prefixes the column (e.g. 'o.'). */
export const openStatusSql = (alias = '') => `${alias}status IN (${list(OPEN_OPERATION_STATUSES)})`;
/** = `status NOT IN ('published','cancelled','failed','unknown')`, index-driven. */
export const runningStatusSql = (alias = '') =>
  `${alias}status IN (${list(OPEN_OPERATION_STATUSES.filter((s) => s !== 'unknown'))})`;

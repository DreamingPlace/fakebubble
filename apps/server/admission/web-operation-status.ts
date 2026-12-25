/**
 * The statuses of web_operations (migration 100's CHECK), split into in-flight and final states.
 * Using `status IN (in flight)` lets the alarm walk the (status, ...) indexes of migrations 100-102
 * instead of scanning the table with `status NOT IN (final)`.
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
/** A reply in one of these holds its player's and its conversation's lane: no other reply of theirs may start. */
export const holdsLaneSql = (alias = '') =>
  `${alias}status IN (${list(['text_running', 'text_ready', 'audio_pending', 'audio_running', 'ready_to_publish', 'retryable_failed'])})`;
/** = `status NOT IN ('published','cancelled','failed')`, index-driven. `alias` prefixes the column (e.g. 'o.'). */
export const openStatusSql = (alias = '') => `${alias}status IN (${list(OPEN_OPERATION_STATUSES)})`;
/** = `status NOT IN ('published','cancelled','failed','unknown')`, index-driven. */
export const runningStatusSql = (alias = '') =>
  `${alias}status IN (${list(OPEN_OPERATION_STATUSES.filter((s) => s !== 'unknown'))})`;

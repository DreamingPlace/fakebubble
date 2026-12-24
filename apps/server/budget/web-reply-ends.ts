import { WEB_LIMITS } from '../../../config/web-v1.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import { DomainError } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { failureLabel } from '../generation/text-wire.ts';
import { WEB_RESET_END_CODE } from '../../../packages/contracts/web-chat-reset.ts';
import { replyEndsInstalled, type HourKind, type ReplyOutcome, type ReplyStage } from './web-reply-ends-schema.ts';
import { holdsLaneSql } from '../admission/web-operation-status.ts';

/**
 * Why a reply ended. Every path that ends a reply as failed or cancelled calls `recordReplyEnd` INSIDE the transaction that ends it,
 * so the code, the stage and the end are one commit. Recording never changes whether a reply ends: it is a single guarded write that
 * is swallowed if it cannot run (a database without the step, a constraint), and it reads nothing it could refuse on.
 *
 * What is written: a fixed code, a stage, a fixed detail (the code of the refusal that was behind it), the provider NAME of the last call
 * (or `none`), times, and whether the budget guard was what refused. Never an id, an email, a nickname, an IP hash or any content: every
 * label is checked against LABEL before it is stored, and the table's own CHECKs say the same.
 */
type Db = Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>;
const LABEL = /^[A-Za-z0-9_.:,-]{1,128}$/;
export const safeLabel = (value: unknown): string | null =>
  typeof value === 'string' && LABEL.test(value) ? value : null;
/** A fixed code for an error: a domain code, or a code-shaped message; anything else is only INTERNAL_ERROR. */
export const errorLabel = (error: unknown): string =>
  safeLabel(error instanceof DomainError ? error.code : error instanceof Error ? error.message : null) ??
  'INTERNAL_ERROR';

/** The refusals of the budget guard and the budget Worker (a reservation that was not made). */
export const isBudgetRefusal = (code: string | null | undefined) =>
  !!code && /^WEB_(BUDGET|SHARED|CLOUD_BUDGET|EXTERNAL_CAPACITY)_/.test(code);

export const stageOfPhase = (phase: string | null | undefined): ReplyStage | null =>
  phase === 'draft' ? 'draft' : phase === 'review' ? 'review' : phase === 'speech' ? 'voice' : null;
/** Where a reply stood when it ended, from its status alone. */
export function stageOfStatus(status: string): ReplyStage {
  switch (status) {
    case 'queued':
      return 'queue';
    case 'text_running':
      return 'draft';
    case 'text_ready':
    case 'audio_pending':
    case 'audio_running':
      return 'voice';
    case 'unknown':
      return 'end-reconcile';
    default:
      return 'dispatch';
  }
}

const has = (store: Pick<Db, 'get'>, name: string) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);

/** The last provider call of a reply: its provider, phase, state and (when the receipt carries one) its fixed error code. */
export function lastCall(store: Pick<Db, 'get'>, operationId: string) {
  if (!has(store, 'web_external_attempts')) return null;
  const row = store.get<{
    provider: string;
    phase: string;
    dispatch_state: string;
    outcome: string | null;
    code: string | null;
    status: unknown;
    type: string | null;
  }>(
    `SELECT provider,phase,dispatch_state,outcome,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json)
        THEN coalesce(json_extract(receipt_json,'$.errorCode'),json_extract(receipt_json,'$.code')) END code,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json,'$.httpStatus') END status,
      CASE WHEN receipt_json IS NOT NULL AND json_valid(receipt_json) THEN json_extract(receipt_json,'$.errorType') END type
    FROM web_external_attempts WHERE operation_id=? ORDER BY created_at DESC,phase DESC LIMIT 1`,
    operationId,
  );
  if (!row) return null;
  const code = safeLabel(row.code);
  // What a refused call says about itself, as `CODE:status:type`; just the code when the provider gave no HTTP answer.
  return { ...row, code, label: failureLabel(code, row.status, row.type) ?? code };
}

/** A call that may have reached the provider: marked sent, result unknown, or answered. A call that was only prepared or never dispatched is not. */
const wasSent = (call: { dispatch_state: string; outcome: string | null }) =>
  call.dispatch_state === 'sent' ||
  call.dispatch_state === 'unknown' ||
  (call.dispatch_state === 'known' && call.outcome !== 'not_dispatched');

/**
 * The stage a refused or failed stage task was in: a budget refusal is `budget`; otherwise the phase of the last call when it got as far
 * as one that was marked sent; otherwise it never reached a provider and is `dispatch` (voice for an audio stage).
 */
export function stageOfStageError(
  store: Pick<Db, 'get'>,
  operationId: string,
  kind: 'text' | 'audio',
  error: unknown,
): ReplyStage {
  if (isBudgetRefusal(errorLabel(error))) return 'budget';
  const call = lastCall(store, operationId);
  if (call && wasSent(call)) return stageOfPhase(call.phase) ?? 'dispatch';
  return kind === 'audio' ? 'voice' : 'dispatch';
}

type Note = { note_stage: ReplyStage | null; note_code: string | null; note_count: number };
const noteOf = (store: Pick<Db, 'get'>, operationId: string): Note | undefined =>
  store.get<Note>('SELECT note_stage,note_code,note_count FROM web_reply_ends WHERE operation_id=?', operationId);

/**
 * A refusal that kept a reply from starting (a claim that threw, a stage task that threw before or after the call). The reply is not
 * over: it is retried, re-queued or ends later at its lease or deadline, and THAT end reads this note. At most one write per 5 s per
 * reply with the same code, so a refusal that repeats every second costs one row-write, not sixty.
 */
export function noteReplyStep(store: Db, operationId: string, now: number, stage: ReplyStage, error: unknown) {
  try {
    if (!replyEndsInstalled(store)) return;
    const code = errorLabel(error);
    const known = store.get<{ note_code: string | null; note_at: number | null; outcome: string | null }>(
      'SELECT note_code,note_at,outcome FROM web_reply_ends WHERE operation_id=?',
      operationId,
    );
    if (known?.outcome) return;
    if (known && known.note_code === code && known.note_at !== null && now - known.note_at < 5_000) return;
    store.run(
      `INSERT INTO web_reply_ends(operation_id,note_stage,note_code,note_count,note_at) VALUES (?,?,?,1,?)
      ON CONFLICT(operation_id) DO UPDATE SET note_stage=excluded.note_stage,note_code=excluded.note_code,
        note_count=note_count+1,note_at=excluded.note_at WHERE outcome IS NULL`,
      operationId,
      stage,
      code,
      now,
    );
  } catch {
    /* recording never affects a reply */
  }
}

/** Why a reply still queued at its end never started: the same conditions the claim checks, read once and named. */
function queuedWhy(store: Db, operationId: string, now: number): { code: string; detail: string | null } {
  const op = store.get<{ principal_id: string; conversation_id: string; text_queued_at: number | null }>(
    'SELECT principal_id,conversation_id,text_queued_at FROM web_operations WHERE id=?',
    operationId,
  );
  if (!op) return { code: 'QUEUE_WAIT_EXPIRED', detail: null };
  const count = (column: 'principal_id' | 'conversation_id') =>
    store.get<{ n: number }>(
      `SELECT count(*) n FROM web_operations WHERE ${column}=? AND id<>? AND ${holdsLaneSql()}`,
      column === 'principal_id' ? op.principal_id : op.conversation_id,
      operationId,
    )!.n;
  if (count('principal_id') >= WEB_LIMITS.maxPrincipalActive) return { code: 'QUEUE_LANE_BUSY', detail: 'PLAYER' };
  if (count('conversation_id') >= WEB_LIMITS.maxConversationActive)
    return { code: 'QUEUE_LANE_BUSY', detail: 'CONVERSATION' };
  if (
    (op.text_queued_at ?? 0) > now ||
    store.get(
      `SELECT 1 FROM web_operations o JOIN web_operations earlier ON earlier.principal_id=o.principal_id
      AND earlier.admission_seq<o.admission_seq AND earlier.status='queued' AND earlier.text_queued_at>?
      WHERE o.id=? LIMIT 1`,
      now,
      operationId,
    )
  )
    return { code: 'QUEUE_RATE_LIMIT_BACKOFF', detail: null };
  if (
    has(store, 'web_embed_attempts') &&
    store.get(
      "SELECT 1 FROM web_embed_attempts WHERE operation_id=? AND kind='query' AND state IN ('not_sent','sent')",
      operationId,
    )
  )
    return { code: 'QUEUE_EMBED_WAIT', detail: null };
  const running = store.get<{ n: number }>("SELECT count(*) n FROM web_operations WHERE status='text_running'")!.n;
  if (running >= webConcurrency(store).maxTextRunning) return { code: 'QUEUE_NO_SLOT', detail: null };
  return { code: 'QUEUE_WAIT_EXPIRED', detail: null };
}

/** Why a reply ended: the cause the ending path knows, completed from the reply's own rows. */
export type ReplyEndCause =
  | { reason: 'cancel' }
  | { reason: 'reset' }
  | { reason: 'skipped' }
  | { reason: 'expired'; byQueueWait: boolean }
  | { reason: 'unconfirmed' }
  | { reason: 'recovered_unsent' }
  | { reason: 'system_invalid'; code: string }
  | { reason: 'refused'; code: string; stage: 'dispatch' | 'voice' }
  | { reason: 'claim_fault'; code: string; stage: 'dispatch' | 'voice' }
  | { reason: 'voice_claim_refused'; code: string }
  | { reason: 'voice_claim_fault'; code: string }
  | { reason: 'forced'; refusal: string }
  | { reason: 'provider_failed' }
  | { reason: 'chain_exhausted' }
  | { reason: 'call_unconfirmed' }
  | { reason: 'fixed'; code: string; stage: ReplyStage }
  | { reason: 'finalized' };

function classify(store: Db, operationId: string, from: string, now: number, cause: ReplyEndCause) {
  const call = lastCall(store, operationId);
  const note = noteOf(store, operationId);
  const callStage = stageOfPhase(call?.phase);
  const base = { outcome: 'failed' as ReplyOutcome, detail: null as string | null };
  switch (cause.reason) {
    case 'cancel':
      return { ...base, outcome: 'cancelled' as ReplyOutcome, code: 'PLAYER_CANCELLED', stage: stageOfStatus(from) };
    case 'reset':
      // The player started the chat over: not a failure, and not the player cancelling one reply.
      return { ...base, outcome: 'cancelled' as ReplyOutcome, code: WEB_RESET_END_CODE, stage: stageOfStatus(from) };
    case 'skipped':
      // A group speaker whose turn the player talked over before it was written.
      return {
        ...base,
        outcome: 'cancelled' as ReplyOutcome,
        code: 'GROUP_SPEAKER_SKIPPED',
        stage: stageOfStatus(from),
      };
    case 'finalized':
      return { ...base, code: 'ADMISSION_FINALIZED', stage: 'admission' as ReplyStage };
    case 'refused':
      return { ...base, code: 'DISPATCH_REFUSED', stage: cause.stage as ReplyStage, detail: safeLabel(cause.code) };
    case 'claim_fault':
      // The claim of this reply failed the same way at every pass (a fault that is not a refusal); it is ended so it stops holding the queue.
      return { ...base, code: 'CLAIM_FAULT_REPEATED', stage: cause.stage as ReplyStage, detail: safeLabel(cause.code) };
    case 'voice_claim_refused':
      // The voice claim of this reply was refused for a reason about the reply itself; its reviewed text is published as text only.
      return { ...base, code: 'AUDIO_CLAIM_REFUSED', stage: 'voice' as ReplyStage, detail: safeLabel(cause.code) };
    case 'voice_claim_fault':
      // The voice claim failed the same way at every pass (a fault that is not a refusal); the reply is published as text only.
      return {
        ...base,
        code: 'AUDIO_CLAIM_FAULT_REPEATED',
        stage: 'voice' as ReplyStage,
        detail: safeLabel(cause.code),
      };
    case 'fixed':
      return { ...base, code: cause.code, stage: cause.stage };
    case 'system_invalid':
      return { ...base, code: safeLabel(cause.code) ?? 'INTERNAL_FAILURE', stage: 'dispatch' as ReplyStage };
    case 'forced':
      return { ...base, code: 'END_FORCED', stage: 'end-reconcile' as ReplyStage, detail: safeLabel(cause.refusal) };
    case 'provider_failed':
      return {
        ...base,
        code: 'PROVIDER_CALL_FAILED',
        stage: callStage ?? 'draft',
        detail: call?.label ?? note?.note_code ?? null,
      };
    case 'chain_exhausted':
      return {
        ...base,
        code: 'PROVIDER_CHAIN_EXHAUSTED',
        stage: callStage ?? 'draft',
        detail: call?.label ?? note?.note_code ?? null,
      };
    case 'call_unconfirmed':
      return {
        ...base,
        code: 'PROVIDER_UNCONFIRMED',
        stage: callStage ?? 'draft',
        detail: call?.label ?? note?.note_code ?? null,
      };
    case 'unconfirmed':
      return {
        ...base,
        code: 'PROVIDER_UNCONFIRMED',
        stage: from === 'unknown' ? ('end-reconcile' as ReplyStage) : (callStage ?? stageOfStatus(from)),
        detail: call?.label ?? note?.note_code ?? null,
      };
    case 'recovered_unsent':
      return {
        ...base,
        code: 'RECOVERED_NOT_SENT',
        stage: note?.note_stage ?? stageOfStatus(from),
        detail: note?.note_code ?? null,
      };
    case 'expired': {
      // A refusal that kept the reply from starting is the reason it ran out of time, whatever it was waiting for.
      if (note?.note_code && from !== 'text_ready' && from !== 'audio_pending')
        return { ...base, code: 'DISPATCH_REFUSED', stage: note.note_stage ?? 'dispatch', detail: note.note_code };
      if (from === 'queued') {
        const why = queuedWhy(store, operationId, now);
        // The queue wait never runs out behind the player's own reply; only the deadline does, and then the lane is the reason.
        if (!cause.byQueueWait && why.code !== 'QUEUE_LANE_BUSY')
          return { ...base, code: 'DEADLINE_EXPIRED', stage: 'queue' as ReplyStage };
        return { ...base, code: why.code, stage: 'queue' as ReplyStage, detail: why.detail };
      }
      if (from === 'text_ready' || from === 'audio_pending')
        return {
          ...base,
          code: cause.byQueueWait ? 'AUDIO_WAIT_EXPIRED' : 'DEADLINE_EXPIRED',
          stage: 'voice' as ReplyStage,
        };
      return {
        ...base,
        code: 'DEADLINE_EXPIRED',
        stage: from === 'text_running' ? (callStage ?? 'dispatch') : stageOfStatus(from),
        detail: call?.label ?? null,
      };
    }
  }
}

/**
 * Records the end of a reply, once. `from` is the status it ended from. Call it inside the ending transaction, after the update.
 * A reply that already has an end keeps it (the first one is the truth) and is not counted again.
 */
export function recordReplyEnd(
  store: Db,
  input: { operationId: string; now: number; from: string; cause: ReplyEndCause },
) {
  try {
    if (!replyEndsInstalled(store)) return;
    const { operationId, now, from } = input;
    const end = classify(store, operationId, from, now, input.cause);
    const call = lastCall(store, operationId);
    const note = noteOf(store, operationId);
    const op = store.get<{ created_at: number; text_queued_at: number | null; audio_queued_at: number | null }>(
      'SELECT created_at,text_queued_at,audio_queued_at FROM web_operations WHERE id=?',
      operationId,
    );
    const metrics = has(store, 'web_operation_metrics')
      ? store.get<{
          text_started_at: number | null;
          audio_started_at: number | null;
          text_queue_wait_ms: number | null;
          audio_queue_wait_ms: number | null;
          text_stage_ms: number | null;
          audio_stage_ms: number | null;
        }>(
          `SELECT text_started_at,audio_started_at,text_queue_wait_ms,audio_queue_wait_ms,text_stage_ms,audio_stage_ms
          FROM web_operation_metrics WHERE operation_id=?`,
          operationId,
        )
      : undefined;
    const since = (at: number | null | undefined) => (!at ? 0 : Math.max(0, now - at));
    const queueMs =
      (metrics?.text_queue_wait_ms ?? 0) +
      (metrics?.audio_queue_wait_ms ?? 0) +
      (from === 'queued' ? since(op?.text_queued_at || op?.created_at) : 0) +
      ((from === 'text_ready' || from === 'audio_pending') && metrics?.audio_queue_wait_ms == null
        ? since(op?.audio_queued_at)
        : 0);
    const runMs =
      (metrics?.text_stage_ms ?? (from === 'text_running' ? since(metrics?.text_started_at) : 0)) +
      (metrics?.audio_stage_ms ?? (from === 'audio_running' ? since(metrics?.audio_started_at) : 0));
    const detail = safeLabel(end.detail);
    const guard = isBudgetRefusal(detail) || isBudgetRefusal(note?.note_code) ? 1 : 0;
    const total = since(op?.created_at);
    // The provider of the last call that was actually sent; a call that was only prepared (never sent) names none.
    const provider = call && wasSent(call) ? (safeLabel(call.provider) ?? 'none') : 'none';
    const written = store.run(
      `INSERT INTO web_reply_ends(operation_id,outcome,ended_at,code,stage,detail,provider,queue_ms,run_ms,total_ms,guard_refused)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(operation_id) DO UPDATE SET outcome=excluded.outcome,ended_at=excluded.ended_at,code=excluded.code,
        stage=excluded.stage,detail=excluded.detail,provider=excluded.provider,queue_ms=excluded.queue_ms,
        run_ms=excluded.run_ms,total_ms=excluded.total_ms,guard_refused=excluded.guard_refused
      WHERE web_reply_ends.outcome IS NULL`,
      operationId,
      end.outcome,
      now,
      end.code,
      end.stage,
      detail,
      provider,
      queueMs,
      runMs,
      total,
      guard,
    ).changes;
    if (Number(written) === 1) countReplyHour(store, now, end.outcome, end.code, end.stage, queueMs, runMs);
  } catch {
    /* recording never affects a reply */
  }
}

const HOUR_MS = 3_600_000;
const KEEP_HOURS = 35 * 24;
/** Adds one event to its UTC hour. No id of any kind. */
export function countReplyHour(
  store: Pick<Db, 'get' | 'run'>,
  now: number,
  kind: HourKind,
  code: string,
  stage: ReplyStage,
  queueMs = 0,
  runMs = 0,
) {
  try {
    if (!replyEndsInstalled(store)) return;
    const hour = Math.floor(now / HOUR_MS);
    store.run(
      `INSERT INTO web_reply_hours(hour,kind,code,stage,n,queue_ms_total,run_ms_total,run_ms_max) VALUES (?,?,?,?,1,?,?,?)
      ON CONFLICT(hour,kind,code,stage) DO UPDATE SET n=n+1,queue_ms_total=queue_ms_total+excluded.queue_ms_total,
        run_ms_total=run_ms_total+excluded.run_ms_total,run_ms_max=max(run_ms_max,excluded.run_ms_max)`,
      hour,
      kind,
      safeLabel(code) ?? 'INTERNAL_ERROR',
      stage,
      Math.max(0, Math.trunc(queueMs)),
      Math.max(0, Math.trunc(runMs)),
      Math.max(0, Math.trunc(runMs)),
    );
    store.run('DELETE FROM web_reply_hours WHERE hour<?', hour - KEEP_HOURS);
  } catch {
    /* recording never affects a reply */
  }
}

/**
 * The two Worker-level events the business object reports (the budget breaker opening, the alarm's no-progress backoff) are counted
 * in their UTC hour next to the failure codes: kind, a fixed code, the duration of the cool-down or wait. Their console line is
 * unchanged; any other event is ignored.
 */
export function recordWorkerEvent(store: Pick<Db, 'get' | 'run'>, now: number, event: Record<string, unknown>) {
  if (event.event === 'web_budget_breaker_open')
    countReplyHour(store, now, 'breaker_open', 'WEB_BUDGET_BREAKER_OPEN', 'budget', 0, Number(event.coolDownMs) || 0);
  else if (event.event === 'web_alarm_no_progress')
    countReplyHour(
      store,
      now,
      'alarm_no_progress',
      safeLabel(event.source) ?? 'UNKNOWN_SOURCE',
      'queue',
      0,
      Number(event.waitMs) || 0,
    );
}

import { webCharacterPreviewsRunning } from '../characters/web-character-preview-schema.ts';
import { openStatusSql } from './web-operation-status.ts';
import { createHash } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { WebDispatchLedger } from '../budget/web-dispatch-ledger.ts';
import { WebProviderOffline } from '../generation/web-provider-offline.ts';
import { WEB_LIMITS } from '../../../config/web-v1.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import type { WebRuntimeStore as WebStore } from '../platform/web-store-contract.ts';
import {
  freezeInputSnapshot,
  readInputSnapshot,
  requireCurrentInputSnapshot,
} from '../generation/web-input-snapshot.ts';
import { requireWebContent, webContentLiveSql, webDataLifecycleEnabled } from './web-retention.ts';
import { freezeWebV7Request } from '../generation/web-v7-request.ts';
import { readWebV7Request } from '../generation/web-v7-request.ts';
import { applyTextReview, DROP_INVALID_METADATA, parseTextDraft } from '../generation/accepted-text-protocol.ts';
import type { SnapshotScope } from '../generation/web-input-snapshot.ts';
import { audioStartedExpr, metricsEnabled, recordAudioClaim, recordTextClaim } from './web-stage-metrics.ts';
import type { QueryVector } from '../generation/web-embed-runner.ts';
import { errorLabel, noteReplyStep } from '../budget/web-reply-ends.ts';

type Stage = 'text' | 'audio';
export interface WebCoordinatorLease {
  epoch: number;
  token: string;
  owner: string;
  expiresAt: number;
}
export interface WebStageClaim {
  operationId: string;
  stage: Stage;
  stageVersion: number;
  epoch: number;
  token: string;
  owner: string;
  principalId: string;
  worldId: string;
  conversationId: string;
  characterId: string;
  inputMessageId: string;
  deadlineAt: number;
  leaseExpiresAt: number;
  ordinal?: number;
  textDigest?: string;
  voiceVersion?: string;
}
interface SchedulerRow {
  epoch: number;
  coordinator_token: string | null;
  coordinator_expires_at: number;
  text_last_principal_id: string | null;
  audio_last_principal_id: string | null;
}
interface OperationRow {
  id: string;
  principal_id: string;
  world_id: string;
  conversation_id: string;
  character_id: string;
  input_message_id: string;
  stage_version: number;
  deadline_at: number;
  text_queued_at?: number;
  audio_wait_used_ms?: number | null;
  audio_wait_started_at?: number | null;
}

/**
 * Which operations a claim may take: the owner's content is live (webContentLiveSql, the one rule shared with
 * requireWebContent). Part 17i: a registered player - a signup bonus or an email login, also an invited player whose grant
 * lapsed - is claimed like any other live principal; before, only the guest-with-bonus and active-grant shapes were.
 */
export function claimRetention(schema: number, now: number, signupBonus = false) {
  if (schema !== 110 && schema !== 111 && schema !== 112 && schema < 113) return { sql: '', args: [] as number[] };
  const live = webContentLiveSql(schema, signupBonus, now);
  return {
    sql: `AND EXISTS (SELECT 1 FROM web_guest_retention r
      JOIN web_principals p ON p.id=r.principal_id WHERE r.principal_id=o.principal_id
      AND r.world_id=o.world_id AND ${live.sql})`,
    args: live.args,
  };
}

/** Internal durable stage primitives. No provider dispatch or successful publication. */
/** Refusals of the claim itself (who holds the scheduler, which version of the stage), as opposed to a refusal about the reply. */
const CLAIM_RACE_CODES: ReadonlySet<string> = new Set([
  'WEB_COORDINATOR_STALE',
  'WEB_STAGE_STALE',
  'WEB_STAGE_OWNER_REQUIRED',
  'WEB_OPERATION_STALE',
  'WEB_VOICE_SEGMENT_STALE',
]);
/**
 * How many passes in a row may fail the claim of the same reply with the same fault that is not a refusal (a storage error, a
 * defect) before the reply is ended. A pass runs every second while a reply is queued, so five is about five seconds: a storage
 * hiccup is over by then and the reply is claimed normally, while a fault that repeats is a property of that reply and would
 * otherwise hold every other player behind it until the 60 s queue wait ran out (the claim picks the same reply first at each pass,
 * and the pass stops at the throw).
 */
export const CLAIM_FAULT_LIMIT = 5;
/** Replies with a running count are few (only a reply whose claim just failed has one); the oldest goes when this many are counted. */
const CLAIM_FAULTS_KEPT = 100;
export class WebStageQueue {
  private readonly store: WebStore;
  /**
   * Consecutive claim failures per reply: the fault (its class and fixed code) and how many times in a row. In memory only, in this
   * queue: a restarted object counts again from one, which only delays the end of such a reply, and nothing is stored (no table, no
   * migration). A claim that commits, or a different fault, starts the count again; a refusal of the claim itself (CLAIM_RACE_CODES)
   * is not counted.
   */
  private readonly claimFaults = new Map<string, { fault: string; count: number }>();
  private readonly clock: Clock;
  private readonly nextId: () => string;
  /**
   * Query embeddings computed for operations that are not frozen yet, by operation id. In memory only: the vector
   * lives exactly until the request that needs it is frozen, and is never written to the database.
   */
  private readonly queryVectors: Map<string, QueryVector> | undefined;
  constructor(store: WebStore, clock: Clock, nextId: () => string, queryVectors?: Map<string, QueryVector>) {
    this.store = store;
    this.clock = clock;
    this.nextId = nextId;
    this.queryVectors = queryVectors;
  }

  /**
   * Attempts a provider rejected with HTTP 429 and that wait out a backoff still hold their provider slot, so a
   * retry never has to compete for capacity it already counted against.
   */
  private backingOff(stage: Stage) {
    if (!metricsEnabled(this.store)) return 0;
    // Part 66: driven from the OPEN operations (index on status): a stage waiting out a 429 belongs to a reply that is still open.
    // Before, it walked every not_sent attempt or every rejection ever recorded, on every pass (41k rows per alarm at 100k attempts).
    return this.store.get<{ n: number }>(
      // (CROSS JOIN fixes that order in SQLite: the planner must not drive from the state index of every attempt.)
      `SELECT count(*) n FROM web_operations o
        CROSS JOIN web_attempt_rejections r CROSS JOIN web_provider_attempts a
      WHERE r.operation_id=o.id AND a.operation_id=r.operation_id AND a.phase=r.phase AND a.ordinal=r.ordinal
        AND ${openStatusSql('o.')} AND a.state='not_sent' AND ${stage === 'text' ? "r.phase IN ('draft','review')" : "r.phase='speech'"}`,
    )!.n;
  }

  private now() {
    const now = this.clock.now();
    ensure(Number.isSafeInteger(now) && now >= 0, 'INVALID_TIME');
    return now;
  }

  private scheduler() {
    const schema = this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1;
    ensure(
      [102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112].includes(schema) ||
        (schema >= 113 && webDataLifecycleEnabled(this.store)),
      'WEB_ADMISSION_ORDER_MIGRATION_REQUIRED',
    );
    const row = this.store.get<SchedulerRow>('SELECT * FROM web_scheduler_state WHERE singleton=1');
    ensure(row, 'WEB_SCHEDULER_MISSING');
    return row;
  }

  /** Only an expired/missing coordinator may advance the epoch; ordinary opens never do. */
  acquireCoordinator(owner: string): WebCoordinatorLease {
    ensure(owner.length > 0, 'WEB_COORDINATOR_OWNER_REQUIRED');
    return this.store.transaction(() => {
      const now = this.now(),
        row = this.scheduler();
      ensure(row.coordinator_expires_at <= now, 'WEB_COORDINATOR_BUSY');
      const token = this.nextId(),
        epoch = row.epoch + 1,
        expiresAt = now + WEB_LIMITS.coordinatorLeaseMs;
      ensure(
        this.store.run(
          `UPDATE web_scheduler_state SET epoch=?,coordinator_token=?,coordinator_expires_at=?
        WHERE singleton=1 AND epoch=? AND coordinator_expires_at<=?`,
          epoch,
          token,
          expiresAt,
          row.epoch,
          now,
        ).changes === 1,
        'WEB_COORDINATOR_STALE',
      );
      return { epoch, token, owner, expiresAt };
    });
  }

  renewCoordinator(lease: WebCoordinatorLease): WebCoordinatorLease {
    return this.store.transaction(() => {
      const now = this.now();
      this.validateCoordinator(lease, now);
      const expiresAt = now + WEB_LIMITS.coordinatorLeaseMs;
      ensure(
        this.store.run(
          `UPDATE web_scheduler_state SET coordinator_expires_at=?
        WHERE singleton=1 AND epoch=? AND coordinator_token=? AND coordinator_expires_at>?`,
          expiresAt,
          lease.epoch,
          lease.token,
          now,
        ).changes === 1,
        'WEB_COORDINATOR_STALE',
      );
      return { ...lease, expiresAt };
    });
  }

  releaseCoordinator(lease: WebCoordinatorLease) {
    return this.store.transaction(() => {
      const now = this.now();
      this.validateCoordinator(lease, now);
      ensure(
        this.store.run(
          `UPDATE web_scheduler_state SET coordinator_expires_at=? WHERE singleton=1
        AND epoch=? AND coordinator_token=? AND coordinator_expires_at>?`,
          now,
          lease.epoch,
          lease.token,
          now,
        ).changes === 1,
        'WEB_COORDINATOR_STALE',
      );
    });
  }

  private validateCoordinator(lease: WebCoordinatorLease, now: number) {
    const row = this.scheduler();
    ensure(
      row.epoch === lease.epoch && row.coordinator_token === lease.token && row.coordinator_expires_at > now,
      'WEB_COORDINATOR_STALE',
    );
    return row;
  }

  claimText(coordinator: WebCoordinatorLease, owner: string): WebStageClaim | null {
    const claim = this.claim('text', coordinator, owner);
    // The claim committed: its request is frozen (with or without the vector), so the vector has served its purpose.
    if (claim) this.queryVectors?.delete(claim.operationId);
    return claim;
  }

  /** Reclaims only trusted known output; already sent phases are never resent. */
  resumeKnownText(coordinator: WebCoordinatorLease, operationId: string, owner: string): WebStageClaim {
    const schema = this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1;
    ensure(
      owner.length > 0 &&
        ([109, 110, 111, 112].includes(schema) || (schema >= 113 && webDataLifecycleEnabled(this.store))),
      'WEB_LOCAL_MIGRATION_REQUIRED',
    );
    return this.store.transaction(() => {
      const now = this.now();
      this.validateCoordinator(coordinator, now);
      const op = this.store.get<OperationRow & { lease_epoch: number | null; lease_expires_at: number | null }>(
        `SELECT * FROM web_operations WHERE id=? AND status='text_running' AND quota_state='reserved'
          AND deadline_at>?`,
        operationId,
        now,
      );
      ensure(
        op && (op.lease_epoch !== coordinator.epoch || op.lease_expires_at === null || op.lease_expires_at <= now),
        'WEB_STAGE_STALE',
      );
      requireWebContent(this.store, this.clock, op.principal_id, op.world_id);
      const request = readWebV7Request(this.store, operationId);
      if (schema >= 113) {
        const known = this.store.all<{
          phase: string;
          request_digest: string;
          payload_json: string;
          sha256: string;
          state: string;
          outcome: string;
        }>(
          `SELECT x.phase,x.request_digest,x.payload_json,x.sha256,a.state,a.outcome
            FROM web_provider_outputs x JOIN web_provider_attempts a
              ON a.operation_id=x.operation_id AND a.phase=x.phase AND a.ordinal=x.ordinal
            WHERE x.operation_id=? AND x.phase IN ('draft','review') ORDER BY x.phase`,
          operationId,
        );
        ensure(
          known.length >= 1 &&
            known.length <= 2 &&
            known.some((row) => row.phase === 'draft') &&
            known.every(
              (row) =>
                row.request_digest === request.row.request_digest &&
                row.state === 'known' &&
                row.outcome === 'succeeded' &&
                createHash('sha256').update(row.payload_json).digest('hex') === row.sha256,
            ),
          'WEB_TEXT_OUTPUT_INCOMPLETE',
        );
      } else {
        const known = this.store.all<{
          phase: string;
          request_digest: string;
          output_json: string;
          output_digest: string;
        }>(`SELECT * FROM web_local_text_outputs WHERE operation_id=? ORDER BY phase`, operationId);
        ensure(
          known.length >= 1 &&
            known.length <= 2 &&
            known.some((row) => row.phase === 'draft') &&
            known.every(
              (row) =>
                row.request_digest === request.row.request_digest &&
                createHash('sha256').update(row.output_json).digest('hex') === row.output_digest,
            ),
          'WEB_TEXT_OUTPUT_INCOMPLETE',
        );
      }
      ensure(
        !this.store.get(
          `SELECT 1 FROM web_external_attempts WHERE operation_id=? AND
        (dispatch_state!='known' OR outcome!='succeeded')`,
          operationId,
        ),
        'WEB_DISPATCH_IN_FLIGHT',
      );
      ensure(
        !this.store.get(
          schema >= 113
            ? `SELECT 1 FROM web_external_attempts a
        LEFT JOIN web_provider_outputs x ON x.operation_id=a.operation_id AND x.phase=a.phase
        WHERE a.operation_id=? AND a.stage='text' AND a.dispatch_state='known'
          AND a.outcome='succeeded' AND x.operation_id IS NULL`
            : `SELECT 1 FROM web_external_attempts a
        LEFT JOIN web_local_text_outputs x ON x.operation_id=a.operation_id AND x.phase=a.phase
        WHERE a.operation_id=? AND a.stage='text' AND a.dispatch_state='known'
          AND a.outcome='succeeded' AND x.operation_id IS NULL`,
          operationId,
        ),
        'WEB_TEXT_OUTPUT_INCOMPLETE',
      );
      const token = this.nextId(),
        until = Math.min(now + WEB_LIMITS.textLeaseMs, op.deadline_at);
      ensure(
        this.store.run(
          `UPDATE web_operations SET stage_version=stage_version+1,lease_epoch=?,
        lease_token=?,lease_owner=?,lease_expires_at=? WHERE id=? AND status='text_running'
        AND stage_version=? AND quota_state='reserved' AND deadline_at>?`,
          coordinator.epoch,
          token,
          owner,
          until,
          operationId,
          op.stage_version,
          now,
        ).changes === 1,
        'WEB_STAGE_STALE',
      );
      return {
        operationId,
        stage: 'text',
        stageVersion: op.stage_version + 1,
        epoch: coordinator.epoch,
        token,
        owner,
        principalId: op.principal_id,
        worldId: op.world_id,
        conversationId: op.conversation_id,
        characterId: op.character_id,
        inputMessageId: op.input_message_id,
        deadlineAt: op.deadline_at,
        leaseExpiresAt: until,
      };
    });
  }

  claimAudio(coordinator: WebCoordinatorLease, owner: string): WebStageClaim | null {
    if (
      [
        105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126,
        127, 128, 129, 130, 131,
      ].includes(this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1)
    )
      return this.claimSyntheticAudio(coordinator, owner);
    return this.claim('audio', coordinator, owner);
  }

  private claimSyntheticAudio(coordinator: WebCoordinatorLease, owner: string): WebStageClaim | null {
    ensure(owner.length > 0, 'WEB_STAGE_OWNER_REQUIRED');
    // A claim that throws rolls back with its transaction; the reply it was for keeps the reason, outside it, for what follows.
    let attempting: string | null = null;
    try {
      const claimed = this.claimSyntheticAudioIn(coordinator, owner, (operationId) => (attempting = operationId));
      if (claimed) this.claimFaults.delete(claimed.operationId);
      return claimed;
    } catch (error) {
      if (!attempting) throw error;
      return this.claimFailed('audio', coordinator, attempting, error, true);
    }
  }

  private claimSyntheticAudioIn(
    coordinator: WebCoordinatorLease,
    owner: string,
    attempt: (operationId: string) => void,
  ): WebStageClaim | null {
    return this.store.transaction(() => {
      const now = this.now(),
        scheduler = this.validateCoordinator(coordinator, now);
      const schema = this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1;
      ensure(
        [
          105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126,
          127, 128, 129, 130, 131,
        ].includes(schema) &&
          (schema < 113 || webDataLifecycleEnabled(this.store)),
        'WEB_SYNTHETIC_VOICE_MIGRATION_REQUIRED',
      );
      const table = schema >= 113 ? 'web_provider_voice_segments' : 'web_synthetic_voice_segments';
      const retention = claimRetention(schema, now, this.store.publicFreeTier === true);
      if (
        this.store.get<{ n: number }>("SELECT count(*) n FROM web_operations WHERE status='audio_running'")!.n +
          this.backingOff('audio') >=
        webConcurrency(this.store).maxAudioRunning
      )
        return null;
      const operation = this.store.get<OperationRow & { ordinal: number; text_digest: string; voice_version: string }>(
        `SELECT o.*,s.ordinal,s.text_digest,s.voice_version FROM web_operations o
          JOIN ${table} s ON s.operation_id=o.id AND s.state='pending'
            AND s.ordinal=(SELECT min(other.ordinal) FROM ${table} other
              WHERE other.operation_id=o.id AND other.state='pending')
          WHERE o.status IN ('text_ready','audio_pending') AND o.quota_state='reserved'
            AND o.audio_wait_started_at IS NOT NULL AND o.audio_wait_used_ms IS NOT NULL
            AND o.audio_wait_started_at<=?
            AND (o.audio_wait_used_ms+?-o.audio_wait_started_at<? OR ${audioStartedExpr(this.store, 'o')})
            AND o.deadline_at>?
            ${retention.sql}
            ${
              metricsEnabled(this.store)
                ? 'AND NOT EXISTS (SELECT 1 FROM web_operation_metrics f WHERE f.operation_id=o.id AND f.fallback_reason IS NOT NULL)'
                : ''
            }
            AND (SELECT count(*) FROM web_operations other WHERE other.principal_id=o.principal_id
              AND other.id<>o.id AND other.status IN
              ('text_running','text_ready','audio_pending','audio_running','ready_to_publish','retryable_failed'))<?
            AND (SELECT count(*) FROM web_operations other WHERE other.conversation_id=o.conversation_id
              AND other.id<>o.id AND other.status IN
              ('text_running','text_ready','audio_pending','audio_running','ready_to_publish','retryable_failed'))<?
          ORDER BY CASE WHEN o.principal_id>? THEN 0 ELSE 1 END,o.principal_id,o.admission_seq LIMIT 1`,
        now,
        now,
        WEB_LIMITS.queueWaitMs,
        now,
        ...retention.args,
        WEB_LIMITS.maxPrincipalActive,
        WEB_LIMITS.maxConversationActive,
        scheduler.audio_last_principal_id ?? '',
      );
      if (!operation) return null;
      attempt(operation.id);
      requireWebContent(this.store, this.clock, operation.principal_id, operation.world_id);
      const token = this.nextId(),
        leaseExpiresAt = Math.min(now + WEB_LIMITS.audioLeaseMs, operation.deadline_at);
      const version = operation.stage_version + 1;
      ensure(
        this.store.run(
          `UPDATE web_operations SET status='audio_running',stage_version=stage_version+1,
        lease_epoch=?,lease_token=?,lease_owner=?,lease_expires_at=?,
        audio_wait_used_ms=audio_wait_used_ms+?-audio_wait_started_at,audio_wait_started_at=NULL
        WHERE id=? AND stage_version=? AND status IN ('text_ready','audio_pending')
          AND quota_state='reserved' AND audio_wait_started_at IS NOT NULL AND deadline_at>?`,
          coordinator.epoch,
          token,
          owner,
          leaseExpiresAt,
          now,
          operation.id,
          operation.stage_version,
          now,
        ).changes === 1,
        'WEB_STAGE_STALE',
      );
      ensure(
        this.store.run(
          `UPDATE ${table} SET state='running',claim_stage_version=?,
        claim_epoch=?,claim_token=? WHERE operation_id=? AND ordinal=? AND state='pending'`,
          version,
          coordinator.epoch,
          token,
          operation.id,
          operation.ordinal,
        ).changes === 1,
        'WEB_VOICE_SEGMENT_STALE',
      );
      this.store.run(
        `UPDATE web_scheduler_state SET audio_last_principal_id=? WHERE singleton=1 AND epoch=?`,
        operation.principal_id,
        coordinator.epoch,
      );
      recordAudioClaim(
        this.store,
        operation.id,
        now,
        (operation.audio_wait_used_ms ?? 0) + now - (operation.audio_wait_started_at ?? now),
      );
      return {
        operationId: operation.id,
        stage: 'audio',
        stageVersion: version,
        epoch: coordinator.epoch,
        token,
        owner,
        principalId: operation.principal_id,
        worldId: operation.world_id,
        conversationId: operation.conversation_id,
        characterId: operation.character_id,
        inputMessageId: operation.input_message_id,
        deadlineAt: operation.deadline_at,
        leaseExpiresAt,
        ordinal: operation.ordinal,
        textDigest: operation.text_digest,
        voiceVersion: operation.voice_version,
      };
    });
  }

  /** Counts one more failed claim of this reply and returns how many in a row have now failed with this same fault. */
  private countClaimFault(operationId: string, error: unknown) {
    const fault = `${error instanceof Error ? error.name : typeof error}:${errorLabel(error)}`;
    const known = this.claimFaults.get(operationId);
    const count = known?.fault === fault ? known.count + 1 : 1;
    this.claimFaults.delete(operationId);
    this.claimFaults.set(operationId, { fault, count });
    if (this.claimFaults.size > CLAIM_FAULTS_KEPT) this.claimFaults.delete(this.claimFaults.keys().next().value!);
    return count;
  }

  private claim(stage: Stage, coordinator: WebCoordinatorLease, owner: string): WebStageClaim | null {
    ensure(owner.length > 0, 'WEB_STAGE_OWNER_REQUIRED');
    // A claim that throws rolls back with its transaction; the reply it was for keeps the reason, outside it, for the end that follows.
    let attempting: string | null = null;
    try {
      const claimed = this.store.transaction(() => {
        const now = this.now(),
          scheduler = this.validateCoordinator(coordinator, now);
        const running = stage === 'text' ? 'text_running' : 'audio_running';
        const limit =
          stage === 'text' ? webConcurrency(this.store).maxTextRunning : webConcurrency(this.store).maxAudioRunning;
        const count = this.store.get<{ n: number }>('SELECT count(*) n FROM web_operations WHERE status=?', running)!.n;
        if (count + (stage === 'text' ? webCharacterPreviewsRunning(this.store) : 0) + this.backingOff(stage) >= limit)
          return null;
        const cursor = stage === 'text' ? scheduler.text_last_principal_id : scheduler.audio_last_principal_id;
        const schema = this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1;
        const statuses = stage === 'text' ? "o.status='queued'" : "o.status IN ('text_ready','audio_pending')";
        const queuedAt = stage === 'text' ? 'o.text_queued_at' : 'o.audio_queued_at';
        // An operation whose query embedding is in flight is not claimed yet: the request is frozen with the final recall
        // result. The embedding has its own short timeout, after which it is no longer in flight.
        const embedGate =
          schema >= 116
            ? `AND NOT EXISTS (SELECT 1 FROM web_embed_attempts q WHERE q.operation_id=o.id AND q.kind='query'
        AND q.state IN ('not_sent','sent'))`
            : '';
        const candidate =
          stage === 'text'
            ? embedGate
            : 'AND EXISTS (SELECT 1 FROM web_reviewed_candidates c WHERE c.operation_id=o.id)';
        const retention = claimRetention(schema, now, this.store.publicFreeTier === true);
        // A principal's earlier operation waiting out a provider 429 backoff keeps its place: later ones do not jump it.
        const backoffGuard = `AND NOT EXISTS (SELECT 1 FROM web_operations earlier WHERE earlier.principal_id=o.principal_id
        AND earlier.admission_seq<o.admission_seq AND earlier.status='queued' AND earlier.text_queued_at>?)`;
        const operation = this.store.get<OperationRow>(
          `SELECT o.* FROM web_operations o WHERE ${statuses}
        AND o.quota_state='reserved' AND ${queuedAt} IS NOT NULL
        AND ${queuedAt}<=? AND ?<min(${queuedAt}+?,o.deadline_at)
        ${candidate} ${retention.sql} ${stage === 'text' ? backoffGuard : ''}
        AND (SELECT count(*) FROM web_operations other WHERE other.principal_id=o.principal_id
          AND other.id<>o.id AND other.status IN
          ('text_running','text_ready','audio_pending','audio_running','ready_to_publish','retryable_failed'))<?
        AND (SELECT count(*) FROM web_operations other WHERE other.conversation_id=o.conversation_id
          AND other.id<>o.id AND other.status IN
          ('text_running','text_ready','audio_pending','audio_running','ready_to_publish','retryable_failed'))<?
        ORDER BY CASE WHEN o.principal_id>? THEN 0 ELSE 1 END,o.principal_id,o.admission_seq LIMIT 1`,
          now,
          now,
          WEB_LIMITS.queueWaitMs,
          ...retention.args,
          ...(stage === 'text' ? [now] : []),
          WEB_LIMITS.maxPrincipalActive,
          WEB_LIMITS.maxConversationActive,
          cursor ?? '',
        );
        if (!operation) return null;
        attempting = operation.id;
        requireWebContent(this.store, this.clock, operation.principal_id, operation.world_id);
        // A stage returned after an HTTP 429 is claimed again against the same frozen input and request.
        if (
          stage === 'text' &&
          schema >= 106 &&
          !this.store.get('SELECT 1 FROM web_input_snapshots WHERE operation_id=?', operation.id)
        )
          freezeInputSnapshot(this.store, operation.id, now);
        if (
          stage === 'text' &&
          schema >= 108 &&
          !this.store.get('SELECT 1 FROM web_v7_requests WHERE operation_id=?', operation.id)
        )
          freezeWebV7Request(this.store, operation.id, now, this.queryVectors?.get(operation.id));
        const token = this.nextId(),
          leaseExpiresAt = Math.min(
            now + (stage === 'text' ? WEB_LIMITS.textLeaseMs : WEB_LIMITS.audioLeaseMs),
            operation.deadline_at,
          );
        ensure(
          this.store.run(
            `UPDATE web_operations SET status=?,stage_version=stage_version+1,
        lease_epoch=?,lease_token=?,lease_owner=?,lease_expires_at=?
        WHERE id=? AND stage_version=? AND deadline_at>? AND status ${stage === 'text' ? "='queued'" : "IN ('text_ready','audio_pending')"}`,
            running,
            coordinator.epoch,
            token,
            owner,
            leaseExpiresAt,
            operation.id,
            operation.stage_version,
            now,
          ).changes === 1,
          'WEB_STAGE_STALE',
        );
        const cursorColumn = stage === 'text' ? 'text_last_principal_id' : 'audio_last_principal_id';
        this.store.run(
          `UPDATE web_scheduler_state SET ${cursorColumn}=? WHERE singleton=1 AND epoch=?`,
          operation.principal_id,
          coordinator.epoch,
        );
        if (stage === 'text') recordTextClaim(this.store, operation.id, operation.text_queued_at ?? now, now);
        return {
          operationId: operation.id,
          stage,
          stageVersion: operation.stage_version + 1,
          epoch: coordinator.epoch,
          token,
          owner,
          principalId: operation.principal_id,
          worldId: operation.world_id,
          conversationId: operation.conversation_id,
          characterId: operation.character_id,
          inputMessageId: operation.input_message_id,
          deadlineAt: operation.deadline_at,
          leaseExpiresAt,
        };
      });
      if (claimed) this.claimFaults.delete(claimed.operationId);
      return claimed;
    } catch (error) {
      if (!attempting) throw error;
      return this.claimFailed(stage, coordinator, attempting, error, false);
    }
  }

  /**
   * What a failed claim does to the reply it was for, for the text claim and the voice claim alike. Returns null when the reply was
   * ended here, and throws the error when it stays queued.
   *
   * A refusal about the reply itself (its request, its data, its player's content) would come back identically at every pass until
   * the queue wait ran out, and every later message of the conversation with it: it ends the reply once, now. A refusal about the
   * claim (a stale coordinator or stage, a lost race) says nothing about the reply: it stays queued, as before. Anything else (a
   * storage error, a defect) may be a moment's fault, so the reply stays queued too; but the claim takes the same reply first at every
   * pass and the pass stops at the throw, so a fault that repeats for it holds every other player back until the queue wait ends them
   * (for a reply that has already started its voice, until its deadline). After CLAIM_FAULT_LIMIT passes in a row it ends the reply once.
   *
   * What "ends" means depends on the claim. A text claim that never worked leaves nothing to show: the reply fails, with its own code.
   * A voice claim that never worked leaves a reviewed text: it is published as text only, as for a voice that waited too long.
   */
  private claimFailed(
    stage: Stage,
    coordinator: WebCoordinatorLease,
    operationId: string,
    error: unknown,
    /** The voice claim of a reply that has its reviewed text (`claimSyntheticAudio`): the one that ends as text only. */
    voiceToText: boolean,
  ): null {
    noteReplyStep(this.store, operationId, this.clock.now(), voiceToText ? 'voice' : 'dispatch', error);
    const refusal = error instanceof DomainError;
    if (refusal ? CLAIM_RACE_CODES.has(error.code) : this.countClaimFault(operationId, error) < CLAIM_FAULT_LIMIT)
      throw error;
    try {
      if (voiceToText) this.endVoiceClaim(coordinator, operationId, refusal ? error.code : errorLabel(error), refusal);
      else {
        const ledger = new WebDispatchLedger(this.store, this.clock);
        if (refusal) ledger.failRefused(coordinator, operationId, stage, error.code);
        else ledger.failRepeatedClaim(coordinator, operationId, stage, errorLabel(error));
      }
    } catch {
      // It could not be ended here (already ended, moved on, coordinator replaced, or for a voice: the text cannot be published from
      // here): the original error is what is reported.
      throw error;
    }
    this.claimFaults.delete(operationId);
    return null;
  }

  /**
   * Voice attempts released at zero by `endVoiceClaim`, not yet settled in the shared budget (the executor takes them each pass; a
   * restart settles them from the durable queue of known calls). Keys only: no id leaves the process.
   */
  private readonly voiceSettlements: { operationId: string; phase: string; ordinal: number }[] = [];
  takeVoiceSettlements() {
    return this.voiceSettlements.splice(0);
  }

  /**
   * Ends the voice stage of a reply whose voice claim failed for good: its reviewed text is published as text only, through the
   * publication that already exists for a voice that gave up (the decision is recorded here; the executor's pass publishes it as
   * origin text_fallback). No provider call is made or retried, and an attempt that is not known (UNKNOWN, still sent) is never touched.
   * The player's content being blocked would refuse that publication too, so then the reply fails like a refused text claim.
   */
  private endVoiceClaim(coordinator: WebCoordinatorLease, operationId: string, code: string, refusal: boolean) {
    const offline = new WebProviderOffline(this.store, this.clock);
    this.store.transaction(() => {
      this.validateCoordinator(coordinator, this.now());
      const op = this.store.get<{ principal_id: string; world_id: string }>(
        'SELECT principal_id,world_id FROM web_operations WHERE id=?',
        operationId,
      );
      ensure(op, 'WEB_OPERATION_STALE');
      try {
        requireWebContent(this.store, this.clock, op.principal_id, op.world_id);
      } catch (blocked) {
        if (!(blocked instanceof DomainError)) throw blocked;
        new WebDispatchLedger(this.store, this.clock).failRefused(coordinator, operationId, 'audio', blocked.code);
        return;
      }
      const settled = offline.beginVoiceClaimFallback(operationId, {
        reason: refusal ? 'voice_claim_refused' : 'voice_claim_fault',
        code,
      });
      this.voiceSettlements.push(...settled);
    });
  }

  /** Scoped read of committed source material; does not grant a stage lease. */
  inputSnapshot(scope: SnapshotScope) {
    ensure(
      (this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1) >= 106,
      'WEB_INPUT_SNAPSHOT_MIGRATION_REQUIRED',
    );
    return readInputSnapshot(this.store, scope);
  }

  /** Fake-provider draft and independent audit must pass the accepted v7 protocol before release. */
  completeReviewedText(claim: WebStageClaim, input: { draft: unknown; review: unknown }) {
    ensure(claim.stage === 'text', 'WEB_STAGE_STALE');
    ensure(
      [108, 109, 110, 111, 112].includes(
        this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1,
      ),
      'WEB_FULL_REVIEW_MIGRATION_REQUIRED',
    );
    const frozen = readWebV7Request(this.store, claim.operationId);
    const candidate = applyTextReview(
      input.review,
      parseTextDraft(input.draft, frozen.request),
      frozen.request,
      DROP_INVALID_METADATA,
    );
    const serialized = JSON.stringify(candidate),
      candidateDigest = createHash('sha256').update(serialized).digest('hex');
    const outputDigests = {
      draft: createHash('sha256').update(JSON.stringify(input.draft)).digest('hex'),
      review: createHash('sha256').update(JSON.stringify(input.review)).digest('hex'),
    };
    return this.store.transaction(() => {
      const now = this.now(),
        scheduler = this.scheduler();
      requireWebContent(this.store, this.clock, claim.principalId, claim.worldId);
      ensure(scheduler.epoch === claim.epoch && scheduler.coordinator_expires_at > now, 'WEB_COORDINATOR_STALE');
      const snapshot = requireCurrentInputSnapshot(this.store, {
        operation_id: claim.operationId,
        principal_id: claim.principalId,
        world_id: claim.worldId,
        conversation_id: claim.conversationId,
        character_id: claim.characterId,
        input_message_id: claim.inputMessageId,
      });
      const current = readWebV7Request(this.store, claim.operationId);
      ensure(
        current.row.request_digest === frozen.row.request_digest &&
          current.row.player_id === snapshot.player_id &&
          current.row.principal_id === claim.principalId,
        'WEB_V7_REQUEST_STALE',
      );
      const attempts = this.store.all<{
        phase: string;
        dispatch_state: string;
        outcome: string;
        receipt_json: string;
        usage_json: string;
      }>(
        `SELECT phase,dispatch_state,outcome,receipt_json,usage_json
          FROM web_external_attempts WHERE operation_id=? AND stage='text'`,
        claim.operationId,
      );
      ensure(
        attempts.length === 2 &&
          ['draft', 'review'].every((phase) =>
            attempts.some(
              (a) =>
                a.phase === phase &&
                a.dispatch_state === 'known' &&
                a.outcome === 'succeeded' &&
                a.receipt_json !== null &&
                a.usage_json !== null,
            ),
          ),
        'WEB_TEXT_RECEIPTS_INCOMPLETE',
      );
      for (const phase of ['draft', 'review'] as const) {
        let receipt: unknown;
        try {
          receipt = JSON.parse(attempts.find((a) => a.phase === phase)!.receipt_json);
        } catch {
          receipt = null;
        }
        ensure(
          receipt !== null &&
            typeof receipt === 'object' &&
            !Array.isArray(receipt) &&
            (receipt as Record<string, unknown>).origin === 'synthetic_test' &&
            (receipt as Record<string, unknown>).outputDigest === outputDigests[phase],
          'WEB_TEXT_RECEIPT_OUTPUT_MISMATCH',
        );
      }
      ensure(
        this.store.run(
          `UPDATE web_operations SET status='text_ready',stage_version=stage_version+1,
        audio_queued_at=?,audio_wait_used_ms=0,audio_wait_started_at=?,
        lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
        WHERE id=? AND status='text_running' AND stage_version=? AND lease_epoch=? AND lease_token=?
          AND lease_owner=? AND lease_expires_at>? AND deadline_at>? AND principal_id=? AND world_id=?
          AND conversation_id=? AND character_id=? AND input_message_id=?`,
          now,
          now,
          claim.operationId,
          claim.stageVersion,
          claim.epoch,
          claim.token,
          claim.owner,
          now,
          now,
          claim.principalId,
          claim.worldId,
          claim.conversationId,
          claim.characterId,
          claim.inputMessageId,
        ).changes === 1,
        'WEB_STAGE_STALE',
      );
      this.store.run(
        `INSERT INTO web_v7_candidates VALUES (?,?,?,?,?,?,?,?)`,
        claim.operationId,
        current.row.request_digest,
        serialized,
        candidateDigest,
        attempts.find((a) => a.phase === 'draft')!.receipt_json,
        attempts.find((a) => a.phase === 'review')!.receipt_json,
        'synthetic_test',
        now,
      );
      this.store.run(
        `INSERT INTO web_reviewed_candidates(operation_id,input_message_id,narrative_json,
        input_version,character_version,template_version,voice_version,access_revision,
        text_usage_json,reviewed_at,asset_eligible) VALUES (?,?,?,?,?,?,?,?,?,?,1)`,
        claim.operationId,
        claim.inputMessageId,
        JSON.stringify(candidate.bubbles.map((b) => b.text)),
        snapshot.input_digest,
        String(snapshot.template_version),
        snapshot.template_digest,
        current.row.voice_version,
        snapshot.access_revision,
        JSON.stringify(Object.fromEntries(attempts.map((a) => [a.phase, JSON.parse(a.usage_json)]))),
        now,
      );
      for (const [ordinal, bubble] of candidate.bubbles.entries())
        this.store.run(
          `INSERT INTO
        web_synthetic_voice_segments(operation_id,ordinal,text_digest,voice_version,state,asset_eligible)
        VALUES (?,?,?,?,'pending',1)`,
          claim.operationId,
          ordinal,
          createHash('sha256').update(bubble.text).digest('hex'),
          current.row.voice_version,
        );
      return {
        operationId: claim.operationId,
        candidateDigest,
        status: 'text_ready' as const,
        stageVersion: claim.stageVersion + 1,
      };
    });
  }

  /** A reviewed synthetic candidate releases the text slot, but remains private and unpublished. */
  completeText(
    claim: WebStageClaim,
    candidate: {
      narrative: string[];
      inputVersion: string;
      characterVersion: string;
      templateVersion: string;
      voiceVersion: string;
      accessRevision: number;
      usage: unknown;
    },
  ) {
    ensure(
      claim.stage === 'text' &&
        candidate.narrative.length > 0 &&
        candidate.narrative.every((text) => typeof text === 'string' && text.length > 0) &&
        [candidate.inputVersion, candidate.characterVersion, candidate.templateVersion, candidate.voiceVersion].every(
          Boolean,
        ) &&
        Number.isSafeInteger(candidate.accessRevision) &&
        candidate.accessRevision > 0 &&
        candidate.usage !== undefined,
      'WEB_CANDIDATE_INVALID',
    );
    return this.store.transaction(() => {
      const now = this.now(),
        scheduler = this.scheduler();
      ensure(scheduler.epoch === claim.epoch, 'WEB_STAGE_STALE');
      const schema = this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version;
      ensure(schema !== undefined && schema < 108, 'WEB_FULL_REVIEW_REQUIRED');
      if (schema === 104 || schema === 105 || schema === 106 || schema === 107) {
        ensure(scheduler.coordinator_expires_at > now, 'WEB_COORDINATOR_STALE');
        ensure(
          !this.store.get(
            `SELECT 1 FROM web_external_attempts
          WHERE operation_id=? AND (dispatch_state!='known' OR outcome!='succeeded') LIMIT 1`,
            claim.operationId,
          ),
          'WEB_DISPATCH_UNSETTLED',
        );
      }
      if (schema === 106 || schema === 107) {
        const snapshot = requireCurrentInputSnapshot(this.store, {
          operation_id: claim.operationId,
          principal_id: claim.principalId,
          world_id: claim.worldId,
          conversation_id: claim.conversationId,
          character_id: claim.characterId,
          input_message_id: claim.inputMessageId,
        });
        ensure(
          candidate.inputVersion === snapshot.input_digest &&
            candidate.characterVersion === String(snapshot.template_version) &&
            candidate.templateVersion === snapshot.template_digest &&
            candidate.accessRevision === snapshot.access_revision,
          'WEB_CANDIDATE_SNAPSHOT_MISMATCH',
        );
      }
      ensure(
        this.store.run(
          `UPDATE web_operations SET status='text_ready',stage_version=stage_version+1,
        audio_queued_at=?,lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
        WHERE id=? AND status='text_running' AND stage_version=? AND lease_epoch=? AND lease_token=? AND lease_owner=?
        AND lease_expires_at>? AND deadline_at>? AND principal_id=? AND world_id=? AND conversation_id=?
        AND character_id=? AND input_message_id=?`,
          now,
          claim.operationId,
          claim.stageVersion,
          claim.epoch,
          claim.token,
          claim.owner,
          now,
          now,
          claim.principalId,
          claim.worldId,
          claim.conversationId,
          claim.characterId,
          claim.inputMessageId,
        ).changes === 1,
        'WEB_STAGE_STALE',
      );
      this.store.run(
        `INSERT INTO web_reviewed_candidates(operation_id,input_message_id,narrative_json,input_version,
        character_version,template_version,voice_version,access_revision,text_usage_json,reviewed_at${schema === 107 ? ',asset_eligible' : ''})
        VALUES (?,?,?,?,?,?,?,?,?,?${schema === 107 ? ',1' : ''})`,
        claim.operationId,
        claim.inputMessageId,
        JSON.stringify(candidate.narrative),
        candidate.inputVersion,
        candidate.characterVersion,
        candidate.templateVersion,
        candidate.voiceVersion,
        candidate.accessRevision,
        JSON.stringify(candidate.usage),
        now,
      );
      if (schema === 105 || schema === 106 || schema === 107) {
        this.store.run(
          `UPDATE web_operations SET audio_wait_used_ms=0,audio_wait_started_at=? WHERE id=?`,
          now,
          claim.operationId,
        );
        for (const [ordinal, body] of candidate.narrative.entries())
          this.store.run(
            `INSERT INTO
          web_synthetic_voice_segments(operation_id,ordinal,text_digest,voice_version,state${schema === 107 ? ',asset_eligible' : ''})
          VALUES (?,?,?,?,'pending'${schema === 107 ? ',1' : ''})`,
            claim.operationId,
            ordinal,
            createHash('sha256').update(body).digest('hex'),
            candidate.voiceVersion,
          );
      }
      return { operationId: claim.operationId, status: 'text_ready' as const, stageVersion: claim.stageVersion + 1 };
    });
  }
}

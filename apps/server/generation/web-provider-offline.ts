import { turnMemberIds } from '../turns/web-turns.ts';
import { isVoiceModelBinding, type VoiceModelBinding } from '../../../packages/contracts/audio.ts';
import { listPriceMicros, speechListMicrosPerByte } from './model-list-prices.ts';
import { webCharacterDeleted } from '../characters/web-character-deleted.ts';
import { createHash, randomUUID } from 'node:crypto';
import type {
  Clock,
  DialogueCandidate,
  TextGenerationRequest,
  TextGenerationStage,
} from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { WEB_LIMITS } from '../../../config/web-v1.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import {
  metricsEnabled,
  recordAudioProgress,
  recordRateLimitRetry,
  recordTextDone,
  audioStartedSql,
  requestFallback,
} from '../admission/web-stage-metrics.ts';
import { inspectPCM } from '../../../workers/audio/wav.ts';
import { DROP_INVALID_METADATA } from './accepted-text-protocol.ts';
import { applyReview, parseDraft } from './writer-v8.ts';
import { requireWebContent, webCloudContentExpired } from '../admission/web-retention.ts';
import type { WebStageClaim } from '../admission/web-stage-queue.ts';
import { noteUnknownCode } from '../admin/web-unknown-calls.ts';
import { settleUnknownBill, type SHARED_ENTRY_MISSING } from '../budget/web-unknown-bill.ts';
import { WebDispatchLedger } from '../budget/web-dispatch-ledger.ts';
import { markExternalAttemptsUnknown } from '../budget/web-external-tickets.ts';
import { recordReplyEnd, type ReplyEndCause } from '../budget/web-reply-ends.ts';
import { clearPendingSettlement } from '../budget/web-cost66b-schema.ts';
import { isReleasedUnsent, releaseUnsentCall, stageRequeued } from '../budget/web-unsent-calls.ts';
import { requireWebRuntime, type WebRuntimeStore as WebStore } from '../platform/web-store-contract.ts';
import { requireCurrentInputSnapshot } from './web-input-snapshot.ts';
import { checkWebV7SceneAtDispatch, framePinsMatch } from './web-v7-request.ts';
import { SYNTHETIC_TRIAL_FOOTER } from '../conversation/web-vertical-publisher.ts';
import { webWelcomeLines } from '../characters/web-character-catalog.ts';
import { welcomeClipServable } from '../characters/web-welcome-choice.ts';
import { webWelcomeLinesInstalled } from '../characters/web-welcome-schema.ts';
import type { BusinessStore as Store } from '../platform/store-contract.ts';
import { logReplyScriptStripped } from './reply-script.ts';
import type { MediaObjectReference } from '../cloudflare/media-objects.ts';
import {
  checkAudioReference,
  fixedObjectScope,
  loadProviderAudio,
  providerAudioBytes,
  speechObjectScope,
  type ProviderAudioCache,
  type ProviderAudioRow,
} from '../audio/web-provider-media.ts';

type Phase = 'draft' | 'review' | 'speech';
type Scope = {
  principalId: string;
  playerId: string;
  worldId: string;
  conversationId: string;
  characterId: string;
  inputMessageId: string;
};
type Key = { operationId: string; phase: Phase; ordinal: number };
/** What the provider answered to a refused call: the HTTP status and its own error type (text-wire.ts failureDetail). */
export type AnswerDetail = { httpStatus?: number; errorType?: string };
type Reserve = Key &
  Scope & {
    requestDigest: string;
    policyHash: string;
    wireRequestHash: string;
    voiceVersion: string;
    provider: string;
    model: string;
    maxUnits: number;
  };
type Attempt = {
  operation_id: string;
  phase: Phase;
  ordinal: number;
  principal_id: string;
  player_id: string;
  world_id: string;
  conversation_id: string;
  character_id: string;
  input_message_id: string;
  request_digest: string;
  policy_hash: string;
  wire_request_hash: string;
  voice_version: string;
  provider: string;
  model: string;
  price_id: string;
  max_units: number;
  held_micros: number;
  stage_version: number | null;
  lease_epoch: number | null;
  lease_token: string | null;
  state: string;
  outcome: string | null;
  usage_units: number | null;
  charged_micros: number | null;
  receipt_json: string | null;
  metadata_json: string | null;
  output_digest: string | null;
  output_proof?: string | null;
};
type Price = { id: string; upper_micros_per_unit: number; unit: string };
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const digest = (value: string) => /^[a-f0-9]{64}$/.test(value);
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
const scopeArgs = (scope: Scope) =>
  [
    scope.principalId,
    scope.playerId,
    scope.worldId,
    scope.conversationId,
    scope.characterId,
    scope.inputMessageId,
  ] as const;
const sameScope = (attempt: Attempt, scope: Scope) =>
  attempt.principal_id === scope.principalId &&
  attempt.player_id === scope.playerId &&
  attempt.world_id === scope.worldId &&
  attempt.conversation_id === scope.conversationId &&
  attempt.character_id === scope.characterId &&
  attempt.input_message_id === scope.inputMessageId;

/** Offline provenance and conservative USD upper-bound ledger; not a real provider runner. */
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, at) => id === b[at]);

export class WebProviderOffline {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly capacity: WebDispatchLedger;
  constructor(store: Store, clock: Clock) {
    this.store = store;
    this.clock = clock;
    this.check();
    this.capacity = new WebDispatchLedger(store as WebStore, clock);
  }
  private check() {
    requireWebRuntime(this.store, 'provider');
    ensure(
      (this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1) >= 113,
      'WEB_PROVIDER_MIGRATION_REQUIRED',
    );
  }
  private now() {
    const now = this.clock.now();
    ensure(Number.isSafeInteger(now) && now >= 0, 'INVALID_TIME');
    return now;
  }
  private attempt(key: Key) {
    const row = this.store.get<Attempt>(
      `SELECT * FROM web_provider_attempts
      WHERE operation_id=? AND phase=? AND ordinal=?`,
      key.operationId,
      key.phase,
      key.ordinal,
    );
    ensure(row, 'WEB_PROVIDER_ATTEMPT_NOT_FOUND');
    return row;
  }
  private liveClaim(claim: WebStageClaim, scope: Scope) {
    const now = this.now();
    ensure(
      claim.principalId === scope.principalId &&
        claim.worldId === scope.worldId &&
        claim.conversationId === scope.conversationId &&
        claim.characterId === scope.characterId &&
        claim.inputMessageId === scope.inputMessageId,
      'WEB_PROVIDER_CLAIM_STALE',
    );
    requireWebContent(this.store, this.clock, scope.principalId, scope.worldId);
    ensure(
      this.store.get(
        `SELECT 1 FROM web_operations o JOIN web_principals p
      ON p.id=o.principal_id AND p.world_id=o.world_id
      JOIN web_scheduler_state s ON s.singleton=1
      WHERE o.id=? AND o.principal_id=? AND p.player_id=? AND o.world_id=?
        AND o.conversation_id=? AND o.character_id=? AND o.input_message_id=?
        AND o.status=? AND o.stage_version=? AND o.lease_epoch=? AND o.lease_token=?
        AND o.lease_owner=? AND o.lease_expires_at>? AND o.deadline_at>?
        AND s.epoch=? AND s.coordinator_token IS NOT NULL AND s.coordinator_expires_at>?`,
        claim.operationId,
        ...scopeArgs(scope),
        claim.stage === 'text' ? 'text_running' : 'audio_running',
        claim.stageVersion,
        claim.epoch,
        claim.token,
        claim.owner,
        now,
        now,
        claim.epoch,
        now,
      ),
      'WEB_PROVIDER_CLAIM_STALE',
    );
    if (claim.stage === 'audio')
      ensure(
        this.store.get(
          `SELECT 1 FROM web_provider_voice_segments
      WHERE operation_id=? AND ordinal=? AND state='running' AND claim_stage_version=?
        AND claim_epoch=? AND claim_token=? AND text_digest=? AND voice_version=?`,
          claim.operationId,
          claim.ordinal!,
          claim.stageVersion,
          claim.epoch,
          claim.token,
          claim.textDigest!,
          claim.voiceVersion!,
        ),
        'WEB_PROVIDER_CLAIM_STALE',
      );
  }
  configureBudget(provider: string, limitMicros: number | null) {
    this.check();
    ensure(
      /^[A-Za-z0-9_-]{1,128}$/.test(provider) &&
        (limitMicros === null
          ? !!(this.store as WebStore).providerAudio
          : positive(limitMicros) && limitMicros <= 3_000_000),
      'WEB_PROVIDER_BUDGET_INVALID',
    );
    this.store.transaction(() => {
      const prior = this.store.get<{ limit_micros: number | null }>(
        'SELECT limit_micros FROM web_provider_spending WHERE provider=?',
        provider,
      );
      if (prior) ensure(prior.limit_micros === limitMicros, 'WEB_PROVIDER_BUDGET_CONFLICT');
      else
        this.store.run(
          "INSERT INTO web_provider_spending(provider,currency,limit_micros) VALUES (?,'USD',?)",
          provider,
          limitMicros,
        );
    });
  }
  configurePrice(input: {
    id: string;
    provider: string;
    model: string;
    phase: Phase;
    currency: 'USD';
    unit: 'token' | 'byte' | 'call';
    upperMicrosPerUnit: number;
    validFrom: number;
    validUntil: number;
    version: number;
  }) {
    this.check();
    ensure(
      /^[A-Za-z0-9_.:-]{1,128}$/.test(input.id) &&
        /^[A-Za-z0-9_.:-]{1,128}$/.test(input.model) &&
        ['draft', 'review', 'speech'].includes(input.phase) &&
        input.currency === 'USD' &&
        ['token', 'byte', 'call'].includes(input.unit) &&
        positive(input.upperMicrosPerUnit) &&
        Number.isSafeInteger(input.validFrom) &&
        input.validFrom >= 0 &&
        Number.isSafeInteger(input.validUntil) &&
        input.validUntil > input.validFrom &&
        positive(input.version),
      'WEB_PROVIDER_PRICE_INVALID',
    );
    this.store.transaction(() => {
      ensure(
        this.store.get('SELECT 1 FROM web_provider_spending WHERE provider=?', input.provider),
        'WEB_PROVIDER_BUDGET_REQUIRED',
      );
      // A row may start inside an older row only as a NEWER version of the same price: it supersedes it from its own
      // valid_from (the lookups take the highest version in force) and the older row is never edited. Any other overlap is refused.
      ensure(
        !this.store.get(
          `SELECT 1 FROM web_provider_prices WHERE provider=? AND model=? AND phase=?
        AND valid_from<? AND valid_until>? AND version>=?`,
          input.provider,
          input.model,
          input.phase,
          input.validUntil,
          input.validFrom,
          input.version,
        ),
        'WEB_PROVIDER_PRICE_OVERLAP',
      );
      this.store.run(
        `INSERT INTO web_provider_prices VALUES (?,?,?,?,?,?,?,?,?,?)`,
        input.id,
        input.provider,
        input.model,
        input.phase,
        input.currency,
        input.unit,
        input.upperMicrosPerUnit,
        input.validFrom,
        input.validUntil,
        input.version,
      );
    });
  }
  configureVoice(input: {
    characterId: string;
    voiceVersion: string;
    voiceRevision: number;
    profileId: string;
    referenceId: string;
    model: VoiceModelBinding;
    approved: true;
  }) {
    this.check();
    ensure(
      input.approved === true &&
        [input.characterId, input.voiceVersion, input.profileId, input.referenceId, input.model].every(
          (value) => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value),
        ) &&
        Number.isSafeInteger(input.voiceRevision) &&
        input.voiceRevision > 0 &&
        /^[A-Za-z0-9_-]{1,128}$/.test(input.profileId) &&
        /^[A-Za-z0-9_-]{1,128}$/.test(input.referenceId) &&
        isVoiceModelBinding(input.model),
      'WEB_PROVIDER_VOICE_UNAPPROVED',
    );
    this.store.transaction(() => {
      ensure(
        this.store.get('SELECT 1 FROM character_templates WHERE id=?', input.characterId),
        'WEB_CHARACTER_UNAVAILABLE',
      );
      const prior = this.store.get<{
        voice_version: string;
        voice_revision: number;
        profile_id: string;
        reference_id: string;
        model: string;
      }>('SELECT * FROM web_provider_voice_bindings WHERE character_id=?', input.characterId);
      if (prior)
        ensure(
          prior.voice_version === input.voiceVersion &&
            prior.voice_revision === input.voiceRevision &&
            prior.profile_id === input.profileId &&
            prior.reference_id === input.referenceId &&
            prior.model === input.model,
          'WEB_PROVIDER_VOICE_CONFLICT',
        );
      else
        this.store.run(
          `INSERT INTO web_provider_voice_bindings VALUES (?,?,?,?,?,?,'synthetic_fixture',1,NULL)`,
          input.characterId,
          input.voiceVersion,
          input.voiceRevision,
          input.profileId,
          input.referenceId,
          input.model,
        );
    });
  }
  reserve(input: Reserve) {
    this.check();
    ensure(
      ['draft', 'review', 'speech'].includes(input.phase) &&
        (input.phase === 'speech' ? Number.isSafeInteger(input.ordinal) && input.ordinal >= 0 : input.ordinal === -1) &&
        [input.requestDigest, input.policyHash, input.wireRequestHash].every(digest) &&
        positive(input.maxUnits) &&
        input.voiceVersion.length > 0,
      'WEB_PROVIDER_RESERVATION_INVALID',
    );
    return this.store.transaction(() => {
      const now = this.now();
      requireWebContent(this.store, this.clock, input.principalId, input.worldId);
      const op = this.store.get<{ request_digest: string; voice_version: string }>(
        `SELECT r.request_digest,r.voice_version
        FROM web_operations o JOIN web_v7_requests r ON r.operation_id=o.id
        JOIN web_principals p ON p.id=o.principal_id AND p.world_id=o.world_id
        WHERE o.id=? AND o.principal_id=? AND p.player_id=? AND o.world_id=? AND o.conversation_id=?
          AND o.character_id=? AND o.input_message_id=? AND r.principal_id=? AND r.player_id=?
          AND r.world_id=? AND r.conversation_id=? AND r.character_id=? AND r.input_message_id=?
          AND o.deadline_at>? AND o.status NOT IN ('published','cancelled','failed')`,
        input.operationId,
        ...scopeArgs(input),
        ...scopeArgs(input),
        now,
      );
      ensure(
        op && op.request_digest === input.requestDigest && op.voice_version === input.voiceVersion,
        'WEB_PROVIDER_SCOPE_INVALID',
      );
      const prior = this.store.get<Attempt>(
        `SELECT * FROM web_provider_attempts WHERE operation_id=? AND phase=? AND ordinal=?`,
        input.operationId,
        input.phase,
        input.ordinal,
      );
      // A re-queued stage holds its never-sent attempt again, under the same shared reservation: the request must be the same one.
      const released = prior !== undefined && isReleasedUnsent(prior);
      if (prior) {
        ensure(
          sameScope(prior, input) &&
            prior.request_digest === input.requestDigest &&
            prior.policy_hash === input.policyHash &&
            prior.wire_request_hash === input.wireRequestHash &&
            prior.voice_version === input.voiceVersion &&
            prior.provider === input.provider &&
            prior.model === input.model &&
            prior.max_units === input.maxUnits,
          'WEB_PROVIDER_ATTEMPT_CONFLICT',
        );
        if (!released) return { duplicate: true as const, heldMicros: prior.held_micros };
        ensure(this.isRequeued(input), 'WEB_PROVIDER_ATTEMPT_CONFLICT');
      }
      // The ONE deliberate exception to "budget is reserved before every provider call": a BYOK text call is paid for by
      // the player's own provider account. It is recorded here (state, dispatch ticket, UNKNOWN rule) under the bookkeeping
      // provider 'byok', held at ONE micro, and never reserved in the owner's budget (see docs/status/part-63.md).
      const byok = input.provider === 'byok';
      const price = this.store.get<Price>(
        `SELECT id,upper_micros_per_unit,unit FROM web_provider_prices
        WHERE provider=? AND model=? AND phase=? AND currency='USD' AND valid_from<=? AND valid_until>?
        ORDER BY version DESC LIMIT 1`,
        input.provider,
        input.model,
        input.phase,
        now,
        now,
      );
      ensure(price, 'WEB_PROVIDER_PRICE_REQUIRED');
      const held = released ? prior.held_micros : byok ? 1 : price.upper_micros_per_unit * input.maxUnits;
      ensure(
        positive(held) &&
          this.store.run(
            `UPDATE web_provider_spending SET held_micros=held_micros+?
        WHERE provider=? AND currency='USD' AND (limit_micros IS NULL OR held_micros+spent_micros+?<=limit_micros)
        AND held_micros<=?-spent_micros-?`,
            held,
            input.provider,
            held,
            Number.MAX_SAFE_INTEGER,
            held,
          ).changes === 1,
        'WEB_PROVIDER_BUDGET_EXHAUSTED',
      );
      if (released) {
        this.store.run(
          `UPDATE web_provider_attempts SET state='not_sent',outcome=NULL,usage_units=NULL,charged_micros=NULL,receipt_json=NULL,
          settled_at=NULL,stage_version=NULL,lease_epoch=NULL,lease_token=NULL,created_at=?
          WHERE operation_id=? AND phase=? AND ordinal=?`,
          now,
          input.operationId,
          input.phase,
          input.ordinal,
        );
        clearPendingSettlement(this.store, input);
        return { duplicate: false as const, heldMicros: held };
      }
      this.store.run(
        `INSERT INTO web_provider_attempts(operation_id,phase,ordinal,principal_id,player_id,
        world_id,conversation_id,character_id,input_message_id,request_digest,policy_hash,
        wire_request_hash,voice_version,provider,model,price_id,max_units,held_micros,state,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'not_sent',?)`,
        input.operationId,
        input.phase,
        input.ordinal,
        ...scopeArgs(input),
        input.requestDigest,
        input.policyHash,
        input.wireRequestHash,
        input.voiceVersion,
        input.provider,
        input.model,
        price.id,
        input.maxUnits,
        held,
        now,
      );
      return { duplicate: false as const, heldMicros: held };
    });
  }
  /** Stage lease, active grant and monetary hold share the same SQLite write transaction. */
  reserveForClaim(claim: WebStageClaim, input: Reserve, together = false) {
    this.check();
    ensure(
      claim.operationId === input.operationId &&
        (claim.stage === 'text'
          ? input.phase !== 'speech' && input.ordinal === -1
          : input.phase === 'speech' && claim.ordinal === input.ordinal && claim.voiceVersion === input.voiceVersion),
      'WEB_PROVIDER_CLAIM_STALE',
    );
    return this.store.transaction(() => {
      this.liveClaim(claim, input);
      const reserved = this.reserve(input);
      if (reserved.duplicate && this.isRewound(input)) this.rebindRewound(claim, input);
      if (!reserved.duplicate) {
        this.capacity.reserve(
          claim,
          {
            phase: input.phase,
            ordinal: input.ordinal,
            provider: input.provider,
            providerRequestId: `${input.operationId}:${input.phase}:${input.ordinal}`,
          },
          together,
        );
        this.store.run(
          `UPDATE web_provider_attempts SET stage_version=?,
          lease_epoch=?,lease_token=? WHERE operation_id=? AND phase=? AND ordinal=?
            AND state='not_sent' AND stage_version IS NULL`,
          claim.stageVersion,
          claim.epoch,
          claim.token,
          input.operationId,
          input.phase,
          input.ordinal,
        );
      }
      return reserved;
    });
  }
  markSentForClaim(claim: WebStageClaim, key: Key, scope: Scope) {
    this.check();
    return this.store.transaction(() => {
      this.liveClaim(claim, scope);
      const row = this.attempt(key);
      ensure(
        row.stage_version === claim.stageVersion && row.lease_epoch === claim.epoch && row.lease_token === claim.token,
        'WEB_PROVIDER_CLAIM_STALE',
      );
      this.capacity.markSent(claim, {
        operationId: key.operationId,
        stage: claim.stage,
        phase: key.phase,
        ordinal: key.ordinal,
      });
      this.markSent(key, scope);
    });
  }
  markSent(key: Key, scope: Scope) {
    this.check();
    return this.store.transaction(() => {
      const row = this.attempt(key);
      ensure(sameScope(row, scope) && row.state === 'not_sent', 'WEB_PROVIDER_SCOPE_INVALID');
      ensure(
        this.store.run(
          `UPDATE web_provider_attempts SET state='sent',sent_at=?
        WHERE operation_id=? AND phase=? AND ordinal=? AND state='not_sent'`,
          this.now(),
          key.operationId,
          key.phase,
          key.ordinal,
        ).changes === 1,
        'WEB_PROVIDER_ATTEMPT_STALE',
      );
    });
  }
  /** Private remote transports recheck the original lease after their RPC await, without resending the intent. */
  validateSentForClaim(claim: WebStageClaim, key: Key, scope: Scope) {
    this.check();
    return this.store.transaction(() => {
      this.liveClaim(claim, scope);
      const row = this.attempt(key);
      ensure(
        sameScope(row, scope) &&
          row.state === 'sent' &&
          row.stage_version === claim.stageVersion &&
          row.lease_epoch === claim.epoch &&
          row.lease_token === claim.token,
        'WEB_PROVIDER_CLAIM_STALE',
      );
      requireCurrentInputSnapshot(this.store as WebStore, {
        operation_id: key.operationId,
        principal_id: scope.principalId,
        world_id: scope.worldId,
        conversation_id: scope.conversationId,
        character_id: scope.characterId,
        input_message_id: scope.inputMessageId,
      });
      if (claim.stage === 'audio') checkWebV7SceneAtDispatch(this.store as WebStore, key.operationId, this.now());
    });
  }
  markUnknown(key: Key, scope: Scope, code?: string, detail?: AnswerDetail) {
    this.check();
    return this.store.transaction(() => {
      const row = this.attempt(key);
      ensure(sameScope(row, scope) && (row.state === 'sent' || row.state === 'unknown'), 'WEB_PROVIDER_SCOPE_INVALID');
      if (row.state === 'sent')
        this.store.run(
          `UPDATE web_provider_attempts SET state='unknown'
        WHERE operation_id=? AND phase=? AND ordinal=?`,
          key.operationId,
          key.phase,
          key.ordinal,
        );
      // Why it is unknown, for the owner's 未确认的调用 page (a fixed code; a note, never part of the money path), and what the
      // provider answered, if it answered: on the attempt's receipt, which nothing else writes while the call is UNKNOWN.
      if (code) noteUnknownCode(this.store, key, code, this.now());
      if (detail?.httpStatus !== undefined) {
        const receipt = JSON.stringify({ errorCode: code ?? null, ...detail });
        this.store.run(
          `UPDATE web_provider_attempts SET receipt_json=? WHERE operation_id=? AND phase=? AND ordinal=? AND state='unknown' AND receipt_json IS NULL`,
          receipt,
          key.operationId,
          key.phase,
          key.ordinal,
        );
        this.store.run(
          `UPDATE web_external_attempts SET receipt_json=? WHERE operation_id=? AND stage='text' AND phase=? AND ordinal=? AND dispatch_state IN ('sent','unknown') AND receipt_json IS NULL`,
          receipt,
          key.operationId,
          key.phase,
          key.ordinal,
        );
      }
    });
  }
  /**
   * The OWNER settled an UNKNOWN call from the provider's bill (at the held amount, or lower). Only ever called from his
   * explicit action, never automatically. The local hold becomes the charge; the caller then settles the shared budget at the
   * same amount (settleAttempt reads this row), or passes `sharedEntry` when the shared budget has no entry to settle. An UNKNOWN call
   * is not retried and not released any other way.
   */
  reconcileUnknown(key: Key, chargedMicros: number, sharedEntry?: typeof SHARED_ENTRY_MISSING) {
    this.check();
    return this.store.transaction(() => {
      const row = this.attempt(key);
      ensure(row.state === 'unknown', 'WEB_PROVIDER_ATTEMPT_STALE');
      const receipt = settleUnknownBill(
        this.store,
        {
          table: 'web_provider_attempts',
          where: 'operation_id=? AND phase=? AND ordinal=?',
          key: [key.operationId, key.phase, key.ordinal],
          also: 'usage_units=0,',
          provider: row.provider,
          heldMicros: row.held_micros,
        },
        chargedMicros,
        this.now(),
        sharedEntry,
      );
      if (row.stage_version !== null)
        this.capacity.confirm(
          {
            operationId: key.operationId,
            stage: key.phase === 'speech' ? 'audio' : 'text',
            phase: key.phase,
            ordinal: key.ordinal,
          },
          { outcome: 'failed', receipt, usage: { units: 0 } },
        );
      return { heldMicros: row.held_micros, settledMicros: chargedMicros, provider: row.provider };
    });
  }
  /** Release only a reservation proven never to have crossed the dispatch boundary. */
  releaseUnsent(key: Key, scope: Scope) {
    this.check();
    return this.store.transaction(() => {
      const row = this.attempt(key);
      ensure(sameScope(row, scope) && row.state === 'not_sent', 'WEB_PROVIDER_ATTEMPT_STALE');
      if (row.stage_version !== null)
        this.capacity.abandonProviderUnsent(
          {
            operationId: key.operationId,
            stage: key.phase === 'speech' ? 'audio' : 'text',
            phase: key.phase,
            ordinal: key.ordinal,
          },
          {
            principalId: scope.principalId,
            worldId: scope.worldId,
            conversationId: scope.conversationId,
            inputMessageId: scope.inputMessageId,
          },
        );
      releaseUnsentCall(this.store, key, this.now());
    });
  }
  /** A call may have been sent and its result is not known: UNKNOWN stays held, the reply ends now. */
  failUnconfirmed(claim: WebStageClaim) {
    this.check();
    this.capacity.failUnconfirmed(claim);
  }
  /** The whole model chain failed definitely-not-billed before anything more could be sent; end the operation now. */
  failChainExhausted(claim: WebStageClaim) {
    this.check();
    this.capacity.failChainExhausted(claim);
  }
  /** A group speaker talked over before its call was sent: its reply ends now, as cancelled. */
  cancelUnsent(claim: WebStageClaim) {
    this.check();
    this.capacity.cancelUnsent(claim);
  }
  /** True once a provider answered HTTP 429 for this attempt (stage metrics tables present). */
  supportsRateLimitRetry() {
    return metricsEnabled(this.store);
  }
  /** The attempt was rejected before execution at least once; it keeps its single budget reservation. */
  isRewound(key: Key) {
    return (
      metricsEnabled(this.store) &&
      !!this.store.get(
        'SELECT 1 FROM web_attempt_rejections WHERE operation_id=? AND phase=? AND ordinal=?',
        key.operationId,
        key.phase,
        key.ordinal,
      )
    );
  }
  /** This attempt's stage was re-queued after a restart proved its open calls were never sent (see WebDispatchLedger.recover). */
  isRequeued(key: Pick<Key, 'operationId' | 'phase'>) {
    return stageRequeued(this.store, key.operationId, key.phase === 'speech' ? 'audio' : 'text');
  }
  private rebindRewound(claim: WebStageClaim, key: Key) {
    this.store.run(
      `UPDATE web_provider_attempts SET stage_version=?,lease_epoch=?,lease_token=?
      WHERE operation_id=? AND phase=? AND ordinal=? AND state='not_sent'`,
      claim.stageVersion,
      claim.epoch,
      claim.token,
      key.operationId,
      key.phase,
      key.ordinal,
    );
    this.store.run(
      `UPDATE web_external_attempts SET stage_version=?,lease_epoch=?,lease_token=?
      WHERE operation_id=? AND stage=? AND phase=? AND ordinal=? AND dispatch_state='not_sent'`,
      claim.stageVersion,
      claim.epoch,
      claim.token,
      key.operationId,
      claim.stage,
      key.phase,
      key.ordinal,
    );
  }
  /**
   * The provider answered HTTP 429: it rejected the request before running it, a KNOWN not-executed outcome.
   * Within the retry limit the stage claim returns to pending (backoff 2s, 4s, 8s, never past the operation
   * deadline). The attempt goes back to not_sent and keeps its one money hold and capacity ticket, so the
   * shared budget is neither released nor charged twice; the retry sends the same frozen wire request.
   * Beyond the limit the caller settles the rejected attempt at zero (see settleRejected*).
   */
  rejectForRetry(claim: WebStageClaim, key: Key, scope: Scope, code: 'DEEPSEEK_RATE_LIMITED' | 'FISH_RATE_LIMITED') {
    this.check();
    ensure(this.supportsRateLimitRetry(), 'WEB_PROVIDER_MIGRATION_REQUIRED');
    return this.store.transaction(() => {
      this.liveClaim(claim, scope);
      const row = this.attempt(key);
      ensure(
        sameScope(row, scope) &&
          row.state === 'sent' &&
          row.stage_version === claim.stageVersion &&
          row.lease_epoch === claim.epoch &&
          row.lease_token === claim.token,
        'WEB_PROVIDER_CLAIM_STALE',
      );
      const rejections =
        this.store.get<{ rejections: number }>(
          'SELECT rejections FROM web_attempt_rejections WHERE operation_id=? AND phase=? AND ordinal=?',
          key.operationId,
          key.phase,
          key.ordinal,
        )?.rejections ?? 0;
      const now = this.now();
      const delay = WEB_LIMITS.rateLimitBackoffMs[rejections];
      const deadline = this.store.get<{ deadline_at: number }>(
        'SELECT deadline_at FROM web_operations WHERE id=?',
        key.operationId,
      )!.deadline_at;
      if (delay === undefined || now + delay >= deadline) return { action: 'exhausted' as const };
      const notBefore = now + delay;
      ensure(
        this.store.run(
          `UPDATE web_provider_attempts SET state='not_sent',sent_at=NULL
          WHERE operation_id=? AND phase=? AND ordinal=? AND state='sent'`,
          key.operationId,
          key.phase,
          key.ordinal,
        ).changes === 1 &&
          this.store.run(
            `UPDATE web_external_attempts SET dispatch_state='not_sent',sent_at=NULL
            WHERE operation_id=? AND stage=? AND phase=? AND ordinal=? AND dispatch_state='sent'`,
            key.operationId,
            claim.stage,
            key.phase,
            key.ordinal,
          ).changes === 1,
        'WEB_PROVIDER_ATTEMPT_STALE',
      );
      this.store.run(
        `INSERT INTO web_attempt_rejections(operation_id,phase,ordinal,rejections,last_rejected_at,last_code)
        VALUES (?,?,?,1,?,?) ON CONFLICT(operation_id,phase,ordinal) DO UPDATE SET
        rejections=rejections+1,last_rejected_at=excluded.last_rejected_at,last_code=excluded.last_code`,
        key.operationId,
        key.phase,
        key.ordinal,
        now,
        code,
      );
      recordRateLimitRetry(this.store, key.operationId, claim.stage, now);
      const released =
        claim.stage === 'text'
          ? this.store.run(
              `UPDATE web_operations SET status='queued',stage_version=stage_version+1,text_queued_at=?,
              lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
              WHERE id=? AND status='text_running' AND stage_version=? AND lease_epoch=? AND lease_token=?`,
              notBefore,
              key.operationId,
              claim.stageVersion,
              claim.epoch,
              claim.token,
            ).changes
          : this.store.run(
              `UPDATE web_operations SET status='audio_pending',stage_version=stage_version+1,audio_wait_started_at=?,
              lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
              WHERE id=? AND status='audio_running' AND stage_version=? AND lease_epoch=? AND lease_token=?`,
              notBefore,
              key.operationId,
              claim.stageVersion,
              claim.epoch,
              claim.token,
            ).changes;
      ensure(released === 1, 'WEB_PROVIDER_CLAIM_STALE');
      if (claim.stage === 'audio')
        ensure(
          this.store.run(
            `UPDATE web_provider_voice_segments SET state='pending',
            claim_stage_version=NULL,claim_epoch=NULL,claim_token=NULL
            WHERE operation_id=? AND ordinal=? AND state='running' AND claim_stage_version=?`,
            key.operationId,
            key.ordinal,
            claim.stageVersion,
          ).changes === 1,
          'WEB_VOICE_SEGMENT_STALE',
        );
      return { action: 'retry' as const, notBefore, retries: rejections + 1 };
    });
  }
  /** The model choice and points tables exist (schema 123). */
  private modelChoiceSchema() {
    return !!this.store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_provider_backups'");
  }
  /**
   * First half of "retry once on the next model". The provider proved it did not run the request (429, documented
   * overload, region/location not supported, rejected credentials): the attempt is settled at ZERO and its money hold and
   * capacity ticket are released, exactly like a rejected request. The caller then settles the shared budget (a zero
   * charge) and calls `archiveNotBilled`. UNKNOWN attempts never come here: only a code in NOT_BILLED_CODES may.
   */
  settleNotBilled(claim: WebStageClaim, key: Key, scope: Scope, code: string, detail?: AnswerDetail) {
    this.check();
    ensure(
      this.modelChoiceSchema() && claim.stage === 'text' && key.phase !== 'speech',
      'WEB_PROVIDER_MIGRATION_REQUIRED',
    );
    return this.store.transaction(() => {
      this.liveClaim(claim, scope);
      const row = this.attempt(key);
      ensure(
        sameScope(row, scope) &&
          row.state === 'sent' &&
          row.stage_version === claim.stageVersion &&
          row.lease_epoch === claim.epoch &&
          row.lease_token === claim.token,
        'WEB_PROVIDER_CLAIM_STALE',
      );
      this.settleRejectedInTransaction(key, scope, { notBilled: true, code, ...detail });
    });
  }
  /**
   * Second half: the zero-settled attempt is recorded in web_provider_backups (its count is also the generation of the next
   * shared reservation id) and its rows are removed, so the same stage can reserve, send and settle on the next model with
   * every ordinary check of a fresh attempt. Only an attempt settled by `settleNotBilled` (known, failed, charged zero)
   * can be archived.
   */
  archiveNotBilled(key: Key, scope: Scope, code: string) {
    this.check();
    return this.store.transaction(() => {
      const row = this.attempt(key);
      ensure(
        sameScope(row, scope) &&
          row.state === 'known' &&
          row.outcome === 'failed' &&
          row.charged_micros === 0 &&
          row.usage_units === 0 &&
          key.phase !== 'speech' &&
          /"notBilled":true/.test(row.receipt_json ?? ''),
        'WEB_PROVIDER_ATTEMPT_STALE',
      );
      const generation = this.store.get<{ n: number }>(
        'SELECT count(*) n FROM web_provider_backups WHERE operation_id=? AND phase=?',
        key.operationId,
        key.phase,
      )!.n;
      this.store.run(
        `INSERT INTO web_provider_backups(operation_id,phase,generation,provider,model,code,held_micros,abandoned_at)
        VALUES (?,?,?,?,?,?,?,?)`,
        key.operationId,
        key.phase,
        generation,
        row.provider,
        row.model,
        code,
        row.held_micros,
        this.now(),
      );
      this.store.run(
        'DELETE FROM web_external_attempts WHERE operation_id=? AND stage=? AND phase=? AND ordinal=?',
        key.operationId,
        'text',
        key.phase,
        key.ordinal,
      );
      this.store.run(
        'DELETE FROM web_provider_attempts WHERE operation_id=? AND phase=? AND ordinal=?',
        key.operationId,
        key.phase,
        key.ordinal,
      );
      return { generation: generation + 1 };
    });
  }
  /** Providers already abandoned for this stage of this operation (the route never offers them again). */
  abandonedProviders(operationId: string, phase: 'draft' | 'review') {
    if (!this.modelChoiceSchema()) return [] as string[];
    return this.store
      .all<{ provider: string }>(
        "SELECT provider FROM web_provider_backups WHERE operation_id=? AND phase=? AND code<>'WEB_STAGE_NOT_RUN'",
        operationId,
        phase,
      )
      .map((item) => item.provider);
  }
  /** How many attempts of this stage were archived so far (the generation of the next shared reservation id). */
  attemptGeneration(operationId: string, phase: 'draft' | 'review') {
    if (!this.modelChoiceSchema()) return 0;
    return this.store.get<{ n: number }>(
      'SELECT count(*) n FROM web_provider_backups WHERE operation_id=? AND phase=?',
      operationId,
      phase,
    )!.n;
  }
  /** True when attempts can be archived (schema 123): see settleNotBilled / archiveNotBilled. */
  canArchive() {
    return this.modelChoiceSchema();
  }

  /** Zero-charge settlement of an attempt the provider rejected before running it; never ends the operation. */
  private settleRejectedInTransaction(key: Key, scope: Scope, receipt: unknown) {
    const row = this.attempt(key);
    ensure(sameScope(row, scope) && (row.state === 'sent' || row.state === 'not_sent'), 'WEB_PROVIDER_ATTEMPT_STALE');
    ensure(
      this.store.run(
        `UPDATE web_provider_attempts SET state='known',outcome='failed',usage_units=0,charged_micros=0,
        receipt_json=?,settled_at=? WHERE operation_id=? AND phase=? AND ordinal=? AND state IN ('sent','not_sent')`,
        JSON.stringify(receipt),
        this.now(),
        key.operationId,
        key.phase,
        key.ordinal,
      ).changes === 1,
      'WEB_PROVIDER_ATTEMPT_STALE',
    );
    ensure(
      this.store.run(
        `UPDATE web_provider_spending SET held_micros=held_micros-? WHERE provider=? AND held_micros>=?`,
        row.held_micros,
        row.provider,
        row.held_micros,
      ).changes === 1,
      'WEB_PROVIDER_BUDGET_CONFLICT',
    );
    this.capacity.settleRejected({
      operationId: key.operationId,
      stage: key.phase === 'speech' ? 'audio' : 'text',
      phase: key.phase,
      ordinal: key.ordinal,
    });
  }
  /** The voice attempt this live claim has sent. */
  private requireSentSpeech(claim: WebStageClaim, key: Key, scope: Scope) {
    ensure(claim.stage === 'audio' && key.phase === 'speech', 'WEB_PROVIDER_CLAIM_STALE');
    this.liveClaim(claim, scope);
    const row = this.attempt(key);
    ensure(
      row.state === 'sent' &&
        row.stage_version === claim.stageVersion &&
        row.lease_epoch === claim.epoch &&
        row.lease_token === claim.token,
      'WEB_PROVIDER_CLAIM_STALE',
    );
  }
  /**
   * The live voice claim gave no audio: the reply waits for its text publication instead. The reason column holds two values, and
   * `audio_wait` means that no call was made, so a voice that was called and gave nothing is `rate_limited`; its attempt's receipt
   * says what happened.
   */
  private giveUpVoice(claim: Pick<WebStageClaim, 'operationId' | 'stageVersion' | 'epoch' | 'token'>, key: Key) {
    const now = this.now();
    ensure(
      this.store.run(
        `UPDATE web_operations SET status='audio_pending',stage_version=stage_version+1,audio_wait_started_at=NULL,
          lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
          WHERE id=? AND status='audio_running' AND stage_version=? AND lease_epoch=? AND lease_token=?`,
        key.operationId,
        claim.stageVersion,
        claim.epoch,
        claim.token,
      ).changes === 1 &&
        this.store.run(
          `UPDATE web_provider_voice_segments SET state='pending',
            claim_stage_version=NULL,claim_epoch=NULL,claim_token=NULL
            WHERE operation_id=? AND ordinal=? AND state='running' AND claim_stage_version=?`,
          key.operationId,
          key.ordinal,
          claim.stageVersion,
        ).changes === 1,
      'WEB_PROVIDER_CLAIM_STALE',
    );
    // Segments finished before this one were paid for and are discarded by the text publication: count them.
    const paid = this.store.get<{ n: number }>(
      "SELECT count(*) n FROM web_provider_voice_segments WHERE operation_id=? AND state='complete'",
      key.operationId,
    )!.n;
    requestFallback(this.store, key.operationId, 'rate_limited', now, undefined, paid);
    recordAudioProgress(this.store, key.operationId, now);
  }
  /** Rate-limit retries are exhausted for a voice segment: settle at zero and ask for the text publication. */
  exhaustAudioToFallback(
    claim: WebStageClaim,
    key: Key,
    scope: Scope,
    code: 'DEEPSEEK_RATE_LIMITED' | 'FISH_RATE_LIMITED',
  ) {
    this.check();
    return this.store.transaction(() => {
      this.requireSentSpeech(claim, key, scope);
      this.settleRejectedInTransaction(key, scope, { rateLimited: true, code, exhausted: true });
      this.giveUpVoice(claim, key);
    });
  }
  /** True while this claim can still give its sent voice call up for the text publication. */
  private holdsSentSpeech(claim: WebStageClaim, key: Key, scope: Scope) {
    if (!this.supportsRateLimitRetry()) return false;
    try {
      this.requireSentSpeech(claim, key, scope);
      return true;
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return false;
    }
  }
  /** UNKNOWN in both ledgers: the money stays held, the call is never sent again, its running place is freed. */
  private markSpeechUnknown(key: Key, scope: Scope, code?: string) {
    this.markUnknown(key, scope, code);
    markExternalAttemptsUnknown(this.store, { operationId: key.operationId, phase: key.phase, ordinal: key.ordinal });
  }
  /**
   * A sent voice call whose result is not known: it is recorded UNKNOWN and the reply asks for the text publication, as its text has
   * passed review. False, changing nothing, when the claim is no longer this reply's (or its player's content is gone).
   */
  unknownAudioToFallback(claim: WebStageClaim, key: Key, scope: Scope, code: string) {
    this.check();
    return this.store.transaction(() => {
      if (!this.holdsSentSpeech(claim, key, scope)) return false;
      this.markSpeechUnknown(key, scope, code);
      this.giveUpVoice(claim, key);
      return true;
    });
  }
  /**
   * The same for a voice call whose claim is gone before its result arrived (the object restarted, or the lease ran out): the pass
   * that finds it answers the reply with its text. False, changing nothing, for anything else and for a reply that can no longer
   * publish (past its deadline, content gone): the ledger's recovery ends those.
   */
  recoverUnknownAudio(operationId: string) {
    this.check();
    if (!this.supportsRateLimitRetry()) return false;
    return this.store.transaction(() => {
      const row = this.store.get<{
        ordinal: number;
        stage_version: number;
        lease_epoch: number;
        lease_token: string;
        principal_id: string;
        player_id: string;
        world_id: string;
        conversation_id: string;
        character_id: string;
        input_message_id: string;
      }>(
        `SELECT s.ordinal,o.stage_version,o.lease_epoch,o.lease_token,a.principal_id,a.player_id,a.world_id,a.conversation_id,
          a.character_id,a.input_message_id
        FROM web_operations o
        JOIN web_provider_voice_segments s ON s.operation_id=o.id AND s.state='running' AND s.claim_stage_version=o.stage_version
        JOIN web_provider_attempts a ON a.operation_id=o.id AND a.phase='speech' AND a.ordinal=s.ordinal
        WHERE o.id=? AND o.status='audio_running' AND o.quota_state='reserved' AND o.deadline_at>?
          AND a.state IN ('sent','unknown')`,
        operationId,
        this.now(),
      );
      if (!row) return false;
      try {
        requireWebContent(this.store, this.clock, row.principal_id, row.world_id);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        return false;
      }
      const key = { operationId, phase: 'speech' as const, ordinal: row.ordinal };
      this.markSpeechUnknown(
        key,
        {
          principalId: row.principal_id,
          playerId: row.player_id,
          worldId: row.world_id,
          conversationId: row.conversation_id,
          characterId: row.character_id,
          inputMessageId: row.input_message_id,
        },
        'WEB_PROVIDER_STAGE_UNCONFIRMED',
      );
      this.giveUpVoice(
        { operationId, stageVersion: row.stage_version, epoch: row.lease_epoch, token: row.lease_token },
        key,
      );
      return true;
    });
  }
  /**
   * A voice call that ran and whose audio was refused: its bill is known and recorded in full, and the reply asks for the text
   * publication. Returns false when the claim is no longer this reply's (or its player's content is gone): then only the bill is
   * recorded, and the reply ends the way its state says.
   */
  failAudioToFallback(claim: WebStageClaim, key: Key, scope: Scope, bill: { receipt: unknown; usageUnits: number }) {
    this.check();
    return this.store.transaction(() => {
      const current = this.holdsSentSpeech(claim, key, scope);
      // First, because confirming a failed call ends the reply that is still running on it.
      if (current) this.giveUpVoice(claim, key);
      this.confirm(key, scope, { outcome: 'failed', ...bill });
      return current;
    });
  }
  /**
   * Operations that have waited for an audio slot for audioFallbackWaitMs (stage metrics tables present), oldest first. Waiting
   * is time spent unclaimed; an operation inside a 429 backoff has not started waiting again yet.
   */
  fallbackDue(now: number, limit = 16) {
    if (!metricsEnabled(this.store)) return [] as string[];
    return this.store
      .all<{ id: string }>(
        `SELECT o.id FROM web_operations o WHERE o.status IN ('text_ready','audio_pending')
        AND o.quota_state='reserved' AND o.deadline_at>? AND o.audio_wait_started_at IS NOT NULL
        AND o.audio_wait_used_ms IS NOT NULL AND o.audio_wait_started_at<=?
        AND o.audio_wait_used_ms+?-o.audio_wait_started_at>=?
        AND NOT EXISTS (SELECT 1 FROM web_operation_metrics m WHERE m.operation_id=o.id AND m.fallback_reason IS NOT NULL)
        AND NOT ${audioStartedSql('o')}
        ORDER BY o.admission_seq LIMIT ?`,
        now,
        now,
        now,
        webConcurrency(this.store).audioFallbackWaitMs,
        limit,
      )
      .map((row) => row.id);
  }
  /**
   * Zero-charge settlement of every voice attempt of this operation that a provider rejected before running it and that is still held
   * (the reservation was kept for a retry that will not happen now). Returns the settled attempts so the caller can settle the shared
   * budget for exactly those.
   */
  private releaseRejectedSpeech(
    op: {
      principal_id: string;
      world_id: string;
      conversation_id: string;
      character_id: string;
      input_message_id: string;
    },
    operationId: string,
    released: string,
  ) {
    const scope: Scope = {
      principalId: op.principal_id,
      playerId: this.store.get<{ player_id: string }>(
        'SELECT player_id FROM web_principals WHERE id=? AND world_id=?',
        op.principal_id,
        op.world_id,
      )!.player_id,
      worldId: op.world_id,
      conversationId: op.conversation_id,
      characterId: op.character_id,
      inputMessageId: op.input_message_id,
    };
    const settled: Key[] = [];
    for (const attempt of this.store.all<Attempt>(
      `SELECT a.* FROM web_provider_attempts a JOIN web_attempt_rejections r
        ON r.operation_id=a.operation_id AND r.phase=a.phase AND r.ordinal=a.ordinal
      WHERE a.operation_id=? AND a.phase='speech' AND a.state='not_sent'`,
      operationId,
    )) {
      const key = { operationId, phase: 'speech' as const, ordinal: attempt.ordinal };
      this.settleRejectedInTransaction(key, scope, { rateLimited: true, released });
      settled.push(key);
    }
    return settled;
  }
  /**
   * No audio slot freed up in time: decide the text fallback and release every attempt this operation still
   * holds for the unused audio stage (an attempt a provider rejected earlier) by zero-charge settlement.
   * Returns the settled attempts so the caller can settle the shared budget for exactly those.
   */
  beginWaitFallback(operationId: string) {
    this.check();
    ensure(this.supportsRateLimitRetry(), 'WEB_PROVIDER_MIGRATION_REQUIRED');
    return this.store.transaction(() => {
      const now = this.now();
      const op = this.store.get<{
        principal_id: string;
        world_id: string;
        conversation_id: string;
        character_id: string;
        input_message_id: string;
        status: string;
        stage_version: number;
        audio_wait_used_ms: number | null;
        audio_wait_started_at: number | null;
      }>(
        `SELECT * FROM web_operations WHERE id=? AND status IN ('text_ready','audio_pending')
        AND quota_state='reserved' AND deadline_at>? AND audio_wait_started_at IS NOT NULL`,
        operationId,
        now,
      );
      ensure(op && op.audio_wait_used_ms !== null && op.audio_wait_started_at !== null, 'WEB_FALLBACK_NOT_DUE');
      const waited = op.audio_wait_used_ms + now - op.audio_wait_started_at;
      ensure(
        op.audio_wait_started_at <= now && waited >= webConcurrency(this.store).audioFallbackWaitMs,
        'WEB_FALLBACK_NOT_DUE',
      );
      ensure(
        !this.store.get(
          'SELECT 1 FROM web_operation_metrics WHERE operation_id=? AND fallback_reason IS NOT NULL',
          operationId,
        ),
        'WEB_FALLBACK_NOT_DUE',
      );
      // Paid audio is never discarded for waiting: once any segment started, the operation waits for slots as voice.
      ensure(
        !this.store.get(`SELECT 1 FROM web_operations o WHERE o.id=? AND ${audioStartedSql('o')}`, operationId),
        'WEB_FALLBACK_NOT_DUE',
      );
      const settled = this.releaseRejectedSpeech(op, operationId, 'audio_wait_fallback');
      ensure(
        this.store.run(
          `UPDATE web_operations SET stage_version=stage_version+1,audio_wait_used_ms=?,audio_wait_started_at=NULL
          WHERE id=? AND stage_version=? AND status IN ('text_ready','audio_pending') AND quota_state='reserved'`,
          waited,
          operationId,
          op.stage_version,
        ).changes === 1,
        'WEB_STAGE_STALE',
      );
      requestFallback(this.store, operationId, 'audio_wait', now, waited);
      recordAudioProgress(this.store, operationId, now);
      return settled;
    });
  }
  /**
   * The voice claim of this reply failed in a way that will not mend by itself (a refusal about the reply, or the same fault at several
   * passes in a row): publish the reviewed text as text only. It is the decision `beginWaitFallback` and `exhaustAudioToFallback` make
   * for a voice that waited too long or was rate-limited, without their reason: the text publication that follows (`claimTextFallback`,
   * origin text_fallback) is the same. The reason column only holds the two existing values, so the decision is recorded as
   * `audio_wait` (no voice slot was ever used for it); what really happened is in the reply's end record (web_reply_ends).
   *
   * A voice segment that was already paid for is discarded with the text publication, as for a rate-limited voice, and counted. Does
   * nothing (throws) when the text cannot be published as text from here: no reviewed text, a call that is not known (UNKNOWN or
   * still sent: its reservation stays held, never released here), a decision already taken, or a reply that is not waiting for voice.
   * Returns the attempts it settled at zero so the caller can settle the shared budget for exactly those.
   */
  beginVoiceClaimFallback(operationId: string, end: ReplyEndCause) {
    this.check();
    ensure(this.supportsRateLimitRetry(), 'WEB_PROVIDER_MIGRATION_REQUIRED');
    return this.store.transaction(() => {
      const now = this.now();
      const op = this.store.get<{
        principal_id: string;
        world_id: string;
        conversation_id: string;
        character_id: string;
        input_message_id: string;
        status: string;
        stage_version: number;
        audio_wait_used_ms: number | null;
        audio_wait_started_at: number | null;
      }>(
        `SELECT * FROM web_operations WHERE id=? AND status IN ('text_ready','audio_pending')
        AND quota_state='reserved' AND deadline_at>? AND audio_wait_started_at IS NOT NULL`,
        operationId,
        now,
      );
      ensure(op && op.audio_wait_used_ms !== null && op.audio_wait_started_at !== null, 'WEB_FALLBACK_NOT_DUE');
      ensure(
        !this.store.get(
          'SELECT 1 FROM web_operation_metrics WHERE operation_id=? AND fallback_reason IS NOT NULL',
          operationId,
        ) && this.store.get('SELECT 1 FROM web_provider_candidates WHERE operation_id=?', operationId),
        'WEB_FALLBACK_NOT_DUE',
      );
      const settled = this.releaseRejectedSpeech(op, operationId, 'voice_claim_fault');
      // What is left must all be known, as the text publication requires: a call that is UNKNOWN or still sent keeps its reservation and
      // stops this (the transaction, the release above included, is rolled back).
      ensure(
        !this.store.get(
          "SELECT 1 FROM web_external_attempts WHERE operation_id=? AND dispatch_state!='known'",
          operationId,
        ),
        'WEB_FALLBACK_NOT_DUE',
      );
      const waited = op.audio_wait_used_ms + now - op.audio_wait_started_at;
      ensure(
        this.store.run(
          `UPDATE web_operations SET stage_version=stage_version+1,audio_wait_used_ms=?,audio_wait_started_at=NULL
          WHERE id=? AND stage_version=? AND status IN ('text_ready','audio_pending') AND quota_state='reserved'`,
          waited,
          operationId,
          op.stage_version,
        ).changes === 1,
        'WEB_STAGE_STALE',
      );
      // Segments finished before this one were paid for and are discarded by the text publication: count them.
      const paid = this.store.get<{ n: number }>(
        "SELECT count(*) n FROM web_provider_voice_segments WHERE operation_id=? AND state='complete'",
        operationId,
      )!.n;
      requestFallback(this.store, operationId, 'audio_wait', now, waited, paid);
      recordAudioProgress(this.store, operationId, now);
      recordReplyEnd(this.store, { operationId, now, from: op.status, cause: end });
      return settled;
    });
  }
  confirm(
    key: Key,
    scope: Scope,
    result: {
      outcome: 'succeeded' | 'failed';
      receipt: unknown;
      usageUnits: number;
      output?: unknown;
      spokenText?: string;
      metadata?: TextGenerationStage;
      audioReference?: MediaObjectReference;
    },
  ) {
    this.check();
    ensure(
      Number.isSafeInteger(result.usageUnits) && result.usageUnits >= 0 && result.receipt !== undefined,
      'WEB_PROVIDER_RECEIPT_INVALID',
    );
    return this.store.transaction(() => {
      const row = this.attempt(key);
      ensure(sameScope(row, scope), 'WEB_PROVIDER_SCOPE_INVALID');
      const receipt = JSON.stringify(result.receipt);
      const metadata = result.metadata === undefined ? null : JSON.stringify(result.metadata);
      ensure(receipt !== undefined && receipt.length <= 262_144, 'WEB_PROVIDER_RECEIPT_INVALID');
      ensure(metadata === null || metadata.length <= 16_384, 'WEB_PROVIDER_RECEIPT_INVALID');
      if (row.stage_version !== null && key.phase !== 'speech' && result.outcome === 'succeeded')
        ensure(
          result.metadata?.stage === key.phase &&
            result.metadata.status === 'succeeded' &&
            // A BYOK attempt is recorded under the bookkeeping model 'byok'; the real model is in the metadata.
            (row.provider === 'byok' || result.metadata.model === row.model),
          'WEB_PROVIDER_RECEIPT_INVALID',
        );
      const body =
        key.phase === 'speech'
          ? result.output instanceof Uint8Array
            ? Buffer.from(result.output)
            : null
          : result.output === undefined
            ? null
            : JSON.stringify(result.output);
      if (result.outcome === 'succeeded')
        ensure(
          body && (typeof body === 'string' ? body.length <= 262_144 : body.length <= 6_000_000),
          'WEB_PROVIDER_OUTPUT_INVALID',
        );
      else ensure(result.output === undefined, 'WEB_PROVIDER_OUTPUT_INVALID');
      ensure(
        key.phase === 'speech' && result.outcome === 'succeeded'
          ? typeof result.spokenText === 'string' && result.spokenText.length > 0 && result.spokenText.length <= 2000
          : result.spokenText === undefined,
        'WEB_PROVIDER_OUTPUT_INVALID',
      );
      if (key.phase === 'speech' && body instanceof Buffer) {
        const info = inspectPCM(body, 60_000);
        ensure(info.channels === 1 && info.sampleRate === 24_000, 'WEB_PROVIDER_OUTPUT_INVALID');
      }
      const outputDigest = body ? hash(body) : null;
      const cloud = !!(this.store as WebStore).providerAudio;
      const expired =
        webCharacterDeleted(this.store, scope.characterId) ||
        webCloudContentExpired(this.store, this.now(), scope.principalId, scope.worldId);
      const proofEnabled =
        cloud || !!this.store.get("SELECT 1 FROM sqlite_master WHERE name='web_character_deletion_schema'");
      const proof = proofEnabled
        ? (this.store as WebStore).webReceiptDigest(
            'receipt',
            JSON.stringify([outputDigest, result.spokenText ?? null]),
          )
        : null;
      const externalAudio = body instanceof Buffer && !!(this.store as WebStore).providerAudio;
      ensure(externalAudio === (result.audioReference !== undefined), 'WEB_AUDIO_REFERENCE_INVALID');
      if (result.audioReference)
        checkAudioReference(
          result.audioReference,
          speechObjectScope(this.store as WebStore, key.operationId, key.ordinal, scope),
          body as Buffer,
        );
      if (row.state === 'known') {
        const saved = this.store.get<{ spoken_text: string | null }>(
          `SELECT spoken_text FROM web_provider_outputs WHERE operation_id=? AND phase=? AND ordinal=?`,
          key.operationId,
          key.phase,
          key.ordinal,
        );
        ensure(
          row.outcome === result.outcome &&
            row.usage_units === result.usageUnits &&
            row.receipt_json === receipt &&
            row.metadata_json === metadata &&
            row.output_digest === outputDigest &&
            (proofEnabled
              ? row.output_proof === proof
              : result.outcome === 'succeeded'
                ? saved?.spoken_text === (result.spokenText ?? null)
                : !saved),
          'WEB_PROVIDER_RECEIPT_CONFLICT',
        );
        return { duplicate: true as const, chargedMicros: row.charged_micros! };
      }
      ensure(row.state === 'sent' || row.state === 'unknown', 'WEB_PROVIDER_ATTEMPT_STALE');
      const price = this.store.get<Price>(
        `SELECT id,upper_micros_per_unit,unit FROM web_provider_prices WHERE id=?`,
        row.price_id,
      );
      ensure(price, 'WEB_PROVIDER_PRICE_REQUIRED');
      // A BYOK call charges the owner nothing; the one bookkeeping micro it held is released below.
      const charge = row.provider === 'byok' ? 0 : result.usageUnits * price.upper_micros_per_unit;
      ensure(
        Number.isSafeInteger(charge) && charge >= 0 && result.usageUnits <= row.max_units && charge <= row.held_micros,
        'WEB_PROVIDER_CHARGE_EXCEEDS_HOLD',
      );
      if (body && !expired)
        this.store.run(
          `INSERT INTO web_provider_outputs(operation_id,phase,ordinal,payload_json,
        audio_bytes,spoken_text,sha256,provider,model,request_digest,policy_hash,wire_request_hash,voice_version
        ${externalAudio ? ',audio_ref_json' : ''}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?${externalAudio ? ',?' : ''})`,
          key.operationId,
          key.phase,
          key.ordinal,
          typeof body === 'string' ? body : null,
          body instanceof Buffer && !externalAudio ? body : null,
          result.spokenText ?? null,
          outputDigest!,
          row.provider,
          row.model,
          row.request_digest,
          row.policy_hash,
          row.wire_request_hash,
          row.voice_version,
          ...(externalAudio ? [JSON.stringify(result.audioReference)] : []),
        );
      this.store.run(
        `UPDATE web_provider_attempts SET state='known',outcome=?,usage_units=?,
        charged_micros=?,receipt_json=?,metadata_json=?,output_digest=?,settled_at=?${proofEnabled ? ',output_proof=?' : ''}
        WHERE operation_id=? AND phase=? AND ordinal=? AND state IN ('sent','unknown')`,
        result.outcome,
        result.usageUnits,
        charge,
        receipt,
        metadata,
        outputDigest,
        this.now(),
        ...(proofEnabled ? [proof] : []),
        key.operationId,
        key.phase,
        key.ordinal,
      );
      ensure(
        this.store.run(
          `UPDATE web_provider_spending SET held_micros=held_micros-?,
        spent_micros=spent_micros+? WHERE provider=? AND held_micros>=?`,
          row.held_micros,
          charge,
          row.provider,
          row.held_micros,
        ).changes === 1,
        'WEB_PROVIDER_BUDGET_CONFLICT',
      );
      if (row.stage_version !== null)
        this.capacity.confirm(
          {
            operationId: key.operationId,
            stage: key.phase === 'speech' ? 'audio' : 'text',
            phase: key.phase,
            ordinal: key.ordinal,
          },
          { outcome: result.outcome, receipt: result.receipt, usage: { units: result.usageUnits } },
        );
      this.recordUsage(row, result, charge);
      return { duplicate: false as const, chargedMicros: charge };
    });
  }
  /**
   * One KNOWN provider call into the aggregate usage table (UTC day, provider, model, phase). No principal, no
   * operation, no content. A call that cost nothing (rejected before it ran) records nothing. The cost is the LIST price,
   * not the upper bound this ledger holds. Never changes a reservation or a settlement.
   */
  private recordUsage(row: Attempt, result: { receipt: unknown; usageUnits: number }, chargedMicros: number) {
    // The owner's usage report is the owner's spend; a player's own key is not in it.
    if (row.provider === 'byok' || !this.modelChoiceSchema()) return;
    let input = 0,
      cached = 0,
      output = 0,
      bytes = 0,
      cost = 0;
    if (row.phase === 'speech') {
      if (result.usageUnits <= 0) return;
      bytes = result.usageUnits;
      cost = bytes * speechListMicrosPerByte(row.model, new Date(this.now()).toISOString().slice(0, 10));
    } else {
      const usage = (result.receipt as { usage?: Record<string, unknown> } | null)?.usage;
      const n = (value: unknown) =>
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
      const inputTokens = n(usage?.inputTokens),
        outputTokens = n(usage?.outputTokens);
      if (inputTokens === null || outputTokens === null || inputTokens + outputTokens === 0) return;
      input = inputTokens;
      cached = Math.min(inputTokens, n(usage?.cacheHitInputTokens) ?? 0);
      output = outputTokens;
      cost = listPriceMicros(row.provider, row.model, { inputTokens, cachedInputTokens: cached, outputTokens });
    }
    // What the budget ledger charged for the call (schema 128), next to its list cost.
    const ledger = (this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1) >= 128;
    this.store.run(
      `INSERT INTO web_provider_usage(day,provider,model,phase,calls,input_tokens,cached_input_tokens,output_tokens,bytes,cost_micros${ledger ? ',ledger_charged_micros' : ''})
      VALUES (?,?,?,?,1,?,?,?,?,?${ledger ? ',?' : ''}) ON CONFLICT(day,provider,model,phase) DO UPDATE SET calls=calls+1,
      input_tokens=input_tokens+excluded.input_tokens,cached_input_tokens=cached_input_tokens+excluded.cached_input_tokens,
      output_tokens=output_tokens+excluded.output_tokens,bytes=bytes+excluded.bytes,cost_micros=cost_micros+excluded.cost_micros${ledger ? ',ledger_charged_micros=ledger_charged_micros+excluded.ledger_charged_micros' : ''}`,
      new Date(this.now()).toISOString().slice(0, 10),
      row.provider,
      row.model,
      row.phase,
      input,
      cached,
      output,
      bytes,
      cost,
      ...(ledger ? [chargedMicros] : []),
    );
    // The same ledger amount (schema 130), split by the user type frozen at admission and by text / voice.
    if ((this.store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1) >= 130)
      this.store.run(
        `INSERT INTO web_stats_spend(day,user_type,kind,calls,charged_micros)
        VALUES (?,coalesce((SELECT user_type FROM web_operation_user_types WHERE operation_id=?),'unknown'),?,1,?)
        ON CONFLICT(day,user_type,kind) DO UPDATE SET calls=calls+1,charged_micros=charged_micros+excluded.charged_micros`,
        new Date(this.now()).toISOString().slice(0, 10),
        row.operation_id,
        row.phase === 'speech' ? 'voice' : 'text',
        chargedMicros,
      );
  }
  /**
   * What really wrote and reviewed the accepted reply, for stats and the chat-review view, plus the reply
   * counters behind `pnpm usage:report`. Written once, when the reviewed candidate commits.
   */
  private recordReplyModels(operationId: string) {
    if (!this.modelChoiceSchema()) return;
    const rows = this.store.all<{ phase: string; provider: string; model: string }>(
      `SELECT phase,provider,model FROM web_provider_attempts
      WHERE operation_id=? AND phase IN ('draft','review') AND +state='known' AND outcome='succeeded'`,
      operationId,
    );
    const draft = rows.find((r) => r.phase === 'draft'),
      review = rows.find((r) => r.phase === 'review');
    // A reply on a player's own key is nobody's usage but the player's.
    if (!draft || !review || draft.provider === 'byok') return;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    for (const r of [draft, review])
      this.store.run(
        `INSERT INTO web_provider_usage(day,provider,model,phase,replies) VALUES (?,?,?,?,1)
        ON CONFLICT(day,provider,model,phase) DO UPDATE SET replies=replies+1`,
        day,
        r.provider,
        r.model,
        r.phase,
      );
    const backup =
      this.store.get<{ n: number }>(
        "SELECT count(*) n FROM web_provider_backups WHERE operation_id=? AND phase='draft'",
        operationId,
      )!.n > 0;
    this.store.run(
      `UPDATE web_operation_models SET draft_provider=?,draft_model=?,review_provider=?,review_model=?,backup=?
      WHERE operation_id=? AND draft_provider IS NULL`,
      draft.provider,
      draft.model,
      review.provider,
      review.model,
      backup ? 1 : 0,
      operationId,
    );
  }
  private knownOutput(key: Key, scope: Scope) {
    this.check();
    const row = this.attempt(key);
    ensure(
      sameScope(row, scope) && row.state === 'known' && row.outcome === 'succeeded' && row.output_digest,
      'WEB_PROVIDER_OUTPUT_UNAVAILABLE',
    );
    ensure(
      this.store.get(
        `SELECT 1 FROM web_operations o JOIN web_v7_requests r ON r.operation_id=o.id
      JOIN web_principals p ON p.id=o.principal_id AND p.world_id=o.world_id
      WHERE o.id=? AND o.principal_id=? AND p.player_id=? AND o.world_id=? AND o.conversation_id=?
        AND o.character_id=? AND o.input_message_id=? AND r.principal_id=? AND r.player_id=?
        AND r.world_id=? AND r.conversation_id=? AND r.character_id=? AND r.input_message_id=?
        AND r.request_digest=? AND r.voice_version=?`,
        key.operationId,
        ...scopeArgs(scope),
        ...scopeArgs(scope),
        row.request_digest,
        row.voice_version,
      ),
      'WEB_PROVIDER_OUTPUT_UNAVAILABLE',
    );
    const output = this.store.get<
      ProviderAudioRow & {
        payload_json: string | null;
        sha256: string;
        provider: string;
        model: string;
        request_digest: string;
        policy_hash: string;
        wire_request_hash: string;
        voice_version: string;
      }
    >(
      `SELECT * FROM web_provider_outputs WHERE operation_id=? AND phase=? AND ordinal=?`,
      key.operationId,
      key.phase,
      key.ordinal,
    );
    ensure(
      output &&
        output.provider === row.provider &&
        output.model === row.model &&
        output.request_digest === row.request_digest &&
        output.policy_hash === row.policy_hash &&
        output.wire_request_hash === row.wire_request_hash &&
        output.voice_version === row.voice_version &&
        output.sha256 === row.output_digest,
      'WEB_PROVIDER_OUTPUT_INVALID',
    );
    return output;
  }
  readKnown(key: Key, scope: Scope, audio?: ProviderAudioCache) {
    const output = this.knownOutput(key, scope);
    const body = key.phase === 'speech' ? providerAudioBytes(output, audio) : output.payload_json;
    ensure(body && hash(body) === output.sha256, 'WEB_PROVIDER_OUTPUT_INVALID');
    return typeof body === 'string' ? (JSON.parse(body) as unknown) : Buffer.from(body);
  }
  async loadKnownAudio(key: Key, scope: Scope, cache: ProviderAudioCache) {
    ensure(key.phase === 'speech', 'WEB_PROVIDER_STAGE_INVALID');
    const authorize = async () => {
      this.knownOutput(key, scope);
      requireWebContent(this.store, this.clock, scope.principalId, scope.worldId);
    };
    await loadProviderAudio(
      this.store as WebStore,
      this.knownOutput(key, scope),
      speechObjectScope(this.store as WebStore, key.operationId, key.ordinal, scope),
      authorize,
      cache,
    );
    return this.readKnown(key, scope, cache) as Buffer;
  }
  /** Persist a returned output without requiring an unexpired lease; attachment still needs one. */
  async stageAudio(key: Key, scope: Scope, bytes: Buffer) {
    const media = (this.store as WebStore).providerAudio;
    if (!media) return undefined;
    const objectScope = speechObjectScope(this.store as WebStore, key.operationId, key.ordinal, scope);
    const reference = JSON.stringify({ ...objectScope, byteLength: bytes.length, sha256: hash(bytes) });
    return media.stage(objectScope, bytes, async () =>
      this.store.transaction(() => {
        const row = this.attempt(key);
        ensure(sameScope(row, scope) && ['sent', 'unknown'].includes(row.state), 'WEB_PROVIDER_SCOPE_INVALID');
        ensure(
          !webCharacterDeleted(this.store, scope.characterId) &&
            !webCloudContentExpired(this.store, this.now(), scope.principalId, scope.worldId),
          'TRIAL_EXPIRED',
        );
        const prior = this.store.get<{ reference_json: string; erased_at: number | null }>(
          'SELECT reference_json,erased_at FROM cf_web_audio_objects WHERE operation_id=? AND ordinal=?',
          key.operationId,
          key.ordinal,
        );
        if (prior) ensure(prior.reference_json === reference && prior.erased_at === null, 'WEB_AUDIO_INTENT_IMMUTABLE');
        else
          this.store.run(
            'INSERT INTO cf_web_audio_objects VALUES (?,?,?,?,?,NULL)',
            key.operationId,
            key.ordinal,
            scope.principalId,
            scope.worldId,
            reference,
          );
      }),
    );
  }
  readKnownTextStage(key: Key, scope: Scope) {
    this.check();
    ensure(key.phase === 'draft' || key.phase === 'review', 'WEB_PROVIDER_OUTPUT_UNAVAILABLE');
    const row = this.attempt(key);
    ensure(sameScope(row, scope) && row.metadata_json, 'WEB_PROVIDER_OUTPUT_UNAVAILABLE');
    const metadata = JSON.parse(row.metadata_json) as TextGenerationStage;
    ensure(
      metadata.stage === key.phase && metadata.status === 'succeeded' && metadata.model === row.model,
      'WEB_PROVIDER_OUTPUT_INVALID',
    );
    return {
      payload: this.readKnown(key, scope),
      metadata,
      requestDigest: row.request_digest,
      policyHash: row.policy_hash,
      wireRequestHash: row.wire_request_hash,
    };
  }
  attemptState(key: Key, scope: Scope) {
    this.check();
    const row = this.store.get<Attempt>(
      `SELECT * FROM web_provider_attempts
      WHERE operation_id=? AND phase=? AND ordinal=?`,
      key.operationId,
      key.phase,
      key.ordinal,
    );
    if (!row) return null;
    ensure(sameScope(row, scope), 'WEB_PROVIDER_SCOPE_INVALID');
    // A re-queued call that was never sent has no attempt open or answered: it is reserved again like a first one.
    return isReleasedUnsent(row) ? null : row.state;
  }
  /** Release the text lease only after both immutable, accepted-v7 stages are known. */
  commitReviewed(claim: WebStageClaim, scope: Scope): DialogueCandidate {
    this.check();
    ensure(claim.stage === 'text', 'WEB_PROVIDER_CLAIM_STALE');
    const committed = this.store.transaction(() => {
      this.liveClaim(claim, scope);
      requireCurrentInputSnapshot(this.store as WebStore, {
        operation_id: claim.operationId,
        principal_id: scope.principalId,
        world_id: scope.worldId,
        conversation_id: scope.conversationId,
        character_id: scope.characterId,
        input_message_id: scope.inputMessageId,
      });
      const frozen = this.store.get<{
        request_json: string;
        request_digest: string;
        protocol_digest: string;
        prompt_digest: string;
        voice_version: string;
      }>('SELECT * FROM web_v7_requests WHERE operation_id=?', claim.operationId);
      ensure(frozen && hash(frozen.request_json) === frozen.request_digest, 'WEB_V7_REQUEST_INVALID');
      let request: TextGenerationRequest;
      try {
        request = JSON.parse(frozen.request_json) as TextGenerationRequest;
      } catch {
        ensure(false, 'WEB_V7_REQUEST_INVALID');
      }
      // v7 pins for a v7 request, the pinned v8 ones for a v8 request.
      ensure(framePinsMatch(frozen, request), 'WEB_V7_REQUEST_INVALID');
      ensure(
        request.jobId === claim.operationId &&
          request.scope.worldId === scope.worldId &&
          request.scope.conversationId === scope.conversationId &&
          request.scope.characterId === scope.characterId &&
          request.deliveryMode === 'voice' &&
          sameIds(request.requiredMessageIds, turnMemberIds(this.store, claim.operationId, scope.inputMessageId)),
        'WEB_V7_REQUEST_INVALID',
      );
      const draft = this.readKnown({ operationId: claim.operationId, phase: 'draft', ordinal: -1 }, scope);
      const review = this.readKnown({ operationId: claim.operationId, phase: 'review', ordinal: -1 }, scope);
      const candidate = applyReview(review, parseDraft(draft, request), request, DROP_INVALID_METADATA);
      const candidateJson = JSON.stringify(candidate),
        candidateDigest = hash(candidateJson);
      const output = this.store.all<{ phase: string; output_digest: string; provider: string }>(
        `SELECT phase,output_digest,provider
        FROM web_provider_attempts WHERE operation_id=? AND phase IN ('draft','review')
          AND +state='known' AND outcome='succeeded'`,
        claim.operationId,
      );
      ensure(output.length === 2, 'WEB_PROVIDER_OUTPUT_UNAVAILABLE');
      const draftRow = output.find((row) => row.phase === 'draft')!;
      this.store.run(
        `INSERT INTO web_provider_candidates VALUES (?,?,?,?,?,?,?,?)`,
        claim.operationId,
        frozen.request_digest,
        candidateJson,
        candidateDigest,
        frozen.voice_version,
        draftRow.output_digest,
        output.find((row) => row.phase === 'review')!.output_digest,
        this.now(),
      );
      candidate.bubbles.forEach((bubble, ordinal) =>
        this.store.run(
          `INSERT INTO web_provider_voice_segments(operation_id,ordinal,text_digest,voice_version,state)
          VALUES (?,?,?,?,'pending')`,
          claim.operationId,
          ordinal,
          hash(bubble.text),
          frozen.voice_version,
        ),
      );
      const now = this.now();
      ensure(
        this.store.run(
          `UPDATE web_operations SET status='text_ready',stage_version=stage_version+1,
        audio_queued_at=?,audio_wait_used_ms=0,audio_wait_started_at=?,
        lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
        WHERE id=? AND status='text_running' AND stage_version=? AND lease_epoch=?
          AND lease_token=? AND lease_owner=? AND lease_expires_at>? AND deadline_at>?`,
          now,
          now,
          claim.operationId,
          claim.stageVersion,
          claim.epoch,
          claim.token,
          claim.owner,
          now,
          now,
        ).changes === 1,
        'WEB_PROVIDER_CLAIM_STALE',
      );
      recordTextDone(this.store, claim.operationId, now);
      this.recordReplyModels(claim.operationId);
      return { candidate, draftProvider: draftRow.provider };
    });
    // After the commit, so a retried commit never logs twice for one reply.
    logReplyScriptStripped(committed.draftProvider, committed.candidate.scriptStripped ?? 0);
    return committed.candidate;
  }
  /** Byte-complete in-memory provider asset; a late receipt never advances an expired claim. */
  attachKnownSpeech(claim: WebStageClaim, scope: Scope, audio?: ProviderAudioCache) {
    this.check();
    ensure(claim.stage === 'audio' && Number.isSafeInteger(claim.ordinal), 'WEB_PROVIDER_CLAIM_STALE');
    return this.store.transaction(() => {
      this.liveClaim(claim, scope);
      const ordinal = claim.ordinal!;
      const row = this.store.get<{ candidate_json: string; voice_version: string }>(
        'SELECT candidate_json,voice_version FROM web_provider_candidates WHERE operation_id=?',
        claim.operationId,
      );
      ensure(row && row.voice_version === claim.voiceVersion, 'WEB_PROVIDER_CANDIDATE_INVALID');
      const candidate = JSON.parse(row.candidate_json) as DialogueCandidate;
      const bubble = candidate.bubbles[ordinal];
      ensure(bubble && hash(bubble.text) === claim.textDigest, 'WEB_PROVIDER_CANDIDATE_INVALID');
      const output = this.store.get<ProviderAudioRow & { spoken_text: string; sha256: string }>(
        `SELECT * FROM web_provider_outputs
          WHERE operation_id=? AND phase='speech' AND ordinal=?`,
        claim.operationId,
        ordinal,
      );
      ensure(output && output.spoken_text === bubble.text, 'WEB_PROVIDER_OUTPUT_INVALID');
      const bytes = this.readKnown({ operationId: claim.operationId, phase: 'speech', ordinal }, scope, audio);
      ensure(bytes instanceof Buffer && hash(bytes) === output.sha256, 'WEB_PROVIDER_OUTPUT_INVALID');
      const info = inspectPCM(bytes, 60_000),
        durationMs = Math.round(info.durationMs);
      ensure(durationMs > 0, 'WEB_PROVIDER_OUTPUT_INVALID');
      const mediaId = randomUUID(),
        now = this.now();
      const external = !!output.audio_ref_json;
      this.store.run(
        `INSERT INTO web_provider_media_assets(operation_id,ordinal,media_id,origin,principal_id,
        player_id,world_id,conversation_id,character_id,input_message_id,text_digest,voice_version,sha256,
        byte_length,duration_ms,audio_bytes,verified_at${external ? ',audio_ref_json' : ''})
        VALUES (?,?,?,'provider',?,?,?,?,?,?,?,?,?,?,?,?,?${external ? ',?' : ''})`,
        claim.operationId,
        ordinal,
        mediaId,
        ...scopeArgs(scope),
        claim.textDigest!,
        claim.voiceVersion!,
        output.sha256,
        bytes.length,
        durationMs,
        external ? null : bytes,
        now,
        ...(external ? [output.audio_ref_json!] : []),
      );
      ensure(
        this.store.run(
          `UPDATE web_provider_voice_segments SET state='complete',completed_at=?
        WHERE operation_id=? AND ordinal=? AND state='running' AND claim_stage_version=?
          AND claim_epoch=? AND claim_token=?`,
          now,
          claim.operationId,
          ordinal,
          claim.stageVersion,
          claim.epoch,
          claim.token,
        ).changes === 1,
        'WEB_PROVIDER_CLAIM_STALE',
      );
      const pending = !!this.store.get(
        `SELECT 1 FROM web_provider_voice_segments
        WHERE operation_id=? AND state='pending'`,
        claim.operationId,
      );
      ensure(
        this.store.run(
          `UPDATE web_operations SET status='audio_pending',stage_version=stage_version+1,
        audio_wait_started_at=?,lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
        WHERE id=? AND status='audio_running' AND stage_version=? AND lease_epoch=?
          AND lease_token=? AND lease_owner=? AND lease_expires_at>? AND deadline_at>?`,
          pending ? now : null,
          claim.operationId,
          claim.stageVersion,
          claim.epoch,
          claim.token,
          claim.owner,
          now,
          now,
        ).changes === 1,
        'WEB_PROVIDER_CLAIM_STALE',
      );
      recordAudioProgress(this.store, claim.operationId, now);
      return mediaId;
    });
  }
  /** Installs a digest-verified user selection (see verifySelectedVoiceSetup); never uploads. */
  configureSelectedVoice(input: {
    characterId: string;
    voiceVersion: string;
    voiceRevision: number;
    profileId: string;
    referenceId: string;
    model: VoiceModelBinding;
    evidence: Record<string, string>;
  }) {
    this.check();
    ensure(
      [input.characterId, input.voiceVersion].every((value) => /^[A-Za-z0-9_.:-]{1,128}$/.test(value)) &&
        Number.isSafeInteger(input.voiceRevision) &&
        input.voiceRevision > 0 &&
        /^[A-Za-z0-9_-]{1,128}$/.test(input.profileId) &&
        /^[A-Za-z0-9_-]{1,128}$/.test(input.referenceId) &&
        isVoiceModelBinding(input.model) &&
        /^[a-f0-9]{64}$/.test(input.evidence.selectionSHA256 ?? '') &&
        /^[a-f0-9]{64}$/.test(input.evidence.voiceSHA256 ?? ''),
      'WEB_PROVIDER_VOICE_UNAPPROVED',
    );
    const evidence = JSON.stringify(input.evidence);
    this.store.transaction(() => {
      ensure(
        this.store.get('SELECT 1 FROM character_templates WHERE id=?', input.characterId),
        'WEB_CHARACTER_UNAVAILABLE',
      );
      const prior = this.store.get<{
        voice_version: string;
        voice_revision: number;
        profile_id: string;
        reference_id: string;
        model: string;
        source: string;
        evidence_json: string | null;
      }>('SELECT * FROM web_provider_voice_bindings WHERE character_id=?', input.characterId);
      if (prior)
        ensure(
          prior.source === 'user_selected' &&
            prior.voice_version === input.voiceVersion &&
            prior.voice_revision === input.voiceRevision &&
            prior.profile_id === input.profileId &&
            prior.reference_id === input.referenceId &&
            prior.model === input.model &&
            prior.evidence_json === evidence,
          'WEB_PROVIDER_VOICE_CONFLICT',
        );
      else
        this.store.run(
          `INSERT INTO web_provider_voice_bindings VALUES (?,?,?,?,?,?,'user_selected',1,?)`,
          input.characterId,
          input.voiceVersion,
          input.voiceRevision,
          input.profileId,
          input.referenceId,
          input.model,
          evidence,
        );
    });
  }
  /** Browse-card welcome clip in the bound voice; text must be the user's fixed line. */
  registerWelcome(input: {
    characterId: string;
    voiceVersion: string;
    body: string;
    wav: Uint8Array;
    audioReference?: MediaObjectReference;
  }) {
    this.check();
    const line = webWelcomeLines(this.store, input.characterId)?.find((candidate) => candidate.text === input.body);
    ensure(line && input.wav.byteLength <= 6_000_000, 'WEB_PROVIDER_WELCOME_INVALID');
    const bytes = Buffer.from(input.wav),
      info = inspectPCM(bytes, 60_000);
    const durationMs = Math.round(info.durationMs),
      sha256 = hash(bytes);
    ensure(durationMs > 0 && info.channels === 1 && info.sampleRate === 24_000, 'WEB_PROVIDER_WELCOME_INVALID');
    const external = !!(this.store as WebStore).providerAudio;
    ensure(external === !!input.audioReference, 'WEB_AUDIO_REFERENCE_INVALID');
    if (input.audioReference)
      checkAudioReference(
        input.audioReference,
        fixedObjectScope(this.store as WebStore, 'welcome', input.characterId, input.voiceVersion),
        bytes,
      );
    return this.store.transaction(() => {
      ensure(
        this.store.get(
          `SELECT 1 FROM web_provider_voice_bindings WHERE character_id=?
        AND voice_version=?`,
          input.characterId,
          input.voiceVersion,
        ),
        'WEB_PROVIDER_VOICE_UNAPPROVED',
      );
      const prior = this.store.get<{ media_id: string; sha256: string }>(
        `SELECT media_id,sha256
        FROM web_provider_welcome_assets WHERE character_id=? AND voice_version=?`,
        input.characterId,
        input.voiceVersion,
      );
      if (prior) {
        ensure(prior.sha256 === sha256, 'WEB_PROVIDER_WELCOME_CONFLICT');
        return prior.media_id;
      }
      const mediaId = randomUUID();
      this.store.run(
        `INSERT INTO web_provider_welcome_assets(character_id,voice_version,text_version,body,
        media_id,origin,sha256,byte_length,duration_ms,audio_bytes,created_at${external ? ',audio_ref_json' : ''})
        VALUES (?,?,?,?,?,'operator_approved',?,?,?,?,?${external ? ',?' : ''})`,
        input.characterId,
        input.voiceVersion,
        line.id,
        input.body,
        mediaId,
        sha256,
        bytes.length,
        durationMs,
        external ? null : bytes,
        this.now(),
        ...(external ? [JSON.stringify(input.audioReference)] : []),
      );
      return mediaId;
    });
  }
  /** Trial footer in the bound voice (fixture in tests, provider-rendered clip in runtime). */
  registerApprovedFooter(input: {
    characterId: string;
    voiceVersion: string;
    body: string;
    wav: Uint8Array;
    approved: true;
    audioReference?: MediaObjectReference;
  }) {
    this.check();
    ensure(
      input.approved === true &&
        input.body === SYNTHETIC_TRIAL_FOOTER &&
        input.voiceVersion.length > 0 &&
        input.wav.byteLength <= 6_000_000,
      'WEB_PROVIDER_FOOTER_INVALID',
    );
    const bytes = Buffer.from(input.wav),
      info = inspectPCM(bytes, 60_000);
    const durationMs = Math.round(info.durationMs),
      sha256 = hash(bytes);
    ensure(durationMs > 0 && info.channels === 1 && info.sampleRate === 24_000, 'WEB_PROVIDER_FOOTER_INVALID');
    const external = !!(this.store as WebStore).providerAudio;
    ensure(external === !!input.audioReference, 'WEB_AUDIO_REFERENCE_INVALID');
    if (input.audioReference)
      checkAudioReference(
        input.audioReference,
        fixedObjectScope(this.store as WebStore, 'footer', input.characterId, input.voiceVersion),
        bytes,
      );
    return this.store.transaction(() => {
      ensure(
        this.store.get('SELECT 1 FROM character_templates WHERE id=?', input.characterId),
        'WEB_CHARACTER_UNAVAILABLE',
      );
      const prior = this.store.get<{ media_id: string; sha256: string; body: string }>(
        'SELECT media_id,sha256,body FROM web_provider_footer_assets WHERE character_id=? AND voice_version=?',
        input.characterId,
        input.voiceVersion,
      );
      if (prior) {
        ensure(prior.sha256 === sha256 && prior.body === input.body, 'WEB_PROVIDER_FOOTER_CONFLICT');
        return prior.media_id;
      }
      const mediaId = randomUUID();
      this.store.run(
        `INSERT INTO web_provider_footer_assets(character_id,voice_version,media_id,origin,
        body,sha256,byte_length,duration_ms,audio_bytes,created_at${external ? ',audio_ref_json' : ''})
        VALUES (?,?,?,'operator_approved',?,?,?,?,?,?${external ? ',?' : ''})`,
        input.characterId,
        input.voiceVersion,
        mediaId,
        input.body,
        sha256,
        bytes.length,
        durationMs,
        external ? null : bytes,
        this.now(),
        ...(external ? [JSON.stringify(input.audioReference)] : []),
      );
      return mediaId;
    });
  }
  async registerFixedAudio(
    kind: 'welcome' | 'footer',
    input: {
      characterId: string;
      voiceVersion: string;
      body: string;
      wav: Uint8Array;
    },
  ) {
    const bytes = Buffer.from(input.wav);
    ensure(
      kind === 'welcome'
        ? !!webWelcomeLines(this.store, input.characterId)?.some((line) => line.text === input.body)
        : kind === 'footer' && input.body === SYNTHETIC_TRIAL_FOOTER,
      'WEB_PROVIDER_FIXED_AUDIO_INVALID',
    );
    const info = inspectPCM(bytes, 60_000);
    ensure(
      bytes.length <= 6_000_000 && info.channels === 1 && info.sampleRate === 24_000 && Math.round(info.durationMs) > 0,
      'WEB_PROVIDER_FIXED_AUDIO_INVALID',
    );
    const audioReference = await (this.store as WebStore).providerAudio?.stage(
      fixedObjectScope(this.store as WebStore, kind, input.characterId, input.voiceVersion),
      bytes,
      async () => {
        ensure(
          this.store.get(
            `SELECT 1 FROM web_provider_voice_bindings WHERE character_id=?
          AND voice_version=? AND approved=1`,
            input.characterId,
            input.voiceVersion,
          ),
          'WEB_PROVIDER_VOICE_UNAPPROVED',
        );
      },
    );
    const value = { ...input, wav: bytes, ...(audioReference ? { audioReference } : {}) };
    return kind === 'welcome' ? this.registerWelcome(value) : this.registerApprovedFooter({ ...value, approved: true });
  }
  /** Only approved browse-card audio is public; footer/narrative IDs never match this lookup. */
  async readWelcomeAudio(mediaId: string) {
    this.check();
    type Row = ProviderAudioRow & {
      character_id: string;
      voice_version: string;
      body: string;
      sha256: string;
      byte_length: number;
      duration_ms: number;
      scope_version: string;
      current_version: string;
    };
    const read = () =>
      this.store.get<Row>(
        `SELECT w.*,w.voice_version scope_version,v.voice_version current_version FROM web_provider_welcome_assets w
        JOIN web_provider_voice_bindings v ON v.character_id=w.character_id
        WHERE w.media_id=? AND w.origin='operator_approved' AND v.source='user_selected' AND v.approved=1`,
        mediaId,
      ) ??
      // The clip of one line of a multi-line welcome (its object scope names the line).
      (webWelcomeLinesInstalled(this.store)
        ? this.store.get<Row>(
            `SELECT l.*,l.voice_version||'#'||l.line_id scope_version,v.voice_version current_version
            FROM web_provider_welcome_lines l JOIN web_provider_voice_bindings v ON v.character_id=l.character_id
            WHERE l.media_id=? AND v.source='user_selected' AND v.approved=1`,
            mediaId,
          )
        : undefined);
    const row = read();
    ensure(!row || !webCharacterDeleted(this.store, row.character_id), 'NOT_FOUND');
    ensure(row && welcomeClipServable(this.store, row, row.current_version), 'WEB_PROVIDER_WELCOME_UNAVAILABLE');
    const authorize = async () => {
      const current = read();
      ensure(!webCharacterDeleted(this.store, row.character_id), 'NOT_FOUND');
      ensure(
        current?.sha256 === row.sha256 &&
          current.voice_version === row.voice_version &&
          welcomeClipServable(this.store, row, current.current_version) &&
          current.audio_ref_json === row.audio_ref_json,
        'WEB_PROVIDER_WELCOME_UNAVAILABLE',
      );
    };
    const cache: ProviderAudioCache = new Map();
    const bytes = await loadProviderAudio(
      this.store as WebStore,
      row,
      fixedObjectScope(this.store as WebStore, 'welcome', row.character_id, row.scope_version),
      authorize,
      cache,
    );
    ensure(
      bytes.length === row.byte_length &&
        hash(bytes) === row.sha256 &&
        Math.round(inspectPCM(bytes, 60_000).durationMs) === row.duration_ms,
      'WEB_PROVIDER_WELCOME_INVALID',
    );
    return bytes;
  }
  /** Offline output-completeness gate only; live entitlement/publisher wiring is not present. */
  validatePublication(
    operationId: string,
    scope: Scope,
    speechOrdinals: number[],
    voiceVersion: string,
    audio?: ProviderAudioCache,
  ) {
    this.check();
    ensure(
      speechOrdinals.length > 0 &&
        new Set(speechOrdinals).size === speechOrdinals.length &&
        speechOrdinals.every((ordinal, index) => ordinal === index),
      'WEB_PROVIDER_PUBLICATION_INVALID',
    );
    ensure(
      this.store.get(
        `SELECT 1 FROM web_operations o JOIN web_principals p
      ON p.id=o.principal_id AND p.world_id=o.world_id
      WHERE o.id=? AND o.principal_id=? AND p.player_id=? AND o.world_id=? AND o.conversation_id=?
        AND o.character_id=? AND o.input_message_id=? AND o.deadline_at>?
        AND o.status NOT IN ('published','cancelled','failed')`,
        operationId,
        ...scopeArgs(scope),
        this.now(),
      ),
      'WEB_PROVIDER_PUBLICATION_INVALID',
    );
    const frozen = this.store.get<{
      request_json: string;
      request_digest: string;
      protocol_digest: string;
      prompt_digest: string;
      voice_version: string;
    }>(
      'SELECT request_json,request_digest,protocol_digest,prompt_digest,voice_version FROM web_v7_requests WHERE operation_id=?',
      operationId,
    );
    ensure(
      frozen && hash(frozen.request_json) === frozen.request_digest && frozen.voice_version === voiceVersion,
      'WEB_PROVIDER_PUBLICATION_INVALID',
    );
    let request: TextGenerationRequest;
    try {
      request = JSON.parse(frozen.request_json) as TextGenerationRequest;
    } catch {
      ensure(false, 'WEB_PROVIDER_PUBLICATION_INVALID');
    }
    ensure(framePinsMatch(frozen, request), 'WEB_PROVIDER_PUBLICATION_INVALID');
    ensure(
      request.jobId === operationId &&
        request.scope.worldId === scope.worldId &&
        request.scope.conversationId === scope.conversationId &&
        request.scope.characterId === scope.characterId &&
        request.deliveryMode === 'voice' &&
        sameIds(request.requiredMessageIds, turnMemberIds(this.store, operationId, scope.inputMessageId)),
      'WEB_PROVIDER_PUBLICATION_INVALID',
    );
    const draftKey = { operationId, phase: 'draft' as const, ordinal: -1 };
    const reviewKey = { operationId, phase: 'review' as const, ordinal: -1 };
    const draft = this.readKnown(draftKey, scope);
    const review = this.readKnown(reviewKey, scope);
    const candidate = applyReview(review, parseDraft(draft, request), request, DROP_INVALID_METADATA);
    ensure(candidate.bubbles.length === speechOrdinals.length, 'WEB_PROVIDER_PUBLICATION_INVALID');
    ensure(
      this.store.get<{ n: number }>(
        `SELECT count(*) AS n FROM web_provider_outputs
      WHERE operation_id=? AND phase='speech'`,
        operationId,
      )?.n === speechOrdinals.length,
      'WEB_PROVIDER_PUBLICATION_INVALID',
    );
    for (const key of [
      draftKey,
      reviewKey,
      ...speechOrdinals.map((ordinal) => ({ operationId, phase: 'speech' as const, ordinal })),
    ]) {
      const row = this.attempt(key);
      ensure(
        row.voice_version === voiceVersion &&
          row.request_digest ===
            this.store.get<{ request_digest: string }>(
              'SELECT request_digest FROM web_v7_requests WHERE operation_id=?',
              operationId,
            )?.request_digest,
        'WEB_PROVIDER_PUBLICATION_INVALID',
      );
      if (key.phase === 'speech') {
        this.readKnown(key, scope, audio);
        const output = this.store.get<{ spoken_text: string }>(
          `SELECT spoken_text FROM web_provider_outputs WHERE operation_id=? AND phase='speech' AND ordinal=?`,
          operationId,
          key.ordinal,
        );
        ensure(output?.spoken_text === candidate.bubbles[key.ordinal]?.text, 'WEB_PROVIDER_PUBLICATION_INVALID');
      }
    }
    return true;
  }
}

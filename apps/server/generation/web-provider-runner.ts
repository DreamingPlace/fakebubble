import { createHash, randomUUID } from 'node:crypto';
import type { Clock, DialogueCandidate } from '../../../packages/contracts/index.ts';
import type {
  ProviderCallSpec,
  ProviderMeter,
  ProviderObservation,
} from '../../../packages/contracts/provider-calls.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { providerRequestHash } from '../../../packages/domain/provider-request.ts';
import {
  isVoiceModelBinding,
  resolveVoiceModel,
  type SpeechRequest,
  type VoiceModelBinding,
} from '../../../packages/contracts/audio.ts';
import type { SoundCue } from '../../../packages/contracts/index.ts';
import { spokenText } from '../../../packages/contracts/emoji.ts';
import { FishAudio, dropLoudDirections, fishSpeechRequest } from '../../../workers/audio/fish.ts';
import { webSpeechRequest } from './web-speech-request.ts';
import { siteVoiceModel } from './web-voice-model-setting.ts';
import { finalizeFishWav, inspectPCM, pcmLevels, WavRejection } from '../../../workers/audio/wav.ts';
import { billedRejection, SpeechFailure } from '../../../workers/audio/validation-error.ts';
import type { DeepSeekTextGenerator } from './deepseek.ts';
import type { WebSpeechWire } from '../../../packages/contracts/web-generation-rpc.ts';
import type { BusinessStore as Store } from '../platform/store-contract.ts';
import type { WebRuntimeStore as WebStore } from '../platform/web-store-contract.ts';
import { checkWebV7SceneAtDispatch, readWebV7Request } from './web-v7-request.ts';
import type { WebStageClaim, WebCoordinatorLease } from '../admission/web-stage-queue.ts';
import { WebProviderOffline } from './web-provider-offline.ts';
import { WebVerticalPublisher } from '../conversation/web-vertical-publisher.ts';
import { requireWebContent } from '../admission/web-retention.ts';
import type { WebAttemptBudget } from '../budget/web-provider-budget-contract.ts';
import type { ProviderAudioCache } from '../audio/web-provider-media.ts';
import type { WebEmbedConfig } from '../../../config/web-embeddings.ts';
import type { EmbeddingProvider } from './embedding-provider.ts';
import { WebEmbedRunner } from './web-embed-runner.ts';
import { textRouteFor } from './web-text-routing.ts';
import { isNotBilled, isRefusedRequest } from './text-wire.ts';
import type { AnswerDetail } from './web-provider-offline.ts';
import { isByokOperation } from '../byok/web-byok-schema.ts';
import { talkedOver } from '../groups/web-group-turns-schema.ts';
import { requestFallback } from '../admission/web-stage-metrics.ts';
import type { WebByok } from '../byok/web-byok.ts';
import { headRoute, textStageLimits } from './text-stage-limits.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import type { WebStageRun, WebTextJob, WebTextRun } from '../../../packages/contracts/web-generation-rpc.ts';
import type { TextRoute } from '../../../packages/contracts/text-route.ts';

/** A fixed code for why a call is UNKNOWN (never a message or content): a domain code, a code-shaped error message, else a generic one. */
const unknownCode = (error: unknown) =>
  error instanceof DomainError
    ? error.code
    : error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
      ? error.message
      : 'WEB_GENERATION_CALL_UNCONFIRMED';

/** An archived attempt keeps only its code; the provider's own answer (status and error type) goes to the log, codes only. */
const logNotBilled = (code: string, observation: { httpStatus?: unknown; errorType?: unknown }) => {
  const { httpStatus, errorType } = answerOf(observation);
  console.log(JSON.stringify({ event: 'web_provider_not_billed', code, httpStatus, errorType }));
};
/** The answer the provider gave to a refused call, as it goes on the attempt's receipt. */
const answerOf = (observation: { httpStatus?: unknown; errorType?: unknown }): AnswerDetail => ({
  ...(Number.isSafeInteger(observation.httpStatus) &&
  (observation.httpStatus as number) >= 100 &&
  (observation.httpStatus as number) <= 599
    ? { httpStatus: observation.httpStatus as number }
    : {}),
  ...(typeof observation.errorType === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(observation.errorType)
    ? { errorType: observation.errorType }
    : {}),
});
/** HTTP 429 of any text provider. */
const isTextRateLimit = (code: string | null | undefined) =>
  code === 'DEEPSEEK_RATE_LIMITED' || code === 'XAI_RATE_LIMITED' || code === 'GEMINI_RATE_LIMITED';

type Phase = 'draft' | 'review';
type Scope = {
  principalId: string;
  playerId: string;
  worldId: string;
  conversationId: string;
  characterId: string;
  inputMessageId: string;
};
export type FakeFish = (
  request: WebSpeechWire,
  signal: AbortSignal,
  authorize?: () => void | Promise<void>,
  /** Pass the timeout to generation so the Worker performing the provider call enforces it. */
  options?: { callTimeoutMs: number },
) => Promise<{ audio: Uint8Array; receipt: unknown; usageUnits: number }>;
type WebTextGenerator = Pick<
  DeepSeekTextGenerator,
  'textProtocol' | 'policyHash' | 'generateAcceptedStages' | 'generateAcceptedReviewFromKnownDraft'
> & {
  /**
   * Use one data-only job and one result across the Worker boundary; the in-process transport can use metered
   * callbacks without crossing that boundary.
   */
  runText?(job: WebTextJob, signal?: AbortSignal): Promise<WebTextRun>;
  /** False when the generation Worker has no `runText` yet: refused BEFORE anything is reserved. */
  supportsRunText?(): boolean;
} & Partial<Pick<DeepSeekTextGenerator, 'writerPolicyHash' | 'writerProfilePolicyHash' | 'writerMemesPolicyHash'>>; // Missing v8 policy hashes make the runner refuse the v8 request before sending it.

/** Explicit live adapter. Constructing it does not send or read credentials. */
export function fishTransport(audio: FishAudio): FakeFish {
  return async (request, signal) => {
    const prepared = fishSpeechRequest(request.speech, request.model);
    ensure(
      audio.model === request.model &&
        prepared.body === request.body &&
        prepared.bytes === request.billedTextBytes &&
        prepared.requestHash === request.wireRequestHash,
      'WEB_PROVIDER_WIRE_MISMATCH',
    );
    const result = await audio.generate(request.speech, signal);
    ensure(
      result.inputUTF8Bytes === request.billedTextBytes && result.model === request.model,
      'WEB_PROVIDER_USAGE_MISMATCH',
    );
    return {
      audio: result.audio,
      receipt: {
        requestId: result.requestId,
        elapsedMs: result.elapsedMs,
        durationMs: result.durationMs,
        containerNormalization: result.containerNormalization ?? null,
      },
      usageUnits: request.billedTextBytes,
    };
  };
}

/** Schema113 memory-only business runner. Injected transports cannot write the database. */
export class WebProviderRunner {
  private readonly ledger: WebProviderOffline;
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly text: WebTextGenerator;
  private readonly fish: FakeFish;
  private readonly budget: WebAttemptBudget | undefined;
  /** A BYOK reply needs this service for its one-call key access and voice cap; fail closed when it is absent. */
  private byok: WebByok | undefined;
  private readonly recovery: Promise<void>;
  private recovered: boolean;
  /** Memory embeddings (indexing and reply-time query embedding); absent unless the deployment enables them. */
  readonly embedding: WebEmbedRunner | undefined;
  /** The local server creates its application (and so the key store) after the runner: it hands the store over here. */
  useByok(byok: WebByok | null) {
    this.byok = byok ?? undefined;
  }
  constructor(
    store: Store,
    clock: Clock,
    text: WebTextGenerator,
    fish: FakeFish,
    budget?: WebAttemptBudget,
    embed?: { provider: EmbeddingProvider; config?: WebEmbedConfig },
    options: { byok?: WebByok } = {},
  ) {
    this.byok = options.byok;
    this.store = store;
    this.clock = clock;
    this.text = text;
    this.fish = fish;
    this.ledger = new WebProviderOffline(store, clock);
    this.budget = budget;
    if (embed) {
      this.embedding = new WebEmbedRunner(store, clock, embed.provider, embed.config);
      this.embedding.ledger.ensureBudget();
    }
    const recovery = budget?.recoverKnown(store, clock.now());
    this.recovered = recovery === undefined;
    this.recovery = Promise.resolve(recovery).then(() => {
      this.recovered = true;
    });
    // The owner may not start a runner immediately; whenReady/run* still observe the rejection.
    void this.recovery.catch(() => {});
  }
  whenReady() {
    return this.recovery;
  }
  private frozen(operationId: string) {
    const { request, row } = readWebV7Request(this.store as WebStore, operationId);
    const scope: Scope = {
      principalId: row.principal_id,
      playerId: row.player_id,
      worldId: row.world_id,
      conversationId: row.conversation_id,
      characterId: row.character_id,
      inputMessageId: row.input_message_id,
    };
    return { request, row, scope };
  }
  /** No call of this reply's text was ever sent: no answer kept, none waiting for a retry, none moved down the chain. */
  private unsentText(operationId: string, scope: Scope) {
    return (['draft', 'review'] as const).every(
      (phase) =>
        this.ledger.attemptState({ operationId, phase, ordinal: -1 }, scope) === null &&
        this.ledger.attemptGeneration(operationId, phase) === 0,
    );
  }
  /**
   * The player spoke while the money of a group speaker was being reserved, before anything was sent: each reserved attempt is
   * settled at zero, in the shared budget too, so nothing stays held for a call that is not made, and the reply ends.
   */
  private async skipReserved(claim: WebStageClaim, scope: Scope, phases: readonly Phase[]) {
    const keys = phases.map((phase) => ({ operationId: claim.operationId, phase, ordinal: -1 }));
    this.store.transaction(() => {
      for (const key of keys) {
        this.ledger.markSentForClaim(claim, key, scope);
        this.ledger.settleNotBilled(claim, key, scope, 'WEB_STAGE_NOT_RUN');
      }
    });
    for (const key of keys) {
      await this.budget?.settleAttempt(this.store, key);
      this.ledger.archiveNotBilled(key, scope, 'WEB_STAGE_NOT_RUN');
    }
    this.ledger.cancelUnsent(claim);
  }
  async runText(claim: WebStageClaim, signal: AbortSignal): Promise<DialogueCandidate | null> {
    if (this.text.runText) return this.runTextOnce(claim, signal);
    return this.runTextCallbacks(claim, signal);
  }
  private async runTextCallbacks(claim: WebStageClaim, signal: AbortSignal): Promise<DialogueCandidate | null> {
    await this.whenReady();
    // Disallow BYOK here because only runTextOnce passes the player's key for a single call.
    ensure(!isByokOperation(this.store, claim.operationId), 'WEB_GENERATION_ROUTE_MISSING');
    ensure(claim.stage === 'text' && this.text.textProtocol === 'accepted-v7', 'WEB_PROVIDER_STAGE_INVALID');
    const { request, row, scope } = this.frozen(claim.operationId);
    const policyHash =
      request.writer === 'v8'
        ? request.writerMemes === true
          ? this.text.writerMemesPolicyHash
          : request.writerProfile === true
            ? this.text.writerProfilePolicyHash
            : this.text.writerPolicyHash
        : this.text.policyHash;
    ensure(policyHash, 'WEB_WRITER_UNSUPPORTED');
    const draftKey = { operationId: claim.operationId, phase: 'draft' as const, ordinal: -1 };
    const reviewKey = { operationId: claim.operationId, phase: 'review' as const, ordinal: -1 };
    const draftState = this.ledger.attemptState(draftKey, scope);
    const reviewState = this.ledger.attemptState(reviewKey, scope);
    // not_sent is acceptable only for an attempt a provider rejected with HTTP 429 (it is retried, never resent blind).
    const retryable = (state: string | null, key: { operationId: string; phase: Phase; ordinal: number }) =>
      state === null || state === 'known' || (state === 'not_sent' && this.ledger.isRewound(key));
    ensure(
      retryable(draftState, draftKey) &&
        retryable(reviewState, reviewKey) &&
        (reviewState === null || draftState === 'known'),
      'WEB_PROVIDER_RECOVERY_UNKNOWN',
    );
    if (reviewState === 'known') {
      this.ledger.readKnownTextStage(draftKey, scope);
      this.ledger.readKnownTextStage(reviewKey, scope);
      return this.commitReviewedForVoice(claim, scope);
    }
    const knownDraft = draftState === 'known' ? this.ledger.readKnownTextStage(draftKey, scope) : null;
    // A group speaker the player has talked over is not written, unless a call of its text was already sent.
    const unsent = this.unsentText(claim.operationId, scope);
    if (unsent && talkedOver(this.store, claim.operationId)) {
      this.ledger.cancelUnsent(claim);
      return null;
    }
    let skipped = false;
    // Without a route, generation uses its default DeepSeek models.
    const route = textRouteFor(this.store, claim.operationId, this.clock.now(), (phase) =>
      this.ledger.abandonedProviders(claim.operationId, phase),
    );
    const position: Record<Phase, number> = { draft: 0, review: 0 };
    const specs = new Map<Phase, ProviderCallSpec>();
    const observations = new Map<Phase, ProviderObservation>();
    const started = new Set<Phase>();
    // Set when the provider answered HTTP 429 and the stage claim went back to pending for a backoff retry.
    let returnedForRetry = false;
    const meter: ProviderMeter = {
      reserve: (calls) => {
        for (const call of calls) {
          ensure(
            (call.stage === 'draft' || call.stage === 'review') &&
              (call.provider === 'deepseek' || (route !== undefined && ['xai', 'gemini'].includes(call.provider))) &&
              call.bounds.unit === 'tokens',
            'WEB_PROVIDER_STAGE_INVALID',
          );
          specs.set(call.stage, call);
        }
        return {
          start: async (stage, requestHash, requestBytes) => {
            ensure(
              (stage === 'draft' || stage === 'review') &&
                requestHash &&
                /^[a-f0-9]{64}$/.test(requestHash) &&
                Number.isSafeInteger(requestBytes) &&
                requestBytes! > 0,
              'WEB_PROVIDER_STAGE_INVALID',
            );
            const spec = specs.get(stage);
            ensure(spec && spec.bounds.unit === 'tokens', 'WEB_PROVIDER_STAGE_INVALID');
            if (route) {
              // The generator walks the same chain: a call may only be for a model of it, never an earlier one.
              const index = route[stage].findIndex((ref) => ref.provider === spec.provider && ref.model === spec.model);
              ensure(index >= position[stage], 'WEB_PROVIDER_STAGE_INVALID');
              position[stage] = index;
            }
            const key = { operationId: claim.operationId, phase: stage, ordinal: -1 };
            // Byte-level BPE never yields more prompt tokens than wire bytes (tools and messages are
            // inside the body); the 2^20 context ceiling stays as the outer bound.
            const maxUnits = Math.min(spec.bounds.inputTokens, requestBytes!) + spec.bounds.outputTokens;
            ensure(Number.isSafeInteger(maxUnits), 'WEB_PROVIDER_STAGE_INVALID');
            this.ledger.reserveForClaim(claim, {
              ...key,
              ...scope,
              requestDigest: row.request_digest,
              policyHash,
              wireRequestHash: requestHash,
              voiceVersion: row.voice_version,
              provider: spec.provider,
              model: spec.model,
              maxUnits,
            });
            await this.budget?.beginAttempt(this.store, key, this.ledger.isRewound(key), this.ledger.isRequeued(key));
            ensure(!signal.aborted, 'WEB_PROVIDER_ABORTED');
            if (unsent && stage === 'draft' && talkedOver(this.store, claim.operationId)) {
              skipped = true;
              await this.skipReserved(claim, scope, [stage]);
              throw new DomainError('WEB_GROUP_SPEAKER_SKIPPED');
            }
            this.ledger.markSentForClaim(claim, key, scope);
            started.add(stage);
            return {
              finish: async (observation) => {
                observations.set(stage, observation);
                if (observation.outcome !== 'succeeded') {
                  const usage = observation.usage;
                  if (usage.unit === 'tokens' && usage.inputTokens !== null && usage.outputTokens !== null) {
                    this.ledger.confirm(key, scope, {
                      outcome: 'failed',
                      receipt: observation,
                      usageUnits: usage.inputTokens + usage.outputTokens,
                    });
                    await this.budget?.settleAttempt(this.store, key);
                  } else if (route && isNotBilled(observation.errorCode) && position[stage] + 1 < route[stage].length) {
                    // The provider proved it did not run the request: settle it at zero, then the generator retries ONCE
                    // on the next model of the chain as a fresh attempt (new hold, new shared reservation).
                    const code = observation.errorCode!;
                    this.ledger.settleNotBilled(claim, key, scope, code, answerOf(observation));
                    await this.budget?.settleAttempt(this.store, key);
                    this.ledger.archiveNotBilled(key, scope, code);
                    logNotBilled(code, observation);
                    started.delete(stage);
                    position[stage] += 1;
                  } else if (
                    observation.outcome === 'failed' &&
                    isTextRateLimit(observation.errorCode) &&
                    this.ledger.supportsRateLimitRetry()
                  ) {
                    // HTTP 429 on the LAST model of the chain (or the only one, DeepSeek today): the provider rejected the
                    // request before running it (known not executed), so it gets the same 2/4/8 s backoff before we give up.
                    // The rejection counter's CHECK only names DEEPSEEK_RATE_LIMITED; it labels "text provider rate limit".
                    const verdict = this.ledger.rejectForRetry(claim, key, scope, 'DEEPSEEK_RATE_LIMITED');
                    if (verdict.action === 'retry') returnedForRetry = true;
                    else {
                      this.ledger.confirm(key, scope, { outcome: 'failed', receipt: observation, usageUnits: 0 });
                      await this.budget?.settleAttempt(this.store, key);
                    }
                  } else if ((route || isRefusedRequest(observation.errorCode)) && isNotBilled(observation.errorCode)) {
                    // Last model of the chain and the provider proved it did not run: a known zero charge, not UNKNOWN.
                    this.ledger.confirm(key, scope, { outcome: 'failed', receipt: observation, usageUnits: 0 });
                    await this.budget?.settleAttempt(this.store, key);
                  } else this.ledger.markUnknown(key, scope, observation.errorCode ?? undefined, answerOf(observation));
                }
              },
            };
          },
          close: () => {},
        };
      },
    };
    const accept = async (stage: import('../../../packages/contracts/index.ts').AcceptedV7StageOutput) => {
      const key = { operationId: claim.operationId, phase: stage.stage, ordinal: -1 };
      const observed = observations.get(stage.stage);
      ensure(
        stage.jobId === claim.operationId &&
          stage.requestDigest === row.request_digest &&
          stage.policyHash === policyHash &&
          observed?.outcome === 'succeeded' &&
          observed.usage.unit === 'tokens' &&
          observed.usage.inputTokens !== null &&
          observed.usage.outputTokens !== null,
        'WEB_PROVIDER_STAGE_UNCONFIRMED',
      );
      const attempt = this.store.get<{ wire_request_hash: string }>(
        `SELECT wire_request_hash
        FROM web_provider_attempts WHERE operation_id=? AND phase=? AND ordinal=-1`,
        claim.operationId,
        stage.stage,
      );
      ensure(attempt?.wire_request_hash === stage.wireRequestHash, 'WEB_PROVIDER_STAGE_UNCONFIRMED');
      this.ledger.confirm(key, scope, {
        outcome: 'succeeded',
        receipt: observed,
        usageUnits: observed.usage.inputTokens + observed.usage.outputTokens,
        output: stage.payload,
        metadata: stage.metadata,
      });
      await this.budget?.settleAttempt(this.store, key);
    };
    try {
      if (knownDraft)
        await this.text.generateAcceptedReviewFromKnownDraft(request, signal, knownDraft, accept, meter, route);
      else await this.text.generateAcceptedStages(request, signal, accept, meter, route);
    } catch (error) {
      if (returnedForRetry || skipped) return null;
      for (const phase of started) {
        const key = { operationId: claim.operationId, phase, ordinal: -1 };
        if (this.ledger.attemptState(key, scope) === 'sent') this.ledger.markUnknown(key, scope);
      }
      // End the reply before the deadline when the chain is exhausted and nothing was billed.
      // The ledger refuses to end it this way if an UNKNOWN attempt might still have been billed.
      if (route && error instanceof DomainError && isNotBilled(error.code)) {
        try {
          this.ledger.failChainExhausted(claim);
        } catch {
          // The deadline still ends the operation; the original error is the one to report.
        }
      }
      throw error;
    }
    return this.commitReviewedForVoice(claim, scope);
  }

  /**
   * Keep reservations and settlement on the business side so generation can run without callbacks:
   *
   *   1. ONE transaction holds the money for EVERY stage of this call (draft and review): local holds, running-slot tickets.
   *   2. The shared budget is reserved for each stage, then ONE transaction marks them sent (the possible-send boundary).
   *   3. ONE call to generation with plain data (the limits it may spend, per-call timeout) returns ONE result.
   *   4. Each stage is settled from that result: known (usage), not sent, or UNKNOWN. An UNKNOWN stage is never retried and its
   *      hold is never released; the reply ends now (failUnconfirmed), so the player's next message is served normally.
   *
   * A stage that proved "not billed" on a model that has a successor in its chain is settled at zero and the chain moves on
   * as a new call with a new reservation; the normal reply makes one call.
   */
  private async runTextOnce(claim: WebStageClaim, signal: AbortSignal): Promise<DialogueCandidate | null> {
    await this.whenReady();
    ensure(claim.stage === 'text' && this.text.textProtocol === 'accepted-v7', 'WEB_PROVIDER_STAGE_INVALID');
    const { request, row, scope } = this.frozen(claim.operationId);
    const policyHash =
      request.writer === 'v8'
        ? request.writerMemes === true
          ? this.text.writerMemesPolicyHash
          : request.writerProfile === true
            ? this.text.writerProfilePolicyHash
            : this.text.writerPolicyHash
        : this.text.policyHash;
    ensure(policyHash, 'WEB_WRITER_UNSUPPORTED');
    ensure(this.text.supportsRunText?.() !== false, 'WEB_GENERATION_ROUTE_MISSING');
    const keyOf = (phase: Phase) => ({ operationId: claim.operationId, phase, ordinal: -1 });
    // A chain has at most 3 models; every extra round is a model proven not billed.
    for (let round = 0; round < 4; round++) {
      const draftKey = keyOf('draft'),
        reviewKey = keyOf('review');
      const draftState = this.ledger.attemptState(draftKey, scope);
      const reviewState = this.ledger.attemptState(reviewKey, scope);
      const retryable = (state: string | null, key: { operationId: string; phase: Phase; ordinal: number }) =>
        state === null || state === 'known' || (state === 'not_sent' && this.ledger.isRewound(key));
      ensure(
        retryable(draftState, draftKey) &&
          retryable(reviewState, reviewKey) &&
          (reviewState === null || draftState === 'known'),
        'WEB_PROVIDER_RECOVERY_UNKNOWN',
      );
      if (reviewState === 'known') {
        this.ledger.readKnownTextStage(draftKey, scope);
        this.ledger.readKnownTextStage(reviewKey, scope);
        return this.commitReviewedForVoice(claim, scope);
      }
      const knownDraft = draftState === 'known' ? this.ledger.readKnownTextStage(draftKey, scope) : null;
      const route = textRouteFor(this.store, claim.operationId, this.clock.now(), (phase) =>
        this.ledger.abandonedProviders(claim.operationId, phase),
      );
      const outcome = await this.textRound({ claim, signal, request, row, scope, policyHash, knownDraft, route });
      if (outcome === 'again') continue;
      if (outcome === 'retry' || outcome === 'skipped') return null;
      return this.commitReviewedForVoice(claim, scope);
    }
    throw new DomainError('WEB_PROVIDER_STAGE_INVALID');
  }

  /**
   * The reviewed text is committed and, in the SAME transaction, a reply that has no voice is published as text only: the existing
   * voice-to-text path, no audio call, no voice reservation. That is a BYOK reply admitted without voice (the player was short on
   * voice points), and a reply with a bubble of nothing but emoji, which has no words to speak.
   */
  private commitReviewedForVoice(claim: WebStageClaim, scope: Scope) {
    return this.store.transaction(() => {
      const candidate = this.ledger.commitReviewed(claim, scope);
      const wordless = candidate.bubbles.some((bubble) => !spokenText(bubble.text));
      const unpaid =
        !!this.byok && isByokOperation(this.store, claim.operationId) && !this.byok.voiceAllowed(claim.operationId);
      if (wordless || unpaid) {
        // The same durable decision as a given-up voice stage (reason audio_wait, no audio started, nothing reserved): no wait clock runs.
        requestFallback(this.store, claim.operationId, 'audio_wait', this.clock.now(), 0);
        // A wordless reply was never queued for a voice, so the voice alerts do not count it as one that was lost.
        this.store.run(
          `UPDATE web_operations SET audio_wait_started_at=NULL,stage_version=stage_version+1,
            audio_queued_at=CASE WHEN ? THEN NULL ELSE audio_queued_at END WHERE id=? AND status='text_ready'`,
          wordless ? 1 : 0,
          claim.operationId,
        );
      }
      return candidate;
    });
  }
  private async textRound(input: {
    claim: WebStageClaim;
    signal: AbortSignal;
    request: ReturnType<WebProviderRunner['frozen']>['request'];
    row: ReturnType<WebProviderRunner['frozen']>['row'];
    scope: Scope;
    policyHash: string;
    knownDraft: ReturnType<WebProviderOffline['readKnownTextStage']> | null;
    route: TextRoute | undefined;
  }): Promise<'done' | 'again' | 'retry' | 'skipped'> {
    const { claim, signal, request, row, scope, policyHash, knownDraft, route } = input;
    // A group speaker the player has talked over is not written, unless a call of its text was already sent.
    const unsent = this.unsentText(claim.operationId, scope);
    if (unsent && talkedOver(this.store, claim.operationId)) {
      this.ledger.cancelUnsent(claim);
      return 'skipped';
    }
    // A reply on the player's own key. The key is opened HERE, before anything is reserved, for this one call; a key that
    // was deleted since admission fails the reply now (nothing reserved, nothing sent, no fallback to the owner's models).
    const byokOp = isByokOperation(this.store, claim.operationId);
    ensure(!byokOp || this.byok, 'WEB_BYOK_UNAVAILABLE');
    let opened: { provider: string; key: string } | null = null;
    if (byokOp) {
      const { provider, key } = this.byok!.openForOperation(claim.operationId);
      opened = { provider, key };
    }
    // The shared budget is the OWNER's money: a BYOK attempt is never reserved in it or settled against it (the deliberate exception).
    const settleShared = (key: { operationId: string; phase: Phase; ordinal: number }) =>
      byokOp ? undefined : this.budget?.settleAttempt(this.store, key);
    const phases: Phase[] = knownDraft ? ['review'] : ['draft', 'review'];
    const keyOf = (phase: Phase) => ({ operationId: claim.operationId, phase, ordinal: -1 });
    const limits = textStageLimits(request, headRoute(route), knownDraft === null);
    const limitOf = (phase: Phase) => limits[phase]!;
    const concurrency = webConcurrency(this.store);
    // 1. The money for every stage, in ONE transaction. The wire request does not exist yet (the review's prompt contains the
    //    draft), so each hold uses the stage's full bound and a pending request hash that is stable for this attempt; the real
    //    hash comes back in the result and is kept in the receipt.
    const pending = (phase: Phase) =>
      createHash('sha256')
        .update(
          JSON.stringify([
            'wire-pending',
            claim.operationId,
            phase,
            this.ledger.attemptGeneration(claim.operationId, phase),
          ]),
        )
        .digest('hex');
    this.store.transaction(() => {
      for (const phase of phases) {
        const limit = limitOf(phase);
        this.ledger.reserveForClaim(
          claim,
          {
            ...keyOf(phase),
            ...scope,
            requestDigest: row.request_digest,
            policyHash,
            wireRequestHash: pending(phase),
            voiceVersion: row.voice_version,
            // Use the BYOK bookkeeping provider so player-key attempts do not consume a house provider budget.
            provider: byokOp ? 'byok' : limit.provider,
            model: byokOp ? 'byok' : limit.model,
            maxUnits: limit.inputTokens + limit.outputTokens,
          },
          true,
        );
      }
    });
    // 2. The shared budget, before anything can be sent; then the possible-send boundary for every stage in one transaction.
    for (const phase of phases) {
      const key = keyOf(phase);
      if (!byokOp)
        await this.budget?.beginAttempt(this.store, key, this.ledger.isRewound(key), this.ledger.isRequeued(key));
    }
    ensure(!signal.aborted, 'WEB_PROVIDER_ABORTED');
    if (unsent && talkedOver(this.store, claim.operationId)) {
      await this.skipReserved(claim, scope, phases);
      return 'skipped';
    }
    this.store.transaction(() => {
      for (const phase of phases) this.ledger.markSentForClaim(claim, keyOf(phase), scope);
    });
    // 3. ONE call. Whatever happens in it, every stage is either settled below or left UNKNOWN and held.
    let run: WebTextRun | null = null;
    let failure: unknown = null;
    try {
      run = await this.text.runText!(
        {
          reservationId: `${claim.operationId}:${claim.stageVersion}`,
          request,
          policyHash,
          known: knownDraft,
          ...(route ? { route: headRoute(route)! } : {}),
          ...(opened ? { byok: opened } : {}),
          stages: { draft: limits.draft, review: limits.review },
          callTimeoutMs: concurrency.textCallTimeoutMs,
        },
        signal,
      );
    } catch (error) {
      failure = error;
    }
    // The key was for that one call: nothing here holds it any longer.
    opened = null;
    // 4. Settle from the result.
    let again = false;
    let retry = false;
    let unconfirmed = false;
    let failedCode: string | null = null;
    const settleKnownZero = async (phase: Phase, receipt: unknown) => {
      const key = keyOf(phase);
      this.ledger.confirm(key, scope, { outcome: 'failed', receipt, usageUnits: 0 });
      await settleShared(key);
    };
    /** Reserved and marked sent but never started: settled at zero and removed, so a later round or retry starts clean. */
    const releaseNotRun = async (phase: Phase, code: string) => {
      const key = keyOf(phase);
      if (this.ledger.attemptState(key, scope) !== 'sent') return;
      // A BYOK attempt is never archived as a backup (the backup table is for the owner's models): it is settled at zero in place.
      if (this.ledger.canArchive() && !byokOp) {
        this.ledger.settleNotBilled(claim, key, scope, code);
        await settleShared(key);
        this.ledger.archiveNotBilled(key, scope, code);
      } else await settleKnownZero(phase, { notRun: true, code });
    };
    // First: every stage that never started (its hold must be released BEFORE a 429 retry hands the claim back).
    const first = phases.find((phase) => run && run.stages[phase].state === 'not_sent');
    for (const phase of phases) {
      if (!run || run.stages[phase].state !== 'not_sent' || this.ledger.attemptState(keyOf(phase), scope) !== 'sent')
        continue;
      const result = run.result;
      // The stage that failed to START because of a pre-send answer (no key, body too large) is the first one that did not run
      // while everything before it succeeded.
      const earlier = phases.slice(0, phases.indexOf(phase));
      const mine =
        route !== undefined &&
        phase === first &&
        !result.ok &&
        isNotBilled(result.code) &&
        earlier.every((p) => {
          const r = run!.stages[p];
          return r.state === 'started' && r.observation?.outcome === 'succeeded';
        });
      if (mine && !result.ok) {
        await releaseNotRun(phase, result.code);
        failedCode = result.code;
        if (route![phase].length > 1 && this.ledger.canArchive()) again = true;
        else this.ledger.failChainExhausted(claim);
      } else await releaseNotRun(phase, 'WEB_STAGE_NOT_RUN');
    }
    // Then: every stage that was handed to the provider, in order.
    for (const phase of phases) {
      const key = keyOf(phase);
      if (this.ledger.attemptState(key, scope) !== 'sent') continue;
      const stage: WebStageRun | null = run ? run.stages[phase] : null;
      if (stage === null || stage.state === 'not_sent' || stage.observation === null) {
        // The whole call failed (it may have sent anything), or a stage was handed to the provider and nothing came back.
        this.ledger.markUnknown(key, scope, unknownCode(failure));
        unconfirmed = true;
        continue;
      }
      const observation = stage.observation;
      if (observation.outcome === 'succeeded') {
        const accepted = stage.accepted;
        const usage = observation.usage;
        if (
          !accepted ||
          accepted.jobId !== claim.operationId ||
          accepted.requestDigest !== row.request_digest ||
          accepted.policyHash !== policyHash ||
          accepted.stage !== phase ||
          accepted.wireRequestHash !== stage.wireRequestHash ||
          usage.unit !== 'tokens' ||
          usage.inputTokens === null ||
          usage.outputTokens === null
        ) {
          // A claimed success that cannot be tied to this request is not trusted: the call may have been billed.
          this.ledger.markUnknown(key, scope, 'WEB_PROVIDER_STAGE_UNCONFIRMED');
          unconfirmed = true;
          continue;
        }
        this.ledger.confirm(key, scope, {
          outcome: 'succeeded',
          receipt: { ...observation, wireRequestHash: stage.wireRequestHash },
          usageUnits: usage.inputTokens + usage.outputTokens,
          output: accepted.payload,
          metadata: accepted.metadata,
        });
        await settleShared(key);
        continue;
      }
      const receipt = { ...observation, wireRequestHash: stage.wireRequestHash };
      const usage = observation.usage;
      if (usage.unit === 'tokens' && usage.inputTokens !== null && usage.outputTokens !== null) {
        this.ledger.confirm(key, scope, {
          outcome: 'failed',
          receipt,
          usageUnits: usage.inputTokens + usage.outputTokens,
        });
        await settleShared(key);
        failedCode = observation.errorCode ?? 'TEXT_NETWORK_ERROR';
      } else if (route && isNotBilled(observation.errorCode) && route[phase].length > 1 && this.ledger.canArchive()) {
        // The provider proved it did not run the request: settle at zero, then retry on the next model of the chain.
        const code = observation.errorCode!;
        this.ledger.settleNotBilled(claim, key, scope, code, answerOf(observation));
        await settleShared(key);
        this.ledger.archiveNotBilled(key, scope, code);
        logNotBilled(code, observation);
        again = true;
        failedCode = code;
      } else if (
        observation.outcome === 'failed' &&
        isTextRateLimit(observation.errorCode) &&
        this.ledger.supportsRateLimitRetry()
      ) {
        // HTTP 429: the provider rejected the request before running it. The same 2/4/8 s backoff as before, then give up.
        const verdict = this.ledger.rejectForRetry(claim, key, scope, 'DEEPSEEK_RATE_LIMITED');
        if (verdict.action === 'retry') retry = true;
        else await settleKnownZero(phase, receipt);
        failedCode = observation.errorCode;
      } else if ((route || isRefusedRequest(observation.errorCode)) && isNotBilled(observation.errorCode)) {
        await settleKnownZero(phase, receipt);
        failedCode = observation.errorCode;
      } else {
        this.ledger.markUnknown(
          key,
          scope,
          observation.errorCode ?? 'WEB_GENERATION_CALL_UNCONFIRMED',
          answerOf(observation),
        );
        unconfirmed = true;
      }
    }
    if (unconfirmed) {
      // UNKNOWN: held, never retried, never released. The reply ends now.
      try {
        this.ledger.failUnconfirmed(claim);
      } catch {
        // The stage lease still ends it: recover() treats every sent attempt as UNKNOWN.
      }
      throw failure instanceof Error ? failure : new DomainError(failedCode ?? 'WEB_GENERATION_CALL_UNCONFIRMED');
    }
    if (byokOp) {
      // What a call says about the KEY: a refused key / no balance / rate limit marks it 不可用 with its reason; a clean reply
      // marks it 可用 again. A timeout or a 5xx says nothing about the key.
      const code = failedCode ?? (run && !run.result.ok ? run.result.code : null);
      if (code) this.byok!.noteOutcome(claim.operationId, { code });
      else if (!retry && !again) this.byok!.noteOutcome(claim.operationId, { ok: true });
    }
    if (retry) return 'retry';
    if (again) return 'again';
    if (failedCode || (run && !run.result.ok))
      throw new DomainError(failedCode ?? (run!.result.ok ? 'TEXT_NETWORK_ERROR' : run!.result.code));
    return 'done';
  }
  async runSpeech(claim: WebStageClaim, signal: AbortSignal): Promise<string | null> {
    await this.whenReady();
    ensure(claim.stage === 'audio' && Number.isSafeInteger(claim.ordinal), 'WEB_PROVIDER_STAGE_INVALID');
    const { row, scope } = this.frozen(claim.operationId);
    const voice = this.store.get<{
      voice_version: string;
      voice_revision: number;
      profile_id: string;
      reference_id: string;
      model: VoiceModelBinding;
      approved: number;
      source: string;
    }>('SELECT * FROM web_provider_voice_bindings WHERE character_id=?', scope.characterId);
    ensure(
      voice?.approved === 1 &&
        ['synthetic_fixture', 'user_selected'].includes(voice.source) &&
        isVoiceModelBinding(voice.model) &&
        voice.voice_version === row.voice_version &&
        claim.voiceVersion === row.voice_version,
      'WEB_PROVIDER_VOICE_UNAPPROVED',
    );
    const key = { operationId: claim.operationId, phase: 'speech' as const, ordinal: claim.ordinal! };
    const state = this.ledger.attemptState(key, scope);
    ensure(
      state === null || state === 'known' || (state === 'not_sent' && this.ledger.isRewound(key)),
      'WEB_PROVIDER_RECOVERY_UNKNOWN',
    );
    const audioCache: ProviderAudioCache = new Map();
    if (state === 'known') {
      if ((this.store as WebStore).providerAudio) await this.ledger.loadKnownAudio(key, scope, audioCache);
      return this.ledger.attachKnownSpeech(claim, scope, audioCache);
    }
    const candidate = this.store.get<{ candidate_json: string }>(
      'SELECT candidate_json FROM web_provider_candidates WHERE operation_id=?',
      claim.operationId,
    );
    ensure(candidate, 'WEB_PROVIDER_CANDIDATE_INVALID');
    const stored = JSON.parse(candidate.candidate_json) as {
      bubbles: { text: string; expression: SpeechRequest['expression']; soundCue?: SoundCue }[];
      bubbleMarkup?: (string | null)[];
    };
    const bubble = stored.bubbles[key.ordinal];
    ensure(bubble && typeof bubble.text === 'string', 'WEB_PROVIDER_CANDIDATE_INVALID');
    // The binding is a pin or "unpinned" (it follows the owner's site setting). The model actually sent, reserved, priced and
    // hashed is resolved ONCE per voice attempt, here: a switch made while the reply is being spoken applies from the next call.
    const model = resolveVoiceModel(voice.model, siteVoiceModel(this.store));
    const deliveryStyle = checkWebV7SceneAtDispatch(this.store as WebStore, claim.operationId, this.clock.now());
    const speech: SpeechRequest = webSpeechRequest({
      jobId: `${claim.operationId}-${key.ordinal}`,
      text: bubble.text,
      expression: bubble.expression,
      voice: { profileId: voice.profile_id, referenceId: voice.reference_id, version: voice.voice_revision },
      model,
      // The user heard and selected these voices with Fish quality-guard on (verified on import).
      userSelected: voice.source === 'user_selected',
      deliveryStyle,
      ...(bubble.soundCue === undefined ? {} : { soundCue: bubble.soundCue }),
      // Only Drama 3 gets inline directions because an s2 model would read the brackets aloud.
      // Keep stored, displayed and checked text free of the markup regardless of the speech model.
      ...(model === 'drama-3' && typeof stored.bubbleMarkup?.[key.ordinal] === 'string'
        ? { markup: dropLoudDirections(stored.bubbleMarkup[key.ordinal]!) }
        : {}),
    });
    const prepared = fishSpeechRequest(speech, model);
    const { body, bytes: maxUnits, requestHash: wireRequestHash } = prepared;
    this.ledger.reserveForClaim(claim, {
      ...key,
      ...scope,
      requestDigest: row.request_digest,
      policyHash: providerRequestHash(
        'fish://offline-policy',
        model,
        JSON.stringify([voice.profile_id, voice.reference_id, voice.voice_version]),
      ),
      wireRequestHash,
      voiceVersion: row.voice_version,
      provider: 'fish',
      model: model,
      maxUnits,
    });
    await this.budget?.beginAttempt(this.store, key, this.ledger.isRewound(key), this.ledger.isRequeued(key));
    ensure(!signal.aborted, 'WEB_PROVIDER_ABORTED');
    // markSentForClaim rechecks lease, entitlement, input and scene after the remote await.
    this.ledger.markSentForClaim(claim, key, scope);
    let knownReceipt: { providerReceipt: unknown; usageUnits: number } | undefined;
    let storingAudio = false;
    try {
      const result = await this.fish(
        { body, wireRequestHash, model: model, billedTextBytes: maxUnits, speech },
        signal,
        () => {
          ensure(!signal.aborted, 'WEB_PROVIDER_ABORTED');
          this.ledger.validateSentForClaim(claim, key, scope);
        },
        { callTimeoutMs: webConcurrency(this.store).speechCallTimeoutMs },
      );
      ensure(result.usageUnits === maxUnits, 'WEB_PROVIDER_USAGE_MISMATCH');
      knownReceipt = { providerReceipt: result.receipt, usageUnits: result.usageUnits };
      const { audio } = finalizeFishWav(result.audio);
      const info = inspectPCM(audio, 60_000);
      if (info.channels !== 1 || info.sampleRate !== 24000 || !(pcmLevels(audio).rms > 0.00001))
        throw new WavRejection('WEB_PROVIDER_AUDIO_INVALID', result.audio);
      storingAudio = true;
      const audioReference = await this.ledger.stageAudio(key, scope, audio);
      storingAudio = false;
      this.ledger.confirm(key, scope, {
        outcome: 'succeeded',
        receipt: result.receipt,
        usageUnits: result.usageUnits,
        output: audio,
        spokenText: bubble.text,
        ...(audioReference ? { audioReference } : {}),
      });
      await this.budget?.settleAttempt(this.store, key);
    } catch (error) {
      // HTTP 429 means the provider rejected the request before running it: known not executed, never UNKNOWN.
      // A timeout, network error or 5xx has a different code and still falls through to UNKNOWN below.
      if (
        error instanceof DomainError &&
        error.code === 'FISH_RATE_LIMITED' &&
        this.ledger.supportsRateLimitRetry() &&
        this.ledger.attemptState(key, scope) === 'sent'
      ) {
        const verdict = this.ledger.rejectForRetry(claim, key, scope, 'FISH_RATE_LIMITED');
        if (verdict.action === 'exhausted') {
          this.ledger.exhaustAudioToFallback(claim, key, scope, 'FISH_RATE_LIMITED');
          await this.budget?.settleAttempt(this.store, key);
        }
        return null;
      }
      // A complete but rejected provider response is still a known bill. Network failures
      // without bounded usage remain UNKNOWN; neither case permits regeneration.
      let audioRefused = error instanceof WavRejection;
      if (billedRejection(error, { model, bytes: maxUnits, text: bubble.text })) {
        knownReceipt = { providerReceipt: error.generation, usageUnits: maxUnits };
        // Complete, but the call was given up before its audio was judged.
        audioRefused = !['AUDIO_REQUEST_ABORTED', 'AUDIO_REQUEST_TIMEOUT'].includes(error.code);
      }
      if (knownReceipt && ['sent', 'unknown'].includes(this.ledger.attemptState(key, scope)!)) {
        const wav = error instanceof WavRejection || error instanceof SpeechFailure ? error.wav : null;
        const bill = {
          receipt: {
            providerReceipt: knownReceipt.providerReceipt,
            failure: storingAudio
              ? 'WEB_AUDIO_STORAGE_FAILED'
              : error instanceof DomainError
                ? error.code
                : 'WEB_PROVIDER_AUDIO_INVALID',
            ...(wav ? { wav } : {}),
          },
          usageUnits: knownReceipt.usageUnits,
        };
        // Only refused audio is answered with the text. Any other failure after the bill, such as our own storage, fails the reply.
        const asText = audioRefused && this.ledger.failAudioToFallback(claim, key, scope, bill);
        if (!audioRefused) this.ledger.confirm(key, scope, { outcome: 'failed', ...bill });
        await this.budget?.settleAttempt(this.store, key);
        if (asText) return null;
      }
      if (this.ledger.attemptState(key, scope) === 'sent') {
        // UNKNOWN either way. A reply that is still this claim's is answered with its reviewed text.
        const code = unknownCode(error);
        if (this.ledger.unknownAudioToFallback(claim, key, scope, code)) return null;
        this.ledger.markUnknown(key, scope, code);
      }
      throw error;
    }
    if ((this.store as WebStore).providerAudio) await this.ledger.loadKnownAudio(key, scope, audioCache);
    return this.ledger.attachKnownSpeech(claim, scope, audioCache);
  }
  /**
   * No audio slot freed up within audioFallbackWaitMs: record the decision and settle, at zero charge, whatever
   * this operation still holds for the unused audio stage (an attempt a provider rejected earlier).
   */
  async beginTextFallback(operationId: string) {
    await this.whenReady();
    const settled = this.ledger.beginWaitFallback(operationId);
    for (const key of settled) await this.budget?.settleAttempt(this.store, key);
    return settled.length;
  }
  /**
   * Settles in the shared budget, at the zero charge already recorded, attempts that were released: voice attempts by a decision to
   * publish as text, and calls an ended reply never sent.
   */
  async settleReleased(keys: { operationId: string; phase: string; ordinal: number }[]) {
    await this.whenReady();
    for (const key of keys) await this.budget?.settleAttempt(this.store, key);
  }
  /** Publish the already-reviewed text candidate as text bubbles. No new text is generated and no provider is called. */
  async publishTextFallback(coordinator: WebCoordinatorLease, operationId: string) {
    await this.whenReady();
    ensure(this.recovered, 'WEB_SHARED_RECOVERY_PENDING');
    const { scope } = this.frozen(operationId);
    requireWebContent(this.store, this.clock, scope.principalId, scope.worldId);
    const publisher = new WebVerticalPublisher(this.store as WebStore, this.clock, randomUUID);
    return publisher.publishTextFallback(publisher.claimTextFallback(coordinator, operationId, 'provider-publisher'));
  }
  private publication(operationId: string) {
    ensure(this.recovered, 'WEB_SHARED_RECOVERY_PENDING');
    const { row, scope } = this.frozen(operationId);
    requireWebContent(this.store, this.clock, scope.principalId, scope.worldId);
    const prior = this.store.get<{ receipt_json: string }>(
      `SELECT receipt_json FROM web_publications
      WHERE operation_id=? AND principal_id=? AND player_id=? AND world_id=?
        AND conversation_id=? AND character_id=? AND input_message_id=?`,
      operationId,
      scope.principalId,
      scope.playerId,
      scope.worldId,
      scope.conversationId,
      scope.characterId,
      scope.inputMessageId,
    );
    const receipt = prior
      ? (JSON.parse(prior.receipt_json) as {
          operationId: string;
          messageIds: string[];
          footerMessageId: string | null;
        })
      : null;
    const ordinals = this.store
      .all<{ ordinal: number }>(
        `SELECT ordinal FROM web_provider_voice_segments
      WHERE operation_id=? ORDER BY ordinal`,
        operationId,
      )
      .map((item) => item.ordinal);
    return { receipt, ordinals, row, scope };
  }
  publish(coordinator: WebCoordinatorLease, operationId: string) {
    const { receipt, ordinals, row, scope } = this.publication(operationId);
    if (receipt) return receipt;
    this.ledger.validatePublication(operationId, scope, ordinals, row.voice_version);
    const publisher = new WebVerticalPublisher(this.store as WebStore, this.clock, randomUUID);
    return publisher.publish(publisher.claim(coordinator, operationId, 'provider-publisher'));
  }
  async publishAsync(coordinator: WebCoordinatorLease, operationId: string) {
    await this.whenReady();
    const { receipt, ordinals, row, scope } = this.publication(operationId);
    if (receipt) return receipt;
    const audio: ProviderAudioCache = new Map();
    if ((this.store as WebStore).providerAudio)
      for (const ordinal of ordinals)
        await this.ledger.loadKnownAudio({ operationId, phase: 'speech', ordinal }, scope, audio);
    this.ledger.validatePublication(operationId, scope, ordinals, row.voice_version, audio);
    const publisher = new WebVerticalPublisher(this.store as WebStore, this.clock, randomUUID);
    return publisher.publishAsync(publisher.claim(coordinator, operationId, 'provider-publisher'), audio);
  }
}

import { BYOK_MODEL_ID, BYOK_KEY_SHAPE } from '../../../packages/contracts/byok.ts';
import { byokProvider } from '../../../packages/contracts/provider-registry.ts';
import { providerRequestHash } from '../../../packages/domain/provider-request.ts';
import { finishProviderCall, closeProviderReservation } from '../../../packages/domain/provider-metering.ts';
import { createHash } from 'node:crypto';
import type {
  AcceptedV7StageOutput,
  TextGenerationRequest,
  TextGenerationResult,
  TextGenerationStage,
  TextGenerator,
} from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { bubbleLimits, BubbleValidationError, inspectBubbles } from '../../../packages/domain/bubbles.ts';
import { TextGenerationFailure } from './text-generation-error.ts';
import { DROP_INVALID_METADATA, draftTool, reviewTool } from './accepted-text-protocol.ts';
import type { TextDraft } from './accepted-text-protocol.ts';
import { promptMessages, reviewPromptMessages } from './accepted-text-prompt.ts';
import {
  WRITER_V8_GROUP_TEMPERATURE,
  WRITER_V8_MAX_TOKENS,
  WRITER_V8_TEMPERATURE,
  applyReview,
  isGroupRequest,
  parseDraft,
  writerDraftMessages,
  writerGuardMessages,
  writerGuardTool,
  writerPolicyHash,
} from './writer-v8.ts';
import type { WriterDraft } from './writer-v8.ts';
import {
  createTextGenerationPolicy,
  draftTemperatureHash,
  generationPolicyHash,
  textRequestParameters,
} from './text-generation-policy.ts';
import type { TextGenerationPolicy, TextGenerationPolicyOptions } from './text-generation-policy.ts';
import type {
  ProviderCallObserver,
  ProviderMeter,
  ProviderReservation,
} from '../../../packages/contracts/provider-calls.ts';
import { DEEPSEEK_INPUT_RESERVATION } from './deepseek-usage.ts';
import {
  MAX_REQUEST_BYTES,
  TEXT_ENDPOINTS,
  chatBody,
  chatObservation,
  chatPlainBody,
  chatUsage,
  connectFailure,
  failureDetail,
  failureDetailOf,
  isNotBilled,
  outputBound,
  refusedAnswer,
  scopeUser,
  statusFailure,
  wellFormedMessages,
} from './text-wire.ts';
import type { ModelRef, TextProviderId, TextRoute } from './text-wire.ts';
import { PLAYER_MODELS } from '../../../packages/contracts/player-models.ts';
import { SUPPORTED_TEXT_MODELS } from '../platform/config.ts';
import { isByokProvider } from '../../../packages/contracts/text-route.ts';
import type { ByokProviderId } from '../../../packages/contracts/text-route.ts';
import { buildByokRequest, normalizeByokResponse, usableByokKey } from './byok-text.ts';
import { isReviewModelId } from '../../../packages/contracts/review-model.ts';
import { rehearsalTemperatureAllowed } from '../../../packages/contracts/web-rehearsal.ts';

/**
 * False only for a Claude / GPT call with no ByokCall and no test key (nothing to reserve, and no key to send either).
 * A call on a player's key (`ByokCall`) goes through the caller's meter like any other: that meter is the caller's own
 * bookkeeping (the business object records it under the 'byok' pseudo-provider and holds nothing of the owner's budget).
 */
const ledgered = (ref: ModelRef, byok?: ByokCall) =>
  byok !== undefined || !isByokProvider(ref.provider) || ref.keySource === 'test';

function object(value: unknown): asserts value is Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_TEXT_RESPONSE');
}
const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

async function readBody(response: Response): Promise<unknown> {
  ensure(response.body, 'INVALID_TEXT_RESPONSE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 262_144) {
        await reader.cancel();
        throw new DomainError('TEXT_RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError('INVALID_TEXT_RESPONSE');
  }
}

function reportedModel(value: unknown): { reportedModel?: string } {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? { reportedModel: value } : {};
}
function responseMetadata(
  value: unknown,
  model: string,
  elapsedMs: number,
  provider: TextProviderId = 'deepseek',
): Omit<TextGenerationResult, 'reply'> {
  object(value);
  let usage: TextGenerationResult['usage'] = null;
  if (value.usage !== undefined && value.usage !== null) {
    object(value.usage);
    const split = chatUsage(provider, value);
    ensure(split.inputTokens !== null && split.outputTokens !== null, 'INVALID_TEXT_USAGE');
    usage = {
      inputTokens: split.inputTokens,
      outputTokens: split.outputTokens,
      totalTokens: split.inputTokens + split.outputTokens,
      ...(split.cacheHitInputTokens === null ? {} : { cacheHitInputTokens: split.cacheHitInputTokens }),
      ...(split.cacheMissInputTokens === null ? {} : { cacheMissInputTokens: split.cacheMissInputTokens }),
    };
  }
  return {
    provider,
    model,
    ...reportedModel(value.model),
    usage,
    elapsedMs,
    requestId: typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value.id) ? value.id : null,
  };
}

/** Strict function calls carry output data only. There is no tool dispatcher or execution loop. */
export function parseDeepSeekToolResponse(
  value: unknown,
  expectedName: string,
  provider: TextProviderId = 'deepseek',
): unknown {
  object(value);
  ensure(Array.isArray(value.choices) && value.choices.length === 1, 'INVALID_TEXT_RESPONSE');
  const choice: unknown = value.choices[0];
  object(choice);
  // xAI and Gemini may report the forced function call as "stop"; the call itself is checked below either way.
  ensure(
    choice.finish_reason === 'tool_calls' || (provider !== 'deepseek' && choice.finish_reason === 'stop'),
    'TEXT_INCOMPLETE_RESPONSE',
  );
  object(choice.message);
  const message = choice.message;
  ensure(message.role === 'assistant', 'INVALID_TEXT_RESPONSE');
  ensure(
    !message.refusal &&
      (provider !== 'deepseek' ||
        message.content == null ||
        (typeof message.content === 'string' && !message.content.trim())),
    'TEXT_CONTENT_REJECTED',
  );
  ensure(Array.isArray(message.tool_calls) && message.tool_calls.length === 1, 'INVALID_TEXT_TOOL_RESPONSE');
  const call: unknown = message.tool_calls[0];
  object(call);
  object(call.function);
  ensure(
    call.type === 'function' &&
      call.function.name === expectedName &&
      typeof call.function.arguments === 'string' &&
      call.function.arguments.trim().length > 0,
    'INVALID_TEXT_TOOL_RESPONSE',
  );
  try {
    return JSON.parse(call.function.arguments);
  } catch {
    throw new DomainError('INVALID_REPLY_JSON');
  }
}

/** The plain-text answer of the v8 writer. No tool call is allowed; the draft payload is `{text}`. */
export function parsePlainTextResponse(value: unknown): { text: string } {
  object(value);
  ensure(Array.isArray(value.choices) && value.choices.length === 1, 'INVALID_TEXT_RESPONSE');
  const choice: unknown = value.choices[0];
  object(choice);
  ensure(choice.finish_reason === 'stop' || choice.finish_reason === 'length', 'TEXT_INCOMPLETE_RESPONSE');
  object(choice.message);
  const message = choice.message;
  ensure(message.role === 'assistant' && !message.refusal, 'TEXT_CONTENT_REJECTED');
  ensure(
    message.tool_calls == null || (Array.isArray(message.tool_calls) && message.tool_calls.length === 0),
    'INVALID_TEXT_RESPONSE',
  );
  ensure(typeof message.content === 'string' && message.content.trim().length > 0, 'INVALID_TEXT_RESPONSE');
  return { text: message.content };
}

/** The model's own words in a provider response (the tool-call arguments, else any text), for admin diagnosis only. */
export function rawModelOutput(value: unknown): string {
  try {
    const message = (value as { choices?: Array<{ message?: Record<string, unknown> }> }).choices?.[0]?.message;
    const calls = message?.tool_calls as Array<{ function?: { arguments?: unknown } }> | undefined;
    const args = calls?.[0]?.function?.arguments;
    if (typeof args === 'string') return args;
    return typeof message?.content === 'string' ? message.content : '';
  } catch {
    return '';
  }
}

/** Every model id a draft may legitimately carry once a player can choose (a resumed review checks the stored draft's model). */
const KNOWN_DRAFT_MODELS: ReadonlySet<string> = new Set([
  ...SUPPORTED_TEXT_MODELS,
  ...Object.values(PLAYER_MODELS).map((item) => item.model),
]);

/**
 * A player's own key for ONE generation call: the same mechanism for every adapter. It exists only in the
 * arguments of that call: the generator never stores it, never logs it and puts it nowhere but the request header to the player's
 * own provider. The providers a player may bring a key for are the registry's; nothing here names one.
 */
export interface ByokCall {
  readonly provider: TextProviderId;
  readonly key: string;
}
const byokOk = (byok: ByokCall) =>
  typeof byok.key === 'string' && BYOK_KEY_SHAPE.test(byok.key) && byokProvider(byok.provider) !== undefined;

/** The answers that mean "this request was refused before it ran". Anything else (408, 409, 5xx, a reset) may have run: UNKNOWN. */
const MODEL_REFUSAL_STATUS: ReadonlySet<number> = new Set([400, 403, 404, 405, 413, 415, 422]);

export class DeepSeekTextGenerator implements TextGenerator {
  readonly providerCalls = 'external' as const;
  #apiKey: string;
  #keys: Readonly<Partial<Record<'xai' | 'gemini', string>>>;
  /** The owner's test keys (generation Worker secrets). Used only by a route entry that says keySource 'test'. */
  #testKeys: Readonly<Partial<Record<ByokProviderId, string>>>;
  #fetch: typeof fetch;
  #policy: TextGenerationPolicy;
  #callTimeoutMs: number | undefined;
  get policy() {
    return this.#policy;
  }
  get model() {
    return this.#policy.stages.draft.model;
  }
  get reviewModel() {
    return this.#policy.stages.review.model;
  }
  get timeoutMs() {
    return this.#policy.timeoutMs;
  }
  get maxTokens() {
    return this.#policy.stages.draft.max_tokens;
  }
  get reviewMaxTokens() {
    return this.#policy.stages.review.max_tokens;
  }
  get textProtocol() {
    return this.#policy.textProtocol;
  }
  get policyHash() {
    return generationPolicyHash(this.#policy);
  }
  /** The policy hash of a v8 reply (the resolved policy plus the pinned v8 prompts, protocol and sampling). */
  get writerPolicyHash() {
    return writerPolicyHash(JSON.stringify(this.#policy));
  }
  /** The policy hash of a 新+档案 reply (the v8 hash plus the pin of the profile words and rules). */
  get writerProfilePolicyHash() {
    return writerPolicyHash(JSON.stringify(this.#policy), true);
  }
  /** The policy hash of a 新+档案+梗 reply (the profile hash plus the pin of the meme words and selection rules). */
  get writerMemesPolicyHash() {
    return writerPolicyHash(JSON.stringify(this.#policy), true, true);
  }
  /** The hash a frozen request must carry: v7's policy hash, or the v8 one when the request froze the v8 writer. */
  policyHashFor(request: Pick<TextGenerationRequest, 'writer' | 'writerProfile' | 'writerMemes' | 'draftTemperature'>) {
    if (request.writer !== 'v8') return this.policyHash;
    return draftTemperatureHash(
      request.writerMemes === true
        ? this.writerMemesPolicyHash
        : request.writerProfile === true
          ? this.writerProfilePolicyHash
          : this.writerPolicyHash,
      request.draftTemperature,
    );
  }

  constructor(
    options: TextGenerationPolicyOptions & {
      apiKey: string;
      baseUrl?: string;
      fetch?: typeof fetch;
      /** xAI / Gemini keys. A missing key makes that model unavailable (answered as definitely-not-billed), never a crash. */
      keys?: { xai?: string | undefined; gemini?: string | undefined };
      /** The owner's test keys, for 多轮预演 only. A player's key is never here: it comes per call. */
      testKeys?: { anthropic?: string | undefined; openai?: string | undefined };
      /**
       * A limit for EACH provider call, well below the RPC limit and the stage lease. It is NOT part of the policy
       * (the policy, and so every policy hash, still carries timeoutMs 90 000 for the whole reply): a call that exceeds it is
       * interrupted and reported as TEXT_REQUEST_TIMEOUT, so generation always returns a structured result instead of hanging.
       */
      callTimeoutMs?: number;
    },
  ) {
    ensure(
      options.callTimeoutMs === undefined ||
        (Number.isSafeInteger(options.callTimeoutMs) && options.callTimeoutMs >= 1 && options.callTimeoutMs <= 120_000),
      'INVALID_TEXT_TIMEOUT',
    );
    this.#callTimeoutMs = options.callTimeoutMs;
    ensure(typeof options.apiKey === 'string' && options.apiKey.trim().length > 0, 'DEEPSEEK_KEY_MISSING');
    ensure(options.apiKey.length <= 512 && !/[\r\n]/.test(options.apiKey), 'INVALID_DEEPSEEK_KEY');
    let base: URL;
    try {
      base = new URL(options.baseUrl ?? 'https://api.deepseek.com');
    } catch {
      throw new DomainError('UNAPPROVED_DEEPSEEK_ENDPOINT');
    }
    ensure(
      base.origin === 'https://api.deepseek.com' &&
        !base.username &&
        !base.password &&
        !base.search &&
        !base.hash &&
        ['/', '/v1', '/v1/', '/beta', '/beta/'].includes(base.pathname),
      'UNAPPROVED_DEEPSEEK_ENDPOINT',
    );
    // Strict Chat Completions is available on the official beta path, not /v1.
    // Existing approved root/v1 configuration stays valid without forwarding credentials elsewhere.
    this.#apiKey = options.apiKey.trim();
    const optional = (key: string | undefined) => {
      const value = typeof key === 'string' ? key.trim() : '';
      return value.length > 0 && value.length <= 512 && !/[\r\n]/.test(value) ? value : undefined;
    };
    const keys: Partial<Record<'xai' | 'gemini', string>> = {};
    const xai = optional(options.keys?.xai),
      gemini = optional(options.keys?.gemini);
    if (xai) keys.xai = xai;
    if (gemini) keys.gemini = gemini;
    this.#keys = Object.freeze(keys);
    const testKeys: Partial<Record<ByokProviderId, string>> = {};
    const anthropicTest = usableByokKey(options.testKeys?.anthropic),
      openaiTest = usableByokKey(options.testKeys?.openai);
    if (anthropicTest) testKeys.anthropic = anthropicTest;
    if (openaiTest) testKeys.openai = openaiTest;
    this.#testKeys = Object.freeze(testKeys);
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#policy = createTextGenerationPolicy(options);
  }

  async generate(
    request: TextGenerationRequest,
    signal: AbortSignal,
    meter?: ProviderMeter,
  ): Promise<TextGenerationResult> {
    return this.run(request, signal, meter);
  }

  /**
   * ONE plain-text completion on the draft model (no tools, no thinking), for the clip-direction rewrite of an admin
   * take. The caller has reserved the budget; this only sends. Returns the text and the usage the provider reported.
   */
  async completePlain(
    input: { system: string; user: string; maxTokens: number; model?: string },
    signal: AbortSignal,
    authorize?: () => void | Promise<void>,
  ): Promise<{ text: string; inputTokens: number; outputTokens: number; model: string; receipt: unknown }> {
    ensure(!signal.aborted, 'TEXT_REQUEST_ABORTED');
    // A judge names its own house reviewer model; callers that do not name a model get the draft model.
    const model = input.model ?? this.model;
    const body = JSON.stringify({
      model,
      thinking: { type: 'disabled' },
      stream: false,
      temperature: 0.3,
      max_tokens: input.maxTokens,
      messages: [
        { role: 'system', content: input.system },
        { role: 'user', content: input.user },
      ],
    });
    // The send gate, exactly as the speech call has one: refused here means nothing was sent.
    await authorize?.();
    ensure(!signal.aborted, 'TEXT_REQUEST_ABORTED');
    let response: Response;
    try {
      response = await this.#fetch(this.#policy.endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
        headers: { Authorization: `Bearer ${this.#apiKey}`, 'Content-Type': 'application/json' },
        body,
      });
    } catch (error) {
      throw connectFailure(error) ?? error;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new DomainError(statusFailure('deepseek', response.status, ''));
    }
    const value = (await readBody(response)) as {
      choices?: { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      id?: unknown;
    };
    const text = value.choices?.[0]?.message?.content,
      input_ = value.usage?.prompt_tokens,
      output = value.usage?.completion_tokens;
    ensure(typeof text === 'string', 'INVALID_TEXT_RESPONSE');
    ensure(
      Number.isSafeInteger(input_) && Number.isSafeInteger(output) && Number(input_) >= 0 && Number(output) >= 0,
      'INVALID_TEXT_RESPONSE',
    );
    return {
      text,
      inputTokens: Number(input_),
      outputTokens: Number(output),
      model,
      receipt: { id: typeof value.id === 'string' ? value.id.slice(0, 128) : null },
    };
  }

  /** The caller must durably accept each validated tool payload before the next provider stage starts. */
  async generateAcceptedStages(
    request: TextGenerationRequest,
    signal: AbortSignal,
    accept: (stage: AcceptedV7StageOutput) => Promise<void>,
    meter?: ProviderMeter,
    route?: TextRoute,
    /** A player's own key for this call only (see ByokCall). If absent, use the owner's keys. */
    byok?: ByokCall,
  ): Promise<TextGenerationResult> {
    ensure(typeof accept === 'function', 'TEXT_STAGE_PROTOCOL_REQUIRED');
    return this.run(request, signal, meter, accept, undefined, route, byok);
  }

  /** A trusted business ledger must supply an already-confirmed draft with its frozen bindings. */
  async generateAcceptedReviewFromKnownDraft(
    request: TextGenerationRequest,
    signal: AbortSignal,
    known: { payload: unknown; metadata: TextGenerationStage; requestDigest: string; policyHash: string },
    accept: (stage: AcceptedV7StageOutput) => Promise<void>,
    meter?: ProviderMeter,
    route?: TextRoute,
    byok?: ByokCall,
  ): Promise<TextGenerationResult> {
    ensure(typeof accept === 'function', 'TEXT_STAGE_PROTOCOL_REQUIRED');
    return this.run(request, signal, meter, accept, known, route, byok);
  }

  /** A route is data from the business object; refuse anything that is not exactly a supported provider/model pair. */
  private checkRoute(route: TextRoute, byok?: ByokCall) {
    if (byok) {
      // A BYOK reply is ONE provider and ONE model, the player's, for the draft and for the check: no other provider, no other
      // model, no chain, no fallback. The model id is whatever the provider listed for the key; the provider decides if it runs.
      const draft = route.draft,
        review = route.review;
      ensure(
        Array.isArray(draft) &&
          Array.isArray(review) &&
          draft.length === 1 &&
          review.length === 1 &&
          draft[0]!.provider === byok.provider &&
          review[0]!.provider === byok.provider &&
          draft[0]!.keySource === undefined &&
          review[0]!.keySource === undefined &&
          BYOK_MODEL_ID.test(draft[0]!.model) &&
          review[0]!.model === draft[0]!.model,
        'TEXT_ROUTE_INVALID',
      );
      return;
    }
    for (const stage of ['draft', 'review'] as const) {
      const chain = route[stage];
      ensure(Array.isArray(chain) && chain.length > 0 && chain.length <= 3, 'TEXT_ROUTE_INVALID');
      ensure(new Set(chain.map((ref) => ref.provider)).size === chain.length, 'TEXT_ROUTE_INVALID');
      for (const ref of chain)
        ensure(
          isByokProvider(ref.provider)
            ? // Claude / GPT: only the owner's own test key (多轮预演), on a model id that key listed.
              ref.keySource === 'test' && BYOK_MODEL_ID.test(ref.model)
            : ref.provider === 'deepseek'
              ? stage === 'review'
                ? isReviewModelId(ref.model) || ref.model === this.#policy.stages.review.model
                : ref.model === this.#policy.stages[stage].model
              : ref.provider === 'xai'
                ? ref.model === PLAYER_MODELS.xai.model
                : ref.provider === 'gemini' && ref.model === PLAYER_MODELS.gemini.model,
          'TEXT_ROUTE_INVALID',
        );
    }
  }

  private async run(
    request: TextGenerationRequest,
    signal: AbortSignal,
    meter?: ProviderMeter,
    accept?: (stage: AcceptedV7StageOutput) => Promise<void>,
    knownDraft?: { payload: unknown; metadata: TextGenerationStage; requestDigest: string; policyHash: string },
    route?: TextRoute,
    byok?: ByokCall,
  ): Promise<TextGenerationResult> {
    ensure(!signal.aborted, 'TEXT_REQUEST_ABORTED');
    // No route = exactly the historical behaviour: DeepSeek writes and reviews, nothing is retried elsewhere.
    const chains: TextRoute = route ?? {
      draft: [{ provider: 'deepseek', model: this.model }],
      review: [{ provider: 'deepseek', model: this.reviewModel }],
    };
    ensure(!byok || (route !== undefined && byokOk(byok)), 'TEXT_ROUTE_INVALID');
    this.checkRoute(chains, byok);
    const used: Partial<Record<'draft' | 'review', ModelRef>> = {};
    // A caller changing its request while draft generation awaits cannot broaden the review's scope.
    const frozen = structuredClone(request);
    const requestDigest = createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
    // A request that froze the v8 writer is read with the v8 pins; every other request is v7, unchanged.
    const v8 = frozen.writer === 'v8';
    // A column's own draft temperature rides on the v8 plain draft only, inside the range of the provider that writes it.
    const { draftTemperature } = frozen;
    ensure(
      draftTemperature === undefined ||
        (v8 && chains.draft.every((ref) => rehearsalTemperatureAllowed(ref.provider, draftTemperature))),
      'INVALID_TEXT_REQUEST',
    );
    const policyHash = this.policyHashFor(frozen);
    if (knownDraft)
      ensure(
        knownDraft.requestDigest === requestDigest &&
          knownDraft.policyHash === policyHash &&
          knownDraft.metadata.stage === 'draft' &&
          knownDraft.metadata.status === 'succeeded' &&
          (route
            ? knownDraft.metadata.model !== undefined &&
              (byok
                ? BYOK_MODEL_ID.test(knownDraft.metadata.model)
                : KNOWN_DRAFT_MODELS.has(knownDraft.metadata.model) || BYOK_MODEL_ID.test(knownDraft.metadata.model))
            : knownDraft.metadata.model === this.model),
        'TEXT_STAGE_RESUME_INVALID',
      );
    const knownParsedDraft = knownDraft ? parseDraft(structuredClone(knownDraft.payload), frozen) : null;
    const messages = v8 ? writerDraftMessages(frozen, chains.draft[0]!.provider) : promptMessages(frozen);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    const started = performance.now();
    const stages: TextGenerationStage[] = [];
    let reservation: ProviderReservation | undefined;
    const metadata = (): Omit<TextGenerationResult, 'reply'> => {
      const usage =
        stages.length && stages.every((stage) => stage.usage !== null)
          ? stages.reduce(
              (sum, stage) => ({
                inputTokens: sum.inputTokens + stage.usage!.inputTokens,
                outputTokens: sum.outputTokens + stage.usage!.outputTokens,
                totalTokens: sum.totalTokens + stage.usage!.totalTokens,
              }),
              { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            )
          : null;
      return {
        provider: used.draft?.provider ?? 'deepseek',
        model: used.draft?.model ?? this.model,
        ...reportedModel(stages.find((stage) => stage.stage === 'draft')?.reportedModel),
        elapsedMs: Math.round(performance.now() - started),
        requestId: stages.at(-1)?.requestId ?? null,
        usage: usage && Object.values(usage).every(integer) ? usage : null,
        stages: [...stages],
      };
    };
    const errorCode = (error: unknown) =>
      error instanceof DomainError && error.code === 'COST_RECORDING_FAILED'
        ? error.code
        : signal.aborted
          ? 'TEXT_REQUEST_ABORTED'
          : timeout.aborted
            ? 'TEXT_REQUEST_TIMEOUT'
            : error instanceof DomainError
              ? error.code
              : 'TEXT_NETWORK_ERROR';
    const reservations: ProviderReservation[] = [];
    const specFor = (stage: 'draft' | 'review', ref: ModelRef) => ({
      provider: ref.provider,
      model: ref.model,
      stage,
      bounds: {
        unit: 'tokens' as const,
        inputTokens: DEEPSEEK_INPUT_RESERVATION,
        outputTokens: outputBound(
          ref.provider,
          stage === 'draft' ? (v8 ? WRITER_V8_MAX_TOKENS : this.maxTokens) : this.reviewMaxTokens,
        ),
      },
    });
    /** One provider call for one stage with one model. A failure that proves nothing was billed is reported to the observer first. */
    const attemptCall = async <T extends TextDraft>(
      stage: TextGenerationStage['stage'],
      ref: ModelRef,
      reservationFor: ProviderReservation | undefined,
      willRetry: (error: unknown) => boolean,
      stageMessages: ReturnType<typeof promptMessages>,
      outputTool: ReturnType<typeof draftTool> | null,
      parse: (value: unknown) => T,
    ): Promise<T> => {
      ensure(!combined.aborted, errorCode(null));
      // The v8 draft carries the addendum of the model that writes THIS call (a fallback model gets its own).
      const messages = wellFormedMessages(
        v8 && !outputTool ? writerDraftMessages(frozen, ref.provider) : stageMessages,
      );
      const stageStarted = performance.now();
      const model = ref.model;
      let value: unknown;
      let observer: ProviderCallObserver | undefined,
        recorded = false;
      // The limit of this one provider call (see callTimeoutMs). Starts when the call is about to be sent.
      let callTimeout: AbortSignal | undefined;
      const callFailed = (error: unknown) =>
        callTimeout?.aborted &&
        !signal.aborted &&
        !(error instanceof DomainError && error.code === 'COST_RECORDING_FAILED')
          ? 'TEXT_REQUEST_TIMEOUT'
          : errorCode(error);
      const callAborted = () => combined.aborted || callTimeout?.aborted === true;
      let parsed!: T;
      let handoff: AcceptedV7StageOutput | undefined;
      try {
        const user = createHash('sha256')
          .update(JSON.stringify([frozen.scope.worldId, frozen.scope.conversationId, frozen.scope.characterId]))
          .digest('hex');
        // Claude / GPT. The key is checked before anything else (no key = unavailable, nothing reserved or sent) and
        // goes into the request headers only; never into the body, the wire hash, an error or a stage row.
        const byokKey = isByokProvider(ref.provider)
          ? usableByokKey(
              ref.keySource === 'test'
                ? this.#testKeys[ref.provider]
                : byok?.provider === ref.provider
                  ? byok.key
                  : undefined,
            )
          : undefined;
        const byokWire = isByokProvider(ref.provider)
          ? buildByokRequest(ref.provider, byokKey, {
              model,
              messages: messages as unknown as { role: string; content: string }[],
              tool: outputTool,
              maxTokens: !outputTool ? WRITER_V8_MAX_TOKENS : stage === 'draft' ? this.maxTokens : this.reviewMaxTokens,
              user: scopeUser([frozen.scope.worldId, frozen.scope.conversationId, frozen.scope.characterId]),
            })
          : null;
        // The non-BYOK providers only (byokWire is null for them); narrowed here once for the three legacy branches below.
        const legacy = ref.provider as 'deepseek' | 'xai' | 'gemini';
        const body = byokWire
          ? byokWire.body
          : !outputTool
            ? // The v8 plain-text draft. No tool, thinking stays disabled, the pinned higher temperature (or the column's own).
              ref.provider === 'deepseek'
              ? (() => {
                  const { tool_choice: _choice, ...parameters } = this.#policy.stages.draft;
                  return JSON.stringify({
                    ...parameters,
                    model,
                    max_tokens: WRITER_V8_MAX_TOKENS,
                    temperature:
                      draftTemperature ??
                      (isGroupRequest(frozen) ? WRITER_V8_GROUP_TEMPERATURE : WRITER_V8_TEMPERATURE).deepseek,
                    messages,
                    user_id: user,
                  });
                })()
              : (() => {
                  if (!this.#keys[legacy as 'xai'] && byok?.provider !== ref.provider)
                    throw new DomainError('MODEL_UNAVAILABLE');
                  return chatPlainBody(legacy as 'xai', {
                    model,
                    messages,
                    maxTokens: WRITER_V8_MAX_TOKENS,
                    temperature: draftTemperature ?? WRITER_V8_TEMPERATURE[legacy],
                    user: scopeUser([frozen.scope.worldId, frozen.scope.conversationId, frozen.scope.characterId]),
                  });
                })()
            : ref.provider === 'deepseek'
              ? JSON.stringify({
                  ...textRequestParameters(this.#policy, stage, outputTool.function.name),
                  // The model of THIS call (the route's review model); the policy's own model for every other call.
                  model,
                  messages,
                  tools: [outputTool],
                  user_id: createHash('sha256')
                    .update(
                      JSON.stringify([frozen.scope.worldId, frozen.scope.conversationId, frozen.scope.characterId]),
                    )
                    .digest('hex'),
                })
              : (() => {
                  // No key = this model is unavailable. Checked before anything is reserved or sent.
                  if (!this.#keys[legacy as 'xai'] && byok?.provider !== ref.provider)
                    throw new DomainError('MODEL_UNAVAILABLE');
                  return chatBody(legacy as 'xai', {
                    model,
                    messages,
                    tool: outputTool,
                    maxTokens: stage === 'draft' ? this.maxTokens : this.reviewMaxTokens,
                    user: scopeUser([frozen.scope.worldId, frozen.scope.conversationId, frozen.scope.characterId]),
                  });
                })();
        const endpoint = byokWire
          ? byokWire.endpoint
          : ref.provider === 'deepseek'
            ? this.#policy.endpoint
            : TEXT_ENDPOINTS[ref.provider];
        const bytes = Buffer.byteLength(body, 'utf8');
        const cap = MAX_REQUEST_BYTES[ref.provider];
        if (cap !== undefined && bytes > cap) throw new DomainError('MODEL_REQUEST_TOO_LARGE');
        const wireRequestHash = providerRequestHash(endpoint, model, body);
        observer = await reservationFor?.start(stage, wireRequestHash, bytes);
        ensure(!combined.aborted, errorCode(null));
        callTimeout = this.#callTimeoutMs === undefined ? undefined : AbortSignal.timeout(this.#callTimeoutMs);
        const sendSignal = callTimeout ? AbortSignal.any([combined, callTimeout]) : combined;
        // On a BYOK call the key is the player's, for THEIR provider only; the owner's keys are never used for it.
        const key = byokWire
          ? ''
          : byok
            ? byok.key
            : ref.provider === 'deepseek'
              ? this.#apiKey
              : this.#keys[legacy as 'xai']!;
        let response: Response;
        try {
          response = await this.#fetch(endpoint, {
            method: 'POST',
            redirect: 'manual',
            signal: sendSignal,
            headers: byokWire
              ? byokWire.headers
              : { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body,
          });
        } catch (error) {
          throw connectFailure(error) ?? error;
        }
        if (!response.ok) {
          // The refusal's own words are read for two things only: the documented region answer, and the provider's error type.
          let text = '';
          try {
            text = (await response.text()).slice(0, 4096);
          } catch {
            /* classification and diagnosis only */
          }
          const failure = statusFailure(ref.provider, response.status, text);
          // On a player's own key the model is theirs to choose: a 4xx that is not about the key, the balance, the rate or the
          // region says the provider refused this model's request. That proves it did not run, so the reply fails once, charged
          // nothing, and the model is marked 不可用 (BYOK_MODEL_REJECTED) instead of being tried again.
          throw refusedAnswer(
            byok && MODEL_REFUSAL_STATUS.has(response.status) && /_(REQUEST_REJECTED|UNEXPECTED_STATUS)$/.test(failure)
              ? 'BYOK_MODEL_REJECTED'
              : failure,
            failureDetail(response.status, text),
          );
        }
        value = await readBody(response);
        if (isByokProvider(ref.provider)) value = normalizeByokResponse(ref.provider, value);
        ensure(!sendSignal.aborted, callFailed(null));
        const payload = outputTool
          ? parseDeepSeekToolResponse(value, outputTool.function.name, ref.provider)
          : parsePlainTextResponse(value);
        const captured = accept ? structuredClone(payload) : undefined;
        parsed = parse(payload);
        const meta = responseMetadata(value, model, Math.round(performance.now() - stageStarted), ref.provider);
        recorded = true;
        await finishProviderCall(observer, chatObservation(ref.provider, value, 'succeeded', null));
        const stageMetadata: TextGenerationStage = {
          stage,
          model,
          ...reportedModel(meta.reportedModel),
          status: 'succeeded',
          requestId: meta.requestId,
          usage: meta.usage,
          elapsedMs: meta.elapsedMs,
          presentation: inspectBubbles(parsed.bubbles, bubbleLimits(frozen.deliveryMode)[parsed.mode]),
        };
        stages.push(stageMetadata);
        used[stage] = ref;
        if (accept)
          handoff = {
            jobId: frozen.jobId,
            requestDigest,
            policyHash,
            wireRequestHash,
            stage,
            payload: captured,
            metadata: structuredClone(stageMetadata),
          };
      } catch (error) {
        const response = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        const split = chatUsage(ref.provider, value);
        // A definitely-not-billed failure that the next model will answer is not a stage of the reply.
        if (!willRetry(error))
          stages.push({
            stage,
            model,
            ...reportedModel(response.model),
            status: 'failed',
            errorCode: callFailed(error),
            elapsedMs: Math.round(performance.now() - stageStarted),
            requestId:
              typeof response.id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(response.id) ? response.id : null,
            usage:
              split.inputTokens !== null && split.outputTokens !== null
                ? {
                    inputTokens: split.inputTokens,
                    outputTokens: split.outputTokens,
                    totalTokens: split.inputTokens + split.outputTokens,
                    ...(split.cacheHitInputTokens === null ? {} : { cacheHitInputTokens: split.cacheHitInputTokens }),
                    ...(split.cacheMissInputTokens === null
                      ? {}
                      : { cacheMissInputTokens: split.cacheMissInputTokens }),
                  }
                : null,
            ...(error instanceof BubbleValidationError ? { presentation: error.presentation } : {}),
          });
        if (!recorded) {
          // Complete response, failed validation: offer the model's raw words to an observer that wants them (a
          // preview). Best effort and before finish(); it can neither change the observation nor throw.
          if (value !== undefined && typeof observer?.rejected === 'function') {
            try {
              observer.rejected({ raw: rawModelOutput(value), errorCode: callFailed(error) });
            } catch {
              /* diagnosis only */
            }
          }
          await finishProviderCall(
            observer,
            chatObservation(
              ref.provider,
              value,
              callAborted() ? 'interrupted' : 'failed',
              callFailed(error),
              failureDetailOf(error),
            ),
          );
        }
        throw error;
      }
      if (handoff && accept) {
        try {
          await accept(handoff);
        } catch {
          throw new DomainError('TEXT_STAGE_CONFIRMATION_FAILED');
        }
      }
      return parsed;
    };
    /** Walk the stage's model chain: only a definitely-not-billed failure moves on, and only to the next model. */
    const call = async <T extends TextDraft>(
      stage: TextGenerationStage['stage'],
      messages: ReturnType<typeof promptMessages>,
      outputTool: ReturnType<typeof draftTool> | null,
      parse: (value: unknown) => T,
    ): Promise<T> => {
      const chain = chains[stage];
      for (let index = 0; ; index++) {
        const ref = chain[index]!;
        const next = (error: unknown) =>
          route !== undefined &&
          index + 1 < chain.length &&
          error instanceof DomainError &&
          !combined.aborted &&
          isNotBilled(error.code);
        // A BYOK text call is the documented exception to "reserve before every provider call": the player's own key
        // pays, so nothing is held from the owner's budget (and an UNKNOWN one has nothing to keep or release). The owner's TEST
        // key (多轮预演, keySource 'test') still goes through the caller's meter: the rehearsal ledger records every call.
        const unmetered = !ledgered(ref, byok);
        let current = index === 0 && !unmetered ? reservation : undefined;
        if (index > 0 && meter && !unmetered) {
          current = await meter.reserve([specFor(stage, ref)]);
          reservations.push(current);
        }
        try {
          return await attemptCall(stage, ref, current, next, messages, outputTool, parse);
        } catch (error) {
          if (next(error)) continue;
          throw error;
        }
      }
    };
    try {
      try {
        const owed = [
          ...(!knownDraft && ledgered(chains.draft[0]!, byok) ? [specFor('draft', chains.draft[0]!)] : []),
          ...(ledgered(chains.review[0]!, byok) ? [specFor('review', chains.review[0]!)] : []),
        ];
        reservation = owed.length ? await meter?.reserve(owed) : undefined;
        if (reservation) reservations.push(reservation);
        if (knownDraft) stages.push(structuredClone(knownDraft.metadata));
        const draft =
          knownParsedDraft ??
          (await call('draft', messages, v8 ? null : draftTool(frozen.deliveryMode), (value) =>
            parseDraft(value, frozen),
          ));
        const reply = await call(
          'review',
          v8 ? writerGuardMessages(frozen, draft as WriterDraft) : reviewPromptMessages(frozen, draft),
          v8 ? writerGuardTool(frozen) : reviewTool(frozen),
          (value) => applyReview(value, draft, frozen, DROP_INVALID_METADATA),
        );
        return { ...metadata(), reply };
      } finally {
        for (const item of reservations) await closeProviderReservation(item);
      }
    } catch (error) {
      // No draft fallback or hidden third call; retain known first-stage usage if review fails.
      // A call that hit its own per-call limit reports that, not a generic network error.
      const last = stages.at(-1);
      const code =
        last?.status === 'failed' && last.errorCode === 'TEXT_REQUEST_TIMEOUT' && !signal.aborted
          ? 'TEXT_REQUEST_TIMEOUT'
          : errorCode(error);
      throw new TextGenerationFailure(code, metadata());
    }
  }
}

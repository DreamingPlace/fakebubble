import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import type { AcceptedV7StageOutput } from '../../../packages/contracts/index.ts';
import type { ProviderMeter, ProviderObservation } from '../../../packages/contracts/provider-calls.ts';
import type { WebStageRun, WebTextJob, WebTextRun } from '../../../packages/contracts/web-generation-rpc.ts';
import { BYOK_KEY_SHAPE } from '../../../packages/contracts/byok.ts';
import { DeepSeekTextGenerator, type ByokCall } from './deepseek.ts';
import { TextGenerationFailure } from './text-generation-error.ts';
import {
  WRITER_GROUP_SHA256,
  WRITER_NATURAL_GUARD_SHA256,
  WRITER_NATURAL_LAYOUT_SHA256,
  WRITER_V8_PROMPT_SHA256,
  groupChatHash,
  isGroupRequest,
  naturalGuardHash,
  naturalLayoutHash,
  writerPromptBytesHash,
} from './writer-v8.ts';
import { WRITER_PROFILE_SHA256, writerProfileHash } from './writer-profile.ts';
import { WRITER_MEMES_SHA256, writerMemesHash } from './writer-memes.ts';

/**
 * ONE reply's text call as plain data in, ONE record out. The body of the generation Worker's `runText`, in a
 * file that does not import the Workers runtime so the same code runs in Node tests. The Worker supplies the owner's keys, its
 * fetch and its session's abort signal; `begin` is the Worker's single-use session check (it runs first, inside the same
 * try, so a refusal is a structured failure exactly as before).
 *
 * A job with `byok` runs on the player's key: every stage uses that provider and that key, the owner's keys are not offered to
 * the generator at all, and the route must name only that provider (the generator refuses anything else).
 */
const safeCode = (error: unknown) => (error instanceof DomainError ? error.code : 'GENERATION_SERVICE_FAILED');
export interface WebTextJobContext {
  apiKey: string;
  keys: { xai?: string | undefined; gemini?: string | undefined };
  /** The owner's test keys for the Claude / GPT rehearsal columns (from the Worker's env only). */
  providers?: Pick<NonNullable<ConstructorParameters<typeof DeepSeekTextGenerator>[0]>, 'testKeys'>;
  fetcher: typeof fetch;
  signal: AbortSignal;
  begin?: () => void;
}
export async function runWebTextJob(context: WebTextJobContext, input: WebTextJob): Promise<WebTextRun> {
  const phases = ['draft', 'review'] as const;
  const starts = new Map<string, { hash: string; bytes: number }>();
  const observations = new Map<string, ProviderObservation>();
  const accepted = new Map<string, AcceptedV7StageOutput>();
  const rejected = new Map<string, { raw: string; errorCode: string }>();
  const stages = (): WebTextRun['stages'] => {
    const one = (phase: (typeof phases)[number]): WebStageRun => {
      const started = starts.get(phase);
      return started
        ? {
            state: 'started',
            wireRequestHash: started.hash,
            requestBytes: started.bytes,
            observation: observations.get(phase) ?? null,
            accepted: accepted.get(phase) ?? null,
            rejected: rejected.get(phase) ?? null,
          }
        : { state: 'not_sent' };
    };
    return { draft: one('draft'), review: one('review') };
  };
  try {
    context.begin?.();
    const job = structuredClone(input);
    ensure(
      job &&
        typeof job.reservationId === 'string' &&
        job.reservationId.length > 0 &&
        job.reservationId.length <= 256 &&
        Number.isSafeInteger(job.callTimeoutMs) &&
        job.callTimeoutMs >= 1 &&
        job.callTimeoutMs <= 60_000 &&
        job.stages?.review &&
        (job.known ? job.stages.draft === null : job.stages.draft !== null),
      'WEB_PROVIDER_WIRE_MISMATCH',
    );
    const byok: ByokCall | undefined = job.byok
      ? { provider: job.byok.provider as ByokCall['provider'], key: job.byok.key }
      : undefined;
    ensure(
      !byok || (typeof job.byok!.key === 'string' && BYOK_KEY_SHAPE.test(job.byok!.key) && job.route !== undefined),
      'WEB_PROVIDER_WIRE_MISMATCH',
    );
    const request = job.request;
    const text = new DeepSeekTextGenerator({
      // On a BYOK job the owner's keys are not given to the generator at all.
      apiKey: context.apiKey,
      fetch: context.fetcher,
      keys: byok ? {} : context.keys,
      // A player's key job never sees the owner's test keys.
      ...(context.providers && !byok ? { testKeys: context.providers.testKeys } : {}),
      callTimeoutMs: job.callTimeoutMs,
    });
    if (request.writer === 'v8') ensure(writerPromptBytesHash() === WRITER_V8_PROMPT_SHA256, 'WEB_WRITER_PIN_MISMATCH');
    if (request.writerProfile === true)
      ensure(writerProfileHash() === WRITER_PROFILE_SHA256, 'WEB_WRITER_PIN_MISMATCH');
    if (request.writerMemes === true) ensure(writerMemesHash() === WRITER_MEMES_SHA256, 'WEB_WRITER_PIN_MISMATCH');
    if (request.naturalWriter === true) {
      ensure(naturalGuardHash() === WRITER_NATURAL_GUARD_SHA256, 'WEB_WRITER_PIN_MISMATCH');
      ensure(naturalLayoutHash() === WRITER_NATURAL_LAYOUT_SHA256, 'WEB_WRITER_PIN_MISMATCH');
    }
    if (isGroupRequest(request)) ensure(groupChatHash() === WRITER_GROUP_SHA256, 'WEB_WRITER_PIN_MISMATCH');
    ensure(text.policyHashFor(request) === job.policyHash, 'WEB_PROVIDER_WIRE_MISMATCH');
    // The route is data from the business object, one model per stage. A longer chain is refused: the second model would
    // need a reservation this call does not have.
    if (job.route)
      ensure(
        phases.every((phase) => job.route![phase].length === 1) &&
          phases.every(
            (phase) =>
              job.stages[phase] === null ||
              (job.route![phase][0]!.provider === job.stages[phase]!.provider &&
                job.route![phase][0]!.model === job.stages[phase]!.model),
          ),
        'WEB_PROVIDER_STAGE_INVALID',
      );
    const meter: ProviderMeter = {
      reserve: (calls) => {
        for (const call of calls) {
          const limit = (call.stage === 'draft' || call.stage === 'review') && job.stages[call.stage];
          ensure(
            limit &&
              call.provider === limit.provider &&
              call.model === limit.model &&
              call.bounds.unit === 'tokens' &&
              call.bounds.outputTokens <= limit.outputTokens,
            'WEB_PROVIDER_STAGE_INVALID',
          );
        }
        return {
          start: (stage, hash, bytes) => {
            ensure(
              (stage === 'draft' || stage === 'review') &&
                !starts.has(stage) &&
                // The hold was sized from the request: a body larger than it is refused BEFORE anything is sent.
                Number.isSafeInteger(bytes) &&
                bytes! <= job.stages[stage]!.inputTokens &&
                typeof hash === 'string' &&
                /^[a-f0-9]{64}$/.test(hash) &&
                Number.isSafeInteger(bytes) &&
                bytes! > 0,
              'WEB_PROVIDER_STAGE_INVALID',
            );
            starts.set(stage, { hash, bytes: bytes! });
            return {
              finish: (value) => {
                observations.set(stage, value);
              },
              rejected: (output) => {
                if (typeof output?.raw === 'string' && typeof output.errorCode === 'string')
                  rejected.set(stage, { raw: output.raw, errorCode: output.errorCode });
              },
            };
          },
          close() {},
        };
      },
    };
    const collect = async (stage: AcceptedV7StageOutput) => {
      accepted.set(stage.stage, structuredClone(stage));
    };
    const value = job.known
      ? await text.generateAcceptedReviewFromKnownDraft(
          request,
          context.signal,
          job.known,
          collect,
          meter,
          job.route,
          byok,
        )
      : await text.generateAcceptedStages(request, context.signal, collect, meter, job.route, byok);
    return { stages: stages(), result: { ok: true, value } };
  } catch (error) {
    return {
      stages: stages(),
      result: {
        ok: false,
        code: safeCode(error),
        generation: error instanceof TextGenerationFailure ? error.generation : null,
      },
    };
  }
}

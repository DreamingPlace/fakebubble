import { WebIsolatedGenerationSession } from '../../../workers/web-cloudflare/generation.ts';
import type { TextGenerationRequest } from '../../../packages/contracts/index.ts';
import {
  auditReply,
  draftEnvelope,
  draftPresentation,
  draftWire,
  acceptedAuditEnvelope,
  toolEnvelope,
} from '../../text-fixtures.ts';
import { syntheticTone } from '../../../apps/server/platform/web-local-fake.ts';
import { rpcOnly, syntheticService, type SyntheticSpeechJob } from './worker-fixture.ts';

/**
 * test generation Worker: the REAL session code (workers/web-cloudflare/generation.ts) over a fake provider network with
 * latency, a slow tail, a call that never answers, and a provider concurrency limit (HTTP 429). It counts what it was asked.
 */
interface Model {
  scale: number;
  draft: [number, number];
  review: [number, number];
  voice: [number, number];
  slowEvery: number;
  slowMs: number;
  hangFirst: number;
  hangStage: string;
  providerLimit: number;
  /** Every Nth speech call is refused with HTTP 429. 0 = never. */
  speech429Every: number;
  /** A draft whose required message holds this text is refused as content (HTTP 400). '' = never. */
  refuseMarker: string;
  /** Replies hold one or two bubbles, decided by the message they answer. */
  mixedBubbles: boolean;
}
let model: Model = {
  scale: 0.01,
  draft: [2000, 5000],
  review: [2000, 5000],
  voice: [3000, 8000],
  slowEvery: 0,
  slowMs: 15000,
  hangFirst: 0,
  hangStage: 'draft',
  providerLimit: 0,
  speech429Every: 0,
  refuseMarker: '',
  mixedBubbles: false,
};
/** The same answer for the draft and the review of one reply, and for a retry of either. */
const bubblesOf = (request: TextGenerationRequest) =>
  [...(request.requiredMessageIds[0] ?? request.jobId)].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 2 ? 2 : 1;
function v7Envelope(request: TextGenerationRequest, stage: string) {
  if (!model.mixedBubbles) return stage === 'draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request);
  const draft = draftPresentation(request);
  if (bubblesOf(request) === 2) draft.bubbles.push({ text: '离线测试的第二条。', expression: 'neutral' });
  if (stage === 'draft') return toolEnvelope('submit_dialogue_draft', draftWire(request, draft));
  const { bubbleChecks: _checks, ...audit } = auditReply(request, draft);
  return toolEnvelope('submit_dialogue_audit', audit);
}
const calls: { stage: string; start: number; end: number; outcome: string }[] = [];
let inFlight = 0,
  maxInFlight = 0,
  opens = 0,
  roundTrips = 0,
  seq = 0;
const perStage: Record<string, number> = {};
// A small deterministic generator so a run is repeatable.
let seed = 54;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const between = ([a, b]: [number, number]) => a + rand() * (b - a);

const v8Usage = {
  prompt_tokens: 10,
  completion_tokens: 5,
  total_tokens: 15,
  prompt_cache_hit_tokens: 0,
  prompt_cache_miss_tokens: 10,
};
/** the v8 writer's two calls (as in web-writer-37a.integration.test.ts): a plain draft, then the guard's one tool call. */
function v8Envelope(body: any, tool: string | undefined, bubbles: number) {
  if (tool === undefined)
    return {
      id: 'offline-v8-draft',
      model: 'deepseek-v4-flash',
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content: ['[笑着]哈哈，行啊', '今天还不错'].slice(0, bubbles).join('\n') },
        },
      ],
      usage: v8Usage,
    };
  const properties = body.tools[0].function.parameters.properties;
  const answer = {
    fixes: [],
    mode: 'casual',
    endsSession: false,
    topics: [],
    factOps: [],
    ...(properties.sceneUpdate ? { sceneUpdate: null } : {}),
    ...(properties.relationshipEvents ? { relationshipEvents: [] } : {}),
  };
  return {
    id: 'offline-v8-guard',
    model: 'deepseek-v4-flash',
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call',
              type: 'function',
              function: { name: 'submit_reply_check', arguments: JSON.stringify(answer) },
            },
          ],
        },
      },
    ],
    usage: v8Usage,
  };
}

class SyntheticWebSession extends WebIsolatedGenerationSession {
  private readonly input: { request?: TextGenerationRequest };
  constructor() {
    const input: { request?: TextGenerationRequest } = {};
    super(
      { EXTERNAL_CALLS: 'true', DEEPSEEK_API_KEY: 'offline-only', FISH_API_KEY: 'offline-only' },
      async (url, init) => {
        if (init?.method === 'GET') {
          const auth = new Headers(init.headers).get('authorization');
          if (auth === 'Bearer sk-test-invalid-key') return new Response('{"error":"bad key"}', { status: 401 });
          return Response.json({
            object: 'list',
            data: [
              { id: 'deepseek-chat', display_name: 'DEEPSEEK-CHAT' },
              { id: 'deepseek-reasoner', display_name: 'DEEPSEEK-REASONER' },
              { id: 'deepseek-embedding-1', display_name: 'DEEPSEEK-EMBEDDING-1' },
            ],
          });
        }
        const speech = String(url).includes('fish.audio');
        const body = JSON.parse(String(init!.body));
        // a v8 (新) writer reply too: its draft is a plain call with no tool, its guard is submit_reply_check.
        const tool: string | undefined = speech ? undefined : body.tools?.[0]?.function.name;
        const stage = speech ? 'speech' : tool === undefined || tool === 'submit_dialogue_draft' ? 'draft' : 'review';
        const nth = (perStage[stage] = (perStage[stage] ?? 0) + 1);
        const entry = { stage, start: Date.now(), end: 0, outcome: 'open' };
        calls.push(entry);
        seq++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const done = (outcome: string) => {
          if (entry.outcome === 'open') {
            entry.end = Date.now();
            entry.outcome = outcome;
            inFlight--;
          }
        };
        try {
          if (
            (model.providerLimit > 0 && inFlight > model.providerLimit) ||
            (speech && model.speech429Every > 0 && nth % model.speech429Every === 0)
          ) {
            done('429');
            return new Response('{}', { status: 429 });
          }
          if (
            model.refuseMarker &&
            stage === 'draft' &&
            input.request!.messages.some(
              (m) => input.request!.requiredMessageIds.includes(m.id) && m.text.includes(model.refuseMarker),
            )
          ) {
            done('refused');
            return new Response('{"error":{"message":"Content Exists Risk"}}', { status: 400 });
          }
          const signal = init!.signal!;
          const wait = (ms: number) =>
            new Promise<void>((resolve, reject) => {
              const abort = () => reject(new DOMException('aborted', 'AbortError'));
              if (signal.aborted) return abort();
              signal.addEventListener('abort', abort, { once: true });
              if (ms === Infinity) return;
              setTimeout(() => {
                signal.removeEventListener('abort', abort);
                resolve();
              }, ms);
            });
          if (model.hangFirst > 0 && stage === model.hangStage && nth <= model.hangFirst) await wait(Infinity);
          const slow = model.slowEvery > 0 && seq % model.slowEvery === 0;
          const ms = slow
            ? model.slowMs
            : between(speech ? model.voice : stage === 'draft' ? model.draft : model.review);
          await wait(ms * model.scale);
          done('ok');
          if (speech)
            return new Response(Uint8Array.from(syntheticTone(250)), {
              headers: { 'content-type': 'audio/wav', 'x-request-id': 'offline-speech' },
            });
          if (tool === undefined || tool === 'submit_reply_check')
            return Response.json(v8Envelope(body, tool, model.mixedBubbles ? bubblesOf(input.request!) : 2));
          return Response.json({ ...v7Envelope(input.request!, stage), id: 'offline-' + stage });
        } catch (error) {
          done('aborted');
          throw error;
        }
      },
    );
    this.input = input;
  }
  override async text(...args: Parameters<WebIsolatedGenerationSession['text']>) {
    this.input.request = structuredClone(args[0]);
    return super.text(...args);
  }
  override async runText(job: Parameters<WebIsolatedGenerationSession['runText']>[0]) {
    this.input.request = structuredClone(job.request);
    roundTrips++;
    return super.runText(job);
  }
}
export class SyntheticWebGenerationService extends syntheticService(() => new SyntheticWebSession()) {
  override open() {
    opens++;
    return super.open();
  }
  override runSpeech(job: SyntheticSpeechJob) {
    roundTrips++;
    return super.runSpeech(job);
  }
  listByok(job: Parameters<WebIsolatedGenerationSession['listByok']>[0]) {
    return new SyntheticWebSession().listByok(job);
  }
  configure(value: string) {
    model = { ...model, ...(JSON.parse(value) as Partial<Model>) };
    calls.length = 0;
    inFlight = maxInFlight = opens = seq = roundTrips = 0;
    for (const key of Object.keys(perStage)) delete perStage[key];
  }
  stats() {
    return [JSON.stringify({ calls: [...calls], maxInFlight, opens, roundTrips })];
  }
}
export default rpcOnly;

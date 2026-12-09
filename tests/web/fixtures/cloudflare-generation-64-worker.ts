import { WorkerEntrypoint } from 'cloudflare:workers';
import { WebIsolatedGenerationSession } from '../../../workers/web-cloudflare/generation.ts';
import type { TextGenerationRequest, AcceptedV7StageOutput } from '../../../packages/contracts/index.ts';
import type { TextRoute } from '../../../packages/contracts/text-route.ts';
import type { WebKnownDraft } from '../../../packages/contracts/web-generation-rpc.ts';
import type { ProviderMeter } from '../../../packages/contracts/provider-calls.ts';
import { acceptedAuditEnvelope, draftEnvelope, draftWire, toolEnvelope } from '../../text-fixtures.ts';

// The REAL generation session with the owner's Claude TEST key (the key reaches the fake transport in a header only),
// the route passed on, and a fake transport that answers like each provider. Every call is logged as provider:model:shape. Never deployed.
let calls: string[] = [];
/** The models the owner's Claude test key lists (the real service asks the provider; the fixture answers from here). */
const TEST_KEY_MODELS = [
  { id: 'claude-fast-x', name: 'Claude Fast X' },
  { id: 'claude-pick-y', name: 'Claude Pick Y' },
];
const usage = { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300 };
class Session extends WebIsolatedGenerationSession {
  private readonly input: { request?: TextGenerationRequest };
  constructor() {
    const input: { request?: TextGenerationRequest } = {};
    super(
      {
        EXTERNAL_CALLS: 'true',
        DEEPSEEK_API_KEY: 'offline-only',
        FISH_API_KEY: 'offline-only',
        XAI_API_KEY: 'offline-x',
        GEMINI_API_KEY: 'offline-g',
        ANTHROPIC_TEST_KEY: 'sk-ant-OWNER-TEST-KEY-1',
      },
      async (url, init) => {
        const body = JSON.parse(String(init!.body));
        if (String(url).includes('anthropic.com')) {
          // The key travels in x-api-key only; the fake answers like the Messages API and logs what it saw.
          const headers = init!.headers as Record<string, string>;
          calls.push(
            `anthropic:${body.model}:${body.tools ? body.tools[0].name : 'plain'}:${headers['x-api-key'] === 'sk-ant-OWNER-TEST-KEY-1' ? 'key-ok' : 'key-bad'}:${JSON.stringify(body).includes('OWNER-TEST') ? 'LEAK' : 'clean'}`,
          );
          const request = input.request!;
          const u = { input_tokens: 1000, output_tokens: 300 };
          if (!body.tools)
            return Response.json({
              id: 'a1',
              type: 'message',
              role: 'assistant',
              model: body.model,
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: '【读到】对方在聊天\n【目的】开心：轻松接话\n【回复】行啊\n晚点再说' }],
              usage: u,
            });
          const name = body.tools[0].name as string;
          const properties = body.tools[0].input_schema.properties;
          const answer =
            name === 'submit_reply_check'
              ? {
                  fixes: [],
                  mode: 'casual',
                  endsSession: false,
                  topics: [],
                  factOps: [],
                  ...(properties.sceneUpdate ? { sceneUpdate: null } : {}),
                  ...(properties.relationshipEvents ? { relationshipEvents: [] } : {}),
                }
              : draftWire(request);
          return Response.json({
            id: 'a2',
            type: 'message',
            role: 'assistant',
            model: body.model,
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 't', name, input: answer }],
            usage: u,
          });
        }
        const provider = String(url).includes('x.ai')
          ? 'xai'
          : String(url).includes('googleapis')
            ? 'gemini'
            : 'deepseek';
        const request = input.request!;
        const tool = body.tools ? (body.tools[0].function.name as string) : 'plain';
        calls.push(`${provider}:${body.model}:${tool}`);
        if (tool === 'plain') {
          const message = { role: 'assistant', content: '行啊\n晚点再说' };
          return Response.json({
            id: 'plain',
            model: body.model,
            choices: [{ finish_reason: 'stop', message }],
            usage,
          });
        }
        if (tool === 'submit_reply_check') {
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
          return Response.json({ ...toolEnvelope('submit_reply_check', answer), model: body.model, usage });
        }
        if (tool !== 'submit_dialogue_draft') return Response.json(acceptedAuditEnvelope(request));
        if (provider === 'deepseek') return Response.json(draftEnvelope(request));
        const base = toolEnvelope('submit_dialogue_draft', draftWire(request));
        return Response.json({
          ...base,
          model: body.model,
          choices: [{ ...base.choices[0]!, finish_reason: provider === 'xai' ? 'tool_calls' : 'stop' }],
          usage,
        });
      },
    );
    this.input = input;
  }
  override text(
    request: TextGenerationRequest,
    policyHash: string,
    known: WebKnownDraft | null,
    meter: ProviderMeter,
    accept: (stage: AcceptedV7StageOutput) => Promise<void>,
    route?: TextRoute,
  ) {
    this.input.request = structuredClone(request);
    return super.text(request, policyHash, known, meter, accept, route);
  }
  // Part 54: the reply path is one call with plain data; the same fake provider answers it.
  override runText(job: Parameters<WebIsolatedGenerationSession['runText']>[0]) {
    this.input.request = structuredClone(job.request);
    return super.runText(job);
  }
}
export class SyntheticWebGenerationService extends WorkerEntrypoint {
  /** Part 64: what the real service reports for the owner's test key. */
  modelKeys() {
    return { xai: true, gemini: true, rehearsalTest: { anthropic: TEST_KEY_MODELS } };
  }
  open() {
    return new Session();
  }
  /** Part 54: the single-call entries the business object uses for a reply, backed by the same synthetic session. */
  runText(job: Parameters<WebIsolatedGenerationSession['runText']>[0]) {
    return new Session().runText(job);
  }
  runSpeech(job: { wire: Parameters<WebIsolatedGenerationSession['speech']>[0]; callTimeoutMs: number }) {
    return new Session().speech(job.wire, async () => {}, job.callTimeoutMs);
  }
  stats() {
    return [...calls];
  }
}
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};

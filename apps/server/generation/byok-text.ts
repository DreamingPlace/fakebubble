import { DomainError } from '../../../packages/domain/errors.ts';
import { BYOK_PROVIDER_IDS } from '../../../packages/contracts/text-route.ts';
import type { ByokProviderId } from '../../../packages/contracts/text-route.ts';

/**
 * Part 64: Claude (Anthropic Messages API) and GPT (OpenAI Responses API, OpenAI's current recommended text API) as BYOK-only text
 * providers. Nothing here knows a key at rest: the key arrives with each call (Part 63's sealed store supplies it; the owner's
 * test key arrives from the generation Worker's env), goes into one header and nowhere else, and never into an error, a log, a
 * request hash or a stored row.
 *
 * Shape: the adapter builds the provider's own request, and `normalizeByokResponse` rewrites the answer into the Chat Completions
 * envelope the other providers already speak. Everything downstream (tool-call and plain-text parsing, usage split, observation,
 * error mapping, UNKNOWN handling) is therefore the existing code, unchanged.
 */
export const BYOK_ENDPOINTS: Readonly<Record<ByokProviderId, string>> = Object.freeze({
  anthropic: 'https://api.anthropic.com/v1/messages',
  openai: 'https://api.openai.com/v1/responses',
});
export const ANTHROPIC_VERSION = '2023-06-01';

/**
 * Reasoning tokens bill as output and count against the output limit. Claude runs with no extended thinking, so none; OpenAI's
 * reasoning models spend part of max_output_tokens on thinking, so the limit carries headroom (as xAI / Gemini do).
 */
export const BYOK_REASONING_HEADROOM: Readonly<Record<ByokProviderId, number>> = Object.freeze({
  anthropic: 0,
  openai: 12_288,
});

/** Worker vars (not secrets): the model ids. A new model version is a new value, never a code change. */
export const BYOK_MODEL_VARS: Readonly<
  Record<ByokProviderId, { readonly fast: string; readonly strong: string; readonly review: string }>
> = Object.freeze({
  anthropic: Object.freeze({
    fast: 'ANTHROPIC_MODEL_FAST',
    strong: 'ANTHROPIC_MODEL_STRONG',
    review: 'ANTHROPIC_MODEL_REVIEW',
  }),
  openai: Object.freeze({ fast: 'OPENAI_MODEL_FAST', strong: 'OPENAI_MODEL_STRONG', review: 'OPENAI_MODEL_REVIEW' }),
});
/** Worker SECRETS, set by the owner himself on the generation Worker (like FISH_API_KEY). Only 多轮预演 reads them. */
export const BYOK_TEST_KEY_VARS: Readonly<Record<ByokProviderId, string>> = Object.freeze({
  anthropic: 'ANTHROPIC_TEST_KEY',
  openai: 'OPENAI_TEST_KEY',
});

export interface ByokModels {
  /** The everyday writing model. */
  readonly fast: string;
  /** The stronger writing model. */
  readonly strong: string;
  /** The model of the review check. */
  readonly review: string;
}
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const validModelId = (value: unknown): value is string =>
  typeof value === 'string' && MODEL_ID.test(value.trim());

/**
 * The configured models per provider. A provider is configured only when all three ids are present and well formed; anything
 * else (unset, empty, odd characters) leaves it out, so it is simply unavailable. Ids are data, never validated against a list.
 */
export function parseByokModels(
  env: Readonly<Record<string, unknown>>,
): Readonly<Partial<Record<ByokProviderId, ByokModels>>> {
  const out: Partial<Record<ByokProviderId, ByokModels>> = {};
  for (const provider of BYOK_PROVIDER_IDS) {
    const vars = BYOK_MODEL_VARS[provider];
    const fast = env[vars.fast],
      strong = env[vars.strong],
      review = env[vars.review];
    if (validModelId(fast) && validModelId(strong) && validModelId(review))
      out[provider] = Object.freeze({ fast: fast.trim(), strong: strong.trim(), review: review.trim() });
  }
  return Object.freeze(out);
}
export const byokModelIds = (models: ByokModels) => new Set([models.fast, models.strong, models.review]);

/** A key as the generator accepts it: printable ASCII, no whitespace, a sane length. Anything else is "no key" (never echoed). */
export function usableByokKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const key = value.trim();
  return key.length >= 8 && key.length <= 512 && /^[\x21-\x7e]+$/.test(key) ? key : undefined;
}

type Message = { role: string; content: string };
export interface ByokWireInput {
  model: string;
  messages: ReadonlyArray<Message>;
  /** The forced output tool (OpenAI-chat shaped, as every stage builds it), or null for the v8 plain-text draft. */
  tool: { function: { name: string; description: string; parameters: unknown } } | null;
  /** Visible reply limit; the provider's reasoning headroom is added here. */
  maxTokens: number;
  /** Stable hash of the conversation scope, never the scope itself. */
  user: string;
}
export interface ByokWire {
  endpoint: string;
  /** The key is only ever in `headers`. The body (and so the wire hash) never holds it. */
  headers: Record<string, string>;
  body: string;
}

const split = (messages: ReadonlyArray<Message>) => {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const turns: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const last = turns.at(-1);
    if (last && last.role === role) last.content += `\n\n${m.content}`;
    else turns.push({ role, content: m.content });
  }
  return { system, turns };
};

export const byokOutputBound = (provider: ByokProviderId, visibleMaxTokens: number) =>
  visibleMaxTokens + BYOK_REASONING_HEADROOM[provider];

/** The request for one call. Throws MODEL_UNAVAILABLE (nothing sent) when the key is not usable. */
export function buildByokRequest(provider: ByokProviderId, key: unknown, input: ByokWireInput): ByokWire {
  const usable = usableByokKey(key);
  if (!usable) throw new DomainError('MODEL_UNAVAILABLE');
  const { system, turns } = split(input.messages);
  const limit = byokOutputBound(provider, input.maxTokens);
  if (provider === 'anthropic')
    return {
      endpoint: BYOK_ENDPOINTS.anthropic,
      headers: { 'x-api-key': usable, 'anthropic-version': ANTHROPIC_VERSION, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: input.model,
        max_tokens: limit,
        stream: false,
        ...(system ? { system } : {}),
        messages: turns,
        metadata: { user_id: input.user },
        ...(input.tool
          ? {
              tools: [
                {
                  name: input.tool.function.name,
                  description: input.tool.function.description,
                  input_schema: input.tool.function.parameters,
                },
              ],
              tool_choice: { type: 'tool', name: input.tool.function.name },
            }
          : {}),
      }),
    };
  return {
    endpoint: BYOK_ENDPOINTS.openai,
    headers: { Authorization: `Bearer ${usable}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: input.model,
      ...(system ? { instructions: system } : {}),
      input: turns,
      max_output_tokens: limit,
      store: false,
      stream: false,
      ...(input.tool
        ? {
            tools: [
              {
                type: 'function',
                name: input.tool.function.name,
                description: input.tool.function.description,
                parameters: input.tool.function.parameters,
                strict: false,
              },
            ],
            tool_choice: { type: 'function', name: input.tool.function.name },
          }
        : {}),
    }),
  };
}

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {};
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const n = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

function chatEnvelope(
  id: unknown,
  model: unknown,
  finish: string,
  text: string,
  refusal: boolean,
  calls: { name: string; args: string }[],
  usage: { input: number | null; output: number | null; cached: number | null },
) {
  return {
    id,
    model,
    choices: [
      {
        index: 0,
        finish_reason: finish,
        message: {
          role: 'assistant',
          content: text.length ? text : null,
          ...(refusal ? { refusal: 'refused' } : {}),
          ...(calls.length
            ? { tool_calls: calls.map((c) => ({ type: 'function', function: { name: c.name, arguments: c.args } })) }
            : {}),
        },
      },
    ],
    ...(usage.input !== null && usage.output !== null
      ? {
          usage: {
            prompt_tokens: usage.input,
            completion_tokens: usage.output,
            total_tokens: usage.input + usage.output,
            ...(usage.cached !== null ? { prompt_tokens_details: { cached_tokens: usage.cached } } : {}),
          },
        }
      : {}),
  };
}

/**
 * The provider's answer in the Chat Completions envelope. An answer that does not look like the provider's own comes out with no
 * usable choice, so the existing parsers reject it (INVALID_TEXT_RESPONSE); usage that does not add up is dropped, as for every
 * provider (the call then stays UNKNOWN on the ledger side).
 */
export function normalizeByokResponse(provider: ByokProviderId, value: unknown): unknown {
  const v = obj(value);
  if (provider === 'anthropic') {
    if (v.type !== 'message') return {};
    const blocks = arr(v.content).map(obj);
    const text = blocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('');
    const calls = blocks
      .filter((b) => b.type === 'tool_use' && typeof b.name === 'string')
      .map((b) => ({ name: b.name as string, args: JSON.stringify(b.input ?? {}) }));
    const u = obj(v.usage);
    const read = n(u.cache_read_input_tokens) ?? 0,
      created = n(u.cache_creation_input_tokens) ?? 0,
      input = n(u.input_tokens),
      output = n(u.output_tokens);
    const finish =
      v.stop_reason === 'tool_use'
        ? 'tool_calls'
        : v.stop_reason === 'end_turn' || v.stop_reason === 'stop_sequence'
          ? 'stop'
          : v.stop_reason === 'max_tokens'
            ? 'length'
            : 'content_filter';
    return chatEnvelope(v.id, v.model, finish, text, v.stop_reason === 'refusal', calls, {
      input: input === null ? null : input + read + created,
      output,
      cached: input === null ? null : read,
    });
  }
  if (v.object !== 'response' && !Array.isArray(v.output)) return {};
  const items = arr(v.output).map(obj);
  const parts = items.filter((i) => i.type === 'message').flatMap((i) => arr(i.content).map(obj));
  const text = parts
    .filter((p) => p.type === 'output_text' && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');
  const calls = items
    .filter((i) => i.type === 'function_call' && typeof i.name === 'string' && typeof i.arguments === 'string')
    .map((i) => ({ name: i.name as string, args: i.arguments as string }));
  const u = obj(v.usage);
  const finish =
    v.status === 'completed'
      ? calls.length
        ? 'tool_calls'
        : 'stop'
      : v.status === 'incomplete' && obj(v.incomplete_details).reason === 'max_output_tokens'
        ? 'length'
        : 'content_filter';
  return chatEnvelope(
    v.id,
    v.model,
    finish,
    text,
    parts.some((p) => p.type === 'refusal'),
    calls,
    {
      input: n(u.input_tokens),
      output: n(u.output_tokens),
      cached: n(obj(u.input_tokens_details).cached_tokens),
    },
  );
}

/**
 * What the generation Worker tells the business object about 多轮预演 (never a key): per provider, the model id a column writes with
 * (the fast model), present only when BOTH the owner's test key (a Worker secret) and the model vars are set. No secret, no column.
 */
export function rehearsalTestColumns(env: Readonly<Record<string, unknown>>): Partial<Record<ByokProviderId, string>> {
  const models = parseByokModels(env);
  const out: Partial<Record<ByokProviderId, string>> = {};
  for (const provider of BYOK_PROVIDER_IDS)
    if (usableByokKey(env[BYOK_TEST_KEY_VARS[provider]]) && models[provider]) out[provider] = models[provider]!.fast;
  return out;
}

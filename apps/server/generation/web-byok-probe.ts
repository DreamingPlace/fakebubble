import { BYOK_KEY_SHAPE, isChatModelId } from '../../../packages/contracts/byok.ts';
import { byokProvider } from '../../../packages/contracts/provider-registry.ts';
import type { TextProviderId } from '../../../packages/contracts/text-route.ts';
import { statusFailure } from './text-wire.ts';
import { buildByokRequest, byokModelIds } from './byok-text.ts';
import type { ByokModels } from './byok-text.ts';

/**
 * Part 63: the test call on save. Runs where the provider network is (the generation Worker, or the local fake network).
 * 1. GET the provider's model list with the player's key (free): a bad key stops here.
 * 2. ONE chat request on the provider's check model with max_tokens 1 (the smallest request): no balance stops here.
 * The key is used in the two Authorization headers and nowhere else; the result carries model names and a failure CODE only.
 */
const TIMEOUT_MS = 20_000;
export type ByokProbeWire = { ok: true; models: string[] } | { ok: false; code: string };

export async function probeByokKey(
  fetcher: typeof fetch,
  job: { provider: string; key: string; checkModel: string },
  signal?: AbortSignal,
  /** Part 64: this Worker's configured Claude / GPT model ids. An adapter provider is tested on them or not at all. */
  adapters: Readonly<Record<string, ByokModels | undefined>> = {},
): Promise<ByokProbeWire> {
  const entry = byokProvider(job.provider);
  if (!entry || typeof job.key !== 'string' || !BYOK_KEY_SHAPE.test(job.key))
    return { ok: false, code: 'BYOK_PROBE_INVALID' };
  const provider = entry.id as TextProviderId;
  const stop = AbortSignal.timeout(TIMEOUT_MS);
  const sig = signal ? AbortSignal.any([signal, stop]) : stop;
  const headers = { Authorization: `Bearer ${job.key}`, 'Content-Type': 'application/json' };
  const failed = async (response: Response) => {
    let text = '';
    try {
      text = (await response.text()).slice(0, 2048);
    } catch {
      /* classification hint only */
    }
    return { ok: false as const, code: statusFailure(provider, response.status, text) };
  };
  if (entry.wire === 'adapter') {
    // Part 64's providers: ONE smallest request through the adapter, on a configured id. Their models are the configured ids, so
    // there is no list to read from the key.
    const configured = adapters[entry.id];
    if (!configured || !byokModelIds(configured).has(job.checkModel)) return { ok: false, code: 'BYOK_PROBE_INVALID' };
    try {
      const wire = buildByokRequest(entry.id as 'anthropic' | 'openai', job.key, {
        model: job.checkModel,
        messages: [{ role: 'user', content: 'hi' }],
        tool: null,
        maxTokens: 1,
        user: 'byok-test',
      });
      const chat = await fetcher(wire.endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: sig,
        headers: wire.headers,
        body: wire.body,
      });
      if (!chat.ok) return await failed(chat);
      await chat.body?.cancel();
      return { ok: true, models: [] };
    } catch {
      return { ok: false, code: 'BYOK_PROBE_UNREACHABLE' };
    }
  }
  try {
    const list = await fetcher(entry.modelsUrl, { method: 'GET', redirect: 'manual', signal: sig, headers });
    if (!list.ok) return await failed(list);
    const body = (await list.json()) as { data?: unknown };
    const models: string[] = [];
    for (const item of Array.isArray(body?.data) ? body.data : []) {
      const raw = (item as { id?: unknown } | null)?.id;
      // Gemini's compatible endpoint names models "models/<id>"; the chat endpoint takes the bare id.
      const id = typeof raw === 'string' ? raw.replace(/^models\//, '') : '';
      if (isChatModelId(id) && !models.includes(id)) models.push(id);
    }
    const chat = await fetcher(entry.chatUrl, {
      method: 'POST',
      redirect: 'manual',
      signal: sig,
      headers,
      body: JSON.stringify({
        model: job.checkModel,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
        stream: false,
      }),
    });
    if (!chat.ok) return await failed(chat);
    await chat.body?.cancel();
    return { ok: true, models };
  } catch {
    // A timeout or a network failure says nothing about the key; the caller shows the plain "could not test" sentence.
    return { ok: false, code: 'BYOK_PROBE_UNREACHABLE' };
  }
}

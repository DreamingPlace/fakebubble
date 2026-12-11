import { BYOK_KEY_SHAPE } from '../../../packages/contracts/byok.ts';
import { byokProvider, chatModelsOf, type ByokModel } from '../../../packages/contracts/provider-registry.ts';
import type { TextProviderId } from '../../../packages/contracts/text-route.ts';
import { ANTHROPIC_VERSION } from './byok-text.ts';
import { statusFailure } from './text-wire.ts';

/**
 * Listing the models of a player's key. Runs where the provider network is (the generation Worker, or the local fake network).
 * ONE GET to the provider's own model-list endpoint with the player's key: it costs nothing, a bad key stops here, and the answer
 * is every model the key can use, from which the registry's per-provider rules keep the chat models. The key is used in that one
 * request header and nowhere else; the result carries model ids and names, or a failure CODE, never a message from the provider.
 */
const TIMEOUT_MS = 20_000;
export type ByokListWire = { ok: true; models: ByokModel[] } | { ok: false; code: string };

export async function listByokModels(
  fetcher: typeof fetch,
  job: { provider: string; key: string },
  signal?: AbortSignal,
): Promise<ByokListWire> {
  const entry = byokProvider(job.provider);
  if (!entry || typeof job.key !== 'string' || !BYOK_KEY_SHAPE.test(job.key))
    return { ok: false, code: 'BYOK_PROBE_INVALID' };
  const stop = AbortSignal.timeout(TIMEOUT_MS);
  const sig = signal ? AbortSignal.any([signal, stop]) : stop;
  const headers: Record<string, string> =
    entry.list.auth === 'bearer'
      ? { Authorization: `Bearer ${job.key}` }
      : entry.list.auth === 'x-goog-api-key'
        ? { 'x-goog-api-key': job.key }
        : { 'x-api-key': job.key, 'anthropic-version': ANTHROPIC_VERSION };
  try {
    const response = await fetcher(entry.list.url, { method: 'GET', redirect: 'manual', signal: sig, headers });
    if (!response.ok) {
      let text = '';
      try {
        text = (await response.text()).slice(0, 2048);
      } catch {
        /* classification hint only */
      }
      return { ok: false, code: statusFailure(entry.id as TextProviderId, response.status, text) };
    }
    return { ok: true, models: chatModelsOf(entry.id, await response.json()) };
  } catch {
    // A timeout or a network failure says nothing about the key; the caller shows the plain "could not test" sentence.
    return { ok: false, code: 'BYOK_PROBE_UNREACHABLE' };
  }
}

/**
 * The models each of the owner's test keys lists (the 多轮预演 columns for Claude / GPT are chosen from them). A provider with no
 * test key, or whose key lists nothing, is simply absent: no column.
 */
export async function listTestKeyModels(
  fetcher: typeof fetch,
  keys: Readonly<Partial<Record<'anthropic' | 'openai', string | undefined>>>,
): Promise<Partial<Record<'anthropic' | 'openai', ByokModel[]>>> {
  const out: Partial<Record<'anthropic' | 'openai', ByokModel[]>> = {};
  for (const provider of ['anthropic', 'openai'] as const) {
    const key = keys[provider];
    if (!key) continue;
    const listed = await listByokModels(fetcher, { provider, key });
    if (listed.ok && listed.models.length > 0) out[provider] = listed.models;
  }
  return out;
}

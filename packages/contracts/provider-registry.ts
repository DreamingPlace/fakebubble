import { BYOK_PROVIDER_IDS } from './text-route.ts';

/**
 * The text-provider registry. ONE table says which providers a player may bring a key for, how that key's models are listed and
 * which of them are chat models. The key screen and the model picker show whatever is marked `byok: true` here; nothing else in
 * the code names a provider for them.
 *
 * `wire` says how a reply is sent: `chat` is an OpenAI-compatible endpoint, `adapter` is a provider with its own request shape
 * (BYOK_PROVIDER_IDS). Models are never configured: they are whatever the provider lists for the player's key, filtered by the
 * rules below.
 *
 * Nothing here is a secret and nothing here reaches a prompt.
 */
export type ListAuth = 'bearer' | 'x-goog-api-key' | 'x-api-key';
export interface ProviderRegistryEntry {
  readonly id: string;
  /** Shown name. */
  readonly label: string;
  /** Two letters in the round chip. */
  readonly mark: string;
  /** True = a player may bring a key for it. */
  readonly byok: boolean;
  readonly wire: 'chat' | 'adapter';
  /** The provider's own model-list endpoint (GET) and how the key is sent to it. */
  readonly list: { readonly url: string; readonly auth: ListAuth; readonly shape: 'data' | 'gemini' };
  /** Which listed models are chat models: the id must match `include` (when set) and must not match `exclude`. */
  readonly filter: { readonly include?: RegExp; readonly exclude?: RegExp };
}

/**
 * Not chat: embeddings, image (including Gemini's "nano banana" names, which carry no "image"), video, music, speech (tts /
 * transcription / audio / voice), moderation, realtime / live, computer use, rerankers and guards.
 * Applied to every provider on top of its own rules.
 */
export const NOT_CHAT_COMMON =
  /embed|imagen|image|imagine|nano-?banana|dall-?e|veo|video|sora|genie|lyria|tts|speech|audio|voice|whisper|transcri|diariz|moderat|rerank|guard|aqa|computer-use|(^|[-_.:/])(live|realtime)($|[-_.:/])/i;

const entry = (e: Omit<ProviderRegistryEntry, 'byok' | 'wire'>): ProviderRegistryEntry =>
  Object.freeze({
    ...e,
    byok: true,
    wire: (BYOK_PROVIDER_IDS as readonly string[]).includes(e.id) ? 'adapter' : 'chat',
  });

export const PROVIDER_REGISTRY: Readonly<Record<string, ProviderRegistryEntry>> = Object.freeze({
  deepseek: entry({
    id: 'deepseek',
    label: 'DeepSeek',
    mark: 'DS',
    list: { url: 'https://api.deepseek.com/models', auth: 'bearer', shape: 'data' },
    filter: { include: /^deepseek-/i },
  }),
  gemini: entry({
    id: 'gemini',
    label: 'Gemini',
    mark: 'GE',
    // The native list says what each model can do: only models that support generateContent are chat models.
    list: {
      url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
      auth: 'x-goog-api-key',
      shape: 'gemini',
    },
    // Image and video models answer generateContent too, so the method list cannot tell them apart; gemini-omni-* is video and
    // gemini-decision-* answers with a score, not text.
    filter: { include: /^gemini-/i, exclude: /omni|decision/i },
  }),
  xai: entry({
    id: 'xai',
    label: 'Grok',
    mark: 'GK',
    list: { url: 'https://api.x.ai/v1/models', auth: 'bearer', shape: 'data' },
    filter: { include: /^grok-/i },
  }),
  anthropic: entry({
    id: 'anthropic',
    label: 'Claude',
    mark: 'CL',
    list: { url: 'https://api.anthropic.com/v1/models?limit=1000', auth: 'x-api-key', shape: 'data' },
    filter: { include: /^claude-/i },
  }),
  openai: entry({
    id: 'openai',
    label: 'GPT',
    mark: 'GP',
    list: { url: 'https://api.openai.com/v1/models', auth: 'bearer', shape: 'data' },
    // Chat families only (gpt-*, chatgpt-*, the o-series); completion-era, code-agent and search models are not.
    filter: {
      include: /^(gpt-|chatgpt-|o[0-9])/i,
      exclude: /instruct|davinci|babbage|codex|deep-research|search|oss/i,
    },
  }),
});

/** The providers a player may bring a key for, in registry order. */
export const byokProviders = (): readonly ProviderRegistryEntry[] =>
  Object.values(PROVIDER_REGISTRY).filter((e) => e.byok);
export const byokProvider = (id: unknown): ProviderRegistryEntry | undefined =>
  typeof id === 'string' && Object.hasOwn(PROVIDER_REGISTRY, id) && PROVIDER_REGISTRY[id]!.byok
    ? PROVIDER_REGISTRY[id]
    : undefined;

/** One model of a key's list: the id the provider sends on the wire, and the name to show (the id when the provider names none). */
export interface ByokModel {
  readonly id: string;
  readonly name: string;
}
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const BYOK_MODELS_MAX = 200;

/** Is this listed model a chat model of this provider: the provider's own rules, then the common ones. */
export function isChatModel(provider: string, id: string): boolean {
  const rules = byokProvider(provider)?.filter;
  return (
    !!rules &&
    MODEL_ID.test(id) &&
    (!rules.include || rules.include.test(id)) &&
    !(rules.exclude && rules.exclude.test(id)) &&
    !NOT_CHAT_COMMON.test(id)
  );
}

const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !/[\r\n<>]/.test(value) ? value : undefined;

/** The chat models in a provider's list answer, de-duplicated, in the provider's order. Anything unreadable gives an empty list. */
export function chatModelsOf(provider: string, body: unknown): ByokModel[] {
  const entry = byokProvider(provider);
  if (!entry || !body || typeof body !== 'object') return [];
  const raw = body as Record<string, unknown>;
  const items = Array.isArray(entry.list.shape === 'gemini' ? raw.models : raw.data)
    ? ((entry.list.shape === 'gemini' ? raw.models : raw.data) as unknown[])
    : [];
  const out: ByokModel[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    if (entry.list.shape === 'gemini') {
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
      if (!methods.includes('generateContent')) continue;
    }
    const id =
      typeof (entry.list.shape === 'gemini' ? m.name : m.id) === 'string'
        ? String(entry.list.shape === 'gemini' ? m.name : m.id).replace(/^models\//, '')
        : '';
    if (!isChatModel(provider, id) || out.some((o) => o.id === id)) continue;
    const name = text(entry.list.shape === 'gemini' ? m.displayName : m.display_name, 80) ?? id;
    out.push({ id, name });
    if (out.length >= BYOK_MODELS_MAX) break;
  }
  return out;
}

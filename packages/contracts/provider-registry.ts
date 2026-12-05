import { BYOK_PROVIDER_IDS } from './text-route.ts';

/**
 * The text-provider registry (Part 63). ONE table says which providers exist for BYOK ("bring your own key"), how to reach
 * them and what to call them. The key screen and the model picker list whatever is marked `byok: true` here; nothing else in
 * the code names a provider for them.
 *
 * Two wires:
 * - `chat`: an OpenAI-compatible endpoint. The key's models come from its model list; the check model is named here (or by
 *   BYOK_CHECK_MODELS).
 * - `adapter`: Part 64's Claude and GPT adapters (BYOK_PROVIDER_IDS). Their models are the ids the generation Worker is
 *   configured with (three vars each), never a list read from the key; a provider with no configured ids is not offered.
 *
 * Nothing here is a secret and nothing here reaches a prompt.
 */
interface ProviderBase {
  readonly id: string;
  /** Shown name. */
  readonly label: string;
  /** Two letters in the round chip. */
  readonly mark: string;
  /** True = a player may bring a key for it. */
  readonly byok: boolean;
}
export interface ChatProviderEntry extends ProviderBase {
  readonly wire: 'chat';
  /** OpenAI-compatible model list (GET, Bearer). The key's models are read from here when it is saved and on 刷新. */
  readonly modelsUrl: string;
  /** The chat endpoint the smallest test request goes to (OpenAI-compatible). */
  readonly chatUrl: string;
  /**
   * The model that runs the test request and, for a BYOK reply, the review ("check") stage. Overridable per deployment with
   * BYOK_CHECK_MODELS ("provider=model,provider=model"); the default is the cheapest chat model the provider documents.
   */
  readonly checkModel: string;
}
export interface AdapterProviderEntry extends ProviderBase {
  readonly wire: 'adapter';
}
export type ProviderRegistryEntry = ChatProviderEntry | AdapterProviderEntry;

/** The configured model ids of an adapter provider (Worker vars): everyday, stronger, and the review check. */
export interface ConfiguredModels {
  readonly fast: string;
  readonly strong: string;
  readonly review: string;
}
/** Configured ids of the adapter providers that have them (all three set). */
export type AdapterModels = Readonly<Record<string, ConfiguredModels>>;

const ADAPTER_NAMES: Readonly<Record<string, { label: string; mark: string }>> = Object.freeze({
  anthropic: { label: 'Claude', mark: 'CL' },
  openai: { label: 'GPT', mark: 'GP' },
});
const chat = (entry: Omit<ChatProviderEntry, 'wire' | 'byok'>): ChatProviderEntry =>
  Object.freeze({ ...entry, wire: 'chat', byok: true });

export const PROVIDER_REGISTRY: Readonly<Record<string, ProviderRegistryEntry>> = Object.freeze({
  deepseek: chat({
    id: 'deepseek',
    label: 'DeepSeek',
    mark: 'DS',
    modelsUrl: 'https://api.deepseek.com/models',
    chatUrl: 'https://api.deepseek.com/chat/completions',
    checkModel: 'deepseek-v4-pro',
  }),
  gemini: chat({
    id: 'gemini',
    label: 'Gemini',
    mark: 'GE',
    modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    chatUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    checkModel: 'gemini-3.8-flash',
  }),
  xai: chat({
    id: 'xai',
    label: 'Grok',
    mark: 'GK',
    modelsUrl: 'https://api.x.ai/v1/models',
    chatUrl: 'https://api.x.ai/v1/chat/completions',
    checkModel: 'grok-4.7',
  }),
  // Part 64's providers: the ids come from its own list, so a third adapter is one more entry there, not a change here.
  ...Object.fromEntries(
    BYOK_PROVIDER_IDS.map((id) => [
      id,
      Object.freeze({
        id,
        ...(ADAPTER_NAMES[id] ?? { label: id, mark: id.slice(0, 2).toUpperCase() }),
        wire: 'adapter',
        byok: true,
      }),
    ]),
  ),
});

/** The providers a player may bring a key for, in registry order. */
export const byokProviders = (): readonly ProviderRegistryEntry[] =>
  Object.values(PROVIDER_REGISTRY).filter((entry) => entry.byok);
export const byokProvider = (id: unknown): ProviderRegistryEntry | undefined =>
  typeof id === 'string' && Object.hasOwn(PROVIDER_REGISTRY, id) && PROVIDER_REGISTRY[id]!.byok
    ? PROVIDER_REGISTRY[id]
    : undefined;

/** BYOK_CHECK_MODELS: "provider=model,provider=model". Unknown and adapter providers and malformed entries are ignored. */
export function parseCheckModels(value: unknown): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (typeof value !== 'string') return out;
  for (const item of value.split(',')) {
    const [provider, model, ...rest] = item.split('=').map((part) => part.trim());
    if (
      rest.length === 0 &&
      provider &&
      model &&
      byokProvider(provider)?.wire === 'chat' &&
      /^[A-Za-z0-9._:/-]{1,128}$/.test(model)
    )
      out[provider] = model;
  }
  return out;
}
/**
 * The check model of a provider: an adapter provider's is its configured review id (none configured = none); a chat provider's
 * is the BYOK_CHECK_MODELS override, else the registry's.
 */
export function checkModelFor(
  provider: string,
  overrides: Readonly<Record<string, string>> = {},
  adapters: AdapterModels = {},
): string | undefined {
  const entry = byokProvider(provider);
  if (!entry) return undefined;
  return entry.wire === 'adapter' ? adapters[provider]?.review : (overrides[provider] ?? entry.checkModel);
}

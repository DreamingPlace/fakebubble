/**
 * The text-provider registry (Part 63). ONE table says which providers exist for BYOK ("bring your own key"), how to reach
 * them and what to call them. The key screen and the model picker list whatever is marked `byok: true` here; nothing else in
 * the code names a provider for them. Part 64 adds Claude and GPT by adding two entries (merge: keep both sides).
 *
 * Nothing here is a secret and nothing here reaches a prompt.
 */
export interface ProviderRegistryEntry {
  readonly id: string;
  /** Shown name. */
  readonly label: string;
  /** Two letters in the round chip. */
  readonly mark: string;
  /** True = a player may bring a key for it. */
  readonly byok: boolean;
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

export const PROVIDER_REGISTRY: Readonly<Record<string, ProviderRegistryEntry>> = Object.freeze({
  deepseek: Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek',
    mark: 'DS',
    byok: true,
    modelsUrl: 'https://api.deepseek.com/models',
    chatUrl: 'https://api.deepseek.com/chat/completions',
    checkModel: 'deepseek-v4-pro',
  }),
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Gemini',
    mark: 'GE',
    byok: true,
    modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    chatUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    checkModel: 'gemini-3.8-flash',
  }),
  xai: Object.freeze({
    id: 'xai',
    label: 'Grok',
    mark: 'GK',
    byok: true,
    modelsUrl: 'https://api.x.ai/v1/models',
    chatUrl: 'https://api.x.ai/v1/chat/completions',
    checkModel: 'grok-4.7',
  }),
});

/** The providers a player may bring a key for, in registry order. */
export const byokProviders = (): readonly ProviderRegistryEntry[] =>
  Object.values(PROVIDER_REGISTRY).filter((entry) => entry.byok);
export const byokProvider = (id: unknown): ProviderRegistryEntry | undefined =>
  typeof id === 'string' && Object.hasOwn(PROVIDER_REGISTRY, id) && PROVIDER_REGISTRY[id]!.byok
    ? PROVIDER_REGISTRY[id]
    : undefined;

/** BYOK_CHECK_MODELS: "provider=model,provider=model". Unknown providers and malformed entries are ignored. */
export function parseCheckModels(value: unknown): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  if (typeof value !== 'string') return out;
  for (const item of value.split(',')) {
    const [provider, model, ...rest] = item.split('=').map((part) => part.trim());
    if (rest.length === 0 && provider && model && byokProvider(provider) && /^[A-Za-z0-9._:/-]{1,128}$/.test(model))
      out[provider] = model;
  }
  return out;
}
export const checkModelFor = (provider: string, overrides: Readonly<Record<string, string>> = {}) =>
  overrides[provider] ?? byokProvider(provider)?.checkModel;

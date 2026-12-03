/**
 * BYOK (Part 63): a signed-up player brings their own API key. What the server and the player page agree on.
 *
 * A key is NEVER part of anything here that leaves the business object: a view carries the provider, the last four characters,
 * the state and the model names only.
 */
export const BYOK_DEFAULT_VOICE_DAILY_CAP = 30;
export const BYOK_MAX_KEYS_PER_PLAYER = 8;
export const BYOK_MODELS_MAX = 200;
/** A model id as a provider writes it. The player can only pick one the provider listed for THEIR key. */
export const BYOK_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
/** A key as it is typed: one printable-ASCII token, no spaces. */
export const BYOK_KEY_SHAPE = /^[\x21-\x7e]{8,256}$/;

/** Why a key is 不可用. `invalid` / `balance` / `rate` / `region` come from the provider; `unreachable` is a failed re-check. */
export const BYOK_REASONS = ['invalid', 'balance', 'rate', 'region', 'unreachable'] as const;
export type ByokReason = (typeof BYOK_REASONS)[number];
export const isByokReason = (value: unknown): value is ByokReason =>
  typeof value === 'string' && (BYOK_REASONS as readonly string[]).includes(value);

/**
 * The reason a generation / probe code means, or null when it says nothing about the KEY (a timeout, a 5xx, ...): such a failure
 * never marks a key 不可用. Codes are `<PROVIDER>_AUTH_FAILED` and friends (text-wire.ts statusFailure).
 */
export function reasonOfCode(code: string | null | undefined): ByokReason | null {
  if (typeof code !== 'string') return null;
  if (/_AUTH_FAILED$/.test(code)) return 'invalid';
  if (/_BALANCE_REQUIRED$/.test(code)) return 'balance';
  if (/_RATE_LIMITED$/.test(code)) return 'rate';
  if (/_REGION_UNSUPPORTED$/.test(code)) return 'region';
  return null;
}

export interface ByokKeyView {
  /** Opaque, random; only ever used to address this player's own key. */
  id: string;
  provider: string;
  label: string;
  mark: string;
  /** The last four characters, nothing else. */
  last4: string;
  status: 'ok' | 'bad';
  reason: ByokReason | null;
  models: string[];
  /** The model this key's group has chosen (the current brain when `current` names this key). */
  selected: string | null;
}
export interface ByokState {
  /** The providers a key can be brought for (from the registry). */
  providers: { id: string; label: string; mark: string }[];
  keys: ByokKeyView[];
  /** The key and model the player's replies are written with, or null for the normal models. */
  current: { keyId: string; model: string } | null;
}

/** The answer of a save. `failed` carries the reason the test call gave; the key was NOT saved. */
export type ByokSaveResult =
  | { ok: true; key: ByokKeyView }
  | { ok: false; reason: ByokReason | 'unusable' | 'no_models' };

export function parseByokState(value: unknown): ByokState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.providers) || !Array.isArray(raw.keys)) return undefined;
  const providers: ByokState['providers'] = [];
  for (const item of raw.providers) {
    const p = item as Record<string, unknown> | null;
    if (!p || typeof p.id !== 'string' || typeof p.label !== 'string' || typeof p.mark !== 'string') return undefined;
    providers.push({ id: p.id, label: p.label, mark: p.mark });
  }
  const keys: ByokKeyView[] = [];
  for (const item of raw.keys) {
    const k = item as Record<string, unknown> | null;
    if (
      !k ||
      typeof k.id !== 'string' ||
      typeof k.provider !== 'string' ||
      typeof k.label !== 'string' ||
      typeof k.mark !== 'string' ||
      typeof k.last4 !== 'string' ||
      k.last4.length > 4 ||
      (k.status !== 'ok' && k.status !== 'bad') ||
      !Array.isArray(k.models) ||
      !k.models.every((m) => typeof m === 'string')
    )
      return undefined;
    keys.push({
      id: k.id,
      provider: k.provider,
      label: k.label,
      mark: k.mark,
      last4: k.last4,
      status: k.status,
      reason: isByokReason(k.reason) ? k.reason : null,
      models: k.models as string[],
      selected: typeof k.selected === 'string' ? k.selected : null,
    });
  }
  const cur = raw.current as Record<string, unknown> | null;
  const current =
    cur && typeof cur.keyId === 'string' && typeof cur.model === 'string'
      ? { keyId: cur.keyId, model: cur.model }
      : null;
  return { providers, keys, current };
}

/** The provider lists every model it has; only text-chat ones can write or check a reply. Names that are plainly something else are dropped. */
const NOT_CHAT =
  /embed|imagen|image|veo|tts|speech|audio|whisper|transcri|realtime|moderat|rerank|dall-?e|sora|video|vision-only|aqa/i;
export const isChatModelId = (id: string) => BYOK_MODEL_ID.test(id) && !NOT_CHAT.test(id);

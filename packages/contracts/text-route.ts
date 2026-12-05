/** Which provider/model writes (draft) and reviews a reply, best first. Routing data only: never part of a prompt. */
export type TextProviderId = 'deepseek' | 'xai' | 'gemini' | 'anthropic' | 'openai';
/**
 * Part 64: Claude and GPT are BYOK-only text providers. They are never in the owner-paid player model list (PLAYER_MODEL_IDS);
 * a call is made only with a key the caller supplies (a player's own key, or the owner's test key on the generation Worker).
 */
export const BYOK_PROVIDER_IDS = ['anthropic', 'openai'] as const;
export type ByokProviderId = (typeof BYOK_PROVIDER_IDS)[number];
export const isByokProvider = (value: unknown): value is ByokProviderId => value === 'anthropic' || value === 'openai';
export interface ModelRef {
  readonly provider: TextProviderId;
  readonly model: string;
  /** Part 64: `test` = the owner's test key held by the generation Worker (多轮预演 only). Absent = the key the caller supplies. */
  readonly keySource?: 'test';
}
/** Draft and review model chains for one reply. A later entry is used only after a definitely-not-billed failure. */
export interface TextRoute {
  readonly draft: readonly ModelRef[];
  readonly review: readonly ModelRef[];
}

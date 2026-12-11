/** Safe transport observations only. No prices, budgets, database handles or model input. */
export type ProviderStage = 'draft' | 'review' | 'speech' | 'source_summary';
export type ProviderBounds =
  | { unit: 'tokens'; inputTokens: number; outputTokens: number }
  | { unit: 'utf8_bytes'; bytes: number };
export type ProviderUsage =
  | {
      unit: 'tokens';
      inputTokens: number | null;
      cacheHitInputTokens: number | null;
      cacheMissInputTokens: number | null;
      outputTokens: number | null;
    }
  | { unit: 'utf8_bytes'; bytes: number | null };
export interface ProviderCallSpec {
  provider: string;
  model: string;
  stage: ProviderStage;
  bounds: ProviderBounds;
}
export interface ProviderObservation {
  outcome: 'succeeded' | 'failed' | 'interrupted';
  providerRequestId: string | null;
  reportedModel: string | null;
  usage: ProviderUsage;
  errorCode: string | null;
  /** A failed HTTP answer: its status, and the provider's own error type or code ([A-Za-z0-9_.-], at most 64; never message text). */
  httpStatus?: number;
  errorType?: string;
}
export interface ProviderCallObserver {
  finish(value: ProviderObservation): void | Promise<void>;
  /**
   * Optional, admin previews only: the raw model output of a response that came back complete but failed validation,
   * offered BEFORE finish() so a preview can keep it for diagnosis. It is never part of the observation or the receipt,
   * so billing and the wire are unchanged; an observer that does not implement it is simply not offered anything.
   */
  rejected?(output: { raw: string; errorCode: string }): void;
}
/** Generators supply the exact wire request digest. Optional only for legacy local ledger callers; cloud send gates must reject omission.
 * requestBytes is the exact UTF-8 size of the wire body; meters may use it to tighten token holds. */
export interface ProviderReservation {
  start(
    stage: ProviderStage,
    requestHash?: string,
    requestBytes?: number,
  ): ProviderCallObserver | Promise<ProviderCallObserver>;
  close(): void | Promise<void>;
}
export interface ProviderMeter {
  reserve(calls: ProviderCallSpec[]): ProviderReservation | Promise<ProviderReservation>;
}
export interface ProviderDeclaration {
  readonly providerCalls?: 'external' | 'fixture';
}

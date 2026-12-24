import type { SpeechDeliveryStyle } from './scenes.ts';
import type { Expression, SoundCue } from './index.ts';
import type { ProviderDeclaration, ProviderMeter } from './provider-calls.ts';

/**
 * `s3-pro` and `drama-3` are the exact `model` header values in the current Fish docs (docs/PROVIDERS.md). An unrecognised
 * value does NOT fail: Fish silently serves s2.1-pro. Never add an unverified spelling (e.g. `drama-3-preview`) here.
 */
export type FishModel = 's3-pro' | 's2.1-pro' | 's2-pro' | 'drama-3';
export const FISH_MODELS: readonly FishModel[] = Object.freeze(['s3-pro', 's2.1-pro', 's2-pro', 'drama-3']);
export const isFishModel = (value: unknown): value is FishModel => FISH_MODELS.some((model) => model === value);
/** The two models the owner's site-wide switch offers (模型与价格 → 语音模型); it is what every voice that is not pinned speaks with. */
export const SITE_VOICE_MODELS: readonly FishModel[] = Object.freeze(['s3-pro', 'drama-3']);
/** The site model while the owner has not chosen one. */
export const DEFAULT_SITE_VOICE_MODEL: FishModel = 's3-pro';
export const isSiteVoiceModel = (value: unknown): value is FishModel =>
  SITE_VOICE_MODELS.some((model) => model === value);
/**
 * A voice binding stores one of: `s2.1-pro` (unpinned: follows the site model, which is also what every binding made
 * before Drama 3 means), `drama-3`, `s3-pro`, `s2-pro`, or `pin:s2.1-pro` (the admin pinned this character to s2.1-pro).
 * Stored in the existing free-text model column, so no migration is needed.
 */
export const PINNED_S21_BINDING = 'pin:s2.1-pro';
export type VoiceModelBinding = FishModel | typeof PINNED_S21_BINDING;
export const isVoiceModelBinding = (value: unknown): value is VoiceModelBinding =>
  isFishModel(value) || value === PINNED_S21_BINDING;
export function resolveVoiceModel(binding: VoiceModelBinding, siteDefault: FishModel): FishModel {
  if (binding === PINNED_S21_BINDING) return 's2.1-pro';
  return binding === 's2.1-pro' ? siteDefault : binding;
}
export interface VoiceIdentity {
  profileId: string;
  version: number;
  referenceId: string;
}
export interface SpeechRequest {
  jobId: string;
  text: string;
  expression: Expression;
  speed: number;
  voice: VoiceIdentity;
  model?: FishModel;
  qualityGuard?: boolean;
  deliveryStyle?: SpeechDeliveryStyle;
  /** Rendered only for Drama 3; ignored for s2 models. */
  soundCue?: SoundCue;
  /**
   * `text` with Drama 3 direction markup placed inside the sentence ([direction] groups, <whisper> pairs). Only an
   * admin take made from feedback carries it; removing the markup must give back `text` exactly (checked by speechPayload).
   */
  markup?: string;
}
export interface PCMInfo {
  sampleRate: number;
  channels: number;
  frames: number;
  durationMs: number;
  dataOffset: number;
  dataLength: number;
}
/** What a refused WAV body looked like: lengths, offsets and each chunk's tag and declared size. Never audio or text. */
export interface WavShape {
  bytes: number;
  /** Null when the body has no RIFF/WAVE header. */
  riffSize: number | null;
  chunks: { tag: string; size: number }[];
  /** Where 'RIFF' stands again after the start of the body, as it does when several WAV pieces are joined; else null. */
  laterRiff: number | null;
}
export interface SpeechResult {
  jobId: string;
  voice: VoiceIdentity;
  provider: 'fish';
  model: FishModel;
  audio: Uint8Array;
  mime: 'audio/wav';
  durationMs: number;
  sampleRate: number;
  elapsedMs: number;
  requestId: string | null;
  inputCharacters: number;
  inputUTF8Bytes?: number;
  // Present only when finalizing a known streaming container; sample bytes are unchanged.
  originalAudio?: Uint8Array;
  containerNormalization?: 'stream_length_fields';
  // Fish's binary response does not prove a billed price or token total.
  billedAmount: null;
  // Request observation only: Fish does not acknowledge backend activation in binary responses.
  qualityGuardRequested?: boolean;
}
export interface SpeechGenerator extends ProviderDeclaration {
  generate(request: SpeechRequest, signal: AbortSignal, meter?: ProviderMeter): Promise<SpeechResult>;
}
export interface VoiceUploadApproval {
  provider: 'fish';
  referenceSHA256: string;
  uploadApproved: true;
}
export interface PrivateVoice {
  id: string;
  state: 'created' | 'training' | 'trained' | 'failed';
  visibility: 'private';
}
export interface FishAPICredit {
  credit: string;
  hasCredit: boolean;
}

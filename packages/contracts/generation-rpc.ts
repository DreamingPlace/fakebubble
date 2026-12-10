import type { TextGenerationResult } from './index.ts';
import type { SpeechResult } from './audio.ts';
export type GenerationResult<T, G> = { ok: true; value: T } | { ok: false; code: string; generation: G | null };
export type TextRPCResult = GenerationResult<TextGenerationResult, Omit<TextGenerationResult, 'reply'>>;
export type SpeechRPCResult = GenerationResult<
  SpeechResult,
  Pick<
    SpeechResult,
    'provider' | 'model' | 'elapsedMs' | 'requestId' | 'inputCharacters' | 'inputUTF8Bytes' | 'billedAmount'
  >
>;

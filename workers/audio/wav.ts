import { Buffer } from 'node:buffer';
import type { PCMInfo, WavShape } from '../../packages/contracts/audio.ts';
import { DomainError, ensure } from '../../packages/domain/errors.ts';

const PCM_GUID = Buffer.from('0100000000001000800000aa00389b71', 'hex');
/** Strict RIFF/WAVE PCM16 parser, including Apple's WAVE_FORMAT_EXTENSIBLE output. */
export function inspectPCM(bytes: Uint8Array, maximumMs = 600_000): PCMInfo {
  ensure(Number.isFinite(maximumMs) && maximumMs > 0, 'INVALID_AUDIO_LIMIT');
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  ensure(
    buffer.length >= 44 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE',
    'INVALID_WAV',
  );
  const declared = buffer.readUInt32LE(4);
  ensure(declared === buffer.length - 8 || declared === 0xffffffff, 'INCOMPLETE_WAV');
  let format: { channels: number; sampleRate: number; blockAlign: number } | undefined;
  let data: { dataOffset: number; dataLength: number } | undefined;
  for (let offset = 12; offset < buffer.length; ) {
    ensure(offset + 8 <= buffer.length, 'INCOMPLETE_WAV');
    const tag = buffer.toString('ascii', offset, offset + 4);
    const length = buffer.readUInt32LE(offset + 4);
    const payload = offset + 8;
    const size = tag === 'data' && length === 0xffffffff ? buffer.length - payload : length;
    ensure(payload + size <= buffer.length, 'INCOMPLETE_WAV');
    if (tag === 'fmt ') {
      ensure(!format && size >= 16, 'INVALID_WAV');
      const encoding = buffer.readUInt16LE(payload);
      const channels = buffer.readUInt16LE(payload + 2);
      const sampleRate = buffer.readUInt32LE(payload + 4);
      const byteRate = buffer.readUInt32LE(payload + 8);
      const blockAlign = buffer.readUInt16LE(payload + 12);
      const bits = buffer.readUInt16LE(payload + 14);
      const extensiblePCM =
        encoding === 0xfffe &&
        size >= 40 &&
        buffer.readUInt16LE(payload + 16) >= 22 &&
        buffer.readUInt16LE(payload + 16) + 18 <= size &&
        buffer.readUInt16LE(payload + 18) === 16 &&
        buffer.subarray(payload + 24, payload + 40).equals(PCM_GUID);
      ensure(
        (encoding === 1 || extensiblePCM) &&
          bits === 16 &&
          [1, 2].includes(channels) &&
          [8000, 16000, 22050, 24000, 32000, 44100, 48000, 96000].includes(sampleRate) &&
          blockAlign === channels * 2 &&
          byteRate === sampleRate * blockAlign,
        'UNSUPPORTED_WAV',
      );
      format = { channels, sampleRate, blockAlign };
    }
    if (tag === 'data') {
      ensure(!data && size > 0, 'INVALID_WAV');
      data = { dataOffset: payload, dataLength: size };
    }
    offset = payload + size + (size % 2);
    ensure(offset <= buffer.length, 'INCOMPLETE_WAV');
  }
  ensure(format && data && data.dataLength % format.blockAlign === 0, 'INVALID_WAV');
  const frames = data.dataLength / format.blockAlign;
  const durationMs = (frames / format.sampleRate) * 1000;
  ensure(durationMs > 0 && durationMs <= maximumMs, 'AUDIO_DURATION_LIMIT');
  return { ...data, channels: format.channels, sampleRate: format.sampleRate, frames, durationMs };
}

const isWave = (buffer: Buffer) =>
  buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WAVE';
/** The chunk headers in order, by their declared sizes, for as long as a whole header fits in the body. */
function* chunkHeaders(wave: Buffer) {
  for (let offset = 12; offset + 8 <= wave.length; ) {
    const size = wave.readUInt32LE(offset + 4);
    yield { tag: wave.toString('latin1', offset, offset + 4), size, payload: offset + 8 };
    offset += 8 + size + (size % 2);
  }
}

const SHAPE_CHUNKS_MAX = 8;
/** Chunks that may follow the audio. A wrong data size lands the walk in the samples, so no other tag is copied from there. */
const TRAILING_TAGS: ReadonlySet<string> = new Set(['LIST', 'fact', 'JUNK', 'bext', 'cue ', 'smpl', 'id3 ', 'ID3 ']);
export function wavShape(bytes: Uint8Array): WavShape {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: WavShape['chunks'] = [];
  const later = buffer.indexOf('RIFF', 1, 'latin1');
  const laterRiff = later < 0 ? null : later;
  if (!isWave(buffer)) return { bytes: buffer.length, riffSize: null, chunks, laterRiff };
  let audio = false;
  for (const { tag, size } of chunkHeaders(buffer)) {
    if (chunks.length === SHAPE_CHUNKS_MAX || !(audio ? TRAILING_TAGS.has(tag) : /^[ -~]{4}$/.test(tag))) break;
    chunks.push({ tag, size });
    audio ||= tag === 'data';
  }
  return { bytes: buffer.length, riffSize: buffer.readUInt32LE(4), chunks, laterRiff };
}
/** A complete body that is not usable audio, with the shape it had. */
export class WavRejection extends DomainError {
  readonly wav: WavShape;
  constructor(code: string, body: Uint8Array) {
    super(code);
    this.wav = wavShape(body);
  }
}

/** Data sizes an encoder writes before it knows the length: an empty header, UINT_MAX, and the one Fish documents. */
const PLACEHOLDER_DATA_SIZES: ReadonlySet<number> = new Set([0, 0xffffffff, 0xffffff00]);
/** Writes the real sizes over placeholders. Finite sizes are never touched, so a truncated body stays refused. */
function repairPlaceholderSizes(audio: Buffer): boolean {
  if (!isWave(audio)) return false;
  let formatted = false;
  for (const { tag, size, payload } of chunkHeaders(audio)) {
    if (tag === 'fmt ') formatted = true;
    if (tag !== 'data') continue;
    const riffSize = audio.readUInt32LE(4);
    // The RIFF size of a header written before any audio: with, or without, the chunks that stand before the data.
    const emptyHeader = size === 0 && (riffSize === 36 || riffSize === payload - 8);
    const placeholder = emptyHeader || (PLACEHOLDER_DATA_SIZES.has(size) && riffSize > audio.length);
    if (!formatted || !placeholder || payload === audio.length) return false;
    audio.writeUInt32LE(audio.length - 8, 4);
    audio.writeUInt32LE(audio.length - payload, payload - 4);
    return true;
  }
  return false;
}
/** Call only after Fish's bounded HTTP body reaches EOF: the byte count is then the length of the audio. */
export function finalizeFishWav(bytes: Uint8Array): { audio: Buffer; finalized: boolean } {
  const audio = Buffer.from(bytes);
  const finalized = repairPlaceholderSizes(audio);
  try {
    inspectPCM(audio, 60_000);
  } catch (error) {
    throw error instanceof DomainError ? new WavRejection(error.code, bytes) : error;
  }
  return { audio, finalized };
}

export function pcmLevels(bytes: Uint8Array) {
  const info = inspectPCM(bytes);
  const data = Buffer.from(bytes);
  let squares = 0;
  let peak = 0;
  let clipped = 0;
  for (let offset = info.dataOffset; offset < info.dataOffset + info.dataLength; offset += 2) {
    const sample = data.readInt16LE(offset) / 32768;
    squares += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
    if (Math.abs(sample) >= 0.999) clipped++;
  }
  const count = info.dataLength / 2;
  return { rms: Math.sqrt(squares / count), peak, clippedRatio: clipped / count };
}

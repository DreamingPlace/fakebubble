import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import type { SpeechRequest } from '../../../../packages/contracts/audio.ts';
import { FishAudio } from '../../../../workers/audio/fish.ts';
import { SpeechFailure } from '../../../../workers/audio/validation-error.ts';
import { finalizeFishWav, inspectPCM, wavShape } from '../../../../workers/audio/wav.ts';
import { extensible, tone } from '../../../audio-fixtures.ts';

const chunk = (tag: string, payload: Buffer) => {
  const head = Buffer.alloc(8);
  head.write(tag, 0, 'latin1');
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, payload, Buffer.alloc(payload.length % 2)]);
};
/** Another copy of `wave` with these chunks between its format and its audio, all sizes true. */
function withChunks(wave: Buffer, ...chunks: Buffer[]) {
  const data = wave.indexOf('data');
  const result = Buffer.concat([wave.subarray(0, data), ...chunks, wave.subarray(data)]);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}
const LIST = chunk('LIST', Buffer.from('INFOISFT\x0e\x00\x00\x00Lavf61.7.100\x00\x00', 'latin1'));
const FACT = chunk('fact', Buffer.from([0xff, 0xff, 0xff, 0xff]));
/** The format chunk with the empty extension field (cbSize = 0) that some encoders add. */
function format18(wave: Buffer) {
  const result = Buffer.concat([wave.subarray(0, 36), Buffer.alloc(2), wave.subarray(36)]);
  result.writeUInt32LE(18, 16);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}
function sizes(wave: Buffer, riff: number, data: number) {
  const result = Buffer.from(wave);
  result.writeUInt32LE(riff, 4);
  result.writeUInt32LE(data, result.indexOf('data') + 4);
  return result;
}
const refused = (body: Uint8Array) => {
  try {
    finalizeFishWav(body);
  } catch (error) {
    const { code, wav } = error as { code: string; wav?: unknown };
    return { code, wav };
  }
  return null;
};

const PAIRS = [
  ['an empty header', 36, 0],
  ['UINT_MAX', 0xffffffff, 0xffffffff],
  ['the pair Fish documents', 0xffffff24, 0xffffff00],
] as const;
const LAYOUTS: readonly (readonly [string, Buffer])[] = [
  ['the plain 44-byte header', tone(300)],
  ['a LIST chunk before data', withChunks(tone(300), LIST)],
  ['fact and LIST chunks before data', withChunks(tone(300), FACT, LIST)],
  ['an 18-byte fmt', format18(tone(300))],
  ['a 40-byte extensible fmt', extensible(tone(300))],
  ['a 40-byte extensible fmt and a LIST chunk', withChunks(extensible(tone(300)), LIST)],
];
for (const [layout, whole] of LAYOUTS)
  for (const [pair, riff, data] of PAIRS)
    test(`placeholder sizes are replaced by the byte count: ${pair}, ${layout}`, () => {
      const body = sizes(whole, riff, data);
      const before = Buffer.from(body);
      const { audio, finalized } = finalizeFishWav(body);
      assert.equal(finalized, true);
      assert.ok(audio.equals(whole), 'only the two sizes are written');
      assert.ok(body.equals(before), 'the body that came in is not changed');
      assert.equal(inspectPCM(audio).durationMs, 300);
    });

test('an empty header may count the chunks before its data, and any larger RIFF size marks a placeholder data size', () => {
  const whole = withChunks(tone(300), LIST);
  for (const [riff, data] of [
    [whole.indexOf('data'), 0],
    [0xffffffff, 0],
    [0xffffffff, 0xffffff00],
    [0xffffff24 + LIST.length, 0xffffff00],
    [whole.length + 1, 0xffffffff],
  ] as const)
    assert.ok(finalizeFishWav(sizes(whole, riff, data)).audio.equals(whole), `${riff}/${data}`);
});

test('a WAV with true sizes is returned as it came, with or without other chunks', () => {
  for (const [layout, whole] of LAYOUTS) {
    const { audio, finalized } = finalizeFishWav(whole);
    assert.equal(finalized, false, layout);
    assert.ok(audio.equals(whole), layout);
  }
});

test('a truncated WAV with finite sizes is never repaired', () => {
  for (const [layout, whole] of LAYOUTS) {
    const data = whole.readUInt32LE(whole.indexOf('data') + 4);
    const cut = whole.subarray(0, whole.length - 1000);
    assert.equal(refused(cut)?.code, 'INCOMPLETE_WAV', layout);
    // One size that looks like a placeholder does not excuse a finite one.
    assert.equal(refused(sizes(cut, 0xffffff24, data))?.code, 'INCOMPLETE_WAV', layout);
    assert.equal(refused(sizes(cut, cut.length - 8, data))?.code, 'INCOMPLETE_WAV', layout);
    assert.equal(refused(sizes(cut, cut.length - 8, 0xffffff00))?.code, 'INCOMPLETE_WAV', layout);
    assert.ok(refused(whole.subarray(0, whole.indexOf('data') + 4)), `${layout}, cut inside the data header`);
  }
});

test('placeholder sizes with no audio behind them, or with no format before them, are not repaired', () => {
  const header = sizes(withChunks(tone(300), LIST), 0xffffff24, 0xffffff00);
  assert.equal(refused(header.subarray(0, header.indexOf('data') + 8))?.code, 'INCOMPLETE_WAV');
  const whole = tone(300);
  const formatless = Buffer.concat([whole.subarray(0, 12), whole.subarray(36)]);
  assert.equal(refused(sizes(formatless, 0xffffff24, 0xffffff00))?.code, 'INCOMPLETE_WAV');
});

test('a refused body is described by its length, its RIFF size and its chunk headers', () => {
  const whole = withChunks(tone(300), FACT, LIST);
  const cut = whole.subarray(0, whole.length - 1000);
  assert.deepEqual(refused(cut), {
    code: 'INCOMPLETE_WAV',
    wav: {
      bytes: cut.length,
      riffSize: whole.length - 8,
      chunks: [
        { tag: 'fmt ', size: 16 },
        { tag: 'fact', size: 4 },
        { tag: 'LIST', size: 26 },
        { tag: 'data', size: 14_400 },
      ],
      laterRiff: null,
    },
  });
  // The sizes are the ones that arrived, not the repaired ones.
  const long = sizes(withChunks(tone(61_000), LIST), 0xffffff24, 0xffffff00);
  assert.deepEqual(refused(long), {
    code: 'AUDIO_DURATION_LIMIT',
    wav: {
      bytes: long.length,
      riffSize: 0xffffff24,
      chunks: [
        { tag: 'fmt ', size: 16 },
        { tag: 'LIST', size: 26 },
        { tag: 'data', size: 0xffffff00 },
      ],
      laterRiff: null,
    },
  });
});

test('the description stops at 8 chunks and never carries bytes of the audio or of a body that is not a WAV', () => {
  const many = withChunks(tone(300), ...Array.from({ length: 12 }, () => LIST));
  assert.equal(wavShape(many).chunks.length, 8);
  assert.deepEqual(wavShape(Buffer.from('{"message":"我在这儿"}')), {
    bytes: 26,
    riffSize: null,
    chunks: [],
    laterRiff: null,
  });
  assert.deepEqual(wavShape(new Uint8Array()), { bytes: 0, riffSize: null, chunks: [], laterRiff: null });
  // A data size that is too small leaves the walk inside the samples: what stands there is not a tag, even when it reads like one.
  const short = sizes(tone(300), 14_436, 100);
  short.write('abcd', 44 + 100, 'latin1');
  assert.deepEqual(wavShape(short).chunks, [
    { tag: 'fmt ', size: 16 },
    { tag: 'data', size: 100 },
  ]);
  const trailing = Buffer.concat([tone(300), LIST]);
  assert.deepEqual(wavShape(trailing).chunks.at(-1), { tag: 'LIST', size: 26 });
});

test('several WAV pieces joined together are refused, and the description says where the second one starts', () => {
  const piece = withChunks(tone(300), LIST);
  const joined = refused(Buffer.concat([piece, tone(300), tone(300)]));
  assert.equal(joined?.code, 'INCOMPLETE_WAV');
  assert.equal((joined?.wav as { laterRiff: number }).laterRiff, piece.length);
  assert.equal(
    wavShape(Buffer.concat([Buffer.from('\r\n'), piece])).laterRiff,
    2,
    'also when the body does not start with one',
  );
});

const speech: SpeechRequest = {
  jobId: 'job-1',
  text: '我在这儿，慢慢说。',
  expression: 'neutral',
  speed: 1,
  voice: { profileId: 'profile-1', referenceId: 'ref-1', version: 1 },
};
const answering = (body: Buffer) =>
  new FishAudio({
    apiKey: 'offline-only',
    model: 's3-pro',
    fetch: async () => new Response(Uint8Array.from(body), { headers: { 'content-type': 'audio/wav' } }),
  });

test('the Fish adapter returns the audio of a placeholder body with a LIST chunk, and keeps the original', async () => {
  const whole = withChunks(tone(300), LIST);
  const body = sizes(whole, 0xffffff24, 0xffffff00);
  const result = await answering(body).generate(speech, new AbortController().signal);
  assert.ok(whole.equals(result.audio));
  assert.equal(result.durationMs, 300);
  assert.ok(body.equals(result.originalAudio!));
});

test('the Fish adapter reports what it refused: a truncated body, silence, another sample rate', async () => {
  for (const [code, body] of [
    ['INCOMPLETE_WAV', tone(300).subarray(0, 5000)],
    ['SILENT_AUDIO_RESPONSE', tone(300, 24_000, 1, true)],
    ['UNEXPECTED_AUDIO_FORMAT', tone(300, 16_000)],
  ] as const)
    await assert.rejects(answering(body).generate(speech, new AbortController().signal), (error) => {
      assert.ok(error instanceof SpeechFailure);
      assert.equal(error.code, code);
      assert.deepEqual(error.wav, wavShape(body));
      assert.equal(error.wav!.bytes, body.length);
      return true;
    });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectWebp } from '../../../../packages/imaging/broadcast-image.ts';
import { STILL_WEBP, webpSized } from '../../fixtures/webp.ts';

/** Written by libwebp (3×2 pixels each). */
const file = (base64: string) => Buffer.from(base64, 'base64');
const LOSSLESS = file('UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAdQjyJXq/+BiOh/AAA=');
const ALPHA = file(
  'UklGRlIAAABXRUJQVlA4WAoAAAAQAAAAAgAAAQAAQUxQSAcAAAAAAHh4eHh4AFZQOCAkAAAAMAEAnQEqAwACAALATCWgAANwAP7sJd//+cS/+gX/gLzAAAAA',
);
const ANIMATED = file(
  'UklGRpQAAABXRUJQVlA4WAoAAAACAAAAAgAAAQAAQU5JTQYAAAAAAAAAAABBTk1GMAAAAAAAAAAAAAIAAAEAAAAAAAJWUDggGAAAADABAJ0BKgMAAgABQCYlpAADcAD+/TZoAEFOTUYwAAAAAAAAAAAAAgAAAQAAAAAAAFZQOCAYAAAANAEAnQEqAwACAAAAJiWkAANwAP78yrAA',
);
const WITH_EXIF = file(
  'UklGRlgAAABXRUJQVlA4WAoAAAAIAAAAAgAAAQAAVlA4IBgAAAAwAQCdASoDAAIAAUAmJaQAA3AA/v02aABFWElGGgAAAE1NACoAAAAIAAEBDwACAAAAAngAAAAAAAAA',
);

test('a still WebP answers the size its own image data declares', () => {
  for (const bytes of [STILL_WEBP, LOSSLESS, ALPHA]) assert.deepEqual(inspectWebp(bytes), { width: 3, height: 2 });
  assert.deepEqual(inspectWebp(webpSized(2048, 1536)), { width: 2048, height: 1536 });
  const lossless = Buffer.from(LOSSLESS);
  lossless.writeUInt32LE(((2048 - 1) | ((1000 - 1) << 14)) >>> 0, 21);
  assert.deepEqual(inspectWebp(lossless), { width: 2048, height: 1000 });
});

test('another format, a damaged container, an animation and a file with EXIF are refused', () => {
  assert.equal(inspectWebp(ANIMATED), null);
  assert.equal(inspectWebp(WITH_EXIF), null);
  const changed = (at: number, value: number, from = STILL_WEBP) => {
    const bytes = Buffer.from(from);
    bytes[at] = value;
    return bytes;
  };
  assert.equal(inspectWebp(changed(0, 0x50)), null, 'RIFF');
  assert.equal(inspectWebp(changed(8, 0x50)), null, 'WEBP');
  assert.equal(inspectWebp(changed(23, 0)), null, 'the start code of the image data');
  assert.equal(inspectWebp(changed(24, 9, ALPHA)), null, 'a canvas that is not the size of its picture');
  assert.equal(inspectWebp(webpSized(0, 2)), null);
  assert.equal(inspectWebp(Buffer.concat([STILL_WEBP, Buffer.from('<script>')])), null, 'bytes after the picture');
  for (let length = 0; length < ALPHA.length; length++) assert.equal(inspectWebp(ALPHA.subarray(0, length)), null);
});

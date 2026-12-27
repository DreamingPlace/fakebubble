import assert from 'node:assert/strict';
import test from 'node:test';
import { effectiveWebkitExit } from '../../../../scripts/check-web-all.ts';

test('with --webkit-only, exit 0 fails when the log contains "webkit unavailable"', () => {
  assert.equal(
    effectiveWebkitExit(0, 'webkit unavailable on this machine, iOS is not run here: Error: launch failed', true),
    1,
  );
  assert.equal(effectiveWebkitExit(0, 'webkit unavailable here: browserType.launch failed', true), 1);
  assert.equal(effectiveWebkitExit(0, 'WebKit Unavailable on host', true), 1);
});

test('with --webkit-only, exit 0 stays 0 when WebKit ran normally', () => {
  assert.equal(effectiveWebkitExit(0, 'ok: ran Chromium and WebKit checks', true), 0);
  assert.equal(effectiveWebkitExit(0, '', true), 0);
});

test('without --webkit-only, exit 0 stays 0 even if the log says "webkit unavailable"', () => {
  assert.equal(
    effectiveWebkitExit(0, 'webkit unavailable on this machine, only Chromium is run here: launch failed', false),
    0,
  );
});

test('non-zero exit codes are preserved unchanged', () => {
  assert.equal(effectiveWebkitExit(2, 'webkit unavailable', true), 2);
  assert.equal(effectiveWebkitExit(127, 'spawn failed', true), 127);
  assert.equal(effectiveWebkitExit(1, 'assertion failed', false), 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_SENTENCES } from '../../../../apps/player-web/src/features/admin/error-sentences.ts';
import {
  READ_FAILED_CODE,
  REPLY_VOICE_REASONS,
  replyOffReason,
} from '../../../../apps/player-web/src/features/admin/rehearsal/reply-voice.ts';

const base = { allowed: true, voicing: false, estimate: undefined, loaded: true, readFailure: undefined };
const NO_RESULT = '这条回复还没有结果';

test('a read that failed shows its own failure sentence on a reply, never the one for a reply with no result', () => {
  const code = READ_FAILED_CODE;
  const reason = replyOffReason({ ...base, readFailure: code });
  assert.equal(reason, ERROR_SENTENCES[code]);
  assert.notEqual(reason, NO_RESULT);
  assert.ok(reason.length > 0 && !reason.includes(code), 'a sentence, not the code');
  // a code that came with the failure uses its own sentence; one without a sentence falls back to the read's
  assert.equal(replyOffReason({ ...base, readFailure: 'SPEECH_UNAVAILABLE' }), ERROR_SENTENCES.SPEECH_UNAVAILABLE);
  assert.equal(replyOffReason({ ...base, readFailure: 'NO_SUCH_CODE' }), ERROR_SENTENCES[code]);
});

test('a reply with no estimate and no failure: waiting while the read runs, no result once it answered without it', () => {
  assert.equal(replyOffReason({ ...base, loaded: false }), '正在读取');
  assert.equal(replyOffReason({ ...base }), NO_RESULT);
});

test("an estimate wins over a failure of an earlier read; a reply's own reason is its own", () => {
  const ok = {
    ok: true as const,
    estimateMicros: 330,
    calls: 1,
    characters: 4,
    bytes: 12,
    microsPerUnit: 1,
    model: 's3-pro',
  };
  assert.equal(replyOffReason({ ...base, estimate: ok, readFailure: READ_FAILED_CODE }), '');
  for (const reason of ['NO_REVISION', 'UNAVAILABLE', 'NOT_SUCCEEDED']) {
    const off = replyOffReason({ ...base, estimate: { ok: false, reason } });
    assert.equal(off, REPLY_VOICE_REASONS[reason]);
    assert.ok(off.length > 0);
  }
  assert.equal(replyOffReason({ ...base, estimate: { ok: false, reason: 'SOMETHING_NEW' } }), '暂不能配音');
});

test('permission and a running 配音 come before everything else', () => {
  assert.equal(replyOffReason({ ...base, allowed: false, readFailure: READ_FAILED_CODE }), '你没有预演权限');
  assert.equal(replyOffReason({ ...base, voicing: true, readFailure: READ_FAILED_CODE }), '正在配音');
});

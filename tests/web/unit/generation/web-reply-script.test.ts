import assert from 'node:assert/strict';
import test from 'node:test';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { logReplyScriptStripped } from '../../../../apps/server/generation/reply-script.ts';
import { applyTextReview, type TextDraft } from '../../../../apps/server/generation/accepted-text-protocol.ts';
import { applyReview, parseDraft, type WriterDraft } from '../../../../apps/server/generation/writer-v8.ts';
import { auditReply, draftPresentation, textRequest } from '../../../text-fixtures.ts';

const v8 = (over: Partial<TextGenerationRequest> = {}): TextGenerationRequest => {
  const { relationship: _drop, ...base } = textRequest();
  return { ...base, writer: 'v8', ...over } as TextGenerationRequest;
};
const guard = (over: Record<string, unknown> = {}) => ({
  fixes: [],
  mode: 'casual',
  endsSession: false,
  topics: [],
  factOps: [],
  ...over,
});
/** The reply the player gets for one plain draft (no fix from the guard), as v8 builds it. */
const published = (draftText: string, over: Partial<TextGenerationRequest> = {}, fixes: unknown[] = []) => {
  const request = v8(over);
  return applyReview(guard({ fixes }), parseDraft({ text: draftText }, request) as WriterDraft, request);
};
const texts = (reply: { bubbles: { text: string }[] }) => reply.bubbles.map((bubble) => bubble.text);

test('a word of another alphabet inside a Chinese bubble is removed and the space left behind goes with it', () => {
  const reply = published('这话来得有点 прям啊……');
  assert.deepEqual(texts(reply), ['这话来得有点啊……']);
  assert.equal(reply.scriptStripped, 1);
});

test('Cyrillic, Greek, Arabic, Hebrew, Thai and Devanagari runs are removed wherever they sit', () => {
  const cases: [string, string][] = [
    ['прям你好', '你好'],
    ['你好 привет мир，再见', '你好，再见'],
    ['你好Ελλάδα再见', '你好再见'],
    ['你好 مرحبا 再见', '你好再见'],
    ['你好 שלום 再见', '你好再见'],
    ['你好 สวัสดี 再见', '你好再见'],
    ['你好 नमस्ते 再见', '你好再见'],
    ['我在，прям', '我在'],
    ['прям，我在', '我在'],
    ['好，прям，行', '好，行'],
    ['你好привет。', '你好。'],
  ];
  for (const [draft, expected] of cases) assert.deepEqual(texts(published(draft)), [expected], draft);
});

test('two stretches are two in the count, and two words separated by a space are one stretch', () => {
  assert.equal(published('先 прям 再 ещё 然后').scriptStripped, 2);
  assert.equal(published('先 это очень 再').scriptStripped, 1);
  assert.deepEqual(texts(published('先 это очень 再')), ['先再']);
});

test('a space between two kept Latin words survives the removal of the word between them', () => {
  assert.deepEqual(texts(published('ok привет fine')), ['ok fine']);
  assert.deepEqual(texts(published('我用 iPhone привет 拍的')), ['我用 iPhone拍的']);
});

test('Han mixed with Latin, digits, punctuation and symbols is published exactly as written', () => {
  const lines = ['今天用 iPhone 拍的，ok？', '下午3点 meeting，别忘了 ~', 'Wi-Fi 好慢……😮‍💨', '¥99 / 50% off ✨'];
  const reply = published(lines.join('\n'), { deliveryMode: 'text' });
  assert.deepEqual(texts(reply), lines.slice(0, 3));
  assert.equal(reply.scriptStripped, undefined);
  assert.equal(published(lines[3]!).scriptStripped, undefined);
  assert.deepEqual(texts(published(lines[3]!)), [lines[3]]);
});

test('kana, hangul, bopomofo and emoji are kept', () => {
  const lines = ['ありがとう、ねえ', 'カタカナ・ー', '안녕하세요 오늘 어때요', 'ㄅㄆㄇ ㄉ', '🥺👉👈 ❤️'];
  const reply = published(lines.slice(0, 3).join('\n'));
  assert.deepEqual(texts(reply), lines.slice(0, 3));
  assert.equal(reply.scriptStripped, undefined);
  for (const line of lines.slice(3)) assert.deepEqual(texts(published(line)), [line]);
});

test('a bubble that is only another alphabet is dropped, and the voice markup follows the bubbles that are left', () => {
  const request = v8({ deliveryMode: 'voice', voiceDirections: true });
  const draft = parseDraft({ text: '[笑着]哈哈，行啊\nпрям привет\n[轻声]晚点 ещё 再说' }, request) as WriterDraft;
  assert.deepEqual(draft.markups, ['[笑着]哈哈，行啊', null, '[轻声]晚点 ещё 再说']);
  const reply = applyReview(guard(), draft, request);
  assert.deepEqual(texts(reply), ['哈哈，行啊', '晚点再说']);
  assert.equal(reply.scriptStripped, 2);
  // A changed bubble speaks as plain text (its markup still held the word); a clean one keeps its markup.
  assert.deepEqual(reply.bubbleMarkup, ['[笑着]哈哈，行啊', null]);
  assert.ok(JSON.stringify(reply).search(/[\u0400-\u04FF]/u) === -1);
});

test('the guard rewrites a bubble and the replacement is cleaned too', () => {
  const reply = published('一\n二', {}, [{ index: 1, reason: 'incoherent_reply', text: '好的 привет 呀' }]);
  assert.deepEqual(texts(reply), ['一', '好的呀']);
  assert.equal(reply.scriptStripped, 1);
});

test('a reply whose every bubble drops fails as a reply with no bubble does', () => {
  assert.throws(() => published('прям\nпривет мир'), { code: 'INVALID_BUBBLES' });
  assert.throws(() => published('прям\n  \nمرحبا'), { code: 'INVALID_BUBBLES' });
});

test('the same step runs for a v7 reply (a reply that does not go through the v8 guard)', () => {
  const request = textRequest();
  const draft = draftPresentation(request) as TextDraft;
  const { bubbleChecks: _checks, ...audit } = auditReply(request, draft);
  const wrong = [
    { text: '这话来得有点 прям啊', expression: 'playful' },
    { text: 'привет', expression: 'neutral' },
  ];
  const coverage = { 'question-1': { status: 'answered', supportQuote: '这话来得有点', missingInformation: '' } };
  const reply = applyTextReview({ ...audit, replacementBubbles: wrong, coverage }, draft, request);
  assert.deepEqual(texts(reply), ['这话来得有点啊']);
  assert.equal(reply.bubbles[0]!.expression, 'playful');
  assert.equal(reply.scriptStripped, 2);
});

test('the log event carries the provider and a count, never text, and only for an affected reply', () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (line: unknown) => void lines.push(String(line));
  try {
    logReplyScriptStripped('deepseek', 2);
    logReplyScriptStripped('xai', 0);
  } finally {
    console.log = original;
  }
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!), { event: 'web_reply_script_stripped', provider: 'deepseek', count: 2 });
});

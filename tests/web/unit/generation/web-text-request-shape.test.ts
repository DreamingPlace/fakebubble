import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_REQUEST_BYTES,
  chatPlainBody,
  outputBound,
  wellFormedMessages,
} from '../../../../apps/server/generation/text-wire.ts';
import { writerDraftMessages } from '../../../../apps/server/generation/writer-v8.ts';
import { textRequest } from '../../../text-fixtures.ts';

/**
 * The request a long conversation sends to a house text model, rebuilt offline: up to 24 history messages (20 to 79 player
 * messages sit behind them), recalled memory, the writer setting of the reply. A provider that turns it away with a 4xx now says so
 * in the failure record; these checks pin what is under our control: a well-formed body, the same wire fields for every writer
 * setting, and a size below the provider cap.
 */
const text = (length: number, seed = '今天想聊什么呢我们一起去看看海吧😀') =>
  [...seed.repeat(Math.ceil(length / [...seed].length))].slice(0, length).join('');
type Setting = 'v8' | 'v8p' | 'v8m';
const longConversation = (topics: number, setting: Setting = 'v8') => {
  const base = textRequest();
  const request = structuredClone(base);
  request.writer = 'v8';
  if (setting !== 'v8') request.writerProfile = true;
  if (setting === 'v8m') request.writerMemes = true;
  request.messages = Array.from({ length: 24 }, (_, index) => ({
    ...base.messages[0]!,
    id: `m${index}`,
    authorKind: index % 2 ? 'character' : 'player',
    text: text(60 + (index % 5) * 40),
  })) as typeof base.messages;
  request.requiredMessageIds = ['m22'];
  request.memories = Array.from({ length: topics }, (_, topic) => ({
    id: `t${topic}`,
    key: text(8),
    tier: 'long',
    playerMentions: 3,
    importance: 5,
    lastSeenAt: base.now,
    recallWeight: 1,
    episodes: Array.from({ length: 3 }, () => ({
      summary: text(120),
      sourceKind: 'conversation',
      messageIds: ['m1'],
      at: base.now,
      excerpts: Array.from({ length: 4 }, (_, index) => ({
        id: `m${index}`,
        authorKind: 'player',
        authorId: 'p',
        text: text(200),
        at: base.now,
      })),
    })),
  })) as unknown as NonNullable<typeof base.memories>;
  return request;
};
const bodyOf = (request: ReturnType<typeof longConversation>, provider: 'xai' | 'gemini') =>
  chatPlainBody(provider, {
    model: 'grok-4.7',
    messages: wellFormedMessages(writerDraftMessages(request, provider)),
    maxTokens: 2048,
    temperature: 1,
    user: 'scope',
  });
const LONE = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;

for (const writer of ['v8', 'v8p', 'v8m'] as const)
  for (const provider of ['xai', 'gemini'] as const)
    test(`a long conversation on ${writer} is a well-formed ${provider} body under the size cap`, () => {
      const request = longConversation(4, writer);
      const body = bodyOf(request, provider);
      const parsed = JSON.parse(body) as Record<string, unknown>;
      assert.equal(LONE.test(body), false, 'no lone surrogate escape');
      assert.ok(Buffer.byteLength(body) <= (MAX_REQUEST_BYTES[provider] ?? Infinity));
      assert.equal(parsed[provider === 'xai' ? 'max_completion_tokens' : 'max_tokens'], outputBound(provider, 2048));
      assert.equal('tools' in parsed, false, 'a plain-text draft carries no tool');
      assert.deepEqual(
        [...new Set((parsed.messages as { role: string }[]).map((message) => message.role))].sort(),
        ['system', 'user'].filter((role) => (parsed.messages as { role: string }[]).some((m) => m.role === role)),
      );
    });

test('the wire fields of a draft are the same for every writer setting of one provider', () => {
  const keys = (setting: Setting) =>
    Object.keys(JSON.parse(bodyOf(longConversation(2, setting), 'xai')) as object).sort();
  assert.deepEqual(keys('v8'), keys('v8p'));
  assert.deepEqual(keys('v8'), keys('v8m'));
});

test('a lone surrogate in a message is replaced before it reaches the wire; well-formed text is untouched', () => {
  const broken = [{ role: 'user', content: `前${'\ud83d'}后 ${'\ude00'} 😀 ok` }];
  const clean = wellFormedMessages(broken);
  assert.equal(clean[0]!.content, '前�后 � 😀 ok');
  assert.equal(LONE.test(JSON.stringify(broken)), true, 'the unclean body carries lone escapes');
  assert.equal(LONE.test(JSON.stringify(clean)), false);
  const fine = [{ role: 'user', content: '你好 😀' }];
  assert.deepEqual(wellFormedMessages(fine), fine);
});

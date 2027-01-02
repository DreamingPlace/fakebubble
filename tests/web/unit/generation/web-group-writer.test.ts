import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { MessageDTO, TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { DeepSeekTextGenerator } from '../../../../apps/server/generation/deepseek.ts';
import { PROMPTS_GROUP } from '../../../../apps/server/generation/group-prompts.generated.ts';
import type { ModelRef } from '../../../../apps/server/generation/text-wire.ts';
import {
  GROUP_MAX_BUBBLES,
  WRITER_GROUP_SHA256,
  applyWriterGuard,
  groupChatHash,
  writerDraftMessages,
  writerGuardMessages,
  writerGuardTool,
  parseWriterDraft,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { textRequest } from '../../../text-fixtures.ts';

const BASE = textRequest();
const SELF = { id: BASE.character.id, name: BASE.character.name },
  MATE = { id: 'mate', name: '队友' };
const line = (id: string, author: string | null, text: string, extra: Partial<MessageDTO> = {}): MessageDTO => ({
  ...BASE.messages[0]!,
  id,
  authorKind: author === null ? 'player' : 'character',
  authorId: author ?? 'text-player',
  text,
  ...extra,
});
/** The same talk twice: in a group of the two, and as if it were her private chat. */
const talk = (group: boolean): TextGenerationRequest => ({
  ...BASE,
  writer: 'v8',
  writerProfile: true,
  naturalWriter: true,
  ...(group ? { conversation: { kind: 'group', name: '周末小队', members: [MATE, SELF] } } : {}),
  messages: [
    line('a', null, '你们在干嘛'),
    line('b', MATE.id, '刚练完舞'),
    line('c', SELF.id, '我在吃饭'),
    line('d', 'left', '先走啦'),
    line('question-1', null, '辛苦啦', {
      ...(group ? { mentionedCharacterIds: [MATE.id] } : {}),
      replyTo: { id: 'b', authorKind: 'character', authorId: MATE.id, delivery: 'voice', text: '刚练完舞' },
    }),
  ],
});
const userOf = (messages: readonly { role: string; content: string }[]) => JSON.parse(messages[1]!.content);
const DRAFT = (texts: string[]): WriterDraft =>
  ({
    bubbles: texts.map((text) => ({ text, expression: 'neutral' })),
    markups: texts.map(() => null),
    plan: null,
    mode: 'casual',
    endsSession: false,
  }) as unknown as WriterDraft;

test('the group notes are two pinned files of their own, documented with their hash', () => {
  for (const [file, text] of [
    ['group-writer', PROMPTS_GROUP.groupWriter],
    ['group-guard', PROMPTS_GROUP.groupGuard],
  ] as const) {
    assert.equal(readFileSync(new URL(`../../../../prompts/group/${file}.md`, import.meta.url), 'utf8'), `${text}\n`);
    assert.ok([...text].length < 1_000, file);
  }
  assert.equal(groupChatHash(), WRITER_GROUP_SHA256);
  const doc = readFileSync(new URL('../../../../docs/status/group-chat.md', import.meta.url), 'utf8');
  assert.ok(doc.includes(`WRITER_GROUP_SHA256 = ${WRITER_GROUP_SHA256}`));
});

test('the draft: the same system message as in private, and who is in the group, who said what and who was named', () => {
  const group = writerDraftMessages(talk(true)),
    own = writerDraftMessages(talk(false));
  assert.equal(group[0]!.content, own[0]!.content, 'the stable prefix is shared');
  const user = userOf(group),
    was = userOf(own);
  assert.deepEqual(user.group, { name: '周末小队', members: ['队友', '测试角色'] });
  assert.equal(user.groupNote, PROMPTS_GROUP.groupWriter);
  assert.deepEqual(
    user.messages.map((m: { author?: string }) => m.author),
    [undefined, '队友', '测试角色', '已离开的成员', undefined],
  );
  assert.deepEqual(user.messages[4].mentions, ['队友']);
  assert.equal(user.messages[4].replyTo.author, '队友');
  // Without those keys it is the private chat's context, so nothing else moved.
  const { group: _group, groupNote: _note, ...rest } = user;
  for (const message of rest.messages) {
    delete message.author;
    delete message.mentions;
  }
  // A quoted bubble names its author in both chats (by name in a group, 你 in private).
  for (const message of [...rest.messages, ...was.messages]) if (message.replyTo) delete message.replyTo.author;
  assert.deepEqual(rest, was);
  assert.ok(!own[1]!.content.includes('group'));
});

test('a DeepSeek draft is sampled at 1.1 in a group and at 1.2 in private; Grok and Gemini at 1.0 in both', async () => {
  const sent: { temperature: number }[] = [];
  const generator = new DeepSeekTextGenerator({
    apiKey: 'offline-only',
    keys: { xai: 'offline-only', gemini: 'offline-only' },
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init!.body)));
      return new Response('{}', { status: 400 });
    },
  });
  const temperature = async (request: TextGenerationRequest, draft?: ModelRef) => {
    sent.length = 0;
    await assert.rejects(
      generator.generateAcceptedStages(
        request,
        AbortSignal.timeout(5000),
        async () => {},
        undefined,
        draft && { draft: [draft], review: [draft] },
      ),
    );
    return sent[0]!.temperature;
  };
  assert.equal(await temperature(talk(true)), 1.1);
  assert.equal(await temperature(talk(false)), 1.2);
  for (const ref of [
    { provider: 'xai', model: 'grok-4.7' },
    { provider: 'gemini', model: 'gemini-3.8-flash' },
  ] as const)
    for (const group of [true, false]) assert.equal(await temperature(talk(group), ref), 1, `${ref.provider} ${group}`);
});

test('what happened in the group is a system line in its place, for the writer and the guard; no other byte moves', () => {
  const plain = talk(true);
  const at = (index: number) => plain.now - 60_000 + index * 1_000;
  const request = { ...plain, messages: plain.messages.map((m, index) => ({ ...m, createdAt: at(index) })) };
  const groupEvents = [
    { at: at(3) + 1, text: '你把离队踢出了群聊' },
    { at: at(4) + 1, text: '你把路人踢出了群聊' },
  ];
  for (const written of [
    (r: TextGenerationRequest) => writerDraftMessages(r),
    (r: TextGenerationRequest) => writerGuardMessages(r, DRAFT(['好呀'])),
  ]) {
    const was = written(request),
      now = written({ ...request, groupEvents });
    assert.equal(now[0]!.content, was[0]!.content, 'the system message is the same bytes');
    const { messages, ...rest } = userOf(now),
      { messages: before, ...restBefore } = userOf(was);
    assert.deepEqual(rest, restBefore);
    const line = (text: string) => ({ authorKind: 'system', actor: 'player', text, sentTime: before[4].sentTime });
    assert.deepEqual(messages, [
      ...before.slice(0, 4),
      line(groupEvents[0]!.text),
      before[4],
      line(groupEvents[1]!.text),
    ]);
  }
});

test('the draft names who wrote a quoted bubble: a member by name, her own included, and the player as 对方', () => {
  const quoted = (author: string | null) => {
    const request = talk(true);
    const last = request.messages.at(-1)!;
    const replyTo = {
      ...last.replyTo!,
      authorKind: author === null ? ('player' as const) : ('character' as const),
      authorId: author ?? 'text-player',
    };
    const messages = [...request.messages.slice(0, -1), { ...last, replyTo }];
    return userOf(writerDraftMessages({ ...request, messages })).messages.at(-1).replyTo.author;
  };
  assert.equal(quoted(MATE.id), '队友');
  assert.equal(quoted(SELF.id), SELF.name);
  assert.equal(quoted('left'), '已离开的成员');
  assert.equal(quoted(null), '对方');
});

test('the guard: the lighter prompt with the group note after it, and the authors in what it reads', () => {
  const group = writerGuardMessages(talk(true), DRAFT(['好呀'])),
    own = writerGuardMessages(talk(false), DRAFT(['好呀']));
  assert.equal(group[0]!.content, `${own[0]!.content}\n\n${PROMPTS_GROUP.groupGuard}`);
  assert.ok(group[1]!.content.includes('"author":"队友"'));
  assert.ok(!own[1]!.content.includes('"author"'));
});

test('a group reply is at most two bubbles; a private one keeps its own limit', () => {
  const lines = ['第一条', '第二条', '第三条'];
  const kept = (request: TextGenerationRequest) =>
    applyWriterGuard(
      { fixes: [], mode: 'casual', endsSession: false, topics: [], factOps: [] },
      DRAFT(lines),
      request,
    ).bubbles.map((bubble) => bubble.text);
  assert.equal(GROUP_MAX_BUBBLES, 2);
  assert.deepEqual(kept(talk(true)), lines.slice(0, 2));
  assert.deepEqual(kept(talk(false)), lines);
});

const CHECK = { fixes: [], mode: 'casual', endsSession: false, topics: [], factOps: [] };

test('a group guard records distress; a private one does not, and a record without it is still taken', () => {
  const asked = (request: TextGenerationRequest) => writerGuardTool(request).function.parameters;
  assert.deepEqual(asked(talk(true)).properties.distress, { type: 'boolean' });
  assert.ok(asked(talk(true)).required.includes('distress'));
  assert.equal(asked(talk(false)).properties.distress, undefined);
  const stored = (request: TextGenerationRequest, record: object) =>
    applyWriterGuard({ ...CHECK, ...record }, DRAFT(['好呀']), request).distress;
  assert.equal(stored(talk(true), { distress: true }), true);
  assert.equal(stored(talk(true), { distress: false }), false);
  assert.equal(stored(talk(true), {}), undefined);
  assert.throws(() => stored(talk(true), { distress: 'yes' }), { code: 'INVALID_REVIEW_SCHEMA' });
  assert.throws(() => stored(talk(false), { distress: true }), { code: 'INVALID_REVIEW_SCHEMA' });
});

test('a plan line in a group draft never reaches the guard', () => {
  for (const text of [
    '【读到】想聊天\n【目的】开心：逗一下\n好呀',
    '读到：想聊天\n目的：开心\n好呀',
    '【读到】想聊天\n【目的】开心\n【回复】好呀',
  ]) {
    const draft = parseWriterDraft({ text }, talk(true));
    assert.deepEqual(userOf(writerGuardMessages(talk(true), draft)).draft, [{ index: 0, text: '好呀' }], text);
  }
});

test('a group reply merges a repeated bubble before the limit, so no other bubble is dropped for it', () => {
  const kept = (lines: string[], request = talk(true), fixes: object[] = []) =>
    applyWriterGuard({ ...CHECK, fixes }, DRAFT(lines), request).bubbles.map((bubble) => bubble.text);
  for (const again of ['早点睡', '早点睡～', '早点睡哦！', ' 早点睡啦 '])
    assert.deepEqual(kept(['早点睡', again, '明天见']), ['早点睡', '明天见'], again);
  assert.deepEqual(kept(['哈哈哈', '哈哈哈！', '明天见']), ['哈哈哈', '明天见']);
  assert.deepEqual(kept(['🥺', '🥺', '明天见']), ['🥺', '明天见']);
  // A replacement that repeats its neighbour is merged too.
  const fix = { index: 1, reason: 'incoherent_reply', text: '早点睡呀' };
  assert.deepEqual(kept(['早点睡', '早点睡着啦不对', '明天见'], talk(true), [fix]), ['早点睡', '明天见']);
  // Different words, other sounds, and lines that are not next to each other stay as they are.
  assert.deepEqual(kept(['第一条', '第二条']), ['第一条', '第二条']);
  assert.deepEqual(kept(['🥺', '🥰']), ['🥺', '🥰']);
  assert.deepEqual(kept(['哈哈', '啊啊']), ['哈哈', '啊啊']);
  assert.deepEqual(kept(['好呀', '明天见', '好呀']), ['好呀', '明天见']);
  assert.deepEqual(kept(['早点睡', '早点睡'], talk(false)), ['早点睡', '早点睡']);
});

test('a group request is written on the natural path or not at all', () => {
  const { naturalWriter: _natural, ...plain } = talk(true);
  assert.throws(() => writerDraftMessages(plain), { code: 'WRITER_V8_REQUIRED' });
  assert.throws(() => writerGuardMessages(plain, DRAFT(['好呀'])), { code: 'WRITER_V8_REQUIRED' });
});

test('in a voice reply a line of emoji joins the line beside it; a text reply and one of nothing but emoji keep theirs', () => {
  const kept = (lines: string[], deliveryMode: 'voice' | 'text', group = true) =>
    applyWriterGuard(CHECK, DRAFT(lines), { ...talk(group), deliveryMode }).bubbles.map((bubble) => bubble.text);
  assert.deepEqual(kept(['早点睡', '🥺', '明天见'], 'voice'), ['早点睡🥺', '明天见'], 'no line is lost to the limit');
  assert.deepEqual(kept(['😂', '你好笨', '🤣', '😜'], 'voice', false), ['😂你好笨🤣😜']);
  assert.deepEqual(kept(['🥺', '❤️'], 'voice'), ['🥺', '❤️']);
  assert.deepEqual(kept(['早点睡', '🥺'], 'text'), ['早点睡', '🥺']);
});

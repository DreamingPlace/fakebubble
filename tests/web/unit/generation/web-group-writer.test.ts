import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { MessageDTO, TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { PROMPTS_GROUP } from '../../../../apps/server/generation/group-prompts.generated.ts';
import {
  GROUP_MAX_BUBBLES,
  WRITER_GROUP_SHA256,
  applyWriterGuard,
  groupChatHash,
  writerDraftMessages,
  writerGuardMessages,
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

test('a group request is written on the natural path or not at all', () => {
  const { naturalWriter: _natural, ...plain } = talk(true);
  assert.throws(() => writerDraftMessages(plain), { code: 'WRITER_V8_REQUIRED' });
  assert.throws(() => writerGuardMessages(plain, DRAFT(['好呀'])), { code: 'WRITER_V8_REQUIRED' });
});

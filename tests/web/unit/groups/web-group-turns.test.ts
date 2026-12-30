import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import type { WebProviderGroupHistory } from '../../../../packages/contracts/web-provider.ts';
import { freezeInputSnapshot } from '../../../../apps/server/generation/web-input-snapshot.ts';
import { freezeWebV7Request, readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import { publishDraft, readDraft, saveDraft } from '../../../../apps/server/cast/cast-store.ts';
import { writeNaturalWriter } from '../../../../apps/server/generation/web-natural-writer.ts';
import { writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { writerDraftMessages } from '../../../../apps/server/generation/writer-v8.ts';
import { WebStageQueue } from '../../../../apps/server/admission/web-stage-queue.ts';
import { TURN_MAX_BUBBLES, TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { WebTurns } from '../../../../apps/server/turns/web-turns.ts';
import { CAST, groupChatFixture } from '../../fixtures/group-chat.ts';

const [WEI, JOJO, JIMI] = CAST;
const code = (expected: string) => ({ code: expected });

/** A registered player with a group of three, and the turns with a fixed director seed. */
function setup(t: TestContext) {
  const f = groupChatFixture(t);
  const { store, clock, application } = f;
  const player = f.player('a@example.com');
  const groupId = application.groups.create(player, {
    requestId: 'group',
    name: '周末小队',
    characterIds: [WEI, JOJO, JIMI],
  }).group.groupId;
  const turns = new WebTurns(store, clock, application.admission, undefined, application.groups, () => 'seed');
  const say = (text: string, extra: { requestId?: string; quoteMessageId?: string; mentions?: string[] } = {}) =>
    turns.addGroupBubble(player, { requestId: randomUUID(), groupId, text, ipHash: 'a'.repeat(64), ...extra });
  const close = () => {
    f.advance(TURN_QUIET_MS);
    turns.pass();
    return turns.viewGroup(player, groupId);
  };
  const offline = (characterId: string) =>
    store.run('DELETE FROM web_character_catalog WHERE character_id=?', characterId);
  const freeze = (operationId: string): TextGenerationRequest => {
    freezeInputSnapshot(store, operationId, clock.now());
    freezeWebV7Request(store, operationId, clock.now());
    return readWebV7Request(store, operationId).request;
  };
  /** Ends a reply without publishing it, so the next turn can be admitted. */
  const end = (operationId: string) =>
    store.run(
      "UPDATE web_operations SET status='failed',quota_state='released',stage_version=stage_version+1,failure_code='X' WHERE id=?",
      operationId,
    );
  return { ...f, visitor: f.player, player, groupId, turns, say, close, offline, freeze, end };
}

test('who answers first: the first member the turn @mentions who can answer now, else one of those who can', (t) => {
  const f = setup(t);
  const answers = (mentions: string[][]) => {
    for (const ids of mentions) f.say('在吗', ids.length ? { mentions: ids } : {});
    const view = f.close();
    assert.equal(view.state, 'replying');
    f.end(view.operationId!);
    return view.characterId;
  };
  assert.equal(
    answers([[], [JIMI, WEI], [JOJO]]),
    JIMI,
    'the first mention of the turn, in the order they were written',
  );
  assert.equal(answers([[]]), JIMI, 'nobody mentioned: the director picks, here by the fixed seed');
  f.offline(JIMI);
  assert.equal(answers([[JIMI, WEI]]), WEI, 'a mentioned member who is offline is passed over');
  assert.equal(answers([[JIMI]]), WEI, 'only an offline member mentioned: the director picks among the two left');
  // Each first reply failed, so no turn had a second speaker.
  assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM web_operations')!.n, 4);
});

test('the bubbles of a turn: idempotent, five close it, mentions kept with each bubble, and no hidden player message', (t) => {
  const f = setup(t);
  const first = f.say('一', { requestId: 'r1', mentions: [JOJO] });
  assert.deepEqual(f.say('一', { requestId: 'r1', mentions: [JOJO] }), { ...first, duplicate: true });
  for (const other of [{ mentions: [WEI] }, {}, { mentions: [JOJO], quoteMessageId: first.messageId }])
    assert.throws(() => f.say('一', { requestId: 'r1', ...other }), code('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => f.say('一', { mentions: ['nobody'] }), code('GROUP_MENTION_INVALID'));
  assert.throws(() => f.say('一', { quoteMessageId: 'elsewhere' }), code('QUOTE_UNAVAILABLE'));
  for (let i = 2; i < TURN_MAX_BUBBLES; i++) assert.equal(f.say(String(i)).turn.state, 'collecting');
  const last = f.say('五', { quoteMessageId: first.messageId });
  assert.deepEqual([last.turn.state, last.turn.characterId], ['replying', JOJO]);
  const messages = f.store.all<{ id: string; author_kind: string; mentioned_ids_json: string | null }>(
    'SELECT id,author_kind,mentioned_ids_json FROM messages WHERE conversation_id=? ORDER BY seq',
    f.groupId,
  );
  assert.equal(messages.length, TURN_MAX_BUBBLES);
  assert.ok(messages.every((m) => m.author_kind === 'player'));
  assert.deepEqual(
    messages.map((m) => m.mentioned_ids_json),
    [JSON.stringify([JOJO]), null, null, null, null],
  );
  assert.equal(
    f.store.get<{ input_message_id: string }>('SELECT input_message_id FROM web_operations')!.input_message_id,
    last.messageId,
  );
});

test('the frozen request: the natural path whatever the switches say, the members, the mentions, no private chat', (t) => {
  const f = setup(t);
  const { turns } = f.application;
  const own = turns.addBubble(f.player, {
    requestId: 'private',
    characterId: JOJO,
    text: '私聊的话',
    ipHash: 'a'.repeat(64),
  });
  f.advance(TURN_QUIET_MS);
  turns.pass();
  const privately = f.freeze(turns.view(f.player, JOJO).operationId!);
  f.end(privately.jobId);
  assert.ok(!('conversation' in privately) && !('naturalWriter' in privately), 'the private request is the switches’');

  const first = f.say('大家好', { mentions: [JOJO] });
  f.say('在吗', { quoteMessageId: first.messageId });
  const request = f.freeze(f.close().operationId!);
  assert.deepEqual(
    [request.writer, request.writerProfile, request.naturalWriter, request.writerMemes],
    ['v8', true, true, undefined],
  );
  assert.deepEqual(request.scope, {
    worldId: f.player.world_id,
    conversationId: f.groupId,
    characterId: JOJO,
  });
  const { kind, name, members } = request.conversation!;
  assert.deepEqual([kind, name, members.map((m) => m.id)], ['group', '周末小队', [WEI, JOJO, JIMI]]);
  assert.equal(members[1]!.name, request.character.name, 'her own name is the one her lines are signed with');
  assert.ok(members.every((m) => m.name.length > 0));
  assert.deepEqual(
    request.messages.map((m) => [m.text, m.mentionedCharacterIds, m.replyTo?.text]),
    [
      ['大家好', [JOJO], undefined],
      ['在吗', undefined, '大家好'],
    ],
  );
  assert.ok(!JSON.stringify(request).includes('私聊的话') && !JSON.stringify(request).includes(own.conversationId));
  for (const key of ['relationshipContext', 'sceneContext', 'opening']) assert.ok(!(key in request), key);
});

test('the members of a group count as mentioned for the cast: their shared story loads with nobody named; in private it does not', (t) => {
  const f = setup(t);
  const { store, clock } = f;
  const story = (title: string, start: string, participants: string[]) => ({
    title,
    summary: `${title}的经过`,
    details: '',
    period: { start, end: '' },
    participants,
    boundary: '',
    overrides: [],
  });
  const PAIR = '海边合照';
  const { revision } = saveDraft(store, clock.now(), readDraft(store).revision, {
    schema: 2,
    world: { background: '同一家公司的练习生。' },
    characters: Object.entries({ [WEI]: '魏瓜瓜', [JOJO]: '乔乔', [JIMI]: '陈几米' }).map(([characterId, name]) => ({
      characterId,
      identity: { oneLiner: `${name}，练习生`, names: [{ text: name }], aliases: [], selfConcept: '', prototype: null },
      profile: '',
      personality: '',
      speech: { catchphrases: [], samples: [], avoid: [] },
      experiences: [],
      performance: '',
      hidden: [],
      unmapped: '',
    })),
    people: [],
    ratings: {},
    directions: [],
    groups: [],
    // The two latest lived stories are in every reply; the older two only when they are relevant.
    stories: [
      story(PAIR, '2024-01', [JOJO, JIMI]),
      story('独自搬家', '2024-02', [JOJO]),
      story('第一次试镜', '2026-01', [JOJO]),
      story('拿到新吉他', '2026-02', [JOJO]),
    ],
    memes: [],
  });
  publishDraft(store, clock.now(), revision);
  Object.assign(store, { castContext: true });
  // The private chat selects its cast per reply too.
  writeWriter(store, clock.now(), 'owner', 'v8p');
  writeNaturalWriter(store, clock.now(), 'owner', true);
  const TEXT = '你们俩最近怎么样';
  const recent = ['第一次试镜', '拿到新吉他'];
  /** The titles frozen with the request, and those its draft prints. */
  const titles = (request: TextGenerationRequest) =>
    [
      request.cast!.view.stories,
      JSON.parse(writerDraftMessages(request, 'deepseek')[1]!.content).castDynamic.stories as { title: string }[],
    ].map((stories) => stories.map(({ title }) => title));

  const { turns } = f.application;
  turns.addBubble(f.player, { requestId: 'private', characterId: JOJO, text: TEXT, ipHash: 'a'.repeat(64) });
  f.advance(TURN_QUIET_MS);
  turns.pass();
  const own = f.freeze(turns.view(f.player, JOJO).operationId!);
  f.end(own.jobId);
  assert.equal(own.naturalWriter, true);
  assert.deepEqual(titles(own), [recent, recent]);

  f.say(TEXT, { mentions: [JOJO] });
  const request = f.freeze(f.close().operationId!);
  assert.equal(request.scope.characterId, JOJO);
  const shared = [PAIR, ...recent];
  assert.deepEqual(titles(request), [shared, shared]);

  // Only the current members count: once the other one of the pair has left, nothing makes their story relevant.
  f.end(request.jobId);
  f.application.groups.removeMember(f.player, f.groupId, JIMI);
  f.say(TEXT, { mentions: [JOJO] });
  assert.deepEqual(titles(f.freeze(f.close().operationId!)), [recent, recent]);
});

test('a turn waits with its bubbles stored, and is refused when the group cannot answer or the flag leaves the player out', (t) => {
  const f = setup(t);
  f.say('在吗');
  f.offline(WEI);
  f.offline(JOJO);
  const refused = f.close();
  assert.deepEqual(
    [refused.state, refused.errorCode, refused.characterId],
    ['refused', 'GROUP_CHAT_NEEDS_MEMBERS', null],
  );
  assert.throws(() => f.say('还在吗'), code('GROUP_CHAT_NEEDS_MEMBERS'));
  assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM web_operations')!.n, 0, 'nothing was admitted');

  const g = setup(t);
  g.say('在吗');
  Object.assign(g.store, { groupChat: undefined });
  g.advance(TURN_QUIET_MS);
  g.turns.pass();
  Object.assign(g.store, { groupChat: 'all' });
  const stopped = g.turns.viewGroup(g.player, g.groupId);
  assert.deepEqual([stopped.state, stopped.errorCode], ['refused', 'NOT_FOUND']);
  assert.equal(g.store.get<{ n: number }>('SELECT count(*) n FROM web_operations')!.n, 0);
});

test('a visitor and another player cannot speak or look; a group nobody spoke in is deleted without a conversation', (t) => {
  const f = setup(t);
  const guest = f.visitor(),
    other = f.visitor('b@example.com');
  const send = (who: typeof guest) => () =>
    f.turns.addGroupBubble(who, { requestId: 'x', groupId: f.groupId, text: '在吗', ipHash: 'a'.repeat(64) });
  assert.throws(send(guest), code('PLAYER_LOGIN_REQUIRED'));
  assert.throws(send(other), code('NOT_FOUND'));
  assert.throws(() => f.turns.viewGroup(other, f.groupId), code('NOT_FOUND'));
  assert.equal(f.store.get<{ n: number }>("SELECT count(*) n FROM conversations WHERE kind='group'")!.n, 0);
  assert.deepEqual(f.application.groups.delete(f.player, f.groupId), { deleted: true });
});

test('a group is not deleted while a member is replying; afterwards it goes with everything said in it', (t) => {
  const f = setup(t);
  f.say('在吗');
  const { operationId } = f.close();
  assert.throws(() => f.application.groups.delete(f.player, f.groupId), code('CONVERSATION_DELETE_BUSY'));
  assert.equal(f.application.groups.list(f.player).groups.length, 1);
  f.end(operationId!);
  f.application.groups.delete(f.player, f.groupId);
  for (const table of ['messages', 'web_turn_bubbles', 'participants', 'contacts'])
    assert.equal(
      f.store.get<{ n: number }>(`SELECT count(*) n FROM ${table} WHERE conversation_id=?`, f.groupId)!.n,
      0,
      table,
    );
  assert.throws(() => f.application.history(f.player as never, f.groupId, null), code('NOT_FOUND'));
});

test('one reply at a time for a player: the private chat waits for the group, and the group for the private chat', (t) => {
  const f = setup(t);
  const queue = new WebStageQueue(f.store, f.clock, randomUUID);
  const { turns } = f.application;
  const privately = (requestId: string) =>
    turns.addBubble(f.player, { requestId, characterId: WEI, text: '在吗', ipHash: 'a'.repeat(64) });
  const claims = (): (string | undefined)[] => {
    const coordinator = queue.acquireCoordinator('test');
    const claimed = [queue.claimText(coordinator, 'one'), queue.claimText(coordinator, 'two')];
    queue.releaseCoordinator(coordinator);
    return claimed.map((claim) => claim?.conversationId);
  };
  const next = () => {
    f.end(f.store.get<{ id: string }>("SELECT id FROM web_operations WHERE status='text_running'")!.id);
    // The batch that waited for the whole group turn closes once that turn has ended.
    turns.pass();
    return claims();
  };
  f.say('先问群里');
  f.advance(1);
  const own = privately('p1').conversationId;
  f.close();
  assert.deepEqual(claims(), [f.groupId, undefined]);
  assert.deepEqual(next(), [own, undefined]);
  f.say('再问群里');
  f.close();
  assert.deepEqual(claims(), [undefined, undefined]);
  assert.deepEqual(next(), [f.groupId, undefined]);
});

test('members change between the bubble and the answer: the added one can be picked, the removed one cannot', (t) => {
  const f = setup(t);
  const { groups } = f.application;
  const pair = groups.create(f.player, { requestId: 'pair', name: undefined, characterIds: [WEI, JOJO] }).group.groupId;
  const say = (text: string, mentions: string[] = []) =>
    f.turns.addGroupBubble(f.player, {
      requestId: randomUUID(),
      groupId: pair,
      text,
      mentions,
      ipHash: 'a'.repeat(64),
    });
  const close = () => {
    f.advance(TURN_QUIET_MS);
    f.turns.pass();
    return f.turns.viewGroup(f.player, pair);
  };
  const members = (request: TextGenerationRequest) => request.conversation!.members.map((member) => member.id);
  say('在吗');
  groups.addMember(f.player, pair, JIMI);
  const added = close();
  assert.equal(added.characterId, JIMI, 'the turn is picked among the members of the moment it closes');
  assert.deepEqual(members(f.freeze(added.operationId!)), [WEI, JOJO, JIMI]);
  f.end(added.operationId!);

  say('小吉呢', [JIMI, JOJO]);
  groups.removeMember(f.player, pair, JIMI);
  const next = close();
  assert.equal(next.characterId, JOJO, 'mentioned, then removed: passed over');
  // Removed after she was picked: her answer is finished, and in its request she is still one of the members.
  groups.addMember(f.player, pair, JIMI);
  groups.removeMember(f.player, pair, JOJO);
  const request = f.freeze(next.operationId!);
  assert.deepEqual(members(request), [WEI, JIMI, JOJO]);
  assert.equal(request.conversation!.members[2]!.name, request.character.name);
  f.end(next.operationId!);
  assert.throws(() => say('还在吗', [JOJO]), code('GROUP_MENTION_INVALID'));
});

test('the history carries the removals, each on exactly one page', (t) => {
  const f = setup(t);
  const { application, player, groupId } = f;
  const { groups } = application;
  const read = (before: number | null = null) =>
    application.history(player as never, groupId, before) as WebProviderGroupHistory;
  const kick = (characterId: string) => {
    groups.removeMember(player, groupId, characterId);
    f.advance(1);
  };
  kick(JIMI);
  const silent = read();
  assert.deepEqual([silent.messages, silent.before, silent.hasMore], [[], null, false], 'nobody has spoken yet');
  assert.deepEqual(JSON.parse(JSON.stringify(silent.events)), [
    { seq: 1, kind: 'member-removed', characterId: JIMI, createdAt: f.clock.now() - 1 },
  ]);

  // 60 bubbles, twelve turns that end without an answer; a removal after the fifth and after the last.
  for (let i = 1; i <= 60; i++) {
    const { turn } = f.say(String(i));
    if (turn.operationId) f.end(turn.operationId);
    f.advance(1);
    if (i === 5 || i === 60) {
      groups.addMember(player, groupId, JIMI);
      kick(JIMI);
    }
  }
  const newest = read();
  assert.deepEqual([newest.messages.length, newest.hasMore], [50, true]);
  assert.deepEqual(newest.messages[0]!.text, '11');
  const first = f.store.get<{ seq: number }>('SELECT seq FROM messages WHERE id=?', newest.messages[0]!.messageId)!.seq;
  const oldest = read(first);
  assert.deepEqual([oldest.messages.length, oldest.hasMore], [10, false]);
  assert.deepEqual(
    [newest, oldest].map((page) => page.events.map((event) => event.seq)),
    [[3], [1, 2]],
  );
  const [, second] = oldest.events;
  assert.ok(oldest.messages[4]!.createdAt < second!.createdAt && second!.createdAt < oldest.messages[5]!.createdAt);

  const other = f.visitor('b@example.com');
  assert.throws(() => application.history(other as never, groupId, null), code('NOT_FOUND'));
  assert.throws(() => groups.events(other, groupId, 0, 9e15), code('NOT_FOUND'));
});

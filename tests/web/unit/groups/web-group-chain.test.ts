import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { CharacterTemplate } from '../../../../packages/contracts/index.ts';
import type { WebProviderGroupHistory } from '../../../../packages/contracts/web-provider.ts';
import { WebStageQueue } from '../../../../apps/server/admission/web-stage-queue.ts';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import { writerTeammates } from '../../../../apps/server/generation/writer-roster.ts';
import { writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import { writerDraftMessages } from '../../../../apps/server/generation/writer-v8.ts';
import { WebGroupChain } from '../../../../apps/server/groups/web-group-chain.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { TURN_MAX_BUBBLES, TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import { clearCharacterFromGroups } from '../../../../apps/server/characters/web-conversation-deletion.ts';
import { CAST, groupChatFixture, groupReplies } from '../../fixtures/group-chat.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';

/** The chain of a group turn, on the real pipeline with fake providers: who speaks, when, what each reads, and what ends it. */
const [WEI, JOJO, JIMI] = CAST;
const ipHash = 'a'.repeat(64);

/** The synthetic catalog with these 公开资料 lines, by character. */
function withFacts(facts: Record<string, string[]>) {
  const selection = syntheticSelection();
  for (const { characterId, template } of selection)
    if (facts[characterId]) (template as unknown as CharacterTemplate).publicFacts = facts[characterId];
  return selection;
}

function setup(
  t: TestContext,
  options: Parameters<typeof groupReplies>[1] = {},
  speakers = 3,
  facts: Record<string, string[]> = {},
) {
  const f = groupChatFixture(t, 'all', withFacts(facts));
  const { store, clock, application } = f;
  const player = f.player('a@example.com');
  const weights = Array.from({ length: speakers }, (_, index) => (index === speakers - 1 ? 100 : 0));
  const settings = (maxSpeakers: number, speakerWeights: number[]) =>
    writeGroupSettings(store, clock.now(), 'owner', { priceMultiplier: 2, maxSpeakers, speakerWeights });
  settings(speakers, weights);
  const groupId = application.groups.create(player, {
    requestId: 'group',
    name: '周末小队',
    characterIds: [WEI, JOJO, JIMI],
  }).group.groupId;
  const pipeline = groupReplies(f, options);
  const say = (text: string, mentions: string[] = []) =>
    application.turns.addGroupBubble(player, { requestId: randomUUID(), groupId, text, mentions, ipHash });
  /** The quiet period passes and the waiting bubbles close. */
  const close = () => {
    f.advance(TURN_QUIET_MS);
    application.turns.pass();
  };
  /** One reply through the pipeline, then the pass that moves the turn on. */
  const answer = async (running = application) => {
    const operationId = await pipeline.reply();
    running.turns.pass();
    return operationId;
  };
  const operations = () =>
    store.all<{ id: string; character_id: string; status: string; input_message_id: string }>(
      'SELECT id,character_id,status,input_message_id FROM web_operations ORDER BY admission_seq',
    );
  const turns = () =>
    store
      .all<{ state: string; end_code: string | null; superseded: number }>(
        'SELECT state,end_code,superseded FROM web_group_turns ORDER BY created_at',
      )
      .map((row) => [row.state, row.end_code, row.superseded]);
  const planned = () =>
    store.all<{ character_id: string; operation_id: string | null }>(
      `SELECT s.character_id,s.operation_id FROM web_group_turn_speakers s JOIN web_group_turns t ON t.id=s.turn_id
      ORDER BY t.created_at,s.position`,
    );
  const messages = () =>
    store.all<{ id: string; author_kind: string; author_id: string; body: string }>(
      'SELECT id,author_kind,author_id,body FROM messages WHERE conversation_id=? ORDER BY seq',
      groupId,
    );
  const view = () => application.turns.viewGroup(player, groupId);
  const history = () => application.history(player as never, groupId, null) as WebProviderGroupHistory;
  return {
    ...f,
    player,
    groupId,
    pipeline,
    settings,
    say,
    close,
    answer,
    operations,
    turns,
    planned,
    messages,
    view,
    history,
  };
}

test('speaker 2 is admitted only after speaker 1 has published, answers its last bubble and reads every reply before it', async (t) => {
  const f = setup(t);
  f.say('大家好');
  f.say('在吗', [JOJO]);
  f.close();
  assert.deepEqual(
    f.operations().map((op) => op.character_id),
    [JOJO],
    'only the first speaker is admitted; the mentioned one goes first',
  );
  f.application.turns.pass();
  assert.equal(f.operations().length, 1, 'nothing more while it is not published');
  const order = f.planned().map((speaker) => speaker.character_id);
  assert.deepEqual([...order].sort(), [...CAST].sort());

  await f.answer();
  assert.equal(f.operations().length, 2);
  // Between two speakers the page sees the turn going on, with the member who is next.
  assert.deepEqual([f.view().state, f.view().characterId], ['replying', order[1]]);
  await f.answer();
  await f.answer();
  assert.equal(await f.answer(), null, 'three speakers and no more');

  const said = f.messages();
  assert.deepEqual(
    said.map((m) => [m.author_kind, m.author_kind === 'player' ? m.body : m.author_id]),
    [['player', '大家好'], ['player', '在吗'], ...order.map((id) => ['character', id])],
  );
  // Each operation answers the published bubble before it (the first: the player's last one).
  assert.deepEqual(
    f.operations().map((op) => [op.character_id, op.status, op.input_message_id]),
    order.map((id, index) => [id, 'published', said[1 + index]!.id]),
  );
  assert.deepEqual(
    f.pipeline.written.map((request) => request.messages.map((m) => m.text)),
    order.map((_, index) => ['大家好', '在吗', ...order.slice(0, index).map((id) => `${id}接话`)]),
    "every speaker reads the player's bubbles and every earlier reply, each once",
  );
  assert.deepEqual(f.turns(), [['ended', 'done', 0]]);
  assert.equal(f.view().state, 'idle');
});

test('a turn is paid once: later speakers charge no points, and every provider call still reserves and settles budget', async (t) => {
  const paid = async (speakers: number) => {
    const f = setup(t, {}, speakers);
    f.say('在吗');
    f.close();
    for (let i = 0; i < speakers; i++) assert.ok(await f.answer());
    return {
      balance: f.store.get<{ balance: number }>('SELECT balance FROM web_points_balance')?.balance,
      events: f.store
        .all<{ source: string; reason: string | null; delta: number }>(
          "SELECT source,reason,delta FROM web_points_events WHERE source IN ('spend','refund') ORDER BY id",
        )
        .map((row) => [row.source, row.reason, row.delta]),
      reservations: f.pipeline.budget.entries.size,
      unsettled: [...f.pipeline.budget.entries.values()].filter((entry) => !entry.settled).length,
    };
  };
  const one = await paid(1),
    three = await paid(3);
  assert.deepEqual([three.balance, three.events], [one.balance, one.events]);
  assert.equal(one.events.length > 0, true, 'the turn costs something');
  // Writer, guard and speech: three reservations per speaker, all settled.
  assert.deepEqual([one.reservations, three.reservations, one.unsettled, three.unsettled], [3, 9, 0, 0]);
});

test('a group turn counts as 2 replies of the daily cap, however many characters speak', async (t) => {
  const f = setup(t);
  // An unlimited entitlement pays nothing, so the daily cap is what guards it: four replies a day here.
  Object.assign(f.store, { dailyReplyLimit: 4 });
  f.store.run(
    "INSERT INTO web_entitlements(id,principal_id,source,kind,starts_at,created_at) VALUES ('e',?,'admin','unlimited',?,?)",
    f.player.principalId,
    f.clock.now(),
    f.clock.now(),
  );
  const turn = async () => {
    f.say('在吗');
    f.close();
    for (let i = 0; i < 3; i++) await f.answer();
    return f.view();
  };
  assert.equal((await turn()).state, 'idle');
  assert.equal((await turn()).state, 'idle', 'the three replies of the first turn counted 2');
  assert.throws(() => f.say('还在吗'), { code: 'WEB_DAILY_LIMIT_REACHED' });
  assert.equal(f.operations().length, 6);
});

test('a member the player names or quotes answers first, and whoever just spoke waits', async (t) => {
  const f = setup(t, {}, 1);
  const name = writerTeammates(f.store, '', f.clock.now()).find((mate) => mate.characterId === JIMI)!.card.name;
  const picked = () => f.planned().at(-1)!.character_id;
  f.say(`${name}在吗`);
  f.close();
  assert.equal(picked(), JIMI);
  await f.answer();
  f.application.turns.addGroupBubble(f.player, {
    requestId: 'quote',
    groupId: f.groupId,
    text: '这句',
    quoteMessageId: f.messages().at(-1)!.id,
    ipHash,
  });
  f.close();
  assert.equal(picked(), JIMI, 'quoted: she answers although she just spoke');
  await f.answer();
  f.say('嗯');
  f.close();
  assert.notEqual(picked(), JIMI, 'nothing points at her: someone else');
});

test('a member whose 公开资料 the turn asks about answers first; a turn without such words is drawn as before', (t) => {
  let seed = '';
  const picker = (facts: Record<string, string[]>) => {
    const { store, clock, application, player } = groupChatFixture(t, 'all', withFacts(facts));
    writeGroupSettings(store, clock.now(), 'owner', {
      priceMultiplier: 2,
      maxSpeakers: 3,
      speakerWeights: [0, 0, 100],
    });
    const actor = player('a@example.com');
    const { groupId } = application.groups.create(actor, {
      requestId: 'group',
      name: '小队',
      characterIds: [...CAST],
    }).group;
    const chain = new WebGroupChain(store, clock, application.admission, application.groups, () => seed);
    return (body: string) =>
      chain.pick(actor, groupId, [{ message_id: 'new', body, mentioned_ids_json: null, quote_message_id: null }]).order;
  };
  const known = picker({
    [WEI]: ['老家在成都', '最喜欢蓝色', '在追庆余年'],
    [JOJO]: ['养了一只叫拿铁的猫', '周末爱打羽毛球'],
  });
  const plain = picker({});
  const plainFirst = new Set<string>();
  for (let index = 0; index < 40; index++) {
    seed = `seed-${index}`;
    plainFirst.add(plain('你家猫叫什么')[0]!);
    assert.equal(known('你家猫叫什么')[0], JOJO, 'one character, but an animal');
    assert.equal(known('有人打羽毛球吗')[0], JOJO, 'a word inside a phrase');
    assert.equal(known('成都好玩吗')[0], WEI);
    // 喜欢 and 一只 say nothing about a line, and 打, 铁 and 年 are single characters that are no animal.
    for (const text of ['大家好', '今天好累', '我好喜欢你们', '画了一只恐龙', '打车回来的', '坐地铁回家', '今年好快'])
      assert.deepEqual(known(text), plain(text), text);
  }
  assert.deepEqual([...plainFirst].sort(), [...CAST].sort(), 'without the lines the seed decides who answers first');
});

test('a short question right after a reply goes back to its speaker, unless it points at someone else', async (t) => {
  const f = setup(t, {}, 1);
  const picked = () => f.planned().at(-1)!.character_id;
  f.say('在吗', [JIMI]);
  f.close();
  await f.answer();
  f.say('谁不戴啊?');
  f.close();
  assert.equal(picked(), JIMI, 'a follow-up');
  await f.answer();
  f.say('谁不戴啊?', [JOJO]);
  f.close();
  assert.equal(picked(), JOJO, 'a mention');
  await f.answer();
  const name = writerTeammates(f.store, '', f.clock.now()).find((mate) => mate.characterId === WEI)!.card.name;
  f.say(`${name}戴吗?`);
  f.close();
  assert.equal(picked(), WEI, 'a name');
  await f.answer();
  f.say('我也不戴');
  f.close();
  assert.equal(f.operations().length, 5);
  assert.notEqual(picked(), WEI, 'a statement');
});

test('a follow-up to a turn of several speakers goes to the one it asks, not always to the last', async (t) => {
  const lines: Record<string, string> = { [JIMI]: '我不戴帽子', [JOJO]: '刚吃完火锅' };
  const f = setup(
    t,
    { fixes: (characterId) => [{ index: 0, reason: 'incoherent_reply', text: lines[characterId] ?? '嗯嗯' }] },
    2,
    { [JOJO]: ['从小学钢琴'], [WEI]: ['从小学钢琴', '周末爱打羽毛球'] },
  );
  let seed = '';
  const chain = new WebGroupChain(f.store, f.clock, f.application.admission, f.application.groups, () => seed);
  const first = (body: string, id: string) => {
    const picked = new Set<string>();
    for (let index = 0; index < 40; index++) {
      seed = `seed-${index}`;
      const bubble = { message_id: id, body, mentioned_ids_json: null, quote_message_id: null };
      picked.add(chain.pick(f.player, f.groupId, [bubble]).order[0]!);
    }
    return [...picked];
  };
  f.say('在吗', [JIMI, JOJO]);
  f.close();
  await f.answer();
  await f.answer();
  f.say('诶');
  const { id } = f.messages().at(-1)!;
  assert.deepEqual(
    f.messages().map((message) => message.body),
    ['在吗', lines[JIMI], lines[JOJO], '诶'],
  );
  assert.deepEqual(first('谁不戴啊?', id), [JIMI], 'the first speaker said it');
  assert.deepEqual(first('哪家火锅?', id), [JOJO], 'the last speaker said it');
  assert.deepEqual(first('为什么呀', id), [JOJO], 'both were mentioned: the last');
  f.close();
  await f.answer();
  await f.answer();
  // Only one of the two was asked.
  f.say('在吗', [JIMI]);
  f.close();
  await f.answer();
  await f.answer();
  f.say('诶');
  const last = f.messages().slice(-3);
  assert.equal(last[0]!.author_id, JIMI);
  assert.notEqual(last[1]!.author_id, JIMI);
  const other = last[1]!.author_id;
  assert.deepEqual(first('为什么呀', last[2]!.id), [JIMI], 'the one mentioned');
  assert.deepEqual(first('钢琴难吗', last[2]!.id), [other], 'the 公开资料 are of the other one who replied');
});

test('a question asked while the second reply is still being written follows the first one', async (t) => {
  // Runs while a reply's writer call is out.
  let during: (() => void) | undefined;
  const lost = () => {
    during?.();
    during = undefined;
    return false;
  };
  const f = setup(t, { lost }, 2);
  f.say('在吗', [JIMI, JOJO]);
  f.close();
  await f.answer();
  during = () => f.say('为什么呀');
  await f.answer();
  assert.deepEqual(
    f.messages().map((message) => message.author_id),
    [f.messages()[0]!.author_id, JIMI, f.messages()[0]!.author_id, JOJO],
  );
  f.close();
  assert.equal(f.planned().at(-2)!.character_id, JIMI);
});

test("a short question about another member's 公开资料 is no follow-up; one about the last speaker's own, or a removed member's, is", async (t) => {
  const f = setup(t, {}, 1, {
    [JOJO]: ['养了一只叫拿铁的猫', '周末爱打羽毛球'],
    [JIMI]: ['周末爱打羽毛球'],
    [WEI]: ['从小学钢琴'],
  });
  let seed = '';
  const chain = new WebGroupChain(f.store, f.clock, f.application.admission, f.application.groups, () => seed);
  /** Right after `speaker`'s reply: everyone who answers a text first, over many seeds. */
  const after = async (speaker: string) => {
    f.say('在吗', [speaker]);
    f.close();
    await f.answer();
    f.say('诶');
    const { id } = f.messages().at(-1)!;
    return (body: string) => {
      const first = new Set<string>();
      for (let index = 0; index < 40; index++) {
        seed = `seed-${index}`;
        const bubble = { message_id: id, body, mentioned_ids_json: null, quote_message_id: null };
        first.add(chain.pick(f.player, f.groupId, [bubble]).order[0]!);
      }
      return [...first];
    };
  };
  const afterJojo = await after(JOJO);
  assert.deepEqual(afterJojo('你家猫叫什么'), [JOJO], 'her own');
  f.close();
  await f.answer();
  const afterJimi = await after(JIMI);
  assert.deepEqual(afterJimi('谁不戴啊?'), [JIMI], 'no such word');
  assert.deepEqual(afterJimi('你家猫叫什么'), [JOJO], "another member's");
  assert.deepEqual(afterJimi('羽毛球好玩吗'), [JIMI], 'both have it: the one who just spoke');
  assert.deepEqual(afterJimi('钢琴难吗'), [WEI]);
  f.application.groups.removeMember(f.player, f.groupId, WEI);
  assert.deepEqual(afterJimi('钢琴难吗'), [JIMI], 'the one who has it is no longer in the group');
});

test('a word the segmenter cuts into single characters still points at the member whose 公开资料 has it', async (t) => {
  const f = setup(t, {}, 1, {
    [JOJO]: ['养了一只叫拿铁的猫', '还有一只叫豆豆的狗', '家里的鸟叫球球'],
    [WEI]: ['在学尤克里里', '准备考研', '打算考雅思'],
  });
  let seed = '';
  const chain = new WebGroupChain(f.store, f.clock, f.application.admission, f.application.groups, () => seed);
  f.say('在吗', [JIMI]);
  f.close();
  await f.answer();
  f.say('诶');
  const { id } = f.messages().at(-1)!;
  const first = (body: string) => {
    const picked = new Set<string>();
    for (let index = 0; index < 40; index++) {
      seed = `seed-${index}`;
      const bubble = { message_id: id, body, mentioned_ids_json: null, quote_message_id: null };
      picked.add(chain.pick(f.player, f.groupId, [bubble]).order[0]!);
    }
    return [...picked];
  };
  assert.deepEqual(first('豆豆今天乖吗'), [JOJO]);
  assert.deepEqual(first('你的尤克里里呢'), [WEI]);
  assert.deepEqual(first('球球今天乖吗'), [JOJO], 'one character twice');
  assert.deepEqual(first('拿铁今天乖吗'), [JOJO], 'a name between 叫 and 的');
  assert.deepEqual(first('考研难吗'), [WEI]);
  assert.deepEqual(first('雅思难吗'), [WEI], 'the word after a one-character verb');
  assert.deepEqual(first('考雅思难吗'), [WEI], 'and with it');
  assert.deepEqual(first('谁不戴啊?'), [JIMI], 'no such word: still a follow-up');
});

test('a short question that does not come right after the last reply is no follow-up to it', async (t) => {
  // Runs while a reply's writer call is out.
  let during: (() => void) | undefined;
  const lost = () => {
    during?.();
    during = undefined;
    return false;
  };
  const f = setup(t, { lost }, 1);
  const picked = () => f.planned().at(-1)!.character_id;
  f.say('在吗', [JIMI]);
  f.close();
  during = () => {
    f.say('谁不戴啊?');
    f.close();
  };
  await f.answer();
  assert.deepEqual(
    f.messages().map((message) => message.author_id === JIMI),
    [false, false, true],
    'the reply arrives after the question',
  );
  assert.equal(f.operations().length, 2);
  assert.notEqual(picked(), JIMI, 'the question was asked before the reply');
  // Each new bubble skips a speaker whose call is not sent yet, so the player's own unanswered bubble comes before the question.
  for (const text of ['我也不戴', '谁不戴啊?']) {
    f.say(text);
    await f.answer();
    f.close();
  }
  assert.equal(f.messages().at(-2)!.body, '我也不戴');
  assert.equal(f.operations().length, 4);
  assert.notEqual(picked(), JIMI, 'the question follows an unanswered bubble');
});

test('a restart in the middle of a turn neither repeats a speaker nor loses one, and never picks again', async (t) => {
  const f = setup(t);
  f.say('在吗');
  f.close();
  const order = f.planned().map((speaker) => speaker.character_id);
  await f.pipeline.reply();
  // The first reply is published and nothing has moved the turn yet. The owner's numbers change too.
  f.settings(1, [100]);
  const second = f.restart();
  assert.equal(second.turns.pass(), 0);
  second.turns.pass();
  assert.equal(f.operations().length, 2, 'the second speaker, once');
  // Restarted again while that one only waits in the queue.
  const third = f.restart();
  third.turns.pass();
  assert.equal(f.operations().length, 2);
  await f.answer(third);
  await f.answer(third);
  assert.equal(await f.answer(third), null);
  assert.deepEqual(
    f.operations().map((op) => [op.character_id, op.status]),
    order.map((id) => [id, 'published']),
  );
  assert.deepEqual(f.turns(), [['ended', 'done', 0]]);
});

test('the safety stop: a first reply the guard rewrote for a safety reason ends the turn; nothing else does', async (t) => {
  const fix = (reason: string) => [{ index: 0, reason, text: '先照顾好自己' }];
  for (const reason of ['distress', 'hidden_setting', 'other_conversation', 'denied_ai']) {
    const f = setup(t, { fixes: () => fix(reason) });
    f.say('在吗');
    f.close();
    await f.answer();
    assert.equal(await f.answer(), null, reason);
    assert.deepEqual([f.operations().length, f.turns()], [1, [['ended', 'safety', 0]]], reason);
  }
  // Another reason is not about safety; and only the first speaker's reply counts.
  let first: string | undefined;
  const f = setup(t, {
    fixes: (characterId) => fix((first ??= characterId) === characterId ? 'confused_own_name' : 'distress'),
  });
  f.say('在吗');
  f.close();
  for (let i = 0; i < 3; i++) assert.ok(await f.answer());
  assert.deepEqual(f.turns(), [['ended', 'done', 0]]);
});

test('distress: a first reply whose record says the player is in distress ends the turn, rewritten or not', async (t) => {
  const run = async (options: Parameters<typeof groupReplies>[1], replies: number) => {
    const f = setup(t, options);
    f.say('在吗');
    f.close();
    for (let i = 0; i < replies; i++) assert.ok(await f.answer());
    assert.equal(await f.answer(), null);
    return f.turns();
  };
  // The reply is published as written: the player's words alone end the turn.
  assert.deepEqual(await run({ distress: () => true }, 1), [['ended', 'safety', 0]]);
  assert.deepEqual(await run({ distress: () => true, singleCall: true }, 1), [['ended', 'safety', 0]]);
  assert.deepEqual(await run({ distress: () => false }, 3), [['ended', 'done', 0]]);
  // Only the first speaker's record counts, as with the rewrites.
  let first: string | undefined;
  assert.deepEqual(await run({ distress: (id) => (first ??= id) !== id }, 3), [['ended', 'done', 0]]);
});

test('the player speaks again: speakers not started are skipped, the reply being written arrives without autoplay', async (t) => {
  // The player says more while the second speaker's writer call is out.
  let interrupt: (() => void) | undefined;
  const f = setup(t, {
    lost: () => {
      const speak = interrupt;
      interrupt = undefined;
      speak?.();
      return false;
    },
  });
  f.say('在吗');
  f.close();
  await f.answer();
  const [, second, third] = f.planned().map((speaker) => speaker.character_id);
  interrupt = () => {
    f.say('算了，问别的');
    assert.equal(f.view().characterId, second);
    f.close();
    assert.equal(f.operations().length, 2, 'the new bubble waits for the reply being written');
  };
  await f.answer();
  assert.deepEqual(f.turns()[0], ['ended', 'superseded', 1]);
  assert.deepEqual(
    [f.planned()[2]!.character_id, f.planned()[2]!.operation_id],
    [third, null],
    'the third speaker is skipped',
  );
  // The reply posted, quietly; the one before it was not quiet.
  const replies = f.history().messages.filter((message) => message.author === 'character');
  assert.deepEqual(
    replies.map((message) => [message.characterId, message.autoplay]),
    [
      [f.planned()[0]!.character_id, undefined],
      [second, false],
    ],
  );
  // The same pass closed the player's new bubble into a turn of its own.
  assert.equal(f.turns().length, 2);
});

test('the player speaks between two speakers: nobody else from the old turn is admitted', async (t) => {
  const f = setup(t);
  f.say('在吗');
  f.close();
  await f.pipeline.reply();
  f.say('等一下');
  f.application.turns.pass();
  assert.deepEqual([f.operations().length, f.turns()], [1, [['ended', 'superseded', 1]]]);
  assert.equal(f.history().messages.filter((message) => message.autoplay === false).length, 0);
});

test('a speaker who fails ends the turn there; a lost call is not made again', async (t) => {
  for (const failing of [0, 1]) {
    let calls = 0;
    const f = setup(t, { lost: () => calls++ === failing });
    f.say('在吗');
    f.close();
    for (let i = 0; i < failing; i++) await f.answer();
    await assert.rejects(f.pipeline.reply(), { code: 'TEXT_NETWORK_ERROR' });
    // The lease of the lost call runs out and the executor ends the reply, as the alarm would.
    f.advance(WEB_LIMITS.coordinatorLeaseMs + WEB_LIMITS.textLeaseMs + 1);
    for (let pass = 0; pass < 2; pass++) {
      const executor = new WebProviderExecutor(f.store, f.clock, f.pipeline.runner, {
        hold: () => {},
        settled: async () => {},
      });
      executor.managedPass('test');
      await executor.close();
      f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
    }
    f.application.turns.pass();
    assert.deepEqual(
      f.operations().map((op) => op.status),
      [...Array<string>(failing).fill('published'), 'failed'],
    );
    assert.deepEqual(f.turns(), [['ended', 'failed', 0]]);
    assert.equal(calls, failing + 1, 'no call is made twice');
    assert.equal(await f.pipeline.reply(), null);
  }
});

test('a private message waits for the whole group turn, and is answered after it', async (t) => {
  const f = setup(t);
  const { turns } = f.application;
  f.say('先问群里');
  f.close();
  const privately = () => turns.view(f.player, WEI).state;
  turns.addBubble(f.player, { requestId: 'private', characterId: WEI, text: '私下问', ipHash });
  f.close();
  assert.equal(privately(), 'collecting', 'the first speaker is replying');
  await f.pipeline.reply();
  // Published and not moved on yet: still nothing for the private chat.
  f.advance(TURN_QUIET_MS);
  turns.pass();
  assert.equal(privately(), 'collecting');
  await f.answer();
  f.advance(TURN_QUIET_MS);
  turns.pass();
  assert.equal(privately(), 'collecting', 'the last speaker is replying');
  await f.answer();
  f.advance(TURN_QUIET_MS);
  turns.pass();
  assert.equal(privately(), 'replying');
  assert.equal(f.operations().length, 4);
  // The order the replies were claimed in: the three of the group, then the private one.
  assert.equal(f.operations()[3]!.character_id, WEI);
});

test('a direct send or a chat reset is refused while a group turn runs, and taken once its last reply is out', async (t) => {
  const f = setup(t, {}, 2);
  const send = (requestId: string) => () =>
    f.application.admission.admit({
      principalId: f.player.principalId,
      requestId,
      characterId: WEI,
      text: '直接发',
      ipHash,
    });
  f.say('在吗');
  f.close();
  assert.throws(send('running'), { code: 'WEB_USER_QUEUE_FULL' });
  await f.pipeline.reply();
  assert.throws(send('between'), { code: 'WEB_USER_QUEUE_FULL' }, 'a speaker is still to come');
  f.application.turns.pass();
  await f.pipeline.reply();
  // Nothing has ended the turn yet, and nothing is left of it.
  assert.doesNotThrow(send('after'));
});

test('a turn waiting to move on is due at once, and not while its reply is being written', async (t) => {
  const f = setup(t);
  const { turns } = f.application;
  f.say('在吗');
  f.close();
  assert.equal(turns.nextDue(), null, 'the executor wakes the alarm when the stage ends');
  const queue = new WebStageQueue(f.store, f.clock, randomUUID);
  await f.pipeline.reply();
  assert.equal(turns.nextDue(), f.clock.now());
  turns.pass();
  const lease = queue.acquireCoordinator('again');
  assert.ok(queue.claimText(lease, 'text-worker'), 'the next speaker is claimable');
});

test('members removed while a turn runs: a removed speaker is passed over, too few members end the turn', async (t) => {
  const f = setup(t);
  f.say('在吗');
  f.close();
  const [, second, third] = f.planned().map((speaker) => speaker.character_id);
  f.application.groups.removeMember(f.player, f.groupId, second!);
  await f.answer();
  assert.equal(f.operations()[1]!.character_id, third);

  const g = setup(t);
  g.say('在吗');
  g.close();
  // A group keeps two members, so too few is when the others are offline.
  for (const speaker of g.planned().slice(1))
    g.store.run('DELETE FROM web_character_catalog WHERE character_id=?', speaker.character_id);
  await g.answer();
  assert.deepEqual([g.operations().length, g.turns()], [1, [['ended', 'members', 0]]]);
});

test('after a kick the next request tells it in its place, the lines of the removed member stay, and it never speaks again', async (t) => {
  const f = setup(t);
  /** The history as the last draft call carried it: who, and what. */
  const told = () =>
    (
      JSON.parse(writerDraftMessages(f.pipeline.written.at(-1)!)[1]!.content).messages as {
        authorKind: string;
        text: string;
      }[]
    ).map((line) => [line.authorKind, line.text]);
  const name = (characterId: string) =>
    f.store.get<{ name: string }>(
      "SELECT json_extract(config_json,'$.name') name FROM character_templates WHERE id=?",
      characterId,
    )!.name;
  f.say('大家好');
  f.close();
  for (let i = 0; i < 3; i++) await f.answer();
  assert.ok(!('groupEvents' in f.pipeline.written.at(-1)!), 'a group nothing happened in has no such key');
  const before = told();
  const [first, second, third] = f.planned().map((speaker) => speaker.character_id) as [string, string, string];

  f.advance(1);
  f.application.groups.removeMember(f.player, f.groupId, first);
  f.advance(1);
  f.say('在吗');
  f.close();
  for (let i = 0; i < 2; i++) assert.ok(await f.answer());
  assert.equal(await f.answer(), null, 'the two who are left answered');
  const [again, last] = f.planned().slice(3);
  assert.deepEqual([again!.character_id, last!.character_id].sort(), [second, third].sort());
  assert.deepEqual(told(), [
    ...before,
    ['character', `${third}接话`],
    ['system', `你把${name(first)}踢出了群聊`],
    ['player', '在吗'],
    ['character', `${again!.character_id}接话`],
  ]);
  assert.ok(before.some(([, text]) => text === `${first}接话`));

  // Another group of the same player knows nothing of it.
  const { groupId } = f.application.groups.create(f.player, {
    requestId: 'other',
    name: undefined,
    characterIds: [...CAST],
  }).group;
  f.application.turns.addGroupBubble(f.player, { requestId: 'elsewhere', groupId, text: '新群', mentions: [], ipHash });
  f.close();
  await f.answer();
  assert.deepEqual(told(), [['player', '新群']]);
});

test('renames and kicks reach the next request in the order they happened, each in its place', async (t) => {
  const f = setup(t, {}, 1);
  const { groups } = f.application;
  f.say('大家好');
  f.close();
  await f.answer();
  f.advance(1);
  groups.rename(f.player, f.groupId, '一');
  // In the same millisecond the group's own sequence keeps the order.
  groups.removeMember(f.player, f.groupId, JIMI);
  groups.rename(f.player, f.groupId, '二');
  f.advance(1);
  f.say('在吗');
  f.close();
  await f.answer();
  const request = f.pipeline.written.at(-1)!;
  assert.equal(request.conversation!.name, '二');
  const kicked = f.store.get<{ name: string }>(
    "SELECT json_extract(config_json,'$.name') name FROM character_templates WHERE id=?",
    JIMI,
  )!.name;
  const lines = JSON.parse(writerDraftMessages(request)[1]!.content).messages as { authorKind: string; text: string }[];
  const at = lines.findIndex((line) => line.authorKind === 'system');
  assert.deepEqual(
    lines.slice(at).map((line) => [line.authorKind, line.text]),
    [
      ['system', '你把群名改成了一'],
      ['system', `你把${kicked}踢出了群聊`],
      ['system', '你把群名改成了二'],
      ['player', '在吗'],
    ],
  );
  assert.equal(lines[at - 1]!.authorKind, 'character', 'after everything said before them');
});

test('a kick older than the oldest message a request carries is left out with the messages of its time', async (t) => {
  const f = setup(t, {}, 1);
  const { groups } = f.application;
  const kick = () => {
    f.advance(1);
    groups.removeMember(f.player, f.groupId, JIMI);
    f.advance(1);
  };
  const events = () => (f.pipeline.written.at(-1)!.groupEvents ?? []).map((event) => event.at);
  kick();
  const early = f.clock.now() - 1;
  for (let turn = 0; turn < 5; turn++) {
    for (let i = 0; i < TURN_MAX_BUBBLES; i++) f.say(`${turn}-${i}`);
    await f.answer();
    if (turn === 0) assert.deepEqual(events(), [early], 'nothing was cut: it is told from the start');
  }
  assert.ok(f.pipeline.written.at(-1)!.messages.length < f.messages().length - 1, 'the oldest messages were cut');
  assert.deepEqual(events(), []);
  groups.addMember(f.player, f.groupId, JIMI);
  kick();
  const late = f.clock.now() - 1;
  f.say('在吗');
  f.close();
  await f.answer();
  assert.deepEqual(events(), [late]);
});

test('a deleted first speaker leaves the replies made to it, and the group can still be answered', async (t) => {
  const f = setup(t);
  f.say('在吗');
  f.close();
  for (let i = 0; i < 3; i++) await f.answer();
  const [first, ...others] = f.planned().map((speaker) => speaker.character_id);
  assert.equal(await clearCharacterFromGroups(f.store, f.clock, first!, 10), true);
  assert.deepEqual(
    f.messages().map((m) => (m.author_kind === 'player' ? m.body : m.author_id)),
    ['在吗', ...others],
  );
  assert.deepEqual(
    f.planned().map((speaker) => speaker.character_id),
    others,
  );
  assert.equal(f.store.get('PRAGMA foreign_key_check'), undefined);
  f.say('还在吗');
  f.close();
  assert.ok(await f.answer());
  // The first speaker of the new turn (the next one is already waiting behind it).
  assert.equal(f.operations()[3]!.status, 'published');
  assert.deepEqual(
    f.pipeline.written.at(-1)!.messages.map((m) => m.text),
    [...others.map((id) => `${id}接话`), '还在吗'],
  );
});

test('a batch of five closes into one turn, and the next turn waits for the whole chain', async (t) => {
  const f = setup(t);
  for (let i = 0; i < TURN_MAX_BUBBLES; i++) f.say(String(i));
  assert.equal(f.operations().length, 1);
  await f.answer();
  await f.answer();
  await f.answer();
  assert.deepEqual(f.turns(), [['ended', 'done', 0]]);
  // A later speaker's request keeps to the same bubbles, and the last speaker sees all five.
  assert.equal(f.pipeline.written.at(-1)!.messages.filter((m) => m.authorKind === 'player').length, TURN_MAX_BUBBLES);
});

test('a turn with no words is answered like any other: a mention is followed, and without one somebody speaks', async (t) => {
  const f = setup(t, {}, 1);
  f.say('😂', [JIMI]);
  f.close();
  assert.equal(f.planned().at(-1)!.character_id, JIMI, 'the one mentioned');
  await f.answer();
  f.say('❤️');
  f.say('🥺🥺');
  f.close();
  assert.equal(f.operations().length, 2, 'two bubbles of emoji, one turn');
  await f.answer();
  assert.deepEqual(
    f.operations().map((op) => op.status),
    ['published', 'published'],
  );
  assert.deepEqual(
    f.messages().flatMap((m) => (m.author_kind === 'player' ? [m.body] : [])),
    ['😂', '❤️', '🥺🥺'],
  );
  assert.deepEqual(
    f.pipeline.written
      .at(-1)!
      .messages.slice(-2)
      .map((m) => m.text),
    ['❤️', '🥺🥺'],
    'the writer reads them',
  );
});

test('a reply of nothing but emoji is published as text: no voice is reserved or asked for, and none counts as lost', async (t) => {
  const phases: string[] = [];
  const f = setup(t, { line: () => '🥺', onReserve: ({ phase }) => void phases.push(phase) }, 1);
  const reply = async () => {
    f.close();
    const id = await f.pipeline.reply();
    // It waits for no voice: the executor's next pass publishes it.
    const queue = new WebStageQueue(f.store, f.clock, randomUUID);
    const lease = queue.acquireCoordinator('publisher');
    await f.pipeline.runner.publishTextFallback(lease, id!);
    queue.releaseCoordinator(lease);
    f.application.turns.pass();
    const { status, audio_queued_at } = f.store.get<{ status: string; audio_queued_at: number | null }>(
      'SELECT status,audio_queued_at FROM web_operations WHERE id=?',
      id,
    )!;
    const last = f.store.get<{ delivery: string; body: string }>(
      "SELECT delivery,body FROM messages WHERE author_kind='character' ORDER BY seq DESC LIMIT 1",
    )!;
    return { status, ...last, audio_queued_at };
  };
  const asText = { status: 'published', delivery: 'text', body: '🥺', audio_queued_at: null };
  f.say('😂');
  assert.deepEqual(await reply(), asText, 'in a group');
  writeWriter(f.store, f.clock.now(), 'owner', 'v8');
  f.application.turns.addBubble(f.player, { requestId: 'private', characterId: WEI, text: '😂', ipHash });
  assert.deepEqual(await reply(), asText, 'in private');
  assert.deepEqual([...new Set(phases)].sort(), ['draft', 'review']);
});

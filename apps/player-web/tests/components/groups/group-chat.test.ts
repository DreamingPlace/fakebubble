import assert from 'node:assert/strict';
import test from 'node:test';
import type { GroupView } from '../../../../../packages/contracts/web-groups.ts';
import type {
  WebProviderGroupEvent,
  WebProviderGroupMessage,
  WebProviderTurn,
} from '../../../../../packages/contracts/web-provider.ts';
import type { ChatSession } from '../../../src/features/chat/thread.ts';
import type { Member } from '../../../src/features/groups/faces.ts';
import { createGroupChat, type GroupChatApi } from '../../../src/features/groups/group-chat.ts';
import { mentionsIn } from '../../../src/features/groups/mentions.ts';
import { ProviderApiError } from '../../../src/services/provider-api.ts';
import { FakeElement, flush, installFakeDom } from '../fake-dom.ts';

const GUAGUA = 'wei-guagua';
const JOJO = 'jojo';
const members: Member[] = [
  { characterId: GUAGUA, name: '瓜瓜', mark: '瓜', available: true },
  { characterId: JOJO, name: 'JOJO', mark: 'J', available: true },
];
const idle: Turn = { state: 'idle', dueAt: null, pending: 0, operationId: null, errorCode: null };
type Turn = WebProviderTurn & { characterId?: string };

/** One group chat over a scripted server: `history` is what the server holds, `turns` what it says about the turn, in order. */
function open(t: test.TestContext) {
  const document = installFakeDom(t);
  const history: WebProviderGroupMessage[] = [];
  const events: WebProviderGroupEvent[] = [];
  const turns: (() => Turn)[] = [];
  const log: string[] = [];
  const server = {
    /** What the next send does instead of storing the bubble. */
    refuse: null as ProviderApiError | null,
    status: 'published',
    sent: [] as { text: string; mentions?: readonly string[] | undefined }[],
    stale: 0,
    /** A history read is answered when this resolves, with what was there when it was asked for. */
    hold: null as Promise<void> | null,
  };
  let clock = 0;
  const say = (messageId: string, characterId: string | null, more: Partial<WebProviderGroupMessage> = {}) => {
    history.push({
      messageId,
      conversationId: 'g',
      characterId: characterId as WebProviderGroupMessage['characterId'],
      operationId: characterId ? `op-${messageId}` : null,
      replyOrdinal: characterId ? 0 : null,
      author: characterId ? 'character' : 'player',
      origin: characterId ? 'narrative' : 'input',
      text: messageId,
      createdAt: ++clock,
      audio: null,
      ...more,
    });
  };
  const api = {
    groupHistory: async () => {
      const page = structuredClone({ messages: history, events });
      await server.hold;
      return page;
    },
    groupTurn: async () => (turns.shift() ?? (() => idle))(),
    sendGroupBubble: async (input: { text: string; mentions?: readonly string[] }) => {
      server.sent.push(input);
      if (server.refuse) throw server.refuse;
      const messageId = `mine-${server.sent.length}`;
      say(messageId, null, { text: input.text });
      return { messageId, conversationId: 'g', duplicate: false, turn: idle };
    },
    operation: async (operationId: string) => ({ operationId, status: server.status }),
    waitForOperation: async (operation: unknown) => operation,
  } as unknown as GroupChatApi;
  const session: ChatSession = {
    row(_thread, message) {
      const row = document.createElement('div');
      row.dataset.messageId = message.messageId;
      row.className = `message-row ${message.author === 'player' ? 'outgoing' : 'incoming'}`;
      const bubble = document.createElement('p');
      bubble.className = 'text-bubble';
      bubble.textContent = message.text;
      row.append(bubble);
      return row as unknown as HTMLElement;
    },
    adopt() {},
    quote: () => null,
    clearQuote() {},
    queueReply: (operationId) => void log.push(`queue ${operationId}`),
    stopVoice: () => void log.push('stop'),
    markUnanswered: (_card, ids, state) => void log.push(`${state} ${ids ? [...ids].join() : 'all'}`),
    refreshAccess: async () => {},
    modelMenu: () => [],
    fail: (error) => void log.push(`fail ${(error as ProviderApiError).code}`),
    wait: flush,
  };
  const group: GroupView = {
    groupId: 'g',
    name: '海边小分队',
    createdAt: 1,
    members: members.map(({ characterId }) => ({ characterId, available: true })),
    canChat: true,
  };
  const chat = createGroupChat({
    api,
    session,
    groupId: 'g',
    group: () => group,
    members: () => members,
    known: members,
    prefs: { memberName: () => null },
    menu: () => [],
    addMembers: () => {},
    stale: async () => void (server.stale += 1),
    say: (message) => void log.push(`say ${message}`),
  });
  const card = chat.card as unknown as FakeElement;
  const field = card.querySelector('textarea')!;
  const settle = async () => {
    for (let step = 0; step < 30; step += 1) await flush();
  };
  return {
    chat,
    card,
    field,
    server,
    history,
    events,
    turns,
    log,
    say,
    settle,
    rows: () => card.querySelector('.sent-messages')!.children as FakeElement[],
    title: () => card.querySelector('strong')!.textContent,
    async send(text: string) {
      field.value = text;
      card.querySelector('.send-button')!.dispatch('click');
      await settle();
    },
  };
}
const replying = (operationId: string | null, characterId = JOJO): Turn => ({
  ...idle,
  state: 'replying',
  operationId,
  characterId,
});

test('what was said before is shown as it happened, with one name for a run, and none of it plays by itself', async (t) => {
  const f = open(t);
  f.say('mine', null);
  f.say('a1', JOJO);
  f.say('a2', JOJO);
  f.events.push({ seq: 1, kind: 'member-removed', characterId: GUAGUA, createdAt: 3.5 });
  f.say('b1', GUAGUA);
  await f.chat.opened();
  assert.deepEqual(
    f.rows().map((row) => row.querySelector('.narration')?.textContent ?? row.dataset.messageId),
    ['mine', 'a1', 'a2', '你把瓜瓜踢出了群聊', 'b1'],
  );
  assert.deepEqual(
    f.rows().map((row) => row.classList.contains('is-run')),
    [false, false, true, false, false],
  );
  assert.ok(!f.log.some((entry) => entry.startsWith('queue')));
});

test('a turn: the title says someone is speaking while replies are made, and each one is queued as it lands', async (t) => {
  const f = open(t);
  await f.chat.opened();
  const titles: string[] = [];
  f.turns.push(
    () => ({ ...idle, state: 'collecting' }),
    () => (f.say('a1', JOJO), replying('op-a1')),
    () => (titles.push(f.title()), replying(null, GUAGUA)),
    () => (f.say('b1', GUAGUA), replying('op-b1', GUAGUA)),
  );
  await f.send('@JOJO 去看海吗');
  assert.deepEqual(f.server.sent[0]!.mentions, [JOJO]);
  assert.deepEqual(titles, ['有人正在讲话中']);
  assert.equal(f.title(), '海边小分队');
  assert.deepEqual(
    f.log.filter((entry) => entry.startsWith('queue')),
    ['queue op-a1', 'queue op-b1'],
  );
  assert.equal(f.field.value, '');
});

test('a new bubble stops the voice, and a reply that was made before it arrives without playing', async (t) => {
  const f = open(t);
  await f.chat.opened();
  f.turns.push(() => ({ ...idle, state: 'collecting' }));
  await f.send('第一句');
  f.log.length = 0;
  // The reply to the first bubble lands as the second is on its way: it is stored before the second.
  f.say('late', JOJO);
  f.turns.length = 0;
  f.turns.push(() => replying('op-late'));
  await f.send('等一下');
  assert.equal(f.log[0], 'stop');
  assert.ok(!f.log.includes('queue op-late'), 'what the new bubble cut off does not play by itself');
});

test('a history asked for before a new bubble was sent plays nothing, however late it arrives', async (t) => {
  const f = open(t);
  await f.chat.opened();
  let answer = () => {};
  f.server.hold = new Promise<void>((done) => (answer = done));
  f.turns.push(() => (f.say('late', JOJO), replying('op-late')));
  await f.send('第一句');
  // The reply's history is still on its way when the next bubble goes out.
  await f.send('等一下');
  answer();
  await f.settle();
  assert.ok(f.rows().some((row) => row.dataset.messageId === 'late'));
  assert.ok(!f.log.includes('queue op-late'), 'what the new bubble cut off does not play by itself');
});

test('a reply that failed marks the bubbles it answered, and nothing is sent again', async (t) => {
  const f = open(t);
  await f.chat.opened();
  f.server.status = 'unknown';
  f.turns.push(() => ((f.history.at(-1)!.operationId = 'op-x'), replying('op-x')));
  await f.send('在吗');
  assert.ok(f.log.includes('delivery-unconfirmed mine-1'));
  assert.ok(f.log.includes('fail REPLY_UNKNOWN'));
  assert.equal(f.server.sent.length, 1);
});

test('a refused turn marks only what was never answered; an old refusal is not told again', async (t) => {
  const f = open(t);
  f.say('old', null, { operationId: 'op-old' });
  f.turns.push(() => ({ ...idle, state: 'refused', errorCode: 'ACCESS_UNAVAILABLE' }));
  await f.chat.opened();
  assert.equal(f.log.length, 0, 'opening the chat says nothing of it');
  f.turns.push(() => ({ ...idle, state: 'refused', errorCode: 'ACCESS_UNAVAILABLE' }));
  await f.send('在吗');
  assert.ok(f.log.includes('not-sent mine-1'));
  assert.ok(f.log.includes('fail ACCESS_UNAVAILABLE'));
});

test('a bubble with no answer keeps its draft; one refused for a member who left reads the group again', async (t) => {
  const f = open(t);
  await f.chat.opened();
  f.server.refuse = new ProviderApiError(503, 'UNAVAILABLE');
  await f.send('在吗');
  assert.equal(f.server.sent.length, 2, 'the same request is tried once more, and no more');
  assert.ok(f.rows()[0]!.classList.contains('delivery-unconfirmed'));
  assert.equal(f.field.value, '在吗');
  f.log.length = 0;
  f.server.refuse = new ProviderApiError(409, 'GROUP_CHAT_NEEDS_MEMBERS');
  await f.send('在吗');
  assert.ok(f.rows()[1]!.classList.contains('not-sent'));
  assert.equal(f.server.stale, 1);
  assert.ok(!f.log.some((entry) => entry.startsWith('fail')), 'the page shows 添加成员, not an error');
});

test('Enter that confirms a word of an input method never sends; the next Enter does', async (t) => {
  const f = open(t);
  await f.chat.opened();
  f.field.value = 'nihao';
  const enter = async (event: { isComposing?: boolean; keyCode: number }) => {
    f.field.dispatch('keydown', { key: 'Enter', ...event } as never);
    await f.settle();
    return f.server.sent.length;
  };
  assert.equal(await enter({ isComposing: true, keyCode: 229 }), 0);
  assert.equal(await enter({ isComposing: true, keyCode: 13 }), 0);
  assert.equal(
    await enter({ isComposing: false, keyCode: 229 }),
    0,
    'WebKit: the composition is over, the key is still its own',
  );
  assert.equal(f.field.value, 'nihao');
  assert.equal(await enter({ isComposing: false, keyCode: 13 }), 1);
  // With the list of members open the same Enter picks nobody.
  f.field.value = '@';
  f.field.dispatch('input');
  await enter({ isComposing: false, keyCode: 229 });
  assert.equal(f.field.value, '@');
  await enter({ isComposing: false, keyCode: 13 });
  assert.equal(f.field.value, '@瓜瓜 ');
});

test('refused for points: the bubble stays the player’s own, marked 未发送, the draft is kept and nothing is tried again', async (t) => {
  const f = open(t);
  await f.chat.opened();
  f.server.refuse = new ProviderApiError(403, 'POINTS_INSUFFICIENT');
  await f.send('在吗');
  const [row] = f.rows();
  assert.deepEqual(
    [row!.classList.contains('outgoing'), row!.classList.contains('not-sent'), f.field.value, f.server.sent.length],
    [true, true, '在吗', 1],
  );
  assert.match(row!.querySelector('.message-send-state')!.textContent, /^未发送/);
  assert.ok(f.log.includes('fail POINTS_INSUFFICIENT'), 'the session is told the server’s code');
  await f.send('在吗');
  assert.equal(f.rows().length, 2);
  f.server.refuse = null;
  await f.send('在吗');
  assert.deepEqual(
    f.rows().map((sent) => [sent.dataset.messageId, sent.classList.contains('not-sent')]),
    [['mine-3', false]],
    'once it is sent, the bubbles that were not leave the chat',
  );
});

test('a batch refused after an earlier turn was answered is told once, and an old refusal not at all', async (t) => {
  const f = open(t);
  f.say('old', null, { operationId: 'op-old' });
  f.say('unsent', null);
  await f.chat.opened();
  const beside: Turn = { ...idle, operationId: 'op-old', errorCode: 'POINTS_INSUFFICIENT' };
  f.turns.push(() => beside);
  await f.send('在吗');
  assert.ok(f.log.includes('not-sent unsent,mine-1'));
  assert.equal(f.log.filter((entry) => entry === 'fail POINTS_INSUFFICIENT').length, 1);
  f.log.length = 0;
  f.turns.push(() => ((f.history.at(-1)!.operationId = 'op-new'), beside));
  await f.send('现在呢');
  assert.ok(!f.log.some((entry) => /^(fail|not-sent)/.test(entry)), 'the latest bubble was answered');
});

test('an @name is a mention: the longest name that fits, once each', () => {
  const named = [
    { characterId: 'a', name: '小四' },
    { characterId: 'b', name: '小四四' },
  ];
  assert.deepEqual(mentionsIn('@小四四 看这个 @小四四', named), ['b']);
  assert.deepEqual(mentionsIn('@小四 和 @小四四', named), ['a', 'b']);
  assert.deepEqual(mentionsIn('邮箱 a@b.com，小四四', named), []);
});

test('the emoji button: a pick goes in at the cursor, several in a row, and a message of emoji alone is sent', async (t) => {
  const f = open(t);
  await f.chat.opened();
  const button = f.card.querySelector('.emoji-button')!;
  const panel = () => f.card.querySelector('.emoji-panel');
  const pick = (emoji: string) =>
    panel()!
      .querySelectorAll('.emoji-pick')
      .find((el) => el.textContent === emoji)!
      .click();
  button.click();
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  f.field.value = '早安呀';
  f.field.selectionStart = f.field.selectionEnd = 2;
  pick('😂');
  pick('❤️');
  assert.equal(f.field.value, '早安😂❤️呀');
  // The list of members and the panel take the same place: one closes the other.
  f.field.value = '@';
  f.field.selectionStart = f.field.selectionEnd = 1;
  f.field.dispatch('input');
  assert.ok(f.card.querySelector('.mention-list'));
  assert.equal(panel(), null);
  button.click();
  assert.equal(f.card.querySelector('.mention-list'), null);
  // Escape closes the panel and is not seen by anything above the field.
  const seen: string[] = [];
  f.card.addEventListener('keydown', () => seen.push('keydown'));
  f.field.dispatch('keydown', { key: 'Escape' });
  assert.equal(panel(), null);
  assert.deepEqual(seen, []);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  button.click();
  f.field.value = '';
  f.field.selectionStart = f.field.selectionEnd = 0;
  pick('🥺');
  const send = f.card.querySelector('.send-button')!;
  assert.equal(send.disabled, false, 'emoji alone can be sent');
  send.click();
  await f.settle();
  assert.deepEqual(
    f.server.sent.map((input) => input.text),
    ['🥺'],
  );
  assert.equal(panel(), null, 'sending closes the panel');
});

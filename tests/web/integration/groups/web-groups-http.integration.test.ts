import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { localRuntime } from '../../../cloudflare/runtime.ts';
import { topology54 } from '../../fixtures/topology-54.ts';

const API = '/api/web/provider',
  GROUPS = `${API}/groups`,
  origin = 'https://fixture.invalid',
  PASSWORD = 'correct horse battery';
type Client = { cookie: string; csrf: string; peer?: string };
type Group = {
  groupId: string;
  name: string;
  members: { characterId: string; available: boolean }[];
  canChat: boolean;
};
type Rows = { groups: number; members: number; events: number; renames: number; foreignKeyViolations: number };
type Message = {
  messageId: string;
  characterId: string | null;
  operationId: string | null;
  author: string;
  text: string;
  mentions?: string[];
  quote?: { messageId: string; author: string; text: string | null; characterId: string | null };
  rating?: { value: string; target: string | null };
  audio: { status: string; mediaId: string } | null;
};
/** What the database holds of one conversation (see /fixture/cross/conversation). */
type Held = {
  messages: number;
  bubbles: number;
  publications: number;
  ratings: number;
  events: number;
  voices: number;
  memories: string[];
  operations: { id: string; characterId: string; status: string; cleared: number; points: number }[];
  calls: {
    phase: string;
    provider: string;
    model: string;
    price: string;
    state: string;
    outcome: string;
    held: number;
    charged: number;
  }[];
  requests: Record<string, any>[];
};
const until = async (ready: () => Promise<boolean>) => {
  for (const end = Date.now() + 30_000; !(await ready()); await sleep(100)) assert.ok(Date.now() < end, 'timed out');
};
const client = (peer?: string): Client => ({ cookie: '', csrf: '', ...(peer ? { peer } : {}) });

/** Real HTTP into workerd SQLite, with sign-up, account deletion and the signup bonus on as in production. */
async function setup(t: test.TestContext) {
  const runtime = localRuntime(
    t,
    'tests/web/fixtures/cloudflare-cross-path-worker.ts',
    { STATE: 'WebCrossPathFixture' },
    ['MEDIA'],
    [],
    ['enable_request_signal'],
  );
  let tokens = 0;
  const request = (
    method: string,
    path: string,
    actor: Client,
    body?: unknown,
    over: { origin?: string; turnstile?: string } = {},
  ) =>
    runtime.request(origin + path, {
      method,
      headers: {
        ...(actor.cookie ? { cookie: actor.cookie } : {}),
        ...(method === 'GET'
          ? {}
          : { origin: over.origin ?? origin, 'content-type': 'application/json', 'x-csrf-token': actor.csrf }),
        ...(over.turnstile ? { 'x-turnstile-token': `good-${over.turnstile}-${++tokens}` } : {}),
        ...(actor.peer ? { 'x-fixture-peer': actor.peer } : {}),
        'x-fixture-host': 'fixture.invalid',
      },
      ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
    });
  const call = async (path: string, actor: Client, body?: unknown, status = 200, turnstile?: string) => {
    const response = await request(
        body === undefined ? 'GET' : 'POST',
        path,
        actor,
        body,
        turnstile ? { turnstile } : {},
      ),
      text = await response.text();
    assert.equal(response.status, status, text);
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) actor.cookie = setCookie.includes('Max-Age=0') ? '' : setCookie.split(';')[0]!;
    const result = JSON.parse(text);
    if (typeof result.csrf === 'string') actor.csrf = result.csrf;
    return result;
  };
  const boot = async (actor: Client) =>
    (await call(`${API}/bootstrap`, actor, undefined, 200, 'guest')).access.principalId as string;
  const register = async (email: string, peer: string) => {
    const actor = client(peer);
    const principalId = await boot(actor);
    const mails = () => runtime.call<{ code: string }[]>('/fixture/player-mail');
    const before = (await mails()).length;
    const { challengeId } = await call(`${API}/account/request-code`, actor, { purpose: 'signup', email }, 200, 'code');
    let sent = await mails();
    for (let i = 0; i < 100 && sent.length === before; i++, sent = await mails()) await sleep(20);
    await call(`${API}/account/verify-code`, actor, { challengeId, code: sent.at(-1)!.code });
    await call(`${API}/account/signup`, actor, { challengeId, password: PASSWORD, nickname: '阿泡', adult: true });
    return { actor, principalId };
  };
  const admin = async () => {
    const actor = client();
    await call(`${API}/admin/login`, actor, { token: (await runtime.call<{ token: string }>('/fixture/grant')).token });
    return actor;
  };
  await runtime.call('/fixture/assets');
  await runtime.call('/fixture/players', {
    signupEnabled: true,
    accountDelete: true,
    legalPages: true,
    graceMs: 1,
    turnstile: true,
  });
  const say = (actor: Client, groupId: string, text: string, extra: Record<string, unknown> = {}) =>
    call(`${GROUPS}/${groupId}/bubbles`, actor, { requestId: randomUUID(), text, ...extra }, 202);
  const history = async (actor: Client, conversationId: string): Promise<Message[]> =>
    (await call(`${API}/conversations/${conversationId}/history`, actor)).messages;
  /** The group's turn is answered: nothing is waiting and nobody is replying. */
  const answered = (actor: Client, groupId: string) =>
    until(async () => (await call(`${GROUPS}/${groupId}/turn`, actor)).state === 'idle');
  return {
    say,
    history,
    answered,
    held: (conversationId: string) => runtime.call<Held>('/fixture/cross/conversation', { conversationId }),
    privately: async (actor: Client, characterId: string, text: string) => {
      const sent = await call(
        `${API}/characters/${characterId}/operations`,
        actor,
        { requestId: randomUUID(), text, delivery: 'voice' },
        202,
      );
      const { operationId, conversationId } = sent.operation as { operationId: string; conversationId: string };
      await until(async () => (await call(`${API}/operations/${operationId}`, actor)).status === 'published');
      return { operationId, conversationId };
    },
    fixture: runtime.call,
    request,
    call,
    boot,
    register,
    admin,
    /** How many members answer a turn: the owner's weights per count, saved as the console saves them. */
    speakers: (owner: Client, speakerWeights: number[]) =>
      call(`${API}/admin/system/group-settings-save`, owner, {
        requestId: randomUUID(),
        priceMultiplier: 2,
        maxSpeakers: speakerWeights.length,
        speakerWeights,
      }),
    flag: (value: 'off' | 'testers' | 'all') => runtime.call('/fixture/cross/group-chat', { value }),
    rows: () => runtime.call<Rows>('/fixture/cross/group-rows'),
    list: async (actor: Client): Promise<Group[]> => (await call(GROUPS, actor)).groups,
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
const body = (characterIds = ['wei-guagua', 'jojo'], name = '周末小队') => ({
  requestId: randomUUID(),
  name,
  characterIds,
});

/** Everything a client can see of an answer except the clock. */
async function seen(response: Awaited<ReturnType<Fixture['request']>>) {
  const headers = [...response.headers].filter(([name]) => name !== 'date').sort();
  return { status: response.status, headers, body: await response.text() };
}
const probes = (path: string): [string, string, unknown?][] => [
  ['GET', path],
  ['POST', path, body()],
  ['POST', path, 'not an object'],
  ['POST', `${path}/some-id/rename`, { name: '新' }],
  ['POST', `${path}/some-id/add-member`, { characterId: 'jojo' }],
  ['POST', `${path}/some-id/remove-member`, { characterId: 'jojo' }],
  ['POST', `${path}/some-id/delete`, {}],
  ['POST', `${path}/some-id/bubbles`, { requestId: 'r', text: '在吗' }],
  ['GET', `${path}/some-id/turn`],
  ['DELETE', path],
];

test('with the flag off, or for a player it leaves out, every group path answers exactly what an unknown path answers', async (t) => {
  const f = await setup(t);
  const player = await f.register('player@example.com', '10.8.0.1');
  const tester = await f.register('Owner@Example.com', '10.8.0.2');
  const guest = client('10.8.0.3');
  await f.boot(guest);
  await f.admin();
  await f.fixture('/fixture/cross/admin-email', { email: 'owner@example.com' });
  let probe = 0;
  const invisibleTo = async (actor: Client, why: string) => {
    const real = probes(GROUPS),
      unknown = probes(`${API}/no-such-page`);
    for (const [i, [method, path, input]] of real.entries())
      for (const as of [actor, { ...actor, csrf: 'wrong' }, client()]) {
        // Its own address each time: the per-address request limit is not what is compared here.
        const who = { ...as, peer: `10.9.${++probe >> 8}.${probe & 255}` };
        assert.deepEqual(
          await seen(await f.request(method, path, who, input)),
          await seen(await f.request(method, unknown[i]![1], who, input)),
          `${why}: ${method} ${path}`,
        );
      }
  };
  for (const actor of [player.actor, tester.actor, guest]) await invisibleTo(actor, 'off');
  // What a player's page reads at every start is the same whatever the flag says.
  const page = async () => {
    const { serverTime: _clock, ...rest } = await f.call(`${API}/bootstrap`, player.actor);
    return JSON.stringify(rest);
  };
  const off = await page();
  // Whether group chat is open to a player is one field of the account answer, and no trace of it where it is not.
  const accounts = async () => {
    const answers = [player.actor, tester.actor, guest].map((actor) => f.request('GET', `${API}/account`, actor));
    return Promise.all((await Promise.all(answers)).map((answer) => answer.text()));
  };
  const opened = (answer: string) => {
    const { features, ...rest } = JSON.parse(answer);
    return { ...rest, features: { ...features, groupChat: true } };
  };
  const closed = await accounts();
  for (const answer of closed) assert.ok(!answer.includes('groupChat'), answer);
  await f.flag('testers');
  const some = await accounts();
  assert.deepEqual([some[0], some[2]], [closed[0], closed[2]], 'the same bytes for a player and a guest left out');
  assert.deepEqual(JSON.parse(some[1]!), opened(closed[1]!));
  await invisibleTo(player.actor, 'testers');
  await invisibleTo(guest, 'testers');
  await f.call(GROUPS, tester.actor, body(), 201);
  assert.equal((await f.list(tester.actor)).length, 1);
  await f.flag('all');
  await f.call(GROUPS, player.actor, body(), 201);
  assert.equal(await page(), off);
  assert.deepEqual(
    (await accounts()).map((answer) => JSON.parse(answer)),
    closed.map(opened),
  );
  // A guest is told to register, and nothing is stored for it.
  assert.equal((await f.call(GROUPS, guest, undefined, 409)).error.code, 'PLAYER_LOGIN_REQUIRED');
  assert.equal((await f.call(GROUPS, guest, body(), 409)).error.code, 'PLAYER_LOGIN_REQUIRED');
  const bubble = { requestId: randomUUID(), text: '在吗' };
  assert.equal((await f.call(`${GROUPS}/some-id/bubbles`, guest, bubble, 409)).error.code, 'PLAYER_LOGIN_REQUIRED');
  assert.equal((await f.rows()).groups, 2);
  await f.flag('off');
  await invisibleTo(tester.actor, 'off again');
  assert.deepEqual(await accounts(), closed);
  assert.equal((await f.rows()).groups, 2, 'turning the flag off hides the groups and keeps them');
});

test('create, rename, delete and list over HTTP: CSRF and Origin on every write, exact bodies, own groups only', async (t) => {
  const f = await setup(t);
  await f.flag('all');
  const { actor } = await f.register('a@example.com', '10.8.1.1');
  const other = (await f.register('b@example.com', '10.8.1.2')).actor;
  const input = body();
  assert.equal((await f.call(GROUPS, { ...actor, csrf: 'x' }, input, 403)).error.code, 'CSRF_INVALID');
  assert.equal((await f.request('POST', GROUPS, actor, input, { origin: 'https://evil.invalid' })).status, 403);
  await f.call(GROUPS, client(), input, 401);
  await f.call(GROUPS, actor, { ...input, extra: 1 }, 400);
  assert.equal((await f.rows()).groups, 0);

  const { group } = await f.call(GROUPS, actor, input, 201);
  assert.deepEqual(await f.call(GROUPS, actor, input, 200), { group }, 'a repeat answers the same group');
  assert.deepEqual(await f.list(actor), [group]);
  assert.deepEqual(group.members, [
    { characterId: 'wei-guagua', available: true },
    { characterId: 'jojo', available: true },
  ]);
  assert.equal(group.canChat, true);
  // Only a published character can be picked.
  await f.call(GROUPS, actor, body(['wei-guagua', 'nobody']), 404);

  const at = `${GROUPS}/${group.groupId}`;
  const changes = {
    rename: { name: '新名字' },
    'add-member': { characterId: 'chen-jimi' },
    'remove-member': { characterId: 'jojo' },
    delete: {},
  };
  for (const [action, change] of Object.entries(changes)) {
    assert.equal((await f.call(`${at}/${action}`, { ...actor, csrf: 'x' }, change, 403)).error.code, 'CSRF_INVALID');
    assert.equal(
      (await f.request('POST', `${at}/${action}`, actor, change, { origin: 'https://evil.invalid' })).status,
      403,
    );
    await f.call(`${at}/${action}`, actor, { ...change, extra: 1 }, 400);
    await f.call(`${at}/${action}`, other, change, 404);
  }
  assert.deepEqual(await f.list(other), []);
  assert.deepEqual(await f.list(actor), [group], 'nothing changed');
  assert.deepEqual(await f.call(`${at}/rename`, actor, { name: '新名字' }), { group: { ...group, name: '新名字' } });
  const members = async (path: string, characterId: string, status = 200) => {
    const answer = await f.call(`${at}/${path}`, actor, { characterId }, status);
    return answer.error?.code ?? answer.group.members.map((m: { characterId: string }) => m.characterId);
  };
  assert.equal(await members('remove-member', 'jojo', 409), 'GROUP_MEMBERS_MINIMUM');
  assert.deepEqual(await members('add-member', 'chen-jimi'), ['wei-guagua', 'jojo', 'chen-jimi']);
  assert.equal(await members('add-member', 'chen-jimi', 409), 'GROUP_MEMBER_EXISTS');
  assert.equal(await members('add-member', 'nobody', 404), 'NOT_FOUND');
  assert.deepEqual(await members('remove-member', 'jojo'), ['wei-guagua', 'chen-jimi']);
  assert.equal(await members('remove-member', 'jojo', 404), 'NOT_FOUND');
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 1, renames: 1, foreignKeyViolations: 0 });
  const { name: _none, ...unnamed } = body();
  assert.equal((await f.call(GROUPS, actor, unnamed, 201)).group.name, '新建群聊');
  assert.deepEqual(await f.call(`${at}/delete`, actor, {}), { deleted: true });
  await f.call(`${at}/delete`, actor, {}, 404);
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 0, renames: 0, foreignKeyViolations: 0 });
});

test('below two available characters a group keeps everything but new turns: offline and back, then deleted; the group never blocks the deletion', async (t) => {
  const f = await setup(t);
  await f.flag('all');
  const owner = await f.admin();
  const { actor } = await f.register('a@example.com', '10.8.2.1');
  await f.privately(actor, 'wei-guagua', '你好');
  const pair: Group = (await f.call(GROUPS, actor, body(['wei-guagua', 'jojo'], '两个'), 201)).group;
  const three: Group = (await f.call(GROUPS, actor, body(['jojo', 'wei-guagua', 'chen-jimi'], '三个'), 201)).group;
  const state = async () => (await f.list(actor)).map((g) => [g.name, g.members.map((m) => m.available), g.canChat]);

  const base = `${API}/admin/characters/wei-guagua`;
  const liveVersion = (await f.call(`${base}/detail`, owner, {})).published.version;
  await f.call(`${base}/offline`, owner, { requestId: randomUUID(), liveVersion });
  assert.deepEqual(await state(), [
    ['两个', [false, true], false],
    ['三个', [true, false, true], true],
  ]);
  assert.equal((await f.call(`${GROUPS}/${pair.groupId}/rename`, actor, { name: '改名' })).group.name, '改名');
  await f.call(`${GROUPS}/${pair.groupId}/rename`, actor, { name: '两个' });
  // An offline character stays in the groups it is in and joins no other.
  const without: Group = (await f.call(GROUPS, actor, body(['jojo', 'chen-jimi'], '没有她'), 201)).group;
  await f.call(`${GROUPS}/${without.groupId}/add-member`, actor, { characterId: 'wei-guagua' }, 404);
  await f.call(`${GROUPS}/${without.groupId}/delete`, actor, {});
  await f.call(GROUPS, actor, body(['wei-guagua', 'jojo']), 404);
  await f.call(`${base}/online`, owner, { requestId: randomUUID(), liveVersion });
  assert.deepEqual(await state(), [
    ['两个', [true, true], true],
    ['三个', [true, true, true], true],
  ]);

  const { previewHash } = await f.call(`${base}/delete-preview`, owner, {});
  await f.call(
    `${base}/delete-start`,
    owner,
    { requestId: randomUUID(), previewHash, acknowledgeDeleteAllChats: true },
    202,
  );
  assert.deepEqual(await state(), [
    ['两个', [true], false],
    ['三个', [true, true], true],
  ]);
  await until(async () => (await f.call(`${base}/delete-status`, owner, {})).state === 'deleted');
  assert.deepEqual(await f.rows(), { groups: 2, members: 3, events: 0, renames: 2, foreignKeyViolations: 0 });
  // The group that lost her can take another character, and can be deleted.
  const joined = await f.call(`${GROUPS}/${pair.groupId}/add-member`, actor, { characterId: 'chen-jimi' });
  assert.equal(joined.group.canChat, true);
  await f.call(`${GROUPS}/${pair.groupId}/delete`, actor, {});
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 0, renames: 0, foreignKeyViolations: 0 });
});

test("deleting the account leaves no row of its groups and keeps another player's", async (t) => {
  const f = await setup(t);
  await f.flag('all');
  const { actor } = await f.register('a@example.com', '10.8.3.1');
  const other = (await f.register('b@example.com', '10.8.3.2')).actor;
  const three = body(['wei-guagua', 'jojo', 'chen-jimi']);
  const removeOne = async (who: Client) => {
    const { group } = await f.call(GROUPS, who, { ...three, requestId: randomUUID() }, 201);
    await f.call(`${GROUPS}/${group.groupId}/remove-member`, who, { characterId: 'jojo' });
    await f.call(`${GROUPS}/${group.groupId}/rename`, who, { name: '改名' });
  };
  await removeOne(actor);
  for (let i = 0; i < 5; i++) await f.call(GROUPS, actor, body(), 201);
  assert.equal((await f.call(GROUPS, actor, body(), 409)).error.code, 'GROUP_LIMIT_REACHED');
  await removeOne(other);
  assert.deepEqual(await f.rows(), { groups: 7, members: 14, events: 2, renames: 2, foreignKeyViolations: 0 });
  // With the flag off again: the deletion does not depend on it.
  await f.flag('off');
  assert.deepEqual(await f.call(`${API}/account/delete`, actor, { password: PASSWORD, confirm: '删除' }), {
    deleted: true,
    complete: true,
  });
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 1, renames: 1, foreignKeyViolations: 0 });
  await f.flag('all');
  assert.equal((await f.list(other)).length, 1);
});

test("a tester's group turn: the bubbles close into one turn, one member answers it in text and voice, charged twice a private reply", async (t) => {
  const f = await setup(t);
  const { actor } = await f.register('owner@example.com', '10.8.4.1');
  const owner = await f.admin();
  await f.fixture('/fixture/cross/admin-email', { email: 'owner@example.com' });
  await f.flag('testers');
  await f.speakers(owner, [100]);
  // A private chat first: twice its price (the default multiplier) is what the group's turn costs, and the group must know nothing of it.
  const own = await f.privately(actor, 'jojo', '这是私聊里的秘密');
  const { groupId } = (await f.call(GROUPS, actor, body(['wei-guagua', 'jojo', 'chen-jimi']), 201)).group as Group;

  const requestId = randomUUID();
  const first = await f.say(actor, groupId, '大家好', { requestId });
  assert.deepEqual(first.turn, { ...first.turn, state: 'collecting', pending: 1, characterId: null });
  assert.equal(first.conversationId, groupId);
  const repeated = await f.call(`${GROUPS}/${groupId}/bubbles`, actor, { requestId, text: '大家好' });
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.messageId, first.messageId);
  await f.say(actor, groupId, '在说你呢', { mentions: ['jojo', 'chen-jimi'], quoteMessageId: first.messageId });
  await f.answered(actor, groupId);

  const [one, two, ...reply] = await f.history(actor, groupId);
  assert.deepEqual([one!.author, one!.text, one!.characterId], ['player', '大家好', null]);
  assert.deepEqual([two!.author, two!.text, two!.mentions], ['player', '在说你呢', ['jojo', 'chen-jimi']]);
  assert.deepEqual(two!.quote, { messageId: one!.messageId, author: 'player', text: '大家好', characterId: null });
  // The model wrote three lines; a group's reply is at most two bubbles, each with its voice.
  assert.deepEqual(
    reply.map((m) => [m.author, m.characterId, m.text, m.audio?.status]),
    [
      ['character', 'jojo', '好呀', 'ready'],
      ['character', 'jojo', '我在呢', 'ready'],
    ],
  );
  const voice = `${API}/conversations/${groupId}/messages/${reply[0]!.messageId}/audio/${reply[0]!.audio!.mediaId}`;
  const heard = await f.request('GET', voice, actor);
  assert.equal(heard.status, 200);
  assert.equal(heard.headers.get('content-type'), 'audio/wav');

  const held = await f.held(groupId),
    before = await f.held(own.conversationId);
  assert.deepEqual(
    held.operations.map((o) => [o.characterId, o.status, o.points]),
    [['jojo', 'published', before.operations[0]!.points * 2]],
  );
  assert.ok(before.operations[0]!.points > 0);
  // Every call held budget before it was sent and settled it, on the private reply's providers, models and prices.
  const kinds = (calls: Held['calls']) => new Set(calls.map((c) => [c.phase, c.provider, c.model, c.price].join(' ')));
  assert.deepEqual(kinds(held.calls), kinds(before.calls));
  assert.deepEqual(
    held.calls.map((c) => c.phase),
    ['draft', 'review', 'speech', 'speech'],
  );
  for (const call of [...held.calls, ...before.calls]) {
    assert.deepEqual([call.state, call.outcome], ['known', 'succeeded']);
    assert.ok(call.held > 0 && call.charged > 0 && call.charged <= call.held, call.phase);
  }
  // What was frozen: the natural path (the owner's switches say 旧 here), the members by name, the two bubbles, nothing private.
  const [request] = held.requests;
  assert.deepEqual([request!.writer, request!.writerProfile, request!.naturalWriter], ['v8', true, true]);
  assert.equal(request!.conversation.kind, 'group');
  assert.deepEqual(
    request!.conversation.members.map((m: { id: string }) => m.id),
    ['wei-guagua', 'jojo', 'chen-jimi'],
  );
  assert.deepEqual(
    request!.messages.map((m: { text: string }) => m.text),
    ['大家好', '在说你呢'],
  );
  assert.deepEqual(request!.requiredMessageIds, [one!.messageId, two!.messageId]);
  assert.ok(!JSON.stringify(request).includes('秘密'));
  for (const key of ['relationshipContext', 'sceneContext', 'opening']) assert.ok(!(key in request!), key);
  assert.deepEqual(held.memories, ['jojo'], 'the memory is the group conversation and this member alone');

  // The next turn, with nobody mentioned: another turn, and what jojo said is there as jojo's.
  await f.say(actor, groupId, '那你们呢', { quoteMessageId: reply[1]!.messageId });
  await f.answered(actor, groupId);
  const later = await f.held(groupId);
  assert.equal(later.operations.length, 2);
  const next = later.requests[1]!;
  assert.deepEqual(
    next.messages.map((m: { authorKind: string; authorId: string; text: string }) =>
      m.authorKind === 'player' ? m.text : [m.authorId, m.text],
    ),
    ['大家好', '在说你呢', ['jojo', '好呀'], ['jojo', '我在呢'], '那你们呢'],
  );
  assert.equal(next.messages[4].replyTo.text, '我在呢');

  // 👍 on one bubble of the group, by the ordinary route; a card of it cannot be shared.
  const rated = { requestId: randomUUID(), conversationId: groupId, messageId: reply[1]!.messageId, rating: 'up' };
  assert.deepEqual(await f.call(`${API}/ratings`, actor, rated), { rating: 'up', target: null });
  assert.deepEqual((await f.history(actor, groupId))[3]!.rating, { value: 'up', target: null });
  const card = { requestId: randomUUID(), conversationId: groupId, messageId: reply[1]!.messageId };
  await f.call(`${API}/shares`, actor, card, 404);
  const { events } = await f.call(`${API}/sync`, actor);
  const said = events.filter((e: { conversationId: string }) => e.conversationId === groupId);
  assert.ok(said.length > 0 && said.every((e: { characterId: string }) => e.characterId !== null));

  // The private chat afterwards: its request has no group in it, neither the shape nor the words nor the memory.
  await f.privately(actor, 'jojo', '我们继续');
  const after = await f.held(own.conversationId);
  const asked = after.requests[1]!;
  assert.ok(!('conversation' in asked));
  for (const word of ['大家好', '那你们呢', groupId]) assert.ok(!JSON.stringify(asked).includes(word), word);
  assert.deepEqual(asked.messages[0].text, '这是私聊里的秘密');

  // The flag leaves the player out again: what was said cannot be read or rated, and it is all still there.
  await f.flag('off');
  await f.call(`${API}/conversations/${groupId}/history`, actor, undefined, 404);
  await f.call(`${API}/operations/${reply[0]!.operationId}`, actor, undefined, 404);
  await f.call(`${API}/ratings`, actor, { ...rated, requestId: randomUUID(), rating: 'none' }, 404);
  assert.equal((await f.request('GET', voice, actor)).status, 404);
  const quiet = (await f.call(`${API}/sync`, actor)).events;
  assert.ok(quiet.length > 0 && quiet.every((e: { conversationId: string }) => e.conversationId !== groupId));
  assert.equal((await f.held(groupId)).ratings, 1);
});

test('a bubble: exact body, CSRF, own group, members only in @, a quote of this group only', async (t) => {
  const f = await setup(t);
  await f.flag('all');
  const { actor } = await f.register('a@example.com', '10.8.5.1');
  const other = (await f.register('b@example.com', '10.8.5.2')).actor;
  const { groupId } = (await f.call(GROUPS, actor, body(), 201)).group as Group;
  const own = await f.privately(actor, 'jojo', '私聊');
  const said = (await f.history(actor, own.conversationId))[0]!.messageId;
  const at = `${GROUPS}/${groupId}/bubbles`;
  const input = (extra: Record<string, unknown> = {}) => ({ requestId: randomUUID(), text: '在吗', ...extra });
  const refused = async (sent: unknown, status: number, code: string, who: Client = actor) =>
    assert.equal((await f.call(at, who, sent, status)).error.code, code);
  await refused(input(), 403, 'CSRF_INVALID', { ...actor, csrf: 'x' });
  await refused(input(), 404, 'NOT_FOUND', other);
  await refused(input({ extra: 1 }), 400, 'INVALID_REQUEST');
  await refused(input({ mentions: 'jojo' }), 400, 'INVALID_REQUEST');
  await refused(input({ mentions: ['jojo', 'jojo'] }), 400, 'INVALID_REQUEST');
  await refused(input({ mentions: ['chen-jimi'] }), 400, 'GROUP_MENTION_INVALID');
  await refused(input({ quoteMessageId: said }), 404, 'QUOTE_UNAVAILABLE');
  await refused(input({ text: '  ' }), 400, 'INVALID_TEXT');
  await f.call(`${GROUPS}/${groupId}/turn`, other, undefined, 404);
  await f.call(`${API}/conversations/${groupId}/history`, other, undefined, 404);
  assert.equal((await f.held(groupId)).messages, 0, 'a refused bubble leaves nothing');
});

test('deleting a group, a character and the account take what was said in groups with them, and nothing else', async (t) => {
  const f = await setup(t);
  await f.flag('all');
  const owner = await f.admin();
  await f.speakers(owner, [100]);
  const { actor } = await f.register('a@example.com', '10.8.6.1');
  const own = await f.privately(actor, 'jojo', '私聊');
  const made = async (name: string) =>
    ((await f.call(GROUPS, actor, body(['wei-guagua', 'jojo', 'chen-jimi'], name), 201)).group as Group).groupId;
  const doomed = await made('要删的'),
    kept = await made('留下的'),
    parted = await made('移出的');
  for (const [groupId, member] of [
    [doomed, 'jojo'],
    [parted, 'jojo'],
    [kept, 'jojo'],
    [kept, 'wei-guagua'],
  ] as const) {
    // Five bubbles close a turn at once.
    for (let i = 1; i <= 5; i++) await f.say(actor, groupId, `问${member}${i}`, i === 5 ? { mentions: [member] } : {});
    await f.answered(actor, groupId);
  }
  const before = await f.held(kept);
  assert.deepEqual(before.memories, ['jojo', 'wei-guagua']);
  assert.equal(before.voices, 4);
  // The player removes jojo from one group it spoke in: what it said stays there, and that history says when it left.
  const spoken = await f.held(parted);
  await f.call(`${GROUPS}/${parted}/remove-member`, actor, { characterId: 'jojo' });
  const removals = async (groupId: string) =>
    (await f.call(`${API}/conversations/${groupId}/history`, actor)).events.map(
      (e: { kind: string; characterId: string }) => [e.kind, e.characterId],
    );
  assert.deepEqual(await removals(parted), [['member-removed', 'jojo']]);
  assert.deepEqual(await removals(kept), []);
  assert.deepEqual(await f.held(parted), spoken);
  assert.equal((await f.history(actor, parted)).at(-1)!.characterId, 'jojo');

  assert.deepEqual(await f.call(`${GROUPS}/${doomed}/delete`, actor, {}), { deleted: true });
  await f.call(`${API}/conversations/${doomed}/history`, actor, undefined, 404);
  await until(async () => (await f.held(doomed)).voices === 0);
  const gone = await f.held(doomed);
  assert.deepEqual(
    [gone.messages, gone.bubbles, gone.publications, gone.events, gone.memories, gone.requests],
    [0, 0, 0, 0, [], []],
  );
  // The reply stays in the ledger, at its price, with nothing of what it said.
  assert.deepEqual(
    gone.operations.map((o) => [o.status, o.cleared, o.points > 0]),
    [['published', 1, true]],
  );
  assert.deepEqual(await f.held(kept), before, 'another group is not touched');
  assert.equal((await f.held(own.conversationId)).messages, 2, 'nor the private chat');

  const base = `${API}/admin/characters/jojo`;
  const { previewHash } = await f.call(`${base}/delete-preview`, owner, {});
  await f.call(
    `${base}/delete-start`,
    owner,
    { requestId: randomUUID(), previewHash, acknowledgeDeleteAllChats: true },
    202,
  );
  const texts = async () => (await f.history(actor, kept)).map((m) => [m.characterId, m.text]);
  const asked = (member: string) => [1, 2, 3, 4, 5].map((i) => [null, `问${member}${i}`]);
  const left = [...asked('jojo'), ...asked('wei-guagua'), ['wei-guagua', '好呀'], ['wei-guagua', '我在呢']];
  assert.deepEqual(await texts(), left, 'hidden at once');
  assert.deepEqual(await removals(parted), []);
  await until(async () => (await f.call(`${base}/delete-status`, owner, {})).state === 'deleted');
  assert.deepEqual(await texts(), left);
  const after = await f.held(kept);
  assert.deepEqual([after.messages, after.voices, after.memories], [12, 2, ['wei-guagua']]);
  const without = await f.held(parted);
  assert.deepEqual([without.messages, without.voices, without.memories], [5, 0, []], 'a removed member’s words go too');
  assert.deepEqual(
    after.operations.map((o) => [o.characterId, o.cleared]),
    [
      ['jojo', 1],
      ['wei-guagua', 0],
    ],
  );
  // The group goes on without it.
  await f.say(actor, kept, '还有人吗');
  await f.answered(actor, kept);
  const next = (await f.held(kept)).requests.at(-1)!;
  assert.ok(!JSON.stringify(next).includes('jojo'));
  assert.equal((await f.rows()).foreignKeyViolations, 0);

  assert.deepEqual(await f.call(`${API}/account/delete`, actor, { password: PASSWORD, confirm: '删除' }), {
    deleted: true,
    complete: true,
  });
  const empty = await f.held(kept);
  assert.deepEqual(
    [empty.messages, empty.bubbles, empty.publications, empty.events, empty.voices, empty.memories, empty.requests],
    [0, 0, 0, 0, 0, [], []],
  );
  assert.deepEqual(await f.rows(), { groups: 0, members: 0, events: 0, renames: 0, foreignKeyViolations: 0 });
});

test('three members answer one after another on the alarm alone, and a deleted first speaker leaves the replies made to it', async (t) => {
  const f = await setup(t);
  await f.flag('all');
  const owner = await f.admin();
  await f.speakers(owner, [0, 0, 100]);
  const { actor } = await f.register('a@example.com', '10.8.7.1');
  const members = ['wei-guagua', 'jojo', 'chen-jimi'];
  const { groupId } = (await f.call(GROUPS, actor, body(members), 201)).group as Group;
  // One bubble and no further request: the turn view stays `replying` until the last of them is done.
  await f.say(actor, groupId, '大家好', { mentions: ['jojo'] });
  await f.answered(actor, groupId);

  const [, ...replies] = await f.history(actor, groupId);
  const order = [...new Set(replies.map((m) => m.characterId!))];
  assert.equal(order[0], 'jojo', 'the mentioned member speaks first');
  assert.deepEqual([...order].sort(), [...members].sort());
  assert.deepEqual(
    replies.map((m) => [m.characterId, m.audio?.status]),
    order.flatMap((id) => [
      [id, 'ready'],
      [id, 'ready'],
    ]),
  );
  const held = await f.held(groupId);
  assert.deepEqual(
    held.operations.map((o) => [o.characterId, o.status, o.points > 0]),
    order.map((id, index) => [id, 'published', index === 0]),
    'the turn is paid once',
  );
  assert.deepEqual(
    held.calls.map((c) => c.phase),
    order.flatMap(() => ['draft', 'review', 'speech', 'speech']),
  );
  for (const call of held.calls) assert.ok(call.state === 'known' && call.held > 0 && call.charged <= call.held);
  assert.deepEqual(
    held.requests.map((request) => request.messages.length),
    [1, 3, 5],
    'each reads every reply before it',
  );

  // The second speaker answered jojo's line: deleting jojo takes the line and keeps the answer.
  const base = `${API}/admin/characters/jojo`;
  const { previewHash } = await f.call(`${base}/delete-preview`, owner, {});
  await f.call(
    `${base}/delete-start`,
    owner,
    { requestId: randomUUID(), previewHash, acknowledgeDeleteAllChats: true },
    202,
  );
  await until(async () => (await f.call(`${base}/delete-status`, owner, {})).state === 'deleted');
  assert.deepEqual(
    (await f.history(actor, groupId)).map((m) => m.characterId),
    [null, order[1], order[1], order[2], order[2]],
  );
  assert.deepEqual(
    (await f.held(groupId)).operations.map((o) => o.cleared),
    [1, 1, 0],
  );
  assert.equal((await f.rows()).foreignKeyViolations, 0);
  // The group goes on. The first turn is read without the deleted speaker's lines; its player bubble was that reply's to carry.
  await f.say(actor, groupId, '还在吗');
  await f.answered(actor, groupId);
  const later = await f.held(groupId);
  assert.equal(later.operations.length, 5);
  assert.deepEqual(
    later.requests
      .at(-2)!
      .messages.map((m: { authorKind: string; authorId: string }) => (m.authorKind === 'player' ? null : m.authorId)),
    [order[1], order[1], order[2], order[2], null],
  );
  assert.deepEqual(await f.call(`${API}/account/delete`, actor, { password: PASSWORD, confirm: '删除' }), {
    deleted: true,
    complete: true,
  });
  const empty = await f.held(groupId);
  assert.deepEqual([empty.messages, empty.publications, empty.requests], [0, 0, []]);
});

test('the admin settings over HTTP: an unknown path while the flag is off, read and saved once it is on', async (t) => {
  const f = await setup(t);
  const owner = await f.admin();
  const SYSTEM = `${API}/admin/system`;
  const saved = {
    requestId: randomUUID(),
    priceMultiplier: 2.5,
    maxSpeakers: 2,
    speakerWeights: [60, 40],
  };
  let probe = 0;
  for (const [action, input] of [
    ['read', {}],
    ['save', saved],
  ] as const)
    for (const as of [owner, { ...owner, csrf: 'wrong' }, client()]) {
      const who = { ...as, peer: `10.10.0.${++probe}` };
      assert.deepEqual(
        await seen(await f.request('POST', `${SYSTEM}/group-settings-${action}`, who, input)),
        await seen(await f.request('POST', `${SYSTEM}/no-such-action`, who, input)),
        action,
      );
    }
  await f.flag('testers');
  assert.deepEqual(await f.call(`${SYSTEM}/group-settings-read`, owner, {}), {
    priceMultiplier: 2,
    maxSpeakers: 3,
    speakerWeights: [45, 40, 15],
    canChange: true,
  });
  await f.call(`${SYSTEM}/group-settings-save`, { ...owner, csrf: 'wrong' }, saved, 403);
  const wrong = { ...saved, speakerWeights: [60, 30] };
  assert.equal((await f.call(`${SYSTEM}/group-settings-save`, owner, wrong, 400)).error.code, 'GROUP_SETTINGS_INVALID');
  const { requestId: _id, ...numbers } = saved;
  assert.deepEqual(await f.call(`${SYSTEM}/group-settings-save`, owner, saved), { ...numbers, duplicate: false });
  assert.deepEqual(await f.call(`${SYSTEM}/group-settings-read`, owner, {}), { ...numbers, canChange: true });
});

test('GROUP_CHAT is off while PLAYER_MODEL_CHOICE_ENABLED is not true: the business Worker starts and refuses a group send', async (t) => {
  const f = await topology54(t, undefined, {
    SIGNUP_BONUS_ENABLED: 'true',
    PLAYER_MODEL_CHOICE_ENABLED: 'true',
    PLAYER_TEXT_MODELS: 'deepseek',
    GROUP_CHAT: 'all',
  });
  await f.install();
  const player = await f.newPlayer(0);
  await f.business('/__test/register');
  const ask = async (path: string, status: number, body?: unknown) => {
    const headers = {
      cookie: player.cookie,
      'cf-connecting-ip': player.ip,
      ...(body === undefined ? {} : { origin, 'x-csrf-token': player.csrf, 'content-type': 'application/json' }),
    };
    const request = {
      action: 'edge',
      path: API + path,
      headers,
      ...(body === undefined ? {} : { method: 'POST', body }),
    };
    return (await (await f.call(request, status)).json()) as any;
  };
  const { group } = await ask('/groups', 201, { requestId: randomUUID(), characterIds: ['wei-guagua', 'jojo'] });
  assert.equal((await ask('/account', 200)).features.groupChat, true);
  await f.restart({ PLAYER_MODEL_CHOICE_ENABLED: 'false' });
  const bubble = { requestId: randomUUID(), text: '在吗' };
  assert.deepEqual(
    await ask(`/groups/${group.groupId}/bubbles`, 404, bubble),
    await ask(`/no-such-page/${group.groupId}/bubbles`, 404, bubble),
  );
  // What the page shows its switch by is gone too.
  assert.equal((await ask('/account', 200)).features.groupChat, undefined);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { localRuntime } from '../../../cloudflare/runtime.ts';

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
type Rows = { groups: number; members: number; events: number; foreignKeyViolations: number };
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
  return {
    fixture: runtime.call,
    request,
    call,
    boot,
    register,
    admin,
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
  await f.flag('testers');
  await invisibleTo(player.actor, 'testers');
  await invisibleTo(guest, 'testers');
  await f.call(GROUPS, tester.actor, body(), 201);
  assert.equal((await f.list(tester.actor)).length, 1);
  await f.flag('all');
  await f.call(GROUPS, player.actor, body(), 201);
  assert.equal(await page(), off);
  // A guest is told to register, and nothing is stored for it.
  assert.equal((await f.call(GROUPS, guest, undefined, 409)).error.code, 'PLAYER_LOGIN_REQUIRED');
  assert.equal((await f.call(GROUPS, guest, body(), 409)).error.code, 'PLAYER_LOGIN_REQUIRED');
  assert.equal((await f.rows()).groups, 2);
  await f.flag('off');
  await invisibleTo(tester.actor, 'off again');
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
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 1, foreignKeyViolations: 0 });
  const { name: _none, ...unnamed } = body();
  assert.equal((await f.call(GROUPS, actor, unnamed, 201)).group.name, '新建群聊');
  assert.deepEqual(await f.call(`${at}/delete`, actor, {}), { deleted: true });
  await f.call(`${at}/delete`, actor, {}, 404);
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 0, foreignKeyViolations: 0 });
});

test('below two available characters a group keeps everything but new turns: offline and back, then deleted; the group never blocks the deletion', async (t) => {
  const f = await setup(t);
  await f.flag('all');
  const owner = await f.admin();
  const { actor } = await f.register('a@example.com', '10.8.2.1');
  const sent = await f.call(
    `${API}/characters/wei-guagua/operations`,
    actor,
    { requestId: randomUUID(), text: '你好', delivery: 'voice' },
    202,
  );
  const until = async (ready: () => Promise<boolean>) => {
    for (const end = Date.now() + 30_000; !(await ready()); await sleep(100)) assert.ok(Date.now() < end, 'timed out');
  };
  await until(
    async () => (await f.call(`${API}/operations/${sent.operation.operationId}`, actor)).status === 'published',
  );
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
  assert.deepEqual(await f.rows(), { groups: 2, members: 3, events: 0, foreignKeyViolations: 0 });
  // The group that lost her can take another character, and can be deleted.
  const joined = await f.call(`${GROUPS}/${pair.groupId}/add-member`, actor, { characterId: 'chen-jimi' });
  assert.equal(joined.group.canChat, true);
  await f.call(`${GROUPS}/${pair.groupId}/delete`, actor, {});
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 0, foreignKeyViolations: 0 });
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
  };
  await removeOne(actor);
  for (let i = 0; i < 5; i++) await f.call(GROUPS, actor, body(), 201);
  assert.equal((await f.call(GROUPS, actor, body(), 409)).error.code, 'GROUP_LIMIT_REACHED');
  await removeOne(other);
  assert.deepEqual(await f.rows(), { groups: 7, members: 14, events: 2, foreignKeyViolations: 0 });
  // With the flag off again: the deletion does not depend on it.
  await f.flag('off');
  assert.deepEqual(await f.call(`${API}/account/delete`, actor, { password: PASSWORD, confirm: '删除' }), {
    deleted: true,
    complete: true,
  });
  assert.deepEqual(await f.rows(), { groups: 1, members: 2, events: 1, foreignKeyViolations: 0 });
  await f.flag('all');
  assert.equal((await f.list(other)).length, 1);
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

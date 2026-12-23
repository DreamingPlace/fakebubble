import assert from 'node:assert/strict';
import test from 'node:test';
import {
  installWebGroups,
  purgeGroupsCharacter,
  purgeGroupsWorld,
} from '../../../../apps/server/groups/web-groups-schema.ts';
import {
  GROUP_MEMBERS_MAX,
  GROUP_MEMBERS_MIN,
  GROUPS_PER_PLAYER,
  WebGroups,
} from '../../../../apps/server/groups/web-groups.ts';
import { webPublicFromEnv } from '../../../../config/web-public.ts';
import { tiersFixture } from '../../fixtures/invite-tiers.ts';

const code = (expected: string) => (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === expected;
const cast = (n: number) => Array.from({ length: n }, (_, i) => `character-${i}`);

function setup(t: test.TestContext, groupChat: 'testers' | 'all' | undefined = 'all') {
  const f = tiersFixture(t);
  installWebGroups(f.store);
  Object.assign(f.store, { groupChat });
  const groups = new WebGroups(f.store as never, { now: () => f.clock() });
  const player = (name: string, signedUp = true) => {
    const who = f.player(name, { signedUp });
    return { principalId: who.principalId, world_id: who.worldId };
  };
  let request = 0;
  const create = (owner: ReturnType<typeof player>, over: Record<string, unknown> = {}) =>
    groups.create(owner, { requestId: `request-${++request}`, name: '周末小队', characterIds: cast(2), ...over });
  const rows = (table: 'web_groups' | 'web_group_members') =>
    f.store.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n;
  return { ...f, groups, player, create, rows };
}

test('GROUP_CHAT is off unless it says testers or all, and refuses to start on anything else', () => {
  for (const value of [undefined, '', 'off']) assert.equal(webPublicFromEnv({ GROUP_CHAT: value }).groupChat, null);
  assert.equal(webPublicFromEnv({ GROUP_CHAT: 'testers' }).groupChat, 'testers');
  assert.equal(webPublicFromEnv({ GROUP_CHAT: 'all' }).groupChat, 'all');
  for (const value of ['true', 'ALL', ' all', 'on'])
    assert.throws(() => webPublicFromEnv({ GROUP_CHAT: value }), code('WEB_PUBLIC_CONFIG_INVALID_GROUP_CHAT'));
});

test('a group has 2 to 8 different members, in the order they were picked', (t) => {
  assert.deepEqual([GROUP_MEMBERS_MIN, GROUP_MEMBERS_MAX, GROUPS_PER_PLAYER], [2, 8, 6]);
  const { create, player, rows } = setup(t);
  const owner = player('a');
  for (const characterIds of [[], cast(1), cast(9), ['x', 'x'], ['x', 1], ['x', 'not an id'], 'x,y', undefined])
    assert.throws(() => create(owner, { characterIds }), code('GROUP_MEMBERS_INVALID'), JSON.stringify(characterIds));
  assert.equal(rows('web_groups') + rows('web_group_members'), 0, 'a refused group leaves no row');
  const picked = cast(8).reverse();
  assert.deepEqual(
    create(owner, { characterIds: picked }).group.members,
    picked.map((characterId) => ({ characterId, available: true })),
  );
  assert.equal(create(owner, { characterIds: cast(2) }).group.members.length, 2);
});

test('a name is trimmed, 1 to 20 characters, without control or direction characters', (t) => {
  const { create, groups, player } = setup(t);
  const owner = player('a');
  assert.equal(create(owner, { name: `  ${'好'.repeat(20)} ` }).group.name, '好'.repeat(20));
  const made = create(owner, { name: '👩‍🎤' }).group;
  for (const name of ['', '   ', '好'.repeat(21), 'a\nb', 'a\u202eb', 5, undefined]) {
    assert.throws(() => create(owner, { name }), code('GROUP_NAME_INVALID'));
    assert.throws(() => groups.rename(owner, made.groupId, name), code('GROUP_NAME_INVALID'));
  }
  assert.equal(groups.rename(owner, made.groupId, ' 新名字 ').group.name, '新名字');
  assert.equal(groups.list(owner).groups.find((g) => g.groupId === made.groupId)!.name, '新名字');
});

test('a player has at most 6 groups; deleting one frees the place; another player is not counted', (t) => {
  const { create, groups, player } = setup(t);
  const owner = player('a'),
    other = player('b');
  create(other);
  const made = Array.from({ length: 6 }, () => create(owner).group.groupId);
  assert.throws(() => create(owner), code('GROUP_LIMIT_REACHED'));
  assert.deepEqual(groups.delete(owner, made[0]!), { deleted: true });
  create(owner);
  assert.throws(() => create(owner), code('GROUP_LIMIT_REACHED'));
  assert.equal(groups.list(owner).groups.length, 6);
});

test('a repeated create answers the same group, also at the limit; the same id with another body is a conflict', (t) => {
  const { create, groups, player } = setup(t);
  const owner = player('a'),
    other = player('b');
  const first = create(owner, { requestId: 'same' });
  assert.equal(first.duplicate, false);
  for (let i = 0; i < 5; i++) create(owner);
  assert.deepEqual(create(owner, { requestId: 'same' }), { group: first.group, duplicate: true });
  assert.throws(() => create(owner, { requestId: 'same', name: '别的' }), code('IDEMPOTENCY_CONFLICT'));
  assert.throws(() => create(owner, { requestId: 'same', characterIds: cast(3) }), code('IDEMPOTENCY_CONFLICT'));
  assert.notEqual(create(other, { requestId: 'same' }).group.groupId, first.group.groupId);
  assert.equal(groups.list(owner).groups.length, 6);
});

test("another player's group cannot be seen, renamed or deleted", (t) => {
  const { create, groups, player, rows } = setup(t);
  const owner = player('a'),
    other = player('b');
  const { groupId } = create(owner).group;
  assert.deepEqual(groups.list(other).groups, []);
  assert.throws(() => groups.rename(other, groupId, '抢'), code('NOT_FOUND'));
  assert.throws(() => groups.delete(other, groupId), code('NOT_FOUND'));
  // The world is part of the scope: the right player in another world finds nothing either.
  assert.throws(() => groups.delete({ ...owner, world_id: other.world_id }, groupId));
  assert.equal(rows('web_groups'), 1);
});

test('who has groups: nobody when off, administrators’ own player accounts for testers, registered players for all', (t) => {
  const { create, groups, player, store } = setup(t);
  const registered = player('a'),
    guest = player('guest', false);
  assert.throws(() => create(guest), code('PLAYER_LOGIN_REQUIRED'));
  assert.throws(() => groups.list(guest), code('PLAYER_LOGIN_REQUIRED'));
  create(registered);

  Object.assign(store, { groupChat: 'testers' });
  assert.equal(groups.open(registered.principalId), false);
  assert.throws(() => create(registered), code('NOT_FOUND'));
  store.run("UPDATE web_admin_members SET email='a@example.com',password_hash='x' WHERE role='owner'");
  assert.equal(groups.open(registered.principalId), true);
  assert.equal(groups.open(guest.principalId), false);
  create(registered);

  Object.assign(store, { groupChat: undefined });
  assert.equal(groups.open(registered.principalId), false);
  assert.throws(() => groups.list(registered), code('NOT_FOUND'));
  assert.throws(() => create(registered), code('NOT_FOUND'));
});

test('a purge takes the groups of its own world only; a deleted character leaves every group and the groups stay', (t) => {
  const { create, groups, player, rows, store } = setup(t);
  const a = player('a'),
    b = player('b');
  create(a, { characterIds: cast(3) });
  create(b, { characterIds: cast(2) });
  purgeGroupsCharacter(store, 'character-0');
  assert.deepEqual(
    groups.list(a).groups.map((g) => [g.members.map((m) => m.characterId), g.readOnly]),
    [[['character-1', 'character-2'], false]],
  );
  const alone = groups.list(b).groups[0]!;
  assert.deepEqual([alone.members.map((m) => m.characterId), alone.readOnly], [['character-1'], true]);
  assert.throws(() => groups.rename(b, alone.groupId, '还在吗'), code('GROUP_READ_ONLY'));
  purgeGroupsWorld(store, a.world_id);
  assert.deepEqual([rows('web_groups'), rows('web_group_members')], [1, 1]);
  assert.deepEqual(groups.delete(b, alone.groupId), { deleted: true });
  assert.deepEqual([rows('web_groups'), rows('web_group_members')], [0, 0]);
});

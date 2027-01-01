import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GROUP_RENAMES_SCHEMA,
  installWebGroupEvents,
  installWebGroupRenames,
  installWebGroups,
  purgeGroupsCharacter,
  purgeGroupsWorld,
} from '../../../../apps/server/groups/web-groups-schema.ts';
import { installWebGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { WebGroups } from '../../../../apps/server/groups/web-groups.ts';
import { webPublicFromEnv } from '../../../../config/web-public.ts';
import {
  GROUP_DEFAULT_NAME,
  GROUP_MEMBERS_MAX,
  GROUP_MEMBERS_MIN,
  GROUPS_PER_PLAYER,
} from '../../../../packages/contracts/web-groups.ts';
import { tiersFixture } from '../../fixtures/invite-tiers.ts';

const code = (expected: string) => (error: unknown) =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === expected;
const cast = (n: number) => Array.from({ length: n }, (_, i) => `character-${i}`);

function setup(t: test.TestContext, groupChat: 'testers' | 'all' | undefined = 'all') {
  const f = tiersFixture(t);
  installWebGroups(f.store);
  installWebGroupEvents(f.store);
  installWebGroupRenames(f.store);
  installWebGroupSettings(f.store);
  Object.assign(f.store, { groupChat });
  const groups = new WebGroups(f.store as never, { now: () => f.clock() });
  const player = (name: string, signedUp = true) => {
    const who = f.player(name, { signedUp });
    return { principalId: who.principalId, world_id: who.worldId };
  };
  let request = 0;
  const create = (owner: ReturnType<typeof player>, over: Record<string, unknown> = {}) =>
    groups.create(owner, { requestId: `request-${++request}`, name: '周末小队', characterIds: cast(2), ...over });
  const rows = (table: 'web_groups' | 'web_group_members' | 'web_group_events' | 'web_group_renames') =>
    f.store.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n;
  const events = (groupId: string) =>
    f.store
      .all<{ seq: number; kind: string; character_id: string; created_at: number }>(
        'SELECT seq,kind,character_id,created_at FROM web_group_events WHERE group_id=? ORDER BY seq',
        groupId,
      )
      .map((row) => ({ ...row }));
  const renames = (groupId: string) =>
    f.store
      .all<{ seq: number; old_name: string; new_name: string; created_at: number }>(
        'SELECT seq,old_name,new_name,created_at FROM web_group_renames WHERE group_id=? ORDER BY seq',
        groupId,
      )
      .map((row) => ({ ...row }));
  return { ...f, groups, player, create, rows, events, renames };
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
  for (const name of ['', '   ', '好'.repeat(21), 'a\nb', 'a\u202eb', 5, null]) {
    assert.throws(() => create(owner, { name }), code('GROUP_NAME_INVALID'));
    assert.throws(() => groups.rename(owner, made.groupId, name), code('GROUP_NAME_INVALID'));
  }
  // Only creating a group has a default: a rename says what the new name is.
  assert.throws(() => groups.rename(owner, made.groupId, undefined), code('GROUP_NAME_INVALID'));
  assert.equal(create(owner, { name: undefined }).group.name, '新建群聊');
  assert.equal(GROUP_DEFAULT_NAME, '新建群聊');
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
    groups.list(a).groups.map((g) => [g.members.map((m) => m.characterId), g.canChat]),
    [[['character-1', 'character-2'], true]],
  );
  const alone = groups.list(b).groups[0]!;
  assert.deepEqual([alone.members.map((m) => m.characterId), alone.canChat], [['character-1'], false]);
  assert.equal(groups.rename(b, alone.groupId, '还在吗').group.name, '还在吗');
  purgeGroupsWorld(store, a.world_id);
  assert.deepEqual([rows('web_groups'), rows('web_group_members')], [1, 1]);
  assert.deepEqual(groups.delete(b, alone.groupId), { deleted: true });
  assert.deepEqual([rows('web_groups'), rows('web_group_members')], [0, 0]);
});

test('a member is added last and removed from anywhere; a group stays at 2 to 8 members', (t) => {
  const { create, groups, player, rows } = setup(t);
  const owner = player('a');
  const { groupId } = create(owner, { characterIds: cast(3) }).group;
  const ids = (view: { group: { members: { characterId: string }[] } }) =>
    view.group.members.map((member) => member.characterId.replace('character-', '')).join('');
  assert.equal(ids(groups.removeMember(owner, groupId, 'character-0')), '12');
  assert.throws(() => groups.removeMember(owner, groupId, 'character-1'), code('GROUP_MEMBERS_MINIMUM'));
  assert.throws(() => groups.removeMember(owner, groupId, 'character-0'), code('NOT_FOUND'), 'not a member any more');
  assert.equal(ids(groups.addMember(owner, groupId, 'character-0')), '120', 'a removed member comes back last');
  assert.throws(() => groups.addMember(owner, groupId, 'character-1'), code('GROUP_MEMBER_EXISTS'));
  for (const n of [3, 4, 5, 6, 7]) groups.addMember(owner, groupId, `character-${n}`);
  assert.throws(() => groups.addMember(owner, groupId, 'character-8'), code('GROUP_MEMBERS_FULL'));
  // Full, one leaves from the middle, one joins: the places are used again.
  groups.removeMember(owner, groupId, 'character-3');
  assert.equal(ids(groups.addMember(owner, groupId, 'character-8')), '12045678');
  for (const bad of ['not an id', '', 5, undefined, ['character-9']]) {
    assert.throws(() => groups.addMember(owner, groupId, bad), code('INVALID_REQUEST'));
    assert.throws(() => groups.removeMember(owner, groupId, bad), code('INVALID_REQUEST'));
  }
  assert.deepEqual([rows('web_group_members'), rows('web_group_events')], [8, 2]);
});

test('removing a member stores one event with no text; adding, renaming and a refused removal store no removal', (t) => {
  const { clock, create, events, groups, player } = setup(t);
  const owner = player('a'),
    other = player('b');
  const { groupId } = create(owner, { characterIds: cast(4) }).group;
  groups.addMember(owner, groupId, 'character-5');
  assert.throws(() => groups.removeMember(other, groupId, 'character-0'), code('NOT_FOUND'));
  assert.throws(() => groups.addMember(other, groupId, 'character-6'), code('NOT_FOUND'));
  assert.deepEqual(events(groupId), []);
  groups.removeMember(owner, groupId, 'character-2');
  assert.throws(() => groups.removeMember(owner, groupId, 'character-2'), code('NOT_FOUND'));
  groups.removeMember(owner, groupId, 'character-0');
  assert.deepEqual(events(groupId), [
    { seq: 1, kind: 'member-removed', character_id: 'character-2', created_at: clock() },
    { seq: 2, kind: 'member-removed', character_id: 'character-0', created_at: clock() },
  ]);
});

test('a rename stores the old and the new name in one sequence with the removals; the same name and a refused one store none', (t) => {
  const { clock, create, events, groups, player, renames } = setup(t);
  const owner = player('a'),
    other = player('b');
  const { groupId } = create(owner, { name: '周末小队', characterIds: cast(4) }).group;
  groups.rename(owner, groupId, ' 周末小队 ');
  assert.throws(() => groups.rename(owner, groupId, ''), code('GROUP_NAME_INVALID'));
  assert.throws(() => groups.rename(other, groupId, '抢'), code('NOT_FOUND'));
  assert.deepEqual(renames(groupId), []);
  groups.rename(owner, groupId, '一');
  groups.removeMember(owner, groupId, 'character-0');
  groups.rename(owner, groupId, '二');
  assert.deepEqual(renames(groupId), [
    { seq: 1, old_name: '周末小队', new_name: '一', created_at: clock() },
    { seq: 3, old_name: '一', new_name: '二', created_at: clock() },
  ]);
  const removal = { seq: 2, kind: 'member-removed', created_at: clock() };
  assert.deepEqual(events(groupId), [{ ...removal, character_id: 'character-0' }]);
  // The player's page is given the removals only.
  assert.deepEqual(
    groups.events(owner, groupId, 0, Number.MAX_SAFE_INTEGER).map((event) => [event.seq, event.kind]),
    [[2, 'member-removed']],
  );
});

test('the renames step stops on a leftover of its own names only, a changed table and a changed digest', (t) => {
  const { store } = setup(t);
  const stop = code('WEB_GROUP_RENAMES_SCHEMA_MISMATCH');
  const [ddl] = GROUP_RENAMES_SCHEMA.statements;
  const clear = () => {
    for (const name of GROUP_RENAMES_SCHEMA.names) store.run(`DROP TABLE IF EXISTS ${name}`);
  };
  assert.deepEqual(GROUP_RENAMES_SCHEMA.names, ['web_group_renames', 'web_group_renames_schema']);
  installWebGroupRenames(store);
  store.run(`UPDATE web_group_renames_schema SET sha256='${'0'.repeat(64)}'`);
  assert.throws(() => installWebGroupRenames(store), stop, 'another digest');
  clear();
  store.run(ddl!);
  assert.throws(() => installWebGroupRenames(store), stop, 'the table without its marker');
  clear();
  store.run('CREATE TABLE web_group_renames_of_another_step(x INTEGER)');
  installWebGroupRenames(store);
  store.run('ALTER TABLE web_group_renames ADD COLUMN extra TEXT');
  assert.throws(() => installWebGroupRenames(store), stop, 'a changed table');
});

test('a new turn needs two members who can chat; everything else works below that, and a new member opens it again', (t) => {
  const { create, groups, player, store } = setup(t);
  const owner = player('a');
  const { groupId } = create(owner, { characterIds: cast(3) }).group;
  assert.deepEqual(groups.requireTurn(owner, groupId), cast(3));
  // The two tables an online character is read from (the fixture has no catalog, where everyone is online): 1 is offline.
  store.run('CREATE TABLE web_character_schema(version INTEGER)');
  store.run('CREATE TABLE web_character_catalog(character_id TEXT)');
  for (const id of ['character-0', 'character-2']) store.run('INSERT INTO web_character_catalog VALUES (?)', id);
  assert.deepEqual(
    groups.requireTurn(owner, groupId),
    ['character-0', 'character-2'],
    'an offline member never speaks',
  );
  store.run("DELETE FROM web_character_catalog WHERE character_id='character-0'");
  assert.throws(() => groups.requireTurn(owner, groupId), code('GROUP_CHAT_NEEDS_MEMBERS'));
  assert.deepEqual(
    groups.list(owner).groups[0]!.members.map((member) => member.available),
    [false, false, true],
    'offline members stay in the list',
  );
  assert.equal(groups.removeMember(owner, groupId, 'character-1').group.members.length, 2, 'and can be removed');
  store.run('DROP TABLE web_character_catalog');
  store.run('DROP TABLE web_character_schema');
  assert.equal(groups.requireTurn(owner, groupId).length, 2, 'back online');
  purgeGroupsCharacter(store, 'character-0');
  assert.throws(() => groups.requireTurn(owner, groupId), code('GROUP_CHAT_NEEDS_MEMBERS'));
  assert.equal(groups.list(owner).groups[0]!.canChat, false);
  assert.equal(groups.rename(owner, groupId, '还能改名').group.canChat, false);
  assert.equal(groups.addMember(owner, groupId, 'character-4').group.canChat, true);
  assert.deepEqual(groups.requireTurn(owner, groupId), ['character-2', 'character-4']);
  assert.throws(() => groups.requireTurn(player('b'), groupId), code('NOT_FOUND'));
});

test("events leave with their group, their player and their character; another player's stay", (t) => {
  const { create, events, groups, player, renames, rows, store } = setup(t);
  const a = player('a'),
    b = player('b');
  const make = (owner: typeof a) => {
    const { groupId } = create(owner, { characterIds: cast(4) }).group;
    groups.removeMember(owner, groupId, 'character-0');
    groups.removeMember(owner, groupId, 'character-1');
    groups.rename(owner, groupId, '改名');
    return groupId;
  };
  const [first, second] = [make(a), make(a)],
    kept = make(b);
  groups.delete(a, first);
  assert.deepEqual([events(first).length, rows('web_group_events')], [0, 4]);
  assert.deepEqual([renames(first).length, rows('web_group_renames')], [0, 2]);
  purgeGroupsWorld(store, a.world_id);
  assert.deepEqual([events(second).length, rows('web_group_events'), rows('web_groups')], [0, 2, 1]);
  assert.deepEqual([renames(second).length, rows('web_group_renames')], [0, 1]);
  purgeGroupsCharacter(store, 'character-0');
  assert.deepEqual(
    events(kept).map((event) => event.character_id),
    ['character-1'],
    'a character deleted by the admin adds no event',
  );
  assert.equal(renames(kept).length, 1, 'a rename names no character, so it stays with its group');
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
});

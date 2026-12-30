import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { eraseDeletedConversationAudio } from '../../../../apps/server/characters/web-conversation-deletion.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { conversationSheets, conversationsFor } from '../../../../apps/server/export/web-export-conversations.ts';
import {
  ARCHIVE_TTL_MS,
  archivePlayerChats,
  characterFacts,
  sweepReviewArchive,
} from '../../../../apps/server/review/web-chat-review.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { ADMIN_PERMISSION_PRESETS, itemPermission } from '../../../../packages/contracts/web-admin-permissions.ts';
import { CAST, groupChatFixture, groupReplies } from '../../fixtures/group-chat.ts';

/** 测试对话 for a group, on the real pipeline: what is shown, to whom, and what is kept when the player goes. */
const [WEI, JOJO, JIMI] = CAST;
const origin = 'https://fixture.invalid';
const ipHash = 'a'.repeat(64);

function setup(t: TestContext) {
  const f = groupChatFixture(t);
  const { store, clock } = f;
  Object.assign(store, { chatReview: true });
  const application = f.restart();
  writeGroupSettings(store, clock.now(), 'owner', { priceMultiplier: 2, maxSpeakers: 2, speakerWeights: [0, 100] });
  const player = f.player('secret@example.com');
  store.run('INSERT INTO player_profile_versions VALUES (?,1,?,?)', player.world_id, '{"name":"旧名字"}', clock.now());
  store.run('INSERT INTO player_profile_versions VALUES (?,2,?,?)', player.world_id, '{"name":"阿泡"}', clock.now());
  const create = (name: string, characterIds: string[] = [WEI, JOJO, JIMI]) =>
    application.groups.create(player, { requestId: randomUUID(), name, characterIds }).group.groupId;
  const pipeline = groupReplies(f);
  const say = (groupId: string, text: string, mentions: string[] = []) =>
    application.turns.addGroupBubble(player, { requestId: randomUUID(), groupId, text, mentions, ipHash });
  const close = () => {
    f.advance(TURN_QUIET_MS);
    application.turns.pass();
  };
  const reply = async () => {
    await pipeline.reply();
    application.turns.pass();
  };
  /** Two bubbles answered by two members, the mentioned ones in that order. */
  const turn = async (groupId: string, text: string, mentions: string[]) => {
    say(groupId, text, mentions);
    close();
    await reply();
    await reply();
    f.advance(60_000);
  };
  const accounts = application.inviteAdmin;
  const signedIn = (token: string) => {
    const login = accounts.login(token, origin);
    return { cookie: login.cookie, csrf: login.csrf, origin };
  };
  const owner = signedIn(accounts.issueLoginGrant().token);
  const member = (permissions: string[], label: string) =>
    signedIn(
      accounts.issueMember(owner.cookie, owner.csrf, origin, {
        requestId: `issue-${label}`,
        label,
        memberId: null,
        permissions,
      }).token!,
    );
  const review = application.chatReview!;
  const list = (auth = owner, characterId: string | null = null) =>
    review.list(auth, { characterId, scope: null, page: 0 });
  const detail = (row: { characterId: string; code: string; archived: boolean }, auth = owner) =>
    review.detail(auth, { characterId: row.characterId, code: row.code, archived: row.archived, page: 0 });
  const remove = (row: { characterId: string; code: string; archived: boolean }) =>
    application.ownerOps.deleteConversations(owner, {
      requestId: randomUUID(),
      items: [{ characterId: row.characterId, code: row.code, archived: row.archived }],
    });
  const name = (characterId: string) => characterFacts(store, characterId).label;
  const groupsOf = (rows: ReturnType<typeof list>['rows']) =>
    rows.filter((row) => row.characterId.startsWith('group:'));
  return {
    ...f,
    application,
    player,
    create,
    say,
    close,
    turn,
    owner,
    member,
    review,
    list,
    detail,
    remove,
    name,
    groupsOf,
  };
}
type Lines = ReturnType<ReturnType<typeof setup>['detail']>['lines'];
const shape = (lines: Lines) => lines.map((l) => [l.speaker, l.character?.label ?? null, l.status, l.text]);

test('a group chat appears pseudonymised: the same code, each reply labelled with its character, the system lines in place', async (t) => {
  const f = setup(t);
  const groupId = f.create('阿泡的秘密小队');
  await f.turn(groupId, '我是阿泡，以前叫旧名字', [JOJO, WEI]);
  f.application.groups.removeMember(f.player, groupId, JIMI);
  f.advance(1000);
  f.say(groupId, '还在吗', [WEI]);
  f.close();
  // This turn's first speaker fails: the failed reply names her too.
  f.store.run(
    "UPDATE web_operations SET status='failed',quota_state='released',stage_version=stage_version+1,failure_code='PROVIDER_FAILED' WHERE status='queued'",
  );
  f.application.turns.pass();
  // A private chat with one of the members, so the two kinds can be told apart.
  f.application.turns.addBubble(f.player, { requestId: 'private', characterId: WEI, text: '私聊的话', ipHash });
  f.close();

  const rows = f.list().rows;
  assert.equal(rows.length, 2);
  const [row] = f.groupsOf(rows);
  const own = rows.find((r) => r.characterId === WEI)!;
  assert.match(row!.label, /^群聊-[A-Z2-9]{4}-[A-Z2-9]{7}$/);
  assert.equal(row!.code, own.code, 'the one code of the player');
  assert.deepEqual([row!.messages, row!.failed, row!.archived, row!.expiresOn], [4, 1, false, null]);
  assert.equal(own.failed, 0, "the group's failed reply is not the private chat's");

  const shown = f.detail(row!);
  assert.deepEqual(shape(shown.lines), [
    ['player', null, 'ok', '我是〔昵称〕，以前叫〔昵称〕'],
    ['character', f.name(JOJO), 'ok', `${JOJO}接话`],
    ['character', f.name(WEI), 'ok', `${WEI}接话`],
    ['system', f.name(JIMI), 'ok', `玩家把${f.name(JIMI)}踢出了群聊`],
    ['player', null, 'ok', '还在吗'],
    ['character', f.name(WEI), 'failed', ''],
  ]);
  assert.deepEqual(
    shape(f.detail(own).lines),
    [['player', null, 'ok', '私聊的话']],
    'nothing of the group is in the private transcript, a failed reply neither',
  );

  const csv = f.review.export(f.owner, { characterId: row!.characterId, code: row!.code, archived: false });
  assert.equal(csv.lines, 6);
  assert.deepEqual(
    csv.csv
      .trim()
      .split('\r\n')
      .slice(1)
      .map((line) => line.split(',')[2]),
    ['player', f.name(JOJO), f.name(WEI), 'system', 'player', f.name(WEI)],
  );
  // The 角色 filter keeps its characters, and finds the groups a character has spoken in.
  assert.deepEqual(
    f.list().characters.map((c) => c.characterId),
    [WEI],
  );
  assert.deepEqual(
    [JOJO, WEI, JIMI].map((id) => f.list(f.owner, id).rows.length),
    [1, 2, 0],
  );
  // Neither the player nor the group is named anywhere: no nickname, group name, address or id.
  const audit = f.store.all("SELECT target_id FROM web_admin_audit WHERE action LIKE 'chat-review-%'");
  for (const text of [f.list(), shown, csv, audit].map((value) => JSON.stringify(value)))
    for (const forbidden of [
      '阿泡',
      '旧名字',
      '秘密小队',
      'secret@',
      groupId,
      f.player.principalId,
      f.player.world_id,
      f.player.player_id,
    ])
      assert.ok(!text.includes(forbidden), forbidden);
});

test('who may see it is unchanged: the owner and 查看测试对话; any other administrator is refused the group as the rest', async (t) => {
  const f = setup(t);
  const groupId = f.create('小队');
  await f.turn(groupId, '你好', [JOJO, WEI]);
  const [row] = f.groupsOf(f.list().rows);
  const reader = f.member(['conversations.read'], 'reader');
  assert.deepEqual(f.list(reader).rows, [row]);
  assert.equal(f.detail(row!, reader).lines.length, 3);
  const others = [
    ...['co-writer', 'operations'].map((id) =>
      ADMIN_PERMISSION_PRESETS.find((preset) => preset.id === id)!.items.map(itemPermission),
    ),
    ['category.characters', 'cocreation.manage'],
  ];
  const refused = { code: 'ADMIN_PERMISSION_REQUIRED' };
  for (const [index, permissions] of others.entries()) {
    const auth = f.member(permissions, `other-${index}`);
    assert.throws(() => f.list(auth), refused);
    assert.throws(() => f.detail(row!, auth), refused);
    assert.throws(
      () => f.review.export(auth, { characterId: row!.characterId, code: row!.code, archived: false }),
      refused,
    );
  }
  assert.throws(() => f.detail(row!, { cookie: '', csrf: '', origin }), { code: 'ADMIN_UNAUTHORIZED' });
  // Another player's code does not open this group, and a group has no "every conversation" export of its own.
  assert.throws(() => f.detail({ ...row!, code: row!.code === 'AAAA' ? 'BBBB' : 'AAAA' }), { code: 'NOT_FOUND' });
  assert.throws(() => f.review.export(f.owner, { characterId: row!.characterId, code: null, archived: null }), {
    code: 'INVALID_REQUEST',
  });
});

test('retention: the purge keeps a group like a private chat, anonymously and for 180 days, and it reads the same', async (t) => {
  const f = setup(t);
  // Both groups begin in one second: each still has its own transcript.
  const first = f.create('一');
  const second = f.create('二', [WEI, JIMI]);
  await f.turn(first, '我是阿泡', [JOJO, WEI]);
  f.application.groups.removeMember(f.player, first, JIMI);
  await f.turn(second, '第二个群', [JIMI, WEI]);
  f.store.run(`UPDATE messages SET created_at=(SELECT min(created_at) FROM messages) WHERE author_kind='player'`);
  const live = f.groupsOf(f.list().rows);
  assert.equal(new Set(live.map((row) => row.characterId)).size, 2);
  const before = new Map(live.map((row) => [row.characterId, f.detail(row)]));

  const { principalId, world_id: worldId } = f.player;
  const now = f.clock.now();
  assert.equal(
    f.store.transaction(() => archivePlayerChats(f.store, principalId, worldId, now)),
    7,
  );
  f.store.run(
    "UPDATE web_guest_retention SET state='purging',started_at=1,expires_at=2 WHERE principal_id=?",
    principalId,
  );
  const kept = f.groupsOf(f.list().rows);
  assert.equal(kept.length, 2);
  for (const row of kept) {
    const was = live.find((r) => r.characterId === row.characterId)!;
    assert.deepEqual([row.archived, row.label, row.messages, row.lastAt], [true, was.label, 3, was.lastAt]);
    assert.ok(row.expiresOn);
    assert.deepEqual(f.detail(row).lines, before.get(row.characterId)!.lines);
  }
  assert.deepEqual(
    [JOJO, WEI, JIMI].map((id) => f.list(f.owner, id).rows.length),
    [1, 2, 1],
    'a system line is not something the removed character said',
  );
  const stored = JSON.stringify(f.store.all('SELECT * FROM web_review_archive'));
  for (const forbidden of ['阿泡', first, second, principalId, worldId]) assert.ok(!stored.includes(forbidden));
  // The table export holds private chats only: no group line is taken for one.
  const filters = { from: null, to: null, characterId: null, writer: null, model: null, status: null };
  const sheets = conversationSheets(conversationsFor(f.store, now, { ...filters, scope: null, players: [] }));
  assert.ok(!JSON.stringify(sheets).includes('群聊-'));
  // The owner removes one archived group; the other stays until its day.
  assert.deepEqual(f.remove(kept[0]!), { deleted: 1, skipped: 0 });
  assert.deepEqual(
    f.groupsOf(f.list().rows).map((row) => row.label),
    [kept[1]!.label],
  );
  sweepReviewArchive(f.store, now + ARCHIVE_TTL_MS - 1);
  assert.equal(f.list().total, 1);
  sweepReviewArchive(f.store, now + ARCHIVE_TTL_MS);
  assert.equal(f.list().total, 0);
});

test("the owner's deletion takes one group's lines and system lines; the other group, the private chats and the group itself stay", async (t) => {
  const f = setup(t);
  const first = f.create('一'),
    second = f.create('二');
  await f.turn(first, '第一个群', [JOJO, WEI]);
  f.application.groups.removeMember(f.player, first, JIMI);
  await f.turn(second, '第二个群', [JOJO, WEI]);
  const rows = f.groupsOf(f.list().rows);
  const target = rows.find((row) => f.detail(row).lines[0]!.text === '第一个群')!;
  const other = rows.find((row) => row !== target)!;
  assert.deepEqual(f.remove(target), { deleted: 1, skipped: 0 });
  await eraseDeletedConversationAudio(f.store, f.clock);
  assert.deepEqual(f.list().rows, [other], 'the other group keeps its key');
  assert.throws(() => f.detail(target), { code: 'NOT_FOUND' });
  assert.deepEqual(f.remove(target), { deleted: 0, skipped: 0 }, 'a key from an old list finds nothing');
  assert.equal(f.store.get('SELECT 1 FROM web_group_events'), undefined);
  assert.equal(f.application.groups.list(f.player).groups.length, 2);
  // The group can be used again, as a new conversation under a new key.
  await f.turn(first, '又来了', [JOJO, WEI]);
  assert.equal(f.list().total, 2);
  assert.ok(!f.list().rows.some((row) => row.characterId === target.characterId));
  // A group with a reply in flight is skipped, not touched.
  f.say(second, '等一下', [JOJO]);
  f.close();
  assert.deepEqual(f.remove(other), { deleted: 0, skipped: 1 });
});

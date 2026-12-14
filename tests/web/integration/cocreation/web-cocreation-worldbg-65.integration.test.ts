import assert from 'node:assert/strict';
import test from 'node:test';
import { routeWebAccountAdmin } from '../../../../apps/server/admin/web-account-admin-routes.ts';
import {
  castDigest,
  latestPublication,
  publishDraft,
  readDraft,
  saveDraft,
} from '../../../../apps/server/cast/cast-store.ts';
import { cocreationSheets } from '../../../../apps/server/cocreation/web-cocreation-export.ts';
import { purgeCocreation } from '../../../../apps/server/cocreation/web-cocreation-purge.ts';
import { routeWebCocreation } from '../../../../apps/server/cocreation/web-cocreation-routes.ts';
import { WebCocreationWorldbg } from '../../../../apps/server/cocreation/web-cocreation-worldbg.ts';
import { installCocreationWorldbg } from '../../../../apps/server/cocreation/web-cocreation-worldbg-schema.ts';
import { DomainError, RetryAfterError } from '../../../../packages/domain/errors.ts';
import { WORLDBG_LIMITS, worldbgDay } from '../../../../packages/contracts/cocreation-worldbg.ts';
import { CAST_LIMITS } from '../../../../packages/contracts/web-cast.ts';
import { T0, DAY, origin, tiersFixture } from '../../fixtures/invite-tiers.ts';
import { sampleCastRaw, sampleId } from '../../fixtures/cast-sample.ts';
import { installCocreationMarks } from '../../../../apps/server/cocreation/web-cocreation-marks-schema.ts';
import { installCocreationRelations } from '../../../../apps/server/cocreation/web-cocreation-relations-schema.ts';
import { installCocreationWordings } from '../../../../apps/server/cocreation/web-cocreation-wordings-schema.ts';

const code = (work: () => unknown) => {
  try {
    work();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    if (error instanceof Error) return error.message;
    throw error;
  }
  return 'ok';
};
const midnightUtc8 = Math.floor((T0 + 8 * 3_600_000) / DAY) * DAY - 8 * 3_600_000;
const ids = Array.from({ length: 15 }, (_, i) => sampleId(i));
const OWN_TEXT = '老街尽头其实有一座废弃的灯塔，大家都不太提起它。';

/** Part 65: schema 131 + the runtime steps, the sample cast as draft, a real points machinery. */
function setup(t: test.TestContext) {
  const f = tiersFixture(t, { stats: true, extras: true, cocreation: true });
  f.setNow(midnightUtc8 + 3_600_000);
  f.store.db.exec(
    'CREATE TABLE web_character_catalog(character_id TEXT PRIMARY KEY, version INTEGER, position INTEGER) STRICT',
  );
  ids.forEach((id, index) => {
    f.store.run('INSERT INTO character_templates(id,version,config_json) VALUES (?,1,?)', id, '{}');
    f.store.run('INSERT INTO web_character_catalog VALUES (?,1,?)', id, 14 - index);
  });
  const tokens = new Map<string, string>();
  const identity = {
    authorizeWrite(token: string, csrf: string, from: string) {
      if (csrf !== 'csrf-ok' || from !== origin) throw new DomainError('CSRF_INVALID');
      const principalId = tokens.get(token);
      if (!principalId) throw new DomainError('SESSION_EXPIRED');
      return { principalId, world_id: 'w', player_id: 'p', kind: 'guest' as const };
    },
  };
  let n = 0;
  installCocreationMarks(f.store);
  installCocreationRelations(f.store);
  installCocreationWordings(f.store);
  installCocreationWorldbg(f.store);
  const co = new WebCocreationWorldbg(
    f.store,
    { now: () => f.clock() },
    identity as never,
    f.accounts,
    Buffer.alloc(32, 7),
    () => `wb-${++n}`,
  );
  const player = (name: string, signedUp = true) => {
    const who = f.player(name, { signedUp });
    tokens.set(who.token, who.principalId);
    return who;
  };
  const guest = (name: string) => player(name, false);
  const send = (who: { token: string }, requestId: string, text: unknown = OWN_TEXT, ip?: string) =>
    co.submitWorldbg(who.token, 'csrf-ok', origin, { requestId, text }, ip);
  const raw = sampleCastRaw();
  const draft = (patch: Record<string, unknown> = {}) =>
    saveDraft(f.store as never, f.clock(), readDraft(f.store as never).revision, { ...raw, ...patch });
  const manager = f.member(['cocreation.manage', 'cocreation.read', 'cast.edit', 'cast.read'], 'Manager');
  const reader = f.member(['cocreation.read'], 'Reader');
  const castless = f.member(['cocreation.manage', 'cocreation.read'], 'Castless');
  const state = (who: { token: string }) => co.worldbgState(who.token, 'csrf-ok', origin);
  const list = (auth = manager, over: Record<string, unknown> = {}) =>
    co.worldbgList(auth, { status: null, starred: null, query: null, before: null, ...over });
  return { f, co, player, guest, send, draft, manager, reader, castless, state, list, raw, tokens };
}

test('65 schema: a runtime step, digest-checked; a table of the family stops the start with its STOP code; no numbered migration', (t) => {
  const s = setup(t);
  assert.ok(s.f.store.get("SELECT 1 FROM sqlite_master WHERE name='web_cocreation_worldbg_schema'"));
  installCocreationWorldbg(s.f.store as never);
  s.f.store.run("UPDATE web_cocreation_worldbg_schema SET sha256='x'");
  assert.equal(
    code(() => installCocreationWorldbg(s.f.store as never)),
    'WEB_COCREATION_WORLDBG_SCHEMA_MISMATCH',
  );
  const clean = tiersFixture(t, { stats: true, extras: true, cocreation: true });
  clean.store.db.exec('CREATE TABLE web_cocreation_worldbg_items(x INTEGER)');
  assert.equal(
    code(() => installCocreationWorldbg(clean.store as never)),
    'WEB_COCREATION_WORLDBG_SCHEMA_MISMATCH',
  );
  // narrow guard: tables of OTHER co-creation steps never trip it (a fresh install that already has 39 / 39b / 59 tables starts)
  const other = tiersFixture(t, { stats: true, extras: true, cocreation: true });
  installCocreationMarks(other.store);
  installCocreationRelations(other.store);
  installCocreationWordings(other.store);
  installCocreationWorldbg(other.store);
  new WebCocreationWorldbg(other.store, { now: () => T0 }, {} as never, other.accounts, Buffer.alloc(32, 1), () => 'x');
  assert.ok(other.store.get("SELECT 1 FROM sqlite_master WHERE name='web_cocreation_worldbg_schema'"));
  assert.ok(other.store.get("SELECT 1 FROM sqlite_master WHERE name='web_cocreation_relation_schema'"));
  assert.ok(other.store.get("SELECT 1 FROM sqlite_master WHERE name='web_cocreation_marks_schema'"));
});

test('65 player: the screen shows the PUBLISHED background (not the draft) and what is left today', (t) => {
  const s = setup(t),
    ann = s.player('ann');
  assert.deepEqual(s.state(ann), { background: null, limit: 3, remaining: 3, available: true });
  s.draft({ world: { background: '草稿里的世界' } });
  assert.equal(s.state(ann).background, null, 'a saved but unpublished draft is not shown');
  const rev = readDraft(s.f.store as never).revision;
  publishDraft(s.f.store as never, s.f.clock(), rev);
  assert.equal(s.state(ann).background, '草稿里的世界');
  s.draft({ world: { background: '又改了一版，还没发布' } });
  assert.equal(s.state(ann).background, '草稿里的世界', 'the live text stays until the next publish');
  assert.equal(
    code(() => s.co.worldbgState(ann.token, 'bad', origin)),
    'CSRF_INVALID',
  );
  assert.equal(
    code(() => s.co.worldbgState('nope', 'csrf-ok', origin)),
    'SESSION_EXPIRED',
  );
});

test('65 submit: stored as sent, idempotent per request id, content checks, up to 1500 code points', (t) => {
  const s = setup(t),
    ann = s.player('ann');
  const first = s.send(ann, 'r1');
  assert.deepEqual({ ...first, submissionId: 'x' }, { submissionId: 'x', duplicate: false, remaining: 2 });
  assert.equal(s.f.store.get<{ body: string }>('SELECT body FROM web_cocreation_worldbg_items')!.body, OWN_TEXT);
  assert.deepEqual(s.send(ann, 'r1'), { ...first, duplicate: true, remaining: 2 }, 'a replay stores nothing new');
  assert.equal(s.f.store.get<{ n: number }>('SELECT count(*) n FROM web_cocreation_worldbg_items')!.n, 1);
  assert.equal(
    code(() => s.send(ann, 'r1', '同一个请求号，别的内容')),
    'IDEMPOTENCY_CONFLICT',
  );
  for (const bad of ['', '   ', 'a\nb', 'a\u0000b', 5, null, 'x'.repeat(1501)])
    assert.equal(
      code(() => s.send(ann, 'r2', bad)),
      'WORLDBG_TEXT_INVALID',
      `refused: ${JSON.stringify(bad)?.slice(0, 20)}`,
    );
  assert.equal(
    code(() => s.send(ann, 'bad id!', 'x')),
    'INVALID_REQUEST',
  );
  const long = '长'.repeat(WORLDBG_LIMITS.text);
  s.send(ann, 'r3', long);
  assert.equal(
    s.f.store.get<{ n: number }>('SELECT max(length(body)) n FROM web_cocreation_worldbg_items')!.n,
    1500,
    'a whole story fits, nothing is cut',
  );
  assert.equal(
    code(() => s.co.submitWorldbg(ann.token, 'bad', origin, { requestId: 'r9', text: 'x' })),
    'CSRF_INVALID',
  );
  assert.equal(
    code(() => s.co.submitWorldbg(ann.token, 'csrf-ok', 'https://evil.example', { requestId: 'r9', text: 'x' })),
    'CSRF_INVALID',
  );
  assert.equal(
    code(() => s.co.submitWorldbg('nope', 'csrf-ok', origin, { requestId: 'r9', text: 'x' })),
    'SESSION_EXPIRED',
  );
});

test('65 limit: 3 per account per UTC+8 day, the 4th is refused with the time to tomorrow; the next UTC+8 day opens again', (t) => {
  const s = setup(t),
    ann = s.player('ann'),
    bob = s.player('bob');
  // the day turns at 16:00 UTC: a suggestion at 15:59 UTC and one at 16:00 UTC are on different days
  const start = midnightUtc8;
  assert.equal(worldbgDay(start), worldbgDay(start + DAY - 1));
  assert.notEqual(worldbgDay(start + DAY - 1), worldbgDay(start + DAY));
  s.f.setNow(start + DAY - 60_000);
  s.send(ann, 'a');
  s.send(ann, 'b');
  assert.equal(s.send(ann, 'c').remaining, 0);
  assert.equal(s.state(ann).remaining, 0);
  try {
    s.send(ann, 'd');
    assert.fail('the fourth is refused');
  } catch (error) {
    assert.ok(error instanceof RetryAfterError);
    assert.equal(error.code, 'WORLDBG_DAILY_LIMIT');
    assert.equal(error.retryAfterMs, 60_000, 'the wait is the time to the next UTC+8 midnight');
  }
  assert.equal(
    s.f.store.get<{ n: number }>('SELECT count(*) n FROM web_cocreation_worldbg_items')!.n,
    3,
    'nothing written',
  );
  assert.equal(s.send(bob, 'x').remaining, 2, 'the limit is per account');
  assert.equal(s.send(ann, 'c').duplicate, true, 'an exact replay of an accepted one is not a new suggestion');
  s.f.setNow(start + DAY);
  assert.equal(s.state(ann).remaining, 3);
  assert.equal(s.send(ann, 'e').remaining, 2, 'the next UTC+8 day');
});

test('65 limit: the per-IP daily cap of co-creation notes applies, and a replay does not count', (t) => {
  const s = setup(t),
    ip = 'a'.repeat(64);
  const players = Array.from({ length: 31 }, (_, i) => s.guest(`g${i}`));
  players.slice(0, 30).forEach((who, i) => s.send(who, `r${i}`, OWN_TEXT, ip));
  assert.equal(
    code(() => s.send(players[30]!, 'r30', OWN_TEXT, ip)),
    'COCREATION_IP_LIMIT',
  );
  assert.equal(
    code(() => s.send(players[30]!, 'r30', OWN_TEXT, 'b'.repeat(64))),
    'ok',
  );
  assert.equal(s.send(players[0]!, 'r0', OWN_TEXT, ip).duplicate, true);
});

test('65 guest: a guest suggests like everyone, the same checks; adoption pays a guest nothing, now or later', (t) => {
  const s = setup(t),
    g = s.guest('visitor');
  assert.equal(s.send(g, 'g1').remaining, 2);
  assert.equal(
    code(() => s.send(g, 'g2', '  ')),
    'WORLDBG_TEXT_INVALID',
  );
  s.send(g, 'g3');
  s.send(g, 'g4');
  assert.equal(
    code(() => s.send(g, 'g5')),
    'WORLDBG_DAILY_LIMIT',
  );
  const [first] = s.list().items;
  const before = s.f.balance(g.principalId);
  const out = s.co.worldbgAdopt(s.manager, first!.id);
  assert.equal(out.paid, 0);
  assert.equal(s.f.balance(g.principalId), before, 'a guest earns nothing');
  s.co.worldbgUnadopt(s.manager, first!.id);
  s.co.worldbgAdopt(s.manager, first!.id);
  assert.equal(s.f.balance(g.principalId), before, 'and nothing later either');
});

test('65 adopt: +20 exactly once (an undo and a second adoption pay nothing), audited, the item moves to 已处理', (t) => {
  const s = setup(t),
    ann = s.player('ann');
  s.send(ann, 'r1');
  const [item] = s.list().items;
  const before = s.f.balance(ann.principalId)!;
  assert.deepEqual(
    (({ paid, adopted, status }) => ({ paid, adopted, status }))(s.co.worldbgAdopt(s.manager, item!.id)),
    { paid: 20, adopted: true, status: 'processed' },
  );
  assert.equal(s.f.balance(ann.principalId), before + 20);
  s.co.worldbgAdopt(s.manager, item!.id);
  assert.equal(s.f.balance(ann.principalId), before + 20, 'adopting again pays nothing');
  s.co.worldbgUnadopt(s.manager, item!.id);
  assert.equal(s.f.balance(ann.principalId), before + 20, 'an undo takes nothing back');
  const again = s.co.worldbgAdopt(s.manager, item!.id);
  assert.equal(s.f.balance(ann.principalId), before + 20, 'adopting after the undo pays nothing again');
  assert.equal(again.paid, 20, 'the item still shows what it earned');
  assert.equal(
    s.f.store.get<{ n: number }>("SELECT count(*) n FROM web_points_events WHERE source='cocreation_adopted'")!.n,
    1,
    'one ledger event',
  );
  assert.ok(s.f.store.get("SELECT 1 FROM web_admin_audit WHERE action='worldbg-adopted'"));
  // a reader may read but not adopt
  assert.equal(
    code(() => s.co.worldbgAdopt(s.reader, item!.id)),
    'ADMIN_PERMISSION_REQUIRED',
  );
  assert.equal(s.list(s.reader).items.length, 1);
});

test('65 marks: per-item 不采纳 / 复制 / 标为已处理, status, star, note, search; the inbox is paged', (t) => {
  const s = setup(t),
    ann = s.player('ann'),
    bob = s.player('bob');
  s.send(ann, 'a', '灯塔的故事');
  s.f.setNow(s.f.clock() + 1000);
  s.send(bob, 'b', '雨季很长');
  const all = s.list();
  assert.deepEqual(
    all.items.map((i) => i.firstLine),
    ['雨季很长', '灯塔的故事'],
    'newest first',
  );
  assert.equal(all.newCount, 2);
  assert.ok(all.items.every((i) => /^玩家#[0-9a-f]{4}$/.test(i.pseudonym)));
  assert.equal(s.list(s.manager, { query: '灯塔' }).items.length, 1);
  assert.equal(s.list(s.manager, { query: '100%_' }).items.length, 0, 'LIKE wildcards are escaped');
  const [bobItem, annItem] = all.items;
  assert.equal(s.co.worldbgMark(s.manager, bobItem!.id, 'rejected').status, 'processed');
  assert.equal(s.list(s.manager, { status: 'new' }).items.length, 1);
  assert.equal(s.list(s.manager, { status: 'processed' }).items[0]!.how, 'rejected');
  s.co.worldbgMark(s.manager, bobItem!.id, null);
  assert.equal(s.list().items.find((i) => i.id === bobItem!.id)!.how, null);
  s.co.worldbgStar(s.manager, annItem!.id, true);
  assert.equal(s.list(s.manager, { starred: true }).items.length, 1);
  s.co.worldbgNote(s.manager, annItem!.id, '备注：可用');
  assert.equal(s.list(s.manager, { query: '备注' }).items.length, 1);
  s.co.worldbgSetStatus(s.manager, [annItem!.id], 'archived');
  assert.equal(s.list(s.manager, { status: 'archived' }).items.length, 1);
  assert.equal(
    code(() => s.co.worldbgMark(s.manager, annItem!.id, 'bogus')),
    'INVALID_REQUEST',
  );
  assert.equal(
    code(() => s.co.worldbgMark(s.reader, annItem!.id, 'copied')),
    'ADMIN_PERMISSION_REQUIRED',
  );
  assert.equal(
    code(() => s.co.worldbgDetail(s.manager, 'nope')),
    'NOT_FOUND',
  );
  // the player's text and identity never change after insert
  assert.throws(
    () => s.f.store.run("UPDATE web_cocreation_worldbg_items SET body='x' WHERE id=?", annItem!.id),
    /WEB_COCREATION_WORLDBG_IMMUTABLE/,
  );
});

test('an adopted or marked world-background suggestion is in 已处理 (single items) by its handled time', (t) => {
  const s = setup(t),
    ann = s.player('ann'),
    bob = s.player('bob');
  s.send(ann, 'a', '灯塔的故事');
  s.f.setNow(s.f.clock() + 1000);
  s.send(bob, 'b', '雨季很长');
  const [bobItem, annItem] = s.list().items;
  assert.deepEqual(s.co.handled(s.manager, { before: null }).items, []);
  s.f.setNow(s.f.clock() + 1000);
  s.co.worldbgAdopt(s.manager, annItem!.id);
  s.f.setNow(s.f.clock() + 1000);
  s.co.worldbgMark(s.manager, bobItem!.id, 'copied');
  const items = s.co.handled(s.reader, { before: null }).items;
  assert.deepEqual(
    items.map((i) => [i.source, i.id, i.item, i.how, i.characterId, i.firstLine]),
    [
      ['worldbg', bobItem!.id, null, 'copied', null, '雨季很长'],
      ['worldbg', annItem!.id, null, 'adopted', null, '灯塔的故事'],
    ],
  );
  assert.ok(items.every((i) => /^玩家#[0-9a-f]{4}$/.test(i.pseudonym)));
  assert.ok(items[0]!.handledAt > items[1]!.handledAt, 'newest handled first');
  s.co.worldbgMark(s.manager, bobItem!.id, null);
  assert.deepEqual(
    s.co.handled(s.manager, { before: null }).items.map((i) => i.id),
    [annItem!.id],
  );
});

test('65 加入草稿: writes the cast DRAFT only, at the current revision; the published world stays until 发布', (t) => {
  const s = setup(t),
    ann = s.player('ann');
  s.draft();
  publishDraft(s.f.store as never, s.f.clock(), readDraft(s.f.store as never).revision);
  const live = latestPublication(s.f.store as never)!.doc.world.background;
  s.send(ann, 'r1');
  const [item] = s.list().items;
  const detail = s.co.worldbgDetail(s.manager, item!.id);
  assert.equal(detail.text, OWN_TEXT);
  assert.equal(detail.draft!.background, s.raw.world.background);
  assert.equal(detail.draft!.hash, castDigest(s.raw.world.background));
  assert.equal(s.co.worldbgDetail(s.reader, item!.id).draft, null, 'no cast.read, no draft text');
  const next = `${s.raw.world.background}\n${OWN_TEXT}`;
  const before = readDraft(s.f.store as never).revision;
  const saved = s.co.worldbgAddToDraft(s.manager, { id: item!.id, base: detail.draft!.hash, text: next });
  assert.equal(saved.castRevision, before + 1);
  assert.equal(readDraft(s.f.store as never).doc.world.background, next);
  assert.equal(
    latestPublication(s.f.store as never)!.doc.world.background,
    live,
    'nothing is live until the owner publishes',
  );
  assert.equal(
    s.f.store.get<{ n: number }>('SELECT count(*) n FROM web_cast_publications')!.n,
    1,
    'no publication was written',
  );
  // adopting is separate: 加入草稿 alone paid nothing and marked nothing
  assert.equal(s.list().items[0]!.adopted, false);
  assert.equal(
    s.f.store.get<{ n: number }>("SELECT count(*) n FROM web_points_events WHERE source='cocreation_adopted'")!.n,
    0,
  );
  // a repeat of the same save changes nothing
  assert.equal(
    s.co.worldbgAddToDraft(s.manager, { id: item!.id, base: detail.draft!.hash, text: next }).duplicate,
    true,
  );
  assert.equal(readDraft(s.f.store as never).revision, before + 1);
  // a stale box (the draft moved on) is refused, never overwritten
  assert.equal(
    code(() => s.co.worldbgAddToDraft(s.manager, { id: item!.id, base: detail.draft!.hash, text: `${next}!` })),
    'WORLDBG_DRAFT_CHANGED',
  );
  assert.equal(
    code(() => s.co.worldbgAddToDraft(s.castless, { id: item!.id, base: castDigest(next), text: `${next}!` })),
    'ADMIN_PERMISSION_REQUIRED',
  );
  assert.equal(
    code(() =>
      s.co.worldbgAddToDraft(s.manager, {
        id: item!.id,
        base: castDigest(next),
        text: 'x'.repeat(CAST_LIMITS.worldBackground + 1),
      }),
    ),
    'WORLDBG_DRAFT_TOO_LONG',
  );
  // Part 65 (owner: the field limit is 3000, was 1000): exactly 3000 characters is accepted, one more is not
  assert.equal(CAST_LIMITS.worldBackground, 3_000);
  assert.equal(
    code(() => s.co.worldbgAddToDraft(s.manager, { id: item!.id, base: castDigest(next), text: '长'.repeat(3_001) })),
    'WORLDBG_DRAFT_TOO_LONG',
  );
  // publishing is the owner's existing 版本 control: only then does it go live
  publishDraft(s.f.store as never, s.f.clock(), readDraft(s.f.store as never).revision);
  assert.equal(s.state(ann).background, next);
});

test('65 export: the new kind, the anonymous code only; no player id, no admin note; a character filter leaves it out', (t) => {
  const s = setup(t),
    ann = s.player('ann');
  s.send(ann, 'r1', `${OWN_TEXT} 邮箱 ann@example.com`);
  const [item] = s.list().items;
  s.co.worldbgNote(s.manager, item!.id, '备注-不导出');
  s.co.worldbgAdopt(s.manager, item!.id);
  const pseudonym = s.co.pseudonym(ann.principalId);
  const sheet = (filters: Record<string, unknown> = {}) =>
    cocreationSheets(s.f.store, s.f.accounts, (id) => s.co.pseudonym(id), s.f.owner, filters)[0]!;
  const one = sheet();
  assert.equal(one.rows.length, 1);
  const row = one.rows[0]!;
  assert.equal(row[1], pseudonym);
  assert.equal(row[2], '世界背景');
  assert.ok(String(row[7]).startsWith(OWN_TEXT), 'the text itself');
  assert.equal(row[8], '已处理');
  assert.equal(row[10], '是');
  assert.equal(row[12], 20);
  const flat = JSON.stringify(one.rows);
  assert.ok(!flat.includes(ann.principalId), 'no principal id');
  assert.ok(!flat.includes(item!.id), 'no suggestion id');
  assert.ok(!flat.includes('备注-不导出'), 'no administrators’ note');
  assert.equal(sheet({ status: 'new' }).rows.length, 0);
  assert.equal(sheet({ status: 'processed' }).rows.length, 1);
  assert.equal(sheet({ query: '灯塔' }).rows.length, 1);
  assert.equal(sheet({ characterId: ids[0] }).rows.length, 0);
  assert.equal(sheet({ starred: true }).rows.length, 0);
});

test('65 purge: a suggestion goes with its player and with nobody else', (t) => {
  const s = setup(t),
    ann = s.player('ann'),
    bob = s.player('bob');
  s.send(ann, 'a');
  s.send(bob, 'b');
  purgeCocreation(s.f.store as never, { principalId: ann.principalId, characterId: ids[0]! });
  assert.equal(
    s.f.store.get<{ n: number }>('SELECT count(*) n FROM web_cocreation_worldbg_items')!.n,
    2,
    'a per-character scope never reaches it',
  );
  purgeCocreation(s.f.store as never, { characterId: ids[0]! });
  assert.equal(s.f.store.get<{ n: number }>('SELECT count(*) n FROM web_cocreation_worldbg_items')!.n, 2);
  purgeCocreation(s.f.store as never, { principalId: ann.principalId });
  assert.deepEqual(
    s.f.store
      .all<{ principal_id: string }>('SELECT principal_id FROM web_cocreation_worldbg_items')
      .map((r) => r.principal_id),
    [bob.principalId],
  );
});

test('65 routes: player and admin paths take exactly their keys and the session / CSRF / Origin checks', async (t) => {
  const s = setup(t),
    ann = s.player('ann');
  const base = { method: 'POST', origin, csrf: 'csrf-ok', playerToken: ann.token, trustedIpHash: 'c'.repeat(64) };
  const call = (path: string, body: unknown, over: Record<string, unknown> = {}) =>
    routeWebCocreation(s.co, { ...base, path: `/api/web/local/cocreation/${path}`, body, ...over } as never);
  assert.equal((call('worldbg-state', {}) as { status: number }).status, 200);
  const sent = call('worldbg', { requestId: 'r1', text: OWN_TEXT }) as { status: number; body: { duplicate: boolean } };
  assert.equal(sent.status, 201);
  assert.equal((call('worldbg', { requestId: 'r1', text: OWN_TEXT }) as { status: number }).status, 200);
  assert.equal(
    code(() => call('worldbg', { requestId: 'r2', text: 'x', extra: 1 })),
    'INVALID_REQUEST',
  );
  assert.equal(
    code(() => call('worldbg-state', { x: 1 })),
    'INVALID_REQUEST',
  );
  assert.equal(
    code(() => call('worldbg', { requestId: 'r2', text: 'x' }, { playerToken: undefined })),
    'AUTH_REQUIRED',
  );
  assert.equal(
    code(() => call('worldbg', { requestId: 'r2', text: 'x' }, { csrf: undefined })),
    'CSRF_INVALID',
  );
  assert.equal(
    code(() => call('worldbg', { requestId: 'r2', text: 'x' }, { trustedIpHash: undefined })),
    'WEB_TRUSTED_IP_REQUIRED',
  );
  assert.equal(
    code(() => call('worldbg', { requestId: 'r2', text: 'x' }, { method: 'GET' })),
    'NOT_FOUND',
  );
  // admin
  const admin = async (action: string, body: unknown, auth = s.manager) =>
    routeWebAccountAdmin(
      s.f.accounts,
      {
        method: 'POST',
        path: `/api/web/local/admin/cocreation/worldbg/${action}`,
        body,
        adminCookie: auth.cookie,
        csrf: auth.csrf,
        origin: auth.origin,
      } as never,
      undefined,
      s.co,
    );
  const listed = (await admin('list', { status: null, starred: null, query: null, before: null }))!.body as {
    items: { id: string }[];
  };
  assert.equal(listed.items.length, 1);
  const id = listed.items[0]!.id;
  assert.equal(((await admin('adopt', { id }))!.body as { paid: number }).paid, 20);
  assert.equal(((await admin('detail', { id }))!.body as { text: string }).text, OWN_TEXT);
  await assert.rejects(admin('adopt', { id, extra: 1 }), /INVALID_REQUEST/);
  await assert.rejects(admin('adopt', { id }, { ...s.manager, csrf: 'wrong' }));
});

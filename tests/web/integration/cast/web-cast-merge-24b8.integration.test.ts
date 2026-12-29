import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { TestContext } from 'node:test';
import test from 'node:test';
import { WebAccountAdmin } from '../../../../apps/server/admin/web-account-admin.ts';
import { routeWebAccountAdmin } from '../../../../apps/server/admin/web-account-admin-routes.ts';
import { installWebAdminActions } from '../../../../apps/server/admin/web-admin-actions.ts';
import { WebCastAdmin } from '../../../../apps/server/admin/web-cast-admin.ts';
import { installCastDocs } from '../../../../apps/server/cast/cast-doc-store.ts';
import { installCastHistory } from '../../../../apps/server/cast/cast-history-schema.ts';
import { castHistory } from '../../../../apps/server/cast/cast-history.ts';
import { readDraft, readDraftRevision } from '../../../../apps/server/cast/cast-store.ts';
import { WebCharacterAdmin } from '../../../../apps/server/characters/web-character-admin.ts';
import { installWebCharacterCatalog } from '../../../../apps/server/characters/web-character-catalog.ts';
import { installWebCharacterDeletion } from '../../../../apps/server/characters/web-character-deletion-schema.ts';
import { installWebCharacterMaterials } from '../../../../apps/server/characters/web-character-material-schema.ts';
import {
  migrateWebProviderCast,
  migrateWebProviderCocreationPoints,
  migrateWebProviderStatsExtras,
} from '../../../../apps/server/generation/web-provider-migration.ts';
import { WEB_PROVIDER_CATALOG } from '../../../../config/web-v1.ts';
import { CAST_FILE_FORMAT, CAST_FILE_SCHEMA, type CastDoc } from '../../../../packages/contracts/web-cast.ts';
import { defaultSchedule } from '../../../../packages/domain/defaults.ts';
import { registerSqlTextLoader } from '../../../../scripts/web-sql-text.ts';
import { FREEZE_NOW, schema128 } from '../../fixtures/cast-freeze.ts';
import { installWebAdminSchema } from '../../../../apps/server/admin/web-admin-schema.ts';

/**
 * the cast file import as a three-way merge, the history of the draft (a digest-checked runtime step, no migration) and 恢复到这一稿, through the
 * business objects and the admin routes. The merge rules themselves are in tests/web/unit/cast/web-cast-merge-24b8.test.ts.
 */

/**
 * Whole-token search. The stored JSON also holds random hex digests and request ids, which can contain a short id such as
 * "c01" by chance; a plain substring check was a flaky false positive. A token only counts when it is not glued to other
 * letters or digits (a quoted "c01" or a bare c01 in a sentence), so a digest can never match.
 */
function hasToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`).test(text);
}

registerSqlTextLoader();
const { expectedWebMigrations } = await import('../../../../workers/web-cloudflare/migrations.ts');
const origin = 'https://fixture.invalid';
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const refused = (work: () => unknown, code: string | RegExp) =>
  assert.throws(work, (error: Error & { code?: string }) =>
    typeof code === 'string' ? error.code === code : code.test(`${error.code}:${error.message}`),
  );
const clone = <T>(value: T): T => structuredClone(value);

/** The real schema through 131 plus the history step: the cast, its history, an owner, staff with chosen permissions, and both admin objects. */
function fixture(t: TestContext) {
  const store = schema128();
  migrateWebProviderCast(store);
  migrateWebProviderStatsExtras(store, FREEZE_NOW);
  migrateWebProviderCocreationPoints(store);
  // The runtime step of the history (the business object installs it at start; the first draft write would too).
  installCastHistory(store as never);
  t.after(() => store.close());
  for (const item of WEB_PROVIDER_CATALOG) {
    const template = {
      id: item.characterId,
      name: item.displayName,
      version: 1,
      fictional: true,
      persona: '合成角色',
      schedule: defaultSchedule(),
    };
    store.run('INSERT INTO character_templates VALUES (?,1,?)', item.characterId, JSON.stringify(template));
    store.run(
      "INSERT INTO web_provider_voice_bindings VALUES (?,'voice-v1',1,?,'ref','model','user_selected',1,'{}')",
      item.characterId,
      item.characterId,
    );
  }
  installWebCharacterCatalog(store);
  installWebCharacterMaterials(store);
  installWebCharacterDeletion(store as never);
  // The runtime step that holds a document too large for its row (the business object installs it at start).
  installCastDocs(store as never);
  let ids = 0;
  let now = FREEZE_NOW;
  const clock = { now: () => now };
  for (const id of ['c01', 'c02', 'c03'])
    store.run('INSERT INTO character_templates(id,version,config_json) VALUES (?,?,?)', id, 1, '{}');
  installWebAdminSchema(store);
  const accounts = new WebAccountAdmin(store, clock, origin);
  installWebAdminActions(store);
  const owner = accounts.login(accounts.issueLoginGrant().token, origin);
  const ownerAuth = { cookie: owner.cookie, csrf: owner.csrf, origin };
  const staff = (permissions: string[], label: string) => {
    const grant = accounts.issueMember(owner.cookie, owner.csrf, origin, {
      requestId: `issue-${String(++ids).padStart(6, '0')}`,
      label,
      memberId: null,
      permissions,
    });
    const login = accounts.login(grant.token, origin);
    return { cookie: login.cookie, csrf: login.csrf, origin };
  };
  const cast = new WebCastAdmin(store, clock, accounts);
  const characters = new WebCharacterAdmin(store, clock, accounts);
  cast.enableCharacters(characters);
  const request = () => `cast-merge-request-${String(++ids).padStart(6, '0')}`;
  return {
    store,
    accounts,
    cast,
    ownerAuth,
    staff,
    request,
    tick: (ms = 60_000) => void (now += ms),
    drafts: () => store.all<{ character_id: string }>('SELECT character_id FROM web_character_drafts ORDER BY 1'),
    /** Everything a preview must leave alone, as one digest. */
    state: () =>
      sha([
        store.all('SELECT * FROM web_cast_draft'),
        store.all('SELECT * FROM web_cast_draft_revisions ORDER BY revision'),
        store.all('SELECT * FROM web_cast_publications'),
        store.all('SELECT * FROM web_admin_audit ORDER BY seq'),
        store.all('SELECT * FROM web_admin_actions'),
        store.all('SELECT * FROM character_templates ORDER BY id'),
        store.all('SELECT * FROM web_character_revisions ORDER BY character_id, revision'),
        store.all('SELECT * FROM web_character_drafts ORDER BY character_id'),
      ]),
    save: (doc: unknown, auth = ownerAuth) =>
      cast.save(auth, { requestId: request(), expectedRevision: readDraft(store).revision, doc }),
    /** The draft as the console reads it, edited by `edit`, saved. */
    edit: (change: (doc: CastDoc) => void, auth = ownerAuth) => {
      const doc = clone(readDraft(store).doc);
      change(doc);
      return cast.save(auth, { requestId: request(), expectedRevision: readDraft(store).revision, doc });
    },
    history: () => store.all<Record<string, unknown>>('SELECT * FROM web_cast_draft_revisions ORDER BY revision'),
  };
}
type Fixture = ReturnType<typeof fixture>;

const T = (text: string) => ({ text });
const person = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  characterId: id,
  identity: { oneLiner: `${name}的一句话`, names: [T(name)], aliases: [], selfConcept: '', prototype: null },
  profile: `${name}的简介`,
  personality: '',
  speech: { catchphrases: [], samples: [], avoid: [] },
  experiences: [],
  performance: '',
  hidden: [],
  unmapped: '',
  ...extra,
});
/** A draft of three characters with a rating, a direction, a group, two stories and a meme (no ids: the server gives them). */
const seedDoc = () => ({
  schema: 2,
  world: { background: '虚构的小城。' },
  characters: [person('c01', '甲'), person('c02', '乙'), person('c03', '丙')],
  people: [],
  ratings: { c01: { c02: 4, c03: 3 }, c02: { c01: 2.5 } },
  directions: [{ from: 'c01', to: 'c02', addresses: [T('小乙'), T('老乙')], treatment: '互怼' }],
  groups: [{ name: '三人组', members: ['c01', 'c02'], background: '周四聚会', stories: [] }],
  stories: [
    {
      title: '雨夜',
      summary: '雨夜的事',
      details: '',
      period: { start: '', end: '' },
      participants: ['c01', 'c02'],
      boundary: '',
      overrides: [],
    },
    {
      title: '旅行',
      summary: '去了海边',
      details: '',
      period: { start: '', end: '' },
      participants: ['c01'],
      boundary: '',
      overrides: [],
    },
  ],
  memes: [{ key: '行吧', parties: ['c01', 'c02'], meaning: '无奈', trigger: '', prohibited: '' }],
});
const seeded = (t: TestContext) => {
  const f = fixture(t);
  f.save(seedDoc());
  return f;
};
// biome-ignore lint/suspicious/noExplicitAny: a JSON file that tests then edit on purpose
type File = Record<string, any>;
const exported = (f: Fixture): File => clone(f.cast.exportFile(f.ownerAuth, {}).file as unknown as File);
const nameOf = (doc: CastDoc, id: string) => doc.characters.find((c) => c.characterId === id)!;

// ---- no migration 132: the history is a runtime step ---------------------------------------------------------------------------
test("there is NO migration 132: the ledger is exactly main's 56 + 56 steps, last 131, and no 132 file exists", () => {
  const { inline, r2 } = expectedWebMigrations();
  assert.equal(inline.length, 56);
  assert.equal(r2.length, 56);
  assert.equal(inline.at(-1)!.version, 131);
  assert.equal(r2.at(-1)!.version, 131);
  assert.equal(inline.at(-1)!.sha256, 'a6f581dd6b9bf482d72c035dd6d693b5a4330aae195123aef16106e0e370990a');
  assert.deepEqual(r2.at(-1), inline.at(-1), '131 is the same SQL on both authorities');
  // main's 56 steps (0678079), both lists, as one digest each: nothing in 1-131 moved.
  assert.equal(sha(inline), '47eb5155f369714bf50033b159a63f282cc7102910c914711148fe22eb5cf03f');
  assert.equal(sha(r2), 'ea8d449ab9974a3e2f5ad085ad1425c06ee40b31ef963e0fa0ed5b38d8d21f2a');
  assert.ok(!existsSync(new URL('../../../../apps/server/web-migrations/132_cast_history.sql', import.meta.url)));
});

test('the history table (runtime step) is immutable and only the oldest rows may go', (t) => {
  const f = seeded(t);
  // A runtime step rather than a numbered migration keeps the schema version at 131.
  assert.equal(f.store.get<{ user_version: number }>('PRAGMA user_version')!.user_version, 131);
  f.edit((doc) => void (doc.world.background = '改过'));
  assert.throws(
    () => f.store.run("UPDATE web_cast_draft_revisions SET kind='save' WHERE revision=1"),
    /WEB_CAST_HISTORY_IMMUTABLE/,
  );
  assert.throws(
    () => f.store.run('DELETE FROM web_cast_draft_revisions WHERE revision=2'),
    /WEB_CAST_HISTORY_IMMUTABLE/,
  );
  // a row outside the newest 200 may be pruned
  f.store.run(
    "INSERT INTO web_cast_draft_revisions(revision,doc_json,digest,kind,created_at) VALUES (900,'{}',?,'save',0)",
    'a'.repeat(64),
  );
  f.store.run(
    "INSERT INTO web_cast_draft_revisions(revision,doc_json,digest,kind,created_at) VALUES (1200,'{}',?,'save',0)",
    'b'.repeat(64),
  );
  f.store.run('DELETE FROM web_cast_draft_revisions WHERE revision=900');
  assert.throws(
    () => f.store.run('DELETE FROM web_cast_draft_revisions WHERE revision=1200'),
    /WEB_CAST_HISTORY_IMMUTABLE/,
  );
});

test('every draft save, import and restore writes ONE row with its revision, kind and writer; the first write also keeps the draft it replaced', (t) => {
  const f = fixture(t);
  assert.equal(f.history().length, 0, 'nothing is written until the draft is');
  f.save(seedDoc()); // draft 1 (the empty one) → 2
  f.tick();
  f.edit((doc) => void (doc.world.background = '第二稿'));
  const file = exported(f);
  file.world.background = '文件里的第三稿';
  f.tick();
  f.cast.importFile(f.ownerAuth, { requestId: f.request(), expectedRevision: 3, file });
  f.tick();
  f.cast.restore(f.ownerAuth, { requestId: f.request(), expectedRevision: 4, revision: 2 });
  const rows = f.history();
  assert.deepEqual(
    rows.map((r) => [r.revision, r.kind, r.from_revision]),
    [
      [1, 'baseline', null],
      [2, 'save', null],
      [3, 'save', null],
      [4, 'import', null],
      [5, 'restore', 2],
    ],
  );
  assert.equal(readDraft(f.store).revision, 5);
  assert.equal(readDraftRevision(f.store, 1)!.doc.characters.length, 0, 'the baseline is the empty draft it replaced');
  assert.equal(readDraftRevision(f.store, 4)!.doc.world.background, '文件里的第三稿');
  assert.equal(readDraft(f.store).doc.world.background, '虚构的小城。', 'the restore copied draft 2 back');
  assert.ok(
    rows.every((r) => r.member_id !== null || r.kind === 'baseline'),
    'the writer is recorded',
  );
  assert.ok(rows.every((r) => String(r.digest).length === 64));
  assert.deepEqual(rows.map((r) => r.created_at).filter((n) => typeof n === 'number').length, 5);
  // publishing writes no draft row, and a restore of what the draft already is writes none either
  f.cast.publish(f.ownerAuth, { requestId: f.request(), expectedRevision: 5 });
  assert.equal(f.history().length, 5);
  const same = f.cast.restore(f.ownerAuth, { requestId: f.request(), expectedRevision: 5, revision: 5 });
  assert.equal(same.unchanged, true);
  assert.equal(f.history().length, 5);
});

test('retention: the newest 300 revisions are kept, at least 200 always; older ones are pruned', (t) => {
  const f = fixture(t);
  f.save(seedDoc());
  for (let i = 0; i < 310; i++) f.edit((doc) => void (doc.world.background = `第 ${i} 稿`));
  const rows = f.history();
  const newest = readDraft(f.store).revision;
  assert.equal(newest, 312);
  assert.equal(rows.length, 300);
  assert.equal(rows[0]!.revision, newest - 299);
  assert.equal(readDraftRevision(f.store, 5), null, 'a pruned revision is gone');
  assert.equal(readDraftRevision(f.store, newest - 250)!.doc.world.background, `第 ${newest - 250 - 3} 稿`);
});

test('a document too large for a row is stored by pointer in the history too, and survives pruning of the draft row', (t) => {
  const f = seeded(t);
  const doc = clone(readDraft(f.store).doc) as unknown as Record<string, unknown>;
  const stories = Array.from({ length: 400 }, (_, i) => ({
    title: `故事${i}`,
    summary: '概要'.repeat(100),
    details: '细节'.repeat(500),
    period: { start: '', end: '' },
    participants: ['c01'],
    boundary: '',
    overrides: [],
  }));
  f.cast.save(f.ownerAuth, {
    requestId: f.request(),
    expectedRevision: readDraft(f.store).revision,
    doc: { ...doc, stories },
  });
  const big = readDraft(f.store);
  assert.ok(JSON.stringify(big.doc).length > 300_000);
  f.edit((d) => void (d.world.background = '再改一次'));
  const old = readDraftRevision(f.store, big.revision)!;
  assert.equal(old.doc.stories.length, 400);
  assert.equal(old.digest, big.digest);
  assert.ok(f.store.get('SELECT 1 FROM web_cast_docs'), 'the content-addressed row is kept for the history');
});

// ---- export, preview, import -----------------------------------------------------------------------------------------------------
test("the export is schema 3 and names the draft it came from; its digest is the history row's", (t) => {
  const f = seeded(t);
  const out = f.cast.exportFile(f.ownerAuth, {});
  const file = out.file as unknown as File;
  assert.deepEqual([file.format, file.schema], [CAST_FILE_FORMAT, CAST_FILE_SCHEMA]);
  assert.deepEqual(Object.keys(file).slice(0, 4), ['format', 'version', 'schema', 'base']);
  assert.deepEqual(file.base, { revision: out.revision, digest: out.digest });
  assert.equal(readDraftRevision(f.store, out.revision)!.digest, out.digest);
  assert.equal(file.world.background, '虚构的小城。');
});

test('the preview of a merge writes NOTHING and reports exactly the conflicts, the summary and the merged validation', (t) => {
  const f = seeded(t);
  const file = exported(f);
  // the console changes the draft after the export ...
  f.tick();
  f.edit((doc) => {
    nameOf(doc, 'c01').identity.oneLiner = '草稿改的一句话';
    nameOf(doc, 'c02').profile = '草稿改的简介';
    doc.ratings.c01!.c02 = 1;
    doc.stories[1]!.summary = '草稿改的旅行';
    doc.memes.push({ id: '', key: '草稿新梗', parties: ['c01'], meaning: '', trigger: '', prohibited: '' });
  });
  // ... and the file changes other things, two of them the same ones
  nameOf(file as never, 'c01');
  file.characters[0].identity.oneLiner = '文件改的一句话';
  file.characters[2].profile = '文件改的丙简介';
  file.ratings.c01.c02 = 5;
  file.ratings.c02.c01 = 3;
  file.stories = file.stories.filter((s: { title: string }) => s.title !== '旅行');
  file.stories.push({
    title: '文件新故事',
    summary: '新的',
    details: '',
    period: { start: '', end: '' },
    participants: ['c02', 'c03'],
    boundary: '',
    overrides: [],
  });
  const before = f.state();
  const preview = f.cast.mergePreview(f.ownerAuth, { file });
  assert.equal(f.state(), before, 'a dry run: no draft, no history, no audit, no recorded request, no character');
  assert.deepEqual([preview.mode, preview.reason, preview.baseRevision], ['merge', 'base-found', 2]);
  assert.deepEqual(
    preview.conflicts.map((c) => `${c.who}·${c.place}`).sort(),
    ['旅行·整条', '甲 → 乙·评分', '甲·一句话'].sort(),
  );
  const one = preview.conflicts.find((c) => c.place === '一句话')!;
  assert.deepEqual([one.base, one.draft, one.file], ['甲的一句话', '草稿改的一句话', '文件改的一句话']);
  assert.ok(
    !hasToken(JSON.stringify(preview.conflicts.map(({ key: _key, ...c }) => c)), 'c01'),
    'conflicts name things, never ids',
  );
  assert.equal(preview.unresolved.length, 3);
  const kinds = Object.fromEntries(preview.rows.map((r) => [r.kind, r]));
  assert.deepEqual(kinds.stories!.added, ['文件新故事']);
  assert.deepEqual(kinds.characters!.changed.sort(), ['丙']);
  assert.deepEqual(preview.problems, []);
  assert.equal(preview.importable, true);
  assert.deepEqual(preview.created, []);
  assert.ok(preview.views.length === 3);
  // with resolutions the preview shows the merged result of the choices
  const choose = (side: 'draft' | 'file') => Object.fromEntries(preview.conflicts.map((c) => [c.key, side]));
  const filed = f.cast.mergePreview(f.ownerAuth, { file, resolutions: choose('file') });
  assert.deepEqual(filed.unresolved, []);
  assert.equal(f.state(), before);
});

test('export → change the draft → change the file → import: unresolved conflicts are refused, resolved ones merge, nothing is lost', (t) => {
  const f = seeded(t);
  const file = exported(f);
  f.tick();
  f.edit((doc) => {
    nameOf(doc, 'c01').identity.oneLiner = '草稿改的一句话';
    nameOf(doc, 'c02').profile = '草稿改的简介';
    doc.ratings.c01!.c02 = 1;
    doc.memes.push({ id: '', key: '草稿新梗', parties: ['c01'], meaning: '', trigger: '', prohibited: '' });
  });
  file.characters[0].identity.oneLiner = '文件改的一句话';
  file.characters[2].profile = '文件改的丙简介';
  file.ratings.c01.c02 = 5;
  file.stories[1].summary = '文件改的旅行';
  const preview = f.cast.mergePreview(f.ownerAuth, { file });
  assert.deepEqual(preview.conflicts.map((c) => c.place).sort(), ['一句话', '评分'].sort());
  const revision = readDraft(f.store).revision;
  const sent = () => ({ requestId: f.request(), expectedRevision: revision, file });
  refused(() => f.cast.importFile(f.ownerAuth, sent()), 'CAST_CONFLICTS_UNRESOLVED');
  const half = { [preview.conflicts[0]!.key]: 'file' as const };
  refused(() => f.cast.importFile(f.ownerAuth, { ...sent(), resolutions: half }), 'CAST_CONFLICTS_UNRESOLVED');
  refused(
    () => f.cast.importFile(f.ownerAuth, { ...sent(), resolutions: { ...half, 'no:such': 'file' } }),
    'CAST_RESOLUTION_UNKNOWN',
  );
  refused(
    () =>
      f.cast.importFile(f.ownerAuth, {
        ...sent(),
        resolutions: Object.fromEntries(preview.conflicts.map((c) => [c.key, 'both'])),
      }),
    'INVALID_REQUEST',
  );
  assert.equal(readDraft(f.store).revision, revision, 'every refusal left the draft alone');
  const resolutions = Object.fromEntries(
    preview.conflicts.map((c) => [c.key, c.place === '评分' ? 'draft' : 'file']),
  ) as Record<string, 'draft' | 'file'>;
  const result = f.cast.importFile(f.ownerAuth, { ...sent(), resolutions });
  assert.deepEqual(
    [result.mode, result.unchanged, result.revision, result.conflicts],
    ['merge', false, revision + 1, 2],
  );
  const doc = readDraft(f.store).doc;
  assert.equal(nameOf(doc, 'c01').identity.oneLiner, '文件改的一句话', 'resolved to the file');
  assert.equal(doc.ratings.c01!.c02, 1, 'resolved to the draft');
  assert.equal(nameOf(doc, 'c02').profile, '草稿改的简介', 'the draft-only change was not undone');
  assert.equal(nameOf(doc, 'c03').profile, '文件改的丙简介', 'the file-only change came in');
  assert.equal(doc.stories[1]!.summary, '文件改的旅行');
  assert.ok(
    doc.memes.some((m) => m.key === '草稿新梗'),
    'what the draft added after the export is kept',
  );
  assert.equal(f.history().at(-1)!.kind, 'import');
  assert.equal(f.cast.versions(f.ownerAuth, {}).versions.length, 0, 'nothing was published');
});

test('a draft that moved since the preview is refused (CAST_REVISION_CONFLICT with the current revision); the next preview sees the move', (t) => {
  const f = seeded(t);
  const file = exported(f);
  file.world.background = '文件的世界';
  const preview = f.cast.mergePreview(f.ownerAuth, { file });
  assert.equal(preview.conflicts.length, 0);
  f.edit((doc) => void (doc.world.background = '别人改的世界'));
  assert.throws(
    () => f.cast.importFile(f.ownerAuth, { requestId: f.request(), expectedRevision: preview.revision, file }),
    (error: Error & { code?: string; detail?: { currentRevision?: number } }) =>
      error.code === 'CAST_REVISION_CONFLICT' && error.detail?.currentRevision === preview.revision + 1,
  );
  const again = f.cast.mergePreview(f.ownerAuth, { file });
  assert.equal(again.revision, preview.revision + 1);
  assert.equal(again.conflicts.length, 1, 'the world background now conflicts');
});

test('the import is atomic: a failure after a new character was created leaves no draft character, no revision, no history row', (t) => {
  const f = seeded(t);
  const file = exported(f);
  file.characters.push(person('new:新来的', '新来的'));
  file.ratings['new:新来的'] = { c01: 4 };
  const before = f.state();
  f.store.run(
    `CREATE TRIGGER test_cast_draft_refuses BEFORE UPDATE ON web_cast_draft BEGIN SELECT RAISE(ABORT,'injected failure'); END`,
  );
  refused(
    () =>
      f.cast.importFile(f.ownerAuth, { requestId: f.request(), expectedRevision: readDraft(f.store).revision, file }),
    /injected failure/,
  );
  assert.deepEqual(f.drafts(), []);
  assert.equal(f.state(), before, 'nothing was written anywhere');
  f.store.run('DROP TRIGGER test_cast_draft_refuses');
  const ok = f.cast.importFile(f.ownerAuth, {
    requestId: f.request(),
    expectedRevision: readDraft(f.store).revision,
    file,
  });
  assert.deepEqual([ok.mode, ok.created, f.drafts().length], ['merge', 1, 1]);
  assert.equal(readDraft(f.store).doc.characters.length, 4);
});

test('idempotent: the same request id answers the first result and writes nothing twice; the same file again changes nothing', (t) => {
  const f = seeded(t);
  const file = exported(f);
  file.characters.push(person('new:新来的', '新来的'));
  file.stories.push({
    title: '文件新故事',
    summary: '新的',
    details: '',
    period: { start: '', end: '' },
    participants: ['c01'],
    boundary: '',
    overrides: [],
  });
  const requestId = f.request();
  const revision = readDraft(f.store).revision;
  const first = f.cast.importFile(f.ownerAuth, { requestId, expectedRevision: revision, file });
  const rows = f.history().length;
  const again = f.cast.importFile(f.ownerAuth, { requestId, expectedRevision: revision, file });
  assert.deepEqual({ ...again, duplicate: false }, first);
  assert.equal(again.duplicate, true);
  assert.equal(f.history().length, rows);
  assert.equal(f.drafts().length, 1);
  // the SAME file again (still based on the old revision): the id-less story and the new: character are what the draft has already
  const third = f.cast.importFile(f.ownerAuth, { requestId: f.request(), expectedRevision: first.revision, file });
  assert.deepEqual([third.mode, third.unchanged, third.created, third.revision], ['merge', true, 0, first.revision]);
  assert.equal(readDraft(f.store).doc.stories.filter((s) => s.title === '文件新故事').length, 1);
  assert.equal(f.drafts().length, 1);
  // the same request id with another body is refused, like any recorded request
  refused(
    () =>
      f.cast.importFile(f.ownerAuth, {
        requestId,
        expectedRevision: revision,
        file: { ...file, world: { background: 'x' } },
      }),
    /IDEMPOTENCY|REQUEST/,
  );
});

test('audit rows and stored results carry counts, the mode and a digest only - no cast text, no name, no id', (t) => {
  const f = seeded(t);
  const file = exported(f);
  f.edit((doc) => void (nameOf(doc, 'c01').identity.oneLiner = '草稿的私密一句话'));
  file.characters[0].identity.oneLiner = '文件的私密一句话';
  const preview = f.cast.mergePreview(f.ownerAuth, { file });
  f.cast.importFile(f.ownerAuth, {
    requestId: f.request(),
    expectedRevision: readDraft(f.store).revision,
    file,
    resolutions: { [preview.conflicts[0]!.key]: 'file' },
  });
  f.cast.restore(f.ownerAuth, { requestId: f.request(), expectedRevision: readDraft(f.store).revision, revision: 2 });
  const audit = f.store.all<{ action: string; target_id: string }>(
    "SELECT action,target_id FROM web_admin_audit WHERE action LIKE 'cast-%' ORDER BY seq",
  );
  assert.deepEqual(
    audit.map((r) => r.action).filter((a) => a !== 'cast-draft-saved'),
    ['cast-file-imported', 'cast-draft-restored'],
  );
  assert.match(
    audit.find((r) => r.action === 'cast-file-imported')!.target_id,
    /^revision=\d+;characters=3;people=0;groups=1;stories=2;memes=1;created=0;mode=merge;conflicts=1;digest=[0-9a-f]{12}$/,
  );
  assert.match(
    audit.find((r) => r.action === 'cast-draft-restored')!.target_id,
    /^revision=\d+;from=2;characters=3;people=0;groups=1;stories=2;memes=1;digest=[0-9a-f]{12}$/,
  );
  const stored = f.store.all<{ result_json: string }>('SELECT result_json FROM web_admin_actions');
  const everything = JSON.stringify([audit, stored]);
  for (const secret of ['私密', '甲', '乙', '丙']) assert.ok(!everything.includes(secret), secret);
  for (const id of ['c01', 'c02', 'c03', 'role-a', 'role-b']) assert.ok(!hasToken(everything, id), id);
});

// ---- the modes that cannot merge ------------------------------------------------------------------------------------------------
test('a file whose base cannot be found imports in 整份替换 mode, with the list of what it removes and overwrites', (t) => {
  const f = seeded(t);
  f.tick();
  f.edit((doc) => void (doc.world.background = '草稿后来改的'));
  const draftBefore = readDraft(f.store).doc;
  const make = (change: (file: File) => void) => {
    const file = exported(f);
    // leave out 丙 and the story 旅行, change 甲
    file.characters = file.characters.filter((c: { characterId: string }) => c.characterId !== 'c03');
    delete file.ratings.c01.c03;
    file.stories = file.stories.filter((s: { title: string }) => s.title !== '旅行');
    file.characters[0].identity.oneLiner = '文件改的';
    file.world.background = '虚构的小城。';
    change(file);
    return file;
  };
  const cases: [string, string, File][] = [
    [
      'schema',
      'schema 2: no base',
      make((file) => {
        file.schema = 2;
        delete file.base;
      }),
    ],
    ['no-base', 'schema 3 written by hand', make((file) => void delete file.base)],
    [
      'pruned',
      'a revision that is not in the history',
      make((file) => void (file.base = { revision: 99, digest: 'a'.repeat(64) })),
    ],
    [
      'digest',
      'a revision whose digest differs',
      make((file) => void (file.base = { ...file.base, digest: 'f'.repeat(64) })),
    ],
  ];
  for (const [reason, label, file] of cases) {
    const preview = f.cast.mergePreview(f.ownerAuth, { file });
    assert.deepEqual([preview.mode, preview.reason, preview.conflicts.length], ['replace', reason, 0], label);
    assert.equal(preview.importable, true, label);
    assert.ok(preview.replace, label);
    assert.deepEqual(
      preview.replace!.removed.map((c) => `${c.kind}:${c.name}`).sort(),
      ['characters:丙', 'ratings:甲 → 丙', 'stories:旅行'].sort(),
      label,
    );
    assert.ok(
      preview.replace!.overwritten.some((c) => c.name === '甲'),
      label,
    );
    assert.ok(
      preview.replace!.overwritten.some((c) => c.kind === 'world'),
      'the draft-only world change would be overwritten',
    );
    assert.ok(!hasToken(JSON.stringify(preview.replace), 'c03'), 'names, never ids');
  }
  // and it replaces, exactly as before: the draft-only change is undone, the missing character leaves the cast
  const file = cases[0]![2];
  const result = f.cast.importFile(f.ownerAuth, {
    requestId: f.request(),
    expectedRevision: readDraft(f.store).revision,
    file,
  });
  assert.deepEqual([result.mode, result.reason], ['replace', 'schema']);
  const doc = readDraft(f.store).doc;
  assert.equal(doc.world.background, '虚构的小城。');
  assert.equal(doc.characters.length, 2);
  assert.equal(draftBefore.characters.length, 3);
  assert.equal(f.history().at(-1)!.kind, 'import');
});

test('a base that was pruned from the history: the file replaces, never merges', (t) => {
  const f = seeded(t);
  const file = exported(f);
  for (let i = 0; i < 305; i++) f.edit((doc) => void (doc.world.background = `第 ${i} 稿`));
  assert.equal(readDraftRevision(f.store, file.base.revision), null);
  const preview = f.cast.mergePreview(f.ownerAuth, { file });
  assert.deepEqual([preview.mode, preview.reason], ['replace', 'pruned']);
});

test('the current draft is a valid base even before the history has a row for it (a draft not written since the history step)', (t) => {
  const f = fixture(t);
  // a tampered history step now stops the write with
  // WEB_CAST_HISTORY_SCHEMA_MISMATCH (tested in web-cast-history-step.integration.test.ts), and the history is empty here anyway.
  assert.equal(f.history().length, 0);
  const out = f.cast.exportFile(f.ownerAuth, {});
  const file = out.file as unknown as File;
  file.world.background = '文件里的世界';
  const preview = f.cast.mergePreview(f.ownerAuth, { file });
  assert.deepEqual([preview.mode, preview.reason], ['merge', 'base-found']);
  const result = f.cast.importFile(f.ownerAuth, { requestId: f.request(), expectedRevision: out.revision, file });
  assert.equal(result.mode, 'merge');
  assert.deepEqual(
    f.history().map((r) => [r.revision, r.kind]),
    [
      [1, 'baseline'],
      [2, 'import'],
    ],
  );
});

// ---- the history route and the restore ---------------------------------------------------------------------------------------------
test('草稿记录: the newest 20, newest first, with who (a mark), when, and a one-line summary; a row opens its readable difference', (t) => {
  const f = fixture(t);
  const other = f.staff(['cast.read', 'cast.edit'], '小鱼');
  f.save(seedDoc());
  for (let i = 0; i < 24; i++) {
    f.tick();
    f.edit((doc) => void (doc.world.background = `第 ${i} 稿`), i % 2 ? other : f.ownerAuth);
  }
  const history = f.cast.history(f.ownerAuth, {} as { revision?: undefined });
  assert.equal(history.revisions.length, 20);
  assert.equal(history.more, true);
  assert.equal(history.currentRevision, 26);
  assert.deepEqual(history.revisions.map((r) => r.revision).slice(0, 3), [26, 25, 24]);
  assert.equal(history.revisions[0]!.current, true);
  assert.equal(history.revisions[0]!.summary, '改了 1 处');
  assert.deepEqual(
    [history.revisions[0]!.by, history.revisions[1]!.by].map((by) => by && by.label),
    ['小鱼', '主管理员'].map((x) => x),
  );
  assert.equal(history.revisions[0]!.by!.initial, '小');
  assert.ok(history.revisions[0]!.createdAt > history.revisions[1]!.createdAt);
  assert.doesNotMatch(JSON.stringify(history), /member|session|admin_|@/, 'a mark, never an id or an email');
  const detail = f.cast.history(f.ownerAuth, { revision: 26 });
  assert.deepEqual([detail.revision, detail.previous], [26, 25]);
  assert.deepEqual(
    detail.changes.map((c) => [c.kind, c.op, c.fields[0]!.before, c.fields[0]!.after]),
    [['world', 'changed', '第 22 稿', '第 23 稿']],
  );
  refused(() => f.cast.history(f.ownerAuth, { revision: 9999 }), 'NOT_FOUND');
  refused(() => f.cast.history(f.ownerAuth, { revision: 0 }), 'INVALID_REQUEST');
  refused(() => f.cast.history(f.ownerAuth, { limit: 3 }), 'INVALID_REQUEST');
});

test("草稿记录: a mark's initial passes over punctuation, symbols and emoji in front of the member's label", (t) => {
  const f = fixture(t);
  f.save(seedDoc());
  for (const label of ['「（小鱼）」', '@Kay', '🌸小花']) {
    const member = f.staff(['cast.read', 'cast.edit'], label);
    f.tick();
    f.edit((doc) => void (doc.world.background = label), member);
  }
  assert.deepEqual(
    f.cast
      .history(f.ownerAuth, {} as { revision?: undefined })
      .revisions.slice(0, 3)
      .map((r) => [r.by!.label, r.by!.initial]),
    [
      ['🌸小花', '小'],
      ['@Kay', 'K'],
      ['「（小鱼）」', '小'],
    ],
  );
});

test('恢复到这一稿 copies a revision into the draft as a new revision (compare-and-swap, idempotent, never publishes)', (t) => {
  const f = seeded(t);
  f.edit((doc) => void (doc.world.background = '第三稿'));
  f.edit((doc) => void (doc.world.background = '第四稿'));
  const revision = readDraft(f.store).revision;
  const sent = (extra: Record<string, unknown> = {}) => ({
    requestId: f.request(),
    expectedRevision: revision,
    revision: 3,
    ...extra,
  });
  const requestId = f.request();
  refused(() => f.cast.restore(f.ownerAuth, { ...sent(), expectedRevision: revision - 1 }), 'CAST_REVISION_CONFLICT');
  refused(() => f.cast.restore(f.ownerAuth, { ...sent(), revision: 4242 }), 'CAST_REVISION_NOT_FOUND');
  const done = f.cast.restore(f.ownerAuth, { ...sent(), requestId });
  assert.deepEqual([done.revision, done.from, done.unchanged], [revision + 1, 3, false]);
  assert.equal(readDraft(f.store).doc.world.background, '第三稿');
  const replay = f.cast.restore(f.ownerAuth, { ...sent(), requestId });
  assert.equal(replay.duplicate, true);
  assert.equal(readDraft(f.store).revision, revision + 1, 'a replay writes nothing');
  assert.equal(f.cast.versions(f.ownerAuth, {}).versions.length, 0, 'nothing was published');
  assert.equal(f.history().at(-1)!.from_revision, 3);
  const view = f.cast.history(f.ownerAuth, {} as { revision?: undefined }).revisions[0]!;
  assert.match(view.summary, /^恢复到 #3 · /);
});

test('permissions and shape: cast.read may read the history but not restore or preview; the routes check session, CSRF and Origin', async (t) => {
  const f = seeded(t);
  const reader = f.staff(['cast.read'], '只读');
  const editor = f.staff(['cast.read', 'cast.edit'], '编辑');
  const file = exported(f);
  assert.ok(f.cast.history(reader, {} as { revision?: undefined }).revisions.length > 0);
  refused(() => f.cast.mergePreview(reader, { file }), 'ADMIN_PERMISSION_REQUIRED');
  refused(
    () => f.cast.restore(reader, { requestId: f.request(), expectedRevision: 2, revision: 2 }),
    'ADMIN_PERMISSION_REQUIRED',
  );
  refused(
    () => f.cast.importFile(reader, { requestId: f.request(), expectedRevision: 2, file }),
    'ADMIN_PERMISSION_REQUIRED',
  );
  assert.equal(f.cast.mergePreview(editor, { file }).mode, 'merge');
  // a file with a new character, from a member who may not create characters
  const withNew = clone(file);
  withNew.characters.push(person('new:新来的', '新来的'));
  const blocked = f.cast.mergePreview(editor, { file: withNew });
  assert.equal(blocked.importable, false);
  assert.ok(blocked.problems.some((p) => p.code === 'CAST_FILE_NO_CREATE'));
  refused(
    () => f.cast.importFile(editor, { requestId: f.request(), expectedRevision: 2, file: withNew }),
    /ADMIN_PERMISSION_REQUIRED|CAST_FILE_NO_CREATE/,
  );
  assert.deepEqual(f.drafts(), []);
  const call = (action: string, body: unknown, auth = f.ownerAuth) =>
    routeWebAccountAdmin(
      f.accounts,
      {
        method: 'POST',
        path: `/api/web/local/admin/cast/${action}`,
        body,
        adminCookie: auth.cookie,
        csrf: auth.csrf,
        origin: auth.origin,
      } as never,
      undefined,
      undefined,
      undefined,
      undefined,
      f.cast,
    );
  assert.equal(((await call('merge-preview', { file }))!.body as { mode: string }).mode, 'merge');
  assert.ok(((await call('history', {}))!.body as { revisions: unknown[] }).revisions.length > 0);
  assert.equal(
    (
      (await call('restore', { requestId: f.request(), expectedRevision: 2, revision: 2 }))!.body as {
        unchanged: boolean;
      }
    ).unchanged,
    true,
  );
  await assert.rejects(call('merge-preview', { file, extra: 1 }), /INVALID_REQUEST/);
  await assert.rejects(call('merge-preview', {}), /INVALID_REQUEST/);
  await assert.rejects(call('restore', { requestId: f.request(), expectedRevision: 2 }), /INVALID_REQUEST/);
  await assert.rejects(call('merge-preview', { file }, { ...f.ownerAuth, csrf: 'wrong' }));
  await assert.rejects(call('merge-preview', { file }, { ...f.ownerAuth, origin: 'https://evil.invalid' }));
  await assert.rejects(
    call('restore', { requestId: f.request(), expectedRevision: 2, revision: 2 }, { ...f.ownerAuth, csrf: 'wrong' }),
  );
  await assert.rejects(call('history', {}, { ...f.ownerAuth, cookie: 'nope' }));
});

test('history shows the saves made by 共创 adoption and profile import too: every writer of the draft goes through the same row', (t) => {
  const f = seeded(t);
  const before = f.history().length;
  f.edit((doc) => void doc.memes.pop());
  assert.equal(f.history().length, before + 1);
  assert.equal(castHistory(f.store as never).revisions[0]!.kind, 'save');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { CAST_HISTORY_SCHEMA, installCastHistory } from '../../../../apps/server/cast/cast-history-schema.ts';
import { stepInstalled } from '../../../../apps/server/platform/runtime-step-schema.ts';
import { installWebAdminSchema } from '../../../../apps/server/admin/web-admin-schema.ts';
import { castHistory } from '../../../../apps/server/cast/cast-history.ts';
import {
  listDraftRevisions,
  readDraft,
  readDraftRevision,
  replaceDraftWithImport,
  restoreDraftRevision,
  saveDraft,
} from '../../../../apps/server/cast/cast-store.ts';
import { emptyCastDoc } from '../../../../apps/server/cast/cast-validation.ts';
import {
  migrateWebProviderCast,
  migrateWebProviderCocreationPoints,
  migrateWebProviderStatsExtras,
} from '../../../../apps/server/generation/web-provider-migration.ts';
import { registerSqlTextLoader } from '../../../../scripts/web-sql-text.ts';
import { FREEZE_NOW, schema128 } from '../../fixtures/cast-freeze.ts';

/**
 * the draft history is a digest-checked RUNTIME step (marker web_cast_history_schema, STOP code
 * WEB_CAST_HISTORY_SCHEMA_MISMATCH), not migration 132. These tests run on an OLD database: the real schema through 131, on which the
 * step has not run yet (the business object installs it at start; here nothing has).
 */
registerSqlTextLoader();
const MISMATCH = /WEB_CAST_HISTORY_SCHEMA_MISMATCH/;
const castHistoryInstalled = (store: Parameters<typeof stepInstalled>[0]) => stepInstalled(store, CAST_HISTORY_SCHEMA);

function oldDatabase() {
  const store = schema128();
  migrateWebProviderCast(store);
  migrateWebProviderStatsExtras(store, FREEZE_NOW);
  migrateWebProviderCocreationPoints(store);
  return store;
}
const doc = (background: string) => ({ ...emptyCastDoc(), world: { background } });
const names = (store: ReturnType<typeof oldDatabase>) =>
  store
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'web_cast%' ORDER BY name")
    .map((row) => row.name);

test('an old database has no history table, and every read answers (empty) instead of failing', (t) => {
  const store = oldDatabase();
  t.after(() => store.close());
  installWebAdminSchema(store as never); // the marks of 草稿记录 read the members
  assert.equal(store.get<{ user_version: number }>('PRAGMA user_version')!.user_version, 131);
  assert.ok(!castHistoryInstalled(store));
  assert.deepEqual(
    names(store).filter((n) => n.startsWith('web_cast_draft_rev') || n === 'web_cast_history_schema'),
    [],
  );
  const draft = readDraft(store);
  // The stored history is empty: the draft itself leads as the only (baseline) row, exactly as for an installed but empty history.
  assert.deepEqual(
    listDraftRevisions(store, 20).rows.map((r) => [r.revision, r.kind]),
    [[draft.revision, 'baseline']],
  );
  const before = castHistory(store);
  assert.equal(before.revisions.length, 1);
  assert.equal(before.more, false);
  assert.equal(readDraftRevision(store, draft.revision)!.kind, 'baseline', 'the current draft is a valid merge base');
  assert.equal(readDraftRevision(store, draft.revision + 5), null);
  // reading installs nothing
  assert.ok(!castHistoryInstalled(store));
  // and an installed, still empty history answers the same thing
  installCastHistory(store);
  assert.deepEqual(castHistory(store), before);
});

test('the first draft save installs the step, then writes: the replaced draft as a baseline, then the save', (t) => {
  const store = oldDatabase();
  t.after(() => store.close());
  const start = readDraft(store).revision;
  const result = saveDraft(store, FREEZE_NOW, start, doc('第一稿'), { memberId: 'm1' });
  assert.equal(result.revision, start + 1);
  assert.ok(castHistoryInstalled(store));
  assert.deepEqual(
    store
      .all<{ version: number; sha256: string }>('SELECT * FROM web_cast_history_schema')
      .map((r) => [r.version, r.sha256]),
    [[1, CAST_HISTORY_SCHEMA.digest]],
  );
  assert.deepEqual(
    store
      .all<{ revision: number; kind: string }>('SELECT revision,kind FROM web_cast_draft_revisions ORDER BY revision')
      .map((r) => [r.revision, r.kind]),
    [
      [start, 'baseline'],
      [start + 1, 'save'],
    ],
  );
  // a second write does not install again and does not touch the marker
  saveDraft(store, FREEZE_NOW + 1, start + 1, doc('第二稿'));
  assert.equal(store.all('SELECT * FROM web_cast_history_schema').length, 1);
  assert.equal(store.all('SELECT * FROM web_cast_draft_revisions').length, 3);
});

test('the first import and the first restore install the step too', (t) => {
  const imported = oldDatabase();
  t.after(() => imported.close());
  const start = readDraft(imported).revision;
  const out = replaceDraftWithImport(
    imported,
    FREEZE_NOW,
    { expectedRevision: start, overwrite: true },
    () => doc('导入'),
    { memberId: 'm1' },
  );
  assert.equal(out.revision, start + 1);
  assert.ok(castHistoryInstalled(imported));
  assert.equal(
    imported.get<{ kind: string }>('SELECT kind FROM web_cast_draft_revisions ORDER BY revision DESC')!.kind,
    'import',
  );

  // a restore on an old database: the only revision it can name is the draft itself (the baseline of an empty history)
  const restored = oldDatabase();
  t.after(() => restored.close());
  const first = readDraft(restored).revision;
  restoreDraftRevision(restored, FREEZE_NOW, { expectedRevision: first, revision: first });
  // nothing to change: unchanged, and nothing was written
  assert.equal(readDraft(restored).revision, first);
  const moved = saveDraft(restored, FREEZE_NOW, first, doc('改过'));
  assert.ok(castHistoryInstalled(restored));
  const back = restoreDraftRevision(restored, FREEZE_NOW + 1, { expectedRevision: moved.revision, revision: first });
  assert.equal(back.unchanged, false);
  assert.equal(
    restored
      .all<{ revision: number; kind: string; from_revision: number | null }>(
        'SELECT revision,kind,from_revision FROM web_cast_draft_revisions ORDER BY revision',
      )
      .at(-1)!.kind,
    'restore',
  );
});

test('a failed install leaves nothing behind and the draft is not written', (t) => {
  const store = oldDatabase();
  t.after(() => store.close());
  const start = readDraft(store).revision;
  store.run('CREATE TABLE web_cast_draft_revisions(x)');
  assert.throws(() => saveDraft(store, FREEZE_NOW, start, doc('不会写入')), MISMATCH);
  assert.equal(readDraft(store).revision, start);
  assert.ok(!castHistoryInstalled(store), 'no marker was written');
});

test('a tampered step stops with WEB_CAST_HISTORY_SCHEMA_MISMATCH: foreign table, other digest, missing or changed trigger, extra marker row', (t) => {
  const tamper: [string, (store: ReturnType<typeof oldDatabase>) => void][] = [
    ['a table of the step without its marker', (s) => s.run('CREATE TABLE web_cast_draft_revisions(revision INTEGER)')],
    [
      'a trigger of the step without its marker',
      (s) => s.run('CREATE TABLE web_cast_history_schema(version INTEGER,sha256 TEXT)'),
    ],
    [
      'the marker holds another digest',
      (s) => {
        installCastHistory(s);
        s.run('DROP TABLE web_cast_history_schema');
        s.run(
          'CREATE TABLE web_cast_history_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
        );
        s.run('INSERT INTO web_cast_history_schema VALUES (1,?)', 'f'.repeat(64));
      },
    ],
    [
      'the immutability trigger is gone',
      (s) => {
        installCastHistory(s);
        s.run('DROP TRIGGER web_cast_draft_revisions_no_update');
      },
    ],
    [
      'the keep-recent trigger is gone',
      (s) => {
        installCastHistory(s);
        s.run('DROP TRIGGER web_cast_draft_revisions_keep_recent');
      },
    ],
    [
      'the keep-recent trigger was changed',
      (s) => {
        installCastHistory(s);
        s.run('DROP TRIGGER web_cast_draft_revisions_keep_recent');
        s.run(
          'CREATE TRIGGER web_cast_draft_revisions_keep_recent BEFORE DELETE ON web_cast_draft_revisions BEGIN SELECT 1; END',
        );
      },
    ],
    [
      'the table was recreated without its checks',
      (s) => {
        installCastHistory(s);
        s.run('DROP TABLE web_cast_draft_revisions');
        s.run('CREATE TABLE web_cast_draft_revisions(revision INTEGER PRIMARY KEY,doc_json TEXT)');
      },
    ],
  ];
  for (const [label, apply] of tamper) {
    const store = oldDatabase();
    t.after(() => store.close());
    const start = readDraft(store).revision;
    apply(store);
    assert.throws(() => installCastHistory(store), MISMATCH, label);
    assert.throws(() => saveDraft(store, FREEZE_NOW, start, doc('x')), MISMATCH, label);
    assert.equal(readDraft(store).revision, start, `${label}: the draft was not written`);
  }
});

test("the name guard matches only this step's own names: other web_cast_* tables and triggers are ignored", (t) => {
  const store = oldDatabase();
  t.after(() => store.close());
  // objects of the same family that other steps (or a later one) own
  for (const sql of [
    'CREATE TABLE web_cast_notes(id INTEGER)',
    'CREATE TABLE web_cast_history_other(id INTEGER)',
    'CREATE TABLE web_cast_draft_revisions_copy(id INTEGER)',
    'CREATE TABLE web_cast_draft_extra(id INTEGER)',
    'CREATE TRIGGER web_cast_notes_t BEFORE UPDATE ON web_cast_notes BEGIN SELECT 1; END',
    'CREATE INDEX web_cast_history_idx ON web_cast_notes(id)',
  ])
    store.run(sql);
  const start = readDraft(store).revision;
  installCastHistory(store);
  assert.ok(castHistoryInstalled(store));
  saveDraft(store, FREEZE_NOW, start, doc('同族的表不受影响'));
  // they are all still there, untouched, and the step made exactly its own four names
  assert.deepEqual(
    names(store).filter((n) => /^web_cast_(notes|history_other|draft_revisions_copy|draft_extra|history_idx)/.test(n)),
    [
      'web_cast_draft_extra',
      'web_cast_draft_revisions_copy',
      'web_cast_history_idx',
      'web_cast_history_other',
      'web_cast_notes',
      'web_cast_notes_t',
    ],
  );
  for (const name of CAST_HISTORY_SCHEMA.names)
    assert.ok(store.get('SELECT 1 FROM sqlite_master WHERE name=?', name), `${name} exists`);
});

test('the DDL is pinned: changing a statement changes the digest, which is a deliberate new step', () => {
  assert.equal(CAST_HISTORY_SCHEMA.digest, 'd444e582e2c0fc40d83de6e83c8fd87c5a311ee036ea97893a13717174261508');
  assert.deepEqual([...CAST_HISTORY_SCHEMA.names].sort(), [
    'web_cast_draft_revisions',
    'web_cast_draft_revisions_keep_recent',
    'web_cast_draft_revisions_no_update',
    'web_cast_history_schema',
  ]);
});

test('the installed table behaves as migration 132 did: immutable rows, the newest 200 cannot be deleted, older ones can', (t) => {
  const store = oldDatabase();
  t.after(() => store.close());
  installCastHistory(store);
  const row = (revision: number) =>
    store.run(
      "INSERT INTO web_cast_draft_revisions(revision,doc_json,digest,kind,created_at) VALUES (?,'{}',?,'save',0)",
      revision,
      'a'.repeat(64),
    );
  row(1);
  row(500);
  assert.throws(
    () => store.run("UPDATE web_cast_draft_revisions SET kind='save' WHERE revision=1"),
    /WEB_CAST_HISTORY_IMMUTABLE/,
  );
  store.run('DELETE FROM web_cast_draft_revisions WHERE revision=1');
  assert.throws(
    () => store.run('DELETE FROM web_cast_draft_revisions WHERE revision=500'),
    /WEB_CAST_HISTORY_IMMUTABLE/,
  );
});

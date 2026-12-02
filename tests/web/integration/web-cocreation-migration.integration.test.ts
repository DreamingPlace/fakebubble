import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { localRuntime } from '../../cloudflare/runtime.ts';
import { auditWebLifecycleWorld } from '../../../apps/server/admission/web-lifecycle-audit.ts';
import { purgeCocreation } from '../../../apps/server/cocreation/web-cocreation-purge.ts';
import { Store } from '../../../apps/server/platform/store.ts';
import {
  migrateWebProviderCocreation,
  migrateWebProviderEmbeddings,
  migrateWebProviderMemory,
  migrateWebProviderMetrics,
  migrateWebProviderOffline,
} from '../../../apps/server/generation/web-provider-migration.ts';
import { registerSqlTextLoader } from '../../../scripts/web-sql-text.ts';

// Named exception (Part 17b, migration 121): the ledger now has 46 steps, so every step count, every position counted from the
// end of the ledger and every expected user_version below moved by one. No assertion was weakened.
// Named exception (Part 19, migration 122): the ledger now has 47 steps and 122 is the newest, so every step count, every position
// counted from the end of the ledger and every expected user_version below moved by one again. No assertion was weakened.
// Named exception (Part 21b, migration 123): the ledger now has 48 steps and 123 is the newest, so every step count, every position
// counted from the end of the ledger and every expected user_version below moved by one again. No assertion was weakened.

registerSqlTextLoader();
const { expectedWebMigrations } = await import('../../../workers/web-cloudflare/migrations.ts');

function nodeAt116() {
  const store = new Store(':memory:');
  const folder = new URL('../../../apps/server/web-migrations/', import.meta.url);
  for (const file of readdirSync(folder).sort()) {
    if (Number(file.slice(0, 3)) > 112) break;
    store.db.exec(readFileSync(new URL(file, folder), 'utf8'));
  }
  store.db.exec('PRAGMA user_version=112');
  migrateWebProviderOffline(store);
  migrateWebProviderMetrics(store);
  migrateWebProviderMemory(store);
  migrateWebProviderEmbeddings(store);
  return store;
}
const rows = (store: Store, table: string) =>
  store.all<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`);
const hash = 'c'.repeat(64);
const sha = (sql: string) => createHash('sha256').update(sql).digest('hex');
const sql117 = () =>
  readFileSync(new URL('../../../apps/server/web-migrations/117_cocreation.sql', import.meta.url), 'utf8');

function seed(store: Store, now: number) {
  store.db.exec('PRAGMA foreign_keys=ON');
  store.run('INSERT INTO web_instance(singleton,instance_id) VALUES (1,?)', 'fixture-instance');
  store.run('INSERT INTO api_players VALUES (?,?)', 'player', now);
  store.run('INSERT INTO worlds VALUES (?,?,?,?)', 'world', 'player', 'UTC', '{}');
  store.run("INSERT INTO web_principals(id,player_id,world_id,kind) VALUES ('principal','player','world','guest')");
}

test('local runner: 117 is its own step after 116, sets user_version=117 and is not repeatable', (t) => {
  const store = nodeAt116();
  t.after(() => store.close());
  assert.equal(store.get<{ user_version: number }>('PRAGMA user_version')?.user_version, 116);
  assert.equal(store.get('SELECT 1 FROM sqlite_master WHERE name=?', 'web_cocreation_submissions'), undefined);
  migrateWebProviderCocreation(store);
  assert.equal(store.get<{ user_version: number }>('PRAGMA user_version')?.user_version, 117);
  for (const table of ['web_cocreation_submissions', 'web_cocreation_answers'])
    assert.ok(store.get('SELECT 1 FROM sqlite_master WHERE type=? AND name=?', 'table', table), table);
  assert.throws(() => migrateWebProviderCocreation(store), /WEB_PROVIDER_COCREATION_MIGRATION_REQUIRED/);
  const fresh = new Store(':memory:');
  t.after(() => fresh.close());
  assert.throws(() => migrateWebProviderCocreation(fresh), /WEB_PROVIDER_COCREATION_MIGRATION_REQUIRED/);
});

test('a populated 116 database upgrades to 117 keeping every row; the new constraints hold', (t) => {
  const store = nodeAt116();
  t.after(() => store.close());
  const now = 1_700_000_000_000;
  seed(store, now);
  const before = Object.fromEntries(
    ['web_principals', 'worlds', 'api_players'].map((table) => [table, rows(store, table)]),
  );
  migrateWebProviderCocreation(store);
  for (const table of Object.keys(before)) assert.deepEqual(rows(store, table), before[table], `${table} is unchanged`);
  assert.equal(store.get('PRAGMA foreign_key_check'), undefined);
  assert.equal(rows(store, 'web_cocreation_submissions').length, 0, 'the migration submits nothing');

  const submit = (id: string, extra: Record<string, unknown> = {}) => {
    const row = {
      id,
      character_id: 'wei-guagua',
      principal_id: 'principal',
      request_id: `request-${id}`,
      request_hash: hash,
      created_at: now,
      ...extra,
    };
    store.run(
      `INSERT INTO web_cocreation_submissions(${Object.keys(row).join(',')}) VALUES (${Object.keys(row)
        .map(() => '?')
        .join(',')})`,
      ...(Object.values(row) as (string | number | null)[]),
    );
  };
  submit('s1');
  assert.deepEqual(
    {
      ...store.get<object>(
        'SELECT status,starred,admin_note,processed_by,processed_at FROM web_cocreation_submissions',
      ),
    },
    { status: 'new', starred: 0, admin_note: null, processed_by: null, processed_at: null },
    'a submission starts new, unstarred and unprocessed',
  );
  assert.throws(() => submit('s2', { request_id: 'request-s1' }), /UNIQUE/, 'one request id per player');
  assert.throws(() => submit('s3', { status: 'done' }), /CHECK/, 'only new, processed and archived');
  assert.throws(() => submit('s4', { starred: 2 }), /CHECK/);
  assert.throws(() => submit('s5', { request_hash: 'short' }), /CHECK/, 'the request hash is a sha256');
  assert.throws(() => submit('s6', { principal_id: 'nobody' }), /FOREIGN KEY/, 'a submission belongs to a principal');
  assert.throws(() => submit('s7', { processed_by: 'member' }), /CHECK/, 'processed_by and processed_at go together');
  submit('s8', { status: 'processed', processed_by: 'member', processed_at: now });

  const answer = (ordinal: number, extra: Record<string, unknown> = {}) => {
    const row = {
      submission_id: 's1',
      ordinal,
      card_id: 'catchphrase',
      target_field: 'speechStyle',
      kind: 'text',
      text_json: '"口头禅"',
      ...extra,
    };
    store.run(
      `INSERT INTO web_cocreation_answers(${Object.keys(row).join(',')}) VALUES (${Object.keys(row)
        .map(() => '?')
        .join(',')})`,
      ...(Object.values(row) as (string | number | null)[]),
    );
  };
  answer(0);
  assert.throws(() => answer(0), /UNIQUE|PRIMARY/, 'one answer per ordinal');
  assert.throws(() => answer(12), /CHECK/, 'at most twelve answers');
  assert.throws(() => answer(1, { submission_id: 'missing' }), /FOREIGN KEY/);
  assert.throws(() => answer(1, { target_field: 'secret' }), /CHECK/, 'only known target fields');
  assert.throws(() => answer(1, { kind: 'photo' }), /CHECK/);
  assert.throws(() => answer(1, { text_json: 'not json' }), /CHECK/, 'text_json is JSON');
  assert.throws(() => answer(1, { kind: 'dialogue', text_json: '"a string"' }), /CHECK/, 'a dialogue is an object');
  assert.throws(() => answer(1, { kind: 'text', text_json: '{"player":"a"}' }), /CHECK/, 'a text answer is a string');
  answer(1, { kind: 'dialogue', target_field: 'dialogueExamples', text_json: '{"player":"你好","replies":["嗯"]}' });
  assert.throws(() => answer(2, { adopted_at: 1 }), /CHECK/, 'adopted_at and adopted_by go together');
  answer(2, { adopted_at: 1, adopted_by: 'member' });
  assert.equal(store.get('PRAGMA foreign_key_check'), undefined);
});

test('the lifecycle audit knows both tables, and the purge helper removes answers before submissions', (t) => {
  const store = nodeAt116();
  t.after(() => store.close());
  migrateWebProviderCocreation(store);
  const now = 1_700_000_000_000;
  seed(store, now);
  const submit = (id: string, character: string) => {
    store.run(
      'INSERT INTO web_cocreation_submissions(id,character_id,principal_id,request_id,request_hash,created_at) VALUES (?,?,?,?,?,?)',
      id,
      character,
      'principal',
      id,
      hash,
      now,
    );
    store.run(
      `INSERT INTO web_cocreation_answers(submission_id,ordinal,card_id,target_field,kind,text_json)
      VALUES (?,0,'free','free','text','"x"')`,
      id,
    );
  };
  submit('a', 'jojo');
  submit('b', 'wei-guagua');
  // A source world passes (the player's ideas are not world content); a cleared world must not still hold them.
  auditWebLifecycleWorld(store as never, 'world', 'source');
  assert.throws(
    () => auditWebLifecycleWorld(store as never, 'world', 'cleared'),
    /WEB_RETENTION_UNEXPECTED_WORLD_DATA/,
  );
  assert.throws(() => purgeCocreation(store, {}), /COCREATION_PURGE_SCOPE_REQUIRED/);
  purgeCocreation(store, { characterId: 'jojo' });
  assert.deepEqual(
    rows(store, 'web_cocreation_submissions').map((r) => r.id),
    ['b'],
  );
  assert.equal(rows(store, 'web_cocreation_answers').length, 1);
  purgeCocreation(store, { principalId: 'principal' });
  assert.equal(rows(store, 'web_cocreation_submissions').length, 0);
  assert.equal(rows(store, 'web_cocreation_answers').length, 0);
  auditWebLifecycleWorld(store as never, 'world', 'cleared');
});

test('Cloudflare runner: 117 is the same SQL on both authorities and its ledger hash is stable', () => {
  const { inline, r2 } = expectedWebMigrations();
  // Extended for migration 120: 117 is now fourth from last (118, 119 and 120 follow it).
  // Named exception (Part 21g, migration 124): the ledger now has 49 steps and 124 is the newest, so step counts, positions
  // counted from the end of the ledger and expected user_versions in this test moved by one again. No assertion was weakened.
  // Named exception (Part 22a, migration 125): the ledger now has 50 steps and 125 is the newest, so step counts, positions
  // counted from the end of the ledger and expected user_versions in this test moved by one again. No assertion was weakened.
  // Named exception (Part 22a2, migration 127): the ledger has 52 steps and 127 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
  // Named exception (Part 22c, migration 128): the ledger has 53 steps and 128 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
  // Named exception (Part 24a, migration 129): the ledger has 54 steps and 129 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
  // Named exception (Part 22d, migration 130): the ledger has 55 steps and 130 is the newest, so positions counted from the end of the ledger moved by one again. No assertion was weakened.
  // Named exception (Part 24c, migration 131): the ledger has 56 steps and 131 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
  const last = (list: { version: number; sha256: string }[]) => list.at(-16)!;
  assert.equal(last(inline).version, 117);
  assert.equal(last(r2).version, 117);
  assert.equal(last(inline).sha256, sha(sql117()), 'the ledger hash is the sha256 of the SQL file as written');
  assert.equal(last(inline).sha256, last(r2).sha256, 'only the R2 schema-113 step differs between the lists');
});

test('Cloudflare runner: an existing authority at 116 upgrades to 117 through the normal path (inline and R2)', async (t) => {
  const f = localRuntime(t, 'tests/web/fixtures/cloudflare-metrics-worker.ts', { STATE: 'WebMetricsFixture' });
  for (const mode of ['inline', 'r2']) {
    const result = await f.call<{
      before: string[];
      after: string[];
      version: unknown;
      cocreation: { submissions: boolean; answers: boolean };
    }>(`/upgrade?mode=${mode}&through=116&object=cocreation-${mode}`);
    assert.equal(result.before.length, 41, mode);
    assert.equal(result.before.at(-1)?.startsWith('116:'), true, mode);
    assert.deepEqual(result.after.slice(0, 41), result.before, `${mode}: applied steps are untouched`);
    // Extended for migration 120: opening the authority applies 117, 118, 119 and then 120.
    // Named exception (Part 22a, migration 125): the ledger now has 50 steps and 125 is the newest, so step counts, positions
    // counted from the end of the ledger and expected user_versions in this test moved by one again. No assertion was weakened.
    // Named exception (Part 22x, migration 126): the ledger has 51 steps and 126 is the newest, so step counts, positions counted
    // from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 22a2, migration 127): the ledger has 52 steps and 127 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 22c, migration 128): the ledger has 53 steps and 128 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 24a, migration 129): the ledger has 54 steps and 129 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 22d, migration 130): the ledger has 55 steps and 130 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 24c, migration 131): the ledger has 56 steps and 131 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 24b-8, migration 132): the ledger has 57 steps and 132 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    assert.equal(result.after.length, 57, mode);
    assert.equal(result.after.at(-16), `117:${sha(sql117())}`, mode);
    assert.equal(result.after.at(-15)?.startsWith('118:'), true, mode);
    assert.equal(result.after.at(-14)?.startsWith('119:'), true, mode);
    assert.equal(result.after.at(-13)?.startsWith('120:'), true, mode);
    assert.equal(result.after.at(-12)?.startsWith('121:'), true, mode);
    assert.equal(result.after.at(-11)?.startsWith('122:'), true, mode);
    assert.equal(result.after.at(-10)?.startsWith('123:'), true, mode);
    // Named exception (Part 22a2, migration 127): the ledger has 52 steps and 127 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 22c, migration 128): the ledger has 53 steps and 128 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 24a, migration 129): the ledger has 54 steps and 129 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 22d, migration 130): the ledger has 55 steps and 130 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    // Named exception (Part 24c, migration 131): the ledger has 56 steps and 131 is the newest, so step counts, positions counted from the end of the ledger and the expected user_version moved by one again. No assertion was weakened.
    assert.equal(result.after.at(-9)?.startsWith('124:'), true, mode); // Extended for migration 124: the newest step is last.
    assert.equal(result.after.at(-8)?.startsWith('125:'), true, mode); // Extended for migration 125: the newest step is last.
    assert.equal(result.after.at(-7)?.startsWith('126:'), true, mode); // Extended for migration 126: the newest step is last.
    assert.equal(result.after.at(-6)?.startsWith('127:'), true, mode); // Extended for migration 127: the newest step is last.
    assert.equal(result.after.at(-5)?.startsWith('128:'), true, mode); // Extended for migration 128: the newest step is last.
    assert.equal(result.after.at(-4)?.startsWith('129:'), true, mode); // Extended for migration 129: the newest step is last.
    assert.equal(result.after.at(-3)?.startsWith('130:'), true, mode); // Extended for migration 130: the newest step is last.
    assert.equal(result.after.at(-2)?.startsWith('131:'), true, mode); // Extended for migration 131: the newest step is last.
    assert.equal(result.after.at(-1)?.startsWith('132:'), true, mode); // Extended for migration 132: the newest step is last.
    assert.deepEqual(result.version, { user_version: 132 }, mode);
    assert.deepEqual(result.cocreation, { submissions: true, answers: true }, mode);
  }
});

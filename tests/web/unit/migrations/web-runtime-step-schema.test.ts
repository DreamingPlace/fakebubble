import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BUDGET_TOTALS_SCHEMA } from '../../../../apps/server/cloudflare/web-budget-totals.ts';
import {
  applyStep,
  createdName,
  defineStep,
  stepDigest,
  type StepStore,
} from '../../../../apps/server/platform/runtime-step-schema.ts';
import { databaseHas } from '../../../../apps/server/platform/store.ts';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const statements = [
  'CREATE TABLE web_demo_rows(id TEXT PRIMARY KEY,n INTEGER NOT NULL) STRICT',
  'CREATE INDEX web_demo_rows_n ON web_demo_rows(n)',
  `CREATE TRIGGER web_demo_rows_keep BEFORE DELETE ON web_demo_rows
    BEGIN SELECT RAISE(ABORT,'WEB_DEMO_IMMUTABLE'); END`,
  "INSERT INTO web_demo_rows VALUES ('seed',0)",
];
const MARKER_DDL =
  'CREATE TABLE web_demo_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT';
const STEP = defineStep({
  marker: 'web_demo_schema',
  markerDdl: MARKER_DDL,
  stop: 'WEB_DEMO_SCHEMA_MISMATCH',
  statements,
});

function database() {
  const db = new DatabaseSync(':memory:');
  const seen: string[] = [];
  const store: StepStore = {
    get: <T>(sql: string, ...params: never[]) => (seen.push(sql), db.prepare(sql).get(...params) as T | undefined),
    all: <T>(sql: string, ...params: never[]) => (seen.push(sql), db.prepare(sql).all(...params) as T[]),
    run: (sql: string, ...params: never[]) => (seen.push(sql), db.prepare(sql).run(...params)),
    has: (name, type) => (seen.push(`has ${type} ${name}`), databaseHas(db, name, type)),
    transaction: <T>(work: () => T) => {
      db.exec('BEGIN');
      try {
        const result = work();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return { db, store, seen };
}
/** Plain objects: the driver's rows have no prototype. */
const rows = (db: DatabaseSync, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
const schema = (db: DatabaseSync) =>
  JSON.stringify(db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY rowid').all());

test('the digest is the sha-256 of the statements joined by ";\\n", or of the parts the step names', () => {
  assert.equal(STEP.digest, sha256(statements.join(';\n')));
  assert.equal(stepDigest(['a', 'b']), sha256('a;\nb'));
  const wider = defineStep({
    marker: 'web_demo_schema',
    markerDdl: MARKER_DDL,
    stop: 'WEB_DEMO_SCHEMA_MISMATCH',
    statements,
    digestOf: [...statements, 'a trigger rebuilt in place'],
  });
  assert.equal(wider.digest, sha256([...statements, 'a trigger rebuilt in place'].join(';\n')));
});

test('a step knows the names its own DDL creates, the marker included, and nothing a seed row names', () => {
  assert.deepEqual(STEP.names, ['web_demo_rows', 'web_demo_rows_n', 'web_demo_rows_keep', 'web_demo_schema']);
  assert.equal(createdName('CREATE UNIQUE INDEX IF NOT EXISTS web_x_y ON t(a)'), 'web_x_y');
  assert.equal(createdName('create trigger web_x_z BEFORE DELETE ON t BEGIN SELECT 1; END'), 'web_x_z');
  assert.equal(createdName("INSERT INTO web_demo_rows VALUES ('seed',0)"), null);
  assert.throws(
    () => defineStep({ marker: 'web_other', markerDdl: MARKER_DDL, stop: 'S', statements }),
    /created by no statement/,
  );
  assert.throws(() =>
    defineStep({ marker: 'web_demo_rows', markerDdl: null, stop: 'S', statements: [statements[0]!, statements[0]!] }),
  );
});

test('a fresh install creates the statements and the marker row; a second start changes nothing', () => {
  const { db, store } = database();
  applyStep(store, STEP);
  assert.deepEqual(rows(db, 'SELECT * FROM web_demo_schema'), [{ version: 1, sha256: STEP.digest }]);
  assert.deepEqual(rows(db, 'SELECT * FROM web_demo_rows'), [{ id: 'seed', n: 0 }]);
  const made = schema(db);
  applyStep(store, STEP);
  assert.equal(schema(db), made);
});

test('an installed step asks the store only the schema questions the Cloudflare store answers from its own copy', () => {
  const { store, seen } = database();
  applyStep(store, STEP);
  seen.length = 0;
  applyStep(store, STEP, { storedStatements: true });
  assert.deepEqual(seen, [
    'has table web_demo_schema',
    'SELECT * FROM web_demo_schema',
    'SELECT name,sql FROM sqlite_master WHERE name IN (?,?,?,?)',
  ]);
});

test("the guard is the step's own names, exactly: an object of another step with the same prefix does not stop it", () => {
  const foreign = database();
  foreign.db.exec('CREATE TABLE web_demo_other(id TEXT) STRICT');
  applyStep(foreign.store, STEP);
  assert.ok(foreign.db.prepare("SELECT 1 FROM sqlite_master WHERE name='web_demo_schema'").get());
  for (const leftover of ['web_demo_rows', 'web_demo_rows_keep', 'web_demo_schema']) {
    const { db, store } = database();
    db.exec(
      leftover === 'web_demo_rows_keep'
        ? 'CREATE TABLE t(a); CREATE TRIGGER web_demo_rows_keep BEFORE DELETE ON t BEGIN SELECT 1; END'
        : `CREATE TABLE ${leftover}(a)`,
    );
    assert.throws(() => applyStep(store, STEP), /WEB_DEMO_SCHEMA_MISMATCH/, leftover);
  }
});

test('a table of another step with the same prefix does not stop the install', () => {
  const { db, store } = database();
  db.exec('CREATE TABLE web_demo_other(id TEXT) STRICT; CREATE INDEX web_demo_other_ix ON web_demo_other(id)');
  applyStep(store, STEP);
  applyStep(store, STEP, { present: true });
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='web_demo_other'").get());
});

test('a step that rebuilds an object over an existing one names it; the rest of its names still stop it', () => {
  const rebuilt = defineStep({
    marker: 'web_demo_schema',
    markerDdl: MARKER_DDL,
    stop: 'WEB_DEMO_SCHEMA_MISMATCH',
    statements: [
      'CREATE TABLE web_demo_rows(id TEXT PRIMARY KEY,n INTEGER NOT NULL) STRICT',
      'CREATE TRIGGER web_demo_old BEFORE DELETE ON web_demo_rows BEGIN SELECT 1; END',
    ],
  });
  const first = database();
  first.db.exec('CREATE TABLE web_demo_rows(id TEXT PRIMARY KEY,n INTEGER NOT NULL) STRICT');
  assert.throws(() => applyStep(first.store, rebuilt, { replaces: ['web_demo_old'] }), /WEB_DEMO_SCHEMA_MISMATCH/);
  const second = database();
  second.db.exec(
    'CREATE TABLE web_demo_t(a); CREATE TRIGGER web_demo_old BEFORE DELETE ON web_demo_t BEGIN SELECT 1; END',
  );
  assert.throws(() => applyStep(second.store, rebuilt), /WEB_DEMO_SCHEMA_MISMATCH/);
  second.db.exec('DROP TRIGGER web_demo_old');
  second.db.exec('CREATE TRIGGER web_demo_old BEFORE DELETE ON web_demo_t BEGIN SELECT 1; END');
  applyStep(second.store, rebuilt, {
    replaces: ['web_demo_old'],
    create: (target) => {
      target.run('CREATE TABLE web_demo_rows(id TEXT PRIMARY KEY,n INTEGER NOT NULL) STRICT');
      target.run('DROP TRIGGER web_demo_old');
      target.run(rebuilt.statements[1]!);
    },
  });
  assert.ok(second.db.prepare("SELECT 1 FROM sqlite_master WHERE name='web_demo_schema'").get());
});

test('an unguarded step installs over its own idempotent statements; present checks its own names only', () => {
  const open = database();
  open.db.exec('CREATE TABLE web_demo_rows(id TEXT PRIMARY KEY,n INTEGER NOT NULL) STRICT');
  assert.throws(() => applyStep(open.store, STEP), /WEB_DEMO_SCHEMA_MISMATCH/);
  const idempotent = defineStep({
    marker: 'web_demo_schema',
    markerDdl: MARKER_DDL,
    stop: 'WEB_DEMO_SCHEMA_MISMATCH',
    statements: ['CREATE TABLE IF NOT EXISTS web_demo_rows(id TEXT PRIMARY KEY,n INTEGER NOT NULL) STRICT'],
  });
  applyStep(open.store, idempotent, { unguarded: true });
  assert.ok(open.db.prepare("SELECT 1 FROM sqlite_master WHERE name='web_demo_schema'").get());
  const damaged = database();
  applyStep(damaged.store, STEP);
  damaged.db.exec('DROP TABLE web_demo_rows');
  applyStep(damaged.store, STEP);
  assert.throws(() => applyStep(damaged.store, STEP, { present: true }), /WEB_DEMO_SCHEMA_MISMATCH/);
});

test('the marker must hold exactly one row, version 1, with the step digest', () => {
  for (const damage of [
    "UPDATE web_demo_schema SET sha256='other'",
    'DELETE FROM web_demo_schema',
    "DROP TABLE web_demo_schema; CREATE TABLE web_demo_schema(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL); INSERT INTO web_demo_schema VALUES (2,'x')",
    'DROP TABLE web_demo_schema; CREATE TABLE web_demo_schema(a)',
  ]) {
    const { db, store } = database();
    applyStep(store, STEP);
    db.exec(damage);
    assert.throws(() => applyStep(store, STEP), /WEB_DEMO_SCHEMA_MISMATCH/, damage);
  }
});

test('a stored statement changed behind the marker is a mismatch only when the step asks for the check', () => {
  const { db, store } = database();
  applyStep(store, STEP, { storedStatements: true });
  db.exec(
    'DROP TRIGGER web_demo_rows_keep; CREATE TRIGGER web_demo_rows_keep BEFORE DELETE ON web_demo_rows BEGIN SELECT 1; END',
  );
  applyStep(store, STEP);
  assert.throws(() => applyStep(store, STEP, { storedStatements: true }), /WEB_DEMO_SCHEMA_MISMATCH/);
});

test('the hooks run in order: create replaces the statements, then the marker, then verified on every start', () => {
  const { db, store } = database();
  const order: string[] = [];
  const hooks = {
    create: (target: StepStore) => {
      order.push('create');
      for (const statement of statements) target.run(statement);
    },
    verified: () => void order.push('verified'),
  };
  applyStep(store, STEP, hooks);
  applyStep(store, STEP, hooks);
  assert.deepEqual(order, ['create', 'verified', 'verified']);
  assert.equal(db.prepare('SELECT count(*) n FROM web_demo_schema').get()!.n, 1);
  assert.throws(() =>
    applyStep(store, STEP, {
      verified: () => {
        throw new Error('a step check');
      },
    }),
  );
});

test('a step that fails while it installs leaves nothing behind', () => {
  const { db, store } = database();
  assert.throws(() =>
    applyStep(store, STEP, {
      create: (target) => {
        target.run(statements[0]!);
        throw new Error('stopped half way');
      },
    }),
  );
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'web_demo%'").get()!.n, 0);
});

test('the budget totals digest is the one the budget object has always stored', () => {
  assert.equal(BUDGET_TOTALS_SCHEMA.digest, 'a6a933a959719c93d428b0d2745046467ed7a7082d5ca21d0f7940395a928981');
});

const root = new URL('../../../../', import.meta.url).pathname;
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (entry === 'node_modules' || entry.endsWith('.generated.ts')) return [];
    return statSync(path).isDirectory() ? walk(path) : entry.endsWith('.ts') ? [path] : [];
  });
}

test('no engine hashes its own statements or compares its own marker row: the shared helper is the only place', () => {
  const copies: string[] = [];
  for (const file of walk(join(root, 'apps/server'))) {
    const path = relative(root, file);
    if (path === 'apps/server/platform/runtime-step-schema.ts') continue;
    const text = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    if (/\.join\(';\\n'\)/.test(text)) copies.push(`${path}: joins statements with ";\\n"`);
    if (/rows\[0\]!?\.sha256\s*===/.test(text)) copies.push(`${path}: compares a marker row itself`);
  }
  assert.deepEqual(copies, []);
});

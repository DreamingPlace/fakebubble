import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../../../../apps/server/platform/store.ts';
import {
  COST66B_DIGEST,
  COST66B_NAMES,
  checkForeignKeys,
  clearPendingSettlement,
  cost66bInstalled,
  installCost66b,
  lastForeignKeyCheck,
  pendingSettlements,
} from '../../../../apps/server/budget/web-cost66b-schema.ts';

/** Part 66b's business runtime step (no numbered migration): install, idempotence, STOP, the settle queue, the per-deploy FK check. */
function fixture(t: test.TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  // The tables the step names, with the columns it uses (shapes of migrations 109-131; only what the step needs).
  store.db.exec(`
    CREATE TABLE web_operations(id TEXT PRIMARY KEY, world_id TEXT NOT NULL);
    CREATE TABLE web_provider_attempts(operation_id TEXT NOT NULL REFERENCES web_operations(id), phase TEXT NOT NULL,
      ordinal INTEGER NOT NULL, state TEXT NOT NULL, outcome TEXT, provider TEXT NOT NULL, PRIMARY KEY(operation_id,phase,ordinal));
    CREATE TABLE web_local_events(seq INTEGER PRIMARY KEY, world_id TEXT NOT NULL, operation_id TEXT);
    INSERT INTO web_operations VALUES ('op-1','w-1'),('op-2','w-1');
  `);
  return store;
}
const attempt = (
  store: Store,
  op: string,
  phase: string,
  ordinal: number,
  state: string,
  outcome: string | null,
  provider = 'deepseek',
) => store.run('INSERT INTO web_provider_attempts VALUES (?,?,?,?,?,?)', op, phase, ordinal, state, outcome, provider);
const plan = (store: Store, sql: string) =>
  store
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .map((row) => row.detail)
    .join(' | ');

test('installs once (its eight exact names + the marker digest), idempotently; a database without the tables is left alone', (t) => {
  const store = fixture(t);
  assert.equal(cost66bInstalled(store), false);
  installCost66b(store);
  installCost66b(store);
  assert.equal(cost66bInstalled(store), true);
  const names = store.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE name IN (${COST66B_NAMES.map(() => '?').join(',')})`,
    ...COST66B_NAMES,
  );
  assert.equal(names.length, 8);
  assert.deepEqual(
    store
      .all<{ version: number; sha256: string }>('SELECT version,sha256 FROM web_cost66b_schema')
      .map((r) => ({ ...r })),
    [{ version: 1, sha256: COST66B_DIGEST }],
  );
  const bare = new Store(':memory:');
  t.after(() => bare.close());
  installCost66b(bare);
  assert.equal(cost66bInstalled(bare), false);
  assert.equal(pendingSettlements(bare), null, 'before the step: the caller walks every known call, as before');
});

test('STOP WEB_COST66B_SCHEMA_MISMATCH: an own name without the marker, another digest, or a changed statement', (t) => {
  const stray = fixture(t);
  stray.db.exec('CREATE INDEX web_cost66b_operations_world ON web_operations(id)');
  assert.throws(() => installCost66b(stray), /WEB_COST66B_SCHEMA_MISMATCH/);
  assert.equal(cost66bInstalled(stray), false, 'nothing half-installed');

  const digest = fixture(t);
  installCost66b(digest);
  digest.db.exec("UPDATE web_cost66b_schema SET sha256='0'");
  assert.throws(() => installCost66b(digest), /WEB_COST66B_SCHEMA_MISMATCH/);

  const changed = fixture(t);
  installCost66b(changed);
  changed.db.exec('DROP TRIGGER web_cost66b_known_update');
  assert.throws(() => installCost66b(changed), /WEB_COST66B_SCHEMA_MISMATCH/);
});

test('the settle queue: the install queues known paid calls not yet settled; the triggers queue each call that becomes known', (t) => {
  const store = fixture(t);
  attempt(store, 'op-1', 'draft', -1, 'known', 'succeeded');
  attempt(store, 'op-1', 'review', -1, 'known', 'failed');
  attempt(store, 'op-1', 'speech', 0, 'known', 'succeeded', 'byok'); // BYOK: never in the shared budget
  attempt(store, 'op-2', 'draft', -1, 'unknown', null); // UNKNOWN: never settled, never queued
  installCost66b(store, (row) => row.phase === 'review'); // the review call is already settled (Part 66's mark)
  assert.deepEqual(pendingSettlements(store), [{ operationId: 'op-1', phase: 'draft', ordinal: -1 }]);

  // a call written known (insert) and a call that becomes known (update) are queued in the same statement
  attempt(store, 'op-2', 'speech', 3, 'known', 'succeeded');
  attempt(store, 'op-2', 'review', -1, 'sent', null);
  store.run(
    "UPDATE web_provider_attempts SET state='known',outcome='succeeded' WHERE operation_id='op-2' AND phase='review'",
  );
  store.run(
    "UPDATE web_provider_attempts SET state='known',outcome='not_dispatched' WHERE operation_id='op-2' AND phase='draft'",
  );
  assert.deepEqual(pendingSettlements(store), [
    { operationId: 'op-1', phase: 'draft', ordinal: -1 },
    { operationId: 'op-2', phase: 'review', ordinal: -1 },
    { operationId: 'op-2', phase: 'speech', ordinal: 3 },
  ]);
  clearPendingSettlement(store, { operationId: 'op-2', phase: 'speech', ordinal: 3 });
  clearPendingSettlement(store, { operationId: 'op-1', phase: 'draft', ordinal: -1 });
  assert.deepEqual(pendingSettlements(store), [{ operationId: 'op-2', phase: 'review', ordinal: -1 }]);
  // A start with nothing pending reads the queue (its own rows), not the calls: an index-free walk of every known call is gone.
  clearPendingSettlement(store, { operationId: 'op-2', phase: 'review', ordinal: -1 });
  assert.deepEqual(pendingSettlements(store), []);
});

test('the full foreign-key check: once per deploy (version), always for the operator; counts and table names only', (t) => {
  const store = fixture(t);
  assert.throws(() => checkForeignKeys(store, 'v1', 1, 'deploy'), /WEB_SYSTEM_UNAVAILABLE/, 'not before the step');
  installCost66b(store);
  assert.equal(lastForeignKeyCheck(store), null);
  assert.throws(() => checkForeignKeys(store, 'bad version!', 1, 'deploy'), /WEB_CODE_VERSION_INVALID/);
  const clean = checkForeignKeys(store, 'v1', 1_000, 'deploy');
  assert.deepEqual(clean, { kind: 'deploy', version: 'v1', checkedAt: 1_000, violations: 0, tables: [] });

  // A broken row written behind the enforcement's back (enforcement off).
  store.db.exec('PRAGMA foreign_keys=OFF');
  store.db.exec("INSERT INTO web_provider_attempts VALUES ('gone','draft',-1,'known','failed','deepseek')");
  store.db.exec('PRAGMA foreign_keys=ON');
  // A later start of the same version does not scan again: it reads its record.
  assert.deepEqual(checkForeignKeys(store, 'v1', 2_000, 'deploy'), clean);
  // A new version (a deploy) scans once.
  const deploy = checkForeignKeys(store, 'v2', 3_000, 'deploy');
  assert.deepEqual(deploy, {
    kind: 'deploy',
    version: 'v2',
    checkedAt: 3_000,
    violations: 1,
    tables: [{ table: 'web_provider_attempts', rows: 1 }],
  });
  // The operator's 完整性检查 always scans, and is what 系统状态 shows when it is the latest.
  store.db.exec("DELETE FROM web_provider_attempts WHERE operation_id='gone'");
  const operator = checkForeignKeys(store, 'v2', 4_000, 'operator');
  assert.equal(operator.violations, 0);
  assert.deepEqual(lastForeignKeyCheck(store), operator);
  assert.ok(!JSON.stringify(lastForeignKeyCheck(store)).includes('gone'), 'never a row value');
});

test('the purge and the settle queue read through indexes (no table scan)', (t) => {
  const store = fixture(t);
  installCost66b(store);
  assert.match(plan(store, "SELECT id FROM web_operations WHERE world_id='w-1'"), /web_cost66b_operations_world/);
  assert.match(
    plan(store, "SELECT 1 FROM web_local_events WHERE world_id='w-1' LIMIT 1"),
    /web_cost66b_local_events_world/,
  );
  assert.match(
    plan(
      store,
      "SELECT 1 FROM web_operations o CROSS JOIN web_local_events t WHERE o.world_id='w-1' AND t.operation_id=o.id LIMIT 1",
    ),
    /web_cost66b_local_events_operation/,
  );
  assert.doesNotMatch(plan(store, 'SELECT ref FROM web_cost66b_pending ORDER BY ref'), /^SCAN web_provider_attempts/);
});

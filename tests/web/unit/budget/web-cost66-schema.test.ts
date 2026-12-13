import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../../../../apps/server/platform/store.ts';
import {
  COST66_DIGEST,
  COST66_NAMES,
  cost66Installed,
  installCost66,
  markSharedSettled,
  sharedSettled,
} from '../../../../apps/server/budget/web-cost66-schema.ts';

/** Part 66's business runtime step (no numbered migration): install, idempotence, its STOP code and the plans it exists for. */
function fixture(t: test.TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  // The four tables the step indexes, with the columns it names (shapes of migrations 113-131; only what the indexes need).
  store.db.exec(`
    CREATE TABLE web_provider_attempts(operation_id TEXT, phase TEXT, ordinal INTEGER, state TEXT NOT NULL, PRIMARY KEY(operation_id,phase,ordinal));
    CREATE TABLE web_operation_metrics(operation_id TEXT PRIMARY KEY, day TEXT NOT NULL);
    CREATE TABLE web_cocreation_submissions(id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL, processed_at INTEGER);
    CREATE TABLE web_guest_retention(principal_id TEXT PRIMARY KEY, state TEXT NOT NULL, expires_at INTEGER);
  `);
  return store;
}
const plan = (store: Store, sql: string) =>
  store
    .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .map((row) => row.detail)
    .join(' | ');

test('installs once (eight own names + the marker digest), idempotently; a database without the tables is left alone', (t) => {
  const store = fixture(t);
  assert.equal(cost66Installed(store), false);
  installCost66(store);
  installCost66(store);
  assert.equal(cost66Installed(store), true);
  const names = store.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE name IN (${COST66_NAMES.map(() => '?').join(',')})`,
    ...COST66_NAMES,
  );
  assert.equal(names.length, 8);
  assert.deepEqual(
    store
      .all<{ version: number; sha256: string }>('SELECT version,sha256 FROM web_cost66_schema')
      .map((row) => ({ ...row })),
    [{ version: 1, sha256: COST66_DIGEST }],
  );
  const bare = new Store(':memory:');
  t.after(() => bare.close());
  installCost66(bare);
  assert.equal(cost66Installed(bare), false);
});

test('STOP WEB_COST66_SCHEMA_MISMATCH: an own name without the marker, another digest, or a changed statement', (t) => {
  const stray = fixture(t);
  stray.db.exec('CREATE INDEX web_cost66_attempts_state ON web_provider_attempts(operation_id)');
  assert.throws(() => installCost66(stray), /WEB_COST66_SCHEMA_MISMATCH/);
  assert.equal(cost66Installed(stray), false, 'nothing half-installed');

  const digest = fixture(t);
  installCost66(digest);
  digest.db.exec("UPDATE web_cost66_schema SET sha256='0'");
  assert.throws(() => installCost66(digest), /WEB_COST66_SCHEMA_MISMATCH/);

  const changed = fixture(t);
  installCost66(changed);
  changed.db.exec('DROP INDEX web_cost66_guest_due; CREATE INDEX web_cost66_guest_due ON web_guest_retention(state)');
  assert.throws(() => installCost66(changed), /WEB_COST66_SCHEMA_MISMATCH/);
});

test('a settled reservation is remembered by the sha256 of its id only, and only once the step has run', (t) => {
  const store = fixture(t);
  markSharedSettled(store, 'reservation-1');
  assert.equal(sharedSettled(store, 'reservation-1'), false, 'no-op before the step');
  installCost66(store);
  markSharedSettled(store, 'reservation-1');
  markSharedSettled(store, 'reservation-1');
  assert.equal(sharedSettled(store, 'reservation-1'), true);
  assert.equal(sharedSettled(store, 'reservation-2'), false);
  const rows = store.all<{ id_sha256: string }>('SELECT id_sha256 FROM web_cost66_settled');
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.id_sha256, /^[0-9a-f]{64}$/);
  assert.ok(!rows[0]!.id_sha256.includes('reservation'), 'no id is stored');
});

test('the hot-path queries it exists for use its indexes (no table scan)', (t) => {
  const store = fixture(t);
  installCost66(store);
  assert.match(
    plan(store, "SELECT count(*) FROM web_provider_attempts WHERE state='unknown'"),
    /web_cost66_attempts_state/,
  );
  assert.match(plan(store, "SELECT * FROM web_operation_metrics WHERE day>='2026-11-01'"), /web_cost66_metrics_day_op/);
  assert.match(
    plan(store, "SELECT expires_at FROM web_guest_retention WHERE state='active' ORDER BY expires_at LIMIT 1"),
    /web_cost66_guest_due/,
  );
  assert.match(
    plan(store, 'SELECT * FROM web_cocreation_submissions ORDER BY created_at DESC,id DESC LIMIT 31'),
    /web_cost66_cocreation_recent/,
  );
  assert.match(
    plan(
      store,
      "SELECT * FROM web_cocreation_submissions WHERE status='new' ORDER BY created_at DESC,id DESC LIMIT 31",
    ),
    /web_cost66_cocreation_status/,
  );
  for (const sql of [
    "SELECT count(*) FROM web_provider_attempts WHERE state='unknown'",
    "SELECT expires_at FROM web_guest_retention WHERE state='active' ORDER BY expires_at LIMIT 1",
  ])
    assert.doesNotMatch(plan(store, sql), /^SCAN web_/);
});

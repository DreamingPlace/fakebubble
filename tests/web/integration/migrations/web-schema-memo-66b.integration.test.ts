import test from 'node:test';
import assert from 'node:assert/strict';
import { topology54 } from '../../fixtures/topology-54.ts';

/**
 * the runtime steps' schema checks (~40 at every start, each a scan of the ~950 schema entries: ~38k rows per start) are
 * answered from the store's in-memory copy of sqlite_master. On the real production schema (every migration and runtime step
 * installed), each shape must give exactly SQLite's answer, and the copy is read once.
 */
const ENTRIES = {
  business: 'tests/web/fixtures/cloudflare-business-66-worker.ts',
  budget: 'tests/web/fixtures/cloudflare-budget-66-worker.ts',
};
const sorted = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).sort();

test('66b: every schema question the store answers from memory equals SQLite, and reads the schema once', async (t) => {
  const f = await topology54(t, undefined, {}, ENTRIES);
  await f.install();
  await f.newPlayer(0);
  const queries = [
    { sql: "SELECT sql FROM sqlite_master WHERE name='web_principals'" },
    { sql: 'SELECT sql FROM sqlite_master WHERE name=?', params: ['web_cost66b_pending'] },
    { sql: 'SELECT sql FROM sqlite_master WHERE name=?', params: ['no_such_object'] },
    { sql: "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?", params: ['web_cost66b_known_insert'] },
    { sql: "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", params: ['web_cost66b_known_insert'] },
    { sql: 'SELECT sql FROM sqlite_master WHERE type=? AND name=?', params: ['index', 'web_cost66b_operations_world'] },
    { sql: "SELECT sql FROM sqlite_master WHERE name='sqlite_autoindex_web_principals_1'" },
    {
      sql: `SELECT name,sql FROM sqlite_master WHERE name IN ('web_cost66b_pending','web_cost66b_fk_checks','missing')`,
    },
    { sql: 'SELECT name,sql FROM sqlite_master WHERE name IN (?,?)', params: ['web_cost66b_schema', 'web_operations'] },
    { sql: "SELECT name FROM sqlite_master WHERE name GLOB 'web_cost66*' ORDER BY name" },
    { sql: "SELECT name FROM sqlite_master WHERE name GLOB 'web_meme_*' ORDER BY name" },
    {
      sql: "SELECT name FROM sqlite_master WHERE name GLOB 'web_cast_doc*' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    },
    { sql: "SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name GLOB 'web_turn_*'" },
    { sql: "SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name GLOB 'web_cost66b_*'" },
    {
      sql: `SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name GLOB 'web_welcome_material_lines_*'
      OR type='trigger' AND name GLOB 'web_provider_welcome_lines_*'`,
    },
    {
      sql: "SELECT count(*) n FROM sqlite_master WHERE type='table' AND name GLOB 'web_byok_*' AND name<>'web_byok_schema'",
    },
  ];
  const exists = [
    { name: 'web_operations', type: 'table' },
    { name: 'web_operations', type: 'trigger' },
    { name: 'web_operations' },
    { name: 'web_cost66b_operations_world', type: 'index' },
    { name: 'web_cost66b_known_insert', type: 'trigger' },
    { name: 'web_cost66b_known_insert', type: 'table' },
    { name: 'nothing' },
    { name: 'nothing', type: 'table' },
  ];
  const result = (await f.business('/__test/66b-schema', { queries, exists })) as {
    memo: unknown[][];
    direct: unknown[][];
    has: boolean[];
    present: boolean[];
    ddl: boolean[];
    memoRows: number;
  };
  for (const [i, query] of queries.entries())
    assert.deepEqual(sorted(result.memo[i]!), sorted(result.direct[i]!), query.sql);
  assert.deepEqual(result.has, result.present);
  assert.deepEqual(result.present, [true, false, true, true, true, false, false, false]);
  // [a, b] before any DDL, after CREATE a, after RENAME a TO b, inside a transaction that made a and dropped b, after its rollback,
  // after DROP b.
  assert.deepEqual(result.ddl, [false, false, true, false, false, true, true, false, false, true, false, false]);
  // Some answers are not empty (the test would be vacuous otherwise).
  assert.ok(result.direct.filter((rows) => rows.length > 0).length >= 12);
  // At most one read of the copy (a few hundred rows... ~1k), not one scan per question.
  assert.ok(result.memoRows <= 1_500, `memo read ${result.memoRows} rows`);
});

import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  FINAL_OPERATION_STATUSES,
  OPEN_OPERATION_STATUSES,
  openStatusSql,
  runningStatusSql,
} from '../../../apps/server/admission/web-operation-status.ts';

/**
 * Part 66: the hot-path queries say `status IN (in flight)` instead of `status NOT IN (final)` (same rows, but index-driven).
 * That is only the same answer while the two lists split the stored CHECK exactly: this test reads the CHECK from the migrations.
 */
const folder = new URL('../../../apps/server/web-migrations/', import.meta.url);
const sql = readdirSync(folder)
  .filter((file) => file.endsWith('.sql'))
  .sort()
  .map((file) => [file, readFileSync(new URL(file, folder), 'utf8')] as const);

test('the open and final lists split the CHECK of web_operations.status exactly, and no migration redefines it', () => {
  const defining = sql.filter(([, text]) => /CREATE TABLE web_operations\s*\(/.test(text));
  assert.deepEqual(
    defining.map(([file]) => file),
    ['100_web_instance.sql'],
    'web_operations is created once (a rebuild would need this test updated)',
  );
  const table = defining[0]![1].slice(defining[0]![1].indexOf('CREATE TABLE web_operations'));
  const check = /status TEXT NOT NULL CHECK\(status IN\s*\(([^)]*)\)\)/.exec(table);
  assert.ok(check, 'the CHECK is found');
  const stored = [...check[1]!.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!).sort();
  assert.deepEqual([...OPEN_OPERATION_STATUSES, ...FINAL_OPERATION_STATUSES].sort(), stored);
  assert.equal(new Set([...OPEN_OPERATION_STATUSES, ...FINAL_OPERATION_STATUSES]).size, stored.length, 'disjoint');
});

test('IN (open) selects exactly the rows NOT IN (final) selects, through the status index', () => {
  const db = new DatabaseSync(':memory:');
  const statuses = [...OPEN_OPERATION_STATUSES, ...FINAL_OPERATION_STATUSES];
  db.exec('CREATE TABLE ops(id INTEGER PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL)');
  db.exec('CREATE INDEX ops_waiting ON ops(status,created_at,id)');
  const insert = db.prepare('INSERT INTO ops(status,created_at) VALUES (?,?)');
  for (let i = 0; i < 2_000; i++) insert.run(statuses[i % statuses.length]!, i);
  const ids = (where: string) =>
    (db.prepare(`SELECT id FROM ops WHERE ${where} ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
  assert.deepEqual(ids(openStatusSql()), ids("status NOT IN ('published','cancelled','failed')"));
  assert.deepEqual(ids(runningStatusSql()), ids("status NOT IN ('published','cancelled','failed','unknown')"));
  assert.deepEqual(ids(openStatusSql('o.').replace('o.', '')), ids(openStatusSql()));
  const plan = (where: string) =>
    (db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM ops WHERE ${where}`).all() as { detail: string }[])
      .map((r) => r.detail)
      .join(' | ');
  assert.match(plan(openStatusSql()), /USING (COVERING )?INDEX ops_waiting/);
  assert.match(plan("status NOT IN ('published','cancelled','failed')"), /SCAN/, 'the old form scans');
});

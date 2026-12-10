import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import type { SystemIntegrity } from '../../../packages/contracts/web-system.ts';

/**
 * Part 66b: what a business start may read, one digest-checked RUNTIME STEP (no numbered migration: expected-migrations stays
 * byte-identical, last step 131). Installed at business-object start next to Part 66's step; an older Worker ignores every object
 * below (a trigger that fills a queue nobody reads changes no answer), so a rollback stays safe.
 *
 *   - `web_cost66b_pending`: the provider calls whose bill is known locally and NOT yet confirmed settled in the budget Worker, one
 *     row per call (`ref` = operation:phase:ordinal; the column is deliberately not named operation_id, so the purge's audit of
 *     operation rows does not count it as reply content). Filled by the two triggers below in the same statement that makes a call
 *     known, emptied when the budget Worker accepted the settlement (WebCloudBudgetClient). Before, every start walked EVERY known
 *     call ever made (Part 66 cut the RPCs, not the walk): now a start reads this queue, ~0 rows when nothing is pending.
 *   - `web_cost66b_known_insert` / `web_cost66b_known_update`: the two triggers (a row written known, a row becoming known).
 *   - `web_cost66b_fk_checks`: the result of the FULL foreign-key check, per code version: once per deploy (the first start of a new
 *     version) and on demand from 系统状态. Before, every start of the object ran it over the whole database (~37 k rows read at
 *     production size, on each start); SQLite enforces every foreign key on each write (`PRAGMA foreign_keys=1` is still asserted at
 *     every start), so the full check only guards against what a write cannot cause. Counts and table names only, never a row.
 *
 * The step's MARKER is `web_cost66b_schema` (version 1 + the sha256 of the statements). STOP code: WEB_COST66B_SCHEMA_MISMATCH - one of
 * the step's own names exists without the marker, the marker holds another digest, or a stored statement is not the one below.
 *   - `web_cost66b_operations_world` / `web_cost66b_local_events_world` / `web_cost66b_local_events_operation`: a guest's purge looks
 *     up the guest's replies and events by world and by reply (the lifecycle audit, the cleaners; the only operation_id index of
 *     web_local_events is partial, kind='operation'). Without these, every purge read EVERY reply and event ever kept, several times over
 *     (measured: ~2.6 M rows per purged guest at 100k replies); with them, the rows of that one guest.
 *
 * Name guard: exactly the step's own eight names, never a pattern (the #115 lesson, tests/web/unit/web-runtime-step-names.test.ts).
 */
const PENDING = 'web_cost66b_pending';
const FK = 'web_cost66b_fk_checks';
const MARKER = 'web_cost66b_schema';
const KNOWN = "NEW.state='known' AND NEW.outcome IN ('succeeded','failed') AND NEW.provider<>'byok'";
const objects: [name: string, statement: string][] = [
  [PENDING, `CREATE TABLE ${PENDING}(ref TEXT PRIMARY KEY CHECK(length(ref) BETWEEN 5 AND 300)) STRICT`],
  [
    'web_cost66b_known_insert',
    `CREATE TRIGGER web_cost66b_known_insert AFTER INSERT ON web_provider_attempts WHEN ${KNOWN}
    BEGIN INSERT OR IGNORE INTO ${PENDING}(ref) VALUES (NEW.operation_id||':'||NEW.phase||':'||NEW.ordinal); END`,
  ],
  [
    'web_cost66b_known_update',
    `CREATE TRIGGER web_cost66b_known_update AFTER UPDATE OF state ON web_provider_attempts WHEN ${KNOWN}
    BEGIN INSERT OR IGNORE INTO ${PENDING}(ref) VALUES (NEW.operation_id||':'||NEW.phase||':'||NEW.ordinal); END`,
  ],
  [
    FK,
    `CREATE TABLE ${FK}(kind TEXT NOT NULL CHECK(kind IN ('deploy','operator')),
    version TEXT NOT NULL CHECK(length(version) BETWEEN 1 AND 128),checked_at INTEGER NOT NULL,
    violations INTEGER NOT NULL CHECK(violations>=0),tables_json TEXT NOT NULL,PRIMARY KEY(kind,version)) STRICT`,
  ],
  ['web_cost66b_operations_world', 'CREATE INDEX web_cost66b_operations_world ON web_operations(world_id)'],
  ['web_cost66b_local_events_world', 'CREATE INDEX web_cost66b_local_events_world ON web_local_events(world_id)'],
  [
    'web_cost66b_local_events_operation',
    'CREATE INDEX web_cost66b_local_events_operation ON web_local_events(operation_id)',
  ],
];
const MARKER_DDL = `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`;
export const COST66B_DIGEST = createHash('sha256')
  .update(objects.map(([, statement]) => statement).join(';\n'))
  .digest('hex');
/** Exactly this step's own names; the guard matches nothing else. */
export const COST66B_NAMES = [...objects.map(([name]) => name), MARKER] as const;
const MISMATCH = 'WEB_COST66B_SCHEMA_MISMATCH';
const ownNames = `(${COST66B_NAMES.map((name) => `'${name}'`).join(',')})`;

type Store = Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>;
export const cost66bInstalled = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${MARKER}'`);

/**
 * Installs the step when it has not run (on a database that has web_provider_attempts) and checks it either way. Idempotent. The
 * install queues every known call that Part 66's settled marks do not cover yet (`settled(id)`), once: the first start after it
 * settles those, as the start before it would have.
 */
export function installCost66b(
  store: Store,
  settled?: (row: { operation_id: string; phase: string; ordinal: number }) => boolean,
) {
  for (const table of ['web_provider_attempts', 'web_operations', 'web_local_events'])
    if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)) return;
  store.transaction(() => {
    if (!cost66bInstalled(store)) {
      ensure(!store.get(`SELECT 1 FROM sqlite_master WHERE name IN ${ownNames}`), MISMATCH);
      for (const [, statement] of objects) store.run(statement);
      store.run(MARKER_DDL);
      store.run(`INSERT INTO ${MARKER} VALUES (1,?)`, COST66B_DIGEST);
      for (const row of store.all<{ operation_id: string; phase: string; ordinal: number }>(
        `SELECT operation_id,phase,ordinal FROM web_provider_attempts
        WHERE state='known' AND outcome IN ('succeeded','failed') AND provider<>'byok'`,
      ))
        if (!settled?.(row))
          store.run(
            `INSERT OR IGNORE INTO ${PENDING}(ref) VALUES (?)`,
            `${row.operation_id}:${row.phase}:${row.ordinal}`,
          );
    }
    const rows = store.all<{ version: number; sha256: string }>(`SELECT * FROM ${MARKER}`);
    ensure(rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === COST66B_DIGEST, MISMATCH);
    const stored = new Map(
      store
        .all<{ name: string; sql: string }>(`SELECT name,sql FROM sqlite_master WHERE name IN ${ownNames}`)
        .map((row) => [row.name, row.sql]),
    );
    const expected: [string, string][] = [...objects, [MARKER, MARKER_DDL]];
    ensure(stored.size === expected.length && expected.every(([name, sql]) => stored.get(name) === sql), MISMATCH);
  });
}

type Key = { operationId: string; phase: string; ordinal: number };
const ref = (key: Key) => `${key.operationId}:${key.phase}:${key.ordinal}`;
/** The calls a start must still settle in the budget Worker (null before the step has run: the caller walks every known call). */
export function pendingSettlements(store: Pick<BusinessStore, 'get' | 'all'>): Key[] | null {
  if (!cost66bInstalled(store)) return null;
  return store.all<{ ref: string }>(`SELECT ref FROM ${PENDING} ORDER BY ref`).flatMap((row) => {
    const match = /^(.+):(draft|review|speech):(-?\d+)$/.exec(row.ref);
    return match ? [{ operationId: match[1]!, phase: match[2]!, ordinal: Number(match[3]) }] : [];
  });
}
/** The budget Worker accepted this call's settlement (or it needs none): it leaves the queue. No-op before the step has run. */
export function clearPendingSettlement(store: Pick<BusinessStore, 'get' | 'run'>, key: Key) {
  if (cost66bInstalled(store)) store.run(`DELETE FROM ${PENDING} WHERE ref=?`, ref(key));
}

const fkResult = (store: Pick<BusinessStore, 'all'>) => {
  const tables = new Map<string, number>();
  for (const row of store.all<{ table: string }>('PRAGMA foreign_key_check'))
    tables.set(String(row.table), (tables.get(String(row.table)) ?? 0) + 1);
  return [...tables].sort((a, b) => b[1] - a[1]).map(([table, rows]) => ({ table, rows }));
};
/**
 * The full check, recorded for `version`. `deploy`: only when this version has no record yet (the first start of a new deploy), so
 * any later start of the same version reads one row; a version whose record shows violations still refuses every start, as every
 * start did before. `operator`: always runs (系统状态's button) and replaces that version's operator record. Returns the record.
 */
export function checkForeignKeys(store: Store, version: string, now: number, kind: 'deploy' | 'operator') {
  ensure(cost66bInstalled(store), 'WEB_SYSTEM_UNAVAILABLE');
  ensure(/^[A-Za-z0-9._:-]{1,128}$/.test(version), 'WEB_CODE_VERSION_INVALID');
  const prior =
    kind === 'deploy'
      ? store.get<{ violations: number }>(`SELECT violations FROM ${FK} WHERE kind='deploy' AND version=?`, version)
      : undefined;
  if (!prior) {
    const tables = fkResult(store);
    store.run(
      `INSERT INTO ${FK}(kind,version,checked_at,violations,tables_json) VALUES (?,?,?,?,?)
      ON CONFLICT(kind,version) DO UPDATE SET checked_at=excluded.checked_at,violations=excluded.violations,tables_json=excluded.tables_json`,
      kind,
      version,
      now,
      tables.reduce((sum, t) => sum + t.rows, 0),
      JSON.stringify(tables.slice(0, 20)),
    );
  }
  const row = store.get<{ checked_at: number; violations: number; tables_json: string }>(
    `SELECT checked_at,violations,tables_json FROM ${FK} WHERE kind=? AND version=?`,
    kind,
    version,
  )!;
  return {
    kind,
    version,
    checkedAt: row.checked_at,
    violations: row.violations,
    tables: JSON.parse(row.tables_json) as { table: string; rows: number }[],
  };
}
/** The most recent check (deploy or operator) for 系统状态: when, which kind, how many violating rows, in which tables. */
export function lastForeignKeyCheck(store: Pick<BusinessStore, 'get'>): SystemIntegrity {
  if (!cost66bInstalled(store)) return null;
  const row = store.get<{
    kind: 'deploy' | 'operator';
    version: string;
    checked_at: number;
    violations: number;
    tables_json: string;
  }>(`SELECT * FROM ${FK} ORDER BY checked_at DESC,kind LIMIT 1`);
  if (!row) return null;
  return {
    kind: row.kind,
    version: row.version,
    checkedAt: row.checked_at,
    violations: row.violations,
    tables: JSON.parse(row.tables_json) as { table: string; rows: number }[],
  };
}

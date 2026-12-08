import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * Part 66: rows-read hygiene of the business object, one digest-checked RUNTIME STEP (no numbered migration: expected-migrations stays
 * byte-identical, last step 131). Installed at business-object start; an older Worker ignores every object below (an extra index or
 * table changes no answer), so a rollback stays safe.
 *
 *   - `web_cost66_settled`: which shared reservations are known to be SETTLED in the budget Worker, as the sha256 of the reservation
 *     id (no operation, principal or any other id is stored). Before Part 66 every start of the business object re-read and re-settled
 *     EVERY known provider call ever made (two budget RPCs each, a number that only grows), and a single failure made the next request
 *     or alarm start over from the first one. Now a start settles only the calls not marked here.
 *   - `web_cost66_attempts_state`: web_provider_attempts had no index on `state`; the UNKNOWN counts of 系统状态 / 总览 and the start's
 *     recovery scanned the whole table (Part 60 finding).
 *   - `web_cost66_metrics_day_op`: 技术指标's 31-day join (metrics by day, then each reply's attempts by primary key) drives from the
 *     days, not from every attempt's json (Part 60 finding).
 *   - `web_cost66_guest_due`: the retention alarm's "who is due next" and its sweep candidates walk the guests by state and expiry
 *     instead of joining every principal ever created (three rows read per guest, on every alarm, before Part 66).
 *   - three on web_cocreation_submissions: the 共创收件箱 list with no character filter (all, by status, 已处理 by processed time) walks an
 *     index for its 31 rows instead of sorting the whole table (Part 60 finding).
 *
 * The step's MARKER is `web_cost66_schema` (version 1 + the sha256 of the statements). STOP code: WEB_COST66_SCHEMA_MISMATCH - one of the
 * step's own names exists without the marker, the marker holds another digest, or a stored statement is not the one below.
 * Name guard: exactly the step's own eight names, never a pattern (the #115 lesson, tests/web/unit/web-runtime-step-names.test.ts).
 */
const SETTLED = 'web_cost66_settled';
const MARKER = 'web_cost66_schema';
const objects: [name: string, statement: string][] = [
  [SETTLED, `CREATE TABLE ${SETTLED}(id_sha256 TEXT PRIMARY KEY CHECK(length(id_sha256)=64)) STRICT, WITHOUT ROWID`],
  ['web_cost66_attempts_state', 'CREATE INDEX web_cost66_attempts_state ON web_provider_attempts(state)'],
  ['web_cost66_metrics_day_op', 'CREATE INDEX web_cost66_metrics_day_op ON web_operation_metrics(day,operation_id)'],
  ['web_cost66_guest_due', 'CREATE INDEX web_cost66_guest_due ON web_guest_retention(state,expires_at)'],
  [
    'web_cost66_cocreation_recent',
    'CREATE INDEX web_cost66_cocreation_recent ON web_cocreation_submissions(created_at DESC,id DESC)',
  ],
  [
    'web_cost66_cocreation_status',
    'CREATE INDEX web_cost66_cocreation_status ON web_cocreation_submissions(status,created_at DESC,id DESC)',
  ],
  [
    'web_cost66_cocreation_processed',
    'CREATE INDEX web_cost66_cocreation_processed ON web_cocreation_submissions(status,coalesce(processed_at,created_at) DESC,id DESC)',
  ],
];
const MARKER_DDL = `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`;
export const COST66_DIGEST = createHash('sha256')
  .update(objects.map(([, statement]) => statement).join(';\n'))
  .digest('hex');
/** Exactly this step's own names; the guard matches nothing else. */
export const COST66_NAMES = [...objects.map(([name]) => name), MARKER] as const;
const MISMATCH = 'WEB_COST66_SCHEMA_MISMATCH';
const ownNames = `(${COST66_NAMES.map((name) => `'${name}'`).join(',')})`;
const REQUIRED = [
  'web_provider_attempts',
  'web_operation_metrics',
  'web_cocreation_submissions',
  'web_guest_retention',
];

type Store = Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>;
export const cost66Installed = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${MARKER}'`);

/** Installs the step when it has not run (on a database that has the four tables) and checks it either way. Idempotent. */
export function installCost66(store: Store) {
  for (const table of REQUIRED)
    if (!store.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${table}'`)) return;
  store.transaction(() => {
    if (!cost66Installed(store)) {
      ensure(!store.get(`SELECT 1 FROM sqlite_master WHERE name IN ${ownNames}`), MISMATCH);
      for (const [, statement] of objects) store.run(statement);
      store.run(MARKER_DDL);
      store.run(`INSERT INTO ${MARKER} VALUES (1,?)`, COST66_DIGEST);
    }
    const rows = store.all<{ version: number; sha256: string }>(`SELECT * FROM ${MARKER}`);
    ensure(rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === COST66_DIGEST, MISMATCH);
    const stored = new Map(
      store
        .all<{ name: string; sql: string }>(`SELECT name,sql FROM sqlite_master WHERE name IN ${ownNames}`)
        .map((row) => [row.name, row.sql]),
    );
    const expected: [string, string][] = [...objects, [MARKER, MARKER_DDL]];
    ensure(stored.size === expected.length && expected.every(([name, sql]) => stored.get(name) === sql), MISMATCH);
  });
}

const idHash = (id: string) => createHash('sha256').update(id).digest('hex');
/** Whether this shared reservation is known to be settled in the budget Worker (false before the step has run). */
export function sharedSettled(store: Pick<BusinessStore, 'get'>, id: string) {
  return cost66Installed(store) && !!store.get(`SELECT 1 FROM ${SETTLED} WHERE id_sha256=?`, idHash(id));
}
/** Records that the budget Worker accepted the settlement (after its RPC returned). No-op before the step has run. */
export function markSharedSettled(store: Pick<BusinessStore, 'get' | 'run'>, id: string) {
  if (cost66Installed(store)) store.run(`INSERT OR IGNORE INTO ${SETTLED}(id_sha256) VALUES (?)`, idHash(id));
}

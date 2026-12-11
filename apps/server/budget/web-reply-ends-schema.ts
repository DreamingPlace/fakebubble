import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * Why a reply ended, one digest-checked RUNTIME STEP (no numbered migration: expected-migrations stays byte-identical). Installed at
 * business-object start; an older Worker ignores both tables, so a rollback stays safe.
 *
 *   - `web_reply_ends`: one row per reply that ended as failed or cancelled (and, before it ends, the last refusal that kept it from
 *     starting). Fixed codes, a stage, a provider name, times and counters; never an id of a player, a world or a conversation and never
 *     content. The reply's own id is the key, like web_operation_metrics (a shell: it outlives a purge, it holds no content). The
 *     reply's failure_code column is NOT used for these codes: that column is read by the player's own operation view and event stream.
 *   - `web_reply_hours`: counts per UTC hour of the same ends, and of the budget breaker opening and the alarm's no-progress backoff.
 *     Time, kind, code, stage, counts and durations: no id of any kind, so it is anonymous operational data.
 *
 * The step's MARKER is `web_reply_ends_schema` (version 1 + the sha256 of the statements). STOP code: WEB_REPLY_ENDS_SCHEMA_MISMATCH -
 * one of the step's own names exists without the marker, the marker holds another digest, or a stored statement is not the one below.
 * Name guard: exactly the step's own names, never a pattern (tests/web/unit/web-runtime-step-names.test.ts).
 */
export const REPLY_STAGES = [
  'admission',
  'queue',
  'budget',
  'batching',
  'dispatch',
  'draft',
  'review',
  'voice',
  'end-reconcile',
] as const;
export type ReplyStage = (typeof REPLY_STAGES)[number];
export const REPLY_OUTCOMES = ['failed', 'cancelled'] as const;
export type ReplyOutcome = (typeof REPLY_OUTCOMES)[number];
/** The kinds counted per hour: the two outcomes, a turn batch that could not be admitted, and the two Worker-level events. */
export const HOUR_KINDS = ['failed', 'cancelled', 'batch_refused', 'breaker_open', 'alarm_no_progress'] as const;
export type HourKind = (typeof HOUR_KINDS)[number];

const ENDS = 'web_reply_ends';
const HOURS = 'web_reply_hours';
const MARKER = 'web_reply_ends_schema';
const list = (values: readonly string[]) => values.map((value) => `'${value}'`).join(',');
const LABEL = (column: string) => `length(${column}) BETWEEN 1 AND 128 AND ${column} NOT GLOB '*[^A-Za-z0-9_.:,-]*'`;
const objects: [name: string, statement: string][] = [
  [
    ENDS,
    `CREATE TABLE ${ENDS}(operation_id TEXT PRIMARY KEY,
    outcome TEXT CHECK(outcome IS NULL OR outcome IN (${list(REPLY_OUTCOMES)})),
    ended_at INTEGER CHECK(ended_at IS NULL OR ended_at>=0),
    code TEXT CHECK(code IS NULL OR (${LABEL('code')})),
    stage TEXT CHECK(stage IS NULL OR stage IN (${list(REPLY_STAGES)})),
    detail TEXT CHECK(detail IS NULL OR (${LABEL('detail')})),
    provider TEXT CHECK(provider IS NULL OR (${LABEL('provider')})),
    queue_ms INTEGER CHECK(queue_ms IS NULL OR queue_ms>=0),
    run_ms INTEGER CHECK(run_ms IS NULL OR run_ms>=0),
    total_ms INTEGER CHECK(total_ms IS NULL OR total_ms>=0),
    guard_refused INTEGER NOT NULL DEFAULT 0 CHECK(guard_refused IN (0,1)),
    note_stage TEXT CHECK(note_stage IS NULL OR note_stage IN (${list(REPLY_STAGES)})),
    note_code TEXT CHECK(note_code IS NULL OR (${LABEL('note_code')})),
    note_count INTEGER NOT NULL DEFAULT 0 CHECK(note_count>=0),
    note_at INTEGER CHECK(note_at IS NULL OR note_at>=0),
    CHECK((outcome IS NULL)=(ended_at IS NULL) AND (outcome IS NULL)=(code IS NULL) AND (outcome IS NULL)=(stage IS NULL))) STRICT`,
  ],
  ['web_reply_ends_time', `CREATE INDEX web_reply_ends_time ON ${ENDS}(ended_at)`],
  [
    HOURS,
    `CREATE TABLE ${HOURS}(hour INTEGER NOT NULL CHECK(hour>=0),
    kind TEXT NOT NULL CHECK(kind IN (${list(HOUR_KINDS)})),
    code TEXT NOT NULL CHECK(${LABEL('code')}),
    stage TEXT NOT NULL CHECK(stage IN (${list(REPLY_STAGES)})),
    n INTEGER NOT NULL CHECK(n>0),
    queue_ms_total INTEGER NOT NULL DEFAULT 0 CHECK(queue_ms_total>=0),
    run_ms_total INTEGER NOT NULL DEFAULT 0 CHECK(run_ms_total>=0),
    run_ms_max INTEGER NOT NULL DEFAULT 0 CHECK(run_ms_max>=0),
    PRIMARY KEY(hour,kind,code,stage)) STRICT`,
  ],
];
const MARKER_DDL = `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`;
export const REPLY_ENDS_DIGEST = createHash('sha256')
  .update(objects.map(([, statement]) => statement).join(';\n'))
  .digest('hex');
/** Exactly this step's own names; the guard matches nothing else. */
export const REPLY_ENDS_NAMES = [...objects.map(([name]) => name), MARKER] as const;
const MISMATCH = 'WEB_REPLY_ENDS_SCHEMA_MISMATCH';
const ownNames = `(${REPLY_ENDS_NAMES.map((name) => `'${name}'`).join(',')})`;

type Store = Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>;
export const replyEndsInstalled = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${MARKER}'`);

/** Installs the step when it has not run (on a database that has web_operations) and checks it either way. Idempotent. */
export function installReplyEnds(store: Store) {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_operations'")) return;
  store.transaction(() => {
    if (!replyEndsInstalled(store)) {
      ensure(!store.get(`SELECT 1 FROM sqlite_master WHERE name IN ${ownNames}`), MISMATCH);
      for (const [, statement] of objects) store.run(statement);
      store.run(MARKER_DDL);
      store.run(`INSERT INTO ${MARKER} VALUES (1,?)`, REPLY_ENDS_DIGEST);
    }
    const rows = store.all<{ version: number; sha256: string }>(`SELECT * FROM ${MARKER}`);
    ensure(rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === REPLY_ENDS_DIGEST, MISMATCH);
    const stored = new Map(
      store
        .all<{ name: string; sql: string }>(`SELECT name,sql FROM sqlite_master WHERE name IN ${ownNames}`)
        .map((row) => [row.name, row.sql]),
    );
    const expected: [string, string][] = [...objects, [MARKER, MARKER_DDL]];
    ensure(stored.size === expected.length && expected.every(([name, sql]) => stored.get(name) === sql), MISMATCH);
  });
}

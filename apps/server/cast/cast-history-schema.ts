import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The cast DRAFT's history (Part 24b-8): web_cast_draft stays the one live row (its revision is the compare-and-swap counter of the
 * editor), and every draft write - a save, a file import, a restore - also leaves ONE immutable row in `web_cast_draft_revisions`, with
 * the same revision number the draft got. The cast file import is a three-way merge: a file names the draft revision it was exported
 * from (`base`), and the merge needs that revision's document back.
 *
 * NO numbered migration (expected-migrations is untouched: 56 + 56, last step 131). The table and its two triggers are a digest-checked
 * RUNTIME STEP, like Parts 39, 59 and 65: installed at business-object start and, on a database where that has not run yet, by the first
 * draft write (save, import, restore) before it writes. Reads never install: before the step has run the history is simply empty
 * (readers check the table exists). The step's MARKER is `web_cast_history_schema` (one row: version 1 and the sha256 of the statements
 * below). STOP code: WEB_CAST_HISTORY_SCHEMA_MISMATCH - one of this step's own names exists without the marker, the marker holds another
 * digest, or the stored DDL of the table / a trigger is not the statement below.
 *
 * Name guard: exactly this step's four names (the table, its two triggers, the marker), by name and never by a wide pattern: the
 * numbered migration 129's `web_cast_draft` / `web_cast_publications` and the `web_cast_docs*` step (cast-doc-store.ts) sit in the same
 * `web_cast_` family and must never be mistaken for ours (the #115 lesson, tests/web/unit/web-runtime-step-names.test.ts).
 *
 * Nothing here is player data: no principal, world, conversation or operation id, no message. `member_id` / `session_id` say which
 * administrator wrote the revision (the console shows a mark and the label the owner gave, never an id); neither is a foreign key, so
 * removing a member or a session never touches the history. A document too large for a row is stored as the pointer of
 * cast-doc-store.ts (content addressed, in web_cast_docs), exactly like the draft and the publications.
 *
 * Rows never change. Only the OLDEST may go: at least the newest 200 revisions are always kept (the trigger refuses anything newer), and
 * the business object prunes everything older than the newest 300 when it writes.
 */
const TABLE = 'web_cast_draft_revisions';
const MARKER = 'web_cast_history_schema';
const TRIGGER_NO_UPDATE = 'web_cast_draft_revisions_no_update';
const TRIGGER_KEEP_RECENT = 'web_cast_draft_revisions_keep_recent';

const statements = [
  `CREATE TABLE ${TABLE} (
  revision INTEGER PRIMARY KEY CHECK(revision>0),
  doc_json TEXT NOT NULL CHECK(json_valid(doc_json) AND length(doc_json)<=300000),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  -- baseline: the draft as it was before its first recorded write (written by that write); save: the editor, 共创 adoption;
  -- import: a cast file (merge or replace), the old-data import, a profile import; restore: an older revision copied back.
  kind TEXT NOT NULL CHECK(kind IN ('baseline','save','import','restore')),
  from_revision INTEGER CHECK(from_revision IS NULL OR from_revision<revision),
  member_id TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  CHECK((kind='restore')=(from_revision IS NOT NULL))
) STRICT`,
  `CREATE TRIGGER ${TRIGGER_NO_UPDATE} BEFORE UPDATE ON ${TABLE}
BEGIN SELECT RAISE(ABORT,'WEB_CAST_HISTORY_IMMUTABLE'); END`,
  `CREATE TRIGGER ${TRIGGER_KEEP_RECENT} BEFORE DELETE ON ${TABLE}
WHEN OLD.revision > (SELECT max(revision) FROM ${TABLE})-200
BEGIN SELECT RAISE(ABORT,'WEB_CAST_HISTORY_IMMUTABLE'); END`,
];
const MARKER_DDL = `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`;
export const CAST_HISTORY_DIGEST = createHash('sha256').update(statements.join(';\n')).digest('hex');
/** Exactly this step's own names; the guard matches nothing else. */
export const CAST_HISTORY_NAMES = [TABLE, MARKER, TRIGGER_NO_UPDATE, TRIGGER_KEEP_RECENT] as const;

type Store = Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>;
const MISMATCH = 'WEB_CAST_HISTORY_SCHEMA_MISMATCH';
const ownNames = `(${CAST_HISTORY_NAMES.map((name) => `'${name}'`).join(',')})`;

/** Whether the step has run (its marker exists). Reads use this to answer "no history yet" instead of failing. */
export const castHistoryInstalled = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${MARKER}'`);

/**
 * Installs the step when it has not run (needs the draft table of migration 129: without it nothing is installed) and checks it
 * either way. Idempotent; safe to call from inside a transaction.
 */
export function installCastHistory(store: Store) {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_cast_draft'")) return;
  store.transaction(() => {
    if (!castHistoryInstalled(store)) {
      ensure(!store.get(`SELECT 1 FROM sqlite_master WHERE name IN ${ownNames}`), MISMATCH);
      for (const statement of statements) store.run(statement);
      store.run(MARKER_DDL);
      store.run(`INSERT INTO ${MARKER} VALUES (1,?)`, CAST_HISTORY_DIGEST);
    }
    const rows = store.all<{ version: number; sha256: string }>(`SELECT * FROM ${MARKER}`);
    ensure(rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === CAST_HISTORY_DIGEST, MISMATCH);
    // The stored DDL is the statement that was digested: a table or trigger changed behind the marker's back is a mismatch too.
    const stored = new Map(
      store
        .all<{ name: string; sql: string }>(`SELECT name,sql FROM sqlite_master WHERE name IN ${ownNames}`)
        .map((row) => [row.name, row.sql]),
    );
    const expected: [string, string][] = [
      [TABLE, statements[0]!],
      [TRIGGER_NO_UPDATE, statements[1]!],
      [TRIGGER_KEEP_RECENT, statements[2]!],
      [MARKER, MARKER_DDL],
    ];
    ensure(stored.size === expected.length && expected.every(([name, sql]) => stored.get(name) === sql), MISMATCH);
  });
}

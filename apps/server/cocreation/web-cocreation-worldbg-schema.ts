import { createHash } from 'node:crypto';
import type { BusinessStore } from '../platform/store-contract.ts';
import { ensure } from '../../../packages/domain/errors.ts';

/**
 * Part 65: players' suggestions for the world background. The inbox's `kind` column only allows character / memo / pair (migration 131),
 * so a suggestion lives in its own table. NO numbered migration (expected-migrations is untouched): the table is installed idempotently
 * at business-object start and checked against the digest of its statements, like Parts 39 and 59. STOP code:
 * WEB_COCREATION_WORLDBG_SCHEMA_MISMATCH (a table of this family exists with other contents, or without the step's marker).
 *
 * One row per suggestion, holding the player's text and the administrator's working state: status, star, note, the per-item mark
 * (rejected / copied / handled), and the adoption (`adopted_at`, `adopt_paid`: the +points are paid once, with the first adoption).
 * `day_key` is the UTC+8 day number the suggestion was sent on (the daily limit counts rows of one principal and one day_key).
 * The player's text and identity never change after insert (trigger); the row goes with the player (purge).
 */
const statements = [
  `CREATE TABLE web_cocreation_worldbg_items(
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
    body TEXT NOT NULL CHECK(length(body)>0),
    created_at INTEGER NOT NULL CHECK(created_at>=0),
    day_key INTEGER NOT NULL CHECK(day_key>=0),
    status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','processed','archived')),
    starred INTEGER NOT NULL DEFAULT 0 CHECK(starred IN (0,1)),
    admin_note TEXT,
    how TEXT CHECK(how IN ('rejected','copied','handled')),
    processed_by TEXT,
    processed_at INTEGER,
    adopted_at INTEGER,
    adopted_by TEXT,
    adopt_paid INTEGER NOT NULL DEFAULT 0 CHECK(adopt_paid IN (0,1)),
    paid_points INTEGER NOT NULL DEFAULT 0 CHECK(paid_points>=0),
    UNIQUE(principal_id,request_id),
    CHECK(adopted_at IS NOT NULL OR adopted_by IS NULL)) STRICT`,
  `CREATE INDEX web_cocreation_worldbg_day ON web_cocreation_worldbg_items(principal_id,day_key)`,
  `CREATE INDEX web_cocreation_worldbg_inbox ON web_cocreation_worldbg_items(status,created_at)`,
  // Request immutability: what a player sent never changes; the administrator's marks are the only mutable columns.
  `CREATE TRIGGER web_cocreation_worldbg_request BEFORE UPDATE OF id,principal_id,request_id,request_hash,body,created_at,day_key
    ON web_cocreation_worldbg_items BEGIN SELECT RAISE(ABORT,'WEB_COCREATION_WORLDBG_IMMUTABLE'); END`,
];
export const COCREATION_WORLDBG_DIGEST = createHash('sha256').update(statements.join(';\n')).digest('hex');

export const worldbgTableExists = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_cocreation_worldbg_schema'");

/** Needs the submissions table (schema 117): a runtime without it installs nothing. */
export function installCocreationWorldbg(store: BusinessStore) {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_cocreation_submissions'")) return;
  store.transaction(() => {
    if (!worldbgTableExists(store)) {
      // Narrow on purpose (the #115 lesson): the underscore after `worldbg` keeps this pattern to this step's own names.
      ensure(
        !store.get("SELECT 1 FROM sqlite_master WHERE name GLOB 'web_cocreation_worldbg_*'"),
        'WEB_COCREATION_WORLDBG_SCHEMA_MISMATCH',
      );
      for (const sql of statements) store.run(sql);
      store.run(
        'CREATE TABLE web_cocreation_worldbg_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
      );
      store.run('INSERT INTO web_cocreation_worldbg_schema VALUES (1,?)', COCREATION_WORLDBG_DIGEST);
    }
    const rows = store.all<{ version: number; sha256: string }>('SELECT * FROM web_cocreation_worldbg_schema');
    ensure(
      rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === COCREATION_WORLDBG_DIGEST,
      'WEB_COCREATION_WORLDBG_SCHEMA_MISMATCH',
    );
  });
}

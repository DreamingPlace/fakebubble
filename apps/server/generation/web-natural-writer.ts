import { defineStep, applyStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The owner's switch 「自然度新版 (实验)」: ONE row, on or off, default off. A digest-checked runtime step (no numbered migration:
 * expected-migrations stays byte-identical), installed at business-object start. The 回复写法 table is not touched: a new writer mode
 * would need a one-way rebuild of it, and this switch is not a mode of its own, it rides on 新+档案 and 新+档案+梗.
 *
 * The row holds the choice, who set it and when: no content, no player data, no world id. No row means off, so a database without the
 * table is off as well. A reply freezes the choice with its request (`naturalWriter`), so a reply in flight finishes with the path it
 * started with.
 *
 * The step's MARKER is `web_natural_writer_schema` (version 1 + the sha256 of the statement). STOP code:
 * WEB_NATURAL_WRITER_SCHEMA_MISMATCH: one of the step's own names exists without the marker, the marker holds another digest, or the
 * stored table is not the statement below. Name guard: exactly the step's own names, never a pattern.
 */
const TABLE = 'web_natural_writer_setting';
const MARKER = 'web_natural_writer_schema';
export const NATURAL_WRITER_SCHEMA = defineStep({
  marker: MARKER,
  markerDdl: `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`,
  stop: 'WEB_NATURAL_WRITER_SCHEMA_MISMATCH',
  statements: [
    `CREATE TABLE ${TABLE}(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    changed_by TEXT NOT NULL,changed_at INTEGER NOT NULL) STRICT`,
  ],
});

export function installNaturalWriterSetting(store: Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>) {
  applyStep(store, NATURAL_WRITER_SCHEMA, { storedStatements: true });
}

/** Whether new replies on 新+档案 or 新+档案+梗 freeze the natural writer: off unless the owner turned it on. A database without the table is off. */
export function readNaturalWriter(store: Pick<BusinessStore, 'get'>): boolean {
  if (!store.get(`SELECT 1 FROM sqlite_master WHERE name='${TABLE}'`)) return false;
  return store.get<{ enabled: number }>(`SELECT enabled FROM ${TABLE} WHERE id=1`)?.enabled === 1;
}

export function writeNaturalWriter(store: Pick<BusinessStore, 'run'>, now: number, adminId: string, enabled: boolean) {
  store.run(
    `INSERT INTO ${TABLE}(id,enabled,changed_by,changed_at) VALUES (1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,changed_by=excluded.changed_by,changed_at=excluded.changed_at`,
    enabled ? 1 : 0,
    adminId,
    now,
  );
}

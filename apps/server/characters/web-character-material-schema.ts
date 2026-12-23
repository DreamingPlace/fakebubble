import { ensure } from '../../../packages/domain/errors.ts';
import { defineStep, applyStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

const bindingColumns = [
  'character_id',
  'voice_version',
  'voice_revision',
  'profile_id',
  'reference_id',
  'model',
  'source',
  'approved',
  'evidence_json',
];
const previousTrigger = `CREATE TRIGGER web_provider_voice_bindings_no_update BEFORE UPDATE ON web_provider_voice_bindings
BEGIN SELECT RAISE(ABORT,'WEB_PROVIDER_VOICE_IMMUTABLE'); END`;
const normalize = (sql: string) => sql.replace(/\s+/g, '').replace(/;$/, '');
const statements = [
  `CREATE TABLE web_character_materials(id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,request_hash TEXT NOT NULL,
    character_id TEXT NOT NULL,revision INTEGER NOT NULL,profile_hash TEXT NOT NULL,voice_version TEXT NOT NULL UNIQUE,
    voice_revision INTEGER NOT NULL,profile_id TEXT NOT NULL,reference_id TEXT NOT NULL,model TEXT NOT NULL,
    evidence_json TEXT NOT NULL,member_id TEXT NOT NULL REFERENCES web_admin_members(id),
    session_id TEXT NOT NULL REFERENCES admin_sessions(id),created_at INTEGER NOT NULL,
    FOREIGN KEY(character_id,revision) REFERENCES web_character_revisions(character_id,revision)) STRICT`,
  `CREATE TABLE web_character_material_assets(material_id TEXT NOT NULL REFERENCES web_character_materials(id),
    kind TEXT NOT NULL CHECK(kind IN ('welcome','footer')),media_id TEXT NOT NULL UNIQUE,body TEXT NOT NULL,text_version TEXT,
    sha256 TEXT NOT NULL,byte_length INTEGER NOT NULL CHECK(byte_length>0 AND byte_length<=6000000),
    duration_ms INTEGER NOT NULL CHECK(duration_ms>0 AND duration_ms<=60000),audio_bytes BLOB,audio_ref_json TEXT,created_at INTEGER NOT NULL,
    PRIMARY KEY(material_id,kind),CHECK((audio_bytes IS NULL)!=(audio_ref_json IS NULL))) STRICT`,
  `CREATE TABLE web_character_material_approvals(material_id TEXT PRIMARY KEY REFERENCES web_character_materials(id),
    manifest_hash TEXT NOT NULL,member_id TEXT NOT NULL REFERENCES web_admin_members(id),
    session_id TEXT NOT NULL REFERENCES admin_sessions(id),note TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT`,
  `CREATE TABLE web_character_material_promotions(character_id TEXT NOT NULL,version INTEGER NOT NULL,
    material_id TEXT NOT NULL UNIQUE REFERENCES web_character_material_approvals(material_id),
    PRIMARY KEY(character_id,version),FOREIGN KEY(character_id,version) REFERENCES web_character_publications(character_id,version)) STRICT`,
  `CREATE TABLE web_character_voice_history(character_id TEXT NOT NULL,voice_version TEXT NOT NULL,
    voice_revision INTEGER NOT NULL,profile_id TEXT NOT NULL,reference_id TEXT NOT NULL,model TEXT NOT NULL,
    source TEXT NOT NULL,approved INTEGER NOT NULL,evidence_json TEXT,PRIMARY KEY(character_id,voice_version)) STRICT`,
  ...[
    'web_character_materials',
    'web_character_material_assets',
    'web_character_material_approvals',
    'web_character_material_promotions',
    'web_character_voice_history',
  ].flatMap((table) =>
    ['UPDATE', 'DELETE'].map(
      (action) =>
        `CREATE TRIGGER ${table}_${action.toLowerCase()} BEFORE ${action} ON ${table}
      BEGIN SELECT RAISE(ABORT,'WEB_MATERIAL_IMMUTABLE'); END`,
    ),
  ),
  `CREATE TRIGGER web_provider_voice_bindings_no_update BEFORE UPDATE ON web_provider_voice_bindings
    WHEN NOT (EXISTS(SELECT 1 FROM web_character_voice_history h WHERE ${bindingColumns.map((c) => `h.${c} IS OLD.${c}`).join(' AND ')})
      AND EXISTS(SELECT 1 FROM web_character_material_promotions p
        JOIN web_character_catalog c ON c.character_id=p.character_id AND c.version=p.version
        JOIN web_character_materials m ON m.id=p.material_id
        JOIN web_character_voice_history h ON h.character_id=m.character_id AND h.voice_version=m.voice_version
        WHERE m.character_id=OLD.character_id AND ${bindingColumns.map((c) => `h.${c} IS NEW.${c}`).join(' AND ')}))
    BEGIN SELECT RAISE(ABORT,'WEB_PROVIDER_VOICE_IMMUTABLE'); END`,
];

export const CHARACTER_MATERIAL_SCHEMA = defineStep({
  marker: 'web_character_material_schema',
  markerDdl:
    'CREATE TABLE web_character_material_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
  stop: 'WEB_MATERIAL_SCHEMA_MISMATCH',
  statements,
});

/** Additive history plus a guarded current projection; never overwrite or delete old approved clips. */
export function installWebCharacterMaterials(store: BusinessStore) {
  applyStep(store, CHARACTER_MATERIAL_SCHEMA, {
    // The provider's voice-binding guard is rebuilt in place: it exists before this step and is replaced by the one it creates.
    replaces: ['web_provider_voice_bindings_no_update'],
    create: (target) => {
      const trigger = target.get<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE name='web_provider_voice_bindings_no_update'",
      );
      ensure(trigger && normalize(trigger.sql) === normalize(previousTrigger), CHARACTER_MATERIAL_SCHEMA.stop);
      for (const sql of statements.slice(0, -1)) target.run(sql);
      target.run(
        `INSERT INTO web_character_voice_history SELECT ${bindingColumns.join(',')} FROM web_provider_voice_bindings`,
      );
      target.run('DROP TRIGGER web_provider_voice_bindings_no_update');
      target.run(statements.at(-1)!);
    },
    verified: (target) => {
      ensure(
        normalize(
          target.get<{ sql: string }>(
            "SELECT sql FROM sqlite_master WHERE name='web_provider_voice_bindings_no_update'",
          )?.sql ?? '',
        ) === normalize(statements.at(-1)!),
        CHARACTER_MATERIAL_SCHEMA.stop,
      );
    },
  });
}

/**
 * A voice binding may normally move only to a bundle that a promotion of the LIVE version names, and a material can be promoted
 * exactly once, so an old bundle can never be re-promoted. Two writes therefore go around the guard, each inside its own
 * transaction: a restore makes an old, already approved bundle current again, and a publication puts back what a restore changed
 * (below). The guard is lifted, the one row is rewritten and the guard is recreated from its stored text, byte for byte, also
 * when the write throws. DDL is transactional too: a failed transaction rolls the whole write back, guard included.
 */
export function withVoiceBindingGuardLifted<T>(store: BusinessStore, work: () => T): T {
  const guard = () =>
    store.get<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='web_provider_voice_bindings_no_update'",
    )?.sql;
  const stored = guard();
  if (!stored) return work();
  store.all('DROP TRIGGER web_provider_voice_bindings_no_update');
  try {
    return work();
  } finally {
    // SQLite can have rolled the whole transaction back already (a full disk, an I/O failure), which brought the guard back:
    // creating it again would replace that error with "already exists".
    if (!guard()) store.all(stored);
    ensure(normalize(guard() ?? '') === normalize(stored), 'WEB_MATERIAL_SCHEMA_MISMATCH');
  }
}

/**
 * Publication, before it moves the binding. A restore gives the live binding the character's current model, which can differ
 * from the one its history row records, and the guard only moves a row that history holds. This puts back that one column, and
 * only when every other column matches, so the move itself stays guarded.
 */
export function rejoinVoiceHistory(store: BusinessStore, characterId: string) {
  const recorded = store.get<{ model: string }>(
    `SELECT h.model FROM web_provider_voice_bindings v JOIN web_character_voice_history h ON ${bindingColumns
      .filter((c) => c !== 'model')
      .map((c) => `h.${c} IS v.${c}`)
      .join(' AND ')} WHERE v.character_id=? AND h.model<>v.model`,
    characterId,
  );
  if (recorded)
    withVoiceBindingGuardLifted(store, () =>
      store.run('UPDATE web_provider_voice_bindings SET model=? WHERE character_id=?', recorded.model, characterId),
    );
}

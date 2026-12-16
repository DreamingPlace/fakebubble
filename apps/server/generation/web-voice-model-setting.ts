import { createHash } from 'node:crypto';
import {
  DEFAULT_SITE_VOICE_MODEL,
  SITE_VOICE_MODELS,
  isSiteVoiceModel,
  type FishModel,
  type VoiceModelBinding,
} from '../../../packages/contracts/audio.ts';
import { VOICE_MODEL_LABELS, type VoiceModelView } from '../../../packages/contracts/voice-model.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The owner's switch 语音模型 (模型与价格): the Fish model every voice that is not pinned speaks with. ONE row, written by the
 * business object alone; no player data, no content: the choice, who set it and when. Unset (no table, no row) is the default
 * (DEFAULT_SITE_VOICE_MODEL, S3 Pro). A second table holds the per-character choice of the 角色工作台: the model a character's new voice
 * clips are made with and its next published voice carries; a character with no row follows the site. NO numbered migration: the table is installed idempotently at business-object start and
 * checked against the digest of its statement; any other state of its two names stops the start with
 * WEB_VOICE_MODEL_SCHEMA_MISMATCH. The guards name the two tables exactly, so no table of another step can match them.
 *
 * Every voice call reads the setting once, when its attempt starts (`siteVoiceModel`), and sends, reserves and prices with that one
 * model: a switch made while a reply is being spoken applies from the next voice call, never half-way through one.
 */
const models = `(${SITE_VOICE_MODELS.map((id) => `'${id}'`).join(',')})`;
const statements = [
  `CREATE TABLE web_voice_model_setting(id INTEGER PRIMARY KEY CHECK(id=1),voice_model TEXT NOT NULL CHECK(voice_model IN ${models}),
    changed_by TEXT NOT NULL,changed_at INTEGER NOT NULL) STRICT`,
  `CREATE TABLE web_voice_model_characters(character_id TEXT PRIMARY KEY,voice_model TEXT NOT NULL CHECK(voice_model IN ${models}),
    changed_by TEXT NOT NULL,changed_at INTEGER NOT NULL) STRICT`,
];
const SCHEMA_DIGEST = createHash('sha256').update(statements.join(';\n')).digest('hex');
const SCHEMA_TABLE =
  'CREATE TABLE web_voice_model_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT';

type Reader = Pick<BusinessStore, 'get'>;
const tableExists = (store: Reader, name: string) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);

export function installVoiceModelSetting(store: BusinessStore) {
  store.transaction(() => {
    if (!tableExists(store, 'web_voice_model_schema')) {
      ensure(
        !store.get(
          "SELECT 1 FROM sqlite_master WHERE name IN ('web_voice_model_setting','web_voice_model_characters','web_voice_model_schema')",
        ),
        'WEB_VOICE_MODEL_SCHEMA_MISMATCH',
      );
      for (const sql of statements) store.run(sql);
      store.run(SCHEMA_TABLE);
      store.run('INSERT INTO web_voice_model_schema VALUES (1,?)', SCHEMA_DIGEST);
    }
    const rows = store.all<{ version: number; sha256: string }>('SELECT * FROM web_voice_model_schema');
    ensure(
      rows.length === 1 &&
        rows[0]!.version === 1 &&
        rows[0]!.sha256 === SCHEMA_DIGEST &&
        tableExists(store, 'web_voice_model_setting') &&
        tableExists(store, 'web_voice_model_characters'),
      'WEB_VOICE_MODEL_SCHEMA_MISMATCH',
    );
  });
}

/** Whether the console may change the setting here (false on a database that has not run the step). */
export const voiceModelSettingExists = (store: Reader) => tableExists(store, 'web_voice_model_setting');

/**
 * The model of every voice that is not pinned: the owner's choice, else S3 Pro. Anything unreadable is the default, so the switch can
 * only make behaviour differ from the default by being set. It is the one place that answers it: the reply runner, the admin speech,
 * the clip manifest, the writer request and the workbench all read it here, and nothing reads the environment.
 */
export function siteVoiceModel(store: Reader): FishModel {
  if (!voiceModelSettingExists(store)) return DEFAULT_SITE_VOICE_MODEL;
  const row = store.get<{ voice_model: string }>('SELECT voice_model FROM web_voice_model_setting WHERE id=1');
  return isSiteVoiceModel(row?.voice_model) ? row.voice_model : DEFAULT_SITE_VOICE_MODEL;
}

/** The price row the budget reserves a voice call under at `now`, in micro-USD per UTF-8 byte; null while none is in force. */
export function speechPriceInForce(store: Pick<BusinessStore, 'get'>, model: FishModel, now: number): number | null {
  if (!tableExists(store, 'web_provider_prices')) return null;
  return (
    store.get<{ upper_micros_per_unit: number }>(
      `SELECT upper_micros_per_unit FROM web_provider_prices
      WHERE provider='fish' AND model=? AND phase='speech' AND unit='byte' AND currency='USD' AND valid_from<=? AND valid_until>?
      ORDER BY version DESC LIMIT 1`,
      model,
      now,
      now,
    )?.upper_micros_per_unit ?? null
  );
}

export function readVoiceModelView(store: Pick<BusinessStore, 'get'>, now: number): VoiceModelView {
  const available = voiceModelSettingExists(store);
  const row = available
    ? store.get<{ changed_at: number; label: string | null }>(
        `SELECT s.changed_at,${tableExists(store, 'web_admin_members') ? 'm.label' : 'NULL'} label FROM web_voice_model_setting s
        ${tableExists(store, 'web_admin_members') ? 'LEFT JOIN web_admin_members m ON m.id=s.changed_by' : ''} WHERE s.id=1`,
      )
    : undefined;
  return {
    current: siteVoiceModel(store),
    unset: !row,
    options: SITE_VOICE_MODELS.map((id) => ({
      id,
      label: VOICE_MODEL_LABELS[id as 's3-pro' | 'drama-3'],
      microsPerByte: speechPriceInForce(store, id, now),
    })),
    changedAt: row?.changed_at ?? null,
    changedBy: row ? (row.label ?? '已移除的管理员') : null,
    available,
  };
}

export function writeVoiceModel(
  store: Pick<BusinessStore, 'run'>,
  now: number,
  adminId: string,
  voiceModel: FishModel,
) {
  ensure(isSiteVoiceModel(voiceModel), 'INVALID_REQUEST');
  store.run(
    `INSERT INTO web_voice_model_setting(id,voice_model,changed_by,changed_at) VALUES (1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET voice_model=excluded.voice_model,changed_by=excluded.changed_by,changed_at=excluded.changed_at`,
    voiceModel,
    adminId,
    now,
  );
}

/** What the workbench lets an admin choose for one character: follow the site, or one of the two models. */
export type CharacterVoiceChoice = 'site' | (typeof SITE_VOICE_MODELS)[number];
export const isCharacterVoiceChoice = (value: unknown): value is CharacterVoiceChoice =>
  value === 'site' || isSiteVoiceModel(value);

/** The choice made for a character in the workbench; no row (or no table) is 'site'. */
export function characterVoiceChoice(store: Reader, characterId: string): CharacterVoiceChoice {
  if (!tableExists(store, 'web_voice_model_characters')) return 'site';
  const row = store.get<{ voice_model: string }>(
    'SELECT voice_model FROM web_voice_model_characters WHERE character_id=?',
    characterId,
  );
  return isSiteVoiceModel(row?.voice_model) ? row.voice_model : 'site';
}

/**
 * The binding a character's new voice clips are made with: 's2.1-pro' is the unpinned word (follows the site, see
 * resolveVoiceModel), an explicit model is that model whatever the site says.
 */
export function characterVoiceBinding(store: Reader, characterId: string): VoiceModelBinding {
  const choice = characterVoiceChoice(store, characterId);
  return choice === 'site' ? 's2.1-pro' : choice;
}

export function writeCharacterVoiceChoice(
  store: Pick<BusinessStore, 'run'>,
  now: number,
  adminId: string,
  characterId: string,
  choice: CharacterVoiceChoice,
) {
  ensure(isCharacterVoiceChoice(choice), 'INVALID_REQUEST');
  if (choice === 'site') store.run('DELETE FROM web_voice_model_characters WHERE character_id=?', characterId);
  else
    store.run(
      `INSERT INTO web_voice_model_characters(character_id,voice_model,changed_by,changed_at) VALUES (?,?,?,?)
      ON CONFLICT(character_id) DO UPDATE SET voice_model=excluded.voice_model,changed_by=excluded.changed_by,changed_at=excluded.changed_at`,
      characterId,
      choice,
      adminId,
      now,
    );
}

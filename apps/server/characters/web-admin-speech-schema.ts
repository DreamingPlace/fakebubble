import { ensure } from '../../../packages/domain/errors.ts';
import { defineStep, applyStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The admin speech path's two tables, installed by an idempotent, digest-checked runtime step (like the 预演
 * queue's tables). No numbered migration: `expected-migrations` stays as it was.
 *
 *  - web_speech_admin_calls: the LEDGER. One row per Fish call the admin path may have sent: ids, enums, counts, hashes, times
 *    and the bill. No text and no audio. Never deleted and its known bill never changed (money records are kept, like the
 *    preview ledger); an UNKNOWN row keeps its reservation for ever.
 *  - web_speech_admin_audio: the admin-only audio of a call that succeeded. It is the only place the audio lives, no player
 *    route reads it, and it is the part that goes with a 预演's purge and with a character's deletion.
 */
const statements = [
  `CREATE TABLE web_speech_admin_calls(id TEXT PRIMARY KEY,request_id TEXT NOT NULL,ordinal INTEGER NOT NULL CHECK(ordinal>=0),
    request_hash TEXT NOT NULL,character_id TEXT NOT NULL,revision INTEGER NOT NULL,
    purpose TEXT NOT NULL CHECK(purpose IN ('material-welcome','material-footer','preview')),target_id TEXT NOT NULL,
    text_sha256 TEXT NOT NULL,characters INTEGER NOT NULL CHECK(characters>0),model TEXT NOT NULL,
    wire_hash TEXT NOT NULL,price_id TEXT NOT NULL REFERENCES web_provider_prices(id),
    max_units INTEGER NOT NULL CHECK(max_units>0),held_micros INTEGER NOT NULL CHECK(held_micros>0),
    budget_id TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('intent','sent','unknown','known','released')),
    outcome TEXT CHECK(outcome IN ('succeeded','failed')),error_code TEXT,
    charged_micros INTEGER,receipt_json TEXT,output_sha256 TEXT,shared_settled INTEGER NOT NULL DEFAULT 0 CHECK(shared_settled IN (0,1)),
    member_id TEXT NOT NULL REFERENCES web_admin_members(id),session_id TEXT NOT NULL REFERENCES admin_sessions(id),
    created_at INTEGER NOT NULL,settled_at INTEGER,UNIQUE(request_id,ordinal),
    CHECK((state='known' AND outcome IS NOT NULL AND charged_micros>=0 AND charged_micros<=held_micros
      AND receipt_json IS NOT NULL AND settled_at IS NOT NULL) OR
      (state!='known' AND outcome IS NULL AND charged_micros IS NULL AND receipt_json IS NULL AND settled_at IS NULL)),
    CHECK(shared_settled=0 OR state='known')) STRICT`,
  `CREATE TABLE web_speech_admin_audio(call_id TEXT PRIMARY KEY REFERENCES web_speech_admin_calls(id),
    sha256 TEXT NOT NULL,byte_length INTEGER NOT NULL CHECK(byte_length>0 AND byte_length<=1900000),
    duration_ms INTEGER NOT NULL CHECK(duration_ms>0),audio BLOB NOT NULL,created_at INTEGER NOT NULL) STRICT`,
  `CREATE TRIGGER web_speech_admin_calls_identity BEFORE UPDATE OF id,request_id,ordinal,request_hash,character_id,revision,
    purpose,target_id,text_sha256,characters,model,wire_hash,price_id,max_units,held_micros,budget_id,fingerprint,member_id,
    session_id,created_at ON web_speech_admin_calls BEGIN SELECT RAISE(ABORT,'WEB_ADMIN_SPEECH_IMMUTABLE'); END`,
  `CREATE TRIGGER web_speech_admin_calls_final BEFORE UPDATE OF state,outcome,error_code,charged_micros,receipt_json,output_sha256,settled_at
    ON web_speech_admin_calls WHEN OLD.state IN ('known','released') BEGIN SELECT RAISE(ABORT,'WEB_ADMIN_SPEECH_IMMUTABLE'); END`,
  `CREATE TRIGGER web_speech_admin_calls_retain BEFORE DELETE ON web_speech_admin_calls
    BEGIN SELECT RAISE(ABORT,'WEB_ADMIN_SPEECH_IMMUTABLE'); END`,
  `CREATE TRIGGER web_speech_admin_audio_fixed BEFORE UPDATE ON web_speech_admin_audio
    BEGIN SELECT RAISE(ABORT,'WEB_ADMIN_SPEECH_IMMUTABLE'); END`,
];

export const ADMIN_SPEECH_SCHEMA = defineStep({
  marker: 'web_speech_admin_schema',
  markerDdl:
    'CREATE TABLE web_speech_admin_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
  stop: 'WEB_ADMIN_SPEECH_SCHEMA_MISMATCH',
  statements,
});

export function installWebAdminSpeech(store: BusinessStore) {
  applyStep(store, ADMIN_SPEECH_SCHEMA, { present: true });
}

/** Whether the tables exist (a database that never enabled the admin speech path has none). */
export function webAdminSpeechInstalled(store: BusinessStore) {
  return !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_speech_admin_schema'");
}

/**
 * Retention. The audio of a 预演 goes with that 预演's purge, and all of a character's audio with the character's deletion
 * (in the deletion's own transaction). The ledger rows (no text, no audio) stay as financial receipts, like the
 * preview ledger. Returns how many audio rows were removed.
 */
export function purgeAdminSpeechAudio(store: BusinessStore, scope: { characterId: string; previewIds?: string[] }) {
  if (!webAdminSpeechInstalled(store)) return 0;
  let removed = 0;
  if (scope.previewIds === undefined)
    removed = Number(
      store.run(
        `DELETE FROM web_speech_admin_audio WHERE call_id IN (SELECT id FROM web_speech_admin_calls WHERE character_id=?)`,
        scope.characterId,
      ).changes,
    );
  else
    for (const previewId of scope.previewIds)
      removed += Number(
        store.run(
          `DELETE FROM web_speech_admin_audio WHERE call_id IN
        (SELECT id FROM web_speech_admin_calls WHERE character_id=? AND purpose='preview' AND target_id=?)`,
          scope.characterId,
          previewId,
        ).changes,
      );
  return removed;
}

/**
 * The target of one voiced 多轮预演 reply: the unit (run, seq) that wrote it. The ledger's purpose is 'preview' for it as well (the
 * ledger's purposes are fixed), so a reply is told apart from a 单次预演 by this prefix, which no preview id (a uuid) has.
 */
export const rehearsalReplyPrefix = (runId: string) => `rehearsal:${runId}:`;
export const rehearsalReplyTarget = (runId: string, seq: number) => `${rehearsalReplyPrefix(runId)}${seq}`;
/** The audio of a 多轮预演 run's voiced replies goes with the run's transcripts (the ledger keeps the bills). */
export function purgeRehearsalReplyAudio(store: BusinessStore, runId: string) {
  if (!webAdminSpeechInstalled(store)) return 0;
  const prefix = rehearsalReplyPrefix(runId);
  return Number(
    store.run(
      `DELETE FROM web_speech_admin_audio WHERE call_id IN
      (SELECT id FROM web_speech_admin_calls WHERE purpose='preview' AND substr(target_id,1,?)=?)`,
      prefix.length,
      prefix,
    ).changes,
  );
}

/** Was this audio produced by a succeeded admin speech call of this character and purpose? (A take's origin.) */
export function adminSpeechGenerated(
  store: BusinessStore,
  characterId: string,
  purpose: 'material-welcome' | 'material-footer',
  sha256: string,
) {
  return (
    webAdminSpeechInstalled(store) &&
    !!store.get(
      "SELECT 1 FROM web_speech_admin_calls WHERE character_id=? AND purpose=? AND outcome='succeeded' AND output_sha256=? LIMIT 1",
      characterId,
      purpose,
      sha256,
    )
  );
}
/** The calls made for a character's takes that ended UNKNOWN, released or refused (newest first). No text, no audio. */
export function adminSpeechTakeIssues(store: BusinessStore, characterId: string) {
  if (!webAdminSpeechInstalled(store)) return [];
  return store.all<{
    target_id: string;
    state: string;
    error_code: string | null;
    receipt_json: string | null;
    created_at: number;
  }>(
    `SELECT target_id,state,error_code,receipt_json,created_at FROM web_speech_admin_calls
    WHERE character_id=? AND purpose IN ('material-welcome','material-footer') AND target_id GLOB 'take:*'
    AND (state IN ('unknown','released') OR (state='known' AND outcome='failed')) ORDER BY created_at DESC,rowid DESC`,
    characterId,
  );
}

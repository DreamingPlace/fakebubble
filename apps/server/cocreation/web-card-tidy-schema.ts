import { defineStep, applyStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The ledger of AI 整理入卡. NO numbered migration (expected-migrations is untouched): installed idempotently at business-object start
 * and checked against the digest of its statements. STOP code: WEB_CARD_TIDY_SCHEMA_MISMATCH (the table exists with other contents, or
 * without the step's marker).
 *
 * web_card_tidy_calls: one row per call (reserve, intent, sent, unknown, known), as for 整理. `sources_json` lists the submissions the
 * notes came from: when one of them is purged, `result_json` (text made from it) is set NULL and the money row stays.
 */
const statements = [
  `CREATE TABLE web_card_tidy_calls(
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL CHECK(length(request_hash)=64),
    character_id TEXT NOT NULL,
    sources_json TEXT NOT NULL CHECK(json_type(sources_json)='array'),
    model TEXT NOT NULL,
    price_id TEXT NOT NULL REFERENCES web_provider_prices(id),
    max_units INTEGER NOT NULL CHECK(max_units>0),
    held_micros INTEGER NOT NULL CHECK(held_micros>0),
    budget_id TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('intent','sent','unknown','known','released')),
    outcome TEXT CHECK(outcome IN ('succeeded','failed')),
    error_code TEXT,
    result_json TEXT,
    charged_micros INTEGER,
    receipt_json TEXT,
    shared_settled INTEGER NOT NULL DEFAULT 0 CHECK(shared_settled IN (0,1)),
    member_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    settled_at INTEGER,
    CHECK((state='known' AND outcome IS NOT NULL AND charged_micros>=0 AND charged_micros<=held_micros AND receipt_json IS NOT NULL AND settled_at IS NOT NULL)
      OR (state!='known' AND outcome IS NULL AND charged_micros IS NULL AND receipt_json IS NULL AND settled_at IS NULL)),
    CHECK(shared_settled=0 OR state='known')) STRICT`,
  `CREATE TRIGGER web_card_tidy_calls_identity BEFORE UPDATE OF id,request_id,request_hash,character_id,sources_json,model,price_id,
    max_units,held_micros,budget_id,fingerprint,member_id,session_id,created_at ON web_card_tidy_calls
    BEGIN SELECT RAISE(ABORT,'WEB_CARD_TIDY_IMMUTABLE'); END`,
  `CREATE TRIGGER web_card_tidy_calls_known BEFORE UPDATE OF state,outcome,charged_micros,receipt_json,settled_at ON web_card_tidy_calls
    WHEN OLD.state='known' BEGIN SELECT RAISE(ABORT,'WEB_CARD_TIDY_IMMUTABLE'); END`,
  `CREATE TRIGGER web_card_tidy_calls_retain BEFORE DELETE ON web_card_tidy_calls
    BEGIN SELECT RAISE(ABORT,'WEB_CARD_TIDY_IMMUTABLE'); END`,
];
export const CARD_TIDY_SCHEMA = defineStep({
  marker: 'web_card_tidy_schema',
  markerDdl:
    'CREATE TABLE web_card_tidy_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
  stop: 'WEB_CARD_TIDY_SCHEMA_MISMATCH',
  statements,
});

/** Needs the submissions table (schema 117) and the provider prices table; a runtime without either installs nothing. */
export function installCardTidy(store: BusinessStore) {
  if (!store.has('web_cocreation_submissions', 'table') || !store.has('web_provider_prices', 'table')) return;
  applyStep(store, CARD_TIDY_SCHEMA);
}

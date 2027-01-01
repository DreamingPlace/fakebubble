import { applyStep, defineStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * 整理台: what AI 整理入卡 proposed for a character, kept until an administrator has written it into the draft or dropped it. NO numbered
 * migration (expected-migrations is untouched): installed idempotently at business-object start and checked against the digest of its
 * statements. STOP code: WEB_CARD_DESK_SCHEMA_MISMATCH (one of its tables exists with other contents, or without the step's marker).
 *
 * - web_card_desks: at most one row per character. Closing one deletes its rows, so an existing row is an open one.
 * - web_card_desk_notes: the notes it was made from, numbered from 1. `adopted_at` is the adoption mark this desk set, as it stands on the
 *   answer; NULL when the desk marked nothing (the note is not used, or was adopted somewhere else).
 * - web_card_desk_items: one row per proposal, and per detail the model left out. `proposal_json` is text made from players' notes and
 *   `edit_json` what an administrator typed in its place; both go when a submission named in `notes_json` is purged.
 */
const statements = [
  `CREATE TABLE web_card_desks(
    id TEXT PRIMARY KEY,
    character_id TEXT NOT NULL UNIQUE,
    revision INTEGER NOT NULL CHECK(revision>0),
    opened_at INTEGER NOT NULL) STRICT`,
  `CREATE TABLE web_card_desk_notes(
    desk_id TEXT NOT NULL REFERENCES web_card_desks(id),
    n INTEGER NOT NULL CHECK(n>0),
    submission_id TEXT NOT NULL REFERENCES web_cocreation_submissions(id),
    ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 11),
    adopted_at INTEGER,
    PRIMARY KEY(desk_id,n),
    UNIQUE(desk_id,submission_id,ordinal)) STRICT`,
  `CREATE TABLE web_card_desk_items(
    desk_id TEXT NOT NULL REFERENCES web_card_desks(id),
    n INTEGER NOT NULL CHECK(n>0),
    kind TEXT NOT NULL CHECK(kind IN ('append','replace','left_out')),
    notes_json TEXT NOT NULL CHECK(json_type(notes_json)='array'),
    proposal_json TEXT NOT NULL CHECK(json_type(proposal_json)='object'),
    edit_json TEXT CHECK(edit_json IS NULL OR json_type(edit_json)='object'),
    checked INTEGER NOT NULL DEFAULT 0 CHECK(checked IN (0,1)),
    taken_back INTEGER NOT NULL DEFAULT 0 CHECK(taken_back IN (0,1)),
    PRIMARY KEY(desk_id,n),
    CHECK(kind<>'left_out' OR (edit_json IS NULL AND checked=0 AND taken_back=0))) STRICT`,
  // What the model proposed never changes; an administrator's text stands beside it.
  `CREATE TRIGGER web_card_desk_items_proposal BEFORE UPDATE OF desk_id,n,kind,notes_json,proposal_json ON web_card_desk_items
    BEGIN SELECT RAISE(ABORT,'WEB_CARD_DESK_IMMUTABLE'); END`,
];
export const CARD_DESK_SCHEMA = defineStep({
  marker: 'web_card_desk_schema',
  markerDdl:
    'CREATE TABLE web_card_desk_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
  stop: 'WEB_CARD_DESK_SCHEMA_MISMATCH',
  statements,
});

/** Needs the submissions table (schema 117); a runtime without it installs nothing. */
export function installCardDesk(store: BusinessStore) {
  if (!store.has('web_cocreation_submissions', 'table')) return;
  applyStep(store, CARD_DESK_SCHEMA);
}

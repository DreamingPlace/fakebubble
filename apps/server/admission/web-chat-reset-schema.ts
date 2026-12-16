import { defineStep, applyStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * 重新开始: one row per reset of one private conversation, a digest-checked RUNTIME CHAT_RESET_SCHEMA (no numbered migration: expected-migrations
 * stays byte-identical). Installed at business-object start; an older Worker ignores the table, so a rollback stays safe.
 *
 *   web_chat_resets   world + conversation + character, the reset's time, which story beat was told (an index into the beats
 *                     list), the request id that made it (a repeat of the request answers the same reset), and the opening
 *                     line's operation. `seq` is the sequence of the opening line's input message: the chat shows the beat
 *                     right before it, and the writer reads only the messages from it on. It holds no text.
 *
 * The step's MARKER is `web_chat_reset_schema` (version 1 + the sha256 of the statements). STOP code:
 * WEB_CHAT_RESET_SCHEMA_MISMATCH - one of the step's own names exists without the marker, the marker holds another digest, or a
 * stored statement is not the one below. Name guard: exactly the step's own names, never a pattern.
 */
const RESETS = 'web_chat_resets';
const MARKER = 'web_chat_reset_schema';
const statements = [
  `CREATE TABLE ${RESETS}(world_id TEXT NOT NULL,conversation_id TEXT NOT NULL,seq INTEGER NOT NULL CHECK(seq>0),
    character_id TEXT NOT NULL,request_id TEXT NOT NULL,at INTEGER NOT NULL CHECK(at>=0),
    beat INTEGER NOT NULL CHECK(beat BETWEEN 0 AND 2),operation_id TEXT,
    PRIMARY KEY(world_id,conversation_id,seq),UNIQUE(world_id,request_id),
    FOREIGN KEY(world_id,conversation_id) REFERENCES conversations(world_id,id)) STRICT`,
  `CREATE INDEX web_chat_resets_time ON ${RESETS}(character_id,at)`,
];
const MARKER_DDL = `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`;
export const CHAT_RESET_SCHEMA = defineStep({
  marker: MARKER,
  markerDdl: MARKER_DDL,
  stop: 'WEB_CHAT_RESET_SCHEMA_MISMATCH',
  statements,
});

type Store = Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>;
export const chatResetInstalled = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${MARKER}'`);

/** Installs the step when it has not run (on a database that has conversations) and checks it either way. Idempotent. */
export function installChatReset(store: Store) {
  if (!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversations'")) return;
  applyStep(store, CHAT_RESET_SCHEMA, { storedStatements: true });
}

/** The latest reset of a conversation: where its window starts and what it told. Undefined for a chat never reset (or a database without the step). */
export function latestChatReset(store: Pick<BusinessStore, 'get'>, worldId: string, conversationId: string) {
  if (!chatResetInstalled(store)) return undefined;
  return store.get<{ seq: number; at: number; beat: number }>(
    `SELECT seq,at,beat FROM ${RESETS} WHERE world_id=? AND conversation_id=? ORDER BY seq DESC LIMIT 1`,
    worldId,
    conversationId,
  );
}

/** The resets of one conversation in one page of the chat (their `seq` is the place of the beat), oldest first. */
export function chatResetsBetween(
  store: Pick<BusinessStore, 'get' | 'all'>,
  worldId: string,
  conversationId: string,
  before: number,
) {
  if (!chatResetInstalled(store)) return [];
  return store.all<{ seq: number; at: number; beat: number }>(
    `SELECT seq,at,beat FROM ${RESETS} WHERE world_id=? AND conversation_id=? AND seq<? ORDER BY seq DESC LIMIT 51`,
    worldId,
    conversationId,
    before,
  );
}

/** Everything of one conversation / one character / one world goes with it (conversation deletion, character deletion, the player's purge). */
export function purgeChatResetsConversation(
  store: Pick<BusinessStore, 'get' | 'run'>,
  worldId: string,
  conversationId: string,
) {
  if (!chatResetInstalled(store)) return;
  store.run(`DELETE FROM ${RESETS} WHERE world_id=? AND conversation_id=?`, worldId, conversationId);
}
export function purgeChatResetsCharacter(store: Pick<BusinessStore, 'get' | 'run'>, characterId: string) {
  if (!chatResetInstalled(store)) return;
  store.run(`DELETE FROM ${RESETS} WHERE character_id=?`, characterId);
}
export function purgeChatResetsWorld(store: Pick<BusinessStore, 'get' | 'run'>, worldId: string) {
  if (!chatResetInstalled(store)) return;
  store.run(`DELETE FROM ${RESETS} WHERE world_id=?`, worldId);
}
export function chatResetsResidue(store: Pick<BusinessStore, 'get'>, worldId: string) {
  if (!chatResetInstalled(store)) return 0;
  return store.get<{ n: number }>(`SELECT count(*) n FROM ${RESETS} WHERE world_id=?`, worldId)!.n;
}

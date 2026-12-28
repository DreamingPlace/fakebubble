import { runningStatusSql } from '../admission/web-operation-status.ts';
import { applyStep, defineStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * Who answers each group turn, in order: a digest-checked runtime step (no numbered migration), installed at every business-object
 * start whatever GROUP_CHAT says, like the groups. It holds ids, a seed, fixed codes and times: no text.
 *
 *   web_group_turns          one per turn, its id the operation of the first speaker: the seed the list was drawn with, whether the
 *                            turn is still running, why it ended, and whether the player spoke again while it ran
 *   web_group_turn_speakers  the list, saved once with the first speaker's operation: a later speaker gets its operation when it is
 *                            admitted. `quiet`: its reply was being written when the player spoke again, so it arrives without
 *                            autoplay. The trigger keeps the list as it was saved and an operation where it was put.
 *
 * MARKER `web_group_turns_schema`, STOP code WEB_GROUP_TURNS_SCHEMA_MISMATCH: one of the step's own names exists without the marker,
 * the marker holds another digest, or a stored statement is not the one below. Exactly the step's own names.
 */
const TURNS = 'web_group_turns';
const SPEAKERS = 'web_group_turn_speakers';
const MARKER = 'web_group_turns_schema';
export const GROUP_TURNS_SCHEMA = defineStep({
  marker: MARKER,
  markerDdl: `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`,
  stop: 'WEB_GROUP_TURNS_SCHEMA_MISMATCH',
  statements: [
    `CREATE TABLE ${TURNS}(id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,world_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,seed TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('active','ended')),
    end_code TEXT CHECK(end_code IN ('done','safety','failed','superseded','members','refused','removed')),
    superseded INTEGER NOT NULL DEFAULT 0 CHECK(superseded IN (0,1)),created_at INTEGER NOT NULL CHECK(created_at>=0),
    CHECK((state='ended')=(end_code IS NOT NULL))) STRICT`,
    `CREATE INDEX web_group_turns_active ON ${TURNS}(principal_id) WHERE state='active'`,
    `CREATE INDEX web_group_turns_world ON ${TURNS}(world_id,conversation_id)`,
    `CREATE TABLE ${SPEAKERS}(turn_id TEXT NOT NULL REFERENCES ${TURNS}(id),world_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 7),character_id TEXT NOT NULL,
    operation_id TEXT UNIQUE,quiet INTEGER NOT NULL DEFAULT 0 CHECK(quiet IN (0,1)),
    PRIMARY KEY(turn_id,position),UNIQUE(turn_id,character_id)) STRICT`,
    `CREATE INDEX web_group_turn_speakers_world ON ${SPEAKERS}(world_id,conversation_id)`,
    `CREATE TRIGGER web_group_turn_speakers_fixed BEFORE UPDATE ON ${SPEAKERS}
    WHEN NEW.turn_id IS NOT OLD.turn_id OR NEW.position IS NOT OLD.position OR NEW.character_id IS NOT OLD.character_id
      OR (OLD.operation_id IS NOT NULL AND NEW.operation_id IS NOT OLD.operation_id)
    BEGIN SELECT RAISE(ABORT,'WEB_GROUP_TURN_IMMUTABLE'); END`,
  ],
});

export function installWebGroupTurns(store: Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction' | 'has'>) {
  applyStep(store, GROUP_TURNS_SCHEMA, { storedStatements: true });
}

export const webGroupTurnsInstalled = (store: Pick<BusinessStore, 'has'>) => store.has(MARKER, 'table');

/**
 * True while a group turn of this player has a speaker to come or a reply running: the player's other replies wait for it. A turn
 * whose last reply is final holds nothing back, even before the next pass ends it.
 */
export const groupTurnRunning = (store: Pick<BusinessStore, 'get' | 'has'>, principalId: string) =>
  webGroupTurnsInstalled(store) &&
  !!store.get(
    `SELECT 1 FROM ${TURNS} t JOIN ${SPEAKERS} s ON s.turn_id=t.id LEFT JOIN web_operations o ON o.id=s.operation_id
    WHERE t.principal_id=? AND t.state='active' AND (s.operation_id IS NULL OR ${runningStatusSql('o.')}) LIMIT 1`,
    principalId,
  );

/**
 * For the operation of a later speaker, the turn it follows (the first speaker's operation); undefined for any other. A later
 * speaker's input is the line of the speaker before it, not the player's.
 */
export const followedTurn = (store: Pick<BusinessStore, 'get' | 'has'>, operationId: string) =>
  webGroupTurnsInstalled(store)
    ? store.get<{ turn_id: string }>(`SELECT turn_id FROM ${SPEAKERS} WHERE operation_id=? AND position>0`, operationId)
        ?.turn_id
    : undefined;

/** The replies of a group that arrive without autoplay, by operation. */
export const quietOperations = (
  store: Pick<BusinessStore, 'get' | 'all' | 'has'>,
  worldId: string,
  conversationId: string,
) =>
  new Set(
    webGroupTurnsInstalled(store)
      ? store
          .all<{ operation_id: string }>(
            `SELECT operation_id FROM ${SPEAKERS} WHERE world_id=? AND conversation_id=? AND quiet=1`,
            worldId,
            conversationId,
          )
          .map((row) => row.operation_id)
      : [],
  );

/** Whether the turn may still get a reply. */
export const groupTurnActive = (store: Pick<BusinessStore, 'get' | 'has'>, turnId: string) =>
  webGroupTurnsInstalled(store) && !!store.get(`SELECT 1 FROM ${TURNS} WHERE id=? AND state='active'`, turnId);

/** Whether this reply is a speaker of a group turn the player has since talked over. */
export const talkedOver = (store: Pick<BusinessStore, 'get' | 'has'>, operationId: string) =>
  webGroupTurnsInstalled(store) &&
  !!store.get(
    `SELECT 1 FROM ${SPEAKERS} s JOIN ${TURNS} t ON t.id=s.turn_id WHERE s.operation_id=? AND t.superseded=1`,
    operationId,
  );

/** Retention: each helper runs INSIDE the caller's transaction. The speakers reference their turn, so they go first. */
function purge(store: Pick<BusinessStore, 'get' | 'run' | 'has'>, where: string, ...args: string[]) {
  if (!webGroupTurnsInstalled(store)) return;
  store.run(`DELETE FROM ${SPEAKERS} WHERE ${where}`, ...args);
  store.run(`DELETE FROM ${TURNS} WHERE ${where}`, ...args);
}
export const purgeGroupTurnsWorld = (store: Pick<BusinessStore, 'get' | 'run' | 'has'>, worldId: string) =>
  purge(store, 'world_id=?', worldId);
export const purgeGroupTurnsConversation = (
  store: Pick<BusinessStore, 'get' | 'run' | 'has'>,
  worldId: string,
  conversationId: string,
) => purge(store, 'world_id=? AND conversation_id=?', worldId, conversationId);
/** Ends the turns still running in a conversation whose content is about to be removed. Runs inside the caller's transaction. */
export function endGroupTurns(
  store: Pick<BusinessStore, 'get' | 'run' | 'has'>,
  worldId: string,
  conversationId: string,
) {
  if (!webGroupTurnsInstalled(store)) return;
  store.run(
    `UPDATE ${TURNS} SET state='ended',end_code='removed' WHERE world_id=? AND conversation_id=? AND state='active'`,
    worldId,
    conversationId,
  );
}
/**
 * A character is deleted: its places in the group's lists go, and a turn still running there ends (it was between two speakers: a
 * conversation with a reply in flight is not touched).
 */
export function purgeGroupTurnsSpeaker(
  store: Pick<BusinessStore, 'get' | 'run' | 'has'>,
  worldId: string,
  conversationId: string,
  characterId: string,
) {
  if (!webGroupTurnsInstalled(store)) return;
  endGroupTurns(store, worldId, conversationId);
  store.run(
    `DELETE FROM ${SPEAKERS} WHERE world_id=? AND conversation_id=? AND character_id=?`,
    worldId,
    conversationId,
    characterId,
  );
}

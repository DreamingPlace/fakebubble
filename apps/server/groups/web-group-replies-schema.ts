import { applyStep, defineStep } from '../platform/runtime-step-schema.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * Which replies make up each group turn, and what the turn was charged at: a digest-checked runtime step (no numbered migration),
 * installed at every business-object start whatever GROUP_CHAT says, like the groups. One row per admitted reply of a turn.
 *
 *   web_group_replies  operation_id: the reply. turn_id: the turn's first reply, the one that is charged (its own for that one).
 *                      multiplier_tenths: the owner's price multiplier when the turn was admitted.
 *
 * It is a ledger row like web_operation_models: ids and a number, kept when a group or a character is deleted, so the turn still
 * counts as 2 replies of the daily cap and a refund is worked out at the price the turn was charged at.
 *
 * MARKER `web_group_replies_schema`, STOP code WEB_GROUP_REPLIES_SCHEMA_MISMATCH: one of the step's own names exists without the
 * marker, the marker holds another digest, or a stored statement is not the one below. Exactly the step's own names.
 */
const TABLE = 'web_group_replies';
const MARKER = 'web_group_replies_schema';
export const GROUP_REPLIES_SCHEMA = defineStep({
  marker: MARKER,
  markerDdl: `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`,
  stop: 'WEB_GROUP_REPLIES_SCHEMA_MISMATCH',
  statements: [
    `CREATE TABLE ${TABLE}(operation_id TEXT PRIMARY KEY,turn_id TEXT NOT NULL,
    multiplier_tenths INTEGER NOT NULL CHECK(multiplier_tenths BETWEEN 1 AND 100)) STRICT`,
    `CREATE INDEX web_group_replies_turn ON ${TABLE}(turn_id)`,
    `CREATE TRIGGER web_group_replies_fixed BEFORE UPDATE ON ${TABLE}
    BEGIN SELECT RAISE(ABORT,'WEB_GROUP_REPLY_IMMUTABLE'); END`,
  ],
});

export function installWebGroupReplies(store: Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>) {
  applyStep(store, GROUP_REPLIES_SCHEMA, { storedStatements: true });
}

const installed = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='${MARKER}'`);

export interface GroupReply {
  turnId: string;
  tenths: number;
}

/** The turn a reply belongs to, or undefined for a private reply. */
export const groupReply = (store: Pick<BusinessStore, 'get'>, operationId: string): GroupReply | undefined =>
  installed(store)
    ? store.get<GroupReply>(
        `SELECT turn_id turnId,multiplier_tenths tenths FROM ${TABLE} WHERE operation_id=?`,
        operationId,
      )
    : undefined;

/** In the admission transaction of the reply. */
export function recordGroupReply(store: Pick<BusinessStore, 'run'>, operationId: string, reply: GroupReply) {
  store.run(
    `INSERT INTO ${TABLE}(operation_id,turn_id,multiplier_tenths) VALUES (?,?,?)`,
    operationId,
    reply.turnId,
    reply.tenths,
  );
}

/** A group turn's price: the private price of the same turn times the multiplier, in whole points, rounded up. */
export const groupPoints = (points: number, tenths: number) => Math.ceil((points * tenths) / 10);

/** The model that drafted each published reply of the turn (null when none was recorded). */
export const turnModels = (store: Pick<BusinessStore, 'all'>, turnId: string) =>
  store.all<{ draft_provider: string | null }>(
    `SELECT m.draft_provider FROM ${TABLE} g JOIN web_operations o ON o.id=g.operation_id
    JOIN web_operation_models m ON m.operation_id=g.operation_id WHERE g.turn_id=? AND o.status='published'`,
    turnId,
  );

/** The first replies of the group turns held in a conversation: the ones a turn is charged on. */
export const groupTurnIds = (store: Pick<BusinessStore, 'get' | 'all'>, worldId: string, conversationId: string) =>
  installed(store)
    ? store
        .all<{ operation_id: string }>(
          `SELECT g.operation_id FROM ${TABLE} g JOIN web_operations o ON o.id=g.operation_id
          WHERE o.world_id=? AND o.conversation_id=? AND g.operation_id=g.turn_id`,
          worldId,
          conversationId,
        )
        .map((row) => row.operation_id)
    : [];

/** Whether any reply of the turn carries voice. */
export const groupTurnVoiced = (store: Pick<BusinessStore, 'get'>, turnId: string) =>
  !!store.get(
    `SELECT 1 FROM ${TABLE} g JOIN web_publication_items i ON i.operation_id=g.operation_id
    WHERE g.turn_id=? AND i.origin='narrative' AND i.media_id IS NOT NULL LIMIT 1`,
    turnId,
  );

/**
 * SQL for how many replies a row of `web_operations` counts as toward the daily cap: a group turn is 2 however many characters
 * speak in it, counted on its first reply.
 */
export const dailyRepliesSql = (store: Pick<BusinessStore, 'get'>) =>
  installed(store)
    ? `coalesce((SELECT CASE WHEN g.operation_id=g.turn_id THEN 2 ELSE 0 END FROM ${TABLE} g WHERE g.operation_id=web_operations.id),1)`
    : '1';

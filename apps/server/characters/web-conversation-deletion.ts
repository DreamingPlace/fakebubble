import { purgeBroadcastConversation } from '../broadcast/web-broadcast-schema.ts';
import { purgeShareConversation } from '../share/web-share-schema.ts';
import { purgeByokOperations } from '../byok/web-byok.ts';
import { purgeTurnsConversation } from '../turns/web-turn-schema.ts';
import { purgeChatResetsConversation } from '../admission/web-chat-reset-schema.ts';
import { purgeGroupTurnsConversation, purgeGroupTurnsSpeaker } from '../groups/web-group-turns-schema.ts';
import { purgeFeedbackConversation } from '../turns/web-feedback-schema.ts';
import { settleGroupTurns } from '../admission/web-points.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { emptySession } from '../../../packages/domain/schedule.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { LATE_TABLES, embeddingTableExists, releaseUnsentEmbedHolds } from '../budget/web-embed-purge.ts';
import { webReceiptDigest } from '../admission/web-retention.ts';
import { checkAudioReference, speechObjectScope } from '../audio/web-provider-media.ts';
import type { MediaObjectReference } from '../cloudflare/media-objects.ts';
import { webWelcomeLinesInstalled } from './web-welcome-schema.ts';
import {
  EVERY_CHARACTER,
  auditCharacterDeletionScope,
  conversationContent,
  operationContent,
  operationScope,
  scopeArgs,
  worldCharacterContent,
  type DeletionScope,
} from './web-character-deletion-audit.ts';
import { guardedTables, guardedTriggerSql } from './web-character-deletion-schema.ts';
import { defineStep, applyStep, runStatements } from '../platform/runtime-step-schema.ts';

/**
 * The owner can delete ONE live private conversation (what 测试对话 lists) for good, and a player a group of their own. No numbered migration: a digest-checked
 * runtime step, installed after installWebCharacterDeletion. STOP code: WEB_CONVERSATION_DELETION_SCHEMA_MISMATCH.
 *
 * It reuses the character deletion's content lists and its scope audit (so a table this code does not know fails closed with the
 * same CHARACTER_DELETION_UNHANDLED_CONTENT) and the same R2 erase. What differs: the deletion is of one conversation only
 * (nothing of the character as a whole is touched), a conversation with an unfinished operation is refused
 * (CONVERSATION_DELETE_BUSY, nothing is cancelled, resent or released here), and the guarded content tables are opened for exactly
 * this conversation's operations by a gate row that exists only inside the transaction. Money, quota and ledger rows stay; an
 * UNKNOWN provider call stays UNKNOWN and its hold is kept.
 *
 *   web_conversation_purge_gate  (world_id, conversation_id): present only inside the deleting transaction.
 *   web_conversation_deletions   the audio-erase record: one row per conversation, audio_cleared_at NULL until every R2 object of
 *                                that conversation's operations has been erased (retried by the alarm sweep).
 */
const statements = [
  `CREATE TABLE web_conversation_purge_gate(world_id TEXT NOT NULL,conversation_id TEXT NOT NULL,
    PRIMARY KEY(world_id,conversation_id)) STRICT`,
  `CREATE TABLE web_conversation_deletions(world_id TEXT NOT NULL,conversation_id TEXT NOT NULL,principal_id TEXT NOT NULL,
    character_id TEXT NOT NULL,deleted_at INTEGER NOT NULL,audio_cleared_at INTEGER,
    PRIMARY KEY(world_id,conversation_id)) STRICT`,
];
const normalize = (sql: string) => sql.replace(/\s+/g, '').replace(/;$/, '');

export const CONVERSATION_DELETION_SCHEMA = defineStep({
  marker: 'web_conversation_deletion_schema',
  markerDdl:
    'CREATE TABLE web_conversation_deletion_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
  stop: 'WEB_CONVERSATION_DELETION_SCHEMA_MISMATCH',
  statements,
});

export function installWebConversationDeletion(store: WebRuntimeStore) {
  applyStep(store, CONVERSATION_DELETION_SCHEMA, {
    create: (target) => {
      // The character deletion's own step must have run: the guarded triggers are in its form.
      ensure(
        target.get("SELECT 1 FROM sqlite_master WHERE name='web_character_deletion_schema'"),
        CONVERSATION_DELETION_SCHEMA.stop,
      );
      runStatements(target, CONVERSATION_DELETION_SCHEMA);
    },
    verified: (target) => {
      for (const entry of guardedTables) {
        const current = target.get<{ sql: string }>(
          "SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",
          entry[1],
        )?.sql;
        ensure(current, CONVERSATION_DELETION_SCHEMA.stop);
        const widened = guardedTriggerSql(store, entry, true);
        if (normalize(current) === normalize(widened)) continue;
        // Only the exact form the character deletion step installs may be widened; anything else is not ours to rewrite.
        ensure(
          normalize(current) === normalize(guardedTriggerSql(store, entry, false)),
          CONVERSATION_DELETION_SCHEMA.stop,
        );
        target.run(`DROP TRIGGER ${entry[1]}`);
        target.run(widened);
      }
    },
  });
}

export type ConversationRef = { principalId: string; worldId: string; conversationId: string; characterId: string };
const asScope = (c: ConversationRef): DeletionScope => ({
  deletion_id: '',
  principal_id: c.principalId,
  world_id: c.worldId,
  conversation_id: c.conversationId,
  character_id: c.characterId,
  db_cleared_at: null,
  audio_cleared_at: null,
});

/** True while the conversation has an operation that is not finished, or an attempt that has not settled. */
export function conversationBusy(store: WebRuntimeStore, c: ConversationRef) {
  const s = asScope(c);
  return (
    !!store.get(
      `SELECT 1 FROM web_operations WHERE id IN (${operationScope})
      AND (status NOT IN ('published','failed','cancelled') OR quota_state='reserved') LIMIT 1`,
      ...scopeArgs(s),
    ) ||
    !!store.get(
      `SELECT 1 FROM web_provider_attempts WHERE operation_id IN (${operationScope})
      AND state IN ('not_sent','sent') LIMIT 1`,
      ...scopeArgs(s),
    )
  );
}

/** Every stored voice reference of the scope must have its erase record: an object nobody could erase later stops the deletion. */
export function requireAudioIntents(store: WebRuntimeStore, s: DeletionScope) {
  if (!store.providerAudio) return;
  for (const table of ['web_provider_outputs', 'web_provider_media_assets'])
    ensure(
      !store.get(
        `SELECT 1 FROM ${table} m
        WHERE m.operation_id IN (${operationScope}) AND m.audio_ref_json IS NOT NULL AND NOT EXISTS(SELECT 1 FROM cf_web_audio_objects x
          WHERE x.operation_id=m.operation_id AND x.ordinal=m.ordinal AND x.reference_json=m.audio_ref_json AND x.principal_id=? AND x.world_id=?) LIMIT 1`,
        ...scopeArgs(s),
        s.principal_id,
        s.world_id,
      ),
      'CHARACTER_DELETION_AUDIO_INTENT_REQUIRED',
    );
}

/** What the scope's operations hold: their output, the message they answered and the provider's receipts (a digest of each is kept). The
 * operation and attempt rows themselves are the ledger and stay. */
export function clearOperations(
  store: WebRuntimeStore,
  s: DeletionScope,
  receipt: 'deleted-character' | 'deleted-conversation',
) {
  for (const table of operationContent)
    store.run(`DELETE FROM ${table} WHERE operation_id IN (${operationScope})`, ...scopeArgs(s));
  for (const o of store.all<{ id: string; payload_hash: string }>(
    `SELECT id,payload_hash FROM web_operations WHERE id IN (${operationScope})`,
    ...scopeArgs(s),
  ))
    store.run(
      'UPDATE web_operations SET input_message_id=NULL,payload_hash=? WHERE id=?',
      webReceiptDigest(store, 'receipt', `${receipt}\0${o.payload_hash}`),
      o.id,
    );
  for (const a of store.all<{
    operation_id: string;
    stage: string;
    phase: string;
    ordinal: number;
    receipt_json: string | null;
    usage_json: string | null;
  }>(
    `SELECT * FROM web_external_attempts WHERE operation_id IN (${operationScope}) AND dispatch_state='known'`,
    ...scopeArgs(s),
  ))
    store.run(
      `UPDATE web_external_attempts SET receipt_json=NULL,usage_json=NULL,receipt_digest=coalesce(receipt_digest,?),usage_digest=coalesce(usage_digest,?)
        WHERE operation_id=? AND stage=? AND phase=? AND ordinal=?`,
      a.receipt_json === null ? null : webReceiptDigest(store, 'receipt', a.receipt_json),
      a.usage_json === null ? null : webReceiptDigest(store, 'usage', a.usage_json),
      a.operation_id,
      a.stage,
      a.phase,
      a.ordinal,
    );
}

/** Erases the R2 objects of the scope's operations. `permitted` is asked again right before each one. Idempotent. */
export async function eraseScopeAudio(
  store: WebRuntimeStore,
  clock: Clock,
  s: DeletionScope,
  permitted: () => unknown,
) {
  if (!store.providerAudio) return;
  for (const intent of store.all<{ operation_id: string; ordinal: number; reference_json: string }>(
    `SELECT * FROM cf_web_audio_objects WHERE principal_id=? AND world_id=? AND operation_id IN (${operationScope}) AND erased_at IS NULL`,
    s.principal_id,
    s.world_id,
    ...scopeArgs(s),
  )) {
    const reference = JSON.parse(intent.reference_json) as MediaObjectReference;
    const authorize = async () => {
      ensure(permitted(), 'CHARACTER_DELETION_SCOPE_UNSAFE');
      const a = store.get<{ player_id: string; input_message_id: string; character_id: string }>(
        `SELECT * FROM web_provider_attempts WHERE operation_id=? AND phase='speech' AND ordinal=? AND operation_id IN (${operationScope})`,
        intent.operation_id,
        intent.ordinal,
        ...scopeArgs(s),
      );
      ensure(a, 'CHARACTER_DELETION_SCOPE_UNSAFE');
      checkAudioReference(
        reference,
        speechObjectScope(store, intent.operation_id, intent.ordinal, {
          principalId: s.principal_id,
          worldId: s.world_id,
          conversationId: s.conversation_id,
          characterId: a.character_id,
          playerId: a.player_id,
          inputMessageId: a.input_message_id,
        }),
      );
    };
    await store.providerAudio.erase(reference, authorize);
    store.run(
      'UPDATE cf_web_audio_objects SET erased_at=? WHERE operation_id=? AND ordinal=? AND reference_json=?',
      clock.now(),
      intent.operation_id,
      intent.ordinal,
      intent.reference_json,
    );
  }
}

/** Opens the guarded tables for exactly this conversation's operations while `work` runs, inside the caller's transaction. */
function throughGate(store: WebRuntimeStore, s: DeletionScope, work: () => void) {
  ensure(
    store.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys === 1 &&
      !store.get('SELECT 1 FROM web_conversation_purge_gate LIMIT 1') &&
      !store.get('SELECT 1 FROM web_character_purge_gate LIMIT 1'),
    'CHARACTER_DELETION_SCOPE_UNSAFE',
  );
  store.run('INSERT INTO web_conversation_purge_gate VALUES (?,?)', s.world_id, s.conversation_id);
  work();
  store.run(
    'DELETE FROM web_conversation_purge_gate WHERE world_id=? AND conversation_id=?',
    s.world_id,
    s.conversation_id,
  );
}

/**
 * One synchronous transaction. Returns the number of messages removed. Throws CONVERSATION_DELETE_BUSY for a conversation with an
 * unfinished operation, CHARACTER_DELETION_SCOPE_UNSAFE when the ids do not belong together (checked by the shared audit).
 * With EVERY_CHARACTER the conversation is a group: every member's replies and memories go, and their places in it; what a member
 * and the player have outside the group (their private chat, its closeness) is not touched.
 */
export function deleteLiveConversation(store: WebRuntimeStore, clock: Clock, c: ConversationRef) {
  const s = asScope(c);
  const group = c.characterId === EVERY_CHARACTER;
  const conversation = [c.worldId, c.conversationId] as const;
  return store.transaction(() => {
    const now = clock.now();
    ensure(Number.isSafeInteger(now) && now >= 0, 'INVALID_TIME');
    auditCharacterDeletionScope(store, s, false, true);
    ensure(!conversationBusy(store, c), 'CONVERSATION_DELETE_BUSY');
    const messages = store.get<{ n: number }>(
      'SELECT count(*) n FROM messages WHERE world_id=? AND conversation_id=?',
      ...conversation,
    )!.n;
    if (group) settleGroupTurns(store, now, c.principalId, c.worldId, c.conversationId);
    throughGate(store, s, () => {
      requireAudioIntents(store, s);
      for (const table of ['web_local_events', 'web_user_events'])
        store.run(
          `DELETE FROM ${table} WHERE principal_id=? AND world_id=? AND conversation_id=?`,
          c.principalId,
          ...conversation,
        );
      clearOperations(store, s, 'deleted-conversation');
      releaseUnsentEmbedHolds(store, ...conversation);
      for (const table of conversationContent)
        if (!LATE_TABLES.has(table) || embeddingTableExists(store, table))
          store.run(`DELETE FROM ${table} WHERE world_id=? AND conversation_id=?`, ...conversation);
      store.run('UPDATE jobs SET published_message_id=NULL WHERE world_id=? AND conversation_id=?', ...conversation);
      store.run('DELETE FROM jobs WHERE world_id=? AND conversation_id=?', ...conversation);
      // The broadcast messages of this conversation go with its messages.
      purgeBroadcastConversation(store, ...conversation);
      // The share links of this conversation die with it (and with them the voice URL).
      purgeShareConversation(store, ...conversation);
      purgeByokOperations(store, ...conversation);
      // The turn rows and the ratings of this conversation.
      purgeTurnsConversation(store, ...conversation);
      purgeGroupTurnsConversation(store, ...conversation);
      purgeFeedbackConversation(store, ...conversation);
      purgeChatResetsConversation(store, ...conversation);
      store.run('DELETE FROM messages WHERE world_id=? AND conversation_id=?', ...conversation);
      if (group)
        for (const table of ['contacts', 'participants'])
          store.run(`DELETE FROM ${table} WHERE world_id=? AND conversation_id=?`, ...conversation);
      else {
        // The welcome line this player was drawn for the character goes with the conversation (the shared audit demands it gone).
        if (webWelcomeLinesInstalled(store))
          store.run('DELETE FROM web_welcome_choices WHERE world_id=? AND character_id=?', c.worldId, c.characterId);
        for (const table of worldCharacterContent)
          store.run(`DELETE FROM ${table} WHERE world_id=? AND character_id=?`, c.worldId, c.characterId);
        store.run(
          'UPDATE contacts SET state_json=? WHERE world_id=? AND conversation_id=? AND character_id=?',
          JSON.stringify(emptySession()),
          ...conversation,
          c.characterId,
        );
        store.run(
          "UPDATE world_characters SET relationship='new' WHERE world_id=? AND character_id=?",
          c.worldId,
          c.characterId,
        );
      }
    });
    auditCharacterDeletionScope(store, s, true, true);
    // The owner's page can afford a check of every foreign key in the database; a player's request relies on the enforcement that
    // throughGate requires.
    ensure(group || !store.get('PRAGMA foreign_key_check'), 'CHARACTER_DELETION_INCOMPLETE');
    store.run(
      `INSERT INTO web_conversation_deletions(world_id,conversation_id,principal_id,character_id,deleted_at,audio_cleared_at)
      VALUES (?,?,?,?,?,NULL) ON CONFLICT(world_id,conversation_id) DO UPDATE SET deleted_at=excluded.deleted_at,audio_cleared_at=NULL`,
      ...conversation,
      c.principalId,
      c.characterId,
      now,
    );
    return messages;
  });
}

/**
 * The part a deleted character has in groups: what it said there, its voice, its memories and what its operations hold. The groups, the
 * player's bubbles and the other members' replies stay. A group with an unfinished operation is left for the next sweep (every
 * operation ends by its deadline). True when nothing is left.
 */
export async function clearCharacterFromGroups(
  store: WebRuntimeStore,
  clock: Clock,
  characterId: string,
  limit: number,
) {
  // A place in the group's conversation is the last thing to go, so a group that still has one is not done.
  const groups = store.all<DeletionScope>(
    `SELECT '' deletion_id,p.id principal_id,g.world_id,g.conversation_id,g.character_id FROM participants g
    JOIN conversations c ON c.world_id=g.world_id AND c.id=g.conversation_id AND c.kind='group'
    JOIN web_principals p ON p.world_id=g.world_id WHERE g.character_id=? ORDER BY g.world_id,g.conversation_id LIMIT ?`,
    characterId,
    limit + 1,
  );
  let left = groups.length > limit;
  for (const s of groups.slice(0, limit)) left = !clearGroupSpeaker(store, clock, s) || left;
  if (left || !store.providerAudio) return !left;
  for (const s of store.all<DeletionScope>(
    `SELECT DISTINCT '' deletion_id,o.principal_id,o.world_id,o.conversation_id,o.character_id FROM web_operations o
    JOIN conversations c ON c.world_id=o.world_id AND c.id=o.conversation_id AND c.kind='group'
    JOIN cf_web_audio_objects x ON x.operation_id=o.id AND x.erased_at IS NULL WHERE o.character_id=?`,
    characterId,
  ))
    await eraseScopeAudio(store, clock, s, () =>
      store.get("SELECT 1 FROM web_character_deletions WHERE character_id=? AND state='purging'", characterId),
    );
  return true;
}

/**
 * In a group, another member's reply may have answered one of this character's lines (a later speaker of a turn). The reply stays;
 * its operation and snapshot stop naming the line before it goes.
 */
function detachFollowers(store: WebRuntimeStore, worldId: string, conversationId: string, characterId: string) {
  for (const { id } of store.all<{ id: string }>(
    `SELECT o.id FROM web_operations o JOIN messages m ON m.id=o.input_message_id
    WHERE o.world_id=? AND o.conversation_id=? AND o.character_id<>? AND m.author_kind='character' AND m.author_id=?`,
    worldId,
    conversationId,
    characterId,
    characterId,
  )) {
    store.run('DELETE FROM web_input_snapshots WHERE operation_id=?', id);
    store.run('UPDATE web_operations SET input_message_id=NULL WHERE id=?', id);
  }
}

function clearGroupSpeaker(store: WebRuntimeStore, clock: Clock, s: DeletionScope) {
  const own = [s.world_id, s.conversation_id, s.character_id] as const;
  const authored = "world_id=? AND conversation_id=? AND author_kind='character' AND author_id=?";
  return store.transaction(() => {
    const everyone = {
      principalId: s.principal_id,
      worldId: s.world_id,
      conversationId: s.conversation_id,
      characterId: EVERY_CHARACTER,
    };
    if (conversationBusy(store, everyone)) return false;
    auditCharacterDeletionScope(store, s, false, true);
    settleGroupTurns(store, clock.now(), s.principal_id, s.world_id, s.conversation_id);
    throughGate(store, s, () => {
      requireAudioIntents(store, s);
      clearOperations(store, s, 'deleted-character');
      store.run(`DELETE FROM dialogue_bubbles WHERE job_id IN (${operationScope})`, ...scopeArgs(s));
      store.run(`DELETE FROM outbox WHERE message_id IN (SELECT id FROM messages WHERE ${authored})`, ...own);
      for (const table of ['web_local_events', 'web_user_events', 'web_feedback', 'web_byok_operations'])
        if (store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table))
          store.run(`DELETE FROM ${table} WHERE operation_id IN (${operationScope})`, ...scopeArgs(s));
      releaseUnsentEmbedHolds(store, ...own);
      detachFollowers(store, ...own);
      purgeGroupTurnsSpeaker(store, ...own);
      for (const table of conversationContent)
        if (table !== 'dialogue_bubbles' && table !== 'outbox')
          store.run(`DELETE FROM ${table} WHERE world_id=? AND conversation_id=? AND character_id=?`, ...own);
      for (const sql of ['UPDATE jobs SET published_message_id=NULL', 'DELETE FROM jobs'])
        store.run(`${sql} WHERE world_id=? AND conversation_id=? AND character_id=?`, ...own);
      store.run(`DELETE FROM messages WHERE ${authored}`, ...own);
      for (const table of ['contacts', 'participants'])
        store.run(`DELETE FROM ${table} WHERE world_id=? AND conversation_id=? AND character_id=?`, ...own);
    });
    auditCharacterDeletionScope(store, s, true, true);
    return true;
  });
}

/** Erases the R2 objects of every deleted conversation that still has some (R2 deployments only). Idempotent; the alarm retries a failure. */
export async function eraseDeletedConversationAudio(store: WebRuntimeStore, clock: Clock, limit = 4) {
  if (!conversationDeletionInstalledSafe(store)) return 0;
  const pending = store.all<{
    world_id: string;
    conversation_id: string;
    principal_id: string;
    character_id: string;
  }>('SELECT * FROM web_conversation_deletions WHERE audio_cleared_at IS NULL ORDER BY deleted_at LIMIT ?', limit);
  for (const row of pending) {
    const s = asScope({
      principalId: row.principal_id,
      worldId: row.world_id,
      conversationId: row.conversation_id,
      characterId: row.character_id,
    });
    await eraseScopeAudio(store, clock, s, () =>
      store.get(
        'SELECT 1 FROM web_conversation_deletions WHERE world_id=? AND conversation_id=? AND audio_cleared_at IS NULL',
        s.world_id,
        s.conversation_id,
      ),
    );
    store.run(
      'UPDATE web_conversation_deletions SET audio_cleared_at=? WHERE world_id=? AND conversation_id=?',
      clock.now(),
      row.world_id,
      row.conversation_id,
    );
  }
  return pending.length;
}
const conversationDeletionInstalledSafe = (store: Pick<WebRuntimeStore, 'get'>) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE name='web_conversation_deletion_schema'");
/** True while an audio erase of a deleted conversation is waiting (so the alarm wakes for it). */
export const conversationAudioPending = (store: Pick<WebRuntimeStore, 'get'>) =>
  conversationDeletionInstalledSafe(store) &&
  !!store.get('SELECT 1 FROM web_conversation_deletions WHERE audio_cleared_at IS NULL LIMIT 1');

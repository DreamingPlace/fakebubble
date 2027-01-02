import { webBroadcastInstalled } from '../broadcast/web-broadcast-schema.ts';
import { DetailedError, RetryAfterError, ensure } from '../../../packages/domain/errors.ts';
import { isWorkerdReservedTable } from '../platform/workerd-reserved-tables.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { cocreationRemains } from '../cocreation/web-cocreation-purge.ts';
import { webTurnsInstalled } from '../turns/web-turn-schema.ts';
export const operationContent = [
  'web_publication_items',
  'web_publications',
  'web_provider_media_assets',
  'web_provider_voice_segments',
  'web_provider_candidates',
  'web_provider_outputs',
  'web_local_text_outputs',
  'web_local_audio_outputs',
  'web_v7_candidates',
  'web_v7_requests',
  'web_input_snapshots',
  'web_reviewed_candidates',
  'web_private_audio_assets',
  'web_synthetic_voice_segments',
  'web_stage_attempts',
];
export const conversationContent = [
  'memory_facts',
  'memory_embeddings',
  'web_embed_attempts',
  'memory_episode_sources',
  'memory_mentions',
  'memory_episodes',
  'memory_corrections',
  'memory_catalog',
  'memory_context_versions',
  'memory_topics',
  'relationship_corrections',
  'relationship_reviews',
  'relationship_events',
  'relationship_job_contexts',
  'scene_events',
  'scene_job_contexts',
  'scene_end_requests',
  'scene_states',
  'job_evidence_snapshots',
  'dialogue_bubbles',
  'outbox',
];
export const worldCharacterContent = ['relationship_daily_budgets', 'relationship_states'];
/**
 * Account-level ledgers that a character deletion neither reads nor writes. The player purge
 * (identity/web-player-purge.ts) erases them and the lifecycle audit lists them as account-level; a character's
 * conversation is not their owner. Each is skipped by the audit ONLY while its columns are exactly the list below
 * (in table order, as PRAGMA table_info reports them). A table that gains or loses a column fails closed with
 * CHARACTER_DELETION_SCHEMA_CHANGED until someone has reviewed the new column and updated this list.
 */
export const accountLedgerColumns: Readonly<Record<string, readonly string[]>> = {
  // the player's own name card (world_id)
  player_profile_versions: ['world_id', 'revision', 'profile_json', 'updated_at'],
  player_profile_requests: ['world_id', 'request_id', 'request_hash', 'revision'],
  // the player's groups (world_id): a character's deletion takes its member rows (purgeGroupsCharacter), never a group
  web_groups: ['id', 'principal_id', 'world_id', 'name', 'request_id', 'request_hash', 'created_at', 'updated_at'],
  // quota, points, model choice and backup receipts (operation_id): kept as quota history and financial receipts
  web_free_operations: ['operation_id', 'principal_id', 'tier', 'ip_hash'],
  web_points_events: [
    'id',
    'principal_id',
    'operation_id',
    'source',
    'reason',
    'delta',
    'admin_id',
    'price_version',
    'created_at',
    'ref',
  ],
  web_operation_models: [
    'operation_id',
    'chosen',
    'voice',
    'points_charged',
    'price_version',
    'settled',
    'draft_provider',
    'draft_model',
    'review_provider',
    'review_model',
    'backup',
    'created_at',
  ],
  web_group_replies: ['operation_id', 'turn_id', 'multiplier_tenths'],
  web_provider_backups: [
    'operation_id',
    'phase',
    'generation',
    'provider',
    'model',
    'code',
    'held_micros',
    'abandoned_at',
  ],
};
/** The refusal names the TABLE (a name read from sqlite_master that matched the identifier pattern; never an id or content). */
const unhandled = (table: string) => new DetailedError('CHARACTER_DELETION_UNHANDLED_CONTENT', { table });
function ensureClear(condition: unknown, table: string): asserts condition {
  if (!condition) throw unhandled(table);
}
/** Retry hint (ms) while a retention purge holds one of the scope's principals. */
const RETENTION_BUSY_RETRY_MS = 5000;
export interface DeletionScope {
  deletion_id: string;
  principal_id: string;
  world_id: string;
  conversation_id: string;
  character_id: string;
  db_cleared_at: number | null;
  audio_cleared_at: number | null;
}
/** The character of a scope that is a whole group: every member's replies. A private chat's scope always names its character. */
export const EVERY_CHARACTER = '';
export const operationScope = `SELECT id FROM web_operations WHERE principal_id=? AND world_id=? AND conversation_id=?
  AND ? IN ('${EVERY_CHARACTER}',character_id)`;
export const scopeArgs = (s: DeletionScope) => [s.principal_id, s.world_id, s.conversation_id, s.character_id] as const;

/**
 * What a deleted member's group keeps: the player's bubbles (their turn rows too), the other members' lines and the group's turns
 * (the member's own places in their lists are deleted).
 */
const SHARED_IN_GROUP = new Set(['messages', 'dialogue_bubbles', 'outbox', 'web_turn_bubbles', 'web_group_turns']);

/**
 * Fail closed for unknown private tables; prove one conversation before touching any content: a character's private chat, a whole
 * group (EVERY_CHARACTER), or one character's part of a group, whose other members and player bubbles are not its business.
 */
export function auditCharacterDeletionScope(
  store: BusinessStore,
  s: DeletionScope,
  cleared = false,
  /** The owner's deletion of ONE conversation (not of a character): other players' ideas for the character are not its business. */
  conversationOnly = false,
) {
  ensure(
    store.get(
      `SELECT 1 FROM conversations c JOIN web_principals p ON p.world_id=c.world_id
    JOIN worlds w ON w.id=c.world_id AND w.owner_id=p.player_id WHERE c.world_id=? AND c.id=?
      AND (c.kind='group' OR (c.kind='private' AND c.private_character_id=?)) AND p.id=?`,
      s.world_id,
      s.conversation_id,
      s.character_id,
      s.principal_id,
    ),
    'CHARACTER_DELETION_SCOPE_UNSAFE',
  );
  const inGroup = !!store.get(
    "SELECT 1 FROM conversations WHERE world_id=? AND id=? AND kind='group'",
    s.world_id,
    s.conversation_id,
  );
  const speaker = inGroup && s.character_id !== EVERY_CHARACTER;
  // A retention purge in flight for this principal or world owns the same rows: wait for it, write nothing.
  if (
    store.get(
      'SELECT 1 FROM web_retention_purge_gate WHERE principal_id=? OR world_id=? LIMIT 1',
      s.principal_id,
      s.world_id,
    )
  )
    throw new RetryAfterError('CHARACTER_DELETION_BUSY', RETENTION_BUSY_RETRY_MS);
  const allowed = new Set([
    'web_operations',
    'web_external_attempts',
    'web_provider_attempts',
    'cf_web_audio_objects',
    'conversations',
    'participants',
    'contacts',
    'world_characters',
    'web_character_deletion_scopes',
    'web_character_purge_gate',
    // The owner's conversation deletion: its gate (present only inside its transaction) and the audio-erase record (a pair of ids and times).
    'web_conversation_purge_gate',
    'web_conversation_deletions',
    'web_principals',
    'web_guest_retention',
    'web_retention_file_cleanup',
    'web_invite_grants',
    // counters and timings keyed by operation, no content
    'web_operation_metrics',
    'web_attempt_rejections',
    // how a reply ended: an operation id, a fixed code, a stage word, a provider name and times; no content
    'web_reply_ends',
    // The frozen user type of an operation: an operation id and an enum, no content
    'web_operation_user_types',
    // The review model frozen at admission (an operation id and an enum, no content)
    'web_operation_review_models',
  ]);
  // The welcome line a player was given (world + character). It is the character's own to remove (the deletion deletes it
  // at once and again per scope), so it may exist BEFORE the purge and must be gone AFTER it: the generic world+character check below
  // then proves it.
  if (!cleared)
    for (const name of [
      'web_welcome_choices',
      ...operationContent,
      ...conversationContent,
      ...worldCharacterContent,
      'messages',
      'jobs',
      'web_local_events',
      'web_user_events',
      // The broadcast messages are purged with the conversation (purgeBroadcastConversation) and audited by the generic check.
      'web_broadcast_messages',
      'web_broadcast_image_messages',
      // The share links of the conversation and the character are purged with it (purgeShareConversation / purgeShareCharacter).
      'web_shares',
      // The turn rows and the ratings of the conversation and the character are purged with it.
      'web_turn_bubbles',
      'web_feedback',
      // A group's turns and who was picked to speak in them go with the group, or the character's places with the character.
      'web_group_turns',
      'web_group_turn_speakers',
      // 重新开始: the reset rows of the conversation and the character are purged with it.
      'web_chat_resets',
      // The key/model
      // frozen per BYOK reply goes with the conversation (purgeByokOperations); the generic check proves it gone after.
      'web_byok_operations',
    ])
      allowed.add(name);
  for (const { name } of store.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
  )) {
    if (isWorkerdReservedTable(name)) continue;
    ensure(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), 'CHARACTER_DELETION_SCOPE_UNSAFE');
    if (allowed.has(name) || (speaker && SHARED_IN_GROUP.has(name))) continue;
    const columnList = store.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((c) => c.name);
    const pinned = accountLedgerColumns[name];
    if (pinned) {
      if (columnList.length !== pinned.length || columnList.some((c, i) => c !== pinned[i]))
        throw new DetailedError('CHARACTER_DELETION_SCHEMA_CHANGED', { table: name });
      continue;
    }
    const columns = new Set(columnList);
    if (columns.has('world_id') && columns.has('conversation_id')) {
      const own = speaker && columns.has('character_id');
      // A table with an operation column is proven by the operation check below.
      if (own || !speaker || !columns.has('operation_id'))
        ensureClear(
          !store.get(
            `SELECT 1 FROM "${name}" WHERE world_id=? AND conversation_id=?${own ? ' AND character_id=?' : ''} LIMIT 1`,
            s.world_id,
            s.conversation_id,
            ...(own ? [s.character_id] : []),
          ),
          name,
        );
    } else if (columns.has('world_id') && columns.has('character_id')) {
      // What a player and a character share outside a conversation goes with their private chat.
      if (!inGroup)
        ensureClear(
          !store.get(`SELECT 1 FROM "${name}" WHERE world_id=? AND character_id=? LIMIT 1`, s.world_id, s.character_id),
          name,
        );
    } else if (columns.has('world_id'))
      ensureClear(!store.get(`SELECT 1 FROM "${name}" WHERE world_id=? LIMIT 1`, s.world_id), name);
    if (columns.has('operation_id'))
      ensureClear(
        !store.get(`SELECT 1 FROM "${name}" WHERE operation_id IN (${operationScope}) LIMIT 1`, ...scopeArgs(s)),
        name,
      );
  }
  ensure(
    !store.get(
      `SELECT 1 FROM reply_items WHERE message_id IN (SELECT id FROM messages WHERE world_id=? AND conversation_id=?)
    OR job_id IN (SELECT id FROM jobs WHERE world_id=? AND conversation_id=?) LIMIT 1`,
      s.world_id,
      s.conversation_id,
      s.world_id,
      s.conversation_id,
    ),
    'CHARACTER_DELETION_UNHANDLED_CONTENT',
  );
  if (!cleared)
    ensure(
      !store.get(
        `SELECT 1 FROM messages m WHERE m.world_id=? AND m.conversation_id=? AND NOT EXISTS
    (SELECT 1 FROM web_operations o WHERE o.input_message_id=m.id AND o.world_id=m.world_id AND o.conversation_id=m.conversation_id)
    AND NOT EXISTS(SELECT 1 FROM web_publication_items i JOIN web_publications p ON p.operation_id=i.operation_id
      WHERE i.message_id=m.id AND p.world_id=m.world_id AND p.conversation_id=m.conversation_id)${
        webBroadcastInstalled(store)
          ? ' AND NOT EXISTS(SELECT 1 FROM web_broadcast_messages b WHERE b.message_id=m.id AND b.world_id=m.world_id AND b.conversation_id=m.conversation_id)'
          : ''
      }${
        // Only the last bubble of a turn is its operation's input; the others (and those that never became a turn) are its rows.
        webTurnsInstalled(store)
          ? ' AND NOT EXISTS(SELECT 1 FROM web_turn_bubbles b WHERE b.message_id=m.id AND b.world_id=m.world_id AND b.conversation_id=m.conversation_id)'
          : ''
      } LIMIT 1`,
        s.world_id,
        s.conversation_id,
      ),
      'CHARACTER_DELETION_UNHANDLED_CONTENT',
    );
  else if (speaker)
    ensureClear(
      !store.get(
        "SELECT 1 FROM messages WHERE world_id=? AND conversation_id=? AND author_kind='character' AND author_id=? LIMIT 1",
        s.world_id,
        s.conversation_id,
        s.character_id,
      ),
      'messages',
    );
  // Players' co-creation ideas (117) are keyed by character, not by conversation: none may survive the purge.
  if (cleared && !conversationOnly)
    ensure(!cocreationRemains(store, { characterId: s.character_id }), 'CHARACTER_DELETION_UNHANDLED_CONTENT');
}

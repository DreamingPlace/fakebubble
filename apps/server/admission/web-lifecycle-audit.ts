import { broadcastResidue, webBroadcastInstalled } from '../broadcast/web-broadcast-schema.ts';
import { shareResidue } from '../share/web-share-schema.ts';
import { byokResidue } from '../byok/web-byok.ts';
import { turnsResidue, webTurnsInstalled } from '../turns/web-turn-schema.ts';
import { chatResetsResidue } from './web-chat-reset-schema.ts';
import { feedbackResidue } from '../turns/web-feedback-schema.ts';
import { DetailedError, ensure } from '../../../packages/domain/errors.ts';
import { isWorkerdReservedTable } from '../platform/workerd-reserved-tables.ts';
import type { WebRuntimeStore as WebStore } from '../platform/web-store-contract.ts';
import { cocreationRemains } from '../cocreation/web-cocreation-purge.ts';
import { playerLoginsRemain } from '../identity/web-player-purge.ts';
import { archiveHasIdentityColumn, closedAccountsHaveIdentityColumn } from '../review/web-chat-review.ts';

/**
 * The one refusal of this audit that says WHICH check failed: a table name (only a name read from sqlite_master that
 * matches the identifier pattern) or one of the fixed labels: reply_items, invite_grant_live, cocreation, player_logins,
 * archive_identity, closed_accounts_identity, legacy_non_web. Never an id, a world, a principal or any content.
 */
const UNEXPECTED_WORLD_DATA = 'WEB_RETENTION_UNEXPECTED_WORLD_DATA';
const SAFE_DETAIL = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function unexpectedWorldData(table: string): DetailedError {
  return new DetailedError(UNEXPECTED_WORLD_DATA, { table: SAFE_DETAIL.test(table) ? table.slice(0, 64) : 'unknown' });
}
/** Throws the labelled refusal when `clean` is false. */
function ensureClean(clean: unknown, table: string): asserts clean {
  if (!clean) throw unexpectedWorldData(table);
}

const shells = new Set([
  'web_principals',
  'web_operations',
  'web_external_attempts',
  'web_guest_retention',
  'web_retention_file_cleanup',
  'contacts',
  'conversations',
  'world_characters',
  'participants',
  // On 删除我的账号 an invited player's REVOKED grant stays as a shell - ids and times only, no content, the
  // record that a code was redeemed. A live grant never survives a cleared world (checked below).
  'web_invite_grants',
  // The record that the owner deleted one of this world's conversations (ids and times; its audio erase reads it).
  // It was in no list, so the purge of any player whose conversation the owner had deleted refused for ever.
  'web_conversation_deletions',
]);
/**
 * Principal-keyed tables (no world column) that legitimately keep rows after a purge, and why. A revoked session row holds
 * a token digest and times; the legacy account table is refused outright by the purge itself; a trial_extra row holds the keyed IP hash.
 */
const principalShells = new Set(['web_sessions', 'web_accounts', 'web_free_operations']);
const handled = new Set([
  // A broadcast's messages and recipient rows are the player's own; the cleaners delete them with the world.
  'web_broadcast_messages',
  'web_broadcast_recipients',
  // A share link and its request row are the player's own; the cleaners delete them with the world.
  'web_shares',
  'web_share_requests',
  // Three counters (created / opened / expired), no world and no identity.
  'web_share_counts',
  // A bubble's turn row and a rating are the player's own; the cleaners delete them with the world.
  'web_turn_bubbles',
  'web_feedback',
  'web_feedback_requests',
  // Which story beat was told when, per conversation: the cleaners delete it with the world (purgeChatResetsWorld).
  'web_chat_resets',
  // The player's groups: the cleaners delete them with the world (purgeGroupsWorld), members first; the generic check proves them gone.
  'web_groups',
  // Who was picked to speak in each group turn: deleted with the world (purgeGroupTurnsWorld), the speakers first.
  'web_group_turns',
  'web_group_turn_speakers',
  // The sealed keys and the key/model frozen per BYOK reply go with the world (purgeByokWorld); byokResidue checks them gone.
  'web_byok_keys',
  'web_byok_operations',
  'web_local_events',
  'web_user_events',
  'web_input_snapshots',
  'web_v7_requests',
  'web_private_audio_assets',
  'web_publications',
  'messages',
  'jobs',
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
  'relationship_daily_budgets',
  'relationship_states',
  'scene_events',
  'scene_job_contexts',
  'scene_end_requests',
  'scene_states',
  'job_evidence_snapshots',
  'dialogue_bubbles',
  'outbox',
  // Nickname 名片 revisions written at signup; the cleaners delete them with the player (schema 118).
  'player_profile_versions',
  'player_profile_requests',
  // The welcome line a player was given for a character; deleted with the player (purgePlayerLogins).
  'web_welcome_choices',
]);

// web_operation_metrics and web_attempt_rejections hold only counters and timings keyed by operation (no content),
// like the attempt shells that outlive a purge.
const providerShells = new Set([
  'web_provider_attempts',
  'cf_web_audio_objects',
  'web_character_deletion_scopes',
  'web_operation_metrics',
  // Why a reply ended (a fixed code, a stage, times; no content), keyed by operation like the metrics.
  'web_reply_ends',
  'web_attempt_rejections',
  // One row per operation admitted on a free allowance: ids, a tier and (trial_extra) the keyed IP hash, no content.
  // The 'bonus' rows are deleted with the player and checked gone by playerLoginsRemain; 'trial_extra' rows stay like the IP quota.
  'web_free_operations',
  // Per-operation model choice and the log of models a provider proved did not run: ids, enums and counts,
  // no principal id and no content (the points events themselves are removed with the player, below).
  'web_operation_models',
  'web_provider_backups',
  // Which replies make up a group turn and its price multiplier (ids and a number), kept like the model row.
  'web_group_replies',
  // The frozen user type of an operation (an enum next to the operation id, like the model row).
  'web_operation_user_types',
  // The review model frozen at admission (an operation id and an enum, no content)
  'web_operation_review_models',
]);
const operationContent = new Set([
  'web_provider_outputs',
  'web_provider_candidates',
  'web_provider_voice_segments',
  'web_provider_media_assets',
  'web_stage_attempts',
  'web_synthetic_voice_segments',
  'web_reviewed_candidates',
  'web_input_snapshots',
  'web_private_audio_assets',
  'web_v7_requests',
  'web_v7_candidates',
  'web_publications',
  'web_publication_items',
  'web_local_text_outputs',
  'web_local_audio_outputs',
  'web_local_events',
  'web_user_events',
  // Removed with the player by purgePlayerLogins; playerLoginsRemain checks they are gone.
  'web_points_events',
  // The reply-time embedding of an account / signup-bonus player's input (schema 116, kind 'query') names the
  // operation as well as the world, so this operation_id check saw it before the cleaner (DELETE ... WHERE world_id=?)
  // had run, and a guest with one could never be purged (table web_embed_attempts, audit_source, for ever). The row holds
  // ids, an enum, counts and times (never the text or the vector); it is deleted with the player in the same transaction
  // and is checked gone in the cleared phase, where this list no longer applies. An unsent hold is returned by
  // releaseUnsentEmbedHolds first; a sent or UNKNOWN hold stays in web_provider_spending, as everywhere.
  'web_embed_attempts',
]);
/** The audit's own lists, read by the retention-plan guard test (web-retention-plan-66b) to check the plan against them. */
export const LIFECYCLE_AUDIT_LISTS = { shells, principalShells, handled, providerShells, operationContent } as const;

/**
 * `name`'s rows of the world's replies, the same answer either way. With an index that starts with operation_id, walk the
 * world's replies (web_cost66b_operations_world) and look each up: the rows of ONE guest. Without one, the planner scanned the whole
 * table for every purge even with the world index (measured: web_local_events, 100k rows read per purge at 100k replies), so the
 * lookup order is fixed with CROSS JOIN only where it is index-backed; a table without the index keeps the old form (one scan).
 */
function operationRowsSql(store: WebStore, name: string) {
  const indexed = store
    .all<{ name: string; partial: number }>(`PRAGMA index_list("${name}")`)
    // a partial index (e.g. web_local_event_revision, kind='operation' only) cannot answer for every row
    .some(
      (index) =>
        !index.partial && store.get<{ name: string }>(`PRAGMA index_info("${index.name}")`)?.name === 'operation_id',
    );
  return indexed
    ? `SELECT 1 FROM web_operations o CROSS JOIN "${name}" t WHERE o.world_id=? AND t.operation_id=o.id LIMIT 1`
    : `SELECT 1 FROM "${name}" WHERE operation_id IN (SELECT id FROM web_operations WHERE world_id=?) LIMIT 1`;
}
/** Check the actual schema, not merely the list of tables current code knows to delete. */
export function auditWebLifecycleWorld(
  store: WebStore,
  worldId: string,
  phase: 'source' | 'cleared',
  mode: 'synthetic' | 'provider' = 'synthetic',
) {
  const provider = mode === 'provider';
  if (provider)
    ensure(
      store.providerAudio &&
        (store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1) >= 113 &&
        store.get("SELECT 1 FROM sqlite_master WHERE name='cf_web_audio_objects'"),
      'WEB_RETENTION_SCOPE_UNSAFE',
    );
  const tables = store.all<{ name: string }>(`SELECT name FROM sqlite_master
    WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  for (const { name } of tables) {
    ensure(/^[A-Za-z_][A-Za-z0-9_]*$/.test(name), 'WEB_RETENTION_UNRECOGNIZED_TABLE');
    // workerd's own tables (_cf_METADATA for alarms, _cf_KV for ctx.storage.put/get) deny even table_info, and workerd
    // refuses an application table with that prefix, so skipping them never hides application data. Every other
    // unknown table still fails closed below.
    if (provider && isWorkerdReservedTable(name)) continue;
    const columns = store.all<{ name: string }>(`PRAGMA table_info("${name}")`);
    if (
      provider &&
      columns.some((column) => column.name === 'operation_id') &&
      !shells.has(name) &&
      !providerShells.has(name) &&
      // A table the cleaners delete with the world (`handled`) is removed in this same transaction and checked gone in
      // the cleared phase, like operationContent. Before, a handled table that ALSO has an operation_id (web_turn_bubbles once a
      // bubble became a turn, web_feedback, web_byok_operations) was refused here, before the cleaner ran: production showed a
      // player stuck on clearDatabase / web_turn_bubbles 29 times in a row, the data kept.
      !(phase === 'source' && (operationContent.has(name) || handled.has(name)))
    )
      ensureClean(!store.get(operationRowsSql(store, name), worldId), name);
    if (!columns.some((column) => column.name === 'world_id')) continue;
    if (
      shells.has(name) ||
      (provider && providerShells.has(name)) ||
      (phase === 'source' && (handled.has(name) || (provider && operationContent.has(name))))
    )
      continue;
    ensureClean(!store.get(`SELECT 1 FROM "${name}" WHERE world_id=? LIMIT 1`, worldId), name);
  }
  ensureClean(
    !store.get(
      `SELECT 1 FROM reply_items r WHERE
    EXISTS (SELECT 1 FROM messages m WHERE m.id=r.message_id AND m.world_id=?) OR
    EXISTS (SELECT 1 FROM jobs j WHERE j.id=r.job_id AND j.world_id=?) LIMIT 1`,
      worldId,
      worldId,
    ),
    'reply_items',
  );
  // xAI and Gemini attempts (a reply written by the chosen model, or the last model of an exhausted chain) are
  // provider attempts too; without them in this list a player with such a reply could never be purged.
  if (provider)
    ensure(
      !store.get(
        `SELECT 1 FROM web_external_attempts a JOIN web_operations o ON o.id=a.operation_id
    WHERE o.world_id=? AND (a.provider_request_id<>a.operation_id||':'||a.phase||':'||a.ordinal OR NOT EXISTS (
      SELECT 1 FROM web_provider_attempts p WHERE p.operation_id=a.operation_id AND p.phase=a.phase AND p.ordinal=a.ordinal
        AND p.principal_id=a.principal_id AND p.world_id=a.world_id AND p.conversation_id=a.conversation_id
        AND p.input_message_id=a.input_message_id AND p.provider=a.provider AND p.provider IN ('deepseek','fish','xai','gemini'))) LIMIT 1`,
        worldId,
      ),
      'WEB_RETENTION_EXTERNAL_INTENT_UNSAFE',
    );
  else
    ensure(
      !store.get(
        `SELECT 1 FROM web_external_attempts a JOIN web_operations o
    ON o.id=a.operation_id WHERE o.world_id=? AND
    (a.provider<>'synthetic-local' OR a.provider_request_id<>CASE
      WHEN a.stage='text' THEN a.operation_id||':'||a.phase
      ELSE a.operation_id||':speech:'||a.ordinal END) LIMIT 1`,
        worldId,
      ),
      'WEB_RETENTION_EXTERNAL_INTENT_UNSAFE',
    );
  if (phase === 'cleared' && store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_invite_grants'"))
    ensureClean(
      !store.get('SELECT 1 FROM web_invite_grants WHERE world_id=? AND revoked_at IS NULL LIMIT 1', worldId),
      'invite_grant_live',
    );
  // Co-creation ideas (117) carry the principal, not the world: a cleared world has none left for its principals.
  if (phase === 'cleared')
    ensureClean(
      !cocreationRemains(store, {
        principalIds: store
          .all<{ id: string }>('SELECT id FROM web_principals WHERE world_id=?', worldId)
          .map((row) => row.id),
      }),
      'cocreation',
    );
  // The email login (118) carries the principal too: a cleared world leaves none of its players' logins or challenges.
  if (phase === 'cleared')
    ensureClean(
      !playerLoginsRemain(
        store,
        store.all<{ id: string }>('SELECT id FROM web_principals WHERE world_id=?', worldId).map((row) => row.id),
      ),
      'player_logins',
    );
  // Every table that is keyed by a PRINCIPAL without carrying a world (the checks above are keyed by the world, the lists
  // below by name) is read from the schema, so a player-keyed table added later cannot be forgotten: it must either be one of the
  // few documented shells that hold no content or be empty for this world's principals in the cleared phase. An unknown one fails
  // closed with its own name.
  if (phase === 'cleared') {
    const principals = store
      .all<{ id: string }>('SELECT id FROM web_principals WHERE world_id=?', worldId)
      .map((row) => row.id);
    if (principals.length > 0) {
      const marks = principals.map(() => '?').join(',');
      for (const { name } of tables) {
        if (provider && isWorkerdReservedTable(name)) continue;
        if (principalShells.has(name)) continue;
        const columns = store.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((column) => column.name);
        if (columns.includes('principal_id') && !columns.includes('world_id'))
          ensureClean(
            !store.get(`SELECT 1 FROM "${name}" WHERE principal_id IN (${marks}) LIMIT 1`, ...principals),
            name,
          );
      }
    }
  }
  // The anonymous review archive may never name an account: no principal / world / player / ... column at all.
  // After the purge no broadcast message and no recipient row of the world remains.
  if (phase !== 'source') ensureClean(broadcastResidue(store, worldId) === 0, 'web_broadcast_messages');
  // After the purge no share link and no share request of the world remains.
  if (phase !== 'source') ensureClean(shareResidue(store, worldId) === 0, 'web_shares');
  // After the purge no API key, selection, voice count or frozen BYOK reply of the world remains.
  if (phase !== 'source') ensureClean(byokResidue(store, worldId) === 0, 'web_byok_keys');
  // After the purge no turn row, rating or rating request of the world remains.
  if (phase !== 'source') ensureClean(turnsResidue(store, worldId) === 0, 'web_turn_bubbles');
  if (phase !== 'source') ensureClean(feedbackResidue(store, worldId) === 0, 'web_feedback');
  // After the purge no chat reset of the world remains.
  if (phase !== 'source') ensureClean(chatResetsResidue(store, worldId) === 0, 'web_chat_resets');
  ensureClean(!archiveHasIdentityColumn(store), 'archive_identity');
  // The 已关闭账号 table holds a 玩家编号, a code and two times: no other column, ever.
  ensureClean(!closedAccountsHaveIdentityColumn(store), 'closed_accounts_identity');
  if (phase === 'source') {
    ensure(
      !store.get(
        `SELECT 1 FROM messages m WHERE m.world_id=?
      AND NOT EXISTS (SELECT 1 FROM web_operations o WHERE o.input_message_id=m.id)
      AND NOT EXISTS (SELECT 1 FROM web_publication_items i WHERE i.message_id=m.id)${
        webBroadcastInstalled(store)
          ? ' AND NOT EXISTS (SELECT 1 FROM web_broadcast_messages b WHERE b.message_id=m.id)'
          : ''
      }${
        // A bubble is the player's own message, stored when sent; only the LAST bubble of a turn is the reply's
        // input message, so every earlier bubble (and one still pending or refused) was "unrecognized" here and the purge of any
        // player who sent two bubbles in a row refused for ever. Its row is deleted with the world (purgeTurnsWorld) right after.
        webTurnsInstalled(store)
          ? ' AND NOT EXISTS (SELECT 1 FROM web_turn_bubbles t WHERE t.message_id=m.id AND t.world_id=m.world_id)'
          : ''
      } LIMIT 1`,
        worldId,
      ) &&
        !store.get(
          `SELECT 1 FROM jobs j WHERE j.world_id=? AND NOT EXISTS
        (SELECT 1 FROM web_publications p WHERE p.job_id=j.id) LIMIT 1`,
          worldId,
        ),
      'WEB_RETENTION_UNRECOGNIZED_CONTENT',
    );
  }
}

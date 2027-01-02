/**
 * The retention plan: what happens to every table of the business schema that names a player, a world, an account, a
 * conversation, a reply (operation), a co-creation submission, an invite grant, an email or a keyed IP hash, when that player is
 * purged (an expired guest, an inactive account, 删除我的账号). One entry per table, each with its reason.
 *
 * - purged:    deleted in the purge's database transaction (WebCloudRetention.clearDatabase). For a table with a world, principal
 *              or operation column the 'cleared' audit (auditWebLifecycleWorld) then checks that none of the player's rows is left.
 * - shell:     stays, holding ids, enums, times, counters or digests only (never content): the record that a reply, a call or a
 *              session happened, the money it held, and what was deleted. Listed in the audit's shell lists.
 * - legacy:    a table of the pre-web prototype that no current code writes. The audit refuses a purge while it holds any row of
 *              the player's world (fails closed with the table's name), so a row there could never be silently kept.
 * - transient: a fence that exists only inside one deletion's transaction; the audit refuses a purge while one is left.
 * - anonymous: kept by design, because it holds no player identity: a keyed hash (an IP, an email address) kept only so a
 *              limit cannot be reset by deleting an account, a scheduler pointer, or the owner's own staff data.
 *
 * tests/web/integration/web-retention-plan-66b.integration.test.ts lists every table of the live business schema (migrations and
 * every runtime step) and fails if a table with such a column is missing here, or if a 'purged' or 'shell' entry is not where
 * the audit needs it. A new Part that adds such a table must add it here (and to a cleaner), or that test fails.
 */
export type RetentionFate = 'purged' | 'shell' | 'legacy' | 'transient' | 'anonymous';

/** The columns that make a table player-linked for this plan (exact names; a `*_player_id` etc. counts too). */
export const RETENTION_IDENTITY_COLUMN =
  /^((.*_)?(player|world|principal|account|owner|conversation|operation|submission|grant)_id|player_number|partner_id|email|email_norm|email_hmac|ip_hash)$/;

const purged = (why: string) => ({ fate: 'purged' as const, why });
const shell = (why: string) => ({ fate: 'shell' as const, why });
const legacy = { fate: 'legacy' as const, why: 'pre-web prototype table; no current code writes it' };
const anonymous = (why: string) => ({ fate: 'anonymous' as const, why });

export const RETENTION_PLAN: Readonly<Record<string, { fate: RetentionFate; why: string }>> = {
  // ---- the conversation and what the character model derived from it ----
  messages: purged('the chat text (both sides), by world'),
  jobs: purged('the reply jobs, by world'),
  outbox: purged('delivery queue of the messages, by world'),
  dialogue_bubbles: purged('the reply bubbles, by world'),
  job_evidence_snapshots: purged('the evidence a job read, by world'),
  memory_facts: purged('memory, by world'),
  memory_embeddings: purged('memory vectors, by world'),
  memory_episode_sources: purged('memory, by world'),
  memory_mentions: purged('memory, by world'),
  memory_episodes: purged('memory, by world'),
  memory_corrections: purged('memory, by world'),
  memory_catalog: purged('memory, by world'),
  memory_context_versions: purged('memory, by world'),
  memory_topics: purged('memory, by world'),
  relationship_corrections: purged('relationship, by world'),
  relationship_reviews: purged('relationship, by world'),
  relationship_events: purged('relationship, by world'),
  relationship_job_contexts: purged('relationship, by world'),
  relationship_daily_budgets: purged('relationship, by world'),
  relationship_states: purged('relationship, by world'),
  scene_events: purged('scene, by world'),
  scene_job_contexts: purged('scene, by world'),
  scene_end_requests: purged('scene, by world'),
  scene_states: purged('scene, by world'),
  player_profile_versions: purged('the nickname 名片, by world (purgePlayerLogins)'),
  player_profile_requests: purged('the nickname 名片 requests, by world (purgePlayerLogins)'),
  web_welcome_choices: purged('the welcome line shown, by world (purgePlayerLogins)'),
  // ---- the replies (operations) ----
  web_local_events: purged('reply events, by principal + world'),
  web_user_events: purged('reply events, by principal + world'),
  web_input_snapshots: purged("the player's input, by operation"),
  web_v7_requests: purged('the request sent to the writer, by operation'),
  web_v7_candidates: purged('the writer output, by operation'),
  web_private_audio_assets: purged('audio rows, by operation (the files by eraseAudio)'),
  web_publications: purged('publication rows, by operation'),
  web_publication_items: purged('publication rows, by operation'),
  web_provider_outputs: purged('provider output text/audio, by operation'),
  web_provider_candidates: purged('candidate text, by operation'),
  web_provider_voice_segments: purged('voice segments, by operation'),
  web_provider_media_assets: purged('audio bytes, by operation'),
  web_stage_attempts: purged('stage receipts, by operation'),
  web_synthetic_voice_segments: purged('voice segments, by operation'),
  web_reviewed_candidates: purged('reviewed text, by operation'),
  web_local_text_outputs: purged('local text output, by operation'),
  web_local_audio_outputs: purged('local audio output, by operation'),
  web_embed_attempts: purged('embedding ledger rows of the world (unsent holds released first)'),
  // ---- Bubbles, turns and ratings ----
  web_turn_bubbles: purged('one row per bubble (and its turn operation), by world: purgeTurnsWorld'),
  web_chat_resets: purged('which story beat was told when, by world: purgeChatResetsWorld'),
  web_feedback: purged('👍 / 👎 on a reply, by world: purgeFeedbackWorld'),
  web_feedback_requests: purged("the rating requests of the world's principals: purgeFeedbackWorld"),
  // ---- Groups ----
  web_groups: purged("the player's groups and the names they typed, by world: purgeGroupsWorld"),
  web_group_members: purged('the characters of those groups, by group: purgeGroupsWorld (before the groups)'),
  web_group_events: purged(
    'which character the player removed from those groups, by group: purgeGroupsWorld (before the groups)',
  ),
  web_group_renames: purged('the old and new names of those groups, by group: purgeGroupsWorld (before the groups)'),
  web_group_turns: purged('one row per group turn (a seed and how it ended), by world: purgeGroupTurnsWorld'),
  web_group_turn_speakers: purged('who was picked to speak in each turn, by world: purgeGroupTurnsWorld'),
  // ---- Broadcasts received and share links ----
  web_broadcast_messages: purged('broadcast messages delivered into the world: purgeBroadcastWorld'),
  web_broadcast_image_messages: purged('which of those messages shows an image: purgeBroadcastWorld'),
  web_broadcast_recipients: purged('the recipient row of the principal: purgeBroadcastWorld'),
  web_shares: purged("share links of the world's messages: purgeShareWorld"),
  web_share_requests: purged('the share requests of the principal: purgeShareWorld'),
  // ---- BYOK. The sealed API key is HARD-deleted (DELETE, not a flag) with the world ----
  web_byok_keys: purged("the player's API keys (sealed), DELETE by world: purgeByokWorld"),
  web_byok_selection: purged('the selected key/model of the principal: purgeByokWorld'),
  web_byok_requests: purged('the key save/select requests of the principal: purgeByokWorld'),
  web_byok_voice_days: purged('daily BYOK voice counts of the principal: purgeByokWorld'),
  web_model_refusals: purged("the models a provider rejected on the principal's keys: purgeByokWorld"),
  web_byok_operations: purged('the key/model frozen for each BYOK reply, by world: purgeByokWorld'),
  // ---- co-creation: the player's ideas ----
  web_cocreation_submissions: purged('the ideas of the principal: purgeCocreation'),
  web_cocreation_answers: purged('the answers of those ideas: purgeCocreation'),
  web_cocreation_answer_wordings: purged('the wording shown with each answer: purgeCocreation'),
  web_cocreation_item_marks: purged("the owner's per-item marks on those ideas: purgeCocreation"),
  web_cocreation_members: purged('the characters of a relation idea: purgeCocreation'),
  web_cocreation_ratings: purged('the stars of a relation idea: purgeCocreation'),
  web_cocreation_relations: purged('the relation row of an idea: purgeCocreation'),
  web_cocreation_worldbg_items: purged('world background suggestions of the principal: purgeCocreation'),
  web_cocreation_tidy_calls: shell(
    'the paid 整理 call ledger row (money is never forgotten); its result text is set NULL by purgeCocreation',
  ),
  web_card_tidy_calls: shell(
    'the paid AI 整理入卡 call ledger row (money is never forgotten): submission ids and staff ids; its result text is set NULL by purgeCocreation',
  ),
  web_card_desks: purged('the open 整理台 of a character, once none of its notes is left: purgeCocreation'),
  web_card_desk_notes: purged('which of those ideas a 整理台 was made from: purgeCocreation'),
  web_card_desk_items: purged(
    'the proposals, left-out details and typed edits made from those ideas: purgeCocreation (those made from other ideas stay)',
  ),
  web_cocreation_adoptions: shell(
    "the owner's adoption receipt: a submission id, a cast group and the staff member; no player content",
  ),
  // ---- account, login, allowances and points ----
  web_player_logins: purged('the email login (address + password hash): purgePlayerLogins'),
  web_email_challenges: purged('email codes of the principal and of its address: purgePlayerLogins'),
  web_signup_bonus: purged('the signup bonus entitlement: purgePlayerLogins'),
  web_points_balance: purged('points: purgePlayerLogins'),
  web_points_events: purged('points history: purgePlayerLogins'),
  web_points_policy: purged('points refill: purgePlayerLogins'),
  web_player_model: purged('the model choice: purgePlayerLogins'),
  web_entitlements: purged('invite allowances: purgePlayerLogins'),
  web_entitlement_refills: purged('invite allowance refills: purgePlayerLogins'),
  web_entitlement_redemptions: purged('invite code redemptions: purgePlayerLogins'),
  web_player_numbers: purged('the 玩家编号: purgePlayerLogins'),
  web_review_codes: purged('the chat-review code: purgePlayerLogins'),
  web_review_notice: purged('the chat-review banner mark: purgePlayerLogins'),
  web_invite_redemptions: purged('legacy invite redemptions: purgeLegacyInvites'),
  web_invite_credentials: purged('legacy invite credentials (secret digests): purgeLegacyInvites'),
  web_invite_credential_receipts: purged('legacy invite receipts (sealed): purgeLegacyInvites'),
  web_invite_identity_receipts: purged('legacy invite receipts (sealed): purgeLegacyInvites'),
  // ---- shells: ids, enums, times, counters, digests; never content ----
  worlds: shell("the world row: id, owner id, time zone, policy '{}'"),
  world_characters: shell("which characters the world has, relationship reset to 'new'"),
  conversations: shell('ids and kind'),
  participants: shell('ids'),
  contacts: shell('ids; state_json reset to an empty session'),
  web_principals: shell('the principal: ids, kind and trial counters'),
  web_operations: shell('the reply: ids, status, times; input message id NULL, payload hash replaced'),
  web_external_attempts: shell('provider call: ids, state, times; receipts replaced by digests'),
  web_provider_attempts: shell('provider call ledger: money held and charged (an UNKNOWN call stays held)'),
  web_operation_metrics: shell('timings and counters per reply'),
  web_reply_ends: shell('why a reply ended: a fixed code, a stage, a provider name, times and counters; no content'),
  web_attempt_rejections: shell('rejection counters per call'),
  web_operation_models: shell('model chosen and points charged per reply (enums and numbers)'),
  web_group_replies: shell(
    'which replies make up a group turn and the price multiplier it was charged at (ids and a number)',
  ),
  web_provider_backups: shell('which backup model a reply used (enums)'),
  web_operation_user_types: shell('the user type frozen per reply (an enum)'),
  web_operation_review_models: shell('the review model frozen per reply (an enum)'),
  web_free_operations: shell("'trial_extra' rows keep the keyed IP hash like the IP quota; 'bonus' rows are deleted"),
  web_guest_retention: shell('the purge state of the principal (purging / purged / held)'),
  web_retention_file_cleanup: shell('which audio files were erased: media ids, sizes and hashes'),
  cf_web_audio_objects: shell('R2 object intents: ids and erase times (the objects themselves are erased)'),
  web_character_deletion_scopes: shell('the record that a character deletion cleared this world: ids and times'),
  web_conversation_deletions: shell(
    "the record that the owner deleted one of the world's conversations: ids and times (its audio erase uses it)",
  ),
  web_sessions: shell('sessions: a token digest and times, revoked at the start of the purge'),
  web_invite_grants: shell('a legacy invite grant, REVOKED: ids and times, so the code is not reusable'),
  web_accounts: shell('legacy account table; the purge refuses an account principal outright'),
  // ---- transient fences ----
  web_character_purge_gate: { fate: 'transient', why: "a character deletion's in-transaction fence" },
  web_conversation_purge_gate: { fate: 'transient', why: "a conversation deletion's in-transaction fence" },
  web_retention_purge_gate: {
    fate: 'transient',
    why: "the purge's own fence: written after the source audit, deleted before the end",
  },
  // ---- anonymous, kept by design ----
  web_bonus_emails: anonymous(
    'an HMAC of an address that got the signup bonus, so a deleted address cannot get it twice',
  ),
  web_closed_accounts: anonymous(
    '已关闭账号: a 玩家编号, a review code and two times; no other column (asserted by the audit)',
  ),
  web_ip_windows: anonymous('keyed IP hash trial windows; a purge must not reset an IP'),
  web_ip_lifetime_quota: anonymous('keyed IP hash lifetime trial quota; a purge must not reset an IP'),
  web_signup_ip_daily: anonymous('keyed IP hash signup counts per day'),
  web_invite_attempt_windows: anonymous('keyed IP hash code-attempt throttle'),
  web_local_guest_budget: anonymous('keyed IP hash guest budget (local mode)'),
  web_reply_hours: anonymous(
    'counts of reply ends and Worker events per UTC hour: kind, code, stage, counts, durations; no id',
  ),
  web_scheduler_state: anonymous('one fairness pointer (the last principal served), overwritten by the next reply'),
  web_broadcast_images: anonymous(
    "the owner's own 广播 images (caption, size, digest, staff id); the R2 object is deleted once no player's message refers to it",
  ),
  web_natural_writer_setting: anonymous(
    "the owner's one on/off row for 自然度新版: the staff member who set it and a time; no player data, no content",
  ),
  web_group_settings: anonymous(
    "the owner's one row of group chat numbers: the staff member who set it and a time; no player data, no content",
  ),
  web_admin_members: anonymous("the owner's staff accounts: staff email, not player data"),
  web_admin_challenges: anonymous("the owner's staff login codes: staff email, not player data"),
  // ---- the pre-web prototype: never written now; the audit refuses a purge while one holds a row of the world ----
  api_devices: legacy,
  pairing_invites: legacy,
  web_identity_receipts: legacy,
  autonomy_days: legacy,
  batches: legacy,
  character_association_versions: legacy,
  conversation_reads: legacy,
  dialogue_deliveries: legacy,
  group_conversations: legacy,
  group_creation_receipts: legacy,
  group_job_reads: legacy,
  group_message_knowledge: legacy,
  group_message_routes: legacy,
  media: legacy,
  message_feedback: legacy,
  moment_audience_group_members: legacy,
  moment_audience_group_receipts: legacy,
  moment_audience_groups: legacy,
  moment_post_days: legacy,
  moment_post_drafts: legacy,
  moment_post_setting_requests: legacy,
  moment_post_settings: legacy,
  moment_requests: legacy,
  moment_threads: legacy,
  player_characters: legacy,
  playtest_resets: legacy,
  proactive_intents: legacy,
  proactive_topics: legacy,
  relationship_test_versions: legacy,
  response_fallbacks: legacy,
  retired_proactive_usage: legacy,
  retired_sync_cursors: legacy,
  speech_retry_receipts: legacy,
  speech_tasks: legacy,
  text_attempts: legacy,
  text_retry_state: legacy,
  world_setup_receipts: legacy,
};

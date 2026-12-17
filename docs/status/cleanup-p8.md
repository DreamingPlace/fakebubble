# Cleanup P8: one runtime-step helper, exact guards

P8a (the helper) and P8b (the guards) are described in order below.

## P8a: one runtime-step helper

No DDL string, digest input, marker table name or row, STOP code, migration file, `expected-migrations` input or retention-plan fate
changed (inline 56 + R2 56, last step 131, sha256 `a6f581dd…990a`). Each engine keeps its own upgrade policy: a versioned step
(`installWriterSetting`, v1 → v3) stays one-way.

## What changed

Before, every runtime-step engine computed its own sha256 digest and verified its own marker row. Now
`apps/server/platform/runtime-step-schema.ts` holds that once:

- `defineStep({ marker, markerDdl, stop, statements, digestOf? })` declares a step: its DDL, its marker table and its STOP code. The
  digest is the sha256 of the statements joined by `;\n` (the form every engine used); `digestOf` names the list when the digest also
  covers statements the step runs another way (triggers, a rebuild). The names the step creates are read from its own DDL.
- `applyStep(store, step, hooks)` installs it in one transaction: guard, statements, marker DDL, marker row; then it verifies the
  marker (one row, version 1, the digest) and, where the engine asked, the stored statements. Hooks carry what only one engine does:
  the pre-marker guard (`foreign`), a custom create (`create`: the material rebuild, the seeds, the budget backfill), and a check
  that runs on every start (`verified`: trigger counts, family name lists).
- `stepDigest`, `stepInstalled` and `verifyVersions` are the parts the two engines that cannot use `applyStep` share
  (`installWriterSetting`, `installWebCharacterCatalog`); `installWebCharacterDeletion` builds its step per call because its digest
  depends on the store.
- Each engine exports its step as `X_SCHEMA` and `RuntimeStep.schema` lists it in the registry (`WEB_RUNTIME_STEPS`,
  `BUDGET_RUNTIME_STEPS`), so a later change can walk every declared step.

The copies of the digest and marker code are gone from the engine files; a unit test scans the engine files and fails if one comes back.

## Normalisations (behaviour on a database the engines created is unchanged)

1. DDL always runs through `store.run`; thirteen engines used `store.all`.
2. The marker-installed check is `type='table' AND name=?` in every engine.
3. The marker version is checked as 1 in every engine. Eight engines used to ignore it; all eight markers carry `CHECK(version=1)`,
   so the check cannot fail on a database they made.
4. Seeds and backfills (review model, cost 66b, budget totals) run before the marker row, inside the same transaction. The final
   rows and the `sqlite_master` order are the same.
5. The marker rows are sorted in JavaScript, not by `ORDER BY version`: a foreign table with the marker's name and no `version`
   column now raises the STOP code instead of an SQL error.
6. The budget totals engine runs the shared helper through an adapter whose transaction is the object's own `transactionSync`.

## Proof

- `tests/web/integration/migrations/web-runtime-step-digests.integration.test.ts` pins the digest array of all 37 marker tables to
  the constants on origin/main.
- `tests/web/fixtures/runtime-steps-golden.json` is unchanged, and `web-runtime-steps-golden.integration.test.ts` passes.
- A dump of `sqlite_master` (type, name, sql, in order) and every marker row, for a fresh database and an AE-shaped one, BYOK off
  and on, and again after a second start, is byte-identical on origin/main and on this branch (`cmp`).
- `tests/web/unit/migrations/web-runtime-step-schema.test.ts`: the helper's behaviour, the query shapes it uses (the Cloudflare
  store answers only some `sqlite_master` shapes from its in-memory copy), marker damage cases, rollback, and the budget digest.

## Not changed

- `installWebAdminActions` has no marker and no digest (only `IF NOT EXISTS`); `installMissingDeepSeekPrices` is price rows.
- The pre-marker guards were still the GLOB / IN patterns each engine had: P8b replaces them with exact names.

## P8b: exact guards

The one behaviour change. Before, most steps stopped a fresh install when ANY object matched a family prefix (`name GLOB 'web_xxx_*'`) and
counted their own triggers the same way after the marker. A prefix matches the objects of other steps: `web_character_*` matched 30
objects of five steps, `web_admin_*` matched `web_admin_actions`, which another step creates. They passed only because of install order, and
the cost was a start stopped on a database that has run for months (`web_turn*` and `web_turnstile_counts`).

Now:

- `applyStep` guards a fresh install with the step's own names, exactly: every table, index and trigger its DDL creates (read from the DDL
  by `defineStep`), asked as one `SELECT name,sql FROM sqlite_master WHERE name IN (…)` that the Cloudflare store answers from memory.
  An object of another step with the same prefix is not the step's business; a real leftover of the step's own names still stops the start
  with the step's STOP code.
- `replaces` names an object the step rebuilds over an existing one (the material step replaces `web_provider_voice_bindings_no_update`):
  the guard leaves it out. `unguarded` is the review-model step only, whose statements are all `IF NOT EXISTS`.
- `present` replaces the family counts after the marker (trigger counts, family name lists, the BYOK table count): every start verifies that
  each object the step creates is there, and ignores the rest of the family.
- The writer setting guards `web_writer_setting` and `web_writer_schema`; the character catalog guards the objects of its three stages and its
  marker (the welcome lines are guarded by their own step).
- The registry no longer has an order that guards depend on; what remains is a foreign key or a rebuilt trigger that needs an earlier step
  (conversation deletion after character deletion, owner ops after the previews, rehearsal erase after the rehearsal tables).
- `runtime-step-engine-files` goes from 25 to 0.

Every step whose guard changed, the pattern it had, and the names it guards now (the names of the DDL, markers included):

| step | old guard | exact names |
| --- | --- | --- |
| `installWebByok` | GLOB 'web_byok_*' (guard and table count = 6) | 9: `web_byok_keys`, `web_byok_keys_principal`, `web_byok_selection`, `web_byok_operations`, `web_byok_operations_scope`, `web_byok_requests`, `web_byok_voice_days`, `web_byok_counts`, `web_byok_schema` |
| `installWebByok` | GLOB 'web_byok_*' (guard and table count = 6) | 2: `web_model_refusals`, `web_model_refusal_schema` |
| `installWebTurns` | GLOB 'web_turn_*' (guard and trigger count = 1) | 6: `web_turn_bubbles`, `web_turn_bubbles_scope`, `web_turn_bubbles_operation`, `web_turn_bubbles_character`, `web_turn_bubbles_fixed`, `web_turn_schema` |
| `installWebFeedback` | GLOB 'web_feedback*' (guard and trigger count = 1) | 7: `web_feedback`, `web_feedback_scope`, `web_feedback_character`, `web_feedback_time`, `web_feedback_requests`, `web_feedback_requests_fixed`, `web_feedback_schema` |
| `installWebAdminSchema` | GLOB 'web_admin_*' | 8: `web_admin_members`, `web_admin_one_owner`, `web_admin_session_members`, `web_admin_grant_members`, `web_admin_challenges`, `web_admin_rates`, `web_admin_audit`, `web_admin_schema` |
| `installWebUnknownCalls` | GLOB 'web_unknown_*' | 5: `web_unknown_codes`, `web_unknown_resolutions`, `web_unknown_resolutions_no_update`, `web_unknown_resolutions_no_delete`, `web_unknown_calls_schema` |
| `installMemeStore` | GLOB 'web_meme_*' (guard and, after the marker, the family list) | 2: `web_meme_switch`, `web_meme_schema` |
| `installMemeLibrary` | GLOB 'web_memelib_*' (guard and, after the marker, the family list) | 6: `web_memelib_entry`, `web_memelib_override`, `web_memelib_deleted`, `web_memelib_queue`, `web_memelib_dismissed`, `web_memelib_schema` |
| `installCastDocs` | GLOB 'web_cast_doc*' (guard and, after the marker, the family list) | 3: `web_cast_docs`, `web_cast_docs_schema`, `web_cast_docs_no_update` |
| `installWebCharacterMaterials` | GLOB 'web_character_material*' OR 'web_character_voice_history' | 17: `web_character_materials`, `web_character_material_assets`, `web_character_material_approvals`, `web_character_material_promotions`, `web_character_voice_history`, `web_character_materials_update`, `web_character_materials_delete`, `web_character_material_assets_update`, `web_character_material_assets_delete`, `web_character_material_approvals_update`, `web_character_material_approvals_delete`, `web_character_material_promotions_update`, `web_character_material_promotions_delete`, `web_character_voice_history_update`, `web_character_voice_history_delete`, `web_provider_voice_bindings_no_update`, `web_character_material_schema` |
| `installWebConversationDeletion` | IN ('web_conversation_purge_gate','web_conversation_deletions') | 3: `web_conversation_purge_gate`, `web_conversation_deletions`, `web_conversation_deletion_schema` |
| `installWebAvatars` | IN ('web_character_avatars','web_character_avatars_id') | 3: `web_character_avatars`, `web_character_avatars_id`, `web_avatar_schema` |
| `installWebBroadcast` | GLOB 'web_broadcast*' (guard and trigger count = 4) | 15: `web_broadcasts`, `web_broadcasts_due`, `web_broadcast_requests`, `web_broadcast_characters`, `web_broadcast_takes`, `web_broadcast_recipients`, `web_broadcast_recipients_principal`, `web_broadcast_messages`, `web_broadcast_messages_scope`, `web_broadcast_messages_character`, `web_broadcasts_identity`, `web_broadcasts_sent_fixed`, `web_broadcasts_retain`, `web_broadcast_messages_fixed`, `web_broadcast_schema` |
| `installWebShare` | GLOB 'web_share*' (guard and trigger count = 2) | 10: `web_shares`, `web_shares_scope`, `web_shares_character`, `web_shares_expiry`, `web_share_requests`, `web_share_requests_token`, `web_share_counts`, `web_shares_fixed`, `web_share_requests_fixed`, `web_share_schema` |
| `installWebClipTakes` | GLOB 'web_clip_*' | 8: `web_clip_takes`, `web_clip_takes_slot`, `web_clip_choices`, `web_clip_migrated`, `web_clip_direction_calls`, `web_clip_direction_calls_retain`, `web_clip_direction_calls_final`, `web_clip_takes_schema` |
| `installProfileImport` | GLOB 'web_profile_*' | 3: `web_profile_codes`, `web_profile_checklist`, `web_profile_schema` |
| `installWebAvailability` | IN ('web_availability_requests','web_admin_character_order') | 3: `web_availability_requests`, `web_admin_character_order`, `web_availability_schema` |
| `installCocreationMarks` | GLOB 'web_cocreation_item_marks*' OR 'web_cocreation_marks_*' | 2: `web_cocreation_item_marks`, `web_cocreation_marks_schema` |
| `installCocreationRelations` | GLOB 'web_cocreation_relation*' / 'members*' / 'ratings*' / 'adoptions*' / 'tidy_*' | 16: `web_cocreation_relations`, `web_cocreation_members`, `web_cocreation_ratings`, `web_cocreation_ratings_pair`, `web_cocreation_members_character`, `web_cocreation_adoptions`, `web_cocreation_tidy_calls`, `web_cocreation_relations_request`, `web_cocreation_members_immutable`, `web_cocreation_ratings_immutable`, `web_cocreation_adoptions_immutable`, `web_cocreation_adoptions_retain`, `web_cocreation_tidy_identity`, `web_cocreation_tidy_known`, `web_cocreation_tidy_retain`, `web_cocreation_relation_schema` |
| `installCocreationWordings` | GLOB 'web_cocreation_wording*' OR 'web_cocreation_answer_wording*' | 10: `web_cocreation_wordings`, `web_cocreation_wordings_pool`, `web_cocreation_answer_wordings`, `web_cocreation_wording_calls`, `web_cocreation_wordings_identity`, `web_cocreation_answer_wordings_immutable`, `web_cocreation_wording_calls_identity`, `web_cocreation_wording_calls_known`, `web_cocreation_wording_calls_retain`, `web_cocreation_wording_schema` |
| `installCocreationWorldbg` | GLOB 'web_cocreation_worldbg_*' | 5: `web_cocreation_worldbg_items`, `web_cocreation_worldbg_day`, `web_cocreation_worldbg_inbox`, `web_cocreation_worldbg_request`, `web_cocreation_worldbg_schema` |
| `installWebCharacterPreviews` | GLOB 'web_character_preview_*' | 9: `web_character_preview_jobs`, `web_character_preview_attempts`, `web_character_preview_jobs_identity`, `web_character_preview_request`, `web_character_preview_attempt_identity`, `web_character_preview_known`, `web_character_preview_jobs_retain`, `web_character_preview_attempts_retain`, `web_character_preview_schema` |
| `installWebOwnerOps` | IN (its four tables) | 5: `web_owner_requests`, `web_owner_settings`, `web_closed_accounts`, `web_preview_erased`, `web_owner_ops_schema` |
| `installRehearsal` | GLOB 'web_rehearsal_*' | 18: `web_rehearsal_scripts`, `web_rehearsal_phrases`, `web_rehearsal_requests`, `web_rehearsal_runs`, `web_rehearsal_runs_character`, `web_rehearsal_turns`, `web_rehearsal_items`, `web_rehearsal_units`, `web_rehearsal_units_status`, `web_rehearsal_calls`, `web_rehearsal_call_identity`, `web_rehearsal_call_known`, `web_rehearsal_call_retain`, `web_rehearsal_run_immutable`, `web_rehearsal_unit_request`, `web_rehearsal_unit_frozen`, `web_rehearsal_turn_text`, `web_rehearsal_schema` |
| `installRehearsalErase` | = 'web_rehearsal_erased' | 2: `web_rehearsal_erased`, `web_rehearsal_erase_schema` |
| `installReviewCompare` | GLOB 'web_review_compare_*' | 10: `web_review_compare_runs`, `web_review_compare_cases`, `web_review_compare_cases_status`, `web_review_compare_attempts`, `web_review_compare_attempt_identity`, `web_review_compare_attempt_known`, `web_review_compare_attempt_retain`, `web_review_compare_case_request`, `web_review_compare_marks`, `web_review_compare_schema` |
| `installWebAdminSpeech` | GLOB 'web_speech_admin_*' (guard and trigger count = 4) | 7: `web_speech_admin_calls`, `web_speech_admin_audio`, `web_speech_admin_calls_identity`, `web_speech_admin_calls_final`, `web_speech_admin_calls_retain`, `web_speech_admin_audio_fixed`, `web_speech_admin_schema` |

Unchanged and listed for completeness: `installReviewModelSchema` (unguarded, `IF NOT EXISTS`); the cost 66, cost 66b, reply-ends, cast-history and
chat-reset steps already guarded their exact names.

Proof, besides the P8a proofs (golden file unchanged, digests pinned, `sqlite_master` and marker rows byte-identical on a fresh and a
production-shaped database, every existing STOP assertion):

- `web-runtime-steps.test.ts`: a table with every step's family prefix (`web_turn_zz_other_step` and so on, one per marker of a reference
  start) does not stop a start or the next one; on the P8a code the same test stops with `WEB_BYOK_SCHEMA_MISMATCH`. Each declared step's own
  leftover table (and the writer's, the catalog's, the welcome lines' and the character deletion's) stops the start with that step's STOP code.
- `web-runtime-step-names.test.ts`: no server code asks `sqlite_master` for a family by a name prefix.

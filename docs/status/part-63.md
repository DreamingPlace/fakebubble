# Part 63 — BYOK: players bring their own API key

> Superseded in part by part-63b.md (model choice, review model, voice cap, configuration).

Branch `part-63`. Design board (artifact published in the session, not a branch): https://claude.ai/artifact/EqUxSoCCADnVDkmMb5hYP5. No migration: `expected-migrations` is byte-identical (nothing under `apps/server/web-migrations/` changed). No prompt, policy or pinned hash changed.

## What it is
Optional. A signed-up player with a working key gets unlimited text replies and pays no points; everyone else is unchanged. One key is enough. Providers come from the provider registry (`packages/contracts/provider-registry.ts`, `byok: true` entries). DeepSeek, Gemini and Grok use the `chat` wire (their model list is read from the key); Claude and GPT are Part 64's `adapter` wire, taken from its own `BYOK_PROVIDER_IDS`, and use its adapters with the generation Worker's configured model ids only (`ANTHROPIC_MODEL_*`, `OPENAI_MODEL_*`): those ids are the key's models and the review id is the check model; a provider with no configured ids is not offered. **One key mechanism:** a player's key reaches the generator only as `ByokCall` (the 7th argument of `generateAcceptedStages` / `generateAcceptedReviewFromKnownDraft`); Part 64's separate `byokKeys` argument was merged into it. The owner's test key (多轮预演) is unchanged.

## New tables, runtime step, STOP code
- Runtime step `installWebByok` (`apps/server/byok/web-byok-schema.ts`), digest-checked, idempotent. Tables: `web_byok_schema`, `web_byok_keys`, `web_byok_selection`, `web_byok_operations`, `web_byok_requests`, `web_byok_voice_days`, `web_byok_counts`.
- STOP code **`WEB_BYOK_SCHEMA_MISMATCH`**: a drifted digest, a missing table of the six, or one of its own tables left without the ledger row (the count of six and the `web_byok_*` match are from before cleanup P8).
- (As built then; since [cleanup P8](cleanup-p8.md) the guard is the step's own names, exactly.) The guard is `name GLOB 'web_byok_*'` and matches no other step's names (`web-byok-63.test.ts` pins it both ways: names such as `web_byokish`, `web_byok`, `web_share_byok_x` do not trip it).

## New variables (business object)
`BYOK_ENABLED` (default off), `BYOK_VOICE_DAILY_CAP` (default 30, resets 00:00 UTC+8), `BYOK_CHECK_MODELS` (`provider=model,...`; the check model of the chat providers; Claude / GPT use their configured review id). See docs/DEPLOYMENT.md.

## Security as built
- Sealed with AES-256-GCM under `HKDF(SEAL_KEY, 'byok-key-v1')`; AAD = row id + provider (a sealed value cannot be moved to another row or provider).
- Only `WebByok` reads or writes `web_byok_*`. The generation call receives the key as part of one plain-data job (`WebTextJob.byok`), builds a generator with NO owner keys for that call and drops it. The key is never in a log line, error, export, admin answer, telemetry or receipt: a thrown probe error text is dropped, not kept (test: the key and any 20-character piece of it appear nowhere in views, counts, errors, console output or any table).
- Shown only as the last four characters. Test call on save (list models, then one request with `max_tokens` 1); a failing key is not saved. Delete is a hard delete, immediate; account deletion and the retention purges delete keys, selection, requests, voice days and frozen operations.
- ONE terms line on the key screen. Signed-up accounts only: a plain guest has no state, cannot save and `peek` is null.

## The budget exception, as built
"Budget is reserved before every provider call" has ONE deliberate exception: the TEXT calls of a reply written on a player's own key (draft and check).
- They are recorded in the ledger under the bookkeeping provider `byok`: ONE micro held per attempt (a bookkeeping unit, not money), charged 0, with its own text slot pool in `web_external_budgets` (capacity = `MAX_TEXT_RUNNING`). The shared budget Worker is never asked about them (`byokOp` skips `begin`/`settle`).
- They still take a text slot (the stage queue and the `byok` pool), go through the same dispatch, and follow the UNKNOWN rule: a call whose outcome is unknown is never retried, its hold is never released, its slot is freed.
- **Voice reserves in the owner's budget exactly as today.**
- A failing key (invalid, no balance, rate limit, region): no fallback to the owner's models, no backup row, no points. The reply fails with the normal failure state; the key screen marks the key 不可用 with one plain sentence.
- Past `BYOK_VOICE_DAILY_CAP` voiced replies today (UTC+8) the reply is published as text: the existing voice-to-text path (`fallback_reason='audio_wait'`, re-using the metrics CHECK; no audio call, no voice reservation, no note).

## What the admin sees
Counts only, in 系统状态 (`byok` extra of the status view): players per provider holding a key, the voice cap, and voice-cap hits per day. No id, email, nickname, key material or message. Admin files touched: `apps/server/admin/web-system-admin.ts`, `apps/server/admin/web-system-status.ts`, `packages/contracts/web-system.ts`, `apps/player-web/src/services/account-admin-api.ts`, `apps/player-web/src/features/admin/system-view.ts`. The rows reuse the existing key/value panel and are labels and values only (ADMIN_LAYOUT / ADMIN_COPY: no explanatory text).

## Tests
- `tests/web/unit/web-byok-63.test.ts`: schema/guard both ways, sealing round trip and tamper, key-appears-nowhere scan, failed test not saved, idempotent save, delete, guests, account deletion, model must be listed by the key, 不可用 reasons, voice cap and UTC+8 reset, admin counts.
- `tests/web/integration/byok/web-byok-63.integration.test.ts` (real runner, generator job, ledger): player key and provider on both stages with the check model named per provider; no owner text reservation (the budget mirror was never asked); text slot held and freed; voice reserves on the owner's Fish budget; a failing key → no fallback, no backup, no points, key marked 不可用; UNKNOWN never retried and the slot freed; a deleted key fails closed; past the cap, text only.
- Browser: `pnpm check:web:part-63` (`scripts/check-web-part-63-browser.ts`): phone viewport, guest sees nothing, refused key not saved, saved key shown as last four with its models, a reply carries that key, the key is nowhere in DOM/storage, a refused reply → 不可用, delete.
- Fixture edits (not tests): `tests/web/fixtures/model-choice.ts` records the Authorization header and can run the single-call path; `scripts/console-fixture-24b6.ts` takes a `byok` option.

## Design
Board: artifact (key screen, saved/不可用/delete, model picker groups with the models the key lists, voice cap with no text). Impeccable is not installed here, so critique / audit / polish were done by hand on screenshots. The key screen has exactly one explanatory line (the terms line); everything else is a label, a state or a button; the 不可用 reason is one plain sentence from `byok-sentences.ts` (the player-side error-sentences pattern); inputs are 16 px; the sheet reuses the `.mp-*` / `.acct-*` frame.

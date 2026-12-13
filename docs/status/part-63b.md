# Part 63b: BYOK, the player picks the model

Supersedes the model, review, voice-cap and configuration statements in part-63.md and part-64.md (those files are history).

## Rules
- The player chooses the model, one per key, changeable any time. After a key is saved and tested, the provider's own model list is fetched with the key and shown; only chat-capable models appear. The list is never stored; it is fetched again at save, on the models screen and on select.
- The second check (review) runs on the same model on the same key.
- Voice has no daily cap and stays on the owner's Fish account.
- Points: text on an own key is 0. Voice costs the normal voice price (+2). A player short on points gets the reply text-only: no error, no charge. The decision is made at admission and frozen into the operation.
- `BYOK_ENABLED` is the only switch.

## Listing and filtering (packages/contracts/provider-registry.ts)
All keep only ids that are not in the common non-chat set (embedding, image, audio, tts, transcribe, whisper, moderation, realtime). At most 200 per key.
- DeepSeek: `GET /models`, Bearer. `deepseek-*`.
- OpenAI: `GET /v1/models`, Bearer. Include gpt-*, o-series, chatgpt-*; exclude instruct, davinci, babbage, codex, computer-use, deep-research, search, oss.
- Anthropic: `GET /v1/models?limit=1000`, `x-api-key`. All `claude-*`.
- xAI: `GET /v1/models`, Bearer. `grok-*`.
- Gemini: native `GET /v1beta/models`, `x-goog-api-key`. `gemini-*`; requires `generateContent` in supportedGenerationMethods; the `models/` prefix is dropped.

## Arbitrary models
Request shape adapts per model family, otherwise the model reports 不可用 with a plain reason. A rejecting model (400/403/404/405/413/415/422 on the player's key) fails that reply once as `BYOK_MODEL_REJECTED`: known, zero charge, no points, no fallback to owner models, never looped; the selection is marked refused until another model is chosen. A timeout is UNKNOWN: never retried, reservation never released. The writer prompt is unchanged; the hidden plan 【读到】【目的】【回复】 is always stripped. Usage prices are informational; an unknown model shows an unknown price and blocks nothing.

## Prices used
Text 10/20/25 by model (deepseek/gemini/xai) on the owner's keys, 0 on an own key. Voice +2. A voice-only charge writes a `web_operation_models` row (chosen = house default, points_charged = voice) and a spend event; reconcile refunds it on no reply / no voice.

## Removed
`BYOK_CHECK_MODELS`, `BYOK_VOICE_DAILY_CAP`, `ANTHROPIC_MODEL_FAST/STRONG/REVIEW`, `OPENAI_MODEL_FAST/STRONG/REVIEW`, the configured-model allow-list, and everything that read or wrote the stored model list, the check model, the voice-day counts and the cap-hit counts (code, UI, admin counts). Their columns and the `web_byok_voice_days` table stay in the stored shape, unused (see below).

## Schema (no migration, nothing destructive)
The `web_byok_*` runtime step is unchanged: same statements, same digest (`b5b81cc5…`), same marker, same STOP code `WEB_BYOK_SCHEMA_MISMATCH`. Its columns models_json / models_at / check_model / voice_decided, the `web_byok_voice_days` table and the `cap_hit` count name are no longer used: new rows carry `'[]'`, 0, the chosen model and 1, and the retention plan still covers the table.
One additive step is new: `web_model_refusals(key_id, model, created_at)` with its marker `web_model_refusal_schema`, installed inside `installWebByok`'s transaction, its own digest and STOP code `WEB_MODEL_REFUSAL_SCHEMA_MISMATCH`, guarded on the two exact names (they do not start with `web_byok_`, so the earlier build's count of `web_byok_*` tables is not disturbed). A row means the provider rejected our request on that model for that key; choosing a model again, a clean reply, or deleting the key removes it. It is in the retention plan and is purged with the world.
Both directions start: a database the earlier build made starts under this build (rows untouched, the refusal step added), and the earlier build's guard still passes on a database this build has written (tests/web/unit/web-byok-63.test.ts). Rolling back needs no restore. expected-migrations is unchanged.

## 多轮预演
Claude / GPT columns list the models the owner's test key offers and are picked in the rehearsal model picker. Column key: `<provider>@<model>-<v7|v8|v8p|v8m>`. Old `anthropic[-v8..]` keys still read but cannot start.

## Checks changed
- tests/web/unit: web-speech-profile-37b (parsed column carries `byokModel: null`), web-byok-63, web-byok-text-64, web-byok-rehearsal-64, web-byok-models (renamed from web-byok-63-adapters), web-memes-37c1 (parse result now carries `byokModel: null`; the fixed 20-key assertion is replaced by the ordering rule).
- tests/web/integration: web-byok-63, web-byok-rehearsal-64 and their worker fixtures.
- apps/player-web/tests/components/player-chat/byok-63.
- scripts/check-web-part-63-browser.ts (save with a fake provider, pick a model, chat, change model, delete key) and scripts/console-fixture-24b6.ts.
- Assertions on `BYOK_TEST_KEY_VARS` and `REHEARSAL_COLUMN_KEYS` removed with the dead exports.
- New: web-byok-points.integration (text 0, voice price, short on points), web-byok-removed (scan for removed names).

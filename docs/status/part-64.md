# Part 64 — Claude and GPT as text providers (adapters only)

Branch `claude/claude-gpt-text-providers-dqen1r` (asked as `part-64`). No migration: `expected-migrations` untouched. No prompt, policy or pinned hash changed (see "Pins"). No new STOP code. Part 63 (key store, key screen, per-player routing) is built in parallel and is NOT here.

## What was built
- `apps/server/generation/byok-text.ts`: the two adapters. **Anthropic** = Messages API (`POST https://api.anthropic.com/v1/messages`, `x-api-key`, `anthropic-version: 2023-06-01`, forced `tool_choice` for the output tool). **OpenAI** = Responses API (`POST https://api.openai.com/v1/responses`, `Authorization: Bearer`, `store:false`, forced function tool). The adapter builds the provider's own request and rewrites the answer into the Chat Completions envelope the other providers already speak, so tool-call / plain-text parsing, usage split, observation, error mapping and UNKNOWN handling are the existing code unchanged.
- `DeepSeekTextGenerator` (`deepseek.ts`) accepts route entries for `anthropic` / `openai` when the model id is one of the configured ones (else `TEXT_ROUTE_INVALID`, nothing sent). The key is taken **per call**: a 7th argument `byokKeys` on `generateAcceptedStages` / `generateAcceptedReviewFromKnownDraft` (Part 63's sealed store supplies it; tests pass one). No key / malformed key → `MODEL_UNAVAILABLE` (pre-send, not billed). The key lives in one request header only: never in a body, the wire hash, an error, a stage row or a log.
- Per-call limit: the same `callTimeoutMs` (the Worker passes `TEXT_CALL_TIMEOUT_MS`); a hit is `TEXT_REQUEST_TIMEOUT` = UNKNOWN, never retried.
- Error mapping (`text-wire.ts`): 401 → `<P>_AUTH_FAILED`, 402 or "out of credit" (OpenAI 429 `insufficient_quota`; Anthropic 400 "credit balance is too low") → `<P>_BALANCE_REQUIRED`, 429 → `<P>_RATE_LIMITED`; those, with `<P>_REGION_UNSUPPORTED`, are definitely-not-billed (`NOT_BILLED_CODES`). Every 5xx (500/503/529), timeout, reset or unparseable answer is UNKNOWN: never retried, nothing released. `P` = `ANTHROPIC` / `OPENAI`. (503 stays `_OVERLOADED` only for DeepSeek and Gemini, as before.)
- Budget: BYOK text calls on a caller-supplied key are the documented exception to "reserve before every provider call": nothing is reserved from the owner's budget (the generator filters them out of `meter.reserve`). The owner's TEST key (多轮预演, `keySource: 'test'`) still goes through the caller's meter, because the rehearsal ledger records every call; there it holds one micro-unit, released uncharged (see below).

## BYOK-only
`PLAYER_MODEL_IDS` / `PLAYER_MODELS` / `POINTS` / `PROVIDER_PRICES` (the owner-paid list and its budget bounds) are untouched: `anthropic` and `openai` are in `TextProviderId` / `BYOK_PROVIDER_IDS` only. `textRouteFor` cannot produce them. A route entry for them is usable only with a key the caller supplies (or, with `keySource: 'test'`, the Worker's test secret, which only the rehearsal runner sets). Tests assert both are absent from the player list and that a player route without a key sends nothing.

## Config (vars and secrets) — the owner fills these at deploy
Vars on the **generation Worker** (ids only, never validated against a list: a new version = a new value, no code change). A provider is configured only when all three are set:
| Var | Meaning |
|---|---|
| `ANTHROPIC_MODEL_FAST` / `ANTHROPIC_MODEL_STRONG` / `ANTHROPIC_MODEL_REVIEW` | everyday, stronger, and review-check Claude model |
| `OPENAI_MODEL_FAST` / `OPENAI_MODEL_STRONG` / `OPENAI_MODEL_REVIEW` | the same for GPT |

Secrets on the generation Worker (set by the owner himself with `wrangler secret put`, never asked for): `ANTHROPIC_TEST_KEY`, `OPENAI_TEST_KEY`. They are used only by 多轮预演.

## v8 writer
Both follow the plain-text v8 draft with the hidden plan 【读到】【目的】【回复】 (the same pinned `writer.md`; no tool, no schema). `splitWriterOutput` strips it for both; the plan is kept beside the reply (`reply.plan`) for the owner, never in `text`/`bubbles` (tested through the full generator for both providers). **No per-model addendum line was added**: neither needs one in the tests, so `prompts/v8/*` is unchanged and `WRITER_V8_PROMPT_SHA256` does not move. If listening in 多轮预演 shows one is needed, it is a new `prompts/v8/writer-addendum-*.md`, a pin move, and `WRITER_ADDENDA` / `docs` updated then. Sampling: no `temperature` is sent to either (current Claude / GPT reasoning models may reject it; their default is 1.0, the same as Gemini and Grok), so `WRITER_V8_TEMPERATURE` and the protocol fingerprint are unchanged.

## 多轮预演
Claude and GPT are columns (旧 / 新 / 新+档案 / 新+档案+梗, labels `Claude`, `GPT`) **only while the owner's test key is set**. The generation Worker's `modelKeys()` now also answers `rehearsalTest: { anthropic?: <fast model id>, openai?: … }` — present only when BOTH the secret and the three model vars are set (never a key); the business object reads it with `probeModelAvailability` (same fail-closed probe as before, `probeModelKeys` is its unchanged projection) into `store.rehearsalTestModels`. No answer, or no secret → no entry → the library does not list the model and a start naming it is refused (`REHEARSAL_MODEL_UNAVAILABLE`). Like the xAI/Gemini probe it runs only while `PLAYER_MODEL_CHOICE_ENABLED=true` (existing behaviour of `refreshModelKeys`). A column writes with the **fast** model; the reviewer stays the house DeepSeek reviewer.
Ledger: the rehearsal call table needs a price row and `held_micros > 0` (schema unchanged), so a Claude / GPT call row borrows the house reviewer's price row for its foreign key and holds ONE micro-unit that is released with 0 charged; no provider budget, capacity ticket or shared-ledger reservation is touched, and `web_provider_spending` gets no `anthropic`/`openai` row (asserted in the workerd integration test). An UNKNOWN call keeps its (1-unit) hold as before.

## Prices
`model-list-prices.ts`: `anthropic:*` and `openai:*` are provider-wide LIST prices (a model id listed exactly still wins), so `pnpm usage:report` and the rehearsal estimate stay complete for any configured id. They are informational estimates at the dearer end (Anthropic $5 / $0.50 cached / $25, OpenAI $2.50 / $0.25 / $15 per million tokens) and **could not be verified against the providers' price pages from this environment: check them at deploy.** They are not budget bounds (`PROVIDER_PRICES` untouched).

## Pins / protocol
Nothing moved: `WRITER_V8_PROMPT_SHA256`, the v7/v8 policy hashes, `writerProtocolFingerprint`, `prompts/`, migrations, `expected-migrations`. `TextProviderId`, `TextGenerationResult.provider` and the rehearsal `Call.provider` widened by the two ids; `ModelRef` gained optional `keySource`.

## Tests
- `tests/web/unit/byok/web-byok-text-64.test.ts`: request/response shape per provider (fake fetch), usage split, hidden plan stripped and stored for both, error mapping (401, 402, credit-out, 429, 5xx, 529, 400), timeout → UNKNOWN never retried (exactly one send), malformed answers, no reservation / no key / unconfigured model sends nothing, key never in errors / logs / stage record (a provider that echoes the key included), BYOK-only (not in the player list), config var parsing, prices.
- `tests/web/unit/byok/web-byok-rehearsal-64.test.ts`: column only with the secret (Worker answer, probe fails closed, library, refusal), keys and labels.
- `tests/web/integration/byok/web-byok-rehearsal-64.integration.test.ts` (workerd): with the Claude test key the column appears, 旧 and 新 run through business → generation on that key (header only), nothing held or spent on any provider budget; GPT has no key → no column, start refused.
- No existing test was edited. `tests/web/fixtures/cloudflare-http-worker.ts` gained one additive, default-off flag (`fixtureRehearsal.byok`); `config/dead-exports-allowlist.json` one entry (`probeModelKeys`, reason inside).

## For Part 63 (merge notes)
Per-player routing should call `generateAcceptedStages(..., route, byokKeys)` with route entries `{provider, model}` (model one of the three configured ids; no `keySource`), pass the player's unsealed key in `byokKeys` for that call only, and not reserve for those stages. The business-side `meter` (`web-provider-runner.ts`) still refuses providers other than deepseek/xai/gemini (`WEB_PROVIDER_STAGE_INVALID`): Part 63 decides how its ledger records a BYOK attempt. Not done here: key storage, key screen, player routing, the generation RPC field that carries a player's key.

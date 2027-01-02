# Provider notes: Fish Audio

## Fish Audio Drama 3 (verified 2026-10-16)

Every statement below was read on the pages linked next to it on 2026-10-16. Where a page is silent, this file says so
instead of guessing. Re-verify before changing any spelling in `workers/audio/fish.ts`: a wrong `model` value does not
fail, it silently serves s2.1-pro.

### Model header

- **The value is `drama-3`.** [Drama 3](https://docs.fish.audio/features/text-to-speech/drama-3): "set the `model`
  header to `drama-3`" on the existing `POST /v1/tts`; the page never uses the word "preview". The
  [TTS API reference](https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech) lists the `model` enum as
  `s1`, `s2-pro`, `s2.1-pro`, `s2.1-pro-free`, `drama-3` (default `s2.1-pro`) and says: "If omitted or set to an
  unrecognized value, the request falls back to `s2.1-pro`." The
  [launch post](https://fish.audio/blog/fish-audio-drama-3/) also names `drama-3`.
- **`drama-3-preview` is NOT accepted anywhere in the code.** It appears only in secondary coverage (kie.ai, Unite.AI) and
  as the Artificial Analysis leaderboard label "Fish Audio Drama 3 Preview"; none of the Fish pages above use it. The
  brief for this change expected `drama-3-preview` in the docs; the current docs say `drama-3`, so `drama-3` is the stored
  and sent value. If Fish ever documents another spelling, change `FishModel` in `packages/contracts/audio.ts` in one
  place and re-run the tests. Only the exact values in `FISH_MODELS` are ever sent, so a misspelling can never fall back silently.
- **`s3-pro` is the default voice model** (Fish docs, checked 2026-12-16; second-hand, unverified in the code): header value
  `s3-pro`, the same `reference_id` voices as s2.1-pro, every TTS model billed per million UTF-8 bytes (s3-pro USD 15,
  drama-3 USD 50, s2.1-pro USD 15). It is sent exactly what s2.1-pro is sent (its expression cues; no Drama 3 sound tags).
  `quality-guard` is not listed for S3 Pro, so it is sent to `s2.1-pro` and `s2-pro` only. Whether S3 Pro should also get the
  inline `[direction]` markup that Drama 3 replies carry is a decision for after listening.
- The [models overview](https://docs.fish.audio/developer-guide/models-pricing/models-overview) does not list Drama 3 yet
  (it lists `s2.1-pro`, `s2.1-pro-free`, `s2-pro`, `s1`).
- Fish's response does not echo the served model, so a silent fallback cannot be detected from the reply. That is why the
  ledger prices Drama 3 at its post-discount list price per byte (below).

### Direction syntax

[Drama 3](https://docs.fish.audio/features/text-to-speech/drama-3): a direction is natural language in square brackets
placed before the words it applies to, in English or any other language, e.g.
`[barely holding it together, forcing a smile] I'm fine. Really. Go on without me.` The server builds every direction
(`dramaExpressions` / `dramaDeliveryCues` in `workers/audio/fish.ts`); the draft model never writes one.

### Closing exclamation marks (every Fish model)

Fish over-projects a short line that ends in 「！」. When the words of a line (closing marks not counted) are 15 characters or
fewer, `speechPayload` sends a closing 「！」/「!」, or several, as 「。」, and 「？！」 as 「？」. Longer lines and the text shown to the
player are unchanged. The bytes reserved and billed are those of the text sent.

### Emoji (every Fish model)

`speechPayload` leaves emoji out of the text and of its direction markup (`packages/contracts/emoji.ts`), so Fish is never sent one;
the text shown to the player keeps them. In a voice reply a line of emoji alone joins the line beside it (`joinUnspoken` in
`writer-v8.ts`). A reply with a bubble that has no words is published as text: no Fish call and no voice reservation.

### Sound tags

Sounds and pauses go in brackets where they should occur. The docs give two examples and **no complete list**:
`[shaky breath]` and `[small laugh]` (the launch post additionally shows `[whispering]` and `[voice breaking]` as
directions). Only those two sound tags are whitelisted (`SOUND_CUES`: `small_laugh`, `shaky_breath`). `sigh`, `gasp`,
`laugh`, `breath` and `pause` appear only in third-party write-ups and are **not** verified; add one to `SOUND_CUES` (and
`dramaSoundTags`) only after hearing it work via `pnpm voice:samples` and finding it in the official docs or Fish
support.

### Paired word-level tags

Wrap only the affected words. Supported: `<whisper>`, `<emphasis>`, `<soft>`, `<fast>`, `<slow>`, `<stress>`,
`<forceful>`. We use exactly one: `<whisper>…</whisper>` around the spoken text for `tender_whisper`. `<`, `>`, `[` and
`]` are rejected in all model and player text (`AUDIO_CONTROL_MARKER_FORBIDDEN`), so only the server can introduce a tag.

### Not used

- **Language tags** (`<french>`, `<spanish>`, …): the docs call them experimental and not guaranteed per voice.
- **Phoneme syntax** (`<|phoneme_start|>…<|phoneme_end|>`) and **multi-speaker tags** (`<|speaker:0|>`).

### Formats and sample rates

The Drama 3 page shows only `"format": "mp3"` and lists no formats or sample rates. The shared TTS reference lists
`format` as `wav`, `pcm`, `mp3`, `opus` and `sample_rate` as "44100 Hz for most formats, 48000 Hz for opus" when null.
We keep sending `format: wav`, `sample_rate: 24000`; the adapter validates the reply as mono 24 kHz WAV and fails closed
otherwise (`UNEXPECTED_AUDIO_FORMAT`). **Whether Drama 3 honours 24 kHz is not documented and must be confirmed with
`pnpm voice:samples` on staging before enabling it.**

### Cloned voices (`reference_id`)

Not explicitly confirmed. The Drama 3 page documents `reference_id` (a string, or an array for multi-speaker) with public
voices, links "Create a voice clone model", and suggests "a voice cloned from a speaker fluent in both languages" for
language switching; the launch post's example also passes a `reference_id`. It never states in so many words that
cloned voices are supported. Treat this as **expected but unverified for our clones**: that is why a character can be
pinned back to s2.1-pro in the admin workbench, and why `pnpm voice:samples` exists.

### Other parameters

`prosody`, `latency`, `chunk_length`, `temperature`, `top_p` and `normalize` are sent unchanged (shared endpoint). The
`quality-guard` feature is documented for the s2 family only, so it is not sent to Drama 3.

### Price

[Launch post](https://fish.audio/blog/fish-audio-drama-3/): "$10 per million characters, 80% off the $50 list price" from
2026-10-13 to 2026-11-12: **USD 10 per million during the launch discount, USD 50 per million after it** (from 2026-11-13).
Fish bills every TTS model per million UTF-8 bytes (checked 2026-12-16), Drama 3 included. The ledger prices a byte, so it
reserves exactly what Fish bills. (The Fish page checked on 2026-12-16 says the discount ended on 2026-12-14, while
`DRAMA3_DISCOUNT_LAST_DAY` is 2026-11-12: unverified, only the usage report's day split depends on it.)

- **Budget ledger: `fish / s3-pro / speech` 15 micro-USD per UTF-8 byte** (`PROVIDER_PRICES`), like `s2.1-pro`. The row is
  installed at the business object's start when the Fish spending row exists (`installMissingPrices`), and by `renew-prices`.

- **Budget ledger (Part 21i): 50 micro-USD per UTF-8 byte** for `fish / drama-3 / speech` (`PROVIDER_PRICES`), the
  post-discount list price. It was 15 (the s2.1 bound), which understated ASCII text 3.3x once the discount ends. It is a new
  effective-dated price row: `renew-prices` appends a NEW VERSION that takes over from the moment it runs (see DEPLOYMENT.md);
  the old 15 row is never edited, and reservations made before that moment keep their old row. s2.1-pro stays 15.
  **Must be run on production before 2026-11-12.**
- **Usage report (`pnpm usage:report`): list price by UTC day of the call**: drama-3 costs 10 micros/byte for days up to and
  including 2026-11-12 and 50 from 2026-11-13 (`speechListMicrosPerByte(model, day)`); s2.1-pro 15.

## How the model is chosen per reply

The owner's switch **语音模型** (a card on 模型与价格, under the price table: two options with their price per million bytes; every administrator sees it, only the owner switches it, one confirmation) is the site model: **S3 Pro** (the default while nothing
is set) or **Drama 3**. It is one row of the runtime-step table `web_voice_model_setting` (no numbered migration), written by
the business object only, with an audit row `voice-model-set` (`before>after`). `FISH_VOICE_MODEL` is retired: no code reads
it, and a worker that still has it set starts as before (the variable can be removed from the deployment). Each voice call
reads the setting once when its attempt starts, and sends, reserves and prices with that one model; a switch made while a
reply is being spoken applies from the next voice call.

A voice binding's stored model decides whether it follows the site model:

| stored `model` | meaning | model sent |
| --- | --- | --- |
| `s2.1-pro` | unpinned (follows the site; the word every binding made before Drama 3 carries) | the site model |
| `pin:s2.1-pro` | pinned back to s2.1-pro | `s2.1-pro` |
| `s3-pro` | explicitly S3 Pro | `s3-pro` |
| `drama-3` | explicitly Drama 3 | `drama-3` |
| `s2-pro` | legacy | `s2-pro` |

In 角色工作台 → 声音 each character has three buttons: 跟随站点, S3 Pro, Drama 3. The choice is kept per character in
`web_voice_model_characters` (a row only while it is not 跟随站点). New clips are made with it. A recorded clip is a fixed
file: one made with another model stays usable, chosen and publishable (only a changed line or Fish voice needs a new one), and
switching a model changes nothing already published. A publication that builds a 素材版本 from the chosen takes binds replies to
the character's setting at that moment, whatever the takes were recorded with: `s3-pro` or `drama-3` when set to one, `s2.1-pro`
(follows the site) for 跟随站点. A colour-only publication keeps the live binding. A restore binds replies the same way, to the
character's setting at that moment. It makes no new 素材版本: it brings back the clips of an existing one as they are, the newest
that was current at or before the restored version, and one published later only when no earlier one is whole.
Voice previews and samples use the model the workbench shows; `pnpm voice:samples` takes the site model unless `--model=` is
given, and a cached sample is per model (its clip id and fingerprint include the model).

A welcome or footer take made in the workbench is recorded with the model in force when it is made (the character's own, else
the site switch) and stays as recorded; the published binding follows the character's setting, not the clips. The local
`scripts/web-provider.ts render-assets` action still renders the clips it fills in as `s2.1-pro`.

## WAV sizes, and a voice call that gives no usable audio (every Fish model)

[Fish's docs](https://docs.fish.audio/developer-guide/compat/capabilities) (checked 2026-12-24): "WAV responses carry a placeholder
header: trust the byte count, not the header", RIFF size 4294967076 (`0xFFFFFF24`) and `data` size 4294967040 (`0xFFFFFF00`), "on
buffered responses and streams alike". `finalizeFishWav` (`workers/audio/wav.ts`) runs once the body is complete. It walks the chunks
to `data`, so other chunks and a longer `fmt ` before it are allowed, and writes the real sizes only over placeholders: RIFF 36 (or
the size of the header alone) with `data` 0, or a RIFF size larger than the body with a `data` size of 0, `0xFFFFFFFF` or
`0xFFFFFF00`. Any other wrong size is a truncated body and stays `INCOMPLETE_WAV`. After placeholder sizes everything to the end of the
body is taken as audio.

A complete answer that is refused (a bad WAV, silence, another sample rate or channel count) is a **known bill**: the call is
recorded as failed with its full charge and is never sent again.

- **A reply** (`apps/server/generation/web-provider-runner.ts`, `apps/server/generation/web-provider-offline.ts` `failAudioToFallback` / `giveUpVoice`, `workers/audio/validation-error.ts` `billedRejection`) is published as text, like one whose 429 retries are used up, and the voice points come back (`no_voice`). Its
  `fallback_reason` is `rate_limited` in both cases: the column's CHECK has no other value for a voice that was called. The attempt's
  receipt tells them apart.
- **Admin speech and takes** (`apps/server/characters/web-admin-speech.ts`) answer `SPEECH_AUDIO_INVALID`.
- **`pnpm voice:samples` and `render-assets`** stop with the code and keep the hold.

Nothing else goes to the text this way. A billed call whose audio we could not store (`WEB_AUDIO_STORAGE_FAILED`), or that timed out or
was aborted before its audio was judged, fails the reply with its bill recorded.

An **UNKNOWN voice call** is never sent again, its money stays held and it is listed in 未确认的调用; the reply is published as text all
the same, and the voice points come back (`no_voice`). This also covers a call still open when the object restarts or its lease runs
out, while the reply is within its deadline. A reply that can no longer publish (past the deadline, cancelled, content gone) ends as
before.

**What is recorded for a refused WAV** (`wav` in the call's `receipt_json`; the two scripts print it with the error, their ledger holds
no receipt text): the body length, the RIFF size, the tag and declared size of each chunk (at most 8), and the offset where `RIFF`
stands again later in the body (`laterRiff`: several WAV pieces joined together). Never audio bytes or text.

# Text providers (Part 21b)

Players choose the model that WRITES their replies: DeepSeek (default), Gemini 3.8 Flash, Grok 4.7. Checked on **2026-10-15** with
the documentation pages below. The fetch tool used summarises pages, so each line says whether it was **confirmed** in the docs or is
**our assumption to confirm on staging** (re-record the fixtures in `tests/web/fixtures/model-choice.ts` from live answers then).

## One adapter shape
All three speak Chat Completions with ONE forced function call (`tool_choice`), exactly like DeepSeek before. The prompt text and the
output tool are identical for every provider; only the envelope (`apps/server/generation/text-wire.ts`) differs. The pinned prompt and
policy hashes are untouched (DeepSeek stays the policy). Our strict server-side validation of the returned payload is the source of
truth whatever a provider claims to enforce. Every fetch uses `redirect: 'manual'` (workerd rejects `'error'`).

| | DeepSeek | xAI | Gemini |
|---|---|---|---|
| Model id | `deepseek-flash` (draft) / `deepseek-v4-pro` (review) | `grok-4.7` — confirmed, [models](https://docs.x.ai/docs/models) | `gemini-3.8-flash` — confirmed ("New Stable"), [models](https://ai.google.dev/gemini-api/docs/models) |
| Endpoint | `https://api.deepseek.com/beta/chat/completions` | `https://api.x.ai/v1/chat/completions` — standard xAI path (the docs fetched describe `/v1/responses`; chat completions assumed) | `https://generativelanguage.googleapis.com/v1beta/openai/chat/completions` — confirmed, [OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai) |
| Reasoning | thinking disabled | `reasoning_effort: "low"` — confirmed values low/medium/high/xhigh, cannot be disabled, [reasoning](https://docs.x.ai/docs/guides/reasoning) | `reasoning_effort: "low"` — confirmed mapping to thinking level low; `minimal` is rejected on 3.8 Flash |
| Completion limit | `max_tokens` | `max_completion_tokens` (assumed) | `max_tokens` (assumed) |
| Strict structured output | strict function (beta path) | strict function calling is implicit, `maxLength` ≤ 2048 enforced, `additionalProperties` default false — confirmed, [structured outputs](https://docs.x.ai/docs/guides/structured-outputs) | **Not confirmed**: the compat page documents function calling but no `strict`/`json_schema` strictness. The schema is rewritten to the OpenAPI subset (no `additionalProperties`, `type:null`, type arrays) and validated by us |
| Usage | `prompt/completion/total`, cache hit/miss | `usage` with `completion_tokens_details.reasoning_tokens`; whether `completion_tokens` includes reasoning is **not stated** | `total_tokens` includes thinking tokens ("output (including thinking tokens)") |

**Billing of reasoning/thinking.** They bill as output. We therefore take output = `total_tokens − prompt_tokens` (correct whether a
provider reports reasoning inside `completion_tokens` or beside it), and the money hold is `visible limit (4096) + 12288 headroom`
tokens for xAI and Gemini (`REASONING_HEADROOM`), sent as the completion limit. A reply that would exceed its hold fails closed
(`WEB_PROVIDER_CHARGE_EXCEEDS_HOLD`, UNKNOWN, hold kept). **Staging must check the headroom against real usage** (`pnpm usage:report`).

## Prices (LIST, never introductory) — `PROVIDER_PRICES` and `model-list-prices.ts`
- Gemini 3.8 Flash: $0.75 in / $0.075 cached / $3.75 out per million **until 2026-12-31**, then **$1.50 / $0.15 / $7.50 from 2027-01-01**
  ([pricing](https://ai.google.dev/gemini-api/docs/pricing)). The ledger bound is 8 µ$/token (7.5 rounded up), so nothing breaks on 1 Jan 2027. No long-context tier is listed for this model.
- Grok 4.7: $2 / $0.50 / $6 below 200k prompt tokens, **$4 / $1 / $12 at or above 200k** (all tokens of the request). A request body over 150 000 bytes is never sent (`MAX_REQUEST_BYTES.xai`; bytes ≥ tokens), so the dearer tier is impossible. Bound 6 µ$/token.
- DeepSeek (peak rates = list, off-peak is half): flash $0.006 / $0.30 / $1.20, v4-pro $0.044 / $1.32 / $3.96 ([pricing](https://api-docs.deepseek.com/quick_start/pricing)). The existing ledger bounds (2 and 4 µ$/token) are far above these and unchanged.
- Speech (Part 21c): the usage report costs a reply's voice at the LIST price of the model that made it: `s3-pro` and `s2.1-pro` 15 micros/byte, `drama-3` **10** micros/byte up to and including 2026-11-12 (UTC day of the call) and **50** from 2026-11-13 (`speechListMicrosPerByte` in `model-list-prices.ts`; Fish bills every TTS model per UTF-8 byte). Since Part 21i the ledger holds and charges **50** for `drama-3` (`PROVIDER_PRICES`) from the day `renew-prices` installs it.
- The ledger holds one integer µ$/token per (provider, model, phase) at the dearer of input/output. Usage rows (`web_provider_usage`) use the real per-rate list prices.
- New rows are created by `renew-prices` (see DEPLOYMENT.md): it also creates the spending bound and capacity ticket of a provider that has none. `configureWebProvider` (first initialization) still seeds only DeepSeek and Fish, so a new deployment runs `renew-prices` once to make xAI/Gemini available.

## Grok latency (Part 21f) — checked 2026-10-16, nothing changed
Staging measured Grok 4.7 at ~21 s per text reply against ~5 s for DeepSeek (already at `reasoning_effort: "low"`). Checked on docs.x.ai:
- **Lower reasoning setting.** [Reasoning](https://docs.x.ai/docs/guides/reasoning): grok-4.7 and grok-4.6 accept `low` / `medium` / `high` (default) / `xhigh`; there is **no `none`**, and the page states "Reasoning cannot be disabled". `low` is already the floor, so there is nothing lower to send.
- **Faster / non-reasoning model.** [Models](https://docs.x.ai/docs/models): the only text model labelled non-reasoning is `grok-4.20-0309-non-reasoning` ($1.25 in / $0.20 cached / $2.50 out below 200k prompt tokens). The page labels no model "fast". Its support for our strict forced-function output is **not documented**: [structured outputs](https://docs.x.ai/docs/guides/structured-outputs) names only the "Grok 4 family" and its examples use grok-4.7.
- **Decision.** Not adopted: a model that may not honour the strict schema is not swapped in on paper (every reply would fail validation as a billed failure). To try it, record a live answer from `grok-4.20-0309-non-reasoning` with our tool schema on staging, add its price row (`PROVIDER_PRICES`, `model-list-prices.ts`) and change `PLAYER_MODELS.xai.model`. Until then the picker tells the player the truth: **较慢，约20秒** (`PLAYER_MODELS[*].speed`).

## Failure classes (what may be retried on the next model)
DEFINITELY NOT BILLED → settled at zero, retried ONCE on the next model of chosen → DeepSeek → Gemini:
HTTP 429 (all three); 503 (DeepSeek, Gemini: documented overload/unavailable; xAI documents none, so its 503 stays UNKNOWN); a response recognised as
"location/region not supported" (Gemini documents `FAILED_PRECONDITION` for unsupported locations, 400; xAI assumed 403/451; matched on the message text); 401/402 (rejected credentials/balance, before processing);
**400, 403, 404, 413 and 422 from DeepSeek, xAI and Gemini (`*_REQUEST_REJECTED`)**: the request was refused before a model ran (table below);
a missing API key (`MODEL_UNAVAILABLE`, nothing reserved); a body over the xAI cap; a connection refused/not found (`ECONNREFUSED`/`ENOTFOUND`/`EAI_AGAIN`).
A reply with no chain of its own (the feature off, or no recorded model row) settles a refused 4xx at zero as well; the chain only decides whether another model follows.
Everything else after a possible send — timeout, reset, 5xx other than the above, an unparseable body, **any other 4xx (`*_UNEXPECTED_STATUS`)** — is **UNKNOWN**: never retried, reservation never released. A complete answer that fails our schema is a KNOWN billed failure on that model (no backup).
Player-owned keys (Claude, GPT) keep `BYOK_MODEL_REJECTED` for their 4xx and are never retried on another model; Claude/GPT `*_REQUEST_REJECTED` is not in the not-billed set.

| Status | DeepSeek / xAI / Gemini code | Not billed? | Documentation read (2026-12) |
|---|---|---|---|
| 400, 422 | `*_REQUEST_REJECTED` | yes | Gemini billing FAQ: 4xx/5xx errors and blocked prompts "Not billed". xAI (debugging page, custom-moderation page): 400/422 are returned before the model runs. DeepSeek [error codes](https://api-docs.deepseek.com/quick_start/error_codes): 400 invalid format, 422 invalid parameters; billing is not mentioned. |
| 403 | `*_REQUEST_REJECTED` | yes | xAI's debugging page lists 403 among its error statuses. **Unverified:** whether an xAI 403 produced by a content-policy decision made after the model ran is billed; no provider page says it is. |
| 404 | `*_REQUEST_REJECTED` | yes | Listed by xAI as an error status; a request that names no existing model or path is refused before it runs (inference, not quoted from a page). No provider documents a charge. |
| 413 | `*_REQUEST_REJECTED` | yes | Request too large (DeepSeek documents it for uploads; xAI does not list it). No provider documents a charge. |
| 401 / 402 | `*_AUTH_FAILED` / `*_BALANCE_REQUIRED` | yes | unchanged |
| 429 | `*_RATE_LIMITED` | yes | unchanged |
| 408, 409, 415, 418, … | `*_UNEXPECTED_STATUS` | **no** (UNKNOWN) | not documented as refused-before-run |
| 5xx, timeout, reset, unparseable | `*_UNAVAILABLE`, `TEXT_REQUEST_TIMEOUT`, `TEXT_NETWORK_ERROR`, … | **no** (UNKNOWN) | unchanged |

**What is recorded for a failure.** The HTTP status and the provider's own error type or code (a bare token `[A-Za-z0-9_.-]`, at most 64 characters, read from `error.type`, `error.status`, `type`, `error.code` or `code`; a sentence is dropped, the message is never stored) go on the attempt's `receipt_json` as `httpStatus` and `errorType`, and `web_reply_ends.detail` becomes `CODE:status[:type]` (for example `XAI_REQUEST_REJECTED:400:invalid_request_error`). 失败回复诊断 shows them on the reply and on each attempt, 结果未知的调用 shows them in 供应商回复, and the failures export has `HTTP 状态` and `供应商错误类型`. A not-billed attempt that is retried on the next model is archived with its code only; its status and type go to the log event `web_provider_not_billed` (codes only). The error body of every provider is now read (DeepSeek's used to be cancelled unread).
Gemini error codes: [errors](https://ai.google.dev/gemini-api/docs/api-errors). Whether failed requests are billed is stated for Gemini ("Not billed" for 4xx/5xx) and not stated for DeepSeek or xAI; for those two we treat as unbilled only what the protocol itself proves.

## Placement (outbound region)
Cloudflare documents `"placement": {"region": "aws:us-east-1"}` ([placement](https://developers.cloudflare.com/workers/configuration/placement/)); it is set in `generation.json.example`. **The same page says placement affects only `fetch` handlers, not RPC methods or named entrypoints** — and our generation Worker is called by RPC. See DEPLOYMENT.md for what that means and the lever that does work.

## DeepSeek review model: V4 Pro or V4.1 Flash (Part 26b) — verified 2026-11-04

Every statement below was read on the pages linked next to it on **2026-11-04**. Re-verify before changing a model name in the
code: `deepseek-v4-pro` and `deepseek-flash` are the only two review models the switch accepts (`packages/contracts/review-model.ts`).

- **The API name serving V4.1 Flash is `deepseek-flash`** (version `DeepSeek-V4.1-Flash-1017`). [Models & pricing](https://api-docs.deepseek.com/quick_start/pricing)
  lists it as the current Flash model; [List models](https://api-docs.deepseek.com/api/list-models) returns `deepseek-flash`
  (display name DeepSeek-V4.1-Flash, text and image input) and `deepseek-v4-pro` (DeepSeek-V4-Pro, text input only). This is also
  the model that drafts every reply (`DEFAULT_TEXT_MODELS.draft`).
- **`deepseek-v4-pro` is still its own model, NOT routed to Flash** (version `DeepSeek-V4-Pro-0813`). The pricing page says only the
  legacy names `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are "still accepted" but retired and "served by the
  DeepSeek-V4.1-Flash-1017 model and billed at the Flash price"; it does not say that of `deepseek-v4-pro`. The side-by-side
  comparison therefore compares two different models. (If the page ever lists Pro as an alias of Flash, the comparison becomes
  moot: change nothing here until that is read on the page again.)
- **Prices per million tokens, USD** ([pricing](https://api-docs.deepseek.com/quick_start/pricing)). Peak hours are 01:00–04:00 and
  06:00–10:00 UTC, Monday to Friday, excluding Chinese public holidays; every other hour is off-peak.

  | | cache hit | cache miss | output |
  |---|---|---|---|
  | `deepseek-flash` peak | 0.006 | 0.30 | 1.20 |
  | `deepseek-flash` off-peak | 0.003 | 0.15 | 0.60 |
  | `deepseek-v4-pro` peak | 0.044 | 1.32 | 3.96 |
  | `deepseek-v4-pro` off-peak | 0.022 | 0.66 | 1.98 |

  `TOKEN_LIST_PRICES` (usage report, comparison cost) holds the **peak** rows, unchanged from before this Part: they already
  matched. The budget ledger bounds a token at the dearer rate rounded up: `deepseek-flash` review **2**, `deepseek-v4-pro`
  review **4** micro-USD per token (`PROVIDER_PRICES`; the Flash row is new).
- **How the switch reaches the wire.** The generation policy (and therefore every pinned policy hash) still names V4 Pro as the
  review model and is not touched; the model of the review call comes from the route the business object builds for the operation
  (`web-text-routing.ts`), from the choice frozen at admission, and the generator sends that model in the request body instead of
  the policy's. The model name is never put into any prompt.

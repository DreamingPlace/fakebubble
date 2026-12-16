# Part 71 — players stuck in a conversation (P0)

Branch `part-71`. No migration (`expected-migrations` byte-identical to main: inline 56 + R2 56, last step 131, sha256 `a6f581dd…990a`); no
table or column was added, so the retention plan is untouched. No prompt or policy hash changed. The budget Worker is untouched, and a
timeout, a reset or a 5xx is treated exactly as before (UNKNOWN, never retried, reservation never released). Nothing was deployed.

## What production showed

- C144: three text replies failed in 2–3 s with `PROVIDER_UNCONFIRMED`. The calls were recorded as `XAI_REQUEST_REJECTED`; each was held as
  UNKNOWN (about $1.96 each, for good) and no other model was tried.
- C146 / C148: 22 and 24 replies "queued the whole time", no model called.

## Why

1. **A 4xx was treated as "may have run".** `XAI_REQUEST_REJECTED` was not in the not-billed set, so a request the provider refused before
   running it was held forever and the reply ended at once. Now 400, 403, 404, 413 and 422 from DeepSeek, xAI and Gemini are not billed: the
   hold is released and the next model of the chain writes the reply. Any other 4xx is a new code, `*_UNEXPECTED_STATUS`, and stays UNKNOWN.
   Table and documentation read: `docs/PROVIDERS.md`, "Failure classes".
2. **Why xAI refused C144's drafts is not proven.** Offline, a production-shaped request (24 history messages, memory, writers v8 / v8p /
   v8m, xAI and Gemini) is valid JSON, carries the same wire fields for every writer setting, has no lone surrogate and is below the 150,000
   byte cap (`tests/web/unit/generation/web-text-request-shape.test.ts`). The only candidate found in the code is that nothing guaranteed a well-formed
   string: a lone UTF-16 surrogate in a player's text would be written as a `\udXXX` escape, which a strict parser can refuse with a 4xx.
   Every message and memory cut in the code is code-point safe, so the source of such a character would be the player's own input, which
   is checked for length and control characters only. Every wire message is now made well-formed (`wellFormedMessages`). **This is a
   hypothesis, not a finding**: no request of C144 was available, and no call to xAI was made. The new record (below) will show the real
   status and error type the next time xAI refuses one.
3. **A refusal while claiming froze the reply, and every later one.** The claim freezes the request inside its transaction; a refusal rolls
   back, so the reply stays queued and is tried again at every pass until its queue wait (60 s) or deadline ends it, and the same refusal
   meets every later message. Reproduced with a topic row that has no episode: `WEB_V7_MEMORY_SOURCE_UNTRUSTED` at every claim.

## What changed

- **Classification** (`generation/text-wire.ts`, `generation/web-provider-runner.ts`): as above. BYOK keeps `BYOK_MODEL_REJECTED` with no fallback.
- **Record why** (`text-wire.ts`, `deepseek.ts`, `web-provider-offline.ts`, `budget/web-reply-ends.ts`): every provider's error body is read
  (DeepSeek's was cancelled unread); the HTTP status and the provider's own error type or code (a bare token, at most 64 characters, never a
  message) go on the attempt's receipt and into `web_reply_ends.detail` as `CODE:status[:type]`. Shown in 失败回复诊断 (reply and attempts),
  in 结果未知的调用 (供应商回复), in the failures export (`HTTP 状态`, `供应商错误类型`) and in the calls export (`供应商错误类型`). A retried
  not-billed attempt is archived with its code only; its status and type are in the log event `web_provider_not_billed`.
- **A refusal at claim time ends the reply once** (`admission/web-stage-queue.ts`, `budget/web-dispatch-ledger.ts`): any refusal about the reply
  ends it with `DISPATCH_REFUSED` and the refusal code as the detail, so the next message starts clean. Refusals about the claim itself
  (stale coordinator or stage, lost race) leave the reply queued as before.
  A fault that is not a refusal (a storage error, a defect) also leaves the reply queued, but only for `CLAIM_FAULT_LIMIT` (5) passes in a
  row with the same fault: the claim picks the same reply first at every pass and the pass stops at the throw, so one such reply held every
  other player's text claim (and the voice claim and publication after it) until the 60 s queue wait ended them too. At the fifth it ends once as
  `CLAIM_FAULT_REPEATED`. The count is in memory in the stage queue (no table); a new object counts again from one.
- **The input build skips broken items** (`generation/web-v7-request.ts`, `memory/memory.ts`, `memory/memory-review.ts`): a memory topic
  with no episode, an episode or correction whose sources are untrusted, an untrusted relationship or scene total, and a correction without a
  catalogue entry are left out, with one log line `web_request_skipped` (codes and counts). Every other check still refuses, and now ends the reply once.

## Found, not changed

- Whether an xAI 403 from a content-policy decision made after the model ran is billed: unverified.
- Player input is not checked for well-formedness at admission (only the wire is).
- `web_unknown_codes` stores the code only; status and type are read from the attempts' receipts.
- The voice claim (`claimSyntheticAudio`, used by `claimAudio` on every schema from 105 to 131) follows the same rules as the text claim
  (`WebStageQueue.claimFailed`, one handler for both): a lost race (`CLAIM_RACE_CODES`, now including `WEB_VOICE_SEGMENT_STALE`) is not counted and the reply
  waits; a refusal about the reply ends it at once; any other fault is counted with the same counter (same key, `CLAIM_FAULT_LIMIT`) and ends it at the fifth.
  Measured before: a reply whose voice claim threw at every pass was picked first at every pass, and the pass stopped at the throw. If it had not voiced
  anything yet, the other players' voices waited for the 8 s audio wait fallback to publish it; once it had a voiced (paid) bubble, nothing could end it
  before its 5 min deadline, and every reply behind it, including ones with paid audio, failed with `DEADLINE_EXPIRED`.
  "Ends" for the voice claim means the reviewed text is published as text only, through the publication that already exists for a voice that gave up
  (`claimTextFallback` / `publishTextFallback`, origin `text_fallback`): the claim records the decision (`WebProviderOffline.beginVoiceClaimFallback`, schema 113 and up
  with the stage metrics tables) and the executor's pass publishes it, as it does for the other two reasons. `web_operation_metrics.fallback_reason` only holds
  `audio_wait` or `rate_limited`, so the decision is recorded as `audio_wait`; the cause is the reply's end record: `AUDIO_CLAIM_FAULT_REPEATED` or
  `AUDIO_CLAIM_REFUSED` (stage voice, the fault's or the refusal's code as the detail). The end record's outcome is `failed` (the table has no other for an
  end that is not a cancel), so the hourly counts show these replies as failed although they were published as text. A voiced (paid) bubble before the
  fault is discarded with the publication and counted in `discarded_audio_segments`, as for a rate-limited voice.
  Voice points are taken at admission together with the reply's (`chargeAdmission`), never at dispatch or publication, and are given back by the points
  settlement (`reconcilePoints`, reason `no_voice`) when the reply is published without a voiced `narrative` bubble: the same path as for any other text fallback.
  Not touched: a reply with any call that is not known (UNKNOWN or still sent) is not ended this way (the claim error is rethrown as before), no voice call is
  made or retried, and a voice attempt a provider had rejected and still held is released at zero (settled in the shared budget by the executor).
  When the player's content is blocked by the time the end is decided, the text could not be published either, so the reply fails as `DISPATCH_REFUSED` at voice, like a refused text claim.

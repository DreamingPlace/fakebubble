# Part 70 — every reply failure explains itself (diagnostics only)

Branch `claude/nice-fermat-jh9zog` (the session's mandated branch; the brief said `part-70`). **No behaviour change:** when and whether a
reply fails, the budget logic, the reply runner's flow, the prompts and every migration are untouched. `expected-migrations` is
byte-identical to main (inline 56 + R2 56, last step 131, sha256 `a6f581dd…990a`). No pinned prompt or policy hash changed. Nothing was
deployed and no Cloudflare setting was changed.

## Why

Production, 1–9 December: 61 failed replies, 58 of them before any model call, every `failure_code` NULL. They belong to 6 conversations
(two hold 41). Inside one conversation every new message failed, 1–8 minutes apart, for hours: not a burst, not system-wide, budget and
generation healthy. Workers Logs were off, and `web_budget_breaker_open` / `web_alarm_no_progress` only went to `console.error`.

## What was added

1. **A record of how each reply ended** — runtime step `web_reply_ends_schema` (no migration; marker table, sha256 digest, STOP code
   `WEB_REPLY_ENDS_SCHEMA_MISMATCH`, guards on the three exact names, never a prefix):
   - `web_reply_ends`: one row per reply that ended `failed` or `cancelled`: `code`, `stage`, `detail`, `provider` (the last call that was
     actually sent, else `none`), `queue_ms`, `run_ms`, `total_ms`, `guard_refused`, plus `note_*` (the last refusal that kept the reply from
     starting, written before the end). Keyed by the reply's own id, no player/world/conversation id, no content. The first end wins.
   - `web_reply_hours`: counts per UTC hour of the same ends, of `batch_refused`, `breaker_open` and `alarm_no_progress`. No id of any kind.
   - Retention plan: `web_reply_ends` is a shell (outlives a purge, holds no content), `web_reply_hours` is anonymous operational data;
     the guard test passes. The character-deletion audit fails closed on any `operation_id` table it does not know, so `web_reply_ends` was
     added to its allowed set (without it every character deletion in production would have been refused).
   - The `failure_code` column is **not** written by the new code. It is read by the player's own operation view and by the `web_local_events`
     trigger payload; writing new codes there would change what a player's client receives. The new codes live in the side table. (Local
     databases keep writing their existing `failure_code` values.)
   - Recording cannot change whether a reply ends: the recorder swallows its own errors.
2. **Exports**: the failures export gains `结束代码, 结束阶段, 细节代码, 供应商, 结束时间（UTC）, 排队（毫秒）, 运行（毫秒）, 守卫拒绝`; the
   conversation export's message sheet gains `结束代码, 结束阶段` on the character line. Blank for replies from before the record.
3. **Hourly alert** `最近一小时有 n/m 条回复没能生成…` now ends with the top 5 end codes and top 5 stages. The rate itself is unchanged.
4. **系统状态 → 回复结束（最近 7 天）**: per UTC day, counts of failed / cancelled / refused bursts / breaker opened / alarm no-progress; the
   most frequent endings with stage and average run time; the Worker events. Read route is the existing `system/status`.
5. **系统状态 → 失败回复诊断** (read-only, owner or `system.read`, route `system/failed-replies`): past failed and unknown replies of the
   last 30 days (newest 300), grouped per conversation as C1, C2…, **computed from the rows already stored, so the 61 past failures are explained
   right after deploy**. Per reply: created, deadline, ended (marked as estimated for a reply with no record), last stage reached (queue, started
   without a call, draft, review, voice), quota state, how many other replies of the same player were open and not yet started when it arrived,
   attempts and their states, the player's chosen model and the reply-writing setting frozen with the request (empty if it never reached a call), the
   conversation length bucket (`<20`, `20-79`, `80-199`, `200+` player messages), time since the previous failure, queue/run time, guard refusal. Per
   conversation: failures, replies published in between, longest run of failures, codes. No id, email, nickname or content anywhere.
6. **Workers Logs**: `business`, `generation`, `budget` `deploy/*.json.example` carry `observability` (`enabled`, `head_sampling_rate: 1`,
   `logs.persist: true`, `invocation_logs: false`). `invocation_logs: false` turns off the automatic per-invocation log so request URLs and bodies stay out (what Cloudflare
   logs on its side is unverified here); the logs should only hold the events we write (codes and counts). The edge Worker is unchanged. DSH deploys; the real `wrangler.json` is generated from the examples at deploy.
   The breaker and alarm events are also counted per hour in `web_reply_hours`.

## Every path that ends a reply as failed or cancelled

| # | Path (code) | Ends from | Code | Stage | Detail | Player sees |
|---|---|---|---|---|---|---|
| 1 | player cancels (`web-admission` cancel → `terminateInternal` reason `cancel`) | any open | `PLAYER_CANCELLED` (outcome cancelled) | by status | — | cancelled (not a failure; not in the failure rate) |
| 1b | a group speaker whose call was not sent when the player sent a new message (`apps/server/generation/web-provider-runner.ts` → `cancelUnsent`, `apps/server/budget/web-reply-ends.ts` `case 'skipped'`, sentence in `apps/player-web/src/features/admin/error-sentences.ts`); anything it had reserved is settled at zero | text_running | `GROUP_SPEAKER_SKIPPED` (outcome cancelled) | draft | — | cancelled (not a failure) |
| 2 | queue wait (60 s) ran out while queued (`terminateInternal` `expired`, by queue wait) | queued | `QUEUE_LANE_BUSY` (detail `PLAYER` / `CONVERSATION`), `QUEUE_RATE_LIMIT_BACKOFF`, `QUEUE_EMBED_WAIT`, `QUEUE_NO_SLOT`, else `QUEUE_WAIT_EXPIRED` | queue | lane | failed |
| 3 | whole deadline (5 min) ran out | queued … text_running | `DEADLINE_EXPIRED` | queue / draft / review / dispatch | last call code | failed |
| 4 | …the same, but a refusal had kept it from starting | queued, text_running | `DISPATCH_REFUSED` | the stage of the refusal | the refusal code | failed |
| 4b | the claim of a queued reply failed with the same fault that is not a refusal (a storage error, a defect) at 5 passes in a row (`CLAIM_FAULT_LIMIT`) | queued | `CLAIM_FAULT_REPEATED` | dispatch | the fault's code, or `INTERNAL_ERROR` when its message is not a code | failed |
| 5 | voice wait ran out / deadline in voice | text_ready, audio_pending | `AUDIO_WAIT_EXPIRED` / `DEADLINE_EXPIRED` | voice | — | failed |
| 5b | the voice claim of a reply failed with the same fault that is not a refusal at 5 passes in a row (`CLAIM_FAULT_LIMIT`), or with a refusal about the reply itself: the reviewed text is published as text only (origin `text_fallback`) and the voice points are given back by the points settlement (`no_voice`). The only row here where the reply is **not** failed: the end is recorded (and counted per hour as `failed`, the only outcome the table has) so the cause is visible | text_ready, audio_pending | `AUDIO_CLAIM_FAULT_REPEATED` (fault) / `AUDIO_CLAIM_REFUSED` (refusal) | voice | the fault's or the refusal's code (`INTERNAL_ERROR` when a fault's message is not a code) | published as text |
| 5c | …the same, but the player's content is blocked by then, so the text cannot be published either | text_ready, audio_pending | `DISPATCH_REFUSED` | voice | the refusal code | failed |
| 6 | a call ended without a usable answer (never retried) | text_running | `PROVIDER_UNCONFIRMED` | draft or review | provider code | failed |
| 7 | the provider refused the call (rate limit, auth, …) | text_running | `PROVIDER_CALL_FAILED` | draft or review | provider code | failed |
| 8 | every model of the chain failed before being sent | text_running | `PROVIDER_CHAIN_EXHAUSTED` | draft | last code | failed |
| 9 | claim lost its lease and nothing was sent (includes budget guard refusing again and again) | text_running | `RECOVERED_NOT_SENT` | draft, or budget when the guard refused | `WEB_BUDGET_UNAVAILABLE` / `WEB_BUDGET_BACKOFF`, `guard_refused`=1 | failed |
| 10 | system-invalid reply (`terminateInternal` `system_invalid`) | any | the error code | dispatch | — | failed |
| 11 | the ledger refused a normal end, `forceEnd` ended it | any | `END_FORCED` | end-reconcile | the refusal | failed |
| 12 | an old `unknown` status found by the next pass | unknown | `PROVIDER_UNCONFIRMED` | end-reconcile | last call | failed (结果未知 in the console) |
| 13 | guest trial expired (`web-retention`, `web-retention-cleaner`) | any open | `TRIAL_EXPIRED` | end-reconcile | — | the trial-ended message |
| 14 | character deleted (`web-character-deletion`) | any open | `CHARACTER_DELETED` | end-reconcile | — | failed |
| 15 | `WebAdmission.finalize()` | open | `ADMISSION_FINALIZED` / cancel | admission | — | **no production caller was found**; recorded for completeness, tested directly |

Two paths are deliberately **not** failure records in `web_reply_ends`: (1) a turn batch that cannot be admitted marks its bubbles `refused` (with the refusal code),
creates no reply, and is counted per hour as `batch_refused` / stage `batching`; (2) a billed Fish voice call whose audio is refused (bad WAV, silence, wrong sample rate or channel count; `workers/audio/wav.ts`, `apps/server/generation/web-provider-runner.ts`, `apps/server/generation/web-provider-offline.ts` `failAudioToFallback` / `giveUpVoice`, details in `docs/PROVIDERS.md`) records a known failed bill and publishes the reviewed text as text (`fallback_reason='rate_limited'`, voice points refunded as `no_voice`), whereas `WEB_AUDIO_STORAGE_FAILED`, `AUDIO_REQUEST_TIMEOUT`, `AUDIO_REQUEST_ABORTED` and UNKNOWN voice calls still fail the reply.

`retryable_failed` is never written by any code; a reply stuck there (or in `ready_to_publish`, `text_ready`) is still ended by its deadline
(`DEADLINE_EXPIRED`).

### A burst of 3–4 bubbles

A burst is one reply: the bubbles wait while a reply of the same player is busy, and a batch becomes one operation. Turn batching never
cancels or supersedes a reply, so **no path of a 3–4 bubble burst ends a reply as failed or cancelled**; there is no "superseded" end to
separate from a real failure (`tests/web/unit/turns/web-turns-36.test.ts`: zero end rows, zero hour rows after a burst). The only cancel is
the player's own (row 1, `outcome` cancelled, not counted in the failure rate). The hourly rate therefore needed no exclusion: every counted
failure is a reply the player saw fail. A burst can only be affected if its batch is refused (bubbles `refused`, counted `batch_refused`,
shown by the turn's existing refusal handling).

## The hypotheses (`tests/web/unit/turns/web-reply-failure-hypotheses-70.test.ts`, fake clock, production-shaped data)

| | Can it make "every message in one conversation fails for hours"? | Recorded as |
|---|---|---|
| a) one stuck reply in the player's lane | **No for hours.** It blocks later replies only until its own deadline (≤ 5 min), so at most ~3 replies fail in that window (all `QUEUE_LANE_BUSY`, lane `PLAYER`); 3 h later replies flow and the stuck one is ended failed. A `text_running` claim from an earlier epoch is recovered at the next pass (the coordinator hands out a new epoch every pass). | `QUEUE_LANE_BUSY` / queue / `PLAYER`; the stuck one: `DEADLINE_EXPIRED` or `RECOVERED_NOT_SENT` |
| b) conversation input / context build for long conversations | **Size caps: no.** With 150 replies and topics the request plateaus at ~19 KB (< 40 KB; ≤ 1.1× the size at reply 60); the history window (24), the 200 k / 210 k character caps and xAI's 150 KB are never reached. **A refusal while the request is frozen at claim time: yes, and it is sticky.** Example: a `memory_topics` row without an episode makes every claim throw `WEB_V7_MEMORY_SOURCE_UNTRUSTED`; the claim rolls back, the reply stays queued, every pump refuses it, and it ends at the queue wait. All 90 messages over 3 h failed with no model called. | `DISPATCH_REFUSED` / dispatch / detail = the refusal code |
| c) the player's `PLAYER_MODEL_CHOICE` unavailable or rejected | **No.** A chosen model without a key, or not offered, is routed to the house model and the reply is published; routing never refuses. | none (published) |
| d) another per-player refusal without a code | **Not among failed replies.** Queue caps, guest one-character, trial and points limits (`TRIAL_EXHAUSTED`, `GUEST_CHARACTER_LOCKED`, `TRIAL_CHARACTER_LOCKED`, `WEB_USER_QUEUE_FULL`, `QUEUE_FULL`, `WEB_DAILY_LIMIT_REACHED`, `WEB_ADMISSION_ENTITLEMENT_REQUIRED`, `WEB_CHARACTER_UNAVAILABLE`, `INVALID_TEXT`) all refuse before a reply exists (an HTTP error, or refused bubbles), so they cannot be among the 61 failed replies. A budget guard that keeps refusing makes the reply lease-expire and requeue until it ends: yes for hours if the guard stays open, but budget was healthy in production. | refused bubbles: `batch_refused` / batching; guard: `RECOVERED_NOT_SENT` / budget / `WEB_BUDGET_UNAVAILABLE`, guard 1 |

So of the four, **(b) the claim-time freeze refusal is the only one that reproduces the production shape** (every message fails, 1–8 min apart for hours, no model call, per conversation, not system-wide). Whether it is what happened in production is **unverified** until the diagnostic runs on the production rows: `DISPATCH_REFUSED` with a detail code, or, for the 61 old rows (no end record), `没有记录` with "一直在排队" and "没有调用". The fix is a separate change.

## What the player saw

Every end above except cancel leaves the reply `failed` (the player's operation view shows the failed state; the operation view is unchanged
by this work). A guest whose trial expired sees the existing trial-ended message (`TRIAL_EXPIRED`). The rate in the alert is `status='failed'`
as before, so it now includes `TRIAL_EXPIRED` and `CHARACTER_DELETED` ends, as it did before this work; cancelled replies are not counted.

## Decisions to review

- Side table instead of the `failure_code` column (see above).
- `provider` is the last call actually sent, `none` for a call that was only prepared.
- For the old rows, end time, queue time and run time are estimated (end = deadline, or creation + the 60 s queue wait for a reply that never started);
  the page says so. The queue "reason" of an old row is a read-time approximation, not a record.
- `invocation_logs: false`: Workers Logs would otherwise hold request URLs. Switch it on only if the owner accepts that.
- The browser journey mock (`scripts/console-system-mock-24b7g.ts`) and the retention test worker fixture are outside the literal scope list; they had to
  learn the new fields / install the step for the existing checks to cover the new panels.

## Checks changed

- `tests/web/unit/admin/web-export-57.test.ts`: the header assertion `slice(-2)` (读到 / 目的) became `slice(-4, -2)` because the export gained two columns; a new assertion checks the last two. No expectation was weakened.
- `tests/web/integration/admin/web-system-admin-22b.integration.test.ts`: the 系统状态 view's key list gains `replyEnds`.
- Extended (assertions added): `web-character-deletion.integration.test.ts`, `web-cloudflare-retention.integration.test.ts` (ends recorded), `web-turns-36.test.ts` (two tests added: a burst ends nothing; a refused batch is counted as `batch_refused`), `web-system-admin-22b-http.integration.test.ts` (new route in the permission matrix), `system-pages-22b.test.ts` (new panels).

## Before / after (fake data)

Failure export, one row. Before: the row ended at `错误代码`.

```
时间（UTC+8）,角色,回复写法,草稿模型,审核模型,失败阶段,状态,错误代码
2026-12-05 21:14:08,JOJO,新写法,deepseek-v4-pro,deepseek-v4-pro,未到模型调用,失败,
```

After (same row, eight new columns; blank for a row from before the record):

```
…,失败,,QUEUE_LANE_BUSY,排队,PLAYER,无,2026-12-05 13:15:08,60000,0,否
```

Alert email. Before:

```
最近一小时有 5/12 条回复没能生成（失败率 41%，阈值 20%）。常见原因是模型输出没通过校验或供应商异常。
```

After:

```
最近一小时有 5/12 条回复没能生成（失败率 41%，阈值 20%）。常见原因是模型输出没通过校验或供应商异常。
结束原因（前 5）：QUEUE_LANE_BUSY 3 条、PROVIDER_UNCONFIRMED 1 条、未记录 1 条。
结束阶段（前 5）：排队 3 条、未记录 1 条、草稿 1 条。
```

## Found, not changed

- `WebAdmission.finalize()` has no production caller.
- `retryable_failed` is never written, yet old rows and the `forceEnd` path still handle it.
- The claim-time freeze refusal (hypothesis b) ends a reply only through the queue wait after being re-pumped for up to 60 s; whether to end it
  at the first refusal, or to freeze before admission, is the follow-up fix and a behaviour decision.

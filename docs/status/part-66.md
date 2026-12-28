# Part 66 — Durable Object cost: the alarm floor, the budget loop, exceededMemory

Branch `claude/part-66-do-cost-fix-95p1ee`. **No migration 132**: `expected-migrations` is byte-identical to main (inline 56 + R2 56, last step 131 `a6f581dd…990a`). No prompt, policy or pinned hash changed. Allowances, Cloudflare alert thresholds, payment settings, voice and v8 are untouched.

All figures below were counted in workerd (miniflare) on the real business object and the real budget Worker, through the counting fixtures `tests/web/fixtures/cloudflare-business-66-worker.ts` and `cloudflare-budget-66-worker.ts`. Each fixture reads workerd's own `cursor.rowsRead` (the figure Cloudflare bills as Rows read) for every statement, and counts every RPC that reaches the budget entrypoint. "Production size" means 100k+ rows each in `web_operations`, `web_provider_attempts`, `web_guest_retention` and `web_principals`, cloned from real replies, with attempts in every state (`unknown`, `sent`, `not_sent`, `known`).

## 1. The business floor with zero requests: the ALARM, re-armed every second

**Mechanism.** After every pump, `CloudQueueAlarm` re-arms at `max(now + 1 s, nextDue())`. When one source's due time stays in the past, the alarm runs every second with no traffic at all: **3,600 runs an hour**, each one paying the full pass.

**The stuck sources (reproduced, `tests/web/load/web-alarm-stuck-66.load.test.ts`).** I seeded one item of each kind at production size and ran simulated hours. Each of these items can never complete:
- **An open reply (`retryable_failed`, or `unknown`) whose end is refused.** `pump()` tries to end it, the ledger refuses (stale fence, quota state, a broken row), and the pump catches the error and moves on. The reply's `deadline_at` stays in the past, so `webProviderNextDue` answered `now` for ever. In addition, 16 such replies at the head of the list hid every other expiry behind them (`LIMIT 16`).
- **An expired guest whose purge fails.** The sweep backs that guest off (1 min, 5 min, 30 min, then 6 h), but `nextDue` still returned the guest's past `expires_at + grace`. So the alarm ran every second, and every run found only backed-off guests.
- (Inspected, not stuck: preview side-ledger settles wait 10 s and now go through the budget guard; the heartbeat and coordinator lease always move forward.)

**What each of those runs cost (before).** `status NOT IN (final)` cannot use an index. The pass ran it about 60 times per alarm over every reply ever kept, plus the 429-backoff count over every `not_sent` attempt, plus two joins over every guest ever created.

| per alarm run, 100k+ rows | before | after |
|---|---:|---:|
| idle run (nothing due) | **15,066,520** rows | **1,369** rows |
| run with one stuck reply / UNKNOWN reply / failing guest | 15.12 M / 15.24 M / 15.24 M | 1,510 / 1,716 / 2,106 |
| runs per idle hour with that stuck item | **3,600** (1 s waits) | **10 / 7 / 10** |
| rows per idle hour with one stuck item | ~54.5 billion | ≤ 21,000 |
| idle run at the Part 60 size (6k ops, 6k guests) | 940,102 | 1,005 |

The idle-run figure is the same at a few dozen rows and at 100k+ rows (the test asserts that it does not grow).

Top statements of a run, before: `SELECT id FROM web_operations WHERE status NOT IN (…) LIMIT 500` (8.2 M rows, 41×), the expiry selection (4.0 M, 20×), the 429-backoff count over attempts (2.0 M, 40×), the retention "next due" join (300 k), and the retention candidates join (200 k).

**Fixes.**
- **The causes.** A refused reply end now gets a real future due time. All such replies share ONE retry round: 30 s after a refused pass, doubling to 10 min. They cost one run per round however many there are, and the pass skips them until the round ends; an end that succeeds leaves the set. The guests' due time is the earliest backoff end whenever the last sweep could try nobody (`WebCloudRetention.retryAfter`).
- **The guard, whatever the cause** (`apps/server/cloudflare/queue-alarm.ts`). A pump that wrote nothing (`WebDurableStore.writes`; the scheduler's own lease row and rolled-back writes do not count), after which every due source was already due before it, with no `wake()` in between, made no progress. The next run waits 30 s, doubling to 10 min. Only the stuck sources wait: any other source still runs when it is due. A reply still in flight before its deadline (`coordinator`, `ready-stage`: marked `poll`) keeps the 1 s cadence, as before; its deadline bounds it, and after the deadline the reply's own deadline source and retry round take over. A real `wake()` is still served within 1 s and resets the backoff. When the backoff engages it logs ONE event, `{"event":"web_alarm_no_progress","source":"<fixed names>","waitMs":…}`, with no id. The executor's nextDue is now a list of named sources (`dueSources()`: `operation-deadline-<status>`, `queue-deadline`, `audio-fallback`, `ready-stage`, `coordinator`, `heartbeat`, `retention`, `alerts`, `embed`, `previews`, `deletion`, `broadcast`, `turns`).
- **Every nextDue and pump selection is index-backed and bounded:**
  - `status IN (open)` (`apps/server/admission/web-operation-status.ts`) replaces `NOT IN (final)` in the executor, admission, turns and expiry queries. It has the same rows, checked against the stored CHECK by `tests/web/unit/web-operation-status-66.test.ts`.
  - The 429-backoff count is driven from the open replies (CROSS JOIN fixes the order).
  - The retention "next due" is split into three index walks, the last two memoized for 5 min.
  - The sweep's candidates are read per index, and the login part drives from the logins (CROSS JOIN).
  - The schema-existence checks (939 rows each when asked of `sqlite_master`) go through `store.has(name, type?)`, which answers from a per-object copy (`apps/server/cloudflare/schema-copy.ts`) that DDL drops. A rolled-back transaction drops it only if it ran DDL.

**Before / after, the alarm.** Calls per idle minute: business alarm runs went from **60** (a stuck item) to **≤ 0.17** (≤ 10 an hour). Budget RPCs per idle minute: 0 before and after when nothing loops (see §2 for the loop).

## 2. The budget read + settle loop (production tail: read 103 / settle 95 in 5 min, no reserve)

**Cause.** At every START of the business object, `recoverKnown` re-read and re-settled EVERY known provider call ever made, two RPCs each (`read` + `settle`), and that number only grows: **21 RPCs** after a few replies, **69** after six more. The business object starts often: after every eviction, on the alarm, and again whenever a start fails. One settle failing, or a missing receipt failing closed, made the start throw and reset `services`, so the next request or alarm started over from the first call. That is a read + settle stream with no reserve. With the alarm running every second (§1), it ran without traffic.

**Fix.**
- `web_cost66_settled` records, as the sha256 of the reservation id only, each shared reservation the budget Worker accepted as settled. A start settles only the calls not marked. The load test asserts **0 read + 0 settle RPCs** on a start after replies (`startAfterFewReplies` / `startAfterSixMoreReplies`).
- **No busy retry** (`apps/server/cloudflare/web-budget-guard.ts`, which every budget call of the business object goes through):
  - Per-key backoff: a failed call (keyed by reservation id; `summary` for the summary) is not made again for 1 s, doubling to 5 min. Inside the backoff it fails at once with `WEB_BUDGET_BACKOFF`, with no RPC.
  - A breaker: after 5 consecutive failures of the Worker itself, it stops calling for 30 s (doubling to 5 min) and fails at once with `WEB_BUDGET_UNAVAILABLE`. It logs one event, `{"event":"web_budget_breaker_open","failures":5,"coolDownMs":…}`, with no id. A refusal the Worker answered (EXHAUSTED, CONFLICT …) does not count.
- **The UNKNOWN rule is unchanged:** an UNKNOWN call is never retried and its reservation never released (its slot is freed).
- **A ≤ 60 s summary cache** for owner alerts, 系统状态, inspect and the start check (concurrent readers share one RPC; a top-up drops it). The operator `status` still reads fresh.

| budget RPCs | before | after |
|---|---:|---:|
| start after a few replies | 21 (summary 1, read 10, settle 10) | 1 (summary) |
| start after six more replies | 69 (summary 1, read 34, settle 34) | 1 (summary) |
| one minute with the budget Worker failing, a page polling | 40 summary RPCs | 1 |
| a text (v7) reply, 3 paid stages | 6 | 6 (≤ stages × 2) |
| a voice + v8 reply, 4 paid stages | 8 | 8 (≤ stages × 2) |
| page open / idle minute | 0 / 0 | 0 / 0 |

## 3. O(1) budget totals (budget Worker)

`cf_web_budget_totals(provider, spent_micros, held_micros)` is kept by three triggers on `cf_web_budget_calls`, so the totals are exact in the same transaction as every write and through a rollback. It is installed at budget-object start by a digest-checked runtime step (`apps/server/cloudflare/web-budget-totals.ts`): the step backfills once from `SUM(cf_web_budget_calls)` and checks the totals equal that SUM. `summary()` and every reservation read the totals row. The full recount exists only in the operator path: `budget-audit` (`scripts/web-cloudflare-operator.ts`) reports `drift` per provider (summary minus recount; expected all zero).

| budget rows read per reservation | 1k calls | 10k calls | 100k calls |
|---|---:|---:|---:|
| before (two SUMs over the ledger) | 2,012 | 20,018 | 200,024 |
| after | 9 | 9 | 9 |

LOAD (`tests/web/load/web-do-cost-66.load.test.ts`): 8 concurrent voice + v8 replies with a 100k-row ledger. All published with no hangs. Budget RPCs 64 for 32 paid stages, before and after. Budget rows read went from 6,401,120 to 288, and business rows read from 3,275,858 to 37,034. Then, with the budget Worker throwing for 20 s, the RPCs stay bounded: no busy loop.

## 4. exceededMemory (secondary)

The most likely cause, supported by the counts above but not reproduced as an OOM:
- The budget object is serial.
- In the loop, each start sent a burst of read/settle RPCs (the production peak was 732,509 budget DO requests in an hour). Every reserve and summary ran two O(N) SUMs over the growing call ledger, about 200k rows per reservation at 100k calls.
- So requests queued on one object while each held its arguments and receipts, which are copied across two hops (business → budget, budget → SQLite).

Part 66 removes each factor: the loop (§2), the per-call O(N) (§3, 9 rows), and the burst (the guard: backoff, breaker and one shared summary).

Not changed, noted for later: every business-object start runs `PRAGMA foreign_key_check` (an integrity check of the whole database), which grows with the data. That is ~37 k rows per start at the test size.

## 5. Other rows-read hygiene

The cost66 runtime step adds these indexes:
- `web_provider_attempts(state)`, for the UNKNOWN counts of 系统状态/总览 and the start's recovery.
- `web_operation_metrics(day, operation_id)`, for the 31-day 技术指标 join.
- `web_guest_retention(state, expires_at)`.
- Three on `web_cocreation_submissions`, for the 共创收件箱 orders: all, by status, and 已处理 by processed time.

Rows per reply: v7 694,982 → 7,730; v8 1,089,896 → 8,486.

## Expected daily rows read at production size

- Business, no traffic, nothing stuck: the alarm is deleted when nothing is due, and the hourly owner-alert check wakes it, ~24 runs × ~1.4 k ≈ **35 k rows/day**. With one stuck item of each kind (the worst case found): ≤ 20 runs/hour × ~2 k ≈ **1 M rows/day**. Before, the stuck alarm alone was **3.2–3.7 B rows/day** (the 134–155 M rows/hour floor).
- Per reply: ~7.7–8.5 k business rows and ~27–36 budget rows. Per business start: ~37 k rows (the foreign-key check, §4) and 1 summary RPC.
- So: total ≈ 1 M + ~9 k × replies/day + ~37 k × starts/day. For example, 1,000 replies and 200 starts a day ≈ **18 M rows/day**, below the 39 M/day before the regression. Today it is 3–5.5 B/day. Budget: ~36 rows per reply plus the cached summaries, versus 8–24 M/day today.

## Runtime steps and STOP codes (no migration)

| step | file | marker (version 1 + sha256) | STOP code | guard |
|---|---|---|---|---|
| budget totals (budget object) | `apps/server/cloudflare/web-budget-totals.ts` | `cf_web_budget_totals_schema` `a6a933a9…8981` | **`WEB_CLOUD_BUDGET_TOTALS_MISMATCH`** (own name without marker, other digest, changed DDL, totals ≠ SUM at install, a trigger's update not exactly one row) | exactly 5 names: `cf_web_budget_totals`, `_schema`, `_on_insert`, `_on_update`, `_on_delete` |
| cost66 (business object) | `apps/server/budget/web-cost66-schema.ts` | `web_cost66_schema` `1a396300…3875` | **`WEB_COST66_SCHEMA_MISMATCH`** (own name without marker, other digest, changed DDL) | exactly 8 names: `web_cost66_settled`, `_attempts_state`, `_metrics_day_op`, `_guest_due`, `_cocreation_recent`, `_cocreation_status`, `_cocreation_processed`, `web_cost66_schema` |

Neither step uses a GLOB. `tests/web/unit/web-runtime-step-names.test.ts` gained one additive test (no existing test touched): exact names, and no other step's pattern reaches them. An older Worker ignores both steps' objects, so a rollback is safe: the totals triggers keep the table exact under any code, and the extra index and table change no answer.

New non-STOP codes: `WEB_BUDGET_BACKOFF`, `WEB_BUDGET_UNAVAILABLE` (the guard), `WEB_OPERATOR_BUDGET_AUDIT_UNSUPPORTED`. New log events: `web_alarm_no_progress`, `web_budget_breaker_open` (fixed labels and numbers only).

## Tests

- `tests/web/load/web-alarm-stuck-66.load.test.ts`: production size, one stuck item of each kind. It asserts:
  - ≤ 10 runs per idle hour;
  - idle rows bounded (≤ 2,000) and not growing with size;
  - a real `wake()` served within 1 s;
  - each item, once its cause is gone, completes or keeps a real future due time.

  `PART66_BEFORE=1` produces the before figures.
- `tests/web/load/web-do-cost-66.load.test.ts`: MEASURE (page open, text reply, voice + v8 reply, idle minute, failing minute, restarts), rows per reservation from 1k to 100k, and the LOAD of 8 voice + v8 replies. It asserts:
  - budget RPCs per reply ≤ paid stages × 2;
  - idle minute ≤ 2 budget RPCs;
  - rows per reservation constant;
  - no read/settle on a start.
- Unit tests:
  - `web-queue-alarm-66` (backoff, one event, wake ≤ 1 s, progress, other sources on time);
  - `web-budget-guard-66`;
  - `web-budget-totals-66`;
  - `web-cost66-schema` (install, STOP, plans);
  - `web-operation-status-66`;
  - the #115 names test.
- No existing test was edited or deleted. No ledger-position assertion was touched.

---

# Part 66b — remove what Part 66 only throttled

Goal (owner's review of #127): with no traffic almost nothing runs, and cost scales only with replies. Part 66 slowed the stuck
items down (≤ 10 runs/hour); 66b ends them. All figures below are from `tests/web/load/web-idle-66b.load.test.ts` on the real business
object in workerd at production size (100,005 replies, 100,017 provider calls, 133,340 guests and principals, cloned from real
replies). "Before" is the same test on `origin/main` after #127 (`PART66B_BEFORE=1`), with the same seed.

**About production data.** No production rows were available to this work: the 15 unconfirmed calls (7 provider + 8 external) and the
stuck replies were not inspected row by row. The causes below come from every refusal path in the code, each reproduced in a test with
its real cause (no test trigger), plus one bug the reproduction found that matches the 7 / 8 mismatch.

## 1. Replies whose end the ledger refused

**Why.** Since Part 54, closing a reply never depended on settling its UNKNOWN call: `terminate` marks the call UNKNOWN (money held,
slot freed) and ends the reply as failed. What refused the end was the reply's own bookkeeping no longer matching what `terminate`
checks (strictly, by design for a normal end):

- `WEB_QUOTA_STATE_INVALID`: a trial counter it must give back (IP window, IP lifetime, the player's `trial_reserved`) was already 0,
  or the IP window row was gone;
- `WEB_OPERATION_STALE`: the reply was open but its quota was already `released` (or not `reserved`);
- `WEB_EXTERNAL_BUDGET_INVALID`: a never-sent call's running-slot ticket was already given back;
- the legacy statuses `unknown` and `retryable_failed`, written before Part 54 and never written now, whose deadline end hit one of the
  above.

**A real bug found on the way.** After a restart mid-call, `recover()` / `terminate` marked only the EXTERNAL attempt UNKNOWN; the
provider ledger's row stayed `sent` for ever: its money held and invisible in 未确认的调用 (the external page showed 8, the provider
page 7). `closeOpenAttempts` now marks such a row UNKNOWN too, with the code `WEB_REPLY_ENDED_UNCONFIRMED`.

**What ends them now.** When the ledger refuses an end, the executor calls `WebDispatchLedger.forceEnd` in the same pass: one
transaction (current coordinator only) that sets the reply `failed` / quota `released` (the player sees the normal failure state),
marks every open call UNKNOWN (sent) or not-dispatched (never sent), gives back each counter and ticket that is still held and NEVER
below 0, and returns what did not match as fixed labels (`quota_state`, `ip_window`, `ip_lifetime`, `principal`, `external_ticket`,
`provider_hold`; logged once as `web_reply_end_forced`, no id). The UNKNOWN rule is unchanged: the call is never retried and its reservation never
released; it stays in 未确认的调用 for the owner. The reply is final, so it is never due again. Only if `forceEnd` itself throws
(something else entirely) does the reply go to the shared refused round, with its reason kept as the executor's `lastError`.

## 2. Expired guests whose purge kept failing (privacy)

**Why the purges failed.**

- `WEB_RETENTION_SCOPE_UNSAFE` at `markExpired`: an expired guest with an ENTITLED reply in flight was accepted only for a signup-bonus
  or a trial-extra reply (a `web_free_operations` row). Points, a key holder's free reply or the player's own key have no such row,
  so that guest was refused for ever.
- `WEB_QUOTA_STATE_INVALID` at `markExpired`: the same strict trial-counter release as §1, on drifted counters.
- `clearDatabase` ran a WHOLE-database `PRAGMA foreign_key_check`: one violating row anywhere (any table, any player) refused every
  purge, and each attempt read every row of the database.
- (Test-seed note: a guest whose world has other principals, a world policy, or the purge gate set is refused on purpose; unchanged.)

**What ends them now.** `markExpired` accepts any entitled reply without an IP window (none of them holds a trial slot) and gives back
trial counters tolerantly (never below 0). `clearDatabase` no longer runs the whole-database check (SQLite enforces every foreign key on
every write; the full check moved to §4). What still truly cannot be purged gets a state of its own: **无法清除 (held)**.

- A database step (`markExpired`, `clearDatabase`) that fails will fail again with the same data and the same code (this object is the
  only writer), so the guest is held at once. The network step (`eraseAudio`, the media bucket) keeps the 1 min / 5 min / 30 min
  backoff and is held after its 4th failure in a row. Before, every failing guest was retried every 6 h for ever.
- A held guest is never retried by the alarm (its id is excluded from the due-time queries). It is retried once by the next deploy
  (a new code version) and by the owner's **重试清除** on 系统状态.
- 系统状态 shows the count (`retention.held`, 无法清除) and marks each held row; the 总览 warning counts held guests as failing purges;
  the owner gets ONE alert per newly held guest (`purge-held`, a high-water mark: no repeat while the count stands).

## 3. The no-progress guard is a safety net that alerts

`web_alarm_no_progress` is recorded (`recordAlarmStuck`, fixed source names only) and mailed by the hourly owner-alert check as
`alarm-stuck`, at most once per source per UTC day. In the 66b load test, with every former stuck kind present, the guard fires 0
times (before: 7 events in the same simulated hour). `tests/web/load/web-alarm-stuck-66.load.test.ts` (Part 66, trigger-forced
failures) still bounds what the guard does when something new gets stuck.

## 4. The full foreign-key check: once per deploy and on demand

Removed from every start (`apps/server/cloudflare/web-store.ts` now only asserts `PRAGMA foreign_keys=1`). It runs:

- once per deploy: the first start of a new code version (`WEB_BUILD_COMMIT`, stamped by the package script; else Cloudflare's
  optional `version_metadata` binding `CF_VERSION`; else `unversioned`), recorded in `web_cost66b_fk_checks`. Every later start of that
  version reads one row. A version whose check found violations still refuses every start (`WEB_CLOUD_FOREIGN_KEYS_INVALID`), as
  every start did before;
- on demand: 系统状态 → **完整性检查** (owner only, idempotent per request id, one audit row `integrity-checked` with the count).

系统状态 shows the latest result (when, 部署时 / 手动, how many violating rows, in which tables; never a row).

The budget grant check (one summary RPC) is likewise once per code version + configuration (key-value `budget:grant-checked`).

## 5. recoverKnown reads only what is pending

`web_cost66b_pending` holds one row per provider call whose bill is known locally and not yet confirmed settled in the budget Worker.
Two triggers fill it in the same statement that makes a call known; `settleAttempt` empties it when the budget Worker accepted.
A start reads this queue (0 rows when nothing is pending) instead of walking every known call ever made. The install backfills it once
with the known calls Part 66's settled marks do not cover.

## 6. While a reply is in flight

Nothing needs polling. Since Part 54 the business awaits each provider call; when it settles, the executor wakes the alarm, which claims
the next stage. Measured: one voice reply = 4 alarm runs (accept, text done, publish, the settle tail). The one case that still ran the
alarm every second was a ready stage while every slot of its kind was taken: it is now due only when a slot is free, otherwise at the
coordinator heartbeat (lease 30 s, renewed at ⅓ before its end), with the running stage's settle waking it earlier. While a call is open
the only scheduled run is that heartbeat (≤ 1 per ~20 s, index-bounded: `status IN (…)` reads), which keeps the coordinator lease
alive; the reply's deadline (`TEXT_CALL_TIMEOUT_MS` / `SPEECH_CALL_TIMEOUT_MS` plus margin) ends a call that never returns.

## Also found while measuring at production size

- **A Part 66 regression on every reply**: its index `web_provider_attempts(state)` made SQLite choose it over the primary key for
  five per-reply lookups (`operation_id=? AND … state=…`), each reading every known call ever made: **~300k rows per reply** at 100k
  calls. The lookups now say `+state` (same answer, primary key). Reply: 311k → 7.8k rows.
- **A guest purge read ~3.2M rows** (the lifecycle audit and the cleaners look up the guest's replies and events by world; neither table
  had an index for it, and `web_local_events`' only operation index is partial). The 66b step adds `web_operations(world_id)`,
  `web_local_events(world_id)` and `web_local_events(operation_id)`, and the audit walks the guest's replies when the table has a
  full operation_id index. Per purge: ~3.2M → a few thousand rows (mostly schema reads).
- **A start read ~38k schema rows**: ~40 runtime steps each check their own objects in `sqlite_master` (~950 entries, a scan each).
  The store's in-memory copy (Part 66: `store.has`) now also keeps each statement and answers the steps' exact lookup shapes
  (by name, by a list of names, by prefix, a family's count); anything else still goes to SQLite. Proven equal to SQLite's answers on
  the real schema (`web-schema-memo-66b.integration.test.ts`). Start: 38k → 1.1k rows (one schema read).

## 7. P1 from production: the stuck purge (clearDatabase / web_turn_bubbles, 29 times)

**Cause.** The cleaner did delete `web_turn_bubbles` (`purgeTurnsWorld`), but the purge never reached it. Before deleting anything,
`clearDatabase` runs the lifecycle audit's SOURCE phase. In provider mode that phase refuses any table with an `operation_id` column
that holds a row of the world's replies, unless the table is on its list of reply content the same transaction deletes
(`operationContent`). A bubble gets the reply's `operation_id` once it becomes a turn (Part 36), and `web_turn_bubbles` was only on
the by-world list (`handled`), so every guest who had chatted in bubbles failed `audit_source` / `web_turn_bubbles` on every sweep,
with their data kept. Reproduced exactly (`web-retention-bubbles-66b`, without a rating: that table and that sub).

**The same audit found five more refusals of this kind**, each making every player who used the feature unpurgeable:

| table / check | who was stuck | fix |
|---|---|---|
| `web_turn_bubbles` (operation_id) | anyone who chatted in bubbles | the source phase skips `handled` tables (deleted in the same transaction, checked gone in the cleared phase) |
| `web_feedback` (operation_id) | anyone who rated a reply 👍 / 👎 | same |
| `web_byok_operations` (operation_id), `web_byok_keys` (world_id) | anyone with a saved API key | both added to `handled` (purgeByokWorld HARD-deletes them; byokResidue checks) |
| WEB_RETENTION_UNRECOGNIZED_CONTENT | anyone who sent two bubbles in a row (only the LAST bubble is the reply's input message) | the source check recognises a bubble's own message |
| `web_conversation_deletions` (world_id) | any player one of whose conversations the owner deleted (删除对话) | a shell (ids and times; its audio erase reads it) |

Also: the character / conversation deletion audit refused a conversation holding a BYOK reply (`web_byok_operations`); added to its
list (purgeByokOperations deletes it). And a failure recorded by an older code version no longer waits out its backoff: the first sweep
of a new version retries it (`RetentionLedger.version`), so the production guest (29 failures, 6 h backoff) is purged by the first
sweep after the deploy (tested from that exact ledger state). If it still failed, a database step is now held at once (无法清除).

**The table audit.** `apps/server/admission/web-retention-plan.ts` lists every table of the live business schema with a player,
world, principal, account, owner, conversation, operation, submission or grant id, an email, a 玩家编号 or a keyed IP hash
(158 tables: 82 purged, 26 shells, 10 anonymous, 37 legacy, 3 transient), each with its fate and reason:

- **purged** (deleted with the player in the purge transaction): the chat (`messages`, `jobs`, memory, relationship, scene, outbox,
  dialogue bubbles), every reply content table, Part 36 bubbles / ratings / rating requests, broadcasts received, share links and
  their requests, **BYOK** (keys — sealed values, hard DELETE —, selection, requests, voice days, per-reply rows), **co-creation**
  (ideas, answers, wordings, item marks, members, ratings, relations, **world background suggestions**), the login, email codes,
  名片, welcome line, signup bonus, points, model choice, invite allowances, 玩家编号, review code and banner, legacy invite rows.
- **shell** (ids, enums, times, counters, digests; no content): the world / characters / conversation / contact rows, the principal,
  the reply and its call ledgers (money held and charged; an UNKNOWN call stays held), per-reply metrics and enums, the retention
  row, erased-file records, R2 intents, the deletion records (character and conversation), revoked sessions and invite grants, the
  co-creation 整理 call ledger (its text NULLed) and the owner's adoption receipt.
- **anonymous, kept by design**: `web_bonus_emails` (an HMAC so a deleted address cannot take the bonus twice), `web_closed_accounts`
  (玩家编号, review code, two times; the audit asserts no other column), the keyed IP hash limits (`web_ip_windows`,
  `web_ip_lifetime_quota`, `web_signup_ip_daily`, `web_invite_attempt_windows`, `web_local_guest_budget`: a purge must not reset an IP),
  `web_scheduler_state` (one fairness pointer, overwritten), the staff tables (`web_admin_members`, `web_admin_challenges`: staff email).
  `web_memelib_queue` (memes 待审) holds a term, a meaning and a player COUNT, no identity column, so it is outside the plan by design.
- **legacy** (37 pre-web prototype tables no current code writes): the audit refuses a purge while one holds a row of the world.
- **transient**: the three purge fences.

**The guard** (`web-retention-plan-66b`) reads the live workerd business schema (all migrations and every runtime step, BYOK's
included) and fails if a player-linked table is not in the plan, if a plan entry names no table, or if the plan disagrees with the
audit's lists (a purged table the source audit would refuse, a shell the cleared audit would refuse, a kept table on a list that lets
rows pass). Checked by mutation: removing `web_byok_keys` from the audit's list fails it with that table named.

## Before / after (production size, same seed)

| | before (main after #127) | after (66b) |
|---|---|---|
| **1 idle hour**, one item of every former stuck kind (§1 ×4, §2 ×3) | ~38 runs/hour (30 runs in the first 47 simulated min), **9.58M rows** (3.17M per purge attempt), 7 guard events; 4 of 5 replies still open, 0 of 3 guests purged | **1 run, 8.1k rows** (it ends the 5 replies, purges 2 guests, holds 1), **0 guard events**; next due in 7 days |
| the hour after | 5 runs in the sample, still stuck | **0 runs** |
| **business start**, nothing pending | ~605k rows (567k full FK check + ~38k schema) + 1 budget RPC (at this seed main's start refuses: the clones break foreign keys) | **1.1k rows, 0 budget RPCs** |
| **one voice reply** | 311k rows, 4 alarm runs, 6 budget RPCs (3 reserve + 3 settle) | **7.8k rows, 4 alarm runs, 6 budget RPCs** |

Small-size Part 66 figures for comparison: a reply 7.7–8.5k rows / 6–8 RPCs; a start ~37k rows + 1 RPC.

## What still costs, and why

- **Per reply** (~7.8k rows, 3 reserve + 3 settle RPCs, 4 alarm runs): the reply's own work — admission, three paid stages each reserved
  before the call and settled after (the budget invariant), publication, and the settle tail. Scales with replies only.
- **Per open call: the coordinator heartbeat** (≤ 1 alarm run per ~20 s, index-bounded): keeps the single-writer lease alive so a dead
  instance's lease cannot block the next one; ends with the call.
- **Per business start** (~1.1k rows, 0 RPCs): one read of the schema (~950 entries; grows with the schema, not the data) for the
  runtime steps' digest checks, plus the version/flag reads of the first request.
- **Per deploy** (once per code version): the full foreign-key check (~570k rows at 100k replies; grows with the data, once per deploy
  only) and one grant-check summary RPC.
- **Per expired guest** (once): the purge of that guest's rows plus ~6k schema rows (the lifecycle audit lists every table and its
  columns, by design, so an unknown table fails closed).
- **Idle**: no run unless something is due. With owner alerts on, the hourly alert check wakes the alarm (24 runs/day, Part 66: ~1.4k
  rows each). The retention due time and the daily stats close are index reads.
- **Held guests (无法清除)**: their data stays until the cause is fixed — a privacy cost, surfaced as a count, a row marker and one alert,
  never as a retry loop.

## Runtime step, STOP code, alerts (no migration)

| step | file | marker (version 1 + sha256) | STOP code | guard |
|---|---|---|---|---|
| cost66b (business object) | `apps/server/budget/web-cost66b-schema.ts` | `web_cost66b_schema` `02c02440…3a40` | **`WEB_COST66B_SCHEMA_MISMATCH`** (own name without marker, other digest, changed DDL) | exactly 8 names: `web_cost66b_pending`, `_known_insert`, `_known_update`, `_fk_checks`, `_operations_world`, `_local_events_world`, `_local_events_operation`, `web_cost66b_schema` |

No numbered migration: `expected-migrations` is byte-identical (131). An older Worker ignores the step's objects (a queue nobody reads,
a record nobody reads, three extra indexes), so a rollback is safe. New owner alerts: `purge-held` (有玩家数据无法清除), `alarm-stuck`
(后台任务没有进展). New admin routes (owner only, CSRF/Origin as every admin route): `system/integrity-check { requestId }`,
`system/retention-retry {}`. New non-STOP codes: `WEB_REPLY_ENDED_UNCONFIRMED` (an unknown-call reason), `WEB_CODE_VERSION_INVALID`.
New log event: `web_reply_end_forced` (refusal code + drift labels).

## 66b tests

- `tests/web/integration/retention/web-retention-bubbles-66b.integration.test.ts` (P1): a guest who chats in two bubbles through the real
  route, rates the reply, shares it, has a saved key with a BYOK reply and a conversation the owner deleted, is purged by the next
  sweep (only shells left; the audit clean); and the production ledger state (29 failures, backoff running, no version) is purged
  by the first sweep of the new version. Both fail on main.
- `tests/web/integration/web-retention-plan-66b.integration.test.ts`: the retention-plan guard (§7).
- Fixtures: the real-HTTP fixture's alarm now closes batches of bubbles as business.ts does (`turns` passed to WebCloudExecutor);
  the retention-world fixture gains `/fixture/world/schema` (names and columns only), `seed-byok` and `seed-conversation-deletion`.
- `tests/web/load/web-idle-66b.load.test.ts` (the table above; ceilings: idle hour ≤ 2 runs, ≤ 20k rows, 0 guard events, nothing due
  after, every reply failed/released, UNKNOWN calls unchanged, 2 purged + 1 held, second hour ≤ 1 run; start ≤ 2k rows and 0 RPCs;
  reply ≤ 8 alarm runs, ≤ 8 RPCs, ≤ 20k rows).
- `tests/web/integration/admission/web-force-end-66b.integration.test.ts`: each refusal reason ends once; UNKNOWN stays UNKNOWN; stale coordinator
  refused.
- `tests/web/integration/migrations/web-schema-memo-66b.integration.test.ts`; `tests/web/unit/budget/web-cost66b-schema.test.ts`; the names test (one
  additive test); `web-alerts` (two additive tests); the 17g world test (one additive test: the media ladder ending in 无法清除);
  `system-pages-22b` (one additive test).
- **Expectations changed on purpose** (existing tests changed because the behaviour they pinned is what the owner asked to remove; each commented in
  place): the 17g backoff test (a failing database step is now held at once instead of 1 / 5 / 30 min then every 6 h for ever) and the
  22a2 health test (same: held, counted apart from `failing`, finished by 重试清除); `web-system-admin-22b` (the status view's key list
  gains `integrity`); the 24b-6b console checks (`scripts/console-24b6b-checks.ts`, and its unit `console-24b6b.test.ts`): the
  hint sentence under the failure table, and the cleanup section may now hold the owner's 完整性检查 / 重试清除 buttons (any other
  button still fails). The retention ledger omits `held` while empty, so its stored shape is unchanged (no test edit needed).

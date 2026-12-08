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
  - The schema-existence checks (`SELECT 1 FROM sqlite_master WHERE name=…`, 939 rows each) are answered from a per-object cache that DDL drops. A rolled-back transaction drops it only if it ran DDL.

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

LOAD (`tests/web/load/web-do-cost-66.load.test.ts`): 8 concurrent voice + v8 replies with a 100k-row ledger. All published with no hangs. Budget RPCs 64 for 32 paid stages, before and after. Budget rows read went from 6,401,120 to 288, and business rows read from 3,275,858 to 38,976. Then, with the budget Worker throwing for 20 s, the RPCs stay bounded: no busy loop.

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

Rows per reply: v7 694,982 → 8,639; v8 1,089,896 → 9,696.

## Expected daily rows read at production size

- Business, no traffic, nothing stuck: the alarm is deleted when nothing is due, and the hourly owner-alert check wakes it, ~24 runs × ~1.4 k ≈ **35 k rows/day**. With one stuck item of each kind (the worst case found): ≤ 20 runs/hour × ~2 k ≈ **1 M rows/day**. Before, the stuck alarm alone was **3.2–3.7 B rows/day** (the 134–155 M rows/hour floor).
- Per reply: ~8.6–9.7 k business rows and ~27–36 budget rows. Per business start: ~37 k rows (the foreign-key check, §4) and 1 summary RPC.
- So: total ≈ 1 M + ~10 k × replies/day + ~37 k × starts/day. For example, 1,000 replies and 200 starts a day ≈ **18 M rows/day**, below the 39 M/day before the regression. Today it is 3–5.5 B/day. Budget: ~36 rows per reply plus the cached summaries, versus 8–24 M/day today.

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

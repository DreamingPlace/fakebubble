# Server tests by feature

Inventory against `ccc3beb4`. Each moved test has one feature directory between its test type and its original basename.
The inverse mapping is to remove that directory. For the individual pairs, use
`git diff --find-renames --name-status ccc3beb4 HEAD -- tests/web`. Paths not in the rename list are unchanged.

| Root under tests/web | Before | After | Moved | At root |
| --- | ---: | ---: | ---: | ---: |
| unit | 168 | 168 | 160 | 8 |
| integration | 151 | 151 | 150 | 1 |
| e2e | 5 | 5 | 0 | 5 |
| load | 5 | 5 | 0 | 5 |
| Total | 329 | 329 | 310 | 19 |

The ten e2e and load files keep their execution groups. The eight integration worker entry files and the shared
`controlled-provider.ts` stay in place; the load test also imports that provider.

## Direct references outside the test tree

These paths stay flat because production code or configuration names the file by path. Names below omit `.test.ts`.

| Test | Referencing source |
| --- | --- |
| unit/admin-error-sentences-24m | `apps/player-web/src/features/admin/error-sentences.ts` |
| unit/web-byok-63 | `apps/server/byok/web-byok-schema.ts` |
| unit/web-clip-takes-30 | `apps/server/characters/clip-direction-prompt.ts` |
| unit/web-kdf-32 | `config/web-v1.ts` |
| unit/web-operation-status-66 | `apps/server/admission/web-operation-status.ts` |
| unit/web-refusal-status-29 | `apps/server/platform/web-refusal-status.ts` |
| unit/web-runtime-step-names | Budget schema guards, budget totals and cast history. The scan still starts at the repository root. |
| unit/web-seed-character | `apps/server/generation/seed-prompt.ts` |
| integration/web-retention-plan-66b.integration | `apps/server/admission/web-retention-plan.ts` |

## Structural comparison

The TypeScript AST comparison paired files by root and basename. It resolved module specifiers, URLs and directory
calculations from each file's own location, and compared repository-relative strings without rebasing them. The only
missing URL target on either side is the deliberately absent `132_cast_history.sql` in the cast merge guard.

- The sorted multiset of 2,049 `test` and five `t.test` name expressions is identical. These are declaration sites,
  not runtime test totals: loops can register multiple cases. Both sides have 14,752 `assert.*` calls.
- 3,359 static module references, 32 dynamic imports, nine import types, 121 module-relative URLs, three directory
  calculations and 226 repository-relative strings match. The eight sibling worker targets and prompt snapshot
  directory resolve to the original locations. The BYOK scan's full test path matches only itself in both inventories.
- All 329 syntax trees match after the path substitutions, ignoring formatting. The long-chat cases in
  `unit/turns/web-turn-request-36.test.ts` and `integration/stats/web-stats-22c-http.integration.test.ts` retain
  their inputs and assertions. This comparison does not execute the tests.

## Resources to consider before parallel runs

Static inventory, not a scheduling policy. Names below omit the common `web-` prefix and test suffix.

| Resource | Tests and features |
| --- | --- |
| Local HTTPS, in process | Unit retention: data-lifecycle-http. Integration admission: opening-26a-flow; characters: welcome-choice-24k2; conversation: share-45; identity: player-accounts-local; providers: provider-server. |
| Local HTTPS, server subprocess | All five e2e files and load/local-c start `scripts/web-v1.ts`. These and the six in-process servers use the same default port 18491, configurable by `WEB_CHECK_PORT` (18491–18506). A literal Origin in a synthetic request is not a listener. |
| Ephemeral HTTP | Unit player: favicon, local-static-csp and player-build listen on port 0. |
| Shared build output | e2e/player-static-c temporarily replaces, mutates and restores `apps/player-web/dist`. Local static handlers can read that tree. The five player unit builds use private output directories. |
| Wall time | Identity: kdf-32 compares worst poll times. Turns: turns-36 checks quiet windows. Memory: embed-query and generation: text-stage-limits-54 bound waits. Load: reply-load-54 checks p95, do-cost-66 measures minute windows, local-c exercises concurrency. The e2e load and restart cases and unit conversation/broadcast-42 also report timings. |
| Other load work | load/alarm-stuck-66 and load/idle-66b exercise workerd alarms and counters with simulated time. In all, 79 files use Miniflare directly, the Cloudflare runtime helper or topology54. |
| Other Node children | Unit budget: provider-budget, vertical-metering; cast: cast-file-24b5 and cast-file-24b8; platform: local-executor. Integration admission: admission; audio: private-audio-107; budget: dispatch-ledger; cloudflare: cloudflare-production; conversation: vertical-108; platform: local-109 and marker-durability; turns: failed-receipt-106. Unit platform/store uses worker threads. |
| Checkout files | Local instances share the checkout's `runtime/web-v1/public/db` parent. Unit security/log-fields and byok/byok-removed read the Git inventory. Generation/prompt-snapshots writes shared JSON only in explicit update mode. |
| Process state | Platform/local-config and public-config change environment variables; player/first-screen-48 replaces caches. BYOK, identity/registered-claims-17i and turns telemetry or failure tests intercept console output. Admin/system-admin-22b mocks timers. 22 files directly register the SQL loader. |

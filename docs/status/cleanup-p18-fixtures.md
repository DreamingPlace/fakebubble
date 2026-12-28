# Worker fixture construction

Base: `61141588`. The counts here describe this change, not test discovery rules.

## What is shared

- `tests/cloudflare/runtime.ts` resolves HTTP and retention options into the existing local runtime. Each call snapshots its
  switches in the business worker's JSON binding. The four named variant classes keep their original Durable Object
  namespaces. Plain HTTP has no preview budget or generation service. Only preview modes add both. Direction implies
  speech; the two rehearsal modes select their respective generation services. World retention sets its three switches
  in its constructor, including model choice, so the inherited cross-path, system and stats fixtures keep them.
- The local runner and three production-shaped setups use the same module/compatibility settings builder, outbound
  refusal and persistent Miniflare lifecycle. Each runtime gets its own directory; only restart reuses it. The three
  copies of the driver, edge, business, budget and generation graph now live once in `topology-54.ts`. Production,
  upgrade and measurement retain separate entries, grants, environment, shells and log capture. The callers still
  assert HTTP status and zero external requests. The KDF self-binding and intercepted verification fetch are not this graph.
- Seven STATE dispatchers now use `worker-fixture.ts`. Only schema, metrics and runtime steps accept an object query.
  The same helper supplies the fixture identity and application config. Business and runtime steps share real store
  construction and transactional provider seeding. Legacy resume, approved inline footers and the call counter stay
  business-only. The golden worker still restores before opening the store, inspects all markers and objects, and
  repeats startup with the same BYOK choice. It does not inherit the business, HTTP or schema routes.

## Measurements

| Scope | Before | After |
| --- | ---: | ---: |
| Worker entry files | 40 | 32 |
| Worker entry lines | 5,794 | 5,601 |
| All TypeScript under tests/web/fixtures | 8,876 | 8,759 |
| Same plus tests/cloudflare/runtime.ts | 8,961 | 8,906 |
| Same plus all integration tests | 55,140 | 54,563 |

Lines count LF bytes. Eight configuration modules and their mutable feature switches are gone. The 27 HTTP and
retention construction sites in 25 tests now specify the features instead of repeating paths and wiring. The two
other changed consumers share the production graph. No test paths changed. Across the five test roots, TypeScript
call expressions whose callee is an `assert` property access match by file, method order and exact text: 14,752
server and 4,207 component calls in 412 files. The worker baseline drops from 39 (40 with the temporary raise)
to 32; removing the switches and describing the shared topology by role removes 16 tagged lines.

## Later merges

Base: `9359b1ea`. The worker entries drop from 31 to 24. Two entries merge only when they start the same Worker with the same
bindings, flags and start-up steps, or when one only adds to the other. The consumer map below keeps the names of its own base.

| Kept entry | Took in | Why the settings match |
| --- | --- | --- |
| `cross-path` | `retention-world`, `system` | One subclass chain over `http` with every player switch on. `system` differs only by the `PREVIEW_BUDGET` binding, and the system operations exist only when it is bound. |
| `character-deletion` | `character-deletion-24g`, `stats-deletion`, `offline-24l` | Same binding and bucket. The first two add routes only; the third also installs the availability step, which adds its own tables and changes no other object. |
| `schema` | `metrics` | Both keep only the raw storage, with no bucket, and let a request name its object. |
| `production-retention` | `production-113` | The same inspector; the schema-113 start is still selected by the `LEGACY_113` variable. |

`conversation-deletion-31` stays separate: its start rewrites the guarded deletion triggers. `runtime-steps` stays separate from
`schema`: it needs the bucket and loads the whole application (359 modules against 69).

## Consumer map

Each row names `tests/web/fixtures/cloudflare-<name>-worker.ts` on the base. Config rows merge as shown;
all other entries keep their role. Consumers are direct references, including imports and re-exports, not comments.
Names are relative to `tests/web/integration/` without `.integration.test.ts`; `load/` is relative to `tests/web/`
without `.load.test.ts`. An `@` means another fixture (worker shorthand or a helper basename). Follow those rows
for indirect consumers. Tests keep the same paths after consolidation.

| Worker | Decision and responsibility | Base consumers |
| --- | --- | --- |
| `alarm` | Fault: real alarms, blocked and uncertain stages. | `cloudflare/web-cloudflare-alarm` |
| `budget-66` | Topology/fault: RPC and SQL counts, ledger seeding, failing budget. | `migrations/web-schema-memo-66b`, `load/web-alarm-stuck-66`, `load/web-do-cost-66`, `load/web-idle-66b` |
| `budget` | Distinct: enabled and disabled budget RPC objects. | `budget/web-budget-topup-22b`, `cloudflare/web-cloudflare-budget` |
| `business-54` | Topology: per-invocation connection limit and hangs. | `@business-66`, `@topology-54` |
| `business-66` | Topology: SQL accounting and controlled alarm measurements. | `migrations/web-schema-memo-66b`, `stats/web-stats-22c-http`, `load/web-alarm-stuck-66`, `load/web-do-cost-66`, `load/web-idle-66b` |
| `business` | Shared: inline or R2 business store, transactional seed and media faults. | `@alarm`, `@character-deletion-24g`, `@character-deletion`, `@conversation-deletion-31`, `@http-all`, `@http-bonus`, `@http-review`, `@http`, `@offline-24l`, `@requeue-43`, `@retention-review`, `@retention`, `@retention-world`, `@stats-deletion`, `@stats`, `cloudflare/web-cloudflare-business`, `cloudflare/web-cloudflare-media` |
| `character-deletion-24g` | Distinct: account ledgers, retention gate and schema changes. | `@offline-24l`, `characters/web-character-deletion-24g` |
| `character-deletion` | Fault: character deletion and racing retention. | `@character-deletion-24g`, `@conversation-deletion-31`, `@stats-deletion`, `characters/web-character-deletion`, `cocreation/web-cocreation-deletion` |
| `conversation-deletion-31` | Distinct: deleting one live conversation. | `conversation/web-conversation-deletion-31` |
| `cross-path` | Distinct: old and new invite shapes and switches on the world fixture. | `@system`, `identity/web-player-shapes-22x`, `invites/web-invite-codes-http-22a2`, `invites/web-invite-cross-path-22a`, `invites/web-legacy-invite-purge-22a2`, `retention/web-retention-bubbles-66b`, `retention/web-retention-guest-24h`, `retention/web-retention-world-17g`, `web-retention-plan-66b` |
| `edge` | Topology: production edge, private DO fetch and aborts. | `cloudflare/web-cloudflare-edge` |
| `embed` | Distinct: local AI binding for embedding RPC. | `cloudflare/web-cloudflare-embeddings` |
| `generation-40` | Distinct: multi-provider rehearsal without owner-model RPC. | `rehearsal/web-rehearsal-40` |
| `generation-54` | Topology/fault: latency, hangs and concurrency model. | `@topology-54` |
| `generation-64` | Distinct: additional model discovery and synthetic Messages transport. | `byok/web-byok-rehearsal-64` |
| `generation` | Fault: controlled text, speech and direction transport. | `admin/web-admin-speech-29`, `audio/web-clip-direction-30`, `characters/web-character-preview`, `cloudflare/web-cloudflare-generation`, `cloudflare/web-cloudflare-production`, `migrations/web-deletion-upgrade-114` |
| `http-all` | Config → http: publicFreeTier + chatReview. | `conversation/web-broadcast-42`, `identity/web-delete-resignup-17f` |
| `http-bonus` | Config → http: publicFreeTier. | `admission/web-free-tier-17c`, `budget/web-signup-bonus-http`, `providers/web-offline-trial-24l` |
| `http-direction-30` | Config → http: direction (includes speech). | `audio/web-clip-direction-30` |
| `http-review` | Config → http: chatReview when on. | `review/web-chat-review-http` |
| `http-speech-29` | Config → http: speech without direction. | `admin/web-admin-speech-29` |
| `http` | Shared: HTTP, previews, mail, alarm, budget and generation bindings. | `@cross-path`, `@edge`, `@http-all`, `@http-bonus`, `@http-direction-30`, `@http-review`, `@http-speech-29`, `@rehearsal-40`, `@rehearsal-64`, `@retention-world`, `@stats`, `@system`, `admin/web-admin-read-limit`, `characters/web-character-preview`, `characters/web-public-catalog-48`, `cloudflare/web-cloudflare-http`, `cloudflare/web-cloudflare-stay-signed-in`, `cocreation/web-cocreation-http`, `identity/web-player-accounts-http`, `invites/web-provider-invite-client`, `platform/web-public-readiness-http`, `review/web-chat-review-http` |
| `kdf-32` | Topology: KDF self-binding and responsiveness probe. | `@measure-kdf-32`, `identity/web-kdf-32` |
| `metrics` | Migration: historical upgrades, storage authorities and var validation. | `budget/web-signup-bonus-migration`, `cocreation/web-cocreation-migration`, `identity/web-player-login-migration`, `memory/web-embedding-migration`, `memory/web-memory-metrics-migration`, `memory/web-memory-migration`, `migrations/web-stage-metrics-migration`, `providers/web-model-settings-migration`, `rehearsal/web-preview-workbench-migration`, `review/web-chat-review-migration` |
| `offline-24l` | Distinct: character withdrawal and restoration during operation. | `providers/web-offline-24l` |
| `production-113` | Migration/topology: legacy database for deletion upgrade. | `migrations/web-deletion-upgrade-114` |
| `production-retention` | Topology: retention inspector and separate operator switch. | `@business-54`, `@production-113`, `cloudflare/web-cloudflare-production` |
| `rehearsal-40` | Config → http: rehearsal + generation-40. | `rehearsal/web-rehearsal-40` |
| `rehearsal-64` | Config → http: rehearsal-byok + generation-64. | `byok/web-byok-rehearsal-64` |
| `requeue-43` | Restart/fault: persist intent and holds, hang before send. | `cloudflare/web-cloudflare-requeue-43` |
| `retention-review` | Config → retention: chatReview when on. | `review/web-chat-review-retention` |
| `retention` | Fault: purge races, R2 erasure and provider outcomes. | `@character-deletion`, `@retention-review`, `admission/web-guest-grace`, `cloudflare/web-cloudflare-retention`, `cocreation/web-cocreation-retention`, `identity/web-player-accounts-keep`, `identity/web-player-accounts-retention`, `review/web-chat-review-retention` |
| `retention-world` | Fault: all-switch world, sweep backoff, speech and erase failure. | `@cross-path`, `invites/web-invite-tiers-http-22a` |
| `runtime-steps` | Schema: restore, dump and start twice on real R2 ledger, with marker inspection. | `migrations/web-runtime-steps-golden` |
| `schema` | Schema/restart: store contract, rollback, mismatch and persistence. | `cloudflare/web-cloudflare-schema` |
| `stats-deletion` | Distinct: statistics read restricted to the deletion variant. | `stats/web-stats-22c-deletion` |
| `stats` | Fault: provider hold/release, fallback, clock and statistics. | `stats/web-stats-22c-http`, `stats/web-stats-22d-http` |
| `system` | Distinct: system administration and budget observation. | `@stats`, `admin/web-system-admin-22b-http` |
| `turnstile` | Distinct: verification fetch intercepted at outbound service. | `cloudflare/web-cloudflare-turnstile-fetch` |
| `writer-37a` | Distinct: plain draft and forced guard tool. | `generation/web-writer-worker-37a` |

`@topology-54` originally serves `migrations/web-schema-memo-66b`, `stats/web-stats-22c-http`, `turns/web-reply-pipeline-54`, `turns/web-reply-roundtrips-54`, `turns/web-turns-36`, `load/web-alarm-stuck-66`, `load/web-do-cost-66`, `load/web-idle-66b`, `load/web-reply-load-54`. The production and upgrade tests now also import its
graph builder. All references through deleted config entries resolve to their indicated shared entry; the business
store and seed are now also consumed by `@runtime-steps`. The plain HTTP preview consumer selects `basic` and
keeps the original generation worker. The two conditional review consumers keep their off branches.

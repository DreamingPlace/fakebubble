# Cleanup P7: one ordered runtime-step registry

Branch `cleanup-p7`. No DDL string, digest input, marker table name or STOP code changed; no migration file, migration list or
`expected-migrations` input was touched (inline 56 + R2 56, last step 131, sha256 `a6f581dd…990a`). No pinned prompt or policy hash
changed. The reply path and the budget logic were not touched.

## What changed

Before, 34 runtime-step engines were installed from about 20 service constructors, in whatever order the constructors ran, and again
from `start()`. Now:

- `apps/server/generation/web-runtime-steps.ts` lists every engine of the business object once, in order (`WEB_RUNTIME_STEPS`, 36
  entries: 35 engines plus the DeepSeek price rows), and `installWebRuntimeSteps` runs them. `apps/server/platform/runtime-steps.ts`
  is the small runner it uses; each entry may carry a `when` condition (the engine's own upgrade policy stays inside the engine,
  `installWriterSetting`'s versioned steps included).
- The business object calls it once per object start, from `application()` and from `alarm()` (the alarm can be the first thing that
  runs after a deploy, before the application exists, so it asks first and a failure there is logged without blocking the cleanup
  sweep). The application is told the steps are done. A caller that builds the application directly (the local server, tests,
  fixtures) lets its constructor run them.
- The budget object keeps `installBudgetTotals` and registers it the same way (`BUDGET_RUNTIME_STEPS` in
  `apps/server/cloudflare/web-budget.ts`).
- Every install call in a service constructor was removed (the services no longer create their own tables); tests and fixtures that
  build a service on its own install the engine they need in their setup.

## The order, and why it is the order

It is the order the steps ran in on main (traced by instrumenting every install function; the reply-ends step, added to main since, sits where its constructor call ran): review-model tables, the price
rows, BYOK (only when BYOK is on), turns, feedback, admin schema, admin actions, writer setting, unknown calls, meme store, meme
library, cast docs and cast history (only when the cast tables exist), cost 66, cost 66b, reply ends, character catalog (which runs the welcome
lines inside its own transaction), materials, character deletion, conversation deletion, avatars, broadcast, share, clip takes,
profile import, availability, the four co-creation steps, character previews, owner ops, rehearsal, rehearsal erase, review compare,
admin speech.

(P8b narrowed every guard below to the step's own names, so the table no longer holds: [cleanup P8](cleanup-p8.md).)

The order matters only on a fresh database. Several engines guard a fresh install with `name GLOB 'web_xxx_*'`, wider than the names
the engine makes, and stop if any object of the family exists:

| guard | must run before |
| --- | --- |
| `installWebAdminSchema` (`web_admin_*`) | `installWebAdminActions`, `installWebAvailability` |
| `installWebCharacterCatalog` (`web_character_*`; 30 objects of five engines match) | `installWebCharacterMaterials`, `installWebCharacterDeletion`, `installWebAvatars`, `installWebCharacterPreviews`, `installWebOwnerOps` |
| `installWebCharacterPreviews` (`web_character_preview_*`) | `installWebOwnerOps` |
| `installRehearsal` (`web_rehearsal_*`) | `installRehearsalErase` |

Two steps also need another step's objects: conversation deletion refuses to start unless character deletion has run, and owner ops
widens the two preview guard triggers only if the preview tables exist. Every foreign key to another step's table points at an
earlier step. `tests/web/unit/migrations/web-runtime-steps.test.ts` derives these guards from the source and checks them against the order; P8
removes an entry there when it narrows the guard to exact names.

## Duplicate and moved calls

- `installWebOwnerOps` ran twice on main (from the application constructor and again from `enablePreviews`). It has one entry,
  after the preview step, the only place the second call mattered. On a fresh database the four owner-ops tables are therefore
  created later than before (their `rowid` order moved); their SQL and the marker rows are identical.
- `installWebAvailability` has one production call site on main (`enableAvailability()`, now removed). The second call the audit
  named is in a test fixture.
- `installCastHistory` is also called by the first draft write in `apps/server/cast/cast-store.ts`, on an old database. That call
  stays: the steps' own test (`web-cast-history-step`) asserts it, and `docs/DATA_BOUNDARY.md` states it. It is not a start-time call.
- The preview, rehearsal, compare and admin-speech steps are skipped when the start does not build those services
  (`EXTERNAL_CALLS` is not `true`, a local server without a preview runner), as they always were. Publication reads the preview
  tables when they exist, so installing them everywhere would change what it accepts. The business object now installs them at
  object start when `EXTERNAL_CALLS` is `true`; before, they were made when `start()` first built the services (after the grant check).

## Proof

- `tests/web/integration/migrations/web-runtime-steps-golden.integration.test.ts` starts a fresh database and an AE-shaped one (migration ledger
  131 plus the steps production had at ae9148a), each with BYOK off and on, in the Cloudflare runtime, and compares every object of
  `sqlite_master` (type, name, table, hash of the SQL) and every schema and marker row with a golden file generated on origin/main
  (`6d8034f`) with the same fixture. A second start must change nothing.
- `tests/web/unit/migrations/web-runtime-steps.test.ts`: every `export function install*` of the server code is in a registry (a new engine
  without an entry fails), nothing else calls an engine, the order respects every guard and foreign key, each step runs once.
- The esbuild metafile of the four Worker entry points, with every DDL string literal extracted by the TypeScript parser, gives the
  same multiset of hashes on main and on this branch (business 317, budget 8, generation 7, edge 0).

## For the next runtime step

A new engine declares its DDL, marker and STOP code with `defineStep` and installs it with `applyStep`
(`apps/server/platform/runtime-step-schema.ts`; see `cleanup-p8.md`), and gets one entry in `WEB_RUNTIME_STEPS` (or
`BUDGET_RUNTIME_STEPS`), listing its step in `schema`, at the position its guard and foreign keys need. A branch that adds a step
while this one is open registers it when it merges second.

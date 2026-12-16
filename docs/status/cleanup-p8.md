# Cleanup P8a: one runtime-step helper

No DDL string, digest input, marker table name or row, STOP code, migration file, `expected-migrations` input or retention-plan fate
changed (inline 56 + R2 56, last step 131, sha256 `a6f581dd…990a`). Each engine keeps its own upgrade policy: a versioned step
(`installWriterSetting`, v1 → v3) stays one-way.

## What changed

Before, every runtime-step engine computed its own sha256 digest and verified its own marker row. Now
`apps/server/platform/runtime-step-schema.ts` holds that once:

- `defineStep({ marker, markerDdl, stop, statements, digestOf? })` declares a step: its DDL, its marker table and its STOP code. The
  digest is the sha256 of the statements joined by `;\n` (the form every engine used); `digestOf` names the list when the digest also
  covers statements the step runs another way (triggers, a rebuild). The names the step creates are read from its own DDL.
- `applyStep(store, step, hooks)` installs it in one transaction: guard, statements, marker DDL, marker row; then it verifies the
  marker (one row, version 1, the digest) and, where the engine asked, the stored statements. Hooks carry what only one engine does:
  the pre-marker guard (`foreign`), a custom create (`create`: the material rebuild, the seeds, the budget backfill), and a check
  that runs on every start (`verified`: trigger counts, family name lists).
- `stepDigest`, `stepInstalled` and `verifyVersions` are the parts the two engines that cannot use `applyStep` share
  (`installWriterSetting`, `installWebCharacterCatalog`); `installWebCharacterDeletion` builds its step per call because its digest
  depends on the store.
- Each engine exports its step as `X_SCHEMA` and `RuntimeStep.schema` lists it in the registry (`WEB_RUNTIME_STEPS`,
  `BUDGET_RUNTIME_STEPS`), so a later change can walk every declared step.

The copies of the digest and marker code are gone from the engine files; a unit test scans the engine files and fails if one comes back.

## Normalisations (behaviour on a database the engines created is unchanged)

1. DDL always runs through `store.run`; thirteen engines used `store.all`.
2. The marker-installed check is `type='table' AND name=?` in every engine.
3. The marker version is checked as 1 in every engine. Eight engines used to ignore it; all eight markers carry `CHECK(version=1)`,
   so the check cannot fail on a database they made.
4. Seeds and backfills (review model, cost 66b, budget totals) run before the marker row, inside the same transaction. The final
   rows and the `sqlite_master` order are the same.
5. The marker rows are sorted in JavaScript, not by `ORDER BY version`: a foreign table with the marker's name and no `version`
   column now raises the STOP code instead of an SQL error.
6. The budget totals engine runs the shared helper through an adapter whose transaction is the object's own `transactionSync`.

## Proof

- `tests/web/integration/migrations/web-runtime-step-digests.integration.test.ts` pins the digest array of all 37 marker tables to
  the constants on origin/main.
- `tests/web/fixtures/runtime-steps-golden.json` is unchanged, and `web-runtime-steps-golden.integration.test.ts` passes.
- A dump of `sqlite_master` (type, name, sql, in order) and every marker row, for a fresh database and an AE-shaped one, BYOK off
  and on, and again after a second start, is byte-identical on origin/main and on this branch (`cmp`).
- `tests/web/unit/migrations/web-runtime-step-schema.test.ts`: the helper's behaviour, the query shapes it uses (the Cloudflare
  store answers only some `sqlite_master` shapes from its in-memory copy), marker damage cases, rollback, and the budget digest.

## Not changed

- `installWebAdminActions` has no marker and no digest (only `IF NOT EXISTS`); `installMissingDeepSeekPrices` is price rows.
- The pre-marker guards are still the GLOB / IN patterns each engine had: P8b replaces them with exact names.

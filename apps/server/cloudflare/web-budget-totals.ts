import { ensure } from '../../../packages/domain/errors.ts';
import { defineStep, applyStep, runStatements, type StepStore } from '../platform/runtime-step-schema.ts';
import type { SQLInputValue } from '../platform/store-contract.ts';
import { SchemaCopy } from './schema-copy.ts';
import type { DurableSQLStorage } from './store.ts';

/**
 * O(1) budget totals keep reservations, top-ups and summaries from scanning the full call ledger. Summing it on every
 * reservation would make total reads grow quadratically with the number of calls.
 *
 * `cf_web_budget_totals` keeps, per provider, exactly what that SUM computed: spent = SUM(charged_micros), held = SUM(held_micros of
 * the unsettled calls). Three triggers on cf_web_budget_calls keep it, inside the SAME statement (so the same transaction) as the
 * reservation's INSERT and the settlement's UPDATE. Triggers, not code: a rolled-back older Worker that knows nothing of this table
 * still keeps it exact, so a rollback and a later redeploy can never leave stale totals behind.
 *
 * A digest-checked RUNTIME BUDGET_TOTALS_SCHEMA of the budget object (no migration; the budget schema hash in cf_web_budget_meta is untouched):
 *   - install (once, when the marker is absent): none of the step's own names may exist; create the table and triggers, backfill
 *     from cf_web_budget_calls with the SUM above, write the marker, and check the totals equal that SUM;
 *   - every start: the marker holds this digest and the stored DDL of each object is the statement below (sqlite_master only).
 * STOP code: WEB_CLOUD_BUDGET_TOTALS_MISMATCH - an own name exists without the marker, the marker holds another digest, a stored
 * statement differs, or the backfilled totals do not equal the SUM.
 * Name guard: exactly the five names below, never a pattern (the #115 lesson, tests/web/unit/web-runtime-step-names.test.ts): the
 * meta / grants / calls / topups tables share the cf_web_budget_ prefix and must never be mistaken for this step's.
 *
 * The full recount stays, in the operator status path only (`audit`), where it reports any drift.
 */
const TABLE = 'cf_web_budget_totals';
const MARKER = 'cf_web_budget_totals_schema';
const ON_INSERT = 'cf_web_budget_totals_on_insert';
const ON_UPDATE = 'cf_web_budget_totals_on_update';
const ON_DELETE = 'cf_web_budget_totals_on_delete';
const MISMATCH = 'WEB_CLOUD_BUDGET_TOTALS_MISMATCH';

const spent = (row: 'NEW' | 'OLD') => `COALESCE(${row}.charged_micros,0)`;
const held = (row: 'NEW' | 'OLD') => `CASE WHEN ${row}.charged_micros IS NULL THEN ${row}.held_micros ELSE 0 END`;
const statements = [
  `CREATE TABLE ${TABLE}(provider TEXT PRIMARY KEY CHECK(provider IN ('deepseek','fish')),
  spent_micros INTEGER NOT NULL CHECK(spent_micros>=0),held_micros INTEGER NOT NULL CHECK(held_micros>=0)) STRICT`,
  `CREATE TRIGGER ${ON_INSERT} AFTER INSERT ON cf_web_budget_calls BEGIN
  UPDATE ${TABLE} SET spent_micros=spent_micros+${spent('NEW')},held_micros=held_micros+${held('NEW')} WHERE provider=NEW.provider;
  SELECT RAISE(ABORT,'${MISMATCH}') WHERE changes()<>1;
END`,
  `CREATE TRIGGER ${ON_UPDATE} AFTER UPDATE ON cf_web_budget_calls BEGIN
  UPDATE ${TABLE} SET spent_micros=spent_micros-${spent('OLD')},held_micros=held_micros-${held('OLD')} WHERE provider=OLD.provider;
  UPDATE ${TABLE} SET spent_micros=spent_micros+${spent('NEW')},held_micros=held_micros+${held('NEW')} WHERE provider=NEW.provider;
  SELECT RAISE(ABORT,'${MISMATCH}') WHERE changes()<>1;
END`,
  `CREATE TRIGGER ${ON_DELETE} AFTER DELETE ON cf_web_budget_calls BEGIN
  UPDATE ${TABLE} SET spent_micros=spent_micros-${spent('OLD')},held_micros=held_micros-${held('OLD')} WHERE provider=OLD.provider;
  SELECT RAISE(ABORT,'${MISMATCH}') WHERE changes()<>1;
END`,
];
const MARKER_DDL = `CREATE TABLE ${MARKER}(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT`;
export const BUDGET_TOTALS_SCHEMA = defineStep({ marker: MARKER, markerDdl: MARKER_DDL, stop: MISMATCH, statements });

/** The slow way: SUM over every call. Install's check and the operator's audit only, never a hot path. */
export function recountBudgetTotals(storage: DurableSQLStorage) {
  const rows = storage.sql
    .exec(
      `SELECT provider,COALESCE(SUM(charged_micros),0) spent,
      COALESCE(SUM(CASE WHEN charged_micros IS NULL THEN held_micros ELSE 0 END),0) held
      FROM cf_web_budget_calls GROUP BY provider`,
    )
    .toArray() as { provider: string; spent: number; held: number }[];
  return Object.fromEntries(
    (['deepseek', 'fish'] as const).map((provider) => {
      const row = rows.find((r) => r.provider === provider);
      return [provider, { spentMicros: row?.spent ?? 0, heldMicros: row?.held ?? 0 }];
    }),
  ) as Record<'deepseek' | 'fish', { spentMicros: number; heldMicros: number }>;
}
export function readBudgetTotals(storage: DurableSQLStorage, provider: string) {
  const row = storage.sql
    .exec(`SELECT spent_micros,held_micros FROM ${TABLE} WHERE provider=?`, provider)
    .toArray()[0] as { spent_micros: number; held_micros: number } | undefined;
  ensure(row, MISMATCH);
  return { spentMicros: row.spent_micros, heldMicros: row.held_micros };
}

/** What the shared step helper needs of the budget object's storage. It runs inside the object's own start transaction. */
const stepStore = (storage: DurableSQLStorage): StepStore => {
  const schema = new SchemaCopy(storage);
  const rows = (query: string, bindings: SQLInputValue[]) => {
    schema.ran(query);
    return storage.sql.exec(query, ...(bindings as (string | number)[])).toArray();
  };
  return {
    get: <T>(query: string, ...bindings: SQLInputValue[]) => rows(query, bindings)[0] as T | undefined,
    all: <T>(query: string, ...bindings: SQLInputValue[]) => rows(query, bindings) as T[],
    run: (query: string, ...bindings: SQLInputValue[]) => void rows(query, bindings),
    has: (name, type) => schema.has(name, type),
    transaction: <T>(work: () => T) => work(),
  };
};

/** Run inside the budget object's start transaction, after its own schema is verified. Idempotent. */
export function installBudgetTotals(storage: DurableSQLStorage) {
  applyStep(stepStore(storage), BUDGET_TOTALS_SCHEMA, {
    storedStatements: true,
    create: (target) => {
      runStatements(target, BUDGET_TOTALS_SCHEMA);
      const backfill = recountBudgetTotals(storage);
      for (const provider of ['deepseek', 'fish'] as const)
        target.run(
          `INSERT INTO ${TABLE}(provider,spent_micros,held_micros) VALUES (?,?,?)`,
          provider,
          backfill[provider].spentMicros,
          backfill[provider].heldMicros,
        );
      // The step's own check: what it installed is exactly the SUM it replaces.
      for (const provider of ['deepseek', 'fish'] as const)
        ensure(JSON.stringify(readBudgetTotals(storage, provider)) === JSON.stringify(backfill[provider]), MISMATCH);
    },
  });
}

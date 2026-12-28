import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { SchemaObjectType, SQLInputValue } from './store-contract.ts';

/**
 * The one digest-and-verify path of the runtime steps (`runtime-steps.ts` runs them in order; this file is what each of them does).
 * A step declares its DDL, its marker table and its STOP code with `defineStep` and installs with `applyStep`; nothing else hashes
 * a step's statements or compares a marker row. What a step keeps of its own: its upgrade policy (a versioned step, a trigger it
 * widens, rows it seeds), written as the `create` and `verified` hooks below.
 *
 * The marker is a table of ONE row `(1, sha256)`, the sha-256 of `parts.join(';\n')`: the step's statements, or the parts it names in
 * `digestOf` when the digest covers more than it creates (a trigger rebuilt in place). The digest inputs of an installed step never
 * change: a changed statement is a new step with its own marker, never an edit.
 *
 * Whether an object exists is asked with `store.has`, and its stored statement in the exact shape the Cloudflare store answers from its
 * in-memory copy of `sqlite_master` (`WebDurableStore`: SQL_IN); a differently worded question reads every schema row.
 */

/** What a step needs of a database. The budget object adapts its own storage to this. */
export interface StepStore {
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined;
  all<T>(sql: string, ...params: SQLInputValue[]): T[];
  run(sql: string, ...params: SQLInputValue[]): unknown;
  has(name: string, type?: SchemaObjectType): boolean;
  transaction<T>(work: () => T): T;
}

export interface SchemaStep {
  /** The marker table: one row `(1, sha256)`. */
  readonly marker: string;
  /** The marker's own DDL. `null` when the marker is one of `statements` (so that the digest covers it). */
  readonly markerDdl: string | null;
  /** The STOP code every mismatch of this step raises. */
  readonly stop: string;
  /** What the step creates, in creation order, marker excluded unless `markerDdl` is `null`. */
  readonly statements: readonly string[];
  readonly digest: string;
  /** Every table, index, trigger and view the statements and the marker create, read from the DDL text. */
  readonly names: readonly string[];
}

export const stepDigest = (parts: readonly string[]) => createHash('sha256').update(parts.join(';\n')).digest('hex');

const CREATED = /^\s*CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)/i;
/** The name a CREATE statement gives its object; `null` for any other statement a step runs (a seed row). */
export const createdName = (statement: string): string | null => CREATED.exec(statement)?.[1] ?? null;
const createdNames = (statements: readonly string[]) =>
  statements.flatMap((statement) => {
    const name = createdName(statement);
    return name === null ? [] : [name];
  });

export function defineStep(spec: {
  marker: string;
  markerDdl: string | null;
  stop: string;
  statements: readonly string[];
  /** The parts the digest covers, when that is more than `statements` (a trigger the step rebuilds in place). */
  digestOf?: readonly string[];
}): SchemaStep {
  const names = createdNames([...spec.statements, ...(spec.markerDdl === null ? [] : [spec.markerDdl])]);
  if (!names.includes(spec.marker))
    throw new Error(`${spec.stop}: the marker ${spec.marker} is created by no statement`);
  if (new Set(names).size !== names.length) throw new Error(`${spec.stop}: a name is created twice`);
  return { ...spec, digest: stepDigest(spec.digestOf ?? spec.statements), names };
}

/** Whether the step has run: its marker table exists. */
export const stepInstalled = (store: Pick<StepStore, 'has'>, step: Pick<SchemaStep, 'marker'>) =>
  store.has(step.marker, 'table');

/** Runs the step's statements, in order. */
export function runStatements(store: Pick<StepStore, 'run'>, step: SchemaStep) {
  for (const statement of step.statements) store.run(statement);
}

/** A versioned marker holds exactly one row per digest, numbered from 1 in the order given. */
export function verifyVersions(
  store: Pick<StepStore, 'all'>,
  marker: string,
  stop: string,
  digests: readonly string[],
) {
  // Read as a plain table and ordered here: a table of that name that has no `version` column is a mismatch, not an SQL error.
  const rows = store
    .all<{ version: number; sha256: string }>(`SELECT * FROM ${marker}`)
    .sort((a, b) => a.version - b.version);
  ensure(
    rows.length === digests.length && rows.every((row, at) => row.version === at + 1 && row.sha256 === digests[at]),
    stop,
  );
}

/** The marker holds exactly one row, version 1, with this step's digest. */
export const verifyMarker = (store: Pick<StepStore, 'all'>, step: SchemaStep) =>
  verifyVersions(store, step.marker, step.stop, [step.digest]);

/** The step's own objects as stored: name to SQL. One question, in the shape the Cloudflare store answers from memory (SQL_IN). */
function storedObjects(store: Pick<StepStore, 'all'>, names: readonly string[]) {
  return new Map(
    store
      .all<{ name: string; sql: string }>(
        `SELECT name,sql FROM sqlite_master WHERE name IN (${names.map(() => '?').join(',')})`,
        ...names,
      )
      .map((row) => [row.name, row.sql]),
  );
}

/** The names among `names` that exist, as objects of any kind. A step that cannot use `applyStep` guards its fresh install with this. */
export const existingNames = (store: Pick<StepStore, 'has'>, names: readonly string[]) =>
  names.filter((name) => store.has(name));

/** Every table, index and trigger the step creates is there. An object of the same prefix that is not the step's is none of its business. */
export const verifyObjectsPresent = (store: Pick<StepStore, 'has'>, step: SchemaStep) =>
  ensure(existingNames(store, step.names).length === step.names.length, step.stop);

/** Every object the step creates is stored as the statement that was digested: a table or trigger changed behind the marker is a mismatch. */
export function verifyStoredStatements(store: Pick<StepStore, 'all'>, step: SchemaStep) {
  const expected = new Map(
    [...step.statements, ...(step.markerDdl === null ? [] : [step.markerDdl])].flatMap((ddl) => {
      const name = createdName(ddl);
      return name === null ? [] : [[name, ddl] as const];
    }),
  );
  const stored = storedObjects(store, step.names);
  ensure(stored.size === expected.size && [...expected].every(([name, ddl]) => stored.get(name) === ddl), step.stop);
}

export interface StepHooks {
  /**
   * The fresh-install guard is the step's own names, exactly: a table, index or trigger the step is about to create that is already
   * there stops the start with the step's STOP code, and nothing else does (an object of another step with the same prefix is not
   * this step's). `unguarded`: no guard (the step's statements are `IF NOT EXISTS`).
   */
  readonly unguarded?: boolean;
  /** Objects the step rebuilds in place over one that already exists (a trigger of an earlier step it replaces): the guard leaves them out. */
  readonly replaces?: readonly string[];
  /** Also verify, at every start, that every object the step creates is there. */
  readonly present?: boolean;
  /** Replaces running the statements in order, for a step that copies rows or swaps a trigger while it creates. The marker follows. */
  readonly create?: (store: StepStore) => void;
  /** Every start, after the marker is verified: the step's own further checks and upgrades. */
  readonly verified?: (store: StepStore) => void;
  /** Also verify that every object is stored as its statement. */
  readonly storedStatements?: boolean;
}

/** Installs the step when its marker is absent (guard, create, marker) and verifies it either way, in one transaction. Idempotent. */
export function applyStep(store: StepStore, step: SchemaStep, hooks: StepHooks = {}) {
  store.transaction(() => {
    if (!stepInstalled(store, step)) {
      if (!hooks.unguarded) {
        const own = step.names.filter((name) => !hooks.replaces?.includes(name));
        ensure(existingNames(store, own).length === 0, step.stop);
      }
      (hooks.create ?? ((target: StepStore) => runStatements(target, step)))(store);
      if (step.markerDdl !== null) store.run(step.markerDdl);
      store.run(`INSERT INTO ${step.marker} VALUES (1,?)`, step.digest);
    }
    verifyMarker(store, step);
    if (hooks.present) verifyObjectsPresent(store, step);
    if (hooks.storedStatements) verifyStoredStatements(store, step);
    hooks.verified?.(store);
  });
}

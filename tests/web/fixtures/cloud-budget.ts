import { DatabaseSync } from 'node:sqlite';
import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import { WebCloudBudget } from '../../../apps/server/cloudflare/web-budget.ts';
import type { CloudBudgetAuthorization } from '../../../apps/server/budget/web-provider-budget-contract.ts';

/** node:sqlite through the DurableSQLStorage shape workerd gives the budget object. */
export function durableStorage(
  db = new DatabaseSync(':memory:'),
): DurableSQLStorage & { db: DatabaseSync; reads: number } {
  let depth = 0;
  const self = {
    db,
    reads: 0,
    sql: {
      exec(query: string, ...bindings: (string | number | null)[]) {
        // workerd runs several statements in one exec (the budget's two-table schema); node:sqlite's prepare takes one.
        if (!bindings.length && /^\s*CREATE TABLE[\s\S]*;\s*CREATE TABLE/.test(query)) {
          db.exec(query);
          return { toArray: () => [], next: () => ({ value: undefined, done: true }) } as never;
        }
        const statement = db.prepare(query);
        const reader = statement.columns().length > 0;
        const rows = reader ? (statement.all(...bindings) as Record<string, unknown>[]) : [];
        if (!reader) statement.run(...bindings);
        // A coarse stand-in for workerd's rowsRead: a full scan of the call ledger is what this test must never see.
        if (/FROM cf_web_budget_calls(?! WHERE id=)/.test(query)) self.reads++;
        let at = 0;
        return {
          toArray: () => rows,
          next: () => (at < rows.length ? { value: rows[at++]!, done: false } : { value: undefined, done: true }),
        } as never;
      },
    },
    transactionSync<T>(callback: () => T): T {
      const name = `s${depth++}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const result = callback();
        db.exec(`RELEASE ${name}`);
        return result;
      } catch (error) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw error;
      } finally {
        depth--;
      }
    },
  };
  return self;
}
export const cloudBudgetTarget = { accountId: 'a'.repeat(32), namespaceId: 'b'.repeat(32), objectId: 'c'.repeat(64) };
export const cloudBudgetGrants: CloudBudgetAuthorization[] = (['deepseek', 'fish'] as const).map((provider) => ({
  version: 1,
  id: `grant-${provider}`,
  ...cloudBudgetTarget,
  provider,
  micros: 3_000_000,
  priorSpentMicros: 0,
  priorHeldMicros: 0,
  createdAt: 1,
}));
/** The budget object's ledger, authorised for both providers. */
export function cloudBudget(clock: { now(): number }) {
  const budget = new WebCloudBudget(durableStorage(), clock, cloudBudgetTarget, cloudBudgetTarget.objectId);
  budget.initialize(cloudBudgetGrants);
  return budget;
}

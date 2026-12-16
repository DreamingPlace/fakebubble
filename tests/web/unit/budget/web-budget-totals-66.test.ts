import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { DurableSQLStorage } from '../../../../apps/server/cloudflare/store.ts';
import { WebCloudBudget } from '../../../../apps/server/cloudflare/web-budget.ts';
import {
  BUDGET_TOTALS_DIGEST,
  BUDGET_TOTALS_NAMES,
  installBudgetTotals,
} from '../../../../apps/server/cloudflare/web-budget-totals.ts';
import {
  budgetHash,
  type CloudBudgetAuthorization,
} from '../../../../apps/server/budget/web-provider-budget-contract.ts';

/**
 * the budget object's totals step (marker cf_web_budget_totals_schema, STOP WEB_CLOUD_BUDGET_TOTALS_MISMATCH). The real
 * WebCloudBudget over node:sqlite through the DurableSQLStorage shape workerd gives it.
 */
const MISMATCH = /WEB_CLOUD_BUDGET_TOTALS_MISMATCH/;
function storage(db = new DatabaseSync(':memory:')): DurableSQLStorage & { db: DatabaseSync; reads: number } {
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
const target = { accountId: 'a'.repeat(32), namespaceId: 'b'.repeat(32), objectId: 'c'.repeat(64) };
const grants: CloudBudgetAuthorization[] = (['deepseek', 'fish'] as const).map((provider) => ({
  version: 1,
  id: `grant-${provider}`,
  ...target,
  provider,
  micros: 3_000_000,
  priorSpentMicros: 0,
  priorHeldMicros: 0,
  createdAt: 1,
}));
const clock = { now: () => 1_000 };
const fp = (n: number) => budgetHash(['fp', n]);
const pick = (rows: ReturnType<WebCloudBudget['summary']>) =>
  rows.map((r) => [r.provider, r.allowanceMicros, r.spentMicros, r.heldMicros, r.remainingMicros]);

/** A budget object before the totals step: the ledger, its calls, and no totals step. */
function oldLedger() {
  const s = storage();
  const budget = new WebCloudBudget(s, clock, target, target.objectId);
  budget.initialize(grants);
  for (let n = 0; n < 40; n++) budget.reserve(`call-${n}`, n % 3 ? 'deepseek' : 'fish', fp(n), 1_000 + n);
  for (let n = 0; n < 40; n += 2) budget.settle(`call-${n}`, fp(n), 500 + n, { n });
  budget.topUp('topup-request-1', 'fish', 2_000_000);
  const before = pick(budget.summary());
  // Remove the step, so the database is exactly an old one (the SUMs below are what the old summary() computed).
  for (const name of BUDGET_TOTALS_NAMES.slice(2)) s.db.exec(`DROP TRIGGER ${name}`);
  s.db.exec('DROP TABLE cf_web_budget_totals');
  s.db.exec('DROP TABLE cf_web_budget_totals_schema');
  return { s, before };
}

test('installs on an old ledger: backfilled from the SUM, the same allowance / spent / held / remaining, exactly', () => {
  const { s, before } = oldLedger();
  const budget = new WebCloudBudget(s, clock, target, target.objectId);
  assert.deepEqual(pick(budget.summary()), before);
  assert.deepEqual(
    s.db
      .prepare('SELECT version,sha256 FROM cf_web_budget_totals_schema')
      .all()
      .map((r) => ({ ...r })),
    [{ version: 1, sha256: BUDGET_TOTALS_DIGEST }],
  );
  const audit = budget.audit();
  assert.deepEqual(
    audit.drift.map((d) => [d.spentMicros, d.heldMicros]),
    [
      [0, 0],
      [0, 0],
    ],
  );
});

test('reserve, settle and top-up never read the call ledger; the totals follow every write exactly', () => {
  const s = storage();
  const budget = new WebCloudBudget(s, clock, target, target.objectId);
  budget.initialize(grants);
  s.reads = 0;
  for (let n = 0; n < 200; n++) {
    budget.reserve(`id-${n}`, n % 2 ? 'deepseek' : 'fish', fp(n), 100);
    budget.settle(`id-${n}`, fp(n), n % 7, { n });
  }
  budget.topUp('topup-request-2', 'deepseek', 1_000_000);
  budget.summary();
  assert.equal(s.reads, 0, 'no SUM over cf_web_budget_calls on a hot path');
  const audit = budget.audit();
  assert.ok(s.reads > 0, 'the operator recount does read it');
  assert.ok(audit.drift.every((d) => d.spentMicros === 0 && d.heldMicros === 0));
  // a duplicate settle and a refused reservation change nothing
  const after = pick(budget.summary());
  budget.settle('id-3', fp(3), 3, { n: 3 });
  assert.throws(() => budget.reserve('id-3', 'deepseek', fp(3), 100), /UNRESOLVED/);
  assert.throws(() => budget.reserve('big', 'deepseek', fp(999), 9_000_000), /EXHAUSTED/);
  assert.deepEqual(pick(budget.summary()), after);
});

test('an older Worker writing the ledger without knowing the step (rollback) still keeps the totals exact: they are triggers', () => {
  const s = storage();
  const budget = new WebCloudBudget(s, clock, target, target.objectId);
  budget.initialize(grants);
  // Match the statements used before the totals step.
  s.db
    .prepare('INSERT INTO cf_web_budget_calls(id,provider,fingerprint,held_micros,created_at) VALUES (?,?,?,?,?)')
    .run('old', 'deepseek', fp(1), 900, 5);
  s.db
    .prepare(
      'UPDATE cf_web_budget_calls SET charged_micros=?,receipt_hash=?,settled_at=? WHERE id=? AND charged_micros IS NULL',
    )
    .run(400, 'f'.repeat(64), 6, 'old');
  s.db
    .prepare('INSERT INTO cf_web_budget_calls(id,provider,fingerprint,held_micros,created_at) VALUES (?,?,?,?,?)')
    .run('old2', 'fish', fp(2), 700, 5);
  const again = new WebCloudBudget(s, clock, target, target.objectId);
  const rows = again.summary();
  assert.deepEqual(
    rows.map((r) => [r.provider, r.spentMicros, r.heldMicros]),
    [
      ['deepseek', 400, 0],
      ['fish', 0, 700],
    ],
  );
  assert.ok(again.audit().drift.every((d) => d.spentMicros === 0 && d.heldMicros === 0));
});

test('the operator audit reports drift written behind the triggers', () => {
  const s = storage();
  const budget = new WebCloudBudget(s, clock, target, target.objectId);
  budget.initialize(grants);
  budget.reserve('x', 'fish', fp(1), 1_000);
  s.db.exec("UPDATE cf_web_budget_totals SET held_micros=held_micros+5 WHERE provider='fish'");
  assert.deepEqual(
    budget.audit().drift.find((d) => d.provider === 'fish'),
    {
      provider: 'fish',
      spentMicros: 0,
      heldMicros: 5,
    },
  );
});

test('STOP WEB_CLOUD_BUDGET_TOTALS_MISMATCH: an own name without the marker, a changed trigger, another digest', () => {
  {
    const { s } = oldLedger();
    s.db.exec('CREATE TABLE cf_web_budget_totals(x)');
    assert.throws(() => new WebCloudBudget(s, clock, target, target.objectId), MISMATCH);
    // nothing of the step was left behind by the failed start
    assert.equal(
      s.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='cf_web_budget_totals_schema'").get()!.n,
      0,
    );
  }
  {
    const s = storage();
    new WebCloudBudget(s, clock, target, target.objectId).initialize(grants);
    s.db.exec('DROP TRIGGER cf_web_budget_totals_on_update');
    s.db.exec('CREATE TRIGGER cf_web_budget_totals_on_update AFTER UPDATE ON cf_web_budget_calls BEGIN SELECT 1; END');
    assert.throws(() => new WebCloudBudget(s, clock, target, target.objectId), MISMATCH);
  }
  {
    const s = storage();
    new WebCloudBudget(s, clock, target, target.objectId).initialize(grants);
    s.db.exec("UPDATE cf_web_budget_totals_schema SET sha256='0'");
    assert.throws(() => installBudgetTotals(s), MISMATCH);
  }
});

test("the step's name guard is exactly its own five names: never a pattern, and none of the budget's other tables", () => {
  assert.deepEqual(
    [...BUDGET_TOTALS_NAMES],
    [
      'cf_web_budget_totals',
      'cf_web_budget_totals_schema',
      'cf_web_budget_totals_on_insert',
      'cf_web_budget_totals_on_update',
      'cf_web_budget_totals_on_delete',
    ],
  );
  for (const other of ['cf_web_budget_meta', 'cf_web_budget_grants', 'cf_web_budget_calls', 'cf_web_budget_topups'])
    assert.ok(!BUDGET_TOTALS_NAMES.includes(other as never), other);
});

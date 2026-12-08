import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import type { Provider } from '../../../apps/server/budget/web-provider-budget-contract.ts';
import {
  WebBudgetObject as ProductionObject,
  WebBudgetService as ProductionService,
  type BudgetEnvironment,
} from '../../../workers/web-cloudflare/budget.ts';
export { WebBudgetOperatorService } from '../../../workers/web-cloudflare/budget.ts';

/**
 * Part 66 MEASUREMENT fixture around the real budget Worker (never deployed). It counts what Cloudflare bills:
 *   - every cross-script RPC that reaches the budget entrypoint (WebBudgetService), per method;
 *   - every SQL row the budget object reads, from workerd's own `cursor.rowsRead` (the same figure as "Rows read").
 * `/__66/fail` makes every entrypoint method throw a non-domain error before it reaches the object (the model of an isolate that
 * ran out of memory), so the callers' behaviour under a failing budget Worker can be counted. `/__66/seed` fills the call ledger
 * with settled rows straight through SQL (the triggers of the totals step, when installed, see them like any other insert).
 */
type Cursor = { rowsRead: number; rowsWritten: number };
const counts = { rpc: {} as Record<string, number>, failed: 0, cursors: [] as Cursor[], rowsRead: 0 };
let failing = false;
const settleRows = () => {
  for (const cursor of counts.cursors) counts.rowsRead += cursor.rowsRead;
  counts.cursors = [];
};
/** workerd refuses a proxied DurableObjectState, so the object's own SqlStorage gets a counting `exec` (test graph only). */
function counted(storage: DurableSQLStorage) {
  const sql = storage.sql as DurableSQLStorage['sql'] & { counted66?: boolean };
  if (sql.counted66) return;
  const exec = sql.exec.bind(sql);
  sql.exec = (query, ...bindings) => {
    const cursor = exec(query, ...bindings);
    counts.cursors.push(cursor as unknown as Cursor);
    return cursor;
  };
  sql.counted66 = true;
}

export class WebBudgetObject extends ProductionObject {
  private readonly raw: DurableSQLStorage;
  constructor(ctx: { storage: DurableSQLStorage; id: { toString(): string } }, env: BudgetEnvironment) {
    counted(ctx.storage);
    super(ctx, env);
    this.raw = ctx.storage;
  }
  /** Test only: n settled calls for each provider, written in one transaction (the ledger as it grows over weeks). */
  seed(n: number, prefix: string) {
    this.raw.transactionSync(() => {
      for (let i = 0; i < n; i++)
        for (const provider of ['deepseek', 'fish'])
          this.raw.sql.exec(
            `INSERT INTO cf_web_budget_calls(id,provider,fingerprint,held_micros,charged_micros,receipt_hash,created_at,settled_at)
            VALUES (?,?,?,?,?,?,?,?)`,
            `${prefix}-${provider}-${i}`,
            provider,
            'e'.repeat(64),
            10,
            7,
            'f'.repeat(64),
            1,
            2,
          );
    });
    return n * 2;
  }
  /** Test only: the totals as the ledger counts them, the slow way (SUM over every call). */
  recountForTest() {
    return this.raw.sql
      .exec(
        `SELECT provider,COALESCE(SUM(charged_micros),0) spent,
        COALESCE(SUM(CASE WHEN charged_micros IS NULL THEN held_micros ELSE 0 END),0) held,count(*) n
        FROM cf_web_budget_calls GROUP BY provider ORDER BY provider`,
      )
      .toArray();
  }
}

const count = (method: string) => {
  counts.rpc[method] = (counts.rpc[method] ?? 0) + 1;
  if (failing) {
    counts.failed++;
    throw new Error('Worker exceeded memory limit.');
  }
};
export class WebBudgetService extends ProductionService {
  override async summary() {
    count('summary');
    return super.summary();
  }
  override async read(id: string, fingerprint: string) {
    count('read');
    return super.read(id, fingerprint);
  }
  override async reserve(id: string, provider: Provider, fingerprint: string, micros: number) {
    count('reserve');
    return super.reserve(id, provider, fingerprint, micros);
  }
  override async settle(id: string, fingerprint: string, micros: number, receipt: unknown) {
    count('settle');
    return super.settle(id, fingerprint, micros, receipt);
  }
  override async topUp(requestId: string, provider: Provider, micros: number) {
    count('topUp');
    return super.topUp(requestId, provider, micros);
  }
}

type FixtureStub = { seed(n: number, prefix: string): Promise<number>; recountForTest(): Promise<unknown> };
type FixtureEnv = Omit<BudgetEnvironment, 'BUDGET'> & {
  BUDGET: { idFromString(id: string): unknown; get(id: unknown): FixtureStub };
};
export default {
  async fetch(request: Request, env: FixtureEnv) {
    const url = new URL(request.url);
    const stub = () => env.BUDGET.get(env.BUDGET.idFromString(env.BUDGET_OBJECT_ID));
    switch (url.pathname) {
      case '/__66/counts': {
        settleRows();
        const total = Object.values(counts.rpc).reduce((a, b) => a + b, 0);
        return Response.json({ rpc: { ...counts.rpc }, total, failed: counts.failed, rowsRead: counts.rowsRead });
      }
      case '/__66/reset':
        settleRows();
        counts.rpc = {};
        counts.failed = 0;
        counts.rowsRead = 0;
        return Response.json(null);
      case '/__66/fail':
        failing = url.searchParams.get('on') === '1';
        return Response.json({ failing });
      case '/__66/seed':
        return Response.json(
          await stub().seed(Number(url.searchParams.get('n')), url.searchParams.get('prefix') ?? 'seed'),
        );
      case '/__66/recount':
        return Response.json(await stub().recountForTest());
    }
    return new Response(null, { status: 404 });
  },
};

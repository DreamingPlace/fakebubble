import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import type { BusinessStore, SchemaObjectType } from '../../../apps/server/platform/store-contract.ts';
import { WebBusinessObject as Business54 } from './cloudflare-business-54-worker.ts';
export { WebOperatorService, default } from './cloudflare-business-54-worker.ts';

/**
 * MEASUREMENT fixture (never deployed): the business object, plus a count of the SQL rows it reads (workerd's own
 * `cursor.rowsRead`, the billed figure) and of its alarm invocations. `/__test/66-counts` answers and `/__test/66-reset` clears them;
 * `/__test/66-writer` sets the writer new replies freeze (v7 / v8), as the owner's console would.
 */
type Cursor = { rowsRead: number };
const counts = {
  cursors: [] as [string, Cursor][],
  rowsRead: 0,
  alarms: 0,
  byQuery: new Map<string, [number, number]>(),
  fullQueries: new Set<string>(),
};
const settle = () => {
  for (const [query, cursor] of counts.cursors) {
    counts.rowsRead += cursor.rowsRead;
    const key = query.replace(/\s+/g, ' ').slice(0, 160);
    const prior = counts.byQuery.get(key) ?? [0, 0];
    counts.byQuery.set(key, [prior[0] + cursor.rowsRead, prior[1] + 1]);
  }
  counts.cursors = [];
};
/** workerd refuses a proxied DurableObjectState, so the object's own SqlStorage gets a counting `exec` (test graph only). */
function counted(storage: DurableSQLStorage) {
  const sql = storage.sql as DurableSQLStorage['sql'] & { counted66?: boolean };
  if (sql.counted66) return;
  const exec = sql.exec.bind(sql);
  sql.exec = (query, ...bindings) => {
    const cursor = exec(query, ...bindings);
    counts.cursors.push([query, cursor as unknown as Cursor]);
    if (counts.fullQueries.size < 5_000 && /^\s*SELECT/i.test(query)) counts.fullQueries.add(query);
    if (counts.cursors.length > 50_000) settle();
    return cursor;
  };
  sql.counted66 = true;
}

export class WebBusinessObject extends Business54 {
  private readonly raw: DurableSQLStorage;
  constructor(ctx: { storage: DurableSQLStorage }, env: Record<string, unknown>) {
    counted(ctx.storage);
    // a deployed build is stamped with its commit (WEB_BUILD_COMMIT); this unstamped test build takes a version from
    // TEST66_VERSION, as Cloudflare's version metadata binding would give it, so the once-per-deploy checks run as in production.
    super(
      ctx as never,
      typeof env.TEST66_VERSION === 'string' ? { ...env, CF_VERSION: { id: env.TEST66_VERSION } } : env,
    );
    this.raw = ctx.storage;
  }
  /** Every source of the next wake and the alarm's last decision (fixed names, no id). */
  private async due66() {
    const services = await (
      this as unknown as {
        services?: Promise<{
          execution: {
            dueSources?(): { source: string; at: number | null }[];
            alarmState: { at: number | null; source: string | null; idlePumps: number };
            executor: { lastError: string | null };
          };
        }>;
      }
    ).services?.catch(() => null);
    if (!services) return { sources: [], state: null };
    const now = Date.now();
    return {
      sources: (services.execution.dueSources?.() ?? []).map((due) => ({
        source: due.source,
        inMs: due.at === null ? null : due.at - now,
      })),
      state: services.execution.alarmState,
      lastError: services.execution.executor.lastError,
    };
  }
  override async alarm() {
    counts.alarms++;
    return super.alarm();
  }
  override async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === '/__test/66-counts') {
      settle();
      const next = await (this as unknown as { ctx: { storage: { getAlarm(): Promise<number | null> } } }).ctx.storage
        .getAlarm()
        .catch(() => null);
      const top = [...counts.byQuery]
        .sort((a, b) => b[1][0] - a[1][0])
        .slice(0, Number(url.searchParams.get('top') ?? 0))
        .map(([query, [rows, calls]]) => ({ rows, calls, query }));
      return Response.json({
        rowsRead: counts.rowsRead,
        alarms: counts.alarms,
        nextAlarmInMs: next && next - Date.now(),
        ...(top.length ? { top } : {}),
      });
    }
    if (url.pathname === '/__test/66-reset') {
      settle();
      counts.rowsRead = 0;
      counts.alarms = 0;
      counts.byQuery.clear();
      return Response.json(null);
    }
    if (url.pathname === '/__test/66-writer') {
      const writer = url.searchParams.get('writer') === 'v8' ? 'v8' : 'v7';
      this.raw.sql.exec(
        "INSERT INTO web_writer_setting(id,writer,changed_by,changed_at) VALUES (1,?,'test',0) ON CONFLICT(id) DO UPDATE SET writer=excluded.writer",
        writer,
      );
      return Response.json({ writer });
    }
    if (url.pathname === '/__test/66-alarm') {
      // One alarm invocation, counted on its own: the rows it read and, per statement, the rows and the query plan's full scans.
      settle();
      counts.rowsRead = 0;
      counts.byQuery.clear();
      const started = Date.now();
      let failed: string | null = null;
      try {
        await this.alarm();
      } catch (error) {
        // An alarm that throws is retried by the platform; the run is still counted (the stack names fixed code locations only).
        failed = error instanceof Error ? `${error.message}\n${error.stack ?? ''}`.slice(0, 2_000) : 'ERROR';
      }
      settle();
      const top = [...counts.byQuery]
        .sort((a, b) => b[1][0] - a[1][0])
        .slice(0, Number(url.searchParams.get('top') ?? 30))
        .map(([query, [rows, calls]]) => ({ rows, calls, query }));
      const writes = [...counts.byQuery]
        .filter(([query]) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(query))
        .map(([query, [, calls]]) => ({ calls, query }));
      const next = await (this as unknown as { ctx: { storage: { getAlarm(): Promise<number | null> } } }).ctx.storage
        .getAlarm()
        .catch(() => null);
      return Response.json({
        rowsRead: counts.rowsRead,
        ms: Date.now() - started,
        top,
        writes,
        nextInMs: next === null ? null : next - Date.now(),
        failed,
        ...(await this.due66()),
      });
    }
    if (url.pathname === '/__test/66b-schema' && request.method === 'POST') {
      // each schema question answered by the store (from its in-memory copy) and by SQLite itself, side by side.
      const { queries, exists } = (await request.json()) as {
        queries: { sql: string; params?: string[] }[];
        exists: { name: string; type?: SchemaObjectType }[];
      };
      const store = (this as unknown as { store: BusinessStore }).store;
      settle();
      const before = counts.rowsRead;
      const memo = queries.map((q) => store.all(q.sql, ...(q.params ?? [])));
      const has = exists.map((q) => store.has(q.name, q.type));
      settle();
      const memoRows = counts.rowsRead - before;
      const direct = queries.map((q) => this.raw.sql.exec(q.sql, ...(q.params ?? [])).toArray());
      const present = exists.map(
        (q) =>
          this.raw.sql
            .exec('SELECT 1 FROM sqlite_master WHERE name=? AND type=coalesce(?,type)', q.name, q.type ?? null)
            .toArray().length > 0,
      );
      // The copy follows the store's own DDL: created, renamed, created again and dropped inside a transaction that fails, dropped.
      const ddl: boolean[] = [];
      const ask = () => ddl.push(store.has('test66b_a', 'table'), store.has('test66b_b', 'table'));
      ask();
      store.run('CREATE TABLE test66b_a(id TEXT) STRICT');
      ask();
      store.run('ALTER TABLE test66b_a RENAME TO test66b_b');
      ask();
      try {
        store.transaction(() => {
          store.run('CREATE TABLE test66b_a(id TEXT) STRICT');
          store.run('DROP TABLE test66b_b');
          ask();
          throw new Error('TEST66B_ROLLBACK');
        });
      } catch {
        ask();
      }
      store.run('DROP TABLE test66b_b');
      ask();
      return Response.json({ memo, direct, has, present, memoRows, ddl });
    }
    if (url.pathname === '/__test/66-due') return Response.json(await this.due66());
    if (url.pathname === '/__test/66-retention')
      return Response.json(
        (await (this as unknown as { ctx: { storage: { get(key: string): Promise<unknown> } } }).ctx.storage.get(
          'retention:ledger',
        )) ?? null,
      );
    if (url.pathname === '/__test/66-age') {
      // Fake time for the waits that live outside the alarm (test graph only): every per-item retry time moves `ms` earlier, as if
      // that much time had passed - the refused operation ends, the failing guest's retention backoff.
      const ms = Number(url.searchParams.get('ms'));
      const self = this as unknown as {
        services?: Promise<{ execution: { executor: { refusedRound: { until: number } } } }>;
        retention: { retryAfter: number; guestDueMemo: { at: number } | null };
        ctx: { storage: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void> } };
      };
      const services = await self.services?.catch(() => null);
      if (services?.execution.executor.refusedRound) services.execution.executor.refusedRound.until -= ms;
      if (typeof self.retention.retryAfter === 'number')
        self.retention.retryAfter = Math.max(0, self.retention.retryAfter - ms);
      if (self.retention.guestDueMemo) self.retention.guestDueMemo.at -= ms;
      const ledger = (await self.ctx.storage.get('retention:ledger')) as
        | { failures?: Record<string, [number, number]> }
        | undefined;
      for (const entry of Object.values(ledger?.failures ?? {})) entry[1] -= ms;
      if (ledger) await self.ctx.storage.put('retention:ledger', ledger);
      return Response.json({ ok: true });
    }
    if (url.pathname === '/__test/66-wake') {
      // A real wake from work (what an accepted request does): the alarm must run within 1 s.
      const services =
        (await (this as unknown as { services?: Promise<{ execution: { wake(): Promise<void> } }> }).services) ?? null;
      await services?.execution.wake();
      const next = await (this as unknown as { ctx: { storage: { getAlarm(): Promise<number | null> } } }).ctx.storage
        .getAlarm()
        .catch(() => null);
      return Response.json({ nextInMs: next === null ? null : next - Date.now() });
    }
    if (url.pathname === '/__test/66-sql' && request.method === 'POST') {
      // Seeding only (test graph): production-shaped rows in states no request in this topology can reach quickly.
      const { sql, params } = (await request.json()) as { sql: string; params?: (string | number | null)[] };
      const cursor = this.raw.sql.exec(sql, ...(params ?? []));
      return Response.json({ rows: cursor.toArray() });
    }
    if (url.pathname === '/__test/66-scans') {
      // Every statement seen since the last reset whose plan SCANs a table (no index): the candidates that grow with the data.
      const scans: { query: string; scan: string[] }[] = [];
      for (const query of counts.fullQueries) {
        try {
          const plan = this.raw.sql
            .exec(
              `EXPLAIN QUERY PLAN ${query}`,
              ...Array.from({ length: (query.match(/\?/g) ?? []).length }, () => null),
            )
            .toArray() as { detail: string }[];
          const scan = plan.map((p) => p.detail).filter((d) => /^SCAN (?!CONSTANT)/.test(d));
          if (scan.length) scans.push({ query: query.replace(/\s+/g, ' ').slice(0, 300), scan });
        } catch {
          /* not explainable (DDL, PRAGMA) */
        }
      }
      return Response.json(scans);
    }
    if (url.pathname === '/__test/66-grow') {
      // Production-size tables: clone the existing rows of `table` n times. Columns of a UNIQUE index (and the `also` columns, e.g.
      // a foreign key into a table grown with the same suffix) get a suffix per copy; `set` overrides columns (a=v,b=v).
      const table = url.searchParams.get('table')!;
      const copies = Number(url.searchParams.get('copies'));
      const also = (url.searchParams.get('also') ?? '').split(',').filter(Boolean);
      const set = Object.fromEntries(
        (url.searchParams.get('set') ?? '')
          .split(',')
          .filter(Boolean)
          .map((kv) => kv.split('=') as [string, string]),
      );
      const sql = this.raw.sql;
      const columns = sql.exec(`SELECT name,type,pk FROM pragma_table_info('${table}')`).toArray() as {
        name: string;
        type: string;
        pk: number;
      }[];
      const fks = new Set(
        (sql.exec(`SELECT "from" FROM pragma_foreign_key_list('${table}')`).toArray() as { from: string }[]).map(
          (r) => r.from,
        ),
      );
      const unique = new Set<string>(columns.filter((c) => c.pk > 0).map((c) => c.name));
      for (const index of sql.exec(`SELECT name FROM pragma_index_list('${table}') WHERE "unique"=1`).toArray() as {
        name: string;
      }[])
        for (const c of sql.exec(`SELECT name FROM pragma_index_info('${index.name}')`).toArray() as { name: string }[])
          unique.add(c.name);
      const keep = new Set((url.searchParams.get('keep') ?? '').split(',').filter(Boolean));
      const changed = new Set([...[...unique].filter((c) => !fks.has(c) && !keep.has(c)), ...also]);
      const expr = (c: { name: string; type: string }, k: number) =>
        c.name in set
          ? set[c.name] === 'null'
            ? 'NULL'
            : /^-?\d+$/.test(set[c.name]!)
              ? set[c.name]!
              : `'${set[c.name]}'`
          : changed.has(c.name)
            ? /INT/i.test(c.type)
              ? `"${c.name}"+${(k + 1) * 10_000_019}`
              : `"${c.name}"||'-g${k}'`
            : `"${c.name}"`;
      // \`base\`: the rows before any clone (a chunked grow passes it back as \`base\`).
      const base =
        Number(url.searchParams.get('base') ?? 0) ||
        (sql.exec(`SELECT count(*) n FROM "${table}"`).toArray()[0] as { n: number }).n;
      // One INSERT ... SELECT per copy of the base rows. The same copy number k gives the same suffix in every table, so a foreign
      // key named in `also` points at the copy of its parent made with the same k.
      let added = 0;
      // Seeding only: copies whose suffixed keys point at parents that were not copied (a test of read cost, not of integrity).
      const fk = url.searchParams.get('nofk') === '1';
      if (fk) sql.exec('PRAGMA foreign_keys=OFF');
      for (let k = Number(url.searchParams.get('start') ?? 0); k < copies && base > 0; k++) {
        const list = columns.map((c) => `"${c.name}"`).join(',');
        sql.exec(
          `INSERT INTO "${table}"(${list}) SELECT ${columns.map((c) => expr(c, k)).join(',')} FROM (SELECT * FROM "${table}" LIMIT ${base}) LIMIT ${base}`,
        );
        added += base;
      }
      if (fk) sql.exec('PRAGMA foreign_keys=ON');
      return Response.json({ table, base, added, changed: [...changed] });
    }
    if (url.pathname === '/__test/66-sizes')
      return Response.json(
        (
          this.raw.sql
            .exec(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
            )
            .toArray() as { name: string }[]
        )
          .map(
            ({ name }) =>
              [name, (this.raw.sql.exec(`SELECT count(*) n FROM "${name}"`).toArray()[0] as { n: number }).n] as const,
          )
          .filter(([, n]) => n > 0)
          .sort((a, b) => b[1] - a[1]),
      );
    if (url.pathname === '/__test/66-attempts')
      return Response.json(
        this.raw.sql
          .exec('SELECT state,provider,count(*) n FROM web_provider_attempts GROUP BY 1,2 ORDER BY 1,2')
          .toArray(),
      );
    return super.fetch(request);
  }
}

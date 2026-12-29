import { AsyncLocalStorage } from 'node:async_hooks';
import type { WebBudgetGuard } from '../../../apps/server/cloudflare/web-budget-guard.ts';
import type { WebDurableStore } from '../../../apps/server/cloudflare/web-store.ts';
import { writeGroupSettings } from '../../../apps/server/groups/web-group-settings.ts';
import type { GroupSettings } from '../../../packages/contracts/web-groups.ts';
import { WebBusinessObject as Retention } from './cloudflare-production-retention-worker.ts';
import { addLogin } from './worker-fixture.ts';
export { WebOperatorService, default } from './cloudflare-production-retention-worker.ts';

/**
 * TEST MODEL of Cloudflare's limit of 6 simultaneous outbound connections per invocation (workerd does not enforce it).
 *
 * What is modelled, from Cloudflare's documentation: an invocation may have 6 connections open; further attempts QUEUE until one
 * closes; a connection that can never make progress is eventually cancelled by the runtime ("the Worker's code had hung"), which
 * the model does after CONNECTION_HUNG_MS. Here a "connection" is one open generation session (it lives from open() to dispose)
 * and one in-flight budget RPC. Everything else (calls INTO this object, e.g. RPC callbacks from generation) is not counted.
 * CONNECTION_LIMIT=0 turns the model off. The model is shared by every call in the object, which matches production: the alarm
 * runs all stages of every reply inside one invocation (waitUntil).
 */
/** One invocation's connections. An invocation is an alarm, a request, or a dispatched stage (startStage): see `contexts`. */
class Pool {
  inUse = 0;
  peak = 0;
  hungCount = 0;
  private readonly queue: { grant(): void; fail(): void }[] = [];
  readonly limit: number;
  readonly hungMs: number;
  constructor(limit: number, hungMs: number) {
    this.limit = limit;
    this.hungMs = hungMs;
  }
  acquire(): Promise<() => void> {
    const take = () => {
      this.inUse++;
      this.peak = Math.max(this.peak, this.inUse);
      let freed = false;
      const timer = setTimeout(() => {
        // The runtime cancels a connection that cannot progress; its holder sees an error.
        if (!freed) {
          this.hungCount++;
          free();
        }
      }, this.hungMs);
      const free = () => {
        if (freed) return;
        freed = true;
        clearTimeout(timer);
        this.inUse--;
        this.queue.shift()?.grant();
      };
      return free;
    };
    if (this.inUse < this.limit) return Promise.resolve(take());
    return new Promise((resolve, reject) => {
      const waiter = {
        grant: () => {
          clearTimeout(timer);
          resolve(take());
        },
        fail: () =>
          reject(new Error('The Workers runtime canceled this request because it detected that your Worker had hung')),
      };
      const timer = setTimeout(() => {
        const at = this.queue.indexOf(waiter);
        if (at >= 0) this.queue.splice(at, 1);
        this.hungCount++;
        waiter.fail();
      }, this.hungMs);
      this.queue.push(waiter);
    });
  }
}
/** What calls into generation and budget threw. The object itself keeps only fixed codes, so a test reads the message here. */
const thrown: string[] = [];
const contexts = new AsyncLocalStorage<number>();
let nextContext = 1;
/** Every invocation entry point of the object runs in its own context, with its own 6 connections. */
class Connections {
  readonly pools = new Map<number, Pool>();
  readonly limit: number;
  readonly hungMs: number;
  constructor(limit: number, hungMs: number) {
    this.limit = limit;
    this.hungMs = hungMs;
  }
  private pool() {
    const id = contexts.getStore() ?? 0;
    let pool = this.pools.get(id);
    if (!pool) this.pools.set(id, (pool = new Pool(this.limit, this.hungMs)));
    return pool;
  }
  acquire() {
    return this.pool().acquire();
  }
  get inUse() {
    return [...this.pools.values()].reduce((sum, p) => sum + p.inUse, 0);
  }
  /** The highest number of connections any ONE invocation had open at once. */
  get peak() {
    return Math.max(0, ...[...this.pools.values()].map((p) => p.peak));
  }
  get hungCount() {
    return [...this.pools.values()].reduce((sum, p) => sum + p.hungCount, 0);
  }
  get contextCount() {
    return this.pools.size;
  }
}
function limited<T extends object>(target: T, connections: Connections, mode: 'session' | 'call'): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver) as unknown;
      if (typeof property === 'symbol' || typeof value !== 'function') return value;
      if (mode === 'session' && property === 'open')
        return async () => {
          const free = await connections.acquire();
          try {
            const session = await (object as any).open();
            return new Proxy(session, {
              get(inner, key) {
                if (key === Symbol.dispose)
                  return () => {
                    free();
                    inner[Symbol.dispose]();
                  };
                const member = inner[key];
                return typeof member === 'function' ? (...args: unknown[]) => inner[key](...args) : member;
              },
            });
          } catch (error) {
            free();
            throw error;
          }
        };
      return async (...args: unknown[]) => {
        const free = await connections.acquire();
        try {
          return await (object as any)[property](...args);
        } catch (error) {
          // The fake generation service has no `modelKeys`, which only asks which provider keys are set.
          if (property !== 'modelKeys' && thrown.length < 20)
            thrown.push(`${property}: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        } finally {
          free();
        }
      };
    },
  });
}
export const connectionModel: { current: Connections | null } = { current: null };

export class WebBusinessObject extends Retention {
  constructor(ctx: never, env: Record<string, unknown>) {
    const limit = Number(env.CONNECTION_LIMIT ?? 0);
    let wrapped = env;
    if (limit > 0) {
      const connections = new Connections(limit, Number(env.CONNECTION_HUNG_MS ?? 90_000));
      connectionModel.current = connections;
      wrapped = {
        ...env,
        GENERATION: limited(env.GENERATION as object, connections, 'session'),
        BUDGET: limited(env.BUDGET as object, connections, 'call'),
      };
    }
    if (env.PLAYER_SIGNUP_ENABLED === 'true' && !env.PLAYER_EMAIL)
      wrapped = { ...wrapped, PLAYER_EMAIL: { send: async () => {} } };
    super(ctx, wrapped as never);
    this.connections = connectionModel.current;
    this.storage = (
      ctx as unknown as { storage: { sql: { exec(q: string, ...b: unknown[]): { toArray(): any[] } } } }
    ).storage;
  }
  private readonly connections: Connections | null;
  private readonly storage: { sql: { exec(q: string, ...b: unknown[]): { toArray(): any[] } } };
  override async alarm() {
    return contexts.run(nextContext++, () => super.alarm());
  }
  async startStage(launchId: string): Promise<boolean> {
    return contexts.run(nextContext++, () => super.startStage(launchId));
  }
  async fetch(request: Request) {
    return contexts.run(nextContext++, () => this.fetchInContext(request));
  }
  private async fetchInContext(request: Request) {
    if (new URL(request.url).pathname === '/__test/connections')
      return Response.json({
        contexts: this.connections?.contextCount ?? 0,
        limit: this.connections?.limit ?? 0,
        inUse: this.connections?.inUse ?? 0,
        peak: this.connections?.peak ?? 0,
        hung: this.connections?.hungCount ?? 0,
      });
    /** Every principal that has no email login gets one: a registered player, without the mail flow. */
    if (new URL(request.url).pathname === '/__test/register') {
      const store = (this as unknown as { store: WebDurableStore }).store;
      const rows = this.storage.sql
        .exec('SELECT id FROM web_principals WHERE id NOT IN (SELECT principal_id FROM web_player_logins)')
        .toArray();
      store.transaction(() => {
        for (const { id } of rows) addLogin(store, { principalId: id, email: `${id}@fixture.invalid`, at: Date.now() });
      });
      return Response.json({ registered: rows.length });
    }
    /** The owner's group-chat numbers, as the console stores them. */
    if (new URL(request.url).pathname === '/__test/group-settings') {
      const store = (this as unknown as { store: WebDurableStore }).store;
      const settings = (await request.json()) as GroupSettings;
      store.transaction(() => writeGroupSettings(store, Date.now(), 'fixture-admin', settings));
      return Response.json(settings);
    }
    /** Where every player bubble and every reply stands, from the object's own records. No text, and no network wait. */
    if (new URL(request.url).pathname === '/__test/replies') {
      const rows = (query: string) => this.storage.sql.exec(query).toArray();
      return Response.json({
        bubbles: rows('SELECT message_id,state,operation_id,refused_code,created_at FROM web_turn_bubbles'),
        thrown,
        replies: rows(`SELECT o.id,o.principal_id principal,o.status,o.created_at,o.lease_token IS NOT NULL leased,
          m.text_started_at started_at,p.published_at,e.ended_at,e.code end_code,e.stage end_stage,e.detail,m.fallback_reason,
          m.audio_rate_limit_retries,
          (SELECT count(*) FROM web_publication_items i WHERE i.operation_id=o.id AND i.origin<>'trial_footer') bubbles,
          (SELECT count(*) FROM web_publication_items i WHERE i.operation_id=o.id AND i.origin='narrative') voiced
          FROM web_operations o LEFT JOIN web_operation_metrics m ON m.operation_id=o.id
          LEFT JOIN web_publications p ON p.operation_id=o.id
          LEFT JOIN web_reply_ends e ON e.operation_id=o.id AND e.outcome IS NOT NULL`),
        turns: rows('SELECT id,state,end_code FROM web_group_turns'),
        speakers: rows('SELECT turn_id,position,operation_id FROM web_group_turn_speakers ORDER BY turn_id,position'),
        capacity: rows('SELECT provider,stage,phase,capacity,reserved FROM web_external_budgets'),
        openCalls: rows(`SELECT operation_id,phase,ordinal,provider,state,held_micros FROM web_provider_attempts
          WHERE state<>'known' ORDER BY operation_id,phase,ordinal`),
        runningSegments: rows("SELECT count(*) n FROM web_provider_voice_segments WHERE state='running'")[0].n,
        noted: rows(`SELECT code,detail,note_code FROM web_reply_ends UNION ALL
          SELECT code,NULL,NULL FROM web_reply_hours`),
      });
    }
    /** Stored provider limits left by an earlier deployment: each row is created or set to the given capacity. */
    if (new URL(request.url).pathname === '/__test/capacity') {
      const rows = (await request.json()) as { provider: string; stage: string; phase: string; capacity: number }[];
      for (const row of rows)
        this.storage.sql.exec(
          `INSERT INTO web_external_budgets(provider,stage,phase,capacity) VALUES (?,?,?,?)
          ON CONFLICT(provider,stage,phase) DO UPDATE SET capacity=excluded.capacity`,
          row.provider,
          row.stage,
          row.phase,
          row.capacity,
        );
      return Response.json({ stored: rows.length });
    }
    if (new URL(request.url).pathname === '/__test/tickets') {
      const rows = (query: string) => this.storage.sql.exec(query).toArray();
      return Response.json({
        budgets: rows('SELECT provider,stage,phase,capacity,reserved FROM web_external_budgets ORDER BY 1,2,3'),
        attempts: rows(
          'SELECT provider,phase,dispatch_state state,count(*) n FROM web_external_attempts GROUP BY 1,2,3 ORDER BY 1,2,3',
        ),
        operations: rows('SELECT status,count(*) n FROM web_operations GROUP BY 1 ORDER BY 1'),
        ends: rows(
          'SELECT outcome,code,detail,count(*) n FROM web_reply_ends WHERE outcome IS NOT NULL GROUP BY 1,2,3 ORDER BY 1,2,3',
        ),
      });
    }
    /**
     * The owner console's budget calls as the production object makes them: through its own guard, over its own `env.BUDGET`, a
     * service binding to the real budget Worker (an RPC stub). Every answer is HTTP 200 with the value or the error message, which
     * is the text the console's error mapping reads.
     */
    const budget = (new URL(request.url).pathname.match(/^\/__test\/budget-(summary|topup)$/) ?? [])[1];
    if (budget) {
      const guard = (this as unknown as { budgetGuard: WebBudgetGuard }).budgetGuard;
      try {
        if (budget === 'summary') return Response.json({ value: await guard.summary() });
        const body = (await request.json()) as { requestId: string; provider: 'deepseek' | 'fish'; micros: number };
        return Response.json({ value: await guard.topUp(body.requestId, body.provider, body.micros) });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    /**
     * The business object's BYOK model-list call as production makes it: the `byok.list` callback built by `application()` over
     * `this.env.GENERATION`, a service binding to the generation Worker (an RPC stub). Every answer is HTTP 200 with the value or
     * the thrown error message.
     */
    if (new URL(request.url).pathname === '/__test/byok-list') {
      const app = (
        this as unknown as {
          application(): {
            byok: { options: { list?: (job: { provider: string; key: string }) => Promise<unknown> } } | null;
          };
        }
      ).application();
      const list = app.byok?.options.list;
      if (!list) return Response.json({ error: 'BYOK_DISABLED' });
      try {
        const body = (await request.json()) as { provider: string; key: string };
        return Response.json({ value: await list(body) });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) });
      }
    }
    return super.fetch(request);
  }
}

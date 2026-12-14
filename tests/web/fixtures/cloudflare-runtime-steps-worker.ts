import { stateWorker, fixtureAppConfig } from './worker-fixture.ts';
import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import type { WebDurableStore } from '../../../apps/server/cloudflare/web-store.ts';
import { PrivateMediaObjects, type PrivateBucket } from '../../../apps/server/cloudflare/media-objects.ts';
import { fixtureStore, seedFixture } from './cloudflare-business-worker.ts';
import { WebProviderApplication } from '../../../apps/server/generation/web-provider-application.ts';
import { WebCharacterPreviews } from '../../../apps/server/characters/web-character-preview.ts';
import { WebAdminSpeech } from '../../../apps/server/characters/web-admin-speech.ts';
import { installWebRuntimeSteps } from '../../../apps/server/generation/web-runtime-steps.ts';

type Rows = Record<string, unknown>[];

/**
 * A business object's database in the Cloudflare runtime (workerd SQLite), started the way the business object starts: the
 * store with the R2 migration ledger, the application, then the preview and admin-speech services. `/start` answers what the
 * start left in `sqlite_master` and in the schema / marker tables; `/dump` answers every table (to make a database to start on).
 */
export class WebRuntimeStepsFixture {
  private readonly storage: DurableSQLStorage;
  private readonly bucket: PrivateBucket;
  constructor(ctx: { storage: DurableSQLStorage }, env: { MEDIA: PrivateBucket }) {
    this.storage = ctx.storage;
    this.bucket = env.MEDIA;
  }
  private rows(query: string, ...bindings: (string | number)[]): Rows {
    return this.storage.sql.exec(query, ...bindings).toArray() as Rows;
  }
  /** The objects of the database in creation order (`rowid`), without SQLite's and workerd's own. */
  private schema() {
    return this.rows(
      `SELECT type,name,tbl_name,sql FROM sqlite_master
      WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY rowid`,
    );
  }
  private tables() {
    return this.schema()
      .filter((row) => row.type === 'table')
      .map((row) => String(row.name));
  }
  /** The business start: the application, then the preview and admin-speech services the object builds next. */
  private start(store: WebDurableStore, now: number, byok: boolean) {
    const clock = { now: () => now };
    installWebRuntimeSteps(store, { now, byok, previews: true });
    const app = new WebProviderApplication(
      store,
      clock,
      fixtureAppConfig(store.instanceId),
      undefined,
      byok
        ? {
            byok: {
              enabled: true,
              checkModels: [],
              adapterModels: () => ({}),
              probe: async () => ({ ok: false, code: 'BYOK_UNAVAILABLE' }),
            } as never,
          }
        : {},
      undefined,
      true,
    );
    app.characterAdmin.enablePreviews(new WebCharacterPreviews(store, clock));
    new WebAdminSpeech(store, clock, (async () => ({})) as never, {} as never, 's2' as never);
  }
  /** Every `*_schema` table and every marker table: the version rows the steps' digests are kept in. */
  private markers() {
    const out: Record<string, Rows> = {};
    for (const name of this.tables().filter(
      (n) => /_schema(_v1|_prev)?$/.test(n) || /_(marker|schema_digest)$/.test(n),
    ))
      out[name] = this.rows(`SELECT * FROM ${name} ORDER BY 1,2`);
    return out;
  }
  async fetch(request: Request) {
    const url = new URL(request.url);
    const now = 1_800_000_000_000;
    if (url.pathname === '/dump') {
      const data: Record<string, Rows> = {};
      for (const name of this.tables()) data[name] = this.rows(`SELECT * FROM ${name}`);
      return Response.json({ schema: this.schema(), data });
    }
    if (url.pathname === '/restore') {
      // A database to start on: the objects in their creation order, then their rows (a start's own tables are in the dump too).
      const dump = (await request.json()) as { schema: Rows; data: Record<string, Rows> };
      this.storage.transactionSync(() => {
        const make = (type: 'table' | 'other') => {
          for (const row of dump.schema)
            if (row.sql && (row.type === 'table') === (type === 'table')) this.storage.sql.exec(String(row.sql));
        };
        make('table');
        for (const [table, rows] of Object.entries(dump.data))
          for (const row of rows) {
            const columns = Object.keys(row);
            this.storage.sql.exec(
              `INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
              ...columns.map((column) => row[column] as never),
            );
          }
        make('other');
      });
      return Response.json({ restored: this.tables().length });
    }
    if (url.pathname === '/start') {
      const store = fixtureStore(this.storage, new PrivateMediaObjects(this.bucket));
      seedFixture(store, { now: () => now });
      this.start(store, now, url.searchParams.get('byok') === 'on');
      const first = { schema: this.schema(), markers: this.markers() };
      // A second start on the database the first one made: every digest check runs again and nothing may change.
      this.start(store, now, url.searchParams.get('byok') === 'on');
      return Response.json({ ...first, again: { schema: this.schema(), markers: this.markers() } });
    }
    return new Response(null, { status: 404 });
  }
}
export default stateWorker('steps', { allowObjectQuery: true });

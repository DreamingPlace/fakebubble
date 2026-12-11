import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import { WebDurableStore } from '../../../apps/server/cloudflare/web-store.ts';
import { PrivateMediaObjects, type PrivateBucket } from '../../../apps/server/cloudflare/media-objects.ts';
import { webR2Migrations } from '../../../workers/web-cloudflare/migrations.ts';
import { configureWebProvider } from '../../../apps/server/generation/web-provider-configuration.ts';
import { WebProviderApplication } from '../../../apps/server/generation/web-provider-application.ts';
import { WebCharacterPreviews } from '../../../apps/server/characters/web-character-preview.ts';
import { WebAdminSpeech } from '../../../apps/server/characters/web-admin-speech.ts';
import { installWebRuntimeSteps } from '../../../apps/server/generation/web-runtime-steps.ts';
import { syntheticSelection } from './provider-selection.ts';

type Rows = Record<string, unknown>[];
const identity = {
  instanceId: '00000000-0000-4000-8000-000000000001',
  recoveryEpoch: '00000000-0000-4000-8000-000000000002',
};
const key = (n: number) => Buffer.alloc(32, n).toString('base64url');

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
  private store() {
    const media = new PrivateMediaObjects(this.bucket);
    return new WebDurableStore(this.storage, webR2Migrations, {
      ...identity,
      keys: { ipKey: Buffer.alloc(32, 1), requestKey: Buffer.alloc(32, 2) },
      providerAudio: media,
    });
  }
  private seed(store: WebDurableStore, now: number) {
    if (store.get('SELECT 1 FROM character_templates')) return;
    store.transaction(() => {
      const selected = syntheticSelection();
      for (const item of selected)
        store.run(
          'INSERT INTO character_templates VALUES (?,?,?)',
          item.characterId,
          item.personaVersion,
          JSON.stringify(item.template),
        );
      configureWebProvider(store, selected, now);
    });
  }
  /** The business start: the application, then the preview and admin-speech services the object builds next. */
  private start(store: WebDurableStore, now: number, byok: boolean) {
    const clock = { now: () => now };
    installWebRuntimeSteps(store, { now, byok, previews: true });
    const app = new WebProviderApplication(
      store,
      clock,
      {
        mode: 'provider-cloud',
        origin: 'https://fixture.invalid',
        cookieName: '__Host-fixture',
        instanceId: identity.instanceId,
        recoveryEpoch: identity.recoveryEpoch,
        ipKey: key(1),
        requestKey: key(2),
        sealKey: key(3),
        cursorKey: key(4),
      },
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
      const store = this.store();
      this.seed(store, now);
      this.start(store, now, url.searchParams.get('byok') === 'on');
      const first = { schema: this.schema(), markers: this.markers() };
      // A second start on the database the first one made: every digest check runs again and nothing may change.
      this.start(store, now, url.searchParams.get('byok') === 'on');
      return Response.json({ ...first, again: { schema: this.schema(), markers: this.markers() } });
    }
    return new Response(null, { status: 404 });
  }
}
export default {
  fetch(
    request: Request,
    env: {
      STATE: {
        idFromName(name: string): unknown;
        get(id: unknown): { fetch(request: Request): Promise<Response> };
      };
    },
  ) {
    return env.STATE.get(env.STATE.idFromName(new URL(request.url).searchParams.get('object') ?? 'steps')).fetch(
      request,
    );
  },
};

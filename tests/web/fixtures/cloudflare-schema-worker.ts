import { stateWorker, fixtureIdentity as identity } from './worker-fixture.ts';
import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import { webMigrations, webR2Migrations } from '../../../workers/web-cloudflare/migrations.ts';
import { WebDurableStore } from '../../../apps/server/cloudflare/web-store.ts';
import { PrivateMediaObjects } from '../../../apps/server/cloudflare/media-objects.ts';
import { DomainError } from '../../../packages/domain/errors.ts';

const unavailable = async (): Promise<never> => {
  throw new Error('UNEXPECTED_MEDIA_IO');
};

/** Real workerd SQLite: the store contract, and the migration ledger on the inline and the R2 authorities. Each request may name its object. */
export class WebSchemaFixture {
  private readonly storage: DurableSQLStorage;
  constructor(ctx: { storage: DurableSQLStorage }) {
    this.storage = ctx.storage;
  }
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === '/invalid') return this.invalidConcurrency();
    if (url.pathname === '/upgrade') return this.upgrade(url.searchParams);
    if (url.pathname === '/inline' || url.pathname === '/r2') return this.openLedger(url.pathname === '/r2');
    return this.contract(url.pathname);
  }
  /** The store contract, rollback, mismatch and persistence; any other path answers the whole schema of a fresh store. */
  private async contract(path: string) {
    let query = '';
    try {
      const storage: DurableSQLStorage = {
        transactionSync: (work) => this.storage.transactionSync(work),
        sql: {
          exec: (sql, ...bindings) => {
            query = sql;
            return this.storage.sql.exec(sql, ...bindings);
          },
        },
      };
      const errorCode = (work: () => unknown) => {
        try {
          work();
          return 'NO_ERROR';
        } catch (error) {
          return error instanceof DomainError ? error.code : 'SQL_ERROR';
        }
      };
      if (path === '/r2-without-storage' || path === '/inline-with-storage') {
        const error = errorCode(
          () =>
            new WebDurableStore(
              storage,
              path === '/r2-without-storage' ? webR2Migrations : webMigrations,
              path === '/r2-without-storage'
                ? identity
                : { ...identity, providerAudio: new PrivateMediaObjects({ get: unavailable, put: unavailable }) },
            ),
        );
        const tables = storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").toArray();
        new WebDurableStore(storage, webMigrations, identity);
        return Response.json({ error, tables });
      }
      if (path === '/foreign') {
        storage.sql.exec('CREATE TABLE beta_instance(singleton INTEGER PRIMARY KEY,instance_id TEXT)');
        storage.sql.exec("INSERT INTO beta_instance VALUES (1,'preserved')");
        const error = errorCode(() => new WebDurableStore(storage, webMigrations, identity));
        return Response.json({ error, rows: storage.sql.exec('SELECT * FROM beta_instance').toArray() });
      }
      if (path === '/fail-init') {
        const invalid = webMigrations.map((m) =>
          m.version === 110 ? { ...m, sql: m.sql + ';SELECT * FROM missing_table;' } : m,
        );
        const error = errorCode(() => new WebDurableStore(storage, invalid, identity));
        const tables = storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").toArray();
        new WebDurableStore(storage, webMigrations, identity);
        return Response.json({ error, tables });
      }
      const store = new WebDurableStore(storage, webMigrations, identity);
      if (path === '/contract') {
        store.run('CREATE TABLE cloud_test(id INTEGER PRIMARY KEY,value TEXT,bytes BLOB)');
        const result = store.run(
          'INSERT INTO cloud_test(value,bytes) VALUES (?,?)',
          'outer',
          new Uint8Array([1, 2, 3]),
        );
        const rolledBack = errorCode(() =>
          store.transaction(() => {
            store.run("UPDATE cloud_test SET value='rollback'");
            throw new Error('rollback');
          }),
        );
        const errors = [
          errorCode(() => store.run('UPDATE cloud_test SET id=?', 9007199254740992n)),
          errorCode(() => store.run('UPDATE cloud_test SET id=?', Infinity)),
          errorCode(() => store.transaction(async () => store.run("UPDATE cloud_test SET value='bad'"))),
          errorCode(() =>
            store.transaction(() => {
              store.run("UPDATE cloud_test SET value='bad'");
              return Promise.resolve();
            }),
          ),
          errorCode(
            () =>
              new WebDurableStore(storage, webMigrations, {
                ...identity,
                instanceId: '00000000-0000-4000-8000-000000000003',
              }),
          ),
          errorCode(
            () =>
              new WebDurableStore(storage, webMigrations, {
                ...identity,
                recoveryEpoch: '00000000-0000-4000-8000-000000000004',
              }),
          ),
          errorCode(
            () =>
              new WebDurableStore(
                storage,
                webMigrations.map((m) => ({ ...m, sql: m.sql + '\n' })),
                identity,
              ),
          ),
        ];
        const row = store.get<{ value: string; bytes: Uint8Array }>('SELECT * FROM cloud_test')!;
        return Response.json({ result, rolledBack, errors, row: { value: row.value, bytes: [...row.bytes] } });
      }
      if (path === '/persisted') return Response.json(store.get('SELECT value FROM cloud_test'));
      const tables = store.all<{ name: string }>(`SELECT name FROM sqlite_master
        WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'cf_*' ORDER BY name`);
      return Response.json({
        version: store.get('PRAGMA user_version'),
        budgets: store.all('SELECT * FROM web_provider_spending'),
        tables: tables.map(({ name }) => ({
          name,
          columns: store.all(`PRAGMA table_info("${name}")`),
          foreignKeys: store.all(`PRAGMA foreign_key_list("${name}")`),
          indexes: store.all(`PRAGMA index_list("${name}")`),
        })),
        triggers: store.all("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name"),
      });
    } catch (error) {
      return Response.json({ ok: false, query: query.slice(0, 180), error: String(error) }, { status: 500 });
    }
  }
  private names() {
    return this.storage.sql
      .exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
      .toArray()
      .map((row) => String(row.name));
  }
  /** The Worker-var limits a store refuses to start with. */
  private invalidConcurrency() {
    const storage = this.storage;
    const errors: string[] = [];
    for (const concurrency of [
      { maxTextRunning: 0 },
      { maxTextRunning: 65 },
      { maxTextRunning: 1.5 },
      { maxAudioRunning: 0 },
      { maxAudioRunning: 49 },
      { audioFallbackWaitMs: 999 },
    ])
      try {
        new WebDurableStore(storage, webMigrations, { ...identity, concurrency: concurrency as never });
        errors.push('STARTED');
      } catch (error) {
        errors.push(error instanceof DomainError ? error.code : 'OTHER');
      }
    return Response.json({ errors, tables: this.names() });
  }
  private async upgrade(params: URLSearchParams) {
    const storage = this.storage;
    // An authority created before a later step existed: the steps up to `through` (default 113) exactly as the
    // constructor applied them; opening it applies every newer step.
    const r2Mode = params.get('mode') === 'r2';
    const through = Number(params.get('through') ?? 113);
    const list = r2Mode ? webR2Migrations : webMigrations;
    const sha = async (sql: string) =>
      [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sql)))]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('');
    storage.sql.exec('CREATE TABLE cf_web_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL) STRICT');
    for (const m of list.filter((step) => step.version <= through)) {
      storage.sql.exec(m.sql);
      storage.sql.exec('INSERT INTO cf_web_migrations VALUES (?,?)', m.version, await sha(m.sql));
    }
    storage.sql.exec(
      'INSERT INTO web_instance(singleton,instance_id,recovery_epoch) VALUES (1,?,?)',
      identity.instanceId,
      identity.recoveryEpoch,
    );
    const ledger = () =>
      storage.sql
        .exec('SELECT version,sha256 FROM cf_web_migrations ORDER BY version')
        .toArray()
        .map((row) => `${row.version}:${row.sha256}`);
    const before = ledger();
    const store = new WebDurableStore(
      storage,
      list,
      r2Mode
        ? { ...identity, providerAudio: new PrivateMediaObjects({ get: unavailable, put: unavailable }) }
        : identity,
    );
    return Response.json({
      before,
      after: ledger(),
      version: store.get('PRAGMA user_version'),
      metrics: this.names().includes('web_operation_metrics'),
      review: {
        importance: storage.sql
          .exec('PRAGMA table_info(memory_topics)')
          .toArray()
          .some((column) => column.name === 'importance'),
        facts: this.names().includes('memory_facts'),
        reviewChanged: storage.sql
          .exec('PRAGMA table_info(web_operation_metrics)')
          .toArray()
          .some((column) => column.name === 'review_changed'),
      },
      embeddings: {
        vectors: this.names().includes('memory_embeddings'),
        attempts: this.names().includes('web_embed_attempts'),
        metrics: this.names().includes('web_embed_metrics'),
      },
      cocreation: {
        submissions: this.names().includes('web_cocreation_submissions'),
        answers: this.names().includes('web_cocreation_answers'),
      },
      logins: {
        logins: this.names().includes('web_player_logins'),
        challenges: this.names().includes('web_email_challenges'),
        daily: this.names().includes('web_player_email_daily'),
        throttle: this.names().includes('web_player_throttle'),
      },
      // (schema 119): the preview workbench tables.
      workbench: this.names().filter((n) => /^web_(preview_(runs|run_items|marks|rejected)|eval_sets?)/.test(n)),
      discardedColumn: storage.sql
        .exec('PRAGMA table_info(web_operation_metrics)')
        .toArray()
        .some((column) => column.name === 'discarded_audio_segments'),
    });
  }
  /** A fresh authority of either kind: its ledger, hashes and the tables of the later steps. */
  private openLedger(r2: boolean) {
    const storage = this.storage;
    const store = new WebDurableStore(
      storage,
      r2 ? webR2Migrations : webMigrations,
      r2
        ? {
            ...identity,
            providerAudio: new PrivateMediaObjects({ get: unavailable, put: unavailable }),
            concurrency: { maxTextRunning: 7, maxAudioRunning: 3 } as never,
          }
        : identity,
    );
    const tables = this.names();
    return Response.json({
      version: store.get('PRAGMA user_version'),
      metrics: tables.includes('web_operation_metrics') && tables.includes('web_attempt_rejections'),
      mediaIdNotNull: storage.sql
        .exec('PRAGMA table_info(web_publication_items)')
        .toArray()
        .find((column) => column.name === 'media_id')?.notnull,
      itemTriggers: storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='web_publication_items' ORDER BY name")
        .toArray()
        .map((row) => String(row.name)),
      ledger: storage.sql
        .exec('SELECT version FROM cf_web_migrations ORDER BY version')
        .toArray()
        .map((row) => row.version),
      hashes: storage.sql
        .exec('SELECT version,sha256 FROM cf_web_migrations ORDER BY version')
        .toArray()
        .map((row) => `${row.version}:${row.sha256}`),
      concurrency: store.concurrency,
      workbench: tables.filter((n) => /^web_(preview_(runs|run_items|marks|rejected)|eval_sets?)/.test(n)),
    });
  }
}
export default stateWorker('schema', { allowObjectQuery: true });

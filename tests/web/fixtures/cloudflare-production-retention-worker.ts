import {
  WebBusinessObject as ProductionObject,
  WebOperatorService as ProductionOperator,
  type WebBusinessEnvironment,
} from '../../../workers/web-cloudflare/business.ts';
import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import type { AlarmStorage } from '../../../apps/server/cloudflare/queue-alarm.ts';
import { WebDurableStore } from '../../../apps/server/cloudflare/web-store.ts';
import { PrivateMediaObjects } from '../../../apps/server/cloudflare/media-objects.ts';
import { WebCloudRetention } from '../../../apps/server/cloudflare/web-retention.ts';
import { webR2Migrations } from '../../../workers/web-cloudflare/migrations.ts';
import type { WebProviderApplication } from '../../../apps/server/generation/web-provider-application.ts';
import { endTrial, markAttemptUnknown, holdAgain } from './worker-fixture.ts';
type Context = {
  id: { toString(): string };
  storage: DurableSQLStorage & AlarmStorage;
  waitUntil(task: Promise<void>): void;
};

/**
 * Test graph only: lets the entrypoint's switch differ from the business object's. OPERATOR_SWITCH (when bound) replaces
 * OPERATOR_ENABLED in the entrypoint's env, while the object keeps the OPERATOR_ENABLED it was constructed with, which is the
 * state after a vars-only deploy over a business object that is never evicted.
 */
export class WebOperatorService extends ProductionOperator {
  constructor(ctx: never, env: never) {
    const switched = (env as { OPERATOR_SWITCH?: string }).OPERATOR_SWITCH;
    // @ts-expect-error The workers types declare a zero-argument constructor; the runtime passes (ctx, env).
    super(ctx, (switched === undefined ? env : { ...(env as object), OPERATOR_ENABLED: switched }) as never);
  }
}

const guardedTriggers = [
  'web_input_snapshots_no_delete',
  'web_v7_requests_no_delete',
  'web_v7_candidates_no_delete',
  'web_publications_no_delete',
  'web_publication_items_no_delete',
  'web_local_text_outputs_no_delete',
  'web_local_audio_outputs_no_delete',
  'web_provider_outputs_no_delete',
  'web_provider_candidates_no_delete',
  'web_provider_media_no_delete',
];
/** The steps a database that production left at schema 113 does not have. */
const newer = new Set(webR2Migrations.filter((m) => m.version > 113).map((m) => m.sql));

/**
 * Only the local test graph exports this inspector; the production class/Alarm are inherited unchanged.
 * With LEGACY_113=true the object behaves like the code that ran before migrations 114-116 existed: those steps are not
 * applied and the ledger stops at 113, so the real application (and its deletion schema) installs on a genuine 113 database.
 * Without it the production object applies them on the next start.
 */
export class WebBusinessObject extends ProductionObject {
  private readonly inspectStorage: Context['storage'];
  private readonly inspectRetention: WebCloudRetention;
  constructor(ctx: Context, env: WebBusinessEnvironment & { LEGACY_113?: string }) {
    const legacy = env.LEGACY_113 === 'true',
      sql = ctx.storage.sql,
      exec = sql.exec.bind(sql);
    if (legacy)
      Object.defineProperty(sql, 'exec', {
        configurable: true,
        value: (query: string, ...bindings: unknown[]) =>
          (exec as (q: string, ...b: unknown[]) => unknown)(newer.has(query) ? 'SELECT 1' : query, ...bindings),
      });
    super(ctx, env);
    this.inspectStorage = ctx.storage;
    const store = new WebDurableStore(ctx.storage, webR2Migrations, {
      instanceId: env.INSTANCE_ID,
      recoveryEpoch: env.RECOVERY_EPOCH,
      keys: { ipKey: Buffer.from(env.IP_KEY, 'base64url'), requestKey: Buffer.from(env.REQUEST_KEY, 'base64url') },
      providerAudio: new PrivateMediaObjects(env.MEDIA),
    });
    this.inspectRetention = new WebCloudRetention(store, { now: () => Date.now() });
    if (legacy) exec('DELETE FROM cf_web_migrations WHERE version>113');
  }
  async fetch(request: Request) {
    const url = new URL(request.url),
      path = url.pathname,
      sql = this.inspectStorage.sql;
    const rows = (query: string, ...bindings: (string | number)[]) => sql.exec(query, ...bindings).toArray();
    if (path === '/__test/diagnose') {
      try {
        const row = sql
          .exec("SELECT principal_id FROM web_guest_retention WHERE state='purging' LIMIT 1")
          .toArray()[0]!;
        this.inspectRetention.clearDatabase(row.principal_id as string);
        await this.inspectRetention.eraseAudio(row.principal_id as string);
        return Response.json({ cleared: true });
      } catch (error) {
        return Response.json({
          error: String(error),
          stack: error instanceof Error ? error.stack : null,
          platformTables: sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB '_cf*'").toArray(),
        });
      }
    }
    if (path === '/__test/expire') {
      // The object's own store, not this fixture's inspection store: the object's retention memo watches that one's writes.
      endTrial(
        (this as unknown as { store: WebDurableStore }).store,
        { only: 'active' },
        { startedAt: Date.now() - 2, expiresAt: Date.now() - 1 },
      );
      await this.inspectStorage.setAlarm(Date.now() + 1000);
      return Response.json({ scheduled: true });
    }
    if (path === '/__test/spending') {
      // Prove the real production SQL/runner passes USD3 without making paid requests.
      sql.exec('UPDATE web_provider_spending SET spent_micros=4000000');
      return Response.json(
        sql.exec('SELECT provider,limit_micros,spent_micros,held_micros FROM web_provider_spending').toArray(),
      );
    }
    if (path === '/__test/snapshot') {
      // Every table (blobs as hex) plus the schema text and this connection's write counter.
      const hex = (_key: string, value: unknown) =>
        value instanceof ArrayBuffer ? Buffer.from(value).toString('hex') : value;
      const tables = sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' ORDER BY name",
        )
        .toArray()
        .map((row) => row.name as string);
      return new Response(
        JSON.stringify(
          {
            schema: sql.exec('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY name').toArray(),
            tables: tables.map((name) => [name, sql.exec(`SELECT * FROM "${name}" ORDER BY rowid`).toArray()]),
            totalChanges: sql.exec('SELECT total_changes() AS n').toArray()[0]!.n,
          },
          hex,
        ),
      );
    }
    if (path === '/__test/seed-unknown') {
      // Real rows from a completed operation, moved to the UNKNOWN dispatch state the way a lost response leaves them.
      markAttemptUnknown(
        sql.exec.bind(sql),
        'rowid IN (SELECT rowid FROM web_provider_attempts ORDER BY operation_id,phase,ordinal LIMIT 2)',
        [],
      );
      sql.exec(
        "INSERT INTO web_embed_attempts(id,kind,world_id,conversation_id,character_id,model,texts,max_units,price_micros_per_million,held_micros,state,lease_expires_at,created_at,sent_at) VALUES ('embed-unknown-1','index','w','c','ch','m',1,10,5,5,'unknown',1,1,1),('embed-sent-1','index','w','c','ch','m',1,10,5,5,'sent',1,1,1)",
      );
      return Response.json({
        provider: sql
          .exec(
            "SELECT operation_id||'/'||phase||'/'||ordinal AS id FROM web_provider_attempts WHERE state='unknown' ORDER BY 1",
          )
          .toArray()
          .map((r) => r.id),
      });
    }
    if (path === '/__test/state')
      return Response.json({
        alarm: await this.inspectStorage.getAlarm(),
        retention: sql.exec('SELECT state,expires_at,db_cleared_at FROM web_guest_retention').toArray(),
        messages: sql.exec('SELECT count(*) n FROM messages').toArray()[0]!.n,
        outputs: sql.exec('SELECT count(*) n FROM web_provider_outputs').toArray()[0]!.n,
        pendingObjects: sql.exec('SELECT count(*) n FROM cf_web_audio_objects WHERE erased_at IS NULL').toArray()[0]!.n,
        operations: sql.exec('SELECT status FROM web_operations').toArray(),
        spending: sql
          .exec('SELECT provider,limit_micros,spent_micros,held_micros FROM web_provider_spending')
          .toArray(),
      });
    if (path === '/__test/upgrade-state') {
      const guarded = rows(
        `SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN (${guardedTriggers.map(() => '?').join(',')}) ORDER BY name`,
        ...guardedTriggers,
      );
      return Response.json({
        version: rows('SELECT max(version) v FROM cf_web_migrations')[0]!.v,
        triggers: guarded,
        schema: rows('SELECT type,name,sql FROM sqlite_master ORDER BY type,name'),
        deletionSchema: rows('SELECT * FROM web_character_deletion_schema'),
        items: rows('SELECT operation_id,ordinal,origin FROM web_publication_items ORDER BY operation_id,ordinal'),
        attempts: rows(
          'SELECT operation_id,phase,ordinal,state,held_micros,charged_micros,settled_at FROM web_provider_attempts ORDER BY operation_id,phase,ordinal',
        ),
        spending: rows('SELECT * FROM web_provider_spending ORDER BY provider'),
      });
    }
    if (path === '/__test/seed-unknown-speech') {
      // The same rows a lost response leaves: the attempt is UNKNOWN and its reservation is held again.
      const operation = url.searchParams.get('operation')!;
      const a = rows(
        "SELECT provider,held_micros,charged_micros FROM web_provider_attempts WHERE operation_id=? AND phase='speech' ORDER BY ordinal LIMIT 1",
        operation,
      )[0]!;
      markAttemptUnknown(
        sql.exec.bind(sql),
        "rowid=(SELECT rowid FROM web_provider_attempts WHERE operation_id=? AND phase='speech' ORDER BY ordinal LIMIT 1)",
        [operation],
      );
      holdAgain(sql.exec.bind(sql), {
        provider: a.provider as string,
        held: a.held_micros as number,
        charged: a.charged_micros as number,
      });
      return Response.json({ seeded: true });
    }
    if (path === '/__test/expire-character') {
      const now = Date.now();
      endTrial(
        (this as unknown as { store: WebDurableStore }).store,
        { characterId: url.searchParams.get('character')!, only: 'active' },
        { startedAt: now - 2, expiresAt: now - 1 },
      );
      await this.inspectStorage.setAlarm(now + 500);
      return Response.json({ scheduled: true });
    }
    if (path === '/__test/delete-character') {
      const app = (this as unknown as { application(): WebProviderApplication }).application();
      const origin = 'https://fixture.invalid',
        id = url.searchParams.get('character')!;
      const login = app.inviteAdmin.login(app.inviteAdmin.issueLoginGrant().token, origin);
      const actor = app.inviteAdmin.authorize(login.cookie, login.csrf, origin);
      const preview = app.characterDeletion.preview(id);
      app.characterDeletion.start(actor, id, {
        requestId: crypto.randomUUID(),
        previewHash: preview.previewHash,
        acknowledgeDeleteAllChats: true,
      });
      await app.characterDeletion.sweep();
      return Response.json(app.characterDeletion.status(id));
    }
    return super.fetch(request);
  }
}
export default {
  fetch(
    request: Request,
    env: WebBusinessEnvironment & {
      BUSINESS: { idFromString(id: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
    },
  ) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/__operator/')) {
      // A caller holding the BUSINESS binding but not the operator proof (what the edge worker is).
      const stub = env.BUSINESS.get(env.BUSINESS.idFromString(env.BUSINESS_OBJECT_ID)) as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      const proof = request.headers.get('x-proof');
      return Promise.resolve(stub[path.slice('/__operator/'.length)]!(...(proof === null ? [] : [proof]))).then(
        (value) => Response.json(value),
        (error: unknown) =>
          Response.json({ error: error instanceof Error ? error.message : 'FAILED' }, { status: 409 }),
      );
    }
    if (!path.startsWith('/__test/')) return new Response(null, { status: 404 });
    return env.BUSINESS.get(env.BUSINESS.idFromString(env.BUSINESS_OBJECT_ID)).fetch(request);
  },
};

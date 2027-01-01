import { WebHTTPFixture } from './cloudflare-http-worker.ts';
import { shiftTrial, endTrial, markAttemptUnknown, holdAgain } from './worker-fixture.ts';
import { DomainError } from '../../../packages/domain/errors.ts';
import { installWebByok } from '../../../apps/server/byok/web-byok-schema.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import {
  WebCloudRetention,
  durableRetentionMemory,
  inMemoryRetention,
  type RetentionReport,
} from '../../../apps/server/cloudflare/web-retention.ts';
import type { WebSystemOps } from '../../../apps/server/admin/web-system-admin.ts';
import {
  WebCloudBudgetClient,
  type WebBudgetStatusRPC,
  type WebBudgetTopUpRPC,
} from '../../../apps/server/cloudflare/web-budget-client.ts';
import { budgetAttempt, budgetBucket } from '../../../apps/server/budget/web-provider-budget-contract.ts';
import { pendingSettlements } from '../../../apps/server/budget/web-cost66b-schema.ts';
import { renewProviderPrices } from '../../../apps/server/generation/web-provider-configuration.ts';
import { expectedWebMigrations } from '../../../workers/web-cloudflare/migrations.ts';

/** Module-level on purpose: the base constructor builds the runner before any subclass field exists. */
const speech = { fail: false };
/** the media bucket refuses every ERASE (an empty put) while set: the purge's network step fails, its data step does not. */
const media = { eraseFail: false };
const DAY = 24 * 60 * 60_000;
const MODELS = ['deepseek', 'gemini', 'xai'] as const;

/**
 * The real-HTTP fixture with every player switch on. A test that binds PREVIEW_BUDGET (a WebBudgetObject holding two capped USD 3
 * grants) also gets the console's system pages, wired to it and to the price renewal the operator runs; without the binding those
 * pages have no system operations, as in the plain HTTP fixture. The /fixture/{world,cross,system}/* routes never ship.
 */
export class WebCrossPathFixture extends WebHTTPFixture {
  // A real WebCloudRetention over an in-memory ledger: /fixture/system/retention-fail writes failures into it like a failing sweep.
  private readonly ledger = inMemoryRetention();
  private readonly healthSource = new WebCloudRetention(this.store, this.clock, 0, undefined, this.ledger);
  private readonly budget: (WebBudgetStatusRPC & WebBudgetTopUpRPC) | undefined;
  private readonly reports: RetentionReport[] = [];
  private retentionUnderTest: WebCloudRetention | undefined;
  protected createRunner(audioMs?: number, beforeResult?: (provider: string, signal: AbortSignal) => Promise<void>) {
    return super.createRunner(audioMs, async (provider, signal) => {
      if (provider === 'speech' && speech.fail) throw new DomainError('FISH_RATE_LIMITED');
      await beforeResult?.(provider, signal);
    });
  }
  constructor(
    ctx: ConstructorParameters<typeof WebHTTPFixture>[0],
    env: ConstructorParameters<typeof WebHTTPFixture>[1],
  ) {
    super(ctx, {
      ...env,
      FIXTURE: {
        publicFreeTier: true,
        chatReview: true,
        playerModelChoice: MODELS,
        // Which console services the generation Worker serves, when one is bound.
        ...(env.FIXTURE?.preview ? { preview: env.FIXTURE.preview } : {}),
      },
      MEDIA: {
        ...(env.MEDIA.delete ? { delete: (key: string) => env.MEDIA.delete!(key) } : {}),
        get: (key) => env.MEDIA.get(key),
        put: async (key, bytes, options) => {
          if (!bytes.length && media.eraseFail) throw new DomainError('OFFLINE_ERASE_FAILED');
          return env.MEDIA.put(key, bytes, options);
        },
      },
    });
    this.budget = env.PREVIEW_BUDGET?.get(env.PREVIEW_BUDGET.idFromName('budget'));
  }
  /** Moves the sweeper's clock forward (the backoff is measured on it); nothing else reads it. */
  private skew = 0;
  private sweeper() {
    return (this.retentionUnderTest ??= new WebCloudRetention(
      this.store,
      { now: () => this.clock.now() + this.skew },
      DAY,
      (report) => this.reports.push(report),
      // As in production: the failure ledger lives in the Object's key-value storage, which creates workerd's _cf_KV.
      durableRetentionMemory(this.durableStorage as unknown as Parameters<typeof durableRetentionMemory>[0]),
    ));
  }
  /** BYOK's runtime step, as a start with BYOK_ENABLED on runs it (idempotent; the step checks its own digest). */
  private installByok(now: number) {
    installWebByok(this.store, now, webConcurrency(this.store).maxTextRunning);
  }
  private scopeOf(principalId: string) {
    return this.store.get<{ world_id: string; conversation_id: string; character_id: string; player_id: string }>(
      `SELECT o.world_id,o.conversation_id,o.character_id,p.player_id FROM web_operations o
      JOIN web_principals p ON p.id=o.principal_id WHERE o.principal_id=? ORDER BY o.created_at LIMIT 1`,
      principalId,
    )!;
  }
  protected override systemOps(): WebSystemOps | undefined {
    const budget = this.budget;
    if (!budget) return undefined;
    return {
      flags: () => ({
        signupBonus: this.store.publicFreeTier === true,
        playerModelChoice: this.store.playerModelChoice !== undefined,
        playerTextModels: this.store.playerModelChoice ? [...this.store.playerModelChoice] : null,
        voiceModel: 's3-pro',
        chatReview: false,
        turnstile: this.human !== undefined,
        alerts: false,
        alertMailBindingPresent: false,
        alertRecipientSet: false,
      }),
      // the owner alerts are on at the production default, so 消耗表 has a line to draw.
      alertDailySpendMicros: () => 5_000_000,
      // This fixture authority applies the R2 list (a media bucket is bound).
      migrations: () => ({ active: 'r2', ...expectedWebMigrations() }),
      budget: () => budget.summary(),
      retention: () => this.healthSource.health(),
      renewPrices: () => renewProviderPrices(this.store, this.clock.now()),
      topUp: (requestId, provider, micros) => budget.topUp(requestId, provider, micros),
      // 已按账单核对 of a player's call settles its shared reservation at the confirmed amount, as business.ts does.
      // A call made in the console settles its own reservation.
      shared: {
        read: (id, fingerprint) => budget.read(id, fingerprint),
        settleAttempt: (key) => new WebCloudBudgetClient(budget).settleAttempt(this.store, key),
        settle: (id, fingerprint, micros, receipt) => budget.settle(id, fingerprint, micros, receipt),
      },
    };
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    const route = path.startsWith('/fixture/world/')
      ? this.worldRoute
      : path.startsWith('/fixture/cross/')
        ? this.crossRoute
        : path.startsWith('/fixture/system/')
          ? this.systemRoute
          : null;
    if (!route) return super.fetch(request);
    const input = request.method === 'POST' ? ((await request.json()) as Record<string, any>) : {};
    return route.call(this, path, input);
  }
  /** Seeds, ages and inspects a world, and drives its sweep. */
  private async worldRoute(path: string, input: Record<string, any>): Promise<Response> {
    const now = this.clock.now();
    if (path === '/fixture/world/erase-fail') {
      media.eraseFail = input.on === true;
      return Response.json({ eraseFail: media.eraseFail });
    }
    if (path === '/fixture/world/speech-fail') {
      speech.fail = input.on === true;
      return Response.json({ speechFail: speech.fail });
    }
    if (path === '/fixture/world/alarm-retention') {
      // the queues keep running on the alarm either way.
      this.alarmRetention = input.on === true;
      return Response.json({ alarmRetention: this.alarmRetention });
    }
    if (path === '/fixture/world/sweep') {
      const result = await this.sweeper().sweep(16);
      return Response.json({ ...result, error: this.sweeper().lastError });
    }
    if (path === '/fixture/world/kv') {
      // one key through the Durable Object KV API, which makes workerd create its reserved _cf_KV table.
      await this.durableStorage.put(String(input.key), input.value ?? 1);
      return Response.json({ put: true });
    }
    if (path === '/fixture/world/unbonus') {
      // the shape of an account that signed up before the bonus (or while the bonus was off): a login, no bonus row.
      const { principalId } = input as { principalId: string };
      for (const table of ['web_points_events', 'web_points_balance', 'web_points_policy', 'web_signup_bonus'])
        this.store.run(`DELETE FROM ${table} WHERE principal_id=?`, principalId);
      this.store.run('DELETE FROM web_bonus_emails');
      return Response.json({ removed: true });
    }
    if (path === '/fixture/world/create-table') {
      // does workerd refuse an application table in its reserved _cf_ namespace? Answers with the error text.
      try {
        this.store.run(`CREATE TABLE ${String(input.name)}(id INTEGER PRIMARY KEY,world_id TEXT)`);
        if (typeof input.principalId === 'string')
          this.store.run(
            `INSERT INTO ${String(input.name)}(world_id) SELECT world_id FROM web_principals WHERE id=?`,
            input.principalId,
          );
        return Response.json({ created: true });
      } catch (error) {
        return Response.json({ created: false, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (path === '/fixture/world/reports') return Response.json(this.reports);
    if (path === '/fixture/world/skew') {
      this.skew += input.ms as number;
      return Response.json({ skew: this.skew });
    }
    // the owner's 重试清除 (系统状态): every guest held as 无法清除 is tried once more by the next sweep.
    if (path === '/fixture/world/retry-held') return Response.json({ released: await this.sweeper().retryHeld() });
    if (path === '/fixture/world/health') return Response.json(await this.sweeper().health());
    if (path === '/fixture/world/poison') {
      // A trigger that aborts the clear with a message that carries player data, the way a careless error text could.
      const { on, message } = input as { on: boolean; message?: string };
      this.store.run('DROP TRIGGER IF EXISTS cf_fixture_poison');
      if (on)
        this.store.run(
          `CREATE TRIGGER cf_fixture_poison BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'${String(message).replaceAll("'", "''")}'); END`,
        );
      return Response.json({ poisoned: on });
    }
    if (path === '/fixture/world/age') {
      // Let `ms` pass for one player: the trial window, the sessions and (if any) the login's last_seen_at.
      shiftTrial(this.store, input.principalId as string, input.ms as number);
      this.store.run(
        'UPDATE web_sessions SET created_at=created_at-?,last_active_at=last_active_at-?,absolute_expires_at=absolute_expires_at-? WHERE principal_id=?',
        input.ms,
        input.ms,
        input.ms,
        input.principalId,
      );
      this.store.run(
        'UPDATE web_player_logins SET last_seen_at=last_seen_at-? WHERE principal_id=?',
        input.ms,
        input.principalId,
      );
      return Response.json({ aged: true });
    }
    if (path === '/fixture/world/seed') {
      const { principalId } = input as { principalId: string };
      const s = this.scopeOf(principalId);
      const job = this.store.get<{ job_id: string }>(
        `SELECT p.job_id FROM web_publications p JOIN web_operations o ON o.id=p.operation_id
        WHERE o.principal_id=? LIMIT 1`,
        principalId,
      )!.job_id;
      const message = this.store.get<{ id: string }>(
        "SELECT id FROM messages WHERE world_id=? AND author_kind='player' LIMIT 1",
        s.world_id,
      )!.id;
      const operation = this.store.get<{ id: string }>(
        'SELECT id FROM web_operations WHERE principal_id=? ORDER BY created_at LIMIT 1',
        principalId,
      )!.id;
      const scope = [s.world_id, s.conversation_id, s.character_id];
      const run = (sql: string, ...args: (string | number | Uint8Array | null)[]) => this.store.run(sql, ...args);
      this.store.transaction(() => {
        // Memory: topic, mention, evidence snapshot, episode, its sources, catalog entry, correction, context version, fact.
        run("INSERT INTO memory_topics VALUES (?,?,?,'猫','long',2,?,?,5)", ...scope, now, now + DAY);
        run("INSERT INTO memory_mentions VALUES (?,?,?,'猫',?)", ...scope, message);
        run("INSERT OR IGNORE INTO job_evidence_snapshots VALUES (?,?,?,?,'[]')", ...scope, job);
        run(
          "INSERT INTO memory_episodes VALUES (?,?,?,'猫',?,'玩家养了一只猫','player_statement','[]',?)",
          ...scope,
          job,
          now,
        );
        run("INSERT INTO memory_episode_sources VALUES (?,?,?,'猫',?,'[]')", ...scope, job);
        run(
          "INSERT OR IGNORE INTO memory_catalog(id,world_id,conversation_id,character_id,topic_key) VALUES (lower(hex(randomblob(16))),?,?,?,'猫')",
          ...scope,
        );
        run(
          "INSERT INTO memory_corrections(id,world_id,conversation_id,character_id,topic_key,revision,request_id,request_hash,summary,reason,evidence_ids_json,recorded_at) VALUES (lower(hex(randomblob(16))),?,?,?,'猫',1,?,'h','玩家养了两只猫','更正','[]',?)",
          ...scope,
          `fix-${principalId}`,
          now,
        );
        run('INSERT OR IGNORE INTO memory_context_versions VALUES (?,?,?,1)', ...scope);
        run(
          'INSERT INTO memory_facts VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)',
          ...scope,
          `fact-${principalId}`,
          '宠物',
          '玩家养了一只猫',
          8,
          '[]',
          now,
          now,
        );
        // Embeddings: a ready vector, one call that never left (hold 5) and one in flight (hold 3).
        run(
          "INSERT INTO memory_embeddings VALUES (?,?,?,'猫','@cf/baai/bge-m3',1024,?,?,1,'ready',?)",
          ...scope,
          new Uint8Array(4096),
          'a'.repeat(64),
          now,
        );
        run(
          "INSERT OR IGNORE INTO web_provider_spending(provider,currency,limit_micros) VALUES ('cloudflare','USD',1000000)",
        );
        for (const [id, state, held] of [
          [`index-${principalId}`, 'not_sent', 5],
          [`flight-${principalId}`, 'sent', 3],
        ] as const)
          run(
            `INSERT INTO web_embed_attempts(id,kind,world_id,conversation_id,character_id,model,texts,max_units,
            price_micros_per_million,held_micros,state,sent_at,lease_expires_at,created_at)
            VALUES (?,'index',?,?,?,'@cf/baai/bge-m3',1,10,11800,?,?,?,?,?)`,
            id,
            ...scope,
            held,
            state,
            state === 'sent' ? now : null,
            now + 60_000,
            now,
          );
        // Chat review: the live code and the closed-banner mark (the real flow draws them when the owner reads a list).
        run('INSERT OR IGNORE INTO web_review_codes VALUES (?,?,?)', principalId, String(input.code ?? 'K7M2'), now);
        run('INSERT OR IGNORE INTO web_review_notice VALUES (?,?)', principalId, now);
        // A group with two members and one the player removed, renamed once.
        run(
          'INSERT INTO web_groups(id,principal_id,world_id,name,request_id,request_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
          `group-${principalId}`,
          principalId,
          s.world_id,
          '周末小队',
          'group-request',
          'a'.repeat(64),
          now,
          now,
        );
        for (const [position, member] of ['wei-guagua', 'jojo'].entries())
          run('INSERT INTO web_group_members VALUES (?,?,?)', `group-${principalId}`, member, position);
        run("INSERT INTO web_group_events VALUES (?,1,'member-removed','chen-jimi',?)", `group-${principalId}`, now);
        run("INSERT INTO web_group_renames VALUES (?,2,'新建群聊','周末小队',?)", `group-${principalId}`, now);
        // Points and billing rows of one operation (the real flow writes them when the player has points).
        run("INSERT OR IGNORE INTO web_player_model VALUES (?,'deepseek',NULL,?)", principalId, now);
        run("INSERT OR IGNORE INTO web_points_policy VALUES (?,'one_off',100,NULL,?,?)", principalId, now, now);
        run('INSERT OR IGNORE INTO web_points_balance VALUES (?,90,?,?)', principalId, now, now);
        run(
          "INSERT OR IGNORE INTO web_points_events(principal_id,operation_id,source,reason,delta,admin_id,price_version,created_at) VALUES (?,NULL,'bonus',NULL,100,NULL,1,?)",
          principalId,
          now,
        );
        run(
          "INSERT OR IGNORE INTO web_points_events(principal_id,operation_id,source,reason,delta,admin_id,price_version,created_at) VALUES (?,?,'spend','reply',-10,NULL,1,?)",
          principalId,
          operation,
          now,
        );
        run(
          "INSERT OR IGNORE INTO web_operation_models(operation_id,chosen,voice,points_charged,price_version,settled,created_at) VALUES (?,'deepseek',1,10,1,1,?)",
          operation,
          now,
        );
        run(
          "INSERT OR IGNORE INTO web_provider_backups VALUES (?,'draft',0,'xai','grok-4.7','XAI_RATE_LIMITED',0,?)",
          operation,
          now,
        );
      });
      return Response.json({ seeded: true });
    }
    if (path === '/fixture/world/seed-query-embeds') {
      // the reply-time embedding of a player's input (schema 116, kind 'query') is written once per operation for an
      // account / signup-bonus player, in the shape WebEmbedLedger.reserve + settleQuery/markUnknown leave: one 'known' row
      // (the vector and the text are never stored) and one UNKNOWN row that keeps its hold. Seeded here because the HTTP
      // fixture has no embedding service.
      const { principalId } = input as { principalId: string };
      const s = this.scopeOf(principalId);
      this.store.run(
        "INSERT OR IGNORE INTO web_provider_spending(provider,currency,limit_micros) VALUES ('cloudflare','USD',1000000)",
      );
      const operations = this.store.all<{ id: string }>(
        'SELECT id FROM web_operations WHERE principal_id=? ORDER BY created_at',
        principalId,
      );
      operations.forEach((operation, index) => {
        const unknown = index % 2 === 1;
        this.store.run(
          `INSERT INTO web_embed_attempts(id,kind,world_id,conversation_id,character_id,operation_id,model,texts,max_units,
          price_micros_per_million,held_micros,items_json,state,outcome,usage_units,charged_micros,lease_expires_at,
          created_at,sent_at,settled_at)
          VALUES (?,'query',?,?,?,?,'@cf/baai/bge-m3',1,10,11800,5,NULL,?,?,?,?,?,?,?,?)`,
          `query-${operation.id}`,
          s.world_id,
          s.conversation_id,
          s.character_id,
          operation.id,
          unknown ? 'unknown' : 'known',
          unknown ? null : 'succeeded',
          unknown ? null : 7,
          unknown ? null : 1,
          now + 60_000,
          now,
          now,
          unknown ? null : now,
        );
      });
      return Response.json({ seeded: operations.length });
    }
    if (path === '/fixture/world/schema') {
      // every application table of the live business schema (migrations + every runtime step a start runs, BYOK's
      // included: production has BYOK_ENABLED on) and its column names. Names only, never a row.
      this.installByok(now);
      return Response.json(
        this.store
          .all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf*' ORDER BY name",
          )
          .map(({ name }) => ({
            table: name,
            columns: this.store.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((c) => c.name),
          })),
      );
    }
    if (path === '/fixture/world/seed-byok') {
      // a saved API key (sealed bytes), its selection, a request, a voice day and one reply written with it, in the
      // persisted shapes. Seeded because the HTTP fixture has no provider to test a key against.
      const { principalId } = input as { principalId: string };
      const s = this.scopeOf(principalId);
      const operation = this.store.get<{ id: string }>(
        'SELECT id FROM web_operations WHERE principal_id=? ORDER BY created_at LIMIT 1',
        principalId,
      )!.id;
      const key = 'k'.repeat(32);
      this.installByok(now);
      this.store.transaction(() => {
        this.store.run(
          `INSERT INTO web_byok_keys(id,principal_id,world_id,provider,sealed,last4,status,reason,models_json,models_at,created_at)
          VALUES (?,?,?,'deepseek',?,'abcd','ok',NULL,'[]',?,?)`,
          key,
          principalId,
          s.world_id,
          new Uint8Array(32),
          now,
          now,
        );
        this.store.run('INSERT INTO web_byok_selection VALUES (?,?,?,?)', principalId, key, 'deepseek-chat', now);
        this.store.run(
          'INSERT INTO web_byok_requests VALUES (?,?,?,?,?)',
          principalId,
          'byok-66b',
          'h'.repeat(64),
          key,
          now,
        );
        this.store.run("INSERT INTO web_byok_voice_days VALUES (?,'2026-12-01',1)", principalId);
        this.store.run(
          `INSERT INTO web_byok_operations(operation_id,world_id,conversation_id,key_id,provider,model,check_model,created_at)
          VALUES (?,?,?,?,'deepseek','deepseek-chat','deepseek-chat',?)`,
          operation,
          s.world_id,
          s.conversation_id,
          key,
          now,
        );
      });
      return Response.json({ seeded: true });
    }
    if (path === '/fixture/world/seed-conversation-deletion') {
      // the record the owner's 删除对话 (conversations-delete) leaves for one of the player's conversations (ids and times),
      // in the shape deleteConversationData writes; the deletion itself has its own tests.
      const { principalId } = input as { principalId: string };
      const s = this.scopeOf(principalId);
      this.store.run(
        `INSERT INTO web_conversation_deletions(world_id,conversation_id,principal_id,character_id,deleted_at,audio_cleared_at)
        VALUES (?,?,?,?,?,?)`,
        s.world_id,
        `${s.conversation_id}-deleted`,
        principalId,
        s.character_id,
        now,
        now,
      );
      return Response.json({ seeded: true });
    }
    if (path === '/fixture/world/table-map') {
      // every table of the live provider schema that has a world_id or operation_id column, how many rows of the
      // given player's world / operations it holds, and which audit list it falls in. Names, columns and counts only.
      const { principalId } = input as { principalId?: string };
      const world = principalId
        ? this.store.get<{ world_id: string }>('SELECT world_id FROM web_principals WHERE id=?', principalId)?.world_id
        : undefined;
      const tables = this.store
        .all<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf*' ORDER BY name",
        )
        .map((t) => t.name);
      const map = tables.flatMap((name) => {
        const columns = this.store.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((c) => c.name);
        const byWorld = columns.includes('world_id'),
          byOperation = columns.includes('operation_id');
        if (!byWorld && !byOperation) return [];
        const count = (sql: string) => (world ? this.store.get<{ n: number }>(sql, world)!.n : 0);
        return [
          {
            table: name,
            worldId: byWorld,
            operationId: byOperation,
            worldRows: byWorld ? count(`SELECT count(*) n FROM "${name}" WHERE world_id=?`) : 0,
            operationRows: byOperation
              ? count(
                  `SELECT count(*) n FROM "${name}" WHERE operation_id IN (SELECT id FROM web_operations WHERE world_id=?)`,
                )
              : 0,
          },
        ];
      });
      return Response.json(map);
    }
    if (path === '/fixture/world/state') {
      // Every table that names this player's world or principal, with the rows it still holds (names and counts only).
      const { principalId } = input as { principalId: string };
      const world = this.store.get<{ world_id: string }>(
        'SELECT world_id FROM web_principals WHERE id=?',
        principalId,
      )!.world_id;
      const rows: Record<string, number> = {};
      const tables = this.store
        .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf*'")
        .map((t) => t.name);
      for (const name of tables) {
        const columns = this.store.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((c) => c.name);
        const where = columns.includes('world_id')
          ? ['world_id=?', world]
          : columns.includes('principal_id')
            ? ['principal_id=?', principalId]
            : null;
        if (!where) continue;
        const n = this.store.get<{ n: number }>(`SELECT count(*) n FROM "${name}" WHERE ${where[0]}`, where[1]!)!.n;
        if (n > 0) rows[name] = n;
      }
      return Response.json({
        rows,
        retention: this.store.get(
          'SELECT state,db_cleared_at FROM web_guest_retention WHERE principal_id=?',
          principalId,
        ),
        foreignKeyViolations: this.store.all('PRAGMA foreign_key_check').length,
      });
    }
    return new Response(null, { status: 404 });
  }
  /**
   * Puts OLD data next to NEW data: an old invited player (with and without a login) in exactly the shape migration 126
   * leaves, and the switches / refill day / expiry that a real clock would move.
   */
  private async crossRoute(path: string, input: Record<string, any>): Promise<Response> {
    const store = this.store;
    const now = this.clock.now();
    if (path === '/fixture/cross/choice') {
      Object.assign(store, { playerModelChoice: input.on === true ? MODELS : undefined });
      return Response.json({ on: input.on === true });
    }
    if (path === '/fixture/cross/signup-switch') {
      Object.assign(store, { publicFreeTier: input.on === true });
      return Response.json({ on: input.on === true });
    }
    if (path === '/fixture/cross/group-chat') {
      Object.assign(store, { groupChat: input.value === 'off' ? undefined : input.value });
      return Response.json({ groupChat: input.value });
    }
    if (path === '/fixture/cross/admin-email') {
      // The owner's bound login address: a player account with the same address is a tester.
      store.run("UPDATE web_admin_members SET email=?,password_hash='fixture' WHERE role='owner'", input.email);
      return Response.json({ bound: true });
    }
    if (path === '/fixture/cross/group-rows') {
      const count = (table: string) => store.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n;
      return Response.json({
        groups: count('web_groups'),
        members: count('web_group_members'),
        events: count('web_group_events'),
        renames: count('web_group_renames'),
        foreignKeyViolations: store.all('PRAGMA foreign_key_check').length,
      });
    }
    if (path === '/fixture/cross/conversation') {
      // What one conversation holds: how many messages, memories by character, unerased voice objects, and its frozen requests.
      const scope = [input.conversationId as string];
      const count = (sql: string) => store.get<{ n: number }>(sql, ...scope)!.n;
      return Response.json({
        messages: count('SELECT count(*) n FROM messages WHERE conversation_id=?'),
        bubbles: count('SELECT count(*) n FROM web_turn_bubbles WHERE conversation_id=?'),
        publications: count('SELECT count(*) n FROM web_publications WHERE conversation_id=?'),
        ratings: count('SELECT count(*) n FROM web_feedback WHERE conversation_id=?'),
        events: count('SELECT count(*) n FROM web_local_events WHERE conversation_id=?'),
        voices: count(
          'SELECT count(*) n FROM cf_web_audio_objects x JOIN web_operations o ON o.id=x.operation_id WHERE o.conversation_id=? AND x.erased_at IS NULL',
        ),
        memories: store
          .all<{ character_id: string }>(
            'SELECT DISTINCT character_id FROM memory_topics WHERE conversation_id=? ORDER BY character_id',
            ...scope,
          )
          .map((row) => row.character_id),
        operations: store.all(
          `SELECT o.id,o.character_id characterId,o.status,o.input_message_id IS NULL cleared,m.points_charged points
          FROM web_operations o LEFT JOIN web_operation_models m ON m.operation_id=o.id WHERE o.conversation_id=? ORDER BY o.created_at,o.rowid`,
          ...scope,
        ),
        // The shared budget's side of each paid call: what was held for it, and how it was settled.
        calls: store.all(
          `SELECT o.character_id characterId,a.phase,a.provider,a.model,a.price_id price,a.state,a.outcome,a.held_micros held,a.charged_micros charged
          FROM web_provider_attempts a JOIN web_operations o ON o.id=a.operation_id WHERE o.conversation_id=?
          ORDER BY o.created_at,o.rowid,a.ordinal,a.phase`,
          ...scope,
        ),
        requests: store
          .all<{ request_json: string }>(
            'SELECT request_json FROM web_v7_requests r JOIN web_operations o ON o.id=r.operation_id WHERE o.conversation_id=? ORDER BY o.created_at,o.rowid',
            ...scope,
          )
          .map((row) => JSON.parse(row.request_json)),
      });
    }
    if (path === '/fixture/cross/legacy') {
      // the shape migration 126 leaves an old invited player in. Kind 'invite' no longer exists: with a
      // login the player is a guest holding the unlimited entitlement migration 125 backfilled for it (its old code row stays, as
      // the entitlement references it); without a login it is a guest whose window is over (no access).
      const { principalId, login } = input as { principalId: string; login: boolean };
      store.transaction(() => {
        if (login) {
          store.run("INSERT OR IGNORE INTO admin_sessions VALUES ('legacy-admin','h',?,?,NULL)", now, now + 86_400_000);
          store.run(
            "INSERT OR IGNORE INTO web_invite_batches(id,name,tier,created_at) VALUES ('legacy:old','old','unlimited',1)",
          );
          store.run(
            `INSERT INTO web_invite_codes(id,code_digest,issue_request_id,issue_digest,capacity,redeemed_count,status,batch,created_by,created_at,batch_id)
            VALUES (?,?,?,?,1,1,'active','old','legacy-admin',1,'legacy:old')`,
            `invite-${principalId}`,
            `digest-${principalId}`,
            `issue-${principalId}`,
            'd',
          );
          store.run(
            `INSERT INTO web_entitlements(id,principal_id,source,invite_id,batch_id,kind,starts_at,expires_at,created_at)
            VALUES (?,?,'invite',?,'legacy:old','unlimited',1,NULL,1)`,
            `legacy:grant-${principalId}`,
            principalId,
            `invite-${principalId}`,
          );
        } else
          endTrial(
            store,
            { principalId },
            { startedAt: now - 30 * 86_400_000, expiresAt: now - 23 * 86_400_000 },
            { activate: true, bumpRevision: true },
          );
      });
      return Response.json({ inviteId: `invite-${principalId}` });
    }
    if (path === '/fixture/cross/legacy-126') {
      // a principal in EXACTLY the shape migration 126 leaves: a guest whose window is over, still holding the old
      // invite rows - an UNREVOKED grant, a credential, an identity receipt, a credential receipt, a redemption and the sessions
      // those receipts point at. (126 never touched these tables.)
      const { principalId } = input as { principalId: string };
      const p = store.get<{ player_id: string; world_id: string }>(
        'SELECT player_id,world_id FROM web_principals WHERE id=?',
        principalId,
      )!;
      const live = store.get<{ recovery_epoch: string; security_revision: number }>(
        'SELECT recovery_epoch,security_revision FROM web_sessions WHERE principal_id=? LIMIT 1',
        principalId,
      )!;
      const blob = (n: number) => new Uint8Array(n).fill(7);
      store.transaction(() => {
        store.run("INSERT OR IGNORE INTO admin_sessions VALUES ('legacy-admin','h',?,?,NULL)", now, now + 86_400_000);
        for (const name of ['old', 'new', 'rotated'])
          store.run(
            'INSERT INTO web_sessions(id,token_digest,principal_id,recovery_epoch,security_revision,csrf_seed,created_at,last_active_at,absolute_expires_at,revoked_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
            `legacy-${name}-${principalId}`,
            `legacy-digest-${name}-${principalId}`,
            principalId,
            live.recovery_epoch,
            live.security_revision,
            blob(32),
            now - 30 * 86_400_000,
            now - 30 * 86_400_000,
            now + 86_400_000,
            name === 'old' ? now - 29 * 86_400_000 : null,
          );
        store.run(
          `INSERT INTO web_invite_codes(id,code_digest,issue_request_id,issue_digest,capacity,redeemed_count,status,batch,created_by,created_at)
          VALUES (?,?,?,?,1,1,'active','old','legacy-admin',1)`,
          `lc-${principalId}`,
          `lc-digest-${principalId}`,
          `lc-issue-${principalId}`,
          'd',
        );
        store.run(
          'INSERT INTO web_invite_grants(id,invite_id,principal_id,player_id,world_id,redeemed_at) VALUES (?,?,?,?,?,?)',
          `lg-${principalId}`,
          `lc-${principalId}`,
          principalId,
          p.player_id,
          p.world_id,
          now - 30 * 86_400_000,
        );
        store.run(
          'INSERT INTO web_invite_credentials(grant_id,secret_digest,created_at) VALUES (?,?,?)',
          `lg-${principalId}`,
          `secret-${principalId}`,
          now - 30 * 86_400_000,
        );
        store.run(
          `INSERT INTO web_invite_identity_receipts(id,old_session_id,new_session_id,grant_id,request_id,code_digest,public_receipt,key_id,nonce,ciphertext,auth_tag,created_at,expires_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          `lir-${principalId}`,
          `legacy-old-${principalId}`,
          `legacy-new-${principalId}`,
          `lg-${principalId}`,
          'req-1',
          `lc-digest-${principalId}`,
          'pub',
          'k',
          blob(12),
          blob(32),
          blob(16),
          now - 30 * 86_400_000,
          now - 29 * 86_400_000,
        );
        store.run(
          `INSERT INTO web_invite_credential_receipts(id,grant_id,request_id,old_secret_digest,new_secret_digest,new_session_id,key_id,nonce,ciphertext,auth_tag,created_at,expires_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          `lcr-${principalId}`,
          `lg-${principalId}`,
          'req-2',
          `secret-${principalId}`,
          `secret2-${principalId}`,
          `legacy-rotated-${principalId}`,
          'k',
          blob(12),
          blob(32),
          blob(16),
          now - 20 * 86_400_000,
          now - 19 * 86_400_000,
        );
        store.run(
          'INSERT INTO web_invite_redemptions(principal_id,request_id,code_digest,grant_id,redeemed_at) VALUES (?,?,?,?,?)',
          principalId,
          'req-1',
          `lc-digest-${principalId}`,
          `lg-${principalId}`,
          now - 30 * 86_400_000,
        );
        endTrial(
          store,
          { principalId },
          { startedAt: now - 30 * 86_400_000, expiresAt: now - 23 * 86_400_000 },
          { activate: true, bumpRevision: true },
        );
      });
      return Response.json({ shaped: true });
    }
    if (path === '/fixture/cross/legacy-rows') {
      // What the old invite tables still hold for this principal (counts only, by table) and whether any grant is unrevoked.
      const id = input.principalId as string;
      const count = (sql: string) => store.get<{ n: number }>(sql, id)!.n;
      return Response.json({
        grants: count('SELECT count(*) n FROM web_invite_grants WHERE principal_id=?'),
        unrevokedGrants: count('SELECT count(*) n FROM web_invite_grants WHERE principal_id=? AND revoked_at IS NULL'),
        redemptions: count('SELECT count(*) n FROM web_invite_redemptions WHERE principal_id=?'),
        credentials: count(
          'SELECT count(*) n FROM web_invite_credentials c JOIN web_invite_grants g ON g.id=c.grant_id WHERE g.principal_id=?',
        ),
        identityReceipts: count(
          'SELECT count(*) n FROM web_invite_identity_receipts c JOIN web_invite_grants g ON g.id=c.grant_id WHERE g.principal_id=?',
        ),
        credentialReceipts: count(
          'SELECT count(*) n FROM web_invite_credential_receipts c JOIN web_invite_grants g ON g.id=c.grant_id WHERE g.principal_id=?',
        ),
      });
    }
    if (path === '/fixture/cross/old-batch') {
      // turn a batch into one made BEFORE migration 127: a digest and nothing sealed, and no creating member.
      store.run('UPDATE web_invite_codes SET code_sealed=NULL WHERE batch_id=?', input.batchId);
      store.run('UPDATE web_invite_batches SET created_by_member=NULL WHERE id=?', input.batchId);
      return Response.json({ old: true });
    }
    if (path === '/fixture/cross/invite-audit') {
      // The administrators' audit entries for invite codes (action, target, actor): what the log holds, never a code.
      return Response.json(
        store.all("SELECT actor_id,action,target_id FROM web_admin_audit WHERE action LIKE 'invite-%' ORDER BY seq"),
      );
    }
    if (path === '/fixture/cross/review-switch') {
      Object.assign(store, { chatReview: input.on === true });
      return Response.json({ on: input.on === true });
    }
    if (path === '/fixture/cross/trial-over') {
      // A guest whose trial window ended (nothing legacy about it).
      endTrial(
        store,
        { principalId: input.principalId as string },
        { startedAt: now - 30 * 86_400_000, expiresAt: now - 23 * 86_400_000 },
        { activate: true, bumpRevision: true },
      );
      return Response.json({ over: true });
    }
    if (path === '/fixture/cross/rewind-refill') {
      // A UTC midnight passed since the last refill: the (player, day) rows move one day back.
      store.run("UPDATE web_entitlement_refills SET day=date(day,'-1 day') WHERE principal_id=?", input.principalId);
      return Response.json({ rewound: true });
    }
    if (path === '/fixture/cross/expire') {
      store.run(
        'UPDATE web_entitlements SET starts_at=1,expires_at=? WHERE principal_id=?',
        now - 1000,
        input.principalId,
      );
      return Response.json({ expired: true });
    }
    if (path === '/fixture/cross/state') {
      const id = input.principalId as string;
      return Response.json({
        kind: store.get<{ kind: string }>('SELECT kind FROM web_principals WHERE id=?', id)?.kind,
        retention: store.get<{ state: string }>('SELECT state FROM web_guest_retention WHERE principal_id=?', id)
          ?.state,
        spends: store.get<{ n: number }>(
          "SELECT count(*) n FROM web_points_events WHERE principal_id=? AND source='spend'",
          id,
        )!.n,
        refills: store.get<{ n: number }>(
          "SELECT count(*) n FROM web_points_events WHERE principal_id=? AND source='daily_refill'",
          id,
        )!.n,
        balance:
          store.get<{ balance: number }>('SELECT balance FROM web_points_balance WHERE principal_id=?', id)?.balance ??
          null,
        liveSessions: store.get<{ n: number }>(
          'SELECT count(*) n FROM web_sessions WHERE principal_id=? AND revoked_at IS NULL',
          id,
        )!.n,
      });
    }
    return new Response(null, { status: 404 });
  }
  /** Sets the facts only a real clock or deployment would: spend, UNKNOWN calls, an expiring price. */
  private async systemRoute(path: string, input: Record<string, any>): Promise<Response> {
    const store = this.store;
    if (path === '/fixture/system/prices') {
      // Every price row of the database as it is: provider, model, phase, unit, number, version, window.
      return Response.json(
        store.all(
          'SELECT provider,model,phase,unit,upper_micros_per_unit upper,version,valid_from validFrom,valid_until validUntil FROM web_provider_prices ORDER BY provider,model,phase,version',
        ),
      );
    }
    if (path === '/fixture/system/operator-renew') {
      // What `renew-prices` runs in the operator Worker: WebCloudSetup.renewPrices() is renewProviderPrices(store, now) behind a ready() check.
      return Response.json(renewProviderPrices(store, this.clock.now()));
    }
    if (path === '/fixture/system/retention-fail') {
      const ledger = await this.ledger.load();
      ledger.failures[input.principalId as string] = [input.count, this.clock.now(), input.detail];
      await this.ledger.save(ledger);
      return Response.json({ saved: true });
    }
    if (path === '/fixture/system/budget') return Response.json(await this.budget!.summary());
    // The one known call of a phase, as its stored bill says.
    if (path === '/fixture/system/bill') {
      const row = store.get<{ charged: number; receipt: string }>(
        `SELECT charged_micros charged,receipt_json receipt FROM web_provider_attempts WHERE phase=? AND state='known'`,
        input.phase,
      )!;
      return Response.json({ charged: row.charged, receipt: JSON.parse(row.receipt) });
    }
    // How many settled calls the next start would still take to the shared budget, and how many never go there again.
    if (path === '/fixture/system/pending')
      return Response.json([
        pendingSettlements(store)!.length,
        store.get<{ n: number }>('SELECT count(*) n FROM web_cost66_settled')!.n,
      ]);
    if (path === '/fixture/system/local-limits')
      return Response.json(
        store.all('SELECT provider,limit_micros limitMicros FROM web_provider_spending ORDER BY provider'),
      );
    if (path === '/fixture/system/events') {
      const id = input.principalId as string;
      return Response.json(
        store.all('SELECT source,delta,admin_id adminId FROM web_points_events WHERE principal_id=? ORDER BY id', id),
      );
    }
    if (path === '/fixture/system/balance')
      return Response.json({
        balance:
          store.get<{ balance: number }>(
            'SELECT balance FROM web_points_balance WHERE principal_id=?',
            input.principalId,
          )?.balance ?? null,
      });
    if (path === '/fixture/system/set-balance') {
      // A level the real flow reaches through spending or earlier grants.
      store.run('UPDATE web_points_balance SET balance=? WHERE principal_id=?', input.balance, input.principalId);
      return Response.json({ set: true });
    }
    if (path === '/fixture/system/player-number') {
      const row = store.get<{ number: string }>(
        'SELECT number FROM web_player_numbers WHERE principal_id=?',
        input.principalId,
      );
      return Response.json({ number: row?.number ?? null });
    }
    if (path === '/fixture/system/audit')
      return Response.json(
        store.all('SELECT actor_id actorId,action,target_id targetId FROM web_admin_audit ORDER BY seq'),
      );
    if (path === '/fixture/system/unknown') {
      // An UNKNOWN provider attempt row as the ledger leaves one: counted by the page, never retried, never released.
      markAttemptUnknown(
        store.run.bind(store),
        'rowid=(SELECT rowid FROM web_provider_attempts LIMIT 1)',
        [],
        this.clock.now() - 3 * 3_600_000,
      );
      return Response.json({
        n: store.get<{ n: number }>("SELECT count(*) n FROM web_provider_attempts WHERE state='unknown'")!.n,
      });
    }
    if (path === '/fixture/system/unknown-held') {
      // the rows a lost response leaves for ONE call: UNKNOWN again, its hold put back (it was released when it settled). `phase` picks
      // the call; `reserved: false` is a call the shared budget has no entry for.
      const row = store.get<{
        operation_id: string;
        phase: string;
        ordinal: number;
        provider: string;
        held: number;
        charged: number;
      }>(
        `SELECT operation_id,phase,ordinal,provider,held_micros held,charged_micros charged FROM web_provider_attempts
        WHERE phase=? AND state='known' LIMIT 1`,
        input.phase ?? 'draft',
      )!;
      markAttemptUnknown(
        store.run.bind(store),
        'operation_id=? AND phase=? AND ordinal=?',
        [row.operation_id, row.phase, row.ordinal],
        this.clock.now() - 2 * 3_600_000,
      );
      // Its dispatch-ledger twin, as a call that went UNKNOWN after this part leaves it (the running-slot ticket already freed).
      store.run(
        `UPDATE web_external_attempts SET dispatch_state='unknown',outcome=NULL,receipt_json=NULL,usage_json='{"ticketFreed":true}',settled_at=NULL,
        sent_at=COALESCE(sent_at,?) WHERE operation_id=? AND phase=? AND ordinal=?`,
        this.clock.now() - 2 * 3_600_000,
        row.operation_id,
        row.phase,
        row.ordinal,
      );
      holdAgain(store.run.bind(store), row);
      // The fixture's replies run without the shared budget: the reservation such a call holds there is made here.
      const { id, fingerprint } = budgetAttempt(store, {
        operationId: row.operation_id,
        phase: row.phase as 'draft' | 'review' | 'speech',
        ordinal: row.ordinal,
      });
      if (input.reserved !== false) await this.budget!.reserve(id, budgetBucket(row.provider), fingerprint, row.held);
      return Response.json({ held: row.held });
    }
    return new Response(null, { status: 404 });
  }
}
export { default, PreviewBudgetFixture } from './cloudflare-http-worker.ts';

// Part 24k-2 (named exception): the welcome fixtures/assertions in this file moved from welcome {text,version} to welcomes [{id,text,weight}]; nothing else was changed.
import { installWebRuntimeSteps } from '../../../apps/server/generation/web-runtime-steps.ts';
import { WebCharacterPreviews } from '../../../apps/server/characters/web-character-preview.ts';
import { legacySchema } from './legacy-schema.ts';
import { WebCharacterPreviewRunner } from '../../../apps/server/characters/web-character-preview-runner.ts';
import { WebAdminSpeech } from '../../../apps/server/characters/web-admin-speech.ts';
import { WebClipDirection } from '../../../apps/server/characters/web-clip-direction.ts';
import {
  WebCloudTextGenerator,
  webCloudDirection,
  webCloudJudge,
  webCloudSpeech,
} from '../../../apps/server/cloudflare/web-generators.ts';
import type { WebGenerationBinding } from '../../../packages/contracts/web-generation-rpc.ts';
import type { WebBudgetStatusRPC, WebBudgetTopUpRPC } from '../../../apps/server/cloudflare/web-budget-client.ts';
import { WebBudgetObject } from '../../../workers/web-cloudflare/budget.ts';

type PreviewBudgetNamespace = {
  idFromName(name: string): { toString(): string };
  get(id: unknown): WebBudgetStatusRPC & WebBudgetTopUpRPC;
};
const ALERT_FIXTURE_BASE_MS = Date.parse('2026-01-05T02:00:00Z');

export class PreviewBudgetFixture extends WebBudgetObject {
  constructor(
    ctx: { storage: DurableSQLStorage; id: { toString(): string } },
    env: { PREVIEW_BUDGET: PreviewBudgetNamespace },
  ) {
    const target = {
      accountId: 'a'.repeat(32),
      namespaceId: 'b'.repeat(32),
      objectId: env.PREVIEW_BUDGET.idFromName('budget').toString(),
    };
    super(ctx, {
      ACCOUNT_ID: target.accountId,
      BUDGET_NAMESPACE_ID: target.namespaceId,
      BUDGET_OBJECT_ID: target.objectId,
      OPERATOR_ENABLED: 'true',
      BUDGET: { idFromString: (id) => id, get: (id) => env.PREVIEW_BUDGET.get(id) },
    });
    this.initialize(
      (['deepseek', 'fish'] as const).map((provider) => ({
        ...target,
        version: 1,
        id: 'synthetic-' + provider,
        provider,
        micros: 3_000_000,
        priorSpentMicros: 0,
        priorHeldMicros: 0,
        createdAt: 0,
      })),
    );
  }
}
import { WebBusinessFixture, fixtureClock } from './cloudflare-business-worker.ts';
import { renewProviderPrices } from '../../../apps/server/generation/web-provider-configuration.ts';
import { WebStats } from '../../../apps/server/stats/web-stats.ts';
import type { DurableSQLStorage } from '../../../apps/server/cloudflare/store.ts';
import type { AlarmStorage } from '../../../apps/server/cloudflare/queue-alarm.ts';
import type { PrivateBucket } from '../../../apps/server/cloudflare/media-objects.ts';
import { WebCloudExecutor } from '../../../apps/server/cloudflare/web-executor.ts';
import { reviewState } from './review-state.ts';
import { WebProviderApplication } from '../../../apps/server/generation/web-provider-application.ts';
import { WebProviderHTTP } from '../../../apps/server/cloudflare/web-http.ts';
import { auditWebLifecycleWorld } from '../../../apps/server/admission/web-lifecycle-audit.ts';
import { playerLoginsRemain, purgeDiagnostics } from '../../../apps/server/identity/web-player-purge.ts';
import type { WebSystemOps } from '../../../apps/server/admin/web-system-admin.ts';
import { WebAlerts, durableAlertState } from '../../../apps/server/cloudflare/web-alerts.ts';
import { WebCloudRetention } from '../../../apps/server/cloudflare/web-retention.ts';
import { TurnstileGate, type TurnstileVerifier } from '../../../apps/server/identity/web-turnstile.ts';
import {
  publishedWebCharacters,
  characterProfileHash,
  type WebCharacterProfile,
} from '../../../apps/server/characters/web-character-catalog.ts';
import { WebProviderOffline } from '../../../apps/server/generation/web-provider-offline.ts';
import { syntheticTone } from '../../../apps/server/platform/web-local-fake.ts';
import { syntheticCharacterReview } from './character-review.ts';

/** Part 29: a fixture worker module switches the admin speech path on (as business.ts builds it) before its objects are made. */
export const fixtureSpeech = { on: false, direction: false };
/** Part 40: a fixture module switches on what business.ts builds for 多轮预演: the judge, and the Grok / Gemini prices, bounds and ceiling. */
export const fixtureRehearsal = {
  on: false,
  /** Part 64: the owner's Claude test key is set (a column appears). */ byok: false,
};
/** Real HTTP, SQL, R2 and Alarm with synthetic transports; these operator routes never ship. */
export class WebHTTPFixture extends WebBusinessFixture {
  private app: WebProviderApplication;
  private http: WebProviderHTTP;
  private readonly appConfig: ConstructorParameters<typeof WebProviderApplication>[2];
  private readonly adminMailer: ConstructorParameters<typeof WebProviderApplication>[3];
  private readonly waitUntil: (task: Promise<void>) => void;
  protected readonly durableStorage: Parameters<typeof durableAlertState>[0];
  private alerts: WebAlerts | undefined;
  private alertMails: { subject: string; text: string }[] = [];
  private alertSkew = 0;
  private readonly execution: WebCloudExecutor;
  private revokeOnRead: string | null = null;
  private readonly previewBudget: WebBudgetStatusRPC | undefined;
  private readonly generation: (WebGenerationBinding & { stats(): Promise<string[]> }) | undefined;
  constructor(
    ctx: { storage: DurableSQLStorage & AlarmStorage; waitUntil(task: Promise<void>): void },
    env: {
      MEDIA: PrivateBucket;
      PREVIEW_BUDGET?: PreviewBudgetNamespace;
      GENERATION?: WebGenerationBinding & { stats(): Promise<string[]> };
    },
  ) {
    let afterRead: () => void = () => {};
    super(
      ctx,
      {
        MEDIA: {
          put: (key, bytes, options) => env.MEDIA.put(key, bytes, options),
          get: async (key) => {
            const result = await env.MEDIA.get(key);
            afterRead();
            return result;
          },
        },
      },
      { now: () => Date.now() + fixtureClock.skewMs },
    );
    afterRead = () => {
      if (this.revokeOnRead) {
        this.revoke(this.revokeOnRead);
        this.revokeOnRead = null;
      }
    };
    this.store.all(
      'CREATE TABLE IF NOT EXISTS cf_fixture_admin_mail(id TEXT PRIMARY KEY,payload TEXT NOT NULL) STRICT',
    );
    this.waitUntil = (task) => ctx.waitUntil(task);
    this.durableStorage = ctx.storage as unknown as Parameters<typeof durableAlertState>[0];
    this.appConfig = {
      mode: 'provider-cloud',
      origin: 'https://fixture.invalid',
      cookieName: '__Host-fixture',
      instanceId: this.store.instanceId,
      recoveryEpoch: '00000000-0000-4000-8000-000000000002',
      ipKey: Buffer.alloc(32, 1).toString('base64url'),
      requestKey: Buffer.alloc(32, 2).toString('base64url'),
      sealKey: Buffer.alloc(32, 3).toString('base64url'),
      cursorKey: Buffer.alloc(32, 4).toString('base64url'),
    };
    this.adminMailer = {
      send: async (message) => {
        this.store.run('INSERT INTO cf_fixture_admin_mail VALUES (?,?)', message.id, JSON.stringify(message));
      },
      waitUntil: (task) => ctx.waitUntil(task),
    };
    this.store.all(
      'CREATE TABLE IF NOT EXISTS cf_fixture_player_mail(id TEXT PRIMARY KEY,payload TEXT NOT NULL) STRICT',
    );
    // The business start: the preview services exist when the preview budget and the generation Worker are bound.
    installWebRuntimeSteps(this.store, {
      now: this.clock.now(),
      byok: false,
      previews: !!(env.PREVIEW_BUDGET && env.GENERATION),
    });
    this.app = new WebProviderApplication(
      this.store,
      this.clock,
      this.appConfig,
      this.adminMailer,
      undefined,
      undefined,
      true,
    );
    let previews: WebCharacterPreviewRunner | undefined;
    if (env.PREVIEW_BUDGET && env.GENERATION) {
      this.previewBudget = env.PREVIEW_BUDGET.get(env.PREVIEW_BUDGET.idFromName('budget'));
      this.generation = env.GENERATION;
      this.store.all(
        'CREATE TABLE IF NOT EXISTS cf_preview_fault(singleton INTEGER PRIMARY KEY,lost_settle INTEGER NOT NULL) STRICT',
      );
      this.store.run('INSERT OR IGNORE INTO cf_preview_fault VALUES (1,0)');
      this.app.characterAdmin.enablePreviews(new WebCharacterPreviews(this.store, this.clock));
      previews = new WebCharacterPreviewRunner(this.store, this.clock, new WebCloudTextGenerator(env.GENERATION), {
        reserve: (...args) => this.previewBudget!.reserve(...args),
        settle: async (...args) => {
          await this.previewBudget!.settle(...args);
          if (this.store.get<{ lost_settle: number }>('SELECT lost_settle FROM cf_preview_fault')!.lost_settle) {
            this.store.run('UPDATE cf_preview_fault SET lost_settle=0');
            throw Error('offline lost RPC receipt');
          }
        },
      });
    }
    if (fixtureRehearsal.on && previews && env.GENERATION) {
      previews.useRehearsalJudge(webCloudJudge(env.GENERATION));
      Object.assign(this.store, { playerModelChoice: ['deepseek', 'gemini', 'xai'] });
      if (fixtureRehearsal.byok)
        Object.assign(this.store, {
          rehearsalTestModels: {
            anthropic: [
              { id: 'claude-fast-x', name: 'Claude Fast X' },
              { id: 'claude-pick-y', name: 'Claude Pick Y' },
            ],
          },
        });
      renewProviderPrices(this.store, this.clock.now());
    }
    if (fixtureSpeech.on && env.PREVIEW_BUDGET && env.GENERATION) {
      // The production wiring: business object -> WebAdminSpeech -> webCloudSpeech(env.GENERATION) -> generation worker -> Fish.
      const budget = env.PREVIEW_BUDGET.get(env.PREVIEW_BUDGET.idFromName('budget'));
      this.app.characterAdmin.enableSpeech(
        new WebAdminSpeech(this.store, this.clock, webCloudSpeech(env.GENERATION), budget, 's2.1-pro'),
      );
      // Part 30: 按反馈重录 the way business.ts builds it: WebClipDirection over the generation Worker and the shared budget.
      if (fixtureSpeech.direction)
        this.app.characterAdmin.enableDirection(
          new WebClipDirection(this.store, this.clock, webCloudDirection(env.GENERATION), budget),
        );
    }
    // Part 42: 广播 is started and delivered by this alarm, as business.ts wires it.
    this.execution = new WebCloudExecutor(
      ctx,
      this.store,
      this.clock,
      this.createRunner(),
      undefined,
      previews,
      this.app.broadcast,
      // Part 66b: as business.ts wires it, the alarm closes a batch of bubbles (Part 36), so a guest can chat in bubbles here.
      undefined,
      this.app.turns,
    );
    this.http = this.transport();
  }
  /** Part 17 test switches (set through /fixture/players). The Turnstile verifier is fake: no network, ever. */
  protected human: TurnstileGate | undefined;
  private humanCalls: { token: string; remoteIp: string | null }[] = [];
  private humanMode: 'normal' | 'down' = 'normal';
  private serverErrors = 0;
  private transport() {
    return new WebProviderHTTP(
      this.app,
      {
        wake: () => this.execution.wake(),
        cancel: (id, principal) => this.execution.executor.cancelManaged(id, principal),
      },
      { human: this.human, onServerError: () => void this.serverErrors++ },
    );
  }
  private fakeVerifier(): TurnstileVerifier {
    return {
      verify: async ({ token, remoteIp }) => {
        this.humanCalls.push({ token, remoteIp });
        if (this.humanMode === 'down') throw new Error('offline siteverify');
        // "good…" tokens pass; the action travels in the token text ("good-guest-1") like Turnstile's own answer.
        const match = /^good-([a-z]+)-/.exec(token);
        return match
          ? { success: true, hostname: 'fixture.invalid', action: match[1]! }
          : { success: false, hostname: 'fixture.invalid' };
      },
    };
  }
  /** Opens player signup with a mailer that records every message (codes included: a fixture, never shipped). */
  private enablePlayers(
    signupEnabled: boolean,
    dailyCap: number | undefined,
    pub: { graceMs?: number; accountDelete?: boolean; legalPages?: boolean; turnstile?: boolean } = {},
  ) {
    const retention = new WebCloudRetention(
      this.store,
      this.clock,
      pub.graceMs ?? 0,
      (report) => this.retentionReports.push(report),
      // Part 17g: tests here retry a failing purge on purpose, back to back; the backoff has its own test (web-retention-world-17g).
      { load: async () => ({ failures: {}, lastSuccessAt: null }), save: async () => {} },
      // Part 22c: the alarm of the production object also closes the D1 / D7 cohorts and prunes the markers.
      new WebStats(this.store, Buffer.from(this.appConfig.sealKey, 'base64url')),
    );
    this.retention = retention;
    this.human = pub.turnstile
      ? new TurnstileGate({
          siteKey: '1x00000000000000000000AA',
          secret: 'fixture-secret-not-real',
          origin: this.appConfig.origin,
          verifier: this.fakeVerifier(),
          clock: this.clock,
        })
      : undefined;
    this.app = new WebProviderApplication(
      this.store,
      this.clock,
      this.appConfig,
      this.adminMailer,
      {
        signupEnabled,
        dailyCap,
        graceMs: pub.graceMs ?? 0,
        accountDelete: pub.accountDelete === true,
        legalPages: pub.legalPages === true,
        turnstileSiteKey: this.human ? this.human.siteKey : null,
        purger: {
          begin: (principalId) => retention.beginDeletion(principalId),
          finish: (principalId) => retention.finishDeletion(principalId),
        },
        mailer: {
          send: async (message) => {
            if (this.failPlayerMail) throw new Error('fixture mail failure');
            this.store.run('INSERT INTO cf_fixture_player_mail VALUES (?,?)', message.id, JSON.stringify(message));
          },
          waitUntil: this.waitUntil,
        },
      },
      this.systemOps(),
    );
    this.http = this.transport();
  }
  private failPlayerMail = false;
  /** Part 22b: what the console's system pages may use. None here; the system fixture supplies the real budget Worker and the rest. */
  protected systemOps(): WebSystemOps | undefined {
    return undefined;
  }
  private revoke(principal: string) {
    this.store.run('UPDATE web_sessions SET revoked_at=? WHERE principal_id=?', this.clock.now(), principal);
  }
  /** Part 17f: what the production Durable Object's alarm does for retention - sweep first, then the queues. */
  protected retention: WebCloudRetention | undefined;
  private retentionReports: unknown[] = [];
  async alarm() {
    await this.retention?.sweep();
    return this.execution.alarm();
  }
  handle(request: Request, peer: string) {
    return this.http.fetch(request, peer);
  }
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === '/fixture/schema-124') return Response.json(legacySchema(this.store));
    if (path === '/fixture/preview/lost-settle') {
      this.store.run('UPDATE cf_preview_fault SET lost_settle=1');
      return Response.json({ configured: true });
    }
    if (path === '/fixture/preview/stats')
      return Response.json({
        budget: await this.previewBudget!.summary(),
        calls: await this.generation!.stats(),
        attempts: this.store.all(
          'SELECT preview_id,phase,state,outcome,shared_settled FROM web_character_preview_attempts',
        ),
        jobs: this.store.all('SELECT id,status,error_code FROM admin_previews'),
      });
    if (path === '/fixture/rehearsal/stats')
      return Response.json({
        units: this.store.all('SELECT kind,model_key,turn,status,error_code FROM web_rehearsal_units ORDER BY seq'),
        calls: await this.generation!.stats(),
        spending: this.store.all('SELECT provider,limit_micros,spent_micros,held_micros FROM web_provider_spending'),
      });
    if (path === '/fixture/rehearsal/limit') {
      const { provider, micros } = (await request.json()) as { provider: string; micros: number };
      this.store.run('UPDATE web_provider_spending SET limit_micros=? WHERE provider=?', micros, provider);
      return Response.json({ configured: true });
    }
    if (path === '/fixture/rehearsal/capacity') {
      // Part 40: every Gemini draft ticket taken (full right now) or given back.
      const { full } = (await request.json()) as { full: boolean };
      this.store.run(
        "UPDATE web_external_budgets SET reserved=? WHERE provider='gemini' AND stage='text' AND phase='draft'",
        full ? 1 : 0,
      );
      this.store.run(
        "UPDATE web_external_budgets SET capacity=1 WHERE provider='gemini' AND stage='text' AND phase='draft'",
      );
      return Response.json({ configured: true });
    }
    if (path === '/fixture/speech/mode') {
      // Part 29: how the fake Fish answers (the generation worker's synthetic modes); the worker itself is the real session.
      await (this.generation as unknown as { configure(mode: string): Promise<void> }).configure(
        new URL(request.url).searchParams.get('mode') ?? '',
      );
      return Response.json({ configured: true });
    }
    if (path === '/fixture/direction/sent') return Response.json(await this.generation!.stats());
    if (path === '/fixture/direction/complete') {
      // Part 30: a raw wire straight to the generation session's `complete` (the pinned-prompt gate), nothing else.
      using session = await this.generation!.open();
      return Response.json(await session.complete!((await request.json()) as never, async () => {}));
    }
    if (path === '/fixture/speech/stats')
      return Response.json({
        budget: await this.previewBudget!.summary(),
        fishCalls: await this.generation!.stats(),
        calls: this.store.all(
          'SELECT purpose,state,outcome,error_code,shared_settled,held_micros,charged_micros FROM web_speech_admin_calls ORDER BY created_at,ordinal',
        ),
        direction: this.store.all(
          'SELECT state,outcome,error_code,shared_settled,held_micros,charged_micros FROM web_clip_direction_calls ORDER BY created_at,rowid',
        ),
      });
    if (path === '/fixture/request') return Response.json({ url: request.url, headers: [...request.headers] });
    if (path === '/fixture/assets') return super.fetch(new Request('http://fixture.invalid/assets'));
    if (path === '/fixture/catalog/review') {
      const { characterId } = (await request.json()) as { characterId: string };
      return Response.json({ previewId: await syntheticCharacterReview(this.store, this.clock.now(), characterId) });
    }
    if (path === '/fixture/catalog/fourth') {
      // SQL fixture of a completed future publication, not a production publication bypass/API.
      const source = publishedWebCharacters(this.store)[0]!,
        id = 'fourth-synthetic';
      const profile: WebCharacterProfile = {
        template: { ...source.template, id, version: 1 },
        presentation: {
          displayName: '<img src=x onerror="alert(1)">',
          publicDescription: '离线动态目录',
          // Part 24k-2 (named exception): welcome → welcomes.
          welcomes: [{ id: 'welcome-v1', text: '合成第四人物欢迎词', weight: 100 }],
        },
      };
      this.store.transaction(() => {
        this.store.run('INSERT INTO character_templates VALUES (?,1,?)', id, JSON.stringify(profile.template));
        this.store.run(
          'INSERT INTO web_character_versions VALUES (?,1,?,?,NULL)',
          id,
          JSON.stringify(profile),
          characterProfileHash(profile),
        );
        this.store.run('INSERT INTO web_character_catalog VALUES (?,1,3)', id);
        this.store.run(
          `INSERT INTO web_provider_voice_bindings SELECT ?,voice_version,voice_revision,profile_id,
          reference_id,model,source,approved,evidence_json FROM web_provider_voice_bindings WHERE character_id=?`,
          id,
          source.characterId,
        );
      });
      const version = this.store.get<{ voice_version: string }>(
        'SELECT voice_version FROM web_provider_voice_bindings WHERE character_id=?',
        id,
      )!.voice_version;
      await new WebProviderOffline(this.store, this.clock).registerFixedAudio('welcome', {
        characterId: id,
        voiceVersion: version,
        body: profile.presentation.welcomes[0]!.text,
        wav: syntheticTone(),
      });
      return Response.json({ characterId: id });
    }
    if (path === '/fixture/players') {
      const body = (await request.json()) as {
        signupEnabled: boolean;
        dailyCap?: number;
        failMail?: boolean;
        graceMs?: number;
        accountDelete?: boolean;
        legalPages?: boolean;
        turnstile?: boolean;
        turnstileDown?: boolean;
      };
      this.failPlayerMail = body.failMail === true;
      this.humanMode = body.turnstileDown === true ? 'down' : 'normal';
      this.enablePlayers(body.signupEnabled, body.dailyCap, body);
      return Response.json({ configured: true });
    }
    if (path === '/fixture/login') {
      // Part 22x: an email login on a principal (a signed-up player) without going through the mail flow, so a test can redeem
      // a tier code over real HTTP.
      const { principalId } = (await request.json()) as { principalId: string };
      const now = this.clock.now();
      this.store.run(
        'INSERT OR IGNORE INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at) VALUES (?,?,?,?,?,?)',
        principalId,
        `${principalId}@example.com`,
        'x',
        now,
        now,
        now,
      );
      return Response.json({ login: true });
    }
    if (path === '/fixture/entitle') {
      // Part 22x: a signed-up player (email login) holding an unlimited entitlement - what a redeemed code gives a registered
      // player. Replaces redeeming a legacy invite in tests that only need a long-lived, kept, unlimited player.
      const { principalId, kind, expiresAt, batch } = (await request.json()) as {
        principalId: string;
        kind?: 'unlimited';
        expiresAt?: number | null;
        batch?: string;
      };
      const now = this.clock.now();
      this.store.transaction(() => {
        this.store.run(
          'INSERT OR IGNORE INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at) VALUES (?,?,?,?,?,?)',
          principalId,
          `${principalId}@example.com`,
          'x',
          now,
          now,
          now,
        );
        if (batch === undefined)
          this.store.run(
            "INSERT INTO web_entitlements(id,principal_id,source,kind,starts_at,expires_at,created_at) VALUES (?,?,'admin',?,?,?,?)",
            `fixture:${principalId}`,
            principalId,
            kind ?? 'unlimited',
            now - 1,
            expiresAt ?? null,
            now,
          );
        else {
          // A redeemed code of a named batch: what an administrator sees as the only provenance of the player.
          this.store.run(
            'INSERT OR IGNORE INTO admin_sessions VALUES (?,?,?,?,NULL)',
            'fixture-admin',
            'h',
            now,
            now + 86_400_000,
          );
          this.store.run(
            "INSERT OR IGNORE INTO web_invite_batches(id,name,tier,created_at) VALUES ('fixture:batch',?,'unlimited',1)",
            batch,
          );
          this.store.run(
            `INSERT INTO web_invite_codes(id,code_digest,issue_request_id,issue_digest,capacity,redeemed_count,status,batch,created_by,created_at,batch_id)
            VALUES (?,?,?,?,1,1,'active',?,'fixture-admin',1,'fixture:batch')`,
            `fixture-code:${principalId}`,
            `digest-${principalId}`,
            `issue-${principalId}`,
            'd',
            batch,
          );
          this.store.run(
            `INSERT INTO web_entitlements(id,principal_id,source,invite_id,batch_id,kind,starts_at,expires_at,created_at)
            VALUES (?,?,'invite',?,'fixture:batch','unlimited',?,?,?)`,
            `fixture:${principalId}`,
            principalId,
            `fixture-code:${principalId}`,
            now - 1,
            expiresAt ?? null,
            now,
          );
        }
      });
      return Response.json({ entitlementId: `fixture:${principalId}` });
    }
    if (path === '/fixture/revoke-entitlement') {
      const { principalId } = (await request.json()) as { principalId: string };
      this.store.run('UPDATE web_entitlements SET revoked_at=? WHERE principal_id=?', this.clock.now(), principalId);
      return Response.json({ revoked: true });
    }
    if (path === '/fixture/turnstile-calls')
      return Response.json({ calls: this.humanCalls, serverErrors: this.serverErrors });
    if (path === '/fixture/turnstile-mode') {
      this.humanMode = ((await request.json()) as { down: boolean }).down ? 'down' : 'normal';
      return Response.json({ configured: true });
    }
    if (path === '/fixture/retention-expire') {
      // Part 17: end this player's trial `agoMs` ago (expires_at in the past) without touching anything else.
      const { principalId, agoMs } = (await request.json()) as { principalId: string; agoMs: number };
      this.store.run(
        "UPDATE web_guest_retention SET state='active',started_at=?,expires_at=? WHERE principal_id=? AND state IN ('active','unstarted')",
        this.clock.now() - agoMs - 1,
        this.clock.now() - agoMs,
        principalId,
      );
      return Response.json({ configured: true });
    }
    if (path === '/fixture/age-principal') {
      // Part 17c: let `ms` pass for one player. The fixture clock is real, so the trial window and the sessions of that
      // player move into the past instead; counters, ledgers and ip rows are untouched. Answers the retention window.
      const { principalId, ms } = (await request.json()) as { principalId: string; ms: number };
      this.store.run(
        'UPDATE web_guest_retention SET started_at=started_at-?,expires_at=expires_at-? WHERE principal_id=? AND started_at IS NOT NULL',
        ms,
        ms,
        principalId,
      );
      this.store.run(
        'UPDATE web_sessions SET created_at=created_at-?,last_active_at=last_active_at-?,absolute_expires_at=absolute_expires_at-? WHERE principal_id=?',
        ms,
        ms,
        ms,
        principalId,
      );
      return Response.json(
        this.store.get('SELECT state,started_at,expires_at FROM web_guest_retention WHERE principal_id=?', principalId),
      );
    }
    if (path === '/fixture/session-lifetime') {
      const { principalId } = (await request.json()) as { principalId: string };
      return Response.json(
        this.store.get(
          'SELECT absolute_expires_at-created_at AS lifetime FROM web_sessions WHERE principal_id=? ORDER BY created_at DESC LIMIT 1',
          principalId,
        ),
      );
    }
    if (path.startsWith('/fixture/alerts/')) {
      // Owner alerts over the REAL Durable Object key-value storage and SQL; the mailer only records.
      const body = request.method === 'POST' ? ((await request.json()) as Record<string, number>) : {};
      const build = () =>
        new WebAlerts({
          store: this.store,
          // ALERT_FIXTURE_CLOCK: deterministic. A fixed base instant (02:00 UTC, well before digestHourUtc 23)
          // plus the test's skew, never the wall clock - otherwise a 6 h skew crosses the digest hour
          // whenever the suite happens to run between ~17:00 and 24:00 UTC.
          clock: { now: () => ALERT_FIXTURE_BASE_MS + this.alertSkew },
          config: {
            to: 'owner@example.com',
            errorsPerHour: body.errorsPerHour ?? 1,
            dailySpendMicros: 1_000_000_000,
            budgetPercent: 80,
            validationFailPercent: 20,
            validationMinSamples: 10,
            digestHourUtc: 23,
          },
          mail: { send: async (message) => void this.alertMails.push(message) },
          state: durableAlertState(this.durableStorage),
          budget: async () => [],
          emailDailyCap: null,
        });
      const action = path.slice('/fixture/alerts/'.length);
      if (action === 'start' || action === 'restart') this.alerts = build();
      else if (action === 'error') await this.alerts!.recordError();
      else if (action === 'skew') this.alertSkew += body.ms ?? 0;
      else if (action === 'check')
        return Response.json({ ...(await this.alerts!.check()), mails: this.alertMails.length });
      return Response.json({ ok: true, mails: this.alertMails });
    }
    if (path === '/fixture/finish-deletion') {
      // Debug aid: run the second half of the purge by hand and report the error code, if any.
      const { principalId } = (await request.json()) as { principalId: string };
      try {
        await new WebCloudRetention(this.store, this.clock).finishDeletion(principalId);
        return Response.json({ error: null });
      } catch (error) {
        const world = this.store.get<{ world_id: string }>(
          'SELECT world_id FROM web_principals WHERE id=?',
          principalId,
        )!.world_id;
        const left = this.store
          .all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '%sqlite%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
          )
          .filter(({ name }) => {
            if (!this.store.all<{ name: string }>(`PRAGMA table_info("${name}")`).some((c) => c.name === 'world_id'))
              return false;
            return !!this.store.get(`SELECT 1 FROM "${name}" WHERE world_id=? LIMIT 1`, world);
          })
          .map((row) => row.name);
        return Response.json({ error: (error as { code?: string }).code ?? String(error), left });
      }
    }
    if (path === '/fixture/purge-diagnostics') return Response.json(purgeDiagnostics(this.store, this.clock.now()));
    if (path === '/fixture/retention-reports') return Response.json(this.retentionReports);
    if (path === '/fixture/purge-block') {
      // Part 17f test fault: a leftover purge gate row makes every clearDatabase fail closed (WEB_RETENTION_SCOPE_UNSAFE).
      const { principalId, on } = (await request.json()) as { principalId: string; on: boolean };
      const world = this.store.get<{ world_id: string }>(
        'SELECT world_id FROM web_principals WHERE id=?',
        principalId,
      )!.world_id;
      if (on) this.store.run('INSERT INTO web_retention_purge_gate VALUES (?,?,1)', principalId, world);
      else this.store.run('DELETE FROM web_retention_purge_gate WHERE principal_id=?', principalId);
      return Response.json({ configured: true });
    }
    // Part 42: counts only (no player, no content). A read of the object that never goes through the HTTP transport, so it cannot
    // wake the executor: a broadcast that moves while a test only calls this was moved by the alarm alone.
    if (path === '/fixture/broadcast/state') {
      const n = (sql: string, ...args: string[]) => this.store.get<{ n: number }>(sql, ...args)!.n;
      return Response.json({
        broadcasts: this.store.all(
          'SELECT state,revision,recipients,total,delivered,cursor,send_at,started_at FROM web_broadcasts ORDER BY created_at',
        ),
        messages: n('SELECT count(*) n FROM web_broadcast_messages'),
        recipients: n('SELECT count(*) n FROM web_broadcast_recipients'),
        clips: n('SELECT count(*) n FROM web_broadcast_characters WHERE audio IS NOT NULL'),
        now: this.clock.now(),
      });
    }
    if (path === '/fixture/broadcast/world') {
      const { principalId } = (await request.json()) as { principalId: string };
      const world = this.store.get<{ world_id: string }>(
        'SELECT world_id FROM web_principals WHERE id=?',
        principalId,
      )!.world_id;
      const n = (sql: string, ...args: string[]) => this.store.get<{ n: number }>(sql, ...args)!.n;
      return Response.json({
        messages: n('SELECT count(*) n FROM messages WHERE world_id=?', world),
        links: n('SELECT count(*) n FROM web_broadcast_messages WHERE world_id=?', world),
        recipients: n('SELECT count(*) n FROM web_broadcast_recipients WHERE principal_id=?', principalId),
      });
    }
    if (path === '/fixture/run-alarm') {
      await this.alarm();
      return Response.json({ ran: true });
    }
    if (path === '/fixture/bonus-state') {
      const { principalId } = (await request.json()) as { principalId: string };
      const n = (sql: string, ...args: string[]) => this.store.get<{ n: number }>(sql, ...args)!.n;
      return Response.json({
        grant: n('SELECT count(*) n FROM web_signup_bonus WHERE principal_id=?', principalId),
        bonusOps: n("SELECT count(*) n FROM web_free_operations WHERE tier='bonus' AND principal_id=?", principalId),
        extraOps: n(
          "SELECT count(*) n FROM web_free_operations WHERE tier='trial_extra' AND principal_id=?",
          principalId,
        ),
        bonusOpsLive: n(
          `SELECT count(*) n FROM web_free_operations b JOIN web_operations o ON o.id=b.operation_id
          WHERE b.tier='bonus' AND b.principal_id=? AND o.quota_state IN ('reserved','used')`,
          principalId,
        ),
        entitledOps: n(
          "SELECT count(*) n FROM web_operations WHERE principal_id=? AND metering_type='entitled'",
          principalId,
        ),
        trialOps: n(
          "SELECT count(*) n FROM web_operations WHERE principal_id=? AND metering_type='trial'",
          principalId,
        ),
        principal: this.store.get('SELECT trial_used,trial_reserved FROM web_principals WHERE id=?', principalId),
        ipQuota: this.store.all('SELECT used_total,reserved_total FROM web_ip_lifetime_quota'),
        emails: this.store.all('SELECT email_hmac FROM web_bonus_emails'),
        ipDaily: this.store.all('SELECT day,signups FROM web_signup_ip_daily'),
      });
    }
    if (path === '/fixture/review-state') return Response.json(reviewState(this.store));
    if (path === '/fixture/review-age') {
      // Part 19: let `ms` pass for the anonymous archive (archived_at and expires_at move together, so the 180-day rule holds).
      const { ms } = (await request.json()) as { ms: number };
      this.store.run('UPDATE web_review_archive SET archived_at=archived_at-?,expires_at=expires_at-?', ms, ms);
      return Response.json({ aged: true });
    }
    if (path === '/fixture/review-sweep') {
      await new WebCloudRetention(this.store, this.clock).sweep();
      return Response.json({ swept: true });
    }
    if (path === '/fixture/audit-world') {
      // The same fail-closed lifecycle audit the cleaner ends with: it throws while anything private is left.
      const { principalId } = (await request.json()) as { principalId: string };
      const world = this.store.get<{ world_id: string }>(
        'SELECT world_id FROM web_principals WHERE id=?',
        principalId,
      )!.world_id;
      auditWebLifecycleWorld(this.store, world, 'cleared', 'provider');
      return Response.json({ clean: true, loginsRemain: playerLoginsRemain(this.store, [principalId]) });
    }
    if (path === '/fixture/player-state') {
      const { principalId } = (await request.json()) as { principalId: string };
      const world = this.store.get<{ world_id: string }>(
        'SELECT world_id FROM web_principals WHERE id=?',
        principalId,
      )!.world_id;
      const n = (sql: string, ...args: string[]) => this.store.get<{ n: number }>(sql, ...args)!.n;
      return Response.json({
        retention: this.store.get(
          'SELECT state,db_cleared_at FROM web_guest_retention WHERE principal_id=?',
          principalId,
        ),
        messages: n('SELECT count(*) n FROM messages WHERE world_id=?', world),
        logins: n('SELECT count(*) n FROM web_player_logins WHERE principal_id=?', principalId),
        challenges: n('SELECT count(*) n FROM web_email_challenges WHERE principal_id=?', principalId),
        cards: n('SELECT count(*) n FROM player_profile_versions WHERE world_id=?', world),
        liveSessions: n('SELECT count(*) n FROM web_sessions WHERE principal_id=? AND revoked_at IS NULL', principalId),
        grants: this.store.all(
          'SELECT revoked_at IS NOT NULL AS revoked FROM web_invite_grants WHERE principal_id=?',
          principalId,
        ),
        entitlements: n('SELECT count(*) n FROM web_entitlements WHERE principal_id=?', principalId),
        audit: this.store.all('SELECT actor_id,action,target_id FROM web_admin_audit ORDER BY seq'),
      });
    }
    if (path === '/fixture/age-challenges') {
      // Moves every email challenge into the past so the 60-second cooldown has passed (the fixture clock is real).
      const { ms } = (await request.json()) as { ms: number };
      this.store.run('UPDATE web_email_challenges SET created_at=created_at-?,expires_at=expires_at-?', ms, ms);
      return Response.json({ configured: true });
    }
    if (path === '/fixture/player-mail')
      return Response.json(
        this.store
          .all<{ payload: string }>('SELECT payload FROM cf_fixture_player_mail ORDER BY rowid')
          .map((row) => JSON.parse(row.payload)),
      );
    if (path === '/fixture/grant') return Response.json(this.app.inviteAdmin.issueLoginGrant());
    if (path === '/fixture/admin-mail')
      return Response.json(
        this.store
          .all<{ payload: string }>('SELECT payload FROM cf_fixture_admin_mail ORDER BY rowid')
          .map((row) => JSON.parse(row.payload)),
      );
    if (path === '/fixture/streams')
      return Response.json({ active: Object.getOwnPropertyDescriptor(this.http, 'streams')!.value.size });
    if (path === '/fixture/session-expire') {
      const { principalId } = (await request.json()) as { principalId: string };
      this.store.run(
        'UPDATE web_sessions SET absolute_expires_at=? WHERE principal_id=?',
        this.clock.now(),
        principalId,
      );
      return Response.json({ configured: true });
    }
    if (path === '/fixture/stats')
      return Response.json({
        calls: this.store.all('SELECT * FROM cf_fixture_calls ORDER BY provider'),
        operations: this.store.all('SELECT id,status,quota_state FROM web_operations ORDER BY admission_seq'),
        spending: this.store.all(
          'SELECT provider,spent_micros,held_micros FROM web_provider_spending ORDER BY provider',
        ),
        principals: this.store.get<{ n: number }>('SELECT count(*) n FROM web_principals')!.n,
      });
    if (path === '/fixture/revoke' || path === '/fixture/revoke-on-read' || path === '/fixture/expire') {
      const { principalId } = (await request.json()) as { principalId: string };
      if (path.endsWith('/revoke-on-read')) this.revokeOnRead = principalId;
      else if (path.endsWith('/revoke')) this.revoke(principalId);
      else
        this.store.run(
          'UPDATE web_guest_retention SET started_at=started_at-1,expires_at=? WHERE principal_id=?',
          this.clock.now(),
          principalId,
        );
      return Response.json({ configured: true });
    }
    // Miniflare forwards the local TCP Host even when dispatchFetch preserves the URL.
    const headers = new Headers(request.headers);
    headers.set('host', headers.get('x-fixture-host') ?? 'fixture.invalid');
    headers.delete('x-fixture-host');
    // The fetch client of the test runtime always sends sec-fetch-mode: cors; a test may stand in for a browser navigation.
    const mode = headers.get('x-fixture-fetch-mode');
    if (mode) headers.set('sec-fetch-mode', mode);
    headers.delete('x-fixture-fetch-mode');
    // Part 17b: a test may pick the peer address (per-IP limits); otherwise every request comes from 192.0.2.1.
    const peer = headers.get('x-fixture-peer') ?? '192.0.2.1';
    headers.delete('x-fixture-peer');
    return this.http.fetch(new Request(request, { headers }), peer);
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
    return env.STATE.get(env.STATE.idFromName('http')).fetch(request);
  },
};

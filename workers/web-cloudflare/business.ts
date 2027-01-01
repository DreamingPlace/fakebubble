import { parsePlayerTextModels } from '../../packages/contracts/player-models.ts';
import { probeModelAvailability } from '../../apps/server/admission/web-model-settings.ts';
import { WebCharacterDeletion } from '../../apps/server/characters/web-character-deletion.ts';
import { WebCharacterPreviews } from '../../apps/server/characters/web-character-preview.ts';
import { WebCharacterPreviewRunner } from '../../apps/server/characters/web-character-preview-runner.ts';
import { WebAdminSpeech } from '../../apps/server/characters/web-admin-speech.ts';
import { WebClipDirection } from '../../apps/server/characters/web-clip-direction.ts';
import { WebCocreationWordingGen } from '../../apps/server/cocreation/web-cocreation-wordings-gen.ts';
import { WebCardTidy } from '../../apps/server/cocreation/web-card-tidy.ts';
import { WebCocreationTidy } from '../../apps/server/cocreation/web-cocreation-tidy.ts';
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { DomainError, ensure } from '../../packages/domain/errors.ts';
import { operatorProof, requireOperatorProof } from '../../apps/server/cloudflare/operator-proof.ts';
import { safeError } from '../../apps/server/cloudflare/safe-error.ts';
import type { WebGenerationBinding } from '../../packages/contracts/web-generation-rpc.ts';
import type { WebKdfBinding } from '../../packages/contracts/web-kdf-rpc.ts';
import { kdfHash, kdfVerify, remotePasswords } from '../../apps/server/cloudflare/web-kdf.ts';
import { WebDurableStore } from '../../apps/server/cloudflare/web-store.ts';
import { PrivateMediaObjects, type PrivateBucket } from '../../apps/server/cloudflare/media-objects.ts';
import type { DurableSQLStorage } from '../../apps/server/cloudflare/store.ts';
import type { AlarmStorage } from '../../apps/server/cloudflare/queue-alarm.ts';
import {
  WebCloudBudgetClient,
  type WebBudgetStatusRPC,
  type WebBudgetTopUpRPC,
} from '../../apps/server/cloudflare/web-budget-client.ts';
import { WebBudgetGuard } from '../../apps/server/cloudflare/web-budget-guard.ts';
import {
  WebCloudTextGenerator,
  webCloudEmbeddings,
  webCloudDirection,
  webCloudCardTidy,
  webCloudTidy,
  webCloudWordings,
  webCloudJudge,
  webCloudSpeech,
} from '../../apps/server/cloudflare/web-generators.ts';
import { WebCloudSetup, type WebCloudMaterialPackage } from '../../apps/server/cloudflare/web-setup.ts';
import { WebProviderRunner } from '../../apps/server/generation/web-provider-runner.ts';
import {
  WebProviderApplication,
  type WebProviderApplicationConfig,
} from '../../apps/server/generation/web-provider-application.ts';
import { installWebRuntimeSteps } from '../../apps/server/generation/web-runtime-steps.ts';
import { siteVoiceModel } from '../../apps/server/generation/web-voice-model-setting.ts';
import { WebCloudExecutor } from '../../apps/server/cloudflare/web-executor.ts';
import { WebCloudRetention, durableRetentionMemory } from '../../apps/server/cloudflare/web-retention.ts';
import { WebStats } from '../../apps/server/stats/web-stats.ts';
import type { WebSystemOps } from '../../apps/server/admin/web-system-admin.ts';
import { WebProviderHTTP } from '../../apps/server/cloudflare/web-http.ts';
import { trustedWebRequest } from '../../apps/server/cloudflare/web-edge-request.ts';
import { expectedWebMigrations, webR2Migrations } from './migrations.ts';
import {
  inspectBudget,
  inspectErrorCode,
  inspectWebAuthority,
  type WebInspectBudget,
} from '../../apps/server/cloudflare/web-inspect.ts';
import { webPublicFromEnv, type WebPublicConfig } from '../../config/web-public.ts';
import { webConcurrencyFromEnv, webDailyReplyLimitFromEnv } from '../../config/web-concurrency.ts';
import { embeddingsEnabled, webEmbedConfigFromEnv, type WebEmbedConfig } from '../../config/web-embeddings.ts';
import type { WebBudgetPolicy } from '../../apps/server/budget/web-provider-budget-contract.ts';
import {
  cloudAdminMailer,
  cloudAlertMailer,
  type AdminEmailBinding,
} from '../../apps/server/cloudflare/web-admin-mail.ts';
import { WebAlerts, durableAlertState, recordAlarmStuck } from '../../apps/server/cloudflare/web-alerts.ts';
import { checkForeignKeys } from '../../apps/server/budget/web-cost66b-schema.ts';
import { recordWorkerEvent } from '../../apps/server/budget/web-reply-ends.ts';
import { WEB_BUILD_COMMIT } from '../../config/web-build.ts';
import { TurnstileGate, siteverifyVerifier } from '../../apps/server/identity/web-turnstile.ts';
import { cloudPlayerMailer } from '../../apps/server/cloudflare/web-player-mail.ts';
import { PLAYER_LIMITS } from '../../apps/server/identity/web-player-accounts.ts';

interface BusinessContext {
  id: { toString(): string };
  storage: DurableSQLStorage & AlarmStorage;
  waitUntil(task: Promise<void>): void;
}
export interface WebBusinessEnvironment {
  INSTANCE_ID: string;
  RECOVERY_EPOCH: string;
  BUSINESS_OBJECT_ID: string;
  ORIGIN: string;
  COOKIE_NAME: string;
  IP_KEY: string;
  SEAL_KEY: string;
  REQUEST_KEY: string;
  CURSOR_KEY: string;
  MATERIAL_PACKAGE_SHA256: string;
  BUDGET_GRANT_HASHES: string;
  BUDGET_POLICY?: string;
  PUBLIC_ENABLED?: string;
  EXTERNAL_CALLS?: string;
  OPERATOR_ENABLED?: string;
  /** Stage concurrency (decimal strings); validated at construction, absent means the deployment default. */
  MAX_TEXT_RUNNING?: string;
  MAX_AUDIO_RUNNING?: string;
  MAX_WAITING_OPERATIONS?: string;
  AUDIO_FALLBACK_WAIT_MS?: string;
  /** the limit of each provider call, enforced by the generation Worker (text 1000-35000, voice 1000-100000 ms). */
  TEXT_CALL_TIMEOUT_MS?: string;
  /** 'off' runs every stage inside the alarm invocation again (only for diagnosis; the default dispatches each stage on its own). */
  STAGE_DISPATCH?: string;
  SPEECH_CALL_TIMEOUT_MS?: string;
  /**
   * Optional: Cloudflare's version metadata binding (`"version_metadata": { "binding": "CF_VERSION" }`). The code version is
   * the commit the package was built from (WEB_BUILD_COMMIT); this binding's id is used only for an unstamped build. The full
   * foreign-key check and the budget grant check run once per version (the first start of a new deploy), and a guest held as
   * 无法清除 is retried once by a new version. With neither, the version is 'unversioned' and the FK check ran once.
   */
  CF_VERSION?: { id?: string; tag?: string };
  /** Player-initiated replies per invited player per rolling 24 hours (1–10000, default 100). */
  DAILY_REPLY_LIMIT?: string;
  /** Memory embeddings: off unless 'true' (the generation Worker's AI binding repeats the gate). */
  EMBEDDINGS_ENABLED?: string;
  MAX_EMBED_RUNNING?: string;
  EMBED_QUERY_TIMEOUT_MS?: string;
  ADMIN_EMAIL_ENABLED?: string;
  ADMIN_EMAIL_FROM?: string;
  ADMIN_EMAIL?: AdminEmailBinding;
  /** Player email logins (schema 118). Off unless 'true'; then PLAYER_EMAIL (send_email binding) and PLAYER_EMAIL_FROM are required. */
  PLAYER_SIGNUP_ENABLED?: string;
  PLAYER_EMAIL_FROM?: string;
  PLAYER_EMAIL?: AdminEmailBinding;
  /** Emails per UTC day, all players together (1–100000, default 200). */
  PLAYER_EMAIL_DAILY_CAP?: string;
  /** BYOK_ENABLED ('true' turns the feature on) is the only BYOK switch. */
  BYOK_ENABLED?: string;
  /** switches (each off unless the string 'true'); see docs/DEPLOYMENT.md. */
  GUEST_GRACE_ENABLED?: string;
  ACCOUNT_DELETE_ENABLED?: string;
  LEGAL_PAGES_ENABLED?: string;
  /** 5-reply guest trial, 10-reply signup bonus, 3 signups per IP per UTC day. Off unless 'true'. */
  SIGNUP_BONUS_ENABLED?: string;
  CHAT_REVIEW_ENABLED?: string;
  /** freeze each character's compiled cast view into new input snapshots and carry it in the request. Off unless 'true'. */
  CAST_CONTEXT_ENABLED?: string;
  GUEST_ONE_CHARACTER_ENABLED?: string;
  /** 'off' (or absent), 'testers' or 'all'; anything else refuses to start. */
  GROUP_CHAT?: string;
  /** players choose the model that writes their replies (and pay in points). Off unless 'true'; PLAYER_TEXT_MODELS lists the models offered. */
  PLAYER_MODEL_CHOICE_ENABLED?: string;
  PLAYER_TEXT_MODELS?: string;
  /** Owner alerts: off unless 'true'; then ALERT_EMAIL_TO, ADMIN_EMAIL and ADMIN_EMAIL_FROM are required. Thresholds are optional decimal strings. */
  ALERTS_ENABLED?: string;
  ALERT_EMAIL_TO?: string;
  ALERT_ERRORS_PER_HOUR?: string;
  ALERT_DAILY_SPEND_MICROS?: string;
  ALERT_BUDGET_PERCENT?: string;
  ALERT_VALIDATION_FAIL_PERCENT?: string;
  ALERT_VALIDATION_MIN_SAMPLES?: string;
  ALERT_DIGEST_HOUR_UTC?: string;
  /** Cloudflare Turnstile: off unless 'true'; then TURNSTILE_SITE_KEY and the secret TURNSTILE_SECRET are required. */
  TURNSTILE_ENABLED?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  MEDIA: PrivateBucket;
  BUDGET: WebBudgetStatusRPC & WebBudgetTopUpRPC;
  /** The object's own namespace (already bound for the operator): each stage is started through it, in its own request context. */
  BUSINESS?: { get(id: unknown): any };
  GENERATION: WebGenerationBinding;
  /** this script's own `WebKdfService`, bound to itself. Absent = every password operation answers WEB_KDF_UNAVAILABLE. */
  KDF?: WebKdfBinding;
}

/** Private authority: only the edge's native DO Fetch may enter HTTP. No provider keys are bound here. */
export class WebBusinessObject extends DurableObject<WebBusinessEnvironment> {
  private readonly env: WebBusinessEnvironment;
  private readonly context: BusinessContext;
  private readonly store: WebDurableStore;
  private readonly clock = { now: () => Date.now() };
  private readonly config: WebProviderApplicationConfig;
  private readonly setup: WebCloudSetup;
  private readonly retention: WebCloudRetention;
  /** the deployed version (CF_VERSION) and the configuration digest: what the once-per-deploy checks are keyed on. */
  private readonly codeVersion: string;
  private readonly configHash: string;
  private readonly grantHashes: Record<'deepseek' | 'fish', string>;
  private readonly budgetPolicy: WebBudgetPolicy;
  /** Validated at construction (invalid refuses to start); null while embeddings are disabled. */
  private readonly embedConfig: WebEmbedConfig | null;
  /** validated at construction; every switch defaults off. */
  private readonly publicConfig: WebPublicConfig;
  /** Owner alerts, null while ALERTS_ENABLED is off. */
  private alerts: WebAlerts | null = null;
  /** every budget RPC of this object goes through it (backoff per call, a breaker, a shared summary cache). */
  private readonly budgetGuard: WebBudgetGuard;
  private human: TurnstileGate | null = null;
  private app?: WebProviderApplication | undefined;
  private stepsInstalled = false;
  private services: Promise<{ execution: WebCloudExecutor; http: WebProviderHTTP }> | undefined;
  constructor(ctx: BusinessContext, env: WebBusinessEnvironment) {
    super(ctx, env);
    this.env = env;
    this.context = ctx;
    const policy = env.BUDGET_POLICY ?? 'test-cumulative';
    ensure(policy === 'test-cumulative' || policy === 'production-unlimited', 'WEB_CLOUD_BUDGET_POLICY_INVALID');
    this.budgetPolicy = policy;
    this.publicConfig = webPublicFromEnv(env as unknown as Record<string, unknown>);
    this.embedConfig = embeddingsEnabled(env as unknown as Record<string, unknown>)
      ? webEmbedConfigFromEnv(env as unknown as Record<string, unknown>)
      : null;
    ensure(
      /^[a-f0-9]{64}$/.test(env.BUSINESS_OBJECT_ID) && ctx.id.toString() === env.BUSINESS_OBJECT_ID,
      'WEB_CLOUD_OBJECT_MISMATCH',
    );
    const origin = new URL(env.ORIGIN);
    ensure(
      origin.protocol === 'https:' &&
        origin.origin === env.ORIGIN &&
        !origin.username &&
        !origin.password &&
        /^__Host-[A-Za-z0-9_-]{1,48}$/.test(env.COOKIE_NAME),
      'WEB_CLOUD_CONFIG_INVALID',
    );
    const keys = [env.IP_KEY, env.SEAL_KEY, env.REQUEST_KEY, env.CURSOR_KEY];
    ensure(
      keys.every(
        (key) =>
          typeof key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(key) && Buffer.from(key, 'base64url').length === 32,
      ),
      'WEB_IDENTITY_KEYS_REQUIRED',
    );
    this.budgetGuard = new WebBudgetGuard(env.BUDGET, this.clock, (event) => {
      console.error(JSON.stringify(event));
      recordWorkerEvent(this.store, this.clock.now(), event);
    });
    this.grantHashes = JSON.parse(env.BUDGET_GRANT_HASHES) as typeof this.grantHashes;
    ensure(
      this.grantHashes &&
        Object.keys(this.grantHashes).sort().join(',') === 'deepseek,fish' &&
        Object.values(this.grantHashes).every((hash) => /^[a-f0-9]{64}$/.test(hash)),
      'WEB_CLOUD_BUDGET_GRANTS_REQUIRED',
    );
    this.config = {
      mode: 'provider-cloud',
      origin: env.ORIGIN,
      cookieName: env.COOKIE_NAME,
      instanceId: env.INSTANCE_ID,
      recoveryEpoch: env.RECOVERY_EPOCH,
      ipKey: env.IP_KEY,
      sealKey: env.SEAL_KEY,
      requestKey: env.REQUEST_KEY,
      cursorKey: env.CURSOR_KEY,
    };
    this.store = new WebDurableStore(ctx.storage, webR2Migrations, {
      instanceId: env.INSTANCE_ID,
      recoveryEpoch: env.RECOVERY_EPOCH,
      keys: { ipKey: Buffer.from(env.IP_KEY, 'base64url'), requestKey: Buffer.from(env.REQUEST_KEY, 'base64url') },
      providerAudio: new PrivateMediaObjects(env.MEDIA),
      concurrency: webConcurrencyFromEnv(env as unknown as Record<string, unknown>),
      dailyReplyLimit: webDailyReplyLimitFromEnv(env as unknown as Record<string, unknown>),
      publicFreeTier: this.publicConfig.signupBonus,
      chatReview: this.publicConfig.chatReview,
      castContext: env.CAST_CONTEXT_ENABLED === 'true',
      guestOneCharacter: env.GUEST_ONE_CHARACTER_ENABLED === 'true',
      // Group chat needs player model choice: without it a member's reply can be a trial reply, and the data audit takes a
      // trial reply from the one character the trial is locked to.
      ...(this.publicConfig.groupChat && env.PLAYER_MODEL_CHOICE_ENABLED === 'true'
        ? { groupChat: this.publicConfig.groupChat }
        : {}),
      ...(env.PLAYER_MODEL_CHOICE_ENABLED === 'true'
        ? { playerModelChoice: parsePlayerTextModels(env.PLAYER_TEXT_MODELS) }
        : {}),
    });
    const configHash = createHash('sha256')
      .update(
        JSON.stringify([
          this.config,
          env.BUSINESS_OBJECT_ID,
          this.grantHashes.deepseek,
          this.grantHashes.fish,
          this.budgetPolicy,
        ]),
      )
      .digest('hex');
    this.setup = new WebCloudSetup(this.store, this.clock, configHash, env.MATERIAL_PACKAGE_SHA256, this.budgetPolicy);
    this.configHash = configHash;
    // The commit the package was built from (stamped by web-cloudflare-package.ts), else the deployed version's id, else none.
    const version = WEB_BUILD_COMMIT !== 'unbuilt' ? WEB_BUILD_COMMIT : env.CF_VERSION?.id;
    this.codeVersion =
      typeof version === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(version) ? version : 'unversioned';
    this.retention = new WebCloudRetention(
      this.store,
      this.clock,
      this.publicConfig.graceMs,
      (report) => {
        // a failed purge step is visible in the tail (a fixed code, nothing else) and counts for the owner alerts.
        // and says where it broke (phase, statement group, error class, message shape, file:line) - still no value.
        console.error(JSON.stringify(report));
        if (this.alerts) this.context.waitUntil(this.alerts.recordError().catch(() => {}));
        // The alarm resumes it; make sure one is armed soon even when the deployment is otherwise idle.
        this.context.waitUntil(
          (async () => {
            const at = this.clock.now() + 1000,
              prior = await this.context.storage.getAlarm();
            if (prior === null || prior > at) await this.context.storage.setAlarm(at);
          })().catch(() => {}),
        );
      },
      durableRetentionMemory(this.context.storage as unknown as Parameters<typeof durableRetentionMemory>[0]),
      // the same alarm closes the D1 / D7 cohorts and prunes the active markers once per UTC day.
      new WebStats(this.store, Buffer.from(env.SEAL_KEY, 'base64url')),
    );
    this.retention.useCodeVersion(this.codeVersion);
    const alertConfig = this.publicConfig.alerts;
    if (alertConfig) {
      ensure(env.ADMIN_EMAIL && env.ADMIN_EMAIL_FROM, 'WEB_ALERT_MAIL_CONFIG_INVALID');
      const cap = env.PLAYER_EMAIL_DAILY_CAP;
      this.alerts = new WebAlerts({
        store: this.store,
        clock: this.clock,
        config: alertConfig,
        mail: cloudAlertMailer(env.ADMIN_EMAIL, env.ADMIN_EMAIL_FROM, alertConfig.to),
        state: durableAlertState(ctx.storage as unknown as Parameters<typeof durableAlertState>[0]),
        budget: async () =>
          (await this.budgetGuard.cachedSummary()).map((row) => ({
            provider: row.provider,
            allowanceMicros: row.allowanceMicros,
            spentMicros: row.spentMicros,
            heldMicros: row.heldMicros,
          })),
        emailDailyCap:
          env.PLAYER_SIGNUP_ENABLED === 'true'
            ? cap === undefined
              ? PLAYER_LIMITS.defaultDailyCap
              : Number(cap)
            : null,
        report: (event) => console.error(JSON.stringify({ event })),
        retentionHeld: async () => (await this.retention.health()).held,
      });
    }
    if (this.publicConfig.turnstile)
      this.human = new TurnstileGate({
        siteKey: this.publicConfig.turnstile.siteKey,
        secret: this.publicConfig.turnstile.secret,
        origin: env.ORIGIN,
        verifier: siteverifyVerifier(),
        clock: this.clock,
      });
  }
  /** The switch is NOT checked here: this object's env is fixed at instance start. See WebOperatorService. */
  private operator(proof: string) {
    requireOperatorProof(this.env.SEAL_KEY, proof);
  }
  initialize(proof: string, value: WebCloudMaterialPackage) {
    this.operator(proof);
    return this.setup.initialize(value);
  }
  importFixed(proof: string, kind: 'welcome' | 'footer', characterId: string, bytes: Uint8Array) {
    this.operator(proof);
    return this.setup.importFixed(kind, characterId, bytes);
  }
  /** Players' own API keys: on when sign-up is and BYOK_ENABLED is. */
  private byokEnabled() {
    return this.env.PLAYER_SIGNUP_ENABLED === 'true' && this.env.BYOK_ENABLED === 'true';
  }
  /**
   * Every runtime step of this object's start, once (the registry in generation/web-runtime-steps.ts). The alarm can be the first
   * thing that runs after a deploy, before the application exists, so both ask for them here; a start that failed asks again.
   */
  private runtimeSteps() {
    this.setup.ready();
    if (this.stepsInstalled) return;
    installWebRuntimeSteps(this.store, {
      now: this.clock.now(),
      byok: this.byokEnabled(),
      previews: this.env.EXTERNAL_CALLS === 'true',
    });
    this.stepsInstalled = true;
  }
  private application() {
    this.runtimeSteps();
    if (!this.app) {
      const enabled = this.env.ADMIN_EMAIL_ENABLED === 'true';
      ensure(!enabled || (this.env.ADMIN_EMAIL && this.env.ADMIN_EMAIL_FROM), 'WEB_ADMIN_MAIL_CONFIG_INVALID');
      const players = this.env.PLAYER_SIGNUP_ENABLED === 'true';
      ensure(!players || (this.env.PLAYER_EMAIL && this.env.PLAYER_EMAIL_FROM), 'WEB_PLAYER_MAIL_CONFIG_INVALID');
      const cap = this.env.PLAYER_EMAIL_DAILY_CAP;
      ensure(cap === undefined || /^[1-9][0-9]{0,5}$/.test(cap), 'WEB_PLAYER_MAIL_CONFIG_INVALID');
      this.app = new WebProviderApplication(
        this.store,
        this.clock,
        this.config,
        enabled
          ? cloudAdminMailer(this.env.ADMIN_EMAIL!, this.env.ADMIN_EMAIL_FROM!, (task) => this.context.waitUntil(task))
          : undefined,
        {
          signupEnabled: players,
          mailer: players
            ? cloudPlayerMailer(this.env.PLAYER_EMAIL!, this.env.PLAYER_EMAIL_FROM!, (task) =>
                this.context.waitUntil(task),
              )
            : undefined,
          dailyCap: cap === undefined ? PLAYER_LIMITS.defaultDailyCap : Number(cap),
          graceMs: this.publicConfig.graceMs,
          passwords: remotePasswords(this.env.KDF),
          purger: {
            begin: (principalId) => this.retention.beginDeletion(principalId),
            finish: (principalId) => this.retention.finishDeletion(principalId),
          },
          accountDelete: this.publicConfig.accountDelete,
          legalPages: this.publicConfig.legalPages,
          turnstileSiteKey: this.publicConfig.turnstile?.siteKey ?? null,
          byok: {
            enabled: this.byokEnabled(),
            // The key is sent to the generation Worker for this one call and is not kept there.
            list: async (job) =>
              this.env.GENERATION.listByok
                ? this.env.GENERATION.listByok(job)
                : { ok: false, code: 'BYOK_UNAVAILABLE' },
          },
        },
        this.systemOps(),
        true,
      );
      // the FULL foreign-key check, once per deploy (recorded; see web-cost66b-schema.ts). A deploy whose check found a
      // violation refuses every start of that version, as every start did before; the store asserts PRAGMA foreign_keys=1 on each.
      const integrity = checkForeignKeys(this.store, this.codeVersion, this.clock.now(), 'deploy');
      if (integrity.violations > 0) {
        this.app = undefined;
        throw new DomainError('WEB_CLOUD_FOREIGN_KEYS_INVALID');
      }
    }
    return this.app;
  }
  /**
   * the budget grant check (one summary RPC) once per deploy and configuration, recorded in this object's key-value
   * storage. Before, every start of the object made it. A configuration change is a new version and a new digest: checked again.
   */
  private async grantCheck() {
    const key = 'budget:grant-checked';
    const mark = `${this.codeVersion}:${this.configHash}`;
    const kv = this.context.storage as unknown as {
      get(key: string): Promise<unknown>;
      put(key: string, value: unknown): Promise<void>;
    };
    if (this.codeVersion !== 'unversioned' && (await kv.get(key)) === mark) return;
    await this.budget();
    if (this.codeVersion !== 'unversioned') await kv.put(key, mark);
  }
  /**
   * what the console's system pages may use. Reads from this object's own environment and bindings; the two actions
   * are the SAME ones the operator runs (renew-prices) and the budget Worker's owner top-up. Booleans and names only: never a
   * key, an address or a secret.
   */
  private systemOps(): WebSystemOps {
    const env = this.env;
    return {
      flags: () => ({
        signupBonus: this.store.publicFreeTier === true,
        playerModelChoice: env.PLAYER_MODEL_CHOICE_ENABLED === 'true',
        playerTextModels:
          env.PLAYER_MODEL_CHOICE_ENABLED === 'true' ? [...parsePlayerTextModels(env.PLAYER_TEXT_MODELS)] : null,
        voiceModel: siteVoiceModel(this.store),
        chatReview: this.publicConfig.chatReview,
        turnstile: this.human !== null,
        alerts: this.alerts !== null,
        alertMailBindingPresent: env.ADMIN_EMAIL !== undefined && env.ADMIN_EMAIL !== null,
        alertRecipientSet: typeof env.ALERT_EMAIL_TO === 'string' && env.ALERT_EMAIL_TO.includes('@'),
      }),
      alertDailySpendMicros: () => this.publicConfig.alerts?.dailySpendMicros ?? null,
      migrations: () => ({ active: 'r2', ...expectedWebMigrations() }),
      budget: () => this.budgetGuard.cachedSummary(),
      retention: () => this.retention.health(),
      renewPrices: () => this.setup.renewPrices(),
      topUp: (requestId, provider, micros) => this.budgetGuard.topUp(requestId, provider, micros),
      // the owner's 已按账单核对 settles the shared reservation at the amount he confirmed (the local row was just settled).
      // A call made in the console settles its own reservation, through the same guard as its runner.
      shared: {
        read: (id, fingerprint) => this.budgetGuard.read(id, fingerprint),
        settleAttempt: (key) => new WebCloudBudgetClient(this.budgetGuard).settleAttempt(this.store, key),
        settle: (id, fingerprint, micros, receipt) => this.budgetGuard.settle(id, fingerprint, micros, receipt),
      },
      // 系统状态's two owner actions: the full foreign-key check now, and 重试清除 of the guests held as 无法清除.
      checkForeignKeys: () => checkForeignKeys(this.store, this.codeVersion, this.clock.now(), 'operator'),
      retryHeldPurges: async () => {
        const released = await this.retention.retryHeld();
        if (released > 0) {
          const at = this.clock.now() + 1000,
            prior = await this.context.storage.getAlarm();
          if (prior === null || prior > at) await this.context.storage.setAlarm(at);
        }
        return released;
      },
    };
  }
  adminGrant(proof: string) {
    this.operator(proof);
    return this.application().inviteAdmin.issueLoginGrant();
  }
  adminRecoveryGrant(proof: string, memberId: string) {
    this.operator(proof);
    return this.application().inviteAdmin.issueRecoveryGrant(memberId);
  }
  renewPrices(proof: string) {
    this.operator(proof);
    return this.setup.renewPrices();
  }
  async status(proof: string) {
    this.operator(proof);
    return {
      instanceId: this.store.instanceId,
      setup: this.setup.status(),
      budget: await this.budget(true),
      // counts and a time only.
      retentionHealth: await this.retention.health(),
    };
  }
  /** Read-only: SELECTs and one budget summary read. The constructor has already applied and verified migrations. */
  async inspect(proof: string) {
    this.operator(proof);
    let budget: WebInspectBudget;
    try {
      budget = inspectBudget(await this.budgetGuard.cachedSummary());
    } catch (error) {
      budget = { available: false, error: inspectErrorCode(error) };
    }
    return inspectWebAuthority(
      {
        all: (sql, ...params) => this.store.all(sql, ...params),
        has: (name, type) => this.store.has(name, type),
      },
      { active: 'r2', ...expectedWebMigrations() },
      {
        PUBLIC_ENABLED: this.env.PUBLIC_ENABLED,
        EXTERNAL_CALLS: this.env.EXTERNAL_CALLS,
        OPERATOR_ENABLED: this.env.OPERATOR_ENABLED,
        EMBEDDINGS_ENABLED: this.env.EMBEDDINGS_ENABLED,
      },
      budget,
      {
        PLAYER_SIGNUP_ENABLED: this.env.PLAYER_SIGNUP_ENABLED,
        PLAYER_EMAIL_DAILY_CAP: this.env.PLAYER_EMAIL_DAILY_CAP,
        emailBindingPresent: this.env.PLAYER_EMAIL !== undefined && this.env.PLAYER_EMAIL !== null,
      },
      this.clock.now(),
      await this.retention.health(),
      { freeTier: this.store.publicFreeTier === true },
    );
  }
  /** The grant check of start and of the operator's status (fresh=true: the operator asked now, so it reads now). */
  private async budget(fresh = false) {
    const summary = fresh ? await this.budgetGuard.summary() : await this.budgetGuard.cachedSummary();
    ensure(
      summary.length === 2 &&
        summary.every((row) => row.grantHash === this.grantHashes[row.provider] && row.policy === this.budgetPolicy) &&
        new Set(summary.map((row) => row.provider)).size === 2,
      'WEB_CLOUD_BUDGET_GRANT_MISMATCH',
    );
    return summary;
  }
  private async start() {
    ensure(this.env.EXTERNAL_CALLS === 'true', 'WEB_PROVIDER_LIVE_OPT_IN_REQUIRED');
    const app = this.application();
    if (!this.services) {
      const pending = (async () => {
        await this.grantCheck();
        const runner = new WebProviderRunner(
          this.store,
          this.clock,
          new WebCloudTextGenerator(this.env.GENERATION),
          webCloudSpeech(this.env.GENERATION),
          new WebCloudBudgetClient(this.budgetGuard),
          this.embedConfig
            ? { provider: webCloudEmbeddings(this.env.GENERATION), config: this.embedConfig }
            : undefined,
          app.byok ? { byok: app.byok } : {},
        );
        await runner.whenReady();
        app.characterAdmin.enablePreviews(new WebCharacterPreviews(this.store, this.clock));
        const previews = new WebCharacterPreviewRunner(
          this.store,
          this.clock,
          new WebCloudTextGenerator(this.env.GENERATION),
          this.budgetGuard,
        );
        // admin speech (生成 a 成品, 预演 试听) through the same Fish transport and budget as a live reply.
        const speech = new WebAdminSpeech(
          this.store,
          this.clock,
          webCloudSpeech(this.env.GENERATION),
          this.budgetGuard,
        );
        previews.useSpeech(speech);
        // the 多轮预演 judge goes through the generation Worker as well; its budget is reserved by the runner first.
        previews.useRehearsalJudge(webCloudJudge(this.env.GENERATION));
        app.characterAdmin.enableSpeech(speech);
        // 广播's voice goes through this same admin speech path (its budget reserved first, UNKNOWN never resent).
        // 按反馈重录. The text call goes through the generation Worker (the only provider caller); the budget is
        // env.BUDGET, reserved before the call; the 预演 runner drives its recovery next to the speech bills.
        const direction = new WebClipDirection(
          this.store,
          this.clock,
          webCloudDirection(this.env.GENERATION),
          this.guarded(this.env.BUDGET),
        );
        previews.useDirection(direction);
        app.characterAdmin.enableDirection(direction);
        // 整理 in the co-creation inbox: the same Worker route and shared budget, its own pinned prompt.
        const tidy = new WebCocreationTidy(this.store, this.clock, webCloudTidy(this.env.GENERATION), this.budgetGuard);
        previews.useTidy(tidy);
        app.cocreation.enableTidy(tidy);
        // AI 整理入卡: the same Worker route and shared budget, its own pinned prompt.
        const cardTidy = new WebCardTidy(
          this.store,
          this.clock,
          webCloudCardTidy(this.env.GENERATION),
          this.budgetGuard,
        );
        previews.useCardTidy(cardTidy);
        app.cocreation.enableCardTidy(cardTidy);
        // 生成 of the wording pool: the same Worker route and shared budget, its own pinned prompt.
        const wordingGen = new WebCocreationWordingGen(
          this.store,
          this.clock,
          webCloudWordings(this.env.GENERATION),
          this.budgetGuard,
        );
        previews.useWordingGen(wordingGen);
        app.cocreation.enableWordingGen(wordingGen);
        const execution = new WebCloudExecutor(
          this.context,
          this.store,
          this.clock,
          runner,
          () => this.maintenanceDue(),
          previews,
          app.broadcast,
          this.env.BUSINESS && this.env.STAGE_DISPATCH !== 'off'
            ? (launchId) => this.env.BUSINESS!.get(this.context.id).startStage(launchId)
            : undefined,
          app.turns,
          (event) => {
            console.error(JSON.stringify(event));
            recordWorkerEvent(this.store, this.clock.now(), event);
            // the guard is a safety net; when it engages, the owner hears of it (once per source per day).
            if (event.event === 'web_alarm_no_progress' && typeof event.source === 'string')
              this.context.waitUntil(
                recordAlarmStuck(
                  durableAlertState(this.context.storage as unknown as Parameters<typeof durableAlertState>[0]),
                  event.source,
                  this.clock.now(),
                ).catch(() => {}),
              );
          },
        );
        const http = new WebProviderHTTP(
          app,
          {
            wake: () => execution.wake(),
            cancel: (id, principal) => execution.executor.cancelManaged(id, principal),
          },
          {
            human: this.human ?? undefined,
            onServerError: this.alerts
              ? () => this.context.waitUntil(this.alerts!.recordError().catch(() => {}))
              : undefined,
          },
        );
        return { execution, http };
      })();
      this.services = pending;
      void pending.catch((error: unknown) => {
        console.error(JSON.stringify({ event: 'web_business_start_failed', ...safeError(error) }));
        if (this.services === pending) this.services = undefined;
      });
    }
    return this.services;
  }
  /** the shared budget binding, through the one guard every budget call of this object uses (backoff + breaker). */
  private guarded(binding: unknown) {
    ensure(binding === this.env.BUDGET, 'WEB_BUDGET_BINDING_MISMATCH');
    return this.budgetGuard;
  }
  /** Retention and (when enabled) the hourly alert check decide when the alarm must wake without traffic. */
  private maintenanceDue(): { at: number; source: string } | null {
    const retention = this.retention.nextDue();
    const alerts = this.alerts?.nextDue() ?? null;
    if (retention === null) return alerts === null ? null : { at: alerts, source: 'alerts' };
    return alerts !== null && alerts < retention
      ? { at: alerts, source: 'alerts' }
      : { at: retention, source: 'retention' };
  }
  private modelKeysAt = 0;
  /**
   * the model ceiling includes "has its API key". The keys live only in the generation Worker, which answers booleans.
   * Refreshed at most once a minute (5 s after a failure, which fails closed: no key known = xAI/Gemini not offered).
   */
  private async refreshModelKeys() {
    if (this.env.PLAYER_MODEL_CHOICE_ENABLED !== 'true' && this.env.BYOK_ENABLED !== 'true') return;
    const now = this.clock.now();
    if (this.store.playerModelKeys && now - this.modelKeysAt < 60_000) return;
    const probed = await probeModelAvailability(this.env.GENERATION);
    this.store.playerModelKeys = probed.keys;
    this.store.rehearsalTestModels = probed.rehearsalTest;
    this.modelKeysAt = probed.ok ? now : now - 55_000;
  }
  /**
   * runs ONE parked stage in this invocation (see WebProviderExecutor.launch). The call returns at once, so the caller's
   * connection is free again; the stage continues here, and this invocation (not the alarm's) owns its outbound connections.
   * Only a launch id the executor itself parked can start anything; any other value does nothing.
   */
  async startStage(launchId: string): Promise<boolean> {
    if (typeof launchId !== 'string' || launchId.length > 200 || !this.services) return false;
    const services = await this.services;
    const running = services.execution.executor.startLaunched(launchId);
    if (!running) return false;
    this.context.waitUntil(running.catch(() => {}));
    return true;
  }
  async alarm() {
    // Privacy cleanup must survive restart, disabled providers and unavailable budget RPC.
    await this.context.storage.setAlarm(this.clock.now() + 30_000);
    // The steps first, so that the sweep reads the schema this version expects; a failure here never blocks the cleanup (the start
    // below asks again and stops with the step's own code, as it always has).
    try {
      this.runtimeSteps();
    } catch (error) {
      console.error(JSON.stringify({ event: 'web_business_alarm_steps_failed', ...safeError(error) }));
    }
    await this.retention.sweep();
    // Owner alerts: gated to once an hour inside check(); a failure here never blocks cleanup or the queues.
    if (this.alerts) {
      try {
        await this.alerts.check();
      } catch (error) {
        console.error(JSON.stringify({ event: 'web_alert_check_failed', ...safeError(error) }));
      }
    }
    const deletion = this.store.has('web_character_deletion_schema')
      ? new WebCharacterDeletion(this.store, this.clock)
      : null;
    await deletion?.sweep();
    if (this.env.EXTERNAL_CALLS === 'true') {
      let services: Awaited<ReturnType<typeof this.start>>;
      try {
        services = await this.start();
      } catch (error) {
        console.error(JSON.stringify({ event: 'web_business_alarm_start_failed', ...safeError(error) }));
        throw error;
      }
      await this.refreshModelKeys();
      return services.execution.alarm();
    }
    // a scheduled broadcast fires from here too (it needs no provider), with no other request.
    const broadcast = this.application().broadcast;
    try {
      await broadcast.pass();
    } catch (error) {
      console.error(JSON.stringify({ event: 'web_broadcast_pass_failed', ...safeError(error) }));
    }
    // a batch whose quiet period is over is closed here too (an operation is admitted; nothing else needs a provider).
    const turns = this.application().turns;
    try {
      turns.pass();
    } catch (error) {
      console.error(JSON.stringify({ event: 'web_turn_pass_failed', ...safeError(error) }));
    }
    const next = Math.min(
      this.maintenanceDue()?.at ?? Infinity,
      deletion?.nextDue() ?? Infinity,
      broadcast.nextDue() ?? Infinity,
      turns.nextDue() ?? Infinity,
    );
    const due = Number.isFinite(next) ? next : null;
    if (due === null) await this.context.storage.deleteAlarm();
    else await this.context.storage.setAlarm(Math.max(this.clock.now() + 1000, due));
  }
  async fetch(incoming: Request) {
    let stage: 'public-disabled' | 'edge-request' | 'start' | 'unknown' = 'public-disabled';
    try {
      ensure(this.env.PUBLIC_ENABLED === 'true', 'WEB_CLOUD_PUBLIC_DISABLED');
      stage = 'edge-request';
      const { request, peer } = trustedWebRequest(incoming);
      stage = 'start';
      const services = await this.start();
      await this.refreshModelKeys();
      stage = 'unknown';
      return services.http.fetch(request, peer);
    } catch (error) {
      console.error(JSON.stringify({ event: 'web_business_unavailable', stage, ...safeError(error) }));
      // A stage past the disabled / edge checks is a business failure the owner wants to hear about.
      if (this.alerts && stage !== 'public-disabled' && stage !== 'edge-request')
        this.context.waitUntil(this.alerts.recordError().catch(() => {}));
      return Response.json(
        { error: { code: 'SERVICE_UNAVAILABLE', requestId: null, retryAfterMs: null } },
        { status: 503, headers: { 'cache-control': 'no-store' } },
      );
    }
  }
}

interface OperatorEnvironment {
  OPERATOR_ENABLED?: string;
  SEAL_KEY: string;
  BUSINESS_OBJECT_ID: string;
  BUSINESS: {
    idFromName(name: string): { toString(): string };
    idFromString(id: string): unknown;
    get(id: unknown): {
      initialize(proof: string, value: WebCloudMaterialPackage): Promise<unknown>;
      importFixed(proof: string, kind: 'welcome' | 'footer', characterId: string, bytes: Uint8Array): Promise<string>;
      adminGrant(proof: string): Promise<unknown>;
      adminRecoveryGrant(proof: string, memberId: string): Promise<unknown>;
      status(proof: string): Promise<unknown>;
      inspect(proof: string): Promise<unknown>;
      renewPrices(proof: string): Promise<unknown>;
    };
  };
}
/**
 * (audit F-08): password hashing, outside the business object. Stateless on purpose: it has no storage, no secret and
 * no binding of its own (it reads nothing from `env`), so a hash is all it can produce. The business object is bound to it as
 * KDF (a service binding to this same script) and stays the only writer. Called only through that binding: no HTTP route.
 */
export class WebKdfService extends WorkerEntrypoint {
  hash(password: string) {
    return kdfHash(password);
  }
  verify(password: string, encoded: string | null) {
    return kdfVerify(password, encoded);
  }
  fetch() {
    return new Response(null, { status: 404 });
  }
}
/** Invoked only through an authenticated private service binding, never an HTTP operator route. */
export class WebOperatorService extends WorkerEntrypoint<OperatorEnvironment> {
  private enabled() {
    ensure(this.env.OPERATOR_ENABLED === 'true', 'WEB_CLOUD_OPERATOR_DISABLED');
  }
  objectId(name: string) {
    this.enabled();
    ensure(/^[A-Za-z0-9_-]{1,128}$/.test(name), 'WEB_CLOUD_OBJECT_NAME_INVALID');
    return this.env.BUSINESS.idFromName(name).toString();
  }
  /** The only place OPERATOR_ENABLED decides anything (this env is fresh per request); the object checks the proof. */
  private authority() {
    this.enabled();
    const stub = this.env.BUSINESS.get(this.env.BUSINESS.idFromString(this.env.BUSINESS_OBJECT_ID));
    const proof = operatorProof(this.env.SEAL_KEY);
    return {
      initialize: (v: WebCloudMaterialPackage) => stub.initialize(proof, v),
      importFixed: (k: 'welcome' | 'footer', c: string, b: Uint8Array) => stub.importFixed(proof, k, c, b),
      adminGrant: () => stub.adminGrant(proof),
      adminRecoveryGrant: (m: string) => stub.adminRecoveryGrant(proof, m),
      status: () => stub.status(proof),
      inspect: () => stub.inspect(proof),
      renewPrices: () => stub.renewPrices(proof),
    };
  }
  async initialize(value: WebCloudMaterialPackage) {
    return this.authority().initialize(value);
  }
  async importFixed(kind: 'welcome' | 'footer', characterId: string, bytes: Uint8Array) {
    return this.authority().importFixed(kind, characterId, bytes);
  }
  async adminGrant() {
    return this.authority().adminGrant();
  }
  async adminRecoveryGrant(memberId: string) {
    return this.authority().adminRecoveryGrant(memberId);
  }
  async status() {
    return this.authority().status();
  }
  async inspect() {
    return this.authority().inspect();
  }
  async renewPrices() {
    return this.authority().renewPrices();
  }
  fetch() {
    return new Response(null, { status: 404 });
  }
}
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};

import type { PasswordService } from '../admin/web-admin-password.ts';
import { effectiveTier } from '../admission/web-model-settings.ts';
import { cheapestReplyPoints, hasPoints, modelChoiceState, modelChoiceTablesExist } from '../admission/web-points.ts';
import { ensureRegisteredBonus, signupBonusEmailKey, type BonusEmailKey } from '../admission/web-registered.ts';
import { isPlayerModelId } from '../../../packages/contracts/player-models.ts';
import { billedModelAt } from '../admission/web-model-settings.ts';
import { WebBroadcast } from '../broadcast/web-broadcast.ts';
import { WebTurns } from '../turns/web-turns.ts';
import { WebChatReset } from '../admission/web-chat-reset.ts';
import { chatResetInstalled, chatResetsBetween } from '../admission/web-chat-reset-schema.ts';
import { WebGroups } from '../groups/web-groups.ts';
import { quietOperations } from '../groups/web-group-turns-schema.ts';
import { WebFeedback } from '../turns/web-feedback.ts';
import { WebFeedbackAdmin } from '../turns/web-feedback-admin.ts';
import { WebByok, type ByokOptions } from '../byok/web-byok.ts';
import { metricsEnabled } from '../admission/web-stage-metrics.ts';
import { WebShare } from '../share/web-share.ts';
import { broadcastHistoryRows } from '../broadcast/web-broadcast-read.ts';
import { WebAvatars } from '../characters/web-avatar.ts';
import { WebOwnerOps } from '../admin/web-owner-ops.ts';
import { WebCharacterDeletion } from '../characters/web-character-deletion.ts';
import { webCharacterDeleted } from '../characters/web-character-deleted.ts';
import { chooseWelcome, welcomeClipFor } from '../characters/web-welcome-choice.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import {
  WEB_PROVIDER_CONTRACT,
  isWebProviderCharacterId,
  type WebProviderAccess,
  type WebProviderBootstrap,
  type WebProviderCharacterId,
  type WebProviderGroupHistory,
  type WebProviderGroupMessage,
  type WebProviderHistory,
  type WebProviderMessage,
  type WebProviderOperation,
} from '../../../packages/contracts/web-provider.ts';
import { publishedWebCharacters, webCharacterOnline } from '../characters/web-character-catalog.ts';
import { WebCharacterMaterials } from '../characters/web-character-materials.ts';
import { WebCharacterAdmin } from '../characters/web-character-admin.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { WebIdentity } from '../identity/web-identity.ts';
import { WebAdmission } from '../admission/web-admission.ts';
import { WebVerticalPublisher } from '../conversation/web-vertical-publisher.ts';
import { WebAccountAdmin, type AdminMailer } from '../admin/web-account-admin.ts';
import { WebSystemAdmin, type WebSystemOps } from '../admin/web-system-admin.ts';
import { WebCastAdmin } from '../admin/web-cast-admin.ts';
import { installWebRuntimeSteps } from './web-runtime-steps.ts';
import { castTablesExist } from '../cast/cast-store.ts';
import { WebSecurityCounters } from '../admin/web-admin-actions.ts';
import { WebInviteTiers } from '../invites/web-invite-tiers.ts';
import { WebInviteActions } from '../invites/web-invite-actions.ts';
import { cocreationSheets } from '../cocreation/web-cocreation-export.ts';
import { WebExportAdmin } from '../export/web-export-admin.ts';
import { WebCocreationWorldbg } from '../cocreation/web-cocreation-worldbg.ts';
import { WebBilling } from '../admission/web-billing.ts';
import { chatReviewTablesExist } from '../review/web-chat-review.ts';
import { WebChatReviewAdmin } from '../review/web-chat-review-admin.ts';
import { playerLoginRetainsGuest } from '../identity/web-player-purge.ts';
import { WebStats, recordStat } from '../stats/web-stats.ts';
import {
  PLAYER_LIMITS,
  WebPlayerAccounts,
  type AccountPurger,
  type PlayerMailer,
} from '../identity/web-player-accounts.ts';
import { requireWebContent, type WebRetentionRow } from '../admission/web-retention.ts';
import { bonusRemaining, extraTrialRemaining, freeTier, isRegistered } from '../admission/web-free-tier.ts';
import { lockedCharacterIds } from '../admission/web-guest-lock.ts';
import { CATALOG_MAX, type WebProviderSlot } from '../../../packages/contracts/web-provider.ts';
import type { WebPublicCatalog } from '../../../packages/contracts/web-public-catalog.ts';

/** A cookie that names nothing recoverable: the transport expires it so the next visit starts from the signed-out page. */
export class SessionClearedError extends DomainError {
  constructor(code = 'SESSION_EXPIRED') {
    super(code);
    this.name = 'SessionClearedError';
  }
}
/** Flag GUEST_GRACE_ENABLED: the guest's trial and grace period are over; the cookie is dead and the data is (being) purged. */
export class GuestGraceEndedError extends SessionClearedError {
  constructor() {
    super('GUEST_GRACE_ENDED');
    this.name = 'GuestGraceEndedError';
  }
}
/** Email logins (schema 118): flag, mailer and daily cap come from the Worker environment. */
export interface WebPlayerAccountsConfig {
  mailer?: PlayerMailer | undefined;
  signupEnabled?: boolean | undefined;
  dailyCap?: number | undefined;
  /** Optional features (all default off). graceMs 0 = GUEST_GRACE_ENABLED off. */
  graceMs?: number | undefined;
  accountDelete?: boolean | undefined;
  legalPages?: boolean | undefined;
  turnstileSiteKey?: string | null | undefined;
  /** The audited purge path behind account deletion (absent = the delete route answers NOT_FOUND). */
  purger?: AccountPurger | undefined;
  /** Where password hashes are computed (the business Worker's KDF entrypoint). Absent = in this process. */
  passwords?: { admin: PasswordService; player: PasswordService } | undefined;
  /** BYOK (BYOK_ENABLED and the generation call that lists a key's models). Absent = the feature does not exist. */
  byok?: ByokOptions | undefined;
}

export const WEB_PROVIDER_API = '/api/web/provider';
const API = WEB_PROVIDER_API;
/** Exactly CATALOG_MAX visual slots: the characters first, then the "coming soon" places. The bootstrap and the public catalog share it. */
const catalogSlots = (characters: { characterId: string }[]): WebProviderSlot[] => [
  ...characters.map((entry) => ({ kind: 'character' as const, characterId: entry.characterId })),
  ...Array.from({ length: CATALOG_MAX - characters.length }, (_, index) => ({
    kind: 'preview' as const,
    slotId: `preview-${index + 1}`,
    label: '敬请期待',
  })),
];
export type WebProviderPrincipal = ReturnType<WebIdentity['authenticate']>;
type Principal = WebProviderPrincipal;
export const providerCharacterId = isWebProviderCharacterId;
const characterId = providerCharacterId;
export interface WebProviderApplicationConfig {
  mode: 'provider-local' | 'provider-cloud';
  origin: string;
  cookieName: string;
  instanceId: string;
  recoveryEpoch: string;
  ipKey: string;
  sealKey: string;
  requestKey: string;
  cursorKey: string;
}

/** Shared schema113 application/projections. Transports alone own headers, trusted peer and streams. */
export interface ProviderHistoryRow {
  id: string;
  body: string;
  created_at: number;
  operation_id: string;
  origin: 'input' | 'narrative' | 'trial_footer' | 'text_fallback' | 'narration';
  ordinal: number | null;
  media_id: string | null;
  duration_ms: number | null;
  /** 1 when the draft of this reply was written by the backup model (web_operation_models.backup). */
  via_backup?: number;
  /** The chosen model and the model that wrote the draft (web_operation_models.chosen / draft_provider). */
  chosen_model?: string | null;
  actual_model?: string | null;
  /** The model this reply is billed as, at the prices of the operation's own price version (computed by the server). */
  billed_model?: string | null;
}
/** One history row as the player sees it. A text fallback is an ordinary narrative text bubble; no error is shown. */
export function providerHistoryMessage(
  row: ProviderHistoryRow,
  conversationId: string,
  character: WebProviderCharacterId,
): WebProviderMessage {
  return {
    messageId: row.id,
    conversationId,
    characterId: character,
    operationId: row.operation_id,
    replyOrdinal: row.origin === 'narrative' || row.origin === 'text_fallback' ? row.ordinal : null,
    author: row.origin === 'input' ? 'player' : row.origin === 'narration' ? 'narration' : 'character',
    origin: row.origin === 'text_fallback' ? 'narrative' : row.origin,
    ...(row.origin === 'text_fallback' ? { deliveryFallback: 'text' as const } : {}),
    ...(row.via_backup === 1 &&
    row.origin !== 'input' &&
    isPlayerModelId(row.chosen_model) &&
    isPlayerModelId(row.actual_model) &&
    row.chosen_model !== row.actual_model
      ? {
          viaBackup: {
            chosen: row.chosen_model,
            actual: row.actual_model,
            ...(isPlayerModelId(row.billed_model) ? { billed: row.billed_model } : {}),
          },
        }
      : {}),
    text: row.body,
    createdAt: row.created_at,
    audio: row.media_id
      ? { revision: 1, status: 'ready', mediaId: row.media_id, durationMs: row.duration_ms, errorCode: null }
      : null,
  };
}

export class WebProviderApplication {
  readonly store: WebRuntimeStore;
  readonly clock: Clock;
  readonly config: WebProviderApplicationConfig;
  readonly identity: WebIdentity;
  readonly admission: WebAdmission;
  /** Lets a registered player without a bonus row be granted it once, on its first touch. */
  private readonly bonusKey: BonusEmailKey;
  readonly publisher: WebVerticalPublisher;
  readonly inviteAdmin: WebAccountAdmin;
  /** 概览, 系统状态, 积分发放 (the administrator's system pages). */
  readonly system: WebSystemAdmin;
  /** The cast's draft, publications and compiled views. Null on a database older than schema 129. */
  readonly cast: WebCastAdmin | null;
  /** Turnstile failure counts for 系统状态 → 安全. */
  readonly security: WebSecurityCounters;
  readonly characterDeletion: WebCharacterDeletion;
  readonly characterAdmin: WebCharacterAdmin;
  readonly inviteActions: WebInviteActions;
  readonly cocreation: WebCocreationWorldbg;
  /** The player's own 消费记录. */
  readonly billing: WebBilling;
  /** CHAT_REVIEW_ENABLED: 测试对话. Null with the flag off (and on a database older than schema 122). */
  readonly chatReview: WebChatReviewAdmin | null;
  readonly ownerOps: WebOwnerOps;
  /** 广播 (its tables are a digest-checked runtime step; no numbered migration). */
  readonly broadcast: WebBroadcast;
  /** 导出, built once the pages it reads from exist. */
  readonly exporter: WebExportAdmin;
  /** Shareable voice-card links (the only writer of the share tables). */
  readonly shares: WebShare;
  /** Players' own API keys (the only writer of the web_byok_* tables). Null where BYOK is off or the schema is older than 114. */
  readonly byok: WebByok | null;
  /** 连发 (the bubbles of a turn; the only writer of the turn rows) and 👍 / 👎 (the only writer of the feedback rows). */
  readonly turns: WebTurns;
  readonly chatReset: WebChatReset;
  readonly feedback: WebFeedback;
  readonly groups: WebGroups;
  /** 玩家反馈, the owner's page. */
  readonly feedbackAdmin: WebFeedbackAdmin;
  readonly avatars: WebAvatars;
  /** GUEST_GRACE_ENABLED: 0 when off. */
  readonly graceMs: number;
  /** Null on a database older than schema 118. */
  readonly playerAccounts: WebPlayerAccounts | null;
  private readonly turnstileSiteKey: string | null;
  /** The statistics counters' write side (daily active markers, cohort close). */
  readonly stats: WebStats;
  constructor(
    store: WebRuntimeStore,
    clock: Clock,
    config: WebProviderApplicationConfig,
    mailer?: AdminMailer,
    players: WebPlayerAccountsConfig = {},
    /** What only the Worker knows (environment, budget Worker, retention ledger, price renewal). Absent in a harness. */
    ops?: WebSystemOps,
    /** The caller has installed the runtime steps for this start already (see installWebRuntimeSteps); false: this constructor does. */
    runtimeStepsInstalled = false,
  ) {
    store.requireProviderRuntime();
    ensure(
      store.instanceId === config.instanceId &&
        store.get<{ recovery_epoch: string }>('SELECT recovery_epoch FROM web_instance WHERE singleton=1')
          ?.recovery_epoch === config.recoveryEpoch,
      'WEB_LOCAL_INSTANCE_MISMATCH',
    );
    ensure(
      ['provider-local', 'provider-cloud'].includes(config.mode) &&
        [config.ipKey, config.sealKey, config.requestKey, config.cursorKey].every(
          (key) => /^[A-Za-z0-9_-]{43}$/.test(key) && Buffer.from(key, 'base64url').length === 32,
        ),
      'WEB_IDENTITY_KEYS_REQUIRED',
    );
    // Every runtime step of the start, once and in the registry's order, before any service is built (the business object has done
    // it already when it says so: its alarm can run before the application exists).
    if (!runtimeStepsInstalled)
      installWebRuntimeSteps(store, { now: clock.now(), byok: players.byok?.enabled === true, previews: false });
    this.store = store;
    this.clock = clock;
    this.graceMs = players.graceMs ?? 0;
    this.config = { ...config };
    this.identity = new WebIdentity(store, {
      origin: config.origin,
      cookieName: config.cookieName,
      keys: {
        keyId: config.mode === 'provider-local' ? 'local-v1' : 'cloud-v1',
        sealKey: Buffer.from(config.sealKey, 'base64url'),
        requestKey: Buffer.from(config.requestKey, 'base64url'),
      },
      clock,
      ...(players.graceMs ? { guestGraceMs: players.graceMs } : {}),
    });
    this.bonusKey = signupBonusEmailKey(Buffer.from(config.requestKey, 'base64url'));
    this.stats = new WebStats(store, Buffer.from(config.sealKey, 'base64url'));
    this.stats.start(clock.now());
    this.admission = new WebAdmission(store, clock, () => globalThis.crypto.randomUUID(), this.bonusKey, this.stats);
    // BYOK: the tables are a runtime step (the registry installs them under the same conditions); with BYOK_ENABLED off there is no
    // key store.
    this.byok =
      players.byok?.enabled === true && metricsEnabled(store) && store.has('web_provider_spending', 'table')
        ? new WebByok(store, clock, Buffer.from(config.sealKey, 'base64url'), players.byok)
        : null;
    if (this.byok) this.admission.useByok(this.byok);
    this.publisher = new WebVerticalPublisher(store, clock);
    this.groups = new WebGroups(store, clock);
    this.turns = new WebTurns(store, clock, this.admission, undefined, this.groups);
    this.chatReset = new WebChatReset({
      store,
      clock,
      nextId: () => globalThis.crypto.randomUUID(),
      admission: this.admission,
    });
    this.feedback = new WebFeedback(store, clock);
    const chatReviewOn = store.chatReview === true && chatReviewTablesExist(store);
    this.inviteAdmin = new WebAccountAdmin(store, clock, config.origin, {
      ...(mailer ? { mailer } : {}),
      ...(players.passwords ? { passwords: players.passwords.admin } : {}),
      ...(chatReviewOn ? { features: { chatReview: true } } : {}),
    });
    this.chatReview = chatReviewOn ? new WebChatReviewAdmin(store, clock, this.inviteAdmin) : null;
    this.security = new WebSecurityCounters(store, clock);
    this.system = new WebSystemAdmin(store, clock, this.inviteAdmin, {
      ops,
      security: this.security,
      emailKey: createHmac('sha256', Buffer.from(config.requestKey, 'base64url'))
        .update('web-admin-points-lookup-v1')
        .digest(),
    });
    this.cast = castTablesExist(store) ? new WebCastAdmin(store, clock, this.inviteAdmin) : null;
    this.ownerOps = new WebOwnerOps(store, clock, this.inviteAdmin);
    this.avatars = new WebAvatars(store, clock);
    this.characterDeletion = new WebCharacterDeletion(store, clock);
    this.characterAdmin = new WebCharacterAdmin(store, clock, this.inviteAdmin);
    this.broadcast = new WebBroadcast(store, clock, this.inviteAdmin, () => this.characterAdmin.speechPath);
    this.shares = new WebShare(
      store,
      clock,
      createHmac('sha256', Buffer.from(config.requestKey, 'base64url')).update('web-share-token-v1').digest(),
      this.publisher,
      () =>
        this.characters().map((character) => ({
          characterId: character.characterId,
          displayName: character.displayName,
          portraitUrl: character.portraitUrl,
          mainColor: character.mainColor,
          palette: character.palette ?? null,
          birthDate: character.birthDate ?? null,
        })),
      API,
    );
    this.system.enableShares(() => this.shares.stats());
    if (this.byok) this.system.enableByok(() => this.byok!.adminCounts());
    this.characterAdmin.enableMaterials(new WebCharacterMaterials(store, clock));
    this.characterAdmin.enableDeletion(this.characterDeletion);
    this.characterAdmin.enableAvatars(this.avatars);
    // The profile import.
    this.characterAdmin.enableProfileImport();
    this.cast?.enableCharacters(this.characterAdmin);
    const inviteTiers = new WebInviteTiers(store, {
      clock,
      codeKey: createHmac('sha256', Buffer.from(config.requestKey, 'base64url'))
        .update('web-local-invite-code-v1')
        .digest(),
      // Codes are sealed under a key derived from SEAL_KEY (HKDF, 'invite-code-v1') so they can be shown again.
      sealKey: Buffer.from(config.sealKey, 'base64url'),
      authorize: this.identity.authorizeInviteAction.bind(this.identity),
    });
    this.turnstileSiteKey = players.turnstileSiteKey ?? null;
    this.playerAccounts = store.has('web_player_logins', 'table')
      ? new WebPlayerAccounts(store, this.identity, {
          origin: config.origin,
          requestKey: Buffer.from(config.requestKey, 'base64url'),
          clock,
          mailer: players.mailer ?? null,
          ...(players.passwords ? { passwords: players.passwords.player } : {}),
          byok: this.byok,
          signupEnabled: players.signupEnabled === true && !!players.mailer,
          dailyCap: players.dailyCap ?? PLAYER_LIMITS.defaultDailyCap,
          ...(players.graceMs ? { graceMs: players.graceMs } : {}),
          ...(players.accountDelete && players.purger ? { purger: players.purger } : {}),
          features: {
            accountDelete: players.accountDelete === true && !!players.purger,
            legal: players.legalPages === true,
            turnstileSiteKey: players.turnstileSiteKey ?? null,
            signupBonus: freeTier(this.store).on,
            chatReview: chatReviewOn,
            groupChat: (principalId) => this.groups.open(principalId),
          },
        })
      : null;
    this.inviteActions = new WebInviteActions(store, clock, config.origin, inviteTiers);
    this.cocreation = new WebCocreationWorldbg(
      store,
      clock,
      this.identity,
      this.inviteAdmin,
      createHmac('sha256', Buffer.from(config.requestKey, 'base64url'))
        .update('web-cocreation-pseudonym-key-v1')
        .digest(),
      () => globalThis.crypto.randomUUID(),
    );
    this.cocreation.enableCharacterDrafts(this.characterAdmin);
    this.billing = new WebBilling(store, clock, this.identity);
    this.feedbackAdmin = new WebFeedbackAdmin(store, clock, this.inviteAdmin, (scope, mediaId) =>
      this.publisher.readPublishedAudioAsync(scope, mediaId),
    );
    // Every page's 导出. It reads through the pages' own readers and keeps nothing.
    this.exporter = new WebExportAdmin(store, clock, this.inviteAdmin, {
      chatReview: chatReviewOn,
      characters: this.characterAdmin as never,
      broadcast: this.broadcast as never,
      shareStats: () => this.shares.stats(),
      feedback: this.feedbackAdmin,
      cocreation: {
        exportSheets: (auth, filters) =>
          cocreationSheets(
            store,
            this.inviteAdmin,
            (principalId) => this.cocreation.pseudonym(principalId),
            auth,
            filters as Record<string, unknown>,
          ),
      },
    });
  }

  bootstrap(token: string | undefined, ipHash: string) {
    let issued: string | null = null;
    let durable = false;
    const body = this.store.transaction((): WebProviderBootstrap => {
      if (!token) {
        const start = Math.floor(this.clock.now() / 86_400_000) * 86_400_000;
        this.store.run(
          `INSERT INTO web_local_guest_budget(ip_hash,window_start,created)
          VALUES (?,?,0) ON CONFLICT DO NOTHING`,
          ipHash,
          start,
        );
        ensure(
          this.store.run(
            `UPDATE web_local_guest_budget SET created=created+1
          WHERE ip_hash=? AND window_start=? AND created<32`,
            ipHash,
            start,
          ).changes === 1,
          'WEB_GUEST_RATE_LIMITED',
        );
      }
      let boot: ReturnType<WebIdentity['bootstrap']>;
      try {
        boot = this.identity.bootstrap(token);
      } catch (error) {
        if (
          token &&
          error instanceof DomainError &&
          error.code === 'SESSION_EXPIRED' &&
          this.identity.expiredGuest(token)
        )
          // With the grace flag on, a dead guest cookie is a signed-out visit (the transport clears it and the page
          // offers 登录 / 注册 / 以访客继续); with it off the old "访客会话已过期" answer is unchanged.
          throw this.graceMs > 0 ? new GuestGraceEndedError() : new DomainError('GUEST_SESSION_EXPIRED');
        // A revoked / unknown cookie leaves the page signed out: the transport clears it.
        if (
          token &&
          error instanceof DomainError &&
          error.code === 'SESSION_EXPIRED' &&
          this.identity.isDeadCookie(token)
        )
          throw new SessionClearedError();
        throw error;
      }
      issued = boot.issuedToken;
      // A NEW guest principal was issued (a returning cookie issues nothing).
      if (issued) recordStat(this.store, 'new_guests', this.clock.now());
      durable = this.identity.isDurableSession(token ?? boot.issuedToken!);
      const principal = this.identity.authenticate(token ?? boot.issuedToken!);
      // Activity for the 180-day inactivity purge (at most one write per UTC day).
      this.playerAccounts?.touch(principal.principalId);
      // Opened the site this UTC day (once per day and principal; the marker names nobody).
      this.stats.markActive(principal.principalId, 'visit', this.clock.now());
      const { inaccessible, ...access } = this.access(principal, ipHash);
      const characters = this.characters(inaccessible ? undefined : { worldId: principal.world_id }),
        ids = new Set(characters.map((entry) => entry.characterId));
      if (!inaccessible)
        for (const entry of characters)
          this.store.run(
            `INSERT OR IGNORE INTO world_characters(world_id,character_id,relationship)
          VALUES (?,?,'new')`,
            principal.world_id,
            entry.characterId,
          );
      const high = this.eventHighWater();
      const conversations = inaccessible
        ? []
        : this.store
            .all<{ id: string; character_id: string; last: string | null }>(
              `SELECT c.id,c.private_character_id character_id,
        (SELECT m.id FROM messages m WHERE m.world_id=c.world_id AND m.conversation_id=c.id ORDER BY m.seq DESC LIMIT 1) last
        FROM conversations c WHERE c.world_id=? AND c.kind='private' ORDER BY c.id`,
              principal.world_id,
            )
            .filter((row) => ids.has(row.character_id))
            .map((row) => ({
              conversationId: row.id,
              characterId: row.character_id as WebProviderCharacterId,
              lastMessageId: row.last,
              unreadCount: 0,
              resetAvailableAt: this.chatReset.availableAt(principal.world_id, row.character_id),
            }));
      return {
        contractVersion: WEB_PROVIDER_CONTRACT,
        ...(this.config.mode === 'provider-local'
          ? { mode: 'provider-local' as const, region: 'local-test' as const }
          : { mode: 'provider-cloud' as const, region: 'public' as const }),
        fixture: false,
        instanceId: this.config.instanceId,
        recoveryEpoch: this.config.recoveryEpoch,
        csrf: boot.csrf,
        access,
        characters,
        slots: catalogSlots(characters),
        conversations,
        syncCursor: this.cursor(principal.principalId, high),
      };
    });
    return { body, issuedToken: issued, durable };
  }

  cursor(principalId: string, seq: number, conversationId?: string) {
    const payload = Buffer.from(
      JSON.stringify([1, this.config.instanceId, this.config.recoveryEpoch, principalId, conversationId ?? null, seq]),
    ).toString('base64url');
    const mac = createHmac('sha256', Buffer.from(this.config.cursorKey, 'base64url'))
      .update(payload)
      .digest('base64url');
    return `${payload}.${mac}`;
  }

  parseCursor(raw: string | null, principalId: string, conversationId?: string) {
    if (raw === null) return 0;
    ensure(raw.length <= 512 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(raw), 'INVALID_CURSOR');
    const [payload, supplied] = raw.split('.');
    const actual = createHmac('sha256', Buffer.from(this.config.cursorKey, 'base64url')).update(payload!).digest();
    const proposed = Buffer.from(supplied!, 'base64url');
    ensure(proposed.length === actual.length && timingSafeEqual(proposed, actual), 'INVALID_CURSOR');
    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
    } catch {
      ensure(false, 'INVALID_CURSOR');
    }
    ensure(
      Array.isArray(decoded) &&
        decoded.length === 6 &&
        decoded[0] === 1 &&
        decoded[1] === this.config.instanceId &&
        decoded[2] === this.config.recoveryEpoch &&
        decoded[3] === principalId &&
        decoded[4] === (conversationId ?? null) &&
        Number.isSafeInteger(decoded[5]) &&
        decoded[5] >= 0,
      'INVALID_CURSOR',
    );
    return decoded[5] as number;
  }

  eventHighWater() {
    const seq = this.store.get<{ seq: number }>(`SELECT coalesce(
      (SELECT seq FROM sqlite_sequence WHERE name='web_local_events'),0) seq`)!.seq;
    ensure(Number.isSafeInteger(seq) && seq >= 0, 'WEB_EVENT_SEQUENCE_INVALID');
    return seq;
  }

  access(principal: Principal, ipHash: string): WebProviderAccess & { inaccessible: boolean } {
    const access = this.accessCore(principal, ipHash);
    const may = lockedCharacterIds(this.store, principal.principalId, this.clock.now());
    return may ? { ...access, lockedCharacterIds: may.filter(characterId) } : access;
  }

  private accessCore(principal: Principal, ipHash: string): WebProviderAccess & { inaccessible: boolean } {
    const now = this.clock.now();
    const tier = freeTier(this.store);
    // A registered player (email login) that never got the signup bonus gets it here, once, on its first touch.
    this.store.transaction(() => ensureRegisteredBonus(this.store, this.bonusKey, now, principal.principalId));
    const row = this.store.get<{
      kind: string;
      trial_used: number;
      trial_reserved: number;
      trial_character_id: string | null;
      revision: number;
    }>('SELECT * FROM web_principals WHERE id=? AND world_id=?', principal.principalId, principal.world_id)!;
    const base = {
      principalId: principal.principalId,
      playerId: principal.player_id,
      worldId: principal.world_id,
      revision: row.revision,
    };
    // With PLAYER_MODEL_CHOICE_ENABLED, a registered player pays in points. What they can still send follows the
    // balance (after settling what finished). Unused trial replies count toward the opening balance rather than a separate trial quota.
    // Registered means the signup bonus or an email
    // login, as a guest or as an invited player whose grant lapsed; such a player is never "trial ended" or "invite gone".
    const pointsAccess = (trialExpiresAt: number | null, inaccessible: boolean) => {
      const state = modelChoiceState(this.store, now, principal.principalId, false)!;
      return {
        kind: 'guest' as const,
        ...base,
        lockedCharacterId: null,
        remainingReplies: state.repliesLeft,
        reservedReplies: row.trial_reserved,
        trialExpiresAt,
        // An unlimited holder is never charged (admission: holderFree), so a zero balance never stops it.
        canSend:
          effectiveTier(this.store, principal.principalId, now)?.unlimited === true ||
          state.balance >= cheapestReplyPoints(this.store, principal.principalId, now),
        inaccessible,
      };
    };
    ensure(row.kind === 'guest', 'WEB_PROVIDER_ACCESS_UNSUPPORTED');
    const retention = this.store.get<WebRetentionRow>(
      `SELECT * FROM web_guest_retention
      WHERE principal_id=? AND world_id=?`,
      principal.principalId,
      principal.world_id,
    );
    ensure(retention, 'WEB_RETENTION_SCOPE_INVALID');
    const quota = this.store.get<{ used_total: number; reserved_total: number }>(
      'SELECT used_total,reserved_total FROM web_ip_lifetime_quota WHERE ip_hash=?',
      ipHash,
    );
    const expired =
      retention.state !== 'unstarted' &&
      (retention.state !== 'active' || retention.expires_at === null || now >= retention.expires_at);
    // A guest with an email login keeps reading after the trial ended (requireWebContent 'read'); it still cannot send.
    const retained =
      expired && retention.state === 'active' && playerLoginRetainsGuest(this.store, principal.principalId);
    const registered = isRegistered(this.store, principal.principalId);
    const counterRemaining = Math.max(
      0,
      Math.min(
        tier.counterReplies - row.trial_used - row.trial_reserved,
        tier.counterReplies - (quota?.used_total ?? 0) - (quota?.reserved_total ?? 0),
      ),
    );
    const locked = row.trial_character_id;
    ensure(locked === null || characterId(locked), 'WEB_PROVIDER_CATALOG_INVALID');
    // With the free tier enabled, trial replies 4-5 are outside the counters (see admission/web-free-tier.ts); they are open while the
    // trial window is. The signup bonus is spent after the trial, works with any character and has no time window.
    const extraLeft = tier.on && !expired ? extraTrialRemaining(this.store, principal.principalId, ipHash) : 0;
    const remaining = counterRemaining + extraLeft;
    // A trial character that is OFFLINE is treated exactly like a deleted one here (trial_character_id is never rebound:
    // the store-open preflight needs every trial operation to match it). When it comes back online the trial resumes as before.
    const trialCanSend =
      !expired &&
      remaining > 0 &&
      (locked === null || (!webCharacterDeleted(this.store, locked) && webCharacterOnline(this.store, locked)));
    if (hasPoints(this.store, principal.principalId, now))
      return pointsAccess(retention.expires_at ?? null, expired && !retained && !registered);
    // A holder of an entitlement with points switched off chats unmetered (admission: holderFree); it is never shown
    // as a trial that ended or ran out.
    const heldKind = effectiveTier(this.store, principal.principalId, now)?.kind;
    if (heldKind === 'unlimited' || heldKind === 'daily_refill')
      return {
        kind: 'guest' as const,
        ...base,
        lockedCharacterId: null,
        remainingReplies: 0,
        reservedReplies: row.trial_reserved,
        trialExpiresAt: retention.expires_at ?? null,
        canSend: true,
        inaccessible: false,
      };
    const bonusLeft = bonusRemaining(this.store, principal.principalId);
    if (bonusLeft > 0)
      return {
        kind: 'guest',
        ...base,
        lockedCharacterId: null,
        remainingReplies: (expired ? 0 : remaining) + bonusLeft,
        reservedReplies: row.trial_reserved,
        trialExpiresAt: retention.expires_at ?? null,
        canSend: true,
        inaccessible: expired && !retained && !registered,
      };
    return {
      kind: 'guest',
      ...base,
      lockedCharacterId: locked,
      remainingReplies: registered && expired ? 0 : remaining,
      reservedReplies: row.trial_reserved,
      trialExpiresAt: retention.expires_at ?? null,
      canSend: trialCanSend,
      inaccessible: expired && !retained && !registered,
    };
  }

  /**
   * The PUBLIC catalog (no session): only the published characters' card fields, in the bootstrap's own order. It reads the
   * same catalog the bootstrap and the share page read and copies nothing that names a player, a world or a conversation: no welcome
   * text, no clip URL, no clip length, no CSRF token. `welcomeClip` only says that a clip exists.
   */
  publicCatalog(): WebPublicCatalog {
    const characters = this.characters();
    return {
      characters: characters.map((character) => ({
        characterId: character.characterId,
        displayName: character.displayName,
        portraitUrl: character.portraitUrl,
        mainColor: character.mainColor,
        palette: character.palette ?? null,
        birthDate: character.birthDate ?? null,
        available: character.availability.state === 'available',
        welcomeClip: character.welcome.audio.state === 'available',
      })),
      slots: catalogSlots(characters),
      // The PUBLIC Turnstile site key (it is in the page source of every Turnstile site anyway), so the page can start the
      // check at load without first reading /account. Present only when the server asks for the check.
      ...(this.turnstileSiteKey ? { turnstileSiteKey: this.turnstileSiteKey } : {}),
    };
  }

  /**
   * The catalog. With a player (`for`), each card carries THAT player's welcome line (drawn by weight and stored on
   * the first meeting) and the clip of that line; without one it carries the first line (nothing is drawn or stored).
   */
  characters(forPlayer?: { worldId: string }) {
    return publishedWebCharacters(this.store).map((entry) => {
      const chosen = forPlayer
        ? chooseWelcome(this.store, {
            worldId: forPlayer.worldId,
            characterId: entry.characterId,
            version: entry.version,
            lines: entry.presentation.welcomes,
            now: this.clock.now(),
          })
        : { lineId: entry.presentation.welcomes[0]!.id, text: entry.presentation.welcomes[0]!.text };
      const stillPublished = entry.presentation.welcomes.some(
        (candidate) => candidate.id === chosen.lineId && candidate.text === chosen.text,
      );
      const line = { text: chosen.text, version: chosen.lineId };
      const approved = this.store.get(
        `SELECT 1 FROM web_provider_voice_bindings WHERE character_id=?
        AND approved=1 AND source='user_selected'`,
        entry.characterId,
      );
      const found = welcomeClipFor(this.store, entry.characterId, chosen, !stillPublished);
      const clip = found
        ? { media_id: found.mediaId, text_version: chosen.lineId, sha256: found.sha256, duration_ms: found.durationMs }
        : null;
      return {
        characterId: entry.characterId,
        displayName: entry.presentation.displayName,
        publicDescription: entry.presentation.publicDescription,
        portraitUrl: entry.presentation.avatar ? `${API}/public-image/${entry.presentation.avatar.id}` : null,
        theme: null,
        mainColor: entry.presentation.color ?? null,
        // The colours as the profile lists them (hex only) and the birthday, both public and non-sensitive.
        palette: entry.presentation.palette?.map((c) => ({ hex: c.hex, role: c.role })) ?? null,
        birthDate: entry.template.birthDate ?? null,
        availability: approved
          ? { state: 'available' as const, personaVersion: entry.version }
          : { state: 'unavailable' as const, reason: 'voice_unverified' as const },
        welcome: !approved
          ? { text: null, version: null, audio: { state: 'unavailable' as const, reason: 'voice_unverified' as const } }
          : {
              text: line.text,
              version: line.version,
              audio: clip
                ? {
                    state: 'available' as const,
                    mediaId: clip.media_id,
                    url: `${API}/public-audio/${clip.media_id}`,
                    version: clip.text_version,
                    sha256: clip.sha256,
                    durationMs: clip.duration_ms,
                  }
                : { state: 'unavailable' as const, reason: 'audio_missing' as const },
            },
      };
    });
  }

  /** A group's messages are read through the ordinary conversation routes, by the player who has groups and owns this one. */
  requireOpenConversation(principal: Principal, conversationId: string) {
    const conversation = this.store.get<{ kind: string }>(
      'SELECT kind FROM conversations WHERE world_id=? AND id=?',
      principal.world_id,
      conversationId,
    );
    // A group nobody has spoken in yet has no conversation.
    const group = conversation ? conversation.kind === 'group' : this.groups.has(principal, conversationId);
    if (group) this.groups.requireReadable(principal, conversationId);
    return group;
  }

  operation(principal: Principal, operationId: string): WebProviderOperation {
    requireWebContent(this.store, this.clock, principal.principalId, principal.world_id, 'read');
    const row = this.store.get<{
      id: string;
      request_id: string;
      conversation_id: string;
      character_id: string;
      status: WebProviderOperation['status'];
      stage_version: number;
      created_at: number;
      deadline_at: number;
      failure_code: WebProviderOperation['errorCode'];
    }>(
      'SELECT * FROM web_operations WHERE id=? AND principal_id=? AND world_id=?',
      operationId,
      principal.principalId,
      principal.world_id,
    );
    ensure(row && characterId(row.character_id) && !webCharacterDeleted(this.store, row.character_id), 'NOT_FOUND');
    this.requireOpenConversation(principal, row.conversation_id);
    const publication = this.store.get<{ receipt_json: string }>(
      'SELECT receipt_json FROM web_publications WHERE operation_id=? AND principal_id=?',
      operationId,
      principal.principalId,
    );
    const receipt = publication
      ? (JSON.parse(publication.receipt_json) as { messageIds: string[]; footerMessageId: string | null })
      : null;
    return {
      operationId: row.id,
      requestId: row.request_id,
      characterId: row.character_id,
      conversationId: row.conversation_id,
      status: row.status,
      revision: row.stage_version + 1,
      acceptedAt: row.created_at,
      deadlineAt: row.deadline_at,
      errorCode: row.failure_code,
      canCancel: !['published', 'cancelled', 'failed'].includes(row.status),
      canRetry: false,
      publication: receipt
        ? { narrativeMessageIds: receipt.messageIds, footerMessageId: receipt.footerMessageId }
        : null,
    };
  }

  events(principal: Principal, after: number, limit = 100) {
    requireWebContent(this.store, this.clock, principal.principalId, principal.world_id, 'read');
    const high = this.eventHighWater();
    ensure(after <= high && limit >= 1 && limit <= 100, 'INVALID_CURSOR');
    const rows = this.store.all<{
      seq: number;
      conversation_id: string | null;
      character_id: string | null;
      kind: 'operation' | 'publication' | 'access';
      revision: number;
      payload_json: string;
    }>(
      // The character of a private chat, or the member whose reply a group's event is about.
      `SELECT * FROM (SELECT e.seq,e.conversation_id,
          CASE c.kind WHEN 'group' THEN (SELECT o.character_id FROM web_operations o WHERE o.id=e.operation_id)
            ELSE c.private_character_id END character_id,e.kind,e.revision,e.payload_json
        FROM web_local_events e LEFT JOIN conversations c ON c.world_id=e.world_id AND c.id=e.conversation_id
        WHERE e.principal_id=? AND e.world_id=? AND e.seq>? AND (? OR c.kind IS NOT 'group')) v
        WHERE NOT EXISTS (SELECT 1 FROM web_character_deletions d WHERE d.character_id=v.character_id) ORDER BY v.seq LIMIT ?`,
      principal.principalId,
      principal.world_id,
      after,
      Number(this.groups.open(principal.principalId)),
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1)?.seq ?? after;
    return {
      events: page.map((row) => ({
        eventId: this.cursor(principal.principalId, row.seq),
        conversationId: row.conversation_id,
        characterId: row.character_id && characterId(row.character_id) ? row.character_id : null,
        kind: row.kind,
        revision: row.revision,
        payload: JSON.parse(row.payload_json),
      })),
      cursor: this.cursor(principal.principalId, last),
      hasMore: rows.length > limit,
    };
  }

  /** The quotes of these bubbles, read only inside the player's own conversation; a quoted message that is gone has `text: null`. */
  private bubbleQuotes(principal: Principal, conversationId: string, messageIds: string[], group: boolean) {
    const out = new Map<string, NonNullable<WebProviderGroupMessage['quote']>>();
    if (!messageIds.length) return out;
    for (const row of this.store.all<{
      message_id: string;
      quote_message_id: string;
      author_kind: 'player' | 'character' | null;
      author_id: string | null;
      body: string | null;
    }>(
      `SELECT b.message_id,b.quote_message_id,q.author_kind,q.author_id,q.body FROM web_turn_bubbles b
      LEFT JOIN messages q ON q.id=b.quote_message_id AND q.world_id=b.world_id AND q.conversation_id=b.conversation_id
      WHERE b.principal_id=? AND b.world_id=? AND b.conversation_id=? AND b.quote_message_id IS NOT NULL
        AND b.message_id IN (${messageIds.map(() => '?').join(',')})`,
      principal.principalId,
      principal.world_id,
      conversationId,
      ...messageIds,
    ))
      out.set(row.message_id, {
        messageId: row.quote_message_id,
        author: row.author_kind ?? 'player',
        text: row.body === null ? null : [...row.body].slice(0, 120).join(''),
        ...(group ? { characterId: row.author_kind === 'character' ? row.author_id : null } : {}),
      });
    return out;
  }

  /** When a page of the history ends: at the first message of the page after it (`before`), or not at all for the newest page. */
  private pageEnd(principal: Principal, conversationId: string, before: number | null) {
    const next = this.store.get<{ created_at: number }>(
      'SELECT created_at FROM messages WHERE world_id=? AND conversation_id=? AND seq>=? ORDER BY seq LIMIT 1',
      principal.world_id,
      conversationId,
      before ?? Number.MAX_SAFE_INTEGER,
    );
    return next?.created_at ?? Number.MAX_SAFE_INTEGER;
  }

  history(
    principal: Principal,
    conversationId: string,
    before: number | null,
  ): WebProviderHistory | WebProviderGroupHistory {
    requireWebContent(this.store, this.clock, principal.principalId, principal.world_id, 'read');
    const conversation = this.store.get<{ private_character_id: string | null }>(
      'SELECT private_character_id FROM conversations WHERE world_id=? AND id=?',
      principal.world_id,
      conversationId,
    );
    const group = this.requireOpenConversation(principal, conversationId);
    const own = conversation?.private_character_id ?? null;
    ensure(group || (own !== null && characterId(own) && !webCharacterDeleted(this.store, own)), 'NOT_FOUND');
    const rows = this.store.all<{
      seq: number;
      id: string;
      body: string;
      created_at: number;
      operation_id: string;
      speaker: string | null;
      mentioned_ids_json: string | null;
      origin: 'input' | 'narrative' | 'trial_footer' | 'text_fallback';
      ordinal: number | null;
      media_id: string | null;
      duration_ms: number | null;
      via_backup: number;
      chosen_model: string | null;
      actual_model: string | null;
      price_version: number | null;
    }>(
      `
      SELECT m.seq,m.id,m.body,m.created_at,o.id operation_id,NULL speaker,m.mentioned_ids_json,'input' origin,NULL ordinal,
          NULL media_id,NULL duration_ms,0 via_backup,NULL chosen_model,NULL actual_model,NULL price_version
        FROM web_operations o JOIN messages m ON m.id=o.input_message_id AND m.author_kind='player'
        WHERE o.principal_id=? AND o.world_id=? AND o.conversation_id=? AND m.seq<?${
          chatResetInstalled(this.store)
            ? ` AND NOT EXISTS (SELECT 1 FROM web_chat_resets r
              WHERE r.world_id=m.world_id AND r.conversation_id=m.conversation_id AND r.seq=m.seq)`
            : ''
        }
      UNION ALL
      SELECT m.seq,m.id,m.body,m.created_at,p.operation_id,p.character_id speaker,NULL mentioned_ids_json,i.origin,i.ordinal,i.media_id,
          coalesce(a.duration_ms,f.duration_ms) duration_ms,${
            modelChoiceTablesExist(this.store)
              ? '(SELECT backup FROM web_operation_models b WHERE b.operation_id=p.operation_id)'
              : '0'
          } via_backup,${
            modelChoiceTablesExist(this.store)
              ? '(SELECT chosen FROM web_operation_models b WHERE b.operation_id=p.operation_id)'
              : 'NULL'
          } chosen_model,${
            modelChoiceTablesExist(this.store)
              ? '(SELECT draft_provider FROM web_operation_models b WHERE b.operation_id=p.operation_id)'
              : 'NULL'
          } actual_model,${
            modelChoiceTablesExist(this.store)
              ? '(SELECT price_version FROM web_operation_models b WHERE b.operation_id=p.operation_id)'
              : 'NULL'
          } price_version
        FROM web_publication_items i JOIN web_publications p ON p.operation_id=i.operation_id
        JOIN messages m ON m.id=i.message_id
        LEFT JOIN web_provider_media_assets a ON a.media_id=i.media_id AND i.origin='narrative'
        LEFT JOIN web_provider_footer_assets f ON f.media_id=i.media_id AND i.origin='trial_footer'
        WHERE p.principal_id=? AND p.player_id=? AND p.world_id=? AND p.conversation_id=? AND m.seq<?
          AND NOT EXISTS (SELECT 1 FROM web_character_deletions d WHERE d.character_id=p.character_id)
      UNION ALL
      SELECT m.seq,m.id,m.body,m.created_at,coalesce(b.operation_id,'') operation_id,NULL speaker,m.mentioned_ids_json,'input' origin,NULL ordinal,
          NULL media_id,NULL duration_ms,0 via_backup,NULL chosen_model,NULL actual_model,NULL price_version
        FROM web_turn_bubbles b JOIN messages m ON m.id=b.message_id
        WHERE b.principal_id=? AND b.world_id=? AND b.conversation_id=? AND m.seq<?
          AND NOT EXISTS (SELECT 1 FROM web_operations o WHERE o.input_message_id=m.id)
      ORDER BY seq DESC LIMIT 51`,
      principal.principalId,
      principal.world_id,
      conversationId,
      before ?? Number.MAX_SAFE_INTEGER,
      principal.principalId,
      principal.player_id,
      principal.world_id,
      conversationId,
      before ?? Number.MAX_SAFE_INTEGER,
      principal.principalId,
      principal.world_id,
      conversationId,
      before ?? Number.MAX_SAFE_INTEGER,
    );
    // The character's own broadcast messages of this conversation, merged in by their sequence.
    const broadcast = broadcastHistoryRows(
      this.store,
      { principalId: principal.principalId, worldId: principal.world_id, conversationId },
      before,
    ).map((row) => ({
      seq: row.seq,
      id: row.id,
      body: row.body,
      created_at: row.created_at,
      operation_id: '',
      speaker: null,
      mentioned_ids_json: null,
      origin: 'narrative' as const,
      ordinal: row.ordinal,
      media_id: row.media_id,
      duration_ms: row.duration_ms,
      via_backup: 0,
      chosen_model: null,
      actual_model: null,
      price_version: null,
      broadcast: true,
      image: row.image_id
        ? { imageId: row.image_id, caption: row.caption!, width: row.width!, height: row.height! }
        : null,
    }));
    // 重新开始: the narration line of a reset stands where the reset happened (right before its hidden opening input).
    const beats = chatResetsBetween(
      this.store,
      principal.world_id,
      conversationId,
      before ?? Number.MAX_SAFE_INTEGER,
    ).map((reset) => ({
      seq: reset.seq,
      id: `reset-${reset.seq}`,
      body: this.chatReset.beatText(own!, reset.beat),
      created_at: reset.at,
      operation_id: '',
      speaker: null,
      mentioned_ids_json: null,
      origin: 'narration' as const,
      ordinal: null,
      media_id: null,
      duration_ms: null,
      via_backup: 0,
      chosen_model: null,
      actual_model: null,
      price_version: null,
      broadcast: true,
      image: null,
    }));
    const all = [...rows.map((row) => ({ ...row, broadcast: false, image: null })), ...broadcast, ...beats].sort(
      (a, b) => b.seq - a.seq,
    );
    const page = all.slice(0, 50).reverse();
    // The quote a bubble carries (same conversation; text null = the original is gone) and the player's own rating.
    const pageIds = page.map((row) => row.id);
    const quotes = this.bubbleQuotes(principal, conversationId, pageIds, group);
    const ratings = this.feedback.ratingsOf(principal, pageIds);
    const message = (row: (typeof page)[number], character: string) => ({
      ...providerHistoryMessage(
        {
          ...row,
          billed_model:
            isPlayerModelId(row.chosen_model) && isPlayerModelId(row.actual_model)
              ? billedModelAt(this.store, row.price_version, row.chosen_model, row.actual_model)
              : null,
        },
        conversationId,
        character,
      ),
      // A broadcast message belongs to no operation; a bubble still waiting for its turn has none yet either.
      ...(row.broadcast || row.operation_id === '' ? { operationId: null } : {}),
      ...(row.image ? { image: row.image } : {}),
      ...(quotes.has(row.id) ? { quote: quotes.get(row.id)! } : {}),
      ...(ratings.has(row.id) ? { rating: ratings.get(row.id)! } : {}),
    });
    const rest = {
      before: page.length ? this.cursor(principal.principalId, page[0]!.seq, conversationId) : null,
      hasMore: all.length > 50,
    };
    if (group) {
      const quiet = quietOperations(this.store, principal.world_id, conversationId);
      return {
        characterId: null,
        conversationId,
        messages: page.map((row) => ({
          ...message(row, ''),
          characterId: row.speaker,
          ...(row.mentioned_ids_json ? { mentions: JSON.parse(row.mentioned_ids_json) as string[] } : {}),
          ...(row.speaker && quiet.has(row.operation_id) ? { autoplay: false as const } : {}),
        })),
        events: this.groups.events(
          principal,
          conversationId,
          rest.hasMore ? page[0]!.created_at : 0,
          this.pageEnd(principal, conversationId, before),
        ),
        ...rest,
      };
    }
    return { characterId: own!, conversationId, messages: page.map((row) => message(row, own!)), ...rest };
  }
}

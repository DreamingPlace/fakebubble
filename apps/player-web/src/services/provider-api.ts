import {
  parseModelChoice,
  parsePlan,
  type ModelChoiceInfo,
  type PlayerPlan,
  type PlayerModelId,
} from '../../../../packages/contracts/player-models.ts';
import {
  cocreationPointsOk,
  type CocreationAnswer,
  type CocreationPointsSettings,
} from '../../../../packages/contracts/cocreation-cards.ts';
import {
  parseListedModels,
  parseByokState,
  type ByokModelsResult,
  type ByokReason,
  type ByokSaveResult,
  type ByokState,
  isByokReason,
} from '../../../../packages/contracts/byok.ts';
import { parseBillingPage, type BillingPage } from '../../../../packages/contracts/player-billing.ts';
import {
  parseGroupList,
  parseGroupView,
  type GroupListView,
  type GroupView,
} from '../../../../packages/contracts/web-groups.ts';
import { COCREATION_POOL_THEME_IDS } from '../../../../packages/contracts/cocreation-wordings.ts';
import {
  parseWebProviderBootstrap,
  type WebProviderActions,
  type WebProviderBootstrap,
  type WebProviderCharacterId,
  type WebProviderGroupHistory,
  type WebProviderHistory,
  type WebProviderOperation,
  type WebProviderBubbleSend,
  type WebProviderRate,
  type WebProviderSend,
  type WebProviderTurn,
  type WebProviderSync,
} from '../../../../packages/contracts/web-provider.ts';
import { parseWebPublicCatalog, type WebPublicCatalog } from '../../../../packages/contracts/web-public-catalog.ts';

export class ProviderApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterMs: number | null;
  constructor(status: number, code: string, retryAfterMs: number | null = null) {
    super(code);
    this.name = 'ProviderApiError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

/** What the page knows about the player's account (GET /account). Signed-out pages only learn whether signup is open. */
export type AccountFeatures = {
  /** 删除我的账号 / 清除本设备的体验数据 are available. */
  accountDelete?: true;
  /** The two legal pages are published. */
  legal?: true;
  /** Cloudflare Turnstile is on: the public site key. */
  turnstileSiteKey?: string;
  /** Signup stays open for 7 days after a trial ended. */
  grace?: true;
  /** Signing up gives this many free replies (any character, no time window). */
  signupBonus?: number;
  /** Administrators may read chats under an anonymous code while testing: the one-time banner applies. */
  chatReview?: true;
  /** Group chat is open to this player, or will be once this guest has registered. */
  groupChat?: true;
};
export type AccountTier = {
  kind: 'guest' | 'registered' | 'unlimited' | 'daily_refill' | 'account';
  unlimited: boolean;
  plan?: PlayerPlan;
};
export type AccountInfo =
  | { signupEnabled: boolean; signedIn: false; features?: AccountFeatures }
  | {
      signupEnabled: boolean;
      signedIn: true;
      kind: string;
      hasLogin: boolean;
      emailMasked: string | null;
      nickname: string | null;
      features?: AccountFeatures;
      /** The player closed the one-time review banner (only present while chatReview is on). */
      reviewNoticeClosed?: boolean;
      /** A guest past its trial and inside the grace period: signup is still possible until endsAt (ms). */
      grace?: { endsAt: number };
      /** PLAYER_MODEL_CHOICE_ENABLED and a points account: the model picker state. Absent for everyone else. */
      modelChoice?: ModelChoiceInfo;
      /** The player's own keys (last four characters only) and the current choice. Absent where BYOK is off. */
      byok?: ByokState;
      /** The 玩家编号 of a registered player (8 characters, Crockford base32). */
      playerNumber?: string;
      /** The EFFECTIVE tier from the server (effectiveTier). The page never derives a tier from `kind`. */
      tier?: AccountTier;
    };
/** The bot check: resolves one fresh Turnstile token for an action, or throws a TURNSTILE_* error. Only on the real page. */
export type HumanCheck = (
  siteKey: string,
  action: 'guest' | 'code' | 'login',
  /** Called the moment the widget has been rendered (its challenge frame starts). */
  onRender?: () => void,
  /** Ends the check and takes its widget away: nobody wants its token any more. */
  signal?: AbortSignal,
) => Promise<string>;
const humanAction = (path: string) =>
  path === '/bootstrap'
    ? 'guest'
    : path === '/account/request-code'
      ? 'code'
      : path === '/account/login'
        ? 'login'
        : null;

const TIER_KINDS = ['guest', 'registered', 'unlimited', 'daily_refill', 'account'] as const;
function parseTier(value: unknown): AccountTier | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!(TIER_KINDS as readonly unknown[]).includes(raw.kind) || typeof raw.unlimited !== 'boolean') return undefined;
  const plan = raw.plan === undefined ? undefined : parsePlan(raw.plan);
  return { kind: raw.kind as AccountTier['kind'], unlimited: raw.unlimited, ...(plan ? { plan } : {}) };
}
function parseFeatures(value: unknown): AccountFeatures | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const features: AccountFeatures = {
    ...(raw.accountDelete === true ? { accountDelete: true as const } : {}),
    ...(raw.legal === true ? { legal: true as const } : {}),
    ...(raw.grace === true ? { grace: true as const } : {}),
    ...(raw.chatReview === true ? { chatReview: true as const } : {}),
    ...(raw.groupChat === true ? { groupChat: true as const } : {}),
    ...(Number.isSafeInteger(raw.signupBonus) && (raw.signupBonus as number) > 0 && (raw.signupBonus as number) <= 1000
      ? { signupBonus: raw.signupBonus as number }
      : {}),
    ...(typeof raw.turnstileSiteKey === 'string' && /^[0-9A-Za-z_-]{1,64}$/.test(raw.turnstileSiteKey)
      ? { turnstileSiteKey: raw.turnstileSiteKey }
      : {}),
  };
  return Object.keys(features).length ? features : undefined;
}
export type EmailPurpose = 'signup' | 'reset';
export type CodeChallenge = { challengeId: string; expiresAt: number; resendAfterMs: number };

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
  return value as Record<string, unknown>;
};
const operation = (value: unknown): WebProviderOperation => {
  const row = record(value);
  if (
    typeof row.operationId !== 'string' ||
    typeof row.requestId !== 'string' ||
    typeof row.conversationId !== 'string' ||
    typeof row.status !== 'string'
  )
    throw new ProviderApiError(0, 'PROTOCOL_INVALID');
  return row as unknown as WebProviderOperation;
};

const turnOf = (value: unknown): WebProviderTurn => {
  const row = record(value);
  if (
    !['idle', 'collecting', 'replying', 'refused'].includes(row.state as string) ||
    !Number.isSafeInteger(row.pending) ||
    (row.dueAt !== null && !Number.isSafeInteger(row.dueAt))
  )
    throw new ProviderApiError(0, 'PROTOCOL_INVALID');
  return row as unknown as WebProviderTurn;
};

/** a boolean hint (no id, no content) that a session was made on this device, so a returning visitor starts no early challenge. */
const SESSION_SEEN = 'fakebubble.session-seen.v1';

/** Same-origin, cookie-authenticated provider-local transport; CSRF stays in memory only. */
export class ProviderApi implements WebProviderActions {
  private csrf = '';
  private readonly fetcher: typeof fetch;
  private human: HumanCheck | null = null;
  private siteKey: string | null = null;
  private warm: (() => void) | null = null;
  /** The check that was started before the server asked for it. */
  private early: { token: Promise<string>; stop: AbortController } | null = null;
  /** An early check is of use to the page's first bootstrap only; once that one has its own check, or is over, none is started. */
  private earlyWanted = true;
  constructor(fetcher: typeof fetch = (input, init) => fetch(input, init)) {
    this.fetcher = fetcher;
  }
  /** Turnstile (only when the server asks for it): the page installs the widget-backed check once. */
  setHumanCheck(check: HumanCheck | null) {
    this.human = check;
  }
  /**
   * the public site key (from the public catalog). The check does not need a separate /account read, Cloudflare's script
   * loads right away, and for a visitor who has not had a session on this device the invisible challenge starts NOW (a new guest will
   * be refused without a token, so the token is wanted anyway) instead of after the bootstrap's refusal comes back. A returning
   * visitor (a session was made here before) does not start one: their cookie normally makes it unnecessary. The token is only ever
   * sent when the server has answered TURNSTILE_REQUIRED, exactly as before: nothing is created, and nothing that costs money runs.
   */
  primeHuman(siteKey: string): Promise<void> {
    if (!/^[0-9A-Za-z_-]{1,64}$/.test(siteKey)) return Promise.resolve();
    this.siteKey ??= siteKey;
    this.warm?.();
    if (!this.human || this.early || !this.earlyWanted || this.sessionSeen()) return Promise.resolve();
    const human = this.human;
    // Resolves when the widget has been rendered (or the check already failed), so the page can let it start before heavy drawing.
    return new Promise<void>((started) => {
      const stop = new AbortController();
      const token = human(siteKey, 'guest', started, stop.signal);
      this.early = { token, stop };
      token.catch(() => started()); // a failure is reported when (and only if) the token is needed
    });
  }
  /** What the page installs to start loading Cloudflare's script early (the widget module's own loader). */
  setHumanWarmup(warm: (() => void) | null) {
    this.warm = warm;
  }
  private sessionSeen(): boolean {
    try {
      return globalThis.localStorage?.getItem(SESSION_SEEN) === '1';
    } catch {
      return false;
    }
  }
  /**
   * With Turnstile on, the server answers a new guest, a code request and a login without a token with
   * TURNSTILE_REQUIRED. The page then gets a token (no click in the normal case) and repeats the SAME request once.
   * `limitMs` holds for each of its requests (the site key's too), never for the check.
   */
  private async request(path: string, init: RequestInit = {}, csrf = this.csrf, limitMs?: number): Promise<unknown> {
    try {
      return await this.send(path, init, csrf, limitMs);
    } catch (error) {
      const action = humanAction(path);
      if (!(error instanceof ProviderApiError) || error.code !== 'TURNSTILE_REQUIRED' || !action || !this.human)
        throw error;
      // (a failure of this read is the connection's, not the check's)
      const siteKey = (this.siteKey ??= (await this.account(limitMs)).features?.turnstileSiteKey ?? null);
      if (!siteKey) throw error;
      let token: string;
      try {
        // a token the page already started for this very request (a new guest) is used once; otherwise a fresh check runs.
        const early = action === 'guest' ? this.early : null;
        if (action === 'guest') this.earlyWanted = false;
        // (a failed early check is NOT repeated here: the player's 重试 starts a fresh one, so a failure is never waited for twice)
        token = early ? await early.token : await this.human(siteKey, action);
      } catch (failure) {
        // the widget's own reason has its own message
        if (failure instanceof ProviderApiError && failure.code.startsWith('TURNSTILE_')) throw failure;
        throw new ProviderApiError(0, 'TURNSTILE_FAILED');
      }
      return this.send(path, init, csrf, limitMs, token);
    }
  }
  /** With `limitMs`, an answer that has not come by then, its body included, is given up as REQUEST_TIMEOUT. */
  private async send(
    path: string,
    init: RequestInit,
    csrf: string,
    limitMs?: number,
    humanToken?: string,
  ): Promise<unknown> {
    if (limitMs === undefined) return this.exchange(path, init, csrf, humanToken);
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), limitMs);
    try {
      return await this.exchange(path, { ...init, signal: stop.signal }, csrf, humanToken);
    } catch (error) {
      throw stop.signal.aborted ? new ProviderApiError(0, 'REQUEST_TIMEOUT') : error;
    } finally {
      clearTimeout(timer);
    }
  }
  private async exchange(path: string, init: RequestInit, csrf: string, humanToken?: string): Promise<unknown> {
    const response = await this.fetcher(`/api/web/provider${path}`, {
      ...init,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        ...(init.body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf } : {}),
        ...(humanToken ? { 'X-Turnstile-Token': humanToken } : {}),
      },
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      throw new ProviderApiError(response.status, 'PROTOCOL_INVALID');
    }
    if (!response.ok) {
      const failure = record(payload).error as Record<string, unknown> | undefined;
      const code = failure?.code;
      const retryAfter = failure?.retryAfterMs;
      throw new ProviderApiError(
        response.status,
        typeof code === 'string' ? code : 'INTERNAL_ERROR',
        typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? retryAfter : null,
      );
    }
    return payload;
  }
  /**
   * the public catalog (GET /catalog): the home cards before any session. It carries no cookie of its own and no CSRF token,
   * never reads a session and never writes; it is the only call the first paint makes. A short time limit: the page does not wait
   * for it, so a slow answer just means the skeleton stays a little longer.
   */
  async publicCatalog(timeoutMs = 8000): Promise<WebPublicCatalog> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetcher(`/api/web/provider/catalog`, { signal: controller.signal });
      if (!response.ok) throw new ProviderApiError(response.status, 'CATALOG_UNAVAILABLE');
      try {
        return parseWebPublicCatalog(await response.json());
      } catch {
        throw new ProviderApiError(response.status, 'PROTOCOL_INVALID');
      }
    } finally {
      clearTimeout(timer);
    }
  }
  async bootstrap(limitMs?: number): Promise<WebProviderBootstrap> {
    let view: WebProviderBootstrap;
    try {
      view = parseWebProviderBootstrap(await this.request('/bootstrap', {}, this.csrf, limitMs));
    } finally {
      // Its token is spent or not needed: the next attempt (重试) makes a widget and a token of its own.
      this.earlyWanted = false;
      this.early?.stop.abort();
      this.early = null;
    }
    this.csrf = view.csrf;
    try {
      globalThis.localStorage?.setItem(SESSION_SEEN, '1');
    } catch {
      /* private mode: the page simply starts the check after the refusal, as before */
    }
    return view;
  }
  /** A signed-in player's code adds an ENTITLEMENT: no new session, no receipt. Idempotent on requestId. */
  async redeemInvite(input: { requestId: string; code: string }) {
    const raw = record(await this.request('/invites/redeem', { method: 'POST', body: JSON.stringify(input) }));
    if (!raw.entitlement || typeof raw.entitlement !== 'object' || typeof raw.duplicate !== 'boolean')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return { entitlement: parsePlan(raw.entitlement), duplicate: raw.duplicate };
  }
  /** A player's ideas for one official character; idempotent on requestId, so an uncertain send is retried as is. */
  async submitCocreation(input: { characterId: string; requestId: string; answers: CocreationAnswer[] }) {
    const value = record(
      await this.request('/cocreation/submit', {
        method: 'POST',
        body: JSON.stringify({ characterId: input.characterId, requestId: input.requestId, answers: input.answers }),
      }),
    );
    if (
      typeof value.submissionId !== 'string' ||
      !Number.isSafeInteger(value.answered) ||
      typeof value.duplicate !== 'boolean'
    )
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return {
      submissionId: value.submissionId,
      answered: value.answered as number,
      duplicate: value.duplicate,
      ...(Number.isSafeInteger(value.earned) ? { earned: value.earned as number } : {}),
    };
  }
  /** 给制作组的留言条. Never rewarded. Idempotent on requestId. */
  async submitMemo(input: { requestId: string; text: string }) {
    return this.noteResult(
      await this.request('/cocreation/memo', {
        method: 'POST',
        body: JSON.stringify({ requestId: input.requestId, text: input.text }),
      }),
    );
  }
  /** The story between two characters. Idempotent on requestId. */
  async submitPair(input: { requestId: string; characterId: string; partnerId: string; text: string }) {
    return this.noteResult(
      await this.request('/cocreation/pair', {
        method: 'POST',
        body: JSON.stringify({
          requestId: input.requestId,
          characterId: input.characterId,
          partnerId: input.partnerId,
          text: input.text,
        }),
      }),
    );
  }
  /** Two to eight characters, a pair's whole-star ratings and reason, the story. Idempotent on requestId. */
  async submitRelation(input: {
    requestId: string;
    characterIds: string[];
    ratings: { from: string; to: string; stars: number }[] | null;
    reason: string | null;
    text: string;
  }) {
    return this.noteResult(
      await this.request('/cocreation/relation', {
        method: 'POST',
        body: JSON.stringify({
          requestId: input.requestId,
          characterIds: input.characterIds,
          ratings: input.ratings,
          reason: input.reason,
          text: input.text,
        }),
      }),
    );
  }
  /** The ENABLED wordings of one character per theme (text only); the sheet picks one per theme at random. */
  async cocreationWordings(characterId: string): Promise<{ themes: Record<string, string[]> }> {
    const value = record(
      await this.request('/cocreation/wordings', { method: 'POST', body: JSON.stringify({ characterId }) }),
    );
    const themes = record(value.themes);
    const out: Record<string, string[]> = {};
    for (const id of COCREATION_POOL_THEME_IDS) {
      const list = themes[id];
      if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string'))
        throw new ProviderApiError(0, 'PROTOCOL_INVALID');
      out[id] = list as string[];
    }
    return { themes: out };
  }
  /** The world background of the latest saved cast draft (plain text), or null. Feeds the relation story's side pane only. */
  async worldBackground(): Promise<{ background: string | null }> {
    const value = record(await this.request('/cocreation/world', { method: 'POST', body: JSON.stringify({}) }));
    if (value.background !== null && typeof value.background !== 'string')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return { background: value.background };
  }
  /** The PUBLISHED world background (read only) and how many suggestions are left today. */
  async worldbgState(): Promise<{ background: string | null; remaining: number; limit: number }> {
    const value = record(await this.request('/cocreation/worldbg-state', { method: 'POST', body: JSON.stringify({}) }));
    if (
      (value.background !== null && typeof value.background !== 'string') ||
      !Number.isSafeInteger(value.remaining) ||
      !Number.isSafeInteger(value.limit)
    )
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return {
      background: value.background as string | null,
      remaining: value.remaining as number,
      limit: value.limit as number,
    };
  }
  /** One suggestion for the world background. Idempotent on requestId; pays nothing (points come with an adoption). */
  async submitWorldbg(input: { requestId: string; text: string }): Promise<{ duplicate: boolean; remaining: number }> {
    const value = record(
      await this.request('/cocreation/worldbg', {
        method: 'POST',
        body: JSON.stringify({ requestId: input.requestId, text: input.text }),
      }),
    );
    if (typeof value.duplicate !== 'boolean' || !Number.isSafeInteger(value.remaining))
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return { duplicate: value.duplicate, remaining: value.remaining as number };
  }
  private noteResult(raw: unknown) {
    const value = record(raw);
    if (typeof value.submissionId !== 'string' || typeof value.duplicate !== 'boolean')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return {
      submissionId: value.submissionId,
      duplicate: value.duplicate,
      ...(Number.isSafeInteger(value.earned) ? { earned: value.earned as number } : {}),
    };
  }
  /** The live numbers of points for notes (the 获得点数 sheet). */
  async cocreationRewards(): Promise<CocreationPointsSettings> {
    const value = record(await this.request('/cocreation/rewards', { method: 'POST', body: JSON.stringify({}) }));
    if (!cocreationPointsOk(value)) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return { notePoints: value.notePoints, dailyCap: value.dailyCap, adoptPoints: value.adoptPoints };
  }
  /** Which cards has this player already answered today for this character (one per card per UTC day)? */
  async cocreationToday(characterId: string): Promise<{ cardIds: string[] }> {
    const value = record(
      await this.request('/cocreation/today', { method: 'POST', body: JSON.stringify({ characterId }) }),
    );
    if (!Array.isArray(value.cardIds) || !value.cardIds.every((id) => typeof id === 'string'))
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return { cardIds: value.cardIds as string[] };
  }
  /** This player's groups, oldest first. Asked only where the account's features have `groupChat`: anywhere else it is NOT_FOUND. */
  async groups(): Promise<GroupListView> {
    const list = parseGroupList(await this.request('/groups'));
    if (!list) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return list;
  }
  /** Idempotent on requestId, so an uncertain create is repeated as is. The server names a group that comes without a name. */
  async createGroup(input: { requestId: string; characterIds: string[] }): Promise<GroupView> {
    return this.groupOf(await this.request('/groups', { method: 'POST', body: JSON.stringify(input) }));
  }
  async renameGroup(groupId: string, name: string): Promise<GroupView> {
    return this.changeGroup(groupId, 'rename', { name });
  }
  async addGroupMember(groupId: string, characterId: string): Promise<GroupView> {
    return this.changeGroup(groupId, 'add-member', { characterId });
  }
  async removeGroupMember(groupId: string, characterId: string): Promise<GroupView> {
    return this.changeGroup(groupId, 'remove-member', { characterId });
  }
  /** Stores one bubble of a group, with whom it mentions. One turn answers the whole batch, one member after another. */
  async sendGroupBubble(input: {
    requestId: string;
    groupId: string;
    text: string;
    mentions?: readonly string[];
    quoteMessageId?: string | null;
  }) {
    return this.bubbleReceipt(
      await this.request(`/groups/${encodeURIComponent(input.groupId)}/bubbles`, {
        method: 'POST',
        body: JSON.stringify({
          requestId: input.requestId,
          text: input.text,
          ...(input.mentions?.length ? { mentions: input.mentions } : {}),
          ...(input.quoteMessageId ? { quoteMessageId: input.quoteMessageId } : {}),
        }),
      }),
    );
  }
  /** `characterId`: the member who is replying, or about to. */
  async groupTurn(groupId: string): Promise<WebProviderTurn & { characterId: string | null }> {
    const value = await this.request(`/groups/${encodeURIComponent(groupId)}/turn`);
    const speaker = record(value).characterId;
    return { ...turnOf(value), characterId: typeof speaker === 'string' ? speaker : null };
  }
  /** The latest page of a group's messages and of what happened between them. */
  async groupHistory(groupId: string): Promise<WebProviderGroupHistory> {
    const page = record(await this.request(`/conversations/${encodeURIComponent(groupId)}/history`));
    if (page.characterId !== null || !Array.isArray(page.messages) || !Array.isArray(page.events))
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return page as unknown as WebProviderGroupHistory;
  }
  async deleteGroup(groupId: string) {
    const value = record(
      await this.request(`/groups/${encodeURIComponent(groupId)}/delete`, { method: 'POST', body: '{}' }),
    );
    if (value.deleted !== true) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
  }
  private async changeGroup(groupId: string, action: 'rename' | 'add-member' | 'remove-member', body: object) {
    return this.groupOf(
      await this.request(`/groups/${encodeURIComponent(groupId)}/${action}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    );
  }
  private groupOf(raw: unknown): GroupView {
    const group = parseGroupView(record(raw).group);
    if (!group) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return group;
  }
  /** 消费记录: one page (50 rows, newest first, last 90 days) of this player's own spending. */
  async billing(page: number): Promise<BillingPage> {
    const tzOffsetMinutes = -new Date().getTimezoneOffset();
    const parsed = parseBillingPage(
      await this.request('/billing/history', { method: 'POST', body: JSON.stringify({ page, tzOffsetMinutes }) }),
    );
    if (!parsed) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return parsed;
  }
  /** Signup / reset step 1: ask for the emailed code. The answer is the same for registered and unknown addresses. */
  async requestEmailCode(input: { purpose: EmailPurpose; email: string }): Promise<CodeChallenge> {
    const value = record(await this.request('/account/request-code', { method: 'POST', body: JSON.stringify(input) }));
    if (
      typeof value.challengeId !== 'string' ||
      !Number.isSafeInteger(value.expiresAt) ||
      !Number.isSafeInteger(value.resendAfterMs)
    )
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return value as unknown as CodeChallenge;
  }
  async verifyEmailCode(input: { challengeId: string; code: string }) {
    await this.request('/account/verify-code', { method: 'POST', body: JSON.stringify(input) });
  }
  /** Step 3 for a guest (注册): password + nickname after a verified code. */
  async finishAccount(input: {
    purpose: 'signup';
    challengeId: string;
    password: string;
    nickname: string;
    /** The signup sheet's 我已年满 18 周岁 tick (LEGAL_PAGES_ENABLED); sent for a signup only, never stored. */
    adult?: boolean;
  }) {
    const value = record(
      await this.request(`/account/${input.purpose}`, {
        method: 'POST',
        body: JSON.stringify({
          challengeId: input.challengeId,
          password: input.password,
          nickname: input.nickname,
          ...(input.adult === undefined ? {} : { adult: input.adult }),
        }),
      }),
    );
    if (typeof value.nickname !== 'string' || typeof value.emailMasked !== 'string')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return {
      nickname: value.nickname,
      emailMasked: value.emailMasked,
      ...(Number.isSafeInteger(value.bonus) ? { bonus: value.bonus as number } : {}),
    };
  }
  /** A new session for that login's principal. Other sessions are untouched. */
  async login(input: { email: string; password: string }) {
    const value = record(await this.request('/account/login', { method: 'POST', body: JSON.stringify(input) }));
    if (typeof value.csrf !== 'string') throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    this.csrf = value.csrf;
  }
  async resetPassword(input: { challengeId: string; password: string }) {
    const value = record(await this.request('/account/reset', { method: 'POST', body: JSON.stringify(input) }));
    if (typeof value.csrf !== 'string') throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    this.csrf = value.csrf;
  }
  async changePassword(input: { current: string; next: string; logoutOthers: boolean }) {
    await this.request('/account/password', { method: 'POST', body: JSON.stringify(input) });
  }
  async setNickname(nickname: string) {
    await this.request('/account/nickname', { method: 'POST', body: JSON.stringify({ nickname }) });
  }
  /** 删除我的账号 (password + the word 删除) or, for a guest without a login, 清除本设备的体验数据 (password '', word 清除). */
  async deleteAccount(input: { password: string; confirm: string }) {
    const value = record(await this.request('/account/delete', { method: 'POST', body: JSON.stringify(input) }));
    if (value.deleted !== true) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    this.csrf = '';
  }
  /** The × on the one-time review banner; remembered for this player on the server. */
  async closeReviewNotice() {
    await this.request('/account/review-notice-close', { method: 'POST', body: '{}' });
  }
  /** 选择写回复的模型. Affects the next message only; answers with the picker state (new price, balance). */
  async setModel(model: PlayerModelId): Promise<ModelChoiceInfo> {
    const value = record(await this.request('/account/model', { method: 'POST', body: JSON.stringify({ model }) }));
    const choice = parseModelChoice(value.modelChoice);
    if (!choice) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return choice;
  }
  /** Test a key (the provider lists its models) and save it when it works. The key goes in this one request body and is not kept by the page. */
  async byokSave(provider: string, key: string): Promise<{ result: ByokSaved; byok: ByokState }> {
    const requestId = globalThis.crypto.randomUUID();
    const value = record(
      await this.request('/account/byok-save', { method: 'POST', body: JSON.stringify({ requestId, provider, key }) }),
    );
    return this.byokAnswer(value, parseByokSaveResult(value.result));
  }
  /** 刷新: the models the saved key lists now (read from the provider with the key; nothing of the list is stored). */
  async byokModels(keyId: string): Promise<{ result: ByokModelsResult; byok: ByokState }> {
    const value = record(
      await this.request('/account/byok-models', { method: 'POST', body: JSON.stringify({ keyId }) }),
    );
    return this.byokAnswer(value, parseListedModelsResult(value.result));
  }
  async byokRemove(keyId: string): Promise<ByokState> {
    const value = record(
      await this.request('/account/byok-remove', { method: 'POST', body: JSON.stringify({ keyId }) }),
    );
    return this.byokAnswer(value, null).byok;
  }
  /** Choose the model replies are written with. The provider is asked first: only a model the key lists now is accepted. */
  async byokSelect(keyId: string, model: string) {
    const value = record(
      await this.request('/account/byok-select', { method: 'POST', body: JSON.stringify({ keyId, model }) }),
    );
    const choice = parseModelChoice(value.modelChoice);
    const raw = record(value.result);
    const result: { ok: true } | { ok: false; reason: ByokReason | 'unusable' } =
      raw.ok === true ? { ok: true } : { ok: false, reason: isByokReason(raw.reason) ? raw.reason : 'unusable' };
    return { ...this.byokAnswer(value, result), ...(choice ? { modelChoice: choice } : {}) };
  }
  private byokAnswer<R>(value: Record<string, unknown>, result: R) {
    const byok = parseByokState(value.byok);
    if (!byok) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return { result: result as R, byok };
  }
  async logoutOthers() {
    await this.request('/account/logout-others', { method: 'POST', body: '{}' });
  }
  async logout() {
    await this.request('/account/logout', { method: 'POST', body: '{}' });
  }
  /** Only the browser forgets its cookie (nothing is revoked): the next visit starts from the first page. */
  async abandonSession() {
    await this.request('/account/signed-out', { method: 'POST', body: '{}' });
  }
  async account(limitMs?: number): Promise<AccountInfo> {
    const value = record(await this.request('/account', {}, this.csrf, limitMs));
    if (typeof value.signupEnabled !== 'boolean' || typeof value.signedIn !== 'boolean')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    const features = parseFeatures(value.features);
    if (!value.signedIn)
      return { signupEnabled: value.signupEnabled, signedIn: false, ...(features ? { features } : {}) };
    if (typeof value.hasLogin !== 'boolean' || typeof value.kind !== 'string')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return {
      signupEnabled: value.signupEnabled,
      signedIn: true,
      kind: value.kind,
      hasLogin: value.hasLogin,
      emailMasked: typeof value.emailMasked === 'string' ? value.emailMasked : null,
      nickname: typeof value.nickname === 'string' ? value.nickname : null,
      ...(features ? { features } : {}),
      ...(typeof value.reviewNoticeClosed === 'boolean' ? { reviewNoticeClosed: value.reviewNoticeClosed } : {}),
      ...(parseModelChoice(value.modelChoice) ? { modelChoice: parseModelChoice(value.modelChoice)! } : {}),
      ...(parseByokState(value.byok) ? { byok: parseByokState(value.byok)! } : {}),
      ...(parseTier(value.tier) ? { tier: parseTier(value.tier)! } : {}),
      ...(typeof value.playerNumber === 'string' && /^[0-9A-HJKMNP-TV-Z]{8}$/.test(value.playerNumber)
        ? { playerNumber: value.playerNumber }
        : {}),
      ...(value.grace &&
      typeof value.grace === 'object' &&
      Number.isSafeInteger((value.grace as { endsAt?: unknown }).endsAt)
        ? { grace: { endsAt: (value.grace as { endsAt: number }).endsAt } }
        : {}),
    };
  }
  async byRequest(requestId: string) {
    return operation(await this.request(`/operations/by-request/${encodeURIComponent(requestId)}`));
  }
  async operation(operationId: string) {
    return operation(await this.request(`/operations/${encodeURIComponent(operationId)}`));
  }
  async waitForOperation(
    initial: WebProviderOperation,
    wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    let current = initial;
    for (let count = 0; !['published', 'failed', 'cancelled', 'unknown'].includes(current.status); count++) {
      await wait(count < 20 ? 500 : 1500);
      current = await this.operation(current.operationId);
    }
    return current;
  }
  async submit(input: WebProviderSend) {
    const receipt = record(
      await this.request(`/characters/${encodeURIComponent(input.characterId)}/operations`, {
        method: 'POST',
        body: JSON.stringify({ requestId: input.requestId, text: input.text, delivery: input.delivery }),
      }),
    );
    return { operation: operation(receipt.operation), duplicate: receipt.duplicate === true };
  }
  /** Stores one bubble. The reply is a turn that answers the whole batch once the player has been quiet (or at five). */
  async sendBubble(input: WebProviderBubbleSend) {
    return this.bubbleReceipt(
      await this.request(`/characters/${encodeURIComponent(input.characterId)}/bubbles`, {
        method: 'POST',
        body: JSON.stringify({
          requestId: input.requestId,
          text: input.text,
          ...(input.quoteMessageId ? { quoteMessageId: input.quoteMessageId } : {}),
        }),
      }),
    );
  }
  private bubbleReceipt(value: unknown) {
    const receipt = record(value);
    if (typeof receipt.messageId !== 'string' || typeof receipt.conversationId !== 'string')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return {
      messageId: receipt.messageId,
      conversationId: receipt.conversationId,
      duplicate: receipt.duplicate === true,
      turn: turnOf(receipt.turn),
    };
  }
  async reset(input: { requestId: string; characterId: WebProviderCharacterId }) {
    const receipt = record(
      await this.request(`/characters/${encodeURIComponent(input.characterId)}/reset`, {
        method: 'POST',
        body: JSON.stringify({ requestId: input.requestId }),
      }),
    );
    const reset = record(receipt.reset);
    if (!Number.isSafeInteger(reset.at) || !Number.isSafeInteger(reset.availableAt) || typeof reset.text !== 'string')
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return {
      operation: operation(receipt.operation),
      reset: { at: reset.at as number, availableAt: reset.availableAt as number, text: reset.text },
      duplicate: receipt.duplicate === true,
    };
  }
  async turn(characterId: WebProviderCharacterId) {
    return turnOf(await this.request(`/characters/${encodeURIComponent(characterId)}/turn`));
  }
  /** 👍 / 👎 as a desired state; `none` removes the rating. */
  async rate(input: WebProviderRate) {
    const answer = record(
      await this.request('/ratings', {
        method: 'POST',
        body: JSON.stringify({
          requestId: input.requestId,
          conversationId: input.conversationId,
          messageId: input.messageId,
          rating: input.rating,
          ...(input.target ? { target: input.target } : {}),
        }),
      }),
    );
    const rating: 'up' | 'down' | null = answer.rating === 'up' || answer.rating === 'down' ? answer.rating : null;
    if (answer.rating !== null && rating === null) throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    const target: 'voice' | 'content' | null =
      answer.target === 'voice' || answer.target === 'content' ? answer.target : null;
    return { rating, target };
  }
  /**
   * a link to one of the character's voice messages. One request id per sheet opening makes a repeat answer the same link;
   * the answer is the token alone (the page builds the address from it).
   */
  async share(input: { requestId: string; conversationId: string; messageId: string }) {
    const answer = record(
      await this.request('/shares', {
        method: 'POST',
        body: JSON.stringify({
          requestId: input.requestId,
          conversationId: input.conversationId,
          messageId: input.messageId,
        }),
      }),
    );
    if (typeof answer.token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(answer.token))
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return { token: answer.token };
  }
  async history(input: { characterId: WebProviderCharacterId; conversationId: string; before: string | null }) {
    const page = record(
      await this.request(
        `/conversations/${encodeURIComponent(input.conversationId)}/history${
          input.before ? `?before=${encodeURIComponent(input.before)}` : ''
        }`,
      ),
    );
    if (page.characterId !== input.characterId || !Array.isArray(page.messages))
      throw new ProviderApiError(0, 'PROTOCOL_INVALID');
    return page as unknown as WebProviderHistory;
  }
  async sync(input: { cursor: string | null }) {
    return record(
      await this.request(`/sync${input.cursor ? `?cursor=${encodeURIComponent(input.cursor)}` : ''}`),
    ) as unknown as WebProviderSync;
  }
  eventUrl(cursor: string) {
    return `/api/web/provider/events?cursor=${encodeURIComponent(cursor)}`;
  }
  async audio(input: {
    characterId: WebProviderCharacterId;
    conversationId: string;
    messageId: string;
    mediaId: string;
  }) {
    const response = await this.fetcher(
      `/api/web/provider/conversations/${encodeURIComponent(input.conversationId)}` +
        `/messages/${encodeURIComponent(input.messageId)}/audio/${encodeURIComponent(input.mediaId)}`,
      { credentials: 'same-origin', cache: 'no-store' },
    );
    if (!response.ok) throw new ProviderApiError(response.status, 'AUDIO_UNAVAILABLE');
    return new Uint8Array(await response.arrayBuffer());
  }
}

/** The page needs the id of the key that was saved and the models its test listed; the full view arrives with the state. */
export type ByokSaved =
  | { ok: true; keyId: string; models: { id: string; name: string }[] }
  | Extract<ByokSaveResult, { ok: false }>;
function parseByokSaveResult(value: unknown): ByokSaved {
  const raw = value as Record<string, unknown> | null;
  const key = raw?.key as Record<string, unknown> | undefined;
  if (raw && raw.ok === true && typeof key?.id === 'string')
    return { ok: true, keyId: key.id, models: parseListedModels(raw.models) };
  const reason = raw?.reason;
  if (isByokReason(reason) || reason === 'unusable' || reason === 'no_models')
    return { ok: false, reason: reason as never };
  throw new ProviderApiError(0, 'PROTOCOL_INVALID');
}
function parseListedModelsResult(value: unknown): ByokModelsResult {
  const raw = value as Record<string, unknown> | null;
  if (raw && raw.ok === true)
    return {
      ok: true,
      models: parseListedModels(raw.models),
      selected: typeof raw.selected === 'string' ? raw.selected : null,
    };
  const reason = raw?.reason;
  if (isByokReason(reason) || reason === 'unusable') return { ok: false, reason: reason as never };
  throw new ProviderApiError(0, 'PROTOCOL_INVALID');
}

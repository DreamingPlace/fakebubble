import { metricsEnabled } from '../admission/web-stage-metrics.ts';
import { readAdminView, saveModelSettings, type ModelFlags } from '../admission/web-model-settings.ts';
import { parseReviewModelSave } from '../../../packages/contracts/review-model.ts';
import { readReviewModelView, saveReviewModel } from '../admission/web-review-model.ts';
import { parseModelSave } from '../../../packages/contracts/model-settings.ts';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { ADMIN_IDLE_MS, WebInviteAdmin } from '../invites/web-invite-admin.ts';
import { normalizeEmail } from '../identity/email-address.ts';
import { adminPasswords, validateAdminPassword, validateAdminLoginPassword } from './web-admin-password.ts';

import {
  ADMIN_INVITE_PERMISSIONS,
  ADMIN_PERMISSION_LIMIT,
  hasModelsPermission,
  isAdminPermission,
  normalizePermissions,
  type AdminPermission,
} from '../../../packages/contracts/web-admin-permissions.ts';
export { type AdminPermission } from '../../../packages/contracts/web-admin-permissions.ts';
export const ADMIN_PERMISSIONS = ADMIN_INVITE_PERMISSIONS;
export type AdminMember = {
  id: string;
  role: 'owner' | 'admin';
  label: string;
  email: string | null;
  createdAt: number;
  permissions: AdminPermission[];
};
type MemberRow = {
  id: string;
  role: 'owner' | 'admin';
  label: string;
  email: string | null;
  password_hash: string | null;
  credential_version: number;
  created_at: number;
  permissions_json: string;
};
type Challenge = {
  id: string;
  member_id: string;
  purpose: 'bind' | 'reset';
  email: string;
  code_hash: string;
  credential_version: number;
  expires_at: number;
  attempts: number;
  consumed_at: number | null;
};
export interface AdminMailer {
  send(message: { id: string; to: string; purpose: 'bind' | 'reset'; code: string; expiresAt: number }): Promise<void>;
  waitUntil?(task: Promise<void>): void;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const publicMember = (row: MemberRow): AdminMember => ({
  id: row.id,
  role: row.role,
  label: row.label,
  email: row.email,
  createdAt: row.created_at,
  permissions: JSON.parse(row.permissions_json) as AdminPermission[],
});
function permissions(value: unknown): AdminPermission[] {
  ensure(
    Array.isArray(value) &&
      value.length <= ADMIN_PERMISSION_LIMIT &&
      value.every(isAdminPermission) &&
      new Set(value).size === value.length,
    'INVALID_REQUEST',
  );
  return [...value].sort() as AdminPermission[];
}
/** A saved set always includes what each permission needs (共生项); the stored and audited value is the normalized one. */
function grantedPermissions(value: unknown): AdminPermission[] {
  const normalized = normalizePermissions(permissions(value));
  ensure(normalized.length <= ADMIN_PERMISSION_LIMIT, 'INVALID_REQUEST');
  return normalized;
}
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const emailAddress = (value: unknown) => normalizeEmail(value, 'ADMIN_EMAIL_INVALID');

type Percentiles = { samples: number; p50Ms: number | null; p95Ms: number | null };
/** DeepSeek prompt-cache usage of the day's successful text calls; ratio is hit / (hit + miss), null without data. */
type CacheUsage = { calls: number; hitTokens: number; missTokens: number; hitRatio: number | null };
/** Memory-embedding calls of the day (web_embed_metrics, schema 116): counters only, no content and no scope. */
type EmbeddingDay = {
  calls: number;
  texts: number;
  failures: number;
  unknowns: number;
  queryFallbacks: number;
  queryTimeouts: number;
};
const noEmbedding = (): EmbeddingDay => ({
  calls: 0,
  texts: 0,
  failures: 0,
  unknowns: 0,
  queryFallbacks: 0,
  queryTimeouts: 0,
});
export interface StageLatencyDay {
  day: string;
  operations: number;
  textQueueWait: Percentiles;
  audioQueueWait: Percentiles;
  textStage: Percentiles;
  audioStage: Percentiles;
  rateLimitRetries: number;
  fallbacks: number;
  // Reviewed operations whose review rewrote the draft (review_changed): samples exclude operations with no value.
  review: { samples: number; changed: number; rate: number | null };
  // Replies delivered with their invalid topics / factOps dropped (no memory stored for that turn); schema 120.
  memoryDropped: { topics: number; facts: number };
  cache: { draft: CacheUsage; review: CacheUsage };
  embedding: EmbeddingDay;
}
const reviewRate = (values: (number | null)[]) => {
  const known = values.filter((v): v is number => v !== null);
  const changed = known.reduce((n, v) => n + v, 0);
  return { samples: known.length, changed, rate: known.length ? changed / known.length : null };
};

/** Provider-only durable administrator identity. Players never enter this account namespace. */
export class WebAccountAdmin extends WebInviteAdmin {
  private readonly db: BusinessStore;
  private readonly time: Clock;
  private readonly site: string;
  private readonly bytes: (size: number) => Buffer;
  private readonly id: () => string;
  private readonly passwords: typeof adminPasswords;
  private readonly mail: AdminMailer | undefined;
  private readonly chatReview: boolean;
  private hashing = false;
  constructor(
    store: BusinessStore,
    clock: Clock,
    origin: string,
    options: {
      mailer?: AdminMailer;
      passwords?: typeof adminPasswords;
      random?: (size: number) => Buffer;
      nextId?: () => string;
      /** What GET /admin/session tells the page about the chat review switch (absent while it is off). */
      features?: { chatReview?: boolean };
    } = {},
  ) {
    super(store, clock, origin, options.random, options.nextId);
    this.db = store;
    this.time = clock;
    this.site = origin;
    this.bytes = options.random ?? randomBytes;
    this.id = options.nextId ?? randomUUID;
    this.passwords = options.passwords ?? adminPasswords;
    this.mail = options.mailer;
    this.chatReview = options.features?.chatReview === true;
  }
  private at() {
    const now = this.time.now();
    ensure(Number.isSafeInteger(now) && now >= 0, 'INVALID_TIME');
    return now;
  }
  private audit(actor: string | null, action: string, target: string) {
    this.db.run(
      'INSERT INTO web_admin_audit(actor_id,action,target_id,created_at) VALUES (?,?,?,?)',
      actor,
      action,
      target,
      this.at(),
    );
  }
  private member(id: string) {
    const row = this.db.get<MemberRow>('SELECT * FROM web_admin_members WHERE id=?', id);
    ensure(row, 'ADMIN_UNAUTHORIZED');
    return row;
  }
  private current(cookie: unknown) {
    super.session(cookie);
    const row = this.db.get<MemberRow>(
      `SELECT m.* FROM web_admin_members m
      JOIN web_admin_session_members a ON a.member_id=m.id
      JOIN admin_sessions s ON s.id=a.session_id WHERE s.secret_hash=?`,
      hash(cookie as string),
    );
    ensure(row, 'ADMIN_UNAUTHORIZED');
    return row;
  }
  override session(cookie: unknown) {
    const session = super.session(cookie),
      member = this.current(cookie);
    return {
      ...session,
      member: publicMember(member),
      emailDeliveryAvailable: !!this.mail,
      ...(this.chatReview ? { features: { chatReview: true as const } } : {}),
    };
  }
  override authorize(cookie: unknown, csrf: unknown, origin: unknown) {
    const auth = super.authorize(cookie, csrf, origin),
      member = this.current(cookie);
    return { ...auth, memberId: member.id, role: member.role };
  }
  private owner(cookie: unknown, csrf: unknown, origin: unknown) {
    const actor = this.authorize(cookie, csrf, origin);
    ensure(actor.role === 'owner', 'ADMIN_OWNER_REQUIRED');
    return actor;
  }
  private createMember(role: 'owner' | 'admin', label: string, granted: AdminPermission[] = [...ADMIN_PERMISSIONS]) {
    ensure(this.db.get<{ n: number }>('SELECT count(*) n FROM web_admin_members')!.n < 100, 'ADMIN_MEMBER_LIMIT');
    const id = this.id();
    this.db.run(
      `INSERT INTO web_admin_members(id,role,label,created_at,permissions_json) VALUES (?,?,?,?,?)`,
      id,
      role,
      label,
      this.at(),
      JSON.stringify(granted),
    );
    return id;
  }
  private grant(
    memberId: string,
    actor: string | null,
    requestKey: string | null = null,
    requestHash: string | null = null,
  ) {
    this.member(memberId);
    const grant = super.issueLoginGrant(),
      grantId = this.id();
    this.db.run(
      'INSERT INTO web_admin_grant_members VALUES (?,?,?,?,?,?,NULL)',
      hash(grant.token),
      grantId,
      memberId,
      actor,
      requestKey,
      requestHash,
    );
    this.audit(actor, 'grant-issued', memberId);
    return { ...grant, grantId, memberId };
  }
  /** Private operator only: first ever issuance establishes the owner; subsequent ones never promote. */
  override issueLoginGrant() {
    return this.db.transaction(() => {
      const first = !this.db.get('SELECT 1 FROM web_admin_members LIMIT 1');
      return this.grant(this.createMember(first ? 'owner' : 'admin', first ? '主管理员' : '管理员'), null);
    });
  }
  /** Private break-glass recovery does not change permissions, role or email. */
  issueRecoveryGrant(memberId: string) {
    return this.db.transaction(() => {
      this.member(memberId);
      this.invalidate(memberId);
      return this.grant(memberId, null);
    });
  }
  override login(token: unknown, origin: unknown) {
    ensure(origin === this.site, 'ADMIN_UNAUTHORIZED');
    ensure(typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token), 'ADMIN_INVALID_GRANT');
    return this.db.transaction(() => {
      const grant = this.db.get<{ member_id: string }>(
        `SELECT g.member_id FROM web_admin_grant_members g
        JOIN web_admin_members m ON m.id=g.member_id WHERE g.token_hash=? AND g.revoked_at IS NULL
        `,
        hash(token),
      );
      ensure(grant, 'ADMIN_INVALID_GRANT');
      const login = super.login(token, origin);
      const session = super.authorize(login.cookie, login.csrf, origin);
      this.db.run('INSERT INTO web_admin_session_members VALUES (?,?)', session.sessionId, grant.member_id);
      this.audit(grant.member_id, 'grant-login', grant.member_id);
      return { ...login, ...this.session(login.cookie) };
    });
  }
  /**
   * Stage latency per UTC day (p50/p95 by nearest rank), rate-limit retries and fallbacks. Owner only: it reads
   * operational counters of all players, never content, and needs the session, CSRF and origin checks like any
   * administrator write.
   */
  stageLatency(cookie: unknown, csrf: unknown, origin: unknown, days: unknown) {
    this.owner(cookie, csrf, origin);
    return this.stageLatencyRows(days);
  }
  /** The same counters without the owner check: the caller (系统状态 → 技术指标) has done its own. */
  stageLatencyRows(days: unknown) {
    ensure(Number.isSafeInteger(days) && (days as number) >= 1 && (days as number) <= 31, 'INVALID_REQUEST');
    if (!metricsEnabled(this.db)) return { days: [] as StageLatencyDay[] };
    // review_changed exists from schema 115; a 114 database reports no review samples.
    const dropped = this.db.get("SELECT 1 FROM pragma_table_info('web_operation_metrics') WHERE name='topics_dropped'");
    const reviewChanged = this.db.get(
      "SELECT 1 FROM pragma_table_info('web_operation_metrics') WHERE name='review_changed'",
    )
      ? 'review_changed'
      : 'NULL';
    const rows = this.db.all<{
      day: string;
      text_queue_wait_ms: number | null;
      audio_queue_wait_ms: number | null;
      text_stage_ms: number | null;
      audio_stage_ms: number | null;
      retries: number;
      fallback_used: number;
      review_changed: number | null;
      topics_dropped: number;
      facts_dropped: number;
    }>(
      `SELECT day,text_queue_wait_ms,audio_queue_wait_ms,text_stage_ms,audio_stage_ms,
        text_rate_limit_retries+audio_rate_limit_retries retries,fallback_used,${reviewChanged} review_changed,
        ${dropped ? 'topics_dropped,facts_dropped' : '0 topics_dropped,0 facts_dropped'}
      FROM web_operation_metrics WHERE day IN (SELECT day FROM web_operation_metrics GROUP BY day ORDER BY day DESC LIMIT ?)
      ORDER BY day DESC`,
      days as number,
    );
    const byDay = new Map<string, typeof rows>();
    for (const row of rows) byDay.set(row.day, [...(byDay.get(row.day) ?? []), row]);
    // The cache split is already part of each succeeded text stage's stored metadata; only usable when the provider
    // ledger exists and the provider reported both counters (otherwise the call has no data and is not counted).
    const cache = new Map<string, CacheUsage>();
    if (this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_provider_attempts'"))
      for (const row of this.db.all<{
        day: string;
        phase: 'draft' | 'review';
        calls: number;
        hit: number;
        miss: number;
      }>(
        `SELECT m.day,a.phase,count(*) calls,
          sum(json_extract(a.metadata_json,'$.usage.cacheHitInputTokens')) hit,
          sum(json_extract(a.metadata_json,'$.usage.cacheMissInputTokens')) miss
        FROM web_provider_attempts a JOIN web_operation_metrics m ON m.operation_id=a.operation_id
        WHERE a.phase IN ('draft','review') AND a.state='known' AND a.outcome='succeeded'
          AND json_type(a.metadata_json,'$.usage.cacheHitInputTokens')='integer'
          AND json_type(a.metadata_json,'$.usage.cacheMissInputTokens')='integer'
          AND m.day IN (SELECT day FROM web_operation_metrics GROUP BY day ORDER BY day DESC LIMIT ?)
        GROUP BY m.day,a.phase`,
        days as number,
      ))
        cache.set(`${row.day}:${row.phase}`, {
          calls: row.calls,
          hitTokens: row.hit,
          missTokens: row.miss,
          hitRatio: row.hit + row.miss > 0 ? row.hit / (row.hit + row.miss) : null,
        });
    const noCache: CacheUsage = { calls: 0, hitTokens: 0, missTokens: 0, hitRatio: null };
    // Embedding counters per day; a day can have embedding calls (indexing) and no reply at all.
    const embedding = new Map<string, EmbeddingDay>();
    if (this.db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_embed_metrics'"))
      for (const row of this.db.all<{
        day: string;
        calls: number;
        texts: number;
        failures: number;
        unknowns: number;
        query_fallbacks: number;
        query_timeouts: number;
      }>('SELECT * FROM web_embed_metrics ORDER BY day DESC LIMIT ?', days as number))
        embedding.set(row.day, {
          calls: row.calls,
          texts: row.texts,
          failures: row.failures,
          unknowns: row.unknowns,
          queryFallbacks: row.query_fallbacks,
          queryTimeouts: row.query_timeouts,
        });
    const percentiles = (values: (number | null)[]) => {
      const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
      const at = (q: number) => (sorted.length ? sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]! : null);
      return { samples: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95) };
    };
    const empty = { samples: 0, p50Ms: null, p95Ms: null };
    const noDay = (day: string): StageLatencyDay => ({
      day,
      operations: 0,
      textQueueWait: empty,
      audioQueueWait: empty,
      textStage: empty,
      audioStage: empty,
      rateLimitRetries: 0,
      fallbacks: 0,
      review: reviewRate([]),
      memoryDropped: { topics: 0, facts: 0 },
      cache: { draft: noCache, review: noCache },
      embedding: noEmbedding(),
    });
    const operationDays: StageLatencyDay[] = [...byDay.entries()].map(([day, items]) => ({
      day,
      operations: items.length,
      textQueueWait: percentiles(items.map((r) => r.text_queue_wait_ms)),
      audioQueueWait: percentiles(items.map((r) => r.audio_queue_wait_ms)),
      textStage: percentiles(items.map((r) => r.text_stage_ms)),
      audioStage: percentiles(items.map((r) => r.audio_stage_ms)),
      rateLimitRetries: items.reduce((n, r) => n + r.retries, 0),
      fallbacks: items.reduce((n, r) => n + r.fallback_used, 0),
      review: reviewRate(items.map((r) => r.review_changed)),
      memoryDropped: {
        topics: items.reduce((n, r) => n + r.topics_dropped, 0),
        facts: items.reduce((n, r) => n + r.facts_dropped, 0),
      },
      cache: { draft: cache.get(`${day}:draft`) ?? noCache, review: cache.get(`${day}:review`) ?? noCache },
      embedding: embedding.get(day) ?? noEmbedding(),
    }));
    const known = new Set(operationDays.map((day) => day.day));
    const extra = [...embedding.keys()]
      .filter((day) => !known.has(day))
      .map((day) => ({ ...noDay(day), embedding: embedding.get(day)! }));
    return {
      days: [...operationDays, ...extra]
        .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
        .slice(0, days as number),
    };
  }
  /**
   * 系统 → 模型与价格, read side: any administrator (settings and the change log only; no player data, no ids - an
   * administrator is shown by label). `canManage` tells the page whether to offer 保存; the server checks again on save.
   */
  modelSettings(cookie: unknown, csrf: unknown, origin: unknown) {
    const actor = this.authorize(cookie, csrf, origin),
      member = this.current(cookie);
    const canManage = actor.role === 'owner' || hasModelsPermission(JSON.parse(member.permissions_json));
    const view = readAdminView(this.db as BusinessStore & ModelFlags, canManage);
    ensure(view, 'NOT_FOUND');
    return (this.db as Pick<WebRuntimeStore, 'groupChat'>).groupChat ? { ...view, groupChat: true as const } : view;
  }
  /** The write side: the owner, or an administrator holding models.manage. Session, CSRF and origin as for every admin write. */
  saveModelSettings(cookie: unknown, csrf: unknown, origin: unknown, body: unknown) {
    const actor = this.authorize(cookie, csrf, origin),
      member = this.current(cookie);
    ensure(
      actor.role === 'owner' || hasModelsPermission(JSON.parse(member.permissions_json)),
      'ADMIN_PERMISSION_REQUIRED',
    );
    const input = parseModelSave(body);
    ensure(input, 'INVALID_REQUEST');
    return this.db.transaction(() => {
      const result = saveModelSettings(this.db as BusinessStore & ModelFlags, this.at(), actor.memberId, input);
      if (!result.duplicate && result.changes > 0) this.audit(actor.memberId, 'models-saved', 'models');
      return result;
    });
  }
  /** Read side: any administrator sees the live review model; `canManage` follows models.manage, like the page's other saves. */
  reviewModelView(cookie: unknown, csrf: unknown, origin: unknown) {
    const actor = this.authorize(cookie, csrf, origin),
      member = this.current(cookie);
    const canManage = actor.role === 'owner' || hasModelsPermission(JSON.parse(member.permissions_json));
    const view = readReviewModelView(this.db as BusinessStore, canManage);
    ensure(view, 'NOT_FOUND');
    return view;
  }
  /** Write side: the owner, or models.manage. Session, CSRF, origin, request id and page revision as for every save of that page. */
  saveReviewModel(cookie: unknown, csrf: unknown, origin: unknown, body: unknown) {
    const actor = this.authorize(cookie, csrf, origin),
      member = this.current(cookie);
    ensure(
      actor.role === 'owner' || hasModelsPermission(JSON.parse(member.permissions_json)),
      'ADMIN_PERMISSION_REQUIRED',
    );
    const input = parseReviewModelSave(body);
    ensure(input, 'INVALID_REQUEST');
    return this.db.transaction(() => {
      const result = saveReviewModel(this.db as BusinessStore, this.at(), actor.memberId, input);
      if (!result.duplicate && result.changed) this.audit(actor.memberId, 'review-model-saved', 'models');
      return result;
    });
  }
  private newSession(memberId: string) {
    this.member(memberId);
    const bytes = this.bytes(32);
    ensure(Buffer.isBuffer(bytes) && bytes.length === 32, 'WEB_RANDOM_INVALID');
    const cookie = bytes.toString('base64url'),
      id = this.id(),
      now = this.at();
    // Bound simultaneous sessions while preserving audit and historical foreign keys.
    this.db.run(
      `UPDATE admin_sessions SET revoked_at=? WHERE id IN (
      SELECT s.id FROM admin_sessions s JOIN web_admin_session_members a ON a.session_id=s.id
      WHERE a.member_id=? AND s.revoked_at IS NULL ORDER BY s.created_at DESC,s.id LIMIT -1 OFFSET 9)`,
      now,
      memberId,
    );
    this.db.run('INSERT INTO admin_sessions VALUES (?,?,?,?,NULL)', id, hash(cookie), now, now + ADMIN_IDLE_MS);
    this.db.run('INSERT INTO web_admin_session_members VALUES (?,?)', id, memberId);
    return { cookie, ...this.session(cookie) };
  }
  private rate(key: string, maximum: number, duration = 60_000) {
    const accepted = this.db.transaction(() => {
      const now = this.at();
      this.db.run('DELETE FROM web_admin_rates WHERE until_ms<=?', now);
      const row = this.db.get<{ count: number }>('SELECT count FROM web_admin_rates WHERE key=?', key);
      if (!row) {
        ensure(this.db.get<{ n: number }>('SELECT count(*) n FROM web_admin_rates')!.n < 1024, 'RATE_LIMITED');
        this.db.run('INSERT INTO web_admin_rates VALUES (?,?,1)', key, now + duration);
        return true;
      }
      if (row.count >= maximum) return false;
      this.db.run('UPDATE web_admin_rates SET count=count+1 WHERE key=?', key);
      return true;
    });
    ensure(accepted, 'RATE_LIMITED');
  }
  guard(purpose: string, trustedIpHash: string) {
    ensure(/^[a-f0-9]{64}$/.test(trustedIpHash), 'WEB_TRUSTED_IP_REQUIRED');
    this.rate(`${purpose}:global`, 30);
    this.rate(`${purpose}:ip:${trustedIpHash}`, 6);
  }
  private async kdf<T>(work: () => Promise<T>) {
    ensure(!this.hashing, 'RATE_LIMITED');
    this.hashing = true;
    try {
      return await work();
    } finally {
      this.hashing = false;
    }
  }
  async emailLogin(emailValue: unknown, password: unknown, origin: unknown, peer: string) {
    ensure(origin === this.site, 'ADMIN_UNAUTHORIZED');
    this.guard('login', peer);
    const email = emailAddress(emailValue);
    validateAdminLoginPassword(password);
    this.rate(`login:email:${hash(email)}`, 10, 10 * 60_000);
    const row = this.db.get<MemberRow>('SELECT * FROM web_admin_members WHERE email=?', email);
    const valid = await this.kdf(() => this.passwords.verify(password, row?.password_hash ?? null));
    ensure(valid && row, 'ADMIN_LOGIN_INVALID');
    return this.db.transaction(() => {
      const current = this.db.get<MemberRow>('SELECT * FROM web_admin_members WHERE id=?', row.id);
      ensure(
        current && current.password_hash === row.password_hash && current.credential_version === row.credential_version,
        'ADMIN_LOGIN_INVALID',
      );
      this.audit(row.id, 'email-login', row.id);
      return this.newSession(row.id);
    });
  }
  list(cookie: unknown, csrf: unknown, origin: unknown) {
    this.owner(cookie, csrf, origin);
    return {
      // lastSignInAt: when the member's newest session began (null = never signed in); a read-only addition for the
      // administrator table. Sessions are pruned per member but the newest always stays.
      members: this.db
        .all<MemberRow & { last_sign_in: number | null }>(
          `SELECT m.*,(SELECT max(s.created_at) FROM web_admin_session_members x JOIN admin_sessions s ON s.id=x.session_id
            WHERE x.member_id=m.id) last_sign_in FROM web_admin_members m ORDER BY m.created_at,m.id`,
        )
        .map((row) => ({ ...publicMember(row), lastSignInAt: row.last_sign_in })),
      grants: this.db.all(`SELECT g.id,g.member_id AS memberId,l.expires_at AS expiresAt,
        l.consumed_session_id IS NOT NULL AS consumed,g.revoked_at AS revokedAt
        FROM web_admin_grant_members g JOIN admin_login_grants l ON l.token_hash=g.token_hash ORDER BY g.id`),
    };
  }
  issueMember(
    cookie: unknown,
    csrf: unknown,
    origin: unknown,
    input: { requestId: unknown; label: unknown; memberId: unknown; permissions: unknown },
  ) {
    const actor = this.owner(cookie, csrf, origin);
    ensure(
      identifier(input.requestId) &&
        typeof input.label === 'string' &&
        input.label.trim().length > 0 &&
        input.label.length <= 80 &&
        (input.memberId === null || identifier(input.memberId)),
      'INVALID_REQUEST',
    );
    const label = input.label.trim(),
      memberId = input.memberId as string | null,
      granted = grantedPermissions(input.permissions);
    const key = hash(`${actor.memberId}\0${input.requestId}`),
      fingerprint = hash(JSON.stringify([label, memberId, granted]));
    return this.db.transaction(() => {
      this.owner(cookie, csrf, origin);
      const old = this.db.get<{ id: string; member_id: string; request_hash: string }>(
        'SELECT * FROM web_admin_grant_members WHERE request_key=?',
        key,
      );
      if (old) {
        ensure(old.request_hash === fingerprint, 'IDEMPOTENCY_CONFLICT');
        return { grantId: old.id, memberId: old.member_id, token: null, duplicate: true };
      }
      if (memberId) {
        const target = this.member(memberId);
        ensure(target.role !== 'owner', 'ADMIN_OWNER_PROTECTED');
      }
      const target = memberId ?? this.createMember('admin', label, granted);
      const grant = this.grant(target, actor.memberId, key, fingerprint);
      return { ...grant, duplicate: false };
    });
  }
  revokeGrant(cookie: unknown, csrf: unknown, origin: unknown, grantId: string) {
    const actor = this.owner(cookie, csrf, origin);
    return this.db.transaction(() => {
      const row = this.db.get<{ member_id: string }>(
        'SELECT member_id FROM web_admin_grant_members WHERE id=?',
        grantId,
      );
      ensure(row, 'NOT_FOUND');
      ensure(this.member(row.member_id).role !== 'owner', 'ADMIN_OWNER_PROTECTED');
      this.db.run(
        'UPDATE web_admin_grant_members SET revoked_at=coalesce(revoked_at,?) WHERE id=?',
        this.at(),
        grantId,
      );
      this.audit(actor.memberId, 'grant-revoked', row.member_id);
      return { revoked: true };
    });
  }
  private invalidate(memberId: string) {
    const now = this.at();
    this.db.run(
      `UPDATE admin_sessions SET revoked_at=coalesce(revoked_at,?) WHERE id IN
      (SELECT session_id FROM web_admin_session_members WHERE member_id=?)`,
      now,
      memberId,
    );
    this.db.run(
      'UPDATE web_admin_grant_members SET revoked_at=coalesce(revoked_at,?) WHERE member_id=?',
      now,
      memberId,
    );
    this.db.run('UPDATE web_admin_challenges SET consumed_at=coalesce(consumed_at,?) WHERE member_id=?', now, memberId);
    this.db.run('UPDATE web_admin_members SET credential_version=credential_version+1 WHERE id=?', memberId);
  }
  setPermissions(
    cookie: unknown,
    csrf: unknown,
    origin: unknown,
    memberId: string,
    value: unknown,
    expectedValue?: unknown,
  ) {
    this.owner(cookie, csrf, origin);
    const granted = grantedPermissions(value),
      expected = expectedValue === undefined ? undefined : permissions(expectedValue);
    return this.db.transaction(() => {
      const actor = this.owner(cookie, csrf, origin);
      const target = this.db.get<MemberRow>('SELECT * FROM web_admin_members WHERE id=?', memberId);
      ensure(target, 'NOT_FOUND');
      ensure(target.role !== 'owner', 'ADMIN_OWNER_PROTECTED');
      ensure(
        expected === undefined ||
          JSON.stringify(permissions(JSON.parse(target.permissions_json))) === JSON.stringify(expected),
        'ADMIN_PERMISSIONS_CONFLICT',
      );
      this.db.run('UPDATE web_admin_members SET permissions_json=? WHERE id=?', JSON.stringify(granted), memberId);
      this.audit(actor.memberId, `permissions:${granted.join(',')}`, memberId);
      return { member: publicMember(this.member(memberId)) };
    });
  }
  private async challenge(member: MemberRow, email: string, purpose: 'bind' | 'reset') {
    ensure(this.mail, 'ADMIN_EMAIL_UNAVAILABLE');
    const id = this.id(),
      expiresAt = this.at() + 10 * 60_000;
    let code: string | undefined;
    // Reject the uneven tail rather than biasing the million possible six-digit codes.
    for (let attempt = 0; attempt < 32; attempt++) {
      const bytes = this.bytes(4);
      ensure(Buffer.isBuffer(bytes) && bytes.length === 4, 'WEB_RANDOM_INVALID');
      const number = bytes.readUInt32BE();
      if (number < 4_294_000_000) {
        code = String(number % 1_000_000).padStart(6, '0');
        break;
      }
    }
    ensure(code !== undefined, 'WEB_RANDOM_INVALID');
    this.db.transaction(() => {
      this.member(member.id);
      this.db.run('DELETE FROM web_admin_challenges WHERE expires_at<=?', this.at());
      this.db.run(
        'UPDATE web_admin_challenges SET consumed_at=coalesce(consumed_at,?) WHERE member_id=? AND purpose=?',
        this.at(),
        member.id,
        purpose,
      );
      this.db.run(
        `INSERT INTO web_admin_challenges(id,member_id,purpose,email,code_hash,credential_version,expires_at,delivery)
        VALUES (?,?,?,?,?,?,?,'pending')`,
        id,
        member.id,
        purpose,
        email,
        hash(`${id}\0${code}`),
        member.credential_version,
        expiresAt,
      );
    });
    // Return the same shape without awaiting recipient-dependent network timing.
    // Persist before dispatch; an interrupted/unknown send is never auto-retried.
    const delivery = Promise.resolve()
      .then(() => this.mail!.send({ id, to: email, purpose, code, expiresAt }))
      .then(
        () => {
          this.db.run("UPDATE web_admin_challenges SET delivery='accepted' WHERE id=?", id);
        },
        () => {
          this.db.run("UPDATE web_admin_challenges SET delivery='unknown' WHERE id=?", id);
        },
      );
    this.mail.waitUntil?.(delivery);
    void delivery.catch(() => {}); // Shutdown leaves the persisted pending state, not a resend.
    return { challengeId: id, expiresAt };
  }
  async startBinding(cookie: unknown, csrf: unknown, origin: unknown, value: unknown) {
    this.authorize(cookie, csrf, origin);
    const member = this.current(cookie),
      email = emailAddress(value);
    ensure(this.mail, 'ADMIN_EMAIL_UNAVAILABLE');
    ensure(member.email === null, 'ADMIN_EMAIL_ALREADY_BOUND');
    this.rate(`mail:member:${member.id}`, 3, 10 * 60_000);
    this.rate('mail:global', 20, 60 * 60_000);
    // Do not expose whether another administrator has this email.
    return this.challenge(member, email, 'bind');
  }
  async startReset(value: unknown, origin: unknown, peer: string) {
    ensure(origin === this.site, 'ADMIN_UNAUTHORIZED');
    ensure(this.mail, 'ADMIN_EMAIL_UNAVAILABLE');
    this.guard('reset', peer);
    const email = emailAddress(value);
    this.rate(`mail:email:${hash(email)}`, 3, 10 * 60_000);
    this.rate('mail:global', 20, 60 * 60_000);
    const member = this.db.get<MemberRow>('SELECT * FROM web_admin_members WHERE email=?', email);
    return member
      ? this.challenge(member, email, 'reset')
      : { challengeId: this.id(), expiresAt: this.at() + 10 * 60_000 };
  }
  private checkChallenge(id: unknown, code: unknown, purpose: 'bind' | 'reset', memberId?: string) {
    ensure(
      identifier(id) && typeof code === 'string' && /^(?:[0-9]{6}|[A-Fa-f0-9]{16})$/.test(code),
      'ADMIN_CODE_INVALID',
    );
    // Accept still-live pre-upgrade challenges until their original ten-minute expiry.
    const row = this.db.get<Challenge>('SELECT * FROM web_admin_challenges WHERE id=?', id);
    ensure(
      row &&
        row.purpose === purpose &&
        (!memberId || row.member_id === memberId) &&
        row.consumed_at === null &&
        row.expires_at > this.at() &&
        row.attempts < 5,
      'ADMIN_CODE_INVALID',
    );
    this.db.run('UPDATE web_admin_challenges SET attempts=attempts+1 WHERE id=?', id);
    ensure(
      timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hash(`${id}\0${code.toUpperCase()}`))),
      'ADMIN_CODE_INVALID',
    );
    const member = this.member(row.member_id);
    ensure(member.credential_version === row.credential_version, 'ADMIN_CODE_INVALID');
    return row;
  }
  private finishChallenge(row: Challenge, passwordHash: string) {
    const current = this.db.get<Challenge>('SELECT * FROM web_admin_challenges WHERE id=?', row.id),
      member = this.member(row.member_id);
    ensure(
      current &&
        current.consumed_at === null &&
        current.expires_at > this.at() &&
        member.credential_version === row.credential_version,
      'ADMIN_CODE_INVALID',
    );
    ensure(row.purpose !== 'bind' || member.email === null, 'ADMIN_EMAIL_ALREADY_BOUND');
    ensure(
      !this.db.get('SELECT 1 FROM web_admin_members WHERE email=? AND id<>?', row.email, member.id),
      'ADMIN_EMAIL_UNAVAILABLE_FOR_BINDING',
    );
    this.invalidate(member.id);
    this.db.run('UPDATE web_admin_members SET email=?,password_hash=? WHERE id=?', row.email, passwordHash, member.id);
    this.audit(member.id, row.purpose === 'bind' ? 'email-bound' : 'password-reset', member.id);
  }
  async finishBinding(cookie: unknown, csrf: unknown, origin: unknown, id: unknown, code: unknown, password: unknown) {
    const actor = this.authorize(cookie, csrf, origin);
    validateAdminPassword(password);
    const row = this.checkChallenge(id, code, 'bind', actor.memberId);
    const passwordHash = await this.kdf(() => this.passwords.hash(password));
    return this.db.transaction(() => {
      this.authorize(cookie, csrf, origin);
      this.finishChallenge(row, passwordHash);
      return this.newSession(actor.memberId);
    });
  }
  async finishReset(origin: unknown, peer: string, id: unknown, code: unknown, password: unknown) {
    ensure(origin === this.site, 'ADMIN_UNAUTHORIZED');
    this.guard('reset-finish', peer);
    validateAdminPassword(password);
    const row = this.checkChallenge(id, code, 'reset');
    const passwordHash = await this.kdf(() => this.passwords.hash(password));
    return this.db.transaction(() => {
      this.finishChallenge(row, passwordHash);
      return { reset: true };
    });
  }
}

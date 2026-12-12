import { purgeBroadcastWorld } from '../broadcast/web-broadcast-schema.ts';
import { purgeShareWorld } from '../share/web-share-schema.ts';
import { purgeByokWorld } from '../byok/web-byok.ts';
import { purgeTurnsWorld } from '../turns/web-turn-schema.ts';
import { purgeChatResetsWorld } from '../conversation/web-chat-reset-schema.ts';
import { purgeFeedbackWorld } from '../turns/web-feedback-schema.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DetailedError, DomainError, ensure } from '../../../packages/domain/errors.ts';
import { emptySession } from '../../../packages/domain/schedule.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { auditWebLifecycleWorld } from '../admission/web-lifecycle-audit.ts';
import { LATE_TABLES, embeddingTableExists, releaseUnsentEmbedHolds } from '../budget/web-embed-purge.ts';
import { purgeCocreation } from '../cocreation/web-cocreation-purge.ts';
import {
  bonusKeepsGuest,
  guestPurgeDue,
  PLAYER_INACTIVE_MS,
  playerLastSeenAt,
  playerLoginsExist,
  purgePlayerLogins,
  releasePlayerLogin,
} from '../identity/web-player-purge.ts';
import { WebProviderOffline } from '../generation/web-provider-offline.ts';
import { recordStat, type WebStats } from '../stats/web-stats.ts';
import {
  archivePlayerChats,
  chatReviewTablesExist,
  nextReviewArchiveExpiry,
  sweepReviewArchive,
} from '../review/web-chat-review.ts';
import { releaseTrialReservationTolerant, webReceiptDigest, type WebRetentionRow } from '../admission/web-retention.ts';
import { checkAudioReference, speechObjectScope } from '../audio/web-provider-media.ts';
import type { MediaObjectReference } from './media-objects.ts';
import { markExternalAttemptsUnknown } from '../budget/web-external-tickets.ts';
import { recordReplyEnd } from '../budget/web-reply-ends.ts';
import {
  ageBucket,
  backoffDelay,
  errorName,
  firstFrame,
  messageShape,
  olderBucket,
  type AgeBucket,
  type RetentionPhase,
} from './web-retention-diagnostics.ts';

export type { AgeBucket, RetentionPhase } from './web-retention-diagnostics.ts';

/**
 * What a failed purge step reports: a fixed step name and a safe code, never an id, an address or an error text.
 * Part 17g adds where it broke and what kind of failure it was - still only fixed labels, a class name, a message with its
 * values taken out, `file:line` and counts. `code` stays WEB_RETENTION_FAILED when the error is not a DomainError.
 */
export type RetentionReport = {
  event: 'web_retention_failed';
  step: 'sweep' | 'deletion';
  code: string;
  /** Principals whose purge failed in this group (a report is one group of identical failures). */
  failed: number;
  /** The call that threw, and the fixed label of the statement group inside it. */
  phase?: RetentionPhase;
  sub?: string;
  /** Part 24h: for WEB_RETENTION_UNEXPECTED_WORLD_DATA, the table name or fixed check label that failed (never an id). */
  table?: string;
  errorName?: string;
  messageShape?: string;
  at?: string;
  principalKind?: 'guest' | 'account';
  state?: string;
  /** Distinct principals that failed in this whole sweep, and how many were left alone because they are in backoff. */
  stuck?: number;
  /** Part 66b: set on the report of a guest that was just held as 无法清除: how many are held now. */
  held?: number;
  backedOff?: number;
  oldestAgeBucket?: AgeBucket;
};
const safeCode = (error: unknown) =>
  error instanceof DomainError && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code) ? error.code : 'WEB_RETENTION_FAILED';

/**
 * Part 17g. The only thing the retention remembers between sweeps: per principal the number of failures in a row and the
 * time of the last attempt (the backoff), and when a purge last completed (the health line). It lives in the Durable
 * Object's key-value storage, not in SQL: web_guest_retention has no column for it and this Part adds no migration.
 */
export type RetentionLedger = {
  failures: Record<string, [number, number, RetentionFailureDetail?]>;
  lastSuccessAt: number | null;
  /**
   * Part 66b, 无法清除: guests whose purge can NOT complete, with when they were held, the code version that held them and the last
   * failure. The alarm never retries them (they are out of every due time); a new code version retries each once (a deploy is
   * what can change the outcome), and so does the owner's 重试清除 on 系统状态. Counted in 系统状态 and alerted once.
   */
  held?: Record<string, [number, string, RetentionFailureDetail?]>;
  /**
   * Part 66b: the code version of the last sweep. A failure recorded by an older version waits out no backoff under a new one: the
   * new code may be the fix (production: a guest failing clearDatabase / web_turn_bubbles every 6 h is purged by the first sweep
   * after the deploy, not up to 6 h later). Absent on a ledger written before Part 66b.
   */
  version?: string;
};
/**
 * Part 22a2. Where the LAST failure of one principal broke, as the same fixed labels a report carries (never an id): kept per
 * principal so the operator's inspect can say what is failing without a live tail.
 */
export type RetentionFailureDetail = {
  code: string;
  phase: RetentionPhase;
  sub: string;
  errorName: string;
  messageShape: string;
  /** Part 24h: the failing table name or check label of an unexpected-world-data refusal. Absent for every other failure. */
  table?: string;
};
export type RetentionMemory = { load(): Promise<RetentionLedger>; save(ledger: RetentionLedger): Promise<void> };
const emptyLedger = (): RetentionLedger => ({ failures: {}, lastSuccessAt: null });
/**
 * Part 66b. A purge step that only reads and writes this database (markExpired, clearDatabase) and fails will fail again with the
 * same data and the same code: the object is the only writer, so retrying it changes nothing. Such a guest is held at once. A step
 * that goes over the network (eraseAudio: the media bucket) can fail and then work: it keeps the 1 min / 5 min / 30 min backoff and is
 * held when the last of them failed as well.
 */
const HOLD_AFTER_FAILURES = 4;
const deterministic = (phase: RetentionPhase) => phase === 'markExpired' || phase === 'clearDatabase';
export function inMemoryRetention(): RetentionMemory {
  let kept = emptyLedger();
  return { load: async () => structuredClone(kept), save: async (ledger) => void (kept = structuredClone(ledger)) };
}
const LEDGER_KEY = 'retention:ledger';
const LEDGER_MAX = 500;
/** Durable Object key-value storage (the same API the owner alerts use). */
export function durableRetentionMemory(storage: {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}): RetentionMemory {
  return {
    load: async () => {
      const value = (await storage.get(LEDGER_KEY)) as Partial<RetentionLedger> | undefined;
      const failures: RetentionLedger['failures'] = {};
      for (const [id, entry] of Object.entries(value?.failures ?? {}))
        if (
          Array.isArray(entry) &&
          Number.isSafeInteger(entry[0]) &&
          Number.isSafeInteger(entry[1]) &&
          Object.keys(failures).length < LEDGER_MAX
        ) {
          const detail = failureDetail(entry[2]);
          failures[id] = detail ? [entry[0], entry[1], detail] : [entry[0], entry[1]];
        }
      const held: NonNullable<RetentionLedger['held']> = {};
      for (const [id, entry] of Object.entries(value?.held ?? {}))
        if (
          Array.isArray(entry) &&
          Number.isSafeInteger(entry[0]) &&
          typeof entry[1] === 'string' &&
          Object.keys(held).length < LEDGER_MAX
        ) {
          const detail = failureDetail(entry[2]);
          held[id] = detail ? [entry[0], entry[1], detail] : [entry[0], entry[1]];
        }
      return {
        failures,
        lastSuccessAt: Number.isSafeInteger(value?.lastSuccessAt) ? (value!.lastSuccessAt as number) : null,
        // omitted when empty: a ledger with nothing held keeps the Part 66 shape
        ...(Object.keys(held).length ? { held } : {}),
        ...(typeof value?.version === 'string' && value.version.length <= 64 ? { version: value.version } : {}),
      };
    },
    save: (ledger) => storage.put(LEDGER_KEY, ledger),
  };
}
/** A table name from the schema or one of the audit's fixed check labels; anything else is dropped. */
const SAFE_TABLE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const tableOf = (error: unknown): string | undefined => {
  if (!(error instanceof DetailedError) || error.code !== 'WEB_RETENTION_UNEXPECTED_WORLD_DATA') return undefined;
  const table = error.detail.table;
  return typeof table === 'string' && SAFE_TABLE.test(table) ? table : undefined;
};
const failureDetail = (value: unknown): RetentionFailureDetail | undefined => {
  const v = value as Partial<Record<keyof RetentionFailureDetail, unknown>> | null | undefined;
  const table = typeof v?.table === 'string' && SAFE_TABLE.test(v.table) ? v.table : undefined;
  return v &&
    typeof v.code === 'string' &&
    typeof v.phase === 'string' &&
    typeof v.sub === 'string' &&
    typeof v.errorName === 'string' &&
    typeof v.messageShape === 'string'
    ? ({
        code: v.code.slice(0, 64),
        phase: v.phase as RetentionPhase,
        sub: v.sub.slice(0, 64),
        errorName: v.errorName.slice(0, 40),
        messageShape: v.messageShape.slice(0, 160),
        ...(table ? { table } : {}),
      } satisfies RetentionFailureDetail)
    : undefined;
};
/**
 * What the operator sees: counts, a time and, per failing principal, where its last failure broke (labels, an error class
 * name, a message with its values taken out, and how many times in a row) - never an id.
 */
export type RetentionHealth = {
  failing: number;
  /** Part 66b: guests held as 无法清除 (not retried by the alarm). */
  held: number;
  oldestAgeBucket: AgeBucket | null;
  lastSuccessAt: number | null;
  failures: (RetentionFailureDetail & { count: number; held?: true })[];
};
/** At most this many failing principals are listed on the operator's inspect, the most frequent first. */
const HEALTH_LIST_LIMIT = 20;
/** Candidates looked at per sweep when some of them are in backoff (so a stuck few cannot hide the rest). */
const SCAN_PAGE = 64;
const SCAN_PAGES = 8;
/** Part 66: how long the guest due time read through the indexes is reused (see guestDue). */
const GUEST_DUE_MEMO_MS = 5 * 60_000;
/**
 * Part 66: guestPurgeDue's candidates as a UNION of index-driven parts (disjoint: purging / active without a login / with a login),
 * each carrying principal_id, world_id and expires_at for the caller's join and order. The bindings are guestPurgeDue's `args`.
 */
function guestCandidatesSql(store: Pick<WebRuntimeStore, 'get'>, kept: string) {
  const parts = [
    `SELECT principal_id,world_id,expires_at FROM web_guest_retention r WHERE r.state='purging'`,
    `SELECT principal_id,world_id,expires_at FROM web_guest_retention r WHERE r.state='active' AND r.expires_at<=?${kept}${
      playerLoginsExist(store)
        ? ' AND NOT EXISTS (SELECT 1 FROM web_player_logins l WHERE l.principal_id=r.principal_id)'
        : ''
    }`,
  ];
  if (playerLoginsExist(store))
    // CROSS JOIN keeps SQLite's order: the logins by last_seen_at (an index), never every guest by state (Part 66, measured).
    parts.push(`SELECT r.principal_id,r.world_id,r.expires_at FROM web_player_logins l
      CROSS JOIN web_guest_retention r
      WHERE r.principal_id=l.principal_id AND l.last_seen_at<=? AND r.state IN ('unstarted','active')`);
  return parts.join(' UNION ALL ');
}

type Retention = WebRetentionRow & { db_cleared_at: number | null };
type ObjectIntent = {
  operation_id: string;
  ordinal: number;
  principal_id: string;
  world_id: string;
  reference_json: string;
  erased_at: number | null;
};

/** Only this new cloud113 authority. No legacy Node paths, account deletion or shared fixed media. */
export class WebCloudRetention {
  private readonly store: WebRuntimeStore;
  private readonly clock: Clock;
  lastError: string | null = null;
  /** GUEST_GRACE_ENABLED: a guest without a login is purged at expires_at + graceMs (0 = at expires_at, as before). */
  private readonly graceMs: number;
  /** Part 17f: told (coarse code only) whenever a purge step fails, so it shows in the tail and counts for the owner alerts. */
  private readonly report: ((report: RetentionReport) => void) | undefined;
  /** Part 17g: which call and which statement group is running, so a failure can say where it broke. */
  private phase: RetentionPhase = 'markExpired';
  private sub = 'start';
  /** Part 17g: durable per-principal failure bookkeeping (backoff + health); in memory when none is given. */
  private readonly memory: RetentionMemory;
  private readonly stats: WebStats | undefined;
  constructor(
    store: WebRuntimeStore,
    clock: Clock,
    graceMs = 0,
    report?: (report: RetentionReport) => void,
    memory: RetentionMemory = inMemoryRetention(),
    /** Part 22c: closes the D1 / D7 cohorts and prunes the active markers once per UTC day, on the same alarm. */
    stats?: WebStats,
  ) {
    this.report = report;
    this.memory = memory;
    this.stats = stats;
    ensure(
      Number.isSafeInteger(graceMs) && graceMs >= 0 && graceMs <= 30 * 24 * 60 * 60_000,
      'WEB_RETENTION_GRACE_INVALID',
    );
    this.graceMs = graceMs;
    store.requireProviderRuntime();
    ensure(
      store.providerAudio && store.get("SELECT 1 FROM sqlite_master WHERE name='cf_web_audio_objects'"),
      'WEB_CLOUD_MEDIA_MODE_MISMATCH',
    );
    this.store = store;
    this.clock = clock;
  }
  /** The row of a principal this class may purge: a guest (no administrator account). */
  private guest(principalId: string) {
    const row = this.store.get<Retention>('SELECT * FROM web_guest_retention WHERE principal_id=?', principalId);
    ensure(
      row &&
        this.store.get(
          `SELECT 1 FROM web_principals p WHERE p.id=? AND p.world_id=? AND p.kind='guest'
      AND NOT EXISTS (SELECT 1 FROM web_accounts a WHERE a.principal_id=p.id)`,
          principalId,
          row.world_id,
        ),
      'WEB_RETENTION_SCOPE_UNSAFE',
    );
    return row;
  }
  /**
   * Part 66: when the next guest is due, read through indexes instead of a join over EVERY principal (measured: three rows read per
   * guest ever created, on every alarm, i.e. every 30 s). The answer is the same minimum as before, split by the CASE it computed:
   *   purging (any login)            -> now + 30 s     one index probe, every time (a purge must never wait for the memo);
   *   active without a login         -> expires + grace   walk web_guest_retention(state,expires_at) to the first guest without login;
   *   active / unstarted with a login -> last_seen + 180 d walk web_player_logins(last_seen_at) to the first such guest.
   * The last two are recomputed after any write to the object's database and at least every GUEST_DUE_MEMO_MS (an idle alarm writes
   * nothing, so it reads them at most every few minutes).
   */
  private guestDueMemo: { at: number; due: number | null; writes: number | undefined } | null = null;
  /**
   * Part 66b: the guests held as 无法清除 (a copy of the ledger's `held`, refreshed whenever the ledger is read or written). They are
   * left out of every due time below, so a guest that cannot be purged never makes the alarm run: before, its past due time (or its
   * 'purging' row, due every 30 s) brought the alarm back for ever, throttled only by the backoff.
   */
  private heldIds = new Set<string>();
  /** The code version this object runs (Part 66b: a held guest is retried once by a new version). */
  private codeVersion = 'unversioned';
  useCodeVersion(version: string) {
    this.codeVersion = version;
  }
  private notHeld(column: string) {
    const ids = [...this.heldIds].slice(0, LEDGER_MAX);
    return { sql: ids.length ? ` AND ${column} NOT IN (${ids.map(() => '?').join(',')})` : '', ids };
  }
  private remember(ledger: RetentionLedger) {
    const before = [...this.heldIds].sort().join(',');
    this.heldIds = new Set(Object.keys(ledger.held ?? {}));
    if ([...this.heldIds].sort().join(',') !== before) this.guestDueMemo = null;
  }
  private guestDue(now: number) {
    const logins = playerLoginsExist(this.store);
    const held = this.notHeld('r.principal_id');
    const purging = this.store.get(
      `SELECT 1 FROM web_guest_retention r JOIN web_principals p ON p.id=r.principal_id AND p.world_id=r.world_id
      WHERE r.state='purging' AND p.kind='guest'${held.sql} LIMIT 1`,
      ...held.ids,
    );
    // Valid only while nothing was written since (WebDurableStore.writes; a store without the count never memoizes): an idle alarm
    // writes nothing and keeps it, any write (a new guest, a login, an expiry moved) recomputes it.
    const writes = (this.store as { writes?: number }).writes;
    if (
      !this.guestDueMemo ||
      writes === undefined ||
      writes !== this.guestDueMemo.writes ||
      now - this.guestDueMemo.at >= GUEST_DUE_MEMO_MS ||
      now < this.guestDueMemo.at
    ) {
      const expiring = this.store.get<{ expires_at: number }>(
        `SELECT r.expires_at FROM web_guest_retention r JOIN web_principals p ON p.id=r.principal_id AND p.world_id=r.world_id
        WHERE r.state='active' AND p.kind='guest'
        ${logins ? 'AND NOT EXISTS (SELECT 1 FROM web_player_logins l WHERE l.principal_id=r.principal_id)' : ''}${held.sql}
        ORDER BY r.expires_at LIMIT 1`,
        ...held.ids,
      );
      const seen = logins
        ? this.store.get<{ last_seen_at: number }>(
            `SELECT l.last_seen_at FROM web_player_logins l CROSS JOIN web_guest_retention r CROSS JOIN web_principals p
            WHERE r.principal_id=l.principal_id AND p.id=r.principal_id AND p.world_id=r.world_id
              AND r.state IN ('active','unstarted') AND p.kind='guest'${held.sql} ORDER BY l.last_seen_at LIMIT 1`,
            ...held.ids,
          )
        : undefined;
      const due = Math.min(
        expiring ? expiring.expires_at + this.graceMs : Infinity,
        seen ? seen.last_seen_at + PLAYER_INACTIVE_MS : Infinity,
      );
      this.guestDueMemo = { at: now, due: Number.isFinite(due) ? due : null, writes };
    }
    const memo = this.guestDueMemo.due;
    this.purging = !!purging;
    const due = purging ? (memo === null ? now + 30_000 : Math.min(now + 30_000, memo)) : memo;
    // Part 66, the stuck source: a guest whose purge keeps failing is left alone by the sweep until its backoff ends, but its due
    // time stays in the past - and the alarm, which never waits less than 1 s, ran every second for ever (3 600 sweeps an hour,
    // each reading the candidates and finding only backed-off guests). When the last sweep found nothing but backed-off guests, the
    // guests are due at the earliest end of a backoff; anything new that the sweep could do clears it (see sweep).
    return due !== null && this.retryAfter > now ? Math.max(due, this.retryAfter) : due;
  }
  /** Whether the last look saw a purge in progress (a sweep always resumes it; the 30 s is only the alarm's wake). */
  private purging = false;
  /** Part 66: the earliest backoff end when the last sweep could try nobody (0 = no such wait). */
  private retryAfter = 0;
  nextDue() {
    const row = { due: this.guestDue(this.clock.now()) };
    // Part 19: the anonymous review archive's rows expire on their own clock.
    const archive = nextReviewArchiveExpiry(this.store);
    const due = row?.due == null ? archive : archive === null ? row.due : Math.min(row.due, archive);
    // Part 22c: the statistics wake the alarm at the next UTC midnight while a cohort or a marker is waiting.
    const stats = this.stats?.nextDue(this.clock.now()) ?? null;
    return due === null ? stats : stats === null ? due : Math.min(due, stats);
  }
  /** What is known about a failing principal, as labels only: kind, retention state and how long it has been due. */
  private describe(principalId: string): {
    principalKind?: 'guest' | 'account';
    state?: string;
    oldestAgeBucket?: AgeBucket;
  } {
    try {
      const row = this.store.get<{
        kind: string;
        state: string | null;
        expires_at: number | null;
        revoked: number | null;
        last_seen: number | null;
      }>(
        `SELECT p.kind,r.state,r.expires_at,
          (SELECT max(s.revoked_at) FROM web_sessions s WHERE s.principal_id=p.id) revoked,
          ${playerLoginsExist(this.store) ? '(SELECT l.last_seen_at FROM web_player_logins l WHERE l.principal_id=p.id)' : 'NULL'} last_seen
        FROM web_principals p LEFT JOIN web_guest_retention r ON r.principal_id=p.id WHERE p.id=?`,
        principalId,
      );
      if (!row) return {};
      // The same approximation as purgeDiagnostics: there is no purge-start column, so a purge counts from the moment its
      // sessions were revoked, a retained player from the end of its inactivity window, a guest from the end of its trial.
      const since =
        row.state === 'purging'
          ? (row.revoked ?? row.expires_at)
          : row.last_seen !== null
            ? row.last_seen + PLAYER_INACTIVE_MS
            : row.expires_at === null
              ? null
              : row.expires_at + this.graceMs;
      return {
        principalKind: row.kind === 'account' ? ('account' as const) : ('guest' as const),
        ...(row.state
          ? {
              state:
                row.state === 'active' || row.state === 'purging' || row.state === 'unstarted' ? row.state : 'other',
            }
          : {}),
        ...(since === null ? {} : { oldestAgeBucket: ageBucket(Math.max(0, this.clock.now() - since)) }),
      };
    } catch {
      return {};
    }
  }
  private schemaNames() {
    try {
      return new Set(
        this.store.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name),
      );
    } catch {
      return new Set<string>();
    }
  }
  /** One failed purge, read at the catch site (the call and statement group that was running, the error's shape). */
  private failure(error: unknown, principalId: string | null, names: ReadonlySet<string>) {
    const info = principalId === null ? {} : this.describe(principalId);
    return {
      code: safeCode(error),
      phase: this.phase,
      sub: this.sub,
      errorName: errorName(error),
      messageShape: messageShape(
        error instanceof Error ? error.message : typeof error === 'string' ? error : '',
        names,
      ),
      ...(firstFrame(error) ? { at: firstFrame(error)! } : {}),
      ...(tableOf(error) ? { table: tableOf(error)! } : {}),
      ...info,
    };
  }
  /** The fixed labels of a failure that happened just now (this.phase / this.sub are where it broke). */
  private detail(error: unknown, names: ReadonlySet<string>): RetentionFailureDetail {
    const found = this.failure(error, null, names);
    return {
      code: found.code,
      phase: found.phase,
      sub: found.sub,
      errorName: found.errorName,
      messageShape: found.messageShape,
      ...(found.table ? { table: found.table } : {}),
    };
  }
  async sweep(limit = 8) {
    ensure(Number.isSafeInteger(limit) && limit > 0 && limit <= 16, 'WEB_RETENTION_SWEEP_INVALID');
    this.lastError = null;
    // Part 22c: the daily statistics work (cohort close, marker pruning) never blocks or fails a purge.
    try {
      this.stats?.maintain(this.clock.now());
    } catch (error) {
      this.lastError ??= safeCode(error);
    }
    // Part 66: the schema's table names are only needed to describe a failure; read them then, not on every sweep (939 rows).
    let schema: ReadonlySet<string> | null = null;
    const names = () => (schema ??= this.schemaNames());
    // A broken ledger must never stop a purge: the worst case is that nothing is backed off.
    const ledger = await this.memory.load().catch(emptyLedger);
    let dirty = false;
    const groups = new Map<
      string,
      { report: Omit<RetentionReport, 'failed' | 'stuck' | 'backedOff'>; count: number }
    >();
    const stuck = new Set<string>();
    const note = (error: unknown, principalId: string | null) => {
      const found = this.failure(error, principalId, names());
      this.lastError ??= found.code;
      const key = JSON.stringify([
        found.code,
        found.phase,
        found.sub,
        found.errorName,
        found.messageShape,
        found.table,
        found.at,
        found.principalKind,
        found.state,
      ]);
      const group = groups.get(key);
      if (group) {
        group.count++;
        if (found.oldestAgeBucket)
          group.report.oldestAgeBucket = olderBucket(group.report.oldestAgeBucket, found.oldestAgeBucket);
      } else groups.set(key, { report: { event: 'web_retention_failed', step: 'sweep', ...found }, count: 1 });
    };
    // Part 19: delete anonymous review archive rows past their 180 days (batched, idempotent; independent of the flag).
    // A failure here is reported on its own and never keeps the principals below from being purged.
    try {
      this.phase = 'archive';
      this.sub = 'review_archive';
      sweepReviewArchive(this.store, this.clock.now());
    } catch (error) {
      note(error, null);
    }
    const now = this.clock.now();
    // Forget what is no longer pending (purged or gone), then choose who to try: the oldest due principals that are not in backoff.
    const held = (ledger.held ??= {});
    for (const id of new Set([...Object.keys(ledger.failures), ...Object.keys(held)])) {
      const state = this.store.get<{ state: string }>(
        'SELECT state FROM web_guest_retention WHERE principal_id=?',
        id,
      )?.state;
      if (state === undefined || state === 'purged') {
        delete ledger.failures[id];
        delete held[id];
        dirty = true;
      } else if (held[id] && held[id]![1] !== this.codeVersion) {
        // Part 66b: a new code version may purge what the old one could not: each held guest is tried once more.
        delete held[id];
        delete ledger.failures[id];
        dirty = true;
      }
    }
    if (ledger.version !== this.codeVersion) {
      // Part 66b: the first sweep of a new code version retries every failing guest now (see RetentionLedger.version); the count
      // is kept, so a database step that still fails is held at once, as before.
      for (const entry of Object.values(ledger.failures)) entry[1] = 0;
      ledger.version = this.codeVersion;
      dirty = true;
    }
    this.remember(ledger);
    const due = guestPurgeDue(this.store, now, this.graceMs);
    const rows: { principal_id: string }[] = [];
    let backedOff = 0;
    // Part 66: nobody is due and nobody is waiting on a retry: no candidate query at all (the idle alarm's case).
    const guestDue = this.guestDue(now);
    const idle = !this.purging && (guestDue === null || guestDue > now) && Object.keys(ledger.failures).length === 0;
    for (let page = 0; !idle && page < SCAN_PAGES && rows.length < limit; page++) {
      // Part 66: the same candidates as `due.sql`, but each part read through its own index (state, expires_at / last_seen_at)
      // and only then joined to its principal, instead of joining every principal ever created first.
      const found = this.store.all<{ principal_id: string }>(
        `SELECT x.principal_id FROM (${guestCandidatesSql(this.store, due.kept)}) x
        JOIN web_principals p ON p.id=x.principal_id AND p.world_id=x.world_id
        WHERE p.kind='guest' ORDER BY x.expires_at,x.principal_id LIMIT ? OFFSET ?`,
        ...due.args,
        SCAN_PAGE,
        page * SCAN_PAGE,
      );
      for (const row of found) {
        const previous = ledger.failures[row.principal_id];
        if (held[row.principal_id]) continue;
        if (previous && now < previous[1] + backoffDelay(previous[0])) backedOff++;
        else if (rows.length < limit) rows.push(row);
      }
      if (found.length < SCAN_PAGE) break;
    }
    let failed = 0,
      heldNow = 0;
    for (const { principal_id } of rows) {
      this.phase = 'markExpired';
      this.sub = 'start';
      try {
        this.markExpired(principal_id);
        this.clearDatabase(principal_id);
        await this.eraseAudio(principal_id);
        if (ledger.failures[principal_id]) delete ledger.failures[principal_id];
        ledger.lastSuccessAt = this.clock.now();
        dirty = true;
      } catch (error) {
        failed++;
        stuck.add(principal_id);
        const previous = ledger.failures[principal_id];
        const detail = this.detail(error, names());
        const count = (previous?.[0] ?? 0) + 1;
        if (deterministic(this.phase) || count >= HOLD_AFTER_FAILURES) {
          // Part 66b, 无法清除: never retried by the alarm (see RetentionLedger.held); ONE event names why, no id.
          held[principal_id] = [this.clock.now(), this.codeVersion, detail];
          delete ledger.failures[principal_id];
          heldNow++;
        } else ledger.failures[principal_id] = [count, this.clock.now(), detail];
        // One report per cause (as for every failure), with how many guests are held now when one was just held.
        note(error, principal_id);
        dirty = true;
      }
    }
    this.remember(ledger);
    if (dirty) await this.memory.save(ledger).catch(() => {});
    if (rows.length) this.guestDueMemo = null;
    // Part 66: nobody could be purged (each due guest is in backoff or failed again), and the scan saw every candidate: wait for
    // the first backoff to end instead of a due time that is already past (see guestDue).
    this.retryAfter = 0;
    if (rows.length === failed && (failed > 0 || backedOff > 0) && rows.length < limit) {
      let earliest = Infinity;
      for (const [count, at] of Object.values(ledger.failures)) earliest = Math.min(earliest, at + backoffDelay(count));
      if (Number.isFinite(earliest)) this.retryAfter = Math.max(earliest, this.clock.now() + 1_000);
    }
    // Most 4 reports per sweep, the most frequent cause first: a tail full of one repeated line helps nobody.
    for (const group of [...groups.values()].sort((a, b) => b.count - a.count).slice(0, 4))
      this.report?.({
        ...group.report,
        failed: group.count,
        stuck: stuck.size,
        backedOff,
        ...(heldNow ? { held: Object.keys(held).length } : {}),
      } as RetentionReport);
    return { processed: rows.length, failed };
  }
  /** Counts for the operator: how many principals are failing now, how long the oldest has been due, when a purge last completed. */
  async health(): Promise<RetentionHealth> {
    const ledger = await this.memory.load().catch(emptyLedger);
    this.remember(ledger);
    let held = 0;
    for (const id of Object.keys(ledger.held ?? {})) {
      const state = this.store.get<{ state: string }>(
        'SELECT state FROM web_guest_retention WHERE principal_id=?',
        id,
      )?.state;
      if (state !== undefined && state !== 'purged') held++;
    }
    let failing = 0,
      oldest: AgeBucket | undefined;
    const failures: RetentionHealth['failures'] = [];
    for (const id of Object.keys(ledger.failures)) {
      const state = this.store.get<{ state: string }>(
        'SELECT state FROM web_guest_retention WHERE principal_id=?',
        id,
      )?.state;
      if (state === undefined || state === 'purged') continue;
      failing++;
      const bucket = this.describe(id).oldestAgeBucket;
      if (bucket) oldest = olderBucket(oldest, bucket);
      const entry = ledger.failures[id]!;
      // (An entry written before Part 22a2 has no detail until its next failure.)
      if (entry[2]) failures.push({ ...entry[2], count: entry[0] });
    }
    for (const entry of Object.values(ledger.held ?? {}))
      if (entry[2]) failures.push({ ...entry[2], count: 1, held: true });
    failures.sort((a, b) => b.count - a.count);
    return {
      failing,
      held,
      oldestAgeBucket: oldest ?? null,
      lastSuccessAt: ledger.lastSuccessAt,
      failures: failures.slice(0, HEALTH_LIST_LIMIT),
    };
  }
  /**
   * Part 66b, 重试清除 (the owner, on 系统状态): every guest held as 无法清除 is tried once more by the next sweep (which runs at once:
   * the caller wakes the alarm). Returns how many were released. A guest that fails again is held again, with its new reason.
   */
  async retryHeld() {
    const ledger = await this.memory.load().catch(emptyLedger);
    const ids = Object.keys(ledger.held ?? {});
    for (const id of ids) {
      delete ledger.held![id];
      delete ledger.failures[id];
    }
    this.remember(ledger);
    this.retryAfter = 0;
    this.guestDueMemo = null;
    if (ids.length) await this.memory.save(ledger);
    return ids.length;
  }
  /** The player's own deletion request, step 1 (fence + release): the caller is WebPlayerAccounts.deleteAccount. */
  beginDeletion(principalId: string) {
    this.phase = 'markExpired';
    this.sub = 'start';
    this.markExpired(principalId, 'deleted');
  }
  /** Step 2 and 3 of the same audited path (T2 database clear, then F file erase). A failure leaves 'purging' for the alarm. */
  async finishDeletion(principalId: string) {
    this.phase = 'clearDatabase';
    this.sub = 'start';
    try {
      this.clearDatabase(principalId);
      await this.eraseAudio(principalId);
      const ledger = await this.memory.load().catch(emptyLedger);
      if (ledger.failures[principalId]) delete ledger.failures[principalId];
      ledger.lastSuccessAt = this.clock.now();
      await this.memory.save(ledger).catch(() => {});
    } catch (error) {
      // The caller must not turn a deletion into an error page, so it swallows this; the alarm resumes the purge.
      const found = this.failure(error, principalId, this.schemaNames());
      const ledger = await this.memory.load().catch(emptyLedger);
      ledger.failures[principalId] = [
        (ledger.failures[principalId]?.[0] ?? 0) + 1,
        this.clock.now(),
        {
          code: found.code,
          phase: found.phase,
          sub: found.sub,
          errorName: found.errorName,
          messageShape: found.messageShape,
          ...(found.table ? { table: found.table } : {}),
        },
      ];
      await this.memory.save(ledger).catch(() => {});
      this.report?.({ event: 'web_retention_failed', step: 'deletion', ...found, failed: 1, stuck: 1 });
      throw error;
    }
  }
  /**
   * T1. reason 'deleted' is the player's own request (删除我的账号 / 清除本设备的体验数据): it replaces the time condition
   * and nothing else, so the same fencing, release and audit steps run.
   */
  markExpired(principalId: string, reason: 'expired' | 'deleted' = 'expired') {
    this.phase = 'markExpired';
    this.sub = 'scope';
    this.store.transaction(() => {
      const row = this.guest(principalId),
        now = this.clock.now();
      if (['purging', 'purged'].includes(row.state)) return;
      this.sub = 'state';
      if (reason === 'deleted')
        ensure(['unstarted', 'active', 'protected'].includes(row.state), 'WEB_RETENTION_NOT_EXPIRED');
      else {
        // A guest with an email login is purged for inactivity, not at trial end (web-player-purge.ts).
        const lastSeen = playerLastSeenAt(this.store, principalId);
        ensure(
          lastSeen === null
            ? row.state === 'active' &&
                row.expires_at !== null &&
                row.expires_at + this.graceMs <= now &&
                !bonusKeepsGuest(this.store, principalId)
            : (row.state === 'active' || row.state === 'unstarted') && lastSeen + PLAYER_INACTIVE_MS <= now,
          'WEB_RETENTION_NOT_EXPIRED',
        );
      }
      // Part 19 (flag CHAT_REVIEW_ENABLED): the anonymous transcript copy is made HERE, in the transaction that starts the
      // purge and before anything is cleared, so a crash can neither lose the copy nor leave content without one. A purge
      // resumed later finds state 'purging' above and returns before this line: it never archives twice.
      this.sub = 'review_archive';
      if (this.store.chatReview === true && chatReviewTablesExist(this.store))
        archivePlayerChats(this.store, principalId, row.world_id, now);
      // Part 22c: the purge STARTS here (T1), once per principal - the 'purging' / 'purged' return above and this transaction see
      // to that. Counted by why it started: the player's own deletion, 180 days without a visit (a login), or an ended trial.
      this.sub = 'stats';
      recordStat(
        this.store,
        reason === 'deleted'
          ? 'purge_deleted'
          : playerLastSeenAt(this.store, principalId) !== null
            ? 'purge_inactive'
            : 'purge_expired',
        now,
      );
      // The table only allows a purging row that has a trial window; a never-started guest gets a one-ms one.
      this.sub = 'retention_row';
      this.store.run(
        `UPDATE web_guest_retention SET state='purging',revision=revision+1,
        started_at=coalesce(started_at,?),expires_at=coalesce(expires_at,?) WHERE principal_id=?`,
        now,
        now + 1,
        principalId,
      );
      // Part 17f: the address is free from here on, whatever happens to the heavier clear that follows.
      this.sub = 'player_logins';
      releasePlayerLogin(this.store, principalId);
      this.sub = 'operations';
      for (const operation of this.store.all<{
        id: string;
        status: string;
        ip_window_id: string | null;
        metering_type: string;
      }>(
        "SELECT * FROM web_operations WHERE principal_id=? AND world_id=? AND quota_state='reserved'",
        principalId,
        row.world_id,
      )) {
        ensure(
          this.store.run(
            `UPDATE web_operations SET status='failed',quota_state='released',failure_code='TRIAL_EXPIRED',
          stage_version=stage_version+1,lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL
          WHERE id=? AND status NOT IN ('published','cancelled','failed') AND quota_state='reserved'`,
            operation.id,
          ).changes === 1,
          'WEB_RETENTION_STALE',
        );
        recordReplyEnd(this.store, {
          operationId: operation.id,
          now,
          from: operation.status,
          cause: { reason: 'fixed', code: 'TRIAL_EXPIRED', stage: 'end-reconcile' },
        });
        // An entitled operation of a guest has no trial slot to give back, whatever entitled it: a deletion on request, a free
        // allowance outside the counters (the signup bonus, trial replies 4-5), points, a key holder's free reply or the player's
        // own key. Part 66b: before, only the first two were accepted here and an expired guest with any other entitled reply
        // still reserved (a points or BYOK reply left open) failed WEB_RETENTION_SCOPE_UNSAFE on every sweep, for ever. Its
        // budget hold is settled below like any other.
        if (operation.metering_type === 'entitled') {
          ensure(operation.ip_window_id === null, 'WEB_RETENTION_SCOPE_UNSAFE');
          continue;
        }
        ensure(operation.metering_type === 'trial' && operation.ip_window_id, 'WEB_RETENTION_SCOPE_UNSAFE');
        // Part 66b: the trial reservation is given back where it is still counted. Before, a counter already at zero (a window
        // or quota row that is gone, a counter that drifted) refused the purge with WEB_QUOTA_STATE_INVALID on every sweep: the
        // guest's data stayed, for a counter that only exists to limit this guest's trial.
        releaseTrialReservationTolerant(this.store, operation.ip_window_id, principalId);
      }
      this.sub = 'provider_attempts';
      const ledger = new WebProviderOffline(this.store, this.clock);
      for (const attempt of this.store.all<{
        operation_id: string;
        phase: 'draft' | 'review' | 'speech';
        ordinal: number;
        player_id: string;
        conversation_id: string;
        character_id: string;
        input_message_id: string;
        state: string;
      }>(
        "SELECT * FROM web_provider_attempts WHERE principal_id=? AND world_id=? AND state IN ('not_sent','sent')",
        principalId,
        row.world_id,
      )) {
        const key = { operationId: attempt.operation_id, phase: attempt.phase, ordinal: attempt.ordinal };
        const scope = {
          principalId,
          worldId: row.world_id,
          playerId: attempt.player_id,
          conversationId: attempt.conversation_id,
          characterId: attempt.character_id,
          inputMessageId: attempt.input_message_id,
        };
        if (attempt.state === 'not_sent') ledger.releaseUnsent(key, scope);
        else {
          ledger.markUnknown(key, scope);
          markExternalAttemptsUnknown(this.store, {
            operationId: attempt.operation_id,
            phase: attempt.phase,
            ordinal: attempt.ordinal,
          });
        }
      }
    });
  }
  clearDatabase(principalId: string) {
    this.phase = 'clearDatabase';
    this.sub = 'scope';
    this.store.transaction(() => {
      const row = this.guest(principalId),
        world = row.world_id;
      ensure(row.state === 'purging' || row.state === 'purged', 'WEB_RETENTION_NOT_PURGING');
      if (row.db_cleared_at !== null) return;
      ensure(
        row.state === 'purging' &&
          this.store.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys === 1 &&
          this.store.get<{ policy_json: string }>('SELECT policy_json FROM worlds WHERE id=?', world)?.policy_json ===
            '{}' &&
          !this.store.get('SELECT 1 FROM web_principals WHERE world_id=? AND id<>?', world, principalId) &&
          !this.store.get('SELECT 1 FROM web_retention_purge_gate'),
        'WEB_RETENTION_SCOPE_UNSAFE',
      );
      this.sub = 'audit_source';
      auditWebLifecycleWorld(this.store, world, 'source', 'provider');
      this.sub = 'media_intent';
      for (const table of ['web_provider_outputs', 'web_provider_media_assets'])
        ensure(
          !this.store.get(
            `SELECT 1 FROM ${table} m
        JOIN web_operations o ON o.id=m.operation_id WHERE o.world_id=? AND m.audio_ref_json IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM cf_web_audio_objects c WHERE c.operation_id=m.operation_id AND c.ordinal=m.ordinal
          AND c.principal_id=o.principal_id AND c.world_id=o.world_id AND c.reference_json=m.audio_ref_json) LIMIT 1`,
            world,
          ),
          'WEB_RETENTION_MEDIA_INTENT_REQUIRED',
        );
      this.sub = 'purge_gate';
      this.store.run('INSERT INTO web_retention_purge_gate VALUES (?,?,?)', principalId, world, row.revision);
      const operations = 'SELECT id FROM web_operations WHERE principal_id=? AND world_id=?';
      for (const table of ['web_local_events', 'web_user_events']) {
        this.sub = table;
        this.store.run(`DELETE FROM ${table} WHERE principal_id=? AND world_id=?`, principalId, world);
      }
      for (const table of [
        'web_publication_items',
        'web_publications',
        'web_provider_media_assets',
        'web_provider_voice_segments',
        'web_provider_candidates',
        'web_provider_outputs',
        'web_local_text_outputs',
        'web_local_audio_outputs',
        'web_v7_candidates',
        'web_v7_requests',
        'web_input_snapshots',
        'web_reviewed_candidates',
        'web_private_audio_assets',
        'web_synthetic_voice_segments',
        'web_stage_attempts',
      ]) {
        this.sub = table;
        this.store.run(`DELETE FROM ${table} WHERE operation_id IN (${operations})`, principalId, world);
      }
      this.sub = 'embed_holds';
      releaseUnsentEmbedHolds(this.store, world);
      // Co-creation ideas (schema 117) are the player's data and go with the player.
      this.sub = 'cocreation';
      purgeCocreation(this.store, { principalId });
      // The email login (schema 118) and the nickname 名片 revisions it wrote are the player's data too.
      purgePlayerLogins(
        this.store,
        { principalId, worldId: world, now: this.clock.now() },
        (group) => void (this.sub = group),
      );
      for (const table of [
        'memory_facts',
        'memory_embeddings',
        'web_embed_attempts',
        'memory_episode_sources',
        'memory_mentions',
        'memory_episodes',
        'memory_corrections',
        'memory_catalog',
        'memory_context_versions',
        'memory_topics',
        'relationship_corrections',
        'relationship_reviews',
        'relationship_events',
        'relationship_job_contexts',
        'relationship_daily_budgets',
        'relationship_states',
        'scene_events',
        'scene_job_contexts',
        'scene_end_requests',
        'scene_states',
        'job_evidence_snapshots',
        'dialogue_bubbles',
        'outbox',
      ]) {
        this.sub = table;
        if (!LATE_TABLES.has(table) || embeddingTableExists(this.store, table))
          this.store.run(`DELETE FROM ${table} WHERE world_id=?`, world);
      }
      this.sub = 'jobs';
      this.store.run('UPDATE jobs SET published_message_id=NULL WHERE world_id=?', world);
      this.store.run('DELETE FROM jobs WHERE world_id=?', world);
      this.sub = 'operations_scrub';
      for (const operation of this.store.all<{ id: string; payload_hash: string }>(
        'SELECT id,payload_hash FROM web_operations WHERE principal_id=? AND world_id=?',
        principalId,
        world,
      ))
        this.store.run(
          'UPDATE web_operations SET input_message_id=NULL,payload_hash=? WHERE id=?',
          webReceiptDigest(this.store, 'receipt', `purged-payload\0${operation.payload_hash}`),
          operation.id,
        );
      this.sub = 'external_attempts';
      for (const attempt of this.store.all<{
        operation_id: string;
        stage: string;
        phase: string;
        ordinal: number;
        receipt_json: string | null;
        usage_json: string | null;
      }>(
        `SELECT * FROM web_external_attempts
        WHERE operation_id IN (${operations}) AND dispatch_state='known'`,
        principalId,
        world,
      ))
        this.store.run(
          `UPDATE web_external_attempts SET receipt_json=NULL,usage_json=NULL,receipt_digest=coalesce(receipt_digest,?),usage_digest=coalesce(usage_digest,?)
          WHERE operation_id=? AND stage=? AND phase=? AND ordinal=?`,
          attempt.receipt_json === null ? null : webReceiptDigest(this.store, 'receipt', attempt.receipt_json),
          attempt.usage_json === null ? null : webReceiptDigest(this.store, 'usage', attempt.usage_json),
          attempt.operation_id,
          attempt.stage,
          attempt.phase,
          attempt.ordinal,
        );
      this.sub = 'broadcast';
      purgeBroadcastWorld(this.store, world);
      // Part 45: the world's share links and their requests.
      purgeShareWorld(this.store, world);
      // Part 63: the world's players' API keys (sealed values), their selection, voice counts and frozen BYOK replies.
      purgeByokWorld(this.store, world);
      // Part 36: the world's turn rows, ratings and their request rows.
      purgeTurnsWorld(this.store, world);
      purgeFeedbackWorld(this.store, world);
      // The world's chat resets (which beat, when).
      purgeChatResetsWorld(this.store, world);
      this.sub = 'messages';
      this.store.run('DELETE FROM messages WHERE world_id=?', world);
      this.sub = 'contacts';
      this.store.run('UPDATE contacts SET state_json=? WHERE world_id=?', JSON.stringify(emptySession()), world);
      this.store.run("UPDATE world_characters SET relationship='new' WHERE world_id=?", world);
      // The principal's 'access' events (trigger web_local_access_update) are the player's rows too.
      this.sub = 'web_local_events';
      this.store.run('DELETE FROM web_local_events WHERE principal_id=? AND world_id=?', principalId, world);
      this.sub = 'audit_cleared';
      this.store.run('DELETE FROM web_retention_purge_gate WHERE principal_id=?', principalId);
      auditWebLifecycleWorld(this.store, world, 'cleared', 'provider');
      // Part 66b: no full PRAGMA foreign_key_check here any more. It read the WHOLE database once per purged guest (a cost that grew
      // with every table), and any violation anywhere - in rows of other players - refused this guest's purge. SQLite enforces every
      // foreign key on each write of this transaction (`PRAGMA foreign_keys=1` is asserted at its start), so a delete that would
      // leave a dangling row fails right there; the full check runs once per deploy and on demand (web-cost66b-schema.ts).
      this.sub = 'retention_row';
      this.store.run(
        'UPDATE web_guest_retention SET db_cleared_at=?,revision=revision+1 WHERE principal_id=?',
        this.clock.now(),
        principalId,
      );
    });
  }
  async eraseAudio(principalId: string) {
    this.phase = 'eraseAudio';
    this.sub = 'scope';
    const row = this.guest(principalId);
    ensure(['purging', 'purged'].includes(row.state) && row.db_cleared_at !== null, 'WEB_RETENTION_DB_NOT_CLEARED');
    for (const intent of this.store.all<ObjectIntent>(
      `SELECT * FROM cf_web_audio_objects
      WHERE principal_id=? AND world_id=? AND erased_at IS NULL ORDER BY operation_id,ordinal`,
      principalId,
      row.world_id,
    )) {
      this.sub = 'audio_objects';
      const reference = JSON.parse(intent.reference_json) as MediaObjectReference;
      const authorize = async () => {
        const current = this.guest(principalId);
        ensure(
          ['purging', 'purged'].includes(current.state) &&
            current.db_cleared_at !== null &&
            current.world_id === row.world_id &&
            this.store.get(
              'SELECT 1 FROM cf_web_audio_objects WHERE operation_id=? AND ordinal=? AND principal_id=? AND world_id=? AND reference_json=?',
              intent.operation_id,
              intent.ordinal,
              principalId,
              row.world_id,
              intent.reference_json,
            ),
          'WEB_RETENTION_SCOPE_UNSAFE',
        );
        const a = this.store.get<{
          player_id: string;
          conversation_id: string;
          character_id: string;
          input_message_id: string;
        }>(
          "SELECT * FROM web_provider_attempts WHERE operation_id=? AND phase='speech' AND ordinal=? AND principal_id=? AND world_id=?",
          intent.operation_id,
          intent.ordinal,
          principalId,
          row.world_id,
        );
        ensure(a, 'WEB_RETENTION_SCOPE_UNSAFE');
        checkAudioReference(
          reference,
          speechObjectScope(this.store, intent.operation_id, intent.ordinal, {
            principalId,
            worldId: row.world_id,
            playerId: a.player_id,
            conversationId: a.conversation_id,
            characterId: a.character_id,
            inputMessageId: a.input_message_id,
          }),
        );
      };
      await this.store.providerAudio!.erase(reference, authorize);
      this.store.run(
        'UPDATE cf_web_audio_objects SET erased_at=? WHERE operation_id=? AND ordinal=? AND erased_at IS NULL',
        this.clock.now(),
        intent.operation_id,
        intent.ordinal,
      );
    }
    this.sub = 'retention_row';
    this.store.transaction(() => {
      this.guest(principalId);
      ensure(
        !this.store.get(
          'SELECT 1 FROM cf_web_audio_objects WHERE principal_id=? AND world_id=? AND erased_at IS NULL',
          principalId,
          row.world_id,
        ),
        'WEB_RETENTION_FILES_PENDING',
      );
      this.store.run(
        "UPDATE web_guest_retention SET state='purged',revision=revision+1 WHERE principal_id=? AND state='purging' AND db_cleared_at IS NOT NULL",
        principalId,
      );
    });
  }
}

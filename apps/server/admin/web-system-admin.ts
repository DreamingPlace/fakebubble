import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import {
  hasPointsPermission,
  hasStatsPermission,
  hasSystemPermission,
} from '../../../packages/contracts/web-admin-permissions.ts';
import {
  BUDGET_TOPUP_LIMITS,
  type FailedRepliesView,
  type SystemByok,
  type SystemIntegrity,
  type SystemReplyEnds,
} from '../../../packages/contracts/web-system.ts';
import type {
  BudgetTopUpResult,
  OverviewView,
  PointsGrantResult,
  PointsPreview,
  PointsResetResult,
  PriceRenewalRow,
  RenewPricesResult,
} from '../../../packages/contracts/web-system.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import type {
  ChartView,
  CostsView,
  PlayerStatsView,
  SpendRecentView,
  SpendView,
} from '../../../packages/contracts/web-stats.ts';
import {
  cocreationPointsTablesExist,
  readCocreationPoints,
  saveCocreationPoints,
} from '../cocreation/web-cocreation-points.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import type { ModelFlags } from '../admission/web-model-settings.ts';
import { bucketProviders } from '../budget/web-provider-budget-contract.ts';
import type { PriceRenewal } from '../generation/web-provider-configuration.ts';
import type { WebAccountAdmin } from './web-account-admin.ts';
import { once, requestHash, type WebSecurityCounters } from './web-admin-actions.ts';
import {
  findUnknownCall,
  parseUnknownCallCode,
  readUnknownCalls,
  unknownCallCode,
  type UnknownCallsView,
} from './web-unknown-calls.ts';
import { WebProviderOffline } from '../generation/web-provider-offline.ts';
import { ledgerRow, reconcileUnknownRow, settleSharedRow, SHARED_ENTRY_MISSING } from '../budget/web-unknown-bill.ts';
import { reserveMayLand } from '../budget/web-recovery-pass.ts';
import { markAttemptSettled } from '../budget/web-cost66b-schema.ts';
import { budgetAttempt } from '../budget/web-provider-budget-contract.ts';
import {
  emailDigest,
  grantToPlayers,
  highestMicrosPerPoint,
  parseAmount,
  parseNote,
  parseTarget,
  requirePoints,
  resetAll,
  selectPlayers,
} from './web-points-admin.ts';
import { readFailedReplies, readReplyEndsWeek } from './web-failed-replies.ts';
import { readOverview, readSystemStatus, type WebSystemSources } from './web-system-status.ts';
import { parseGroupSettings, readGroupSettings, writeGroupSettings } from '../groups/web-group-settings.ts';
import type { GroupSettings, GroupSettingsView } from '../../../packages/contracts/web-groups.ts';
import { readNaturalWriter, writeNaturalWriter } from '../generation/web-natural-writer.ts';
import { readWriter, writeWriter } from '../generation/web-writer-setting.ts';
import { isWriterChoice } from '../../../packages/contracts/web-writer.ts';
import { isSiteVoiceModel } from '../../../packages/contracts/audio.ts';
import type { VoiceModelSaveResult, VoiceModelView } from '../../../packages/contracts/voice-model.ts';
import {
  readVoiceModelView,
  siteVoiceModel,
  speechPriceInForce,
  voiceModelSettingExists,
  writeVoiceModel,
} from '../generation/web-voice-model-setting.ts';
import type {
  NaturalWriterSaveResult,
  NaturalWriterView,
  WriterSaveResult,
  WriterSettingView,
} from '../../../packages/contracts/web-writer.ts';
import {
  costsCsv,
  parseChart,
  parseRange,
  playerStatsCsv,
  readChart,
  readCosts,
  readOverviewStats,
  readPlayerStats,
  readSpend,
  readSpendRecent,
  parseRecentRange,
} from './web-stats-admin.ts';

type Auth = { cookie: unknown; csrf: unknown; origin: unknown };
type Store = BusinessStore & ModelFlags & Pick<WebRuntimeStore, 'groupChat'>;
/** What the Worker gives the console beyond reading: the same price renewal the operator runs, and the budget Worker's top-up. */
export interface WebSystemOps extends WebSystemSources {
  renewPrices(): PriceRenewal[];
  topUp?(requestId: string, provider: 'deepseek' | 'fish', micros: number): Promise<BudgetTopUpResult>;
  /** The shared budget, for the owner's 已按账单核对. Without one (a local harness) there is nothing to check or to settle. */
  shared?: {
    /** The reservation as the shared budget has it, or undefined when it has none. */
    read(id: string, fingerprint: string): Promise<unknown>;
    /** Settle a player's call at the amount of its stored attempt; recoverKnown repairs a failed settle on the next start. */
    settleAttempt(key: { operationId: string; phase: string; ordinal: number }): Promise<void>;
    /** Settle a call of a console ledger with the stored row's own reservation and amount; its next recovery pass repairs a failure. */
    settle(id: string, fingerprint: string, micros: number, receipt: unknown): Promise<void>;
  };
  /** Record the full foreign-key check as the operator's result for this version; a harness may omit it. */
  checkForeignKeys?(): NonNullable<SystemIntegrity>;
  /** Release held guest purges for the normal sweep to retry, returning only the count. */
  retryHeldPurges?(): Promise<number>;
}
const object = (value: unknown) => {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST');
  return value as Record<string, unknown>;
};
const exactly = (value: unknown, keys: string[]) => {
  const body = object(value);
  ensure(Object.keys(body).sort().join(',') === [...keys].sort().join(','), 'INVALID_REQUEST');
  return body;
};
class Rollback extends Error {
  readonly value: unknown;
  constructor(value: unknown) {
    super('ROLLBACK');
    this.value = value;
  }
}

/**
 * The console's system pages share the business object as their sole writer. Check session, CSRF, Origin and
 * the action's permission before reading the body so a refused administrator learns nothing about the input.
 * A grant never substitutes for ownership on owner-only actions. Audit lookups use a keyed digest, not an email.
 */
export class WebSystemAdmin {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly admin: WebAccountAdmin;
  private readonly ops: WebSystemOps | undefined;
  private readonly security: WebSecurityCounters;
  private readonly emailKey: Buffer;
  /** Read shares through an optional counter callback so this view never receives individual share records. */
  private shareStats: (() => { created: number; opened: number; expired: number; active: number }) | null = null;
  enableShares(stats: () => { created: number; opened: number; expired: number; active: number }) {
    this.shareStats = stats;
  }
  /** Expose only BYOK provider counts and daily voice-cap hits, never keys, identifiers or messages. */
  private byokCounts: (() => SystemByok | null) | null = null;
  enableByok(counts: () => SystemByok | null) {
    this.byokCounts = counts;
  }
  constructor(
    store: BusinessStore,
    clock: Clock,
    admin: WebAccountAdmin,
    options: { ops?: WebSystemOps | undefined; security: WebSecurityCounters; emailKey: Buffer },
  ) {
    this.store = store as Store;
    this.clock = clock;
    this.admin = admin;
    this.ops = options.ops;
    this.security = options.security;
    this.emailKey = options.emailKey;
  }
  private actor(auth: Auth, need: 'any' | 'system' | 'points' | 'stats' | 'owner') {
    const actor = this.admin.authorize(auth.cookie, auth.csrf, auth.origin);
    if (need === 'any') return actor;
    if (need === 'owner') {
      ensure(actor.role === 'owner', 'ADMIN_OWNER_REQUIRED');
      return actor;
    }
    const granted = this.admin.session(auth.cookie).member.permissions;
    ensure(
      actor.role === 'owner' ||
        (need === 'system'
          ? hasSystemPermission(granted)
          : need === 'stats'
            ? hasStatsPermission(granted)
            : hasPointsPermission(granted)),
      'ADMIN_PERMISSION_REQUIRED',
    );
    return actor;
  }
  private audit(actorId: string, action: string, target: string) {
    this.store.run(
      'INSERT INTO web_admin_audit(actor_id,action,target_id,created_at) VALUES (?,?,?,?)',
      actorId,
      action,
      target,
      this.clock.now(),
    );
  }

  /** 概览: any administrator who can log in. */
  async overview(auth: Auth): Promise<OverviewView> {
    const actor = this.actor(auth, 'any');
    const view = await readOverview(this.store, this.clock.now(), this.ops);
    // These overview totals come from player and spending statistics and must not bypass stats.read.
    const stats =
      actor.role === 'owner' || hasStatsPermission(this.admin.session(auth.cookie).member.permissions)
        ? readOverviewStats(this.store, this.clock.now())
        : null;
    return { ...view, stats };
  }

  /** 玩家统计: the owner or stats.read. The range is read AFTER the permission, like every administrator body. */
  playerStats(auth: Auth, input: unknown): PlayerStatsView {
    this.actor(auth, 'stats');
    return readPlayerStats(this.store, this.clock.now(), parseRange(exactly(input, ['range']).range));
  }
  /** 导出表格 of the same table: a CSV with a UTF-8 BOM; the administrator, the range and the row count are audited. */
  exportPlayerStats(auth: Auth, input: unknown) {
    const actor = this.actor(auth, 'stats');
    const view = readPlayerStats(this.store, this.clock.now(), parseRange(exactly(input, ['range']).range));
    this.audit(actor.memberId, 'stats-export:players', `${view.range}d/${view.days.length}`);
    return { csv: playerStatsCsv(view), rows: view.days.length };
  }
  /** 消耗表: the owner or stats.read. */
  costs(auth: Auth, input: unknown): CostsView {
    this.actor(auth, 'stats');
    return readCosts(this.store, this.clock.now(), parseRange(exactly(input, ['range']).range));
  }
  /** Return aggregate counts for the overview chart, not individual replies or chat-user records. */
  chart(auth: Auth, input: unknown): ChartView {
    this.actor(auth, 'stats');
    const { metric, range } = parseChart(exactly(input, ['metric', 'range']));
    return readChart(this.store, this.clock.now(), metric, range);
  }
  /** Keep spend in USD micros and include the display rate so the console can present the same totals by user type. */
  spendByType(auth: Auth, input: unknown): SpendView {
    this.actor(auth, 'stats');
    return readSpend(
      this.store,
      this.clock.now(),
      parseRange(exactly(input, ['range']).range),
      this.ops?.alertDailySpendMicros?.() ?? null,
    );
  }
  /** 消耗表's short ranges: the last 1 / 12 / 24 / 48 hours of ledger charges. Read-only. */
  spendRecent(auth: Auth, input: unknown): SpendRecentView {
    this.actor(auth, 'stats');
    return readSpendRecent(this.store, this.clock.now(), parseRecentRange(exactly(input, ['range']).range));
  }
  exportCosts(auth: Auth, input: unknown) {
    const actor = this.actor(auth, 'stats');
    const view = readCosts(this.store, this.clock.now(), parseRange(exactly(input, ['range']).range));
    this.audit(actor.memberId, 'stats-export:costs', `${view.range}d/${view.rows.length}`);
    return { csv: costsCsv(view), rows: view.rows.length };
  }

  /**
   * Show held calls for reconciliation without changing their reservations. Read-only; the owner or system.read.
   * Per call: a short pseudonymous code, provider, model, stage, the held amount, its age and the error code. No id, no email, no
   * nickname, no IP hash, no content.
   */
  unknownCalls(auth: Auth, input: unknown): UnknownCallsView {
    this.actor(auth, 'system');
    exactly(input, []);
    return readUnknownCalls(this.store, this.clock.now());
  }
  /**
   * 回复结束: the last 7 UTC days of how replies ended, with group chat today and in the last 24 hours; the owner or system.read. Its own
   * call because it reads every hour of the week and every reply of the day, and 系统状态 reloads every minute. Read-only, counts only;
   * null where the record is not installed.
   */
  replyEnds(auth: Auth, input: unknown): { replyEnds: SystemReplyEnds | null } {
    this.actor(auth, 'system');
    exactly(input, []);
    return { replyEnds: readReplyEndsWeek(this.store, this.clock.now()) };
  }
  /**
   * 失败回复诊断: past failed replies explained from the rows already stored (read-only; the owner or system.read). Conversations
   * are labelled C1, C2, … in the answer only: no id, no email, no nickname, no IP hash and no message content.
   */
  failedReplies(auth: Auth, input: unknown): FailedRepliesView {
    this.actor(auth, 'system');
    exactly(input, []);
    return readFailedReplies(this.store, this.clock.now());
  }
  /**
   * Only the owner can settle a held call, one at a time, after checking the bill: use the held amount or a lower
   * billed amount in USD micros. Settle the shared budget at the same amount. A call the shared budget has no entry for is settled
   * without it: a player's call at the usual amounts, a call made in the console at 0 only and once its reserve can no longer land.
   */
  async unknownResolve(auth: Auth, input: unknown) {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId', 'code', 'settledMicros']);
    const ref = parseUnknownCallCode(body.code);
    const call = findUnknownCall(this.store, ref);
    if (!call) {
      // Already settled: the same click again (same request id) answers what it answered; anything else is not found.
      const settledBefore = this.store.get<{ held_micros: number }>(
        'SELECT held_micros FROM web_unknown_resolutions WHERE ref=?',
        ref,
      );
      ensure(settledBefore, 'UNKNOWN_CALL_NOT_FOUND');
      const replayed = body.settledMicros === 'held' ? settledBefore.held_micros : body.settledMicros;
      return once(
        this.store,
        this.clock.now(),
        {
          requestId: body.requestId,
          action: 'unknown-resolve',
          hash: requestHash({ action: 'unknown-resolve', ref, settled: replayed }),
          adminId: actor.memberId,
        },
        () => {
          throw new DomainError('UNKNOWN_CALL_NOT_FOUND');
        },
      );
    }
    const heldMicros = call.live ? call.live.held_micros : call.console.row.held_micros;
    const settled = body.settledMicros === 'held' ? heldMicros : body.settledMicros;
    ensure(
      typeof settled === 'number' && Number.isSafeInteger(settled) && settled >= 0 && settled <= heldMicros,
      'INVALID_REQUEST',
    );
    const key = call.live
      ? { operationId: call.live.operation_id, phase: call.live.phase, ordinal: call.live.ordinal }
      : null;
    const { shared } = this.ops ?? {};
    const reservation = key
      ? budgetAttempt(this.store, key)
      : {
          id: call.console!.row.budget_id as string,
          fingerprint: call.console!.row.fingerprint as string,
        };
    // Nothing is settled before the shared budget says what it has. A player's call whose reserve is lost is never sent and never
    // UNKNOWN, so without an entry the budget lost its record and there may be a bill. A console call goes UNKNOWN when its reserve
    // is lost: without an entry it never reached the provider, so 0 is the only true amount, unless the reserve is still on its way.
    let sharedEntry: typeof SHARED_ENTRY_MISSING | undefined;
    if (shared) {
      try {
        if (!(await shared.read(reservation.id, reservation.fingerprint))) sharedEntry = SHARED_ENTRY_MISSING;
      } catch {
        throw new DomainError('BUDGET_UNAVAILABLE');
      }
      if (sharedEntry && call.console) {
        ensure(!reserveMayLand(call.console.row.created_at, this.clock.now()), 'UNKNOWN_CALL_TOO_RECENT');
        ensure(settled === 0, 'UNKNOWN_CALL_NOT_SENT');
      }
    }
    const result = once(
      this.store,
      this.clock.now(),
      {
        requestId: body.requestId,
        action: 'unknown-resolve',
        hash: requestHash({ action: 'unknown-resolve', ref, settled }),
        adminId: actor.memberId,
      },
      () => {
        // Another click may have settled it while the shared budget was read.
        ensure(findUnknownCall(this.store, ref), 'UNKNOWN_CALL_NOT_FOUND');
        if (key) {
          new WebProviderOffline(this.store, this.clock).reconcileUnknown(key, settled, sharedEntry);
          if (sharedEntry) markAttemptSettled(this.store, key, reservation.id);
        } else {
          const { ledger, key: consoleKey } = call.console!;
          reconcileUnknownRow(this.store, ledger, consoleKey, settled, this.clock.now(), sharedEntry);
        }
        this.store.run(
          'INSERT INTO web_unknown_resolutions(ref,held_micros,settled_micros,member_id,resolved_at) VALUES (?,?,?,?,?)',
          ref,
          heldMicros,
          settled,
          actor.memberId,
          this.clock.now(),
        );
        this.audit(actor.memberId, 'unknown-resolve', unknownCallCode(ref));
        return { code: unknownCallCode(ref), heldMicros, settledMicros: settled };
      },
    );
    if (!shared || sharedEntry) return result;
    // The shared budget, after the local settlement; a failure is repaired at the next start (recoverKnown, or the console
    // ledger's recovery pass) and reported.
    try {
      if (key) await shared.settleAttempt(key);
      else {
        const { ledger, key: consoleKey } = call.console!;
        await settleSharedRow(this.store, ledger, ledgerRow(this.store, ledger, consoleKey)!, (...args) =>
          shared.settle(...args),
        );
      }
    } catch {
      throw new DomainError('BUDGET_UNAVAILABLE');
    }
    return result;
  }

  /** 系统状态: the owner or system.read. Read-only. */
  status(auth: Auth) {
    this.actor(auth, 'system');
    const now = this.clock.now();
    const byok = this.byokCounts?.() ?? null;
    return readSystemStatus(this.store, now, this.ops, {
      security: this.security.read(now),
      ...(this.shareStats ? { shares: this.shareStats() } : {}),
      ...(byok ? { byok } : {}),
    });
  }

  /**
   * 技术指标: the newest `days` UTC days (1–31), the owner or system.read. Its own call because it reads every reply and model call
   * of those days, far more than the rest of 系统状态, which reloads every minute. Read-only.
   */
  stageLatency(auth: Auth, input: unknown) {
    this.actor(auth, 'system');
    return this.admin.stageLatencyRows(exactly(input, ['days']).days);
  }

  /**
   * Owner-only and idempotent by request ID so repeating the integrity check request cannot duplicate its audit row.
   * Record only the violation count, not the rows, for the system status view.
   */
  integrityCheck(auth: Auth, input: unknown): NonNullable<SystemIntegrity> & { duplicate?: boolean } {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId']);
    const run = this.ops?.checkForeignKeys;
    ensure(run, 'SYSTEM_UNAVAILABLE');
    return once(
      this.store,
      this.clock.now(),
      {
        requestId: body.requestId,
        action: 'integrity-check',
        hash: requestHash({ action: 'integrity-check' }),
        adminId: actor.memberId,
      },
      () => {
        const result = run();
        this.audit(actor.memberId, 'integrity-checked', String(result.violations));
        return result;
      },
    );
  }
  /** Each owner action releases held purges again, so no request ID; the audit records only the count. */
  async retentionRetry(auth: Auth, input: unknown): Promise<{ released: number }> {
    const actor = this.actor(auth, 'owner');
    exactly(input ?? {}, []);
    const retry = this.ops?.retryHeldPurges;
    ensure(retry, 'SYSTEM_UNAVAILABLE');
    const released = await retry();
    this.audit(actor.memberId, 'purges-retried', String(released));
    return { released };
  }

  /** 回复写法 (owner only): which writer NEW replies freeze. A reply in flight keeps the writer it started with. */
  writerRead(auth: Auth, input: unknown): WriterSettingView {
    this.actor(auth, 'owner');
    exactly(input ?? {}, []);
    return { writer: readWriter(this.store), available: true };
  }

  /**
   * 回复写法 (owner only), idempotent per request id, one audit row (who, when, the value; never content). The session, CSRF and
   * Origin are checked by `actor` before the body is read.
   */
  writerSave(auth: Auth, input: unknown): WriterSaveResult {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId', 'writer']);
    ensure(isWriterChoice(body.writer), 'INVALID_REQUEST');
    const writer = body.writer;
    const result = once(
      this.store,
      this.clock.now(),
      {
        requestId: body.requestId,
        action: 'writer-save',
        hash: requestHash({ action: 'writer-save', writer }),
        adminId: actor.memberId,
      },
      () => {
        const before = readWriter(this.store);
        writeWriter(this.store, this.clock.now(), actor.memberId, writer);
        this.audit(actor.memberId, 'writer-set', `${before}>${writer}`);
        return { writer, available: true };
      },
    );
    return result;
  }

  /** 自然度新版 (实验): any administrator may read it (the page shows it read-only to them); `canChange` is the owner. */
  naturalWriterRead(auth: Auth, input: unknown): NaturalWriterView {
    const actor = this.actor(auth, 'any');
    exactly(input ?? {}, []);
    return {
      enabled: readNaturalWriter(this.store),
      writer: readWriter(this.store),
      canChange: actor.role === 'owner',
    };
  }

  /**
   * 自然度新版 (owner only), idempotent per request id, one audit row (who, when, the change; never content). The session, CSRF and
   * Origin are checked by `actor` before the body is read. It changes only what new replies freeze; a reply in flight keeps its path.
   */
  naturalWriterSave(auth: Auth, input: unknown): NaturalWriterSaveResult {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId', 'enabled']);
    ensure(typeof body.enabled === 'boolean', 'INVALID_REQUEST');
    const enabled = body.enabled;
    return once(
      this.store,
      this.clock.now(),
      {
        requestId: body.requestId,
        action: 'natural-writer-save',
        hash: requestHash({ action: 'natural-writer-save', enabled }),
        adminId: actor.memberId,
      },
      () => {
        const before = readNaturalWriter(this.store);
        writeNaturalWriter(this.store, this.clock.now(), actor.memberId, enabled);
        this.audit(actor.memberId, 'natural-writer-set', `${before ? 'on' : 'off'}>${enabled ? 'on' : 'off'}`);
        return { enabled };
      },
    );
  }

  /** With GROUP_CHAT off the group settings do not exist: the answer is that of any unknown path, for every administrator. */
  private groupChatOn() {
    ensure(this.store.groupChat, 'NOT_FOUND');
  }

  /** Group chat's price multiplier and speaker counts: any administrator reads them; `canChange` is the owner. */
  groupSettingsRead(auth: Auth, input: unknown): GroupSettingsView {
    this.groupChatOn();
    const actor = this.actor(auth, 'any');
    exactly(input ?? {}, []);
    return { ...readGroupSettings(this.store), canChange: actor.role === 'owner' };
  }

  /**
   * Saves the three together (owner only: they set a price), idempotent per request id, one audit row (who, when, the numbers).
   * Saving what is already in force writes nothing.
   */
  groupSettingsSave(auth: Auth, input: unknown): GroupSettings & { duplicate: boolean } {
    this.groupChatOn();
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId', 'priceMultiplier', 'maxSpeakers', 'speakerWeights']);
    const settings = parseGroupSettings({
      priceMultiplier: body.priceMultiplier,
      maxSpeakers: body.maxSpeakers,
      speakerWeights: body.speakerWeights,
    });
    const line = (s: GroupSettings) => `x${s.priceMultiplier} ${s.speakerWeights.join('/')}`;
    return once(
      this.store,
      this.clock.now(),
      {
        requestId: body.requestId,
        action: 'group-settings-save',
        hash: requestHash({ action: 'group-settings-save', ...settings }),
        adminId: actor.memberId,
      },
      () => {
        const before = readGroupSettings(this.store);
        if (line(before) !== line(settings)) {
          writeGroupSettings(this.store, this.clock.now(), actor.memberId, settings);
          this.audit(actor.memberId, 'group-settings-set', `${line(before)}>${line(settings)}`);
        }
        return settings;
      },
    );
  }

  /** 语音模型: the Fish model every voice that is not pinned speaks with, read by any administrator (模型与价格 shows it; only the owner switches it). A voice call in flight keeps the model it started with. */
  voiceModelRead(auth: Auth, input: unknown): VoiceModelView {
    this.actor(auth, 'any');
    exactly(input ?? {}, []);
    return readVoiceModelView(this.store, this.clock.now());
  }

  /**
   * 语音模型 (owner only), idempotent per request id, one audit row (who, when, the change; never content). Refused while the
   * chosen model has no price row in force: a switch can never make a voice call fail with a missing price. Choosing the model
   * already in force changes nothing (and writes no audit row). The session, CSRF and Origin are checked by `actor` first.
   */
  voiceModelSave(auth: Auth, input: unknown): VoiceModelSaveResult {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId', 'voiceModel']);
    ensure(isSiteVoiceModel(body.voiceModel), 'INVALID_REQUEST');
    ensure(voiceModelSettingExists(this.store), 'SYSTEM_UNAVAILABLE');
    const voiceModel = body.voiceModel;
    const now = this.clock.now();
    return once(
      this.store,
      now,
      {
        requestId: body.requestId,
        action: 'voice-model-save',
        hash: requestHash({ action: 'voice-model-save', voiceModel }),
        adminId: actor.memberId,
      },
      () => {
        const before = siteVoiceModel(this.store);
        if (before !== voiceModel) {
          ensure(speechPriceInForce(this.store, voiceModel, now) !== null, 'VOICE_MODEL_PRICE_MISSING');
          writeVoiceModel(this.store, now, actor.memberId, voiceModel);
          this.audit(actor.memberId, 'voice-model-set', `${before}>${voiceModel}`);
        }
        return readVoiceModelView(this.store, now);
      },
    );
  }

  /** 续期价格 (owner only): the very function the operator's renew-prices runs, then the rows it left. */
  renewPrices(auth: Auth, input: unknown): RenewPricesResult {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId']);
    ensure(this.ops, 'SYSTEM_UNAVAILABLE');
    const ops = this.ops;
    return once(
      this.store,
      this.clock.now(),
      {
        requestId: body.requestId,
        action: 'renew-prices',
        hash: requestHash({ action: 'renew-prices' }),
        adminId: actor.memberId,
      },
      () => {
        const rows = ops.renewPrices().map((row): PriceRenewalRow => {
          const price = this.store.get<{ upper_micros_per_unit: number; version: number }>(
            `SELECT upper_micros_per_unit,version FROM web_provider_prices
            WHERE provider=? AND model=? AND phase=? AND valid_until=? ORDER BY version DESC LIMIT 1`,
            row.provider,
            row.model,
            row.phase,
            row.validUntil,
          );
          return {
            provider: row.provider,
            model: row.model,
            phase: row.phase,
            result: row.result,
            validUntil: row.validUntil,
            upperMicrosPerUnit: price?.upper_micros_per_unit ?? 0,
            version: price?.version ?? 0,
          };
        });
        this.audit(
          actor.memberId,
          'prices-renewed',
          `${rows.filter((r) => r.result === 'renewed').length}/${rows.length}`,
        );
        return { rows };
      },
    );
  }

  /**
   * 预算充值 (owner only): USD 1-50 added to a CAPPED provider's allowance by the budget Worker (idempotent there too). A provider
   * with an unlimited policy has no allowance and refuses. The local per-instance ceiling (a copy of the same cap, USD 3 at most by
   * its schema) is lifted for that bucket's providers where the schema allows it: the budget Worker stays the authority.
   */
  async budgetTopUp(auth: Auth, input: unknown): Promise<BudgetTopUpResult> {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId', 'provider', 'dollars']);
    ensure(
      (body.provider === 'deepseek' || body.provider === 'fish') &&
        Number.isSafeInteger(body.dollars) &&
        (body.dollars as number) >= BUDGET_TOPUP_LIMITS.minDollars &&
        (body.dollars as number) <= BUDGET_TOPUP_LIMITS.maxDollars,
      'INVALID_REQUEST',
    );
    ensure(this.ops?.topUp, 'SYSTEM_UNAVAILABLE');
    const provider = body.provider as 'deepseek' | 'fish',
      dollars = body.dollars as number;
    let result: BudgetTopUpResult;
    try {
      result = await this.ops.topUp(body.requestId as string, provider, dollars * 1_000_000);
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      throw new DomainError(
        code === 'WEB_BUDGET_TOPUP_UNLIMITED'
          ? 'BUDGET_UNLIMITED'
          : code === 'WEB_BUDGET_TOPUP_CONFLICT'
            ? 'IDEMPOTENCY_CONFLICT'
            : code === 'WEB_BUDGET_TOPUP_INVALID'
              ? 'INVALID_REQUEST'
              : 'BUDGET_UNAVAILABLE',
      );
    }
    return once(
      this.store,
      this.clock.now(),
      {
        requestId: body.requestId,
        action: 'budget-topup',
        hash: requestHash({ action: 'budget-topup', provider, dollars }),
        adminId: actor.memberId,
      },
      () => {
        this.liftLocalCap(provider);
        this.audit(actor.memberId, `budget-topup:${provider}`, `${dollars}`);
        const { duplicate: _duplicate, ...stored } = result;
        return stored;
      },
    );
  }
  private liftLocalCap(provider: 'deepseek' | 'fish') {
    const column = this.store.get<{ notnull: number }>(
      "SELECT \"notnull\" FROM pragma_table_info('web_provider_spending') WHERE name='limit_micros'",
    );
    // The inline (Node) schema declares the column NOT NULL and cannot lift it; the cloud schema allows NULL (uncapped locally).
    if (!column || column.notnull === 1) return;
    for (const name of bucketProviders(provider))
      this.store.run(
        'UPDATE web_provider_spending SET limit_micros=NULL WHERE provider=? AND limit_micros IS NOT NULL',
        name,
      );
  }

  private grantInput(input: unknown, withRequest: boolean) {
    const body = exactly(input, withRequest ? ['requestId', 'target', 'amount', 'note'] : ['target', 'amount']);
    return {
      requestId: body.requestId,
      target: parseTarget(body.target),
      amount: parseAmount(body.amount),
      note: withRequest ? parseNote(body.note) : null,
    };
  }
  private select(adminId: string, target: ReturnType<typeof parseTarget>, peer: string | undefined) {
    // An email is the one selector that reveals whether an address is registered: it is rate-limited per address owner like a login.
    if (target.kind === 'email') {
      ensure(peer, 'WEB_TRUSTED_IP_REQUIRED');
      this.admin.guard('points-email', peer);
    }
    return selectPlayers(
      this.store,
      this.clock.now(),
      target,
      (action, label) => this.audit(adminId, action, label),
      this.emailKey,
    );
  }

  /** What a grant would do, exactly (the same code, rolled back): the numbers of the confirm dialog. Also the one lookup. */
  pointsPreview(auth: Auth, input: unknown, peer?: string): PointsPreview {
    const actor = this.actor(auth, 'points');
    const { target, amount } = this.grantInput(input, false);
    requirePoints(this.store);
    const selection = this.select(actor.memberId, target, peer);
    const now = this.clock.now();
    let result: ReturnType<typeof grantToPlayers>;
    try {
      this.store.transaction(() => {
        throw new Rollback(grantToPlayers(this.store, now, actor.memberId, selection, amount));
      });
      throw new DomainError('INTERNAL_ERROR');
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      result = error.value as typeof result;
    }
    return { ...result, duplicate: false, ...(selection.player ? { player: selection.player.lookup } : {}) };
  }

  /** Return the revision with the co-creation award values so edits can be checked against what the caller read. */
  cocreationPoints(auth: Auth, input: unknown) {
    this.actor(auth, 'points');
    exactly(input, []);
    ensure(cocreationPointsTablesExist(this.store), 'COCREATION_UNAVAILABLE');
    return readCocreationPoints(this.store);
  }
  /** Saves them (compare-and-swap on the revision; validated ranges; the audit row has the numbers only). */
  saveCocreationPoints(auth: Auth, input: unknown) {
    const actor = this.actor(auth, 'points');
    object(input);
    return this.store.transaction(() => saveCocreationPoints(this.store, this.clock.now(), actor.memberId, input));
  }

  /** 积分发放 to the selected players (owner or points.grant). One 'grant' event per player that receives points. */
  pointsGrant(auth: Auth, input: unknown, peer?: string): PointsGrantResult {
    const actor = this.actor(auth, 'points');
    const { requestId, target, amount, note } = this.grantInput(input, true);
    requirePoints(this.store);
    const now = this.clock.now();
    const hash = requestHash({
      action: 'points-grant',
      target: target.kind === 'email' ? { kind: 'email', digest: emailDigest(this.emailKey, target.email) } : target,
      amount,
      note,
    });
    // The lookup (and its audit row) happens before the transaction, so a refused or unknown address is audited too.
    const selection = this.select(actor.memberId, target, peer);
    return once(this.store, now, { requestId, action: 'points-grant', hash, adminId: actor.memberId, note }, () => {
      const result = grantToPlayers(this.store, now, actor.memberId, selection, amount);
      this.audit(actor.memberId, 'points-grant', `${target.kind}:${result.granted}/${result.totalPoints}`);
      return result;
    });
  }

  private resetEstimate(totalPoints: number) {
    const per = highestMicrosPerPoint(this.store, this.clock.now());
    return per === null ? null : totalPoints * per;
  }
  /** The numbers of the 重置全部额度 dialog (owner only): accounts, points and the worst-case cost. Writes nothing. */
  resetPreview(auth: Auth, input: unknown): PointsResetResult {
    const actor = this.actor(auth, 'owner');
    exactly(input, []);
    requirePoints(this.store);
    const now = this.clock.now();
    try {
      this.store.transaction(() => {
        throw new Rollback(resetAll(this.store, now, actor.memberId));
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
      const result = error.value as ReturnType<typeof resetAll>;
      return { ...result, worstCaseMicros: this.resetEstimate(result.totalPoints), duplicate: false };
    }
    throw new DomainError('INTERNAL_ERROR');
  }

  /** 重置全部额度 (owner only): registered → 100 if below; daily_refill → +7 × N on top of the balance, never above the cap; never lowers; one 'reset' event per player. */
  resetPoints(auth: Auth, input: unknown): PointsResetResult {
    const actor = this.actor(auth, 'owner');
    const body = exactly(input, ['requestId']);
    requirePoints(this.store);
    const now = this.clock.now();
    return once(
      this.store,
      now,
      {
        requestId: body.requestId,
        action: 'points-reset',
        hash: requestHash({ action: 'points-reset' }),
        adminId: actor.memberId,
      },
      () => {
        const result = resetAll(this.store, now, actor.memberId);
        this.audit(actor.memberId, 'points-reset', `${result.affected}/${result.totalPoints}`);
        return { ...result, worstCaseMicros: this.resetEstimate(result.totalPoints) };
      },
    );
  }
}

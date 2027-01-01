import type { OverviewStats } from './web-stats.ts';

/**
 * The administrator console's system pages: 概览, 系统状态, 积分发放. Counts, times and prices only: no player id,
 * email, nickname, IP hash or message content appears in any of these shapes.
 */
export const POINTS_GRANT_LIMITS = { min: 1, max: 10_000, noteMax: 100 } as const;
export const BUDGET_TOPUP_LIMITS = { minDollars: 1, maxDollars: 50 } as const;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export type PointsTarget =
  | { kind: 'all' }
  | { kind: 'tier'; tier: 'registered' | 'daily_refill' }
  | { kind: 'player'; playerNumber: string }
  | { kind: 'email'; email: string };

export interface PointsSkipped {
  /** Guests (trial players without a points account). */
  guests: number;
  /** Unlimited holders and accounts: never charged, so there is nothing to give. */
  unlimited: number;
  /** daily_refill players already at their cap (nothing added; points held are never taken). */
  atCap: number;
}
/** What a grant did, or (preview) would do. Counts only. */
export interface PointsGrantResult {
  amount: number;
  /** Players the target selected that hold points. */
  players: number;
  /** Of those, how many actually received points. */
  granted: number;
  totalPoints: number;
  skipped: PointsSkipped;
  duplicate: boolean;
}
/** The only thing a lookup says about a player. Never the email, a review code or any chat. */
export interface PointsLookup {
  playerNumber: string;
  tier: 'guest' | 'registered' | 'daily_refill' | 'unlimited' | 'account';
  balance: number | null;
}
export interface PointsPreview extends PointsGrantResult {
  /** Present for a player-number or email target. */
  player?: PointsLookup;
}
export interface PointsResetResult {
  /** Accounts that were below their level and received points. */
  affected: number;
  totalPoints: number;
  skipped: PointsSkipped & { alreadyFull: number };
  /** Total points × the highest 30-day average micro-USD per point across enabled models; null = no data yet (暂无数据). */
  worstCaseMicros: number | null;
  duplicate: boolean;
}

export type SystemPriceRow = {
  provider: string;
  model: string;
  phase: string;
  unit: string;
  upperMicrosPerUnit: number;
  version: number;
  validUntil: number;
  state: 'in_force' | 'expired';
  /** Whole days from now until validUntil (negative once expired). */
  daysLeft: number;
  /** Within 60 days of expiry (or expired): the row the 续期价格 button would renew. */
  expiring: boolean;
};
export type SystemBudgetRow = {
  provider: 'deepseek' | 'fish';
  policy: 'capped' | 'unlimited';
  spentMicros: number;
  heldMicros: number;
  allowanceMicros: number | null;
  remainingMicros: number | null;
};
export type SystemUnknownKind = {
  kind: 'webProvider' | 'external' | 'embed';
  count: number;
  oldestAgeMs: number | null;
};
export type SystemRetention = {
  failing: number;
  oldestAgeBucket: '<1d' | '1-7d' | '7-30d' | '>30d' | null;
  lastSuccessAt: number | null;
  purging: number;
  oldestPurgingMinutes: number | null;
  /** Per failing principal (no id), the most frequent first: where its last failure broke and how many times in a row. */
  failures: SystemRetentionFailure[];
  /**
   * guests whose purge can NOT complete (无法清除): a refusal that repeats with the same data and the same code, or a
   * failure that outlasted the whole backoff. They are not retried by the alarm; a new deploy retries them once, and so does the
   * owner's 重试清除. Absent on an older Worker.
   */
  held?: number;
} | null;
/**
 * the last FULL foreign-key check of the business database: once per deploy (the first start of a new code version) and on
 * demand (系统状态, owner). Counts and table names only. null before the first one.
 */
export type SystemIntegrity = {
  kind: 'deploy' | 'operator';
  version: string;
  checkedAt: number;
  violations: number;
  tables: { table: string; rows: number }[];
} | null;
export type SystemRetentionFailure = {
  code: string;
  phase: string;
  sub: string;
  errorName: string;
  messageShape: string;
  /** the failing table name or check label of an unexpected-world-data refusal. */
  table?: string;
  count: number;
  /** this guest is held as 无法清除 (not retried by the alarm). */
  held?: true;
};
export type SystemWarnings = { priceExpiring: number; retentionFailing: number; unknownNew: number };
export type SystemFlags = {
  signupBonus: boolean;
  playerModelChoice: boolean;
  playerTextModels: string[] | null;
  /** The model every voice that is not pinned speaks with now (the owner's 语音模型 setting). */
  voiceModel: string;
  chatReview: boolean;
  turnstile: boolean;
  alerts: boolean;
  /** The ADMIN_EMAIL send binding alerts use exists (the address is never shown). */
  alertMailBindingPresent: boolean;
  alertRecipientSet: boolean;
};
/** shareable voice-card links, counts only (never a token, an id or content). `expired` = links that passed their day. */
/** Players per provider holding a key. Counts only. */
export type SystemByok = {
  playersByProvider: { provider: string; label: string; players: number }[];
};
export type SystemShares = { created: number; opened: number; expired: number; active: number };
export type SystemSecurity = {
  turnstile: boolean;
  /** UTC today / the last 7 UTC days including today. `unavailable` = siteverify could not be reached. */
  failuresToday: number;
  failuresLast7Days: number;
  unavailableToday: number;
  unavailableLast7Days: number;
  /** Per-IP rate checks let through today because the limiter table was full (the global limit still held). */
  rateOverflowToday: number;
  /** Refusal codes answered 400 because the status table does not list them; counted since the object started. */
  unknownRefusals: number;
};
export type BudgetTopUpResult = {
  provider: 'deepseek' | 'fish';
  addedMicros: number;
  allowanceMicros: number;
  remainingMicros: number;
  duplicate: boolean;
};
export type PriceRenewalRow = {
  provider: string;
  model: string;
  phase: string;
  result: 'renewed' | 'not-due' | 'duplicate';
  validUntil: number;
  upperMicrosPerUnit: number;
  version: number;
};
export type RenewPricesResult = { rows: PriceRenewalRow[]; duplicate: boolean };

/** 概览: today (UTC), the status warnings in one line and - for the owner and stats.read - yesterday and this month's spend. */
export type OverviewView = {
  day: string;
  today: { replies: number; voiceReplies: number; failedReplies: number; spendMicros: number | null };
  warnings: SystemWarnings;
  /** Absent or null for an administrator without stats.read (and on a database older than migration 128). */
  stats?: OverviewStats | null;
};

/**
 * 「未确认的调用」 on 系统状态. A call whose result is not known keeps its money held and is never retried; the owner
 * settles each one after checking the provider's bill. `code` is a short pseudonymous code (U-XXXXX-XXXXX), nothing else
 * identifies the call: no id, no email, no nickname, no IP hash, no message content.
 */
export interface UnknownCallRow {
  code: string;
  /**
   * Where the call was made: a player's reply; the console's 单次预演 / 审核对比 / 多轮预演; 朗读 (配音 / 试听); 按反馈重录; or a
   * co-creation call (整理, AI 整理入卡, 题目 生成), whose row shows no model.
   */
  source: 'live' | 'preview' | 'compare' | 'rehearsal' | 'speech' | 'clip' | 'tidy' | 'card' | 'wordings';
  provider: string;
  model: string;
  stage: 'draft' | 'review' | 'speech' | 'judge' | 'text';
  heldMicros: number;
  ageMs: number;
  errorCode: string;
  /** What the provider answered, when it did: the HTTP status (null: no answer was seen) and its own error type ('' : none). */
  httpStatus: number | null;
  errorType: string;
}
export interface UnknownCallsView {
  calls: UnknownCallRow[];
  /** UNKNOWN calls of another kind (memory embeddings): counted here, settled elsewhere. */
  other: { embed: number };
  /** How many have been settled so far. */
  resolved: number;
}
export interface UnknownResolveResult {
  code: string;
  heldMicros: number;
  settledMicros: number;
}

/** Stages a reply can end at (the words of the end record; the page shows each as a plain word). */
export type ReplyEndStage =
  | 'admission'
  | 'queue'
  | 'budget'
  | 'batching'
  | 'dispatch'
  | 'draft'
  | 'review'
  | 'voice'
  | 'end-reconcile';
/**
 * 系统状态, last 7 UTC days of reply ends: counts per day and the most frequent end codes with their stage. Codes, stages and counts
 * only (never an id, an email, a nickname or content). `breakerOpen` / `alarmNoProgress` are Worker events counted in the same hour
 * table; `batchRefused` counts bubbles a closed batch refused.
 */
/** 系统状态 · 重新开始: how many times players started a chat over, per UTC day and character (counts only, newest day first). */
export type SystemChatResets = { rows: { day: string; name: string; n: number }[] };

export type SystemReplyEnds = {
  days: {
    day: string;
    failed: number;
    cancelled: number;
    batchRefused: number;
    breakerOpen: number;
    alarmNoProgress: number;
  }[];
  top: {
    kind: 'failed' | 'cancelled' | 'batch_refused';
    code: string;
    stage: ReplyEndStage;
    n: number;
    avgRunMs: number;
  }[];
  events: { kind: 'breaker_open' | 'alarm_no_progress'; code: string; n: number; maxMs: number }[];
  /** Group chat, today (UTC) and the last 24 hours; null where the group tables are not installed, absent on an older Worker. */
  groups?: { today: SystemGroupTurns; last24h: SystemGroupTurns } | null;
};
/** The group turns begun in a window and every reply of them, whenever it ended. Counts only. */
export type SystemGroupTurns = {
  turns: number;
  /** Turns that have ended, by how many of their replies were published (a turn without one is in none of the three). */
  oneReply: number;
  twoReplies: number;
  threeOrMoreReplies: number;
  /** Turns that stopped with only the first speaker's reply although more were picked: a safety rewrite, or the player spoke again. */
  cutSafety: number;
  cutSuperseded: number;
  failed: number;
  /** GROUP_SPEAKER_SKIPPED: admitted, then talked over before its call was sent. */
  skipped: number;
  /** A provider call may or may not have run. In no other count. */
  unknown: number;
  /** Points charged when the turn, or the private reply, was admitted; a later refund is not taken off (as `pointsSpent` of 消耗表). */
  groupPoints: number;
  privatePoints: number;
};

/**
 * 失败回复诊断: past failed (and 结果未知) replies, read from the rows already stored, so replies that failed before the end record
 * existed are explained too. Times are UTC milliseconds. A conversation is a label C1, C2, … assigned in this answer only: no id of a
 * player, world, conversation or operation, and no message content, appears here.
 */
export type FailedReplyAttempt = {
  stage: 'draft' | 'review' | 'voice';
  state: 'not_sent' | 'sent' | 'unknown' | 'known';
  outcome: 'succeeded' | 'failed' | 'not_dispatched' | null;
  provider: string;
  code: string;
  /** What the provider answered to a refused call: the HTTP status and its own error type (null / empty: no HTTP answer on record). */
  httpStatus: number | null;
  errorType: string;
};
export type FailedReplyRow = {
  conversation: string;
  status: 'failed' | 'unknown';
  createdAt: number;
  deadlineAt: number;
  /** When the reply ended: recorded (end record) or estimated from the stored rows of a reply that failed before the record existed. */
  endedAt: number | null;
  endedAtKind: 'recorded' | 'estimated' | null;
  /** Recorded end code, stage and detail; null on a row from before the record. */
  endCode: string | null;
  endStage: ReplyEndStage | null;
  endDetail: string | null;
  /** The provider's HTTP status and error type behind the end, when the end names a provider answer. */
  endHttpStatus: number | null;
  endErrorType: string;
  /** The furthest point the reply reached, from the calls on record: waiting in the queue, started without a call, then the call stages. */
  lastStage: 'queue' | 'dispatch' | 'draft' | 'review' | 'voice';
  quota: 'reserved' | 'used' | 'released';
  queueMs: number | null;
  runMs: number | null;
  guardRefused: boolean | null;
  /** The same player's other replies still open when this one was admitted, and how many of them had not started yet. */
  openAtAdmission: number;
  queuedAtAdmission: number;
  /** The player's chosen model and the reply writing setting frozen with the request (null: not frozen, the reply never reached a call). */
  chosenModel: string | null;
  writer: string | null;
  /** Player messages in the conversation up to this reply. */
  lengthBucket: '<20' | '20-79' | '80-199' | '200+' | null;
  /** Milliseconds since the previous failed reply of the same conversation (null for the first). */
  sincePreviousMs: number | null;
  attempts: FailedReplyAttempt[];
};
export type FailedConversation = {
  conversation: string;
  failed: number;
  published: number;
  firstAt: number;
  lastAt: number;
  lengthBucket: FailedReplyRow['lengthBucket'];
  /** `code` null = a reply that ended before the end record existed. */
  codes: { code: string | null; n: number }[];
  lastStages: { stage: FailedReplyRow['lastStage']; n: number }[];
  maxOpenAtAdmission: number;
  /** Failed replies in a row at the end of the span, with no published reply between them. */
  longestRun: number;
};
export interface FailedRepliesView {
  days: number;
  rows: FailedReplyRow[];
  conversations: FailedConversation[];
  /** More failed replies than the page holds (the newest are shown). */
  truncated: boolean;
}

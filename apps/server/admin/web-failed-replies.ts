import { WEB_LIMITS } from '../../../config/web-v1.ts';
import type {
  FailedConversation,
  FailedRepliesView,
  FailedReplyAttempt,
  FailedReplyRow,
  ReplyEndStage,
  SystemGroupTurns,
  SystemReplyEnds,
} from '../../../packages/contracts/web-system.ts';
import { readReplyEnd } from '../export/web-export-conversations.ts';
import { FINAL_OPERATION_STATUSES, OPEN_OPERATION_STATUSES } from '../admission/web-operation-status.ts';
import { answerStatus, answerType } from './web-unknown-calls.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * 失败回复诊断, the 7-day reply-end counts and the group-chat counts of 系统状态. Read-only: nothing here writes, and nothing needs the
 * end record to exist, so replies that failed before the record was added are explained from the rows they left (their attempts, queue
 * times, deadline, model choice, frozen request, publications of the same player). A conversation is labelled C1, C2, … in the order of
 * its first failure inside the window; the label means nothing outside this answer. No id, email, nickname, IP hash or message content
 * is read into the answer: only counts, enums, fixed codes and times.
 */
type Reader = Pick<BusinessStore, 'get' | 'all'>;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const PAGE = 300;
const FIXED_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const NAME = /^[A-Za-z0-9._:/-]{1,80}$/;
const STAGES = new Set<string>([
  'admission',
  'queue',
  'budget',
  'batching',
  'dispatch',
  'draft',
  'review',
  'voice',
  'end-reconcile',
]);
const has = (store: Reader, table: string) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table);

/** UTC day names of the last 7 days, oldest first, today last. */
function lastDays(now: number): string[] {
  const out: string[] = [];
  for (let back = 6; back >= 0; back--) out.push(new Date(now - back * DAY_MS).toISOString().slice(0, 10));
  return out;
}

export function readReplyEndsWeek(store: Reader, now: number): SystemReplyEnds | null {
  if (!has(store, 'web_reply_hours')) return null;
  const days = lastDays(now);
  const from = Math.floor(Date.parse(`${days[0]}T00:00:00Z`) / HOUR_MS);
  const rows = store.all<{
    hour: number;
    kind: string;
    code: string;
    stage: string;
    n: number;
    run_ms_total: number;
    run_ms_max: number;
  }>('SELECT hour,kind,code,stage,n,run_ms_total,run_ms_max FROM web_reply_hours WHERE hour>=?', from);
  const perDay = new Map(
    days.map((day) => [day, { day, failed: 0, cancelled: 0, batchRefused: 0, breakerOpen: 0, alarmNoProgress: 0 }]),
  );
  const top = new Map<
    string,
    { kind: 'failed' | 'cancelled' | 'batch_refused'; code: string; stage: ReplyEndStage; n: number; run: number }
  >();
  const events = new Map<
    string,
    { kind: 'breaker_open' | 'alarm_no_progress'; code: string; n: number; maxMs: number }
  >();
  for (const row of rows) {
    const day = perDay.get(new Date(row.hour * HOUR_MS).toISOString().slice(0, 10));
    if (!day || (!FIXED_CODE.test(row.code) && !/^[a-z0-9_,-]{1,128}$/.test(row.code))) continue;
    if (row.kind === 'failed') day.failed += row.n;
    else if (row.kind === 'cancelled') day.cancelled += row.n;
    else if (row.kind === 'batch_refused') day.batchRefused += row.n;
    else if (row.kind === 'breaker_open') day.breakerOpen += row.n;
    else if (row.kind === 'alarm_no_progress') day.alarmNoProgress += row.n;
    if (row.kind === 'failed' || row.kind === 'cancelled' || row.kind === 'batch_refused') {
      if (!STAGES.has(row.stage)) continue;
      const key = `${row.kind}\0${row.code}\0${row.stage}`;
      const entry = top.get(key) ?? { kind: row.kind, code: row.code, stage: row.stage as ReplyEndStage, n: 0, run: 0 };
      entry.n += row.n;
      entry.run += row.run_ms_total;
      top.set(key, entry);
    } else if (row.kind === 'breaker_open' || row.kind === 'alarm_no_progress') {
      const key = `${row.kind}\0${row.code}`;
      const entry = events.get(key) ?? { kind: row.kind, code: row.code, n: 0, maxMs: 0 };
      entry.n += row.n;
      entry.maxMs = Math.max(entry.maxMs, row.run_ms_max);
      events.set(key, entry);
    }
  }
  return {
    days: [...perDay.values()],
    top: [...top.values()]
      .sort((a, b) => b.n - a.n || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
      .slice(0, 12)
      .map(({ run, ...rest }) => ({ ...rest, avgRunMs: Math.round(run / rest.n) })),
    events: [...events.values()].sort((a, b) => b.n - a.n || (a.code < b.code ? -1 : 1)).slice(0, 12),
    groups: readGroupTurns(store, now),
  };
}

/** Every status, so a time window is a range of web_operations_waiting (status, created_at, id): there is no index on the time alone. */
const ANY_STATUS = [...FINAL_OPERATION_STATUSES, ...OPEN_OPERATION_STATUSES].map((status) => `'${status}'`).join(',');
/**
 * Group chat beside the private replies, today (UTC) and the last 24 hours. Both reads start from the replies admitted in the window and
 * reach every other table by its key, so they cost what the day's replies cost, however long the history is. CROSS JOIN keeps that
 * order. A deleted group's turns keep their replies and points; how they ended went with the group, so they count as ended, not as cut.
 */
function readGroupTurns(store: Reader, now: number): NonNullable<SystemReplyEnds['groups']> | null {
  for (const table of ['web_reply_ends', 'web_group_replies', 'web_group_turns', 'web_operation_models'])
    if (!has(store, table)) return null;
  const midnight = Math.floor(now / DAY_MS) * DAY_MS;
  const window = `o.status IN (${ANY_STATUS}) AND o.created_at>=?`;
  const rows = [
    ...store.all<Partial<SystemGroupTurns> & { today: number }>(
      `SELECT o.created_at>=? today,sum(CASE WHEN g.operation_id IS NULL THEN 0 ELSE m.points_charged END) groupPoints,
        sum(CASE WHEN g.operation_id IS NULL THEN m.points_charged ELSE 0 END) privatePoints
      FROM web_operations o CROSS JOIN web_operation_models m ON m.operation_id=o.id
      LEFT JOIN web_group_replies g ON g.operation_id=o.id
      WHERE ${window} GROUP BY today`,
      midnight,
      now - DAY_MS,
    ),
    ...store.all<Partial<SystemGroupTurns> & { today: number }>(
      `SELECT today,count(*) turns,sum(ended AND published=1) oneReply,sum(ended AND published=2) twoReplies,
        sum(ended AND published>=3) threeOrMoreReplies,
        sum(cut AND end_code='safety') cutSafety,sum(cut AND end_code='superseded') cutSuperseded,
        sum(failed) failed,sum(skipped) skipped,sum(unknown) unknown
      FROM (SELECT *,published=1 AND end_code IN ('safety','superseded')
          AND EXISTS (SELECT 1 FROM web_group_turn_speakers s WHERE s.turn_id=id AND s.position>0) cut
        FROM (SELECT o.id,o.created_at>=? today,t.state IS NOT 'active' ended,coalesce(t.end_code,'') end_code,
            sum(r.status='published') published,
            sum(r.status='failed' AND e.code IS NOT 'PROVIDER_UNCONFIRMED') failed,
            sum(e.code IS 'GROUP_SPEAKER_SKIPPED') skipped,
            sum(r.status='unknown' OR (r.status='failed' AND e.code IS 'PROVIDER_UNCONFIRMED')) unknown
          FROM web_operations o CROSS JOIN web_group_replies lead ON lead.operation_id=o.id AND lead.turn_id=o.id
          CROSS JOIN web_group_replies g ON g.turn_id=o.id
          CROSS JOIN web_operations r ON r.id=g.operation_id
          LEFT JOIN web_reply_ends e ON e.operation_id=r.id
          LEFT JOIN web_group_turns t ON t.id=o.id
          WHERE ${window} GROUP BY o.id))
      GROUP BY today`,
      midnight,
      now - DAY_MS,
    ),
  ];
  const total = (key: keyof SystemGroupTurns, of: typeof rows) => of.reduce((n, row) => n + (row[key] ?? 0), 0);
  const counts = (of: typeof rows): SystemGroupTurns => ({
    turns: total('turns', of),
    oneReply: total('oneReply', of),
    twoReplies: total('twoReplies', of),
    threeOrMoreReplies: total('threeOrMoreReplies', of),
    cutSafety: total('cutSafety', of),
    cutSuperseded: total('cutSuperseded', of),
    failed: total('failed', of),
    skipped: total('skipped', of),
    unknown: total('unknown', of),
    groupPoints: total('groupPoints', of),
    privatePoints: total('privatePoints', of),
  });
  return { today: counts(rows.filter((row) => row.today === 1)), last24h: counts(rows) };
}

/** A recorded end detail is `CODE`, or `CODE:status:type` when a provider answered (see failureLabel); split back into its three parts. */
function splitEndDetail(detail: string | null | undefined): {
  code: string | null;
  status: number | null;
  type: string;
} {
  const match = detail ? /^([A-Z][A-Z0-9_]*)?(?::(\d{3}))?(?::([A-Za-z0-9_.-]{1,64}))?$/.exec(detail) : null;
  if (!match || !detail) return { code: detail || null, status: null, type: '' };
  return { code: match[1] ?? null, status: answerStatus(match[2] ? Number(match[2]) : null), type: match[3] ?? '' };
}
const bucket = (count: number | null): FailedReplyRow['lengthBucket'] =>
  count === null ? null : count < 20 ? '<20' : count < 80 ? '20-79' : count < 200 ? '80-199' : '200+';
const writerOf = (writer: unknown, profile: unknown, memes: unknown) =>
  writer === 'v8' ? (memes === 1 ? 'v8m' : profile === 1 ? 'v8p' : 'v8') : 'v7';
const stageOfPhase = (phase: string): FailedReplyAttempt['stage'] =>
  phase === 'review' ? 'review' : phase === 'speech' ? 'voice' : 'draft';

type OperationRow = {
  id: string;
  principal_id: string;
  world_id: string;
  conversation_id: string;
  status: 'failed' | 'unknown';
  quota_state: 'reserved' | 'used' | 'released';
  created_at: number;
  deadline_at: number;
  text_queued_at: number;
  chosen: string | null;
  has_request: number | null;
  writer: string | null;
  profile: number | null;
  memes: number | null;
  text_started_at: number | null;
  queue_wait_ms: number | null;
};

export function readFailedReplies(store: Reader, now: number): FailedRepliesView {
  const since = now - WINDOW_DAYS * DAY_MS;
  const models = has(store, 'web_operation_models'),
    requests = has(store, 'web_v7_requests'),
    metrics = has(store, 'web_operation_metrics'),
    external = has(store, 'web_external_attempts'),
    publications = has(store, 'web_publications'),
    ends = has(store, 'web_reply_ends'),
    messages = has(store, 'messages');
  const operations = store
    .all<OperationRow>(
      `SELECT o.id,o.principal_id,o.world_id,o.conversation_id,o.status,o.quota_state,o.created_at,o.deadline_at,o.text_queued_at,
      ${models ? '(SELECT x.chosen FROM web_operation_models x WHERE x.operation_id=o.id)' : 'NULL'} chosen,
      ${requests ? '(SELECT 1 FROM web_v7_requests r WHERE r.operation_id=o.id)' : 'NULL'} has_request,
      ${requests ? "(SELECT json_extract(r.request_json,'$.writer') FROM web_v7_requests r WHERE r.operation_id=o.id)" : 'NULL'} writer,
      ${requests ? "(SELECT json_extract(r.request_json,'$.writerProfile') FROM web_v7_requests r WHERE r.operation_id=o.id)" : 'NULL'} profile,
      ${requests ? "(SELECT json_extract(r.request_json,'$.writerMemes') FROM web_v7_requests r WHERE r.operation_id=o.id)" : 'NULL'} memes,
      ${metrics ? '(SELECT x.text_started_at FROM web_operation_metrics x WHERE x.operation_id=o.id)' : 'NULL'} text_started_at,
      ${metrics ? '(SELECT x.text_queue_wait_ms FROM web_operation_metrics x WHERE x.operation_id=o.id)' : 'NULL'} queue_wait_ms
      FROM web_operations o WHERE o.status IN ('failed','unknown') AND o.created_at>=? ORDER BY o.created_at DESC,o.id LIMIT ?`,
      since,
      PAGE + 1,
    )
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  const truncated = operations.length > PAGE;
  if (truncated) operations.shift();

  const attemptsOf = (operationId: string): (FailedReplyAttempt & { at: number })[] => {
    if (!external) return [];
    return store
      .all<{
        phase: string;
        state: string;
        outcome: string | null;
        provider: string;
        code: string | null;
        status: unknown;
        type: unknown;
        at: number;
      }>(
        `SELECT phase,dispatch_state state,outcome,provider,
          coalesce(json_extract(receipt_json,'$.errorCode'),json_extract(receipt_json,'$.code')) code,
          json_extract(receipt_json,'$.httpStatus') status,json_extract(receipt_json,'$.errorType') type,
          coalesce(settled_at,sent_at,created_at) at
        FROM web_external_attempts WHERE operation_id=? ORDER BY created_at,phase LIMIT 8`,
        operationId,
      )
      .map((row) => ({
        stage: stageOfPhase(row.phase),
        state: row.state as FailedReplyAttempt['state'],
        outcome: row.outcome as FailedReplyAttempt['outcome'],
        provider: NAME.test(row.provider) ? row.provider : '',
        code: row.code && FIXED_CODE.test(row.code) ? row.code : '',
        httpStatus: answerStatus(row.status),
        errorType: answerType(row.type),
        at: row.at,
      }));
  };

  /** When a reply that left no end record most likely ended: after its last call, else when the queue wait or the deadline ran out. */
  const estimate = (
    op: Pick<OperationRow, 'created_at' | 'deadline_at' | 'text_queued_at' | 'text_started_at'>,
    attempts: { at?: number }[],
  ) => {
    if (attempts.length) return Math.min(op.deadline_at, Math.max(...attempts.map((a) => a.at ?? op.created_at)));
    if (op.text_started_at !== null) return op.deadline_at;
    return Math.min(op.deadline_at, Math.max(op.text_queued_at, op.created_at) + WEB_LIMITS.queueWaitMs);
  };

  /** The same player's other replies that were still open when `op` was admitted. */
  const openAround = (op: OperationRow) => {
    const others = store.all<{
      status: string;
      created_at: number;
      deadline_at: number;
      text_queued_at: number;
      published_at: number | null;
      ended_at: number | null;
      text_started_at: number | null;
    }>(
      `SELECT o.status,o.created_at,o.deadline_at,o.text_queued_at,
        ${publications ? '(SELECT p.published_at FROM web_publications p WHERE p.operation_id=o.id)' : 'NULL'} published_at,
        ${ends ? '(SELECT e.ended_at FROM web_reply_ends e WHERE e.operation_id=o.id)' : 'NULL'} ended_at,
        ${metrics ? '(SELECT x.text_started_at FROM web_operation_metrics x WHERE x.operation_id=o.id)' : 'NULL'} text_started_at
      FROM web_operations o WHERE o.principal_id=? AND o.id<>? AND o.created_at<=? AND o.deadline_at>?`,
      op.principal_id,
      op.id,
      op.created_at,
      op.created_at,
    );
    let open = 0,
      queued = 0;
    for (const other of others) {
      let end: number;
      if (other.status === 'published') end = other.published_at ?? other.deadline_at;
      else if (other.status === 'failed' || other.status === 'cancelled') end = other.ended_at ?? estimate(other, []);
      else end = Number.POSITIVE_INFINITY;
      if (end <= op.created_at) continue;
      open++;
      if (other.text_started_at === null || other.text_started_at > op.created_at) queued++;
    }
    return { open, queued };
  };

  const labels = new Map<string, string>();
  const previousAt = new Map<string, number>();
  const rows: FailedReplyRow[] = [];
  for (const op of operations) {
    const key = `${op.world_id}\0${op.conversation_id}`;
    let label = labels.get(key);
    if (label === undefined) labels.set(key, (label = `C${labels.size + 1}`));
    const attempts = attemptsOf(op.id);
    const recorded = ends ? readReplyEnd(store, op.id) : null;
    const endedAt = recorded ? recorded.endedAt : op.status === 'unknown' ? null : estimate(op, attempts);
    const around = openAround(op);
    const length = messages
      ? (store.get<{ n: number }>(
          "SELECT count(*) n FROM messages WHERE world_id=? AND conversation_id=? AND author_kind='player' AND created_at<=?",
          op.world_id,
          op.conversation_id,
          op.created_at,
        )?.n ?? null)
      : null;
    const ended = splitEndDetail(recorded?.detail);
    const previous = previousAt.get(key);
    previousAt.set(key, op.created_at);
    const last = attempts[attempts.length - 1];
    rows.push({
      conversation: label,
      status: op.status,
      createdAt: op.created_at,
      deadlineAt: op.deadline_at,
      endedAt,
      endedAtKind: endedAt === null ? null : recorded ? 'recorded' : 'estimated',
      endCode: recorded?.code ?? null,
      endStage: recorded && STAGES.has(recorded.stage) ? (recorded.stage as ReplyEndStage) : null,
      endDetail: ended.code,
      endHttpStatus: ended.status,
      endErrorType: ended.type,
      lastStage: last ? last.stage : op.text_started_at !== null ? 'dispatch' : 'queue',
      quota: op.quota_state,
      queueMs: recorded ? recorded.queueMs : op.queue_wait_ms,
      runMs: recorded ? recorded.runMs : null,
      guardRefused: recorded ? recorded.guardRefused : null,
      openAtAdmission: around.open,
      queuedAtAdmission: around.queued,
      chosenModel: op.chosen && NAME.test(op.chosen) ? op.chosen : null,
      writer: op.has_request ? writerOf(op.writer, op.profile, op.memes) : null,
      lengthBucket: bucket(length),
      sincePreviousMs: previous === undefined ? null : op.created_at - previous,
      attempts: attempts.map(({ at: _at, ...rest }) => rest),
    });
  }

  const conversations: FailedConversation[] = [];
  for (const [key, label] of labels) {
    const mine = rows.filter((row) => row.conversation === label);
    const [world, conversation] = key.split('\0') as [string, string];
    const firstAt = mine[0]!.createdAt,
      lastAt = mine[mine.length - 1]!.createdAt;
    const span = store.all<{ status: string }>(
      'SELECT status FROM web_operations WHERE world_id=? AND conversation_id=? AND created_at>=? AND created_at<=? ORDER BY created_at,id',
      world,
      conversation,
      firstAt,
      lastAt,
    );
    let run = 0,
      longest = 0,
      published = 0;
    for (const { status } of span) {
      if (status === 'failed' || status === 'unknown') longest = Math.max(longest, ++run);
      else if (status === 'published') {
        run = 0;
        published++;
      }
    }
    const codes = new Map<string | null, number>(),
      stages = new Map<FailedReplyRow['lastStage'], number>();
    for (const row of mine) {
      codes.set(row.endCode, (codes.get(row.endCode) ?? 0) + 1);
      stages.set(row.lastStage, (stages.get(row.lastStage) ?? 0) + 1);
    }
    conversations.push({
      conversation: label,
      failed: mine.length,
      published,
      firstAt,
      lastAt,
      lengthBucket: mine[mine.length - 1]!.lengthBucket,
      codes: [...codes].map(([code, n]) => ({ code, n })).sort((a, b) => b.n - a.n),
      lastStages: [...stages].map(([stage, n]) => ({ stage, n })).sort((a, b) => b.n - a.n),
      maxOpenAtAdmission: Math.max(...mine.map((row) => row.openAtAdmission)),
      longestRun: longest,
    });
  }
  conversations.sort((a, b) => b.failed - a.failed || (a.conversation < b.conversation ? -1 : 1));
  return { days: WINDOW_DAYS, rows: rows.reverse(), conversations, truncated };
}

import type {
  FailedConversation,
  FailedRepliesView,
  FailedReplyRow,
  ReplyEndStage,
  SystemChatResets,
  SystemGroupTurns,
  SystemReplyEnds,
} from '../../../../../packages/contracts/web-system.ts';
import { h } from '../cocreation/h.ts';
import { ageText, dateTimeText } from './system-format.ts';
import { listRead } from './ui/list-read.ts';
import { openTable } from './ui/open-table.ts';
import { errorLine, sentenceOf } from './ui/error-line.ts';
import { exactCount, hoverValue } from './ui/hover-value.ts';
import { statusBadge } from './ui/status-badge.ts';

/**
 * 系统状态 · 回复结束 (the last 7 UTC days of how replies ended, and group chat today and in the last 24 hours) and 失败回复诊断 (past
 * failed replies explained from the stored rows). Both are read-only and hold no id, email, nickname or content: codes, stages, counts
 * and times; a conversation is only a label (C1, C2, …) that means something inside this answer.
 */
export const STAGE_WORDS: Readonly<Record<ReplyEndStage, string>> = {
  admission: '受理',
  queue: '排队',
  budget: '预算',
  batching: '连发合并',
  dispatch: '发起调用',
  draft: '草稿',
  review: '审核',
  voice: '语音',
  'end-reconcile': '收尾核对',
};
const LAST_STAGE_WORDS = {
  queue: '一直在排队',
  dispatch: '开始了但没发出调用',
  draft: '草稿',
  review: '审核',
  voice: '语音',
} as const;
const STATUS_WORDS = { failed: '失败', unknown: '结果未知' } as const;
const QUOTA_WORDS = { reserved: '额度还预留着', used: '额度已用掉', released: '额度已退回' } as const;
const STATE_WORDS = { not_sent: '未发出', sent: '已发出', unknown: '结果未知', known: '已确认' } as const;
const KIND_WORDS = { failed: '失败', cancelled: '玩家取消', batch_refused: '连发被拒' } as const;
const EVENT_WORDS = { breaker_open: '预算保护断开', alarm_no_progress: '定时任务无进展' } as const;
/** Codes whose console sentence elsewhere speaks about editing or an unknown outcome; here they describe how a reply ended. */
const END_SENTENCE: Readonly<Record<string, string>> = {
  CHARACTER_DELETED: '角色已被删除，这条回复没有发出。',
  INTERNAL_ERROR: '内部错误，没有更多信息。',
  RESET_BY_PLAYER: '玩家点了重新开始，这条回复被结束。',
};

/** A detail code that has no sentence of its own (a refusal of the request builder, a provider code): the code is on hover. */
const DETAIL_FALLBACK = '具体原因的代码在悬停里，可复制。';
/** What the provider answered to a refused call: 「状态码 400 · invalid_request_error」; the type is the provider's own token. */
const answerText = (status: number | null, type: string) =>
  status === null ? '' : `状态码 ${status}${type ? ` · ${type}` : ''}`;
const stageWord = (stage: ReplyEndStage | null) => (stage ? STAGE_WORDS[stage] : '—');
const seconds = (ms: number | null) => (ms === null ? '—' : `${exactCount(Math.round(ms / 1000))} 秒`);
const clock = (at: number | null) => dateTimeText(at);
const codeLine = (code: string | null) =>
  code === null
    ? h('span', { class: 'admin-hint', text: '没有记录（早于记录功能）' })
    : errorLine(code, END_SENTENCE[code] ? { sentence: END_SENTENCE[code] } : {});
const table = (caption: string, headers: string[], rows: (Node | string)[][], empty: string) =>
  h(
    'div',
    { class: 'admin-table-region' },
    h(
      'div',
      { class: 'admin-table-wrap' },
      rows.length
        ? h(
            'table',
            { class: 'admin-table', attrs: { 'aria-label': caption } },
            h('caption', { text: caption }),
            h('thead', {}, h('tr', {}, ...headers.map((label) => h('th', { text: label, attrs: { scope: 'col' } })))),
            h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((cell) => h('td', {}, cell))))),
          )
        : h('p', { class: 'admin-empty', text: empty }),
    ),
  );

const CHARGED_TIP = '发起时扣的点数，之后退回的不减，和消耗表的「用掉的点数」算法一样。';
/** The group-chat rows, in reading order: the label, its count, and the hover where the label alone could be misread. */
const GROUP_ROWS: readonly (readonly [label: string, key: keyof SystemGroupTurns, tip?: string])[] = [
  ['群聊轮数', 'turns', '玩家在群里发一次话算一轮，按开始时间计。'],
  ['1 条回复的轮', 'oneReply', '已结束的轮里发布出来的回复数；还在进行或一条都没发布的轮不计入。'],
  ['2 条回复的轮', 'twoReplies'],
  ['3 条及以上的轮', 'threeOrMoreReplies'],
  ['首位后中断：安全', 'cutSafety', '第一位的回复因安全原因被改写，后面的人不再接话。'],
  ['首位后中断：玩家又发言', 'cutSuperseded', '第一位回复后玩家又发了消息，后面的人不再接话。'],
  ['群聊回复失败', 'failed', '不含结果未知的回复。'],
  ['群聊回复跳过', 'skipped', '已排队、还没发出调用，玩家又发了消息。'],
  ['群聊回复结果未知', 'unknown', '供应商可能执行过，不会重试。'],
  ['群聊扣点', 'groupPoints', CHARGED_TIP],
  ['私聊扣点', 'privatePoints', CHARGED_TIP],
];

/**
 * The 7-day block of 系统状态: a count per day, and the most frequent endings with the stage they happened at.
 */
export function replyEndsPanel(deps: { load: () => Promise<SystemReplyEnds | null>; disposed: () => boolean }) {
  const heading = h('h3', {
    text: '回复结束（最近 7 天）',
    attrs: { title: '每条没有发布的回复是在哪个阶段、因为什么结束的。只含次数和时间，不含玩家信息和内容。' },
  });
  const body = h('div', {});
  const list = listRead({ content: [body], retry: () => void load().catch(() => {}), disposed: deps.disposed });
  const root = h('section', { class: 'system-section sys-reply-ends' }, heading, list.node, body);
  root.dataset.section = 'reply-ends';
  let missing = false;
  /** Resolves to false when nothing was read. */
  const load = () =>
    list.read(deps.load, (ends) => {
      missing = ends === null;
      if (ends) body.replaceChildren(...replyEndsTables(ends));
      else root.remove();
    });
  return {
    element: root,
    load,
    /** The server answered that it keeps no record of reply ends: the page then has no such section. */
    missing: () => missing,
    clear() {
      missing = false;
      list.clear();
      body.replaceChildren();
    },
  };
}
function replyEndsTables(ends: SystemReplyEnds): HTMLElement[] {
  const days = table(
    '最近 7 天每天的回复结束',
    ['日期（UTC）', '失败', '玩家取消', '连发被拒', '预算保护断开', '定时任务无进展'],
    ends.days.map((d) => [
      d.day,
      exactCount(d.failed),
      exactCount(d.cancelled),
      exactCount(d.batchRefused),
      exactCount(d.breakerOpen),
      exactCount(d.alarmNoProgress),
    ]),
    '最近 7 天没有记录。',
  );
  const top = table(
    '最近 7 天最常见的结束原因',
    ['类型', '原因', '阶段', '次数', '平均运行'],
    ends.top.map((row) => [
      statusBadge(KIND_WORDS[row.kind], row.kind === 'failed' ? 'danger' : 'neutral'),
      codeLine(row.code),
      stageWord(row.stage),
      exactCount(row.n),
      seconds(row.avgRunMs),
    ]),
    '最近 7 天没有记录。',
  );
  const events = ends.events.length
    ? table(
        '最近 7 天的服务事件',
        ['事件', '来源', '次数', '最长持续'],
        ends.events.map((row) => [
          EVENT_WORDS[row.kind],
          row.kind === 'breaker_open'
            ? codeLine(row.code)
            : hoverValue(h('span', { text: '定时任务' }), `来源：${row.code}`),
          exactCount(row.n),
          seconds(row.maxMs),
        ]),
        '',
      )
    : null;
  const { groups } = ends;
  const group = groups
    ? table(
        '群聊（今天和最近 24 小时）',
        ['项目', '今天（UTC）', '最近 24 小时'],
        GROUP_ROWS.map(([label, key, tip]) => [
          tip ? hoverValue(h('span', { text: label }), tip) : label,
          exactCount(groups.today[key]),
          exactCount(groups.last24h[key]),
        ]),
        '',
      )
    : null;
  return [days, top, ...(events ? [events] : []), ...(group ? [group] : [])];
}

/** 系统状态 · 重新开始: how often players started a chat over, per UTC day and character; counts only. */
export function chatResetsSection(resets: SystemChatResets | null | undefined): HTMLElement | null {
  if (!resets) return null;
  const section = h(
    'section',
    { class: 'system-section sys-chat-resets' },
    h('h3', {
      text: '重新开始（最近 7 天）',
      attrs: { title: '玩家每天对每个角色点了几次重新开始。只含次数，不含玩家信息和内容。' },
    }),
    table(
      '最近 7 天每天每个角色的重新开始',
      ['日期（UTC）', '角色', '次数'],
      resets.rows.map((row) => [row.day, row.name, exactCount(row.n)]),
      '最近 7 天没有记录。',
    ),
  );
  section.dataset.section = 'chat-resets';
  return section;
}

const conversationRow = (c: FailedConversation) => [
  c.conversation,
  exactCount(c.failed),
  exactCount(c.published),
  exactCount(c.longestRun),
  c.lengthBucket ?? '—',
  `${dateTimeText(c.firstAt)} → ${dateTimeText(c.lastAt)}`,
  exactCount(c.maxOpenAtAdmission),
  h('span', {}, ...c.codes.slice(0, 3).flatMap((x, i) => [i ? '；' : '', codeLine(x.code), ` × ${exactCount(x.n)}`])),
  c.lastStages.map((x) => `${LAST_STAGE_WORDS[x.stage]} ${exactCount(x.n)}`).join('、'),
];

/**
 * 失败回复诊断: past failed replies, newest first, and per conversation (C1, C2, …) how many failed, whether any reply was
 * published in between and what the ends were. Works on the rows already stored, so replies from before the end record are explained
 * by their calls, queue times and the player's other open replies. Nothing here writes.
 */
export function failedRepliesPanel(deps: {
  load: () => Promise<FailedRepliesView>;
  run: (work: () => Promise<void>) => Promise<void>;
  disposed: () => boolean;
}) {
  const heading = h('h3', {
    text: '失败回复诊断',
    attrs: {
      title:
        '最近 30 天里失败和结果未知的回复，按对话（C1、C2…）归类。早于结束记录的回复由已存的调用、排队时间和同一玩家的其它回复推算。不含玩家信息和内容。',
    },
  });
  const body = h('div', {});
  const list = listRead({ content: [body], retry: () => void load().catch(() => {}), disposed: deps.disposed });
  const root = h('section', { class: 'system-section sys-failed-replies' }, heading, list.node, body);
  const rowsTable = openTable<FailedReplyRow & { key: string }>({
    layout: 'table',
    label: '失败的回复',
    rowKey: (row) => row.key,
    emptyText: '最近 30 天没有失败的回复。',
    columns: [
      { key: 'conversation', label: '对话', cell: (r) => r.conversation, sortable: true },
      {
        key: 'createdAt',
        label: '收到时间',
        cell: (r) => clock(r.createdAt),
        sortValue: (r) => r.createdAt,
      },
      {
        key: 'status',
        label: '状态',
        cell: (r) => statusBadge(STATUS_WORDS[r.status], r.status === 'failed' ? 'danger' : 'warn'),
      },
      {
        key: 'endedAt',
        label: '结束时间',
        cell: (r) => {
          const text = h('span', { text: clock(r.endedAt) });
          return r.endedAtKind === 'estimated'
            ? hoverValue(text, '这条回复早于结束记录，时间由已存的数据推算。')
            : text;
        },
        sortValue: (r) => r.endedAt,
      },
      { key: 'deadlineAt', label: '期限', cell: (r) => seconds(r.deadlineAt - r.createdAt) },
      {
        key: 'endCode',
        label: '结束原因',
        cell: (r) =>
          r.endDetail || r.endHttpStatus !== null
            ? h(
                'span',
                {},
                codeLine(r.endCode),
                ...(r.endDetail
                  ? [h('br'), errorLine(r.endDetail, { sentence: sentenceOf(r.endDetail, DETAIL_FALLBACK) })]
                  : []),
                ...(r.endHttpStatus !== null
                  ? [
                      h('br'),
                      h('span', { class: 'is-mono admin-dev', text: answerText(r.endHttpStatus, r.endErrorType) }),
                    ]
                  : []),
              )
            : codeLine(r.endCode),
      },
      { key: 'endStage', label: '结束阶段', cell: (r) => stageWord(r.endStage) },
      { key: 'lastStage', label: '走到哪一步', cell: (r) => LAST_STAGE_WORDS[r.lastStage] },
      { key: 'quota', label: '额度', cell: (r) => QUOTA_WORDS[r.quota] },
      {
        key: 'open',
        label: '收到时同一玩家其它进行中',
        cell: (r) => `${exactCount(r.openAtAdmission)}（其中还没开始 ${exactCount(r.queuedAtAdmission)}）`,
        sortValue: (r) => r.openAtAdmission,
        align: 'end',
      },
      {
        key: 'attempts',
        label: '调用',
        cell: (r) =>
          r.attempts.length
            ? r.attempts
                .map(
                  (a) =>
                    `${STAGE_WORDS[a.stage]}：${STATE_WORDS[a.state]}${a.provider ? `（${a.provider}）` : ''}${
                      a.httpStatus === null ? '' : `（${answerText(a.httpStatus, a.errorType)}）`
                    }`,
                )
                .join('；')
            : '没有调用',
      },
      { key: 'chosenModel', label: '玩家选的模型', cell: (r) => r.chosenModel ?? '—' },
      { key: 'writer', label: '回复写法', cell: (r) => r.writer ?? '没有冻结' },
      { key: 'lengthBucket', label: '对话长度（玩家消息）', cell: (r) => r.lengthBucket ?? '—' },
      {
        key: 'sincePreviousMs',
        label: '距上一条失败',
        cell: (r) => (r.sincePreviousMs === null ? '—' : ageText(r.sincePreviousMs)),
        sortValue: (r) => r.sincePreviousMs,
      },
      { key: 'queueMs', label: '排队', cell: (r) => seconds(r.queueMs) },
      { key: 'runMs', label: '运行', cell: (r) => seconds(r.runMs) },
      {
        key: 'guardRefused',
        label: '预算守卫拒绝',
        cell: (r) => (r.guardRefused === null ? '—' : r.guardRefused ? '是' : '否'),
      },
    ],
  });
  /** Each of the two tables says itself that there is nothing in it. */
  function paint(view: FailedRepliesView) {
    rowsTable.setRows(view.rows.map((row, index) => ({ ...row, key: String(index) })));
    body.replaceChildren(
      table(
        '失败集中的对话',
        [
          '对话',
          '失败',
          '期间发布',
          '最长连续失败',
          '长度',
          '时间范围',
          '同时进行中（最多）',
          '结束原因',
          '走到哪一步',
        ],
        view.conversations.map(conversationRow),
        '最近 30 天没有失败的回复。',
      ),
      rowsTable.root,
      ...(view.truncated
        ? [h('p', { class: 'admin-hint', text: `只显示最新的 ${exactCount(view.rows.length)} 条。` })]
        : []),
    );
  }
  /** Resolves to false when nothing was read. */
  const load = () => list.read(deps.load, paint);
  return {
    element: root,
    load,
    clear() {
      list.clear();
      rowsTable.setRows([]);
      body.replaceChildren();
    },
  };
}

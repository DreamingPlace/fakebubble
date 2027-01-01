import type { OverviewView } from '../../../../../packages/contracts/web-system.ts';
import {
  STATS_RANGES,
  type ChartMetric,
  type ChartRange,
  type ChartView,
  type CohortRetention,
  type PlayerStatsDay,
  type PlayerStatsView,
  type StatsRange,
} from '../../../../../packages/contracts/web-stats.ts';
import { h } from '../cocreation/h.ts';
import { bucketAt, dollars, timeText } from './system-format.ts';
import { rmb } from './costs-view.ts';
import { countLabel } from './ui/chart-math.ts';
import { exactCount, exactMoney, hoverValue, partsText } from './ui/hover-value.ts';
import { rollNumber } from './ui/number-roll.ts';
import { buildSplit, figureOf, OTHER_ID, SPLITS, type Split, type SplitData } from './overview-split.ts';
import { listRead } from './ui/list-read.ts';
import { openTable, type OpenColumn } from './ui/open-table.ts';
import type { MakeExport } from './export/export-dialog.ts';
import { STATS_SHEETS } from './export/export-sheets.ts';
import { fillStatus, pageHead } from './ui/page-head.ts';
import { segmented } from './ui/segmented.ts';
import { xyChart, type XySeries } from './ui/xy-chart.ts';

/** The one-line summary of the 系统状态 warnings; null when there is nothing to say. */
export function warningLine(warnings: OverviewView['warnings']) {
  const parts = [
    warnings.priceExpiring > 0 ? `${exactCount(warnings.priceExpiring)} 项价格即将到期` : null,
    warnings.retentionFailing > 0 ? `${exactCount(warnings.retentionFailing)} 位玩家的清理失败` : null,
    warnings.unknownNew > 0 ? `近 24 小时新增 ${exactCount(warnings.unknownNew)} 次结果未确认的调用` : null,
  ].filter((part): part is string => part !== null);
  return parts.length ? parts.join(' · ') : null;
}

/** The grey of the second series (访客). */
const OTHER_COLOUR = '#C9C2B8';
const PRIMARY = '#5B4FC4';

/**
 * 总览's range: the whole page follows it. 1小时 (5-minute buckets) · 12 / 24 / 48 小时 (hourly)
 * come from the chart endpoint; 7 / 30 / 90 天 are the player statistics' days.
 */
type Short = '1h' | '12h' | '24h' | '48h';
type Span = Short | StatsRange;
const SHORTS: readonly Short[] = ['1h', '12h', '24h', '48h'];
const SPANS: ReadonlyArray<{ id: Span; label: string }> = [
  ...SHORTS.map((id) => ({ id, label: `${id.slice(0, -1)}小时` })),
  ...STATS_RANGES.map((n) => ({ id: n, label: `${n}天` })),
];
const isShort = (span: Span): span is Short => typeof span === 'string';
type Metric = 'replies' | 'chat' | 'active';
const METRICS: ReadonlyArray<{ id: Metric; label: string; unit: string }> = [
  { id: 'replies', label: '回复', unit: '条' },
  { id: 'chat', label: '聊天人数', unit: '人' },
  { id: 'active', label: '活跃', unit: '人' },
];
// No 饼图 (a share of a summed whole misleads for people, and 按角色 / 按模型 already show the split over time).
type Kind = 'line' | 'bar';
const KINDS: ReadonlyArray<{ id: Kind; label: string }> = [
  { id: 'line', label: '折线' },
  { id: 'bar', label: '柱状' },
];

/** The label of a bucket: 'HH:MM' for 5 minutes or an hour, 'MM-DD' for a UTC day on the axis, the whole date in tables. */
const bucketLabel = (bucket: string, short: boolean) => {
  const at = bucketAt(bucket);
  return at === null ? (short ? bucket.slice(5) : bucket) : timeText(at);
};
/** The first line of a bucket's hover: a day says it is a UTC day, an hour is in the console's zone. */
const bucketTip = (bucket: string) => `${bucketLabel(bucket, false)}${bucketAt(bucket) === null ? ' UTC' : ''}`;

const sum = (values: readonly (number | null)[]) => values.reduce<number>((a, b) => a + (b ?? 0), 0);
/** The last value that is known (the newest bucket the counters were running for). */
const latest = (values: readonly (number | null)[]) => {
  for (let i = values.length - 1; i >= 0; i--) if (values[i] !== null) return values[i]!;
  return null;
};
/**
 * What the chart shows for one series: replies add up over the window; players do not (a player who chats on two days is two
 * points but one person), so 聊天人数 shows the newest bucket's count instead of a sum.
 */
export const seriesFigure = (metric: ChartMetric, values: readonly (number | null)[]) =>
  metric === 'replies' ? (values.every((v) => v === null) ? null : sum(values)) : latest(values);

const addDays = (day: string, days: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const pct = (c: CohortRetention | null) =>
  c === null || c.cohort === 0 ? '—' : `${Math.round((c.retained / c.cohort) * 100)}%`;
const modelLabel = (model: string) => (model === '' ? '未选择模型' : model);

export type OverviewDeps = {
  load: () => Promise<OverviewView>;
  run: (work: () => Promise<void>) => Promise<void>;
  /** Reads a page again as a page-open: a lost connection then names the page. */
  runLatest?: (work: () => Promise<void>) => void;
  disposed: () => boolean;
  /** The page's 导出 button (without it there is none). */
  makeExport?: MakeExport | undefined;
  /** The hours and the people per character: the 22d chart endpoint (the owner and stats.read). */
  chart?:
    | {
        load: (metric: ChartMetric, range: ChartRange) => Promise<ChartView>;
        available?: () => boolean;
      }
    | undefined;
  /** The player statistics (the owner and stats.read): the day table, the splits, the trend and the CSV. */
  stats?:
    | {
        load: (range: StatsRange) => Promise<PlayerStatsView>;
        available?: () => boolean;
      }
    | undefined;
};

/**
 * 总览 (Overview3), with 玩家统计 merged in. The title row has the UTC day, the 系统状态 warning and ONE range for the whole page;
 * under it eight number tiles (two rows of four), the trend card (回复 / 聊天人数 / 活跃 × 折线 / 柱状 / 饼图), the 按天 table and
 * 按角色 beside 按模型. Every number is a hover target for its exact value. An administrator without stats.read sees today's two
 * tiles and the warning only.
 */
export function overviewView(root: HTMLElement, deps: OverviewDeps) {
  let span: Span = 7;
  let metric: Metric = 'replies';
  let kind: Kind = 'line';
  let overview: OverviewView | null = null;
  let stats: PlayerStatsView | null = null;
  let hourly: { replies: ChartView | null; chat: ChartView | null } = { replies: null, chat: null };
  let people: ChartView | null = null;
  // The one split of the whole page (全部 / 按角色 / 按模型): the trend chart AND the 统计表 follow it.
  let split: Split = 'all';
  // 「其他」 starts hidden (its grey sum dwarfs the named characters); its chip turns it on.
  const hiddenSeries = new Set<string>([OTHER_ID]);
  const resetHidden = () => {
    hiddenSeries.clear();
    hiddenSeries.add(OTHER_ID);
  };
  const splitViews = new Map<string, ChartView>();

  const status = h('span', { class: 'head-status' });
  const rangeSwitch = segmented(
    '时间范围',
    SPANS.map((s) => ({ id: String(s.id), label: s.label })),
    String(span),
    (id) => {
      span = /h$/.test(id) ? (id as Short) : (Number(id) as StatsRange);
      if (isShort(span) && metric === 'active') setMetric('replies');
      paintMetricTabs();
      // The numbers on screen are still the older range's until the new ones are read.
      content.dataset.stale = 'true';
      void deps.run(loadRange);
    },
    'm',
  );
  // The page's one 导出 button: the daily and hourly numbers and the spend, for the range chosen in its own dialog.
  const exportButton = deps.makeExport?.(() => [
    {
      id: 'stats',
      label: '统计',
      kind: 'stats',
      range: 'days',
      sheets: STATS_SHEETS,
      tip: '每天、每小时的回复和人数，以及消耗',
    },
  ]);
  const head = pageHead('总览', status, rangeSwitch.root, exportButton);

  // ---- tiles ----
  const tiles = h('section', { class: 'ov-tiles', attrs: { 'aria-label': '数字' } });

  // ---- trend ----
  const metricSwitch = segmented(
    '指标',
    METRICS.map(({ id, label }) => ({ id, label })),
    metric,
    (id) => {
      metric = id;
      resetHidden();
      paintSplitTabs();
      paintTableMode();
      if (split === 'all') {
        paintTrend();
        return;
      }
      paintTableMode();
      void deps.run(showSplit);
    },
    'm',
  );
  const kindSwitch = segmented(
    '图表类型',
    KINDS.map(({ id, label }) => ({ id, label })),
    kind,
    (id) => {
      kind = id;
      paintTrend();
    },
    'm',
  );
  const splitSwitch = segmented<Split>(
    '分组',
    SPLITS.map(({ id, label }) => ({ id, label })),
    split,
    (id) => {
      split = id;
      resetHidden();
      paintSplitTabs();
      paintTableMode();
      void deps.run(showSplit);
    },
    'm',
  );
  const legend = h('span', { class: 'ovx-legend' });
  const chart = xyChart();
  const chartBox = h('div', { class: 'ovx-pane ovx-line' }, chart.root);
  const trendEmpty = h('p', { class: 'ovx-empty', text: '还没有数据。', hidden: true });
  // A split has its own read. While it runs, or when it failed, the chart on screen is an older choice's: it stays, greyed.
  const plot = h('div', { class: 'ovx-plot' }, legend, chartBox, trendEmpty);
  const trendRead = listRead({
    content: [plot],
    retry: () => void showSplit().catch(() => {}),
    disposed: deps.disposed,
  });
  const trend = h(
    'section',
    { class: 'ovx-trend', attrs: { 'aria-label': '趋势' } },
    h(
      'div',
      { class: 'ovx-bar' },
      h('div', { class: 'ovx-switches' }, metricSwitch.root, splitSwitch.root),
      h('div', { class: 'ovx-tools' }, kindSwitch.root),
    ),
    trendRead.node,
    plot,
  );

  // ---- 按天 ----
  type DayRow = { key: string; label: string; counts: PlayerStatsDay | PlayerStatsView['totals']; total: boolean };
  const num = (n: number) => exactCount(n);
  const dayColumns: OpenColumn<DayRow>[] = [
    {
      key: 'day',
      label: '日期 UTC',
      width: '130px',
      mono: true,
      cell: (r) => r.label,
      tip: (r) => (r.total ? null : `${r.label} UTC`),
    },
    {
      key: 'signups',
      label: '新注册',
      align: 'end',
      mono: true,
      cell: (r) => num(r.counts.signups),
      tip: (r) => exactCount(r.counts.signups),
    },
    {
      key: 'guests',
      label: '新访客',
      align: 'end',
      mono: true,
      cell: (r) => num(r.counts.newGuests),
      tip: (r) => exactCount(r.counts.newGuests),
    },
    {
      key: 'active',
      label: '活跃',
      align: 'end',
      mono: true,
      headTip: '注册 / 访客',
      cell: (r) => num(r.counts.activeRegistered + r.counts.activeGuests),
      tip: (r) =>
        partsText([
          ['注册', r.counts.activeRegistered],
          ['访客', r.counts.activeGuests],
        ]),
    },
    {
      key: 'chat',
      label: '聊天人数',
      align: 'end',
      mono: true,
      headTip: '注册 / 访客',
      cell: (r) => num(r.counts.chatRegistered + r.counts.chatGuests),
      tip: (r) =>
        partsText([
          ['注册', r.counts.chatRegistered],
          ['访客', r.counts.chatGuests],
        ]),
    },
    {
      key: 'replies',
      label: '回复',
      align: 'end',
      mono: true,
      headTip: '成功 / 失败 / 未知',
      cell: (r) => num(r.counts.repliesPublished + r.counts.repliesFailed + r.counts.repliesUnknown),
      tip: (r) =>
        partsText([
          ['成功', r.counts.repliesPublished],
          ['失败', r.counts.repliesFailed],
          ['未知', r.counts.repliesUnknown],
        ]),
    },
    {
      key: 'voice',
      label: '语音回复',
      align: 'end',
      mono: true,
      cell: (r) => num(r.counts.voiceReplies),
      tip: (r) => exactCount(r.counts.voiceReplies),
    },
    {
      key: 'deleted',
      label: '删除账号',
      align: 'end',
      mono: true,
      cell: (r) => num(r.counts.deletedAccounts),
      tip: (r) => exactCount(r.counts.deletedAccounts),
    },
    {
      key: 'clean',
      label: '清理',
      align: 'end',
      mono: true,
      headTip: '不活跃清理 / 试用到期清理',
      cell: (r) => num(r.counts.inactivePurged + r.counts.expiredPurged),
      tip: (r) =>
        partsText([
          ['不活跃', r.counts.inactivePurged],
          ['试用到期', r.counts.expiredPurged],
        ]),
    },
    {
      key: 'd1',
      label: '次日留存',
      align: 'end',
      mono: true,
      cell: (r) => pct(r.counts.d1),
      tip: (r) => (r.counts.d1 ? `${r.counts.d1.retained} / ${r.counts.d1.cohort}` : '还要等一天'),
    },
    {
      key: 'd7',
      label: '7 日留存',
      align: 'end',
      mono: true,
      cell: (r) => pct(r.counts.d7),
      tip: (r) => (r.counts.d7 ? `${r.counts.d7.retained} / ${r.counts.d7.cohort}` : '要满 7 天才有'),
    },
  ];
  // Every column sorts (the 合计 row stays last).
  const ratio = (c: CohortRetention | null) => (c && c.cohort ? c.retained / c.cohort : null);
  const daySort: Record<string, (r: DayRow) => number | string | null> = {
    day: (r) => r.label,
    signups: (r) => r.counts.signups,
    guests: (r) => r.counts.newGuests,
    active: (r) => r.counts.activeRegistered + r.counts.activeGuests,
    chat: (r) => r.counts.chatRegistered + r.counts.chatGuests,
    replies: (r) => r.counts.repliesPublished + r.counts.repliesFailed + r.counts.repliesUnknown,
    voice: (r) => r.counts.voiceReplies,
    deleted: (r) => r.counts.deletedAccounts,
    clean: (r) => r.counts.inactivePurged + r.counts.expiredPurged,
    d1: (r) => ratio(r.counts.d1),
    d7: (r) => ratio(r.counts.d7),
  };
  for (const column of dayColumns) column.sortValue = daySort[column.key]!;
  const days = openTable<DayRow>({
    label: '玩家统计（按天）',
    className: 'ov-days',
    rowKey: (r) => r.key,
    columns: dayColumns,
    emptyText: '还没有统计数据。玩家访问或聊天之后，每日数字会显示在这里。',
    rowClass: (r) => (r.total ? 'is-total' : ''),
    pinLast: (r) => r.total,
  });

  // ---- 按角色 / 按模型: the same table, other rows (the columns that apply: 成功 / 失败 / 未知 / 回复 / 语音回复) ----
  type SplitRow = {
    key: string;
    label: string;
    published: number;
    failed: number;
    unknown: number;
    voice: number;
    total: boolean;
    tip: string | null;
    /** Every replies of the table this row is in (for 占比). */
    whole: number;
  };
  const splitColumns = (first: string): OpenColumn<SplitRow>[] => [
    { key: 'name', label: first, mono: false, cell: (r) => r.label, tip: (r) => r.tip, sortValue: (r) => r.label },
    {
      key: 'published',
      label: '成功',
      align: 'end',
      mono: true,
      cell: (r) => num(r.published),
      tip: (r) => exactCount(r.published),
      sortValue: (r) => r.published,
    },
    {
      key: 'failed',
      label: '失败',
      align: 'end',
      mono: true,
      cell: (r) => num(r.failed),
      tip: (r) => exactCount(r.failed),
      sortValue: (r) => r.failed,
    },
    {
      key: 'unknown',
      label: '未知',
      align: 'end',
      mono: true,
      cell: (r) => num(r.unknown),
      tip: (r) => exactCount(r.unknown),
      sortValue: (r) => r.unknown,
    },
    {
      key: 'replies',
      label: '回复',
      align: 'end',
      mono: true,
      headTip: '成功 + 失败 + 未知',
      cell: (r) => num(r.published + r.failed + r.unknown),
      tip: (r) =>
        partsText([
          ['成功', r.published],
          ['失败', r.failed],
          ['未知', r.unknown],
        ]),
      sortValue: (r) => r.published + r.failed + r.unknown,
    },
    {
      key: 'voice',
      label: '语音回复',
      align: 'end',
      mono: true,
      cell: (r) => num(r.voice),
      tip: (r) => exactCount(r.voice),
      sortValue: (r) => r.voice,
    },
    {
      key: 'share',
      label: '占比',
      align: 'end',
      mono: true,
      headTip: '这一行的回复占全部回复的比例',
      cell: (r) => shareOf(r),
      tip: (r) => `${exactCount(r.published + r.failed + r.unknown)} / ${exactCount(r.whole)}`,
      sortValue: (r) => r.published + r.failed + r.unknown,
    },
  ];
  // 占比: a row's replies over the replies of every row (the 合计 row is 100%).
  const shareOf = (r: SplitRow) =>
    r.whole > 0 ? `${Math.round(((r.published + r.failed + r.unknown) / r.whole) * 1000) / 10}%` : '—';
  /** What opens under a row: the shared inset block of an opened row, so nothing in it touches the table's edges. */
  const splitDays = (...nodes: Node[]) => h('div', { class: 'ot-detail ov-split-days' }, ...nodes);
  const noDays = (text: string) => splitDays(h('p', { class: 'admin-hint', text, attrs: { 'data-empty': 'true' } }));
  /** The per-day values of one row, read from the same chart data the 趋势 draws (published replies per UTC day, names only). */
  const dayDetail =
    (kindOfSplit: 'character' | 'model', chat = false) =>
    async (row: SplitRow) => {
      if (row.total) return noDays('合计没有逐日明细。');
      if (isShort(span) || !chartOn()) return noDays('这段时间没有逐日数据。');
      const metricName: ChartMetric = chat ? 'chat_users' : 'replies';
      const key = `${metricName}|${rangeId()}`;
      if (!splitViews.has(key)) splitViews.set(key, await deps.chart!.load(metricName, rangeId()));
      const view = splitViews.get(key)!;
      const own = (kindOfSplit === 'character' ? view.characters : view.models)?.find(
        (s) => (kindOfSplit === 'model' ? modelLabel(s.name) : s.name) === row.label,
      );
      if (!own) return noDays('这段时间没有逐日数据。');
      const lines = view.buckets.map((bucket, i) => ({ bucket, value: own.values[i] ?? null })).reverse();
      return splitDays(
        h('p', {
          class: 'admin-hint',
          text: `${row.label} · ${chat ? '每天的聊天人数' : '每天的成功回复'}（UTC，新的在前）`,
        }),
        h(
          'ul',
          { class: 'ov-split-day-list' },
          ...lines.map((l) =>
            h(
              'li',
              {},
              h('span', { class: 'is-mono', text: l.bucket }),
              hoverValue(
                h('b', { class: 'is-mono', text: l.value === null ? '—' : exactCount(l.value) }),
                l.value === null ? '这天还没有开始统计' : `${exactCount(l.value)} ${chat ? '人' : '条'}`,
              ),
            ),
          ),
        ),
      );
    };
  const byCharacter = openTable<SplitRow>({
    label: '玩家统计（按角色）',
    className: 'ov-by',
    detail: dayDetail('character'),
    rowKey: (r) => r.key,
    columns: splitColumns('角色'),
    emptyText: '这段时间还没有回复。',
    rowClass: (r) => (r.total ? 'is-total' : ''),
    pinLast: (r) => r.total,
  });
  // 聊天人数 × 按角色: a player who chatted with two characters is in both rows, so the rows do not add up to a whole and 占比 is not
  // shown. The counts stay; this is the same table without that column.
  const byCharacterChat = openTable<SplitRow>({
    label: '玩家统计（按角色，聊天人数）',
    className: 'ov-by',
    detail: dayDetail('character', true),
    rowKey: (r) => r.key,
    columns: splitColumns('角色').filter((c) => c.key !== 'share'),
    emptyText: '这段时间还没有回复。',
    rowClass: (r) => (r.total ? 'is-total' : ''),
    pinLast: (r) => r.total,
  });
  const byModel = openTable<SplitRow>({
    label: '玩家统计（按模型）',
    className: 'ov-by',
    detail: dayDetail('model'),
    rowKey: (r) => r.key,
    columns: splitColumns('模型'),
    emptyText: '这段时间还没有回复。',
    rowClass: (r) => (r.total ? 'is-total' : ''),
    pinLast: (r) => r.total,
  });
  // The 统计表 has no switch of its own; the page's 全部 / 按角色 / 按模型 chooses its rows.
  type TableMode = 'day' | 'character' | 'model';
  const tableModeOf = (): TableMode => (split === 'all' ? 'day' : split);
  const tableNote = h('span', { class: 'ov-table-note', hidden: true });
  const tableTitle = h('h3', { text: '统计表' });
  const daysCard = h(
    'section',
    { class: 'ov-card ad-tip-bounds', attrs: { 'aria-label': '统计表' } },
    h('div', { class: 'ov-table-head' }, tableTitle, h('div', { class: 'ovx-tools' }, tableNote)),
    days.root,
    byCharacter.root,
    byCharacterChat.root,
    byModel.root,
  );
  function paintTableMode() {
    const tableMode = tableModeOf();
    days.root.hidden = tableMode !== 'day';
    const chatRoles = metric === 'chat';
    byCharacter.root.hidden = tableMode !== 'character' || chatRoles;
    byCharacterChat.root.hidden = tableMode !== 'character' || !chatRoles;
    byModel.root.hidden = tableMode !== 'model';
    tableNote.hidden = !(isShort(span) && tableMode !== 'day');
    tableNote.textContent = '近 7 天';
  }
  paintTableMode();

  const content = h('div', { class: 'ad-list-content' }, tiles, trend, daysCard);
  const list = listRead({
    content: [content],
    retry: () => (deps.runLatest ?? deps.run)(load),
    disposed: deps.disposed,
    rows: 6,
  });
  root.replaceChildren(head, list.node, content);

  function setMetric(next: Metric) {
    metric = next;
    metricSwitch.set(next);
  }
  /** Why a split is not offered for this metric and range (null when it is). Never a guess: no data, no tab. */
  function splitDisabledReason(next: Exclude<Split, 'all'>): string | null {
    if (metric === 'active') return '活跃是按玩家统计的，没有按角色或按模型的数据。';
    if (!chartOn()) return '这个账号读不到按角色、按模型的数据。';
    if (next === 'model' && metric === 'chat') return '聊天人数是按角色统计的，没有按模型的数据。';
    if (next === 'model' && isShort(span)) return '按小时的统计没有记录模型，请选 7 天以上。';
    return null;
  }
  function paintSplitTabs() {
    for (const id of ['character', 'model'] as const) {
      const button = splitSwitch.buttons.get(id);
      if (!button) continue;
      const why = splitDisabledReason(id);
      button.disabled = why !== null;
      // The page re-enables every control after a request; data-locked is the lock it honours.
      button.dataset.locked = String(why !== null);
      if (why) button.setAttribute('title', why);
      else button.removeAttribute('title');
    }
    if (split !== 'all' && splitDisabledReason(split)) {
      split = 'all';
      splitSwitch.set('all');
      resetHidden();
      // the 统计表 follows the switch, so it goes back to the days too
      paintTableMode();
    }
  }
  function paintMetricTabs() {
    paintSplitTabs();
    const active = metricSwitch.buttons.get('active');
    if (active) {
      active.disabled = isShort(span);
      active.dataset.locked = String(isShort(span));
      if (isShort(span)) active.title = '按小时没有活跃数';
      else active.removeAttribute('title');
    }
  }

  // ---- paint ----
  const tile = (label: string, value: string, sub: string, tip: string, count?: number) => {
    const big = h('span', { class: 'ov-big', text: value });
    if (count !== undefined) rollNumber(big, count, (v) => exactCount(Math.round(v)));
    return h(
      'div',
      { class: 'ov-tile' },
      h('span', { class: 'ov-tile-label', text: label }),
      hoverValue(big, tip),
      h('span', { class: 'ov-tile-sub', text: sub }),
    );
  };
  function paintTiles() {
    const view = overview;
    if (!view) return;
    const today = view.today;
    const list: HTMLElement[] = [
      tile(
        `今日回复`,
        exactCount(today.replies),
        `语音 ${exactCount(today.voiceReplies)} · 失败 ${exactCount(today.failedReplies)}`,
        `成功 ${exactCount(today.replies)} · 失败 ${exactCount(today.failedReplies)} · 语音 ${exactCount(today.voiceReplies)}`,
        today.replies,
      ),
      tile(
        '今日花费 · 列表价',
        today.spendMicros === null ? '—' : dollars(today.spendMicros),
        '',
        today.spendMicros === null ? '还没有记录' : exactMoney(today.spendMicros),
      ),
    ];
    if (view.stats) {
      const todayDay = stats?.days[0]?.day ?? '';
      const yesterday: PlayerStatsDay | null =
        todayDay && stats?.days[1]?.day === addDays(todayDay, -1) ? stats.days[1]! : null;
      const y = view.stats.yesterday;
      const fen = view.stats.monthListCostRmbFen;
      list.push(
        // Dollars are the headline (what the providers bill), ¥ under it, as on 消耗表.
        view.stats.monthListCostMicros === undefined
          ? tile('本月花费 · 约', rmb(fen), '', `¥${(fen / 100).toFixed(2)}（列表价按汇率折算）`)
          : tile(
              '本月花费',
              dollars(view.stats.monthListCostMicros),
              `≈ ${rmb(fen)}`,
              `列表价 ${exactMoney(view.stats.monthListCostMicros)} · 约 ¥${(fen / 100).toFixed(2)}`,
            ),
        tile(`昨日新注册`, exactCount(y.signups), '', `${y.day} UTC · ${exactCount(y.signups)} 人`, y.signups),
        tile(
          '昨日活跃',
          exactCount(y.active),
          yesterday ? `注册 ${yesterday.activeRegistered} · 访客 ${yesterday.activeGuests}` : '',
          `${y.day} UTC`,
          y.active,
        ),
        tile(
          '昨日聊天人数',
          yesterday ? exactCount(yesterday.chatRegistered + yesterday.chatGuests) : '—',
          yesterday ? `注册 ${yesterday.chatRegistered} · 访客 ${yesterday.chatGuests}` : '',
          `${y.day} UTC`,
        ),
        tile(
          '次日留存',
          stats ? pct(stats.totals.d1) : '—',
          '注册玩家',
          stats?.totals.d1 ? `${stats.totals.d1.retained} / ${stats.totals.d1.cohort}` : '还要等一天',
        ),
        tile(
          '7 日留存',
          stats ? pct(stats.totals.d7) : '—',
          '注册玩家',
          stats?.totals.d7 ? `${stats.totals.d7.retained} / ${stats.totals.d7.cohort}` : '要满 7 天才有',
        ),
      );
    }
    tiles.replaceChildren(...list);
  }
  function paintStatus() {
    const view = overview;
    if (!view) return;
    const note = warningLine(view.warnings);
    const utc = h('span', { class: 'is-mono', text: `UTC ${view.day}` });
    if (stats?.since) hoverValue(utc, `统计自 ${stats.since} 起`);
    const pill = note
      ? h(
          'a',
          // A failing cleanup goes straight to its section (and its table) in 系统状态; the other warnings to the page.
          { class: 'ov-warn', attrs: { href: view.warnings.retentionFailing > 0 ? '#/system/cleanup' : '#/system' } },
          h('i'),
          note,
        )
      : h('span', { class: 'is-ok', text: '正常' });
    fillStatus(status, utc, pill);
  }

  function series(): {
    names: [string, string];
    colors: [string, string];
    a: (number | null)[];
    b: (number | null)[];
    buckets: string[];
    hourly: boolean;
    /** Replies: the failed ones per bucket, shown as a rate on the hover and the legend (never a second line). */
    failed?: (number | null)[];
  } | null {
    if (isShort(span)) {
      const view = metric === 'chat' ? hourly.chat : hourly.replies;
      if (!view) return null;
      return {
        names: ['合计', '合计'],
        colors: [PRIMARY, PRIMARY],
        a: view.total,
        b: view.total.map(() => null),
        buckets: view.buckets,
        hourly: true,
      };
    }
    if (!stats) return null;
    const chrono = [...stats.days].reverse();
    if (metric === 'replies')
      return {
        names: ['成功', '成功'],
        colors: [PRIMARY, PRIMARY],
        a: chrono.map((d) => d.repliesPublished),
        b: chrono.map(() => null),
        buckets: chrono.map((d) => d.day),
        hourly: false,
        failed: chrono.map((d) => d.repliesFailed),
      };
    if (metric === 'chat')
      return {
        names: ['注册玩家', '访客'],
        colors: [PRIMARY, OTHER_COLOUR],
        a: chrono.map((d) => d.chatRegistered),
        b: chrono.map((d) => d.chatGuests),
        buckets: chrono.map((d) => d.day),
        hourly: false,
      };
    return {
      names: ['注册玩家', '访客'],
      colors: [PRIMARY, OTHER_COLOUR],
      a: chrono.map((d) => d.activeRegistered),
      b: chrono.map((d) => d.activeGuests),
      buckets: chrono.map((d) => d.day),
      hourly: false,
    };
  }

  const rangeId = (): ChartRange => (isShort(span) ? span : (`${span}d` as ChartRange));
  const chartMetric = (): ChartMetric => (metric === 'chat' ? 'chat_users' : 'replies');
  /** The chart read the split draws from: the hourly one for 24H, else the one for this metric and range (read when first needed). */
  const splitView = (): ChartView | null =>
    isShort(span)
      ? metric === 'chat'
        ? hourly.chat
        : hourly.replies
      : (splitViews.get(`${chartMetric()}|${rangeId()}`) ?? null);
  /** The read the split needs beside the range's own numbers (null when it needs none). */
  const splitReadKey = () => (split === 'all' || isShort(span) || !chartOn() ? null : `${chartMetric()}|${rangeId()}`);
  /** Draws the chosen split, after its read when it was not read yet. */
  async function showSplit() {
    const key = splitReadKey();
    if (key && !splitViews.has(key)) {
      plot.dataset.stale = 'true';
      const read = await trendRead.read(
        () => deps.chart!.load(chartMetric(), rangeId()),
        (view) => void splitViews.set(key, view),
      );
      if (!read) return;
    }
    paintTrend(true);
    paintSplits();
  }
  function paintSplit(replay: boolean) {
    const kindOfSplit = split as Exclude<Split, 'all'>;
    const view = splitView();
    const data: SplitData | null = view ? buildSplit(view, kindOfSplit) : null;
    const known = !!data && data.series.some((s) => s.values.some((v) => v !== null));
    trendEmpty.textContent = !data
      ? `这段时间没有${kindOfSplit === 'model' ? '按模型' : '按角色'}的数据。`
      : metric === 'chat' && !known && kindOfSplit === 'character'
        ? '这段时间没有按角色的聊天人数记录（下面的统计表是回复数）。'
        : '还没有数据。';
    trendEmpty.hidden = known;
    chartBox.hidden = !known;
    if (!data || !known) {
      legend.replaceChildren();
      return;
    }
    const unit = METRICS.find((m) => m.id === metric)!.unit;
    const heading = kindOfSplit === 'character' ? '按角色' : '按模型';
    const figureText = (values: readonly (number | null)[]) => {
      const figure = figureOf(chartMetric(), values);
      return figure === null ? '—' : countLabel(figure);
    };
    legend.replaceChildren(
      ...data.series.map((s) => {
        const figure = figureOf(chartMetric(), s.values);
        const chip = h(
          'button',
          {
            class: `ovx-chip is-toggle${hiddenSeries.has(s.id) ? ' is-off' : ''}`,
            attrs: { type: 'button', 'aria-pressed': String(!hiddenSeries.has(s.id)), 'data-series': s.id },
          },
          h('i', { class: 'ovx-dot' }),
          h('span', { class: 'ovx-chip-name', text: s.name }),
          ' ',
          h('b', { text: figureText(s.values) }),
        );
        (chip.querySelector?.('i') as HTMLElement | null)?.style.setProperty('--c', s.color);
        chip.addEventListener('click', () => {
          if (hiddenSeries.has(s.id)) hiddenSeries.delete(s.id);
          else hiddenSeries.add(s.id);
          paintTrend(false);
        });
        return hoverValue(
          chip,
          `${s.name} ${metric === 'replies' ? '成功回复 ' : ''}${figure === null ? '—' : exactCount(figure)} ${unit}${metric === 'replies' ? '（这段时间的合计）' : '（最新一格）'}。点一下隐藏或显示。`,
        );
      }),
    );
    const step = Math.max(1, Math.ceil(data.buckets.length / 8));
    const list: XySeries[] = data.series.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      values: s.values,
      on: !hiddenSeries.has(s.id),
    }));
    chart.update(
      {
        mode: kind === 'bar' ? 'bar' : 'line',
        series: list,
        buckets: data.buckets.map((b) => bucketLabel(b, false)),
        ticks: data.buckets
          .map((b, index) => ({ index, label: bucketLabel(b, true) }))
          .filter((t) => t.index % step === 0),
        axisLabel: countLabel,
        integer: true,
        valueLabel: countLabel,
        ariaLabel: `${METRICS.find((m) => m.id === metric)!.label}${heading}${kind === 'bar' ? '柱状' : '折线'}`,
        tipLines: (i) => [
          bucketTip(data.buckets[i]!),
          ...list.map((s) => `${s.name} ${s.values[i] == null ? '—' : exactCount(s.values[i]!)} ${unit}`),
          `合计 ${data.total[i] == null ? '—' : exactCount(data.total[i]!)} ${unit}${metric === 'chat' ? '（同一玩家只算一次）' : ''}`,
        ],
      },
      replay,
    );
  }
  function paintTrend(replay = false) {
    // Not read yet: the read that is on its way paints it.
    if (split !== 'all' && !splitView()) return;
    trendRead.clear();
    trendRead.settle(1, '');
    delete plot.dataset.stale;
    if (split !== 'all') {
      paintSplit(replay);
      return;
    }
    trendEmpty.textContent = '还没有数据。';
    const data = series();
    const unit = METRICS.find((m) => m.id === metric)!.unit;
    const known = !!data && (data.a.some((v) => v !== null) || data.b.some((v) => v !== null));
    trendEmpty.hidden = known;
    chartBox.hidden = !known;
    if (!data || !known) {
      legend.replaceChildren();
      return;
    }
    const single = data.names[0] === data.names[1];
    const figureOf = (values: readonly (number | null)[]) => seriesFigure(chartMetric(), values);
    const chip = (name: string, color: string, values: readonly (number | null)[]) => {
      const figure = figureOf(values);
      const node = h(
        'span',
        { class: 'ovx-chip' },
        h('i', { class: 'ovx-dot' }),
        `${name} `,
        h('b', { text: figure === null ? '—' : countLabel(figure) }),
      );
      (node.querySelector?.('i') as HTMLElement | null)?.style.setProperty('--c', color);
      return hoverValue(
        node,
        `${name} ${figure === null ? '—' : exactCount(figure)} ${unit}${metric === 'replies' ? '（这段时间的合计）' : '（最新一格）'}`,
      );
    };
    // 失败 is a rate beside 成功 (a second line on the same axis read as a second kind of reply).
    const failed = data.failed;
    const rateOf = (ok: number, bad: number) => (ok + bad > 0 ? `${Math.round((bad / (ok + bad)) * 1000) / 10}%` : '—');
    const failedSum = failed ? sum(failed) : 0;
    const rateChip = failed
      ? hoverValue(
          h('span', { class: 'ovx-chip is-rate' }, '失败率 ', h('b', { text: rateOf(sum(data.a), failedSum) })),
          `失败 ${exactCount(failedSum)} 条 · 成功 ${exactCount(sum(data.a))} 条（这段时间的合计）`,
        )
      : null;
    legend.replaceChildren(
      chip(data.names[0], data.colors[0], data.a),
      ...(single ? [] : [chip(data.names[1], data.colors[1], data.b)]),
      ...(rateChip ? [rateChip] : []),
    );
    const step = Math.max(1, Math.ceil(data.buckets.length / 8));
    const list: XySeries[] = [
      { id: 'a', name: data.names[0], color: data.colors[0], values: data.a, on: true },
      ...(single ? [] : [{ id: 'b', name: data.names[1], color: data.colors[1], values: data.b, on: true }]),
    ];
    chart.update(
      {
        mode: kind === 'bar' ? 'bar' : 'line',
        series: list,
        buckets: data.buckets.map((b) => bucketLabel(b, false)),
        ticks: data.buckets
          .map((b, index) => ({ index, label: bucketLabel(b, true) }))
          .filter((t) => t.index % step === 0),
        axisLabel: countLabel,
        integer: true,
        valueLabel: countLabel,
        ariaLabel: `${METRICS.find((m) => m.id === metric)!.label}${kind === 'bar' ? '柱状' : '折线'}`,
        tipLines: (i) => [
          bucketTip(data.buckets[i]!),
          ...list.map((s) => `${s.name} ${s.values[i] == null ? '—' : exactCount(s.values[i]!)} ${unit}`),
          ...(failed && failed[i] != null
            ? [`失败 ${exactCount(failed[i]!)} ${unit} · 失败率 ${rateOf(data.a[i] ?? 0, failed[i]!)}`]
            : []),
        ],
      },
      replay,
    );
  }
  function paintSplits() {
    const view = stats;
    if (!view) {
      byCharacter.setRows([]);
      byCharacterChat.setRows([]);
      byModel.setRows([]);
      return;
    }
    const totalRow = (rows: SplitRow[]): SplitRow => ({
      key: 'total',
      label: '合计',
      published: rows.reduce((n, r) => n + r.published, 0),
      failed: rows.reduce((n, r) => n + r.failed, 0),
      unknown: rows.reduce((n, r) => n + r.unknown, 0),
      voice: rows.reduce((n, r) => n + r.voice, 0),
      total: true,
      tip: null,
      whole: rows.reduce((n, r) => n + r.published + r.failed + r.unknown, 0),
    });
    const wholeOf = (list: ReadonlyArray<{ published: number; failed: number; unknown: number }>) =>
      list.reduce((n, r) => n + r.published + r.failed + r.unknown, 0);
    const chatFor = (name: string) => {
      const chart = people;
      if (!chart || chart.bucket !== 'day') return null;
      const todayDay = view.days[0]?.day ?? '';
      const index = chart.buckets.indexOf(addDays(todayDay, -1));
      return index < 0 ? null : (chart.characters.find((c) => c.name === name)?.values[index] ?? null);
    };
    const charsWhole = wholeOf(view.byCharacter);
    const chars: SplitRow[] = view.byCharacter.map((c) => {
      const chat = chatFor(c.name);
      return {
        key: c.name,
        label: c.name,
        published: c.published,
        failed: c.failed,
        unknown: c.unknown,
        voice: c.voice,
        total: false,
        whole: charsWhole,
        tip: chat === null ? null : `${c.name} · 昨日聊天 ${exactCount(chat)} 人`,
      };
    });
    byCharacter.setRows(chars.length ? [...chars, totalRow(chars)] : []);
    byCharacterChat.setRows(chars.length ? [...chars, totalRow(chars)] : []);
    const modelsWhole = wholeOf(view.byModel);
    const models: SplitRow[] = view.byModel.map((m) => ({
      key: m.model || '(none)',
      label: modelLabel(m.model),
      published: m.published,
      failed: m.failed,
      unknown: m.unknown,
      voice: m.voice,
      total: false,
      whole: modelsWhole,
      tip: null,
    }));
    byModel.setRows(models.length ? [...models, totalRow(models)] : []);
    paintTableMode();
  }
  function paintDays() {
    const view = stats;
    if (!view || !view.days.length) {
      days.setRows([]);
      return;
    }
    const rows: DayRow[] = view.days.map((d) => ({ key: d.day, label: d.day, counts: d, total: false }));
    // The hours: today and yesterday (48 hours: the day before too); the other ranges: every day, then the totals.
    const shownRows = isShort(span) ? rows.slice(0, span === '48h' ? 3 : 2) : rows;
    days.setRows(
      isShort(span) ? shownRows : [...shownRows, { key: 'total', label: '合计', counts: view.totals, total: true }],
    );
  }
  function paintAll(replay = false) {
    paintMetricTabs();
    paintStatus();
    paintTiles();
    paintTrend(replay);
    paintDays();
    paintSplits();
  }

  // ---- loading ----
  const statsRange = (): StatsRange => (isShort(span) ? 7 : span);
  const chartOn = () => !!deps.chart && deps.chart.available?.() !== false;
  const statsOn = () => !!deps.stats && deps.stats.available?.() !== false;
  async function readRange() {
    paintSplitTabs();
    const splitKey = splitReadKey();
    const [next, replies, chat, who, splitRead] = await Promise.all([
      statsOn() ? deps.stats!.load(statsRange()) : Promise.resolve(null),
      isShort(span) && chartOn() ? deps.chart!.load('replies', span) : Promise.resolve(null),
      isShort(span) && chartOn() ? deps.chart!.load('chat_users', span) : Promise.resolve(null),
      chartOn() ? deps.chart!.load('chat_users', '14d').catch(() => null) : Promise.resolve(null),
      splitKey ? deps.chart!.load(chartMetric(), rangeId()) : Promise.resolve(null),
    ]);
    return { next, hourly: { replies, chat }, who, splitKey, splitRead };
  }
  function takeRange(read: Awaited<ReturnType<typeof readRange>>) {
    stats = read.next;
    hourly = read.hourly;
    people = read.who;
    splitViews.clear();
    if (read.splitKey && read.splitRead) splitViews.set(read.splitKey, read.splitRead);
    delete content.dataset.stale;
    paintAll(true);
  }
  /** The split was changed while the range was being read: what it needs is read now. */
  const catchUpSplit = () => (split !== 'all' && !splitView() ? showSplit() : undefined);
  async function loadRange() {
    if (await list.read(readRange, takeRange)) await catchUpSplit();
  }
  async function load() {
    const read = await list.read(
      async () => {
        const view = await deps.load();
        return { view, range: statsOn() || chartOn() ? await readRange() : null };
      },
      ({ view, range }) => {
        overview = view;
        trend.hidden = !statsOn() && !chartOn();
        tiles.dataset.full = String(!!view.stats);
        daysCard.hidden = !statsOn();
        if (exportButton) exportButton.hidden = !statsOn();
        if (range) return takeRange(range);
        stats = null;
        paintAll();
      },
    );
    if (read) await catchUpSplit();
  }
  paintMetricTabs();
  return {
    opening: list.opening,
    load,
    /** The chart's current choices, for tests. */
    get chartState() {
      return { metric, span, kind, stats, overview };
    },
    clear() {
      tiles.replaceChildren();
      status.replaceChildren();
      legend.replaceChildren();
      days.setRows([]);
      byCharacter.setRows([]);
      byCharacterChat.setRows([]);
      byModel.setRows([]);
      list.clear();
      overview = null;
      stats = null;
      hourly = { replies: null, chat: null };
      people = null;
    },
  };
}

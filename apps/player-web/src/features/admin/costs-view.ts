import {
  SPEND_RECENT_RANGES,
  STATS_RANGES,
  type CostDay,
  type CostRow,
  type CostsView,
  type SpendDay,
  type SpendRecentModel,
  type SpendRecentRange,
  type SpendRecentView,
  type SpendView,
  type StatsRange,
  type StatsUserType,
} from '../../../../../packages/contracts/web-stats.ts';
import { h } from '../cocreation/h.ts';
import { bucketAt, dateTimeText, dollars, providerName, timeText } from './system-format.ts';
import { dollarLabel } from './ui/chart-math.ts';
import { exactCount, exactMoney, hoverValue } from './ui/hover-value.ts';
import { openTable, type OpenColumn } from './ui/open-table.ts';
import { segmented } from './ui/segmented.ts';
import { listState } from './ui/list-state.ts';
import { xyChart, type XyMarker, type XySeries } from './ui/xy-chart.ts';
import type { MakeExport } from './export/export-dialog.ts';
import { STATS_SHEETS } from './export/export-sheets.ts';
import { fillStatus, pageHead, statusLine } from './ui/page-head.ts';

/** Four decimals: a reply costs a fraction of a cent. */
const usd = (micros: number | null) => (micros === null ? '—' : `$${(micros / 1_000_000).toFixed(4)}`);
export const rmb = (fen: number) => `¥${(fen / 100).toFixed(2)}`;
const PHASES = { draft: '草稿', review: '审核', speech: '语音' } as const;
/** Provider and model are developer values (mono style, `.admin-dev`); the stage is a word. */
const modelPhase = (provider: string, model: string, phase: keyof typeof PHASES) =>
  h(
    'span',
    {},
    h('span', { class: 'admin-dev is-mono', text: `${providerName(provider)} / ${model}` }),
    ` / ${PHASES[phase]}`,
  );

/** 消耗表's range: 1 / 12 / 24 / 48 hours read the settled calls; 7 / 30 / 90 days the counters. */
export type CostRange = SpendRecentRange | StatsRange;
export const COST_RANGES: ReadonlyArray<{ id: CostRange; label: string }> = [
  ...SPEND_RECENT_RANGES.map((id) => ({ id, label: `${id.slice(0, -1)}小时` })),
  ...STATS_RANGES.map((days) => ({ id: days, label: `${days}天` })),
];
const isRecent = (range: CostRange): range is SpendRecentRange => typeof range === 'string';
/** A bucket on the axis: 'HH:MM' for 5 minutes or an hour, 'MM-DD' for a UTC day. */
const bucketTick = (bucket: string) => {
  const at = bucketAt(bucket);
  return at === null ? bucket.slice(5) : timeText(at);
};
/** A bucket in its hover: a day says it is a UTC day, an hour is in the console's zone. */
const bucketText = (bucket: string) => {
  const at = bucketAt(bucket);
  return at === null ? `${bucket} UTC` : dateTimeText(at);
};

/** 消耗表 splits a day's spend by who the reply was for, or by text and voice. There is no 管理员: nothing links one to a player. */
export type SpendSplit = 'user' | 'kind';
export const USER_PARTS: ReadonlyArray<{ id: StatsUserType | 'unclassified'; name: string; color: string }> = [
  { id: 'guest', name: '访客', color: '#BDB5AC' },
  { id: 'registered', name: '注册', color: '#9DB8F5' },
  { id: 'daily_refill', name: '每天补充', color: '#2F7BEA' },
  { id: 'unlimited', name: '不限量', color: '#7C4DEB' },
  { id: 'test', name: '测试组', color: '#2B2833' },
  { id: 'unclassified', name: '未归类', color: '#E8561E' },
];
export const KIND_PARTS = [
  { id: 'text', name: '文字', color: '#BDB5AC' },
  { id: 'voice', name: '语音（按字节上限估算）', color: '#2B2833' },
  { id: 'unclassified', name: '未归类', color: '#E8561E' },
] as const;
const toUsd = (micros: number) => micros / 1_000_000;

/**
 * The chart's series, oldest day first, in dollars. A day before the per-type counters ran has no figures (a gap on a line, an
 * empty bar). 未归类 is the spend of replies admitted before the counters, which has no frozen type.
 */
export function spendSeries(
  view: Pick<SpendView, 'days'>,
  split: SpendSplit,
  /** What the ledger charged on a day before the per-type counters ran, drawn as 未归类 (else that day is a gap). */
  ledgerOf: (day: string) => number | null = () => null,
) {
  const days = [...view.days].reverse();
  const part = (day: SpendDay, id: string): number | null => {
    if (day.types === null) {
      const ledger = ledgerOf(day.day);
      return id === 'unclassified' && ledger !== null ? toUsd(ledger) : null;
    }
    if (id === 'unclassified') return toUsd(day.unclassifiedMicros ?? 0);
    if (split === 'user') {
      const row = day.types.find((t) => t.userType === id);
      return toUsd((row?.textMicros ?? 0) + (row?.voiceMicros ?? 0));
    }
    return toUsd(day.types.reduce((sum, t) => sum + (id === 'text' ? t.textMicros : t.voiceMicros), 0));
  };
  const parts = split === 'user' ? USER_PARTS : KIND_PARTS;
  return {
    buckets: days.map((day) => day.day),
    series: parts.map((p) => {
      const values = days.map((day) => part(day, p.id));
      return {
        id: p.id,
        name: p.name,
        color: p.color,
        values,
        /** null when no day of the range has a figure for it (shown —, never $0.00). */
        sum: values.every((v) => v === null) ? null : values.reduce<number>((a, b) => a + (b ?? 0), 0),
      };
    }),
  };
}

/** The markers for the real price changes the server reports, by the bucket of their day; none when there are none. */
export function priceMarkers(view: SpendView, buckets: readonly string[]): XyMarker[] {
  const byIndex = new Map<number, string[]>();
  for (const change of view.priceChanges) {
    const index = buckets.indexOf(change.day);
    if (index < 0) continue;
    byIndex.set(index, [...(byIndex.get(index) ?? []), change.model]);
  }
  return [...byIndex].map(([index, models]) => ({ index, label: `${[...new Set(models)].join('、')} 调价` }));
}

/** The money text of a dollars figure on the chart hover: cents. */
const cents = (value: number) => `$${value.toFixed(2)}`;

export type CostsDeps = {
  load: (range: StatsRange) => Promise<CostsView>;
  /** 22d spend by user type with the alert line and the price changes. Absent = no chart. */
  spend?: ((range: StatsRange) => Promise<SpendView>) | undefined;
  /** The 1 / 12 / 24 / 48 hours. Absent = those ranges are not offered. */
  spendRecent?: ((range: SpendRecentRange) => Promise<SpendRecentView>) | undefined;
  /** The page's 导出 button (without it there is none). */
  makeExport?: MakeExport | undefined;
  run: (work: () => Promise<void>) => Promise<void>;
  disposed: () => boolean;
};

/** 13,812,440 → 13.8M; 88,000 → 88K. The exact figure is the hover. */
const compact = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2).replace(/\.?0+$/, '')}M`
    : n >= 1000
      ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`
      : String(n);
const dash = (n: number, show: boolean) => (show ? compact(n) : '—');
const micros = (dollarsValue: number) => Math.round(dollarsValue * 1_000_000);

/**
 * 消耗表 (Usage3). Four tiles (this UTC month in dollars, the ¥ figure and the rate on hover), the spend per day as stacked bars or
 * lines (hover = the day's breakdown at full precision) with chips that switch groups on and off, 按模型 (the range added up per
 * provider / model / phase) and 按天明细, whose rows open BELOW with that day's calls. 导出表格 in the title row. The alert line
 * is drawn only when it lies inside the scale; a price marker only where a real price record changed. Counts and money only.
 */
export function costsView(root: HTMLElement, deps: CostsDeps) {
  let range: CostRange = 30,
    split: SpendSplit = 'user',
    mode: 'bar' | 'line' = 'bar',
    spend: SpendView | SpendRecentView | null = null,
    costs: CostsView | null = null;
  const off = new Set<string>();

  const tiles = h('section', { class: 'ov-tiles cs-tiles', attrs: { 'aria-label': '本月' } });
  const tile = (label: string, value: string, sub: string, tip: string) =>
    h(
      'div',
      { class: 'ov-tile' },
      h('span', { class: 'ov-tile-label', text: label }),
      hoverValue(h('span', { class: 'ov-big', text: value }), tip),
      h('span', { class: 'ov-tile-sub', text: sub }),
    );

  // ---- 按模型 ----
  type Total = Omit<CostRow, 'day'> & { key: string };
  const modelColumns: OpenColumn<Total>[] = [
    {
      key: 'who',
      label: '供应商 / 模型 / 阶段',
      width: 'minmax(300px, 2.4fr)',
      mono: true,
      cell: (r) => modelPhase(r.provider, r.model, r.phase),
    },
    {
      key: 'calls',
      label: '调用次数',
      align: 'end',
      mono: true,
      cell: (r) => exactCount(r.calls),
      tip: (r) => `${exactCount(r.calls)} 次 · 回复 ${exactCount(r.replies)}`,
    },
    {
      key: 'in',
      label: '输入令牌',
      align: 'end',
      mono: true,
      cell: (r) => dash(r.inputTokens, r.phase !== 'speech'),
      tip: (r) => (r.phase === 'speech' ? null : `${exactCount(r.inputTokens)} 令牌`),
    },
    {
      key: 'out',
      label: '输出令牌',
      align: 'end',
      mono: true,
      cell: (r) => dash(r.outputTokens, r.phase !== 'speech'),
      tip: (r) => (r.phase === 'speech' ? null : `${exactCount(r.outputTokens)} 令牌`),
    },
    {
      key: 'cache',
      label: '缓存命中',
      align: 'end',
      mono: true,
      cell: (r) =>
        r.phase === 'speech' || r.inputTokens === 0
          ? '—'
          : `${Math.round((r.cachedInputTokens / r.inputTokens) * 100)}%`,
      tip: (r) => (r.phase === 'speech' ? null : `${exactCount(r.cachedInputTokens)} 令牌命中缓存`),
    },
    {
      key: 'bytes',
      label: '语音字节',
      align: 'end',
      mono: true,
      cell: (r) => dash(r.bytes, r.phase === 'speech'),
      tip: (r) => (r.phase === 'speech' ? `${exactCount(r.bytes)} 字节` : null),
    },
    {
      key: 'cost',
      label: '列表价合计',
      align: 'end',
      mono: true,
      cell: (r) => dollars(r.listCostMicros),
      tip: (r) =>
        `${exactMoney(r.listCostMicros)}${r.ledgerChargedMicros === null ? '' : ` · 实际扣费 ${exactMoney(r.ledgerChargedMicros)}`}`,
    },
  ];
  const totals = openTable<Total>({
    label: '消耗表（按模型合计）',
    className: 'cs-table',
    rowKey: (r) => r.key,
    columns: modelColumns,
    emptyText: '这段时间还没有供应商调用记录。',
  });

  // The short ranges' 按模型: the settled calls of the window and what they were charged (no list price, no tokens there).
  type RecentRow = SpendRecentModel & { key: string };
  // A reply on a player's own key is in the ledger under the provider `byok`, always charged 0: its cost is the player's, so no
  // figure applies (0 would read as a free call).
  const onPlayerKey = (r: RecentRow) => r.provider === 'byok';
  const recentTotals = openTable<RecentRow>({
    label: '消耗表（按模型合计，最近几小时）',
    className: 'cs-table',
    rowKey: (r) => r.key,
    columns: [
      modelColumns[0] as unknown as OpenColumn<RecentRow>,
      {
        key: 'calls',
        label: '调用次数',
        align: 'end',
        mono: true,
        cell: (r) => exactCount(r.calls),
        tip: (r) => `${exactCount(r.calls)} 次`,
      },
      {
        key: 'charged',
        label: '实际扣费',
        align: 'end',
        mono: true,
        cell: (r) => (onPlayerKey(r) ? '不适用' : dollars(r.chargedMicros)),
        tip: (r) => (onPlayerKey(r) ? '用玩家自己的 Key 调用，不从站点扣费' : exactMoney(r.chargedMicros)),
      },
    ],
    emptyText: '这段时间还没有供应商调用记录。',
  });
  recentTotals.root.hidden = true;

  // ---- 按天明细: a day opens its calls below ----
  type DayRow = CostDay & { ledger: number | null; calls: CostRow[] };
  const dayColumns: OpenColumn<DayRow>[] = [
    { key: 'day', label: '日期 UTC', width: '140px', mono: true, cell: (r) => r.day, tip: (r) => `${r.day} UTC` },
    {
      key: 'ok',
      label: '成功回复',
      align: 'end',
      mono: true,
      cell: (r) => exactCount(r.publishedReplies),
      tip: (r) => `${exactCount(r.publishedReplies)} 条`,
    },
    {
      key: 'list',
      label: '列表价',
      align: 'end',
      mono: true,
      cell: (r) => dollars(r.listCostMicros),
      tip: (r) => exactMoney(r.listCostMicros),
    },
    {
      key: 'ledger',
      label: '实际扣费',
      align: 'end',
      mono: true,
      cell: (r) => (r.ledger === null ? '—' : dollars(r.ledger)),
      tip: (r) => (r.ledger === null ? '这一天还没有账本记录' : exactMoney(r.ledger)),
    },
    {
      key: 'pts',
      label: '消耗积分',
      align: 'end',
      mono: true,
      cell: (r) => exactCount(r.pointsSpent),
      tip: (r) => `${exactCount(r.pointsSpent)} 点`,
    },
    {
      key: 'per',
      label: '每条成功回复成本',
      align: 'end',
      mono: true,
      headTip: '列表价 ÷ 成功回复',
      cell: (r) => usd(r.costPerReplyMicros),
      tip: (r) => (r.costPerReplyMicros === null ? null : exactMoney(r.costPerReplyMicros)),
    },
  ];
  const callsOf = (row: DayRow): HTMLElement => {
    const grid = 'minmax(300px, 2.6fr) repeat(5, minmax(0, 1fr))';
    const line = (cells: Array<string | HTMLElement>, headRow = false) => {
      const node = h('div', { class: `cs-call${headRow ? ' is-head' : ''}` });
      node.style?.setProperty('--grid', grid);
      // The first column is "provider / model / phase": it may wrap, but only after a slash (never in the middle of a word).
      const named = (text: string) => {
        const span = h('span', { class: 'is-name' });
        text.split(' / ').forEach((part, k) => {
          if (k > 0) span.append(' / ', document.createElement('wbr'));
          span.append(part);
        });
        return span;
      };
      cells.forEach((c, i) => node.append(typeof c === 'string' ? (i === 0 ? named(c) : h('span', { text: c })) : c));
      return node;
    };
    const money = (m: number) => hoverValue(h('span', { text: dollars(m) }), exactMoney(m));
    return h(
      'div',
      { class: 'ot-detail cs-calls' },
      line(['供应商 / 模型 / 阶段', '调用', '输入', '输出', '语音字节', '列表价（Fish 按字节上限估算）'], true),
      ...(row.calls.length
        ? row.calls.map((c) =>
            line([
              modelPhase(c.provider, c.model, c.phase),
              exactCount(c.calls),
              dash(c.inputTokens, c.phase !== 'speech'),
              dash(c.outputTokens, c.phase !== 'speech'),
              dash(c.bytes, c.phase === 'speech'),
              money(c.listCostMicros),
            ]),
          )
        : [h('p', { class: 'ot-empty', text: '这一天没有供应商调用记录。' })]),
    );
  };
  const daily = openTable<DayRow>({
    label: '消耗表（按天明细）',
    className: 'cs-table',
    rowKey: (r) => r.day,
    columns: dayColumns,
    detail: (row) => callsOf(row),
    emptyText: '这段时间还没有消耗记录。',
  });

  // ---- controls ---------------------------------------------------------------------------------------------------------
  const rangeSwitch = segmented(
    '时间范围',
    COST_RANGES.filter((r) => !isRecent(r.id) || deps.spendRecent).map((r) => ({ id: String(r.id), label: r.label })),
    String(range),
    (id) => {
      range = /h$/.test(id) ? (id as SpendRecentRange) : (Number(id) as StatsRange);
      void deps.run(() => load());
    },
    'm',
  );
  const exportButton = deps.makeExport?.(() => [
    {
      id: 'stats',
      label: '消耗',
      kind: 'stats',
      range: 'days',
      sheets: STATS_SHEETS,
      sheet: 5,
      tip: '每天的消耗、按模型的明细和按玩家类型的拆分',
    },
  ]);
  const splitSwitch = segmented(
    '拆分方式',
    [
      { id: 'user' as SpendSplit, label: '按玩家类型' },
      { id: 'kind' as SpendSplit, label: '文字 / 语音' },
    ],
    split,
    (id) => {
      split = id;
      off.clear();
      paintChart(true);
    },
  );
  const modeSwitch = segmented(
    '图表类型',
    [
      { id: 'bar' as const, label: '柱状' },
      { id: 'line' as const, label: '折线' },
    ],
    mode,
    (id) => {
      mode = id;
      paintChart(true);
    },
  );
  const chips = h('div', { class: 'cost-chips', attrs: { role: 'group', 'aria-label': '显示哪些' } });
  const alertKey = h('span', { class: 'cost-alert-key', hidden: true }, h('i'), h('span'));
  const chart = xyChart();
  const empty = h('p', { class: 'ovx-empty', text: '还没有按玩家类型的花费记录。', hidden: true });
  const chartTitle = h('h3', { text: '每天花费' });
  const chartCard = h(
    'section',
    { class: 'ov-card cost-chart', attrs: { 'aria-label': '花费' }, hidden: true },
    h('div', { class: 'ovx-bar' }, chartTitle, h('div', { class: 'ovx-tools' }, splitSwitch.root, modeSwitch.root)),
    h('div', { class: 'cost-chips-row' }, chips, alertKey),
    chart.root,
    empty,
  );
  const since = statusLine('UTC');
  // A failed read says so with 重试, never 「还没有…记录」; numbers already shown stay, greyed (ui/list-state.ts).
  const state = listState({ retry: () => void deps.run(() => load()), rows: 4 });
  const content = h('div', { class: 'ad-list-content', hidden: true });
  root.replaceChildren(pageHead('消耗表', since, rangeSwitch.root, exportButton), state.node, content);
  const dailyCard = h(
    'section',
    { class: 'ov-card ad-tip-bounds', attrs: { 'aria-label': '按天明细' } },
    h('h3', { text: '按天明细' }),
    daily.root,
  );
  content.replaceChildren(
    tiles,
    chartCard,
    h(
      'section',
      { class: 'ov-card ad-tip-bounds', attrs: { 'aria-label': '按模型' } },
      h('h3', { text: '按模型' }),
      totals.root,
      recentTotals.root,
    ),
    dailyCard,
  );

  // ---- the chart --------------------------------------------------------------------------------------------------------
  function paintChart(replay = false) {
    if (!spend) {
      chartCard.hidden = true;
      return;
    }
    chartCard.hidden = false;
    const recentView = 'bucket' in spend ? spend : null,
      dayView = 'bucket' in spend ? null : spend,
      recent = recentView !== null;
    const unit = !recentView ? '这一天' : recentView.bucket === 'minutes' ? '这 5 分钟' : '这一小时';
    chartTitle.textContent = !recentView
      ? '每天花费'
      : recentView.bucket === 'minutes'
        ? '每 5 分钟花费'
        : '每小时花费';
    // 未归类 days: a day before the per-type counters ran is drawn from what the ledger charged that day (all of it 未归类); a day
    // before the ledger was recorded at all, from its list price (the hover says so).
    const ledgerByDay = new Map<string, number>();
    for (const row of recent ? [] : (costs?.rows ?? []))
      if (row.ledgerChargedMicros !== null)
        ledgerByDay.set(row.day, (ledgerByDay.get(row.day) ?? 0) + row.ledgerChargedMicros);
    const listDays = new Set<string>();
    const fallback = (day: string) => {
      const ledger = ledgerByDay.get(day);
      if (ledger !== undefined) return ledger;
      const list = recent ? undefined : costs?.daily.find((d) => d.day === day)?.listCostMicros;
      if (list === undefined || list === 0) return null;
      listDays.add(day);
      return list;
    };
    const built = spendSeries(spend, split, fallback);
    const known = built.series.some((s) => s.values.some((v) => v !== null));
    empty.hidden = known;
    chart.root.hidden = !known;
    const series: XySeries[] = built.series.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      values: s.values,
      on: !off.has(s.id),
    }));
    const step = Math.max(1, Math.ceil(built.buckets.length / 7));
    const scale = chart.update(
      {
        mode,
        series,
        buckets: built.buckets,
        ticks: built.buckets
          .map((bucket, index) => ({ index, label: bucketTick(bucket) }))
          .filter((tick) => tick.index % step === 0 || tick.index === built.buckets.length - 1),
        axisLabel: dollarLabel,
        valueLabel: cents,
        // The alert is a daily amount and the price changes are days: neither is drawn on the hours.
        alert: dayView?.alertMicros == null ? null : toUsd(dayView.alertMicros),
        markers: dayView ? priceMarkers(dayView, built.buckets) : [],
        ariaLabel: chartTitle.textContent,
        // The hover is the day's breakdown at full precision: $0.071 204.
        tipLines: (i) => {
          const visible = series.filter((s) => s.on);
          const total = visible.reduce((a, s) => a + (s.values[i] ?? 0), 0);
          const known = visible.some((s) => s.values[i] != null);
          return [
            `${bucketText(built.buckets[i]!)}${known ? ` · 合计 ${exactMoney(micros(total))}` : ''}${listDays.has(built.buckets[i]!) ? '（这天没有扣费记录，按列表价）' : ''}`,
            ...(known
              ? series.map(
                  (s) =>
                    `${s.name}  ${s.values[i] == null ? '—' : exactMoney(micros(s.values[i]!))}${s.on ? '' : '（已隐藏）'}`,
                )
              : [`${unit}没有按玩家类型的记录`]),
          ];
        },
      },
      replay,
    );
    alertKey.hidden = !scale.alertShown;
    if (scale.alertShown && dayView)
      (alertKey.querySelector('span') as HTMLElement).textContent = dollarLabel(toUsd(dayView.alertMicros!));
    chips.replaceChildren(
      ...built.series.map((s) => {
        const on = !off.has(s.id);
        const chip = h(
          'button',
          { class: 'cost-chip', attrs: { type: 'button', 'aria-pressed': String(on), 'data-chip': s.id } },
          h('span', { class: 'cost-chip-dot' }),
          s.name,
          ' ',
          h('b', { text: s.sum === null ? '—' : cents(s.sum) }),
        );
        chip.style.setProperty('--c', s.color);
        hoverValue(chip, s.sum === null ? '这段时间没有按玩家类型的记录' : exactMoney(micros(s.sum)));
        chip.addEventListener('click', () => {
          if (off.has(s.id)) off.delete(s.id);
          else off.add(s.id);
          paintChart();
        });
        return chip;
      }),
    );
  }

  // ---- loading ----------------------------------------------------------------------------------------------------------
  function aggregate(rows: readonly CostRow[]): Total[] {
    const map = new Map<string, Total>();
    for (const { day: _day, ...row } of rows) {
      const key = `${row.provider}|${row.model}|${row.phase}`;
      const held = map.get(key);
      if (!held) map.set(key, { ...row, key });
      else {
        held.calls += row.calls;
        held.inputTokens += row.inputTokens;
        held.cachedInputTokens += row.cachedInputTokens;
        held.outputTokens += row.outputTokens;
        held.bytes += row.bytes;
        held.listCostMicros += row.listCostMicros;
        held.replies += row.replies;
        if (row.ledgerChargedMicros !== null)
          held.ledgerChargedMicros = (held.ledgerChargedMicros ?? 0) + row.ledgerChargedMicros;
      }
    }
    return [...map.values()].sort((a, b) => b.listCostMicros - a.listCostMicros);
  }
  async function load() {
    state.loading();
    content.dataset.stale = 'true';
    content.hidden = costs === null;
    let view: CostsView;
    let spent: SpendView | SpendRecentView | null;
    const shown = range;
    try {
      // The short ranges: the month tiles still come from the counters (read for 7 days); the chart and 按模型 from the calls.
      [view, spent] = await Promise.all([
        deps.load(isRecent(shown) ? 7 : shown),
        isRecent(shown)
          ? deps.spendRecent!(shown)
          : deps.spend
            ? deps.spend(shown).catch(() => null)
            : Promise.resolve(null),
      ]);
    } catch (caught) {
      if (deps.disposed()) return;
      state.failed(caught, '没读到消耗数据。');
      return;
    }
    if (deps.disposed()) return;
    state.done(1, '');
    content.hidden = false;
    delete content.dataset.stale;
    costs = view;
    const m = view.month;
    fillStatus(since, h('span', { class: 'is-mono', text: `UTC ${m.month}` }));
    tiles.replaceChildren(
      tile(
        '本月花费',
        dollars(m.listCostMicros),
        `≈ ${rmb(m.listCostRmbFen)}`,
        `列表价 ${exactMoney(m.listCostMicros)} · 汇率 ${view.usdCny}`,
      ),
      tile(
        '每条成功回复',
        usd(m.costPerReplyMicros),
        `${exactCount(m.publishedReplies)} 条`,
        m.costPerReplyMicros === null
          ? '还没有成功回复'
          : `${exactMoney(m.costPerReplyMicros)} · ${exactCount(m.publishedReplies)} 条`,
      ),
      tile(
        '实际扣费',
        m.ledgerChargedMicros === null ? '—' : dollars(m.ledgerChargedMicros),
        '',
        m.ledgerChargedMicros === null ? '这个月还没有账本记录' : exactMoney(m.ledgerChargedMicros),
      ),
      tile('用掉的点数', exactCount(m.pointsSpent), '', `${exactCount(m.pointsSpent)} 点`),
    );
    const byDay = new Map<string, CostRow[]>();
    for (const row of view.rows) byDay.set(row.day, [...(byDay.get(row.day) ?? []), row]);
    daily.setRows(
      view.daily.map((d) => {
        const rows = byDay.get(d.day) ?? [];
        const known = rows.filter((r) => r.ledgerChargedMicros !== null);
        return {
          ...d,
          ledger: known.length ? known.reduce((a, r) => a + (r.ledgerChargedMicros ?? 0), 0) : null,
          calls: rows,
        };
      }),
    );
    totals.setRows(aggregate(view.rows));
    const recent = isRecent(shown);
    totals.root.hidden = recent;
    recentTotals.root.hidden = !recent;
    dailyCard.hidden = recent;
    recentTotals.setRows(
      recent && spent && 'models' in spent
        ? spent.models.map((m) => ({ ...m, key: `${m.provider}|${m.model}|${m.phase}` }))
        : [],
    );
    spend = spent;
    paintChart(true);
  }
  return {
    /** The page opens: the skeleton stands before the first read starts, and no table says it is empty. */
    opening() {
      if (costs === null) state.loading();
    },
    load,
    /** The chart's current choices, for tests. */
    get chartState() {
      return { split, mode, off: new Set(off), range, costs };
    },
    clear() {
      tiles.replaceChildren();
      daily.setRows([]);
      totals.setRows([]);
      recentTotals.setRows([]);
      spend = null;
      costs = null;
      content.hidden = true;
      state.done(1, '');
      chartCard.hidden = true;
      chips.replaceChildren();
    },
  };
}

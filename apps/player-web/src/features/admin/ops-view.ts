import { exactCount } from './ui/hover-value.ts';
import type { StageLatencyDay } from '../../services/account-admin-api.ts';
import { h } from '../cocreation/h.ts';
import { listRead } from './ui/list-read.ts';
import { openTable, type OpenColumn } from './ui/open-table.ts';
import { segmented } from './ui/segmented.ts';

// Durations in seconds with one decimal (3.1/12.8), short enough to sit in their column without running into the next
const tenths = (value: number | null) => (value === null ? '—' : (value / 1000).toFixed(1));
const ms = (p: { samples: number; p50Ms: number | null; p95Ms: number | null }) =>
  p.samples === 0 ? '—' : `${tenths(p.p50Ms)}/${tenths(p.p95Ms)}`;
const seconds = (value: number | null) => (value === null ? '—' : `${(value / 1000).toFixed(1)} s`);
const percent = (value: number | null) => (value === null ? '—' : `${Math.round(value * 100)}%`);

/**
 * The stage-latency, review-rewrite, cache and embedding counters the server reports per UTC day. Shown in the
 * 技术指标 section of 系统状态; `title` names it there. The table stays hidden until it was read, so it never says
 * there is no data before the server has answered.
 */
export function opsView(
  root: HTMLElement,
  deps: {
    load: (days: number) => Promise<StageLatencyDay[]>;
    title?: string;
    run: (work: () => Promise<void>) => Promise<void>;
    disposed: () => boolean;
  },
) {
  let days = 14;
  const stage = (
    label: string,
    pick: (d: StageLatencyDay) => { samples: number; p50Ms: number | null; p95Ms: number | null },
  ): OpenColumn<StageLatencyDay> => ({
    key: label,
    label,
    width: 'minmax(64px, 1fr)',
    align: 'end',
    mono: true,
    cell: (d) => ms(pick(d)),
    tip: (d) => {
      const p = pick(d);
      return p.samples === 0
        ? '这一天没有样本'
        : `中位 ${seconds(p.p50Ms)} · 最慢 ${seconds(p.p95Ms)} · ${p.samples} 个样本`;
    },
  });
  const table = openTable<StageLatencyDay>({
    label: '运营数据',
    className: 'cs-table ops-grid',
    rowKey: (d) => d.day,
    emptyText: '还没有运营数据。玩家产生回复后，每日统计会显示在这里。',
    columns: [
      { key: 'day', label: '日期（UTC）', width: 'minmax(88px, 1.1fr)', mono: true, cell: (d) => d.day },
      {
        key: 'operations',
        label: '回复数',
        width: 'minmax(48px, 0.8fr)',
        align: 'end',
        mono: true,
        cell: (d) => exactCount(d.operations),
        tip: (d) => `${d.operations.toLocaleString('en-US')} 条`,
      },
      stage('文字排队', (d) => d.textQueueWait),
      stage('文字阶段', (d) => d.textStage),
      stage('语音排队', (d) => d.audioQueueWait),
      stage('语音阶段', (d) => d.audioStage),
      {
        key: 'review',
        label: '审核改写率',
        width: 'minmax(72px, 1fr)',
        align: 'end',
        mono: true,
        cell: (d) => (d.review.samples ? percent(d.review.rate) : '—'),
        tip: (d) => (d.review.samples ? `${d.review.changed} 条被改写，共 ${d.review.samples} 条审核` : null),
      },
      {
        key: 'memoryDropped',
        label: '话题/事实丢弃',
        width: 'minmax(88px, 1fr)',
        align: 'end',
        mono: true,
        cell: (d) => `${d.memoryDropped?.topics ?? 0}/${d.memoryDropped?.facts ?? 0}`,
        tip: (d) => `话题 ${d.memoryDropped?.topics ?? 0} · 事实 ${d.memoryDropped?.facts ?? 0}`,
      },
      {
        key: 'rateLimitRetries',
        label: '限流重试',
        width: 'minmax(60px, 0.8fr)',
        align: 'end',
        mono: true,
        cell: (d) => String(d.rateLimitRetries),
      },
      {
        key: 'fallbacks',
        label: '回退',
        width: 'minmax(32px, 0.5fr)',
        align: 'end',
        mono: true,
        cell: (d) => String(d.fallbacks),
      },
      {
        key: 'cache',
        label: '缓存命中',
        width: 'minmax(76px, 1fr)',
        align: 'end',
        mono: true,
        cell: (d) => `${percent(d.cache.draft.hitRatio)}/${percent(d.cache.review.hitRatio)}`,
        tip: (d) =>
          `草稿命中 ${d.cache.draft.hitTokens.toLocaleString('en-US')} 令牌 · 审核命中 ${d.cache.review.hitTokens.toLocaleString('en-US')} 令牌`,
      },
      {
        key: 'embedding',
        label: '向量化',
        width: 'minmax(60px, 0.9fr)',
        align: 'end',
        mono: true,
        cell: (d) => `${d.embedding.calls}/${d.embedding.failures}/${d.embedding.unknowns}`,
        tip: (d) => `调用 ${d.embedding.calls} · 失败 ${d.embedding.failures} · 未知 ${d.embedding.unknowns}`,
      },
    ],
  });
  const list = listRead({
    content: [table.root],
    retry: () => void load().catch(() => {}),
    disposed: deps.disposed,
  });
  // The range is three buttons; picking one asks again.
  const range = segmented(
    '范围',
    [
      { id: '7', label: '7天' },
      { id: '14', label: '14天' },
      { id: '31', label: '31天' },
    ],
    String(days),
    (id) => {
      days = Number(id) || 14;
      void deps.run(async () => void (await load()));
    },
  );
  // The column names are short so no header breaks mid-word; each cell's hover tip says what its paired numbers are.
  root.replaceChildren(h('div', { class: 'ops-bar' }, range.root), list.node, table.root);
  /** Resolves to false when nothing was read. (An answer for a range that is no longer the chosen one is dropped.) */
  function load(): Promise<boolean> {
    return list.read(
      () => deps.load(days),
      // The table says itself, under its column names, that there is nothing yet.
      (rows) => table.setRows(rows),
    );
  }
  return {
    load,
    clear() {
      list.clear();
      table.setRows([]);
    },
  };
}

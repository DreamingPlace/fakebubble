import assert from 'node:assert/strict';
import test from 'node:test';
import { overviewView } from '../../../src/features/admin/overview-view.ts';
import { costsView, spendSeries } from '../../../src/features/admin/costs-view.ts';
import type {
  ChartMetric,
  ChartRange,
  ChartView,
  CostsView,
  PlayerStatsView,
  SpendRecentRange,
  SpendRecentView,
  StatsCounts,
  StatsRange,
} from '../../../../../packages/contracts/web-stats.ts';
import { flush, installFakeDom, type FakeElement } from '../fake-dom.ts';

// 总览 and 消耗表 offer 1小时 · 12小时 · 24小时 · 48小时 · 7天 · 30天 · 90天; there is no 饼图; failures
// are a rate; 「其他」 starts hidden; $ is the headline with ¥ under it; days before the per-type counters are drawn as 未归类.

const text = (el: unknown) => (el as FakeElement).textContent;
const all = (root: unknown, selector: string) => (root as FakeElement).querySelectorAll(selector);
const one = (root: unknown, selector: string) => (root as FakeElement).querySelector(selector) as FakeElement;
const press = (root: unknown, group: string, label: string) =>
  all(root, `[aria-label="${group}"] button`)
    .find((b) => b.textContent === label)!
    .click();

const counts = (over: Partial<StatsCounts> = {}): StatsCounts => ({
  signups: 4,
  newGuests: 12,
  activeRegistered: 20,
  activeGuests: 30,
  chatRegistered: 10,
  chatGuests: 8,
  repliesPublished: 100,
  repliesFailed: 3,
  repliesUnknown: 1,
  voiceReplies: 90,
  deletedAccounts: 1,
  inactivePurged: 2,
  expiredPurged: 5,
  ...over,
});
const players = (range: StatsRange): PlayerStatsView => ({
  since: '2026-11-03',
  range,
  days: ['2026-11-20', '2026-11-19', '2026-11-18'].map((day) => ({ day, ...counts(), d1: null, d7: null })),
  totals: { ...counts(), d1: null, d7: null },
  byCharacter: [],
  byModel: [],
});
const chart = (metric: ChartMetric, range: ChartRange): ChartView => {
  const n = range === '1h' ? 12 : Number(range.slice(0, -1));
  const buckets =
    range === '1h'
      ? Array.from({ length: 12 }, (_, i) => `2026-11-20T10:${String(i * 5).padStart(2, '0')}`)
      : Array.from({ length: n }, (_, i) => `2026-11-20T${String(i % 24).padStart(2, '0')}`);
  return {
    metric,
    range,
    bucket: range === '1h' ? 'minutes' : 'hour',
    since: '2026-11-03',
    buckets,
    total: buckets.map((_, i) => i),
    characters: [{ name: '瓜瓜', values: buckets.map((_, i) => i) }],
  };
};

function mountOverview(t: test.TestContext) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const charts: [ChartMetric, ChartRange][] = [];
  const api = overviewView(root, {
    load: async () => ({
      day: '2026-11-20',
      today: { replies: 12, voiceReplies: 9, failedReplies: 1, spendMicros: 2_500_000 },
      warnings: { priceExpiring: 0, retentionFailing: 0, unknownNew: 0 },
      stats: {
        yesterday: { day: '2026-11-19', signups: 3, active: 50, replies: 10 },
        monthListCostRmbFen: 1340,
        monthListCostMicros: 2_000_000,
      },
    }),
    run: async (work) => {
      await work();
    },
    disposed: () => false,
    stats: { load: async (range: StatsRange) => players(range) },
    chart: {
      load: async (metric: ChartMetric, range: ChartRange) => {
        charts.push([metric, range]);
        return chart(metric, range);
      },
    },
  });
  return { root, api, charts };
}

test('总览: seven ranges, no 饼图, $ headline with ¥ under it', async (t) => {
  const f = mountOverview(t);
  await f.api.load();
  assert.deepEqual(
    all(f.root, '[aria-label="时间范围"] button').map((b) => b.textContent),
    ['1小时', '12小时', '24小时', '48小时', '7天', '30天', '90天'],
  );
  assert.deepEqual(
    all(f.root, '[aria-label="图表类型"] button').map((b) => b.textContent),
    ['折线', '柱状'],
  );
  const month = all(f.root, '.ov-tile').find((tile) => text(tile).startsWith('本月花费'))!;
  assert.ok(text(one(month, '.ov-big')).startsWith('$2.00'), '(the exact value is its hover tip)');
  assert.equal(text(one(month, '.ov-tile-sub')), '≈ ¥13.40');
});

test('总览: 回复 × 全部 draws 成功 only; 失败 is a rate in the legend and on the hover', async (t) => {
  const f = mountOverview(t);
  await f.api.load();
  const chips = all(f.root, '.ovx-legend .ovx-chip').map((c) => text(c));
  assert.equal(chips.length, 2, chips.join(' | '));
  assert.match(chips[0]!, /^成功 /);
  // 3 failed of 103 a day, three days: 9 / 309
  assert.ok(chips[1]!.startsWith('失败率 2.9%'), chips[1]);
  assert.ok(chips[1]!.includes('失败 9 条'), 'the count is its hover tip');
  assert.equal(all(f.root, '.ovx-legend .ovx-chip').filter((c) => /^失败 /.test(text(c))).length, 0, 'no 失败 series');
});

test('总览: 1小时 reads twelve 5-minute buckets, 48小时 its own hours; 活跃 and 按模型 are off on the hours', async (t) => {
  const f = mountOverview(t);
  await f.api.load();
  press(f.root, '时间范围', '1小时');
  await flush();
  assert.ok(f.charts.some(([m, r]) => m === 'replies' && r === '1h'));
  assert.ok(f.charts.some(([m, r]) => m === 'chat_users' && r === '1h'));
  assert.equal(all(f.root, '.ovx-line .xy-hit').length, 12, 'one hover target per 5 minutes');
  const metric = all(f.root, '[aria-label="指标"] button').find((b) => b.textContent === '活跃')!;
  assert.equal(metric.disabled, true);
  const model = all(f.root, '[aria-label="分组"] button').find((b) => b.textContent === '按模型')!;
  assert.equal(model.disabled, true);
  press(f.root, '时间范围', '48小时');
  await flush();
  assert.ok(f.charts.some(([m, r]) => m === 'replies' && r === '48h'));
  assert.equal(all(f.root, '.ovx-line .xy-hit').length, 48);
  assert.equal(all(f.root, '.ov-days .ot-row').length, 3, '48 hours list today and the two days before');
});

// ---- 消耗表 -------------------------------------------------------------------------------------------------------------------

const costs = (): CostsView => ({
  since: '2026-11-03',
  range: 7,
  usdCny: 6.7,
  rows: [
    {
      day: '2026-11-01',
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      phase: 'draft',
      calls: 2,
      inputTokens: 1000,
      cachedInputTokens: 100,
      outputTokens: 200,
      bytes: 0,
      listCostMicros: 1234,
      ledgerChargedMicros: 40_000,
      replies: 1,
    },
  ],
  daily: [
    {
      day: '2026-11-01',
      publishedReplies: 1,
      listCostMicros: 1234,
      pointsSpent: 3,
      costPerReplyMicros: 1234,
    },
  ],
  month: {
    month: '2026-11',
    listCostMicros: 2_000_000,
    listCostRmbFen: 1340,
    ledgerChargedMicros: 3_600_000,
    pointsSpent: 120,
    publishedReplies: 10,
    costPerReplyMicros: 200_000,
    spansDramaPriceChange: false,
  },
});
const recent = (range: SpendRecentRange): SpendRecentView => {
  const n = range === '1h' ? 12 : Number(range.slice(0, -1));
  return {
    range,
    bucket: range === '1h' ? 'minutes' : 'hour',
    usdCny: 6.7,
    days: Array.from({ length: n }, (_, i) => ({
      day: `2026-11-20T${String(23 - (i % 24)).padStart(2, '0')}`,
      types: [{ userType: 'registered' as const, textMicros: 10_000, voiceMicros: 0 }],
      unclassifiedMicros: 0,
      totalMicros: 10_000,
    })),
    models: [{ provider: 'deepseek', model: 'deepseek-v4-flash', phase: 'draft', calls: 4, chargedMicros: 12_340 }],
  };
};

test('消耗表: the hours read the settled calls; the chart is per hour, 按模型 shows 实际扣费, 按天明细 steps aside', async (t) => {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const asked: SpendRecentRange[] = [];
  const api = costsView(root, {
    load: async () => costs(),
    spend: async () => {
      throw new Error('not used');
    },
    spendRecent: async (range) => {
      asked.push(range);
      return recent(range);
    },
    run: async (work) => {
      await work();
    },
    disposed: () => false,
  });
  await api.load();
  assert.deepEqual(
    all(root, '[aria-label="时间范围"] button').map((b) => b.textContent),
    ['1小时', '12小时', '24小时', '48小时', '7天', '30天', '90天'],
  );
  assert.ok(text(root).includes('实际扣费'));
  assert.ok(!text(root).includes('账本扣'));
  press(root, '时间范围', '12小时');
  await flush();
  assert.deepEqual(asked, ['12h']);
  assert.equal(text(one(root, '.cost-chart h3')), '每小时花费');
  assert.equal(all(root, '.cost-chart .xy-hit').length, 12);
  const hours = all(root, '.cost-chart .xy-hit').map((hit) => hit.getAttribute('aria-label')!);
  assert.ok(
    hours.some((line) => line.startsWith('2026-11-20 15:00 · ')),
    `the hour 23:00 UTC reads as Los Angeles time (${hours.join('|')})`,
  );
  assert.ok(!hours.some((line) => line.includes('UTC')));
  const byModel = all(root, '.ot').find((o) => o.getAttribute('aria-label') === '消耗表（按模型合计，最近几小时）')!;
  assert.equal(byModel.hidden, false);
  const cells = all(byModel, '.ot-row')[0]!
    .querySelectorAll('.ot-cell')
    .map((c) => text(c));
  assert.ok(cells[0]!.startsWith('DeepSeek / deepseek-v4-flash / 草稿'), cells[0]);
  assert.ok(cells[1]!.startsWith('4'));
  assert.ok(cells[2]!.startsWith('$0.01'));
  const daily = all(root, 'section').find((s) => s.getAttribute('aria-label') === '按天明细')!;
  assert.equal(daily.hidden, true);
  // back to days: the daily card returns
  press(root, '时间范围', '7天');
  await flush();
  assert.equal(daily.hidden, false);
  assert.equal(byModel.hidden, true);
  assert.ok(text(daily).includes('日期 UTC'), 'a day is counted in UTC and says so');
});

test('消耗表: a day before the per-type counters is drawn as 未归类 from what the ledger charged; without a ledger amount it stays a gap', () => {
  const view = {
    days: [
      {
        day: '2026-11-02',
        types: [{ userType: 'registered' as const, textMicros: 1_000_000, voiceMicros: 0 }],
        unclassifiedMicros: 0,
        totalMicros: 1_000_000,
      },
      { day: '2026-11-01', types: null, unclassifiedMicros: null, totalMicros: null },
      { day: '2026-10-31', types: null, unclassifiedMicros: null, totalMicros: null },
    ],
  };
  const built = spendSeries(view, 'user', (day) => (day === '2026-11-01' ? 40_000 : null));
  const series = (id: string) => built.series.find((s) => s.id === id)!.values;
  assert.deepEqual(built.buckets, ['2026-10-31', '2026-11-01', '2026-11-02']);
  assert.deepEqual(series('unclassified'), [null, 0.04, 0]);
  assert.deepEqual(series('registered'), [null, null, 1]);
});

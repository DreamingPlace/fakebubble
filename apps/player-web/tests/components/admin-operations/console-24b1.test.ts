import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readMainCss } from '../../../../../scripts/player-css.ts';
import test from 'node:test';
import { costsView, priceMarkers, spendSeries } from '../../../src/features/admin/costs-view.ts';
import { inviteTiersView } from '../../../src/features/admin/invite-tiers-view.ts';
import { overviewView, seriesFigure } from '../../../src/features/admin/overview-view.ts';
import {
  canSeePage,
  firstAllowedPage,
  groupPages,
  NAV_TREE,
  navMarkup,
  visibleNav,
  type NavAccess,
} from '../../../src/features/admin/shell/admin-nav.ts';
import { LEGACY_ROUTES, formatRoute, parseRoute } from '../../../src/features/admin/shell/admin-router.ts';
import { systemView } from '../../../src/features/admin/system-view.ts';
import { axisTicks, dollarLabel, linePath, niceCeiling, peakOf } from '../../../src/features/admin/ui/chart-math.ts';
import type { InviteBatch, InviteBatchCode, SystemStatusView } from '../../../src/services/account-admin-api.ts';
import type {
  ChartMetric,
  ChartRange,
  ChartView,
  PlayerStatsView,
  SpendDay,
  SpendView,
  StatsRange,
} from '../../../../../packages/contracts/web-stats.ts';
import type { FakeElement } from '../fake-dom.ts';
import { flush, installFakeDom } from '../fake-dom.ts';

const text = (el: unknown) => (el as FakeElement).textContent;
const all = (root: unknown, selector: string) => (root as FakeElement).querySelectorAll(selector);
const one = (root: unknown, selector: string) => (root as FakeElement).querySelector(selector)!;
const btn = (root: unknown, label: string) => all(root, 'button').find((b) => b.textContent === label)!;

// ---- navigation ---------------------------------------------------------------------------------------------------------

const access = (permissions: string[], over: Partial<NavAccess> = {}): NavAccess => ({
  owner: false,
  permissions,
  inbox: true,
  system: true,
  models: true,
  conversations: true,
  ...over,
});
const labelsOf = (a: NavAccess) => visibleNav(a).flatMap((g) => groupPages(g).map((i) => i.label));

// 关系与故事 now exists after 角色工作台, and 预演测试 is no longer a page of its own (预演 lives
// inside 角色工作台; #/preview/<id> redirects there). The assertions about those two items are changed; nothing else here is.
test('24b-1 nav: the groups and pages are exactly the board (as amended by 24b-2: 关系与故事 added, 预演测试 folded into 角色工作台)', () => {
  assert.deepEqual(
    NAV_TREE.map((g) => [g.label, groupPages(g).map((i) => `${i.page}:${i.label}`)]),
    [
      ['', ['overview:总览']],
      ['角色', ['characters:角色工作台', 'cast:关系与故事', 'cocreation:共创收件箱']],
      ['玩家', ['invites:邀请与额度', 'points:积分发放']],
      // 玩家统计 left the nav (总览 carries its numbers); 运营 starts with 消耗表.
      ['运营', ['costs:消耗表']],
      ['系统', ['models:模型与价格', 'system:系统状态', 'members:管理员与权限']],
    ],
  );
  // 测试对话 joins 运营 behind its switch, after 消耗表.
  const everything = labelsOf(access([], { owner: true, cast: true }));
  // 玩家统计 is not in the nav; 消耗表 then 测试对话 are what remains of this check.
  assert.deepEqual(everything.slice(everything.indexOf('消耗表'), everything.indexOf('消耗表') + 2), [
    '消耗表',
    '测试对话',
  ]);
  assert.ok(everything.includes('关系与故事'));
  assert.ok(!everything.includes('预演测试'));
  assert.ok(!navMarkup().includes('data-page="preview"'));
  assert.match(navMarkup(), /data-page="cast"[^>]*>/);
});

test('24b-1 nav: every page keeps its own permission rule, whatever group it moved to', () => {
  const owner = access([], { owner: true });
  // the 玩家统计 page is gone (总览), so only 消耗表 and 测试对话 are asked here.
  assert.equal(canSeePage('costs', owner) && canSeePage('conversations', owner), true);
  // 消耗表: the owner or stats.read.
  for (const page of ['costs'] as const) {
    assert.equal(canSeePage(page, access(['stats.read'])), true);
    assert.equal(canSeePage(page, access(['invites.manage', 'points.grant', 'system.read'])), false, page);
  }
  // 测试对话: the switch AND conversations.read.
  assert.equal(canSeePage('conversations', access(['conversations.read'], { conversations: false })), false);
  assert.equal(canSeePage('conversations', access(['conversations.read'])), true);
  assert.equal(canSeePage('conversations', access(['stats.read'])), false);
  // 角色工作台 needs read; 共创收件箱 needs the inbox and cocreation.read.
  assert.equal(canSeePage('characters', access(['characters.read:*'])), true);
  assert.equal(canSeePage('cocreation', access(['cocreation.read'], { inbox: false })), false);
  // 邀请与额度, 积分发放, 系统状态, 管理员与权限.
  assert.equal(canSeePage('invites', access(['invites.read'])), true);
  assert.equal(canSeePage('points', access(['points.grant'])), true);
  assert.equal(canSeePage('points', access(['stats.read'])), false);
  assert.equal(canSeePage('system', access(['system.read'])), true);
  assert.equal(canSeePage('system', access(['stats.read'])), false);
  assert.equal(canSeePage('members', access(['system.read'])), false);
  assert.equal(canSeePage('members', owner), true);
  // 总览 is for everyone who can log in; 模型与价格 for anyone, when the page has its client.
  assert.equal(canSeePage('overview', access([])), true);
  assert.equal(canSeePage('models', access([], { models: false })), false);
  // A stats.read administrator sees exactly 总览 and 消耗表 (and nothing under 角色, 玩家 or 系统 but 模型与价格).
  // 玩家统计 is no longer a page of its own.
  assert.deepEqual(labelsOf(access(['stats.read'])), ['总览', '消耗表', '模型与价格']);
});

test('24b-1 nav: the first page an administrator may use follows the nav order', () => {
  assert.equal(firstAllowedPage(access([], { owner: true })), 'overview');
  assert.equal(firstAllowedPage(access([], { owner: true, system: false })), 'characters');
  assert.equal(firstAllowedPage(access(['stats.read'], { system: false, models: false })), 'account');
  assert.equal(firstAllowedPage(access(['cocreation.read', 'invites.read'], { system: false })), 'cocreation');
  assert.equal(firstAllowedPage(access(['invites.read'], { system: false, models: false })), 'invites');
  assert.equal(firstAllowedPage(access([], { system: false, models: false })), 'account');
});

test('24b-1 nav: old links still work and are followed to their place today', () => {
  // Every old name resolves to a page that exists, and the address is the new place.
  // #/preview/<id> (预演测试) follows into 角色工作台.
  assert.deepEqual(LEGACY_ROUTES, {
    grants: 'invites',
    ops: 'system',
    metrics: 'system',
    home: 'overview',
    preview: 'characters',
    // #/stats redirects to 总览 (the player statistics are part of it now).
    stats: 'overview',
  });
  assert.deepEqual(parseRoute('#/grants'), { page: 'invites', id: null });
  assert.deepEqual(parseRoute('#/ops'), { page: 'system', id: null });
  assert.deepEqual(parseRoute('#/metrics'), { page: 'system', id: null });
  assert.equal(formatRoute(parseRoute('#/grants')!), '#/invites');
  // The links of the pages that kept their names (and moved group) are untouched.
  assert.equal(formatRoute(parseRoute('#/stats')!), '#/overview');
  for (const hash of ['#/costs', '#/conversations', '#/characters/jojo', '#/overview', '#/system'])
    assert.equal(formatRoute(parseRoute(hash)!), hash);
  assert.equal(parseRoute('#/relations'), null, 'a page that does not exist yet is not a route');
});

// ---- chart arithmetic ---------------------------------------------------------------------------------------------------

test('24b-1 消耗表 axis: the ceiling is a rounded number above the tallest value, with headroom', () => {
  for (const [peak, top] of [
    [0, 1],
    [0.3, 0.5],
    [0.8, 1],
    [3.2, 5],
    [4.4, 5],
    [4.6, 10],
    [8.9, 10],
    [17.9, 25],
    [26, 50],
    [48, 100],
    [212, 250],
  ] as const)
    assert.equal(niceCeiling(peak), top, `peak ${peak}`);
  // The gridlines are round numbers: four spans, or five when the ceiling starts with 2.5 or 5.
  assert.deepEqual(axisTicks(10), [0, 2.5, 5, 7.5, 10]);
  assert.deepEqual(axisTicks(50), [0, 10, 20, 30, 40, 50]);
  assert.deepEqual(axisTicks(25), [0, 5, 10, 15, 20, 25]);
  assert.deepEqual(axisTicks(1), [0, 0.25, 0.5, 0.75, 1]);
  assert.deepEqual(
    axisTicks(0.5).map((t) => Number(t.toFixed(2))),
    [0, 0.1, 0.2, 0.3, 0.4, 0.5],
  );
  // Labels: whole dollars only when every gridline is whole; otherwise every label has cents.
  assert.deepEqual(
    axisTicks(50).map((t) => dollarLabel(t, axisTicks(50))),
    ['$0', '$10', '$20', '$30', '$40', '$50'],
  );
  assert.deepEqual(
    axisTicks(2).map((t) => dollarLabel(t, axisTicks(2))),
    ['$0.00', '$0.50', '$1.00', '$1.50', '$2.00'],
  );
  // Stacked bars add the visible series up; lines look at the single highest value.
  const series = [
    [1, 2, null],
    [3, 1, 4],
  ];
  assert.equal(peakOf(series, true), 4);
  assert.equal(peakOf(series, false), 4);
  assert.equal(
    peakOf(
      [
        [1, 5],
        [4, 1],
      ],
      true,
    ),
    6,
  );
  assert.equal(
    peakOf(
      [
        [1, 5],
        [4, 1],
      ],
      false,
    ),
    5,
  );
  // A missing day breaks the line (a new M) instead of drawing zero.
  assert.equal(linePath([1, null, 1], 2, 100, 10), 'M0.0,5.0 M100.0,5.0');
  assert.equal(linePath([0, 2], 2, 100, 10), 'M0.0,10.0 L100.0,0.0');
});

// ---- 总览 ---------------------------------------------------------------------------------------------------------------

const day = (n: number) => `2026-11-${String(n).padStart(2, '0')}`;
const chartView = (metric: ChartMetric, range: ChartRange): ChartView => {
  const hourly = range === '24h';
  const count = hourly ? 24 : range === '7d' ? 7 : 14;
  const buckets = Array.from({ length: count }, (_, i) =>
    hourly ? `2026-11-20T${String(i).padStart(2, '0')}` : day(21 - count + i),
  );
  const values = (base: number) => buckets.map((_, i) => (i === 0 ? null : base + i));
  return {
    metric,
    range,
    bucket: hourly ? 'hour' : 'day',
    since: '2026-11-03',
    buckets,
    total: values(30),
    characters: [
      { name: '瓜瓜', values: values(10) },
      { name: 'JOJO', values: values(8) },
      { name: '陈吉米', values: values(6) },
    ],
  };
};
const playerStats = (range: StatsRange): PlayerStatsView => {
  const counts = {
    signups: 0,
    newGuests: 0,
    activeRegistered: 0,
    activeGuests: 0,
    chatRegistered: 0,
    chatGuests: 0,
    repliesPublished: 0,
    repliesFailed: 0,
    repliesUnknown: 0,
    voiceReplies: 0,
    deletedAccounts: 0,
    inactivePurged: 0,
    expiredPurged: 0,
  };
  // The rows add up to what the 7天 chart below adds up to for each character.
  return {
    since: '2026-11-03',
    range,
    days: [{ day: day(20), ...counts, d1: null, d7: null }],
    totals: { ...counts, d1: null, d7: null },
    byCharacter: (
      [
        ['瓜瓜', 81],
        ['JOJO', 69],
        ['陈吉米', 57],
      ] as const
    ).map(([name, published]) => ({ name, published, failed: 0, unknown: 0, voice: 0 })),
    byModel: [],
  };
};
type Client = 'on' | 'absent' | 'refused';
function mountOverview(t: test.TestContext, o: { chart?: Client; stats?: Client } = {}) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const calls: [ChartMetric, ChartRange][] = [];
  const statsCalls: StatsRange[] = [];
  const api = overviewView(root, {
    load: async () => ({
      day: '2026-11-20',
      today: { replies: 12, voiceReplies: 9, failedReplies: 1, spendMicros: 2_500_000 },
      warnings: { priceExpiring: 0, retentionFailing: 0, unknownNew: 0 },
      stats: null,
    }),
    run: async (work) => {
      await work();
    },
    disposed: () => false,
    chart:
      o.chart === 'absent'
        ? undefined
        : {
            load: async (metric, range) => {
              calls.push([metric, range]);
              return chartView(metric, range);
            },
            available: () => o.chart !== 'refused',
          },
    stats:
      o.stats === 'absent'
        ? undefined
        : {
            load: async (range) => {
              statsCalls.push(range);
              return playerStats(range);
            },
            available: () => o.stats !== 'refused',
          },
  });
  return { root, api, calls, statsCalls };
}
const pressed = (root: unknown, group: string) =>
  all(root, `[aria-label="${group}"] button`).find((b) => b.getAttribute('aria-pressed') === 'true')!.textContent;
const press = (root: unknown, group: string, label: string) =>
  all(root, `[aria-label="${group}"] button`)
    .find((b) => b.textContent === label)!
    .click();
const byCharacterTable = (root: unknown) => one(root, '[aria-label="玩家统计（按角色）"]');
/** Each legend entry of the split chart as [name, figure]. */
const legendOf = (root: unknown) =>
  all(root, '.ovx-legend button').map((chip) => [
    chip.querySelector('.ovx-chip-name')!.textContent,
    chip.querySelector('b')!.textContent,
  ]);

test('总览: the trend card opens on 回复 · 7天 · 全部 · 折线 and asks the chart endpoint for the metric and range shown', async (t) => {
  const f = mountOverview(t);
  await f.api.load();
  assert.equal(all(f.root, '.ovx-trend').length, 1);
  assert.deepEqual(
    ['指标', '时间范围', '分组', '图表类型'].map((group) => pressed(f.root, group)),
    ['回复', '7天', '全部', '折线'],
  );
  // 按角色 is the first thing that needs the chart's series: metric and range, as the endpoint names them.
  f.calls.length = 0;
  press(f.root, '分组', '按角色');
  await flush();
  assert.deepEqual(f.calls, [['replies', '7d']]);
  // 回复 adds up over the window: 瓜瓜 = 11 + 12 + … + 16.
  assert.deepEqual(legendOf(f.root), [
    ['瓜瓜', '81'],
    ['JOJO', '69'],
    ['陈吉米', '57'],
  ]);
  // Another metric asks again, with the same range. Players do not add up: the newest bucket is the figure.
  press(f.root, '指标', '聊天人数');
  await flush();
  assert.deepEqual(f.calls.at(-1), ['chat_users', '7d']);
  assert.deepEqual(legendOf(f.root), [
    ['瓜瓜', '16'],
    ['JOJO', '14'],
    ['陈吉米', '12'],
  ]);
  assert.equal(seriesFigure('chat_users', [3, 4, null]), 4);
  assert.equal(seriesFigure('replies', [null, null]), null);
  // Another range asks again, with the same metric.
  press(f.root, '时间范围', '30天');
  await flush();
  assert.deepEqual(f.calls.at(-1), ['chat_users', '30d']);
  assert.deepEqual(f.statsCalls, [7, 30]);
  // The chart type only repaints: no new call.
  const before = f.calls.length;
  press(f.root, '图表类型', '柱状');
  press(f.root, '图表类型', '折线');
  assert.equal(f.calls.length, before);
  // Nothing in the card says "today": the chart is a window of the data, not a label.
  assert.doesNotMatch(text(one(f.root, '.ovx-trend')), /今天|今日/);
});

test("总览 按角色: each row's share of the replies, and its days newest first with — before the counters", async (t) => {
  const f = mountOverview(t);
  await f.api.load();
  press(f.root, '分组', '按角色');
  await flush();
  const table = byCharacterTable(f.root);
  const rows = all(table, '.ot-row').map((row) => row.querySelectorAll('.ot-cell').map((c) => c.textContent));
  // The name's hover value is how many chatted with that character yesterday.
  assert.deepEqual(
    rows.map((cells) => cells[0]),
    ['瓜瓜瓜瓜 · 昨日聊天 22 人', 'JOJOJOJO · 昨日聊天 20 人', '陈吉米陈吉米 · 昨日聊天 18 人', '合计'],
  );
  // 占比 is the last column; its hover value is the row over the whole.
  assert.deepEqual(
    rows.map((cells) => cells.at(-1)),
    ['39.1%81 / 207', '33.3%69 / 207', '27.5%57 / 207', '100%207 / 207'],
  );
  one(table, '.ot-row').click();
  await flush();
  const days = all(table, '.ov-split-day-list li').map((li) => li.textContent);
  assert.equal(days.length, 7);
  assert.equal(days[0], `${day(20)}1616 条`, 'newest first, with the exact value on hover');
  assert.equal(days[6], `${day(14)}—这天还没有开始统计`, 'the oldest bucket had no counters');
});

test('总览: without stats.read neither endpoint is asked; without the chart client the splits are locked', async (t) => {
  const refused = mountOverview(t, { chart: 'refused', stats: 'refused' });
  await refused.api.load();
  assert.deepEqual([refused.calls, refused.statsCalls], [[], []], 'an administrator without stats.read never asks');
  assert.equal(one(refused.root, '.ovx-trend').hidden, true);
  assert.equal(one(refused.root, '[aria-label="统计表"]').hidden, true);
  assert.ok(text(one(refused.root, '.ov-tiles')).includes('12'), 'today is still there');
  const without = mountOverview(t, { chart: 'absent' });
  await without.api.load();
  assert.deepEqual([without.calls, without.statsCalls], [[], [7]]);
  assert.equal(one(without.root, '.ovx-trend').hidden, false, 'the statistics still draw it');
  for (const label of ['按角色', '按模型']) {
    const tab = btn(without.root, label) as FakeElement;
    assert.equal(tab.disabled, true, label);
    assert.match(tab.getAttribute('title')!, /读不到按角色、按模型的数据/);
  }
});

// ---- 邀请与额度 ---------------------------------------------------------------------------------------------------------

const batch = (over: Partial<InviteBatch> = {}): InviteBatch => ({
  id: 'b1',
  name: '朋友第一批',
  tier: 'unlimited',
  dailyAmount: null,
  cap: null,
  durationDays: null,
  redeemBy: null,
  createdAt: Date.UTC(2026, 9, 1),
  codes: 3,
  redeemed: 0,
  revoked: 0,
  holders: 0,
  ...over,
});
function mountInvites(t: test.TestContext, o: { plain?: boolean } = {}) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const created: unknown[] = [];
  const copied: string[] = [];
  let list: InviteBatch[] = [batch()];
  const made = ['A'.repeat(43), 'B'.repeat(43), 'C'.repeat(43)];
  const view = inviteTiersView(root, {
    port: {
      inviteBatches: async () => list,
      inviteBatchDetail: async (id): Promise<InviteBatchCode[]> =>
        id === 'b2'
          ? made.map((code, i) => ({
              id: `c${i}`,
              serial: i + 1,
              state: 'unused' as const,
              redeemedAt: null,
              expiresAt: null,
              playerNumber: null,
              ...(o.plain === false ? {} : { codeView: 'plain' as const, code }),
            }))
          : [],
      createInviteBatch: async (input) => {
        created.push(input);
        list = [
          batch({ id: 'b2', name: input.name, codes: input.count, ...(input.test ? { test: true as const } : {}) }),
          ...list,
        ];
        return { batchId: 'b2', duplicate: false, codes: made.slice(0, input.count) };
      },
    },
    isOwner: () => true,
    run: async (work) => work(),
    confirm: async () => true,
    toast: () => {},
    newRequestId: () => 'req-1',
    disposed: () => false,
    download: () => {},
    copy: async (value) => void copied.push(value),
  });
  const create = async (name: string, testGroup: boolean) => {
    (one(root, '#tiers-name') as FakeElement).value = name;
    (one(root, '#tiers-count') as FakeElement).value = '3';
    (one(root, '#tiers-kind-unlimited') as FakeElement).checked = true;
    (one(root, '#tiers-kind-refill') as FakeElement).checked = false;
    one(root, '#tiers-kind-unlimited').dispatch('change');
    (one(root, '#tiers-test') as FakeElement).checked = testGroup;
    one(root, '#admin-tiers-create').dispatch('submit');
    await flush();
    await flush();
  };
  return { root, view, created, copied, create };
}

test('24b-1 邀请与额度: the 测试 checkbox is sent at creation (and only when ticked); the batch carries the mark', async (t) => {
  const f = mountInvites(t);
  await f.view.load();
  assert.equal((one(f.root, '#tiers-test') as FakeElement).checked, false, 'off by default');
  await f.create('朋友第二批', false);
  assert.equal('test' in (f.created[0] as object), false, 'an ordinary batch sends no test field at all');
  await f.create('测试组一', true);
  assert.equal((f.created[1] as { test?: boolean }).test, true);
  assert.equal((one(f.root, '#tiers-test') as FakeElement).checked, false, 'cleared after creating');
  assert.ok(all(f.root, '.tiers-test-badge').length >= 1, 'the list marks a test batch');
  // The mark is not editable afterwards: no control on the list changes it.
  assert.equal(all(f.root, '.tiers-table input[type="checkbox"]').length, 0);
});

test('24b-1 邀请与额度: right after creating, every code opens with its own 复制 and copies exactly that code', async (t) => {
  const f = mountInvites(t);
  await f.view.load();
  await f.create('朋友第二批', false);
  // The new batch is selected at once (no notice, no separate box).
  assert.equal(all(f.root, '.tiers-fresh').length, 0);
  assert.equal(one(f.root, 'tr[data-batch="b2"]').getAttribute('aria-selected'), 'true');
  const rows = all(f.root, '.tiers-codes-table tbody tr');
  assert.equal(rows.length, 3);
  const buttons = rows.map((r) => r.querySelector('.tiers-copy')!);
  assert.deepEqual(
    buttons.map((b) => b.textContent),
    ['复制', '复制', '复制'],
  );
  buttons[1]!.click();
  await flush();
  assert.deepEqual(f.copied, ['B'.repeat(43)]);
  assert.equal(buttons[1]!.textContent, '已复制');
  assert.equal(buttons[1]!.getAttribute('aria-pressed'), 'true');
  buttons[2]!.click();
  await flush();
  buttons[0]!.click();
  await flush();
  assert.deepEqual(f.copied, ['B'.repeat(43), 'C'.repeat(43), 'A'.repeat(43)]);
  // 复制全部未使用 copies them all, in order.
  // the button carries the number it copies, "复制全部未使用（3）".
  all(f.root, 'button')
    .find((b) => b.textContent.startsWith('复制全部未使用'))!
    .click();
  await flush();
  assert.equal(f.copied.at(-1), ['A', 'B', 'C'].map((c) => c.repeat(43)).join('\n'));
});

test('24b-1 邀请与额度: when the detail does not carry the plain codes yet, the codes returned at creation still copy one by one', async (t) => {
  const f = mountInvites(t, { plain: false });
  await f.view.load();
  await f.create('朋友第二批', false);
  const buttons = all(f.root, '.tiers-codes-table tbody tr').map((r) => r.querySelector('.tiers-copy'));
  assert.equal(buttons.every(Boolean), true, 'a 复制 on every row');
  buttons[2]!.click();
  await flush();
  assert.deepEqual(f.copied, ['C'.repeat(43)]);
});

test('24b-1 邀请与额度: fixed column widths and one size of button on a batch row', () => {
  const css = readMainCss().css;
  assert.match(css, /\.tiers-table \{[^}]*table-layout: fixed;/);
  assert.match(css, /\.tiers-codes-table \{[^}]*table-layout: fixed;/);
  const row = /\.tiers-actions button \{([^}]*)\}/.exec(css)![1]!;
  assert.match(row, /width: 84px;/);
  assert.match(row, /height: 32px;/);
  // The table names a width for every column, so nothing is sized by its content.
  for (const column of ['name', 'tier', 'created', 'num', 'actions'])
    assert.match(css, new RegExp(`\\.tiers-col-${column} \\{[^}]*width:`));
  for (const column of ['serial', 'code', 'state', 'at', 'player', 'until', 'action'])
    assert.match(css, new RegExp(`\\.tiers-dcol-${column} \\{[^}]*width:`));
});

// ---- 消耗表 -------------------------------------------------------------------------------------------------------------

const SPEND_DAYS = 10;
function spend(over: Partial<SpendView> = {}, amounts: Record<string, number> = {}): SpendView {
  // Newest first. Per day (micros): guest 0.5, registered 1.5, daily_refill 1.2, unlimited 0.6, test 0.3, unclassified 0.1 (+ amounts).
  const days: SpendDay[] = Array.from({ length: SPEND_DAYS }, (_, i) => {
    const d = `2026-11-${String(20 - i).padStart(2, '0')}`;
    if (i === SPEND_DAYS - 1) return { day: d, types: null, unclassifiedMicros: null, totalMicros: null };
    const m = (v: number) => Math.round((amounts[d] ?? 1) * v * 1_000_000);
    return {
      day: d,
      types: [
        { userType: 'test' as const, textMicros: m(0.1), voiceMicros: m(0.2) },
        { userType: 'unlimited' as const, textMicros: m(0.2), voiceMicros: m(0.4) },
        { userType: 'daily_refill' as const, textMicros: m(0.4), voiceMicros: m(0.8) },
        { userType: 'registered' as const, textMicros: m(0.5), voiceMicros: m(1) },
        { userType: 'guest' as const, textMicros: m(0.2), voiceMicros: m(0.3) },
      ],
      unclassifiedMicros: m(0.1),
      totalMicros: m(3.6),
    };
  });
  return {
    since: '2026-11-03',
    range: 30,
    usdCny: 6.7,
    days,
    totals: null,
    alertMicros: 5_000_000,
    priceChanges: [],
    ...over,
  };
}
function mountCosts(t: test.TestContext, view: SpendView | Error) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const spendCalls: number[] = [];
  const api = costsView(root, {
    load: async () => ({
      since: '2026-11-03',
      range: 30,
      usdCny: 6.7,
      rows: [],
      daily: [],
      month: {
        month: '2026-11',
        listCostMicros: 2_000_000,
        ledgerChargedMicros: 3_600_000,
        listCostRmbFen: 1340,
        publishedReplies: 400,
        costPerReplyMicros: 5000,
        pointsSpent: 999,
        spansDramaPriceChange: true,
      },
    }),
    spend: async (range) => {
      spendCalls.push(range);
      if (view instanceof Error) throw view;
      return { ...view, range };
    },
    run: async (work) => {
      await work();
    },
    disposed: () => false,
  });
  const labels = () =>
    all(root, '.xy-grid')
      .filter((g) => !g.classList.contains('is-off'))
      .map((g) => g.textContent);
  const alertShown = () => !one(root, '.xy-alert').classList.contains('is-off');
  const chip = (id: string) => one(root, `[data-chip="${id}"]`);
  return { root, api, spendCalls, labels, alertShown, chip };
}

test('24b-1 消耗表: user-type chips (no 管理员), each selectable on its own; the other split is 文字 / 语音', async (t) => {
  const f = mountCosts(t, spend());
  await f.api.load();
  assert.deepEqual(f.spendCalls, [30], 'the 22d endpoint is asked for the same range');
  const chips = all(f.root, '[data-chip]');
  assert.deepEqual(
    chips.map((c) => c.getAttribute('data-chip')),
    ['guest', 'registered', 'daily_refill', 'unlimited', 'test', 'unclassified'],
  );
  assert.ok(chips[0]!.textContent.startsWith('访客'));
  assert.ok(chips[4]!.textContent.startsWith('测试组'));
  assert.ok(chips[5]!.textContent.startsWith('未归类'));
  assert.doesNotMatch(text(one(f.root, '.cost-chips')), /管理员/);
  assert.equal(
    chips.every((c) => c.getAttribute('aria-pressed') === 'true'),
    true,
    'all on to begin with',
  );
  // Each chip toggles alone.
  f.chip('registered').click();
  assert.deepEqual(
    all(f.root, '[data-chip]').map((c) => c.getAttribute('aria-pressed')),
    ['true', 'false', 'true', 'true', 'true', 'true'],
  );
  f.chip('registered').click();
  assert.equal(f.chip('registered').getAttribute('aria-pressed'), 'true');
  // The sums on the chips are dollars over the known days.
  assert.match(f.chip('registered').textContent, /\$13\.50/, '9 known days of $1.50');
  // The other split: 文字 / 语音 (and what could not be split), chips start on again.
  btn(f.root, '文字 / 语音').click();
  assert.deepEqual(
    all(f.root, '[data-chip]').map((c) => c.getAttribute('data-chip')),
    ['text', 'voice', 'unclassified'],
  );
  assert.deepEqual(
    all(f.root, '[data-chip]').map((c) => c.getAttribute('aria-pressed')),
    ['true', 'true', 'true'],
  );
  // text: 0.1+0.2+0.4+0.5+0.2 = 1.4 a day; voice: 0.2+0.4+0.8+1+0.3 = 2.7 a day.
  assert.match(f.chip('text').textContent, /\$12\.60/);
  assert.match(f.chip('voice').textContent, /\$24\.30/);
  // Before the counters ran there are no figures, not zeros.
  const built = spendSeries(spend(), 'user');
  assert.equal(built.series[0]!.values.at(0), null, 'the oldest (unknown) day, oldest first');
  assert.equal(built.buckets.length, SPEND_DAYS);
});

test('24b-1 消耗表: the scale follows what is shown; the alert line is drawn only while it lies inside the scale', async (t) => {
  const f = mountCosts(t, spend());
  await f.api.load();
  // Everything on, bars stacked: 3.6 a day -> ceiling 5 -> gridlines in whole dollars; the $5 alert is exactly at the top (inside).
  assert.deepEqual(f.labels(), ['$0', '$1', '$2', '$3', '$4', '$5']);
  assert.equal(f.alertShown(), true);
  // Only the test group (0.3 a day): the ceiling falls to $0.50 and the $5 line is outside it.
  for (const id of ['guest', 'registered', 'daily_refill', 'unlimited', 'unclassified']) f.chip(id).click();
  assert.deepEqual(f.labels(), ['$0.00', '$0.10', '$0.20', '$0.30', '$0.40', '$0.50']);
  assert.equal(f.alertShown(), false, 'hidden: it is far above this scale');
  // Back to two types: 1.5 + 1.2 = 2.7 a day -> ceiling 5 again, the line returns.
  f.chip('registered').click();
  f.chip('daily_refill').click();
  f.chip('test').click();
  assert.equal(f.alertShown(), true);
  // A day in the middle spikes to 3x: 10.8 -> ceiling 20 -> labels follow, the line stays inside.
  const spiky = mountCosts(t, spend({}, { '2026-11-15': 3 }));
  await spiky.api.load();
  assert.deepEqual(spiky.labels(), ['$0', '$5', '$10', '$15', '$20']);
  assert.equal(spiky.alertShown(), true);
  // Lines look at the single highest series, not the stack: registered 1.5 -> ceiling 2.5? (1.5 * 1.12 = 1.68 -> 2).
  const line = mountCosts(t, spend());
  await line.api.load();
  one(line.root, '[aria-label="图表类型"] [data-seg="line"]').click();
  assert.deepEqual(line.labels(), ['$0.00', '$0.50', '$1.00', '$1.50', '$2.00']);
  assert.equal(line.alertShown(), false, 'a $5 line is not drawn on a $2 scale');
  assert.equal(one(line.root, '.xy-layer .xy-lines') !== null, true);
  // No alert configured (the owner alerts are off): never drawn, whatever the scale.
  const none = mountCosts(t, spend({ alertMicros: null }));
  await none.api.load();
  assert.equal(none.alertShown(), false);
});

test('24b-1 消耗表: price markers only for real price changes; none otherwise', async (t) => {
  const quiet = mountCosts(t, spend());
  await quiet.api.load();
  assert.equal(all(quiet.root, '.xy-marker').length, 0, 'no records, no marker, no banner');
  assert.doesNotMatch(text(quiet.root), /Fish|Drama|调价/);
  const changed = mountCosts(
    t,
    spend({ priceChanges: [{ day: '2026-11-12', provider: 'fish', model: 'drama-3', phase: 'speech' }] }),
  );
  await changed.api.load();
  const markers = all(changed.root, '.xy-marker');
  assert.equal(markers.length, 1);
  assert.equal(markers[0]!.textContent, 'drama-3 调价');
  assert.ok(markers[0]!.style.getPropertyValue('--x').endsWith('%'));
  // A change outside the days shown has no marker; two models the same day share one.
  assert.deepEqual(
    priceMarkers(spend({ priceChanges: [{ day: '2026-09-01', provider: 'x', model: 'm', phase: 'draft' }] }), [
      '2026-11-12',
    ]),
    [],
  );
  assert.deepEqual(
    priceMarkers(
      spend({
        priceChanges: [
          { day: '2026-11-12', provider: 'a', model: 'm1', phase: 'draft' },
          { day: '2026-11-12', provider: 'a', model: 'm2', phase: 'review' },
        ],
      }),
      ['2026-11-11', '2026-11-12'],
    ),
    [{ index: 1, label: 'm1、m2 调价' }],
  );
});

test('24b-1 消耗表: bar / line switch; the ¥ figure carries the rate as a tooltip and the header has no rate; a failing spend call leaves the page', async (t) => {
  const f = mountCosts(t, spend());
  await f.api.load();
  assert.equal(one(f.root, '.xy').getAttribute('data-mode'), 'bar');
  assert.equal(all(f.root, '.xy-bar').length, SPEND_DAYS);
  one(f.root, '[aria-label="图表类型"] [data-seg="line"]').click();
  assert.equal(one(f.root, '.xy').getAttribute('data-mode'), 'line');
  assert.equal(all(f.root, '.xy-path').length, 6);
  one(f.root, '[aria-label="图表类型"] [data-seg="bar"]').click();
  assert.equal(all(f.root, '.xy-bar').length, SPEND_DAYS);
  const header = text(one(f.root, '.page-head'));
  assert.doesNotMatch(header, /6\.7|汇率|估算/);
  // the rate is the hover value of the tile (the light bubble), not a title attribute.
  const yuan = all(f.root, '.ov-tile').find((s) => s.textContent.includes('¥'))!;
  assert.match(yuan.textContent, /汇率 6\.7/);
  // The chart is optional data: when it cannot load, the month and the tables still show.
  const broken = mountCosts(t, new Error('STATS_UNAVAILABLE'));
  await broken.api.load();
  assert.equal(one(broken.root, '.cost-chart').hidden, true);
  assert.ok(text(broken.root).includes('本月花费'));
});

// ---- 系统状态 -----------------------------------------------------------------------------------------------------------

const status = (over: Partial<SystemStatusView> = {}): SystemStatusView =>
  ({
    now: Date.UTC(2026, 10, 20),
    version: { commit: '6155488', migrationSteps: 55, schemaVersion: 130, matches: true },
    flags: null,
    prices: [],
    budget: { available: false, error: 'WEB_SYSTEM_SOURCES_UNAVAILABLE' },
    unknown: [],
    retention: null,
    security: {
      turnstile: false,
      failuresToday: 0,
      failuresLast7Days: 0,
      unavailableToday: 0,
      unavailableLast7Days: 0,
      rateOverflowToday: 0,
      unknownRefusals: 0,
    },
    warnings: { priceExpiring: 0, retentionFailing: 0, unknownNew: 0 },
    ...over,
  }) as SystemStatusView;
function mountSystem(t: test.TestContext, shown: SystemStatusView, owner = true) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const api = systemView(root, {
    load: async () => shown,
    loadMetrics: async () => [],
    renewPrices: async () => ({ rows: [], duplicate: false }),
    topUp: async (input) => ({
      provider: input.provider,
      addedMicros: 0,
      allowanceMicros: 0,
      remainingMicros: 0,
      duplicate: false,
    }),
    isOwner: () => owner,
    run: async (work) => {
      await work();
    },
    confirm: async () => true,
    toast: () => {},
    newRequestId: () => 'r',
    disposed: () => false,
  });
  return { root, api };
}

test('24b-1 系统状态: the build, the migration steps with matches, and the database version lead the page, in their own card', async (t) => {
  const f = mountSystem(t, status());
  await f.api.load();
  const card = one(f.root, '.sys-version');
  const first = one(f.root, '.sys-row');
  assert.ok(first.contains(card), 'the version card is in the first row');
  for (const wanted of ['6155488', '55 步', 'matches: true', '130']) assert.ok(text(card).includes(wanted), wanted);
  assert.equal(text(one(f.root, '.sys-version h3')), '运行版本');
  // A mismatch is as loud as a match.
  const bad = mountSystem(
    t,
    status({ version: { commit: 'abc', migrationSteps: 54, schemaVersion: 129, matches: false } }),
  );
  await bad.api.load();
  assert.ok(text(one(bad.root, '.sys-version')).includes('matches: false'));
  // The fixture's budget is unreadable, which the header reports; the build adds nothing to it: the pill reads the same with a
  // matching and a mismatching build.
  assert.equal(
    text(one(bad.root, '.sys-overall')),
    text(one(f.root, '.sys-overall')),
    'the header pill is about warnings, not about the build',
  );
  // Every other card is still on the page (nothing was dropped by the new layout).
  // 清理 and 开关 are one card, 清理与开关 (System3).
  // the section is 「结果未知的调用」, not the English 「UNKNOWN」.
  for (const title of ['结果未知的调用', '安全', '价格', '预算', '清理与开关', '技术指标'])
    assert.ok(
      all(f.root, 'h3').some((h3) => h3.textContent === title),
      title,
    );
  // The overall pill says what is wrong, in the words of 总览.
  const warn = mountSystem(t, status({ warnings: { priceExpiring: 2, retentionFailing: 0, unknownNew: 0 } }));
  await warn.api.load();
  // An unreadable budget is one of the things the pill names.
  assert.match(text(one(warn.root, '.sys-overall')), /需要留意.*暂时读不到预算服务.*2 项价格即将到期/);
  assert.match(text(one(f.root, '.sys-overall')), /需要留意.*暂时读不到预算服务/);
  // (with a readable budget and nothing else wrong, it is 全部正常)
  const calm = mountSystem(t, status({ budget: { available: true, rows: [] } } as never));
  await calm.api.load();
  assert.match(text(one(calm.root, '.sys-overall')), /全部正常/);
});

// ---- the console fix: nothing hidden behind a button, no 刷新, no status line ------------------------------------------------

test('24b-1 fix: the pages have no 刷新 button and no explanatory lines under their titles', async (t) => {
  const over = mountOverview(t);
  await over.api.load();
  const costs = mountCosts(t, spend());
  await costs.api.load();
  const system = mountSystem(t, status());
  await system.api.load();
  for (const root of [over.root, costs.root, system.root])
    assert.ok(!all(root, 'button').some((b) => b.textContent === '刷新'), 'no 刷新');
  // 技术指标: the range is segmented buttons, there is no dropdown and no paragraph.
  assert.deepEqual(
    all(system.root, '.system-metrics [aria-label="范围"] button').map((b) => b.textContent),
    ['7天', '14天', '31天'],
  );
  assert.equal(all(system.root, '.system-metrics select').length, 0);
  assert.equal(all(system.root, '.system-metrics .admin-hint').length, 0);
  // 总览: no row of links under the chart; 消耗表: 按天明细 is shown, not folded.
  assert.equal(all(over.root, '.overview-links').length, 0);
  assert.equal(all(costs.root, 'details').length, 0);
  // 按模型 and 按天明细 are open-below tables (.ot) in their own cards, shown, not folded.
  assert.equal(one(costs.root, '[aria-label="按天明细"]').hidden, false);
  assert.ok(all(costs.root, '.ot').length >= 2);
});

test('24b-1 fix: the sources of the page are the pages themselves - no status bar, no collapse control in the shell', () => {
  const page = ['account-admin-page.ts', 'shell/page-markup.ts']
    .map((file) => readFileSync(new URL(`../../../src/features/admin/${file}`, import.meta.url), 'utf8'))
    .join('\n');
  for (const gone of ['刷新权限列表', '收起导航', 'admin-nav-collapse', '正在检查登录状态'])
    assert.ok(!page.includes(gone), gone);
  assert.match(
    page,
    /invite-admin-status admin-statusbar sr-only/,
    'the line only survives as a live region for screen readers',
  );
});

// the create form is ONE bar across the top (not a column beside the list), and a click on a
// batch opens its codes directly under that row (the table's own row), full width. The old "side by side" and ".tiers-detail is
// hidden until a row is picked" assertions are replaced by their V3 forms; the labels check is unchanged.
test('24b-1 fix: 邀请与额度 shows the form above the list; a click on a row opens that batch under it', async (t) => {
  const f = mountInvites(t);
  await f.view.load();
  assert.equal(all(f.root, '#admin-tiers-create').length, 1, 'the form is always there');
  assert.equal(all(f.root, '.tiers-list .tiers-table').length, 1);
  const labels = all(f.root, 'button').map((b) => b.textContent);
  for (const gone of ['新建批次', '取消', '查看', '收起', '刷新']) assert.ok(!labels.includes(gone), gone);
  assert.ok(
    labels.includes('撤销整批') || all(f.root, '.dz-open').length === 0,
    'the batch actions are in its open row',
  );
  assert.equal(all(f.root, '.tiers-detail').length, 0, 'nothing open yet: the detail is not in the page');
  one(f.root, 'tr[data-batch="b1"]').click();
  await flush();
  assert.equal(one(f.root, '.tiers-detail').hidden, false);
  assert.equal(one(f.root, 'tr[data-batch="b1"]').getAttribute('aria-selected'), 'true');
  // A click on a button inside the row does not select it (撤销整批 asks first).
});

test('24b-1 fix: 积分发放 counts the players by itself while the inputs change; one 发放 button', async (t) => {
  const { pointsView } = await import('../../../src/features/admin/points-view.ts');
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const asked: [string, number][] = [];
  const api = pointsView(root, {
    preview: async (target, amount) => {
      asked.push([target.kind, amount]);
      return {
        amount,
        players: 9,
        granted: 7,
        totalPoints: 7 * amount,
        skipped: { guests: 2, unlimited: 0, atCap: 0 },
        duplicate: false,
      };
    },
    grant: async () => {
      throw new Error('not here');
    },
    resetPreview: async () => {
      throw new Error('not here');
    },
    reset: async () => {
      throw new Error('not here');
    },
    isOwner: () => true,
    run: async (work) => {
      await work();
    },
    confirm: async () => true,
    toast: () => {},
    newRequestId: () => 'r',
    disposed: () => false,
    debounceMs: 0,
  });
  await api.load();
  const labels = all(root, 'button').map((b) => b.textContent);
  assert.ok(!labels.includes('核对'));
  assert.equal(labels.filter((l) => l === '发放').length, 1);
  assert.ok(labels.includes('按规则批量补点'), 'the owner has the batch top-up in its own panel');
  const amount = one(root, '#points-amount') as FakeElement;
  amount.value = '20';
  amount.dispatch('input');
  await flush();
  await flush();
  assert.deepEqual(asked, [['all', 20]]);
  assert.match(text(one(root, '.points-live')), /将发给 7 位玩家，共 140 点/);
  amount.value = '30';
  amount.dispatch('input');
  await flush();
  await flush();
  assert.match(text(one(root, '.points-live')), /共 210 点/);
  // Invalid input asks nothing and shows nothing.
  amount.value = '0';
  amount.dispatch('input');
  await flush();
  assert.equal(asked.length, 2);
  assert.equal(text(one(root, '.points-live')), '');
});

test('a count axis has whole-number gridlines and is at least 4 high', async () => {
  const { integerAxis } = await import('../../../src/features/admin/ui/chart-math.ts');
  assert.deepEqual(integerAxis(0), { top: 4, ticks: [0, 1, 2, 3, 4] });
  assert.deepEqual(integerAxis(0.8), { top: 4, ticks: [0, 1, 2, 3, 4] });
  assert.deepEqual(integerAxis(3), { top: 4, ticks: [0, 1, 2, 3, 4] });
  assert.deepEqual(integerAxis(7), { top: 8, ticks: [0, 2, 4, 6, 8] });
  assert.deepEqual(integerAxis(727), { top: 1000, ticks: [0, 250, 500, 750, 1000] });
  for (const peak of [1, 5, 13, 99, 4321]) {
    const { top, ticks } = integerAxis(peak);
    assert.ok(top >= peak, `top ${top} holds ${peak}`);
    assert.ok(ticks.every(Number.isInteger), `whole ticks for ${peak}`);
  }
});

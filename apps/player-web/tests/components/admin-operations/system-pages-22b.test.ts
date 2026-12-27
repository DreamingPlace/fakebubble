import assert from 'node:assert/strict';
import test from 'node:test';
import { overviewView, warningLine } from '../../../src/features/admin/overview-view.ts';
import { pointsView } from '../../../src/features/admin/points-view.ts';
import { systemView } from '../../../src/features/admin/system-view.ts';
import {
  canSeePage,
  firstAllowedPage,
  groupPages,
  navTree,
  visibleNav,
  type NavAccess,
} from '../../../src/features/admin/shell/admin-nav.ts';
import type { StageLatencyDay, SystemStatusView } from '../../../src/services/account-admin-api.ts';
import type {
  FailedRepliesView,
  PointsPreview,
  PointsResetResult,
  SystemReplyEnds,
} from '../../../../../packages/contracts/web-system.ts';
import type { FakeElement } from '../fake-dom.ts';
import { installFakeDom } from '../fake-dom.ts';

const NOW = Date.UTC(2026, 9, 22, 12);
const DAY = 86_400_000;
const none = { samples: 0, p50Ms: null, p95Ms: null };
const cache = { calls: 0, hitTokens: 0, missTokens: 0, hitRatio: null };
const metricsDays: StageLatencyDay[] = [
  {
    day: '2026-10-21',
    operations: 4,
    textQueueWait: none,
    audioQueueWait: none,
    textStage: none,
    audioStage: none,
    rateLimitRetries: 0,
    fallbacks: 0,
    review: { samples: 0, changed: 0, rate: null },
    memoryDropped: { topics: 0, facts: 0 },
    cache: { draft: cache, review: cache },
    embedding: { calls: 0, texts: 0, failures: 0, unknowns: 0, queryFallbacks: 0, queryTimeouts: 0 },
  },
];
const status = (over: Partial<SystemStatusView> = {}): SystemStatusView => ({
  now: NOW,
  version: { commit: 'abc1234', migrationSteps: 51, schemaVersion: 126, matches: true },
  flags: {
    signupBonus: true,
    playerModelChoice: true,
    playerTextModels: ['deepseek', 'gemini'],
    voiceModel: 's3-pro',
    chatReview: false,
    turnstile: true,
    alerts: true,
    alertMailBindingPresent: true,
    alertRecipientSet: true,
  },
  prices: [
    {
      provider: 'deepseek',
      model: 'deepseek-chat',
      phase: 'draft',
      unit: 'token',
      upperMicrosPerUnit: 2,
      version: 1,
      validUntil: NOW + 20 * DAY,
      state: 'in_force',
      daysLeft: 20,
      expiring: true,
    },
    {
      provider: 'fish',
      model: 's2.1-pro',
      phase: 'speech',
      unit: 'byte',
      upperMicrosPerUnit: 15,
      version: 3,
      validUntil: NOW + 80 * DAY,
      state: 'in_force',
      daysLeft: 80,
      expiring: false,
    },
  ],
  budget: {
    available: true,
    rows: [
      {
        provider: 'deepseek',
        policy: 'capped',
        spentMicros: 1_250_000,
        heldMicros: 250_000,
        allowanceMicros: 3_000_000,
        remainingMicros: 1_500_000,
      },
      {
        provider: 'fish',
        policy: 'unlimited',
        spentMicros: 400_000,
        heldMicros: 0,
        allowanceMicros: null,
        remainingMicros: null,
      },
    ],
  },
  unknown: [
    { kind: 'webProvider', count: 2, oldestAgeMs: 3 * 3_600_000 },
    { kind: 'external', count: 0, oldestAgeMs: null },
    { kind: 'embed', count: 0, oldestAgeMs: null },
  ],
  retention: {
    failing: 1,
    oldestAgeBucket: '1-7d',
    lastSuccessAt: NOW - 3_600_000,
    purging: 2,
    oldestPurgingMinutes: 5,
    failures: [
      {
        code: 'WEB_RETENTION_FAILED',
        phase: 'clearDatabase',
        sub: 'audit_source',
        errorName: 'Error',
        messageShape: 'not <tok>: <tok>',
        count: 3,
      },
      // a refusal that names the table (or check label) that failed.
      {
        code: 'WEB_RETENTION_UNEXPECTED_WORLD_DATA',
        phase: 'clearDatabase',
        sub: 'audit_source',
        errorName: 'DetailedError',
        messageShape: 'WEB_RETENTION_UNEXPECTED_WORLD_DATA',
        table: 'web_character_association_version_history_entries_v2',
        count: 62,
      },
    ],
  },
  security: {
    turnstile: true,
    failuresToday: 3,
    failuresLast7Days: 11,
    unavailableToday: 0,
    unavailableLast7Days: 1,
    rateOverflowToday: 0,
    unknownRefusals: 0,
  },
  warnings: { priceExpiring: 1, retentionFailing: 1, unknownNew: 2 },
  ...over,
});

function mountSystem(
  t: test.TestContext,
  shown: SystemStatusView,
  o: { owner?: boolean; confirm?: boolean } = {},
  /** the optional owner actions (absent in every earlier test, as on an older Worker). */
  extra: Partial<Parameters<typeof systemView>[1]> = {},
) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const node = root as unknown as FakeElement;
  const calls: unknown[][] = [];
  const confirms: { title: string; message: string }[] = [];
  let ids = 0,
    loads = 0;
  const api = systemView(root, {
    load: async () => {
      loads++;
      return shown;
    },
    loadMetrics: async () => metricsDays,
    renewPrices: async (requestId) => {
      calls.push(['renew', requestId]);
      return {
        duplicate: false,
        rows: [
          {
            provider: 'deepseek',
            model: 'deepseek-chat',
            phase: 'draft',
            result: 'renewed',
            validUntil: NOW + 110 * DAY,
            upperMicrosPerUnit: 2,
            version: 2,
          },
          {
            provider: 'fish',
            model: 's2.1-pro',
            phase: 'speech',
            result: 'not-due',
            validUntil: NOW + 80 * DAY,
            upperMicrosPerUnit: 15,
            version: 3,
          },
        ],
      };
    },
    topUp: async (input) => {
      calls.push(['topup', input]);
      return {
        provider: input.provider,
        addedMicros: input.dollars * 1_000_000,
        allowanceMicros: 8_000_000,
        remainingMicros: 6_500_000,
        duplicate: false,
      };
    },
    isOwner: () => o.owner !== false,
    run: async (work) => {
      await work();
    },
    confirm: async (options) => {
      confirms.push(options);
      return o.confirm !== false;
    },
    toast: () => {},
    newRequestId: () => `request-${++ids}`,
    disposed: () => false,
    ...extra,
  });
  return { api, node, calls, confirms, loads: () => loads };
}

test('系统状态 shows version, switches, prices, budget, UNKNOWN, 清理, 安全 and 技术指标, and no identity', async (t) => {
  const f = mountSystem(t, status());
  await f.api.load();
  assert.equal(f.loads(), 1, 'one status call');
  const text = f.node.textContent;
  for (const wanted of [
    'abc1234',
    '51 步',
    'matches: true',
    '126',
    'SIGNUP_BONUS_ENABLED',
    'PLAYER_MODEL_CHOICE_ENABLED',
    'PLAYER_TEXT_MODELS',
    'deepseek、gemini',
    '模型与价格',
    's3-pro',
    'CHAT_REVIEW_ENABLED',
    'Turnstile',
    '告警邮件绑定',
    'deepseek / deepseek-chat / draft',
    '$2.00 / 百万令牌', // The stored value is on hover.
    'v3',
    '2026-11-11',
    '20 天后到期',
    '$1.25',
    '$1.50',
    '不限额',
    '供应商调用',
    '3 小时',
    '清理失败',
    '1–7 天',
    '最近 7 天未通过',
    '技术指标',
    '2026-10-21',
  ])
    assert.ok(text.includes(wanted), `missing: ${wanted}`);
  assert.doesNotMatch(text, /@|principal|玩家编号/);
});

test('系统状态: a price within 60 days of expiry is highlighted; the others are not', async (t) => {
  const f = mountSystem(t, status());
  await f.api.load();
  const rows = f.node.querySelectorAll('tbody tr[data-expiring="true"]');
  assert.equal(rows.length, 1);
  assert.ok(rows[0]!.textContent.includes('deepseek-chat'));
});

test('系统状态: 续期价格 and 预算充值 exist for the owner only; an unlimited provider shows 不限额 and no button', async (t) => {
  const other = mountSystem(t, status(), { owner: false });
  await other.api.load();
  assert.equal(other.node.querySelector('#system-renew'), null);
  assert.equal(other.node.querySelectorAll('button[data-provider]').length, 0);
  const f = mountSystem(t, status());
  await f.api.load();
  assert.ok(f.node.querySelector('#system-renew'));
  const buttons = f.node.querySelectorAll('button[data-provider]');
  assert.deepEqual(
    buttons.map((b) => b.getAttribute('data-provider')),
    ['deepseek'],
    'only the capped provider',
  );
});

test('续期价格 confirms first, runs once per request id and shows each row renewed / not-due with its new numbers', async (t) => {
  const f = mountSystem(t, status());
  await f.api.load();
  (f.node.querySelector('#system-renew') as FakeElement).click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.confirms.length, 1);
  // the command's English name is not shown to the administrator.
  assert.match(f.confirms[0]!.message, /运维人员命令行里相同的续期/);
  assert.deepEqual(f.calls, [['renew', 'request-1']]);
  const text = f.node.querySelector('.system-result')!.textContent;
  assert.ok(
    text.includes('已续期') && text.includes('未到期') && text.includes('v2') && text.includes('$2.00 / 百万令牌'),
    text,
  );
  // Declining sends nothing.
  const declined = mountSystem(t, status(), { confirm: false });
  await declined.api.load();
  (declined.node.querySelector('#system-renew') as FakeElement).click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(declined.calls, []);
});

test('预算充值: the dialog names the provider, the amount and the new remaining; only $1–$50 whole dollars are sent', async (t) => {
  const f = mountSystem(t, status());
  await f.api.load();
  const input = f.node.querySelector('input[data-provider="deepseek"]') as FakeElement;
  const go = f.node.querySelector('button[data-provider="deepseek"]') as FakeElement;
  for (const bad of ['0', '51', '2.5', '']) {
    input.value = bad;
    go.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(f.confirms.length, 0, 'nothing is asked or sent for an invalid amount');
  assert.deepEqual(f.calls, []);
  input.value = '10';
  go.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(f.confirms.length, 1);
  assert.match(f.confirms[0]!.message, /DeepSeek/);
  assert.match(f.confirms[0]!.message, /\$10/);
  assert.match(f.confirms[0]!.message, /\$11\.50/, 'the new remaining: 1.50 + 10');
  assert.deepEqual(f.calls, [['topup', { requestId: 'request-1', provider: 'deepseek', dollars: 10 }]]);
});

test('系统状态: an unreachable budget Worker and a missing source are said plainly, not guessed', async (t) => {
  const f = mountSystem(
    t,
    status({ budget: { available: false, error: 'WEB_CLOUD_BUDGET_NOT_INITIALIZED' }, flags: null, retention: null }),
  );
  await f.api.load();
  const text = f.node.textContent;
  assert.ok(text.includes('暂时读不到预算服务'));
  assert.ok(text.includes('没有提供开关信息'));
  assert.ok(text.includes('没有提供清理状态'));
});

function mountPoints(t: test.TestContext, o: { owner?: boolean; granted?: number; live?: boolean } = {}) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const node = root as unknown as FakeElement;
  const calls: unknown[][] = [];
  const confirms: { title: string; message: string }[] = [];
  let ids = 0;
  const preview = (over: Partial<PointsPreview> = {}): PointsPreview => ({
    amount: 20,
    players: 5,
    granted: o.granted ?? 3,
    totalPoints: 60,
    skipped: { guests: 4, unlimited: 2, atCap: 1 },
    duplicate: false,
    ...over,
  });
  const reset: PointsResetResult = {
    affected: 7,
    totalPoints: 350,
    skipped: { guests: 4, unlimited: 2, atCap: 0, alreadyFull: 3 },
    worstCaseMicros: 1_750_000,
    duplicate: false,
  };
  const api = pointsView(root, {
    // the 1.5 s hold of 按规则批量补点 is shortened for the test (the real default is pinned in danger-zone's own test).
    holdMs: 5,
    preview: async (target, amount) => {
      calls.push(['preview', target, amount]);
      return target.kind === 'email' || target.kind === 'player'
        ? preview({
            players: 1,
            granted: 1,
            totalPoints: amount,
            player: { playerNumber: 'A1B2C3D4', tier: 'registered', balance: 40 },
          })
        : preview();
    },
    grant: async (input) => {
      calls.push(['grant', input]);
      return { ...preview(), duplicate: false };
    },
    resetPreview: async () => {
      calls.push(['reset-preview']);
      return reset;
    },
    reset: async (requestId) => {
      calls.push(['reset', requestId]);
      return reset;
    },
    isOwner: () => o.owner !== false,
    run: async (work) => {
      await work();
    },
    confirm: async (options) => {
      confirms.push(options);
      return true;
    },
    toast: () => {},
    newRequestId: () => `request-${++ids}`,
    disposed: () => false,
    // the live count waits for a pause in typing; tests that do not look at it keep it out of the way.
    debounceMs: o.live ? 0 : 3_600_000,
  });
  const set = (id: string, value: string) => {
    const el = node.querySelector(id) as FakeElement;
    el.value = value;
    el.dispatch('input');
  };
  const pick = (kind: string) => {
    const el = node.querySelector(`#points-kind-${kind}`) as FakeElement;
    el.checked = true;
    for (const other of ['all', 'tier', 'player', 'email'])
      if (other !== kind) (node.querySelector(`#points-kind-${other}`) as FakeElement).checked = false;
    el.dispatch('change');
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { api, node, calls, confirms, set, pick, tick };
}

test('积分发放: the dialog shows the number of players and the total points, and the result shows the skipped counts', async (t) => {
  const f = mountPoints(t);
  await f.api.load();
  f.set('#points-amount', '20');
  (f.node.querySelector('#points-send') as FakeElement).click();
  await f.tick();
  assert.equal(f.confirms.length, 1);
  assert.match(f.confirms[0]!.message, /将发给 3 位玩家，共 60 点/);
  assert.match(f.confirms[0]!.message, /跳过：访客 4 · 不限量 2 · 已达上限 1/);
  assert.deepEqual(
    f.calls.map((c) => c[0]),
    ['preview', 'grant'],
  );
  assert.deepEqual((f.calls[1]![1] as { target: unknown }).target, { kind: 'all' });
  assert.match(f.node.querySelector('.system-result')!.textContent, /跳过：访客 4 · 不限量 2 · 已达上限 1/);
});

test('积分发放 by email: sent in full, never shown back; the answer is 玩家编号, tier and balance only', async (t) => {
  const f = mountPoints(t, { live: true });
  await f.api.load();
  f.pick('email');
  f.set('#points-email', 'player@example.com');
  f.set('#points-amount', '15');
  // 核对 is gone; the same answer appears by itself while the inputs change (debounced, here 0 ms).
  await f.tick();
  await f.tick();
  const shown = f.node.textContent;
  assert.ok(shown.includes('玩家编号 A1B2C3D4 · 注册玩家 · 余额 40 点'));
  assert.ok(
    !shown.includes('player@example.com') ||
      (f.node.querySelector('#points-email') as FakeElement).value === 'player@example.com',
  );
  assert.doesNotMatch(f.node.querySelector('.system-result')!.textContent, /example|@/);
  (f.node.querySelector('#points-send') as FakeElement).click();
  await f.tick();
  assert.doesNotMatch(f.confirms.at(-1)!.message, /example|@/, 'the confirm dialog never echoes the email');
  assert.match(f.confirms.at(-1)!.message, /玩家编号 A1B2C3D4/);
  assert.equal((f.calls.at(-1)![1] as { target: { email: string } }).target.email, 'player@example.com');
  assert.equal(
    (f.node.querySelector('#points-email') as FakeElement).value,
    '',
    'the typed email is cleared after sending',
  );
});

test('积分发放: the form refuses what the server would (amount 1–10000, a full address or 8-character number, a 100-character note)', async (t) => {
  const f = mountPoints(t);
  await f.api.load();
  const send = () => (f.node.querySelector('#points-send') as FakeElement).click();
  for (const amount of ['', '0', '10001', '1.5']) {
    f.set('#points-amount', amount);
    send();
    await f.tick();
  }
  f.set('#points-amount', '10');
  f.set('#points-note', 'x'.repeat(101));
  send();
  await f.tick();
  f.set('#points-note', '');
  f.pick('email');
  f.set('#points-email', 'partial');
  send();
  await f.tick();
  f.pick('player');
  f.set('#points-number', 'abc');
  send();
  await f.tick();
  assert.deepEqual(f.calls, [], 'nothing was sent');
  assert.equal(f.confirms.length, 0);
});

test('积分发放: nobody to give to asks nothing and sends nothing', async (t) => {
  const f = mountPoints(t, { granted: 0 });
  await f.api.load();
  f.set('#points-amount', '20');
  (f.node.querySelector('#points-send') as FakeElement).click();
  await f.tick();
  assert.deepEqual(
    f.calls.map((c) => c[0]),
    ['preview'],
  );
  assert.equal(f.confirms.length, 0);
});

test('按规则批量补点: owner only; the dialog shows accounts, total points and the worst-case cost (暂无数据 without data)', async (t) => {
  const other = mountPoints(t, { owner: false });
  await other.api.load();
  assert.equal(other.node.querySelector('#points-reset') as FakeElement | null, null);
  const f = mountPoints(t);
  await f.api.load();
  // 按规则批量补点 is a danger zone, not a modal confirm. The opener shows the same impact (accounts, points,
  // worst-case cost) in place; the action then needs the typed word 补点 and a held press. The server calls are the same two, in order.
  (f.node.querySelector('#points-reset') as FakeElement).click();
  await f.tick();
  assert.equal(f.confirms.length, 0, 'no modal');
  const impact = f.node.querySelector('.dz-impact')!.textContent;
  assert.match(impact, /7个账号会补点/);
  assert.match(impact, /350点共补发/);
  assert.match(impact, /\$1\.75/);
  assert.match(f.node.querySelector('.dz-note')!.textContent, /不会降低任何人的点数/);
  const go = f.node.querySelector('.dz-go') as FakeElement;
  assert.equal(go.disabled, true, 'the word is not typed yet');
  assert.equal(go.querySelector('.dz-label')!.textContent, '输入「补点」后才能按');
  assert.equal(go.parent!.querySelector('.ad-tip')!.textContent, '输入「补点」后才能按', 'the hover tip says the same');
  assert.equal((f.node.querySelector('.dz-type') as FakeElement).getAttribute('aria-label'), '输入「补点」');
  (f.node.querySelector('.dz-type') as FakeElement).type_('补点');
  assert.equal(go.disabled, false);
  go.dispatch('pointerdown');
  await new Promise((r) => setTimeout(r, 30));
  await f.tick();
  assert.deepEqual(f.calls, [['reset-preview'], ['reset', 'request-1']]);
});

test('概览: today in UTC and the warnings in one line (no row of section links: the navigation has them)', async (t) => {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const api = overviewView(root, {
    load: async () => ({
      day: '2026-10-22',
      today: { replies: 12, voiceReplies: 9, failedReplies: 1, spendMicros: 2_500_000 },
      warnings: { priceExpiring: 2, retentionFailing: 0, unknownNew: 1 },
    }),
    run: async (work) => {
      await work();
    },
    disposed: () => false,
  });
  await api.load();
  const text = (root as unknown as FakeElement).textContent;
  for (const wanted of ['12', '9', '$2.50', '2026-10-22', '2 项价格即将到期', '近 24 小时新增 1 次结果未确认的调用'])
    assert.ok(text.includes(wanted), wanted);
  assert.ok(!text.includes('清理失败'), 'only the warnings that apply');
  // the row of links under the chart repeated the navigation and is gone.
  assert.equal((root as unknown as FakeElement).querySelectorAll('.overview-links a').length, 0);
  assert.equal(warningLine({ priceExpiring: 0, retentionFailing: 0, unknownNew: 0 }), null);
  assert.equal(warningLine({ priceExpiring: 0, retentionFailing: 3, unknownNew: 0 }), '3 位玩家的清理失败');
});

const access = (permissions: string[], over: Partial<NavAccess> = {}): NavAccess => ({
  owner: false,
  permissions,
  inbox: true,
  system: true,
  conversations: true,
  ...over,
});
// 预演测试 is listed UNDER 角色工作台, so the flat list walks the nested pages too.
const labels = (a: NavAccess) => visibleNav(a).flatMap((g) => groupPages(g).map((i) => i.label));

test('the new navigation: who sees 总览, 积分发放, 系统状态 and the 22c placeholders; 总览 first; 玩家统计, 消耗表, 测试对话 in 运营', () => {
  // 概览 is called 总览, 角色资料 is 角色工作台, 玩家统计 moved to 运营 and 测试对话 now follows 消耗表.
  assert.deepEqual(labels(access([], { owner: true })), [
    '总览',
    '角色工作台',
    // 预演测试 is not a nav item any more (this access has no cast client, so no 关系与故事 either).
    '共创收件箱',
    '邀请与额度',
    '积分发放',
    // 玩家统计 left the nav (总览 has it).
    '消耗表',
    '测试对话',
    '系统状态',
    '管理员与权限',
  ]);
  assert.deepEqual(labels(access([])), ['总览'], '总览 is for everyone who can log in');
  assert.deepEqual(labels(access(['points.grant'])), ['总览', '积分发放']);
  assert.deepEqual(labels(access(['system.read'])), ['总览', '系统状态']);
  // the 'stats' page no longer exists (it redirects to 总览), so it is not asked about here.
  assert.equal(canSeePage('costs', access(['points.grant', 'system.read'])), false);
  assert.equal(canSeePage('points', access(['system.read'])), false);
  assert.equal(canSeePage('system', access(['points.grant'])), false);
  assert.equal(
    canSeePage('overview', access([], { system: false })),
    false,
    'a page without the client has none of them',
  );
  assert.equal(firstAllowedPage(access(['invites.read'])), 'overview');
  assert.deepEqual(
    navTree().map((g) => g.label),
    ['', '角色', '玩家', '运营', '系统'],
  );
  assert.deepEqual(
    navTree()
      .flatMap((g) => g.items.map((i) => i.page))
      .filter((page) => page === ('ops' as string)),
    [],
    '运营数据 is not in the nav',
  );
});

test('系统状态 清理: each failing principal shows phase / sub / errorName / messageShape and the count, without any id', async (t) => {
  const f = mountSystem(t, status());
  await f.api.load();
  const cells = f.node.querySelectorAll('td').map((td) => td.textContent);
  const start = cells.indexOf('clearDatabase');
  // the table column sits after sub; '—' when the failure names none, the full name otherwise (the hover bubble's
  // text is part of the cell, which is how the keyboard and a screen reader get the name past the ellipsis).
  assert.deepEqual(cells.slice(start, start + 6), [
    'clearDatabase',
    'audit_source',
    '—',
    'Error',
    'not <tok>: <tok>',
    '3 次',
  ]);
  const named = cells.indexOf('clearDatabase', start + 1);
  assert.deepEqual(cells.slice(named, named + 6), [
    'clearDatabase',
    'audit_source',
    'web_character_association_version_history_entries_v2web_character_association_version_history_entries_v2',
    'DetailedError',
    'WEB_RETENTION_UNEXPECTED_WORLD_DATA',
    '62 次',
  ]);
  const none = mountSystem(
    t,
    status({
      retention: {
        failing: 0,
        oldestAgeBucket: null,
        lastSuccessAt: null,
        purging: 0,
        oldestPurgingMinutes: null,
        failures: [],
      },
    }),
  );
  await none.api.load();
  assert.ok(!none.node.textContent.includes('messageShape'), 'no failure table when nothing is failing');
});

test("66b 系统状态 清理: 无法清除 is counted and marked per row, the last 完整性检查 is shown; both actions are the owner's", async (t) => {
  const shown = status({
    retention: {
      failing: 0,
      held: 1,
      oldestAgeBucket: '>30d',
      lastSuccessAt: null,
      purging: 1,
      oldestPurgingMinutes: 9,
      failures: [
        {
          code: 'WEB_RETENTION_FAILED',
          phase: 'clearDatabase',
          sub: 'messages',
          errorName: 'Error',
          messageShape: 'boom <tok>',
          count: 1,
          held: true,
        },
      ],
    },
    integrity: {
      kind: 'deploy',
      version: 'abc123',
      checkedAt: NOW - 3_600_000,
      violations: 2,
      tables: [{ table: 'web_provider_attempts', rows: 2 }],
    },
  });
  const calls: unknown[][] = [];
  const f = mountSystem(
    t,
    shown,
    {},
    {
      integrityCheck: async (requestId) => {
        calls.push(['integrity', requestId]);
        return { kind: 'operator', version: 'abc123', checkedAt: NOW, violations: 0, tables: [] };
      },
      retryHeldPurges: async () => {
        calls.push(['retry']);
        return { released: 1 };
      },
    },
  );
  await f.api.load();
  const text = f.node.textContent;
  assert.match(text, /无法清除1 位/);
  assert.match(text, /部署时/);
  assert.match(text, /2 行（web_provider_attempts）/);
  const cells = f.node.querySelectorAll('td').map((td) => td.textContent);
  assert.ok(cells.includes('无法清除'), 'the held row is marked instead of a retry count');
  const check = f.node.querySelector('#system-integrity-check')!;
  const retry = f.node.querySelector('#system-retry-purge')!;
  assert.ok(check && retry);
  check.dispatchEvent({ type: 'click' } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  f.node.querySelector('#system-retry-purge')!.dispatchEvent({ type: 'click' } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, [['integrity', 'request-1'], ['retry']]);
  assert.ok(f.confirms.some((c) => c.title === '确认完整性检查'));
  assert.ok(f.confirms.some((c) => c.title === '确认重试清除'));
  // never an id, an email or a version string other than the commit on this card
  assert.ok(!/@|principal-/.test(text));

  const reader = mountSystem(
    t,
    shown,
    { owner: false },
    { integrityCheck: async () => assert.fail(), retryHeldPurges: async () => assert.fail() },
  );
  await reader.api.load();
  assert.equal(
    reader.node.querySelector('#system-integrity-check'),
    null,
    'system.read sees the result, not the buttons',
  );
  assert.equal(reader.node.querySelector('#system-retry-purge'), null);
  assert.match(reader.node.textContent, /无法清除1 位/);
});

test('系统状态: the last 7 days of reply ends and the 失败回复诊断 show sentences, counts and C-labels, with the code only on hover, and no identity', async (t) => {
  const row = (over: Partial<FailedRepliesView['rows'][number]>): FailedRepliesView['rows'][number] => ({
    conversation: 'C1',
    status: 'failed',
    createdAt: NOW - 3 * 3_600_000,
    deadlineAt: NOW - 3 * 3_600_000 + 300_000,
    endedAt: NOW - 3 * 3_600_000 + 60_000,
    endedAtKind: 'estimated',
    endCode: null,
    endStage: null,
    endDetail: null,
    endHttpStatus: null,
    endErrorType: '',
    lastStage: 'queue',
    quota: 'released',
    queueMs: 60_000,
    runMs: 0,
    guardRefused: null,
    openAtAdmission: 1,
    queuedAtAdmission: 0,
    chosenModel: null,
    writer: null,
    lengthBucket: '80-199',
    sincePreviousMs: null,
    attempts: [],
    ...over,
  });
  const failed: FailedRepliesView = {
    days: 30,
    truncated: false,
    rows: [
      row({}),
      row({
        endCode: 'DISPATCH_REFUSED',
        endStage: 'dispatch',
        endDetail: 'WEB_V7_MEMORY_SOURCE_UNTRUSTED',
        endedAtKind: 'recorded',
        sincePreviousMs: 180_000,
      }),
    ],
    conversations: [
      {
        conversation: 'C1',
        failed: 2,
        published: 0,
        firstAt: NOW - 3 * 3_600_000,
        lastAt: NOW - 3 * 3_600_000 + 180_000,
        lengthBucket: '80-199',
        codes: [
          { code: 'DISPATCH_REFUSED', n: 1 },
          { code: null, n: 1 },
        ],
        lastStages: [{ stage: 'queue', n: 2 }],
        maxOpenAtAdmission: 1,
        longestRun: 2,
      },
    ],
  };
  const groupTurns = (n: number) => ({
    turns: 11 * n,
    oneReply: 4 * n,
    twoReplies: 3 * n,
    threeOrMoreReplies: 2 * n,
    cutSafety: n,
    cutSuperseded: 5 * n,
    failed: 6 * n,
    skipped: 7 * n,
    unknown: 8 * n,
    groupPoints: 9 * n,
    privatePoints: 10 * n,
  });
  const ends: SystemReplyEnds = {
    days: [{ day: '2026-10-22', failed: 12345, cancelled: 2, batchRefused: 1, breakerOpen: 0, alarmNoProgress: 3 }],
    top: [{ kind: 'failed', code: 'QUEUE_LANE_BUSY', stage: 'queue', n: 7, avgRunMs: 0 }],
    events: [{ kind: 'alarm_no_progress', code: 'retention', n: 3, maxMs: 600_000 }],
    groups: { today: groupTurns(1), last24h: groupTurns(1000) },
  };
  const f = mountSystem(t, status(), {}, { replyEnds: async () => ends, failedReplies: async () => failed });
  await f.api.load();
  const text = f.node.textContent;
  for (const wanted of [
    '回复结束（最近 7 天）',
    '12,345',
    '玩家还有别的回复占着位置',
    '排队',
    '失败回复诊断',
    'C1',
    '没有记录（早于记录功能）',
    // the 群聊 table: a label (its hover beside it), today, the last 24 hours
    '项目今天（UTC）最近 24 小时群聊轮数',
    '1111,000',
    '2 条回复的轮33,000',
    '3 条及以上的轮22,000',
  ])
    assert.ok(text.includes(wanted), `missing: ${wanted}`);
  assert.doesNotMatch(text, /@|principal|玩家编号/, 'no identity');
  // A code is never the words of a line: its sentence comes first, the code is only the hover and 复制代码.
  assert.ok(text.includes('玩家还有别的回复占着位置，这条一直排队，超时作废。代码：QUEUE_LANE_BUSY 复制代码'));
  assert.ok(
    text.includes('具体原因的代码在悬停里，可复制。代码：WEB_V7_MEMORY_SOURCE_UNTRUSTED 复制代码'),
    'the refusal that kept a reply from starting is on its row, as hover and 复制代码',
  );
});

/** An IntersectionObserver a test drives: `show(true)` is 技术指标 coming on screen, `show(true, host)` the section of that class. */
function fakeObserver(t: test.TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  type Report = (entries: { isIntersecting: boolean }[]) => void;
  const observed: { target: FakeElement; report: Report }[] = [];
  class Observer {
    report: Report;
    constructor(callback: Report) {
      this.report = callback;
    }
    observe(target: FakeElement) {
      observed.push({ target, report: this.report });
    }
  }
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: Observer });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'IntersectionObserver', original);
    else Reflect.deleteProperty(globalThis, 'IntersectionObserver');
  });
  return async (isIntersecting: boolean, host = 'system-metrics') => {
    const found = observed.filter(({ target }) => target.className.split(' ').includes(host));
    assert.equal(found.length, 1, `one observer on .${host}`);
    found[0]!.report([{ isIntersecting }]);
    await new Promise((resolve) => setImmediate(resolve));
  };
}

test('系统状态 技术指标: asked for when it comes on screen, and by a reload only while it stays there', async (t) => {
  const show = fakeObserver(t);
  const asked: number[] = [];
  const f = mountSystem(
    t,
    status(),
    {},
    {
      loadMetrics: async (days) => {
        asked.push(days);
        return metricsDays;
      },
    },
  );
  const table = () => f.node.querySelector('.ops-grid') as FakeElement;
  await show(false);
  await f.api.load();
  await f.api.load();
  assert.deepEqual(asked, [], 'off screen: neither the page nor its reload asks');
  assert.equal(table().hidden, true, 'and the page does not say there is no data');
  await show(true);
  assert.deepEqual(asked, [14]);
  assert.equal(table().hidden, false);
  assert.ok(f.node.textContent.includes('2026-10-21'));
  await f.api.load();
  assert.deepEqual(asked, [14, 14], 'on screen: a reload asks again');
  await show(false);
  await show(true);
  assert.deepEqual(asked, [14, 14], 'back between two reloads: the rows it has are enough');
  await show(false);
  await f.api.load();
  assert.deepEqual(asked, [14, 14], 'off screen again: the reload leaves it out');
  await show(true);
  assert.deepEqual(asked, [14, 14, 14], 'and coming back brings it up to date');
});

test('系统状态 技术指标: a range asks for its own days without reloading the page, a reload keeps it, and a failed read is tried again', async (t) => {
  const show = fakeObserver(t);
  const asked: number[] = [];
  let fail = true;
  const f = mountSystem(
    t,
    status(),
    {},
    {
      loadMetrics: async (days) => {
        asked.push(days);
        if (fail) throw new Error('offline');
        return metricsDays;
      },
    },
  );
  await f.api.load();
  await show(true);
  assert.deepEqual(asked, [14]);
  assert.equal((f.node.querySelector('.ops-grid') as FakeElement).hidden, true, 'a failed read shows no empty table');
  fail = false;
  await f.api.load();
  assert.deepEqual(asked, [14, 14]);
  const loads = f.loads();
  f.node
    .querySelectorAll('.system-metrics [aria-label="范围"] button')
    .find((b) => b.textContent === '31天')!
    .click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(asked, [14, 14, 31]);
  assert.equal(f.loads(), loads, 'the status is not read again');
  await f.api.load();
  assert.deepEqual(asked, [14, 14, 31, 31]);
});

const noEnds: SystemReplyEnds = { days: [], top: [], events: [], groups: null };
const noFailures: FailedRepliesView = { days: 30, truncated: false, rows: [], conversations: [] };

test('系统状态 回复结束 and 失败回复诊断: each is asked for on its own when it comes on screen, and by a reload only while it stays there', async (t) => {
  const show = fakeObserver(t);
  const asked = { ends: 0, failed: 0, metrics: 0, unknown: 0 };
  const f = mountSystem(
    t,
    status(),
    {},
    {
      replyEnds: async () => {
        asked.ends++;
        return noEnds;
      },
      failedReplies: async () => {
        asked.failed++;
        return noFailures;
      },
      loadMetrics: async () => {
        asked.metrics++;
        return metricsDays;
      },
      unknownCalls: {
        load: async () => {
          asked.unknown++;
          return { calls: [], other: { embed: 0 }, resolved: 0 };
        },
        resolve: async () => assert.fail(),
      },
    },
  );
  await f.api.load();
  await f.api.load();
  assert.deepEqual(
    asked,
    { ends: 0, failed: 0, metrics: 0, unknown: 2 },
    'off screen: only 未确认的调用 comes with a reload',
  );
  for (const [host, title, name] of [
    ['sys-reply-ends', '回复结束（最近 7 天）', 'ends'],
    ['sys-failed-replies', '失败回复诊断', 'failed'],
  ] as const) {
    const section = () => f.node.querySelector(`.${host}`) as FakeElement;
    assert.equal(section().querySelector('h3')!.textContent, title, 'the section is on the page by its heading');
    assert.doesNotMatch(section().textContent, /没有记录|没有失败的回复/, 'and does not say there is no data');
    const others = { ...asked };
    await show(true, host);
    assert.equal(asked[name], 1);
    assert.match(section().textContent, /没有记录|没有失败的回复/);
    assert.equal(section().querySelectorAll('h3').length, 1);
    await f.api.load();
    assert.equal(asked[name], 2, 'on screen: a reload asks again');
    await show(false, host);
    await show(true, host);
    assert.equal(asked[name], 2, 'back between two reloads: the rows it has are enough');
    await show(false, host);
    await f.api.load();
    assert.equal(asked[name], 2, 'off screen again: the reload leaves it out');
    assert.deepEqual({ ...asked, unknown: 0 }, { ...others, [name]: 2, unknown: 0 }, 'no other section was asked for');
  }
});

test('系统状态 回复结束: a failed read is tried again, a server without the record has no such section, and signing out empties it', async (t) => {
  const show = fakeObserver(t);
  const answers: (SystemReplyEnds | Error | null)[] = [new Error('offline'), noEnds, null, noEnds];
  let asked = 0;
  const f = mountSystem(
    t,
    status(),
    {},
    {
      replyEnds: async () => {
        const answer = answers[asked++]!;
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  );
  const section = () => f.node.querySelector('.sys-reply-ends') as FakeElement | null;
  await f.api.load();
  await show(true, 'sys-reply-ends');
  assert.equal(asked, 1);
  assert.doesNotMatch(section()!.textContent, /没有记录/, 'a failed read shows no empty table');
  await f.api.load();
  assert.equal(asked, 2);
  assert.match(section()!.textContent, /没有记录/);
  await f.api.load();
  assert.equal(asked, 3);
  assert.equal(section(), null, 'no record is kept there: no section');
  await show(false, 'sys-reply-ends');
  await f.api.load();
  assert.equal(section(), null, 'and a reload does not bring its heading back');
  f.api.clear();
  await f.api.load();
  assert.equal(section()!.textContent, '回复结束（最近 7 天）', 'after signing in again: asked afresh, nothing kept');
});

test('系统状态: a reload ends only when a section already asked for on screen has its rows, so a link to a lower section lands there', async (t) => {
  const show = fakeObserver(t);
  let answerStatus = () => {};
  let answerEnds = () => {};
  const f = mountSystem(
    t,
    status(),
    {},
    {
      load: () => new Promise((resolve) => (answerStatus = () => resolve(status()))),
      replyEnds: () => new Promise((resolve) => (answerEnds = () => resolve(noEnds))),
    },
  );
  let done = false;
  const loading = f.api.load().then(() => (done = true));
  await show(true, 'sys-reply-ends');
  answerStatus();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false, 'its answer is still on the way');
  answerEnds();
  await loading;
  assert.match(f.node.querySelector('.sys-reply-ends')!.textContent, /没有记录/);
});

test('系统状态: the section a link revealed keeps its place while sections above it get their rows, until the administrator scrolls', async (t) => {
  const show = fakeObserver(t);
  const scrollY = Object.getOwnPropertyDescriptor(globalThis, 'scrollY');
  const scrolledTo = (value: number) =>
    Object.defineProperty(globalThis, 'scrollY', { configurable: true, value, writable: true });
  t.after(() => {
    if (scrollY) Object.defineProperty(globalThis, 'scrollY', scrollY);
    else Reflect.deleteProperty(globalThis, 'scrollY');
  });
  const f = mountSystem(t, status(), {}, { replyEnds: async () => noEnds, failedReplies: async () => noFailures });
  await f.api.load();
  scrolledTo(700);
  let landings = 0;
  const cleanup = f.node.querySelector('[data-section="cleanup"]') as unknown as { scrollIntoView: () => void };
  cleanup.scrollIntoView = () => landings++;
  f.api.reveal('cleanup');
  assert.equal(landings, 1);
  await show(true, 'sys-failed-replies');
  assert.equal(landings, 2, 'its rows arrived above the revealed section: brought back');
  scrolledTo(300);
  await show(true, 'sys-reply-ends');
  assert.equal(landings, 2, 'the administrator scrolled: the page is left where they put it');
});

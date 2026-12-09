import type {
  BudgetTopUpResult,
  RenewPricesResult,
  SystemBudgetRow,
  SystemPriceRow,
} from '../../../../../packages/contracts/web-system.ts';
import { BUDGET_TOPUP_LIMITS } from '../../../../../packages/contracts/web-system.ts';
import type { StageLatencyDay, SystemStatusView } from '../../services/account-admin-api.ts';
import { h } from '../cocreation/h.ts';
import { opsView } from './ops-view.ts';
import { PROVIDER_LABELS, ageText, dateText, dateTimeText, dollars, providerName } from './system-format.ts';
import { exactCount, hoverValue } from './ui/hover-value.ts';
import { errorLine, sentenceOf } from './ui/error-line.ts';
import { priceCell } from './ui/price-format.ts';
import type { ConfirmInPlace } from './ui/inline-confirm.ts';
import { keyValuePanel } from './ui/key-value-panel.ts';
import { statusBadge } from './ui/status-badge.ts';
import { pageHead } from './ui/page-head.ts';
import { selectField, textField, type MakeExport } from './export/export-dialog.ts';
import { modelField, writerField } from './export/export-fields.ts';
import { CALL_SHEETS } from './export/export-sheets.ts';
import { unknownCallsPanel } from './unknown-calls-panel.ts';

const onOff = (value: boolean) => statusBadge(value ? '开' : '关', value ? 'ok' : 'neutral');
const yesNo = (value: boolean) => statusBadge(value ? '有' : '无', value ? 'ok' : 'neutral');
const KIND_LABELS = { webProvider: '供应商调用', external: '外部调用', embed: '记忆向量化' } as const;
const BUCKETS = { '<1d': '不到 1 天', '1-7d': '1–7 天', '7-30d': '7–30 天', '>30d': '超过 30 天' } as const;

/** A value meant for a developer (a step, an error type): kept as it is, in the mono style. */
const dev = (text: string) => h('span', { class: 'admin-dev is-mono', text });
const STAGES = { draft: '草稿', review: '审核', speech: '语音' } as const;
/**
 * Admin audit (R4): the provider as the console names it, the model as it is, the stage as a word (草稿 / 审核 / 语音, as on 消耗表);
 * the raw names are on hover.
 */
const priceLabel = (row: { provider: string; model: string; phase: string }) =>
  hoverValue(
    h('span', {
      class: 'admin-dev is-mono',
      text: `${providerName(row.provider)} / ${row.model} / ${STAGES[row.phase as keyof typeof STAGES] ?? row.phase}`,
    }),
    `${row.provider} / ${row.model} / ${row.phase}`,
  );
/** A short label (2–6 characters) with its full meaning as a hover tip (admin audit S2). */
const tipLabel = (label: string, tip: string) => hoverValue(h('span', { class: 'sys-kv-label', text: label }), tip);
/** The words of the 预算充值 confirmation: provider, amount and what will remain. */
const topUpMessage = (row: SystemBudgetRow, amount: number) =>
  `向 ${PROVIDER_LABELS[row.provider]} 的预算增加 $${amount}。充值后剩余 ${dollars((row.remainingMicros ?? 0) + amount * 1_000_000)}。`;

/**
 * 系统 → 系统状态. One server call (`load`); read-only for the owner and for administrators holding system.read. The two buttons
 * (续期价格, 预算充值) exist for the owner only, and the server refuses everyone else whatever this page shows. Counts, times and
 * prices only: no id, email, nickname or content is ever on this page.
 */
export function systemView(
  root: HTMLElement,
  deps: {
    load: () => Promise<SystemStatusView>;
    renewPrices: (requestId: string) => Promise<RenewPricesResult>;
    topUp: (input: { requestId: string; provider: 'deepseek' | 'fish'; dollars: number }) => Promise<BudgetTopUpResult>;
    /** Part 54: 未确认的调用 (absent where the server has no such page). */
    unknownCalls?:
      | {
          load: Parameters<typeof unknownCallsPanel>[0]['load'];
          resolve: Parameters<typeof unknownCallsPanel>[0]['resolve'];
        }
      | undefined;
    isOwner: () => boolean;
    /** Part 57: the page's 导出 button (without it there is none). */
    makeExport?: MakeExport;
    run: (work: () => Promise<void>) => Promise<void>;
    /** 续期 and 预算充值 confirm in place, inside the host they are given (no dialog). */
    confirm: ConfirmInPlace;
    toast: (text: string) => void;
    newRequestId: () => string;
    disposed: () => boolean;
  },
) {
  let view: SystemStatusView | null = null;
  // An action whose outcome was never seen is retried under the same request id, so it can never apply twice.
  const pending = new Map<string, string>();
  const requestId = (key: string) => {
    const held = pending.get(key) ?? deps.newRequestId();
    pending.set(key, held);
    return held;
  };
  const unknownPanel = deps.unknownCalls
    ? unknownCallsPanel({
        load: deps.unknownCalls.load,
        resolve: deps.unknownCalls.resolve,
        isOwner: deps.isOwner,
        run: deps.run,
        confirm: deps.confirm,
        toast: deps.toast,
        newRequestId: deps.newRequestId,
        disposed: deps.disposed,
        embedded: true,
      })
    : null;
  const sections = h('div', { class: 'system-sections' });
  const result = h('div', { class: 'system-result', attrs: { role: 'status' } });
  const metricsHost = h('div', { class: 'system-metrics' });
  const metrics = opsView(metricsHost, {
    title: '技术指标',
    // The numbers come with the one status call; changing the range or pressing 刷新 asks for that call again.
    load: async (days) => {
      await refresh();
      return (view?.metrics ?? []).slice(0, days);
    },
    run: (work) => deps.run(work),
    disposed: deps.disposed,
  });
  // The overall verdict sits in the header: green, or the same one-line summary 总览 shows.
  const overall = h('p', { class: 'ov-status sys-overall', attrs: { role: 'status' } });
  // Part 57: 导出. The call records and the failed replies are the owner's; the share-link counts are the page's own.
  const exportButton = deps.makeExport?.(() => [
    ...(deps.isOwner()
      ? ([
          {
            id: 'calls',
            label: '调用记录',
            kind: 'calls',
            range: 'dates',
            sheets: CALL_SHEETS,
            fields: [
              selectField(
                '状态',
                [
                  { value: '', label: '全部' },
                  { value: 'unknown', label: '结果未确认' },
                  { value: 'sent', label: '已发出' },
                  { value: 'known', label: '已确认' },
                  { value: 'not_sent', label: '未发出' },
                ],
                'state',
                '结果未确认的调用也在最后一张表里。',
              ),
              textField('供应商', 'provider', {
                placeholder: 'deepseek',
                oneLine: 'name',
                tip: '只导出这个供应商的调用（不填就是全部）。',
              }),
            ],
            tip: '模型调用、外部调用、向量调用，以及结果未确认的调用',
          },
          {
            id: 'failures',
            label: '失败的回复',
            kind: 'failures',
            range: 'dates',
            fields: [writerField, modelField],
          },
        ] as const)
      : []),
    { id: 'shares', label: '分享链接', kind: 'shares', range: 'none' },
  ]);
  root.replaceChildren(pageHead('系统状态', overall, exportButton), sections, result);
  /** Sections laid out in a row: `top` is the three-up row with the version card, `pair` two side by side, `wide` one full row. */
  const row = (kind: 'top' | 'pair' | 'wide', ...children: (Node | null)[]) =>
    h('div', { class: `sys-row sys-${kind}` }, ...children);

  const section = (title: string, ...children: (Node | null)[]) =>
    h('section', { class: 'system-section' }, h('h3', { text: title }), ...children);
  const table = (headers: string[], rows: (Node | string)[][], caption: string, marked: boolean[] = []) =>
    h(
      'div',
      { class: 'admin-table-region' },
      h(
        'div',
        { class: 'admin-table-wrap' },
        h(
          'table',
          { class: 'admin-table', attrs: { 'aria-label': caption } },
          h('caption', { text: caption }),
          h('thead', {}, h('tr', {}, ...headers.map((label) => h('th', { text: label, attrs: { scope: 'col' } })))),
          h(
            'tbody',
            {},
            ...rows.map((cells, index) =>
              h(
                'tr',
                marked[index] ? { attrs: { 'data-expiring': 'true' } } : {},
                ...cells.map((cell) => h('td', {}, cell)),
              ),
            ),
          ),
        ),
      ),
    );

  const priceSection = (v: SystemStatusView) => {
    const renew = h('button', { class: 'sys-renew', text: '续期价格', attrs: { type: 'button', id: 'system-renew' } });
    const renewHost = h('div', { class: 'sys-confirm' });
    renew.addEventListener(
      'click',
      () =>
        void deps.run(async () => {
          const due = v.prices.filter((row) => row.expiring).length;
          const ok = await deps.confirm(
            {
              title: '确认续期价格',
              message: `将运行与运维人员命令行里相同的续期：现有 ${due} 项价格在 60 天内到期或已过期，会各追加一条新的 90 天价格；其余保持不变。重复点击不会产生重复价格。`,
              confirmLabel: '确认续期',
            },
            renewHost,
          );
          if (!ok || deps.disposed()) return;
          const renewed = await deps.renewPrices(requestId('renew'));
          pending.delete('renew');
          showRenewal(renewed);
          deps.toast('价格已续期');
          await refresh();
        }),
    );
    return section(
      '价格',
      table(
        ['供应商 / 模型 / 阶段', '价格', '版本', '到期（UTC）', '状态'],
        v.prices.map((row) => [
          priceLabel(row),
          priceCell(row.upperMicrosPerUnit, row.unit, `版本 v${row.version}`),
          `v${row.version}`,
          dateText(row.validUntil),
          row.state === 'expired'
            ? statusBadge('已过期', 'danger')
            : row.expiring
              ? statusBadge(`${row.daysLeft} 天后到期`, 'warn')
              : statusBadge('有效', 'ok'),
        ]),
        '价格',
        v.prices.map((row) => row.expiring),
      ),
      deps.isOwner() ? renew : null,
      deps.isOwner() ? renewHost : null,
    );
  };
  const showRenewal = (renewal: RenewPricesResult) =>
    result.replaceChildren(
      h('strong', { text: '续期结果' }),
      table(
        ['供应商 / 模型 / 阶段', '结果', '价格', '版本', '到期（UTC）'],
        renewal.rows.map((row) => [
          priceLabel(row),
          row.result === 'renewed' ? '已续期' : row.result === 'not-due' ? '未到期' : '已存在',
          priceCell(
            row.upperMicrosPerUnit,
            view?.prices.find((p) => p.provider === row.provider && p.model === row.model && p.phase === row.phase)
              ?.unit ?? 'token',
          ),
          `v${row.version}`,
          dateText(row.validUntil),
        ]),
        '续期结果',
      ),
    );

  const budgetSection = (v: SystemStatusView) => {
    if (!v.budget.available)
      return section(
        '预算',
        h(
          'p',
          { class: 'admin-hint' },
          errorLine(v.budget.error, { sentence: sentenceOf(v.budget.error, '暂时读不到预算服务。') }),
        ),
      );
    const rows = v.budget.rows;
    return section(
      '预算',
      ...rows.map((row) => {
        const limited = row.policy !== 'unlimited' && row.remainingMicros !== null;
        const cap = row.spentMicros + row.heldMicros + (row.remainingMicros ?? 0);
        const share = (value: number) => `${cap > 0 ? Math.min(100, (value / cap) * 100).toFixed(1) : 0}%`;
        const used = h('i', { class: 'is-used' });
        const held = h('i', { class: 'is-held' });
        const bar = h('span', { class: 'sys-bar' }, used, held);
        if (limited) {
          used.style?.setProperty('--w', share(row.spentMicros));
          held.style?.setProperty('--w', share(row.heldMicros));
          hoverValue(
            bar,
            `已用 ${dollars(row.spentMicros)} · 占用中 ${dollars(row.heldMicros)} · 剩余 ${dollars(row.remainingMicros!)}`,
          );
        }
        return h(
          'div',
          { class: 'sys-budget' },
          h(
            'span',
            { class: 'sys-budget-line' },
            h('span', { text: PROVIDER_LABELS[row.provider] }),
            limited
              ? h(
                  'span',
                  { class: 'sys-budget-left' },
                  '剩余 ',
                  h('b', { text: dollars(row.remainingMicros!) }),
                  ` / ${dollars(cap)}`,
                )
              : statusBadge('不限额', 'info'),
          ),
          limited ? bar : null,
          limited
            ? h('span', {
                class: 'sys-budget-used',
                text: `已用 ${dollars(row.spentMicros)} · 占用中 ${dollars(row.heldMicros)}`,
              })
            : null,
          limited && deps.isOwner() ? topUpControls(row) : null,
        );
      }),
      topUpHost,
    );
  };
  const topUpHost = h('div', { class: 'sys-confirm' });
  const topUpControls = (row: SystemBudgetRow) => {
    const amount = h('input', {
      attrs: {
        type: 'number',
        inputmode: 'numeric',
        min: String(BUDGET_TOPUP_LIMITS.minDollars),
        max: String(BUDGET_TOPUP_LIMITS.maxDollars),
        step: '1',
        value: '5',
        'aria-label': `${PROVIDER_LABELS[row.provider]} 充值金额（美元，1–50）`,
        'data-provider': row.provider,
      },
    });
    const go = h('button', { text: '预算充值', attrs: { type: 'button', 'data-provider': row.provider } });
    go.addEventListener(
      'click',
      () =>
        void deps.run(async () => {
          const dollarsValue = Number(amount.value);
          if (
            !Number.isSafeInteger(dollarsValue) ||
            dollarsValue < BUDGET_TOPUP_LIMITS.minDollars ||
            dollarsValue > BUDGET_TOPUP_LIMITS.maxDollars
          ) {
            deps.toast(`充值金额需要是 $${BUDGET_TOPUP_LIMITS.minDollars}–$${BUDGET_TOPUP_LIMITS.maxDollars} 的整数。`);
            return;
          }
          const ok = await deps.confirm(
            { title: '确认预算充值', message: topUpMessage(row, dollarsValue), confirmLabel: '确认充值' },
            topUpHost,
          );
          if (!ok || deps.disposed()) return;
          const key = `topup:${row.provider}:${dollarsValue}`;
          const done = await deps.topUp({ requestId: requestId(key), provider: row.provider, dollars: dollarsValue });
          pending.delete(key);
          result.replaceChildren(
            h('strong', { text: '充值结果' }),
            h('p', {
              text: `${PROVIDER_LABELS[row.provider]}：已增加 $${dollarsValue}，额度 ${dollars(done.allowanceMicros)}，剩余 ${dollars(done.remainingMicros)}。`,
            }),
          );
          deps.toast('预算已充值');
          await refresh();
        }),
    );
    return h('span', { class: 'system-topup' }, amount, go);
  };

  /** Scrolls to a section of this page (the header's items link to the card they come from). */
  const goTo = (name: string) =>
    (sections.querySelector?.(`[data-section="${name}"]`) as HTMLElement | null)?.scrollIntoView?.({
      block: 'start',
      behavior: 'smooth',
    });
  function paint(v: SystemStatusView) {
    const flags = v.flags;
    // Admin audit (R2, S4): the header is the worst state of the cards, an unreadable budget and expired prices included; each item
    // links to its card. The build stays out of it (its card says match or mismatch itself).
    const expired = v.prices.filter((row) => row.state === 'expired').length;
    // the header agrees with the 清理 card below it: either count of failing players makes it an item
    const failing = Math.max(v.warnings.retentionFailing, v.retention?.failing ?? 0);
    const issues: Array<{ text: string; tone: 'warn' | 'danger'; section: string }> = [
      ...(!v.budget.available ? [{ text: '暂时读不到预算服务', tone: 'danger' as const, section: 'budget' }] : []),
      ...(failing > 0
        ? [
            {
              text: `${exactCount(failing)} 位玩家的清理失败`,
              tone: 'danger' as const,
              section: 'cleanup',
            },
          ]
        : []),
      ...(expired > 0
        ? [{ text: `${exactCount(expired)} 项价格已过期`, tone: 'danger' as const, section: 'prices' }]
        : []),
      ...(v.warnings.priceExpiring - expired > 0
        ? [
            {
              text: `${exactCount(v.warnings.priceExpiring - expired)} 项价格即将到期`,
              tone: 'warn' as const,
              section: 'prices',
            },
          ]
        : []),
      ...(v.warnings.unknownNew > 0
        ? [
            {
              text: `近 24 小时新增 ${exactCount(v.warnings.unknownNew)} 次结果未确认的调用`,
              tone: 'warn' as const,
              section: 'unknown',
            },
          ]
        : []),
    ];
    const worst = issues.some((i) => i.tone === 'danger') ? 'danger' : issues.length ? 'warn' : 'ok';
    overall.setAttribute('data-tone', worst);
    overall.replaceChildren(
      statusBadge(issues.length ? `${issues.length} 项需要处理` : '全部正常', worst),
      ...issues.flatMap((issue, i) => {
        const link = h('button', {
          class: `sys-issue is-${issue.tone}`,
          text: issue.text,
          attrs: { type: 'button', 'data-target': issue.section },
        });
        link.addEventListener('click', () => goTo(issue.section));
        return [i === 0 ? ' ' : ' · ', link];
      }),
    );
    // The owner accepts every deploy on this card: the build, the migration steps and whether they match, the database version.
    const version = section(
      '运行版本',
      keyValuePanel([
        ['构建提交', v.version.commit === 'unbuilt' ? '未标记（本地构建）' : v.version.commit],
        [
          '迁移',
          h(
            'span',
            {},
            `${v.version.migrationSteps} 步 `,
            v.version.matches === null
              ? statusBadge('无法核对', 'neutral')
              : v.version.matches
                ? hoverValue(statusBadge('与预期一致', 'ok'), 'matches: true')
                : hoverValue(statusBadge('与预期不一致', 'danger'), 'matches: false'),
          ),
        ],
        ['数据库版本', v.version.schemaVersion === null ? null : String(v.version.schemaVersion)],
      ]),
    );
    // Admin audit (S3): 运行版本 is a quiet footer (needed when reporting a problem; it should not shout).
    version.classList.add('sys-version', 'sys-foot');
    // Admin audit (S1, R3): 结果未知的调用 is ONE section: the counts by kind on its head (the oldest age on hover), the calls to check
    // under them (the 未确认的调用 table, scrolling in its card).
    const unknownCounts = h(
      'div',
      { class: 'sys-unknown-counts' },
      ...v.unknown.map((kind) =>
        hoverValue(
          h(
            'span',
            { class: `sys-count${kind.count > 0 ? ' is-warn' : ''}`, attrs: { 'data-kind': kind.kind } },
            `${KIND_LABELS[kind.kind]} `,
            h('b', { text: exactCount(kind.count) }),
          ),
          kind.count > 0
            ? `最早的已过 ${ageText(kind.oldestAgeMs)}${kind.kind === 'embed' ? ' · 记忆向量化不在这里核对' : ''}`
            : '没有',
        ),
      ),
    );
    // The heading's own text stays the heading; what it means is its hover (a title).
    const unknownHead = h('h3', {
      text: '结果未知的调用',
      attrs: { title: '调用已发出，但没有收到明确结果。这类调用不会重发，预留的额度也不会释放。' },
    });
    const unknown = h(
      'section',
      { class: 'system-section sys-unknown', attrs: { 'data-section': 'unknown' } },
      h('div', { class: 'sys-section-head' }, unknownHead, unknownCounts),
      unknownPanel ? unknownPanel.element : null,
    );
    const security = section(
      '安全',
      keyValuePanel([
        [tipLabel('人机验证', 'Turnstile'), onOff(v.security.turnstile)],
        [
          tipLabel('未通过', '人机验证没有通过的次数：今天未通过（UTC）· 最近 7 天未通过'),
          `今天 ${exactCount(v.security.failuresToday)} · 7 天 ${exactCount(v.security.failuresLast7Days)}`,
        ],
        [
          tipLabel('无法验证', '今天无法验证（Turnstile 服务不可达）· 最近 7 天无法验证'),
          `今天 ${exactCount(v.security.unavailableToday)} · 7 天 ${exactCount(v.security.unavailableLast7Days)}`,
        ],
        [
          tipLabel('限流表已满', '今天限流表已满、逐 IP 检查被放行（全站限流仍有效）'),
          exactCount(v.security.rateOverflowToday),
        ],
        [tipLabel('未登记拒绝', '未登记的拒绝码（按 400 回答，自启动起）'), exactCount(v.security.unknownRefusals)],
        // Part 45: shareable voice-card links, counts only (no token, id, nickname or content).
        ...(v.shares
          ? ([
              [
                tipLabel('小卡链接', '语音小卡链接：已创建 · 已打开 · 已过期 · 有效中'),
                `${exactCount(v.shares.created)} · ${exactCount(v.shares.opened)} · ${exactCount(v.shares.expired)} · ${exactCount(v.shares.active)}`,
              ],
            ] as Array<[Node, string]>)
          : []),
        // Part 63: BYOK, counts only (players per provider, replies sent text-only on the day's voice cap).
        ...(v.byok
          ? ([
              ...v.byok.playersByProvider.map((p) => [`自带 Key · ${p.label}`, `${exactCount(p.players)} 位`]),
              ['自带 Key · 语音上限（次/天）', exactCount(v.byok.voiceDailyCap)],
              ...v.byok.capHits.map((c) => [`语音上限 · ${c.day}`, exactCount(c.n)]),
            ] as Array<[string, string]>)
          : []),
      ]),
    );
    const cleanup = v.retention
      ? keyValuePanel([
          ['清理 · 上次成功', dateTimeText(v.retention.lastSuccessAt)],
          [
            '清理失败',
            v.retention.failing > 0
              ? statusBadge(`${exactCount(v.retention.failing)} 位`, 'danger')
              : statusBadge('0', 'ok'),
          ],
          ['最早一条已过', v.retention.oldestAgeBucket ? BUCKETS[v.retention.oldestAgeBucket] : '—'],
          ['正在清理', exactCount(v.retention.purging)],
        ])
      : h('p', { class: 'admin-hint', text: '这个环境没有提供清理状态。', attrs: { 'data-empty': 'true' } });
    const failures =
      v.retention && v.retention.failures.length > 0
        ? h(
            'div',
            { class: 'sys-failures' },
            table(
              ['阶段', '语句组', '数据表', '错误类型', '信息形状', '连续失败'],
              v.retention.failures.map((f) => [
                dev(f.phase),
                dev(f.sub),
                // Part 24h: the table (or check label) a WEB_RETENTION_UNEXPECTED_WORLD_DATA refusal names; absent for every other failure.
                f.table
                  ? hoverValue(
                      h(
                        'span',
                        { class: 'sys-table-cell' },
                        h('span', { class: 'sys-table-name admin-dev', text: f.table }),
                      ),
                      f.table,
                      true, // the failures table scrolls sideways inside its card: the bubble is placed in the viewport, never clipped
                    )
                  : h('span', { class: 'sys-table-none', text: '—' }),
                dev(f.errorName),
                dev(f.messageShape),
                `${exactCount(f.count)} 次`,
              ]),
              '清理失败明细（不含任何编号）',
            ),
          )
        : null;
    /** A switch as a pill: its plain name and state, the environment variable on hover. */
    const pill = (name: string, key: string, value: string, tone: 'on' | 'off' | 'plain') => {
      const node = h('span', { class: `sys-pill is-${tone}` }, h('i'), `${name} · ${value}`);
      return hoverValue(node, key);
    };
    const on = (value: boolean) => (value ? '开' : '关');
    const have = (value: boolean) => (value ? '有' : '无');
    const tone = (value: boolean) => (value ? 'on' : 'off') as 'on' | 'off';
    const switches = flags
      ? h(
          'div',
          { class: 'sys-flags' },
          pill('注册赠点', 'SIGNUP_BONUS_ENABLED', on(flags.signupBonus), tone(flags.signupBonus)),
          pill('玩家选模型', 'PLAYER_MODEL_CHOICE_ENABLED', on(flags.playerModelChoice), tone(flags.playerModelChoice)),
          pill(
            '可选文字模型',
            'PLAYER_TEXT_MODELS',
            flags.playerTextModels ? flags.playerTextModels.join('、') : '未启用',
            'plain',
          ),
          pill('语音模型', 'FISH_VOICE_MODEL', flags.fishVoiceModel, 'plain'),
          pill('测试对话', 'CHAT_REVIEW_ENABLED', on(flags.chatReview), tone(flags.chatReview)),
          pill('Turnstile', 'Turnstile', on(flags.turnstile), tone(flags.turnstile)),
          pill('告警', 'ALERTS', on(flags.alerts), tone(flags.alerts)),
          pill(
            '告警邮件绑定',
            'ALERT_MAIL_BINDING',
            have(flags.alertMailBindingPresent),
            tone(flags.alertMailBindingPresent),
          ),
          pill('告警收件人', 'ALERT_RECIPIENT', have(flags.alertRecipientSet), tone(flags.alertRecipientSet)),
        )
      : h('p', { class: 'admin-hint', text: '这个环境没有提供开关信息。', attrs: { 'data-empty': 'true' } });
    // What to do about a failing cleanup (the server retries every day by itself and has no retry button; the cause is the backend's)
    // is the heading's hover tip while it fails (Part 24b-7f: no explanatory line on the page).
    const cleanupCard = section('清理与开关', cleanup, failures, switches);
    if (failures) {
      const heading = cleanupCard.querySelector('h3');
      if (heading) {
        hoverValue(heading as HTMLElement, '系统每天会自动重试。连续失败说明需要修代码：把这张表交给开发。');
        // the tip keeps the class the 24b-6b checks find the sentence by
        heading.querySelector('.ad-tip')?.classList.add('sys-cleanup-note');
      }
    }
    cleanupCard.classList.add('sys-switches');
    cleanupCard.dataset.section = 'cleanup';
    const budget = budgetSection(v);
    budget.dataset.section = 'budget';
    const prices = priceSection(v);
    prices.dataset.section = 'prices';
    sections.replaceChildren(
      row('wide', unknown),
      row('pair', budget, security),
      row('wide', prices),
      row('wide', cleanupCard),
      row('wide', section('技术指标', metricsHost)),
      row('wide', version),
    );
    metrics.show(v.metrics.slice(0, 14) as StageLatencyDay[]);
  }

  async function refresh() {
    const next = await deps.load();
    if (deps.disposed()) return;
    view = next;
    paint(next);
    if (unknownPanel) await unknownPanel.load().catch(() => {});
  }
  return {
    load: refresh,
    /** Scrolls to one section (the 总览 warning's link goes to the cleanup one, whose failure table is then in view). */
    reveal(name: 'cleanup') {
      const target = sections.querySelector?.(`[data-section="${name}"]`) as HTMLElement | null;
      target?.scrollIntoView?.({ block: 'start', behavior: 'auto' });
    },
    clear() {
      view = null;
      pending.clear();
      sections.replaceChildren();
      result.replaceChildren();
      metrics.clear();
      unknownPanel?.clear();
    },
  };
}

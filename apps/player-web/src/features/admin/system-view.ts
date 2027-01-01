import type {
  BudgetTopUpResult,
  RenewPricesResult,
  SystemBudgetRow,
} from '../../../../../packages/contracts/web-system.ts';
import { BUDGET_TOPUP_LIMITS, type SystemIntegrity } from '../../../../../packages/contracts/web-system.ts';
import type { StageLatencyDay, SystemStatusView } from '../../services/account-admin-api.ts';
import { h } from '../cocreation/h.ts';
import { opsView } from './ops-view.ts';
import { warningLine } from './overview-view.ts';
import { PROVIDER_LABELS, ageText, dateText, dateTimeText, dollars, providerName } from './system-format.ts';
import { exactCount, hoverValue } from './ui/hover-value.ts';
import { copyCodeButton, sentenceOf } from './ui/error-line.ts';
import { priceCell } from './ui/price-format.ts';
import type { ConfirmInPlace } from './ui/inline-confirm.ts';
import { listRead } from './ui/list-read.ts';
import { keyValuePanel } from './ui/key-value-panel.ts';
import { statusBadge } from './ui/status-badge.ts';
import { pageHead } from './ui/page-head.ts';
import { selectField, textField, type MakeExport } from './export/export-dialog.ts';
import { modelField, writerField } from './export/export-fields.ts';
import { CALL_SHEETS } from './export/export-sheets.ts';
import { unknownCallsPanel } from './unknown-calls-panel.ts';
import { chatResetsSection, failedRepliesPanel, replyEndsPanel } from './reply-failures-panel.ts';

const onOff = (value: boolean) => statusBadge(value ? '开' : '关', value ? 'ok' : 'neutral');
const KIND_LABELS = { webProvider: '供应商调用', external: '外部调用', embed: '记忆向量化' } as const;
const BUCKETS = { '<1d': '不到 1 天', '1-7d': '1–7 天', '7-30d': '7–30 天', '>30d': '超过 30 天' } as const;

/** A value meant for a developer (a step, an error type): kept as it is, in the mono style. */
const dev = (text: string) => h('span', { class: 'admin-dev is-mono', text });
const STAGES: Record<string, string> = { draft: '草稿', review: '审核', speech: '语音' };
/** The provider and the stage in plain words (DeepSeek / 模型 / 草稿); the raw `provider / model / phase` is on hover. */
const priceLabel = (row: { provider: string; model: string; phase: string }) =>
  hoverValue(
    h('span', { text: `${providerName(row.provider)} / ${row.model} / ${STAGES[row.phase] ?? row.phase}` }),
    `${row.provider} / ${row.model} / ${row.phase}`,
  );
/** The words of the 预算充值 confirmation: provider, amount and what will remain. */
const topUpMessage = (row: SystemBudgetRow, amount: number) =>
  `向 ${PROVIDER_LABELS[row.provider]} 的预算增加 $${amount}。充值后剩余 ${dollars((row.remainingMicros ?? 0) + amount * 1_000_000)}。`;

/**
 * 系统 → 系统状态. One server call (`load`) with 未确认的调用 beside it, and one each for 回复结束, 失败回复诊断 and 技术指标 while that
 * section is on screen; read-only for the owner and for administrators holding system.read. The two buttons (续期价格, 预算充值) exist for the owner only, and the server refuses
 * everyone else whatever this page shows. Counts, times and prices only: no id, email, nickname or content is ever on this page.
 */
export function systemView(
  root: HTMLElement,
  deps: {
    load: () => Promise<SystemStatusView>;
    /** 技术指标, the newest `days` days. */
    loadMetrics: (days: number) => Promise<StageLatencyDay[]>;
    renewPrices: (requestId: string) => Promise<RenewPricesResult>;
    topUp: (input: { requestId: string; provider: 'deepseek' | 'fish'; dollars: number }) => Promise<BudgetTopUpResult>;
    /** Owner only: the full foreign-key check now, and 重试清除 of the guests held as 无法清除. */
    integrityCheck?: (requestId: string) => Promise<NonNullable<SystemIntegrity>>;
    retryHeldPurges?: () => Promise<{ released: number }>;
    /** 未确认的调用 (absent where the server has no such page). */
    unknownCalls?:
      | {
          load: Parameters<typeof unknownCallsPanel>[0]['load'];
          resolve: Parameters<typeof unknownCallsPanel>[0]['resolve'];
        }
      | undefined;
    /** 回复结束 with its 群聊 table (absent where the server has no such page). */
    replyEnds?: Parameters<typeof replyEndsPanel>[0]['load'] | undefined;
    /** 失败回复诊断 (absent where the server has no such page). */
    failedReplies?: Parameters<typeof failedRepliesPanel>[0]['load'] | undefined;
    isOwner: () => boolean;
    /** The page's 导出 button (without it there is none). */
    makeExport?: MakeExport;
    run: (work: () => Promise<void>) => Promise<void>;
    /** Reads a page again as a page-open: a lost connection then names the page. */
    runLatest?: (work: () => Promise<void>) => void;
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
      })
    : null;
  const endsPanel = deps.replyEnds ? replyEndsPanel({ load: deps.replyEnds, disposed: deps.disposed }) : null;
  const failedPanel = deps.failedReplies
    ? failedRepliesPanel({ load: deps.failedReplies, run: deps.run, disposed: deps.disposed })
    : null;
  const sections = h('div', { class: 'system-sections' });
  const list = listRead({
    content: [sections],
    retry: () => (deps.runLatest ?? deps.run)(refresh),
    disposed: deps.disposed,
    rows: 6,
  });
  const result = h('div', { class: 'system-result', attrs: { role: 'status' } });
  const metricsHost = h('div', { class: 'system-metrics' });
  const metrics = opsView(metricsHost, {
    title: '技术指标',
    load: deps.loadMetrics,
    run: (work) => deps.run(work),
    disposed: deps.disposed,
  });
  // Where a link to a section (`reveal`) left the page, until the next reload. A section above it that gets its rows after the jump
  // grows and pushes it down, so it is brought back, unless the administrator has scrolled since.
  let landed: { target: HTMLElement; at: number } | null = null;
  const land = (target: HTMLElement) => {
    target.scrollIntoView?.({ block: 'start', behavior: 'auto' });
    landed = { target, at: globalThis.scrollY };
  };
  // These sections read days of replies, so each is asked for only while it is on screen: when it comes into view, then with each
  // reload of the page. Scrolling back to it between two reloads shows the rows it has.
  // (A browser without the observer counts them as always on screen.)
  const whileOnScreen = (host: HTMLElement, load: () => Promise<boolean>) => {
    let shown = typeof IntersectionObserver !== 'function';
    let stale = true;
    let reading = Promise.resolve();
    // A read already on its way is waited for: the page's load ends with the sections on screen at their full height, so a link to a
    // section further down (`reveal`) is not pushed away by an answer that comes after it.
    const loadShown = () => {
      if (shown && stale) {
        stale = false;
        reading = load().then(
          (read) => {
            stale ||= !read; // asked again at the next reload, or the next time the section comes into view
            if (landed && landed.at === globalThis.scrollY) land(landed.target);
          },
          () => {
            stale = true;
          },
        );
      }
      return reading;
    };
    if (!shown)
      new IntersectionObserver((entries) => {
        shown = entries[entries.length - 1]!.isIntersecting;
        void loadShown();
      }).observe(host);
    return {
      loadShown,
      expire() {
        stale = true;
      },
    };
  };
  const onScreenReads = [
    ...(endsPanel ? [whileOnScreen(endsPanel.element, endsPanel.load)] : []),
    ...(failedPanel ? [whileOnScreen(failedPanel.element, failedPanel.load)] : []),
    whileOnScreen(metricsHost, metrics.load),
  ];
  // The overall verdict sits in the header: green, or the same one-line summary 总览 shows.
  const overall = h('p', { class: 'ov-status sys-overall', attrs: { role: 'status' } });
  // 导出. The call records and the failed replies are the owner's; the share-link counts are the page's own.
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
  root.replaceChildren(pageHead('系统状态', overall, exportButton), list.node, sections, result);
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

  /** Owner only: 完整性检查 (always) and 重试清除 (while a guest is held). Each confirms in place. */
  const cleanupActions = (v: SystemStatusView) => {
    const host = h('div', { class: 'sys-confirm' });
    const buttons: HTMLElement[] = [];
    if (deps.integrityCheck) {
      const check = h('button', {
        class: 'sys-integrity',
        text: '完整性检查',
        attrs: { type: 'button', id: 'system-integrity-check' },
      });
      check.addEventListener(
        'click',
        () =>
          void deps.run(async () => {
            const ok = await deps.confirm(
              {
                title: '确认完整性检查',
                message: '将完整检查一次数据库的外键（读取全部数据，耗时较长）。结果只有行数和表名，不含任何内容。',
                confirmLabel: '开始检查',
              },
              host,
            );
            if (!ok || deps.disposed()) return;
            const done = await deps.integrityCheck!(requestId('integrity'));
            pending.delete('integrity');
            deps.toast(done.violations > 0 ? `发现 ${exactCount(done.violations)} 行不一致` : '没有发现不一致');
            await refresh();
          }),
      );
      buttons.push(check);
    }
    if (deps.retryHeldPurges && (v.retention?.held ?? 0) > 0) {
      const retry = h('button', {
        class: 'sys-retry-purge',
        text: '重试清除',
        attrs: { type: 'button', id: 'system-retry-purge' },
      });
      retry.addEventListener(
        'click',
        () =>
          void deps.run(async () => {
            const ok = await deps.confirm(
              {
                title: '确认重试清除',
                message: `${exactCount(v.retention?.held ?? 0)} 位访客的数据无法清除。修复原因后，下一轮清理会对他们各再试一次；仍失败的会再次列为无法清除。`,
                confirmLabel: '重试',
              },
              host,
            );
            if (!ok || deps.disposed()) return;
            const done = await deps.retryHeldPurges!();
            deps.toast(`已安排重试 ${exactCount(done.released)} 位`);
            await refresh();
          }),
      );
      buttons.push(retry);
    }
    return buttons.length ? h('div', { class: 'sys-cleanup-actions' }, ...buttons, host) : null;
  };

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
        ['供应商 / 模型 / 阶段', '价格', '版本', '到期', '状态'],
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
        ['供应商 / 模型 / 阶段', '结果', '价格', '版本', '到期'],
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

  const retryButton = () => {
    const button = h('button', { class: 'sys-retry', text: '重试', attrs: { type: 'button' } });
    button.addEventListener('click', () => void deps.run(async () => refresh()));
    return button;
  };
  const budgetSentence = (code: string | null | undefined) => {
    const words = h('span', { text: sentenceOf(code, '暂时读不到预算服务。') });
    if (code) hoverValue(words, `代码：${code}`);
    return words;
  };
  const budgetSection = (v: SystemStatusView) => {
    if (!v.budget.available)
      return section(
        '预算',
        // A state of the page (the budget service cannot be read now), so it is announced as a status, not a hint.
        h('p', { class: 'admin-hint', attrs: { role: 'status' } }, budgetSentence(v.budget.error)),
        // The sentence on its own line, then the actions in a fixed place: 重试 first, 复制代码 (when there is a code) after it
        h('div', { class: 'sys-actions' }, retryButton(), ...(v.budget.error ? [copyCodeButton(v.budget.error)] : [])),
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

  function paint(v: SystemStatusView) {
    const flags = v.flags;
    // The header agrees with the cards below it (an unreadable budget and the 清理 card's failures count too)
    const failing = Math.max(v.warnings.retentionFailing, v.retention?.failing ?? 0);
    const note =
      [!v.budget.available ? '暂时读不到预算服务' : null, warningLine({ ...v.warnings, retentionFailing: failing })]
        .filter(Boolean)
        .join(' · ') || null;
    overall.setAttribute('data-tone', note ? 'warn' : 'ok');
    overall.replaceChildren(statusBadge(note ? '需要留意' : '全部正常', note ? 'warn' : 'ok'), ' ', note ?? '');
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
    version.classList.add('sys-version');
    // The heading's own text stays the heading; what it means is its hover (a title).
    const unknownHead = h('h3', {
      text: '结果未知的调用',
      attrs: { title: '调用已发出，但没有收到明确结果。这类调用不会重发，预留的额度也不会释放。' },
    });
    const unknown = h(
      'section',
      { class: 'system-section' },
      unknownHead,
      table(
        ['类别', '数量', '最早的已过'],
        v.unknown.map((kind) => [KIND_LABELS[kind.kind], exactCount(kind.count), ageText(kind.oldestAgeMs)]),
        '结果未知的调用',
      ),
    );
    const security = section(
      '安全',
      keyValuePanel([
        ['Turnstile', onOff(v.security.turnstile)],
        ['今天未通过（UTC）', exactCount(v.security.failuresToday)],
        ['最近 7 天未通过', exactCount(v.security.failuresLast7Days)],
        ['今天无法验证（Turnstile 服务不可达）', exactCount(v.security.unavailableToday)],
        ['最近 7 天无法验证', exactCount(v.security.unavailableLast7Days)],
        ['今天限流表已满、逐 IP 检查被放行（全站限流仍有效）', exactCount(v.security.rateOverflowToday)],
        ['未登记的拒绝码（按 400 回答，自启动起）', exactCount(v.security.unknownRefusals)],
        // Shareable voice-card links, counts only (no token, id, nickname or content).
        ...(v.shares
          ? ([
              ['语音小卡链接 · 已创建', exactCount(v.shares.created)],
              ['语音小卡链接 · 已打开', exactCount(v.shares.opened)],
              ['语音小卡链接 · 已过期', exactCount(v.shares.expired)],
              ['语音小卡链接 · 有效中', exactCount(v.shares.active)],
            ] as Array<[string, string]>)
          : []),
        // BYOK: counts only (players per provider).
        ...(v.byok
          ? ([
              ...v.byok.playersByProvider.map((p) => [`自带 Key · ${p.label}`, `${exactCount(p.players)} 位`]),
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
          // Never retried by the alarm; a deploy retries them once, and so does 重试清除.
          [
            '无法清除',
            (v.retention.held ?? 0) > 0
              ? statusBadge(`${exactCount(v.retention.held ?? 0)} 位`, 'danger')
              : statusBadge('0', 'ok'),
          ],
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
                // The table (or check label) a WEB_RETENTION_UNEXPECTED_WORLD_DATA refusal names; absent for every other failure.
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
                f.held ? statusBadge('无法清除', 'danger') : `${exactCount(f.count)} 次`,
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
          pill('语音模型', '模型与价格', flags.voiceModel, 'plain'),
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
    // Is the heading's hover tip while it fails (no explanatory line on the page).
    // 数据完整性 (the full foreign-key check: once per deploy, and on demand) and the two owner actions.
    const integrity = v.integrity
      ? keyValuePanel([
          [
            '完整性检查',
            `${dateTimeText(v.integrity.checkedAt)} · ${v.integrity.kind === 'deploy' ? '部署时' : '手动'}`,
          ],
          [
            '外键不一致',
            v.integrity.violations > 0
              ? statusBadge(
                  `${exactCount(v.integrity.violations)} 行（${v.integrity.tables.map((t) => t.table).join('、')}）`,
                  'danger',
                )
              : statusBadge('0', 'ok'),
          ],
        ])
      : v.integrity === null
        ? h('p', { class: 'admin-hint', text: '还没有完整性检查的结果。', attrs: { 'data-empty': 'true' } })
        : null;
    const actions = deps.isOwner() ? cleanupActions(v) : null;
    const cleanupCard = section('清理与开关', cleanup, failures, integrity, actions, switches);
    if (failures) {
      const heading = cleanupCard.querySelector('h3');
      if (heading) {
        hoverValue(
          heading as HTMLElement,
          '网络类失败会自动重试几次；仍失败或数据本身无法清除的列为“无法清除”，不再自动重试。把这张表交给开发，修复后点“重试清除”。',
        );
        // the tip keeps the class the 24b-6b checks find the sentence by
        heading.querySelector('.ad-tip')?.classList.add('sys-cleanup-note');
      }
    }
    cleanupCard.classList.add('sys-switches');
    cleanupCard.dataset.section = 'cleanup';
    security.classList.add('sys-security');
    sections.replaceChildren(
      row('top', version, unknown, security),
      row('wide', priceSection(v)),
      ...(unknownPanel ? [row('wide', unknownPanel.element)] : []),
      ...(endsPanel && !endsPanel.missing() ? [row('wide', endsPanel.element)] : []),
      ...(chatResetsSection(v.chatResets) ? [row('wide', chatResetsSection(v.chatResets)!)] : []),
      ...(failedPanel ? [row('wide', failedPanel.element)] : []),
      row('wide', budgetSection(v)),
      row('wide', cleanupCard),
      row('wide', section('技术指标', metricsHost)),
    );
  }

  async function refresh() {
    const read = await list.read(deps.load, (next) => {
      view = next;
      landed = null;
      paint(next);
    });
    if (!read) return;
    for (const read of onScreenReads) read.expire();
    if (unknownPanel) await unknownPanel.load().catch(() => {});
    for (const read of onScreenReads) await read.loadShown();
  }
  return {
    opening: list.opening,
    load: refresh,
    /** Scrolls to one section (the 总览 warning's link goes to the cleanup one, whose failure table is then in view). */
    reveal(name: 'cleanup') {
      const target = sections.querySelector?.(`[data-section="${name}"]`) as HTMLElement | null;
      if (target) land(target);
    },
    clear() {
      view = null;
      landed = null;
      pending.clear();
      list.clear();
      sections.replaceChildren();
      result.replaceChildren();
      metrics.clear();
      for (const read of onScreenReads) read.expire();
      unknownPanel?.clear();
      endsPanel?.clear();
      failedPanel?.clear();
    },
  };
}

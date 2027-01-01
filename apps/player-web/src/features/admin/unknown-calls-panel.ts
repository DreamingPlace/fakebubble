import type { UnknownCallsView, UnknownResolveResult } from '../../../../../packages/contracts/web-system.ts';
import { h } from '../cocreation/h.ts';
import { ageText, providerName } from './system-format.ts';
import { disclosureButton } from './ui/disclosure.ts';
import type { ConfirmInPlace } from './ui/inline-confirm.ts';
import { listRead } from './ui/list-read.ts';

const stageLabel = { draft: '文字初稿', review: '文字审核', speech: '语音', judge: '评判', text: '文字' } as const;
/** A console call names where it was made before its stage; a player's reply shows the stage alone. */
const sourceLabel = {
  live: '',
  preview: '单次预演',
  compare: '审核对比',
  rehearsal: '多轮预演',
  speech: '配音 / 试听',
  clip: '改写这句',
  tidy: '共创整理',
  card: 'AI 整理入卡',
  wordings: '题目生成',
} as const;
const stageText = (call: { source: keyof typeof sourceLabel; stage: keyof typeof stageLabel }) =>
  call.source === 'live' ? stageLabel[call.stage] : `${sourceLabel[call.source]} · ${stageLabel[call.stage]}`;
/** Micro-dollars with six places: a held amount is a bound, and the owner may enter what the bill says. */
const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(6)}`;
/** What the owner typed, as micro-dollars (at most six decimals), or null when it is not an amount. */
export function parseBillAmount(text: string): number | null {
  const match = /^\s*\$?(\d{1,4})(?:\.(\d{1,6}))?\s*$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0'));
}

/**
 * 未确认的调用: each call whose result is not known keeps its money held and is never retried. The owner settles each
 * one after checking the provider's bill: at the held amount, or at a lower amount from the bill. Nothing happens by itself.
 * Shown: a short code, provider, model (none for a co-creation call), stage (for a console call, where it was made
 * first), the held amount, its age and the error code. Nothing that identifies a person.
 */
export function unknownCallsPanel(deps: {
  load: () => Promise<UnknownCallsView>;
  resolve: (input: {
    requestId: string;
    code: string;
    settledMicros: number | 'held';
  }) => Promise<UnknownResolveResult>;
  isOwner: () => boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  confirm: ConfirmInPlace;
  toast: (text: string) => void;
  newRequestId: () => string;
  disposed: () => boolean;
}) {
  const result = h('div', { class: 'system-result', attrs: { role: 'status' } });
  // An action whose outcome was never seen is retried under the same request id, so it can never apply twice.
  const pending = new Map<string, string>();
  const requestId = (key: string) => {
    const held = pending.get(key) ?? deps.newRequestId();
    pending.set(key, held);
    return held;
  };
  const head = h('h3', {
    text: '未确认的调用',
    attrs: {
      title:
        '调用可能已经发出，但没有收到明确结果。预留的额度一直保留，不会重发也不会自动释放。请对照供应商账单逐条核对。',
    },
  });
  const tableHost = h('div', {});
  /** What stands under the table whether or not there are calls: the embedding ones, how many are settled. */
  const notes = h('div', {});
  const list = listRead({
    content: [tableHost],
    retry: () => void load().catch(() => {}),
    disposed: deps.disposed,
  });
  const root = h('section', { class: 'system-section sys-unknown-calls' }, head, list.node, tableHost, notes, result);
  function paint(view: UnknownCallsView): [number, string] {
    const rows = view.calls.map((call) => {
      const amount = h('input', {
        attrs: {
          type: 'text',
          inputmode: 'decimal',
          value: (call.heldMicros / 1_000_000).toFixed(6),
          'aria-label': `${call.code} 账单金额（美元，不超过预留）`,
          'data-code': call.code,
        },
      });
      const go = h('button', {
        class: 'admin-primary',
        text: '已按账单核对',
        attrs: { type: 'button', 'data-code': call.code },
      });
      // The amount and the confirm open in a row below the call, so the table fits its card at 1280.
      const confirmHost = h('div', { class: 'sys-confirm' });
      const openRow = h(
        'tr',
        { class: 'sys-uc-open', attrs: { hidden: '' } },
        h(
          'td',
          { attrs: { colspan: '9' } },
          h(
            'div',
            { class: 'sys-uc-form' },
            h('label', { class: 'sys-uc-amount' }, h('span', { text: '账单金额（美元，不超过预留）' }), amount),
            go,
          ),
          confirmHost,
        ),
      );
      const toggle = h('button', { class: 'admin-secondary sys-uc-toggle', attrs: { type: 'button' } });
      const shown = disclosureButton(toggle, '核对', false);
      toggle.addEventListener('click', () => {
        const open = openRow.hasAttribute('hidden');
        if (open) openRow.removeAttribute('hidden');
        else openRow.setAttribute('hidden', '');
        shown.set(open);
        if (open) amount.focus();
      });
      go.addEventListener(
        'click',
        () =>
          void deps.run(async () => {
            const micros = parseBillAmount(amount.value);
            if (micros === null || micros > call.heldMicros) {
              deps.toast(`金额需要是 0 到 ${usd(call.heldMicros)} 之间的美元数（最多六位小数）。`);
              return;
            }
            const ok = await deps.confirm(
              {
                title: '确认已按账单核对',
                message: `把 ${call.code} 按 ${usd(micros)} 结算（预留 ${usd(call.heldMicros)}）。结算后不能撤销，也不会重发这次调用。`,
                confirmLabel: '确认结算',
              },
              confirmHost,
            );
            if (!ok || deps.disposed()) return;
            const key = `${call.code}:${micros}`;
            const done = await deps.resolve({
              requestId: requestId(key),
              code: call.code,
              settledMicros: micros === call.heldMicros ? 'held' : micros,
            });
            pending.delete(key);
            result.replaceChildren(
              h('strong', { text: '核对结果' }),
              h('p', { text: `${done.code}：已按 ${usd(done.settledMicros)} 结算（预留 ${usd(done.heldMicros)}）。` }),
            );
            deps.toast('已按账单核对');
            await load();
          }),
      );
      const row = h(
        'tr',
        { attrs: { 'data-code': call.code } },
        h('td', { class: 'is-mono admin-dev', text: call.code }),
        h('td', { text: providerName(call.provider) }),
        // A co-creation call shows no model.
        h('td', { class: 'is-mono admin-dev', text: call.model || '—' }),
        h('td', { text: stageText(call) }),
        h('td', { class: 'is-end', text: usd(call.heldMicros) }),
        h('td', { text: ageText(call.ageMs) }),
        h('td', { class: 'is-mono admin-dev sys-uc-code', text: call.errorCode }),
        h('td', {
          class: 'is-mono admin-dev',
          text: call.httpStatus === null ? '—' : `${call.httpStatus}${call.errorType ? ` · ${call.errorType}` : ''}`,
        }),
        h('td', { class: 'sys-uc-settle' }, ...(deps.isOwner() ? [toggle] : [])),
      );
      return deps.isOwner() ? [row, openRow] : [row];
    });
    const table = h(
      'table',
      { class: 'admin-table', attrs: { 'aria-label': '未确认的调用' } },
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          ...[
            '编号',
            '供应商',
            '模型',
            '阶段',
            '预留金额',
            '已过',
            '错误码',
            '供应商回复',
            deps.isOwner() ? '核对' : '',
          ].map((text) => h('th', { text, class: text === '预留金额' ? 'is-end' : '' })),
        ),
      ),
      h('tbody', {}, ...rows.flat()),
    );
    // The table scrolls inside its own card (never the page), like the other tables of 系统状态
    const region = h('div', { class: 'admin-table-region' }, h('div', { class: 'admin-table-wrap' }, table));
    tableHost.replaceChildren(region);
    notes.replaceChildren(
      ...(view.other.embed > 0
        ? [
            h('p', {
              class: 'admin-hint',
              text: `另有 ${view.other.embed} 条记忆向量化调用结果未知（不在这里核对）。`,
              attrs: { 'data-reason': 'true' },
            }),
          ]
        : []),
      h('p', { class: 'admin-hint', text: `已核对 ${view.resolved} 条。`, attrs: { 'data-reason': 'true' } }),
    );
    return [view.calls.length, '没有未确认的调用。'];
  }
  async function load() {
    await list.read(deps.load, paint);
  }
  return {
    element: root,
    load,
    clear() {
      pending.clear();
      list.clear();
      for (const node of [tableHost, notes, result]) node.replaceChildren();
    },
  };
}

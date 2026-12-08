import { h } from '../../cocreation/h.ts';
import { errorLine } from './error-line.ts';

/**
 * Admin audit (docs/ADMIN_LAYOUT.md §16): one way for a list that reads from the server to say where it is.
 *   loading — skeleton rows; after `slowMs` (8 s) 「还在读取…」 with 重试;
 *   failed  — the error's sentence (code on hover, 复制代码) with 重试;
 *   empty   — the empty sentence, ONLY after a successful read that returned nothing;
 *   rows    — nothing (the list itself shows).
 * A list never says it is empty while it is still reading or after a failed read (findings G2, G3).
 */
export type ListStateKind = 'loading' | 'failed' | 'empty' | 'rows';
export type ListState = {
  node: HTMLElement;
  readonly kind: ListStateKind;
  loading(): void;
  failed(caught: unknown, sentence?: string): void;
  /** After a successful read: `count` rows came back; 0 shows `emptyText`. */
  done(count: number, emptyText: string): void;
};

const codeOf = (caught: unknown): string | null => {
  const code = (caught as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : null;
};

export function listState(options: { retry: () => void; rows?: number; slowMs?: number; class?: string }): ListState {
  const node = h('div', {
    class: `ad-list-state${options.class ? ` ${options.class}` : ''}`,
    hidden: true,
    attrs: { 'aria-live': 'polite' },
  });
  let kind: ListStateKind = 'rows';
  let slow: ReturnType<typeof setTimeout> | null = null;
  const retryButton = () => {
    const button = h('button', { class: 'admin-secondary ad-list-retry', text: '重试', attrs: { type: 'button' } });
    button.addEventListener('click', () => options.retry());
    return button;
  };
  const stopSlow = () => {
    if (slow) clearTimeout(slow);
    slow = null;
  };
  const show = (next: ListStateKind, ...children: Node[]) => {
    kind = next;
    node.dataset.state = next;
    node.replaceChildren(...children);
    node.hidden = children.length === 0;
  };
  return {
    node,
    get kind() {
      return kind;
    },
    loading() {
      stopSlow();
      const skeleton = h(
        'div',
        { class: 'ad-skeleton', attrs: { 'aria-hidden': 'true' } },
        ...Array.from({ length: options.rows ?? 3 }, () => h('span', { class: 'ad-skeleton-row' })),
      );
      show('loading', skeleton, h('span', { class: 'sr-only', text: '正在读取', attrs: { role: 'status' } }));
      slow = setTimeout(() => {
        if (kind !== 'loading') return;
        node.replaceChildren(
          h(
            'p',
            { class: 'ad-list-line', attrs: { role: 'status', 'data-empty': '' } },
            h('span', { text: '还在读取…' }),
            retryButton(),
          ),
        );
      }, options.slowMs ?? 8_000);
      (slow as { unref?: () => void }).unref?.();
    },
    failed(caught, sentence) {
      stopSlow();
      const code = codeOf(caught);
      show(
        'failed',
        h(
          'p',
          { class: 'ad-list-line is-error', attrs: { role: 'alert' } },
          errorLine(code, sentence || !code ? { sentence: sentence ?? '没有读到，请重试。' } : {}),
          retryButton(),
        ),
      );
    },
    done(count, emptyText) {
      stopSlow();
      if (count > 0) show('rows');
      else show('empty', h('p', { class: 'ad-list-line', text: emptyText, attrs: { 'data-empty': '' } }));
    },
  };
}

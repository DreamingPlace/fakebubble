import { h } from '../../cocreation/h.ts';

/**
 * Admin audit (docs/ADMIN_LAYOUT.md §15): what used to open in a drawer or a centred dialog opens IN the page, in the flow, under the
 * control that opened it. Its height and opacity animate (`--ad-t-open`; nothing under reduced motion), Escape closes it, and focus goes
 * back to the opener. The opener carries `aria-expanded` and `aria-controls`. A panel may hold one solid primary of its own (§1).
 */
export type InlinePanel = {
  node: HTMLElement;
  body: HTMLElement;
  readonly open: boolean;
  show(): void;
  /** Closes (unless `canClose` says no); focus returns to the opener. */
  hide(): void;
};

let serial = 0;
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function inlinePanel(options: {
  label: string;
  opener?: HTMLElement | null;
  class?: string;
  canClose?: () => boolean;
  onClose?: () => void;
}): InlinePanel {
  const id = `ad-inline-${++serial}`;
  const body = h('div', { class: 'ad-inline-body' });
  const node = h(
    'section',
    {
      class: `ad-inline-panel${options.class ? ` ${options.class}` : ''}`,
      hidden: true,
      attrs: { id, role: 'region', 'aria-label': options.label },
    },
    body,
  );
  let open = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (options.opener) {
    options.opener.setAttribute('aria-expanded', 'false');
    options.opener.setAttribute('aria-controls', id);
  }
  node.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape') {
      event.stopPropagation();
      panel.hide();
    }
  });
  const panel: InlinePanel = {
    node,
    body,
    get open() {
      return open;
    },
    show() {
      if (timer) clearTimeout(timer);
      open = true;
      node.hidden = false;
      node.removeAttribute('aria-hidden');
      node.inert = false;
      node.dataset.state = 'open';
      options.opener?.setAttribute('aria-expanded', 'true');
    },
    hide() {
      if (!open || (options.canClose && !options.canClose())) return;
      open = false;
      options.opener?.setAttribute('aria-expanded', 'false');
      // While it fades out it is already gone for assistive tech and the keyboard.
      node.setAttribute('aria-hidden', 'true');
      const focusInside = typeof document !== 'undefined' && node.contains(document.activeElement);
      node.inert = true;
      const done = () => {
        node.hidden = true;
        delete node.dataset.state;
        options.onClose?.();
      };
      if (reduced()) done();
      else {
        node.dataset.state = 'closing';
        timer = setTimeout(done, 200);
      }
      const lost =
        typeof document === 'undefined' || !document.activeElement || document.activeElement === document.body;
      if (focusInside || lost) options.opener?.focus?.();
    },
  };
  return panel;
}

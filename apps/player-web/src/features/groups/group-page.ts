import { h } from '../cocreation/h.ts';
import { pushBackLayer } from '../nav/back-layer.ts';
import { groupCopy } from './copy.ts';
import { icon } from './seats.ts';

const CLOSE_MS = 220;
/** The pages that are open, the lowest first. */
const open: { close(): void }[] = [];
export const closeGroupPages = () => open[0]?.close();

/**
 * A page of the group side: the whole screen on a phone, a panel under the header on a computer. The back button, Escape and the
 * system back close it; `behind` cannot be reached meanwhile.
 */
export function openGroupPage(options: {
  mount: HTMLElement;
  label: string;
  className: string;
  behind: HTMLElement;
  body: readonly Node[];
  /** Where the focus goes when the page closes; what had it before, when not given. */
  returnTo?: (() => HTMLElement) | undefined;
  /** The body's own back button (a chat has one in its header); the page makes one when not given. */
  back?: HTMLButtonElement | undefined;
  closed?: (() => void) | undefined;
}) {
  const { mount, behind } = options;
  const opener = document.activeElement as HTMLElement | null;
  let back = options.back;
  if (!back) {
    back = h('button', { class: 'group-back icon-button', attrs: { type: 'button', 'aria-label': groupCopy.back } });
    back.append(icon('m15 18-6-6 6-6'));
  }
  const panel = h('div', { class: 'group-panel' }, ...(options.back ? [] : [back]), ...options.body);
  const root = h(
    'section',
    { class: `group-page ${options.className}`, attrs: { role: 'dialog', 'aria-label': options.label } },
    panel,
  );
  let closed = false;
  const finish = (fromApp: boolean) => {
    if (closed) return;
    closed = true;
    open.splice(open.indexOf(sheet), 1);
    document.removeEventListener('keydown', onKey);
    // A body that is shown again keeps its button: this page stops hearing it.
    back.removeEventListener('click', close);
    if (fromApp) release();
    behind.inert = false;
    if (!open.length) delete mount.dataset.groupPage;
    root.inert = true;
    root.classList.add('is-closing');
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    setTimeout(() => root.remove(), reduced ? 0 : CLOSE_MS);
    options.closed?.();
    const next = options.returnTo?.() ?? opener;
    if (next?.isConnected) next.focus({ preventScroll: true });
  };
  const close = () => finish(true);
  const onKey = (event: KeyboardEvent) => {
    // A dialog or a menu on top takes its own Escape before this one hears it.
    if (event.key === 'Escape' && !event.isComposing && open.at(-1) === sheet) close();
  };
  const release = pushBackLayer(() => finish(false));
  const sheet = { root, close };
  open.push(sheet);
  back.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  behind.inert = true;
  mount.dataset.groupPage = 'open';
  mount.append(root);
  back.focus({ preventScroll: true });
  return sheet;
}

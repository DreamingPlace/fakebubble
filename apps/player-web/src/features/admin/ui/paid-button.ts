import { h } from '../../cocreation/h.ts';
import { hoverValue } from './hover-value.ts';

/**
 * the paid-call confirmation lives ON the button. The idle button names what it will do and what it costs
 * ("预演 1 条 · 2 次付费调用"). The first click turns the same button into the amber "确认付费 · 2 次" with 取消 beside it for
 * PAID_CONFIRM_MS; only the second click sends. When sending is impossible the button is off and ONE short line beside it says
 * why, so there is never a silent grey button. Anything that changes what would be sent (the label) puts the button back to idle.
 */
export const PAID_CONFIRM_MS = 6000;
export type PaidButtonOptions = {
  /** What the idle button says it will do, from the estimate. */
  label: () => string;
  /** What the armed button says ("确认付费 · N 次"). */
  confirmLabel: () => string;
  /** Why sending is impossible right now; '' when it is possible. A string or a node (the reason may carry a link). */
  reason: () => string | Node;
  /** The reason is a hover tip on the bar instead of a line beside the button (for many buttons on one page); text only. */
  reasonAsTip?: boolean;
  /** The second click. */
  onConfirm: () => void;
  /** Extra attributes for tests and checks (`data-pw-send` ...). */
  name: string;
  ttlMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
};

export function paidButton(options: PaidButtonOptions) {
  const set = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clear = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const button = h('button', { class: 'pw-send', attrs: { type: 'button', 'data-state': 'idle' } });
  button.setAttribute('data-pw-send', options.name);
  const cancel = h('button', { class: 'pw-cancel', text: '取消', attrs: { type: 'button' }, hidden: true });
  cancel.setAttribute('data-pw-cancel', options.name);
  const reasonId = `pw-reason-${options.name}`;
  const reason = h('span', { class: 'pw-reason', attrs: { id: reasonId, 'data-pw-reason': options.name } });
  if (!options.reasonAsTip) button.setAttribute('aria-describedby', reasonId);
  const root = h(
    'div',
    { class: 'pw-sendbar', attrs: { 'data-pw-bar': options.name } },
    button,
    cancel,
    ...(options.reasonAsTip ? [] : [reason]),
  );
  let armed: string | null = null;
  let handle: unknown = null;
  const stop = () => {
    if (handle !== null) clear(handle);
    handle = null;
  };
  const paint = () => {
    const why = options.reason();
    const label = options.label();
    // What the second click would send changed, or sending became impossible: back to the first click.
    if (armed !== null && (why !== '' || armed !== label)) {
      armed = null;
      stop();
    }
    const confirming = armed !== null;
    button.textContent = confirming ? options.confirmLabel() : label;
    button.setAttribute('data-state', confirming ? 'confirm' : 'idle');
    button.disabled = why !== '';
    button.dataset.locked = String(why !== '');
    cancel.hidden = !confirming;
    if (options.reasonAsTip) hoverValue(root, typeof why === 'string' ? why : (why.textContent ?? ''), true);
    // Only when it changed: a link in the reason must stay the same node between the press and the release of a click.
    else if (typeof why === 'string') {
      if (reason.textContent !== why || reason.children.length) reason.textContent = why;
    } else if (reason.firstChild !== why) reason.replaceChildren(why);
    reason.hidden = why === '';
  };
  const disarm = () => {
    armed = null;
    stop();
    paint();
  };
  button.addEventListener('click', () => {
    if (button.disabled) return;
    if (armed === null) {
      armed = options.label();
      stop();
      handle = set(disarm, options.ttlMs ?? PAID_CONFIRM_MS);
      paint();
      return;
    }
    disarm();
    options.onConfirm();
  });
  cancel.addEventListener('click', disarm);
  root.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape' && armed !== null) disarm();
  });
  paint();
  return {
    root,
    button,
    cancel,
    /** Repaint after the inputs, the settings or the busy state changed. */
    refresh: paint,
    disarm,
    get armed() {
      return armed !== null;
    },
    dispose: stop,
  };
}

/**
 * 重新开始: one entry at the bottom of a chat's ⋯ menu and one confirm step. Nothing on the page explains it: the entry says the
 * clock time it opens again while the wait lasts, the confirm names the character. What the chat tells afterwards (the story beat)
 * comes from the server, which also writes it into the history.
 */
import { h } from '../cocreation/h.ts';
import type { ChatMenuItem } from '../cocreation/chat-menu.ts';

export const resetCopy = {
  menuLabel: '重新开始',
  confirmTitle: (name: string) => `和${name}重新开始？`,
  cancel: '取消',
  confirm: '重新开始',
  failed: '没能重新开始，稍后再试试',
};

/** "23:40": the local clock time the entry opens again. */
export const resetClock = (availableAt: number) => {
  const date = new Date(availableAt);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
};

/** The entry of the ⋯ menu: active, or disabled with the clock time while the wait lasts. */
export function resetMenuItem(availableAt: number | null, now: number, onSelect: () => void): ChatMenuItem {
  const waiting = availableAt !== null && availableAt > now;
  return {
    label: resetCopy.menuLabel,
    danger: true,
    disabled: waiting,
    ...(waiting ? { trail: resetClock(availableAt) } : {}),
    onSelect,
  };
}

/**
 * The confirm step: a dim over the page and a small dialog. 取消 has the focus; Escape, the dim and 取消 all close it without a
 * change. Resolves with whether the player confirmed.
 */
export function openResetConfirm(options: { name: string; accent?: string }): Promise<boolean> {
  const opener = document.activeElement as HTMLElement | null;
  return new Promise((resolve) => {
    const cancel = h('button', {
      class: 'reset-button',
      attrs: { type: 'button', 'data-reset-cancel': '' },
      text: resetCopy.cancel,
    });
    const confirm = h('button', {
      class: 'reset-button is-danger',
      attrs: { type: 'button', 'data-reset-confirm': '' },
      text: resetCopy.confirm,
    });
    const dialog = h(
      'div',
      {
        class: 'reset-dialog',
        attrs: { role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'reset-title' },
      },
      h('strong', { class: 'reset-title', attrs: { id: 'reset-title' }, text: resetCopy.confirmTitle(options.name) }),
      h('div', { class: 'reset-actions' }, cancel, confirm),
    );
    const dim = h('div', { class: 'reset-dim' }, dialog);
    if (options.accent) dim.style.setProperty('--accent', options.accent);
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
      const remove = () => {
        dim.remove();
        opener?.focus?.();
      };
      if (reduced) remove();
      else {
        dim.classList.add('is-closing');
        window.setTimeout(remove, 160);
      }
      resolve(value);
    };
    function onKey(event: Event) {
      const key = (event as KeyboardEvent).key;
      if (key === 'Escape') {
        event.stopPropagation();
        finish(false);
      } else if (key === 'Tab') {
        // The focus stays between the two buttons while the dialog is open.
        event.preventDefault();
        (document.activeElement === cancel ? confirm : cancel).focus();
      }
    }
    dim.addEventListener('click', (event) => {
      if (event.target === dim) finish(false);
    });
    cancel.addEventListener('click', () => finish(false));
    confirm.addEventListener('click', () => finish(true));
    document.addEventListener('keydown', onKey, true);
    document.body.append(dim);
    cancel.focus();
  });
}

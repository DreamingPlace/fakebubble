/**
 * The one small dialog of the player pages: a dim over the page, a title and two buttons. `askConfirm` asks yes or no and the focus
 * starts on 取消; `askText` asks for one line and the focus starts in the field. Escape, the dim and 取消 all close it without a change.
 */
import { h } from '../cocreation/h.ts';

const CANCEL = '取消';
const CLOSE_MS = 160;

interface Ask {
  title: string;
  confirm: string;
  accent?: string;
}

function openDialog<T>(
  options: Ask & { danger?: boolean; role: 'dialog' | 'alertdialog'; field?: HTMLInputElement },
  answer: () => T | null,
): Promise<T | null> & { confirmButton: HTMLButtonElement } {
  const opener = document.activeElement as HTMLElement | null;
  const cancel = h('button', {
    class: 'reset-button',
    attrs: { type: 'button', 'data-reset-cancel': '' },
    text: CANCEL,
  });
  const confirm = h('button', {
    class: `reset-button ${options.danger ? 'is-danger' : 'is-go'}`,
    attrs: { type: 'button', 'data-reset-confirm': '' },
    text: options.confirm,
  });
  const promise = new Promise<T | null>((resolve) => {
    const dialog = h(
      'div',
      { class: 'reset-dialog', attrs: { role: options.role, 'aria-modal': 'true', 'aria-labelledby': 'reset-title' } },
      h('strong', { class: 'reset-title', attrs: { id: 'reset-title' }, text: options.title }),
      options.field,
      h('div', { class: 'reset-actions' }, cancel, confirm),
    );
    const dim = h('div', { class: 'reset-dim' }, dialog);
    if (options.accent) dim.style.setProperty('--accent', options.accent);
    let done = false;
    const finish = (value: T | null) => {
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
        window.setTimeout(remove, CLOSE_MS);
      }
      resolve(value);
    };
    function onKey(event: Event) {
      const { key, shiftKey, isComposing } = event as KeyboardEvent;
      if (isComposing) return;
      if (key === 'Escape') {
        event.stopPropagation();
        finish(null);
      } else if (key === 'Tab') {
        // The focus stays inside the dialog while it is open.
        event.preventDefault();
        const stops = [options.field, cancel, confirm].filter((stop) => stop && !(stop as HTMLButtonElement).disabled);
        const at = stops.indexOf(document.activeElement as HTMLButtonElement);
        stops[(at + (shiftKey ? stops.length - 1 : 1)) % stops.length]?.focus();
      } else if (key === 'Enter' && document.activeElement === options.field) {
        event.preventDefault();
        confirm.click();
      }
    }
    dim.addEventListener('click', (event) => {
      if (event.target === dim) finish(null);
    });
    cancel.addEventListener('click', () => finish(null));
    confirm.addEventListener('click', () => finish(answer()));
    document.addEventListener('keydown', onKey, true);
    document.body.append(dim);
    (options.field ?? cancel).focus();
    options.field?.select?.();
  });
  return Object.assign(promise, { confirmButton: confirm });
}

/** Resolves with whether the player confirmed. */
export async function askConfirm(options: Ask): Promise<boolean> {
  return (await openDialog({ ...options, danger: true, role: 'alertdialog' }, () => true)) ?? false;
}

/** Resolves with the line without the spaces around it, at most `max` characters, or null when nothing should change. */
export function askText(options: Ask & { value: string; max: number }): Promise<string | null> {
  const field = h('input', {
    class: 'ask-field',
    attrs: { type: 'text', 'aria-labelledby': 'reset-title', autocomplete: 'off', enterkeyhint: 'done' },
  });
  field.value = options.value;
  const line = () => field.value.trim();
  const dialog = openDialog({ ...options, role: 'dialog', field }, () => (line() === options.value ? null : line()));
  const read = (event?: Event) => {
    // Cutting the text while an input method is composing would break the composition.
    if (!(event as InputEvent | undefined)?.isComposing) {
      const letters = [...field.value];
      if (letters.length > options.max) field.value = letters.slice(0, options.max).join('');
    }
    dialog.confirmButton.disabled = !line();
  };
  field.addEventListener('input', read);
  field.addEventListener('compositionend', () => read());
  read();
  return dialog;
}

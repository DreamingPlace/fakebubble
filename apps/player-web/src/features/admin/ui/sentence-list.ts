import { dateField, type DateField } from './date-field.ts';
import { dragOrder } from './drag-order.ts';
import { growBox } from './grow-box.ts';
import { dragHandle, enterRow, liveRegion, movedSentence, removeButton } from './item-controls.ts';
import { markDirty } from './unsaved.ts';

/**
 * a list whose items are SENTENCES (说话风格, 对话风格 …; any list whose items can pass 25 characters): one row per item,
 * each a growing one-sentence box. Round 2: the row controls are the console's shared ones (ui/item-controls.ts): one drag handle, one ×,
 * Alt+↑ / Alt+↓ and the polite live announcement, exactly like 欢迎内容 and 色板. An empty list shows ONE empty row to type into;
 * that row is not data until it has text (read() never returns an empty item). With `dated`, each row opens with a date, which its
 * sentence requires.
 */
export type DatedSentence = { date: string; text: string };
export type SentenceList = {
  node: HTMLElement;
  /** The items as typed, empty rows left out. */
  read: () => string[];
  /** The same with their dates, and also a row that so far has only a date. `date` is '' while it is not a real one. */
  items: () => DatedSentence[];
  /** Whether the items differ from the ones the list started with. */
  changed: () => boolean;
  setDisabled: (disabled: boolean) => void;
};
type Row = {
  id: number;
  row: HTMLElement;
  handle: HTMLElement;
  date: DateField | null;
  box: HTMLTextAreaElement;
  del: HTMLButtonElement;
};
const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
};

export function sentenceList(
  initial: readonly (string | DatedSentence)[],
  /** `limit`: characters in one item; `max`: items in the list (no more can be added). */
  options: { label: string; limit?: number; max?: number; dated?: boolean; onChange: () => void; addText?: string },
): SentenceList {
  const root = node('div', 'sl');
  const list = node('div', 'sl-rows');
  list.setAttribute?.('role', 'list');
  const add = node('button', 'sl-add', options.addText ?? '＋ 添加一条');
  add.type = 'button';
  const live = liveRegion();
  root.append(list, add, live.node);
  // Empty items of the incoming data are not rows to show; `changed` compares what is typed with the non-empty ones.
  const original = initial
    .map((item) => (typeof item === 'string' ? { date: '', text: item } : { date: item.date, text: item.text }))
    .filter(({ date, text }) => text.trim() !== '' || date !== '');
  let rows: Row[] = [];
  let seq = 0;
  let locked = false;
  const read = () => rows.map((r) => r.box.value).filter((text) => text.trim() !== '');
  const items = () =>
    rows
      .map((r) => ({ date: r.date?.value ?? '', text: r.box.value }))
      .filter(({ date, text }) => text.trim() !== '' || date !== '');
  const changed = () => JSON.stringify(items()) !== JSON.stringify(original);
  const paint = () => {
    rows.forEach((r, i) => {
      r.row.dataset.index = String(i + 1);
      r.box.setAttribute?.('aria-label', `${options.label} 第 ${i + 1} 条`);
      if (r.date) {
        r.date.input.setAttribute?.('aria-label', `${options.label} 第 ${i + 1} 条的日期`);
        // Half an item cannot be saved: the browser asks for the part that is missing.
        r.date.input.required = r.box.value.trim() !== '';
        r.box.required = r.date.input.value.trim() !== '';
      }
      r.handle.setAttribute?.('aria-label', `${options.label}第 ${i + 1} 条：拖动排序（键盘：Alt+↑ / Alt+↓）`);
      r.del.setAttribute?.('aria-label', `删除${options.label}第 ${i + 1} 条`);
      // the lone empty row is only a place to type: it has nothing to remove, so no × is shown for it
      const idle = rows.length === 1 && r.box.value === '' && !r.date?.input.value;
      r.del.disabled = locked || idle;
      r.del.dataset.idle = String(idle);
    });
    add.disabled = locked || (options.max !== undefined && rows.length >= options.max);
  };
  const touched = () => {
    paint();
    options.onChange();
  };
  const make = ({ date: day, text }: DatedSentence, enter: boolean): Row => {
    const row = node('div', options.dated ? 'sl-row is-dated' : 'sl-row');
    row.setAttribute?.('role', 'listitem');
    const id = ++seq;
    row.dataset.dragRow = '';
    row.dataset.id = String(id);
    const handle = dragHandle(options.label, 'ad-handle sl-grip');
    const date = options.dated ? dateField({ label: `${options.label}的日期`, value: day }) : null;
    const box = growBox(node('textarea'), 'one');
    box.value = text;
    if (options.limit) box.maxLength = options.limit;
    box.setAttribute?.('data-was', text);
    const del = removeButton(`删除${options.label}`, 'ad-remove sl-del');
    row.append(handle, ...(date ? [date.root] : []), box, del);
    const record: Row = { id, row, handle, date, box, del };
    date?.input.setAttribute?.('data-was', day);
    date?.input.addEventListener('input', () => {
      markDirty(date.input, date.input.value !== date.input.getAttribute('data-was'));
      touched();
    });
    box.addEventListener('input', () => {
      markDirty(box, box.value !== box.getAttribute('data-was'));
      touched();
    });
    del.addEventListener('click', () => {
      if (locked) return;
      rows = rows.filter((r) => r !== record);
      row.remove();
      // the last row is never removed from the page: an empty list shows one empty row
      if (!rows.length) {
        const blank = make({ date: '', text: '' }, false);
        rows.push(blank);
        list.append(blank.row);
      }
      touched();
    });
    if (enter) enterRow(row);
    return record;
  };
  for (const item of original.length ? original : [{ date: '', text: '' }]) {
    const r = make(item, false);
    rows.push(r);
    list.append(r.row);
  }
  add.addEventListener('click', () => {
    if (locked) return;
    const r = make({ date: '', text: '' }, true);
    rows.push(r);
    list.append(r.row);
    touched();
    (r.date?.input ?? r.box).focus?.();
  });
  dragOrder(list, {
    rows: () => rows.map((r) => r.row),
    idOf: (row) => row.dataset.id!,
    onOrder: (ids) => {
      rows = ids.map((id) => rows.find((r) => String(r.id) === id)!);
      touched();
    },
    handle: '.ad-handle',
    announce: (_row, to, total) => live.say(movedSentence(options.label, to, total)),
  });
  paint();
  return {
    node: root,
    read,
    items,
    changed,
    setDisabled: (disabled) => {
      locked = disabled;
      for (const c of root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>(
        'input,textarea,button',
      )) {
        c.dataset.locked = String(disabled);
        c.disabled = disabled;
      }
      if (!disabled) paint();
    },
  };
}

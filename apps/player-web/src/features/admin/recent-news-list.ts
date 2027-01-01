import { CORE_FIELD_MAX } from '../../../../../packages/contracts/speech-profile.ts';
import { PUBLIC_FACT_MAX_LENGTH } from '../../../../../packages/contracts/public-facts.ts';
import {
  LASTING_FIELDS,
  LASTING_FIELD_LABELS,
  RECENT_NEWS_MAX,
  RECENT_NEWS_MAX_LENGTH,
  type LastingField,
  type RecentNewsItem,
} from '../../../../../packages/contracts/recent-news.ts';
import { h } from '../cocreation/h.ts';
import { dateField, type DateField } from './ui/date-field.ts';
import { dragOrder } from './ui/drag-order.ts';
import { growBox } from './ui/grow-box.ts';
import { dragHandle, enterRow, liveRegion, movedSentence, removeButton } from './ui/item-controls.ts';
import { markDirty } from './ui/unsaved.ts';

/**
 * 近期动态 in 身份与展示: one row per item, its date and its words, and under them what stays once the item is over: the field the lasting
 * line goes into (or nothing), the words of that field it takes the place of, and the line. An empty list shows one empty row.
 */
export type RecentNewsList = {
  node: HTMLElement;
  /** The items as typed, rows with nothing in them left out. `date` is '' while it is not a real one. */
  read: () => RecentNewsItem[];
  setDisabled: (disabled: boolean) => void;
};
const LABEL = '近期动态';
type Row = {
  id: number;
  row: HTMLElement;
  handle: HTMLElement;
  date: DateField;
  text: HTMLTextAreaElement;
  field: HTMLSelectElement;
  replaces: HTMLInputElement;
  line: HTMLTextAreaElement;
  /** The two parts that only an item with a lasting line has. */
  parts: HTMLElement[];
  del: HTMLButtonElement;
};

export function recentNewsList(initial: readonly RecentNewsItem[], onChange: () => void): RecentNewsList {
  const list = h('div', { class: 'sl-rows', attrs: { role: 'list' } });
  const add = h('button', {
    class: 'sl-add',
    attrs: { type: 'button' },
    text: '＋ 添加一条',
  });
  const live = liveRegion();
  const root = h('div', { class: 'sl' }, list, add, live.node);
  let rows: Row[] = [];
  let seq = 0;
  let locked = false;

  const blank = (r: Row) => !r.date.input.value.trim() && !r.text.value.trim() && !r.field.value;
  const itemOf = (r: Row): RecentNewsItem => ({
    date: r.date.value,
    text: r.text.value.trim(),
    ...(r.field.value
      ? {
          lasting: {
            field: r.field.value as LastingField,
            text: r.line.value.trim(),
            ...(r.replaces.value.trim() ? { replaces: r.replaces.value } : {}),
          },
        }
      : {}),
  });
  const paint = () => {
    rows.forEach((r, i) => {
      const nth = `${LABEL} 第 ${i + 1} 条`;
      r.date.input.setAttribute('aria-label', `${nth}的日期`);
      r.text.setAttribute('aria-label', nth);
      r.field.setAttribute('aria-label', `${nth}过期后写进`);
      r.replaces.setAttribute('aria-label', `${nth}过期后换掉的原文`);
      r.line.setAttribute('aria-label', `${nth}过期后留下的话`);
      r.handle.setAttribute('aria-label', `${LABEL}第 ${i + 1} 条：拖动排序（键盘：Alt+↑ / Alt+↓）`);
      r.del.setAttribute('aria-label', `删除${LABEL}第 ${i + 1} 条`);
      // Half an item cannot be saved: the browser asks for the part that is missing.
      const started = !blank(r);
      r.date.input.required = started;
      r.text.required = started;
      const stays = r.field.value !== '';
      for (const part of r.parts) part.hidden = !stays;
      r.line.required = stays;
      r.line.maxLength = r.field.value === 'publicFacts' ? PUBLIC_FACT_MAX_LENGTH : CORE_FIELD_MAX;
      const idle = rows.length === 1 && !started;
      r.del.disabled = locked || idle;
      r.del.dataset.idle = String(idle);
    });
    add.disabled = locked || rows.length >= RECENT_NEWS_MAX;
  };
  const touched = () => {
    paint();
    onChange();
  };
  const make = (item: RecentNewsItem | null, enter: boolean): Row => {
    const id = ++seq;
    const handle = dragHandle(LABEL, 'ad-handle sl-grip');
    const date = dateField({
      label: `${LABEL}的日期`,
      value: item?.date ?? '',
    });
    const text = growBox(h('textarea'), 'one');
    text.value = item?.text ?? '';
    text.maxLength = RECENT_NEWS_MAX_LENGTH;
    const field = h(
      'select',
      {},
      h('option', { attrs: { value: '' }, text: '不留' }),
      ...LASTING_FIELDS.map((name) =>
        h('option', {
          attrs: { value: name },
          text: LASTING_FIELD_LABELS[name],
        }),
      ),
    );
    field.value = item?.lasting?.field ?? '';
    const replaces = h('input', { attrs: { type: 'text' } });
    replaces.value = item?.lasting?.replaces ?? '';
    replaces.maxLength = CORE_FIELD_MAX;
    const line = growBox(h('textarea'), 'one');
    line.value = item?.lasting?.text ?? '';
    const parts = [
      h('label', { class: 'rn-part' }, h('span', { text: '换掉原文' }), replaces),
      h('label', { class: 'rn-part' }, h('span', { text: '留下的话' }), line),
    ];
    const lasting = h(
      'div',
      { class: 'rn-lasting' },
      h('label', { class: 'rn-part' }, h('span', { text: '过期后写进' }), field),
      ...parts,
    );
    const del = removeButton(`删除${LABEL}`, 'ad-remove sl-del');
    const row = h(
      'div',
      { class: 'sl-row is-dated', attrs: { role: 'listitem' } },
      handle,
      date.root,
      text,
      del,
      lasting,
    );
    row.dataset.dragRow = '';
    row.dataset.id = String(id);
    const record: Row = {
      id,
      row,
      handle,
      date,
      text,
      field,
      replaces,
      line,
      parts,
      del,
    };
    for (const control of [date.input, text, field, replaces, line]) {
      const was = control.value;
      control.setAttribute('data-was', was);
      control.addEventListener(control === field ? 'change' : 'input', () => {
        markDirty(control, control.value !== was);
        touched();
      });
    }
    del.addEventListener('click', () => {
      if (locked) return;
      rows = rows.filter((r) => r !== record);
      row.remove();
      if (!rows.length) append(null, false);
      touched();
    });
    if (enter) enterRow(row);
    return record;
  };
  const append = (item: RecentNewsItem | null, enter: boolean) => {
    const record = make(item, enter);
    rows.push(record);
    list.append(record.row);
    return record;
  };
  for (const item of initial.length ? initial : [null]) append(item, false);
  add.addEventListener('click', () => {
    if (locked) return;
    const record = append(null, true);
    touched();
    record.date.input.focus?.();
  });
  dragOrder(list, {
    rows: () => rows.map((r) => r.row),
    idOf: (row) => row.dataset.id!,
    onOrder: (ids) => {
      rows = ids.map((id) => rows.find((r) => String(r.id) === id)!);
      touched();
    },
    handle: '.ad-handle',
    announce: (_row, to, total) => live.say(movedSentence(LABEL, to, total)),
  });
  paint();
  return {
    node: root,
    read: () => rows.filter((r) => !blank(r)).map(itemOf),
    setDisabled: (disabled) => {
      locked = disabled;
      for (const c of root.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement
      >('input,textarea,select,button')) {
        c.dataset.locked = String(disabled);
        c.disabled = disabled;
      }
      if (!disabled) paint();
    },
  };
}

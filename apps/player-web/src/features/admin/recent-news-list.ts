import { PUBLIC_FACT_MAX_LENGTH } from '../../../../../packages/contracts/public-facts.ts';
import {
  LASTING_FIELDS,
  LASTING_FIELD_LABELS,
  RECENT_NEWS_DAYS,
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

const LABEL = '近期动态';
/** The column of the lasting lines, and the name of one in a place without columns. */
export const LASTING_HEAD = `${RECENT_NEWS_DAYS} 天后写进永久设定`;
export const LASTING_SHORT = `${RECENT_NEWS_DAYS} 天后`;

/** A box for one line of text: the control and what goes on the page. */
type LineBox = (value: string, onEdit: () => void) => { wrap: HTMLElement; area: HTMLTextAreaElement };
const plainLine: LineBox = (value, onEdit) => {
  const area = growBox(h('textarea'), 'one');
  area.value = value;
  area.addEventListener('input', onEdit);
  return { wrap: area, area };
};

/**
 * The boxes of one item: its day, its words and the line that stays once it is over. That line needs a field to go into, so the choice
 * is under it while it has words. The old words it takes the place of cannot be typed: they are shown while the line still goes into the
 * field they stand in, and a line for another field replaces nothing.
 */
export function newsFields(item: RecentNewsItem | null, onChange: () => void, line: LineBox = plainLine) {
  const stored = item?.lasting;
  const date: DateField = dateField({ label: `${LABEL}的日期`, value: item?.date ?? '' });
  const text = line(item?.text ?? '', () => touched());
  text.area.maxLength = RECENT_NEWS_MAX_LENGTH;
  const lasting = line(stored?.text ?? '', () => touched());
  lasting.area.setAttribute('placeholder', '不留');
  // As wide as the box beside it, whatever its limit.
  lasting.area.setAttribute('data-w', 'l');
  const field: HTMLSelectElement = h(
    'select',
    { attrs: { 'aria-label': `${LABEL}过期后写进` } },
    ...LASTING_FIELDS.map((id) => h('option', { text: LASTING_FIELD_LABELS[id], attrs: { value: id } })),
  );
  field.value = stored?.field ?? 'publicFacts';
  field.addEventListener('change', () => touched());
  const picked = () => field.value as LastingField;
  const replaced = h('p', { class: 'rn-replaces' });
  const under = h('div', { class: 'rn-under' }, field, replaced);
  const replaces = () => (stored?.replaces !== undefined && picked() === stored.field ? stored.replaces : undefined);
  /** A line that is already longer than the box takes keeps its length. */
  const limit = () =>
    Math.max(
      picked() === 'publicFacts' ? PUBLIC_FACT_MAX_LENGTH : RECENT_NEWS_MAX_LENGTH,
      picked() === stored?.field ? stored.text.length : 0,
    );
  const over = () =>
    lasting.area.value.trim().length > limit() ? `${LASTING_FIELD_LABELS[picked()]}每条最多 ${limit()} 字。` : '';
  const paint = () => {
    under.hidden = lasting.area.value.trim() === '';
    lasting.area.maxLength = limit();
    lasting.area.setCustomValidity?.(over());
    const old = replaces();
    replaced.hidden = old === undefined;
    replaced.textContent = old === undefined ? '' : `替换「${old}」`;
  };
  const touched = () => {
    paint();
    onChange();
  };
  date.input.addEventListener('input', touched);
  paint();
  return {
    date,
    text,
    lasting,
    field,
    under,
    /** The sentence of a lasting line its field cannot take, or ''. */
    over,
    blank: () => !date.input.value.trim() && !text.area.value.trim() && !lasting.area.value.trim(),
    read: (): RecentNewsItem => {
      const stays = lasting.area.value.trim();
      const old = replaces();
      return {
        date: date.value,
        text: text.area.value.trim(),
        ...(stays
          ? { lasting: { field: picked(), text: stays, ...(old === undefined ? {} : { replaces: old }) } }
          : {}),
      };
    },
  };
}

/**
 * 近期动态 in 身份与展示: one row per item in three columns, its date, its words and the line that stays once it is over. An empty list
 * shows one empty row.
 */
export type RecentNewsList = {
  node: HTMLElement;
  /** The items as typed, rows with nothing in them left out. `date` is '' while it is not a real one. */
  read: () => RecentNewsItem[];
  setDisabled: (disabled: boolean) => void;
};
type Row = {
  id: number;
  row: HTMLElement;
  handle: HTMLElement;
  fields: ReturnType<typeof newsFields>;
  last: HTMLElement;
  del: HTMLButtonElement;
};

export function recentNewsList(initial: readonly RecentNewsItem[], onChange: () => void): RecentNewsList {
  const list = h('div', { class: 'sl-rows', attrs: { role: 'list' } });
  const head = h(
    'div',
    { class: 'rn-head', attrs: { 'aria-hidden': 'true' } },
    h('span', { text: '日期' }),
    h('span', { text: '发生了什么' }),
    h('span', { text: LASTING_HEAD }),
  );
  const add = h('button', {
    class: 'sl-add',
    attrs: { type: 'button' },
    text: '＋ 添加一条',
  });
  const live = liveRegion();
  const root = h('div', { class: 'sl' }, head, list, add, live.node);
  let rows: Row[] = [];
  let seq = 0;
  let locked = false;

  const paint = () => {
    rows.forEach((r, i) => {
      const nth = `${LABEL} 第 ${i + 1} 条`;
      const { date, text, lasting, under } = r.fields;
      // In the page only while there is a line to place: a row without one has no field to choose.
      if (under.hidden) under.remove();
      else if (!under.isConnected) r.last.append(under);
      date.input.setAttribute('aria-label', `${nth}的日期`);
      text.area.setAttribute('aria-label', nth);
      lasting.area.setAttribute('aria-label', `${nth}过期后留下的话`);
      r.handle.setAttribute('aria-label', `${LABEL}第 ${i + 1} 条：拖动排序（键盘：Alt+↑ / Alt+↓）`);
      r.del.setAttribute('aria-label', `删除${LABEL}第 ${i + 1} 条`);
      // Half an item cannot be saved: the browser asks for the part that is missing.
      const started = !r.fields.blank();
      date.input.required = started;
      text.area.required = started;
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
    const fields = newsFields(item, () => touched());
    const { date, text, lasting, field } = fields;
    const del = removeButton(`删除${LABEL}`, 'ad-remove sl-del');
    const last = h('div', { class: 'rn-last' }, h('div', { class: 'rn-line' }, lasting.wrap, handle, del));
    const row = h('div', { class: 'sl-row is-dated', attrs: { role: 'listitem' } }, date.root, text.wrap, last);
    row.dataset.dragRow = '';
    row.dataset.id = String(id);
    const record: Row = { id, row, handle, fields, last, del };
    for (const control of [date.input, text.area, lasting.area]) {
      const was = control.value;
      control.setAttribute('data-was', was);
      control.addEventListener('input', () => markDirty(control, control.value !== was));
    }
    const into = field.value;
    field.addEventListener('change', () => markDirty(field, field.value !== into));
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
    record.fields.date.input.focus?.();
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
    read: () => rows.filter((r) => !r.fields.blank()).map((r) => r.fields.read()),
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

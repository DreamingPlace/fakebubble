import { h } from '../../cocreation/h.ts';
import { hoverValue } from './hover-value.ts';

/**
 * The console's table, in one of two layouts. Sorting, ticks, the bulk bar and opening a row are the same code in both.
 *   grid   the "click a row → its detail opens directly BELOW that row, full table width" layout (Framework3, B): one header row, one
 *          row per record on the tracks the columns name, and under a clicked row a panel that grows by height and fades in (240 ms;
 *          the chevron turns). A second click closes it; one row is open at a time per table.
 *   table  every column is as wide as what it holds. Only the browser's own <table> sizes columns that way, so this layout is one, in
 *          the console's table card (`.admin-table`); its roles are the elements' own.
 * Cells may carry a hover value.
 */
export type OpenColumn<T> = {
  key: string;
  label: string;
  /** CSS grid track, default 1fr. */
  width?: string;
  align?: 'end';
  cell: (row: T) => string | Node;
  /** The exact value shown in the light bubble on hover / focus. */
  tip?: (row: T) => string | null | undefined;
  /** Column header hover (what the column means). */
  headTip?: string;
  mono?: boolean;
  /** The header becomes a button that sorts by `sortValue` (ascending first, then descending). */
  sortValue?: (row: T) => number | string | null;
  /** The same button for a column without a `sortValue`: it sorts by the cell's text. */
  sortable?: boolean;
};
export type BulkAction<T> = { label: string; danger?: boolean; run: (rows: T[]) => void | Promise<void> };
export type OpenTableOptions<T> = {
  /** The table's name for screen readers (in the table layout its caption, out of sight). */
  label: string;
  /** Extra classes of the table (a page's own sizing). */
  className?: string;
  columns: readonly OpenColumn<T>[];
  rowKey: (row: T) => string;
  /** Opens a row that has no detail under it (its page shows it elsewhere). */
  onRowOpen?: (row: T) => void;
  /** The gesture of `onRowOpen`: a double click (default) or a single one. Enter and Space on the row do the same. */
  openOn?: 'dblclick' | 'click';
  emptyText: string;
  /** A checkbox column (compare, bulk). Its changes are reported with the chosen keys. */
  tick?: { label: string; max?: number; onChange: (keys: string[]) => void };
  /** Acts on the ticked rows: a tick on every row, one in the header for all of them, and a bar that shows while any row is ticked. */
  bulk?: readonly BulkAction<T>[];
  rowClass?: (row: T) => string;
  /** The pointer (or keyboard focus) enters a row / leaves it again: the group under the pointer lights its members elsewhere. */
  hover?: (row: T | null) => void;
  /** Reports the open row's key (or null when closed). */
  onToggle?: (key: string | null) => void;
  /** A row that stays last whatever the sort (a 合计 row). */
  pinLast?: (row: T) => boolean;
} & (
  | {
      layout?: 'grid';
      /** Builds the detail. Without it (and without `onRowOpen`) a row is plain (no chevron, not clickable). */
      detail?: (row: T, close: () => void) => Node | Promise<Node>;
    }
  | { layout: 'table'; detail?: never }
);

const ROLES = { table: 'table', tbody: 'rowgroup', tr: 'row', th: 'columnheader', td: 'cell' } as const;

export function openTable<T>(options: OpenTableOptions<T>) {
  const native = options.layout === 'table';
  const hasDetail = !!options.detail;
  /** A part of the table: the element itself in the table layout, a box with its role in the grid. */
  const part = (
    tag: keyof typeof ROLES,
    className: string,
    attrs: Record<string, string> = {},
    ...children: Node[]
  ): HTMLElement =>
    native
      ? h(tag, { class: className, attrs: tag === 'th' ? { scope: 'col', ...attrs } : attrs }, ...children)
      : h(
          tag === 'th' || tag === 'td' ? 'span' : 'div',
          { class: className, attrs: { role: ROLES[tag], ...attrs } },
          ...children,
        );
  const names = native
    ? { cell: '', sort: 'admin-sort', headTick: 'admin-select-col', tick: 'admin-select-col' }
    : { cell: 'ot-cell', sort: 'ot-sort', headTick: '', tick: 'ot-tick' };
  const classes = (...list: (string | false | null | undefined)[]) => list.filter(Boolean).join(' ');
  const tickLabel = options.tick?.label ?? (options.bulk?.length ? '选择此行' : null);
  const tracks = [
    ...(tickLabel ? ['28px'] : []),
    ...(hasDetail ? ['20px'] : []),
    ...options.columns.map((c) => c.width ?? 'minmax(0, 1fr)'),
  ].join(' ');
  const table = native
    ? h('table', { class: classes('admin-table', options.className) }, h('caption', { text: options.label }))
    : part('table', classes('ot', options.className), { 'aria-label': options.label });
  if (!native) table.style?.setProperty('--cols', tracks);
  const head = part('tr', native ? '' : 'ot-head');
  const all = options.bulk?.length ? h('input', { attrs: { type: 'checkbox', 'aria-label': '选择全部' } }) : null;
  if (all) head.append(part('th', names.headTick, {}, all));
  else if (tickLabel) head.append(part('th', names.headTick, { 'aria-label': tickLabel }));
  if (hasDetail) head.append(part('th', '', { 'aria-hidden': 'true' }));
  let sort: { key: string; dir: 'asc' | 'desc' } | null = null;
  const sortButtons = new Map<string, { cell: HTMLElement; button: HTMLButtonElement }>();
  for (const column of options.columns) {
    const sorts = !!column.sortValue || column.sortable === true;
    const cell = part(
      'th',
      classes(names.cell, column.align === 'end' && 'is-end', sorts && !native && 'is-head-sort'),
      sorts ? { 'aria-sort': 'none' } : {},
    );
    if (sorts) {
      const button = h('button', {
        class: names.sort,
        text: column.label,
        attrs: { type: 'button', 'data-sort': column.key },
      });
      cell.append(button);
      sortButtons.set(column.key, { cell, button });
      button.addEventListener('click', () => {
        sort =
          sort?.key === column.key && sort.dir === 'asc'
            ? { key: column.key, dir: 'desc' }
            : { key: column.key, dir: 'asc' };
        paintSort();
        paint();
      });
    } else cell.textContent = column.label;
    if (column.headTip) hoverValue(cell, column.headTip);
    head.append(cell);
  }
  const paintSort = () => {
    for (const [key, entry] of sortButtons) {
      const on = sort?.key === key;
      entry.cell.setAttribute('aria-sort', on ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      if (on) entry.button.dataset.dir = sort!.dir;
      else delete entry.button.dataset.dir;
    }
  };
  const body = part('tbody', native ? '' : 'ot-body');
  const empty = h('p', { class: native ? 'admin-empty' : 'ot-empty', text: options.emptyText, hidden: true });
  if (native) table.append(h('thead', {}, head), body);
  else table.append(head, body, empty);

  const count = h('span', { class: 'admin-bulk-count' });
  const bar = options.bulk?.length
    ? h(
        'div',
        { class: 'admin-bulk-bar', hidden: true, attrs: { role: 'toolbar', 'aria-label': '批量操作' } },
        count,
        ...options.bulk.map((action) => {
          const button = h('button', {
            class: action.danger ? 'admin-danger' : 'admin-secondary',
            text: action.label,
            attrs: { type: 'button' },
          });
          button.addEventListener(
            'click',
            () => void action.run(rows.filter((row) => ticked.has(options.rowKey(row)))),
          );
          return button;
        }),
      )
    : null;
  if (bar) {
    const clear = h('button', { class: 'admin-secondary', text: '清除选择', attrs: { type: 'button' } });
    clear.addEventListener('click', () => api.clearTicks());
    bar.append(clear);
  }
  // The table layout stands in the console's table card: the bar, then the one box that scrolls.
  const root = native
    ? h('div', { class: 'admin-table-region' }, bar, h('div', { class: 'admin-table-wrap' }, table, empty))
    : bar
      ? h('div', {}, bar, table)
      : table;

  let rows: T[] = [];
  let openKey: string | null = null;
  const ticked = new Set<string>();
  const boxes = new Map<string, HTMLInputElement>();
  const paintTicks = () => {
    if (!bar || !all) return;
    const n = ticked.size;
    bar.hidden = n === 0;
    count.textContent = `已选 ${n} 项`;
    all.checked = rows.length > 0 && n === rows.length;
    all.indeterminate = n > 0 && n < rows.length;
    for (const [key, box] of boxes) box.checked = ticked.has(key);
  };
  const ticksChanged = () => {
    paintTicks();
    options.tick?.onChange([...ticked]);
  };
  all?.addEventListener('change', () => {
    ticked.clear();
    if (all.checked) for (const row of rows.slice(0, options.tick?.max)) ticked.add(options.rowKey(row));
    ticksChanged();
  });
  const items = new Map<string, { item: HTMLElement; row: HTMLElement; panel: HTMLElement; inner: HTMLElement }>();

  const settle = (panel: HTMLElement) => {
    // Once opened the panel stops clipping, so a hover bubble inside it can reach past its edge.
    setTimeout(() => {
      if (panel.dataset.state === 'open') panel.dataset.settled = 'true';
    }, 280);
  };
  const close = (key: string) => {
    const entry = items.get(key);
    if (!entry) return;
    entry.item.dataset.open = 'false';
    entry.row.setAttribute('aria-expanded', 'false');
    entry.panel.dataset.settled = 'false';
    entry.panel.dataset.state = 'closed';
    // The content leaves after the collapse so it can fade with it.
    setTimeout(() => {
      if (entry.panel.dataset.state === 'closed') entry.inner.replaceChildren();
    }, 280);
  };
  const open = async (key: string, row: T) => {
    if (openKey && openKey !== key) close(openKey);
    openKey = key;
    options.onToggle?.(key);
    const entry = items.get(key);
    if (!entry || !options.detail) return;
    entry.item.dataset.open = 'true';
    entry.row.setAttribute('aria-expanded', 'true');
    const content = await options.detail(row, () => toggle(key, row, false));
    if (openKey !== key) return;
    entry.inner.replaceChildren(content);
    entry.panel.dataset.state = 'open';
    settle(entry.panel);
  };
  const toggle = (key: string, row: T, want?: boolean) => {
    const isOpen = openKey === key;
    if (want === true && isOpen) return;
    if (isOpen) {
      close(key);
      openKey = null;
      options.onToggle?.(null);
    } else void open(key, row);
  };

  const ordered = (): T[] => {
    const column = sort ? options.columns.find((c) => c.key === sort!.key) : null;
    if (!sort || !column) return rows;
    const pinned = options.pinLast ? rows.filter(options.pinLast) : [];
    const free = options.pinLast ? rows.filter((r) => !options.pinLast!(r)) : rows;
    const sign = sort.dir === 'asc' ? 1 : -1;
    const textOf = (row: T) => {
      const value = column.cell(row);
      return typeof value === 'string' ? value : (value.textContent ?? '');
    };
    const values = new Map(free.map((row) => [row, (column.sortValue ?? textOf)(row)]));
    const sorted = [...free].sort((a, b) => {
      const x = values.get(a)!,
        y = values.get(b)!;
      if (x === y) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (
        (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'zh-CN')) * sign
      );
    });
    return [...sorted, ...pinned];
  };
  const paint = () => {
    body.replaceChildren();
    items.clear();
    boxes.clear();
    empty.hidden = rows.length > 0;
    (native ? table : head).hidden = rows.length === 0;
    for (const row of ordered()) {
      const key = options.rowKey(row);
      const activate = hasDetail ? () => toggle(key, row) : options.onRowOpen ? () => options.onRowOpen!(row) : null;
      const line = part(
        'tr',
        classes(!native && 'ot-row', !native && activate && 'is-pickable', options.rowClass?.(row)),
        {
          ...(native ? { 'data-key': key } : {}),
          ...(hasDetail ? { 'aria-expanded': 'false' } : {}),
          ...(activate ? { tabindex: '0' } : {}),
        },
      );
      if (tickLabel) {
        const box = h('input', { attrs: { type: 'checkbox', 'aria-label': tickLabel } });
        boxes.set(key, box);
        box.checked = ticked.has(key);
        box.addEventListener('click', (event) => event.stopPropagation());
        box.addEventListener('change', () => {
          if (box.checked) {
            if (options.tick?.max && ticked.size >= options.tick.max) {
              box.checked = false;
              return;
            }
            ticked.add(key);
          } else ticked.delete(key);
          ticksChanged();
        });
        line.append(part('td', names.tick, {}, box));
      }
      if (hasDetail) line.append(part('td', 'ot-chev', { 'aria-hidden': 'true' }, chevron()));
      for (const column of options.columns) {
        const value = column.cell(row);
        const cell = part('td', classes(names.cell, column.align === 'end' && 'is-end', column.mono && 'is-mono'));
        if (typeof value === 'string') cell.textContent = value;
        else cell.append(value);
        const tip = column.tip?.(row);
        if (tip) hoverValue(cell, tip);
        line.append(cell);
      }
      if (options.hover) {
        line.addEventListener('mouseenter', () => options.hover!(row));
        line.addEventListener('mouseleave', () => options.hover!(null));
        line.addEventListener('focus', () => options.hover!(row));
        line.addEventListener('blur', () => options.hover!(null));
      }
      if (activate) {
        const go = (event: Event) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest?.('button, a, input, select, textarea, .ad-tip')) return;
          activate();
        };
        line.addEventListener(hasDetail ? 'click' : (options.openOn ?? 'dblclick'), go);
        line.addEventListener('keydown', (event) => {
          const key2 = (event as KeyboardEvent).key;
          if ((key2 === 'Enter' || key2 === ' ') && event.target === line) {
            event.preventDefault();
            activate();
          }
        });
      }
      if (native) {
        body.append(line);
        continue;
      }
      const inner = h('div', { class: 'ot-inner' });
      const panel = h('div', { class: 'ot-panel', attrs: { 'data-state': 'closed' } }, inner);
      const item = h(
        'div',
        { class: 'ot-item', attrs: { role: 'rowgroup', 'data-key': key, 'data-open': 'false' } },
        line,
        panel,
      );
      items.set(key, { item, row: line, panel, inner });
      body.append(item);
    }
    paintTicks();
    // A reload keeps the open row open.
    if (openKey && items.has(openKey)) {
      const row = rows.find((r) => options.rowKey(r) === openKey)!;
      const key = openKey;
      openKey = null;
      void open(key, row);
    } else openKey = null;
  };
  const api = {
    root,
    setRows(next: readonly T[]) {
      rows = [...next];
      for (const key of [...ticked]) if (!rows.some((r) => options.rowKey(r) === key)) ticked.delete(key);
      paint();
    },
    get openKey() {
      return openKey;
    },
    /** Opens a row by key (used by deep links and the "only one" case). */
    open(key: string) {
      const row = rows.find((r) => options.rowKey(r) === key);
      if (row && openKey !== key) toggle(key, row, true);
    },
    closeAll() {
      if (openKey) {
        close(openKey);
        openKey = null;
      }
    },
    ticked: () => [...ticked],
    clearTicks() {
      ticked.clear();
      for (const box of boxes.values()) box.checked = false;
      ticksChanged();
    },
    /** Sorts from code, as a click on that column's header would. */
    sortBy(key: string, dir: 'asc' | 'desc' = 'asc') {
      sort = { key, dir };
      paintSort();
      paint();
    },
  };
  paint();
  return api;
}

const NS = 'http://www.w3.org/2000/svg';
/** The chevron of an open-below row: turns 90° when the row opens (240 ms, CSS). */
export function chevron(): SVGElement {
  const svg = (typeof document.createElementNS === 'function'
    ? document.createElementNS(NS, 'svg')
    : document.createElement('svg')) as unknown as SVGElement;
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.5');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'ot-chevron');
  const path = (typeof document.createElementNS === 'function'
    ? document.createElementNS(NS, 'path')
    : document.createElement('path')) as unknown as SVGElement;
  path.setAttribute('d', 'm9 6 6 6-6 6');
  svg.append(path);
  return svg;
}

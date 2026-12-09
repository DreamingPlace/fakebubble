import { h } from '../../cocreation/h.ts';

/**
 * Read-only facts as a definition list: label on the left, value (text or a node) on the right. A label may be a node (a short
 * label with its full meaning as a hover tip, admin audit S2).
 */
export function keyValuePanel(rows: ReadonlyArray<readonly [label: string | Node, value: string | Node | null]>) {
  const list = h('dl', { class: 'admin-kv' });
  for (const [label, value] of rows) {
    const detail = h('dd');
    if (value === null) detail.textContent = '—';
    else if (typeof value === 'string') detail.textContent = value;
    else detail.append(value);
    const term = h('dt');
    if (typeof label === 'string') term.textContent = label;
    else term.append(label);
    list.append(term, detail);
  }
  return list;
}

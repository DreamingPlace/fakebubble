import { hoverValue } from './hover-value.ts';

/**
 * Part 24b-7f: an icon-only tool button (the role rail's 新建 / 导入 / 排序). The name is its aria-label and its hover / focus tip
 * (ui/tooltip.ts, placed in the viewport so the rail's own overflow never clips it); the glyph is a 24-box stroke path. The
 * button keeps its id, its click handler and its hidden state; only what it shows changes.
 */
export const ICON_PATHS = {
  add: 'M12 5v14M5 12h14',
  import: 'M12 4v11M8 11l4 4 4-4M5 19h14',
  sort: 'M8 5v14M5 8l3-3 3 3M16 19V5M13 16l3 3 3-3',
} as const;

/** admin audit (W11): 显示未上线 on the narrow rail, an eye with a stroke through it; 收起 is the open eye. */
export const RAIL_ICON_PATHS = {
  offline:
    'M3 3l18 18M10.6 6.1A9.7 9.7 0 0 1 12 6c5 0 9 6 9 6a16 16 0 0 1-2.6 3.2M6.6 6.6C4.4 8.1 3 12 3 12s4 6 9 6a8.6 8.6 0 0 0 4.4-1.2M9.9 9.9a3 3 0 0 0 4.2 4.2',
  shown: 'M3 12s4-6 9-6 9 6 9 6-4 6-9 6-9-6-9-6zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
} as const;

/** The glyph alone (a 24-box stroke path), for a control that keeps its own label. */
export function iconGlyph(path: string, size = 18): Element {
  try {
    const NS = 'http://www.w3.org/2000/svg';
    const glyph = document.createElementNS(NS, 'svg');
    for (const [k, v] of Object.entries({
      viewBox: '0 0 24 24',
      width: String(size),
      height: String(size),
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    }))
      glyph.setAttribute(k, v);
    const shape = document.createElementNS(NS, 'path');
    shape.setAttribute('d', path);
    glyph.append(shape);
    return glyph;
  } catch {
    return document.createElement('i');
  }
}

export function iconTool(button: HTMLButtonElement, label: string, path: string): HTMLButtonElement {
  button.setAttribute('aria-label', label);
  button.className = `${button.className} ad-icon-tool`.trim();
  let glyph: Element;
  try {
    const NS = 'http://www.w3.org/2000/svg';
    glyph = document.createElementNS(NS, 'svg');
    glyph.setAttribute('viewBox', '0 0 24 24');
    glyph.setAttribute('width', '18');
    glyph.setAttribute('height', '18');
    glyph.setAttribute('fill', 'none');
    glyph.setAttribute('stroke', 'currentColor');
    glyph.setAttribute('stroke-width', '2');
    glyph.setAttribute('stroke-linecap', 'round');
    glyph.setAttribute('stroke-linejoin', 'round');
    glyph.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(NS, 'path');
    shape.setAttribute('d', path);
    glyph.append(shape);
  } catch {
    // a document without namespaced elements (the small DOMs of some component tests)
    glyph = document.createElement('i');
  }
  button.replaceChildren(glyph);
  return hoverValue(button, label, true);
}

import { GROUP_MEMBERS_MAX } from '../../../../../packages/contracts/web-groups.ts';
import { h } from '../cocreation/h.ts';

const NS = 'http://www.w3.org/2000/svg';
/** Drawn by hand like the wordmark. */
const HAND_PLUS = 'M12 4.3q.5 7.6-.1 15.4M4.3 12.3q7.6-.7 15.4-.2';

const shape = (tag: string, attrs: Record<string, string | number>, ...children: Element[]) => {
  const node = document.createElementNS(NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
  node.append(...children);
  return node;
};
export const icon = (d: string, className = '', width = 1.8) =>
  shape(
    'svg',
    {
      viewBox: '0 0 24 24',
      'aria-hidden': 'true',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': width,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      ...(className ? { class: className } : {}),
    },
    shape('path', { d }),
  );
export const plus = () => icon(HAND_PLUS, 'group-plus', 2.3);

export interface Oval {
  rx: number;
  ry: number;
  seat: number;
  /** The angle of the second seat from the top. */
  tilt: number;
}
/** Where the eight seats are, clockwise from the top, from the oval's centre. */
export function seatPoints({ rx, ry, tilt }: Oval) {
  const angles = [0, tilt, 90, 180 - tilt, 180, 180 + tilt, 270, 360 - tilt];
  return angles.map((angle) => {
    const a = (angle * Math.PI) / 180;
    return { x: rx * Math.sin(a), y: -ry * Math.cos(a) };
  });
}
/** The line of the table between the seats: it stops a little before each one. */
export function tableLine(oval: Oval) {
  const seats = seatPoints(oval);
  let line = '';
  let drawing = false;
  for (let angle = 0; angle <= 360; angle += 2) {
    const a = (angle * Math.PI) / 180;
    const x = oval.rx * Math.sin(a),
      y = -oval.ry * Math.cos(a);
    const free = seats.every((seat) => Math.hypot(x - seat.x, y - seat.y) > oval.seat / 2 + 3);
    if (free) line += `${drawing ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`;
    drawing = free;
  }
  return line;
}

/** A free place at the table: a dashed circle. */
export const freeSeat = () => {
  const r = 27;
  const dash = ((2 * Math.PI * r) / 36).toFixed(2);
  return shape(
    'svg',
    { viewBox: '0 0 58 58', 'aria-hidden': 'true', class: 'group-seat-free' },
    shape('circle', { cx: 29, cy: 29, r, 'stroke-dasharray': `${dash} ${dash}` }),
  );
};

/** The oval table. Lengths are in `--u` units, so the card and the full page scale it in CSS. `fill` puts something on each seat. */
export function table(oval: Oval, fill: (index: number) => { node: Element; tag?: 'button'; label?: string } | null) {
  const width = 2 * (oval.rx + oval.seat),
    height = 2 * (oval.ry + oval.seat);
  const root = h('div', { class: 'group-table' });
  const box = shape(
    'svg',
    { viewBox: `${-width / 2} ${-height / 2} ${width} ${height}`, 'aria-hidden': 'true', class: 'group-table-line' },
    shape('path', { d: tableLine(oval) }),
  );
  root.style.setProperty('--w', String(width));
  root.style.setProperty('--h', String(height));
  root.style.setProperty('--seat', String(oval.seat));
  root.append(box);
  const points = seatPoints(oval);
  const seats = Array.from({ length: GROUP_MEMBERS_MAX }, (_, index) => {
    const place = h('span', { class: 'group-seat' });
    place.style.setProperty('--x', points[index]!.x.toFixed(1));
    place.style.setProperty('--y', points[index]!.y.toFixed(1));
    root.append(place);
    return place;
  });
  const render = () =>
    seats.forEach((place, index) => {
      const content = fill(index);
      if (content?.tag === 'button') {
        const button = h('button', {
          class: 'group-seat-take',
          attrs: { type: 'button', 'aria-label': content.label! },
        });
        button.append(content.node);
        place.replaceChildren(button);
      } else place.replaceChildren(content?.node ?? freeSeat());
    });
  render();
  return { root, seats, render };
}

import { h } from '../cocreation/h.ts';
import { groupCopy } from './copy.ts';

export type Side = 'private' | 'group';
const SIDES: readonly Side[] = ['private', 'group'];
/** A finger that moves less than this is a tap. */
const SLIDE = 5;

/** The 私聊 / 群聊 pill: tap a side, slide the thumb, or use the arrow keys. `panels` are the ids of what each tab shows. */
export function sideSwitch(panels: Record<Side, string>, onChange: (side: Side) => void) {
  let side: Side = 'private';
  const thumb = h('span', { class: 'side-thumb', attrs: { 'aria-hidden': 'true' } });
  const tabs = SIDES.map((name) =>
    h('button', {
      class: 'side-tab',
      attrs: { type: 'button', role: 'tab', 'data-side': name, 'aria-controls': panels[name] },
      text: groupCopy[name],
    }),
  );
  const root = h(
    'div',
    { class: 'side-switch', attrs: { role: 'tablist', 'aria-label': groupCopy.sides } },
    thumb,
    ...tabs,
  );
  const paint = (at: number) => {
    root.style.setProperty('--side-at', String(at));
    tabs.forEach((tab, index) => tab.classList.toggle('is-on', index === Math.round(at)));
  };
  const show = (next: Side) => {
    const changed = side !== next;
    side = next;
    tabs.forEach((tab, index) => {
      const on = SIDES[index] === side;
      tab.setAttribute('aria-selected', String(on));
      tab.tabIndex = on ? 0 : -1;
    });
    paint(SIDES.indexOf(side));
    if (changed) onChange(side);
  };

  let slide: { pointerId: number; x: number; from: number; moved: boolean } | null = null;
  let slid = false;
  const at = (event: PointerEvent) => {
    // The thumb travels half the pill.
    const part = slide!.from + (event.clientX - slide!.x) / (root.getBoundingClientRect().width / 2);
    return Math.max(0, Math.min(1, part));
  };
  root.addEventListener('pointerdown', (event) => {
    slid = false;
    slide = { pointerId: event.pointerId, x: event.clientX, from: SIDES.indexOf(side), moved: false };
  });
  root.addEventListener('pointermove', (event) => {
    if (slide?.pointerId !== event.pointerId) return;
    if (!slide.moved && Math.abs(event.clientX - slide.x) < SLIDE) return;
    if (!slide.moved) {
      slide.moved = true;
      root.setPointerCapture?.(event.pointerId);
      root.classList.add('is-sliding');
    }
    paint(at(event));
  });
  const end = (event: PointerEvent) => {
    if (slide?.pointerId !== event.pointerId) return;
    const { moved } = slide;
    const next = moved && event.type === 'pointerup' ? SIDES[Math.round(at(event))]! : side;
    slide = null;
    root.classList.remove('is-sliding');
    if (!moved) return;
    slid = true;
    setTimeout(() => {
      slid = false;
    }, 0);
    show(next);
  };
  root.addEventListener('pointerup', end);
  root.addEventListener('pointercancel', end);
  root.addEventListener('click', (event) => {
    // The click that ends a slide is not a tap on the tab under the finger.
    if (slid) return;
    const tab = (event.target as Element | null)?.closest?.('.side-tab') as HTMLElement | null;
    if (tab) show(tab.dataset.side as Side);
  });
  root.addEventListener('keydown', (event) => {
    const to = { ArrowLeft: 'private', Home: 'private', ArrowRight: 'group', End: 'group' }[event.key] as
      | Side
      | undefined;
    if (!to) return;
    event.preventDefault();
    show(to);
    tabs[SIDES.indexOf(to)]!.focus();
  });
  show('private');
  return {
    root,
    show,
    get side() {
      return side;
    },
  };
}

import { swipeStep } from './mobile-layout.ts';

/** a touch starting within this many px of the screen's left or right edge is left to the system (edge-back). */
const EDGE_GUTTER = 24;

export interface DeckGestures {
  /** A swipe is on its way, or ended in this very event: the click that follows it is not a tap. */
  readonly dragged: boolean;
  /** A finger or the mouse is moving the deck now. */
  readonly dragging: boolean;
  /** Forgets the running swipe and puts the deck back. */
  cancel(): void;
}

/** A gesture never starts on a control, except on one that covers a whole card (`data-deck-tap`). */
const CONTROL = 'textarea,button:not([data-deck-tap]),[contenteditable="true"]';

/** The swipe (finger or mouse) and the sideways scroll that turn a deck of cards. One engine for every deck on the page. */
export function deckGestures(
  carousel: HTMLElement,
  deck: HTMLElement,
  on: {
    /** The deck takes no gesture now. */
    locked(): boolean;
    /** The deck follows the finger: how much of a card it has moved, -1 to 1, positive towards the next card. */
    drag(part: number): void;
    /** The gesture turns the deck by one card. */
    step(by: number): void;
    /** The finger is up and the deck is where it was, or the swipe turned it (`turned`). */
    rest(turned: boolean): void;
  },
): DeckGestures {
  let dragStart: { x: number; y: number; pointerId: number } | undefined;
  let dragged = false;
  let lastWheel = 0;
  carousel.addEventListener(
    'wheel',
    (event) => {
      if (on.locked()) return;
      if (event.target instanceof Element && event.target.closest(CONTROL)) return;
      if (window.getSelection()?.toString()) return;
      // Wheel deltas describe content motion, pointer deltas describe finger motion.
      // Do not turn vertical browser scrolling into a reversed horizontal swipe.
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      const dominant = event.deltaX;
      if (Math.abs(dominant) < 4) return;
      const now = performance.now();
      if (now - lastWheel < 310) return;
      lastWheel = now;
      // Only an input that moves the swiper is taken (the page's overscroll-behavior-x keeps the rest from being a "back")
      event.preventDefault();
      on.step(Math.sign(dominant));
    },
    { passive: false },
  );
  carousel.addEventListener('pointerdown', (event) => {
    if (on.locked()) return;
    if (event.target instanceof Element && event.target.closest(CONTROL)) return;
    // a touch that starts in the edge gutters belongs to the system's edge-back gesture, not to the swiper
    if (
      event.pointerType === 'touch' &&
      (event.clientX < EDGE_GUTTER || event.clientX > window.innerWidth - EDGE_GUTTER)
    )
      return;
    dragStart = { x: event.clientX, y: event.clientY, pointerId: event.pointerId };
    dragged = false;
  });
  carousel.addEventListener('pointermove', (event) => {
    if (on.locked()) return;
    if (!dragStart || event.pointerId !== dragStart.pointerId) return;
    const dx = event.clientX - dragStart.x;
    const dy = event.clientY - dragStart.y;
    if (Math.abs(dx) < 7 || Math.abs(dx) <= Math.abs(dy) * 1.15) return;
    dragged = true;
    // A swipe never leaves a text selection behind.
    window.getSelection()?.removeAllRanges();
    carousel.classList.add('is-dragging');
    if (event.pointerType === 'mouse') carousel.setPointerCapture(event.pointerId);
    deck.style.setProperty('--drag-x', `${Math.max(-110, Math.min(110, dx * 0.45))}px`);
    on.drag(-Math.max(-1, Math.min(1, dx / 320)));
  });
  const endDrag = (event: PointerEvent) => {
    if (!dragStart || event.pointerId !== dragStart.pointerId) return;
    const dx = event.clientX - dragStart.x,
      dy = event.clientY - dragStart.y;
    const step = swipeStep(dx, dy, event.type === 'pointercancel');
    dragStart = undefined;
    carousel.classList.remove('is-dragging');
    deck.style.setProperty('--drag-x', '0px');
    if (dragged && step) on.step(step);
    on.rest(dragged && step !== 0);
    if (dragged)
      setTimeout(() => {
        dragged = false;
      }, 0);
  };
  carousel.addEventListener('pointerup', endDrag);
  carousel.addEventListener('pointercancel', endDrag);
  return {
    get dragged() {
      return dragged;
    },
    get dragging() {
      return dragStart !== undefined && dragged;
    },
    cancel() {
      if (dragStart && carousel.hasPointerCapture(dragStart.pointerId))
        carousel.releasePointerCapture(dragStart.pointerId);
      dragStart = undefined;
      dragged = false;
      carousel.classList.remove('is-dragging');
      deck.style.setProperty('--drag-x', '0px');
    },
  };
}

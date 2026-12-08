/**
 * Part 44: the nickname on a home card. ONE size rule for every card: a fixed size (NAME_SIZE_MAX, a fraction of the card's width) that
 * shrinks only when the name would not fit the card's width (fit-to-width), never below NAME_SIZE_MIN. No table per length of name.
 * `--name-size` is what the card's other parts (the voice bar under the name) are placed from, as before.
 */
export const NAME_SIZE_MAX = 0.2;
export const NAME_SIZE_MIN = 0.065;

/**
 * The size for a name whose text is `naturalPx` wide at NAME_SIZE_MAX, in a name box `roomPx` wide (the card's width less the 16px it
 * keeps on each side). Text width is proportional to the size, so the fit is a plain ratio.
 */
export function fitNameSize(naturalPx: number, roomPx: number) {
  const room = roomPx;
  if (!(naturalPx > 0) || !(room > 0)) return NAME_SIZE_MAX;
  return Math.min(NAME_SIZE_MAX, Math.max(NAME_SIZE_MIN, (NAME_SIZE_MAX * room * 0.98) / naturalPx));
}

/**
 * Part 46: a change smaller than this (a fraction of the current size) is not written. The text's width is read in whole pixels, so two
 * reads of the same name differ by up to 0.5 px (0.2%); anything under this is that noise, and writing it would move the name (and the
 * voice bar placed from it) for nothing. The fit aims 2% inside the room, so skipping a 0.8% step never lets the name touch the edge.
 */
export const NAME_SIZE_EPSILON = 0.008;
/** The most times one card's fit writes without its width changing in between: a stop for anything that would not settle. */
export const NAME_FIT_WRITES = 6;

interface FitState {
  fitting: boolean;
  width: number;
  writes: number;
}
const states = new WeakMap<HTMLElement, FitState>();

/** Part 62: the most passes of "measure the real layout, scale, measure again" one fit makes (a font's widths are not exactly proportional to its size). */
const FIT_PASSES = 6;
/** Part 62: the share of the room a pass aims at once it has seen the name still overflow. */
const FIT_AIM = 0.96;
/** The text box overhangs the name box on the right by this much of the font size (its padding, undone by a negative margin: see main.css). */
const TEXT_OVERHANG_EM = 0.12;

/** Part 62: what one fit did, kept on the card element (`__fitTrace`, the last few runs) so a browser check can print it. Nothing reads it in the app. */
export interface FitStep {
  step: string;
  size: number;
  fontPx: number;
  room: number;
  textOffsetWidth: number;
  boxScrollWidth: number;
  boxClientWidth: number;
  overflow: number;
}
const TRACE_RUNS = 6;

/**
 * Fit the card's name to its width, with whatever font the device really renders it in (Part 62: Apple's PingFang SC / SF are wider than
 * the faces a Linux container has, and SF's widths are not proportional to its size, so a size worked out by a ratio can still overflow).
 *   1. measure the text's layout width with the computed font (offsetWidth: a scale animation does not change it), on ONE line;
 *   2. the size is the ratio fit (fitNameSize), written to `--name-size`;
 *   3. VERIFY on the real layout and, while the name still overflows, scale down again (at most FIT_PASSES), never below NAME_SIZE_MIN.
 *      "Overflows" is exactly what a browser check sees: `box.scrollWidth > box.clientWidth` (the box's content area; the text's 0.12em
 *      overhang on the right counts), and the text's own width against the room;
 *   4. if it still overflows, WRAP: `data-wrap` on the name box lets it take a second line (never an ellipsis, never a clip), and
 *      `--name-lines` moves what is placed below it (the voice bar).
 * It writes `--name-size` and `--name-lines` only when they change by more than NAME_SIZE_EPSILON; it does not re-enter itself. Skipped
 * while the card has no width yet.
 */
export function fitCardName(card: HTMLElement) {
  const state = states.get(card) ?? { fitting: false, width: 0, writes: 0 };
  states.set(card, state);
  if (state.fitting) return;
  const face = card.querySelector<HTMLElement>('.card-face:not(.face-reserve)');
  const box = face?.querySelector<HTMLElement>('.face-name');
  const text = box?.querySelector<HTMLElement>('.face-name-text');
  if (!face || !box || !text) return;
  state.fitting = true;
  const trace: FitStep[] = [];
  try {
    // the room is the face's own content width (its width less its padding), and never more than the name box's CONTENT width (its
    // clientWidth less its own padding): neither depends on the name
    const faceStyle = getComputedStyle(face);
    let room = face.clientWidth - Number.parseFloat(faceStyle.paddingLeft) - Number.parseFloat(faceStyle.paddingRight);
    if (box.clientWidth > 0) {
      const boxStyle = getComputedStyle(box);
      room = Math.min(
        room,
        box.clientWidth -
          Number.parseFloat(boxStyle.paddingLeft || '0') -
          Number.parseFloat(boxStyle.paddingRight || '0'),
      );
    }
    if (!(room > 0)) return;
    if (Math.abs(room - state.width) > 0.5) {
      state.width = room;
      state.writes = 0; // the card changed width: the fit may write again
    }
    // the natural (one-line) width is measured with the wrap OFF; the verdict below puts it back
    box.removeAttribute('data-wrap');
    const readPx = () => Number.parseFloat(getComputedStyle(box).fontSize);
    // layout widths, not bounding rects: the name pops in with a scale animation, which a rect would include
    const footprint = () => text.offsetWidth - 2 * 0.12 * readPx();
    /** How far the name is past what a browser check accepts, in px (<= 0: it fits), by both measures. */
    const overflow = () => {
      const own = footprint() + TEXT_OVERHANG_EM * readPx() - room;
      // the box's own scroll width says the same, but only where the box is as wide as the room (a card whose name box shrinks to its text
      // always shows the text's 0.12em overhang there, and that is not a name too wide for the card)
      const seen = box.clientWidth >= room - 1 ? box.scrollWidth - box.clientWidth : Number.NEGATIVE_INFINITY;
      return Math.max(own, seen);
    };
    const note = (step: string, size: number) =>
      trace.push({
        step,
        size,
        fontPx: readPx(),
        room,
        textOffsetWidth: text.offsetWidth,
        boxScrollWidth: box.scrollWidth,
        boxClientWidth: box.clientWidth,
        overflow: overflow(),
      });
    const fontPx = readPx();
    if (!(fontPx > 0)) return;
    note('start', fontPx / room);
    const natural = (footprint() * (NAME_SIZE_MAX * room)) / fontPx; // the text's width at NAME_SIZE_MAX
    let size = fitNameSize(natural, room);
    const current = fontPx / room;
    if (Math.abs(size - current) > NAME_SIZE_EPSILON * current && state.writes < NAME_FIT_WRITES) {
      state.writes += 1;
      card.style.setProperty('--name-size', String(Math.round(size * 10000) / 10000));
    } else size = current;
    note('ratio', size);
    // verify on the real layout, with the font that is really rendered
    for (let pass = 1; pass <= FIT_PASSES; pass += 1) {
      if (overflow() <= 0 || size <= NAME_SIZE_MIN + 1e-6) break;
      const width = footprint() + TEXT_OVERHANG_EM * readPx();
      size = Math.max(NAME_SIZE_MIN, Math.min(size, (size * room * FIT_AIM) / width));
      card.style.setProperty('--name-size', String(Math.round(size * 10000) / 10000));
      note(`verify ${pass}`, size);
    }
    // still too wide: a second line, whole
    let lines = 1;
    if (overflow() > 0) {
      box.setAttribute('data-wrap', '2');
      lines = Math.max(1, Math.round(box.offsetHeight / (readPx() * 0.95)));
      note('wrap', size);
    }
    if (card.style.getPropertyValue('--name-lines') !== String(lines))
      card.style.setProperty('--name-lines', String(lines));
  } finally {
    state.fitting = false;
    const holder = card as unknown as { __fitTrace?: FitStep[][] };
    holder.__fitTrace = [...(holder.__fitTrace ?? []), trace].slice(-TRACE_RUNS);
  }
}

/**
 * Fit now, when the card's WIDTH changes, and when the fonts have arrived (a font changes the width of the text). Only the card's own
 * face is observed for size: never the text, whose size this very function sets.
 */
export function watchCardName(card: HTMLElement) {
  if (watching.has(card)) return;
  watching.add(card);
  const fit = () => fitCardName(card);
  const face = card.querySelector<HTMLElement>('.card-face:not(.face-reserve)');
  if (face && typeof ResizeObserver !== 'undefined') {
    let width = -1;
    new ResizeObserver(() => {
      if (Math.abs(face.clientWidth - width) < 0.5) return; // a change of height, or of nothing, is not a reason to fit
      width = face.clientWidth;
      fit();
    }).observe(face);
  }
  // the name itself changing (a rename while the page is open) is a change of WORDS, seen by a mutation observer: that is not a size,
  // so setting --name-size can never wake it
  const text = card.querySelector<HTMLElement>('.face-name-text');
  if (text && typeof MutationObserver !== 'undefined')
    new MutationObserver(fit).observe(text, { characterData: true, childList: true, subtree: true });
  void document.fonts?.ready.then(fit);
  // a face that loads late (the device's Latin face is fetched when the first name uses it) changes the text's width
  document.fonts?.addEventListener?.('loadingdone', fit);
  fit();
}
const watching = new WeakSet<HTMLElement>();

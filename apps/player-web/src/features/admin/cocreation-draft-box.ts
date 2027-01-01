import {
  ADOPT_DEFAULT_SITUATION,
  ADOPT_ERROR_TEXT,
  ADOPT_TEXT_MAX,
  CocreationAdoptError,
  withRecentNews,
  type AdoptField,
  type AdoptTarget,
} from '../../../../../packages/contracts/cocreation-adopt.ts';
import { COCREATION_LIMITS } from '../../../../../packages/contracts/cocreation-cards.ts';
import { DAILY_LIFE_KEY, DAY_PART_MAX, type DayPart } from '../../../../../packages/contracts/cocreation-day.ts';
import { PUBLIC_FACTS_MAX, validPublicFact } from '../../../../../packages/contracts/public-facts.ts';
import {
  CORE_FIELDS,
  CORE_FIELD_KEYS,
  CORE_FIELD_MAX,
  EXAMPLES_PER_SITUATION_MAX,
  SPEECH_PROFILE_ERROR_TEXT,
  isSpeechSituation,
} from '../../../../../packages/contracts/speech-profile.ts';
import { h } from '../cocreation/h.ts';
import { BOUNDARY_LABELS } from './character-canon.ts';
import { fitBox, growBox, type GrowKind } from './ui/grow-box.ts';

/**
 * the right side of 共创收件箱. It shows the CURRENT draft text of the target field as ONE editable box, and 加入草稿
 * inserts the player's note INTO that text: at the caret (or, when the administrator never clicked in the box, at the end on its own
 * line). The inserted passage is highlighted for a moment and stays ordinary text: it can be moved, cut or rewritten before 保存草稿.
 * A list-shaped field is a column of cards, and so are the named parts of 边界; the note goes into the card that holds the caret, else
 * the last card. 示例对话 and 公开资料 are lists of whole entries: with no caret the note becomes an entry of its own, because joined to
 * another one it would be neither. Saving builds the field's new value from the boxes (a card nobody touched is re-emitted exactly as
 * it came in) and hands it to the page, which uses the existing compare-and-swap draft save. 近期动态 is one box for the NEW item, dated
 * `today`; the stored items are edited in the 角色工作台.
 */
type Template = {
  persona?: string;
  publicFacts?: unknown;
  recentNews?: unknown;
  authorCanon?: { settings?: Record<string, unknown> };
} & Record<string, unknown>;
export type NoteSource = { text: string } | { player: string; replies: string[] };
type Example = { situation?: string; player?: string; reply?: string[] };

/**
 * text: one box. strings / examples: cards. parts: one labelled card per named part. unsupported: the field holds something this box
 * cannot show (nothing is changed).
 */
export type BoxKind = 'text' | 'strings' | 'examples' | 'parts' | 'unsupported';
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isParts = (value: unknown): value is Record<string, string> =>
  isObject(value) && Object.values(value).every((text) => typeof text === 'string');
const isExamples = (value: unknown): value is Example[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      isObject(item) &&
      Object.keys(item).every((key) => key === 'situation' || key === 'player' || key === 'reply') &&
      (item.situation === undefined || typeof item.situation === 'string') &&
      (item.player === undefined || typeof item.player === 'string') &&
      (item.reply === undefined || isStrings(item.reply)),
  );

const TEXT_ONLY = new Set<AdoptField>(['persona']);
const LISTS = new Set<AdoptField>(['publicFacts', 'interests', 'boundaries', 'personalityLayers', 'fictionalPeople']);
/** `part` names the one part of 一天的安排 a `dailyLife` box shows. */
const raw = (template: Template | null, field: AdoptTarget, part?: DayPart): unknown => {
  if (field === 'dailyLife') {
    const record = template?.authorCanon?.settings?.[DAILY_LIFE_KEY];
    return part && isObject(record) ? record[part] : record === undefined ? undefined : record;
  }
  if (field === 'recentNews') return undefined;
  return field === 'persona' || field === 'publicFacts' ? template?.[field] : template?.authorCanon?.settings?.[field];
};

export function boxKind(template: Template | null, field: AdoptTarget, part?: DayPart): BoxKind {
  // the box holds the new item only, so what is stored never decides its shape
  if (field === 'recentNews') return 'text';
  const value = raw(template, field, part);
  // 一天的安排: one text box per part; a stored value that is not a record of texts is left alone.
  if (field === 'dailyLife') {
    const record = template?.authorCanon?.settings?.[DAILY_LIFE_KEY];
    if (record !== undefined && !isObject(record)) return 'unsupported';
    return value === undefined || typeof value === 'string' ? 'text' : 'unsupported';
  }
  if (field === 'dialogueExamples') return value === undefined || isExamples(value) ? 'examples' : 'unsupported';
  if (TEXT_ONLY.has(field)) return typeof value === 'string' || value === undefined ? 'text' : 'unsupported';
  if (field === 'boundaries' && isParts(value)) return 'parts';
  if (LISTS.has(field)) return value === undefined || isStrings(value) ? 'strings' : 'unsupported';
  // the four fields of the 核心卡: one text, or a list of short items.
  if (value === undefined || typeof value === 'string') return 'text';
  return isStrings(value) ? 'strings' : 'unsupported';
}

/** The template with ONE field replaced by what the boxes hold. Pure: nothing else in the template is touched. */
export function withField<T extends object>(template: T, field: AdoptTarget, next: unknown, part?: DayPart): T {
  const copy = structuredClone(template) as unknown as Template;
  if (field === 'dailyLife') {
    // One part of the record changes; an emptied part is removed, and an empty record with it.
    const text = typeof next === 'string' ? next.trim() : '';
    if (!part || (text === '' && !copy.authorCanon?.settings?.[DAILY_LIFE_KEY])) return copy as unknown as T;
    const canon = (copy.authorCanon ??= { kind: 'author_canon', settings: {} } as unknown as NonNullable<
      Template['authorCanon']
    >);
    const settings = (canon.settings ??= {});
    const record = (isObject(settings[DAILY_LIFE_KEY]) ? settings[DAILY_LIFE_KEY] : {}) as Record<string, unknown>;
    if (text === '') delete record[part];
    else record[part] = text;
    if (Object.keys(record).length === 0) delete settings[DAILY_LIFE_KEY];
    else settings[DAILY_LIFE_KEY] = record;
    return copy as unknown as T;
  }
  if (field === 'persona') {
    copy.persona = String(next);
    return copy as unknown as T;
  }
  if (field === 'publicFacts' || field === 'recentNews') {
    if (next === undefined) delete copy[field];
    else copy[field] = next;
    return copy as unknown as T;
  }
  // Nothing to write and no canon yet: the template stays exactly as it came in.
  if (next === undefined && !copy.authorCanon) return copy as unknown as T;
  const canon = (copy.authorCanon ??= { kind: 'author_canon', settings: {} } as unknown as NonNullable<
    Template['authorCanon']
  >);
  const settings = (canon.settings ??= {});
  if (next === undefined) delete settings[field];
  else settings[field] = next;
  return copy as unknown as T;
}

export const DRAFT_BOX_ERROR = {
  EXAMPLE_INVALID: '对话示例需要情境、玩家的话，以及一到两句角色的回复，且每句不超过限制长度。',
  UNSUPPORTED: ADOPT_ERROR_TEXT.ADOPT_FIELD_SHAPE_UNSUPPORTED!,
  DAILY_TOO_LONG: '这一栏太长了，请先精简（早上到深夜每栏最多 300 字，一整天的故事最多 800 字）。',
} as const;

/** The limit one joined text of this field is over, as the sentence to show; null when it fits. */
export function textOver(field: AdoptTarget, text: string, part?: DayPart): string | null {
  const length = [...text.trim()].length;
  if (field === 'dailyLife') return part && length > DAY_PART_MAX[part] ? DRAFT_BOX_ERROR.DAILY_TOO_LONG : null;
  const core = CORE_FIELDS.some((name) => CORE_FIELD_KEYS[name] === field);
  return core && length > CORE_FIELD_MAX ? SPEECH_PROFILE_ERROR_TEXT.PROFILE_CARD_TOO_LONG! : null;
}

const HIGHLIGHT_MS = 1500;
const MOTION_MS = 200;
/** What stays visible above a coloured piece a box is scrolled to. */
const MARK_TOP = 12;

/** A piece of a box's text, and the class of the colour under it. */
export type MarkedText = { text: string; mark?: string };

/** A box that shows where a passage is (a mirror under the text) and grows with its content. */
export function textBox(value: string, label: string, readOnly: boolean, onEdit: () => void, kind: GrowKind = 'para') {
  const mirror = h('div', { class: 'cc-mirror', attrs: { 'aria-hidden': 'true' } });
  // The shared growing box (10 lines, then it scrolls inside); the mirror under it follows its height.
  const area = growBox(h('textarea', { class: 'cc-area', attrs: { 'aria-label': label, 'data-was': value } }), kind);
  area.value = value;
  if (readOnly) area.setAttribute('readonly', '');
  const wrap = h('div', { class: 'cc-area-wrap' }, mirror, area);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const grow = () => fitBox(area);
  const clearMark = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    mirror.replaceChildren();
  };
  area.addEventListener('input', () => {
    clearMark();
    grow();
    onEdit();
  });
  area.addEventListener('scroll', () => {
    mirror.scrollTop = area.scrollTop;
  });
  const api = {
    wrap,
    area,
    /** Colours pieces of the text until the next edit; together the pieces are the whole text. */
    paint(pieces: readonly MarkedText[]) {
      clearMark();
      // The mirror's last line has the height of the box's: a text that ends in a line break needs something after it.
      mirror.replaceChildren(
        ...pieces.map(({ text, mark }) => (mark ? h('mark', { class: mark, text }) : text)),
        '\u200b',
      );
      mirror.scrollTop = area.scrollTop;
    },
    /** Scrolls the box to its first coloured piece. */
    toMark() {
      const first = mirror.querySelector<HTMLElement>('mark');
      if (!first) return;
      area.scrollTop = Math.max(0, first.offsetTop - MARK_TOP);
    },
    /** Puts `note` into the text at `at` (the caret) and lights it for a moment. */
    insert(note: string, at: number | 'end') {
      const current = area.value;
      let position = typeof at === 'number' ? Math.min(Math.max(at, 0), current.length) : current.length;
      let piece = note;
      if (at === 'end' && current !== '' && !current.endsWith('\n')) piece = `\n${note}`;
      const before = current.slice(0, position);
      const after = current.slice(position);
      area.value = `${before}${piece}${after}`;
      const start = position + (piece.length - note.length);
      const end = start + note.length;
      position = end;
      grow();
      area.focus?.();
      area.setSelectionRange?.(position, position);
      onEdit();
      // The highlight: the same text drawn under the box with the passage in a <mark> (it fades in and out over the select motion).
      const lit = h('mark', { class: 'cc-hit', text: note });
      mirror.replaceChildren(before + piece.slice(0, piece.length - note.length), lit, `${after}​`);
      mirror.scrollTop = area.scrollTop;
      setTimeout(() => lit.classList.add('is-on'), 16);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        lit.classList.remove('is-on');
        timer = setTimeout(clearMark, MOTION_MS + 40);
      }, HIGHLIGHT_MS);
    },
    caret: () => area.selectionStart ?? area.value.length,
  };
  setTimeout(grow, 0);
  return api;
}

export type DraftBox = {
  root: HTMLElement;
  /** Inserts the note; false when this field cannot take it. */
  insert(): boolean;
  dirty(): boolean;
  /** The sentence of the limit the edited text is over right now, or null. The page shows it while typing; `result` refuses it. */
  over(): string | null;
  /** The field's new value (undefined: the field stays as it is / is absent), or an error text. */
  result(): { ok: true; value: unknown } | { ok: false; error: string };
};

export function draftBox(options: {
  template: Template | null;
  field: AdoptTarget;
  /** With field 'dailyLife': the part of 一天的安排 this box holds. */
  part?: DayPart;
  /** With field 'recentNews': the day the new item gets (YYYY-MM-DD, the character's own calendar). */
  today?: string;
  source: NoteSource;
  character: string;
  readOnly: boolean;
  onEdit: () => void;
}): DraftBox {
  const { template, field, source, onEdit } = options;
  const kind = boxKind(template, field, options.part);
  const original = raw(template, field, options.part);
  const noteText =
    'text' in source
      ? source.text
      : [`玩家：${source.player}`, ...source.replies.map((r) => `${options.character}：${r}`)].join('\n');
  // Every text control of the box, with the card it belongs to: the caret is looked for here.
  let touched = false;
  let lastFocus: { control: HTMLInputElement | HTMLTextAreaElement; card: number } | null = null;
  const root = h('div', { class: `cc-draft-field is-${kind}` });

  if (kind === 'unsupported') {
    root.append(h('p', { class: 'cc-target-empty', text: DRAFT_BOX_ERROR.UNSUPPORTED }));
    return {
      root,
      insert: () => false,
      dirty: () => false,
      over: () => null,
      result: () => ({ ok: false, error: DRAFT_BOX_ERROR.UNSUPPORTED }),
    };
  }

  if (kind === 'text') {
    const text = textBox(
      typeof original === 'string' ? original : '',
      field === 'recentNews' ? '新的一条近期动态' : '草稿里这个字段的现有内容',
      options.readOnly,
      onEdit,
    );
    for (const type of ['focus', 'click', 'keyup', 'select']) text.area.addEventListener(type, () => (touched = true));
    root.append(text.wrap);
    const was = typeof original === 'string' ? original : '';
    /** 近期动态 with the typed item added to what is stored, or the sentence of why it does not fit; undefined while the box is empty. */
    const news = (): { value: unknown } | { error: string } | undefined => {
      if (field !== 'recentNews' || text.area.value.trim() === '') return undefined;
      try {
        return { value: withRecentNews(template?.recentNews, text.area.value, options.today!) };
      } catch (error) {
        if (!(error instanceof CocreationAdoptError)) throw error;
        return { error: ADOPT_ERROR_TEXT[error.code]! };
      }
    };
    const over = () => {
      const added = news();
      return added && 'error' in added ? added.error : textOver(field, text.area.value, options.part);
    };
    return {
      root,
      insert() {
        if (options.readOnly) return false;
        text.insert(noteText, touched ? text.caret() : 'end');
        return true;
      },
      dirty: () => text.area.value !== was,
      over,
      result() {
        const error = over();
        if (error) return { ok: false, error };
        if (field === 'recentNews') {
          const added = news();
          if (added && 'value' in added) return { ok: true, value: added.value };
          return { ok: false, error: added?.error ?? ADOPT_ERROR_TEXT.ADOPT_TEXT_REQUIRED! };
        }
        return { ok: true, value: text.area.value === '' && original === undefined ? undefined : text.area.value };
      },
    };
  }

  type Card = { index: number; boxes: ReturnType<typeof textBox>[]; inputs: HTMLInputElement[]; node: HTMLElement };
  const cards: Card[] = [];
  const track = (control: HTMLInputElement | HTMLTextAreaElement, index: number) => {
    for (const type of ['focus', 'click', 'keyup', 'select'])
      control.addEventListener(type, () => {
        touched = true;
        lastFocus = { control, card: index };
      });
  };

  /**
   * The card a note of its own goes into. It is in the box from the start, hidden, so that the number of controls never changes: the
   * text kept in this browser is put back control by control, and a card that gets text that way shows itself.
   */
  const spare = (card: HTMLElement, controls: readonly HTMLElement[], filled: () => boolean) => {
    card.hidden = true;
    card.classList.add('is-new');
    const show = () => {
      card.hidden = false;
    };
    for (const control of controls) control.addEventListener('input', () => filled() && show());
    return show;
  };

  if (kind === 'parts') {
    const stored = original as Record<string, string>;
    const names = [...new Set([...Object.keys(stored), ...BOUNDARY_LABELS])];
    names.forEach((name, index) => {
      const box = textBox(stored[name] ?? '', name, options.readOnly, onEdit);
      track(box.area, index);
      const label = h('label', { class: 'cc-lab' }, h('span', { text: name }), box.wrap);
      cards.push({ index, boxes: [box], inputs: [], node: h('div', { class: 'cc-draft-card' }, label) });
    });
    root.append(...cards.map((card) => card.node));
    const textAt = (index: number) => cards[index]!.boxes[0]!.area.value;
    const changed = (name: string, index: number) => textAt(index) !== (stored[name] ?? '');
    const over = () =>
      names.some((name, index) => changed(name, index) && [...textAt(index).trim()].length > ADOPT_TEXT_MAX)
        ? ADOPT_ERROR_TEXT.ADOPT_PART_TOO_LONG!
        : null;
    return {
      root,
      insert() {
        if (options.readOnly) return false;
        const box = cards[lastFocus?.card ?? cards.length - 1]!.boxes[0]!;
        box.insert(noteText, lastFocus ? box.caret() : 'end');
        return true;
      },
      dirty: () => names.some(changed),
      over,
      result() {
        const error = over();
        if (error) return { ok: false, error };
        // An untouched part keeps its place and its text; an emptied one goes away.
        const next = { ...stored };
        names.forEach((name, index) => {
          if (!changed(name, index)) return;
          if (textAt(index).trim() === '') delete next[name];
          else next[name] = textAt(index);
        });
        return { ok: true, value: Object.keys(next).length ? next : undefined };
      },
    };
  }

  if (kind === 'strings') {
    const facts = field === 'publicFacts';
    const items = (Array.isArray(original) ? original : typeof original === 'string' ? [original] : []) as string[];
    // A character with none still shows one empty card, so there is always a box to write in; an untouched empty card is not saved.
    const shown = facts || !items.length ? [...items, ''] : items;
    let showSpare = () => {};
    shown.forEach((item, index) => {
      const box = textBox(item, `第 ${index + 1} 条`, options.readOnly, onEdit);
      track(box.area, index);
      const node = h('div', { class: 'cc-draft-card' }, box.wrap);
      if (items.length && index === items.length)
        showSpare = spare(node, [box.area], () => box.area.value.trim() !== '');
      cards.push({ index, boxes: [box], inputs: [], node });
    });
    root.append(...cards.map((card) => card.node));
    const dirty = () => cards.some((card, i) => card.boxes[0]!.area.value !== (items[i] ?? ''));
    const filled = () => cards.map((card) => card.boxes[0]!.area.value).filter((value) => value.trim() !== '');
    const over = () => {
      if (!facts) return textOver(field, filled().join('\n'));
      if (filled().length > PUBLIC_FACTS_MAX) return ADOPT_ERROR_TEXT.ADOPT_FACTS_FULL!;
      return filled().every((fact) => validPublicFact(fact.trim())) ? null : ADOPT_ERROR_TEXT.ADOPT_FACT_INVALID!;
    };
    return {
      root,
      insert() {
        if (options.readOnly) return false;
        const card = lastFocus ? cards[lastFocus.card]! : cards[cards.length - 1]!;
        if (!lastFocus) showSpare();
        const box = card.boxes[0]!;
        const useCaret = touched && lastFocus?.card === card.index;
        box.insert(noteText, useCaret ? box.caret() : 'end');
        return true;
      },
      dirty,
      over,
      result() {
        const error = over();
        if (error) return { ok: false, error };
        // 公开资料 is stored trimmed, and never as an empty list.
        if (facts) return { ok: true, value: filled().length ? filled().map((fact) => fact.trim()) : undefined };
        const next: string[] = [];
        cards.forEach((card, i) => {
          const value = card.boxes[0]!.area.value;
          if (i < items.length) {
            if (value === items[i]) next.push(items[i]!);
            else if (value.trim() !== '') next.push(value);
          } else if (value.trim() !== '') next.push(value);
        });
        if (!items.length && !next.length) return { ok: true, value: undefined };
        // A field that was one text and is now a list of one is kept a text.
        if (typeof original === 'string') return { ok: true, value: next.join('\n') };
        return { ok: true, value: next };
      },
    };
  }

  // examples
  const items = (Array.isArray(original) ? original : []) as Example[];
  const shown: Example[] = [...items, { situation: '', player: '', reply: [] }];
  let showSpare = () => {};
  type Row = {
    situation: HTMLInputElement | null;
    player: HTMLInputElement;
    reply: ReturnType<typeof textBox>;
  };
  const rows: Row[] = [];
  const lab = (text: string, node: HTMLElement) => h('label', { class: 'cc-lab' }, h('span', { text }), node);
  shown.forEach((example, index) => {
    const edit = () => onEdit();
    let situation: HTMLInputElement | null = null;
    if (example.situation !== undefined) {
      situation = h('input', {
        attrs: { type: 'text', 'aria-label': '情境', maxlength: '100', 'data-was': example.situation ?? '' },
      });
      situation.value = example.situation ?? '';
      situation.addEventListener('input', edit);
      track(situation, index);
    }
    const player = h('input', {
      attrs: {
        type: 'text',
        'aria-label': '玩家说',
        maxlength: String(COCREATION_LIMITS.dialoguePlayer),
        'data-was': example.player ?? '',
      },
    });
    player.value = example.player ?? '';
    player.addEventListener('input', edit);
    track(player, index);
    const reply = textBox(
      (example.reply ?? []).join('\n'),
      `${options.character}回复（一句一行）`,
      options.readOnly,
      onEdit,
    );
    track(reply.area, index);
    if (options.readOnly) {
      situation?.setAttribute('readonly', '');
      player.setAttribute('readonly', '');
    }
    rows.push({ situation, player, reply });
    const node = h(
      'div',
      { class: 'cc-draft-card is-example' },
      situation ? lab('情境', situation) : null,
      lab('玩家说', player),
      lab(`${options.character}回复`, reply.wrap),
    );
    if (items.length && index === items.length)
      showSpare = spare(node, [situation!, player, reply.area], () =>
        [situation!, player, reply.area].some((control) => control.value.trim() !== ''),
      );
    cards.push({ index, boxes: [reply], inputs: [...(situation ? [situation] : []), player], node });
  });
  root.append(...cards.map((card) => card.node));
  const flash = (control: HTMLInputElement) => {
    control.classList.add('is-just-added');
    setTimeout(() => control.classList.remove('is-just-added'), HIGHLIGHT_MS);
  };
  const putInInput = (control: HTMLInputElement, piece: string, caret: boolean) => {
    const current = control.value;
    const at = caret ? Math.min(control.selectionStart ?? current.length, current.length) : current.length;
    const glue = !caret && current !== '' ? ' ' : '';
    control.value = `${current.slice(0, at)}${glue}${piece}${current.slice(at)}`;
    control.focus?.();
    const after = at + glue.length + piece.length;
    control.setSelectionRange?.(after, after);
    flash(control);
    onEdit();
  };
  const rowChanged = (row: Row, i: number) => {
    const was = items[i];
    return (
      (row.situation?.value ?? '') !== (was?.situation ?? '') ||
      row.player.value !== (was?.player ?? '') ||
      row.reply.area.value !== (was?.reply ?? []).join('\n')
    );
  };
  const linesOf = (row: Row) => row.reply.area.value.split('\n').filter((line) => line.trim() !== '');
  const situationOf = (row: Row, i: number) =>
    (row.situation ? row.situation.value : (items[i]?.situation ?? '')).trim();
  const isBlank = (row: Row) =>
    !row.player.value.trim() && !linesOf(row).length && !(row.situation?.value ?? '').trim();
  const over = () => {
    const edited = rows.filter(rowChanged);
    const tooLong = edited.some(
      (row) =>
        [...row.player.value.trim()].length > COCREATION_LIMITS.dialoguePlayer ||
        linesOf(row).length > COCREATION_LIMITS.dialogueReplies ||
        linesOf(row).some((line) => [...line.trim()].length > COCREATION_LIMITS.dialogueReply),
    );
    if (tooLong) return SPEECH_PROFILE_ERROR_TEXT.PROFILE_EXAMPLE_INVALID!;
    // Only a situation this edit adds to can be over: a stored group that is already too large is not this note's doing.
    const situations = rows.map(situationOf);
    const added = situations.filter((name, i) => isSpeechSituation(name) && name !== (items[i]?.situation ?? ''));
    return added.some((name) => situations.filter((other) => other === name).length > EXAMPLES_PER_SITUATION_MAX)
      ? SPEECH_PROFILE_ERROR_TEXT.PROFILE_SITUATION_FULL!
      : null;
  };
  return {
    root,
    insert() {
      if (options.readOnly) return false;
      if (!lastFocus) showSpare();
      const index = lastFocus ? lastFocus.card : rows.length - 1;
      const row = rows[index]!;
      const here = lastFocus && lastFocus.card === index && touched ? lastFocus.control : null;
      const player = 'text' in source ? source.text : source.player;
      const replies = 'text' in source ? source.text : source.replies.join('\n');
      if (row.situation && row.situation.value.trim() === '') {
        row.situation.value = ADOPT_DEFAULT_SITUATION;
      }
      if (here === row.player) putInInput(row.player, player, true);
      else if (here === row.reply.area) row.reply.insert(replies, row.reply.caret());
      else if (here === row.situation) putInInput(row.situation!, player, true);
      else if ('text' in source) row.reply.insert(source.text, 'end');
      else {
        // A conversation note fills both: what the player said, and what the character answered.
        putInInput(row.player, source.player, false);
        row.reply.insert(replies, 'end');
      }
      return true;
    },
    dirty: () => rows.some(rowChanged),
    over,
    result() {
      const error = over();
      if (error) return { ok: false, error };
      const next: Example[] = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        if (i < items.length && !rowChanged(row, i)) {
          next.push(items[i]!);
          continue;
        }
        const lines = linesOf(row);
        if (isBlank(row) && i >= items.length) continue;
        const situation = (row.situation?.value ?? '').trim();
        const playerText = row.player.value.trim();
        const valid =
          (row.situation === null || (situation !== '' && [...situation].length <= 100)) &&
          playerText !== '' &&
          lines.length >= 1;
        if (!valid) return { ok: false, error: DRAFT_BOX_ERROR.EXAMPLE_INVALID };
        next.push({
          ...(row.situation ? { situation } : {}),
          player: playerText,
          reply: lines.map((line) => line.trim()),
        });
      }
      if (!items.length && !next.length) return { ok: true, value: undefined };
      return { ok: true, value: next };
    },
  };
}

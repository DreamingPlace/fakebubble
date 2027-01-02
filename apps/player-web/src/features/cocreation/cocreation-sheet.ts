/**
 * 共创 sheet: a ring of cards about one official character. First the relationship card (the first step of that flow, shown directly),
 * then five theme cards, then the fixed card 「{name}的一天都会干什么？」 (six optional parts); after the last comes the first again. The
 * ring turns with the chat cards' own gestures and arithmetic. Each text theme shows ONE question picked at random from the
 * character's enabled wording pool (the plain default of the theme when the pool is empty), when the sheet opens and on ↻.
 * 「他会怎么回」 has a fixed question and two boxes, a situation and the character's line; it is handed over only with both.
 * The player writes what they like, skips the rest, and hands everything written so far over in one go; the note records the theme and the
 * exact question shown. Nothing is reviewed or answered; the only feedback is a thank-you. Drafts live in memory only (never
 * localStorage), so they survive closing the sheet but not a page reload.
 */
import {
  COCREATION_LIMITS,
  COCREATION_NOTE_MAX,
  validateCocreationAnswers,
  type CocreationAnswer,
} from '../../../../../packages/contracts/cocreation-cards.ts';
import {
  COCREATION_THEMES,
  pickWording,
  type CocreationTheme,
} from '../../../../../packages/contracts/cocreation-wordings.ts';
import {
  DAY_PARTS,
  DAY_PART_LABELS,
  DAY_PART_MAX,
  DAY_PROMPT,
  dayCardId,
  dayPartOf,
  type DayPart,
} from '../../../../../packages/contracts/cocreation-day.ts';
import { deckGestures } from '../prototype/deck-gestures.ts';
import { ringOffset } from '../prototype/orbit.ts';
import { h, length } from './h.ts';
import { relationFlow, resetRelationDraft, type RelationSend } from './relation-flow.ts';

export interface CocreationApi {
  submitCocreation(input: {
    characterId: string;
    requestId: string;
    answers: CocreationAnswer[];
  }): Promise<{ submissionId: string; answered: number; duplicate: boolean }>;
  /** Has today's entry for this character been used? Best effort: without it the sheet simply does not say. */
  cocreationToday?(characterId: string): Promise<{ cardIds: string[] }>;
  /** The character's ENABLED wordings per theme (text only). Best effort: without it every theme shows its plain default. */
  cocreationWordings?(characterId: string): Promise<{ themes: Record<string, string[]> }>;
  /** a note to the production team (留言条). Without it the sheet has no such entry. */
  submitMemo?(input: {
    requestId: string;
    text: string;
  }): Promise<{ submissionId: string; duplicate: boolean; earned?: number }>;
  /** Two to eight characters, a pair's ratings and reason, the story. Without it the sheet has no relationship card. */
  submitRelation?(input: RelationSend): Promise<{ submissionId: string; duplicate: boolean; earned?: number }>;
  /** The world background of the latest saved cast draft (plain text), or null. Best effort; feeds the relation story's pane. */
  worldBackground?(): Promise<{ background: string | null }>;
}
export type CocreationSheetOptions = {
  api: CocreationApi;
  characterId: string;
  /** Display name, used in every prompt and in the thank-you. */
  name: string;
  /** Avatar letter and colours of the character card, so the sheet feels like theirs. */
  mark?: string;
  color?: string;
  ink?: string;
  /** The character's aura (three cloud colours) and accent; the sheet is painted in them. */
  aura?: readonly [string, string, string, string];
  say?: (message: string) => void;
  /** Every live character (this one too) in the console order of the home page; the dice and the ＋ pick from it. */
  everyone?: readonly { characterId: string; name: string }[];
  /** Where the sheet is mounted; defaults to document.body. */
  mount?: HTMLElement;
  random?: () => number;
  newRequestId?: () => string;
  /** How long the thank-you stays before the sheet closes. */
  thanksMs?: number;
  /** a guest (no signed-up account, not unlimited): the thank-you hints that signing up earns points. */
  guest?: boolean;
};

export const cocreationCopy = {
  /** The chat ⋯ menu's entry. */
  title: (_name: string) => '一起共创角色',
  /** The sheet's own header. */
  heading: (name: string) => `让${name}更像${name}`,
  sub: (name: string) => `写下你心中的${name}`,
  /** One answer per player per character per card per UTC day: the card is spent until 00:00 UTC. */
  cardUsed: '今天已回答，明天再来',
  /** Every card of this character has been answered today. */
  allUsed: '今天的问题都回答过了，明天再来',
  /** "written / cards on offer". */
  progress: (n: number, total: number) => `${n} / ${total}`,
  /** ↻ shows another question for every theme that has not been written yet. */
  refresh: '换一换',
  send: (name: string) => `交给${name}`,
  sending: '正在交出去…',
  thanks: (name: string) => `${name}收到了你的小纸条`,
  thanksSub: '谢谢你，这份心意已经交到了。',
  /** Shown under the thank-you when the notes earned points. */
  earned: (points: number) => `共创奖励 +${points} 点`,
  /** The guest's version of the line above, in the same place: a guest earns nothing, a signed-up player does. */
  guestHint: '注册后，共创还能得点数～',
  /** The 留言条 entry: a note to the production team, never rewarded. */
  memoOpen: '给制作组的留言条',
  memoPlaceholder: '想对制作组说点什么',
  memoSend: '递给制作组',
  memoSending: '正在递出去…',
  memoThanks: '留言条递到了，谢谢',
  written: '已写',
  write: '写下来',
  done: '写好了',
  skip: '跳过',
  clear: '清除这张',
  close: '关闭',
  /** The two boxes of 「他会怎么回」. */
  replySituation: '情境',
  replyLine: (name: string) => `${name}回`,
  errors: {
    COCREATION_DAILY_LIMIT: '有的问题今天已经回答过了，明天再来吧',
    COCREATION_IP_LIMIT: '今天的共创次数用完了，明天再来吧',
    COCREATION_TEXT_INVALID: '有一张的内容不太合适，检查一下长度再试试。',
    COCREATION_WORDING_INVALID: '这次的问题没能记下来，换一换再试试。',
    COCREATION_EMPTY: '先写一张再交出去吧。',
    NOT_FOUND: '这个人物暂时不能共创。',
    COCREATION_UNAVAILABLE: '暂时不能写这个，稍后再试试。',
    unknown: '没能交出去，稍后再试一次。写的内容还在这里。',
  } as Record<string, string>,
};

type Draft = {
  text: Map<string, string>;
  /** Cards in the order they were first written: written cards keep their question (the one the note answers). */
  order: string[];
  /** The exact question shown for a card whose text is written: it travels with the answer. */
  shown: Map<string, string>;
  pending: { requestId: string; fingerprint: string } | null;
};
const drafts = new Map<string, Draft>();
/** The 留言条 text and the request id of an uncertain send (one for the whole page, as a memo is about no character). */
const memoDraft: { text: string; pending: { requestId: string; fingerprint: string } | null } = {
  text: '',
  pending: null,
};
/** Test hook and sign-out: drafts are memory only and can be dropped at any time. */
export const resetCocreationDrafts = () => {
  drafts.clear();
  memoDraft.text = '';
  memoDraft.pending = null;
  resetRelationDraft();
};

/** Same rule as chat input: line breaks and other control characters become a space. */
const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/gu, ' ');

export function openCocreationSheet(options: CocreationSheetOptions) {
  const { api, characterId, name } = options;
  const random = options.random ?? Math.random;
  const newRequestId = options.newRequestId ?? (() => globalThis.crypto.randomUUID());
  const mountPoint = options.mount ?? document.body;
  const opener = document.activeElement as HTMLElement | null;
  const draft: Draft = drafts.get(characterId) ?? { text: new Map(), order: [], shown: new Map(), pending: null };
  drafts.set(characterId, draft);

  // Cards this player already answered today (UTC) for this character: shown disabled, never part of an answer.
  const used = new Set<string>();
  // The fixed card 「一天」 has the id 'day' on the deck; its six parts are kept as the ordinary drafts `day-<part>`.
  const DAY = 'day';
  const filled = (key: string) => (draft.text.get(key) ?? '').trim() !== '';
  const partWritten = (part: DayPart) => filled(dayCardId(part));
  /** 「他会怎么回」 keeps its two boxes as the drafts below; its one answer is a dialogue, complete only with both. */
  const REPLY = 'theme-reply';
  const REPLY_SITUATION = `${REPLY}:situation`;
  const REPLY_LINE = `${REPLY}:line`;
  const isWritten = (id: string) =>
    !used.has(id) &&
    (id === DAY
      ? DAY_PARTS.some(partWritten)
      : id === REPLY
        ? filled(REPLY_SITUATION) && filled(REPLY_LINE)
        : filled(id));
  /** The answers' card ids in the order they were first written (a part of 一天 is one answer of its own). */
  const writtenIds = () => [
    ...draft.order.filter((id) => dayPartOf(id) === null && isWritten(id)),
    // the parts of 一天 always go in the order of the day, whichever was written first
    ...DAY_PARTS.map(dayCardId).filter((id) => isWritten(DAY) && partWritten(dayPartOf(id)!)),
  ];
  /** The deck counts 一天 as ONE card, however many parts are written. */
  const writtenCount = () => COCREATION_THEMES.filter((theme) => isWritten(theme.id)).length + (isWritten(DAY) ? 1 : 0);
  const deckIds = () => [...COCREATION_THEMES.map((theme) => theme.id as string), DAY];
  const RELATION = 'relation';
  /** Every card of the ring, in order: the relationship card leads when there is one. */
  const ringIds = () => (flow?.available ? [RELATION, ...deckIds()] : deckIds());

  // ---- the questions: one enabled wording per theme, picked at random -------------------------------------------------
  let wordings: Record<string, string[]> = {};
  let ready = false;
  /** What each theme shows now ('' until the pool has been asked). */
  const current = new Map<string, string>();
  const questionOf = (id: string) =>
    id === DAY
      ? DAY_PROMPT.replaceAll('{name}', name)
      : isWritten(id)
        ? (draft.shown.get(id) ?? current.get(id) ?? '')
        : (current.get(id) ?? '');
  /** A theme with a written answer keeps its question: the note records the one it answered. */
  const pickAll = () => {
    if (!ready) return;
    for (const theme of COCREATION_THEMES)
      if (!isWritten(theme.id)) current.set(theme.id, pickWording(theme, wordings[theme.id] ?? [], name, random));
    renderDeck();
  };

  // ---- DOM ------------------------------------------------------------------------------------------------------
  const relationOn = !!api.submitRelation && (options.everyone?.length ?? 0) >= 2;
  const title = h('strong', { class: 'cc-title', attrs: { id: 'cc-title' } });
  // With the relation flow the title is the character's name, a button that inserts it at the cursor of the text box.
  const nameButton = h('button', { class: 'cc-name-btn', text: name, attrs: { type: 'button' } });
  if (relationOn) title.append(nameButton);
  else title.textContent = cocreationCopy.heading(name);
  const progress = h('span', { class: 'cc-progress', attrs: { role: 'status', 'aria-live': 'polite' } });
  const closeButton = h('button', {
    class: 'cc-close icon-button',
    attrs: { type: 'button', 'aria-label': cocreationCopy.close },
    text: '×',
  });
  const shuffleButton = h('button', {
    class: 'cc-shuffle',
    text: '↻',
    attrs: { type: 'button', 'aria-label': cocreationCopy.refresh },
  });
  const deck = h('div', {
    class: 'cc-deck',
    attrs: { role: 'group', tabindex: '0', 'aria-label': '灵感卡片，可左右滑动' },
  });
  const dots = h('nav', { class: 'cc-dots', attrs: { 'aria-label': '选择卡片' } });
  const notice = h('p', { class: 'cc-notice', attrs: { role: 'status', 'aria-live': 'polite' }, hidden: true });
  // Shown when every card of this character has been answered today.
  const usedBanner = h('p', {
    class: 'cc-used',
    text: cocreationCopy.allUsed,
    attrs: { role: 'status', 'aria-live': 'polite' },
    hidden: true,
  });
  const allUsed = () => COCREATION_THEMES.every((theme) => used.has(theme.id)) && used.has(DAY);
  const sendButton = h('button', { class: 'cc-send', attrs: { type: 'button' }, text: cocreationCopy.send(name) });
  const footer = h('footer', { class: 'cc-foot' }, notice, sendButton);
  const thanksSub = h('p', { class: 'cc-thanks-sub', text: cocreationCopy.thanksSub });
  const thanks = h(
    'div',
    { class: 'cc-thanks', attrs: { role: 'status', 'aria-live': 'polite' }, hidden: true },
    h('div', { class: 'cc-note-art', attrs: { 'aria-hidden': 'true' } }, h('i'), h('i'), h('i')),
    h('strong', { class: 'cc-thanks-title', text: cocreationCopy.thanks(name) }),
    thanksSub,
  );
  let lastArea: HTMLTextAreaElement | null = null;
  const track = (node: HTMLTextAreaElement) => {
    lastArea = node;
  };
  const flow = relationOn
    ? relationFlow({
        send: (input) => api.submitRelation!(input),
        everyone: options.everyone!,
        // The relationship always includes THIS character.
        anchor: characterId,
        random,
        newRequestId,
        track,
        onHead: (head) => {
          sheet.className = `cc-sheet${head.open ? ' is-rel' : ''}${thankedNow ? ' is-thanked' : ''}`;
          closeButton.textContent = head.open ? head.glyph : '×';
          if (head.open) {
            title.textContent = head.title;
            progress.textContent = head.progress;
          } else {
            title.replaceChildren(nameButton);
            refresh();
          }
        },
        onSent: (earned) => showThanks(earned),
      })
    : null;
  let thankedNow = false;
  const sheet = h(
    'div',
    { class: 'cc-sheet', attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'cc-title' } },
    h('header', { class: 'cc-head' }, closeButton, h('div', { class: 'cc-heading' }, title, progress), shuffleButton),
    usedBanner,
    deck,
    dots,
    footer,
    ...(flow ? [flow.screen] : []),
    thanks,
  );
  // The character's colours travel as custom properties set through the CSSOM (an inline style attribute is refused by the CSP).
  const paint = (name: string, value: string | undefined) => {
    if (value) sheet.style.setProperty(name, value);
  };
  if (options.color) {
    paint('--cc-color', options.color);
    paint('--cc-ink', options.ink ?? '#29423b');
    paint('--avatar-bg', options.color);
    paint('--avatar-ink', options.ink ?? '#29423b');
  }
  if (options.aura) {
    paint('--aura-1', options.aura[0]);
    paint('--aura-2', options.aura[1]);
    paint('--aura-3', options.aura[2]);
    paint('--accent', options.aura[3]);
  }

  type CardRefs = {
    theme: CocreationTheme | null;
    root: HTMLElement;
    open: HTMLButtonElement;
    prompt: HTMLElement;
    editor: HTMLElement;
    area: HTMLTextAreaElement;
    skip: HTMLButtonElement;
    cta: HTMLElement;
  };
  const refs = new Map<string, CardRefs>();
  let openId: string | null = null;
  let busy = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const counter = (value: string, max: number) => `${length(value)}/${max}`;

  const refreshRefs = (id: string) => {
    const ref = refs.get(id);
    if (!ref) return;
    const written = isWritten(id);
    ref.root.className = `cc-card${written ? ' is-written' : ''}${openId === id ? ' is-open' : ''}`;
    const spent = used.has(id);
    if (spent) {
      ref.root.className += ' is-used';
      if (openId === id) openId = null;
    }
    ref.editor.hidden = openId !== id;
    ref.open.disabled = spent;
    ref.cta.textContent = spent ? cocreationCopy.cardUsed : cocreationCopy.write;
    ref.open.setAttribute('aria-expanded', String(openId === id));
    ref.skip.textContent = written ? cocreationCopy.clear : cocreationCopy.skip;
    // The question shown is the one a written answer was given to; until the pool has answered there is none.
    const question = questionOf(id);
    if (ref.prompt.textContent !== question) {
      ref.prompt.textContent = question;
      // A box of a card with several keeps its own label.
      if (ref.theme?.kind === 'text') ref.area.setAttribute('aria-label', question);
    }
    ref.prompt.className = `cc-prompt${question === '' ? '' : ' is-shown'}`;
  };
  const refresh = () => {
    const n = writtenCount();
    progress.textContent = cocreationCopy.progress(n, deckIds().filter((id) => !used.has(id)).length);
    sendButton.disabled = busy || n === 0 || allUsed();
    usedBanner.hidden = !allUsed();
    shuffleButton.disabled = busy;
    memoRefresh();
    for (const id of refs.keys()) refreshRefs(id);
    Array.from(dots.children).forEach((dot) => dot.setAttribute('aria-label', labelOf(dot.getAttribute('data-dot')!)));
  };

  const buildCard = (theme: CocreationTheme): CardRefs => {
    const badge = h('span', { class: 'cc-badge', text: cocreationCopy.written });
    const cta = h('span', { class: 'cc-cta', text: cocreationCopy.write });
    const prompt = h('span', { class: 'cc-prompt' });
    const face = h(
      'button',
      { class: 'cc-face', attrs: { type: 'button', 'aria-expanded': 'false', 'data-deck-tap': '' } },
      prompt,
      badge,
      cta,
    );
    const editor = h('div', { class: 'cc-editor', hidden: true });
    const done = h('button', { class: 'cc-done', text: cocreationCopy.done, attrs: { type: 'button' } });
    const skip = h('button', { class: 'cc-skip', text: cocreationCopy.skip, attrs: { type: 'button' } });
    const max = COCREATION_LIMITS.text;
    const area = h('textarea', {
      class: 'cc-area',
      attrs: {
        rows: '3',
        maxlength: String(max),
        placeholder: '写在这里…',
        'aria-label': theme.label,
        enterkeyhint: 'done',
      },
    });
    area.value = draft.text.get(theme.id) ?? '';
    const count = h('span', { class: 'cc-count', text: counter(area.value, max), attrs: { 'aria-hidden': 'true' } });
    area.addEventListener('focus', () => track(area));
    area.addEventListener('input', () => {
      const next = clean(area.value);
      if (next !== area.value) area.value = next;
      count.textContent = counter(next, max);
      draft.text.set(theme.id, next);
      // The question on screen when the first word is written is the one this note answers.
      if (next.trim() !== '' && !draft.shown.has(theme.id)) draft.shown.set(theme.id, current.get(theme.id) ?? '');
      noteWritten(theme.id);
      refresh();
    });
    editor.append(area, h('div', { class: 'cc-meta' }, count), h('div', { class: 'cc-actions' }, skip, done));

    const root = h('article', { class: 'cc-card', attrs: { 'data-card': theme.id } }, face, editor);
    face.addEventListener('click', () => toggle(theme.id));
    done.addEventListener('click', () => toggle(theme.id, false));
    skip.addEventListener('click', () => {
      draft.text.delete(theme.id);
      draft.shown.delete(theme.id);
      area.value = '';
      count.textContent = counter('', max);
      toggle(theme.id, false);
    });
    area.addEventListener('keydown', (event) => {
      const key = event as unknown as { key: string; isComposing?: boolean };
      // Enter would put a line break into the text, which chat input does not allow: it finishes the card instead.
      if (key.key === 'Enter' && !key.isComposing) {
        event.preventDefault();
        toggle(theme.id, false);
      }
    });
    return { theme, root, open: face, prompt, editor, area, skip, cta };
  };
  type Part = { key: string; name: string; label: string; max: number; rows: number };
  /** A card of several labelled boxes: the six optional parts of 「一天」, and the two of 「他会怎么回」. */
  const buildPartsCard = (cardId: string, theme: CocreationTheme | null, parts: readonly Part[]): CardRefs => {
    const badge = h('span', { class: 'cc-badge', text: cocreationCopy.written });
    const cta = h('span', { class: 'cc-cta', text: cocreationCopy.write });
    const prompt = h('span', { class: 'cc-prompt' });
    const face = h(
      'button',
      { class: 'cc-face', attrs: { type: 'button', 'aria-expanded': 'false', 'data-deck-tap': '' } },
      prompt,
      badge,
      cta,
    );
    const editor = h('div', { class: 'cc-editor cc-day-editor', hidden: true });
    const done = h('button', { class: 'cc-done', text: cocreationCopy.done, attrs: { type: 'button' } });
    const skip = h('button', { class: 'cc-skip', text: cocreationCopy.skip, attrs: { type: 'button' } });
    const rows = parts.map(({ key: id, name: part, label, max, rows: lines }, at) => {
      const mark = h('i', { class: 'cc-day-ok', text: '✓', attrs: { 'aria-hidden': 'true' } });
      const area = h('textarea', {
        class: 'cc-area',
        attrs: {
          rows: String(lines),
          maxlength: String(max),
          placeholder: '写在这里…',
          'aria-label': label,
          enterkeyhint: at === parts.length - 1 ? 'done' : 'next',
          'data-part': part,
        },
      });
      area.value = draft.text.get(id) ?? '';
      const count = h('span', { class: 'cc-count', text: counter(area.value, max), attrs: { 'aria-hidden': 'true' } });
      const paintMark = () => {
        mark.classList.toggle('is-on', area.value.trim() !== '');
      };
      paintMark();
      area.addEventListener('focus', () => track(area));
      area.addEventListener('input', () => {
        const next = clean(area.value);
        if (next !== area.value) area.value = next;
        count.textContent = counter(next, max);
        draft.text.set(id, next);
        noteWritten(theme ? cardId : id);
        paintMark();
        refresh();
      });
      return {
        id,
        max,
        area,
        count,
        paintMark,
        node: h(
          'label',
          { class: 'cc-day-part', attrs: { 'data-part': part } },
          h('span', { class: 'cc-day-label' }, label, mark),
          area,
          h('span', { class: 'cc-meta' }, count),
        ),
      };
    });
    rows.forEach((row, at) =>
      row.area.addEventListener('keydown', (event) => {
        const key = event as unknown as { key: string; isComposing?: boolean };
        // Enter would put a line break into the text, which chat input does not allow: it moves on, and finishes at the last part.
        if (key.key !== 'Enter' || key.isComposing) return;
        event.preventDefault();
        const next = rows[at + 1];
        if (next) next.area.focus?.();
        else toggle(cardId, false);
      }),
    );
    editor.append(...rows.map((row) => row.node), h('div', { class: 'cc-actions' }, skip, done));
    const root = h('article', { class: 'cc-card', attrs: { 'data-card': cardId } }, face, editor);
    face.addEventListener('click', () => toggle(cardId));
    done.addEventListener('click', () => toggle(cardId, false));
    skip.addEventListener('click', () => {
      for (const row of rows) {
        draft.text.delete(row.id);
        row.area.value = '';
        row.count.textContent = counter('', row.max);
        row.paintMark();
      }
      toggle(cardId, false);
    });
    return { theme, root, open: face, prompt, editor, area: rows[0]!.area, skip, cta };
  };
  const buildDayCard = () =>
    buildPartsCard(
      DAY,
      null,
      DAY_PARTS.map((part) => ({
        key: dayCardId(part),
        name: part,
        label: DAY_PART_LABELS[part],
        max: DAY_PART_MAX[part],
        rows: part === 'whole' ? 4 : 2,
      })),
    );
  const buildReplyCard = (theme: CocreationTheme) =>
    buildPartsCard(REPLY, theme, [
      {
        key: REPLY_SITUATION,
        name: 'situation',
        label: cocreationCopy.replySituation,
        max: COCREATION_LIMITS.dialoguePlayer,
        rows: 2,
      },
      {
        key: REPLY_LINE,
        name: 'line',
        label: cocreationCopy.replyLine(name),
        max: COCREATION_LIMITS.dialogueReply,
        rows: 2,
      },
    ]);
  // ---- the ring ---------------------------------------------------------------------------------------------------
  let front = 0;
  const places = new WeakMap<Element, number>();
  /** What a card's dot is called: its question, or the theme until the question is here. */
  const labelOf = (id: string) =>
    id === RELATION ? flow!.question() : questionOf(id) || COCREATION_THEMES.find((theme) => theme.id === id)!.label;
  /** Puts every card at its place around the one in front. Only that one can be used and is read out; a card exists once. */
  const layout = () => {
    const cards = Array.from(deck.children) as HTMLElement[];
    const wrapped = cards.filter((card, index) => {
      const at = ringOffset(index, front, cards.length);
      const before = places.get(card);
      places.set(card, at);
      // A card that comes round to the other end is put there at once: it must not fly across the others.
      const wraps = before !== undefined && Math.abs(before - at) > cards.length / 2;
      if (wraps) card.style.setProperty('transition', 'none');
      card.style.setProperty('--at', String(at));
      card.dataset.place = at === 0 ? 'front' : Math.abs(at) > 2 ? 'far' : 'near';
      card.setAttribute('aria-hidden', String(at !== 0));
      // The card itself stays pressable: a press on one at the side turns to it.
      for (const part of Array.from(card.children) as HTMLElement[]) part.inert = at !== 0;
      return wraps;
    });
    void deck.offsetWidth;
    for (const card of wrapped) card.style.setProperty('transition', '');
    (Array.from(dots.children) as HTMLButtonElement[]).forEach((dot, index) => {
      dot.tabIndex = index === front ? 0 : -1;
      dot.setAttribute('aria-current', String(index === front));
      dot.children[0]!.className = index === front ? 'on' : '';
    });
  };
  const turnTo = (index: number) => {
    const count = ringIds().length;
    front = ((index % count) + count) % count;
    layout();
  };
  const gestures = deckGestures(deck, deck, {
    locked: () => false,
    drag: () => {},
    step: (by) => turnTo(front + by),
    rest: () => {},
  });
  /** The card in front takes the keyboard: its editor opens; the relationship card, always open, gives its first control. */
  const openFront = () => {
    const id = ringIds()[front]!;
    if (id === RELATION) flow!.entry.querySelector('button')?.focus({ preventScroll: true });
    else if (!used.has(id)) toggle(id, true);
  };
  /** The click that ends a swipe is not a tap. A tap on a card at the side turns to it, and on a wide screen also opens it. */
  const turnOnTap = (id: string, card: HTMLElement) =>
    card.addEventListener(
      'click',
      (event) => {
        const index = ringIds().indexOf(id);
        if (!gestures.dragged && index === front) return;
        event.preventDefault();
        event.stopPropagation();
        if (gestures.dragged) return;
        turnTo(index);
        if (window.innerWidth > 600) openFront();
      },
      true,
    );
  if (flow) turnOnTap(RELATION, flow.entry);
  const arrows = (event: KeyboardEvent) => {
    const by = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!by) return false;
    event.preventDefault();
    turnTo(front + by);
    return true;
  };
  deck.addEventListener('keydown', (event) => {
    if (event.target !== deck || arrows(event) || event.key !== 'Enter') return;
    event.preventDefault();
    openFront();
  });
  dots.addEventListener('keydown', (event) => {
    if (arrows(event)) (dots.children[front] as HTMLElement).focus();
  });

  const noteWritten = (id: string) => {
    if (isWritten(id) && !draft.order.includes(id)) draft.order.push(id);
  };

  function toggle(id: string, force?: boolean) {
    const open = force ?? openId !== id;
    openId = open ? id : openId === id ? null : openId;
    refresh();
    if (open) {
      turnTo(ringIds().indexOf(id));
      refs.get(id)?.area.focus?.();
    } else refs.get(id)?.open.focus?.();
  }

  // ---- 给制作组的留言条 (a note to the production team; stored and typed as a memo, never rewarded) --------------------
  const memoOpen = h('button', {
    class: 'cc-memo-open',
    text: cocreationCopy.memoOpen,
    attrs: { type: 'button', 'aria-expanded': 'false' },
  });
  const memoArea = h('textarea', {
    class: 'cc-area cc-memo-area',
    attrs: {
      rows: '3',
      maxlength: String(COCREATION_NOTE_MAX),
      placeholder: cocreationCopy.memoPlaceholder,
      'aria-label': cocreationCopy.memoOpen,
    },
  });
  memoArea.value = memoDraft.text;
  const memoSend = h('button', { class: 'cc-memo-send', text: cocreationCopy.memoSend, attrs: { type: 'button' } });
  const memoPanel = h('div', { class: 'cc-memo', hidden: true }, memoArea, memoSend);
  const memoRefresh = () => {
    memoSend.disabled = busy || memoDraft.text.trim() === '';
  };
  memoOpen.addEventListener('click', () => {
    memoPanel.hidden = !memoPanel.hidden;
    memoOpen.setAttribute('aria-expanded', String(!memoPanel.hidden));
    if (!memoPanel.hidden) memoArea.focus?.();
  });
  memoArea.addEventListener('input', () => {
    const next = clean(memoArea.value);
    if (next !== memoArea.value) memoArea.value = next;
    memoDraft.text = next;
    memoRefresh();
  });
  const memoEntry = api.submitMemo ? h('div', { class: 'cc-memo-entry' }, memoOpen, memoPanel) : null;
  if (memoEntry) footer.replaceChildren(memoEntry, notice, sendButton);
  memoRefresh();

  const renderDeck = () => {
    refs.clear();
    const cards = COCREATION_THEMES.map((theme) => {
      const ref = theme.id === REPLY ? buildReplyCard(theme) : buildCard(theme);
      refs.set(theme.id, ref);
      return ref.root;
    });
    const day = buildDayCard();
    refs.set(DAY, day);
    for (const [id, { root }] of refs) turnOnTap(id, root);
    deck.replaceChildren(...(flow?.available ? [flow.entry] : []), ...cards, day.root);
    if (dots.children.length === 0)
      ringIds().forEach((id, index) => {
        const dot = h('button', { class: 'cc-dot', attrs: { type: 'button', 'data-dot': id } }, h('i'));
        dot.addEventListener('click', () => turnTo(index));
        dots.append(dot);
      });
    refresh();
    layout();
  };

  // ↻: another question for every theme not written yet; a quiet crossfade of the questions (none under reduced motion).
  shuffleButton.addEventListener('click', () => {
    if (busy || !ready) return;
    openId = null;
    deck.classList.remove('is-swapping');
    pickAll();
    void (deck as unknown as { offsetWidth: number }).offsetWidth;
    deck.classList.add('is-swapping');
    // To the first question: the relationship card before it has none to change.
    turnTo(ringIds().indexOf(COCREATION_THEMES[0]!.id));
    deck.focus?.();
  });

  const answers = (): CocreationAnswer[] =>
    writtenIds().map((id) => {
      const textOf = (key: string) => (draft.text.get(key) ?? '').trim();
      if (dayPartOf(id)) return { cardId: id, text: textOf(id) };
      if (id === REPLY) return { cardId: id, player: textOf(REPLY_SITUATION), replies: [textOf(REPLY_LINE)] };
      return { cardId: id, text: textOf(id), wording: questionOf(id) };
    });
  /** The empty box of a half-written 「他会怎么回」, or null. Handing over spends the draft, so a half is never left behind unseen. */
  const missingReplyBox = () => {
    if (used.has(REPLY) || filled(REPLY_SITUATION) === filled(REPLY_LINE)) return null;
    return refs
      .get(REPLY)!
      .root.querySelector<HTMLTextAreaElement>(
        `textarea[data-part="${filled(REPLY_SITUATION) ? 'line' : 'situation'}"]`,
      );
  };
  const show = (message: string) => {
    notice.textContent = message;
    notice.hidden = message === '';
  };

  sendButton.addEventListener('click', async () => {
    if (busy || closed) return;
    const payload = answers();
    if (payload.length === 0 || allUsed()) return;
    const missing = missingReplyBox();
    if (missing) {
      toggle(REPLY, true);
      missing.focus?.();
      return;
    }
    const checked = validateCocreationAnswers(payload);
    if (!checked.ok) {
      show(cocreationCopy.errors[checked.code] ?? cocreationCopy.errors.unknown!);
      return;
    }
    busy = true;
    show('');
    sendButton.textContent = cocreationCopy.sending;
    refresh();
    // The same content keeps the same request id, so retrying an uncertain send can never submit it twice.
    const fingerprint = JSON.stringify(payload);
    if (draft.pending?.fingerprint !== fingerprint) draft.pending = { requestId: newRequestId(), fingerprint };
    let earned = 0;
    try {
      const handed = await api.submitCocreation({
        characterId,
        requestId: draft.pending.requestId,
        answers: payload,
      });
      earned = (handed as { earned?: number }).earned ?? 0;
    } catch (error) {
      busy = false;
      sendButton.textContent = cocreationCopy.send(name);
      const code = (error as { code?: string }).code ?? '';
      show(cocreationCopy.errors[code] ?? cocreationCopy.errors.unknown!);
      // Refused whole: learn which cards are spent so they can be disabled; the rest of the draft stays.
      if (code === 'COCREATION_DAILY_LIMIT') loadUsed();
      if (!closed) refresh();
      return;
    }
    // Handed over: the draft is spent. A new sheet starts fresh.
    drafts.delete(characterId);
    busy = false;
    if (closed) return;
    showThanks(earned);
  });
  function showThanks(earned: number) {
    if (closed) return;
    if (earned > 0) thanksSub.textContent = `${cocreationCopy.thanksSub} ${cocreationCopy.earned(earned)}`;
    else if (options.guest === true) thanksSub.textContent = `${cocreationCopy.thanksSub}\n${cocreationCopy.guestHint}`;
    thanks.hidden = false;
    thankedNow = true;
    sheet.className = 'cc-sheet is-thanked';
    sendButton.disabled = true;
    timer = setTimeout(() => close(), options.thanksMs ?? 1800);
  }

  memoSend.addEventListener('click', async () => {
    if (busy || closed || !api.submitMemo || memoDraft.text.trim() === '') return;
    const text = memoDraft.text.trim();
    busy = true;
    memoSend.textContent = cocreationCopy.memoSending;
    refresh();
    memoRefresh();
    const fingerprint = JSON.stringify(text);
    if (memoDraft.pending?.fingerprint !== fingerprint) memoDraft.pending = { requestId: newRequestId(), fingerprint };
    try {
      await api.submitMemo({ requestId: memoDraft.pending.requestId, text });
    } catch (error) {
      busy = false;
      memoSend.textContent = cocreationCopy.memoSend;
      show(cocreationCopy.errors[(error as { code?: string }).code ?? ''] ?? cocreationCopy.errors.unknown!);
      if (!closed) {
        refresh();
        memoRefresh();
      }
      return;
    }
    busy = false;
    memoDraft.text = '';
    memoDraft.pending = null;
    if (closed) return;
    memoArea.value = '';
    memoSend.textContent = cocreationCopy.memoSend;
    memoPanel.hidden = true;
    memoOpen.setAttribute('aria-expanded', 'false');
    show(cocreationCopy.memoThanks);
    refresh();
    memoRefresh();
  });

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    document.removeEventListener?.('keydown', onKey);
    document.documentElement?.classList?.remove('cc-open');
    sheet.remove();
    opener?.focus?.();
  }
  const onKey = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Escape' && !busy) {
      if (flow?.isOpen()) flow.back();
      else close();
    }
  };
  closeButton.addEventListener('click', () => {
    if (busy) return;
    // In the relation screen this button is one step back (or out to the deck), not the end of the sheet.
    if (flow?.isOpen()) flow.back();
    else close();
  });
  // The character's name inserts itself at the cursor of the text box below (the open card's, else the last one used).
  nameButton.addEventListener('mousedown', (event) => event.preventDefault());
  nameButton.addEventListener('click', () => {
    if (flow?.isOpen()) {
      flow.insert(name);
      return;
    }
    const target = lastArea ?? (openId ? (refs.get(openId)?.area ?? null) : null);
    if (!target) return;
    const card = [...refs].find(([, ref]) => ref.root.contains(target));
    if (card) turnTo(ringIds().indexOf(card[0]));
    const max = Number(target.getAttribute('maxlength') ?? '0') || Infinity;
    const from = target.selectionStart ?? target.value.length;
    const to = target.selectionEnd ?? from;
    const next = clean(target.value.slice(0, from) + name + target.value.slice(to));
    if (length(next) > max) return;
    target.value = next;
    target.setSelectionRange?.(from + name.length, from + name.length);
    target.focus?.();
    target.dispatchEvent(new Event('input'));
  });
  document.addEventListener?.('keydown', onKey);
  document.documentElement?.classList?.add('cc-open');

  function loadUsed() {
    void api.cocreationToday?.(characterId).then(
      (today) => {
        if (closed) return;
        for (const id of today.cardIds) used.add(id);
        // Any part answered today closes the whole 「一天」 card for the day.
        if (today.cardIds.some((id) => dayPartOf(id) !== null)) used.add(DAY);
        renderDeck();
      },
      () => {},
    );
  }

  // The character's enabled wordings. Until they are here (or refused) the cards show no question, so a default never flashes
  // before the real one; a failure falls back to the plain default of each theme.
  void api.cocreationWordings?.(characterId).then(
    (pool) => {
      if (closed) return;
      wordings = pool.themes;
      ready = true;
      pickAll();
    },
    () => {
      if (closed) return;
      ready = true;
      pickAll();
    },
  );
  if (!api.cocreationWordings) {
    ready = true;
    pickAll();
  }

  void api.worldBackground?.().then(
    (world) => {
      if (closed) return;
      // The sheet omits the world background (it has its own screen on the home page); only the relation
      // story's side pane still reads it.
      flow?.setWorld(world.background);
    },
    () => {},
  );
  renderDeck();
  mountPoint.append(sheet);
  deck.focus?.();
  loadUsed();
  return { close, element: sheet, isOpen: () => !closed };
}

/**
 * 整理台: what AI 整理入卡 proposes for one character, beside what its draft says now. Each field is a row: 现在 on the left, and on the
 * right the whole field as it would read, in which only the proposals can be rewritten. A contradiction has to be ticked 已核对 or taken
 * back before anything is stored. 保存 keeps the decisions on the server, 写进角色草稿 puts them into the draft; nothing here publishes.
 */
import {
  ADOPT_ERROR_TEXT,
  ADOPT_FIELD_LABELS,
  ADOPT_PERSONA_MAX,
  type AdoptTarget,
} from '../../../../../packages/contracts/cocreation-adopt.ts';
import { DAILY_LIFE_LABEL, DAY_PART_LABELS, type DayPart } from '../../../../../packages/contracts/cocreation-day.ts';
import { PUBLIC_FACTS_MAX, validPublicFact } from '../../../../../packages/contracts/public-facts.ts';
import {
  RECENT_NEWS_MAX,
  validRecentNews,
  type RecentNewsItem,
} from '../../../../../packages/contracts/recent-news.ts';
import {
  CORE_FIELDS,
  CORE_FIELD_KEYS,
  EXAMPLES_PER_SITUATION_MAX,
  EXAMPLE_PLAYER_MAX,
  EXAMPLE_REPLY_MAX,
  SPEECH_PROFILE_ERROR_TEXT,
  cardText,
  readBank,
  readDailyLife,
  settingsOf,
  type Example,
} from '../../../../../packages/contracts/speech-profile.ts';
import { adminConnection, INTERRUPTED_LINE, isInterrupted } from '../../services/admin-connection.ts';
import type { CharacterAdminClient } from '../../services/character-admin-api.ts';
import type { CardDesk, CocreationRelationsClient, DeskChange } from '../../services/cocreation-admin-api.ts';
import { h } from '../cocreation/h.ts';
import { dot } from './cast/cast-ui.ts';
import { textBox, textOver, type MarkedText } from './cocreation-draft-box.ts';
import { diffText } from './preview/diff.ts';
import { LASTING_SHORT, newsFields } from './recent-news-list.ts';
import { DATE_PROBLEM } from './ui/date-field.ts';
import { panelKeeper, plainEl } from './ui/edit-keeper.ts';
import { errorLine, sentenceOf } from './ui/error-line.ts';
import { hoverValue } from './ui/hover-value.ts';
import { inlineConfirm } from './ui/inline-confirm.ts';
import { listState } from './ui/list-state.ts';
import { fillStatus } from './ui/page-head.ts';
import { paidButton } from './ui/paid-button.ts';

type Template = { persona?: string; publicFacts?: string[]; recentNews?: RecentNewsItem[] } & Record<string, unknown>;
type Note = { id: string; ordinal: number };
type Deps = {
  api: Pick<CocreationRelationsClient, 'cardTidy' | 'cardDesks' | 'cardDeskSave' | 'cardDeskWrite' | 'cardDeskDrop'>;
  characters: Pick<CharacterAdminClient, 'detail'>;
  nameOf: (id: string) => string;
  colour: (id: string) => string;
  newId: () => string;
  /** The page's sentence about what was just done. */
  status: (text: string) => void;
  disposed: () => boolean;
  /** How many characters have an open desk. */
  onCount: (count: number) => void;
  /** These notes of the character were marked, or their marks taken back; its draft may have changed too. */
  onSettled: (characterId: string, notes: readonly Note[]) => void;
};

// ---- the text of a field with the proposals in it ------------------------------------------------------------------------
/** A piece of a field's text: a proposal's own words (`id`), or words that stay as they are (`null`). */
export type Span = { text: string; id: number | null };
type TextChange = Extract<DeskChange, { text: string }>;
const wordsOf = (change: TextChange) => (change.edit && 'text' in change.edit ? change.edit.text : change.text);

/**
 * The field as it would read, as the server writes it: an addition goes to the end after `gap`, a replacement stands where its old words
 * are. `loose` are the replacements whose old words are not in the kept text exactly once (another proposal may have brought them): they
 * are shown on their own, and the server says whether they fit.
 */
export function spansOf(now: string, changes: readonly TextChange[], gap: string) {
  let spans: Span[] = now.trimEnd() === '' ? [] : [{ text: now, id: null }];
  const loose: TextChange[] = [];
  for (const change of changes) {
    const own: Span = { text: wordsOf(change), id: change.id };
    const old = change.replaces;
    if (old === null) {
      const last = spans.at(-1);
      if (last?.id === null) last.text = last.text.trimEnd();
      spans.push(...(spans.length ? [{ text: gap, id: null }] : []), own);
      continue;
    }
    const pieces = spans.flatMap((span) => (span.id === null ? span.text.split(old).slice(1) : []));
    if (pieces.length !== 1) {
      loose.push(change);
      continue;
    }
    spans = spans.flatMap((span) => {
      const at = span.id === null ? span.text.indexOf(old) : -1;
      if (at < 0) return [span];
      const around = [
        { text: span.text.slice(0, at), id: null },
        own,
        { text: span.text.slice(at + old.length), id: null },
      ];
      return around.filter((piece) => piece.id !== null || piece.text !== '');
    });
  }
  return { spans, loose };
}

const joined = (spans: readonly Span[]) => spans.map((span) => span.text).join('');
/** The pieces after an edit, or null when it changed words that are no proposal's. */
export function retype(spans: readonly Span[], next: string): Span[] | null {
  const was = joined(spans);
  if (was === next) return [...spans];
  let start = 0;
  for (const [index, span] of spans.entries()) {
    const after = was.slice(start + span.text.length);
    const fits =
      span.id !== null &&
      next.length >= start + after.length &&
      next.startsWith(was.slice(0, start)) &&
      next.endsWith(after);
    if (fits) return spans.with(index, { text: next.slice(start, next.length - after.length), id: span.id });
    start += span.text.length;
  }
  // More than one proposal changed at once (kept text put back): each kept piece is looked for after the one before it.
  const out: Span[] = [];
  let at = 0;
  for (const [index, span] of spans.entries()) {
    if (span.id === null) {
      if (!next.startsWith(span.text, at)) return null;
      at += span.text.length;
      out.push(span);
      continue;
    }
    const kept = spans[index + 1]?.id === null ? spans[index + 1]!.text : '';
    const last = index + 2 >= spans.length;
    const end =
      kept === '' ? (spans[index + 1] ? at : next.length) : last ? next.length - kept.length : next.indexOf(kept, at);
    if (end < at) return null;
    out.push({ text: next.slice(at, end), id: span.id });
    at = end;
  }
  return at === next.length ? out : null;
}

/** Past this many character pairs a comparison would hold up the typing: the two texts are then marked as a whole. */
const DIFF_MAX = 1_000_000;
const diff = (before: string, after: string) =>
  before.length * after.length > DIFF_MAX
    ? [
        { kind: 'del' as const, text: before },
        { kind: 'add' as const, text: after },
      ]
    : diffText(before, after);
const CLASH = 'cc-clash';
/**
 * The words of a contradiction on one side, with those the other side does not have marked. Where only the other side has such words
 * (「常说」 became 「很少常说」), all of this one is marked, so both sides always show what clashes.
 */
const clash = (before: string, after: string, side: 'now' | 'next'): MarkedText[] => {
  const [mine, other] = side === 'now' ? (['del', 'add'] as const) : (['add', 'del'] as const);
  const pieces = diff(before, after);
  const whole = before !== after && !pieces.some((piece) => piece.kind === mine);
  return pieces
    .filter((piece) => piece.kind !== other)
    .map(({ kind, text }) => (whole || kind === mine ? { text, mark: CLASH } : { text }));
};

// ---- one field -----------------------------------------------------------------------------------------------------------
/** What is on the two sides of a row, one part of the field under the other. */
type Pair = {
  left: HTMLElement;
  right: HTMLElement;
  /** Draws the marks for what is typed now. */
  paint?: () => void;
  /** Why this part cannot be stored as it is, or ''. */
  problem?: () => string;
  toMark?: () => void;
};
const NOTHING = '还没有';
const LOCKED = '这里只能改标出来的字，别的内容请到角色工作台改。';
const BLANK = sentenceOf('CARD_DESK_TEXT_INVALID');
const isBlank = (text: string) => text.trim() === '';
const marked = (pieces: readonly MarkedText[]) =>
  pieces.map(({ text, mark }) => (mark ? h('mark', { class: mark, text }) : text));
const still = (...pieces: MarkedText[]) => h('p', { class: 'cc-desk-text' }, ...marked(pieces));
const nothing = () => h('p', { class: 'cc-desk-text is-empty', text: NOTHING });

const exampleText = ({ player = '', reply = [] }: Example, name: string) =>
  [`玩家：${player}`, ...reply.map((line) => `${name}：${line}`)].join('\n');
const newsText = ({ date, text, lasting }: RecentNewsItem) =>
  `${date} ${text}${lasting ? `\n${LASTING_SHORT} ${lasting.text}` : ''}`;
const isCore = (field: string) => CORE_FIELDS.find((name) => CORE_FIELD_KEYS[name] === field);

/** What the field holds now: one text, or the entries of a list. */
function fieldNow(template: Template, field: string, part: string, name: string): string | string[] {
  const settings = settingsOf(template);
  const core = isCore(field);
  if (core) return cardText(settings, core);
  if (field === 'persona') return template.persona ?? '';
  if (field === 'publicFacts') return template.publicFacts ?? [];
  if (field === 'recentNews') return (template.recentNews ?? []).map(newsText);
  if (field === 'dialogueExamples')
    return readBank(template)
      .filter((entry) => entry.situation === part)
      .map((entry) => exampleText(entry.example, name));
  if (field === 'dailyLife') return readDailyLife(template).parts[part as DayPart] ?? '';
  const stored = settings[field];
  if (stored && typeof stored === 'object' && !Array.isArray(stored))
    return String((stored as Record<string, unknown>)[part] ?? '');
  return [stored ?? []].flat().join('\n');
}
const labelOf = (field: string, part: string) => {
  const name =
    field === 'dailyLife' ? DAILY_LIFE_LABEL : ADOPT_FIELD_LABELS[field as Exclude<AdoptTarget, 'dailyLife'>];
  const of = field === 'dailyLife' ? DAY_PART_LABELS[part as DayPart] : part;
  return of ? `${name} · ${of}` : name;
};

const PERSONA_MAX = 20_000;
const BOUNDARY_MAX = 2000;
/** Why a whole field is too long with the proposals in it, or ''. */
const tooLong = (field: string, part: string, whole: string, own: readonly string[]) => {
  if (field === 'persona') {
    if (whole.length > PERSONA_MAX) return `人设最多 ${PERSONA_MAX.toLocaleString('en-US')} 字，请先精简。`;
    return own.some((text) => [...text].length > ADOPT_PERSONA_MAX)
      ? `人设一次最多加 ${ADOPT_PERSONA_MAX.toLocaleString('en-US')} 字。`
      : '';
  }
  if (field === 'boundaries') return whole.length > BOUNDARY_MAX ? ADOPT_ERROR_TEXT.ADOPT_PART_TOO_LONG! : '';
  return textOver(field as AdoptTarget, whole, part as DayPart) ?? '';
};

type Row = {
  node: HTMLElement;
  /** The contradictions of this field that are neither ticked nor taken back. */
  unchecked: () => boolean;
  problem: () => string;
  toMark: () => void;
  /** Shows why the server refused this field, until it is edited. */
  refuse: (reasons: ReadonlyMap<number, string>) => void;
};

function deskRow(
  template: Template,
  name: string,
  changes: DeskChange[],
  /** Anything in the row changed. */
  onEdit: () => void,
): Row {
  const { field, part } = changes[0]!;
  const label = labelOf(field, part);
  const now = fieldNow(template, field, part, name);
  const live = () => changes.filter((change) => !change.takenBack);
  const contradicts = () => live().some((change) => change.kind === 'replace');
  let pairs: Pair[] = [];
  let refused = '';

  const edited = () => {
    // The tick was given for the words as they stood.
    for (const change of changes) change.checked = false;
    refused = '';
    sync();
    onEdit();
  };

  /** Two boxes that scroll together: the field now, and as it would read. */
  const textPair = (before: string, start: Span[]): Pair => {
    let spans = start;
    let strayed = false;
    const ofId = (id: number | null) => changes.find((change) => change.id === id) as TextChange;
    const left = before === '' ? null : textBox(before, `${label}：现在`, true, () => {});
    const right = textBox(joined(spans), `${label}：整理后`, !spans.some((span) => span.id !== null), () => {
      const typed = retype(spans, right.area.value);
      strayed = typed === null;
      spans = typed ?? spans;
      for (const { id, text } of spans)
        if (id !== null) {
          const change = ofId(id);
          change.edit = text.trim() === change.text ? null : { text: text.trim() };
        }
      edited();
    });
    if (left) {
      // A box that is shorter than the other stops at its end and must not pull the other back to it.
      let leader: HTMLElement | null = null;
      for (const [from, to] of [
        [left.area, right.area],
        [right.area, left.area],
      ] as const)
        from.addEventListener('scroll', () => {
          if (leader && leader !== from) return;
          if (!leader) setTimeout(() => (leader = null), 60);
          leader = from;
          to.scrollTop = from.scrollTop;
        });
    }
    return {
      left: left?.wrap ?? nothing(),
      right: right.wrap,
      paint() {
        let at = 0;
        const old: MarkedText[] = [];
        // In the order of the text: a proposal that came later may stand earlier in it.
        for (const { id, text } of spans) {
          const replaces = id === null ? null : ofId(id).replaces;
          if (replaces === null) continue;
          const from = before.indexOf(replaces, at);
          old.push({ text: before.slice(at, from) }, ...clash(replaces, text, 'now'));
          at = from + replaces.length;
        }
        left?.paint([...old, { text: before.slice(at) }]);
        right.paint(
          strayed
            ? [{ text: right.area.value }]
            : spans.flatMap(({ id, text }): MarkedText[] => {
                if (id === null) return [{ text }];
                const { replaces } = ofId(id);
                return replaces === null ? [{ text, mark: 'pd-add' }] : clash(replaces, text, 'next');
              }),
        );
      },
      problem() {
        if (strayed) return LOCKED;
        const own = spans.filter((span) => span.id !== null).map((span) => span.text.trim());
        if (own.some(isBlank)) return BLANK;
        return tooLong(field, part, right.area.value.trim(), own);
      },
      toMark() {
        left?.toMark();
        right.toMark();
      },
    };
  };

  /** One entry of a list: what it takes the place of, and its boxes. */
  const factPair = (change: TextChange): Pair => {
    const { replaces } = change;
    const box = textBox(
      wordsOf(change),
      `${label}：整理后`,
      false,
      () => {
        const text = box.area.value.trim();
        change.edit = text === change.text ? null : { text };
        edited();
      },
      'one',
    );
    const left = replaces === null ? (now.length ? still() : nothing()) : still();
    return {
      left,
      right: box.wrap,
      paint() {
        const text = box.area.value;
        if (replaces !== null) left.replaceChildren(...marked(clash(replaces, text, 'now')));
        box.paint(replaces === null ? [{ text, mark: 'pd-add' }] : clash(replaces, text, 'next'));
      },
      problem: () => (validPublicFact(box.area.value.trim()) ? '' : ADOPT_ERROR_TEXT.ADOPT_FACT_INVALID!),
    };
  };
  const examplePair = (change: Extract<DeskChange, { player: string }>): Pair => {
    const { replaces } = change;
    const shown = change.edit && 'player' in change.edit ? change.edit : change;
    const typed = () => ({
      player: player.area.value.trim(),
      reply: reply.area.value.split('\n').flatMap((line) => (isBlank(line) ? [] : [line.trim()])),
    });
    const edit = () => {
      const next = typed();
      const same = next.player === change.player && next.reply.join('\n') === change.reply.join('\n');
      change.edit = same ? null : next;
      edited();
    };
    const player = textBox(shown.player, `${label}：玩家说`, false, edit, 'one');
    const reply = textBox(shown.reply.join('\n'), `${label}：${name}回复（一句一行）`, false, edit);
    const left = replaces === null ? (now.length ? still() : nothing()) : still();
    const old = replaces?.reply.join('\n') ?? '';
    return {
      left,
      right: h(
        'div',
        { class: 'cc-desk-example' },
        h('label', { class: 'cc-lab' }, h('span', { text: '玩家说' }), player.wrap),
        h('label', { class: 'cc-lab' }, h('span', { text: `${name}回复` }), reply.wrap),
      ),
      paint() {
        const mine = (box: typeof player, before: string) =>
          box.paint(
            replaces === null ? [{ text: box.area.value, mark: 'pd-add' }] : clash(before, box.area.value, 'next'),
          );
        mine(player, replaces?.player ?? '');
        mine(reply, old);
        if (replaces !== null)
          left.replaceChildren(
            '玩家：',
            ...marked(clash(replaces.player, player.area.value, 'now')),
            `\n${name}：`,
            ...marked(clash(old, reply.area.value, 'now')),
          );
      },
      problem() {
        const next = typed();
        const fits = (text: string, max: number) => text !== '' && [...text].length <= max;
        return fits(next.player, EXAMPLE_PLAYER_MAX) &&
          next.reply.length >= 1 &&
          next.reply.length <= 2 &&
          next.reply.every((line) => fits(line, EXAMPLE_REPLY_MAX))
          ? ''
          : SPEECH_PROFILE_ERROR_TEXT.PROFILE_EXAMPLE_INVALID!;
      },
    };
  };
  const newsPair = (change: Extract<DeskChange, { item: RecentNewsItem }>): Pair => {
    const { replaces } = change;
    const boxes: ReturnType<typeof textBox>[] = [];
    const fields = newsFields(
      change.edit && 'item' in change.edit ? change.edit.item : change.item,
      () => {
        const item = fields.read();
        change.edit = JSON.stringify(item) === JSON.stringify(change.item) ? null : { item };
        edited();
      },
      (value, onInput) => {
        const box = textBox(value, label, false, onInput, 'one');
        boxes.push(box);
        return box;
      },
    );
    const { date, text, lasting, under } = fields;
    date.input.setAttribute('aria-label', `${label}：日期`);
    text.area.setAttribute('aria-label', `${label}：发生了什么`);
    lasting.area.setAttribute('aria-label', `${label}：${LASTING_SHORT}留下的话`);
    const left = replaces === null ? (now.length ? still() : nothing()) : still();
    return {
      left,
      right: h(
        'div',
        { class: 'cc-desk-news' },
        date.root,
        text.wrap,
        h('span', { class: 'cc-desk-later', text: LASTING_SHORT }),
        h('div', { class: 'rn-last' }, lasting.wrap, under),
      ),
      paint() {
        const before = [replaces?.text ?? '', replaces?.lasting?.text ?? ''];
        boxes.forEach((box, i) => {
          const value = box.area.value;
          box.paint(replaces === null ? [{ text: value, mark: 'pd-add' }] : clash(before[i]!, value, 'next'));
        });
        if (replaces === null) return;
        left.replaceChildren(
          ...marked(clash(replaces.date, date.input.value, 'now')),
          ' ',
          ...marked(clash(replaces.text, text.area.value, 'now')),
          ...(replaces.lasting
            ? [`\n${LASTING_SHORT} `, ...marked(clash(replaces.lasting.text, lasting.area.value, 'now'))]
            : []),
        );
      },
      problem() {
        if (date.value === '') return DATE_PROBLEM;
        if (isBlank(text.area.value)) return BLANK;
        return fields.over() || (validRecentNews([fields.read()]) ? '' : BLANK);
      },
    };
  };

  const build = (): Pair[] => {
    const kept = live();
    if (typeof now === 'string') {
      if (!kept.length && now === '') return [{ left: nothing(), right: nothing() }];
      if (!kept.length) return [textPair(now, [{ text: now, id: null }])];
      const { spans, loose } = spansOf(now, kept as TextChange[], field === 'persona' ? '\n\n' : '\n');
      return [
        ...(loose.length < kept.length ? [textPair(now, spans)] : []),
        ...loose.map((change) => textPair(change.replaces!, [{ text: wordsOf(change), id: change.id }])),
      ];
    }
    // A list: the entries that stay as they are, then a pair of boxes for each proposal.
    const old = kept.flatMap(({ replaces }) =>
      replaces === null
        ? []
        : [
            typeof replaces === 'string'
              ? replaces
              : 'date' in replaces
                ? newsText(replaces)
                : exampleText(replaces, name),
          ],
    );
    const rest = now.filter((entry) => !old.includes(entry));
    const unchanged = rest.length
      ? [{ left: still({ text: rest.join('\n') }), right: still({ text: rest.join('\n') }) }]
      : kept.length
        ? []
        : [{ left: nothing(), right: nothing() }];
    return [
      ...unchanged,
      ...kept.map((change) =>
        'item' in change ? newsPair(change) : 'player' in change ? examplePair(change) : factPair(change),
      ),
    ];
  };
  /** More entries than the list takes. */
  const full = () => {
    if (typeof now === 'string') return '';
    const count = now.length + live().filter((change) => change.kind === 'append').length;
    if (field === 'publicFacts') return count > PUBLIC_FACTS_MAX ? ADOPT_ERROR_TEXT.ADOPT_FACTS_FULL! : '';
    if (field === 'recentNews') return count > RECENT_NEWS_MAX ? ADOPT_ERROR_TEXT.ADOPT_NEWS_FULL! : '';
    return count > EXAMPLES_PER_SITUATION_MAX ? SPEECH_PROFILE_ERROR_TEXT.PROFILE_SITUATION_FULL! : '';
  };

  const added = h('span', { class: 'cc-chip cc-chip-added', text: '新增' });
  const clashes = h('span', { class: 'cc-chip cc-chip-clash', text: '矛盾' });
  const body = h('div', { class: 'cc-desk-body' });
  const tick = h('input', { attrs: { type: 'checkbox' } });
  const bar = h(
    'div',
    { class: 'cc-desk-clash' },
    h('span', { text: '和现在写的矛盾，核对后才能保存' }),
    h('label', {}, tick, '已核对'),
  );
  const why = h('p', { class: 'cc-desk-why', attrs: { role: 'alert' }, hidden: true });
  const back = h('button', { class: 'cc-desk-back', attrs: { type: 'button' } });
  const node = h(
    'div',
    { class: 'cc-desk-row', attrs: { role: 'group', 'aria-label': label, 'data-field': field, 'data-part': part } },
    h('div', { class: 'cc-desk-field' }, h('b', { text: label }), h('span', { class: 'cc-chips' }, added, clashes)),
    body,
    back,
  );
  const problem = () => {
    if (!live().length) return '';
    for (const pair of pairs) {
      const found = pair.problem?.();
      if (found) return found;
    }
    return full();
  };
  const unchecked = () => live().some((change) => change.kind === 'replace' && !change.checked);
  const sync = () => {
    for (const pair of pairs) pair.paint?.();
    added.hidden = !live().some((change) => change.kind === 'append');
    clashes.hidden = !contradicts();
    bar.hidden = !contradicts();
    bar.dataset.state = unchecked() ? 'open' : 'checked';
    tick.checked = !unchecked();
    const sentence = problem() || refused;
    why.textContent = sentence;
    why.hidden = sentence === '';
    back.textContent = live().length ? '撤回' : '放回';
    back.setAttribute('aria-label', `${back.textContent}：${label}`);
    node.classList.toggle('is-back', !live().length);
  };
  const fill = () => {
    pairs = build();
    body.replaceChildren(...pairs.flatMap((pair) => [pair.left, pair.right]), bar, why);
    sync();
  };
  tick.addEventListener('change', () => {
    for (const change of changes) if (change.kind === 'replace' && !change.takenBack) change.checked = tick.checked;
    sync();
    onEdit();
  });
  back.addEventListener('click', () => {
    const takenBack = live().length > 0;
    for (const change of changes) Object.assign(change, { takenBack, checked: false });
    refused = '';
    fill();
    onEdit();
  });
  fill();
  return {
    node,
    unchecked,
    problem,
    toMark: () => pairs.forEach((pair) => pair.toMark?.()),
    refuse(reasons) {
      refused = changes.map((change) => reasons.get(change.id)).find((reason) => reason !== undefined) ?? '';
      sync();
    },
  };
}

// ---- the page ------------------------------------------------------------------------------------------------------------
/** The open desk of one character as it is on the screen; `desk.changes` holds the decisions as they are made. */
type Panel = {
  desk: CardDesk;
  /** The draft it is shown against; `null`: the character has none, and its published profile is shown. */
  revision: number | null;
  template: Template;
  rows: Row[];
  node: HTMLElement;
  keep: ReturnType<typeof panelKeeper>;
  /** The decisions that were close to another character's lines when they were sent. */
  similar: string;
  error: HTMLElement | null;
};
const codeOf = (caught: unknown) => {
  const code = (caught as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
};
const decisionsOf = ({ changes }: CardDesk) =>
  changes.map(({ id, edit, checked, takenBack }) => ({ id, edit, checked, takenBack }));

export function cocreationDesk(host: HTMLElement, deps: Deps) {
  let desks: CardDesk[] = [];
  const panels = new Map<string, Panel>();
  /** The run of a character: under way (`null`), or the line that says why it failed. */
  const runs = new Map<string, HTMLElement | null>();
  let current: string | null = null;
  let visible = false;
  let busy = false;
  let turn = 0;
  /** Raised by every read of the list and every action, so a list that was read before the newest of them is not shown. */
  let reads = 0;
  const gone = () => deps.disposed();

  const chips = h('div', { class: 'cc-desk-chips', attrs: { role: 'group', 'aria-label': '角色' } });
  const waiting = h('span', { class: 'cc-desk-waiting', attrs: { role: 'status' }, hidden: true });
  const button = (text: string, cls: string) => h('button', { class: cls, text, attrs: { type: 'button' } });
  const drop = button('放弃', 'admin-secondary cc-desk-drop');
  const save = button('保存', 'admin-secondary cc-desk-save');
  const write = button('写进角色草稿', 'admin-primary cc-desk-write');
  hoverValue(write, '写进草稿，发布后玩家才看得到');
  const actions = h('div', { class: 'cc-desk-actions' }, waiting, drop, save, write);
  const head = h('div', { class: 'cc-desk-head' }, chips, actions);
  const ask = h('div', { class: 'cc-desk-ask' });
  const said = h('div', { class: 'cc-desk-said', attrs: { 'aria-live': 'polite' } });
  /** What was written and where to publish it: a line of its own, as the title row has no room for it in a narrow window. */
  const done = h('div', { class: 'head-status cc-desk-done', attrs: { role: 'status' } });
  const ran = h('div', { class: 'cc-desk-ran', attrs: { 'aria-live': 'polite' } });
  const state = listState({ retry: () => void load(), rows: 4 });
  const sheet = h('div', { class: 'cc-desk-sheet' });
  host.replaceChildren(done, head, ask, said, ran, state.node, sheet);

  const deskOf = (characterId: string | null) => desks.find((desk) => desk.characterId === characterId);
  const panelNow = () => (current === null ? undefined : panels.get(current));

  const sync = () => {
    const panel = panelNow();
    const open = panel?.rows.filter((row) => row.unchecked()).length ?? 0;
    const off = !panel || busy || runs.get(current!) === null;
    waiting.textContent = `${open} 处矛盾没核对`;
    waiting.hidden = open === 0;
    const blocked = off || open > 0 || panel.rows.some((row) => row.problem() !== '');
    for (const [control, disabled] of [
      [drop, off],
      [save, blocked],
      [write, blocked],
    ] as const) {
      control.disabled = disabled;
      control.dataset.locked = String(disabled);
    }
    said.replaceChildren(...(panel?.error ? [panel.error] : []));
  };

  const render = () => {
    const shown = [...new Set([...desks.map((desk) => desk.characterId), ...runs.keys()])];
    if (current === null || !shown.includes(current)) current = shown[0] ?? null;
    chips.replaceChildren(
      ...shown.map((id) => {
        const notes = deskOf(id)?.notes.length;
        const chip = h(
          'button',
          { class: 'cc-filter-chip', attrs: { type: 'button', 'aria-pressed': String(id === current) } },
          dot(deps.colour(id), 8),
          notes ? `${deps.nameOf(id)} ${notes}` : deps.nameOf(id),
        );
        chip.addEventListener('click', () => {
          if (id === current) return;
          current = id;
          ask.replaceChildren();
          render();
          void show();
        });
        return chip;
      }),
    );
    head.hidden = shown.length === 0;
    actions.hidden = !deskOf(current);
    const run = current === null ? undefined : runs.get(current);
    ran.replaceChildren(
      ...(run === null
        ? [
            h(
              'div',
              { class: 'ad-skeleton', attrs: { 'aria-hidden': 'true' } },
              ...Array.from({ length: 4 }, () => h('span', { class: 'ad-skeleton-row' })),
            ),
            h('span', { class: 'sr-only', text: '正在整理', attrs: { role: 'status' } }),
          ]
        : run
          ? [run]
          : []),
    );
    const panel = panelNow();
    sheet.replaceChildren(...(panel ? [panel.node] : []));
    if (shown.length === 0) state.done(0, '没有待整理的内容。');
    // A run says itself how it stands.
    else if (!deskOf(current)) state.done(1, '');
    sync();
  };

  /** The sheet of one desk against the draft as it was just read. */
  const build = (desk: CardDesk, template: Template, revision: number | null): Panel => {
    const name = deps.nameOf(desk.characterId);
    const fields = new Map<string, DeskChange[]>();
    for (const change of desk.changes) {
      const key = `${change.field}:${change.part}`;
      fields.set(key, [...(fields.get(key) ?? []), change]);
    }
    const clashing = (changes: DeskChange[]) => changes.some((change) => change.kind === 'replace');
    const ordered = [...fields.values()].sort((a, b) => Number(clashing(b)) - Number(clashing(a)));
    const rows = ordered.map((changes) =>
      deskRow(template, name, changes, () => {
        panel.error = null;
        sync();
      }),
    );
    const table = h(
      'section',
      { class: 'cc-desk-table', attrs: { 'aria-label': '整理结果' } },
      h(
        'div',
        { class: 'cc-desk-row is-head', attrs: { 'aria-hidden': 'true' } },
        h('span', { text: '栏目' }),
        h('div', { class: 'cc-desk-body' }, h('span', { text: '现在' }), h('span', { text: '整理后' })),
        h('span', {}),
      ),
      ...rows.map((row) => row.node),
    );
    const left = desk.leftOut.length
      ? h(
          'section',
          { class: 'cc-desk-left' },
          h('h3', { text: `没有用上 ${desk.leftOut.length}` }),
          ...desk.leftOut.map(({ detail, reason }) =>
            h('div', { class: 'cc-desk-unused' }, h('p', { text: detail }), h('p', { text: reason })),
          ),
        )
      : null;
    const node = h('div', { class: 'cc-desk-sheet-in' }, rows.length ? table : null, left);
    const panel: Panel = {
      desk,
      revision,
      template,
      rows,
      node,
      keep: keeper(node, desk, revision),
      similar: '',
      error: null,
    };
    const offer = panel.keep.bar();
    if (offer) node.prepend(offer);
    return panel;
  };
  const keeper = (node: HTMLElement, desk: CardDesk, revision: number | null) =>
    panelKeeper(
      node,
      {
        page: 'cocreation',
        character: desk.characterId,
        // The boxes are told apart by their order, so what is kept belongs to exactly these proposals beside exactly this draft.
        section: `desk:${desk.id}:${desk.revision}:${revision ?? 'none'}`,
        revision,
      },
      plainEl,
    );
  const close = (characterId: string, saved: boolean) => {
    const panel = panels.get(characterId);
    if (!panel) return;
    if (saved) panel.keep.saved();
    panel.keep.stop();
    panels.delete(characterId);
  };

  /** Reads the draft of the picked character and shows its desk beside it; what is typed there stays. */
  const show = async () => {
    const mine = ++turn;
    const characterId = current;
    const desk = deskOf(characterId);
    if (!visible || characterId === null || !desk) return;
    const before = panels.get(characterId);
    if (!before) state.loading();
    let found: Awaited<ReturnType<Deps['characters']['detail']>>;
    try {
      found = await deps.characters.detail(characterId);
    } catch (caught) {
      if (gone() || mine !== turn) return;
      if (!before) state.failed(caught);
      return;
    }
    if (gone() || mine !== turn) return;
    state.done(1, '');
    const profile = found.draft?.profile ?? found.published?.profile;
    if (!profile) {
      state.failed(null, '读不到这个角色的草稿。');
      return;
    }
    const template = profile.template as unknown as Template;
    const revision = found.draft?.revision ?? null;
    if (before?.desk.revision === desk.revision && before.revision === revision) return;
    const name = deps.nameOf(characterId);
    const typed = new Map(before?.desk.changes.map((change) => [change.id, change]));
    const changes = desk.changes.map((change): DeskChange => {
      const made = typed.get(change.id);
      const same =
        !before ||
        JSON.stringify(fieldNow(before.template, change.field, change.part, name)) ===
          JSON.stringify(fieldNow(template, change.field, change.part, name));
      const decided = made ? { edit: made.edit, checked: made.checked, takenBack: made.takenBack } : {};
      // 已核对 was said about the words that stood there.
      return { ...change, ...decided, ...(same ? {} : { checked: false }) } as DeskChange;
    });
    const error = before?.error ?? null;
    close(characterId, false);
    const panel = build({ ...desk, changes }, template, revision);
    panel.error = error;
    panels.set(characterId, panel);
    render();
    // Once the boxes have their height, each long one opens at its first mark.
    setTimeout(() => panel.rows.forEach((row) => row.toMark()), 80);
  };

  async function load() {
    const mine = ++reads;
    if (!desks.length && !runs.size) state.loading();
    let found: CardDesk[];
    try {
      found = await deps.api.cardDesks();
    } catch (caught) {
      if (gone() || mine !== reads) return;
      state.failed(caught);
      return;
    }
    if (gone() || mine !== reads) return;
    desks = found;
    for (const [id, panel] of [...panels]) if (deskOf(id)?.id !== panel.desk.id) close(id, true);
    state.done(1, '');
    deps.onCount(desks.length);
    render();
    await show();
  }

  const AGAIN = '重试 · 1 次付费调用';
  /** One run over these notes; the sheet opens when it is back. A run whose end is not known is never sent again. */
  async function tidy(characterId: string, notes: readonly Note[]) {
    if (runs.get(characterId) === null) return;
    runs.set(characterId, null);
    done.replaceChildren();
    current = characterId;
    render();
    try {
      await deps.api.cardTidy({ characterId, notes: [...notes], requestId: deps.newId() });
      if (gone()) return;
      runs.delete(characterId);
      await load();
      return;
    } catch (caught) {
      if (gone()) return;
      const code = codeOf(caught);
      const line = h('div', { class: 'cc-desk-failed', attrs: { role: 'alert' } });
      if (isInterrupted(caught)) {
        line.append(
          errorLine(null, {
            sentence: '连接断了，这次整理可能已经完成。连上后会自动再读一次整理台，请先不要重新整理。',
          }),
        );
        adminConnection.retryAfterReauth(`card-tidy:${characterId}`, () => {
          runs.delete(characterId);
          return load();
        });
      } else {
        line.append(errorLine(code));
        if (code !== 'CARD_TIDY_UNKNOWN')
          line.append(
            paidButton({
              name: 'card-tidy-again',
              label: () => AGAIN,
              confirmLabel: () => '确认付费 · 1 次',
              reason: () => '',
              onConfirm: () => void tidy(characterId, notes),
            }).root,
          );
      }
      runs.set(characterId, line);
      render();
    }
  }

  const reasonsOf = (caught: unknown) => {
    const items = (caught as { detail?: { items?: unknown } } | null)?.detail?.items;
    return new Map(
      (Array.isArray(items) ? items : []).flatMap((item: { id?: unknown; reason?: unknown }) =>
        typeof item?.id === 'number' && typeof item.reason === 'string' ? [[item.id, item.reason] as const] : [],
      ),
    );
  };
  /** What went wrong, under the head line; every box keeps what is typed in it. */
  const failed = async (panel: Panel, caught: unknown, again: () => Promise<void>) => {
    const code = codeOf(caught);
    const { characterId } = panel.desk;
    if (isInterrupted(caught)) {
      panel.keep.keepNow();
      panel.error = errorLine(null, { sentence: INTERRUPTED_LINE });
      adminConnection.retryAfterReauth(`card-desk:${characterId}`, again);
      return;
    }
    if (code === 'CARD_DESK_SIMILAR') {
      panel.similar = JSON.stringify(decisionsOf(panel.desk));
      panel.error = errorLine(code, { sentence: `${sentenceOf(code)}再点一次“写进角色草稿”就会写入。` });
      return;
    }
    // A desk that is gone was written or dropped by someone else: for this page that is a desk that changed.
    panel.error = errorLine(code === 'NOT_FOUND' ? 'CARD_DESK_CONFLICT' : code);
    const reasons = reasonsOf(caught);
    for (const row of panel.rows) row.refuse(reasons);
    if (code === 'DRAFT_CONFLICT') await show();
    if (code === 'CARD_DESK_CONFLICT' || code === 'NOT_FOUND') await load();
  };
  const act = async (panel: Panel, work: () => Promise<void>) => {
    if (busy || gone()) return;
    busy = true;
    reads += 1;
    panel.error = null;
    done.replaceChildren();
    sync();
    try {
      await work();
    } catch (caught) {
      if (!gone()) await failed(panel, caught, () => act(panel, work));
    } finally {
      busy = false;
      if (!gone()) sync();
    }
  };
  const finish = (panel: Panel) => {
    const { characterId, notes } = panel.desk;
    close(characterId, true);
    desks = desks.filter((desk) => desk.id !== panel.desk.id);
    reads += 1;
    deps.onCount(desks.length);
    render();
    deps.onSettled(characterId, notes);
    void show();
  };

  save.addEventListener('click', () => {
    const panel = panelNow();
    if (!panel) return;
    void act(panel, async () => {
      const { desk } = panel;
      const sent = JSON.stringify(decisionsOf(desk));
      const stored = await deps.api.cardDeskSave({ id: desk.id, revision: desk.revision, items: JSON.parse(sent) });
      if (gone()) return;
      desks = desks.map((entry) => (entry.id === desk.id ? stored : entry));
      // What was typed while the request ran is not stored yet, so only then does the browser's copy stay.
      if (JSON.stringify(decisionsOf(desk)) === sent) panel.keep.saved();
      panel.keep.stop();
      desk.revision = stored.revision;
      panel.keep = keeper(panel.node, desk, panel.revision);
      deps.onSettled(desk.characterId, desk.notes);
      deps.status('已保存，用到的投稿标为已采用。角色草稿还没有改。');
    });
  });
  write.addEventListener('click', () => {
    const panel = panelNow();
    if (!panel) return;
    void act(panel, async () => {
      const { desk } = panel;
      const items = decisionsOf(desk);
      const written = await deps.api.cardDeskWrite({
        id: desk.id,
        revision: desk.revision,
        items,
        expectedRevision: panel.revision,
        acceptSimilar: panel.similar === JSON.stringify(items),
      });
      if (gone()) return;
      finish(panel);
      fillStatus(
        done,
        `已写进${deps.nameOf(desk.characterId)}的草稿 ${written.revision}，还没有发布`,
        h('a', {
          class: 'cc-go',
          text: '去角色工作台发布 →',
          attrs: { href: `#/characters/${desk.characterId}` },
        }),
      );
    });
  });
  drop.addEventListener('click', async () => {
    const panel = panelNow();
    if (!panel) return;
    const sure = await inlineConfirm(ask, {
      title: '放弃整理',
      message: '放弃后，整理出来的内容和改过的字都会丢掉；保存时标为已采用的投稿会取消采用，已经发的积分不收回。',
      confirmLabel: '放弃',
    });
    if (!sure || panels.get(panel.desk.characterId) !== panel) return;
    void act(panel, async () => {
      await deps.api.cardDeskDrop({ id: panel.desk.id, revision: panel.desk.revision });
      if (gone()) return;
      finish(panel);
      deps.status(`已放弃${deps.nameOf(panel.desk.characterId)}的整理。`);
    });
  });

  return {
    load,
    tidy,
    /** The desk is the view on screen (or no longer); it reads the draft only while it is. */
    setVisible(on: boolean) {
      visible = on;
      if (!on) done.replaceChildren();
    },
    /** Whether a run over this character's notes is under way. */
    running: (characterId: string) => runs.get(characterId) === null,
  };
}

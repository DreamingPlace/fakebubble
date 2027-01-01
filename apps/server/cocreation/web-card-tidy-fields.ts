import type { CharacterTemplate } from '../../../packages/contracts/index.ts';
import {
  ADOPT_ERROR_TEXT,
  ADOPT_PERSONA_MAX,
  CocreationAdoptError,
  adoptIntoTemplate,
} from '../../../packages/contracts/cocreation-adopt.ts';
import { DAILY_LIFE_KEY, DAY_PARTS, DAY_PART_MAX, type DayPart } from '../../../packages/contracts/cocreation-day.ts';
import { PUBLIC_FACTS_MAX, validPublicFact } from '../../../packages/contracts/public-facts.ts';
import {
  LASTING_FIELDS,
  RECENT_NEWS_DAYS,
  RECENT_NEWS_MAX,
  RECENT_NEWS_MAX_LENGTH,
  lastingOutcomes,
  settledNews,
  validRecentNews,
  type LastingField,
  type RecentNewsItem,
} from '../../../packages/contracts/recent-news.ts';
import {
  CORE_FIELDS,
  CORE_FIELD_KEYS,
  CORE_FIELD_MAX,
  EXAMPLES_PER_SITUATION_MAX,
  SPEECH_PROFILE_ERROR_TEXT,
  SPEECH_SITUATIONS,
  SpeechProfileError,
  UNCATEGORIZED,
  addSample,
  bankCounts,
  cardEditable,
  cardText,
  deleteSample,
  readBank,
  readDailyLife,
  settingsOf,
  writeCoreCard,
  writeDailyPart,
} from '../../../packages/contracts/speech-profile.ts';
import { DomainError } from '../../../packages/domain/errors.ts';
import { BOUNDARY_FIELDS, PROFILE_LIMITS } from '../characters/profile-template.ts';
import { validatedTemplate } from '../characters/template-validation.ts';

/**
 * What AI 整理入卡 may propose for a character, and how a proposal is checked. Pure: it reads a template and answers text; nothing is
 * stored. Every proposal is tried on a copy of the template with the same writers and the same validation a draft save uses, so a
 * field's limit is the one the save enforces. A proposal that does not fit is never cut: it moves to the left-out list with the reason.
 */
const CARD_FIELDS = [
  'persona',
  'recentNews',
  ...CORE_FIELDS.map((field) => CORE_FIELD_KEYS[field]),
  'dialogueExamples',
  'boundaries',
  DAILY_LIFE_KEY,
  'publicFacts',
] as const;
type CardField = (typeof CARD_FIELDS)[number];

type Place = { field: CardField; part: string; replaces: string; notes: number[] };
type TextProposal = Place & { text: string };
type ExampleProposal = Place & { player: string; reply: string[] };
/** One item of 近期动态 as the model writes it: a lasting line names its field as the model reads it ('' replaces nothing). */
type NewsWords = { date: string; text: string; lasting: { field: string; text: string; replaces: string } | null };
type NewsProposal = Place & NewsWords;
type Proposal = TextProposal | ExampleProposal | NewsProposal;
type LeftOut = { note: number; detail: string; reason: string };
export type CardAnswer = { changes: Proposal[]; leftOut: LeftOut[] };

type Example = { situation: string; player: string; reply: string[] };
/** `append` adds to what is there; `replace` contradicts it and would stand in its place (`replaces` is what it takes out). */
export type CardChange = { field: CardField; part: string; notes: number[] } & (
  | { kind: 'append'; replaces: null; text: string }
  | { kind: 'replace'; replaces: string; text: string }
  | { kind: 'append'; replaces: null; player: string; reply: string[] }
  | { kind: 'replace'; replaces: Example; player: string; reply: string[] }
  // `item` is what the draft stores in `recentNews`.
  | { kind: 'append'; replaces: null; item: RecentNewsItem }
  | { kind: 'replace'; replaces: RecentNewsItem; item: RecentNewsItem }
);
export type CardReview = { changes: CardChange[]; leftOut: LeftOut[] };

/** Why a proposal does not fit, as the sentence the administrator reads in the left-out list. */
class CardFieldError extends Error {}
const fail = (reason: string): never => {
  throw new CardFieldError(reason);
};
const MISSING = '要替换的原文在现有内容里找不到，或不止一处。';
const SAME = '和现有内容一样。';
const SHAPE = '这一栏现有的结构无法自动改写。';
const TOO_LONG = '放进去会超过这一栏的上限。';

/** The name the model reads a lasting line's field by (and back). */
const lastingName = (field: LastingField) =>
  field === 'persona' || field === 'profileFacts' || field === 'publicFacts' ? field : CORE_FIELD_KEYS[field];
const lastingField = (name: string) => LASTING_FIELDS.find((field) => lastingName(field) === name);
const newsWords = ({ date, text, lasting }: RecentNewsItem): NewsWords => ({
  date,
  text,
  lasting: lasting ? { field: lastingName(lasting.field), text: lasting.text, replaces: lasting.replaces ?? '' } : null,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const len = (text: string) => [...text].length;

// ---- what the model reads -----------------------------------------------------------------------------------------------

/** 边界 is one text or list (an early adoption), or a text per part (the profile template). */
const boundaryParts = (value: unknown): Record<string, string> | null => {
  if (value !== undefined && !isObject(value)) return null;
  const stored = value ?? {};
  if (!Object.values(stored).every((text) => typeof text === 'string')) return null;
  return { ...Object.fromEntries(BOUNDARY_FIELDS.map((part) => [part, ''])), ...(stored as Record<string, string>) };
};
const boundaryLines = (value: unknown): string[] | null =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value) && value.every((line) => typeof line === 'string')
      ? value
      : null;

/** Every place a change may be proposed for, with what is there now and how much can still be added. */
export function cardPlaces(template: CharacterTemplate) {
  const settings = settingsOf(template);
  const room = (max: number, used: number) => Math.max(0, max - used);
  const text = (field: CardField, part: string, now: string, max: number, used: number) => ({
    field,
    part,
    text: now,
    // A line break joins an addition to what is there.
    room: room(max, used === 0 ? 0 : used + 1),
  });
  const parts = boundaryParts(settings.boundaries);
  const lines = boundaryLines(settings.boundaries);
  const daily = readDailyLife(template).parts;
  const counts = bankCounts(template);
  const facts = template.publicFacts ?? [];
  const news = template.recentNews ?? [];
  return [
    {
      field: 'persona' as const,
      part: '',
      text: template.persona,
      // An addition is a new paragraph (two line breaks).
      room: Math.min(ADOPT_PERSONA_MAX, room(PROFILE_LIMITS.persona, template.persona.length + 2)),
    },
    {
      field: 'recentNews' as const,
      part: '',
      items: news.map((item, index) => ({ n: index + 1, ...newsWords(item) })),
      room: room(RECENT_NEWS_MAX, news.length),
    },
    ...CORE_FIELDS.filter((field) => cardEditable(settings, field)).map((field) => {
      const now = cardText(settings, field);
      return text(CORE_FIELD_KEYS[field], '', now, CORE_FIELD_MAX, len(now));
    }),
    ...SPEECH_SITUATIONS.map((part) => ({
      field: 'dialogueExamples' as const,
      part,
      examples: readBank(template)
        .filter((entry) => entry.situation === part)
        .map((entry) => ({ n: entry.index + 1, player: entry.example.player, reply: entry.example.reply })),
      room: room(EXAMPLES_PER_SITUATION_MAX, counts[part]),
    })),
    ...(parts
      ? Object.entries(parts).map(([part, now]) => text('boundaries', part, now, PROFILE_LIMITS.text, now.length))
      : lines
        ? [{ field: 'boundaries' as const, part: '', lines, room: PROFILE_LIMITS.text }]
        : []),
    ...DAY_PARTS.map((part) => text(DAILY_LIFE_KEY, part, daily[part], DAY_PART_MAX[part], len(daily[part]))),
    { field: 'publicFacts' as const, part: '', lines: facts, room: room(PUBLIC_FACTS_MAX, facts.length) },
  ];
}

/** The settled facts a note may contradict but no proposal can change: every setting that is not one of the places above. */
export function cardCanon(template: CharacterTemplate): Record<string, unknown> {
  const settings = settingsOf(template);
  const offered = new Set<string>(cardPlaces(template).map((place) => place.field));
  const loose = readBank(template)
    .filter((entry) => entry.situation === UNCATEGORIZED)
    .map((entry) => entry.example);
  return {
    ...(template.birthDate === undefined ? {} : { birthDate: template.birthDate }),
    // The meme settings are switches, not facts.
    ...Object.fromEntries(Object.entries(settings).filter(([key]) => !offered.has(key) && !/^meme/.test(key))),
    ...(loose.length === 0 ? {} : { otherExamples: loose }),
  };
}

// ---- the model's answer -------------------------------------------------------------------------------------------------

/** Plain text: not blank, no surrounding space, no control character but the line break. */
const plain = (value: unknown, max: number): value is string =>
  typeof value === 'string' &&
  value !== '' &&
  value === value.trim() &&
  len(value) <= max &&
  !/[\u0000-\u0009\u000b-\u001f\u007f]/u.test(value);
/** One text of a proposal, from the model or typed by an administrator. The field's own limit is checked when it is tried. */
export const cardTextOk = (value: unknown): value is string => plain(value, PROFILE_LIMITS.persona);
const keysAre = (value: Record<string, unknown>, keys: string) => Object.keys(value).sort().join(',') === keys;
const DETAIL_MAX = 400;
const REASON_MAX = 200;

/** The reply must be exactly {"changes","leftOut"} in the shape the prompt gives; anything else refuses the whole answer. */
export function parseCardAnswer(reply: string, notes: number): CardAnswer | null {
  let value: unknown;
  try {
    value = JSON.parse(reply.trim());
  } catch {
    return null;
  }
  const noteOk = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= notes;
  const lasting = (raw: unknown) =>
    isObject(raw) &&
    keysAre(raw, 'field,replaces,text') &&
    lastingField(String(raw.field)) !== undefined &&
    typeof raw.replaces === 'string' &&
    cardTextOk(raw.text);
  const proposal = (raw: unknown): raw is Proposal => {
    if (!isObject(raw)) return false;
    const example = raw.field === 'dialogueExamples';
    const news = raw.field === 'recentNews';
    return (
      keysAre(
        raw,
        example
          ? 'field,notes,part,player,replaces,reply'
          : news
            ? 'date,field,lasting,notes,part,replaces,text'
            : 'field,notes,part,replaces,text',
      ) &&
      (CARD_FIELDS as readonly unknown[]).includes(raw.field) &&
      typeof raw.part === 'string' &&
      typeof raw.replaces === 'string' &&
      Array.isArray(raw.notes) &&
      raw.notes.length > 0 &&
      raw.notes.every(noteOk) &&
      new Set(raw.notes).size === raw.notes.length &&
      (example
        ? cardTextOk(raw.player) && Array.isArray(raw.reply) && raw.reply.length > 0 && raw.reply.every(cardTextOk)
        : cardTextOk(raw.text)) &&
      (!news || (typeof raw.date === 'string' && (raw.lasting === null || lasting(raw.lasting))))
    );
  };
  const leftOut = (raw: unknown): raw is LeftOut =>
    isObject(raw) &&
    keysAre(raw, 'detail,note,reason') &&
    noteOk(raw.note) &&
    plain(raw.detail, DETAIL_MAX) &&
    plain(raw.reason, REASON_MAX);
  return isObject(value) &&
    keysAre(value, 'changes,leftOut') &&
    Array.isArray(value.changes) &&
    value.changes.every(proposal) &&
    Array.isArray(value.leftOut) &&
    value.leftOut.every(leftOut)
    ? { changes: value.changes, leftOut: value.leftOut }
    : null;
}

// ---- trying a proposal on the template -----------------------------------------------------------------------------------

/** `current` with the one place that reads `old` changed to `next`; a text that is not there, or is there twice, is refused. */
const swap = (current: string, old: string, next: string) => {
  const pieces = current.split(old);
  return pieces.length === 2 ? pieces.join(next) : fail(MISSING);
};
const join = (current: string, text: string) => (current.trimEnd() === '' ? text : `${current.trimEnd()}\n${text}`);
const within = (text: string, max: number) => (text.length <= max ? text : fail(TOO_LONG));

/** A copy of the template with one setting changed. */
function withSetting(template: CharacterTemplate, key: string, value: unknown): CharacterTemplate {
  const settings = { ...settingsOf(template), [key]: value };
  return { ...template, authorCanon: { kind: 'author_canon', settings } } as CharacterTemplate;
}

function applyText(template: CharacterTemplate, { field, part, replaces, text }: TextProposal): CharacterTemplate {
  if (text === replaces) fail(SAME);
  const settings = settingsOf(template);
  const next = (current: string) => (replaces === '' ? join(current, text) : swap(current, replaces, text));
  if (field === 'persona')
    return replaces === ''
      ? adoptIntoTemplate(template, { field, text })
      : { ...template, persona: swap(template.persona, replaces, text) };
  if (field === 'publicFacts') {
    if (replaces === '') return adoptIntoTemplate(template, { field, text });
    const facts = template.publicFacts ?? [];
    if (!facts.includes(replaces)) fail(MISSING);
    if (!validPublicFact(text)) throw new CocreationAdoptError('ADOPT_FACT_INVALID');
    return { ...template, publicFacts: facts.map((fact) => (fact === replaces ? text : fact)) };
  }
  if (field === 'boundaries') {
    const parts = boundaryParts(settings.boundaries);
    if (parts) {
      if (!Object.hasOwn(parts, part)) return fail(SHAPE);
      const changed = { ...parts, [part]: within(next(parts[part]!), PROFILE_LIMITS.text) };
      return withSetting(template, field, Object.fromEntries(Object.entries(changed).filter(([, now]) => now !== '')));
    }
    if (part !== '') return fail(SHAPE);
    if (replaces === '') return adoptIntoTemplate(template, { field, text });
    if (typeof settings.boundaries === 'string') return withSetting(template, field, next(settings.boundaries));
    const lines = boundaryLines(settings.boundaries) ?? fail(SHAPE);
    if (lines.filter((line) => line.includes(replaces)).length !== 1) return fail(MISSING);
    return withSetting(
      template,
      field,
      lines.map((line) => (line.includes(replaces) ? next(line) : line)),
    );
  }
  if (field === DAILY_LIFE_KEY) {
    if (!(DAY_PARTS as readonly string[]).includes(part)) return fail(SHAPE);
    const day = part as DayPart;
    return replaces === ''
      ? writeDailyPart(template, day, text, 'append')
      : writeDailyPart(template, day, next(readDailyLife(template).parts[day]), 'replace');
  }
  const core = CORE_FIELDS.find((candidate) => CORE_FIELD_KEYS[candidate] === field) ?? fail(SHAPE);
  return replaces === ''
    ? writeCoreCard(template, core, text, 'append')
    : writeCoreCard(template, core, next(cardText(settings, core)), 'replace');
}

/** The stored example a replacement names by its number, in the situation the change is for. */
const exampleAt = (template: CharacterTemplate, { part, replaces }: Place) =>
  readBank(template).find((entry) => `${entry.index + 1}` === replaces && entry.situation === part);

function applyExample(template: CharacterTemplate, change: ExampleProposal): CharacterTemplate {
  const example = { situation: change.part, player: change.player, reply: change.reply };
  if (change.replaces === '') return addSample(template, example);
  const old = exampleAt(template, change) ?? fail(MISSING);
  const next = addSample(deleteSample(template, old.index), example);
  // The entry keeps its place, so the numbers of the others still name them.
  const list = settingsOf(next).dialogueExamples as unknown[];
  list.splice(old.index, 0, list.pop());
  return next;
}

/** Whether each stored item's lasting line will find the words it replaces, as the template stands. */
const replacing = (template: CharacterTemplate) => {
  const outcomes = lastingOutcomes(template);
  return (template.recentNews ?? []).map((item) => outcomes.get(item) === 'replaced');
};
const LOST = '这样改之后，已有的近期动态过期时就找不到要替换的原文了。';

/** The item as the draft stores it, or why it cannot be one. */
function newsItem({ date, text, lasting }: NewsWords): RecentNewsItem {
  if (text.length > RECENT_NEWS_MAX_LENGTH || text.includes('\n'))
    return fail(`近期动态每条只写一行，最多 ${RECENT_NEWS_MAX_LENGTH} 字。`);
  if (!validRecentNews([{ date, text }])) return fail('近期动态的日期不对。');
  if (!lasting) return { date, text };
  const item: RecentNewsItem = {
    date,
    text,
    lasting: {
      field: lastingField(lasting.field)!,
      text: lasting.text,
      ...(lasting.replaces === '' ? {} : { replaces: lasting.replaces }),
    },
  };
  return validRecentNews([item]) ? item : fail('近期动态过期后留下的话放不进它的栏目。');
}
function applyNews(template: CharacterTemplate, change: NewsProposal, today: string): CharacterTemplate {
  const news = template.recentNews ?? [];
  const at = newsAt(template, change);
  if (change.replaces !== '' && at < 0) return fail(MISSING);
  const item = newsItem(change);
  if (news.some(({ date, text }) => date === item.date && text === item.text) && change.replaces === '')
    return fail(SAME);
  if (at < 0 && news.length >= RECENT_NEWS_MAX) return fail(`近期动态最多 ${RECENT_NEWS_MAX} 条。`);
  const only = { ...template, recentNews: [item] };
  if (settledNews(only, today) !== only) return fail(`这一天已经过去超过 ${RECENT_NEWS_DAYS} 天，不算近期动态了。`);
  const { field, replaces } = item.lasting ?? {};
  // 公开资料 are whole lines: part of one would leave the rest of it around the new words.
  if (field === 'publicFacts' && replaces !== undefined && !(template.publicFacts ?? []).includes(replaces))
    return fail(MISSING);
  const index = at < 0 ? news.length : at;
  const next = { ...template, recentNews: at < 0 ? [...news, item] : news.with(at, item) };
  if (replaces !== undefined && !replacing(next)[index]) return fail(MISSING);
  return next;
}
/** The stored item a correction names by its number, or -1. */
const newsAt = (template: CharacterTemplate, { replaces }: Place) =>
  (template.recentNews ?? []).findIndex((_, index) => `${index + 1}` === replaces);

const isExample = (change: Proposal): change is ExampleProposal => change.field === 'dialogueExamples';
const isNews = (change: Proposal): change is NewsProposal => change.field === 'recentNews';
const applied = (template: CharacterTemplate, change: Proposal, today: string) =>
  isExample(change)
    ? applyExample(template, change)
    : isNews(change)
      ? applyNews(template, change, today)
      : applyText(template, change);
const detailOf = (change: Proposal) =>
  isExample(change)
    ? [change.player, ...change.reply].join('\n')
    : isNews(change)
      ? [`${change.date} ${change.text}`, ...(change.lasting ? [change.lasting.text] : [])].join('\n')
      : change.text;

/** Why a proposal was refused, or the error itself when it is not about the proposal. */
function reasonOf(error: unknown): string {
  if (error instanceof CardFieldError) return error.message;
  if (error instanceof SpeechProfileError) return SPEECH_PROFILE_ERROR_TEXT[error.code] ?? SHAPE;
  // The text is never blank here, so a text the adoption refuses is too long.
  if (error instanceof CocreationAdoptError)
    return error.code === 'ADOPT_TEXT_REQUIRED' ? TOO_LONG : (ADOPT_ERROR_TEXT[error.code] ?? SHAPE);
  if (error instanceof DomainError && error.code === 'RECENT_NEWS_FIELD_FULL')
    return '近期动态过期后留下的话放不进它的栏目。';
  if (error instanceof DomainError && error.code === 'RECENT_NEWS_TOO_CLOSE')
    return '近期动态过期后留下的话和别的角色太像了。';
  // The whole template no longer passes the draft's validation: the field or the settings together are too long.
  if (error instanceof DomainError) return TOO_LONG;
  throw error;
}

/** What a proposal is checked against besides the template: the character's own day, and the save's comparison with the other characters. */
export type CardCheck = { today: string; requireOwnLasting: (template: CharacterTemplate) => void };
/** The template with one proposal in it, when the draft save would take it and no stored 近期动态 loses the words it will replace. */
function tried(current: CharacterTemplate, change: Proposal, check: CardCheck): CharacterTemplate {
  const next = validatedTemplate(applied(current, change, check.today));
  const after = replacing(next);
  // The item a correction takes out is not one that loses its words.
  const corrected = isNews(change) ? newsAt(current, change) : -1;
  if (replacing(current).some((found, index) => found && index !== corrected && !after[index])) fail(LOST);
  if (isNews(change)) check.requireOwnLasting(next);
  return next;
}
/**
 * The answer as the administrator gets it. Each change is tried in turn on a copy of the template; one that does not fit is listed as
 * left out for every note it came from, and a note the model did not mention at all is listed too, so no note disappears.
 */
export function reviewCard(
  template: CharacterTemplate,
  answer: CardAnswer,
  notes: readonly string[],
  check: CardCheck,
): CardReview {
  let current = template;
  const changes: CardChange[] = [];
  const leftOut = [...answer.leftOut];
  for (const change of answer.changes) {
    const { field, part, replaces, notes: from } = change;
    const place = { field, part, notes: from };
    try {
      const next = tried(current, change, check);
      if (isExample(change)) {
        const { player, reply } = change;
        const old = replaces === '' ? undefined : exampleAt(current, change)?.example;
        changes.push(
          old
            ? {
                ...place,
                kind: 'replace',
                replaces: { situation: part, player: old.player ?? '', reply: old.reply ?? [] },
                player,
                reply,
              }
            : { ...place, kind: 'append', replaces: null, player, reply },
        );
      } else if (isNews(change)) {
        const item = newsItem(change);
        const old = current.recentNews?.[newsAt(current, change)];
        changes.push(
          old ? { ...place, kind: 'replace', replaces: old, item } : { ...place, kind: 'append', replaces: null, item },
        );
      } else if (replaces === '') changes.push({ ...place, kind: 'append', replaces: null, text: change.text });
      else changes.push({ ...place, kind: 'replace', replaces, text: change.text });
      current = next;
    } catch (error) {
      const reason = reasonOf(error);
      const detail = detailOf(change);
      leftOut.push(...from.map((note) => ({ note, detail, reason })));
    }
  }
  const mentioned = new Set([...changes.flatMap((change) => change.notes), ...leftOut.map((entry) => entry.note)]);
  notes.forEach((detail, index) => {
    if (!mentioned.has(index + 1)) leftOut.push({ note: index + 1, detail, reason: '模型没有说明怎么处理这条。' });
  });
  return {
    changes: changes.sort((a, b) => CARD_FIELDS.indexOf(a.field) - CARD_FIELDS.indexOf(b.field)),
    leftOut: leftOut.sort((a, b) => a.note - b.note),
  };
}

// ---- writing reviewed proposals -----------------------------------------------------------------------------------------

/** A reviewed change as the proposal it came from. An example or item it replaces is found by its words: its number may have moved since. */
function proposalOf(template: CharacterTemplate, change: CardChange): Proposal {
  const { field, part, notes } = change;
  const place = { field, part, notes };
  /** The number of the one stored entry that reads as `old` does; '' when nothing is replaced. */
  const numberOf = (old: unknown, stored: { n: number; words: unknown }[]) => {
    if (old === null) return '';
    const found = stored.filter(({ words }) => JSON.stringify(words) === JSON.stringify(old));
    return found.length === 1 ? `${found[0]!.n}` : fail(MISSING);
  };
  if ('item' in change) {
    const stored = (template.recentNews ?? []).map((item, index) => ({ n: index + 1, words: newsWords(item) }));
    const old = change.replaces && newsWords(change.replaces);
    return { ...place, ...newsWords(change.item), replaces: numberOf(old, stored) };
  }
  if (!('player' in change)) return { ...place, replaces: change.replaces ?? '', text: change.text };
  const stored = readBank(template).map(({ index, situation, example }) => ({
    n: index + 1,
    words: { situation, player: example.player ?? '', reply: example.reply ?? [] },
  }));
  return { ...place, player: change.player, reply: change.reply, replaces: numberOf(change.replaces, stored) };
}

/**
 * Puts reviewed changes into a template, each under the same checks as when it was proposed. One that does not fit changes nothing and is
 * named by its place in `changes`, with the reason. The list is by field, not in the order the changes were reviewed, and one may wait
 * for another (a 近期动态 replaces words that a new line brings, or a corrected one lets go of them): what did not fit is tried again
 * for as long as something else did.
 */
export function applyCardChanges(template: CharacterTemplate, changes: readonly CardChange[], check: CardCheck) {
  let current = validatedTemplate(template);
  let waiting = changes.map((_, at) => at);
  for (;;) {
    const refused: { at: number; reason: string }[] = [];
    for (const at of waiting)
      try {
        current = tried(current, proposalOf(current, changes[at]!), check);
      } catch (error) {
        refused.push({ at, reason: reasonOf(error) });
      }
    if (refused.length === 0 || refused.length === waiting.length) return { template: current, refused };
    waiting = refused.map(({ at }) => at);
  }
}

/** A 近期动态 an administrator typed: the item as the draft stores it, why it cannot be one, or null when it has not that shape. */
export function typedNews(raw: unknown): { item: RecentNewsItem } | { reason: string } | null {
  const shaped = (value: unknown, needed: string, optional: string): value is Record<string, unknown> =>
    isObject(value) && [needed, `${needed},${optional}`].some((keys) => keysAre(value, keys.split(',').sort().join()));
  const text = (...values: unknown[]) => values.every((value) => typeof value === 'string');
  if (!shaped(raw, 'date,text', 'lasting') || !text(raw.date, raw.text)) return null;
  const { lasting } = raw;
  if (
    lasting !== undefined &&
    !(
      shaped(lasting, 'field,text', 'replaces') &&
      (LASTING_FIELDS as readonly unknown[]).includes(lasting.field) &&
      text(lasting.text, lasting.replaces ?? '')
    )
  )
    return null;
  try {
    return { item: newsItem(newsWords(raw as unknown as RecentNewsItem)) };
  } catch (error) {
    return { reason: reasonOf(error) };
  }
}

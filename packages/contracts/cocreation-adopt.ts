import { COCREATION_FIELD_LABELS, type CocreationTargetField } from './cocreation-cards.ts';
import { DAILY_LIFE_KEY, dayPartOf, type DayPart } from './cocreation-day.ts';
import { PUBLIC_FACTS_MAX, PUBLIC_FACT_MAX_LENGTH, validPublicFact } from './public-facts.ts';
import { RECENT_NEWS_MAX, RECENT_NEWS_MAX_LENGTH, validRecentNews } from './recent-news.ts';
import {
  CORE_FIELD_LABELS,
  addSample,
  profileLines,
  settingsOf,
  writeCoreCard,
  writeDailyPart,
} from './speech-profile.ts';

/**
 * Turns one player idea an administrator chose into a change of a character draft's template. Pure: the caller
 * saves the result through the existing draft save API (compare-and-swap on the revision) and nothing is published.
 * `persona` is a paragraph appended to the persona text and `publicFacts` a list on the template itself; everything else lives in
 * `authorCanon.settings`. No card is routed to 幽默方式, 绝不会说的话 or 公开资料: an administrator picks them for a free note.
 */
export type AdoptField = Exclude<CocreationTargetField, 'free'> | 'humorStyle' | 'neverSay' | 'publicFacts';
export const ADOPT_FIELDS: readonly AdoptField[] = [
  'persona',
  'speechStyle',
  'humorStyle',
  'neverSay',
  'dialogueStyle',
  'dialogueExamples',
  'publicFacts',
  'interests',
  'boundaries',
  'personalityLayers',
  'fictionalPeople',
];
export const ADOPT_FIELD_LABELS: Readonly<Record<AdoptField | 'recentNews', string>> = Object.freeze({
  ...COCREATION_FIELD_LABELS,
  humorStyle: CORE_FIELD_LABELS.humor,
  neverSay: CORE_FIELD_LABELS.neverSay,
  publicFacts: '公开资料',
  recentNews: '近期动态',
});
/** Code points of one text adopted into a list field, and of one named part of 边界 (the profile importer's own cap). */
export const ADOPT_TEXT_MAX = 2000;

export type AdoptDraft =
  | { field: Exclude<AdoptField, 'dialogueExamples' | 'humorStyle' | 'neverSay'>; text: string }
  | { field: 'dialogueExamples'; situation: string; player: string; reply: string[] };

/** a part of 「一天」 is adopted into 一天的安排 (`authorCanon.settings.dailyLife`), not into one of the fields above; a 「他的近况」 note into 近期动态. */
export type AdoptTarget = AdoptField | 'dailyLife' | 'recentNews';
/** The card whose notes go into 近期动态. They are stored as free notes: the field is not one the answers table can name. */
export const RECENT_NEWS_CARD = 'theme-recent';

export class CocreationAdoptError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'CocreationAdoptError';
    this.code = code;
  }
}
const fail = (code: string): never => {
  throw new CocreationAdoptError(code);
};

/** Fields where the settings value is free text; a list of strings is also appended to, never reshaped. */
const TEXT_FIELDS = new Set<AdoptField>(['speechStyle', 'dialogueStyle']);

type Template = { persona: string; authorCanon?: { kind: 'author_canon'; settings: Record<string, unknown> } } & Record<
  string,
  unknown
>;

const nonBlank = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim().length > 0 && [...value].length <= max;

/** Longest text one adoption can add to the persona. */
export const ADOPT_PERSONA_MAX = 5000;

/**
 * Returns a modified copy of `template`. Errors are codes the editor shows next to the field:
 * ADOPT_TEXT_REQUIRED, ADOPT_EXAMPLE_INVALID, ADOPT_FACT_INVALID, ADOPT_FACTS_FULL, ADOPT_FIELD_SHAPE_UNSUPPORTED (the
 * field exists but is neither text nor a list, so there is no safe place to append).
 */
export function adoptIntoTemplate<T extends object>(template: T, draft: AdoptDraft): T {
  const next = structuredClone(template) as unknown as Template;
  if (draft.field === 'persona') {
    if (!nonBlank(draft.text, ADOPT_PERSONA_MAX)) fail('ADOPT_TEXT_REQUIRED');
    next.persona = `${next.persona.trimEnd()}\n\n${draft.text.trim()}`;
    return next as unknown as T;
  }
  if (draft.field === 'publicFacts') {
    const fact = draft.text.trim();
    if (fact === '') fail('ADOPT_TEXT_REQUIRED');
    if (!validPublicFact(fact)) fail('ADOPT_FACT_INVALID');
    const facts = next.publicFacts ?? [];
    if (!Array.isArray(facts)) return fail('ADOPT_FIELD_SHAPE_UNSUPPORTED');
    if (facts.length >= PUBLIC_FACTS_MAX) fail('ADOPT_FACTS_FULL');
    next.publicFacts = [...facts, fact];
    return next as unknown as T;
  }
  const canon = (next.authorCanon ??= { kind: 'author_canon', settings: {} });
  const settings = canon.settings;
  const current = settings[draft.field];
  if (draft.field === 'dialogueExamples') {
    if (
      !nonBlank(draft.situation, 100) ||
      !nonBlank(draft.player, 120) ||
      draft.reply.length < 1 ||
      draft.reply.length > 2 ||
      !draft.reply.every((reply) => nonBlank(reply, 120))
    )
      fail('ADOPT_EXAMPLE_INVALID');
    const example = {
      situation: draft.situation.trim(),
      player: draft.player.trim(),
      reply: draft.reply.map((reply) => reply.trim()),
    };
    if (current === undefined) settings.dialogueExamples = [example];
    else if (Array.isArray(current)) current.push(example);
    else fail('ADOPT_FIELD_SHAPE_UNSUPPORTED');
    return next as unknown as T;
  }
  if (!nonBlank(draft.text, ADOPT_TEXT_MAX)) fail('ADOPT_TEXT_REQUIRED');
  const text = draft.text.trim();
  if (current === undefined) settings[draft.field] = TEXT_FIELDS.has(draft.field) ? text : [text];
  else if (typeof current === 'string') settings[draft.field] = `${current.trimEnd()}\n${text}`;
  else if (Array.isArray(current)) current.push(text);
  else if (
    draft.field === 'boundaries' &&
    current !== null &&
    typeof current === 'object' &&
    Object.values(current).every((value) => typeof value === 'string')
  ) {
    // Without a caret the draft box appends to the last standard card.
    const part = '不符合角色的行为·表达';
    const before = (current as Record<string, string>)[part] ?? '';
    const joined = before && !before.endsWith('\n') ? before + '\n' + text : before + text;
    if ([...joined.trim()].length > ADOPT_TEXT_MAX) fail('ADOPT_PART_TOO_LONG');
    settings.boundaries = { ...current, [part]: joined };
  } else fail('ADOPT_FIELD_SHAPE_UNSUPPORTED');
  return next as unknown as T;
}

export const ADOPT_ERROR_TEXT: Record<string, string> = {
  ADOPT_TOO_SIMILAR: '这句话和别的角色太像了，不能采纳。',
  ADOPT_SIMILAR: '和别的角色有点接近，确认后再点一次采纳。',
  ADOPT_NO_DRAFT: '这个角色还没有可编辑的版本，请先在角色工作台中创建草稿。',
  ADOPT_TEXT_REQUIRED: '请先写下要加入的内容。',
  ADOPT_EXAMPLE_INVALID: '对话示例需要情境、玩家的话，以及一到两句角色的回复，且每句不超过限制长度。',
  ADOPT_FACT_INVALID: `公开资料每条只写一行，最多 ${PUBLIC_FACT_MAX_LENGTH} 字，请先精简。`,
  ADOPT_FACTS_FULL: `公开资料最多 ${PUBLIC_FACTS_MAX} 条，请先删掉一条。`,
  ADOPT_NEWS_INVALID: `近期动态每条只写一行，最多 ${RECENT_NEWS_MAX_LENGTH} 字，请先精简。`,
  ADOPT_NEWS_FULL: `近期动态最多 ${RECENT_NEWS_MAX} 条，请先在角色工作台删掉一条。`,
  ADOPT_PART_TOO_LONG: `边界的每一项最多 ${ADOPT_TEXT_MAX} 字，请先精简。`,
  ADOPT_FIELD_SHAPE_UNSUPPORTED:
    '这个字段现有的结构既不是文字也不是列表，无法自动追加。请改选其他字段，或在角色工作台手动编辑。',
};

/**
 * 近期动态 with one more item, dated `today` (a day of the character's own calendar). `stored` is the list as the
 * template reads that day, so items that are over are already out of it; nothing else is dropped to make room: throws ADOPT_TEXT_REQUIRED, ADOPT_NEWS_INVALID or ADOPT_NEWS_FULL.
 */
export function withRecentNews(stored: unknown, text: string, today: string) {
  const item = { date: today, text: text.trim() };
  if (item.text === '') return fail('ADOPT_TEXT_REQUIRED');
  if (!validRecentNews([item])) return fail('ADOPT_NEWS_INVALID');
  const items = stored ?? [];
  if (!Array.isArray(items)) return fail('ADOPT_FIELD_SHAPE_UNSUPPORTED');
  if (items.length >= RECENT_NEWS_MAX) return fail('ADOPT_NEWS_FULL');
  return [...items, item];
}

// ---- 采纳 - one answer into its destination, written by the server --------------------------------------------------------

/** Where an answer goes. `situation` is for 说话样本 (one of the eight), `part` for 一天的安排. */
export type AdoptDestination = { field: AdoptTarget; situation?: string; part?: DayPart };
export const ADOPT_DEFAULT_SITUATION = '日常闲聊';
export type AdoptAnswer =
  | { kind: 'text'; text: string; cardId: string; targetField: CocreationTargetField }
  | { kind: 'dialogue'; player: string; replies: string[]; cardId: string; targetField: CocreationTargetField };

/**
 * The destination an answer goes to when the administrator picks none ("picked as today"): a part of 一天 → 一天的安排; a dialogue →
 * 说话样本 under 日常闲聊; a 「他的近况」 note → 近期动态; a text answer → the field its card is routed to (说话风格 and 对话方式 are the 核心卡 fields), a free one → 人设.
 */
export function defaultDestination(answer: Pick<AdoptAnswer, 'kind' | 'cardId' | 'targetField'>): AdoptDestination {
  const part = dayPartOf(answer.cardId);
  if (part) return { field: 'dailyLife', part };
  if (answer.cardId === RECENT_NEWS_CARD) return { field: 'recentNews' };
  if (answer.kind === 'dialogue') return { field: 'dialogueExamples', situation: ADOPT_DEFAULT_SITUATION };
  if (answer.targetField === 'free' || answer.targetField === 'dialogueExamples') return { field: 'persona' };
  return { field: answer.targetField as AdoptField };
}

/**
 * Returns a modified copy of `template` with the answer merged into its destination. Pure; throws CocreationAdoptError or
 * SpeechProfileError (codes the caller names). A text goes in as a new line / list entry / paragraph, never over what is there;
 * one into 近期动态 is dated `today`, the character's own calendar day (YYYY-MM-DD).
 */
export function adoptAnswerIntoTemplate<T extends object>(
  template: T,
  answer: AdoptAnswer,
  destination: AdoptDestination,
  characterName: string,
  today: string,
): T {
  const plain =
    answer.kind === 'text'
      ? answer.text
      : [`玩家：${answer.player}`, ...answer.replies.map((reply) => `${characterName}：${reply}`)].join('\n');
  const { field } = destination;
  if (field === 'dailyLife') {
    const part = destination.part ?? dayPartOf(answer.cardId);
    if (!part) return fail('ADOPT_TEXT_REQUIRED');
    return writeDailyPart(template, part, plain, 'append');
  }
  if (field === 'recentNews') {
    const stored = (template as { recentNews?: unknown }).recentNews;
    return { ...structuredClone(template), recentNews: withRecentNews(stored, plain, today) };
  }
  if (field === 'dialogueExamples') {
    if (answer.kind !== 'dialogue') return fail('ADOPT_EXAMPLE_INVALID');
    return addSample(template, {
      situation: destination.situation ?? ADOPT_DEFAULT_SITUATION,
      player: answer.player,
      reply: [...answer.replies],
    });
  }
  if (field === 'speechStyle') return writeCoreCard(template, 'speechHabit', plain, 'append');
  if (field === 'humorStyle') return writeCoreCard(template, 'humor', plain, 'append');
  if (field === 'neverSay') return writeCoreCard(template, 'neverSay', plain, 'append');
  if (field === 'dialogueStyle') return writeCoreCard(template, 'length', plain, 'append');
  return adoptIntoTemplate(template, { field, text: plain });
}

// ---- independence ---------------------------------------------------------------------------------------------------------

/** Every text inside a stored value, whatever its shape. */
const textsIn = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : value !== null && typeof value === 'object'
      ? Object.values(value).flatMap(textsIn)
      : [];

/**
 * What an adoption compares with the other characters (`checkIndependence`): the 说话档案 lines and the text of every other field an
 * answer can be adopted into, and the 经历 cards (`background`): no answer goes there, but one may repeat another character's. Those are
 * prose, so they are compared sentence by sentence: one copied sentence of a long paragraph counts.
 */
export function adoptionLines(template: unknown): { text: string }[] {
  const { persona, publicFacts, recentNews } = (template ?? {}) as {
    persona?: unknown;
    publicFacts?: unknown;
    recentNews?: unknown;
  };
  const settings = settingsOf(template);
  const prose = [
    persona,
    publicFacts,
    settings.background,
    // the text only: two characters with an item of the same day are not alike
    validRecentNews(recentNews) ? recentNews.map((item) => item.text) : [],
    settings.interests,
    settings.boundaries,
    settings.personalityLayers,
    settings.fictionalPeople,
    settings[DAILY_LIFE_KEY],
  ];
  return [
    ...profileLines(template),
    ...textsIn(prose)
      .flatMap((text) => text.split(/[\n。！？!?；;]+/u))
      .map((text) => ({ text: text.trim() }))
      .filter(({ text }) => text !== ''),
  ];
}

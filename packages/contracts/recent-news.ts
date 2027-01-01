import {
  CORE_FIELDS,
  CORE_FIELD_KEYS,
  CORE_FIELD_LABELS,
  CORE_FIELD_MAX,
  INDEPENDENCE_BLOCK,
  PERSONA_MAX,
  PROFILE_FACT_MAX,
  SETTINGS_MAX,
  cardEditable,
  cardText,
  checkIndependence,
  profileLines,
  proseLines,
  settingsOf,
  type CoreField,
  type IndependenceResult,
} from './speech-profile.ts';
import { validPublicFacts } from './public-facts.ts';

/**
 * 近期动态: short dated lines about what happened to a character lately, each with the line that stays once it is over. Stored on the
 * template as `recentNews` and absent when there are none, so a template without them serializes, and hashes, exactly as one that never
 * had the field. An item counts on its day and the 8 days after it, by the character's own calendar. From then on its lasting line stands
 * in its field instead: a request built then reads it there, and the next save of the draft writes it there and drops the item.
 * The stored list never goes into a request, which carries only the date and text of the items that count when it is built.
 */
export const LASTING_FIELDS = ['persona', ...CORE_FIELDS, 'profileFacts', 'publicFacts'] as const;
export type LastingField = (typeof LASTING_FIELDS)[number];
export const LASTING_FIELD_LABELS: Readonly<Record<LastingField, string>> = Object.freeze({
  persona: '基础人设',
  ...CORE_FIELD_LABELS,
  profileFacts: '个人资料',
  publicFacts: '公开资料',
});
export interface LastingLine {
  field: LastingField;
  /** One added to `profileFacts` names its entry (`factEntry`). */
  text: string;
  /** The exact words of the field that `text` takes the place of. Absent, or not there exactly once by then: `text` is added as a line. */
  replaces?: string;
}
export interface RecentNewsItem {
  /** YYYY-MM-DD, a day of the character's own calendar. */
  date: string;
  text: string;
  /** Absent: nothing stays. */
  lasting?: LastingLine;
}
/** What a request carries of an item. */
export type SentNewsItem = Pick<RecentNewsItem, 'date' | 'text'>;

export const RECENT_NEWS_MAX = 8;
/** Counted as `maxlength` counts it (UTF-16 units), so what the editor accepts is what the server accepts. */
export const RECENT_NEWS_MAX_LENGTH = 50;
/** The days after its date on which an item still counts. */
export const RECENT_NEWS_DAYS = 8;

const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
/** Words of one line: not blank, no line break or control character. */
const words = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.trim() !== '' && value.length <= max && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const trimmed = (value: unknown, max: number): value is string => words(value, max) && value === value.trim();
const realDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
};
const validLasting = (value: unknown): value is LastingLine =>
  plain(value) &&
  only(value, ['field', 'text', 'replaces']) &&
  (LASTING_FIELDS as readonly unknown[]).includes(value.field) &&
  trimmed(value.text, CORE_FIELD_MAX) &&
  (value.replaces === undefined || words(value.replaces, CORE_FIELD_MAX));
const validItem = (value: unknown, keys: readonly string[]) =>
  plain(value) &&
  only(value, keys) &&
  realDate(value.date) &&
  trimmed(value.text, RECENT_NEWS_MAX_LENGTH) &&
  (value.lasting === undefined || validLasting(value.lasting));
const validList = (value: unknown, keys: readonly string[]) =>
  Array.isArray(value) &&
  value.length >= 1 &&
  value.length <= RECENT_NEWS_MAX &&
  value.every((item) => validItem(item, keys));

/** The stored list: 1 to 8 items. An empty list is never stored. */
export const validRecentNews = (value: unknown): value is RecentNewsItem[] =>
  validList(value, ['date', 'text', 'lasting']);
/** The list of a request: the same without the lasting lines. */
export const validSentNews = (value: unknown): value is SentNewsItem[] => validList(value, ['date', 'text']);

/** Whole days from an item's date to `today` (both YYYY-MM-DD); negative while the date is still to come. */
const daysSince = (date: string, today: string) => (Date.parse(today) - Date.parse(date)) / 86_400_000;
/** The items that count on `today`, in the stored order; undefined when none does. One dated in the future waits for its day. */
export function currentNews(stored: unknown, today: string): SentNewsItem[] | undefined {
  if (!validRecentNews(stored)) return undefined;
  const sent = stored
    .filter(({ date }) => daysSince(date, today) >= 0 && daysSince(date, today) <= RECENT_NEWS_DAYS)
    .map(({ date, text }) => ({ date, text }));
  return sent.length ? sent : undefined;
}

type NewsTemplate = { recentNews?: unknown; persona?: unknown; publicFacts?: unknown; authorCanon?: unknown };

type Stored = string | string[] | undefined;
/** The one entry of a field that holds the old words, when they are in the whole field exactly once. */
function holder(stored: Stored, replaces: string | undefined): string | null {
  if (replaces === undefined) return null;
  const [entry, ...more] = [stored ?? []].flat().filter((text) => text.includes(replaces));
  return entry !== undefined && !more.length && entry.indexOf(replaces) === entry.lastIndexOf(replaces) ? entry : null;
}
/** One field's stored value with the lasting line in it: in place of the old words, which must be there exactly once, else as a new line. */
function withLine(stored: Stored, { text, replaces }: LastingLine): string | string[] {
  const entry = holder(stored, replaces);
  if (entry !== null) {
    const at = entry.indexOf(replaces!);
    const next = entry.slice(0, at) + text + entry.slice(at + replaces!.length);
    return Array.isArray(stored) ? stored.map((item) => (item === entry ? next : item)) : next;
  }
  if (Array.isArray(stored)) return [...stored, text];
  return stored?.trim() ? `${stored.trimEnd()}\n${text}` : text;
}
/** 个人资料, name → text; null when it is stored in a shape its editor does not write. */
const factsOf = (template: NewsTemplate): Record<string, string> | null => {
  const facts = settingsOf(template).profileFacts ?? {};
  return plain(facts) && Object.values(facts).every((text) => typeof text === 'string')
    ? (facts as Record<string, string>)
    : null;
};
/** The entry of 个人资料 a line is added to, and its words: 「名称：内容」, or 其他 for a line that names none. */
export function factEntry(line: string): [name: string, text: string] {
  const [, name = '其他', text = line] = /^([^：]{1,24})：(.+)$/u.exec(line) ?? [];
  return [name.trim(), text.trim()];
}
/** 个人资料 with the lasting line in it: in place of the old words of one entry, else added to the entry it names, a new one if need be. */
function withFact(facts: Record<string, string>, lasting: LastingLine): Record<string, string> {
  const texts = Object.values(facts);
  if (holder(texts, lasting.replaces) !== null) {
    const next = withLine(texts, lasting);
    return Object.fromEntries(Object.keys(facts).map((name, at) => [name, next[at]!]));
  }
  const [name, text] = factEntry(lasting.text);
  const stored = Object.hasOwn(facts, name) ? facts[name] : undefined;
  return { ...facts, [name]: withLine(stored, { field: lasting.field, text }) as string };
}
const storedField = (template: NewsTemplate, field: LastingField): Stored => {
  if (field === 'persona' || field === 'publicFacts') return template[field] as Stored;
  if (field === 'profileFacts') return Object.values(factsOf(template) ?? {});
  return settingsOf(template)[CORE_FIELD_KEYS[field]] as Stored;
};
/** The template with one lasting line in its field. A setting of a shape its editor cannot write is left alone. */
function putLasting<T extends NewsTemplate>(template: T, lasting: LastingLine): T {
  const { field } = lasting;
  const stored = storedField(template, field);
  if (field === 'persona') return { ...template, persona: withLine(stored, lasting) };
  if (field === 'publicFacts') return { ...template, publicFacts: withLine(stored ?? [], lasting) };
  const settings = settingsOf(template);
  const put = (key: string, value: unknown) => {
    const canon = plain(template.authorCanon) ? template.authorCanon : { kind: 'author_canon' };
    return { ...template, authorCanon: { ...canon, settings: { ...settings, [key]: value } } };
  };
  if (field === 'profileFacts') {
    const facts = factsOf(template);
    return facts ? put(field, withFact(facts, lasting)) : template;
  }
  return cardEditable(settings, field) ? put(CORE_FIELD_KEYS[field], withLine(stored, lasting)) : template;
}

/** By date, and in the stored order within a day: the order in which items end. */
const inOrder = (items: readonly RecentNewsItem[]) =>
  [...items].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

/**
 * The template as it reads on `today`: an item that no longer counts is gone and its lasting line is in its field. The same object when
 * no item is over.
 */
export function settledNews<T extends NewsTemplate>(template: T, today: string): T {
  const stored = template.recentNews;
  if (!validRecentNews(stored)) return template;
  const over = ({ date }: RecentNewsItem) => daysSince(date, today) > RECENT_NEWS_DAYS;
  const ended = inOrder(stored.filter(over));
  if (!ended.length) return template;
  const left = stored.filter((item) => !over(item));
  let next = left.length ? { ...template, recentNews: left } : withoutRecentNews(template);
  for (const { lasting } of ended) if (lasting) next = putLasting(next, lasting);
  return next;
}

/** The template after each lasting line to come has gone into its field, one after the other. */
function lastingSteps<T extends NewsTemplate>(
  template: T,
): { item: RecentNewsItem; field: LastingField; replaced: boolean; template: T }[] {
  if (!validRecentNews(template.recentNews)) return [];
  let next = template;
  return inOrder(template.recentNews).flatMap((item) => {
    const { lasting } = item;
    if (!lasting) return [];
    const replaced = holder(storedField(next, lasting.field), lasting.replaces) !== null;
    next = putLasting(next, lasting);
    return [{ item, field: lasting.field, replaced, template: next }];
  });
}
/** What each lasting line will do to its field as the template stands: take the place of the old words, or be added. */
export const lastingOutcomes = (template: NewsTemplate) =>
  new Map(lastingSteps(template).map(({ item, replaced }) => [item, replaced ? 'replaced' : 'added'] as const));
const fits = (template: NewsTemplate, field: LastingField) => {
  if (field === 'persona') return typeof template.persona === 'string' && template.persona.length <= PERSONA_MAX;
  if (field === 'publicFacts') return validPublicFacts(template.publicFacts);
  const settings = settingsOf(template);
  if (field === 'profileFacts') {
    const facts = factsOf(template);
    return (
      facts !== null &&
      Object.values(facts).every((text) => text.length <= PROFILE_FACT_MAX) &&
      JSON.stringify(settings).length <= SETTINGS_MAX
    );
  }
  return cardEditable(settings, field) && [...cardText(settings, field as CoreField)].length <= CORE_FIELD_MAX;
};
/** Whether every field a lasting line goes into is within its limit from then on. */
export const lastingFits = (template: NewsTemplate) =>
  lastingSteps(template).every((step) => fits(step.template, step.field));

/** What the lines of a 基础人设 or 个人资料 step are compared with: the 说话档案 and the sentences of those two fields. */
const cardLines = (template: unknown): { text: string }[] => [
  ...profileLines(template),
  ...proseLines([(template as NewsTemplate).persona, settingsOf(template).profileFacts]),
];
/**
 * `checkIndependence` for the lasting lines of `template`: each field as it will read then, against every other character's lines, now and
 * after their own lasting lines. What the card reads today, and what `before` (the draft already saved) would read, was checked when it
 * was written. 公开资料 are no part of that check: two characters may share a fact.
 */
export function lastingIndependence(
  template: NewsTemplate,
  before: NewsTemplate | null,
  others: () => readonly { characterId: string; template: unknown }[],
): IndependenceResult {
  const withSteps = (one: NewsTemplate) => [one, ...lastingSteps(one).map((step) => step.template)];
  const read = [template, ...(before ? withSteps(before) : [])];
  let theirs: { characterId: string; template: NewsTemplate }[] | undefined;
  const seen = new Set<string>();
  const hits = lastingSteps(template)
    .flatMap((step) => {
      const linesOf = step.field === 'persona' || step.field === 'profileFacts' ? cardLines : profileLines;
      const known = new Set(read.flatMap((one) => linesOf(one).map(({ text }) => text)));
      if (linesOf(step.template).every(({ text }) => known.has(text))) return [];
      theirs ??= others().flatMap(({ characterId, template: other }) =>
        withSteps(other as NewsTemplate).map((one) => ({ characterId, template: one })),
      );
      return checkIndependence(template, step.template, theirs, linesOf).hits.filter((hit) => !known.has(hit.own));
    })
    .filter((hit) => {
      const key = JSON.stringify([hit.characterId, hit.own, hit.text]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.score - a.score);
  return {
    level: hits.some((hit) => hit.score >= INDEPENDENCE_BLOCK) ? 'block' : hits.length ? 'warn' : 'ok',
    hits,
  };
}

/** The template as a request carries it: without the stored list. */
export function withoutRecentNews<T extends NewsTemplate>(template: T): T {
  if (!('recentNews' in template)) return template;
  const { recentNews: _stored, ...rest } = template;
  return rest as T;
}

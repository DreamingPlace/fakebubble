import {
  CORE_FIELDS,
  CORE_FIELD_KEYS,
  CORE_FIELD_LABELS,
  CORE_FIELD_MAX,
  INDEPENDENCE_BLOCK,
  cardEditable,
  cardText,
  checkIndependence,
  profileLines,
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
export const LASTING_FIELDS = [...CORE_FIELDS, 'publicFacts'] as const;
export type LastingField = (typeof LASTING_FIELDS)[number];
export const LASTING_FIELD_LABELS: Readonly<Record<LastingField, string>> = Object.freeze({
  ...CORE_FIELD_LABELS,
  publicFacts: '公开资料',
});
export interface LastingLine {
  field: LastingField;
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

type NewsTemplate = { recentNews?: unknown; publicFacts?: unknown; authorCanon?: unknown };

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
const storedField = (template: NewsTemplate, field: LastingField) =>
  (field === 'publicFacts' ? template.publicFacts : settingsOf(template)[CORE_FIELD_KEYS[field]]) as Stored;
/** The template with one lasting line in its field. A 核心卡 field of a shape nobody can write (see `cardEditable`) is left alone. */
function putLasting<T extends NewsTemplate>(template: T, lasting: LastingLine): T {
  if (lasting.field === 'publicFacts')
    return { ...template, publicFacts: withLine(storedField(template, 'publicFacts') ?? [], lasting) };
  const settings = settingsOf(template);
  if (!cardEditable(settings, lasting.field)) return template;
  const key = CORE_FIELD_KEYS[lasting.field];
  const canon = plain(template.authorCanon) ? template.authorCanon : { kind: 'author_canon' };
  const next = { ...settings, [key]: withLine(storedField(template, lasting.field), lasting) };
  return { ...template, authorCanon: { ...canon, settings: next } };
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
  if (field === 'publicFacts') return validPublicFacts(template.publicFacts);
  const settings = settingsOf(template);
  return cardEditable(settings, field) && [...cardText(settings, field as CoreField)].length <= CORE_FIELD_MAX;
};
/** Whether every field a lasting line goes into is within its limit from then on. */
export const lastingFits = (template: NewsTemplate) =>
  lastingSteps(template).every((step) => fits(step.template, step.field));

/**
 * `checkIndependence` for the lasting lines of `template`: each 核心卡 line as it will read then, against every other character's lines, now
 * and after their own lasting lines. What the card reads today, and what `before` (the draft already saved) would read, was checked when it
 * was written. 公开资料 are no part of that check: two characters may share a fact.
 */
export function lastingIndependence(
  template: NewsTemplate,
  before: NewsTemplate | null,
  others: () => readonly { characterId: string; template: unknown }[],
): IndependenceResult {
  const withSteps = (one: NewsTemplate) => [one, ...lastingSteps(one).map((step) => step.template)];
  const known = new Set(
    [template, ...(before ? withSteps(before) : [])].flatMap((one) => profileLines(one).map(({ text }) => text)),
  );
  const steps = lastingSteps(template).filter((step) =>
    profileLines(step.template).some(({ text }) => !known.has(text)),
  );
  if (!steps.length) return { level: 'ok', hits: [] };
  const theirs = others().flatMap(({ characterId, template: other }) =>
    withSteps(other as NewsTemplate).map((one) => ({ characterId, template: one })),
  );
  const seen = new Set<string>();
  const hits = steps
    .flatMap((step) => checkIndependence(template, step.template, theirs).hits)
    .filter((hit) => {
      const key = JSON.stringify([hit.characterId, hit.own, hit.text]);
      if (known.has(hit.own) || seen.has(key)) return false;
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

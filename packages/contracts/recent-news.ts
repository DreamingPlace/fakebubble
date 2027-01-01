/**
 * 近期动态: short dated lines about what happened to a character lately. Stored on the template as `recentNews` and absent when there are
 * none, so a template without them serializes, and hashes, exactly as one that never had the field. The stored list never goes into a
 * request: a request carries only the items that are recent when it is built, as `TextGenerationRequest.recentNews`.
 */
export interface RecentNewsItem {
  /** YYYY-MM-DD, a day of the character's own calendar. */
  date: string;
  text: string;
}
export const RECENT_NEWS_MAX = 8;
/** Counted as `maxlength` counts it (UTF-16 units), so what the editor accepts is what the server accepts. */
export const RECENT_NEWS_MAX_LENGTH = 60;

const realDate = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
};
/** One item: a real date and one line of text, not blank, with no surrounding space, line break or control character. */
const validItem = (value: unknown): value is RecentNewsItem => {
  if (value === null || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'date,text') return false;
  const { date, text } = value as { date: unknown; text: unknown };
  return (
    realDate(date) &&
    typeof text === 'string' &&
    text !== '' &&
    text === text.trim() &&
    text.length <= RECENT_NEWS_MAX_LENGTH &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)
  );
};

/** The stored list: 1 to 8 such items. An empty list is never stored. */
export const validRecentNews = (value: unknown): value is RecentNewsItem[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= RECENT_NEWS_MAX && value.every(validItem);

/** The template as a request carries it: without the stored list. */
export function withoutRecentNews<T extends { recentNews?: unknown }>(template: T): T {
  if (!('recentNews' in template)) return template;
  const { recentNews: _stored, ...rest } = template;
  return rest as T;
}

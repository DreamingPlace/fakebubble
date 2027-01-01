import type { WeeklySchedule } from '../../../packages/contracts/index.ts';
import { currentNews, settledNews, withoutRecentNews } from '../../../packages/contracts/recent-news.ts';
import { withoutMemeUse } from '../../../packages/contracts/web-memes.ts';
import { localTime } from '../../../packages/domain/schedule.ts';

/** 近期动态 at an instant, by the character's own calendar (`schedule.timeZone`). The rules are in packages/contracts/recent-news.ts. */
type Template = {
  schedule: WeeklySchedule;
  recentNews?: unknown;
  persona?: unknown;
  publicFacts?: unknown;
  authorCanon?: unknown;
};

const today = (template: Template, now: number) => localTime(now, template.schedule.timeZone).date;

/** The template as it reads at `now`: the lasting line of every item that is over stands in its field. */
export const settledAt = <T extends Template>(template: T, now: number): T =>
  template.recentNews === undefined ? template : settledNews(template, today(template, now));
/** What a request built at `now` carries of the list; undefined when nothing is recent. */
export const recentNewsAt = (template: Template, now: number) =>
  template.recentNews === undefined ? undefined : currentNews(template.recentNews, today(template, now));
/**
 * The character of a request built at `now`: the card as it reads then, without what no prompt prints (her own meme settings; the matched
 * entries carry the level) and without the stored 近期动态.
 */
export const requestCharacter = <T extends Template>(template: T, now: number): T =>
  withoutRecentNews(withoutMemeUse(settledAt(template, now)));

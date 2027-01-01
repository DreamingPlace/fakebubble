import type { TodayContext } from '../../../packages/contracts/index.ts';
import { validRecentNews, type RecentNewsItem } from '../../../packages/contracts/recent-news.ts';
import { localTime } from '../../../packages/domain/schedule.ts';
import { validBirthDate } from '../characters/characters.ts';
import { CALENDAR_NAME_MAX, CALENDAR_TIERS, parseCalendarDays, type CalendarDay } from './calendar-days.ts';
import calendarData from './calendar-days.json' with { type: 'json' };

/**
 * What is true today by the character's own calendar: her birthday, a teammate's, and the calendar days of today and tomorrow (calendar-days.json). Pure:
 * the caller reads the character's time zone and the teammates' birth dates once, when the request is frozen. Only the month and day
 * of a birth date are ever compared, and no year, age or birth date leaves this module. Her recent 近期动态 are picked here too.
 */

/** The days of calendar-days.json (data only; see calendar-days.ts). Checked once, when this module loads. */
const CALENDAR_DAYS = parseCalendarDays(calendarData);

const TEAMMATES_MAX = 40;
const NAME_MAX = 100;
const EVENTS_MAX = 12;

/** `date` ('YYYY-MM-DD') moved by whole days, on the calendar (no time zone is involved). */
function shiftDate(date: string, days: number) {
  return new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)) + days))
    .toISOString()
    .slice(0, 10);
}

const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** Whether `date` is the birthday of `birthDate`. A Feb 29 birthday is kept on Feb 28 in a year that has no Feb 29. */
function isBirthday(date: string, birthDate: string) {
  const birth = birthDate.slice(5);
  const day = date.slice(5);
  return birth === '02-29' && !isLeapYear(Number(date.slice(0, 4))) ? day === '02-28' : day === birth;
}

/** -1 | 0 | 1 when the birthday was yesterday, is today or is tomorrow (by the character's local date); undefined otherwise. */
function birthdayOffset(localDate: string, birthDate: unknown): -1 | 0 | 1 | undefined {
  if (!validBirthDate(birthDate)) return undefined;
  for (const offset of [0, -1, 1] as const) if (isBirthday(shiftDate(localDate, offset), birthDate)) return offset;
  return undefined;
}

export interface TodayTeammate {
  name: string;
  birthDate?: unknown;
}

/**
 * The context for the character's local date `localDate`; undefined when there is nothing to say. A teammate or a character whose
 * birth date is missing or not a real date is skipped, never an error: this is colour, and must not stop a reply.
 */
export function todayContextFor(
  localDate: string,
  birthDate: unknown,
  teammates: readonly TodayTeammate[],
  days: readonly CalendarDay[] = CALENDAR_DAYS,
): TodayContext | undefined {
  const self = birthdayOffset(localDate, birthDate);
  const birthdays = teammates.flatMap((teammate) => {
    const offsetDays = birthdayOffset(localDate, teammate.birthDate);
    return offsetDays === undefined ? [] : [{ name: teammate.name, offsetDays }];
  });
  // Major days of today and of tomorrow (today's first); fun days only today. Within a day, in the order of the data file.
  const events = ([0, 1] as const).flatMap((offsetDays) => {
    const date = shiftDate(localDate, offsetDays);
    return days
      .filter((day) => day.dates[date.slice(0, 4)] === date && (offsetDays === 0 || day.tier === 'major'))
      .map(({ name, tier }) => ({ name, tier, offsetDays }));
  });
  const context: TodayContext = {
    ...(self === undefined ? {} : { selfBirthday: { offsetDays: self } }),
    ...(birthdays.length ? { teammateBirthdays: birthdays } : {}),
    ...(events.length ? { calendarEvents: events } : {}),
  };
  return Object.keys(context).length ? context : undefined;
}

/** The same, for the instant `now` in the character's time zone `timeZone`. */
export const todayContextAt = (
  now: number,
  timeZone: string,
  birthDate: unknown,
  teammates: readonly TodayTeammate[],
  days: readonly CalendarDay[] = CALENDAR_DAYS,
) => todayContextFor(localTime(now, timeZone).date, birthDate, teammates, days);

const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const offsets =
  (...allowed: number[]) =>
  (value: unknown) =>
    typeof value === 'number' && allowed.includes(value);
const sameKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).sort().join(',') === keys.join(',');
const named = (max: number) => (value: unknown) =>
  typeof value === 'string' && value.length > 0 && [...value].length <= max;

/** An item of 近期动态 is sent on its own day and the 6 days after it. */
const RECENT_NEWS_DAYS = 7;
/**
 * The stored 近期动态 that are recent at `now` by the character's calendar, in the stored order; undefined when none is. An item dated in
 * the future waits for its day.
 */
export function recentNewsAt(now: number, timeZone: string, stored: unknown): RecentNewsItem[] | undefined {
  if (!validRecentNews(stored)) return undefined;
  const today = localTime(now, timeZone).date;
  const oldest = shiftDate(today, 1 - RECENT_NEWS_DAYS);
  const recent = stored.filter(({ date }) => date >= oldest && date <= today);
  return recent.length ? recent : undefined;
}

/** A frozen `todayContext` is only read when it has exactly the shape this module writes (and is never empty). */
export function todayContextValid(value: unknown): value is TodayContext {
  if (!plain(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every((key) => ['selfBirthday', 'teammateBirthdays', 'calendarEvents'].includes(key)))
    return false;
  const { selfBirthday, teammateBirthdays, calendarEvents } = value;
  const list = (items: unknown, max: number, ok: (item: Record<string, unknown>) => boolean) =>
    Array.isArray(items) && items.length > 0 && items.length <= max && items.every((item) => plain(item) && ok(item));
  const person = (item: Record<string, unknown>) =>
    sameKeys(item, ['name', 'offsetDays']) && named(NAME_MAX)(item.name) && offsets(-1, 0, 1)(item.offsetDays);
  // A fun day is only ever reported for today.
  const event = (item: Record<string, unknown>) =>
    sameKeys(item, ['name', 'offsetDays', 'tier']) &&
    named(CALENDAR_NAME_MAX)(item.name) &&
    (CALENDAR_TIERS as readonly unknown[]).includes(item.tier) &&
    offsets(...(item.tier === 'fun' ? [0] : [0, 1]))(item.offsetDays);
  return (
    (selfBirthday === undefined ||
      (plain(selfBirthday) && sameKeys(selfBirthday, ['offsetDays']) && offsets(-1, 0, 1)(selfBirthday.offsetDays))) &&
    (teammateBirthdays === undefined || list(teammateBirthdays, TEAMMATES_MAX, person)) &&
    (calendarEvents === undefined || list(calendarEvents, EVENTS_MAX, event))
  );
}

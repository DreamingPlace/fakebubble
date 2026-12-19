import type { TodayContext } from '../../../packages/contracts/index.ts';
import { localTime } from '../../../packages/domain/schedule.ts';
import { validBirthDate } from '../characters/characters.ts';
import { MOVING_FESTIVALS } from './festival-dates.ts';

/**
 * What is true today by the character's own calendar: her birthday, a teammate's, and the festivals of today and tomorrow. Pure:
 * the caller reads the character's time zone and the teammates' birth dates once, when the request is frozen. Only the month and day
 * of a birth date are ever compared, and no year, age or birth date leaves this module.
 */

/** Festivals that fall on the same month and day every year. The moving ones are in festival-dates.ts. */
const FIXED_FESTIVALS: Readonly<Record<string, string>> = {
  '01-01': '元旦',
  '02-14': '情人节',
  '12-25': '圣诞',
  '12-31': '跨年',
};
const MOVING = new Map<string, string[]>();
for (const [date, name] of MOVING_FESTIVALS) MOVING.set(date, [...(MOVING.get(date) ?? []), name]);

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
): TodayContext | undefined {
  const self = birthdayOffset(localDate, birthDate);
  const birthdays = teammates.flatMap((teammate) => {
    const offsetDays = birthdayOffset(localDate, teammate.birthDate);
    return offsetDays === undefined ? [] : [{ name: teammate.name, offsetDays }];
  });
  const events = ([0, 1] as const).flatMap((offsetDays) => {
    const date = shiftDate(localDate, offsetDays);
    const fixed = FIXED_FESTIVALS[date.slice(5)];
    return [...(fixed ? [fixed] : []), ...(MOVING.get(date) ?? [])].map((name) => ({ name, offsetDays }));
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
) => todayContextFor(localTime(now, timeZone).date, birthDate, teammates);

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

/** A frozen `todayContext` is only read when it has exactly the shape this module writes (and is never empty). */
export function todayContextValid(value: unknown): value is TodayContext {
  if (!plain(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every((key) => ['selfBirthday', 'teammateBirthdays', 'calendarEvents'].includes(key)))
    return false;
  const { selfBirthday, teammateBirthdays, calendarEvents } = value;
  const list = (items: unknown, max: number, name: (v: unknown) => boolean, offset: (v: unknown) => boolean) =>
    Array.isArray(items) &&
    items.length > 0 &&
    items.length <= max &&
    items.every(
      (item) => plain(item) && sameKeys(item, ['name', 'offsetDays']) && name(item.name) && offset(item.offsetDays),
    );
  return (
    (selfBirthday === undefined ||
      (plain(selfBirthday) && sameKeys(selfBirthday, ['offsetDays']) && offsets(-1, 0, 1)(selfBirthday.offsetDays))) &&
    (teammateBirthdays === undefined || list(teammateBirthdays, TEAMMATES_MAX, named(NAME_MAX), offsets(-1, 0, 1))) &&
    (calendarEvents === undefined || list(calendarEvents, EVENTS_MAX, named(20), offsets(0, 1)))
  );
}

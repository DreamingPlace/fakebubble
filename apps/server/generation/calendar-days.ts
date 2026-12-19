/**
 * The days a character may mention, as data: `calendar-days.json`, one entry per day with its tier and its date in each of the
 * years 2026-2030 (the dates are precomputed, so a lunar or moving day such as 春节 or 感恩节（美国） is just a date). Adding a
 * day, or a year, is a change to that file only; `parseCalendarDays` refuses a file that is not whole, and loading it at start
 * means a bad file never reaches a reply.
 *
 * - `major`: reported for today and for tomorrow.
 * - `fun`: optional colour, reported for today only.
 *
 * How the starter dates were made (offline, once): the lunar days (腊八, 除夕, 春节, 元宵, 端午, 七夕, 中秋, 重阳) come from the Python
 * packages `lunardate` 0.3.1 and `zhdate`, which agree; Node's built-in ICU Chinese calendar disagrees on 春节 of 2027 and 2030,
 * so it was not used. 清明 and 冬至 come from the sun's apparent longitude (15 and 270 degrees) in Beijing time. 母亲节 (second
 * Sunday of May), 父亲节 (third Sunday of June) and 感恩节（美国） (fourth Thursday of November) were computed from the weekday.
 */
export const CALENDAR_TIERS = ['major', 'fun'] as const;
export type CalendarTier = (typeof CALENDAR_TIERS)[number];
export const CALENDAR_YEARS = [2026, 2027, 2028, 2029, 2030] as const;

export interface CalendarDay {
  name: string;
  tier: CalendarTier;
  /** Local calendar date ('YYYY-MM-DD') by year. */
  dates: Record<string, string>;
}

const DAY_NAME_MAX = 20;
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const realDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/**
 * The days of a parsed `calendar-days.json`, or a DomainError-free `Error` naming the first thing wrong: a name that is not text or is
 * too long, a tier that is not `major` or `fun`, a date that is not a real calendar date, a date in the wrong year, a year of
 * 2026-2030 without a date, a year outside them, a day listed twice, or two days sharing a name.
 */
export function parseCalendarDays(raw: unknown): CalendarDay[] {
  if (!plain(raw) || Object.keys(raw).join() !== 'days' || !Array.isArray(raw.days))
    throw new Error('calendar-days: need { days: [] }');
  const names = new Set<string>();
  return raw.days.map((entry: unknown, at: number) => {
    const where = `calendar-days: entry ${at}`;
    if (!plain(entry) || Object.keys(entry).sort().join() !== 'dates,name,tier')
      throw new Error(`${where}: need name, tier, dates`);
    const { name, tier, dates } = entry;
    if (typeof name !== 'string' || !name.trim() || name !== name.trim() || [...name].length > DAY_NAME_MAX)
      throw new Error(`${where}: bad name`);
    if (names.has(name)) throw new Error(`${where}: ${name} is listed twice`);
    names.add(name);
    if (!(CALENDAR_TIERS as readonly unknown[]).includes(tier))
      throw new Error(`${where} (${name}): tier must be major or fun`);
    if (!plain(dates) || Object.keys(dates).sort().join() !== CALENDAR_YEARS.join())
      throw new Error(`${where} (${name}): need a date for exactly ${CALENDAR_YEARS[0]}-${CALENDAR_YEARS.at(-1)}`);
    for (const [year, date] of Object.entries(dates))
      if (typeof date !== 'string' || !realDate(date) || !date.startsWith(`${year}-`))
        throw new Error(`${where} (${name}): ${year} has a bad date`);
    return { name, tier: tier as CalendarTier, dates: dates as Record<string, string> };
  });
}

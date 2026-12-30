/**
 * Every time an export writes, and the days its 开始 / 结束 filters select: America/Los_Angeles, whatever the machine's own zone. A file
 * is read away from the console, so each time carries its offset (-08:00 in winter, -07:00 in summer). Not for a figure counted per UTC
 * day or hour: its column says UTC. Compare instants, never these texts: in autumn a later time can read as an earlier one.
 */
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const losAngeles = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'longOffset',
});
const parts = (at: number) =>
  Object.fromEntries(losAngeles.formatToParts(at).map((part) => [part.type, part.value])) as Record<
    'year' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'timeZoneName',
    string
  >;
/** YYYY-MM-DD */
export const exportDay = (at: number) => {
  const p = parts(at);
  return `${p.year}-${p.month}-${p.day}`;
};
/** YYYY-MM-DD HH:mm:ss -08:00 */
export const exportTime = (at: number) => {
  const p = parts(at);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName.replace('GMT', '')}`;
};

/** Los Angeles midnight of the day whose UTC midnight is `utc`: 7 hours later in summer time, else 8 (the clocks never change at midnight). */
const midnight = (utc: number) => utc + (parts(utc + 7 * HOUR_MS).hour === '00' ? 7 : 8) * HOUR_MS;
/** The first instant of a Los Angeles day (YYYY-MM-DD). */
export const dayStart = (day: string) => midnight(Date.parse(`${day}T00:00:00Z`));
/** The first instant after it: a day the clocks change on has 23 or 25 hours. */
export const dayEnd = (day: string) => midnight(Date.parse(`${day}T00:00:00Z`) + DAY_MS);

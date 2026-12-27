/** Number and time formats shared by 概览, 系统状态 and 积分发放: whole dollars and cents from micro-dollars, ages in plain words. */
export const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
export const PROVIDER_LABELS = { deepseek: 'DeepSeek（文字）', fish: 'Fish（语音 · 按字节上限估算）' } as const;
/** A provider as the console names it everywhere (系统状态, 模型): DeepSeek, Fish; an unknown id as it is. */
export const providerName = (provider: string) =>
  ({ deepseek: 'DeepSeek', fish: 'Fish', gemini: 'Gemini', xai: 'xAI', grok: 'Grok' })[provider] ?? provider;
export const ageText = (ms: number | null) => {
  if (ms === null) return '—';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} 小时` : `${Math.floor(hours / 24)} 天`;
};

/**
 * Every time the console shows is Los Angeles time, whatever the machine's own zone. The zone is named once, in the console header
 * (`zoneText`), so no time carries it. Not for a figure counted per UTC day (it says UTC) or a time in a character's own zone.
 */
const losAngeles = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
});
const parts = (at: number) =>
  Object.fromEntries(losAngeles.formatToParts(at).map((part) => [part.type, part.value])) as Record<
    'year' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'timeZoneName',
    string
  >;
/** YYYY-MM-DD */
export const dateText = (at: number) => {
  const p = parts(at);
  return `${p.year}-${p.month}-${p.day}`;
};
/** HH:mm */
export const timeText = (at: number) => {
  const p = parts(at);
  return `${p.hour}:${p.minute}`;
};
/** YYYY-MM-DD HH:mm */
export const dateTimeText = (at: number | null) => (at === null ? '—' : `${dateText(at)} ${timeText(at)}`);
/** YYYY-MM-DD HH:mm:ss */
export const dateTimeSecondsText = (at: number) => `${dateTimeText(at)}:${parts(at).second}`;
export type LosAngelesZone = 'PDT' | 'PST';
/** The abbreviation that applies at `at`: PST in winter, PDT in summer. */
export const zoneName = (at: number) => parts(at).timeZoneName as LosAngelesZone;
/** YYYY-MM-DD HH:mm PST: for a time that may lie in the other half of the year, or in the hour that repeats. */
export const dateTimeZoneText = (at: number) => `${dateTimeText(at)} ${zoneName(at)}`;
/** The header's one line, with the abbreviation that applies at `now`. */
export const zoneText = (now: number) => `时间：洛杉矶（${zoneName(now)}）`;

const DAY_MS = 86_400_000;
/** How far the Los Angeles clock is ahead of UTC at `at` (negative). */
const offsetAt = (at: number) => Date.parse(`${dateTimeSecondsText(at).replace(' ', 'T')}Z`) - at;
/**
 * The instants a time typed in Los Angeles means: one on an ordinary day, none in the hour the clocks skip in spring, two (the PDT one
 * first) in the hour that repeats in autumn. The offsets a day before and a day after differ only around such a change.
 */
const instantsOf = (day: string, time: string) => {
  const wall = Date.parse(`${day}T${time}:00Z`);
  const found = [wall - DAY_MS, wall + DAY_MS].map((at) => wall - offsetAt(at));
  return [...new Set(found)].filter((at) => dateTimeText(at) === `${day} ${time}`);
};
export type TypedTime = { at: number } | { problem: string; repeated: boolean };
/**
 * A typed Los Angeles time (a real YYYY-MM-DD and HH:mm) as the instant to send. A time the clocks skip is refused; one that occurs
 * twice needs `meant`, the zone the person chose. Never guessed: both come back as the sentence to show.
 */
export function typedTime(day: string, time: string, meant: LosAngelesZone | null = null): TypedTime {
  const found = instantsOf(day, time);
  if (found.length === 0)
    return { problem: `${day} ${time} 不存在：这天开始夏令时，02:00 直接跳到 03:00。请换一个时间。`, repeated: false };
  const at = found.length === 1 ? found[0] : found.find((one) => zoneName(one) === meant);
  return at === undefined
    ? { problem: `${day} ${time} 会出现两次：这天结束夏令时。请选 PDT（第一次）还是 PST（第二次）。`, repeated: true }
    : { at };
}
/**
 * The instant a chart bucket starts, for the buckets that are a time: 'YYYY-MM-DDTHH' (an hour) and 'YYYY-MM-DDTHH:MM' (5 minutes), both
 * written in UTC by the server. null for a day ('YYYY-MM-DD'): a day is counted in UTC and stays that UTC date.
 */
export const bucketAt = (bucket: string) =>
  bucket.length <= 10 ? null : Date.parse(bucket.length > 13 ? `${bucket}:00Z` : `${bucket}:00:00Z`);

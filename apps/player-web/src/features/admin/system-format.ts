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
/** The header's one line, with the abbreviation that applies at `now`: PST in winter, PDT in summer. */
export const zoneText = (now: number) => `时间：洛杉矶（${parts(now).timeZoneName}）`;
/**
 * The instant a chart bucket starts, for the buckets that are a time: 'YYYY-MM-DDTHH' (an hour) and 'YYYY-MM-DDTHH:MM' (5 minutes), both
 * written in UTC by the server. null for a day ('YYYY-MM-DD'): a day is counted in UTC and stays that UTC date.
 */
export const bucketAt = (bucket: string) =>
  bucket.length <= 10 ? null : Date.parse(bucket.length > 13 ? `${bucket}:00Z` : `${bucket}:00:00Z`);

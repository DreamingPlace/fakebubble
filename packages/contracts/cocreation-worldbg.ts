import { cocreationTextOk } from './cocreation-cards.ts';

/**
 * Part 65: a player's suggestion for the world background. One free text per suggestion, stored in its own table (the inbox's `kind`
 * column only allows character / memo / pair). The limits are shared by the server and both screens.
 */
export const WORLDBG_LIMITS = Object.freeze({
  /** Code points of one suggestion: a player may have a whole story to tell, so this is generous (owner: up to 1500). */
  text: 1500,
  /** Suggestions per account (principal) per day; the day is UTC+8. */
  perDay: 3,
  /** UTC+8 in ms: a day number is floor((now + offset) / dayMs). */
  utc8Ms: 8 * 3_600_000,
  dayMs: 86_400_000,
  /** What the inbox keeps of the cast draft's 世界背景 next to the suggestion. */
  note: 1000,
});

/** Same content rule as every other co-creation text: non-blank, no control characters, counted in code points. */
export const worldbgTextOk = (value: unknown): value is string => cocreationTextOk(value, WORLDBG_LIMITS.text);

/** The UTC+8 calendar day a moment falls on (a whole number) and the ms until the next one starts. */
export const worldbgDay = (now: number) => Math.floor((now + WORLDBG_LIMITS.utc8Ms) / WORLDBG_LIMITS.dayMs);
export const worldbgUntilTomorrow = (now: number) =>
  Math.max(1, (worldbgDay(now) + 1) * WORLDBG_LIMITS.dayMs - WORLDBG_LIMITS.utc8Ms - now);

/** The 采纳 / 不采纳 / 复制 / 标为已处理 marks of one suggestion (an adoption itself is `adopted_at`). */
export const WORLDBG_HOW = ['rejected', 'copied', 'handled'] as const;
export type WorldbgHow = (typeof WORLDBG_HOW)[number];
export type WorldbgStatus = 'new' | 'processed' | 'archived';

export const WORLDBG_ERROR_TEXT: Record<string, string> = {
  WORLDBG_DAILY_LIMIT: '今天的 3 条都提过了，明天再来',
  COCREATION_IP_LIMIT: '今天的共创次数用完了，明天再来吧',
  WORLDBG_TEXT_INVALID: '内容不太合适，检查一下长度再试试（最多 1500 字）。',
  WORLDBG_UNAVAILABLE: '暂时不能写这个，稍后再试试。',
  unknown: '没能交出去，稍后再试一次。写的内容还在这里。',
};

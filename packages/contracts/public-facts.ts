/**
 * 公开资料: short plain facts everyone knows about a character, themselves and every teammate. Stored on the template as `publicFacts` and absent
 * when there are none, so a template without them serializes, and hashes, exactly as one that never had the field.
 */
export const PUBLIC_FACTS_MAX = 5;
/** Counted as `maxlength` counts it (UTF-16 units), so what the editor accepts is what the server accepts. */
export const PUBLIC_FACT_MAX_LENGTH = 30;

/** One line of text: not blank, no surrounding space, no line break or control character. */
export const validPublicFact = (value: unknown): value is string =>
  typeof value === 'string' &&
  value !== '' &&
  value === value.trim() &&
  value.length <= PUBLIC_FACT_MAX_LENGTH &&
  !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);

/** The stored list: 1 to 5 such lines. An empty list is never stored. */
export const validPublicFacts = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length >= 1 && value.length <= PUBLIC_FACTS_MAX && value.every(validPublicFact);

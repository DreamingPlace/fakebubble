/**
 * What counts as one emoji: a flag, a keycap, or a pictograph with its variation selector, skin tone, tag and joined parts. Characters
 * that are ordinary text unless a selector makes them a picture (© ™ ‼ ▶) count only with the selector; the symbols and hearts of
 * U+2600 to U+27BF always do, since a model often writes ❤ without one.
 */
const PICTOGRAPH =
  '(?:\\p{Emoji_Presentation}|(?=\\p{Extended_Pictographic})[\\u2600-\\u27BF\\u{1F000}-\\u{1FAFF}]|\\p{Extended_Pictographic}(?=\\uFE0F))' +
  '[\\uFE0E\\uFE0F]?\\p{Emoji_Modifier}?[\\u{E0020}-\\u{E007F}]*';
const EMOJI = `(?:\\p{Regional_Indicator}{2}|[0-9#*]\\uFE0F?\\u20E3|${PICTOGRAPH}(?:\\u200D${PICTOGRAPH})*)`;
const RUN = new RegExp(`\\s*(?:${EMOJI}\\s*)+`, 'gu');

/** The text without its emoji. Where a run of them stood between spaces, one space stays. */
export const dropEmoji = (text: string) => text.replace(RUN, (run) => (/\s/u.test(run) ? ' ' : '')).trim();

/** What a voice says of a line: the line without its emoji, or '' when nothing but punctuation is left. A line with none is unchanged. */
export function spokenText(text: string): string {
  const words = dropEmoji(text);
  return words === text.trim() ? text : /[\p{L}\p{N}]/u.test(words) ? words : '';
}

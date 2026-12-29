/**
 * The one character a circle or a mark shows for a name: its first letter, digit or Han character. Punctuation, symbols and emoji in
 * front are passed over (「（小明）」 → 小, 「@Kay」 → K); a keycap emoji (1️⃣) is a digit that is drawn as an emoji, so it is passed over
 * too. A name with nothing to show gets a neutral dot.
 */
export const nameInitial = (name: string) => name.match(/[\p{L}\p{N}](?!\uFE0F?\u20E3)/u)?.[0] ?? '·';

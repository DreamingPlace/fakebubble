/**
 * Letters from a script a reply never uses. The writer (DeepSeek at its higher sampling temperature above all) sometimes drops a
 * word of another alphabet into a Chinese bubble ("这话来得有点 прям啊"); nothing in the draft or the guard catches it and the voice
 * would read it aloud. `applyTextReview` runs this once on the final bubbles, so the stored reply, the shown text and the spoken
 * text are the same cleaned text.
 *
 * Kept: Han, Latin, kana, hangul, bopomofo (注音 is a Chinese phonetic script that players type on purpose), and everything that
 * is not a letter (digits, punctuation, symbols, emoji, spaces) or a mark that belongs to a kept letter. Removed: every other run
 * of letters (Cyrillic, Greek, Arabic, Hebrew, Thai, Devanagari, ...) with the marks attached to it.
 */
import type { DialogueBubble } from '../../../packages/contracts/index.ts';

const KEPT_SCRIPTS =
  '\\p{Script=Han}\\p{Script=Latin}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Bopomofo}\\p{Script=Common}\\p{Script=Inherited}';
const FOREIGN = `(?:(?![${KEPT_SCRIPTS}])[\\p{L}\\p{M}])`;
const WORD = `${FOREIGN}(?:${FOREIGN}|\\p{M})*`;
/** One stretch: a foreign word, or several of them separated only by spaces. The spaces around it go with it. */
const STRETCH = new RegExp(`[ \\t\\u3000]*${WORD}(?:[ \\t\\u3000]+${WORD})*[ \\t\\u3000]*`, 'gu');
const HAS_FOREIGN = new RegExp(FOREIGN, 'u');
/** Characters that keep a space between two words (Latin and digits, hangul), so removing a word between them keeps one. */
const SPACED = /[\p{Script=Latin}\p{Script=Hangul}\p{N}]/u;
const CLAUSE = /[，,、；;：:]/u;
const MARK = /[，,、；;：:。！？!?….]/u;

const lastChar = (text: string) => [...text].at(-1) ?? '';
const firstChar = (text: string) => [...text][0] ?? '';

/** The text with every foreign run removed and the space or clause punctuation left behind tidied; unchanged text comes back as it is. */
function stripText(text: string): { text: string; count: number } {
  if (!HAS_FOREIGN.test(text)) return { text, count: 0 };
  const pieces: string[] = [];
  let count = 0;
  let from = 0;
  const cuts: { start: number; end: number; spaced: boolean }[] = [];
  for (const match of text.matchAll(STRETCH)) {
    cuts.push({ start: match.index, end: match.index + match[0].length, spaced: /\s/u.test(match[0]) });
    count += 1;
  }
  // `join` carries what to put between the piece before a cut and the piece after it.
  const joins: boolean[] = [];
  for (const cut of cuts) {
    pieces.push(text.slice(from, cut.start));
    joins.push(cut.spaced);
    from = cut.end;
  }
  pieces.push(text.slice(from));
  let out = pieces[0]!;
  for (let i = 1; i < pieces.length; i++) {
    let next = pieces[i]!;
    // Two comma-like marks (or a comma and a stop) that the removed word used to separate become one: the later one stays.
    if (next !== '' && CLAUSE.test(lastChar(out)) && MARK.test(firstChar(next)))
      out = out.slice(0, -lastChar(out).length);
    // Nothing before the removed word: a comma now leading the text goes. Nothing after it: a trailing comma goes.
    if (out === '' && CLAUSE.test(firstChar(next))) next = next.replace(/^[，,、；;：:]+/u, '');
    if (next === '') out = out.replace(/[，,、；;：:]+$/u, '');
    const space =
      joins[i - 1]! && out !== '' && next !== '' && SPACED.test(lastChar(out)) && SPACED.test(firstChar(next));
    out += (space ? ' ' : '') + next;
  }
  return { text: out.trim(), count };
}

/**
 * The reply's final bubbles without foreign-script runs. `kept` lists, for each bubble that is left, the index it had; a bubble
 * left empty is not in it. `count` is the number of stretches removed in the whole reply (0 = nothing changed).
 */
export function stripReplyScripts(bubbles: readonly DialogueBubble[]): {
  bubbles: DialogueBubble[];
  kept: number[];
  count: number;
} {
  const out: DialogueBubble[] = [];
  const kept: number[] = [];
  let count = 0;
  bubbles.forEach((bubble, index) => {
    const stripped = stripText(bubble.text);
    count += stripped.count;
    if (stripped.text === '') return;
    out.push(stripped.count === 0 ? bubble : { ...bubble, text: stripped.text });
    kept.push(index);
  });
  return { bubbles: out, kept, count };
}

/** One content-free line per affected reply: the provider that wrote the draft and how many stretches were removed. */
export function logReplyScriptStripped(provider: string, count: number) {
  if (count > 0) console.log(JSON.stringify({ event: 'web_reply_script_stripped', provider, count }));
}

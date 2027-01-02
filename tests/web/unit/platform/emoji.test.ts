import assert from 'node:assert/strict';
import test from 'node:test';
import { dropEmoji, spokenText } from '../../../../packages/contracts/emoji.ts';
import { EMOJI_GROUPS } from '../../../../apps/player-web/src/features/chat/emoji-picker.ts';

test('the picker offers about 80 emoji, each once, and every one of them is known as an emoji', () => {
  const all = EMOJI_GROUPS.flat();
  assert.equal(all.length, 84);
  assert.equal(new Set(all).size, all.length);
  for (const emoji of all) assert.equal(spokenText(emoji), '', emoji);
});

test('emoji are dropped whole: joined families, flags, keycaps, skin tones and hearts without a selector', () => {
  for (const emoji of ['👨‍👩‍👧', '🇨🇳', '1️⃣', '👍🏽', '❤', '❤️', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', '❤️‍🔥', '™️'])
    assert.equal(dropEmoji(`早${emoji}安`), '早安', emoji);
  assert.equal(dropEmoji('hello 😂 world'), 'hello world', 'one space stays between words');
});

test('ordinary characters are not emoji', () => {
  for (const text of ['10086', '#1 * 2', '©2026', '买™', '～(￣▽￣)', '「好」！？…', ' 两边有空格 '])
    assert.equal(spokenText(text), text);
});

test('a line of emoji and punctuation has nothing to say', () => {
  for (const text of ['😂', '😂😂！', '…🥺', '👍 👍 ~']) assert.equal(spokenText(text), '', text);
  assert.equal(spokenText('晚安🌙！'), '晚安！');
});

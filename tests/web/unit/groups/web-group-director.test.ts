import assert from 'node:assert/strict';
import test from 'node:test';
import {
  directSpeakers,
  followedSpeaker,
  isShortQuestion,
  speakerCount,
  type DirectorInput,
  type DirectorMember,
} from '../../../../apps/server/groups/web-group-director.ts';

const member = (characterId: string, signals: Partial<DirectorMember> = {}): DirectorMember => ({
  characterId,
  mentioned: null,
  quoted: false,
  named: false,
  onTopic: false,
  spokeLast: false,
  quiet: false,
  ...signals,
});
const IDS = ['a', 'b', 'c', 'd'];
const input = (seed: string, extra: Partial<DirectorInput> = {}): DirectorInput => ({
  seed,
  maxSpeakers: 4,
  speakerWeights: [25, 25, 25, 25],
  members: IDS.map((id) => member(id)),
  previous: null,
  followUp: null,
  rating: () => undefined,
  ...extra,
});
const SEEDS = Array.from({ length: 4_000 }, (_, index) => `seed-${index}`);

test('the same seed and the same facts give the same list; other seeds give other lists', () => {
  for (const seed of SEEDS.slice(0, 50)) assert.deepEqual(directSpeakers(input(seed)), directSpeakers(input(seed)));
  const lists = new Set(SEEDS.slice(0, 200).map((seed) => directSpeakers(input(seed)).join()));
  assert.ok(lists.size > 20, 'the order varies with the seed');
});

test('how many speak follows the weights over many seeds, never above the maximum or the members who can answer', () => {
  const share = (speakerWeights: number[], available = 8) => {
    const counts = new Array<number>(speakerWeights.length + 1).fill(0);
    for (const seed of SEEDS)
      counts[speakerCount({ seed, maxSpeakers: speakerWeights.length, speakerWeights }, available)]!++;
    return counts.slice(1).map((count) => Math.round((100 * count) / SEEDS.length));
  };
  for (const weights of [[45, 40, 15], [10, 20, 70], [0, 100, 0], [100], [5, 5, 5, 5, 80]])
    for (const [index, percent] of share(weights).entries())
      assert.ok(Math.abs(percent - weights[index]!) <= 2, `${weights}: count ${index + 1} came out ${percent}%`);
  // Two members who can answer: everything above two is two.
  const two = share([45, 40, 15], 2);
  assert.equal(two[2], 0);
  assert.ok(Math.abs(two[1]! - 55) <= 2);
  assert.equal(directSpeakers(input('x', { members: [member('a')] })).length, 1);
});

test('who speaks first: a mention, then a quote, then a name or topic; the one who just spoke waits, the quiet are helped', () => {
  const first = (members: DirectorMember[], extra: Partial<DirectorInput> = {}) =>
    new Set(SEEDS.slice(0, 300).map((seed) => directSpeakers(input(seed, { members, ...extra }))[0]));
  assert.deepEqual(
    first([member('a', { quoted: true, named: true, quiet: true }), member('b', { mentioned: 0 })]),
    new Set(['b']),
  );
  assert.deepEqual(first([member('a', { quoted: true }), member('b', { named: true, onTopic: true })]), new Set(['a']));
  assert.deepEqual(first([member('a'), member('b', { named: true })]), new Set(['b']));
  assert.deepEqual(first([member('a'), member('b', { onTopic: true })]), new Set(['b']));
  assert.deepEqual(first([member('a', { spokeLast: true }), member('b')]), new Set(['b']));
  assert.equal(first([member('a'), member('b', { quiet: true })]).size, 2, 'a small boost, not a rule');
  const quiet = SEEDS.filter(
    (seed) => directSpeakers(input(seed, { members: [member('a'), member('b', { quiet: true })] }))[0] === 'b',
  ).length;
  assert.ok(quiet / SEEDS.length > 0.8);
  // Several mentions keep the order they were written in.
  assert.deepEqual(
    directSpeakers(
      input('y', {
        speakerWeights: [0, 0, 0, 100],
        members: [member('a'), member('b', { mentioned: 1 }), member('c', { mentioned: 0 }), member('d')],
      }),
    ).slice(0, 2),
    ['c', 'b'],
  );
});

test('a follow-up question goes back to the one who just spoke; a plain statement does not', () => {
  const first = (text: string) =>
    new Set(
      SEEDS.slice(0, 300).map(
        (seed) =>
          directSpeakers(
            input(seed, {
              members: [member('a', { spokeLast: true }), member('b'), member('c', { quiet: true })],
              previous: 'a',
              followUp: isShortQuestion(text) ? 'a' : null,
            }),
          )[0],
      ),
    );
  for (const text of [
    '谁不戴啊?',
    '谁不戴啊？',
    '真的？',
    '哪个',
    '那是啥',
    '说什么呢',
    '怎么了',
    '为什么呀',
    '你戴吗 ',
  ])
    assert.deepEqual(first(text), new Set(['a']), text);
  for (const text of ['我也不戴', '哈哈哈', '真的?我不信', `${'我今天'.repeat(7)}怎么办？`])
    assert.ok(!first(text).has('a'), text);
});

test('a follow-up to a member who did not speak last goes to that member, and the last speaker still waits', () => {
  const first = (followUp: string | null) =>
    new Set(
      SEEDS.slice(0, 300).map(
        (seed) =>
          directSpeakers(
            input(seed, {
              members: [member('a'), member('b', { spokeLast: true }), member('c', { quiet: true })],
              previous: 'b',
              followUp,
            }),
          )[0],
      ),
    );
  assert.deepEqual(first('a'), new Set(['a']));
  assert.ok(!first(null).has('b'));
});

test('of several who replied, a question asks the one whose line it picks up, else the one mentioned, else the last', () => {
  const lines = [
    { characterId: 'a', text: '我不戴帽子' },
    { characterId: 'a', text: '热' },
    { characterId: 'b', text: '我刚吃完火锅' },
  ];
  assert.equal(followedSpeaker('谁不戴啊?', lines, []), 'a', 'a word of its line');
  assert.equal(followedSpeaker('哪家火锅?', lines, ['a']), 'b', 'the line outweighs the mention');
  assert.equal(followedSpeaker('为什么呀', lines, ['a']), 'a', 'no word of any line: the one mentioned');
  assert.equal(followedSpeaker('帽子配火锅?', lines, ['a']), 'a', 'words of both lines tell nothing');
  assert.equal(followedSpeaker('为什么呀', lines, []), 'b');
  assert.equal(followedSpeaker('为什么呀', lines, ['a', 'b']), 'b', 'both mentioned');
  assert.equal(followedSpeaker('为什么呀', lines, ['c']), 'b', 'the one mentioned did not reply');
  assert.equal(followedSpeaker('你刚说啥', lines, []), 'b', '你, 刚 and 说 stand in any line');
  assert.equal(followedSpeaker('为什么呀', [], ['a']), null);
});

test('the star rating toward the speaker before counts; a missing one is no rating, not zero stars', () => {
  const rated = (stars: Record<string, number>) =>
    SEEDS.filter(
      (seed) =>
        directSpeakers(
          input(seed, {
            members: [member('a'), member('b')],
            previous: 'z',
            rating: (from, to) => (to === 'z' ? stars[from] : undefined),
          }),
        )[0] === 'a',
    ).length / SEEDS.length;
  assert.equal(rated({ a: 5, b: 0 }), 1);
  assert.equal(rated({ a: 0, b: 5 }), 0);
  const even = rated({});
  assert.ok(even > 0.45 && even < 0.55);
  assert.equal(rated({ a: 0 }), 0, 'zero stars is below no rating');
  assert.equal(rated({ a: 5 }), 1, 'five stars is above it');
  // It is the speaker before in the list that counts, so it shapes who comes second too.
  const second = directSpeakers(
    input('z', {
      speakerWeights: [0, 0, 100, 0],
      members: [member('a', { mentioned: 0 }), member('b'), member('c'), member('d')],
      rating: (from, to) => (to === 'a' && from === 'c' ? 5 : undefined),
    }),
  );
  assert.deepEqual(second.slice(0, 2), ['a', 'c']);
});

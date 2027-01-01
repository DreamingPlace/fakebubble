// AI 整理入卡, without a provider: the prompt and its pin, what the model reads, and how an answer becomes proposals and a left-out list.
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOUNDARY_FIELDS, PROFILE_LIMITS } from '../../../../apps/server/characters/profile-template.ts';
import { validatedTemplate } from '../../../../apps/server/characters/template-validation.ts';
import { cardTidyUserMessage } from '../../../../apps/server/cocreation/web-card-tidy.ts';
import {
  cardCanon,
  cardPlaces,
  parseCardAnswer,
  reviewCard,
  type CardAnswer,
} from '../../../../apps/server/cocreation/web-card-tidy-fields.ts';
import {
  CARD_TIDY_PROMPT,
  CARD_TIDY_PROMPT_SHA256,
  cardTidyHash,
} from '../../../../apps/server/cocreation/web-card-tidy-prompt.ts';
import { ADOPT_PERSONA_MAX } from '../../../../packages/contracts/cocreation-adopt.ts';
import type { CharacterTemplate } from '../../../../packages/contracts/index.ts';
import { DAY_PARTS, DAY_PART_MAX } from '../../../../packages/contracts/cocreation-day.ts';
import { PUBLIC_FACTS_MAX, PUBLIC_FACT_MAX_LENGTH } from '../../../../packages/contracts/public-facts.ts';
import {
  CORE_FIELD_MAX,
  EXAMPLE_PLAYER_MAX,
  EXAMPLE_REPLY_MAX,
  EXAMPLES_PER_SITUATION_MAX,
} from '../../../../packages/contracts/speech-profile.ts';
import { textRequest } from '../../../text-fixtures.ts';

const template = (settings: Record<string, unknown> = {}, more: Partial<CharacterTemplate> = {}) =>
  validatedTemplate({
    ...textRequest().character,
    persona: '外冷内热，嘴硬心软。',
    authorCanon: { kind: 'author_canon', settings },
    ...more,
  });
type Change = CardAnswer['changes'][number];
const change = (field: Change['field'], text: string, more: Partial<Change> = {}) =>
  ({ field, part: '', replaces: '', text, notes: [1], ...more }) as Change;
const example = (part: string, player: string, reply: string[], replaces = '') =>
  ({ field: 'dialogueExamples', part, replaces, player, reply, notes: [1] }) as Change;
/** One proposal tried alone: what became of it. */
const review = (from: CharacterTemplate, ...changes: Change[]) => reviewCard(from, { changes, leftOut: [] }, ['笔记']);
const fits = (from: CharacterTemplate, one: Change) => {
  const { changes, leftOut } = review(from, one);
  assert.equal(changes.length + leftOut.length, 1, 'a proposal is either offered or listed as left out');
  return changes.length === 1;
};
const TOO_LONG = '放进去会超过这一栏的上限。';

test('the prompt is pinned, and the limits it names are the ones a save enforces', () => {
  assert.equal(cardTidyHash(), CARD_TIDY_PROMPT_SHA256);
  assert.equal(CARD_TIDY_PROMPT_SHA256, '6100714dd15a7cf42a90d13c045598487858342d4b6a1cd8b428538ce78d8c3c');
  for (const limit of [
    `A line of publicFacts has at most ${PUBLIC_FACT_MAX_LENGTH} characters`,
    `"player" has at most ${EXAMPLE_PLAYER_MAX} characters`,
    `one or two lines of at most ${EXAMPLE_REPLY_MAX} characters each`,
  ])
    assert.ok(CARD_TIDY_PROMPT.includes(limit), limit);
  const fields = new Set(cardPlaces(template()).map((place) => place.field));
  for (const field of fields)
    assert.match(CARD_TIDY_PROMPT, new RegExp(`^- ${field}[:,]`, 'm'), 'every field is explained');
  assert.equal(fields.size, 10);
});

test('the prompt carries the rules: no player’s point of view, no joke as a catchphrase, hard limits, short replies, contradictions', () => {
  for (const rule of [
    "Remove the player's point of view.",
    'Never turn a one-off joke into a catchphrase.',
    'A hard limit goes here and nowhere else',
    'A short reply to a situation becomes an entry of dialogueExamples',
    'is a replacement, never an addition',
  ])
    assert.ok(CARD_TIDY_PROMPT.includes(rule), rule);
});

test('the model reads the draft, its public facts, its 近况 and the notes by number, never which submission they are', () => {
  const from = template(
    {
      background: [
        { title: '成长背景', text: '在海边长大' },
        { title: '近况', text: '在准备比赛' },
      ],
      speechStyle: '句子短',
      profileFacts: { 身高: '180' },
      memeLevel: 'know',
    },
    { publicFacts: ['是校队队长'] },
  );
  const message = JSON.parse(
    cardTidyUserMessage({
      name: '甲',
      template: from,
      notes: [
        { id: 'submission-x', ordinal: 3, question: '问题', text: '回答' },
        { id: 'submission-y', ordinal: 0, question: '对话', player: '在吗', replies: ['在'] },
      ],
    }),
  );
  const place = (field: string, part = '') =>
    message.fields.find((entry: { field: string; part: string }) => entry.field === field && entry.part === part);
  assert.equal(place('background', '近况').text, '在准备比赛');
  assert.equal(place('speechStyle').text, '句子短');
  assert.equal(place('speechStyle').room, CORE_FIELD_MAX - 4);
  assert.deepEqual(place('publicFacts').lines, ['是校队队长']);
  assert.equal(place('publicFacts').room, PUBLIC_FACTS_MAX - 1);
  assert.deepEqual(message.canon, {
    birthDate: '2012-05-17',
    profileFacts: { 身高: '180' },
    background: [{ title: '成长背景', text: '在海边长大' }],
  });
  assert.deepEqual(message.notes, [
    { n: 1, question: '问题', text: '回答' },
    { n: 2, question: '对话', player: '在吗', replies: ['在'] },
  ]);
  assert.ok(!JSON.stringify(message).includes('submission-'));
});

test('an answer that is not exactly the asked shape is refused whole', () => {
  const good = change('persona', '怕黑');
  const entry = { note: 1, detail: '细节', reason: '原因' };
  const answer = (changes: unknown[], leftOut: unknown[] = []) => JSON.stringify({ changes, leftOut });
  assert.deepEqual(parseCardAnswer(answer([good], [entry]), 1), { changes: [good], leftOut: [entry] });
  for (const bad of [
    'x',
    '[]',
    '{"changes":[]}',
    '{"changes":[],"leftOut":[],"more":1}',
    answer([{ ...good, field: 'world' }]),
    answer([{ ...good, notes: [] }]),
    answer([{ ...good, notes: [2] }]),
    answer([{ ...good, notes: [1, 1] }]),
    answer([{ ...good, text: '' }]),
    answer([{ ...good, text: 'a\u0007' }]),
    answer([{ ...good, kind: 'append' }]),
    answer([{ ...good, field: 'dialogueExamples' }]),
    answer([example('调侃', '在吗', [])]),
    answer([good], [{ ...entry, note: 0 }]),
    answer([good], [{ ...entry, reason: '' }]),
    answer([good], [{ note: 1, detail: '细节' }]),
  ])
    assert.equal(parseCardAnswer(bad, 1), null, bad);
});

test('every field’s limit: text that just fits is offered, one character more is left out with the reason', () => {
  const now = '现有';
  const of = (n: number) => '字'.repeat(n);
  const room = (max: number) => max - now.length - 1;
  const rows: [Change['field'], string, CharacterTemplate, number][] = [
    ['persona', '', template({}, { persona: now }), ADOPT_PERSONA_MAX],
    // An addition to the persona starts a new paragraph: two line breaks.
    ['persona', '', template({}, { persona: of(PROFILE_LIMITS.persona - 10) }), 8],
    ['background', '近况', template({ background: [{ title: '近况', text: now }] }), room(PROFILE_LIMITS.text)],
    ...(['speechStyle', 'humorStyle', 'neverSay', 'dialogueStyle'] as const).map(
      (field): [Change['field'], string, CharacterTemplate, number] => [
        field,
        '',
        template({ [field]: now }),
        room(CORE_FIELD_MAX),
      ],
    ),
    ...BOUNDARY_FIELDS.map((part): [Change['field'], string, CharacterTemplate, number] => [
      'boundaries',
      part,
      template({ boundaries: { [part]: now } }),
      room(PROFILE_LIMITS.text),
    ]),
    ...DAY_PARTS.map((part): [Change['field'], string, CharacterTemplate, number] => [
      'dailyLife',
      part,
      template({ dailyLife: { [part]: now } }),
      room(DAY_PART_MAX[part]),
    ]),
    ['publicFacts', '', template({}, { publicFacts: [now] }), PUBLIC_FACT_MAX_LENGTH],
  ];
  for (const [field, part, from, most] of rows) {
    const label = `${field} ${part}`;
    const offered = cardPlaces(from).find((place) => place.field === field && place.part === part)!;
    if (field !== 'publicFacts') assert.equal(offered.room, most, `${label}: the room the model is told`);
    assert.ok(fits(from, change(field, of(most), { part })), `${label} fits`);
    const over = review(from, change(field, of(most + 1), { part }));
    assert.deepEqual(over.changes, [], `${label} over`);
    assert.equal(over.leftOut[0]!.detail, of(most + 1), 'never cut');
    if (field === 'persona' || field === 'background' || field === 'boundaries')
      assert.equal(over.leftOut[0]!.reason, TOO_LONG, label);
    else assert.match(over.leftOut[0]!.reason, /最多/, label);
  }
});

test('several proposals for one place share its limit, and dialogue examples and public facts are counted', () => {
  const half = '字'.repeat(CORE_FIELD_MAX / 2);
  const shared = review(template(), change('speechStyle', half), change('speechStyle', `${half.slice(1)}句`));
  assert.deepEqual([shared.changes.length, shared.leftOut.length], [1, 1], 'the line break no longer fits');

  const bank = Array.from({ length: EXAMPLES_PER_SITUATION_MAX - 1 }, (_, index) => ({
    situation: '调侃',
    player: `玩家${index}`,
    reply: ['回答'],
  }));
  const from = template({ dialogueExamples: bank });
  const two = review(from, example('调侃', '第六条', ['好']), example('调侃', '第七条', ['好']));
  assert.deepEqual([two.changes.length, two.leftOut.length], [1, 1]);
  assert.ok(fits(from, example('安慰', '玩', ['字'.repeat(EXAMPLE_REPLY_MAX)])));
  assert.ok(!fits(from, example('安慰', '玩', ['字'.repeat(EXAMPLE_REPLY_MAX + 1)])));
  assert.ok(!fits(from, example('安慰', '字'.repeat(EXAMPLE_PLAYER_MAX + 1), ['好'])));
  assert.ok(!fits(from, example('安慰', '玩', ['一', '二', '三'])));
  assert.ok(!fits(from, example('没有的情境', '玩', ['一'])));

  const facts = template({}, { publicFacts: Array.from({ length: PUBLIC_FACTS_MAX }, (_, index) => `资料${index}`) });
  assert.match(review(facts, change('publicFacts', '又一条')).leftOut[0]!.reason, /最多 5 条/);
  assert.ok(fits(facts, change('publicFacts', '换一条', { replaces: '资料2' })), 'a full list can still be corrected');
});

test('a contradiction is a replacement that names the words it takes out, never an addition', () => {
  const from = template(
    {
      background: [{ title: '近况', text: '在准备比赛。' }],
      speechStyle: '句子短。从不用表情。',
      boundaries: { [BOUNDARY_FIELDS[0]!]: '不喝酒。' },
      dailyLife: { morning: '六点起床。' },
      dialogueExamples: [
        { situation: '调侃', player: '笨蛋', reply: ['你才是'] },
        { situation: '安慰', player: '难过', reply: ['抱抱'] },
      ],
    },
    { publicFacts: ['住在三楼'] },
  );
  const swaps = [
    change('persona', '外热内热', { replaces: '外冷内热' }),
    change('background', '比赛结束了', { part: '近况', replaces: '在准备比赛' }),
    change('speechStyle', '很爱用表情', { replaces: '从不用表情' }),
    change('boundaries', '滴酒不沾', { part: BOUNDARY_FIELDS[0]!, replaces: '不喝酒' }),
    change('dailyLife', '十点才起', { part: 'morning', replaces: '六点起床' }),
    change('publicFacts', '住在五楼', { replaces: '住在三楼' }),
  ];
  const { changes, leftOut } = review(from, ...swaps, example('安慰', '难过', ['别哭'], '2'));
  assert.deepEqual(leftOut, []);
  assert.ok(changes.every((entry) => entry.kind === 'replace'));
  for (const { field, replaces, text } of swaps as { field: string; replaces: string; text: string }[])
    assert.partialDeepStrictEqual(
      changes.find((entry) => entry.field === field),
      { kind: 'replace', replaces, text },
    );
  assert.partialDeepStrictEqual(
    changes.find((entry) => entry.field === 'dialogueExamples'),
    {
      kind: 'replace',
      replaces: { situation: '安慰', player: '难过', reply: ['抱抱'] },
      reply: ['别哭'],
    },
  );

  const added = review(from, change('publicFacts', '养了一只猫')).changes[0]!;
  assert.deepEqual([added.kind, added.replaces], ['append', null]);
});

test('a replacement whose old words are not there exactly once is left out, not turned into an addition', () => {
  const from = template(
    { speechStyle: '句子短，很短', boundaries: ['不喝酒', '不抽烟，不喝酒'], dialogueExamples: [] },
    { publicFacts: ['住在三楼'] },
  );
  for (const wrong of [
    change('persona', '怕黑', { replaces: '不怕黑' }),
    change('speechStyle', '长', { replaces: '短' }),
    change('boundaries', '喝酒', { replaces: '不喝酒' }),
    change('publicFacts', '住在五楼', { replaces: '三楼' }),
    example('安慰', '难过', ['别哭'], '1'),
  ]) {
    const { changes, leftOut } = review(from, wrong);
    assert.deepEqual(changes, [], wrong.field);
    assert.equal(leftOut[0]!.reason, '要替换的原文在现有内容里找不到，或不止一处。');
  }
  const same = review(from, change('publicFacts', '住在三楼', { replaces: '住在三楼' }));
  assert.equal(same.leftOut[0]!.reason, '和现有内容一样。');
});

test('boundaries kept as one list or one text take an addition and a correction as they are', () => {
  for (const boundaries of [['不喝酒', '不抽烟'], '不喝酒，不抽烟']) {
    const from = template({ boundaries });
    assert.deepEqual(
      cardPlaces(from)
        .filter((place) => place.field === 'boundaries')
        .map((place) => place.part),
      [''],
    );
    assert.ok(fits(from, change('boundaries', '不熬夜')));
    assert.ok(fits(from, change('boundaries', '偶尔喝酒', { replaces: '不喝酒' })));
    assert.ok(!fits(from, change('boundaries', '不熬夜', { part: BOUNDARY_FIELDS[0]! })));
  }
});

test('the left-out list keeps the model’s reasons, adds what did not fit, and no note disappears', () => {
  const answer: CardAnswer = {
    changes: [
      change('dailyLife', '早上先泡茶', { part: 'morning', notes: [1] }),
      change('publicFacts', '字'.repeat(PUBLIC_FACT_MAX_LENGTH + 1), { notes: [2, 4] }),
    ],
    leftOut: [{ note: 1, detail: '想和他一起喝茶', reason: '只是玩家的愿望' }],
  };
  const { changes, leftOut } = reviewCard(template(), answer, ['一', '二', '三', '四']);
  assert.equal(changes.length, 1);
  assert.deepEqual(
    leftOut.map(({ note, reason }) => [note, reason]),
    [
      [1, '只是玩家的愿望'],
      [2, '公开资料每条只写一行，最多 30 字，请先精简。'],
      [3, '模型没有说明怎么处理这条。'],
      [4, '公开资料每条只写一行，最多 30 字，请先精简。'],
    ],
  );
  assert.equal(leftOut[2]!.detail, '三', 'an unmentioned note is listed in its own words');
});

test('reviewing proposals never changes the profile they are for', () => {
  const from = template({
    speechStyle: '句子短',
    dialogueExamples: [{ situation: '调侃', player: '嗨', reply: ['嗯'] }],
  });
  const before = structuredClone(from);
  review(from, change('speechStyle', '尾音长'), example('调侃', '嗨', ['哦'], '1'), change('persona', '怕黑'));
  assert.deepEqual(from, before);
  assert.deepEqual(cardCanon(template({ pets: '猫', memeLevel: 'know' })), { birthDate: '2012-05-17', pets: '猫' });
});

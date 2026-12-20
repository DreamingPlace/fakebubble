import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import type { CastCharacter } from '../../../../packages/contracts/web-cast.ts';
import {
  ROSTER_FACT_MAX,
  ROSTER_FACTS_MAX,
  isPlaceholderText,
  publicFacts,
  rosterBirthday,
  validRosterBirthday,
} from '../../../../apps/server/generation/writer-roster.ts';
import { writerDraftMessages } from '../../../../apps/server/generation/writer-v8.ts';
import { textRequest } from '../../../text-fixtures.ts';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const v8 = (over: Partial<TextGenerationRequest> = {}): TextGenerationRequest => {
  const { relationship: _drop, ...base } = textRequest();
  return { ...base, writer: 'v8', ...over } as TextGenerationRequest;
};
const ROSTER_HEAD = '\n\n队友名单（JSON，只有名片）：';
/** sha256 of the draft messages of the request in the test below, as origin/main builds them. */
const MAIN_NO_EXTRAS = '02c0a3d1a4419fe5688b4fd365fd440506888ab2d731edfd32f0b2dd0cfe1fcd';

/** A published cast card with every private field filled, so a leak shows. */
const SECRET = {
  selfConcept: 'SECRET-selfConcept',
  profile: 'SECRET-profile 家住老城区',
  personality: 'SECRET-personality',
  performance: 'SECRET-performance',
  hidden: 'SECRET-hidden',
  sample: 'SECRET-sample',
  avoid: 'SECRET-avoid',
  experienceTitle: 'SECRET-experience-title',
  experienceText: 'SECRET-experience-text',
  unmapped: 'SECRET-unmapped',
  inherited: 'SECRET-inherited',
};
const card = (catchphrases: string[], over: { oneLiner?: string } = {}): CastCharacter => {
  const text = (value: string, at: number) => ({ id: `t${at}`, text: value });
  return {
    characterId: 'c',
    identity: {
      oneLiner: over.oneLiner ?? '爱笑的主唱',
      names: [text('甲', 0)],
      aliases: [],
      selfConcept: SECRET.selfConcept,
      prototype: { personId: 'p', inherited: SECRET.inherited, notInherited: SECRET.inherited },
    },
    profile: SECRET.profile,
    personality: SECRET.personality,
    speech: {
      catchphrases: catchphrases.map(text),
      samples: [text(SECRET.sample, 90)],
      avoid: [text(SECRET.avoid, 91)],
    },
    experiences: [{ id: 'e', title: SECRET.experienceTitle, text: SECRET.experienceText }],
    performance: SECRET.performance,
    hidden: [text(SECRET.hidden, 92)],
    unmapped: SECRET.unmapped,
  };
};

test('birthday: the template date as MM-DD, never the year, and a leap day stays 02-29', () => {
  assert.equal(rosterBirthday('2012-05-17'), '05-17');
  assert.equal(rosterBirthday('1998-12-01'), '12-01');
  assert.equal(rosterBirthday('2000-02-29'), '02-29');
  assert.equal(rosterBirthday('2024-02-29'), '02-29');
  for (const value of ['2012-05-17', '2000-02-29']) assert.ok(!rosterBirthday(value)!.includes(value.slice(0, 4)));
});

test('birthday: a missing or invalid birthDate gives nothing', () => {
  for (const value of [
    undefined,
    null,
    '',
    0,
    20120517,
    {},
    [],
    '2012-5-17',
    '12-05-17',
    '2012-13-01',
    '2012-00-10',
    '2012-04-31',
    '2001-02-29',
    '1900-02-29',
    '2012-05-17T00:00:00Z',
    ' 2012-05-17',
    '05-17',
  ])
    assert.equal(rosterBirthday(value), undefined, JSON.stringify(value));
});

test('birthday: a request card carries only a real MM-DD (a leap day is one)', () => {
  for (const value of ['01-01', '02-29', '12-31']) assert.equal(validRosterBirthday(value), true, value);
  for (const value of ['13-01', '00-10', '04-31', '02-30', '5-17', '2012-05-17', '05-17 ', '', undefined, 517])
    assert.equal(validRosterBirthday(value), false, String(value));
});

test('facts: the catchphrases of the card, labelled, in the card’s order, and nothing else of the card', () => {
  assert.deepEqual(publicFacts(card(['真的假的', '行吧行吧'])), ['口头禅：真的假的', '口头禅：行吧行吧']);
  assert.deepEqual(publicFacts(card([])), []);
});

test('facts: hidden settings, 演绎说明, boundaries, relations, stories and every other private field are never read', () => {
  const facts = publicFacts(card(['真的假的']));
  const json = JSON.stringify(facts);
  for (const secret of Object.values(SECRET)) assert.ok(!json.includes(secret), secret);
  // with no catchphrase at all the private fields give nothing
  assert.deepEqual(publicFacts(card([])), []);
});

test('facts: at most ROSTER_FACTS_MAX, the first ones', () => {
  assert.equal(ROSTER_FACTS_MAX, 3);
  const all = ['一', '二', '三', '四', '五'].map((text) => `说${text}`);
  assert.deepEqual(
    publicFacts(card(all)),
    all.slice(0, 3).map((text) => `口头禅：${text}`),
  );
});

test('facts: each is at most ROSTER_FACT_MAX characters; one over is dropped whole, never cut', () => {
  assert.equal(ROSTER_FACT_MAX, 50);
  const label = '口头禅：'.length;
  const fits = '字'.repeat(ROSTER_FACT_MAX - label);
  const over = '字'.repeat(ROSTER_FACT_MAX - label + 1);
  const facts = publicFacts(card([over, fits, '短的']));
  assert.deepEqual(facts, [`口头禅：${fits}`, '口头禅：短的']);
  assert.equal(facts[0]!.length, ROSTER_FACT_MAX);
  for (const fact of facts) assert.ok(fact.length <= ROSTER_FACT_MAX);
  // a dropped fact leaves room for the next one
  assert.deepEqual(publicFacts(card([over, '甲', '乙', '丙', '丁'])), ['口头禅：甲', '口头禅：乙', '口头禅：丙']);
});

test('facts: placeholders, empty and template text are skipped', () => {
  const placeholders = [
    '',
    '   ',
    '-',
    '——',
    '…',
    '。。。',
    '待补充',
    '待填写',
    '待填',
    '暂无',
    '无',
    '没有',
    '未设置',
    '未设定',
    '未填写',
    '未知',
    '不详',
    'TBD',
    'todo',
    'N/A',
    'none',
    'null',
    'xxx',
    '？？',
    '口头禅',
    '常用词与口头禅',
    '{{口头禅}}',
    '<口头禅>',
    '【口头禅】',
    '（请填写口头禅）',
    '(示例)',
  ];
  for (const text of placeholders) assert.equal(isPlaceholderText(text), true, JSON.stringify(text));
  assert.deepEqual(publicFacts(card(placeholders)), []);
  assert.deepEqual(publicFacts(card([...placeholders, '真的假的'])), ['口头禅：真的假的']);
  // real words that merely contain a placeholder word are kept
  for (const text of ['无所谓啦', '没有就算了', '未知数', 'to do list', '行吧']) {
    assert.equal(isPlaceholderText(text), false, text);
    assert.deepEqual(publicFacts(card([text])), [`口头禅：${text}`]);
  }
});

test('facts: a repeat and the card’s own one-liner are not facts', () => {
  assert.deepEqual(publicFacts(card(['真的假的', '真的假的', '行吧'])), ['口头禅：真的假的', '口头禅：行吧']);
  assert.deepEqual(publicFacts(card(['爱笑的主唱', '行吧'])), ['口头禅：行吧']);
});

// ---- the request ---------------------------------------------------------------------------------------------------------------

test('the roster block carries birthday and facts after the one-liner, and only when a card has them', () => {
  const roster = [
    { name: '甲', aliases: ['小甲'], oneLiner: '爱笑的主唱', birthday: '05-17', facts: ['口头禅：真的假的'] },
    { name: '乙', aliases: [], oneLiner: '', birthday: '02-29' },
    { name: '丙', aliases: [], oneLiner: '鼓手', facts: ['口头禅：行吧', '口头禅：再说吧'] },
    { name: '丁', aliases: [], oneLiner: '' },
  ];
  const system = writerDraftMessages(v8({ roster }), 'deepseek')[0]!.content;
  assert.ok(
    system.includes(
      `${ROSTER_HEAD}[{"name":"甲","aliases":["小甲"],"oneLiner":"爱笑的主唱","birthday":"05-17","facts":["口头禅：真的假的"]},` +
        `{"name":"乙","birthday":"02-29"},{"name":"丙","oneLiner":"鼓手","facts":["口头禅：行吧","口头禅：再说吧"]},{"name":"丁"}]`,
    ),
  );
  assert.ok(!/"(birthday|facts)":(null|\[\]|"")/.test(system), 'never null, never empty');
});

test('a roster with no birthdays and no facts is the roster of main, byte for byte', () => {
  const roster = [
    { name: '甲', aliases: ['小甲', '阿甲'], oneLiner: '爱笑的主唱' },
    { name: '乙', aliases: [], oneLiner: '' },
  ];
  const request = v8({ roster });
  const system = writerDraftMessages(request, 'deepseek')[0]!.content;
  assert.ok(
    system.includes(`${ROSTER_HEAD}[{"name":"甲","aliases":["小甲","阿甲"],"oneLiner":"爱笑的主唱"},{"name":"乙"}]`),
  );
  // taken on origin/main with this request (writerDraftMessages as it was before birthdays and facts existed)
  assert.equal(sha(writerDraftMessages(request, 'deepseek')), MAIN_NO_EXTRAS);
});

test('the request refuses a card whose birthday or facts are not what the roster writes', () => {
  const base = { name: '甲', aliases: [] as string[], oneLiner: '' };
  const good = [
    { ...base, birthday: '02-29' },
    { ...base, facts: ['口头禅：a', '口头禅：b', '口头禅：c'] },
    { ...base, facts: ['字'.repeat(ROSTER_FACT_MAX)] },
  ];
  for (const card of good) assert.doesNotThrow(() => writerDraftMessages(v8({ roster: [card] }), 'deepseek'));
  const bad: Record<string, unknown>[] = [
    { ...base, birthday: '2012-05-17' },
    { ...base, birthday: '13-01' },
    { ...base, birthday: '04-31' },
    { ...base, birthday: 517 },
    { ...base, birthday: null },
    { ...base, facts: [] },
    { ...base, facts: null },
    { ...base, facts: 'x' },
    { ...base, facts: ['a', 'b', 'c', 'd'] },
    { ...base, facts: ['字'.repeat(ROSTER_FACT_MAX + 1)] },
    { ...base, facts: [''] },
    { ...base, facts: [5] },
  ];
  for (const card of bad)
    assert.throws(() => writerDraftMessages(v8({ roster: [card as never] }), 'deepseek'), {
      message: 'INVALID_TEXT_REQUEST',
    });
});

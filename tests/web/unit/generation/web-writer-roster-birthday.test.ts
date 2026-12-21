import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TextGenerationRequest } from '../../../../packages/contracts/index.ts';
import { rosterBirthday, validRosterBirthday } from '../../../../apps/server/generation/writer-roster.ts';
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

// ---- the request ---------------------------------------------------------------------------------------------------------------

test('the roster block carries the birthday after the one-liner, and only when a card has one', () => {
  const roster = [
    { name: '甲', aliases: ['小甲'], oneLiner: '爱笑的主唱', birthday: '05-17' },
    { name: '乙', aliases: [], oneLiner: '', birthday: '02-29' },
    { name: '丙', aliases: [], oneLiner: '鼓手' },
    { name: '丁', aliases: [], oneLiner: '' },
  ];
  const system = writerDraftMessages(v8({ roster }), 'deepseek')[0]!.content;
  assert.ok(
    system.includes(
      `${ROSTER_HEAD}[{"name":"甲","aliases":["小甲"],"oneLiner":"爱笑的主唱","birthday":"05-17"},` +
        `{"name":"乙","birthday":"02-29"},{"name":"丙","oneLiner":"鼓手"},{"name":"丁"}]`,
    ),
  );
  assert.ok(!/"birthday":(null|"")/.test(system), 'never null, never empty');
});

test('a roster with no birthdays is the roster of main, byte for byte', () => {
  const roster = [
    { name: '甲', aliases: ['小甲', '阿甲'], oneLiner: '爱笑的主唱' },
    { name: '乙', aliases: [], oneLiner: '' },
  ];
  const request = v8({ roster });
  const system = writerDraftMessages(request, 'deepseek')[0]!.content;
  assert.ok(
    system.includes(`${ROSTER_HEAD}[{"name":"甲","aliases":["小甲","阿甲"],"oneLiner":"爱笑的主唱"},{"name":"乙"}]`),
  );
  // taken on origin/main with this request (writerDraftMessages as it was before birthdays existed)
  assert.equal(sha(writerDraftMessages(request, 'deepseek')), MAIN_NO_EXTRAS);
});

test('the request refuses a card whose birthday is not what the roster writes', () => {
  const base = { name: '甲', aliases: [] as string[], oneLiner: '' };
  for (const birthday of ['01-01', '02-29', '12-31'])
    assert.doesNotThrow(() => writerDraftMessages(v8({ roster: [{ ...base, birthday }] }), 'deepseek'));
  for (const birthday of ['2012-05-17', '13-01', '04-31', '', 517, null])
    assert.throws(() => writerDraftMessages(v8({ roster: [{ ...base, birthday } as never] }), 'deepseek'), {
      message: 'INVALID_TEXT_REQUEST',
    });
});

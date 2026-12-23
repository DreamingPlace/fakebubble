import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { TextGenerationRequest, TodayContext } from '../../../../packages/contracts/index.ts';
import { rehearsalRequest } from '../../../../apps/server/characters/web-rehearsal-request.ts';
import { readFileSync } from 'node:fs';
import {
  CALENDAR_YEARS,
  parseCalendarDays,
  type CalendarDay,
} from '../../../../apps/server/generation/calendar-days.ts';
import {
  todayContextAt,
  todayContextFor,
  todayContextValid,
} from '../../../../apps/server/generation/today-context.ts';
import {
  WRITER_BATCH_NOTE,
  WRITER_TODAY_NOTE,
  writerDraftMessages,
  writerGuardMessages,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { textRequest } from '../../../text-fixtures.ts';

const sha = (value: unknown) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');

// ---- the helper -----------------------------------------------------------------------------------------------------------

test('her own birthday: yesterday, today and tomorrow are reported, any other day is not (the field is absent)', () => {
  for (const [localDate, offsetDays] of [
    ['2026-05-16', 1],
    ['2026-05-17', 0],
    ['2026-05-18', -1],
  ] as const)
    assert.deepEqual(todayContextFor(localDate, '2012-05-17', []), { selfBirthday: { offsetDays } }, localDate);
  for (const localDate of ['2026-05-15', '2026-05-22', '2026-09-09', '2026-05-25'])
    assert.equal(todayContextFor(localDate, '2012-05-17', []), undefined, localDate);
  // the year of birth is never what is compared, so any year reads the same
  assert.deepEqual(todayContextFor('2029-05-17', '1999-05-17', []), { selfBirthday: { offsetDays: 0 } });
  // a missing or impossible birth date says nothing and never throws
  for (const birth of [undefined, null, '', '2012-13-40', '2013-02-29', 'abcd'])
    assert.equal(todayContextFor('2026-05-17', birth, []), undefined, String(birth));
});

test('a birthday next to New Year is found across the year boundary', () => {
  assert.deepEqual(todayContextFor('2026-12-31', '2001-01-01', []), {
    selfBirthday: { offsetDays: 1 },
    calendarEvents: [
      { name: '跨年夜（全球）', tier: 'major', offsetDays: 0 },
      { name: '元旦（全球）', tier: 'major', offsetDays: 1 },
    ],
  });
  assert.deepEqual(todayContextFor('2027-01-01', '2001-12-31', [])?.selfBirthday, { offsetDays: -1 });
});

test('teammates: the name and the offset of every published teammate whose birthday is -1..1 days away, never a year', () => {
  const context = todayContextFor('2026-03-11', undefined, [
    { name: '甲', birthDate: '2001-03-10' },
    { name: '乙', birthDate: '1999-03-11' },
    { name: '丙', birthDate: '2003-03-12' },
    { name: '丁', birthDate: '2003-03-13' },
    { name: '戊', birthDate: null },
    { name: '己' },
    { name: '庚', birthDate: 'not a date' },
  ]);
  assert.deepEqual(context, {
    teammateBirthdays: [
      { name: '甲', offsetDays: -1 },
      { name: '乙', offsetDays: 0 },
      { name: '丙', offsetDays: 1 },
    ],
  });
  const text = JSON.stringify(context);
  for (const year of ['2001', '1999', '2003']) assert.ok(!text.includes(year), 'no birth year leaves the helper');
  assert.equal(todayContextFor('2026-03-25', undefined, [{ name: '甲', birthDate: '2001-03-10' }]), undefined);
});

test('Feb 29: kept on Feb 28 in a year with no Feb 29, on the day itself in a leap year', () => {
  const at = (date: string) => todayContextFor(date, '2000-02-29', [])?.selfBirthday?.offsetDays;
  // 2027 and 2100 have no Feb 29
  for (const year of ['2027', '2100']) {
    assert.equal(at(`${year}-02-27`), 1, year);
    assert.equal(at(`${year}-02-28`), 0, year);
    assert.equal(at(`${year}-03-01`), -1, year);
    assert.equal(at(`${year}-03-02`), undefined, year);
  }
  // 2028 does
  assert.equal(at('2028-02-27'), undefined);
  assert.equal(at('2028-02-28'), 1);
  assert.equal(at('2028-02-29'), 0);
  assert.equal(at('2028-03-01'), -1);
  // a Feb 28 birthday stays on Feb 28, also in a leap year
  assert.equal(todayContextFor('2028-02-28', '2001-02-28', [])?.selfBirthday?.offsetDays, 0);
  assert.equal(todayContextFor('2028-02-29', '2001-02-28', [])?.selfBirthday?.offsetDays, -1);
  // a teammate's Feb 29 follows the same rule
  assert.deepEqual(todayContextFor('2027-02-28', undefined, [{ name: '甲', birthDate: '2004-02-29' }]), {
    teammateBirthdays: [{ name: '甲', offsetDays: 0 }],
  });
});

test("the date is the character's own: the UTC date and her local date can differ", () => {
  // 2026-05-16 20:00 UTC is 2026-05-17 04:00 in Shanghai and 2026-05-16 13:00 in Los Angeles.
  const now = Date.parse('2026-05-16T20:00:00Z');
  const birth = '2012-05-17';
  assert.deepEqual(todayContextAt(now, 'Asia/Shanghai', birth, []), { selfBirthday: { offsetDays: 0 } });
  assert.deepEqual(todayContextAt(now, 'UTC', birth, []), { selfBirthday: { offsetDays: 1 } });
  assert.deepEqual(todayContextAt(now, 'America/Los_Angeles', birth, []), { selfBirthday: { offsetDays: 1 } });
  // her birthday just ended in Shanghai (it is the 18th there) while it is still the 17th at UTC
  const later = Date.parse('2026-05-17T17:00:00Z');
  assert.deepEqual(todayContextAt(later, 'Asia/Shanghai', birth, []), { selfBirthday: { offsetDays: -1 } });
  assert.deepEqual(todayContextAt(later, 'UTC', birth, []), { selfBirthday: { offsetDays: 0 } });
  // a festival follows the same local date: 春节 2027 is 2027-02-06 in China
  const eve = Date.parse('2027-02-05T17:00:00Z');
  assert.deepEqual(todayContextAt(eve, 'Asia/Shanghai', undefined, [])?.calendarEvents, [
    { name: '春节 / 农历新年（中/港/台/韩/海外华人）', tier: 'major', offsetDays: 0 },
  ]);
  assert.deepEqual(todayContextAt(eve, 'UTC', undefined, [])?.calendarEvents, [
    { name: '除夕（中/港/台/海外华人）', tier: 'major', offsetDays: 0 },
    { name: '春节 / 农历新年（中/港/台/韩/海外华人）', tier: 'major', offsetDays: 1 },
  ]);
});

test('festivals: spot checks for every year 2026-2030, today and tomorrow, and an ordinary day says nothing', () => {
  const names = (date: string) =>
    todayContextFor(date, undefined, [])
      ?.calendarEvents?.filter((e) => e.offsetDays === 0)
      .map((e) => e.name);
  for (const [date, name] of [
    // 春节 (and 除夕 the day before): the lunar dates differ every year
    ['2026-02-17', '春节 / 农历新年（中/港/台/韩/海外华人）'],
    ['2027-02-06', '春节 / 农历新年（中/港/台/韩/海外华人）'],
    ['2028-01-26', '春节 / 农历新年（中/港/台/韩/海外华人）'],
    ['2029-02-13', '春节 / 农历新年（中/港/台/韩/海外华人）'],
    ['2030-02-03', '春节 / 农历新年（中/港/台/韩/海外华人）'],
    ['2027-02-05', '除夕（中/港/台/海外华人）'],
    ['2030-02-02', '除夕（中/港/台/海外华人）'],
    // 元宵, 端午, 七夕, 中秋, 重阳
    ['2026-03-03', '元宵节（中/港/台）'],
    ['2027-02-20', '元宵节（中/港/台）'],
    ['2028-05-28', '端午节（中/港/台）'],
    ['2029-08-16', '七夕节（中国传统）'],
    ['2028-10-03', '中秋节 / 秋夕（中/港/台/韩）'],
    ['2030-10-05', '重阳节（中/港/台）'],
    // solar terms
    ['2029-02-03', '立春（中国传统/节气）'],
    ['2027-08-08', '立秋（中国传统/节气）'],
    ['2028-12-21', '冬至（中/港/台/日）'],
    // the fixed dates, listed for every year
    ['2026-01-01', '元旦（全球）'],
    ['2029-02-14', '情人节（全球）'],
    ['2030-03-14', '白色情人节（日/韩/东亚）'],
    ['2028-05-20', '520 表白日（华语圈）'],
    ['2028-11-11', '双十一 / Pocky·Pepero日（中/日/韩）'],
    ['2028-12-25', '圣诞节（欧美/全球）'],
    ['2030-12-31', '跨年夜（全球）'],
    // the days that move with the weekday
    ['2026-05-10', '母亲节（全球/美/港/台/日）'],
    ['2027-05-09', '母亲节（全球/美/港/台/日）'],
    ['2028-06-18', '父亲节（全球/美/港/日）'],
    ['2029-06-17', '父亲节（全球/美/港/日）'],
    ['2026-11-26', '感恩节（美国）'],
    ['2030-11-28', '感恩节（美国）'],
    ['2026-10-31', '万圣节（欧美/全球）'],
    // fun days
    ['2026-03-20', '世界青蛙日（全球）'],
    ['2027-08-08', '国际猫咪日（全球）'],
    ['2029-09-22', '国际兔子日（全球）'],
  ] as const)
    assert.ok(names(date)?.includes(name), `${date} is ${name}`);
  // a date that is two days at once gives both
  assert.deepEqual(names('2027-08-08'), ['立秋（中国传统/节气）', '国际猫咪日（全球）', '七夕节（中国传统）']);
  // tomorrow
  assert.deepEqual(todayContextFor('2026-09-24', undefined, []), {
    calendarEvents: [{ name: '中秋节 / 秋夕（中/港/台/韩）', tier: 'major', offsetDays: 1 }],
  });
  assert.deepEqual(todayContextFor('2026-12-24', undefined, []), {
    calendarEvents: [
      { name: '平安夜（欧美/全球）', tier: 'major', offsetDays: 0 },
      { name: '圣诞节（欧美/全球）', tier: 'major', offsetDays: 1 },
    ],
  });
  assert.deepEqual(todayContextFor('2026-05-19', undefined, []), {
    calendarEvents: [{ name: '520 表白日（华语圈）', tier: 'major', offsetDays: 1 }],
  });
  // a fun day is not announced the day before, and yesterday is not reported
  assert.equal(todayContextFor('2026-03-19', undefined, []), undefined);
  assert.equal(todayContextFor('2026-09-27', undefined, []), undefined);
  // an ordinary day
  for (const date of ['2026-07-01', '2027-03-25', '2028-11-20', '2029-08-20'])
    assert.equal(todayContextFor(date, undefined, []), undefined, date);
});

const FILE = new URL('../../../../apps/server/generation/calendar-days.json', import.meta.url);
const shipped = () => JSON.parse(readFileSync(FILE, 'utf8')) as { days: CalendarDay[] };

test('calendar-days.json is whole: real dates, the right year, every year 2026-2030, no day twice, a tier each', () => {
  const days = parseCalendarDays(shipped());
  assert.equal(new Set(days.map((day) => day.name)).size, days.length);
  for (const day of days) {
    assert.deepEqual(Object.keys(day.dates).map(Number), [...CALENDAR_YEARS], day.name);
    assert.equal(new Set(Object.values(day.dates)).size, CALENDAR_YEARS.length, `${day.name}: a date twice`);
  }
  // the owner's list: 32 major days and 26 fun days, in the order of the file
  assert.equal(days.length, 58);
  assert.equal(days.filter((day) => day.tier === 'major').length, 32);
  assert.equal(days.filter((day) => day.tier === 'fun').length, 26);
  // the six days the owner asked for by name are in it
  for (const prefix of ['白色情人节', '母亲节', '父亲节', '感恩节', '万圣节', '520'])
    assert.ok(
      days.some((day) => day.name.startsWith(prefix)),
      prefix,
    );
});

test('a mistake in the data file is refused when it loads, not shown to a player', () => {
  const day = (over: Record<string, unknown> = {}) => ({
    name: '测试日',
    tier: 'fun',
    dates: Object.fromEntries(CALENDAR_YEARS.map((year) => [String(year), `${year}-04-01`])),
    ...over,
  });
  const dates = (patch: Record<string, string | undefined>) => ({ ...day().dates, ...patch });
  assert.equal(parseCalendarDays({ days: [day()] }).length, 1, 'the fixture itself is good');
  assert.equal(parseCalendarDays({ days: [] }).length, 0);
  for (const [why, bad] of [
    ['not an object', null],
    ['no days', {}],
    ['an extra key', { days: [], extra: 1 }],
    ['an extra entry key', { days: [day({ note: 'x' })] }],
    ['an empty name', { days: [day({ name: '' })] }],
    ['a padded name', { days: [day({ name: ' 测试日' })] }],
    ['a long name', { days: [day({ name: '长'.repeat(41) })] }],
    ['a tier that is not one', { days: [day({ tier: 'minor' })] }],
    ['a missing tier', { days: [day({ tier: undefined })] }],
    ['a missing year', { days: [day({ dates: dates({ '2028': undefined }) })] }],
    ['a year outside 2026-2030', { days: [day({ dates: dates({ '2031': '2031-04-01' }) })] }],
    ['a date that is not a date', { days: [day({ dates: dates({ '2027': '2027-02-30' }) })] }],
    ['a date that does not parse', { days: [day({ dates: dates({ '2027': '27-4-1' }) })] }],
    ['a date in another year', { days: [day({ dates: dates({ '2027': '2028-04-01' }) })] }],
    ['a day listed twice', { days: [day(), day()] }],
  ] as const)
    assert.throws(() => parseCalendarDays(bad), /calendar-days/, why);
});

// A day added to the data later is only data; these two are stand-ins for the owner's fun list.
const FUN: CalendarDay[] = [
  { name: '测试趣味日', tier: 'fun', dates: Object.fromEntries(CALENDAR_YEARS.map((y) => [String(y), `${y}-04-01`])) },
];

test('tiers: a major day is reported for today and for tomorrow, a fun day for today only', () => {
  const days: CalendarDay[] = [
    ...FUN,
    {
      name: '测试大节',
      tier: 'major',
      dates: Object.fromEntries(CALENDAR_YEARS.map((y) => [String(y), `${y}-04-02`])),
    },
  ];
  const events = (date: string) => todayContextFor(date, undefined, [], days)?.calendarEvents;
  assert.deepEqual(events('2027-03-31'), undefined, 'a fun day is not announced the day before');
  assert.deepEqual(events('2027-04-01'), [
    { name: '测试趣味日', tier: 'fun', offsetDays: 0 },
    { name: '测试大节', tier: 'major', offsetDays: 1 },
  ]);
  assert.deepEqual(events('2027-04-02'), [{ name: '测试大节', tier: 'major', offsetDays: 0 }]);
  assert.deepEqual(events('2027-04-03'), undefined);
  // the shipped file: a fun day carries its tier and is reported on its own day only
  assert.deepEqual(todayContextFor('2026-03-20', undefined, []), {
    calendarEvents: [{ name: '世界青蛙日（全球）', tier: 'fun', offsetDays: 0 }],
  });
  // two days on one date: in the order of the file
  const twin = (name: string): CalendarDay => ({ name, tier: 'fun', dates: FUN[0]!.dates });
  assert.deepEqual(
    todayContextFor('2027-04-01', undefined, [], [twin('乙'), twin('甲')])!.calendarEvents!.map((event) => event.name),
    ['乙', '甲'],
  );
  // outside the years of the data file nothing is reported, until the file is extended
  assert.equal(todayContextFor('2031-12-25', undefined, []), undefined);
});

test('a frozen todayContext is read only in the exact shape the helper writes, and never empty', () => {
  const good: TodayContext[] = [
    { selfBirthday: { offsetDays: 0 } },
    { teammateBirthdays: [{ name: '甲', offsetDays: -1 }] },
    { calendarEvents: [{ name: '中秋', tier: 'major', offsetDays: 1 }] },
    {
      selfBirthday: { offsetDays: 1 },
      teammateBirthdays: [{ name: '甲', offsetDays: 0 }],
      calendarEvents: [{ name: '春节', tier: 'major', offsetDays: 0 }],
    },
  ];
  for (const value of good) assert.ok(todayContextValid(value), JSON.stringify(value));
  for (const value of [
    {},
    null,
    [],
    'x',
    { selfBirthday: { offsetDays: 2 } },
    { selfBirthday: { offsetDays: 0, year: 2012 } },
    { selfBirthday: {} },
    { teammateBirthdays: [] },
    { teammateBirthdays: [{ name: '', offsetDays: 0 }] },
    { teammateBirthdays: [{ name: '甲', offsetDays: 0, birthDate: '2001-03-10' }] },
    { calendarEvents: [{ name: '中秋', offsetDays: -1 }] },
    { calendarEvents: [{ name: '中秋' }] },
    { calendarEvents: Array.from({ length: 13 }, () => ({ name: '中秋', tier: 'major', offsetDays: 0 })) },
    { selfBirthday: { offsetDays: 0 }, other: true },
  ])
    assert.equal(todayContextValid(value), false, JSON.stringify(value));
});

// ---- the writer's prompt and the guard's input ----------------------------------------------------------------------------

const v8 = (over: Partial<TextGenerationRequest> = {}): TextGenerationRequest => {
  const { relationship: _drop, ...base } = textRequest();
  return { ...base, writer: 'v8', ...over } as TextGenerationRequest;
};
const draft = {
  mode: 'casual',
  bubbles: [{ text: '嗯', expression: 'neutral' }],
  endsSession: false,
  markups: [null],
  plan: { read: 'a', aim: 'b', aims: ['被接住'] },
} as unknown as WriterDraft;
const roster = [{ name: '队友甲', aliases: ['甲'], oneLiner: '爱唱歌' }];
/** The three kinds of v8 request the goldens below were taken from on origin/main (2026-09-09 in Singapore: nothing to report). */
const REQUESTS: Record<string, TextGenerationRequest> = {
  plain: v8(),
  rich: v8({
    roster,
    ownNames: [{ text: '小满', kind: '自称', attitude: 'likes' }],
    recentAims: ['被接住'],
    deliveryMode: 'voice',
    voiceDirections: true,
  }),
  natural: v8({ writerProfile: true, naturalWriter: true, roster }),
};
/** sha256 of the draft messages (per provider) and of the guard messages, as origin/main builds them. */
const MAIN: Record<string, string> = {
  'draft:plain:undefined': 'e379b95c3092e443f77c90dd15c9fd738f2e3368d6fbd580617b584825d3d6ad',
  'draft:plain:deepseek': '86177602faabb8d15bfbf6943eaf1a2bd773b9e0b4c3e7562b87235bb70d49a5',
  'draft:plain:gemini': '873bed9d28b22db06a44118d0e8821d145af5256baa1d0648a57aeb9976893ad',
  'draft:plain:xai': '9fb4bf26108772c0f35c1e961a084aa4808ba7edac6e91b2055d566672f08dac',
  'guard:plain': 'c268dde3ef180d00e50f7e9e67d4cec8a98daa4e0261db7a937e07bb88624132',
  'draft:rich:undefined': '4586ff4373565d9361f14df544bedbfd896ba9b1ae98a68b683ed5c6abbbc59b',
  'draft:rich:deepseek': '381971c3f119959f2122d18f249c1bd763ed68e4a6b16d38f0a01337956a85e3',
  'draft:rich:gemini': 'be58ffea280e3e791967ab98ced2939df837375277ff6fd9e1e4ad15e4665439',
  'draft:rich:xai': '036b8bc3bd4fe112b55c99cced8a4068f091d390b33f62dbc9f2fc7187962cf1',
  'guard:rich': 'c467aa75f531c6d9659d3caf28b5f6983b2e46e5969a3c170510517274fcbeca',
  'guard:natural': 'db36c9b1beca2605357f15c7952562cf60e42f94d5f8d3945f6874ebb8da293d',
};
/**
 * The 自然度新版 draft has its own layout (`naturalDraftMessages`, pinned by WRITER_NATURAL_LAYOUT_SHA256): these are its bytes on an
 * ordinary day, which todayContext must not move either.
 */
const NATURAL_LAYOUT: Record<string, string> = {
  'draft:natural:undefined': 'a0b0b4dfe11c21cbc8ff65a9b9d5f70bd7bb262d8efe6fccdaf81aa0c593344a',
  'draft:natural:deepseek': '870263c2682f919e1745068ff1804528353ffbd988fa9835caf69b0d402eeb2c',
  'draft:natural:gemini': '01a422847c9152579c93c7d96b3cbd16b09146db951290cb1086a206a0bf870f',
  'draft:natural:xai': 'ed3d24e7cd32d9c9cd048d3b2169f24df524d08c3cb917a9ca1084fed73a2bf8',
};

test('an ordinary day: the draft messages (every provider) and both guards are the bytes origin/main built, the natural draft its layout', () => {
  const expected = { ...MAIN, ...NATURAL_LAYOUT };
  for (const [name, request] of Object.entries(REQUESTS)) {
    assert.equal(request.todayContext, undefined);
    for (const provider of [undefined, 'deepseek', 'gemini', 'xai'] as const)
      assert.equal(
        sha(writerDraftMessages(request, provider)),
        expected[`draft:${name}:${provider}`],
        `draft ${name} ${provider}`,
      );
    assert.equal(sha(writerGuardMessages(request, draft)), MAIN[`guard:${name}`], `guard ${name}`);
  }
});

test('the words that go with todayContext are pinned: a change is a deliberate change of this hash', () => {
  assert.equal(sha(WRITER_TODAY_NOTE), '4703142f8e693d807717d339c1bfd4d305dac8ddb60ab3b08345e48d17263af4');
  assert.ok(!WRITER_TODAY_NOTE.includes(WRITER_BATCH_NOTE));
});

const TODAY: TodayContext = {
  selfBirthday: { offsetDays: 0 },
  teammateBirthdays: [{ name: '队友甲', offsetDays: 1 }],
  calendarEvents: [{ name: '中秋', tier: 'major', offsetDays: 1 }],
};

test('todayContext: the user JSON carries it right after the time fields, and the system message ends with the words', () => {
  const request = v8({ todayContext: TODAY, roster });
  const [system, user] = writerDraftMessages(request);
  assert.ok(system!.content.endsWith(`\n\n${WRITER_TODAY_NOTE}`));
  assert.equal(system!.content.split(WRITER_TODAY_NOTE).length, 2, 'once');
  const body = JSON.parse(user!.content) as Record<string, unknown>;
  assert.deepEqual(body.todayContext, TODAY);
  const keys = Object.keys(body);
  assert.deepEqual(keys.slice(keys.indexOf('characterTimeZone')), [
    'characterTimeZone',
    'characterLocalTime',
    'localWeekday',
    'todayContext',
  ]);
  // without it neither the block nor the key is there
  const [plainSystem, plainUser] = writerDraftMessages(v8({ roster }));
  assert.ok(!plainSystem!.content.includes(WRITER_TODAY_NOTE));
  assert.ok(!('todayContext' in JSON.parse(plainUser!.content)));
  // the words come after the batch words, so the batch words keep the place they have when there is no todayContext
  const batch = v8({ todayContext: TODAY, requiredMessageIds: ['a', 'b'] });
  assert.ok(writerDraftMessages(batch)[0]!.content.endsWith(`${WRITER_BATCH_NOTE}\n\n${WRITER_TODAY_NOTE}`));
});

test('both guards receive todayContext in their input, and their own words are untouched', () => {
  for (const name of ['plain', 'natural'] as const) {
    const base = REQUESTS[name]!;
    const request = { ...base, todayContext: TODAY } as TextGenerationRequest;
    const [system, user] = writerGuardMessages(request, draft);
    const [plainSystem] = writerGuardMessages(base, draft);
    assert.deepEqual((JSON.parse(user!.content) as { todayContext: unknown }).todayContext, TODAY, name);
    assert.equal(system!.content, plainSystem!.content, `${name}: the guard prompt does not change`);
    assert.ok(!system!.content.includes(WRITER_TODAY_NOTE));
  }
});

test('a todayContext that is not the shape the helper writes is refused by the writer and by the guard', () => {
  const bad = v8({ todayContext: { selfBirthday: { offsetDays: 5 } } as never });
  assert.throws(() => writerDraftMessages(bad), { code: 'INVALID_TEXT_REQUEST' });
  assert.throws(() => writerGuardMessages(bad, draft), { code: 'INVALID_TEXT_REQUEST' });
  assert.throws(() => writerDraftMessages(v8({ todayContext: {} as never })), { code: 'INVALID_TEXT_REQUEST' });
});

// ---- the rehearsal ------------------------------------------------------------------------------------------------------

const REHEARSAL_MAIN: Record<string, string> = {
  'deepseek:1':
    'bd368c7759e0d8f5a821f3e47dedb18e5be72015d9fa3ac46021219706bda763 4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  'deepseek:2':
    '208dfc4fe9d9d784abf90439ed482161d937e25de45b51884d2e388af9e65da4 4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
  'deepseek-v8:1':
    '00c8f54a371d6f064da75f9192fe618bb1fa74c94730c8d0dac9b9e9910b85e0 e50caacc03bae537e8ac4b1984d375f572fd82b05fe9b5b979ca1ea737fa0b04',
  'deepseek-v8:2':
    '2744d45c3fe508fd2311670702cae2d242c22f8507d0d4071e8cc54f455e35b1 f6041a33be91c757847c00659382d5aad046f62d26959e2d825caff26e7077f7',
  'deepseek-v8p:1':
    'df01d53600f72e2aa39e74408303afbf3a6b2eb8c54de1b20ab1b65df6cf566e e50caacc03bae537e8ac4b1984d375f572fd82b05fe9b5b979ca1ea737fa0b04',
  'deepseek-v8p:2':
    'c186adc30553f78bed0dafc35b5f40c7ab9fd70531f257e117f287c8fbaacfb1 f6041a33be91c757847c00659382d5aad046f62d26959e2d825caff26e7077f7',
  'deepseek-v8m:1':
    '25b22e913ba16011815060ca0570c3bdc06d7b43db91b11bde7b939f0888f59b e50caacc03bae537e8ac4b1984d375f572fd82b05fe9b5b979ca1ea737fa0b04',
  'deepseek-v8m:2':
    'd491b5b44cacdde7eb92b23d8df7af1a997c39ebb2b83f1b96aa0f90155a4b54 f6041a33be91c757847c00659382d5aad046f62d26959e2d825caff26e7077f7',
  'gemini-v8:1':
    '17857f916cb6085b2c1006eadf169dba346fc88506ae496e2b386013fa3b6fba e50caacc03bae537e8ac4b1984d375f572fd82b05fe9b5b979ca1ea737fa0b04',
  'gemini-v8:2':
    '43e65e3070a343396056545fc574c45b9449016b36714369630df63b47adbaa3 f6041a33be91c757847c00659382d5aad046f62d26959e2d825caff26e7077f7',
  'xai-v8p:1':
    '239ca95692ae277579730f7d7169ba2d46c8b0395b6273244301d81497f17d28 e50caacc03bae537e8ac4b1984d375f572fd82b05fe9b5b979ca1ea737fa0b04',
  'xai-v8p:2':
    '6f12e12691b5009800a668e5fa8474a9ed0d55dd4ed57db3bb2ff8f169c75802 f6041a33be91c757847c00659382d5aad046f62d26959e2d825caff26e7077f7',
  'xai-v8m:1':
    '3ca118133caeeed70e95750dfd477446ccee83fe2fe049c568302529ddf86474 e50caacc03bae537e8ac4b1984d375f572fd82b05fe9b5b979ca1ea737fa0b04',
  'xai-v8m:2':
    'ae17cc442be63f163d9555702905b3c68a77d0ae86d1da074d8503ab89dcac47 f6041a33be91c757847c00659382d5aad046f62d26959e2d825caff26e7077f7',
};

function rehearsalFrozen(baseAt: number, todayContext?: TodayContext) {
  return {
    template: textRequest().character,
    opening: { text: '嗨', context: '刚到' },
    roster,
    ownNames: [{ text: '小满', kind: '自称', attitude: 'likes' as const }],
    baseAt,
    ...(todayContext ? { todayContext } : {}),
  };
}
const COLUMNS = ['deepseek', 'deepseek-v8', 'deepseek-v8p', 'deepseek-v8m', 'gemini-v8', 'xai-v8p', 'xai-v8m'];
const run = (frozen: ReturnType<typeof rehearsalFrozen>, column: string, turn: number) =>
  rehearsalRequest(frozen, 'run1', column, turn, ['你好', '再见'], [['嗯', '好']], ['被接住']);

test('an ordinary day: every rehearsal column builds the request origin/main built, and its prompt', () => {
  const frozen = rehearsalFrozen(Date.parse('2026-09-09T12:00:00+08:00'));
  for (const column of COLUMNS)
    for (const turn of [1, 2]) {
      const request = run(frozen, column, turn);
      assert.ok(!('todayContext' in request), `${column} ${turn}`);
      assert.equal(
        `${sha(request)} ${sha(request.writer ? writerDraftMessages(request) : [])}`,
        REHEARSAL_MAIN[`${column}:${turn}`],
        `${column} turn ${turn}`,
      );
    }
});

test('a rehearsal that froze a todayContext gives it to every 新 column and to no 旧 column, for every turn', () => {
  const frozen = rehearsalFrozen(Date.parse('2026-09-24T12:00:00+08:00'), TODAY);
  for (const column of COLUMNS)
    for (const turn of [1, 2]) {
      const request = run(frozen, column, turn);
      assert.deepEqual(request.todayContext, column === 'deepseek' ? undefined : TODAY, `${column} ${turn}`);
      if (request.writer) assert.ok(writerDraftMessages(request)[0]!.content.endsWith(WRITER_TODAY_NOTE), column);
    }
  // each request holds its own copy
  const one = run(frozen, 'deepseek-v8', 1);
  one.todayContext!.calendarEvents![0]!.name = 'x';
  assert.equal(frozen.todayContext!.calendarEvents![0]!.name, '中秋');
});

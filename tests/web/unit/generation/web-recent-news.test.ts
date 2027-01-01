import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { editedCharacter, emptyCharacter } from '../../../../apps/player-web/src/features/admin/character-form.ts';
import { tabGroups, templateFields } from '../../../../apps/player-web/src/features/admin/history/readable.ts';
import { validatedTemplate } from '../../../../apps/server/characters/template-validation.ts';
import { turnRequest } from '../../../../apps/server/characters/web-rehearsal-request.ts';
import { recentNewsAt, settledAt } from '../../../../apps/server/generation/recent-news.ts';
import { writeNaturalWriter } from '../../../../apps/server/generation/web-natural-writer.ts';
import { writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import {
  GUARD_RECENT_NEWS_NOTE,
  WRITER_RECENT_NEWS_NOTE,
  writerDraftMessages,
  writerGuardMessages,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import type { CharacterTemplate, JsonValue } from '../../../../packages/contracts/index.ts';
import {
  settledNews,
  validRecentNews,
  type LastingLine,
  type RecentNewsItem,
} from '../../../../packages/contracts/recent-news.ts';
import {
  PERSONA_MAX,
  PROFILE_FACT_MAX,
  SETTINGS_MAX,
  settingsOf,
} from '../../../../packages/contracts/speech-profile.ts';
import { changedGroups } from '../../../../packages/contracts/web-character-history.ts';
import { localTime } from '../../../../packages/domain/schedule.ts';
import { CAST, groupChatFixture, groupReplies } from '../../fixtures/group-chat.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';

const [WEI, JOJO] = CAST;
const template = () => structuredClone(syntheticSelection()[0]!.template) as unknown as CharacterTemplate;
/** The calendar date `days` before the character's own today at `now`. */
const daysAgo = (now: number, days: number, timeZone = template().schedule.timeZone) =>
  new Date(Date.parse(`${localTime(now, timeZone).date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
const NOW = Date.parse('2027-01-15T12:00:00Z');
const DRAFT = {
  bubbles: [{ text: '好呀', expression: 'neutral' }],
  markups: [null],
  plan: null,
  mode: 'casual',
  endsSession: false,
} as unknown as WriterDraft;

test('limits: 1 to 8 items, a real date and one line of at most 50, and an empty list is never stored', () => {
  const date = '2027-01-10';
  const item = { date, text: '长'.repeat(50) };
  assert.ok(validRecentNews([item]));
  assert.ok(validRecentNews(Array(8).fill(item)));
  const bad = [
    [],
    Array(9).fill(item),
    [{ date, text: '长'.repeat(51) }],
    [{ date, text: '' }],
    [{ date, text: ' 录歌' }],
    [{ date, text: '录歌\n跳舞' }],
    [{ date: '2027-02-30', text: '录歌' }],
    [{ date: '2027-1-5', text: '录歌' }],
    [{ date: '', text: '录歌' }],
    [{ text: '录歌' }],
    [{ date, text: '录歌', by: 'x' }],
    [{ ...item, lasting: null }],
    [{ ...item, lasting: { field: 'publicFacts', text: '' } }],
    [{ ...item, lasting: { field: 'publicFacts', text: '两行\n话' } }],
    [{ ...item, lasting: { field: 'publicFacts', text: '录过歌', replaces: '' } }],
    [{ ...item, lasting: { field: 'background', text: '录过歌' } }],
    [{ ...item, lasting: { field: 'publicFacts', text: '录过歌', by: 'x' } }],
    ['录歌'],
    '录歌',
    null,
  ];
  for (const value of bad) {
    assert.equal(validRecentNews(value), false, JSON.stringify(value));
    assert.throws(() => validatedTemplate({ ...template(), recentNews: value }), /INVALID_TEMPLATE/);
  }
  assert.deepEqual(validatedTemplate({ ...template(), recentNews: [item] }).recentNews, [item]);
  assert.equal('recentNews' in validatedTemplate(template()), false);
});

/** A template with this 近期动态, and with `publicFacts` and a 说话习惯 to write into. */
const withNews = (recentNews: RecentNewsItem[], facts?: string[], speechStyle?: string | string[]) => {
  const own = template();
  own.recentNews = recentNews;
  if (facts) own.publicFacts = facts;
  if (speechStyle !== undefined) own.authorCanon = { kind: 'author_canon', settings: { speechStyle } };
  return own;
};
const on = (timeZone: string, recentNews: RecentNewsItem[]) => {
  const own = withNews(recentNews);
  return { ...own, schedule: { ...own.schedule, timeZone } };
};

test('an item is sent on its day and the 8 days after it, by the character’s own calendar', () => {
  const at = (days: number) => ({ date: daysAgo(NOW, days, 'Asia/Shanghai'), text: `${days}天前` });
  assert.deepEqual(recentNewsAt(on('Asia/Shanghai', [9, 8, 0, -1, 30].map(at)), NOW), [at(8), at(0)]);
  assert.equal(recentNewsAt(on('Asia/Shanghai', [at(9)]), NOW), undefined);
  assert.equal(recentNewsAt(template(), NOW), undefined);
  // Dated 28 November: sent up to 6 December, not from the 7th. 16:00Z is midnight in Shanghai.
  const item = { date: '2026-11-28', text: '录歌', lasting: { field: 'publicFacts', text: '录过歌' } as const };
  const sixth = Date.parse('2026-12-06T15:59:59Z');
  const own = on('Asia/Shanghai', [item]);
  assert.deepEqual(recentNewsAt(own, sixth), [{ date: item.date, text: item.text }], 'without its lasting line');
  assert.equal(settledAt(own, sixth), own, 'day 8: the card is untouched');
  assert.equal(recentNewsAt(own, sixth + 1_000), undefined);
  assert.deepEqual(settledAt(own, sixth + 1_000).publicFacts, ['录过歌'], 'day 9: the line is in its field');
  const west = on('America/Los_Angeles', [item]);
  assert.equal(recentNewsAt(west, sixth + 1_000)?.length, 1, 'still the 6th there');
  assert.equal(settledAt(west, sixth + 1_000), west);
});

test('once over, the lasting line takes the place of the old words that are there exactly once, else it is added', () => {
  const settle = (lasting: LastingLine | undefined, facts?: string[], speechStyle?: string | string[]) => {
    const own = withNews(
      [{ date: '2027-01-01', text: '剪了头发', ...(lasting ? { lasting } : {}) }],
      facts,
      speechStyle,
    );
    const before = structuredClone(own);
    const next = settledNews(own, '2027-01-10');
    assert.deepEqual(own, before, 'the stored template is never changed');
    assert.equal('recentNews' in next, false, 'the item is gone');
    return next;
  };
  const fact = (text: string, replaces?: string): LastingLine => ({
    field: 'publicFacts',
    text,
    ...(replaces === undefined ? {} : { replaces }),
  });
  assert.deepEqual(settle(fact('短发', '长发'), ['留长发', '会弹琴']).publicFacts, ['留短发', '会弹琴']);
  assert.deepEqual(settle(fact('短发', '长发'), ['会弹琴']).publicFacts, ['会弹琴', '短发'], 'the old words are gone');
  assert.deepEqual(settle(fact('短发', '长发'), ['长发', '爱长发']).publicFacts, ['长发', '爱长发', '短发'], 'twice');
  assert.deepEqual(settle(fact('短发', '哈哈'), ['哈哈哈']).publicFacts, ['哈哈哈', '短发'], 'twice, overlapping');
  assert.deepEqual(settle(fact('短发', '长发')).publicFacts, ['短发'], 'a field that was empty');
  assert.deepEqual(settle(fact('短发'), ['会弹琴']).publicFacts, ['会弹琴', '短发'], 'no old words');
  assert.deepEqual(settle(undefined, ['留长发']).publicFacts, ['留长发'], 'nothing stays');
  const habit = (text: string, replaces?: string): LastingLine => ({ ...fact(text, replaces), field: 'speechHabit' });
  const style = (one: CharacterTemplate) => settingsOf(one).speechStyle;
  assert.equal(style(settle(habit('爱说收到', '爱说好的'), undefined, '短句。爱说好的。')), '短句。爱说收到。');
  assert.equal(style(settle(habit('爱说收到', '爱说好的'), undefined, '短句。')), '短句。\n爱说收到');
  assert.deepEqual(style(settle(habit('爱说收到'), undefined, ['短句。'])), ['短句。', '爱说收到']);
  assert.equal(style(settle(habit('爱说$&', '好的'), undefined, '好的')), '爱说$&', 'the words go in as they are');

  // Two items: each leaves on its own day, the earlier first.
  const two = withNews(
    [
      { date: '2027-01-03', text: '又染了', lasting: fact('红短发', '短发') },
      { date: '2027-01-01', text: '剪了头发', lasting: fact('短发', '长发') },
    ],
    ['留长发'],
  );
  const first = settledNews(two, '2027-01-10');
  assert.deepEqual([first.publicFacts, first.recentNews], [['留短发'], [two.recentNews![0]]]);
  assert.deepEqual(settledNews(two, '2027-01-12').publicFacts, ['留红短发']);
  assert.deepEqual(settledNews(first, '2027-01-12'), settledNews(two, '2027-01-12'), 'saved in between or not');
});

test('a lasting line that will not fit its field is refused when the item is saved', () => {
  const item = (lasting: LastingLine, date = '2027-01-01') => ({ date, text: '录歌', lasting });
  const five = ['一一', '二二', '三三', '四四', '五五'];
  const refused = (own: CharacterTemplate) =>
    assert.throws(() => validatedTemplate(own), { message: 'RECENT_NEWS_FIELD_FULL' });
  refused(withNews([item({ field: 'publicFacts', text: '录过歌' })], five));
  refused(withNews([item({ field: 'publicFacts', text: '录过歌', replaces: '没有' })], five));
  validatedTemplate(withNews([item({ field: 'publicFacts', text: '录过歌', replaces: '五五' })], five));
  refused(withNews([item({ field: 'publicFacts', text: '长'.repeat(31) })]));
  refused(withNews([item({ field: 'publicFacts', text: '长'.repeat(30), replaces: '甲' })], ['甲乙']));
  validatedTemplate(withNews([item({ field: 'publicFacts', text: '长'.repeat(30) })]));
  // The new line counts its line break.
  refused(withNews([item({ field: 'speechHabit', text: '长'.repeat(100) })], undefined, '短'.repeat(200)));
  validatedTemplate(withNews([item({ field: 'speechHabit', text: '长'.repeat(99) })], undefined, '短'.repeat(200)));
  const persona = (text: string, replaces: string) => {
    const own = withNews([item({ field: 'persona', text, replaces })]);
    own.persona = `旧事${'长'.repeat(PERSONA_MAX - 2)}`;
    return own;
  };
  refused(persona('三个字', '旧事'));
  validatedTemplate(persona('两字', '旧事'));
  const facts = (text: string, replaces: string, more: Record<string, string> = {}) => {
    const own = withNews([item({ field: 'profileFacts', text, replaces })]);
    const profileFacts = { 宠物: `旧事${'长'.repeat(PROFILE_FACT_MAX - 2)}`, ...more };
    own.authorCanon = { kind: 'author_canon', settings: { profileFacts } };
    return own;
  };
  refused(facts('三个字', '旧事'));
  validatedTemplate(facts('两字', '旧事'));
  // Each entry is within its limit, and all the settings together are not.
  const many = Object.fromEntries(Array.from({ length: 22 }, (_, i) => [`${i}`, '长'.repeat(PROFILE_FACT_MAX)]));
  const spare = SETTINGS_MAX - JSON.stringify(facts('两字', '旧事', { ...many, 空: '' }).authorCanon!.settings).length;
  validatedTemplate(facts('两字', '旧事', { ...many, 空: '长'.repeat(spare) }));
  refused(facts('空：多', '没有', { ...many, 空: '长'.repeat(spare) }));
  // All of them together, and also in between.
  refused(
    withNews(
      [
        item({ field: 'publicFacts', text: '甲' }),
        item({ field: 'publicFacts', text: '乙', replaces: '甲' }, '2027-01-02'),
      ],
      five,
    ),
  );
});

test('基础人设 and 个人资料: on day 9 the stale fact is replaced, or the line is added to the entry it names', () => {
  const item = (field: 'persona' | 'profileFacts', text: string, replaces?: string) =>
    ({ date: '2027-01-01', text: '小狗去世了', lasting: { field, text, ...(replaces ? { replaces } : {}) } }) as const;
  const gone = '养过一只狗，12 月去世了';
  const own = withNews([item('persona', gone, '养了一只狗')]);
  own.persona = '温和，慢热。\n养了一只狗。';
  assert.equal(settledNews(own, '2027-01-09'), own, 'day 8: the card is untouched');
  const day9 = settledNews(own, '2027-01-10');
  assert.deepEqual([day9.persona, 'recentNews' in day9], [`温和，慢热。\n${gone}。`, false]);
  const twice = { ...own, persona: '养了一只狗。养了一只狗。' };
  assert.equal(settledNews(twice, '2027-01-10').persona, `${twice.persona}\n${gone}`, 'there twice: added');

  const facts = (profileFacts: JsonValue | undefined, text: string, replaces?: string) => {
    const one = withNews([item('profileFacts', text, replaces)]);
    one.authorCanon = {
      kind: 'author_canon',
      settings: { neverSay: '随便', ...(profileFacts === undefined ? {} : { profileFacts }) },
    };
    const next = settledNews(validatedTemplate(one), '2027-01-10');
    assert.equal(settingsOf(next).neverSay, '随便');
    return settingsOf(next).profileFacts;
  };
  const stored = { 身高: '180cm', 宠物: '一只狗' };
  assert.deepEqual(facts(stored, '养过狗', '一只狗'), { 身高: '180cm', 宠物: '养过狗' });
  assert.deepEqual(facts(stored, `宠物：${gone}`), { 身高: '180cm', 宠物: `一只狗\n${gone}` }, 'an entry it has');
  assert.deepEqual(facts(stored, '现在所在地：上海'), { ...stored, 现在所在地: '上海' }, 'a new entry');
  assert.deepEqual(facts(stored, gone, '一只猫'), { ...stored, 其他: gone }, 'no name: 其他');
  assert.deepEqual(facts(undefined, '宠物：一只猫'), { 宠物: '一只猫' }, 'no 个人资料 yet');
  assert.throws(() => facts(['不是名称和内容'], '宠物：一只猫'), { message: 'RECENT_NEWS_FIELD_FULL' });
});

test('the editor: none left means no key, and 资料改动 shows each item with what its lasting line will do', () => {
  const base = emptyCharacter();
  const values = {
    id: 'role',
    name: '甲',
    birthDate: '',
    persona: '人设',
    displayName: '甲',
    publicDescription: '',
    welcomes: base.presentation.welcomes!,
    canon: '{}',
    voice: null,
  };
  const none = editedCharacter(base, { ...values, recentNews: [] });
  assert.equal('recentNews' in none.template, false);
  const one = editedCharacter(base, { ...values, recentNews: [{ date: '2027-01-10', text: '录完了新歌。' }] });
  assert.deepEqual(editedCharacter(one, values).template.recentNews, one.template.recentNews, 'no opinion keeps them');
  assert.equal('recentNews' in editedCharacter(one, { ...values, recentNews: [] }).template, false);
  assert.deepEqual(changedGroups(none, one), ['身份与展示']);
  const shown = (profile: typeof one) => templateFields(profile).find(([label]) => label === '近期动态')![1];
  assert.deepEqual([shown(none), shown(one)], ['—', '• 2027-01-10 录完了新歌。（过期后不留）']);
  const lasting = (text: string, replaces?: string, field: LastingLine['field'] = 'publicFacts') => ({
    field,
    text,
    ...(replaces ? { replaces } : {}),
  });
  const all = editedCharacter(base, {
    ...values,
    publicFacts: ['留长发'],
    recentNews: [
      { date: '2027-01-10', text: '剪了头发', lasting: lasting('短发', '长发') },
      { date: '2027-01-11', text: '录歌', lasting: lasting('录过歌') },
      { date: '2027-01-12', text: '搬家', lasting: lasting('住上海', '住北京') },
      { date: '2027-01-13', text: '想通了', lasting: lasting('新人设', '人设', 'persona') },
      { date: '2027-01-14', text: '小狗去世了', lasting: lasting('养过狗', '养了狗', 'profileFacts') },
    ],
  });
  const lines = [
    '• 2027-01-10 剪了头发（过期后公开资料：「长发」换成「短发」）',
    '• 2027-01-11 录歌（过期后公开资料：另加「录过歌」）',
    '• 2027-01-12 搬家（过期后公开资料：找不到唯一的原文「住北京」，另加「住上海」）',
    '• 2027-01-13 想通了（过期后基础人设：「人设」换成「新人设」）',
    '• 2027-01-14 小狗去世了（过期后个人资料：找不到唯一的原文「养了狗」，另加「其他：养过狗」）',
  ].join('\n');
  assert.equal(shown(all), lines);
  const [, before, after] = tabGroups(none, all).find(([name]) => name === '身份与展示')!;
  assert.ok(!before!.includes('过期后') && after.includes('「长发」换成「短发」'), 'and in 资料改动');
});

/** One 预演 turn of a template on the natural path, or in another style. */
function rehearsed(own: CharacterTemplate, style: 'natural' | 'v8p' | 'v7') {
  return turnRequest(
    { template: own, roster: [], baseAt: NOW, ...(style === 'natural' ? { naturalWriter: true as const } : {}) },
    { writer: style === 'v7' ? 'v7' : 'v8', profile: style !== 'v7', memes: false },
    { jobId: 'job', worldId: 'world', conversationId: 'conversation', playerId: 'player', now: NOW },
    1,
    ['在吗'],
    [],
  );
}

test('none, all expired, or another path: the request is byte for byte the one without the field', () => {
  const old = { date: daysAgo(NOW, 9), text: '过期的事' };
  const fresh = { date: daysAgo(NOW, 0), text: '今天的事' };
  for (const style of ['natural', 'v8p', 'v7'] as const) {
    const plain = JSON.stringify(rehearsed(template(), style));
    assert.equal(JSON.stringify(rehearsed({ ...template(), recentNews: [old] }, style)), plain, style);
    if (style !== 'natural')
      assert.equal(JSON.stringify(rehearsed({ ...template(), recentNews: [fresh] }, style)), plain, style);
  }
  const before = writerDraftMessages(rehearsed(template(), 'natural'), 'deepseek');
  const after = writerDraftMessages(rehearsed({ ...template(), recentNews: [old, fresh] }, 'natural'), 'deepseek');
  assert.equal(
    after[0]!.content,
    `${before[0]!.content}\n\n最近发生的事（有日期，自然提起就好，不用每次都说）：\n- ${fresh.date} 今天的事`,
    'the block ends the system message, after the card, and is all that is added',
  );
  assert.equal(after[1]!.content, before[1]!.content);
});

test('the writer refuses a list over the limits, and one off the natural path', () => {
  const item = { date: '2027-01-15', text: '录歌' };
  const natural = rehearsed(template(), 'natural');
  for (const recentNews of [[], Array(9).fill(item), [{ ...item, text: '长'.repeat(51) }]])
    assert.throws(() => writerDraftMessages({ ...natural, recentNews }, 'deepseek'), {
      message: 'INVALID_TEXT_REQUEST',
    });
  assert.throws(() => writerDraftMessages({ ...rehearsed(template(), 'v8p'), recentNews: [item] }, 'deepseek'), {
    message: 'INVALID_TEXT_REQUEST',
  });
});

test('after the 8 days every path reads the lasting line in its field, as if it had been written there', () => {
  const lasting = { field: 'speechHabit', text: '爱说收到', replaces: '爱说好的' } as const;
  const own = (days: number) =>
    withNews([{ date: daysAgo(NOW, days), text: '改了口头禅', lasting }], undefined, '短句。爱说好的。');
  const written = (speechStyle: string) => {
    const { recentNews: _none, ...rest } = withNews([], undefined, speechStyle);
    return rest as CharacterTemplate;
  };
  for (const style of ['natural', 'v8p', 'v7'] as const)
    assert.equal(
      JSON.stringify(rehearsed(own(9), style)),
      JSON.stringify(rehearsed(written('短句。爱说收到。'), style)),
    );
  const before = rehearsed(own(8), 'natural');
  assert.deepEqual(before.character, rehearsed(written('短句。爱说好的。'), 'natural').character);
  assert.doesNotMatch(JSON.stringify(before), /爱说收到/, 'not a word of it until then');
});

test('the guard gets the same items with their own words, and nothing else of it moves', () => {
  const fresh = { date: daysAgo(NOW, 8), text: '录完了新歌' };
  const plain = writerGuardMessages(rehearsed(template(), 'natural'), DRAFT);
  const told = writerGuardMessages(rehearsed(withNews([fresh]), 'natural'), DRAFT);
  assert.equal(told[0]!.content, `${plain[0]!.content}\n\n${GUARD_RECENT_NEWS_NOTE}`);
  const { selfRecentNews, ...rest } = JSON.parse(told[1]!.content);
  assert.deepEqual(selfRecentNews, [fresh]);
  assert.deepEqual(rest, JSON.parse(plain[1]!.content));
});

/** A private reply of WEI and a group turn of all three members, on the real request builder with 自然度新版 on. */
async function requests(t: TestContext, news: (now: number) => Record<string, RecentNewsItem[]>) {
  const selection = syntheticSelection();
  // The fixture's clock starts here.
  const lists = news(1_800_000_000_000);
  for (const item of selection) {
    const own = lists[item.characterId];
    if (own) (item.template as unknown as CharacterTemplate).recentNews = own;
  }
  const f = groupChatFixture(t, 'all', selection);
  const { store, clock, application } = f;
  writeWriter(store, clock.now(), 'owner', 'v8p');
  writeNaturalWriter(store, clock.now(), 'owner', true);
  writeGroupSettings(store, clock.now(), 'owner', { priceMultiplier: 2, maxSpeakers: 3, speakerWeights: [0, 0, 100] });
  const player = f.player('a@example.com');
  const groupId = application.groups.create(player, { requestId: 'group', name: '周末小队', characterIds: [...CAST] })
    .group.groupId;
  const pipeline = groupReplies(f);
  const reply = async () => {
    await pipeline.reply();
    application.turns.pass();
  };
  const close = () => {
    f.advance(TURN_QUIET_MS);
    application.turns.pass();
  };
  const ipHash = 'a'.repeat(64);
  application.turns.addBubble(player, { requestId: 'private', characterId: WEI, text: '在吗', ipHash });
  close();
  await reply();
  application.turns.addGroupBubble(player, { requestId: randomUUID(), groupId, text: '大家好', mentions: [], ipHash });
  close();
  for (let speaker = 0; speaker < 3; speaker++) await reply();
  assert.deepEqual(
    pipeline.written.map((request) => request.conversation?.kind),
    [undefined, 'group', 'group', 'group'],
  );
  return pipeline.written;
}

test('private and group both carry the speaker’s own recent items, and never a teammate’s or an expired one', async (t) => {
  const written = await requests(t, (now) => ({
    [WEI]: [
      { date: daysAgo(now, 9), text: '韦的旧事' },
      { date: daysAgo(now, 1), text: '韦的新歌录完了' },
    ],
    [JOJO]: [{ date: daysAgo(now, 2), text: '乔的比赛赢了' }],
  }));
  const texts: Record<string, string> = { [WEI]: '韦的新歌录完了', [JOJO]: '乔的比赛赢了' };
  for (const request of written) {
    const own = texts[request.scope.characterId];
    assert.deepEqual(
      request.recentNews?.map(({ text }) => text),
      own && [own],
    );
    const [system] = writerDraftMessages(request, 'deepseek');
    assert.equal(system!.content.includes(WRITER_RECENT_NEWS_NOTE), !!own);
    if (own) assert.ok(system!.content.endsWith(own));
    const [guard, input] = writerGuardMessages(request, DRAFT);
    assert.equal(guard!.content.includes(GUARD_RECENT_NEWS_NOTE), !!own);
    assert.deepEqual(JSON.parse(input!.content).selfRecentNews, request.recentNews);
    const everything = JSON.stringify([
      request,
      writerDraftMessages(request, 'deepseek'),
      writerGuardMessages(request, DRAFT),
    ]);
    for (const text of ['韦的旧事', ...Object.values(texts).filter((other) => other !== own)])
      assert.ok(!everything.includes(text), text);
  }
  assert.ok(written.some((request) => request.scope.characterId === JOJO));
});

test('only expired items: no private or group request has a trace of them', async (t) => {
  const written = await requests(t, (now) => ({ [WEI]: [{ date: daysAgo(now, 9), text: '韦的旧事' }] }));
  for (const request of written) {
    assert.doesNotMatch(JSON.stringify(request), /recentNews|韦的旧事/);
    assert.ok(!writerDraftMessages(request, 'deepseek')[0]!.content.includes(WRITER_RECENT_NEWS_NOTE));
  }
});

test('a teammate’s lasting line reaches the group in her 公开资料 once her item is over, and not before', async (t) => {
  const lasting = { field: 'publicFacts', text: '拿过冠军' } as const;
  for (const [days, seen] of [
    [8, false],
    [9, true],
  ] as const) {
    const written = await requests(t, (now) => ({
      [JOJO]: [{ date: daysAgo(now, days), text: '乔的比赛赢了', lasting }],
    }));
    for (const request of written.filter((one) => one.scope.characterId !== JOJO))
      assert.equal(JSON.stringify(request.roster).includes(lasting.text), seen, `day ${days}`);
    const own = written.find((one) => one.scope.characterId === JOJO)!;
    assert.deepEqual(own.character.publicFacts, seen ? [lasting.text] : undefined);
  }
});

test('the writer’s head and the guard’s words are pinned, and the hashes are documented', () => {
  const doc = readFileSync(new URL('../../../../docs/status/recent-news.md', import.meta.url), 'utf8');
  for (const [text, pin] of [
    [WRITER_RECENT_NEWS_NOTE, '68a897dc3f83be2c81ac7cd1bb210628a4379055fc77d30f73f5ef7bbd706bff'],
    [GUARD_RECENT_NEWS_NOTE, '3939f8f39106ccca01ffcceeb7abe89d510a568d298c14f84c1c8818eee73ae3'],
  ] as const) {
    assert.equal(createHash('sha256').update(text).digest('hex'), pin);
    assert.ok(doc.includes(pin));
  }
});

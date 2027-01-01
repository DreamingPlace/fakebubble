import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { editedCharacter, emptyCharacter } from '../../../../apps/player-web/src/features/admin/character-form.ts';
import { templateFields } from '../../../../apps/player-web/src/features/admin/history/readable.ts';
import { validatedTemplate } from '../../../../apps/server/characters/template-validation.ts';
import { turnRequest } from '../../../../apps/server/characters/web-rehearsal-request.ts';
import { recentNewsAt } from '../../../../apps/server/generation/today-context.ts';
import { writeNaturalWriter } from '../../../../apps/server/generation/web-natural-writer.ts';
import { writeWriter } from '../../../../apps/server/generation/web-writer-setting.ts';
import {
  WRITER_RECENT_NEWS_NOTE,
  writerDraftMessages,
  writerGuardMessages,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import type { CharacterTemplate } from '../../../../packages/contracts/index.ts';
import { validRecentNews, type RecentNewsItem } from '../../../../packages/contracts/recent-news.ts';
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

test('limits: 1 to 8 items, a real date and one line of at most 60, and an empty list is never stored', () => {
  const date = '2027-01-10';
  const item = { date, text: '长'.repeat(60) };
  assert.ok(validRecentNews([item]));
  assert.ok(validRecentNews(Array(8).fill(item)));
  const bad = [
    [],
    Array(9).fill(item),
    [{ date, text: '长'.repeat(61) }],
    [{ date, text: '' }],
    [{ date, text: ' 录歌' }],
    [{ date, text: '录歌\n跳舞' }],
    [{ date: '2027-02-30', text: '录歌' }],
    [{ date: '2027-1-5', text: '录歌' }],
    [{ date: '', text: '录歌' }],
    [{ text: '录歌' }],
    [{ date, text: '录歌', by: 'x' }],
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

test('an item is sent on its day and the 6 days after it, by the character’s own calendar', () => {
  const at = (days: number) => ({ date: daysAgo(NOW, days, 'Asia/Shanghai'), text: `${days}天前` });
  const stored = [7, 6, 0, -1, 30].map(at);
  assert.deepEqual(recentNewsAt(NOW, 'Asia/Shanghai', stored), [at(6), at(0)]);
  assert.equal(recentNewsAt(NOW, 'Asia/Shanghai', [at(7)]), undefined);
  assert.equal(recentNewsAt(NOW, 'Asia/Shanghai', undefined), undefined);
  // 2027-01-15T17:00Z is already the 16th in Shanghai and still the 15th in Los Angeles.
  const late = Date.parse('2027-01-15T17:00:00Z');
  const item = { date: '2027-01-09', text: '录歌' };
  assert.equal(recentNewsAt(late, 'Asia/Shanghai', [item]), undefined);
  assert.deepEqual(recentNewsAt(late, 'America/Los_Angeles', [item]), [item]);
});

test('the editor: a row without text is dropped, none left means no key, and the history names the change', () => {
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
  const none = editedCharacter(base, { ...values, recentNews: [{ date: '2027-01-10', text: ' ' }] });
  assert.equal('recentNews' in none.template, false);
  const one = editedCharacter(base, { ...values, recentNews: [{ date: '2027-01-10', text: ' 录完了新歌。 ' }] });
  assert.deepEqual(one.template.recentNews, [{ date: '2027-01-10', text: '录完了新歌。' }]);
  assert.deepEqual(editedCharacter(one, values).template.recentNews, one.template.recentNews, 'no opinion keeps them');
  assert.equal('recentNews' in editedCharacter(one, { ...values, recentNews: [] }).template, false);
  assert.deepEqual(changedGroups(none, one), ['身份与展示']);
  const shown = (profile: typeof one) => templateFields(profile).find(([label]) => label === '近期动态')![1];
  assert.deepEqual([shown(none), shown(one)], ['—', '• 2027-01-10 录完了新歌。']);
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
  const old = { date: daysAgo(NOW, 7), text: '过期的事' };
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
  for (const recentNews of [[], Array(9).fill(item), [{ ...item, text: '长'.repeat(61) }]])
    assert.throws(() => writerDraftMessages({ ...natural, recentNews }, 'deepseek'), {
      message: 'INVALID_TEXT_REQUEST',
    });
  assert.throws(() => writerDraftMessages({ ...rehearsed(template(), 'v8p'), recentNews: [item] }, 'deepseek'), {
    message: 'INVALID_TEXT_REQUEST',
  });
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
      { date: daysAgo(now, 7), text: '韦的旧事' },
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
    const draft = {
      bubbles: [{ text: '好呀', expression: 'neutral' }],
      markups: [null],
      plan: null,
      mode: 'casual',
      endsSession: false,
    } as unknown as WriterDraft;
    const everything = JSON.stringify([
      request,
      writerDraftMessages(request, 'deepseek'),
      writerGuardMessages(request, draft),
    ]);
    for (const text of ['韦的旧事', ...Object.values(texts).filter((other) => other !== own)])
      assert.ok(!everything.includes(text), text);
  }
  assert.ok(written.some((request) => request.scope.characterId === JOJO));
});

test('only expired items: no private or group request has a trace of them', async (t) => {
  const written = await requests(t, (now) => ({ [WEI]: [{ date: daysAgo(now, 7), text: '韦的旧事' }] }));
  for (const request of written) {
    assert.doesNotMatch(JSON.stringify(request), /recentNews|韦的旧事/);
    assert.ok(!writerDraftMessages(request, 'deepseek')[0]!.content.includes(WRITER_RECENT_NEWS_NOTE));
  }
});

test('the head is pinned, and the hash is documented', () => {
  const pin = '68a897dc3f83be2c81ac7cd1bb210628a4379055fc77d30f73f5ef7bbd706bff';
  assert.equal(createHash('sha256').update(WRITER_RECENT_NEWS_NOTE).digest('hex'), pin);
  const doc = readFileSync(new URL('../../../../docs/status/recent-news.md', import.meta.url), 'utf8');
  assert.ok(doc.includes(pin));
});

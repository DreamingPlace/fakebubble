import assert from 'node:assert/strict';
import test from 'node:test';
import { GROUP_MEMBERS_MAX, parseGroupView } from '../../../../../packages/contracts/web-groups.ts';
import { syntheticProviderBootstrap } from '../../../../../packages/contracts/web-provider.ts';
import { ProviderApi, ProviderApiError, type AccountTier } from '../../../src/services/provider-api.ts';
import { membersOf, paintGroup, avatar, type Face, type Member } from '../../../src/features/groups/faces.ts';
import { mountChatMenu } from '../../../src/features/cocreation/chat-menu.ts';
import { mountGroupSide } from '../../../src/features/groups/group-side.ts';
import { openMembers } from '../../../src/features/groups/members.ts';
import { openPicker } from '../../../src/features/groups/picker.ts';
import { seatPoints } from '../../../src/features/groups/seats.ts';
import { sideSwitch, type Side } from '../../../src/features/groups/side-switch.ts';
import { PlayerPrefs, parsePrefs, PREFS_KEY } from '../../../src/features/prefs/player-prefs.ts';
import { askConfirm, askText } from '../../../src/features/prototype/ask-dialog.ts';
import { LiveBinding } from '../../../src/features/prototype/provider-binding.ts';
import { FakeElement, flush, installFakeDom } from '../fake-dom.ts';

/** The fake document plus the two browser globals the group screens use: the window's size and the history behind the back button. */
function dom(t: test.TestContext) {
  const document = installFakeDom(t);
  for (const [name, value] of Object.entries({
    window: { innerWidth: 390, matchMedia: () => ({ matches: true }), setTimeout, addEventListener() {} },
    history: { pushState() {}, go() {} },
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const mount = document.createElement('div');
  const behind = document.createElement('section');
  mount.append(behind);
  document.body.append(mount);
  return { document, mount, behind };
}
const real = <T>(element: FakeElement) => element as unknown as T;
const fake = (element: unknown) => element as FakeElement;
const texts = (root: FakeElement, selector: string) => root.querySelectorAll(selector).map((node) => node.textContent);
const face = (n: number): Face => ({ characterId: `c-${n}`, name: `角色${n}`, mark: String(n) });
const faces = (n: number) => Array.from({ length: n }, (_, i) => face(i + 1));
const member = (n: number, available = true): Member => ({ ...face(n), available });
const wire = (groupId: string, characterIds: string[], name = '新建群聊') => ({
  groupId,
  name,
  createdAt: 1,
  members: characterIds.map((characterId) => ({ characterId, available: true })),
  canChat: true,
});

test('a group answer is read field by field; anything else is not a group', () => {
  const good = wire('g', ['c-1', 'c-2']);
  assert.deepEqual(parseGroupView({ ...good, extra: 1 }), good, 'an unknown field is dropped');
  for (const bad of [
    null,
    [],
    { ...good, groupId: '' },
    { ...good, name: 5 },
    { ...good, createdAt: 1.5 },
    { ...good, canChat: 'yes' },
    { ...good, members: {} },
    { ...good, members: [{ characterId: 'c-1' }] },
  ])
    assert.equal(parseGroupView(bad), null, JSON.stringify(bad));
});

test('the group calls: one route each, JSON bodies, the group read back, a broken answer refused', async () => {
  const calls: [string, string, unknown][] = [];
  let reply: unknown = { group: wire('g 1', ['c-1', 'c-2']) };
  const api = new ProviderApi(async (url, init) => {
    calls.push([init?.method ?? 'GET', String(url), init?.body ? JSON.parse(String(init.body)) : null]);
    return Response.json(reply);
  });
  const created = await api.createGroup({ requestId: 'r', characterIds: ['c-1', 'c-2'] });
  assert.equal(created.groupId, 'g 1');
  await api.renameGroup('g 1', '周末');
  await api.addGroupMember('g 1', 'c-3');
  await api.removeGroupMember('g 1', 'c-3');
  reply = { deleted: true };
  await api.deleteGroup('g 1');
  reply = { groups: [wire('g 1', ['c-1', 'c-2'])], priceMultiplier: 1.5 };
  assert.deepEqual(await api.groups(), reply);
  const base = '/api/web/provider/groups';
  assert.deepEqual(calls, [
    ['POST', base, { requestId: 'r', characterIds: ['c-1', 'c-2'] }],
    ['POST', `${base}/g%201/rename`, { name: '周末' }],
    ['POST', `${base}/g%201/add-member`, { characterId: 'c-3' }],
    ['POST', `${base}/g%201/remove-member`, { characterId: 'c-3' }],
    ['POST', `${base}/g%201/delete`, {}],
    ['GET', base, null],
  ]);
  for (const broken of [
    { groups: [{ groupId: 'g' }], priceMultiplier: 2 },
    { groups: [] },
    { groups: [], priceMultiplier: 0 },
    { groups: [], priceMultiplier: 1.25 },
  ]) {
    reply = broken;
    await assert.rejects(api.groups(), /PROTOCOL_INVALID/, JSON.stringify(broken));
  }
  await assert.rejects(api.renameGroup('g', 'x'), /PROTOCOL_INVALID/);
  await assert.rejects(api.deleteGroup('g'), /PROTOCOL_INVALID/);
});

test('the account answer says whether group chat is open; the page learns it without asking for a group', async (t) => {
  dom(t);
  const account = {
    signupEnabled: true,
    signedIn: true,
    kind: 'guest',
    hasLogin: true,
    emailMasked: null,
    nickname: null,
  };
  const open = { groupChat: true };
  for (const [answer, expected] of [
    [account, undefined],
    [{ ...account, features: { signupBonus: 10 } }, undefined],
    [{ ...account, features: { groupChat: 'all' } }, undefined],
    [{ signupEnabled: true, signedIn: false }, undefined],
    [{ ...account, features: open }, true],
    [{ ...account, hasLogin: false, features: open }, false],
  ] as const) {
    const asked: string[] = [];
    const api = new ProviderApi(async (url) => {
      asked.push(String(url).replace('/api/web/provider', ''));
      return Response.json(String(url).endsWith('/account') ? answer : syntheticProviderBootstrap());
    });
    const live = await LiveBinding.connect(api);
    assert.equal(live.groups?.registered, expected, JSON.stringify(answer));
    assert.deepEqual(asked, ['/bootstrap', '/account']);
  }
});

const refill = { kind: 'daily_refill', dailyAmount: 20, cap: 200, expiresAt: null } as const;
/** An invitation of so many points a day: its holder is on points like any registered player. */
const invitation = { kind: 'daily_refill', unlimited: false, plan: refill } as const;
/**
 * A registered player on points, with a price list the server sent: DeepSeek 10, Gemini 20, voice 2. `refuse` is the server's answer
 * to the next private bubbles.
 */
async function onPoints(t: test.TestContext, balance: number, tier?: AccountTier, selected = 'deepseek') {
  const { document } = dom(t);
  const server = { refuse: '' };
  const modelChoice = {
    models: [
      { id: 'deepseek', points: 10, voicePoints: 2 },
      { id: 'gemini', points: 20, voicePoints: 2 },
    ],
    selected,
    metered: true,
    balance,
    repliesLeft: Math.floor(balance / 12),
    version: 2,
    ...(tier?.plan ? { plan: tier.plan } : {}),
  };
  const bootstrap = syntheticProviderBootstrap();
  for (const character of bootstrap.characters) character.availability = { state: 'available', personaVersion: 1 };
  const live = await LiveBinding.connect(
    new ProviderApi(async (url) => {
      if (String(url).endsWith('/bubbles')) {
        return Response.json({ error: { code: server.refuse } }, { status: 403 });
      }
      return Response.json(
        String(url).endsWith('/account')
          ? {
              signupEnabled: true,
              signedIn: true,
              kind: 'guest',
              hasLogin: true,
              emailMasked: null,
              nickname: null,
              features: { groupChat: true, signupBonus: 10 },
              modelChoice,
              ...(tier ? { tier } : {}),
            }
          : {
              ...bootstrap,
              fixture: false,
              access: { ...bootstrap.access, remainingReplies: modelChoice.repliesLeft, canSend: true },
            },
      );
    }),
  );
  const head = document.createElement('header');
  const note = document.createElement('span');
  note.className = 'head-note';
  head.append(note);
  const said: string[] = [];
  const card = document.createElement('article');
  for (const name of ['chat-body', 'sent-messages'])
    card.append(Object.assign(document.createElement('div'), { className: name }));
  live.attach({
    head: real(head),
    card: () => real(card),
    name: () => '瓜瓜',
    mark: () => '瓜',
    say: (message) => void said.push(message),
  });
  const send = async (text: string) => {
    await live.send('wei-guagua', text, real(card));
    await live.settled();
  };
  return { document, live, head, note, said, server, send };
}

test('a group turn’s prices, multiplier 2: the header, the ⋯ menu and 当前大脑 show what the server charges, by 轮', async (t) => {
  const { document, live, note } = await onPoints(t, 100);
  assert.equal(note.textContent, '剩余 100 点 · 约可聊 8 条');
  live.groups!.priced({ multiplier: 2 });
  assert.equal(note.textContent, '剩余 100 点 · 约可聊 4 轮');
  const [entry] = live.groups!.chat.modelMenu('海边小分队', '', { multiplier: 2 });
  assert.deepEqual([entry!.label, entry!.sub], ['切换回复模型', 'DeepSeek · 约 20 点/轮']);
  entry!.onSelect();
  const sheet = document.body.querySelector('.mp-sheet')!;
  assert.equal(sheet.querySelector('.mp-balance')!.textContent, '剩余 100 点 · 约可聊 4 轮');
  assert.deepEqual(texts(sheet, '.mp-prices b'), ['约 20 点/轮', '语音 +4', '约 40 点/轮', '语音 +4']);
  sheet.querySelector('[data-model="gemini"]')!.click();
  assert.equal(sheet.querySelector('.mp-confirm')!.textContent, '之后用 Gemini 3.8 Flash · 约 40 点/轮（语音 +4）。');
  live.groups!.priced(undefined);
  assert.equal(note.textContent, '剩余 100 点 · 约可聊 8 条', 'back on the private side');
});

test('群聊推荐 is on Gemini in a group, chosen or not, and nowhere in a private chat; it switches nothing', async (t) => {
  for (const selected of ['deepseek', 'gemini'])
    for (const group of [{ multiplier: 2 }, undefined]) {
      const where = `${selected}, ${group ? 'group' : 'private'}`;
      const { document, live } = await onPoints(t, 100, undefined, selected);
      const menu = () => live.groups!.chat.modelMenu('海边小分队', '', group as never);
      const head = document.createElement('header');
      const more = document.createElement('button');
      mountChatMenu(real(more), real(head), menu);
      more.click();
      const marked = group && selected === 'gemini';
      assert.deepEqual(texts(head, '.chat-menu-sub .mp-group-tag'), marked ? ['群聊推荐'] : [], where);
      head.querySelector('.chat-menu-item')!.click();
      const sheet = document.body.querySelector('.mp-sheet')!;
      assert.deepEqual(texts(sheet, '.mp-group-tag'), group ? ['群聊推荐'] : [], where);
      assert.deepEqual(texts(sheet, '[data-model="gemini"] .mp-group-tag'), group ? ['群聊推荐'] : [], where);
      assert.equal(sheet.querySelector('.mp-card.is-current')!.getAttribute('data-model'), selected, where);
      assert.match(menu()[0]!.sub!, selected === 'gemini' ? /^Gemini 3\.8 Flash · / : /^DeepSeek · /, where);
      sheet.remove();
    }
});

for (const [who, tier] of [
  ['an invited player on points', invitation],
  ['a registered player on points', { kind: 'registered', unlimited: false }],
  ['a player on points whose tier the page was not told', undefined],
] as const) {
  test(`${who}, private: too few points says so and offers 获得点数, never the trial or an invite code`, async (t) => {
    const { document, head, note, said, server, send } = await onPoints(t, 5, tier);
    assert.equal(note.textContent, '剩余 5 点 · 约可聊 0 条');
    assert.deepEqual(texts(head, '.head-hint'), ['获得点数']);
    head.querySelector('.head-hint')!.click();
    assert.ok(document.body.querySelector('.earn-sheet'));
    // Below the cheapest reply, and below the chosen model's: the server has a code for each.
    for (const code of ['TRIAL_EXHAUSTED', 'POINTS_INSUFFICIENT']) {
      server.refuse = code;
      await send('在吗');
    }
    assert.deepEqual(said, ['点数不够了', '点数不够了']);
    assert.doesNotMatch(head.textContent, /免费|体验|邀请码/);
  });

  test(`${who}, group: enough for a private reply but not for a turn says the same`, async (t) => {
    const { live, head, note, said } = await onPoints(t, 15, tier);
    assert.deepEqual(texts(head, '.head-hint'), [], 'a private reply is still paid for');
    live.groups!.priced({ multiplier: 2 });
    assert.equal(note.textContent, '剩余 15 点 · 约可聊 0 轮');
    assert.deepEqual(texts(head, '.head-hint'), ['获得点数']);
    const { chat } = live.groups!;
    for (const code of ['TRIAL_EXHAUSTED', 'POINTS_INSUFFICIENT']) chat.fail(new ProviderApiError(403, code));
    chat.fail(new TypeError('Failed to fetch'));
    assert.deepEqual(said, ['点数不够了', '点数不够了', '网络不太稳定，稍后再试试']);
    live.groups!.priced(undefined);
    assert.deepEqual(texts(head, '.head-hint'), [], 'back on the private side');
  });
}

test('a list that does not arrive: the page is not touched', async (t) => {
  const { mount } = dom(t);
  mount.className = 'page-shell';
  const shape = () => JSON.stringify([[...mount.attributes], mount.children.map((child) => fake(child).tagName)]);
  const before = shape();
  for (const error of [new ProviderApiError(404, 'NOT_FOUND'), new ProviderApiError(500, 'X'), new Error('offline')]) {
    await mountGroupSide({
      page: real(mount),
      people: [],
      live: {
        api: { groups: () => Promise.reject(error) } as never,
        registered: true,
        login: assert.fail,
        fail: assert.fail,
        priced: () => assert.fail(),
        chat: null as never,
      },
      say: assert.fail,
      onLeave: assert.fail,
    });
    assert.equal(shape(), before, String(error));
  }
});

test('the pill: 私聊 is left and on; a tap, a slide past the middle or an arrow key changes the side', (t) => {
  dom(t);
  const seen: Side[] = [];
  const pill = sideSwitch({ private: 'private-side', group: 'group-side' }, (side) => seen.push(side));
  const root = fake(pill.root);
  root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 176, height: 44 });
  const [left, right] = root.querySelectorAll('.side-tab') as [FakeElement, FakeElement];
  assert.deepEqual(texts(root, '.side-tab'), ['私聊', '群聊']);
  const selected = () => [left, right].map((tab) => tab.getAttribute('aria-selected'));
  assert.deepEqual(selected(), ['true', 'false']);
  assert.deepEqual(seen, [], 'nothing changed yet');
  right.click();
  assert.deepEqual([pill.side, selected()], ['group', ['false', 'true']]);
  right.click();
  assert.deepEqual(seen, ['group'], 'a tap on the side that is on changes nothing');

  const slide = (from: number, to: number, end = 'pointerup') => {
    root.dispatch('pointerdown', { pointerId: 1, clientX: from } as never);
    root.dispatch('pointermove', { pointerId: 1, clientX: to } as never);
    const at = root.style.getPropertyValue('--side-at');
    root.dispatch(end, { pointerId: 1, clientX: to } as never);
    return Number(at);
  };
  assert.equal(slide(130, 108), 0.75, 'the thumb is under the finger');
  assert.equal(pill.side, 'group', 'less than half way slides back');
  slide(130, 60);
  assert.equal(pill.side, 'private');
  slide(40, 400, 'pointercancel');
  assert.equal(pill.side, 'private', 'a slide the browser takes away changes nothing');
  assert.equal(root.style.getPropertyValue('--side-at'), '0');
  root.dispatch('keydown', { key: 'ArrowRight' });
  assert.equal(pill.side, 'group');
  root.dispatch('keydown', { key: 'Home' });
  assert.equal(pill.side, 'private');
});

test('eight seats, the first at the top, the same left and right: the words sit in the exact middle', () => {
  const seats = seatPoints({ rx: 96, ry: 150, seat: 58, tilt: 50 });
  assert.equal(seats.length, GROUP_MEMBERS_MAX);
  assert.deepEqual([Math.round(seats[0]!.x), Math.round(seats[0]!.y)], [0, -150]);
  for (const axis of ['x', 'y'] as const)
    assert.ok(Math.abs(seats.reduce((sum, seat) => sum + seat[axis], 0)) < 1e-9, axis);
});

test('making a group: 开始群聊 only from two members, never a ninth, one submit at a time, the picks stay after a refusal', async (t) => {
  const { mount, behind } = dom(t);
  const sent: string[][] = [];
  let answer!: (done: boolean) => void;
  openPicker({
    mount: real(mount),
    behind: real(behind),
    faces: faces(10),
    submit: (ids) => {
      sent.push(ids);
      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    },
  });
  const page = mount.querySelector('.group-pick')!;
  const go = page.querySelector('.group-pick-go')!;
  const word = page.querySelector('.group-pick-word')!;
  const choice = (n: number) => page.querySelectorAll('.group-choice')[n - 1]!;
  const taken = () => page.querySelectorAll('.group-seat-take').length;
  assert.equal((behind as unknown as { inert: boolean }).inert, true, 'the cards cannot be reached behind it');
  assert.deepEqual([word.textContent, word.hidden, go.textContent, go.hidden], ['新建群聊', false, '开始群聊', true]);
  choice(3).click();
  assert.equal(go.hidden, true, 'one is not a group');
  choice(1).click();
  assert.deepEqual([word.hidden, go.hidden, taken()], [true, false, 2]);
  assert.equal(choice(3).getAttribute('aria-pressed'), 'true');
  for (const n of [2, 4, 5, 6, 7, 8]) choice(n).click();
  assert.equal(taken(), GROUP_MEMBERS_MAX);
  assert.equal(choice(9).disabled, true, 'the table is full');
  assert.equal(choice(1).disabled, false, 'but who sits can still get up');
  page.querySelectorAll('.group-seat-take')[0]!.click();
  assert.equal(choice(3).getAttribute('aria-pressed'), 'false', 'a tap on a seat gives it back');
  assert.equal(choice(9).disabled, false);

  go.click();
  go.click();
  assert.deepEqual(sent, [['c-1', 'c-2', 'c-4', 'c-5', 'c-6', 'c-7', 'c-8']], 'in the order they were picked');
  assert.equal(choice(9).disabled, true, 'nothing changes while the answer is on its way');
  answer(false);
  await flush();
  assert.equal(taken(), 7);
  assert.equal(mount.querySelectorAll('.group-pick').length, 1);
  go.click();
  answer(true);
  await flush();
  await flush();
  assert.equal(mount.querySelector('.group-pick'), null, 'a made group closes the page');
  assert.equal((behind as unknown as { inert: boolean }).inert, false);
});

test('adding members: who is in stays, one new pick is enough', (t) => {
  const { mount, behind } = dom(t);
  openPicker({
    mount: real(mount),
    behind: real(behind),
    faces: faces(4),
    held: [member(1), member(9, false)],
    submit: async () => true,
  });
  const page = mount.querySelector('.group-pick')!;
  const go = page.querySelector('.group-pick-go')!;
  const choices = page.querySelectorAll('.group-choice');
  assert.deepEqual([page.querySelector('.group-pick-word')!.textContent, go.textContent], ['添加成员', '添加成员']);
  assert.deepEqual([choices[0]!.disabled, choices[0]!.getAttribute('aria-pressed')], [true, 'true']);
  assert.equal(page.querySelectorAll('.group-avatar.is-offline').length, 1, 'an offline member keeps its seat');
  assert.equal(go.hidden, true);
  choices[1]!.click();
  assert.equal(go.hidden, false);
  assert.equal(page.querySelectorAll('.group-seat-take').length, 1, 'only the new one can be taken back');
});

test('成员: 踢出 asks first and stops at two; an offline member is grey and named; no line of what happened', async (t) => {
  const { document, mount, behind } = dom(t);
  let members = [member(1), member(2), member(3, false)];
  const kicked: string[] = [];
  openMembers({
    mount: real(mount),
    behind: real(behind),
    returnTo: () => real(behind),
    members: () => members,
    kick: async (gone) => {
      kicked.push(gone.characterId);
      members = members.filter((entry) => entry.characterId !== gone.characterId);
    },
    add: () => assert.fail('nobody asked to add'),
  });
  const page = mount.querySelector('.group-list')!;
  const kick = (n: number) => page.querySelector(`[aria-label="踢出角色${n}"]`)!;
  assert.deepEqual(texts(page, '.group-member-name'), ['角色1', '角色2', '角色3']);
  assert.deepEqual(
    page.querySelectorAll('.group-member').map((row) => row.classList.contains('is-offline')),
    [false, false, true],
  );
  assert.equal(page.querySelector('.is-offline')!.getAttribute('aria-label'), '角色3，离线');

  kick(1).click();
  assert.equal(document.body.querySelector('.reset-title')!.textContent, '把角色1踢出群聊？');
  document.body.querySelector('[data-reset-cancel]')!.click();
  await flush();
  assert.deepEqual(kicked, [], '取消 changes nothing');
  kick(1).click();
  document.body.querySelector('[data-reset-confirm]')!.click();
  await flush();
  assert.deepEqual(kicked, ['c-1']);
  assert.deepEqual(texts(page, '.group-member-name'), ['角色1', '角色2', '角色3'], 'the row is leaving');
  assert.equal(page.querySelector('.narration'), null, "the line is the chat's, not this page's");
  assert.deepEqual([kick(2).disabled, kick(3).disabled], [true, true], 'two is the smallest group');
  assert.equal(document.activeElement, page.querySelector('.group-add'), 'the focus is not lost with the row');
});

test('the small dialog: a name is trimmed, never empty, never longer than the limit; an unchanged one is no change', async (t) => {
  const { document } = dom(t);
  const ask = () => askText({ title: '重命名', confirm: '保存', value: '旧名字', max: 6 });
  const field = () => document.body.querySelector('.ask-field')!;
  const save = () => document.body.querySelector('[data-reset-confirm]')!;
  let answer = ask();
  assert.equal(document.activeElement, field());
  field().type_('   ');
  assert.equal(save().disabled, true);
  field().type_('一二三四五六七八');
  assert.equal(field().value, '一二三四五六');
  field().type_(' 新名字 ');
  save().click();
  assert.equal(await answer, '新名字');
  assert.equal(document.body.querySelector('.reset-dim'), null);
  answer = ask();
  save().click();
  assert.equal(await answer, null, 'the same name is not sent');
  answer = ask();
  field().type_('别的');
  document.fire('keydown', { key: 'Escape' });
  assert.equal(await answer, null);
  const sure = askConfirm({ title: '删除「旧名字」？', confirm: '删除' });
  assert.equal(
    document.activeElement,
    document.body.querySelector('[data-reset-cancel]'),
    'the safe answer has the focus',
  );
  save().click();
  assert.equal(await sure, true);
});

test('an offline member keeps the name this device saw; one it never saw is a plain grey circle', (t) => {
  dom(t);
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  new PlayerPrefs(storage).setMembers({ 'c-2': { name: '角色2', mark: '2' } });
  const now = membersOf(
    [
      { characterId: 'c-1', available: true },
      { characterId: 'c-2', available: false },
      { characterId: 'c-3', available: false },
    ],
    [face(1)],
    new PlayerPrefs(storage),
  );
  assert.deepEqual(
    now.map(({ name, mark, available }) => [name, mark, available]),
    [
      ['角色1', '1', true],
      ['角色2', '2', false],
      ['', '', false],
    ],
  );
  assert.ok(fake(avatar(now[1]!)).classList.contains('is-offline'));
  const card = new FakeElement('article');
  paintGroup(real(card), now);
  assert.ok(card.classList.contains('is-plain'), 'no colours are made up');
  new PlayerPrefs(storage).setMembers({});
  assert.equal(new PlayerPrefs(storage).memberName('c-2'), null, 'a character that left every group is forgotten');

  // What is stored is untrusted.
  const stored = {
    'c-1': { name: '甲', mark: '甲乙丙' },
    '../x': { name: 'x', mark: '' },
    'c-4': { name: 5, mark: '' },
    'c-5': null,
  };
  data.set(PREFS_KEY, JSON.stringify({ members: stored }));
  assert.deepEqual(parsePrefs(data.get(PREFS_KEY)!).members, { 'c-1': { name: '甲', mark: '甲乙' } });
});

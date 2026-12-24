import assert from 'node:assert/strict';
import test from 'node:test';
import { modelsView } from '../../../src/features/admin/models-view.ts';
import type { ModelAdminView } from '../../../../../packages/contracts/model-settings.ts';
import type { GroupSettings, GroupSettingsView } from '../../../../../packages/contracts/web-groups.ts';
import type { FakeElement } from '../fake-dom.ts';
import { installFakeDom } from '../fake-dom.ts';

const models = (): ModelAdminView => ({
  featureOn: true,
  revision: 3,
  priceVersion: 2,
  voicePoints: 2,
  canManage: true,
  groupChat: true,
  models: [
    {
      model: 'deepseek',
      label: 'DeepSeek',
      enabled: true,
      guest: true,
      registered: true,
      invited: true,
      points: 10,
      configured: true,
    },
  ],
  recent: [],
});

const groupView = (over: Partial<GroupSettingsView> = {}): GroupSettingsView => ({
  priceMultiplier: 2,
  maxSpeakers: 3,
  speakerWeights: [45, 40, 15],
  canChange: true,
  ...over,
});

const offline = (code: string) => Object.assign(new Error(code), { code });

function mount(
  t: test.TestContext,
  options: { view?: GroupSettingsView | Error; owner?: boolean; confirm?: boolean; lost?: number; on?: boolean } = {},
) {
  const doc = installFakeDom(t);
  const node = doc.createElement('div') as unknown as FakeElement;
  let state = options.view ?? groupView();
  let lost = options.lost ?? 0;
  const saves: (GroupSettings & { requestId: string })[] = [];
  const confirms: { title: string; message: string }[] = [];
  const toasts: string[] = [];
  let reads = 0;
  let ids = 0;
  const view = modelsView(node as unknown as HTMLElement, {
    load: async () => {
      const { groupChat: _, ...off } = models();
      return options.on === false ? off : models();
    },
    save: async () => ({}),
    group: {
      load: async () => {
        reads++;
        if (state instanceof Error) throw state;
        return state;
      },
      save: async (input) => {
        saves.push(input);
        if (lost-- > 0) throw new Error('the answer was lost');
        const { requestId: _, ...settings } = input;
        state = groupView(settings);
        return settings;
      },
    },
    isOwner: () => options.owner !== false,
    run: async (work) => {
      try {
        await work();
      } catch {
        /* the page shows the message */
      }
    },
    confirm: async (o) => {
      confirms.push(o);
      return options.confirm !== false;
    },
    toast: (text) => toasts.push(text),
    newRequestId: () => `group-${++ids}`,
    disposed: () => false,
  });
  const card = () => node.querySelector('.models-group') as FakeElement;
  // By attribute, not by selector: the fake DOM reads a space in `[aria-label="1 人权重"]` as a descendant.
  const field = (label: string) =>
    card()
      .querySelectorAll('input')
      .find((input) => input.getAttribute('aria-label') === label)!;
  const saveButton = () => card().querySelector('#models-group-save') as FakeElement;
  const problem = () => card().querySelector('.models-problem') as FakeElement;
  const note = () => card().querySelector('.models-group-note') as FakeElement;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const open = async () => {
    await view.load();
    await settle();
  };
  return { view, saves, confirms, toasts, card, field, saveButton, problem, note, settle, open, reads: () => reads };
}

test('群聊: the three settings in force, one weight per count, 保存 off until something changes', async (t) => {
  const f = mount(t);
  await f.open();
  assert.equal(f.card().hidden, false);
  assert.match(f.card().textContent, /当前：×2 · 最多 3 人/);
  assert.equal(f.field('价格倍数').value, '2');
  assert.equal(f.field('最多发言人数').value, '3');
  assert.deepEqual(
    [1, 2, 3].map((count) => f.field(`${count} 人权重`).value),
    ['45', '40', '15'],
  );
  assert.equal(f.field('4 人权重'), undefined);
  assert.match(f.card().textContent, /合计 100%/);
  assert.equal(f.saveButton().disabled, true);
  assert.equal(f.note().hidden, true, 'no read-only reason for the owner');
});

test('群聊: a value out of range or weights that do not sum to 100 say why and keep 保存 off', async (t) => {
  const f = mount(t);
  await f.open();
  for (const [label, value, reason] of [
    ['价格倍数', '0', /价格倍数需要是 0\.1–10/],
    ['价格倍数', '10.5', /价格倍数需要是 0\.1–10/],
    ['价格倍数', '1.25', /价格倍数需要是 0\.1–10/],
    ['最多发言人数', '9', /最多发言人数需要是 1–8/],
    ['1 人权重', '44', /合计 100/],
    ['1 人权重', '45.5', /合计 100/],
  ] as const) {
    const before = f.field(label).value;
    f.field(label).type_(value);
    assert.equal(f.problem().hidden, false, `${label} ${value}`);
    assert.match(f.problem().textContent, reason, `${label} ${value}`);
    assert.equal(f.saveButton().disabled, true, `${label} ${value}`);
    f.field(label).type_(before);
    assert.equal(f.problem().hidden, true, `${label} back`);
  }
});

test('群聊: lowering and raising the maximum keeps what was typed for the other counts', async (t) => {
  const f = mount(t);
  await f.open();
  f.field('最多发言人数').type_('4');
  assert.equal(f.field('4 人权重').value, '0');
  f.field('4 人权重').type_('5');
  f.field('3 人权重').type_('10');
  f.field('最多发言人数').type_('2');
  assert.equal(f.field('3 人权重'), undefined);
  assert.match(f.card().textContent, /合计 85%/);
  f.field('最多发言人数').type_('4');
  assert.deepEqual(
    [3, 4].map((count) => f.field(`${count} 人权重`).value),
    ['10', '5'],
  );
});

test('群聊: one confirm naming the changes, one save of all three under a request id, then the card shows them', async (t) => {
  const f = mount(t);
  await f.open();
  f.field('价格倍数').type_('2.5');
  f.field('1 人权重').type_('50');
  f.field('2 人权重').type_('35');
  assert.equal(f.saveButton().disabled, false);
  f.saveButton().click();
  await f.settle();
  assert.equal(f.confirms.length, 1);
  assert.match(f.confirms[0]!.message, /将保存以下 2 项修改，只影响此后发送的消息/);
  assert.match(f.confirms[0]!.message, /价格倍数：×2 → ×2\.5/);
  assert.match(f.confirms[0]!.message, /各人数权重：45 \/ 40 \/ 15 → 50 \/ 35 \/ 15/);
  assert.deepEqual(f.saves, [
    { requestId: 'group-1', priceMultiplier: 2.5, maxSpeakers: 3, speakerWeights: [50, 35, 15] },
  ]);
  assert.deepEqual(f.toasts, ['已保存群聊设置']);
  assert.match(f.card().textContent, /当前：×2\.5 · 最多 3 人/);
  assert.equal(f.saveButton().disabled, true);
});

test('群聊: a declined confirm sends nothing; a save whose answer was lost goes again under the same request id', async (t) => {
  const declined = mount(t, { confirm: false });
  await declined.open();
  declined.field('价格倍数').type_('3');
  declined.saveButton().click();
  await declined.settle();
  assert.equal(declined.confirms.length, 1);
  assert.deepEqual(declined.saves, []);
  assert.equal(declined.field('价格倍数').value, '3');

  const lost = mount(t, { lost: 1 });
  await lost.open();
  lost.field('价格倍数').type_('3');
  lost.saveButton().click();
  await lost.settle();
  lost.saveButton().click();
  await lost.settle();
  assert.deepEqual(
    lost.saves.map((s) => s.requestId),
    ['group-1', 'group-1'],
  );
});

test('群聊: an administrator who is not the owner reads the settings and cannot change them', async (t) => {
  const f = mount(t, { owner: false, view: groupView({ canChange: false }) });
  await f.open();
  assert.equal(f.card().hidden, false);
  assert.match(f.card().textContent, /当前：×2 · 最多 3 人/);
  assert.equal(f.note().hidden, false);
  assert.match(f.note().textContent, /只读：仅主管理员可修改群聊设置/);
  for (const label of ['价格倍数', '最多发言人数', '1 人权重']) assert.equal(f.field(label).disabled, true, label);
  assert.equal(f.saveButton().hidden, true);
  f.saveButton().click();
  await f.settle();
  assert.deepEqual(f.confirms, []);
  assert.deepEqual(f.saves, []);
});

test('群聊: while group chat is off nothing is asked and no card is drawn; a failed read is shown to the owner alone, with 重试', async (t) => {
  const off = mount(t, { on: false });
  await off.open();
  assert.equal(off.card().hidden, true);
  assert.equal(off.reads(), 0);

  const switchedOff = mount(t, { view: offline('NOT_FOUND') });
  await switchedOff.open();
  assert.equal(switchedOff.card().hidden, true);

  const failed = mount(t, { view: offline('WEB_GROUP_SETTINGS_SCHEMA_MISMATCH') });
  await failed.open();
  assert.equal(failed.card().hidden, false);
  assert.match(failed.card().textContent, /没能读取/);
  assert.match(failed.card().textContent, /重试/);

  const reader = mount(t, { owner: false, view: offline('WEB_GROUP_SETTINGS_SCHEMA_MISMATCH') });
  await reader.open();
  assert.equal(reader.card().hidden, true);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { modelsView } from '../../../src/features/admin/models-view.ts';
import type { ModelAdminView } from '../../../../../packages/contracts/model-settings.ts';
import type { NaturalWriterView, WriterChoice } from '../../../../../packages/contracts/web-writer.ts';
import type { FakeElement } from '../fake-dom.ts';
import { installFakeDom } from '../fake-dom.ts';

const models = (): ModelAdminView => ({
  featureOn: true,
  revision: 3,
  priceVersion: 2,
  voicePoints: 2,
  canManage: true,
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

function mount(
  t: test.TestContext,
  options: { owner?: boolean; writer?: WriterChoice; enabled?: boolean; confirm?: boolean; failRead?: boolean } = {},
) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const node = root as unknown as FakeElement;
  const owner = options.owner !== false;
  let state: NaturalWriterView = {
    enabled: options.enabled === true,
    writer: options.writer ?? 'v8p',
    canChange: owner,
  };
  const saves: { requestId: string; enabled: boolean }[] = [];
  const confirms: { title: string; message: string; confirmLabel?: string }[] = [];
  const toasts: string[] = [];
  let ids = 0;
  const api = modelsView(root, {
    load: async () => models(),
    save: async () => ({}),
    natural: {
      load: async () => {
        if (options.failRead) throw Object.assign(new Error('x'), { code: 'WEB_NATURAL_WRITER_SCHEMA_MISMATCH' });
        return state;
      },
      save: async (input) => {
        saves.push(input);
        state = { ...state, enabled: input.enabled };
        return {};
      },
    },
    isOwner: () => owner,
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
    newRequestId: () => `natural-${++ids}`,
    disposed: () => false,
  });
  const card = () => node.querySelector('.models-natural') as FakeElement;
  const button = (id: string) => card().querySelector(`[data-seg="${id}"]`) as FakeElement;
  return {
    api,
    node,
    saves,
    confirms,
    toasts,
    card,
    button,
    set: (next: Partial<NaturalWriterView>) => (state = { ...state, ...next }),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('自然度新版: off by default, with the rule beside the switch (in force only on 新+档案 and 新+档案+梗)', async (t) => {
  const f = mount(t);
  await f.api.load();
  assert.equal(f.card().hidden, false);
  assert.equal(f.button('off').getAttribute('aria-pressed'), 'true');
  assert.equal(f.button('on').getAttribute('aria-pressed'), 'false');
  assert.match(f.card().textContent, /自然度新版 \(实验\) · 轻审核 \+ 新提示词布局/);
  assert.match(f.card().textContent, /切换整条自然路径：更轻的审核，加上新的提示词布局。只影响此后发送的消息。/);
  assert.match(f.card().textContent, /仅「新\+档案」「新\+档案\+梗」时生效/);
  assert.match(f.card().textContent, /关闭/);
});

test('自然度新版: the pill says whether it is in force: 已生效 on 新+档案 and 新+档案+梗, 未生效 on 旧写法 and 新写法', async (t) => {
  for (const [writer, pill] of [
    ['v8p', '已生效'],
    ['v8m', '已生效'],
    ['v8', '未生效'],
    ['v7', '未生效'],
  ] as const) {
    const f = mount(t, { enabled: true, writer });
    await f.api.load();
    assert.match(f.card().textContent, new RegExp(pill), `${writer}: ${pill}`);
    assert.equal(f.button('on').getAttribute('aria-pressed'), 'true');
  }
});

test('自然度新版: one confirmation, then a save under a request id; the card shows the new state and a toast says so', async (t) => {
  const f = mount(t);
  await f.api.load();
  f.button('on').click();
  await settle();
  assert.equal(f.confirms.length, 1);
  assert.equal(f.confirms[0]!.confirmLabel, '确认开启');
  assert.match(f.confirms[0]!.message, /关闭 → 开启/);
  assert.match(f.confirms[0]!.message, /已在生成的回复不变/);
  assert.deepEqual(f.saves, [{ requestId: 'natural-1', enabled: true }]);
  assert.equal(f.button('on').getAttribute('aria-pressed'), 'true');
  assert.match(f.card().textContent, /已生效/);
  assert.deepEqual(f.toasts, ['已开启自然度新版']);
  f.button('off').click();
  await settle();
  assert.equal(f.confirms[1]!.confirmLabel, '确认关闭');
  assert.deepEqual(f.saves.at(-1), { requestId: 'natural-2', enabled: false });
  assert.deepEqual(f.toasts, ['已开启自然度新版', '已关闭自然度新版']);
});

test('自然度新版: a declined confirmation changes nothing and the switch goes back', async (t) => {
  const f = mount(t, { confirm: false });
  await f.api.load();
  f.button('on').click();
  await settle();
  assert.deepEqual(f.saves, []);
  assert.equal(f.button('off').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(f.toasts, []);
});

test('自然度新版: a reload shows what was saved', async (t) => {
  const f = mount(t);
  await f.api.load();
  f.button('on').click();
  await settle();
  await f.api.load();
  assert.equal(f.button('on').getAttribute('aria-pressed'), 'true');
  assert.match(f.card().textContent, /已生效/);
});

test('自然度新版: an administrator who is not the owner sees the state, read-only, and sends nothing', async (t) => {
  const f = mount(t, { owner: false, enabled: true });
  await f.api.load();
  assert.equal(f.card().hidden, false);
  assert.match(f.card().textContent, /已生效/);
  assert.match(f.card().textContent, /只读：只有主管理员可以切换/);
  assert.match(f.card().textContent, /仅「新\+档案」「新\+档案\+梗」时生效/);
  for (const id of ['off', 'on']) assert.equal(f.button(id).disabled, true, `${id} is locked`);
  f.button('off').click();
  await settle();
  assert.deepEqual(f.saves, []);
  assert.deepEqual(f.confirms, []);
  // the 回复写法 card is still the owner's alone
  assert.equal((f.node.querySelector('.models-writer') as FakeElement).hidden, true);
});

test('自然度新版: a failed read is said to the owner with a retry, and shown to nobody else', async (t) => {
  const owner = mount(t, { failRead: true });
  await owner.api.load();
  assert.equal(owner.card().hidden, false);
  assert.match(owner.card().textContent, /没能读取/);
  const reader = mount(t, { owner: false, failRead: true });
  await reader.api.load();
  assert.equal(reader.card().hidden, true);
});

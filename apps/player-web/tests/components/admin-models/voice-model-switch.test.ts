import assert from 'node:assert/strict';
import test from 'node:test';
import { modelsView } from '../../../src/features/admin/models-view.ts';
import type { ModelAdminView } from '../../../../../packages/contracts/model-settings.ts';
import type { VoiceModelSaveResult, VoiceModelView } from '../../../../../packages/contracts/voice-model.ts';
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

const voiceView = (current: 's3-pro' | 'drama-3', over: Partial<VoiceModelView> = {}): VoiceModelView => ({
  current,
  unset: false,
  options: [
    { id: 's3-pro', label: 'S3 Pro', microsPerByte: 15 },
    { id: 'drama-3', label: 'Drama 3', microsPerByte: 50 },
  ],
  changedAt: null,
  changedBy: null,
  available: true,
  ...over,
});

function mount(
  t: test.TestContext,
  options: {
    owner?: boolean;
    confirm?: boolean;
    view?: VoiceModelView | 'fail';
    withoutPort?: boolean;
  } = {},
) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as HTMLElement;
  const node = root as unknown as FakeElement;
  let state = options.view ?? voiceView('s3-pro');
  const saves: { requestId: string; voiceModel: string }[] = [];
  const confirms: { title: string; message: string; confirmLabel?: string }[] = [];
  const toasts: string[] = [];
  let ids = 0;
  modelsView(root, {
    load: async () => models(),
    save: async () => ({}),
    ...(options.withoutPort
      ? {}
      : {
          voice: {
            load: async () => {
              if (state === 'fail') throw new Error('refused');
              return state;
            },
            save: async (input: { requestId: string; voiceModel: 's3-pro' | 'drama-3' }) => {
              saves.push(input);
              state = voiceView(input.voiceModel, { changedAt: 1_800_000_000_000, changedBy: '主管理员' });
              return { ...state, duplicate: false } as VoiceModelSaveResult;
            },
          },
        }),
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
    newRequestId: () => `voice-${++ids}`,
    disposed: () => false,
  }).load();
  const card = () => node.querySelector('.models-voicemodel') as FakeElement;
  const button = (id: string) => card().querySelector(`[data-seg="${id}"]`) as FakeElement;
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { node, saves, confirms, toasts, card, button, settle };
}

test('语音模型: two options with their price per million bytes, the live one marked', async (t) => {
  const f = mount(t);
  await f.settle();
  assert.equal(f.card().hidden, false);
  assert.equal(f.button('s3-pro').getAttribute('aria-pressed'), 'true');
  assert.equal(f.button('drama-3').getAttribute('aria-pressed'), 'false');
  assert.match(f.button('s3-pro').textContent, /^S3 Pro · \$15\.00 \/ 百万字节$/);
  assert.match(f.button('drama-3').textContent, /^Drama 3 · \$50\.00 \/ 百万字节$/);
  assert.match(f.card().textContent, /当前：S3 Pro/);
  assert.doesNotMatch(f.card().textContent, /只读/);
});

test('语音模型: one confirm with both prices, then one save under a request id; the card shows the new model and a toast', async (t) => {
  const f = mount(t);
  await f.settle();
  f.button('drama-3').click();
  await f.settle();
  assert.equal(f.confirms.length, 1);
  assert.equal(
    f.confirms[0]!.message,
    '语音模型从「S3 Pro」换成「Drama 3」：$15.00 / 百万字节 → $50.00 / 百万字节，只影响此后的语音。',
  );
  assert.equal(f.confirms[0]!.confirmLabel, '确认换成「Drama 3」');
  assert.deepEqual(f.saves, [{ requestId: 'voice-1', voiceModel: 'drama-3' }]);
  assert.match(f.card().textContent, /当前：Drama 3/);
  assert.equal(f.button('drama-3').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(f.toasts, ['已切换语音模型']);
});

test('语音模型: a declined confirm sends nothing and the control returns to the live model', async (t) => {
  const f = mount(t, { confirm: false });
  await f.settle();
  f.button('drama-3').click();
  await f.settle();
  assert.equal(f.confirms.length, 1);
  assert.deepEqual(f.saves, []);
  assert.equal(f.button('s3-pro').getAttribute('aria-pressed'), 'true');
  assert.deepEqual(f.toasts, []);
});

test('语音模型: an administrator who is not the owner sees the model and its prices, with both options off and no request', async (t) => {
  const f = mount(t, { owner: false, view: voiceView('drama-3') });
  await f.settle();
  assert.equal(f.card().hidden, false);
  assert.match(f.card().textContent, /当前：Drama 3/);
  assert.match(f.card().textContent, /只读：仅主管理员可切换语音模型/);
  assert.equal(f.button('s3-pro').disabled, true);
  assert.equal(f.button('drama-3').disabled, true);
  f.button('s3-pro').click();
  await f.settle();
  assert.deepEqual(f.confirms, []);
  assert.deepEqual(f.saves, []);
});

test('语音模型: a model with no price row in force cannot be chosen; an old database, a refused read or a page without the port draws no card', async (t) => {
  const unpriced = mount(t, {
    view: voiceView('s3-pro', {
      options: [
        { id: 's3-pro', label: 'S3 Pro', microsPerByte: 15 },
        { id: 'drama-3', label: 'Drama 3', microsPerByte: null },
      ],
    }),
  });
  await unpriced.settle();
  assert.match(unpriced.button('drama-3').textContent, /价格未生效/);
  assert.equal(unpriced.button('drama-3').disabled, true);
  for (const options of [
    { view: voiceView('s3-pro', { available: false }) },
    { view: 'fail' as const },
    { withoutPort: true },
  ]) {
    const f = mount(t, options);
    await f.settle();
    assert.equal(f.card().hidden !== false, true);
  }
});

test('语音模型: the line of the last change names the administrator by label and carries no id', async (t) => {
  const f = mount(t, { view: voiceView('drama-3', { changedAt: 1_800_000_000_000, changedBy: '主管理员' }) });
  await f.settle();
  assert.match(f.card().textContent, /主管理员/);
  assert.doesNotMatch(f.card().textContent, /@|[0-9a-f]{16}/);
});

// the key screen and the model picker's key groups (a fake DOM; the real page is driven by scripts/check-web-part-63-browser.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openModelPicker } from '../../../src/features/prototype/model-picker.ts';
import { openByokSheet, type ByokApi } from '../../../src/features/account/byok-sheet.ts';
import { BYOK_REASON_SENTENCES, byokCopy } from '../../../src/features/account/byok-sentences.ts';
import { BYOK_REASONS, parseByokState, type ByokState } from '../../../../../packages/contracts/byok.ts';
import type { ModelChoiceInfo } from '../../../../../packages/contracts/player-models.ts';
import { installFakeDom } from '../fake-dom.ts';

const info: ModelChoiceInfo = {
  models: [
    { id: 'deepseek', points: 10, voicePoints: 2 },
    { id: 'gemini', points: 20, voicePoints: 2 },
  ],
  selected: 'deepseek',
  metered: true,
  balance: 100,
  repliesLeft: 8,
  version: 2,
};
const providers = [
  { id: 'deepseek', label: 'DeepSeek', mark: 'DS' },
  { id: 'xai', label: 'Grok', mark: 'GK' },
];
const key = (over: Partial<ByokState['keys'][number]> = {}) => ({
  id: 'k1',
  provider: 'xai',
  label: 'Grok',
  mark: 'GK',
  last4: 'Q7Z9',
  status: 'ok' as const,
  reason: null,
  selected: null,
  selectedRefused: false,
  ...over,
});
const state = (keys: ByokState['keys'] = [key()], current: ByokState['current'] = null): ByokState => ({
  providers,
  keys,
  current,
});
const listed = [
  { id: 'grok-9', name: 'Grok 9' },
  { id: 'grok-8', name: 'grok-8' },
  { id: 'grok-7', name: 'Grok 7 Mini' },
];
const noApi = (): ByokApi => ({
  byokSave: async () => assert.fail('no save'),
  byokModels: async () => assert.fail('no models'),
  byokRemove: async () => assert.fail('no remove'),
  byokSelect: async () => assert.fail('no select'),
});
const tick = () => new Promise((r) => setTimeout(r, 0));

test('the state is parsed strictly: junk is dropped, only the last four characters are ever accepted', () => {
  assert.equal(parseByokState({ providers, keys: [{ ...key(), last4: 'ABCDE' }] }), undefined);
  assert.equal(parseByokState('x'), undefined);
  assert.deepEqual(parseByokState(state())!.keys[0]!.last4, 'Q7Z9');
  for (const reason of BYOK_REASONS)
    assert.ok(BYOK_REASON_SENTENCES[reason].length > 0 && !/[A-Z_]{6,}/.test(BYOK_REASON_SENTENCES[reason]));
});

test('with BYOK off the picker has no key entry at all', (t) => {
  const doc = installFakeDom(t);
  openModelPicker({
    characterName: '瓜瓜',
    info,
    api: { setModel: async () => info },
    onChanged: () => {},
    mount: doc.body as never,
  });
  assert.equal(doc.body.querySelectorAll('.mp-card').length, 2);
  assert.equal(doc.body.querySelector('.byok-entry'), null, 'BYOK off: nothing new at all');
});

test('a key group shows its model, no text points and the voice price; 不可用 cannot be picked; 换其他模型 opens the list', async (t) => {
  const doc = installFakeDom(t);
  const calls: string[] = [];
  const changed: ByokState[] = [];
  const bad = key({
    id: 'k2',
    provider: 'deepseek',
    label: 'DeepSeek',
    mark: 'DS',
    last4: '0000',
    status: 'bad',
    reason: 'balance',
  });
  const mine = state([key({ selected: 'grok-9' }), bad], { keyId: 'k1', model: 'grok-9' });
  openModelPicker({
    characterName: '瓜瓜',
    info,
    byok: mine,
    api: {
      setModel: async () => info,
      ...noApi(),
      byokModels: async () => ({ result: { ok: true, models: listed, selected: 'grok-9' }, byok: mine }),
      byokSelect: async (keyId, model) => {
        calls.push(`${keyId}:${model}`);
        return {
          result: { ok: true },
          byok: state([key({ selected: model }), bad], { keyId, model }),
        };
      },
    },
    onChanged: (_next, b) => b && changed.push(b),
    mount: doc.body as never,
  });
  const groups = doc.body.querySelectorAll('.byok-group-card');
  assert.equal(groups.length, 2);
  assert.match(groups[0]!.textContent, /我的 Key · Grok/);
  assert.match(groups[0]!.textContent, /Q7Z9/);
  assert.match(groups[0]!.textContent, /grok-9/);
  assert.match(groups[0]!.textContent, new RegExp(byokCopy.free), 'the text is not charged');
  assert.match(groups[0]!.textContent, /语音 2 点\/条/, 'the voice is a price, like the text line beside it');
  assert.ok(!groups[0]!.textContent.includes('语音 +'), 'a key row never reads like a bonus');
  assert.match(doc.body.querySelector('.mp-card')!.textContent, /语音 \+2/, 'a platform model keeps 语音 +N');
  assert.ok(!groups[0]!.textContent.includes('••••••'), 'only the last four');
  assert.equal(groups[1]!.querySelectorAll('.byok-more').length, 0, '不可用: no model can be picked');
  assert.match(groups[1]!.textContent, new RegExp(byokCopy.bad));
  groups[0]!.querySelector('.byok-more')!.click();
  await tick();
  const rows = doc.body.querySelectorAll('.byok-row');
  assert.equal(rows.length, 3, 'every model the key lists');
  assert.deepEqual(calls, [], 'nothing is sent before a model is tapped');
  rows[1]!.click();
  await tick();
  assert.deepEqual(calls, ['k1:grok-8']);
  assert.equal(changed.at(-1)!.current?.model, 'grok-8', 'the page follows the new choice');
});

test('the model list: search narrows it, a tap picks the model, the sheet answers one plain line when the provider refuses', async (t) => {
  const doc = installFakeDom(t);
  const calls: string[] = [];
  const said: string[] = [];
  const base = state([key({ selected: 'grok-9' })], { keyId: 'k1', model: 'grok-9' });
  openByokSheet({
    byok: base,
    keyId: 'k1',
    api: {
      ...noApi(),
      byokModels: async () => ({ result: { ok: true, models: listed, selected: 'grok-9' }, byok: base }),
      byokSelect: async (keyId, model) => {
        calls.push(model);
        return model === 'grok-7'
          ? { result: { ok: false, reason: 'unusable' }, byok: base }
          : { result: { ok: true }, byok: state([key({ selected: model })], { keyId, model }) };
      },
    },
    onChanged: () => {},
    say: (m) => said.push(m),
    mount: doc.body as never,
  });
  await tick();
  assert.match(doc.body.querySelector('.byok-count')!.textContent, /可用 3 个聊天模型/);
  const search = doc.body.querySelector('.byok-search') as unknown as { value: string; dispatch?: (e: string) => void };
  search.value = 'mini';
  (search as never as { dispatchEvent(e: unknown): void }).dispatchEvent({ type: 'input' });
  assert.equal(doc.body.querySelectorAll('.byok-row').length, 1);
  assert.match(doc.body.querySelector('.byok-row')!.textContent, /Grok 7 Mini/);
  doc.body.querySelector('.byok-row')!.click();
  await tick();
  assert.deepEqual(calls, ['grok-7']);
  assert.match(
    doc.body.querySelector('.byok-count')!.textContent,
    /没有保存|请稍后|没能/,
    'one plain line, no provider text',
  );
});

test('a key whose chosen model refused the request says 模型不可用 and offers 换模型; the key itself is still 可用 for other models', (t) => {
  const doc = installFakeDom(t);
  openByokSheet({
    byok: state([key({ selected: 'grok-9', selectedRefused: true, reason: 'model' })]),
    api: noApi(),
    onChanged: () => {},
    mount: doc.body as never,
  });
  const card = doc.body.querySelector('.byok-card')!;
  assert.match(card.textContent, new RegExp(byokCopy.modelBad));
  assert.match(card.textContent, new RegExp(BYOK_REASON_SENTENCES.model));
  assert.match(card.textContent, new RegExp(byokCopy.changeModel));
  assert.equal(card.querySelectorAll('.byok-model-row.is-bad').length, 1);
});

test('the key screen: a refused key shows one sentence and nothing else; the box is emptied; the key is not left in the page', async (t) => {
  const doc = installFakeDom(t);
  const saved: { provider: string; key: string }[] = [];
  const secret = 'sk-secret-0123456789abcdef';
  const sheet = openByokSheet({
    byok: { providers, keys: [], current: null },
    api: {
      ...noApi(),
      byokSave: async (provider, k) => {
        saved.push({ provider, key: k });
        return { result: { ok: false, reason: 'invalid' }, byok: { providers, keys: [], current: null } };
      },
    },
    onChanged: () => {},
    mount: doc.body as never,
  });
  assert.equal(doc.body.querySelectorAll('.byok-terms').length, 1, 'ONE terms line');
  assert.equal(doc.body.querySelectorAll('.byok-chip').length, 2, 'providers come from the state, not from the page');
  const input = doc.body.querySelector('.byok-input') as unknown as { value: string };
  input.value = secret;
  doc.body
    .querySelectorAll('button')
    .find((b) => b.textContent === byokCopy.save)!
    .click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(saved, [{ provider: 'deepseek', key: secret }]);
  assert.match(doc.body.querySelector('.byok-error')!.textContent, /没有保存/);
  assert.equal((doc.body.querySelector('.byok-input') as unknown as { value: string }).value, '');
  assert.ok(!doc.body.textContent.includes(secret), 'the key is nowhere in the page text');
  sheet.close();
});

test('a saved key goes straight to its models and the box is emptied first', async (t) => {
  const doc = installFakeDom(t);
  const secret = 'sk-secret-0123456789abcdef';
  const after = state([key()]);
  openByokSheet({
    byok: { providers, keys: [], current: null },
    api: {
      ...noApi(),
      byokSave: async () => ({ result: { ok: true, keyId: 'k1', models: listed }, byok: after }),
    },
    onChanged: () => {},
    mount: doc.body as never,
  });
  (doc.body.querySelector('.byok-input') as unknown as { value: string }).value = secret;
  doc.body
    .querySelectorAll('button')
    .find((b) => b.textContent === byokCopy.save)!
    .click();
  await tick();
  assert.equal(doc.body.querySelectorAll('.byok-row').length, 3, 'its models are listed at once');
  assert.match(doc.body.querySelector('.byok-saved')!.textContent, /Q7Z9/);
  assert.ok(!doc.body.textContent.includes(secret));
});

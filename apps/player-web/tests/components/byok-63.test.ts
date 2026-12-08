// Part 63: the key screen and the model picker's key groups (a fake DOM; the real page is driven by scripts/check-web-part-63-browser.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openModelPicker } from '../../src/features/prototype/model-picker.ts';
import { openByokSheet, type ByokApi } from '../../src/features/account/byok-sheet.ts';
import { BYOK_REASON_SENTENCES, byokCopy } from '../../src/features/account/byok-sentences.ts';
import { BYOK_REASONS, parseByokState, type ByokState } from '../../../../packages/contracts/byok.ts';
import type { ModelChoiceInfo } from '../../../../packages/contracts/player-models.ts';
import { installFakeDom } from './fake-dom.ts';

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
  models: ['grok-9', 'grok-8', 'grok-7', 'grok-6'],
  selected: null,
  ...over,
});
const state = (keys: ByokState['keys'] = [key()], current: ByokState['current'] = null): ByokState => ({
  providers,
  keys,
  current,
});
const noApi = (): ByokApi => ({
  byokSave: async () => assert.fail('no save'),
  byokRecheck: async () => assert.fail('no recheck'),
  byokRemove: async () => assert.fail('no remove'),
  byokSelect: async () => assert.fail('no select'),
});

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

test('a key group shows its last four and models; a 不可用 key cannot be picked; a pick asks first and switches once', async (t) => {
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
  openModelPicker({
    characterName: '瓜瓜',
    info,
    byok: state([key(), bad]),
    api: {
      setModel: async () => info,
      ...noApi(),
      byokSelect: async (keyId, model) => {
        calls.push(`${keyId}:${model}`);
        return { byok: state([key({ selected: model }), bad], { keyId, model }) };
      },
    },
    onChanged: (_next, b) => b && changed.push(b),
    mount: doc.body as never,
  });
  const groups = doc.body.querySelectorAll('.byok-card');
  assert.equal(groups.length, 2);
  assert.match(groups[0]!.textContent, /我的 Key · Grok/);
  assert.match(groups[0]!.textContent, /Q7Z9/);
  assert.ok(!groups[0]!.textContent.includes('••••••'), 'only the last four');
  assert.ok(groups[1]!.querySelectorAll('.byok-model').length === 0, '不可用: no model can be picked');
  assert.match(groups[1]!.textContent, new RegExp(byokCopy.bad));
  assert.equal(groups[0]!.querySelectorAll('.byok-model').length, 3, 'a few models, the rest behind 全部模型');
  groups[0]!.querySelectorAll('.byok-model')[0]!.click();
  assert.match(doc.body.querySelector('.mp-confirm')!.textContent, /之后用 grok-9（我的 Key）/);
  assert.deepEqual(calls, [], 'nothing is sent before the confirmation');
  doc.body
    .querySelectorAll('button')
    .find((b) => b.textContent === '换')!
    .click();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls, ['k1:grok-9']);
  assert.equal(changed.length, 1);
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

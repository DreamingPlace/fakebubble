import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../../../apps/server/platform/store.ts';
import { WebRehearsal } from '../../../apps/server/characters/web-rehearsal.ts';
import { probeModelAvailability, probeModelKeys } from '../../../apps/server/admission/web-model-settings.ts';
import { modelUsableHere, rehearsalDraftRef } from '../../../apps/server/generation/web-text-routing.ts';
import {
  REHEARSAL_COLUMN_KEYS,
  parseRehearsalColumn,
  rehearsalColumnKey,
  rehearsalColumnLabel,
} from '../../../packages/contracts/web-rehearsal.ts';
import { rehearsalTestColumns } from '../../../apps/server/generation/byok-text.ts';
import { installRehearsal } from '../../../apps/server/characters/web-rehearsal-schema.ts';
import { installRehearsalErase } from '../../../apps/server/characters/web-rehearsal-erase.ts';

/** Part 64: Claude / GPT are 多轮预演 columns ONLY while the owner's test key is set on the generation Worker. */
const MODELS = {
  ANTHROPIC_MODEL_FAST: 'claude-fast-x',
  ANTHROPIC_MODEL_STRONG: 'claude-strong-x',
  ANTHROPIC_MODEL_REVIEW: 'claude-review-x',
  OPENAI_MODEL_FAST: 'gpt-fast-x',
  OPENAI_MODEL_STRONG: 'gpt-strong-x',
  OPENAI_MODEL_REVIEW: 'gpt-review-x',
};
// The Worker's modelKeys() answers with exactly this (workers/web-cloudflare/generation.ts).
const service = (env: Record<string, string | undefined>) => ({
  modelKeys: () => ({ rehearsalTest: rehearsalTestColumns(env) }),
});

test('64 the generation Worker reports a test column only for a provider with BOTH the owner’s key and a configured model', () => {
  assert.deepEqual(service({}).modelKeys().rehearsalTest, {});
  // models but no secret: no column
  assert.deepEqual(service({ ...MODELS }).modelKeys().rehearsalTest, {});
  // secret but no model: no column
  assert.deepEqual(service({ ANTHROPIC_TEST_KEY: 'sk-ant-test-0000001' }).modelKeys().rehearsalTest, {});
  assert.deepEqual(service({ ...MODELS, ANTHROPIC_TEST_KEY: 'sk-ant-test-0000001' }).modelKeys().rehearsalTest, {
    anthropic: 'claude-fast-x',
  });
  assert.deepEqual(
    service({
      ...MODELS,
      ANTHROPIC_TEST_KEY: 'sk-ant-test-0000001',
      OPENAI_TEST_KEY: 'sk-proj-test-000001',
    }).modelKeys().rehearsalTest,
    { anthropic: 'claude-fast-x', openai: 'gpt-fast-x' },
  );
  // A blank or malformed secret is "no key". The answer carries no key.
  assert.deepEqual(service({ ...MODELS, OPENAI_TEST_KEY: '   ' }).modelKeys().rehearsalTest, {});
  assert.ok(
    !JSON.stringify(service({ ...MODELS, OPENAI_TEST_KEY: 'sk-proj-test-000001' }).modelKeys()).includes('sk-proj'),
  );
});

test('64 the business side learns it through a probe that fails closed, and the old probe keeps its exact answer', async () => {
  assert.deepEqual(await probeModelKeys({ modelKeys: async () => ({ xai: true, gemini: false }) }), {
    keys: { gemini: false, xai: true },
    ok: true,
  });
  const none = { keys: { gemini: false, xai: false }, rehearsalTest: {}, ok: false };
  assert.deepEqual(await probeModelAvailability({}), none);
  assert.deepEqual(
    await probeModelAvailability({
      modelKeys: async () => {
        throw new Error('rpc down');
      },
    }),
    none,
  );
  const answer = await probeModelAvailability({
    modelKeys: async () => ({
      xai: false,
      gemini: false,
      rehearsalTest: { anthropic: 'claude-fast-x', openai: 'bad id!', other: 'x' },
    }),
  });
  assert.deepEqual(answer.rehearsalTest, { anthropic: 'claude-fast-x' });
});

test('64 the library lists a Claude / GPT column only with a test key; a start naming one without it is refused', () => {
  const store = new Store(':memory:');
  try {
    const clock = { now: () => 1_800_000_000_000 };
    installRehearsal(store as never);
    installRehearsalErase(store as never);
    const rehearsal = new WebRehearsal(store as never, clock);
    const ids = () => rehearsal.library().models.map((m) => m.id);
    // No secret: no column at all.
    assert.ok(!ids().includes('anthropic' as never) && !ids().includes('openai' as never));
    assert.equal(modelUsableHere(store as never, 'anthropic', clock.now()), false);
    assert.throws(() => rehearsalDraftRef(store as never, 'anthropic'), /REHEARSAL_MODEL_UNAVAILABLE/);
    // Only Claude's key is set.
    Object.assign(store, { rehearsalTestModels: { anthropic: 'claude-fast-x' } });
    assert.ok(ids().includes('anthropic' as never) && !ids().includes('openai' as never));
    const claude = rehearsal.library().models.find((m) => m.id === 'anthropic')!;
    assert.deepEqual([claude.label, claude.available], ['Claude', true]);
    assert.deepEqual(rehearsalDraftRef(store as never, 'anthropic'), {
      provider: 'anthropic',
      model: 'claude-fast-x',
      keySource: 'test',
    });
    // Both, then the secret is removed again: the column goes with it.
    Object.assign(store, { rehearsalTestModels: { anthropic: 'claude-fast-x', openai: 'gpt-fast-x' } });
    assert.ok(ids().includes('openai' as never));
    Object.assign(store, { rehearsalTestModels: {} });
    assert.ok(!ids().includes('anthropic' as never) && !ids().includes('openai' as never));
    // A player-paid model is untouched by all of this.
    assert.ok(ids().includes('deepseek'));
  } finally {
    store.close();
  }
});

test('64 column keys, labels and parsing for the two BYOK models; the existing keys are unchanged', () => {
  assert.equal(rehearsalColumnKey('anthropic', 'v8'), 'anthropic-v8');
  assert.equal(rehearsalColumnKey('openai', 'v7'), 'openai');
  assert.deepEqual(parseRehearsalColumn('openai-v8m'), { model: 'openai', writer: 'v8', profile: true, memes: true });
  assert.equal(rehearsalColumnLabel('anthropic-v8'), 'Claude·新');
  assert.equal(rehearsalColumnLabel('openai-v8p'), 'GPT·新+档案');
  assert.equal(parseRehearsalColumn('nonsense-v8'), null);
  // The first twelve are exactly the three player models' columns, in the old order.
  assert.deepEqual(REHEARSAL_COLUMN_KEYS.slice(0, 12), [
    'deepseek',
    'deepseek-v8',
    'deepseek-v8p',
    'deepseek-v8m',
    'gemini',
    'gemini-v8',
    'gemini-v8p',
    'gemini-v8m',
    'xai',
    'xai-v8',
    'xai-v8p',
    'xai-v8m',
  ]);
});

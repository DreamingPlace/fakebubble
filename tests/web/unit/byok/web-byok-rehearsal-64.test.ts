import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../../../../apps/server/platform/store.ts';
import { WebRehearsal } from '../../../../apps/server/characters/web-rehearsal.ts';
import { probeModelAvailability, probeModelKeys } from '../../../../apps/server/admission/web-model-settings.ts';
import { modelUsableHere, rehearsalDraftRef } from '../../../../apps/server/generation/web-text-routing.ts';
import { listTestKeyModels } from '../../../../apps/server/generation/web-byok-probe.ts';
import {
  isRehearsalModels,
  orderRehearsalColumns,
  parseRehearsalColumn,
  rehearsalColumnKey,
  rehearsalColumnLabel,
} from '../../../../packages/contracts/web-rehearsal.ts';
import { installRehearsal } from '../../../../apps/server/characters/web-rehearsal-schema.ts';
import { installRehearsalErase } from '../../../../apps/server/characters/web-rehearsal-erase.ts';

/**
 * Claude / GPT are 多轮预演 columns ONLY while the owner's test key is set on the generation Worker, and the model of a column is
 * chosen from the models that test key lists, the way a player chooses.
 */
const SECRET = 'sk-ant-test-0000001';
const lists = (answers: Record<string, unknown>) =>
  (async (url: string) => {
    const host = new URL(url).host;
    const body = answers[host];
    return body ? Response.json(body) : new Response('{}', { status: 401 });
  }) as unknown as typeof fetch;
const ANTHROPIC = {
  'api.anthropic.com': {
    data: [
      { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' },
      { id: 'claude-embed-x', display_name: 'not chat' },
    ],
  },
};

test('the generation Worker reports a column for a provider only when the owner’s key is set and lists chat models', async () => {
  assert.deepEqual(await listTestKeyModels(lists(ANTHROPIC), {}), {});
  assert.deepEqual(await listTestKeyModels(lists(ANTHROPIC), { anthropic: SECRET }), {
    anthropic: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    ],
  });
  // a key the provider refuses, or one that lists nothing: no column; the answer carries no key
  assert.deepEqual(await listTestKeyModels(lists({}), { anthropic: SECRET, openai: 'sk-proj-test-000001' }), {});
  assert.deepEqual(
    await listTestKeyModels(lists({ 'api.openai.com': { data: [] } }), { openai: 'sk-proj-test-000001' }),
    {},
  );
  assert.ok(!JSON.stringify(await listTestKeyModels(lists(ANTHROPIC), { anthropic: SECRET })).includes('sk-ant'));
});

test('the business side learns it through a probe that fails closed, and the old probe keeps its exact answer', async () => {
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
      rehearsalTest: {
        anthropic: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }, { id: 'bad id!', name: 'x' }, 'junk'],
        openai: [],
        other: [{ id: 'x', name: 'x' }],
      },
    }),
  });
  assert.deepEqual(answer.rehearsalTest, { anthropic: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }] });
});

test('the library lists a Claude / GPT column with the test key’s models; a column for a model the key does not list is refused', () => {
  const store = new Store(':memory:');
  try {
    const clock = { now: () => 1_800_000_000_000 };
    installRehearsal(store as never);
    installRehearsalErase(store as never);
    const rehearsal = new WebRehearsal(store as never, clock);
    const ids = () => rehearsal.library().models.map((m) => m.id);
    const ref = (byokModel: string | null) => ({ model: 'anthropic' as const, byokModel });
    // No secret: no column at all.
    assert.ok(!ids().includes('anthropic' as never) && !ids().includes('openai' as never));
    assert.equal(modelUsableHere(store as never, 'anthropic', clock.now()), false);
    assert.throws(() => rehearsalDraftRef(store as never, ref('claude-opus-5-5')), /REHEARSAL_MODEL_UNAVAILABLE/);
    // Only Claude's key is set.
    const listed = [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    ];
    Object.assign(store, { rehearsalTestModels: { anthropic: listed } });
    assert.ok(ids().includes('anthropic' as never) && !ids().includes('openai' as never));
    const claude = rehearsal.library().models.find((m) => m.id === 'anthropic')!;
    assert.deepEqual([claude.label, claude.available], ['Claude', true]);
    assert.deepEqual(claude.choices, listed, 'the owner picks from the models the test key lists');
    assert.deepEqual(rehearsalDraftRef(store as never, ref('claude-sonnet-5-5')), {
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      keySource: 'test',
    });
    assert.equal(modelUsableHere(store as never, 'anthropic', clock.now(), 'claude-sonnet-5-5'), true);
    assert.equal(modelUsableHere(store as never, 'anthropic', clock.now(), 'claude-not-listed'), false);
    assert.equal(
      modelUsableHere(store as never, 'anthropic', clock.now(), null),
      false,
      'a stored column is never started',
    );
    assert.throws(() => rehearsalDraftRef(store as never, ref('claude-not-listed')), /REHEARSAL_MODEL_UNAVAILABLE/);
    assert.throws(() => rehearsalDraftRef(store as never, ref(null)), /REHEARSAL_MODEL_UNAVAILABLE/);
    // The secret is removed again: the column goes with it.
    Object.assign(store, { rehearsalTestModels: {} });
    assert.ok(!ids().includes('anthropic' as never));
    // A player-paid model is untouched by all of this.
    assert.ok(ids().includes('deepseek'));
  } finally {
    store.close();
  }
});

test('column keys for a Claude / GPT model name the chosen model and the writer; the existing keys are unchanged', () => {
  assert.equal(rehearsalColumnKey('anthropic', 'v8', false, false, 'claude-opus-5-5'), 'anthropic@claude-opus-5-5-v8');
  assert.equal(rehearsalColumnKey('openai', 'v7', false, false, 'gpt-5.5'), 'openai@gpt-5.5-v7');
  assert.equal(rehearsalColumnKey('deepseek', 'v8'), 'deepseek-v8');
  assert.deepEqual(parseRehearsalColumn('openai@gpt-5.5-v8m'), {
    model: 'openai',
    byokModel: 'gpt-5.5',
    writer: 'v8',
    profile: true,
    memes: true,
  });
  // a model id that itself ends like a writer suffix is not confused with one
  assert.deepEqual(parseRehearsalColumn('anthropic@claude-x-v8-v7'), {
    model: 'anthropic',
    byokModel: 'claude-x-v8',
    writer: 'v7',
    profile: false,
    memes: false,
  });
  assert.equal(rehearsalColumnLabel('anthropic@claude-opus-5-5-v8'), 'Claude claude-opus-5-5·新');
  assert.equal(parseRehearsalColumn('nonsense-v8'), null);
  assert.deepEqual(
    parseRehearsalColumn('anthropic-v8'),
    {
      model: 'anthropic',
      byokModel: null,
      writer: 'v8',
      profile: false,
      memes: false,
    },
    'a run stored before the model was chosen can still be read',
  );
  assert.equal(parseRehearsalColumn('anthropic@bad id-v8'), null);
  assert.equal(parseRehearsalColumn('deepseek@x-v8'), null);
  // The owner-paid columns are exactly the three player models' columns, in the old order.
  assert.deepEqual(
    orderRehearsalColumns([
      'xai-v8m',
      'gemini',
      'deepseek-v8p',
      'xai',
      'deepseek',
      'gemini-v8',
      'deepseek-v8',
      'deepseek-v8m',
    ]),
    ['deepseek', 'deepseek-v8', 'deepseek-v8p', 'deepseek-v8m', 'gemini', 'gemini-v8', 'xai', 'xai-v8m'],
  );
  assert.deepEqual(
    orderRehearsalColumns(['anthropic@b-v8', 'xai', 'junk', 'anthropic@a-v8m', 'deepseek-v8', 'anthropic@a-v7']),
    ['deepseek-v8', 'xai', 'anthropic@a-v7', 'anthropic@a-v8m', 'anthropic@b-v8'],
  );
  assert.ok(isRehearsalModels(['deepseek', 'anthropic@claude-opus-5-5-v8']));
  assert.ok(!isRehearsalModels(['deepseek', 'deepseek']));
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { listByokModels } from '../../../../apps/server/generation/web-byok-probe.ts';
import {
  BYOK_MODELS_MAX,
  byokProvider,
  byokProviders,
  chatModelsOf,
  isChatModel,
} from '../../../../packages/contracts/provider-registry.ts';
import { BYOK_PROVIDER_IDS } from '../../../../packages/contracts/text-route.ts';

/**
 * Listing a player's models: ONE GET to the provider's own model-list endpoint with the player's key, then the written-down
 * filter keeps the chat models. A fake fetch answers; no network, no real key.
 */
const KEY = 'sk-test-ABCDEFGH-secret-1234567890wxyz';

const data = (...ids: string[]) => ({
  object: 'list',
  data: ids.map((id) => ({ id, display_name: id.toUpperCase() })),
});
const gemini = (...models: [string, string[]][]) => ({
  models: models.map(([name, methods]) => ({
    name: `models/${name}`,
    displayName: name.toUpperCase(),
    supportedGenerationMethods: methods,
  })),
});

/**
 * What each provider lists for a key, chat and not chat together, with the ids the providers' public model lists name, and the
 * chat ids the filter must keep (in the provider's order). Gemini lists image and video models with generateContent too.
 */
const CASES: { provider: string; body: unknown; chat: string[] }[] = [
  {
    provider: 'deepseek',
    body: data('deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-embedding-1'),
    chat: ['deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash'],
  },
  {
    provider: 'gemini',
    body: gemini(
      ['gemini-4-carbon', ['generateContent', 'countTokens']],
      ['gemini-4-neon', ['generateContent']],
      ['gemini-helium', ['generateContent']],
      ['gemini-3.8-flash', ['generateContent']],
      ['gemini-3.1-pro-preview', ['generateContent']],
      ['gemini-2.5-flash-lite', ['generateContent']],
      ['gemini-nano-banana-3', ['generateContent']],
      ['gemini-nano-banana-2.1', ['generateContent']],
      ['gemini-3.1-flash-image', ['generateContent']],
      ['gemini-3.1-flash-lite-image', ['generateContent']],
      ['gemini-3-pro-image', ['generateContent']],
      ['gemini-2.5-flash-image', ['generateContent']],
      ['gemini-omni-1.2-flash', ['generateContent']],
      ['gemini-decision-2', ['generateContent']],
      ['gemini-2.5-computer-use-preview-10-2025', ['generateContent']],
      ['gemini-3.8-flash-tts', ['generateContent']],
      ['gemini-3.8-flash-lite-tts', ['generateContent']],
      ['gemini-2.5-flash-preview-tts', ['generateContent']],
      ['gemini-2.5-flash-native-audio-preview-12-2025', ['bidiGenerateContent']],
      ['gemini-live-1', ['bidiGenerateContent']],
      ['gemini-live-duplex-1', ['bidiGenerateContent']],
      ['gemini-4-live-translate', ['bidiGenerateContent']],
      ['gemini-3.8-live', ['bidiGenerateContent']],
      ['gemini-3.5-live-translate-preview', ['bidiGenerateContent']],
      ['gemini-transcribe-1', ['generateContent']],
      ['gemini-3.5-transcribe-live', ['bidiGenerateContent']],
      ['gemini-embedding-2', ['embedContent']],
      ['text-embedding-005', ['embedContent']],
      ['imagen-4.0-generate', ['predict']],
      ['lyria-4', ['generateContent']],
      ['genie-4', ['generateContent']],
      ['veo-3.1', ['predictLongRunning']],
      ['aqa', ['generateAnswer']],
    ),
    chat: [
      'gemini-4-carbon',
      'gemini-4-neon',
      'gemini-helium',
      'gemini-3.8-flash',
      'gemini-3.1-pro-preview',
      'gemini-2.5-flash-lite',
    ],
  },
  {
    provider: 'xai',
    body: data(
      'grok-4.7',
      'grok-4.3',
      'grok-4.20-0309-reasoning',
      'grok-4.20-0309-non-reasoning',
      'grok-imagine-image',
      'grok-imagine-image-2.0',
      'grok-imagine-video',
      'grok-imagine-video-1.5-lite',
      'grok-voice-3.0',
      'grok-voice-2.0',
      'grok-2-image-1212',
      'grok-embedding-1',
    ),
    chat: ['grok-4.7', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning'],
  },
  {
    provider: 'anthropic',
    body: data(
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
      'voyage-3',
      'claude-embed-x',
    ),
    chat: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'],
  },
  {
    provider: 'openai',
    body: data(
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.4-mini',
      'gpt-4.1',
      'gpt-4o-mini',
      'chatgpt-4o-latest',
      'o4-mini',
      'o3',
      'gpt-image-2',
      'gpt-image-2.6-flare',
      'gpt-image-1-mini',
      'chatgpt-image-latest',
      'gpt-audio',
      'gpt-audio-1.5',
      'gpt-4o-audio-preview',
      'gpt-live-1.2',
      'gpt-live-transcribe',
      'gpt-realtime',
      'gpt-realtime-2.1-mini',
      'gpt-realtime-translate',
      'gpt-realtime-whisper',
      'gpt-4o-realtime-preview',
      'gpt-transcribe',
      'gpt-4o-transcribe',
      'gpt-4o-transcribe-diarize',
      'gpt-4o-mini-tts',
      'tts-1-hd',
      'whisper-1',
      'text-embedding-3-large',
      'omni-moderation-latest',
      'dall-e-3',
      'sora-2',
      'gpt-3.5-turbo-instruct',
      'davinci-002',
      'gpt-5.3-codex',
      'gpt-4o-search-preview',
      'computer-use-preview',
      'o3-deep-research',
      'gpt-oss-120b',
    ),
    chat: [
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-5.5',
      'gpt-5.5-pro',
      'gpt-5.4-mini',
      'gpt-4.1',
      'gpt-4o-mini',
      'chatgpt-4o-latest',
      'o4-mini',
      'o3',
    ],
  },
];

test('the registry names every BYOK provider with its own list endpoint and written-down filter', () => {
  assert.deepEqual(
    byokProviders().map((e) => e.id),
    ['deepseek', 'gemini', 'xai', 'anthropic', 'openai'],
  );
  assert.deepEqual(
    CASES.map((c) => c.provider),
    byokProviders().map((e) => e.id),
    'every provider has a case here',
  );
  for (const id of BYOK_PROVIDER_IDS) assert.equal(byokProvider(id)?.wire, 'adapter');
  assert.ok(byokProviders().some((e) => e.wire === 'chat'));
  assert.equal(byokProvider('nope'), undefined);
  assert.equal(byokProvider('__proto__'), undefined);
});

for (const c of CASES)
  test(`${c.provider}: the list keeps the chat models and drops embeddings, image, video, music, audio, voice, moderation, realtime and computer use`, () => {
    assert.deepEqual(
      chatModelsOf(c.provider, c.body).map((m) => m.id),
      c.chat,
    );
    for (const id of c.chat) assert.ok(isChatModel(c.provider, id), id);
  });

test('names come from the provider (a Gemini id loses its models/ prefix); a model without a name shows its id', () => {
  assert.deepEqual(chatModelsOf('gemini', gemini(['gemini-3.8-pro', ['generateContent']])), [
    { id: 'gemini-3.8-pro', name: 'GEMINI-3.8-PRO' },
  ]);
  assert.deepEqual(chatModelsOf('xai', { data: [{ id: 'grok-4.7' }] }), [{ id: 'grok-4.7', name: 'grok-4.7' }]);
});

test('an unreadable list is an empty list, never a guess; duplicates and ids that are not ids are dropped; the list is bounded', () => {
  for (const body of [null, 'x', [], {}, { data: 'x' }, { data: [null, 1, {}] }, { models: [] }])
    assert.deepEqual(chatModelsOf('openai', body), []);
  assert.deepEqual(
    chatModelsOf('xai', data('grok-4.7', 'grok-4.7', 'grok 5', 'grok-<x>')).map((m) => m.id),
    ['grok-4.7'],
  );
  const many = data(...Array.from({ length: BYOK_MODELS_MAX + 50 }, (_, i) => `grok-${i}`));
  assert.equal(chatModelsOf('xai', many).length, BYOK_MODELS_MAX);
  assert.deepEqual(chatModelsOf('unknown-provider', data('grok-4.7')), []);
});

type Seen = { url: string; headers: Record<string, string>; method: string; redirect: string | undefined };
const fetcherFor = (provider: string, status = 200) => {
  const seen: Seen[] = [];
  const body = CASES.find((c) => c.provider === provider)!.body;
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({
      url,
      method: String(init.method),
      redirect: init.redirect,
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
    });
    return status === 200 ? Response.json(body) : new Response(`{"error":"bad ${KEY}"}`, { status });
  }) as unknown as typeof fetch;
  return { fetcher, seen };
};

for (const c of CASES)
  test(`${c.provider}: one GET to the provider's own list endpoint, the key in a header only, nothing else sent`, async () => {
    const { fetcher, seen } = fetcherFor(c.provider);
    const result = await listByokModels(fetcher, { provider: c.provider, key: KEY });
    assert.ok(result.ok);
    assert.deepEqual(result.ok && result.models.map((m) => m.id), c.chat);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.method, 'GET');
    assert.equal(seen[0]!.redirect, 'manual', 'a redirect is never followed with the key');
    assert.equal(seen[0]!.url, byokProvider(c.provider)!.list.url);
    assert.ok(!seen[0]!.url.includes(KEY), 'the key is never in the URL');
    const sent = Object.values(seen[0]!.headers).join('|');
    assert.ok(sent.includes(KEY), 'the key is in a request header');
    assert.equal(
      Object.keys(seen[0]!.headers).some((h) => /^(x-api-key|x-goog-api-key|authorization)$/i.test(h)),
      true,
    );
  });

test('a key the provider refuses is a plain failure code, never the provider text; a bad key shape sends nothing', async () => {
  for (const [status, tail] of [
    [401, 'AUTH_FAILED'],
    [429, 'RATE_LIMITED'],
  ] as const)
    for (const c of CASES) {
      const { fetcher, seen } = fetcherFor(c.provider, status);
      const result = await listByokModels(fetcher, { provider: c.provider, key: KEY });
      assert.ok(!result.ok);
      assert.match(!result.ok ? result.code : '', new RegExp(`^[A-Z]+_${tail}$`));
      assert.ok(!JSON.stringify(result).includes(KEY));
      assert.equal(seen.length, 1);
    }
  const { fetcher, seen } = fetcherFor('xai');
  for (const key of ['short', 'has space inside', 'bad\nkey']) {
    const result = await listByokModels(fetcher, { provider: 'xai', key });
    assert.deepEqual(result, { ok: false, code: 'BYOK_PROBE_INVALID' });
  }
  assert.deepEqual(await listByokModels(fetcher, { provider: 'nope', key: KEY }), {
    ok: false,
    code: 'BYOK_PROBE_INVALID',
  });
  assert.equal(seen.length, 0, 'nothing was sent');
});

test('a network failure or a timeout says nothing about the key: unreachable, not 不可用', async () => {
  const down = (async () => {
    throw new Error(`connect failed for ${KEY}`);
  }) as unknown as typeof fetch;
  const result = await listByokModels(down, { provider: 'openai', key: KEY });
  assert.deepEqual(result, { ok: false, code: 'BYOK_PROBE_UNREACHABLE' });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await listByokModels(down, { provider: 'openai', key: KEY }, aborted.signal), {
    ok: false,
    code: 'BYOK_PROBE_UNREACHABLE',
  });
});

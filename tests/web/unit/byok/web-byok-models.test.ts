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

/** What each provider lists for a key, chat and not chat together, and the chat ids the filter must keep. */
const CASES: { provider: string; body: unknown; chat: string[] }[] = [
  {
    provider: 'deepseek',
    body: data('deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash', 'deepseek-embedding-1'),
    chat: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v4-flash'],
  },
  {
    provider: 'gemini',
    body: gemini(
      ['gemini-3.8-pro', ['generateContent', 'countTokens']],
      ['gemini-3.8-flash', ['generateContent']],
      ['text-embedding-005', ['embedContent']],
      ['imagen-4.0-generate', ['predict']],
      ['gemini-3.8-flash-image', ['generateContent']],
      ['gemini-3.8-flash-preview-tts', ['generateContent']],
      ['gemini-live-3.8-flash', ['bidiGenerateContent']],
      ['aqa', ['generateAnswer']],
      ['veo-3.1', ['predictLongRunning']],
    ),
    chat: ['gemini-3.8-pro', 'gemini-3.8-flash'],
  },
  {
    provider: 'xai',
    body: data(
      'grok-4.7',
      'grok-4.7-mini',
      'grok-3-fast',
      'grok-2-image-1212',
      'grok-imagine-video',
      'grok-voice-realtime',
      'grok-embedding-1',
    ),
    chat: ['grok-4.7', 'grok-4.7-mini', 'grok-3-fast'],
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
      'gpt-5.5',
      'gpt-5.5-mini',
      'chatgpt-4o-latest',
      'o4-mini',
      'gpt-3.5-turbo-instruct',
      'davinci-002',
      'text-embedding-3-large',
      'dall-e-3',
      'gpt-image-1',
      'whisper-1',
      'tts-1-hd',
      'gpt-4o-transcribe',
      'gpt-4o-audio-preview',
      'gpt-4o-realtime-preview',
      'gpt-realtime',
      'omni-moderation-latest',
      'text-moderation-stable',
      'gpt-5-codex',
      'gpt-4o-search-preview',
      'computer-use-preview',
      'sora-2',
      'gpt-oss-120b',
    ),
    chat: ['gpt-5.5', 'gpt-5.5-mini', 'chatgpt-4o-latest', 'o4-mini'],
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
  test(`${c.provider}: the list keeps the chat models and drops embeddings, image, audio, moderation and realtime`, () => {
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

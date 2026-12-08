import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../../../apps/server/platform/store.ts';
import { installWebByok } from '../../../apps/server/byok/web-byok-schema.ts';
import { WebByok, type ByokProbe } from '../../../apps/server/byok/web-byok.ts';
import { DeepSeekTextGenerator } from '../../../apps/server/generation/deepseek.ts';
import { probeByokKey } from '../../../apps/server/generation/web-byok-probe.ts';
import { BYOK_PROVIDER_IDS } from '../../../packages/contracts/text-route.ts';
import {
  byokProvider,
  byokProviders,
  checkModelFor,
  parseCheckModels,
} from '../../../packages/contracts/provider-registry.ts';

/**
 * Part 63 x Part 64: ONE key mechanism. Claude and GPT are registry entries with the adapter wire; their models are the
 * configured ids, their check model is the configured review id, and a player's key reaches their adapter as the same ByokCall
 * every other provider uses.
 */
const CONFIGURED = { anthropic: { fast: 'claude-fast-x', strong: 'claude-strong-x', review: 'claude-check-x' } };
const KEY = 'sk-ant-test-ABCDEFGH-secret-1234567890wxyz';
const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);

test('63/64 registry: the adapter providers are the ones Part 64 lists; the check model is the configured review id', () => {
  for (const id of BYOK_PROVIDER_IDS) assert.equal(byokProvider(id)?.wire, 'adapter');
  assert.ok(byokProviders().some((e) => e.wire === 'chat'));
  assert.equal(checkModelFor('anthropic', {}, {}), undefined, 'not configured: no check model');
  assert.equal(checkModelFor('anthropic', {}, CONFIGURED), 'claude-check-x');
  assert.equal(checkModelFor('deepseek', {}, CONFIGURED), byokProvider('deepseek') && 'deepseek-v4-pro');
  // BYOK_CHECK_MODELS names chat providers only: an adapter's check model is never an override
  assert.deepEqual(parseCheckModels('anthropic=x-model,deepseek=ds-x'), { deepseek: 'ds-x' });
});

test('63/64 key screen: an adapter provider is offered only when configured; its models are the configured ids; the test is on the review id', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.db.exec(`CREATE TABLE web_principals(id TEXT PRIMARY KEY, world_id TEXT NOT NULL);
    CREATE TABLE web_player_logins(principal_id TEXT PRIMARY KEY);
    CREATE TABLE web_provider_spending(provider TEXT PRIMARY KEY,currency TEXT NOT NULL,limit_micros INTEGER NOT NULL,held_micros INTEGER NOT NULL DEFAULT 0,spent_micros INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE web_provider_prices(id TEXT PRIMARY KEY,provider TEXT,model TEXT,phase TEXT,currency TEXT,unit TEXT,upper_micros_per_unit INTEGER,valid_from INTEGER,valid_until INTEGER,version INTEGER);
    CREATE TABLE web_external_budgets(provider TEXT,stage TEXT,phase TEXT,capacity INTEGER,PRIMARY KEY(provider,stage,phase));`);
  store.run("INSERT INTO web_principals VALUES ('p1','w1')");
  store.run("INSERT INTO web_player_logins VALUES ('p1')");
  installWebByok(store, NOW, 2);
  let configured: Record<string, { fast: string; strong: string; review: string }> = {};
  const jobs: { provider: string; checkModel: string }[] = [];
  const probe: ByokProbe = async (job) => {
    jobs.push({ provider: job.provider, checkModel: job.checkModel });
    return { ok: true, models: [] };
  };
  const byok = new WebByok(store, { now: () => NOW }, Buffer.alloc(32, 7), {
    enabled: true,
    probe,
    adapterModels: () => configured,
  });
  const p1 = { principalId: 'p1', worldId: 'w1' };
  assert.ok(!byok.state(p1)!.providers.some((e) => e.id === 'anthropic'), 'unconfigured: not offered');
  const refused = await byok.save(p1, { requestId: 'req-00000001', provider: 'anthropic', key: KEY });
  assert.ok(!refused.ok, 'unconfigured: cannot be saved, nothing is sent');
  assert.equal(jobs.length, 0);
  configured = CONFIGURED;
  assert.ok(byok.state(p1)!.providers.some((e) => e.id === 'anthropic'));
  const saved = await byok.save(p1, { requestId: 'req-00000002', provider: 'anthropic', key: KEY });
  assert.ok(saved.ok);
  assert.deepEqual(jobs, [{ provider: 'anthropic', checkModel: 'claude-check-x' }]);
  assert.deepEqual(saved.ok && saved.key.models, ['claude-fast-x', 'claude-strong-x', 'claude-check-x']);
});

test('63/64 test call: ONE smallest request through the adapter on a configured id; a stray id or no configuration sends nothing', async () => {
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    return Response.json({ type: 'message', content: [{ type: 'text', text: 'h' }], usage: {} });
  }) as unknown as typeof fetch;
  const ok = await probeByokKey(
    fetcher,
    { provider: 'anthropic', key: KEY, checkModel: 'claude-check-x' },
    undefined,
    CONFIGURED,
  );
  assert.deepEqual(ok, { ok: true, models: [] });
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.url, /^https:\/\/api\.anthropic\.com\//);
  assert.equal(seen[0]!.headers['x-api-key'], KEY);
  assert.ok(!seen[0]!.body.includes(KEY), 'the key is a header only');
  assert.ok(JSON.parse(seen[0]!.body).max_tokens <= 16);
  for (const [job, adapters] of [
    [{ provider: 'anthropic', key: KEY, checkModel: 'not-configured' }, CONFIGURED],
    [{ provider: 'anthropic', key: KEY, checkModel: 'claude-check-x' }, {}],
  ] as const)
    assert.deepEqual(await probeByokKey(fetcher, job, undefined, adapters), { ok: false, code: 'BYOK_PROBE_INVALID' });
  assert.equal(seen.length, 1, 'nothing more was sent');
  const denied = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
  const bad = await probeByokKey(
    denied,
    { provider: 'anthropic', key: KEY, checkModel: 'claude-check-x' },
    undefined,
    CONFIGURED,
  );
  assert.deepEqual(bad, { ok: false, code: 'ANTHROPIC_AUTH_FAILED' });
});

test('63/64 one mechanism: a ByokCall names one provider and one model per stage, and an adapter provider only a configured id', async () => {
  const generator = new DeepSeekTextGenerator({
    apiKey: 'owner-deepseek-key',
    fetch: (async () => {
      throw new Error('nothing may be sent');
    }) as unknown as typeof fetch,
    byokModels: CONFIGURED,
  });
  const run = (
    route: Parameters<DeepSeekTextGenerator['generateAcceptedStages']>[4],
    byok = { provider: 'anthropic' as const, key: KEY },
  ) =>
    generator.generateAcceptedStages({} as never, new AbortController().signal, async () => {}, undefined, route, byok);
  const one = (provider: 'anthropic' | 'deepseek' | 'openai', model: string) => [{ provider, model }];
  for (const route of [
    { draft: one('anthropic', 'stray-model'), review: one('anthropic', 'claude-check-x') },
    { draft: one('anthropic', 'claude-fast-x'), review: one('deepseek', 'deepseek-v4-pro') },
    { draft: one('openai', 'claude-fast-x'), review: one('openai', 'claude-check-x') },
    {
      draft: [...one('anthropic', 'claude-fast-x'), ...one('deepseek', 'deepseek-v4-pro')],
      review: one('anthropic', 'claude-check-x'),
    },
  ])
    await assert.rejects(
      () => run(route),
      (error: unknown) => (error as { code?: string }).code === 'TEXT_ROUTE_INVALID',
    );
  // a provider that is not in the registry cannot carry a key at all
  await assert.rejects(
    () =>
      run(
        { draft: one('deepseek', 'x-model'), review: one('deepseek', 'x-model') },
        { provider: 'nope' as never, key: KEY },
      ),
    (error: unknown) => (error as { code?: string }).code === 'TEXT_ROUTE_INVALID',
  );
});

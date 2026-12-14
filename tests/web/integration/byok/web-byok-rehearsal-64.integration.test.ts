import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { localRuntime } from '../../../cloudflare/runtime.ts';

/**
 * On the Cloudflare path (workerd): with the owner's Claude test key set on the generation Worker, a Claude column appears in the
 * library with the models that key lists; the owner picks a model for each column and it runs through the real business ->
 * generation route on that key and that model, with nothing held from or spent on any provider budget; the key travels in a header
 * only. GPT has no test key here, so it has no column and cannot be started.
 */
function setup(t: test.TestContext) {
  const f = localRuntime(
    t,
    'tests/web/fixtures/cloudflare-rehearsal-64-worker.ts',
    { STATE: 'WebHTTPFixture', PREVIEW_BUDGET: 'PreviewBudgetFixture' },
    ['MEDIA'],
    [
      {
        binding: 'GENERATION',
        entry: 'tests/web/fixtures/cloudflare-generation-64-worker.ts',
        entrypoint: 'SyntheticWebGenerationService',
      },
    ],
    ['enable_request_signal'],
  );
  const origin = 'https://fixture.invalid',
    base = '/api/web/provider/admin';
  let cookie = '',
    csrf = '';
  const call = async (path: string, body: unknown, status = 200) => {
    const response = await f.request(origin + path, {
      headers: {
        'x-fixture-host': 'fixture.invalid',
        origin,
        cookie,
        'content-type': 'application/json',
        'x-csrf-token': csrf,
      },
      method: 'POST',
      body: JSON.stringify(body),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    if (response.headers.get('set-cookie')) cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    const result = JSON.parse(text);
    if (result.csrf) csrf = result.csrf;
    return result;
  };
  const stats = () => f.call<any>('/fixture/rehearsal/stats');
  /** Waits by reading the fixture's own route: it never goes through the HTTP transport, so it cannot wake the executor. */
  const until = async (predicate: (s: any) => boolean, seconds = 90) => {
    const end = Date.now() + seconds * 1000;
    while (true) {
      const s = await stats();
      if (predicate(s)) return s;
      assert.ok(Date.now() < end, JSON.stringify(s.units.slice(0, 8)));
      await sleep(500);
    }
  };
  const start = async (models: string[]) => {
    const detail = await call(`${base}/characters/wei-guagua/detail`, {});
    const profile = detail.published.profile;
    profile.template.version++;
    profile.template.persona += `（多轮预演 ${randomUUID().slice(0, 4)}）`;
    const saved = await call(`${base}/characters/wei-guagua/save`, {
      expectedRevision: detail.draft?.revision ?? null,
      profile,
    });
    const input = {
      characterId: 'wei-guagua',
      draftRevision: saved.revision,
      profileHash: saved.contentHash,
      source: { kind: 'set', set: 'chat' },
      models,
      withCast: false,
    };
    const estimate = await call(`${base}/rehearsal/estimate`, input);
    return call(`${base}/rehearsal/start`, {
      ...input,
      requestId: randomUUID(),
      acknowledgeMicros: estimate.totalMicros,
    });
  };
  const login = async () => {
    await f.call('/fixture/assets');
    const grant = await f.call<{ token: string }>('/fixture/grant');
    await call(`${base}/login`, { token: grant.token });
  };
  return { f, call, stats, until, start, login, base };
}

test('with the owner’s Claude test key: the column appears, runs on that key, and touches no provider budget; GPT has no column', async (t) => {
  const { call, stats, until, start, login, base } = setup(t);
  await login();
  const library = await call(`${base}/rehearsal/library`, {});
  const ids = library.models.map((m: any) => m.id);
  assert.ok(ids.includes('anthropic'), JSON.stringify(ids));
  assert.ok(!ids.includes('openai'), 'no test key for GPT: no column');
  const claude = library.models.find((m: any) => m.id === 'anthropic');
  assert.equal(claude.label, 'Claude');
  assert.deepEqual(
    claude.choices.map((c: any) => c.id),
    ['claude-fast-x', 'claude-pick-y'],
    'the owner picks from the models the test key lists',
  );
  // GPT cannot be started without its key, nor a Claude model the key does not list.
  await assert.rejects(() => start(['openai@gpt-x-v7']), /REHEARSAL_MODEL_UNAVAILABLE/);
  await assert.rejects(() => start(['anthropic@claude-not-listed-v7']), /REHEARSAL_MODEL_UNAVAILABLE/);
  await assert.rejects(() => start(['anthropic']), /REHEARSAL_MODEL_UNAVAILABLE/);
  const before = (await stats()).spending.map((r: any) => [r.provider, r.spent_micros]);
  await start(['anthropic@claude-fast-x-v7', 'anthropic@claude-pick-y-v8']);
  const finished = await until(
    (s) =>
      s.units.length > 0 && s.units.every((u: any) => ['done', 'failed', 'skipped', 'unconfirmed'].includes(u.status)),
    150,
  );
  for (const column of ['anthropic@claude-fast-x-v7', 'anthropic@claude-pick-y-v8']) {
    const cells = finished.units.filter((u: any) => u.kind === 'cell' && u.model_key === column);
    assert.ok(cells.length > 0, column);
    assert.ok(
      cells.every((u: any) => u.status === 'done' && u.error_code === null),
      `${column}: ${JSON.stringify(cells.map((u: any) => [u.status, u.error_code]))}`,
    );
  }
  const sent: string[] = finished.calls.filter((c: string) => c.startsWith('anthropic:'));
  assert.ok(
    sent.some((c) => c.endsWith(':submit_dialogue_draft:key-ok:clean')),
    'Claude 旧 draft (tool)',
  );
  assert.ok(
    sent.some((c) => c.endsWith(':plain:key-ok:clean')),
    'Claude 新 plain draft',
  );
  assert.ok(
    sent.every((c) => (c.includes(':claude-fast-x:') || c.includes(':claude-pick-y:')) && c.endsWith(':key-ok:clean')),
    sent.join('\n'),
  );
  assert.ok(
    sent.some((c) => c.includes(':claude-fast-x:')) && sent.some((c) => c.includes(':claude-pick-y:')),
    'each column wrote with the model chosen for it',
  );
  assert.ok(
    finished.calls.some((c: string) => c.startsWith('deepseek:')),
    'the house reviewer still reviews',
  );
  // Nothing was ever held or spent on a Claude budget; no budget row exists for it; every hold is back.
  assert.ok(!finished.spending.some((r: any) => r.provider === 'anthropic'));
  assert.ok(
    finished.spending.every((r: any) => r.held_micros === 0),
    JSON.stringify(finished.spending),
  );
  const after = new Map(finished.spending.map((r: any) => [r.provider, r.spent_micros]));
  for (const [provider, spent] of before) assert.ok((after.get(provider) as number) >= (spent as number));
});

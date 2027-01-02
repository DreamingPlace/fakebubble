import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderApi, ProviderApiError } from '../../../src/services/provider-api.ts';
import { isRetryable } from '../../../src/features/prototype/session-gate.ts';
import { syntheticProviderBootstrap } from '../../../../../packages/contracts/web-provider.ts';
import type { WebProviderOperation } from '../../../../../packages/contracts/web-provider.ts';

test('provider UNKNOWN stops polling without retrying or claiming a refunded trial', async () => {
  let gets = 0,
    waits = 0;
  const initial = { operationId: 'op', requestId: 'r', conversationId: 'c', status: 'queued' } as WebProviderOperation;
  const api = new ProviderApi(async (_url, init) => {
    assert.equal(init?.method, undefined);
    gets++;
    return Response.json({ ...initial, status: 'unknown', canRetry: false });
  });
  const result = await api.waitForOperation(initial, async () => {
    waits++;
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.canRetry, false);
  assert.equal(gets, 1);
  assert.equal(waits, 1);
  assert.equal(
    await api.waitForOperation(result, async () => {
      waits++;
    }),
    result,
  );
  assert.equal(gets, 1);
  assert.equal(waits, 1);
});

test('provider api keeps CSRF in memory, maps errors and recovers an uncertain send by requestId', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const replies: Response[] = [];
  const api = new ProviderApi(async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return replies.shift()!;
  });
  replies.push(Response.json({ ...syntheticProviderBootstrap(), csrf: 'csrf-1' }));
  const view = await api.bootstrap();
  assert.equal(view.csrf, 'csrf-1');
  assert.equal(calls[0]!.url, '/api/web/provider/bootstrap');
  assert.equal(calls[0]!.init.credentials, 'same-origin');

  replies.push(
    Response.json({ error: { code: 'TRIAL_CHARACTER_LOCKED', requestId: null, retryAfterMs: null } }, { status: 403 }),
  );
  await assert.rejects(
    api.submit({ requestId: 'r1', characterId: 'jojo', text: '你好', delivery: 'voice' }),
    (error: unknown) =>
      error instanceof ProviderApiError && error.status === 403 && error.code === 'TRIAL_CHARACTER_LOCKED',
  );
  assert.equal((calls[1]!.init.headers as Record<string, string>)['X-CSRF-Token'], 'csrf-1');
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { requestId: 'r1', text: '你好', delivery: 'voice' });

  replies.push(Response.json({ operationId: 'op', requestId: 'r1', conversationId: 'c', status: 'queued' }));
  assert.equal((await api.byRequest('r1')).operationId, 'op');
  assert.equal(calls[2]!.url, '/api/web/provider/operations/by-request/r1');

  replies.push(
    Response.json({ entitlement: { kind: 'unlimited', expiresAt: null }, duplicate: false }, { status: 201 }),
  );
  assert.deepEqual(await api.redeemInvite({ requestId: 'r2', code: 'CODE' }), {
    entitlement: { kind: 'unlimited', expiresAt: null },
    duplicate: false,
  });
  replies.push(Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 }));
  await assert.rejects(api.operation('missing'));
  assert.equal((calls[4]!.init.headers as Record<string, string>)['X-CSRF-Token'], undefined, 'GET carries no CSRF');
  replies.push(new Response('not json', { status: 502 }));
  await assert.rejects(
    api.bootstrap(),
    (error: unknown) => error instanceof ProviderApiError && error.code === 'PROTOCOL_INVALID',
  );
});

test('a redemption answer must be exactly an entitlement and a duplicate flag; anything else is a protocol failure', async () => {
  const replies: Response[] = [];
  const api = new ProviderApi(async () => replies.shift()!);
  for (const value of [
    { grantId: 'g', principalId: 'p', expiresAt: null, csrf: 'c', duplicate: false },
    { entitlement: { kind: 'unlimited', expiresAt: null } },
    { duplicate: false },
  ]) {
    replies.push(Response.json(value));
    await assert.rejects(
      api.redeemInvite({ code: 'A'.repeat(43), requestId: 'same' }),
      (error: unknown) => error instanceof ProviderApiError && error.code === 'PROTOCOL_INVALID',
    );
  }
});

/** Takes a request and never answers it; with `body` the headers come and the body never does. Only the request's own signal ends it. */
const silent = (signal: AbortSignal | null | undefined, body = false) => {
  const ended = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason)));
  ended.catch(() => {});
  return body ? Promise.resolve({ ok: true, status: 200, json: () => ended } as unknown as Response) : ended;
};
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

test('the reads a session starts with give up after 15 s without an answer; the failure is one the sheet offers 重试 for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const refused = () => Response.json({ error: { code: 'TURNSTILE_REQUIRED' } }, { status: 403 });
  const cases: [string, (api: ProviderApi) => Promise<unknown>, (init: RequestInit) => Promise<Response>][] = [
    ['bootstrap', (api) => api.bootstrap(), (init) => silent(init.signal)],
    ['bootstrap, the body never comes', (api) => api.bootstrap(), (init) => silent(init.signal, true)],
    [
      'bootstrap with token',
      (api) => api.bootstrap(),
      async (init) => ((init.headers as Record<string, string>)['X-Turnstile-Token'] ? silent(init.signal) : refused()),
    ],
    ['account', (api) => api.account(), (init) => silent(init.signal)],
    ['account, the body never comes', (api) => api.account(), (init) => silent(init.signal, true)],
  ];
  for (const [name, read, answer] of cases) {
    const api = new ProviderApi((_url, init) => answer(init!));
    api.setHumanCheck(async () => 'token');
    void api.primeHuman('site-key');
    const failures: unknown[] = [];
    void read(api).catch((error: unknown) => failures.push(error));
    await settled();
    t.mock.timers.tick(14_999);
    await settled();
    assert.equal(failures.length, 0, `${name}: still waiting just before 15 s`);
    t.mock.timers.tick(1);
    await settled();
    const [failure] = failures;
    assert.ok(failure instanceof ProviderApiError, name);
    assert.deepEqual([failure.status, failure.code], [0, 'READ_TIMED_OUT'], name);
    assert.equal(isRetryable(failure), true, name);
  }
});

test('no other request gets a time limit, and an answer in time ends the limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = new Map<string, AbortSignal | null | undefined>();
  const api = new ProviderApi(async (url, init) => {
    const path = String(url).replace('/api/web/provider', '');
    signals.set(path, init?.signal);
    return Response.json(path === '/bootstrap' ? syntheticProviderBootstrap() : {});
  });
  await api.bootstrap();
  t.mock.timers.tick(60_000);
  assert.equal(signals.get('/bootstrap')?.aborted, false, 'the limit ended with the answer');
  await api.history({ characterId: 'jojo', conversationId: 'c', before: null }).catch(() => {});
  await api.operation('op').catch(() => {});
  await api.submit({ requestId: 'r', characterId: 'jojo', text: '你好', delivery: 'voice' }).catch(() => {});
  await api.logout().catch(() => {});
  signals.delete('/bootstrap');
  assert.equal(signals.size, 4);
  for (const [path, signal] of signals) assert.equal(signal, undefined, path);
});

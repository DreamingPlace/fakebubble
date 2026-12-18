import assert from 'node:assert/strict';
import test from 'node:test';
import { DomainError } from '../../../../packages/domain/errors.ts';
import {
  BUDGET_BACKOFF_MAX_MS,
  BUDGET_BREAKER_FAILURES,
  SUMMARY_MAX_AGE_MS,
  WebBudgetGuard,
} from '../../../../apps/server/cloudflare/web-budget-guard.ts';

/** never a busy retry of a budget RPC (per-key backoff + a breaker), and one cached summary for the readers that allow it. */
function fixture(fail: () => unknown = () => null) {
  let now = 1_000_000;
  const calls: string[] = [];
  const events: Record<string, unknown>[] = [];
  const result = async <T>(name: string, value: T) => {
    calls.push(name);
    const error = fail();
    if (error) throw error;
    return value;
  };
  const inner = {
    summary: () => result('summary', { providers: [] } as never),
    read: (id: string) => result(`read:${id}`, null as never),
    reserve: (id: string) => result(`reserve:${id}`, null as never),
    settle: (id: string) => result(`settle:${id}`, null as never),
    topUp: (requestId: string) => result(`topUp:${requestId}`, null as never),
  };
  const guard = new WebBudgetGuard(inner as never, { now: () => now } as never, (event) => events.push(event));
  return {
    guard,
    calls,
    events,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const down = () => new Error('Network connection lost.');

test('a failed call is not made again before its backoff (1 s doubling, at most 5 min): WEB_BUDGET_BACKOFF, no RPC', async () => {
  let failing = true;
  const f = fixture(() => (failing ? new DomainError('WEB_SHARED_BUDGET_CONFLICT') : null));
  await assert.rejects(f.guard.settle('a', 'fp', 1, {}), /WEB_SHARED_BUDGET_CONFLICT/);
  await assert.rejects(f.guard.settle('a', 'fp', 1, {}), /WEB_BUDGET_BACKOFF/);
  assert.equal(f.calls.length, 1, 'the second call made no RPC');
  f.advance(1_000);
  await assert.rejects(f.guard.read('a', 'fp'), /WEB_SHARED_BUDGET_CONFLICT/);
  assert.equal(f.guard.retryAt('call:a') - 1_000_000 - 1_000, 2_000, 'doubled');
  // the backoff is per key: another reservation is not held back
  failing = false;
  await f.guard.settle('b', 'fp', 1, {});
  for (let i = 0; i < 20; i++) {
    f.advance(BUDGET_BACKOFF_MAX_MS);
    failing = true;
    await f.guard.settle('a', 'fp', 1, {}).catch(() => {});
  }
  assert.ok(
    f.guard.retryAt('call:a') - 1_000_000 <= 21 * BUDGET_BACKOFF_MAX_MS + BUDGET_BACKOFF_MAX_MS,
    'capped at 5 min',
  );
  failing = false;
  f.advance(BUDGET_BACKOFF_MAX_MS);
  await f.guard.settle('a', 'fp', 1, {});
  assert.equal(f.guard.retryAt('call:a'), 0, 'a success clears it');
});

test('the breaker opens after N consecutive failures of the Worker, refuses at once, logs ONE event with no id', async () => {
  let failing = true;
  const f = fixture(() => (failing ? down() : null));
  for (let i = 0; i < BUDGET_BREAKER_FAILURES; i++) await f.guard.read(`r${i}`, 'fp').catch(() => {});
  assert.equal(f.events.length, 1);
  assert.deepEqual(Object.keys(f.events[0]!).sort(), ['coolDownMs', 'event', 'failures']);
  assert.equal(f.events[0]!.event, 'web_budget_breaker_open');
  const before = f.calls.length;
  for (let i = 0; i < 50; i++) await assert.rejects(f.guard.read(`x${i}`, 'fp'), /WEB_BUDGET_UNAVAILABLE/);
  assert.equal(f.calls.length, before, 'no RPC while open (no busy loop)');
  assert.ok(f.guard.blockedUntil > 0);
  f.advance(30_000);
  failing = false;
  await f.guard.read('after', 'fp');
  assert.equal(f.guard.blockedUntil, 0);
});

test('a reserve held back by the guard (WEB_BUDGET_BACKOFF, WEB_BUDGET_UNAVAILABLE) sends no RPC; a reserve that timed out did send one', async () => {
  // Per-key backoff: the first reserve of a key reached the Worker and failed; the next one for the same key is refused without an RPC.
  const backoff = fixture(() => new DomainError('WEB_SHARED_BUDGET_CONFLICT'));
  await assert.rejects(backoff.guard.reserve('a', 'deepseek', 'fp', 1), /WEB_SHARED_BUDGET_CONFLICT/);
  assert.deepEqual(backoff.calls, ['reserve:a']);
  await assert.rejects(backoff.guard.reserve('a', 'deepseek', 'fp', 1), /WEB_BUDGET_BACKOFF/);
  assert.deepEqual(backoff.calls, ['reserve:a'], 'WEB_BUDGET_BACKOFF: the inner reserve was not called again');

  // Open breaker: a reserve of a key never seen before is refused without an RPC.
  let failing = true;
  const open = fixture(() => (failing ? down() : null));
  for (let i = 0; i < BUDGET_BREAKER_FAILURES; i++) await open.guard.read(`r${i}`, 'fp').catch(() => {});
  const before = [...open.calls];
  await assert.rejects(open.guard.reserve('fresh', 'deepseek', 'fp', 1), /WEB_BUDGET_UNAVAILABLE/);
  assert.deepEqual(open.calls, before, 'WEB_BUDGET_UNAVAILABLE: no inner reserve was called');
  assert.equal(
    open.calls.some((name) => name === 'reserve:fresh'),
    false,
  );

  // A timeout is not one of these: the RPC was sent (it may have arrived), and the error is the transport's own.
  const timeout = fixture(() => new Error('budget rpc timed out'));
  await assert.rejects(timeout.guard.reserve('t', 'deepseek', 'fp', 1), /budget rpc timed out/);
  assert.deepEqual(timeout.calls, ['reserve:t'], 'the inner reserve was called');
});

test('a refusal the budget answered (EXHAUSTED, CONFLICT) never opens the breaker: the Worker is up', async () => {
  const f = fixture(() => new DomainError('WEB_SHARED_BUDGET_EXHAUSTED'));
  for (let i = 0; i < 20; i++) await f.guard.reserve(`r${i}`, 'deepseek', 'fp', 1).catch(() => {});
  assert.equal(f.events.length, 0);
  assert.equal(f.calls.length, 20);
});

test('the cached summary is at most 60 s old, concurrent readers share one RPC, a top-up drops it', async () => {
  const f = fixture();
  await Promise.all([f.guard.cachedSummary(), f.guard.cachedSummary(), f.guard.cachedSummary()]);
  assert.equal(f.calls.filter((c) => c === 'summary').length, 1);
  f.advance(SUMMARY_MAX_AGE_MS - 1);
  await f.guard.cachedSummary();
  assert.equal(f.calls.filter((c) => c === 'summary').length, 1);
  f.advance(1);
  await f.guard.cachedSummary();
  assert.equal(f.calls.filter((c) => c === 'summary').length, 2);
  await f.guard.topUp('req', 'deepseek', 1);
  await f.guard.cachedSummary();
  assert.equal(f.calls.filter((c) => c === 'summary').length, 3);
});

test('a failing minute polled by a page costs at most a handful of summary RPCs (was one per poll)', async () => {
  const f = fixture(() => down());
  for (let s = 0; s < 60; s++) {
    await f.guard.cachedSummary().catch(() => {});
    f.advance(1_000);
  }
  assert.ok(f.calls.length <= 8, `${f.calls.length} RPCs in a failing minute`);
});

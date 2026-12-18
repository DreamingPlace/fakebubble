import test from 'node:test';
import assert from 'node:assert/strict';
import { topology54, type Topology54 } from '../../fixtures/topology-54.ts';
import type { CloudBudgetAuthorization } from '../../../../apps/server/budget/web-provider-budget-contract.ts';

/**
 * The owner console's 预算充值 as the business Worker makes it: WebBudgetGuard over `env.BUDGET`, a service binding to the real
 * budget Worker entry (an RPC stub, where every property name resolves to a remote method), on a real workerd graph.
 */
const ENTRIES = { business: 'tests/web/fixtures/cloudflare-budget-guard-worker.ts' };
const PROVIDERS = ['deepseek', 'fish'] as const;
type Row = { provider: string; allowanceMicros: number | null; spentMicros: number; heldMicros: number };
type Answer<T> = { value: T } | { error: string };

const capped = (target: Topology54['budgetTarget']): CloudBudgetAuthorization[] =>
  PROVIDERS.map((provider) => ({
    ...target,
    version: 1 as const,
    id: `grant-${provider}`,
    provider,
    micros: 3_000_000,
    priorSpentMicros: 0,
    priorHeldMicros: 0,
    createdAt: 1,
  }));
const unlimited = (target: Topology54['budgetTarget']): CloudBudgetAuthorization[] =>
  PROVIDERS.map((provider) => ({
    ...target,
    version: 2 as const,
    id: `production-${provider}`,
    provider,
    purpose: 'production' as const,
    limit: 'unlimited' as const,
    createdAt: 1,
  }));

async function start(t: test.TestContext, grants: (target: Topology54['budgetTarget']) => CloudBudgetAuthorization[]) {
  const f = await topology54(t, undefined, {}, ENTRIES);
  await f.call({ action: 'budget-initialize', body: grants(f.budgetTarget) });
  return {
    summary: () => f.business('/budget/summary') as Promise<Answer<Row[]>>,
    topUp: (requestId: string, provider: string, micros: number) =>
      f.business('/budget/topup', { requestId, provider, micros }) as Promise<Answer<Record<string, unknown>>>,
  };
}
const allowances = async (budget: Awaited<ReturnType<typeof start>>) => {
  const answer = await budget.summary();
  assert.ok('value' in answer, JSON.stringify(answer));
  return answer.value.map((row) => [row.provider, row.allowanceMicros]);
};

test('a top-up reaches the budget Worker through the service binding and raises a capped allowance', async (t) => {
  const budget = await start(t, capped);
  // The same binding already serves the other guarded calls: the failure below could only be the top-up call itself.
  assert.deepEqual(await allowances(budget), [
    ['deepseek', 3_000_000],
    ['fish', 3_000_000],
  ]);
  assert.deepEqual(await budget.topUp('guard-topup-1', 'deepseek', 5_000_000), {
    value: {
      provider: 'deepseek',
      addedMicros: 5_000_000,
      allowanceMicros: 8_000_000,
      remainingMicros: 8_000_000,
      duplicate: false,
    },
  });
  assert.deepEqual(await allowances(budget), [
    ['deepseek', 8_000_000],
    ['fish', 3_000_000],
  ]);
});

test('the same request id through the guard tops up once', async (t) => {
  const budget = await start(t, capped);
  const first = await budget.topUp('guard-topup-2', 'fish', 2_000_000);
  assert.ok('value' in first, JSON.stringify(first));
  assert.equal(first.value.duplicate, false);
  const replay = await budget.topUp('guard-topup-2', 'fish', 2_000_000);
  assert.ok('value' in replay, JSON.stringify(replay));
  assert.equal(replay.value.duplicate, true);
  assert.equal(replay.value.allowanceMicros, 5_000_000, 'the replay reports the allowance as it is');
  assert.deepEqual(await allowances(budget), [
    ['deepseek', 3_000_000],
    ['fish', 5_000_000],
  ]);
});

test('an unlimited policy answers WEB_BUDGET_TOPUP_UNLIMITED, which the console maps to BUDGET_UNLIMITED and not to a 503', async (t) => {
  const budget = await start(t, unlimited);
  assert.deepEqual(await budget.topUp('guard-topup-3', 'deepseek', 1_000_000), { error: 'WEB_BUDGET_TOPUP_UNLIMITED' });
  assert.deepEqual(await allowances(budget), [
    ['deepseek', null],
    ['fish', null],
  ]);
});

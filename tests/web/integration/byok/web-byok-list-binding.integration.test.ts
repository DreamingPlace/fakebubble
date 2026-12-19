import test from 'node:test';
import assert from 'node:assert/strict';
import { topology54 } from '../../fixtures/topology-54.ts';
import type { ByokListWire } from '../../../../apps/server/generation/web-byok-probe.ts';

/**
 * The business object's BYOK model listing as production makes it: `application().byok`'s `list` callback over `env.GENERATION`,
 * a service binding to the generation Worker (an RPC stub, where every property name resolves to a remote method), on a real
 * workerd graph.
 */
type Answer = { value: ByokListWire } | { error: string };
const KEY = 'sk-test-ABCDEFGH-secret-1234567890wxyz';
const BAD_KEY = 'sk-test-invalid-key';

async function start(t: test.TestContext) {
  const f = await topology54(t, undefined, {
    PLAYER_SIGNUP_ENABLED: 'true',
    PLAYER_EMAIL_FROM: 'noreply@fixture.invalid',
    BYOK_ENABLED: 'true',
  });
  await f.install();
  return {
    list: (provider: string, key: string) => f.business('/__test/byok-list', { provider, key }) as Promise<Answer>,
  };
}

test('BYOK model listing reaches the generation Worker through the service binding and returns filtered chat models', async (t) => {
  const byok = await start(t);
  assert.deepEqual(await byok.list('deepseek', KEY), {
    value: {
      ok: true,
      models: [
        { id: 'deepseek-chat', name: 'DEEPSEEK-CHAT' },
        { id: 'deepseek-reasoner', name: 'DEEPSEEK-REASONER' },
      ],
    },
  });
});

test('BYOK model listing surfaces provider auth failures and invalid-provider checks across the service binding', async (t) => {
  const byok = await start(t);
  assert.deepEqual(await byok.list('deepseek', BAD_KEY), {
    value: { ok: false, code: 'DEEPSEEK_AUTH_FAILED' },
  });
  assert.deepEqual(await byok.list('unknown-provider', KEY), {
    value: { ok: false, code: 'BYOK_PROBE_INVALID' },
  });
});

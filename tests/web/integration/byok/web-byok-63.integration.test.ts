import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { installWebByok } from '../../../../apps/server/byok/web-byok-schema.ts';
import { WebByok } from '../../../../apps/server/byok/web-byok.ts';
import { modelFixture, NOW, type FetchCall } from '../../fixtures/model-choice.ts';

/**
 * A reply written on a player's own key. Text calls (draft and review) go to the player's provider with the player's key, on the
 * model the player picked for both; nothing is reserved in the owner's budget for them (the one documented exception); the voice
 * still reserves; a failing key or a model that rejects the request is not rescued by the owner's models and charges nothing; an
 * UNKNOWN outcome is never retried.
 */
const KEY = 'sk-player-0123456789abcdefWXYZ';
const SEAL = Buffer.alloc(32, 5);
const DRAFT = 'submit_dialogue_draft';

async function byokFixture(
  t: test.TestContext,
  fetch: Parameters<typeof modelFixture>[1]['fetch'],
  options: { voice?: boolean } = {},
) {
  const f = modelFixture(t, { chosen: null, fetch, singleCall: true });
  installWebByok(f.store, NOW, 2);
  f.store.run(
    'INSERT INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at) VALUES (?,?,?,?,?,?)',
    'principal',
    'x@example.test',
    'h',
    NOW,
    NOW,
    NOW,
  );
  const byok = new WebByok(f.store, f.clock, SEAL, {
    enabled: true,
    list: async () => ({
      ok: true,
      models: [
        { id: 'grok-9', name: 'Grok 9' },
        { id: 'grok-8', name: 'Grok 8' },
      ],
    }),
  });
  f.runner.useByok(byok);
  const p = { principalId: 'principal', worldId: 'world' };
  const saved = await byok.save(p, {
    requestId: 'req-00000001',
    provider: 'xai',
    key: KEY,
  });
  assert.ok(saved.ok);
  const keyId = saved.ok ? saved.key.id : '';
  await byok.select(p, { keyId, model: 'grok-9' });
  f.store.transaction(() =>
    byok.freezeForOperation('operation', 'principal', 'world', 'conversation', options.voice !== false),
  );
  const owner = () =>
    f.get<{ held_micros: number; spent_micros: number }>(
      "SELECT held_micros,spent_micros FROM web_provider_spending WHERE provider='xai'",
    )!;
  return { ...f, byok, p, keyId, owner };
}
const ok = (call: FetchCall, request: Parameters<Parameters<typeof modelFixture>[1]['fetch']>[2]) =>
  Response.json(call.tool === DRAFT ? draftEnvelope(request) : acceptedAuditEnvelope(request));

test('a BYOK reply: draft and check use the player key, provider and picked model; nothing is reserved in the owner budget, no points, no model row', async (t) => {
  const f = await byokFixture(t, (call, _n, request) => ok(call, request));
  await f.runText();
  assert.equal(f.calls.length, 2);
  for (const call of f.calls) {
    assert.equal(call.url, 'https://api.x.ai/v1/chat/completions');
    assert.equal(call.authorization, `Bearer ${KEY}`);
  }
  assert.equal(f.calls[0]!.body.model, 'grok-9');
  assert.equal(f.calls[1]!.body.model, 'grok-9', 'the check runs on the same model the player picked');
  assert.deepEqual(f.budget.calls, [], 'the shared budget authority was never asked: no owner text reservation');
  assert.deepEqual({ ...f.owner() }, { held_micros: 0, spent_micros: 0 });
  assert.equal(
    f.get("SELECT 1 x FROM web_provider_spending WHERE provider='deepseek' AND (held_micros<>0 OR spent_micros<>0)"),
    undefined,
  );
  assert.equal(f.models(), undefined, 'no model row, so nothing is charged');
  assert.deepEqual(
    f.attempts().map((a) => [a.phase, a.provider, a.state, a.charged_micros]),
    [
      ['draft', 'byok', 'known', 0],
      ['review', 'byok', 'known', 0],
    ],
    'recorded under the bookkeeping provider, charged nothing',
  );
  assert.equal(f.status(), 'text_ready');
});

test('a BYOK reply still takes a text slot, and the voice reserves in the owner budget as today', async (t) => {
  const seen: number[] = [];
  let read: () => number = () => 0;
  const f = await byokFixture(t, (call, _n, request) => {
    seen.push(read());
    return ok(call, request);
  });
  read = () =>
    f.get<{ n: number }>("SELECT coalesce(sum(reserved),0) n FROM web_external_budgets WHERE provider='byok'")!.n;
  await f.runText();
  assert.ok(
    seen.every((n) => n >= 1),
    'a slot of the text pool was held while each call was in flight',
  );
  assert.equal(read(), 0, 'and it is free again');
  await f.finishReply('operation');
  const fish = f.get<{ spent_micros: number }>("SELECT spent_micros FROM web_provider_spending WHERE provider='fish'")!;
  assert.ok(fish.spent_micros > 0, 'voice was reserved and settled on the owner Fish account');
  assert.ok(
    f.budget.calls.some((c) => c.includes('fish')),
    'the shared budget was asked for the voice only',
  );
  assert.ok(!f.budget.calls.some((c) => !c.includes('fish')), 'and for nothing else');
});

test('a failing key: no fallback to the owner models, no points, the key is marked 不可用 with its reason', async (t) => {
  const f = await byokFixture(t, () => new Response('{"error":"bad key"}', { status: 401 }));
  await assert.rejects(f.runText());
  assert.equal(f.calls.length, 1, 'no second call, no backup model');
  assert.ok(
    f.calls.every((c) => c.authorization === `Bearer ${KEY}`),
    'no call was made with an owner key',
  );
  assert.equal(f.get<{ n: number }>('SELECT count(*) n FROM web_provider_backups')!.n, 0);
  assert.equal(f.get<{ n: number }>('SELECT count(*) n FROM web_points_events')?.n ?? 0, 0);
  const view = f.byok.state(f.p)!.keys[0]!;
  assert.deepEqual([view.status, view.reason], ['bad', 'invalid']);
  assert.deepEqual({ ...f.owner() }, { held_micros: 0, spent_micros: 0 });
});

test('an UNKNOWN outcome on a BYOK call is never retried, and its slot is freed', async (t) => {
  const f = await byokFixture(t, () => {
    throw new TypeError('network reset');
  });
  await assert.rejects(f.runText());
  assert.equal(f.calls.length, 1, 'never retried');
  const draft = f.attempts().find((a) => a.phase === 'draft')!;
  assert.equal(draft.state, 'unknown');
  assert.equal(
    f.get<{ n: number }>("SELECT coalesce(sum(reserved),0) n FROM web_external_budgets WHERE provider='byok'")!.n,
    0,
    'the slot is freed',
  );
  assert.equal(f.byok.state(f.p)!.keys[0]!.status, 'ok', 'a network failure says nothing about the key');
});

test('a deleted key fails the reply closed: nothing is sent, nothing falls back', async (t) => {
  const f = await byokFixture(t, (call, _n, request) => ok(call, request));
  f.byok.remove(f.p, f.keyId);
  await assert.rejects(f.runText());
  assert.equal(f.calls.length, 0);
});

test('a model that rejects the request fails that reply once: known zero charge, no points, no fallback, the model marked 不可用', async (t) => {
  const f = await byokFixture(t, () => new Response('{"error":"unsupported model"}', { status: 404 }));
  await assert.rejects(f.runText(), (error: unknown) => (error as { code?: string }).code === 'BYOK_MODEL_REJECTED');
  assert.equal(f.calls.length, 1, 'sent once, never again');
  assert.ok(
    f.calls.every((c) => c.authorization === `Bearer ${KEY}`),
    'no owner key was used',
  );
  assert.deepEqual(
    f
      .attempts()
      .map((a) => [a.phase, a.state, a.charged_micros])
      .slice(0, 1),
    [['draft', 'known', 0]],
    'the attempt is settled as known, charged nothing',
  );
  assert.equal(f.get<{ n: number }>('SELECT count(*) n FROM web_provider_backups')!.n, 0);
  assert.equal(f.get<{ n: number }>('SELECT count(*) n FROM web_points_events')?.n ?? 0, 0);
  const view = f.byok.state(f.p)!.keys[0]!;
  assert.deepEqual([view.status, view.selectedRefused], ['ok', true], 'the key is fine, the model is 不可用');
  assert.deepEqual({ ...f.owner() }, { held_micros: 0, spent_micros: 0 });
  // the next reply on it is refused before anything is sent
  f.store.transaction(() => f.byok.freezeForOperation('operation-2', 'principal', 'world', 'conversation', true));
  assert.throws(() => f.byok.openForOperation('operation-2'), /BYOK_MODEL_REJECTED/);
});

test('a reply admitted without voice (short on points) is published as text only: no voice call, no voice reservation', async (t) => {
  const f = await byokFixture(t, (call, _n, request) => ok(call, request), { voice: false });
  await f.runText();
  assert.equal(f.byok.voiceAllowed('operation'), false);
  await f.runner.publishTextFallback(f.lease, 'operation');
  assert.equal(f.status(), 'published');
  assert.equal(
    f.get<{ n: number }>("SELECT count(*) n FROM web_provider_attempts WHERE provider='fish'")!.n,
    0,
    'no voice call was made or reserved',
  );
});

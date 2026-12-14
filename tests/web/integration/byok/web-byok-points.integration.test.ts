import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { WebAdmission } from '../../../../apps/server/admission/web-admission.ts';
import { reconcilePoints } from '../../../../apps/server/admission/web-points.ts';
import { installWebByok } from '../../../../apps/server/byok/web-byok-schema.ts';
import { WebByok } from '../../../../apps/server/byok/web-byok.ts';
import { POINTS } from '../../../../packages/contracts/player-models.ts';
import type { WebStore } from '../../../../apps/server/platform/store.ts';
import { enableModelChoice, schema123 } from '../../fixtures/model-choice.ts';
import { grantUnlimited } from '../../fixtures/model-settings.ts';
import {
  migrateWebProviderInviteTiers,
  migrateWebProviderLegacyInvites,
  migrateWebProviderModelSettings,
} from '../../../../apps/server/generation/web-provider-migration.ts';

/**
 * Points of a reply on the player's own key: the text costs 0, the voice costs the normal voice points. A player who is short on
 * points gets the reply as text only: no error, no charge. The decision is made at admission and frozen with the key.
 */
const T0 = 1_700_000_000_000;
const KEY = 'sk-player-0123456789abcdefWXYZ';
const ip = 'a'.repeat(64);
const characterId = 'fixture-character';

async function fixture(t: TestContext) {
  const store = schema123();
  t.after(() => store.close());
  migrateWebProviderModelSettings(store);
  migrateWebProviderInviteTiers(store);
  migrateWebProviderLegacyInvites(store);
  Object.assign(store, { webIpKeyFingerprint: () => 'f'.repeat(64) });
  enableModelChoice(store);
  let now = T0,
    seq = 0;
  const clock = { now: () => now };
  const admission = new WebAdmission(store as WebStore, clock, () => `id-${++seq}`);
  store.run('INSERT INTO character_templates(id,version,config_json) VALUES (?,?,?)', characterId, 1, '{}');
  const principalId = 'principal-a';
  store.transaction(() => {
    store.run('INSERT INTO api_players VALUES (?,?)', 'player-a', now);
    store.run('INSERT INTO worlds VALUES (?,?,?,?)', 'world-a', 'player-a', 'Asia/Singapore', '{}');
    store.run("INSERT INTO world_characters VALUES (?,?,'new')", 'world-a', characterId);
  });
  admission.registerGuest({ principalId, playerId: 'player-a', worldId: 'world-a' });
  store.run('INSERT INTO web_signup_bonus(principal_id,granted_at) VALUES (?,?)', principalId, now);
  store.run('UPDATE web_principals SET trial_used=3 WHERE id=?', principalId);
  store.run(
    'INSERT INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at) VALUES (?,?,?,?,?,?)',
    principalId,
    'x@example.test',
    'h',
    now,
    now,
    now,
  );
  installWebByok(store, now, 2);
  const byok = new WebByok(store, clock, Buffer.alloc(32, 5), {
    enabled: true,
    list: async () => ({ ok: true, models: [{ id: 'grok-9', name: 'Grok 9' }] }),
  });
  admission.useByok(byok);
  const p = { principalId, worldId: 'world-a' };
  const saved = await byok.save(p, { requestId: 'req-00000001', provider: 'xai', key: KEY });
  assert.ok(saved.ok);
  await byok.select(p, { keyId: saved.ok ? saved.key.id : '', model: 'grok-9' });
  const balance = () =>
    store.get<{ balance: number }>('SELECT balance FROM web_points_balance WHERE principal_id=?', principalId)?.balance;
  const events = () =>
    store
      .all<{ source: string; reason: string | null; delta: number }>(
        'SELECT source,reason,delta FROM web_points_events WHERE principal_id=? ORDER BY id',
        principalId,
      )
      .map((e) => ({ ...e }));
  const admit = (requestId: string) =>
    admission.admit({ principalId, requestId, characterId, text: '你好', ipHash: ip });
  return { store, byok, admit, balance, events, principalId };
}

test('text on the player’s own key costs 0 points; the voice costs the normal voice points, charged at admission', async (t) => {
  const f = await fixture(t);
  f.admit('r-warm');
  assert.deepEqual(
    f.events().filter((e) => e.source === 'spend'),
    [{ source: 'spend', reason: 'reply', delta: -POINTS.voice }],
    'only the voice price was taken, never the 10 / 20 / 25 of a model',
  );
  const before = f.balance()!;
  const first = f.admit('r-1');
  assert.equal(f.balance(), before - POINTS.voice);
  assert.deepEqual(f.events().at(-1), { source: 'spend', reason: 'reply', delta: -POINTS.voice });
  assert.equal(f.byok.voiceAllowed(first.operationId!), true);
  // it is a reply on the key, not one of the owner-paid models
  assert.ok(f.byok.isByok(first.operationId!));
  assert.equal(f.store.get('SELECT 1 FROM web_free_operations WHERE operation_id=?', first.operationId), undefined);
});

test('short on points: the reply is text only, no error, no charge; the decision is frozen with the key', async (t) => {
  const f = await fixture(t);
  f.admit('r-warm');
  f.store.run('UPDATE web_points_balance SET balance=1 WHERE principal_id=?', f.principalId);
  const before = f.events().length;
  const admitted = f.admit('r-short');
  assert.equal(admitted.duplicate, false, 'admitted, not refused');
  assert.equal(f.balance(), 1, 'nothing was charged');
  assert.equal(f.events().length, before, 'no points event');
  assert.equal(f.byok.voiceAllowed(admitted.operationId!), false);
  // topping up afterwards does not turn that reply back into a voice reply
  f.store.run('UPDATE web_points_balance SET balance=50 WHERE principal_id=?', f.principalId);
  assert.equal(f.byok.voiceAllowed(admitted.operationId!), false);
  // a balance of zero is the same: a text reply is still free
  f.store.run('UPDATE web_points_balance SET balance=0 WHERE principal_id=?', f.principalId);
  assert.equal(f.admit('r-zero').duplicate, false);
  assert.equal(f.balance(), 0);
});

test('the voice points come back when the reply fails or carries no voice; the text never had a price', async (t) => {
  const f = await fixture(t);
  f.admit('r-warm');
  const spent = f.balance()!;
  const failed = f.admit('r-failed');
  assert.equal(f.balance(), spent - POINTS.voice);
  f.store.run(
    "UPDATE web_operations SET status='failed',quota_state='released',stage_version=stage_version+1 WHERE id=?",
    failed.operationId,
  );
  reconcilePoints(f.store as never, T0, f.principalId);
  assert.equal(f.balance(), spent, 'no reply: the voice points are refunded');
  assert.deepEqual(f.events().at(-1), { source: 'refund', reason: 'no_reply', delta: POINTS.voice });
  // published as text (the voice fell back): the voice points are refunded, once
  const texted = f.admit('r-text');
  f.store.run(
    "UPDATE web_operations SET status='published',quota_state='used',stage_version=stage_version+1 WHERE id=?",
    texted.operationId,
  );
  reconcilePoints(f.store as never, T0, f.principalId);
  reconcilePoints(f.store as never, T0, f.principalId);
  assert.equal(f.balance(), spent);
  assert.equal(f.events().filter((e) => e.reason === 'no_voice').length, 1);
});

test('an unlimited player is never charged and keeps the voice', async (t) => {
  const f = await fixture(t);
  grantUnlimited(f.store as never, f.principalId, 'unlimited-a', T0);
  const admitted = f.admit('r-unlimited');
  assert.equal(f.byok.voiceAllowed(admitted.operationId!), true);
  assert.deepEqual(
    f.events().filter((e) => e.source === 'spend'),
    [],
  );
});

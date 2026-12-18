import assert from 'node:assert/strict';
import test from 'node:test';
import { installWebAdminActions, WebSecurityCounters } from '../../../../apps/server/admin/web-admin-actions.ts';
import { WebSystemAdmin } from '../../../../apps/server/admin/web-system-admin.ts';
import { installWebUnknownCalls } from '../../../../apps/server/admin/web-unknown-calls.ts';
import {
  installVoiceModelSetting,
  readVoiceModelView,
  siteVoiceModel,
} from '../../../../apps/server/generation/web-voice-model-setting.ts';
import { tiersFixture } from '../../fixtures/invite-tiers.ts';

function system(
  t: test.TestContext,
  prices: Array<[string, number]> = [
    ['s3-pro', 15],
    ['drama-3', 50],
  ],
) {
  const f = tiersFixture(t);
  installWebAdminActions(f.store);
  const live = { now: () => f.clock() };
  const security = new WebSecurityCounters(f.store, live);
  installVoiceModelSetting(f.store);
  installWebUnknownCalls(f.store);
  f.store.run("INSERT INTO web_provider_spending(provider,currency,limit_micros) VALUES ('fish','USD',3000000)");
  prices.forEach(([model, price], i) =>
    f.store.run(
      `INSERT INTO web_provider_prices(id,provider,model,phase,currency,unit,upper_micros_per_unit,valid_from,valid_until,version)
      VALUES (?,'fish',?,'speech','USD','byte',?,0,9000000000000,1)`,
      `price-${i}`,
      model,
      price,
    ),
  );
  const admin = new WebSystemAdmin(f.store, live, f.accounts, { security, emailKey: Buffer.alloc(32, 7) });
  return { ...f, admin };
}
const audit = (f: ReturnType<typeof system>) =>
  f.store.all<{ actor_id: string; action: string; target_id: string }>(
    "SELECT actor_id,action,target_id FROM web_admin_audit WHERE action LIKE 'voice-model-%' ORDER BY seq",
  );

test('the voice model is S3 Pro until the owner sets it, and each option shows its price per million bytes', (t) => {
  const f = system(t);
  assert.equal(siteVoiceModel(f.store), 's3-pro');
  const view = f.admin.voiceModelRead(f.owner, {});
  assert.equal(view.current, 's3-pro');
  assert.equal(view.unset, true);
  assert.equal(view.available, true);
  assert.deepEqual(
    view.options.map((o) => ({ ...o })),
    [
      { id: 's3-pro', label: 'S3 Pro', microsPerByte: 15 },
      { id: 'drama-3', label: 'Drama 3', microsPerByte: 50 },
    ],
  );
  assert.equal(view.changedAt, null);
  assert.equal(view.changedBy, null);
  // A database that never ran the step answers the default too, and says the console cannot change it.
  const bare = tiersFixture(t);
  assert.equal(siteVoiceModel(bare.store), 's3-pro');
  assert.equal(readVoiceModelView(bare.store, 1).available, false);
});

test('every administrator reads the setting; only the owner switches it; the session, CSRF and Origin are checked before the body is read', (t) => {
  const f = system(t);
  const staff = f.member(['points.grant', 'system.read', 'models.manage', 'invites.manage']);
  assert.equal(f.admin.voiceModelRead(staff, {}).current, 's3-pro', 'a reader sees the model, read-only');
  assert.throws(() => f.admin.voiceModelRead({ ...f.owner, csrf: 'wrong' }, {}), /CSRF|ADMIN/);
  assert.throws(() => f.admin.voiceModelSave(staff, { nonsense: true }), /ADMIN_OWNER_REQUIRED/);
  assert.throws(
    () => f.admin.voiceModelSave({ ...f.owner, csrf: 'wrong' }, { requestId: 'r-1', voiceModel: 'drama-3' }),
    /CSRF|ADMIN/,
  );
  assert.throws(
    () =>
      f.admin.voiceModelSave(
        { ...f.owner, origin: 'https://evil.invalid' },
        { requestId: 'r-1', voiceModel: 'drama-3' },
      ),
    /ORIGIN|ADMIN/,
  );
  assert.equal(siteVoiceModel(f.store), 's3-pro', 'a refused call changes nothing');
  assert.equal(audit(f).length, 0);
});

test('one audit row per change (who, the value, never content), idempotent per request id, conflicts are refused', (t) => {
  const f = system(t);
  const first = f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-1', voiceModel: 'drama-3' });
  assert.equal(first.current, 'drama-3');
  assert.equal(first.unset, false);
  assert.equal(first.duplicate, false);
  assert.equal(siteVoiceModel(f.store), 'drama-3');
  const memberId = f.store.get<{ id: string }>("SELECT id FROM web_admin_members WHERE role='owner'")!.id;
  assert.deepEqual(
    audit(f).map((row) => ({ ...row })),
    [{ actor_id: memberId, action: 'voice-model-set', target_id: 's3-pro>drama-3' }],
  );
  const row = f.store.get<{ changed_by: string; changed_at: number }>(
    'SELECT changed_by,changed_at FROM web_voice_model_setting',
  )!;
  assert.equal(row.changed_by, memberId);
  assert.equal(row.changed_at, f.clock());
  assert.equal(first.changedAt, f.clock());
  const again = f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-1', voiceModel: 'drama-3' });
  assert.equal(again.duplicate, true);
  assert.equal(audit(f).length, 1);
  assert.throws(
    () => f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-1', voiceModel: 's3-pro' }),
    /IDEMPOTENCY_CONFLICT/,
  );
  assert.equal(siteVoiceModel(f.store), 'drama-3');
  // Choosing what is already chosen writes no second audit row; back to S3 Pro is a change.
  f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-2', voiceModel: 'drama-3' });
  f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-3', voiceModel: 's3-pro' });
  assert.equal(siteVoiceModel(f.store), 's3-pro');
  assert.deepEqual(
    audit(f).map((r) => r.target_id),
    ['s3-pro>drama-3', 'drama-3>s3-pro'],
  );
  // Only the two site models, exactly these keys.
  for (const voiceModel of ['s2.1-pro', 's2-pro', 'drama-3-preview', '', 5, null]) {
    assert.throws(
      () => f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-4', voiceModel }),
      /INVALID_REQUEST/,
    );
  }
  assert.throws(
    () => f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-4', voiceModel: 'drama-3', extra: 1 }),
    /INVALID_REQUEST/,
  );
  assert.throws(() => f.admin.voiceModelSave(f.owner, { voiceModel: 'drama-3' }), /INVALID_REQUEST/);
  assert.equal(audit(f).length, 2);
});

test('a model whose price is not in force is refused, so no voice call can start without a price to reserve', (t) => {
  const f = system(t, [['s3-pro', 15]]);
  assert.throws(
    () => f.admin.voiceModelSave(f.owner, { requestId: 'voice-request-1', voiceModel: 'drama-3' }),
    /VOICE_MODEL_PRICE_MISSING/,
  );
  assert.equal(siteVoiceModel(f.store), 's3-pro');
  assert.equal(audit(f).length, 0);
  assert.equal(f.admin.voiceModelRead(f.owner, {}).options[1]!.microsPerByte, null);
});

test('the table is a digest-checked runtime step: no numbered migration, and a foreign table stops the start', (t) => {
  const f = system(t);
  installVoiceModelSetting(f.store);
  installVoiceModelSetting(f.store);
  f.store.run('UPDATE web_voice_model_schema SET sha256=? WHERE version=1', 'f'.repeat(64));
  assert.throws(() => installVoiceModelSetting(f.store), { code: 'WEB_VOICE_MODEL_SCHEMA_MISMATCH' });
  const g = tiersFixture(t);
  g.store.run('CREATE TABLE web_voice_model_setting(x INTEGER)');
  assert.throws(() => installVoiceModelSetting(g.store), { code: 'WEB_VOICE_MODEL_SCHEMA_MISMATCH' });
  // A table of another step that only shares the prefix is not touched by the guard.
  const h = tiersFixture(t);
  h.store.run('CREATE TABLE web_voice_model_other(x INTEGER)');
  installVoiceModelSetting(h.store);
});

test('the environment no longer decides: FISH_VOICE_MODEL set to anything leaves the setting and the start alone', (t) => {
  for (const value of ['drama-3', 's2.1-pro', 'drama-3-preview']) {
    const before = process.env.FISH_VOICE_MODEL;
    process.env.FISH_VOICE_MODEL = value;
    t.after(() => {
      if (before === undefined) delete process.env.FISH_VOICE_MODEL;
      else process.env.FISH_VOICE_MODEL = before;
    });
    const f = system(t);
    assert.equal(siteVoiceModel(f.store), 's3-pro');
    assert.equal(f.admin.voiceModelRead(f.owner, {}).current, 's3-pro');
  }
});

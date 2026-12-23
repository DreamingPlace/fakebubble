import assert from 'node:assert/strict';
import test from 'node:test';
import { installWebAdminActions, WebSecurityCounters } from '../../../../apps/server/admin/web-admin-actions.ts';
import { WebSystemAdmin } from '../../../../apps/server/admin/web-system-admin.ts';
import { installWebGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { tiersFixture } from '../../fixtures/invite-tiers.ts';

const DEFAULTS = { priceMultiplier: 2, maxSpeakers: 3, speakerWeights: [45, 40, 15] };
function setup(t: test.TestContext, groupChat: 'testers' | null = 'testers') {
  const f = tiersFixture(t);
  installWebAdminActions(f.store);
  installWebGroupSettings(f.store);
  Object.assign(f.store, { groupChat: groupChat ?? undefined });
  const live = { now: () => f.clock() };
  const admin = new WebSystemAdmin(f.store, live, f.accounts, {
    security: new WebSecurityCounters(f.store, live),
    emailKey: Buffer.alloc(32, 7),
  });
  let request = 0;
  const save = (over: Record<string, unknown> = {}, actor = f.owner) =>
    admin.groupSettingsSave(actor, { requestId: `group-settings-${++request}`, ...DEFAULTS, ...over });
  const audit = () =>
    f.store
      .all<{ target_id: string }>(
        "SELECT target_id FROM web_admin_audit WHERE action='group-settings-set' ORDER BY seq",
      )
      .map((row) => row.target_id);
  return { ...f, admin, save, audit };
}

test('the defaults are in force until the owner saves; any administrator reads, only the owner saves', (t) => {
  const { admin, audit, member, owner, save } = setup(t);
  assert.deepEqual(admin.groupSettingsRead(owner, {}), { ...DEFAULTS, canChange: true });
  const staff = member(['points.grant', 'system.read', 'models.manage', 'invites.manage']);
  assert.deepEqual(admin.groupSettingsRead(staff, {}), { ...DEFAULTS, canChange: false });
  assert.throws(() => save({ priceMultiplier: 3 }, staff), /ADMIN_OWNER_REQUIRED/);
  assert.throws(() => admin.groupSettingsSave(staff, { nonsense: true }), /ADMIN_OWNER_REQUIRED/);
  assert.throws(() => save({ priceMultiplier: 3 }, { ...owner, csrf: 'wrong' }), /CSRF|ADMIN/);
  assert.throws(() => save({ priceMultiplier: 3 }, { ...owner, origin: 'https://evil.invalid' }), /ORIGIN|ADMIN/);
  save();
  assert.deepEqual(audit(), [], 'refused saves and saving what is in force write nothing');

  const next = { priceMultiplier: 1.1, maxSpeakers: 4, speakerWeights: [40, 30, 20, 10] };
  assert.deepEqual(save(next), { ...next, duplicate: false });
  assert.deepEqual(admin.groupSettingsRead(staff, {}), { ...next, canChange: false });
  assert.deepEqual(audit(), ['x2 45/40/15>x1.1 40/30/20/10']);
});

test('a save is idempotent per request id', (t) => {
  const { admin, audit, owner } = setup(t);
  const body = { requestId: 'same-request', ...DEFAULTS, priceMultiplier: 3 };
  admin.groupSettingsSave(owner, body);
  assert.equal(admin.groupSettingsSave(owner, body).duplicate, true);
  assert.throws(() => admin.groupSettingsSave(owner, { ...body, priceMultiplier: 4 }), /IDEMPOTENCY_CONFLICT/);
  assert.equal(admin.groupSettingsRead(owner, {}).priceMultiplier, 3);
  assert.equal(audit().length, 1);
});

test('numbers out of range, and weights that do not match the maximum or 100 together, are refused', (t) => {
  const { admin, owner, save } = setup(t);
  for (const bad of [
    ...[0, -1, 0.05, 1.25, 10.1, NaN, Infinity, '2', null].map((priceMultiplier) => ({ priceMultiplier })),
    ...[0, 9, 2.5, '3', null].map((maxSpeakers) => ({ maxSpeakers })),
    ...[[45, 55], [45, 40, 10, 5], [45, 40, 16], [50.5, 34.5, 15], [120, -20, 0], ['45', 40, 15], '45,40,15', null].map(
      (speakerWeights) => ({ speakerWeights }),
    ),
  ])
    assert.throws(() => save(bad), /GROUP_SETTINGS_INVALID/, JSON.stringify(bad));
  assert.throws(() => save({ extra: 1 }), /INVALID_REQUEST/);
  assert.deepEqual(admin.groupSettingsRead(owner, {}), { ...DEFAULTS, canChange: true });
  for (const good of [
    { priceMultiplier: 0.1, maxSpeakers: 1, speakerWeights: [100] },
    { priceMultiplier: 10, maxSpeakers: 8, speakerWeights: [30, 20, 10, 10, 10, 10, 10, 0] },
  ])
    assert.deepEqual(save(good), { ...good, duplicate: false });
});

test('with the flag off the settings do not exist, for the owner either', (t) => {
  const { admin, owner, save } = setup(t, null);
  assert.throws(() => admin.groupSettingsRead(owner, {}), /NOT_FOUND/);
  assert.throws(() => save(), /NOT_FOUND/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { installWebAdminActions, WebSecurityCounters } from '../../../../apps/server/admin/web-admin-actions.ts';
import { WebSystemAdmin } from '../../../../apps/server/admin/web-system-admin.ts';
import { installWebUnknownCalls } from '../../../../apps/server/admin/web-unknown-calls.ts';
import {
  installNaturalWriterSetting,
  readNaturalWriter,
} from '../../../../apps/server/generation/web-natural-writer.ts';
import { installWriterSetting } from '../../../../apps/server/generation/web-writer-setting.ts';
import { tiersFixture } from '../../fixtures/invite-tiers.ts';

function system(t: test.TestContext) {
  const f = tiersFixture(t);
  installWebAdminActions(f.store);
  const live = { now: () => f.clock() };
  installWriterSetting(f.store);
  installNaturalWriterSetting(f.store);
  installWebUnknownCalls(f.store);
  const admin = new WebSystemAdmin(f.store, live, f.accounts, {
    security: new WebSecurityCounters(f.store, live),
    emailKey: Buffer.alloc(32, 7),
  });
  return { ...f, admin };
}
const audit = (f: ReturnType<typeof system>) =>
  f.store.all<{ actor_id: string; action: string; target_id: string }>(
    "SELECT actor_id,action,target_id FROM web_admin_audit WHERE action LIKE 'natural-writer-%' ORDER BY seq",
  );

test('the switch is read by any administrator and changed by the owner only, before the body is read', (t) => {
  const f = system(t);
  assert.deepEqual({ ...f.admin.naturalWriterRead(f.owner, {}) }, { enabled: false, writer: 'v7', canChange: true });
  // an administrator with every permission but not the owner sees it, read-only
  const staff = f.member(['points.grant', 'system.read', 'models.manage', 'invites.manage']);
  assert.deepEqual({ ...f.admin.naturalWriterRead(staff, {}) }, { enabled: false, writer: 'v7', canChange: false });
  assert.throws(
    () => f.admin.naturalWriterSave(staff, { requestId: 'natural-1', enabled: true }),
    /ADMIN_OWNER_REQUIRED/,
  );
  // a refused administrator learns nothing about the body: the owner check comes first, whatever the body is
  assert.throws(() => f.admin.naturalWriterSave(staff, { nonsense: true }), /ADMIN_OWNER_REQUIRED/);
  // the session, CSRF and Origin of any administrator write
  assert.throws(
    () => f.admin.naturalWriterSave({ ...f.owner, csrf: 'wrong' }, { requestId: 'natural-1', enabled: true }),
    /CSRF|ADMIN/,
  );
  assert.throws(
    () =>
      f.admin.naturalWriterSave(
        { ...f.owner, origin: 'https://evil.invalid' },
        { requestId: 'natural-1', enabled: true },
      ),
    /ORIGIN|ADMIN/,
  );
  assert.throws(() => f.admin.naturalWriterRead({ ...f.owner, csrf: 'wrong' }, {}), /CSRF|ADMIN/);
  assert.equal(readNaturalWriter(f.store), false, 'a refused call changes nothing');
  assert.equal(audit(f).length, 0, 'and writes no audit row');
});

test('one audit row per change (who, the change, never content), idempotent per request id, conflicts and bad bodies refused', (t) => {
  const f = system(t);
  const memberId = f.store.get<{ id: string }>("SELECT id FROM web_admin_members WHERE role='owner'")!.id;
  const first = f.admin.naturalWriterSave(f.owner, { requestId: 'natural-request-1', enabled: true });
  assert.deepEqual({ ...first }, { enabled: true, duplicate: false });
  assert.equal(readNaturalWriter(f.store), true);
  assert.deepEqual(
    audit(f).map((row) => ({ ...row })),
    [{ actor_id: memberId, action: 'natural-writer-set', target_id: 'off>on' }],
  );
  const row = f.store.get<{ changed_by: string; changed_at: number }>(
    'SELECT changed_by,changed_at FROM web_natural_writer_setting',
  )!;
  assert.equal(row.changed_by, memberId);
  assert.equal(row.changed_at, f.clock());
  // the page now reads it back, and says which 回复写法 it sits on
  assert.deepEqual({ ...f.admin.naturalWriterRead(f.owner, {}) }, { enabled: true, writer: 'v7', canChange: true });
  f.admin.writerSave(f.owner, { requestId: 'writer-request-1', writer: 'v8p' });
  assert.equal(f.admin.naturalWriterRead(f.owner, {}).writer, 'v8p');
  // the same request id and body answers what it answered and runs nothing
  assert.deepEqual(
    { ...f.admin.naturalWriterSave(f.owner, { requestId: 'natural-request-1', enabled: true }) },
    {
      enabled: true,
      duplicate: true,
    },
  );
  assert.equal(audit(f).length, 1);
  // another body under the same id is a conflict, never a second run
  assert.throws(
    () => f.admin.naturalWriterSave(f.owner, { requestId: 'natural-request-1', enabled: false }),
    /IDEMPOTENCY_CONFLICT/,
  );
  assert.equal(readNaturalWriter(f.store), true);
  f.admin.naturalWriterSave(f.owner, { requestId: 'natural-request-2', enabled: false });
  assert.equal(readNaturalWriter(f.store), false);
  assert.deepEqual(
    audit(f).map((entry) => entry.target_id),
    ['off>on', 'on>off'],
  );
  // a value that is not a boolean, an extra key and a missing id are refused
  for (const body of [
    { requestId: 'natural-request-3', enabled: 'on' },
    { requestId: 'natural-request-3', enabled: 1 },
    { requestId: 'natural-request-3', enabled: true, extra: 1 },
    { enabled: true },
  ])
    assert.throws(() => f.admin.naturalWriterSave(f.owner, body), /INVALID_REQUEST/);
  assert.equal(audit(f).length, 2);
});

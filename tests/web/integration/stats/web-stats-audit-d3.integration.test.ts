import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import {
  migrateWebProviderInviteCodes,
  migrateWebProviderInviteTiers,
  migrateWebProviderLegacyInvites,
  migrateWebProviderModelSettings,
  migrateWebProviderCast,
  migrateWebProviderStatsExtras,
  migrateWebProviderStats,
} from '../../../../apps/server/generation/web-provider-migration.ts';
import { WebSecurityCounters, installWebAdminActions } from '../../../../apps/server/admin/web-admin-actions.ts';
import { WebSystemAdmin } from '../../../../apps/server/admin/web-system-admin.ts';
import { readChart, readSpendRecent } from '../../../../apps/server/admin/web-stats-admin.ts';
import { isReadOnlyAdminPost } from '../../../../apps/server/cloudflare/web-admin-read.ts';
import { registerSqlTextLoader } from '../../../../scripts/web-sql-text.ts';
import { T0, tiersFixture } from '../../fixtures/invite-tiers.ts';
import { modelFixture, NOW, type FetchCall } from '../../fixtures/model-choice.ts';

/**
 * 总览 and 消耗表 offer 1小时 · 12小时 · 24小时 · 48小时 · 7天 · 30天 · 90天. 12 / 24 / 48 hours read
 * the hourly counters; 1小时 (twelve 5-minute buckets) and 消耗表's short ranges read the live rows of the window. Read-only, counts
 * and money only.
 */
registerSqlTextLoader();
const MIN = 60_000,
  HOUR = 3_600_000;
const DRAFT = 'submit_dialogue_draft';
const X = 'fixture-character',
  Y = 'fixture-character-2';
const five = (at: number) => new Date(Math.floor(at / (5 * MIN)) * 5 * MIN).toISOString().slice(0, 16);
const hour = (at: number) => new Date(at).toISOString().slice(0, 13);

test('1小时: twelve 5-minute buckets, the current one last; published replies and distinct players by the admission time', (t) => {
  const f = tiersFixture(t, { stats: true, extras: true });
  f.addCharacter(Y);
  const a = f.player('a', { signedUp: true }),
    b = f.player('b', { signedUp: true });
  for (const [who, character, id] of [
    [a, X, 'a1'],
    [a, Y, 'a2'],
    [b, X, 'b1'],
  ] as const)
    f.finish(f.admit(who.principalId, id, 'a', character).operationId, 'published');
  f.advance(10 * MIN);
  f.finish(f.admit(a.principalId, 'a3', 'a', X).operationId, 'failed');
  f.finish(f.admit(b.principalId, 'b2', 'a', X).operationId, 'published');
  const now = T0 + 12 * MIN;
  const replies = readChart(f.store, now, 'replies', '1h');
  assert.equal(replies.range, '1h');
  assert.equal(replies.bucket, 'minutes');
  assert.equal(replies.buckets.length, 12);
  assert.equal(replies.buckets.at(-1), five(now));
  assert.equal(replies.total[replies.buckets.indexOf(five(T0))], 3);
  assert.equal(replies.total[replies.buckets.indexOf(five(T0 + 10 * MIN))], 1, 'the failed reply is not counted');
  assert.deepEqual(
    replies.characters.map((c) => [c.name, c.values.reduce<number>((s, v) => s + (v ?? 0), 0)]),
    [
      [replies.characters[0]!.name, 3],
      [replies.characters[1]!.name, 1],
    ],
  );
  const users = readChart(f.store, now, 'chat_users', '1h');
  assert.equal(users.total[users.buckets.indexOf(five(T0))], 2, 'a is in two characters, counted once in the total');
  assert.deepEqual(users.characters.map((c) => c.values[users.buckets.indexOf(five(T0))]).sort(), [1, 2]);
  assert.equal(users.total[users.buckets.indexOf(five(T0 + 10 * MIN))], 2, 'a failed reply is still a chat');
  // Counts and names only.
  const text = JSON.stringify([replies, users]);
  for (const secret of [a.principalId, a.playerId, b.principalId, X, Y])
    assert.equal(text.includes(secret), false, secret);
});

test('12小时 and 48小时: the hourly counters, 12 and 48 buckets, the current hour last', (t) => {
  const f = tiersFixture(t, { stats: true, extras: true });
  const p = f.player('p', { signedUp: true });
  f.finish(f.admit(p.principalId, 'p1').operationId, 'published');
  const now = T0 + 3 * HOUR;
  for (const [range, n] of [
    ['12h', 12],
    ['24h', 24],
    ['48h', 48],
  ] as const) {
    const view = readChart(f.store, now, 'replies', range);
    assert.equal(view.bucket, 'hour', range);
    assert.equal(view.buckets.length, n, range);
    assert.equal(view.buckets.at(-1), hour(now), range);
    assert.equal(view.total[view.buckets.indexOf(hour(T0))], 1, range);
  }
});

const up130 = (store: Parameters<typeof migrateWebProviderStats>[0]) => {
  migrateWebProviderModelSettings(store);
  migrateWebProviderInviteTiers(store);
  migrateWebProviderLegacyInvites(store);
  migrateWebProviderInviteCodes(store);
  migrateWebProviderStats(store, NOW);
  migrateWebProviderCast(store);
  migrateWebProviderStatsExtras(store, NOW);
};

test('消耗表 short ranges: the settled calls of the window by user type and text / voice, per bucket and per model; they add up to the ledger', async (t) => {
  const f = modelFixture(t, {
    chosen: 'deepseek',
    fetch: (call: FetchCall, _n: number, request: Parameters<typeof draftEnvelope>[0]) =>
      Response.json(call.tool === DRAFT ? draftEnvelope(request) : acceptedAuditEnvelope(request)),
  });
  up130(f.store);
  f.store.run(
    "INSERT INTO web_operation_user_types(operation_id,user_type,created_at) VALUES ('operation','registered',?)",
    NOW,
  );
  await f.runText();
  await f.finishReply('operation');
  const settled = f.all<{ settled_at: number; charged_micros: number; phase: string }>(
    'SELECT settled_at,charged_micros,phase FROM web_provider_attempts WHERE charged_micros IS NOT NULL',
  );
  assert.ok(settled.length >= 2);
  // A call that was reserved and never sent is no call of the window.
  f.advance(1);
  f.addOperation('unsent', '下一条', 'deepseek');
  const lost = async () => {
    throw new Error('RESERVE_LOST');
  };
  await assert.rejects(
    f
      .runnerWith({ beginAttempt: lost, settleAttempt: lost, recoverKnown() {} })
      .runText(f.queue.claimText(f.lease, 'text-worker')!, f.signal()),
  );
  f.ledger.releaseUnsent(
    { operationId: 'unsent', phase: 'draft', ordinal: -1 },
    {
      principalId: 'principal',
      playerId: 'player',
      worldId: 'world',
      conversationId: 'conversation',
      characterId: 'character',
      inputMessageId: 'input-unsent',
    },
  );
  const now = f.clock.now();
  const charged = settled.reduce((s, r) => s + r.charged_micros, 0);
  for (const [range, n, bucket] of [
    ['1h', 12, 'minutes'],
    ['12h', 12, 'hour'],
    ['24h', 24, 'hour'],
    ['48h', 48, 'hour'],
  ] as const) {
    const view = readSpendRecent(f.store, now, range);
    assert.equal(view.bucket, bucket, range);
    assert.equal(view.days.length, n, range);
    assert.equal(view.days[0]!.day, bucket === 'minutes' ? five(now) : hour(now), `${range}: newest first`);
    assert.equal(
      view.days.reduce((s, d) => s + (d.totalMicros ?? 0), 0),
      charged,
      `${range}: the same amounts the ledger charged`,
    );
    const registered = view.days.flatMap((d) => d.types!.filter((x) => x.userType === 'registered'));
    assert.equal(
      registered.reduce((s, x) => s + x.textMicros + x.voiceMicros, 0),
      charged,
      `${range}: all of it is the frozen type`,
    );
    assert.equal(
      registered.reduce((s, x) => s + x.voiceMicros, 0),
      settled.filter((r) => r.phase === 'speech').reduce((s, r) => s + r.charged_micros, 0),
      `${range}: voice = speech`,
    );
    assert.equal(
      view.models.reduce((s, m) => s + m.calls, 0),
      settled.length,
      `${range}: one call per settled attempt`,
    );
    assert.equal(
      view.models.reduce((s, m) => s + m.chargedMicros, 0),
      charged,
    );
  }
  // An hour later the 1-hour window is past them; the 12-hour one still holds them.
  assert.equal(
    readSpendRecent(f.store, now + HOUR, '1h').days.every((d) => d.totalMicros === 0),
    true,
  );
  assert.equal(
    readSpendRecent(f.store, now + HOUR, '12h').days.reduce((s, d) => s + (d.totalMicros ?? 0), 0),
    charged,
  );
});

test('spend-recent and the new chart ranges: stats.read (the owner always) before the body; a bad range is refused; both routes count as reads', (t) => {
  const f = tiersFixture(t, { stats: true, extras: true });
  installWebAdminActions(f.store);
  const live = { now: () => f.clock() };
  const admin = new WebSystemAdmin(f.store, live, f.accounts, {
    ops: undefined,
    security: new WebSecurityCounters(f.store, live),
    emailKey: Buffer.alloc(32, 7),
  });
  for (const who of [f.member(['system.read']), f.member([])])
    for (const input of [{ range: '1h' }, null, { nonsense: true }])
      assert.throws(() => admin.spendRecent(who, input), /ADMIN_PERMISSION_REQUIRED/);
  const staff = f.member(['stats.read']);
  for (const who of [f.owner, staff]) {
    for (const range of ['1h', '12h', '24h', '48h'] as const) {
      assert.equal(admin.spendRecent(who, { range }).range, range);
      assert.equal(admin.chart(who, { metric: 'replies', range }).range, range);
    }
  }
  for (const bad of [{ range: '7d' }, { range: 7 }, { range: '2h' }, {}, { range: '1h', extra: 1 }])
    assert.throws(() => admin.spendRecent(staff, bad), /INVALID_REQUEST/);
  for (const path of ['/admin/stats/spend-recent', '/admin/cocreation/handled'])
    assert.equal(isReadOnlyAdminPost(path), true, path);
});

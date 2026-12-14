import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { localRuntime } from '../../../cloudflare/runtime.ts';

const API = '/api/web/provider',
  origin = 'https://fixture.invalid';
const DAY = 24 * 60 * 60_000;
type Client = { cookie: string; csrf: string; peer?: string };
type Sweep = { processed: number; failed: number; error: string | null };
type Health = { failing: number; failures: { code: string; phase: string; sub: string; table?: string }[] };
type World = { rows: Record<string, number>; retention: { state: string; db_cleared_at: number | null } };

/**
 * Part 66b, P1 from production: 系统状态 showed one player cleanup failing 29 times in a row with clearDatabase /
 * web_turn_bubbles / WEB_RETENTION_UNEXPECTED_WORLD_DATA. A bubble that became a turn carries the reply's operation_id (Part 36),
 * and the provider audit's source phase refuses any table with an operation_id that is not on its list of tables the cleaner
 * removes in the same transaction. web_turn_bubbles (and web_feedback, a rating; and web_byok_operations, a reply written with
 * the player's own key) were missing, so the purge stopped before the cleaner ran: the player's data stayed, for ever. The table
 * audit of 66b found two more of the same kind: web_byok_keys (any player with a saved API key) and web_conversation_deletions
 * (any player one of whose conversations the owner had deleted).
 *
 * Here: a guest who chats through the real bubble route (Part 36), rates the reply (👍), makes a share link, has a saved key
 * with a BYOK reply and a conversation the owner deleted, expires and is purged by the real sweep on workerd SQLite. The sweep
 * must finish, and only shells remain.
 */
function setup(t: test.TestContext) {
  const runtime = localRuntime(
    t,
    'tests/web/fixtures/cloudflare-cross-path-worker.ts',
    { STATE: 'WebCrossPathFixture' },
    ['MEDIA'],
    [],
    ['enable_request_signal'],
  );
  let tokens = 0;
  const call = async (path: string, actor: Client, body?: unknown, status = 200, turnstile?: string) => {
    const response = await runtime.request(origin + path, {
      headers: {
        ...(actor.cookie ? { cookie: actor.cookie } : {}),
        ...(body === undefined ? {} : { origin, 'content-type': 'application/json', 'x-csrf-token': actor.csrf }),
        ...(turnstile ? { 'x-turnstile-token': `good-${turnstile}-${++tokens}` } : {}),
        ...(actor.peer ? { 'x-fixture-peer': actor.peer } : {}),
        'x-fixture-host': 'fixture.invalid',
      },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, text);
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) actor.cookie = setCookie.includes('Max-Age=0') ? '' : setCookie.split(';')[0]!;
    const result = JSON.parse(text);
    if (typeof result.csrf === 'string') actor.csrf = result.csrf;
    return result;
  };
  return { call, fixture: runtime.call };
}

/** What may remain of a purged player: shells of ids, times and counters, never content (as in the Part 24h test). */
const SHELLS = new Set([
  'world_characters',
  'conversations',
  'participants',
  'contacts',
  'web_principals',
  'web_operations',
  'web_sessions',
  'web_guest_retention',
  'web_external_attempts',
  'web_provider_attempts',
  'cf_web_audio_objects',
  'web_operation_metrics',
  'web_attempt_rejections',
  'web_free_operations',
  'web_operation_models',
  'web_provider_backups',
  'web_operation_user_types',
  // Part 66b: the record that the owner deleted one of the world's conversations (ids and times).
  'web_conversation_deletions',
]);

/** A guest who sends two bubbles in a row (one turn, Part 36) and waits for the published reply, through the real routes. */
async function chattyGuest(t: test.TestContext, peer: string) {
  const f = setup(t);
  await f.fixture('/fixture/assets');
  const actor: Client = { cookie: '', csrf: '', peer };
  const principalId = (await f.call(`${API}/bootstrap`, actor, undefined, 200, 'guest')).access.principalId as string;
  // Two bubbles, closed as one turn by the business object's own alarm (4 s quiet), as a player sends them.
  const first = await f.call(
    `${API}/characters/wei-guagua/bubbles`,
    actor,
    { requestId: randomUUID(), text: '在吗' },
    202,
  );
  await f.call(
    `${API}/characters/wei-guagua/bubbles`,
    actor,
    { requestId: randomUUID(), text: '想你了', quoteMessageId: first.messageId },
    202,
  );
  let operationId: string | null = null;
  for (const end = Date.now() + 60_000; !operationId; await sleep(200)) {
    const turn = await f.call(`${API}/characters/wei-guagua/turn`, actor);
    if (turn.operationId) operationId = turn.operationId;
    assert.ok(Date.now() < end, JSON.stringify(turn));
  }
  for (const end = Date.now() + 60_000; ; await sleep(200)) {
    const operation = await f.call(`${API}/operations/${operationId}`, actor);
    if (operation.status === 'published') break;
    assert.ok(!['failed', 'cancelled'].includes(operation.status) && Date.now() < end, JSON.stringify(operation));
  }
  return { f, actor, principalId, first, operationId };
}

test('P1: a guest who chatted in bubbles (a turn), rated the reply, shared it and used her own key is purged by the next sweep', async (t) => {
  const { f, actor, principalId, first, operationId } = await chattyGuest(t, '10.66.0.1');
  const history = (await f.call(`${API}/conversations/${first.conversationId}/history`, actor)) as {
    messages: { messageId: string; author: string; operationId: string | null }[];
  };
  const reply = history.messages.find((m) => m.author === 'character' && m.operationId === operationId)!;
  assert.ok(reply, 'her reply is in the history');
  await f.call(`${API}/ratings`, actor, {
    requestId: randomUUID(),
    conversationId: first.conversationId,
    messageId: reply.messageId,
    rating: 'up',
  });
  await f.call(`${API}/shares`, actor, {
    requestId: randomUUID(),
    conversationId: first.conversationId,
    messageId: reply.messageId,
  });
  await f.fixture('/fixture/world/seed-byok', { principalId });
  // The owner once deleted another of her conversations (系统 → 删除对话): its record (ids and times) stays as a shell.
  await f.fixture('/fixture/world/seed-conversation-deletion', { principalId });
  const before = await f.fixture<World>('/fixture/world/state', { principalId });
  for (const table of [
    'web_turn_bubbles',
    'web_feedback',
    'web_feedback_requests',
    'web_shares',
    'web_byok_keys',
    'web_byok_operations',
    'web_conversation_deletions',
    'messages',
  ])
    assert.ok((before.rows[table] ?? 0) > 0, `${table} holds rows before the purge`);

  await f.fixture('/fixture/world/age', { principalId, ms: 181 * DAY });
  const sweep = await f.fixture<Sweep>('/fixture/world/sweep');
  const health = await f.fixture<Health>('/fixture/world/health');
  assert.deepEqual(
    { sweep, failures: health.failures.map((x) => [x.code, x.phase, x.sub, x.table]) },
    { sweep: { processed: 1, failed: 0, error: null }, failures: [] },
    'the purge completes on the next run (before the fix: clearDatabase / audit_source / web_turn_bubbles, for ever)',
  );
  const after = await f.fixture<World>('/fixture/world/state', { principalId });
  assert.equal(after.retention.state, 'purged');
  assert.ok(after.retention.db_cleared_at !== null);
  assert.deepEqual(
    Object.keys(after.rows).filter((table) => !SHELLS.has(table)),
    [],
    'only shells remain: no bubble, rating, share link, API key (hard-deleted) or BYOK reply row',
  );
  assert.deepEqual(await f.fixture('/fixture/audit-world', { principalId }), { clean: true, loginsRemain: false });
});

test('P1, the production state: the guest the old code failed 29 times (backoff running) is purged by the first sweep of the new version', async (t) => {
  const { f, principalId } = await chattyGuest(t, '10.66.0.2');
  await f.fixture('/fixture/world/age', { principalId, ms: 181 * DAY });
  // The failure ledger as the code before this fix left it (Part 66 shape: no version): 29 failures in a row, the last one just now,
  // so its 6 h backoff is running. Before this Part, the first sweep after the deploy skipped the guest until the backoff ended.
  await f.fixture('/fixture/world/kv', {
    key: 'retention:ledger',
    value: {
      failures: {
        [principalId]: [
          29,
          Number.MAX_SAFE_INTEGER - DAY,
          {
            code: 'WEB_RETENTION_UNEXPECTED_WORLD_DATA',
            phase: 'clearDatabase',
            sub: 'audit_source',
            errorName: 'DetailedError',
            messageShape: 'WEB_RETENTION_UNEXPECTED_WORLD_DATA',
            table: 'web_turn_bubbles',
          },
        ],
      },
      lastSuccessAt: null,
    },
  });
  const health = await f.fixture<Health>('/fixture/world/health');
  assert.deepEqual(
    health.failures.map((x) => [x.code, x.phase, x.sub, x.table]),
    [['WEB_RETENTION_UNEXPECTED_WORLD_DATA', 'clearDatabase', 'audit_source', 'web_turn_bubbles']],
    '系统状态 shows the production failure',
  );
  const sweep = await f.fixture<Sweep>('/fixture/world/sweep');
  assert.deepEqual(
    sweep,
    { processed: 1, failed: 0, error: null },
    'retried at once under the new version, and purged',
  );
  const after = await f.fixture<World>('/fixture/world/state', { principalId });
  assert.equal(after.retention.state, 'purged');
  assert.equal(after.rows.web_turn_bubbles, undefined);
  assert.equal(after.rows.messages, undefined);
  assert.equal((await f.fixture<Health>('/fixture/world/health')).failing, 0, 'the failure is gone from 系统状态');
});

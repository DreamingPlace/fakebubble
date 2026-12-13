import assert from 'node:assert/strict';
import test from 'node:test';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import { installReplyEnds } from '../../../../apps/server/budget/web-reply-ends-schema.ts';
import { readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import type { WebRuntimeStore as WebStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { modelFixture, NOW, type FetchCall } from '../../fixtures/model-choice.ts';

/**
 * Why would EVERY message of one conversation fail, for hours, one to eight minutes apart, with no model call? Each hypothesis is run on
 * a schema-123 store with a fake clock and the real executor; each states whether it can do that and which end code now names it.
 */
type Fixture = ReturnType<typeof modelFixture>;
const MINUTE = 60_000;

/** A fixture whose provider answers every operation with its own frozen request (so a long run of replies can complete). */
function conversation(
  t: test.TestContext,
  options: { chosen?: 'deepseek' | 'gemini' | 'xai' | null; keys?: { xai?: string; gemini?: string } } = {},
) {
  let current = 'operation';
  const f: Fixture = modelFixture(t, {
    chosen: options.chosen ?? null,
    ...(options.keys ? { keys: options.keys } : {}),
    fetch: (call: FetchCall, _n, first) => {
      const request =
        current === 'operation' ? first : readWebV7Request(f.store as unknown as WebStore, current).request;
      return Response.json(
        call.tool === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request),
      );
    },
  });
  installReplyEnds(f.store);
  const executor = new WebProviderExecutor(f.store as unknown as WebStore, f.clock, f.runner, {
    hold: () => {},
    settled: async () => {},
  });
  t.after(() => executor.close());
  /** One pass of the alarm, then `ms` of the fake clock. */
  const tick = async (ms: number) => {
    executor.managedPass('hypothesis');
    await new Promise((resolve) => setTimeout(resolve, 5));
    f.advance(ms);
  };
  /** The player sends a message now: a new queued reply whose clocks start at the fake time. */
  const send = (id: string) => {
    f.addOperation(id, `消息 ${id}`, 'deepseek');
    f.store.run(
      'UPDATE web_operations SET created_at=?,text_queued_at=?,deadline_at=? WHERE id=?',
      f.clock.now(),
      f.clock.now(),
      f.clock.now() + WEB_LIMITS.operationDeadlineMs,
      id,
    );
    current = id;
  };
  const rows = () =>
    f
      .all<{
        id: string;
        status: string;
        created: number;
        code: string | null;
        stage: string | null;
        detail: string | null;
      }>(
        `SELECT o.id,o.status,o.created_at created,e.code,e.stage,e.detail FROM web_operations o
        LEFT JOIN web_reply_ends e ON e.operation_id=o.id AND e.outcome IS NOT NULL ORDER BY o.created_at,o.id`,
      )
      .map((row) => ({ ...row }));
  return { f, tick, send, rows, startEpoch: f.clock.now() };
}
/** A message every two minutes for `hours` hours; returns what happened to each. */
async function play(c: ReturnType<typeof conversation>, hours: number, first = 0) {
  for (let i = first; i < (hours * 60) / 2; i++) {
    c.send(`m${i}`);
    for (let k = 0; k < 12; k++) await c.tick(10_000);
  }
  return c.rows().filter((row) => row.id.startsWith('m'));
}
const minutesSince = (c: { startEpoch: number }, at: number) => Math.round((at - c.startEpoch) / MINUTE);

// ---- (a) one stuck reply in the player's lane ----------------------------------------------------------------------------------

for (const stuck of ['retryable_failed', 'ready_to_publish', 'text_ready'] as const)
  test(`(a) a reply stuck as ${stuck} blocks the later ones only until its own deadline (about five minutes), then replies flow for hours`, async (t) => {
    const c = conversation(t);
    c.f.store.run(
      'UPDATE web_operations SET status=?,stage_version=stage_version+1,created_at=?,deadline_at=? WHERE id=?',
      stuck,
      c.f.clock.now(),
      c.f.clock.now() + WEB_LIMITS.operationDeadlineMs,
      'operation',
    );
    c.f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
    const rows = await play(c, 3);
    const failed = rows.filter((row) => row.status !== 'published');
    assert.ok(
      failed.length >= 1 && failed.length <= 3,
      `only the replies sent while it was stuck fail (${failed.length})`,
    );
    for (const row of failed) {
      assert.ok(minutesSince(c, row.created) <= 6, 'every failure was sent in the first six minutes');
      assert.equal(row.code, 'QUEUE_LANE_BUSY');
      assert.equal(row.stage, 'queue');
      assert.equal(row.detail, 'PLAYER');
    }
    assert.equal(rows.at(-1)!.status, 'published', 'three hours later replies still flow');
    assert.equal(rows.filter((row) => row.status === 'published').length, rows.length - failed.length);
    const stuckEnd = c.f.get<{ status: string }>("SELECT status FROM web_operations WHERE id='operation'")!.status;
    assert.equal(stuckEnd, 'failed', 'the stuck reply itself ended at its deadline');
  });

// ---- (b) the request of a long conversation, and a refusal while it is built ----------------------------------------------------

test('(b) a conversation of 150 replies with a topic each keeps a bounded request (it plateaus; nothing grows past the caps)', async (t) => {
  let topic = 0;
  // the reviewer adds one topic per reply, citing the turn's bubbles: memory grows like a player who talks a lot
  const fetchWithTopics = (
    call: FetchCall,
    request: Parameters<typeof acceptedAuditEnvelope>[0] & { requiredMessageIds: string[] },
  ) => {
    if (call.tool === 'submit_dialogue_draft') return Response.json(draftEnvelope(request));
    const envelope = acceptedAuditEnvelope(request);
    const fn = envelope.choices[0]!.message.tool_calls[0]!.function;
    fn.arguments = JSON.stringify({
      ...JSON.parse(fn.arguments),
      topics: [
        {
          key: `话题${topic++}`,
          memoryId: null,
          summary: '玩家聊到了一件事。'.repeat(8),
          importance: 5,
          sourceKind: 'player_statement',
          evidenceMessageIds: request.requiredMessageIds,
        },
      ],
    });
    return Response.json(envelope);
  };
  const f = modelFixture(t, {
    chosen: null,
    fetch: (call, _n, first) => {
      const request =
        current === 'operation' ? first : readWebV7Request(f.store as unknown as WebStore, current).request;
      return fetchWithTopics(call, request);
    },
  });
  let current = 'operation';
  await f.runText();
  await f.finishReply('operation');
  const sizes: number[] = [];
  for (let i = 1; i <= 150; i++) {
    f.addOperation(`t${i}`, `第${i}条消息，今天天气不错，我们去散步吧${i}`, 'deepseek');
    f.store.run(
      'UPDATE web_operations SET created_at=?,text_queued_at=?,deadline_at=? WHERE id=?',
      f.clock.now(),
      f.clock.now(),
      f.clock.now() + 300_000,
      `t${i}`,
    );
    current = `t${i}`;
    f.queue.renewCoordinator(f.lease);
    await f.runText();
    sizes.push(
      f.get<{ n: number }>('SELECT length(request_json) n FROM web_v7_requests WHERE operation_id=?', `t${i}`)!.n,
    );
    f.queue.renewCoordinator(f.lease);
    await f.finishReply(`t${i}`);
    f.advance(4_000);
  }
  assert.equal(f.get<{ status: string }>("SELECT status FROM web_operations WHERE id='t150'")!.status, 'published');
  assert.ok(
    sizes[149]! < 40_000,
    `the 150th request is ${sizes[149]} bytes, far below the 200,000 character context cap`,
  );
  assert.ok(sizes[149]! <= sizes[59]! * 1.1, 'the request stopped growing long before the 150th reply');
});

test('(b) memory kept for a topic without an episode is skipped with a logged code: every reply is still written', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'log', (line: unknown) => void logged.push(String(line)));
  const c = conversation(t);
  c.f.store.run("UPDATE web_operations SET status='cancelled',stage_version=stage_version+1 WHERE id='operation'");
  c.f.store.run(
    "INSERT INTO memory_topics(world_id,conversation_id,character_id,topic_key,tier,player_mentions,last_seen,active_until) VALUES ('world','conversation','character','topic','short',0,?,?)",
    NOW,
    NOW + 1,
  );
  c.f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  const rows = await play(c, 1);
  assert.equal(rows.length, 30);
  assert.ok(
    rows.every((row) => row.status === 'published'),
    'the broken item is left out, the reply is not refused',
  );
  assert.ok(
    logged.some((line) => line.includes('web_request_skipped') && line.includes('WEB_V7_MEMORY_SOURCE_UNTRUSTED')),
  );
  assert.equal(
    logged.some((line) => line.includes('topic')),
    false,
    'the log carries codes and counts only',
  );
});

test('(b) a claim that refuses while the request is frozen ends that reply once; the next message starts clean', async (t) => {
  const c = conversation(t);
  c.f.store.run("UPDATE web_operations SET status='cancelled',stage_version=stage_version+1 WHERE id='operation'");
  c.f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  c.send('m0');
  const relationship = c.f.get<{ relationship: string }>(
    "SELECT relationship FROM world_characters WHERE world_id='world' AND character_id='character'",
  )!.relationship;
  // the character of the world is gone: the frozen request cannot be built
  c.f.store.run('PRAGMA foreign_keys=OFF');
  c.f.store.run("DELETE FROM world_characters WHERE world_id='world' AND character_id='character'");
  c.f.store.run('PRAGMA foreign_keys=ON');
  for (let k = 0; k < 4; k++) await c.tick(10_000);
  const first = c.rows().find((row) => row.id === 'm0')!;
  assert.deepEqual(
    [first.status, first.code, first.stage, first.detail],
    ['failed', 'DISPATCH_REFUSED', 'dispatch', 'WEB_CHARACTER_UNAVAILABLE'],
    'it failed at once, not at its deadline',
  );
  assert.equal(c.f.calls.length, 0, 'no model was called');
  c.f.store.run(
    "INSERT INTO world_characters(world_id,character_id,relationship) VALUES ('world','character',?)",
    relationship,
  );
  c.send('m1');
  for (let k = 0; k < 12; k++) await c.tick(10_000);
  assert.equal(c.rows().find((row) => row.id === 'm1')!.status, 'published', 'the next message is not blocked by it');
});

// ---- (c) the player's model choice -----------------------------------------------------------------------------------------------

for (const [name, options] of [
  ['the chosen model has no key', { chosen: 'xai' as const, keys: {} }],
  ['the chosen model is not offered any more', { chosen: 'gemini' as const }],
] as const)
  test(`(c) ${name}: the reply is still written (by the house model), it is not refused before dispatch`, async (t) => {
    const c = conversation(t, options);
    if (name.includes('not offered')) Object.assign(c.f.store, { playerModelChoice: ['deepseek'] });
    c.f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
    for (let i = 0; i < 40; i++) await c.tick(2_000);
    assert.equal(
      c.f.get<{ status: string }>("SELECT status FROM web_operations WHERE id='operation'")!.status,
      'published',
    );
    assert.ok(c.f.calls.length >= 2);
  });

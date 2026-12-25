import assert from 'node:assert/strict';
import test from 'node:test';
import { DomainError } from '../../../../packages/domain/errors.ts';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import { webProviderNextDueSource } from '../../../../apps/server/cloudflare/web-executor.ts';
import { WebDispatchLedger } from '../../../../apps/server/budget/web-dispatch-ledger.ts';
import { installReplyEnds, replyEndsInstalled } from '../../../../apps/server/budget/web-reply-ends-schema.ts';
import { readFailedReplies, readReplyEndsWeek } from '../../../../apps/server/admin/web-failed-replies.ts';
import { countReplyHour, recordReplyEnd, recordWorkerEvent } from '../../../../apps/server/budget/web-reply-ends.ts';
import { WebAlerts, memoryAlertState } from '../../../../apps/server/cloudflare/web-alerts.ts';
import { WEB_CONCURRENCY_LIBRARY_DEFAULT } from '../../../../config/web-concurrency.ts';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import { modelFixture, NOW } from '../../fixtures/model-choice.ts';
import type { WebRuntimeStore as WebStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';

type Fixture = ReturnType<typeof modelFixture>;
type Call = Parameters<Parameters<typeof modelFixture>[1]['fetch']>[0];
type Request = Parameters<Parameters<typeof modelFixture>[1]['fetch']>[2];
const answer = (call: Call, _n: number, request: Request) =>
  Response.json(call.tool === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request));

type End = {
  outcome: string;
  code: string;
  stage: string;
  detail: string | null;
  provider: string;
  guard_refused: number;
  queue_ms: number;
  run_ms: number;
};
const endOf = (f: Fixture, id = 'operation') =>
  f.get<End>('SELECT * FROM web_reply_ends WHERE operation_id=? AND outcome IS NOT NULL', id);
const hoursOf = (f: Fixture) =>
  f
    .all<{ kind: string; code: string; stage: string; n: number }>(
      'SELECT kind,code,stage,n FROM web_reply_hours ORDER BY kind,code,stage',
    )
    .map((row) => ({ ...row }));
const statusOf = (f: Fixture, id = 'operation') =>
  f.get<{ status: string }>('SELECT status FROM web_operations WHERE id=?', id)!.status;
const fixture = (t: test.TestContext, fetch: Parameters<typeof modelFixture>[1]['fetch'] = answer) => {
  const f = modelFixture(t, { chosen: null, fetch });
  installReplyEnds(f.store);
  return f;
};
/** Managed passes as the business object's alarm runs them, a new executor each time (the fixture's own lease ends first). */
async function passes(f: Fixture, count = 1, step = 0) {
  f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  for (let i = 0; i < count; i++) {
    const executor = new WebProviderExecutor(f.store as unknown as WebStore, f.clock, f.runner, {
      hold: () => {},
      settled: async () => {},
    });
    try {
      executor.managedPass('test');
      await new Promise((resolve) => setTimeout(resolve, 5));
    } finally {
      await executor.close();
    }
    f.advance(step);
  }
}
/** Only fixed words, counts and times: no id of a player, world, conversation or operation, no text. */
function assertAnonymous(f: Fixture) {
  const text = JSON.stringify([f.all('SELECT * FROM web_reply_ends'), f.all('SELECT * FROM web_reply_hours')]);
  for (const secret of ['principal', 'player', 'world', 'conversation', 'input', '合成'])
    assert.equal(text.includes(secret), false, `no "${secret}" in the end record`);
}
/** Another reply of the same player, held in a state the claim counts as active, so the main reply cannot start. */
function blockLane(f: Fixture) {
  f.addOperation('blocker', 'first', 'deepseek');
  f.store.run("UPDATE web_operations SET status='retryable_failed',stage_version=stage_version+1 WHERE id='blocker'");
}

// ---- the runtime step --------------------------------------------------------------------------------------------------------

test('the step installs once, is idempotent, and stops on a changed digest or a stray table of its exact name', (t) => {
  const f = modelFixture(t, { chosen: null, fetch: answer });
  assert.equal(replyEndsInstalled(f.store), false);
  installReplyEnds(f.store);
  installReplyEnds(f.store);
  assert.equal(replyEndsInstalled(f.store), true);
  f.store.run("UPDATE web_reply_ends_schema SET sha256='0'");
  assert.throws(() => installReplyEnds(f.store), /WEB_REPLY_ENDS_SCHEMA_MISMATCH/);
});

test('a table of the same prefix that belongs to another step does not stop the step (exact names only)', (t) => {
  const f = modelFixture(t, { chosen: null, fetch: answer });
  f.store.db.exec('CREATE TABLE web_reply_ends_other(x INTEGER)');
  installReplyEnds(f.store);
  assert.equal(replyEndsInstalled(f.store), true);
  const own = new WebDispatchLedger(f.store as unknown as WebStore, f.clock);
  assert.ok(own, 'the ledger still opens');
});

test('an exact-name table without the marker stops the step', (t) => {
  const f = modelFixture(t, { chosen: null, fetch: answer });
  f.store.db.exec('CREATE TABLE web_reply_hours(x INTEGER)');
  assert.throws(() => installReplyEnds(f.store), /WEB_REPLY_ENDS_SCHEMA_MISMATCH/);
});

// ---- queue ends --------------------------------------------------------------------------------------------------------------

/** `id` got as far as a text claim, so it really held the player's lane. */
function started(f: Fixture, id: string) {
  f.store.run(
    'INSERT INTO web_operation_metrics(operation_id,day,text_started_at) VALUES (?,?,?)',
    id,
    '2027-01-01',
    f.clock.now(),
  );
}
const cancel = (f: Fixture, id: string) => {
  const ledger = new WebDispatchLedger(f.store as unknown as WebStore, f.clock);
  // the lease of an earlier pass has run out by the time the test cancels
  f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  ledger.terminate(f.queue.acquireCoordinator('test'), ledger.fence(id), 'principal', 'cancelled', 'cancel');
};
const noTextSlot = (f: Fixture) =>
  Object.assign(f.store, { concurrency: { ...WEB_CONCURRENCY_LIBRARY_DEFAULT, maxTextRunning: 0 } });

test("queue: the wait behind the player's own reply is not counted; the queue wait starts when that reply ends", async (t) => {
  const f = fixture(t);
  noTextSlot(f);
  blockLane(f);
  started(f, 'blocker');
  f.store.run("UPDATE web_operations SET deadline_at=? WHERE id IN ('operation','blocker')", NOW + 900_000);
  f.advance(WEB_LIMITS.queueWaitMs * 2);
  cancel(f, 'blocker');
  // one more coordinator lease passes before this pass: still inside the queue wait, counted from the cancel
  f.advance(WEB_LIMITS.queueWaitMs - 2 * WEB_LIMITS.coordinatorLeaseMs);
  await passes(f, 1);
  assert.equal(statusOf(f), 'queued', 'less than the queue wait since the lane was freed');
  await passes(f, 1);
  assert.deepEqual([statusOf(f), endOf(f)!.code], ['failed', 'QUEUE_NO_SLOT'], 'the other queue limits still apply');
});

test("queue: a reply that waited longer than the queue wait behind the player's running reply is then answered", async (t) => {
  const f = fixture(t);
  blockLane(f);
  started(f, 'blocker');
  f.store.run("UPDATE web_operations SET deadline_at=? WHERE id IN ('operation','blocker')", NOW + 900_000);
  f.advance(WEB_LIMITS.queueWaitMs * 2);
  await passes(f, 1);
  assert.equal(statusOf(f), 'queued', "waiting behind the player's own reply does not age it out");
  const due = webProviderNextDueSource(f.store as unknown as WebStore, f.clock.now(), true);
  assert.notEqual(due?.source, 'queue-deadline', 'no wake for a wait that is not running');
  cancel(f, 'blocker');
  await passes(f, 3, 1_000);
  assert.equal(statusOf(f), 'published');
});

test('queue: a reply of the player that ended without ever starting does not restart the wait', async (t) => {
  const f = fixture(t);
  noTextSlot(f);
  f.addOperation('unstarted', 'first', 'deepseek');
  f.advance(10_000);
  cancel(f, 'unstarted');
  await passes(f, 1);
  assert.deepEqual([statusOf(f), endOf(f)!.code], ['failed', 'QUEUE_NO_SLOT']);
});

test('queue: the lane is held for the whole life of a reply -> QUEUE_LANE_BUSY (PLAYER) at its deadline, not before', async (t) => {
  const f = fixture(t);
  blockLane(f);
  f.store.run("UPDATE web_operations SET deadline_at=? WHERE id='blocker'", NOW + 900_000);
  f.advance(WEB_LIMITS.queueWaitMs + 1);
  await passes(f, 1);
  assert.equal(statusOf(f), 'queued', "waiting behind the player's own reply does not age it out");
  f.advance(WEB_LIMITS.operationDeadlineMs);
  await passes(f, 1);
  assert.equal(statusOf(f), 'failed');
  assert.deepEqual(
    { code: endOf(f)!.code, stage: endOf(f)!.stage, detail: endOf(f)!.detail, provider: endOf(f)!.provider },
    { code: 'QUEUE_LANE_BUSY', stage: 'queue', detail: 'PLAYER', provider: 'none' },
  );
  assert.deepEqual(hoursOf(f), [{ kind: 'failed', code: 'QUEUE_LANE_BUSY', stage: 'queue', n: 1 }]);
  assertAnonymous(f);
});

test('queue: no free text slot -> QUEUE_NO_SLOT', async (t) => {
  const f = fixture(t);
  Object.assign(f.store, { concurrency: { ...WEB_CONCURRENCY_LIBRARY_DEFAULT, maxTextRunning: 0 } });
  await passes(f, 1);
  assert.equal(statusOf(f), 'queued');
  f.advance(WEB_LIMITS.queueWaitMs + 1);
  await passes(f, 1);
  assert.deepEqual([endOf(f)!.code, endOf(f)!.stage], ['QUEUE_NO_SLOT', 'queue']);
});

test('queue: an earlier reply of the player waits out a provider backoff -> QUEUE_RATE_LIMIT_BACKOFF', async (t) => {
  const f = fixture(t);
  f.addOperation('earlier', 'first', 'deepseek');
  f.store.run("UPDATE web_operations SET admission_seq=9 WHERE id='operation'");
  f.store.run("UPDATE web_operations SET text_queued_at=? WHERE id='earlier'", NOW + 200_000);
  await passes(f, 1);
  assert.equal(statusOf(f), 'queued');
  f.advance(WEB_LIMITS.queueWaitMs + 1);
  await passes(f, 1);
  assert.deepEqual([endOf(f)!.code, endOf(f)!.stage], ['QUEUE_RATE_LIMIT_BACKOFF', 'queue']);
});

test('queue: queued past the wait with no named cause -> QUEUE_WAIT_EXPIRED', async (t) => {
  const f = fixture(t);
  f.store.run("UPDATE web_operations SET text_queued_at=? WHERE id='operation'", NOW + 1_000_000);
  await passes(f, 1);
  f.advance(WEB_LIMITS.queueWaitMs + 2_000_000);
  await passes(f, 1);
  assert.equal(statusOf(f), 'failed');
  assert.equal(endOf(f)!.stage, 'queue');
  assert.match(endOf(f)!.code, /^(QUEUE_WAIT_EXPIRED|DEADLINE_EXPIRED)$/);
});

test('queue: the whole deadline runs out while it waits to be queued -> DEADLINE_EXPIRED at the queue', async (t) => {
  const f = fixture(t);
  f.store.run("UPDATE web_operations SET text_queued_at=? WHERE id='operation'", NOW + 295_000);
  f.advance(270_000);
  await passes(f, 1);
  assert.equal(statusOf(f), 'failed');
  assert.deepEqual([endOf(f)!.code, endOf(f)!.stage], ['DEADLINE_EXPIRED', 'queue']);
});

// ---- cancel, forced end, recovery -------------------------------------------------------------------------------------------

test('cancel by the player is a cancelled end (PLAYER_CANCELLED), counted as cancelled and not as failed', (t) => {
  const f = fixture(t);
  const ledger = new WebDispatchLedger(f.store as unknown as WebStore, f.clock);
  ledger.terminate(f.lease, ledger.fence('operation'), 'principal', 'cancelled', 'cancel');
  assert.equal(statusOf(f), 'cancelled');
  assert.deepEqual(
    { outcome: endOf(f)!.outcome, code: endOf(f)!.code, stage: endOf(f)!.stage },
    { outcome: 'cancelled', code: 'PLAYER_CANCELLED', stage: 'queue' },
  );
  assert.deepEqual(hoursOf(f), [{ kind: 'cancelled', code: 'PLAYER_CANCELLED', stage: 'queue', n: 1 }]);
});

test('the first end is the truth: a second end of the same reply neither rewrites it nor counts again', (t) => {
  const f = fixture(t);
  const ledger = new WebDispatchLedger(f.store as unknown as WebStore, f.clock);
  ledger.terminate(f.lease, ledger.fence('operation'), 'principal', 'cancelled', 'cancel');
  const before = endOf(f);
  f.advance(10);
  try {
    ledger.terminate(f.lease, ledger.fence('operation'), 'principal', 'failed', 'expired');
  } catch {
    // an ended reply may refuse a second end; either way the record stays
  }
  assert.deepEqual(endOf(f), before);
  assert.equal(hoursOf(f).length, 1);
});

test('a reply that could not end the normal way is forced to end: END_FORCED at end-reconcile, with the refusal as the detail', async (t) => {
  const f = fixture(t);
  // its quota was released without the reply ending: the normal terminate refuses it
  f.store.run("UPDATE web_operations SET quota_state='released',stage_version=stage_version+1 WHERE id='operation'");
  f.advance(300_001);
  await passes(f, 3, 1000);
  assert.equal(statusOf(f), 'failed');
  assert.equal(endOf(f)!.code, 'END_FORCED');
  assert.equal(endOf(f)!.stage, 'end-reconcile');
  assert.match(endOf(f)!.detail ?? '', /^[A-Z_]+$/);
});

test('a claim that sent nothing and lost its lease -> RECOVERED_NOT_SENT at the draft stage', async (t) => {
  const f = fixture(t);
  f.queue.claimText(f.lease, 'text-worker');
  f.advance(400_000);
  await passes(f, 2, 1000);
  assert.equal(statusOf(f), 'failed');
  assert.deepEqual([endOf(f)!.code, endOf(f)!.stage, endOf(f)!.provider], ['RECOVERED_NOT_SENT', 'draft', 'none']);
});

// ---- dispatch and budget refusals ------------------------------------------------------------------------------------------

test('the budget guard refuses before the call, again and again -> RECOVERED_NOT_SENT at budget, the guard refusal is the detail, provider none', async (t) => {
  const f = fixture(t);
  f.budget.beginAttempt = () => {
    throw new DomainError('WEB_BUDGET_UNAVAILABLE');
  };
  await passes(f, 8, 20_000);
  assert.equal(statusOf(f), 'failed');
  const end = endOf(f)!;
  assert.deepEqual(
    { code: end.code, stage: end.stage, detail: end.detail, guard: end.guard_refused, provider: end.provider },
    { code: 'RECOVERED_NOT_SENT', stage: 'budget', detail: 'WEB_BUDGET_UNAVAILABLE', guard: 1, provider: 'none' },
  );
  assert.equal(f.calls.length, 0, 'no provider was called');
  assertAnonymous(f);
});

test('a claim that refuses while the request is frozen -> DISPATCH_REFUSED at dispatch with the refusal as the detail, once', async (t) => {
  const f = fixture(t);
  f.store.run("UPDATE web_operations SET status='cancelled',stage_version=stage_version+1 WHERE id='operation'");
  f.addOperation('late', 'second', 'deepseek');
  // the character of the world is gone: the frozen request cannot be built
  f.store.run('PRAGMA foreign_keys=OFF');
  f.store.run("DELETE FROM world_characters WHERE world_id='world' AND character_id='character'");
  f.store.run('PRAGMA foreign_keys=ON');
  await passes(f, 2, 10_000);
  assert.equal(statusOf(f, 'late'), 'failed', 'the reply ended at the refusal, not at its deadline');
  const end = endOf(f, 'late')!;
  assert.deepEqual(
    { code: end.code, stage: end.stage, detail: end.detail, guard: end.guard_refused },
    { code: 'DISPATCH_REFUSED', stage: 'dispatch', detail: 'WEB_CHARACTER_UNAVAILABLE', guard: 0 },
  );
  assert.equal(
    f.get<{ n: number }>("SELECT count(*) n FROM web_reply_ends WHERE operation_id='late'")!.n,
    1,
    'one end record, however many passes followed',
  );
  assert.equal(f.calls.length, 0, 'no model was called');
});

// ---- provider ends ---------------------------------------------------------------------------------------------------------

test('a draft call that ends without a usable answer -> PROVIDER_UNCONFIRMED at draft, never retried', async (t) => {
  const f = fixture(t, () => new Response('{"error":"x"}', { status: 500 }));
  for (let i = 0; i < 6; i++) await passes(f, 1, 1000);
  assert.equal(statusOf(f), 'failed');
  const end = endOf(f)!;
  assert.deepEqual([end.code, end.stage, end.provider], ['PROVIDER_UNCONFIRMED', 'draft', 'deepseek']);
  assert.equal(f.calls.length, 1, 'an unconfirmed call is not sent again');
});

test('a draft call the provider turns away with a rate limit -> PROVIDER_CALL_FAILED at draft, the provider code is the detail', async (t) => {
  const f = fixture(t, () => new Response('{"error":"rate"}', { status: 429 }));
  for (let i = 0; i < 12; i++) await passes(f, 1, 8000);
  assert.equal(statusOf(f), 'failed');
  const end = endOf(f)!;
  assert.deepEqual(
    [end.code, end.stage, end.detail, end.provider],
    ['PROVIDER_CALL_FAILED', 'draft', 'DEEPSEEK_RATE_LIMITED:429', 'deepseek'],
  );
});

test('a review call the provider refuses with a 400 -> PROVIDER_CALL_FAILED at review (nothing ran), the status is the detail', async (t) => {
  const f = fixture(t, (call, _n, request) =>
    call.tool === 'submit_dialogue_draft' ? Response.json(draftEnvelope(request)) : new Response('x', { status: 400 }),
  );
  for (let i = 0; i < 12; i++) await passes(f, 1, 8000);
  assert.equal(statusOf(f), 'failed');
  assert.deepEqual(
    [endOf(f)!.code, endOf(f)!.stage, endOf(f)!.detail],
    ['PROVIDER_CALL_FAILED', 'review', 'DEEPSEEK_REQUEST_REJECTED:400'],
  );
});

test('every model of the chain failed before it could be sent -> PROVIDER_CHAIN_EXHAUSTED', (t) => {
  const f = fixture(t);
  const claim = f.queue.claimText(f.lease, 'text-worker')!;
  new WebDispatchLedger(f.store as unknown as WebStore, f.clock).failChainExhausted(claim);
  assert.equal(statusOf(f), 'failed');
  assert.deepEqual(
    [endOf(f)!.code, endOf(f)!.stage, endOf(f)!.provider],
    ['PROVIDER_CHAIN_EXHAUSTED', 'draft', 'none'],
  );
});

test('a reply left in the old unknown state is ended by the next pass: PROVIDER_UNCONFIRMED at end-reconcile', async (t) => {
  const f = fixture(t);
  f.store.run("UPDATE web_operations SET status='unknown',stage_version=stage_version+1 WHERE id='operation'");
  await passes(f, 1);
  assert.equal(statusOf(f), 'failed');
  assert.deepEqual([endOf(f)!.code, endOf(f)!.stage], ['PROVIDER_UNCONFIRMED', 'end-reconcile']);
});

test('voice: a reviewed reply that waited too long for a voice slot -> AUDIO_WAIT_EXPIRED at voice', async (t) => {
  const f = fixture(t);
  await f.runText();
  assert.match(statusOf(f), /^(text_ready|audio_pending)$/);
  f.store.run(
    "UPDATE web_operations SET audio_wait_started_at=?,audio_wait_used_ms=0,stage_version=stage_version+1 WHERE id='operation'",
    NOW - 3_600_000,
  );
  const ledger = new WebDispatchLedger(f.store as unknown as WebStore, f.clock);
  ledger.terminate(f.lease, ledger.fence('operation'), 'principal', 'failed', 'expired');
  assert.deepEqual([endOf(f)!.code, endOf(f)!.stage], ['AUDIO_WAIT_EXPIRED', 'voice']);
});

// ---- worker events and hour counts --------------------------------------------------------------------------------------------

test('breaker and alarm events are counted in their hour, with the cool-down or wait and no id', (t) => {
  const f = fixture(t);
  recordWorkerEvent(f.store, NOW, { event: 'web_budget_breaker_open', coolDownMs: 30_000 } as never);
  recordWorkerEvent(f.store, NOW + 1000, { event: 'web_budget_breaker_open', coolDownMs: 60_000 } as never);
  recordWorkerEvent(f.store, NOW, {
    event: 'web_alarm_no_progress',
    source: 'turns,retention',
    waitMs: 300_000,
  } as never);
  const rows = f
    .all<{ kind: string; code: string; stage: string; n: number; run_ms_max: number }>(
      'SELECT kind,code,stage,n,run_ms_max FROM web_reply_hours ORDER BY kind',
    )
    .map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { kind: 'alarm_no_progress', code: 'turns,retention', stage: 'queue', n: 1, run_ms_max: 300_000 },
    { kind: 'breaker_open', code: 'WEB_BUDGET_BREAKER_OPEN', stage: 'budget', n: 2, run_ms_max: 60_000 },
  ]);
  countReplyHour(f.store, NOW, 'batch_refused', 'x y', 'batching');
  assert.equal(
    f.all('SELECT 1 FROM web_reply_hours WHERE kind=?', 'batch_refused').length,
    1,
    'a code that is not a word is stored as a safe one',
  );
});

// ---- the hourly failure-rate mail ----------------------------------------------------------------------------------------------

test('alert: the failure-rate mail names the most frequent end codes and stages; a reply with no record is counted as 未记录', async (t) => {
  const f = fixture(t);
  const ids = Array.from({ length: 12 }, (_, i) => `r${i}`);
  for (const id of ids) {
    f.addOperation(id, `msg ${id}`, 'deepseek');
    f.store.run('UPDATE web_operations SET created_at=? WHERE id=?', NOW - 1000, id);
  }
  const finish = (id: string, status: 'published' | 'failed') =>
    f.store.run('UPDATE web_operations SET status=?,stage_version=stage_version+1 WHERE id=?', status, id);
  for (const id of ids.slice(0, 7)) finish(id, 'published');
  for (const id of ids.slice(7)) finish(id, 'failed');
  // r7, r8, r9 waited in the queue behind the player's other reply; r10 had a call without an answer; r11 has no record (an older row)
  blockLane(f);
  for (const id of ['r7', 'r8', 'r9'])
    recordReplyEnd(f.store, {
      operationId: id,
      now: NOW,
      from: 'queued',
      cause: { reason: 'expired', byQueueWait: true },
    });
  recordReplyEnd(f.store, {
    operationId: 'r10',
    now: NOW,
    from: 'text_running',
    cause: { reason: 'call_unconfirmed' },
  });
  const mails: { subject: string; text: string }[] = [];
  const alerts = new WebAlerts({
    store: f.store as never,
    clock: { now: () => NOW },
    config: {
      to: 'owner@example.com',
      errorsPerHour: 100,
      dailySpendMicros: 10_000_000_000,
      budgetPercent: 80,
      validationFailPercent: 20,
      validationMinSamples: 10,
      digestHourUtc: 23,
    },
    mail: { send: async (message) => void mails.push(message) },
    state: memoryAlertState(),
    budget: async () => [],
    emailDailyCap: null,
  });
  assert.deepEqual((await alerts.check()).sent, ['validation-rate']);
  const text = mails[0]!.text;
  assert.match(text, /最近一小时有 5\/12 条回复没能生成/);
  assert.match(text, /结束原因（前 5）：QUEUE_LANE_BUSY 3 条、PROVIDER_UNCONFIRMED 1 条、未记录 1 条。/);
  assert.match(text, /结束阶段（前 5）：排队 3 条、未记录 1 条、草稿 1 条。/);
  assert.doesNotMatch(text, /@|[a-f0-9]{16,}|principal|conversation/);
});

// ---- the admin diagnostic and the 7-day counts ------------------------------------------------------------------------------

/** A reply of the fixture's player that failed `agoMs` ago, as an old row looks: status and times only. */
function oldFailure(f: Fixture, id: string, conversation: string, at: number, status: 'failed' | 'unknown' = 'failed') {
  f.store.run(
    `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery,proactive)
    VALUES (?,'world',?,'player','player','x',?,'text',0)`,
    `in-${id}`,
    conversation,
    at,
  );
  f.store.run(
    `INSERT INTO web_operations(id,principal_id,request_id,payload_hash,world_id,conversation_id,character_id,input_message_id,
    ip_window_id,status,quota_state,created_at,deadline_at,metering_type,text_queued_at,admission_seq)
    VALUES (?,'principal',?,'p','world',?,'character',?,NULL,?,'released',?,?,'entitled',?,?)`,
    id,
    `rq-${id}`,
    conversation,
    `in-${id}`,
    status,
    at,
    at + 300_000,
    at,
    1000 + Number(id.replace(/\D/g, '')),
  );
}

test('diagnostic: explains failed replies that have no end record, per conversation (C1, C2, …), with no id and no content', (t) => {
  const f = modelFixture(t, { chosen: 'deepseek', fetch: answer });
  f.store.run("INSERT INTO conversations(world_id,id,kind) VALUES ('world','other','group')");
  // the fixture's own reply is not part of the picture
  f.store.run("UPDATE web_operations SET status='published',stage_version=stage_version+1 WHERE id='operation'");
  const T = NOW + 3_600_000;
  // conversation one: four failed replies, three minutes apart, none reached a call
  oldFailure(f, 'f1', 'conversation', T);
  oldFailure(f, 'f2', 'conversation', T + 180_000);
  oldFailure(f, 'f3', 'conversation', T + 360_000);
  oldFailure(f, 'f4', 'conversation', T + 540_000);
  f.store.run(
    "INSERT INTO web_operation_models(operation_id,chosen,voice,points_charged,price_version,created_at) VALUES ('f1','gemini',1,0,1,?)",
    T,
  );
  // conversation two: one reply whose draft call is unconfirmed
  oldFailure(f, 'f5', 'other', T + 100_000, 'unknown');
  const view = readFailedReplies(f.store, T + 3_600_000);
  assert.equal(view.rows.length, 5);
  assert.equal(view.truncated, false);
  const labels = new Set(view.rows.map((row) => row.conversation));
  assert.deepEqual([...labels].sort(), ['C1', 'C2']);
  assert.ok([...labels].every((label) => /^C\d+$/.test(label)));
  const c1 = view.rows.filter((row) => row.conversation === 'C1').reverse();
  assert.deepEqual(
    c1.map((row) => row.sincePreviousMs),
    [null, 180_000, 180_000, 180_000],
    'the gap to the previous failure of the same conversation',
  );
  assert.ok(c1.every((row) => row.endCode === null && row.endedAtKind === 'estimated' && row.lastStage === 'queue'));
  assert.deepEqual(
    c1.map((row) => row.chosenModel),
    ['gemini', null, null, null],
    'the player model choice frozen at admission, where one was',
  );
  assert.ok(
    c1.every((row) => row.writer === null && row.quota === 'released'),
    'never frozen: the reply never reached a call',
  );
  assert.ok(c1.every((row) => row.lengthBucket === '<20'));
  assert.deepEqual(
    c1.map((row) => row.openAtAdmission),
    [0, 1, 1, 0],
    "the player's reply of the other conversation (结果未知) was still open from 100 s to its deadline at 400 s, and the lane is the player's",
  );
  const summary = view.conversations.find((c) => c.conversation === 'C1')!;
  assert.deepEqual(
    { failed: summary.failed, published: summary.published, longestRun: summary.longestRun, codes: summary.codes },
    { failed: 4, published: 0, longestRun: 4, codes: [{ code: null, n: 4 }] },
  );
  const text = JSON.stringify(view);
  for (const secret of ['principal', 'player', 'world', 'in-f', 'rq-f', '"x"', 'fixture-instance'])
    assert.equal(text.includes(secret), false, `no "${secret}" in the diagnostic`);
});

test('diagnostic: a reply with an end record shows it (code, stage, detail, guard, times) as recorded, not estimated', async (t) => {
  const f = fixture(t);
  f.store.run("UPDATE web_operations SET status='cancelled',stage_version=stage_version+1 WHERE id='operation'");
  f.addOperation('late', 'second', 'deepseek');
  // the character of the world is gone: the frozen request cannot be built
  f.store.run('PRAGMA foreign_keys=OFF');
  f.store.run("DELETE FROM world_characters WHERE world_id='world' AND character_id='character'");
  f.store.run('PRAGMA foreign_keys=ON');
  await passes(f, 2, 10_000);
  const view = readFailedReplies(f.store, NOW + 3_600_000);
  const row = view.rows.find((r) => r.endCode !== null)!;
  assert.deepEqual(
    {
      endCode: row.endCode,
      endStage: row.endStage,
      endDetail: row.endDetail,
      kind: row.endedAtKind,
      guard: row.guardRefused,
    },
    {
      endCode: 'DISPATCH_REFUSED',
      endStage: 'dispatch',
      endDetail: 'WEB_CHARACTER_UNAVAILABLE',
      kind: 'recorded',
      guard: false,
    },
  );
});

test('7 days: counts per UTC day and the most frequent codes with their stage and average run time, events with their longest duration', (t) => {
  const f = fixture(t);
  const day = (n: number) => NOW - n * 86_400_000;
  countReplyHour(f.store, day(0), 'failed', 'QUEUE_LANE_BUSY', 'queue', 60_000, 0);
  countReplyHour(f.store, day(0), 'failed', 'QUEUE_LANE_BUSY', 'queue', 60_000, 0);
  countReplyHour(f.store, day(1), 'failed', 'PROVIDER_UNCONFIRMED', 'review', 0, 20_000);
  countReplyHour(f.store, day(2), 'cancelled', 'PLAYER_CANCELLED', 'draft', 0, 4_000);
  countReplyHour(f.store, day(2), 'batch_refused', 'TRIAL_EXHAUSTED', 'batching');
  recordWorkerEvent(f.store, day(1), { event: 'web_budget_breaker_open', coolDownMs: 60_000 } as never);
  const week = readReplyEndsWeek(f.store, NOW)!;
  assert.equal(week.days.length, 7);
  assert.deepEqual(week.days.at(-1), {
    day: new Date(NOW).toISOString().slice(0, 10),
    failed: 2,
    cancelled: 0,
    batchRefused: 0,
    breakerOpen: 0,
    alarmNoProgress: 0,
  });
  assert.deepEqual(
    week.top.map((row) => [row.kind, row.code, row.stage, row.n, row.avgRunMs]),
    [
      ['failed', 'QUEUE_LANE_BUSY', 'queue', 2, 0],
      ['cancelled', 'PLAYER_CANCELLED', 'draft', 1, 4000],
      ['failed', 'PROVIDER_UNCONFIRMED', 'review', 1, 20_000],
      ['batch_refused', 'TRIAL_EXHAUSTED', 'batching', 1, 0],
    ],
  );
  assert.deepEqual(week.events, [{ kind: 'breaker_open', code: 'WEB_BUDGET_BREAKER_OPEN', n: 1, maxMs: 60_000 }]);
  // a store without the step answers null (the page shows no block)
  const bare = modelFixture(t, { chosen: null, fetch: answer });
  assert.equal(readReplyEndsWeek(bare.store, NOW), null);
});

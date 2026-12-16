import assert from 'node:assert/strict';
import test from 'node:test';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import { installReplyEnds } from '../../../../apps/server/budget/web-reply-ends-schema.ts';
import { readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import { CLAIM_FAULT_LIMIT } from '../../../../apps/server/admission/web-stage-queue.ts';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import type { WebRuntimeStore as WebStore } from '../../../../apps/server/platform/web-store-contract.ts';
import { acceptedAuditEnvelope, draftEnvelope } from '../../../text-fixtures.ts';
import { modelFixture, type FetchCall } from '../../fixtures/model-choice.ts';

/**
 * One reply whose claim throws something that is not a DomainError (a storage fault, a bug), every time. The claim picks the same
 * reply first at every pass (the rotation only moves when a claim commits), so what that does to the replies of OTHER players on the
 * same scheduler is what these tests pin.
 */
type Fixture = ReturnType<typeof modelFixture>;
const POISONED = 'operation';
const OTHERS = ['aaa', 'principal-b', 'principal-c'] as const;

/** The fault: the claim's own UPDATE of the reply fails the way a storage error does, for as long as the trigger exists. */
const poison = (f: Fixture, message = 'CLAIM_STORAGE_FAULT') =>
  f.store.db.exec(
    `CREATE TRIGGER claim_fault BEFORE UPDATE OF status ON web_operations
    WHEN NEW.id='${POISONED}' AND NEW.status='text_running'
    BEGIN SELECT RAISE(ABORT,'${message}'); END`,
  );
const heal = (f: Fixture) => f.store.db.exec('DROP TRIGGER IF EXISTS claim_fault');

function scheduler(t: test.TestContext) {
  const f: Fixture = modelFixture(t, {
    chosen: null,
    // Each call answers for the reply whose message it carries.
    fetch: (call: FetchCall, _n, first) => {
      const body = JSON.stringify(call.body);
      // The call carries its reply's input message (input-<reply id>); the poisoned reply's own is 'input'.
      const id = f
        .all<{ id: string }>('SELECT id FROM web_operations')
        .map((row) => row.id)
        .find((candidate) => body.includes(`input-${candidate}`));
      const request = !id || id === POISONED ? first : readWebV7Request(f.store as unknown as WebStore, id).request;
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
  f.advance(WEB_LIMITS.coordinatorLeaseMs + 1);
  const start = f.clock.now();
  f.store.run(
    'UPDATE web_operations SET created_at=?,text_queued_at=?,deadline_at=? WHERE id=?',
    start,
    start,
    start + WEB_LIMITS.operationDeadlineMs,
    POISONED,
  );
  for (const principalId of OTHERS) {
    const guest = f.addPlayer(principalId);
    f.addOperation(`reply-${principalId}`, `消息 ${principalId}`, 'deepseek', guest);
    f.store.run(
      'UPDATE web_operations SET created_at=?,text_queued_at=?,deadline_at=? WHERE id=?',
      start,
      start,
      start + WEB_LIMITS.operationDeadlineMs,
      `reply-${principalId}`,
    );
  }
  /** One pass of the alarm (1 s apart, the cadence of a queued reply), then the fake clock moves. */
  const pass = async (ms = 1_000) => {
    executor.managedPass('claim-fault');
    await new Promise((resolve) => setTimeout(resolve, 5));
    f.advance(ms);
  };
  const statuses = () =>
    Object.fromEntries(
      f
        .all<{ id: string; status: string }>('SELECT id,status FROM web_operations ORDER BY id')
        .map((row) => [row.id, row.status]),
    );
  const end = (id: string) => {
    const row = f.get<{ code: string; stage: string; detail: string | null }>(
      'SELECT code,stage,detail FROM web_reply_ends WHERE operation_id=? AND outcome IS NOT NULL',
      id,
    );
    return row && { ...row };
  };
  return { f, pass, statuses, end, start };
}
const others = (s: ReturnType<typeof scheduler>) =>
  Object.fromEntries(OTHERS.map((id) => [`reply-${id}`, s.statuses()[`reply-${id}`]]));
const allPublished = Object.fromEntries(OTHERS.map((id) => [`reply-${id}`, 'published']));

test('a reply whose claim throws a non-domain error every time does not stop the other players from being served', async (t) => {
  const s = scheduler(t);
  poison(s.f);
  const trace: string[] = [];
  for (let i = 0; i < 40; i++) {
    await s.pass();
    trace.push(
      `pass ${i + 1}: ${Object.entries(s.statuses())
        .map(([id, status]) => `${id}=${status}`)
        .join(' ')}`,
    );
  }
  // 40 s is well inside the 60 s queue wait: before the limit existed the others were still queued here and failed at 60 s with no model call.
  assert.deepEqual(others(s), allPublished, trace.filter((_, i) => i % 8 === 7).join('\n'));
  assert.equal(s.end(POISONED)?.code, 'CLAIM_FAULT_REPEATED');
});

test('the faulty reply ends once, after the limit and not before, with its own code; its place and quota are given back', async (t) => {
  const s = scheduler(t);
  poison(s.f);
  for (let i = 0; i < CLAIM_FAULT_LIMIT - 1; i++) await s.pass();
  assert.equal(s.statuses()[POISONED], 'queued', 'one pass short of the limit it is still queued');
  assert.equal(s.end(POISONED), undefined);
  await s.pass();
  assert.equal(s.statuses()[POISONED], 'failed');
  assert.deepEqual(s.end(POISONED), { code: 'CLAIM_FAULT_REPEATED', stage: 'dispatch', detail: 'CLAIM_STORAGE_FAULT' });
  assert.equal(
    s.f.get<{ quota_state: string }>(`SELECT quota_state FROM web_operations WHERE id='${POISONED}'`)!.quota_state,
    'released',
  );
  for (let i = 0; i < 5; i++) await s.pass();
  assert.deepEqual(
    s.f
      .all<object>("SELECT kind,code,stage,n FROM web_reply_hours WHERE code='CLAIM_FAULT_REPEATED'")
      .map((row) => ({ ...row })),
    [{ kind: 'failed', code: 'CLAIM_FAULT_REPEATED', stage: 'dispatch', n: 1 }],
    'counted once',
  );
});

test('a transient fault that clears before the limit leaves the reply queued, and it publishes', async (t) => {
  const s = scheduler(t);
  poison(s.f);
  for (let i = 0; i < CLAIM_FAULT_LIMIT - 1; i++) await s.pass();
  assert.equal(s.statuses()[POISONED], 'queued');
  heal(s.f);
  for (let i = 0; i < 30; i++) await s.pass();
  assert.equal(s.statuses()[POISONED], 'published');
  assert.deepEqual(others(s), allPublished);
  assert.equal(s.end(POISONED), undefined, 'it never ended');
});

test('different faults do not add up: the count is of the same fault in a row', async (t) => {
  const s = scheduler(t);
  for (let i = 0; i < CLAIM_FAULT_LIMIT * 3; i++) {
    heal(s.f);
    poison(s.f, i % 2 ? 'FIRST_FAULT' : 'SECOND_FAULT');
    await s.pass();
  }
  assert.equal(s.statuses()[POISONED], 'queued');
});

test('a message that is not a code is recorded as INTERNAL_ERROR, and nothing but fixed words and counts is stored', async (t) => {
  const s = scheduler(t);
  poison(s.f, 'disk I/O error');
  for (let i = 0; i < CLAIM_FAULT_LIMIT; i++) await s.pass();
  assert.deepEqual(s.end(POISONED), { code: 'CLAIM_FAULT_REPEATED', stage: 'dispatch', detail: 'INTERNAL_ERROR' });
  const text = JSON.stringify([s.f.all('SELECT * FROM web_reply_ends'), s.f.all('SELECT * FROM web_reply_hours')]);
  for (const secret of ['principal', 'player', 'world', 'conversation', 'input', '合成', 'disk'])
    assert.equal(text.includes(secret), false, `no "${secret}" in the end record`);
});

// ---- the queue alone: counting rules, a lost race, the voice stage, the budget ----------------------------------------------------

/** The claim as the queue makes it, for a reply that is the only one queued. */
function claimOnce(f: Fixture) {
  try {
    return { claim: f.queue.claimText(f.lease, 'queue-test'), error: null };
  } catch (error) {
    return { claim: null, error: error as Error };
  }
}
const statusOf = (f: Fixture, id = POISONED) =>
  f.get<{ status: string }>('SELECT status FROM web_operations WHERE id=?', id)!.status;

test('the count is of consecutive failures: a claim that commits starts it again', (t) => {
  const f = modelFixture(t, { chosen: null, fetch: () => Response.json({}) });
  installReplyEnds(f.store);
  for (let round = 0; round < 3; round++) {
    poison(f);
    for (let i = 0; i < CLAIM_FAULT_LIMIT - 1; i++) assert.ok(claimOnce(f).error, 'the claim fails and is rethrown');
    assert.equal(statusOf(f), 'queued');
    heal(f);
    assert.ok(claimOnce(f).claim, 'the claim commits');
    // the reply goes back to the queue, as a stage that never reached the provider does
    f.store.run(
      `UPDATE web_operations SET status='queued',stage_version=stage_version+1,
      lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE id=?`,
      POISONED,
    );
  }
  assert.equal(statusOf(f), 'queued', 'three runs of limit-1 failures are not a run of the limit');
});

test('a claim race (the stage moved under the claim) is not counted: the reply stays queued however often it happens', (t) => {
  const f = modelFixture(t, { chosen: null, fetch: () => Response.json({}) });
  installReplyEnds(f.store);
  // the row is not updated: the claim finds 0 changes and refuses WEB_STAGE_STALE
  f.store.db.exec(
    `CREATE TRIGGER claim_race BEFORE UPDATE OF status ON web_operations
    WHEN NEW.id='${POISONED}' AND NEW.status='text_running'
    BEGIN SELECT RAISE(IGNORE); END`,
  );
  for (let i = 0; i < CLAIM_FAULT_LIMIT * 3; i++) {
    const { error } = claimOnce(f);
    assert.equal((error as { code?: string }).code, 'WEB_STAGE_STALE');
  }
  assert.equal(statusOf(f), 'queued');
  assert.equal(f.get('SELECT 1 FROM web_reply_ends WHERE operation_id=? AND outcome IS NOT NULL', POISONED), undefined);
});

test('an UNKNOWN call keeps its reservation through the fault handling, and the faulty reply makes no call and no reservation', async (t) => {
  let lose = true;
  const f = modelFixture(t, {
    chosen: null,
    fetch: (call, _n, request) => {
      // the first reply's draft call is lost after it was sent: the connection drops with no answer
      if (lose) throw new TypeError('connection lost');
      return Response.json(
        call.tool === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request),
      );
    },
  });
  installReplyEnds(f.store);
  await f.runText().catch(() => {});
  lose = false;
  const held = () => ({
    external: f.all('SELECT operation_id,phase,dispatch_state FROM web_external_attempts ORDER BY operation_id,phase'),
    attempts: f.attempts(),
    spending: f.spending('deepseek'),
  });
  const unknown = held();
  assert.deepEqual(
    unknown.attempts.map((attempt) => attempt.state),
    ['unknown'],
    'the lost call is UNKNOWN',
  );
  assert.ok(unknown.spending.held_micros > 0, 'its money is held');
  // the next reply of the player: its claim fails the same way every time
  f.addOperation('later', 'later', 'deepseek');
  // (the first reply is over, as the recovery pass ends it, so it no longer holds the player's lane)
  f.store.run(
    "UPDATE web_operations SET status='failed',quota_state='released',stage_version=stage_version+1 WHERE id='operation'",
  );
  f.store.db.exec(
    `CREATE TRIGGER claim_fault BEFORE UPDATE OF status ON web_operations
    WHEN NEW.id='later' AND NEW.status='text_running'
    BEGIN SELECT RAISE(ABORT,'CLAIM_STORAGE_FAULT'); END`,
  );
  f.advance(10);
  const calls = f.calls.length;
  for (let i = 0; i < CLAIM_FAULT_LIMIT; i++) claimOnce(f);
  assert.equal(statusOf(f, 'later'), 'failed');
  assert.equal(f.calls.length, calls, 'no provider call');
  assert.equal(
    f.get<{ n: number }>("SELECT count(*) n FROM web_external_attempts WHERE operation_id='later'")!.n,
    0,
    'no reservation was made for it',
  );
  assert.deepEqual(held(), unknown, 'the UNKNOWN call, its money and the budget are exactly as before');
});

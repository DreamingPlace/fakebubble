import assert from 'node:assert/strict';
import test from 'node:test';
import { WebProviderExecutor } from '../../../../apps/server/generation/web-provider-executor.ts';
import { installReplyEnds } from '../../../../apps/server/budget/web-reply-ends-schema.ts';
import { readWebV7Request } from '../../../../apps/server/generation/web-v7-request.ts';
import { CLAIM_FAULT_LIMIT } from '../../../../apps/server/admission/web-stage-queue.ts';
import { chargeAdmission, ensureBalance, reconcilePoints } from '../../../../apps/server/admission/web-points.ts';
import { currentPrices } from '../../../../apps/server/admission/web-model-settings.ts';
import { DomainError } from '../../../../packages/domain/errors.ts';
import { webConcurrency } from '../../../../config/web-concurrency.ts';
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

/**
 * The fault: the claim's own UPDATE of the reply fails the way a storage error does, for as long as the trigger exists. `stage` is the
 * claim it hits: the text claim moves the reply to text_running, the voice claim to audio_running; 'later-audio' only the voice claim
 * of a bubble after the first, once the reply has a voiced (and paid) bubble.
 */
const poison = (f: Fixture, message = 'CLAIM_STORAGE_FAULT', stage: 'text' | 'audio' | 'later-audio' = 'text') =>
  f.store.db.exec(
    `CREATE TRIGGER claim_fault BEFORE UPDATE OF status ON web_operations
    WHEN NEW.id='${POISONED}' AND NEW.status='${stage === 'text' ? 'text_running' : 'audio_running'}'
    ${
      stage === 'later-audio'
        ? `AND EXISTS (SELECT 1 FROM web_provider_voice_segments WHERE operation_id='${POISONED}' AND state='complete')`
        : ''
    }
    BEGIN SELECT RAISE(ABORT,'${message}'); END`,
  );
const heal = (f: Fixture) => f.store.db.exec('DROP TRIGGER IF EXISTS claim_fault');

/**
 * The model's answer to each call, for the reply whose message the call carries (input-<reply id>; the poisoned reply's own is
 * 'input'). With `twoBubbles` a voice reply is an utterance and one afterthought: two voice segments.
 */
function answering(get: () => Fixture, twoBubbles = false) {
  return (call: FetchCall, _n: number, first: Parameters<typeof draftEnvelope>[0]) => {
    const f = get();
    const body = JSON.stringify(call.body);
    const id = f
      .all<{ id: string }>('SELECT id FROM web_operations')
      .map((row) => row.id)
      .find((candidate) => body.includes(`input-${candidate}`));
    const request = !id || id === POISONED ? first : readWebV7Request(f.store as unknown as WebStore, id).request;
    if (call.tool !== 'submit_dialogue_draft') return Response.json(acceptedAuditEnvelope(request));
    const draft = draftEnvelope(request);
    if (twoBubbles) {
      const fn = draft.choices[0]!.message.tool_calls[0]!.function;
      const wire = JSON.parse(fn.arguments) as { afterthoughts: { text: string; expression: string }[] };
      wire.afterthoughts = [{ text: '这是第二句。', expression: 'neutral' }];
      fn.arguments = JSON.stringify(wire);
    }
    return Response.json(draft);
  };
}

function scheduler(t: test.TestContext, options: { twoBubbles?: boolean } = {}) {
  const f: Fixture = modelFixture(t, {
    chosen: null,
    fetch: answering(() => f, options.twoBubbles),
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

/** What a reply published, bubble by bubble: its origin, and `+voice` when the bubble carries audio. */
const bubbles = (f: Fixture, id: string) =>
  f
    .all<{ origin: string; media: number }>(
      'SELECT origin,media_id IS NOT NULL media FROM web_publication_items WHERE operation_id=? ORDER BY ordinal',
      id,
    )
    .map((row) => (row.media ? `${row.origin}+voice` : row.origin));
const voiced = (count: number) => Array.from({ length: count }, () => 'narrative+voice');
const asText = (count: number) => Array.from({ length: count }, () => 'text_fallback');

/** Passes until every reply is published (or the limit), so the time a fault costs the others is a number. */
async function untilAllPublished(s: ReturnType<typeof scheduler>, limit: number) {
  const trace: string[] = [];
  for (let i = 1; i <= limit; i++) {
    await s.pass();
    trace.push(
      `pass ${i}: ${Object.entries(s.statuses())
        .map(([id, status]) => `${id}=${status}`)
        .join(' ')}`,
    );
    if (Object.values(s.statuses()).every((status) => status === 'published')) return { passes: i, trace };
  }
  return { passes: limit + 1, trace };
}
test('a reply whose voice claim keeps failing after its first bubble was voiced does not hold the other players: it is published as text, they keep their voice', async (t) => {
  const s = scheduler(t, { twoBubbles: true });
  poison(s.f, 'AUDIO_CLAIM_STORAGE_FAULT', 'later-audio');
  const { passes, trace } = await untilAllPublished(s, 40);
  // A reply that has started its voice is never expired by the queue wait and has no wait fallback: only its 300 s deadline ends it. Before the
  // voice claim ended its reply, all four stood at audio_pending until that deadline and then all four failed.
  assert.ok(passes <= 20, trace.filter((_, i) => i % 4 === 3).join('\n'));
  assert.deepEqual(
    Object.fromEntries(OTHERS.map((id) => [`reply-${id}`, bubbles(s.f, `reply-${id}`)])),
    Object.fromEntries(OTHERS.map((id) => [`reply-${id}`, voiced(2)])),
    'the others kept their voice',
  );
  assert.deepEqual(bubbles(s.f, POISONED), asText(2), 'its text is published as text, both bubbles');
  assert.deepEqual(s.end(POISONED), {
    code: 'AUDIO_CLAIM_FAULT_REPEATED',
    stage: 'voice',
    detail: 'AUDIO_CLAIM_STORAGE_FAULT',
  });
  for (const id of OTHERS) assert.equal(s.end(`reply-${id}`), undefined, 'only the faulty reply has an end');
});

test('a reply whose first voice claim keeps failing is published as text sooner than the audio wait would have, and the others keep their voice', async (t) => {
  const s = scheduler(t);
  poison(s.f, 'AUDIO_CLAIM_STORAGE_FAULT', 'audio');
  const { passes, trace } = await untilAllPublished(s, 40);
  // The wait fallback would publish it after audioFallbackWaitMs (8 s) with no record of why, and the others' voices wait that long too.
  assert.ok(passes < webConcurrency(s.f.store).audioFallbackWaitMs / 1000, trace.join('\n'));
  assert.deepEqual(
    Object.fromEntries(OTHERS.map((id) => [`reply-${id}`, bubbles(s.f, `reply-${id}`)])),
    Object.fromEntries(OTHERS.map((id) => [`reply-${id}`, voiced(1)])),
  );
  assert.deepEqual(bubbles(s.f, POISONED), asText(1));
  assert.equal(s.end(POISONED)?.code, 'AUDIO_CLAIM_FAULT_REPEATED');
});

test('the faulty voice claim ends the reply after the limit and not before; the end is counted once, and the reply is published once', async (t) => {
  const s = scheduler(t);
  poison(s.f, 'AUDIO_CLAIM_STORAGE_FAULT', 'audio');
  // the pass in which its voice claim fails first is the second (its text finishes in the first)
  for (let i = 0; i < CLAIM_FAULT_LIMIT; i++) await s.pass();
  assert.equal(s.end(POISONED), undefined, 'one pass short of the limit nothing is decided');
  assert.equal(
    s.f.get('SELECT 1 FROM web_operation_metrics WHERE operation_id=? AND fallback_reason IS NOT NULL', POISONED),
    undefined,
  );
  await s.pass();
  assert.equal(s.end(POISONED)?.code, 'AUDIO_CLAIM_FAULT_REPEATED');
  for (let i = 0; i < 15; i++) await s.pass();
  assert.equal(s.statuses()[POISONED], 'published');
  assert.deepEqual(
    s.f
      .all<object>("SELECT kind,code,stage,n FROM web_reply_hours WHERE code='AUDIO_CLAIM_FAULT_REPEATED'")
      .map((row) => ({ ...row })),
    [{ kind: 'failed', code: 'AUDIO_CLAIM_FAULT_REPEATED', stage: 'voice', n: 1 }],
    'counted once',
  );
  assert.equal(bubbles(s.f, POISONED).length, 1, 'published once');
  assert.deepEqual(
    s.f
      .all<{ fallback_reason: string; fallback_used: number; discarded_audio_segments: number }>(
        'SELECT fallback_reason,fallback_used,discarded_audio_segments FROM web_operation_metrics WHERE operation_id=?',
        POISONED,
      )
      .map((row) => ({ ...row })),
    [{ fallback_reason: 'audio_wait', fallback_used: 1, discarded_audio_segments: 0 }],
  );
});

test('the faulty reply is published as text and its player is not charged the voice points; the others still pay for theirs', async (t) => {
  const s = scheduler(t);
  const { f } = s;
  // Points are taken at admission (reply + voice, one spend) and the voice part is given back when the reply is published without a voiced
  // bubble: the same settlement as for a voice that waited too long.
  const principals = ['principal', ...OTHERS];
  const prices = currentPrices(f.store);
  for (const principalId of principals) {
    const operationId = principalId === 'principal' ? POISONED : `reply-${principalId}`;
    f.store.run('DELETE FROM web_operation_models WHERE operation_id=?', operationId);
    ensureBalance(f.store, f.clock.now(), principalId);
    chargeAdmission(f.store, f.clock.now(), principalId, operationId, 'deepseek');
  }
  const balances = () =>
    Object.fromEntries(
      principals.map((id) => [
        id,
        f.get<{ balance: number }>('SELECT balance FROM web_points_balance WHERE principal_id=?', id)!.balance,
      ]),
    );
  const start = balances();
  poison(f, 'AUDIO_CLAIM_STORAGE_FAULT', 'audio');
  const { passes } = await untilAllPublished(s, 40);
  assert.ok(passes <= 12);
  for (const id of principals) reconcilePoints(f.store, f.clock.now(), id);
  const refunds = (principalId: string) =>
    f
      .all<{ reason: string; delta: number }>(
        "SELECT reason,delta FROM web_points_events WHERE principal_id=? AND source='refund'",
        principalId,
      )
      .map((row) => ({ ...row }));
  assert.deepEqual(refunds('principal'), [{ reason: 'no_voice', delta: prices.voice }], 'the voice points come back');
  assert.equal(balances().principal, start.principal! + prices.voice);
  for (const id of OTHERS) {
    assert.deepEqual(refunds(id), [], `${id} was voiced and keeps paying for it`);
    assert.equal(balances()[id], start[id]);
  }
  // a second settlement of the same fact changes nothing
  for (const id of principals) reconcilePoints(f.store, f.clock.now(), id);
  assert.equal(balances().principal, start.principal! + prices.voice);
  assert.equal(refunds('principal').length, 1);
});

test('a transient voice fault below the limit is retried, and the voice publishes', async (t) => {
  const s = scheduler(t);
  poison(s.f, 'AUDIO_CLAIM_STORAGE_FAULT', 'audio');
  // passes 2 .. LIMIT fail the voice claim LIMIT - 1 times
  for (let i = 0; i < CLAIM_FAULT_LIMIT; i++) await s.pass();
  assert.equal(s.end(POISONED), undefined);
  heal(s.f);
  const { passes, trace } = await untilAllPublished(s, 30);
  assert.ok(passes <= 30, trace.join('\n'));
  assert.deepEqual(bubbles(s.f, POISONED), voiced(1), 'the reply got its voice');
  assert.equal(s.end(POISONED), undefined, 'it never ended');
  assert.equal(
    s.f.get('SELECT 1 FROM web_operation_metrics WHERE operation_id=? AND fallback_reason IS NOT NULL', POISONED),
    undefined,
    'no text fallback was decided',
  );
});

test('a refusal about the reply at its voice claim ends it once, as text', async (t) => {
  const s = scheduler(t);
  // The claim's write of the reply is refused with a code that says something about the reply, not about a race.
  const run = s.f.store.run.bind(s.f.store);
  let refused = 0;
  s.f.store.run = ((sql: string, ...params: unknown[]) => {
    if (sql.includes("status='audio_running'") && params.includes(POISONED)) {
      refused++;
      throw new DomainError('WEB_CHARACTER_UNAVAILABLE');
    }
    return run(sql, ...(params as never[]));
  }) as typeof s.f.store.run;
  const { passes, trace } = await untilAllPublished(s, 40);
  assert.ok(passes <= 12, trace.join('\n'));
  assert.equal(refused, 1, 'refused once, at the first claim, and never claimed again');
  assert.deepEqual(s.end(POISONED), {
    code: 'AUDIO_CLAIM_REFUSED',
    stage: 'voice',
    detail: 'WEB_CHARACTER_UNAVAILABLE',
  });
  assert.deepEqual(bubbles(s.f, POISONED), asText(1));
  assert.deepEqual(
    s.f
      .all<object>("SELECT kind,code,stage,n FROM web_reply_hours WHERE code='AUDIO_CLAIM_REFUSED'")
      .map((row) => ({ ...row })),
    [{ kind: 'failed', code: 'AUDIO_CLAIM_REFUSED', stage: 'voice', n: 1 }],
  );
});

test("a refusal that the text publication would make too (the player's content is gone) fails the reply, like a refused text claim", async (t) => {
  const s = scheduler(t);
  // The trial ends between the claim reading the reply and the end being decided: the clock moves inside the claim's write (a write
  // inside it would be rolled back with it).
  s.f.store.run("DELETE FROM web_signup_bonus WHERE principal_id='principal'");
  s.f.store.run(
    "UPDATE web_guest_retention SET expires_at=? WHERE principal_id='principal'",
    s.start + 2 * 1_000 + 500,
  );
  const run = s.f.store.run.bind(s.f.store);
  s.f.store.run = ((sql: string, ...params: unknown[]) => {
    if (sql.includes("status='audio_running'") && params.includes(POISONED)) {
      s.f.advance(5_000);
      throw new DomainError('WEB_CHARACTER_UNAVAILABLE');
    }
    return run(sql, ...(params as never[]));
  }) as typeof s.f.store.run;
  for (let i = 0; i < 4; i++) await s.pass();
  assert.equal(s.statuses()[POISONED], 'failed');
  assert.deepEqual(s.end(POISONED), { code: 'DISPATCH_REFUSED', stage: 'voice', detail: 'TRIAL_EXPIRED' });
  assert.equal(
    s.f.get('SELECT 1 FROM web_publication_items WHERE operation_id=?', POISONED),
    undefined,
    'nothing was published',
  );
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

// ---- the voice claim, the queue alone ----------------------------------------------------------------------------------------------

/** The voice claim as the queue makes it, for a reply whose text is ready. */
function claimVoiceOnce(f: Fixture) {
  try {
    return { claim: f.queue.claimAudio(f.lease, 'queue-test'), error: null };
  } catch (error) {
    return { claim: null, error: error as Error };
  }
}
const decided = (f: Fixture, id = POISONED) =>
  !!f.get('SELECT 1 FROM web_operation_metrics WHERE operation_id=? AND fallback_reason IS NOT NULL', id);

test('a voice claim race (the stage or the segment moved under the claim) is not counted: the reply stays waiting however often it happens', async (t) => {
  const f: Fixture = modelFixture(t, { chosen: null, fetch: answering(() => f) });
  installReplyEnds(f.store);
  await f.runText();
  for (const [trigger, code] of [
    ["UPDATE OF status ON web_operations WHEN NEW.id='operation' AND NEW.status='audio_running'", 'WEB_STAGE_STALE'],
    ["UPDATE OF state ON web_provider_voice_segments WHEN NEW.state='running'", 'WEB_VOICE_SEGMENT_STALE'],
  ] as const) {
    // the row is not updated: the claim finds 0 changes and refuses
    f.store.db.exec(`CREATE TRIGGER voice_race BEFORE ${trigger} BEGIN SELECT RAISE(IGNORE); END`);
    for (let i = 0; i < CLAIM_FAULT_LIMIT * 3; i++) {
      const { error } = claimVoiceOnce(f);
      assert.equal((error as { code?: string }).code, code);
    }
    f.store.db.exec('DROP TRIGGER voice_race');
    assert.equal(decided(f), false, `${code}: no text fallback was decided`);
    assert.equal(
      f.get('SELECT 1 FROM web_reply_ends WHERE operation_id=? AND outcome IS NOT NULL', POISONED),
      undefined,
    );
  }
  assert.ok(claimVoiceOnce(f).claim, 'and the voice is claimed normally once the race is over');
});

test('a voice attempt that is not known is never touched: the reply is not ended, and the claim keeps failing as before', async (t) => {
  const f: Fixture = modelFixture(t, { chosen: null, fetch: answering(() => f) });
  installReplyEnds(f.store);
  // two bubbles: the first is voiced, its call is then marked as one whose result is not known
  await f.runText();
  f.store.run(
    `INSERT INTO web_provider_voice_segments(operation_id,ordinal,text_digest,voice_version,state)
    SELECT operation_id,1,text_digest,voice_version,'pending' FROM web_provider_voice_segments WHERE operation_id='operation' AND ordinal=0`,
  );
  const claim = f.queue.claimAudio(f.lease, 'audio-worker')!;
  await f.runner.runSpeech(claim, f.signal());
  f.store.run(
    "UPDATE web_external_attempts SET dispatch_state='unknown',outcome=NULL,sent_at=coalesce(sent_at,created_at) WHERE operation_id='operation' AND phase='speech'",
  );
  const held = () => ({
    external: f.all('SELECT operation_id,phase,ordinal,dispatch_state,outcome FROM web_external_attempts'),
    attempts: f.attempts(),
    spending: f.spending('fish'),
  });
  const before = held();
  f.store.db.exec(
    `CREATE TRIGGER claim_fault BEFORE UPDATE OF status ON web_operations
    WHEN NEW.id='operation' AND NEW.status='audio_running' BEGIN SELECT RAISE(ABORT,'AUDIO_CLAIM_STORAGE_FAULT'); END`,
  );
  for (let i = 0; i < CLAIM_FAULT_LIMIT * 2; i++) {
    const { error } = claimVoiceOnce(f);
    assert.match(error!.message, /AUDIO_CLAIM_STORAGE_FAULT/, 'the fault is still the answer, nothing ended the reply');
  }
  assert.equal(decided(f), false);
  assert.equal(f.get('SELECT 1 FROM web_reply_ends WHERE operation_id=? AND outcome IS NOT NULL', POISONED), undefined);
  assert.equal(statusOf(f), 'audio_pending');
  assert.deepEqual(held(), before, 'the attempt, its reservation and the budget are exactly as before');
});

test('an UNKNOWN voice call keeps its reservation, and the faulty reply of another player makes no voice call and no reservation', async (t) => {
  let fishCalls = 0;
  const f: Fixture = modelFixture(t, {
    chosen: null,
    fetch: answering(() => f),
    fish: async () => {
      fishCalls++;
      // the connection drops after the request was sent: no answer, the call may have run
      throw new TypeError('connection lost');
    },
  });
  installReplyEnds(f.store);
  await f.runText();
  const lost = f.queue.claimAudio(f.lease, 'audio-worker')!;
  await f.runner.runSpeech(lost, f.signal()).catch(() => {});
  assert.equal(fishCalls, 1);
  const held = () => ({
    external: f.all(
      'SELECT operation_id,phase,ordinal,dispatch_state FROM web_external_attempts ORDER BY operation_id,phase,ordinal',
    ),
    attempts: f.attempts(),
    spending: f.spending('fish'),
  });
  assert.ok(
    held().attempts.some((attempt) => attempt.state === 'unknown'),
    'the lost voice call is UNKNOWN',
  );
  assert.ok(held().spending.held_micros > 0, 'its money is held');
  // another player's reply: text ready, its voice claim fails the same way every time
  const guest = f.addPlayer('aaa');
  f.addOperation('later', 'later', 'deepseek', guest);
  f.advance(10);
  await f.runner.runText(f.queue.claimText(f.lease, 'text-worker')!, f.signal());
  const unknown = held();
  f.store.db.exec(
    `CREATE TRIGGER claim_fault BEFORE UPDATE OF status ON web_operations
    WHEN NEW.id='later' AND NEW.status='audio_running' BEGIN SELECT RAISE(ABORT,'AUDIO_CLAIM_STORAGE_FAULT'); END`,
  );
  const calls = fishCalls;
  for (let i = 0; i < CLAIM_FAULT_LIMIT; i++) claimVoiceOnce(f);
  assert.equal(decided(f, 'later'), true, 'its text is to be published as text');
  assert.equal(
    f.get<{ code: string }>("SELECT code FROM web_reply_ends WHERE operation_id='later'")!.code,
    'AUDIO_CLAIM_FAULT_REPEATED',
  );
  assert.equal(fishCalls, calls, 'no voice call');
  assert.equal(
    f.get<{ n: number }>("SELECT count(*) n FROM web_external_attempts WHERE operation_id='later' AND phase='speech'")!
      .n,
    0,
    'no voice reservation was made for it',
  );
  assert.deepEqual(held(), unknown, 'the UNKNOWN call, its money and the budget are exactly as before');
});

test('a voice attempt a provider rejected and the reply still holds is released at zero when the reply is published as text', async (t) => {
  let fishCalls = 0;
  const f: Fixture = modelFixture(t, {
    chosen: null,
    fetch: answering(() => f),
    fish: async () => {
      fishCalls++;
      throw new DomainError('FISH_RATE_LIMITED');
    },
  });
  installReplyEnds(f.store);
  await f.runText();
  // the first voice call is rejected (HTTP 429): the stage goes back to pending, its single hold kept for the retry
  await f.runner.runSpeech(f.queue.claimAudio(f.lease, 'audio-worker')!, f.signal());
  const rejected = f.all<{ state: string; held_micros: number }>(
    "SELECT state,held_micros FROM web_provider_attempts WHERE phase='speech'",
  );
  assert.deepEqual(
    rejected.map((row) => row.state),
    ['not_sent'],
  );
  assert.ok(f.spending('fish').held_micros > 0, 'the hold is kept');
  f.advance(2_000);
  poison(f, 'AUDIO_CLAIM_STORAGE_FAULT', 'audio');
  const calls = fishCalls;
  for (let i = 0; i < CLAIM_FAULT_LIMIT; i++) claimVoiceOnce(f);
  assert.equal(decided(f), true);
  assert.equal(fishCalls, calls, 'no voice call was made for the retry');
  assert.deepEqual(
    f
      .all<{ state: string; outcome: string; charged_micros: number }>(
        "SELECT state,outcome,charged_micros FROM web_provider_attempts WHERE phase='speech'",
      )
      .map((row) => ({ ...row })),
    [{ state: 'known', outcome: 'failed', charged_micros: 0 }],
    'settled at zero',
  );
  assert.equal(f.spending('fish').held_micros, 0, 'the hold is given back');
  const released = f.queue.takeVoiceSettlements();
  assert.deepEqual(released, [{ operationId: POISONED, phase: 'speech', ordinal: 0 }]);
  assert.deepEqual(f.queue.takeVoiceSettlements(), [], 'taken once');
  await f.runner.settleReleased(released);
  assert.equal(
    f.budget.calls.filter((call) => call.includes(':speech:')).length > 0,
    true,
    'and settled in the shared budget',
  );
  heal(f);
  await f.runner.publishTextFallback(f.lease, POISONED);
  assert.deepEqual(bubbles(f, POISONED), asText(1));
});

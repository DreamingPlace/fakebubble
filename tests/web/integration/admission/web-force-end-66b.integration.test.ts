import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebAdmission } from '../../../../apps/server/admission/web-admission.ts';
import { WebDispatchLedger } from '../../../../apps/server/budget/web-dispatch-ledger.ts';
import { WebStageQueue } from '../../../../apps/server/admission/web-stage-queue.ts';
import { WebStore } from '../../../../apps/server/platform/store.ts';

/**
 * Part 66b: a reply whose end the ledger REFUSES (its own state no longer matches what a normal end expects) is still ended, once, as
 * failed: WebDispatchLedger.forceEnd. Before, each refusal left the reply open with its deadline in the past, and the alarm retried
 * it for ever (Part 66 only slowed that down). Each case below is one refusal reason of terminate(); after forceEnd the reply is
 * final, nothing of it is due again, an UNKNOWN call stays UNKNOWN (its money held, never retried), and what did not match is
 * returned as fixed drift labels (never an id).
 */
const ip = (n: number) => n.toString(16).padStart(64, '0');
function fixture(t: test.TestContext) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'web-66b-force-'));
  const store = new WebStore(join(parent, 'web'), { create: true, instanceId: randomUUID() });
  t.after(() => {
    store.close();
    rmSync(parent, { recursive: true, force: true });
  });
  store.migrateStages();
  store.migrateAdmissionOrder();
  store.migrateIdentity(randomUUID());
  store.migrateDispatchLedger();
  let now = 1_700_000_000_000;
  const clock = { now: () => now };
  const admission = new WebAdmission(store, clock, randomUUID);
  const queue = new WebStageQueue(store, clock, randomUUID);
  const ledger = new WebDispatchLedger(store, clock);
  store.run('INSERT INTO character_templates(id,version,config_json) VALUES (?,?,?)', 'character', 1, '{}');
  let guests = 0;
  const reply = (n = 1) => {
    const name = `g${++guests}`,
      principalId = `principal-${name}`;
    store.transaction(() => {
      store.run('INSERT INTO api_players VALUES (?,?)', `player-${name}`, now);
      store.run('INSERT INTO worlds VALUES (?,?,?,?)', `world-${name}`, `player-${name}`, 'UTC', '{}');
      store.run("INSERT INTO world_characters VALUES (?,?,'new')", `world-${name}`, 'character');
    });
    admission.registerGuest({ principalId, playerId: `player-${name}`, worldId: `world-${name}` });
    const { operationId } = admission.admit({
      principalId,
      requestId: name,
      characterId: 'character',
      text: name,
      ipHash: ip(n),
    });
    return { principalId, operationId };
  };
  const op = (id: string) =>
    store.get<{ status: string; quota_state: string; ip_window_id: string }>(
      'SELECT status,quota_state,ip_window_id FROM web_operations WHERE id=?',
      id,
    )!;
  return { store, queue, ledger, reply, op, advance: (ms: number) => void (now += ms) };
}

test('counters already at 0 (WEB_QUOTA_STATE_INVALID): ended once as failed, the drift named, never refused again', (t) => {
  const f = fixture(t);
  const { principalId, operationId } = f.reply();
  f.store.run('UPDATE web_principals SET trial_reserved=0 WHERE id=?', principalId);
  f.store.run('UPDATE web_ip_windows SET reserved=0 WHERE id=?', f.op(operationId).ip_window_id);
  f.advance(10 * 60_000);
  const lease = f.queue.acquireCoordinator('c');
  assert.throws(
    () => f.ledger.terminate(lease, f.ledger.fence(operationId), principalId, 'failed', 'expired'),
    /WEB_QUOTA_STATE_INVALID/,
    'the normal end refuses (the cause)',
  );
  const ended = f.ledger.forceEnd(lease, operationId);
  assert.equal(ended.ended, true);
  assert.deepEqual([...ended.drift].sort(), ['ip_window', 'principal']);
  assert.deepEqual(
    { ...f.op(operationId), ip_window_id: undefined },
    {
      status: 'failed',
      quota_state: 'released',
      ip_window_id: undefined,
    },
  );
  // counters never go below 0
  assert.equal(f.store.get<{ n: number }>('SELECT trial_reserved n FROM web_principals WHERE id=?', principalId)!.n, 0);
  // final: a second force (or a later deadline pass) finds nothing to end
  assert.deepEqual(f.ledger.forceEnd(lease, operationId), { ended: false, drift: [] });
});

test('quota already released on an open reply (WEB_OPERATION_STALE) and a legacy `unknown` status: both ended once', (t) => {
  const f = fixture(t);
  const a = f.reply(1),
    b = f.reply(2);
  f.store.run("UPDATE web_operations SET quota_state='released' WHERE id=?", a.operationId);
  f.store.run("UPDATE web_operations SET status='unknown' WHERE id=?", b.operationId);
  const lease = f.queue.acquireCoordinator('c');
  assert.deepEqual(f.ledger.forceEnd(lease, a.operationId), { ended: true, drift: ['quota_state'] });
  assert.deepEqual(f.ledger.forceEnd(lease, b.operationId), { ended: true, drift: [] });
  for (const id of [a.operationId, b.operationId]) assert.equal(f.op(id).status, 'failed');
  // b's trial slot was given back exactly once
  assert.equal(
    f.store.get<{ n: number }>('SELECT trial_reserved n FROM web_principals WHERE id=?', b.principalId)!.n,
    0,
  );
});

test('a SENT call (UNKNOWN): the reply ends, the call becomes UNKNOWN and stays so (money held, slot freed, never retried)', (t) => {
  const f = fixture(t);
  const { operationId } = f.reply();
  f.ledger.configureBudget({ provider: 'fake', stage: 'text', phase: 'draft', capacity: 2 });
  const lease = f.queue.acquireCoordinator('c');
  const claim = f.queue.claimText(lease, 'worker')!;
  const key = f.ledger.reserve(claim, { phase: 'draft', ordinal: -1, provider: 'fake', providerRequestId: 'sent' });
  f.ledger.markSent(claim, key);
  assert.equal(f.ledger.forceEnd(lease, operationId).ended, true);
  assert.equal(f.op(operationId).status, 'failed');
  assert.equal(
    f.store.get<{ s: string }>('SELECT dispatch_state s FROM web_external_attempts WHERE operation_id=?', operationId)!
      .s,
    'unknown',
  );
  assert.equal(
    f.store.get<{ n: number }>('SELECT reserved n FROM web_external_budgets')!.n,
    0,
    'its running slot freed',
  );
  assert.deepEqual(f.ledger.forceEnd(lease, operationId), { ended: false, drift: [] });
  assert.equal(
    f.store.get<{ s: string }>('SELECT dispatch_state s FROM web_external_attempts WHERE operation_id=?', operationId)!
      .s,
    'unknown',
    'still UNKNOWN: ending the reply never settles the call',
  );
});

test('a never-sent call whose ticket was already given back (WEB_EXTERNAL_BUDGET_INVALID): not dispatched, drift named', (t) => {
  const f = fixture(t);
  const { operationId } = f.reply();
  f.ledger.configureBudget({ provider: 'fake', stage: 'text', phase: 'draft', capacity: 2 });
  const lease = f.queue.acquireCoordinator('c');
  const claim = f.queue.claimText(lease, 'worker')!;
  f.ledger.reserve(claim, { phase: 'draft', ordinal: -1, provider: 'fake', providerRequestId: 'unsent' });
  f.store.run('UPDATE web_external_budgets SET reserved=0');
  const ended = f.ledger.forceEnd(lease, operationId);
  assert.equal(ended.ended, true);
  assert.ok(ended.drift.includes('external_ticket'), JSON.stringify(ended));
  assert.equal(
    f.store.get<{ o: string }>('SELECT outcome o FROM web_external_attempts WHERE operation_id=?', operationId)!.o,
    'not_dispatched',
  );
  assert.equal(f.store.get<{ n: number }>('SELECT reserved n FROM web_external_budgets')!.n, 0, 'never below 0');
});

test('only the current coordinator may force an end (the object is the only writer; a stale lease is refused)', (t) => {
  const f = fixture(t);
  const { operationId } = f.reply();
  const old = f.queue.acquireCoordinator('old');
  f.advance(90_000);
  f.queue.acquireCoordinator('new');
  assert.throws(() => f.ledger.forceEnd(old, operationId), /WEB_COORDINATOR/);
  assert.notEqual(f.op(operationId).status, 'failed');
});

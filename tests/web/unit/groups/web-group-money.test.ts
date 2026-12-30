import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { WebProviderGroupHistory } from '../../../../packages/contracts/web-provider.ts';
import { groupTurnPoints } from '../../../../packages/contracts/web-groups.ts';
import { reconcilePoints } from '../../../../apps/server/admission/web-points.ts';
import { WebStageQueue } from '../../../../apps/server/admission/web-stage-queue.ts';
import { WebDispatchLedger } from '../../../../apps/server/budget/web-dispatch-ledger.ts';
import { installWebByok } from '../../../../apps/server/byok/web-byok-schema.ts';
import { WebByok } from '../../../../apps/server/byok/web-byok.ts';
import { groupPoints } from '../../../../apps/server/groups/web-group-replies-schema.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { WEB_LIMITS } from '../../../../config/web-v1.ts';
import { CAST, groupChatFixture, groupReplies } from '../../fixtures/group-chat.ts';

/**
 * What a group turn costs, on the real pipeline with fake providers: the player's points, the daily cap, the shared budget, and the
 * speakers a new message overtakes. A DeepSeek reply costs 10 points and its voice 2, so a private turn is 12.
 */
const [WEI] = CAST;
const ipHash = 'a'.repeat(64);

type Options = Parameters<typeof groupReplies>[1];

function setup(t: TestContext, options: Options = {}, multiplier = 2) {
  const f = groupChatFixture(t);
  const { store, clock, application } = f;
  const player = f.player('a@example.com');
  const settings = (priceMultiplier: number) =>
    writeGroupSettings(store, clock.now(), 'owner', { priceMultiplier, maxSpeakers: 3, speakerWeights: [0, 0, 100] });
  settings(multiplier);
  const groupId = application.groups.create(player, {
    requestId: 'group',
    name: '周末小队',
    characterIds: [...CAST],
  }).group.groupId;
  const pipeline = groupReplies(f, { singleCall: true, ...options });
  const say = (text = '在吗') =>
    application.turns.addGroupBubble(player, { requestId: randomUUID(), groupId, text, mentions: [], ipHash });
  const close = () => {
    f.advance(TURN_QUIET_MS);
    application.turns.pass();
  };
  const answer = async () => {
    const operationId = await pipeline.reply();
    application.turns.pass();
    return operationId;
  };
  /** Sends one message and runs its whole turn. */
  const turn = async () => {
    say();
    close();
    while (await answer());
  };
  /** The next reply is lost at the writer: it may or may not have run, so it fails and is not made again. */
  const fail = async () => {
    await assert.rejects(pipeline.reply());
    application.turns.pass();
  };
  /** What the next read of the account settles. */
  const settle = () => store.transaction(() => reconcilePoints(store, clock.now(), player.principalId));
  const balance = () =>
    store.get<{ balance: number }>('SELECT balance FROM web_points_balance WHERE principal_id=?', player.principalId)
      ?.balance;
  const events = () =>
    store
      .all<{ source: string; reason: string | null; delta: number }>(
        "SELECT source,reason,delta FROM web_points_events WHERE principal_id=? AND source IN ('spend','refund') ORDER BY id",
        player.principalId,
      )
      .map((row) => [row.source, row.reason, row.delta]);
  /** The points ledger and the shared budget, after whatever is due has settled. */
  const ledger = () => {
    settle();
    const entries = [...pipeline.budget.entries.values()];
    return {
      balance: balance(),
      events: events(),
      reservations: entries.length,
      unsettled: entries.filter((entry) => !entry.settled).length,
      held: store.get<{ n: number }>('SELECT coalesce(sum(held_micros),0) n FROM web_provider_spending')!.n,
    };
  };
  const operations = () =>
    store.all<{ id: string; character_id: string; status: string }>(
      'SELECT id,character_id,status FROM web_operations ORDER BY admission_seq',
    );
  const turns = () =>
    store
      .all<{ state: string; end_code: string | null }>(
        'SELECT state,end_code FROM web_group_turns ORDER BY created_at,rowid',
      )
      .map((row) => [row.state, row.end_code]);
  const history = () => application.history(player as never, groupId, null) as WebProviderGroupHistory;
  const autoplay = () =>
    history()
      .messages.filter((message) => message.author === 'character')
      .map((message) => message.autoplay !== false);
  const attempts = (operationId: string) =>
    store.all<{ phase: string; state: string }>(
      'SELECT phase,state FROM web_provider_attempts WHERE operation_id=? ORDER BY phase',
      operationId,
    );
  const invite = () =>
    store.run(
      "INSERT INTO web_entitlements(id,principal_id,source,kind,starts_at,created_at) VALUES (?,?,'admin','unlimited',?,?)",
      randomUUID(),
      player.principalId,
      clock.now(),
      clock.now(),
    );
  /** The player's own xai key, chosen: what they pay for the site's voice only. */
  const ownKey = async () => {
    installWebByok(store, clock.now(), 2);
    const byok = new WebByok(store, clock, Buffer.alloc(32, 5), {
      enabled: true,
      list: async () => ({ ok: true, models: [{ id: 'grok-9', name: 'Grok 9' }] }),
    });
    application.admission.useByok(byok);
    pipeline.runner.useByok(byok);
    const p = { principalId: player.principalId, worldId: player.world_id };
    const saved = await byok.save(p, { requestId: 'req-00000001', provider: 'xai', key: 'sk-player-0123456789abcdef' });
    assert.ok(saved.ok);
    await byok.select(p, { keyId: saved.ok ? saved.key.id : '', model: 'grok-9' });
    return byok;
  };
  return {
    ...f,
    player,
    groupId,
    pipeline,
    settings,
    say,
    close,
    answer,
    turn,
    fail,
    settle,
    balance,
    events,
    ledger,
    operations,
    turns,
    autoplay,
    attempts,
    invite,
    ownKey,
  };
}

/** A new player before and after one turn. */
async function run(t: TestContext, options: Options, act: (f: ReturnType<typeof setup>) => Promise<void>) {
  const f = setup(t, options);
  const before = f.ledger();
  await act(f);
  const after = f.ledger();
  t.diagnostic(JSON.stringify({ before, after }));
  return { f, before, after };
}

test('ledger, success: the turn costs the private price times the multiplier, once, however many speak', async (t) => {
  const { f, before, after } = await run(t, {}, (f) => f.turn());
  assert.equal(f.operations().length, 3);
  assert.equal(after.balance, before.balance! - 24);
  assert.deepEqual(after.events, [['spend', 'reply', -24]]);
  // Writer, guard and speech: every provider call of every speaker reserves and settles the shared budget.
  assert.deepEqual([after.reservations, after.unsettled, after.held], [9, 0, 0]);
});

test('ledger, partial failure: a later speaker fails, the turn ends there and the charge stands', async (t) => {
  let calls = 0;
  const { f, before, after } = await run(t, { lost: () => calls++ === 1 }, async (f) => {
    f.say();
    f.close();
    await f.answer();
    await f.fail();
  });
  assert.deepEqual(
    f.operations().map((op) => op.status),
    ['published', 'failed'],
  );
  assert.deepEqual(f.turns(), [['ended', 'failed']]);
  assert.equal(after.balance, before.balance! - 24);
  assert.deepEqual(after.events, [['spend', 'reply', -24]]);
});

test('ledger, full failure: the first speaker fails, so no member replies and everything comes back', async (t) => {
  const { f, before, after } = await run(t, { lost: () => true }, async (f) => {
    f.say();
    f.close();
    await f.fail();
  });
  assert.deepEqual(f.turns(), [['ended', 'failed']]);
  assert.equal(after.balance, before.balance);
  assert.deepEqual(after.events, [
    ['spend', 'reply', -24],
    ['refund', 'no_reply', 24],
  ]);
});

test('ledger, no voice: when no reply has voice the voice part comes back, at the multiplier the turn was charged at', async (t) => {
  const { f, before, after } = await run(t, { silent: () => true }, async (f) => {
    await f.turn();
    // The owner changes the price before the account is next read: this turn keeps its own.
    f.settings(5);
  });
  assert.equal(f.operations().length, 3);
  assert.equal(after.balance, before.balance! - 20);
  assert.deepEqual(after.events, [
    ['spend', 'reply', -24],
    ['refund', 'no_voice', 4],
  ]);
});

test('one voiced reply in the turn, whichever speaker it is, keeps the voice part', async (t) => {
  let first: string | undefined;
  const f = setup(t, { silent: (characterId) => (first ??= characterId) === characterId });
  await f.turn();
  assert.deepEqual(f.ledger().events, [['spend', 'reply', -24]]);
});

test('nothing is settled while speakers are still to come', async (t) => {
  const f = setup(t, { silent: () => true });
  f.say();
  f.close();
  await f.answer();
  f.settle();
  assert.deepEqual(f.events(), [['spend', 'reply', -24]], 'a later speaker may still carry the voice');
});

test('ledger, BYOK: the player pays the multiplier times the voice part only, and nothing is reserved for the text', async (t) => {
  const { f, before, after } = await run(t, {}, async (f) => {
    await f.ownKey();
    await f.turn();
  });
  assert.equal(f.operations().length, 3);
  assert.equal(after.balance, before.balance! - 4);
  assert.deepEqual(after.events, [['spend', 'reply', -4]]);
  // One speech call per speaker: the text is written and checked on the player's own key.
  assert.deepEqual([after.reservations, after.unsettled, after.held], [3, 0, 0]);
});

test('BYOK refunds: no reply and no voice give the whole voice charge back', async (t) => {
  for (const reason of ['no_reply', 'no_voice'] as const) {
    const f = setup(t, reason === 'no_reply' ? { lost: () => true } : { silent: () => true });
    await f.ownKey();
    const start = f.ledger().balance;
    if (reason === 'no_voice') await f.turn();
    else {
      f.say();
      f.close();
      await f.fail();
    }
    const after = f.ledger();
    assert.equal(after.balance, start, reason);
    assert.deepEqual(after.events, [
      ['spend', 'reply', -4],
      ['refund', reason, 4],
    ]);
  }
});

test('ledger, invited player: no points move; the turn counts as 2 replies of the daily cap', async (t) => {
  const { f, before, after } = await run(t, {}, async (f) => {
    f.invite();
    Object.assign(f.store, { dailyReplyLimit: 4 });
    await f.turn();
    await f.turn();
  });
  assert.equal(after.balance, before.balance);
  assert.deepEqual(after.events, []);
  assert.equal(f.operations().length, 6);
  assert.throws(() => f.say(), { code: 'WEB_DAILY_LIMIT_REACHED' });
});

test('the daily cap: a turn needs 2 free replies, and still counts 2 after its group is deleted', async (t) => {
  const f = setup(t);
  f.invite();
  Object.assign(f.store, { dailyReplyLimit: 4 });
  const direct = () =>
    f.application.admission.admit({
      principalId: f.player.principalId,
      requestId: randomUUID(),
      characterId: WEI,
      text: '私下问',
      ipHash,
    });
  /** A private reply, counted as published: only the count matters here. */
  const answered = () => {
    const { operationId } = direct();
    f.store.run(
      "UPDATE web_operations SET status='published',quota_state='used',stage_version=stage_version+1 WHERE id=?",
      operationId,
    );
  };
  await f.turn();
  answered();
  assert.throws(() => f.say(), { code: 'WEB_DAILY_LIMIT_REACHED' }, 'one reply is left and a turn needs two');
  await f.application.groups.delete(f.player, f.groupId);
  answered();
  assert.throws(direct, { code: 'WEB_DAILY_LIMIT_REACHED' }, '2 for the turn and 2 private replies');
});

test('the daily cap: a turn whose first speaker fails counts nothing', async (t) => {
  let calls = 0;
  const f = setup(t, { lost: () => calls++ === 0 });
  f.invite();
  Object.assign(f.store, { dailyReplyLimit: 2 });
  f.say();
  f.close();
  await f.fail();
  await f.turn();
  assert.throws(() => f.say(), { code: 'WEB_DAILY_LIMIT_REACHED' });
});

test('the price follows the multiplier and rounds up to whole points', async (t) => {
  for (const [multiplier, price, voice] of [
    [2.5, 30, 5],
    [0.1, 2, 1],
    [10, 120, 20],
  ] as const) {
    const f = setup(t, { silent: () => true }, multiplier);
    await f.turn();
    assert.deepEqual(
      f.ledger().events,
      [
        ['spend', 'reply', -price],
        ['refund', 'no_voice', voice],
      ],
      String(multiplier),
    );
  }
});

test('a cheaper backup model gives the difference of the two turn prices back', async (t) => {
  const f = setup(t);
  await f.turn();
  // As if the turn had been bought on xai (25 + 2, times 2) and DeepSeek had written it.
  f.store.run("UPDATE web_operation_models SET chosen='xai',points_charged=54 WHERE points_charged>0");
  assert.deepEqual(f.ledger().events.at(-1), ['refund', 'backup_cheaper', 30]);
});

test('a player who cannot pay the group price is refused the bubble, while a private reply is still sold', (t) => {
  const f = setup(t);
  const points = (balance: number) =>
    f.store.run('UPDATE web_points_balance SET balance=? WHERE principal_id=?', balance, f.player.principalId);
  f.ledger();
  f.say();
  f.store.run('DELETE FROM web_turn_bubbles');
  points(20);
  assert.throws(() => f.say(), { code: 'POINTS_INSUFFICIENT' });
  points(5);
  assert.throws(() => f.say(), { code: 'TRIAL_EXHAUSTED' });
  points(20);
  assert.doesNotThrow(() =>
    f.application.turns.addBubble(f.player, { requestId: randomUUID(), characterId: WEI, text: '私下问', ipHash }),
  );
});

test('the group list carries the multiplier in force, and the price the page makes of it is the one charged', async (t) => {
  for (let points = 0; points <= 60; points += 1)
    for (let tenths = 1; tenths <= 100; tenths += 1)
      assert.equal(groupTurnPoints(points, tenths / 10), groupPoints(points, tenths), `${points} x ${tenths / 10}`);
  const f = setup(t);
  const listed = () => f.application.groups.list(f.player).priceMultiplier;
  assert.equal(listed(), 2);
  f.settings(1.3);
  assert.equal(listed(), 1.3);
  await f.turn();
  assert.deepEqual(f.ledger().events, [['spend', 'reply', -groupTurnPoints(12, listed())]]);
});

test('deleting the group before the account is read does not give the voice of its replies back', async (t) => {
  const f = setup(t);
  await f.turn();
  await f.application.groups.delete(f.player, f.groupId);
  assert.deepEqual(f.ledger().events, [['spend', 'reply', -24]]);
});

test('a new message skips a speaker whose call was never sent: nothing is reserved for it', async (t) => {
  const f = setup(t);
  f.say();
  f.close();
  await f.answer();
  // The second speaker is admitted and waits in the queue.
  const calls = f.pipeline.budget.calls.length;
  f.say('算了');
  await f.answer();
  const skipped = f.operations()[1]!;
  assert.equal(skipped.status, 'cancelled');
  assert.deepEqual(f.attempts(skipped.id), []);
  assert.equal(f.pipeline.budget.calls.length, calls, 'no reservation');
  assert.equal(f.pipeline.written.length, 1, 'no writer call');
  assert.deepEqual(f.turns()[0], ['ended', 'superseded']);
  assert.deepEqual(f.autoplay(), [true]);
  assert.equal(f.ledger().held, 0);
});

test('a new message that arrives while the speaker reserves its budget: the reservations are settled at zero', async (t) => {
  for (const singleCall of [true, false]) {
    let speaker = 0,
      sent = false;
    const f: ReturnType<typeof setup> = setup(t, {
      singleCall,
      onReserve: () => {
        if (speaker !== 1 || sent) return;
        sent = true;
        f.say('算了');
      },
    });
    f.say();
    f.close();
    await f.answer();
    speaker = 1;
    await f.answer();
    const skipped = f.operations()[1]!;
    assert.equal(skipped.status, 'cancelled', String(singleCall));
    assert.equal(f.pipeline.written.length, 1, 'no writer call');
    const own = [...f.pipeline.budget.entries].filter(([id]) => id.startsWith(`${skipped.id}:`));
    assert.ok(own.length > 0 && own.every(([, entry]) => entry.settled && entry.charged === 0));
    assert.deepEqual(f.attempts(skipped.id), []);
    assert.deepEqual(f.turns()[0], ['ended', 'superseded']);
    const after = f.ledger();
    assert.deepEqual([after.unsettled, after.held], [0, 0]);
    assert.deepEqual(after.events, [['spend', 'reply', -24]]);
  }
});

test('a new message after the writer call is sent: that reply still posts, without autoplay', async (t) => {
  for (const singleCall of [true, false]) {
    let calls = 0;
    const f: ReturnType<typeof setup> = setup(t, {
      singleCall,
      lost: () => {
        if (calls++ === 1) f.say('算了');
        return false;
      },
    });
    f.say();
    f.close();
    await f.answer();
    await f.answer();
    assert.deepEqual(
      f
        .operations()
        .map((op) => op.status)
        .slice(0, 2),
      ['published', 'published'],
      String(singleCall),
    );
    assert.deepEqual(f.autoplay(), [true, false]);
    assert.deepEqual(f.turns()[0], ['ended', 'superseded']);
  }
});

test('the first speaker skipped: nobody replied, so the turn is refunded and the new message has its own', async (t) => {
  const f = setup(t);
  f.say();
  f.close();
  f.say('算了');
  await f.answer();
  assert.equal(f.operations()[0]!.status, 'cancelled');
  f.close();
  assert.equal(f.turns().length, 2);
  assert.deepEqual(f.ledger().events, [
    ['spend', 'reply', -24],
    ['refund', 'no_reply', 24],
    ['spend', 'reply', -24],
  ]);
});

test('a speaker a restart re-queued is skipped too: nothing more is reserved and nothing is sent', async (t) => {
  let speaker = 0,
    crashed = false;
  const f: ReturnType<typeof setup> = setup(t, {
    onReserve: () => {
      if (speaker !== 1 || crashed) return;
      crashed = true;
      throw new Error('the process stops here');
    },
  });
  f.say();
  f.close();
  await f.answer();
  speaker = 1;
  await assert.rejects(f.pipeline.reply());
  f.advance(WEB_LIMITS.coordinatorLeaseMs + WEB_LIMITS.textLeaseMs + 1);
  // What the next process does with a claim whose stage never sent anything.
  const queue = new WebStageQueue(f.store, f.clock, randomUUID);
  const lease = queue.acquireCoordinator('restart');
  const recovery = new WebDispatchLedger(f.store as never, f.clock);
  assert.equal(recovery.recover(lease, recovery.fence(f.operations()[1]!.id)).status, 'queued', 're-queued');
  queue.releaseCoordinator(lease);
  const before = f.pipeline.budget.entries.size;
  f.say('算了');
  await f.answer();
  assert.equal(f.operations()[1]!.status, 'cancelled');
  assert.equal(f.pipeline.written.length, 1);
  const after = f.ledger();
  // The business database holds nothing. The one shared reservation made before the stop stays, as it does for any reply
  // re-queued after a stop: its local row was released by the recovery.
  assert.deepEqual([after.reservations, after.unsettled, after.held], [before, 1, 0]);
});

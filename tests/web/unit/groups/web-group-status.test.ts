import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { SystemGroupTurns } from '../../../../packages/contracts/web-system.ts';
import { readReplyEndsWeek } from '../../../../apps/server/admin/web-failed-replies.ts';
import { writeGroupSettings } from '../../../../apps/server/groups/web-group-settings.ts';
import { TURN_QUIET_MS } from '../../../../apps/server/turns/web-turn-schema.ts';
import { CAST, groupChatFixture, groupReplies } from '../../fixtures/group-chat.ts';

/** The group-chat counts of 系统状态 → 回复结束, on the real pipeline with fake providers. A private turn is 12 points, a group turn 24. */
const ipHash = 'a'.repeat(64);
const HOUR = 3_600_000;
const NONE: SystemGroupTurns = {
  turns: 0,
  oneReply: 0,
  twoReplies: 0,
  threeOrMoreReplies: 0,
  cutSafety: 0,
  cutSuperseded: 0,
  failed: 0,
  skipped: 0,
  unknown: 0,
  groupPoints: 0,
  privatePoints: 0,
};

function setup(t: TestContext) {
  const f = groupChatFixture(t);
  const { store, clock, application } = f;
  const player = f.player('a@example.com');
  const groupId = application.groups.create(player, {
    requestId: 'group',
    name: '周末小队',
    characterIds: [...CAST],
  }).group.groupId;
  store.run('UPDATE web_points_balance SET balance=10000 WHERE principal_id=?', player.principalId);
  let unsafe = false,
    lose = -1;
  const pipeline = groupReplies(f, {
    singleCall: true,
    fixes: () => (unsafe ? [{ index: 0, reason: 'distress', text: '先照顾好自己' }] : []),
    lost: () => lose-- === 0,
  });
  const speakers = (count: number) =>
    writeGroupSettings(store, clock.now(), 'owner', {
      priceMultiplier: 2,
      maxSpeakers: 3,
      speakerWeights: [0, 0, 0].with(count - 1, 100),
    });
  const say = () =>
    application.turns.addGroupBubble(player, { requestId: randomUUID(), groupId, text: '在吗', mentions: [], ipHash });
  const close = () => {
    f.advance(TURN_QUIET_MS);
    application.turns.pass();
  };
  const answer = async () => {
    const operationId = await pipeline.reply();
    application.turns.pass();
    return operationId;
  };
  return {
    ...f,
    player,
    groupId,
    say,
    close,
    answer,
    speakers,
    /** One message and its whole turn. `safety`: the guard rewrites for safety. `lost`: this speaker's writer call is lost. */
    async turn(count: number, how: { safety?: boolean; lost?: number } = {}) {
      speakers(count);
      unsafe = how.safety ?? false;
      lose = how.lost ?? -1;
      say();
      close();
      for (let i = 0; i < (how.lost ?? count); i++) await answer();
      if (how.lost !== undefined) {
        await assert.rejects(pipeline.reply());
        application.turns.pass();
      }
      unsafe = false;
    },
    /** Charged like any private reply; only that it was admitted matters here. */
    privateReply() {
      const { operationId } = application.admission.admit({
        principalId: player.principalId,
        requestId: randomUUID(),
        characterId: CAST[0],
        text: '私下问',
        ipHash,
      });
      store.run(
        "UPDATE web_operations SET status='published',quota_state='used',stage_version=stage_version+1 WHERE id=?",
        operationId,
      );
    },
    groups: () => readReplyEndsWeek(store, clock.now())!.groups!,
  };
}

test('group chat unused: private replies only, every group row is 0', async (t) => {
  const f = setup(t);
  assert.deepEqual(f.groups(), { today: NONE, last24h: NONE });
  f.privateReply();
  assert.deepEqual(f.groups(), {
    today: { ...NONE, privatePoints: 12 },
    last24h: { ...NONE, privatePoints: 12 },
  });
});

test('turns by their published replies, today and in the last 24 hours', async (t) => {
  const f = setup(t);
  await f.turn(3);
  f.advance(20 * HOUR); // past UTC midnight, inside the 24 hours
  await f.turn(1);
  await f.turn(2);
  await f.turn(3);
  f.privateReply();
  const today = {
    ...NONE,
    turns: 3,
    oneReply: 1,
    twoReplies: 1,
    threeOrMoreReplies: 1,
    groupPoints: 72,
    privatePoints: 12,
  };
  assert.deepEqual(f.groups(), { today, last24h: { ...today, turns: 4, threeOrMoreReplies: 2, groupPoints: 96 } });
  const spent = f.store.get<{ n: number }>("SELECT sum(value) n FROM web_stats_daily WHERE metric='points_spent'")!.n;
  assert.equal(spent, 108, 'group and private points together are what 消耗表 counts as spent');
  f.advance(5 * HOUR);
  assert.deepEqual(f.groups().last24h, today, 'the first turn left the window');
  // A turn still running is a turn, and in none of the three.
  f.speakers(2);
  f.say();
  f.close();
  await f.answer();
  assert.deepEqual(f.groups().today, { ...today, turns: 4, groupPoints: 96 });
});

test('cut after the first speaker: only when more were picked and only the first one answered', async (t) => {
  const f = setup(t);
  await f.turn(3, { safety: true });
  await f.turn(1, { safety: true }); // nobody was left to cut
  assert.deepEqual(f.groups().today, { ...NONE, turns: 2, oneReply: 2, cutSafety: 1, groupPoints: 48 });
  f.speakers(3);
  f.say();
  f.close();
  await f.answer();
  await f.answer();
  await f.answer();
  await f.turn(3); // answered in full
  f.say();
  f.close();
  await f.answer();
  f.say(); // the second speaker is admitted and waits: it is skipped
  await f.answer();
  const { today } = f.groups();
  assert.deepEqual(
    [today.turns, today.oneReply, today.threeOrMoreReplies, today.cutSafety, today.cutSuperseded, today.skipped],
    [5, 3, 2, 1, 1, 1],
  );
  assert.deepEqual([today.failed, today.unknown], [0, 0]);
});

test('failed, skipped and unknown are apart; a deleted group keeps its turns, replies and points', async (t) => {
  const f = setup(t);
  await f.turn(3, { lost: 1 }); // the second speaker's call may have run
  await f.turn(3, { lost: 0 });
  let { today } = f.groups();
  assert.deepEqual([today.turns, today.oneReply, today.unknown, today.failed, today.skipped], [2, 1, 2, 0, 0]);
  assert.equal(today.groupPoints, 48, 'charged; what comes back later is not taken off');
  f.store.run(
    `UPDATE web_reply_ends SET code='PROVIDER_CALL_FAILED' WHERE operation_id=(SELECT id FROM web_group_turns ORDER BY created_at DESC LIMIT 1)`,
  );
  ({ today } = f.groups());
  assert.deepEqual([today.unknown, today.failed], [1, 1]);
  await f.application.groups.delete(f.player, f.groupId);
  assert.deepEqual(f.groups().today, today);
});

test('both reads walk the window by index and reach every other table by key', async (t) => {
  const f = setup(t);
  await f.turn(2);
  const plans: string[][] = [];
  const spy = {
    get: f.store.get.bind(f.store),
    has: f.store.has.bind(f.store),
    all: <T>(sql: string, ...params: never[]) => {
      if (sql.includes('web_group_replies'))
        plans.push(f.store.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((step) => step.detail));
      return f.store.all<T>(sql, ...params);
    },
  };
  readReplyEndsWeek(spy as never, f.clock.now());
  assert.equal(plans.length, 2);
  for (const plan of plans) {
    assert.match(
      plan.join('\n'),
      /SEARCH o USING COVERING INDEX web_operations_waiting \(status=\? AND created_at>\?\)/,
    );
    // A SCAN is only ever of a subquery's own result, never of a table.
    assert.deepEqual(
      plan.filter((step) => /^SCAN (?!\(subquery|CONSTANT)/.test(step)),
      [],
      plan.join('\n'),
    );
  }
});

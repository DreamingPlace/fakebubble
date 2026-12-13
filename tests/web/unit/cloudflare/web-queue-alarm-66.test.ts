import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CloudQueueAlarm,
  NO_PROGRESS_MAX_MS,
  NO_PROGRESS_MIN_MS,
  type AlarmDue,
} from '../../../../apps/server/cloudflare/queue-alarm.ts';

/**
 * Part 66: the business alarm with no traffic. Before, a source whose due time stayed in the past (an item that never completes)
 * re-armed the alarm at now + 1 s for ever: 3 600 runs an hour. These tests run the real CloudQueueAlarm on a fake clock and a fake
 * alarm slot, firing the alarm whenever it is due, and count the runs in one simulated hour.
 */
const HOUR = 3_600_000;
function harness(sources: () => AlarmDue[], pump: () => void = () => {}) {
  let now = 1_000_000;
  let slot: number | null = null;
  let writes = 0;
  const events: Record<string, unknown>[] = [];
  const clock = { now: () => now };
  const alarm = new CloudQueueAlarm(
    {
      getAlarm: async () => slot,
      setAlarm: async (at) => {
        slot = at;
      },
      deleteAlarm: async () => {
        slot = null;
      },
    },
    clock as never,
    async () => pump(),
    sources,
    () => writes,
    (event) => events.push(event),
  );
  /** Fire the alarm whenever it is due until `until`; returns the number of runs. */
  const run = async (until: number) => {
    let runs = 0;
    while (slot !== null && slot <= until) {
      now = Math.max(now, slot);
      runs++;
      await alarm.alarm();
    }
    now = until;
    return runs;
  };
  return {
    alarm,
    events,
    run,
    get now() {
      return now;
    },
    set now(value: number) {
      now = value;
    },
    get slot() {
      return slot;
    },
    write: () => writes++,
    start: async () => {
      await alarm.wake();
    },
  };
}

test('a source stuck in the past runs at most 10 times in an idle hour (30 s doubling to 10 min), with ONE event naming it', async () => {
  const h = harness(() => [{ source: 'operation-deadline-unknown', at: 0 }]);
  await h.start();
  const runs = await h.run(h.now + HOUR);
  assert.ok(runs <= 10, `${runs} runs`);
  assert.ok(runs >= 6, `the item is still retried: ${runs}`);
  assert.deepEqual(h.events, [
    { event: 'web_alarm_no_progress', source: 'operation-deadline-unknown', waitMs: NO_PROGRESS_MIN_MS },
  ]);
  assert.equal(h.alarm.last.source, 'operation-deadline-unknown');
  // the next hours: at most one run per 10 minutes
  assert.ok((await h.run(h.now + HOUR)) <= HOUR / NO_PROGRESS_MAX_MS + 1);
  assert.equal(h.events.length, 1, 'one event, not one per run');
});

test('without the guard the same source would run every second (the before figure): the first wait is 1 s, then 30 s', async () => {
  const h = harness(() => [{ source: 'retention', at: 0 }]);
  await h.start();
  const first = h.slot!;
  await h.run(first);
  // after one run with no progress, the wait is 30 s, not 1 s
  assert.equal(h.slot! - h.now, NO_PROGRESS_MIN_MS);
});

test('a real wake() during the backoff is served within 1 s, and resets the backoff', async () => {
  const h = harness(() => [{ source: 'previews', at: 0 }]);
  await h.start();
  await h.run(h.now + 20 * 60_000);
  assert.ok(h.slot! - h.now > 1_000, 'backing off');
  await h.alarm.wake();
  assert.ok(h.slot! - h.now <= 1_000, `wake served in ${h.slot! - h.now} ms`);
  assert.equal((await h.run(h.now + 1_000)) >= 1, true);
  // the wake reset the streak: the next wait starts from 30 s again
  assert.equal(h.slot! - h.now <= NO_PROGRESS_MIN_MS, true);
});

test('a pump that writes is progress: an item that is being worked keeps its 1 s cadence', async () => {
  let left = 5;
  const h = harness(
    () => (left > 0 ? [{ source: 'ready-stage', at: 0 }] : []),
    () => {
      left--;
      h.write();
    },
  );
  await h.start();
  const runs = await h.run(h.now + 60_000);
  assert.equal(runs, 5, 'five runs, one per second, then nothing is due');
  assert.equal(h.slot, null, 'the alarm is deleted once nothing is due');
  assert.deepEqual(h.events, []);
});

test('only the stuck source waits: another source still runs when it is due', async () => {
  let other = 1_000_000 + 45_000;
  const runsOfOther: number[] = [];
  const h = harness(
    () => [
      { source: 'operation-deadline-retryable_failed', at: 0 },
      { source: 'turns', at: other },
    ],
    () => {
      if (h.now >= other) {
        runsOfOther.push(h.now);
        other = h.now + 20 * 60_000;
        h.write();
      }
    },
  );
  await h.start();
  await h.run(1_000_000 + 10 * 60_000);
  assert.deepEqual(runsOfOther, [1_000_000 + 45_000], "the other source ran on time, within the stuck one's backoff");
});

test('every source is named by a fixed label, never an id (the event carries only the label and the wait)', async () => {
  const h = harness(() => [
    { source: 'retention', at: 0 },
    { source: 'deletion', at: 0 },
  ]);
  await h.start();
  await h.run(h.now + 5 * 60_000);
  assert.deepEqual(Object.keys(h.events[0]!).sort(), ['event', 'source', 'waitMs']);
  assert.equal(h.events[0]!.source, 'deletion,retention');
});

test('a reply in flight (a poll source) keeps the 1 s cadence even when a pump writes nothing; its deadline bounds it', async () => {
  const h = harness(() => [{ source: 'coordinator', at: 0, poll: true }]);
  await h.start();
  const runs = await h.run(h.now + 60_000);
  assert.ok(runs >= 55, `${runs} runs in a minute`);
  assert.deepEqual(h.events, []);
});

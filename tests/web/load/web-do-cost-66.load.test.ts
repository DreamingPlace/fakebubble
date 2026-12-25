import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { topology54, type Player, type Topology54 } from '../fixtures/topology-54.ts';

/**
 * MEASUREMENT: what one player action costs in Durable Object work, counted in workerd on the real business object and the
 * real budget Worker (the counting fixtures cloudflare-business-66-worker.ts and cloudflare-budget-66-worker.ts read workerd's own
 * `cursor.rowsRead`, the figure Cloudflare bills as "Rows read", and count every RPC that reaches the budget entrypoint).
 *
 * Scenarios: one page open, one text reply, one voice + v8 reply, one idle minute of alarms, one minute with the budget Worker
 * failing (a reply in flight, a page polling), a business restart after N replies (what the start costs as history grows), and the
 * budget rows read per reservation as the call ledger grows from 1k to 100k rows. The figures are written to
 * work/part-66/measure.json and asserted against the ceilings (docs/status/part-66.md has the before / after table).
 *
 * PART66_MINUTE_MS shortens the two "minute" scenarios for a quick local run (default: a real minute, 60 000 ms).
 */
const MINUTE = Number(process.env.PART66_MINUTE_MS ?? 60_000);
const ENTRIES = {
  business: 'tests/web/fixtures/cloudflare-business-66-worker.ts',
  budget: 'tests/web/fixtures/cloudflare-budget-66-worker.ts',
};
const MODEL = { SIGNUP_BONUS_ENABLED: 'true' };
type Counts = { rpc: Record<string, number>; total: number; failed: number; rowsRead: number };
type BusinessCounts = { rowsRead: number; alarms: number; nextAlarmInMs: number | null };

async function harness(t: Parameters<typeof topology54>[0]) {
  const f = await topology54(t, undefined, MODEL, ENTRIES);
  await f.install();
  await f.configure({ scale: 0.02, slowEvery: 0 });
  const budget = async (path: string) => (await f.call({ action: 'budget-http', path })).json();
  const reset = async () => {
    await budget('/__66/reset');
    await f.business('/__test/66-reset');
  };
  const read = async () => ({
    budget: (await budget('/__66/counts')) as Counts,
    business: (await f.business('/__test/66-counts')) as BusinessCounts,
  });
  /** Paid provider calls (attempts) recorded so far: a reply's paid stages are the difference across it. */
  const attempts = async () =>
    ((await f.business('/__test/66-attempts')) as { provider: string; n: number }[])
      .filter((row) => row.provider !== 'byok')
      .reduce((sum, row) => sum + row.n, 0);
  const measure = async (work: () => Promise<unknown>) => {
    const before = await attempts();
    await reset();
    await work();
    const counts = await read();
    return { ...counts, paidStages: (await attempts()) - before };
  };
  return { f, budget, reset, read, measure };
}
const finished = (status: string) => ['published', 'failed', 'cancelled', 'unknown'].includes(status);
/** Every reply asks for voice (the app's only delivery). `text` is the v7 (旧) writer's reply, `voice` the v8 (新) one. */
async function reply(f: Topology54, player: Player, delivery: 'voice' | 'text') {
  const id = await f.send(player, undefined, 'voice');
  const last = await f.poll(player, id, 120_000);
  if (last?.status !== 'published' && process.env.PART66_DEBUG)
    console.log('PART66 reply', delivery, JSON.stringify(last));
  return last?.status as string;
}
/** A reply leaves a short tail (the shared settle of its last stage): wait until the budget stops moving. */
async function quiet(h: Awaited<ReturnType<typeof harness>>) {
  let before = -1;
  for (let i = 0; i < 20; i++) {
    const now = ((await h.budget('/__66/counts')) as Counts).total;
    if (now === before) return;
    before = now;
    await sleep(500);
  }
}
const report: Record<string, unknown> = {};
const save = () => {
  mkdirSync('work/part-66', { recursive: true });
  writeFileSync('work/part-66/measure.json', JSON.stringify(report, null, 2));
};

test('MEASURE: page open, text reply, voice + v8 reply, idle minute, failing minute, restart cost', async (t) => {
  const h = await harness(t);
  const { f } = h;
  const players = [await f.newPlayer(0), await f.newPlayer(1)];
  await f.business('/__test/66-writer?writer=v7');
  // Warm the object (its start reads the budget once) so the page open below is a page open, nothing else.
  assert.equal(await reply(f, players[0]!, 'text'), 'published');
  await quiet(h);

  const page = await h.measure(() => f.newPlayer(2));
  let status = '';
  const text = await h.measure(async () => {
    status = await reply(f, players[0]!, 'text');
    await quiet(h);
  });
  assert.equal(status, 'published');
  await f.business('/__test/66-writer?writer=v8');
  const voice = await h.measure(async () => {
    status = await reply(f, players[1]!, 'voice');
    await quiet(h);
  });
  assert.equal(status, 'published', 'the voice + v8 reply');
  const idle = await h.measure(() => sleep(MINUTE));
  Object.assign(report, { minuteMs: MINUTE, pageOpen: page, textReply: text, voiceV8Reply: voice, idleMinute: idle });
  save();

  // One minute with the budget Worker failing: a reply is sent and its page polls, as a player would. The object is started first
  // (a page open), as it is while players are on the site.
  await f.newPlayer(5);
  await h.budget('/__66/fail?on=1');
  let failingStatus = '';
  const failing = await h.measure(async () => {
    const started = Date.now();
    // The send itself may be refused while the budget is down (503); the page keeps polling either way.
    const id = await f.send(players[0]!, undefined, 'voice').catch(() => null);
    if (id) failingStatus = (await f.poll(players[0]!, id, MINUTE))?.status ?? 'pending';
    else {
      failingStatus = 'refused';
      while (Date.now() - started < MINUTE - 2_000) {
        await f
          .call(
            {
              action: 'edge',
              path: '/api/web/provider/bootstrap',
              headers: { cookie: players[0]!.cookie, 'cf-connecting-ip': players[0]!.ip },
            },
            200,
          )
          .catch(() => null);
        await sleep(1500);
      }
    }
    const left = MINUTE - (Date.now() - started);
    if (left > 0) await sleep(left);
  });
  await h.budget('/__66/fail?on=0');
  // Recovery after the failure: the reply finishes (or has ended), nothing is left behind.
  await sleep(5_000);

  // What a START of the business object costs as its history grows: restart after the replies above, then after 6 more.
  await f.restart();
  const restartA = await h.measure(() => f.newPlayer(3));
  for (let n = 0; n < 6; n++) assert.equal(await reply(f, players[n % 2]!, 'text'), 'published');
  await quiet(h);
  await f.restart();
  const restartB = await h.measure(() => f.newPlayer(4));

  Object.assign(report, {
    minuteMs: MINUTE,
    pageOpen: page,
    textReply: text,
    voiceV8Reply: voice,
    idleMinute: idle,
    failingMinute: { ...failing, replyStatus: failingStatus },
    startAfterFewReplies: restartA,
    startAfterSixMoreReplies: restartB,
  });
  save();
  console.log('PART66 ' + JSON.stringify(report));

  // ---- ceilings ----
  // A page open reads no budget.
  assert.equal(page.budget.total, 0, 'page open: no budget RPC');
  // A reply: one reservation and one settle per paid stage (text: draft + review; voice adds speech): <= stages x 2.
  for (const [name, m] of [
    ['text (v7) reply', text],
    ['voice + v8 reply', voice],
  ] as const) {
    assert.ok(m.paidStages >= 3, `${name}: draft, review and at least one speech segment (${m.paidStages})`);
    assert.ok(
      m.budget.total <= m.paidStages * 2,
      `${name}: budget RPCs ${m.budget.total} for ${m.paidStages} paid stages`,
    );
    // Budget rows read per RPC are a few primary-key reads, whatever the size of the ledger.
    assert.ok(m.budget.rowsRead <= m.budget.total * 20, `${name}: budget rows read ${m.budget.rowsRead}`);
  }
  // An idle minute: at most 2 budget RPCs, and the alarm does not wake every second.
  assert.ok(idle.budget.total <= 2, `idle minute budget RPCs ${idle.budget.total}`);
  assert.ok(idle.business.alarms <= 4, `idle minute alarms ${idle.business.alarms}`);
  // A failing minute: no busy loop. The backoff (1 s doubling) and the breaker bound the attempts.
  assert.ok(failing.budget.total <= 12, `failing minute budget RPCs ${failing.budget.total}`);
  assert.ok(failing.business.alarms <= 20, `failing minute alarms ${failing.business.alarms}`);
  // A start does not grow with history: the same cost after 6 more replies.
  assert.ok(restartB.budget.total <= restartA.budget.total, JSON.stringify({ restartA, restartB }));
  assert.ok(restartB.budget.total <= 2, `start budget RPCs ${restartB.budget.total}`);
  // The read + settle loop of the production tail (read 103 / settle 95 in 5 min, no reserve): a start re-settled EVERY known call
  // ever made. Now an attempt already settled in the budget Worker is never read or settled again.
  for (const [name, m] of [
    ['start after a few replies', restartA],
    ['start after six more', restartB],
  ] as const)
    assert.equal((m.budget.rpc.read ?? 0) + (m.budget.rpc.settle ?? 0), 0, `${name}: ${JSON.stringify(m.budget.rpc)}`);
});

test('MEASURE: budget rows read per reservation stay constant as the call ledger grows from 1k to 100k rows', async (t) => {
  const h = await harness(t);
  const { f } = h;
  const player = await f.newPlayer(0);
  assert.equal(await reply(f, player, 'text'), 'published');
  await quiet(h);
  const perReservation: Record<string, number> = {};
  let seeded = 0;
  for (const rows of [1_000, 10_000, 100_000]) {
    await h.budget(`/__66/seed?n=${(rows - seeded) / 2}&prefix=s${rows}`);
    seeded = rows;
    const m = await h.measure(async () => {
      assert.equal(await reply(f, player, 'text'), 'published');
      await quiet(h);
    });
    perReservation[rows] = Math.round(m.budget.rowsRead / Math.max(1, m.budget.rpc.reserve ?? 0));
  }
  report.budgetRowsReadPerReservation = perReservation;
  save();
  console.log('PART66 rows/reservation ' + JSON.stringify(perReservation));
  // Constant: the 100k ledger costs what the 1k ledger costs (a few PK lookups and the small totals table).
  assert.ok(perReservation[100_000]! <= perReservation[1_000]! + 4, JSON.stringify(perReservation));
  assert.ok(perReservation[100_000]! < 100, JSON.stringify(perReservation));
  // and the totals still equal the full recount, exactly
  const recount = (await h.budget('/__66/recount')) as { provider: string; spent: number; held: number }[];
  const summary = (await (await f.call({ action: 'budget-summary' })).json()) as {
    provider: string;
    spentMicros: number;
    heldMicros: number;
  }[];
  for (const row of recount) {
    const s = summary.find((x) => x.provider === row.provider)!;
    assert.deepEqual([s.spentMicros, s.heldMicros], [row.spent, row.held], row.provider);
  }
});

test('LOAD: 8 concurrent voice + v8 replies with a 100k-row ledger: no hangs, ceilings hold; then the budget throws: no busy loop', async (t) => {
  const h = await harness(t);
  const { f } = h;
  const players = await Promise.all(Array.from({ length: 8 }, (_, n) => f.newPlayer(n)));
  await h.budget('/__66/seed?n=50000&prefix=load');
  await f.business('/__test/66-writer?writer=v8');
  const m = await h.measure(async () => {
    const statuses = await Promise.all(players.map((p) => reply(f, p, 'voice')));
    assert.deepEqual(
      statuses.filter((s) => s !== 'published'),
      [],
      'all 8 published',
    );
    await quiet(h);
  });
  report.load8 = m;
  save();
  // Per paid stage (draft, review, each speech segment): one reservation and one settlement.
  assert.ok(m.paidStages >= 8 * 3, `paid stages ${m.paidStages}`);
  assert.ok(m.budget.total <= m.paidStages * 2, `budget RPCs ${m.budget.total} for ${m.paidStages} paid stages`);
  assert.ok(
    m.budget.rowsRead / Math.max(1, m.budget.total) < 100,
    `budget rows read per RPC ${m.budget.rowsRead / m.budget.total}`,
  );
  // The budget Worker now throws for 20 s while 8 replies are sent: bounded attempts, nothing hangs.
  await h.budget('/__66/fail?on=1');
  const window = Math.min(MINUTE, 20_000);
  let sent: { player: Player; id: string }[] = [];
  const failing = await h.measure(async () => {
    const ids = await Promise.all(players.map((p) => f.send(p, undefined, 'voice').catch(() => null)));
    sent = players.flatMap((player, n) => (ids[n] ? [{ player, id: ids[n] }] : []));
    await sleep(window);
  });
  await h.budget('/__66/fail?on=0');
  report.load8Failing = { ...failing, windowMs: window };
  save();
  console.log('PART66 load ' + JSON.stringify({ load8: m, failing }));
  // 8 replies x 2 begin attempts would be a busy loop at 1 s; the breaker opens after a handful of consecutive failures.
  assert.ok(failing.budget.total <= 16, `budget RPCs while failing ${failing.budget.total}`);
  // and every reply ends once the budget is back (published, or failed within its deadline): none is left hanging
  const ends = await Promise.all(sent.map(({ player, id }) => f.poll(player, id, 150_000)));
  assert.deepEqual(
    ends.filter((e) => !finished(e?.status ?? '')),
    [],
    'every reply reaches a final state',
  );
});

test('MEASURE: one 系统状态 reload, with 回复结束, 失败回复诊断 and 技术指标 off screen and on screen', async (t) => {
  const { f } = await harness(t);
  for (let n = 0; n < 4; n++) assert.equal(await reply(f, await f.newPlayer(n), 'voice'), 'published');
  // Some 3,000 replies over 31 days, one in twenty failed: rows cloned from the real replies, with the days spread by hand.
  const sql = async (statement: string) =>
    ((await f.business('/__test/66-sql', { sql: statement })) as { rows: Record<string, number>[] }).rows;
  for (const query of [
    'table=web_principals&also=world_id',
    'table=web_operations&also=principal_id,world_id,input_message_id,conversation_id&set=status=published',
    'table=web_operation_metrics&also=operation_id',
    'table=web_provider_attempts&also=operation_id&keep=phase,ordinal',
    'table=web_external_attempts&also=operation_id&keep=phase,ordinal',
  ])
    assert.ok((await f.business(`/__test/66-grow?${query}&copies=750&nofk=1`)).added >= 3_000, query);
  await sql('PRAGMA foreign_keys=ON');
  await sql('UPDATE web_operations SET created_at=created_at-(rowid%31)*86400000');
  await sql("UPDATE web_operation_metrics SET day=date('now','-'||(rowid%31)||' days')");
  await sql("UPDATE web_operations SET status='failed',stage_version=stage_version+1 WHERE rowid%20=7");
  // What each reply was charged, which 回复结束's 群聊 table adds up for the last 24 hours.
  await sql(`INSERT OR IGNORE INTO web_operation_models(operation_id,chosen,voice,points_charged,price_version,created_at)
    SELECT id,'deepseek',1,5,1,created_at FROM web_operations`);
  // A week of reply ends: four reasons in every hour.
  await sql(`WITH RECURSIVE h(n) AS (SELECT 0 UNION ALL SELECT n+1 FROM h WHERE n<167)
    INSERT OR IGNORE INTO web_reply_hours(hour,kind,code,stage,n)
    SELECT unixepoch('now')/3600-h.n,'failed',c.code,'queue',1
    FROM h,(SELECT 'QUEUE_LANE_BUSY' code UNION SELECT 'DISPATCH_REFUSED' UNION SELECT 'INTERNAL_ERROR' UNION SELECT 'PROVIDER_UNCONFIRMED') c`);
  const replies = (await sql('SELECT count(*) n FROM web_operations'))[0]!.n!;

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    f.call({
      action: 'edge',
      path: `/api/web/provider/admin/${path}`,
      method: 'POST',
      headers: { origin: 'https://fixture.invalid', 'content-type': 'application/json', ...headers },
      body,
    });
  const { token } = (await (await f.call({ action: 'grant' })).json()) as { token: string };
  const login = await post('login', { token });
  const session = {
    cookie: login.headers.get('set-cookie')!.split(';')[0]!,
    'x-csrf-token': ((await login.json()) as { csrf: string }).csrf,
  };
  const rowsOf = async (path: string, body: unknown = {}) => {
    await f.business('/__test/66-reset');
    await (await post(path, body, session)).text();
    return ((await f.business('/__test/66-counts')) as BusinessCounts).rowsRead;
  };
  const rows = {
    status: await rowsOf('system/status'),
    unknownCalls: await rowsOf('system/unknown-calls'),
    replyEnds: await rowsOf('system/reply-ends'),
    failedReplies: await rowsOf('system/failed-replies'),
    metrics14: await rowsOf('system/stage-latency', { days: 14 }),
    metrics31: await rowsOf('system/stage-latency', { days: 31 }),
  };
  const offScreen = rows.status + rows.unknownCalls;
  const onScreen = offScreen + rows.replyEnds + rows.failedReplies + rows.metrics14;
  Object.assign(report, { systemReload: { replies, ...rows, offScreen, onScreen } });
  save();
  console.log('系统状态 reload', JSON.stringify(report.systemReload));
  // The status itself costs what its fixed parts cost, never a read of every reply of the month.
  assert.ok(rows.status < 1_000, `the status read ${rows.status} rows`);
  assert.ok(rows.replyEnds > 600, 'the seeded week is what 回复结束 reads');
  assert.ok(rows.failedReplies > rows.status, 'the seeded failures are what 失败回复诊断 reads');
  assert.ok(rows.metrics31 > replies, 'the seeded month is what 技术指标 reads');
});

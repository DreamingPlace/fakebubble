import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { topology54 } from '../fixtures/topology-54.ts';

/**
 * Part 66, the business ALARM with no traffic (the 134-155 M rows an hour with zero requests). Run on the real business object in
 * workerd, with PRODUCTION-SIZE tables (100k+ operations, attempts and guests, cloned from real replies) and attempts in every state,
 * then ONE STUCK ITEM of each kind: an item that cannot complete and whose due time stays in the past.
 *
 * Fake time: the alarm runs back to back; the wait it schedules after each run is added up as simulated time, so "pumps per hour" is
 * the number of runs whose waits fill 3 600 s. Before Part 66 a due time in the past was re-armed at now + 1 s: 3 600 runs an hour.
 *
 * Ceilings: with no traffic and one stuck item of each kind, at most 10 runs in the first simulated hour; the rows one idle run
 * reads are bounded and do not grow with the tables; a real wake() is still served within 1 s; once the cause is gone the item
 * completes and the alarm goes quiet. Figures go to work/part-66/stuck.json (docs/status/part-66.md).
 */
const ENTRIES = {
  business: 'tests/web/fixtures/cloudflare-business-66-worker.ts',
  budget: 'tests/web/fixtures/cloudflare-budget-66-worker.ts',
};
type Alarm = {
  failed: string | null;
  rowsRead: number;
  nextInMs: number | null;
  sources: { source: string; inMs: number | null }[];
  state: { at: number | null; source: string | null; idlePumps: number } | null;
  top: { rows: number; calls: number; query: string }[];
};
const HOUR = 3_600_000;
/** PART66_BEFORE=1 measures the code before Part 66 (figures only, no ceilings; at most 30 runs per kind, extrapolated). */
const BEFORE = process.env.PART66_BEFORE === '1';
function check(value: unknown, message: string) {
  if (!BEFORE) assert.ok(value, message);
}
const report: Record<string, unknown> = {};
const save = () => {
  mkdirSync('work/part-66', { recursive: true });
  const file = BEFORE ? 'work/part-66/stuck-before.json' : 'work/part-66/stuck.json';
  const prior = existsSync('work/part-66/stuck.json')
    ? JSON.parse(readFileSync('work/part-66/stuck.json', 'utf8'))
    : {};
  writeFileSync(file, JSON.stringify({ ...prior, ...report }, null, 2));
};

test('ALARM: one stuck item of each kind at production size: <= 10 runs per idle hour, bounded rows, wake within 1 s', async (t) => {
  const f = await topology54(t, undefined, { SIGNUP_BONUS_ENABLED: 'true' }, ENTRIES);
  await f.install();
  await f.configure({ scale: 0.02, slowEvery: 0 });
  const step = (label: string) => process.env.PART66_DEBUG && console.log('STEP', label);
  const sql = async (statement: string, ...params: (string | number | null)[]) =>
    (await f.business('/__test/66-sql', { sql: statement, params })) as { rows: Record<string, unknown>[] };
  const alarm = async () => (await f.business('/__test/66-alarm?top=8')) as Alarm;
  const players = [await f.newPlayer(0), await f.newPlayer(1), await f.newPlayer(2)];
  for (const player of players) {
    const id = await f.send(player, undefined, 'voice');
    assert.equal((await f.poll(player, id, 120_000))?.status, 'published');
  }
  // Let the replies' tails finish, then measure one idle run at the small size.
  for (let i = 0; i < 5; i++) await alarm();
  const small = await alarm();

  // Production size: 100k+ operations, attempts in every state, 100k+ guests.
  /** Clones in chunks (a long request may restart the object, whose start checks every foreign key of these clones). */
  const grow = async (query: string, copies: number) => {
    let base = 0;
    for (let start = 0; start < copies; start += 2_000) {
      const result = await f.business(
        `/__test/66-grow?${query}&start=${start}&copies=${Math.min(copies, start + 2_000)}&base=${base}`,
      );
      assert.ok(result.added > 0, JSON.stringify(result));
      base = result.base;
    }
  };
  step('grow');
  const ops = Number((await sql('SELECT count(*) n FROM web_operations')).rows[0]!.n);
  const copies = Math.ceil(100_000 / ops);
  await grow(`table=web_principals&also=world_id&nofk=1`, copies);
  await grow(`table=web_guest_retention&also=principal_id,world_id&nofk=1`, copies);
  await grow(
    `table=web_operations&also=principal_id,world_id,input_message_id,conversation_id&set=status=published&nofk=1`,
    copies,
  );
  const attempts = Number((await sql('SELECT count(*) n FROM web_provider_attempts')).rows[0]!.n);
  await grow(`table=web_provider_attempts&also=operation_id&keep=phase,ordinal&nofk=1`, Math.ceil(100_000 / attempts));
  // Attempts in every state: UNKNOWN, sent, not_sent, known (settled locally; most of them were never marked settled remotely).
  await sql(
    "UPDATE web_provider_attempts SET state='unknown',outcome=NULL,charged_micros=NULL,usage_units=NULL,settled_at=NULL,receipt_json=NULL WHERE rowid%97=1",
  );
  await sql(
    "UPDATE web_provider_attempts SET state='sent',outcome=NULL,charged_micros=NULL,usage_units=NULL,settled_at=NULL,receipt_json=NULL WHERE rowid%97=2",
  );
  await sql(
    "UPDATE web_provider_attempts SET state='not_sent',outcome=NULL,charged_micros=NULL,usage_units=NULL,settled_at=NULL,receipt_json=NULL,sent_at=NULL WHERE rowid%97=3",
  );
  const sizes = (
    await sql(`SELECT (SELECT count(*) FROM web_operations) operations,(SELECT count(*) FROM web_provider_attempts) attempts,
      (SELECT count(*) FROM web_guest_retention) guests,(SELECT count(*) FROM web_principals) principals`)
  ).rows[0]!;
  for (let i = 0; i < 3; i++) await alarm();
  step('large');
  const large = await alarm();
  report.idle = { small: small.rowsRead, large: large.rowsRead, sizes, top: large.top.slice(0, 5) };
  save();
  // Bounded: the idle run reads (almost) the same rows at 100k+ rows as at a few dozen.
  check(large.rowsRead <= 2_000, `idle alarm read ${large.rowsRead} rows at production size`);
  check(large.rowsRead <= small.rowsRead * 1.5 + 200, `idle rows grew: ${small.rowsRead} -> ${large.rowsRead}`);

  // One stuck item of each kind. Each is a real row whose next step fails every time (a trigger refuses it, as a constraint, a
  // bug or a broken dependency would), with its due time already past.
  const now = Date.now();
  const opIds = (await sql("SELECT id FROM web_operations WHERE status='published' ORDER BY rowid LIMIT 3")).rows.map(
    (row) => String(row.id),
  );
  const stick = (name: string, id: string) =>
    sql(
      `CREATE TRIGGER ${name} BEFORE UPDATE OF status ON web_operations WHEN OLD.id='${id}'
       BEGIN SELECT RAISE(ABORT,'TEST66_STUCK'); END`,
    );
  const guest = String(
    (
      await sql(
        `SELECT r.principal_id id FROM web_guest_retention r JOIN web_principals p ON p.id=r.principal_id AND p.world_id=r.world_id
        WHERE p.kind='guest' AND r.principal_id LIKE '%-g5' LIMIT 1`,
      )
    ).rows[0]!.id,
  );
  const opLeft = async (id: string) =>
    Number(
      (await sql("SELECT count(*) n FROM web_operations WHERE id=? AND status IN ('retryable_failed','unknown')", id))
        .rows[0]!.n,
    );
  const kinds: Record<string, { seed(): Promise<unknown>; unstick(): Promise<unknown>; stuck(): Promise<boolean> }> = {
    'retryable_failed operation': {
      seed: async () => {
        await sql(
          "UPDATE web_operations SET status='retryable_failed',quota_state='reserved',stage_version=stage_version+1,deadline_at=? WHERE id=?",
          now - 60_000,
          opIds[0]!,
        );
        await stick('test66_stuck_op0', opIds[0]!);
      },
      unstick: () => sql('DROP TRIGGER test66_stuck_op0'),
      stuck: async () => (await opLeft(opIds[0]!)) > 0,
    },
    'unknown operation': {
      seed: async () => {
        await sql(
          "UPDATE web_operations SET status='unknown',quota_state='reserved',stage_version=stage_version+1,deadline_at=? WHERE id=?",
          now - 60_000,
          opIds[1]!,
        );
        await stick('test66_stuck_op1', opIds[1]!);
      },
      unstick: () => sql('DROP TRIGGER test66_stuck_op1'),
      stuck: async () => (await opLeft(opIds[1]!)) > 0,
    },
    'expired guest whose purge fails': {
      seed: async () => {
        await sql(
          "UPDATE web_guest_retention SET state='active',started_at=?,expires_at=? WHERE principal_id=?",
          now - 2 * 86_400_000,
          now - 86_400_000,
          guest,
        );
        await sql(
          `CREATE TRIGGER test66_stuck_guest BEFORE UPDATE OF state ON web_guest_retention WHEN OLD.principal_id='${guest}'
           BEGIN SELECT RAISE(ABORT,'TEST66_STUCK'); END`,
        );
      },
      unstick: () => sql('DROP TRIGGER test66_stuck_guest'),
      stuck: async () =>
        (await sql('SELECT state FROM web_guest_retention WHERE principal_id=?', guest)).rows[0]!.state === 'active',
    },
  };
  const stuck: Record<string, { afterSources: unknown[] } & Record<string, unknown>> = {};
  for (const [kind, item] of Object.entries(kinds)) {
    step(kind);
    await item.seed();
    // Time passes after the seed (the retention memo of who is due next is minutes old in production too).
    await f.business(`/__test/66-age?ms=${HOUR}`);
    // Simulated hour: add up the waits the alarm schedules.
    let elapsed = 0,
      runs = 0,
      rows = 0;
    const waits: number[] = [];
    let first: Alarm | null = null;
    while (elapsed < HOUR && runs < (BEFORE ? 30 : 200)) {
      const run = await alarm();
      first ??= run;
      if (run.failed && process.env.PART66_DEBUG) console.log('FAILED', run.failed);
      runs++;
      rows += run.rowsRead;
      const wait = Math.max(1_000, run.nextInMs ?? HOUR);
      waits.push(wait);
      elapsed += wait;
      // Fake time: the per-item retry clocks move on by the wait the alarm chose.
      await f.business(`/__test/66-age?ms=${wait}`);
    }
    const due = first!.sources.filter((source) => source.inMs !== null && source.inMs <= 0).map((s) => s.source);
    // A real wake (an accepted request) is still served within 1 s, whatever the backoff.
    const woken = (await f.business('/__test/66-wake')) as { nextInMs: number | null };
    // The cause goes away: the item completes, and the alarm stops asking for an immediate run.
    await item.unstick();
    // Seven hours pass (fake time for the per-item retry times: the retention backoff of a guest that failed many times is 6 h),
    // then the alarm runs.
    await f.business(`/__test/66-age?ms=${7 * HOUR}`);
    await f.business('/__test/66-wake');
    const errors: (string | null)[] = [];
    for (let i = 0; i < 3; i++) errors.push(((await alarm()) as unknown as { lastError: string | null }).lastError);
    const after = await alarm();
    const left = await item.stuck();
    stuck[kind] = {
      runsPerHour: elapsed >= HOUR ? runs : Math.round((runs * HOUR) / elapsed),
      rowsPerRun: Math.round(rows / runs),
      dueInPast: due,
      firstSource: first!.state?.source ?? null,
      waits: waits.slice(0, 8),
      wakeInMs: woken.nextInMs,
      completed: !left,
      errorsAfter: errors,
      afterInMs: after.nextInMs,
      lastError: (after as unknown as { lastError: string | null }).lastError,
      afterSources: after.sources.filter((source) => source.inMs !== null && source.inMs <= 1_000),
      top: first!.top.slice(0, 4),
    };
    report.stuck = stuck;
    save();
    if (left && process.env.PART66_DEBUG)
      console.log(
        'LOGS',
        f.logs
          .join('')
          .split('\n')
          .filter((line) => line.includes('"event"'))
          .slice(-8)
          .join('\n'),
      );
    check(runs <= 10, `${kind}: ${runs} runs in one idle hour (waits ${waits.slice(0, 10).join(',')})`);
    check(woken.nextInMs !== null && woken.nextInMs <= 1_000, `${kind}: wake scheduled in ${woken.nextInMs} ms`);
    // The item completes, or (when it can never complete: e.g. the seeded operation's quota no longer matches) it keeps a real
    // future due time: nothing is due again within a second.
    check(
      !left || stuck[kind]!.afterSources.length === 0,
      `${kind}: neither completed nor paced (${JSON.stringify(stuck[kind])})`,
    );
    check(after.nextInMs === null || after.nextInMs > 1_000, `${kind}: the alarm still runs every second`);
  }
});

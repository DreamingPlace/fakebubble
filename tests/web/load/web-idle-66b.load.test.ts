import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { topology54 } from '../fixtures/topology-54.ts';

/**
 * Part 66b: with no traffic almost nothing runs, and cost scales only with replies. Run on the real business object in workerd at
 * PRODUCTION SIZE (100k+ operations, provider attempts, guests and principals, cloned from real replies), with one item of EVERY kind
 * that Part 66 only throttled, each seeded with its REAL cause (no test trigger, except the one guest that truly cannot be purged):
 *
 *   - a reply left `retryable_failed` (legacy status) whose trial counters are already at 0 (the ledger refused WEB_QUOTA_STATE_INVALID);
 *   - a reply left `unknown` (legacy status) with an UNKNOWN provider call;
 *   - a reply in flight whose quota is already released (refused WEB_OPERATION_STALE);
 *   - a reply cut by a restart mid-call: its call is `sent` and its ticket already given back (refused WEB_EXTERNAL_BUDGET_INVALID);
 *   - a call left `sent` by a reply that had already ended (before 66b: held money missing from 未确认的调用);
 *   - an expired guest with an entitled reply in flight and no free-allowance row (purge refused WEB_RETENTION_SCOPE_UNSAFE);
 *   - an expired guest whose trial counters drifted to 0 (purge refused WEB_QUOTA_STATE_INVALID);
 *   - an expired guest whose purge cannot complete (a test trigger refuses it): held as 无法清除, never retried by the alarm.
 *
 * Measured (fake time, as Part 66's stuck test: the waits the alarm schedules are added up): alarm runs and rows read in one idle hour,
 * the no-progress guard (it must never fire), a business START with nothing pending (rows read, budget RPCs) and ONE reply (rows, RPCs
 * and the alarm runs during it). PART66B_BEFORE=1 measures the code before Part 66b (figures only, no ceilings). Figures go to
 * work/part-66/idle-66b.json (or idle-66b-before.json); docs/status/part-66.md, section 66b.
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
  lastError: string | null;
};
type Counts = { rpc: Record<string, number>; total: number; failed: number; rowsRead: number };
const HOUR = 3_600_000;
const BEFORE = process.env.PART66B_BEFORE === '1';
function check(value: unknown, message: string) {
  if (!BEFORE) assert.ok(value, message);
}
const report: Record<string, unknown> = {};
const save = () => {
  mkdirSync('work/part-66', { recursive: true });
  const file = BEFORE ? 'work/part-66/idle-66b-before.json' : 'work/part-66/idle-66b.json';
  const prior = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  writeFileSync(file, JSON.stringify({ ...prior, ...report }, null, 2));
};

test('66b at production size: an idle hour with every former stuck kind, a start with nothing pending, one reply', async (t) => {
  const f = await topology54(t, undefined, { SIGNUP_BONUS_ENABLED: 'true', TEST66_VERSION: 'test-66b' }, ENTRIES);
  await f.install();
  await f.configure({ scale: 0.02, slowEvery: 0 });
  const step = (label: string) => process.env.PART66_DEBUG && console.log('STEP', label);
  const sql = async (statement: string, ...params: (string | number | null)[]) =>
    ((await f.business('/__test/66-sql', { sql: statement, params })) as { rows: Record<string, unknown>[] }).rows;
  const alarm = async () => (await f.business('/__test/66-alarm?top=8')) as Alarm;
  const budget = async (path: string) => (await f.call({ action: 'budget-http', path })).json();
  const reset = async () => {
    await budget('/__66/reset');
    await f.business('/__test/66-reset');
  };
  const read = async () => ({
    budget: (await budget('/__66/counts')) as Counts,
    business: (await f.business('/__test/66-counts?top=6')) as {
      rowsRead: number;
      alarms: number;
      nextAlarmInMs: number | null;
      top: { rows: number; calls: number; query: string }[];
    },
  });
  const quiet = async () => {
    let before = -1;
    for (let i = 0; i < 20; i++) {
      const now = ((await budget('/__66/counts')) as Counts).total;
      if (now === before) return;
      before = now;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  const players = [await f.newPlayer(0), await f.newPlayer(1), await f.newPlayer(2), await f.newPlayer(3)];
  for (const player of players.slice(0, 3)) {
    const id = await f.send(player, undefined, 'voice');
    assert.equal((await f.poll(player, id, 120_000))?.status, 'published');
  }
  await quiet();

  // ---- Production size (as Part 66's stuck test): 100k+ operations, attempts, guests, principals ----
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
  const originals = (await sql("SELECT id FROM web_operations WHERE status='published' ORDER BY rowid")).map((row) =>
    String(row.id),
  );
  const copies = Math.ceil(100_000 / originals.length);
  await grow(`table=web_principals&also=world_id&nofk=1`, copies);
  await grow(`table=web_guest_retention&also=principal_id,world_id&nofk=1`, copies);
  await grow(
    `table=web_operations&also=principal_id,world_id,input_message_id,conversation_id&set=status=published&nofk=1`,
    copies,
  );
  const attempts = Number((await sql('SELECT count(*) n FROM web_provider_attempts'))[0]!.n);
  await grow(`table=web_provider_attempts&also=operation_id&keep=phase,ordinal&nofk=1`, Math.ceil(100_000 / attempts));
  // The clones are copies, not calls: none of them was ever reserved in the budget Worker. In production every known call older
  // than Part 66b was settled by Part 66's starts (its settled marks); the queue keeps only what is really pending.
  if (!BEFORE) await sql('DELETE FROM web_cost66b_pending');
  // The grow turns foreign keys off for its clones and its PRAGMA ON can be a no-op inside the request's transaction: production
  // always runs with them on (the purge refuses otherwise), so turn them back on here.
  await sql('PRAGMA foreign_keys=ON');
  assert.equal(Number((await sql('PRAGMA foreign_keys'))[0]!.foreign_keys), 1);
  const sizes = (
    await sql(`SELECT (SELECT count(*) FROM web_operations) operations,(SELECT count(*) FROM web_provider_attempts) attempts,
      (SELECT count(*) FROM web_guest_retention) guests,(SELECT count(*) FROM web_principals) principals`)
  )[0]!;
  for (const [table, n] of Object.entries(sizes)) assert.ok(Number(n) >= 100_000, `${table}: ${n} rows`);

  // ---- One item of every former stuck kind, each with its real cause ----
  step('seed');
  const now = Date.now();
  const [op0, op1, op2] = originals as [string, string, string];
  const opOf = async (id: string) =>
    (await sql('SELECT principal_id,ip_window_id,metering_type FROM web_operations WHERE id=?', id))[0]! as {
      principal_id: string;
      ip_window_id: string | null;
      metering_type: string | null;
    };
  const reopen = (id: string, status: string, quota: string) =>
    sql(
      `UPDATE web_operations SET status=?,quota_state=?,stage_version=stage_version+1,deadline_at=?,
      lease_epoch=NULL,lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE id=?`,
      status,
      quota,
      now - 60_000,
      id,
    );
  // (1) legacy retryable_failed, counters already at 0
  await reopen(op0, 'retryable_failed', 'reserved');
  const o0 = await opOf(op0);
  await sql('UPDATE web_principals SET trial_reserved=0 WHERE id=?', o0.principal_id);
  if (o0.ip_window_id) await sql('UPDATE web_ip_windows SET reserved=0 WHERE id=?', o0.ip_window_id);
  // (2) legacy unknown, with an UNKNOWN provider call (its money held for the owner)
  await reopen(op1, 'unknown', 'reserved');
  await sql(
    "UPDATE web_provider_attempts SET state='unknown',outcome=NULL,charged_micros=NULL,usage_units=NULL,settled_at=NULL,receipt_json=NULL WHERE operation_id=? AND phase='review'",
    op1,
  );
  // (3) a reply in flight whose quota is already released, and (4) a call cut by a restart whose ticket was already given back
  await reopen(op2, 'audio_running', 'released');
  await sql(
    "UPDATE web_provider_attempts SET state='sent',outcome=NULL,charged_micros=NULL,usage_units=NULL,settled_at=NULL,receipt_json=NULL WHERE operation_id=? AND phase='speech'",
    op2,
  );
  await sql(
    "UPDATE web_external_attempts SET dispatch_state='not_sent',sent_at=NULL,outcome=NULL,settled_at=NULL WHERE operation_id=? AND phase='speech'",
    op2,
  );
  await sql('UPDATE web_external_budgets SET reserved=0');
  // (4b) a call a restart left `sent` AFTER its reply had already ended (the pre-66b bug: invisible in 未确认的调用)
  const legacySent = (
    await sql(
      `SELECT a.operation_id op,a.phase phase,a.ordinal ordinal FROM web_provider_attempts a JOIN web_operations o ON o.id=a.operation_id
      WHERE o.status='published' AND a.state='known' AND a.operation_id LIKE '%-g11' LIMIT 1`,
    )
  )[0]! as { op: string; phase: string; ordinal: number };
  await sql(
    "UPDATE web_provider_attempts SET state='sent',outcome=NULL,charged_micros=NULL,usage_units=NULL,settled_at=NULL,receipt_json=NULL WHERE operation_id=? AND phase=? AND ordinal=?",
    legacySent.op,
    legacySent.phase,
    legacySent.ordinal,
  );
  const unknownBefore = Number(
    (
      await sql(
        "SELECT count(*) n FROM web_provider_attempts WHERE state IN ('unknown','sent') AND operation_id IN (?,?)",
        op1,
        op2,
      )
    )[0]!.n,
  );
  // Three expired guests (clones: each has a reply of its own, cloned from a real one).
  const guests = (
    await sql(
      `SELECT r.principal_id id,o.id op FROM web_guest_retention r JOIN web_principals p ON p.id=r.principal_id AND p.world_id=r.world_id
      JOIN web_operations o ON o.principal_id=r.principal_id WHERE p.kind='guest' AND r.principal_id LIKE '%-g7' GROUP BY r.principal_id LIMIT 3`,
    )
  ).map((row) => ({ id: String(row.id), op: String(row.op) }));
  assert.equal(guests.length, 3);
  // A clone's world row (the grow copies the world id, not the world): the purge checks the guest's world is its own.
  const worldColumns = (await sql("SELECT name FROM pragma_table_info('worlds')")).map(
    (row) => `"${String(row.name)}"`,
  );
  for (const world of await sql(
    `SELECT world_id FROM web_principals WHERE id IN (?,?,?) AND world_id NOT IN (SELECT id FROM worlds)`,
    ...guests.map((guest) => guest.id),
  )) {
    const original = String(world.world_id).replace(/-g7$/, '');
    await sql(
      `INSERT INTO worlds(${worldColumns.join(',')}) SELECT ${worldColumns
        .map((column) => (column === '"id"' ? '?' : column === '"owner_id"' ? `${column}||'-g7'` : column))
        .join(',')} FROM worlds WHERE id=?`,
      String(world.world_id),
      original,
    );
  }
  const expire = (id: string) =>
    sql(
      "UPDATE web_guest_retention SET state='active',started_at=?,expires_at=? WHERE principal_id=?",
      now - 400 * 86_400_000,
      now - 399 * 86_400_000,
      id,
    );
  for (const guest of guests) await expire(guest.id);
  // (5) an entitled reply in flight (points / a key holder's free reply: no free-allowance row, no IP window), deadline ahead
  await sql(
    `UPDATE web_operations SET status='unknown',quota_state='reserved',metering_type='entitled',ip_window_id=NULL,deadline_at=?,
    stage_version=stage_version+1 WHERE id=?`,
    now + 3 * HOUR,
    guests[0]!.op,
  );
  // (6) a trial reply in flight whose counters drifted to 0
  await sql(
    `UPDATE web_operations SET status='unknown',quota_state='reserved',deadline_at=?,stage_version=stage_version+1 WHERE id=?`,
    now + 3 * HOUR,
    guests[1]!.op,
  );
  await sql('UPDATE web_principals SET trial_reserved=0 WHERE id=?', guests[1]!.id);
  // (7) a purge that truly cannot complete (the one test trigger: a constraint, a bug or a broken dependency in production)
  await sql(
    `CREATE TRIGGER test66b_unpurgeable BEFORE UPDATE OF state ON web_guest_retention WHEN OLD.principal_id='${guests[2]!.id}'
     BEGIN SELECT RAISE(ABORT,'TEST66B_UNPURGEABLE'); END`,
  );
  await f.business(`/__test/66-age?ms=${HOUR}`);
  const logsBefore = f.logs.join('').length;

  // ---- One idle hour (fake time) ----
  step('hour');
  let elapsed = 0,
    runs = 0,
    rows = 0;
  const waits: (number | null)[] = [];
  const perRun: number[] = [];
  let last: Alarm | null = null;
  while (elapsed < HOUR && runs < (BEFORE ? 30 : 200)) {
    const run = await alarm();
    last = run;
    if (run.failed && process.env.PART66_DEBUG) console.log('FAILED', run.failed);
    runs++;
    rows += run.rowsRead;
    perRun.push(run.rowsRead);
    waits.push(run.nextInMs);
    if (run.nextInMs === null) break;
    const wait = Math.max(1_000, run.nextInMs);
    elapsed += wait;
    await f.business(`/__test/66-age?ms=${wait}`);
  }
  const logs = f.logs.join('').slice(logsBefore);
  const guard = logs.split('\n').filter((line) => line.includes('web_alarm_no_progress'));
  const ops = await sql(
    'SELECT status,quota_state FROM web_operations WHERE id IN (?,?,?,?,?) ORDER BY id',
    op0,
    op1,
    op2,
    guests[0]!.op,
    guests[1]!.op,
  );
  const unknownAfter = Number(
    (
      await sql(
        "SELECT count(*) n FROM web_provider_attempts WHERE state='unknown' AND operation_id IN (?,?)",
        op1,
        op2,
      )
    )[0]!.n,
  );
  const legacyState = String(
    (
      await sql(
        'SELECT state FROM web_provider_attempts WHERE operation_id=? AND phase=? AND ordinal=?',
        legacySent.op,
        legacySent.phase,
        legacySent.ordinal,
      )
    )[0]!.state,
  );
  const guestStates = await sql(
    'SELECT principal_id id,state FROM web_guest_retention WHERE principal_id IN (?,?,?)',
    ...guests.map((guest) => guest.id),
  );
  const ledger = (await f.business('/__test/66-retention')) as { held?: Record<string, unknown> } | null;
  const nowDue = (last?.sources ?? []).filter((source) => source.inMs !== null && source.inMs <= 1_000);
  report.sizes = sizes;
  report.idleHour = {
    runsPerHour: elapsed >= HOUR || last?.nextInMs === null ? runs : Math.round((runs * HOUR) / elapsed),
    rowsRead: rows,
    rowsPerRun: perRun,
    waits: waits.slice(0, 10),
    guardEvents: guard.length,
    nextInMs: last?.nextInMs ?? null,
    dueNow: nowDue,
    lastError: last?.lastError ?? null,
    replies: ops.map((row) => `${row.status}/${row.quota_state}`),
    unknownCalls: { before: unknownBefore, after: unknownAfter },
    legacySentCall: legacyState,
    guests: guestStates.map((row) => row.state),
    held: Object.keys(ledger?.held ?? {}).length,
    top: last?.top.slice(0, 4),
  };
  save();
  check(runs <= 2, `idle hour: ${runs} alarm runs (waits ${waits.join(',')})`);
  check(rows <= 20_000, `idle hour: ${rows} rows read (${perRun.join(',')})`);
  check(guard.length === 0, `the no-progress guard fired: ${guard.join(' | ')}`);
  check(nowDue.length === 0, `still due: ${JSON.stringify(nowDue)}`);
  // Every reply ended once, as failed (the player sees the normal failure state), and its quota is no longer held.
  for (const row of ops) check(row.status === 'failed' && row.quota_state === 'released', JSON.stringify(ops));
  // The UNKNOWN calls stay UNKNOWN (never retried, their money never released); the restart's `sent` call became UNKNOWN.
  check(unknownAfter === unknownBefore, `UNKNOWN calls ${unknownBefore} -> ${unknownAfter}`);
  check(legacyState === 'unknown', `the legacy sent call is now ${legacyState}`);
  // Two guests purged, the third held as 无法清除 (not retried by the alarm).
  check(
    guestStates.filter((row) => row.state === 'purged' || row.state === 'purging').length >= 2,
    JSON.stringify(guestStates),
  );
  check(Object.keys(ledger?.held ?? {}).length === 1, `held: ${JSON.stringify(ledger)}`);

  // A second idle hour: nothing at all.
  let second = 0;
  if (last?.nextInMs !== null && last?.nextInMs !== undefined && last.nextInMs <= HOUR) {
    await f.business(`/__test/66-age?ms=${HOUR}`);
    for (let i = 0; i < 5; i++) {
      const run = await alarm();
      second++;
      if (run.nextInMs === null || run.nextInMs > HOUR) break;
    }
  }
  report.secondHourRuns = second;
  save();
  check(second <= 1, `second idle hour: ${second} runs`);

  // ---- A business START with nothing pending ----
  step('start');
  if (BEFORE) {
    // The code before 66b ran the FULL foreign-key check at every start; these clones (parents not cloned) fail it, so that start
    // refuses here. Measured instead: the rows that check reads at this size (the rest of that start: ~38k schema rows + 1 RPC).
    await reset();
    await sql('SELECT count(*) n FROM pragma_foreign_key_check');
    report.start = { foreignKeyCheckRows: (await read()).business.rowsRead };
    save();
  } else {
    // (The clones break foreign keys; this version's deploy check ran at the first start, on the clean database, and is not repeated:
    // a later violation is found by 系统状态's 完整性检查, never by a start.)
    await f.restart();
    await reset();
    await f.newPlayer(6);
    const start = await read();
    // The same start again (the deploy's foreign-key check is already recorded for this version).
    await f.restart();
    await reset();
    await f.newPlayer(7);
    const again = await read();
    report.start = {
      first: { rowsRead: start.business.rowsRead, budget: start.budget.rpc, budgetRpcs: start.budget.total },
      second: { rowsRead: again.business.rowsRead, budget: again.budget.rpc, budgetRpcs: again.budget.total },
      top: again.business.top,
    };
    save();
    check(again.business.rowsRead <= 2_000, `start rows read ${again.business.rowsRead}`);
    check(again.budget.total === 0, `start budget RPCs ${JSON.stringify(again.budget.rpc)}`);
  }

  // ---- One reply at production size, its alarm runs counted ----
  step('reply');
  await quiet();
  await reset();
  const id = await f.send(players[3]!, undefined, 'voice');
  const status = (await f.poll(players[3]!, id, 120_000))?.status;
  await quiet();
  const replied = await read();
  report.reply = {
    status,
    rowsRead: replied.business.rowsRead,
    alarms: replied.business.alarms,
    budget: replied.budget.rpc,
    budgetRpcs: replied.budget.total,
    top: replied.business.top,
  };
  save();
  console.log('PART66B ' + JSON.stringify(report));
  assert.equal(status, 'published');
  check(replied.business.alarms <= 8, `reply alarm runs ${replied.business.alarms}`);
  // Before 66b: ~311k (three lookups of the reply's own calls walked Part 66's state index: every known call ever made).
  check(replied.business.rowsRead <= 20_000, `reply rows read ${replied.business.rowsRead}`);
  check(replied.budget.total <= 8, `reply budget RPCs ${replied.budget.total}`);
});

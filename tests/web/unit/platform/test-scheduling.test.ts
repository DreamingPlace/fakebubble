import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  checkAssignments,
  discover,
  execute,
  jobsFrom,
  onlyZombies,
  schedule,
} from '../../../../scripts/run-web-tests.ts';

function tree(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'test scheduling '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function add(file: string, source = '') {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
    return file;
  }
  return { cwd, add };
}

test('only confirmed zombie-only groups drain; a live member still blocks', () => {
  const zombie = '42 (build ) worker) Z 1 40 40 0';
  const other = '50 (node) R 40 50 40 0';
  assert.equal(onlyZombies(40, [other, zombie], 'linux'), true);
  assert.equal(onlyZombies(40, [zombie, '43 (workerd) S 1 40 40 0'], 'linux'), false);
  assert.equal(onlyZombies(40, [other], 'linux'), false);
  assert.equal(onlyZombies(40, ['  40 Z+', '  50 Ss'], 'darwin'), true);
  assert.equal(onlyZombies(40, ['  40 Z', '  40 R+'], 'darwin'), false);
});

test('the default and explicit one preserve a single serial run; concurrency is a strict opt-in', async () => {
  const files = ['tests/web/unit/a.test.ts', 'tests/web/load/b.test.ts'];
  for (const value of [undefined, '1']) {
    const { phases } = await schedule('.', files, jobsFrom(value));
    assert.deepEqual(phases, [{ name: 'serial', jobs: 1, files }]);
  }
  for (const value of ['4', '6']) assert.equal(jobsFrom(value), Number(value));
  for (const value of ['', '0', '01', ' 4', '4 ', '4\n', '+4', '-1', '1.5', '1e0', '7', '4x', 'Infinity'])
    assert.throws(() => jobsFrom(value), /WEB_TEST_JOBS/);
});

test('every root includes flat and nested tests, spaces and untracked files; empty or incomplete roots fail', (t) => {
  const { cwd, add } = tree(t);
  const expected: string[] = [];
  for (const root of [
    'tests/web/unit',
    'tests/web/integration',
    'tests/web/load',
    'tests/web/e2e',
    'apps/player-web/tests/components',
  ]) {
    add(root + '/helper.ts');
    if (!expected.length) assert.throws(() => discover(cwd, []), /Empty test root/);
    expected.push(add(root + '/flat.test.ts'), add(root + '/a b/further/a b.test.ts'));
  }
  add('tests/other/outside.test.ts');
  assert.deepEqual(discover(cwd, [expected[0]!]), expected.sort());
  assert.throws(() => discover(cwd, ['tests/web/unit/lost.test.ts']), /Missing tracked test/);
  rmSync(join(cwd, 'tests/web/e2e'), { recursive: true });
  assert.throws(() => discover(cwd, []), /ENOENT/);
});

test('the two assignments must form an exact, disjoint partition', () => {
  const first = { name: 'concurrent' as const, jobs: 4, files: ['a'] };
  const last = { name: 'exclusive' as const, jobs: 1, files: ['b'] };
  checkAssignments(['a', 'b'], [first, last]);
  assert.throws(() => checkAssignments(['a'], [first], new Map([['a', 'port']])), /Conflicting resources/);
  assert.throws(() => checkAssignments([], []), /Empty/);
  assert.throws(() => checkAssignments(['a', 'a'], [first]), /duplicate/);
  assert.throws(() => checkAssignments(['a', 'b'], [first]), /Unclassified/);
  assert.throws(() => checkAssignments(['a'], [first, last]), /unknown/);
  assert.throws(() => checkAssignments(['a', 'b'], [first, { ...last, files: ['a', 'b'] }]), /conflicting/);
  assert.throws(() => checkAssignments(['a', 'b'], [first, { ...last, jobs: 2 }]), /Conflicting concurrency/);
});

test('resources follow moved tests through helper imports, re-exports and dynamic imports', async (t) => {
  const { cwd, add } = tree(t);
  const safe = add('tests/web/unit/platform/nested/read.test.ts', "const origin = 'https://127.0.0.1:18491';");
  const port = add('tests/web/unit/platform/listener.test.ts', "import './barrel.ts';");
  add('tests/web/unit/platform/barrel.ts', "export * from './listener.ts';");
  add('tests/web/unit/platform/listener.ts', 'export const start = app => app.listen();');
  const dist = add('tests/web/integration/moved.test.ts', "await import('./mutate.ts');");
  add('tests/web/integration/mutate.ts', "import { rmSync as clear } from 'node:fs'; clear('apps/player-web/dist');");
  const late = add('tests/web/unit/late.test.ts', 'await import(name);');
  const measured = add('tests/web/unit/measured.test.ts', 'const elapsed = Date.now() - start;');
  const unknown = add('tests/web/unit/new-feature/other.test.ts');
  const custom = add(
    'tests/web/unit/platform/custom.test.ts',
    "import { Miniflare as MF } from 'miniflare'; new MF({});",
  );
  const entry = add(join('tests/web/fixtures', 'timed-client.ts'), 'setTimeout(callback, 20);');
  const timed = add('tests/web/integration/client.test.ts', `localRuntime(t, '${entry}');`);
  const exclusive = [
    timed,
    port,
    dist,
    late,
    measured,
    unknown,
    custom,
    add('tests/web/e2e/a.test.ts'),
    add('tests/web/load/nested/b.test.ts'),
  ];
  const { phases, reasons } = await schedule(cwd, [safe, ...exclusive], 6);
  assert.deepEqual(phases, [
    { name: 'concurrent', jobs: 6, files: [safe] },
    { name: 'exclusive', jobs: 1, files: exclusive },
  ]);
  assert.match(reasons.get(timed)!, /timer/);
  assert.match(reasons.get(port)!, /server/);
  assert.match(reasons.get(dist)!, /filesystem/);
  assert.match(reasons.get(dist)!, /shared checkout/);
  await assert.rejects(schedule(cwd, ['unknown.test.ts'], 4), /Unclassified/);
  await assert.rejects(schedule(cwd, [add('tests/web/unit/broken.test.ts', "import './gone.ts';")], 4), /ENOENT/);
});

test('web-cloudflare-http runs alone, whatever else its imports say; its neighbours do not', async (t) => {
  const { cwd, add } = tree(t);
  const name = 'web-cloudflare-http.integration.test.ts';
  const alone = add(`tests/web/integration/cloudflare/${name}`);
  const neighbour = add('tests/web/integration/cloudflare/web-cloudflare-other.integration.test.ts');
  const elsewhere = add(`tests/web/unit/cloudflare/${name}`);
  const { phases, reasons } = await schedule(cwd, [alone, neighbour, elsewhere], 4);
  assert.deepEqual(phases, [
    { name: 'concurrent', jobs: 4, files: [neighbour, elsewhere] },
    { name: 'exclusive', jobs: 1, files: [alone] },
  ]);
  assert.match(reasons.get(alone)!, /workerd ECONNRESET under pool contention/);
  const real = discover('.', []);
  const plan = await schedule('.', real, 4);
  const file = real.find((path) => path.endsWith('/' + name))!;
  assert.ok(plan.phases.find((phase) => phase.name === 'exclusive')!.files.includes(file));
  assert.ok(!plan.phases.find((phase) => phase.name === 'concurrent')!.files.includes(file));
});

test('web-cocreation-http runs in the exclusive phase', async () => {
  const file = 'tests/web/integration/cocreation/web-cocreation-http.integration.test.ts';
  const { phases } = await schedule('.', [file], 4);
  assert.deepEqual(phases, [
    { name: 'concurrent', jobs: 4, files: [] },
    { name: 'exclusive', jobs: 1, files: [file] },
  ]);
});

function summary(file?: string, tests = 1, cancelled = 0) {
  return {
    file,
    success: cancelled === 0,
    counts: { tests, passed: tests - cancelled, failed: 0, skipped: 0, cancelled },
  };
}

test('the pool drains before each exclusive file, even if results arrive before process close', async (t) => {
  t.mock.method(console, 'log', () => {});
  const { cwd, add } = tree(t);
  const files = ['unit/a', 'integration/b', 'load/c', 'e2e/d'].map((name) => add('tests/web/' + name + '.test.ts'));
  const plan = await schedule(cwd, files, 4);
  const order: string[][] = [];
  let active = false;
  const code = await execute(plan, new AbortController().signal, async (group, jobs, signal, report) => {
    assert.equal(active, false);
    active = true;
    order.push(group);
    assert.equal(jobs, order.length === 1 ? 4 : 1);
    for (const file of group) report(summary(file));
    report(summary(undefined, group.length));
    await new Promise<void>((done) => setImmediate(done));
    active = false;
    return 0;
  });
  assert.equal(code, 0);
  assert.deepEqual(order, [files.slice(0, 2), [files[2]], [files[3]]]);
  assert.equal(active, false);
});

test('nonzero exit, cancellation, duplicate, empty, missing or inconsistent summaries cannot pass', async (t) => {
  t.mock.method(console, 'error', () => {});
  const file = 'tests/web/unit/a.test.ts';
  const plan = await schedule('.', [file], 1);
  const run = (events: ReturnType<typeof summary>[], code = 0) =>
    execute(plan, new AbortController().signal, async (files, jobs, signal, report) => {
      for (const event of events) report(event);
      return code;
    });
  assert.equal(await run([summary(file), summary()], 17), 17);
  assert.notEqual(await run([summary(file, 1, 1), summary(undefined, 1, 1)]), 0);
  assert.notEqual(await run([summary(file), summary(file), summary(undefined, 2)]), 0);
  assert.notEqual(await run([summary(file, 0), summary(undefined, 0)]), 0);
  assert.notEqual(await run([summary()]), 0);
  assert.notEqual(await run([summary(file)]), 0);
  assert.notEqual(await run([summary(file), summary(undefined, 2)]), 0);
});

test('interruption prevents the next phase even if the current child returns zero', async (t) => {
  t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const { cwd, add } = tree(t);
  const first = add('tests/web/unit/a.test.ts');
  const last = add('tests/web/e2e/b.test.ts');
  const stop = new AbortController();
  const plan = await schedule(cwd, [first, last], 4);
  const code = await execute(plan, stop.signal, async (files, jobs, signal, report) => {
    assert.deepEqual(files, [first]);
    stop.abort();
    assert.equal(signal.aborted, true);
    report(summary(first));
    report(summary());
    return 0;
  });
  assert.notEqual(code, 0);
  assert.ok(errors.mock.calls.some((call) => String(call.arguments).includes(last)));
});

test('real isolated children report a spaced path, preserve assertion detail and reject an early zero exit', (t) => {
  const { cwd, add } = tree(t);
  const runner = new URL('../../../../scripts/run-web-tests.ts', import.meta.url);
  const file = 'tests/web/unit/space here.test.ts';
  const driver = add(
    'driver.mjs',
    `
    import { schedule, execute } from ${JSON.stringify(runner.href)};
    const plan = await schedule(process.cwd(), [${JSON.stringify(file)}], 1);
    process.exitCode = await execute(plan, new AbortController().signal);
  `,
  );
  // The driver runs just the synthetic file, outside the parent's test reporting channel.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const invoke = (body: string) => {
    add(file, body);
    return spawnSync(process.execPath, [driver], { cwd, env, encoding: 'utf8' });
  };
  const pass = invoke("import test from 'node:test'; test('synthetic pass', () => {});");
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /synthetic pass/);
  const fail = invoke(
    "import test from 'node:test'; import assert from 'node:assert/strict'; test('failure', () => assert.fail('original assertion'));",
  );
  assert.notEqual(fail.status, 0);
  assert.match(fail.stdout + fail.stderr, /original assertion/);
  assert.match(fail.stderr, /space here\.test\.ts/);
  const incomplete = invoke('process.exit(0);');
  assert.notEqual(incomplete.status, 0);
  assert.match(incomplete.stderr, /space here\.test\.ts/);
});

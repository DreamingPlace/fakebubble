import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assignShards,
  inventoryHash,
  parseArgs,
  parseShard,
  reconcile,
  restrictPlan,
  schedule,
  selectFiles,
  type ShardReport,
} from '../../../../scripts/run-web-tests.ts';

const names = Array.from({ length: 41 }, (_, index) => `tests/web/unit/f${String(index).padStart(2, '0')}.test.ts`);
const durations = Object.fromEntries(names.map((name, index) => [name, ((index * 37) % 23) + 0.5]));
const load = (shard: string[]) => shard.reduce((sum, file) => sum + (durations[file] ?? 0), 0);

test('assignment is a pure function of files, durations and shard count', () => {
  const first = assignShards(names, durations, 4);
  assert.deepEqual(assignShards(names, structuredClone(durations), 4), first);
  assert.deepEqual(assignShards([...names], { ...durations }, 4), first);
  assert.equal(first.length, 4);
  for (const shard of first) assert.deepEqual(shard, [...shard].sort());
});

test('every file lands in exactly one shard, however the durations look', () => {
  const tables: Record<string, number>[] = [
    durations,
    {},
    { [names[0]!]: 0, [names[1]!]: 1e9, 'tests/web/unit/gone.test.ts': 5 },
    Object.fromEntries(names.map((name) => [name, 1])),
  ];
  for (const table of tables)
    for (const total of [1, 2, 4, 7]) {
      const shards = assignShards(names, table, total);
      assert.equal(shards.length, total);
      assert.deepEqual(shards.flat().sort(), names);
    }
});

test('the longest files go first onto the lightest shard, so loads stay within one file of each other', () => {
  const loads = assignShards(names, durations, 4).map(load);
  assert.ok(Math.max(...loads) - Math.min(...loads) <= Math.max(...Object.values(durations)));
  assert.deepEqual(assignShards(['a', 'b'], { a: 10, b: 1 }, 2), [['a'], ['b']]);
});

test('a file without a duration goes to the lightest shard, without disturbing the known ones', () => {
  const known = { a: 10, b: 1, c: 5 };
  assert.deepEqual(assignShards(['a', 'b', 'c'], known, 2), [['a'], ['b', 'c']]);
  const grown = assignShards(['a', 'b', 'c', 'new'], known, 2);
  assert.deepEqual(grown, [['a'], ['b', 'c', 'new']]);
  const crowd = assignShards(['a', 'n1', 'n2', 'n3', 'n4'], { a: 10 }, 2);
  assert.deepEqual(crowd.flat().sort(), ['a', 'n1', 'n2', 'n3', 'n4']);
  assert.ok(crowd.every((shard) => shard.length >= 2 || shard.includes('a')));
});

test('shard and argument syntax are strict', () => {
  assert.deepEqual(parseShard('2/4'), { index: 2, total: 4 });
  for (const value of ['0/4', '5/4', '1/0', '1', '1/', '/4', '01/4', '1/04', '1/4 ', '-1/4', '1.5/4', 'a/b', ''])
    assert.throws(() => parseShard(value), /--shard/);
  assert.deepEqual(parseArgs([]), {});
  assert.deepEqual(parseArgs(['--shard', '3/4']), { shard: { index: 3, total: 4 } });
  assert.deepEqual(parseArgs(['--reconcile', 'dir', '--shards', '4']), { reconcile: { dir: 'dir', total: 4 } });
  const [a, b] = ['tests/web/unit/a.test.ts', './tests/web/e2e/b.test.ts'];
  assert.deepEqual(parseArgs([a, b]), { only: [a, b] });
  assert.deepEqual(parseArgs(['--', a, b]), { only: [a, b] });
  for (const args of [
    ['--'],
    ['--shard', '1/4', a],
    [a, '--shard', '1/4'],
    [a, '--watch'],
    [a, 'tests/web/unit'],
    ['--shard'],
    ['3/4'],
    ['--reconcile', 'dir'],
    ['--reconcile', 'dir', '--shards', '0'],
    ['x', 'y'],
  ])
    assert.throws(() => parseArgs(args), /Unexpected|--shards/);
});

test('a shard keeps the full run classification and covers exactly its files', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'test sharding '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const files = [
    'tests/web/unit/a.test.ts',
    'tests/web/unit/b.test.ts',
    'tests/web/load/c.test.ts',
    'tests/web/e2e/d.test.ts',
  ];
  for (const file of files) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), '');
  }
  const full = await schedule(cwd, files, 4);
  const part = restrictPlan(full, [files[1]!, files[3]!]);
  assert.deepEqual(
    part.phases.map((phase) => [phase.name, phase.jobs, phase.files]),
    [
      ['concurrent', 4, [files[1]]],
      ['exclusive', 1, [files[3]]],
    ],
  );
  assert.deepEqual([...part.reasons], [[files[3], full.reasons.get(files[3]!)]]);
  assert.throws(() => restrictPlan(full, [files[1]!, 'tests/web/unit/other.test.ts']), /Unclassified|unknown/);
});

test('named files are matched to the full run, in its order and once each; an unknown name is an error', () => {
  const files = ['tests/web/e2e/b.test.ts', 'tests/web/unit/a.test.ts', 'tests/web/unit/c.test.ts'];
  assert.deepEqual(selectFiles('/repo', files, [files[1]!, './' + files[0]!, '/repo/' + files[1]!]), files.slice(0, 2));
  for (const name of ['tests/web/unit/gone.test.ts', 'a.test.ts', '../tests/web/unit/a.test.ts'])
    assert.throws(() => selectFiles('/repo', files, [files[0]!, name]), /Not a test file of the full run/);
});

function report(index: number, total: number, assigned: string[], overrides: Partial<ShardReport> = {}): ShardReport {
  return {
    version: 1,
    shard: { index, total },
    jobs: 4,
    inventory: { files: names.length, sha256: inventoryHash(names) },
    exit: 0,
    seconds: 1,
    assigned,
    results: Object.fromEntries(
      assigned.map((file) => [file, { tests: 3, passed: 2, failed: 0, skipped: 1, cancelled: 0, seconds: 1 }]),
    ),
    ...overrides,
  };
}

const expected = { tests: names.length * 3, passed: names.length * 2, failed: 0, skipped: names.length, cancelled: 0 };
const good = () => assignShards(names, durations, 4).map((shard, index) => report(index + 1, 4, shard));

test('reconciliation passes only for the same files, each run once with a nonempty summary and no failure', () => {
  const result = reconcile(names, good(), 4);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.totals, expected);
  assert.equal(result.union, inventoryHash(names));
});

test('a dropped file fails and is named', () => {
  const shards = good();
  const dropped = shards[2]!.assigned[0]!;
  shards[2] = report(3, 4, shards[2]!.assigned.slice(1));
  const { problems } = reconcile(names, shards, 4);
  assert.ok(problems.includes(`Missing from every shard: ${dropped}`), problems.join('\n'));
});

test('a duplicated file fails and names the shards that ran it', () => {
  const shards = good();
  const twice = shards[0]!.assigned[0]!;
  shards[3] = report(4, 4, [...shards[3]!.assigned, twice]);
  const { problems } = reconcile(names, shards, 4);
  assert.ok(problems.includes(`Duplicated in shards 1, 4: ${twice}`), problems.join('\n'));
});

test('a missing, repeated, failed, stale or unreadable shard fails', () => {
  const run = (shards: unknown[], total = 4) => reconcile(names, shards, total).problems;
  assert.ok(run(good().slice(0, 3)).some((line) => line.startsWith('Shard 4/4: 0 reports')));
  assert.ok(run([...good(), good()[0]]).some((line) => line.startsWith('Shard 1/4: 2 reports')));
  assert.ok(run(good(), 3).some((line) => line.includes('not part of a 3-way run')));
  const failed = good();
  failed[1] = { ...failed[1]!, exit: 1 };
  assert.ok(run(failed).includes('Shard 2/4: exit 1'));
  const stale = good();
  stale[0] = { ...stale[0]!, inventory: { files: 1, sha256: '0'.repeat(64) } };
  assert.ok(run(stale).includes('Shard 1/4: ran against a different inventory'));
  assert.ok(run([...good(), null]).includes('Unreadable shard reports: 1'));
  const unrun = good();
  const file = unrun[0]!.assigned[0]!;
  delete unrun[0]!.results[file];
  assert.ok(run(unrun).includes(`Shard 1/4: no result for ${file}`));
});

test('a failed, cancelled or empty file fails and is named; the totals are reported, not compared', () => {
  const broken = (result: Partial<ShardReport['results'][string]>) => {
    const shards = good();
    const file = shards[0]!.assigned[0]!;
    shards[0]!.results[file] = { ...shards[0]!.results[file]!, ...result };
    return { file, problems: reconcile(names, shards, 4).problems };
  };
  let hit = broken({ passed: 1, failed: 1 });
  assert.ok(hit.problems.includes(`Shard 1/4: 1 failed in ${hit.file}`), hit.problems.join('\n'));
  hit = broken({ passed: 1, cancelled: 1 });
  assert.ok(hit.problems.includes(`Shard 1/4: 1 cancelled in ${hit.file}`), hit.problems.join('\n'));
  hit = broken({ tests: 0, passed: 0, skipped: 0 });
  assert.ok(hit.problems.includes(`Shard 1/4: empty summary for ${hit.file}`), hit.problems.join('\n'));
  const grown = good();
  const file = grown[2]!.assigned[0]!;
  grown[2]!.results[file] = { tests: 9, passed: 9, failed: 0, skipped: 0, cancelled: 0, seconds: 1 };
  const { problems, totals } = reconcile(names, grown, 4);
  assert.deepEqual(problems, []);
  assert.equal(totals.tests, expected.tests + 6);
});

function tree(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'test sharding run '));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const roots = [
    'tests/web/unit',
    'tests/web/integration',
    'tests/web/e2e',
    'tests/web/load',
    'apps/player-web/tests/components',
  ];
  const files = roots.map((root) => `${root}/one.test.ts`);
  for (const file of files) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), "import test from 'node:test'; test('one', () => {}); test('two', () => {});\n");
  }
  mkdirSync(join(cwd, 'config'));
  writeFileSync(join(cwd, 'config/test-durations.json'), JSON.stringify({ [files[0]!]: 3, [files[1]!]: 2 }));
  spawnSync('git', ['init', '-q'], { cwd });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.WEB_TEST_JOBS;
  const runner = fileURLToPath(new URL('../../../../scripts/run-web-tests.ts', import.meta.url));
  const invoke = (...args: string[]) => spawnSync(process.execPath, [runner, ...args], { cwd, env, encoding: 'utf8' });
  return { cwd, files, invoke };
}

test('real shard runs write reports that reconcile, and the reconciliation catches a tampered one', (t) => {
  const { cwd, files, invoke } = tree(t);
  for (const index of [1, 2]) {
    const run = invoke('--shard', `${index}/2`);
    assert.equal(run.status, 0, run.stdout + run.stderr);
  }
  const first = JSON.parse(readFileSync(join(cwd, 'work/web-tests/shard-1-of-2.json'), 'utf8')) as ShardReport;
  const second = JSON.parse(readFileSync(join(cwd, 'work/web-tests/shard-2-of-2.json'), 'utf8')) as ShardReport;
  assert.deepEqual([...first.assigned, ...second.assigned].sort(), [...files].sort());
  for (const shard of [first, second])
    for (const file of shard.assigned)
      assert.deepEqual(
        { ...shard.results[file], seconds: 0 },
        { tests: 2, passed: 2, failed: 0, skipped: 0, cancelled: 0, seconds: 0 },
      );
  const whole = invoke('--reconcile', 'work/web-tests', '--shards', '2');
  assert.equal(whole.status, 0, whole.stdout + whole.stderr);
  assert.match(whole.stdout, /Reconciliation passed/);

  const lost = first.assigned[0]!;
  first.assigned = first.assigned.slice(1);
  delete first.results[lost];
  writeFileSync(join(cwd, 'work/web-tests/shard-1-of-2.json'), JSON.stringify(first));
  const broken = invoke('--reconcile', 'work/web-tests', '--shards', '2');
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, new RegExp(`Missing from every shard: ${lost}`));
});

test('a run of named files runs only those, fails with them, and leaves no shard report', (t) => {
  const { cwd, files, invoke } = tree(t);
  writeFileSync(join(cwd, files[0]!), "import test from 'node:test'; test('bad', () => { throw new Error('no'); });\n");
  const pass = invoke('--', files[1]!, files[3]!);
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.match(pass.stdout, /Selected 2 of 5 files/);
  assert.match(pass.stdout, /tests 4\n/);
  assert.notEqual(invoke(files[0]!).status, 0);
  const unknown = invoke(files[1]!, 'tests/web/unit/gone.test.ts');
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Not a test file of the full run: tests\/web\/unit\/gone\.test\.ts/);
  assert.equal(existsSync(join(cwd, 'work/web-tests')), false);
});

test('a failing test in a shard fails that shard and still leaves its report', (t) => {
  const { cwd, files, invoke } = tree(t);
  writeFileSync(join(cwd, files[0]!), "import test from 'node:test'; test('bad', () => { throw new Error('no'); });\n");
  const run = invoke('--shard', '1/1');
  assert.notEqual(run.status, 0);
  const written = JSON.parse(readFileSync(join(cwd, 'work/web-tests/shard-1-of-1.json'), 'utf8')) as ShardReport;
  assert.notEqual(written.exit, 0);
  assert.equal(written.results[files[0]!]?.failed, 1);
});

test('the workflow runs every stage of pnpm check, the tests as shards, and reconciles them', () => {
  const repo = new URL('../../../../', import.meta.url);
  const scripts = (
    JSON.parse(readFileSync(new URL('package.json', repo), 'utf8')) as { scripts: Record<string, string> }
  ).scripts;
  const workflow = readFileSync(new URL('.github/workflows/check.yml', repo), 'utf8');
  const stages = scripts.check!.split(' && ').map((stage) => stage.replace(/^pnpm /, ''));
  assert.ok(stages.includes('test'));
  assert.equal(
    `${scripts['check:static']} && pnpm test`,
    scripts.check,
    'check:static is pnpm check without the tests',
  );
  for (const stage of stages.filter((name) => name !== 'test'))
    assert.ok(workflow.includes(`- run: pnpm ${stage}\n`), `check.yml does not run pnpm ${stage}`);
  assert.ok(workflow.includes('- run: pnpm web:player:build\n'));
  assert.equal(scripts.test, 'node scripts/run-web-tests.ts');
  assert.ok(workflow.includes('node scripts/run-web-tests.ts --shard ${{ matrix.shard }}/${{ env.SHARDS }}'));
  assert.ok(workflow.includes('node scripts/run-web-tests.ts --reconcile work/web-tests --shards ${{ env.SHARDS }}'));
  const matrix = /shard: \[([\d, ]+)\]/.exec(workflow)?.[1]?.split(',').map(Number);
  assert.deepEqual(
    matrix,
    Array.from({ length: Number(/SHARDS: (\d+)/.exec(workflow)?.[1]) }, (_, i) => i + 1),
  );
});

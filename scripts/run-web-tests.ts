import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { run, type EventData } from 'node:test';
import { spec } from 'node:test/reporters';
import { setTimeout as sleep } from 'node:timers/promises';
import type ts from 'typescript';

const roots = [
  'tests/web/unit',
  'tests/web/integration',
  'tests/web/e2e',
  'tests/web/load',
  'apps/player-web/tests/components',
];

export function jobsFrom(value: string | undefined) {
  if (value === undefined) return 1;
  if (!/^[1-6]$/.test(value)) throw new Error('WEB_TEST_JOBS must be an integer from 1 to 6');
  return Number(value);
}

export function discover(cwd: string, tracked: string[]) {
  const files: string[] = [];
  for (const root of roots) {
    const before = files.length;
    for (const entry of readdirSync(resolve(cwd, root), { recursive: true, withFileTypes: true })) {
      const file = relative(cwd, join(entry.parentPath, entry.name)).replaceAll('\\', '/');
      if (entry.isSymbolicLink()) throw new Error(`Ambiguous test path: ${file}`);
      if (entry.isFile() && entry.name.endsWith('.test.ts')) files.push(file);
    }
    if (files.length === before) throw new Error(`Empty test root: ${root}`);
  }
  // Include new local tests too. The index is only a guard against an incomplete checkout.
  const found = new Set(files);
  for (const file of tracked) {
    if (file.endsWith('.test.ts') && !found.has(file)) throw new Error(`Missing tracked test: ${file}`);
  }
  return files.sort();
}

type Phase = { name: 'serial' | 'concurrent' | 'exclusive'; jobs: number; files: string[] };

export function checkAssignments(files: string[], phases: Phase[], reasons = new Map<string, string>()) {
  const pending = new Set(files);
  if (!pending.size || pending.size !== files.length) throw new Error('Empty or duplicate discovery');
  for (const phase of phases) {
    if (phase.name !== 'concurrent' && phase.jobs !== 1) throw new Error(`Conflicting concurrency: ${phase.name}`);
    for (const file of phase.files) {
      if (phase.name === 'concurrent' && reasons.has(file)) throw new Error(`Conflicting resources: ${file}`);
      if (!pending.delete(file)) throw new Error(`Duplicate, conflicting or unknown assignment: ${file}`);
    }
  }
  if (pending.size) throw new Error(`Unclassified tests: ${[...pending].join(', ')}`);
}

// Files that run alone for a reason the import scan cannot see, by basename under tests/web/integration.
const alone = new Map([
  ['web-cloudflare-http.integration.test.ts', 'workerd ECONNRESET under pool contention'],
  ['web-cocreation-http.integration.test.ts', 'workerd ECONNRESET under pool contention'],
]);

// A new feature runs alone until its fixtures have been reviewed. Flat tests still get the same resource scan.
const features = new Set([
  'admin',
  'admission',
  'audio',
  'budget',
  'byok',
  'cast',
  'characters',
  'cloudflare',
  'cocreation',
  'conversation',
  'generation',
  'identity',
  'invites',
  'memes',
  'memory',
  'migrations',
  'platform',
  'player',
  'providers',
  'rehearsal',
  'retention',
  'review',
  'security',
  'stats',
  'turns',
  'account',
  'admin-access',
  'admin-models',
  'admin-operations',
  'admin-preview',
  'admin-ui',
  'character-workbench',
  'player-appearance',
  'player-chat',
]);

// These modules operate on caller-owned storage. Inspect construction in the test graph, not just the presence
// of a storage implementation in a transitive import. The shared runtime owns a fresh directory until dispose.
const storage = new Set([
  'apps/server/platform/store.ts',
  'apps/server/platform/recovery.ts',
  'apps/server/platform/web-local-static.ts',
  'apps/server/platform/web-local-config.ts',
  'apps/server/audio/web-private-audio-files.ts',
  'apps/server/budget/web-provider-budget.ts',
]);
const runtime = 'tests/cloudflare/runtime.ts';
const readOnly = new Set(['existsSync', 'readdirSync', 'readFileSync', 'statSync', 'lstatSync', 'realpathSync']);
const ordinary = new Set([
  'cloudflare:workers',
  'node:async_hooks',
  'node:assert/strict',
  'node:buffer',
  'node:crypto',
  'node:events',
  'node:module',
  'node:os',
  'node:path',
  'node:stream',
  'node:test',
  'node:timers/promises',
  'node:url',
  'node:util',
  'node:zlib',
  'typescript',
]);

function inspect(cwd: string, file: string, parser: typeof ts) {
  const source = parser.createSourceFile(file, readFileSync(resolve(cwd, file), 'utf8'), parser.ScriptTarget.Latest);
  const imports = new Set<string>();
  const risks = new Set<string>();
  const fixture = !/^(apps\/(server|player-web\/src)|packages|workers|config)\//.test(file);
  const dependency = (name: string, clause?: ts.ImportClause) => {
    if (name.startsWith('.')) {
      const target = relative(cwd, resolve(cwd, dirname(file), name)).replaceAll('\\', '/');
      if (target.startsWith('../') || target.endsWith('.test.ts'))
        throw new Error(`Unsafe test import: ${file} → ${target}`);
      if (target === runtime && file !== 'tests/web/fixtures/topology-54.ts') {
        const bindings = clause?.namedBindings;
        if (
          !bindings ||
          !parser.isNamedImports(bindings) ||
          bindings.elements.some((item) => (item.propertyName ?? item.name).text !== 'localRuntime')
        )
          risks.add('custom runtime');
      }
      if (target.endsWith('.ts')) imports.add(target);
      else if (!/\.(json|sql)$/.test(target)) risks.add('unreviewed module');
    } else if (name === 'node:fs') {
      const bindings = clause?.namedBindings;
      if (storage.has(file)) return;
      if (!bindings || clause?.name || !parser.isNamedImports(bindings)) risks.add('filesystem');
      else
        for (const item of bindings.elements) {
          const method = (item.propertyName ?? item.name).text;
          if (file === runtime && ['mkdtempSync', 'rmSync'].includes(method)) continue;
          if (!readOnly.has(method)) risks.add('filesystem');
        }
    } else if (name === 'miniflare') {
      if (file !== runtime) risks.add('custom Miniflare');
    } else if (
      name === 'node:sqlite' &&
      (storage.has(file) || file === 'apps/server/budget/web-provider-live-budget.ts')
    )
      return;
    else if (name === 'node:child_process' && file === 'apps/server/platform/web-local-config.ts') return;
    else if (!ordinary.has(name)) risks.add(name);
  };
  const visit = (node: ts.Node) => {
    if (
      parser.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      parser.isStringLiteral(node.moduleSpecifier)
    )
      dependency(node.moduleSpecifier.text, node.importClause);
    if (
      parser.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      parser.isStringLiteral(node.moduleSpecifier)
    )
      dependency(node.moduleSpecifier.text);
    if (parser.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === parser.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg && parser.isStringLiteralLike(arg)) dependency(arg.text);
        else risks.add('dynamic import');
      }
      const name = parser.isPropertyAccessExpression(callee)
        ? callee.name.text
        : parser.isIdentifier(callee)
          ? callee.text
          : '';
      if (
        (fixture && name === 'listen') ||
        ['createServer', 'initLocalInstance', 'initProviderInstance', 'buildWebPlayer'].includes(name)
      )
        risks.add('server or shared output');
      if (['chdir', 'getBuiltinModule', 'eval'].includes(name) || (name === 'require' && parser.isIdentifier(callee)))
        risks.add('process');
      if (file === runtime && name === 'rmSync' && node.arguments[0]?.getText(source) !== 'dir')
        risks.add('filesystem');
      if (fixture && name === 'setTimeout' && node.arguments[1]?.getText(source) !== '0') risks.add('timer');
      if (fixture && ['cpuUsage', 'timeEnd', 'measure', 'benchmark'].includes(name)) risks.add('measurement');
      if (
        fixture &&
        ['performance.now', 'process.hrtime', 'process.hrtime.bigint', 'AbortSignal.timeout'].includes(
          callee.getText(source),
        )
      )
        risks.add('timing');
    }
    if (fixture) {
      if (
        parser.isBinaryExpression(node) &&
        node.operatorToken.kind === parser.SyntaxKind.MinusToken &&
        !parser.isNumericLiteral(node.right) &&
        node.left.getText(source) === 'Date.now()'
      )
        risks.add('elapsed time');
      if (
        parser.isNewExpression(node) &&
        ['WebStore', 'WebProviderBudget', 'WebPrivateAudioFiles'].includes(node.expression.getText(source))
      )
        risks.add('disk store');
      if (parser.isPropertyAssignment(node) || parser.isShorthandPropertyAssignment(node)) {
        const name = node.name;
        if (!parser.isComputedPropertyName(name)) {
          if (['TEXT_CALL_TIMEOUT_MS', 'CONNECTION_HUNG_MS', 'callTimeoutMs'].includes(name.text))
            risks.add('provider deadline');
          if (file !== runtime && ['durableObjectsPersist', 'r2Persist', 'inspectorPort'].includes(name.text))
            risks.add('custom persistence or port');
        }
      }
      if (parser.isStringLiteralLike(node)) {
        // Worker entries are handed to testModules as paths, not imported by Node.
        if (/^tests\/web\/fixtures\/(?:[\w-]+\/)*[\w-]+\.ts$/.test(node.text)) imports.add(node.text);
        if (/apps\/player-web\/dist|scripts\/web-v1\.ts/.test(node.text)) risks.add('shared checkout');
        if (/cloudflare-(alarm|requeue-43)-worker\.ts$/.test(node.text)) risks.add('alarm recovery');
      }
    }
    parser.forEachChild(node, visit);
  };
  visit(source);
  return { imports, risks };
}

export async function schedule(cwd: string, files: string[], jobs: number) {
  const reasons = new Map<string, string>();
  const phases: Phase[] = [];
  if (jobs === 1) phases.push({ name: 'serial', files, jobs });
  else {
    const parser = (await import('typescript')).default;
    const modules = new Map<string, ReturnType<typeof inspect>>();
    for (const file of files) {
      const root = roots.find((path) => file.startsWith(path + '/'));
      if (!root) throw new Error(`Unclassified test: ${file}`);
      const parts = file.slice(root.length + 1).split('/');
      const risks = new Set<string>();
      if (/([./-])(load|e2e|bench(mark)?|perf(ormance)?)[./-]/.test(file)) risks.add('reserved group');
      if (parts.length > 1 && !features.has(parts[0]!)) risks.add('unreviewed feature');
      const reason = root === 'tests/web/integration' ? alone.get(parts[parts.length - 1]!) : undefined;
      if (reason) risks.add(reason);
      const seen = new Set<string>();
      const walk = (path: string) => {
        if (seen.has(path)) return;
        seen.add(path);
        const info = modules.get(path) ?? inspect(cwd, path, parser);
        modules.set(path, info);
        for (const risk of info.risks) risks.add(risk);
        for (const next of info.imports) walk(next);
      };
      walk(file);
      if (risks.size) reasons.set(file, [...risks].join(', '));
    }
    phases.push({ name: 'concurrent', jobs, files: files.filter((file) => !reasons.has(file)) });
    phases.push({ name: 'exclusive', jobs: 1, files: [...reasons.keys()] });
  }
  checkAssignments(files, phases, reasons);
  return { phases, reasons };
}

type Counts = ReturnType<typeof counts>;
type Summary = Pick<EventData.TestSummary, 'file' | 'success'> & { counts: Counts; duration_ms?: number };
type FileResult = Counts & { seconds: number };
const metrics = ['tests', 'passed', 'failed', 'skipped', 'cancelled'] as const;
const counts = () => ({ tests: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 });

function signalGroup(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function* linuxStats() {
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      yield readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (error) {
      // A process can disappear between listing /proc and reading its stat.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export function onlyZombies(group: number, rows: Iterable<string>, platform: 'linux' | 'darwin') {
  let found = false;
  for (const row of rows) {
    // Linux comm can contain spaces and parentheses. State, parent and group follow the final ')'.
    let pgid, state;
    if (platform === 'linux') {
      [state, , pgid] = row.slice(row.lastIndexOf(')') + 2).split(' ', 3);
    } else {
      [pgid, state] = row.trim().split(/\s+/);
    }
    if (pgid !== String(group)) continue;
    if (!state?.startsWith('Z')) return false;
    found = true;
  }
  return found;
}

function zombieGroup(pid: number) {
  if (process.platform === 'linux') return onlyZombies(pid, linuxStats(), 'linux');
  if (process.platform !== 'darwin') return false;
  const rows = execFileSync('ps', ['-axo', 'pgid=,stat='], { encoding: 'utf8' });
  return onlyZombies(pid, rows.split('\n'), 'darwin');
}

// Only the group created for this batch is ours. A crashed test can leave workerd alive after Node closes.
async function drain(pid: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    // Inspect survivors only at escalation boundaries so polling keeps its normal cadence.
    const signal = attempt === 5 ? 'SIGTERM' : attempt === 50 ? 'SIGKILL' : 0;
    if (!signalGroup(pid, 0)) return attempt <= 5;
    if (signal && (zombieGroup(pid) || !signalGroup(pid, signal))) return attempt <= 5;
    await sleep(50);
  }
  if (zombieGroup(pid)) return false;
  throw new Error(`Test process group did not exit: ${pid}`);
}

async function batch(files: string[], jobs: number, signal: AbortSignal, report: (summary: Summary) => void) {
  const grouped = process.platform !== 'win32';
  const child = fork(import.meta.filename, ['--phase', String(jobs), ...files], {
    detached: grouped,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  let force: NodeJS.Timeout | undefined;
  const interrupt = () => {
    if (!child.pid) return;
    if (grouped) signalGroup(child.pid, 'SIGTERM');
    else child.kill();
    force = setTimeout(() => {
      if (grouped) signalGroup(child.pid!, 'SIGKILL');
      else child.kill('SIGKILL');
    }, 2000);
  };
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    child.on('message', report);
    let errored = false;
    const code = await new Promise<number>((done) => {
      child.on('error', (error) => {
        errored = true;
        console.error(error);
      });
      child.once('close', (status, reason) => {
        if (reason) console.error(`Test runner terminated by ${reason}`);
        done(status ?? 1);
      });
    });
    clearTimeout(force);
    if (grouped && child.pid && !(await drain(child.pid))) throw new Error('Leaked test processes terminated');
    return errored ? 1 : code;
  } finally {
    clearTimeout(force);
    signal.removeEventListener('abort', interrupt);
  }
}

const seconds = (start: number) => ((performance.now() - start) / 1000).toFixed(2) + 's';

export async function execute(
  plan: Awaited<ReturnType<typeof schedule>>,
  signal: AbortSignal,
  launch = batch,
  results = new Map<string, FileResult>(),
) {
  const { phases, reasons } = plan;
  const pending = new Set(phases.flatMap((phase) => phase.files));
  const parallel = phases[0]!.jobs > 1;
  const totals = counts();
  const failed = new Set<string>();
  let exit = 0;
  let complete = false;
  let inconsistent = false;
  if (parallel) {
    console.log(`WEB_TEST_JOBS=${phases[0]!.jobs} discovered=${pending.size}`);
    for (const phase of phases) {
      console.log(`${phase.name}: ${phase.files.length} files`);
      for (const file of phase.files) console.log(`  ${file}  ${reasons.get(file) ?? ''}`);
    }
  }
  try {
    for (const phase of phases) {
      const start = performance.now();
      const groups = phase.name === 'exclusive' ? phase.files.map((file) => [file]) : [phase.files];
      for (const files of groups) {
        if (!files.length || signal.aborted) break;
        const remaining = new Set(files);
        const byFile = counts();
        const byRunner = counts();
        let summaries = 0;
        const code = await launch(files, phase.jobs, signal, ({ file, counts: result, success, duration_ms }) => {
          const bad = !success || result.failed || result.cancelled || !result.tests;
          if (file === undefined) {
            summaries++;
            for (const metric of metrics) byRunner[metric] += result[metric];
            if (bad) exit ||= 1;
          } else {
            const path = relative(process.cwd(), file).replaceAll('\\', '/');
            if (!remaining.delete(path) || !pending.delete(path) || bad) failed.add(path);
            if (!results.has(path)) {
              const own = { ...counts(), seconds: (duration_ms ?? 0) / 1000 };
              for (const metric of metrics) own[metric] = result[metric];
              results.set(path, own);
            }
            for (const metric of metrics) byFile[metric] += result[metric];
          }
        });
        for (const metric of metrics) totals[metric] += summaries === 1 ? byRunner[metric] : byFile[metric];
        const mismatch = metrics.some((metric) => byFile[metric] !== byRunner[metric]);
        const partial = summaries !== 1 || remaining.size > 0 || mismatch;
        inconsistent ||= partial;
        if (code !== 0 || partial) {
          console.error(
            `Runner exit=${code}, summaries=${summaries}, incomplete=${remaining.size}, count mismatch=${mismatch}`,
          );
          exit ||= code || 1;
        }
      }
      if (parallel) console.log(`${phase.name}: ${seconds(start)}`);
      if (signal.aborted) break;
    }
    complete = !signal.aborted && !pending.size && !inconsistent;
  } finally {
    if (failed.size) console.error(`Failed or duplicate files:\n${[...failed].join('\n')}`);
    if (pending.size) console.error(`Incomplete files:\n${[...pending].join('\n')}`);
    if (parallel) console.log(`${complete ? 'Total' : 'Partial'} ${seconds(0)}: ${JSON.stringify(totals)}`);
  }
  return exit || (!complete || failed.size ? 1 : 0);
}

export type Shard = { index: number; total: number };

export function parseShard(value: string): Shard {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value);
  const shard = match && { index: Number(match[1]), total: Number(match[2]) };
  if (!shard || shard.index > shard.total) throw new Error('--shard must be i/N with 1 <= i <= N');
  return shard;
}

const durationsPath = 'config/test-durations.json';
const reportDir = 'work/web-tests';
const reportName = ({ index, total }: Shard) => `shard-${index}-of-${total}.json`;

function readJson(cwd: string, path: string): unknown {
  return JSON.parse(readFileSync(resolve(cwd, path), 'utf8'));
}

export function readDurations(cwd: string) {
  const table = readJson(cwd, durationsPath) as Record<string, unknown>;
  for (const [file, seconds] of Object.entries(table))
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0)
      throw new Error(`${durationsPath}: invalid duration for ${file}`);
  return table as Record<string, number>;
}

// Longest known file first, each onto the lightest shard (the lowest index on a tie). A file without an entry comes
// after them and weighs the median of the known ones. Durations only steer the balance: whatever they say, every file
// lands in exactly one shard, and entries for files that no longer exist are ignored.
export function assignShards(files: string[], durations: Record<string, number>, total: number) {
  const known = files.filter((file) => Object.hasOwn(durations, file));
  const unknown = files.filter((file) => !Object.hasOwn(durations, file));
  known.sort((a, b) => durations[b]! - durations[a]! || (a < b ? -1 : a > b ? 1 : 0));
  const middle = known.map((file) => durations[file]!).sort((a, b) => a - b)[Math.floor(known.length / 2)];
  const shards = Array.from({ length: total }, () => ({ load: 0, files: [] as string[] }));
  for (const file of [...known, ...unknown]) {
    const lightest = shards.reduce((best, next) => (next.load < best.load ? next : best));
    lightest.files.push(file);
    lightest.load += durations[file] ?? middle ?? 1;
  }
  return shards.map((shard) => shard.files.sort());
}

// Classification is a property of each file alone, so a shard keeps the verdicts of the full run.
export function restrictPlan(plan: Awaited<ReturnType<typeof schedule>>, files: string[]) {
  const keep = new Set(files);
  const phases = plan.phases.map((phase) => ({ ...phase, files: phase.files.filter((file) => keep.has(file)) }));
  const reasons = new Map([...plan.reasons].filter(([file]) => keep.has(file)));
  checkAssignments(files, phases, reasons);
  return { phases, reasons };
}

export const inventoryHash = (files: string[]) =>
  createHash('sha256')
    .update(
      [...files]
        .sort()
        .map((file) => file + '\n')
        .join(''),
    )
    .digest('hex');

export type ShardReport = {
  version: 1;
  shard: Shard;
  jobs: number;
  inventory: { files: number; sha256: string };
  exit: number;
  seconds: number;
  assigned: string[];
  results: Record<string, FileResult>;
};

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function validReport(value: unknown): value is ShardReport {
  const report = value as ShardReport | null;
  return (
    !!report &&
    report.version === 1 &&
    Number.isInteger(report.shard?.index) &&
    Number.isInteger(report.shard?.total) &&
    isNumber(report.exit) &&
    isNumber(report.seconds) &&
    typeof report.inventory?.sha256 === 'string' &&
    Array.isArray(report.assigned) &&
    report.assigned.every((file) => typeof file === 'string') &&
    !!report.results &&
    Object.values(report.results).every((result) => metrics.every((metric) => isNumber(result?.[metric])))
  );
}

// Everything that must hold for the shards together to be one full run. Returns the problems; none means the same
// files ran exactly once, each with its own nonempty summary, and nothing failed or was cancelled. The summed counts
// are reported, not compared with a stored number.
export function reconcile(inventory: string[], reports: unknown[], total: number) {
  const problems: string[] = [];
  const totals = counts();
  const wanted = inventoryHash(inventory);
  const owners = new Map<string, number[]>();
  const valid = reports.filter(validReport);
  if (valid.length !== reports.length) problems.push(`Unreadable shard reports: ${reports.length - valid.length}`);
  for (let index = 1; index <= total; index++) {
    const matching = valid.filter((report) => report.shard.index === index && report.shard.total === total);
    if (matching.length !== 1) problems.push(`Shard ${index}/${total}: ${matching.length} reports, expected 1`);
  }
  for (const report of valid) {
    const name = `Shard ${report.shard.index}/${report.shard.total}`;
    if (report.shard.total !== total || report.shard.index < 1 || report.shard.index > total)
      problems.push(`${name}: not part of a ${total}-way run`);
    if (report.exit !== 0) problems.push(`${name}: exit ${report.exit}`);
    if (report.inventory.sha256 !== wanted) problems.push(`${name}: ran against a different inventory`);
    const assigned = new Set(report.assigned);
    for (const file of report.assigned) owners.set(file, [...(owners.get(file) ?? []), report.shard.index]);
    if (assigned.size !== report.assigned.length) problems.push(`${name}: lists a file twice`);
    for (const file of report.assigned)
      if (!Object.hasOwn(report.results, file)) problems.push(`${name}: no result for ${file}`);
    for (const [file, result] of Object.entries(report.results)) {
      if (!assigned.has(file)) problems.push(`${name}: result for unassigned ${file}`);
      if (!result.tests) problems.push(`${name}: empty summary for ${file}`);
      if (result.failed) problems.push(`${name}: ${result.failed} failed in ${file}`);
      if (result.cancelled) problems.push(`${name}: ${result.cancelled} cancelled in ${file}`);
      for (const metric of metrics) totals[metric] += result[metric];
    }
  }
  const wantedSet = new Set(inventory);
  for (const file of inventory) if (!owners.has(file)) problems.push(`Missing from every shard: ${file}`);
  for (const [file, shards] of owners) {
    if (!wantedSet.has(file)) problems.push(`Not in the inventory: ${file}`);
    if (shards.length > 1) problems.push(`Duplicated in shards ${shards.join(', ')}: ${file}`);
  }
  return { problems, totals, files: owners.size, union: inventoryHash([...owners.keys()]), inventory: wanted };
}

function readReports(cwd: string, dir: string) {
  const names = readdirSync(resolve(cwd, dir)).filter((name) => /^shard-\d+-of-\d+\.json$/.test(name));
  return names.sort().map((name) => {
    try {
      return readJson(cwd, join(dir, name));
    } catch {
      return null;
    }
  });
}

function reconcileMain(cwd: string, dir: string, total: number) {
  const inventory = discover(cwd, []);
  const reports = readReports(cwd, dir);
  const result = reconcile(inventory, reports, total);
  console.log(`Inventory: ${inventory.length} files, sha256 ${result.inventory}`);
  console.log(`Union:     ${result.files} files, sha256 ${result.union}`);
  for (const report of reports.filter(validReport))
    console.log(
      `  shard ${report.shard.index}/${report.shard.total}: ${report.assigned.length} files, ` +
        `${Object.values(report.results).reduce((sum, item) => sum + item.tests, 0)} tests, ` +
        `exit ${report.exit}, WEB_TEST_JOBS=${report.jobs}, wall ${report.seconds.toFixed(2)}s`,
    );
  console.log(`Totals:    ${JSON.stringify(result.totals)}`);
  if (result.problems.length) {
    console.error(`Reconciliation failed:\n${result.problems.join('\n')}`);
    return 1;
  }
  console.log('Reconciliation passed');
  return 0;
}

// The named files, as discovery spells them. A name that is not a test file of the full run is an error, never a
// smaller run that passes.
export function selectFiles(cwd: string, files: string[], names: string[]) {
  const wanted = new Set(names.map((name) => relative(cwd, resolve(cwd, name)).replaceAll('\\', '/')));
  const unknown = [...wanted].filter((file) => !files.includes(file));
  if (unknown.length) throw new Error(`Not a test file of the full run: ${unknown.join(', ')}`);
  return files.filter((file) => wanted.has(file));
}

type Options = { shard?: Shard; reconcile?: { dir: string; total: number }; only?: string[] };

export function parseArgs(argv: string[]): Options {
  // pnpm hands over the `--` of `pnpm test -- <files>`.
  const args = argv[0] === '--' ? argv.slice(1) : argv;
  if (!argv.length) return {};
  if (args.length && args.every((arg) => !arg.startsWith('-') && arg.endsWith('.test.ts'))) return { only: args };
  if (args.length === 2 && args[0] === '--shard') return { shard: parseShard(args[1]!) };
  if (args.length === 4 && args[0] === '--reconcile' && args[2] === '--shards') {
    if (!/^[1-9]\d*$/.test(args[3]!)) throw new Error('--shards must be a positive integer');
    return { reconcile: { dir: args[1]!, total: Number(args[3]) } };
  }
  throw new Error('Unexpected arguments to pnpm test');
}

async function main() {
  const jobs = jobsFrom(process.env.WEB_TEST_JOBS);
  const options = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();
  if (options.reconcile) {
    process.exitCode = reconcileMain(cwd, options.reconcile.dir, options.reconcile.total);
    return;
  }
  if (jobs > 1 && process.platform === 'win32') throw new Error('Parallel tests require POSIX process groups');
  const tracked = execFileSync('git', ['ls-files', '-z', '--', ...roots], { encoding: 'utf8' }).split('\0');
  const files = discover(cwd, tracked);
  let plan = await schedule(cwd, files, jobs);
  const { shard, only } = options;
  const assigned = shard ? assignShards(files, readDurations(cwd), shard.total)[shard.index - 1]! : files;
  if (shard) {
    plan = restrictPlan(plan, assigned);
    console.log(`Shard ${shard.index}/${shard.total}: ${assigned.length} of ${files.length} files`);
  }
  if (only) {
    const selected = selectFiles(cwd, files, only);
    plan = restrictPlan(plan, selected);
    console.log(`Selected ${selected.length} of ${files.length} files; the full suite did not run`);
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, interrupt);
  const results = new Map<string, FileResult>();
  const start = performance.now();
  let exit = 1;
  try {
    exit = await execute(plan, controller.signal, undefined, results);
  } finally {
    // Written even when the run failed, so the reconciliation can name what happened.
    if (shard) {
      const report: ShardReport = {
        version: 1,
        shard,
        jobs,
        inventory: { files: files.length, sha256: inventoryHash(files) },
        exit,
        seconds: Number(((performance.now() - start) / 1000).toFixed(2)),
        assigned,
        results: Object.fromEntries([...results].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
      };
      mkdirSync(resolve(cwd, reportDir), { recursive: true });
      writeFileSync(resolve(cwd, reportDir, reportName(shard)), JSON.stringify(report, null, 2) + '\n');
    }
  }
  process.exitCode = exit;
}

if (import.meta.main) {
  if (process.send && process.argv[2] === '--phase') {
    // Use Node's process isolation and spec output, not a parser for human-readable stdout.
    const tests = run({ files: process.argv.slice(4), concurrency: jobsFrom(process.argv[3]), isolation: 'process' });
    tests.on('test:summary', (result) => {
      if (!result.success) process.exitCode = 1;
      process.send!(result);
    });
    tests.pipe(new spec()).pipe(process.stdout);
  } else await main();
}

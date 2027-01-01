import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WEB_CHECK_PORTS } from '../apps/server/platform/web-local-config.ts';

/**
 * Runs the browser checks and prints one table. A new check adds its `scripts/check-web-<name>-browser.ts` and nothing else: this
 * runner finds the scripts by their file name, so package.json needs no line per check (the existing `check:web:*` lines stay).
 *
 *   pnpm check:web:all                         every script, one at a time, in name order, then the table
 *   pnpm check:web:all -- part-44 share-45     only the scripts whose name contains one of the words
 *   pnpm check:web:all -- --jobs 4             four at a time
 *   pnpm check:web:all -- --rerun-alone        a check that fails is run again alone, twice
 *   pnpm check:web:all -- --no-webkit          on a machine without WebKit (Chromium-only CI job): see WEBKIT
 *   pnpm check:web:all -- --webkit-only        only the checks in WEBKIT that use WebKit (`all` and `part`)
 *   pnpm check:web:all -- --no-timing-budget   on a machine whose timings say nothing (GitHub CI): see TIMING_BUDGET
 *
 * --jobs N (default 1). A check uses about a third of a core on average (1.5 at its peak) and about 1 GB. Its data root, scheduler
 * lock, log and player bundle are its own; the only thing two checks shared was the local server's port, so with N > 1 each of the N
 * slots gets its own port through WEB_CHECK_PORT (apps/server/platform/web-local-config.ts lists the 16 allowed, so N is at most 16).
 * With N > 1 the longest checks start first (by the seconds in the last results.json, else SERIAL_SECONDS), each result is printed the
 * moment it is known. A check that asserts a timing budget (TIMING_BUDGET) does not share the machine: while its budget is on it runs
 * alone, before the others start. --jobs 1 is the plain serial run: name order, no WEB_CHECK_PORT, the same output as always.
 *
 * --rerun-alone: when every check has run, each one that failed is run again with nothing else running, up to twice
 * (work/check-web-all/<name>.alone-<n>.log). It counts as passed, marked load-sensitive, only if both lone runs pass; if either fails it
 * stays red. The table's note column names every check that was re-run, why, and the lone exits.
 *
 * Run `pnpm web:player:build` first. Each check has a limit of 3 × its SERIAL_SECONDS value (or 10 minutes where it has none); a check
 * past it is killed (exit 124), counted as failed with its last output shown, and goes through --rerun-alone like any other failure.
 * Per-script output goes to work/check-web-all/<name>.log (the last lines are printed for a failure);
 * the table (name, exit code, seconds and a note where there is one) is printed and written to work/check-web-all/results.json.
 * Exit code 0 only if nothing failed; a skipped check is never counted as ok.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scripts = join(root, 'scripts');
const out = join(root, 'work', 'check-web-all');

/**
 * Known stale scripts: found by the file name like every other one, but skipped, each for its written reason. Empty: a stale script
 * is deleted, not skipped (scripts/check-dead-exports.ts reports a script that nothing runs, and the ratchet holds this map's size).
 * The skips of --no-webkit and --no-timing-budget are not stale scripts: they hold only on a machine that asks for them.
 */
const SKIP: Record<string, string> = {};

/**
 * Every check that names WebKit (the engine for iOS), and what it needs. `all`: it launches WebKit and fails without it, so
 * --no-webkit skips it. `part`: it runs its Chromium part when WebKit cannot be launched (its log says so), so --no-webkit runs it and
 * its row says the WebKit part runs in browser-webkit and the Mac gate. `opt-in`: Chromium unless the check's own variable asks for
 * WebKit, which this runner never sets. `--webkit-only` runs only the `all` and `part` entries. The runner refuses to start if a script
 * names webkit and is not listed, so a new WebKit check cannot pass as ok on a machine without WebKit.
 */
const WEBKIT: Record<string, 'all' | 'part' | 'opt-in'> = {
  'batch-36': 'part',
  browser: 'opt-in',
  'cocreation-47': 'part',
  'csp-watch-62': 'all',
  'first-screen-48': 'part',
  'part-41': 'part',
  'part-44': 'all',
  'part-63': 'part',
  'part-65': 'opt-in',
  'player-31b': 'part',
  'share-45': 'part',
};
const WEBKIT_ELSEWHERE = 'WebKit runs in browser-webkit and the Mac gate';
const WEBKIT_UNAVAILABLE = 'webkit unavailable';

/** With --webkit-only, a check whose log says WebKit was unavailable counts as failed (exit 1), never ok. */
export function effectiveWebkitExit(exit: number, logText: string, webkitOnly: boolean) {
  return webkitOnly && exit === 0 && logText.toLowerCase().includes(WEBKIT_UNAVAILABLE) ? 1 : exit;
}

/**
 * Checks that assert a timing budget. A shared CI machine's timings say nothing about the player's phone, so --no-timing-budget runs
 * every check with CHECK_TIMING_BUDGET=off: these skip only their timing assertions (and print that they did), and their row says so.
 * The Mac gate runs without the flag, budget on: each of these then runs with no other check beside it, whatever --jobs says, so the
 * budget measures the page and not the load of the other checks.
 */
const TIMING_BUDGET: Record<string, string> = {
  'first-screen-48':
    'timing budget (first paint 1 s, first card 1.5 s, bootstrap start < 1 s) off: only on the Mac gate',
};

/**
 * Seconds of the longest checks (60 s or more) in a serial run on a 4-core Linux machine, for --jobs N's order when the last results.json does not have a check (no file yet,
 * or a run of only some checks). A check in neither counts as 0 s: it starts after these.
 */
const SERIAL_SECONDS: Record<string, number> = {
  'admin-24b7d': 640,
  'console-24b6': 420,
  'admin-24b7f': 300,
  'admin-24b7b': 290,
  browser: 230,
  'batch-36': 210,
  'admin-59': 200,
  'admin-audit': 150,
  'console-24b6c': 140,
  'part-44': 140,
  'rehearsal-35': 130,
  'share-45': 120,
  'cocreation-47': 110,
  'clip-takes-30': 100,
  'console-24b6b': 90,
  'part-41': 80,
  'part-40': 70,
  'player-31b': 70,
};

const DEFAULT_CHECK_LIMIT_SECONDS = 600;
export const TIMEOUT_EXIT_CODE = 124;

/** Maximum seconds for one check: 3 × its SERIAL_SECONDS value, or 10 minutes where it has none. */
export function checkLimitSeconds(name: string, serialSeconds: Record<string, number> = SERIAL_SECONDS) {
  const estimate = serialSeconds[name];
  return estimate !== undefined && estimate > 0 ? estimate * 3 : DEFAULT_CHECK_LIMIT_SECONDS;
}

/** Runs one command with a hard time limit, killing the whole process group (SIGTERM, then SIGKILL) when exceeded. */
export function runWithLimit(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    log: string;
    limitMs: number;
    killGraceMs?: number;
    webkitOnly?: boolean;
  },
) {
  const started = Date.now();
  const killGraceMs = options.killGraceMs ?? 5000;
  const webkitOnly = options.webkitOnly ?? false;
  return new Promise<{ exit: number; seconds: number; timedOut: boolean }>((done) => {
    const stream = createWriteStream(options.log);
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env,
      detached: true,
    });
    child.stdout.pipe(stream, { end: false });
    child.stderr.pipe(stream, { end: false });
    let settled = false;
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const sendSignal = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already exited
        }
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      sendSignal('SIGTERM');
      killTimer = setTimeout(() => {
        if (!settled) sendSignal('SIGKILL');
      }, killGraceMs);
    }, options.limitMs);
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      stream.end(() => {
        const rawExit = timedOut ? TIMEOUT_EXIT_CODE : code;
        const logText = webkitOnly ? readFileSync(options.log, 'utf8') : '';
        const exit = effectiveWebkitExit(rawExit, logText, webkitOnly);
        done({ exit, seconds: Math.round((Date.now() - started) / 100) / 10, timedOut });
      });
    };
    child.on('error', () => finish(127));
    child.on('close', (code) => finish(code ?? 1));
  });
}

/** `check-web-<name>-browser.ts`, plus the two scripts whose package.json names are `check:web:browser` and `check:web:history`. */
function discover(files: string[]) {
  const names = new Set<string>();
  for (const file of files) {
    const match = /^check-web-(.+)-browser\.ts$/.exec(file);
    if (match) names.add(match[1]!);
  }
  names.add('browser'); // scripts/check-web-browser.ts (check:web:browser)
  names.add('history-24f'); // scripts/check-web-history-24f-browser.ts (check:web:history)
  return [...names].sort((a, b) => a.localeCompare(b));
}
const fileOf = (name: string) => (name === 'browser' ? 'check-web-browser.ts' : `check-web-${name}-browser.ts`);

async function main() {
  const flags = { jobs: 1, rerunAlone: false, noWebkit: false, webkitOnly: false, noTimingBudget: false };
  const words: string[] = [];
  const argv = process.argv.slice(2).filter((word) => word !== '--');
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index]!;
    if (word === '--jobs' || word.startsWith('--jobs=')) {
      const value = word === '--jobs' ? argv[++index] : word.slice('--jobs='.length);
      flags.jobs = /^\d+$/.test(value ?? '') ? Number(value) : 0;
      if (flags.jobs < 1 || flags.jobs > WEB_CHECK_PORTS.length) {
        console.error(`--jobs takes a whole number from 1 to ${WEB_CHECK_PORTS.length} (one port each)`);
        process.exit(2);
      }
    } else if (word === '--rerun-alone') flags.rerunAlone = true;
    else if (word === '--no-webkit') flags.noWebkit = true;
    else if (word === '--webkit-only') flags.webkitOnly = true;
    else if (word === '--no-timing-budget') flags.noTimingBudget = true;
    else if (word.startsWith('--')) {
      console.error(
        `unknown option ${word}; known: --jobs N, --rerun-alone, --no-webkit, --webkit-only, --no-timing-budget`,
      );
      process.exit(2);
    } else words.push(word);
  }
  if (flags.noWebkit && flags.webkitOnly) {
    console.error('--no-webkit and --webkit-only cannot be used together');
    process.exit(2);
  }

  const files = readdirSync(scripts);
  const all = discover(files).filter((name) => files.includes(fileOf(name)));
  const unlisted = all.filter(
    (name) => !(name in WEBKIT) && /\bwebkit\b/.test(readFileSync(join(scripts, fileOf(name)), 'utf8')),
  );
  if (unlisted.length) {
    console.error(
      `${unlisted.join(', ')} name webkit: list each in WEBKIT in scripts/check-web-all.ts with what it needs`,
    );
    process.exit(2);
  }
  const scoped = flags.webkitOnly ? all.filter((name) => WEBKIT[name] === 'all' || WEBKIT[name] === 'part') : all;
  const chosen = words.length ? scoped.filter((name) => words.some((word) => name.includes(word))) : scoped;
  if (!chosen.length) {
    console.error(`no browser check matches ${words.join(' ')}; known: ${all.join(', ')}`);
    process.exit(2);
  }
  mkdirSync(out, { recursive: true });

  interface Row {
    name: string;
    exit: number | 'skipped';
    seconds: number;
    note?: string;
    /** The lone runs of --rerun-alone, in order. */
    alone?: Array<{ exit: number; seconds: number; timedOut?: boolean }>;
    loadSensitive?: true;
  }

  const skipReason = (name: string) =>
    SKIP[name] ?? (flags.noWebkit && WEBKIT[name] === 'all' ? WEBKIT_ELSEWHERE : undefined);

  /** Runs one check to its end or its time limit; `port` is the slot's WEB_CHECK_PORT (none in a serial run: the default port). */
  function run(name: string, log: string, port?: number) {
    return runWithLimit(process.execPath, [join(scripts, fileOf(name))], {
      cwd: root,
      log,
      limitMs: checkLimitSeconds(name) * 1000,
      webkitOnly: flags.webkitOnly,
      env: {
        ...process.env,
        ...(port === undefined ? {} : { WEB_CHECK_PORT: String(port) }),
        ...(flags.noTimingBudget ? { CHECK_TIMING_BUDGET: 'off' } : {}),
      },
    });
  }
  const tail = (log: string) => readFileSync(log, 'utf8').split('\n').slice(-15).join('\n');

  /** Longest first: by the seconds in the last results.json, else SERIAL_SECONDS, else 0; equal ones in name order. */
  function longestFirst(names: string[]) {
    let last = new Map<string, number>();
    try {
      const previous = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')) as { rows?: Row[] };
      last = new Map(
        (previous.rows ?? []).flatMap((row) =>
          typeof row.exit === 'number' ? [[row.name, row.seconds] as const] : [],
        ),
      );
    } catch {
      // no results.json yet, or an unreadable one: SERIAL_SECONDS alone
    }
    const seconds = (name: string) => last.get(name) ?? SERIAL_SECONDS[name] ?? 0;
    return [...names].sort((a, b) => seconds(b) - seconds(a) || a.localeCompare(b));
  }

  const rows = new Map<string, Row>();
  const queue: string[] = [];
  for (const name of chosen) {
    const reason = skipReason(name);
    if (reason) {
      rows.set(name, { name, exit: 'skipped', seconds: 0, note: reason });
      console.log(`- ${name}: skipped (${reason})`);
    } else queue.push(name);
  }
  const parallel = flags.jobs > 1;
  const order = parallel ? longestFirst(queue) : queue;
  const noteOf = (name: string) =>
    [
      flags.noWebkit && WEBKIT[name] === 'part'
        ? `ran without WebKit; its WebKit part: ${WEBKIT_ELSEWHERE}`
        : undefined,
      flags.noTimingBudget ? TIMING_BUDGET[name] : undefined,
    ]
      .filter(Boolean)
      .join('; ') || undefined;

  /** One check of the run, from its `> name` line to its row. */
  async function inRun(name: string, port: number | undefined, ...notes: string[]) {
    const log = join(out, `${name}.log`);
    console.log(`> ${name} ...`);
    const { exit, seconds, timedOut } = await run(name, log, port);
    const timeoutNote = timedOut ? `timed out after ${checkLimitSeconds(name)} s` : undefined;
    const webkitUnavailable =
      flags.webkitOnly && exit !== 0 && readFileSync(log, 'utf8').toLowerCase().includes(WEBKIT_UNAVAILABLE)
        ? 'webkit unavailable in log (--webkit-only requires WebKit)'
        : undefined;
    const note = [...notes, timeoutNote, webkitUnavailable, noteOf(name)].filter(Boolean).join('; ');
    rows.set(name, { name, exit, seconds, ...(note ? { note } : {}) });
    if (parallel || timedOut)
      console.log(
        `${exit === 0 ? 'ok' : timedOut ? `FAILED (timed out after ${checkLimitSeconds(name)} s, exit ${exit})` : `FAILED (exit ${exit})`} ${name} ${seconds.toFixed(1)} s`,
      );
    if (exit !== 0) console.log(tail(log));
  }

  /** With several jobs, the checks whose timing budget is on: one at a time, before the pool starts. */
  const exclusive = parallel && !flags.noTimingBudget ? order.filter((name) => name in TIMING_BUDGET) : [];
  for (const name of exclusive) await inRun(name, WEB_CHECK_PORTS[0], 'ran alone: it asserts a timing budget');

  const pool = order.filter((name) => !exclusive.includes(name));
  const free = Array.from({ length: flags.jobs }, (_, slot) => slot);
  const runningAll = new Promise<void>((finished) => {
    const start = () => {
      while (free.length && pool.length) {
        const name = pool.shift()!;
        const slot = free.shift()!;
        void inRun(name, parallel ? WEB_CHECK_PORTS[slot] : undefined).then(() => {
          free.push(slot);
          free.sort((a, b) => a - b);
          start();
        });
      }
      if (!pool.length && free.length === flags.jobs) finished();
    };
    start();
  });
  await runningAll;

  if (flags.rerunAlone) {
    for (const name of chosen) {
      const row = rows.get(name)!;
      if (row.exit === 0 || row.exit === 'skipped') continue;
      row.alone = [];
      for (const attempt of [1, 2]) {
        console.log(`> ${name}: exit ${row.exit} in the run; alone, run ${attempt} of 2 ...`);
        const log = join(out, `${name}.alone-${attempt}.log`);
        const lone = await run(name, log);
        row.alone.push({ exit: lone.exit, seconds: lone.seconds, ...(lone.timedOut ? { timedOut: true } : {}) });
        if (lone.exit !== 0) {
          if (lone.timedOut)
            console.log(
              `FAILED (timed out after ${checkLimitSeconds(name)} s, exit ${lone.exit}) ${name} alone #${attempt}`,
            );
          console.log(tail(log));
          break;
        }
      }
      const exits = row.alone
        .map((lone) => (lone.timedOut ? `exit ${lone.exit} (timed out)` : `exit ${lone.exit}`))
        .join(', ');
      if (row.alone.length === 2 && row.alone.every((lone) => lone.exit === 0)) row.loadSensitive = true;
      const why = row.loadSensitive ? 'load-sensitive: failed in the run, passed alone twice' : 'red: failed alone';
      row.note = [why, `(alone: ${exits})`, row.note].filter(Boolean).join(' ');
      console.log(`${row.loadSensitive ? 'load-sensitive' : 'FAILED'} ${name}: alone ${exits}`);
    }
  }

  const table = chosen.map((name) => rows.get(name)!);
  const width = Math.max(...table.map((row) => row.name.length), 4);
  const notes = table.some((row) => row.note);
  const line = (a: string, b: string, c: string, d?: string) =>
    `${a.padEnd(width)}  ${b.padStart(7)}  ${c.padStart(8)}${d ? `  ${d}` : ''}`;
  console.log(`\n${line('name', 'exit', 'seconds', notes ? 'note' : undefined)}`);
  for (const row of table)
    console.log(line(row.name, String(row.exit), row.exit === 'skipped' ? '-' : row.seconds.toFixed(1), row.note));
  writeFileSync(
    join(out, 'results.json'),
    `${JSON.stringify({ at: new Date().toISOString(), rows: table }, null, 2)}\n`,
  );
  const skipped = table.filter((row) => row.exit === 'skipped').length;
  const loadSensitive = table.filter((row) => row.loadSensitive).length;
  const failed = table.filter((row) => row.exit !== 0 && row.exit !== 'skipped' && !row.loadSensitive).length;
  const extra = `${skipped ? `, ${skipped} skipped` : ''}${loadSensitive ? `, ${loadSensitive} load-sensitive` : ''}`;
  console.log(
    `\n${table.length - failed - skipped}/${table.length} ok (${failed} failed${extra}); table: work/check-web-all/results.json`,
  );
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) await main();

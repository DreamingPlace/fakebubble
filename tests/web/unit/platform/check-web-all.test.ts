import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  TIMEOUT_EXIT_CODE,
  checkLimitSeconds,
  effectiveWebkitExit,
  runWithLimit,
} from '../../../../scripts/check-web-all.ts';

test('with --webkit-only, exit 0 fails when the log contains "webkit unavailable"', () => {
  assert.equal(
    effectiveWebkitExit(0, 'webkit unavailable on this machine, iOS is not run here: Error: launch failed', true),
    1,
  );
  assert.equal(effectiveWebkitExit(0, 'webkit unavailable here: browserType.launch failed', true), 1);
  assert.equal(effectiveWebkitExit(0, 'WebKit Unavailable on host', true), 1);
});

test('with --webkit-only, exit 0 stays 0 when WebKit ran normally', () => {
  assert.equal(effectiveWebkitExit(0, 'ok: ran Chromium and WebKit checks', true), 0);
  assert.equal(effectiveWebkitExit(0, '', true), 0);
});

test('without --webkit-only, exit 0 stays 0 even if the log says "webkit unavailable"', () => {
  assert.equal(
    effectiveWebkitExit(0, 'webkit unavailable on this machine, only Chromium is run here: launch failed', false),
    0,
  );
});

test('non-zero exit codes are preserved unchanged', () => {
  assert.equal(effectiveWebkitExit(2, 'webkit unavailable', true), 2);
  assert.equal(effectiveWebkitExit(127, 'spawn failed', true), 127);
  assert.equal(effectiveWebkitExit(1, 'assertion failed', false), 1);
});

function withTempDir(fn: (dir: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'check-web-all-test-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

test('checkLimitSeconds uses 3x SERIAL_SECONDS or 10 minutes when absent', () => {
  assert.equal(checkLimitSeconds('admin-24b7d'), 640 * 3);
  assert.equal(checkLimitSeconds('player-31b'), 70 * 3);
  assert.equal(checkLimitSeconds('no-serial-estimate'), 600);
  assert.equal(checkLimitSeconds('custom', { custom: 40 }), 120);
  assert.equal(checkLimitSeconds('zero', { zero: 0 }), 600);
});

test(
  'runWithLimit returns the child exit code and output when finished before the limit',
  withTempDir(async (dir) => {
    const log = join(dir, 'ok.log');
    const result = await runWithLimit(process.execPath, ['-e', 'console.log("hello"); process.exit(0);'], {
      cwd: dir,
      env: process.env,
      log,
      limitMs: 5000,
    });
    assert.equal(result.exit, 0);
    assert.equal(result.timedOut, false);
    assert.match(readFileSync(log, 'utf8'), /hello/);

    const failLog = join(dir, 'fail.log');
    const failed = await runWithLimit(process.execPath, ['-e', 'console.error("boom"); process.exit(3);'], {
      cwd: dir,
      env: process.env,
      log: failLog,
      limitMs: 5000,
    });
    assert.equal(failed.exit, 3);
    assert.equal(failed.timedOut, false);
    assert.match(readFileSync(failLog, 'utf8'), /boom/);
  }),
);

test(
  'runWithLimit kills a hung check past its limit with exit 124 and keeps its output',
  withTempDir(async (dir) => {
    const log = join(dir, 'hang.log');
    const result = await runWithLimit(
      process.execPath,
      ['-e', 'console.log("last line before hang"); setInterval(() => {}, 1000);'],
      {
        cwd: dir,
        env: process.env,
        log,
        limitMs: 600,
        killGraceMs: 200,
      },
    );
    assert.equal(result.exit, TIMEOUT_EXIT_CODE);
    assert.equal(result.timedOut, true);
    assert.match(readFileSync(log, 'utf8'), /last line before hang/);
  }),
);

test(
  'runWithLimit escalates to SIGKILL when a hung check ignores SIGTERM',
  withTempDir(async (dir) => {
    const log = join(dir, 'stubborn.log');
    const result = await runWithLimit(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); console.log("ignoring sigterm"); setInterval(() => {}, 1000);'],
      {
        cwd: dir,
        env: process.env,
        log,
        limitMs: 600,
        killGraceMs: 200,
      },
    );
    assert.equal(result.exit, TIMEOUT_EXIT_CODE);
    assert.equal(result.timedOut, true);
    assert.match(readFileSync(log, 'utf8'), /ignoring sigterm/);
  }),
);

test(
  'runWithLimit kills grandchild processes in the check process group on timeout',
  withTempDir(async (dir) => {
    const log = join(dir, 'group.log');
    const pidFile = join(dir, 'grandchild.pid');
    const script = [
      'const { spawn } = require("node:child_process");',
      'const { writeFileSync } = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "inherit" });',
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      'console.log("spawned grandchild");',
      'setInterval(() => {}, 1000);',
    ].join('\n');
    const result = await runWithLimit(process.execPath, ['-e', script], {
      cwd: dir,
      env: process.env,
      log,
      limitMs: 1200,
      killGraceMs: 200,
    });
    assert.equal(result.exit, TIMEOUT_EXIT_CODE);
    assert.equal(result.timedOut, true);
    assert.match(readFileSync(log, 'utf8'), /spawned grandchild/);
    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(grandchildPid > 0);
    for (let i = 0; i < 20 && processAlive(grandchildPid); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(processAlive(grandchildPid), false, 'grandchild should be terminated with the process group');
  }),
);

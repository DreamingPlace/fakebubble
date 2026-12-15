import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { assertLocalRoot, localRuntime, WEB_CHECK_PORTS } from '../../../../apps/server/platform/web-local-config.ts';

/** 18491 by default; the browser-check runner's parallel slots use 18491–18506 through WEB_CHECK_PORT. */
const CHECK_PORTS = [
  18491, 18492, 18493, 18494, 18495, 18496, 18497, 18498, 18499, 18500, 18501, 18502, 18503, 18504, 18505, 18506,
];

test('local root and port belong only to this checkout', () => {
  const { parent, port } = localRuntime();
  assert.equal(port, process.env.WEB_CHECK_PORT === undefined ? 18491 : Number(process.env.WEB_CHECK_PORT));
  assert.ok(CHECK_PORTS.includes(port));
  assert.equal(parent, resolve('runtime/web-v1/public/db'));
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertLocalRoot(join(parent, 'local-b-unit'));
  assert.throws(() => assertLocalRoot(resolve(parent, '..', 'web.sqlite')), /WEB_LOCAL_ROOT_REQUIRED/);
  const otherRole = parent.includes('/control/') ? 'build' : 'control';
  assert.throws(
    () => assertLocalRoot(resolve(parent, '..', '..', otherRole, 'db', 'local-other-unit')),
    /WEB_LOCAL_ROOT_REQUIRED/,
  );
});

test('WEB_CHECK_PORT picks a port from the check range and nothing else', (t) => {
  const before = process.env.WEB_CHECK_PORT;
  t.after(() => {
    if (before === undefined) delete process.env.WEB_CHECK_PORT;
    else process.env.WEB_CHECK_PORT = before;
  });
  delete process.env.WEB_CHECK_PORT;
  assert.equal(localRuntime().port, 18491);
  for (const port of CHECK_PORTS) {
    process.env.WEB_CHECK_PORT = String(port);
    assert.equal(localRuntime().port, port);
  }
  assert.deepEqual(WEB_CHECK_PORTS, CHECK_PORTS);
  for (const bad of ['18490', '18507', '18441', '0', '', ' 18492', '18492.0', '1e4', 'abc']) {
    process.env.WEB_CHECK_PORT = bad;
    assert.throws(() => localRuntime(), /WEB_CHECK_PORT_INVALID/, bad);
  }
});

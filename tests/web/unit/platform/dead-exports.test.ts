import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allowEntryProblems,
  analyzeExports,
  findDeadExports,
  findUnreachableScripts,
  findUnusedCssClasses,
  loadAllowList,
  loadScriptAllowList,
  staleAllowEntries,
  staleScriptAllowEntries,
} from '../../../../scripts/check-dead-exports.ts';

// Part 22x: the repeatable dead-code check. A non-test module export that nothing outside tests calls fails the build.
test('no non-test module exports a value that nothing outside tests calls', () => {
  const dead = findDeadExports(loadAllowList());
  assert.deepEqual(
    dead.map((d) => `${d.file}: ${d.name}${d.testOnly ? ' (only tests use it)' : ''}`),
    [],
    'delete the symbol and its private helpers, or add it to config/dead-exports-allowlist.json with a reason',
  );
});

test('every allow-list entry still matches an uncalled export and carries a reason', () => {
  const allow = loadAllowList();
  assert.ok(allow.length > 0);
  assert.deepEqual(staleAllowEntries(allow), []);
  for (const entry of allow) assert.ok(entry.reason.length >= 10, entry.file);
});

test('the check does find an export with no caller: without the allow-list the Worker entrypoints and test seams show up', () => {
  const dead = findDeadExports([]);
  assert.ok(dead.some((d) => d.file === 'workers/web-cloudflare/business.ts' && d.name === 'default'));
  assert.ok(
    dead.some((d) => d.file === 'apps/server/admission/web-points.ts' && d.name === 'grantPoints' && d.testOnly),
  );
});

// Part 67: the check covers types, scripts and (report only) CSS classes, and every allow-list entry names its Part.
test('67 exported types count: a type the check sees as unused is reported with kind "type"', () => {
  const { dead } = sample("import { used } from '../../../../values.ts'; console.log(used);", {
    'values.ts': 'export type Unused = string;\nexport const used = 1;',
  });
  assert.deepEqual(
    dead.map((d) => [d.name, d.kind]),
    [['Unused', 'type']],
  );
});

test('67 every script is reached from package.json, check-web-all or the code, or is allow-listed with a reason and a part', () => {
  const allow = loadScriptAllowList();
  assert.deepEqual(findUnreachableScripts(allow), []);
  assert.deepEqual(staleScriptAllowEntries(allow), []);
  // Without the list, the manual tools show up (so the check does find an unreached script). The name is read from the list, not
  // written here: a string that names a script file counts as reaching it (that is how a test spawns one).
  const manual = allow[0]!.file;
  assert.ok(findUnreachableScripts([]).includes(manual), manual);
  assert.ok(!findUnreachableScripts([]).includes('scripts/check-web-all.ts'));
});

test('67 an allow-list entry without a reason or a part fails', () => {
  assert.deepEqual(allowEntryProblems({ file: 'a.ts', reason: 'a long enough reason', part: '67' }), []);
  assert.deepEqual(allowEntryProblems({ file: 'a.ts', reason: 'a long enough reason' }), ['needs a part']);
  assert.deepEqual(allowEntryProblems({ file: 'a.ts', reason: 'a long enough reason', part: 'later' }), [
    'needs a part',
  ]);
  assert.deepEqual(allowEntryProblems({ file: 'a.ts', part: '68' }), ['needs a reason']);
  for (const entry of [...loadAllowList(), ...loadScriptAllowList()])
    assert.deepEqual(allowEntryProblems(entry), [], entry.file);
});

test('67 the CSS report lists class selectors of main.css with no use in apps/player-web/src (report only)', () => {
  const { unused, maybeDynamic } = findUnusedCssClasses();
  assert.ok(Array.isArray(unused) && Array.isArray(maybeDynamic));
  assert.ok(!unused.includes('page-shell'), 'a class the source uses is not reported');
});

const main = 'apps/player-web/src/app/main.ts';

function sample(entry: string, files: Record<string, string>) {
  const result = analyzeExports({ sources: { [main]: entry, ...files } });
  const item = (file: string, name: string) => {
    const found = result.usage.find((row) => row.file === file && row.name === name);
    assert.ok(found, `${file}: ${name}`);
    return found;
  };
  return { ...result, item };
}

test('unused imports and shadowed parameters, destructuring and nested locals do not read the imported binding', () => {
  const { dead } = sample(
    `import { unused, parameter, local, field, nested } from '../../../../values.ts';
     function f(parameter, { field }) {
       const local = 1;
       { const nested = 2; return [parameter, local, field, nested]; }
     }
     f(1, { field: 2 });`,
    { 'values.ts': 'export const unused = 0, parameter = 1, local = 2, field = 3, nested = 4;' },
  );
  assert.deepEqual(
    dead.map((d) => d.name),
    ['field', 'local', 'nested', 'parameter', 'unused'],
  );
});

test('property names are not reads but shorthand values and computed keys are', () => {
  const { dead } = sample(
    `import { size, label, short, key } from '../../../../values.ts';
     interface Shape { size: number; label(): string }
     const obj = { size: 1, label() {}, short, [key]: true };
     console.log(obj.size, obj.label());`,
    { 'values.ts': 'export const size = 1, label = 2, short = 3, key = "name";' },
  );
  assert.deepEqual(
    dead.map((d) => d.name),
    ['label', 'size'],
  );
});

test('a local read reaches the declaration but not the export, including an independently imported re-export', () => {
  const { item, dead } = sample("import '../../../../facade.ts';", {
    'facade.ts': `import { start } from './impl.ts';
      export { start } from './impl.ts';
      export function run() { start(); }
      run();`,
    'impl.ts': 'export function start() {}',
  });
  assert.deepEqual(dead, []);
  assert.equal(item('facade.ts', 'run').declaration, 'production');
  assert.equal(item('facade.ts', 'run').usage, 'unconsumed');
  assert.equal(item('facade.ts', 'start').usage, 'unconsumed');
  assert.equal(item('impl.ts', 'start').usage, 'production');
});

test('named import and export aliases follow each path, not a sibling alias of the same symbol', () => {
  const { item } = sample("import { final as go } from '../../../../api.ts'; go();", {
    'impl.ts': 'export function start() {}',
    'middle.ts': "import { start as local } from './impl.ts'; export { local as used, local as spare };",
    'api.ts': "export { used as final } from './middle.ts';",
  });
  assert.equal(item('api.ts', 'final').usage, 'production');
  assert.equal(item('middle.ts', 'used').usage, 'production');
  assert.equal(item('middle.ts', 'spare').usage, 'unconsumed');
  assert.equal(item('impl.ts', 'start').usage, 'production');
});

test('star chains and cycles follow selected names, respect explicit overrides and exclude default', () => {
  const { item, dead } = sample("import { a, b } from '../../../../barrel.ts'; console.log(a, b);", {
    'barrel.ts': "export * from './more.ts'; export { b } from './override.ts';",
    'more.ts': "export * from './barrel.ts'; export * from './impl.ts';",
    'impl.ts': 'export const a = 1, b = 2, c = 3; export default 4;',
    'override.ts': 'export const b = 5;',
  });
  assert.equal(item('impl.ts', 'a').usage, 'production');
  assert.equal(item('override.ts', 'b').usage, 'production');
  assert.deepEqual(
    dead.map((d) => d.name),
    ['b', 'c', 'default'],
  );
});

test('type imports, qualified import types and typeof select only the named members', () => {
  const { dead, item } = sample(
    `import type { Model as M } from '../../../../types.ts';
     const v: M = {};
     const t: import('../../../../types.ts').Info = v;
     const f: typeof import('../../../../types.ts').read = () => t;
     f();`,
    {
      'types.ts':
        'export interface Model {} export type Info = Model; export function read() {} export type Spare = 0;',
    },
  );
  assert.equal(item('types.ts', 'Model').usage, 'production');
  assert.equal(item('types.ts', 'read').usage, 'production');
  assert.deepEqual(dead, [{ file: 'types.ts', name: 'Spare', kind: 'type', testOnly: false }]);
});

test('namespace reads distinguish qualified types, static indices, destructuring and a shadowed namespace', () => {
  const { dead, item } = sample(
    `import * as ns from '../../../../lib.js';
     const { a: local } = ns;
     const v: ns.T = local;
     console.log(v, ns.b, ns['c']);
     function f(ns) { return ns.unused; } f({ unused: 1 });`,
    { 'lib.ts': 'export type T = number; export const a = 1, b = 2, c = 3, unused = 4;' },
  );
  assert.deepEqual(
    dead.map((d) => d.name),
    ['unused'],
  );
  for (const name of ['a', 'b', 'c', 'T']) assert.equal(item('lib.ts', name).usage, 'production');
});

test('literal imports resolve awaited members, then callbacks and parallel browser loads', () => {
  const { dead, item } = sample(
    `const { first: run } = await import('./lazy.js'); run();
     const mod = await import('./lazy.js'); mod.second();
     (await import('./lazy.js')).third();
     import('./lazy.js').then(m => m.fourth());
     Promise.all([ready(), import('./lazy.js')]).then(([, m]) => m.fifth());`,
    {
      'apps/player-web/src/app/lazy.ts':
        'export const first = f, second = f, third = f, fourth = f, fifth = f, spare = f; function f() {}',
    },
  );
  assert.deepEqual(
    dead.map((d) => d.name),
    ['spare'],
  );
  for (const name of ['first', 'second', 'third', 'fourth', 'fifth'])
    assert.equal(item('apps/player-web/src/app/lazy.ts', name).usage, 'production');
});

test('an escaped namespace, a runtime key and an unknown module specifier require review', () => {
  const { dead, item, unresolved } = sample(
    `import * as ns from '../../../../one.ts';
     consume(ns);
     const mod = await import('../../../../two.ts');
     mod[key]();
     await import(path);`,
    { 'one.ts': 'export const a = 1;', 'two.ts': 'export const b = 2;' },
  );
  assert.deepEqual(dead, []);
  assert.equal(item('one.ts', 'a').usage, 'unresolved');
  assert.equal(item('two.ts', 'b').usage, 'unresolved');
  assert.deepEqual(unresolved, [`${main}:2`, `${main}:4`, `${main}:5`]);
});

test('private cycles and recursive declarations cannot activate their own dependencies', () => {
  const { item, dead } = sample("import '../../../../entry.ts';", {
    'entry.ts': `import { hidden } from './lib.ts';
      function a() { b(); hidden(); }
      const b = () => a();
      export function recursive() { recursive(); }`,
    'lib.ts': 'export function hidden() {}',
  });
  assert.equal(item('lib.ts', 'hidden').usage, 'unconsumed');
  assert.equal(item('entry.ts', 'recursive').declaration, 'unconsumed');
  assert.deepEqual(
    dead.map((d) => d.name),
    ['recursive'],
  );
});

test('a side-effect import runs initializers and static blocks without reading every export', () => {
  const { item, dead } = sample("import '../../../../init.ts';", {
    'init.ts': `import { register, setup } from './lib.ts';
      const result = register();
      class Hidden { static { setup(); } }
      export const unused = 0;`,
    'lib.ts': 'export function register() {} export function setup() {}',
  });
  assert.equal(item('lib.ts', 'register').usage, 'production');
  assert.equal(item('lib.ts', 'setup').usage, 'production');
  assert.deepEqual(
    dead.map((d) => d.name),
    ['unused'],
  );
});

test('nested tests and mjs workers are test consumers, not production roots', () => {
  const { item, dead } = sample('', {
    'lib.ts': 'export const a = 1, b = 2;',
    'tests/web/unit/group/a.test.ts': "import { a } from '../../../../lib.ts'; console.log(a);",
    'tests/web/integration/example-worker.mjs': "const { b } = await import('../../../lib.ts'); console.log(b);",
  });
  assert.equal(item('lib.ts', 'a').usage, 'test-only');
  assert.equal(item('lib.ts', 'b').usage, 'test-only');
  assert.deepEqual(
    dead.map((d) => [d.name, d.testOnly]),
    [
      ['a', true],
      ['b', true],
    ],
  );
});

test('Worker value entrypoints reach RPC bodies without changing the raw allow-list audit', () => {
  const file = 'workers/web-cloudflare/business.ts';
  const { item, dead } = sample('', {
    [file]: "import { handle } from '../../lib.ts'; export class Service { rpc() { handle(); } } export default {};",
    'lib.ts': 'export function handle() {}',
  });
  assert.equal(item(file, 'default').usage, 'production');
  assert.equal(item(file, 'Service').usage, 'production');
  assert.equal(item('lib.ts', 'handle').usage, 'production');
  assert.deepEqual(
    dead.map((d) => d.name),
    ['Service', 'default'],
  );
});

test('package scripts reach imported and spawned dependencies, browser discovery still respects its map', () => {
  const input = {
    commands: ['node scripts/example-runner.ts', 'node scripts/check-web-all.ts'],
    sources: {
      'scripts/example-runner.ts': "import { run } from './example-helper.ts'; run();",
      'scripts/example-helper.ts': "export function run() { spawn('example-child.ts'); }",
      'scripts/example-child.ts': "import { job } from '../tool.ts'; job();",
      'tool.ts': 'export function job() {}',
      'scripts/check-web-all.ts': 'const SKIP = { retired: true };',
      'scripts/check-web-found-browser.ts': '',
      'scripts/check-web-retired-browser.ts': '',
      'scripts/example-orphan.ts': '',
    },
  };
  assert.deepEqual(findUnreachableScripts([], input), [
    'scripts/check-web-retired-browser.ts',
    'scripts/example-orphan.ts',
  ]);
  const { usage, dead } = analyzeExports(input);
  assert.deepEqual(dead, []);
  assert.deepEqual(
    usage.map((row) => row.usage),
    ['script', 'script'],
  );
});

test('stale allowances distinguish a real caller, a missing name and an unused binding', () => {
  const input = {
    sources: { 'lib.ts': 'export const a = 1, b = 2;', 'use.ts': "import { a, b } from './lib.ts'; console.log(a);" },
  };
  assert.deepEqual(
    staleAllowEntries([{ file: 'lib.ts', names: ['a', 'b', 'c'], reason: 'reviewed test seam', part: '1' }], input),
    ['lib.ts: a', 'lib.ts: c'],
  );
});

test('a local Node command reaches infrastructure without marking it as a production entrypoint', () => {
  const file = ['scripts/web-v1', 'ts'].join('.');
  const { usage } = analyzeExports({
    commands: [`node ${file}`],
    sources: {
      [file]: "import { open } from '../store.ts'; open();",
      'store.ts': 'export function open() {}',
    },
  });
  assert.deepEqual(
    usage.map((row) => row.usage),
    ['node-local'],
  );
});

test('a bounded runtime import sends only matching modules to review', () => {
  const { item, unresolved } = sample('await import(`./views/${choice}.js`);', {
    'apps/player-web/src/app/views/a.ts': 'export const show = 1;',
    'apps/player-web/src/app/other.ts': 'export const unrelated = 2;',
  });
  assert.deepEqual(unresolved, [`${main}:1`]);
  assert.equal(item('apps/player-web/src/app/views/a.ts', 'show').usage, 'unresolved');
  assert.equal(item('apps/player-web/src/app/other.ts', 'unrelated').usage, 'unconsumed');
});

test('test-only demand propagates through a barrel and late namespace binding, not through its unused sibling', () => {
  const { item } = sample('', {
    'lib.ts': 'export const read = 1, spare = 2;',
    'api.ts': "export { read as value, spare } from './lib.ts';",
    'tests/use.test.ts': "function get() { return ns.value; } const ns = await import('../api.ts'); get();",
  });
  assert.equal(item('api.ts', 'value').usage, 'test-only');
  assert.equal(item('lib.ts', 'read').usage, 'test-only');
  assert.equal(item('lib.ts', 'spare').usage, 'unconsumed');
});

test('test-only script discovery does not promote its initializer or dependencies to tooling or production', () => {
  const input = {
    sources: {
      'tests/example.test.ts': "import '../scripts/example-test-helper.ts';",
      'scripts/example-test-helper.ts': "import { start } from '../example-target.ts'; start();",
      'example-target.ts': 'export function start() {}',
    },
  };
  assert.deepEqual(findUnreachableScripts([], input), []);
  const { usage } = analyzeExports(input);
  assert.deepEqual(
    usage.map((row) => row.origins),
    [['test']],
  );
  assert.equal(usage[0]?.usage, 'test-only');
});

test('an uncertain test lookup does not erase a known command consumer', () => {
  const { usage } = analyzeExports({
    commands: ['node scripts/example-command.ts'],
    sources: {
      'scripts/example-command.ts': "import { start } from '../example-target.ts'; start();",
      'tests/example.test.ts': "import * as mod from '../example-target.ts'; mod[key]();",
      'example-target.ts': 'export function start() {}',
    },
  });
  assert.equal(usage[0]?.usage, 'script');
  assert.deepEqual(usage[0]?.origins, ['script', 'unresolved']);
});

const namespaceLibrary = 'export function ping() {} export function pong() {}';
const namespaceCaller = "import { tools } from './barrel'; tools.ping();";

for (const [label, caller, barrel] of [
  ['direct namespace', "import * as lib from './lib'; lib.ping();"],
  ['renamed namespace export', namespaceCaller, "import * as lib from './lib'; export { lib as tools };"],
  ['exported local alias', namespaceCaller, "import * as lib from './lib'; const tools = lib; export { tools };"],
  ['namespace star export', namespaceCaller, "export * as tools from './lib';"],
  ['nested barrel', "import * as api from './barrel'; api.tools.ping();", "export * as tools from './lib';"],
  [
    'destructured barrel',
    "const { tools } = await import('./barrel'); tools.ping();",
    "export * as tools from './lib';",
  ],
  ['exported awaited alias', namespaceCaller, "export const tools = await import('./lib');"],
  ['awaited import', "const tools = await import('./lib'); tools.ping();"],
  ['destructured import', "const { ping } = await import('./lib'); ping();"],
] as const) {
  test(`namespace member via ${label} keeps ping and flags only pong`, () => {
    const { dead, item } = sample("import '../../../../caller';", {
      'caller.ts': caller,
      'lib.ts': namespaceLibrary,
      ...(barrel && { 'barrel.ts': barrel }),
    });
    assert.deepEqual(dead, [{ file: 'lib.ts', name: 'pong', kind: 'value', testOnly: false }]);
    assert.equal(item('lib.ts', 'ping').usage, 'production');
    assert.equal(item('lib.ts', 'pong').usage, 'unconsumed');
    if (barrel) assert.equal(item('barrel.ts', 'tools').usage, 'production');
  });
}

for (const use of ['consume(tools)', 'consume({ ...tools })', 'tools[name]()']) {
  test(`namespace escape via ${use} conservatively keeps both ping and pong`, () => {
    const { dead, item } = sample("import '../../../../caller';", {
      'caller.ts': `import { tools } from './barrel'; ${use};`,
      'barrel.ts': "import * as lib from './lib'; const tools = lib; export { tools };",
      'lib.ts': namespaceLibrary,
    });
    assert.deepEqual(dead, []);
    assert.equal(item('lib.ts', 'ping').usage, 'unresolved');
    assert.equal(item('lib.ts', 'pong').usage, 'unresolved');
  });
}

test('a default namespace forwarded through a test-only import does not give its members production readers', () => {
  const { dead, item } = sample('', {
    'tests/use.test.ts': "import tools from '../barrel'; tools.ping();",
    'barrel.ts': "import * as lib from './lib'; export default lib;",
    'lib.ts': namespaceLibrary,
  });
  assert.equal(item('lib.ts', 'ping').usage, 'test-only');
  assert.equal(item('lib.ts', 'pong').usage, 'unconsumed');
  assert.deepEqual(
    dead.filter((d) => d.file === 'lib.ts').map((d) => [d.name, d.testOnly]),
    [
      ['ping', true],
      ['pong', false],
    ],
  );
});

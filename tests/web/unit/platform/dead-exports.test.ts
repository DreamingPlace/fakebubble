import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allowEntryProblems,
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
  const dead = findDeadExports([]);
  assert.ok(
    dead.some((d) => d.kind === 'type'),
    'the allow-listed admission and admin types show up without the list',
  );
  assert.ok(dead.every((d) => d.kind === 'type' || d.kind === 'value'));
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

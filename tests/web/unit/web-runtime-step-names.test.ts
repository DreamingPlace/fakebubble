import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

/**
 * A runtime step (a digest-checked install at start, no numbered migration) guards a fresh install with its own names, exactly, and
 * nothing else: an object of another step that has the same prefix is not its business. A pattern wider than the step's own names also
 * matches a table another step (or a numbered migration) already made and stops the start of a database that has run for months:
 * `GLOB 'web_turn*'` and production's `web_turnstile_counts` matched it (a P0).
 *
 * This test fails when any server code asks `sqlite_master` for a family by `name GLOB 'web_…*'`, and pins the exact names of the
 * steps whose names are listed here.
 */
const root = new URL('../../../', import.meta.url).pathname;
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (entry === 'node_modules' || entry.endsWith('.generated.ts')) return [];
    return statSync(path).isDirectory() ? walk(path) : /\.(ts|sql)$/.test(entry) ? [path] : [];
  });
}
const files = [...walk(join(root, 'apps/server')), ...walk(join(root, 'workers/web-cloudflare'))];
const source = new Map(files.map((file) => [relative(root, file), readFileSync(file, 'utf8')]));

const PATTERN = /name\s+GLOB\s+'(web_[a-z0-9_]*)\*'/g;
const CREATED = /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(web_[a-z0-9_]+)/gi;

const patterns: { prefix: string; file: string }[] = [];
const created: { name: string; file: string }[] = [];
for (const [file, text] of source) {
  for (const match of text.matchAll(PATTERN)) patterns.push({ prefix: match[1]!, file });
  for (const match of text.matchAll(CREATED)) created.push({ name: match[1]!.toLowerCase(), file });
}

test('no server code asks sqlite_master for a family by a name prefix', () => {
  assert.deepEqual(
    patterns.map((p) => `${p.file} :: ${p.prefix}`),
    [],
    'a step guards and checks its own names, exactly (web_turn* once matched web_turnstile_counts)',
  );
  // the scan reads what it is meant to read
  assert.ok(created.some((c) => c.name === 'web_turnstile_counts'));
  assert.ok(created.some((c) => c.name === 'web_turn_bubbles'));
});

test('whether a schema object exists is asked with `store.has`, never of sqlite_master', () => {
  // A SELECT 1 of one name reads every schema row on Cloudflare; `has` answers from the object's own copy.
  const asked = [...source].flatMap(([file, text]) =>
    [...text.matchAll(/SELECT 1(?: AS \w+)? FROM sqlite_master\s+WHERE (?:type=\S+ AND )?name(?:=| IN\b)/g)].map(
      () => file,
    ),
  );
  // Its one Node implementation, in both forms (with and without a type).
  assert.deepEqual(asked, ['apps/server/platform/store.ts', 'apps/server/platform/store.ts']);
});

test("history step guards its own names exactly (no GLOB at all: not web_cast_*), and no other step's pattern reaches them", () => {
  const own = [...source].find(([file]) => file.endsWith('cast/cast-history-schema.ts'))!;
  assert.ok(own, 'the scan sees the step');
  assert.ok(
    !/GLOB/.test(own[1].replace(/\/\*[\s\S]*?\*\//g, '')),
    'the guard is a list of exact names, never a pattern',
  );
  assert.ok(!/web_cast_\*|web_cast\*/.test(own[1].replace(/\/\*[\s\S]*?\*\//g, '')), 'and never web_cast_*');
  for (const name of [
    'web_cast_draft_revisions',
    'web_cast_draft_revisions_no_update',
    'web_cast_draft_revisions_keep_recent',
    'web_cast_history_schema',
  ])
    for (const pattern of patterns) assert.ok(!name.startsWith(pattern.prefix), `${pattern.file} :: ${pattern.prefix}`);
});

test("two steps guard their own names exactly (no GLOB), and no other step's pattern reaches them", async () => {
  const { COST66_SCHEMA } = await import('../../../apps/server/budget/web-cost66-schema.ts');
  const { BUDGET_TOTALS_SCHEMA } = await import('../../../apps/server/cloudflare/web-budget-totals.ts');
  for (const [suffix, names] of [
    ['budget/web-cost66-schema.ts', COST66_SCHEMA.names],
    ['cloudflare/web-budget-totals.ts', BUDGET_TOTALS_SCHEMA.names],
  ] as const) {
    const own = [...source].find(([file]) => file.endsWith(suffix))!;
    assert.ok(own, `the scan sees ${suffix}`);
    assert.ok(!/GLOB|LIKE/.test(own[1].replace(/\/\*[\s\S]*?\*\//g, '')), `${suffix}: exact names, never a pattern`);
    for (const name of names) {
      for (const pattern of patterns)
        assert.ok(!name.startsWith(pattern.prefix), `${pattern.file} :: ${pattern.prefix} reaches ${name}`);
      // and nobody else creates a name of this step
      for (const object of created.filter((c) => c.name === name))
        assert.ok(object.file.endsWith(suffix), `${name} in ${object.file}`);
    }
  }
  assert.equal(COST66_SCHEMA.names.length, 8);
});

test("step guards its own eight names exactly (no GLOB), and no other step's pattern reaches them", async () => {
  const { COST66B_SCHEMA } = await import('../../../apps/server/budget/web-cost66b-schema.ts');
  const suffix = 'budget/web-cost66b-schema.ts';
  const own = [...source].find(([file]) => file.endsWith(suffix))!;
  assert.ok(own, `the scan sees ${suffix}`);
  assert.ok(!/GLOB|LIKE/.test(own[1].replace(/\/\*[\s\S]*?\*\//g, '')), `${suffix}: exact names, never a pattern`);
  for (const name of COST66B_SCHEMA.names) {
    for (const pattern of patterns)
      assert.ok(!name.startsWith(pattern.prefix), `${pattern.file} :: ${pattern.prefix} reaches ${name}`);
    for (const object of created.filter((c) => c.name === name))
      assert.ok(object.file.endsWith(suffix), `${name} in ${object.file}`);
  }
  assert.deepEqual([...COST66B_SCHEMA.names].sort(), [
    'web_cost66b_fk_checks',
    'web_cost66b_known_insert',
    'web_cost66b_known_update',
    'web_cost66b_local_events_operation',
    'web_cost66b_local_events_world',
    'web_cost66b_operations_world',
    'web_cost66b_pending',
    'web_cost66b_schema',
  ]);
});

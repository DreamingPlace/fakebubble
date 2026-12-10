import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

/**
 * A runtime step (a digest-checked install at start, no numbered migration) guards its own names with `name GLOB 'web_xxx*'`: on a
 * fresh install nothing of that family may exist, and the step counts its own triggers by the same pattern. A pattern that is wider than
 * the step's own names also matches a table another step (or a numbered migration) already made, and the step then stops the start of a
 * database that has run for months: Part 36 shipped `GLOB 'web_turn*'` and production's `web_turnstile_counts` matched it (a P0).
 *
 * This test collects every `name GLOB 'web_…*'` pattern in the server code and every table / index / trigger / view the server code or
 * its SQL creates, and fails when a pattern matches a name that is created in ANOTHER file.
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

test('the scan sees the steps it is meant to guard (it would be silent if the patterns moved)', () => {
  const prefixes = new Set(patterns.map((p) => p.prefix));
  for (const known of ['web_turn_', 'web_feedback', 'web_share', 'web_broadcast', 'web_writer_'])
    assert.ok(prefixes.has(known), `the scan finds GLOB '${known}*'`);
  assert.ok(
    created.some((c) => c.name === 'web_turnstile_counts'),
    'and the table that broke Part 36',
  );
  assert.ok(created.some((c) => c.name === 'web_turn_bubbles'));
});

/**
 * Four families that were already wider than their own step when they shipped. They are NOT a defect today: each guard only runs on an
 * install that has no `<family>_schema` table yet, the other objects of the family are created by LATER steps of a fresh install, and
 * every production database ran the guard before those objects existed (so the guard is skipped there). They are listed so that nothing
 * NEW joins them: a pattern or a table that creates a fresh overlap fails the test below. Narrow a family here only together with a
 * deliberate change of its step.
 */
const HISTORICAL = new Set([
  'apps/server/admin/web-admin-schema.ts :: web_admin_',
  'apps/server/characters/web-character-catalog.ts :: web_character_',
  'apps/server/characters/web-character-preview-schema.ts :: web_character_preview_',
  'apps/server/characters/web-rehearsal-schema.ts :: web_rehearsal_',
]);

test("no runtime step's GLOB pattern matches a table, index, trigger or view that another file creates (except the four historical families)", () => {
  const collisions = new Map<string, string[]>();
  for (const pattern of patterns)
    for (const object of created)
      if (object.name.startsWith(pattern.prefix) && object.file !== pattern.file) {
        const key = `${pattern.file} :: ${pattern.prefix}`;
        collisions.set(key, [...(collisions.get(key) ?? []), `${object.name} (${object.file})`]);
      }
  const fresh = [...collisions]
    .filter(([key]) => !HISTORICAL.has(key))
    .map(
      ([key, names]) =>
        `GLOB '${key.split(' :: ')[1]}*' in ${key.split(' :: ')[0]} matches ${[...new Set(names)].join(', ')}`,
    );
  assert.deepEqual(
    fresh,
    [],
    "a runtime step's pattern must match only the names its own file creates (Part 36: web_turn* matched web_turnstile_counts)",
  );
  // an entry that no longer collides is removed from the list
  assert.deepEqual(
    [...HISTORICAL].filter((key) => !collisions.has(key)),
    [],
  );
});

test('the pattern that broke production stays fixed: web_turn_ (with its underscore) and nothing owned by another file', () => {
  const turn = patterns.filter((p) => p.file.endsWith('turns/web-turn-schema.ts'));
  assert.equal(turn.length, 2, 'the fresh-install guard and the trigger count');
  for (const pattern of turn) assert.equal(pattern.prefix, 'web_turn_');
  assert.ok(!'web_turnstile_counts'.startsWith('web_turn_'));
});

test("Part 65's step guards only its own names: web_cocreation_worldbg_ (with its underscore), in its own file, and no other file creates such a name", () => {
  const own = patterns.filter((p) => p.file.endsWith('cocreation/web-cocreation-worldbg-schema.ts'));
  assert.ok(own.length >= 1, 'the scan sees the guard');
  for (const pattern of own) assert.equal(pattern.prefix, 'web_cocreation_worldbg_');
  const made = created.filter((c) => c.name.startsWith('web_cocreation_worldbg'));
  assert.ok(made.length >= 3, 'the step creates its table, its indexes and its trigger');
  for (const object of made) assert.ok(object.file.endsWith('web-cocreation-worldbg-schema.ts'), object.name);
  // and no OTHER step's pattern reaches this step's names (a 39 / 39b / 59 guard would stop a database that already has them)
  for (const pattern of patterns.filter((p) => !p.file.endsWith('web-cocreation-worldbg-schema.ts')))
    assert.ok(!'web_cocreation_worldbg_items'.startsWith(pattern.prefix), `${pattern.file} :: ${pattern.prefix}`);
});

test("Part 24b-8a's history step guards its own names exactly (no GLOB at all: not web_cast_*), and no other step's pattern reaches them", () => {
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

test("Part 66's two steps guard their own names exactly (no GLOB), and no other step's pattern reaches them", async () => {
  const { COST66_NAMES } = await import('../../../apps/server/budget/web-cost66-schema.ts');
  const { BUDGET_TOTALS_NAMES } = await import('../../../apps/server/cloudflare/web-budget-totals.ts');
  for (const [suffix, names] of [
    ['budget/web-cost66-schema.ts', COST66_NAMES],
    ['cloudflare/web-budget-totals.ts', BUDGET_TOTALS_NAMES],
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
  assert.equal(COST66_NAMES.length, 8);
});

test("Part 66b's step guards its own eight names exactly (no GLOB), and no other step's pattern reaches them", async () => {
  const { COST66B_NAMES } = await import('../../../apps/server/budget/web-cost66b-schema.ts');
  const suffix = 'budget/web-cost66b-schema.ts';
  const own = [...source].find(([file]) => file.endsWith(suffix))!;
  assert.ok(own, `the scan sees ${suffix}`);
  assert.ok(!/GLOB|LIKE/.test(own[1].replace(/\/\*[\s\S]*?\*\//g, '')), `${suffix}: exact names, never a pattern`);
  for (const name of COST66B_NAMES) {
    for (const pattern of patterns)
      assert.ok(!name.startsWith(pattern.prefix), `${pattern.file} :: ${pattern.prefix} reaches ${name}`);
    for (const object of created.filter((c) => c.name === name))
      assert.ok(object.file.endsWith(suffix), `${name} in ${object.file}`);
  }
  assert.deepEqual([...COST66B_NAMES].sort(), [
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

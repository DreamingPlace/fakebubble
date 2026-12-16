import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { installRuntimeSteps, type RuntimeStep } from '../../../../apps/server/platform/runtime-steps.ts';
import { BUDGET_RUNTIME_STEPS } from '../../../../apps/server/cloudflare/web-budget.ts';
import { installWebRuntimeSteps, WEB_RUNTIME_STEPS } from '../../../../apps/server/generation/web-runtime-steps.ts';
import { initProviderInstance, localRuntime } from '../../../../apps/server/platform/web-local-config.ts';
import { migrateProvider, openProviderStore } from '../../../../scripts/web-provider.ts';
import { syntheticSelection } from '../../fixtures/provider-selection.ts';

const root = new URL('../../../../', import.meta.url).pathname;
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (entry === 'node_modules' || entry.endsWith('.generated.ts')) return [];
    return statSync(path).isDirectory() ? walk(path) : /\.(ts|sql)$/.test(entry) ? [path] : [];
  });
}
const source = new Map(
  [...walk(join(root, 'apps/server')), ...walk(join(root, 'workers/web-cloudflare'))].map((file) => [
    relative(root, file),
    readFileSync(file, 'utf8'),
  ]),
);
const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** The file each engine is defined in: every `export function installX(` of the server code. */
const definedIn = new Map<string, string>();
for (const [file, text] of source)
  for (const match of text.matchAll(/^export function (install[A-Za-z0-9]+)\(/gm))
    if (match[1] !== 'installWebRuntimeSteps') definedIn.set(match[1]!, file);

/**
 * The guards that depend on the order (see the registry): the guarded engine, then the engines that create names its guard
 * matches. A guard that is narrowed to its own exact names loses its entry.
 */
const ORDER_DEPENDENCIES: readonly { guarded: string; pattern: string; before: readonly string[] }[] = [
  {
    guarded: 'installWebAdminSchema',
    pattern: 'web_admin_*',
    before: ['installWebAdminActions', 'installWebAvailability'],
  },
  {
    guarded: 'installWebCharacterCatalog',
    pattern: 'web_character_*',
    before: [
      'installWebCharacterMaterials',
      'installWebCharacterDeletion',
      'installWebAvatars',
      'installWebCharacterPreviews',
      'installWebOwnerOps',
    ],
  },
  { guarded: 'installWebCharacterPreviews', pattern: 'web_character_preview_*', before: ['installWebOwnerOps'] },
  { guarded: 'installRehearsal', pattern: 'web_rehearsal_*', before: ['installRehearsalErase'] },
];

/** An engine another engine runs inside its own transaction, so it has no entry of its own. */
const NESTED = new Map([['installWebWelcomeLines', 'installWebCharacterCatalog']]);
const registered = WEB_RUNTIME_STEPS.map((step) => step.engine.name);

test('every engine file of the server is in a registry: a new install function without an entry fails', () => {
  const budget = BUDGET_RUNTIME_STEPS.map((step) => step.engine.name);
  const listed = new Set([...registered, ...budget, ...NESTED.keys()]);
  assert.deepEqual(
    [...definedIn.keys()].filter((name) => !listed.has(name)).sort(),
    [],
    'an install function of the server code that no registry lists',
  );
  assert.deepEqual(
    [...listed].filter((name) => !definedIn.has(name)).sort(),
    [],
    'a registry entry that names no install function',
  );
  assert.deepEqual(budget, ['installBudgetTotals']);
  assert.equal(new Set(registered).size, registered.length, 'no engine twice');
  assert.equal(registered.length, 38, 'thirty-seven engines and the missing price rows');
  // the nested one is called by its parent, inside the parent's transaction
  for (const [nested, parent] of NESTED)
    assert.match(strip(source.get(definedIn.get(parent)!)!), new RegExp(`\\b${nested}\\(`), `${parent} runs ${nested}`);
});

test('no engine is called outside its registry (two documented exceptions: the nested step and the first draft write)', () => {
  const allowed = new Map<string, Set<string>>([
    ['apps/server/generation/web-runtime-steps.ts', new Set(registered)],
    ['apps/server/cloudflare/web-budget.ts', new Set(['installBudgetTotals'])],
    ['apps/server/characters/web-character-catalog.ts', new Set(['installWebWelcomeLines'])],
    ['apps/server/cast/cast-store.ts', new Set(['installCastHistory'])],
  ]);
  const stray: string[] = [];
  for (const [file, text] of source) {
    if (!file.endsWith('.ts')) continue;
    for (const match of strip(text).matchAll(/(?<!function )\b(install[A-Za-z0-9]+)\(/g)) {
      const name = match[1]!;
      if (!definedIn.has(name) || definedIn.get(name) === file) continue;
      if (!allowed.get(file)?.has(name)) stray.push(`${file} calls ${name}`);
    }
  }
  assert.deepEqual(stray, []);
});

test('the registry order respects every guard that is wider than its own names, and every foreign key to another step', () => {
  const index = (engine: string) => registered.indexOf(NESTED.get(engine) ?? engine);
  const byFile = new Map([...definedIn].map(([name, file]) => [file, name]));
  // `web_welcome_*` objects are made by the nested step, inside the catalog's
  const engineOf = (file: string) => byFile.get(file);
  const PATTERN = /name\s+GLOB\s+'(web_[a-z0-9_]*)\*'/g;
  const CREATED = /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(web_[a-z0-9_]+)/gi;
  const made: { name: string; engine: string }[] = [];
  for (const [file, text] of source) {
    const engine = engineOf(file);
    if (engine) for (const match of text.matchAll(CREATED)) made.push({ name: match[1]!.toLowerCase(), engine });
  }
  // the guards: each one that matches a name another engine makes is listed, and listed in order
  const derived = new Map<string, Set<string>>();
  for (const [file, text] of source) {
    const guarded = engineOf(file);
    if (!guarded) continue;
    for (const match of text.matchAll(PATTERN))
      for (const object of made)
        if (object.name.startsWith(match[1]!) && object.engine !== guarded) {
          const key = `${guarded} ${match[1]}*`;
          derived.set(key, new Set([...(derived.get(key) ?? []), object.engine]));
        }
  }
  const listedDeps = new Map(
    ORDER_DEPENDENCIES.map((dep) => [`${dep.guarded} ${dep.pattern.replace(/\*$/, '')}*`, new Set(dep.before)]),
  );
  assert.deepEqual(
    [...derived].map(([key, engines]) => [key, [...engines].map((e) => NESTED.get(e) ?? e).sort()]).sort(),
    [...listedDeps].map(([key, engines]) => [key, [...engines].sort()]).sort(),
    'ORDER_DEPENDENCIES lists exactly the guards that match another engine',
  );
  for (const dep of ORDER_DEPENDENCIES) {
    assert.ok(index(dep.guarded) >= 0, dep.guarded);
    for (const later of dep.before)
      assert.ok(index(dep.guarded) < index(later), `${dep.guarded} (${dep.pattern}) runs before ${later}`);
  }
  // a foreign key to a table another step creates points at an earlier step
  for (const [file, text] of source) {
    const child = engineOf(file);
    if (!child) continue;
    for (const match of text.matchAll(/REFERENCES\s+(web_[a-z0-9_]+)/gi)) {
      const parent = made.find((m) => m.name === match[1]!.toLowerCase())?.engine;
      if (parent && parent !== child && registered.includes(NESTED.get(parent) ?? parent) && registered.includes(child))
        assert.ok(index(parent) < index(child), `${child} references ${match[1]} made by ${parent}`);
    }
  }
  // the two engines that stop unless another has run
  assert.ok(index('installWebCharacterDeletion') < index('installWebConversationDeletion'));
  assert.ok(index('installWebCharacterPreviews') < index('installWebOwnerOps'));
});

test('the runner runs the steps once each, in order, and skips a step whose condition is false', () => {
  const calls: string[] = [];
  const step = (name: string, when?: () => boolean): RuntimeStep<{ id: number }, { n: number }> => {
    const engine = { [name]: () => undefined }[name]!;
    return {
      engine,
      run: (target, context) => void calls.push(`${name}:${target.id}:${context.n}`),
      ...(when ? { when } : {}),
    };
  };
  const ran = installRuntimeSteps([step('one'), step('two', () => false), step('three')], { id: 1 }, { n: 2 });
  assert.deepEqual(ran, ['one', 'three']);
  assert.deepEqual(calls, ['one:1:2', 'three:1:2']);
});

function database(t: import('node:test').TestContext) {
  const { parent } = localRuntime();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = join(parent, `provider-steps-${randomUUID().slice(0, 12)}`);
  initProviderInstance(root);
  migrateProvider(root, syntheticSelection());
  const { store } = openProviderStore(root);
  t.after(() => store.close());
  return store;
}
const objects = (store: ReturnType<typeof database>) =>
  JSON.stringify(store.all("SELECT type,name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY rowid"));

test('one install call runs every step of the registry once, in the registry order; a second start changes nothing', (t) => {
  const store = database(t);
  const now = 1_800_000_000_000;
  const first = installWebRuntimeSteps(store, { now, byok: false, previews: true });
  const expected = WEB_RUNTIME_STEPS.map((step) => step.engine.name).filter((name) => name !== 'installWebByok');
  assert.deepEqual(first, expected);
  assert.equal(new Set(first).size, first.length, 'each step ran once');
  const made = objects(store);
  assert.deepEqual(
    installWebRuntimeSteps(store, { now, byok: false, previews: true }),
    expected,
    'a second start runs every check again',
  );
  assert.equal(objects(store), made, 'and changes nothing');
});

test('the BYOK tables are made only when the deployment has BYOK on, at their place in the order', (t) => {
  const store = database(t);
  const ran = installWebRuntimeSteps(store, { now: 1_800_000_000_000, byok: true, previews: true });
  assert.equal(ran.indexOf('installWebByok'), 2, 'after the review-model tables and the price rows');
  assert.ok(store.get("SELECT 1 FROM sqlite_master WHERE name='web_byok_schema'"));
  const off = database(t);
  installWebRuntimeSteps(off, { now: 1_800_000_000_000, byok: false, previews: true });
  assert.equal(off.get("SELECT 1 FROM sqlite_master WHERE name='web_byok_schema'"), undefined);
});

test('the preview, rehearsal, compare and admin-speech tables are made only when the start builds those services', (t) => {
  const store = database(t);
  const ran = installWebRuntimeSteps(store, { now: 1_800_000_000_000, byok: false, previews: false });
  const skipped = [
    'installWebCharacterPreviews',
    'installRehearsal',
    'installRehearsalErase',
    'installReviewCompare',
    'installWebAdminSpeech',
  ];
  for (const name of skipped) assert.ok(!ran.includes(name), `${name} waits for the provider calls`);
  assert.ok(ran.includes('installWebOwnerOps'), 'the owner-ops tables are made either way');
  assert.equal(store.get("SELECT 1 FROM sqlite_master WHERE name='web_character_preview_jobs'"), undefined);
});

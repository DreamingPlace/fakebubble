// The player stylesheet is cut from main.css by the class names the player source contains. A class built at run time (`pk-${kind}`)
// is recognised by its stem; a stem the carve does not recognise silently loses every rule that uses it, in a build that still
// passes every component test (they read main.css whole). This test reads the source the way the build does and holds the carve to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { buildWebPlayer } from '../../../../scripts/build-web-player.ts';
import { playerCss } from '../../../../scripts/player-css.ts';

const root = process.cwd();
const source = join(root, 'apps/player-web');
const whole = readFileSync(join(source, 'src/styles/main.css'), 'utf8');

/** The player side of the source: the same files the build hands to the carve. */
function playerSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    const rel = relative(source, path).split(sep).join('/');
    if (entry.isDirectory()) return rel === 'src/features/admin' || rel === 'src/styles' ? [] : playerSources(path);
    return /\.(?:ts|html)$/.test(entry.name) && rel !== 'src/app/admin-mode.ts' && !/-admin-api\.ts$/.test(entry.name)
      ? [readFileSync(path, 'utf8')]
      : [];
  });
}
const sources = playerSources(join(source, 'src')).join('\n');

/**
 * The stems of the class names the player code assembles at run time: `xx-${…}`, `xx--${…}`, `xx_${…}` and `'xx-' + …`, where the
 * text before the template sits in a class attribute, `class:` option, `className` or `classList` call on the same line. Element ids,
 * custom properties and the like use the same spelling but are not classes.
 */
function templateStems(text: string): Set<string> {
  const stems = new Set<string>();
  const template = /([A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*)(?:--|-|_)(?:\$\{|['"]\s*\+)/g;
  for (const line of text.split('\n')) {
    for (const match of line.matchAll(template)) {
      const before = line.slice(0, match.index);
      if (/\bclass(?:Name|List)?\b/.test(before) && !before.endsWith('-')) stems.add(match[1]!);
    }
  }
  return stems;
}

/** Every class name the stylesheet mentions. */
const cssClasses = (css: string) => new Set([...css.matchAll(/\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g)].map((m) => m[1]!));

test('the class templates in the player source are found (the check below is not vacuous)', () => {
  const stems = templateStems(sources);
  assert.ok(stems.has('acct'), 'acct-${mode}');
  assert.ok(stems.has('pk'), 'pk-${shape.kind}');
  assert.ok(!stems.has('character'), 'an element id is not a class');
  assert.ok(!stems.has('--pk'), 'a custom property is not a class');
});

test('every CSS class with a run-time stem the player source builds survives the player carve', () => {
  const stems = templateStems(sources);
  const withStem = [...cssClasses(whole)].filter((name) =>
    [...stems].some((stem) => name.startsWith(`${stem}-`) || name.startsWith(`${stem}_`)),
  );
  const carved = playerCss(whole, sources);
  // The same carve, told that each of those classes is named in the player source: a rule that mentions one and no class the
  // player lacks must be in both.
  const expected = playerCss(whole, `${sources}\n${withStem.join(' ')}`);
  const lost = [...cssClasses(expected)].filter((name) => !cssClasses(carved).has(name));
  assert.deepEqual(lost, [], `classes built at run time are cut from the player CSS: ${lost.join(' ')}`);
  assert.equal(carved, expected);
});

test('the points history credit rows keep their rules in the built player stylesheet, in day and night', () => {
  const output = mkdtempSync(join(tmpdir(), 'player-css-templates-'));
  try {
    buildWebPlayer({ root, output });
    const page = readFileSync(join(output, 'index.html'), 'utf8');
    const href = /<link rel="stylesheet" href="(\/assets\/static-[a-f0-9]{64}\.css)"/.exec(page)?.[1];
    assert.ok(href, 'the page links the player stylesheet');
    const player = readFileSync(join(output, href.slice(1)), 'utf8');
    const count = (part: string) => player.split(part).length - 1;
    for (const kind of ['bonus', 'grant', 'daily_refill', 'reset', 'cocreation_note', 'cocreation_adopted']) {
      const parts = [`.bl-row.is-${kind}:before`, `.bl-row.is-${kind} .bl-points`];
      // `reset` is a credit that has an icon but no coloured amount.
      for (const part of kind === 'reset' ? parts.slice(0, 1) : parts) {
        const night = count(`[data-theme=dark] ${part}`);
        assert.ok(night >= 1, `${part}: the night rule is in the player CSS`);
        assert.ok(count(part) - night >= 1, `${part}: the day rule is in the player CSS`);
      }
    }
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
});

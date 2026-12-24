/**
 * The ratchet: counts of specific bad patterns, each held at a baseline in config/ratchet.json. It stops those patterns from growing; it
 * does NOT cap the size of the code, and a feature may add as much code as it needs.
 *
 * Every metric in the config states its own scope and exact pattern, and this script applies exactly that pattern (nothing is
 * written twice, here and in the config). Run by `pnpm check` (`pnpm check:ratchet`).
 *
 *   - A count above its baseline fails, unless config/ratchet.json has a `raise` entry for the metric with a reason (the entry is part of
 *     the diff, so a reviewer sees the raise and the reason). A raise names the new count in `to`, which becomes the number to hold.
 *   - A count below its baseline fails too: lower the baseline in the same PR, so a gain cannot be lost again without anyone noticing.
 *   - A raise whose `to` is not above the baseline, a raise without a reason and a raise for an unknown metric fail.
 *
 * Metric kinds (`kind`):
 *   css-duplicate-selectors  distinct selectors that are the prelude of more than one rule inside the same at-rule context
 *   css-selector-match       selectors (one per comma-separated part, counted per rule) that match `pattern`
 *   css-match                matches of `pattern` in the stylesheet text without comments
 *   file-count               tracked files whose path matches `pattern`
 *   file-content-count       tracked files in scope whose text matches `pattern`
 *   line-count               lines in scope that match `pattern`
 *   map-entries              entries of the object literal declared as `name` in `file`
 *   sql-outside-store        SQL literals in scope that match `pattern` and are not the first argument of `store.run(...)`, the one
 *                            call that counts the write (an SQL text whose table name is filled in at run time cannot be matched)
 *
 * `flags` (optional) are the regular expression flags of `pattern` (`i` for case-insensitive).
 *
 * Scope (`include`, `exclude`, `exclude_paths`): `include` and `exclude` are regular expressions on the repo-relative path of a tracked
 * file; `exclude_paths` lists exact paths. A file that holds NUL bytes is binary and is not read.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { mainCssPath, readMainCss } from './player-css.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

interface Metric {
  id: string;
  label: string;
  kind:
    | 'css-duplicate-selectors'
    | 'css-selector-match'
    | 'css-match'
    | 'file-count'
    | 'file-content-count'
    | 'line-count'
    | 'map-entries'
    | 'sql-outside-store';
  pattern?: string;
  flags?: string;
  files?: string[];
  file?: string;
  name?: string;
  include?: string;
  exclude?: string;
  exclude_paths?: string[];
  baseline: number;
  note?: string;
}
interface Raise {
  metric: string;
  to: number;
  reason: string;
}
interface Config {
  metrics: Metric[];
  raise: Raise[];
}

const config = JSON.parse(readFileSync(resolve(root, 'config/ratchet.json'), 'utf8')) as Config;
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter(Boolean);

const textCache = new Map<string, string | null>();
function text(path: string): string | null {
  if (!textCache.has(path)) {
    let value: string | null = null;
    try {
      const buffer = readFileSync(resolve(root, path));
      value = buffer.includes(0) ? null : buffer.toString('utf8');
    } catch {
      value = null; // a tracked file that is gone in the working tree (a deletion not yet committed) counts as nothing
    }
    textCache.set(path, value);
  }
  return textCache.get(path)!;
}

function inScope(metric: Metric): string[] {
  const include = metric.include ? new RegExp(metric.include) : null;
  const exclude = metric.exclude ? new RegExp(metric.exclude) : null;
  const exact = new Set(metric.exclude_paths ?? []);
  return tracked.filter((path) => (!include || include.test(path)) && !(exclude?.test(path) || exact.has(path)));
}

/** The stylesheet text with comments removed (strings are kept, so a `/*` inside a string is not a comment). */
function stripComments(css: string): string {
  let out = '';
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c) j += css[j] === '\\' ? 2 : 1;
      out += css.slice(i, j + 1);
      i = j;
    } else if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? css.length : end + 1;
    } else out += c;
  }
  return out;
}

/** Splits at top-level commas (not inside parentheses, brackets or strings). */
function splitTopLevel(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < prelude.length; i++) {
    const c = prelude[i]!;
    if (c === '"' || c === "'") {
      i++;
      while (i < prelude.length && prelude[i] !== c) i += prelude[i] === '\\' ? 2 : 1;
    } else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) {
      parts.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(prelude.slice(start));
  return parts.map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** An at-rule whose block holds no selectors of the page's own (its inner names are keyframe offsets, descriptors and the like). */
const OPAQUE_AT_RULES = /^@(?:-\w+-)?(?:keyframes|font-face|property|page|counter-style|font-feature-values)\b/;

interface CssRule {
  context: string;
  selector: string;
}

function parseCss(source: string): CssRule[] {
  const css = stripComments(source);
  const rules: CssRule[] = [];
  const skipBlock = (from: number): number => {
    // `from` is the index just after an opening brace; returns the index just after the matching closing brace.
    let depth = 1;
    let i = from;
    while (i < css.length && depth > 0) {
      const c = css[i]!;
      if (c === '"' || c === "'") {
        i++;
        while (i < css.length && css[i] !== c) i += css[i] === '\\' ? 2 : 1;
      } else if (c === '{') depth++;
      else if (c === '}') depth--;
      i++;
    }
    return i;
  };
  const parseSequence = (from: number, context: string): number => {
    let i = from;
    while (i < css.length) {
      let j = i;
      while (j < css.length && css[j] !== '{' && css[j] !== '}' && css[j] !== ';') {
        if (css[j] === '"' || css[j] === "'") {
          const q = css[j]!;
          j++;
          while (j < css.length && css[j] !== q) j += css[j] === '\\' ? 2 : 1;
        }
        j++;
      }
      const prelude = css.slice(i, j).replace(/\s+/g, ' ').trim();
      const stop = css[j];
      if (stop === '}' || j >= css.length) return j + 1; // end of the enclosing block
      if (stop === ';') {
        i = j + 1; // an at-rule statement (@import, @charset): nothing to record
        continue;
      }
      if (prelude.startsWith('@')) {
        if (OPAQUE_AT_RULES.test(prelude)) i = skipBlock(j + 1);
        else i = parseSequence(j + 1, `${context} ${prelude}`.trim());
      } else {
        for (const selector of splitTopLevel(prelude)) rules.push({ context, selector });
        i = skipBlock(j + 1);
      }
    }
    return i;
  };
  parseSequence(0, '');
  return rules;
}

// CSS metrics see the cascade in import order. Line metrics still read each tracked file exactly once.
const main = readMainCss(root);
const styles = dirname(resolve(root, mainCssPath));
for (const file of readdirSync(styles, { recursive: true, encoding: 'utf8' })) {
  if (file.endsWith('.css') && !main.files.has(join(styles, file)))
    throw new Error(`ratchet: ${file} is not imported by ${mainCssPath}`);
}

function stylesheet(file: string): string {
  return file === mainCssPath ? main.css : (text(file) ?? '');
}

/** True for the SQL argument of `store.run(...)`, also when the store is held as a property (`this.store.run`). */
function isStoreRunSql(node: ts.Node): boolean {
  const call = node.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== node) return false;
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'run') return false;
  const owner = call.expression.expression;
  if (ts.isIdentifier(owner)) return owner.text === 'store';
  return ts.isPropertyAccessExpression(owner) && owner.name.text === 'store';
}

function measure(metric: Metric): number {
  switch (metric.kind) {
    case 'file-count': {
      const pattern = new RegExp(metric.pattern!, metric.flags);
      return inScope(metric).filter((path) => pattern.test(path)).length;
    }
    case 'file-content-count': {
      const pattern = new RegExp(metric.pattern!, metric.flags);
      return inScope(metric).filter((path) => pattern.test(text(path) ?? '')).length;
    }
    case 'line-count': {
      const pattern = new RegExp(metric.pattern!, metric.flags);
      let n = 0;
      for (const path of inScope(metric))
        for (const line of (text(path) ?? '').split('\n')) if (pattern.test(line)) n++;
      return n;
    }
    case 'css-duplicate-selectors': {
      const seen = new Map<string, number>();
      for (const file of metric.files!)
        for (const rule of parseCss(stylesheet(file)))
          seen.set(
            `${file}\0${rule.context}\0${rule.selector}`,
            (seen.get(`${file}\0${rule.context}\0${rule.selector}`) ?? 0) + 1,
          );
      return [...seen.values()].filter((count) => count > 1).length;
    }
    case 'css-selector-match': {
      const pattern = new RegExp(metric.pattern!, metric.flags);
      return metric.files!.flatMap((file) => parseCss(stylesheet(file))).filter((rule) => pattern.test(rule.selector))
        .length;
    }
    case 'css-match': {
      const pattern = new RegExp(metric.pattern!, `g${metric.flags ?? ''}`);
      return metric.files!.reduce((n, file) => n + (stripComments(stylesheet(file)).match(pattern)?.length ?? 0), 0);
    }
    case 'map-entries': {
      const source = ts.createSourceFile(metric.file!, text(metric.file!) ?? '', ts.ScriptTarget.Latest, true);
      let entries = -1;
      const visit = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === metric.name) {
          let init = node.initializer;
          while (
            init &&
            (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init))
          )
            init = init.expression;
          if (init && ts.isObjectLiteralExpression(init)) entries = init.properties.length;
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      if (entries < 0)
        throw new Error(`ratchet: ${metric.id}: no object literal named ${metric.name} in ${metric.file}`);
      return entries;
    }
    case 'sql-outside-store': {
      const pattern = new RegExp(metric.pattern!, metric.flags);
      let n = 0;
      const visit = (node: ts.Node) => {
        const sql = ts.isStringLiteralLike(node)
          ? node.text
          : ts.isTemplateExpression(node)
            ? [node.head, ...node.templateSpans.map((span) => span.literal)].map((part) => part.text).join('?')
            : null;
        if (sql !== null && pattern.test(sql) && !isStoreRunSql(node)) n++;
        ts.forEachChild(node, visit);
      };
      for (const path of inScope(metric))
        visit(ts.createSourceFile(path, text(path) ?? '', ts.ScriptTarget.Latest, true));
      return n;
    }
  }
}

const problems: string[] = [];
const raises = new Map<string, Raise>();
for (const raise of config.raise) {
  const metric = config.metrics.find((m) => m.id === raise.metric);
  if (!metric) problems.push(`raise for unknown metric "${raise.metric}"`);
  else if (!raise.reason?.trim()) problems.push(`raise for ${raise.metric} has no reason`);
  else if (!(raise.to > metric.baseline))
    problems.push(
      `raise for ${raise.metric} names ${raise.to}, not above its baseline ${metric.baseline}: delete the raise`,
    );
  else if (raises.has(raise.metric)) problems.push(`two raises for ${raise.metric}`);
  else raises.set(raise.metric, raise);
}

const rows: { metric: string; baseline: string; now: number; status: string }[] = [];
for (const metric of config.metrics) {
  const now = measure(metric);
  const raise = raises.get(metric.id);
  const held = raise ? raise.to : metric.baseline;
  let status = 'ok';
  if (now > held) {
    status = 'UP';
    problems.push(
      `${metric.id}: ${now} is above the baseline ${held}. ${metric.label}\n` +
        `    Remove the new ones. If the increase is really needed, add a "raise" entry for ${metric.id} (to: ${now}, with a reason) to config/ratchet.json in this PR.`,
    );
  } else if (now < held) {
    status = 'DOWN';
    problems.push(
      `${metric.id}: ${now} is below the baseline ${held}. Good: lower the baseline to ${now} in config/ratchet.json in this PR` +
        `${raise ? ' and delete its raise entry' : ''}, so the gain cannot be lost again.`,
    );
  } else if (raise) status = 'raised';
  rows.push({
    metric: metric.id,
    baseline: raise ? `${metric.baseline} -> ${held}` : String(metric.baseline),
    now,
    status,
  });
}

const width = (key: 'metric' | 'baseline' | 'status', title: string) =>
  Math.max(title.length, ...rows.map((row) => row[key].length));
const [w1, w2, w3] = [width('metric', 'metric'), width('baseline', 'baseline'), width('status', 'status')];
const line = (a: string, b: string, c: string, d: string) =>
  `${a.padEnd(w1)}  ${b.padStart(w2)}  ${c.padStart(6)}  ${d.padEnd(w3)}`;
console.log('ratchet');
console.log(line('metric', 'baseline', 'now', 'status'));
for (const row of rows) console.log(line(row.metric, row.baseline, String(row.now), row.status));

if (problems.length) {
  console.error(`\nratchet: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}
console.log('ratchet: every count is at its baseline');

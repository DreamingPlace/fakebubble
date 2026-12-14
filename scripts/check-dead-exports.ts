/**
 * Repeatable dead-code check (Part 22x, extended in Part 67). Run by `pnpm check` (`pnpm check:dead-exports`) and by
 * tests/web/unit/platform/dead-exports.test.ts. It has three parts:
 *
 * 1. Dead exports (fails). A non-test module export (function, class, const, enum, interface, type alias or re-export, value or
 *    type) that nothing outside tests uses: no other non-test module imports it (a type-only import and an `import('./x.ts').T`
 *    type count) and the declaring file does not use it outside its own declaration either. A test does not count: a symbol that
 *    only a test uses is dead code with a test attached, so either delete both or take it off the export list.
 *    An import through `export *`, a bare namespace import whose binding escapes (is used other than `ns.member`), or a dynamic
 *    `import()` counts as importing every export of that module, so the check errs on the side of not reporting.
 * 2. Unreachable scripts (fails). A `scripts/*.ts` that is not reached from a `package.json` script, from the browser checks that
 *    scripts/check-web-all.ts runs (its SKIP map excluded), from any file outside scripts/ (tests import some), or from a reached
 *    script (by import, or by naming its file in a string, as a spawn does).
 * 3. Unused CSS classes (REPORT ONLY, Part 67; Part 68 acts on it). A class selector in apps/player-web/src/styles/main.css whose
 *    name appears nowhere else in apps/player-web/src. A class whose name starts with a prefix that the source completes at run
 *    time (`tone-${x}`, `'tone-' + x`) is listed apart as "maybe dynamic".
 *
 * The allow-list (config/dead-exports-allowlist.json) names exports (`entries`) and scripts (`scripts`) used by something
 * outside the graph: Worker/Durable Object entrypoints bound by name in wrangler config, test seams, operator tools. Every entry
 * carries a `reason` and the `part` that owns it (the Part that added it, or the Part that will use it); an entry without either
 * fails the check, and so does a stale entry (it matches nothing dead).
 *
 *   node scripts/check-dead-exports.ts            # exit 1 and list offenders, then the CSS report
 *   node scripts/check-dead-exports.ts --json     # machine-readable
 *   node scripts/check-dead-exports.ts --css      # print every unused CSS class (the normal run prints a count)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const isTest = (file: string) => file.startsWith('tests/') || file.startsWith('apps/player-web/tests/');

type Allow = { file: string; names: string[] | '*'; reason: string; part: string };
type ScriptAllow = { file: string; reason: string; part: string };

export type DeadExport = { file: string; name: string; testOnly: boolean; kind: 'value' | 'type' };

function listFiles() {
  return execFileSync('git', ['ls-files', '*.ts', '*.mjs'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file && !file.endsWith('.d.ts'));
}

function resolveSpecifier(from: string, specifier: string, known: Set<string>) {
  if (!specifier.startsWith('.')) return null;
  const base = relative(root, resolve(root, dirname(from), specifier)).replaceAll('\\', '/');
  for (const candidate of [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}/index.ts`])
    if (known.has(candidate)) return candidate;
  return null;
}

const boundNames = (name: ts.BindingName): string[] =>
  ts.isIdentifier(name)
    ? [name.text]
    : name.elements.flatMap((el) => (ts.isBindingElement(el) ? boundNames(el.name) : []));
const exported = (node: ts.Node) =>
  ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

let parsed: { files: string[]; sources: Map<string, ts.SourceFile> } | null = null;
function parse() {
  if (parsed) return parsed;
  const files = listFiles();
  const sources = new Map<string, ts.SourceFile>();
  for (const file of files)
    sources.set(file, ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true));
  parsed = { files, sources };
  return parsed;
}

/** The node that declares `name` at the top of the file (to tell a use from the declaration's own body). */
function declarationsOf(sf: ts.SourceFile, name: string): ts.Node[] {
  const found: ts.Node[] = [];
  for (const node of sf.statements) {
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) if (boundNames(d.name).includes(name)) found.push(d);
    } else if (
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)) &&
      node.name?.text === name
    )
      found.push(node);
  }
  return found;
}

export function findDeadExports(allow: Allow[] = []): DeadExport[] {
  const { files, sources } = parse();
  const known = new Set(files);
  const exportsOf = new Map<string, Map<string, 'value' | 'type'>>();
  const used = new Map<string, { prod: Set<string>; test: Set<string> }>();
  const mark = (file: string, name: string | '*', fromTest: boolean) => {
    const entry = used.get(file) ?? { prod: new Set(), test: new Set() };
    used.set(file, entry);
    (fromTest ? entry.test : entry.prod).add(name);
  };

  for (const file of files) {
    if (isTest(file)) continue;
    const names = new Map<string, 'value' | 'type'>();
    for (const node of sources.get(file)!.statements) {
      if (ts.isVariableStatement(node)) {
        if (exported(node))
          for (const d of node.declarationList.declarations)
            for (const bound of boundNames(d.name)) names.set(bound, 'value');
      } else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        if (clause && ts.isNamedExports(clause))
          for (const el of clause.elements)
            names.set(el.name.text, node.isTypeOnly || el.isTypeOnly ? 'type' : 'value');
      } else if (ts.isExportAssignment(node)) names.set('default', 'value');
      else if (
        (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node)) &&
        exported(node) &&
        node.name
      )
        names.set(node.name.text, 'value');
      else if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) && exported(node))
        names.set(node.name.text, 'type');
    }
    exportsOf.set(file, names);
  }

  for (const file of files) {
    const fromTest = isTest(file);
    const sf = sources.get(file)!;
    const namespaces = new Map<string, string>();
    // An import whose binding the file never uses is not a use (so a chain of dead types is found in one run).
    const referenced = identifiersOutsideImports(sf);
    const markLocal = (target: string, name: string, local: string) => {
      if (referenced.has(local)) mark(target, name, fromTest);
    };
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveSpecifier(file, node.moduleSpecifier.text, known);
        const clause = node.importClause;
        if (target && !clause) mark(target, '*', fromTest);
        else if (target && clause) {
          if (clause.name) markLocal(target, 'default', clause.name.text);
          const bindings = clause.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) namespaces.set(bindings.name.text, target);
          else if (bindings)
            for (const el of bindings.elements) markLocal(target, (el.propertyName ?? el.name).text, el.name.text);
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveSpecifier(file, node.moduleSpecifier.text, known);
        const clause = node.exportClause;
        if (target) {
          if (!clause || ts.isNamespaceExport(clause)) mark(target, '*', fromTest);
          else for (const el of clause.elements) mark(target, (el.propertyName ?? el.name).text, fromTest);
        }
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const target = resolveSpecifier(file, node.arguments[0].text, known);
        if (target) mark(target, '*', fromTest);
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        // `import('./x.ts').Name` (or `typeof import('./x.ts')`, which uses the whole module).
        const target = resolveSpecifier(file, node.argument.literal.text, known);
        if (target) {
          const q = node.qualifier;
          const first = q && (ts.isIdentifier(q) ? q : leftmost(q));
          mark(target, first && !node.isTypeOf ? first.text : '*', fromTest);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (namespaces.size) {
      const walk = (node: ts.Node) => {
        if (ts.isIdentifier(node) && namespaces.has(node.text)) {
          const parent = node.parent;
          const target = namespaces.get(node.text)!;
          if (ts.isNamespaceImport(parent)) return;
          if (ts.isPropertyAccessExpression(parent) && parent.expression === node)
            mark(target, parent.name.text, fromTest);
          else if (ts.isQualifiedName(parent) && parent.left === node) mark(target, parent.right.text, fromTest);
          else mark(target, '*', fromTest);
        }
        ts.forEachChild(node, walk);
      };
      walk(sf);
    }
  }

  /** A use of `name` in its own file, outside its own declaration (so a recursive function or type does not keep itself). */
  const internalUse = (file: string, name: string) => {
    const sf = sources.get(file)!;
    const own = declarationsOf(sf, name);
    let found = false;
    const walk = (node: ts.Node) => {
      if (found || own.includes(node)) return;
      if (ts.isIdentifier(node) && node.text === name) {
        const parent = node.parent;
        const declaration =
          ((ts.isFunctionDeclaration(parent) ||
            ts.isClassDeclaration(parent) ||
            ts.isEnumDeclaration(parent) ||
            ts.isInterfaceDeclaration(parent) ||
            ts.isTypeAliasDeclaration(parent) ||
            ts.isVariableDeclaration(parent)) &&
            parent.name === node) ||
          ts.isExportSpecifier(parent) ||
          ts.isImportSpecifier(parent) ||
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isQualifiedName(parent) && parent.right === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isEnumMember(parent) && parent.name === node) ||
          ((ts.isMethodDeclaration(parent) ||
            ts.isPropertyDeclaration(parent) ||
            ts.isPropertySignature(parent) ||
            ts.isMethodSignature(parent)) &&
            parent.name === node);
        if (!declaration) found = true;
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
    return found;
  };
  const allowed = (file: string, name: string) =>
    allow.some((a) => a.file === file && (a.names === '*' || a.names.includes(name)));
  const dead: DeadExport[] = [];
  for (const [file, names] of exportsOf) {
    const u = used.get(file);
    for (const name of [...names.keys()].sort()) {
      if (u?.prod.has('*') || u?.prod.has(name) || allowed(file, name) || internalUse(file, name)) continue;
      dead.push({ file, name, testOnly: !!(u?.test.has('*') || u?.test.has(name)), kind: names.get(name)! });
    }
  }
  return dead;
}

/** The identifiers a file uses anywhere but in its import declarations. */
function identifiersOutsideImports(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const walk = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return names;
}

function leftmost(name: ts.EntityName): ts.Identifier {
  return ts.isIdentifier(name) ? name : leftmost(name.left);
}

type AllowFile = { entries: Allow[]; scripts?: ScriptAllow[] };
const readAllowFile = () =>
  JSON.parse(readFileSync(join(root, 'config/dead-exports-allowlist.json'), 'utf8')) as AllowFile;

/** Every allow-list entry needs a reason (10+ characters) and the Part that owns it (e.g. "24b-6", "37c-2", "38"). */
export function allowEntryProblems(entry: { file: string; reason?: unknown; part?: unknown }): string[] {
  const problems: string[] = [];
  if (typeof entry.reason !== 'string' || entry.reason.trim().length < 10) problems.push('needs a reason');
  if (typeof entry.part !== 'string' || !/^\d+[a-z0-9-]*$/i.test(entry.part)) problems.push('needs a part');
  return problems;
}

function checked<T extends { file: string }>(entries: T[]): T[] {
  for (const entry of entries) {
    const problems = allowEntryProblems(entry);
    if (problems.length) throw new Error(`allow-list entry ${entry.file} ${problems.join(' and ')}`);
  }
  return entries;
}

export function loadAllowList(): Allow[] {
  return checked(readAllowFile().entries);
}

export function loadScriptAllowList(): ScriptAllow[] {
  return checked(readAllowFile().scripts ?? []);
}

/**
 * Allow-list entries that no longer do anything: the file or the named export is gone, or it now has a caller. A stale entry would
 * hide a future dead export under the same name, so it is a failure of its own.
 */
export function staleAllowEntries(allow: Allow[]): string[] {
  const dead = findDeadExports([]);
  const stale: string[] = [];
  for (const entry of allow) {
    const inFile = dead.filter((d) => d.file === entry.file);
    if (entry.names === '*') {
      if (!inFile.length) stale.push(`${entry.file}: '*' matches no uncalled export`);
      continue;
    }
    for (const name of entry.names) if (!inFile.some((d) => d.name === name)) stale.push(`${entry.file}: ${name}`);
  }
  return stale;
}

/** The names in scripts/check-web-all.ts's SKIP map (read from its AST: importing it would run every browser check). */
function skippedBrowserChecks(): string[] {
  const sf = parse().sources.get('scripts/check-web-all.ts');
  if (!sf) return [];
  for (const node of sf.statements)
    if (ts.isVariableStatement(node))
      for (const d of node.declarationList.declarations)
        if (
          ts.isIdentifier(d.name) &&
          d.name.text === 'SKIP' &&
          d.initializer &&
          ts.isObjectLiteralExpression(d.initializer)
        )
          return d.initializer.properties.flatMap((p) =>
            p.name && (ts.isStringLiteral(p.name) || ts.isIdentifier(p.name)) ? [p.name.text] : [],
          );
  return [];
}

/** `scripts/*.ts` files that nothing runs: see part 2 of the header. `allow` names scripts run by hand (operator tools). */
export function findUnreachableScripts(allow: ScriptAllow[] = []): string[] {
  const { files, sources } = parse();
  const known = new Set(files);
  const scripts = files.filter((file) => /^scripts\/[^/]+\.ts$/.test(file));
  const byBase = new Map(scripts.map((file) => [basename(file), file]));
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (file: string | undefined) => {
    if (file && byBase.has(basename(file)) && file.startsWith('scripts/') && !reached.has(file)) {
      reached.add(file);
      queue.push(file);
    }
  };
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  for (const command of Object.values(pkg.scripts))
    for (const m of command.matchAll(/scripts\/([\w.-]+\.ts)/g)) reach(byBase.get(m[1]!));
  // The browser checks check-web-all.ts finds by name (it also runs check-web-browser.ts and check-web-history-24f-browser.ts).
  const skip = new Set(skippedBrowserChecks());
  for (const file of scripts) {
    const m = /^scripts\/check-web-(.+)-browser\.ts$/.exec(file);
    if (m && !skip.has(m[1]!)) reach(file);
  }
  reach(byBase.get('check-web-browser.ts'));
  for (const entry of allow) reach(entry.file);
  // References from a file: an import (static, dynamic or re-export) of a script, or a string that names a script file.
  const referencesOf = (file: string) => {
    const out: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteralLike(node)) {
        const target = resolveSpecifier(file, node.text, known);
        if (target) out.push(target);
        for (const m of node.text.matchAll(/([\w.-]+\.ts)\b/g)) {
          const script = byBase.get(m[1]!);
          if (script) out.push(script);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sources.get(file)!);
    return out;
  };
  for (const file of files) if (!file.startsWith('scripts/')) for (const target of referencesOf(file)) reach(target);
  while (queue.length) for (const target of referencesOf(queue.shift()!)) reach(target);
  return scripts.filter((file) => !reached.has(file)).sort();
}

/** Script allow-list entries that no longer do anything: the script is gone, or something reaches it now. */
export function staleScriptAllowEntries(allow: ScriptAllow[]): string[] {
  const unreachable = new Set(findUnreachableScripts([]));
  return allow.filter((entry) => !unreachable.has(entry.file)).map((entry) => entry.file);
}

/** Part 3 of the header: REPORT ONLY. `unused` has no use at all; `maybeDynamic` starts with a prefix the source completes. */
export function findUnusedCssClasses(): { unused: string[]; maybeDynamic: string[] } {
  const cssFile = 'apps/player-web/src/styles/main.css';
  const css = readFileSync(join(root, cssFile), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // Selector text is what comes before a `{` (back to the previous `{`, `}` or `;`); declarations never hold a class selector.
  const classes = new Set<string>();
  for (const m of css.matchAll(/(?:^|[{};])([^{};]*)\{/g)) {
    const selector = m[1]!.trim();
    if (!selector || selector.startsWith('@')) continue;
    for (const c of selector.replace(/\([^)]*["'][^)]*\)/g, '').matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)) classes.add(c[1]!);
  }
  const sources = execFileSync('git', ['ls-files', 'apps/player-web/src'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter((file) => file && file !== cssFile && /\.(ts|html|css|json|svg)$/.test(file))
    .map((file) => readFileSync(join(root, file), 'utf8'))
    .join('\n');
  const words = new Set(sources.match(/[\w-]+/g) ?? []);
  // Prefixes the source completes at run time: `prefix-${…}` in a template, or 'prefix-' + … in a concatenation.
  const prefixes = new Set<string>();
  for (const m of sources.matchAll(/([\w-]*-)\$\{/g)) prefixes.add(m[1]!.replace(/^[^a-zA-Z_]*/, ''));
  for (const m of sources.matchAll(/['"`]([\w-]*-)['"`]\s*\+/g)) prefixes.add(m[1]!);
  prefixes.delete('');
  const unused: string[] = [];
  const maybeDynamic: string[] = [];
  for (const name of [...classes].sort()) {
    if (words.has(name)) continue;
    if ([...prefixes].some((prefix) => name.startsWith(prefix) && name.length > prefix.length)) maybeDynamic.push(name);
    else unused.push(name);
  }
  return { unused, maybeDynamic };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const allow = loadAllowList();
  const scriptAllow = loadScriptAllowList();
  const dead = findDeadExports(allow);
  const stale = [
    ...staleAllowEntries(allow),
    ...staleScriptAllowEntries(scriptAllow).map((file) => `${file} (script)`),
  ];
  const scripts = findUnreachableScripts(scriptAllow);
  const css = findUnusedCssClasses();
  if (stale.length) {
    process.stderr.write(`${stale.length} stale allow-list entr${stale.length === 1 ? 'y' : 'ies'}:\n`);
    for (const entry of stale) process.stderr.write(`  ${entry}\n`);
  }
  if (process.argv.includes('--json'))
    process.stdout.write(`${JSON.stringify({ dead, scripts, stale, css }, null, 2)}\n`);
  else {
    if (dead.length) {
      process.stderr.write(`${dead.length} export(s) have no user outside tests:\n`);
      for (const d of dead)
        process.stderr.write(
          `  ${d.file}: ${d.kind === 'type' ? 'type ' : ''}${d.name}${d.testOnly ? '  (only tests use it)' : ''}\n`,
        );
      process.stderr.write(
        'Delete the symbol (and its private helpers), stop exporting it, or add it to config/dead-exports-allowlist.json with a reason and a part.\n',
      );
    }
    if (scripts.length) {
      process.stderr.write(
        `${scripts.length} script(s) are not reached from package.json, check-web-all or the code:\n`,
      );
      for (const file of scripts) process.stderr.write(`  ${file}\n`);
      process.stderr.write('Delete the script, or add it to "scripts" in config/dead-exports-allowlist.json.\n');
    }
    if (!dead.length && !scripts.length && !stale.length) process.stdout.write('dead-export check: clean\n');
    process.stdout.write(
      `css report (not a failure): ${css.unused.length} class(es) in main.css with no use in apps/player-web/src, ` +
        `${css.maybeDynamic.length} maybe built at run time${process.argv.includes('--css') ? '' : ' (--css lists them)'}\n`,
    );
    if (process.argv.includes('--css')) {
      for (const name of css.unused) process.stdout.write(`  unused .${name}\n`);
      for (const name of css.maybeDynamic) process.stdout.write(`  maybe-dynamic .${name}\n`);
    }
  }
  if (dead.length || scripts.length || stale.length) process.exitCode = 1;
}

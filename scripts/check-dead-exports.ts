/**
 * The build gate checks direct consumers, stale allowances and script discovery. The same edges
 * also yield a report of which export paths and declarations are reachable from each kind of root.
 * A local read can satisfy the existing gate without proving anyone needs the export.
 * --json includes the reachability inventory; --css expands the report-only stylesheet counts.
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

type Input = { sources: Record<string, string>; commands?: string[] };
type Project = { files: string[]; sources: Map<string, ts.SourceFile>; commands: string[] };
let parsed: Project | undefined;
function parse(input?: Input): Project {
  if (!input && parsed) return parsed;
  const files = input ? Object.keys(input.sources) : listFiles();
  const sources = new Map<string, ts.SourceFile>();
  for (const file of files) {
    const text = input ? input.sources[file]! : readFileSync(join(root, file), 'utf8');
    sources.set(file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
  }
  const commands: string[] = input
    ? (input.commands ?? [])
    : Object.values(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts);
  const project = { files, sources, commands };
  if (!input) parsed = project;
  return project;
}

const player = 'apps/player-web/src/app/main.ts';
const workers = new Set(
  ['edge', 'business', 'budget', 'generation'].map((name) => `workers/web-cloudflare/${name}.ts`),
);
type Origin = 'production' | 'node-local' | 'script' | 'test' | 'unresolved';
type Point = {
  edges: Set<Point>;
  uncertain: Set<Point>;
  readers: Set<string>;
  forwarders: Set<string>;
  origins: Set<Origin>;
  binding?: Point;
  namespace?: Module;
};
function point(): Point {
  return { edges: new Set(), uncertain: new Set(), readers: new Set(), forwarders: new Set(), origins: new Set() };
}

type Surface = {
  path: Point;
  kind: DeadExport['kind'];
  declaration?: Point;
  sameBinding?: Point;
};
type Module = {
  file: string;
  init: Point;
  exports: Map<string, Surface>;
  stars: Module[];
};

function bindingNames(name: ts.BindingName): ts.Identifier[] {
  return ts.isIdentifier(name)
    ? [name]
    : name.elements.flatMap((el) => (ts.isBindingElement(el) ? bindingNames(el.name) : []));
}

function modifiers(node: ts.Node) {
  return ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
}

/** Bind lexical scopes once. Resolve module boundaries explicitly so barrels don't disappear into the final alias. */
function bind({ files, sources }: Project, known: Set<string>) {
  const options: ts.CompilerOptions = {
    noEmit: true,
    noLib: true,
    module: ts.ModuleKind.ESNext,
    types: [],
    allowJs: true,
    target: ts.ScriptTarget.Latest,
    moduleDetection: ts.ModuleDetectionKind.Force,
  };
  const host = ts.createCompilerHost(options);
  const key = (file: string) => relative(root, resolve(root, file)).replaceAll('\\', '/');
  host.getCurrentDirectory = () => root;
  host.getSourceFile = (file) => sources.get(key(file));
  host.fileExists = (file) => sources.has(key(file));
  host.readFile = (file) => sources.get(key(file))?.text;
  host.resolveModuleNameLiterals = (literals, from) =>
    literals.map(({ text }) => {
      const resolvedFileName = resolveSpecifier(key(from), text, known);
      if (!resolvedFileName) return { resolvedModule: undefined };
      const extension = resolvedFileName.endsWith('.mjs') ? ts.Extension.Mjs : ts.Extension.Ts;
      return { resolvedModule: { resolvedFileName, extension } };
    });
  return ts.createProgram(files, options, host).getTypeChecker();
}

function indexModule(file: string, sf: ts.SourceFile) {
  const mod: Module = { file, init: point(), exports: new Map(), stars: [] };
  const locals = new Map<string, Point>();
  const owners = new Map<ts.Node, Point>();
  const expose = (name: string, kind: Surface['kind'], declaration?: Point) => {
    const path = point();
    if (declaration) {
      path.binding = declaration;
      path.edges.add(declaration);
    }
    mod.exports.set(name, { path, kind, ...(declaration && { declaration }) });
  };
  for (const node of sf.statements) {
    const exported = modifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = modifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        const owner = point();
        owners.set(d, owner);
        for (const id of bindingNames(d.name)) {
          const binding = ts.isIdentifier(d.name) ? owner : point();
          if (binding !== owner) binding.edges.add(owner);
          locals.set(id.text, binding);
          if (exported) expose(id.text, 'value', binding);
        }
      }
    } else if (
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    ) {
      const name = node.name?.text ?? 'default';
      const owner = locals.get(name) ?? point();
      locals.set(name, owner);
      owners.set(node, owner);
      if (exported)
        expose(
          isDefault ? 'default' : name,
          ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) ? 'type' : 'value',
          owner,
        );
    } else if (ts.isExportAssignment(node)) {
      const owner = point();
      owners.set(node, owner);
      expose('default', 'value', owner);
    } else if (ts.isExportDeclaration(node) && node.exportClause) {
      if (ts.isNamespaceExport(node.exportClause)) expose(node.exportClause.name.text, 'value');
      else
        for (const el of node.exportClause.elements)
          expose(el.name.text, node.isTypeOnly || el.isTypeOnly ? 'type' : 'value');
    }
  }
  return { mod, locals, owners };
}

/** Follow a requested name, not the entire star. Explicit exports take precedence and default never crosses a star. */
function paths(mod: Module, name: string, seen = new Set<Module>()): Point[] {
  const own = mod.exports.get(name);
  if (own) return [own.path];
  if (name === 'default' || seen.has(mod)) return [];
  seen.add(mod);
  return mod.stars.flatMap((target) => paths(target, name, seen));
}

function allPaths(mod: Module, seen = new Set<Module>()): Point[] {
  if (seen.has(mod)) return [];
  const result = [...mod.exports].filter(([name]) => !seen.size || name !== 'default').map(([, item]) => item.path);
  seen.add(mod);
  return result.concat(mod.stars.flatMap((target) => allPaths(target, seen)));
}

function leftmost(name: ts.EntityName): ts.Identifier {
  return ts.isIdentifier(name) ? name : leftmost(name.left);
}

function references(
  sf: ts.SourceFile,
  { mod, locals, owners }: ReturnType<typeof indexModule>,
  checker: ts.TypeChecker,
  resolveModule: (file: string, specifier: string) => Module | undefined,
  modules: Map<string, ReturnType<typeof indexModule>>,
  unresolved: Set<string>,
) {
  const { file, init } = mod;
  const bindings = new Map<ts.Symbol, Point[]>();
  const namespaces = new Map<ts.Symbol, Module>();
  const names = new Set<string>();
  const symbolOf = (id: ts.Identifier) => {
    const symbol = ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent)
      : checker.getSymbolAtLocation(id);
    return symbol && checker.getExportSymbolOfSymbol(symbol);
  };
  const bindName = (id: ts.Identifier, targets: Point[] | Module) => {
    names.add(id.text);
    const symbol = symbolOf(id);
    if (!symbol) return;
    if (Array.isArray(targets)) {
      bindings.set(symbol, targets);
      if (targets.length === 1 && targets[0]?.namespace) namespaces.set(symbol, targets[0].namespace);
    } else namespaces.set(symbol, targets);
  };
  const read = (owner: Point, targets: Point[], uncertain = false, forwarding = false) => {
    for (const target of targets) {
      if (owner === target) continue;
      (forwarding ? target.forwarders : target.readers).add(file);
      (uncertain ? owner.uncertain : owner.edges).add(target);
    }
  };
  const review = (node: ts.Node) =>
    unresolved.add(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
  const uncertainUse = (owner: Point, target: Module, node: ts.Node, seen = new Set<Module>()) => {
    if (seen.has(target)) return;
    seen.add(target);
    review(node);
    const members = allPaths(target);
    read(owner, members, true);
    for (const path of members) if (path.namespace) uncertainUse(owner, path.namespace, node, seen);
  };
  const member = (owner: Point, target: Module, name: string) => {
    const candidates = paths(target, name);
    read(owner, candidates, candidates.length > 1);
    return candidates.length === 1 ? candidates[0]?.namespace : undefined;
  };
  const destructure = (owner: Point, target: Module, name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) bindName(name, target);
    else if (ts.isObjectBindingPattern(name)) {
      for (const el of name.elements) {
        const key = el.propertyName ?? el.name;
        if (!el.dotDotDotToken && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) {
          const nested = member(owner, target, key.text);
          if (nested) destructure(owner, nested, el.name);
        } else uncertainUse(owner, target, el);
      }
    } else uncertainUse(owner, target, name);
  };
  const namespaceUse = (owner: Point, target: Module, node: ts.Node) => {
    let expr = node;
    while (
      ts.isParenthesizedExpression(expr.parent) ||
      ts.isAwaitExpression(expr.parent) ||
      ts.isNonNullExpression(expr.parent) ||
      ts.isAsExpression(expr.parent)
    )
      expr = expr.parent;
    const parent = expr.parent;
    let nested: Module | undefined;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === expr)
      nested = member(owner, target, parent.name.text);
    else if (ts.isQualifiedName(parent) && parent.left === expr) nested = member(owner, target, parent.right.text);
    else if (ts.isElementAccessExpression(parent) && ts.isStringLiteralLike(parent.argumentExpression))
      nested = member(owner, target, parent.argumentExpression.text);
    else if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === expr &&
      (ts.isObjectBindingPattern(parent.name) ||
        (ts.isVariableDeclarationList(parent.parent) && parent.parent.flags & ts.NodeFlags.Const))
    )
      destructure(owner, target, parent.name);
    else if (ts.isExportAssignment(parent) && mod.exports.get('default')?.path.namespace === target) return;
    else if (!ts.isExpressionStatement(parent) && !ts.isVoidExpression(parent)) uncertainUse(owner, target, node);
    if (nested) namespaceUse(owner, nested, parent);
  };
  const dynamic = (owner: Point, node: ts.CallExpression) => {
    const arg = node.arguments[0];
    if (!arg || !ts.isStringLiteralLike(arg)) {
      review(node);
      if (arg && ts.isTemplateExpression(arg) && arg.head.text.startsWith('.')) {
        const suffix = arg.templateSpans.at(-1)!.literal.text;
        for (const [candidate, { mod: target }] of modules) {
          const path = relative(dirname(file), candidate).replaceAll('\\', '/');
          const specifier = path.startsWith('.') ? path : `./${path}`;
          if (!specifier.startsWith(arg.head.text) || !specifier.endsWith(suffix.replace(/\.js$/, '.ts'))) continue;
          owner.uncertain.add(target.init);
          uncertainUse(owner, target, node);
        }
      }
      return;
    }
    const target = resolveModule(file, arg.text);
    if (!target) return;
    owner.edges.add(target.init);
    let promise: ts.Node = node;
    let index: number | undefined;
    const array = node.parent;
    if (
      ts.isArrayLiteralExpression(array) &&
      ts.isCallExpression(array.parent) &&
      ts.isPropertyAccessExpression(array.parent.expression) &&
      array.parent.expression.name.text === 'all' &&
      array.parent.expression.expression.getText(sf) === 'Promise'
    ) {
      index = array.elements.indexOf(node);
      promise = array.parent;
    }
    const then = promise.parent;
    if (ts.isPropertyAccessExpression(then) && then.name.text === 'then' && ts.isCallExpression(then.parent)) {
      const callback = then.parent.arguments[0];
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        const param = callback.parameters[0]?.name;
        if (!param) return;
        if (index === undefined) return destructure(owner, target, param);
        if (ts.isArrayBindingPattern(param)) {
          const item = param.elements[index];
          if (item && ts.isBindingElement(item) && !item.dotDotDotToken) return destructure(owner, target, item.name);
        }
      }
    }
    if (ts.isAwaitExpression(node.parent) || ts.isExpressionStatement(node.parent) || ts.isVoidExpression(node.parent))
      namespaceUse(owner, target, node);
    else uncertainUse(owner, target, node);
  };

  // Bind before walking bodies: a function can refer to an import or local declared later.
  const imports = new Map<string, Point[]>();
  for (const [node, owner] of owners) {
    if (ts.isVariableDeclaration(node)) {
      for (const id of bindingNames(node.name)) bindName(id, [locals.get(id.text)!]);
    } else if (ts.isDeclarationStatement(node) && node.name && ts.isIdentifier(node.name)) bindName(node.name, [owner]);
  }
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const target = resolveModule(file, stmt.moduleSpecifier.text);
    if (!target) continue;
    const clause = stmt.importClause;
    if (!clause?.isTypeOnly) init.edges.add(target.init);
    if (!clause) continue;
    const imported = (id: ts.Identifier, name: string) => {
      const targets = paths(target, name);
      imports.set(id.text, targets);
      bindName(id, targets);
    };
    if (clause.name) imported(clause.name, 'default');
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) {
      bindName(named.name, target);
    } else if (named) for (const el of named.elements) imported(el.name, (el.propertyName ?? el.name).text);
  }
  const lateNamespaces: [ts.Symbol, Point, ts.Identifier][] = [];
  const visit = (node: ts.Node, owner: Point) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isExportDeclaration(node) && node.parent === sf) {
      const target =
        node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
          ? resolveModule(file, node.moduleSpecifier.text)
          : undefined;
      if (target && !node.isTypeOnly) init.edges.add(target.init);
      const clause = node.exportClause;
      if (!clause || ts.isNamespaceExport(clause)) return;
      for (const el of clause.elements) {
        const name = el.name.text;
        const original = (el.propertyName ?? el.name).text;
        const item = mod.exports.get(name)!;
        const local = !node.moduleSpecifier && locals.get(original);
        if (local) {
          item.declaration = local;
          item.path.binding = local;
          item.path.edges.add(local);
        } else {
          const targets = target ? paths(target, original) : (imports.get(original) ?? []);
          if (targets.length === 1) {
            item.path.binding = targets[0]!;
            if (imports.get(name)?.includes(targets[0]!)) item.sameBinding = targets[0]!;
          }
          read(item.path, targets, targets.length > 1, true);
        }
      }
      return;
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      const target = resolveModule(file, node.argument.literal.text);
      if (target) {
        let parent = node.parent;
        while (ts.isParenthesizedTypeNode(parent)) parent = parent.parent;
        if (node.qualifier) member(owner, target, leftmost(node.qualifier).text);
        else if (
          ts.isIndexedAccessTypeNode(parent) &&
          ts.isLiteralTypeNode(parent.indexType) &&
          ts.isStringLiteral(parent.indexType.literal)
        )
          member(owner, target, parent.indexType.literal.text);
        else uncertainUse(owner, target, node);
      }
      for (const arg of node.typeArguments ?? []) visit(arg, owner);
      return;
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) dynamic(owner, node);
    if (ts.isIdentifier(node) && names.has(node.text)) {
      const parent = node.parent;
      if (
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isQualifiedName(parent) && parent.right === node) ||
        (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) ||
        (ts.isVariableDeclaration(parent) && parent.name === node) ||
        (ts.isParameter(parent) && parent.name === node)
      )
        return;
      const symbol = symbolOf(node);
      if (!symbol) return;
      const ns = namespaces.get(symbol);
      const targets = bindings.get(symbol);
      if (ns) namespaceUse(owner, ns, node);
      if (targets) {
        read(owner, targets, targets.length > 1);
        if (
          symbol.valueDeclaration &&
          ts.isVariableDeclaration(symbol.valueDeclaration) &&
          symbol.valueDeclaration.pos > node.pos
        )
          lateNamespaces.push([symbol, owner, node]);
      }
      return;
    }
    ts.forEachChild(node, (child) => visit(child, owner));
  };
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        const owner = owners.get(d)!;
        if (!ts.isIdentifier(d.name) || (d.initializer && eager(d.initializer))) init.edges.add(owner);
        visit(d, owner);
      }
    } else {
      const owner = owners.get(stmt) ?? init;
      if (ts.isClassDeclaration(stmt)) {
        for (const clause of stmt.heritageClauses ?? [])
          if (clause.token === ts.SyntaxKind.ExtendsKeyword) visit(clause, init);
        for (const member of stmt.members) {
          if (member.name && ts.isComputedPropertyName(member.name)) visit(member.name, init);
          if (
            ts.isClassStaticBlockDeclaration(member) ||
            (ts.isPropertyDeclaration(member) && modifiers(member)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword))
          )
            visit(member, init);
        }
      } else if (ts.isEnumDeclaration(stmt) || (ts.isExportAssignment(stmt) && eager(stmt.expression)))
        init.edges.add(owner);
      visit(stmt, owner);
    }
  }
  for (const [symbol, owner, node] of lateNamespaces) {
    const target = namespaces.get(symbol);
    if (target) namespaceUse(owner, target, node);
  }
}

/** Initializers can run even when nobody reads their result. Function bodies are deferred. */
function eager(node: ts.Node): boolean {
  if (ts.isFunctionLike(node)) return false;
  if (
    ts.isCallExpression(node) ||
    ts.isNewExpression(node) ||
    ts.isDeleteExpression(node) ||
    ts.isPostfixUnaryExpression(node) ||
    (ts.isPrefixUnaryExpression(node) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) ||
    ts.isAwaitExpression(node) ||
    ts.isTaggedTemplateExpression(node) ||
    ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) ||
    ts.isSpreadAssignment(node) ||
    ts.isSpreadElement(node) ||
    ts.isClassExpression(node) ||
    (ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
  )
    return true;
  return !!ts.forEachChild(node, eager);
}

function declarationOf(path: Point) {
  const seen = new Set<Point>();
  while (path.binding) {
    if (seen.has(path)) return undefined;
    seen.add(path);
    path = path.binding;
  }
  return seen.size ? classify(path.origins) : undefined;
}

function classify(origins: Set<Origin>) {
  if (origins.has('production')) return 'production';
  if (origins.has('node-local')) return 'node-local';
  if (origins.has('script')) return 'script';
  if (origins.has('unresolved')) return 'unresolved';
  return origins.has('test') ? 'test-only' : 'unconsumed';
}

function analyze(project: Project, manual: ScriptAllow[]) {
  const { sources, files } = project;
  const known = new Set(files);
  const checker = bind(project, known);
  const modules = new Map([...sources].map(([file, sf]) => [file, indexModule(file, sf)]));
  const resolveModule = (from: string, specifier: string) => {
    const file = resolveSpecifier(from, specifier, known);
    return file ? modules.get(file)?.mod : undefined;
  };
  // Keep the named path for the barrel itself, but resolve member reads against the
  // underlying module. Forwarding a namespace does not by itself let it escape.
  const namespaceOf = (symbol: ts.Symbol): Module | undefined => {
    const seen = new Set<ts.Symbol>();
    while (!seen.has(symbol)) {
      seen.add(symbol);
      if (symbol.flags & ts.SymbolFlags.Alias) {
        symbol = checker.getAliasedSymbol(symbol);
        continue;
      }
      const decl = symbol.valueDeclaration;
      if (!decl) return;
      if (ts.isSourceFile(decl)) return modules.get(decl.fileName)?.mod;
      if (
        !ts.isVariableDeclaration(decl) ||
        !ts.isIdentifier(decl.name) ||
        !decl.initializer ||
        !ts.isVariableDeclarationList(decl.parent) ||
        !(decl.parent.flags & ts.NodeFlags.Const)
      )
        return;
      let value = decl.initializer;
      while (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isNonNullExpression(value))
        value = value.expression;
      if (
        ts.isAwaitExpression(value) &&
        ts.isCallExpression(value.expression) &&
        value.expression.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        const arg = value.expression.arguments[0];
        return arg && ts.isStringLiteralLike(arg) ? resolveModule(decl.getSourceFile().fileName, arg.text) : undefined;
      }
      if (!ts.isIdentifier(value) && !ts.isPropertyAccessExpression(value)) return;
      const next = checker.getSymbolAtLocation(value);
      if (!next) return;
      symbol = next;
    }
  };
  for (const [file, sf] of sources) {
    const { mod } = modules.get(file)!;
    const symbol = checker.getSymbolAtLocation(sf);
    if (symbol && mod.exports.size) {
      for (const exp of checker.getExportsOfModule(symbol)) {
        const path = mod.exports.get(exp.name)?.path;
        if (!path) continue;
        const namespace = namespaceOf(exp);
        if (namespace) path.namespace = namespace;
      }
    }
    for (const stmt of sf.statements) {
      if (
        !ts.isExportDeclaration(stmt) ||
        stmt.exportClause ||
        !stmt.moduleSpecifier ||
        !ts.isStringLiteral(stmt.moduleSpecifier)
      )
        continue;
      const target = resolveModule(file, stmt.moduleSpecifier.text);
      if (target) mod.stars.push(target);
    }
  }

  const unresolved = new Set<string>();
  const { reached, tooling } = scriptGraph(project, manual);
  const queue: [Point, Origin][] = [];
  const reach = (node: Point, origin: Origin) => {
    if (node.origins.has(origin)) return;
    node.origins.add(origin);
    queue.push([node, origin]);
  };
  for (const [file, index] of modules) {
    const { mod } = index;
    references(sources.get(file)!, index, checker, resolveModule, modules, unresolved);
    if (file === player || workers.has(file)) reach(mod.init, 'production');
    if (workers.has(file)) {
      for (const item of mod.exports.values()) if (item.kind === 'value') reach(item.path, 'production');
    }
    if (isTest(file)) {
      reach(mod.init, 'test');
      if (file.endsWith('-worker.ts') || file.endsWith('.mjs'))
        for (const item of mod.exports.values()) reach(item.path, 'test');
    }
    if (tooling.has(file)) reach(mod.init, /^scripts\/web-(v1|provider)\.ts$/.test(file) ? 'node-local' : 'script');
    else if (reached.has(file)) reach(mod.init, 'test');
  }
  for (const [owner, origin] of queue) {
    for (const target of owner.edges) reach(target, origin);
    for (const target of owner.uncertain) reach(target, 'unresolved');
  }

  const dead: DeadExport[] = [];
  const usage = [];
  for (const [file, { mod, locals }] of modules) {
    if (isTest(file)) continue;
    for (const name of [...mod.exports.keys()].sort()) {
      const { path, kind, declaration, sameBinding } = mod.exports.get(name)!;
      const consumers = [...path.readers].sort();
      // Only the direct-use gate counts local reads and named forwarding. Neither is a root.
      const local = declaration && locals.get(name) === declaration ? declaration : sameBinding;
      const internal = local?.readers.has(file) ?? false;
      const direct = [...consumers, ...path.forwarders];
      if (!internal && !direct.some((f) => !isTest(f))) dead.push({ file, name, kind, testOnly: direct.some(isTest) });
      usage.push({
        file,
        name,
        kind,
        consumers,
        internal,
        forwardedBy: [...path.forwarders].sort(),
        usage: classify(path.origins),
        origins: [...path.origins].sort(),
        declaration: declarationOf(path),
      });
    }
  }
  return { dead, usage, unresolved: [...unresolved].sort() };
}

let inventory: ReturnType<typeof analyze> | undefined;
export function analyzeExports(input?: Input) {
  if (input) return analyze(parse(input), []);
  inventory ??= analyze(parse(), loadScriptAllowList());
  return inventory;
}

export function findDeadExports(allow: Allow[] = []): DeadExport[] {
  return analyzeExports().dead.filter(
    ({ file, name }) => !allow.some((a) => a.file === file && (a.names === '*' || a.names.includes(name))),
  );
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
export function staleAllowEntries(allow: Allow[], input?: Input): string[] {
  const dead = analyzeExports(input).dead;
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
function skippedBrowserChecks(sf: ts.SourceFile | undefined): string[] {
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

const scriptReferences = new WeakMap<ts.SourceFile, string[]>();
function scriptGraph({ files, sources, commands }: Project, allow: ScriptAllow[]) {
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
  for (const command of commands) for (const m of command.matchAll(/scripts\/([\w.-]+\.ts)/g)) reach(byBase.get(m[1]!));
  // The browser checks check-web-all.ts finds by name (it also runs check-web-browser.ts and check-web-history-24f-browser.ts).
  const skip = new Set(skippedBrowserChecks(sources.get('scripts/check-web-all.ts')));
  for (const file of scripts) {
    const m = /^scripts\/check-web-(.+)-browser\.ts$/.exec(file);
    if (m && !skip.has(m[1]!)) reach(file);
  }
  reach(byBase.get('check-web-browser.ts'));
  for (const entry of allow) reach(entry.file);
  // References from a file: an import (static, dynamic or re-export) of a script, or a string that names a script file.
  const referencesOf = (file: string) => {
    const sf = sources.get(file)!;
    const cached = scriptReferences.get(sf);
    if (cached) return cached;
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
    visit(sf);
    scriptReferences.set(sf, out);
    return out;
  };
  // Discovery accepts test references. Only independent tool roots and their dependencies
  // supply a tooling origin; a helper imported solely by a test stays in the test graph.
  const drain = () => {
    while (queue.length) for (const target of referencesOf(queue.shift()!)) reach(target);
  };
  for (const file of files)
    if (!isTest(file) && !file.startsWith('scripts/')) for (const target of referencesOf(file)) reach(target);
  drain();
  const tooling = new Set(reached);
  for (const file of files) if (isTest(file)) for (const target of referencesOf(file)) reach(target);
  drain();
  // Operational CLIs can also be invoked directly, outside package commands.
  for (const file of reached) {
    if (tooling.has(file)) continue;
    for (const stmt of sources.get(file)!.statements) {
      if (!ts.isIfStatement(stmt)) continue;
      const guard = stmt.expression.getText();
      if (guard === 'import.meta.main' || (guard.includes('import.meta.url') && guard.includes('process.argv[1]')))
        tooling.add(file);
    }
  }
  return { scripts, reached, tooling };
}

export function findUnreachableScripts(allow: ScriptAllow[] = [], input?: Input): string[] {
  const { scripts, reached } = scriptGraph(parse(input), allow);
  return scripts.filter((file) => !reached.has(file)).sort();
}

/** Script allow-list entries that no longer do anything: the script is gone, or something reaches it now. */
export function staleScriptAllowEntries(allow: ScriptAllow[]): string[] {
  const unreachable = new Set(findUnreachableScripts([]));
  return allow.filter((entry) => !unreachable.has(entry.file)).map((entry) => entry.file);
}

/** Report only. `maybeDynamic` starts with a prefix the source completes. */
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
  const { usage, unresolved } = analyzeExports();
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
    process.stdout.write(`${JSON.stringify({ dead, scripts, stale, css, usage, unresolved }, null, 2)}\n`);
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
    const pending = usage.filter((item) => item.usage === 'unconsumed' || item.usage === 'test-only');
    process.stdout.write(
      `export paths (report only): ${pending.length} without a proven non-test root, ${unresolved.length} unresolved site(s) (--json lists them)\n`,
    );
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

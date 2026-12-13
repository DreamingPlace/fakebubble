import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

/**
 * Structured log events in production source carry codes and counts only. A log line is read by whoever reads the platform's logs, and
 * logs are not covered by the deletion and retention rules, so a line must never name a person or what a person wrote.
 *
 * The scan reads the production source (apps/, workers/ and packages/, tests and generated files left out) and collects the keys of
 * every object that becomes a log line:
 *   1. an object literal inside a console.* call;
 *   2. a variable named in a console.* call (or in JSON.stringify of it): the keys of its object-literal initialiser and of every
 *      `name.key = ...` assignment to it in the same file;
 *   3. an object literal, or a type literal, that has an `event` key (the shape of a log event handed to a `report` callback);
 *   4. the objects that a spread puts into a log line (`...safeError(error)`): SPREAD_SOURCES names the file that builds each.
 *
 * A key fails when a word in it names an id, an email, a nickname or name, an IP address (so an IP hash too), a message or its text,
 * or another handle on a person (user, player, principal, world, conversation, session, token, secret, password). The key is split
 * into words at camelCase, underscore and hyphen boundaries, so `textMs` is the words `text` and `ms`.
 *
 * ALLOWED lists keys that only look similar. Each entry names the file and the key and says why the value is not personal. An entry
 * that matches no key in the source fails the test (it is stale: delete it), so the list cannot outlive the code it excuses.
 */
const root = resolve(import.meta.dirname, '../../../..');

const FORBIDDEN_WORDS: Record<string, string> = {
  id: 'an id',
  ids: 'ids',
  uuid: 'an id',
  guid: 'an id',
  email: 'an email',
  emails: 'emails',
  mail: 'an email',
  nickname: 'a nickname',
  nicknames: 'nicknames',
  nick: 'a nickname',
  username: 'a nickname',
  handle: 'a nickname',
  name: 'a name',
  ip: 'an IP address or its hash',
  ips: 'IP addresses',
  ipv4: 'an IP address',
  ipv6: 'an IP address',
  text: 'message text',
  message: 'message text',
  messages: 'message text',
  msg: 'message text',
  body: 'message text',
  content: 'message text',
  contents: 'message text',
  utterance: 'message text',
  transcript: 'message text',
  prompt: 'message text',
  user: 'a person',
  player: 'a person',
  principal: 'a person',
  world: 'a person’s world',
  conversation: 'a person’s conversation',
  session: 'a session',
  token: 'a token',
  secret: 'a secret',
  password: 'a password',
};

/** Keys that only look like the forbidden words. `file` is the repo-relative path; `why` says why the value is not personal. */
const ALLOWED: { file: string; key: string; why: string }[] = [
  {
    file: 'apps/server/cloudflare/safe-error.ts',
    key: 'name',
    why: 'the class name of a thrown Error (TypeError, RangeError), cut to 64 characters of letters, digits and punctuation',
  },
  {
    file: 'apps/server/cloudflare/safe-error.ts',
    key: 'message',
    why: 'the message of a thrown Error written by the code, cut to 200 characters of a restricted alphabet; request data is never read into it (the function says so)',
  },
  {
    file: 'apps/server/cloudflare/web-retention.ts',
    key: 'errorName',
    why: 'the constructor name of a thrown value, kept only when it is 1 to 40 letters, digits and underscores (errorName in web-retention-diagnostics.ts)',
  },
  {
    file: 'apps/server/cloudflare/web-retention.ts',
    key: 'messageShape',
    why: 'the error message with every quoted string, email-like text, long token, number and non-ASCII run replaced by a placeholder, cut to 160 characters (messageShape in web-retention-diagnostics.ts)',
  },
  {
    file: 'apps/server/cloudflare/web-retention.ts',
    key: 'principalKind',
    why: 'the fixed word guest or account: the kind of the principal whose purge failed, never which one',
  },
  {
    file: 'apps/server/generation/web-reply-telemetry.ts',
    key: 'textMs',
    why: 'milliseconds the text stage took: a duration, not message text',
  },
];

/** The function a log line spreads, and the file whose object literals and types are what that function can return. */
const SPREAD_SOURCES: Record<string, string> = {
  safeError: 'apps/server/cloudflare/safe-error.ts',
};

const CONSOLE_METHODS = new Set(['log', 'info', 'warn', 'error', 'debug']);

function isProductionSource(path: string) {
  return (
    /^(apps|workers|packages)\/.*\.(ts|tsx|mjs)$/.test(path) &&
    !/(^|\/)tests?\//.test(path) &&
    !/\.generated\.ts$/.test(path) &&
    !path.endsWith('.d.ts')
  );
}

const productionFiles = execFileSync('git', ['ls-files', '-z'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
})
  .split('\0')
  .filter((path) => path && isProductionSource(path));

function keyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) ? name.text : null;
}

/** Every key of an object literal or type literal, nested ones included. */
function keysOf(node: ts.Node, out: Set<string>) {
  const visit = (child: ts.Node) => {
    if (ts.isPropertyAssignment(child) || ts.isPropertySignature(child)) {
      const key = keyName(child.name);
      if (key !== null) out.add(key);
    } else if (ts.isShorthandPropertyAssignment(child)) out.add(child.name.text);
    ts.forEachChild(child, visit);
  };
  visit(node);
}

function hasEventKey(node: ts.ObjectLiteralExpression | ts.TypeLiteralNode) {
  const members: readonly ts.Node[] = ts.isObjectLiteralExpression(node) ? node.properties : node.members;
  return members.some(
    (member) => (ts.isPropertyAssignment(member) || ts.isPropertySignature(member)) && keyName(member.name) === 'event',
  );
}

const isConsoleCall = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  node.expression.expression.text === 'console' &&
  CONSOLE_METHODS.has(node.expression.name.text);

/** Whether a node sits inside a console.* call or inside an object literal that has an `event` key. */
function inLogObject(node: ts.Node): boolean {
  for (let up: ts.Node | undefined = node.parent; up; up = up.parent)
    if (isConsoleCall(up) || (ts.isObjectLiteralExpression(up) && hasEventKey(up))) return true;
  return false;
}

/** The identifiers a console call logs: `console.log(line)` and `console.log(JSON.stringify(line))`. */
function loggedNames(call: ts.CallExpression): string[] {
  const names: string[] = [];
  for (const arg of call.arguments) {
    const inner =
      ts.isCallExpression(arg) &&
      ts.isPropertyAccessExpression(arg.expression) &&
      arg.expression.expression.getText() === 'JSON' &&
      arg.expression.name.text === 'stringify'
        ? arg.arguments[0]
        : arg;
    if (inner && ts.isIdentifier(inner)) names.push(inner.text);
  }
  return names;
}

interface Scan {
  /** Keys per file, each with the number of log objects it was found in. */
  keys: Map<string, Set<string>>;
  consoleCalls: number;
  spreads: Set<string>;
}

/** Collects the log-line keys of one source text (`path` only names it in the result). */
function scanSource(path: string, source: string, into: Scan) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const keys = into.keys.get(path) ?? new Set<string>();
  into.keys.set(path, keys);
  const logged = new Set<string>();
  const visitFirst = (node: ts.Node) => {
    if (isConsoleCall(node)) {
      into.consoleCalls++;
      for (const name of loggedNames(node)) logged.add(name);
      for (const arg of node.arguments) keysOf(arg, keys);
    }
    if ((ts.isObjectLiteralExpression(node) || ts.isTypeLiteralNode(node)) && hasEventKey(node)) keysOf(node, keys);
    if (
      ts.isSpreadAssignment(node) &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      inLogObject(node)
    )
      into.spreads.add(node.expression.expression.text);
    ts.forEachChild(node, visitFirst);
  };
  visitFirst(file);
  if (!logged.size) return;
  const visitNamed = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && logged.has(node.name.text) && node.initializer)
      keysOf(node.initializer, keys);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ts.isIdentifier(node.left.expression) &&
      logged.has(node.left.expression.text)
    )
      keys.add(node.left.name.text);
    ts.forEachChild(node, visitNamed);
  };
  visitNamed(file);
}

/** The forbidden word in a key, or null. */
function forbiddenWord(key: string): string | null {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
  return words.find((word) => word in FORBIDDEN_WORDS) ?? null;
}

function scanAll(): Scan {
  const scan: Scan = { keys: new Map(), consoleCalls: 0, spreads: new Set() };
  for (const path of productionFiles) {
    const source = readFileSync(resolve(root, path), 'utf8');
    if (/console\.(log|info|warn|error|debug)\(|\bevent:\s*['"]|event:\s*['"]/.test(source))
      scanSource(path, source, scan);
  }
  return scan;
}

/** Keys of the objects and types in a file that a log line spreads (every object literal and type literal in it). */
function spreadSourceKeys(path: string): Set<string> {
  const keys = new Set<string>();
  const file = ts.createSourceFile(path, readFileSync(resolve(root, path), 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node) || ts.isTypeLiteralNode(node)) keysOf(node, keys);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return keys;
}

const scan = scanAll();

test('the scan reads the log lines it is meant to guard (it would pass for nothing if the call sites moved)', () => {
  assert.ok(scan.consoleCalls >= 20, `console.* calls found: ${scan.consoleCalls}`);
  const expectations: [string, string[]][] = [
    ['apps/server/generation/web-provider-server.ts', ['event', 'code']],
    ['apps/server/platform/web-refusal-status.ts', ['event', 'route', 'status', 'code']],
    ['apps/server/generation/web-reply-telemetry.ts', ['event', 'outcome', 'textMs', 'pointsCharged', 'failureCode']],
    ['apps/server/cloudflare/web-budget-guard.ts', ['event', 'failures']],
    ['apps/server/cloudflare/queue-alarm.ts', ['event', 'source', 'waitMs']],
  ];
  for (const [path, wanted] of expectations)
    for (const key of wanted) assert.ok(scan.keys.get(path)?.has(key), `${path}: the scan finds the key ${key}`);
  for (const name of scan.spreads)
    if (name in SPREAD_SOURCES) continue;
    else
      assert.fail(
        `a log line spreads ${name}(...): add the file that builds it to SPREAD_SOURCES so its keys are read`,
      );
});

test('structured log events carry codes and counts only', () => {
  const found: { file: string; key: string; word: string }[] = [];
  const check = (file: string, key: string) => {
    const word = forbiddenWord(key);
    if (word && !ALLOWED.some((entry) => entry.file === file && entry.key === key)) found.push({ file, key, word });
  };
  for (const [file, keys] of scan.keys) for (const key of keys) check(file, key);
  for (const name of scan.spreads) {
    const source = SPREAD_SOURCES[name];
    if (source) for (const key of spreadSourceKeys(source)) check(source, key);
  }
  assert.deepEqual(
    found.map((entry) => `${entry.file}: key "${entry.key}" names ${FORBIDDEN_WORDS[entry.word]}`),
    [],
    'a log line must carry codes and counts only. Rename the key to the code or count it holds, or drop it. A key that only looks like a forbidden word goes into ALLOWED with the reason its value is not personal.',
  );
});

test('every ALLOWED entry excuses a key that is in the source and does look forbidden', () => {
  const present = (file: string, key: string) =>
    scan.keys.get(file)?.has(key) || (Object.values(SPREAD_SOURCES).includes(file) && spreadSourceKeys(file).has(key));
  for (const entry of ALLOWED) {
    assert.ok(entry.why.trim().length > 20, `${entry.file} ${entry.key}: the reason is written`);
    assert.ok(
      present(entry.file, entry.key),
      `${entry.file}: stale ALLOWED entry, no log key "${entry.key}": delete it`,
    );
    assert.ok(forbiddenWord(entry.key), `${entry.file}: ALLOWED "${entry.key}" matches no forbidden word: delete it`);
  }
});

test('the detector names ids, emails, nicknames, IP hashes and message text, and lets codes and counts through', () => {
  for (const bad of [
    'id',
    'playerId',
    'world_id',
    'conversationId',
    'operation_ids',
    'email',
    'accountEmail',
    'nickname',
    'displayNickname',
    'ip',
    'ipHash',
    'client_ip_hash',
    'text',
    'messageText',
    'message',
    'body',
    'content',
    'prompt',
    'principal',
    'sessionToken',
  ])
    assert.ok(forbiddenWord(bad), `${bad} is refused`);
  for (const good of [
    'event',
    'code',
    'reason',
    'status',
    'route',
    'failures',
    'count',
    'waitMs',
    'coolDownMs',
    'outcome',
    'step',
    'provider',
    'paid',
    'valid',
    'drift',
    'refusal',
  ])
    assert.equal(forbiddenWord(good), null, `${good} is accepted`);
});

test('the scanner reads each way a log line is built', () => {
  const synthetic: Scan = { keys: new Map(), consoleCalls: 0, spreads: new Set() };
  scanSource(
    'synthetic.ts',
    `
    console.log(JSON.stringify({ event: 'a', code, playerId: 1, nested: { email } }));
    const line = { event: 'b', count: 1 };
    line.nickname = 'x';
    console.error(JSON.stringify(line));
    report({ event: 'c', ipHash: 'h' });
    type Shape = { event: 'd'; messageText: string };
    console.warn(JSON.stringify({ event: 'e', ...safeError(error) }));
  `,
    synthetic,
  );
  const keys = synthetic.keys.get('synthetic.ts')!;
  for (const expected of ['playerId', 'email', 'nickname', 'ipHash', 'messageText', 'count'])
    assert.ok(keys.has(expected), `finds ${expected}`);
  assert.equal(synthetic.consoleCalls, 3);
  assert.ok(synthetic.spreads.has('safeError'));
});

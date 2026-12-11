import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Store } from '../../../apps/server/platform/store.ts';
import { installWebByok, webByokInstalled } from '../../../apps/server/byok/web-byok-schema.ts';
import { WebByok, byokDay, purgeByokWorld, byokResidue, type ByokLister } from '../../../apps/server/byok/web-byok.ts';
import { reasonOfCode } from '../../../packages/contracts/byok.ts';

/**
 * BYOK. The business object is the only writer of the key tables; the key is sealed at rest, shown as its last four characters,
 * tested (its models listed) before it is saved, deleted at once on request, and never part of any answer, count or error. The
 * list of models is read from the provider with the key and is never stored.
 */
const SEAL = Buffer.alloc(32, 7);
const KEY = 'sk-test-ABCDEFGH-secret-1234567890wxyz';
const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);
const MODELS = [
  { id: 'model-a', name: 'Model A' },
  { id: 'model-b', name: 'Model B' },
  { id: 'model-c', name: 'Model C' },
];

const BASE = `CREATE TABLE web_principals(id TEXT PRIMARY KEY, world_id TEXT NOT NULL);
    CREATE TABLE web_player_logins(principal_id TEXT PRIMARY KEY);
    CREATE TABLE web_provider_spending(provider TEXT PRIMARY KEY,currency TEXT NOT NULL,limit_micros INTEGER NOT NULL,held_micros INTEGER NOT NULL DEFAULT 0,spent_micros INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE web_provider_prices(id TEXT PRIMARY KEY,provider TEXT,model TEXT,phase TEXT,currency TEXT,unit TEXT,upper_micros_per_unit INTEGER,valid_from INTEGER,valid_until INTEGER,version INTEGER);
    CREATE TABLE web_external_budgets(provider TEXT,stage TEXT,phase TEXT,capacity INTEGER,PRIMARY KEY(provider,stage,phase));`;

function fixture(t: test.TestContext, list?: ByokLister) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.db.exec(BASE);
  store.run("INSERT INTO web_principals VALUES ('p1','w1'),('p2','w2'),('g1','w3')");
  store.run("INSERT INTO web_player_logins VALUES ('p1'),('p2')");
  installWebByok(store, NOW, 2);
  let now = NOW;
  const calls: { provider: string; key: string }[] = [];
  const stub: ByokLister =
    list ??
    (async (job) => {
      calls.push(job);
      return { ok: true, models: MODELS };
    });
  const byok = new WebByok(store, { now: () => now }, SEAL, { enabled: true, list: stub });
  const p1 = { principalId: 'p1', worldId: 'w1' };
  return { store, byok, p1, calls, setNow: (n: number) => (now = n) };
}
const save = (f: ReturnType<typeof fixture>, id = 'req-00000001', provider = 'deepseek', key = KEY) =>
  f.byok.save(f.p1, { requestId: id, provider, key });
const savedId = (r: Awaited<ReturnType<typeof save>>) => {
  assert.ok(r.ok);
  return r.ok ? r.key.id : '';
};

test('schema: idempotent runtime steps, no numbered migration; the GLOB guard matches only its own names', (t) => {
  const { store } = fixture(t);
  assert.ok(webByokInstalled(store));
  installWebByok(store, NOW, 2);
  assert.equal(
    store.get<{ n: number }>("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name GLOB 'web_byok_*'")!.n,
    7,
    'six tables and the schema ledger row; the refusal table is outside the prefix',
  );
  // a drifted digest is the named STOP
  store.run("UPDATE web_byok_schema SET sha256='x'");
  assert.throws(() => installWebByok(store, NOW, 2), /WEB_BYOK_SCHEMA_MISMATCH/);
  store.run('UPDATE web_byok_schema SET sha256=?', LEGACY_DIGEST);
  // the refusal step has its own STOP: a drifted digest, or one of its two tables alone
  store.run("UPDATE web_model_refusal_schema SET sha256='x'");
  assert.throws(() => installWebByok(store, NOW, 2), /WEB_MODEL_REFUSAL_SCHEMA_MISMATCH/);
  const lone = new Store(':memory:');
  t.after(() => lone.close());
  lone.db.exec(`CREATE TABLE web_model_refusals(x); ${BASE}`);
  assert.throws(() => installWebByok(lone, NOW, 2), /WEB_MODEL_REFUSAL_SCHEMA_MISMATCH/);
  // tables of the SAME prefix without the ledger row (a half install) are the same STOP
  const half = new Store(':memory:');
  t.after(() => half.close());
  half.db.exec('CREATE TABLE web_byok_keys(x)');
  assert.throws(() => installWebByok(half, NOW, 2), /WEB_BYOK_SCHEMA_MISMATCH/);
  // and a table whose name only RESEMBLES the prefix is not matched by the guard
  const other = new Store(':memory:');
  t.after(() => other.close());
  other.db.exec(`CREATE TABLE web_byokish(x); CREATE TABLE web_byok(x); CREATE TABLE web_share_byok_x(x); ${BASE}`);
  installWebByok(other, NOW, 2);
  assert.ok(webByokInstalled(other));
});

const LEGACY_STATEMENTS = [
  `CREATE TABLE web_byok_keys(id TEXT PRIMARY KEY CHECK(length(id)=32),
    principal_id TEXT NOT NULL,world_id TEXT NOT NULL,provider TEXT NOT NULL CHECK(length(provider) BETWEEN 1 AND 32),
    sealed BLOB NOT NULL CHECK(length(sealed)>=28 AND length(sealed)<=512),
    last4 TEXT NOT NULL CHECK(length(last4)BETWEEN 1 AND 4),
    status TEXT NOT NULL CHECK(status IN ('ok','bad')),
    reason TEXT CHECK(reason IS NULL OR reason IN ('invalid','balance','rate','region','unreachable')),
    models_json TEXT NOT NULL CHECK(json_valid(models_json)),models_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK((status='ok' AND reason IS NULL) OR (status='bad' AND reason IS NOT NULL))) STRICT`,
  `CREATE INDEX web_byok_keys_principal ON web_byok_keys(principal_id,world_id)`,
  `CREATE TABLE web_byok_selection(principal_id TEXT PRIMARY KEY,key_id TEXT NOT NULL,model TEXT NOT NULL,
    updated_at INTEGER NOT NULL) STRICT`,
  `CREATE TABLE web_byok_operations(operation_id TEXT PRIMARY KEY,world_id TEXT NOT NULL,conversation_id TEXT NOT NULL,
    key_id TEXT NOT NULL,provider TEXT NOT NULL,
    model TEXT NOT NULL,check_model TEXT NOT NULL,voice_decided INTEGER NOT NULL DEFAULT 0 CHECK(voice_decided IN (0,1)),
    voice_allowed INTEGER NOT NULL DEFAULT 0 CHECK(voice_allowed IN (0,1)),created_at INTEGER NOT NULL) STRICT`,
  `CREATE INDEX web_byok_operations_scope ON web_byok_operations(world_id,conversation_id)`,
  `CREATE TABLE web_byok_requests(principal_id TEXT NOT NULL,request_id TEXT NOT NULL,request_hash TEXT NOT NULL,
    key_id TEXT,created_at INTEGER NOT NULL,PRIMARY KEY(principal_id,request_id)) STRICT`,
  `CREATE TABLE web_byok_voice_days(principal_id TEXT NOT NULL,day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    n INTEGER NOT NULL CHECK(n>=0),PRIMARY KEY(principal_id,day)) STRICT`,
  `CREATE TABLE web_byok_counts(day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    name TEXT NOT NULL CHECK(name IN ('cap_hit','saved','removed','failed_test')),
    n INTEGER NOT NULL CHECK(n>=0),PRIMARY KEY(day,name)) STRICT`,
];

/** The first build's runtime step, as it was: the same statements, the same digest, the same guard. */
const LEGACY_DIGEST = createHash('sha256').update(LEGACY_STATEMENTS.join(';\n')).digest('hex');
function earlierBuildStarts(store: Store) {
  const rows = store.all<{ version: number; sha256: string }>('SELECT * FROM web_byok_schema');
  const tables = store.get<{ n: number }>(
    "SELECT count(*) n FROM sqlite_master WHERE type='table' AND name GLOB 'web_byok_*' AND name<>'web_byok_schema'",
  )!.n;
  return rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === LEGACY_DIGEST && tables === 6;
}

test("the stored shape is the first build's, unchanged: a database of either build starts under the other", async (t) => {
  // the digest is pinned: a change to the statements is a change of the shape
  assert.equal(LEGACY_DIGEST, 'b5b81cc51f3a1c1494e6beece5f8b1806706632529a5ff006bd96ee346414a19');
  // 1. a database the first build made (with data) starts under this build, keeps its rows, gains only the refusal table
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.db.exec(BASE);
  store.run("INSERT INTO web_principals VALUES ('p1','w1')");
  store.run("INSERT INTO web_player_logins VALUES ('p1')");
  for (const sql of LEGACY_STATEMENTS) store.all(sql);
  store.all('CREATE TABLE web_byok_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT');
  store.run('INSERT INTO web_byok_schema VALUES (1,?)', LEGACY_DIGEST);
  const id = '0123456789abcdef0123456789abcdef';
  store.run(
    "INSERT INTO web_byok_keys VALUES (?,'p1','w1','deepseek',?,'wxyz','ok',NULL,'[\"m\"]',1,1)",
    id,
    Buffer.alloc(40, 1),
  );
  store.run("INSERT INTO web_byok_selection VALUES ('p1',?,'m',1)", id);
  store.run("INSERT INTO web_byok_operations VALUES ('op','w1','c1',?,'deepseek','m','chk',1,1,1)", id);
  store.run("INSERT INTO web_byok_voice_days VALUES ('p1','2026-01-10',3)");
  store.run("INSERT INTO web_byok_counts VALUES ('2026-01-10','cap_hit',3),('2026-01-10','saved',1)");
  const before = JSON.stringify(
    ['web_byok_keys', 'web_byok_selection', 'web_byok_operations', 'web_byok_voice_days', 'web_byok_counts'].map(
      (table) => store.all(`SELECT * FROM ${table}`),
    ),
  );
  assert.ok(earlierBuildStarts(store));
  installWebByok(store, NOW, 2);
  installWebByok(store, NOW, 2); // and again: nothing changes
  assert.equal(
    JSON.stringify(
      ['web_byok_keys', 'web_byok_selection', 'web_byok_operations', 'web_byok_voice_days', 'web_byok_counts'].map(
        (table) => store.all(`SELECT * FROM ${table}`),
      ),
    ),
    before,
    'every stored row and column is as the first build left it',
  );
  assert.equal(
    store.get<{ n: number }>(
      "SELECT count(*) n FROM sqlite_master WHERE name IN ('web_model_refusals','web_model_refusal_schema')",
    )!.n,
    2,
  );
  // 2. this build writes on that database, a model is refused, and the first build still starts on it
  let now = NOW;
  const byok = new WebByok(store, { now: () => now }, SEAL, {
    enabled: true,
    list: async () => ({ ok: true, models: MODELS }),
  });
  const p = { principalId: 'p1', worldId: 'w1' };
  const saved = await byok.save(p, { requestId: 'req-00000009', provider: 'deepseek', key: KEY });
  const keyId = savedId(saved);
  assert.ok((await byok.select(p, { keyId, model: 'model-a' })).ok);
  byok.freezeForOperation('op2', 'p1', 'w1', 'c1', true);
  byok.noteOutcome('op2', { code: 'BYOK_MODEL_REJECTED' });
  assert.equal(byok.state(p)!.keys.find((k) => k.id === keyId)!.selectedRefused, true);
  assert.equal(store.get<{ n: number }>('SELECT count(*) n FROM web_model_refusals')!.n, 1);
  now += 1000;
  assert.ok(earlierBuildStarts(store), "the first build's guard still passes on the database this build wrote");
  // 3. a database this build made from nothing is the first build\'s shape too
  const fresh = fixture(t);
  assert.ok(earlierBuildStarts(fresh.store));
});

test('sealing: the key is sealed at rest, opens only for its own row and provider, and shows only its last four', async (t) => {
  const f = fixture(t);
  assert.ok((await save(f)).ok);
  const row = f.store.get<{ sealed: Buffer; last4: string; id: string }>('SELECT * FROM web_byok_keys')!;
  assert.equal(row.last4, KEY.slice(-4));
  assert.ok(!row.sealed.includes(Buffer.from(KEY)), 'no plain text in the stored value');
  assert.ok(!row.sealed.includes(Buffer.from(KEY.slice(0, 12))));
  // round trip through the reply path
  f.store.run("INSERT INTO web_byok_selection VALUES ('p1',?,'model-a',1)", row.id);
  f.store.run(
    "INSERT INTO web_byok_operations(operation_id,world_id,conversation_id,key_id,provider,model,check_model,voice_allowed,created_at) VALUES ('op','w1','c1',?,'deepseek','model-a','model-a',1,1)",
    row.id,
  );
  assert.deepEqual(f.byok.openForOperation('op'), { provider: 'deepseek', model: 'model-a', key: KEY });
  // moving the sealed value to another row (or provider) fails to open
  f.store.run("UPDATE web_byok_keys SET provider='gemini'");
  f.store.run("UPDATE web_byok_operations SET provider='gemini'");
  assert.throws(() => f.byok.openForOperation('op'));
  // a different SEAL_KEY cannot open it
  f.store.run("UPDATE web_byok_keys SET provider='deepseek'");
  f.store.run("UPDATE web_byok_operations SET provider='deepseek'");
  const other = new WebByok(f.store, { now: () => NOW }, Buffer.alloc(32, 9), { enabled: true });
  assert.throws(() => other.openForOperation('op'));
});

test('the key never appears in a view, a count, an error, a log line or the whole database', async (t) => {
  const lines: string[] = [];
  const spy = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  console.log = console.error = console.warn = console.info = spy;
  t.after(() => Object.assign(console, originals));
  const f = fixture(t, async () => {
    throw new Error(`boom ${KEY}`); // a lister that throws WITH the key in its message
  });
  const out = [] as string[];
  try {
    await save(f);
  } catch (error) {
    out.push(String(error));
  }
  out.push(JSON.stringify(await save(f, 'req-00000002')));
  await assert.rejects(
    f.byok.save(f.p1, { requestId: 'req-00000003', provider: 'deepseek', key: 'short' }),
    (e: Error) => {
      out.push(String(e), JSON.stringify(e));
      return true;
    },
  );
  // now a working key
  const good = fixture(t);
  const saved = await save(good);
  out.push(JSON.stringify(saved), JSON.stringify(good.byok.state(good.p1)), JSON.stringify(good.byok.adminCounts()));
  const id = savedId(saved);
  out.push(JSON.stringify(await good.byok.select(good.p1, { keyId: id, model: 'model-a' })));
  out.push(JSON.stringify(await good.byok.models(good.p1, id)));
  out.push(JSON.stringify(good.byok.state(good.p1)));
  // every table, as text, except the sealed column which is binary and checked above
  for (const table of good.store.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'web_byok_%'",
  ))
    out.push(
      JSON.stringify(
        good.store
          .all<Record<string, unknown>>(`SELECT * FROM ${table.name}`)
          .map((r) => ({ ...r, sealed: undefined })),
      ),
    );
  const everything = [...out, ...lines].join('\n');
  assert.ok(!everything.includes(KEY), 'the key is nowhere');
  assert.ok(!everything.includes(KEY.slice(0, 20)), 'no part of the key either');
  assert.ok(!everything.includes('boom'), 'a lister error text is dropped');
});

test('the model list is fetched with the key and never stored with it', async (t) => {
  const f = fixture(t);
  const id = savedId(await save(f));
  await f.byok.select(f.p1, { keyId: id, model: 'model-b' });
  await f.byok.models(f.p1, id);
  const dump = f.store
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'web_byok_%'")
    .map((table) =>
      JSON.stringify(
        f.store.all<Record<string, unknown>>(`SELECT * FROM ${table.name}`).map((r) => ({ ...r, sealed: undefined })),
      ),
    )
    .join('\n');
  assert.ok(
    !dump.includes('model-a') && !dump.includes('model-c') && !dump.includes('Model A'),
    'only the chosen model is kept',
  );
  assert.ok(dump.includes('model-b'));
});

test('a failed list saves nothing; a repeat of a saved request answers the same key; a different body is a conflict', async (t) => {
  const bad = fixture(t, async () => ({ ok: false, code: 'DEEPSEEK_AUTH_FAILED' }));
  assert.deepEqual(await save(bad), { ok: false, reason: 'invalid' });
  assert.equal(bad.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_keys')!.n, 0);
  assert.equal(bad.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_requests')!.n, 0);
  const noModels = fixture(t, async () => ({ ok: true, models: [] }));
  assert.deepEqual(await save(noModels), { ok: false, reason: 'no_models' });
  assert.equal(noModels.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_keys')!.n, 0);
  const f = fixture(t);
  const a = await save(f);
  const b = await save(f);
  assert.ok(a.ok && b.ok && a.key.id === b.key.id);
  assert.equal(f.calls.length, 1, 'the repeat did not call the provider again');
  await assert.rejects(save(f, 'req-00000001', 'deepseek', KEY + 'x'), /IDEMPOTENCY_CONFLICT/);
  assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_keys')!.n, 1);
  // the first save answers with the key's models; the call carried the provider and the key, nothing else
  assert.deepEqual(a.ok && a.models, MODELS);
  assert.deepEqual(f.calls[0], { provider: 'deepseek', key: KEY });
});

test('delete is immediate and total; guests cannot reach BYOK; one player cannot touch another', async (t) => {
  const f = fixture(t);
  const id = savedId(await save(f));
  await f.byok.select(f.p1, { keyId: id, model: 'model-b' });
  await assert.rejects(
    f.byok.select({ principalId: 'p2', worldId: 'w2' }, { keyId: id, model: 'model-b' }),
    /NOT_FOUND/,
  );
  assert.throws(() => f.byok.remove({ principalId: 'p2', worldId: 'w2' }, id), /NOT_FOUND/);
  f.byok.remove(f.p1, id);
  for (const table of ['web_byok_keys', 'web_byok_selection', 'web_byok_requests'])
    assert.equal(f.store.get<{ n: number }>(`SELECT count(*) n FROM ${table}`)!.n, 0, table);
  assert.equal(f.byok.peek('p1', 'w1'), null);
  // a plain guest (no login) has no state and cannot save
  assert.equal(f.byok.state({ principalId: 'g1', worldId: 'w3' }), null);
  await assert.rejects(
    f.byok.save({ principalId: 'g1', worldId: 'w3' }, { requestId: 'req-00000009', provider: 'deepseek', key: KEY }),
    /NOT_FOUND/,
  );
  assert.equal(f.byok.peek('g1', 'w3'), null);
});

test('account deletion deletes the keys: nothing of the world remains', async (t) => {
  const f = fixture(t);
  const id = savedId(await save(f));
  await f.byok.select(f.p1, { keyId: id, model: 'model-a' });
  f.byok.freezeForOperation('op1', 'p1', 'w1', 'c1', true);
  assert.ok(byokResidue(f.store, 'w1') > 0);
  purgeByokWorld(f.store, 'w1');
  assert.equal(byokResidue(f.store, 'w1'), 0);
});

test('a model must be one the provider lists for THIS key right now; the choice is per key and can change any time', async (t) => {
  let models = MODELS.slice(0, 2);
  const f = fixture(t, async () => ({ ok: true, models }));
  const id = savedId(await save(f));
  await assert.rejects(f.byok.select(f.p1, { keyId: id, model: 'model-zzz' }), /BYOK_MODEL_UNKNOWN/);
  assert.deepEqual(await f.byok.select(f.p1, { keyId: id, model: 'model-b' }), { ok: true });
  assert.deepEqual(f.byok.peek('p1', 'w1'), { keyId: id, provider: 'deepseek', model: 'model-b' });
  assert.deepEqual(await f.byok.select(f.p1, { keyId: id, model: 'model-a' }), { ok: true });
  assert.equal(f.byok.peek('p1', 'w1')!.model, 'model-a', 'changed at any time');
  // the provider stops listing it: it cannot be chosen any more
  models = [MODELS[1]!];
  await assert.rejects(f.byok.select(f.p1, { keyId: id, model: 'model-a' }), /BYOK_MODEL_UNKNOWN/);
});

test('the choice is frozen into the reply; a model that rejected the request is never sent again until the player chooses', async (t) => {
  const f = fixture(t);
  const id = savedId(await save(f));
  await f.byok.select(f.p1, { keyId: id, model: 'model-a' });
  f.byok.freezeForOperation('op1', 'p1', 'w1', 'c1', true);
  assert.equal(f.byok.openForOperation('op1').model, 'model-a');
  // the provider rejects op1's model
  f.byok.noteOutcome('op1', { code: 'BYOK_MODEL_REJECTED' });
  const view = f.byok.state(f.p1)!.keys[0]!;
  assert.deepEqual(
    [view.status, view.selectedRefused, view.selected],
    ['ok', true, 'model-a'],
    'the key is fine, the model is not',
  );
  assert.throws(() => f.byok.openForOperation('op1'), /BYOK_MODEL_REJECTED/);
  f.byok.freezeForOperation('op2', 'p1', 'w1', 'c1', true);
  assert.throws(
    () => f.byok.openForOperation('op2'),
    /BYOK_MODEL_REJECTED/,
    'the next reply on it is refused before anything is sent',
  );
  // choosing another model clears it; a reply admitted before the change keeps the model frozen into it
  await f.byok.select(f.p1, { keyId: id, model: 'model-b' });
  assert.equal(f.byok.state(f.p1)!.keys[0]!.selectedRefused, false);
  f.byok.freezeForOperation('op3', 'p1', 'w1', 'c1', true);
  assert.equal(f.byok.openForOperation('op3').model, 'model-b');
});

test('a failing key is marked 不可用 with a reason; a code that says nothing about the key changes nothing', async (t) => {
  const f = fixture(t);
  const id = savedId(await save(f));
  await f.byok.select(f.p1, { keyId: id, model: 'model-a' });
  f.byok.freezeForOperation('op1', 'p1', 'w1', 'c1', true);
  f.byok.noteOutcome('op1', { code: 'DEEPSEEK_TIMEOUT' });
  assert.equal(f.byok.state(f.p1)!.keys[0]!.status, 'ok');
  f.byok.noteOutcome('op1', { code: 'DEEPSEEK_BALANCE_REQUIRED' });
  assert.deepEqual([f.byok.state(f.p1)!.keys[0]!.status, f.byok.state(f.p1)!.keys[0]!.reason], ['bad', 'balance']);
  f.byok.noteOutcome('op1', { ok: true });
  assert.equal(f.byok.state(f.p1)!.keys[0]!.status, 'ok');
  assert.equal(reasonOfCode('GEMINI_AUTH_FAILED'), 'invalid');
  assert.equal(reasonOfCode('XAI_RATE_LIMITED'), 'rate');
  assert.equal(reasonOfCode('BYOK_MODEL_REJECTED'), 'model');
  assert.equal(reasonOfCode('XAI_UNKNOWN_OUTCOME'), null);
});

test('refresh (models): the key is re-tested with the list; a failure marks it 不可用 with the reason', async (t) => {
  let answer: Awaited<ReturnType<ByokLister>> = { ok: true, models: MODELS };
  const f = fixture(t, async () => answer);
  const id = savedId(await save(f));
  await f.byok.select(f.p1, { keyId: id, model: 'model-c' });
  assert.deepEqual(await f.byok.models(f.p1, id), {
    ok: true,
    models: MODELS,
    selected: 'model-c',
  });
  answer = { ok: false, code: 'DEEPSEEK_AUTH_FAILED' };
  assert.deepEqual(await f.byok.models(f.p1, id), { ok: false, reason: 'invalid' });
  assert.deepEqual([f.byok.state(f.p1)!.keys[0]!.status, f.byok.state(f.p1)!.keys[0]!.reason], ['bad', 'invalid']);
  answer = { ok: true, models: MODELS };
  assert.ok((await f.byok.models(f.p1, id)).ok);
  assert.equal(f.byok.state(f.p1)!.keys[0]!.status, 'ok');
});

test('voice is frozen into the reply at admission: the points decision is made there, not later', async (t) => {
  const f = fixture(t);
  const id = savedId(await save(f));
  await f.byok.select(f.p1, { keyId: id, model: 'model-a' });
  f.byok.freezeForOperation('with-voice', 'p1', 'w1', 'c1', true);
  f.byok.freezeForOperation('text-only', 'p1', 'w1', 'c1', false);
  assert.equal(f.byok.voiceAllowed('with-voice'), true);
  assert.equal(f.byok.voiceAllowed('text-only'), false);
  assert.equal(byokDay(NOW), '2026-01-10');
});

test('the administrator reads counts only: players per provider', async (t) => {
  const f = fixture(t);
  await save(f);
  const counts = f.byok.adminCounts()!;
  assert.deepEqual(counts.playersByProvider.find((p) => p.provider === 'deepseek')!.players, 1);
  assert.deepEqual(Object.keys(counts), ['playersByProvider']);
  assert.ok(!JSON.stringify(counts).includes('p1'));
});

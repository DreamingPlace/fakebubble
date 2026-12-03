import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../../../apps/server/platform/store.ts';
import { installWebByok, webByokInstalled } from '../../../apps/server/byok/web-byok-schema.ts';
import { WebByok, byokDay, purgeByokWorld, byokResidue, type ByokProbe } from '../../../apps/server/byok/web-byok.ts';
import { reasonOfCode } from '../../../packages/contracts/byok.ts';

/**
 * Part 63: BYOK. The business object is the only writer of the key tables; the key is sealed at rest, shown as its last four
 * characters, tested before it is saved, deleted at once on request, and never part of any answer, count or error.
 */
const SEAL = Buffer.alloc(32, 7);
const KEY = 'sk-test-ABCDEFGH-secret-1234567890wxyz';
const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);

function fixture(t: test.TestContext, probe?: ByokProbe, options: { cap?: number; guest?: boolean } = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.db.exec(`CREATE TABLE web_principals(id TEXT PRIMARY KEY, world_id TEXT NOT NULL);
    CREATE TABLE web_player_logins(principal_id TEXT PRIMARY KEY);
    CREATE TABLE web_provider_spending(provider TEXT PRIMARY KEY,currency TEXT NOT NULL,limit_micros INTEGER NOT NULL,held_micros INTEGER NOT NULL DEFAULT 0,spent_micros INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE web_provider_prices(id TEXT PRIMARY KEY,provider TEXT,model TEXT,phase TEXT,currency TEXT,unit TEXT,upper_micros_per_unit INTEGER,valid_from INTEGER,valid_until INTEGER,version INTEGER);
    CREATE TABLE web_external_budgets(provider TEXT,stage TEXT,phase TEXT,capacity INTEGER,PRIMARY KEY(provider,stage,phase));`);
  store.run("INSERT INTO web_principals VALUES ('p1','w1'),('p2','w2'),('g1','w3')");
  store.run("INSERT INTO web_player_logins VALUES ('p1'),('p2')");
  installWebByok(store, NOW, 2);
  let now = NOW;
  const calls: { provider: string; key: string; checkModel: string }[] = [];
  const stub: ByokProbe =
    probe ??
    (async (job) => {
      calls.push(job);
      return { ok: true, models: ['model-a', 'model-b', 'model-c'] };
    });
  const byok = new WebByok(store, { now: () => now }, SEAL, {
    enabled: true,
    voiceDailyCap: options.cap ?? 2,
    checkModels: { deepseek: 'ds-check', gemini: 'gm-check', xai: 'xa-check' },
    probe: stub,
  });
  const p1 = { principalId: 'p1', worldId: 'w1' };
  return { store, byok, p1, calls, setNow: (n: number) => (now = n) };
}
const save = (f: ReturnType<typeof fixture>, id = 'req-00000001', provider = 'deepseek', key = KEY) =>
  f.byok.save(f.p1, { requestId: id, provider, key });

test('63 schema: idempotent runtime step, six tables, no numbered migration; the GLOB guard matches only its own names', (t) => {
  const { store } = fixture(t);
  assert.ok(webByokInstalled(store));
  installWebByok(store, NOW, 2);
  assert.equal(
    store.get<{ n: number }>("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name GLOB 'web_byok_*'")!.n,
    7,
  );
  // a drifted digest is the named STOP
  store.run("UPDATE web_byok_schema SET sha256='x'");
  assert.throws(() => installWebByok(store, NOW, 2), /WEB_BYOK_SCHEMA_MISMATCH/);
  // tables of the SAME prefix without the ledger row (a half install) are the same STOP
  const half = new Store(':memory:');
  t.after(() => half.close());
  half.db.exec('CREATE TABLE web_byok_keys(x)');
  assert.throws(() => installWebByok(half, NOW, 2), /WEB_BYOK_SCHEMA_MISMATCH/);
  // and a table whose name only RESEMBLES the prefix is not matched by the guard
  const other = new Store(':memory:');
  t.after(() => other.close());
  other.db.exec(`CREATE TABLE web_byokish(x); CREATE TABLE web_byok(x); CREATE TABLE web_share_byok_x(x);
    CREATE TABLE web_principals(id TEXT PRIMARY KEY, world_id TEXT NOT NULL);
    CREATE TABLE web_provider_spending(provider TEXT PRIMARY KEY,currency TEXT NOT NULL,limit_micros INTEGER NOT NULL,held_micros INTEGER NOT NULL DEFAULT 0,spent_micros INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE web_provider_prices(id TEXT PRIMARY KEY,provider TEXT,model TEXT,phase TEXT,currency TEXT,unit TEXT,upper_micros_per_unit INTEGER,valid_from INTEGER,valid_until INTEGER,version INTEGER);
    CREATE TABLE web_external_budgets(provider TEXT,stage TEXT,phase TEXT,capacity INTEGER,PRIMARY KEY(provider,stage,phase));`);
  installWebByok(other, NOW, 2);
  assert.ok(webByokInstalled(other));
});

test('63 sealing: the key is sealed at rest, opens only for its own row and provider, and shows only its last four', async (t) => {
  const f = fixture(t);
  const saved = await save(f);
  assert.ok(saved.ok);
  const row = f.store.get<{ sealed: Buffer; last4: string; id: string }>('SELECT * FROM web_byok_keys')!;
  assert.equal(row.last4, KEY.slice(-4));
  assert.ok(!row.sealed.includes(Buffer.from(KEY)), 'no plain text in the stored value');
  assert.ok(!row.sealed.includes(Buffer.from(KEY.slice(0, 12))));
  // round trip through the reply path
  f.store.run("INSERT INTO web_byok_selection VALUES ('p1',?,'model-a',1)", row.id);
  f.store.run(
    "INSERT INTO web_byok_operations(operation_id,world_id,conversation_id,key_id,provider,model,check_model,created_at) VALUES ('op','w1','c1',?,'deepseek','model-a','ds-check',1)",
    row.id,
  );
  assert.deepEqual(f.byok.openForOperation('op'), {
    provider: 'deepseek',
    key: KEY,
  });
  // moving the sealed value to another row (or provider) fails to open
  f.store.run("UPDATE web_byok_keys SET provider='gemini'");
  f.store.run("UPDATE web_byok_operations SET provider='gemini'");
  assert.throws(() => f.byok.openForOperation('op'));
  // a different SEAL_KEY cannot open it
  f.store.run("UPDATE web_byok_keys SET provider='deepseek'");
  f.store.run("UPDATE web_byok_operations SET provider='deepseek'");
  const other = new WebByok(f.store, { now: () => NOW }, Buffer.alloc(32, 9), {
    enabled: true,
  });
  assert.throws(() => other.openForOperation('op'));
});

test('63 the key never appears in a view, a count, an error, a log line or the whole database', async (t) => {
  const lines: string[] = [];
  const spy = (...args: unknown[]) => lines.push(args.map(String).join(' '));
  const originals = {
    log: console.log,
    error: console.error,
    warn: console.warn,
    info: console.info,
  };
  console.log = console.error = console.warn = console.info = spy;
  t.after(() => Object.assign(console, originals));
  const f = fixture(t, async () => {
    throw new Error(`boom ${KEY}`); // a probe that throws WITH the key in its message
  });
  const out = [] as string[];
  try {
    await save(f);
  } catch (error) {
    out.push(String(error));
  }
  const failed = await save(f, 'req-00000002');
  out.push(JSON.stringify(failed));
  await assert.rejects(
    f.byok.save(f.p1, {
      requestId: 'req-00000003',
      provider: 'deepseek',
      key: 'short',
    }),
    (e: Error) => {
      out.push(String(e), JSON.stringify(e));
      return true;
    },
  );
  // now a working key
  const good = fixture(t);
  const saved = await save(good);
  out.push(JSON.stringify(saved), JSON.stringify(good.byok.state(good.p1)), JSON.stringify(good.byok.adminCounts(NOW)));
  const row = good.store.get<{ id: string }>('SELECT id FROM web_byok_keys')!;
  good.byok.select(good.p1, { keyId: row.id, model: 'model-a' });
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
  assert.ok(!everything.includes('boom'), 'a probe error text is dropped');
});

test('63 a failed test call saves nothing; a repeat of a saved request answers the same key; a different body is a conflict', async (t) => {
  const bad = fixture(t, async () => ({
    ok: false,
    code: 'DEEPSEEK_AUTH_FAILED',
  }));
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
  // the test call is the smallest request: the check model of that provider, the key and nothing else
  assert.deepEqual(f.calls[0], {
    provider: 'deepseek',
    key: KEY,
    checkModel: 'ds-check',
  });
});

test('63 delete is immediate and total; guests cannot reach BYOK; one player cannot touch another', async (t) => {
  const f = fixture(t);
  const saved = await save(f);
  assert.ok(saved.ok);
  const id = saved.ok ? saved.key.id : '';
  f.byok.select(f.p1, { keyId: id, model: 'model-b' });
  assert.throws(
    () => f.byok.select({ principalId: 'p2', worldId: 'w2' }, { keyId: id, model: 'model-b' }),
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

test('63 account deletion deletes the keys: nothing of the world remains', async (t) => {
  const f = fixture(t);
  const saved = await save(f);
  assert.ok(saved.ok);
  const id = saved.ok ? saved.key.id : '';
  f.byok.select(f.p1, { keyId: id, model: 'model-a' });
  f.byok.freezeForOperation('op1', 'p1', 'w1', 'c1');
  f.byok.decideVoice('op1', 'p1');
  assert.ok(byokResidue(f.store, 'w1') > 0);
  purgeByokWorld(f.store, 'w1');
  assert.equal(byokResidue(f.store, 'w1'), 0);
});

test('63 a model must be one the provider listed for THIS key; refresh drops a selection the provider no longer lists', async (t) => {
  let models = ['model-a', 'model-b'];
  const f = fixture(t, async () => ({ ok: true, models }));
  const saved = await save(f);
  const id = saved.ok ? saved.key.id : '';
  assert.throws(() => f.byok.select(f.p1, { keyId: id, model: 'model-zzz' }), /BYOK_MODEL_UNKNOWN/);
  f.byok.select(f.p1, { keyId: id, model: 'model-b' });
  assert.deepEqual(f.byok.peek('p1', 'w1'), {
    keyId: id,
    provider: 'deepseek',
    model: 'model-b',
    checkModel: 'ds-check',
  });
  models = ['model-a'];
  await f.byok.recheck(f.p1, id);
  assert.equal(f.byok.state(f.p1)!.current, null);
  assert.equal(f.byok.peek('p1', 'w1'), null);
});

test('63 a failing key is marked 不可用 with a reason; a code that says nothing about the key changes nothing', async (t) => {
  const f = fixture(t);
  const saved = await save(f);
  const id = saved.ok ? saved.key.id : '';
  f.byok.select(f.p1, { keyId: id, model: 'model-a' });
  f.byok.freezeForOperation('op1', 'p1', 'w1', 'c1');
  f.byok.noteOutcome('op1', { code: 'DEEPSEEK_TIMEOUT' });
  assert.equal(f.byok.state(f.p1)!.keys[0]!.status, 'ok');
  f.byok.noteOutcome('op1', { code: 'DEEPSEEK_BALANCE_REQUIRED' });
  assert.deepEqual([f.byok.state(f.p1)!.keys[0]!.status, f.byok.state(f.p1)!.keys[0]!.reason], ['bad', 'balance']);
  f.byok.noteOutcome('op1', { ok: true });
  assert.equal(f.byok.state(f.p1)!.keys[0]!.status, 'ok');
  assert.equal(reasonOfCode('GEMINI_AUTH_FAILED'), 'invalid');
  assert.equal(reasonOfCode('XAI_RATE_LIMITED'), 'rate');
  assert.equal(reasonOfCode('XAI_UNKNOWN_OUTCOME'), null);
});

test('63 voice cap: counts per player per UTC+8 day, resets at 00:00 UTC+8, past the cap text only, counted for the administrator', async (t) => {
  const f = fixture(t, undefined, { cap: 2 });
  const saved = await save(f);
  const id = saved.ok ? saved.key.id : '';
  f.byok.select(f.p1, { keyId: id, model: 'model-a' });
  // 2026-01-10 12:00 UTC is 20:00 on the 10th at UTC+8
  const decide = (op: string) => {
    f.byok.freezeForOperation(op, 'p1', 'w1', 'c1');
    return f.byok.decideVoice(op, 'p1');
  };
  assert.equal(byokDay(NOW), '2026-01-10');
  assert.deepEqual([decide('a'), decide('b'), decide('c'), decide('d')], [true, true, false, false]);
  assert.equal(f.byok.decideVoice('a', 'p1'), true, 'deciding again is idempotent');
  assert.equal(f.byok.decideVoice('c', 'p1'), false);
  assert.equal(f.byok.adminCounts(NOW)!.capHits[0]!.n, 2);
  // 15:59 UTC is 23:59 at UTC+8: still the same day; 16:00 UTC is 00:00 the next day
  f.setNow(Date.UTC(2026, 0, 10, 15, 59, 59));
  assert.equal(decide('e'), false);
  f.setNow(Date.UTC(2026, 0, 10, 16, 0, 0));
  assert.equal(byokDay(Date.UTC(2026, 0, 10, 16, 0, 0)), '2026-01-11');
  assert.equal(decide('f'), true);
});

test('63 the administrator reads counts only: players per provider and cap hits per day', async (t) => {
  const f = fixture(t);
  await save(f);
  const counts = f.byok.adminCounts(NOW)!;
  assert.deepEqual(counts.playersByProvider.find((p) => p.provider === 'deepseek')!.players, 1);
  assert.deepEqual(Object.keys(counts).sort(), ['capHits', 'playersByProvider', 'voiceDailyCap']);
  assert.ok(!JSON.stringify(counts).includes('p1'));
});

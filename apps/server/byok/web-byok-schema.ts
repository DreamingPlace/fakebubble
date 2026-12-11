import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * Part 63: BYOK (a signed-up player brings their own API key). The tables are installed by an idempotent, digest-checked runtime
 * step (like the share and turn tables). No numbered migration: `expected-migrations` stays as it was. STOP code on any drift:
 * WEB_BYOK_SCHEMA_MISMATCH. Every table name starts with `web_byok_`; the guard is `name GLOB 'web_byok_*'` and matches nothing
 * else (tests/web/unit/web-byok-63.test.ts pins it both ways).
 *
 *  - web_byok_keys: one row per saved key. `sealed` is nonce(12) || AES-256-GCM ciphertext || tag(16) under a key derived from
 *    SEAL_KEY (HKDF, label 'byok-key-v1'), authenticated with the row id and the provider, so a sealed value cannot be moved to
 *    another row. `last4` is the only part of the key ever shown. `models_json` is the list of chat models the PROVIDER named
 *    for this key (names, not secrets). Nothing here is ever logged, exported or shown to an administrator.
 *  - web_byok_selection: the key and model a player's replies are written with (absent = the normal models).
 *  - web_byok_operations: the choice FROZEN into a reply at admission (key id, provider, model, the check model, whether this
 *    reply may carry voice). A key deleted afterwards makes that reply fail; it never falls back.
 *  - web_byok_requests: the request id of each save (per principal) and the HMAC of its body, so a repeat answers the same key
 *    and a different body under the same id is IDEMPOTENCY_CONFLICT. The HMAC is under a derived key; the key is not stored here.
 *  - web_byok_voice_days: how many BYOK replies of a player carried voice on a day (UTC+8 date). The daily cap reads it.
 *  - web_byok_counts: counts only, for the administrator: per day the cap hits and the saved / removed keys. No id, no content.
 */
const statements = [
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
/**
 * The models a provider rejected on a player's key (one row per key and model; replies on it fail without a call until the player
 * chooses a model again). This is a step of its own, added beside the step above: that step is untouched (same statements, same
 * digest, same marker), so a build that only knows it still starts on a database that has this one. Its names do not start with
 * `web_byok_` (the earlier step counts every table with that prefix); the guard is on the two exact names. STOP code on drift:
 * WEB_MODEL_REFUSAL_SCHEMA_MISMATCH. Runs inside the caller's transaction.
 */
const refusalStatements = [
  `CREATE TABLE web_model_refusals(key_id TEXT NOT NULL CHECK(length(key_id)=32),model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 128),
    created_at INTEGER NOT NULL,PRIMARY KEY(key_id,model)) STRICT`,
];
const REFUSAL_TABLES = ['web_model_refusal_schema', 'web_model_refusals'];
function installWebModelRefusals(store: BusinessStore) {
  const digest = createHash('sha256').update(refusalStatements.join(';\n')).digest('hex');
  const present = () =>
    store.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN (${REFUSAL_TABLES.map(() => '?').join(',')}) ORDER BY name`,
      ...REFUSAL_TABLES,
    );
  if (present().length === 0) {
    for (const sql of refusalStatements) store.all(sql);
    store.all(
      'CREATE TABLE web_model_refusal_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
    );
    store.run('INSERT INTO web_model_refusal_schema VALUES (1,?)', digest);
  }
  ensure(present().length === REFUSAL_TABLES.length, 'WEB_MODEL_REFUSAL_SCHEMA_MISMATCH');
  const rows = store.all<{ version: number; sha256: string }>('SELECT * FROM web_model_refusal_schema');
  ensure(
    rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === digest,
    'WEB_MODEL_REFUSAL_SCHEMA_MISMATCH',
  );
}
/** The four rows the budget ledger needs so a BYOK attempt can be recorded without touching a real provider's budget. */
export const BYOK_LEDGER_PROVIDER = 'byok';
const FAR = 8_640_000_000_000_000;

export function installWebByok(store: BusinessStore, now: number, textCapacity: number) {
  const digest = createHash('sha256').update(statements.join(';\n')).digest('hex');
  store.transaction(() => {
    if (!store.get("SELECT 1 FROM sqlite_master WHERE name='web_byok_schema'")) {
      ensure(!store.get("SELECT 1 FROM sqlite_master WHERE name GLOB 'web_byok_*'"), 'WEB_BYOK_SCHEMA_MISMATCH');
      for (const sql of statements) store.all(sql);
      store.all(
        'CREATE TABLE web_byok_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
      );
      store.run('INSERT INTO web_byok_schema VALUES (1,?)', digest);
    }
    const rows = store.all<{ version: number; sha256: string }>('SELECT * FROM web_byok_schema');
    const tables = store.get<{ n: number }>(
      "SELECT count(*) n FROM sqlite_master WHERE type='table' AND name GLOB 'web_byok_*' AND name<>'web_byok_schema'",
    )!.n;
    ensure(
      rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === digest && tables === 6,
      'WEB_BYOK_SCHEMA_MISMATCH',
    );
    installWebModelRefusals(store);
    // The pseudo provider the ledger records BYOK text attempts under (see docs/status/part-63.md, "the budget exception").
    // It has a bound that can never bind (held is ONE bookkeeping micro per attempt) and a slot pool of its own. It is never a
    // real provider: no price, spend or hold here is money, and the shared budget authority is never asked about it.
    store.run(
      `INSERT INTO web_provider_spending(provider,currency,limit_micros) VALUES (?,'USD',3000000) ON CONFLICT(provider) DO NOTHING`,
      BYOK_LEDGER_PROVIDER,
    );
    for (const phase of ['draft', 'review'] as const) {
      store.run(
        `INSERT INTO web_provider_prices(id,provider,model,phase,currency,unit,upper_micros_per_unit,valid_from,valid_until,version)
        VALUES (?,?,?,?,'USD','token',1,0,?,1) ON CONFLICT(id) DO NOTHING`,
        `byok-byok-${phase}-0`,
        BYOK_LEDGER_PROVIDER,
        BYOK_LEDGER_PROVIDER,
        phase,
        FAR,
      );
      store.run(
        `INSERT INTO web_external_budgets(provider,stage,phase,capacity) VALUES (?,'text',?,?)
        ON CONFLICT(provider,stage,phase) DO NOTHING`,
        BYOK_LEDGER_PROVIDER,
        phase,
        textCapacity,
      );
    }
    void now;
  });
}

export const webByokInstalled = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_byok_schema'");

/** Is this reply frozen onto a player's key (the one question the runner and the router ask of the tables). */
export const isByokOperation = (store: Pick<BusinessStore, 'get'>, operationId: string) =>
  webByokInstalled(store) && !!store.get('SELECT 1 FROM web_byok_operations WHERE operation_id=?', operationId);

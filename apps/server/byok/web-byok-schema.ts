import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * BYOK (a signed-up player brings their own API key). The tables are installed by an idempotent, digest-checked runtime step (like
 * the share and turn tables). No numbered migration: `expected-migrations` stays as it was. STOP code on any drift:
 * WEB_BYOK_SCHEMA_MISMATCH. Every table name starts with `web_byok_`; the guard is `name GLOB 'web_byok_*'` and matches nothing
 * else (tests/web/unit/web-byok-63.test.ts pins it both ways).
 *
 *  - web_byok_keys: one row per saved key. `sealed` is nonce(12) || AES-256-GCM ciphertext || tag(16) under a key derived from
 *    SEAL_KEY (HKDF, label 'byok-key-v1'), authenticated with the row id and the provider, so a sealed value cannot be moved to
 *    another row. `last4` is the only part of the key ever shown. The key's model list is NOT kept: it is read from the provider
 *    with the key when it is needed. Nothing here is ever logged, exported or shown to an administrator.
 *  - web_byok_selection: the key and model a player's replies are written with (absent = the normal models). `refused` = the
 *    provider rejected our request on that model: replies on it fail without a call until another model is chosen.
 *  - web_byok_operations: the choice FROZEN into a reply at admission (key id, provider, model, whether its voice was paid for
 *    and so may be made). A key deleted afterwards makes that reply fail; it never falls back.
 *  - web_byok_requests: the request id of each save (per principal) and the HMAC of its body, so a repeat answers the same key
 *    and a different body under the same id is IDEMPOTENCY_CONFLICT. The HMAC is under a derived key; the key is not stored here.
 *  - web_byok_counts: counts only, for the administrator: per day the saved / removed keys and failed saves. No id, no content.
 *
 * The schema was changed once (the list of models, the check model and the daily voice cap went away). A database installed
 * with the earlier shape is upgraded in place, in one transaction, keeping its keys and choices (see `upgradeLegacy`); the
 * earlier build refuses to start on the upgraded database (WEB_BYOK_SCHEMA_MISMATCH) rather than misread it.
 */
const statements = [
  `CREATE TABLE web_byok_keys(id TEXT PRIMARY KEY CHECK(length(id)=32),
    principal_id TEXT NOT NULL,world_id TEXT NOT NULL,provider TEXT NOT NULL CHECK(length(provider) BETWEEN 1 AND 32),
    sealed BLOB NOT NULL CHECK(length(sealed)>=28 AND length(sealed)<=512),
    last4 TEXT NOT NULL CHECK(length(last4)BETWEEN 1 AND 4),
    status TEXT NOT NULL CHECK(status IN ('ok','bad')),
    reason TEXT CHECK(reason IS NULL OR reason IN ('invalid','balance','rate','region','unreachable')),
    created_at INTEGER NOT NULL,
    CHECK((status='ok' AND reason IS NULL) OR (status='bad' AND reason IS NOT NULL))) STRICT`,
  `CREATE INDEX web_byok_keys_principal ON web_byok_keys(principal_id,world_id)`,
  `CREATE TABLE web_byok_selection(principal_id TEXT PRIMARY KEY,key_id TEXT NOT NULL,model TEXT NOT NULL,
    updated_at INTEGER NOT NULL,refused INTEGER NOT NULL DEFAULT 0 CHECK(refused IN (0,1))) STRICT`,
  `CREATE TABLE web_byok_operations(operation_id TEXT PRIMARY KEY,world_id TEXT NOT NULL,conversation_id TEXT NOT NULL,
    key_id TEXT NOT NULL,provider TEXT NOT NULL,
    model TEXT NOT NULL,voice_allowed INTEGER NOT NULL DEFAULT 1 CHECK(voice_allowed IN (0,1)),created_at INTEGER NOT NULL) STRICT`,
  `CREATE INDEX web_byok_operations_scope ON web_byok_operations(world_id,conversation_id)`,
  `CREATE TABLE web_byok_requests(principal_id TEXT NOT NULL,request_id TEXT NOT NULL,request_hash TEXT NOT NULL,
    key_id TEXT,created_at INTEGER NOT NULL,PRIMARY KEY(principal_id,request_id)) STRICT`,
  `CREATE TABLE web_byok_counts(day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    name TEXT NOT NULL CHECK(name IN ('saved','removed','failed_test')),
    n INTEGER NOT NULL CHECK(n>=0),PRIMARY KEY(day,name)) STRICT`,
];
const digestOf = (list: readonly string[]) => createHash('sha256').update(list.join(';\n')).digest('hex');
/** The digest of the earlier shape (with the model list, the check model and the voice-day table). */
const LEGACY_DIGEST = 'b5b81cc51f3a1c1494e6beece5f8b1806706632529a5ff006bd96ee346414a19';
/** Upgrade the earlier shape in place: drop what the cap and the stored list needed, keep every key and choice. */
function upgradeLegacy(store: BusinessStore) {
  store.all('ALTER TABLE web_byok_keys DROP COLUMN models_json');
  store.all('ALTER TABLE web_byok_keys DROP COLUMN models_at');
  store.all('ALTER TABLE web_byok_operations DROP COLUMN check_model');
  store.all('ALTER TABLE web_byok_operations DROP COLUMN voice_decided');
  store.all('ALTER TABLE web_byok_selection ADD COLUMN refused INTEGER NOT NULL DEFAULT 0 CHECK(refused IN (0,1))');
  store.all('DROP TABLE web_byok_voice_days');
  store.all('ALTER TABLE web_byok_counts RENAME TO web_byok_counts_old');
  store.all(statements.find((sql) => sql.startsWith('CREATE TABLE web_byok_counts'))!);
  store.run("INSERT INTO web_byok_counts SELECT day,name,n FROM web_byok_counts_old WHERE name<>'cap_hit'");
  store.all('DROP TABLE web_byok_counts_old');
  store.run('UPDATE web_byok_schema SET sha256=?', digestOf(statements));
}
/** The four rows the budget ledger needs so a BYOK attempt can be recorded without touching a real provider's budget. */
export const BYOK_LEDGER_PROVIDER = 'byok';
const FAR = 8_640_000_000_000_000;

export function installWebByok(store: BusinessStore, now: number, textCapacity: number) {
  const digest = digestOf(statements);
  store.transaction(() => {
    if (!store.get("SELECT 1 FROM sqlite_master WHERE name='web_byok_schema'")) {
      ensure(!store.get("SELECT 1 FROM sqlite_master WHERE name GLOB 'web_byok_*'"), 'WEB_BYOK_SCHEMA_MISMATCH');
      for (const sql of statements) store.all(sql);
      store.all(
        'CREATE TABLE web_byok_schema(version INTEGER PRIMARY KEY CHECK(version=1),sha256 TEXT NOT NULL) STRICT',
      );
      store.run('INSERT INTO web_byok_schema VALUES (1,?)', digest);
    }
    const earlier = store.all<{ sha256: string }>('SELECT sha256 FROM web_byok_schema');
    if (earlier.length === 1 && earlier[0]!.sha256 === LEGACY_DIGEST) upgradeLegacy(store);
    const rows = store.all<{ version: number; sha256: string }>('SELECT * FROM web_byok_schema');
    const tables = store.get<{ n: number }>(
      "SELECT count(*) n FROM sqlite_master WHERE type='table' AND name GLOB 'web_byok_*' AND name<>'web_byok_schema'",
    )!.n;
    ensure(
      rows.length === 1 && rows[0]!.version === 1 && rows[0]!.sha256 === digest && tables === 5,
      'WEB_BYOK_SCHEMA_MISMATCH',
    );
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

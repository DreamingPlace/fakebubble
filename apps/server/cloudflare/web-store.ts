import type { PlayerModelId } from '../../../packages/contracts/player-models.ts';
import { createHash, createHmac } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore, SQLInputValue } from '../platform/store-contract.ts';
import type { DurableSQLStorage, SQLMigration } from './store.ts';
import { registerWebRuntime, type WebRuntimeStore } from '../platform/web-store-contract.ts';
import type { PrivateMediaObjects } from './media-objects.ts';
import { parseWebConcurrency, parseWebDailyReplyLimit, type WebConcurrency } from '../../../config/web-concurrency.ts';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/**
 * Part 66: "does this table / index / trigger exist?" - the form every runtime step and reader uses. sqlite_master has no index on
 * name, so each such SELECT reads EVERY schema row (about 930 on a production business object): measured at ~900 000 rows read per
 * reply, nearly all of the business object's rows read. The answer is now served from one in-memory copy of (type, name), read
 * once and dropped whenever this store runs DDL or a transaction fails (it might have rolled DDL back). This object is the only
 * writer of its schema (one store per object), so the copy can never miss a change made elsewhere.
 */
const EXISTS =
  /^SELECT 1 FROM sqlite_master WHERE (?:type='(table|index|trigger|view)' AND )?name=(?:'([A-Za-z0-9_]+)'|\?)$/;
/**
 * Part 66b: the runtime steps' own schema checks (one per step, ~40 at every start) read a statement by name, a list of names, or a
 * family by prefix: each was a scan of every schema entry (~950 rows, ~38k rows per start). They are answered from the same copy,
 * which now keeps each entry's statement too. Only these exact shapes; any other query of sqlite_master goes to SQLite.
 */
const SQL_OF =
  /^SELECT sql FROM sqlite_master WHERE (?:type=(?:'(table|index|trigger|view)'|(\?)) AND )?name=(?:'([A-Za-z0-9_]+)'|\?)$/;
const SQL_IN =
  /^SELECT name,sql FROM sqlite_master WHERE name IN \(((?:'[A-Za-z0-9_]+'|\?)(?:,(?:'[A-Za-z0-9_]+'|\?))*)\)$/;
const FAMILY =
  /^SELECT name FROM sqlite_master WHERE name GLOB '([A-Za-z0-9_]+)\*'( AND name NOT GLOB 'sqlite_\*')? ORDER BY name$/;
const COUNT_CLAUSE =
  "type='(table|index|trigger|view)' AND name GLOB '([A-Za-z0-9_]+)\\*'(?: AND name<>'([A-Za-z0-9_]+)')?";
const COUNT = new RegExp(
  `^SELECT count\\(\\*\\) n FROM sqlite_master WHERE (${COUNT_CLAUSE}(?: OR ${COUNT_CLAUSE})*)$`,
);
const DDL = /\b(CREATE|DROP|ALTER)\s/i;
const SCHEDULER_ROW = /^\s*UPDATE\s+web_scheduler_state\b/i;
const versions = [...Array.from({ length: 24 }, (_, i) => i + 1), ...Array.from({ length: 32 }, (_, i) => 100 + i)];

/** A separate schema113 authority. No beta namespace, filesystem, implicit seed or paid default. */
export class WebDurableStore implements BusinessStore, WebRuntimeStore {
  readonly beta = false;
  readonly web = true;
  readonly betaExternalCalls = false;
  readonly recoveryPoint = null;
  readonly providerRuntime = true;
  readonly instanceId: string;
  readonly recoveryEpoch: string;
  readonly providerAudio?: PrivateMediaObjects;
  readonly concurrency: WebConcurrency;
  readonly dailyReplyLimit: number;
  readonly publicFreeTier: boolean;
  readonly chatReview: boolean;
  readonly castContext: boolean;
  readonly guestOneCharacter: boolean;
  readonly playerModelChoice?: readonly PlayerModelId[];
  /** Which optional provider keys exist (Part 21g), set by the business object from the generation Worker; absent = not checked. */
  playerModelKeys?: Readonly<Partial<Record<'gemini' | 'xai', boolean>>>;
  /** Part 64: the BYOK providers the owner can rehearse (his test key is on the generation Worker); value = the column's model id. */
  rehearsalTestModels?: Readonly<Partial<Record<'anthropic' | 'openai', string>>>;
  /** Part 63: the configured model ids of the adapter providers (Claude, GPT), from the generation Worker. */
  byokAdapterModels?: Readonly<Record<string, { fast: string; strong: string; review: string }>>;
  private readonly storage: DurableSQLStorage;
  private closed = false;
  /** Part 66: name -> type of every schema object, or null until read (see EXISTS). */
  private schemaNames: Map<string, { type: string; sql: string | null }> | null = null;
  /** Whether DDL ran in the current transaction (a rollback then drops the schema cache). */
  private ddlRan = false;
  private readonly keys: { ipKey: Buffer; requestKey: Buffer } | null;

  constructor(
    storage: DurableSQLStorage,
    migrations: readonly SQLMigration[],
    identity: {
      instanceId: string;
      recoveryEpoch: string;
      keys?: { ipKey: Buffer; requestKey: Buffer };
      providerAudio?: PrivateMediaObjects;
      /** Validated Worker vars; absent means the deployment default (20 text, 4 audio). */
      concurrency?: WebConcurrency;
      /** Validated DAILY_REPLY_LIMIT; absent means 100. */
      dailyReplyLimit?: number;
      /** SIGNUP_BONUS_ENABLED. */
      publicFreeTier?: boolean;
      /** CHAT_REVIEW_ENABLED. */
      chatReview?: boolean;
      /** CAST_CONTEXT_ENABLED (Part 24a). */
      castContext?: boolean;
      /** GUEST_ONE_CHARACTER_ENABLED (Part 26a). */
      guestOneCharacter?: boolean;
      /** PLAYER_MODEL_CHOICE_ENABLED with the models PLAYER_TEXT_MODELS offers; absent = off. */
      playerModelChoice?: readonly PlayerModelId[];
    },
  ) {
    ensure(
      [identity.instanceId, identity.recoveryEpoch].every((id) => /^[a-f0-9-]{36}$/.test(id)),
      'WEB_CLOUD_IDENTITY_INVALID',
    );
    ensure(
      migrations.length === versions.length &&
        migrations.every((m, i) => m.version === versions[i] && m.sql.trim().length > 0),
      'WEB_CLOUD_MIGRATIONS_REQUIRED',
    );
    this.storage = storage;
    this.concurrency = parseWebConcurrency(identity.concurrency);
    this.dailyReplyLimit = parseWebDailyReplyLimit(identity.dailyReplyLimit);
    this.publicFreeTier = identity.publicFreeTier === true;
    this.chatReview = identity.chatReview === true;
    this.castContext = identity.castContext === true;
    this.guestOneCharacter = identity.guestOneCharacter === true;
    if (identity.playerModelChoice) this.playerModelChoice = Object.freeze([...identity.playerModelChoice]);
    this.instanceId = identity.instanceId;
    this.recoveryEpoch = identity.recoveryEpoch;
    if (identity.providerAudio) this.providerAudio = identity.providerAudio;
    this.keys = identity.keys
      ? { ipKey: Buffer.from(identity.keys.ipKey), requestKey: Buffer.from(identity.keys.requestKey) }
      : null;
    ensure(
      !this.keys || (this.keys.ipKey.length === 32 && this.keys.requestKey.length === 32),
      'WEB_CLOUD_KEYS_INVALID',
    );
    this.transaction(() => {
      if (!this.get("SELECT 1 FROM sqlite_master WHERE name='cf_web_migrations'")) {
        ensure(
          !this.get("SELECT 1 FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' LIMIT 1"),
          'WEB_CLOUD_EMPTY_REQUIRED',
        );
        this.all('CREATE TABLE cf_web_migrations(version INTEGER PRIMARY KEY,sha256 TEXT NOT NULL) STRICT');
        for (const m of migrations) {
          this.all(m.sql);
          this.run('INSERT INTO cf_web_migrations VALUES (?,?)', m.version, digest(m.sql));
        }
        this.run(
          'INSERT INTO web_instance(singleton,instance_id,recovery_epoch) VALUES (1,?,?)',
          this.instanceId,
          this.recoveryEpoch,
        );
      }
      let applied = this.all<{ version: number; sha256: string }>('SELECT * FROM cf_web_migrations ORDER BY version');
      // Every applied step must be hash-identical to the code's step of that version; steps the ledger lacks are
      // the newer ones and run in order (an authority at 130 gains 131). A ledger ahead of the code is a mismatch.
      ensure(
        applied.length <= migrations.length &&
          applied.every((m, i) => m.version === migrations[i]!.version && m.sha256 === digest(migrations[i]!.sql)),
        'WEB_CLOUD_MIGRATION_MISMATCH',
      );
      for (const m of migrations.slice(applied.length)) {
        this.all(m.sql);
        this.run('INSERT INTO cf_web_migrations VALUES (?,?)', m.version, digest(m.sql));
      }
      applied = this.all<{ version: number; sha256: string }>('SELECT * FROM cf_web_migrations ORDER BY version');
      ensure(applied.length === migrations.length, 'WEB_CLOUD_MIGRATION_MISMATCH');
      const row = this.get<{ instance_id: string; recovery_epoch: string }>(
        'SELECT * FROM web_instance WHERE singleton=1',
      );
      ensure(
        row?.instance_id === this.instanceId && row.recovery_epoch === this.recoveryEpoch,
        'WEB_CLOUD_INSTANCE_MISMATCH',
      );
      this.requireProviderRuntime();
      ensure(
        !!this.providerAudio ===
          this.all<{ name: string }>('PRAGMA table_info(web_provider_outputs)').some(
            (column) => column.name === 'audio_ref_json',
          ),
        'WEB_CLOUD_MEDIA_MODE_MISMATCH',
      );
      // Part 66b: foreign keys are ENFORCED (checked here at every start, a pragma read); the FULL check of every row (~37 k rows
      // read at production size, on every start) runs once per deploy and on demand instead (web-cost66b-schema.ts, business.ts).
      ensure(
        this.get<{ foreign_keys: number }>('PRAGMA foreign_keys')?.foreign_keys === 1,
        'WEB_CLOUD_FOREIGN_KEYS_INVALID',
      );
    });
    registerWebRuntime(this);
  }

  webIpKeyFingerprint() {
    ensure(this.keys, 'WEB_CLOUD_KEYS_REQUIRED');
    return createHash('sha256').update(this.keys.ipKey).digest('hex');
  }
  webReceiptDigest(kind: 'receipt' | 'usage', json: string) {
    ensure(this.keys, 'WEB_CLOUD_KEYS_REQUIRED');
    return createHmac('sha256', this.keys.requestKey).update(`web-attempt-${kind}\0`).update(json).digest('hex');
  }
  webPrivateAudioFiles(): never {
    throw new Error('WEB_CLOUD_LOCAL_FILES_FORBIDDEN');
  }
  requireInviteTest() {
    this.requireProviderRuntime();
  }
  requireProviderRuntime() {
    ensure(
      (this.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1) >= 113 &&
        !!this.get("SELECT 1 FROM sqlite_master WHERE name='web_provider_attempts'"),
      'WEB_PROVIDER_RUNTIME_NOT_AUTHORIZED',
    );
  }
  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    ensure(!this.closed, 'STORE_CLOSED');
    // workerd forbids PRAGMA user_version. Expose the existing business read contract
    // from the hash-verified migration ledger; never pretend this is an in-memory Node DB.
    if (sql === 'PRAGMA user_version' && params.length === 0)
      return this.all<T>('SELECT max(version) AS user_version FROM cf_web_migrations');
    const schema = this.fromSchema<T>(sql, params);
    if (schema) return schema;
    if (DDL.test(sql)) {
      this.schemaNames = null;
      this.ddlRan = true;
    }
    const bindings = params.map((value) => {
      if (typeof value === 'bigint') {
        ensure(
          value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER),
          'SQL_INTEGER_OUT_OF_RANGE',
        );
        return Number(value);
      }
      if (typeof value === 'number')
        ensure(
          Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)),
          'SQL_INTEGER_OUT_OF_RANGE',
        );
      return value;
    });
    return this.storage.sql
      .exec(sql, ...bindings)
      .toArray()
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, value]) => {
            if (typeof value === 'number')
              ensure(
                Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)),
                'SQL_INTEGER_OUT_OF_RANGE',
              );
            return [key, value instanceof ArrayBuffer ? Buffer.from(value) : value];
          }),
        ),
      ) as T[];
  }
  /** The schema questions answered from the in-memory copy (see EXISTS, SQL_OF, SQL_IN, FAMILY); undefined = ask SQLite. */
  private fromSchema<T>(sql: string, params: SQLInputValue[]): T[] | undefined {
    if (!sql.includes('sqlite_master')) return undefined;
    const text = sql.replace(/\s+/g, ' ').trim();
    const strings = params.every((value) => typeof value === 'string') ? (params as string[]) : null;
    const schema = () =>
      (this.schemaNames ??= new Map(
        this.storage.sql
          .exec('SELECT type,name,sql FROM sqlite_master')
          .toArray()
          .map((row) => [String(row.name), { type: String(row.type), sql: row.sql === null ? null : String(row.sql) }]),
      ));
    const exists = EXISTS.exec(sql);
    if (exists && (exists[2] === undefined ? params.length === 1 && strings : params.length === 0)) {
      const entry = schema().get(exists[2] ?? strings![0]!);
      return (entry !== undefined && (exists[1] === undefined || entry.type === exists[1]) ? [{ 1: 1 }] : []) as T[];
    }
    const of = SQL_OF.exec(text);
    if (of && strings && params.length === (of[2] ? 1 : 0) + (of[3] === undefined ? 1 : 0)) {
      const type = of[1] ?? (of[2] ? strings[0] : undefined);
      const entry = schema().get(of[3] ?? strings[strings.length - 1]!);
      return (entry !== undefined && (type === undefined || entry.type === type) ? [{ sql: entry.sql }] : []) as T[];
    }
    const list = SQL_IN.exec(text);
    if (list && strings) {
      const items = list[1]!.split(',');
      if (items.filter((item) => item === '?').length !== params.length) return undefined;
      let next = 0;
      const names = new Set(items.map((item) => (item === '?' ? strings[next++]! : item.slice(1, -1))));
      return [...names].flatMap((name) => {
        const entry = schema().get(name);
        return entry ? [{ name, sql: entry.sql }] : [];
      }) as T[];
    }
    const family = FAMILY.exec(text);
    if (family && params.length === 0)
      return [...schema().keys()]
        .filter((name) => name.startsWith(family[1]!) && !(family[2] && name.startsWith('sqlite_')))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map((name) => ({ name })) as T[];
    // A family's object count: `type='T' AND name GLOB 'p*' [AND name<>'x']`, one clause or several joined by OR.
    if (COUNT.test(text) && params.length === 0) {
      const clauses = [...text.matchAll(new RegExp(COUNT_CLAUSE, 'g'))].map((m) => ({
        type: m[1]!,
        prefix: m[2]!,
        not: m[3],
      }));
      let n = 0;
      for (const [name, entry] of schema())
        if (clauses.some((c) => entry.type === c.type && name.startsWith(c.prefix) && name !== c.not)) n++;
      return [{ n }] as T[];
    }
    return undefined;
  }
  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.all<T>(sql, ...params)[0];
  }
  /**
   * Part 66: how many statements changed rows (the scheduler's own lease row excluded). The alarm compares it before and after a
   * pump: a pump that changed nothing made no progress (see CloudQueueAlarm). Only a count: no statement or value is kept.
   */
  writes = 0;
  run(sql: string, ...params: SQLInputValue[]) {
    const result = this.transaction(() => {
      this.all(sql, ...params);
      return this.get<{ changes: number; lastInsertRowid: number }>(
        'SELECT changes() AS changes,last_insert_rowid() AS lastInsertRowid',
      )!;
    });
    if (result.changes > 0 && !SCHEDULER_ROW.test(sql)) this.writes++;
    return result;
  }
  transaction<T>(work: () => T): T {
    ensure(!this.closed, 'STORE_CLOSED');
    ensure(Object.prototype.toString.call(work) !== '[object AsyncFunction]', 'ASYNC_TRANSACTION_FORBIDDEN');
    return this.storage.transactionSync(() => {
      let result: T;
      const writes = this.writes,
        ddl = this.ddlRan;
      this.ddlRan = false;
      try {
        result = work();
      } catch (error) {
        // Rolled back: nothing it wrote counts as progress.
        this.writes = writes;
        // A rolled-back transaction that ran DDL may have undone it: read the schema again next time (Part 66). Only then: a
        // refused write (a constraint, a failed check) leaves the schema as it was, and re-reading it costs every schema row.
        if (this.ddlRan) this.schemaNames = null;
        this.ddlRan ||= ddl;
        throw error;
      }
      this.ddlRan ||= ddl;
      ensure(
        !(result !== null && (typeof result === 'object' || typeof result === 'function') && 'then' in result),
        'ASYNC_TRANSACTION_FORBIDDEN',
      );
      return result;
    });
  }
  close() {
    this.closed = true;
  }
}

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import {
  BYOK_DEFAULT_VOICE_DAILY_CAP,
  BYOK_KEY_SHAPE,
  BYOK_MAX_KEYS_PER_PLAYER,
  BYOK_MODELS_MAX,
  isChatModelId,
  isByokReason,
  reasonOfCode,
  type ByokKeyView,
  type ByokReason,
  type ByokSaveResult,
  type ByokState,
} from '../../../packages/contracts/byok.ts';
import {
  byokProvider,
  byokProviders,
  checkModelFor,
  type AdapterModels,
} from '../../../packages/contracts/provider-registry.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { webByokInstalled } from './web-byok-schema.ts';

/** HKDF info for the key that seals players' API keys: a label of its own, so it can never open an invite code or anything else. */
export const BYOK_SEAL_LABEL = 'byok-key-v1';
export const byokSealKey = (sealKey: Buffer) =>
  Buffer.from(hkdfSync('sha256', sealKey, Buffer.alloc(0), BYOK_SEAL_LABEL, 32));

/** What one call to the provider says about a key: the chat models it can use, or a failure CODE (never a message with text). */
export type ByokProbeResult = { ok: true; models: string[] } | { ok: false; code: string };
export type ByokProbe = (job: { provider: string; key: string; checkModel: string }) => Promise<ByokProbeResult>;

export interface ByokOptions {
  /** BYOK_ENABLED. Off: the feature does not exist for any player. */
  enabled: boolean;
  /** BYOK_VOICE_DAILY_CAP: voice replies per BYOK player per day (resets 00:00 UTC+8). */
  voiceDailyCap?: number;
  /** BYOK_CHECK_MODELS, parsed: the check (review) model per provider. */
  checkModels?: Readonly<Record<string, string>>;
  /** The generation call that tests a key and lists its models. Absent: a key cannot be saved. */
  probe?: ByokProbe;
  /**
   * Part 64: the model ids the generation Worker is configured with for the adapter providers (Claude, GPT). Read at the time of
   * use, so a new value shows without a restart. An adapter provider with no entry is not offered.
   */
  adapterModels?: () => AdapterModels;
}

type Reader = Pick<BusinessStore, 'get' | 'all'>;
const hex = (bytes: Buffer) => bytes.toString('hex');
/** The player's day for the voice cap: the UTC+8 calendar date. */
export const byokDay = (now: number) => new Date(now + BYOK_DAY_OFFSET_MS).toISOString().slice(0, 10);
/** The administrator's counts use the same day. */
const BYOK_DAY_OFFSET_MS = 8 * 3_600_000;

interface KeyRow {
  id: string;
  principal_id: string;
  world_id: string;
  provider: string;
  sealed: Uint8Array;
  last4: string;
  status: 'ok' | 'bad';
  reason: string | null;
  models_json: string;
  models_at: number;
  created_at: number;
}
export interface ByokPrincipal {
  principalId: string;
  worldId: string;
}

/**
 * Part 63: the business object's BYOK writer. The ONLY code that reads or writes the web_byok_* tables, and the only place a key
 * is ever opened. A key is opened for ONE call, in memory, and handed to the generation call; it is never returned to a player,
 * logged, put in an error, an export, an admin answer, telemetry or a receipt.
 */
export class WebByok {
  private readonly store: BusinessStore;
  private readonly clock: Clock;
  private readonly aes: Buffer;
  private readonly requestKey: Buffer;
  private readonly options: ByokOptions;
  constructor(store: BusinessStore, clock: Clock, sealKey: Buffer, options: ByokOptions) {
    ensure(sealKey.length === 32, 'WEB_BYOK_KEY_REQUIRED');
    this.store = store;
    this.clock = clock;
    this.aes = byokSealKey(sealKey);
    this.requestKey = Buffer.from(hkdfSync('sha256', sealKey, Buffer.alloc(0), 'byok-request-v1', 32));
    this.options = options;
  }
  /** The feature exists for players: on, with its tables. */
  get on() {
    return this.options.enabled && webByokInstalled(this.store);
  }
  get voiceCap() {
    const cap = this.options.voiceDailyCap;
    return Number.isSafeInteger(cap) && cap! >= 0 ? cap! : BYOK_DEFAULT_VOICE_DAILY_CAP;
  }
  private now() {
    return this.clock.now();
  }

  // ---- sealing ----
  private seal(keyId: string, provider: string, key: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.aes, nonce);
    cipher.setAAD(Buffer.from(`${BYOK_SEAL_LABEL}\0${keyId}\0${provider}`));
    const body = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, body, cipher.getAuthTag()]);
  }
  private unseal(row: Pick<KeyRow, 'id' | 'provider' | 'sealed'>): string {
    const raw = Buffer.from(row.sealed);
    ensure(raw.length >= 12 + 16, 'BYOK_KEY_UNREADABLE');
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.aes, raw.subarray(0, 12));
      decipher.setAAD(Buffer.from(`${BYOK_SEAL_LABEL}\0${row.id}\0${row.provider}`));
      decipher.setAuthTag(raw.subarray(raw.length - 16));
      return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]).toString('utf8');
    } catch {
      // Tampered, moved to another row, or sealed under another SEAL_KEY: unreadable, and the error names nothing.
      throw new DomainError('BYOK_KEY_UNREADABLE');
    }
  }
  private requestHash(provider: string, key: string) {
    return createHmac('sha256', this.requestKey).update(`${provider}\0${key}`).digest('hex');
  }

  // ---- reads (scoped to the caller's own principal and world) ----
  private rows(p: ByokPrincipal) {
    return this.store.all<KeyRow>(
      'SELECT * FROM web_byok_keys WHERE principal_id=? AND world_id=? ORDER BY created_at,id',
      p.principalId,
      p.worldId,
    );
  }
  private row(p: ByokPrincipal, keyId: unknown) {
    ensure(typeof keyId === 'string' && /^[0-9a-f]{32}$/.test(keyId), 'NOT_FOUND');
    const row = this.store.get<KeyRow>(
      'SELECT * FROM web_byok_keys WHERE id=? AND principal_id=? AND world_id=?',
      keyId,
      p.principalId,
      p.worldId,
    );
    ensure(row, 'NOT_FOUND');
    return row;
  }
  private modelsOf(row: Pick<KeyRow, 'models_json'>): string[] {
    try {
      const list = JSON.parse(row.models_json) as unknown;
      return Array.isArray(list) ? list.filter((m): m is string => typeof m === 'string') : [];
    } catch {
      return [];
    }
  }
  private view(row: KeyRow, selected: string | null): ByokKeyView {
    const entry = byokProvider(row.provider);
    return {
      id: row.id,
      provider: row.provider,
      label: entry?.label ?? row.provider,
      mark: entry?.mark ?? '··',
      last4: row.last4,
      status: row.status,
      reason: isByokReason(row.reason) ? row.reason : null,
      models: this.modelsOf(row),
      selected,
    };
  }
  /** Whether the principal may use BYOK at all: a signed-up player (has a login), never a plain guest. */
  eligible(principalId: string) {
    return (
      this.on &&
      !!this.store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_player_logins'") &&
      !!this.store.get('SELECT 1 FROM web_player_logins WHERE principal_id=?', principalId)
    );
  }
  /** What the key screen and the picker show; null for a player BYOK is not for. */
  state(p: ByokPrincipal): ByokState | null {
    if (!this.eligible(p.principalId)) return null;
    const sel = this.store.get<{ key_id: string; model: string }>(
      'SELECT key_id,model FROM web_byok_selection WHERE principal_id=?',
      p.principalId,
    );
    const keys = this.rows(p).map((row) => this.view(row, sel && sel.key_id === row.id ? sel.model : null));
    return {
      providers: byokProviders()
        .filter((e) => e.wire === 'chat' || this.adapters()[e.id] !== undefined)
        .map((e) => ({
          id: e.id,
          label: e.label,
          mark: e.mark,
        })),
      keys,
      current: sel && keys.some((k) => k.id === sel.key_id) ? { keyId: sel.key_id, model: sel.model } : null,
    };
  }

  // ---- writes ----
  private count(day: string, name: 'cap_hit' | 'saved' | 'removed' | 'failed_test') {
    this.store.run(
      `INSERT INTO web_byok_counts(day,name,n) VALUES (?,?,1) ON CONFLICT(day,name) DO UPDATE SET n=n+1`,
      day,
      name,
    );
  }
  private chatModels(models: readonly unknown[]) {
    const out: string[] = [];
    for (const m of models) {
      if (typeof m === 'string' && isChatModelId(m) && !out.includes(m)) out.push(m);
      if (out.length >= BYOK_MODELS_MAX) break;
    }
    return out;
  }
  private adapters(): AdapterModels {
    try {
      return this.options.adapterModels?.() ?? {};
    } catch {
      return {};
    }
  }
  private async test(provider: string, key: string): Promise<ByokProbeResult> {
    const probe = this.options.probe;
    const checkModel = checkModelFor(provider, this.options.checkModels, this.adapters());
    if (!probe || !checkModel) return { ok: false, code: 'BYOK_PROBE_UNAVAILABLE' };
    try {
      const result = await probe({ provider, key, checkModel });
      if (result.ok) {
        // An adapter provider's models are the configured ids, never a list read from the key.
        const configured = byokProvider(provider)?.wire === 'adapter' ? this.adapters()[provider] : undefined;
        return {
          ok: true,
          models: this.chatModels(configured ? [configured.fast, configured.strong, configured.review] : result.models),
        };
      }
      return {
        ok: false,
        code: typeof result.code === 'string' ? result.code.slice(0, 64) : 'BYOK_PROBE_FAILED',
      };
    } catch {
      // Nothing from the thrown value is kept: it could carry the request.
      return { ok: false, code: 'BYOK_PROBE_FAILED' };
    }
  }

  /** The test call on save: the smallest request. A key that fails is NOT saved. Idempotent per request id. */
  async save(
    p: ByokPrincipal,
    input: { requestId: unknown; provider: unknown; key: unknown },
  ): Promise<ByokSaveResult> {
    ensure(this.eligible(p.principalId), 'NOT_FOUND');
    ensure(typeof input.requestId === 'string' && /^[A-Za-z0-9_.-]{8,128}$/.test(input.requestId), 'INVALID_REQUEST');
    const entry = byokProvider(input.provider);
    ensure(entry, 'BYOK_PROVIDER_UNKNOWN');
    ensure(typeof input.key === 'string' && BYOK_KEY_SHAPE.test(input.key), 'BYOK_KEY_INVALID');
    const key = input.key;
    const hash = this.requestHash(entry.id, key);
    const prior = this.store.get<{
      request_hash: string;
      key_id: string | null;
    }>(
      'SELECT request_hash,key_id FROM web_byok_requests WHERE principal_id=? AND request_id=?',
      p.principalId,
      input.requestId,
    );
    if (prior) {
      ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
      const row = prior.key_id
        ? this.store.get<KeyRow>(
            'SELECT * FROM web_byok_keys WHERE id=? AND principal_id=?',
            prior.key_id,
            p.principalId,
          )
        : undefined;
      if (row) return { ok: true, key: this.view(row, null) };
      // The key it saved was deleted since: a repeat of the same request does not bring it back.
      throw new DomainError('IDEMPOTENCY_CONFLICT');
    }
    ensure(this.rows(p).length < BYOK_MAX_KEYS_PER_PLAYER, 'BYOK_KEY_LIMIT');
    const result = await this.test(entry.id, key);
    const now = this.now();
    if (!result.ok) {
      this.store.transaction(() => this.count(byokDay(now), 'failed_test'));
      return { ok: false, reason: reasonOfCode(result.code) ?? 'unusable' };
    }
    if (result.models.length === 0) return { ok: false, reason: 'no_models' };
    return this.store.transaction(() => {
      // The same request answered while the test call was running.
      const raced = this.store.get<{
        request_hash: string;
        key_id: string | null;
      }>(
        'SELECT request_hash,key_id FROM web_byok_requests WHERE principal_id=? AND request_id=?',
        p.principalId,
        input.requestId as string,
      );
      ensure(!raced, 'IDEMPOTENCY_CONFLICT');
      ensure(this.rows(p).length < BYOK_MAX_KEYS_PER_PLAYER, 'BYOK_KEY_LIMIT');
      // The account may have been deleted while the test call ran: nothing is saved for a player that is gone.
      ensure(
        this.store.get('SELECT 1 FROM web_principals WHERE id=? AND world_id=?', p.principalId, p.worldId),
        'NOT_FOUND',
      );
      const id = hex(randomBytes(16));
      this.store.run(
        `INSERT INTO web_byok_keys(id,principal_id,world_id,provider,sealed,last4,status,reason,models_json,models_at,created_at)
        VALUES (?,?,?,?,?,?,'ok',NULL,?,?,?)`,
        id,
        p.principalId,
        p.worldId,
        entry.id,
        this.seal(id, entry.id, key),
        key.slice(-4),
        JSON.stringify(result.models),
        now,
        now,
      );
      this.store.run(
        'INSERT INTO web_byok_requests(principal_id,request_id,request_hash,key_id,created_at) VALUES (?,?,?,?,?)',
        p.principalId,
        input.requestId as string,
        hash,
        id,
        now,
      );
      this.count(byokDay(now), 'saved');
      return { ok: true as const, key: this.view(this.row(p, id), null) };
    });
  }

  /** 刷新 / 重新检测: test the saved key again; the model list and the state follow the answer. */
  async recheck(p: ByokPrincipal, keyId: unknown): Promise<ByokSaveResult> {
    ensure(this.eligible(p.principalId), 'NOT_FOUND');
    const row = this.row(p, keyId);
    const key = this.unseal(row);
    const result = await this.test(row.provider, key);
    return this.store.transaction(() => {
      const current = this.row(p, row.id);
      if (!result.ok) {
        const reason = reasonOfCode(result.code) ?? 'unreachable';
        this.store.run("UPDATE web_byok_keys SET status='bad',reason=? WHERE id=?", reason, current.id);
        return { ok: false as const, reason };
      }
      if (result.models.length === 0) return { ok: false as const, reason: 'no_models' as const };
      this.store.run(
        "UPDATE web_byok_keys SET status='ok',reason=NULL,models_json=?,models_at=? WHERE id=?",
        JSON.stringify(result.models),
        this.now(),
        current.id,
      );
      const sel = this.store.get<{ model: string }>(
        'SELECT model FROM web_byok_selection WHERE principal_id=? AND key_id=?',
        p.principalId,
        current.id,
      );
      // A model the provider no longer lists for this key can no longer be the brain.
      if (sel && !result.models.includes(sel.model))
        this.store.run('DELETE FROM web_byok_selection WHERE principal_id=?', p.principalId);
      const after = this.row(p, current.id);
      const kept = this.store.get<{ model: string }>(
        'SELECT model FROM web_byok_selection WHERE principal_id=? AND key_id=?',
        p.principalId,
        current.id,
      );
      return { ok: true as const, key: this.view(after, kept?.model ?? null) };
    });
  }

  /** Hard delete of the sealed value, at once. The selection that pointed at it goes too. */
  remove(p: ByokPrincipal, keyId: unknown) {
    ensure(this.eligible(p.principalId), 'NOT_FOUND');
    return this.store.transaction(() => {
      const row = this.row(p, keyId);
      this.store.run('DELETE FROM web_byok_selection WHERE principal_id=? AND key_id=?', p.principalId, row.id);
      this.store.run('DELETE FROM web_byok_requests WHERE principal_id=? AND key_id=?', p.principalId, row.id);
      this.store.run('DELETE FROM web_byok_keys WHERE id=?', row.id);
      this.count(byokDay(this.now()), 'removed');
      return { removed: true as const };
    });
  }

  /** Choose the key and model replies are written with. Only a model the provider listed for THIS key. */
  select(p: ByokPrincipal, input: { keyId: unknown; model: unknown }) {
    ensure(this.eligible(p.principalId), 'NOT_FOUND');
    return this.store.transaction(() => {
      const row = this.row(p, input.keyId);
      ensure(typeof input.model === 'string' && this.modelsOf(row).includes(input.model), 'BYOK_MODEL_UNKNOWN');
      this.store.run(
        `INSERT INTO web_byok_selection(principal_id,key_id,model,updated_at) VALUES (?,?,?,?)
        ON CONFLICT(principal_id) DO UPDATE SET key_id=excluded.key_id,model=excluded.model,updated_at=excluded.updated_at`,
        p.principalId,
        row.id,
        input.model,
        this.now(),
      );
      return this.state(p);
    });
  }
  /** The player chose one of the normal models: replies are written by it again. */
  clearSelection(principalId: string) {
    if (!webByokInstalled(this.store)) return;
    this.store.run('DELETE FROM web_byok_selection WHERE principal_id=?', principalId);
  }

  // ---- the reply path ----
  /**
   * At admission, in the admission transaction: freeze the player's key and model into the operation. Returns null when the player's
   * replies are written by a normal model (no selection, a key that is gone, a model the key no longer lists).
   */
  peek(principalId: string, worldId: string) {
    if (!this.eligible(principalId)) return null;
    const sel = this.store.get<{ key_id: string; model: string }>(
      'SELECT key_id,model FROM web_byok_selection WHERE principal_id=?',
      principalId,
    );
    if (!sel) return null;
    const row = this.store.get<KeyRow>(
      'SELECT * FROM web_byok_keys WHERE id=? AND principal_id=? AND world_id=?',
      sel.key_id,
      principalId,
      worldId,
    );
    const check = row ? checkModelFor(row.provider, this.options.checkModels, this.adapters()) : undefined;
    if (!row || !check || !this.modelsOf(row).includes(sel.model)) return null;
    return {
      keyId: row.id,
      provider: row.provider,
      model: sel.model,
      checkModel: check,
    };
  }
  /** At admission, in the admission transaction: freeze what `peek` found into the reply. */
  freezeForOperation(operationId: string, principalId: string, worldId: string, conversationId: string) {
    const pick = this.peek(principalId, worldId);
    if (!pick) return null;
    this.store.run(
      `INSERT INTO web_byok_operations(operation_id,world_id,conversation_id,key_id,provider,model,check_model,created_at)
      VALUES (?,?,?,?,?,?,?,?)`,
      operationId,
      worldId,
      conversationId,
      pick.keyId,
      pick.provider,
      pick.model,
      pick.checkModel,
      this.now(),
    );
    return {
      provider: pick.provider,
      model: pick.model,
      checkModel: pick.checkModel,
    };
  }
  /** Is this reply written on a player's key. */
  isByok(operationId: string) {
    return (
      webByokInstalled(this.store) &&
      !!this.store.get('SELECT 1 FROM web_byok_operations WHERE operation_id=?', operationId)
    );
  }
  /** Provider, model and check model of a frozen BYOK reply (no key). */
  routeOf(operationId: string) {
    if (!webByokInstalled(this.store)) return undefined;
    return this.store.get<{
      provider: string;
      model: string;
      check_model: string;
    }>('SELECT provider,model,check_model FROM web_byok_operations WHERE operation_id=?', operationId);
  }
  /**
   * Open the key of a frozen reply for ONE call. The plain text lives in the returned object only: the caller passes it to the
   * generation call and drops it. A key that was deleted since admission is BYOK_KEY_GONE: the reply fails, it never falls back.
   */
  openForOperation(operationId: string) {
    const op = this.store.get<{ key_id: string; provider: string }>(
      'SELECT key_id,provider FROM web_byok_operations WHERE operation_id=?',
      operationId,
    );
    ensure(op, 'BYOK_KEY_GONE');
    const row = this.store.get<KeyRow>('SELECT * FROM web_byok_keys WHERE id=?', op.key_id);
    ensure(row && row.provider === op.provider, 'BYOK_KEY_GONE');
    return { provider: row.provider, key: this.unseal(row) };
  }
  /** After a reply's call: a code that says something about the KEY marks it 不可用; a clean success marks it 可用. */
  noteOutcome(operationId: string, outcome: { code: string } | { ok: true }) {
    const op = this.store.get<{ key_id: string }>(
      'SELECT key_id FROM web_byok_operations WHERE operation_id=?',
      operationId,
    );
    if (!op) return;
    if ('ok' in outcome) {
      this.store.run("UPDATE web_byok_keys SET status='ok',reason=NULL WHERE id=? AND status='bad'", op.key_id);
      return;
    }
    const reason: ByokReason | null = reasonOfCode(outcome.code);
    if (reason) this.store.run("UPDATE web_byok_keys SET status='bad',reason=? WHERE id=?", reason, op.key_id);
  }

  // ---- voice cap ----
  /**
   * Decide, once per reply and at the moment its text is ready, whether this reply may carry voice: fewer than the cap voiced
   * BYOK replies today (UTC+8 day). Allowed counts one. Past the cap the reply is text only; the cap hit is counted for the
   * administrator. Idempotent.
   */
  decideVoice(operationId: string, principalId: string): boolean {
    const op = this.store.get<{ voice_decided: number; voice_allowed: number }>(
      'SELECT voice_decided,voice_allowed FROM web_byok_operations WHERE operation_id=?',
      operationId,
    );
    ensure(op, 'NOT_FOUND');
    if (op.voice_decided === 1) return op.voice_allowed === 1;
    return this.store.transaction(() => {
      const day = byokDay(this.now());
      // Only today's count matters: older days are dropped as a player's replies come in.
      this.store.run('DELETE FROM web_byok_voice_days WHERE principal_id=? AND day<?', principalId, day);
      const used =
        this.store.get<{ n: number }>(
          'SELECT n FROM web_byok_voice_days WHERE principal_id=? AND day=?',
          principalId,
          day,
        )?.n ?? 0;
      const allowed = used < this.voiceCap;
      if (allowed)
        this.store.run(
          `INSERT INTO web_byok_voice_days(principal_id,day,n) VALUES (?,?,1) ON CONFLICT(principal_id,day) DO UPDATE SET n=n+1`,
          principalId,
          day,
        );
      else this.count(day, 'cap_hit');
      this.store.run(
        'UPDATE web_byok_operations SET voice_decided=1,voice_allowed=? WHERE operation_id=?',
        allowed ? 1 : 0,
        operationId,
      );
      return allowed;
    });
  }

  // ---- retention ----
  /** A world goes (account deletion, a purge): everything of its players' keys, with it. Runs inside the caller's transaction. */
  purgeWorld(worldId: string) {
    if (!webByokInstalled(this.store)) return;
    purgeByokWorld(this.store, worldId);
  }

  // ---- administrator: counts only ----
  adminCounts(now: number, days = 14) {
    if (!webByokInstalled(this.store)) return null;
    return byokAdminCounts(this.store, now, this.voiceCap, days);
  }
}

/** Free functions so the retention paths (which hold a store, not the object) can purge without the sealing key. */
export function purgeByokWorld(store: Pick<BusinessStore, 'get' | 'run'>, worldId: string) {
  if (!webByokInstalled(store)) return;
  const principals = 'SELECT id FROM web_principals WHERE world_id=?';
  store.run(`DELETE FROM web_byok_selection WHERE principal_id IN (${principals})`, worldId);
  store.run(`DELETE FROM web_byok_requests WHERE principal_id IN (${principals})`, worldId);
  store.run(`DELETE FROM web_byok_voice_days WHERE principal_id IN (${principals})`, worldId);
  store.run('DELETE FROM web_byok_operations WHERE world_id=?', worldId);
  store.run('DELETE FROM web_byok_keys WHERE world_id=?', worldId);
}
export function purgeByokOperations(
  store: Pick<BusinessStore, 'get' | 'run'>,
  worldId: string,
  conversationId: string,
) {
  if (!webByokInstalled(store)) return;
  store.run('DELETE FROM web_byok_operations WHERE world_id=? AND conversation_id=?', worldId, conversationId);
}
/** Rows still holding a world's BYOK data (the audits assert zero after a purge). */
export function byokResidue(store: Pick<BusinessStore, 'get'>, worldId: string) {
  if (!webByokInstalled(store)) return 0;
  const principals = 'SELECT id FROM web_principals WHERE world_id=?';
  return store.get<{ n: number }>(
    `SELECT (SELECT count(*) FROM web_byok_keys WHERE world_id=?)+
    (SELECT count(*) FROM web_byok_selection WHERE principal_id IN (${principals}))+
    (SELECT count(*) FROM web_byok_requests WHERE principal_id IN (${principals}))+
    (SELECT count(*) FROM web_byok_voice_days WHERE principal_id IN (${principals}))+
    (SELECT count(*) FROM web_byok_operations WHERE world_id=?) n`,
    worldId,
    worldId,
    worldId,
    worldId,
    worldId,
  )!.n;
}

export interface ByokAdminCounts {
  /** Distinct players holding at least one key, per provider. */
  playersByProvider: { provider: string; label: string; players: number }[];
  /** Replies that went text-only because the player's daily voice cap was reached, per day (UTC+8), newest first. */
  capHits: { day: string; n: number }[];
  voiceDailyCap: number;
}
export function byokAdminCounts(store: Reader, now: number, voiceDailyCap: number, days = 14): ByokAdminCounts {
  const from = byokDay(now - (days - 1) * 86_400_000);
  const players = new Map(
    store
      .all<{
        provider: string;
        n: number;
      }>('SELECT provider,count(DISTINCT principal_id) n FROM web_byok_keys GROUP BY provider')
      .map((row) => [row.provider, row.n]),
  );
  return {
    playersByProvider: byokProviders().map((e) => ({
      provider: e.id,
      label: e.label,
      players: players.get(e.id) ?? 0,
    })),
    capHits: store
      .all<{
        day: string;
        n: number;
      }>("SELECT day,n FROM web_byok_counts WHERE name='cap_hit' AND day>=? ORDER BY day DESC", from)
      .map((row) => ({ day: row.day, n: row.n })),
    voiceDailyCap,
  };
}

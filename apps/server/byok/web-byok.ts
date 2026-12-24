import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import {
  BYOK_KEY_SHAPE,
  BYOK_MAX_KEYS_PER_PLAYER,
  isByokReason,
  reasonOfCode,
  type ByokKeyView,
  type ByokModelsResult,
  type ByokReason,
  type ByokSaveResult,
  type ByokState,
} from '../../../packages/contracts/byok.ts';
import { byokProvider, byokProviders, type ByokModel } from '../../../packages/contracts/provider-registry.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { webByokInstalled } from './web-byok-schema.ts';

/** HKDF info for the key that seals players' API keys: a label of its own, so it can never open an invite code or anything else. */
export const BYOK_SEAL_LABEL = 'byok-key-v1';
export const byokSealKey = (sealKey: Buffer) =>
  Buffer.from(hkdfSync('sha256', sealKey, Buffer.alloc(0), BYOK_SEAL_LABEL, 32));

/** What one call to the provider says about a key: the chat models it can use, or a failure CODE (never a message with text). */
export type ByokListResult = { ok: true; models: ByokModel[] } | { ok: false; code: string };
export type ByokLister = (job: { provider: string; key: string }) => Promise<ByokListResult>;

export interface ByokOptions {
  /** BYOK_ENABLED. Off: the feature does not exist for any player. */
  enabled: boolean;
  /** The generation call that lists the models of a key (and so tests it). Absent: a key cannot be saved. */
  list?: ByokLister;
}

type Reader = Pick<BusinessStore, 'get' | 'all'>;
const hex = (bytes: Buffer) => bytes.toString('hex');
/** The day of the administrator's counts: the UTC+8 calendar date. */
export const byokDay = (now: number) => new Date(now + BYOK_DAY_OFFSET_MS).toISOString().slice(0, 10);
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
  created_at: number;
}
export interface ByokPrincipal {
  principalId: string;
  worldId: string;
}

/**
 * The business object's BYOK writer. The ONLY code that reads or writes the web_byok_* tables, and the only place a key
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
  private selectionOf(principalId: string) {
    return this.store.get<{ key_id: string; model: string; refused: number }>(
      `SELECT s.key_id key_id,s.model model,
        EXISTS(SELECT 1 FROM web_model_refusals r WHERE r.key_id=s.key_id AND r.model=s.model) refused
      FROM web_byok_selection s WHERE s.principal_id=?`,
      principalId,
    );
  }
  private view(row: KeyRow, sel?: { key_id: string; model: string; refused: number } | null): ByokKeyView {
    const entry = byokProvider(row.provider);
    const mine = sel && sel.key_id === row.id ? sel : null;
    return {
      id: row.id,
      provider: row.provider,
      label: entry?.label ?? row.provider,
      mark: entry?.mark ?? '··',
      last4: row.last4,
      status: row.status,
      reason: isByokReason(row.reason) ? row.reason : null,
      selected: mine ? mine.model : null,
      selectedRefused: mine ? mine.refused === 1 : false,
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
    const sel = this.selectionOf(p.principalId);
    const keys = this.rows(p).map((row) => this.view(row, sel));
    return {
      providers: byokProviders().map((e) => ({ id: e.id, label: e.label, mark: e.mark })),
      keys,
      current: sel && keys.some((k) => k.id === sel.key_id) ? { keyId: sel.key_id, model: sel.model } : null,
    };
  }

  // ---- writes ----
  private count(day: string, name: 'saved' | 'removed' | 'failed_test') {
    this.store.run(
      `INSERT INTO web_byok_counts(day,name,n) VALUES (?,?,1) ON CONFLICT(day,name) DO UPDATE SET n=n+1`,
      day,
      name,
    );
  }
  /**
   * Ask the provider for this key's models: the one call that both tests the key and lists what it can use. The answer is a list of
   * models or a failure CODE; nothing from a thrown value is kept (it could carry the request). The list is not stored.
   */
  private async list(provider: string, key: string): Promise<ByokListResult> {
    const lister = this.options.list;
    if (!lister) return { ok: false, code: 'BYOK_PROBE_UNAVAILABLE' };
    try {
      const result = await lister({ provider, key });
      if (result.ok) return { ok: true, models: result.models.filter((m) => !!m && typeof m.id === 'string') };
      return { ok: false, code: typeof result.code === 'string' ? result.code.slice(0, 64) : 'BYOK_PROBE_FAILED' };
    } catch {
      return { ok: false, code: 'BYOK_PROBE_FAILED' };
    }
  }

  /** The test on save: the provider lists the key's models. A key that fails is NOT saved. Idempotent per request id. */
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
    const result = await this.list(entry.id, key);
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
        VALUES (?,?,?,?,?,?,'ok',NULL,'[]',0,?)`,
        id,
        p.principalId,
        p.worldId,
        entry.id,
        this.seal(id, entry.id, key),
        key.slice(-4),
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
      return {
        ok: true as const,
        key: this.view(this.row(p, id), null),
        models: result.models.map((m) => ({ id: m.id, name: m.name })),
      };
    });
  }

  /**
   * The chat models of ONE key, read from the provider now (and so a re-test of the key: its state follows the answer). The list
   * is returned and forgotten; it is never stored.
   */
  async models(p: ByokPrincipal, keyId: unknown): Promise<ByokModelsResult> {
    ensure(this.eligible(p.principalId), 'NOT_FOUND');
    const row = this.row(p, keyId);
    const result = await this.list(row.provider, this.unseal(row));
    return this.store.transaction(() => {
      const current = this.row(p, row.id);
      if (!result.ok) {
        const reason = reasonOfCode(result.code) ?? 'unreachable';
        this.store.run("UPDATE web_byok_keys SET status='bad',reason=? WHERE id=?", reason, current.id);
        return { ok: false as const, reason: reason === 'model' ? ('unusable' as const) : reason };
      }
      this.store.run("UPDATE web_byok_keys SET status='ok',reason=NULL WHERE id=?", current.id);
      const sel = this.selectionOf(p.principalId);
      return {
        ok: true as const,
        models: result.models.map((m) => ({ id: m.id, name: m.name })),
        selected: sel && sel.key_id === current.id ? sel.model : null,
      };
    });
  }

  /** Hard delete of the sealed value, at once. The selection that pointed at it goes too. */
  remove(p: ByokPrincipal, keyId: unknown) {
    ensure(this.eligible(p.principalId), 'NOT_FOUND');
    return this.store.transaction(() => {
      const row = this.row(p, keyId);
      this.store.run('DELETE FROM web_byok_selection WHERE principal_id=? AND key_id=?', p.principalId, row.id);
      this.store.run('DELETE FROM web_model_refusals WHERE key_id=?', row.id);
      this.store.run('DELETE FROM web_byok_requests WHERE principal_id=? AND key_id=?', p.principalId, row.id);
      this.store.run('DELETE FROM web_byok_keys WHERE id=?', row.id);
      this.count(byokDay(this.now()), 'removed');
      return { removed: true as const };
    });
  }

  /** Choose the key and model replies are written with. Only a model the provider lists for THIS key right now. */
  async select(
    p: ByokPrincipal,
    input: { keyId: unknown; model: unknown },
  ): Promise<{ ok: true } | { ok: false; reason: ByokReason | 'unusable' }> {
    ensure(this.eligible(p.principalId), 'NOT_FOUND');
    const row = this.row(p, input.keyId);
    ensure(typeof input.model === 'string' && input.model.length <= 128, 'BYOK_MODEL_UNKNOWN');
    const model = input.model;
    const result = await this.list(row.provider, this.unseal(row));
    if (!result.ok) return { ok: false, reason: reasonOfCode(result.code) ?? 'unusable' };
    ensure(
      result.models.some((m) => m.id === model),
      'BYOK_MODEL_UNKNOWN',
    );
    return this.store.transaction(() => {
      const current = this.row(p, row.id);
      this.store.run(
        `INSERT INTO web_byok_selection(principal_id,key_id,model,updated_at) VALUES (?,?,?,?)
        ON CONFLICT(principal_id) DO UPDATE SET key_id=excluded.key_id,model=excluded.model,updated_at=excluded.updated_at`,
        p.principalId,
        current.id,
        model,
        this.now(),
      );
      this.store.run('DELETE FROM web_model_refusals WHERE key_id=?', current.id);
      return { ok: true as const };
    });
  }
  /** The player chose one of the normal models: replies are written by it again. */
  clearSelection(principalId: string) {
    if (!webByokInstalled(this.store)) return;
    this.store.run('DELETE FROM web_byok_selection WHERE principal_id=?', principalId);
  }

  // ---- the reply path ----
  /**
   * At admission, in the admission transaction: the player's key and model, or null when replies are written by a normal model
   * (no selection, or a key that is gone).
   */
  peek(principalId: string, worldId: string) {
    if (!this.eligible(principalId)) return null;
    const sel = this.selectionOf(principalId);
    if (!sel) return null;
    const row = this.store.get<KeyRow>(
      'SELECT * FROM web_byok_keys WHERE id=? AND principal_id=? AND world_id=?',
      sel.key_id,
      principalId,
      worldId,
    );
    return row ? { keyId: row.id, provider: row.provider, model: sel.model } : null;
  }
  /**
   * At admission, in the admission transaction: freeze what `peek` found into the reply, and whether its voice was paid for (a reply
   * the player has not the points to voice is made as text only).
   */
  freezeForOperation(
    operationId: string,
    principalId: string,
    worldId: string,
    conversationId: string,
    voiceAllowed: boolean,
  ) {
    const pick = this.peek(principalId, worldId);
    if (!pick) return null;
    this.store.run(
      `INSERT INTO web_byok_operations(operation_id,world_id,conversation_id,key_id,provider,model,check_model,voice_decided,voice_allowed,created_at)
      VALUES (?,?,?,?,?,?,?,1,?,?)`,
      operationId,
      worldId,
      conversationId,
      pick.keyId,
      pick.provider,
      pick.model,
      pick.model,
      voiceAllowed ? 1 : 0,
      this.now(),
    );
    return { provider: pick.provider, model: pick.model };
  }
  /**
   * A later speaker of a group turn is written on the key, model and voice decision frozen for the turn's first reply. Nothing is
   * frozen when that reply was not on a key.
   */
  copyForOperation(from: string, to: string) {
    if (!webByokInstalled(this.store)) return;
    this.store.run(
      `INSERT INTO web_byok_operations(operation_id,world_id,conversation_id,key_id,provider,model,check_model,voice_decided,voice_allowed,created_at)
      SELECT ?,world_id,conversation_id,key_id,provider,model,check_model,voice_decided,voice_allowed,? FROM web_byok_operations
      WHERE operation_id=?`,
      to,
      this.now(),
      from,
    );
  }
  /** Is this reply written on a player's key. */
  isByok(operationId: string) {
    return (
      webByokInstalled(this.store) &&
      !!this.store.get('SELECT 1 FROM web_byok_operations WHERE operation_id=?', operationId)
    );
  }
  /** May this reply carry voice (its voice points were taken, or it is not charged). */
  voiceAllowed(operationId: string): boolean {
    return (
      this.store.get<{ voice_allowed: number }>(
        'SELECT voice_allowed FROM web_byok_operations WHERE operation_id=?',
        operationId,
      )?.voice_allowed === 1
    );
  }
  /**
   * Open the key of a frozen reply for ONE call. The plain text lives in the returned object only: the caller passes it to the
   * generation call and drops it. A key that was deleted since admission is BYOK_KEY_GONE, and a model the provider rejected is
   * BYOK_MODEL_REJECTED: the reply fails without a call, it never falls back.
   */
  openForOperation(operationId: string) {
    const op = this.store.get<{ key_id: string; provider: string; model: string }>(
      'SELECT key_id,provider,model FROM web_byok_operations WHERE operation_id=?',
      operationId,
    );
    ensure(op, 'BYOK_KEY_GONE');
    const row = this.store.get<KeyRow>('SELECT * FROM web_byok_keys WHERE id=?', op.key_id);
    ensure(row && row.provider === op.provider, 'BYOK_KEY_GONE');
    ensure(
      !this.store.get('SELECT 1 FROM web_model_refusals WHERE key_id=? AND model=?', op.key_id, op.model),
      'BYOK_MODEL_REJECTED',
    );
    return { provider: row.provider, model: op.model, key: this.unseal(row) };
  }
  /**
   * After a reply's call: a code that says something about the KEY marks it 不可用; a model the provider rejected marks that choice
   * so no further request is sent to it; a clean success marks the key 可用.
   */
  noteOutcome(operationId: string, outcome: { code: string } | { ok: true }) {
    const op = this.store.get<{ key_id: string; model: string }>(
      'SELECT key_id,model FROM web_byok_operations WHERE operation_id=?',
      operationId,
    );
    if (!op) return;
    if ('ok' in outcome) {
      this.store.run("UPDATE web_byok_keys SET status='ok',reason=NULL WHERE id=? AND status='bad'", op.key_id);
      this.store.run('DELETE FROM web_model_refusals WHERE key_id=? AND model=?', op.key_id, op.model);
      return;
    }
    const reason: ByokReason | null = reasonOfCode(outcome.code);
    if (reason === 'model')
      this.store.run(
        'INSERT INTO web_model_refusals(key_id,model,created_at) VALUES (?,?,?) ON CONFLICT(key_id,model) DO NOTHING',
        op.key_id,
        op.model,
        this.now(),
      );
    else if (reason) this.store.run("UPDATE web_byok_keys SET status='bad',reason=? WHERE id=?", reason, op.key_id);
  }

  // ---- retention ----
  /** A world goes (account deletion, a purge): everything of its players' keys, with it. Runs inside the caller's transaction. */
  purgeWorld(worldId: string) {
    if (!webByokInstalled(this.store)) return;
    purgeByokWorld(this.store, worldId);
  }

  // ---- administrator: counts only ----
  adminCounts() {
    if (!webByokInstalled(this.store)) return null;
    return byokAdminCounts(this.store);
  }
}

/** Free functions so the retention paths (which hold a store, not the object) can purge without the sealing key. */
export function purgeByokWorld(store: Pick<BusinessStore, 'get' | 'run'>, worldId: string) {
  if (!webByokInstalled(store)) return;
  const principals = 'SELECT id FROM web_principals WHERE world_id=?';
  store.run('DELETE FROM web_model_refusals WHERE key_id IN (SELECT id FROM web_byok_keys WHERE world_id=?)', worldId);
  store.run(`DELETE FROM web_byok_voice_days WHERE principal_id IN (${principals})`, worldId);
  store.run(`DELETE FROM web_byok_selection WHERE principal_id IN (${principals})`, worldId);
  store.run(`DELETE FROM web_byok_requests WHERE principal_id IN (${principals})`, worldId);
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
    (SELECT count(*) FROM web_model_refusals WHERE key_id IN (SELECT id FROM web_byok_keys WHERE world_id=?))+
    (SELECT count(*) FROM web_byok_voice_days WHERE principal_id IN (${principals}))+
    (SELECT count(*) FROM web_byok_selection WHERE principal_id IN (${principals}))+
    (SELECT count(*) FROM web_byok_requests WHERE principal_id IN (${principals}))+
    (SELECT count(*) FROM web_byok_operations WHERE world_id=?) n`,
    worldId,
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
}
export function byokAdminCounts(store: Reader): ByokAdminCounts {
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
  };
}

import { createHash } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { CAST_LIMITS } from '../../../packages/contracts/web-cast.ts';
import {
  WORLDBG_HOW,
  WORLDBG_LIMITS,
  worldbgDay,
  worldbgTextOk,
  worldbgUntilTomorrow,
  type WorldbgHow,
  type WorldbgStatus,
} from '../../../packages/contracts/cocreation-worldbg.ts';
import { hasCastPermission } from '../../../packages/contracts/web-admin-permissions.ts';
import { RetryAfterError, ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import type { WebAccountAdmin } from '../admin/web-account-admin.ts';
import type { WebIdentity } from '../identity/web-identity.ts';
import { takeIpDaily } from '../admission/web-ip-daily.ts';
import { awardCocreationPoints } from '../admin/web-points-admin.ts';
import { castDigest, castTablesExist, latestPublication, readDraft, saveDraft } from '../cast/cast-store.ts';
import { COCREATION_LIMITS } from '../../../packages/contracts/cocreation-cards.ts';
import { readCocreationPoints } from './web-cocreation-points.ts';
import { WebCocreationRelations } from './web-cocreation-relations.ts';
import { identifier, requestIdOk, type Auth } from './web-cocreation.ts';
import { installCocreationWorldbg, worldbgTableExists } from './web-cocreation-worldbg-schema.ts';

const STATUSES: readonly string[] = ['new', 'processed', 'archived'];
const PAGE = 30;
const BULK_LIMIT = 100;
const likePattern = (query: string) => `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

type Row = {
  id: string;
  principal_id: string;
  body: string;
  created_at: number;
  status: WorldbgStatus;
  starred: number;
  admin_note: string | null;
  how: WorldbgHow | null;
  processed_at: number | null;
  adopted_at: number | null;
  adopt_paid: number;
  paid_points: number;
};
const sha = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

/**
 * Part 65: players suggest the world background; an administrator adopts a suggestion into the cast draft's 世界背景 and the author earns
 * the adoption points ONCE. Everyone with a session (guests too) may suggest, 3 a day per account (UTC+8), with the content rule and the
 * per-IP cap of the other co-creation notes. Nothing here calls a provider or reads the text with a model; a suggestion reaches a prompt
 * only after an administrator puts it into the draft and the owner publishes it through 版本. The business object is the only writer.
 */
export class WebCocreationWorldbg extends WebCocreationRelations {
  constructor(
    store: BusinessStore,
    clock: Clock,
    identity: Pick<WebIdentity, 'authorizeWrite'>,
    admin: WebAccountAdmin,
    pseudonymKey: Buffer,
    nextId: () => string,
  ) {
    super(store, clock, identity, admin, pseudonymKey, nextId);
    // Part 65's table (digest-checked; STOP WEB_COCREATION_WORLDBG_SCHEMA_MISMATCH). No numbered migration.
    installCocreationWorldbg(store);
  }

  private worldbgOn() {
    return worldbgTableExists(this.store);
  }
  private wbUsed(principalId: string, day: number) {
    return this.store.get<{ n: number }>(
      'SELECT count(*) n FROM web_cocreation_worldbg_items WHERE principal_id=? AND day_key=?',
      principalId,
      day,
    )!.n;
  }

  // ---- player ---------------------------------------------------------------------------------------------------

  /** The PUBLISHED world background (what the cast's latest publication says), and how many suggestions are left today. */
  worldbgState(token: string, csrf: string, origin: string) {
    const principal = this.identity.authorizeWrite(token, csrf, origin);
    const now = this.clock.now();
    const published = castTablesExist(this.store) ? (latestPublication(this.store)?.doc.world.background ?? '') : '';
    return {
      background: published.trim() === '' ? null : published,
      limit: WORLDBG_LIMITS.perDay,
      remaining: this.worldbgOn()
        ? Math.max(0, WORLDBG_LIMITS.perDay - this.wbUsed(principal.principalId, worldbgDay(now)))
        : 0,
      available: this.worldbgOn(),
    };
  }

  /**
   * One suggestion. Session, CSRF and Origin first; request-id idempotency (the same id with other text is refused); at most 3 per
   * principal per UTC+8 day; the per-IP daily cap of co-creation notes. Pays nothing: points come with an adoption.
   */
  submitWorldbg(
    token: string,
    csrf: string,
    origin: string,
    input: { requestId: unknown; text: unknown },
    ipHash?: string,
  ) {
    this.identity.authorizeWrite(token, csrf, origin);
    ensure(requestIdOk(input.requestId), 'INVALID_REQUEST');
    ensure(worldbgTextOk(input.text), 'WORLDBG_TEXT_INVALID');
    const requestId = input.requestId,
      text = input.text,
      hash = sha(['worldbg', text]);
    return this.store.transaction(() => {
      ensure(this.worldbgOn(), 'WORLDBG_UNAVAILABLE');
      const principal = this.identity.authorizeWrite(token, csrf, origin);
      const prior = this.store.get<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM web_cocreation_worldbg_items WHERE principal_id=? AND request_id=?',
        principal.principalId,
        requestId,
      );
      const now = this.clock.now();
      ensure(Number.isSafeInteger(now) && now >= 0, 'INVALID_TIME');
      const day = worldbgDay(now);
      if (prior) {
        ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
        return {
          submissionId: prior.id,
          duplicate: true,
          remaining: Math.max(0, WORLDBG_LIMITS.perDay - this.wbUsed(principal.principalId, day)),
        };
      }
      const used = this.wbUsed(principal.principalId, day);
      if (used >= WORLDBG_LIMITS.perDay) throw new RetryAfterError('WORLDBG_DAILY_LIMIT', worldbgUntilTomorrow(now));
      const utcDay = Math.floor(now / COCREATION_LIMITS.dayMs) * COCREATION_LIMITS.dayMs;
      if (
        ipHash !== undefined &&
        !takeIpDaily(this.store, 'cocreation-worldbg', ipHash, utcDay, COCREATION_LIMITS.notePerIpPerDay)
      )
        throw new RetryAfterError('COCREATION_IP_LIMIT', Math.max(1, utcDay + COCREATION_LIMITS.dayMs - now));
      const id = this.id();
      this.store.run(
        `INSERT INTO web_cocreation_worldbg_items(id,principal_id,request_id,request_hash,body,created_at,day_key) VALUES (?,?,?,?,?,?,?)`,
        id,
        principal.principalId,
        requestId,
        hash,
        text,
        now,
        day,
      );
      return { submissionId: id, duplicate: false, remaining: Math.max(0, WORLDBG_LIMITS.perDay - used - 1) };
    });
  }

  // ---- administrators -------------------------------------------------------------------------------------------

  private wbItem(id: unknown) {
    ensure(identifier(id), 'INVALID_REQUEST');
    ensure(this.worldbgOn(), 'COCREATION_UNAVAILABLE');
    const row = this.store.get<Row>('SELECT * FROM web_cocreation_worldbg_items WHERE id=?', id);
    ensure(row, 'NOT_FOUND');
    return row;
  }
  private wbSummary(row: Row) {
    return {
      id: row.id,
      createdAt: row.created_at,
      pseudonym: this.pseudonym(row.principal_id),
      length: [...row.body].length,
      firstLine: [...row.body].slice(0, 60).join(''),
      status: row.status,
      starred: row.starred === 1,
      hasNote: row.admin_note !== null && row.admin_note !== '',
      adopted: row.adopted_at !== null,
      how: row.how,
    };
  }

  worldbgList(
    auth: Auth,
    input: { status: unknown; starred: unknown; query: unknown; before: unknown },
  ) {
    this.actor(auth, 'cocreation.read');
    if (!this.worldbgOn()) return { items: [], next: null, newCount: 0 };
    ensure(
      input.status === null || (typeof input.status === 'string' && STATUSES.includes(input.status)),
      'INVALID_REQUEST',
    );
    ensure(input.starred === null || input.starred === true, 'INVALID_REQUEST');
    ensure(
      input.query === null ||
        (typeof input.query === 'string' && input.query.trim().length > 0 && [...input.query].length <= 100),
      'INVALID_REQUEST',
    );
    const before = input.before as { createdAt?: unknown; id?: unknown } | null;
    ensure(
      before === null ||
        (typeof before === 'object' && Number.isSafeInteger(before.createdAt) && identifier(before.id)),
      'INVALID_CURSOR',
    );
    const where: string[] = [],
      args: (string | number)[] = [];
    if (input.status !== null) {
      where.push('status=?');
      args.push(input.status as string);
    }
    if (input.starred === true) where.push('starred=1');
    if (input.query !== null) {
      const like = likePattern((input.query as string).trim());
      where.push("(body LIKE ? ESCAPE '\\' OR coalesce(admin_note,'') LIKE ? ESCAPE '\\')");
      args.push(like, like);
    }
    const key = input.status === 'processed' ? 'coalesce(processed_at,created_at)' : 'created_at';
    if (before !== null) {
      where.push(`(${key}<? OR (${key}=? AND id<?))`);
      args.push(before.createdAt as number, before.createdAt as number, before.id as string);
    }
    const rows = this.store.all<Row>(
      `SELECT * FROM web_cocreation_worldbg_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${key} DESC,id DESC LIMIT ${PAGE + 1}`,
      ...args,
    );
    const page = rows.slice(0, PAGE);
    return {
      items: page.map((row) => this.wbSummary(row)),
      next:
        rows.length > PAGE
          ? {
              createdAt:
                input.status === 'processed'
                  ? (page.at(-1)!.processed_at ?? page.at(-1)!.created_at)
                  : page.at(-1)!.created_at,
              id: page.at(-1)!.id,
            }
          : null,
      newCount: this.store.get<{ n: number }>("SELECT count(*) n FROM web_cocreation_worldbg_items WHERE status='new'")!
        .n,
    };
  }

  /** The suggestion in full and, when the administrator may read the cast, the cast DRAFT's 世界背景 it would be inserted into. */
  worldbgDetail(auth: Auth, id: unknown) {
    const actor = this.actor(auth, 'cocreation.read');
    const row = this.wbItem(id);
    const member = this.admin.session(auth.cookie).member;
    const mayRead = actor.role === 'owner' || hasCastPermission(member.permissions, 'cast.read');
    const draft = mayRead && castTablesExist(this.store) ? readDraft(this.store) : null;
    return {
      ...this.wbSummary(row),
      text: row.body,
      adminNote: row.admin_note,
      adoptedAt: row.adopted_at,
      processedAt: row.processed_at,
      paidPoints: row.paid_points,
      draft: draft ? { background: draft.doc.world.background, hash: castDigest(draft.doc.world.background) } : null,
    };
  }

  private wbSetRow(actorId: string, row: Row, status: WorldbgStatus) {
    const now = this.clock.now();
    this.store.run(
      `UPDATE web_cocreation_worldbg_items SET status=?,
        processed_by=CASE WHEN ?='processed' THEN ? WHEN ?='new' THEN NULL ELSE processed_by END,
        processed_at=CASE WHEN ?='processed' THEN ? WHEN ?='new' THEN NULL ELSE processed_at END WHERE id=?`,
      status,
      status,
      actorId,
      status,
      status,
      now,
      status,
      row.id,
    );
    this.audit(actorId, `worldbg-status:${status}`, row.id);
  }
  /** One item per suggestion: once it is adopted or marked, it is handled and the suggestion moves to 已处理. */
  private wbSettle(actorId: string, id: string) {
    const fresh = this.wbItem(id);
    if ((fresh.adopted_at !== null || fresh.how !== null) && fresh.status !== 'processed')
      this.wbSetRow(actorId, fresh, 'processed');
  }

  worldbgSetStatus(auth: Auth, ids: unknown, status: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    ensure(
      Array.isArray(ids) &&
        ids.length >= 1 &&
        ids.length <= BULK_LIMIT &&
        new Set(ids).size === ids.length &&
        ids.every(identifier),
      'INVALID_REQUEST',
    );
    ensure(typeof status === 'string' && STATUSES.includes(status), 'INVALID_REQUEST');
    return this.store.transaction(() => {
      const rows = (ids as string[]).map((id) => this.wbItem(id));
      for (const row of rows) this.wbSetRow(actor.memberId, row, status as WorldbgStatus);
      return { updated: rows.length, status };
    });
  }

  worldbgStar(auth: Auth, id: unknown, starred: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    ensure(typeof starred === 'boolean', 'INVALID_REQUEST');
    return this.store.transaction(() => {
      const row = this.wbItem(id);
      this.store.run('UPDATE web_cocreation_worldbg_items SET starred=? WHERE id=?', starred ? 1 : 0, row.id);
      this.audit(actor.memberId, `worldbg-star:${starred ? 1 : 0}`, row.id);
      return { id: row.id, starred };
    });
  }

  worldbgNote(auth: Auth, id: unknown, note: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    ensure(
      note === null ||
        (typeof note === 'string' &&
          [...note].length <= COCREATION_LIMITS.note &&
          !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(note)),
      'INVALID_REQUEST',
    );
    return this.store.transaction(() => {
      const row = this.wbItem(id),
        text = typeof note === 'string' && note.trim() !== '' ? note : null;
      this.store.run('UPDATE web_cocreation_worldbg_items SET admin_note=? WHERE id=?', text, row.id);
      this.audit(actor.memberId, 'worldbg-note', row.id);
      return { id: row.id, adminNote: text };
    });
  }

  /** 不采纳 / 复制 / 标为已处理; `how: null` takes the mark off (an adoption is not a mark and stays). */
  worldbgMark(auth: Auth, id: unknown, how: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    ensure(
      how === null || (typeof how === 'string' && (WORLDBG_HOW as readonly string[]).includes(how)),
      'INVALID_REQUEST',
    );
    return this.store.transaction(() => {
      const row = this.wbItem(id);
      this.store.run('UPDATE web_cocreation_worldbg_items SET how=? WHERE id=?', how, row.id);
      this.audit(actor.memberId, `worldbg-mark:${how ?? 'cleared'}`, row.id);
      this.wbSettle(actor.memberId, row.id);
      return { id: row.id, how, status: this.wbItem(row.id).status };
    });
  }

  /**
   * 采纳: stamps the adoption and pays the author the adoption points ONCE, in this same transaction (a second adoption, or one after
   * an undo, pays nothing; a guest or an unlimited account is never paid, and is not paid later either). Does not touch the cast.
   */
  worldbgAdopt(auth: Auth, id: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const row = this.wbItem(id);
      const now = this.clock.now();
      this.store.run(
        'UPDATE web_cocreation_worldbg_items SET adopted_at=?,adopted_by=? WHERE id=? AND adopted_at IS NULL',
        now,
        actor.memberId,
        row.id,
      );
      this.audit(actor.memberId, 'worldbg-adopted', row.id);
      let paid = 0;
      if (row.adopt_paid === 0) {
        // The marker is set whether or not points were paid: the reward is for the first adoption only.
        paid = awardCocreationPoints(
          this.store,
          now,
          row.principal_id,
          'cocreation_adopted',
          readCocreationPoints(this.store).adoptPoints,
          `wb:${row.id}`,
          actor.memberId,
        );
        this.store.run(
          'UPDATE web_cocreation_worldbg_items SET adopt_paid=1,paid_points=? WHERE id=?',
          paid,
          row.id,
        );
      }
      this.wbSettle(actor.memberId, row.id);
      const fresh = this.wbItem(row.id);
      return { id: row.id, adopted: true, paid: fresh.paid_points, status: fresh.status };
    });
  }

  /** Takes the adoption mark off. Nothing already paid is taken back, and adopting anew pays nothing again. */
  worldbgUnadopt(auth: Auth, id: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const row = this.wbItem(id);
      const cleared = this.store.run(
        'UPDATE web_cocreation_worldbg_items SET adopted_at=NULL,adopted_by=NULL WHERE id=? AND adopted_at IS NOT NULL',
        row.id,
      );
      ensure(cleared.changes === 1, 'NOT_FOUND');
      this.audit(actor.memberId, 'worldbg-unadopted', row.id);
      return { id: row.id, adopted: false };
    });
  }

  /**
   * 保存草稿 after 加入草稿: the administrator inserted the suggestion into the cast DRAFT's 世界背景 (in the box, at the caret) and
   * saves the whole new text. Written at the draft's CURRENT revision, read inside this transaction, and only when the text the box
   * started from is still the draft's (`base`, its digest); never publishes. Needs cocreation.manage and cast.edit. A repeat of a save
   * that already happened (the draft already says this) changes nothing and answers `duplicate`.
   */
  worldbgAddToDraft(auth: Auth, input: { id: unknown; base: unknown; text: unknown }) {
    const actor = this.actor(auth, 'cocreation.manage');
    ensure(
      actor.role === 'owner' || hasCastPermission(this.admin.session(auth.cookie).member.permissions, 'cast.edit'),
      'ADMIN_PERMISSION_REQUIRED',
    );
    ensure(
      typeof input.base === 'string' && /^[a-f0-9]{64}$/.test(input.base) && typeof input.text === 'string',
      'INVALID_REQUEST',
    );
    const text = input.text.replace(/\r\n?/g, '\n');
    ensure(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text), 'INVALID_REQUEST');
    ensure([...text].length <= CAST_LIMITS.worldBackground, 'WORLDBG_DRAFT_TOO_LONG');
    return this.store.transaction(() => {
      const row = this.wbItem(input.id);
      ensure(castTablesExist(this.store), 'COCREATION_UNAVAILABLE');
      const draft = readDraft(this.store);
      const current = draft.doc.world.background;
      if (current === text) return { id: row.id, duplicate: true, castRevision: draft.revision };
      ensure(castDigest(current) === input.base, 'WORLDBG_DRAFT_CHANGED');
      const saved = saveDraft(this.store, this.clock.now(), draft.revision, {
        ...draft.doc,
        world: { ...draft.doc.world, background: text },
      });
      this.audit(actor.memberId, 'worldbg-draft', `${row.id};revision=${saved.revision}`);
      return { id: row.id, duplicate: false, castRevision: saved.revision };
    });
  }
}

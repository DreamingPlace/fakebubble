import { createHash } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { localTime } from '../../../packages/domain/schedule.ts';
import { COCREATION_POOL_THEMES, COCREATION_POOL_THEME_IDS } from '../../../packages/contracts/cocreation-wordings.ts';
import {
  COCREATION_LIMITS,
  COCREATION_PAIR_CARD,
  cocreationCard,
  cocreationNoteOk,
  cocreationPrompt,
} from '../../../packages/contracts/cocreation-cards.ts';
import {
  RELATION_MAX_MEMBERS,
  RELATION_MIN_MEMBERS,
  RELATION_REASON_MAX,
  RELATION_TEXT_MAX,
} from '../../../packages/contracts/cocreation-relations.ts';
import { CAST_LIMITS, castDocTooLarge, type CastDoc, type CastGroup } from '../../../packages/contracts/web-cast.ts';
import { hasCastPermission, hasCharacterPermission } from '../../../packages/contracts/web-admin-permissions.ts';
import { DetailedError, DomainError, RetryAfterError, ensure } from '../../../packages/domain/errors.ts';
import {
  CocreationAdoptError,
  adoptAnswerIntoTemplate,
  adoptionLines,
  defaultDestination,
  type AdoptAnswer,
  type AdoptDestination,
} from '../../../packages/contracts/cocreation-adopt.ts';
import { SpeechProfileError, checkIndependence } from '../../../packages/contracts/speech-profile.ts';
import { DAY_PARTS } from '../../../packages/contracts/cocreation-day.ts';
import { ADOPT_FIELDS } from '../../../packages/contracts/cocreation-adopt.ts';
import type { WebAccountAdmin } from '../admin/web-account-admin.ts';
import { once, requestHash } from '../admin/web-admin-actions.ts';
import { takeIpDaily } from '../admission/web-ip-daily.ts';
import { castTablesExist, latestPublication, readDraft, saveDraft } from '../cast/cast-store.ts';
import { canonicalCastJson } from '../cast/cast-validation.ts';
import { consoleCharacterOrder, sortByConsoleOrder } from '../characters/web-character-order.ts';
import { publishedWebCharacters } from '../characters/web-character-catalog.ts';
import { webCharacterDeleted } from '../characters/web-character-deleted.ts';
import { settledAt } from '../generation/recent-news.ts';
import { ROLE_KIND, writerOwnNames } from '../generation/writer-own-names.ts';
import type { WebIdentity } from '../identity/web-identity.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { cocreationTablesExist } from './web-cocreation-purge.ts';
import { cocreationPointsTablesExist, pairScope } from './web-cocreation-points.ts';
import { relationTablesExist } from './web-cocreation-relations-schema.ts';
import { WebCardDesk } from './web-card-desk.ts';
import { applyCardChanges } from './web-card-tidy-fields.ts';
import type { CardNote, CardTidyResult, WebCardTidy } from './web-card-tidy.ts';
import type { TidyResult, WebCocreationTidy } from './web-cocreation-tidy.ts';
import { wordingTablesExist } from './web-cocreation-wordings-schema.ts';
import { WordingPool } from './web-cocreation-wordings.ts';
import { planWordingImport } from './web-cocreation-wordings-import.ts';
import type { WebCocreationWordingGen } from './web-cocreation-wordings-gen.ts';
import {
  WebCocreation,
  answerValue,
  identifier,
  requestIdOk,
  type AnswerRow,
  type Auth,
  type SubmissionRow,
} from './web-cocreation.ts';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join('\u0000') === [...b].sort().join('\u0000');
const clip = (value: string, max: number) => [...value].slice(0, max).join('');
/** A group name: 1-30 UTF-16 units (the cast's own length rule), one line, no control characters. */
const groupNameOk = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= CAST_LIMITS.groupName &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);

type RelationRow = {
  submission_id: string;
  member_count: number;
  set_key: string;
  reason: string | null;
  excluded: number;
  edited_text: string | null;
  decision: 'adopted' | 'rejected' | null;
};
export type RelationMatch =
  | { kind: 'join'; groupId: string; name: string; stories: number; inDraft: boolean }
  | { kind: 'new'; suggestedName: string };

/**
 * Players' relation notes (two to eight characters) and everything the administrators do with them. Shared canon only: a
 * submission becomes a story of the cast DRAFT, never a player-private story, and the stars players give are opinions that are only
 * counted here, never written into the cast's ratings grid. Nothing here publishes; the administrator publishes the cast as before.
 */
const BULK_ADOPT_LIMIT = 100;
/** Notes of one AI 整理入卡: what one answer of the model can still account for. */
const CARD_TIDY_NOTES_MAX = 20;
/** The destination an administrator picked for one answer, or null (the default of its card). Anything else is refused. */
function destinationOf(value: unknown): AdoptDestination | null {
  if (value === undefined || value === null) return null;
  ensure(typeof value === 'object' && !Array.isArray(value), 'INVALID_REQUEST');
  const raw = value as { field?: unknown; situation?: unknown; part?: unknown };
  for (const key of Object.keys(raw)) ensure(['field', 'situation', 'part'].includes(key), 'INVALID_REQUEST');
  ensure(
    raw.field === 'dailyLife' || raw.field === 'recentNews' || (ADOPT_FIELDS as readonly unknown[]).includes(raw.field),
    'INVALID_REQUEST',
  );
  ensure(raw.situation === undefined || typeof raw.situation === 'string', 'INVALID_REQUEST');
  ensure(raw.part === undefined || (DAY_PARTS as readonly unknown[]).includes(raw.part), 'INVALID_REQUEST');
  return {
    field: raw.field as AdoptDestination['field'],
    ...(raw.situation !== undefined ? { situation: raw.situation as string } : {}),
    ...(raw.part !== undefined ? { part: raw.part as NonNullable<AdoptDestination['part']> } : {}),
  };
}

export class WebCocreationRelations extends WebCocreation {
  private tidyService: WebCocreationTidy | null = null;
  private cardTidyService: WebCardTidy | null = null;
  private wordingGen: WebCocreationWordingGen | null = null;
  private readonly pool: WordingPool;
  private readonly desk: WebCardDesk;
  constructor(
    store: BusinessStore,
    clock: Clock,
    identity: Pick<WebIdentity, 'authorizeWrite'>,
    admin: WebAccountAdmin,
    pseudonymKey: Buffer,
    nextId: () => string,
  ) {
    super(store, clock, identity, admin, pseudonymKey, nextId);
    this.pool = new WordingPool(
      store,
      () => this.clock.now(),
      () => this.id(),
    );
    this.desk = new WebCardDesk(
      store,
      clock,
      {
        adopt: (actorId, id, ordinal) => void this.adopt(actorId, id, ordinal),
        takeBack: (actorId, id, ordinal) => void this.takeBack(actorId, id, ordinal),
      },
      nextId,
    );
  }
  enableWordingGen(gen: WebCocreationWordingGen) {
    this.wordingGen = gen;
  }
  enableCardTidy(tidy: WebCardTidy) {
    this.cardTidyService = tidy;
  }
  enableTidy(tidy: WebCocreationTidy) {
    this.tidyService = tidy;
  }
  /** Whether the relation tables exist (a database without them has no relation notes). */
  relationsAvailable() {
    return relationTablesExist(this.store);
  }

  // ---- player ---------------------------------------------------------------------------------------------------

  /**
   * The world background of the latest cast DRAFT an administrator has SAVED (by editing or by importing a file), as plain text, and
   * nothing else of the cast: no story, meme, rating or hidden setting. A draft nobody has saved yet (updated_at 0) has none.
   * Same session / CSRF / Origin as any player write; the text is the same for everyone.
   */
  worldBackground(token: string, csrf: string, origin: string) {
    this.identity.authorizeWrite(token, csrf, origin);
    if (!castTablesExist(this.store)) return { background: null as string | null };
    const draft = readDraft(this.store);
    const text = draft.updatedAt > 0 ? draft.doc.world.background : '';
    return { background: text.trim() === '' ? null : text };
  }

  /**
   * Two to eight characters and a story. A pair also carries both directed ratings in whole stars (0-5) and a reason; a group carries
   * neither. Stored as a 'pair' submission (the kind column is fixed by migration 131) whose member set is in web_cocreation_members.
   * Idempotent per request id; at most one note per player per exact member set per UTC day; the existing per-IP cap of notes.
   */
  submitRelation(
    token: string,
    csrf: string,
    origin: string,
    input: { requestId: unknown; characterIds: unknown; ratings: unknown; reason: unknown; text: unknown },
    ipHash?: string,
  ) {
    this.identity.authorizeWrite(token, csrf, origin);
    ensure(requestIdOk(input.requestId), 'INVALID_REQUEST');
    ensure(
      Array.isArray(input.characterIds) &&
        input.characterIds.length >= RELATION_MIN_MEMBERS &&
        input.characterIds.length <= RELATION_MAX_MEMBERS &&
        new Set(input.characterIds).size === input.characterIds.length &&
        input.characterIds.every(identifier),
      'INVALID_REQUEST',
    );
    const given = input.characterIds as string[];
    ensure(cocreationNoteOk(input.text) && [...input.text].length <= RELATION_TEXT_MAX, 'COCREATION_TEXT_INVALID');
    const pair = given.length === 2;
    let ratings: { from: string; to: string; stars: number }[] = [];
    let reason: string | null = null;
    if (pair) {
      ensure(Array.isArray(input.ratings) && input.ratings.length === 2, 'INVALID_REQUEST');
      ratings = (input.ratings as unknown[]).map((raw) => {
        ensure(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_REQUEST');
        const entry = raw as Record<string, unknown>;
        ensure(Object.keys(entry).sort().join(',') === 'from,stars,to', 'INVALID_REQUEST');
        ensure(
          typeof entry.from === 'string' &&
            typeof entry.to === 'string' &&
            Number.isInteger(entry.stars) &&
            (entry.stars as number) >= 0 &&
            (entry.stars as number) <= 5,
          'COCREATION_RATING_INVALID',
        );
        return { from: entry.from as string, to: entry.to as string, stars: entry.stars as number };
      });
      ensure(
        ratings.some((r) => r.from === given[0] && r.to === given[1]) &&
          ratings.some((r) => r.from === given[1] && r.to === given[0]),
        'COCREATION_RATING_INVALID',
      );
      ensure(
        cocreationNoteOk(input.reason) && [...input.reason].length <= RELATION_REASON_MAX,
        'COCREATION_REASON_INVALID',
      );
      reason = input.reason;
    } else ensure(input.ratings === null && input.reason === null, 'INVALID_REQUEST');
    const requestId = input.requestId,
      text = input.text;
    return this.store.transaction(() => {
      ensure(
        cocreationTablesExist(this.store) && cocreationPointsTablesExist(this.store) && relationTablesExist(this.store),
        'COCREATION_UNAVAILABLE',
      );
      const principal = this.identity.authorizeWrite(token, csrf, origin);
      for (const id of given)
        ensure(
          this.store.get('SELECT 1 FROM web_character_catalog WHERE character_id=?', id) &&
            !webCharacterDeleted(this.store, id),
          'NOT_FOUND',
        );
      // The member set is stored (and hashed) in console order, so the same set in another click order is the same note.
      const members = sortByConsoleOrder(consoleCharacterOrder(this.store, given), given);
      const sortedRatings = [...ratings].sort(
        (a, b) => members.indexOf(a.from) - members.indexOf(b.from) || members.indexOf(a.to) - members.indexOf(b.to),
      );
      const hash = sha(['relation', members, sortedRatings, reason, text]);
      const prior = this.store.get<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM web_cocreation_submissions WHERE principal_id=? AND request_id=?',
        principal.principalId,
        requestId,
      );
      if (prior) {
        ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
        return { submissionId: prior.id, answered: 1, duplicate: true, ...this.earnedOfRelation(prior.id) };
      }
      const now = this.clock.now();
      ensure(Number.isSafeInteger(now) && now >= 0, 'INVALID_TIME');
      const dayStart = Math.floor(now / COCREATION_LIMITS.dayMs) * COCREATION_LIMITS.dayMs;
      const untilTomorrow = Math.max(1, dayStart + COCREATION_LIMITS.dayMs - now);
      const setKey = [...members].sort().join('|');
      const sameDay = this.store.get(
        `SELECT 1 FROM web_cocreation_relations r JOIN web_cocreation_submissions s ON s.id=r.submission_id
        WHERE s.principal_id=? AND r.set_key=? AND s.created_at>=? AND s.created_at<? LIMIT 1`,
        principal.principalId,
        setKey,
        dayStart,
        dayStart + COCREATION_LIMITS.dayMs,
      );
      if (sameDay) throw new RetryAfterError('COCREATION_DAILY_LIMIT', untilTomorrow);
      if (
        ipHash !== undefined &&
        !takeIpDaily(this.store, 'cocreation-note', ipHash, dayStart, COCREATION_LIMITS.notePerIpPerDay)
      )
        throw new RetryAfterError('COCREATION_IP_LIMIT', untilTomorrow);
      const submissionId = this.id();
      this.store.run(
        `INSERT INTO web_cocreation_submissions(id,character_id,principal_id,request_id,request_hash,created_at,kind,partner_id)
        VALUES (?,?,?,?,?,?,'pair',?)`,
        submissionId,
        members[0]!,
        principal.principalId,
        requestId,
        hash,
        now,
        members[1]!,
      );
      this.store.run(
        `INSERT INTO web_cocreation_answers(submission_id,ordinal,card_id,target_field,kind,text_json) VALUES (?,0,?,'free','text',?)`,
        submissionId,
        COCREATION_PAIR_CARD,
        JSON.stringify(text),
      );
      this.store.run(
        'INSERT INTO web_cocreation_relations(submission_id,member_count,set_key,reason) VALUES (?,?,?,?)',
        submissionId,
        members.length,
        setKey,
        reason,
      );
      members.forEach((id, position) =>
        this.store.run(
          'INSERT INTO web_cocreation_members(submission_id,position,character_id) VALUES (?,?,?)',
          submissionId,
          position,
          id,
        ),
      );
      for (const rating of sortedRatings)
        this.store.run(
          'INSERT INTO web_cocreation_ratings(submission_id,from_id,to_id,stars) VALUES (?,?,?,?)',
          submissionId,
          rating.from,
          rating.to,
          rating.stars,
        );
      const scope = pair ? pairScope(members[0]!, members[1]!) : `g:${setKey}`;
      const earned = this.payNotes(principal.principalId, submissionId, scope, [text], now);
      return { submissionId, answered: 1, duplicate: false, ...(earned > 0 ? { earned } : {}) };
    });
  }
  private earnedOfRelation(submissionId: string) {
    const earned =
      this.store.get<{ n: number }>(
        'SELECT coalesce(sum(paid_points),0) n FROM web_cocreation_answers WHERE submission_id=?',
        submissionId,
      )?.n ?? 0;
    return earned > 0 ? { earned } : {};
  }

  // ---- administrators -------------------------------------------------------------------------------------------

  private relation(submissionId: string) {
    return this.store.get<RelationRow>('SELECT * FROM web_cocreation_relations WHERE submission_id=?', submissionId);
  }
  /** The members of a submission in console order (a legacy note has the two characters on its submission row). */
  private membersOf(row: Pick<SubmissionRow, 'id' | 'character_id' | 'partner_id'>) {
    const stored = relationTablesExist(this.store)
      ? this.store
          .all<{ character_id: string }>(
            'SELECT character_id FROM web_cocreation_members WHERE submission_id=? ORDER BY position',
            row.id,
          )
          .map((m) => m.character_id)
      : [];
    const ids = stored.length ? stored : [row.character_id, ...(row.partner_id ? [row.partner_id] : [])];
    return sortByConsoleOrder(consoleCharacterOrder(this.store, ids), ids);
  }
  private castNames(ids: readonly string[], doc: CastDoc) {
    const published = new Map<string, string>();
    try {
      for (const c of publishedWebCharacters(this.store)) published.set(c.characterId, c.presentation.displayName);
    } catch {
      /* a catalog that cannot be read leaves the ids as the last resort */
    }
    return ids.map(
      (id) => doc.characters.find((c) => c.characterId === id)?.identity.names[0]?.text ?? published.get(id) ?? id,
    );
  }
  /** 加入：<group> when the draft (else the published cast) already has a group with EXACTLY these members; else 新建组合. */
  private matchGroup(
    members: readonly string[],
    draft: CastDoc,
    published: CastDoc | null,
    names: readonly string[],
  ): RelationMatch {
    const inDraft = draft.groups.find((g) => sameSet(g.members, members));
    if (inDraft)
      return { kind: 'join', groupId: inDraft.id, name: inDraft.name, stories: inDraft.stories.length, inDraft: true };
    const inPublished = published?.groups.find((g) => sameSet(g.members, members));
    if (inPublished)
      return {
        kind: 'join',
        groupId: inPublished.id,
        name: inPublished.name,
        stories: inPublished.stories.length,
        inDraft: false,
      };
    return {
      kind: 'new',
      suggestedName: clip(names.length === 2 ? `${names[0]}与${names[1]}` : names.join('、'), CAST_LIMITS.groupName),
    };
  }
  private relationContext(members: readonly string[]) {
    const draft = readDraft(this.store);
    const published = latestPublication(this.store)?.doc ?? null;
    const names = this.castNames(members, draft.doc);
    return { draft, published, names, match: this.matchGroup(members, draft.doc, published, names) };
  }
  /** Which cast limit would refuse the adoption right now (null: none), so the page can say so before the click. */
  private adoptBlock(match: RelationMatch, draft: CastDoc) {
    if (match.kind === 'join') {
      const group = draft.groups.find((g) => g.id === match.groupId);
      if (group && group.stories.length >= CAST_LIMITS.groupStories) return 'COCREATION_GROUP_STORIES_FULL';
      return null;
    }
    return draft.groups.length >= CAST_LIMITS.groups ? 'COCREATION_GROUPS_FULL' : null;
  }

  /** The inbox list; a relation note also carries all of its members (console order) and the administrator's marks on it. */
  override list(auth: Auth, input: Parameters<WebCocreation['list']>[1]) {
    const result = super.list(auth, input);
    if (!relationTablesExist(this.store)) return result;
    return {
      ...result,
      items: result.items.map((item) => {
        if (item.kind !== 'pair') return item;
        const rel = this.relation(item.id);
        return {
          ...item,
          memberIds: this.membersOf({
            id: item.id,
            character_id: item.characterId,
            partner_id: item.partnerId ?? null,
          }),
          excluded: rel?.excluded === 1,
          decision: rel?.decision ?? null,
        };
      }),
    };
  }

  /** The members, ratings, reason, text and the group match of one relation note, for the inbox. cocreation.read. */
  relationDetail(auth: Auth, id: unknown) {
    this.actor(auth, 'cocreation.read');
    const row = this.row(id);
    ensure(row.kind === 'pair', 'COCREATION_NOT_RELATION');
    const rel = relationTablesExist(this.store) ? this.relation(row.id) : undefined;
    const members = this.membersOf(row);
    const order = consoleCharacterOrder(this.store, members);
    const ratings = rel
      ? this.store
          .all<{ from_id: string; to_id: string; stars: number }>(
            'SELECT from_id,to_id,stars FROM web_cocreation_ratings WHERE submission_id=?',
            row.id,
          )
          .sort(
            (a, b) =>
              order.indexOf(a.from_id) - order.indexOf(b.from_id) || order.indexOf(a.to_id) - order.indexOf(b.to_id),
          )
          .map((r) => ({ from: r.from_id, to: r.to_id, stars: r.stars }))
      : [];
    const original = JSON.parse(
      this.store.get<{ text_json: string }>(
        'SELECT text_json FROM web_cocreation_answers WHERE submission_id=? AND ordinal=0',
        row.id,
      )?.text_json ?? '""',
    ) as string;
    const context = castTablesExist(this.store) ? this.relationContext(members) : null;
    return {
      id: row.id,
      members,
      ratings,
      reason: rel?.reason ?? null,
      /** How the reason was handled (adopted / rejected / copied / handled), or null. */
      reasonMark: this.markOf(row.id, 'reason'),
      text: rel?.edited_text ?? original,
      originalText: original,
      excluded: rel?.excluded === 1,
      decision: rel?.decision ?? null,
      match: context?.match ?? null,
      blocked: context ? this.adoptBlock(context.match, context.draft.doc) : null,
      castRevision: context?.draft.revision ?? null,
    };
  }

  /** The characters of the console in console order (live first), for every list of the co-creation pages. */
  consoleOrder(auth: Auth) {
    this.actor(auth, 'cocreation.read');
    return { order: consoleCharacterOrder(this.store) };
  }

  /** 不计入 / 计入: spam control. The ratings of the submission leave (or re-enter) the statistics; the story is not touched. */
  setExcluded(auth: Auth, id: unknown, excluded: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    ensure(typeof excluded === 'boolean', 'INVALID_REQUEST');
    return this.store.transaction(() => {
      const row = this.row(id);
      ensure(row.kind === 'pair' && relationTablesExist(this.store), 'COCREATION_NOT_RELATION');
      this.ensureRelationRow(row);
      this.store.run(
        'UPDATE web_cocreation_relations SET excluded=?,excluded_by=?,excluded_at=? WHERE submission_id=?',
        excluded ? 1 : 0,
        excluded ? actor.memberId : null,
        excluded ? this.clock.now() : null,
        row.id,
      );
      this.audit(actor.memberId, `cocreation-excluded:${excluded ? 1 : 0}`, row.id);
      return { id: row.id, excluded };
    });
  }
  /** A legacy note may have no relation row; the first administrator mark creates it (same member set, no ratings). */
  private ensureRelationRow(row: SubmissionRow) {
    if (this.relation(row.id)) return;
    const members = this.membersOf(row);
    this.store.run(
      'INSERT INTO web_cocreation_relations(submission_id,member_count,set_key,reason) VALUES (?,?,?,NULL)',
      row.id,
      members.length,
      [...members].sort().join('|'),
    );
    members.forEach((character, position) =>
      this.store.run(
        'INSERT OR IGNORE INTO web_cocreation_members(submission_id,position,character_id) VALUES (?,?,?)',
        row.id,
        position,
        character,
      ),
    );
  }

  /** 不采纳: the note is archived and marked rejected. Its ratings stay in the statistics (use 不计入 for that). Idempotent. */
  rejectRelation(auth: Auth, id: unknown) {
    const actor = this.actor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const row = this.row(id);
      ensure(row.kind === 'pair' && relationTablesExist(this.store), 'COCREATION_NOT_RELATION');
      this.ensureRelationRow(row);
      const rel = this.relation(row.id)!;
      ensure(rel.decision !== 'adopted', 'COCREATION_ALREADY_DECIDED');
      if (rel.decision !== 'rejected') {
        this.store.run(
          "UPDATE web_cocreation_relations SET decision='rejected',decided_by=?,decided_at=? WHERE submission_id=?",
          actor.memberId,
          this.clock.now(),
          row.id,
        );
        this.audit(actor.memberId, 'cocreation-rejected', row.id);
      }
      if (row.status !== 'archived') {
        this.store.run("UPDATE web_cocreation_submissions SET status='archived' WHERE id=?", row.id);
        this.audit(actor.memberId, 'cocreation-status:archived', row.id);
      }
      return { id: row.id, decision: 'rejected' as const };
    });
  }

  /**
   * 采纳: the STORY (the administrator's edited text) is written into the cast DRAFT, to the group with exactly these members or to a
   * new group with them. It never touches the ratings grid and never publishes. Idempotent per request id; compare-and-swap on the
   * draft revision the administrator looked at; refused with its own code when a cast limit would be exceeded (nothing is written).
   * Pays the existing adoption points once. Needs cocreation.manage and cast.edit.
   */
  adoptRelation(auth: Auth, input: { id: unknown; requestId: unknown; text: unknown; groupName: unknown }) {
    const actor = this.actor(auth, 'cocreation.manage');
    this.ensureCastEdit(auth, actor);
    return this.adoptRelationCore(actor.memberId, input);
  }
  private ensureCastEdit(auth: Auth, actor: { role: string }) {
    ensure(
      actor.role === 'owner' || hasCastPermission(this.admin.session(auth.cookie).member.permissions, 'cast.edit'),
      'ADMIN_PERMISSION_REQUIRED',
    );
  }
  private adoptRelationCore(
    actorId: string,
    input: { id: unknown; requestId: unknown; text: unknown; groupName: unknown },
  ) {
    ensure(identifier(input.id) && requestIdOk(input.requestId), 'INVALID_REQUEST');
    ensure(input.groupName === null || typeof input.groupName === 'string', 'INVALID_REQUEST');
    ensure(typeof input.text === 'string' && cocreationNoteOk(input.text), 'COCREATION_TEXT_INVALID');
    ensure([...input.text].length <= CAST_LIMITS.storySummary, 'COCREATION_STORY_TOO_LONG');
    const text = input.text,
      requestId = input.requestId,
      groupName = input.groupName as string | null;
    const hash = sha(['adopt-relation', input.id, text, groupName]);
    // Written at the cast draft's CURRENT revision, read inside this transaction: adopting many in a row, or several at
    // once, never meets a stale revision (the business object runs one request at a time and this is one transaction).
    return this.store.transaction(() => {
      ensure(relationTablesExist(this.store) && castTablesExist(this.store), 'COCREATION_UNAVAILABLE');
      const prior = this.store.get<{
        request_hash: string;
        submission_id: string;
        group_id: string;
        created_group: number;
        cast_revision: number;
      }>('SELECT * FROM web_cocreation_adoptions WHERE request_id=?', requestId);
      if (prior) {
        ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
        return {
          id: prior.submission_id,
          status: 'processed' as const,
          groupId: prior.group_id,
          joined: prior.created_group === 0,
          castRevision: prior.cast_revision,
          duplicate: true,
        };
      }
      const row = this.row(input.id);
      ensure(row.kind === 'pair', 'COCREATION_NOT_RELATION');
      this.ensureRelationRow(row);
      ensure(this.relation(row.id)!.decision !== 'adopted', 'COCREATION_ALREADY_DECIDED');
      const members = this.membersOf(row);
      const { draft, match, names } = this.relationContext(members);
      const block = this.adoptBlock(match, draft.doc);
      ensure(block === null, block ?? '');
      const title = clip(names.length === 2 ? `${names[0]}与${names[1]}` : names.join('、'), CAST_LIMITS.storyTitle);
      const story = {
        title,
        summary: text,
        details: '',
        period: { start: '', end: '' },
        boundary: '',
      };
      let groups: CastGroup[];
      let created = false;
      const target = match.kind === 'join' ? draft.doc.groups.find((g) => g.id === match.groupId) : undefined;
      if (target) {
        groups = draft.doc.groups.map((g) => (g === target ? { ...g, stories: [...g.stories, story as never] } : g));
      } else {
        const name = match.kind === 'join' ? match.name : (groupName ?? match.suggestedName);
        ensure(groupNameOk(name), 'COCREATION_GROUP_NAME_INVALID');
        groups = [
          ...draft.doc.groups,
          { id: '', name, members: [...members], background: '', stories: [story as never] } as unknown as CastGroup,
        ];
        created = true;
      }
      const next: CastDoc = { ...draft.doc, groups };
      ensure(!castDocTooLarge(canonicalCastJson(next)), 'COCREATION_CAST_DOC_FULL');
      const saved = saveDraft(this.store, this.clock.now(), draft.revision, next, { memberId: actorId });
      const after = readDraft(this.store).doc.groups.find((g) => sameSet(g.members, members));
      ensure(after, 'COCREATION_UNAVAILABLE');
      const now = this.clock.now();
      this.store.run(
        `INSERT INTO web_cocreation_adoptions(request_id,request_hash,submission_id,group_id,created_group,cast_revision,actor_id,created_at)
        VALUES (?,?,?,?,?,?,?,?)`,
        requestId,
        hash,
        row.id,
        after.id,
        created ? 1 : 0,
        saved.revision,
        actorId,
        now,
      );
      const original = JSON.parse(
        this.store.get<{ text_json: string }>(
          'SELECT text_json FROM web_cocreation_answers WHERE submission_id=? AND ordinal=0',
          row.id,
        )!.text_json,
      ) as string;
      this.store.run(
        "UPDATE web_cocreation_relations SET decision='adopted',decided_by=?,decided_at=?,edited_text=? WHERE submission_id=?",
        actorId,
        now,
        text === original ? null : text,
        row.id,
      );
      this.adopt(actorId, row.id, 0);
      this.audit(actorId, 'cocreation-cast-group-story', `${row.id};revision=${saved.revision}`);
      return {
        id: row.id,
        status: this.row(row.id).status,
        groupId: after.id,
        joined: !created,
        castRevision: saved.revision,
        duplicate: false,
      };
    });
  }

  /**
   * 采纳 of the REASON a player wrote for a two-character relation note, as the 关系注解 of that pair in the cast DRAFT
   * (`doc.pairNotes`). It never touches the story (the group's story is adopted, or not, on its own) and the story's adoption never
   * touches this. Written at the draft's current revision in one transaction with its mark; idempotent per request id; an existing
   * note of the pair is kept and the reason is added under it. Never publishes. Needs cocreation.manage and cast.edit.
   */
  adoptReason(auth: Auth, input: { id: unknown; requestId: unknown; text: unknown }) {
    const actor = this.actor(auth, 'cocreation.manage');
    this.ensureCastEdit(auth, actor);
    ensure(identifier(input.id) && requestIdOk(input.requestId), 'INVALID_REQUEST');
    ensure(typeof input.text === 'string' && cocreationNoteOk(input.text), 'COCREATION_TEXT_INVALID');
    const text = input.text.trim();
    ensure(text !== '' && [...text].length <= CAST_LIMITS.pairNote, 'COCREATION_PAIR_NOTE_TOO_LONG');
    return this.store.transaction(() => {
      ensure(relationTablesExist(this.store) && castTablesExist(this.store), 'COCREATION_UNAVAILABLE');
      const row = this.row(input.id);
      ensure(row.kind === 'pair', 'COCREATION_NOT_RELATION');
      const rel = this.relation(row.id);
      ensure(rel && rel.member_count === 2 && rel.reason, 'NOT_FOUND');
      if (this.markOf(row.id, 'reason') === 'adopted')
        return { id: row.id, status: row.status, duplicate: true as const, castRevision: null };
      const members = this.membersOf(row);
      ensure(members.length === 2, 'COCREATION_NOT_RELATION');
      const draft = readDraft(this.store);
      for (const member of members)
        ensure(
          draft.doc.characters.some((c) => c.characterId === member),
          'COCREATION_CAST_MEMBER_MISSING',
        );
      const notes = [...(draft.doc.pairNotes ?? [])];
      const at = notes.findIndex((n) => sameSet([n.a, n.b], members));
      if (at >= 0) {
        const joined = notes[at]!.text.includes(text) ? notes[at]!.text : `${notes[at]!.text}\n${text}`;
        ensure([...joined].length <= CAST_LIMITS.pairNote, 'COCREATION_PAIR_NOTE_TOO_LONG');
        notes[at] = { ...notes[at]!, text: joined };
      } else notes.push({ id: '', a: members[0]!, b: members[1]!, text });
      const next: CastDoc = { ...draft.doc, pairNotes: notes };
      ensure(!castDocTooLarge(canonicalCastJson(next)), 'COCREATION_CAST_DOC_FULL');
      const saved = saveDraft(this.store, this.clock.now(), draft.revision, next, { memberId: actor.memberId });
      this.store.run(
        `INSERT INTO web_cocreation_item_marks(submission_id,item,how,actor_id,created_at) VALUES (?,'reason','adopted',?,?)
        ON CONFLICT(submission_id,item) DO UPDATE SET how='adopted',actor_id=excluded.actor_id,created_at=excluded.created_at`,
        row.id,
        actor.memberId,
        this.clock.now(),
      );
      this.audit(actor.memberId, 'cocreation-cast-pair-note', `${row.id};revision=${saved.revision}`);
      this.settleStatus(actor.memberId, row);
      return { id: row.id, status: this.row(row.id).status, duplicate: false as const, castRevision: saved.revision };
    });
  }

  /**
   * 采纳 for many answers at once (or one). Each item is its OWN transaction at the draft's CURRENT revision: the answer is
   * merged into its destination (a character's draft; for a relation note the cast draft), marked adopted and the author paid, all
   * or nothing. The caller sends no revision, so a long list, or several requests at once, never conflicts. An answer that is
   * already adopted answers `duplicate` and pays nothing again. A failure is named per item (its code, and for a field both sides
   * changed the field's name); the other items still go through.
   */
  adoptAnswers(auth: Auth, input: { items: unknown }) {
    const actor = this.actor(auth, 'cocreation.manage');
    const items = input.items;
    ensure(Array.isArray(items) && items.length >= 1 && items.length <= BULK_ADOPT_LIMIT, 'INVALID_REQUEST');
    const seen = new Set<string>();
    const parsed = (items as unknown[]).map((raw) => {
      ensure(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_REQUEST');
      const item = raw as { id?: unknown; ordinal?: unknown; destination?: unknown; acceptSimilar?: unknown };
      for (const key of Object.keys(item))
        ensure(['id', 'ordinal', 'destination', 'acceptSimilar'].includes(key), 'INVALID_REQUEST');
      ensure(item.acceptSimilar === undefined || typeof item.acceptSimilar === 'boolean', 'INVALID_REQUEST');
      ensure(identifier(item.id), 'INVALID_REQUEST');
      ensure(
        Number.isSafeInteger(item.ordinal) && (item.ordinal as number) >= 0 && (item.ordinal as number) <= 11,
        'INVALID_REQUEST',
      );
      ensure(!seen.has(`${item.id}:${item.ordinal}`), 'INVALID_REQUEST');
      seen.add(`${item.id}:${item.ordinal}`);
      return {
        id: item.id as string,
        ordinal: item.ordinal as number,
        destination: destinationOf(item.destination),
        acceptSimilar: item.acceptSimilar === true,
      };
    });
    const results = parsed.map((item) => {
      try {
        return this.store.transaction(() => this.adoptOneAnswer(auth, actor, item));
      } catch (error) {
        if (
          !(error instanceof DomainError) &&
          !(error instanceof CocreationAdoptError) &&
          !(error instanceof SpeechProfileError)
        )
          throw error;
        const fields = error instanceof DetailedError ? error.detail.fields : undefined;
        return {
          id: item.id,
          ordinal: item.ordinal,
          ok: false as const,
          code: (error as { code: string }).code,
          ...(Array.isArray(fields) ? { fields: fields as string[] } : {}),
        };
      }
    });
    return { results, adopted: results.filter((r) => r.ok && !('duplicate' in r && r.duplicate)).length };
  }
  private adoptOneAnswer(
    auth: Auth,
    actor: { memberId: string; role: string },
    item: { id: string; ordinal: number; destination: AdoptDestination | null; acceptSimilar: boolean },
  ) {
    const row = this.row(item.id);
    const answer = this.store.get<AnswerRow>(
      'SELECT * FROM web_cocreation_answers WHERE submission_id=? AND ordinal=?',
      row.id,
      item.ordinal,
    );
    ensure(answer, 'NOT_FOUND');
    if (answer.adopted_at !== null) return { id: row.id, ordinal: item.ordinal, ok: true as const, duplicate: true };
    ensure(row.kind !== 'memo', 'ADOPT_MEMO');
    if (row.kind === 'pair') {
      this.ensureCastEdit(auth, actor);
      const original = JSON.parse(answer.text_json) as string;
      const done = this.adoptRelationCore(actor.memberId, {
        id: row.id,
        requestId: `adopt-${row.id}`,
        text: original,
        groupName: null,
      });
      return {
        id: row.id,
        ordinal: item.ordinal,
        ok: true as const,
        duplicate: 'duplicate' in done && done.duplicate === true,
        target: 'cast' as const,
      };
    }
    const { characterDrafts } = this;
    ensure(characterDrafts, 'COCREATION_UNAVAILABLE');
    const value = JSON.parse(answer.text_json) as string | { player: string; replies: string[] };
    const adoptable: AdoptAnswer =
      typeof value === 'string'
        ? { kind: 'text', text: value, cardId: answer.card_id, targetField: answer.target_field }
        : {
            kind: 'dialogue',
            player: value.player,
            replies: value.replies,
            cardId: answer.card_id,
            targetField: answer.target_field,
          };
    const destination = item.destination ?? defaultDestination(adoptable);
    const written = characterDrafts.adoptIntoDraft(auth, row.character_id, (profile) => {
      const template = adoptAnswerIntoTemplate(
        profile.template,
        adoptable,
        destination,
        profile.presentation.displayName,
        localTime(this.clock.now(), profile.template.schedule.timeZone).date,
      );
      const others = characterDrafts.otherTemplates(row.character_id);
      const { level } = checkIndependence(profile.template, template, others, adoptionLines);
      if (level === 'block') throw new CocreationAdoptError('ADOPT_TOO_SIMILAR');
      if (level === 'warn' && !item.acceptSimilar) throw new CocreationAdoptError('ADOPT_SIMILAR');
      return { ...profile, template };
    });
    this.adopt(actor.memberId, row.id, item.ordinal);
    return {
      id: row.id,
      ordinal: item.ordinal,
      ok: true as const,
      duplicate: false,
      target: 'character' as const,
      revision: written.revision,
    };
  }

  /**
   * 玩家眼中的关系: for every DIRECTED pair players have rated: how many ratings, the average and the distribution 0-5, next to the
   * administrator's current grid value (the cast draft), in console order. Computed from the submissions, so a purged player's
   * ratings are gone and a submission marked 不计入 does not count. Counts only: nobody is named.
   */
  relationStats(auth: Auth) {
    this.actor(auth, 'cocreation.read');
    if (!relationTablesExist(this.store))
      return { pairs: [], excludedSubmissions: 0, order: consoleCharacterOrder(this.store) };
    const rows = this.store.all<{ from_id: string; to_id: string; stars: number; n: number }>(
      `SELECT r.from_id,r.to_id,r.stars,count(*) n FROM web_cocreation_ratings r
      JOIN web_cocreation_relations x ON x.submission_id=r.submission_id WHERE x.excluded=0
      GROUP BY r.from_id,r.to_id,r.stars`,
    );
    const grid = castTablesExist(this.store) ? readDraft(this.store).doc.ratings : {};
    const byPair = new Map<string, { from: string; to: string; distribution: number[] }>();
    for (const r of rows) {
      const key = `${r.from_id}\u0000${r.to_id}`;
      const found = byPair.get(key) ?? { from: r.from_id, to: r.to_id, distribution: [0, 0, 0, 0, 0, 0] };
      found.distribution[r.stars] = r.n;
      byPair.set(key, found);
    }
    const ids = [...new Set([...byPair.values()].flatMap((p) => [p.from, p.to]))];
    const order = consoleCharacterOrder(this.store, ids);
    const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : 1e9);
    const pairs = [...byPair.values()]
      .sort((a, b) => rank(a.from) - rank(b.from) || rank(a.to) - rank(b.to))
      .map((p) => {
        const count = p.distribution.reduce((s, n) => s + n, 0);
        const sum = p.distribution.reduce((s, n, stars) => s + n * stars, 0);
        const value = grid[p.from]?.[p.to];
        return {
          from: p.from,
          to: p.to,
          count,
          average: count ? Math.round((sum / count) * 100) / 100 : null,
          distribution: p.distribution,
          gridValue: typeof value === 'number' ? value : null,
        };
      });
    const excludedSubmissions =
      this.store.get<{ n: number }>('SELECT count(*) n FROM web_cocreation_relations WHERE excluded=1')?.n ?? 0;
    return { pairs, excludedSubmissions, order };
  }

  /** 整理 (optional, the administrator clicks it): the tidied story for the edit box. One budgeted call; see web-cocreation-tidy.ts. */
  async tidy(auth: Auth, input: { id: unknown; requestId: unknown }): Promise<TidyResult> {
    this.actor(auth, 'cocreation.manage');
    ensure(identifier(input.id) && requestIdOk(input.requestId), 'INVALID_REQUEST');
    ensure(this.tidyService && relationTablesExist(this.store), 'COCREATION_TIDY_UNAVAILABLE');
    const tidy = this.tidyService;
    const row = this.row(input.id);
    ensure(row.kind === 'pair', 'COCREATION_NOT_RELATION');
    const rel = relationTablesExist(this.store) ? this.relation(row.id) : undefined;
    const members = this.membersOf(row);
    const { draft, match, names } = this.relationContext(members);
    const original = JSON.parse(
      this.store.get<{ text_json: string }>(
        'SELECT text_json FROM web_cocreation_answers WHERE submission_id=? AND ordinal=0',
        row.id,
      )?.text_json ?? '""',
    ) as string;
    const group = match.kind === 'join' ? draft.doc.groups.find((g) => g.id === match.groupId) : undefined;
    const content = {
      members: names,
      text: original,
      reason: rel?.reason ?? '',
      world: draft.doc.world.background,
      canon: (group?.stories ?? []).map((s) => `${s.title}：${s.summary}`),
    };
    const authorize = () => {
      const current = this.actor(auth, 'cocreation.manage') as { memberId: string; sessionId: string };
      return { memberId: current.memberId, sessionId: current.sessionId };
    };
    return tidy.tidy(authorize, { submissionId: row.id, requestId: input.requestId as string, content });
  }

  /**
   * AI 整理入卡 (the administrator clicks it): the ticked notes of ONE character as proposed changes of its draft. One budgeted call; see
   * web-card-tidy.ts. It reads the draft and the notes, and the proposals go on the character's 整理台: the draft, the notes' marks and the
   * points stay as they are. Needs cocreation.manage and the right to edit the character.
   */
  async cardTidy(
    auth: Auth,
    input: { characterId: unknown; notes: unknown; requestId: unknown },
  ): Promise<CardTidyResult> {
    this.actor(auth, 'cocreation.manage');
    const { characterId, requestId, notes } = input;
    ensure(identifier(characterId) && requestIdOk(requestId), 'INVALID_REQUEST');
    ensure(Array.isArray(notes) && notes.length >= 1 && notes.length <= CARD_TIDY_NOTES_MAX, 'INVALID_REQUEST');
    const { cardTidyService, characterDrafts } = this;
    ensure(
      cardTidyService !== null && cardTidyService.installed() && this.desk.installed() && characterDrafts,
      'CARD_TIDY_UNAVAILABLE',
    );
    const authorize = () => {
      const { memberId } = this.actor(auth, 'cocreation.manage');
      const { sessionId } = characterDrafts.authorizeEdit(auth, characterId);
      return { memberId, sessionId };
    };
    authorize();
    const { revision, profile } = characterDrafts.editableProfile(auth, characterId);
    const name = profile.presentation.displayName;
    const seen = new Set<string>();
    return cardTidyService.tidy(authorize, {
      characterId,
      requestId,
      name,
      revision,
      template: profile.template,
      requireOwnLasting: (template) => characterDrafts.requireOwnLasting(characterId, { template }),
      notes: (notes as unknown[]).map((raw) => {
        ensure(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_REQUEST');
        const { id, ordinal, ...rest } = raw as { id?: unknown; ordinal?: unknown };
        ensure(Object.keys(rest).length === 0 && Number.isSafeInteger(ordinal), 'INVALID_REQUEST');
        const row = this.row(id);
        ensure(!seen.has(`${row.id}:${ordinal}`), 'INVALID_REQUEST');
        seen.add(`${row.id}:${ordinal}`);
        // A memo is about no character, and a relation note belongs to the cast, not to one card.
        ensure((row.kind ?? 'character') === 'character' && row.character_id === characterId, 'CARD_TIDY_NOTE_INVALID');
        return this.cardNote(row, ordinal as number, name);
      }),
      land: (result) => this.desk.add(characterId, result),
    });
  }

  // ---- 整理台: what AI 整理入卡 proposed, until it is written into the draft or dropped ------------------------------------------

  /** The open desks of the characters this administrator may edit. cocreation.manage. */
  cardDesks(auth: Auth) {
    const { role } = this.actor(auth, 'cocreation.manage');
    ensure(this.desk.installed(), 'COCREATION_UNAVAILABLE');
    const { permissions } = this.admin.session(auth.cookie).member;
    return { desks: this.desk.list((id) => role === 'owner' || hasCharacterPermission(permissions, 'edit', id)) };
  }
  /** The desk an action names, for who may act on it, at the revision their screen shows. Runs in the action's transaction. */
  private openDesk(auth: Auth, input: { id: unknown; revision: unknown }) {
    const { memberId } = this.actor(auth, 'cocreation.manage');
    const { characterDrafts } = this;
    ensure(this.desk.installed() && characterDrafts, 'COCREATION_UNAVAILABLE');
    ensure(identifier(input.id) && Number.isSafeInteger(input.revision), 'INVALID_REQUEST');
    const desk = this.desk.row(input.id);
    characterDrafts.authorizeEdit(auth, desk.character_id);
    ensure(desk.revision === input.revision, 'CARD_DESK_CONFLICT');
    return { desk, memberId, characterDrafts };
  }
  /** 保存: the typed edits and marks, and the used notes 已采用 and paid, all or nothing. */
  cardDeskSave(auth: Auth, input: { id: unknown; revision: unknown; items: unknown }) {
    return this.store.transaction(() => {
      const { desk, memberId } = this.openDesk(auth, input);
      this.desk.settle(desk, input.items, memberId);
      this.audit(memberId, 'cocreation-desk-saved', desk.character_id);
      return this.desk.read(desk.id);
    });
  }
  /**
   * 写进角色草稿: saves as 保存 does, writes every kept proposal into the draft at the revision the administrator read, and closes the desk, all
   * or nothing. Each field keeps its limit (CARD_DESK_FIELD_INVALID names the proposals that do not fit and why). A line that is nearly
   * another character's is refused; one that is close needs `acceptSimilar`. Never publishes.
   */
  cardDeskWrite(
    auth: Auth,
    input: { id: unknown; revision: unknown; items: unknown; expectedRevision: unknown; acceptSimilar: unknown },
  ) {
    const { expectedRevision, acceptSimilar } = input;
    ensure(typeof acceptSimilar === 'boolean', 'INVALID_REQUEST');
    ensure(
      expectedRevision === null || (Number.isSafeInteger(expectedRevision) && Number(expectedRevision) > 0),
      'INVALID_DRAFT_REVISION',
    );
    return this.store.transaction(() => {
      const { desk, memberId, characterDrafts } = this.openDesk(auth, input);
      const characterId = desk.character_id;
      const changes = this.desk.settle(desk, input.items, memberId);
      ensure(changes.length > 0, 'CARD_DESK_EMPTY');
      const { revision } = characterDrafts.adoptIntoDraft(
        auth,
        characterId,
        (profile) => {
          const { template, refused } = applyCardChanges(profile.template, changes, {
            today: localTime(this.clock.now(), profile.template.schedule.timeZone).date,
            requireOwnLasting: (next) => characterDrafts.requireOwnLasting(characterId, { template: next }),
          });
          if (refused.length > 0)
            throw new DetailedError('CARD_DESK_FIELD_INVALID', {
              items: refused.map(({ at, reason }) => ({ id: changes[at]!.id, reason })),
            });
          const others = characterDrafts.otherTemplates(characterId);
          const { level } = checkIndependence(profile.template, template, others, adoptionLines);
          ensure(level !== 'block', 'CARD_DESK_TOO_SIMILAR');
          ensure(level === 'ok' || acceptSimilar, 'CARD_DESK_SIMILAR');
          return { ...profile, template };
        },
        expectedRevision as number | null,
      );
      this.desk.close(desk.id);
      this.audit(memberId, `cocreation-desk-written:${revision}`, characterId);
      return { characterId, revision };
    });
  }
  /** 放弃: the desk closes; the notes it marked go back as with 取消采用, and nothing paid is taken back. */
  cardDeskDrop(auth: Auth, input: { id: unknown; revision: unknown }) {
    return this.store.transaction(() => {
      const { desk, memberId } = this.openDesk(auth, input);
      this.desk.drop(desk, memberId);
      this.audit(memberId, 'cocreation-desk-dropped', desk.character_id);
      return { characterId: desk.character_id };
    });
  }
  /** One answer with the question the player was shown. */
  private cardNote(
    { id, created_at: at }: { id: string; created_at: number },
    ordinal: number,
    name: string,
  ): CardNote {
    const answer = this.store.get<AnswerRow>(
      'SELECT * FROM web_cocreation_answers WHERE submission_id=? AND ordinal=?',
      id,
      ordinal,
    );
    ensure(answer, 'NOT_FOUND');
    const shown = wordingTablesExist(this.store)
      ? this.store.get<{ wording: string }>(
          'SELECT wording FROM web_cocreation_answer_wordings WHERE submission_id=? AND ordinal=?',
          id,
          ordinal,
        )?.wording
      : undefined;
    const card = cocreationCard(answer.card_id);
    const question = shown ?? (card ? cocreationPrompt(card, name) : '');
    const value = answerValue(answer);
    return { id, ordinal, at, question, ...(typeof value === 'string' ? { text: value } : value) };
  }

  // ---- The wording pool ---------------------------------------------------------------------------------------

  /** Whether the pool exists (a database without the prerequisites has none: the sheet uses the plain defaults). */
  wordingsAvailable() {
    return wordingTablesExist(this.store);
  }
  /**
   * The enabled wordings of one character per theme (text only), for the player's sheet. Same session / CSRF / Origin as any player write;
   * the same for everyone. Without the pool every theme is empty (the sheet shows the plain defaults).
   */
  playerWordings(token: string, csrf: string, origin: string, characterId: unknown) {
    this.identity.authorizeWrite(token, csrf, origin);
    ensure(identifier(characterId), 'INVALID_REQUEST');
    ensure(
      this.store.get('SELECT 1 FROM web_character_catalog WHERE character_id=?', characterId) &&
        !webCharacterDeleted(this.store, characterId),
      'NOT_FOUND',
    );
    const themes = this.wordingsAvailable()
      ? this.pool.enabled(characterId)
      : Object.fromEntries(COCREATION_POOL_THEME_IDS.map((id) => [id, [] as string[]]));
    return { themes };
  }
  private wordingActor(auth: Auth, permission: 'cocreation.read' | 'cocreation.manage') {
    const actor = this.actor(auth, permission);
    ensure(wordingTablesExist(this.store), 'COCREATION_UNAVAILABLE');
    return actor;
  }
  /** 「题目」: every wording of every live character, characters in console order. cocreation.read. */
  wordingList(auth: Auth) {
    this.wordingActor(auth, 'cocreation.read');
    return { themes: COCREATION_POOL_THEMES.map(({ id, label }) => ({ id, label })), ...this.pool.all() };
  }
  wordingAdd(
    auth: Auth,
    input: { characterId: unknown; themeId: unknown; text: unknown; enabled: unknown; requestId: unknown },
  ) {
    const actor = this.wordingActor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const added = this.pool.add(input);
      this.audit(actor.memberId, 'cocreation-wording-add', added.id);
      return added;
    });
  }
  wordingEdit(auth: Auth, input: { id: unknown; text: unknown }) {
    const actor = this.wordingActor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const edited = this.pool.edit(input.id, input.text);
      this.audit(actor.memberId, 'cocreation-wording-edit', edited.id);
      return edited;
    });
  }
  wordingToggle(auth: Auth, input: { id: unknown; enabled: unknown }) {
    const actor = this.wordingActor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const set = this.pool.setEnabled(input.id, input.enabled);
      this.audit(actor.memberId, set.enabled ? 'cocreation-wording-on' : 'cocreation-wording-off', set.id);
      return set;
    });
  }
  /** 上线 / 下线 for a selection of wordings (online status only). One CSRF-checked request; says which ones did not switch. */
  wordingSetEnabled(auth: Auth, input: { ids: unknown; enabled: unknown }) {
    const actor = this.wordingActor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const done = this.pool.setEnabledMany(input.ids, input.enabled);
      for (const id of done.switched)
        this.audit(actor.memberId, done.enabled ? 'cocreation-wording-on' : 'cocreation-wording-off', id);
      return done;
    });
  }
  wordingDelete(auth: Auth, input: { id: unknown }) {
    const actor = this.wordingActor(auth, 'cocreation.manage');
    return this.store.transaction(() => {
      const gone = this.pool.remove(input.id);
      this.audit(actor.memberId, 'cocreation-wording-delete', gone.id);
      return gone;
    });
  }
  /** 批量导入 and 清空题目 change many wordings at once: the owner only. */
  private wordingOwner(auth: Auth) {
    const actor = this.wordingActor(auth, 'cocreation.manage');
    ensure(actor.role === 'owner', 'ADMIN_OWNER_REQUIRED');
    return actor;
  }
  /** 清空题目: deletes the named wordings of one character (those on the owner's screen). Repeating it deletes nothing more. */
  wordingClear(auth: Auth, input: { characterId: unknown; ids: unknown }) {
    const actor = this.wordingOwner(auth);
    return this.store.transaction(() => {
      const done = this.pool.clear(input.characterId, input.ids);
      if (done.cleared > 0) this.audit(actor.memberId, 'cocreation-wording-clear', input.characterId as string);
      return done;
    });
  }
  private wordingImportPlan(input: { characterId: unknown; text: unknown }) {
    const live = this.generationTargets(null);
    ensure(input.characterId === null || live.includes(input.characterId as string), 'NOT_FOUND');
    return planWordingImport(
      input.text,
      input.characterId as string | null,
      live.map((characterId) => ({
        characterId,
        names: this.generationContent(characterId).names,
        existing: this.pool.forCharacter(characterId),
      })),
    );
  }
  /** What 批量导入 would add, per character, and every wording it would not take with the reason. Writes nothing. */
  wordingImportPreview(auth: Auth, input: { characterId: unknown; text: unknown }) {
    this.wordingOwner(auth);
    return this.wordingImportPlan(input).preview;
  }
  /** 批量导入: adds every wording the preview calls ready, all on or all off, in one transaction. Once per request id. */
  wordingImport(auth: Auth, input: { characterId: unknown; text: unknown; enabled: unknown; requestId: unknown }) {
    const actor = this.wordingOwner(auth);
    ensure(typeof input.enabled === 'boolean', 'INVALID_REQUEST');
    const enabled = input.enabled,
      hash = requestHash([input.characterId, input.text, enabled]);
    return once(
      this.store,
      this.clock.now(),
      { requestId: input.requestId, action: 'wordings-import', hash, adminId: actor.memberId },
      () => {
        const { ready, preview } = this.wordingImportPlan(input);
        ensure(ready.length > 0, 'COCREATION_WORDINGS_IMPORT_EMPTY');
        this.pool.landImport(ready, enabled);
        for (const line of preview.characters)
          if (line.ready > 0) this.audit(actor.memberId, 'cocreation-wording-import', line.characterId);
        return { added: ready.length };
      },
    );
  }
  /** What a 生成 would hold: one line per character (console order) and the total, or why not. cocreation.manage. */
  wordingEstimate(auth: Auth, input: { characterIds: unknown }) {
    this.wordingActor(auth, 'cocreation.manage');
    const gen = this.wordingGen;
    if (!gen) return { ok: false as const, reason: 'UNAVAILABLE' };
    const ids = this.generationTargets(input.characterIds);
    const items: { characterId: string; estimateMicros: number }[] = [];
    for (const id of ids) {
      const estimate = gen.estimate(this.generationContent(id));
      if (!estimate.ok) return { ok: false as const, reason: estimate.reason };
      items.push({ characterId: id, estimateMicros: estimate.estimateMicros });
    }
    return { ok: true as const, items, totalMicros: items.reduce((sum, item) => sum + item.estimateMicros, 0) };
  }
  private generationTargets(characterIds: unknown) {
    const live = consoleCharacterOrder(this.store).filter((id) => this.pool.characterOk(id));
    if (characterIds === null) return live;
    ensure(
      Array.isArray(characterIds) &&
        characterIds.length >= 1 &&
        characterIds.length <= 64 &&
        characterIds.every(identifier),
      'INVALID_REQUEST',
    );
    const wanted = new Set(characterIds as string[]);
    ensure(
      [...wanted].every((id) => live.includes(id)),
      'NOT_FOUND',
    );
    return live.filter((id) => wanted.has(id));
  }
  private generationContent(characterId: string) {
    const live = publishedWebCharacters(this.store).find((entry) => entry.characterId === characterId);
    ensure(live, 'NOT_FOUND');
    const { presentation } = live;
    const template = settledAt(live.template, this.clock.now());
    const cast = castTablesExist(this.store) ? latestPublication(this.store)?.doc : undefined;
    const card = cast?.characters.find((c) => c.characterId === characterId);
    const aliases = [
      ...(card?.identity.names ?? []),
      // A role the character has played is someone else's name.
      ...writerOwnNames(this.store, characterId, template).filter((own) => own.kind !== ROLE_KIND),
    ].map((own) => own.text);
    return {
      // A one-character alias (我, 哥) is an ordinary word inside most sentences, so it says nothing about who is meant.
      names: [template.name, presentation.displayName, ...aliases.filter((text) => [...text].length > 1)],
      persona: template.persona,
      publicFacts: template.publicFacts ?? [],
      existing: this.pool.forCharacter(characterId).map((e) => e.text),
    };
  }
  /** 生成 for ONE character (「全部生成」 calls it once per character). Drafts land switched off. cocreation.manage. */
  async wordingGenerate(
    auth: Auth,
    input: { characterId: unknown; requestId: unknown; acknowledgeMicros: unknown },
  ): Promise<{ added: number }> {
    this.wordingActor(auth, 'cocreation.manage');
    ensure(identifier(input.characterId) && requestIdOk(input.requestId), 'INVALID_REQUEST');
    ensure(Number.isSafeInteger(input.acknowledgeMicros) && (input.acknowledgeMicros as number) > 0, 'INVALID_REQUEST');
    const gen = this.wordingGen;
    ensure(gen, 'COCREATION_WORDINGS_UNAVAILABLE');
    const characterId = input.characterId as string,
      requestId = input.requestId as string;
    ensure(this.pool.characterOk(characterId), 'NOT_FOUND');
    const authorize = () => {
      const current = this.actor(auth, 'cocreation.manage') as { memberId: string; sessionId: string };
      return { memberId: current.memberId, sessionId: current.sessionId };
    };
    return gen.generate(authorize, {
      characterId,
      requestId,
      acknowledgeMicros: input.acknowledgeMicros as number,
      content: this.generationContent(characterId),
      land: (drafts) => this.pool.landDrafts(characterId, requestId, drafts),
    });
  }
}

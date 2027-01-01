import {
  COCREATION_TARGET_FIELDS,
  type CocreationTargetField,
} from '../../../../packages/contracts/cocreation-cards.ts';
import {
  WORDING_IMPORT_PROBLEMS,
  type WordingImportPreview,
} from '../../../../packages/contracts/cocreation-wordings.ts';
import { validRecentNews, type RecentNewsItem } from '../../../../packages/contracts/recent-news.ts';

export type InboxStatus = 'new' | 'processed' | 'archived';
/** How an item was handled without being adopted. */
export type ItemHow = 'rejected' | 'copied' | 'handled';
const howOf = (v: unknown): ItemHow | null => (v === 'rejected' || v === 'copied' || v === 'handled' ? v : null);
/** a note about one character (the cards), to the production team (留言条) or about the story between two characters. */
export type InboxKind = 'character' | 'memo' | 'pair';
const kindOf = (v: unknown): InboxKind => {
  if (v === undefined) return 'character';
  if (v !== 'character' && v !== 'memo' && v !== 'pair') throw invalid();
  return v;
};
export type InboxItem = {
  id: string;
  characterId: string;
  /** Every member of a relation note (two to eight) in the console's order; absent on older notes. */
  memberIds?: string[];
  excluded?: boolean;
  decision?: 'adopted' | 'rejected' | null;
  /** Absent on a server before migration 131 (every note is a 'character' note then). */
  kind?: InboxKind;
  partnerId?: string | null;
  createdAt: number;
  pseudonym: string;
  answerCount: number;
  adoptedCount: number;
  /** The items of the note (its answers, and the reason of a two-person relation note) and how many are handled. */
  itemCount?: number;
  handledCount?: number;
  firstLine: string;
  status: InboxStatus;
  starred: boolean;
  hasNote: boolean;
};
export type InboxAnswer = {
  ordinal: number;
  cardId: string;
  targetField: CocreationTargetField;
  kind: 'text' | 'dialogue';
  adoptedAt: number | null;
  /** Handled without an adoption: 不采纳 / 复制 / 标为已处理. */
  handled?: ItemHow | null;
  /** The exact question the player was shown (theme answers only). */
  wording?: string;
} & ({ kind: 'text'; text: string } | { kind: 'dialogue'; player: string; replies: string[] });
export type InboxDetail = {
  id: string;
  characterId: string;
  /** Absent on a server before migration 131 (every note is a 'character' note then). */
  kind?: InboxKind;
  partnerId?: string | null;
  createdAt: number;
  pseudonym: string;
  batch: string | null;
  status: InboxStatus;
  starred: boolean;
  adminNote: string | null;
  processedAt: number | null;
  answers: InboxAnswer[];
  /** When absent, every answer is an item and adoption counts as handling it. */
  itemCount?: number;
  handledCount?: number;
};
export type InboxFilter = {
  characterId: string | null;
  status: InboxStatus | null;
  starred: boolean;
  query: string;
};
export type InboxCursor = { createdAt: number; id: string };

/**
 * One handled ITEM of 已处理, newest handled first. `how` is the handling: 采纳, 不采纳, 复制,
 * 标为已处理, or 'processed' (the whole card was set to 已处理, which marks none of its items). A world-background suggestion
 * (`source` 'worldbg') is one item with no character.
 */
export type HandledHow = 'adopted' | ItemHow | 'processed';
export type HandledEntry = {
  source: 'note' | 'worldbg';
  id: string;
  /** The answer's ordinal, 'reason' (the reason of a two-person relation note), or null (a world-background suggestion). */
  item: number | 'reason' | null;
  how: HandledHow;
  handledAt: number;
  createdAt: number;
  characterId: string | null;
  kind?: InboxKind;
  partnerId?: string | null;
  pseudonym: string;
  firstLine: string;
};
export type HandledCursor = { at: number; id: string; item: string };
const HANDLED_HOW: readonly HandledHow[] = ['adopted', 'rejected', 'copied', 'handled', 'processed'];

const invalid = () => new Error('ADMIN_COCREATION_PROTOCOL_INVALID');
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid();
  return v as Record<string, unknown>;
};
const string = (v: unknown) => {
  if (typeof v !== 'string') throw invalid();
  return v;
};
const count = (v: unknown) => {
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw invalid();
  return v as number;
};
const flag = (v: unknown) => {
  if (typeof v !== 'boolean') throw invalid();
  return v;
};
const status = (v: unknown) => {
  if (v !== 'new' && v !== 'processed' && v !== 'archived') throw invalid();
  return v;
};
const rows = (v: unknown) => {
  if (!Array.isArray(v)) throw invalid();
  return v as unknown[];
};
const item = (v: unknown): InboxItem => {
  const r = object(v);
  return {
    id: string(r.id),
    characterId: string(r.characterId),
    kind: kindOf(r.kind),
    partnerId: r.partnerId == null ? null : string(r.partnerId),
    ...(Array.isArray(r.memberIds) ? { memberIds: rows(r.memberIds).map(string) } : {}),
    ...(typeof r.excluded === 'boolean' ? { excluded: r.excluded } : {}),
    ...(r.decision === 'adopted' || r.decision === 'rejected' || r.decision === null
      ? { decision: r.decision as 'adopted' | 'rejected' | null }
      : {}),
    createdAt: count(r.createdAt),
    pseudonym: string(r.pseudonym),
    answerCount: count(r.answerCount),
    adoptedCount: count(r.adoptedCount),
    itemCount: r.itemCount === undefined ? count(r.answerCount) : count(r.itemCount),
    handledCount: r.handledCount === undefined ? count(r.adoptedCount) : count(r.handledCount),
    firstLine: string(r.firstLine),
    status: status(r.status),
    starred: flag(r.starred),
    hasNote: flag(r.hasNote),
  };
};
const answer = (v: unknown): InboxAnswer => {
  const r = object(v);
  const field = string(r.targetField);
  if (!(COCREATION_TARGET_FIELDS as readonly string[]).includes(field)) throw invalid();
  const base = {
    ordinal: count(r.ordinal),
    cardId: string(r.cardId),
    targetField: field as CocreationTargetField,
    adoptedAt: r.adoptedAt === null ? null : count(r.adoptedAt),
    handled: howOf(r.handled),
    ...(typeof r.wording === 'string' ? { wording: r.wording } : {}),
  };
  if (r.kind === 'text') return { ...base, kind: 'text', text: string(r.text) };
  if (r.kind === 'dialogue')
    return { ...base, kind: 'dialogue', player: string(r.player), replies: rows(r.replies).map(string) };
  throw invalid();
};

/** Shares the owning admin client's in-memory CSRF; never stores a credential. */
export class CocreationAdminClient {
  private readonly request: (path: string, body: Record<string, unknown>) => Promise<unknown>;
  constructor(request: (path: string, body: Record<string, unknown>) => Promise<unknown>) {
    this.request = request;
  }
  /** New (unread) submissions per character, for the badge in the character workbench. */
  async counts(): Promise<Record<string, number>> {
    const counts = object(object(await this.request('counts', {})).counts);
    return Object.fromEntries(Object.entries(counts).map(([id, n]) => [id, count(n)]));
  }
  async list(filter: InboxFilter, before: InboxCursor | null) {
    const r = object(
      await this.request('list', {
        characterId: filter.characterId,
        status: filter.status,
        starred: filter.starred ? true : null,
        query: filter.query.trim() === '' ? null : filter.query.trim(),
        before,
      }),
    );
    const next = r.next === null ? null : object(r.next);
    return {
      items: rows(r.items).map(item),
      next: next ? ({ createdAt: count(next.createdAt), id: string(next.id) } satisfies InboxCursor) : null,
    };
  }
  async detail(id: string): Promise<InboxDetail> {
    const r = object(await this.request('detail', { id }));
    return {
      id: string(r.id),
      characterId: string(r.characterId),
      kind: kindOf(r.kind),
      partnerId: r.partnerId == null ? null : string(r.partnerId),
      createdAt: count(r.createdAt),
      pseudonym: string(r.pseudonym),
      batch: r.batch === null ? null : string(r.batch),
      status: status(r.status),
      starred: flag(r.starred),
      adminNote: r.adminNote === null ? null : string(r.adminNote),
      processedAt: r.processedAt === null ? null : count(r.processedAt),
      answers: rows(r.answers).map(answer),
      ...(r.itemCount === undefined ? {} : { itemCount: count(r.itemCount) }),
      ...(r.handledCount === undefined ? {} : { handledCount: count(r.handledCount) }),
    };
  }
  /** 已处理 as single items, newest handled first, paged (read-only). */
  async handled(before: HandledCursor | null): Promise<{ items: HandledEntry[]; next: HandledCursor | null }> {
    const r = object(await this.request('handled', { before }));
    const next = r.next === null ? null : object(r.next);
    return {
      items: rows(r.items)
        .map(object)
        .map((entry): HandledEntry => {
          const source = entry.source;
          if (source !== 'note' && source !== 'worldbg') throw invalid();
          const how = entry.how as HandledHow;
          if (!HANDLED_HOW.includes(how)) throw invalid();
          const item = entry.item === null ? null : entry.item === 'reason' ? ('reason' as const) : count(entry.item);
          if ((source === 'worldbg') !== (item === null)) throw invalid();
          return {
            source,
            id: string(entry.id),
            item,
            how,
            handledAt: count(entry.handledAt),
            createdAt: count(entry.createdAt),
            characterId: entry.characterId === null ? null : string(entry.characterId),
            ...(source === 'note'
              ? { kind: kindOf(entry.kind), partnerId: entry.partnerId == null ? null : string(entry.partnerId) }
              : {}),
            pseudonym: string(entry.pseudonym),
            firstLine: string(entry.firstLine),
          };
        }),
      next: next ? { at: count(next.at), id: string(next.id), item: string(next.item) } : null,
    };
  }
  /**
   * 不采纳 / 复制 / 标为已处理 on ONE item (an answer's ordinal, or 'reason'); `how: null` takes the mark off. The note
   * moves to 已处理 only when this was its last unhandled item; the answer says where it stands.
   */
  async markItem(id: string, item: number | 'reason', how: ItemHow | null) {
    const r = object(await this.request('mark-item', { id, item, how }));
    return { status: status(r.status), itemCount: count(r.itemCount), handledCount: count(r.handledCount) };
  }
  async setStatus(ids: string[], next: InboxStatus) {
    const r = object(await this.request('set-status', { ids, status: next }));
    return { updated: count(r.updated), status: status(r.status) };
  }
  async star(id: string, starred: boolean) {
    flag(object(await this.request('star', { id, starred })).starred);
  }
  async note(id: string, note: string | null) {
    const r = object(await this.request('note', { id, note }));
    return r.adminNote === null ? null : string(r.adminNote);
  }
  async adopt(id: string, ordinal: number) {
    const r = object(await this.request('adopt', { id, ordinal }));
    return { ordinal: count(r.ordinal), status: status(r.status) };
  }
  /** Takes the adoption mark off an answer. Points already paid stay paid. */
  async unadopt(id: string, ordinal: number) {
    count(object(await this.request('unadopt', { id, ordinal })).ordinal);
  }
  /** 加入关系与故事: a pair note becomes a story of the cast draft (written at its current revision), never published. */
  async addToCastStory(id: string, ordinal: number) {
    const r = object(await this.request('cast-story', { id, ordinal }));
    return { ordinal: count(r.ordinal), castRevision: count(r.castRevision) };
  }
  /**
   * 采纳 of one or many answers. The server merges each into its destination (a character's draft, or the cast draft for a
   * relation note) at the draft's CURRENT revision, marks it adopted and pays the author, in one transaction per answer. No
   * revision is sent. A refusal is named per item (`code`, and `fields` when a field was changed on both sides).
   */
  async adoptAnswers(items: AdoptItem[]): Promise<{ results: AdoptResult[]; adopted: number }> {
    const r = object(await this.request('adopt-answers', { items }));
    return {
      results: rows(r.results)
        .map(object)
        .map((entry) => ({
          id: string(entry.id),
          ordinal: count(entry.ordinal),
          ok: flag(entry.ok),
          ...(entry.duplicate === true ? { duplicate: true } : {}),
          ...(typeof entry.code === 'string' ? { code: entry.code } : {}),
          ...(Array.isArray(entry.fields) ? { fields: entry.fields.map(string) } : {}),
        })),
      adopted: count(r.adopted),
    };
  }
}

/** Where an answer goes (absent = the default of its card). */
export type AdoptItem = {
  acceptSimilar?: boolean;
  id: string;
  ordinal: number;
  destination?: { field: string; situation?: string; part?: string };
};
export type AdoptResult = {
  id: string;
  ordinal: number;
  ok: boolean;
  duplicate?: boolean;
  code?: string;
  fields?: string[];
};

// ---- relation notes (two to eight characters) --------------------------------------------------------------------
export type RelationMatch =
  | { kind: 'join'; groupId: string; name: string; stories: number; inDraft: boolean }
  | { kind: 'new'; suggestedName: string };
export type RelationDetail = {
  id: string;
  /** In the console's order. */
  members: string[];
  ratings: { from: string; to: string; stars: number }[];
  reason: string | null;
  /** The text the administrator edits (an earlier edit, else what the player wrote). */
  text: string;
  originalText: string;
  excluded: boolean;
  decision: 'adopted' | 'rejected' | null;
  /** How the reason was handled (adopted as the pair's 关系注解, or marked), or null. */
  reasonMark?: 'adopted' | ItemHow | null;
  match: RelationMatch | null;
  /** The cast limit that would refuse an adoption right now, as its code (null: none). */
  blocked: string | null;
  castRevision: number | null;
};
export type RelationPairStat = {
  from: string;
  to: string;
  count: number;
  average: number | null;
  distribution: number[];
  gridValue: number | null;
};
export type RelationStats = { pairs: RelationPairStat[]; excludedSubmissions: number; order: string[] };
export type RelationAdopted = {
  id: string;
  groupId: string;
  joined: boolean;
  castRevision: number;
  duplicate: boolean;
};
export type TidyResult = { story: string; flags: string[] };

const match = (v: unknown): RelationMatch | null => {
  if (v === null) return null;
  const r = object(v);
  if (r.kind === 'join')
    return {
      kind: 'join',
      groupId: string(r.groupId),
      name: string(r.name),
      stories: count(r.stories),
      inDraft: flag(r.inDraft),
    };
  if (r.kind === 'new') return { kind: 'new', suggestedName: string(r.suggestedName) };
  throw invalid();
};
const stars = (v: unknown) => {
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 5) throw invalid();
  return v as number;
};

// ---- 整理台, the open result of AI 整理入卡 ----------------------------------------------------------------------------
type DeskExample = { player: string; reply: string[] };
/** What was typed in place of a proposal, in the shape of that proposal; `null` is the proposal as the model wrote it. */
export type DeskEdit = { text: string } | DeskExample | { item: RecentNewsItem } | null;
/** One proposed change: `append` adds to the field, `replace` contradicts it and stands in the place of `replaces`. */
export type DeskChange = {
  id: number;
  field: string;
  /** The situation of an example, the named part of 边界, the part of a day; '' for a field without parts. */
  part: string;
  kind: 'append' | 'replace';
  edit: DeskEdit;
  checked: boolean;
  takenBack: boolean;
} & (
  | { text: string; replaces: string | null }
  | (DeskExample & { replaces: DeskExample | null })
  | { item: RecentNewsItem; replaces: RecentNewsItem | null }
);
export type CardDesk = {
  id: string;
  characterId: string;
  revision: number;
  notes: { id: string; ordinal: number }[];
  changes: DeskChange[];
  /** What the model did not use, or what did not fit, each with its reason. */
  leftOut: { detail: string; reason: string }[];
};
export type DeskDecision = Pick<DeskChange, 'id' | 'edit' | 'checked' | 'takenBack'>;
const deskExample = (v: unknown): DeskExample => {
  const r = object(v);
  return { player: string(r.player), reply: rows(r.reply).map(string) };
};
const deskNews = (v: unknown): RecentNewsItem => {
  if (!validRecentNews([v])) throw invalid();
  return v as RecentNewsItem;
};
const deskChange = (v: unknown): DeskChange => {
  const r = object(v);
  const { kind } = r;
  if (kind !== 'append' && kind !== 'replace') throw invalid();
  const own = {
    id: count(r.id),
    field: string(r.field),
    part: string(r.part),
    kind,
    checked: flag(r.checked),
    takenBack: flag(r.takenBack),
  } as const;
  const replaced = <T>(read: (value: unknown) => T) => (kind === 'replace' ? read(r.replaces) : null);
  const typed = <T>(read: (value: unknown) => T) => (r.edit === null ? null : read(r.edit));
  if ('player' in r) return { ...own, ...deskExample(r), replaces: replaced(deskExample), edit: typed(deskExample) };
  if ('item' in r)
    return {
      ...own,
      item: deskNews(r.item),
      replaces: replaced(deskNews),
      edit: typed((edit) => ({ item: deskNews(object(edit).item) })),
    };
  return {
    ...own,
    text: string(r.text),
    replaces: replaced(string),
    edit: typed((edit) => ({ text: string(object(edit).text) })),
  };
};
const cardDesk = (v: unknown): CardDesk => {
  const r = object(v);
  return {
    id: string(r.id),
    characterId: string(r.characterId),
    revision: count(r.revision),
    notes: rows(r.notes).map((note) => {
      const e = object(note);
      return { id: string(e.id), ordinal: count(e.ordinal) };
    }),
    changes: rows(r.changes).map(deskChange),
    leftOut: rows(r.leftOut).map((left) => {
      const e = object(left);
      return { detail: string(e.detail), reason: string(e.reason) };
    }),
  };
};

export class CocreationRelationsClient {
  private readonly request: (path: string, body: Record<string, unknown>) => Promise<unknown>;
  constructor(request: (path: string, body: Record<string, unknown>) => Promise<unknown>) {
    this.request = request;
  }
  /** Every character id in the console's order (首页顺序, then the rest by id). */
  async order(): Promise<string[]> {
    return rows(object(await this.request('relation/order', {})).order).map(string);
  }
  async detail(id: string): Promise<RelationDetail> {
    const r = object(await this.request('relation/detail', { id }));
    return {
      id: string(r.id),
      members: rows(r.members).map(string),
      ratings: rows(r.ratings).map((x) => {
        const e = object(x);
        return { from: string(e.from), to: string(e.to), stars: stars(e.stars) };
      }),
      reason: r.reason === null ? null : string(r.reason),
      text: string(r.text),
      originalText: string(r.originalText),
      excluded: flag(r.excluded),
      decision: r.decision === null ? null : (string(r.decision) as 'adopted' | 'rejected'),
      reasonMark: r.reasonMark === 'adopted' ? 'adopted' : howOf(r.reasonMark),
      match: match(r.match),
      blocked: r.blocked === null ? null : string(r.blocked),
      castRevision: r.castRevision === null ? null : count(r.castRevision),
    };
  }
  async stats(): Promise<RelationStats> {
    const r = object(await this.request('relation/stats', {}));
    return {
      pairs: rows(r.pairs).map((x) => {
        const e = object(x);
        const distribution = rows(e.distribution).map(count);
        if (distribution.length !== 6) throw invalid();
        return {
          from: string(e.from),
          to: string(e.to),
          count: count(e.count),
          average: e.average === null ? null : Number(e.average),
          distribution,
          gridValue: e.gridValue === null ? null : Number(e.gridValue),
        };
      }),
      excludedSubmissions: count(r.excludedSubmissions),
      order: rows(r.order).map(string),
    };
  }
  async exclude(id: string, excluded: boolean) {
    flag(object(await this.request('relation/exclude', { id, excluded })).excluded);
  }
  async reject(id: string) {
    object(await this.request('relation/reject', { id }));
  }
  async adopt(input: {
    id: string;
    requestId: string;
    text: string;
    groupName: string | null;
  }): Promise<RelationAdopted> {
    const r = object(await this.request('relation/adopt', input));
    return {
      id: string(r.id),
      groupId: string(r.groupId),
      joined: flag(r.joined),
      castRevision: count(r.castRevision),
      duplicate: flag(r.duplicate),
    };
  }
  /**
   * 采纳 of the players' REASON as the 关系注解 of the pair in the cast draft (never the story; the story is adopted on its
   * own). Idempotent per request id; written at the draft's current revision; never published.
   */
  async adoptReason(input: { id: string; requestId: string; text: string }) {
    const r = object(await this.request('relation/adopt-reason', input));
    return {
      id: string(r.id),
      status: status(r.status),
      duplicate: flag(r.duplicate),
      castRevision: r.castRevision === null ? null : count(r.castRevision),
    };
  }
  /** 整理: one budgeted call; the answer only fills the edit box. */
  async tidy(id: string, requestId: string): Promise<TidyResult> {
    const r = object(await this.request('relation/tidy', { id, requestId }));
    return { story: string(r.story), flags: rows(r.flags).map(string) };
  }
  /** AI 整理入卡: one budgeted call. Its proposals go on the character's 整理台; nothing is written into the draft. */
  async cardTidy(input: { characterId: string; notes: { id: string; ordinal: number }[]; requestId: string }) {
    object(await this.request('card/tidy', input));
  }
  /** The open 整理台 of every character this administrator may edit. */
  async cardDesks(): Promise<CardDesk[]> {
    return rows(object(await this.request('card/desk/list', {})).desks).map(cardDesk);
  }
  async cardDeskSave(input: { id: string; revision: number; items: DeskDecision[] }): Promise<CardDesk> {
    return cardDesk(await this.request('card/desk/save', input));
  }
  /** Every kept proposal into the draft as one revision; the desk closes. Never publishes. */
  async cardDeskWrite(input: {
    id: string;
    revision: number;
    items: DeskDecision[];
    expectedRevision: number | null;
    acceptSimilar: boolean;
  }) {
    return { revision: count(object(await this.request('card/desk/write', input)).revision) };
  }
  async cardDeskDrop(input: { id: string; revision: number }) {
    object(await this.request('card/desk/drop', input));
  }
}

// ---- 题目, the wording pool ---------------------------------------------------------------------------------------
export type WordingEntry = {
  id: string;
  characterId: string;
  themeId: string;
  text: string;
  enabled: boolean;
  source: 'manual' | 'generated';
};
export type WordingPool = {
  themes: { id: string; label: string }[];
  /** Live characters in the console's order. */
  order: string[];
  entries: WordingEntry[];
};
export type WordingEstimate =
  | { ok: true; items: { characterId: string; estimateMicros: number }[]; totalMicros: number }
  | { ok: false; reason: string };
const wordingEntry = (v: unknown): WordingEntry => {
  const r = object(v);
  const source = string(r.source);
  if (source !== 'manual' && source !== 'generated') throw invalid();
  return {
    id: string(r.id),
    characterId: string(r.characterId),
    themeId: string(r.themeId),
    text: string(r.text),
    enabled: flag(r.enabled),
    source,
  };
};

export type WordingBulkResult = {
  enabled: boolean;
  switched: string[];
  unchanged: string[];
  failed: { id: string; code: string }[];
};
export class CocreationWordingsClient {
  private readonly request: (path: string, body: Record<string, unknown>) => Promise<unknown>;
  constructor(request: (path: string, body: Record<string, unknown>) => Promise<unknown>) {
    this.request = request;
  }
  async list(): Promise<WordingPool> {
    const r = object(await this.request('wordings/list', {}));
    return {
      themes: rows(r.themes).map((t) => {
        const e = object(t);
        return { id: string(e.id), label: string(e.label) };
      }),
      order: rows(r.order).map(string),
      entries: rows(r.entries).map(wordingEntry),
    };
  }
  async add(input: { characterId: string; themeId: string; text: string; enabled: boolean; requestId: string }) {
    return wordingEntry(await this.request('wordings/add', input));
  }
  async edit(id: string, text: string) {
    return wordingEntry(await this.request('wordings/edit', { id, text }));
  }
  async toggle(id: string, enabled: boolean) {
    return wordingEntry(await this.request('wordings/toggle', { id, enabled }));
  }
  /** 上线 / 下线 for a selection (online status only); says which ones switched, which already were so, which failed. */
  async setEnabled(ids: string[], enabled: boolean): Promise<WordingBulkResult> {
    const r = object(await this.request('wordings/set-enabled', { ids, enabled }));
    return {
      enabled: r.enabled === true,
      switched: rows(r.switched).map(string),
      unchanged: rows(r.unchanged).map(string),
      failed: rows(r.failed).map((x) => {
        const e = object(x);
        return { id: string(e.id), code: string(e.code) };
      }),
    };
  }
  async remove(id: string) {
    object(await this.request('wordings/delete', { id }));
  }
  /** 清空题目: deletes the named wordings of one character (the owner only). */
  async clear(characterId: string, ids: string[]) {
    return { cleared: count(object(await this.request('wordings/clear', { characterId, ids })).cleared) };
  }
  /** What 批量导入 would add and what it cannot take, with reasons (the owner only). `characterId: null` = the content names them. */
  async importPreview(characterId: string | null, text: string): Promise<WordingImportPreview> {
    const r = object(await this.request('wordings/import-preview', { characterId, text }));
    return {
      characters: rows(r.characters).map((x) => {
        const e = object(x);
        return { characterId: string(e.characterId), ready: count(e.ready), refused: count(e.refused) };
      }),
      problems: rows(r.problems).map((x) => {
        const e = object(x);
        const reason = WORDING_IMPORT_PROBLEMS.find((code) => code === e.reason);
        if (!reason) throw invalid();
        return {
          characterId: e.characterId === null ? null : string(e.characterId),
          character: string(e.character),
          theme: string(e.theme),
          text: string(e.text),
          reason,
        };
      }),
    };
  }
  /** 批量导入: adds what the preview called ready, once per request id (the owner only). */
  async importAll(input: { characterId: string | null; text: string; enabled: boolean; requestId: string }) {
    return { added: count(object(await this.request('wordings/import', input)).added) };
  }
  /** What 生成 would hold: one line per character (console order) and the total; `characterIds: null` = every live character. */
  async estimate(characterIds: string[] | null): Promise<WordingEstimate> {
    const r = object(await this.request('wordings/estimate', { characterIds }));
    if (r.ok === false) return { ok: false, reason: string(r.reason) };
    return {
      ok: true,
      items: rows(r.items).map((x) => {
        const e = object(x);
        return { characterId: string(e.characterId), estimateMicros: count(e.estimateMicros) };
      }),
      totalMicros: count(r.totalMicros),
    };
  }
  /** 生成 for ONE character; the drafts land switched off. */
  async generate(input: { characterId: string; requestId: string; acknowledgeMicros: number }) {
    return { added: count(object(await this.request('wordings/generate', input)).added) };
  }
}

// ---- players' suggestions for the world background (a kind of its own in 共创收件箱) -----------------------------------------
export type WorldbgItem = {
  id: string;
  createdAt: number;
  pseudonym: string;
  length: number;
  firstLine: string;
  status: InboxStatus;
  starred: boolean;
  hasNote: boolean;
  adopted: boolean;
  how: ItemHow | null;
};
export type WorldbgDetail = WorldbgItem & {
  text: string;
  adminNote: string | null;
  adoptedAt: number | null;
  processedAt: number | null;
  paidPoints: number;
  /** The cast DRAFT's 世界背景 (text and the digest the save must name), or null when this administrator may not read the cast. */
  draft: { background: string; hash: string } | null;
};
export type WorldbgFilter = { status: InboxStatus | null; starred: boolean; query: string };
const worldbgItem = (v: unknown): WorldbgItem => {
  const r = object(v);
  return {
    id: string(r.id),
    createdAt: count(r.createdAt),
    pseudonym: string(r.pseudonym),
    length: count(r.length),
    firstLine: string(r.firstLine),
    status: status(r.status),
    starred: flag(r.starred),
    hasNote: flag(r.hasNote),
    adopted: flag(r.adopted),
    how: howOf(r.how),
  };
};
export class CocreationWorldbgClient {
  private readonly request: (path: string, body: Record<string, unknown>) => Promise<unknown>;
  constructor(request: (path: string, body: Record<string, unknown>) => Promise<unknown>) {
    this.request = request;
  }
  async list(filter: WorldbgFilter, before: InboxCursor | null) {
    const r = object(
      await this.request('worldbg/list', {
        status: filter.status,
        starred: filter.starred ? true : null,
        query: filter.query.trim() === '' ? null : filter.query.trim(),
        before,
      }),
    );
    const next = r.next === null ? null : object(r.next);
    return {
      items: rows(r.items).map(worldbgItem),
      next: next ? ({ createdAt: count(next.createdAt), id: string(next.id) } satisfies InboxCursor) : null,
      newCount: count(r.newCount),
    };
  }
  async detail(id: string): Promise<WorldbgDetail> {
    const r = object(await this.request('worldbg/detail', { id }));
    const draft = r.draft === null ? null : object(r.draft);
    return {
      ...worldbgItem(r),
      text: string(r.text),
      adminNote: r.adminNote === null ? null : string(r.adminNote),
      adoptedAt: r.adoptedAt === null ? null : count(r.adoptedAt),
      processedAt: r.processedAt === null ? null : count(r.processedAt),
      paidPoints: count(r.paidPoints),
      draft: draft ? { background: string(draft.background), hash: string(draft.hash) } : null,
    };
  }
  async setStatus(ids: string[], next: InboxStatus) {
    const r = object(await this.request('worldbg/set-status', { ids, status: next }));
    return { updated: count(r.updated), status: status(r.status) };
  }
  async star(id: string, starred: boolean) {
    flag(object(await this.request('worldbg/star', { id, starred })).starred);
  }
  /** 不采纳 / 复制 / 标为已处理; `how: null` takes the mark off. */
  async mark(id: string, how: ItemHow | null) {
    const r = object(await this.request('worldbg/mark', { id, how }));
    return { status: status(r.status) };
  }
  /** 采纳: stamps the adoption and pays the author once (the answer says what the item has earned). */
  async adopt(id: string) {
    const r = object(await this.request('worldbg/adopt', { id }));
    return { paid: count(r.paid), status: status(r.status) };
  }
  async unadopt(id: string) {
    object(await this.request('worldbg/unadopt', { id }));
  }
  /** 保存草稿: the whole new 世界背景 of the cast draft, naming the digest of the text the box started from. Never publishes. */
  async addDraft(input: { id: string; base: string; text: string }) {
    const r = object(await this.request('worldbg/add-draft', input));
    return { duplicate: flag(r.duplicate), castRevision: count(r.castRevision) };
  }
}

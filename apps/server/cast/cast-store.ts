import { installCastHistory } from './cast-history-schema.ts';
import { isLegacyCastDoc, upgradeCastDoc } from './cast-upgrade.ts';
import { createHash, randomUUID } from 'node:crypto';
import {
  CAST_FILE_SCHEMA,
  type CastChange,
  type CastChangeRow,
  type CastChoice,
  type CastConflict,
  type CastDoc,
  type CastDraftRevisionKind,
  type CastFileProblem,
  type CastFileViewReport,
  type CastImportMode,
  type CastImportReason,
  type CastIssue,
  type CastRequestContext,
  type CastValidation,
  type CastView,
} from '../../../packages/contracts/web-cast.ts';
import { issueSentence } from '../../../packages/contracts/web-cast-text.ts';
import { DetailedError, ensure } from '../../../packages/domain/errors.ts';
import { webCharacterDeleted } from '../characters/web-character-deleted.ts';
import { castPromptHash } from '../generation/cast-prompt.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import {
  castFileBase,
  castViewReports,
  prepareCastFile,
  type NewCharacter,
  type PreparedCastFile,
} from './cast-file.ts';
import { diffCast, mergeCast, summarizeChanges } from './cast-import-merge.ts';
import { packCastDoc, pruneCastDocs, unpackCastDoc } from './cast-doc-store.ts';
import { castViewOf, emptyPicked, pickCastItems, unionPicked } from './cast-select.ts';
import {
  compileFullView,
  compileCastView,
  compileCastViewDetailed,
  castKnowledge,
  CAST_DROP_ORDER,
  type CastCompiled,
  type CastKnowledgeRow,
} from './cast-compile.ts';
import {
  canonicalCastJson,
  castEntryIds,
  freshCastId,
  isEmptyCastDoc,
  normalizeCastDoc,
  validateCastDoc,
  type CastCharacterLookup,
} from './cast-validation.ts';

/**
 * Storage of the cast (tables from 129_cast.sql): the one draft row and the append-only publications. Nothing here
 * reads or writes a player table (chats, memory, relationships, scenes, points, stats): publishing and rolling back are cast-only.
 */
type Store = Pick<BusinessStore, 'get' | 'all' | 'run' | 'transaction'>;
type ReadStore = Pick<BusinessStore, 'get' | 'all'>;

export const castDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export const castTablesExist = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_cast_draft'") &&
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_cast_publications'");

export interface CastDraft {
  revision: number;
  doc: CastDoc;
  digest: string;
  updatedAt: number;
}
export interface CastPublication {
  version: number;
  doc: CastDoc;
  digest: string;
  publishedAt: number;
  kind: 'publish' | 'rollback';
  fromVersion: number | null;
}
/** Counts only: what the audit and the version list say about a document. */
export interface CastCounts {
  characters: number;
  people: number;
  groups: number;
  stories: number;
  memes: number;
}
export const castCounts = (doc: CastDoc): CastCounts => ({
  characters: doc.characters.length,
  people: doc.people.length,
  groups: doc.groups.length,
  stories: doc.stories.length,
  memes: doc.memes.length,
});

const parse = (json: string): CastDoc => {
  // A stored document went through normalizeCastDoc before it was written; reading it back re-normalizes with its own ids.
  // A schema-1 document is upgraded in memory (cast-upgrade.ts); what is stored is never rewritten by a read.
  const parsed = JSON.parse(json) as unknown;
  const legacy = isLegacyCastDoc(parsed);
  const raw = upgradeCastDoc(parsed, { deriveIds: true });
  const doc = normalizeCastDoc(raw, { known: castEntryIds(raw as CastDoc), fresh: freshCastId, legacy });
  // A schema-2 document must read back byte for byte; an upgraded one is by construction a different spelling.
  if (!legacy) ensure(canonicalCastJson(doc) === json, 'CAST_STORED_DOC_INVALID');
  return doc;
};

export function readDraft(store: ReadStore): CastDraft {
  const row = store.get<{ revision: number; doc_json: string; updated_at: number }>(
    'SELECT revision,doc_json,updated_at FROM web_cast_draft WHERE singleton=1',
  );
  ensure(row, 'CAST_UNAVAILABLE');
  // A document over the row's own 300,000-character check lives in web_cast_docs (cast-doc-store.ts).
  const json = unpackCastDoc(store, row.doc_json);
  return {
    revision: row.revision,
    doc: parse(json),
    digest: castDigest(json),
    updatedAt: row.updated_at,
  };
}

const publication = (
  store: ReadStore,
  row: {
    version: number;
    doc_json: string;
    digest: string;
    published_at: number;
    kind: 'publish' | 'rollback';
    from_version: number | null;
  },
): CastPublication => {
  const json = unpackCastDoc(store, row.doc_json);
  ensure(castDigest(json) === row.digest, 'CAST_STORED_DOC_INVALID');
  return {
    version: row.version,
    doc: parse(json),
    digest: row.digest,
    publishedAt: row.published_at,
    kind: row.kind,
    fromVersion: row.from_version,
  };
};
export function latestPublication(store: ReadStore): CastPublication | null {
  const row = store.get<Parameters<typeof publication>[1]>(
    'SELECT * FROM web_cast_publications ORDER BY version DESC LIMIT 1',
  );
  return row ? publication(store, row) : null;
}
export function readPublication(store: ReadStore, version: number): CastPublication {
  const row = store.get<Parameters<typeof publication>[1]>(
    'SELECT * FROM web_cast_publications WHERE version=?',
    version,
  );
  ensure(row, 'NOT_FOUND');
  return publication(store, row);
}
export function listVersions(store: ReadStore) {
  return store
    .all<Parameters<typeof publication>[1]>('SELECT * FROM web_cast_publications ORDER BY version DESC')
    .map((row) => {
      const found = publication(store, row);
      return {
        version: found.version,
        kind: found.kind,
        fromVersion: found.fromVersion,
        digest: found.digest,
        publishedAt: found.publishedAt,
        counts: castCounts(found.doc),
      };
    });
}

/**
 * The character table as validation sees it. A character exists when it has a live template OR a saved draft (角色工作台's 新建角色):
 * a not-yet-live character may be in the cast (cards, stories, groups) and simply has no chat of its own, because castFreeze only
 * runs for a character that chats, and a chat needs the live template. A draft that is later discarded (and never went live)
 * makes the character missing again, which blocks the next publish.
 */
export const characterLookup = (store: ReadStore): CastCharacterLookup => ({
  exists: (id) =>
    !!store.get('SELECT 1 FROM character_templates WHERE id=?', id) ||
    (!!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_character_drafts'") &&
      !!store.get('SELECT 1 FROM web_character_drafts WHERE character_id=?', id)),
  deleted: (id) => webCharacterDeleted(store as BusinessStore, id),
});

export function validateDraft(store: ReadStore, mode: 'draft' | 'publish'): CastValidation {
  return validateCastDoc(readDraft(store).doc, mode, characterLookup(store));
}

/** Compare-and-swap on the revision: a stale revision is refused with the current one. */
export function saveDraft(store: Store, now: number, expectedRevision: unknown, input: unknown, by?: DraftWriter) {
  ensure(Number.isSafeInteger(expectedRevision) && Number(expectedRevision) > 0, 'INVALID_REQUEST');
  return store.transaction(() => {
    const current = readDraft(store);
    if (current.revision !== expectedRevision)
      throw new DetailedError('CAST_REVISION_CONFLICT', { currentRevision: current.revision });
    const doc = normalizeCastDoc(input, { known: castEntryIds(current.doc), fresh: freshCastId });
    const validation = validateCastDoc(doc, 'draft', characterLookup(store));
    if (validation.errors.length) throw new DetailedError('CAST_INVALID', { issues: validation.errors });
    return writeDraft(store, now, current.revision, doc, validation, { kind: 'save', by });
  });
}
/** Who wrote a draft revision (the console shows a mark and a label, never these). Either may be absent for a write with no session. */
export interface DraftWriter {
  memberId?: string | null;
  sessionId?: string | null;
}
interface WriteMeta {
  kind: Exclude<CastDraftRevisionKind, 'baseline'>;
  by?: DraftWriter | undefined;
  fromRevision?: number | undefined;
}
/** At least 200 revisions are always kept (the trigger of the history step enforces the floor); the business object prunes what is older than KEEP. */
export const CAST_HISTORY_KEEP = 300;
/** Reads answer from here: a database where the history step has not run yet has no history (never an error). */
const historyTable = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_cast_draft_revisions'");

function writeDraft(
  store: Store,
  now: number,
  revision: number,
  doc: CastDoc,
  validation: CastValidation,
  meta: WriteMeta = { kind: 'save' },
) {
  const json = canonicalCastJson(doc);
  // The history is a digest-checked runtime step, not a migration; the first draft write on a database where it has not run
  // installs it (STOP WEB_CAST_HISTORY_SCHEMA_MISMATCH) before anything is written. A save, an import and a restore all end here.
  installCastHistory(store);
  const history = historyTable(store);
  // The revision being replaced is kept first - written once, here, when the draft predates the history.
  if (history && !store.get('SELECT 1 FROM web_cast_draft_revisions WHERE revision=?', revision)) {
    const was = store.get<{ doc_json: string; updated_at: number }>(
      'SELECT doc_json,updated_at FROM web_cast_draft WHERE singleton=1',
    );
    ensure(was, 'CAST_UNAVAILABLE');
    store.run(
      `INSERT INTO web_cast_draft_revisions(revision,doc_json,digest,kind,from_revision,member_id,session_id,created_at)
       VALUES (?,?,?,'baseline',NULL,NULL,NULL,?)`,
      revision,
      was.doc_json,
      castDigest(unpackCastDoc(store, was.doc_json)),
      was.updated_at,
    );
  }
  const packed = packCastDoc(store, now, json);
  const changed = store.run(
    'UPDATE web_cast_draft SET revision=revision+1,doc_json=?,updated_at=? WHERE singleton=1 AND revision=?',
    packed,
    now,
    revision,
  );
  ensure(changed.changes === 1, 'CAST_REVISION_CONFLICT');
  if (history) {
    store.run(
      `INSERT INTO web_cast_draft_revisions(revision,doc_json,digest,kind,from_revision,member_id,session_id,created_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      revision + 1,
      packed,
      castDigest(json),
      meta.kind,
      meta.fromRevision ?? null,
      meta.by?.memberId ?? null,
      meta.by?.sessionId ?? null,
      now,
    );
    store.run('DELETE FROM web_cast_draft_revisions WHERE revision<=?', revision + 1 - CAST_HISTORY_KEEP);
  }
  pruneCastDocs(store);
  return { revision: revision + 1, digest: castDigest(json), counts: castCounts(doc), validation };
}

export interface DraftRevision {
  revision: number;
  kind: CastDraftRevisionKind;
  fromRevision: number | null;
  memberId: string | null;
  sessionId: string | null;
  createdAt: number;
  digest: string;
  doc: CastDoc;
}
type RevisionRow = {
  revision: number;
  doc_json: string;
  digest: string;
  kind: CastDraftRevisionKind;
  from_revision: number | null;
  member_id: string | null;
  session_id: string | null;
  created_at: number;
};
/**
 * One revision of the draft: from the history, or - the draft as it stands, when the history has no row for it yet (a draft that
 * has not been written since the history step) - the draft itself, as a baseline. Null when it is not there (pruned, never existed).
 */
export function readDraftRevision(store: ReadStore, revision: number): DraftRevision | null {
  const row = historyTable(store)
    ? store.get<RevisionRow>('SELECT * FROM web_cast_draft_revisions WHERE revision=?', revision)
    : undefined;
  if (row) {
    const json = unpackCastDoc(store, row.doc_json);
    ensure(castDigest(json) === row.digest, 'CAST_STORED_DOC_INVALID');
    return {
      revision: row.revision,
      kind: row.kind,
      fromRevision: row.from_revision,
      memberId: row.member_id,
      sessionId: row.session_id,
      createdAt: row.created_at,
      digest: row.digest,
      doc: parse(json),
    };
  }
  const draft = readDraft(store);
  if (draft.revision !== revision) return null;
  return {
    revision,
    kind: 'baseline',
    fromRevision: null,
    memberId: null,
    sessionId: null,
    createdAt: draft.updatedAt,
    digest: draft.digest,
    doc: draft.doc,
  };
}
/** The newest revisions' metadata (no documents), newest first; the draft itself leads when the history has no row for it yet. */
export function listDraftRevisions(store: ReadStore, limit: number) {
  const rows = historyTable(store)
    ? store.all<Omit<RevisionRow, 'doc_json'>>(
        `SELECT revision,digest,kind,from_revision,member_id,session_id,created_at FROM web_cast_draft_revisions
          ORDER BY revision DESC LIMIT ?`,
        limit,
      )
    : [];
  const draft = readDraft(store);
  const lead =
    rows[0]?.revision === draft.revision
      ? []
      : [
          {
            revision: draft.revision,
            digest: draft.digest,
            kind: 'baseline' as const,
            from_revision: null,
            member_id: null,
            session_id: null,
            created_at: draft.updatedAt,
          },
        ];
  return { currentRevision: draft.revision, rows: [...lead, ...rows].slice(0, limit) };
}

export interface PublishOutcome {
  version: number;
  digest: string;
  kind: 'publish' | 'rollback';
  fromVersion: number | null;
  counts: CastCounts;
  warnings: number;
}
function appendPublication(
  store: Store,
  now: number,
  doc: CastDoc,
  kind: 'publish' | 'rollback',
  fromVersion: number | null,
  warnings: number,
): PublishOutcome {
  const json = canonicalCastJson(doc);
  const version = store.get<{ v: number }>('SELECT coalesce(max(version),0)+1 v FROM web_cast_publications')?.v ?? 1;
  store.run(
    'INSERT INTO web_cast_publications(version,doc_json,digest,published_at,kind,from_version) VALUES (?,?,?,?,?,?)',
    version,
    packCastDoc(store, now, json),
    castDigest(json),
    now,
    kind,
    fromVersion,
  );
  return { version, digest: castDigest(json), kind, fromVersion, counts: castCounts(doc), warnings };
}

/** The whole draft becomes the next version. The caller names the draft revision it looked at. */
export function publishDraft(store: Store, now: number, expectedRevision: unknown): PublishOutcome {
  ensure(Number.isSafeInteger(expectedRevision) && Number(expectedRevision) > 0, 'INVALID_REQUEST');
  return store.transaction(() => {
    const draft = readDraft(store);
    if (draft.revision !== expectedRevision)
      throw new DetailedError('CAST_REVISION_CONFLICT', { currentRevision: draft.revision });
    const validation = validateCastDoc(draft.doc, 'publish', characterLookup(store));
    if (draft.doc.characters.length === 0) validation.errors.push({ code: 'CAST_EMPTY', path: 'doc.characters' });
    if (validation.errors.length) throw new DetailedError('CAST_PUBLISH_BLOCKED', { issues: validation.errors });
    return appendPublication(store, now, draft.doc, 'publish', null, validation.warnings.length);
  });
}

/**
 * Republishes an old version's document as a NEW version (kind=rollback, from_version = the old one). The old document is checked
 * again for everything except whether its characters still exist: a rollback is the emergency lever, and a character that was
 * deleted since can never be chatted with, so it only costs its card in the others' views (counted in `warnings`).
 */
export function rollbackTo(store: Store, now: number, version: unknown): PublishOutcome {
  ensure(Number.isSafeInteger(version) && Number(version) > 0, 'INVALID_REQUEST');
  return store.transaction(() => {
    const old = readPublication(store, Number(version));
    const validation = validateCastDoc(old.doc, 'publish', characterLookup(store));
    const blocking = validation.errors.filter(
      (e) => e.code !== 'CAST_CHARACTER_MISSING' && e.code !== 'CAST_CHARACTER_DELETED',
    );
    if (blocking.length) throw new DetailedError('CAST_PUBLISH_BLOCKED', { issues: blocking });
    return appendPublication(
      store,
      now,
      old.doc,
      'rollback',
      old.version,
      validation.warnings.length + validation.errors.length - blocking.length,
    );
  });
}

/** Replace the draft with a document built from the published characters (see cast-import.ts); CAS on the revision. */
export function replaceDraftWithImport(
  store: Store,
  now: number,
  input: { expectedRevision: unknown; overwrite: boolean },
  build: () => CastDoc,
  by?: DraftWriter,
) {
  ensure(Number.isSafeInteger(input.expectedRevision) && Number(input.expectedRevision) > 0, 'INVALID_REQUEST');
  return store.transaction(() => {
    const current = readDraft(store);
    if (current.revision !== input.expectedRevision)
      throw new DetailedError('CAST_REVISION_CONFLICT', { currentRevision: current.revision });
    if (!isEmptyCastDoc(current.doc)) ensure(input.overwrite, 'CAST_DRAFT_NOT_EMPTY');
    const doc = build();
    const validation = validateCastDoc(doc, 'draft', characterLookup(store));
    if (validation.errors.length) throw new DetailedError('CAST_INVALID', { issues: validation.errors });
    return writeDraft(store, now, current.revision, doc, validation, { kind: 'import', by });
  });
}

/**
 * Change the draft by a function of the current document (the profile import's merge), inside the caller's transaction.
 * Compare-and-swap on the revision; the result is normalized and validated like any save. Returns null when the merge changed
 * nothing, so an import of the same files writes no revision.
 */
export function mergeCastDraft(
  store: Store,
  now: number,
  expectedRevision: unknown,
  merge: (current: CastDoc) => CastDoc,
  by?: DraftWriter,
) {
  ensure(Number.isSafeInteger(expectedRevision) && Number(expectedRevision) > 0, 'INVALID_REQUEST');
  return store.transaction(() => {
    const current = readDraft(store);
    if (current.revision !== expectedRevision)
      throw new DetailedError('CAST_REVISION_CONFLICT', { currentRevision: current.revision });
    const doc = normalizeCastDoc(merge(structuredClone(current.doc)), {
      known: castEntryIds(current.doc),
      fresh: freshCastId,
    });
    if (canonicalCastJson(doc) === canonicalCastJson(current.doc)) return null;
    const validation = validateCastDoc(doc, 'draft', characterLookup(store));
    if (validation.errors.length) throw new DetailedError('CAST_INVALID', { issues: validation.errors });
    return writeDraft(store, now, current.revision, doc, validation, { kind: 'import', by });
  });
}

export interface CastCompilePreview extends CastCompiled {
  source: { kind: 'draft'; revision: number } | { kind: 'published'; version: number };
  size: number;
  knowledge: CastKnowledgeRow[];
  /** The documented order in which a view over the cap gives things up (for the console to show). */
  dropOrder: readonly string[];
}
/** The view of one character from the draft or from a given (default: the latest) published version. */
export function compilePreview(
  store: ReadStore,
  characterId: string,
  source: { kind: 'draft' } | { kind: 'published'; version?: number },
): CastCompilePreview {
  let doc: CastDoc, label: CastCompilePreview['source'];
  if (source.kind === 'draft') {
    const draft = readDraft(store);
    doc = draft.doc;
    label = { kind: 'draft', revision: draft.revision };
  } else {
    const found = source.version === undefined ? latestPublication(store) : readPublication(store, source.version);
    ensure(found, 'NOT_FOUND');
    doc = found.doc;
    label = { kind: 'published', version: found.version };
  }
  const compiled = compileCastViewDetailed(doc, characterId);
  return {
    ...compiled,
    source: label,
    size: JSON.stringify(compiled.view).length,
    knowledge: castKnowledge(doc, characterId),
    dropOrder: CAST_DROP_ORDER,
  };
}

/** Is the cast context switched on for this store (CAST_CONTEXT_ENABLED, set by the business object)? */
export const castContextEnabled = (store: object) => (store as { castContext?: boolean }).castContext === true;

/**
 * What an operation freezes at its first text claim: the compiled view of the LATEST publication for this character, with the
 * publication version and the digest of the view's JSON - or null (the switch is off, nothing is published, or the character is
 * not in the published cast), in which case all three snapshot columns stay NULL.
 */
export function castFreeze(
  store: ReadStore,
  characterId: string,
): { version: number; json: string; digest: string } | null {
  if (!castContextEnabled(store) || !castTablesExist(store)) return null;
  const latest = latestPublication(store);
  if (!latest || !latest.doc.characters.some((c) => c.characterId === characterId)) return null;
  const json = JSON.stringify(compileCastView(latest.doc, characterId));
  return { version: latest.version, json, digest: castDigest(json) };
}

/** request.cast from a frozen snapshot: the view is read back from the frozen JSON, never recompiled. */
export function castRequestContext(snapshot: {
  cast_version?: number | null;
  cast_json?: string | null;
  cast_digest?: string | null;
}): CastRequestContext | undefined {
  if (snapshot.cast_json === null || snapshot.cast_json === undefined) return undefined;
  ensure(
    typeof snapshot.cast_version === 'number' &&
      typeof snapshot.cast_digest === 'string' &&
      castDigest(snapshot.cast_json) === snapshot.cast_digest,
    'WEB_V7_CAST_INVALID',
  );
  return {
    version: snapshot.cast_version,
    digest: snapshot.cast_digest,
    promptHash: castPromptHash(),
    view: JSON.parse(snapshot.cast_json) as CastView,
  };
}

/** The cast document a 预演 reads and its version: the latest publication or the draft. It must have the character. */
function previewCastDoc(store: ReadStore, characterId: string, source: 'published' | 'draft') {
  ensure(castTablesExist(store), 'CAST_UNAVAILABLE');
  let doc: CastDoc, version: number;
  if (source === 'draft') {
    const draft = readDraft(store);
    doc = draft.doc;
    version = draft.revision;
  } else {
    const latest = latestPublication(store);
    ensure(latest, 'CAST_NOT_PUBLISHED');
    doc = latest.doc;
    version = latest.version;
  }
  ensure(
    doc.characters.some((c) => c.characterId === characterId),
    'CAST_CHARACTER_NOT_IN_CAST',
  );
  return { doc, version };
}

/** Preview: the same compile as production, from the published cast, the draft, or none. */
export function castForPreview(
  store: ReadStore,
  characterId: string,
  source: 'none' | 'published' | 'draft',
): CastRequestContext | undefined {
  if (source === 'none') return undefined;
  const { doc, version } = previewCastDoc(store, characterId, source);
  const json = JSON.stringify(compileCastView(doc, characterId));
  return {
    version,
    digest: castDigest(json),
    promptHash: castPromptHash(),
    view: JSON.parse(json) as CastView,
  };
}

/**
 * For a 预演 that selects its cast per turn (新+档案+梗, or 自然度新版), the items of the character's FULL view that any turn may select:
 * the union of what each window of player messages (latest first) selects. A run keeps this pool, and each turn selects its own
 * context from it, so the run is frozen without carrying a whole cast of hundreds of stories.
 */
export function castPoolForPreview(
  store: ReadStore,
  characterId: string,
  windows: readonly (readonly string[])[],
  source: 'published' | 'draft',
): CastRequestContext {
  const { doc, version } = previewCastDoc(store, characterId, source);
  const full = compileFullView(doc, characterId);
  let picked = emptyPicked();
  for (const window of windows) picked = unionPicked(picked, pickCastItems(full, window));
  const json = JSON.stringify(castViewOf(full, picked));
  return {
    version,
    digest: castDigest(json),
    promptHash: castPromptHash(),
    view: JSON.parse(json) as CastView,
  };
}

/** An id for a character created by a cast file: the form 新建角色 uses (`role-` and 8 hex), free in every place an id lives. */
export function newCharacterId(store: ReadStore, taken: Set<string>): string {
  const lookup = characterLookup(store);
  for (;;) {
    const id = `role-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    if (!taken.has(id) && !lookup.exists(id) && !lookup.deleted(id)) {
      taken.add(id);
      return id;
    }
  }
}
const prepareFor = (store: ReadStore, draft: CastDraft, file: unknown): PreparedCastFile => {
  const taken = new Set<string>();
  return prepareCastFile(file, {
    current: draft.doc,
    known: castEntryIds(draft.doc),
    lookup: characterLookup(store),
    newId: () => newCharacterId(store, taken),
  });
};

/** What importing this file would do to the current draft - nothing is saved, no character is created. */
export function previewCastFile(store: ReadStore, file: unknown) {
  const draft = readDraft(store);
  const { doc: _doc, ...prepared } = prepareFor(store, draft, file);
  return { revision: draft.revision, digest: draft.digest, ...prepared };
}

/** Characters the file may name that the real table does not have: they stop the import, they are not a "publish blocker". */
const MISSING = new Set(['CAST_CHARACTER_MISSING', 'CAST_CHARACTER_DELETED']);

export interface CastImportPlan {
  /** 合并 against the revision the file was exported from, or 整份替换 of the draft. */
  mode: CastImportMode;
  reason: CastImportReason;
  /** The revision the file names (schema 3), merged against or not. */
  baseRevision: number | null;
  /** What the draft becomes; null when the file could not be read. */
  doc: CastDoc | null;
  created: NewCharacter[];
  problems: CastFileProblem[];
  publishBlockers: CastFileProblem[];
  warnings: CastFileProblem[];
  /** The summary draft → doc: per kind the names (never ids) that are added, changed and removed. */
  rows: CastChangeRow[];
  changes: CastChange[];
  /** 整份替换 only: what the replacement removes and what it overwrites. */
  replace: { removed: CastChange[]; overwritten: CastChange[] } | null;
  conflicts: CastConflict[];
  /** The conflict keys with no resolution yet. */
  unresolved: string[];
  views: CastFileViewReport[];
  /** The result is the draft as it is. */
  unchanged: boolean;
  /** Nothing in the file or the merged result stops the import (conflicts are resolved separately). */
  importable: boolean;
}

/**
 * What importing this file would do to this draft, written nowhere. A schema-3 file names the draft it was exported from; when the
 * history still has that revision with that digest, the file is merged against it (cast-import-merge.ts). Otherwise - schema 1 or 2,
 * written by hand, pruned, a digest that does not match - it replaces the whole draft.
 */
export function planCastImport(
  store: ReadStore,
  draft: CastDraft,
  file: unknown,
  resolutions: Readonly<Record<string, CastChoice | undefined>> = {},
): CastImportPlan {
  const declared = castFileBase(file);
  let base: DraftRevision | null = null;
  let reason: CastImportReason = 'no-base';
  if (declared) {
    const found = readDraftRevision(store, declared.revision);
    if (!found) reason = 'pruned';
    else if (found.digest !== declared.digest) reason = 'digest';
    else {
      base = found;
      reason = 'base-found';
    }
  } else if (typeof file === 'object' && file !== null && (file as { schema?: unknown }).schema !== CAST_FILE_SCHEMA)
    reason = 'schema';
  const taken = new Set<string>();
  const prepared = prepareCastFile(file, {
    current: draft.doc,
    known: base ? new Set([...castEntryIds(draft.doc), ...castEntryIds(base.doc)]) : castEntryIds(draft.doc),
    lookup: characterLookup(store),
    newId: () => newCharacterId(store, taken),
  });
  const common = {
    reason,
    baseRevision: declared?.revision ?? null,
    created: prepared.created,
    views: [] as CastFileViewReport[],
    conflicts: [] as CastConflict[],
    unresolved: [] as string[],
    rows: [] as CastChangeRow[],
    changes: [] as CastChange[],
    replace: null,
    unchanged: false,
  };
  if (!base) {
    const mode: CastImportMode = 'replace';
    if (!prepared.doc || !prepared.summary)
      return {
        ...common,
        mode,
        doc: null,
        problems: prepared.problems,
        publishBlockers: prepared.publishBlockers,
        warnings: prepared.warnings,
        importable: false,
      };
    const changes = diffCast(draft.doc, prepared.doc);
    return {
      ...common,
      mode,
      doc: prepared.doc,
      problems: prepared.problems,
      publishBlockers: prepared.publishBlockers,
      warnings: prepared.warnings,
      rows: summarizeChanges(changes),
      changes,
      replace: {
        removed: changes.filter((c) => c.op === 'removed'),
        overwritten: changes.filter((c) => c.op === 'changed'),
      },
      views: prepared.views,
      unchanged: prepared.summary.unchanged,
      importable: prepared.importable,
    };
  }

  // 合并. A file that cannot be read as a document stops here with its own problems.
  const problems: CastFileProblem[] = [],
    warnings: CastFileProblem[] = [],
    publishBlockers: CastFileProblem[] = [];
  const note = (list: CastFileProblem[], about: CastDoc | null, code: string, path: string) => {
    const { who, text } = issueSentence(about, code, path);
    list.push({ code, path, who, text });
  };
  if (!prepared.doc)
    return {
      ...common,
      mode: 'merge',
      doc: null,
      problems: prepared.problems,
      publishBlockers,
      warnings,
      importable: false,
    };
  const merged = mergeCast(base.doc, draft.doc, prepared.doc, resolutions);
  let doc: CastDoc;
  try {
    doc = normalizeCastDoc(merged.doc, { known: castEntryIds(merged.doc), fresh: freshCastId });
  } catch (error) {
    if (!(error instanceof DetailedError) || error.code !== 'CAST_INVALID') throw error;
    for (const issue of (error.detail.issues ?? []) as CastIssue[]) note(problems, merged.doc, issue.code, issue.path);
    return {
      ...common,
      mode: 'merge',
      doc: null,
      problems,
      publishBlockers,
      warnings,
      conflicts: merged.conflicts,
      unresolved: merged.unresolved,
      importable: false,
    };
  }
  for (const entry of prepared.warnings)
    if (entry.code === 'CAST_FILE_OLD_FORMAT' || entry.code === 'CAST_FILE_WORKBENCH_IGNORED') warnings.push(entry);
  // The characters of `new:` keys do not exist yet; the real table is asked again after they are created.
  const made = new Set(prepared.created.filter((c) => !c.matched).map((c) => c.id));
  const real = characterLookup(store);
  const lookup: CastCharacterLookup = {
    exists: (id) => made.has(id) || real.exists(id),
    deleted: (id) => real.deleted(id),
  };
  const asDraft = validateCastDoc(doc, 'draft', lookup);
  for (const issue of asDraft.errors) note(problems, doc, issue.code, issue.path);
  for (const issue of asDraft.warnings) if (!MISSING.has(issue.code)) note(warnings, doc, issue.code, issue.path);
  const have = new Set(problems.map((p) => `${p.code}\n${p.path}`));
  for (const issue of validateCastDoc(doc, 'publish', lookup).errors)
    if (!have.has(`${issue.code}\n${issue.path}`))
      note(MISSING.has(issue.code) ? problems : publishBlockers, doc, issue.code, issue.path);
  if (!doc.characters.length) note(publishBlockers, doc, 'CAST_EMPTY', 'doc.characters');
  const changes = diffCast(draft.doc, doc);
  return {
    ...common,
    mode: 'merge',
    doc,
    problems,
    publishBlockers,
    warnings,
    rows: summarizeChanges(changes),
    changes,
    conflicts: merged.conflicts,
    unresolved: merged.unresolved,
    views: problems.length ? [] : castViewReports(doc),
    unchanged: canonicalCastJson(doc) === canonicalCastJson(draft.doc),
    importable: problems.length === 0,
  };
}

/** The merge preview of the console: the plan, read-only. The same function the import runs, so the two can never disagree. */
export function previewCastImport(store: ReadStore, file: unknown, resolutions: Record<string, CastChoice> = {}) {
  const draft = readDraft(store);
  const { doc: _doc, created, ...rest } = planCastImport(store, draft, file, resolutions);
  return {
    revision: draft.revision,
    digest: draft.digest,
    ...rest,
    created: created.map((c) => ({ name: c.name, matched: c.matched })),
  };
}

/**
 * The cast file import (a three-way merge), all in the caller's one transaction: the revision is
 * compared first, the file is read against the draft (merged with the revision it was exported from, or replacing the draft when
 * that revision is not in the history), every conflict must have a resolution, the draft characters of every `new:` key are created
 * (by `create`, the 新建角色 route), and the draft is saved. Any refusal after the first character was created rolls all of it
 * back. A file that says what the draft already says writes nothing. It never publishes anything and never reads or writes a player table.
 */
export function importCastFile(
  store: Store,
  now: number,
  input: {
    expectedRevision: unknown;
    file: unknown;
    resolutions?: Record<string, CastChoice>;
    create: (character: NewCharacter) => void;
    by?: DraftWriter | undefined;
  },
) {
  ensure(Number.isSafeInteger(input.expectedRevision) && Number(input.expectedRevision) > 0, 'INVALID_REQUEST');
  return store.transaction(() => {
    const current = readDraft(store);
    if (current.revision !== input.expectedRevision)
      throw new DetailedError('CAST_REVISION_CONFLICT', { currentRevision: current.revision });
    const resolutions = input.resolutions ?? {};
    const plan = planCastImport(store, current, input.file, resolutions);
    if (!plan.importable || !plan.doc) throw new DetailedError('CAST_FILE_INVALID', { issues: plan.problems });
    const known = new Set(plan.conflicts.map((c) => c.key));
    ensure(
      Object.keys(resolutions).every((key) => known.has(key)),
      'CAST_RESOLUTION_UNKNOWN',
    );
    if (plan.unresolved.length) throw new DetailedError('CAST_CONFLICTS_UNRESOLVED', { count: plan.unresolved.length });
    const created = plan.created.filter((c) => !c.matched);
    for (const character of created) input.create(character);
    const counts = castCounts(plan.doc);
    const extra = { mode: plan.mode, reason: plan.reason, conflicts: plan.conflicts.length };
    if (plan.unchanged)
      return { revision: current.revision, digest: current.digest, counts, created: 0, unchanged: true, ...extra };
    // The characters now exist, so the real table is asked again - the same check a normal save makes.
    const validation = validateCastDoc(plan.doc, 'draft', characterLookup(store));
    if (validation.errors.length) throw new DetailedError('CAST_INVALID', { issues: validation.errors });
    const saved = writeDraft(store, now, current.revision, plan.doc, validation, { kind: 'import', by: input.by });
    return {
      revision: saved.revision,
      digest: saved.digest,
      counts: saved.counts,
      created: created.length,
      unchanged: false,
      ...extra,
    };
  });
}

/**
 * 恢复到这一稿: an older revision of the draft is copied into the draft as a NEW revision (compare-and-swap on the
 * current one; the history itself is never rewritten). It is checked like any save and it never publishes.
 */
export function restoreDraftRevision(
  store: Store,
  now: number,
  input: { expectedRevision: unknown; revision: unknown; by?: DraftWriter | undefined },
) {
  ensure(Number.isSafeInteger(input.expectedRevision) && Number(input.expectedRevision) > 0, 'INVALID_REQUEST');
  ensure(Number.isSafeInteger(input.revision) && Number(input.revision) > 0, 'INVALID_REQUEST');
  return store.transaction(() => {
    const current = readDraft(store);
    if (current.revision !== input.expectedRevision)
      throw new DetailedError('CAST_REVISION_CONFLICT', { currentRevision: current.revision });
    const old = readDraftRevision(store, input.revision as number);
    ensure(old, 'CAST_REVISION_NOT_FOUND');
    if (old.digest === current.digest)
      return {
        revision: current.revision,
        digest: current.digest,
        counts: castCounts(current.doc),
        unchanged: true,
        from: old.revision,
      };
    const validation = validateCastDoc(old.doc, 'draft', characterLookup(store));
    if (validation.errors.length) throw new DetailedError('CAST_INVALID', { issues: validation.errors });
    const saved = writeDraft(store, now, current.revision, old.doc, validation, {
      kind: 'restore',
      by: input.by,
      fromRevision: old.revision,
    });
    return {
      revision: saved.revision,
      digest: saved.digest,
      counts: saved.counts,
      unchanged: false,
      from: old.revision,
    };
  });
}

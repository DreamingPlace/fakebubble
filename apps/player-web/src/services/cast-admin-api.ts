import type {
  CastChange,
  CastChangeRow,
  CastChoice,
  CastConflict,
  CastDoc,
  CastDraftRevisionRow,
  CastFileProblem,
  CastFileSummary,
  CastFileViewReport,
  CastIssue,
  CastImportMode,
  CastImportReason,
  CastKnowledge,
  CastRequestContext,
  CastValidation,
} from '../../../../packages/contracts/web-cast.ts';
import type {
  MemeImportPreview,
  MemeListInput,
  MemeListView,
  MemeQueueView,
} from '../../../../packages/contracts/web-memes.ts';

/** An upload as the server reads it: a CSV or pasted rows as text, or the bytes of a .xlsx as base64. */
export type MemeUploadPayload = { kind: 'text'; text: string } | { kind: 'xlsx'; base64: string };
import { InviteLocalApiError } from './invite-local-api.ts';

/** Client for 关系与故事 (the Part 24a cast API). Requests go through the admin session; the server checks every permission. */
export type CastCounts = { characters: number; people: number; groups: number; stories: number; memes: number };
export type CastDraftResult = {
  revision: number;
  digest: string;
  updatedAt: number;
  doc: CastDoc;
  counts: CastCounts;
  validation: CastValidation;
};
export type CastVersion = {
  version: number;
  kind: 'publish' | 'rollback';
  fromVersion: number | null;
  digest: string;
  publishedAt: number;
  counts: CastCounts;
};
export type CastVersionsResult = { versions: CastVersion[]; latest: number | null };
export type CastSaveResult = { revision: number; digest: string; counts: CastCounts; validation: CastValidation };
export type CastPublishResult = {
  version: number;
  digest: string;
  kind: 'publish' | 'rollback';
  fromVersion: number | null;
  counts: CastCounts;
  warnings: number;
};
export type CastKnowledgeRow = { storyId: string; level: CastKnowledge; fromOverride: boolean };
const droppedCounts = (value: unknown): NonNullable<CastCompilePreviewResult['dropped']> => {
  const row = (value ?? {}) as Record<string, unknown>;
  const n = (key: string) => (typeof row[key] === 'number' && Number.isInteger(row[key]) ? (row[key] as number) : 0);
  return {
    memes: n('memes'),
    heardStories: n('heardStories'),
    groupStories: n('groupStories'),
    livedStories: n('livedStories'),
    relationTexts: n('relationTexts'),
  };
};
export type CastCompilePreviewResult = {
  source: { kind: 'draft'; revision: number } | { kind: 'published'; version: number };
  size: number;
  view: CastRequestContext['view'];
  knowledge: CastKnowledgeRow[];
  dropOrder: readonly string[];
  /** Part 65: what the cap left out of this view (counts); all zero while the view fits. */
  dropped?: { memes: number; heardStories: number; groupStories: number; livedStories: number; relationTexts: number };
};
/** What importing a cast file would do (nothing is saved); `created` lists the characters that would be made. */
export type CastImportPreview = {
  revision: number;
  importable: boolean;
  created: { name: string; matched: boolean }[];
  problems: CastFileProblem[];
  publishBlockers: CastFileProblem[];
  warnings: CastFileProblem[];
  summary: CastFileSummary | null;
  views: CastFileViewReport[];
};
export type CastImportResult = {
  revision: number;
  counts: CastCounts;
  created: number;
  unchanged: boolean;
  /** Part 24b-8: how the file went in (a merge or a whole replacement). */
  mode: CastImportMode | null;
};
/**
 * Part 24b-8: what importing a file would do (a dry run; nothing is saved). `mode` is 合并 (the file names a draft revision the
 * history still has) or 整份替换, and `reason` says why. Names in the rows and the conflicts, never ids; `conflicts[].key` is the stable
 * name of a conflict that the import's `resolutions` use.
 */
export type CastMergePreview = {
  revision: number;
  digest: string;
  mode: CastImportMode;
  reason: CastImportReason;
  baseRevision: number | null;
  importable: boolean;
  unchanged: boolean;
  created: { name: string; matched: boolean }[];
  problems: CastFileProblem[];
  publishBlockers: CastFileProblem[];
  warnings: CastFileProblem[];
  rows: CastChangeRow[];
  changes: CastChange[];
  replace: { removed: CastChange[]; overwritten: CastChange[] } | null;
  conflicts: CastConflict[];
  unresolved: string[];
  views: CastFileViewReport[];
};
export type CastDraftHistory = { currentRevision: number; revisions: CastDraftRevisionRow[]; more: boolean };
export type CastRevisionChanges = { revision: number; previous: number | null; changes: CastChange[] };
export type CastRestoreResult = { revision: number; from: number; unchanged: boolean };
export type CastRequest = (path: string, body: Record<string, unknown>) => Promise<unknown>;

const invalid = () => new Error('ADMIN_CAST_PROTOCOL_INVALID');
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
};
const int = (value: unknown) => {
  if (!Number.isSafeInteger(value)) throw invalid();
  return value as number;
};
const validation = (value: unknown): CastValidation => {
  const v = object(value);
  if (!Array.isArray(v.errors) || !Array.isArray(v.warnings)) throw invalid();
  return { errors: v.errors as CastIssue[], warnings: v.warnings as CastIssue[] };
};
const problems = (value: unknown): CastFileProblem[] => {
  if (!Array.isArray(value)) throw invalid();
  return value.map((raw) => {
    const p = object(raw);
    return {
      code: String(p.code),
      path: String(p.path),
      who: typeof p.who === 'string' ? p.who : null,
      text: String(p.text),
    };
  });
};
const counts = (value: unknown): CastCounts => {
  const c = object(value);
  return {
    characters: int(c.characters),
    people: int(c.people),
    groups: int(c.groups),
    stories: int(c.stories),
    memes: int(c.memes),
  };
};

/** The issues a CAST_INVALID / CAST_PUBLISH_BLOCKED answer carries: codes and id paths, never content. */
export function castIssues(error: unknown): CastIssue[] {
  if (!(error instanceof InviteLocalApiError)) return [];
  const issues = (error.detail as { issues?: unknown } | undefined)?.issues;
  return Array.isArray(issues)
    ? issues.filter((i): i is CastIssue => !!i && typeof i.code === 'string' && typeof i.path === 'string')
    : [];
}

export class CastAdminClient {
  private readonly send: CastRequest;
  private readonly newId: () => string;
  constructor(send: CastRequest, newId: () => string = () => globalThis.crypto.randomUUID()) {
    this.send = send;
    this.newId = newId;
  }
  async draft(): Promise<CastDraftResult> {
    const r = object(await this.send('draft', {}));
    return {
      revision: int(r.revision),
      digest: String(r.digest),
      updatedAt: int(r.updatedAt),
      doc: object(r.doc) as unknown as CastDoc,
      counts: counts(r.counts),
      validation: validation(r.validation),
    };
  }
  /** Part 37c-1: 网络梗, the shipped dictionary filtered and paged (cast.read). */
  async memesList(input: MemeListInput): Promise<MemeListView> {
    const r = object(await this.send('memes-list', { ...input }));
    if (!Array.isArray(r.entries) || !Array.isArray(r.years) || !Array.isArray(r.tags)) throw invalid();
    for (const key of ['matching', 'page', 'pages', 'total', 'on']) int(r[key]);
    return r as unknown as MemeListView;
  }
  /** Part 37c-1: switch entries on or off (cast.edit); `requestId` is fixed by the caller so a lost answer retries as the same request. */
  async memesSet(requestId: string, keys: readonly string[], enabled: boolean): Promise<{ changed: number }> {
    const r = object(await this.send('memes-set', { requestId, keys: [...keys], enabled }));
    return { changed: int(r.changed) };
  }
  // ---- Part 37c-1b: the editable library and the 待审 queue. Every write carries the caller's request id (idempotent). ----
  async memesQueue(): Promise<MemeQueueView> {
    const r = object(await this.send('memes-queue', {}));
    if (!Array.isArray(r.items)) throw invalid();
    int(r.pending);
    return r as unknown as MemeQueueView;
  }
  async memesAdd(
    requestId: string,
    input: { term: string; meaning: string; category: string; year: number | null },
  ): Promise<{ key: string }> {
    const r = object(await this.send('memes-add', { requestId, ...input }));
    return { key: String(r.key) };
  }
  async memesEdit(requestId: string, input: { key: string; meaning: string; category: string }) {
    await this.send('memes-edit', { requestId, ...input });
  }
  async memesRestoreOriginal(requestId: string, keys: readonly string[]): Promise<{ changed: number }> {
    return { changed: int(object(await this.send('memes-restore-original', { requestId, keys: [...keys] })).changed) };
  }
  async memesDelete(requestId: string, keys: readonly string[]): Promise<{ changed: number; own: number }> {
    const r = object(await this.send('memes-delete', { requestId, keys: [...keys] }));
    return { changed: int(r.changed), own: int(r.own) };
  }
  async memesRestore(requestId: string, keys: readonly string[]): Promise<{ changed: number }> {
    return { changed: int(object(await this.send('memes-restore', { requestId, keys: [...keys] })).changed) };
  }
  async memesImportPreview(upload: MemeUploadPayload): Promise<MemeImportPreview> {
    const r = object(await this.send('memes-import-preview', { upload }));
    if (!Array.isArray(r.rows)) throw invalid();
    return r as unknown as MemeImportPreview;
  }
  async memesImport(requestId: string, upload: MemeUploadPayload): Promise<{ queued: number }> {
    return { queued: int(object(await this.send('memes-import', { requestId, upload })).queued) };
  }
  async memesApprove(
    requestId: string,
    items: readonly { term: string; newTerm?: string; meaning: string; category: string }[],
  ): Promise<{ changed: number }> {
    return { changed: int(object(await this.send('memes-approve', { requestId, items: [...items] })).changed) };
  }
  async memesDismiss(requestId: string, terms: readonly string[]): Promise<{ changed: number }> {
    return { changed: int(object(await this.send('memes-dismiss', { requestId, terms: [...terms] })).changed) };
  }
  async versions(): Promise<CastVersionsResult> {
    const r = object(await this.send('versions', {}));
    if (!Array.isArray(r.versions)) throw invalid();
    return {
      versions: r.versions.map((raw) => {
        const v = object(raw);
        return {
          version: int(v.version),
          kind: v.kind === 'rollback' ? 'rollback' : 'publish',
          fromVersion: v.fromVersion === null ? null : int(v.fromVersion),
          digest: String(v.digest),
          publishedAt: int(v.publishedAt),
          counts: counts(v.counts),
        };
      }),
      latest: r.latest === null ? null : int(r.latest),
    };
  }
  /** Part 24b-7: one stored version's document, exactly as stored (read-only). */
  async version(version: number): Promise<{ version: number; digest: string; doc: CastDoc }> {
    const r = object(await this.send('version', { version }));
    return { version: int(r.version), digest: String(r.digest), doc: object(r.doc) as unknown as CastDoc };
  }
  async validate(): Promise<{ revision: number; validation: CastValidation }> {
    const r = object(await this.send('validate', {}));
    return { revision: int(r.revision), validation: validation(r.validation) };
  }
  async compilePreview(characterId: string, source: 'draft' | 'published'): Promise<CastCompilePreviewResult> {
    const r = object(await this.send('compile-preview', { characterId, source }));
    if (!Array.isArray(r.knowledge)) throw invalid();
    return {
      source: object(r.source) as CastCompilePreviewResult['source'],
      size: int(r.size),
      view: object(r.view) as unknown as CastCompilePreviewResult['view'],
      knowledge: r.knowledge as CastKnowledgeRow[],
      dropOrder: Array.isArray(r.dropOrder) ? (r.dropOrder as string[]) : [],
      dropped: droppedCounts(r.dropped),
    };
  }
  /** `requestId` is fixed by the caller so a lost answer can be retried as the same request. */
  async save(expectedRevision: number, doc: CastDoc, requestId = this.newId()): Promise<CastSaveResult> {
    const r = object(await this.send('save', { requestId, expectedRevision, doc }));
    return {
      revision: int(r.revision),
      digest: String(r.digest),
      counts: counts(r.counts),
      validation: validation(r.validation),
    };
  }
  async publish(expectedRevision: number, requestId = this.newId()): Promise<CastPublishResult> {
    return publishResult(await this.send('publish', { requestId, expectedRevision }));
  }
  async rollback(version: number, requestId = this.newId()): Promise<CastPublishResult> {
    return publishResult(await this.send('rollback', { requestId, version }));
  }
  /** The current draft as a cast file (the server builds it; the page only saves it). */
  async exportFile(): Promise<{ revision: number; file: Record<string, unknown> }> {
    const r = object(await this.send('export', {}));
    return { revision: int(r.revision), file: object(r.file) };
  }
  async importPreview(file: unknown): Promise<CastImportPreview> {
    const r = object(await this.send('import-preview', { file }));
    if (!Array.isArray(r.created) || !Array.isArray(r.views)) throw invalid();
    return {
      revision: int(r.revision),
      importable: r.importable === true,
      created: r.created.map((raw) => {
        const c = object(raw);
        return { name: String(c.name), matched: c.matched === true };
      }),
      problems: problems(r.problems),
      publishBlockers: problems(r.publishBlockers),
      warnings: problems(r.warnings),
      summary: r.summary === null ? null : (object(r.summary) as unknown as CastFileSummary),
      views: r.views as CastFileViewReport[],
    };
  }
  /** Part 24b-8: the merge preview, read-only. `resolutions` (conflict key → side) shows the result of the choices made so far. */
  async mergePreview(file: unknown, resolutions: Record<string, CastChoice> = {}): Promise<CastMergePreview> {
    const r = object(
      await this.send('merge-preview', Object.keys(resolutions).length ? { file, resolutions } : { file }),
    );
    for (const key of ['created', 'rows', 'changes', 'conflicts', 'unresolved', 'views'])
      if (!Array.isArray(r[key])) throw invalid();
    if (r.mode !== 'merge' && r.mode !== 'replace') throw invalid();
    return {
      revision: int(r.revision),
      digest: String(r.digest),
      mode: r.mode,
      reason: String(r.reason) as CastImportReason,
      baseRevision: r.baseRevision === null ? null : int(r.baseRevision),
      importable: r.importable === true,
      unchanged: r.unchanged === true,
      created: (r.created as unknown[]).map((raw) => {
        const c = object(raw);
        return { name: String(c.name), matched: c.matched === true };
      }),
      problems: problems(r.problems),
      publishBlockers: problems(r.publishBlockers),
      warnings: problems(r.warnings),
      rows: r.rows as CastChangeRow[],
      changes: r.changes as CastChange[],
      replace: r.replace === null ? null : (object(r.replace) as unknown as CastMergePreview['replace']),
      conflicts: r.conflicts as CastConflict[],
      unresolved: r.unresolved as string[],
      views: r.views as CastFileViewReport[],
    };
  }
  /** `requestId` is fixed by the caller so a lost answer can be retried as the same request. */
  async importFile(
    expectedRevision: number,
    file: unknown,
    requestId = this.newId(),
    resolutions: Record<string, CastChoice> = {},
  ): Promise<CastImportResult> {
    const r = object(
      await this.send('import-file', {
        requestId,
        expectedRevision,
        file,
        ...(Object.keys(resolutions).length ? { resolutions } : {}),
      }),
    );
    return {
      revision: int(r.revision),
      counts: counts(r.counts),
      created: int(r.created),
      unchanged: r.unchanged === true,
      mode: r.mode === 'merge' || r.mode === 'replace' ? r.mode : null,
    };
  }
  /** Part 24b-8: 草稿记录, the newest revisions of the draft (cast.read). */
  async history(): Promise<CastDraftHistory> {
    const r = object(await this.send('history', {}));
    if (!Array.isArray(r.revisions)) throw invalid();
    return {
      currentRevision: int(r.currentRevision),
      revisions: r.revisions as CastDraftRevisionRow[],
      more: r.more === true,
    };
  }
  /** The readable difference of one revision from the one before it. */
  async revisionChanges(revision: number): Promise<CastRevisionChanges> {
    const r = object(await this.send('history', { revision }));
    if (!Array.isArray(r.changes)) throw invalid();
    return {
      revision: int(r.revision),
      previous: r.previous === null ? null : int(r.previous),
      changes: r.changes as CastChange[],
    };
  }
  /** 恢复到这一稿: copies a revision into the draft as a new revision; never publishes. */
  async restore(expectedRevision: number, revision: number, requestId = this.newId()): Promise<CastRestoreResult> {
    const r = object(await this.send('restore', { requestId, expectedRevision, revision }));
    return { revision: int(r.revision), from: int(r.from), unchanged: r.unchanged === true };
  }
  async importLegacy(expectedRevision: number, requestId = this.newId()): Promise<CastSaveResult> {
    const r = object(await this.send('import-legacy', { requestId, expectedRevision, overwrite: false }));
    return {
      revision: int(r.revision),
      digest: String(r.digest),
      counts: counts(r.counts),
      validation: validation(r.validation),
    };
  }
}
const publishResult = (value: unknown): CastPublishResult => {
  const r = object(value);
  return {
    version: int(r.version),
    digest: String(r.digest),
    kind: r.kind === 'rollback' ? 'rollback' : 'publish',
    fromVersion: r.fromVersion === null ? null : int(r.fromVersion),
    counts: counts(r.counts),
    warnings: int(r.warnings),
  };
};

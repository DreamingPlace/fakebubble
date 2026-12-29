import type {
  CastChange,
  CastDoc,
  CastDraftBy,
  CastDraftRevisionKind,
  CastDraftRevisionRow,
} from '../../../packages/contracts/web-cast.ts';
import { nameInitial } from '../../../packages/contracts/name-initial.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { changeLine, diffCast } from './cast-import-merge.ts';
import { listDraftRevisions, readDraftRevision } from './cast-store.ts';

/**
 * 草稿记录 of 关系与故事, read from web_cast_draft_revisions (a runtime step, no migration). Every draft write - a save, a file import,
 * a restore - left one immutable row; this lists the newest ones and says who wrote each as a MARK: the member's place in the
 * 管理员与权限 order (the same colour and initial) and the label the owner gave them. Never an id, an email or a session id. Pure
 * reads; nothing here writes.
 */
export const CAST_HISTORY_SHOWN = 20;
const REMOVED_ADMIN = '已移除的管理员';
const UNKNOWN_ADMIN = '管理员';

function marks(store: BusinessStore) {
  const members = store.all<{ id: string; label: string }>(
    'SELECT id,label FROM web_admin_members ORDER BY created_at,id',
  );
  const bySession = new Map(
    store
      .all<{ session_id: string; member_id: string }>('SELECT session_id,member_id FROM web_admin_session_members')
      .map((row) => [row.session_id, row.member_id]),
  );
  return (memberId: string | null, sessionId: string | null): CastDraftBy => {
    const id = memberId ?? (sessionId ? bySession.get(sessionId) : undefined);
    if (!id) return { index: null, initial: '·', label: sessionId || memberId ? REMOVED_ADMIN : UNKNOWN_ADMIN };
    const index = members.findIndex((member) => member.id === id);
    if (index < 0) return { index: null, initial: '·', label: REMOVED_ADMIN };
    const label = members[index]!.label;
    return { index, initial: nameInitial(label), label };
  };
}

const LINE_BASELINE = '起点（这之前的改动没有记录）';
const LINE_NO_EARLIER = '更早的记录已清理';
const lead: Record<CastDraftRevisionKind, (from: number | null) => string> = {
  baseline: () => '',
  save: () => '',
  import: () => '导入文件 · ',
  restore: (from) => `恢复到 #${from ?? '?'} · `,
};

/** What a revision changed against the one before it (null: the one before it is gone). */
function against(store: BusinessStore, revision: number, doc: CastDoc, cache: Map<number, CastDoc | null>) {
  const before = revision - 1;
  if (!cache.has(before)) cache.set(before, readDraftRevision(store, before)?.doc ?? null);
  const earlier = cache.get(before)!;
  return earlier ? diffCast(earlier, doc) : null;
}

export function castHistory(store: BusinessStore) {
  const { currentRevision, rows } = listDraftRevisions(store, CAST_HISTORY_SHOWN + 1);
  const markOf = marks(store);
  const cache = new Map<number, CastDoc | null>();
  const revisions: CastDraftRevisionRow[] = rows.slice(0, CAST_HISTORY_SHOWN).map((row) => {
    const found = readDraftRevision(store, row.revision)!;
    cache.set(row.revision, found.doc);
    let summary: string;
    if (row.kind === 'baseline') summary = LINE_BASELINE;
    else {
      const changes = against(store, row.revision, found.doc, cache);
      summary = changes ? `${lead[row.kind](row.from_revision)}${changeLine(changes)}` : LINE_NO_EARLIER;
    }
    return {
      revision: row.revision,
      kind: row.kind,
      fromRevision: row.from_revision,
      createdAt: row.created_at,
      by: row.kind === 'baseline' ? null : markOf(row.member_id, row.session_id),
      summary,
      current: row.revision === currentRevision,
    };
  });
  return { currentRevision, revisions, more: rows.length > CAST_HISTORY_SHOWN };
}

/** The readable difference of one revision from the one before it, with before and after of every changed field. */
export function castRevisionChanges(
  store: BusinessStore,
  revision: number,
): { revision: number; previous: number | null; changes: CastChange[] } | null {
  const found = readDraftRevision(store, revision);
  if (!found) return null;
  const earlier = readDraftRevision(store, revision - 1);
  return {
    revision,
    previous: earlier ? earlier.revision : null,
    changes: earlier ? diffCast(earlier.doc, found.doc) : [],
  };
}

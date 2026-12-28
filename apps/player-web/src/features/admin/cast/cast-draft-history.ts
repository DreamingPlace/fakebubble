import { CAST_KIND_LABEL, type CastChange } from '../../../../../../packages/contracts/web-cast.ts';
import type { CastAdminClient, CastDraftHistory } from '../../../services/cast-admin-api.ts';
import { h } from '../../cocreation/h.ts';
import { byMark } from '../history/draft-history.ts';
import { historyList, type HistoryEntry } from '../history/history-list.ts';
import { diffGrid } from '../history/version-history.ts';
import { dateTimeText } from '../system-format.ts';
import { listState } from '../ui/list-state.ts';
import { statusBadge, type BadgeTone } from '../ui/status-badge.ts';

/**
 * 草稿记录 of 关系与故事: the newest 20 revisions of the cast DRAFT, newest first, from the immutable history that every
 * save, file import and restore writes. It is the console's shared list (history-list.ts), worded like the workbench's 草稿记录:
 * each row says who wrote it (the administrator's mark: colour and initial; the label is the hover tip), when and one line of
 * what changed; a row opens its readable difference from the revision before it BELOW the row; 恢复到这一稿 asks in the same row and
 * copies that revision into the draft as a new revision (compare-and-swap, never a publish). Reading needs cast.read.
 * The list shows only rows that were read: a skeleton stands in for it while it is first read, and the failure note after a failed read.
 */
export type CastDraftHistoryHost = {
  api: () => Pick<CastAdminClient, 'history' | 'revisionChanges'> | null;
  canRestore: () => boolean;
  /** Copies this revision into the draft; throws a refusal (the caller words it). */
  restore: (revision: number) => Promise<void>;
  disposed: () => boolean;
  errorText: (error: unknown) => string | null;
};

const OP: Record<CastChange['op'], [string, BadgeTone]> = {
  added: ['新增', 'ok'],
  changed: ['改动', 'neutral'],
  removed: ['移除', 'danger'],
};
/** How many changes one opened revision draws (an import can touch hundreds). */
const SHOWN_CHANGES = 40;

export function castDraftHistory(host: CastDraftHistoryHost) {
  let data: CastDraftHistory | null = null;
  let token = 0;
  const gone = () => host.disposed();
  const list = historyList({
    rootClass: 'cs-history-list',
    label: '草稿记录',
    words: {
      numberText: (n) => `#${n}`,
      current: '当前',
      restore: '恢复到这一稿',
      confirm: (n, head) => `把草稿 #${n} 的内容保存为草稿 #${head + 1}（不发布）`,
      shown: 20,
      empty: '还没有保存过的草稿。',
      more: (total, shown) => `只列出最近 ${shown} 次，共 ${total} 次。`,
      columns: ['草稿', '时间 · 保存者', '改动'],
    },
    detail: (entry) => openRevision(entry),
    canRestore: () => host.canRestore(),
    restore: (entry) => restore(entry),
  });
  const state = listState({ retry: () => void load() });
  list.root.hidden = true;
  const root = h('div', { class: 'cs-history' }, state.node, list.root);

  async function restore(entry: HistoryEntry) {
    try {
      await host.restore(entry.version);
    } catch (error) {
      list.setNote(host.errorText(error) ?? '恢复没有完成；草稿没有改动。');
    }
  }
  async function openRevision(entry: HistoryEntry): Promise<Node> {
    const api = host.api();
    const box = (...nodes: Node[]) => h('div', { class: 'vh-detail ot-detail' }, ...nodes);
    if (!api) return box(h('p', { class: 'vh-note', text: '没有找到这一稿。' }));
    try {
      const found = await api.revisionChanges(entry.version);
      if (found.previous === null)
        return box(h('p', { class: 'vh-note', attrs: { 'data-empty': 'true' }, text: '这是记录里最早的一稿。' }));
      if (!found.changes.length)
        return box(h('p', { class: 'vh-note', attrs: { 'data-empty': 'true' }, text: '内容与上一稿相同。' }));
      const nodes: Node[] = found.changes
        .slice(0, SHOWN_CHANGES)
        .map((change) => changeNode(change, found.revision, found.previous!));
      if (found.changes.length > SHOWN_CHANGES)
        nodes.push(h('p', { class: 'vh-note', text: `只列出前 ${SHOWN_CHANGES} 处，共 ${found.changes.length} 处。` }));
      return box(...nodes);
    } catch (error) {
      return box(
        h('p', {
          class: 'vh-note',
          attrs: { role: 'alert' },
          text: host.errorText(error) ?? '这一稿的改动没有读出来。',
        }),
      );
    }
  }
  function changeNode(change: CastChange, revision: number, previous: number): Node {
    const [label, tone] = OP[change.op];
    const head = h(
      'h5',
      { class: 'vh-group ch-head' },
      statusBadge(label, tone),
      h('span', { text: change.kind === 'world' ? change.name : `${CAST_KIND_LABEL[change.kind]} · ${change.name}` }),
    );
    if (change.op !== 'changed')
      return h('section', { class: 'ch-change' }, head, h('p', { class: 'vh-note', text: change.summary }));
    return h(
      'section',
      { class: 'ch-change' },
      head,
      ...change.fields.map((field) =>
        h(
          'div',
          { class: 'ch-field' },
          h('h6', { text: field.label }),
          diffGrid(field.before ?? '', field.after ?? '', `草稿 #${revision}`, `草稿 #${previous}`),
        ),
      ),
    );
  }
  function paint() {
    if (!data) return;
    list.setEntries(
      data.revisions.map((row) => ({
        version: row.revision,
        live: row.current,
        // The baseline of a draft nobody has saved yet has no time (0): the words for "no record", not 1970.
        when: row.createdAt > 0 ? dateTimeText(row.createdAt) : '没有记录',
        by: null,
        ...(row.by ? { mark: byMark(row.by) } : {}),
        origin: row.summary,
        summary: '',
        problem: null,
      })),
      data.currentRevision,
    );
  }
  async function load() {
    const api = host.api();
    if (!api) return;
    const mine = ++token;
    // Rows already shown stay while they are read again (the page reads them after every change of the draft).
    if (!data) state.loading();
    try {
      const result = await api.history();
      if (gone() || mine !== token) return;
      data = result;
    } catch (error) {
      if (gone() || mine !== token) return;
      data = null;
      list.root.hidden = true;
      state.failed(error, '草稿记录没有读取成功。');
      return;
    }
    // The table words an empty history itself.
    state.done(1, '');
    paint();
    list.root.hidden = false;
  }
  return {
    root,
    load,
    /** Closes any open row and question (the page changed the draft under it). */
    closeAll: () => list.closeAll(),
    note: (text: string | null) => list.setNote(text),
    dispose() {
      token++;
      root.remove?.();
    },
    /** Test seam. */
    peek: () => data,
  };
}

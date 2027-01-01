import {
  MEME_SOURCE_LABELS,
  isKeptCategory,
  MEME_CATEGORIES,
  type MemeRowProblem,
  type MemeSource,
} from '../../../../../../packages/contracts/web-memes.ts';
import type { CastAdminClient } from '../../../services/cast-admin-api.ts';
import { h } from '../../cocreation/h.ts';
import { inlinePanel, type InlinePanel } from '../ui/inline-panel.ts';

/** What the 网络梗 page's parts need of the page (the api, who may edit, request ids, the toast and the in-place confirm). */
export type MemesDeps = {
  api: Pick<
    CastAdminClient,
    | 'memesList'
    | 'memesSet'
    | 'memesQueue'
    | 'memesAdd'
    | 'memesEdit'
    | 'memesRestoreOriginal'
    | 'memesDelete'
    | 'memesRestore'
    | 'memesImportPreview'
    | 'memesImport'
    | 'memesApprove'
    | 'memesDismiss'
  >;
  canEdit: () => boolean;
  newRequestId: () => string;
  disposed: () => boolean;
  toast: (text: string) => void;
  /** Reads a page again as a page-open: a lost connection then names the page. */
  runLatest?: (work: () => Promise<void>) => void;
  /** An answer bar that opens in place (ui/inline-confirm.ts); `host` is where it grows. */
  confirm: (options: { title: string; message: string; confirmLabel?: string }, host: HTMLElement) => Promise<boolean>;
};
export const codeOf = (error: unknown) =>
  error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : '';
export const detailOf = (error: unknown): Record<string, unknown> =>
  error && typeof error === 'object' && 'detail' in error && error.detail && typeof error.detail === 'object'
    ? (error.detail as Record<string, unknown>)
    : {};
export const count = (n: number) => n.toLocaleString('en-US');

export const sourceLabel = (source: MemeSource) => MEME_SOURCE_LABELS[source];

/** The categories an entry can be given: the five, and the one it has now when that is a drop reason (an edit may leave it). */
export const categoryChoices = (current: string | null): string[] =>
  current !== null && !isKeptCategory(current) && MEME_CATEGORIES.includes(current)
    ? [...MEME_CATEGORIES.filter(isKeptCategory), current]
    : MEME_CATEGORIES.filter(isKeptCategory);
export function categorySelect(current: string | null, label: string): HTMLSelectElement {
  const select = h('select', { attrs: { 'aria-label': label } });
  for (const category of categoryChoices(current))
    select.append(h('option', { text: category, attrs: { value: category } }));
  select.value = current ?? categoryChoices(null)[0]!;
  return select;
}

/** Why an uploaded row is not taken - one short sentence each (shown with the row, never dropped). */
export const ROW_PROBLEM_TEXT: Readonly<Record<MemeRowProblem, string>> = {
  EMPTY_TERM: '词是空的',
  EMPTY_MEANING: '释义是空的',
  TERM_TOO_LONG: '词超过 40 个字',
  TERM_TOO_SHORT: '词不到 2 个字',
  MEANING_TOO_LONG: '释义超过 200 个字',
  BAD_CATEGORY: '分类不在可选的五个里',
  DUPLICATE_IN_FILE: '这个词在文件里出现了不止一次',
};
export const ROW_STATUS_TEXT = {
  ok: '新词',
  update: '已有，通过后更新',
  revive: '曾删除',
  unchanged: '没有变化',
  queued: '已在待审',
  invalid: '不能导入',
} as const;

/** A request id per distinct request: a request whose answer was never seen is retried under the SAME id, so it can never apply twice. */
export function requestIds(next: () => string) {
  const pending = new Map<string, string>();
  return {
    of: (signature: string) => {
      if (!pending.has(signature)) pending.set(signature, next());
      return pending.get(signature)!;
    },
    done: (signature: string) => void pending.delete(signature),
    clear: () => pending.clear(),
  };
}

/** A short digest of a text (FNV-1a over its UTF-16 units): tells two uploads apart for a request id, never a secret. */
export function fnv(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return hash.toString(16);
}

/** 「心情（98）」 in the category filter. */
export const categoryOrderLabel = (category: string, n: number) => `${category}（${count(n)}）`;

/** Where an inline panel opens: after a node (a table row gets a full-width row of its own), or at the top of the fallback host. */
export type PanelPlace = { after?: HTMLElement | null; opener?: HTMLElement | null };

/**
 * 添加词条, 编辑 and 上传导入 open IN the page, in the flow: after `place.after`
 * (编辑: under its row, as a row of the table that spans every column), else at the top of `host` (添加词条 above the list, 上传导入
 * under the title). Only one is open at a time; its nodes leave the page on close, so a closed page leaves nothing hidden behind.
 */
export function lazyPanel(host: HTMLElement, className: string, withClose = false) {
  let current: { panel: InlinePanel; remove: () => void } | null = null;
  const api = {
    open(title: string, content: Node, place: PanelPlace = {}) {
      api.dispose();
      const panel = inlinePanel({
        label: title,
        opener: place.opener ?? null,
        class: `mm-inline ${className}`,
        onClose: () => queueMicrotask(api.dispose),
      });
      // A panel without its own 取消 gets 关闭 in the head, as on the drawer it replaces (Esc closes it too).
      const head = h('header', { class: 'mm-inline-head' }, h('h3', { text: title }));
      if (withClose) {
        const close = h('button', {
          class: 'admin-secondary mm-inline-close',
          text: '关闭',
          attrs: { type: 'button' },
        });
        close.addEventListener('click', () => panel.hide());
        head.append(close);
      }
      panel.body.append(head, content);
      const after = place.after ?? null;
      let remove = () => panel.node.remove();
      if (after && after.tagName === 'TR') {
        const cell = h('td', { attrs: { colspan: String(after.children.length || 1) } }, panel.node);
        const row = h('tr', { class: 'mm-inline-row' }, cell);
        after.after(row);
        remove = () => row.remove();
      } else if (after) after.after(panel.node);
      else host.prepend(panel.node);
      current = { panel, remove };
      panel.show();
      panel.node.scrollIntoView?.({ block: 'nearest' });
    },
    close: () => current?.panel.hide(),
    isOpen: () => current?.panel.open ?? false,
    dispose() {
      current?.remove();
      current = null;
    },
  };
  return api;
}

/**
 * 世界背景 in 共创收件箱: players' suggestions for the world background, one kind of the inbox beside the character notes,
 * 留言条 and 关系与故事. List, filters (状态, 星标, search), and per suggestion the marks of the other kinds: 复制, 不采纳, 标为已处理,
 * 采纳 (the author earns the adoption points ONCE) and 加入草稿, which puts the text into the box of the cast DRAFT's 世界背景 at the caret
 * (at the end, on its own line, when the box was never clicked) and 保存草稿 saves it through the server at the draft's current
 * revision. Nothing here publishes: the owner publishes through the existing 版本 control. Every player string is rendered with
 * textContent only; the administrator sees the keyed pseudonym and nothing else about the player.
 */
import { WORLDBG_LIMITS } from '../../../../../packages/contracts/cocreation-worldbg.ts';
import type {
  CocreationWorldbgClient,
  InboxCursor,
  InboxStatus,
  ItemHow,
  WorldbgDetail,
  WorldbgFilter,
  WorldbgItem,
} from '../../services/cocreation-admin-api.ts';
import { INTERRUPTED_LINE, isInterrupted } from '../../services/admin-connection.ts';
import { h } from '../cocreation/h.ts';
import { dateTimeText } from './system-format.ts';
import { disclosureChevron } from './ui/disclosure.ts';
import { hoverValue } from './ui/hover-value.ts';
import { listRead } from './ui/list-read.ts';

type Deps = {
  api: Pick<
    CocreationWorldbgClient,
    'list' | 'detail' | 'setStatus' | 'star' | 'mark' | 'adopt' | 'unadopt' | 'addDraft'
  >;
  /** cocreation.manage (or the owner): marks, adoption and saving. Reading needs only cocreation.read. */
  canManage: () => boolean;
  /** cast.edit (or the owner): without it 加入草稿 and 保存草稿 are off. Default: allowed. */
  canEditCast?: () => boolean;
  /** The points a player gets when a note is adopted (积分发放 → 共创积分); shown as 采纳 +N when known. */
  adoptPoints?: () => Promise<number | null>;
  copy?: (text: string) => Promise<void>;
  run: (work: () => Promise<void>) => Promise<void>;
  status: (text: string) => void;
  disposed: () => boolean;
  /** The row of chips that leads the toolbar (全部角色 · 世界背景), made by the inbox. */
  lead?: Node;
  /** The chip's count follows every change. */
  onCount?: (newCount: number) => void;
};

const STATUS_LABEL: Record<InboxStatus, string> = { new: '新', processed: '已处理', archived: '已归档' };
const HOW_LABEL: Record<ItemHow, string> = { rejected: '不采纳', copied: '已复制', handled: '已处理' };
const when = (ms: number) => dateTimeText(ms);

export function worldView(root: HTMLElement, deps: Deps) {
  let filter: WorldbgFilter = { status: 'new', starred: false, query: '' };
  let items: WorldbgItem[] = [];
  let next: InboxCursor | null = null;
  let active = -1;
  let detail: WorldbgDetail | null = null;
  let loadingDetail: string | null = null;
  let adoptPoints: number | null | undefined;
  let gone = false;
  /** The box of the cast draft's 世界背景 for the open suggestion: what it started from and whether the caret was ever put in it. */
  let box: {
    id: string;
    area: HTMLTextAreaElement;
    base: string;
    baseHash: string;
    focused: boolean;
    /** The current render's button state (the box itself outlives a render). */
    sync?: () => void;
  } | null = null;
  const ROW = 3;

  const statusChips = h('div', { class: 'cc-chip-row', attrs: { role: 'group', 'aria-label': '状态' } });
  const starChip = h('button', {
    class: 'cc-filter-chip cc-star-filter',
    text: '★ 只看星标',
    attrs: { type: 'button', 'aria-pressed': 'false' },
  });
  const query = h('input', {
    attrs: {
      type: 'search',
      maxlength: '100',
      placeholder: '搜索玩家写的内容或备注',
      'aria-label': '搜索',
    },
  });
  const list = h('ul', { class: 'cc-list', attrs: { 'aria-label': '世界背景列表' } });
  /** What 重试 asks again: the page of the list that was not read. */
  let asked: InboxCursor | null = null;
  const reads = listRead({
    content: [list],
    retry: () => void load(asked).catch(() => {}),
    disposed: () => gone || deps.disposed(),
  });
  const more = h('button', { class: 'cc-more', text: '加载更多', attrs: { type: 'button' }, hidden: true });
  const pane = h('section', { class: 'cc-detail ad-tip-bounds', attrs: { 'aria-live': 'polite' } });
  pane.hidden = true;
  root.replaceChildren(
    h(
      'div',
      { class: 'cc-toolbar' },
      ...(deps.lead ? [deps.lead] : []),
      h('div', { class: 'cc-chip-row' }, statusChips, starChip, query),
    ),
    reads.node,
    list,
    more,
  );

  const chip = (label: string, on: boolean, pick: () => void) => {
    const node = h('button', {
      class: 'cc-filter-chip',
      text: label,
      attrs: { type: 'button', 'aria-pressed': String(on) },
    });
    node.addEventListener('click', pick);
    return node;
  };
  const renderFilters = () => {
    statusChips.replaceChildren(
      chip('全部', filter.status === null, () => pick({ status: null })),
      ...(['new', 'processed', 'archived'] as const).map((s) =>
        chip(STATUS_LABEL[s], filter.status === s, () => pick({ status: s })),
      ),
    );
    starChip.setAttribute('aria-pressed', String(filter.starred));
  };
  const pick = (change: Partial<WorldbgFilter>) => {
    filter = { ...filter, ...change };
    active = -1;
    detail = null;
    box = null;
    renderFilters();
    void deps.run(() => load());
  };
  starChip.addEventListener('click', () => pick({ starred: !filter.starred }));
  let timer: ReturnType<typeof setTimeout> | null = null;
  query.addEventListener('input', () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (query.value !== filter.query) pick({ query: query.value });
    }, 250);
  });

  const renderList = () => {
    more.hidden = next === null;
    const nodes: HTMLElement[] = [];
    items.forEach((item, index) => {
      const time = h('time', { class: 'cc-when' }, when(item.createdAt).slice(5, 16));
      hoverValue(time, when(item.createdAt));
      const open = h(
        'button',
        {
          class: 'cc-row-open',
          attrs: {
            type: 'button',
            'aria-current': String(index === active),
            'aria-expanded': String(index === active),
          },
        },
        h(
          'span',
          { class: 'cc-who' },
          h('span', { class: 'cc-name' }, disclosureChevron(), h('strong', { text: '世界背景' })),
          h('span', { class: 'cc-pseudonym', text: item.pseudonym }),
          time,
        ),
        h('span', { class: 'cc-text' }, h('span', { class: 'cc-first', text: item.firstLine })),
        h(
          'span',
          { class: 'cc-chips' },
          h('span', { class: 'cc-chip cc-chip-world', text: '世界背景' }),
          item.adopted ? h('span', { class: 'cc-chip cc-chip-adopted', text: '已采用' }) : null,
          item.how ? h('span', { class: 'cc-chip', text: HOW_LABEL[item.how] }) : null,
          h('span', { class: 'cc-spacer' }),
          item.starred
            ? h('span', { class: 'cc-chip cc-chip-star', text: '★', attrs: { role: 'img', 'aria-label': '已星标' } })
            : null,
          h('span', { class: `cc-chip cc-state cc-chip-${item.status}`, text: STATUS_LABEL[item.status] }),
        ),
      );
      open.addEventListener('click', () => {
        if (index === active) {
          active = -1;
          renderList();
          renderDetail();
        } else select(index);
      });
      nodes.push(
        h('li', { class: `cc-row${index === active ? ' is-active' : ''}`, attrs: { 'data-id': item.id } }, open),
      );
      const endsRow = index % ROW === ROW - 1 || index === items.length - 1;
      if (endsRow && active >= 0 && Math.floor(active / ROW) === Math.floor(index / ROW))
        nodes.push(h('li', { class: 'cc-detail-row' }, pane));
    });
    list.replaceChildren(...nodes);
  };

  const patchItem = (id: string, change: Partial<WorldbgItem>) => {
    items = items.map((item) => (item.id === id ? { ...item, ...change } : item));
  };
  const announce = () => deps.onCount?.(items.filter((i) => i.status === 'new').length);

  const load = async (cursor: InboxCursor | null = null) => {
    asked = cursor;
    const read = await reads.read(
      () => deps.api.list(filter, cursor),
      (result) => {
        items = cursor ? [...items, ...result.items] : result.items;
        next = result.next;
        deps.onCount?.(result.newCount);
        if (!cursor) active = items.length ? Math.min(Math.max(active, 0), items.length - 1) : -1;
        renderFilters();
        renderList();
        const filtered = filter.query || filter.status || filter.starred;
        return [items.length, filtered ? '没有符合条件的建议。' : '还没有玩家的建议。'];
      },
    );
    if (!read) return;
    if (active >= 0) await openDetail(items[active]!.id);
    else {
      detail = null;
      renderDetail();
    }
  };
  more.addEventListener('click', () => {
    if (next) void deps.run(() => load(next));
  });

  const openDetail = async (id: string) => {
    if (detail?.id === id) return;
    loadingDetail = id;
    const result = await deps.api.detail(id);
    if (gone || deps.disposed() || loadingDetail !== id) return;
    detail = result;
    box = null;
    renderDetail();
  };
  const select = (index: number) => {
    if (index < 0 || index >= items.length) return;
    active = index;
    // The pane of the suggestion that was open goes at once; until the new one has arrived there is no box to put a caret in
    // (a caret placed in the old box was lost when the new pane replaced it, which showed at 1280 on a slow machine).
    if (detail && detail.id !== items[index]!.id) {
      detail = null;
      box = null;
      renderDetail();
    }
    renderList();
    void deps.run(() => openDetail(items[index]!.id));
  };
  /** Re-reads the open suggestion (its adoption, its mark, the draft's text and digest) after something changed. */
  const resync = async (id: string) => {
    const fresh = await deps.api.detail(id);
    if (gone || deps.disposed()) return;
    patchItem(id, {
      status: fresh.status,
      starred: fresh.starred,
      adopted: fresh.adopted,
      how: fresh.how,
      hasNote: fresh.hasNote,
    });
    if (detail?.id === id) {
      detail = fresh;
      // the box (what the owner typed, the caret) survives a re-read of the suggestion while the draft it started from is unchanged
      if (box && (box.id !== id || box.baseHash !== fresh.draft?.hash)) box = null;
    }
    announce();
    renderList();
    renderDetail();
  };

  const copyText = (text: string) =>
    deps.run(async () => {
      try {
        await (deps.copy ?? ((value: string) => navigator.clipboard.writeText(value)))(text);
        deps.status('已复制。');
      } catch {
        deps.status('复制没有成功，请手动选取文字。');
      }
    });
  const fail = (error: unknown) => {
    if (isInterrupted(error)) {
      deps.status(INTERRUPTED_LINE);
      return;
    }
    const code = (error as { code?: string; message?: string }).code ?? (error as Error).message ?? '';
    deps.status(
      (
        {
          WORLDBG_DRAFT_CHANGED: '草稿里的世界背景刚刚被改过，请重新打开这条再加入。',
          WORLDBG_DRAFT_TOO_LONG: `世界背景最多 ${WORLDBG_LIMITS.note} 字，请先精简。`,
          ADMIN_PERMISSION_REQUIRED: '没有权限做这件事。',
          CAST_INVALID: '草稿没有通过检查，请核对后重试。',
        } as Record<string, string>
      )[code] ?? '没有成功，请稍后重试。',
    );
  };

  const act = (work: () => Promise<void>) =>
    deps.run(async () => {
      try {
        await work();
      } catch (error) {
        fail(error);
      }
    });

  const mark = (current: WorldbgDetail, how: ItemHow | null) =>
    act(async () => {
      await deps.api.mark(current.id, how);
      await resync(current.id);
    });
  const adopt = (current: WorldbgDetail) =>
    act(async () => {
      const done = await deps.api.adopt(current.id);
      deps.status(done.paid > 0 ? `已采纳，作者得到 ${done.paid} 点。` : '已采纳。');
      await resync(current.id);
    });
  const unadopt = (current: WorldbgDetail) =>
    act(async () => {
      await deps.api.unadopt(current.id);
      await resync(current.id);
    });
  const setStatus = (current: WorldbgDetail, status: InboxStatus) =>
    act(async () => {
      await deps.api.setStatus([current.id], status);
      await resync(current.id);
    });
  const toggleStar = (current: WorldbgDetail) =>
    act(async () => {
      await deps.api.star(current.id, !current.starred);
      await resync(current.id);
    });

  /**
   * 加入草稿: the suggestion goes INTO the box at the caret (or at the end on its own line); nothing is saved yet. Whether there is a caret
   * is read from the box at the moment of the click, never from an event that may not have come: the box has the focus, or the owner
   * has put the caret (or a selection) anywhere but the very end. Clicking the button may take the focus away from the box, which does
   * not move the caret.
   */
  const insert = (text: string) => {
    if (!box) return;
    const { area } = box;
    const value = area.value;
    const start0 = area.selectionStart ?? value.length;
    const end0 = area.selectionEnd ?? start0;
    const placed =
      box.focused || area.ownerDocument?.activeElement === area || start0 !== value.length || end0 !== value.length;
    const start = placed ? start0 : value.length;
    const at = placed ? end0 : value.length;
    const piece = !placed && value !== '' ? `\n${text}` : text;
    area.value = `${value.slice(0, start)}${piece}${value.slice(at)}`;
    const caret = start + piece.length;
    area.setSelectionRange?.(caret, caret);
    area.dispatchEvent(new Event('input'));
    area.focus?.();
  };
  const saveBox = (current: WorldbgDetail) =>
    act(async () => {
      if (!box || box.id !== current.id) return;
      const saved = await deps.api.addDraft({ id: current.id, base: box.baseHash, text: box.area.value });
      box = null;
      deps.status(
        saved.duplicate
          ? '草稿里已经是这段文字。'
          : `草稿 ${saved.castRevision} 已保存。尚未发布：到「版本」里发布后玩家才会看到。`,
      );
      await resync(current.id);
    });

  const renderDetail = () => {
    if (!detail || active < 0) {
      pane.replaceChildren();
      pane.hidden = true;
      return;
    }
    pane.hidden = false;
    const current = detail;
    const manage = deps.canManage();
    const mayEditCast = manage && (deps.canEditCast ? deps.canEditCast() : true) && !!current.draft;
    const star = h('button', {
      class: 'cc-star',
      text: current.starred ? '★ 已星标' : '☆ 星标',
      attrs: { type: 'button', 'aria-pressed': String(current.starred) },
    });
    star.disabled = !manage;
    star.addEventListener('click', () => void toggleStar(current));
    const statusButtons = (['processed', 'archived', 'new'] as const)
      .filter((s) => s !== current.status)
      .map((s) => {
        const button = h('button', {
          class: `cc-set-${s}`,
          text: s === 'processed' ? '整条标为已处理' : s === 'archived' ? '归档' : '恢复为新',
          attrs: { type: 'button' },
        });
        button.disabled = !manage;
        button.addEventListener('click', () => void setStatus(current, s));
        return button;
      });

    // left: the suggestion and its marks
    const copy = h('button', { text: '复制', attrs: { type: 'button' }, class: 'cc-copy' });
    copy.addEventListener('click', () => {
      void copyText(current.text).then(() => {
        // 复制 is a way of handling the item, as for the other kinds.
        if (manage && !current.adopted && !current.how) void mark(current, 'copied');
      });
    });
    const points = h('span', { class: 'cc-chip cc-chip-points', hidden: true });
    const showPoints = (n: number | null) => {
      if (n === null) return;
      points.textContent = `采用 +${n}`;
      points.hidden = false;
      hoverValue(points, '采用后玩家得到的积分，在积分发放里改');
    };
    if (deps.adoptPoints) {
      if (adoptPoints !== undefined) showPoints(adoptPoints);
      else
        void deps
          .adoptPoints()
          .then((n) => {
            adoptPoints = n;
            showPoints(n);
          })
          .catch(() => {});
    }
    const adoptButton = h('button', { text: '采纳', attrs: { type: 'button' }, class: 'cc-adopt-now' });
    adoptButton.disabled = !manage || current.adopted;
    adoptButton.dataset.locked = String(adoptButton.disabled);
    adoptButton.addEventListener('click', () => void adopt(current));
    const add = h('button', { text: '+ 加入草稿 →', attrs: { type: 'button' }, class: 'cc-adopt-open' });
    add.disabled = !mayEditCast;
    add.dataset.locked = String(add.disabled);
    add.addEventListener('click', () => insert(current.text));
    const reject = h('button', { text: '不采纳', attrs: { type: 'button' }, class: 'cc-item-reject' });
    const done = h('button', { text: '标为已处理', attrs: { type: 'button' }, class: 'cc-item-done' });
    for (const button of [reject, done]) {
      button.disabled = !manage || current.adopted || !!current.how;
      button.dataset.locked = String(button.disabled);
    }
    reject.addEventListener('click', () => void mark(current, 'rejected'));
    done.addEventListener('click', () => void mark(current, 'handled'));
    const unmark = h('button', { text: '撤销标记', attrs: { type: 'button' }, class: 'cc-unmark' });
    unmark.disabled = !manage;
    unmark.addEventListener('click', () => void mark(current, null));
    const undo = h('button', { text: '取消采用', attrs: { type: 'button' }, class: 'cc-unadopt' });
    undo.disabled = !manage;
    undo.addEventListener('click', () => void unadopt(current));
    const left = h(
      'div',
      { class: 'cc-left' },
      h(
        'section',
        { class: 'cc-group', attrs: { 'data-field': 'worldbg' } },
        h(
          'article',
          { class: 'cc-answer' },
          h('p', { class: 'cc-answer-text', text: current.text }),
          h(
            'div',
            { class: 'cc-answer-actions' },
            copy,
            adoptButton,
            points,
            add,
            !current.adopted && !current.how ? reject : null,
            !current.adopted && !current.how ? done : null,
            current.adopted ? h('span', { class: 'cc-chip cc-chip-adopted', text: '已采用' }) : null,
            current.how ? h('span', { class: 'cc-chip', text: HOW_LABEL[current.how] }) : null,
            current.how ? unmark : null,
            current.adopted ? undo : null,
          ),
        ),
      ),
    );

    // right: the cast draft's 世界背景, ONE editable box (what 加入草稿 inserts into)
    const target = h('div', { class: 'cc-target' });
    if (current.draft) {
      // The same box (its text, its caret) is kept while this suggestion is re-rendered over the same draft
      const kept = box && box.id === current.id && box.baseHash === current.draft.hash ? box : null;
      const area = kept?.area ?? h('textarea', { class: 'cc-area', attrs: { 'aria-label': '世界背景（草稿）' } });
      if (!kept) area.value = current.draft.background;
      if (!mayEditCast) area.setAttribute('readonly', '');
      else area.removeAttribute('readonly');
      const grow = () => {
        area.style.height = 'auto';
        area.style.height = `${area.scrollHeight}px`;
      };
      const state =
        kept ??
        ({
          id: current.id,
          area,
          base: current.draft.background,
          baseHash: current.draft.hash,
          focused: false,
        } as NonNullable<typeof box>);
      box = state;
      if (!kept) area.addEventListener('focus', () => void (state.focused = true));
      const saveButton = h('button', { text: '保存草稿', attrs: { type: 'button' }, class: 'cc-save-box' });
      const revert = h('button', { text: '撤回', attrs: { type: 'button' }, class: 'cc-revert-box' });
      const sync = () => {
        const edited = area.value !== state.base;
        saveButton.disabled = !mayEditCast || !edited;
        revert.disabled = !edited;
        // (the page's busy pass re-enables every control it finds, except the ones that say they are locked)
        saveButton.dataset.locked = String(saveButton.disabled);
        revert.dataset.locked = String(revert.disabled);
        grow();
      };
      state.sync = sync;
      if (!kept) area.addEventListener('input', () => state.sync?.());
      revert.addEventListener('click', () => {
        area.value = state.base;
        state.focused = false;
        sync();
      });
      saveButton.addEventListener('click', () => void saveBox(current));
      target.append(
        h(
          'div',
          { class: 'cc-target-head' },
          h('b', { class: 'cc-target-label', text: '世界背景' }),
          h('span', { class: 'cc-chip cc-chip-draft', text: '草稿' }),
        ),
        h('div', { class: 'cc-area-wrap' }, area),
        h('div', { class: 'cc-adopt-actions' }, revert, saveButton),
      );
      queueMicrotask(sync);
    } else target.hidden = true;

    pane.replaceChildren(
      h(
        'header',
        { class: 'cc-detail-head' },
        h('h3', {}, `世界背景 · ${current.pseudonym}`),
        h('p', {
          text: `${when(current.createdAt)} · ${STATUS_LABEL[current.status]}${current.processedAt ? `（${when(current.processedAt)}）` : ''}`,
        }),
        h('div', { class: 'cc-detail-actions' }, star, ...statusButtons),
      ),
      h('div', { class: `cc-detail-grid${current.draft ? '' : ' is-single'}` }, left, target),
    );
  };

  return {
    root,
    load: () => load(),
    dispose: () => {
      gone = true;
      if (timer) clearTimeout(timer);
    },
  };
}

import { CAST_LIMITS, type CastDoc, type CastIssue } from '../../../../../../packages/contracts/web-cast.ts';
import type { CastAdminPermission } from '../../../../../../packages/contracts/web-admin-permissions.ts';
import {
  castIssues,
  type CastAdminClient,
  type CastCompilePreviewResult,
  type CastVersion,
} from '../../../services/cast-admin-api.ts';
import { InviteLocalApiError } from '../../../services/invite-local-api.ts';
import { adminConnection, INTERRUPTED_LINE, isInterrupted } from '../../../services/admin-connection.ts';
import { editKeeper, keepWhileEditing, plainEl, restoreBar } from '../ui/edit-keeper.ts';
import { mergeCastDocs } from '../../../../../../packages/contracts/cast-merge.ts';
import { browserDownload } from '../invite-tiers-view.ts';
import { h } from '../../cocreation/h.ts';
import type { ConfirmInPlace } from '../ui/inline-confirm.ts';
import { dateTimeText } from '../system-format.ts';
import { historyList, type HistoryEntry } from '../history/history-list.ts';
import { ERROR_SENTENCES } from '../error-sentences.ts';
import { castImportPanel } from './cast-import-panel.ts';
import { castDraftHistory } from './cast-draft-history.ts';
import { disclosureDetails } from '../ui/disclosure.ts';
import { statusBadge } from '../ui/status-badge.ts';
import { consoleOrder } from '../ui/console-order.ts';
import { castDiff, worldChanged } from './cast-version-diff.ts';
import { castGrid, pairPanel, type GridState } from './cast-grid.ts';
import { nameCard, seesPanel } from './cast-character.ts';
import { blankCharacter, changeCount, humanIssue, issueSentence, nameOf } from './cast-model.ts';
import { groupsPanel, storyPanel, worldPanel, type StoryState } from './cast-stories.ts';
import { lock, svgNode, type CastCtx, type Region } from './cast-ui.ts';
import { disclosureChevron } from '../ui/disclosure.ts';
import { hoverValue } from '../ui/hover-value.ts';
import { fillStatus, pageHead } from '../ui/page-head.ts';
import { unsavedText } from '../ui/unsaved.ts';
import { rosterColours } from '../ui/character-colour.ts';
import type { VoiceModelSaveResult, VoiceModelView } from '../../../../../../packages/contracts/voice-model.ts';
import { priceText } from '../ui/price-format.ts';
import type { CharacterAdminClient } from '../../../services/character-admin-api.ts';

export type CastViewHost = {
  api: CastAdminClient | null;
  can: (permission: CastAdminPermission) => boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  status: (text: string) => void;
  /** The question opens in place, inside the host it is given (no dialog). */
  confirm: ConfirmInPlace;
  toast: (text: string, tone?: 'ok' | 'info' | 'warn' | 'danger') => void;
  disposed: () => boolean;
  /**
   * The character API of 角色工作台: its roster is the fixed grid of this page (and deals the colours). Without it the grid is the
   * cast's own characters.
   */
  characters?: Pick<CharacterAdminClient, 'list' | 'save'> | null;
  canCreateCharacter?: () => boolean;
  /**
   * 语音模型 (owner only): the one button of the title row that switches the Fish model every voice that follows the site speaks
   * with. Without it, or for anyone but the owner, the button is not drawn.
   */
  voice?: {
    load: () => Promise<VoiceModelView>;
    save: (input: { requestId: string; voiceModel: 's3-pro' | 'drama-3' }) => Promise<VoiceModelSaveResult>;
    isOwner: () => boolean;
  } | null;
  /** Hands a file to the browser (导出文件); replaced in tests. */
  download?: (filename: string, text: string, type?: string) => void;
};

/** The issue as a person reads it: what is wrong, and where (a name or a title, never an id). */
const issueText = (doc: CastDoc, issue: CastIssue) => issueSentence(doc, issue.code, issue.path).text;
/** The issues grouped by the character they are about (the rest under 其他), in a box that scrolls by itself. */
function issueBox(doc: CastDoc, issues: readonly CastIssue[]) {
  const groups = new Map<string, string[]>();
  for (const issue of issues) {
    const who = humanIssue(doc, issue.path).who ?? '其他';
    groups.set(who, [...(groups.get(who) ?? []), issueText(doc, issue)]);
  }
  return h(
    'div',
    { class: 'cs-issues' },
    ...[...groups].map(([who, lines]) =>
      h(
        'section',
        { class: 'cs-issue-group' },
        h('h4', { text: who }),
        h('ul', {}, ...lines.map((text) => h('li', { text }))),
      ),
    ),
  );
}
/**
 * 关系与故事 (Part 24b-2) on the 24a cast API. One working copy of the draft is edited in place; 保存草稿 sends all of it with the
 * revision it was read at (compare-and-swap). When someone else saved first, the newer draft is read aside and shown as a
 * conflict while everything typed stays in its fields until the administrator picks one side. Publishing and rolling back need
 * cast.publish, editing needs cast.edit; a control the administrator may not use is not drawn at all.
 */
export function castView(root: HTMLElement, host: CastViewHost) {
  const state = {
    doc: null as CastDoc | null,
    /** The draft as last read or saved: what "not saved yet" (amber) is measured against. */
    base: null as CastDoc | null,
    revision: 0,
    dirty: false,
    /** The draft on the server had nothing in it (so 从旧资料导入 is still possible). */
    serverEmpty: false,
    versions: [] as CastVersion[],
    latest: null as number | null,
    publishIssues: [] as CastIssue[],
    warnings: 0,
    saveIssues: [] as CastIssue[],
    conflict: null as {
      revision: number;
      doc: CastDoc;
      fields?: string[];
    } | null,
    pending: null as {
      revision: number;
      json: string;
      requestId: string;
    } | null,
    sees: null as CastCompilePreviewResult | null,
    seesLoading: false,
    seesFailed: false,
    /** Characters that are in the working copy but not on the server's draft yet: there is nothing to compile for them. */
    fresh: new Set<string>(),
    pair: null as GridState['pair'],
    hover: null as GridState['hover'],
    sel: null as string | null,
    lit: null as string[] | null,
    group: null as string | null,
    groupsAll: false,
    story: null as number | null,
    person: null as string | null,
    /** The workbench roster (角色工作台): the fixed grid, with each display name. */
    roster: [] as string[],
    rosterNames: new Map<string, string>(),
    /** Part 59: the characters that are not live (not launched yet, or delisted), and whether they are shown. */
    offline: new Set<string>(),
    showOffline: false,
    /** 语音模型 as the server last said it; null until read, or when this administrator may not see it. */
    voice: null as VoiceModelView | null,
  };
  let disposed = false;
  const gone = () => disposed || host.disposed();
  // Part 59: the unsaved working copy is kept in this browser (with the draft it started from, for a field-by-field restore).
  const castKeeper = () =>
    editKeeper<{ doc: CastDoc; base: CastDoc }>({
      page: 'cast',
      character: 'doc',
      revision: state.revision,
    });
  const keepNow = () => {
    if (!state.doc || !state.base) return;
    if (!state.dirty) return castKeeper().clear();
    castKeeper().put({ doc: state.doc, base: state.base }, Math.max(changeCount(state.base, state.doc), 1));
  };
  const writer = keepWhileEditing(keepNow, 400);
  const canEdit = () => host.can('cast.edit');
  const canPublish = () => host.can('cast.publish');

  const frame = {
    versions: h('section', {
      class: 'cs-versions',
      attrs: { 'aria-label': '整页版本' },
    }),
    confirm: h('div', { class: 'cs-confirm' }),
    notice: h('div', { class: 'cs-notices' }),
    start: h('section', { class: 'cs-card cs-start' }),
    importer: h('div', { class: 'cs-importer' }),
    grid: h('section', { class: 'cs-card cs-grid-card' }),
    pair: h('section', { class: 'cs-card cs-side-card cs-pair', hidden: true }),
    sees: h('section', { class: 'cs-card cs-side-card cs-sees', hidden: true }),
    character: h('section', {
      class: 'cs-card cs-character cs-open',
      hidden: true,
    }),
    stories: h('section', {
      class: 'cs-card cs-story-card cs-open',
      hidden: true,
    }),
    groups: h('section', { class: 'cs-card cs-groups-card' }),
    world: h('section', { class: 'cs-card cs-world-card' }),
    // Part 24b-8: 草稿记录, a fold at the foot of the page (read when it is opened, and again after every change while open).
    history: h('details', {
      class: 'cs-card cs-history-card',
      attrs: { 'aria-label': '草稿记录' },
    }),
  };
  const side = h('div', { class: 'cs-side' }, frame.pair, frame.sees);
  // Part 59: ONE compact 「版本」 control in the title row. It opens a popover (over the page, never in its flow) holding the draft
  // number, the version list with 恢复 and the file actions: no bar about versions ever sits above the content.
  const versionsButton = h('button', {
    class: 'cs-versions-btn cs-quiet',
    text: '版本',
    attrs: {
      type: 'button',
      'aria-haspopup': 'true',
      'aria-expanded': 'false',
      'data-versions-button': '',
    },
  });
  const versionsPop = h(
    'div',
    {
      class: 'cs-versions-pop',
      hidden: true,
      attrs: { role: 'group', 'aria-label': '版本' },
    },
    frame.versions,
  );
  const versionsWrap = h('span', { class: 'cs-versions-wrap' }, versionsButton, versionsPop);
  const setVersionsOpen = (open: boolean) => {
    versionsPop.hidden = !open;
    versionsButton.setAttribute('aria-expanded', String(open));
    if (open) placeVersions();
  };
  // It never covers the pair panel. While the side column
  // shows, the menu ends where that column starts (it covers the grid, which is not being edited while the menu is open).
  const placeVersions = () => {
    versionsPop.style.right = '';
    versionsPop.style.width = '';
    if (side.hidden || typeof side.getBoundingClientRect !== 'function') return;
    const wrap = versionsWrap.getBoundingClientRect();
    const column = side.getBoundingClientRect();
    const main = side.parentElement?.getBoundingClientRect();
    if (!column.width || !main) return;
    const gap = 16;
    versionsPop.style.right = `${Math.max(0, wrap.right - column.left + gap)}px`;
    versionsPop.style.width = `${Math.min(640, Math.max(320, column.left - gap - main.left))}px`;
  };
  versionsButton.className = `${versionsButton.className} dc`;
  versionsButton.append(disclosureChevron());
  versionsButton.addEventListener('click', () => setVersionsOpen(versionsPop.hidden));
  const closeVersionsOutside = (event: Event) => {
    if (!versionsPop.hidden && !versionsWrap.contains(event.target as Node)) setVersionsOpen(false);
  };
  const closeVersionsKey = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Escape' && !versionsPop.hidden) {
      setVersionsOpen(false);
      versionsButton.focus({ preventScroll: true });
    }
  };
  document.addEventListener('pointerdown', closeVersionsOutside, true);
  document.addEventListener('keydown', closeVersionsKey);
  const head = h('span', { class: 'cs-head-right' });
  // ONE save, at the foot of the page and always in view (sticky), as on 角色工作台: the title row keeps the
  // status, 版本 and the one solid 发布. The bar says how many changes wait, or that the draft is saved.
  const saveState = h('span', { class: 'cs-savestate' });
  const saveBar = h('footer', { class: 'cs-savebar', hidden: true }, saveState);
  const title = pageHead('关系与故事', head);
  const half = svgNode('svg', {
    class: 'cs-defs',
    width: '0',
    height: '0',
    'aria-hidden': 'true',
  });
  half.append(
    (() => {
      const defs = svgNode('defs');
      const clip = svgNode('clipPath', { id: 'cs-half' });
      clip.append(svgNode('rect', { x: '0', y: '0', width: '12', height: '24' }));
      defs.append(clip);
      return defs;
    })(),
  );
  const page = h(
    'div',
    { class: 'cs' },
    half,
    title,
    frame.confirm,
    frame.notice,
    frame.start,
    frame.importer,
    h('div', { class: 'cs-main' }, frame.grid, side),
    frame.character,
    frame.stories,
    frame.groups,
    frame.world,
    frame.history,
    saveBar,
  );
  const body = [frame.grid, side, frame.groups, frame.world];
  root.append(page);

  const reveal = (node: HTMLElement) => {
    const quiet = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    node.scrollIntoView?.({
      behavior: quiet ? 'auto' : 'smooth',
      block: 'nearest',
    });
  };
  /** The grid is the workbench roster; a cast character the roster does not list is added after it. */
  const ids = () => {
    const doc = state.doc;
    const own = doc ? doc.characters.map((c) => c.characterId) : [];
    const all = [...new Set([...state.roster, ...own])];
    // Part 59: offline characters are hidden from the grid and every picker by default; their data stays in the document untouched
    // (the document is never filtered, so a save sends them back exactly as they were). The one being looked at is never hidden.
    return state.showOffline
      ? all
      : all.filter((id) => !state.offline.has(id) || id === state.sel || !!state.pair?.includes(id));
  };
  const nameFor = (id: string) =>
    state.doc && state.doc.characters.some((c) => c.characterId === id)
      ? nameOf(state.doc, id)
      : (state.rosterNames.get(id) ?? id);
  const ctx: CastCtx = {
    doc: () => state.doc!,
    canEdit,
    edited: (soft = false) => {
      state.dirty = true;
      state.saveIssues = [];
      writer.schedule();
      paint.bar();
      paint.notice();
      if (!soft) return;
    },
    paint: (...regions: Region[]) => {
      for (const region of regions) paint[region]();
    },
    openCharacter: (characterId) => openCharacter(characterId),
    reveal,
    colour: (id) => colourOf()(id),
    ids,
    nameOf: nameFor,
    base: () => state.base ?? state.doc!,
    openStory: (index) => {
      state.story = index;
      paint.stories();
      reveal(frame.stories);
    },
    light: () => grid.light(),
  };
  const colourOf = () =>
    rosterColours(state.roster.length ? state.roster : (state.doc?.characters ?? []).map((c) => c.characterId));

  // ---- the regions that share the grid's state ---------------------------------------------------------------------
  const view = state as typeof state & GridState & StoryState;
  const grid = castGrid(frame.grid, ctx, view, () => offlineToggle());
  const pair = pairPanel(frame.pair, ctx, view);
  const card = nameCard(frame.character, ctx, () => state.sel);
  const stories = storyPanel(frame.stories, ctx, view);
  const groups = groupsPanel(frame.groups, ctx, view);
  const world = worldPanel(frame.world, ctx, view);
  // Part 24b-8: 导入文件 (a three-way merge) is an inline panel under the title row, and 草稿记录 a fold at the foot of the page.
  const importer = castImportPanel(frame.importer, {
    api: () => host.api,
    canEdit,
    dirty: () => state.dirty,
    run: (work) => host.run(work),
    toast: (text, tone) => host.toast(text, tone),
    disposed: gone,
    opened: () => paintBar(),
    onImported: async (result) => {
      await load();
      if (!gone() && result)
        host.toast(
          result.unchanged
            ? '文件和草稿一样，没有改动。'
            : `${result.mode === 'replace' ? '已整份替换' : '已合并'}到草稿 ${result.revision}${result.created ? `，并建立了 ${result.created} 个角色草稿` : ''}。还没有发布。`,
          'ok',
        );
    },
  });
  const record = castDraftHistory({
    api: () => host.api,
    canRestore: canEdit,
    disposed: gone,
    errorText: (error) => (error instanceof InviteLocalApiError ? (ERROR_SENTENCES[error.code] ?? null) : null),
    restore: restoreRevision,
  });
  const foldHistory = disclosureDetails(frame.history, '草稿记录');
  frame.history.append(record.root);
  frame.history.addEventListener('toggle', () => {
    foldHistory.sync();
    if (frame.history.open) void readHistory();
  });
  const readHistory = () => record.load().catch(() => record.note('草稿记录没有读取成功。'));

  const seesNow = () => {
    const show = !state.pair && !!state.sel;
    frame.sees.hidden = !show;
    if (!show) return;
    seesPanel(frame.sees, state.sees, {
      loading: state.seesLoading,
      failed: state.seesFailed,
      unsaved: !!state.sel && state.fresh.has(state.sel),
      stale: state.dirty,
      names: nameFor,
      storyTitle: (id) => state.doc?.stories.find((s) => s.id === id)?.title ?? '（已删除的故事）',
      selected: state.sel,
      limit: CAST_LIMITS.viewMax,
    });
  };
  const paintSide = () => {
    pair.paint();
    seesNow();
    side.hidden = frame.pair.hidden && frame.sees.hidden;
  };

  const paint: Record<Region, () => void> = {
    bar: () => paintBar(),
    versions: () => paintVersions(),
    notice: () => paintNotice(),
    start: () => paintStart(),
    grid: () => grid.paint(),
    side: paintSide,
    groups: () => groups.paint(),
    stories: () => stories.paint(),
    world: () => world.paint(),
    character: () => card.paint(),
    sees: seesNow,
  };
  const paintAll = () => {
    if (!state.doc) return;
    const none = ids().length === 0;
    frame.start.hidden = !none;
    importer.refreshLock();
    for (const node of body) node.hidden = none;
    for (const region of Object.keys(paint) as Region[])
      if (!none || region === 'start' || region === 'bar' || region === 'versions' || region === 'notice')
        paint[region]();
  };

  // ---- the first step: only when there is no character at all --------------------------------------------------------
  function paintStart() {
    frame.start.replaceChildren();
    if (!state.doc || ids().length) return;
    frame.start.append(
      h('h2', { text: '还没有角色' }),
      h('p', {
        class: 'cs-hint',
        attrs: { 'data-empty': 'true' },
        text: canEdit() ? '先在角色工作台建一个角色，或者导入一份阵容文件。' : '阵容里还没有角色（你只有查看权限）。',
      }),
    );
  }

  // ---- title row: the status line, 版本 and the one solid 发布; 保存草稿 is in the sticky bar at the foot -------------------
  function paintBar() {
    head.replaceChildren();
    if (!state.doc || !state.base) return;
    const next = (state.latest ?? 0) + 1;
    const blocked = state.publishIssues.length > 0;
    const changes = changeCount(state.base, state.doc);
    const status = h('span', { class: 'head-status' });
    fillStatus(
      status,
      h('span', {
        class: 'is-mono',
        text: state.latest ? `线上 v${state.latest}` : '还没发布',
      }),
      h('span', { class: 'is-mono', text: `草稿 #${state.revision}` }),
      blocked
        ? h('span', {
            class: 'cs-tag is-bad',
            text: `${state.publishIssues.length} 个问题挡着发布`,
            attrs: { role: 'status' },
          })
        : h('span', {
            class: 'cs-tag is-ok',
            text: state.warnings ? `可以发布 · ${state.warnings} 条提醒` : '可以发布',
            attrs: { role: 'status' },
          }),
      state.dirty
        ? h('span', {
            class: 'is-warn',
            text: changes > 0 ? unsavedText(changes) : '有没保存的修改',
          })
        : null,
    );
    head.append(status);
    head.append(versionsWrap);
    const voice = voiceButton();
    if (voice) head.append(voice);
    saveBar.hidden = !canEdit();
    saveBar.replaceChildren(saveState);
    if (canEdit()) {
      saveState.textContent = state.dirty ? (changes > 0 ? unsavedText(changes) : '有没保存的修改') : '草稿已保存';
      saveState.dataset.state = state.dirty ? 'dirty' : 'clean';
      const save = h('button', {
        class: 'cs-save',
        text: '保存草稿',
        attrs: { type: 'button' },
      });
      lock(save, !state.dirty);
      save.addEventListener('click', () => void saveDraft(false));
      saveBar.append(save);
    }
    if (canPublish()) {
      const publish = h('button', {
        // One solid primary per screen: while the import panel is open its 合并到草稿 is the solid one and 发布 steps back.
        class: importer.isOpen ? 'admin-secondary cs-publish' : 'admin-primary cs-primary cs-publish',
        text: `发布 v${next}`,
        attrs: { type: 'button' },
      });
      lock(publish, state.dirty || blocked || !state.doc.characters.length, state.dirty ? '先保存草稿' : undefined);
      hoverValue(publish, '这一页的全部内容一起发布成 v' + next);
      publish.addEventListener('click', () => void publishNow(next));
      head.append(publish);
    }
  }
  // ---- 语音模型: ONE button; it names the model now in use and, after one confirm, switches to the other -----------------------
  const voiceRequests = new Map<string, string>();
  function voiceButton() {
    const view = state.voice;
    if (!host.voice?.isOwner() || !view?.available) return null;
    const now = view.options.find((option) => option.id === view.current)!;
    const other = view.options.find((option) => option.id !== view.current)!;
    const button = h('button', {
      class: 'admin-secondary cs-voice',
      text: `语音模型 · ${now.label}`,
      attrs: { type: 'button', 'data-voice-model': view.current },
    });
    hoverValue(
      button,
      now.microsPerByte === null ? `当前 ${now.label}` : `当前 ${now.label} · ${priceText(now.microsPerByte, 'byte')}`,
    );
    button.addEventListener('click', () => void switchVoice(now, other));
    return button;
  }
  async function switchVoice(now: VoiceModelView['options'][number], other: VoiceModelView['options'][number]) {
    const voice = host.voice;
    if (!voice) return;
    const prices =
      now.microsPerByte !== null && other.microsPerByte !== null
        ? `：${priceText(now.microsPerByte, 'byte')} → ${priceText(other.microsPerByte, 'byte')}`
        : '';
    const yes = await host.confirm(
      {
        title: '语音模型',
        message: `语音模型从「${now.label}」换成「${other.label}」${prices}。`,
        confirmLabel: `换成「${other.label}」`,
      },
      frame.confirm,
    );
    if (!yes || gone()) return;
    // One request id per choice, so a repeated click or a retry after a lost answer is the same request.
    if (!voiceRequests.has(other.id)) voiceRequests.set(other.id, crypto.randomUUID());
    await host.run(async () => {
      const done = await voice.save({
        requestId: voiceRequests.get(other.id)!,
        voiceModel: other.id as 's3-pro' | 'drama-3',
      });
      voiceRequests.delete(other.id);
      state.voice = done;
      if (gone()) return;
      paintBar();
      host.toast('已切换语音模型', 'ok');
    });
  }
  // ---- 显示未上线: in the head of the 关系 card, the grid it filters ----------------------------
  function offlineToggle() {
    if (!state.offline.size) return null;
    const toggle = h('button', {
      class: 'cs-quiet cs-offline-toggle',
      text: '显示未上线',
      attrs: {
        type: 'button',
        'aria-pressed': String(state.showOffline),
        'data-offline-toggle': '',
      },
    });
    hoverValue(
      toggle,
      `未上线或已下线的角色（${state.offline.size} 个）：开着就在格子和选择里列出来；它们的内容不会被改动`,
    );
    toggle.addEventListener('click', () => {
      state.showOffline = !state.showOffline;
      paintAll();
    });
    return toggle;
  }
  // ---- 整页版本: the console's shared version list (history-list.ts), the same as 角色工作台 → 版本历史 --------------------
  // Latest 5, newest first, the live one marked; a row opens its detail below it; 恢复此版本 asks in the same row.
  const castEntry = (v: CastVersion): HistoryEntry => ({
    version: v.version,
    live: v.version === state.latest,
    when: dateTimeText(v.publishedAt),
    by: null,
    origin: v.kind === 'rollback' ? `恢复自 v${v.fromVersion}` : '发布',
    summary: `角色 ${v.counts.characters} · 人物 ${v.counts.people} · 组合 ${v.counts.groups} · 故事 ${v.counts.stories} · 梗 ${v.counts.memes}`,
    problem: null,
  });
  /**
   * The detail under a row (Part 24b-7): the stored document of that version, read when the row opens, in words (names, never ids),
   * with what differs from the live version marked 新增 / 删除 / 改动. The counts are only the summary line of the row.
   */
  const docs = new Map<number, Promise<CastDoc>>();
  const docOf = (version: number) => {
    let found = docs.get(version);
    if (!found) {
      found = host.api!.version(version).then((r) => r.doc);
      found.catch(() => docs.delete(version));
      docs.set(version, found);
    }
    return found;
  };
  const castDetail = (entry: HistoryEntry): Node => {
    const box = h('div', { class: 'vh-detail ot-detail cv' }, h('p', { class: 'vh-note', text: '读取中…' }));
    if (!host.api || !state.versions.some((v) => v.version === entry.version)) {
      box.replaceChildren(h('p', { class: 'vh-note', text: '没有找到这一版。' }));
      return box;
    }
    void (async () => {
      try {
        const [doc, liveDoc] = await Promise.all([
          docOf(entry.version),
          entry.live || state.latest === null ? Promise.resolve(null) : docOf(state.latest),
        ]);
        if (gone()) return;
        box.replaceChildren(versionContent(doc, liveDoc));
      } catch {
        if (!gone())
          box.replaceChildren(
            h('p', {
              class: 'vh-note',
              text: '这一版的内容没有读取成功，请再点开一次。',
            }),
          );
      }
    })();
    return box;
  };
  const KIND_TEXT = {
    added: '新增',
    removed: '删除',
    changed: '改动',
    same: '',
  } as const;
  const KIND_TONE = {
    added: 'ok',
    removed: 'danger',
    changed: 'warn',
    same: 'neutral',
  } as const;
  function versionContent(doc: CastDoc, liveDoc: CastDoc | null): Node {
    const root = h('div', { class: 'cv-body' });
    if (worldChanged(doc, liveDoc)) root.append(h('p', { class: 'cv-world', text: '世界背景与正式版本不同。' }));
    for (const { part, rows } of castDiff(doc, liveDoc)) {
      if (!rows.length) continue;
      const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
      const marks = (['added', 'removed', 'changed'] as const)
        .filter((kind) => count(kind))
        .map((kind) => `${KIND_TEXT[kind]} ${count(kind)}`);
      const list = h('ul', { class: 'cv-list' });
      for (const row of rows)
        list.append(
          h(
            'li',
            { attrs: { 'data-kind': row.kind } },
            row.kind === 'same' ? null : statusBadge(KIND_TEXT[row.kind], KIND_TONE[row.kind]),
            h('strong', { text: row.label }),
            row.note
              ? h('span', {
                  class: 'cv-note',
                  text: row.note,
                  attrs: { title: row.note },
                })
              : null,
          ),
        );
      root.append(
        h(
          'section',
          { class: 'cv-part' },
          h(
            'h5',
            {},
            h('span', {
              text: `${part} ${rows.filter((row) => row.kind !== 'removed').length}`,
            }),
            marks.length ? h('small', { text: marks.join(' · ') }) : null,
          ),
          list,
        ),
      );
    }
    return root;
  }
  // One restore request is fixed once it has been asked for: after an uncertain answer the same id is sent again.
  const rollbackIds = new Map<string, string>();
  const history = historyList({
    label: '整页版本',
    detail: castDetail,
    canRestore: () => canPublish(),
    restore: (entry) => restoreVersion(entry.version),
  });
  let shownVersions = '';
  function paintVersions() {
    frame.versions.replaceChildren();
    if (!state.doc) return;
    const label = hoverValue(
      h('span', { class: 'cs-versions-label', text: '整页版本' }),
      '关系、组合、故事、世界、名片一起，发布成一个版本',
    );
    const actions = h('span', { class: 'cs-versions-actions' });
    if (canEdit() && state.serverEmpty && !state.dirty) {
      const legacy = h('button', {
        class: 'cs-quiet',
        text: '从旧资料导入',
        attrs: { type: 'button' },
      });
      legacy.addEventListener('click', () => void importOld());
      actions.append(legacy);
    }
    const exportButton = h('button', {
      class: 'cs-quiet',
      text: '导出文件',
      attrs: { type: 'button' },
    });
    exportButton.addEventListener('click', () => void exportNow());
    actions.append(exportButton);
    if (canEdit()) actions.append(fileButton());
    const draft = h(
      'span',
      {
        class: `cs-version is-draft${state.dirty ? ' is-dirty' : ''}`,
        attrs: { 'data-draft': String(state.revision) },
      },
      h('i', { class: 'cs-version-mark' }),
      h('span', { class: 'cs-mono', text: `草稿 #${state.revision}` }),
    );
    frame.versions.append(
      h('div', { class: 'cs-versions-row' }, label, draft, h('span', { class: 'cs-spacer' }), actions),
    );
    // The list is repainted only when the versions changed, so an open row stays open while the draft is edited.
    const signature = JSON.stringify([state.latest, state.versions.map((v) => v.version), canPublish()]);
    if (signature !== shownVersions) {
      shownVersions = signature;
      history.setEntries(state.versions.map(castEntry), state.latest);
    }
    if (state.versions.length) frame.versions.append(history.root);
  }
  let restoreNode: HTMLElement | null = null;
  function paintNotice() {
    frame.notice.replaceChildren();
    if (restoreNode) frame.notice.append(restoreNode);
    if (state.conflict) {
      const keep = h('button', {
        class: 'cs-danger',
        text: '用我的内容覆盖',
        attrs: { type: 'button' },
      });
      keep.addEventListener('click', () => {
        // Their revision becomes the base, so the next save is a normal compare-and-swap against what is there now.
        state.revision = state.conflict!.revision;
        state.conflict = null;
        paintNotice();
        void saveDraft(true);
      });
      const take = h('button', {
        class: 'cs-quiet',
        text: '放弃我的，载入最新',
        attrs: { type: 'button' },
      });
      take.addEventListener('click', () => {
        const next = state.conflict!;
        adopt(next.doc, next.revision);
        state.conflict = null;
        paintAll();
      });
      const box = h(
        'div',
        { class: 'cs-notice is-bad', attrs: { role: 'alert' } },
        h('span', {
          text: state.conflict.fields?.length
            ? `${state.conflict.fields.slice(0, 3).join('、')}${state.conflict.fields.length > 3 ? ` 等 ${state.conflict.fields.length} 处` : ''}在别处也改过，不能自动合并。你写的内容都还在下面。`
            : `草稿已被另一位管理员存成草稿 ${state.conflict.revision}。你写的内容都还在下面。`,
        }),
      );
      if (canEdit()) box.append(keep);
      box.append(take);
      frame.notice.append(box);
    }
    const issues = state.saveIssues.length ? state.saveIssues : state.publishIssues;
    if (issues.length && state.doc) {
      frame.notice.append(
        h(
          'div',
          {
            class: `cs-notice ${state.saveIssues.length ? 'is-bad' : 'is-warn'}`,
            attrs: { role: 'status' },
          },
          h('b', {
            text: state.saveIssues.length
              ? `没能保存：${issues.length} 个问题`
              : `发布前要先解决：${issues.length} 个问题`,
          }),
          issueBox(state.doc, issues),
        ),
      );
    }
  }

  // ---- data ---------------------------------------------------------------------------------------------------------
  /** A roster character with no cast entry yet shows empty; the entry is made here and goes to the server with the next save. */
  function ensureEntries(doc: CastDoc) {
    const have = new Set(doc.characters.map((c) => c.characterId));
    const added: string[] = [];
    for (const id of state.roster) {
      // The server keeps 15 characters at most: a roster that would pass it (a cast entry of a deleted role still counts) gets no more.
      if (have.has(id) || doc.characters.length >= CAST_LIMITS.chatCharacters) continue;
      doc.characters.push(blankCharacter(id, state.rosterNames.get(id) ?? id));
      added.push(id);
    }
    return added;
  }
  function adopt(doc: CastDoc, revision: number) {
    state.serverEmpty =
      !doc.characters.length &&
      !doc.people.length &&
      !doc.groups.length &&
      !doc.stories.length &&
      !doc.memes.length &&
      !Object.keys(doc.ratings).length &&
      !doc.directions.length;
    state.doc = structuredClone(doc);
    const added = ensureEntries(state.doc);
    // The new entries are part of the baseline, so they are not "unsaved changes"; they are saved with the next save.
    state.base = structuredClone(state.doc);
    state.revision = revision;
    state.dirty = false;
    state.fresh = new Set(added);
    state.saveIssues = [];
    state.pending = null;
    const known = ids();
    if (state.sel && !known.includes(state.sel)) state.sel = null;
    if (state.pair && (!known.includes(state.pair[0]) || !known.includes(state.pair[1]))) state.pair = null;
    if (state.story !== null && !state.doc.stories[state.story]) state.story = null;
    if (state.person && !state.doc.people.some((p) => p.id === state.person)) state.person = null;
    state.group = null;
    // The right side is never empty: the first pair that shares a story, else the first character.
    if (!state.pair && !state.sel) {
      const together = state.doc.stories
        .map((story) => story.participants.filter((id) => known.includes(id)))
        .find((people) => people.length >= 2);
      if (together) state.pair = [together[0]!, together[1]!];
      else if (known[0]) state.sel = known[0];
    }
  }
  async function readAll() {
    const api = host.api!;
    const [draft, versions, validation] = await Promise.all([api.draft(), api.versions(), api.validate()]);
    return { draft, versions, validation };
  }
  async function readRoster() {
    if (!host.characters) return;
    // The colours and the grid follow 角色工作台's roster, so a character is the same dot on every page.
    try {
      const roster = await host.characters.list();
      if (gone()) return;
      // Part 39: the grid follows the console's order (首页顺序), not this administrator's sidebar order.
      const order = await (host.characters as { homeOrder?: () => Promise<string[]> }).homeOrder?.().catch(() => []);
      state.roster = consoleOrder(roster.characters, order ?? []).map((c) => c.characterId);
      state.rosterNames = new Map(roster.characters.map((c) => [c.characterId, c.displayName]));
      state.offline = new Set(
        roster.characters
          .filter((c) => (c.group ? c.group !== 'live' : c.publishedVersion === null || c.online === false))
          .map((c) => c.characterId),
      );
    } catch {
      state.roster = [];
      state.rosterNames = new Map();
      state.offline = new Set();
    }
  }
  async function load() {
    if (!host.api) return;
    const [{ draft, versions, validation }] = await Promise.all([readAll(), readRoster()]);
    if (gone()) return;
    state.versions = versions.versions;
    state.latest = versions.latest;
    state.publishIssues = validation.validation.errors;
    state.warnings = validation.validation.warnings.length;
    const fresh = !state.doc || !state.dirty;
    if (fresh) adopt(draft.doc, draft.revision);
    else if (draft.revision !== state.revision) rebaseOnto(draft.revision, draft.doc);
    paintAll();
    if (fresh) offerRestore();
    void refreshVoice();
    void refreshSees();
    if (frame.history.open) void readHistory();
  }
  /** The button's state. A refusal (not the owner, or an old database) just leaves the button out. */
  async function refreshVoice() {
    if (!host.voice?.isOwner()) return;
    try {
      const view = await host.voice.load();
      if (gone()) return;
      state.voice = view;
      paintBar();
    } catch {
      state.voice = null;
    }
  }
  /** Part 59: 「恢复未保存的修改」 - a working copy kept in this browser (a reload, a logout, a failed save) is offered once. */
  function offerRestore() {
    restoreNode = null;
    frame.notice.querySelector('.wb-restore')?.remove();
    const kept = castKeeper().find();
    if (!kept || !state.doc || !state.base || !canEdit()) return;
    // The same draft: the copy as it was. A draft that moved on: the owner's own changes laid over it, field by field (Part 55).
    const merged =
      kept.revision === state.revision
        ? ({ ok: true, doc: kept.value.doc } as const)
        : mergeCastDocs(kept.value.base, kept.value.doc, state.doc);
    restoreNode = restoreBar(
      kept,
      {
        restore: () => {
          restoreNode = null;
          if (!merged.ok) {
            host.status(
              `有 ${merged.conflicts.length} 处在别处也改过，没能自动恢复：${merged.conflicts.slice(0, 3).join('、')}`,
            );
            return;
          }
          state.doc = structuredClone(merged.doc);
          ensureEntries(state.doc);
          state.dirty = true;
          writer.schedule();
          paintAll();
        },
        discard: () => {
          restoreNode = null;
          castKeeper().clear();
        },
      },
      plainEl,
    );
    frame.notice.prepend(restoreNode);
  }
  async function afterChange() {
    const { draft, versions, validation } = await readAll();
    if (gone()) return;
    state.versions = versions.versions;
    state.latest = versions.latest;
    state.publishIssues = validation.validation.errors;
    state.warnings = validation.validation.warnings.length;
    adopt(draft.doc, draft.revision);
    paintAll();
    void refreshSees();
    if (frame.history.open) void readHistory();
  }
  async function refreshSees() {
    const api = host.api;
    const selected = state.sel;
    if (!api || !selected || !state.doc || state.pair) return;
    if (state.fresh.has(selected)) {
      state.sees = null;
      state.seesFailed = false;
      state.seesLoading = false;
      seesNow();
      return;
    }
    state.seesLoading = true;
    state.seesFailed = false;
    seesNow();
    try {
      const result = await api.compilePreview(selected, 'draft');
      if (gone() || state.sel !== selected) return;
      state.sees = result;
    } catch {
      if (gone() || state.sel !== selected) return;
      state.sees = null;
      state.seesFailed = true;
    }
    state.seesLoading = false;
    seesNow();
  }
  function openCharacter(characterId: string) {
    if (!state.doc) return;
    state.sel = characterId;
    state.pair = null;
    state.sees = null;
    for (const region of ['grid', 'side', 'groups', 'character'] as Region[]) paint[region]();
    ctx.reveal(frame.character);
    void refreshSees();
  }

  const requestFor = (revision: number, doc: CastDoc) => {
    const json = JSON.stringify(doc);
    // The same document at the same revision is the same request, so a lost answer can be retried without a second save.
    if (state.pending?.revision !== revision || state.pending.json !== json)
      state.pending = {
        revision,
        json,
        requestId: globalThis.crypto.randomUUID(),
      };
    return state.pending.requestId;
  };
  /**
   * Part 55: the draft on the server moved on (an adoption added a story, another administrator saved). The page's edit is merged into
   * it, field by field, when no field was changed on both sides: the working copy becomes the merge (still unsaved), its base the
   * newer draft. Only a field changed on both sides is a conflict, and the notice names it. Returns whether it merged.
   */
  function rebaseOnto(revision: number, latest: CastDoc) {
    const merged = state.base && state.doc ? mergeCastDocs(state.base, state.doc, latest) : null;
    if (merged?.ok) {
      state.doc = merged.doc;
      state.base = structuredClone(latest);
      state.revision = revision;
      state.conflict = null;
      state.pending = null;
      state.dirty = true;
      return true;
    }
    state.conflict = {
      revision,
      doc: latest,
      ...(merged && !merged.ok ? { fields: merged.conflicts } : {}),
    };
    return false;
  }
  async function saveDraft(force: boolean) {
    if (!host.api || !state.doc || !canEdit() || (!state.dirty && !force)) return;
    await host.run(async () => {
      const api = host.api!;
      for (let attempt = 0; ; attempt += 1) {
        const doc = state.doc!;
        try {
          await api.save(state.revision, doc, requestFor(state.revision, doc));
          break;
        } catch (error) {
          if (gone()) return;
          if (error instanceof InviteLocalApiError && error.code === 'CAST_REVISION_CONFLICT') {
            const latest = await api.draft();
            if (gone()) return;
            // No field changed on both sides: save the merge on top of the newer draft (a few tries, if it moves again).
            if (attempt < 3 && rebaseOnto(latest.revision, latest.doc)) continue;
            paintNotice();
            return;
          }
          if (error instanceof InviteLocalApiError && error.code === 'CAST_INVALID') {
            state.saveIssues = castIssues(error);
            paintNotice();
            host.status('有些内容不符合要求，没有保存。');
            return;
          }
          // Part 59: not a failed save but an interruption: the edits stay and are kept in this browser; saved again after re-auth.
          if (isInterrupted(error)) {
            keepNow();
            writer.flush();
            host.status(INTERRUPTED_LINE);
            adminConnection.retryAfterReauth('cast-save', () => saveDraft(false));
          }
          throw error;
        }
      }
      castKeeper().clear();
      adminConnection.forget('cast-save');
      await afterChange();
      if (!gone()) host.toast(`草稿 ${state.revision} 已保存`, 'ok');
    });
  }
  async function publishNow(version: number) {
    if (!host.api || !canPublish() || state.dirty) return;
    const yes = await host.confirm(
      {
        title: `发布 v${version}`,
        message: '把整份草稿发布为新版本。「关系与故事」功能打开之前，玩家聊天不会用到它。',
        confirmLabel: '发布',
      },
      frame.confirm,
    );
    if (!yes || gone()) return;
    await host.run(async () => {
      const result = await host.api!.publish(state.revision);
      await afterChange();
      if (!gone()) host.toast(`已发布 v${result.version}`, 'ok');
    });
  }
  /** 恢复此版本 (confirmed in its row): the existing cast rollback, which republishes that version's content as the next version. */
  async function restoreVersion(version: number) {
    if (!host.api || !canPublish()) return;
    const key = `${version}:${state.latest}`;
    if (!rollbackIds.has(key)) rollbackIds.set(key, crypto.randomUUID());
    await host.run(async () => {
      const result = await host.api!.rollback(version, rollbackIds.get(key)!);
      rollbackIds.delete(key);
      history.closeAll();
      await afterChange();
      if (!gone()) host.toast(`已恢复，发布为 v${result.version}（恢复自 v${version}）`, 'ok');
    });
  }
  // ---- cast file: export, and import with a summary first ----------------------------------------------------------------
  function fileButton() {
    const button = h('button', {
      class: 'cs-quiet',
      text: '导入文件',
      attrs: { type: 'button' },
    });
    button.addEventListener('click', () => {
      if (state.dirty) {
        host.toast('先保存草稿，或放弃没保存的修改，再导入文件。', 'warn');
        return;
      }
      setVersionsOpen(false);
      importer.start();
    });
    return button;
  }
  async function exportNow() {
    if (!host.api || !host.can('cast.read')) return;
    await host.run(async () => {
      const { revision, file } = await host.api!.exportFile();
      if (gone()) return;
      (host.download ?? browserDownload)(
        `burbur-cast-修订${revision}.json`,
        `${JSON.stringify(file, null, 2)}\n`,
        'application/json;charset=utf-8',
      );
      host.toast('已导出草稿 ' + revision + '。', 'ok');
    });
  }
  /**
   * 恢复到这一稿 (Part 24b-8): the revision becomes the NEXT draft revision (compare-and-swap against the one this page read);
   * it never publishes. Unsaved edits on the page wait: the draft the restore replaces is the saved one.
   */
  async function restoreRevision(revision: number) {
    const api = host.api;
    if (!api || !canEdit() || !state.doc) return;
    if (state.dirty) {
      record.note('先保存草稿，或放弃没保存的修改，再恢复。');
      return;
    }
    record.note(null);
    await host.run(async () => {
      try {
        const done = await api.restore(state.revision, revision);
        if (gone()) return;
        await load();
        if (gone()) return;
        host.toast(
          done.unchanged
            ? '这一稿和现在的草稿一样，没有改动。'
            : `草稿已恢复到草稿 ${done.from} 的内容，保存为草稿 ${done.revision}；没有发布。`,
          'ok',
        );
      } catch (error) {
        if (error instanceof InviteLocalApiError && error.code === 'CAST_REVISION_CONFLICT') {
          await load();
          record.note('草稿在你操作之前被改过了，这次没有恢复。请看一下现在的草稿，再恢复一次。');
          return;
        }
        throw error;
      }
    });
  }
  async function importOld() {
    if (!host.api || !canEdit()) return;
    const yes = await host.confirm(
      {
        title: '从旧资料导入',
        message: '用已发布角色里的旧设定生成阵容草稿（草稿现在是空的）。不会改动任何角色。',
        confirmLabel: '导入',
      },
      frame.confirm,
    );
    if (!yes || gone()) return;
    await host.run(async () => {
      await host.api!.importLegacy(state.revision);
      await afterChange();
      if (!gone()) host.toast('已导入到草稿', 'ok');
    });
  }

  return {
    load,
    clear() {
      state.doc = null;
      state.dirty = false;
      state.conflict = null;
      state.sees = null;
      importer.close();
      for (const node of Object.values(frame)) node.replaceChildren();
      head.replaceChildren();
    },
    /** Unsaved edits block leaving the page the same way an unsaved character does. */
    canLeave: () => !state.dirty,
    dispose() {
      importer.dispose();
      record.dispose();
      document.removeEventListener('pointerdown', closeVersionsOutside, true);
      document.removeEventListener('keydown', closeVersionsKey);
      writer.flush();
      writer.stop();
      disposed = true;
      root.replaceChildren();
    },
    /** Test seam: the state the regions are drawn from. */
    state,
  };
}

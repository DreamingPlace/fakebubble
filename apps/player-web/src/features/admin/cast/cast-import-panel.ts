import {
  CAST_BODY_LIMIT,
  CAST_KIND_LABEL,
  type CastChange,
  type CastChangeRow,
  type CastChoice,
  type CastConflict,
  type CastFileProblem,
  type CastImportReason,
} from '../../../../../../packages/contracts/web-cast.ts';
import type { CastAdminClient, CastImportResult, CastMergePreview } from '../../../services/cast-admin-api.ts';
import { InviteLocalApiError } from '../../../services/invite-local-api.ts';
import { h } from '../../cocreation/h.ts';
import { hoverValue } from '../ui/hover-value.ts';
import { openTable } from '../ui/open-table.ts';
import { segmented } from '../ui/segmented.ts';
import { statusBadge, type BadgeTone } from '../ui/status-badge.ts';
import { lock } from './cast-ui.ts';

/**
 * 关系与故事 → 导入文件 (Part 24b-8): the cast file import as an inline panel under the title row (like 导入角色资料, 24j; no drawer,
 * no dialog). Four steps: 选择文件 → 预览 → 处理冲突 → 合并到草稿 (its one solid button). A file that names a draft revision the
 * history still has is MERGED: the summary counts what comes in per kind (a row opens its items below), every conflict is a row that
 * opens 草稿 and 文件 side by side (the value the file was exported from is on hover) with a choice, and 合并到草稿 stays off, with its
 * reason, while a conflict is open. Any other file REPLACES the whole draft: that panel shows what goes and what is overwritten next
 * to its confirm. Nothing is written until the last step; the server runs the same plan the preview showed.
 */
export type CastImportHost = {
  api: () => CastAdminClient | null;
  canEdit: () => boolean;
  /** The page has edits that are not saved: the import reads the SAVED draft, so it waits. */
  dirty: () => boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  toast: (text: string, tone?: 'ok' | 'info' | 'warn' | 'danger') => void;
  disposed: () => boolean;
  /** The panel opened or closed (the page keeps one solid button on the screen). */
  opened?: (open: boolean) => void;
  /** An import changed the draft (or found it moved): the page reads the draft and the history again. */
  onImported: (result: CastImportResult | null) => Promise<void>;
};

const REASON_LABEL: Record<CastImportReason, (revision: number | null) => string> = {
  'base-found': (n) => `来自草稿 #${n}`,
  schema: () => '旧格式文件',
  'no-base': () => '没有来源草稿',
  pruned: (n) => `草稿 #${n} 已不在记录里`,
  digest: (n) => `草稿 #${n} 对不上`,
};
/** The sentence beside the replace confirm (an irreversible-ish step: the explanation stays, docs/ADMIN_COPY.md). */
const REASON_TEXT: Record<Exclude<CastImportReason, 'base-found'>, (revision: number | null) => string> = {
  schema: () => '这是旧格式的文件，没有写它是从哪一稿导出的，不能合并。',
  'no-base': () => '这份文件没有写它是从哪一稿导出的，不能合并。',
  pruned: (n) => `这份文件来自草稿 #${n}，那一稿已不在草稿记录里，不能合并。`,
  digest: (n) => `这份文件写的来源草稿 #${n} 和记录里的那一稿不一样，不能合并。`,
};
/** What a conflict is called in its row: the kind, who, and where (nothing repeated). */
export const conflictLabel = (c: CastConflict) => {
  const kind = CAST_KIND_LABEL[c.kind];
  const parts = c.kind === 'world' ? [c.who] : [kind, c.who, c.place === kind || c.place === c.who ? null : c.place];
  return parts.filter((part): part is string => !!part).join(' · ');
};
const SHOWN_NAMES = 60;

export function castImportPanel(parent: HTMLElement, host: CastImportHost) {
  const picker = h('input', {
    attrs: { type: 'file', accept: '.json,application/json', hidden: '', 'data-cast-file': '', tabindex: '-1' },
  }) as HTMLInputElement;
  const choose = h('button', { class: 'admin-secondary', text: '选择文件', attrs: { type: 'button' } });
  const chosenLine = h('span', { class: 'pi-chosen' });
  const closeButton = h('button', { class: 'admin-secondary', text: '关闭', attrs: { type: 'button' } });
  const steps = h('ol', { class: 'pi-steps', attrs: { 'aria-label': '导入步骤' } });
  const modeBox = h('div', { class: 'ci-mode' });
  const replaceBox = h('section', { class: 'pi-block ci-replace', hidden: true });
  const summaryBox = h('section', { class: 'ci-section' });
  const conflictBox = h('section', { class: 'ci-section' });
  const problemBox = h('div', { class: 'ci-problems' });
  const doneBox = h('div', { class: 'ci-done', hidden: true });
  const solid = h('button', { class: 'admin-primary', text: '合并到草稿', attrs: { type: 'button' } });
  const askBox = h('span', { class: 'ci-ask', hidden: true, attrs: { role: 'group' } });
  const foot = h('div', { class: 'pi-foot ci-foot', hidden: true }, solid, askBox);
  const result = h('div', { class: 'pi-result' }, modeBox, replaceBox, summaryBox, conflictBox, problemBox, foot);
  const body = h(
    'div',
    { class: 'pi-body' },
    h('div', { class: 'pi-pick' }, choose, chosenLine, picker),
    result,
    doneBox,
  );
  // The panel keeps the `cs-import` class so the page (and its checks) find it where the old import card was.
  const panel = h(
    'section',
    { class: 'cs-import ci-panel', hidden: true, attrs: { 'aria-label': '导入文件' } },
    h('header', { class: 'pi-head' }, h('h3', { text: '导入文件' }), steps, closeButton),
    body,
  );
  parent.append(panel);

  let isOpen = false;
  let file: unknown = null;
  let fileName = '';
  let preview: CastMergePreview | null = null;
  let resolutions: Record<string, CastChoice> = {};
  let requestId = '';
  let asking = false;
  let token = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stateBadges = new Map<string, HTMLElement>();
  const sides = new Map<string, ReturnType<typeof segmented<'draft' | 'file' | ''>>>();
  let shownKeys = '';
  const gone = () => host.disposed();

  const stepsFor = (mode: 'merge' | 'replace' | null) =>
    mode === 'replace' ? ['选择文件', '预览', '整份替换'] : ['选择文件', '预览', '处理冲突', '合并到草稿'];
  /** Which step the panel is on: 0 选择文件, 1 预览, then 处理冲突 while one is open, then the last. */
  function paintSteps(now: number, mode: 'merge' | 'replace' | null = preview?.mode ?? null) {
    const labels = stepsFor(mode);
    steps.replaceChildren(
      ...labels.map((text, i) => {
        const li = h('li', { text });
        li.setAttribute('data-state', i < now ? 'done' : i === now ? 'now' : 'next');
        if (i === now) li.setAttribute('aria-current', 'step');
        return li;
      }),
    );
  }
  const stepNow = () => {
    if (!preview) return 0;
    if (preview.mode === 'replace') return 2;
    return unresolved().length ? 2 : 3;
  };
  const unresolved = () => (preview ? preview.conflicts.filter((c) => !resolutions[c.key]) : []);

  function reset() {
    file = null;
    fileName = '';
    preview = null;
    resolutions = {};
    asking = false;
    shownKeys = '';
    token++;
    if (timer) clearTimeout(timer);
    stateBadges.clear();
    sides.clear();
    chosenLine.textContent = '';
    picker.value = '';
    choose.textContent = '选择文件';
    for (const node of [modeBox, replaceBox, summaryBox, conflictBox, problemBox, askBox, doneBox])
      node.replaceChildren();
    replaceBox.hidden = true;
    askBox.hidden = true;
    doneBox.hidden = true;
    result.hidden = false;
    foot.hidden = true;
    paintSteps(0);
  }

  // ---- the pieces of a preview ---------------------------------------------------------------------------------------------
  const listOf = (changes: readonly CastChange[]) =>
    changes.map((c) => (c.kind === 'world' ? c.name : `${CAST_KIND_LABEL[c.kind]} · ${c.name}`));
  const cut = (items: readonly string[]) =>
    items.length > SHOWN_NAMES ? `${items.slice(0, SHOWN_NAMES).join('、')} …等 ${items.length} 项` : items.join('、');

  function paintMode(p: CastMergePreview) {
    modeBox.replaceChildren();
    const merge = p.mode === 'merge';
    const badge = statusBadge(merge ? '合并' : '整份替换', merge ? 'info' : 'warn');
    modeBox.append(
      badge,
      h('span', { class: 'ci-reason', text: REASON_LABEL[p.reason](p.baseRevision) }),
      h('span', { class: 'pi-file', text: `现在的草稿 #${p.revision}` }),
    );
    const fresh = p.created.filter((c) => !c.matched);
    if (fresh.length) modeBox.append(statusBadge(`新建角色草稿 ${fresh.length}`, 'neutral'));
    if (merge && p.baseRevision !== null)
      hoverValue(badge, `文件来自草稿 #${p.baseRevision}：和它比，再和现在的草稿比，两边都动过同一处才算冲突`);
  }

  /** 整份替换: what goes and what is overwritten, next to the confirm (the explanation is allowed here). */
  function paintReplace(p: CastMergePreview) {
    replaceBox.replaceChildren();
    replaceBox.hidden = p.mode !== 'replace';
    if (p.mode !== 'replace' || !p.replace) return;
    replaceBox.setAttribute('data-tone', 'warn');
    replaceBox.setAttribute('data-irreversible', 'true');
    const removed = listOf(p.replace.removed),
      overwritten = listOf(p.replace.overwritten);
    const reasonText = REASON_TEXT[p.reason as Exclude<CastImportReason, 'base-found'>];
    replaceBox.append(
      h('h4', { text: '确认后，这份文件会替换整份阵容草稿' }),
      h('p', {
        class: 'ci-note',
        attrs: { 'data-irreversible': 'true' },
        text: `${reasonText ? reasonText(p.baseRevision) : ''}草稿里有、文件里没有的会被移除（角色只是移出阵容，不会被删除），两边都有但不一样的以文件为准。只改草稿，不会发布。`,
      }),
      h(
        'div',
        { class: 'ci-lose' },
        h(
          'div',
          { class: 'ci-lose-col', attrs: { 'data-kind': 'removed' } },
          h('h5', { text: `会被移除 ${removed.length}` }),
          h('p', { text: removed.length ? cut(removed) : '没有' }),
        ),
        h(
          'div',
          { class: 'ci-lose-col', attrs: { 'data-kind': 'overwritten' } },
          h('h5', { text: `会被覆盖 ${overwritten.length}` }),
          h('p', { text: overwritten.length ? cut(overwritten) : '没有' }),
        ),
      ),
    );
  }

  function itemsOf(row: CastChangeRow) {
    const line = (label: string, names: readonly string[], tone: string) =>
      names.length
        ? h(
            'p',
            { class: 'ci-names', attrs: { 'data-op': tone } },
            h('b', { text: `${label} ${names.length}` }),
            cut(names),
          )
        : null;
    return h(
      'div',
      { class: 'ot-detail ci-detail' },
      line('新增', row.added, 'added'),
      line('改动', row.changed, 'changed'),
      line('移除', row.removed, 'removed'),
    );
  }
  function paintSummary(p: CastMergePreview) {
    summaryBox.replaceChildren();
    const title = p.mode === 'merge' ? '合并的结果' : '替换的结果';
    if (!p.rows.length) {
      summaryBox.append(
        h('h4', { text: title }),
        h('p', { class: 'pi-none', attrs: { 'data-empty': 'true' }, text: '没有改动' }),
      );
      return;
    }
    const num = (n: number) => (n ? String(n) : '·');
    const table = openTable<CastChangeRow>({
      label: title,
      className: 'ci-table',
      emptyText: '没有改动',
      rowKey: (row) => row.kind,
      detail: (row) => itemsOf(row),
      columns: [
        { key: 'kind', label: '种类', cell: (row) => row.label },
        { key: 'added', label: '新增', width: '72px', align: 'end', cell: (row) => num(row.added.length) },
        { key: 'changed', label: '改动', width: '72px', align: 'end', cell: (row) => num(row.changed.length) },
        { key: 'removed', label: '移除', width: '72px', align: 'end', cell: (row) => num(row.removed.length) },
      ],
    });
    table.setRows(p.rows);
    summaryBox.append(h('h4', { text: title }), table.root);
  }

  // ---- conflicts -------------------------------------------------------------------------------------------------------------
  const CHOICE_TEXT: Record<CastChoice, [string, BadgeTone]> = { draft: ['草稿', 'neutral'], file: ['文件', 'info'] };
  function paintState(key: string) {
    const badge = stateBadges.get(key);
    if (!badge) return;
    const choice = resolutions[key];
    const [text, tone] = choice ? CHOICE_TEXT[choice] : ['待选', 'warn'];
    badge.textContent = text;
    badge.setAttribute('data-tone', tone);
    sides.get(key)?.set(choice ?? '');
  }
  function valueBlock(title: string, value: string | null, side: CastChoice, c: CastConflict) {
    const block = h(
      'div',
      { class: 'ci-side', attrs: { 'data-side': side } },
      h('h5', { text: title }),
      h('p', { class: value === null ? 'ci-value is-none' : 'ci-value', text: value ?? '（没有）' }),
    );
    // The value both sides started from, in the console's one bubble.
    hoverValue(block, `导出时：${c.base ?? '（没有）'}`);
    return block;
  }
  function conflictDetail(c: CastConflict) {
    const seg = segmented<'draft' | 'file' | ''>(
      '用哪一边',
      [
        { id: 'draft', label: '用草稿' },
        { id: 'file', label: '用文件' },
      ],
      resolutions[c.key] ?? '',
      (id) => {
        if (id) pick(c.key, id);
      },
    );
    sides.set(c.key, seg);
    return h(
      'div',
      { class: 'ot-detail ci-detail ci-conflict' },
      h('div', { class: 'ci-sides' }, valueBlock('草稿', c.draft, 'draft', c), valueBlock('文件', c.file, 'file', c)),
      h('div', { class: 'ci-choose' }, seg.root),
    );
  }
  function paintConflicts(p: CastMergePreview) {
    const keys = p.conflicts.map((c) => c.key).join('\n');
    if (keys === shownKeys && conflictBox.childElementCount) {
      for (const c of p.conflicts) paintState(c.key);
      paintCount();
      return;
    }
    shownKeys = keys;
    conflictBox.replaceChildren();
    stateBadges.clear();
    sides.clear();
    if (p.mode !== 'merge' || !p.conflicts.length) {
      conflictBox.hidden = true;
      return;
    }
    conflictBox.hidden = false;
    const table = openTable<CastConflict>({
      label: '冲突',
      className: 'ci-table ci-conflicts',
      emptyText: '没有冲突',
      rowKey: (c) => c.key,
      detail: (c) => conflictDetail(c),
      columns: [
        { key: 'place', label: '位置', cell: (c) => conflictLabel(c) },
        {
          key: 'state',
          label: '选了',
          width: '88px',
          cell: (c) => {
            const badge = statusBadge('待选', 'warn');
            stateBadges.set(c.key, badge);
            paintState(c.key);
            return badge;
          },
        },
      ],
    });
    table.setRows(p.conflicts);
    const all = (side: CastChoice, label: string) => {
      const button = h('button', {
        class: 'admin-secondary',
        text: label,
        attrs: { type: 'button', 'data-all': side },
      });
      button.addEventListener('click', () => {
        // Only what is still open: a conflict already decided keeps its choice.
        for (const c of unresolved()) resolutions[c.key] = side;
        for (const c of p.conflicts) paintState(c.key);
        afterChoice();
      });
      return button;
    };
    conflictBox.append(
      h(
        'div',
        { class: 'ci-conflict-head' },
        h('h4', { text: '冲突' }),
        countNode,
        all('draft', '全部用草稿'),
        all('file', '全部用文件'),
      ),
      table.root,
    );
    paintCount();
  }
  const countNode = h('span', { class: 'ci-count', attrs: { role: 'status' } });
  function paintCount() {
    if (!preview) return;
    const total = preview.conflicts.length;
    const open = unresolved().length;
    countNode.textContent = open ? `${total} 处，还有 ${open} 处没选` : `${total} 处，都选好了`;
    countNode.setAttribute('data-open', String(open > 0));
  }

  function paintProblems(p: CastMergePreview) {
    problemBox.replaceChildren();
    const group = (list: readonly CastFileProblem[], title: string, tone: BadgeTone | null) => {
      if (!list.length) return;
      const by = new Map<string, string[]>();
      for (const item of list) by.set(item.who ?? '其他', [...(by.get(item.who ?? '其他') ?? []), item.text]);
      problemBox.append(
        h(
          'section',
          { class: 'pi-block', attrs: tone ? { 'data-tone': tone } : {} },
          h('h4', { text: `${list.length} ${title}` }),
          h(
            'div',
            { class: 'cs-issues' },
            ...[...by].map(([who, lines]) =>
              h(
                'section',
                { class: 'cs-issue-group' },
                h('h4', { text: who }),
                h('ul', {}, ...lines.map((text) => h('li', { text }))),
              ),
            ),
          ),
        ),
      );
    };
    group(
      p.problems,
      p.mode === 'merge' ? '个问题：合并后的草稿过不了，请改文件或换一边' : '个问题，必须先改文件',
      'danger',
    );
    group(p.publishBlockers, '个问题不影响导入，但发布前要处理', 'warn');
    group(p.warnings, '条提醒', null);
  }

  // ---- the one solid button ------------------------------------------------------------------------------------------------------
  function paintFoot() {
    const p = preview;
    foot.hidden = !p || asking === undefined;
    if (!p) return;
    const replace = p.mode === 'replace';
    solid.textContent = replace ? '整份替换草稿' : '合并到草稿';
    const open = unresolved().length;
    const why = !host.canEdit()
      ? '没有编辑权限'
      : host.dirty()
        ? '先保存草稿，或放弃没保存的修改'
        : p.problems.length
          ? replace
            ? '先解决上面的问题'
            : '合并后的草稿还有问题，先解决上面的问题'
          : open
            ? `还有 ${open} 处冲突没有选`
            : p.unchanged
              ? '没有改动'
              : undefined;
    lock(solid, !!why, why);
    solid.hidden = asking;
    askBox.hidden = !asking;
    const live = result.querySelector('.ci-ask');
    void live;
  }
  /** 整份替换 asks once more, in the panel: what goes, and the way back. */
  function ask() {
    const p = preview;
    if (!p?.replace) return;
    asking = true;
    askBox.replaceChildren();
    askBox.setAttribute('data-irreversible', 'true');
    askBox.setAttribute('aria-label', '确认整份替换');
    const cancel = h('button', {
      class: 'admin-secondary',
      text: '取消',
      attrs: { type: 'button', 'data-ask': 'cancel' },
    });
    const go = h('button', { class: 'admin-primary', text: '确认替换', attrs: { type: 'button', 'data-ask': 'go' } });
    cancel.addEventListener('click', () => {
      asking = false;
      paintFoot();
    });
    go.addEventListener('click', () => void submit());
    askBox.append(
      h('span', {
        class: 'ci-ask-text',
        text: `将移除 ${p.replace.removed.length} 项、覆盖 ${p.replace.overwritten.length} 项。要回到现在这一稿，可以在草稿记录里恢复。`,
      }),
      h('span', { class: 'ci-ask-buttons' }, cancel, go),
    );
    paintFoot();
    cancel.focus?.();
  }

  // ---- the flow --------------------------------------------------------------------------------------------------------------------
  function paint() {
    const p = preview;
    result.hidden = !p;
    if (!p) {
      foot.hidden = true;
      paintSteps(0);
      return;
    }
    paintMode(p);
    paintReplace(p);
    paintSummary(p);
    paintConflicts(p);
    paintProblems(p);
    paintSteps(stepNow());
    paintFoot();
  }
  function afterChoice() {
    paintCount();
    paintSteps(stepNow());
    paintFoot();
    // The merged result (and its problems) depends on the choices: ask again, quietly.
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void refresh(true), 250);
  }
  function pick(key: string, side: CastChoice) {
    resolutions[key] = side;
    paintState(key);
    afterChoice();
  }
  /** Reads the plan again with the choices made so far. `quiet`: no busy state, and a failure is not shown. */
  async function refresh(quiet = false) {
    const api = host.api();
    if (!api || file === null) return;
    const mine = ++token;
    const load = async () => {
      const next = await api.mergePreview(file, resolutions);
      if (gone() || mine !== token || file === null) return;
      preview = next;
      // A choice for a conflict that is no longer there is dropped.
      const keys = new Set(next.conflicts.map((c) => c.key));
      for (const key of Object.keys(resolutions)) if (!keys.has(key)) delete resolutions[key];
      paint();
    };
    if (quiet) {
      try {
        await load();
      } catch {
        /* the next choice asks again */
      }
      return;
    }
    await host.run(load);
  }

  async function read(chosen: File) {
    if (!host.api() || !host.canEdit()) return;
    if (host.dirty()) {
      host.toast('先保存草稿，或放弃没保存的修改，再导入文件。', 'warn');
      return;
    }
    if (chosen.size > CAST_BODY_LIMIT - 4096) {
      host.toast('文件太大了：一份阵容文件不能超过 1,000,000 字节。', 'warn');
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await chosen.text());
    } catch {
      host.toast('这不是合法的 JSON 文件。', 'warn');
      return;
    }
    api.open();
    file = parsed;
    fileName = chosen.name ?? '';
    resolutions = {};
    asking = false;
    shownKeys = '';
    requestId = globalThis.crypto.randomUUID();
    chosenLine.textContent = fileName;
    choose.textContent = '重新选择';
    doneBox.hidden = true;
    await refresh();
    panel.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }

  async function submit() {
    const p = preview;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const client = host.api();
    if (!p || !client || !host.canEdit() || !p.importable || unresolved().length) return;
    await host.run(async () => {
      try {
        const done = await client.importFile(p.revision, file, requestId, resolutions);
        if (gone()) return;
        showDone(p, done);
        await host.onImported(done);
      } catch (error) {
        const code = error instanceof InviteLocalApiError ? error.code : '';
        if (code === 'CAST_REVISION_CONFLICT') {
          // The draft moved after the preview: read it again, and show what the file does to it now.
          host.toast('草稿在预览之后被改过了，这次没有导入。已按现在的草稿重新预览。', 'warn');
          requestId = globalThis.crypto.randomUUID();
          asking = false;
          await host.onImported(null);
          await refresh(true);
          return;
        }
        if (
          code === 'CAST_FILE_INVALID' ||
          code === 'CAST_CONFLICTS_UNRESOLVED' ||
          code === 'CAST_RESOLUTION_UNKNOWN'
        ) {
          host.toast(
            code === 'CAST_FILE_INVALID' ? '文件有问题，没有导入。' : '冲突有变化，没有导入。已重新预览。',
            'warn',
          );
          requestId = globalThis.crypto.randomUUID();
          asking = false;
          await refresh(true);
          return;
        }
        throw error;
      }
    });
  }
  function showDone(p: CastMergePreview, done: CastImportResult) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    preview = null;
    asking = false;
    token++;
    result.hidden = true;
    foot.hidden = true;
    doneBox.hidden = false;
    doneBox.replaceChildren(
      ...[
        statusBadge(
          done.unchanged ? '没有改动' : p.mode === 'merge' ? '已合并' : '已替换',
          done.unchanged ? 'neutral' : 'ok',
        ),
        h('span', {
          class: 'ci-reason',
          text: done.unchanged ? `草稿还是 #${done.revision}` : `草稿 #${done.revision}`,
        }),
        done.created ? statusBadge(`新建角色草稿 ${done.created}`, 'neutral') : null,
      ].filter((node): node is HTMLElement => node !== null),
    );
    paintSteps(p.mode === 'merge' ? 3 : 2, p.mode);
    steps.querySelectorAll('li').forEach((li) => li.setAttribute('data-state', 'done'));
    chosenLine.textContent = '';
    choose.textContent = '再导入一份';
    picker.value = '';
  }

  const onKey = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Escape' && panel.contains(document.activeElement)) api.close();
  };
  choose.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const chosen = picker.files?.[0];
    picker.value = '';
    if (chosen) void read(chosen);
  });
  closeButton.addEventListener('click', () => api.close());
  solid.addEventListener('click', () => {
    if (!preview) return;
    if (preview.mode === 'replace') ask();
    else void submit();
  });
  paintSteps(0);

  const api = {
    open() {
      if (isOpen) return;
      isOpen = true;
      reset();
      panel.hidden = false;
      document.addEventListener('keydown', onKey);
      host.opened?.(true);
      panel.scrollIntoView?.({ block: 'nearest' });
      choose.focus?.();
    },
    close() {
      if (!isOpen) return;
      isOpen = false;
      panel.hidden = true;
      document.removeEventListener('keydown', onKey);
      reset();
      host.opened?.(false);
    },
    /** The page's own 导入文件 button: opens the panel at its first step (an open one starts over). */
    start() {
      if (isOpen) {
        reset();
        panel.scrollIntoView?.({ block: 'nearest' });
        choose.focus?.();
      } else api.open();
    },
    /** The panel is open (the page repaints around it). */
    get isOpen() {
      return isOpen;
    },
    /** The page's unsaved state changed: the one solid button follows. */
    refreshLock() {
      if (preview) paintFoot();
    },
    dispose() {
      isOpen = false;
      document.removeEventListener('keydown', onKey);
      if (timer) clearTimeout(timer);
      panel.remove?.();
    },
    /** Test seam: the state the panel is drawn from. */
    peek: () => ({ preview, resolutions, requestId, asking }),
  };
  return api;
}

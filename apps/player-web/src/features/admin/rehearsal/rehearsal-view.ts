import type { OwnerAdminClient } from '../../../services/owner-admin-api.ts';
import { previewManage } from '../owner/preview-manage.ts';
import type { ConfirmInPlace } from '../ui/inline-confirm.ts';
import { bindTip } from '../ui/tooltip.ts';
import {
  REHEARSAL_TURNS_MAX,
  REHEARSAL_TURNS_MIN,
  rehearsalTurnsMin,
  REHEARSAL_TURN_CHARS,
  REHEARSAL_ITEMS_MAX,
  REHEARSAL_SET_LABELS,
  orderRehearsalColumns,
  REHEARSAL_WRITER_LABELS,
  REHEARSAL_MEMES_LABEL,
  REHEARSAL_PROFILE_LABEL,
  REHEARSAL_COLUMNS_MAX,
  REHEARSAL_TEMPERATURE_RANGES,
  rehearsalTemperatureAllowed,
  charLength,
  rehearsalColumnKey,
  rehearsalColumnLabel,
  parseRehearsalColumn,
  type RehearsalCell,
  type RehearsalCounts,
  type RehearsalStyle,
  type RehearsalEstimate,
  type RehearsalItems,
  type RehearsalLibrary,
  type RehearsalMemeCell,
  type RehearsalRunDetail,
  type RehearsalRunInfo,
  type RehearsalSet,
  type RehearsalSource,
} from '../../../../../../packages/contracts/web-rehearsal.ts';
import type { RehearsalAdminClient } from '../../../services/rehearsal-admin-api.ts';
import { h } from '../../cocreation/h.ts';
import { micros, when } from '../preview/copy.ts';
import { disclosureButton, disclosureDetails } from '../ui/disclosure.ts';
import { fitBox, growBox } from '../ui/grow-box.ts';
import { hoverValue } from '../ui/hover-value.ts';
import { listRead } from '../ui/list-read.ts';
import { paidButton } from '../ui/paid-button.ts';
import type { replyVoice } from './reply-voice.ts';
import { rollNumber } from '../ui/number-roll.ts';
import type { MakeExport } from '../export/export-dialog.ts';
import { REHEARSAL_SHEETS } from '../export/export-sheets.ts';
import { segmented } from '../ui/segmented.ts';
import { statusBadge } from '../ui/status-badge.ts';

export type RehearsalHost = {
  api: RehearsalAdminClient;
  characterId: () => string | null;
  /** The saved draft this run would be frozen on, or null when there is none. */
  draft: () => { revision: number; hash: string } | null;
  /** The live published version, which a run uses when there is no saved draft. null = never published. */
  live?: () => number | null;
  /** The form beside holds unsaved changes (a run sends the SAVED draft). */
  unsaved: () => boolean;
  /** `preview` on this character. */
  canStart: () => boolean;
  /** `preview` on every character: scripts and word lists are shared. */
  canEdit: () => boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  toast: (text: string, tone?: 'ok' | 'info' | 'warn' | 'danger') => void;
  disposed: () => boolean;
  /** The place in the page for the view (the 预演 tab's second half). */
  inline: HTMLElement;
  /** The run list was repainted (the tab's one 整理预演 puts its checkboxes on the rows again). */
  synced?: () => void;
  newId?: () => string;
  /** Owner: 整理 of the run records. Absent = nothing of it is drawn. */
  owner?: Record<'deleteRehearsals', OwnerAdminClient['deleteRehearsals']>;
  confirm?: ConfirmInPlace;
  isOwner?: () => boolean;
  poll?: { setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (handle: unknown) => void };
  /** ⭐ on a character line opens the adopt box (destination + situation) for this character's draft. Absent = no ⭐. */
  adopt?: (input: {
    characterId: string;
    player: string;
    reply: string;
    anchor?: HTMLElement | null;
    opener?: HTMLElement | null;
  }) => void;
  /** This character's runs (lines and scores) as a file. Absent = no 导出 button. */
  makeExport?: MakeExport;
  /** The offered models were read (the 单次预演 picks from the same list). */
  libraryLoaded?: (models: RehearsalLibrary['models']) => void;
  /** 配音 on each finished reply. Absent = no 配音 button. */
  voice?: ReturnType<typeof replyVoice>;
};
type Pick = { kind: 'set'; set: RehearsalSet } | { kind: 'memes' } | { kind: 'script'; id: string } | { kind: 'new' };
const POLL_MS = 2500;
const POLL_MAX_MS = 20_000;
const NO_RUNS = '还没有运行。';
const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
const dollars = (value: number) => micros(value);

const CELL_TEXT: Record<RehearsalCell['state'], string> = {
  pending: '等待',
  running: '生成中',
  done: '',
  failed: '失败',
  unconfirmed: '未确认',
  skipped: '未发送',
};
const errorText = (code: string | null) => (code ? `代码 ${code}` : '');

/** The view's small surface (a body, open, isOpen, dispose) on a node that lives in the page: no overlay, nothing to close. */
function inlinePanel(host: HTMLElement) {
  const body = h('div', { class: 'rh-inline' });
  host.append(body);
  let open = false;
  return {
    body,
    isOpen: () => open,
    open() {
      open = true;
    },
    dispose() {
      open = false;
      body.remove();
    },
  };
}

/**
 * The scripts are chosen with two menus, 测试集 then 题目. A set's group is the text of its label before
 * 「 · 」 (「v8 · 名字」 is in v8, 「档案 · 调侃」 in 说话档案; a label without one is 基础), so a new group needs no code here. Version
 * groups come first, newest first; then 基础, 说话档案, 网络梗, any other group, 梗与故事 and 我的脚本.
 */
const BASIC = '基础';
const GROUP_NAME: Record<string, string> = { 档案: '说话档案' };
const GROUP_ORDER = [BASIC, '档案', '网络梗'];
const groupKeyOf = (label: string) => {
  const at = label.indexOf(' · ');
  return at < 0 ? BASIC : label.slice(0, at);
};
const topicOf = (label: string) => {
  const at = label.indexOf(' · ');
  return at < 0 ? label : label.slice(at + 3);
};
const versionOf = (group: string) => /^v(\d+)$/i.exec(group)?.[1];
/** The last 测试集, 题目 and columns used (this browser only), so the next visit starts where the last one stopped. */
const STORE = 'fb.admin.rehearsal';
type Remembered = { group?: string; topic?: string; models?: string[] };
const remembered = (): Remembered => {
  try {
    const raw = globalThis.localStorage?.getItem(STORE);
    const value = raw ? (JSON.parse(raw) as unknown) : null;
    return value && typeof value === 'object' ? (value as Remembered) : {};
  } catch {
    return {};
  }
};
const remember = (patch: Remembered) => {
  try {
    globalThis.localStorage?.setItem(STORE, JSON.stringify({ ...remembered(), ...patch }));
  } catch {
    /* a browser that keeps nothing starts from the first set each time */
  }
};
const WRITERS = [
  ['v7', false, false],
  ['v8', false, false],
  ['v8', true, false],
  ['v8', true, true],
] as const;
const columnKey = (
  model: RehearsalLibrary['models'][number]['id'],
  [writer, profile, memes]: (typeof WRITERS)[number],
  byokModel: string | null = null,
) => rehearsalColumnKey(model, writer, profile, memes, byokModel);
const writerLabel = ([writer, profile, memes]: (typeof WRITERS)[number]) =>
  memes ? REHEARSAL_MEMES_LABEL : profile ? REHEARSAL_PROFILE_LABEL : REHEARSAL_WRITER_LABELS[writer];
const NEW_SCRIPT = '＋ 新脚本';

/**
 * 多轮预演: a script of 6-20 player lines run on up to three draft models side by side. The second
 * half of the 预演 tab, top to bottom: 测试集 · 题目 · 看脚本 on one row, the columns as one small grid (a header ticks a writer for
 * every model, a model's name ticks its row), 带关系与故事 and 评估说话方式, the one paid 运行 button with its cost; then 运行记录
 * (整理预演 · 导出 on its header, the last five runs, 更多) and the run that is open. Nothing here shows an id; the replies are
 * admin test data.
 */
export function rehearsalView(host: RehearsalHost) {
  let disposed = false,
    busy = false,
    library: RehearsalLibrary | null = null,
    pick: Pick = { kind: 'set', set: 'chat' },
    items: RehearsalItems = { available: false, items: [] },
    chosenItems = new Set<string>(),
    // The chosen COLUMNS, (model, writer) keys: `deepseek` is DeepSeek·旧, `deepseek-v8` DeepSeek·新.
    models = new Set<string>(remembered().models ?? ['deepseek']),
    withCast = false,
    judgeStyle = false,
    naturalWriter = false,
    castTouched = false,
    estimate: RehearsalEstimate | null = null,
    estimating = false,
    estimateFault = '',
    runs: RehearsalRunInfo[] = [],
    current: string | null = null,
    detail: RehearsalRunDetail | null = null,
    tab: 'chat' | 'counts' | 'memes' = 'chat',
    timer: unknown = null,
    allRuns = false,
    // What the result area shows right now, so a poll can change only what changed (see updateResult).
    painted: {
      runId: string;
      tab: string;
      shape: string;
      cells: Map<string, { el: HTMLElement; sig: string }>;
      head: HTMLElement;
      pane: HTMLElement;
      chipsSig: string;
      paneSig: string;
      table: HTMLElement | null;
    } | null = null,
    lastSig = '',
    idle = 0,
    seq = 0,
    pending: { id: string; sig: string } | null = null;
  const setTimer = host.poll?.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = host.poll?.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const newId = host.newId ?? (() => crypto.randomUUID());
  const gone = () => disposed || host.disposed();

  const panel = inlinePanel(host.inline);
  panel.body.classList.add('rh');
  const main = h('section', { class: 'rh-main' });
  panel.body.append(main);
  const setup = h('div', { class: 'rh-setup' });
  // 运行记录: its header (整理预演 · 导出) stays put; the list under it is repainted when the runs change
  const runCount = h('span', { class: 'rh-meta' });
  const runTitle = h('h4', { class: 'rh-runs-title' }, '运行记录', runCount);
  const runHead = h('div', { class: 'rh-runs-head', attrs: { 'data-export-anchor': '' } }, runTitle);
  const runList = h('div', { class: 'rh-runlist' });
  /** The character whose runs are listed. */
  let listed: string | null = null;
  const runsRead = listRead({
    content: [runList],
    retry: () => void open().catch(() => {}),
    // An answer that lands after another character was opened is dropped: that one's own read follows.
    disposed: () => gone() || host.characterId() !== listed,
  });
  const runBox = h(
    'section',
    { class: 'rh-runbox', attrs: { 'aria-label': '运行记录' } },
    runHead,
    runsRead.node,
    runList,
  );
  const result = h('div', { class: 'rh-result' });
  const manageHost = host.owner && host.confirm ? h('div', { class: 'pw-manage rh-manage' }) : null;
  main.append(setup, runBox, result);
  if (manageHost) runHead.append(manageHost);
  // 导出 (the lines and the scores of this character's runs), on the header of the list it exports; its row opens under it.
  const exportButton = host.makeExport?.(() => {
    const characterId = host.characterId();
    return characterId
      ? [
          {
            id: 'rehearsal',
            label: '多轮预演',
            kind: 'rehearsal',
            range: 'none',
            sheets: REHEARSAL_SHEETS,
            filters: () => ({ characterId }),
            tip: '这个角色的预演记录：每一轮的对话行和评分',
          },
        ]
      : [];
  });
  if (exportButton) runHead.append(h('div', { class: 'rh-export' }, exportButton));
  const targets = () =>
    runs.flatMap((r) => {
      const wrap = runList.querySelector<HTMLElement>(`[data-run="${r.runId}"]`);
      return wrap && !wrap.hidden
        ? [{ key: r.runId, el: wrap, slot: wrap, previews: 1, busy: r.status === 'running', isRun: true }]
        : [];
    });
  const reloadRuns = async () => {
    const id = host.characterId();
    if (!id) return;
    const read = await runsRead.read(
      () => host.api.list(id),
      (next) => {
        runs = next;
        current = runs[0]?.runId ?? null;
        detail = null;
        paintResult();
        return [runs.length, NO_RUNS];
      },
    );
    if (read) await load();
  };
  const manage =
    manageHost && host.owner && host.confirm
      ? previewManage(manageHost, {
          remove: async (runIds) => (await host.owner!.deleteRehearsals(runIds)).runs,
          confirm: host.confirm,
          run: host.run,
          toast: host.toast,
          disposed: gone,
          isOwner: () => host.isOwner?.() === true,
          reload: reloadRuns,
          targets,
        })
      : null;
  const syncManage = () => {
    manage?.sync();
    host.synced?.();
  };

  // ---- 测试集 · 题目 · 看脚本 -------------------------------------------------------------------------------------------------------
  const groups = () => {
    const keys = [...new Set((library?.sets ?? []).map((s) => groupKeyOf(s.label)))];
    const versions = keys.filter((k) => versionOf(k)).sort((a, b) => Number(versionOf(b)) - Number(versionOf(a)));
    const rank = (k: string) => {
      const at = GROUP_ORDER.indexOf(k);
      return at < 0 ? GROUP_ORDER.length : at;
    };
    const rest = keys.filter((k) => !versionOf(k)).sort((a, b) => rank(a) - rank(b));
    const out = [...versions, ...rest].map((k) => ({ key: `set:${k}`, label: GROUP_NAME[k] ?? k }));
    if (items.available) out.push({ key: 'memes', label: REHEARSAL_SET_LABELS.memes });
    out.push({ key: 'scripts', label: `我的脚本（${library?.scripts.length ?? 0}）` });
    return out;
  };
  const groupOfPick = (p: Pick): string => {
    if (p.kind === 'memes') return 'memes';
    if (p.kind === 'script' || p.kind === 'new') return 'scripts';
    const label = library?.sets.find((s) => s.set === p.set)?.label ?? '';
    return `set:${groupKeyOf(label)}`;
  };
  const topicValue = (p: Pick) =>
    p.kind === 'set' ? `set:${p.set}` : p.kind === 'script' ? `script:${p.id}` : p.kind === 'new' ? 'new' : '';
  const topics = (group: string): Array<{ value: string; text: string; pick: Pick }> => {
    if (group === 'memes') return [];
    if (group === 'scripts') {
      const own = (library?.scripts ?? []).map((s) => ({
        value: `script:${s.id}`,
        text: `${s.name} · ${s.turns.length} 轮`,
        pick: { kind: 'script', id: s.id } as Pick,
      }));
      return host.canEdit() ? [...own, { value: 'new', text: NEW_SCRIPT, pick: { kind: 'new' } }] : own;
    }
    return (library?.sets ?? [])
      .filter((s) => `set:${groupKeyOf(s.label)}` === group)
      .map((s) => ({
        value: `set:${s.set}`,
        text: `${topicOf(s.label)} · ${s.turns.length} 轮`,
        pick: { kind: 'set', set: s.set } as Pick,
      }));
  };
  const groupPick = h('select', { class: 'rh-group', attrs: { 'aria-label': '测试集' } });
  const topicPick = h('select', { class: 'rh-topic', attrs: { 'aria-label': '题目' } });
  const topicField = h('label', { class: 'admin-filter rh-field' }, h('span', { text: '题目' }), topicPick);
  const scriptFold = h('details', { class: 'rh-script' }) as HTMLDetailsElement;
  const scriptSummary = h('summary');
  disclosureButton(scriptSummary, '看脚本', false);
  const editor = h('div', { class: 'rh-editor' });
  scriptFold.append(scriptSummary, editor);
  scriptFold.addEventListener('toggle', () => {
    scriptSummary.setAttribute?.('aria-expanded', String(scriptFold.open === true));
    // a box made while its fold was shut had no width to fit to
    if (scriptFold.open) for (const box of editor.querySelectorAll('textarea.gb')) fitBox(box as HTMLTextAreaElement);
  });
  const pickRow = h(
    'div',
    { class: 'rh-pickrow' },
    h('label', { class: 'admin-filter rh-field' }, h('span', { text: '测试集' }), groupPick),
    topicField,
    scriptFold,
  );
  const chipsRow = h('div', { class: 'rh-chiprow' });
  groupPick.addEventListener('change', () => {
    const group = groupPick.value;
    if (group === 'memes') return choose({ kind: 'memes' });
    const first = topics(group)[0];
    choose(first ? first.pick : { kind: 'new' });
  });
  topicPick.addEventListener('change', () => {
    const hit = topics(groupPick.value).find((t) => t.value === topicPick.value);
    if (hit) choose(hit.pick);
  });
  const paintPicker = () => {
    const group = groupOfPick(pick);
    groupPick.replaceChildren(...groups().map((g) => h('option', { text: g.label, attrs: { value: g.key } })));
    groupPick.value = group;
    const list = topics(group);
    topicPick.replaceChildren(...list.map((t) => h('option', { text: t.text, attrs: { value: t.value } })));
    if (!list.length) topicPick.append(h('option', { text: '还没有脚本', attrs: { value: '', disabled: '' } }));
    topicPick.value = topicValue(pick);
    topicField.hidden = group === 'memes';
    scriptFold.hidden = pick.kind === 'memes';
    chipsRow.hidden = pick.kind !== 'memes';
    const writing = pick.kind === 'new' || (pick.kind === 'script' && host.canEdit());
    disclosureButton(
      scriptSummary,
      writing ? (pick.kind === 'new' ? '写脚本' : '编辑脚本') : '看脚本',
      scriptFold.open,
    );
    if (pick.kind === 'new') scriptFold.open = true;
  };

  // ---- the setup ----------------------------------------------------------------------------------------------------------
  const turnsOfPick = (): string[] | null => {
    if (pick.kind === 'set') return library?.sets.find((s) => s.set === (pick as { set: string }).set)?.turns ?? null;
    if (pick.kind === 'script')
      return library?.scripts.find((s) => s.id === (pick as { id: string }).id)?.turns ?? null;
    return null;
  };
  const source = (): RehearsalSource | null => {
    if (pick.kind === 'set') return { kind: 'set', set: pick.set };
    if (pick.kind === 'script') return { kind: 'script', scriptId: pick.id };
    if (pick.kind === 'memes') return { kind: 'memes', items: [...chosenItems] };
    return null;
  };
  const turnCount = () => (pick.kind === 'memes' ? chosenItems.size * 3 : (turnsOfPick()?.length ?? 0));
  /** What a run is frozen on: the saved draft; with none, the live published version. Only an unsaved edit blocks. */
  const base = () => {
    const d = host.draft();
    if (d) return { draftRevision: d.revision, profileHash: d.hash };
    const live = host.live?.() ?? null;
    return live === null ? null : { liveVersion: live };
  };
  const why = (): string => {
    if (!host.canStart()) return '没有预演权限';
    if (host.unsaved()) return '有未保存的修改';
    if (!base()) return '先保存草稿';
    if (pick.kind === 'new') return '先保存脚本';
    if (models.size === 0) return '选一个模型';
    const n = turnCount();
    if (pick.kind === 'memes' && (chosenItems.size < 2 || chosenItems.size > REHEARSAL_ITEMS_MAX))
      return `选 2–${REHEARSAL_ITEMS_MAX} 项`;
    const min = rehearsalTurnsMin(pick.kind === 'set' ? pick.set : undefined);
    if (n < min || n > REHEARSAL_TURNS_MAX) return `${min}–${REHEARSAL_TURNS_MAX} 轮`;
    if (estimateFault) return estimateFault;
    if (!estimate || estimating) return '估算中';
    if (busy) return '运行中';
    return '';
  };
  const send = paidButton({
    name: 'rehearsal',
    label: () => (estimate ? `运行 · ${estimate.calls} 次调用 · ${dollars(estimate.totalMicros)}` : '运行'),
    confirmLabel: () => `确认付费 · ${estimate ? dollars(estimate.totalMicros) : ''}`,
    reason: why,
    onConfirm: () => void start(),
    setTimer,
    clearTimer,
  });
  // 带关系与故事 and 评估说话方式 are two plain checkboxes on one row, before the one paid button.
  const option = (text: string, key: string, tip?: string) => {
    const input = h('input', { attrs: { type: 'checkbox', 'data-opt': key } }) as HTMLInputElement;
    const name = h('span', { text });
    if (tip) hoverValue(name, tip);
    return { input, label: h('label', { class: 'rh-opt' }, input, name) };
  };
  const castBox = option('带关系与故事', 'cast');
  castBox.input.addEventListener('change', () => {
    if (pick.kind === 'memes') return;
    withCast = castBox.input.checked;
    castTouched = true;
    paintSetup();
    refreshEstimate();
  });
  // Also have the judge read how each column talks (one more call per column, shown in the estimate).
  const styleBox = option(
    '评估说话方式',
    'style',
    '让评审读每一列的回复：说了自己的事、主动起话题、情绪起伏。每列多一次评审调用，费用已计入。',
  );
  styleBox.input.addEventListener('change', () => {
    judgeStyle = styleBox.input.checked;
    refreshEstimate();
  });
  // 自然度新版 for THIS run: the columns that have it are 新+档案 and 新+档案+梗, so it can only be ticked with one of them chosen.
  const hasProfileColumn = () => [...models].some((key) => parseRehearsalColumn(key)?.profile === true);
  const naturalBox = option(
    '自然度新版',
    'natural',
    '只对「新+档案」「新+档案+梗」列生效；这一次运行的这些列都用新版。',
  );
  naturalBox.input.addEventListener('change', () => {
    naturalWriter = naturalBox.input.checked;
    refreshEstimate();
  });
  const settings = h(
    'div',
    { class: 'rh-settings' },
    h('div', { class: 'rh-opts' }, castBox.label, styleBox.label, naturalBox.label),
    send.root,
  );
  // ---- the columns: one small grid -----------------------------------------------------------------------------------------
  const modelBox = h('div', { class: 'rh-models' });
  const usable = () => (library?.models ?? []).filter((m) => m.available);
  const tick = (keys: string[]) => {
    const all = keys.length > 0 && keys.every((k) => models.has(k));
    for (const k of keys) {
      if (all) models.delete(k);
      else models.add(k);
    }
    columnsChanged();
  };
  const columnsChanged = () => {
    remember({ models: [...models] });
    paintSetup();
    refreshEstimate();
  };
  // The grid is built once per library and only re-ticked afterwards, so a tick animates instead of being redrawn.
  let modelsBuiltFor: RehearsalLibrary | null = null;
  const byokChoice = new Map<string, string>();
  const paintModels = () => {
    if (modelsBuiltFor === library && modelBox.childElementCount > 0) {
      for (const b of modelBox.querySelectorAll<HTMLElement>('button.rh-toggle'))
        b.setAttribute('aria-pressed', String(models.has(b.dataset.model ?? '')));
      return;
    }
    modelsBuiltFor = library;
    // Claude / GPT first take a model from the list their test key gives (chosen here the way a player chooses); their columns are
    // made for that model.
    const chosenFor = (m: RehearsalLibrary['models'][number]) => {
      const choices = m.choices ?? [];
      return choices.length ? (byokChoice.get(m.id) ?? choices[0]!.id) : null;
    };
    const head = h('tr', {}, h('th', { class: 'rh-corner', text: '模型', attrs: { scope: 'col' } }));
    for (const w of WRITERS) {
      const b = h('button', { class: 'rh-colhead', text: writerLabel(w), attrs: { type: 'button' } });
      hoverValue(b, `每个模型都勾上或都去掉「${writerLabel(w)}」`);
      b.addEventListener('click', () => tick(usable().map((m) => columnKey(m.id, w, chosenFor(m)))));
      head.append(h('th', { attrs: { scope: 'col' } }, b));
    }
    const body = h('tbody');
    // One row per model: its four writers, 旧 (the writer every reply has today), 新, 新+档案 and 新+档案+梗.
    for (const m of library?.models ?? []) {
      const choices = m.choices ?? [];
      const chosen = chosenFor(m);
      const keys = WRITERS.map((w) => columnKey(m.id, w, chosen));
      const name = m.available
        ? h('button', { class: 'rh-model-name', text: m.label, attrs: { type: 'button' } })
        : h('span', { class: 'rh-model-name', text: m.label });
      if (m.available) name.addEventListener('click', () => tick(keys));
      else hoverValue(name, '此环境未配置');
      const nameCell = h('th', { attrs: { scope: 'row' } }, name);
      if (chosen !== null) {
        const select = h(
          'select',
          { class: 'rh-model-pick', attrs: { 'aria-label': `${m.label} 模型` } },
          ...choices.map((c) =>
            h('option', { text: c.name === c.id ? c.id : `${c.name} · ${c.id}`, attrs: { value: c.id } }),
          ),
        );
        select.value = chosen;
        select.addEventListener('change', () => {
          // The pressed columns of this provider move to the newly chosen model.
          const next = select.value;
          const moved = [...models].filter((k) => parseRehearsalColumn(k)?.model === m.id);
          for (const k of moved) {
            const c = parseRehearsalColumn(k)!;
            models.delete(k);
            models.add(rehearsalColumnKey(m.id, c.writer, c.profile, c.memes, next));
          }
          byokChoice.set(m.id, next);
          modelsBuiltFor = null;
          paintModels();
          columnsChanged();
        });
        nameCell.append(select);
      }
      const row = h(
        'tr',
        { class: 'rh-model', attrs: { 'aria-label': m.label, ...(m.available ? {} : { 'data-off': 'true' }) } },
        nameCell,
      );
      WRITERS.forEach((w, i) => {
        const key = keys[i]!;
        const b = h(
          'button',
          {
            class: 'rh-toggle',
            attrs: { type: 'button', 'aria-pressed': String(models.has(key)), 'data-model': key },
          },
          h('span', { class: 'rh-box', attrs: { 'aria-hidden': 'true' } }),
          // the writer's name, read out with the button (the column header shows it once for the eye)
          h('span', { class: 'rh-sr', text: writerLabel(w) }),
        );
        b.disabled = !m.available;
        b.addEventListener('click', () => {
          if (models.has(key)) models.delete(key);
          else models.add(key);
          columnsChanged();
        });
        row.append(h('td', {}, b));
      });
      body.append(row);
    }
    modelBox.replaceChildren(h('table', { class: 'rh-cols' }, h('thead', {}, head), body));
  };
  const paintChips = () => {
    const chips = h('div', { class: 'rh-chips', attrs: { role: 'group', 'aria-label': '梗与故事' } });
    for (const it of items.items) {
      const b = h('button', {
        class: 'rh-chip',
        text: it.label,
        attrs: { type: 'button', 'aria-pressed': String(chosenItems.has(it.key)), 'data-kind': it.kind },
      });
      b.addEventListener('click', () => {
        if (chosenItems.has(it.key)) chosenItems.delete(it.key);
        else if (chosenItems.size < REHEARSAL_ITEMS_MAX) chosenItems.add(it.key);
        paintChips();
        paintSetup();
        refreshEstimate();
      });
      chips.append(b);
    }
    chipsRow.replaceChildren(
      chips,
      h('p', { class: 'rh-note', text: `${chosenItems.size} 项 · ${chosenItems.size * 3} 轮` }),
    );
  };
  const paintEditor = () => {
    editor.replaceChildren();
    if (pick.kind === 'memes') {
      paintChips();
      return;
    }
    const saved =
      pick.kind === 'script' ? library?.scripts.find((s) => s.id === (pick as { id: string }).id) : undefined;
    const editable = (pick.kind === 'new' || pick.kind === 'script') && host.canEdit();
    const turns = turnsOfPick() ?? [];
    const name = h('input', {
      attrs: {
        type: 'text',
        maxlength: '30',
        placeholder: '如 周末闲聊',
        'aria-label': '脚本名',
        'data-one-line': 'name',
      },
    });
    name.value = saved?.name ?? '';
    // one line a turn; it grows with the script up to ten lines, then scrolls inside itself
    const area = growBox(h('textarea', { attrs: { 'aria-label': '脚本，一行一轮' } }), 'para', { multiline: true });
    area.value = turns.join('\n');
    area.readOnly = !editable;
    const count = h('span', { class: 'rh-count' });
    const save = h('button', { class: 'admin-secondary', text: '保存', attrs: { type: 'button' } });
    const del = h('button', { class: 'admin-secondary', text: '删除', attrs: { type: 'button' } });
    const copy = h('button', { class: 'admin-secondary', text: '复制为我的脚本', attrs: { type: 'button' } });
    const check = () => {
      const l = lines(area.value);
      const bad = l.some((x) => charLength(x) > REHEARSAL_TURN_CHARS);
      count.textContent = `${l.length} 轮`;
      count.dataset.bad = String(l.length < REHEARSAL_TURNS_MIN || l.length > REHEARSAL_TURNS_MAX || bad);
      save.disabled = busy || !name.value.trim() || count.dataset.bad === 'true';
    };
    area.addEventListener('input', check);
    name.addEventListener('input', check);
    save.addEventListener('click', () => {
      const body = { requestId: newId(), id: saved?.id ?? null, name: name.value.trim(), turns: lines(area.value) };
      void host.run(async () => {
        busy = true;
        try {
          const s = await host.api.saveScript(body);
          library = await host.api.library();
          pick = { kind: 'script', id: s.id };
          remember({ group: 'scripts', topic: topicValue(pick) });
          host.toast('已保存', 'ok');
        } finally {
          busy = false;
        }
        render();
        refreshEstimate();
      });
    });
    let armed: ReturnType<typeof setTimeout> | null = null;
    del.addEventListener('click', () => {
      if (!saved) return;
      if (!armed) {
        del.textContent = '确认删除';
        armed = setTimeout(() => {
          armed = null;
          del.textContent = '删除';
        }, 4000);
        return;
      }
      clearTimeout(armed);
      void host.run(async () => {
        await host.api.deleteScript({ requestId: newId(), id: saved.id });
        library = await host.api.library();
        const first = topics('scripts')[0];
        choose(first ? first.pick : { kind: 'new' });
      });
    });
    copy.addEventListener('click', () => {
      choose({ kind: 'new' });
      const box = editor.querySelector('textarea') as HTMLTextAreaElement;
      box.value = turns.join('\n');
      box.dispatchEvent(new Event('input'));
    });
    if (editable) editor.append(h('label', { class: 'rh-name' }, h('span', { text: '脚本名' }), name));
    editor.append(area);
    const actions = h('div', { class: 'rh-actions' }, count);
    if (editable) actions.append(save, ...(saved ? [del] : []));
    else if (host.canEdit()) actions.append(copy);
    editor.append(actions);
    check();
  };
  const paintSetup = () => {
    if (pick.kind === 'memes') withCast = true;
    castBox.input.checked = withCast;
    castBox.input.disabled = pick.kind === 'memes';
    styleBox.input.checked = judgeStyle;
    // Without such a column there is nothing for it to act on: it is cleared, so it never comes back by itself.
    if (!hasProfileColumn()) naturalWriter = false;
    naturalBox.input.disabled = !hasProfileColumn();
    naturalBox.input.checked = naturalWriter;
    paintModels();
    paintTemps();
    send.refresh();
  };
  // ---- 温度列: a 新 column once more, with a draft temperature of its own ------------------------------------------------------
  const tempPick = h('select', { attrs: { 'aria-label': '温度列' } });
  const tempInput = h('input', {
    attrs: { type: 'number', step: '0.05', inputmode: 'decimal', 'aria-label': '温度', placeholder: '如 1.1' },
  });
  const tempAdd = h('button', { class: 'admin-secondary', text: '加一列', attrs: { type: 'button' } });
  const tempWhy = h('span', { class: 'rh-meta', attrs: { 'data-reason': 'temperature' } });
  const tempName = h('span', { text: '温度' });
  hoverValue(tempName, '只改这一列初稿的温度，审核和线上回复不变');
  const tempChips = h('div', { class: 'rh-chips rh-temps', attrs: { role: 'group', 'aria-label': '温度列' } });
  const tempBar = h(
    'div',
    { class: 'rh-tempbar' },
    h('label', { class: 'admin-filter rh-field' }, h('span', { text: '温度列' }), tempPick),
    h('label', { class: 'admin-filter rh-field' }, tempName, tempInput),
    tempAdd,
    tempWhy,
  );
  const tempRow = h('div', { class: 'rh-temprow' }, tempBar, tempChips);
  /** The 新 columns that can take a temperature here (a model whose draft has one, set up in this environment). */
  const tempBases = () =>
    usable()
      .filter((m) => REHEARSAL_TEMPERATURE_RANGES[m.id])
      .flatMap((m) => WRITERS.filter(([writer]) => writer === 'v8').map((w) => columnKey(m.id, w)));
  /** The column the bar would add, or why it cannot. */
  const tempChoice = (): { key: string } | { why: string } => {
    const base = parseRehearsalColumn(tempPick.value);
    const range = base && REHEARSAL_TEMPERATURE_RANGES[base.model];
    if (!base || !range) return { why: '' };
    const text = tempInput.value.trim(),
      value = Number(text);
    if (!/^\d(\.\d{1,2})?$/.test(text) || !rehearsalTemperatureAllowed(base.model, value))
      return { why: `${range.min}–${range.max}` };
    const key = rehearsalColumnKey(base.model, base.writer, base.profile, base.memes, null, value);
    if (models.has(key)) return { why: '已经加过' };
    if (models.size >= REHEARSAL_COLUMNS_MAX) return { why: `最多 ${REHEARSAL_COLUMNS_MAX} 列` };
    return { key };
  };
  const checkTemp = () => {
    const choice = tempChoice();
    const range = REHEARSAL_TEMPERATURE_RANGES[parseRehearsalColumn(tempPick.value)?.model ?? 'deepseek'];
    if (range) {
      tempInput.min = String(range.min);
      tempInput.max = String(range.max);
    }
    tempAdd.disabled = !('key' in choice);
    tempWhy.textContent = 'why' in choice ? choice.why : '';
  };
  // Chips are kept by key, so only a chip that is new fades in and a removed one fades out in place.
  const tempShown = new Map<string, HTMLElement>();
  const tempChip = (key: string) => {
    const label = rehearsalColumnLabel(key);
    const chip = h('button', {
      class: 'rh-chip rh-temp',
      text: `${label} ×`,
      attrs: { type: 'button', 'aria-label': `删除 ${label}`, 'data-temp': key },
    });
    chip.addEventListener('click', () => {
      models.delete(key);
      columnsChanged();
    });
    return chip;
  };
  function paintTemps() {
    const bases = tempBases();
    tempRow.hidden = bases.length === 0;
    // the column a ticked box already names comes first, so adding a second temperature of it takes one value and one click
    const chosen = bases.includes(tempPick.value)
      ? tempPick.value
      : (bases.find((k) => models.has(k)) ?? bases[0] ?? '');
    tempPick.replaceChildren(
      ...bases.map((key) => h('option', { text: rehearsalColumnLabel(key), attrs: { value: key } })),
    );
    tempPick.value = chosen;
    const keys = orderRehearsalColumns([...models]).filter((k) => parseRehearsalColumn(k)?.temperature !== undefined);
    for (const [key, chip] of tempShown)
      if (!keys.includes(key)) {
        tempShown.delete(key);
        chip.classList.add('is-leaving');
        setTimer(() => chip.remove(), 200);
      }
    for (const key of keys) if (!tempShown.has(key)) tempShown.set(key, tempChip(key));
    tempChips.append(...keys.map((key) => tempShown.get(key)!));
    checkTemp();
  }
  tempPick.addEventListener('change', checkTemp);
  tempInput.addEventListener('input', checkTemp);
  tempAdd.addEventListener('click', () => {
    const choice = tempChoice();
    if (!('key' in choice)) return;
    models.add(choice.key);
    tempInput.value = '';
    columnsChanged();
  });
  setup.append(pickRow, chipsRow, modelBox, tempRow, settings);

  // ---- the estimate ---------------------------------------------------------------------------------------------------------
  function refreshEstimate() {
    const mine = ++seq;
    estimate = null;
    estimateFault = '';
    const d = base(),
      src = source(),
      id = host.characterId();
    if (!d || !src || !id || models.size === 0 || host.unsaved()) return send.refresh();
    if (
      turnCount() < rehearsalTurnsMin(pick.kind === 'set' ? pick.set : undefined) ||
      turnCount() > REHEARSAL_TURNS_MAX
    )
      return send.refresh();
    estimating = true;
    send.refresh();
    host.api
      .estimate(id, {
        ...d,
        source: src,
        models: orderRehearsalColumns([...models]),
        withCast,
        style: judgeStyle,
        naturalWriter,
      })
      .then((e) => {
        if (mine === seq && !gone()) estimate = e;
      })
      .catch((error: unknown) => {
        if (mine === seq && !gone()) estimateFault = '无法估算';
        void error;
      })
      .finally(() => {
        if (mine === seq && !gone()) {
          estimating = false;
          send.refresh();
        }
      });
  }
  async function start() {
    const d = base(),
      src = source(),
      id = host.characterId();
    if (!d || !src || !id || !estimate || busy) return;
    const body = {
      ...d,
      source: src,
      models: orderRehearsalColumns([...models]),
      withCast,
      ...(judgeStyle ? { style: true } : {}),
      ...(naturalWriter ? { naturalWriter: true } : {}),
      acknowledgeMicros: estimate.totalMicros,
    };
    const sig = JSON.stringify(body);
    // A retry of the SAME inputs reuses the request id, so a lost answer never starts a second run.
    if (!pending || pending.sig !== sig) pending = { id: newId(), sig };
    const requestId = pending.id;
    await host.run(async () => {
      busy = true;
      send.refresh();
      try {
        const started = await host.api.start(id, { ...body, requestId });
        pending = null;
        runs = await host.api.list(id);
        current = started.runId;
        tab = 'chat';
        lastSig = '';
        idle = 0;
        painted = null;
        await load();
        host.toast('已开始', 'info');
      } catch (error) {
        if ((error as { code?: string })?.code === 'REHEARSAL_ESTIMATE_CHANGED') {
          pending = null;
          refreshEstimate();
        }
        throw error;
      } finally {
        busy = false;
        send.refresh();
      }
    });
  }

  // ---- results ------------------------------------------------------------------------------------------------------------------
  const stopPoll = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  async function load() {
    const id = host.characterId();
    if (!id || !current || gone()) return;
    const mine = current;
    let changed = true;
    try {
      const d = await host.api.detail(id, mine);
      if (gone() || mine !== current) return;
      const sig = JSON.stringify(d);
      changed = sig !== lastSig;
      lastSig = sig;
      detail = d;
      runs = runs.map((r) => (r.runId === mine ? d.run : r));
      if (changed || !painted) updateResult();
    } catch {
      /* the next poll asks again */
    }
    stopPoll();
    // Nothing new = the next look comes later (2.5 s, then 4, 6.4 ... up to 20 s); a change starts over; a finished run stops.
    idle = changed ? 0 : Math.min(idle + 1, 8);
    if (!gone() && panel.isOpen() && detail?.run.status === 'running')
      timer = setTimer(() => void load(), Math.min(POLL_MS * 1.6 ** idle, POLL_MAX_MS));
  }
  const cellSig = (cell: RehearsalCell) =>
    JSON.stringify([cell.state, cell.errorCode, cell.bubbles, cell.answered, cell.plan]);
  const bubbleList = (cell: RehearsalCell, key = '', player = '', reply?: { model: string; turn: number }) => {
    const box = h('div', {
      class: 'rh-cell',
      attrs: { 'data-state': cell.state, ...(key ? { 'data-cell': key } : {}) },
    });
    if (cell.state === 'done' && cell.bubbles) {
      for (const b of cell.bubbles) {
        // ⭐ opens the 说话档案 adopt box for this character's draft with this line (and what the player said).
        const star = host.adopt
          ? h('button', {
              class: 'rh-star',
              text: '⭐',
              attrs: { type: 'button', 'aria-label': '加入说话档案', 'data-star': '1' },
            })
          : null;
        if (star) {
          hoverValue(star, '加入说话档案');
          star.addEventListener('click', () => {
            const id = host.characterId();
            // The box opens under the result table, outside the 多轮预演 table's scroll area.
            if (id)
              host.adopt!({
                characterId: id,
                player,
                reply: b,
                anchor: star.closest<HTMLElement>('.rh-scrollwrap'),
                opener: star,
              });
          });
        }
        box.append(h('p', { class: 'rh-bubble' }, h('span', { class: 'rh-bubble-text', text: b }), star));
      }
      if (cell.answered === false) box.append(statusBadge('未答全', 'warn'));
      const runId = detail?.run.runId;
      if (host.voice && reply && runId) box.append(host.voice.footer({ runId, ...reply }));
      // What she read and what she aimed for (owner only; a player never gets this).
      if (cell.plan)
        box.append(
          h('p', {
            class: 'rh-plan admin-hint',
            text: `读到：${cell.plan.read}　目的：${cell.plan.aim}`,
            attrs: { 'data-plan': '1' },
          }),
        );
    } else {
      const tone = cell.state === 'unconfirmed' ? 'warn' : cell.state === 'failed' ? 'danger' : 'neutral';
      const chip =
        cell.state === 'running' || cell.state === 'pending'
          ? h('span', { class: 'rh-wait', text: CELL_TEXT[cell.state] })
          : statusBadge(CELL_TEXT[cell.state], tone);
      if (cell.errorCode) hoverValue(chip, errorText(cell.errorCode), true);
      box.append(chip);
    }
    return box;
  };
  /**
   * every result table scrolls sideways inside its own box (wheel, trackpad, keyboard, or the bar below). The box's own
   * scrollbar would sit under the LAST row, out of sight on a long table, so it is hidden and `.rh-hbar` stands in for it: a plain
   * scrollbar, sticky at the bottom of the panel while any of the table is on screen, kept in step with the box both ways.
   */
  const scrollBox = (inner: HTMLElement) => {
    const box = h(
      'div',
      { class: 'rh-scroll', attrs: { tabindex: '0', role: 'region', 'aria-label': '结果表' } },
      inner,
    );
    const fill = h('i');
    const bar = h('div', { class: 'rh-hbar', attrs: { 'aria-hidden': 'true' } }, fill);
    // Compare scroll positions rather than clearing a flag after one frame: a late scroll event can pull the bar
    // back mid-drag. `echo` holds, for each side, the position this code last wrote to it; an event that reports that position is the
    // echo and is dropped.
    const echo = new Map<HTMLElement, number>();
    const sync = (a: HTMLElement, b: HTMLElement) => () => {
      if (echo.get(a) === a.scrollLeft) {
        echo.delete(a);
        return;
      }
      echo.delete(a);
      if (Math.abs(b.scrollLeft - a.scrollLeft) < 0.5) return;
      const before = b.scrollLeft;
      b.scrollLeft = a.scrollLeft;
      if (b.scrollLeft !== before) echo.set(b, b.scrollLeft);
    };
    box.addEventListener('scroll', sync(box, bar));
    bar.addEventListener('scroll', sync(bar, box));
    const measure = () => {
      // the same distance to scroll on both: the bar is a little wider than the box (the box has a border)
      fill.style.setProperty('--rh-fill', `${bar.clientWidth + box.scrollWidth - box.clientWidth}px`);
      bar.hidden = box.scrollWidth <= box.clientWidth + 1;
    };
    // Written on the next frame, not inside the observer's own delivery: with a real (classic) scrollbar WebKit reports
    // "ResizeObserver loop completed with undelivered notifications" when this layout change lands in the same frame.
    let measuring = false;
    const size = () => {
      if (measuring) return;
      measuring = true;
      requestAnimationFrame(() => {
        measuring = false;
        measure();
      });
    };
    if (typeof ResizeObserver !== 'undefined') {
      const watch = new ResizeObserver(size);
      watch.observe(box);
      watch.observe(inner);
    }
    return h('div', { class: 'rh-scrollwrap' }, box, bar);
  };
  const conversation = (d: RehearsalRunDetail) => {
    const grid = h('div', { class: 'rh-grid', attrs: { role: 'table' } });
    grid.style.setProperty('--rh-cols', String(d.columns.length));
    grid.append(h('div', { class: 'rh-head rh-corner', text: '玩家' }));
    for (const c of d.columns)
      grid.append(h('div', { class: 'rh-head', text: c.label, attrs: { 'data-model': c.key } }));
    d.turns.forEach((turn, i) => {
      const row = h('div', { class: 'rh-row', attrs: { role: 'row' } });
      row.style.setProperty('--rh-i', String(Math.min(i, 12)));
      const who = h(
        'div',
        { class: 'rh-player' },
        h('span', { class: 'rh-n', text: String(i + 1) }),
        h('p', { text: turn.text || '…' }),
      );
      if (turn.role)
        who.append(statusBadge(turn.role === 'hint' ? '暗示' : '相似', turn.role === 'hint' ? 'info' : 'neutral'));
      row.append(who);
      for (const c of d.columns)
        row.append(bubbleList(c.cells[i]!, `${i}:${c.key}`, turn.text ?? '', { model: c.key, turn: i + 1 }));
      grid.append(row);
    });
    return scrollBox(grid);
  };
  type Column = RehearsalRunDetail['columns'][number];
  /** One row of the counts table: its label, an optional note under it, and per column the shown text and the number that rolls. */
  interface CountRow {
    label: string;
    note?: string;
    value: (c: Column) => { text: string; n: number | null; over?: boolean; state?: RehearsalStyle['state'] };
  }
  const plain = (text: (c: RehearsalCounts) => string, num: (c: RehearsalCounts) => number | null) => (c: Column) => ({
    text: text(c.counts),
    n: num(c.counts),
  });
  /** The three counts the judge reads; only a run that has a 新 column judges them. */
  const styleValue = (pick: (s: RehearsalStyle) => number | null) => (c: Column) => ({
    text: pick(c.style) === null ? '—' : `${pick(c.style)} / ${c.counts.replies}`,
    n: pick(c.style),
    state: c.style.state,
  });
  /** The target for 以问句结尾: about one reply in three, or fewer. */
  const QUESTION_TARGET = 1 / 3;
  const COUNT_ROWS: CountRow[] = [
    {
      label: '答全每条',
      value: plain(
        (c) => (c.answeredAll === null ? '—' : `${c.answeredAll} / ${c.replies}`),
        (c) => c.answeredAll,
      ),
    },
    {
      label: '没问的建议',
      value: plain(
        (c) => String(c.unaskedAdvice),
        (c) => c.unaskedAdvice,
      ),
    },
    // Only a 新+档案+梗 column has them (— elsewhere): counted by code from the script, the same on every read.
    {
      label: '命中的梗',
      note: '按回复累计',
      value: (c) => ({ text: c.netMemes ? String(c.netMemes.matched) : '—', n: c.netMemes?.matched ?? null }),
    },
    {
      label: '给出释义',
      note: '每条回复最多 3 条',
      value: (c) => ({ text: c.netMemes ? String(c.netMemes.given) : '—', n: c.netMemes?.given ?? null }),
    },
    { label: '说了自己的事', note: '自己的生活或看法', value: styleValue((s) => s.sharedOwn) },
    { label: '主动起话题', note: '起了话题或转了话题', value: styleValue((s) => s.startedTopic) },
    { label: '情绪起伏', note: '情绪露在用词里', value: styleValue((s) => s.showedEmotion) },
    {
      label: '以问句结尾',
      note: '目标：约三条里不超过一条',
      value: (c) => ({
        text: `${c.counts.endsWithQuestion} / ${c.counts.replies}`,
        n: c.counts.endsWithQuestion,
        over: c.counts.replies > 0 && c.counts.endsWithQuestion / c.counts.replies > QUESTION_TARGET,
      }),
    },
    {
      label: '平均字数',
      value: plain(
        (c) => (c.avgChars === null ? '—' : String(c.avgChars)),
        (c) => c.avgChars,
      ),
    },
    {
      label: '平均气泡',
      value: plain(
        (c) => (c.avgBubbles === null ? '—' : String(c.avgBubbles)),
        (c) => c.avgBubbles,
      ),
    },
    // Counted by code from the stored replies (the same on every read). A 行-family opener sounds dismissive.
    {
      label: '行类敷衍',
      note: '行 / 行吧 / 行行行 / 行了行了 / 好吧好吧 / 随你 / 得了 开头',
      value: plain(
        (c) => String(c.fillers),
        (c) => c.fillers,
      ),
    },
    {
      label: '目的分布',
      note: '新写法的每条回复想让对方感到什么',
      value: (c) => ({
        text: Object.keys(c.counts.aims).length
          ? Object.entries(c.counts.aims)
              .map(([aim, n]) => `${aim} ${n}`)
              .join('、')
          : '—',
        n: null,
      }),
    },
    {
      label: '客服腔',
      value: plain(
        (c) => String(c.customerService),
        (c) => c.customerService,
      ),
    },
    {
      label: '重复',
      value: plain(
        (c) => String(c.repeated),
        (c) => c.repeated,
      ),
    },
    {
      label: '未确认',
      value: plain(
        (c) => String(c.unconfirmed),
        (c) => c.unconfirmed,
      ),
    },
  ];
  const STYLE_LABELS = new Set(['说了自己的事', '主动起话题', '情绪起伏']);
  const countsTable = (d: RehearsalRunDetail) => {
    const table = h('table', { class: 'rh-counts' });
    table.style.setProperty('--rh-cols', String(d.columns.length));
    table.append(
      h('thead', {}, h('tr', {}, h('th', { text: '' }), ...d.columns.map((c) => h('th', { text: c.label })))),
    );
    const body = h('tbody');
    const judgesStyle = d.columns.some((c) => c.style.state !== 'none');
    const hasNet = d.columns.some((c) => c.netMemes !== null);
    for (const row of COUNT_ROWS) {
      if (!judgesStyle && STYLE_LABELS.has(row.label)) continue;
      if (!hasNet && (row.label === '命中的梗' || row.label === '给出释义')) continue;
      const head = h('th', { attrs: { scope: 'row' } }, h('span', { text: row.label }));
      if (row.note) head.append(h('span', { class: 'rh-note', text: row.note }));
      const tr = h('tr', {}, head);
      for (const c of d.columns) {
        const td = h('td');
        const { text, n, over, state } = row.value(c);
        if (over) td.classList.add('rh-over');
        if (n === null) {
          // A judged row with no number says why: still waiting, not sure, or the judge's answer did not hold.
          if (state === 'unconfirmed') td.append(statusBadge('未确认', 'warn'));
          else if (state === 'failed' || state === 'skipped')
            td.append(h('span', { class: 'rh-wait', text: '未得出' }));
          else if (state === 'pending') td.append(h('span', { class: 'rh-wait', text: '等待' }));
          else td.textContent = '—';
        } else {
          const span = h('span', { class: 'rh-num' });
          // The value rolls only when it is a plain number.
          if (/^[\d.]+$/.test(text))
            rollNumber(span, n, (v) => (Number.isInteger(n) ? String(Math.round(v)) : v.toFixed(1)));
          else span.textContent = text;
          td.append(span);
          if (over) td.append(h('span', { class: 'rh-over-mark', text: '偏多' }));
        }
        tr.append(td);
      }
      body.append(tr);
    }
    // The codes behind the failed, unconfirmed and unsent cells, counted per code.
    if (d.columns.some((c) => Object.keys(c.counts.codes).length > 0)) {
      const tr = h('tr', { attrs: { 'data-row': 'codes' } }, h('th', { text: '代码', attrs: { scope: 'row' } }));
      for (const c of d.columns) {
        const td = h('td');
        for (const [code, n] of Object.entries(c.counts.codes).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))
          td.append(h('div', { class: 'rh-code', text: `${code} × ${n}` }));
        tr.append(td);
      }
      body.append(tr);
    }
    table.append(body);
    return table;
  };
  const phraseEditor = () => {
    const box = h('details', { class: 'rh-words' });
    disclosureDetails(box, '词表');
    const cs = h('textarea', { attrs: { rows: '5', 'aria-label': '客服腔' } });
    const ad = h('textarea', { attrs: { rows: '5', 'aria-label': '没问的建议' } });
    cs.value = (library?.phrases.customerService ?? []).join('\n');
    ad.value = (library?.phrases.advice ?? []).join('\n');
    const save = h('button', { class: 'admin-secondary', text: '保存词表', attrs: { type: 'button' } });
    save.disabled = !host.canEdit();
    save.addEventListener(
      'click',
      () =>
        void host.run(async () => {
          const saved = await host.api.savePhrases({
            requestId: newId(),
            customerService: lines(cs.value),
            advice: lines(ad.value),
          });
          if (library) library = { ...library, phrases: saved };
          host.toast('已保存', 'ok');
          await load();
        }),
    );
    box.append(
      h(
        'div',
        { class: 'rh-words-grid' },
        h('label', {}, h('span', { text: '客服腔' }), cs),
        h('label', {}, h('span', { text: '没问的建议' }), ad),
      ),
      save,
    );
    return box;
  };
  const markCell = (
    cell: RehearsalMemeCell | undefined,
    pick_: (c: RehearsalMemeCell) => boolean | null,
    good: boolean,
  ) => {
    if (!cell || cell.state !== 'judged') {
      const state = cell?.state ?? 'pending';
      return state === 'unconfirmed'
        ? statusBadge('未确认', 'warn')
        : h('span', { class: 'rh-wait', text: state === 'pending' ? '等待' : '—' });
    }
    const v = pick_(cell);
    if (v === null) return h('span', { class: 'rh-wait', text: '—' });
    // For hints and own side true is good; for the look-alike true is the false trigger (bad).
    return statusBadge(
      good ? (v ? '命中' : '漏') : v ? '误触' : '没误触',
      good ? (v ? 'ok' : 'danger') : v ? 'danger' : 'ok',
    );
  };
  const memeTable = (d: RehearsalRunDetail) => {
    const table = h('table', { class: 'rh-counts rh-memes' });
    table.style.setProperty('--rh-cols', String(d.columns.length));
    table.append(
      h(
        'thead',
        {},
        h('tr', {}, h('th', { text: '' }), h('th', { text: '' }), ...d.columns.map((c) => h('th', { text: c.label }))),
      ),
    );
    const body = h('tbody');
    for (const row of d.memes ?? []) {
      // The sentence behind each phrasing row (on hover, focus or tap), so the owner sees which wording missed.
      const parts: Array<[string, (c: RehearsalMemeCell) => boolean | null, boolean, string | null]> = [
        ['暗示一', (c) => c.hints[0] ?? null, true, row.hints[0]],
        ['暗示二', (c) => c.hints[1] ?? null, true, row.hints[1]],
        ['相似句', (c) => c.falseTrigger, false, row.lookAlike],
        ['自己的视角', (c) => c.ownSide, true, null],
      ];
      parts.forEach(([label, getter, good, sentence], i) => {
        const tr = h('tr', { attrs: { 'data-first': String(i === 0) } });
        if (i === 0) {
          const inner = h(
            'div',
            { class: 'rh-item' },
            h('span', { text: row.label }),
            statusBadge(row.kind === 'meme' ? '梗' : '故事', 'neutral'),
          );
          if (!row.played) inner.append(statusBadge('未写出暗示', 'warn'));
          const th = h('th', { attrs: { rowspan: '4', scope: 'rowgroup' } }, inner);
          tr.append(th);
        }
        const rowHead = h('th', { text: label, attrs: { scope: 'row' } });
        if (sentence) {
          const tip = h('span', { class: 'rh-sentence', text: sentence });
          rowHead.setAttribute('tabindex', '0');
          rowHead.append(tip);
          bindTip(rowHead, tip, rowHead, true);
        }
        tr.append(rowHead);
        for (const c of d.columns)
          tr.append(
            h(
              'td',
              {},
              row.played ? markCell(row.models[c.key], getter, good) : h('span', { class: 'rh-wait', text: '—' }),
            ),
          );
        body.append(tr);
      });
    }
    table.append(body);
    return table;
  };
  /** The nearest ancestor that scrolls, so a full repaint puts the page back where it was. */
  const scroller = () => {
    for (let el: HTMLElement | null = result; el; el = el.parentElement)
      if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) return el;
    return document.scrollingElement as HTMLElement | null;
  };
  const shapeOf = (d: RehearsalRunDetail) =>
    `${d.turns.length}|${d.columns.map((c) => c.key).join(',')}|${d.memes ? 1 : 0}`;
  const runBadge = (d: RehearsalRunDetail) =>
    statusBadge(
      d.run.status === 'running' ? '进行中' : d.run.status === 'done' ? '完成' : '失败',
      d.run.status === 'done' ? 'ok' : d.run.status === 'failed' ? 'danger' : 'info',
    );
  const progress = (d: RehearsalRunDetail) => {
    const total = d.turns.length * d.columns.length;
    const done = d.columns.reduce(
      (n, c) => n + c.cells.filter((x) => !['pending', 'running'].includes(x.state)).length,
      0,
    );
    return { total, done };
  };
  /** The newest runs first; five show, 更多 shows the rest (they are all in the list, so 整理预演 and a count see every one). */
  const RUNS_SHOWN = 5;
  const statusOf = (r: RehearsalRunInfo) =>
    statusBadge(
      r.status === 'running' ? '进行中' : r.status === 'done' ? '完成' : '失败',
      r.status === 'done' ? 'ok' : r.status === 'failed' ? 'danger' : 'info',
    );
  const paintRuns = () => {
    runCount.textContent = runs.length ? ` ${runs.length}` : '';
    runsRead.settle(runs.length, NO_RUNS);
    if (!runs.length) {
      runList.replaceChildren();
      return syncManage();
    }
    const list = h('div', { class: 'rh-runs', attrs: { role: 'group', 'aria-label': '运行记录' } });
    runs.forEach((r, i) => {
      const columns = r.models.map((k) => rehearsalColumnLabel(k)).join('、');
      const b = h(
        'button',
        { class: 'rh-run', attrs: { type: 'button', 'aria-pressed': String(r.runId === current) } },
        h('span', { class: 'rh-run-name', text: r.scriptName }),
        h('span', { class: 'rh-run-cols', text: columns, attrs: { title: columns } }),
        statusOf(r),
        h('span', { class: 'rh-num', text: dollars(r.chargedMicros) }),
        // this year's runs drop the year (the whole time is the hover)
        h('span', {
          class: 'rh-meta',
          text: when(r.createdAt).replace(/^\d{4}-/, ''),
          attrs: { title: when(r.createdAt) },
        }),
      );
      b.addEventListener('click', () => {
        current = r.runId;
        detail = null;
        painted = null;
        lastSig = '';
        idle = 0;
        paintResult();
        void load();
      });
      const wrap = h('div', { class: 'rh-run-wrap', attrs: { 'data-run': r.runId } }, b);
      wrap.hidden = !allRuns && i >= RUNS_SHOWN && r.runId !== current;
      list.append(wrap);
    });
    // the header row is built like a run row (the same box around the same grid), so its columns line up with the rows'
    const head = h(
      'div',
      { class: 'rh-run-headrow', attrs: { 'aria-hidden': 'true' } },
      h(
        'div',
        { class: 'rh-run-head' },
        ...['测试集', '列', '状态', '花费', '时间'].map((t) => h('span', { text: t })),
      ),
    );
    runList.replaceChildren(head, list);
    const hiddenRuns = runs.length - RUNS_SHOWN;
    if (hiddenRuns > 0) {
      const more = h('button', {
        class: 'admin-secondary rh-more',
        text: allRuns ? '收起' : `更多（${hiddenRuns}）`,
        attrs: { type: 'button' },
      });
      more.addEventListener('click', () => {
        allRuns = !allRuns;
        paintRuns();
      });
      runList.append(more);
    }
    syncManage();
  };
  const chipsSigOf = () =>
    JSON.stringify([
      current,
      allRuns,
      runs.map((r) => [r.runId, r.scriptName, r.createdAt, r.status, r.chargedMicros]),
    ]);
  /** Counts and the hit / miss table are replaced as one piece, and only when their numbers changed. */
  const paneTable = (d: RehearsalRunDetail) =>
    tab === 'counts' ? scrollBox(countsTable(d)) : tab === 'memes' ? scrollBox(memeTable(d)) : null;
  const paneSigOf = (d: RehearsalRunDetail) =>
    tab === 'counts'
      ? JSON.stringify(d.columns.map((c) => [c.label, c.counts]))
      : tab === 'memes'
        ? JSON.stringify([d.columns.map((c) => c.label), d.memes])
        : '';
  /** A whole repaint: a first look, another run, another tab. */
  const paintResult = () => {
    const bar0 = scroller(),
      keep = bar0?.scrollTop ?? 0;
    result.replaceChildren();
    paintRuns();
    if (!detail) {
      painted = null;
      return;
    }
    const d = detail;
    const { total, done } = progress(d);
    const bar = h(
      'span',
      {
        class: 'rh-bar',
        attrs: {
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': String(total),
          'aria-valuenow': String(done),
        },
      },
      h('i'),
    );
    (bar.firstChild as HTMLElement).style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
    const cost = h('span', { class: 'rh-cost' });
    rollNumber(cost, d.run.chargedMicros, (v) => dollars(Math.round(v)));
    const count = h('span', { class: 'rh-meta rh-progress', text: `${done} / ${total}` });
    const head = h(
      'div',
      { class: 'rh-runhead' },
      h('strong', { text: d.run.scriptName }),
      runBadge(d),
      ...(d.run.liveVersion === null ? [] : [h('span', { class: 'rh-meta', text: `线上 v${d.run.liveVersion}` })]),
      ...(d.run.naturalWriter ? [h('span', { class: 'rh-meta', text: '自然度新版' })] : []),
      count,
      bar,
      cost,
    );
    const tabs = [
      { id: 'chat' as const, label: '对话' },
      { id: 'counts' as const, label: '统计' },
      ...(d.memes ? [{ id: 'memes' as const, label: '梗与故事' }] : []),
    ];
    if (!tabs.some((t) => t.id === tab)) tab = 'chat';
    const seg = segmented('结果', tabs, tab, (id) => {
      tab = id;
      paintResult();
    });
    const pane = h('div', { class: 'rh-pane', attrs: { 'data-tab': tab } });
    const cells = new Map<string, { el: HTMLElement; sig: string }>();
    let table: HTMLElement | null = null;
    if (tab === 'chat') {
      const grid = conversation(d);
      if (host.voice) pane.append(host.voice.noteLine(d.run.runId));
      pane.append(grid);
      for (const el of grid.querySelectorAll<HTMLElement>('[data-cell]')) {
        const [i, key] = el.dataset.cell!.split(/:(.*)/s);
        const column = d.columns.find((c) => c.key === key)!;
        cells.set(el.dataset.cell!, { el, sig: cellSig(column.cells[Number(i)]!) });
      }
    } else {
      table = paneTable(d);
      pane.append(table!);
      if (tab === 'counts') pane.append(phraseEditor());
    }
    result.append(head, seg.root, pane);
    painted = {
      runId: d.run.runId,
      tab,
      shape: shapeOf(d),
      cells,
      head,
      pane,
      chipsSig: chipsSigOf(),
      paneSig: paneSigOf(d),
      table,
    };
    if (bar0) bar0.scrollTop = keep;
  };
  /**
   * a poll that brought news. Only what changed is touched: a reply that landed replaces its own cell, the progress line,
   * the bar and the cost change in place, a table is replaced only when its numbers changed. Nothing around them is rebuilt, so the
   * scroll position, the tab, an open 词表 and the focus stay where they are.
   */
  const updateResult = () => {
    const d = detail;
    if (!d || !painted || painted.runId !== d.run.runId || painted.tab !== tab || painted.shape !== shapeOf(d))
      return paintResult();
    if (painted.chipsSig !== chipsSigOf()) {
      paintRuns();
      painted.chipsSig = chipsSigOf();
    }
    const { total, done } = progress(d);
    const head = painted.head;
    const badge = head.querySelector<HTMLElement>('.admin-badge')!;
    const nextBadge = runBadge(d);
    if (badge.textContent !== nextBadge.textContent) badge.replaceWith(nextBadge);
    const count = head.querySelector<HTMLElement>('.rh-progress');
    if (count) count.textContent = `${done} / ${total}`;
    const bar = head.querySelector<HTMLElement>('.rh-bar');
    if (bar) {
      bar.setAttribute('aria-valuenow', String(done));
      (bar.firstChild as HTMLElement).style.width = `${total ? Math.round((done / total) * 100) : 0}%`;
    }
    const cost = head.querySelector<HTMLElement>('.rh-cost');
    if (cost) rollNumber(cost, d.run.chargedMicros, (v) => dollars(Math.round(v)));
    if (tab === 'chat') {
      d.turns.forEach((turn, i) => {
        for (const c of d.columns) {
          const key = `${i}:${c.key}`,
            known = painted!.cells.get(key),
            sig = cellSig(c.cells[i]!);
          if (!known || known.sig === sig) continue;
          const el = bubbleList(c.cells[i]!, key, turn.text ?? '', { model: c.key, turn: i + 1 });
          known.el.replaceWith(el);
          painted!.cells.set(key, { el, sig });
        }
      });
      return;
    }
    const sig = paneSigOf(d);
    if (sig !== painted.paneSig && painted.table) {
      const fresh = paneTable(d)!;
      painted.table.replaceWith(fresh);
      painted.table = fresh;
      painted.paneSig = sig;
    }
  };

  // ---- opening ------------------------------------------------------------------------------------------------------------------------
  function render() {
    paintPicker();
    paintEditor();
    paintSetup();
  }
  function choose(next: Pick) {
    pick = next;
    remember({ group: groupOfPick(next), topic: topicValue(next) });
    if (next.kind !== 'memes' && !castTouched) withCast = false;
    if (next.kind === 'memes' && chosenItems.size === 0)
      for (const it of items.items.slice(0, REHEARSAL_ITEMS_MAX)) chosenItems.add(it.key);
    render();
    refreshEstimate();
  }
  async function open() {
    const id = host.characterId();
    if (!id) return;
    panel.open();
    if (listed !== id) {
      // Another character's runs never stand under this one while its own are read.
      runs = [];
      current = null;
      detail = null;
      paintResult();
      runsRead.clear();
      listed = id;
    }
    const read = await runsRead.read(
      () => Promise.all([host.api.library(), host.api.items(id), host.api.list(id)]),
      (answer) => {
        [library, items, runs] = answer;
        current = runs[0]?.runId ?? null;
        detail = null;
        paintResult();
        return [runs.length, NO_RUNS];
      },
    );
    if (!read || !library) return;
    host.libraryLoaded?.(library.models);
    const usable = library.models.filter((m) => m.available).map((m) => m.id);
    const offered = (key: string) => {
      const c = parseRehearsalColumn(key)!;
      const choices = library?.models.find((m) => m.id === c.model)?.choices;
      return (
        usable.includes(c.model) &&
        (!c.byokModel || !!choices?.some((x) => x.id === c.byokModel)) &&
        (c.temperature === undefined || rehearsalTemperatureAllowed(c.model, c.temperature))
      );
    };
    models = new Set([...models].filter(offered));
    if (models.size === 0 && usable[0]) models.add(rehearsalColumnKey(usable[0], 'v7'));
    // where the last visit stopped, else the first 题目 of the first 测试集 (the newest version group)
    const last = remembered();
    const all = groups().flatMap((g) =>
      g.key === 'memes'
        ? [{ group: g.key, value: '', pick: { kind: 'memes' } as Pick }]
        : topics(g.key).map((t) => ({ group: g.key, ...t })),
    );
    const back = all.find((t) => t.group === last.group && (t.group === 'memes' || t.value === last.topic));
    const first = back ?? all.find((t) => t.pick.kind !== 'new') ?? all[0];
    if (first) pick = first.pick;
    if (pick.kind === 'memes' && chosenItems.size === 0)
      for (const it of items.items.slice(0, REHEARSAL_ITEMS_MAX)) chosenItems.add(it.key);
    render();
    refreshEstimate();
    void load();
  }
  return {
    open: () => void open().catch(() => {}),
    /** The one 整理预演 of the 预演 tab works on these runs too. */
    targets,
    reload: reloadRuns,
    /** The draft or the form changed: the estimate is for something else now. */
    refresh: () => {
      if (panel.isOpen()) refreshEstimate();
    },
    isOpen: () => panel.isOpen(),
    dispose: () => {
      disposed = true;
      stopPoll();
      panel.dispose();
    },
  };
}

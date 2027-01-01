import type { WordingImportPreview, WordingImportProblem } from '../../../../../packages/contracts/cocreation-wordings.ts';
import type { CocreationWordingsClient } from '../../services/cocreation-admin-api.ts';
import { h } from '../cocreation/h.ts';
import { lock } from './cast/cast-ui.ts';
import { errorLine } from './ui/error-line.ts';
import { growBox } from './ui/grow-box.ts';
import { hoverValue } from './ui/hover-value.ts';
import { inlinePanel } from './ui/inline-panel.ts';
import { segmented } from './ui/segmented.ts';

const PROBLEM_TEXT: Readonly<Record<WordingImportProblem, string>> = {
  CHARACTER: '找不到这个角色',
  OTHER_CHARACTER: '不是选中的角色',
  THEME: '没有这个主题',
  TEXT: '超过 80 个字或有特殊字符',
  NO_NAME: '没有 {name}',
  CALLED: '写了名字或他 / 她',
  DUPLICATE: '已经有这一条',
  FULL: '这个主题已满 60 条',
};
const FORMAT_TIP =
  'JSON：{"角色":{"主题":["题目"]}}。文字：# 角色 一行，# 主题 一行，下面每行一条题目。选了角色时可以不写角色。';

type Deps = {
  api: Pick<CocreationWordingsClient, 'importPreview' | 'importAll'>;
  nameOf: (id: string) => string;
  newId: () => string;
  /** Live characters in the console's order. */
  order: () => string[];
  onImported: (added: number) => Promise<void>;
};

/**
 * 批量导入 of 「题目」 (the owner's): paste or pick a JSON or text file, for one character or for the characters the content names.
 * 预览 counts per character and lists every wording that cannot be taken with its reason; only then 导入 adds the rest, switched off or on.
 */
export function wordingsImport(opener: HTMLButtonElement, deps: Deps) {
  const panel = inlinePanel({ label: '批量导入题目', opener, class: 'cw-import' });
  const target = h('select', { attrs: { 'aria-label': '角色' } });
  const file = h('input', { attrs: { type: 'file', accept: '.json,.txt,.md', 'aria-label': '选择文件' } });
  const paste = growBox(h('textarea', { attrs: { 'aria-label': '粘贴 JSON 或文字' } }), 'para', { multiline: true });
  const check = h('button', { class: 'admin-secondary', text: '预览', attrs: { type: 'button' } });
  const go = h('button', { class: 'admin-primary', text: '导入', attrs: { type: 'button' } });
  const error = h('div', { class: 'cw-error', attrs: { role: 'alert' }, hidden: true });
  const result = h('div', { class: 'cw-import-result', hidden: true });
  let enabled = false;
  let busy = false;
  let ready = 0;
  /** One id per content: an import whose answer was lost is sent again under the same id, so it lands once. */
  let requestId = '';

  const paint = () => {
    lock(check, busy || paste.value.trim() === '');
    lock(go, busy || ready === 0);
    // What is being read or imported stays as it was sent.
    for (const control of [target, file, paste, ...switchOn.buttons.values()]) lock(control, busy);
    go.textContent = ready > 0 ? `导入 ${ready} 条` : '导入';
  };
  const changed = () => {
    requestId = deps.newId();
    ready = 0;
    error.hidden = result.hidden = true;
    paint();
  };
  const switchOn = segmented(
    '导入后',
    [
      { id: 'off', label: '未启用' },
      { id: 'on', label: '已启用' },
    ],
    'off',
    (id) => {
      enabled = id === 'on';
      requestId = deps.newId();
    },
  );
  const table = (heads: string[], rows: string[][]) =>
    h(
      'table',
      { class: 'admin-table' },
      h('thead', {}, h('tr', {}, ...heads.map((text) => h('th', { text })))),
      h('tbody', {}, ...rows.map((cells) => h('tr', {}, ...cells.map((text) => h('td', { text }))))),
    );
  const paintPreview = (view: WordingImportPreview) => {
    ready = view.characters.reduce((sum, line) => sum + line.ready, 0);
    const counts = table(
      ['角色', '可以导入', '不能导入'],
      view.characters.map((line) => [deps.nameOf(line.characterId), String(line.ready), String(line.refused)]),
    );
    counts.classList.add('cw-import-counts');
    const problems = table(
      ['角色', '主题', '题目', '不能导入的原因'],
      view.problems.map((row) => [
        row.characterId === null ? row.character || '（没写）' : deps.nameOf(row.characterId),
        row.theme || '（没写）',
        row.text,
        PROBLEM_TEXT[row.reason],
      ]),
    );
    problems.classList.add('cw-import-problems');
    result.replaceChildren(
      ...(view.characters.length > 0 ? [counts] : []),
      ...(view.problems.length > 0 ? [problems] : []),
    );
    result.hidden = false;
  };
  const send = async (work: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    error.hidden = true;
    paint();
    try {
      await work();
    } catch (caught) {
      error.replaceChildren(
        errorLine(caught && typeof caught === 'object' && 'code' in caught ? String(caught.code) : ''),
      );
      error.hidden = false;
    } finally {
      busy = false;
      paint();
    }
  };
  const chosen = () => target.value || null;
  check.addEventListener(
    'click',
    () =>
      void send(async () => paintPreview(await deps.api.importPreview(chosen(), paste.value))),
  );
  go.addEventListener('click', () => {
    if (ready === 0) return;
    void send(async () => {
      const { added } = await deps.api.importAll({ characterId: chosen(), text: paste.value, enabled, requestId });
      paste.value = '';
      file.value = '';
      changed();
      panel.hide();
      await deps.onImported(added);
    });
  });
  target.addEventListener('change', changed);
  paste.addEventListener('input', () => {
    file.value = '';
    changed();
  });
  file.addEventListener('change', async () => {
    const picked = file.files?.[0];
    if (!picked) return;
    paste.value = await picked.text();
    changed();
  });
  opener.addEventListener('click', () => {
    if (panel.open) return panel.hide();
    const before = target.value;
    target.replaceChildren(
      h('option', { text: '内容里写的角色', attrs: { value: '' } }),
      ...deps.order().map((id) => h('option', { text: deps.nameOf(id), attrs: { value: id } })),
    );
    target.value = before;
    panel.show();
    paste.focus?.();
  });

  const field = (label: string, control: HTMLElement) =>
    h('div', { class: 'cw-import-field' }, h('span', { text: label }), control);
  panel.body.append(
    h(
      'div',
      { class: 'cw-import-row' },
      field('角色', target),
      field('文件', file),
      field('导入后', switchOn.root),
    ),
    h(
      'div',
      { class: 'cw-import-field' },
      hoverValue(h('span', { text: '粘贴 JSON 或文字' }), FORMAT_TIP),
      paste,
    ),
    h('div', { class: 'cw-import-row' }, check, go),
    error,
    result,
  );
  changed();
  return panel;
}

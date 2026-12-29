import assert from 'node:assert/strict';
import test from 'node:test';
import { lazyPanel } from '../../../src/features/admin/memes/memes-shared.ts';
import { keyValuePanel } from '../../../src/features/admin/ui/key-value-panel.ts';
import { byMark } from '../../../src/features/admin/history/draft-history.ts';
import { nameInitial } from '../../../../../packages/contracts/name-initial.ts';
import { openTable } from '../../../src/features/admin/ui/open-table.ts';
import { sectionIndex } from '../../../src/features/admin/ui/section-index.ts';
import { statusBadge } from '../../../src/features/admin/ui/status-badge.ts';
import { toastHost } from '../../../src/features/admin/ui/toast.ts';
import { toolbar } from '../../../src/features/admin/ui/toolbar.ts';
import { rolePicker } from '../../../src/features/admin/shell/role-picker.ts';
import type { FakeElement } from '../fake-dom.ts';
import { installFakeDom } from '../fake-dom.ts';

type Row = { id: string; name: string; count: number | null };
const rows: Row[] = [
  { id: 'a', name: '丙', count: 3 },
  { id: 'b', name: '甲', count: 10 },
  { id: 'c', name: '乙', count: null },
];
const el = (node: unknown) => node as FakeElement;
const bodyIds = (table: ReturnType<typeof openTable<Row>>) =>
  el(table.root)
    .querySelectorAll('tbody tr')
    .map((tr) => tr.getAttribute('data-key'));
function table(onBulk: (rows: Row[]) => void = () => {}) {
  return openTable<Row>({
    layout: 'table',
    label: '示例',
    columns: [
      { key: 'name', label: '名称', cell: (r) => r.name, sortable: true },
      {
        key: 'count',
        label: '数量',
        align: 'end',
        sortValue: (r) => r.count,
        cell: (r) => String(r.count ?? '—'),
      },
    ],
    rowKey: (r) => r.id,
    emptyText: '没有数据',
    bulk: [{ label: '处理所选', run: onBulk }],
  });
}

test('data table: empty state, sortable columns with aria-sort, numbers sorted numerically and empty values last', (t) => {
  installFakeDom(t);
  const view = table();
  assert.equal(el(view.root).querySelector('.admin-empty')!.hidden, false);
  assert.equal(el(view.root).querySelector('.admin-empty')!.textContent, '没有数据');
  assert.equal(el(view.root).querySelector('table')!.hidden, true);
  view.setRows(rows);
  assert.equal(el(view.root).querySelector('.admin-empty')!.hidden, true);
  assert.deepEqual(bodyIds(view), ['a', 'b', 'c']);
  const sortButtons = el(view.root).querySelectorAll('th .admin-sort');
  assert.equal(el(view.root).querySelector('th[aria-sort]')!.getAttribute('aria-sort'), 'none');
  sortButtons[1]!.click();
  assert.deepEqual(bodyIds(view), ['a', 'b', 'c'], '3 < 10, empty last');
  assert.equal(el(view.root).querySelectorAll('th')[2]!.getAttribute('aria-sort'), 'ascending');
  el(view.root).querySelectorAll('th .admin-sort')[1]!.click();
  assert.deepEqual(bodyIds(view), ['b', 'a', 'c'], 'descending keeps the empty value last');
  assert.equal(el(view.root).querySelectorAll('th')[2]!.getAttribute('aria-sort'), 'descending');
  el(view.root).querySelectorAll('th .admin-sort')[0]!.click();
  assert.deepEqual(bodyIds(view), ['a', 'b', 'c'], 'pinyin order: 丙 bing < 甲 jia < 乙 yi');
});

test('data table: selection shows the bulk bar, select-all and clear work, selection is pruned when rows change', (t) => {
  installFakeDom(t);
  let got: string[] = [];
  const view = table((chosen) => (got = chosen.map((r) => r.id)));
  view.setRows(rows);
  const bar = el(view.root).querySelector('.admin-bulk-bar')!;
  assert.equal(bar.hidden, true);
  const boxes = () => el(view.root).querySelectorAll('tbody input');
  boxes()[0]!.checked = true;
  boxes()[0]!.dispatch('change');
  assert.equal(bar.hidden, false);
  assert.equal(el(view.root).querySelector('.admin-bulk-count')!.textContent, '已选 1 项');
  bar.querySelectorAll('button')[0]!.click();
  assert.deepEqual(got, ['a']);
  const all = el(view.root).querySelector('thead input')!;
  all.checked = true;
  all.dispatch('change');
  assert.equal(el(view.root).querySelector('.admin-bulk-count')!.textContent, '已选 3 项');
  view.setRows(rows.slice(0, 2));
  assert.equal(el(view.root).querySelector('.admin-bulk-count')!.textContent, '已选 2 项');
  view.clearTicks();
  assert.equal(bar.hidden, true);
  assert.deepEqual(view.ticked(), []);
});

test('data table: the header tick is half-ticked while only some rows are, in both layouts', (t) => {
  installFakeDom(t);
  for (const layout of ['table', 'grid'] as const) {
    const view = openTable<Row>({
      layout,
      label: '示例',
      columns: [{ key: 'name', label: '名称', cell: (r) => r.name }],
      rowKey: (r) => r.id,
      emptyText: '空',
      bulk: [{ label: '处理所选', run: () => {} }],
    });
    view.setRows(rows);
    const all = el(view.root).querySelector('input[aria-label="选择全部"]')! as FakeElement & {
      indeterminate: boolean;
    };
    const boxes = el(view.root).querySelectorAll('input[aria-label="选择此行"]');
    const state = () => [all.checked, all.indeterminate];
    assert.deepEqual(state(), [false, false], `${layout}: nothing ticked`);
    for (const [index, want] of [
      [0, [false, true]],
      [1, [false, true]],
      [2, [true, false]],
    ] as const) {
      boxes[index]!.checked = true;
      boxes[index]!.dispatch('change');
      assert.deepEqual(state(), want, `${layout}: ${index + 1} of 3 ticked`);
    }
    all.checked = false;
    all.dispatch('change');
    assert.deepEqual([view.ticked(), boxes.map((box) => box.checked)], [[], [false, false, false]], layout);
  }
});

test('data table: a row without a detail opens on a double click, or on one click with openOn, and with Enter; never from its tick', (t) => {
  installFakeDom(t);
  for (const [openOn, other] of [
    ['dblclick', 'click'],
    ['click', 'dblclick'],
  ] as const) {
    const opened: string[] = [];
    const view = openTable<Row>({
      layout: 'table',
      label: '示例',
      columns: [{ key: 'name', label: '名称', cell: (r) => r.name }],
      rowKey: (r) => r.id,
      emptyText: '空',
      bulk: [{ label: '处理所选', run: () => {} }],
      onRowOpen: (r) => opened.push(r.id),
      ...(openOn === 'click' ? { openOn } : {}),
    });
    view.setRows(rows);
    const row = el(view.root).querySelectorAll('tbody tr')[1]!;
    row.dispatch(other);
    assert.deepEqual(opened, [], `${other} does not open it`);
    row.dispatch(openOn);
    assert.deepEqual(opened, ['b'], `${openOn} opens it`);
    row.querySelector('input')!.dispatch(openOn);
    assert.deepEqual(opened, ['b'], 'a click on the tick is the tick');
    assert.equal(row.getAttribute('tabindex'), '0');
    row.dispatch('keydown', { key: 'Enter' });
    assert.deepEqual(opened, ['b', 'b'], 'Enter opens it');
  }
});

test('data table: sortBy sorts from code, and ticks and the order stay through a refresh', (t) => {
  installFakeDom(t);
  const view = table();
  view.setRows(rows);
  view.sortBy('name', 'desc');
  assert.deepEqual(bodyIds(view), ['c', 'b', 'a'], 'by the text of the cell');
  assert.equal(el(view.root).querySelectorAll('th')[1]!.getAttribute('aria-sort'), 'descending');
  el(view.root).querySelectorAll('tbody input')[0]!.checked = true;
  el(view.root).querySelectorAll('tbody input')[0]!.dispatch('change');
  view.setRows([...rows].reverse());
  assert.deepEqual(bodyIds(view), ['c', 'b', 'a']);
  assert.deepEqual(
    el(view.root)
      .querySelectorAll('tbody input')
      .map((box) => box.checked),
    [true, false, false],
  );
});

test('data table without bulk actions has no selection column', (t) => {
  installFakeDom(t);
  const view = openTable<Row>({
    layout: 'table',
    label: '示例',
    columns: [{ key: 'name', label: '名称', cell: (r) => r.name }],
    rowKey: (r) => r.id,
    emptyText: '空',
  });
  view.setRows(rows);
  assert.equal(el(view.root).querySelectorAll('input').length, 0);
  assert.equal(el(view.root).querySelector('.admin-bulk-bar'), null);
});

test('toolbar reports every filter value after a change and runs its actions', (t) => {
  installFakeDom(t);
  const seen: Array<Record<string, string>> = [];
  let ran = 0;
  const bar = toolbar({
    title: '标题',
    filters: [
      { kind: 'search', id: 'q', label: '搜索' },
      {
        kind: 'select',
        id: 'state',
        label: '状态',
        options: [
          ['all', '全部'],
          ['on', '有效'],
        ],
      },
    ],
    actions: [{ label: '刷新', run: () => ran++ }],
    onChange: (values) => seen.push(values),
  });
  const input = el(bar.root).querySelector('input')!;
  input.type_('abc');
  assert.equal(seen.at(-1)?.q, 'abc');
  const select = el(bar.root).querySelector('select')!;
  select.value = 'on';
  select.dispatch('change');
  assert.deepEqual(seen.at(-1), { q: 'abc', state: 'on' });
  el(bar.root).querySelector('button')!.click();
  assert.equal(ran, 1);
  assert.equal(el(bar.root).getAttribute('role'), 'toolbar');
  assert.deepEqual(bar.values(), { q: 'abc', state: 'on' });
});

// 网络梗's 添加词条 / 编辑 / 上传导入 open in the page, in an inline panel (no drawer).
test('网络梗 inline panel: at the top of its host, or under a table row as a full-width row; one at a time; gone when closed', (t) => {
  const doc = installFakeDom(t);
  const host = doc.createElement('div');
  host.append(doc.createElement('p'));
  const table = doc.createElement('tbody');
  const row = doc.createElement('tr');
  row.append(doc.createElement('td'), doc.createElement('td'), doc.createElement('td'));
  table.append(row);
  const panel = lazyPanel(host as unknown as HTMLElement, 'mm-entry-panel');
  panel.open('添加词条', doc.createElement('form') as unknown as Node);
  assert.equal(el(el(host).children[0]).className.includes('mm-inline'), true, 'at the top of the host');
  assert.equal(panel.isOpen(), true);
  assert.equal(el(host).querySelector('h3')!.textContent, '添加词条');
  panel.open('编辑「松弛感」', doc.createElement('form') as unknown as Node, { after: row as unknown as HTMLElement });
  assert.equal(el(host).querySelectorAll('.mm-inline').length, 0, 'the add panel left when the edit opened');
  const added = el(el(table).children[1]);
  assert.equal(added.className, 'mm-inline-row', 'a row of its own under the edited row');
  assert.equal(el(added.children[0]).getAttribute('colspan'), '3', 'spanning every column');
  panel.dispose();
  assert.equal(el(table).children.length, 1, 'nothing is left behind');
  assert.equal(panel.isOpen(), false);
});

test('toast shows a live-region message and removes it after its time; dispose clears pending timers', async (t) => {
  const doc = installFakeDom(t);
  const host = doc.createElement('div');
  const toasts = toastHost(host as unknown as HTMLElement, { ttlMs: 5 });
  assert.equal(el(toasts.region).getAttribute('aria-live'), 'polite');
  toasts.show('已撤销', 'ok');
  assert.equal(el(host).querySelectorAll('.admin-toast').length, 1);
  assert.equal(el(host).querySelector('.admin-toast')!.getAttribute('data-tone'), 'ok');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(el(host).querySelectorAll('.admin-toast').length, 0);
  toasts.show('再来一条');
  toasts.dispose();
  assert.equal(el(host).querySelectorAll('.admin-toast').length, 0);
});

test('status badge says its state in text and carries the tone as data; key–value panel pairs labels with values', (t) => {
  installFakeDom(t);
  const badge = el(statusBadge('已撤销', 'danger'));
  assert.equal(badge.textContent, '已撤销');
  assert.equal(badge.getAttribute('data-tone'), 'danger');
  assert.equal(el(statusBadge('x')).getAttribute('data-tone'), 'neutral');
  const panel = el(
    keyValuePanel([
      ['批次', '春季'],
      ['状态', statusBadge('有效', 'ok')],
      ['备注', null],
    ]),
  );
  assert.deepEqual(
    panel.querySelectorAll('dt').map((n) => n.textContent),
    ['批次', '状态', '备注'],
  );
  assert.deepEqual(
    panel.querySelectorAll('dd').map((n) => n.textContent),
    ['春季', '有效', '—'],
  );
});

test('section index lists the sections, hides itself under two, and opens a collapsed section when jumped to', (t) => {
  const doc = installFakeDom(t);
  const nav = doc.createElement('nav');
  const first = doc.createElement('details');
  const second = doc.createElement('section');
  let scrolled = 0;
  second.scrollIntoView = () => void scrolled++;
  sectionIndex(nav as unknown as HTMLElement, [{ label: '资料', node: first as unknown as HTMLElement }]);
  assert.equal(nav.hidden, true);
  sectionIndex(nav as unknown as HTMLElement, [
    { label: '资料', node: first as unknown as HTMLElement },
    { label: '发布', node: second as unknown as HTMLElement },
  ]);
  assert.equal(nav.hidden, false);
  nav.querySelectorAll('button')[0]!.click();
  assert.equal((first as unknown as { open: boolean }).open, true);
  nav.querySelectorAll('button')[1]!.click();
  assert.equal(scrolled, 1);
});

test('role picker lists roles with their state, marks the open one and shows an empty state', (t) => {
  const doc = installFakeDom(t);
  const host = doc.createElement('div');
  const picked: string[] = [];
  const picker = rolePicker(host as unknown as HTMLElement, {
    emptyText: '没有可预演的角色',
    onPick: (id) => picked.push(id),
  });
  picker.show([]);
  assert.equal(el(host).querySelector('.admin-empty')!.textContent, '没有可预演的角色');
  picker.show([
    { characterId: 'jojo', displayName: 'JOJO', publishedVersion: 2, draftRevision: 4 },
    { characterId: 'new-one', displayName: '新角色', publishedVersion: null, draftRevision: null },
  ]);
  // the rail lists live characters by default; 「显示未上线」 shows the rest, so this test turns it on.
  el(host).querySelector('.admin-pick-toggle')!.click();
  const rows = el(host).querySelectorAll('.admin-pick');
  assert.equal(rows.length, 2);
  assert.match(rows[0]!.textContent, /JOJO/);
  assert.match(rows[0]!.textContent, /正式 v2/);
  assert.match(rows[0]!.textContent, /草稿 4/);
  assert.match(rows[1]!.textContent, /未发布/);
  rows[1]!.click();
  assert.deepEqual(picked, ['new-one']);
  picker.select('jojo');
  assert.equal(el(host).querySelector('.admin-pick[aria-current="true"]')!.getAttribute('data-character'), 'jojo');
});

test('name initial: the first letter, digit or Han character; punctuation, symbols and emoji in front are passed over', () => {
  for (const [name, initial] of [
    ['小雨', '小'],
    ['Jojo', 'J'],
    ['（运营）阿杰', '运'],
    ['@Kay', 'K'],
    ['「阿花」', '阿'],
    ['  · 小林', '小'],
    ['🌸小花', '小'],
    ['👩‍💻 Dev', 'D'],
    ['🇨🇳小红', '小'],
    ['1️⃣小明', '小'],
    ['★2号', '2'],
    ['𠮷野', '𠮷'],
    ['🌸', '·'],
    ['', '·'],
  ] as const)
    assert.equal(nameInitial(name), initial, name);
  // the mark in 草稿记录 shows the initial the server sent, by the same rule; an administrator who was removed keeps the neutral dot
  assert.equal(byMark({ index: 1, initial: '运', label: '（运营）阿杰' }).initial, '运');
  assert.equal(byMark({ index: null, initial: '·', label: '已移除的管理员' }).initial, '·');
});

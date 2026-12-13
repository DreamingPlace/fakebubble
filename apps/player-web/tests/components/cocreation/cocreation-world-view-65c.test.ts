import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorldbgDetail, WorldbgItem } from '../../../src/services/cocreation-admin-api.ts';
import { worldView } from '../../../src/features/admin/cocreation-world-view.ts';
import { flush, installFakeDom } from '../fake-dom.ts';

/**
 * Part 65c: 加入草稿 inserts at the caret wherever the box is. Found on a Mac gate at 1280 wide: opening ANOTHER suggestion left the
 * previous one's pane (and its editable box) on screen until the new detail arrived, and the new pane then replaced the box under the
 * owner's caret; the "was the caret ever placed" flag also came only from a focus event.
 */
const BACKGROUND = '这是一个靠近海的老城，雨季很长。所有角色都住在同一条旧街上。';
const item = (id: string, text: string): WorldbgItem => ({
  id,
  createdAt: Date.UTC(2026, 10, 20, 10, 0),
  pseudonym: '玩家#f42c',
  length: text.length,
  firstLine: text,
  status: 'new',
  starred: false,
  hasNote: false,
  adopted: false,
  how: null,
});
const detailOf = (id: string, text: string, background = BACKGROUND): WorldbgDetail => ({
  ...item(id, text),
  text,
  adminNote: null,
  adoptedAt: null,
  processedAt: null,
  paidPoints: 0,
  draft: { background, hash: `h-${background.length}` },
});

function setup(t: test.TestContext, slow: Set<string> = new Set()) {
  const document = installFakeDom(t);
  const rows = [item('a', '第一条建议'), item('b', '第二条建议')];
  const gates = new Map<string, () => void>();
  const calls = { adopt: 0 };
  const api = {
    async list() {
      return { items: rows, next: null, newCount: 2 };
    },
    async detail(id: string) {
      if (slow.has(id)) await new Promise<void>((resolve) => gates.set(id, resolve));
      return detailOf(id, rows.find((r) => r.id === id)!.firstLine);
    },
    async setStatus() {},
    async star() {},
    async mark() {},
    async adopt() {
      calls.adopt++;
      return { paid: 0 };
    },
    async unadopt() {},
    async addDraft() {
      return { castRevision: 2, duplicate: false };
    },
  };
  const root = document.createElement('div');
  const view = worldView(root as never, {
    api: api as never,
    canManage: () => true,
    run: (work) => work(),
    status: () => {},
    disposed: () => false,
  });
  return { root, view, gates, calls };
}
const area = (root: ReturnType<typeof setup>['root']) => root.querySelector('textarea.cc-area')!;
const press = (root: ReturnType<typeof setup>['root'], selector: string) => root.querySelector(selector)!.click();

test('加入草稿 inserts at the caret even though no focus event ever came (the caret is read from the box)', async (t) => {
  const s = setup(t);
  await s.view.load();
  await flush();
  const box = area(s.root);
  assert.equal(box.value, BACKGROUND);
  const caret = BACKGROUND.indexOf('。') + 1;
  box.selectionStart = caret;
  box.selectionEnd = caret;
  press(s.root, '.cc-adopt-open');
  assert.equal(box.value, `${BACKGROUND.slice(0, caret)}第一条建议${BACKGROUND.slice(caret)}`);
});

test('加入草稿 with no caret placed adds the suggestion at the end on its own line', async (t) => {
  const s = setup(t);
  await s.view.load();
  await flush();
  const box = area(s.root);
  box.selectionStart = BACKGROUND.length;
  box.selectionEnd = BACKGROUND.length;
  press(s.root, '.cc-adopt-open');
  assert.equal(box.value, `${BACKGROUND}\n第一条建议`);
});

test('opening another suggestion removes the previous one’s box at once; the new box comes with the new detail', async (t) => {
  const s = setup(t, new Set(['b']));
  await s.view.load();
  await flush();
  assert.ok(area(s.root), 'the first suggestion opened with its box');
  s.root.querySelectorAll('.cc-row-open')[1]!.click();
  await flush();
  assert.equal(
    s.root.querySelectorAll('textarea.cc-area').length,
    0,
    'while the next one loads there is no box to put a caret in',
  );
  assert.equal(s.root.querySelectorAll('.cc-answer-text').length, 0, 'and no previous suggestion text');
  s.gates.get('b')!();
  await flush();
  assert.equal(s.root.querySelector('.cc-answer-text')!.textContent, '第二条建议');
  assert.ok(area(s.root));
});

test('re-reading the open suggestion (adopting it) keeps what the owner typed in the box', async (t) => {
  const s = setup(t);
  await s.view.load();
  await flush();
  const box = area(s.root);
  box.type_(`${BACKGROUND}我自己写的`);
  press(s.root, '.cc-adopt-now');
  await flush();
  assert.equal(s.calls.adopt, 1);
  assert.equal(area(s.root), box, 'the same box, not a new one');
  assert.equal(area(s.root).value, `${BACKGROUND}我自己写的`);
});

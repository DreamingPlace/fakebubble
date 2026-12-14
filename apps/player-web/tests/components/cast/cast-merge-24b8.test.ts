import assert from 'node:assert/strict';
import test from 'node:test';
import { castKnowledge, compileCastViewDetailed } from '../../../../server/cast/cast-compile.ts';
import type { CastDoc } from '../../../../../packages/contracts/web-cast.ts';
import { sampleCast } from '../../../../../tests/web/fixtures/cast-sample.ts';
import { CastAdminClient } from '../../../src/services/cast-admin-api.ts';
import { InviteLocalApiError } from '../../../src/services/invite-local-api.ts';
import { castView, type CastViewHost } from '../../../src/features/admin/cast/cast-view.ts';
import { flush, installFakeDom, type FakeElement } from '../fake-dom.ts';

/**
 * 导入文件 as a three-way merge and 草稿记录 (Part 24b-8) on a scripted server: the conflict list, the choices, the one solid button
 * and its reasons, 整份替换 with its warning and its second question, and the history rows with their inline restore.
 */
type Conflict = {
  key: string;
  kind: string;
  who: string;
  place: string;
  base: string | null;
  draft: string | null;
  file: string | null;
};
const CONFLICTS: Conflict[] = [
  { key: 'k1', kind: 'characters', who: '甲', place: '一句话', base: '开店的', draft: '草稿的', file: '文件的' },
  { key: 'k2', kind: 'ratings', who: '甲 → 乙', place: '评分', base: '2 星', draft: '4 星', file: '1 星' },
  { key: 'k3', kind: 'stories', who: '雨夜', place: '概要', base: '旧', draft: '草稿', file: '文件' },
];
function page(
  t: test.TestContext,
  options: { mode?: 'merge' | 'replace'; conflicts?: Conflict[]; permissions?: string[]; stale?: boolean } = {},
) {
  const document = installFakeDom(t);
  const root = document.createElement('div') as unknown as FakeElement;
  const doc: CastDoc = sampleCast();
  const server = { revision: 7, doc };
  const calls: { path: string; body: Record<string, any> }[] = [];
  const toasts: string[] = [];
  const counts = { characters: 15, people: 6, groups: 3, stories: 6, memes: 0 };
  const conflicts = options.conflicts ?? CONFLICTS;
  const mode = options.mode ?? 'merge';
  const revisions = Array.from({ length: 22 }, (_, i) => ({
    revision: 30 - i,
    kind: i === 0 ? 'import' : i === 1 ? 'restore' : 'save',
    fromRevision: i === 1 ? 12 : null,
    createdAt: Date.parse('2026-10-28T09:30:00Z') - i * 60_000,
    by: i % 2 ? { index: 1, initial: '鱼', label: '小鱼' } : { index: 0, initial: '主', label: '主管理员' },
    summary: i === 0 ? '导入文件 · 改了 3 处：角色 1 · 评分 2' : i === 1 ? '恢复到 #12 · 改了 1 处' : '改了 1 处',
    current: i === 0,
  }));
  const send = async (path: string, body: Record<string, any>): Promise<unknown> => {
    calls.push({ path, body });
    if (path === 'draft')
      return {
        revision: server.revision,
        digest: 'd',
        updatedAt: 1,
        doc: server.doc,
        counts,
        validation: { errors: [], warnings: [] },
      };
    if (path === 'versions') return { versions: [], latest: null };
    if (path === 'validate') return { revision: server.revision, validation: { errors: [], warnings: [] } };
    if (path === 'compile-preview')
      return {
        source: { kind: 'draft', revision: server.revision },
        size: 100,
        view: compileCastViewDetailed(server.doc, String(body.characterId)).view,
        knowledge: castKnowledge(server.doc, String(body.characterId)),
        dropOrder: [],
      };
    if (path === 'merge-preview') {
      const chosen = (body.resolutions ?? {}) as Record<string, string>;
      return {
        revision: server.revision,
        digest: 'd',
        mode,
        reason: mode === 'merge' ? 'base-found' : 'pruned',
        baseRevision: mode === 'merge' ? 3 : 2,
        importable: true,
        unchanged: false,
        created: [],
        problems: [],
        publishBlockers: [],
        warnings: [],
        rows: [
          {
            kind: 'characters',
            label: '角色',
            added: [],
            changed: ['甲', '乙'],
            removed: mode === 'replace' ? ['丙'] : [],
          },
        ],
        changes: [],
        replace:
          mode === 'replace'
            ? {
                removed: [{ kind: 'characters', op: 'removed', name: '丙', summary: '', fields: [] }],
                overwritten: [{ kind: 'world', op: 'changed', name: '世界背景', summary: '', fields: [] }],
              }
            : null,
        conflicts: mode === 'merge' ? conflicts : [],
        unresolved: mode === 'merge' ? conflicts.map((c) => c.key).filter((k) => !chosen[k]) : [],
        views: [],
      };
    }
    if (path === 'import-file') {
      if (options.stale) throw new InviteLocalApiError(409, 'CAST_REVISION_CONFLICT');
      server.revision++;
      return {
        revision: server.revision,
        digest: 'd',
        counts,
        created: 0,
        unchanged: false,
        mode,
        conflicts: conflicts.length,
      };
    }
    if (path === 'history') {
      if (body.revision !== undefined)
        return {
          revision: body.revision,
          previous: body.revision - 1,
          changes: [
            {
              kind: 'characters',
              op: 'changed',
              name: '甲',
              summary: '',
              fields: [{ label: '一句话', before: '开店的', after: '文件的' }],
            },
            { kind: 'stories', op: 'added', name: '新故事', summary: '新故事：只有文件里有', fields: [] },
          ],
        };
      return { currentRevision: 30, revisions: revisions.slice(0, 20), more: true };
    }
    if (path === 'restore') {
      if (options.stale) throw new InviteLocalApiError(409, 'CAST_REVISION_CONFLICT');
      server.revision++;
      return { revision: server.revision, from: body.revision, unchanged: false };
    }
    throw new Error(`unscripted ${path}`);
  };
  const granted = options.permissions ?? ['cast.read', 'cast.edit', 'cast.publish'];
  const host: CastViewHost = {
    api: new CastAdminClient(send, () => 'req-1'),
    can: (permission) => granted.includes(permission),
    run: async (work) => {
      await work();
    },
    status: () => {},
    confirm: async () => true,
    toast: (text) => toasts.push(text),
    disposed: () => false,
  };
  const view = castView(root as unknown as HTMLElement, host);
  const panel = () => root.querySelector('.cs-import')!;
  const buttons = (label: string) =>
    panel()
      .querySelectorAll('button')
      .filter((b) => b.textContent === label);
  const choose = async (text: string) => {
    const picker = root.querySelector('[data-cast-file]')! as unknown as {
      files: unknown[];
      value: string;
      dispatch(type: string): void;
    };
    picker.files = [{ size: text.length, name: 'cast.json', text: async () => text }];
    picker.dispatch('change');
    await flush();
  };
  const rows = (scope: FakeElement) => scope.querySelectorAll('.ot-row');
  const conflictTable = () => panel().querySelector('.ci-conflicts')!;
  return { root, view, calls, toasts, panel, buttons, choose, rows, conflictTable, server };
}
const FILE = JSON.stringify({
  format: 'burbur-cast',
  version: 1,
  schema: 3,
  base: { revision: 3, digest: 'a'.repeat(64) },
});

test('merge: every conflict is a row; 合并到草稿 stays off, with its reason, until each one has a choice; nothing is written by choosing a file', async (t) => {
  const f = page(t);
  await f.view.load();
  await f.choose(FILE);
  assert.equal(f.panel().hidden, false);
  assert.match(f.panel().textContent, /合并/);
  assert.match(f.panel().textContent, /来自草稿 #3/);
  assert.equal(rows(f.conflictTable()).length, 3);
  assert.deepEqual(
    rows(f.conflictTable()).map((r) =>
      r.textContent
        .replace(/待选|草稿|文件/g, '')
        .trim()
        .slice(0, 12),
    ),
    ['角色 · 甲 · 一句话', '评分 · 甲 → 乙', '故事 · 雨夜 · 概要'],
  );
  assert.match(f.panel().textContent, /3 处，还有 3 处没选/);
  const solid = f.buttons('合并到草稿')[0]!;
  assert.equal(solid.disabled, true);
  assert.equal(solid.getAttribute('title'), '还有 3 处冲突没有选');
  assert.equal(f.calls.filter((c) => c.path === 'import-file').length, 0);
  // only ONE solid button in the panel
  assert.equal(f.panel().querySelectorAll('.admin-primary').length, 1);
});

function rows(scope: FakeElement) {
  return scope.querySelectorAll('.ot-row');
}

test('a conflict opens below its row: 草稿 and 文件 side by side, the value it started from on hover; a choice follows the row, the count and the button', async (t) => {
  const f = page(t);
  await f.view.load();
  await f.choose(FILE);
  rows(f.conflictTable())[0]!.click();
  await flush();
  const sides = f.panel().querySelectorAll('.ci-side');
  assert.equal(sides.length, 2);
  assert.match(sides[0]!.textContent, /草稿[\s\S]*草稿的/);
  assert.match(sides[1]!.textContent, /文件[\s\S]*文件的/);
  assert.match(sides[0]!.textContent, /导出时：开店的/);
  f.panel().querySelector('[data-seg="file"]')!.click();
  await flush();
  assert.match(f.panel().textContent, /3 处，还有 2 处没选/);
  await new Promise((resolve) => setTimeout(resolve, 320));
  await flush();
  assert.match(rows(f.conflictTable())[0]!.textContent, /文件/);
  // choosing asks the server again, quietly, with what was chosen so far
  const asked = f.calls.filter((c) => c.path === 'merge-preview').at(-1)!;
  assert.deepEqual(asked.body.resolutions, { k1: 'file' });
});

test('全部用草稿 / 全部用文件 apply to the conflicts still open only; with all chosen 合并到草稿 sends one resolution per key', async (t) => {
  const f = page(t);
  await f.view.load();
  await f.choose(FILE);
  rows(f.conflictTable())[0]!.click();
  await flush();
  f.panel().querySelector('[data-seg="file"]')!.click();
  await flush();
  f.buttons('全部用草稿')[0]!.click();
  await flush();
  assert.match(f.panel().textContent, /3 处，都选好了/);
  const solid = f.buttons('合并到草稿')[0]!;
  assert.equal(solid.disabled, false);
  solid.click();
  await flush();
  const sent = f.calls.filter((c) => c.path === 'import-file');
  assert.equal(sent.length, 1);
  assert.deepEqual(
    sent[0]!.body.resolutions,
    { k1: 'file', k2: 'draft', k3: 'draft' },
    'the decided one kept its choice',
  );
  assert.equal(sent[0]!.body.expectedRevision, 7);
  assert.match(f.panel().querySelector('.ci-done')!.textContent, /已合并/);
});

test('整份替换: the warning lists what goes and what is overwritten, the solid button asks once more in the panel, and nothing is sent before the second yes', async (t) => {
  const f = page(t, { mode: 'replace' });
  await f.view.load();
  await f.choose(JSON.stringify({ format: 'burbur-cast', version: 1, schema: 2 }));
  const warning = f.panel().querySelector('.ci-replace')!;
  assert.equal(warning.hidden, false);
  assert.match(warning.textContent, /会被移除 1/);
  assert.match(warning.textContent, /角色 · 丙/);
  assert.match(warning.textContent, /会被覆盖 1/);
  assert.match(warning.textContent, /世界背景/);
  assert.match(warning.textContent, /来自草稿 #2，那一稿已不在草稿记录里/);
  assert.equal(f.panel().querySelectorAll('.ci-conflicts').length, 0);
  assert.match(f.panel().querySelector('.pi-steps')!.textContent, /整份替换/);
  f.buttons('整份替换草稿')[0]!.click();
  await flush();
  assert.match(f.panel().querySelector('.ci-ask')!.textContent, /将移除 1 项、覆盖 1 项/);
  assert.equal(f.calls.filter((c) => c.path === 'import-file').length, 0);
  f.panel().querySelector('[data-ask="cancel"]')!.click();
  assert.equal(f.calls.filter((c) => c.path === 'import-file').length, 0);
  f.buttons('整份替换草稿')[0]!.click();
  f.panel().querySelector('[data-ask="go"]')!.click();
  await flush();
  assert.equal(f.calls.filter((c) => c.path === 'import-file').length, 1);
  assert.match(f.panel().querySelector('.ci-done')!.textContent, /已替换/);
});

test('a draft that moved after the preview: a plain sentence, the page reads the draft again and previews the file again with the choices kept', async (t) => {
  const f = page(t, { stale: true });
  await f.view.load();
  await f.choose(FILE);
  f.buttons('全部用草稿')[0]!.click();
  await flush();
  f.buttons('合并到草稿')[0]!.click();
  await flush();
  assert.ok(f.toasts.some((x) => x.includes('被改过了') && x.includes('没有导入')));
  assert.equal(f.panel().hidden, false);
  const again = f.calls.filter((c) => c.path === 'merge-preview').at(-1)!;
  assert.deepEqual(again.body.resolutions, { k1: 'draft', k2: 'draft', k3: 'draft' });
  assert.match(f.panel().textContent, /3 处，都选好了/);
});

test('the panel is only for cast.edit; unsaved edits on the page keep the one solid button off with their reason', async (t) => {
  const f = page(t, { permissions: ['cast.read'] });
  await f.view.load();
  assert.equal(f.root.querySelector('.cs-import')!.hidden, true);
  const g = page(t, { conflicts: [] });
  await g.view.load();
  await g.choose(FILE);
  const solid = g.buttons('合并到草稿')[0]!;
  assert.equal(solid.disabled, false, 'no conflict: it is on');
  g.view.state.dirty = true;
  // a page repaint re-reads the lock: unsaved edits
  await g.view.load();
  assert.equal(g.buttons('合并到草稿')[0]!.disabled, true);
  assert.equal(g.buttons('合并到草稿')[0]!.getAttribute('title'), '先保存草稿，或放弃没保存的修改');
});

test('草稿记录: a fold; opened it lists the newest 20, newest first, with the mark, the time in UTC and one line; a row opens its readable changes below', async (t) => {
  const f = page(t);
  await f.view.load();
  assert.equal(f.calls.filter((c) => c.path === 'history').length, 0, 'not read until it is opened');
  const fold = f.root.querySelector('.cs-history-card')! as unknown as { open: boolean; dispatch(type: string): void };
  fold.open = true;
  fold.dispatch('toggle');
  await flush();
  const list = f.root.querySelector('.cs-history')!;
  const lines = rows(list);
  assert.equal(lines.length, 20);
  assert.match(lines[0]!.textContent, /#30/);
  assert.match(lines[0]!.textContent, /当前/);
  assert.match(lines[0]!.textContent, /2026-10-28 09:30 UTC/);
  assert.match(lines[0]!.textContent, /导入文件 · 改了 3 处/);
  assert.match(lines[0]!.textContent, /主管理员/);
  assert.match(lines[1]!.textContent, /恢复到 #12/);
  assert.match(lines[1]!.textContent, /小鱼/);
  assert.match(list.textContent, /草稿[\s\S]*时间（UTC）· 保存者[\s\S]*改动/);
  lines[0]!.click();
  await flush();
  const detail = list.querySelector('.vh-detail')!;
  assert.match(detail.textContent, /改动/);
  assert.match(detail.textContent, /角色 · 甲/);
  assert.match(detail.textContent, /一句话/);
  assert.match(detail.textContent, /新增/);
  assert.match(detail.textContent, /故事 · 新故事/);
  assert.deepEqual(f.calls.filter((c) => c.path === 'history').at(-1)!.body, { revision: 30 });
});

test('恢复到这一稿 asks in the row (never a dialog), restores against the CURRENT revision, never publishes and reads the draft and the history again', async (t) => {
  const f = page(t);
  await f.view.load();
  const fold = f.root.querySelector('.cs-history-card')! as unknown as { open: boolean; dispatch(type: string): void };
  fold.open = true;
  fold.dispatch('toggle');
  await flush();
  const list = f.root.querySelector('.cs-history')!;
  assert.equal(list.querySelectorAll('[data-restore="30"]').length, 0, 'the current revision has no restore');
  list.querySelector('[data-restore="29"]')!.click();
  await flush();
  assert.match(list.querySelector('.vh-confirm')!.textContent, /把草稿 #29 的内容保存为草稿 #31（不发布）/);
  assert.equal(f.calls.filter((c) => c.path === 'restore').length, 0);
  list.querySelector('[data-restore-go="29"]')!.click();
  await flush();
  const sent = f.calls.filter((c) => c.path === 'restore');
  assert.equal(sent.length, 1);
  assert.deepEqual(
    { expectedRevision: sent[0]!.body.expectedRevision, revision: sent[0]!.body.revision },
    { expectedRevision: 7, revision: 29 },
  );
  assert.equal(f.calls.filter((c) => c.path === 'publish').length, 0);
  assert.ok(f.toasts.some((x) => x.includes('恢复到草稿 29') && x.includes('没有发布')));
  assert.ok(f.calls.filter((c) => c.path === 'draft').length >= 2);
  assert.ok(
    f.calls.filter((c) => c.path === 'history' && c.body.revision === undefined).length >= 2,
    'the list is read again',
  );
});

test('恢复到这一稿 with unsaved edits on the page: a note in the list, nothing sent; a draft that moved: a note, the page reads it again', async (t) => {
  const f = page(t);
  await f.view.load();
  const fold = f.root.querySelector('.cs-history-card')! as unknown as { open: boolean; dispatch(type: string): void };
  fold.open = true;
  fold.dispatch('toggle');
  await flush();
  const list = f.root.querySelector('.cs-history')!;
  f.view.state.dirty = true;
  list.querySelector('[data-restore="29"]')!.click();
  await flush();
  list.querySelector('[data-restore-go="29"]')!.click();
  await flush();
  assert.match(list.textContent, /先保存草稿，或放弃没保存的修改，再恢复/);
  assert.equal(f.calls.filter((c) => c.path === 'restore').length, 0);
  const g = page(t, { stale: true });
  await g.view.load();
  const gold = g.root.querySelector('.cs-history-card')! as unknown as { open: boolean; dispatch(type: string): void };
  gold.open = true;
  gold.dispatch('toggle');
  await flush();
  const glist = g.root.querySelector('.cs-history')!;
  glist.querySelector('[data-restore="29"]')!.click();
  await flush();
  glist.querySelector('[data-restore-go="29"]')!.click();
  await flush();
  assert.match(glist.textContent, /被改过了，这次没有恢复/);
});

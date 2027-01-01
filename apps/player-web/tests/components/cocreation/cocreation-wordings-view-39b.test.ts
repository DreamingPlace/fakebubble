// 题目, the wording pool view of the co-creation inbox, and the theme + wording lines of an inbox answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { wordingsView } from '../../../src/features/admin/cocreation-wordings-view.ts';
import type { WordingEntry, WordingPool } from '../../../src/services/cocreation-admin-api.ts';
import { COCREATION_POOL_THEMES } from '../../../../../packages/contracts/cocreation-wordings.ts';
import { type FakeElement, flush, installFakeDom } from '../fake-dom.ts';

const themes = COCREATION_POOL_THEMES.map(({ id, label }) => ({ id, label }));
const NAMES: Record<string, string> = { b: '乙', a: '甲' };

function setup(t: test.TestContext, over: { manage?: boolean; estimate?: unknown; owner?: boolean } = {}) {
  const doc = installFakeDom(t);
  const root = doc.createElement('div') as unknown as FakeElement;
  doc.body.append(root as never);
  const pool: WordingPool = {
    themes,
    order: ['b', 'a'],
    entries: [
      {
        id: 'w1',
        characterId: 'b',
        themeId: 'theme-know',
        text: '{name}是个怎样的人？',
        enabled: true,
        source: 'manual',
      },
      { id: 'w2', characterId: 'b', themeId: 'theme-know', text: '生成的一条', enabled: false, source: 'generated' },
    ],
  };
  const calls: string[] = [];
  let ids = 0;
  const view = wordingsView(root as unknown as HTMLElement, {
    api: {
      list: async () => structuredClone(pool),
      add: async (input) => {
        calls.push(`add:${input.characterId}:${input.themeId}:${input.text}:${input.enabled}`);
        return {
          id: `n${++ids}`,
          characterId: input.characterId,
          themeId: input.themeId,
          text: input.text,
          enabled: true,
          source: 'manual',
        } as WordingEntry;
      },
      edit: async (id, text) => {
        calls.push(`edit:${id}:${text}`);
        return { ...pool.entries[0]!, id, text };
      },
      toggle: async (id, enabled) => {
        calls.push(`toggle:${id}:${enabled}`);
        return { ...pool.entries[1]!, id, enabled };
      },
      remove: async (id) => void calls.push(`remove:${id}`),
      estimate: async () =>
        (over.estimate as never) ?? {
          ok: true,
          items: [
            { characterId: 'b', estimateMicros: 4_000_000 },
            { characterId: 'a', estimateMicros: 5_000_000 },
          ],
          totalMicros: 9_000_000,
        },
      generate: async (input) => {
        calls.push(`generate:${input.characterId}:${input.acknowledgeMicros}`);
        return { added: 40 };
      },
      setEnabled: async (ids, enabled) => {
        calls.push(`set:${ids}:${enabled}`);
        return { enabled, switched: ids, unchanged: [], failed: [] };
      },
      clear: async (id, ids) => {
        calls.push(`clear:${id}:${ids}`);
        pool.entries = pool.entries.filter((e) => !ids.includes(e.id));
        return { cleared: ids.length };
      },
      importPreview: async (id, text) => {
        calls.push(`preview:${id}:${text}`);
        return {
          characters: [
            { characterId: 'b', ready: 3, refused: 0 },
            { characterId: 'a', ready: 2, refused: 1 },
          ],
          problems: [{ characterId: 'a', character: '甲', theme: '他的习惯', text: '他呢？', reason: 'NO_NAME' }],
        };
      },
      importAll: async (input) => {
        calls.push(`import:${input.characterId}:${input.text}:${input.enabled}:${input.requestId !== ''}`);
        return { added: 5 };
      },
    },
    nameOf: (id) => NAMES[id] ?? id,
    colour: () => '#888',
    canManage: () => over.manage ?? true,
    isOwner: () => over.owner ?? false,
    newId: () => `req-${++ids}`,
    status: () => {},
  });
  return { root, view, calls };
}

test('题目: characters in the console order, the four themes with a pool each, every wording editable with its switch; the first character is open', async (t) => {
  const s = setup(t);
  await s.view.load();
  await flush();
  const characters = s.root.querySelectorAll('.cw-character');
  assert.deepEqual(
    characters.map((c) => c.getAttribute('data-character')),
    ['b', 'a'],
    'console order, not the alphabet',
  );
  assert.equal(characters[0]!.querySelectorAll('.cw-theme').length, 4);
  assert.deepEqual(
    characters[0]!.querySelectorAll('.cw-theme h4').map((h) => h.textContent),
    ['认识这个人', '他的经历', '他的习惯', '他的近况'],
  );
  assert.equal(characters[0]!.querySelector('.cw-count')!.textContent, '2 条 · 启用 1');
  assert.equal(characters[0]!.querySelectorAll('.cw-row').length, 2);
  assert.equal(characters[0]!.querySelector('[data-wording="w2"] .cw-badge')!.textContent, '生成');
  assert.equal(
    characters[0]!.querySelector('[data-wording="w2"]')!.getAttribute('data-enabled'),
    'false',
    'a draft arrives switched off',
  );
});

test('题目: add, edit, switch and delete each go through the client; the counts follow', async (t) => {
  const s = setup(t);
  await s.view.load();
  await flush();
  const first = s.root.querySelector('.cw-character')!;
  const theme = first.querySelector('[data-theme="theme-habit"]')!;
  theme.querySelector('.cw-new')!.type_('{name}睡前做什么？');
  theme.querySelector('.cw-add')!.click();
  await flush();
  assert.deepEqual(s.calls, ['add:b:theme-habit:{name}睡前做什么？:true']);
  assert.equal(theme.querySelectorAll('.cw-row').length, 1);
  assert.equal(first.querySelector('.cw-count')!.textContent, '3 条 · 启用 2');
  const row = first.querySelector('[data-wording="w1"]')!;
  row.querySelector('.cw-text')!.type_('改过的');
  row.querySelector('.cw-text')!.dispatch('change');
  await flush();
  assert.ok(s.calls.includes('edit:w1:改过的'));
  first.querySelector('[data-wording="w2"] .cw-switch')!.click();
  await flush();
  assert.ok(s.calls.includes('toggle:w2:true'));
  assert.equal(first.querySelector('.cw-count')!.textContent, '3 条 · 启用 3');
  first.querySelector('[data-wording="w2"] .cw-del')!.click();
  await flush();
  assert.ok(s.calls.includes('remove:w2'));
  assert.equal(first.querySelector('[data-wording="w2"]'), null);
});

test('题目: 生成 shows its estimate and only the second click pays; 全部生成 is one call per character, in order, each confirming its own estimate', async (t) => {
  const s = setup(t);
  await s.view.load();
  await flush();
  const one = s.root.querySelector('[data-pw-send="wordings-b"]')!;
  assert.match(one.textContent, /生成 · 1 次付费调用 · 约 \$4/);
  one.click();
  assert.deepEqual(s.calls, [], 'the first click only asks');
  assert.match(one.textContent, /确认付费/);
  one.click();
  await flush();
  assert.deepEqual(s.calls, ['generate:b:4000000']);
  const all = s.root.querySelector('[data-pw-send="wordings-all"]')!;
  assert.match(all.textContent, /全部生成 · 2 次付费调用 · 约 \$9/);
  all.click();
  all.click();
  await flush();
  await flush();
  assert.deepEqual(s.calls.slice(1), ['generate:b:4000000', 'generate:a:5000000']);
});

test('题目: without the manage permission nothing can be changed or paid for; without a price the button says why', async (t) => {
  const ro = setup(t, { manage: false });
  await ro.view.load();
  await flush();
  assert.ok(ro.root.querySelectorAll('.cw-switch').every((b) => b.disabled));
  assert.ok(ro.root.querySelectorAll('.cw-del').every((b) => b.disabled));
  assert.equal(ro.root.querySelector('[data-pw-send="wordings-b"]')!.disabled, true);
  const none = setup(t, { estimate: { ok: false, reason: 'PRICE_MISSING' } });
  await none.view.load();
  await flush();
  assert.equal(none.root.querySelector('[data-pw-send="wordings-all"]')!.disabled, true);
  assert.match(none.root.querySelector('[data-pw-reason="wordings-all"]')!.textContent, /没有生效的模型价格/);
});

test('批量导入: nothing imports before a preview; the preview counts per character; a changed text asks for a new one', async (t) => {
  const s = setup(t, { owner: true });
  await s.view.load();
  await flush();
  const opener = s.root.querySelector('.cw-import-open')!;
  const panel = s.root.querySelector('.cw-import')!;
  assert.equal(opener.hidden, false);
  assert.equal(panel.hidden, true);
  opener.click();
  assert.equal(panel.hidden, false);
  const [check, go] = ['.admin-secondary', '.admin-primary'].map((name) => panel.querySelector(name)!);
  assert.equal(check!.disabled, true, 'nothing to preview');
  panel.querySelector('textarea')!.type_('内容');
  assert.equal(check!.disabled, false);
  assert.equal(go!.disabled, true);
  check!.click();
  await flush();
  const counts = () =>
    panel
      .querySelectorAll('.cw-import-counts tbody tr')
      .map((row) => row.querySelectorAll('td').map((c) => c.textContent));
  assert.deepEqual(counts(), [
    ['乙', '3', '0'],
    ['甲', '2', '1'],
  ]);
  assert.deepEqual(
    panel.querySelectorAll('.cw-import-problems tbody td').map((c) => c.textContent),
    ['甲', '他的习惯', '他呢？', '没有 {name}'],
  );
  assert.equal(go!.textContent, '导入 5 条');
  panel.querySelector('textarea')!.type_('改过的内容');
  assert.equal(go!.disabled, true, 'the preview was of another text');
  check!.click();
  await flush();
  panel.querySelector('[data-seg="on"]')!.click();
  go!.click();
  await flush();
  assert.deepEqual(s.calls, ['preview:null:内容', 'preview:null:改过的内容', 'import:null:改过的内容:true:true']);
});

test('题目: the owner switches one character off and clears it behind the typed name and the hold; nobody else sees these', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  const other = setup(t);
  void other.view.load();
  await settle();
  assert.equal(other.root.querySelector('.cw-import-open')!.hidden, true);
  assert.equal(other.root.querySelector('.cw-all-off'), null);
  assert.equal(other.root.querySelector('.dz'), null);
  const s = setup(t, { owner: true });
  void s.view.load();
  await settle();
  const block = () => s.root.querySelector('[data-character="b"]')!;
  const allOff = block().querySelector('.cw-all-off')!;
  allOff.click();
  await settle();
  assert.deepEqual(s.calls, ['set:w1:false'], 'only the ones that are on');
  assert.equal(block().querySelector('.cw-count')!.textContent, '2 条 · 启用 0');
  assert.equal(allOff.disabled, true);
  assert.equal(s.root.querySelector('[data-character="a"] .dz')!.hidden, true, 'nothing to clear');
  block().querySelector('.dz-open')!.click();
  await settle();
  const go = block().querySelector('.dz-go')!;
  assert.equal(go.disabled, true);
  assert.equal(go.dataset.locked, 'true', 'the page may not switch it back on');
  block().querySelector('.dz-type')!.type_('乙');
  assert.equal(go.disabled, false);
  go.dispatch('pointerdown');
  t.mock.timers.tick(1000);
  go.dispatch('pointerup');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(s.calls.length, 1, 'let go early: nothing happens');
  go.dispatch('pointerdown');
  t.mock.timers.tick(1500);
  await settle();
  assert.equal(s.calls[1], 'clear:b:w1,w2');
  assert.equal(block().querySelector('.cw-count')!.textContent, '0 条 · 启用 0');
});

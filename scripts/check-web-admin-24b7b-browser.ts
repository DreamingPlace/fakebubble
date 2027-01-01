import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startConsoleFixture } from './console-fixture-24b6.ts';
import { importLongContent } from './console-long-content-24b7b.ts';

/**
 * (offline provider only; nothing reaches a provider): the console on REAL-shaped content, in a real browser at 1280, 1440 and
 * 1920. Three characters filled through the 24j import (the repository's example and two long variants: 说话风格 items of 40–80 characters
 * with 「」, eight 欢迎词 lines some past 150 characters, long aliases, multi-paragraph 经历, empty 对话风格 / 对话样例).
 *   A  every field fits what it holds: nothing cut (scrollWidth ≤ clientWidth, scrollHeight ≤ clientHeight), one-sentence boxes one line
 *      high when their text fits a line, sentence lists are rows (no chips), the % column is aligned, 资料改动 shows no JSON.
 *   B  one page layout: the form column has the same left edge and width on every form tab, the save bar is at the bottom of the window
 *      after scrolling any tab, selected and hovered tabs differ, every mark on the rail has a hover tip.
 *   C  every collapsible shows a chevron, carries aria-expanded and toggles by Enter and Space.
 *   D  总览: one table, 按天 / 按角色 / 按模型, the totals are the numbers the old cards showed.
 *   E  声音 with three welcome lines is reached and looked at.
 *
 * usage: node scripts/check-web-admin-24b7b-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
const f = await startConsoleFixture({ provider: { draftMs: 300, reviewMs: 300 }, speech: true });
const problems: string[] = [];
const errors: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};
let failure: unknown = null;
try {
  await importLongContent(f);
  const list = await (await f.post('characters/list', {})).json();
  const idOf = (name: string) =>
    list.characters.find((c: { displayName: string }) => c.displayName === name)?.characterId as string;
  const people = { lqy: idOf('青野'), xj: idOf('小江'), syz: idOf('砚舟') };
  assert.ok(people.lqy && people.xj && people.syz, 'the three imported characters exist');
  const page = await f.context.newPage();
  page.on('pageerror', (error: unknown) => errors.push(`pageerror ${String(error)}`));
  page.on('console', (message: { type: () => string; text: () => string }) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
      errors.push(`console: ${message.text()}`);
  });
  const wait = (ms = 450) => page.waitForTimeout(ms);
  const open = async (hash: string, ready = '.wb-tab') => {
    await page.goto(`${f.origin}/?mode=provider-admin#/${hash}`);
    await page.reload();
    await page.locator(ready).first().waitFor({ timeout: 20_000 });
    await wait(900);
  };
  const tabNames = async () =>
    (await page.$$eval('.wb-tab', (n: Element[]) => n.map((x) => x.querySelector('span')!.textContent))) as string[];
  const tab = (name: string) => page.locator(`button.wb-tab:has(span:text-is("${name}"))`).first();

  /** Run in the page: what does not fit, what is not one line, where the form column and the save bar are. */
  const measure = () =>
    page.evaluate(`(() => {
      const vis = (n) => { const r = n.getBoundingClientRect(); const s = getComputedStyle(n); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden'; };
      const name = (n) => (n.getAttribute('aria-label') || n.closest('label')?.querySelector('span')?.textContent || n.className || n.tagName).toString().slice(0, 40);
      const body = document.querySelector('.wb-card-body');
      const cut = [];
      for (const n of body.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=color]):not([type=file]), textarea, .cs-chip, .cn-chip')) {
        if (!vis(n)) continue;
        // A growing box stops at 10 lines and scrolls inside itself — not cut.
        const scrollsInside = n.classList.contains('gb') && getComputedStyle(n).overflowY === 'auto';
        if (n.scrollWidth - n.clientWidth > 1 || (n.tagName === 'TEXTAREA' && !scrollsInside && n.scrollHeight - n.clientHeight > 1))
          cut.push(name(n) + ' ' + n.scrollWidth + '/' + n.clientWidth + ' x ' + n.scrollHeight + '/' + n.clientHeight);
      }
      const tall = [];
      for (const n of body.querySelectorAll('textarea[data-grow="one"]')) {
        if (!vis(n)) continue;
        const s = getComputedStyle(n);
        const line = parseFloat(s.lineHeight) || parseFloat(s.fontSize) * 1.5;
        const pad = parseFloat(s.paddingTop) + parseFloat(s.paddingBottom) + parseFloat(s.borderTopWidth) + parseFloat(s.borderBottomWidth);
        const text = Math.round((n.scrollHeight - pad) / line), box = Math.round((n.getBoundingClientRect().height - pad) / line);
        if (box > text) tall.push(name(n) + ' box ' + box + ' lines for ' + text);
      }
      const first = [...body.querySelectorAll(':scope > :not([hidden]), :scope > form > :not([hidden])')].find((n) => vis(n) && n.tagName !== 'FORM');
      const r = first ? first.getBoundingClientRect() : null;
      const bar = document.querySelector('.wb-savebar').getBoundingClientRect();
      return {
        cut, tall,
        column: r ? { left: Math.round(r.left), width: Math.round(r.width) } : null,
        bar: { top: Math.round(bar.top), bottom: Math.round(bar.bottom) },
        vh: window.innerHeight,
        over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        chips: body.querySelectorAll('.cn-chip, .cn-chip-input').length,
        json: /[{}]|"[A-Za-z]+"\\s*:/.test(body.innerText),
      };
    })()`) as Promise<{
      cut: string[];
      tall: string[];
      column: { left: number; width: number } | null;
      bar: { top: number; bottom: number };
      vh: number;
      over: number;
      chips: number;
      json: boolean;
    }>;
  /** Every collapsible on the page: a chevron, aria-expanded, a pointer. */
  const collapsibles = () =>
    page.evaluate(`(() => { const out = []; const vis = (n) => { const r = n.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      let n = 0;
      for (const c of document.querySelectorAll('[aria-expanded], details > summary')) { if (!vis(c)) continue; n++;
        const chev = c.querySelector('.ot-chevron,.dc-chev,.pw-chev,svg'); const ae = c.hasAttribute('aria-expanded');
        if (!chev || !ae || getComputedStyle(c).cursor !== 'pointer') out.push((c.className || c.tagName).toString().slice(0, 40) + ' chevron=' + !!chev + ' aria-expanded=' + ae + ' cursor=' + getComputedStyle(c).cursor);
      }
      return { n, bad: out }; })()`) as Promise<{ n: number; bad: string[] }>;
  /** Enter closes or opens it, Space does the reverse. */
  const keyboardToggles = async (selector: string, label: string) => {
    const control = page.locator(selector).first();
    if (!(await control.count())) {
      check(false, `${label}: no such control (${selector})`);
      return;
    }
    const read = async () => await control.getAttribute('aria-expanded');
    const was = await read();
    await control.focus();
    await page.keyboard.press('Enter');
    await wait(350);
    const afterEnter = await read();
    await page.keyboard.press('Space');
    await wait(350);
    const afterSpace = await read();
    check(afterEnter !== was, `${label}: Enter toggles (${was} → ${afterEnter})`);
    check(afterSpace === was, `${label}: Space toggles back (${afterSpace})`);
  };

  for (const [width, height] of [
    [1280, 800],
    [1440, 900],
    [1920, 1080],
  ] as const) {
    const w = String(width);
    await page.setViewportSize({ width, height });
    const shot = async (name: string, full = false) => {
      if (shots) {
        await wait(350);
        await page.screenshot({ path: join(shots, `${name}-${w}.png`), fullPage: full });
      }
    };

    // =================== A + B on every tab of the three imported characters ===================
    const columns: Record<string, { left: number; width: number }[]> = {};
    for (const [who, id] of Object.entries(people)) {
      await open(`characters/${id}`);
      const tabs = await tabNames();
      check(tabs.length >= 9, `${w} ${who}: the tabs are there (${tabs.join(',')})`);
      for (const name of tabs) {
        await tab(name).click();
        await wait();
        const label = `${w} ${who} ${name}`;
        const m = await measure();
        check(m.cut.length === 0, `${label}: text cut off: ${m.cut.slice(0, 3).join(' | ')}`);
        check(
          m.tall.length === 0,
          `${label}: a one-sentence box taller than its text: ${m.tall.slice(0, 2).join(' | ')}`,
        );
        check(m.over <= 0, `${label}: sideways scroll ${m.over}px`);
        check(m.chips === 0, `${label}: no chips for sentence lists`);
        if (name === '资料改动') check(!m.json, `${label}: JSON braces or quoted keys in 资料改动`);
        if (
          ['身份与展示', '欢迎内容', '性格', '说话方式', '经历', '其余设定', '声音', '发布'].includes(name) &&
          m.column
        )
          (columns[name] ??= []).push(m.column);
        // the save bar: at the bottom of the window on a short tab, and still there after scrolling a long one
        await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
        await wait(150);
        const after = await measure();
        check(
          after.bar.bottom <= after.vh + 1 && after.bar.bottom >= after.vh - 24,
          `${label}: the save bar is not at the bottom of the window after scrolling (${after.bar.top}-${after.bar.bottom} of ${after.vh})`,
        );
        await page.evaluate('window.scrollTo(0, 0)');
        if (who === 'lqy') await shot(`lqy-${tabs.indexOf(name)}-${name}`);
        if (who === 'xj' && name === '声音') {
          // E: 声音 with three welcome lines (xj has exactly three), the whole tab
          const lines = await (await f.post(`characters/${id}/detail`, {})).json();
          const n = (lines.draft?.profile ?? lines.published.profile).presentation.welcomes.length;
          check(n === 3, `${label}: xj has three welcome lines (${n})`);
          await shot('xj-voice-3-lines');
          await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
          await page.evaluate(
            "document.querySelector('.wb-card-body').lastElementChild?.scrollIntoView({ block: 'end' })",
          );
          await shot('xj-voice-3-lines-scrolled');
          await page.evaluate('window.scrollTo(0, 0)');
        }
      }
      if (who === 'lqy') {
        // 欢迎内容: eight lines; the % is one aligned column, all lines are sentences that grow
        await tab('欢迎内容').click();
        await wait();
        const rows = await page.$$eval('.wl-row', (n: Element[]) => n.length);
        check(rows === 8, `${w}: eight welcome lines (${rows})`);
        const weightLefts = await page.$$eval('.wl-weight', (n: Element[]) => [
          ...new Set(n.map((x) => Math.round(x.getBoundingClientRect().left))),
        ]);
        check(weightLefts.length === 1, `${w}: the % column is aligned (${weightLefts.join(',')})`);
        const pctOnLine = await page.$$eval('.wl-row', (n: Element[]) =>
          n.every((r) => {
            const a = r.querySelector('.wl-weight')!.getBoundingClientRect(),
              b = r.querySelector('.wl-pct')!.getBoundingClientRect();
            return Math.abs(a.top + a.height / 2 - (b.top + b.height / 2)) < 4;
          }),
        );
        check(pctOnLine, `${w}: the % unit is on the same line as its number`);
        const heights = await page.$$eval('.wl-text', (n: Element[]) =>
          n.map((x) => Math.round(x.getBoundingClientRect().height)),
        );
        check(Math.min(...heights) <= 44, `${w}: a short welcome line is one line high (${Math.min(...heights)}px)`);
        check(Math.max(...heights) > 44, `${w}: a 150+ character line grows (${Math.max(...heights)}px)`);
        await shot('lqy-welcome-8');
        // A saved character has no 说话方式 tab — it is merged into 说话档案, which edits the same
        // settings. The long 说话风格 items are the lines of the 说话习惯 box there (one line each, the box grows and then scrolls), and
        // an empty 对话样例 offers 「＋ 样本」 in each situation instead of one empty example.
        await tab('说话档案').click();
        await wait();
        const habit = await page
          .locator('textarea[data-field="speechHabit"]')
          .evaluate((n: HTMLTextAreaElement) => ({ lines: n.value.split('\n'), grows: n.classList.contains('gb') }));
        check(
          habit.lines.filter((x: string) => x.length >= 40).length >= 8 && habit.grows,
          `${w}: the 说话风格 items (40+ characters) are one line each in 说话习惯`,
        );
        check(
          (await page.locator('.sp-group[data-situation="日常闲聊"] [data-sp="add"]').count()) === 1,
          `${w}: an empty 对话样例 offers 「＋ 样本」 to type into`,
        );
        // keyboard-add a row
        await shot('lqy-speech-rows');
        // 经历: paragraphs
        await tab('经历').click();
        await wait();
        const paraHeights = await page.$$eval('.cn-card textarea', (n: Element[]) =>
          n.map((x) => Math.round(x.getBoundingClientRect().height)),
        );
        check(
          paraHeights.length >= 3 && Math.max(...paraHeights) > 112,
          `${w}: a multi-paragraph 经历 grows past four lines (${paraHeights.join(',')})`,
        );
        // 身份与展示: short values are not stretched across the column
        await tab('身份与展示').click();
        await wait();
        const widths = await page.$$eval('.wb-card-body label > input.si', (n: HTMLElement[]) =>
          n.map((x) => Math.round(x.getBoundingClientRect().width)),
        );
        check(
          widths.length >= 3 && Math.max(...widths) < 560,
          `${w}: names, ids and colours are sized to their limit (${widths.join(',')})`,
        );
      }
    }
    for (const [name, list] of Object.entries(columns)) {
      const left = new Set(list.map((c) => c.left)),
        wd = new Set(list.map((c) => c.width));
      check(
        left.size === 1 && wd.size === 1,
        `${w}: ${name}: the form column moves between characters (${[...left]} / ${[...wd]})`,
      );
    }
    const all = Object.values(columns).flat();
    check(
      new Set(all.map((c) => c.left)).size === 1 && new Set(all.map((c) => c.width)).size === 1,
      `${w}: the form column differs from tab to tab`,
    );
    check(
      // a reading measure of 880–960 px; where the card itself is narrower (1280) the column is the card's own width
      all.length > 0 && all[0]!.width <= 960 && (all[0]!.width >= 880 || width <= 1280),
      `${w}: the form column is a reading measure (${all[0]?.width})`,
    );

    // =================== B: tabs, rail ===================
    await open(`characters/${people.lqy}`);
    await tab('欢迎内容').click();
    await wait();
    const styleOf = async (name: string) =>
      page.evaluate((n: string) => {
        const el = [...document.querySelectorAll('button.wb-tab')].find(
          (b) => b.querySelector('span')!.textContent === n,
        )!;
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, weight: s.fontWeight };
      }, name) as Promise<{ bg: string; weight: string }>;
    const selected = await styleOf('欢迎内容');
    await tab('性格').hover();
    await wait(300);
    const hovered = await styleOf('性格');
    check(selected.bg !== hovered.bg, `${w}: a hovered tab and the selected tab have different backgrounds`);
    check(
      Number(selected.weight) > Number(hovered.weight),
      `${w}: the selected tab is bolder (${selected.weight} vs ${hovered.weight})`,
    );
    // the rail is 64 px at rest and a group's label has no room there; it opens (with the three
    // tools) when the rail expands, so the headings are read with the pointer on the rail.
    await page.locator('.wb-roster').hover();
    await page.waitForTimeout(600);
    const rail = (await page.evaluate(`(() => {
      const marks = [...document.querySelectorAll('.admin-pick-st, .admin-pick-head b, .admin-pick[data-seed], .cocreation-badge')];
      const head = document.querySelector('.admin-pick-head .dc-text span');
      const open = document.querySelector('.admin-pick[aria-current="true"]');
      const roster = document.querySelector('.wb-roster').getBoundingClientRect();
      const o = open ? open.getBoundingClientRect() : null;
      return { total: marks.length, untitled: marks.filter((m) => !(m.getAttribute('title') || '').trim()).length,
        headVisible: !!head && getComputedStyle(head).opacity === '1' && head.getBoundingClientRect().width > 0,
        inView: !!o && o.top >= roster.top - 1 && o.bottom <= roster.bottom + 1 };
    })()`)) as { total: number; untitled: number; headVisible: boolean; inView: boolean };
    check(
      rail.total > 3 && rail.untitled === 0,
      `${w}: every mark on the rail has a hover tip (${rail.untitled} of ${rail.total} have none)`,
    );
    check(rail.headVisible, `${w}: the rail's group headings are readable`);
    check(rail.inView, `${w}: the open character is in view in the rail`);

    // =================== C: every collapsible ===================
    for (const hash of [
      'overview',
      'cast',
      'cocreation',
      'members',
      'invites',
      'points',
      'costs',
      'models',
      'system',
      'conversations',
    ]) {
      await page.goto(`${f.origin}/?mode=provider-admin#/${hash}`);
      await page.reload();
      await wait(2000);
      const c = await collapsibles();
      check(
        c.bad.length === 0,
        `${w} ${hash}: collapsibles without a chevron / aria-expanded / pointer: ${c.bad.slice(0, 3).join(' | ')}`,
      );
    }
    await open(`characters/${people.lqy}`);
    for (const name of ['声音', '资料改动', '发布', '预演']) {
      await tab(name).click();
      await wait(600);
      const c = await collapsibles();
      check(
        c.bad.length === 0,
        `${w} ${name}: collapsibles without a chevron / aria-expanded / pointer: ${c.bad.slice(0, 3).join(' | ')}`,
      );
    }
    // by keyboard: the rail group, a <details>, the 预演 settings line, a table row
    await keyboardToggles('.admin-pick-head', `${w} rail group`);
    await tab('资料改动').click();
    await wait(500);
    await keyboardToggles('.wb-card-body details > summary.dc', `${w} <details> in 资料改动`);
    await tab('预演').click();
    await wait(500);
    await keyboardToggles('.pw-summary', `${w} 预演 settings line`);
    // 审核对比 left 预演 for 模型与价格; the fold there, and 预演's own new fold (看脚本), are toggled
    // by keyboard instead.
    await keyboardToggles('details.rh-script > summary', `${w} 看脚本`);
    await page.goto(`${f.origin}/?mode=provider-admin#/models`);
    await page.reload();
    await page.locator('details.pw-review-section > summary').first().waitFor({ timeout: 20_000 });
    await wait(600);
    await keyboardToggles('details.pw-review-section > summary', `${w} 审核对比`);
    await page.goto(`${f.origin}/?mode=provider-admin#/members`);
    await page.reload();
    await page.locator('.ot-row.is-pickable').first().waitFor({ timeout: 20_000 });
    await wait(800);
    await keyboardToggles('.ot-row.is-pickable', `${w} members row`);
    await shot('members-rows');

    // =================== round 2: 其余设定, the rail headings, 发布, the shared row controls, 声音 ===================
    {
      const settingsOf = async (id: string) => {
        const d = await (await f.post(`characters/${id}/detail`, {})).json();
        return (d.draft?.profile ?? d.published.profile).template.authorCanon?.settings as Record<string, any>;
      };
      // 其余设定 (filled): facts are rows, the four boundaries are boxes in order, no JSON box (no unknown key)
      await open(`characters/${people.lqy}`);
      await tab('其余设定').click();
      await wait();
      check((await page.locator('.cn-fact').count()) >= 10, `${w}: 个人资料 is one row per fact`);
      const names = await page.$$eval('.cn-boundary > span', (n: Element[]) => n.map((x) => x.textContent));
      check(
        names.join('|') === '知道但不会说出口的事|不可改变的核心设定|不应擅自补充的事实|不符合角色的行为·表达',
        `${w}: the four 边界 boxes in the template's order (${names.join('|')})`,
      );
      check(
        (await page.locator('textarea.admin-json:visible').count()) === 0,
        `${w}: no JSON box when no other key exists`,
      );
      const factLabels = await page.$$eval('.cn-fact .cn-fact-label', (n: HTMLInputElement[]) => n.map((x) => x.value));
      check(
        factLabels.includes('学校-年级') && factLabels.includes('兴趣·擅长的事'),
        `${w}: the 24j labels are kept as written`,
      );
      // edit one fact and one boundary, save, reload: only those change
      const before = await settingsOf(people.lqy);
      const heightNow = `18${w.slice(0, 2)}cm`;
      const factRow = page.locator('.cn-fact', { has: page.locator('.cn-fact-label') }).nth(1);
      await factRow.locator('textarea').fill(heightNow);
      const boundaryNow = `不擅自添加恋爱史（${w}）。`;
      await page.locator('.cn-boundary textarea').nth(2).fill(boundaryNow);
      await page.locator('.wb-savebar button', { hasText: '保存草稿' }).click();
      await wait(1500);
      const after = await settingsOf(people.lqy);
      const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
      check(Object.keys(after).join() === Object.keys(before).join(), `${w}: the key order is kept`);
      for (const key of Object.keys(before))
        if (key !== 'profileFacts' && key !== 'boundaries')
          check(same(before[key], after[key]), `${w}: ${key} changed though nobody touched it`);
      check(after.profileFacts['身高'] === heightNow, `${w}: the fact edit was saved`);
      check(after.boundaries['不应擅自补充的事实'] === boundaryNow, `${w}: the boundary edit was saved`);
      check(
        same({ ...after.profileFacts, 身高: 0 }, { ...before.profileFacts, 身高: 0 }) &&
          same({ ...after.boundaries, 不应擅自补充的事实: 0 }, { ...before.boundaries, 不应擅自补充的事实: 0 }),
        `${w}: only the edited fact and boundary differ`,
      );
      await open(`characters/${people.lqy}`);
      await tab('其余设定').click();
      await wait();
      check(
        (await page.locator('.cn-boundary textarea').nth(2).inputValue()) === boundaryNow,
        `${w}: the boundary is there after a reload`,
      );
      await shot('r2-other-settings-filled');
      await tab('资料改动').click();
      await wait(900);
      const diffText = (await page.locator('.wb-card-body').innerText()) as string;
      check(
        /个人资料/.test(diffText) && /边界与隐藏设定/.test(diffText) && diffText.includes(heightNow),
        `${w}: 资料改动 shows the edit with the same labels`,
      );
      check(!/[{}]|"[A-Za-z]+"\s*:|profileFacts/.test(diffText), `${w}: 资料改动 shows no JSON or key names`);
      await shot('r2-diff-readable');
      // 其余设定 (empty facts, another key): a key no editor owns stays under 其他（JSON）
      // 兴趣 (interests) has its own box, so the key no editor owns is 宠物 (pets), which has no box of its own.
      {
        const d = await (await f.post('characters/jojo/detail', {})).json();
        const profile = structuredClone((d.draft?.profile ?? d.published.profile) as any);
        if (!d.draft) profile.template.version = d.published.version + 1;
        const settings = (profile.template.authorCanon?.settings ?? {}) as Record<string, unknown>;
        if (!('pets' in settings)) {
          settings.pets = ['一只叫团子的橘猫'];
          profile.template.authorCanon = { kind: 'author_canon', settings };
          const saved = await f.post('characters/jojo/save', { expectedRevision: d.draft?.revision ?? null, profile });
          check(saved.status() === 200, `${w}: the fixture saved a draft with another key`);
        }
      }
      await open('characters/jojo');
      await tab('其余设定').click();
      await wait();
      // An empty 个人资料 shows no blank row, only its 「＋ 添加一项」 adder.
      check(
        (await page.locator('.cn-fact').count()) === 0 &&
          (await page.locator('.cn-field button', { hasText: '添加一项' }).count()) >= 1,
        `${w}: empty 个人资料 shows its adder and no blank row`,
      );
      check((await page.locator('.cn-boundary textarea').count()) === 4, `${w}: empty 边界 shows four boxes`);
      const fold = page.locator('details > summary', { hasText: '其他（JSON）' });
      check((await fold.count()) === 1, `${w}: other keys wait under 其他（JSON）`);
      check((await fold.getAttribute('aria-expanded')) === 'false', `${w}: 其他（JSON） is folded`);
      await fold.click();
      await wait(400);
      const json = await page.locator('textarea.admin-json').inputValue();
      check(
        /pets/.test(json) && !/profileFacts|boundaries/.test(json),
        `${w}: the JSON box holds the other keys only (${json.slice(0, 160).replace(/\s+/g, ' ')})`,
      );
      await shot('r2-other-settings-empty-and-json');

      // 公开资料, beside 设定生日: empty by default, at most five lines of 30, saved with the draft, and gone when the last line goes
      {
        const factsOf = async () => {
          const d = await (await f.post(`characters/${people.xj}/detail`, {})).json();
          return (d.draft?.profile ?? d.published.profile).template.publicFacts as string[] | undefined;
        };
        const block = page.locator('.cn-field:visible', { has: page.locator('.cn-label', { hasText: '公开资料' }) });
        const boxes = block.locator('textarea');
        const add = block.locator('button.sl-add');
        const save = async () => {
          await page.locator('.wb-savebar button', { hasText: '保存草稿' }).click();
          await wait(1500);
        };
        await open(`characters/${people.xj}`);
        await tab('身份与展示').click();
        await wait();
        check(
          (await boxes.count()) === 1 && (await boxes.first().inputValue()) === '' && (await factsOf()) === undefined,
          `${w}: 公开资料 is empty by default`,
        );
        check((await boxes.first().getAttribute('maxlength')) === '30', `${w}: a 公开资料 line holds 30 characters`);
        const lines = ['养了一只叫拿铁的猫', '周末爱打羽毛球', '会弹尤克里里', '最喜欢蓝色', `长`.repeat(30)];
        // Typed text is only readable when nothing around it is see-through: the row, and everything it sits in, at opacity 1.
        const rowShown = async (i: number, line: string) => {
          const box = await boxes.nth(i).elementHandle();
          const seen = await page
            .waitForFunction(
              ([n, text]: [HTMLTextAreaElement, string]) => {
                if (n.value !== text || n.getBoundingClientRect().height === 0) return false;
                for (let e: Element | null = n; e; e = e.parentElement)
                  if (getComputedStyle(e).opacity !== '1') return false;
                return true;
              },
              [box, line],
              { timeout: 1500 },
            )
            .catch(() => null);
          return seen !== null;
        };
        for (const [i, line] of lines.entries()) {
          // the third line is added under reduced motion, the others with the console's motion
          const reducedMotion = i === 2 ? 'reduce' : 'no-preference';
          await page.emulateMedia({ reducedMotion });
          if (i > 0) await add.click();
          await boxes.nth(i).fill(line);
          const opacity = await block
            .locator('.sl-row')
            .nth(i)
            .evaluate((n: Element) => getComputedStyle(n).opacity);
          check(
            await rowShown(i, line),
            `${w}: 公开资料 line ${i + 1} is not visible after 添加一条 (motion ${reducedMotion}, opacity ${opacity})`,
          );
        }
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        check((await add.isDisabled()) && (await boxes.count()) === 5, `${w}: 公开资料 stops at five lines`);
        await shot('public-facts');
        await save();
        check(JSON.stringify(await factsOf()) === JSON.stringify(lines), `${w}: the 公开资料 lines were saved`);
        await open(`characters/${people.xj}`);
        await tab('身份与展示').click();
        await wait();
        check(
          (await boxes.evaluateAll((n: HTMLTextAreaElement[]) => n.map((x) => x.value))).join() === lines.join(),
          `${w}: the 公开资料 lines are there after a reload`,
        );
        for (let left = lines.length; left > 0; left--) {
          await block.locator('button.sl-del').first().click();
          await wait(120);
        }
        await save();
        check((await factsOf()) === undefined, `${w}: with no line left the template has no 公开资料 key`);
      }

      // 近期动态, under 公开资料: at most eight dated lines of 50, each with what stays; half a row is not saved; gone with the last line
      {
        const newsOf = async () => {
          const d = await (await f.post(`characters/${people.xj}/detail`, {})).json();
          return (d.draft?.profile ?? d.published.profile).template.recentNews as
            | { date: string; text: string; lasting?: { field: string; text: string; replaces?: string } }[]
            | undefined;
        };
        const block = page.locator('.cn-field:visible', { has: page.locator('.cn-label', { hasText: '近期动态' }) });
        const boxes = block.locator('.sl-row > textarea');
        const dates = block.locator('input.admin-date-input');
        const add = block.locator('button.sl-add');
        const save = async () => {
          await page.locator('.wb-savebar button', { hasText: '保存草稿' }).click();
          await wait(1500);
        };
        await open(`characters/${people.xj}`);
        await tab('身份与展示').click();
        await wait();
        check(
          (await boxes.count()) === 1 && (await boxes.first().inputValue()) === '' && (await newsOf()) === undefined,
          `${w}: 近期动态 is empty by default`,
        );
        const [facts, news] = [
          await page
            .locator('.cn-field:visible', { has: page.locator('.cn-label', { hasText: '公开资料' }) })
            .boundingBox(),
          await block.boundingBox(),
        ];
        check(!!facts && !!news && news.y >= facts.y + facts.height, `${w}: 近期动态 sits under 公开资料`);
        check((await boxes.first().getAttribute('maxlength')) === '50', `${w}: a 近期动态 line holds 50 characters`);
        await boxes.first().fill('录完了新歌。');
        await save();
        check((await newsOf()) === undefined, `${w}: a 近期动态 line without its date is not saved`);
        const items = Array.from({ length: 8 }, (_, i) => ({
          // All still to come, so none ends while the check runs.
          date: `2099-01-0${i + 1}`,
          text: i === 7 ? '长'.repeat(50) : `第${i + 1}件事，说完了。`,
          ...(i === 0 ? { lasting: { field: 'publicFacts', text: '住在海边' } } : {}),
          ...(i === 1 ? { lasting: { field: 'persona', text: '养过一只狗' } } : {}),
          ...(i === 2 ? { lasting: { field: 'profileFacts', text: '宠物：养过一只狗' } } : {}),
        }));
        for (const [i, item] of items.entries()) {
          if (i > 0) await add.click();
          await dates.nth(i).fill(item.date);
          await boxes.nth(i).fill(item.text);
        }
        const last = block.locator('.rn-last').first();
        const line = last.locator('textarea');
        const under = last.locator('.rn-under');
        check((await line.getAttribute('placeholder')) === '不留', `${w}: an empty last box reads 不留`);
        check(!(await under.isVisible()), `${w}: nothing stays of a 近期动态 line while its last box is empty`);
        await line.fill('住在海边');
        check(
          (await under.isVisible()) && (await under.locator('select').inputValue()) === 'publicFacts',
          `${w}: a line that stays asks where it goes, 公开资料 first`,
        );
        check((await line.getAttribute('maxlength')) === '30', `${w}: a 公开资料 line holds 30`);
        await under.locator('select').selectOption('speechHabit');
        check((await line.getAttribute('maxlength')) === '50', `${w}: a line of any other field holds 50`);
        await under.locator('select').selectOption('publicFacts');
        for (const [i, field] of [
          [1, 'persona'],
          [2, 'profileFacts'],
        ] as const) {
          const row = block.locator('.sl-row').nth(i);
          await row.locator('.rn-last textarea').fill(items[i]!.lasting!.text);
          await row.locator('.rn-under select').selectOption(field);
        }
        const picker = await under.locator('select').boundingBox();
        const host = await last.boundingBox();
        check(
          !!picker && !!host && picker.x + picker.width <= host.x + host.width + 1,
          `${w}: the field choice fits its column`,
        );
        check((await add.isDisabled()) && (await boxes.count()) === 8, `${w}: 近期动态 stops at eight lines`);
        const boxOf = (selector: string) => block.locator(selector).first().boundingBox();
        const [date, box, stays, grip, del, whole] = [
          await dates.first().boundingBox(),
          await boxes.first().boundingBox(),
          await line.boundingBox(),
          await boxOf('.sl-row .sl-grip'),
          await boxOf('.sl-row .sl-del'),
          await boxOf('.sl-row'),
        ];
        check(
          !!date && !!box && !!stays && Math.round(date.width) === 128 && Math.abs(box.width - stays.width) <= 1,
          `${w}: a 近期动态 row is a date of 128 and two equal boxes (${date?.width}, ${box?.width}, ${stays?.width})`,
        );
        check(
          Math.round(box!.x - date!.x - date!.width) === 8 &&
            Math.round(stays!.x - box!.x - box!.width) === 8 &&
            Math.abs(whole!.x + whole!.width - stays!.x - stays!.width) <= 1,
          `${w}: the three stand 8 apart over the full width`,
        );
        check(new Set([date!.y, box!.y, stays!.y].map(Math.round)).size === 1, `${w}: the three boxes are on one line`);
        check(
          grip!.x >= stays!.x && grip!.x + grip!.width <= del!.x && del!.x + del!.width <= stays!.x + stays!.width,
          `${w}: the handle and the × stand inside the last box`,
        );
        const heads = await block
          .locator('.rn-head > span')
          .evaluateAll((n: HTMLElement[]) => n.map((x) => [x.textContent, Math.round(x.getBoundingClientRect().x)]));
        check(
          JSON.stringify(heads) ===
            JSON.stringify([
              ['日期', Math.round(date!.x)],
              ['发生了什么', Math.round(box!.x)],
              ['8 天后写进永久设定', Math.round(stays!.x)],
            ]),
          `${w}: each column has its name above it (${JSON.stringify(heads)})`,
        );
        await block.evaluate((n: HTMLElement) => n.querySelector('.sl-row')!.scrollIntoView({ block: 'center' }));
        await wait(400);
        await shot('recent-news');
        await save();
        check(JSON.stringify(await newsOf()) === JSON.stringify(items), `${w}: the 近期动态 lines were saved`);
        await open(`characters/${people.xj}`);
        await tab('身份与展示').click();
        await wait();
        const shown = async (rows: typeof dates | typeof boxes) =>
          rows.evaluateAll((n: (HTMLInputElement | HTMLTextAreaElement)[]) => n.map((x) => x.value).join());
        check(
          (await shown(dates)) === items.map((item) => item.date).join() &&
            (await shown(boxes)) === items.map((item) => item.text).join(),
          `${w}: the 近期动态 lines are there after a reload`,
        );
        check((await line.inputValue()) === '住在海边', `${w}: and so is the line that stays`);
        // the old words a line takes the place of come from 整理台: shown under it, kept by a save, never typed here
        {
          const d = await (await f.post(`characters/${people.xj}/detail`, {})).json();
          const profile = structuredClone(d.draft.profile);
          profile.template.recentNews[0].lasting.replaces = '住在山里';
          await f.post(`characters/${people.xj}/save`, { expectedRevision: d.draft.revision, profile });
          await page.reload();
          await tab('身份与展示').click();
          await wait();
          check(
            (await under.locator('.rn-replaces').textContent()) === '替换「住在山里」',
            `${w}: a line that replaces old words says which`,
          );
          await boxes.nth(1).fill('改了第二件事。');
          await save();
          check((await newsOf())?.[0]?.lasting?.replaces === '住在山里', `${w}: and a save keeps them`);
        }
        await tab('资料改动').click();
        await wait(900);
        const diff = (await page.locator('.wb-card-body').innerText()) as string;
        check(
          diff.includes('过期后基础人设：另加「养过一只狗」') &&
            diff.includes('过期后个人资料：另加「宠物：养过一只狗」'),
          `${w}: 资料改动 says what each lasting line will do`,
        );
        await tab('身份与展示').click();
        await wait();
        for (let left = items.length; left > 0; left--) {
          await block.locator('button.sl-del').first().click();
          await wait(120);
        }
        await save();
        check((await newsOf()) === undefined, `${w}: with no line left the template has no 近期动态 key`);
      }

      // the rail: headings readable, never under the open character's row
      await open(`characters/${people.lqy}`);
      // a group's label opens with the 64 px rail, so the headings are read with the pointer on it.
      await page.locator('.wb-roster').hover();
      await page.waitForTimeout(600);
      const rail = (await page.evaluate(`(() => {
        const out = [];
        for (const g of document.querySelectorAll('.admin-pick-group')) {
          const h = g.querySelector('.admin-pick-head'); const list = g.querySelector('.admin-pick-list'); const label = h.querySelector('.dc-text span');
          const hr = h.getBoundingClientRect(), lr = list.getBoundingClientRect(), tr = label.getBoundingClientRect();
          const top = document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2);
          out.push({ group: g.dataset.group, text: label.textContent, gap: Math.round(lr.top - hr.bottom), covered: !(top && h.contains(top)), cut: label.scrollWidth > label.clientWidth + 1 || tr.right > hr.right + 1 || tr.left < hr.left - 1 });
        }
        return out; })()`)) as { group: string; text: string; gap: number; covered: boolean; cut: boolean }[];
      for (const g of rail.filter((x) => x.gap < 1000)) if (g.covered === false || g.cut === false) continue;
      const bad = rail.filter((g) => g.cut);
      check(rail.length >= 1 && bad.length === 0, `${w}: a rail heading is cut off (${JSON.stringify(bad)})`);
      await page.evaluate("document.querySelector('.wb-roles').scrollTop = 0");
      await wait(150);
      const covered = await page.evaluate(
        `(() => [...document.querySelectorAll('.admin-pick-group')].filter((g) => { const l = g.querySelector('.admin-pick-head .dc-text span').getBoundingClientRect(); const r = g.querySelector('.admin-pick-list').getBoundingClientRect(); const rail = document.querySelector('.wb-roles').getBoundingClientRect(); return l.bottom > r.top + 1 && l.top >= rail.top && l.bottom <= rail.bottom; }).map((g) => g.dataset.group))()`,
      );
      check((covered as string[]).length === 0, `${w}: the rail's list overlaps a heading (${covered})`);

      // 发布: one solid primary, the reason beside it
      await tab('发布').click();
      await wait();
      const primaries = await page.$$eval('#admin-characters .admin-primary', (n: HTMLElement[]) =>
        n.filter((x) => x.getBoundingClientRect().width > 0).map((x) => x.textContent),
      );
      check(
        primaries.length === 1 && primaries[0] === '确认发布此版本',
        `${w}: 发布 has one solid button (${JSON.stringify(primaries)})`,
      );
      const row = (await page.evaluate(
        `(() => { const b = [...document.querySelectorAll('#admin-characters .admin-primary')].find((x) => x.getBoundingClientRect().width > 0).getBoundingClientRect(); const r = document.querySelector('.wb-reason').getBoundingClientRect(); return { sameRow: Math.abs((b.top + b.bottom) / 2 - (r.top + r.bottom) / 2) < 14, right: r.left >= b.right - 1, text: document.querySelector('.wb-reason').textContent }; })()`,
      )) as { sameRow: boolean; right: boolean; text: string };
      check(
        row.sameRow && row.right && row.text.length > 0,
        `${w}: while 发布 is disabled its reason sits beside it (${JSON.stringify(row)})`,
      );
      check(
        (await page
          .locator('#admin-characters .head-status ~ .admin-primary, .page-head .admin-primary:visible')
          .count()) === 0,
        `${w}: no second primary in the title row on 发布`,
      );
      await shot('r2-publish');

      // one set of row controls on every list, with Alt+↑/↓ and a live announcement
      await open(`characters/${people.lqy}`);
      const rowKinds: [string, string, string][] = [
        ['欢迎内容', '.wl-row', '欢迎内容'],
        // The 说话方式 rows (.sl-row, .cn-pair) are not shown for a saved character (see
        // 说话档案); the same row control is still checked on the four lists below.
        ['经历', '.cn-card', '经历'],
        ['其余设定', '.cn-fact', '其余设定'],
        ['身份与展示', '.pl-row:not(.pl-main)', '身份与展示'],
      ];
      for (const [tabName, selector] of rowKinds.map(([a, b]) => [a, b] as const)) {
        await tab(tabName).click();
        await wait(350);
        const info = await page.$$eval(
          selector,
          (n: Element[], sel: string) =>
            n.map((r) => ({
              handles: r.querySelectorAll('.ad-handle').length,
              removes: r.querySelectorAll('.ad-remove').length,
              drag: r.hasAttribute('data-drag-row'),
            })),
          selector,
        );
        check(
          info.length > 0 &&
            info.every(
              (x: { handles: number; removes: number; drag: boolean }) => x.handles === 1 && x.removes === 1 && x.drag,
            ),
          `${w}: ${selector} rows have one handle and one × (${JSON.stringify(info.slice(0, 2))})`,
        );
      }
      // A saved character shows no 说话方式 rows; the same handle (orderable rows) is checked on 其余设定 right below: a move, the announcement, the focus kept.
      // a repainted list keeps the keyboard: after Alt+↓ the handle still has the focus, so the row can be moved again; × lands on the next row
      await tab('其余设定').click();
      await wait(350);
      const labelsOf = () => page.$$eval('.cn-fact .cn-fact-label', (n: HTMLInputElement[]) => n.map((x) => x.value));
      const factsBefore = await labelsOf();
      await page.locator('.cn-fact .ad-handle').first().focus();
      await page.keyboard.press('Alt+ArrowDown');
      await wait(300);
      await page.keyboard.press('Alt+ArrowDown');
      await wait(300);
      const factsAfter = await labelsOf();
      check(
        factsAfter[2] === factsBefore[0],
        `${w}: two Alt+↓ presses move a fact two places (${factsAfter.slice(0, 3).join('|')})`,
      );
      check(
        await page.evaluate("document.activeElement?.classList.contains('ad-handle') === true"),
        `${w}: the handle keeps the focus after a move`,
      );
      const saidFact = (await page.locator('.cn-facts ~ [role=status]').first().textContent()) ?? '';
      check(new RegExp(`${factsBefore[0]}移到第 3 位`).test(saidFact), `${w}: the move names the row (${saidFact})`);
      const countBefore = await page.locator('.cn-fact').count();
      await page.locator('.cn-fact .ad-remove').nth(1).focus();
      await page.keyboard.press('Enter');
      await wait(300);
      check((await page.locator('.cn-fact').count()) === countBefore - 1, `${w}: × removes the row from the keyboard`);
      check(
        await page.evaluate("document.activeElement?.classList.contains('ad-remove') === true"),
        `${w}: the focus lands on the next row's × after a removal`,
      );
      await page.keyboard.press('Alt+ArrowUp');
      // leave nothing unsaved behind (the next step moves on to another tab and page)
      const discard = page.locator('.wb-savebar button', { hasText: '放弃本页修改' });
      if (await discard.isVisible()) {
        await discard.click();
        await wait(500);
      }
      // 声音: one Fish ID field and 语速
      await tab('声音').click();
      await wait(400);
      const voiceLabels = await page.$$eval('.wb-card-body label > span:first-child', (n: Element[]) =>
        n.filter((x) => x.getBoundingClientRect().width > 0).map((x) => x.textContent),
      );
      check(
        // the voice field is 「音色编号」.
        voiceLabels.includes('音色编号') && voiceLabels.includes('语速') && !voiceLabels.includes('音色档案 ID'),
        // the voice field is 「音色编号」.
        `${w}: 声音 has the one 音色编号 field and 语速 (${voiceLabels.join('|')})`,
      );
      const fishWidth = await page
        // the voice field is 「音色编号」.
        .locator('label:has(> span:text-is("音色编号")) input')
        .evaluate((n: HTMLElement) => Math.round(n.getBoundingClientRect().width));
      check(fishWidth < 560, `${w}: the Fish ID is a short field (${fishWidth}px)`);
      await shot('r2-voice');
    }

    // =================== D: 总览, one table ===================
    const today = await (await f.post('stats/players', { range: 7 })).json();
    await page.goto(`${f.origin}/?mode=provider-admin#/overview`);
    await page.reload();
    await page.locator('.ov-days .ot-row').first().waitFor({ timeout: 20_000 });
    await wait(1500);
    check(
      (await page.locator('#admin-overview [aria-label="按角色"], #admin-overview [aria-label="按模型"]').count()) ===
        0,
      `${w}: no separate 按角色 / 按模型 cards`,
    );
    // the 统计表 has no switch of its own; the page's 分组 switch (全部 / 按角色 / 按模型) drives it (按天 is 全部).
    const seg = (label: string) =>
      page.locator(`#admin-overview [aria-label="分组"] button:text-is("${label === '按天' ? '全部' : label}")`);
    const rowsOf = async (selector: string) =>
      (await page.$$eval(`${selector} .ot-row`, (n: Element[]) =>
        n.map((r) => [...r.querySelectorAll('.ot-cell')].map((c) => (c.firstChild?.textContent ?? '').trim())),
      )) as string[][];
    const days = await rowsOf('.ov-days');
    check(days.length === 8 && days.at(-1)![0] === '合计', `${w}: 按天 shows the days and 合计 (${days.length})`);
    await shot('overview-by-day');
    await seg('按角色').click();
    await wait(300);
    const chars = await rowsOf('.ov-by:not([hidden])');
    const wantChars = today.byCharacter as { name: string; published: number }[];
    check(
      chars.length === wantChars.length + 1,
      `${w}: 按角色 has a row per character and 合计 (${chars.length} / ${wantChars.length})`,
    );
    check(
      wantChars.every((c) => chars.some((r) => r[0] === c.name && Number(r[1]!.replace(/,/g, '')) === c.published)), // counts carry thousands separators, so the commas are removed before Number().
      `${w}: 按角色 shows each character's 成功 as the old card did`,
    );
    check(
      Number(chars.at(-1)![1]!.replace(/,/g, '')) === wantChars.reduce((n, c) => n + c.published, 0), // counts carry thousands separators, so the commas are removed before Number().
      `${w}: 按角色 合计 is the sum of the old card's values`,
    );
    await shot('overview-by-character');
    await seg('按模型').click();
    await wait(300);
    const models = await rowsOf('.ov-by:not([hidden])');
    const wantModels = today.byModel as { model: string; published: number }[];
    check(
      models.length === wantModels.length + 1,
      `${w}: 按模型 has a row per model and 合计 (${models.length} / ${wantModels.length})`,
    );
    check(
      Number(models.at(-1)![1]!.replace(/,/g, '')) === wantModels.reduce((n, m) => n + m.published, 0), // counts carry thousands separators, so the commas are removed before Number().
      `${w}: 按模型 合计 is the sum of the old card's values`,
    );
    await shot('overview-by-model');
    // sortable: a click on 成功 orders the rows, 合计 stays last
    await page.locator('.ov-by:not([hidden]) button.ot-sort[data-sort="published"]').click();
    await wait(200);
    const sorted = await rowsOf('.ov-by:not([hidden])');
    check(sorted.at(-1)![0] === '合计', `${w}: a sorted table keeps 合计 last`);
    const values = sorted.slice(0, -1).map((r) => Number(r[1]!.replace(/,/g, ''))); // counts carry thousands separators, so the commas are removed before Number().
    check(
      values.every((v, i) => i === 0 || values[i - 1]! <= v),
      `${w}: the 成功 column sorts`,
    );
    await seg('按天').click();
    await wait(300);
    check((await page.locator('.ov-days .ot-row').count()) === 8, `${w}: back to 按天`);
    await page.locator('.ov-days button.ot-sort[data-sort="signups"]').click();
    check(
      (await page.locator('.ov-days .ot-row').last().innerText()).includes('合计'),
      `${w}: 按天 sorted keeps 合计 last`,
    );

    // =================== 关系与故事, 共创收件箱, 管理员与权限: nothing scrolls sideways ===================
    for (const [hash, shotName] of [
      ['cast', 'cast'],
      ['cocreation', 'inbox'],
      ['members', 'members'],
    ] as const) {
      await page.goto(`${f.origin}/?mode=provider-admin#/${hash}`);
      await page.reload();
      await wait(2200);
      const over = await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');
      check((over as number) <= 0, `${w} ${hash}: sideways scroll ${over}px`);
      await shot(shotName);
    }
  }
} catch (error) {
  failure = error;
} finally {
  await f.close();
}
if (errors.length) problems.push(...errors);
if (failure) {
  console.error(failure);
  process.exitCode = 1;
}
if (problems.length) {
  console.error(problems.join('\n'));
  console.error(`${problems.length} problem(s)`);
  process.exitCode = 1;
} else if (!failure) console.log('check:web:admin-24b7b ok');

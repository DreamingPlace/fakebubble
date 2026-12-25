import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startConsoleFixture } from './console-fixture-24b6.ts';
import { quietWait, watchRequests } from './console-quiet.ts';
import { pickRehearsal, REHEARSAL_READY, rehearsalTopics, hasRehearsalTopic } from './rehearsal-picker-ui.ts';

/**
 * Checks in a REAL browser, on the synthetic site of console-fixture-24b6.ts with its OFFLINE provider (nothing leaves the machine).
 * At 1440×900 and 1280×800:
 *   - 系统 → 模型与价格: the owner sees 回复写法 with 旧 pressed; 新 asks one in-place confirmation; the save carries a request id and
 *     the value and nothing else; the pill and the pressed option move; a reload still says 新; 旧 comes back the same way;
 *   - 自然度新版 (实验): its heading and hover tip name the whole path (guard and prompt layout); off at first with its rule beside it; 开启 asks one in-place confirmation, sends {requestId, enabled}, says 未生效 on
 *     新写法 and 已生效 on 新+档案; a reload keeps it; another administrator who is not the owner sees it read-only;
 *   - 多轮预演: each model has its own 旧 / 新; DeepSeek·旧 next to DeepSeek·新 runs, aligned by turn; the 新 column carries no
 *     "answered every message" claim (—), and the live switch plays no part;
 *   - 温度列: a 新 column once more with its own draft temperature; the range is said beside the button, the added column is a
 *     chip that the total counts, and a click takes it away;
 *   - no id, email or nickname on the screen; no sideways scroll; no browser error; no relationship wording.
 *
 * usage: node scripts/check-web-writer-37a-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Page = any;
const SIZES = [
  [1440, 900],
  [1280, 800],
] as const;
const problems: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};
const errors: string[] = [];
const f = await startConsoleFixture({ provider: { draftMs: 250, reviewMs: 250 } });
try {
  const page: Page = await f.context.newPage();
  page.on('pageerror', (error: unknown) => errors.push(`pageerror ${String(error)}`));
  page.on('console', (m: { type: () => string; text: () => string }) => {
    if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  page.on('response', (r: { status: () => number; url: () => string }) => {
    if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`);
  });
  const bodies: { url: string; body: string }[] = [];
  page.on('request', (r: { method: () => string; url: () => string; postData: () => string | null }) => {
    if (r.method() === 'POST') bodies.push({ url: r.url(), body: r.postData() ?? '' });
  });
  watchRequests(page);
  const wait = (ms = 600) => quietWait(page, ms);
  const shot = async (name: string) => {
    if (!shots) return;
    await wait(300);
    await page.screenshot({ path: join(shots, `${name}.png`) });
  };
  // a saved draft for the role (a 预演 runs on the SAVED draft)
  const detail = await (await f.post('characters/wei-guagua/detail', {})).json();
  const profile = structuredClone(detail.published.profile);
  profile.template.version += 1;
  await f.post('characters/wei-guagua/save', { expectedRevision: detail.draft?.revision ?? null, profile });

  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    const at = `${width}`;

    // ---- 系统 → 模型与价格: the switch ----
    await page.goto(`${f.origin}/?mode=provider-admin#/models`);
    await page.reload();
    await page.locator('.models-writer').waitFor({ timeout: 20_000 });
    await wait(900);
    const card = page.locator('.models-writer');
    check(
      (await card.locator('[data-seg="v7"]').getAttribute('aria-pressed')) === 'true',
      `${at}: 旧 is pressed at first`,
    );
    check(/当前：旧写法/.test(await card.innerText()), `${at}: the pill says 当前：旧写法`);
    const cardText = await card.innerText();
    check(cardText.replace(/\s+/g, '').length <= 60, `${at}: the card is minimal (${cardText.length} characters)`);
    await shot(`writer-switch-current-${at}`);
    const savesBefore = bodies.filter((b) => /system\/writer-save/.test(b.url)).length;
    await card.locator('[data-seg="v8"]').click();
    await wait(500);
    await shot(`writer-switch-confirm-${at}`);
    check(
      bodies.filter((b) => /system\/writer-save/.test(b.url)).length === savesBefore,
      `${at}: choosing 新 sends nothing before the confirmation`,
    );
    await page.locator('.models-writer .models-confirm button', { hasText: /确认切换/ }).click();
    await page.waitForFunction(
      () => /当前：新/.test(document.querySelector('.models-writer')?.textContent ?? ''),
      null,
      {
        timeout: 15_000,
      },
    );
    const saved = bodies.filter((b) => /system\/writer-save/.test(b.url)).at(-1)!;
    const sent = JSON.parse(saved.body);
    check(
      Object.keys(sent).sort().join(',') === 'requestId,writer' &&
        sent.writer === 'v8' &&
        typeof sent.requestId === 'string',
      `${at}: the save is {requestId, writer} (${saved.body})`,
    );
    check(
      (await card.locator('[data-seg="v8"]').getAttribute('aria-pressed')) === 'true',
      `${at}: 新 is pressed after the save`,
    );
    await shot(`writer-switch-new-${at}`);
    await page.reload();
    await page.locator('.models-writer').waitFor({ timeout: 20_000 });
    await wait(700);
    check(/当前：新/.test(await page.locator('.models-writer').innerText()), `${at}: a reload still says 新`);

    // ---- 自然度新版 (实验): the second switch of the page, beside 回复写法 (the writer is 新 here, so it is not in force) ----
    const natural = page.locator('.models-natural');
    await natural.waitFor({ timeout: 20_000 });
    check(
      (await natural.locator('[data-seg="off"]').getAttribute('aria-pressed')) === 'true',
      `${at}: 自然度新版 is off at first`,
    );
    check(
      /仅「新\+档案」「新\+档案\+梗」时生效/.test(await natural.innerText()),
      `${at}: the rule is beside the switch`,
    );
    const naturalHead = await natural.locator('h3').evaluate((el: HTMLElement) => ({
      label: el.firstChild?.textContent,
      tip: el.querySelector('.ad-tip')?.textContent,
    }));
    check(
      naturalHead.label === '自然度新版 (实验) · 轻审核 + 新提示词布局' &&
        naturalHead.tip === '切换整条自然路径：更轻的审核，加上新的提示词布局。只影响此后发送的消息。',
      `${at}: the heading and its tip name the whole natural path (${JSON.stringify(naturalHead)})`,
    );
    await shot(`natural-switch-off-${at}`);
    const naturalSaves = () => bodies.filter((b) => /system\/natural-writer-save/.test(b.url));
    const naturalBefore = naturalSaves().length;
    await natural.locator('[data-seg="on"]').click();
    await wait(500);
    await shot(`natural-switch-confirm-${at}`);
    check(naturalSaves().length === naturalBefore, `${at}: choosing 开启 sends nothing before the confirmation`);
    await natural.locator('.models-confirm button', { hasText: /确认开启/ }).click();
    await page.waitForFunction(
      () => /未生效/.test(document.querySelector('.models-natural')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    const naturalSent = JSON.parse(naturalSaves().at(-1)!.body);
    check(
      Object.keys(naturalSent).sort().join(',') === 'enabled,requestId' &&
        naturalSent.enabled === true &&
        typeof naturalSent.requestId === 'string',
      `${at}: the save is {requestId, enabled} (${JSON.stringify(naturalSent)})`,
    );
    await shot(`natural-switch-on-${at}`);
    await page.reload();
    await natural.waitFor({ timeout: 20_000 });
    await wait(700);
    check(
      (await natural.locator('[data-seg="on"]').getAttribute('aria-pressed')) === 'true' &&
        /未生效/.test(await natural.innerText()),
      `${at}: a reload still says 开启, not in force on 新写法`,
    );
    // on 新+档案 it is in force (the writer card is the one that decides)
    await page.locator('.models-writer [data-seg="v8p"]').click();
    await page.locator('.models-writer .models-confirm button', { hasText: /确认切换/ }).click();
    await page.waitForFunction(
      () => /已生效/.test(document.querySelector('.models-natural')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    await shot(`natural-switch-in-force-${at}`);
    // the closing confirmation bar leaves first (it shrinks away), so the next one is the only one
    await page.locator('.models-writer .models-confirm .ic').waitFor({ state: 'detached', timeout: 5_000 });
    await page.locator('.models-writer [data-seg="v8"]').click();
    await page.locator('.models-writer .models-confirm button', { hasText: /确认切换/ }).click();
    await page.waitForFunction(
      () => /未生效/.test(document.querySelector('.models-natural')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    if (width === SIZES[0][0]) {
      // an administrator who is not the owner sees the state and cannot change it
      const grant = await (
        await f.post('members/issue', {
          requestId: crypto.randomUUID(),
          label: '只读管理员',
          memberId: null,
          permissions: ['system.read', 'models.manage'],
        })
      ).json();
      const reader = await f.browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height } });
      const login = await reader.request.post(`${f.API}/admin/login`, {
        data: { token: grant.token },
        headers: { origin: f.origin },
      });
      check(login.status() === 200, `the second administrator logs in (${login.status()})`);
      const readerPage: Page = await reader.newPage();
      readerPage.on('pageerror', (error: unknown) => errors.push(`reader pageerror ${String(error)}`));
      await readerPage.goto(`${f.origin}/?mode=provider-admin#/models`);
      await readerPage.reload();
      const readOnly = readerPage.locator('.models-natural');
      await readOnly.waitFor({ timeout: 20_000 });
      await quietWait(readerPage, 700);
      const text = await readOnly.innerText();
      check(/只读：只有主管理员可以切换/.test(text), `read-only: it says who can change it (${text})`);
      check(
        /未生效/.test(text) && /仅「新\+档案」「新\+档案\+梗」时生效/.test(text),
        `read-only: the state and the rule (${text})`,
      );
      for (const id of ['off', 'on'])
        check(await readOnly.locator(`[data-seg="${id}"]`).isDisabled(), `read-only: ${id} is locked`);
      check(
        (await readerPage.locator('.models-writer').count()) === 0 ||
          !(await readerPage.locator('.models-writer').isVisible()),
        'read-only: no 回复写法 card',
      );
      if (shots) await readerPage.screenshot({ path: join(shots, 'natural-switch-readonly.png') });
      await reader.close();
    }

    // ---- 多轮预演: 旧 next to 新 (the live switch says 新; the columns decide) ----
    await page.goto(`${f.origin}/?mode=provider-admin#/characters/wei-guagua`);
    await page.reload();
    await page.getByText('预演', { exact: true }).first().click();
    // from 1280 px 多轮预演 is the second half of the 预演 tab (no button, no drawer); below it is the drawer as before.
    if (width >= 1280) {
      // 多轮预演 picks its script with two menus (测试集 · 题目), not a rail of buttons.
      await page.locator(`.pw-split .pw-half-rehearsal  ${REHEARSAL_READY}`).first().waitFor({ timeout: 20_000 });
      await wait(1000);
    } else {
      await page.locator('[data-pw-rehearsal]').waitFor({ timeout: 20_000 });
      await wait(1000);
      await page.locator('[data-pw-rehearsal]').click();
    }
    // 多轮预演 picks its script with two menus (测试集 · 题目), not a rail of buttons.
    await page.locator(`${REHEARSAL_READY}`).first().waitFor({ timeout: 10_000 });
    await wait(700);
    await pickRehearsal(page, '日常闲聊');
    const groups = await page.locator('.rh-model').count();
    check(groups === 3, `${at}: one group per model (${groups})`);
    check(
      (await page.locator('.rh-toggle[data-model="deepseek"]').getAttribute('aria-pressed')) === 'true',
      `${at}: DeepSeek·旧 is on at first`,
    );
    const v8 = page.locator('.rh-toggle[data-model="deepseek-v8"]');
    if ((await v8.getAttribute('aria-pressed')) !== 'true') await v8.click();
    await wait(800);
    // A pressed toggle looks pressed even under the pointer (the hover must not repaint it as an unpressed one).
    // A column is a tick in a grid; what reads as pressed is its box (.rh-box).
    await page.locator('.rh-toggle[data-model="deepseek-v8"]').hover();
    const hovered = await page.evaluate(() => {
      const t = document.querySelector('.rh-toggle[data-model="deepseek-v8"]') as HTMLElement;
      const b = (t.querySelector('.rh-box') as HTMLElement | null) ?? t;
      return {
        pressed: t.getAttribute('aria-pressed'),
        bg: getComputedStyle(b).backgroundColor,
        border: getComputedStyle(b).borderColor,
      };
    });
    const idle = await page.evaluate(() => {
      const t = document.querySelector('.rh-toggle[data-model="xai-v8"]') as HTMLElement;
      const b = (t.querySelector('.rh-box') as HTMLElement | null) ?? t;
      return { pressed: t.getAttribute('aria-pressed'), bg: getComputedStyle(b).backgroundColor };
    });
    check(
      hovered.pressed === 'true' && hovered.bg !== idle.bg,
      `${at}: DeepSeek·新 reads as pressed (${JSON.stringify(hovered)} vs ${JSON.stringify(idle)})`,
    );
    await page.mouse.move(5, 5);
    await wait(400);
    await shot(`rehearsal-columns-${at}`);
    const send = page.locator('[data-pw-send="rehearsal"]');
    await send.waitFor();

    // ---- 温度列: DeepSeek·新 once more at its own draft temperature, then taken away again ----
    const temp = page.locator('.rh-temprow');
    const value = temp.locator('input[aria-label="温度"]'),
      add = temp.getByRole('button', { name: '加一列' }),
      why = temp.locator('[data-reason="temperature"]');
    await temp.locator('select').selectOption('deepseek-v8');
    check(await add.isDisabled(), `${at}: 加一列 is off with no value`);
    await value.fill('1.6');
    check(
      (await add.isDisabled()) && (await why.textContent()) === '0.5–1.5',
      `${at}: a value out of range says the range (${await why.textContent()})`,
    );
    await value.fill('1.1');
    check((await add.isEnabled()) && (await why.textContent()) === '', `${at}: 1.1 can be added`);
    // one line: the two fields and the button share a middle
    const middles = await temp
      .locator('.rh-tempbar select, .rh-tempbar input, .rh-tempbar button')
      .evaluateAll((items: HTMLElement[]) =>
        items.map((item) => Math.round(item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2)),
      );
    check(Math.max(...middles) - Math.min(...middles) <= 1, `${at}: the 温度列 controls line up (${middles})`);
    await add.click();
    const chip = temp.locator('[data-temp="deepseek-v8~1.1"]');
    await chip.waitFor();
    check((await chip.textContent()) === 'DeepSeek·新·温度 1.1 ×', `${at}: the chip names the column`);
    await page.waitForFunction(
      () => /48 次调用/.test(document.querySelector('[data-pw-send="rehearsal"]')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    await value.fill('1.1');
    check((await add.isDisabled()) && (await why.textContent()) === '已经加过', `${at}: the same column twice`);
    await value.fill('');
    await shot(`rehearsal-temperature-${at}`);
    await chip.click();
    await chip.waitFor({ state: 'detached', timeout: 5_000 });
    await page.waitForFunction(
      () => /32 次调用/.test(document.querySelector('[data-pw-send="rehearsal"]')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    const label = (await send.textContent()) as string;
    check(/32 次调用/.test(label) && /\$/.test(label), `${at}: the button names 32 calls and the total (${label})`);
    const runsBefore = await page.locator('.rh-run').count();
    await send.click();
    await send.click();
    await page.locator('.rh-grid').waitFor({ timeout: 15_000 });
    const started = bodies.filter((b) => /rehearsal\/start/.test(b.url)).at(-1)!;
    const startBody = JSON.parse(started.body);
    check(
      JSON.stringify(startBody.models) === JSON.stringify(['deepseek', 'deepseek-v8']),
      `${at}: the start carries both columns (${JSON.stringify(startBody.models)})`,
    );
    check(!('relationship' in startBody), `${at}: the request carries no relationship`);
    await page.waitForFunction(
      (n: number) =>
        document.querySelectorAll('.rh-run').length > n &&
        /完成/.test(document.querySelector('.rh-runhead .admin-badge')?.textContent ?? ''),
      runsBefore,
      { timeout: 90_000 },
    );
    const heads = await page.locator('.rh-head').allTextContents();
    check(heads.slice(1).join(',') === 'DeepSeek·旧,DeepSeek·新', `${at}: the columns are named (${heads})`);
    await shot(`rehearsal-run-${at}`);
    await page.locator('.seg-button', { hasText: '统计' }).click();
    await page.locator('.rh-counts').waitFor();
    await wait(700);
    const counts = await page
      .locator('.rh-counts tbody tr')
      .evaluateAll((trs: HTMLElement[]) => trs.map((tr) => tr.innerText.replace(/\s+/g, ' ')));
    check(/答全每条 8 \/ 8 —/.test(counts[0] ?? ''), `${at}: 旧 answers counted, 新 says — (${counts[0]})`);
    await shot(`rehearsal-counts-${at}`);

    // ---- what is on the screen ----
    const all = await page.evaluate(() => ({
      text: document.body.innerText,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    check(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(all.text), `${at}: an id is on the screen`);
    check(!/@|初识|亲近朋友|恋人/.test(all.text), `${at}: an email or relationship wording on the screen`);
    check(all.overflow <= 0, `${at}: sideways scroll of ${all.overflow}px`);
    await page.keyboard.press('Escape');
    await wait(400);

    // back to 旧 and 自然度新版 off for the next size, the same way
    await page.goto(`${f.origin}/?mode=provider-admin#/models`);
    await page.reload();
    await page.locator('.models-writer').waitFor({ timeout: 20_000 });
    await wait(700);
    await page.locator('.models-natural [data-seg="off"]').click();
    await page.locator('.models-natural .models-confirm button', { hasText: /确认关闭/ }).click();
    await page.waitForFunction(
      () => /关闭/.test(document.querySelector('.models-natural .models-pill')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    await page.locator('.models-writer [data-seg="v7"]').click();
    await page.locator('.models-writer .models-confirm button', { hasText: /确认切换/ }).click();
    await page.waitForFunction(
      () => /当前：旧写法/.test(document.querySelector('.models-writer')?.textContent ?? ''),
      null,
      {
        timeout: 15_000,
      },
    );
  }
  check(errors.length === 0, `browser errors: ${errors.join(' | ')}`);
} finally {
  await f.close();
}
assert.deepEqual(problems, [], problems.join('\n'));
console.log('part 37a browser checks passed');

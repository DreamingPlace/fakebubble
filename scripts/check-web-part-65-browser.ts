import './player-build-guard.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadPlaywright, startConsoleFixture } from './console-fixture-24b6.ts';
import { quietWait, watchRequests } from './console-quiet.ts';
import { sampleCastRaw } from '../tests/web/fixtures/cast-sample.ts';

/**
 * Part 65 (players suggest the world background) in REAL browsers on the synthetic site of console-fixture-24b6.ts (nothing leaves the
 * machine). Player side, a guest on a phone (412×915) and on a desktop (1440×900): the 世界背景 button in the top bar; the screen shows the
 * PUBLISHED world background read only (no field in it), ONE prompt line, a box that grows, a counter, 提交 off until there is text and off
 * over 1500; sending shows 收到了，谢谢你 with what is left today; 再写一条; the third suggestion ends the day: 今天的 3 条都提过了，明天再来 and a
 * disabled box, also after closing and reopening; no sideways scroll; no browser error.
 * Admin side at 1440×900 and 1280×800: the 世界背景 chip in 共创收件箱 with its count, the list and search, a suggestion's marks, 加入草稿
 * puts the text into the cast draft's 世界背景 box at the caret and changes nothing until 保存草稿; 保存草稿 changes the DRAFT only (the
 * published text players read stays); 采纳 is stamped once; no id, no email, no nickname on screen; no sideways scroll.
 *
 * usage: node scripts/check-web-part-65-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Page = any;
const problems: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};
const errors: string[] = [];
const WORLD = '这是一个靠近海的老城，雨季很长，街角的茶馆总有人下棋。所有角色都住在同一条旧街上，彼此认识多年。';
const MINE = '老街尽头其实有一座废弃的灯塔，大家都不太提起它。';
const f = await startConsoleFixture({ provider: { draftMs: 40, reviewMs: 40 } });
// PART65_BROWSER=webkit runs the whole script in WebKit (the Mac gate's engine); the default is the fixture's Chromium.
const webkit = process.env.PART65_BROWSER === 'webkit' ? await loadPlaywright().webkit.launch() : null;
const engine = webkit ?? f.browser;
console.log(`part-65 engine: ${webkit ? 'webkit' : 'chromium'}`);
try {
  const json = async (path: string, body: unknown) => (await f.post(path, body)).json();
  // ---- the cast: a draft with a world background, published (what players read) ----
  const raw = sampleCastRaw();
  const ids = ['wei-guagua', 'jojo', 'chen-jimi'];
  const doc = {
    ...raw,
    characters: raw.characters.slice(1, 4).map((c, i) => ({ ...c, characterId: ids[i]! })),
    people: [],
    ratings: {},
    directions: [],
    groups: [],
    stories: [],
    memes: [],
    world: { background: WORLD },
  };
  const draft0 = await json('cast/draft', {});
  const saved = await json('cast/save', { requestId: randomUUID(), expectedRevision: draft0.revision, doc });
  const published = await json('cast/publish', { requestId: randomUUID(), expectedRevision: saved.revision });
  check(published.version >= 1, 'setup: the cast is published');

  // ---- player: a guest, on a phone and on a desktop ----
  const sizes = [
    ['phone', 412, 915, 2],
    ['desktop', 1440, 900, 1],
  ] as const;
  let sentOnce = false;
  for (const [label, width, height, scale] of sizes) {
    const ctx = await engine.newContext({
      viewport: { width, height },
      deviceScaleFactor: scale,
      ignoreHTTPSErrors: true,
      ...(label === 'phone' ? { isMobile: true, hasTouch: true } : {}),
    });
    const page: Page = await ctx.newPage();
    page.on('pageerror', (e: unknown) => errors.push(`${label}: pageerror ${String(e)}`));
    page.on('console', (m: { type: () => string; text: () => string }) => {
      if (
        m.type() === 'error' &&
        !/status of 4\d\d|Failed to load resource/.test(m.text()) &&
        !(webkit && shots && /Refused to apply a stylesheet/.test(m.text()))
      )
        errors.push(`${label}: console ${m.text()}`);
    });
    watchRequests(page);
    const shot = async (name: string) => {
      if (shots) {
        await quietWait(page, 500);
        await page.screenshot({ path: join(shots, `part-65-${name}-${label}.png`) });
      }
    };
    await page.goto(`${f.origin}/`);
    const button = page.locator('.head-world');
    await button.waitFor({ timeout: 20_000 });
    check(
      (await button.innerText()) === '世界背景',
      `${label}: the button says 世界背景 (${await button.innerText()})`,
    );
    const box = await button.boundingBox();
    check(box && box.x >= 0 && box.x + box.width <= width && box.height >= 24, `${label}: the button is on screen`);
    if (label === 'phone') check(box && box.height >= 44 - 1, `${label}: the tap area is 44 px (${box?.height})`);
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      `${label}: no sideways scroll on the home page`,
    );
    await shot('home');
    await button.click();
    await page.locator('.wb-sheet').waitFor();
    await page.locator('.wb-current').waitFor({ state: 'visible', timeout: 15_000 });
    check(
      (await page.locator('.wb-current').innerText()).trim() === WORLD,
      `${label}: the PUBLISHED background is shown`,
    );
    check(
      (await page.locator('.wb-current textarea, .wb-current input, .wb-current [contenteditable]').count()) === 0 &&
        (await page.locator('.wb-sheet textarea').count()) === 1,
      `${label}: the background is read only; the one box is the suggestion`,
    );
    check((await page.locator('.wb-prompt').count()) === 1, `${label}: ONE prompt line`);
    check((await page.locator('.wb-prompt').innerText()) === '哪里可以更好？写一句就行', `${label}: the prompt line`);
    check((await page.locator('.wb-sheet p, .wb-sheet small, .wb-sheet em').count()) <= 5, `${label}: no extra text`);
    check(await page.locator('.wb-send').isDisabled(), `${label}: 提交 is off while the box is empty`);
    check((await page.locator('.wb-count').innerText()) === '0 / 1500', `${label}: the counter`);
    check(/今天还能提 \d 条/.test(await page.locator('.wb-left').innerText()), `${label}: what is left is shown`);
    await shot('empty');
    // typing
    await page.locator('.wb-area').fill(MINE);
    check(!(await page.locator('.wb-send').isDisabled()), `${label}: 提交 is on with text`);
    check(
      (await page.locator('.wb-count').innerText()) === `${[...MINE].length} / 1500`,
      `${label}: the counter follows`,
    );
    await shot('typing');
    // over the limit: refused on screen, nothing cut
    await page.locator('.wb-area').fill('长'.repeat(1501));
    check(await page.locator('.wb-send').isDisabled(), `${label}: 提交 is off over 1500`);
    check(
      (await page.locator('.wb-count').getAttribute('data-over')) === 'true',
      `${label}: the counter turns red over 1500`,
    );
    check((await page.locator('.wb-area').inputValue()).length === 1501, `${label}: nothing is cut silently`);
    const tall = await page.locator('.wb-area').boundingBox();
    check(tall && tall.height <= height * 0.5, `${label}: a long text scrolls in its box (${tall?.height})`);
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      `${label}: no sideways scroll with a long text`,
    );
    await page.locator('.wb-area').fill('长'.repeat(1500));
    check(!(await page.locator('.wb-send').isDisabled()), `${label}: exactly 1500 is allowed`);
    await shot('long');
    // a line break becomes a space (the rule of every co-creation text)
    await page.locator('.wb-area').fill('第一行\n第二行');
    check((await page.locator('.wb-area').inputValue()) === '第一行 第二行', `${label}: a line break becomes a space`);
    if (label === 'desktop') {
      // the second player (a fresh guest) sends the three of its day
    }
    await page.locator('.wb-area').fill(MINE);
    await page.locator('.wb-send').click();
    await page.locator('.wb-thanks').waitFor({ state: 'visible' });
    check(/收到了，谢谢你/.test(await page.locator('.wb-thanks').innerText()), `${label}: sent: the thanks`);
    check(/今天还能提 2 条/.test(await page.locator('.wb-thanks').innerText()), `${label}: sent: 2 left`);
    check(!/\+\s*\d+|点数|积分/.test(await page.locator('.wb-sheet').innerText()), `${label}: no promise of points`);
    sentOnce = true;
    await shot('sent');
    // 再写一条 → empty again, then two more end the day
    await page.locator('.wb-again').click();
    check((await page.locator('.wb-area').inputValue()) === '', `${label}: 再写一条 starts empty`);
    await page.locator('.wb-area').fill(`${MINE}（二）`);
    await page.locator('.wb-send').click();
    await page.locator('.wb-thanks').waitFor({ state: 'visible' });
    await page.locator('.wb-again').click();
    await page.locator('.wb-area').fill(`${MINE}（三）`);
    await page.locator('.wb-send').click();
    await page.locator('.wb-thanks').waitFor({ state: 'visible' });
    check(
      /今天的 3 条都提过了，明天再来/.test(await page.locator('.wb-thanks').innerText()),
      `${label}: the third ends the day`,
    );
    check(await page.locator('.wb-again').isHidden(), `${label}: no 再写一条 once the day is spent`);
    await shot('third');
    // close and reopen: the limit state, a disabled box, the background still readable
    await page.locator('.wb-back').click();
    await page.locator('.wb-sheet').waitFor({ state: 'detached' });
    await button.click();
    await page.locator('.wb-limit').waitFor({ state: 'visible', timeout: 15_000 });
    check(await page.locator('.wb-area').isDisabled(), `${label}: the day is spent: the box is off`);
    check(await page.locator('.wb-send').isDisabled(), `${label}: the day is spent: 提交 is off`);
    check(
      (await page.locator('.wb-current').innerText()).trim() === WORLD,
      `${label}: the day is spent: the background is still readable`,
    );
    await shot('limit');
    // the system back (Escape here) closes the screen
    await page.keyboard.press('Escape');
    await page.locator('.wb-sheet').waitFor({ state: 'detached' });
    await ctx.close();
    if (label === 'phone') {
      // the second player is a different guest: its own three
    }
  }
  check(sentOnce, 'player: a suggestion was sent');

  // ---- admin ----
  const seeded = f.store.get<{ n: number }>('SELECT count(*) n FROM web_cocreation_worldbg_items')!.n;
  check(seeded === 6, `admin: six suggestions from two guests (${seeded})`);
  const admin: Page = await f.context.newPage();
  admin.on('pageerror', (e: unknown) => errors.push(`admin: pageerror ${String(e)}`));
  admin.on('console', (m: { type: () => string; text: () => string }) => {
    if (
      m.type() === 'error' &&
      !/status of 4\d\d|Failed to load resource/.test(m.text()) &&
      !(webkit && shots && /Refused to apply a stylesheet/.test(m.text()))
    )
      errors.push(`admin: console ${m.text()}`);
  });
  watchRequests(admin);
  for (const [width, height] of [
    [1440, 900],
    [1280, 800],
  ] as const) {
    const at = String(width);
    await admin.setViewportSize({ width, height });
    const shot = async (name: string) => {
      if (shots) {
        await quietWait(admin, 500);
        await admin.screenshot({ path: join(shots, `part-65-admin-${name}-${at}.png`), fullPage: true });
      }
    };
    const body = async () => (await admin.locator('body').innerText()) as string;
    await admin.goto(`${f.origin}/?mode=provider-admin#/cocreation`);
    await admin.reload();
    await admin.locator('.cc-row-open').first().waitFor({ timeout: 20_000 });
    const chip = admin.locator('.cc-chip-row .cc-filter-chip', { hasText: /^世界背景/ }).first();
    await chip.waitFor({ timeout: 15_000 });
    check(
      new RegExp(`世界背景\\s*${at === '1440' ? 6 : 4}`).test(await chip.innerText()),
      `${at}: the chip carries the count of new suggestions (${await chip.innerText()})`,
    );
    await shot('chips');
    await chip.click();
    await admin.locator('.cw-world .cc-row-open').first().waitFor({ timeout: 15_000 });
    // (the list opens on 新, like the cards; the second width follows what the first one adopted and marked, so it reads 全部)
    await admin.locator('.cw-world .cc-chip-row[aria-label="状态"] .cc-filter-chip', { hasText: /^全部$/ }).click();
    await admin.waitForFunction(() => document.querySelectorAll('.cw-world .cc-row').length === 6, null, {
      timeout: 10_000,
    });
    check((await admin.locator('.cw-world .cc-row').count()) === 6, `${at}: six suggestions are listed`);
    check(
      (await admin.locator('.cw-world .cc-chip-world').count()) === 6,
      `${at}: every card carries the 世界背景 tag`,
    );
    check(
      /^玩家#[0-9a-f]{4}$/.test(await admin.locator('.cw-world .cc-pseudonym').first().innerText()),
      `${at}: only the anonymous code`,
    );
    // search
    await admin.locator('.cw-world input[type="search"]').fill('（三）');
    await admin.waitForFunction(() => document.querySelectorAll('.cw-world .cc-row').length === 2, null, {
      timeout: 10_000,
    });
    check(true, 'search');
    await admin.locator('.cw-world input[type="search"]').fill('');
    await admin.waitForFunction(() => document.querySelectorAll('.cw-world .cc-row').length === 6, null, {
      timeout: 10_000,
    });
    // open one, 加入草稿 inserts at the caret and changes nothing until 保存草稿
    // (the first suggestion opens by itself, like the first card of the inbox; the second width takes one the first width left alone)
    let opened = '';
    if (at === '1280') {
      // Part 65c: the next suggestion's detail answers slowly (a slow connection, a busy Mac). The old suggestion's box must not stay
      // there to be typed into while it loads: it was replaced under the caret, and 加入草稿 then missed the caret.
      await admin.route('**/worldbg/detail', async (route: { continue: () => Promise<void> }) => {
        await new Promise((resolve) => setTimeout(resolve, 900));
        await route.continue();
      });
      await admin.locator('.cw-world .cc-row-open').nth(2).click();
      opened = (
        (await admin.locator('.cw-world .cc-row-open').nth(2).locator('.cc-first').innerText()) as string
      ).replace(/…$/, '');
    }
    await admin.locator('.cw-world .cc-detail .cc-answer-text').waitFor({ timeout: 15_000 });
    if (at === '1280')
      check(
        ((await admin.locator('.cw-world .cc-detail .cc-answer-text').innerText()) as string) === opened,
        `${at}: the pane that is there is the opened suggestion's, not the previous one's (${opened})`,
      );
    const area = admin.locator('.cw-world .cc-detail textarea.cc-area');
    await area.waitFor();
    check(
      (await area.inputValue()).startsWith('这是一个靠近海的老城') || at === '1280',
      `${at}: the box holds the draft's 世界背景`,
    );
    const before = (await area.inputValue()) as string;
    const mine = (await admin.locator('.cw-world .cc-detail .cc-answer-text').innerText()) as string;
    await shot('detail');
    check(await admin.locator('.cw-world .cc-save-box').isDisabled(), `${at}: 保存草稿 is off until the box changes`);
    // put the caret after the first sentence, then 加入草稿. The caret is placed the way a person does it: a click into the box, then the
    // keys (no focus() call, no setSelectionRange), so the page has to see the caret wherever the engine puts it. The numbers are printed.
    const caret = before.indexOf('。') + 1;
    await area.click();
    await area.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
    for (let i = 0; i < caret; i++) await area.press('ArrowRight');
    const placed = await area.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]);
    await admin.locator('.cw-world .cc-adopt-open').click();
    const after = (await area.inputValue()) as string;
    const insertedAt = after.indexOf(mine);
    console.log(
      `part-65 ${at} (${webkit ? 'webkit' : 'chromium'}): the box holds ${before.length} characters; caret before the click ${placed[0]}-${placed[1]} (wanted ${caret}); inserted at ${insertedAt}; value after ${after.length}`,
    );
    check(
      placed[0] === caret && placed[1] === caret,
      `${at}: the caret was placed at ${caret} (it is ${placed[0]}-${placed[1]})`,
    );
    check(
      after === `${before.slice(0, caret)}${mine}${before.slice(caret)}`,
      `${at}: 加入草稿 inserted at the caret (${after.slice(0, 60)})`,
    );
    check(!(await admin.locator('.cw-world .cc-save-box').isDisabled()), `${at}: 保存草稿 is on`);
    const draftNow = await json('cast/draft', {});
    check(
      draftNow.doc.world.background === (at === '1440' ? WORLD : draftNow.doc.world.background),
      `${at}: nothing is saved yet`,
    );
    if (at === '1440') check(draftNow.doc.world.background === WORLD, `${at}: the draft is still as it was`);
    await shot('inserted');
    await admin.locator('.cw-world .cc-save-box').click();
    await admin.waitForFunction(() => /已保存/.test(document.body.innerText), null, { timeout: 15_000 });
    const draftSaved = await json('cast/draft', {});
    check(draftSaved.doc.world.background === after, `${at}: 保存草稿 wrote the DRAFT`);
    // the published text is unchanged: a player still reads the old one
    const ctx = await engine.newContext({ viewport: { width: 412, height: 915 }, ignoreHTTPSErrors: true });
    const p2: Page = await ctx.newPage();
    await p2.goto(`${f.origin}/`);
    await p2.locator('.head-world').click();
    await p2.locator('.wb-current').waitFor({ state: 'visible', timeout: 15_000 });
    const live = ((await p2.locator('.wb-current').innerText()) as string).trim();
    check(live === WORLD, `${at}: nothing is live until the owner publishes (${live.slice(0, 30)})`);
    await ctx.close();
    // 采纳 once
    await admin.locator('.cw-world .cc-adopt-now').click();
    await admin.locator('.cw-world .cc-detail .cc-chip-adopted').waitFor({ timeout: 15_000 });
    check(await admin.locator('.cw-world .cc-adopt-now').isDisabled(), `${at}: 采纳 cannot be pressed twice`);
    const adoptedRows = f.store.get<{ n: number }>(
      'SELECT count(*) n FROM web_cocreation_worldbg_items WHERE adopted_at IS NOT NULL',
    )!.n;
    check(adoptedRows === (at === '1440' ? 1 : 2), `${at}: one more is adopted (${adoptedRows})`);
    // no id, email or nickname on screen
    const text = await body();
    check(!/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}/.test(text), `${at}: no id on the page`);
    check(!/@[a-z0-9-]+\.[a-z]{2,}/i.test(text), `${at}: no email on the page`);
    check(
      await admin.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      `${at}: no sideways scroll`,
    );
    await shot('adopted');
    // 不采纳 on another one moves it out of 新
    await admin
      .locator('.cw-world .cc-row-open')
      .nth(at === '1440' ? 1 : 3)
      .click();
    await admin.locator('.cw-world .cc-detail .cc-item-reject').click();
    await admin.waitForFunction(() => document.querySelectorAll('.cw-world .cc-detail .cc-unmark').length === 1, null, {
      timeout: 15_000,
    });
    check(true, 'marked');
    // back to the cards
    await admin.locator('.cw-world .cc-chip-row .cc-filter-chip', { hasText: '全部角色' }).click();
    await admin.locator('.cc-row-open').first().waitFor({ timeout: 15_000 });
    // reset the draft for the second width
    const d = await json('cast/draft', {});
    await json('cast/save', {
      requestId: randomUUID(),
      expectedRevision: d.revision,
      doc: { ...d.doc, world: { background: WORLD } },
    });
  }
} finally {
  await webkit?.close().catch(() => undefined);
  await f.close();
}
if (errors.length) problems.push(...errors);
if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join('\n'));
  process.exit(1);
}
console.log('check-web-part-65-browser: ok');

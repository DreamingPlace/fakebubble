import './player-build-guard.ts';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadPlaywright, startConsoleFixture } from './console-fixture-24b6.ts';
import { quietWait, watchRequests } from './console-quiet.ts';

/**
 * Checks in a REAL browser, on the synthetic site of console-fixture-24b6.ts (nothing leaves the machine).
 *
 *   PLAYER  Android (412×915 @3.5, real touch taps), iOS WebKit (when this machine has it) and desktop 1440 (mouse), each in day and night:
 *           the deck order (the relation card first, five themes, 「一天」); the ring: a swipe past the last card reaches the first and
 *           back, each card is in the accessibility tree once and only the front one is read, the dots, the arrows and a tap at the side
 *           turn it, and under reduced motion a turn is the chat cards' short slide; the 一天 card (six parts, needs one, hands over one text answer
 *           per written part, none with a wording); the relation card shown directly (no separate dice card, no chip row, no explanation line,
 *           no 🎲 at the start of any text); the partner picked by tapping the name and by 🎲; ＋ adds to the sentence, ✕ removes; two people →
 *           ratings, three → the group story.
 *   ADMIN   共创收件箱 shows the 一天 answer with its parts labelled; one part is adopted into 一天的安排 of the 草稿 (the 正式版本 is
 *           untouched); 说话档案 shows and edits 一天的安排 (a part over its cap cannot be saved).
 *   STEPS   (Chromium, on the same server) the sheet opened from 瓜瓜 at 390 (touch) and 1440 (mouse): five themes in order, each showing
 *           ONE enabled wording of the character's pool (a plain default where the pool is empty), ↻ picks again, a written theme records
 *           the question it answered; then the relation card, whose first step is the first card of the deck: the selected pair is read
 *           from its sentence, the ratings are 瓜瓜 对 X and X 对 瓜瓜, ＋ adds members, 瓜瓜 can never be removed. The pair flow (rate,
 *           reason, story, send) and the group flow (story, send) are clicked through completely at 390 and 1440, and EVERY step asserts
 *           its layout: no vertical text, the stars and every control inside the card, the card as wide as the board, the fonts of the
 *           page, no sideways scroll, 上一步 / 下一步 answering mouse, touch and keyboard (Enter and Space). The layout of the rating and
 *           group screens is also asserted at 768 and 1280. Under reduced motion no step animates.
 *   POOL    共创收件箱 → 「题目」 at 1440: the pool in console order, an added wording, 生成 (estimate, the second click pays, drafts land
 *           switched OFF), the inbox shows the theme AND the exact wording of the player's note.
 *
 * usage: node scripts/check-web-cocreation-47-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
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
const f = await startConsoleFixture({});
const pw = loadPlaywright();
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const REPLY_TEXT = { situation: '你说今天好累，什么都不想做', line: '那就别动，我来' };
const DAY_TEXT = { morning: '一睁眼先去喂猫，再慢慢煮咖啡', whole: '休息日就窝在阳台晒太阳' };

type Run = { name: string; browser: unknown; device: Record<string, unknown>; touch: boolean };
let webkit: { close: () => Promise<void> } | null = null;
try {
  webkit = await pw.webkit.launch();
} catch (error) {
  console.log(`webkit unavailable on this machine, iOS is not run here: ${String(error).split('\n')[0]}`);
}
const runs: Run[] = [
  {
    name: 'android',
    browser: f.browser,
    touch: true,
    device: {
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 3.5,
      isMobile: true,
      hasTouch: true,
      userAgent: ANDROID_UA,
    },
  },
  ...(webkit ? [{ name: 'ios', browser: webkit, touch: true, device: pw.devices['iPhone 15'] } as Run] : []),
  {
    name: 'desktop',
    browser: f.browser,
    touch: false,
    device: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  },
];

/** Brings a card to the front with its dot: only the front card can be used. */
async function toFront(page: Page, id: string): Promise<void> {
  await page.locator(`.cc-dots [data-dot="${id}"]`).click();
  await page.locator(`.cc-card[data-card="${id}"][data-place="front"]`).waitFor({ timeout: 3000 });
}

/** The deck as a ring, the way this device turns it: a finger, or the mouse, its wheel and the keyboard. Ends on the first card. */
async function ring(page: Page, run: Run, tag: string, order: string[]): Promise<void> {
  const front = (): Promise<string> => page.locator('.cc-card[data-place="front"]').getAttribute('data-card');
  const { width } = page.viewportSize() as { width: number };
  /** The turn is over: no card is moving any more. */
  const settled = () =>
    page
      .locator('.cc-deck')
      .evaluate((deck: Element) =>
        Promise.allSettled(deck.getAnimations({ subtree: true }).map((animation) => animation.finished)),
      );
  /** One swipe over the front card; by = 1 pulls the next card in from the right. */
  const swipe = async (by: number) => {
    const card = await page.locator('.cc-card[data-place="front"]').boundingBox();
    // the lower edge of a card is clear of the relation card's own buttons
    const y = card.y + card.height - 14;
    const from = width / 2 + by * 60;
    const to = width / 2 - by * 90;
    const path = Array.from({ length: 8 }, (_, i) => from + ((to - from) * (i + 1)) / 8);
    if (!run.touch) {
      await page.mouse.move(from, y);
      await page.mouse.down();
      for (const x of path) await page.mouse.move(x, y);
      await page.mouse.up();
    } else if (run.name === 'ios') {
      // WebKit has no way to send a real touch move: the pointer events of one, on what is under the finger
      await page.evaluate(
        ([xs, yy]: [number[], number]) => {
          const target = document.elementFromPoint(xs[0]!, yy)!;
          xs.forEach((clientX, i) => {
            for (const type of i === 0
              ? ['pointerdown']
              : i === xs.length - 1
                ? ['pointermove', 'pointerup']
                : ['pointermove'])
              target.dispatchEvent(
                new PointerEvent(type, {
                  pointerId: 7,
                  pointerType: 'touch',
                  isPrimary: true,
                  clientX,
                  clientY: yy,
                  bubbles: true,
                }),
              );
          });
        },
        [[from, ...path], y],
      );
    } else {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from, y }] });
      for (const x of path) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await cdp.detach();
    }
    await settled();
  };
  const at = async (id: string, how: string) => {
    const now = await front();
    check(now === id, `${tag}: ${how} reaches ${id} (${now})`);
    const cards = page.locator('.cc-deck').getByRole('article');
    const read: string[] = await cards.evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-card')));
    check(read.join() === id, `${tag}: ${how}: the accessibility tree has the front card, once (${read})`);
    const box = await page.locator('.cc-card[data-place="front"]').boundingBox();
    check(Math.abs(box.x + box.width / 2 - width / 2) < 2, `${tag}: ${how}: ${id} stands in the middle`);
    check((await page.locator('.cc-editor:not([hidden])').count()) === 0, `${tag}: ${how}: a swipe is not a tap`);
  };
  const last = order.at(-1)!;
  await at(order[0]!, 'opening the sheet');
  for (const id of [...order.slice(1), order[0]!]) {
    await swipe(1);
    await at(id, 'a swipe forward');
  }
  for (const id of [last, order.at(-2)!]) {
    await swipe(-1);
    await at(id, 'a swipe back');
  }
  const ids: string[] = await page
    .locator('.cc-card')
    .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-card')));
  check(ids.join() === order.join(), `${tag}: turning adds no copy of a card (${ids})`);
  check(
    (await page.locator('.cc-dots').getByRole('button').count()) === order.length &&
      (await page.locator('.cc-dots').getByRole('button', { name: '瓜瓜的一天都会干什么？' }).count()) === 1,
    `${tag}: every card has a dot with its question as the name`,
  );

  // a press on the card that shows at the side: a phone turns to it, a mouse's room also opens it
  const y = await page.locator('.cc-deck').evaluate((el: Element) => {
    const r = el.getBoundingClientRect();
    return r.top + r.height / 2;
  });
  if (run.touch) await page.touchscreen.tap(width - 8, y);
  else await page.mouse.click(width / 2 + 300, y);
  await settled();
  check((await front()) === last, `${tag}: a press at the side turns to that card (${await front()})`);
  check(
    (await page.locator('.cc-editor:not([hidden])').count()) === (run.touch ? 0 : 1),
    `${tag}: a press at the side ${run.touch ? 'only turns' : 'also opens the card'}`,
  );
  if (!run.touch) {
    await page.locator(`[data-card="${last}"] .cc-face`).click();
    await page.mouse.move(width / 2, y);
    await page.mouse.wheel(120, 0);
    await settled();
    check((await front()) === order[0], `${tag}: a sideways wheel goes over the end (${await front()})`);
    await page.locator('.cc-deck').focus();
    await page.keyboard.press('ArrowLeft');
    await settled();
    await at(last, '←');
    await page.keyboard.press('ArrowRight');
    await settled();
    await at(order[0]!, '→');
  }

  // reduced motion: the same short slide as the chat cards, and it still goes round
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const slides = (selector: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((el: Element) => {
        const { transitionProperty, transitionDuration, transitionTimingFunction, animationName } =
          getComputedStyle(el);
        return JSON.stringify([transitionProperty, transitionDuration, transitionTimingFunction, animationName]);
      });
  const [chat, mine] = [await slides('.page-shell .card-slot:not(.is-chat)'), await slides('.cc-card')];
  check(chat === mine && mine.includes('0.18s'), `${tag}: reduced motion as the chat cards (${mine}, theirs ${chat})`);
  await toFront(page, last);
  await settled();
  await swipe(1);
  await at(order[0]!, 'a swipe forward under reduced motion');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
}

type LayoutReport = { issues: string[]; card: { width: number; left: number; right: number } | null };
/** The layout of the relationship screen as it is right now, measured in the page. */
async function layout(page: Page, at: string, vw: number): Promise<void> {
  const report: LayoutReport = await page.evaluate((viewport: number) => {
    const issues: string[] = [];
    const screen = document.querySelector('.cc-rel') as HTMLElement | null;
    if (!screen) return { issues: ['the relationship screen is not on the page'], card: null };
    const sheetFont = getComputedStyle(document.querySelector('.cc-sheet')!).fontFamily;
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    const cards = [...screen.querySelectorAll('.cc-rel-card')].filter(visible) as HTMLElement[];
    // 1. no vertical text, no collapsed text: every element that carries three or more characters is horizontal and wider than a letter or two.
    for (const el of screen.querySelectorAll('*')) {
      if (!visible(el)) continue;
      const own = [...el.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent ?? '')
        .join('')
        .trim();
      if ([...own].length < 3) continue;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      if (style.writingMode !== 'horizontal-tb') issues.push(`vertical writing mode on ${el.className || el.tagName}`);
      if (rect.width < parseFloat(style.fontSize) * 2.4)
        issues.push(`${el.className || el.tagName} collapsed to ${Math.round(rect.width)}px (text runs down)`);
    }
    // 2. the stars, the zero and every control sit INSIDE their card.
    for (const el of screen.querySelectorAll(
      '.cc-star, .cc-zero, .cc-rel-area, .cc-rel-chip, .cc-rel-again, .cc-rel-plus',
    )) {
      if (!visible(el)) continue;
      const host = (el.closest('.cc-rel-card') as HTMLElement | null)?.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      if (!host) issues.push(`${el.className} is outside every card`);
      else if (r.left < host.left - 1 || r.right > host.right + 1 || r.top < host.top - 1 || r.bottom > host.bottom + 1)
        issues.push(`${el.className} leaves its card`);
    }
    // 3. the card is as wide as the board: a full column on a phone, a real column on a wide screen.
    const main = cards.at(-1);
    const width = main ? main.getBoundingClientRect().width : 0;
    const wanted = viewport < 900 ? Math.min(viewport, 560) - 36 - 2 : 380;
    if (!main) issues.push('no card on the screen');
    else if (width < wanted) issues.push(`the card is ${Math.round(width)}px wide, expected at least ${wanted}`);
    // 4. the fonts of the page: every control and box of the screen uses the sheet's own family, never the browser's default.
    for (const el of screen.querySelectorAll('button, textarea, .cc-rel-prompt, .cc-rel-chip, .cc-rate-who'))
      if (visible(el) && getComputedStyle(el).fontFamily !== sheetFont)
        issues.push(`${el.className || el.tagName} uses another font than the page`);
    // 5. no sideways scroll, and nothing wider than the viewport.
    if (document.documentElement.scrollWidth > viewport) issues.push('the page scrolls sideways');
    if (screen.scrollWidth > screen.clientWidth + 1) issues.push('the screen scrolls sideways');
    // 6. the footer buttons are on top where they are drawn (nothing covers them) and big enough to press.
    for (const el of screen.querySelectorAll('.cc-rel-back, .cc-rel-next')) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, Math.min(r.top + r.height / 2, innerHeight - 1));
      if (r.top < innerHeight && hit && !el.contains(hit))
        issues.push(`${el.className} is covered by ${hit.className || hit.tagName}`);
      if (r.height < 44) issues.push(`${el.className} is only ${Math.round(r.height)}px tall`);
    }
    const r = main?.getBoundingClientRect();
    return { issues, card: r ? { width: r.width, left: r.left, right: r.right } : null };
  }, vw);
  for (const issue of report.issues) problems.push(`${at}: ${issue}`);
}

/** Every step of the sheet's flows at 390 (touch) and 1440 (mouse), with the layout of each step; seeds the pool wordingPool() looks at. */
async function everyStep() {
  // ---- the pool: wei-guagua has wordings (one switched off), jojo has none ----
  let seeded = 0;
  const add = (characterId: string, themeId: string, text: string, enabled: boolean) =>
    f.post('cocreation/wordings/add', { characterId, themeId, text, enabled, requestId: `seed-${++seeded}` });
  await add('wei-guagua', 'theme-know', '{name}给你的第一印象是什么？', true);
  await add('wei-guagua', 'theme-know', '用三个词形容{name}', true);
  await add('wei-guagua', 'theme-know', '这一条是关着的{name}', false);
  await add('wei-guagua', 'theme-habit', '{name}睡前一定会做什么？', true);
  const enabledKnow = ['瓜瓜给你的第一印象是什么？', '用三个词形容瓜瓜'];

  for (const [width, height, tag] of [
    [390, 844, 'm'],
    [1440, 900, 'd'],
  ] as const) {
    const touch = width < 600;
    const ctx = await f.browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
      deviceScaleFactor: 2,
      hasTouch: touch,
      isMobile: touch,
    });
    const page: Page = await ctx.newPage();
    page.on('pageerror', (e: unknown) => errors.push(`${tag}: pageerror ${String(e)}`));
    page.on('console', (m: { type: () => string; text: () => string }) => {
      if (m.type() === 'error' && !/status of 4\d\d|Failed to load resource/.test(m.text()))
        errors.push(`${tag}: console ${m.text()}`);
    });
    // The home card is chosen by the first random number; the dice and ↻ read the one the script sets.
    await page.addInitScript(() => {
      (window as unknown as { __rnd: number }).__rnd = 0;
      Math.random = () => (window as unknown as { __rnd: number }).__rnd;
    });
    watchRequests(page);
    const wait = (ms = 500) => quietWait(page, ms);
    const shot = async (name: string) => {
      if (!shots) return;
      await wait(450);
      await page.screenshot({ path: join(shots, `cocreation-47-steps-${name}-${width}.png`) });
    };
    /** Presses a control the way a person at this width would: a tap on a phone, a click with the mouse. */
    const press = async (selector: string) => {
      const target = page.locator(selector).first();
      await target.waitFor({ state: 'visible', timeout: 5000 });
      if (touch) await target.tap();
      else await target.click();
    };
    const setRandom = (n: number) =>
      page.evaluate((v: number) => ((window as unknown as { __rnd: number }).__rnd = v), n);

    await page.goto(`${f.origin}/?mode=provider`);
    const card = page.locator('.card-slot.is-active');
    await card.waitFor({ timeout: 20_000 });
    await card.click({ force: true });
    await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
    await wait(900);
    await card.locator('.chat-head [aria-haspopup]').first().click();
    await page.locator('.chat-menu-item', { hasText: '一起共创' }).click();
    await page.locator('.cc-sheet').waitFor();
    await wait(800);

    // ---- the deck: five themes in order, one question each ----
    const titles = await page
      .locator('.cc-deck .cc-card[data-card^="theme-"]')
      .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-card')));
    check(
      JSON.stringify(titles) ===
        JSON.stringify(['theme-know', 'theme-experience', 'theme-habit', 'theme-reply', 'theme-recent']),
      `${tag}: five themes in order (${titles})`,
    );
    check(
      (await page.locator('.cc-deck .cc-card').count()) === 7,
      `${tag}: five themes, 一天 and the relationship card`,
    );
    // (the cards furthest from the front are not painted, so their text is read from the DOM)
    const prompt = (id: string): Promise<string> => page.locator(`[data-card="${id}"] .cc-prompt`).textContent();
    const know = await prompt('theme-know');
    check(enabledKnow.includes(know), `${tag}: the first theme shows an ENABLED wording, got “${know}”`);
    check(
      !(await page.locator('.cc-deck').textContent()).includes('这一条是关着的'),
      `${tag}: a switched-off wording is never shown`,
    );
    check((await prompt('theme-habit')) === '瓜瓜睡前一定会做什么？', `${tag}: a pool of one shows that wording`);
    check((await prompt('theme-experience')) === '瓜瓜经历过哪些事？', `${tag}: an empty pool shows the plain default`);
    check((await prompt('theme-reply')) === '瓜瓜会怎么回？', `${tag}: the fixed question of 他会怎么回`);
    check((await prompt('theme-recent')) === '瓜瓜最近在忙什么？', `${tag}: plain default 近况`);
    for (const old of ['生气时', '怎么安慰人', '被夸时', '小秘密', '怪癖', '随便写点什么'])
      check(!(await page.locator('.cc-sheet').textContent()).includes(old), `${tag}: the old card “${old}” is gone`);
    await shot('1-deck');
    // ↻ shows the other wording of a pool
    await setRandom(0.99);
    await press('.cc-shuffle');
    await wait(500);
    const swapped = await prompt('theme-know');
    check(
      enabledKnow.includes(swapped) && swapped !== know,
      `${tag}: ↻ picked another wording (“${know}” → “${swapped}”)`,
    );
    // a written theme keeps the question it answers, and travels with it
    await toFront(page, 'theme-know');
    await press('[data-card="theme-know"] .cc-face');
    await page.locator('[data-card="theme-know"] textarea').fill('很会逗人，嘴硬心软');
    await page.locator('[data-card="theme-know"] .cc-done').click();
    await wait(400);
    await shot('2-theme-written');
    await setRandom(0);
    await press('.cc-shuffle');
    await wait(400);
    check((await prompt('theme-know')) === swapped, `${tag}: a written theme keeps its question over ↻`);
    // 「他会怎么回」: two labelled boxes inside the card, and it counts only with both
    await toFront(page, 'theme-reply');
    await press('[data-card="theme-reply"] .cc-face');
    const reply = page.locator('[data-card="theme-reply"]');
    await reply.locator('textarea').first().waitFor({ state: 'visible', timeout: 4000 });
    await wait(450);
    const replyLabels = (await reply.locator('.cc-day-label').allInnerTexts()).map((l: string) =>
      l.replace(/[✓\s]/g, ''),
    );
    check(
      JSON.stringify(replyLabels) === JSON.stringify(['情境', '瓜瓜回']),
      `${tag}: 他会怎么回 boxes (${replyLabels})`,
    );
    check(
      await reply.evaluate((card: Element) => {
        const host = card.getBoundingClientRect();
        return [...card.querySelectorAll('textarea, .cc-actions button')].every((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.left >= host.left - 1 && r.right <= host.right + 1;
        });
      }),
      `${tag}: every control of 他会怎么回 stays inside the card`,
    );
    await shot('1b-reply-open');
    await reply.locator('textarea[data-part="situation"]').fill(REPLY_TEXT.situation);
    check(
      (await page.locator('.cc-progress').innerText()).trim() === '1 / 6',
      `${tag}: a situation alone does not count`,
    );
    await reply.locator('textarea[data-part="line"]').fill(REPLY_TEXT.line);
    check((await page.locator('.cc-progress').innerText()).trim() === '2 / 6', `${tag}: with both boxes it counts`);
    await shot('1c-reply-written');
    await reply.locator('.cc-done').click();
    if (touch) {
      // hand the theme note over (the inbox below shows its theme and the exact question), then open a new sheet
      const handed: unknown[] = [];
      page.on('request', (r: { url: () => string; method: () => string; postData: () => string | null }) => {
        if (r.url().endsWith('/cocreation/submit') && r.method() === 'POST')
          handed.push(JSON.parse(r.postData() ?? 'null'));
      });
      await press('.cc-send');
      await page.locator('.cc-thanks:not([hidden])').waitFor({ timeout: 5000 });
      await shot('2b-thanks');
      const answers = (handed[0] as { answers: unknown[] } | undefined)?.answers;
      check(
        JSON.stringify(answers) ===
          JSON.stringify([
            { cardId: 'theme-know', text: '很会逗人，嘴硬心软', wording: swapped },
            { cardId: 'theme-reply', player: REPLY_TEXT.situation, replies: [REPLY_TEXT.line] },
          ]),
        `${tag}: the notes record the theme and the exact question shown, a reply as a dialogue (${JSON.stringify(answers)})`,
      );
      await page.locator('.cc-sheet').waitFor({ state: 'detached', timeout: 8000 });
      await wait(500);
      await card.locator('.chat-head [aria-haspopup]').first().click();
      await page.locator('.chat-menu-item', { hasText: '一起共创' }).click();
      await page.locator('.cc-sheet').waitFor();
      await wait(700);
    }

    // ---- the relationship card: 瓜瓜 + one OTHER character ----
    await toFront(page, 'relation');
    await setRandom(0);
    await page.locator('.cc-rel-sentence').waitFor({ timeout: 5000 });
    await wait(500);
    type Member = { id: string | null; anchor: boolean; x: boolean };
    const chips = async (): Promise<Member[]> =>
      page.locator('.cc-rel-me, .cc-rel-slot').evaluateAll((els: Element[]) =>
        els.map((e) => ({
          id: e.classList.contains('cc-rel-me') ? 'wei-guagua' : e.getAttribute('data-member'),
          anchor: e.classList.contains('cc-rel-me'),
          x: !!e.parentElement?.querySelector('.cc-rel-x'),
        })),
      );
    let members: Member[] = await chips();
    check(members.length === 2, `${tag}: the card starts as a pair (${members.length})`);
    check(
      members.some((m) => m.id === 'wei-guagua' && m.anchor && !m.x),
      `${tag}: 瓜瓜 is a member and has no ✕`,
    );
    check(members.filter((m) => m.id !== 'wei-guagua').length === 1, `${tag}: exactly one OTHER character`);
    await shot('3-choose');
    // ＋ lists the others and adds the chosen one to the sentence; 瓜瓜 stays
    await press('.cc-rel-plus');
    await page.locator('.cc-rel-list:not([hidden])').waitFor({ timeout: 3000 });
    await wait(300);
    const menu = await page.locator('.cc-rel-list').boundingBox();
    check(menu && menu.x >= 0 && menu.x + menu.width <= width + 1, `${tag}: the ＋ list stays inside the screen`);
    await shot('4-choose-menu');
    await press('.cc-rel-list .cc-rel-option:not(.is-taken):not(.is-mine) >> nth=0');
    await wait(300);
    members = await chips();
    check(
      members.length === 3 && members.some((m) => m.id === 'wei-guagua'),
      `${tag}: ＋ adds a third member, 瓜瓜 stays`,
    );
    // back to a pair: remove the others until two remain (the anchor has no ✕)
    for (let guard = 0; guard < 8 && (await page.locator('.cc-rel-x').count()) > 0; guard++) {
      await page.locator('.cc-rel-x').first().click();
      await wait(250);
    }
    members = await chips();
    check(
      members.length === 2 && members.some((m) => m.id === 'wei-guagua'),
      `${tag}: removing the others never removes 瓜瓜`,
    );
    const other = members.find((m) => m.id !== 'wei-guagua')!.id!;
    const otherName = (await page.locator(`.cc-rel-slot[data-member="${other}"] .cc-rel-slot-name`).innerText()).trim();

    // ---- THE PAIR FLOW, clicked through ----
    // the card → rate with 下一步 (mouse / tap)
    await press('.cc-rel-card-next');
    await page.locator('.cc-rel[data-step="rate"]').waitFor({ timeout: 5000 });
    await wait(500);
    const groups = await page
      .locator('.cc-rate')
      .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('aria-label')));
    check(
      JSON.stringify(groups) === JSON.stringify([`瓜瓜对${otherName}`, `${otherName}对瓜瓜`]),
      `${tag}: A 对 X and X 对 A (${groups})`,
    );
    check(await page.locator('.cc-rel-next').isDisabled(), `${tag}: 下一步 waits for both ratings`);
    await layout(page, `${tag}/rate-empty`, width);
    await shot('5-rate');
    await press('.cc-rate >> nth=0 >> [data-stars="4"]');
    await press('.cc-rate >> nth=1 >> [data-stars="2"]');
    await wait(400);
    check((await page.locator('.cc-rate >> nth=0 >> .cc-star.is-on').count()) === 4, `${tag}: four stars are lit`);
    await layout(page, `${tag}/rate-rated`, width);
    await shot('6-rate-rated');
    // 上一步 / 下一步 answer the keyboard too (Enter and Space), here and in every step
    await page.locator('.cc-rel-back').focus();
    await page.keyboard.press('Enter');
    await page.locator('.cc-rel-sentence').waitFor({ state: 'visible', timeout: 3000 });
    await page.locator('.cc-rel-card-next').focus();
    await page.keyboard.press('Space');
    await page.locator('.cc-rel[data-step="rate"]').waitFor({ timeout: 3000 });
    check(
      (await page.locator('.cc-rate >> nth=0 >> .cc-star.is-on').count()) === 4,
      `${tag}: the stars are still there after back and forth`,
    );
    await press('.cc-rel-next');
    await page.locator('.cc-rel[data-step="reason"]').waitFor({ timeout: 5000 });
    await wait(450);
    await layout(page, `${tag}/reason`, width);
    await shot('7-reason');
    check(await page.locator('.cc-rel-next').isDisabled(), `${tag}: 下一步 waits for the reason`);
    await page.locator('.cc-rel-area').fill('一个爱闹一个嫌吵，但谁也离不开谁');
    await press('.cc-rel-next');
    await page.locator('.cc-rel[data-step="story"]').waitFor({ timeout: 5000 });
    await wait(450);
    await layout(page, `${tag}/story`, width);
    check((await page.locator('.cc-rel-next').innerText()).trim() === '发送', `${tag}: the last step sends`);
    await page.locator('.cc-rel-area').fill('小学同桌三年，一起躲过同一把伞。');
    await shot('8-story');
    // 上一步 by mouse/touch goes back to the reason and keeps the text
    await press('.cc-rel-back');
    await page.locator('.cc-rel[data-step="reason"]').waitFor({ timeout: 3000 });
    check((await page.locator('.cc-rel-area').inputValue()).includes('谁也离不开谁'), `${tag}: the reason is kept`);
    await press('.cc-rel-next');
    await page.locator('.cc-rel[data-step="story"]').waitFor({ timeout: 3000 });
    const sent: unknown[] = [];
    page.on('request', (r: { url: () => string; method: () => string; postData: () => string | null }) => {
      if (r.url().endsWith('/cocreation/relation') && r.method() === 'POST')
        sent.push(JSON.parse(r.postData() ?? 'null'));
    });
    await press('.cc-rel-next');
    await page.locator('.cc-thanks:not([hidden])').waitFor({ timeout: 5000 });
    await shot('9-thanks');
    const body = sent[0] as
      | { characterIds: string[]; ratings: { from: string; to: string; stars: number }[]; reason: string }
      | undefined;
    check(
      !!body && body.characterIds.includes('wei-guagua') && body.characterIds.length === 2,
      `${tag}: the pair went out with 瓜瓜`,
    );
    check(
      !!body &&
        body.ratings.length === 2 &&
        body.ratings[0]!.from === 'wei-guagua' &&
        body.ratings[1]!.to === 'wei-guagua',
      `${tag}: ratings are 瓜瓜 对 X and X 对 瓜瓜`,
    );
    check(!!body && body.ratings[0]!.stars === 4 && body.ratings[1]!.stars === 2, `${tag}: the stars that were given`);
    await page
      .locator('.cc-sheet')
      .waitFor({ state: 'detached', timeout: 8000 })
      .catch(() => check(false, `${tag}: the sheet closes after the thanks`));

    // ---- THE GROUP FLOW (another sheet: three members, the story only) ----
    await wait(600);
    await card.locator('.chat-head [aria-haspopup]').first().click();
    await page.locator('.chat-menu-item', { hasText: '一起共创' }).click();
    await page.locator('.cc-sheet').waitFor();
    await wait(600);
    await toFront(page, 'relation');
    await setRandom(0);
    await press('.cc-rel-plus');
    await press('.cc-rel-list .cc-rel-option:not(.is-taken):not(.is-mine) >> nth=0');
    await wait(450);
    check((await page.locator('.cc-rel-slot').count()) === 2, `${tag}: a group of three`);
    await press('.cc-rel-card-next');
    // with three members the screen IS the group flow: the people and the story on one screen
    await page.locator('.cc-rel[data-mode="group"]').waitFor({ timeout: 3000 });
    await wait(450); // the screen finishes its own slide-in before its width is measured
    await layout(page, `${tag}/group-choose`, width);
    await shot('10-group-choose');
    const mode = await page.locator('.cc-rel').getAttribute('data-mode');
    check(mode === 'group', `${tag}: three members are the group flow (${mode})`);
    check((await page.locator('.cc-star').count()) === 0, `${tag}: a group has no stars`);
    await layout(page, `${tag}/group`, width);
    await shot('11-group');
    // a group is ONE screen: the story and 发送 (no 上一步); 发送 answers the keyboard
    check(!(await page.locator('.cc-rel-back').isVisible()), `${tag}: a group has no 上一步`);
    check(await page.locator('.cc-rel-next').isDisabled(), `${tag}: 发送 waits for the story`);
    await page.locator('.cc-rel-area').fill('三个人一起在天台吃过泡面。');
    const groupSent: unknown[] = [];
    page.on('request', (r: { url: () => string; method: () => string; postData: () => string | null }) => {
      if (r.url().endsWith('/cocreation/relation') && r.method() === 'POST')
        groupSent.push(JSON.parse(r.postData() ?? 'null'));
    });
    await page.locator('.cc-rel-next').focus();
    await page.keyboard.press('Enter');
    await page.locator('.cc-thanks:not([hidden])').waitFor({ timeout: 5000 });
    const g = groupSent[0] as { characterIds: string[]; ratings: unknown; reason: unknown } | undefined;
    check(
      !!g &&
        g.characterIds.length === 3 &&
        g.characterIds.includes('wei-guagua') &&
        g.ratings === null &&
        g.reason === null,
      `${tag}: the group went out with 瓜瓜, no ratings, no reason`,
    );
    await shot('12-group-thanks');

    // ---- the rating and group layout at the other widths (768 and 1280 are asserted once, from the desktop context) ----
    if (!touch) {
      for (const [w, h] of [
        [768, 1000],
        [1280, 800],
      ] as const) {
        await wait(600);
        await page.setViewportSize({ width: w, height: h });
        // a fresh sheet: reopen it (the last one closed itself) and go to the rating step
        await wait(2200);
        if ((await page.locator('.cc-sheet').count()) === 0) {
          await card.locator('.chat-head [aria-haspopup]').first().click();
          await page.locator('.chat-menu-item', { hasText: '一起共创' }).click();
          await page.locator('.cc-sheet').waitFor();
        }
        await toFront(page, 'relation');
        await wait(400);
        // the draft of the card is kept while the page is open (the old dice reset it): back to a pair before the ratings
        while ((await page.locator('.cc-rel-x').count()) > 0) await page.locator('.cc-rel-x').first().click();
        await press('.cc-rel-card-next');
        await page.locator('.cc-rel[data-step="rate"]').waitFor({ timeout: 3000 });
        await wait(450);
        await layout(page, `${w}/rate`, w);
        await shot2(page, shots, `13-rate`, w);
        await press('.cc-rate >> nth=0 >> [data-stars="5"]');
        await press('.cc-rate >> nth=1 >> [data-stars="3"]');
        await press('.cc-rel-next');
        await page.locator('.cc-rel[data-step="reason"]').waitFor({ timeout: 3000 });
        await wait(400);
        await layout(page, `${w}/reason`, w);
        await press('.cc-rel-back');
        await page.locator('.cc-rel[data-step="rate"]').waitFor({ timeout: 3000 });
        await press('.cc-rel-back');
        await page.locator('.cc-rel-sentence').waitFor({ state: 'visible', timeout: 3000 });
        await press('.cc-rel-plus');
        await press('.cc-rel-list .cc-rel-option:not(.is-taken):not(.is-mine) >> nth=0');
        await press('.cc-rel-card-next');
        await page.locator('.cc-rel[data-mode="group"]').waitFor({ timeout: 3000 });
        await wait(450);
        await layout(page, `${w}/group`, w);
        await shot2(page, shots, `14-group`, w);
        await press('.cc-close');
        await wait(300);
        await press('.cc-close');
        await wait(500);
      }
      await page.setViewportSize({ width, height });
    }

    // ---- reduced motion: nothing animates on the steps ----
    if (!touch) {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      if ((await page.locator('.cc-sheet').count()) === 0) {
        await card.locator('.chat-head [aria-haspopup]').first().click();
        await page.locator('.chat-menu-item', { hasText: '一起共创' }).click();
        await page.locator('.cc-sheet').waitFor();
      }
      await wait(500);
      await toFront(page, 'relation');
      while ((await page.locator('.cc-rel-x').count()) > 0) await page.locator('.cc-rel-x').first().click();
      await press('.cc-rel-card-next');
      await page.locator('.cc-rel[data-step="rate"]').waitFor({ timeout: 3000 });
      const moving: string[] = await page.evaluate(() =>
        [...document.querySelectorAll('.cc-rel, .cc-rel *, .cc-sheet')]
          .filter((el) => {
            const s = getComputedStyle(el);
            // the skin's blanket rule cuts every duration to 0.01 ms under reduced motion
            return (
              Math.max(
                ...s.animationDuration.split(',').map(parseFloat),
                ...s.transitionDuration.split(',').map(parseFloat),
              ) > 0.001
            );
          })
          .map((el) => `${el.className || el.tagName}`),
      );
      check(
        moving.length === 0,
        `${tag}: under reduced motion ${moving.length} elements still animate or transition (${[...new Set(moving)].slice(0, 8).join(', ')})`,
      );
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
    await ctx.close();
  }
}

/** 共创收件箱 → 「题目」: the pool everyStep() seeded and the note it handed over. */
async function wordingPool() {
  // ---- ADMIN: 共创收件箱 → 「题目」 ----
  const admin: Page = await f.context.newPage();
  admin.on('pageerror', (e: unknown) => errors.push(`admin pageerror ${String(e)}`));
  admin.on('console', (m: { type: () => string; text: () => string }) => {
    if (m.type() === 'error' && !/status of 4\d\d|Failed to load resource/.test(m.text()))
      errors.push(`admin console: ${m.text()}`);
  });
  watchRequests(admin);
  await admin.setViewportSize({ width: 1440, height: 900 });
  await admin.goto(`${f.origin}/?mode=provider-admin#/cocreation`);
  await admin.reload();
  await admin.locator('.cc-row-open').first().waitFor({ timeout: 20_000 });
  await quietWait(admin, 900);
  // the note the player just handed over shows its theme AND the question
  const noteRow = admin.locator('.cc-row-open', { hasText: '很会逗人' }).first();
  await noteRow.waitFor({ timeout: 10_000 });
  // the list may still be settling: open the note again if its detail has not appeared
  for (let attempt = 0; attempt < 3 && !(await admin.locator('.cc-card-prompt').count()); attempt++) {
    await noteRow.click();
    await admin
      .locator('.cc-card-prompt')
      .first()
      .waitFor({ timeout: 4000 })
      .catch(() => undefined);
  }
  await quietWait(admin, 600);
  const prompts: string[] = await admin.locator('.cc-card-prompt').allInnerTexts();
  check(
    prompts.some((t) => /^认识这个人 · (瓜瓜给你的第一印象是什么？|用三个词形容瓜瓜)$/.test(t.trim())),
    `admin: the inbox shows the theme AND the exact wording (${prompts})`,
  );
  if (shots) await admin.screenshot({ path: join(shots, 'cocreation-47-pool-inbox-1440.png'), fullPage: true });
  await admin.locator('#admin-cocreation [data-seg="wordings"]').click();
  await admin.locator('.cw-character').first().waitFor({ timeout: 8000 });
  await quietWait(admin, 900);
  const order: string[] = await admin
    .locator('.cw-character')
    .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-character') ?? ''));
  const homeOrder: string[] = (await (await f.post('characters/home-order', {})).json()).order;
  check(
    JSON.stringify(order) === JSON.stringify(homeOrder.filter((id) => order.includes(id))),
    `admin: characters in the console order (${order})`,
  );
  const guagua = admin.locator('.cw-character[data-character="wei-guagua"]');
  await guagua
    .locator('summary')
    .click()
    .catch(() => undefined);
  if (!(await guagua.getAttribute('open'))) await guagua.locator('summary').click();
  await quietWait(admin, 500);
  check(
    (await guagua.locator('[data-theme="theme-know"] .cw-row').count()) === 3,
    'admin: the three wordings of the first theme',
  );
  check(
    (await guagua.locator('[data-theme="theme-know"] [data-enabled="false"]').count()) === 1,
    'admin: one is switched off',
  );
  if (shots) await admin.screenshot({ path: join(shots, 'cocreation-47-pool-wordings-1440.png'), fullPage: true });
  // add, edit, switch, delete
  const theme = guagua.locator('[data-theme="theme-recent"]');
  await theme.locator('.cw-new').fill('{name}总爱说的那句');
  await theme.locator('.cw-add').click();
  await theme.locator('.cw-row').first().waitFor({ timeout: 4000 });
  const row = theme.locator('.cw-row').first();
  await row.locator('.cw-text').fill('{name}最爱说的那一句');
  await row.locator('.cw-text').press('Enter');
  await quietWait(admin, 500);
  check((await row.locator('.cw-text').inputValue()) === '{name}最爱说的那一句', 'admin: edited');
  await row.locator('.cw-switch').click();
  await quietWait(admin, 400);
  check((await row.getAttribute('data-enabled')) === 'false', 'admin: switched off');
  await row.locator('.cw-del').click();
  await quietWait(admin, 400);
  check((await theme.locator('.cw-row').count()) === 0, 'admin: deleted');
  // 生成: the estimate is on the button, the second click pays, the drafts land switched off
  const gen = admin.locator('[data-pw-send="wordings-wei-guagua"]');
  await gen.waitFor({ timeout: 8000 });
  await quietWait(admin, 700);
  check(
    /生成 · 1 次付费调用 · 约 \$/.test(await gen.innerText()),
    `admin: the estimate is on the button (${await gen.innerText()})`,
  );
  await gen.click();
  check(/确认付费/.test(await gen.innerText()), 'admin: the first click asks');
  check(
    (await guagua.locator('[data-source="generated"]').count()) === 0,
    'admin: nothing is generated before the second click',
  );
  await gen.click();
  await guagua.locator('[data-source="generated"]').first().waitFor({ timeout: 10_000 });
  await quietWait(admin, 600);
  const generated = await guagua.locator('[data-source="generated"]').count();
  check(generated === 32, `admin: 8 drafts for each of the four themes with a pool (${generated})`);
  check(
    (await guagua.locator('[data-source="generated"][data-enabled="true"]').count()) === 0,
    'admin: the drafts land switched OFF',
  );
  if (shots) await admin.screenshot({ path: join(shots, 'cocreation-47-pool-generated-1440.png'), fullPage: true });
  // nothing reaches players until switched on
  const asPlayer = async (characterId: string) => {
    const c = await f.browser.newContext({ ignoreHTTPSErrors: true });
    const p: Page = await c.newPage();
    await p.goto(`${f.origin}/?mode=provider`);
    await p.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
    const result = await p.evaluate(async (id: string) => {
      const boot = await (await fetch('/api/web/provider/bootstrap', { credentials: 'include' })).json();
      const r = await fetch('/api/web/provider/cocreation/wordings', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', 'x-csrf-token': boot.csrf },
        body: JSON.stringify({ characterId: id }),
      });
      return r.json();
    }, characterId);
    await c.close();
    return result as { themes: Record<string, string[]> };
  };
  const live = await asPlayer('wei-guagua');
  check(
    live.themes['theme-experience']!.length === 0 && live.themes['theme-recent']!.length === 0,
    'admin: generated drafts are not visible to players until switched on',
  );
  await guagua.locator('[data-theme="theme-experience"] .cw-switch').first().click();
  await quietWait(admin, 500);
  const after = await asPlayer('wei-guagua');
  check(after.themes['theme-experience']!.length === 1, 'admin: a wording switched on reaches players');
  await importAndClear(admin, asPlayer);
  await admin.close();
}

/** 题目, the owner's tools: 批量导入 from a file (previewed per character), then 全部下线 and 清空题目 of one character. */
async function importAndClear(
  admin: Page,
  asPlayer: (characterId: string) => Promise<{ themes: Record<string, string[]> }>,
) {
  const block = (id: string) => admin.locator(`.cw-character[data-character="${id}"]`);
  const rowsOf = (id: string) => block(id).locator('.cw-row').count();
  const before = { guagua: await rowsOf('wei-guagua'), jojo: await rowsOf('jojo') };
  const opener = admin.locator('.cw-import-open');
  await opener.click();
  const panel = admin.locator('.cw-import');
  await panel.locator('textarea').waitFor({ timeout: 4000 });
  check((await opener.getAttribute('aria-expanded')) === 'true', 'import: the panel opens in the page');
  const [check1, go] = [panel.locator('.admin-secondary'), panel.locator('.admin-primary')];
  check((await check1.isDisabled()) && (await go.isDisabled()), 'import: nothing to preview or import yet');
  const content = JSON.stringify({
    'wei-guagua': { 他的近况: ['{name}这周在忙什么？', '她这周在忙什么？'] },
    jojo: { 他的近况: ['{name}这周去了哪里？', '{name}最近在听什么歌？'] },
    没有这个人: { 他的近况: ['{name}是谁？'] },
  });
  await panel
    .locator('input[type="file"]')
    .setInputFiles({ name: 'wordings.json', mimeType: 'application/json', buffer: Buffer.from(content) });
  await admin.waitForFunction(
    () => (document.querySelector('.cw-import textarea') as HTMLTextAreaElement | null)?.value.startsWith('{') === true,
  );
  await check1.click();
  await panel.locator('.cw-import-counts').waitFor({ timeout: 8000 });
  await quietWait(admin, 400);
  const counts: string[] = await panel.locator('.cw-import-counts tbody tr').allInnerTexts();
  check(
    counts.length === 2 && counts.some((row) => /\t2\t0$/.test(row)) && counts.some((row) => /\t1\t1$/.test(row)),
    `import: the preview counts per character (${JSON.stringify(counts)})`,
  );
  const reasons: string[] = await panel.locator('.cw-import-problems tbody td:last-child').allInnerTexts();
  check(
    JSON.stringify(reasons.sort()) === JSON.stringify(['找不到这个角色', '没有 {name}'].sort()),
    `import: every refused wording has its reason (${reasons})`,
  );
  const overflow = await admin.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check(overflow <= 0, `import: no sideways scroll (${overflow})`);
  await opener.scrollIntoViewIfNeeded();
  if (shots) await admin.screenshot({ path: join(shots, 'cocreation-47-pool-import-1440.png') });
  await panel.locator('[data-seg="on"]').click();
  check((await go.innerText()) === '导入 3 条', `import: the button says how many (${await go.innerText()})`);
  await go.click();
  await panel.waitFor({ state: 'hidden', timeout: 8000 });
  await quietWait(admin, 600);
  check(
    (await rowsOf('jojo')) === before.jojo + 2 && (await rowsOf('wei-guagua')) === before.guagua + 1,
    'import: the wordings are in the pool',
  );
  check((await asPlayer('jojo')).themes['theme-recent']!.length === 2, 'import: switched on, they reach players');

  const guagua = block('wei-guagua');
  check((await guagua.getAttribute('open')) !== null, 'import: the character that was open stays open');
  await guagua.locator('.cw-all-off').click();
  await admin.waitForFunction(
    () =>
      document.querySelectorAll('.cw-character[data-character="wei-guagua"] .cw-row[data-enabled="true"]').length === 0,
    null,
    { timeout: 8000 },
  );
  check(
    Object.values((await asPlayer('wei-guagua')).themes).every((list) => list.length === 0),
    'clear: 全部下线 takes every wording of the character from players',
  );
  check((await asPlayer('jojo')).themes['theme-recent']!.length === 2, 'clear: the other characters keep theirs');
  const zone = guagua.locator('.dz');
  await zone.locator('.dz-open').click();
  await zone.locator('.dz-card').first().waitFor({ timeout: 4000 });
  const hold = zone.locator('.dz-go');
  check(await hold.isDisabled(), 'clear: off until the name is typed');
  const name = ((await zone.locator('.dz-field > span').innerText()).match(/^输入 (.+) 确认$/) ?? [])[1] ?? '';
  await zone.locator('.dz-type').fill(name);
  await quietWait(admin, 400);
  await hold.scrollIntoViewIfNeeded();
  if (shots) await admin.screenshot({ path: join(shots, 'cocreation-47-pool-clear-1440.png') });
  await hold.click();
  await quietWait(admin, 300);
  check((await rowsOf('wei-guagua')) > 0, 'clear: a click is not a hold');
  await hold.hover();
  await admin.mouse.down();
  await admin.waitForFunction(
    () => document.querySelectorAll('.cw-character[data-character="wei-guagua"] .cw-row').length === 0,
    null,
    { timeout: 8000 },
  );
  await admin.mouse.up();
  check((await rowsOf('jojo')) === before.jojo + 2, 'clear: only that character');
  check(!(await guagua.locator('.dz').isVisible()), 'clear: nothing left to clear');
}

async function shot2(page: Page, dir: string | null, name: string, width: number) {
  if (!dir) return;
  await quietWait(page, 450);
  await page.screenshot({ path: join(dir, `cocreation-47-steps-${name}-${width}.png`) });
}

try {
  let handedBy = '';
  for (const run of runs) {
    for (const scheme of ['light', 'dark'] as const) {
      const tag = `${run.name}/${scheme}`;
      // biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
      const ctx = await (run.browser as any).newContext({
        ...run.device,
        ignoreHTTPSErrors: true,
        colorScheme: scheme,
      });
      const page: Page = await ctx.newPage();
      page.on('pageerror', (e: unknown) => errors.push(`${tag}: pageerror ${String(e)}`));
      page.on('console', (m: { type: () => string; text: () => string }) => {
        if (m.type() === 'error' && !/status of 4\d\d|Failed to load resource/.test(m.text()))
          errors.push(`${tag}: console ${m.text()}`);
      });
      // The partner of the card comes from the random number the script sets.
      await page.addInitScript(() => {
        (window as unknown as { __rnd: number }).__rnd = 0;
        Math.random = () => (window as unknown as { __rnd: number }).__rnd;
      });
      watchRequests(page);
      const wait = (ms = 500) => quietWait(page, ms);
      const shot = async (name: string) => {
        if (!shots) return;
        await wait(450);
        await page.screenshot({ path: join(shots, `cocreation-47-${run.name}-${scheme}-${name}.png`) });
      };
      /** A tap on a phone, a click with the mouse. */
      const press = async (selector: string) => {
        const target = page.locator(selector).first();
        await target.scrollIntoViewIfNeeded();
        await target.waitFor({ state: 'visible', timeout: 5000 });
        if (run.touch) await target.tap();
        else await target.click();
      };
      const setRandom = (n: number) =>
        page.evaluate((v: number) => ((window as unknown as { __rnd: number }).__rnd = v), n);
      const openSheet = async () => {
        const card = page.locator('.card-slot.is-active');
        await card.waitFor({ timeout: 20_000 });
        if ((await page.locator('.page-shell[data-phase="chat"]').count()) === 0) {
          await card.click({ force: true });
          await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
          await wait(900);
        }
        await card.locator('.chat-head [aria-haspopup]').first().click();
        await page.locator('.chat-menu-item', { hasText: '一起共创' }).click();
        await page.locator('.cc-sheet').waitFor();
        await wait(800);
      };
      const measureDark = (selectors: string[]) =>
        page.evaluate((list: string[]) => {
          const ch = (css: string) => (css.match(/[\d.]+/g) ?? []).map(Number);
          const lum = ([r, g, b]: number[]) => {
            const [x, y, z] = [r!, g!, b!].map((v) => {
              const c = v / 255;
              return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
          };
          const blend = (top: number[], under: number[]) => {
            const a = top[3] ?? 1;
            return [
              top[0]! * a + under[0]! * (1 - a),
              top[1]! * a + under[1]! * (1 - a),
              top[2]! * a + under[2]! * (1 - a),
            ];
          };
          const behind = (el: Element) => {
            const layers: number[][] = [];
            for (let n: Element | null = el; n; n = n.parentElement) {
              const c = ch(getComputedStyle(n).backgroundColor);
              const a = c[3] ?? 1;
              if (a > 0) layers.push([c[0]!, c[1]!, c[2]!, a]);
              if (a >= 0.99) break;
            }
            return layers.reduceRight((under, layer) => blend(layer, under), [255, 255, 255]);
          };
          const effOpacity = (el: Element) => {
            let op = 1;
            for (let n: Element | null = el; n; n = n.parentElement) op *= Number(getComputedStyle(n).opacity || '1');
            return op;
          };
          return list.map((selector) => {
            const el = document.querySelector(selector);
            if (!el) return { selector, missing: true, ratio: 0, bg: '', bgImage: '' };
            const s = getComputedStyle(el);
            const bg = behind(el);
            const fgRaw = ch(s.color);
            const fg = blend([fgRaw[0]!, fgRaw[1]!, fgRaw[2]!, (fgRaw[3] ?? 1) * effOpacity(el)], bg);
            const [hi, lo] = [lum(bg), lum(fg)].sort((a, b) => b - a);
            return {
              selector,
              missing: false,
              ratio: Number(((hi! + 0.05) / (lo! + 0.05)).toFixed(2)),
              bg: s.backgroundColor,
              bgImage: s.backgroundImage,
            };
          });
        }, selectors) as Promise<{ selector: string; missing: boolean; ratio: number; bg: string; bgImage: string }[]>;
      const sentence = async () =>
        (await page.locator('.cc-rel-sentence').innerText()).replace(/\s+/g, '').replace(/[▾✕]/g, '');

      await page.goto(`${f.origin}/?mode=provider`);
      if (scheme === 'dark')
        check(
          (await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark' ||
            (await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)),
          `${tag}: night mode is on`,
        );
      await openSheet();

      // ---- the deck order ----
      const order: string[] = await page
        .locator('.cc-deck .cc-card')
        .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-card') ?? ''));
      check(
        JSON.stringify(order) ===
          JSON.stringify([
            'relation',
            'theme-know',
            'theme-experience',
            'theme-habit',
            'theme-reply',
            'theme-recent',
            'day',
          ]),
        `${tag}: the relation card first, five themes, then 一天 (${order})`,
      );
      if (scheme === 'light') await ring(page, run, tag, order);
      check(
        (await page.locator('.cc-rel-dice').count()) === 1 &&
          !(await page.locator('.cc-rel-entry button', { hasText: '掷' }).count()),
        `${tag}: no separate dice card to tap first`,
      );
      check(
        (await page.locator('[data-card="day"] .cc-prompt').innerText()).trim() === '瓜瓜的一天都会干什么？',
        `${tag}: the 一天 title`,
      );
      await shot('1-deck');
      if (scheme === 'dark') {
        const deck = await measureDark([
          '.cc-name-btn',
          '.cc-progress',
          '.cc-memo-open',
          '.cc-sheet .cc-shuffle',
          '.cc-send:disabled',
        ]);
        for (const m of deck.filter((x) => ['.cc-name-btn', '.cc-progress', '.cc-memo-open'].includes(x.selector))) {
          check(!m.missing && m.ratio >= 4.5, `${tag}: ${m.selector} readable in dark (${m.ratio})`);
        }
        const shuf = deck.find((x) => x.selector === '.cc-sheet .cc-shuffle')!;
        check(
          !shuf.missing && shuf.bg !== 'rgba(255, 255, 255, 0.8)' && !shuf.bgImage.includes('%23141414'),
          `${tag}: .cc-shuffle is night-styled (${shuf.bg})`,
        );
        const sendDis = deck.find((x) => x.selector === '.cc-send:disabled')!;
        check(!sendDis.missing && sendDis.ratio >= 3.0, `${tag}: .cc-send:disabled >= 3:1 (${sendDis.ratio})`);
      }

      // ---- the 一天 card ----
      await toFront(page, 'day');
      await press('[data-card="day"] .cc-face');
      await page.locator('[data-card="day"] .cc-day-editor:not([hidden])').waitFor({ timeout: 4000 });
      await wait(450);
      const labels: string[] = (await page.locator('[data-card="day"] .cc-day-label').allInnerTexts()).map(
        (t: string) => t.replace(/[✓\s]/g, ''),
      );
      check(
        JSON.stringify(labels) === JSON.stringify(['早上', '中午', '下午', '晚上', '深夜', '一整天的故事']),
        `${tag}: six parts (${labels})`,
      );
      check(await page.locator('.cc-send').isDisabled(), `${tag}: one part is needed to hand it in`);
      const pageWidth = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(pageWidth <= 1, `${tag}: no sideways scroll on the 一天 card (${pageWidth})`);
      await shot('2-day-open');
      if (scheme === 'dark') {
        const dayUi = await measureDark(['[data-card="day"] .cc-skip', '[data-card="day"] .cc-meta']);
        for (const m of dayUi.filter((x) => !x.missing)) {
          check(m.ratio >= 4.5, `${tag}: ${m.selector} readable on pastel card in dark (${m.ratio})`);
        }
      }
      if (!handedBy) {
        handedBy = tag;
        await page.locator('[data-card="day"] textarea[data-part="whole"]').fill(DAY_TEXT.whole);
        await page.locator('[data-card="day"] textarea[data-part="morning"]').fill(DAY_TEXT.morning);
        await wait(300);
        check(!(await page.locator('.cc-send').isDisabled()), `${tag}: one part opens the hand-over`);
        check((await page.locator('.cc-progress').innerText()).trim() === '1 / 6', `${tag}: the card counts once`);
        await shot('3-day-written');
        const handed: unknown[] = [];
        page.on('request', (r: { url: () => string; method: () => string; postData: () => string | null }) => {
          if (r.url().endsWith('/cocreation/submit') && r.method() === 'POST')
            handed.push(JSON.parse(r.postData() ?? 'null'));
        });
        await press('.cc-send');
        await page.locator('.cc-thanks:not([hidden])').waitFor({ timeout: 5000 });
        await shot('4-thanks');
        const answers = (handed[0] as { answers: { cardId: string; text: string; wording?: string }[] } | undefined)
          ?.answers;
        check(
          !!answers &&
            JSON.stringify(answers) ===
              JSON.stringify([
                { cardId: 'day-morning', text: DAY_TEXT.morning },
                { cardId: 'day-whole', text: DAY_TEXT.whole },
              ]),
          `${tag}: one text answer per written part, in the order of the day, no wording (${JSON.stringify(answers)})`,
        );
        await page.locator('.cc-sheet').waitFor({ state: 'detached', timeout: 8000 });
        await wait(500);
        await openSheet();
        check(
          (await page.locator('[data-card="day"]').getAttribute('class'))?.includes('is-used'),
          `${tag}: 一天 is spent for the day`,
        );
      } else {
        await press('[data-card="day"] .cc-skip');
      }

      // ---- the relation card, shown directly ----
      await setRandom(0);
      await toFront(page, 'relation');
      await wait(500);
      check(
        await page.locator('.cc-rel-sentence').isVisible(),
        `${tag}: the sentence is on the card itself, no tap needed`,
      );
      const firstSentence = await sentence();
      check(
        /^瓜瓜和.+🎲之间有什么故事？$/u.test(firstSentence),
        `${tag}: 「瓜瓜和[搭档]🎲之间有什么故事？」 (${firstSentence})`,
      );
      check(
        (await page.locator('.cc-rel-me').evaluate((e: Element) => e.tagName)) === 'SPAN',
        `${tag}: the main character is fixed text`,
      );
      check((await page.locator('.cc-rel-chip, .cc-rel-chips').count()) === 0, `${tag}: no chip row`);
      const cardText: string = await page.locator('[data-card="relation"]').innerText();
      check(
        !cardText.includes('随机再加一位') && !cardText.includes('可以打分') && !cardText.includes('自己挑'),
        `${tag}: no explanation line`,
      );
      check(!/^🎲/u.test(cardText.trim()), `${tag}: no 🎲 at the start of any text`);
      const fits = await page.evaluate(() => {
        const card = document.querySelector('[data-card="relation"]')!.getBoundingClientRect();
        return [...document.querySelectorAll('[data-card="relation"] button')].every((b) => {
          const r = b.getBoundingClientRect();
          return r.left >= card.left - 1 && r.right <= card.right + 1;
        });
      });
      check(fits, `${tag}: every control stays inside the card`);
      await shot('5-relation');
      if (scheme === 'dark') {
        const relUi = await measureDark(['.cc-rel-plus']);
        check(
          !relUi[0]!.missing && relUi[0]!.ratio >= 4.5,
          `${tag}: .cc-rel-plus readable in dark (${relUi[0]!.ratio})`,
        );
        await press('.cc-memo-open');
        await page.locator('.cc-memo-area').waitFor({ state: 'visible', timeout: 4000 });
        await wait(250);
        const memoUi = await measureDark(['.cc-memo-area', '.cc-memo-send:disabled']);
        check(
          !memoUi[0]!.missing && memoUi[0]!.bg !== 'rgb(255, 255, 255)',
          `${tag}: .cc-memo-area is not day-white in dark (${memoUi[0]!.bg})`,
        );
        check(
          !memoUi[1]!.missing && memoUi[1]!.ratio >= 3.0 && memoUi[1]!.bg !== 'rgb(255, 255, 255)',
          `${tag}: .cc-memo-send:disabled readable & night-styled (${memoUi[1]!.ratio}, ${memoUi[1]!.bg})`,
        );
        await press('.cc-memo-open');
        await wait(200);
      }

      // pick the partner by tapping the name
      await press('.cc-rel-slot');
      await page.locator('.cc-rel-list:not([hidden]) .cc-rel-option').first().waitFor({ timeout: 3000 });
      await wait(400);
      const options: string[] = await page
        .locator('.cc-rel-list .cc-rel-option')
        .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-option') ?? ''));
      check(
        options.length >= 2 && !options.includes('wei-guagua'),
        `${tag}: the list holds other characters only (${options.length})`,
      );
      await shot('6-pick');
      const choice = options.find((id) => firstSentence.length > 0 && !firstSentence.includes(id)) ?? options[1]!;
      const choiceName = (await page.locator(`.cc-rel-option[data-option="${choice}"]`).innerText())
        .replace('✓', '')
        .trim();
      await press(`.cc-rel-option[data-option="${choice}"]`);
      await wait(400);
      check(
        (await sentence()) === `瓜瓜和${choiceName}🎲之间有什么故事？`,
        `${tag}: tapping the name picks the partner (${await sentence()})`,
      );
      check((await page.locator('.cc-rel-list:not([hidden])').count()) === 0, `${tag}: the list closes after a pick`);
      // 🎲 beside it picks a random other
      const before = await sentence();
      await setRandom(0.5);
      await press('.cc-rel-dice');
      await wait(400);
      const rolled = await sentence();
      check(
        rolled !== before && /^瓜瓜和.+🎲之间有什么故事？$/u.test(rolled),
        `${tag}: 🎲 picked another (${before} → ${rolled})`,
      );
      // ＋ adds to the sentence
      await press('.cc-rel-plus');
      await page.locator('.cc-rel-list:not([hidden]) .cc-rel-option:not(.is-taken)').first().waitFor({ timeout: 3000 });
      await wait(300);
      await press('.cc-rel-list .cc-rel-option:not(.is-taken):not(.is-mine) >> nth=0');
      await wait(400);
      const three = await sentence();
      check(/^瓜瓜、.+和.+之间有什么故事？$/u.test(three), `${tag}: ＋ joins the sentence (${three})`);
      check((await page.locator('.cc-rel-x').count()) === 2, `${tag}: each added person can be removed`);
      check((await page.locator('.cc-rel-dice').count()) === 0, `${tag}: a group has no 🎲`);
      await shot('7-three');
      // three people → the group story
      await press('.cc-rel-card-next');
      await page.locator('.cc-rel[data-mode="group"]').waitFor({ timeout: 5000 });
      await wait(450);
      check((await page.locator('.cc-star').count()) === 0, `${tag}: three people: the group story, no ratings`);
      await shot('8-group-story');
      await press('.cc-close');
      await page.locator('[data-card="relation"] .cc-rel-sentence').waitFor({ state: 'visible', timeout: 5000 });
      await wait(400);
      // remove back to two → ratings
      await press('.cc-rel-x');
      await wait(400);
      check((await page.locator('.cc-rel-x').count()) === 0, `${tag}: back to two people nobody can be removed`);
      check(/^瓜瓜和.+🎲之间有什么故事？$/u.test(await sentence()), `${tag}: removing leaves the pair`);
      await press('.cc-rel-card-next');
      await page.locator('.cc-rel[data-step="rate"]').waitFor({ timeout: 5000 });
      await wait(450);
      check((await page.locator('.cc-rate').count()) === 2, `${tag}: two people: the ratings step`);
      await shot('9-ratings');
      await ctx.close();
    }
  }
  await webkit?.close();

  // ======================= ADMIN =======================
  const json = async (path: string, body: unknown = {}) => (await f.post(path, body)).json();
  const detail = await json('characters/wei-guagua/detail');
  if (!detail.draft) {
    const profile = structuredClone(detail.published.profile);
    profile.template.version += 1;
    await json('characters/wei-guagua/save', { expectedRevision: null, profile });
  }
  const publishedBefore = (await json('characters/wei-guagua/detail')).published.version;
  const admin: Page = await f.context.newPage();
  admin.on('pageerror', (e: unknown) => errors.push(`admin pageerror ${String(e)}`));
  admin.on('console', (m: { type: () => string; text: () => string }) => {
    if (m.type() === 'error' && !/status of 4\d\d|Failed to load resource/.test(m.text()))
      errors.push(`admin console: ${m.text()}`);
  });
  watchRequests(admin);
  await admin.setViewportSize({ width: 1440, height: 900 });
  await admin.goto(`${f.origin}/?mode=provider-admin#/cocreation`);
  await admin.reload();
  await admin.locator('.cc-row-open').first().waitFor({ timeout: 20_000 });
  await quietWait(admin, 900);
  const row = admin.locator('.cc-row-open', { hasText: '一睁眼先去喂猫' }).first();
  await row.waitFor({ timeout: 10_000 });
  for (let attempt = 0; attempt < 3 && !(await admin.locator('.cc-card-prompt').count()); attempt++) {
    await row.click();
    await admin
      .locator('.cc-card-prompt')
      .first()
      .waitFor({ timeout: 4000 })
      .catch(() => undefined);
  }
  await quietWait(admin, 600);
  const prompts: string[] = (await admin.locator('.cc-card-prompt').allInnerTexts()).map((t: string) => t.trim());
  check(prompts.includes('瓜瓜的一天都会干什么？ · 早上'), `admin: the 早上 part is labelled (${prompts})`);
  check(
    prompts.includes('瓜瓜的一天都会干什么？ · 一整天的故事'),
    `admin: the 一整天的故事 part is labelled (${prompts})`,
  );
  check(
    (await admin.locator('.cc-group h4', { hasText: '一天的安排' }).count()) === 1,
    'admin: the parts are grouped under 一天的安排',
  );
  check(
    (await admin.locator('.cc-answer[data-ordinal="0"] .cc-adopt-profile').count()) === 0,
    'admin: a 一天 part has no 加入说话档案 (it goes to 一天的安排 of the 草稿)',
  );
  if (shots) await admin.screenshot({ path: join(shots, 'cocreation-47-admin-inbox-1440.png'), fullPage: true });
  // 加入草稿 sits behind the answer's ⋯; open it first.
  await admin.locator('.cc-answer[data-ordinal="0"] .cc-more').click();
  await admin.locator('.cc-answer[data-ordinal="0"] .cc-adopt-open').click();
  await admin.locator('.cc-draft-box textarea').first().waitFor({ timeout: 8000 });
  await quietWait(admin, 500);
  check(
    (await admin.locator('.cc-target-label').innerText()).includes('一天的安排 · 早上'),
    `admin: the target is 一天的安排 · 早上 (${await admin.locator('.cc-target-label').innerText()})`,
  );
  check(
    (await admin.locator('.cc-draft-box textarea').first().inputValue()).includes(DAY_TEXT.morning),
    'admin: the part is in the box',
  );
  await admin.locator('.cc-adopt-save').click();
  await admin.locator('.cc-saved').waitFor({ timeout: 10_000 });
  const afterAdopt = await json('characters/wei-guagua/detail');
  const dailyLife = afterAdopt.draft.profile.template.authorCanon?.settings?.dailyLife;
  check(
    dailyLife?.morning === DAY_TEXT.morning && Object.keys(dailyLife ?? {}).length === 1,
    `admin: only 早上 was adopted into the 草稿 (${JSON.stringify(dailyLife)})`,
  );
  check(afterAdopt.published.version === publishedBefore, 'admin: nothing was published by adopting');
  check(
    afterAdopt.published.profile.template.authorCanon?.settings?.dailyLife === undefined,
    'admin: the 正式版本 has no 一天的安排',
  );
  // the second part, then 说话档案
  // (as above, for the second part: 加入草稿 is behind the ⋯ row, and the inbox keeps an opened ⋯ row open)
  if (!(await admin.locator('.cc-answer[data-ordinal="1"] .cc-adopt-open').isVisible()))
    await admin.locator('.cc-answer[data-ordinal="1"] .cc-more').click();
  await admin.locator('.cc-answer[data-ordinal="1"] .cc-adopt-open').click();
  await admin.locator('.cc-draft-box textarea').first().waitFor({ timeout: 8000 });
  await quietWait(admin, 500);
  check(
    (await admin.locator('.cc-target-label').innerText()).includes('一天的安排 · 一整天的故事'),
    'admin: the next part targets 一整天的故事',
  );
  await admin.locator('.cc-adopt-save').click();
  await admin.locator('.cc-saved').waitFor({ timeout: 10_000 });
  const both = (await json('characters/wei-guagua/detail')).draft.profile.template.authorCanon.settings.dailyLife;
  check(both.morning === DAY_TEXT.morning && both.whole === DAY_TEXT.whole, 'admin: both parts are in the 草稿');

  await admin.goto(`${f.origin}/?mode=provider-admin#/characters/wei-guagua`);
  await admin.reload();
  await admin.locator('.wb-tab', { hasText: '说话档案' }).waitFor({ timeout: 20_000 });
  await admin.locator('.wb-tab', { hasText: '说话档案' }).click();
  // 一天的安排 is a fold of 说话档案, saved with the page's one 保存草稿 (no section save).
  await admin.locator('[data-sp="daily-fold"] > summary').click();
  await admin.locator('.sp-daily').waitFor({ timeout: 10_000 });
  await quietWait(admin, 600);
  check((await admin.locator('.sp-daily textarea').count()) === 6, 'admin: 说话档案 shows the six parts of 一天的安排');
  check(
    (await admin.locator('.sp-daily textarea[data-part="morning"]').inputValue()) === DAY_TEXT.morning,
    'admin: 说话档案 shows the adopted 早上',
  );
  if (shots) await admin.screenshot({ path: join(shots, 'cocreation-47-admin-profile-1440.png'), fullPage: true });
  const noon = admin.locator('.sp-daily textarea[data-part="noon"]');
  await noon.fill('好'.repeat(301));
  await quietWait(admin, 200);
  // 保存草稿 refuses (and says why) instead of a disabled section save.
  const saveDraft = admin.getByRole('button', { name: '保存草稿', exact: true });
  await saveDraft.click();
  await quietWait(admin, 600);
  check(
    /太长/.test((await admin.locator('.sp-error').textContent()) ?? '') &&
      (await admin.locator('.sp-daily .sp-count.is-over').count()) === 1,
    'admin: over 300 characters: 保存草稿 does not save it',
  );
  await noon.fill('午饭一定要吃热的');
  await quietWait(admin, 200);
  await saveDraft.click();
  await admin.waitForFunction(() => !!document.querySelector('.sp-daily textarea[data-part="noon"]'), undefined, {
    timeout: 10_000,
  });
  await quietWait(admin, 800);
  const saved = (await json('characters/wei-guagua/detail')).draft.profile.template.authorCanon.settings.dailyLife;
  check(
    saved.noon === '午饭一定要吃热的' && saved.morning === DAY_TEXT.morning,
    `admin: 说话档案 saved 中午 (${JSON.stringify(saved)})`,
  );
  check(
    (await json('characters/wei-guagua/detail')).published.version === publishedBefore,
    'admin: 正式版本 is still untouched',
  );
  await admin.close();

  await everyStep();
  await wordingPool();

  if (errors.length) for (const e of errors.slice(0, 8)) problems.push(e);
} catch (error) {
  problems.push(`script error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
} finally {
  await f.close?.();
}
if (problems.length) {
  console.error(`cocreation-47 browser check FAILED (${problems.length}):`);
  for (const p of problems) console.error(` - ${p}`);
  process.exit(1);
}
console.log('cocreation-47 browser check passed');
process.exit(0);

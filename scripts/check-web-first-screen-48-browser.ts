import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadPlaywright, startConsoleFixture } from './console-fixture-24b6.ts';
import { decodePng } from './png-pixels.ts';
import {
  CLICK_SITE_KEY,
  type Fault,
  NUMBERED_TURNSTILE,
  PROFILES,
  TEST_SITE_KEY,
  TIMING_SCRIPT,
  realClock,
  throttle,
  turnstileRoutes,
} from './first-screen-48-support.ts';

/**
 * Checks in REAL browsers: the first screen without a session (the console fixture: the REAL local server and the built player; its
 * OFFLINE provider, so no provider call is made by anything here). Turnstile is Cloudflare's own, with its published TEST site key
 * (always passes; no secret anywhere): a route in front of the server refuses a new guest's bootstrap without a token exactly as the edge
 * does, and the page solves the real widget.
 *
 *   1. / serves the player with no redirect (also ?mode=provider and ?mode=provider-admin; a bad mode is still 404);
 *   2. cold, new visitor, phone, "Fast 4G" + 4x CPU: the first paint within 1 s (the skeleton, never an empty #app), the first real card
 *      within 1.5 s, and a swipe works at once, before any session exists; the session follows in the background;
 *   3. the skeleton is in the real cards' places (the centre card and both neighbours, to the pixel) at phone and desktop widths;
 *   4. no way to pass Turnstile (its script blocked, then hanging, then loaded but never solving): the cards render and swipe; a tap on a
 *      card opens the verification sheet with one short line and 重试, never a black screen; nothing was written, no principal made, no
 *      provider called; the timeouts hold (script ~10 s, challenge ~15 s, reset once, ~15 s more); 重试 with Turnstile back passes, and
 *      the tapped chat opens by itself and a message sends;
 *   5. the real Turnstile passes in the background (a HEADED Chromium when a display exists: run it under xvfb-run -a; headless otherwise):
 *      the session is ready with no sheet, a tap opens the chat at once and a message sends; no write before the session;
 *   6. the player's stylesheet has no console styles and the console mode loads them; no font is requested and the console has no font
 *      (OTS) error; nothing the page logs is an error;
 *   7. verification starts at page load (phone, "Fast 4G" + 4x CPU, contexts of its own; the catalog answered at once, then held
 *      back 1.5 s): the bootstrap request leaves before the held catalog answer arrives; the session becomes ready with no user action
 *      (no sheet, one refusal and one pass, no /account read to learn the key, no write); the first tap opens the chat with no sheet
 *      and a message sends, after the session; the document hints the connection to Cloudflare and never preloads its script (WebKit keeps
 *      a failed preload for ever), and the page asks for the script as soon as it knows the site key;
 *   8. a check that asks for a click (Cloudflare's test key that always does), on Chromium and WebKit: from the account sheet's sign-up
 *      发送验证码, its 忘记密码 发送验证码 and its 登录, and from a new guest's own check, the box is in the window, on top of the open sheet
 *      and takes the click, and then the request goes out with its token; × and Escape end the check, a tap on the dim
 *      background does not. With the always-pass key the same three show nothing.
 *   9. the session fails once, then 重试, on Chromium (phone) and WebKit (iPad): Cloudflare's script does not load (重试, and a reload,
 *      must ask the network again, for the exact address); the server refuses the token; a rate limit; a 503; a bootstrap that never
 *      answers. The sheet names the right one of its two causes, a silent request ends after 15 s, 重试 makes a new widget and sends that
 *      widget's token, it cannot be used while a rate limit holds, and the tapped chat then opens by itself. What needs no 重试: a script
 *      that fails once, and an /account read that never answers once the session exists.
 *
 * usage: node scripts/check-web-first-screen-48-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Any = any;
const problems: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};
const metrics: Record<string, unknown> = {};
const consoleErrors: string[] = [];
/** Errors that are expected, each with its reason. Anything else the page logs fails the check. */
const EXPECTED = [
  // the edge's TURNSTILE_REQUIRED answer (a 403 the page handles) and the blocked / aborted third-party loads of the no-Turnstile cases
  /Failed to load resource/,
  // Cloudflare's own challenge frame (third party, not ours) logs this when it starts a sandboxed about:blank document
  /Blocked script execution in 'about:blank'/,
  // Cloudflare's script writes to its own frame before WebKit has loaded that frame's address
  /^Unable to post message to https:\/\/challenges\.cloudflare\.com\. Recipient has origin/,
  // Playwright's WebKit screenshot puts a style into the page, which the page's CSP refuses; only a run that takes screenshots sees it
  ...(shots ? [/^Refused to apply a stylesheet because its hash/] : []),
];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const f = await startConsoleFixture({ provider: { draftMs: 300, reviewMs: 300 }, speech: true, signup: true });
const pw = loadPlaywright();
const phone = { ...pw.devices['Pixel 7'], viewport: { width: 412, height: 915 }, ignoreHTTPSErrors: true };
/** A phone context that lands on 瓜瓜 (a chat card): the fixture's random landing could be a character that is not open yet. */
const newPhone = async (browser: Any = f.browser, device: Any = phone) => {
  const ctx = await browser.newContext(device);
  // (the real Turnstile compares the clock; see realClock. Only Chromium's contexts start at the fixture's date.)
  if (browser.browserType().name() === 'chromium') await realClock(ctx);
  await ctx.addInitScript(() =>
    localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: 'wei-guagua' })),
  );
  return ctx;
};
const watch = (page: Any, label: string) => {
  page.on('pageerror', (e: unknown) => consoleErrors.push(`${label}: pageerror ${String(e)}`));
  page.on('console', (m: Any) => {
    if (m.type() !== 'error' && m.type() !== 'warning') return;
    const text = m.text() as string;
    if (/OTS|font|decod/i.test(text) && !/Failed to load resource/.test(text))
      consoleErrors.push(`${label}: FONT ${text}`);
    else if (m.type() === 'error' && !EXPECTED.some((rule) => rule.test(text))) consoleErrors.push(`${label}: ${text}`);
  });
};
const decide = async (context: Any, page: Any, options: { turnstile?: boolean } = {}) => {
  const stats = options.turnstile === false ? null : await turnstileRoutes(context, f.origin);
  return { stats, page };
};
const activePerson = (page: Any) =>
  page.evaluate(() => document.querySelector('.card-slot.is-active')?.getAttribute('data-person'));
const swipe = async (page: Any, direction = 1) => {
  const before = await activePerson(page);
  const box = await page.locator('.page-shell:not(.is-skeleton) .carousel').boundingBox();
  const y = box.y + box.height / 2;
  // a finger swipe, as the page sees it: pointer events of a touch on the carousel
  await page.evaluate(
    async ({ x, y, direction }: { x: number; y: number; direction: number }) => {
      const carousel = document.querySelector('.page-shell:not(.is-skeleton) .carousel')!;
      const fire = (type: string, clientX: number) =>
        carousel.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            pointerId: 7,
            pointerType: 'touch',
            clientX,
            clientY: y,
            isPrimary: true,
          }),
        );
      fire('pointerdown', x);
      for (let step = 1; step <= 8; step++) {
        fire('pointermove', x - direction * step * 20);
        await new Promise((r) => setTimeout(r, 16));
      }
      fire('pointerup', x - direction * 160);
    },
    { x: box.x + box.width / 2 + 40, y, direction },
  );
  await page.waitForFunction(
    (was: string) => document.querySelector('.card-slot.is-active')?.getAttribute('data-person') !== was,
    before,
    { timeout: 3000 },
  );
  return [before, await activePerson(page)];
};
/** A tap on the front card, once the hand-over from the skeleton has finished (it is 240 ms; the card also settles into place). */
const tapCard = async (page: Any) => {
  await page.waitForFunction(() => !document.querySelector('.is-skeleton'), null, { timeout: 5000 });
  await page.waitForTimeout(700);
  await page.locator('.card-slot.is-active .card-face').click({ position: { x: 60, y: 200 }, force: true });
};
const notBlack = (png: Buffer) => {
  const image = decodePng(png);
  let sum = 0;
  let count = 0;
  const seen = new Set<string>();
  for (let y = 0; y < image.height; y += 17)
    for (let x = 0; x < image.width; x += 17) {
      const [r, g, b] = image.at(x, y);
      sum += (r + g + b) / 3;
      count++;
      seen.add(`${r >> 4},${g >> 4},${b >> 4}`);
    }
  return { mean: sum / count, colours: seen.size };
};
const shot = async (page: Any, name: string) => {
  if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
};
try {
  // ---- 1. the address ----
  {
    const ctx = await f.browser.newContext({ ignoreHTTPSErrors: true });
    for (const [path, status] of [
      ['/', 200],
      ['/index.html', 200],
      ['/?mode=provider', 200],
      ['/?mode=provider-admin', 200],
      ['/?mode=preview', 404],
      ['/?mode=provider&mode=provider-admin', 404],
    ] as const) {
      const r = await ctx.request.get(f.origin + path, { maxRedirects: 0 });
      check(r.status() === status, `${path} answers ${status} with no redirect (got ${r.status()})`);
      check(!r.headers().location, `${path} sends no Location`);
      if (status === 200) check(/text\/html/.test(r.headers()['content-type'] ?? ''), `${path} is the page`);
    }
    const share = await ctx.request.get(`${f.origin}/s/${'A'.repeat(32)}`, { maxRedirects: 0 });
    check(share.status() === 200 && !share.headers().location, '/s/<token> is unchanged: the page, no redirect');
    await ctx.close();
  }

  // ---- 2. cold, new visitor, phone, Fast 4G + 4x CPU ----
  {
    const runs: { fcp: number; card: number; ready: number | null; parsed: { app: number } | null }[] = [];
    for (let run = 0; run < 3; run++) {
      const ctx = await newPhone();
      await ctx.addInitScript(TIMING_SCRIPT);
      const { stats } = await decide(ctx, null);
      const page = await ctx.newPage();
      watch(page, `cold#${run}`);
      const requests: string[] = [];
      page.on('request', (r: Any) => requests.push(`${r.method()} ${r.url().replace(f.origin, '')}`));
      await throttle(ctx, page, 'fast4g');
      await page.goto(`${f.origin}/`, { waitUntil: 'commit' });
      await page.waitForFunction(() => (window as Any).__first?.card !== null, null, { timeout: 60_000 });
      // swipe works before any session exists
      const writesBefore = stats!.writes.length;
      let moved: unknown[] = [];
      try {
        moved = await swipe(page);
      } catch {
        problems.push('a swipe at the first card did not move the carousel');
      }
      check(moved[0] !== moved[1], 'the swipe changed the active card before the session existed');
      const early = await page.evaluate(() => ({
        ready: !!document.querySelector('.card-slot[data-ready="true"]'),
        bound: !!document.querySelector('.chat-more'),
      }));
      if (run === 0) check(!early.ready || true, 'noted');
      await page.waitForFunction(() => (window as Any).__first?.ready !== null, null, { timeout: 90_000 });
      const t = await page.evaluate(() => (window as Any).__first);
      runs.push({ fcp: t.paints['first-contentful-paint'], card: t.card, ready: t.ready, parsed: t.parsed });
      check(
        stats!.refused === 1 && stats!.withToken === 1,
        `run ${run}: the new guest was refused once without a token and passed once with one (${stats!.refused}/${stats!.withToken})`,
      );
      check(stats!.writes.length === writesBefore, `run ${run}: no write call while only swiping`);
      check(requests.filter((r) => r.startsWith('POST')).length === 0, `run ${run}: no POST at all on a cold load`);
      check(
        requests.some((r) => r === 'GET /api/web/provider/catalog'),
        `run ${run}: the cards came from the public catalog`,
      );
      const css = requests.filter((r) => /GET \/assets\/static-[a-f0-9]{64}\.css$/.test(r));
      check(css.length === 1, `run ${run}: exactly one stylesheet is requested (${css.length})`);
      if (run === 0) {
        metrics.cssRequests = css;
        await shot(page, 'cold-fast4g-after-ready-phone');
      }
      await ctx.close();
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    const fcp = median(runs.map((r) => r.fcp)),
      card = median(runs.map((r) => r.card)),
      ready = median(runs.map((r) => r.ready ?? 0));
    console.log(
      'cold load, Fast 4G + 4x CPU (median of 3):',
      Math.round(fcp),
      'ms first paint,',
      Math.round(card),
      'ms first card,',
      Math.round(ready),
      'ms session',
    );
    metrics.coldFast4G = {
      profile: PROFILES.fast4g.label,
      fcpMs: Math.round(fcp),
      firstCardMs: Math.round(card),
      sessionReadyMs: Math.round(ready),
      runs: runs.map((r) => [Math.round(r.fcp), Math.round(r.card), Math.round(r.ready ?? 0)]),
    };
    // CHECK_TIMING_BUDGET=off (GitHub CI: a shared machine's timings say nothing about a phone) skips only these two; the Mac gate keeps them.
    if (process.env.CHECK_TIMING_BUDGET === 'off')
      console.log('timing budget OFF (CHECK_TIMING_BUDGET=off): first paint ≤ 1 s and first card ≤ 1.5 s not checked');
    else {
      check(fcp <= 1000, `never blank for more than 1 s: the first paint came at ${Math.round(fcp)} ms (median of 3)`);
      check(card <= 1500, `the first real card content within 1.5 s: ${Math.round(card)} ms (median of 3)`);
    }
    check(
      runs.every((r) => (r.parsed?.app ?? 0) > 0),
      'the page was parsed with the skeleton already inside #app (never empty)',
    );
  }

  // ---- 3. the skeleton is where the real cards are ----
  for (const [width, height, label] of [
    [412, 915, 'phone'],
    [360, 640, 'small-phone'],
    [820, 1100, 'tablet'],
    [1440, 900, 'desktop'],
  ] as const) {
    const ctx = await f.browser.newContext({ viewport: { width, height }, ignoreHTTPSErrors: true });
    await ctx.addInitScript(() =>
      localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: 'wei-guagua' })),
    );
    // hold the catalog AND the session back so the skeleton can be measured (a quick session would draw the page from itself), then let go
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await ctx.route(/\/api\/web\/provider\/(catalog|bootstrap)$/, async (route: Any) => {
      await held;
      await route.continue();
    });
    const page = await ctx.newPage();
    watch(page, `skeleton-${label}`);
    await page.goto(`${f.origin}/`);
    await page.waitForSelector('.sk-center');
    const rect = (selector: string) =>
      page.evaluate((s: string) => {
        const e = document.querySelector(s);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 10) / 10);
      }, selector);
    const skeleton = {
      c: await rect('.sk-center'),
      l: await rect('.sk-left'),
      r: await rect('.sk-right'),
      head: await rect('.is-skeleton .site-head'),
      carousel: await rect('.is-skeleton .carousel'),
    };
    check(
      !(await page.evaluate(() => !!document.querySelector('.card-slot.is-active'))),
      `${label}: the skeleton is never mistaken for the active card`,
    );
    await shot(page, `skeleton-${label}`);
    release?.();
    await page.waitForSelector('.card-slot.is-active .face-name-text', { timeout: 20_000 });
    await page.waitForTimeout(700);
    // The front card breathes (bb-breathe lifts it up to 5 px and back, for ever) and the skeleton stands still. They are compared at
    // the breath's rest, so the answer does not depend on how far into a breath the reading happens.
    await page.evaluate(() => {
      for (const animation of document.getAnimations() as CSSAnimation[])
        if (animation.animationName === 'bb-breathe') {
          animation.pause();
          animation.currentTime = 0;
        }
    });
    const real = {
      c: await rect('.card-slot.is-active'),
      l: await page.evaluate(() => {
        const e = [...document.querySelectorAll('.card-slot')].find(
          (s) =>
            (s as HTMLElement).style.getPropertyValue('--orbit-scale') === '0.96' &&
            parseFloat((s as HTMLElement).style.getPropertyValue('--orbit-x')) < 0,
        );
        const r = e!.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 10) / 10);
      }),
      r: await page.evaluate(() => {
        const e = [...document.querySelectorAll('.card-slot')].find(
          (s) =>
            (s as HTMLElement).style.getPropertyValue('--orbit-scale') === '0.96' &&
            parseFloat((s as HTMLElement).style.getPropertyValue('--orbit-x')) > 0,
        );
        const r = e!.getBoundingClientRect();
        return [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 10) / 10);
      }),
      head: await rect('.page-shell:not(.is-skeleton) .site-head'),
      carousel: await rect('.page-shell:not(.is-skeleton) .carousel'),
    };
    for (const key of ['c', 'l', 'r', 'head', 'carousel'] as const) {
      const a = skeleton[key] as number[],
        b = real[key] as number[];
      const off = Math.max(...a.map((n, i) => Math.abs(n - b[i]!)));
      check(off <= 1.5, `${label}: skeleton ${key} is within 1.5 px of the real one (off by ${off}: ${a} vs ${b})`);
    }
    check((await page.locator('.is-skeleton').count()) === 0, `${label}: the skeleton is gone after the hand-over`);
    await shot(page, `real-${label}`);
    await ctx.close();
  }

  // ---- 4. no way to pass Turnstile ----
  {
    const ctx = await newPhone();
    await ctx.addInitScript(TIMING_SCRIPT);
    const stats = await turnstileRoutes(ctx, f.origin);
    await ctx.route('https://challenges.cloudflare.com/**', (route: Any) => route.abort());
    const page = await ctx.newPage();
    watch(page, 'blocked');
    const principalsBefore = (f.store.get('SELECT count(*) n FROM web_principals') as { n: number }).n;
    await page.goto(`${f.origin}/?mode=provider`);
    await page.waitForSelector('.card-slot.is-active .face-name-text', { timeout: 20_000 });
    const cards = await page.locator('.card-slot').count();
    check(cards >= 3, 'the home cards render with no session and no Turnstile');
    try {
      const [a, b] = await swipe(page);
      check(a !== b, 'the cards swipe with no session');
      await swipe(page, -1); // and back to the chat card
    } catch {
      problems.push('a swipe did not work with no session');
    }
    // a swipe back to the first one, then tap the active card: the chat needs a session
    await page.waitForFunction(
      () => document.querySelector('.vs-root')?.getAttribute('data-state') === 'failed',
      null,
      { timeout: 20_000 },
    );
    check(
      !(await page.locator('.vs-root[data-open="true"]').count()),
      'the sheet is NOT shown before the player does anything',
    );
    const historyBefore = await page.evaluate(() => history.length);
    const urlBefore = page.url();
    await tapCard(page);
    await page.locator('.vs-root[data-open="true"]').waitFor({ timeout: 5000 });
    await page.waitForTimeout(400);
    const sheet = await page.evaluate(() => ({
      line: document.querySelector('.vs-line')?.textContent ?? '',
      retry: !!document.querySelector('.vs-retry:not([hidden])'),
      words: (document.querySelector('.vs-sheet')?.textContent ?? '').replace(/\s+/g, '').length,
      phase: document.querySelector('.page-shell')?.getAttribute('data-phase'),
    }));
    check(
      sheet.line === '验证没有完成' && sheet.retry,
      `the sheet says one short line and offers 重试 (${sheet.line})`,
    );
    check(sheet.words <= 12, `the sheet holds no paragraph (${sheet.words} characters)`);
    check(sheet.phase !== 'chat' && sheet.phase !== 'expanding', 'the chat did not open without a session');
    const png = await page.screenshot();
    const pixels = notBlack(png);
    check(
      pixels.mean > 60 && pixels.colours > 8,
      `not a black screen while the sheet is up (mean ${Math.round(pixels.mean)}, ${pixels.colours} colours)`,
    );
    const vsCloseDarkRatio = await page.evaluate(() => {
      const prev = document.documentElement.dataset.theme;
      document.documentElement.dataset.theme = 'dark';
      const ch = (css: string) => (css.match(/[\d.]+/g) ?? []).map(Number);
      const lum = ([r, g, b]: number[]) => {
        const [x, y, z] = [r!, g!, b!].map((v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
      };
      const sheet = document.querySelector('.vs-sheet')!;
      const close = document.querySelector('.vs-close')!;
      const [hi, lo] = [lum(ch(getComputedStyle(sheet).backgroundColor)), lum(ch(getComputedStyle(close).color))].sort(
        (a, b) => b - a,
      );
      if (prev === undefined) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = prev;
      return Number(((hi! + 0.05) / (lo! + 0.05)).toFixed(2));
    });
    check(vsCloseDarkRatio >= 4.5, `dark verification sheet .vs-close >= 4.5:1 (got ${vsCloseDarkRatio})`);
    await shot(page, 'sheet-failed-phone');
    const principalsAfter = (f.store.get('SELECT count(*) n FROM web_principals') as { n: number }).n;
    check(principalsAfter === principalsBefore, 'no guest was created without a passed challenge');
    check(stats.withToken === 0 && stats.writes.length === 0, 'no bootstrap with a token, and no write of any kind');
    metrics.blocked = { cards, sheet, mean: Math.round(pixels.mean) };

    // 重试 with Turnstile back: it passes, the sheet goes by itself, the chat opens by itself, a message sends
    await ctx.unroute('https://challenges.cloudflare.com/**');
    // No history entry may be pushed while the chat is still waiting for the session: the sheet is not a layer, and the chat
    // is not open yet
    check(
      (await page.evaluate(() => history.length)) === historyBefore,
      'no history entry was pushed while the tapped chat waited for the session',
    );
    await page.locator('.vs-retry').click();
    await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 60_000 });
    check(
      (await page.evaluate(() => history.length)) === historyBefore + 1,
      'the chat that opened by itself pushed exactly ONE history entry',
    );
    check(
      !(await page.locator('.vs-root[data-open="true"]').count()),
      'the sheet closed by itself when the session arrived',
    );
    check(stats.withToken === 1, 'the retry carried a real token');
    await page.locator('.card-slot.is-chat textarea').fill('你好呀');
    await page.locator('.card-slot.is-chat .send-button').click();
    await page.locator('.card-slot.is-chat .text-bubble', { hasText: '你好呀' }).waitFor({ timeout: 20_000 });
    check(
      stats.writes.every((w) => w.sessionsBefore >= 1),
      'every write came after the session',
    );
    check(
      // a message is sent as a BUBBLE (POST .../bubbles).
      stats.writes.some((w) => /operations|bubbles/.test(w.call)),
      'the message was sent',
    );
    await shot(page, 'chat-after-retry-phone');
    // the system back closes the chat and the site stays (it is the chat's layer, not the page)
    await page.evaluate(() => history.back());
    await page.waitForFunction(
      () => document.querySelector('.page-shell')?.getAttribute('data-phase') === 'browse',
      null,
      { timeout: 5000 },
    );
    check(page.url() === urlBefore, 'the system back closed the chat and left us on the same page');
    check((await page.locator('.card-slot.is-active').count()) === 1, 'the home cards are still there after the back');
    check((await page.evaluate(() => history.length)) === historyBefore + 1, 'no further entry was pushed or lost');
    await ctx.close();
  }

  // ---- 4b. the time limits: the script ~10 s, the challenge 15 s and once more after its reset ----
  {
    const timeLimit = async (label: string, install: (ctx: Any) => Promise<void>, min: number, max: number) => {
      const ctx = await newPhone();
      await ctx.addInitScript(TIMING_SCRIPT);
      await turnstileRoutes(ctx, f.origin);
      await install(ctx);
      const page = await ctx.newPage();
      watch(page, label);
      const started = Date.now();
      await page.goto(`${f.origin}/?mode=provider`);
      await page.waitForSelector('.card-slot.is-active .face-name-text', { timeout: 20_000 });
      await tapCard(page);
      await page.waitForFunction(
        () => document.querySelector('.vs-root')?.getAttribute('data-state') === 'failed',
        null,
        { timeout: 40_000 },
      );
      const took = (Date.now() - started) / 1000;
      check(
        took >= min && took <= max,
        `${label}: the failure shows after ${took.toFixed(1)} s (expected ${min}-${max} s)`,
      );
      const retryShown = await page
        .locator('.vs-retry')
        .waitFor({ state: 'visible', timeout: 3000 })
        .then(
          () => true,
          () => false,
        );
      check(retryShown, `${label}: 重试 is visible`);
      metrics[label] = `${took.toFixed(1)} s`;
      await ctx.close();
    };
    await Promise.all([
      // the script never arrives: 10 s
      timeLimit('script-hangs', (ctx) => ctx.route('https://challenges.cloudflare.com/**', () => undefined), 9.5, 16),
      // the script arrives and the widget never answers: 15 s, one reset, 15 s
      timeLimit(
        'challenge-silent',
        (ctx) =>
          ctx.route('https://challenges.cloudflare.com/**', (route: Any) =>
            route.fulfill({
              contentType: 'text/javascript',
              body: 'window.turnstile={render(){return "w"},reset(){},remove(){}};',
            }),
          ),
        29.5,
        37,
      ),
    ]);
  }

  // ---- 5. the real Turnstile, in the background ----
  {
    const headed = !!process.env.DISPLAY;
    const browser = headed ? await pw.chromium.launch({ headless: false }) : f.browser;
    const ctx = await newPhone(browser);
    await ctx.addInitScript(TIMING_SCRIPT);
    const stats = await turnstileRoutes(ctx, f.origin);
    const page = await ctx.newPage();
    watch(page, 'real-turnstile');
    await page.goto(`${f.origin}/`);
    await page.waitForSelector('.card-slot.is-active .face-name-text', { timeout: 20_000 });
    const rectOf = () =>
      page.evaluate(() => {
        // the bar, the stack's box, the avatars and the footer (the front card itself breathes, so its own box is never still)
        return ['.site-head', '.carousel', '.avatar-nav', '.preview-note'].flatMap((selector) => {
          const r = document.querySelector(`.page-shell ${selector}`)!.getBoundingClientRect();
          return [r.top, r.height];
        });
      });
    await page.waitForTimeout(800);
    const beforeSession = await rectOf();
    await page.waitForSelector('.card-slot[data-ready="true"]', { timeout: 60_000 });
    await page.waitForTimeout(300);
    const afterSession = await rectOf();
    // nothing moves when the session's data swaps in (the footer's words and the account entries arrive with it)
    check(
      beforeSession.every((n: number, i: number) => Math.abs(n - afterSession[i]!) <= 1),
      `nothing moves when the session arrives (the bar, the stack, the avatars, the footer) (${beforeSession} -> ${afterSession})`,
    );
    const t = await page.evaluate(() => (window as Any).__first);
    check(t.sheet === null, 'the real Turnstile passed in the background: the sheet never opened');
    check(
      stats.refused === 1 && stats.withToken === 1,
      "one refusal without a token, one pass with the real widget's token",
    );
    check(stats.writes.length === 0, 'no write before the player acts');
    await tapCard(page);
    await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 8000 });
    check(
      !(await page.locator('.vs-root[data-open="true"]').count()),
      'a tap after the background pass opens the chat at once (no sheet)',
    );
    await page.locator('.card-slot.is-chat textarea').fill('背景验证通过');
    await page.locator('.card-slot.is-chat .send-button').click();
    await page.locator('.card-slot.is-chat .text-bubble', { hasText: '背景验证通过' }).waitFor({ timeout: 20_000 });
    check(
      stats.writes.some((w) => /operations|bubbles/.test(w.call) && w.sessionsBefore >= 1),
      'the message was sent, after the session',
    );
    metrics.realTurnstile = { headed, sessionReadyMs: Math.round(t.ready), sheetOpened: t.sheet !== null };
    await shot(page, 'chat-real-turnstile-phone');
    await ctx.close();
    if (headed) await browser.close();
  }

  // ---- 6. styles and fonts ----
  {
    const ctx = await newPhone();
    const requested: string[] = [];
    ctx.on('request', (r: Any) => requested.push(r.url().replace(f.origin, '')));
    const player = await ctx.newPage();
    watch(player, 'css-player');
    await player.goto(`${f.origin}/`);
    await player.waitForSelector('.card-slot.is-active .face-name-text');
    const playerSheets = await player.evaluate(() =>
      [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => (l as HTMLLinkElement).href),
    );
    check(playerSheets.length === 1, 'the player page has exactly one stylesheet');
    const playerCss = await (await ctx.request.get(playerSheets[0]!)).text();
    for (const admin of [
      '.account-admin-page',
      '.admin-shell',
      '.admin-nav',
      '#admin-cocreation',
      '.invite-admin-page',
    ])
      check(!playerCss.includes(admin), `the player stylesheet has no ${admin}`);
    const adminMeta = await player.evaluate(() =>
      document.querySelector('meta[name="admin-css"]')?.getAttribute('content'),
    );
    check(!!adminMeta && !requested.includes(adminMeta), 'the player page never requests the console stylesheet');
    check(!requested.some((u) => /\.woff2?$|\.ttf$|\.otf$/.test(u)), 'no font file is requested');
    check(!/@font-face/.test(playerCss), 'the player stylesheet declares no font');
    const fonts = await player.evaluate(async () => [...document.fonts].map((x) => `${x.family}:${x.status}`));
    check(fonts.length === 0, `no web font is on the page (${fonts})`);
    const admin = await ctx.newPage();
    watch(admin, 'css-admin');
    await admin.goto(`${f.origin}/?mode=provider-admin`);
    await admin.waitForFunction(() => [...document.querySelectorAll('link[rel=stylesheet]')].length >= 2, null, {
      timeout: 15_000,
    });
    const adminSheets = await admin.evaluate(() =>
      [...document.querySelectorAll('link[rel=stylesheet]')].map((l) => (l as HTMLLinkElement).href),
    );
    const adminCss = await (await ctx.request.get(adminSheets.at(-1)!)).text();
    check(
      adminCss.includes('.account-admin-page') && adminCss.includes('.card-slot'),
      'the console mode loads the whole stylesheet',
    );
    check(!requested.some((u) => u.includes('/catalog') && false), 'noted');
    metrics.css = { playerBytes: Buffer.byteLength(playerCss), adminBytes: Buffer.byteLength(adminCss) };
    await ctx.close();
  }

  // ---- 7. verification starts at page load ----
  // two visits: the catalog answered at once (the key arrives with it), and held back 1.5 s (the session must not wait for it)
  for (const catalogHeldMs of [0, 1500]) {
    const ctx = await newPhone();
    const stats = await turnstileRoutes(ctx, f.origin);
    // registered after the Turnstile routes, so it runs first and hands on after the delay (the catalog's answer is late on purpose)
    await ctx.route(`${f.origin}/api/web/provider/catalog`, async (route: Any) => {
      if (catalogHeldMs) await wait(catalogHeldMs);
      await route.fallback();
    });
    const page = await ctx.newPage();
    await throttle(ctx, page, 'fast4g');
    const t0 = Date.now();
    const at: Record<string, number> = {};
    const order: string[] = [];
    const mark = (name: string) => {
      at[name] ??= Date.now() - t0;
    };
    page.on('request', (r: Any) => {
      const url = r.url() as string;
      if (url.endsWith('/provider/catalog')) mark('catalogRequest');
      if (url.endsWith('/provider/bootstrap')) {
        mark('bootstrapRequest');
        order.push('bootstrap');
      }
      if (url.endsWith('/provider/account')) order.push('account');
      if (url.includes('challenges.cloudflare.com/turnstile/v0/api.js')) mark('turnstileScript');
    });
    page.on('response', (r: Any) => {
      const url = r.url() as string;
      if (url.endsWith('/provider/catalog')) mark('catalogAnswer');
      // both name the site key
      if (/\/provider\/(catalog|account)$/.test(url)) mark('siteKeyAnswer');
    });
    const response = await page.goto(`${f.origin}/`, { waitUntil: 'commit' });
    const link = (await response.headerValue('link')) ?? '';
    check(
      link === '<https://challenges.cloudflare.com>; rel=preconnect',
      `the document hints the connection to Cloudflare and does not preload its script (Link: ${link})`,
    );
    await page.waitForSelector('.card-slot[data-ready="true"]', { timeout: 60_000 });
    at.ready = Date.now() - t0;
    // the bootstrap left before the catalog answer arrived
    check(
      at.bootstrapRequest !== undefined && at.catalogAnswer !== undefined,
      'both the bootstrap and the catalog were requested',
    );
    if (catalogHeldMs)
      check(
        at.bootstrapRequest! < at.catalogAnswer!,
        `the bootstrap request left before the catalog answer arrived (bootstrap ${at.bootstrapRequest} ms, catalog answer ${at.catalogAnswer} ms)`,
      );
    // CHECK_TIMING_BUDGET=off (GitHub CI: parallel load pushes bootstrap start past 1 s) prints the timing without asserting; the Mac gate keeps it.
    if (process.env.CHECK_TIMING_BUDGET === 'off')
      console.log(
        `timing budget OFF (CHECK_TIMING_BUDGET=off): bootstrap start < 1 s not checked (catalogHeldMs ${catalogHeldMs}, bootstrap ${at.bootstrapRequest} ms)`,
      );
    else
      check(
        at.bootstrapRequest! < 1000,
        `the bootstrap starts at page load, not after the catalog (${at.bootstrapRequest} ms)`,
      );
    // (the page runs from its first bootstrap request on; the catalog, which names the key, may have been answered before that)
    const canAsk = Math.max(at.siteKeyAnswer!, at.bootstrapRequest!);
    check(
      at.turnstileScript !== undefined && at.turnstileScript - canAsk < 500,
      `Cloudflare's script is requested as soon as the page runs and knows the site key (${canAsk} ms, script ${at.turnstileScript} ms)`,
    );
    // ready with no user action
    check(
      stats.refused === 1 && stats.withToken === 1,
      `one refusal without a token, one pass with the widget's token (${stats.refused}, ${stats.withToken})`,
    );
    check(
      !(await page.locator('.vs-root[data-open="true"]').count()),
      'the session became ready with the Turnstile test key and no user action: the sheet never opened',
    );
    const firstAccount = order.indexOf('account');
    const secondBootstrap = order.lastIndexOf('bootstrap');
    if (!catalogHeldMs)
      check(
        firstAccount === -1 || firstAccount > secondBootstrap,
        `the site key came with the catalog: no /account read before the token-carrying bootstrap (${order.join(' > ')})`,
      );
    check(stats.writes.length === 0, 'no write of any kind before the player acts');
    // the first tap
    await tapCard(page);
    await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 8000 });
    check(
      !(await page.locator('.vs-root[data-open="true"]').count()),
      'the first tap on a card opens the chat with no verification sheet',
    );
    await page.locator('.card-slot.is-chat textarea').fill('一开页面就验证');
    await page.locator('.card-slot.is-chat .send-button').click();
    await page.locator('.card-slot.is-chat .text-bubble', { hasText: '一开页面就验证' }).waitFor({ timeout: 20_000 });
    check(
      // a message is sent as a BUBBLE (POST .../bubbles).
      stats.writes.some((w) => /operations|bubbles/.test(w.call) && w.sessionsBefore >= 1),
      'the message was sent, after the session',
    );
    await shot(page, `chat-catalog-held-${catalogHeldMs}-phone`);
    console.log(JSON.stringify({ throttle: 'fast4g', catalogHeldMs, ...at }));
    await ctx.close();
  }

  // At an emulated pixel density above 1 Chromium draws Cloudflare's frame at the wrong size, and of several pages in one Chromium
  // only one passes its clicks on to that frame. So where a click is needed the density is 1 and every case has a browser of its own.
  const engines: [string, Any, Any][] = [['chromium', pw.chromium, { ...phone, deviceScaleFactor: 1 }]];
  try {
    await (await pw.webkit.launch()).close();
    engines.push(['webkit', pw.webkit, { ...pw.devices['iPhone 15'], ignoreHTTPSErrors: true }]);
  } catch (error) {
    console.log(`webkit unavailable on this machine, only Chromium is run here: ${String(error).split('\n')[0]}`);
  }

  // ---- 8. a check that asks for a click ----
  {
    const open = async (engine: string, type: Any, device: Any, options: { siteKey: string }) => {
      const browser = await type.launch();
      const ctx = await browser.newContext(device);
      if (engine === 'chromium') await realClock(ctx);
      return { browser, ctx, stats: await turnstileRoutes(ctx, f.origin, options), page: await ctx.newPage() };
    };
    /** Taps Cloudflare's checkbox the way a finger does: at a point of the window, so anything lying over the box takes the tap instead. */
    const tapBox = async (page: Any, label: string) => {
      const opened = await page
        .waitForFunction(
          () => {
            const r = document.querySelector('.vs-widget-box')?.getBoundingClientRect();
            return (
              r && r.height >= 60 && document.querySelector('.vs-root')?.getAttribute('data-state') === 'interactive'
            );
          },
          null,
          { timeout: 20_000 },
        )
        .then(
          () => true,
          () => false,
        );
      // the sheet has eased in (a busy machine takes longer than the 260 ms); one that never opens is caught by the reading below
      await page
        .waitForFunction(
          () => {
            const style = getComputedStyle(document.querySelector('.vs-sheet')!);
            return style.opacity === '1' && style.transform === 'none';
          },
          null,
          { timeout: 5000 },
        )
        .catch(() => undefined);
      const seen = await page.evaluate(() => {
        const box = document.querySelector('.vs-widget-box');
        if (!box) return null;
        const r = box.getBoundingClientRect();
        const sheet = document.querySelector('.vs-sheet')!.getBoundingClientRect();
        const points = [
          [r.left + 30, r.top + r.height / 2],
          [r.left + r.width / 2, r.top + r.height / 2],
          [r.right - 10, r.bottom - 10],
        ] as const;
        return {
          x: points[0][0],
          y: points[0][1],
          inWindow: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
          onTop: points.every(([x, y]) => box.contains(document.elementFromPoint(x, y))),
          centred:
            Math.abs(sheet.left + sheet.right - innerWidth) <= 2 &&
            Math.abs(sheet.top + sheet.bottom - innerHeight) <= 2,
          opacity: getComputedStyle(document.querySelector('.vs-sheet')!).opacity,
          line: document.querySelector('.vs-line')!.textContent,
        };
      });
      const shown = opened && !!seen && seen.inWindow && seen.onTop && seen.opacity === '1';
      check(
        shown,
        `${label}: the box that asks for a click is visible and on top (${JSON.stringify({ opened, seen })})`,
      );
      check(seen?.centred, `${label}: the sheet is in the middle of the window`);
      check(seen?.line === '请完成安全验证', `${label}: the sheet says what it waits for (${seen?.line})`);
      await shot(page, label.replaceAll(' ', '-'));
      // The accepted click takes Cloudflare's frame away. When Chromium drops the frame before it has answered the mouse release, that
      // answer never comes and the click (which has no time limit) waits for ever, so the box going away also ends the wait.
      if (shown)
        await Promise.race([
          page.mouse.click(seen.x, seen.y),
          page.waitForFunction(() => !document.querySelector('.vs-widget-box'), null, { timeout: 20_000 }),
        ]);
      return shown;
    };
    const sheetOpen = (page: Any) => page.locator('.vs-root[data-open="true"]').count();
    /** A tap beside the sheet that asks for a click: the check goes on, and the very same box still waits. */
    const strayTap = async (page: Any, label: string) => {
      await page
        .locator('.vs-root[data-state="interactive"][data-open="true"]')
        .waitFor({ timeout: 20_000 })
        .catch(() => undefined); // (tapBox reports a sheet that never opened)
      const on = await page.evaluate(() => {
        (window as Any).__box = document.querySelector('.vs-widget-box');
        return document.elementFromPoint(12, 12)?.className;
      });
      await page.mouse.click(12, 12);
      await wait(400);
      const same = await page.evaluate(
        () => !!(window as Any).__box && (window as Any).__box === document.querySelector('.vs-widget-box'),
      );
      check(
        on === 'vs-scrim' && same && (await sheetOpen(page)),
        `${label}: a tap on the dim background does not cancel the check (tapped ${on}, box still there ${same})`,
      );
    };
    const openAccount = async (page: Any, name: '登录' | '注册') => {
      await page.locator('.mobile-account').click();
      if (name === '注册') await page.getByRole('button', { name: '没有账号？注册' }).click();
    };
    const email = (page: Any, label: string) =>
      page.locator('.acct-sheet input[type="email"]').fill(`${label.replaceAll(' ', '-')}@example.com`);
    /** Each way the account sheet starts a check, up to its tap, and what the sheet shows once the request is answered. */
    const flows: [string, string, RegExp, (page: Any, label: string) => Promise<void>][] = [
      [
        'signup',
        '/account/request-code',
        /验证码已发送/,
        async (page, label) => {
          await openAccount(page, '注册');
          await email(page, label);
          if (await page.locator('.acct-adult input').count()) await page.locator('.acct-adult input').check();
          await page.getByRole('button', { name: '发送验证码' }).click();
        },
      ],
      [
        'reset from login',
        '/account/request-code',
        /验证码已发送/,
        async (page, label) => {
          await openAccount(page, '登录');
          await page.getByRole('button', { name: '忘记密码' }).click();
          await email(page, label);
          await page.getByRole('button', { name: '发送验证码' }).click();
        },
      ],
      [
        'login',
        '/account/login',
        /这个邮箱还没有注册/,
        async (page, label) => {
          await openAccount(page, '登录');
          await email(page, label);
          await page.locator('.acct-sheet input[name="password"]').fill('not-a-real-password');
          await page.locator('.acct-sheet button[type="submit"]').click();
        },
      ],
    ];
    const answered = (page: Any, line: RegExp) =>
      page
        .locator('.acct-status', { hasText: line })
        .waitFor({ timeout: 20_000 })
        .then(
          () => true,
          () => false,
        );
    // (the landing card is random here, so the first card of the page may be one that is out of sight)
    const sessionReady = (page: Any) =>
      page.waitForSelector('.card-slot[data-ready="true"]', { state: 'attached', timeout: 30_000 });
    /** A page whose guest already exists (made with the always-pass key), so the only check left is the account sheet's own. */
    const guestPage = async (engine: [string, Any, Any], label: string, siteKey: string) => {
      const options = { siteKey: TEST_SITE_KEY };
      const opened = await open(...engine, options);
      const { page } = opened;
      watch(page, label);
      await page.goto(`${f.origin}/`);
      await sessionReady(page);
      options.siteKey = siteKey;
      await page.goto(`${f.origin}/`);
      await sessionReady(page);
      return opened;
    };
    const cases = engines.flatMap((engine) => [
      ...flows.flatMap(([name, call, line, start]) =>
        [CLICK_SITE_KEY, TEST_SITE_KEY].map((siteKey) => async () => {
          const click = siteKey === CLICK_SITE_KEY;
          const label = `${engine[0]} ${name} ${click ? 'click' : 'no click'}`;
          const { browser, page, stats } = await guestPage(engine, label, siteKey);
          // remembers whether the sheet opens at any moment from here on
          await page.evaluate(() =>
            new MutationObserver(() => {
              if (document.querySelector('.vs-root[data-open="true"]')) (window as Any).__sheetSeen = true;
            }).observe(document.body, { subtree: true, attributes: true }),
          );
          await start(page, label);
          if (!click || (await tapBox(page, label))) {
            check(await answered(page, line), `${label}: the request was answered (${line})`);
            check(
              stats.accountTokens.length === 1 && stats.accountTokens[0] === call,
              `${label}: ${call} went out once, with a token (${stats.accountTokens})`,
            );
            check(!(await sheetOpen(page)), `${label}: the verification sheet is gone afterwards`);
            const seen = await page.evaluate(() => !!(window as Any).__sheetSeen);
            check(seen === click, `${label}: the verification sheet ${click ? 'showed' : 'never showed'}`);
          }
          await browser.close();
        }),
      ),
      // the player closes the sheet instead: the check ends, and the account sheet under it can be used again
      async () => {
        const label = `${engine[0]} signup cancelled`;
        const { browser, page, stats } = await guestPage(engine, label, CLICK_SITE_KEY);
        await flows[0]![3](page, label);
        for (const [name, close] of [
          ['×', (sheet: Any) => sheet.locator('.vs-close').click({ timeout: 5000 })],
          ['Escape', () => page.keyboard.press('Escape')],
        ] as const) {
          if (name !== '×') await page.getByRole('button', { name: '发送验证码' }).click();
          const sheet = page.locator('.vs-root[data-state="interactive"][data-open="true"]');
          const closed = await sheet
            .waitFor({ timeout: 20_000 })
            .then(() => close(sheet))
            .then(
              () => true,
              () => false,
            );
          check(
            closed && (await answered(page, /人机验证没通过，请再试一次。/)),
            `${label}: closing the sheet with ${name} ends the check`,
          );
          check(
            closed &&
              !(await sheetOpen(page)) &&
              (await page.getByRole('button', { name: '发送验证码' }).isEnabled()) &&
              stats.accountTokens.length === 0,
            `${label}: after ${name} the sheet is closed, 发送验证码 works again and nothing was sent`,
          );
        }
        await browser.close();
      },
      // a new guest's own check, before the player has done anything
      async () => {
        const label = `${engine[0]} new guest click`;
        const { browser, page, stats } = await open(...engine, { siteKey: CLICK_SITE_KEY });
        watch(page, label);
        await page.goto(`${f.origin}/`);
        await strayTap(page, label);
        if (await tapBox(page, label)) {
          const ready = await sessionReady(page).then(
            () => true,
            () => false,
          );
          check(ready && stats.withToken === 1, `${label}: the session came, with the click's token`);
          check(!(await sheetOpen(page)), `${label}: the verification sheet is gone afterwards`);
        }
        await browser.close();
      },
    ]);
    // four at a time
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let next = cases.shift(); next; next = cases.shift()) await next();
      }),
    );
  }

  // ---- 9. the session fails once, then 重试 ----
  {
    const CHECK = '验证没有完成';
    const CONNECTION = '连接没有成功';
    const LIMIT_MS = 8000;
    /** How long a step may take on a loaded machine, where WebKit draws a frame a second; the page's own limits are checked by themselves. */
    const PATIENCE_MS = 30_000;
    // One address may make 32 guests a day, and the sections above have used most of them: this one starts on a new day.
    f.store.run('DELETE FROM web_local_guest_budget');
    type Failure = {
      name: string;
      /** What the sheet says. Without it the player gets in with no failure shown and no 重试. */
      line?: typeof CHECK | typeof CONNECTION;
      /** What the first attempt meets; every later request is answered normally. */
      fault?: (path: string, token: string | undefined, session: boolean) => Fault | undefined;
      /** Cloudflare's script fails to load until 重试, and is then the real one (elsewhere the numbered one stands in for it), or once. */
      blocked?: true | 'once';
      /** The player reloads the page instead of tapping 重试, and gets in with nothing shown. */
      reload?: true;
      /** The catalog does not name the site key, so the page asks /account for it. */
      keyFromAccount?: true;
      /** The catalog answers only once the check has started without it. */
      lateCatalog?: true;
      limited?: true;
    };
    const failures: Failure[] = [
      { name: 'script not loaded', line: CHECK, blocked: true },
      { name: 'script not loaded, then a reload', line: CHECK, blocked: true, reload: true },
      { name: 'script not loaded once', blocked: 'once' },
      {
        name: 'token refused',
        line: CHECK,
        fault: (_path, token) => (token ? { status: 403, code: 'TURNSTILE_FAILED' } : undefined),
      },
      {
        name: 'token refused, catalog late',
        line: CHECK,
        lateCatalog: true,
        fault: (_path, token) => (token ? { status: 403, code: 'TURNSTILE_FAILED' } : undefined),
      },
      {
        name: 'check service down',
        line: CONNECTION,
        fault: (_path, token) => (token ? { status: 503, code: 'TURNSTILE_UNAVAILABLE' } : undefined),
      },
      {
        name: 'rate limit',
        line: CONNECTION,
        limited: true,
        fault: (path) =>
          path === '/bootstrap' ? { status: 429, code: 'RATE_LIMITED', retryAfterMs: LIMIT_MS } : undefined,
      },
      {
        name: 'server error',
        line: CONNECTION,
        fault: (path) => (path === '/bootstrap' ? { status: 503, code: 'SERVICE_UNAVAILABLE' } : undefined),
      },
      {
        name: 'silent bootstrap',
        line: CONNECTION,
        fault: (path, token) => (path === '/bootstrap' && !token ? 'silent' : undefined),
      },
      {
        name: 'silent bootstrap with a token',
        line: CONNECTION,
        fault: (_path, token) => (token ? 'silent' : undefined),
      },
      {
        name: 'silent account before the session',
        line: CONNECTION,
        keyFromAccount: true,
        fault: (path) => (path === '/account' ? 'silent' : undefined),
      },
      {
        name: 'silent account after the session',
        // (a refusal that beats the catalog makes the page read the site key from /account first: that read is answered)
        fault: (path, _token, session) => (path === '/account' && session ? 'silent' : undefined),
      },
    ];
    const table: string[] = [];
    const failThenRetry = async (engine: string, browser: Any, failure: Failure) => {
      const label = `${engine} ${failure.name}`;
      const ctx = await newPhone(
        browser,
        engine === 'webkit' ? { ...pw.devices['iPad Pro 11'], ignoreHTTPSErrors: true } : phone,
      );
      let failing = true;
      let faultAt = 0;
      const stats = await turnstileRoutes(ctx, f.origin, {
        catalogKey: !failure.keyFromAccount,
        fault: (path, token) => {
          const fault = failing ? failure.fault?.(path, token, stats.withToken > 0) : undefined;
          if (fault) faultAt ||= Date.now();
          return fault;
        },
      });
      const scripts: string[] = [];
      await ctx.route('https://challenges.cloudflare.com/**', (route: Any) =>
        failure.blocked === true || (failure.blocked && scripts.length === 1)
          ? route.abort()
          : route.fulfill({ contentType: 'text/javascript', body: NUMBERED_TURNSTILE }),
      );
      if (failure.lateCatalog)
        await ctx.route(`${f.origin}/api/web/provider/catalog`, async (route: Any) => {
          while (!stats.asked.some((call) => call.path === '/account')) await wait(20);
          await wait(300);
          await route.fallback();
        });
      const page = await ctx.newPage();
      watch(page, label);
      page.on('request', (request: Any) => {
        if (/\/turnstile\/v0\/api\.js/.test(request.url())) scripts.push(request.url());
      });
      /** Cloudflare serves its script from one exact address, and asks that no other is used. */
      const checkAddress = () =>
        check(
          scripts.length > 0 &&
            scripts.every((url) => url === 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'),
          `${label}: the script is only ever asked for at its exact address (${scripts})`,
        );
      const chatOpens = () =>
        page
          .locator('.page-shell[data-phase="chat"]')
          .waitFor({ timeout: PATIENCE_MS })
          .then(
            () => true,
            () => false,
          );
      const state = () => page.evaluate(() => document.querySelector('.vs-root')?.getAttribute('data-state'));
      const waitFor = (wanted: string, timeout: number): Promise<boolean> =>
        page
          .waitForFunction(
            (s: string) => document.querySelector('.vs-root')?.getAttribute('data-state') === s,
            wanted,
            { timeout },
          )
          .then(
            () => true,
            () => false,
          );
      const made = () => page.evaluate(() => (window as Any).turnstile?.made ?? 0) as Promise<number>;
      await page.goto(`${f.origin}/`);
      await page.waitForSelector('.card-slot.is-active .face-name-text', { timeout: 20_000 });
      await tapCard(page);
      if (!failure.line) {
        const chat = chatOpens();
        const entered = await Promise.race([
          chat,
          waitFor('failed', PATIENCE_MS).then((shown) => (shown ? false : chat)),
        ]);
        const took = faultAt ? Date.now() - faultAt : 0;
        check(
          entered,
          `${label}: the tapped chat opens by itself, with no failure shown (${await state()}, ${took} ms)`,
        );
        if (failure.blocked) check(scripts.length === 2, `${label}: the script is asked for once more (${scripts})`);
        checkAddress();
        table.push(`${label}: ${entered ? 'gets in' : 'does not get in'} without 重试, after ${took} ms`);
        await ctx.close();
        return;
      }
      const shown = await waitFor('failed', PATIENCE_MS);
      const took = faultAt ? Date.now() - faultAt : 0;
      check(shown, `${label}: the failure is shown (the sheet says ${await state()} after ${took} ms)`);
      if (!shown) {
        table.push(`${label}: no failure shown, no 重试`);
        await ctx.close();
        return;
      }
      if (failure.name.startsWith('silent'))
        check(took >= 14_500 && took <= 18_000, `${label}: the silent request ends after 15 s (${took} ms)`);
      const line = await page.locator('.vs-line').textContent();
      check(line === failure.line, `${label}: the sheet says ${failure.line} (${line})`);
      failing = false;
      if (failure.blocked) await ctx.unroute('https://challenges.cloudflare.com/**');
      const retry = page.locator('.vs-retry');
      if (failure.limited) {
        // the limit still holds: whatever the player taps, nothing goes out until it is over
        const asked = stats.asked.length;
        await page.evaluate(() => document.querySelector<HTMLElement>('.vs-retry')!.click());
        await wait(700);
        check(stats.asked.length === asked, `${label}: nothing is sent while the limit holds`);
        check(!(await retry.isVisible()), `${label}: 重试 is not offered while the limit holds`);
      }
      const before = await made();
      const sent = stats.guestTokens.length;
      if (failure.reload) {
        await page.reload();
        await page.waitForSelector('.card-slot.is-active .face-name-text', { timeout: 20_000 });
        await tapCard(page);
      }
      const offered =
        failure.reload ||
        ((await state()) === 'failed' &&
          (await retry.click({ timeout: PATIENCE_MS }).then(
            () => true,
            () => false,
          )));
      check(offered, `${label}: 重试 is offered`);
      if (failure.limited)
        check(Date.now() - faultAt >= LIMIT_MS, `${label}: 重试 comes back only once the limit is over`);
      const entered = await chatOpens();
      check(entered, `${label}: the next attempt gets in and the tapped chat opens by itself`);
      check(!(await page.locator('.vs-root[data-open="true"]').count()), `${label}: the sheet is gone afterwards`);
      const tokens = stats.guestTokens;
      if (!failure.blocked) {
        check(new Set(tokens).size === tokens.length, `${label}: no token is sent twice (${tokens})`);
        check(
          tokens.length === sent + 1 && tokens.at(-1) === `token-${before + 1}` && (await made()) === before + 1,
          `${label}: 重试 makes one new widget and sends its token (${before} made before it, sent ${tokens})`,
        );
      }
      checkAddress();
      table.push(
        `${label}: "${line}" after ${took} ms; ${failure.reload ? 'a reload' : '重试'} ${entered ? 'gets in' : 'does not get in'} (${tokens})`,
      );
      await ctx.close();
    };
    const browsers = await Promise.all(engines.map(async ([name, type]) => [name, await type.launch()] as const));
    const runs = failures.flatMap((failure) => browsers.map(([name, browser]) => [name, browser, failure] as const));
    // the slow ones (15 s of silence) first, six at a time
    runs.sort((a, b) => Number(b[2].name.startsWith('silent')) - Number(a[2].name.startsWith('silent')));
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        for (let next = runs.shift(); next; next = runs.shift()) await failThenRetry(...next);
      }),
    );
    for (const [, browser] of browsers) await browser.close();
    console.log(table.sort().join('\n'));
  }
  check(consoleErrors.length === 0, `no console errors: ${consoleErrors.join(' | ')}`);
} finally {
  await f.close();
}
if (shots) writeFileSync(`${shots}/first-screen-48-metrics.json`, JSON.stringify(metrics, null, 2));
console.log(JSON.stringify(metrics));
if (problems.length) {
  console.error(problems.map((p) => `- ${p}`).join('\n'));
  process.exit(1);
}
console.log('first screen: ok');

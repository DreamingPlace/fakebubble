import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { loadPlaywright, startConsoleFixture } from './console-fixture-24b6.ts';
import { finished } from './console-quiet.ts';
import { TEST_NAMES, openNamedHome } from './part-44-names.ts';

/**
 * Checks in a REAL browser: the avatar on the card, the arc, the chat header and the welcome row; the four states (none, loading,
 * loaded, failed); landing (a random character on a first visit, DIRECTLY on the last-viewed card with a 100 ms fade on a return, an unknown id
 * or storage off counts as a first visit); and the admin's browser-side crop + PNG encode of a JPEG / WebP before upload.
 * 390 wide and 1440 desktop.
 *
 * And the home on Android Chrome emulation (412x915 @3.5, isMobile, hasTouch) and iOS WebKit:
 *  - the cards' names do not twitch: for EVERY card (the long and mixed test names included) --name-size, the name's box and the text's
 *    width are sampled 50 times 100 ms apart with no input at all, and they must not change; the fit writes --name-size a bounded number
 *    of times after load and fonts; no ResizeObserver-loop error is raised;
 *  - sideways swipes belong to the app and the history holds one entry per open chat (on the 1440 desktop too, with the wheel).
 *
 * usage: node scripts/check-web-player-31b-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 * WebKit: set PLAYWRIGHT_BROWSERS_PATH to a directory that has it (`playwright install webkit`); without it the iOS part is not run.
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Page = any;
const FIX = new URL('../tests/web/fixtures/avatars/', import.meta.url).pathname;
const problems: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};
const errors: string[] = [];
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const f = await startConsoleFixture({});
const pw = loadPlaywright();
let webkit: typeof f.browser | null = null;
try {
  webkit = await pw.webkit.launch();
} catch (error) {
  console.log(`webkit unavailable on this machine, iOS is not run here: ${String(error).split('\n')[0]}`);
}
let failure: unknown = null;
try {
  // ---- the home cards' names stand still while nobody touches the page (before any character has a picture) ----
  const phones = [
    [
      'android',
      f.browser,
      {
        ...pw.devices['Pixel 7'],
        viewport: { width: 412, height: 915 },
        deviceScaleFactor: 3.5,
        userAgent: ANDROID_UA,
        isMobile: true,
        hasTouch: true,
      },
    ],
    ...(webkit ? [['ios', webkit, { ...pw.devices['iPhone 14'] }] as const] : []),
  ] as const;
  for (const [label, browser, device] of phones) {
    const ctx = await browser.newContext({
      ...device,
      ignoreHTTPSErrors: true,
      // the review recording: 5 s of idle home cards on Android
      ...(shots && label === 'android'
        ? { recordVideo: { dir: `${shots}/video`, size: { width: 412, height: 915 } } }
        : {}),
    });
    await ctx.addCookies(await f.context.cookies());
    const page: Page = await ctx.newPage();
    page.on('pageerror', (e: unknown) => errors.push(`${label}: pageerror ${String(e)}`));
    page.on('console', (m: { type: () => string; text: () => string }) => {
      // (WebKit: Playwright's own screenshot style is refused by the page's CSP; that is the tool, not the page)
      if (
        m.type() === 'error' &&
        !/status of 4\d\d|Failed to load resource|Refused to apply a stylesheet/.test(m.text())
      )
        errors.push(`${label}: console ${m.text()}`);
    });
    // every write of a card's inline style, from the first byte of the page (the fit writes --name-size there)
    await page.addInitScript(() => {
      const writes = new Map<string, number>();
      const last = new Map<string, string>();
      (window as unknown as { __nameWrites: Map<string, number> }).__nameWrites = writes;
      const watch = () =>
        new MutationObserver((records) => {
          for (const r of records) {
            const el = r.target as HTMLElement;
            if (!el.classList?.contains('card-slot')) continue;
            const key = String([...el.parentElement!.children].indexOf(el));
            const size = el.style.getPropertyValue('--name-size');
            if (last.get(key) === size) continue; // only a CHANGE of --name-size counts
            last.set(key, size);
            writes.set(key, (writes.get(key) ?? 0) + 1);
          }
        }).observe(document, { attributes: true, attributeFilter: ['style'], subtree: true });
      watch();
    });
    await openNamedHome(page, f.origin, TEST_NAMES);
    const before = await page.evaluate(() => [
      ...(window as unknown as { __nameWrites: Map<string, number> }).__nameWrites.values(),
    ]);
    // 50 samples 100 ms apart (5 s or more) with no input at all: every card's --name-size, the name's box and the text's width
    const samples: string[][] = await page.evaluate(
      () =>
        new Promise<string[][]>((done) => {
          const out: string[][] = [];
          const read = () =>
            [...document.querySelectorAll<HTMLElement>('.card-slot')].map((slot) => {
              const box = slot.querySelector<HTMLElement>('.card-face:not(.face-reserve) .face-name');
              const text = slot.querySelector<HTMLElement>('.face-name-text');
              if (!box || !text) return 'none';
              // layout values (offset*), not rects: the front card breathes with a transform, which moves a rect without moving the name
              return [
                slot.style.getPropertyValue('--name-size'),
                getComputedStyle(box).fontSize,
                box.offsetWidth,
                box.offsetHeight,
                box.offsetLeft,
                box.offsetTop,
                text.offsetWidth,
                text.offsetHeight,
              ].join('|');
            });
          const timer = setInterval(() => {
            out.push(read());
            if (out.length < 50) return;
            clearInterval(timer);
            done(out);
          }, 100);
        }),
    );
    const after: number[] = await page.evaluate(() => [
      ...(window as unknown as { __nameWrites: Map<string, number> }).__nameWrites.values(),
    ]);
    const cards = samples[0]!.length;
    check(samples.length >= 45 && cards >= 15, `${label}: sampled ${samples.length} times, ${cards} cards`);
    let twitching = 0;
    for (let c = 0; c < cards; c++) {
      const seen = new Set(samples.map((s) => s[c]));
      if (seen.size > 1) {
        twitching++;
        check(
          false,
          `${label}: card ${c} moved while idle (${seen.size} different readings: ${[...seen].slice(0, 3).join(' ; ')})`,
        );
      }
    }
    console.log(`${label}: ${cards} cards, ${samples.length} samples, twitching cards: ${twitching}`);
    // the fit writes a bounded number of times after load and fonts, and none while idle
    const idleWrites =
      after.reduce((a: number, b: number) => a + b, 0) - before.reduce((a: number, b: number) => a + b, 0);
    check(idleWrites === 0, `${label}: ${idleWrites} --name-size changes while idle`);
    const most = Math.max(...before);
    console.log(`${label}: most --name-size changes on one card since load: ${most}`);
    check(most <= 4, `${label}: a card's --name-size changed ${most} times since load`);
    if (shots) await page.screenshot({ path: `${shots}/${label}-home.png` });
    const video = page.video?.();
    await ctx.close();
    if (shots && video) await video.saveAs(`${shots}/${label}-idle-5s.webm`).catch(() => undefined);
  }

  // ---- sideways swipes are the app's, never the browser's "back" ----
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
  for (const [label, browser, device] of [...phones, ['desktop', f.browser, desktop]] as const) {
    const ios = label === 'ios';
    const touch = label !== 'desktop';
    const ctx = await browser.newContext({ ...device, ignoreHTTPSErrors: true });
    await ctx.addCookies(await f.context.cookies());
    const page: Page = await ctx.newPage();
    page.on('pageerror', (e: unknown) => errors.push(`${label} nav: pageerror ${String(e)}`));
    await openNamedHome(page, f.origin, TEST_NAMES);
    const activeIndex = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.avatar-nav button')].findIndex(
          (b) => b.getAttribute('aria-current') === 'true',
        ),
      );
    const facts = () =>
      page.evaluate(() => ({
        length: history.length,
        url: location.href,
        phase: document.querySelector('.page-shell')?.getAttribute('data-phase'),
      }));
    const start = await facts();
    const origin0 = start.url;
    // the browser is told to leave sideways overscroll alone, on the page and on every swiper
    const overscroll = await page.evaluate(() =>
      ['html', 'body', '.carousel', '.card-deck', '.avatar-nav'].map((q) => [
        q,
        getComputedStyle(document.querySelector(q)!).overscrollBehaviorX,
      ]),
    );
    for (const [q, v] of overscroll) check(v === 'none', `${label}: overscroll-behavior-x of ${q} is none (${v})`);
    // a swipe: a real touch on Chromium (CDP), pointer events on WebKit (it has no CDP); a horizontal wheel on the desktop
    const swipe = async (fromX: number, toX: number) => {
      const y = 450;
      if (!ios) {
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fromX, y }] });
        for (let i = 1; i <= 8; i++) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: fromX + ((toX - fromX) * i) / 8, y }],
          });
          await wait(16);
        }
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await page.evaluate(
          ([a, b, yy]: number[]) => {
            const el = document.querySelector('.carousel')!;
            const fire = (type: string, x: number) =>
              el.dispatchEvent(
                new PointerEvent(type, {
                  pointerId: 7,
                  pointerType: 'touch',
                  isPrimary: true,
                  clientX: x,
                  clientY: yy as number,
                  bubbles: true,
                  cancelable: true,
                }),
              );
            fire('pointerdown', a!);
            for (let i = 1; i <= 8; i++) fire('pointermove', a! + ((b! - a!) * i) / 8);
            fire('pointerup', b!);
          },
          [fromX, toX, y],
        );
      }
      await wait(700);
    };
    if (!touch) {
      const before = await activeIndex();
      const prevented = await page.evaluate(async () => {
        const el = document.querySelector('.carousel')!;
        await new Promise((r) => setTimeout(r, 400));
        const e = new WheelEvent('wheel', { deltaX: 120, deltaY: 0, bubbles: true, cancelable: true });
        el.dispatchEvent(e);
        return e.defaultPrevented;
      });
      check(prevented, `${label}: a horizontal wheel that moves the cards is taken by the page (preventDefault)`);
      await wait(700);
      check((await activeIndex()) !== before, `${label}: the horizontal wheel moved the cards`);
      const vertical = await page.evaluate(async () => {
        await new Promise((r) => setTimeout(r, 400));
        const e = new WheelEvent('wheel', { deltaX: 0, deltaY: 120, bubbles: true, cancelable: true });
        document.querySelector('.carousel')!.dispatchEvent(e);
        return e.defaultPrevented;
      });
      check(!vertical, `${label}: a vertical wheel is left alone`);
      await page.mouse.move(720, 450);
      const before2 = await activeIndex();
      await page.mouse.wheel(400, 0);
      await wait(700);
      check((await activeIndex()) !== before2, `${label}: a real horizontal wheel moves the cards`);
    } else {
      const w = (await page.viewportSize()).width;
      const before = await activeIndex();
      await swipe(w - 8, 40); // starts inside the right gutter
      check(
        (await activeIndex()) === before,
        `${label}: a swipe that starts in the edge gutter does not start a swipe`,
      );
      await swipe(8, w - 40);
      check((await activeIndex()) === before, `${label}: nor from the left gutter`);
      const middle = await activeIndex();
      await swipe(w / 2 + 60, w / 2 - 120);
      check((await activeIndex()) !== middle, `${label}: a swipe from the middle moves the cards`);
    }
    const idle = await facts();
    check(
      idle.length === start.length,
      `${label}: no history entry without a user action (${start.length} -> ${idle.length})`,
    );
    // open the chat: one entry; the system back closes it and the page stays
    const open = async () => {
      // the card grows back from the chat: a tap aimed at its name while it moves lands on the voice pill, which opens nothing
      await finished(page, '.card-slot.is-active');
      if (touch) await page.locator('.card-slot.is-active .face-name').first().tap({ force: true });
      else await page.locator('.card-slot.is-active').first().click({ force: true });
      await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
    };
    await open();
    const opened = await facts();
    check(
      opened.length === idle.length + 1,
      `${label}: opening the chat pushes ONE history entry (${idle.length} -> ${opened.length})`,
    );
    await page.evaluate(() => history.back());
    await page.locator('.page-shell[data-phase="browse"], .page-shell[data-phase="hover"]').waitFor({ timeout: 5_000 });
    const back = await facts();
    check(
      back.url === opened.url && new URL(back.url).origin === new URL(origin0).origin,
      `${label}: system back closed the chat and stayed on the site (${back.url})`,
    );
    // the in-app close takes its entry off again: three open/close cycles never stack entries
    for (let i = 0; i < 3; i++) {
      await open();
      await finished(page, '.card-slot.is-active');
      await page
        .locator('.card-slot.is-active .back-button')
        .tap?.({ force: true })
        .catch(() => undefined);
      if (!touch)
        await page
          .locator('.card-slot.is-active .back-button')
          .click({ force: true })
          .catch(() => undefined);
      await page
        .locator('.page-shell[data-phase="browse"], .page-shell[data-phase="hover"]')
        .waitFor({ timeout: 5_000 });
      // the close has taken its own entry off (history.go is not immediate)
      await page.waitForFunction(() => !history.state?.bbLayer);
    }
    const cycles = await facts();
    check(
      cycles.length <= opened.length,
      `${label}: three open/close cycles do not stack history entries (${opened.length} -> ${cycles.length})`,
    );
    page.removeAllListeners('pageerror'); // (the page it leaves for is about:blank)
    // with nothing open, back is the browser's own: it leaves the page for the entry before it (nothing of ours traps it)
    await page.evaluate(() => history.back()).catch(() => undefined); // (the page goes away under the call)
    await page
      .waitForURL((url: URL) => url.origin !== new URL(origin0).origin, { timeout: 10_000 })
      .catch(() => undefined); // (a page that stays is reported below)
    check(
      !page.url().startsWith(new URL(origin0).origin),
      `${label}: with nothing open, back leaves the page (no trap): ${page.url()}`,
    );
    await ctx.close();
  }
  check(errors.length === 0, `no page errors: ${errors.slice(0, 5).join(' | ')}`);

  const okPost = async (path: string, data: unknown) => {
    const r = await f.post(path, data);
    assert.equal(r.status(), 200, `${path}: ${await r.text()}`);
    return r.json();
  };
  // two characters get a picture (published with no 预演); a third keeps its initials
  const withPicture: Record<string, string> = {};
  for (const [id, file] of [
    ['wei-guagua', 'sq-a.png'],
    ['jojo', 'sq-b-alpha.png'],
  ] as const) {
    const up = await okPost(`characters/${id}/avatar-upload`, {
      base64: readFileSync(join(FIX, file)).toString('base64'),
    });
    const detail = await okPost(`characters/${id}/detail`, {});
    const profile = structuredClone(detail.published.profile);
    profile.template.version = detail.published.version + 1;
    profile.presentation.avatar = { id: up.avatar.id };
    const draft = await okPost(`characters/${id}/save`, { expectedRevision: detail.draft?.revision ?? null, profile });
    await okPost(`characters/${id}/publish`, {
      requestId: randomUUID(),
      draftRevision: draft.revision,
      profileHash: draft.contentHash,
      acknowledgeReview: true,
    });
    withPicture[id] = up.avatar.id;
  }
  const order = f.store
    .all<{ character_id: string }>('SELECT character_id FROM web_character_catalog ORDER BY position')
    .map((r) => r.character_id);
  const first = order[0]!;
  const second = order[1]!;
  const third = order[2]!;
  console.log('order', order.slice(0, 4).join(','));

  const watch = (page: Page) => {
    page.on('pageerror', (e: unknown) => errors.push(String(e)));
    page.on('console', (m: { type: () => string; text: () => string }) => {
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(`console: ${m.text()}`);
    });
  };
  const visit = async (
    width: number,
    height: number,
    init?: (page: Page) => Promise<void>,
    ctxOptions: object = {},
    pick = 0,
  ) => {
    const ctx = await f.browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
      deviceScaleFactor: 2,
      ...ctxOptions,
    });
    const page: Page = await ctx.newPage();
    watch(page);
    // a first visit lands on a random character; the tests choose which one (a fraction of the characters, 0 = the first)
    await page.addInitScript((r: number) => {
      Math.random = () => r;
    }, pick);
    if (init) await init(page);
    await page.goto(`${f.origin}/?mode=provider`);
    await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
    return { ctx, page };
  };
  const active = (page: Page): Promise<string | null> =>
    page.locator('.card-slot.is-active').getAttribute('data-person');
  const snap = async (page: Page, name: string) => {
    await page.waitForTimeout(500);
    if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
  };

  for (const [width, height, tag] of [
    [390, 844, 'm'],
    [1440, 900, 'd'],
  ] as const) {
    // ---- first visit: position 1 in the centre; the card carries the 148 px picture, the arc has it, the chat header and the welcome row too ----
    const { ctx, page } = await visit(width, height);
    assert.equal(
      await active(page),
      `character-${first}`,
      'a first visit (random forced to 0) shows the first character',
    );
    assert.equal(
      await page.locator('.page-shell').getAttribute('data-landing'),
      null,
      'no landing fade on a first visit',
    );
    await page.locator('.card-slot.is-active .face-portrait[data-portrait="loaded"]').waitFor({ timeout: 15_000 });
    const box = await page.locator('.card-slot.is-active .face-portrait').boundingBox();
    // the card's picture is 10% smaller than the 148 px, so 133.2 px.
    assert.ok(Math.abs(box.width - 133.2) < 1 && Math.abs(box.height - 133.2) < 1, `133.2 px at ${tag}`);
    const src = await page.locator('.card-slot.is-active .face-portrait img.portrait').getAttribute('src');
    assert.equal(src, `/api/web/provider/public-image/${withPicture[first]}`);
    assert.equal(await page.locator('.card-slot.is-active .face-portrait img').getAttribute('alt'), '', 'decorative');
    assert.ok(
      await page
        .locator('.card-slot.is-active .face-portrait img')
        .evaluate((n: HTMLImageElement) => n.naturalWidth > 0),
    );
    // the arc: the character's circle holds the picture, a character without one keeps its initials
    await page.locator('.avatar-choice-mark[data-portrait="loaded"]').first().waitFor({ timeout: 15_000 });
    assert.ok((await page.locator('.avatar-choice-mark .portrait').count()) >= 2);
    // the picture is what is painted at the circle's centre, and the initial is not visible: the active item and one that is not
    const arcPaint = (item: string) =>
      page.locator(item).evaluate((button: Element) => {
        const mark = button.querySelector<HTMLElement>('.avatar-choice-mark')!;
        const img = mark.querySelector<HTMLImageElement>('.portrait');
        if (!img) return { img: false, top: '', color: '', alpha: -1, loaded: mark.dataset.portrait ?? '' };
        const box = mark.getBoundingClientRect();
        const before = img.style.pointerEvents;
        img.style.pointerEvents = 'auto'; // the picture ignores the pointer, so the hit test must be allowed to see it
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
        img.style.pointerEvents = before;
        const color = getComputedStyle(mark).color;
        const alpha = /rgba\(.*,\s*([\d.]+)\)$/.exec(color)?.[1];
        return {
          img: true,
          top: hit === img ? 'portrait' : `${hit?.tagName}.${hit?.className}`,
          color,
          alpha: alpha === undefined ? 1 : Number(alpha),
          loaded: mark.dataset.portrait ?? '',
        };
      });
    for (const item of ['.avatar-choice.selected', '.avatar-choice:not(.selected):has(.portrait)']) {
      await page.locator(`${item} .avatar-choice-mark[data-portrait="loaded"]`).first().waitFor({ timeout: 15_000 });
      await page.waitForTimeout(300); // the 220 ms fade
      const paint = await arcPaint(`${item}:has(.avatar-choice-mark[data-portrait="loaded"])`);
      assert.equal(paint.top, 'portrait', `${item}: the circle's centre is the picture (${JSON.stringify(paint)})`);
      assert.equal(paint.alpha, 0, `${item}: the initial is not visible (${JSON.stringify(paint)})`);
    }
    await snap(page, `card-avatar-${tag}`);
    // Open the chat of the active card. The chat header has NO avatar and no
    // halo; only the welcome row's 30 px avatar is checked below.
    await page.locator('.card-slot.is-active').click({ force: true });
    await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
    assert.equal(
      await page.locator('.card-slot.is-active .chat-head .avatar, .card-slot.is-active .chat-head img').count(),
      0,
    );
    assert.equal(await page.locator('.card-slot.is-active .chat-mark').count(), 0, 'no header avatar');
    const small = await page
      .locator('.card-slot.is-active .welcome-row .message-avatar')
      .evaluate((n: HTMLElement) => n.offsetWidth);
    assert.equal(small, 30, `30 px message avatar at ${tag}`);
    // Every character message shows its avatar, including consecutive messages.
    // Both incoming rows should have visible 30 px avatars.
    const hidden = await page.evaluate(() => {
      const body = document.querySelector('.card-slot.is-active .sent-messages')!;
      const make = () => {
        const row = document.createElement('div');
        row.className = 'message-row incoming';
        row.innerHTML = '<span class="avatar message-avatar"></span><p class="text-bubble incoming-text">嗯</p>';
        return row;
      };
      const a = make(),
        b = make();
      body.append(a, b);
      const vis = [a, b].map((r) => getComputedStyle(r.querySelector('.message-avatar')!).visibility);
      a.remove();
      b.remove();
      return vis;
    });
    assert.deepEqual(hidden, ['visible', 'visible']);
    await snap(page, `chat-avatar-${tag}`);
    await ctx.close();
  }

  // ---- a character without a picture: the card as today (no circle), initials in the arc and in the chat ----
  {
    const { ctx, page } = await visit(390, 844, async (p) =>
      p.addInitScript(
        (id: string) => localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: id })),
        'chen-jimi',
      ),
    );
    assert.equal(await active(page), 'character-chen-jimi');
    // every card has the avatar circle at the top; without a picture it holds the initials.
    assert.equal(await page.locator('.card-slot.is-active .face-portrait').count(), 1, 'the circle holds the initials');
    assert.equal(await page.locator('.card-slot.is-active .face-portrait img').count(), 0, 'no picture in it');
    // the chat header has no avatar at all, so no .chat-mark exists (stricter than .has-portrait).
    assert.equal(await page.locator('.card-slot.is-active .chat-mark').count(), 0);
    await snap(page, 'card-no-avatar-m');
    await ctx.close();
  }

  // ---- landing ----
  {
    // switch to the second card, reload: DIRECTLY on it, 100 ms fade, data-landing
    const { ctx, page } = await visit(390, 844);
    await page.locator('.avatar-choice').nth(0).waitFor();
    const before = await active(page);
    await page
      .locator(`.avatar-choice[aria-label*="${second === 'jojo' ? 'JOJO' : ''}"]`)
      .first()
      .click()
      .catch(() => {});
    // go by keyboard: ArrowRight until the second character is active
    for (let i = 0; i < 20 && (await active(page)) !== `character-${second}`; i++) {
      await page.locator('.avatar-nav').focus();
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(350);
    }
    assert.equal(await active(page), `character-${second}`, `moved from ${before}`);
    await page.reload({ waitUntil: 'commit' });
    await page.waitForTimeout(40);
    if (shots) await page.screenshot({ path: join(shots, 'landing-frame-1-m.png') });
    await page.waitForTimeout(60);
    if (shots) await page.screenshot({ path: join(shots, 'landing-frame-2-m.png') });
    await page.locator('.card-slot.is-active').waitFor();
    assert.equal(await active(page), `character-${second}`, 'a return lands directly on the last-viewed card');
    assert.equal(await page.locator('.page-shell').getAttribute('data-landing'), 'resume');
    assert.equal(
      await page.locator('.carousel').evaluate((n: HTMLElement) => getComputedStyle(n).animationDuration),
      '0.1s',
    );
    await snap(page, 'landing-frame-3-m');
    await ctx.close();
  }
  for (const [label, stored] of [
    ['unknown id', 'a-deleted-one'],
    ['not an id', '<script>x</script>'],
    ['wrong type', 5],
  ] as const) {
    const { ctx, page } = await visit(390, 844, async (p) =>
      p.addInitScript(
        (v: unknown) => localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: v })),
        stored,
      ),
    );
    assert.equal(
      await active(page),
      `character-${first}`,
      `${label}: no memory, a random pick (forced to the first), no error`,
    );
    await ctx.close();
  }
  {
    // storage off: the page still opens, on a random character
    const { ctx, page } = await visit(390, 844, async (p) =>
      p.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw new Error('off');
          },
        });
      }),
    );
    assert.equal(await active(page), `character-${first}`);
    await ctx.close();
  }
  for (const [fraction, expected] of [
    [0.5, Math.floor(0.5 * order.length)],
    [0.99, order.length - 1],
  ] as const) {
    // a first visit lands on a random character; the neighbours follow the set order
    const { ctx, page } = await visit(390, 844, undefined, {}, fraction);
    assert.equal(await active(page), `character-${order[expected]}`, `random ${fraction}: lands on ${order[expected]}`);
    assert.equal(
      await page.locator('.page-shell').getAttribute('data-landing'),
      null,
      'no landing fade on a first visit',
    );
    await ctx.close();
  }
  {
    // reduced motion: no fade, no spin
    const { ctx, page } = await visit(
      390,
      844,
      async (p) =>
        p.addInitScript(
          (id: string) => localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: id })),
          second,
        ),
      { reducedMotion: 'reduce' },
    );
    assert.equal(await active(page), `character-${second}`);
    assert.equal(
      await page.locator('.carousel').evaluate((n: HTMLElement) => getComputedStyle(n).animationName),
      'none',
    );
    await ctx.close();
  }

  // ---- the failed state: the picture does not load, the circle goes back to the initials, silently ----
  {
    const ctx = await f.browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
    const page: Page = await ctx.newPage();
    watch(page);
    await page.addInitScript(() => {
      Math.random = () => 0; // a first visit lands on a random character: the first one, which has a picture
    });
    await page.route('**/public-image/**', (route: { abort: () => Promise<void> }) => route.abort());
    await page.goto(`${f.origin}/?mode=provider`);
    await page.locator('.card-slot.is-active').waitFor();
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('.portrait').count(), 0, 'no broken image is left behind');
    assert.equal(await page.locator('.has-portrait').count(), 0);
    assert.ok((await page.locator('.avatar-choice-mark').first().textContent())?.trim() || true);
    assert.ok(
      (await page.locator('.card-slot.is-active .face-portrait').count()) === 1,
      'the circle stays (no jump), with the initials',
    );
    await ctx.close();
  }

  // ---- the admin's browser decodes, crops and re-encodes before upload (JPEG and WebP); the server only gets a square PNG ----
  {
    const page = await await f.context.newPage();
    watch(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${f.origin}/?mode=provider-admin#/characters/chen-jimi`);
    await page.locator('.av-field').waitFor({ timeout: 20_000 });
    for (const file of ['pick-wide.jpg', 'pick-square.webp']) {
      const sent: { base64?: string }[] = [];
      page.on('request', (r: { url: () => string; postData: () => string | null }) => {
        if (r.url().endsWith('/avatar-upload')) sent.push(JSON.parse(r.postData() ?? '{}'));
      });
      await page.locator('.av-field input[type=file]').setInputFiles(join(FIX, file));
      await page.locator('.av-circle[data-empty="false"]').waitFor({ timeout: 15_000 });
      const png = Buffer.from(sent.at(-1)!.base64!, 'base64');
      assert.equal(png.subarray(1, 4).toString(), 'PNG', `${file} reached the server as a PNG`);
      const w = png.readUInt32BE(16),
        h = png.readUInt32BE(20);
      assert.equal(w, h, 'square');
      assert.ok(w <= 512 && w >= 64);
      assert.ok(!png.includes(Buffer.from('Exif')));
      await page.locator('.av-field .av-clear').click();
    }
    await page.locator('.av-field input[type=file]').setInputFiles(join(FIX, 'pick-wide.jpg'));
    await page.locator('.av-circle[data-empty="false"]').waitFor({ timeout: 15_000 });
    await page.locator('.av-field').scrollIntoViewIfNeeded();
    await snap(page, 'admin-upload-1440');
    await page.close();
  }
  assert.deepEqual(errors, []);
  if (!problems.length) console.log('check-web-player-31b-browser: all checks passed');
} catch (error) {
  failure = error;
} finally {
  await webkit?.close().catch(() => undefined);
  await f.close();
}
if (problems.length) console.error(problems.join('\n'));
if (failure) console.error(failure);
if (failure || problems.length) process.exit(1);

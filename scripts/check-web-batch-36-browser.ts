import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NOW, startConsoleFixture, loadPlaywright } from './console-fixture-24b6.ts';

/**
 * Checks in REAL browsers (Android Chrome emulation and iOS WebKit with touch, and a desktop), on the console fixture:
 *   - three bubbles typed one after another are stored one by one and answered by ONE turn (one reply, one operation followed); the
 *     header stays the nickname while she collects and says 「正在讲话中」 only while she replies; her avatar and the player's sit on the top
 *     line of their bubble;
 *   - a long press on her voice message opens the ONE menu with 引用 · 分享为卡片 · 👍 · 👎; there is no 分享 icon beside any bubble;
 *   - 引用 puts the bubble in the composer (✕), the sent bubble shows the quote above it and the request names the quoted message, a tap on
 *     the quote scrolls to the original;
 *   - 👎 asks 语音 or 内容, the rated mark sits outside the bubble at its bottom-right corner with its bottom on the bubble's bottom
 *     edge, a second 👎 removes it; 分享为卡片 opens the share sheet;
 *   - a voice message that is PLAYING keeps playing through the long press, the menu, the quote, the rating and the sending;
 *   - 重新开始 is the last entry of the ⋯ menu; 取消 changes nothing; after the confirm every earlier message is still on the page,
 *     the story beat follows them, her opening line arrives, the entry is disabled with the clock time it opens again, and the
 *     next bubble is stored and answered like any other.
 * What this script answers itself (the fixture's offline provider never publishes a reply): the operation's result, the
 * history page with her reply, the clip, the rating and the share link. The bubbles and the turn are the real server's.
 *
 * Then the chat header and the voice playback queue, in Chromium at 390 and 1440 (with or without WebKit):
 *   header   no avatar and no halo, ever; the nickname normally, 「正在讲话中」 alone while the character replies (a crossfade
 *            between them, none under reduced motion); the name is back afterwards;
 *   queue    (a) a voice message arriving mid-playback waits (data-queued) and plays when the current clip ends, the rest of the
 *            playing reply first; (b) sending mid-playback never stops the clip; (c) a tap on a bubble plays that one at once and
 *            the queue continues from there; leaving the chat empties the queue and stops the clip.
 * For these the reply, the history page and the clips are answered by this script, so the clips are as long as the steps need
 * them to be.
 *
 * usage: node scripts/check-web-batch-36-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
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
let step = 'start';

/** A mono 8 kHz 16-bit WAV of a quiet tone, `seconds` long. */
function tone(seconds: number) {
  const rate = 8000;
  const samples = Math.round(rate * seconds);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) buffer.writeInt16LE(Math.round(Math.sin(i / 9) * 1200), 44 + i * 2);
  return buffer;
}

const f = await startConsoleFixture({ provider: { draftMs: 300, reviewMs: 300 }, speech: true });
const pw = loadPlaywright();
let webkit: typeof f.browser | null = null;
try {
  webkit = await pw.webkit.launch();
} catch (error) {
  console.log(`webkit unavailable on this machine, iOS is not run here: ${String(error).split('\n')[0]}`);
}
const ANDROID_UA =
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const ANDROID = {
  ...pw.devices['Pixel 7'],
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: shots ? 3.5 : 2,
  userAgent: ANDROID_UA,
};
const IOS = { ...pw.devices['iPhone 14'] };
const DESKTOP = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
const configs = [
  ['android', ANDROID, false, true],
  ...(webkit ? [['ios', IOS, true, true] as const] : []),
  ['desktop', DESKTOP, false, false],
] as const;
/** A route handler that outlives its page (the context closes while a poll is in flight) must not end the run. */
const safe =
  // biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
    (handler: (route: any) => Promise<unknown>) =>
    // biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
    async (route: any) => {
      try {
        await handler(route);
      } catch {
        /* the page is gone */
      }
    };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CLIP_SECONDS = 120; // long enough to outlast every step below
const QUEUE_CLIP_SECONDS = 8; // the queue steps wait for these clips to end one after another
const results: string[] = [];

try {
  for (const [name, device, isWebkit, touch] of configs) {
    // The three devices are one player here: a reset made on the first has waited its two hours when the next device starts.
    if (results.length) f.store.run('UPDATE web_chat_resets SET at=at-?', 2 * 3_600_000 + 60_000);
    const ctx = await (isWebkit ? webkit : f.browser).newContext({ ...device, ignoreHTTPSErrors: true });
    if (isWebkit) {
      // The fixture sets the page clock to the server's day for the browsers it launched; this WebKit is the script's own, and the
      // clock time a waiting 重新开始 shows is compared with the server's.
      await ctx.clock.install({ time: NOW });
      await ctx.clock.resume();
    }
    const page: Page = await ctx.newPage();
    page.on('pageerror', (e: unknown) => errors.push(`${name}: ${String(e)}`));
    page.on('console', (m: { type: () => string; text: () => string }) => {
      // WebKit: Playwright's own screenshot injects a stylesheet that the page's CSP refuses (one message per picture, seen only with a
      // screenshot directory); it is the tool's, not the page's.
      const screenshotStylesheet = shots && /Refused to apply a stylesheet/.test(m.text());
      if (m.type() === 'error' && !screenshotStylesheet && !/Failed to load resource|status of 4\d\d/.test(m.text()))
        errors.push(`${name} console after ${step}: ${m.text()}`);
    });
    await page.addInitScript(() =>
      localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: 'wei-guagua', theme: 'light' })),
    );

    // ---- what the server really receives ----
    const bubblePosts: { requestId: string; text: string; quoteMessageId?: string }[] = [];
    const operationReads = new Set<string>();
    const ratingPosts: Record<string, unknown>[] = [];
    let conversationId = '';
    let realOperation = '';
    let replyFromMs = 0;
    let resetOperation = '';
    const resetPosts: Record<string, unknown>[] = [];
    page.on('request', (r: any) => {
      const url = r.url();
      if (r.method() === 'POST' && /\/characters\/[^/]+\/bubbles$/.test(url))
        bubblePosts.push(JSON.parse(r.postData() ?? '{}'));
      if (r.method() === 'POST' && /\/ratings$/.test(url)) ratingPosts.push(JSON.parse(r.postData() ?? '{}'));
      if (r.method() === 'POST' && /\/characters\/[^/]+\/reset$/.test(url))
        resetPosts.push(JSON.parse(r.postData() ?? '{}'));
    });
    page.on('response', async (r: any) => {
      if (r.request().method() === 'POST' && /\/reset$/.test(r.url()) && r.ok()) {
        try {
          resetOperation = (await r.json()).operation.operationId;
        } catch {}
      }
      if (r.request().method() === 'POST' && /\/bubbles$/.test(r.url()) && r.ok()) {
        try {
          conversationId = (await r.json()).conversationId;
        } catch {}
      }
    });
    // the operation the turn made never finishes in this fixture: it is answered here once she has "replied" for a moment
    await page.route(
      '**/api/web/provider/operations/*',
      safe(async (route: any) => {
        const id = decodeURIComponent(route.request().url().split('/').pop()!);
        if (id.includes('by-request')) return route.fallback();
        const real = await route.fetch();
        const body = await real.json();
        operationReads.add(id);
        realOperation = id;
        if (!replyFromMs) replyFromMs = Date.now();
        const done = Date.now() - replyFromMs > 1500 || id === resetOperation;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            done ? { ...body, status: 'published', canCancel: false, publication: null, errorCode: null } : body,
          ),
        });
      }),
    );
    const replies = () => {
      const base = {
        conversationId,
        characterId: 'wei-guagua',
        operationId: realOperation,
        createdAt: Date.now(),
        author: 'character',
        origin: 'narrative',
      };
      return [
        {
          ...base,
          messageId: `reply-voice-${name}`,
          replyOrdinal: 0,
          text: '先把鞋脱了，坐下来，慢慢说。',
          audio: {
            revision: 1,
            status: 'ready',
            mediaId: `media-${name}`,
            durationMs: CLIP_SECONDS * 1000,
            errorCode: null,
          },
        },
        {
          ...base,
          messageId: `reply-text-${name}`,
          replyOrdinal: 1,
          deliveryFallback: 'text',
          text: '我在听。',
          audio: null,
        },
      ];
    };
    const ratingsState = new Map<string, unknown>();
    await page.route(
      '**/api/web/provider/conversations/*/history*',
      safe(async (route: any) => {
        const real = await route.fetch();
        const body = await real.json();
        if (realOperation && Date.now() - replyFromMs > 1500)
          body.messages.push(
            ...replies().map((m) =>
              ratingsState.has(m.messageId) ? { ...m, rating: ratingsState.get(m.messageId) } : m,
            ),
          );
        // her opening line after a reset, as the offline provider never publishes one
        if (resetOperation)
          body.messages.push({
            messageId: `reset-opening-${name}`,
            conversationId,
            characterId: 'wei-guagua',
            operationId: resetOperation,
            replyOrdinal: 0,
            author: 'character',
            origin: 'narrative',
            text: '终于记起你的微信号了',
            createdAt: Date.now(),
            audio: { revision: 1, status: 'ready', mediaId: `media-open-${name}`, durationMs: 3000, errorCode: null },
          });
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      }),
    );
    await page.route('**/api/web/provider/conversations/*/messages/*/audio/*', (route: any) =>
      route.fulfill({ status: 200, contentType: 'audio/wav', body: tone(CLIP_SECONDS) }),
    );
    // A quote of a message this script made up cannot be stored by the real server (it only quotes its own conversation: unit-tested);
    // the bubble that quotes it is answered here.
    let fakeBubbles = 0;
    await page.route('**/api/web/provider/characters/*/bubbles', async (route: any) => {
      const body = JSON.parse(route.request().postData() ?? '{}');
      if (!String(body.quoteMessageId ?? '').startsWith('reply-')) return route.fallback();
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          messageId: `quoting-${name}-${++fakeBubbles}`,
          conversationId,
          duplicate: false,
          turn: { state: 'collecting', dueAt: Date.now() + 4000, pending: 1, operationId: null, errorCode: null },
        }),
      });
    });
    await page.route('**/api/web/provider/ratings', async (route: any) => {
      const body = JSON.parse(route.request().postData() ?? '{}');
      if (body.rating === 'none') ratingsState.delete(body.messageId);
      else ratingsState.set(body.messageId, { value: body.rating, target: body.target ?? null });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ rating: body.rating === 'none' ? null : body.rating, target: body.target ?? null }),
      });
    });
    await page.route('**/api/web/provider/shares', (route: any) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ token: 'A'.repeat(32), expiresAt: Date.now() + 86_400_000 }),
      }),
    );

    await page.goto(`${f.origin}/?mode=provider`);
    const card = page.locator('.card-slot.is-active');
    await card.waitFor({ timeout: 20_000 });
    await wait(1200);
    await card.click({ force: true });
    await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
    await wait(1200);
    const title = card.locator('.chat-head strong');
    const nickname = (await title.textContent())!;
    const snap = async (label: string) => {
      step = label;
      await wait(500);
      if (shots) await page.screenshot({ path: join(shots, `${name}-${label}.png`) });
    };
    const send = async (text: string) => {
      await card.locator('textarea').fill(text);
      await card.locator('.send-button').click();
    };
    const tap = async (locator: any) => (touch ? locator.tap() : locator.click());
    /**
     * A long press on a row's bubble: a held mouse on the desktop, held pointer events on the phones (neither engine can hold a finger).
     * Held until the menu is there: a release before the page's own long-press timer has run is not a long press.
     */
    const longPress = async (row: any, bubbleSelector: string) => {
      await row.scrollIntoViewIfNeeded();
      await wait(200);
      const bubble = row.locator(bubbleSelector).first();
      const menu = page.locator('.msg-menu');
      const box = await bubble.boundingBox();
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      if (!touch) {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await menu.waitFor();
        await page.mouse.up();
      } else {
        await bubble.evaluate(
          (el: HTMLElement, p: { x: number; y: number }) => {
            const init = {
              bubbles: true,
              cancelable: true,
              pointerId: 7,
              pointerType: 'touch',
              isPrimary: true,
              clientX: p.x,
              clientY: p.y,
              button: 0,
            };
            el.dispatchEvent(new PointerEvent('pointerdown', init));
          },
          { x, y },
        );
        await menu.waitFor();
        await bubble.evaluate(
          (el: HTMLElement, p: { x: number; y: number }) => {
            el.dispatchEvent(
              new PointerEvent('pointerup', {
                bubbles: true,
                cancelable: true,
                pointerId: 7,
                pointerType: 'touch',
                isPrimary: true,
                clientX: p.x,
                clientY: p.y,
                button: 0,
              }),
            );
          },
          { x, y },
        );
      }
    };
    /** Taps the open menu's entry that rates, and waits for the request: the page paints the mark before it sends it. */
    const rate = (key: 'up' | 'down' | 'content') =>
      Promise.all([
        page.waitForRequest((r: any) => r.method() === 'POST' && /\/ratings$/.test(r.url())),
        tap(page.locator(`.msg-menu [data-key="${key}"]`)),
      ]);

    // ================= three bubbles, one reply =================
    const started = Date.now();
    for (const text of ['在吗', '我刚下班', '今天好累']) {
      await send(text);
      await wait(250);
    }
    check(bubblePosts.length === 3, `${name}: three bubbles were stored one by one (${bubblePosts.length})`);
    check((await title.textContent()) === nickname, `${name}: while she collects, the header stays the nickname`);
    await snap('1-batch');
    await page.waitForFunction(
      () => document.querySelector('.card-slot.is-active .chat-head strong')?.textContent === '正在讲话中',
      null,
      { timeout: 15_000 },
    );
    const quiet = Date.now() - started;
    check(quiet >= 4000, `${name}: she did not start before the 4 s of quiet had passed (${quiet} ms)`);
    await snap('2-replying');
    await card.locator('.message-row.incoming:not(.welcome-row) .voice-bubble').first().waitFor({ timeout: 20_000 });
    await page.waitForFunction(
      () => document.querySelector('.card-slot.is-active .chat-head strong')?.textContent !== '正在讲话中',
      null,
      { timeout: 20_000 },
    );
    check(
      operationReads.size === 1,
      `${name}: ONE operation was followed for the three bubbles (${operationReads.size})`,
    );
    check(
      (await card.locator('.message-row.outgoing').count()) === 3,
      `${name}: the three bubbles are on the page once each`,
    );
    check((await card.locator('.share-btn').count()) === 0, `${name}: no 分享 icon beside any bubble`);

    // ---- avatars sit on the top line of their bubble ----
    const lines = await page.evaluate(() => {
      const top = (el: Element | null) => el?.getBoundingClientRect().top ?? NaN;
      const hers = document.querySelector('.card-slot.is-active .message-row.incoming:not(.welcome-row)');
      const mine = document.querySelector('.card-slot.is-active .message-row.outgoing');
      const after = mine ? getComputedStyle(mine, '::after') : null;
      return {
        her: [top(hers?.querySelector('.message-avatar') ?? null), top(hers?.querySelector('.voice-bubble') ?? null)],
        mineAlign: getComputedStyle(mine!).alignItems,
        mineAfter: after?.alignSelf,
      };
    });
    check(
      Math.abs(lines.her[0]! - lines.her[1]!) <= 1.5,
      `${name}: her avatar and her bubble share a top line (${lines.her})`,
    );
    check(
      /^(flex|flow)-start$|^start$/.test(lines.mineAlign) && /^(flex|flow)-start$|^start$/.test(lines.mineAfter ?? ''),
      `${name}: the player's avatar is top-aligned (${lines.mineAlign}/${lines.mineAfter})`,
    );
    await snap('3-replied');

    // ================= a voice message plays through everything below =================
    const voiceRow = card.locator(`[data-message-id="reply-voice-${name}"]`);
    const textRow = card.locator(`[data-message-id="reply-text-${name}"]`);
    await tap(voiceRow.locator('.play-button'));
    await page.waitForFunction(
      (id: string) =>
        document.querySelector(`[data-message-id="${id}"] .play-button`)?.getAttribute('data-playing') === 'true',
      `reply-voice-${name}`,
      { timeout: 10_000 },
    );
    const playing = () => voiceRow.locator('.play-button').getAttribute('data-playing');

    // ---- the menu on her voice message ----
    await longPress(voiceRow, '.voice-bubble');
    const keys = await page
      .locator('.msg-menu .msg-menu-item')
      .evaluateAll((els: HTMLElement[]) => els.map((e) => e.dataset.key));
    check(
      JSON.stringify(keys) === JSON.stringify(['quote', 'share', 'up', 'down']),
      `${name}: her voice message offers 引用 · 分享为卡片 · 👍 · 👎 (${keys})`,
    );
    check((await playing()) === 'true', `${name}: the voice keeps playing while the menu is open`);
    await snap('4-menu-voice');
    // 分享为卡片 opens the share sheet
    await tap(page.locator('.msg-menu [data-key="share"]'));
    await page.locator(touch ? '.share-sheet' : '.share-pop').waitFor({ timeout: 5000 });
    check((await playing()) === 'true', `${name}: the voice keeps playing while the share sheet opens`);
    await snap('5-share');
    await page.keyboard.press('Escape').catch(() => undefined);
    await page
      .locator(touch ? '.share-sheet' : '.share-pop')
      .waitFor({ state: 'detached', timeout: 3000 })
      .catch(async () => {
        await page
          .locator('.share-scrim')
          .click({ force: true })
          .catch(() => undefined);
      });
    await wait(400);

    // ---- the menu on the player's own bubble and on her text reply ----
    await longPress(card.locator('.message-row.outgoing').first(), '.text-bubble');
    check(
      JSON.stringify(
        await page
          .locator('.msg-menu .msg-menu-item')
          .evaluateAll((els: HTMLElement[]) => els.map((e) => e.dataset.key)),
      ) === '["quote"]',
      `${name}: the player's own bubble offers 引用 only`,
    );
    await snap('6-menu-mine');
    await page.keyboard.press('Escape');
    await page.locator('.msg-menu').waitFor({ state: 'detached', timeout: 3000 });
    await longPress(textRow, '.text-bubble');
    check(
      JSON.stringify(
        await page
          .locator('.msg-menu .msg-menu-item')
          .evaluateAll((els: HTMLElement[]) => els.map((e) => e.dataset.key)),
      ) === '["quote","up","down"]',
      `${name}: a text-fallback reply offers 引用 · 👍 · 👎`,
    );
    await page.keyboard.press('Escape');
    await page.locator('.msg-menu').waitFor({ state: 'detached', timeout: 3000 });

    // ================= 引用: composer -> sent bubble -> the request -> a tap scrolls back =================
    await longPress(voiceRow, '.voice-bubble');
    await tap(page.locator('.msg-menu [data-key="quote"]'));
    await card.locator('.quote-strip').waitFor({ timeout: 3000 });
    check(
      (await card.locator('.quote-strip .quote-strip-x').count()) === 1,
      `${name}: the composer shows the quoted bubble with ✕`,
    );
    await snap('7-composer-quote');
    await card.locator('textarea').fill('好～');
    await card.locator('.send-button').click();
    await card.locator('.message-row.outgoing .quote-ref').first().waitFor({ timeout: 5000 });
    check(
      bubblePosts.at(-1)?.quoteMessageId === `reply-voice-${name}`,
      `${name}: the request names the quoted message (${bubblePosts.at(-1)?.quoteMessageId})`,
    );
    await card
      .locator('.quote-strip')
      .waitFor({ state: 'detached', timeout: 2000 })
      .catch(() => undefined); // it leaves with a 160 ms motion
    check((await card.locator('.quote-strip').count()) === 0, `${name}: the composer's quote is gone once sent`);
    check((await playing()) === 'true', `${name}: the voice keeps playing through the quote and the sending`);
    await snap('8-sent-quote');
    await card.locator('.chat-body').evaluate((el: HTMLElement) => (el.scrollTop = 0));
    await wait(300);
    await tap(card.locator('.message-row.outgoing .quote-ref').first());
    await page.waitForFunction(
      (id: string) => document.querySelector(`[data-message-id="${id}"]`)?.classList.contains('is-flash'),
      `reply-voice-${name}`,
      { timeout: 4000 },
    );
    await wait(1200); // the smooth scroll has ended

    // ================= 表情: a pick goes in at the cursor; an emoji alone is sent, as large as text =================
    const picker = card.locator('.emoji-panel');
    const pick = (emoji: string) => tap(picker.getByRole('button', { name: emoji, exact: true }));
    const reply = card.locator('textarea');
    await reply.fill('早安呀');
    await reply.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 2));
    await tap(card.locator('.emoji-button'));
    await picker.waitFor({ timeout: 3000 });
    await snap('8b-emoji');
    await pick('😂');
    await pick('❤️');
    check(
      (await reply.inputValue()) === '早安😂❤️呀',
      `${name}: emoji go in at the cursor (${await reply.inputValue()})`,
    );
    const fits = await picker.evaluate((el: HTMLElement) => {
      const box = el.getBoundingClientRect();
      const frame = el.closest('.card-slot')!.getBoundingClientRect();
      return box.left >= frame.left && box.right <= frame.right && el.scrollWidth <= el.clientWidth;
    });
    check(fits, `${name}: the emoji panel fits the chat`);
    await reply.press('Escape');
    check((await picker.count()) === 0, `${name}: Escape closes the panel`);
    check((await page.locator('.page-shell[data-phase="chat"]').count()) === 1, `${name}: and not the chat`);
    await reply.fill('');
    await tap(card.locator('.emoji-button'));
    await pick('🥺');
    const posted = page.waitForRequest((r: { postData(): string | null }) => r.postData()?.includes('"text":"🥺"'));
    await tap(card.locator('.send-button'));
    await posted;
    const alone = card.locator('.message-row.outgoing .text-bubble', { hasText: '🥺' }).last();
    await alone.waitFor({ timeout: 5000 });
    check(bubblePosts.at(-1)?.text === '🥺', `${name}: an emoji alone is sent (${bubblePosts.at(-1)?.text})`);
    check((await picker.count()) === 0, `${name}: sending closes the panel`);
    const sizes = await card
      .locator('.message-row.outgoing .text-bubble')
      .evaluateAll((els: HTMLElement[]) => [...new Set(els.map((el) => getComputedStyle(el).fontSize))]);
    check(sizes.length === 1, `${name}: an emoji is the size of the text (${sizes})`);

    // ================= 👎 asks what; the mark sits outside the bubble; 👎 again removes it =================
    await longPress(voiceRow, '.voice-bubble');
    await tap(page.locator('.msg-menu [data-key="down"]'));
    const choice = await page
      .locator('.msg-menu .msg-menu-item')
      .evaluateAll((els: HTMLElement[]) => els.map((e) => e.dataset.key));
    check(
      JSON.stringify(choice) === '["down","voice","content"]',
      `${name}: 👎 on a voice message asks 语音 or 内容 (${choice})`,
    );
    await snap('9-thumbs-down-choice');
    await rate('content');
    await voiceRow.locator('.rating-mark[data-rating="down"]').waitFor({ timeout: 3000 });
    check(
      ratingPosts.at(-1)?.rating === 'down' && ratingPosts.at(-1)?.target === 'content',
      `${name}: the request says 👎 on the content (${JSON.stringify(ratingPosts.at(-1))})`,
    );
    await wait(600); // the mark pops in over 320 ms
    const geometry = await voiceRow.evaluate((row: HTMLElement) => {
      const bubble = row.querySelector('.voice-bubble')!.getBoundingClientRect();
      const mark = row.querySelector('.rating-mark')!.getBoundingClientRect();
      return { dBottom: Math.abs(mark.bottom - bubble.bottom), gap: mark.left - bubble.right };
    });
    check(
      geometry.dBottom <= 1.5 && geometry.gap >= 0,
      `${name}: the mark is outside the bubble, its bottom on the bubble's bottom edge (${JSON.stringify(geometry)})`,
    );
    await snap('10-rated');
    await longPress(voiceRow, '.voice-bubble');
    check(
      (await page.locator('.msg-menu [data-key="down"]').getAttribute('data-on')) === 'true',
      `${name}: the menu shows the 👎 as on`,
    );
    await rate('down');
    await page.waitForFunction(
      (id: string) => !document.querySelector(`[data-message-id="${id}"] .rating-mark`),
      `reply-voice-${name}`,
      { timeout: 3000 },
    );
    check(ratingPosts.at(-1)?.rating === 'none', `${name}: a second 👎 removes the rating`);
    // a 👍 on the text reply, then a switch to 👎 (content, with no question: it has no voice)
    await longPress(textRow, '.text-bubble');
    await rate('up');
    await textRow.locator('.rating-mark[data-rating="up"]').waitFor({ timeout: 3000 });
    await longPress(textRow, '.text-bubble');
    await rate('down');
    await textRow.locator('.rating-mark[data-rating="down"]').waitFor({ timeout: 3000 });
    check(
      ratingPosts.at(-1)?.rating === 'down' && ratingPosts.at(-1)?.target === 'content',
      `${name}: a text reply is rated down as content without a question`,
    );
    check((await playing()) === 'true', `${name}: the voice was still playing at the end`);
    await snap('11-end');

    // ================= 重新开始: the entry, the confirm step, the beat, her opening line, the next bubble =================
    const before = {
      mine: await card.locator('.message-row.outgoing').count(),
      hers: await card.locator('.message-row.incoming:not(.welcome-row)').count(),
      beats: await card.locator('.narration').count(),
    };
    await tap(card.locator('.chat-more'));
    const entries = card.locator('.chat-menu .chat-menu-item');
    check(
      (await entries.last().locator('.chat-menu-title').textContent()) === '重新开始' &&
        (await entries.last().isEnabled()),
      `${name}: 重新开始 is the last entry of the ⋯ menu, enabled`,
    );
    await snap('12-reset-menu');
    await tap(entries.last());
    const dialog = page.locator('.reset-dialog');
    await dialog.waitFor({ timeout: 3000 });
    check(
      (await dialog.locator('.reset-title').textContent()) === `和${nickname}重新开始？`,
      `${name}: the confirm names the character`,
    );
    check(
      (await page.evaluate(() => document.activeElement?.hasAttribute('data-reset-cancel'))) === true,
      `${name}: 取消 has the focus`,
    );
    await snap('13-reset-confirm');
    await tap(dialog.locator('[data-reset-cancel]'));
    await dialog.waitFor({ state: 'detached', timeout: 3000 });
    check(resetPosts.length === 0, `${name}: 取消 sends nothing`);
    await tap(card.locator('.chat-more'));
    await tap(card.locator('.chat-menu .chat-menu-item').last());
    await dialog.waitFor({ timeout: 3000 });
    await tap(dialog.locator('[data-reset-confirm]'));
    await page.waitForFunction(
      (n: number) => document.querySelectorAll('.card-slot.is-active .narration').length > n,
      before.beats,
      { timeout: 10_000 },
    );
    check(
      resetPosts.length === 1 && JSON.stringify(Object.keys(resetPosts[0]!)) === '["requestId"]',
      `${name}: the request is the reset with its request id only (${JSON.stringify(resetPosts)})`,
    );
    const beat = (await card.locator('.narration').last().textContent()) ?? '';
    check(
      beat.includes(nickname) && beat.includes('之前的聊天记录都没了') && /经纪人|妈妈|爸爸/.test(beat),
      `${name}: the beat tells it in the story (${beat})`,
    );
    check(
      (await card.locator('.narration-row .play-button, .narration-row .text-bubble').count()) === 0,
      `${name}: the beat is a line, not a bubble`,
    );
    check(
      (await card.locator('.message-row.outgoing').count()) === before.mine &&
        (await card.locator(`[data-message-id="reply-voice-${name}"]`).count()) === 1,
      `${name}: every earlier message is still on the page, unchanged`,
    );
    check(
      (await card
        .locator('.chat-body .message-row, .chat-body .narration-row')
        .evaluateAll((els: HTMLElement[]) => els.findIndex((el) => el.classList.contains('narration-row')))) >=
        before.mine,
      `${name}: the beat comes after the earlier messages`,
    );
    await card.locator(`[data-message-id="reset-opening-${name}"] .voice-bubble`).waitFor({ timeout: 15_000 });
    check(
      (await card.locator('.message-row.incoming:not(.welcome-row)').count()) === before.hers + 1,
      `${name}: her opening line arrived as one voice message`,
    );
    await snap('14-reset-beat');
    await tap(card.locator('.chat-more'));
    const waiting = card.locator('.chat-menu .chat-menu-item').last();
    const opensAt =
      (await waiting
        .locator('.chat-menu-trail')
        .textContent({ timeout: 1000 })
        .catch(() => null)) ?? '';
    check(
      (await waiting.isDisabled()) && /^\d\d:\d\d$/.test(opensAt),
      `${name}: 重新开始 waits, with the clock time it opens again (${opensAt || 'no time'})`,
    );
    await snap('15-reset-waiting');
    await page.keyboard.press('Escape');
    const stored = bubblePosts.length;
    await send('我回来了');
    for (let tries = 0; tries < 25 && bubblePosts.length === stored; tries++) await wait(200);
    check(bubblePosts.length === stored + 1, `${name}: the next bubble is stored after the reset`);
    await snap('16-reset-sent');
    results.push(name);
    await ctx.close();
  }

  // ================= the chat header and the voice queue =================
  for (const [width, height, tag] of [
    [390, 844, 'm'],
    [1440, 900, 'd'],
  ] as const) {
    const ctx = await f.browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
      deviceScaleFactor: 2,
    });
    const page: Page = await ctx.newPage();
    page.on('pageerror', (e: unknown) => errors.push(String(e)));
    page.on('console', (m: { type: () => string; text: () => string }) => {
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(`console: ${m.text()}`);
    });
    await page.addInitScript(() => {
      Math.random = () => 0;
    });

    // ---- the answers this script gives: every message is a voice clip of its own reply ----
    type Msg = Record<string, unknown>;
    const history: Msg[] = [];
    let conversationId = '';
    let replies = 0;
    let submitDelay = 0;
    const audioRequests: string[] = [];
    const reply = (count: number) => {
      const operationId = `op-38a-${tag}-${++replies}`;
      for (let i = 0; i < count; i++)
        history.push({
          conversationId,
          characterId: 'wei-guagua',
          operationId,
          createdAt: Date.now() + history.length,
          messageId: `${operationId}-m${i}`,
          replyOrdinal: i,
          author: 'character',
          origin: 'narrative',
          text: `回复${replies}-${i}`,
          audio: {
            revision: 1,
            status: 'ready',
            mediaId: `media-${operationId}-${i}`,
            durationMs: QUEUE_CLIP_SECONDS * 1000,
            errorCode: null,
          },
        });
      return operationId;
    };
    const operationOf = (operationId: string, base: Msg) => ({
      ...base,
      operationId,
      conversationId,
      status: 'published',
      canCancel: false,
      canRetry: false,
      errorCode: null,
      publication: null,
    });
    let nextReplySize = 2;
    let lastBase: Msg = {};
    // a message is a BUBBLE (POST .../bubbles) and its reply is the turn it makes (GET .../turn, then the
    // operation). The script handles both requests: only the first send reaches the real server
    // (for the conversation id); every bubble is one turn with a reply of `nextReplySize` voice messages.
    let openTurn: string | null = null;
    await page.route('**/api/web/provider/characters/*/bubbles', async (route: any) => {
      if (route.request().method() !== 'POST') return route.fallback();
      if (!conversationId) {
        const real = await route.fetch();
        const body = await real.json();
        conversationId = body.conversationId;
        lastBase = {
          ...lastBase,
          conversationId,
          requestId: 'r',
          characterId: 'wei-guagua',
          acceptedAt: 1,
          deadlineAt: 9e12,
          revision: 1,
        };
      }
      if (submitDelay) await new Promise((r) => setTimeout(r, submitDelay));
      const operationId = reply(nextReplySize);
      openTurn = operationId;
      await route.fulfill({
        status: 202,
        contentType: 'application/json',
        body: JSON.stringify({
          messageId: `bubble-${operationId}`,
          conversationId,
          duplicate: false,
          turn: { state: 'replying', dueAt: null, pending: 1, operationId, errorCode: null },
        }),
      });
    });
    await page.route('**/api/web/provider/characters/*/turn', async (route: any) => {
      const operationId = openTurn;
      openTurn = null;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(
          operationId
            ? { state: 'replying', dueAt: null, pending: 0, operationId, errorCode: null }
            : { state: 'idle', dueAt: null, pending: 0, operationId: null, errorCode: null },
        ),
      });
    });
    await page.route('**/api/web/provider/operations/*', async (route: any) => {
      const id = decodeURIComponent(route.request().url().split('/').pop()!);
      if (!id.startsWith('op-38a-')) return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(operationOf(id, lastBase)),
      });
    });
    await page.route('**/api/web/provider/conversations/*/history*', async (route: any) => {
      if (!history.length) return route.fallback();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ characterId: 'wei-guagua', messages: history, hasMore: false, cursor: null }),
      });
    });
    await page.route('**/api/web/provider/conversations/*/messages/*/audio/*', async (route: any) => {
      audioRequests.push(route.request().url().split('/messages/')[1]!.split('/')[0]!);
      await route.fulfill({ status: 200, contentType: 'audio/wav', body: tone(QUEUE_CLIP_SECONDS) });
    });

    await page.goto(`${f.origin}/?mode=provider`);
    const card = page.locator('.card-slot.is-active');
    await card.waitFor({ timeout: 20_000 });
    await card.click({ force: true });
    await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
    const snap = async (name: string) => {
      await page.waitForTimeout(500);
      if (shots) await page.screenshot({ path: join(shots, `${name}-${tag}.png`) });
    };
    const title = card.locator('.chat-head strong');
    const bubble = (op: number, i: number) =>
      card.locator(`[data-message-id="op-38a-${tag}-${op}-m${i}"] .play-button`);
    const state = async (op: number, i: number, attribute: 'data-playing' | 'data-queued') =>
      bubble(op, i).getAttribute(attribute);
    const dump = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.card-slot.is-active .message-row[data-message-id]')].map(
          (row) =>
            `${(row as HTMLElement).dataset.messageId}:${row.querySelector('.play-button')?.getAttribute('data-playing')}:${row.querySelector('.play-button')?.getAttribute('data-queued')}`,
        ),
      );
    const until = async (op: number, i: number, attribute: 'data-playing' | 'data-queued', value: string | null) => {
      await page
        .waitForFunction(
          ([selector, name, want]: [string, string, string | null]) =>
            document.querySelector(selector)?.getAttribute(name) === want,
          [`.card-slot.is-active [data-message-id="op-38a-${tag}-${op}-m${i}"] .play-button`, attribute, value],
          { timeout: 20_000 },
        )
        .catch(async (error: Error) => {
          error.message += ` | waiting ${op}-${i} ${attribute}=${value}; rows ${JSON.stringify(await dump())}`;
          throw error;
        });
    };
    const send = async (text: string) => {
      await card.locator('textarea').fill(text);
      await card.locator('.send-button').click();
    };
    const nickname = (await title.textContent())!;

    // ============== header: no avatar, ever; the nickname, then 「正在讲话中」 alone, then the nickname ==============
    const noAvatar = async (where: string) =>
      assert.equal(
        await card.locator('.chat-head .avatar, .chat-head img, .chat-head .chat-mark').count(),
        0,
        `${tag} ${where}: the header has no avatar`,
      );
    assert.ok(nickname.length > 0 && nickname !== '正在讲话中');
    await noAvatar('nickname');
    await snap('header-nickname');
    submitDelay = 2500;
    await send('第一条');
    await page.waitForFunction(
      () => document.querySelector('.card-slot.is-active .chat-head strong')?.textContent === '正在讲话中',
      null,
      { timeout: 10_000 },
    );
    await noAvatar('speaking');
    // the crossfade: a ghost of the old text is on the page for a moment, then gone
    await page.waitForTimeout(450);
    assert.equal(await card.locator('.chat-head .title-ghost').count(), 0, `${tag}: the crossfade ghost is removed`);
    assert.equal((await title.textContent())!.trim(), '正在讲话中');
    assert.ok(
      !(await card.locator('.chat-head .chat-title').innerText()).includes(nickname),
      `${tag}: no nickname while replying`,
    );
    await snap('header-speaking');
    submitDelay = 0;

    // ============== queue (a): the first reply's clips; the second clip waits for the first ==============
    await until(1, 0, 'data-playing', 'true');
    assert.equal((await title.textContent())!.trim(), nickname, `${tag}: the nickname is back`);
    assert.equal(await state(1, 1, 'data-queued'), 'true', `${tag}: the rest of the reply waits`);
    assert.notEqual(await state(1, 1, 'data-playing'), 'true');

    // ============== queue (b): sending mid-playback does not stop the clip; the new reply waits ==============
    nextReplySize = 1;
    await send('第二条');
    await until(2, 0, 'data-queued', 'true');
    assert.equal(await state(1, 0, 'data-playing'), 'true', `${tag}: sending did not stop the clip`);
    // every character message carries its 30 px avatar, also several in a row
    assert.equal(
      await card
        .locator('.message-row.incoming .message-avatar')
        .evaluateAll(
          (nodes: HTMLElement[]) =>
            nodes.filter((n) => getComputedStyle(n).visibility === 'visible' && n.offsetWidth === 30).length ===
            nodes.length,
        ),
      true,
      `${tag}: every incoming row shows a 30 px avatar`,
    );
    await snap('queued');
    // ...and plays in order: 1-0 ends, 1-1, then 2-0
    await until(1, 1, 'data-playing', 'true');
    assert.equal(await state(2, 0, 'data-queued'), 'true', `${tag}: the new reply is still waiting`);
    await until(2, 0, 'data-playing', 'true');
    assert.equal(await state(2, 0, 'data-queued'), null);

    // ============== queue (c): a tap on purpose plays that one; the queue continues from there ==============
    nextReplySize = 2;
    await send('第三条');
    await until(3, 0, 'data-queued', 'true');
    await until(3, 1, 'data-queued', 'true');
    await bubble(3, 1).click();
    await until(3, 1, 'data-playing', 'true');
    assert.equal(await state(2, 0, 'data-playing'), 'false', `${tag}: the tap interrupted the clip that was playing`);
    assert.equal(await state(3, 1, 'data-queued'), null);
    await until(3, 0, 'data-playing', 'true'); // the queue continues: the waiting 3-0 plays after the tapped one

    // ============== leaving the chat empties the queue ==============
    nextReplySize = 2;
    await send('第四条');
    await until(4, 1, 'data-queued', 'true');
    await card.locator('.back-button').click();
    await page.locator('.page-shell:not([data-phase="chat"])').waitFor({ timeout: 10_000 });
    assert.equal(await page.locator('[data-queued]').count(), 0, `${tag}: nothing waits after leaving`);
    assert.equal(await page.locator('[data-playing="true"]').count(), 0, `${tag}: nothing plays after leaving`);
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('[data-playing="true"]').count(), 0);

    // ============== reduced motion: the header swaps with no crossfade ==============
    if (tag === 'm') {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await card.click({ force: true });
      await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
      submitDelay = 1500;
      await send('第五条');
      await page.waitForFunction(
        () => document.querySelector('.card-slot.is-active .chat-head strong')?.textContent === '正在讲话中',
        null,
        { timeout: 10_000 },
      );
      assert.equal(await card.locator('.chat-head .title-ghost').count(), 0, 'no crossfade under reduced motion');
    }
    assert.ok(audioRequests.length >= 5, `${tag}: clips were fetched (${audioRequests.length})`);
    await ctx.close();
  }
  assert.deepEqual(errors, [], 'no page error');
  assert.deepEqual(problems, [], problems.join('\n'));
  console.log(`check-web-batch-36: ${results.join(', ')} passed`);
} finally {
  await webkit?.close().catch(() => undefined);
}
process.exit(0);

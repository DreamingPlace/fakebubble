import './player-build-guard.ts';
import { createRequire } from 'node:module';
import { gzipSync, gunzipSync, inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NOW, startConsoleFixture } from './console-fixture-24b6.ts';

/**
 * Original-against-original screenshot control.
 *
 * Captures player and admin states in Chromium and WebKit,
 * light and dark, at 390, 1280 and 1440. Animations are stopped in the capture context only: the context
 * asks for reduced motion, and a constructed stylesheet (not a <style> element, so the page CSP allows it)
 * sets animation and transition to none. The product stylesheet is not modified.
 *
 * usage: node scripts/capture-aa.ts [--runs 3] [--browsers chromium,webkit] [--out work/capture-aa] [--before dir] [--styles]
 * With --before, serve the original built player.css and admin.css from that directory for the control runs,
 * then compare a final run on the current build in the same fixture (random member IDs break ties in list order).
 * --styles also compares lossless computed-style JSON in DOM order, stored compressed next to each PNG.
 * Run `pnpm web:player:build` first. Screenshots stay in the output directory and are not part of the app.
 */

const WIDTHS = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
] as const;
const THEMES = ['light', 'dark'] as const;
const PLAYER = {
  player: '.card-slot.is-active',
  chat: '.is-chat .sent-messages',
  mine: '.mi-sheet .mi-row',
  history: '.bl-row.is-bonus',
  picker: '.mp-sheet .mp-card',
  menu: '.chat-menu-item',
};
const ADMIN = [
  'overview',
  'characters',
  'workbench',
  'cast',
  'cocreation',
  'memes',
  'invites',
  'points',
  'costs',
  'conversations',
  'feedback',
  'models',
  'system',
  'members',
] as const;
const SURFACES = [...(Object.keys(PLAYER) as (keyof typeof PLAYER)[]), ...ADMIN] as const;
type Surface = (typeof SURFACES)[number];
type Theme = (typeof THEMES)[number];
type BrowserName = 'chromium' | 'webkit';

const NARROW = '管理后台请在电脑浏览器打开';

const args = process.argv.slice(2);
const readArg = (name: string, fallback: string) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback;
};
const runs = Number(readArg('--runs', '3'));
const browsers = readArg('--browsers', 'chromium,webkit').split(',') as BrowserName[];
const before = readArg('--before', '');
const compareStyles = args.includes('--styles');
const outRoot = resolve(readArg('--out', 'work/capture-aa'));

const isPlayer = (surface: Surface): surface is keyof typeof PLAYER => Object.hasOwn(PLAYER, surface);
const hashOf = (surface: Surface) => '#/' + (surface === 'workbench' ? 'characters/jojo' : surface);
const routeOf = (surface: Surface) =>
  isPlayer(surface) ? '/?mode=provider' : '/?mode=provider-admin' + hashOf(surface);

const selectorOf = (surface: Surface, width: number) => {
  if (isPlayer(surface)) return PLAYER[surface];
  if (width <= 1023) return '.admin-narrow-notice';
  if (surface === 'workbench') return '.wb-tab';
  if (surface === 'cocreation') return '.cc-row';
  if (surface === 'members') return '#admin-members-table > *';
  return `[data-panel="${surface}"] #admin-${surface} > *`;
};

// Keep the home control on the untouched guest fixture. The other views need a returning points player.
async function returningPlayer(page: any) {
  await page.addInitScript(() => {
    localStorage.setItem('fakebubble.chat-menu-guide.v1', '1');
    localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: 'wei-guagua' }));
  });
  await page.route('**/bootstrap', async (route: any) => {
    const response = await route.fetch();
    const data = await response.json();
    data.conversations = data.characters.map(({ characterId }: { characterId: string }) => ({
      characterId,
      conversationId: 'capture-' + characterId,
      lastMessageId: 'reply',
      unreadCount: 0,
      resetAvailableAt: null,
    }));
    await route.fulfill({ response, json: data });
  });
  await page.route('**/account', async (route: any) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: {
        ...(await response.json()),
        hasLogin: true,
        reviewNoticeClosed: true,
        modelChoice: {
          selected: 'deepseek',
          metered: true,
          balance: 100,
          repliesLeft: 10,
          version: 1,
          models: ['deepseek', 'gemini', 'xai'].map((id) => ({ id, points: 10, voicePoints: 2 })),
        },
      },
    });
  });
  await page.route('**/conversations/*/history', (route: any) => {
    const conversationId = new URL(route.request().url()).pathname.split('/').at(-2)!;
    const characterId = conversationId.slice('capture-'.length);
    const common = { characterId, conversationId, operationId: null, audio: null, replyOrdinal: null };
    return route.fulfill({
      json: {
        characterId,
        conversationId,
        before: null,
        messages: [
          {
            ...common,
            messageId: 'question',
            author: 'player',
            origin: 'input',
            text: '今天过得怎么样？',
            createdAt: NOW - 120000,
          },
          {
            ...common,
            messageId: 'reply',
            author: 'character',
            deliveryFallback: 'text',
            origin: 'narrative',
            text: '刚刚练完舞。',
            createdAt: NOW - 60000,
          },
        ],
      },
    });
  });
  await page.route('**/billing/history', (route: any) =>
    route.fulfill({
      json: {
        metered: true,
        balance: 100,
        quota: { total: 100, used: 0 },
        trial: null,
        month: { byModel: [], byCharacter: [] },
        items: [{ kind: 'bonus', at: NOW - 60000, points: 100 }],
        page: 1,
        hasMore: false,
      },
    }),
  );
}

async function openPlayer(page: any, surface: keyof typeof PLAYER) {
  await page.locator(PLAYER.player).waitFor();
  if (surface === 'mine' || surface === 'history') {
    await page.locator('.site-head .head-account:visible', { hasText: '我的信息' }).first().click();
    if (surface === 'history') await page.locator('button', { hasText: '消费记录' }).first().click();
    return;
  }
  await page
    .locator('.avatar-choice[aria-label^="选择"]')
    .first()
    .evaluate((button: HTMLElement) => button.click());
  await page.locator('.carousel').press('Enter');
  await page.locator(PLAYER.chat).getByText('刚刚练完舞。').waitFor();
  if (surface === 'chat') return;
  await page.locator('.is-chat .chat-more').click();
  if (surface === 'picker') await page.locator('.chat-menu-item', { hasText: '切换回复模型' }).click();
}

/** Stop motion, pin the scroll origin, and wait until fonts and images are actually decoded. */
async function settle(page: any) {
  const ready = await page.evaluate(async () => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }',
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    document.documentElement.style.setProperty('overflow', 'hidden', 'important');
    document.body.style.setProperty('overflow', 'hidden', 'important');
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) active.blur();
    window.scrollTo(0, 0);
    await document.fonts.ready;
    await Promise.all(
      [...document.images].filter((img) => img.getAttribute('src')).map((img) => img.decode().catch(() => undefined)),
    );
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const pending = [...document.images].filter(
      (img) => img.getAttribute('src') && (!img.complete || img.naturalWidth === 0),
    ).length;
    return {
      fonts: document.fonts.status,
      pending,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
    };
  });
  if (ready.fonts !== 'loaded') throw new Error(`fonts are ${ready.fonts}`);
  if (ready.pending !== 0) throw new Error(`${ready.pending} images are not decoded`);
  if (ready.scrollX !== 0 || ready.scrollY !== 0) throw new Error(`scroll is ${ready.scrollX},${ready.scrollY}`);
  return ready.scrollHeight as number;
}

/** The picture is refused when the page is not the state this checkpoint is about. */
async function assertState(page: any, surface: Surface, theme: Theme, width: number) {
  if (!isPlayer(surface) && width > 1023 && new URL(page.url()).hash !== hashOf(surface))
    throw new Error('wrong admin hash');
  const failure = await page.evaluate(
    ({ surface, theme, width, narrow }: { surface: Surface; theme: Theme; width: number; narrow: string }) => {
      const themeNow = document.documentElement.getAttribute('data-theme');
      if (themeNow !== theme) return `theme is ${themeNow ?? 'unset'}`;
      if (window.scrollX !== 0 || window.scrollY !== 0) return 'page is scrolled';
      if (surface === 'player') {
        const card = document.querySelector('.card-slot.is-active');
        if (!card) return 'active card is missing';
        if (document.querySelector('.is-skeleton')) return 'skeleton is still showing';
        if (!card.getAttribute('data-person')) return 'active card has no character';
        return '';
      }
      if (surface === 'chat' || surface === 'picker' || surface === 'menu') {
        const history = document.querySelector('.is-chat .sent-messages')?.textContent;
        return history?.includes('今天过得怎么样？') && history.includes('刚刚练完舞。') ? '' : 'missing history';
      }
      if (surface === 'mine' || surface === 'history') return '';
      const notice = document.querySelector('.admin-narrow-notice');
      const noticeShown = notice !== null && getComputedStyle(notice).display !== 'none';
      if (width <= 1023) {
        if (!noticeShown) return 'narrow notice is hidden';
        if (notice?.textContent?.trim() !== narrow) return 'narrow notice text differs';
        return '';
      }
      if (noticeShown) return 'desktop width is showing the narrow notice';
      if (surface === 'workbench') {
        if (!location.hash.includes('/characters/jojo')) return `hash is ${location.hash}`;
        const title = document.querySelector('#wb-title')?.textContent?.trim();
        if (title !== '角色工作台') return `title is ${title ?? 'missing'}`;
        const tabs = document.querySelectorAll('.wb-tab').length;
        if (tabs < 1) {
          const box = document.querySelector('#admin-characters');
          return `workbench tabs are missing (characters ${box ? box.childElementCount : 'absent'})`;
        }
        return '';
      }
      if (surface !== 'cocreation') return '';
      if (!location.hash.includes('/cocreation')) return `hash is ${location.hash}`;
      if (document.querySelectorAll('.cc-row').length < 1) return 'co-creation list is empty';
      return '';
    },
    { surface, theme, width, narrow: NARROW },
  );
  if (failure) throw new Error(failure);
}

function decodePng(buffer: Buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buffer.subarray(0, 8).equals(sig)) throw new Error('not a png');
  let width = 0;
  let height = 0;
  let bit = 0;
  let color = 0;
  let interlace = 0;
  const idat = [];
  let pos = 8;
  while (pos + 12 <= buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const chunk = buffer.subarray(pos + 8, pos + 8 + length);
    pos += 12 + length;
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bit = chunk[8]!;
      color = chunk[9]!;
      interlace = chunk[12]!;
    } else if (type === 'IDAT') idat.push(chunk);
    else if (type === 'IEND') break;
  }
  if (interlace !== 0 || bit !== 8 || (color !== 6 && color !== 2)) {
    throw new Error(`unsupported png ${bit}/${color}/${interlace}`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const channels = color === 6 ? 4 : 3;
  const stride = width * channels;
  const pixels = Buffer.alloc(width * height * 4);
  const prior = Buffer.alloc(stride);
  let offset = 0;
  const paeth = (left: number, up: number, upLeft: number) => {
    const estimate = left + up - upLeft;
    const pa = Math.abs(estimate - left);
    const pb = Math.abs(estimate - up);
    const pc = Math.abs(estimate - upLeft);
    if (pa <= pb && pa <= pc) return left;
    if (pb <= pc) return up;
    return upLeft;
  };
  for (let y = 0; y < height; y++) {
    const filter = raw[offset];
    offset += 1;
    const row = Buffer.from(raw.subarray(offset, offset + stride));
    offset += stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? row[x - channels]! : 0;
      const up = prior[x]!;
      const upLeft = x >= channels ? prior[x - channels]! : 0;
      let value = row[x]!;
      if (filter === 1) value = (value + left) & 255;
      else if (filter === 2) value = (value + up) & 255;
      else if (filter === 3) value = (value + ((left + up) >> 1)) & 255;
      else if (filter === 4) value = (value + paeth(left, up, upLeft)) & 255;
      else if (filter !== 0) throw new Error(`bad png filter ${filter}`);
      row[x] = value;
    }
    prior.set(row);
    if (channels === 4) row.copy(pixels, y * width * 4);
    else {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4;
        pixels[at] = row[x * 3]!;
        pixels[at + 1] = row[x * 3 + 1]!;
        pixels[at + 2] = row[x * 3 + 2]!;
        pixels[at + 3] = 255;
      }
    }
  }
  return { width, height, pixels };
}

function pixelsDifferent(left: Buffer, right: Buffer) {
  const a = decodePng(left);
  const b = decodePng(right);
  if (a.width !== b.width || a.height !== b.height) {
    return { pixels: -1, detail: `${a.width}x${a.height} vs ${b.width}x${b.height}` };
  }
  let pixels = 0;
  for (let i = 0; i < a.pixels.length; i += 4) {
    if (
      a.pixels[i] !== b.pixels[i] ||
      a.pixels[i + 1] !== b.pixels[i + 1] ||
      a.pixels[i + 2] !== b.pixels[i + 2] ||
      a.pixels[i + 3] !== b.pixels[i + 3]
    )
      pixels += 1;
  }
  return { pixels, detail: '' };
}

// Share identical style records to avoid sending hundreds of repeated property names per node over Playwright.
async function computedStyles(page: any): Promise<Buffer> {
  const json = await page.evaluate(() => {
    const styles = new Map<string, number>();
    const elements = Array.from(document.querySelectorAll('*'), (element) => {
      const computed = getComputedStyle(element);
      const properties = Array.from(computed).sort();
      const record = JSON.stringify(properties.map((name) => [name, computed.getPropertyValue(name)]));
      if (!styles.has(record)) styles.set(record, styles.size);
      return [element.localName, styles.get(record)];
    });
    return '{"elements":' + JSON.stringify(elements) + ',"styles":[' + [...styles.keys()].join(',') + ']}';
  });
  return Buffer.from(json);
}

async function shoot(page: any) {
  try {
    return await page.screenshot({ scale: 'css', animations: 'disabled', caret: 'hide', timeout: 15_000 });
  } catch {
    // WebKit's screenshot path injects a style the player CSP refuses. The capture stylesheet is already applied.
    return await page.screenshot({ scale: 'css', timeout: 15_000 });
  }
}

async function main() {
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a positive integer');
  const original = before
    ? {
        player: readFileSync(join(before, 'player.css')),
        admin: readFileSync(join(before, 'admin.css')),
      }
    : null;
  mkdirSync(outRoot, { recursive: true });
  const playwrightPath = process.env.PLAYWRIGHT_MODULE;
  if (!playwrightPath) throw new Error('PLAYWRIGHT_MODULE is not set');
  const playwright = createRequire(import.meta.url)(playwrightPath);
  // Bind before the fixture wraps chromium.launch, so this browser keeps the font flags and one clock.
  const launchChromium = playwright.chromium.launch.bind(playwright.chromium);
  const launchWebkit = playwright.webkit.launch.bind(playwright.webkit);
  const fixture = await startConsoleFixture({ chatReview: true });
  const launched = new Map<BrowserName, any>();
  if (browsers.includes('chromium')) {
    launched.set(
      'chromium',
      await launchChromium({
        args: [
          '--font-render-hinting=none',
          '--disable-font-subpixel-positioning',
          '--disable-lcd-text',
          '--disable-gpu-rasterization',
          '--num-raster-threads=1',
          '--disable-partial-raster',
          '--disable-gpu-compositing',
          '--force-color-profile=srgb',
          '--disable-skia-runtime-opts',
        ],
      }),
    );
  }
  if (browsers.includes('webkit')) launched.set('webkit', await launchWebkit());
  const storageState = await fixture.context.storageState();
  const saved = new Map<string, string>();
  const failures: string[] = [];
  // One signed-out context per browser and theme. A new context on every shot mints a guest and trips the
  // bootstrap limit (32 per address per day), which changes the player page on later runs.
  const pages = new Map<string, any>();
  const contexts: any[] = [];
  let control = !!original;
  const loaded = new Set<string>();
  const seed = () => {
    let state = 0x6d2b79f5;
    Math.random = () => {
      state = Math.imul(state ^ (state >>> 15), state | 1);
      state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
      return ((state ^ (state >>> 14)) >>> 0) / 4294967296;
    };
  };
  try {
    for (const browserName of browsers) {
      const browser = launched.get(browserName);
      for (const theme of THEMES) {
        for (const role of ['player', 'returning', 'admin']) {
          const context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            deviceScaleFactor: 1,
            reducedMotion: 'reduce',
            colorScheme: theme,
            ignoreHTTPSErrors: true,
            storageState: role === 'admin' ? storageState : undefined,
          });
          contexts.push(context);
          await context.addInitScript(seed);
          try {
            await context.clock.install({ time: NOW });
          } catch {
            /* already installed */
          }
          await context.clock.setFixedTime(NOW);
          const page = await context.newPage();
          if (original) {
            await page.route('**/assets/*.css', async (route: any) => {
              const href = new URL(route.request().url()).pathname;
              const kind = (await page.evaluate((path: string) => {
                if (document.querySelector('meta[name="admin-css"]')?.getAttribute('content') === path) return 'admin';
                if (document.querySelector('link[rel="stylesheet"]')?.getAttribute('href') === path) return 'player';
                return null;
              }, href)) as 'admin' | 'player' | null;
              if (!kind) return route.continue();
              loaded.add(kind);
              if (control) return route.fulfill({ contentType: 'text/css', body: original[kind] });
              return route.continue();
            });
          }
          if (role === 'returning') await returningPlayer(page);
          pages.set(`${browserName}:${theme}:${role}`, page);
        }
      }
    }
    for (let run = 1; run <= runs + Number(!!original); run++) {
      control = run <= runs;
      for (const browserName of browsers) {
        for (const theme of THEMES) {
          for (const viewport of WIDTHS) {
            for (const surface of SURFACES) {
              if (viewport.width === 390 && !isPlayer(surface) && surface !== 'workbench' && surface !== 'cocreation')
                continue;
              if (viewport.width === 1440 && isPlayer(surface) && surface !== 'player') continue;
              const key = `${surface} ${browserName} ${theme} ${viewport.width}`;
              const dir = join(outRoot, `run-${run}`);
              mkdirSync(dir, { recursive: true });
              const name = `${surface}-${browserName}-${theme}-${viewport.width}.png`;
              const file = join(dir, name);
              const page = pages.get(
                `${browserName}:${theme}:${surface === 'player' ? 'player' : isPlayer(surface) ? 'returning' : 'admin'}`,
              );
              try {
                const selector = selectorOf(surface, viewport.width);
                await page.setViewportSize(viewport);
                await page.goto('about:blank');
                loaded.clear();
                await page.goto(`${fixture.origin}${routeOf(surface)}`, { waitUntil: 'load' });
                if (isPlayer(surface) && surface !== 'player') await openPlayer(page, surface);
                else {
                  try {
                    await page.locator(selector).first().waitFor({ state: 'visible', timeout: 8_000 });
                  } catch {
                    await page.reload({ waitUntil: 'load' });
                    await page.locator(selector).first().waitFor({ state: 'visible', timeout: 20_000 });
                  }
                }
                await page.evaluate((next: Theme) => {
                  document.documentElement.setAttribute('data-theme', next);
                  document.documentElement.classList.remove('theme-fade');
                }, theme);
                await page.locator(selector).first().waitFor({ state: 'visible', timeout: 5000 });
                await page.mouse.move(0, 0);
                // Allow the carousel and expanded card layers to settle before rasterizing gradients.
                if (isPlayer(surface)) await page.waitForTimeout(600);
                await settle(page);
                // Hiding overflow changes the scrollbar and the workbench rebuilds its tab bar. Wait until that rebuild is done.
                await page.locator(selector).first().waitFor({ state: 'visible', timeout: 10_000 });
                // The narrow notice can be ready before the hidden workbench measures its preview on the next frame.
                if (compareStyles && surface === 'workbench') {
                  await page.waitForFunction(
                    () => document.querySelector<HTMLElement>('.pw-split')?.style.getPropertyValue('--pw-split-top'),
                    undefined,
                    { timeout: 10_000 },
                  );
                }
                await assertState(page, surface, theme, viewport.width);
                if (original && (!loaded.has('player') || (!isPlayer(surface) && !loaded.has('admin'))))
                  throw new Error('expected stylesheet was not requested');
                const png = await shoot(page);
                writeFileSync(file, png);
                const previous = saved.get(key);
                if (compareStyles) {
                  const styles = await computedStyles(page);
                  writeFileSync(file + '.json.gz', gzipSync(styles));
                  if (previous) {
                    const same = styles.equals(gunzipSync(readFileSync(previous + '.json.gz')));
                    console.log(`${key} run ${run}: styles ${same ? 'identical' : 'different'}`);
                    if (!same) failures.push(`${key} run ${run}: computed styles differ`);
                  }
                }
                if (previous) {
                  const diff = pixelsDifferent(readFileSync(previous), png);
                  const label = diff.pixels === 0 ? '0' : diff.pixels < 0 ? diff.detail : String(diff.pixels);
                  console.log(`${key} run ${run}: ${label}`);
                  if (diff.pixels !== 0) failures.push(`${key} run ${run}: ${label}`);
                } else {
                  console.log(`${key} run ${run}: baseline`);
                  saved.set(key, file);
                }
              } catch (error) {
                const message = String(error).split('\n')[0] ?? 'failed';
                console.log(`${key} run ${run}: FAIL ${message}`);
                failures.push(`${key} run ${run}: ${message}`);
              }
            }
          }
        }
      }
    }
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    for (const browser of launched.values()) await browser.close().catch(() => undefined);
    await fixture.close();
  }

  console.log(failures.length === 0 ? 'AA_OK' : `AA_FAIL ${failures.length}`);
  for (const failure of failures) console.log(` - ${failure}`);
  if (failures.length) process.exitCode = 1;
}

await main();

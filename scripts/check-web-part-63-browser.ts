import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chatModelsOf } from '../packages/contracts/provider-registry.ts';
import { loadPlaywright, startConsoleFixture } from './console-fixture-24b6.ts';

/**
 * BYOK in a REAL browser (the console fixture with BYOK on): a signed-up player on a phone
 *   - opens 我的信息 → 我的 Key, picks a provider; a key the provider refuses is NOT saved (one plain line, nothing stored),
 *   - saves a working key (a fake provider lists its models): shown as the last four characters only, and the models the key
 *     lists are shown straight away, chat models only; the player picks one;
 *   - chats: the reply's draft AND check carry THAT key and THAT model, and the key is nowhere in the page's DOM or storage;
 *   - changes the model (换模型), chats again: the next reply carries the new model;
 *   - a model that rejects the request shows 模型不可用 (the key stays 可用), the reply fails once and nothing is charged;
 *   - a key the provider refuses shows 不可用 with a plain reason, and the key is deleted at once (the table row is gone);
 *   - every screen of the key sheet (providers, models, a saved key, a refused key) is readable in both themes (the page follows the
 *     system's colour scheme), and by day its tiles keep their colours;
 *   - a plain guest has no BYOK entry at all.
 * The points, the voice and the budget rules are asserted by the unit and integration tests (web-byok-*).
 *
 * Then the points history (消费记录) of a new guest on the same server, in Chromium and, where this machine has it, WebKit. The history
 * answer is replaced by one row of every kind, and the page must paint the credit rows (bonus, grant, daily refill, reset, co-creation
 * reward and adoption) as income and the spending rows as spending, in the day and the night theme:
 *   - a credit row's badge is the green "+" (its text colour and its background) and its points are green, except 余额调整, whose
 *     points keep the plain colour of every row;
 *   - a spending or failed row's badge is the empty round icon (no "+") and its points are not green.
 *
 * usage: node scripts/check-web-part-63-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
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
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const GOOD = 'sk-browser-GOOD-0123456789abcdefQ7Z9';
const BAD = 'sk-browser-BAD-0123456789abcdefK2M4';
const calls: { url: string; authorization: string; model: string }[] = [];
let refuse: 'none' | 'key' | 'model' = 'none';
/** What the fake provider lists for a key: chat models and others; the registry's filter keeps the chat ones. */
const LISTED = {
  data: [
    { id: 'grok-9', display_name: 'Grok 9' },
    { id: 'grok-8-fast', display_name: 'Grok 8 Fast' },
    { id: 'grok-embed-1', display_name: 'Grok Embed' },
    { id: 'grok-7', display_name: 'Grok 7' },
  ],
};
const f = await startConsoleFixture({
  provider: { draftMs: 200, reviewMs: 200 },
  byok: {
    list: async (job) =>
      job.key === BAD ? { ok: false, code: 'XAI_AUTH_FAILED' } : { ok: true, models: chatModelsOf('xai', LISTED) },
    onCall: (url, authorization, model) => {
      calls.push({ url, authorization, model });
      if (refuse === 'key') return new Response('{"error":"bad key"}', { status: 401 });
      if (refuse === 'model' || model === 'grok-7')
        return new Response('{"error":"unsupported model"}', { status: 404 });
      return undefined;
    },
  },
});
const pw = loadPlaywright();
const engines: { name: string; browser: Page }[] = [{ name: 'chromium', browser: f.browser }];

const at = Date.UTC(2026, 10, 19, 4, 5);
const CREDITS = ['bonus', 'grant', 'daily_refill', 'reset', 'cocreation_note', 'cocreation_adopted'] as const;
const debit = { kind: 'reply', at, characterId: 'wei-guagua', model: 'deepseek', voice: true, points: 12, free: false };
const history = (items: unknown[]) => ({
  metered: true,
  balance: 76,
  quota: { total: 100, used: 24 },
  trial: null,
  month: { byModel: [], byCharacter: [] },
  items,
  page: 1,
  hasMore: false,
});
const EVERY_KIND = [
  debit,
  { kind: 'pending', at, characterId: 'wei-guagua', model: 'deepseek', points: 12, free: false },
  { kind: 'failed', at, characterId: 'wei-guagua', refunded: 12, free: false },
  { kind: 'trial', at, characterId: 'wei-guagua', model: 'deepseek' },
  ...CREDITS.map((kind) => ({ kind, at, points: 5 })),
];

/** What the page paints for the day and the night theme: the badge (`::before`) and the points colour of a credit. */
const GREEN = {
  light: { badge: 'rgb(30, 94, 54)', badgeBackground: 'rgb(227, 243, 232)', points: 'rgb(30, 94, 54)' },
  dark: { badge: 'rgb(127, 227, 163)', badgeBackground: 'rgba(127, 227, 163, 0.18)', points: 'rgb(127, 227, 163)' },
} as const;

type Route = { fulfill: (answer: { status: number; contentType: string; body: string }) => Promise<void> };
async function openHistory(page: Page, items: unknown[], theme: 'light' | 'dark') {
  await page.route('**/billing/history', (route: Route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(history(items)) }),
  );
  await page.goto(`${f.origin}/?mode=provider`);
  await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
  await page.evaluate((value: string) => document.documentElement.setAttribute('data-theme', value), theme);
  await page.locator('.site-head .head-account', { hasText: '我的信息' }).filter({ visible: true }).first().click();
  await page.locator('button', { hasText: '消费记录' }).first().click();
  await page.locator('.bl-row').first().waitFor({ timeout: 10_000 });
  // The rows rise in with an animation; wait for the last one to settle before reading colours or taking a picture.
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.bl-row')].every((row) => getComputedStyle(row).opacity === '1'),
  );
}

type PaintedRow = {
  kind: string;
  badgeContent: string;
  badgeColor: string;
  badgeBackground: string;
  badgeBackgroundImage: string;
  pointsColor: string;
};
/** The painted look of every row, by its kind class: the badge and the points. */
const paint = (page: Page): Promise<PaintedRow[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll('.bl-row')].map((row) => {
      const badge = getComputedStyle(row, '::before');
      const points = row.querySelector('.bl-points');
      return {
        kind: [...row.classList].find((name) => name.startsWith('is-'))?.slice(3) ?? '',
        badgeContent: badge.content,
        badgeColor: badge.color,
        badgeBackground: badge.backgroundColor,
        badgeBackgroundImage: badge.backgroundImage,
        pointsColor: points ? getComputedStyle(points).color : '',
      };
    }),
  );

/** Paints the points history in every engine this machine has, day and night, each in its own phone context of a new guest. */
async function pointsHistory() {
  let webkit: { close: () => Promise<void> } | null = null;
  try {
    webkit = await pw.webkit.launch();
    engines.push({ name: 'webkit', browser: webkit });
  } catch (error) {
    console.log(`webkit unavailable on this machine, only Chromium is run here: ${String(error).split('\n')[0]}`);
  }
  try {
    for (const { name, browser } of engines) {
      for (const theme of ['light', 'dark'] as const) {
        const label = `${name}/${theme}`;
        const context = await browser.newContext({
          ...pw.devices[name === 'webkit' ? 'iPhone 15' : 'Pixel 7'],
          viewport: { width: 390, height: 844 },
          deviceScaleFactor: 2,
          ignoreHTTPSErrors: true,
        });
        const page = await context.newPage();
        try {
          await openHistory(page, EVERY_KIND, theme);
          const rows = await paint(page);
          check(rows.length === EVERY_KIND.length, `${label}: ${rows.length} rows, expected ${EVERY_KIND.length}`);
          const green = GREEN[theme];
          const plain = rows.find((row) => row.kind === 'reply');
          check(plain, `${label}: the spending row is there`);
          for (const row of rows) {
            const credit = (CREDITS as readonly string[]).includes(row.kind);
            if (credit) {
              check(row.badgeContent === '"+"', `${label}/${row.kind}: badge shows +, got ${row.badgeContent}`);
              check(row.badgeColor === green.badge, `${label}/${row.kind}: badge colour ${row.badgeColor}`);
              check(
                row.badgeBackground === green.badgeBackground,
                `${label}/${row.kind}: badge background ${row.badgeBackground}`,
              );
              if (row.kind === 'reset')
                check(row.pointsColor === plain?.pointsColor, `${label}/reset: points keep the plain colour`);
              else check(row.pointsColor === green.points, `${label}/${row.kind}: points colour ${row.pointsColor}`);
            } else {
              check(row.badgeContent !== '"+"', `${label}/${row.kind}: a spending badge is not a +`);
              check(row.badgeBackground !== green.badgeBackground, `${label}/${row.kind}: badge is not the green one`);
              check(row.pointsColor !== green.points, `${label}/${row.kind}: points are not green`);
            }
          }
          if (shots) {
            // one credit row and one spending row, newest first
            await page.route('**/billing/history', (route: Route) =>
              route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify(history([{ kind: 'bonus', at, points: 100 }, debit])),
              }),
            );
            await page.reload();
            await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
            await page.evaluate((value: string) => document.documentElement.setAttribute('data-theme', value), theme);
            await page
              .locator('.site-head .head-account', { hasText: '我的信息' })
              .filter({ visible: true })
              .first()
              .click();
            await page.locator('button', { hasText: '消费记录' }).first().click();
            await page.locator('.bl-row').nth(1).waitFor({ timeout: 10_000 });
            await page.waitForTimeout(900);
            await page.screenshot({ path: join(shots, `points-history-${name}-${theme}.png`) });
          }
        } catch (error) {
          problems.push(`${label}: ${String(error).split('\n')[0]}`);
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await webkit?.close().catch(() => undefined);
  }
}

try {
  const ctx = await f.browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  const page: Page = await ctx.newPage();
  page.on('pageerror', (e: unknown) => errors.push(String(e)));
  page.on('console', (m: { type: () => string; text: () => string }) => {
    if (m.type() === 'error' && !/Failed to load resource|status of 4\d\d/.test(m.text()))
      errors.push(`console: ${m.text()}`);
  });
  await page.addInitScript(() =>
    localStorage.setItem('fakebubble.player-prefs.v1', JSON.stringify({ lastViewed: 'wei-guagua' })),
  );
  const shot = async (name: string) => {
    if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
  };
  await page.goto(`${f.origin}/?mode=provider`);
  await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
  // ---- a plain guest has no BYOK
  await page.getByRole('button', { name: '我的信息' }).first().click();
  await page.locator('.mi-sheet').waitFor();
  check((await page.getByText('我的 Key').count()) === 0, 'a plain guest sees no 我的 Key');
  await page.keyboard.press('Escape');
  const principal = f.store
    .all<{
      id: string;
    }>("SELECT id FROM web_principals WHERE kind='guest' ORDER BY rowid DESC")
    .at(0)?.id as string;
  const now = f.clock.now();
  f.store.run(
    'INSERT OR IGNORE INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at) VALUES (?,?,?,?,?,?)',
    principal,
    'byok@example.com',
    'x',
    now,
    now,
    now,
  );
  await page.reload();
  await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
  // ---- the key screen
  await page.getByRole('button', { name: '我的信息' }).first().click();
  await page.locator('.mi-sheet').waitFor();
  await page.getByRole('button', { name: '我的 Key' }).click();
  await page.locator('.byok-form').waitFor();
  check((await page.locator('.byok-chip').count()) >= 3, 'the providers come from the registry');
  check((await page.locator('.byok-terms').count()) === 1, 'ONE terms line');
  await shot('key-empty');
  // ---- night and day: what a screen of the key sheet shows stays readable in both themes, and by day its tiles keep their colours
  /** For each selector: the element's own background, and the contrast of its text against what is really behind it. */
  const measure = async (theme: 'light' | 'dark', selectors: string[]) => {
    await page.emulateMedia({ colorScheme: theme });
    await page.waitForSelector(`html[data-theme="${theme}"]`);
    // the theme change cross-fades for a moment; read the colours once it has settled
    await page.waitForFunction(
      () =>
        !document.documentElement.classList.contains('theme-fade') &&
        !document.getAnimations().some((a) => a instanceof CSSTransition),
    );
    return page.evaluate((list: string[]) => {
      const channels = (css: string) => (css.match(/[\d.]+/g) ?? []).map(Number);
      const luminance = ([r, g, b]: number[]) => {
        const [x, y, z] = [r!, g!, b!].map((v) => {
          const c = v / 255;
          return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
      };
      /** The colour behind an element: translucent backgrounds are laid over the ones beneath, up to the first opaque one. */
      const behind = (el: Element) => {
        const layers: number[][] = [];
        for (let n: Element | null = el; n; n = n.parentElement) {
          const c = channels(getComputedStyle(n).backgroundColor);
          const alpha = c[3] ?? 1;
          if (alpha > 0) layers.push([c[0]!, c[1]!, c[2]!, alpha]);
          if (alpha >= 0.99) break;
        }
        return layers.reduceRight(
          (under, [r, g, b, a]) => [
            r! * a! + under[0]! * (1 - a!),
            g! * a! + under[1]! * (1 - a!),
            b! * a! + under[2]! * (1 - a!),
          ],
          [255, 255, 255],
        );
      };
      return list.flatMap((selector) => {
        const found = [...document.querySelectorAll(selector)];
        if (!found.length) return [{ selector, background: 'missing', ratio: 0 }];
        return found.map((el) => {
          const style = getComputedStyle(el);
          const [hi, lo] = [luminance(behind(el)), luminance(channels(style.color))].sort((x, y) => y - x);
          return { selector, background: style.backgroundColor, ratio: (hi! + 0.05) / (lo! + 0.05) };
        });
      });
    }, selectors) as Promise<{ selector: string; background: string; ratio: number }[]>;
  };
  /** Tiles are white by day, and by night anything but. */
  const DAY: Record<string, string> = {
    '.byok-chip': 'rgb(255, 255, 255)',
    '.byok-row': 'rgb(255, 255, 255)',
    '.byok-card': 'rgb(255, 255, 255)',
    '.byok-card.is-bad': 'rgb(243, 239, 233)',
    '.byok-model-row': 'rgb(228, 241, 233)',
    '.byok-state.is-ok': 'rgb(228, 241, 233)',
    '.byok-state.is-bad': 'rgb(246, 220, 214)',
    '.byok-current .mp-prices .is-free': 'rgb(228, 241, 233)',
  };
  const bothThemes = async (screen: string, selectors: string[]) => {
    const night = await measure('dark', selectors);
    check(
      night.every((m) => m.ratio >= 4.5),
      `night, ${screen}: everything is readable: ${JSON.stringify(night.filter((m) => m.ratio < 4.5))}`,
    );
    check(
      night.every((m) => !(m.selector in DAY) || m.background !== DAY[m.selector]),
      `night, ${screen}: the tiles are not day-coloured`,
    );
    await shot(`${screen}-night`);
    const day = await measure('light', selectors);
    check(
      day.every((m) => m.ratio >= 4.5 && (!(m.selector in DAY) || m.background === DAY[m.selector])),
      `day, ${screen}: readable, and the tiles keep their colours: ${JSON.stringify(day.filter((m) => m.ratio < 4.5 || (m.selector in DAY && m.background !== DAY[m.selector])))}`,
    );
  };
  await bothThemes('key-empty', ['.byok-chip']);
  // a refused key: nothing is saved
  await page.locator('.byok-chip[data-provider="xai"]').click();
  await page.locator('.byok-input').fill(BAD);
  await page.getByRole('button', { name: '验证并保存' }).click();
  await page.locator('.byok-error').filter({ hasText: '没有保存' }).waitFor({ timeout: 10_000 });
  check(f.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_keys')!.n === 0, 'a failed test saved nothing');
  check((await page.locator('.byok-input').inputValue()) === '', 'the box is emptied after the attempt');
  await shot('key-failed');
  // a working key: saved, last four only, its chat models listed at once
  await page.locator('.byok-input').fill(GOOD);
  await page.getByRole('button', { name: '验证并保存' }).click();
  await page.locator('.byok-list').waitFor({ timeout: 10_000 });
  const listed = await page.locator('.byok-list .byok-row-id').allTextContents();
  check(
    listed.join(',') === 'grok-9,grok-8-fast,grok-7',
    `the models the key lists, chat models only: ${listed.join(',')}`,
  );
  check(!listed.includes('grok-embed-1'), 'a non-chat model is not offered');
  check((await page.locator('.byok-saved').textContent())?.includes(GOOD.slice(-4)), 'saved, with the last four');
  await shot('key-models');
  await bothThemes('key-models', ['.byok-row', '.byok-row-id', '.byok-saved', '.byok-count']);
  await page.locator('.byok-row', { hasText: 'grok-9' }).click();
  await page.locator('.byok-row.is-picked', { hasText: 'grok-9' }).waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: '完成' }).click();
  const stored = f.store.get<{ last4: string; sealed: Buffer }>('SELECT last4,sealed FROM web_byok_keys')!;
  check(stored.last4 === GOOD.slice(-4), 'only the last four are stored in the clear');
  check(!stored.sealed.includes(Buffer.from(GOOD.slice(0, 16))), 'the stored value is sealed');
  check(
    f.store.get<{ model: string }>('SELECT model FROM web_byok_selection')?.model === 'grok-9',
    'the model was chosen',
  );
  check(
    f.store.all<{ models_json: string }>('SELECT models_json FROM web_byok_keys').every((r) => r.models_json === '[]'),
    'no list of models is stored',
  );
  await shot('key-saved');
  await bothThemes('key-saved', ['.byok-card', '.byok-model-row', '.byok-last4', '.byok-state.is-ok']);
  // ---- the key is nowhere in the page
  const everywhere = await page.evaluate(() => [
    document.documentElement.outerHTML,
    JSON.stringify({ ...localStorage }),
    JSON.stringify({ ...sessionStorage }),
  ]);
  check(!everywhere.join('\n').includes(GOOD.slice(0, 20)), 'the key is not in the DOM or storage');
  // ---- a reply is written on the player's key
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  const card = page.locator('.card-slot.is-active');
  await card.click({ force: true });
  await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
  await page.locator('.card-slot.is-active .chat-head [aria-haspopup]').first().click();
  await page
    .locator('.chat-menu-item', { hasText: /大脑|模型/ })
    .first()
    .click();
  await page.locator('.mp-sheet').waitFor({ timeout: 5000 });
  await bothThemes('model-picker-byok', ['.byok-current .mp-prices .is-free']);
  await page.keyboard.press('Escape');
  await page.locator('.mp-sheet').waitFor({ state: 'detached', timeout: 5000 });
  const send = async (text: string) => {
    const area = page.locator('.card-slot.is-active textarea');
    await area.fill(text);
    await page.locator('.card-slot.is-active .send-button').click();
  };
  /** Waits (on the database, the page only follows) until the NEXT reply after `count` operations is published or has failed. */
  const settled = async (count: number) => {
    for (let i = 0; i < 300; i++) {
      const rows = f.store.all<{ status: string }>('SELECT status FROM web_operations ORDER BY created_at');
      const row = rows[count];
      if (row && ['published', 'failed'].includes(row.status)) return row.status;
      await wait(150);
    }
    return 'timeout';
  };
  await send('今天过得怎么样');
  check((await settled(0)) === 'published', "the reply on the player's key was published");
  check(
    calls.length >= 2 && calls.every((c) => c.authorization === `Bearer ${GOOD}` && c.url.includes('api.x.ai')),
    `every text call of the reply used the player's key and provider: ${JSON.stringify(calls.map((c) => c.url))}`,
  );
  check(
    calls.every((c) => c.model === 'grok-9'),
    `the draft and the check both ran on the picked model: ${JSON.stringify(calls.map((c) => c.model))}`,
  );
  check(
    f.store.get<{ n: number }>("SELECT count(*) n FROM web_provider_attempts WHERE provider='byok'")!.n >= 2,
    'the calls are recorded under the bookkeeping provider',
  );
  await shot('chat-reply');
  // ---- change the model at any time: the next reply carries it
  const openKeys = async () => {
    await page.reload();
    await page.getByRole('button', { name: '我的信息' }).first().click();
    await page.locator('.mi-sheet').waitFor();
    await page.getByRole('button', { name: '我的 Key' }).click();
  };
  await openKeys();
  await page.locator('.byok-model-row').click();
  await page.locator('.byok-row').first().waitFor({ timeout: 10_000 });
  await page.locator('.byok-row', { hasText: 'grok-8-fast' }).click();
  await page.locator('.byok-row.is-picked', { hasText: 'grok-8-fast' }).waitFor({ timeout: 5000 });
  await shot('key-changed');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  check(
    f.store.get<{ model: string }>('SELECT model FROM web_byok_selection')?.model === 'grok-8-fast',
    'the model was changed',
  );
  await card.click({ force: true });
  await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
  const before = calls.length;
  await send('换个模型再聊');
  check((await settled(1)) === 'published', 'the reply on the new model was published');
  check(
    calls.length === before + 2 && calls.slice(before).every((c) => c.model === 'grok-8-fast'),
    `the next reply ran on the new model: ${JSON.stringify(calls.slice(before).map((c) => c.model))}`,
  );
  // ---- a model that rejects the request: the reply fails once, charged nothing; the key stays 可用, the model is 不可用
  refuse = 'model';
  const rejectedAt = calls.length;
  await send('这个模型不行');
  check((await settled(2)) === 'failed', 'the rejected reply failed; it was not rescued by another model');
  check(calls.length === rejectedAt + 1, 'one call, never retried');
  check(f.store.get<{ n: number }>('SELECT count(*) n FROM web_model_refusals')!.n === 1, 'the model is marked 不可用');
  await openKeys();
  await page.locator('.byok-state.is-bad', { hasText: '模型不可用' }).waitFor({ timeout: 10_000 });
  check(
    (await page.locator('.byok-reason').textContent())?.includes('换一个'),
    'one plain sentence: choose another model',
  );
  await shot('model-bad');
  await page.locator('.byok-model-row').click();
  await page.locator('.byok-row', { hasText: 'grok-9' }).click();
  await page.locator('.byok-row.is-picked', { hasText: 'grok-9' }).waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  check(
    f.store.get<{ n: number }>('SELECT count(*) n FROM web_model_refusals')!.n === 0,
    'choosing another model clears it',
  );
  const charged = f.store
    .all<{ status: string; net: number }>(
      'SELECT o.status status, -COALESCE((SELECT SUM(delta) FROM web_points_events e WHERE e.operation_id = o.id), 0) net FROM web_operations o ORDER BY o.created_at',
    )
    .map((r) => `${r.status}:${r.net}`);
  check(
    JSON.stringify(charged) === JSON.stringify(['published:2', 'published:2', 'failed:0']),
    `text is free on the player's key, voice costs its normal price, a failed reply nets nothing: ${JSON.stringify(charged)}`,
  );
  // ---- a key the provider refuses: 不可用 with a plain reason; no fallback to the owner models
  refuse = 'key';
  await page.reload();
  await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
  await card.click({ force: true });
  await page.locator('.page-shell[data-phase="chat"]').waitFor({ timeout: 10_000 });
  const callsBefore = calls.length;
  await send('再说一句');
  check((await settled(3)) === 'failed', 'the refused reply failed; it was not rescued by another model');
  check(calls.length === callsBefore + 1, 'one call, no fallback to another model');
  refuse = 'none';
  await page.reload();
  await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
  await page.getByRole('button', { name: '我的信息' }).first().click();
  await page.getByRole('button', { name: '我的 Key' }).click();
  await page.locator('.byok-state.is-bad').waitFor();
  check((await page.locator('.byok-reason').textContent())?.includes('无效'), 'the reason is one plain sentence');
  await shot('key-bad');
  await bothThemes('key-bad', ['.byok-card.is-bad', '.byok-reason', '.byok-remove', '.byok-state.is-bad']);
  // ---- delete: at once, the sealed value is gone
  await page.locator('.byok-remove').first().click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.locator('.byok-form').waitFor({ timeout: 10_000 });
  check(f.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_keys')!.n === 0, 'the key row is deleted');
  check(f.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_selection')!.n === 0, 'and its selection');
  check(errors.length === 0, `page errors: ${errors.join(' | ')}`);
  await pointsHistory();
} finally {
  await f.close();
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
assert.ok(engines.length >= 1);
console.log(`byok and points history browser check passed (points history: ${engines.map((e) => e.name).join(', ')})`);

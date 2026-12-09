import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadPlaywright, startConsoleFixture } from './console-fixture-24b6.ts';

/**
 * The points history in REAL browsers, on the built player (the console fixture: the real local server and the player build it
 * serves, so the stylesheet is the one the player pages load). The history answer is replaced by one row of every kind, and the page
 * must paint the credit rows (bonus, grant, daily refill, reset, co-creation reward and adoption) as income and the spending rows as
 * spending, in the day and the night theme:
 *
 *   - a credit row's badge is the green "+" (its text colour and its background) and its points are green, except 余额调整, whose
 *     points keep the plain colour of every row;
 *   - a spending or failed row's badge is the empty round icon (no "+") and its points are not green.
 *
 * Runs in Chromium and, where this machine has it, WebKit. Optional screenshot directory: one credit row and one spending row per
 * engine and theme, phone width.
 *
 * usage: node scripts/check-web-points-history-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Any = any;
const problems: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};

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

const f = await startConsoleFixture({ signup: true, freeTier: true });
const pw = loadPlaywright();
const engines: { name: string; browser: Any }[] = [{ name: 'chromium', browser: f.browser }];
let webkit: { close: () => Promise<void> } | null = null;
try {
  webkit = await pw.webkit.launch();
  engines.push({ name: 'webkit', browser: webkit });
} catch (error) {
  console.log(`webkit unavailable on this machine, only Chromium is run here: ${String(error).split('\n')[0]}`);
}

async function openHistory(page: Any, items: unknown[], theme: 'light' | 'dark') {
  await page.route('**/billing/history', (route: Any) =>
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

/** The painted look of every row, by its kind class: the badge and the points. */
const paint = (page: Any) =>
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
        const plain = rows.find((row: Any) => row.kind === 'reply');
        check(plain, `${label}: the spending row is there`);
        for (const row of rows as Any[]) {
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
          await page.route('**/billing/history', (route: Any) =>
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
  await f.close();
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
assert.ok(engines.length >= 1);
console.log(`points history browser check passed (${engines.map((e) => e.name).join(', ')})`);
process.exit(0);

import './player-build-guard.ts';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { startConsoleFixture } from './console-fixture-24b6.ts';

/**
 * Part 63 in a REAL browser (the console fixture with BYOK on): a signed-up player on a phone
 *   - opens 我的信息 → 我的 Key, picks a provider, a key the provider refuses is NOT saved (one plain line, nothing stored),
 *   - saves a working key: shown as the last four characters only, with every model the key lists, one chosen;
 *   - chats: the reply call carries THAT key (and the player's chosen model), and the key is nowhere in the page's DOM or storage;
 *   - a key the provider later refuses shows 不可用 with a plain reason, and the key is deleted at once (the table row is gone);
 *   - a plain guest has no BYOK entry at all.
 * The voice cap and the budget rules are asserted by the unit and integration tests (web-byok-63).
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
const calls: { url: string; authorization: string }[] = [];
let refuse = false;
const f = await startConsoleFixture({
  provider: { draftMs: 200, reviewMs: 200 },
  byok: {
    probe: async (job) =>
      job.key === BAD
        ? { ok: false, code: 'XAI_AUTH_FAILED' }
        : {
            ok: true,
            models: ['grok-9', 'grok-8-fast', 'grok-embed-1', 'grok-7'],
          },
    onCall: (url, authorization) => {
      calls.push({ url, authorization });
      return refuse ? new Response('{"error":"bad key"}', { status: 401 }) : undefined;
    },
  },
});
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
  // a refused key: nothing is saved
  await page.locator('.byok-chip[data-provider="xai"]').click();
  await page.locator('.byok-input').fill(BAD);
  await page.getByRole('button', { name: '验证并保存' }).click();
  await page.locator('.byok-error').filter({ hasText: '没有保存' }).waitFor({ timeout: 10_000 });
  check(f.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_keys')!.n === 0, 'a failed test saved nothing');
  check((await page.locator('.byok-input').inputValue()) === '', 'the box is emptied after the attempt');
  await shot('key-failed');
  // a working key: saved, last four only, its models listed
  await page.locator('.byok-input').fill(GOOD);
  await page.getByRole('button', { name: '验证并保存' }).click();
  await page.locator('.byok-list').waitFor({ timeout: 10_000 });
  const listed = await page.locator('.byok-list .byok-model').allTextContents();
  check(listed.includes('grok-9') && listed.includes('grok-7'), `every model the key lists: ${listed.join(',')}`);
  check(!listed.includes('grok-embed-1'), 'a non-chat model is not offered');
  await shot('key-models');
  await page.locator('.byok-list .byok-model', { hasText: 'grok-9' }).click();
  await page
    .locator('.byok-sheet, .mp-sheet')
    .first()
    .waitFor({ state: 'detached', timeout: 5000 })
    .catch(() => {});
  const stored = f.store.get<{ last4: string; sealed: Buffer }>('SELECT last4,sealed FROM web_byok_keys')!;
  check(stored.last4 === GOOD.slice(-4), 'only the last four are stored in the clear');
  check(!stored.sealed.includes(Buffer.from(GOOD.slice(0, 16))), 'the stored value is sealed');
  check(
    f.store.get<{ model: string }>('SELECT model FROM web_byok_selection')?.model === 'grok-9',
    'the model was chosen',
  );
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
    f.store.get<{ n: number }>("SELECT count(*) n FROM web_provider_attempts WHERE provider='byok'")!.n >= 2,
    'the calls are recorded under the bookkeeping provider',
  );
  await shot('chat-reply');
  // ---- a key the provider refuses: 不可用 with a plain reason; no fallback to the owner models
  refuse = true;
  const callsBefore = calls.length;
  await send('再说一句');
  check((await settled(1)) === 'failed', 'the refused reply failed; it was not rescued by another model');
  check(calls.length === callsBefore + 1, 'one call, no fallback to another model');
  check(
    f.store.get<{ n: number }>(
      "SELECT count(*) n FROM web_points_events WHERE source IN ('spend','refund') AND operation_id IS NOT NULL",
    )!.n === 0,
    'no points were charged or refunded for either reply',
  );
  refuse = false;
  await page.reload();
  await page.locator('.card-slot.is-active').waitFor({ timeout: 20_000 });
  await page.getByRole('button', { name: '我的信息' }).first().click();
  await page.getByRole('button', { name: '我的 Key' }).click();
  await page.locator('.byok-state.is-bad').waitFor();
  check((await page.locator('.byok-reason').textContent())?.includes('无效'), 'the reason is one plain sentence');
  await shot('key-bad');
  // ---- delete: at once, the sealed value is gone
  await page.locator('.byok-remove').first().click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.locator('.byok-form').waitFor({ timeout: 10_000 });
  check(f.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_keys')!.n === 0, 'the key row is deleted');
  check(f.store.get<{ n: number }>('SELECT count(*) n FROM web_byok_selection')!.n === 0, 'and its selection');
  check(errors.length === 0, `page errors: ${errors.join(' | ')}`);
} finally {
  await f.close();
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log('part 63 browser check passed');

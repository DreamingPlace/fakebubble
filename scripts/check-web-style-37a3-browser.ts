import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startConsoleFixture } from './console-fixture-24b6.ts';
import { quietWait, watchRequests } from './console-quiet.ts';
import { pickRehearsal, REHEARSAL_READY, rehearsalTopics, hasRehearsalTopic } from './rehearsal-picker-ui.ts';

/**
 * Checks in a REAL browser, on the synthetic site of console-fixture-24b6.ts with its OFFLINE provider and judge. At 1440×900
 * and 1280×800, 多轮预演 with DeepSeek·旧 next to DeepSeek·新:
 *   - 自然度新版 is a checkbox that needs a 新+档案 column and goes with it; the run here does not use it;
 *   - 评估说话方式 is off at first (the button names 32 calls); pressing it adds one judge call per column (34) and the start says so;
 *   - when the run is done the counts table has 说了自己的事 / 主动起话题 / 情绪起伏 as `n / 8`, and 以问句结尾 with its target;
 *   - no id, email or nickname on the screen; no sideways scroll; no browser error.
 *
 * usage: node scripts/check-web-style-37a3-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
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
  const detail = await (await f.post('characters/wei-guagua/detail', {})).json();
  const profile = structuredClone(detail.published.profile);
  profile.template.version += 1;
  await f.post('characters/wei-guagua/save', { expectedRevision: detail.draft?.revision ?? null, profile });

  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    const at = `${width}`;
    await page.goto(`${f.origin}/?mode=provider-admin#/characters/wei-guagua`);
    await page.reload();
    await page.getByText('预演', { exact: true }).first().click();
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
    const v8 = page.locator('.rh-toggle[data-model="deepseek-v8"]');
    if ((await v8.getAttribute('aria-pressed')) !== 'true') await v8.click();
    await wait(800);
    // 评估说话方式 is a checkbox (its label carries the tip), not a toggle button.
    const styleToggle = page.locator('.rh-opts label.rh-opt', { hasText: '评估说话方式' });
    const styleBox = styleToggle.locator('input[data-opt="style"]');
    check(!(await styleBox.isChecked()), `${at}: 评估说话方式 is off at first`);
    const send = page.locator('[data-pw-send="rehearsal"]');
    await send.waitFor();
    check(/32 次调用/.test((await send.textContent()) as string), `${at}: off, the button names 32 calls`);
    await page.mouse.move(5, 5);
    await shot(`style-setup-off-${at}`);
    // 自然度新版 is a third checkbox of the row: it needs a 新+档案 or 新+档案+梗 column, and is the run's own choice
    const naturalBox = page.locator('.rh-opts label.rh-opt input[data-opt="natural"]');
    check(await naturalBox.isDisabled(), `${at}: 自然度新版 cannot be ticked with only 旧 and 新 columns`);
    const profileColumn = page.locator('.rh-toggle[data-model="deepseek-v8p"]');
    await profileColumn.click();
    await page.waitForFunction(
      () => !(document.querySelector('input[data-opt="natural"]') as HTMLInputElement | null)?.disabled,
      null,
      { timeout: 15_000 },
    );
    await naturalBox.click();
    await page.waitForFunction(() => /自然度新版/.test(document.querySelector('.rh-opts')?.textContent ?? ''), null, {
      timeout: 5_000,
    });
    check(await naturalBox.isChecked(), `${at}: 自然度新版 reads as ticked`);
    await wait(500);
    await shot(`natural-option-on-${at}`);
    await profileColumn.click();
    await page.waitForFunction(
      () => (document.querySelector('input[data-opt="natural"]') as HTMLInputElement | null)?.disabled === true,
      null,
      { timeout: 15_000 },
    );
    check(!(await naturalBox.isChecked()), `${at}: taking the 新+档案 column away clears the option`);
    await wait(500);
    await styleBox.click();
    await page.waitForFunction(
      () => /34 次调用/.test(document.querySelector('[data-pw-send="rehearsal"]')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    check(await styleBox.isChecked(), `${at}: the checkbox reads as ticked`);
    await styleToggle.locator('span').first().hover();
    await wait(500);
    await shot(`style-setup-on-${at}`);
    await page.mouse.move(5, 5);
    const runsBefore = await page.locator('.rh-run').count();
    await send.click();
    await send.click();
    await page.locator('.rh-grid').waitFor({ timeout: 15_000 });
    const started = bodies.filter((b) => /rehearsal\/start/.test(b.url)).at(-1)!;
    check(JSON.parse(started.body).style === true, `${at}: the start carries style: true (${started.body})`);
    check(!/naturalWriter/.test(started.body), `${at}: a run without the option does not carry it (${started.body})`);
    await page.waitForFunction(
      (n: number) =>
        document.querySelectorAll('.rh-run').length > n &&
        /完成/.test(document.querySelector('.rh-runhead .admin-badge')?.textContent ?? ''),
      runsBefore,
      { timeout: 120_000 },
    );
    await page.locator('.seg-button', { hasText: '统计' }).click();
    await page.locator('.rh-counts').waitFor();
    await wait(900);
    const rows: string[] = await page
      .locator('.rh-counts tbody tr')
      .evaluateAll((trs: HTMLElement[]) => trs.map((tr) => tr.innerText.replace(/\s+/g, ' ')));
    const own = rows.find((r) => r.startsWith('说了自己的事'));
    const topic = rows.find((r) => r.startsWith('主动起话题'));
    const feeling = rows.find((r) => r.startsWith('情绪起伏'));
    const question = rows.find((r) => r.startsWith('以问句结尾'));
    check(own && /\d \/ 8 \d \/ 8$/.test(own), `${at}: 说了自己的事 is n / 8 per column (${own})`);
    check(topic && /\d \/ 8 \d \/ 8$/.test(topic), `${at}: 主动起话题 (${topic})`);
    check(feeling && /\d \/ 8 \d \/ 8$/.test(feeling), `${at}: 情绪起伏 (${feeling})`);
    check(
      question && /目标/.test(question) && /\d \/ 8/.test(question),
      `${at}: 以问句结尾 stays, with its target (${question})`,
    );
    check(!rows.some((r) => /^答全每条/.test(r) && /未得出|等待/.test(r)), `${at}: nothing left waiting`);
    const order = rows.map((r) => r.split(' ')[0]);
    check(
      order.indexOf('说了自己的事') < order.indexOf('主动起话题') &&
        order.indexOf('情绪起伏') < order.indexOf('以问句结尾'),
      `${at}: the three counts sit before 以问句结尾 (${order})`,
    );
    await shot(`style-counts-${at}`);
    const all = await page.evaluate(() => ({
      text: document.body.innerText,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      tableOverflow: Math.max(
        0,
        ...Array.from(document.querySelectorAll('.rh-counts')).map(
          // inside `.rh-scroll` the table is meant to be wider than the panel and scrolls there
          (t) =>
            t.parentElement?.classList.contains('rh-scroll') ? 0 : t.scrollWidth - (t.parentElement?.clientWidth ?? 0),
        ),
      ),
    }));
    check(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(all.text), `${at}: an id is on the screen`);
    check(!/@|初识|亲近朋友|恋人/.test(all.text), `${at}: an email or relationship wording on the screen`);
    check(all.overflow <= 0, `${at}: sideways scroll of ${all.overflow}px`);
    check(all.tableOverflow <= 0, `${at}: the counts table overflows its box by ${all.tableOverflow}px`);
    await page.keyboard.press('Escape');
    await wait(400);
  }
  check(errors.length === 0, `browser errors: ${errors.join(' | ')}`);
} finally {
  await f.close();
}
assert.deepEqual(problems, [], problems.join('\n'));
console.log('part 37a-3 browser checks passed');

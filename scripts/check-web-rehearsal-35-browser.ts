import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startConsoleFixture } from './console-fixture-24b6.ts';
import { quietWait, watchRequests } from './console-quiet.ts';
import { pickRehearsal, REHEARSAL_READY, rehearsalTopics, hasRehearsalTopic } from './rehearsal-picker-ui.ts';

/**
 * 多轮预演 in a REAL browser, on the synthetic site of console-fixture-24b6.ts with its OFFLINE provider (nothing leaves the
 * machine; every call is a scripted answer after a short wait). At 1280×800 and 1440×900:
 *   - a script editor (a saved script of 6 turns, the name, the count);
 *   - the paid button names the calls and the total, a first click only arms it, the second sends exactly the confirmed total;
 *   - a three-model run: the conversations side by side, aligned by turn, one column per model, mid-conversation and finished;
 *   - the counts per model; the 梗与故事 hit / miss table;
 *   - 配音 on a finished reply: the cost on the idle button, a first click that only arms it, a second that voices exactly that one reply
 *     (one request, the other buttons off while it runs), a free 播放 afterwards that plays the line, a failed click that says so and a new click that retries;
 *   - NO relationship selector, no 初识 / 朋友 / 亲近朋友 / 恋人, no test slider, anywhere on the page or in a request;
 *   - no id on the screen; no sideways scroll; no solid primary added by the panel.
 *
 * usage: node scripts/check-web-rehearsal-35-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Page = any;
const SIZES = [
  [1440, 900],
  [1280, 800],
  [1100, 800], // Under 1280 px 多轮预演 is still the wide drawer
] as const;
const problems: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};
const errors: string[] = [];
/** The request ids of the 配音 clicks this check answers with a 409 itself. */
const injectedSpeakIds = new Set<string>();
const requestIdOf = (body: string | null): string => {
  try {
    return String((JSON.parse(body ?? '{}') as { requestId?: unknown }).requestId);
  } catch {
    return '';
  }
};
/** While set, the run's price read is answered with a failure the page has no code for (provoked by this check). */
let failEstimates = false;
const f = await startConsoleFixture({ provider: { draftMs: 350, reviewMs: 350 }, speech: true });
try {
  const page: Page = await f.context.newPage();
  page.on('pageerror', (error: unknown) => errors.push(`pageerror ${String(error)}`));
  page.on('console', (m: { type: () => string; text: () => string }) => {
    if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  page.on(
    'response',
    (r: { status: () => number; url: () => string; request: () => { postData: () => string | null } }) => {
      // the refusal this check injects into one 配音 click is not a page error; any other 409 on rehearsal-speak is
      const injected =
        r.status() === 409 &&
        /rehearsal-speak$/.test(r.url()) &&
        injectedSpeakIds.has(requestIdOf(r.request().postData()));
      if (r.status() >= 400 && !injected && !(r.status() === 409 && /speech-estimate$/.test(r.url()) && failEstimates))
        errors.push(`${r.status()} ${r.url()}`);
    },
  );
  // Every clip the page plays: its source, recorded when play() is called (headless Chromium has no sound device).
  await page.addInitScript(() => {
    const played: string[] = [];
    (window as unknown as { __played: string[] }).__played = played;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      played.push(this.src);
      queueMicrotask(() => this.dispatchEvent(new Event('ended')));
      return Promise.resolve();
    };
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
  // a saved draft for the role (a 预演 runs on the SAVED draft)
  const detail = await (await f.post('characters/wei-guagua/detail', {})).json();
  const profile = structuredClone(detail.published.profile);
  profile.template.version += 1;
  await f.post('characters/wei-guagua/save', { expectedRevision: detail.draft?.revision ?? null, profile });

  for (const [width, height] of SIZES) {
    await page.setViewportSize({ width, height });
    await page.goto(`${f.origin}/?mode=provider-admin#/characters/wei-guagua`);
    await page.reload();
    await page.getByText('预演', { exact: true }).first().click();
    // From 1280 px 多轮预演 is the second half of the 预演 tab (no button, no drawer).
    // Below 1280 px the two halves are in the page too (no drawer, rule: no drawers), so every
    // width has both halves; and 多轮预演 picks its script with two menus (测试集 · 题目), not a rail of buttons.
    const split = true;
    await page.locator(`.pw-split .pw-half-rehearsal ${REHEARSAL_READY}`).first().waitFor({ timeout: 20_000 });
    await wait(1200);
    const at = `${width}`;

    // ---- no relationship concept anywhere ----
    const page0 = await page.evaluate(() => ({
      text: document.body.innerText,
      ranges: document.querySelectorAll('input[type="range"]').length,
      labels: [...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')),
    }));
    check(!/初识|亲近朋友|恋人|预演关系/.test(page0.text), `${at}: relationship wording on the page`);
    check(!page0.labels.includes('预演关系'), `${at}: a 预演关系 control`);
    check(page0.ranges === 0, `${at}: a slider on the page`);
    await shot(`preview-no-relationship-${at}`);

    if (split) {
      const halves = await page.locator('.pw-split > .pw-half').count();
      check(halves === 2, `${at}: the 预演 tab is two halves (${halves})`);
      check((await page.locator('[data-pw-rehearsal]').count()) === 0, `${at}: no 多轮预演 button beside the halves`);
      await shot(`preview-split-${at}`);
    }
    // 多轮预演 picks its script with two menus (测试集 · 题目), not a rail of buttons.
    await page.locator(`${REHEARSAL_READY}`).first().waitFor({ timeout: 10_000 });
    await wait(900);

    // ---- the script editor ----
    // (「＋ 新脚本」 is the last 题目 of 我的脚本; the script fold opens with it)
    await pickRehearsal(page, '＋ 新脚本');
    await page.locator('.rh-editor input[type="text"]').fill(`脚本${at}`);
    await page
      .locator('.rh-editor textarea')
      .fill(['嗨，在干嘛呢', '今天有点无聊', '刚吃完饭', '周末你怎么过', '突然想吃火锅', '好啦我去洗碗了'].join('\n'));
    await wait(400);
    check((await page.locator('.rh-count').textContent()) === '6 轮', `${at}: the count reads 6 轮`);
    await shot(`script-editor-${at}`);
    await page.locator('.rh-editor .rh-actions button', { hasText: '保存' }).click();
    await wait(900);
    check(await hasRehearsalTopic(page, `脚本${at}`), `${at}: the saved script is a 题目 of 我的脚本`);

    // ---- a three-model run on 日常闲聊 ----
    await pickRehearsal(page, '日常闲聊');
    for (const id of ['gemini', 'xai']) {
      const t = page.locator(`.rh-toggle[data-model="${id}"]`);
      if ((await t.getAttribute('aria-pressed')) !== 'true') await t.click();
    }
    await wait(700);
    const send = page.locator('[data-pw-send="rehearsal"]');
    await send.waitFor();
    const label = (await send.textContent()) as string;
    check(/48 次调用/.test(label) && /\$/.test(label), `${at}: the button names 48 calls and the total (${label})`);
    const runsBefore = await page.locator('.rh-run').count();
    const before = bodies.filter((b) => /rehearsal\/start/.test(b.url)).length;
    await send.click();
    check((await send.getAttribute('data-state')) === 'confirm', `${at}: the first click only arms the button`);
    check(
      bodies.filter((b) => /rehearsal\/start/.test(b.url)).length === before,
      `${at}: the first click sent nothing`,
    );
    await shot(`estimate-confirm-${at}`);
    await send.click();
    await page.locator('.rh-grid').waitFor({ timeout: 15_000 });
    const started = bodies.filter((b) => /rehearsal\/start/.test(b.url)).at(-1)!;
    const sent = JSON.parse(started.body);
    check(!('relationship' in sent), `${at}: the request carries no relationship`);
    check(
      Number.isSafeInteger(sent.acknowledgeMicros) && sent.acknowledgeMicros > 0,
      `${at}: the confirmed total is sent`,
    );
    // mid-conversation: some replies are in, others still wait
    await page.waitForFunction(() => document.querySelectorAll('.rh-cell[data-state="done"]').length >= 6, null, {
      timeout: 30_000,
    });
    const heads = await page.locator('.rh-head').allTextContents();
    check(
      heads.length === 4 && heads.slice(1).join(',') === 'DeepSeek,Gemini 3.8 Flash,Grok 4.7',
      `${at}: one column per model (${heads})`,
    );
    await shot(`three-models-mid-${at}`);
    // aligned: every row's cells share the row's top
    const rows = await page.evaluate(() => {
      const grid = document.querySelector('.rh-grid')!;
      const cells = [...grid.querySelectorAll('.rh-player, .rh-cell')] as HTMLElement[];
      const byRow = new Map<number, number>();
      for (const c of cells)
        byRow.set(
          Math.round(c.getBoundingClientRect().top),
          (byRow.get(Math.round(c.getBoundingClientRect().top)) ?? 0) + 1,
        );
      return { rows: [...byRow.values()], cols: getComputedStyle(grid).gridTemplateColumns.split(' ').length };
    });
    check(
      rows.cols === 4 && rows.rows.every((n: number) => n === 4),
      `${at}: the turns are aligned across the columns (${JSON.stringify(rows)})`,
    );
    await page.waitForFunction(
      (n: number) =>
        document.querySelectorAll('.rh-run').length > n &&
        /完成/.test(document.querySelector('.rh-runhead .admin-badge')?.textContent ?? ''),
      runsBefore,
      { timeout: 90_000 },
    );
    await shot(`three-models-done-${at}`);

    // ---- 配音: one click voices one finished reply ----
    if (width === 1440) {
      const speaks = () => bodies.filter((b) => /rehearsal-speak/.test(b.url));
      await page.waitForFunction(
        () => document.querySelectorAll('.rh-voice .pw-send:not([disabled])').length >= 3,
        null,
        {
          timeout: 15_000,
        },
      );
      const done = await page.locator('.rh-cell[data-state="done"]').count();
      check(
        (await page.locator('.rh-cell[data-state="done"] .rh-voice').count()) === done,
        `${at}: every finished reply has 配音`,
      );
      check(
        (await page.locator('.rh-cell:not([data-state="done"]) .rh-voice').count()) === 0,
        `${at}: no 配音 on a reply that is not finished`,
      );
      const first = page.locator('.rh-cell[data-state="done"] .rh-voice').first();
      const second = page.locator('.rh-cell[data-state="done"] .rh-voice').nth(1);
      const button = first.locator('button.pw-send');
      check(
        /^配音 · 约 \$/.test((await button.textContent()) ?? ''),
        `${at}: the idle button shows the cost (${await button.textContent()})`,
      );
      const spokenBefore = speaks().length;
      await button.click();
      check(
        (await button.getAttribute('data-state')) === 'confirm',
        `${at}: the first 配音 click only arms the button`,
      );
      check(speaks().length === spokenBefore, `${at}: the first 配音 click sent nothing`);
      await shot(`voice-confirm-${at}`);
      // A first failure is the page's own line, and a new click is a new request.
      let failed = false;
      await page.route(
        '**/rehearsal-speak',
        async (route: {
          fulfill: (r: object) => Promise<void>;
          fallback: () => Promise<void>;
          request: () => { postData: () => string | null };
        }) => {
          if (!failed) {
            failed = true;
            injectedSpeakIds.add(requestIdOf(route.request().postData()));
            await route.fulfill({
              status: 409,
              contentType: 'application/json',
              body: JSON.stringify({ error: { code: 'SPEECH_PROVIDER_FAILED' } }),
            });
            return;
          }
          await route.fallback();
        },
      );
      await button.click();
      await first.locator('.rh-voice-fault .admin-error-text').waitFor({ timeout: 10_000 });
      check(
        /结果未确认.*预留的金额保留/.test((await first.locator('.rh-voice-fault').textContent()) ?? ''),
        `${at}: a 配音 without a clear answer says so on that reply, and that its money stays held`,
      );
      check(
        (await first.locator('.rh-voice-fault').innerText()).includes('SPEECH_PROVIDER_FAILED') === false,
        `${at}: the code is not the text`,
      );
      check(!(await button.isDisabled()), `${at}: the failed reply can be tried again`);
      await shot(`voice-error-${at}`);
      await button.click();
      await button.click();
      // While it runs: this reply says so, the other replies' buttons are off, a second click on it sends nothing.
      await page.locator('.rh-voice[data-state="speaking"]').waitFor({ timeout: 5000 });
      check(await second.locator('button.pw-send').isDisabled(), `${at}: another reply's 配音 is off while one runs`);
      await shot(`voice-running-${at}`);
      await page
        .locator('.rh-voice[data-state="ready"], .rh-voice[data-state="playing"]')
        .first()
        .waitFor({ timeout: 15_000 });
      check(
        speaks().length === spokenBefore + 2,
        `${at}: one request per confirmed click (${speaks().length - spokenBefore})`,
      );
      const ids = speaks()
        .slice(spokenBefore)
        .map((b) => JSON.parse(b.body).requestId);
      check(new Set(ids).size === 2, `${at}: a new click is a new request id`);
      const sentBody = JSON.parse(speaks().at(-1)!.body);
      check(
        Object.keys(sentBody).sort().join() === 'acknowledgeMicros,model,requestId,runId,turn' && sentBody.turn >= 1,
        `${at}: the 配音 request names the reply and the confirmed cost (${Object.keys(sentBody)})`,
      );
      check(
        /已配音|播放中/.test((await first.locator('.pw-listen-status').textContent()) ?? ''),
        `${at}: the reply says it is voiced`,
      );
      // a voiced reply plays again for free: 播放 is on screen, the paid button is gone
      await page.waitForFunction(() => !!document.querySelector('.rh-voice[data-state="ready"]'), null, {
        timeout: 15_000,
      });
      check(await first.locator('button.pw-send').isHidden(), `${at}: the voiced reply has no paid button`);
      const played = await page.evaluate(() => (window as unknown as { __played: string[] }).__played);
      check(
        played.some((src: string) => src.startsWith('blob:')),
        `${at}: the voiced line was played (${played.length})`,
      );
      const before = speaks().length;
      await first.locator('button.pw-play').click();
      await page.waitForFunction(
        (n: number) => (window as unknown as { __played: string[] }).__played.length > n,
        played.length,
        { timeout: 10_000 },
      );
      check(speaks().length === before, `${at}: playing again sent nothing`);
      await shot(`voice-done-${at}`);

      // ---- 模型: the 单次预演 picks its draft model from the same list as the columns ----
      const summary = page.locator('.pw-half:not(.pw-half-rehearsal) .pw-summary');
      if ((await summary.getAttribute('aria-expanded')) !== 'true') await summary.click();
      const picker = page.locator('[data-pw-model]');
      await picker.waitFor({ timeout: 10_000 });
      const options = await picker
        .locator('option')
        .evaluateAll((os: HTMLOptionElement[]) =>
          os.map((o) => ({ value: o.value, text: o.textContent, off: o.disabled })),
        );
      check(
        options[0]?.value === 'deepseek' && options[0]?.text === 'DeepSeek',
        `${at}: DeepSeek is the first option (${JSON.stringify(options[0])})`,
      );
      check(
        options.some((o: { value: string }) => o.value === 'gemini') &&
          options.some((o: { value: string }) => o.value === 'xai'),
        `${at}: the picker offers the same models as the columns (${options.map((o: { value: string }) => o.value)})`,
      );
      check((await picker.inputValue()) === 'deepseek', `${at}: the default is DeepSeek`);
      await shot(`model-picker-${at}`);
      const single = page.locator('[data-pw-send="preview"]');
      const startsOf = () => bodies.filter((b) => /review-start$/.test(b.url));
      const startsBefore = startsOf().length;
      await page.locator('textarea[aria-label="预演输入"]').fill(`默认模型 ${at}`);
      await single.click();
      await single.click();
      await wait(600);
      check(startsOf().length === startsBefore + 1, `${at}: one single 预演 was sent`);
      check(!('model' in JSON.parse(startsOf().at(-1)!.body)), `${at}: the default model is not sent`);
      await picker.selectOption('gemini');
      check(/模型 Gemini/.test((await summary.textContent()) ?? ''), `${at}: the summary line names a chosen model`);
      await page.locator('textarea[aria-label="预演输入"]').fill(`选了模型 ${at}`);
      await single.click();
      await single.click();
      await wait(800);
      check(startsOf().length === startsBefore + 2, `${at}: the second single 预演 was sent`);
      check(JSON.parse(startsOf().at(-1)!.body).model === 'gemini', `${at}: the chosen model is in the request`);
      // more than one line runs the default: the picker is off
      await page.locator('textarea[aria-label="预演输入"]').fill('一\n二');
      await wait(300);
      check(await picker.isDisabled(), `${at}: the picker is off for a script of several lines`);
      await page.locator('textarea[aria-label="预演输入"]').fill('');
    }

    // ---- the counts ----
    await page.locator('.seg-button', { hasText: '统计' }).click();
    await page.locator('.rh-counts').waitFor();
    await wait(700);
    const counts = await page
      .locator('.rh-counts tbody tr')
      .evaluateAll((trs: HTMLElement[]) => trs.map((tr) => tr.innerText.replace(/\s+/g, ' ')));
    // two more rows (行类敷衍, 目的分布) sit before 客服腔: ten rows, 客服腔 is the eighth.
    check(counts.length === 10, `${at}: ten counts per model (${counts.length})`);
    check(/答全每条 8 \/ 8/.test(counts[0] ?? ''), `${at}: answers counted (${counts[0]})`);
    check(
      /客服腔 0 \d+ \d+/.test(counts[7] ?? '') && !/客服腔 0 0 0/.test(counts[7] ?? ''),
      `${at}: customer-service phrases counted (${counts[7]})`,
    );
    await shot(`counts-${at}`);

    // ---- 梗与故事 ----
    await pickRehearsal(page, '梗与故事');
    await wait(700);
    check(
      // 带关系与故事 is a checkbox, not a toggle button.
      await page.locator('.rh-opts input[data-opt="cast"]').isChecked(),
      `${at}: 带关系与故事 is on for 梗与故事`,
    );
    const memeSend = page.locator('[data-pw-send="rehearsal"]');
    await page.waitForFunction(
      () => /次调用/.test(document.querySelector('[data-pw-send="rehearsal"]')?.textContent ?? ''),
      null,
      { timeout: 15_000 },
    );
    const memeBefore = await page.locator('.rh-run').count();
    await memeSend.click();
    await memeSend.click();
    await page.waitForFunction(
      (n: number) =>
        document.querySelectorAll('.rh-run').length > n &&
        /完成/.test(document.querySelector('.rh-runhead .admin-badge')?.textContent ?? '') &&
        // the 完成 badge on screen can still be the PREVIOUS run's while the new run's
        // detail is on its way (the console paints the panel before its data arrives). 梗与故事 is a tab only of a run that has the table, so its
        // button is the signal that the new run's detail is the one shown.
        [...document.querySelectorAll('.seg-button')].some((b) => /梗与故事/.test(b.textContent ?? '')),
      memeBefore,
      { timeout: 120_000 },
    );
    await page.locator('.seg-button', { hasText: '梗与故事' }).click();
    await page.locator('.rh-memes').waitFor();
    await wait(700);
    const memeText = await page.locator('.rh-memes').innerText();
    check(
      /命中/.test(memeText) && /漏/.test(memeText) && /没误触/.test(memeText),
      `${at}: the table says 命中 / 漏 / 没误触`,
    );
    await shot(`meme-table-${at}`);

    // ---- what is on the screen ----
    const all = await page.evaluate(() => ({
      text: document.body.innerText,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      primaries: [...document.querySelectorAll('.admin-drawer button')].filter(
        (b) => getComputedStyle(b).backgroundColor === 'rgb(91, 79, 196)',
      ).length,
    }));
    check(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(all.text), `${at}: an id is on the screen`);
    check(!/初识|亲近朋友|恋人/.test(all.text), `${at}: relationship wording after the run`);
    check(all.overflow <= 0, `${at}: sideways scroll of ${all.overflow}px`);
    check(all.primaries <= 1, `${at}: ${all.primaries} solid primaries in the panel`);
    await page.keyboard.press('Escape');
    await wait(400);
  }
  // ---- with NO saved draft a run uses the live published version; only an unsaved edit blocks it, and says so ----
  await page.setViewportSize({ width: 1440, height: 900 });
  f.store.run("DELETE FROM web_character_drafts WHERE character_id='wei-guagua'");
  await page.goto(`${f.origin}/?mode=provider-admin#/characters/wei-guagua`);
  await page.reload();
  await page.getByText('预演', { exact: true }).first().click();
  // 多轮预演 picks its script with two menus (测试集 · 题目), not a rail of buttons.
  await page.locator(`.pw-half-rehearsal  ${REHEARSAL_READY}`).first().waitFor({ timeout: 20_000 });
  await pickRehearsal(page, '日常闲聊');
  const live = page.locator('.pw-half-rehearsal [data-pw-send="rehearsal"]');
  await live.waitFor();
  // the live run is written by 新+档案+梗 on all three models
  const liveColumns = ['deepseek-v8m', 'gemini-v8m', 'xai-v8m'];
  for (const toggle of await page.locator('.pw-half-rehearsal .rh-toggle').all()) {
    const key = (await toggle.getAttribute('data-model')) ?? '';
    if (((await toggle.getAttribute('aria-pressed')) === 'true') !== liveColumns.includes(key)) await toggle.click();
  }
  await page.waitForFunction(
    () => /次调用/.test(document.querySelector('.pw-half-rehearsal [data-pw-send="rehearsal"]')?.textContent ?? ''),
    null,
    { timeout: 15_000 },
  );
  check(!(await live.isDisabled()), 'no draft: the run button is on (the live version runs)');
  check(
    !/先保存草稿/.test((await page.locator('.pw-half-rehearsal .pw-reason').textContent()) ?? ''),
    'no draft: no 先保存草稿',
  );
  const liveBefore = bodies.filter((b) => /rehearsal\/start/.test(b.url)).length;
  // the price read fails while the first replies arrive
  failEstimates = true;
  await page.route(
    '**/speech-estimate',
    async (route: { fulfill: (r: object) => Promise<void>; fallback: () => Promise<void> }) => {
      if (failEstimates)
        await route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'ESTIMATE_READ_BROKEN' } }),
        });
      else await route.fallback();
    },
  );
  await live.click();
  await live.click();
  await page.locator('.rh-grid').waitFor({ timeout: 15_000 });
  await page.locator('.rh-cell[data-state="done"] .rh-voice').first().waitFor({ timeout: 60_000 });
  await wait(900);
  const failedTip = (await page.locator('.rh-cell[data-state="done"] .rh-voice .ad-tip').first().textContent()) ?? '';
  check(/读不到这次配音的价格/.test(failedTip), `a failed read says so on the reply (${failedTip})`);
  check(!/这条回复还没有结果/.test(failedTip), 'a failed read is not "no result"');
  check(
    await page.locator('.rh-cell[data-state="done"] .rh-voice button.pw-send').first().isDisabled(),
    'a failed read: 配音 is off',
  );
  const liveBody = JSON.parse(bodies.filter((b) => /rehearsal\/start/.test(b.url)).at(-1)!.body);
  check(bodies.filter((b) => /rehearsal\/start/.test(b.url)).length === liveBefore + 1, 'no draft: one start was sent');
  check(
    Number.isSafeInteger(liveBody.liveVersion) && !('draftRevision' in liveBody) && !('profileHash' in liveBody),
    `no draft: the request names the live version (${JSON.stringify(Object.keys(liveBody))})`,
  );
  await shot('rehearsal-live-1440');
  // the read answers again: every reply of the finished live run says the same true reason, not "no result"
  failEstimates = false;
  await page.waitForFunction(
    () => !document.querySelector('.rh-cell:not([data-state="done"]):not([data-state="failed"])'),
    null,
    { timeout: 180_000 },
  );
  await page.reload();
  await page.getByText('预演', { exact: true }).first().click();
  await page.locator('.rh-cell[data-state="done"] .rh-voice').first().waitFor({ timeout: 30_000 });
  await wait(900);
  const columnsShown = await page
    .locator('.rh-head[data-model]')
    .evaluateAll((els: Element[]) => els.map((el) => el.getAttribute('data-model')));
  check(
    liveColumns.every((key) => columnsShown.includes(key)),
    `the live run has the 新+档案+梗 columns (${columnsShown})`,
  );
  const liveNote = (await page.locator('.rh-voice-note:not([hidden])').first().textContent()) ?? '';
  check(/没有可用的音色记录/.test(liveNote), `a live run with no record of a revision says why once (${liveNote})`);
  const liveTips = await page.locator('.rh-cell[data-state="done"] .rh-voice .ad-tip').allTextContents();
  check(
    liveTips.length > 0 && liveTips.every((t: string) => /没有可用的音色记录/.test(t)),
    `every reply says the same true reason (${[...new Set(liveTips)]})`,
  );
  check(!liveTips.some((t: string) => /还没有结果/.test(t)), 'no reply says it has no result');
  // an unsaved local edit blocks, with its own words
  await page.getByText('性格', { exact: true }).first().click();
  await page.locator('.wb-card textarea:visible').first().fill('改了一点点（没保存）');
  await wait(600);
  await page.getByText('预演', { exact: true }).first().click();
  // 多轮预演 picks its script with two menus (测试集 · 题目), not a rail of buttons.
  await page.locator(`.pw-half-rehearsal  ${REHEARSAL_READY}`).first().waitFor({ timeout: 20_000 });
  await pickRehearsal(page, '日常闲聊');
  await wait(700);
  const blocked = page.locator('.pw-half-rehearsal [data-pw-send="rehearsal"]');
  check(await blocked.isDisabled(), 'an unsaved edit: the run button is off');
  check(
    /有未保存的修改/.test((await page.locator('.pw-half-rehearsal .pw-reason').textContent()) ?? ''),
    'an unsaved edit: it says 有未保存的修改',
  );
  check(errors.length === 0, `browser errors: ${errors.join(' | ')}`);
} finally {
  await f.close();
}
assert.deepEqual(problems, [], problems.join('\n'));
console.log('part 35 browser checks passed');

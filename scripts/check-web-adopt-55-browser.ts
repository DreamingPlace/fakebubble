import './player-build-guard.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startConsoleFixture, NOW as FIXTURE_NOW } from './console-fixture-24b6.ts';
import { quietWait, watchRequests } from './console-quiet.ts';

/**
 * Checks in a REAL browser, on the synthetic site of console-fixture-24b6.ts (nothing leaves the machine), at 1440×900, 1280×800 and 1024×800
 * (the narrowest window the console opens in):
 * 共创收件箱 opens on 新; every answer has 采纳; adopting writes into the character's 草稿 on the SERVER at its current revision (no
 * revision is sent), the card leaves 新 with a short motion and the next one opens; adopting several in a row, then 采纳所选 for the
 * rest (three characters and relation notes, a publish in between) gives no conflict and every answer is in a 草稿; a full 说话风格
 * card names its refusal; 改写后加入草稿 puts a free note into 公开资料 as a fact of its own, says in the box when it is over the
 * limit and saves it once it fits; the named parts of 边界 are boxes of their own; a save against a published version that moved on (the old 「草稿的版本号接不上当前正式版本」) is merged;
 * AI 整理入卡 is off for two characters, asks twice and sends once; 整理台 marks what is new and what clashes, holds both buttons until
 * 已核对, stores what was typed without touching the draft, and writes the draft once; an unknown run is never sent again;
 * no id, email or nickname on screen, no raw code, no sideways scroll, no browser error.
 *
 * usage: node scripts/check-web-adopt-55-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Page = any;
// 全选 lives in the bulk bar, which shows once a card is ticked; tick the first card first.
const tickThenSelectAll = async (page: Page) => {
  await page.locator('.cc-row .cc-check').first().click();
  await page.locator('.cc-select-all').waitFor({ timeout: 10_000 });
  await page.locator('.cc-select-all').click();
};
// 已处理 is a table of single items (one row per handled answer, not one per card).
const textOf = async (page: Page, selector: string) => String(await page.locator(selector).first().textContent());
const handledRows = (page: Page) => page.locator('.cc-handled-table .ot-item').count();
const problems: string[] = [];
const check = (condition: unknown, message: string) => {
  if (!condition) problems.push(message);
};
const errors: string[] = [];
const IDS = ['wei-guagua', 'jojo', 'chen-jimi'] as const;

const f = await startConsoleFixture({ provider: { draftMs: 250, reviewMs: 250 } });
try {
  const page: Page = await f.context.newPage();
  page.on('pageerror', (error: unknown) => errors.push(`pageerror ${String(error)}`));
  page.on('console', (m: { type: () => string; text: () => string }) => {
    if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) errors.push(`console: ${m.text()}`);
  });
  watchRequests(page);
  const sent: string[] = [];
  page.on('request', (request: { url: () => string; postData: () => string | null }) => {
    if (/\/admin\/cocreation\/(adopt-answers|relation\/adopt|cast-story)/.test(request.url()))
      sent.push(request.postData() ?? '');
  });
  const cardCalls: string[] = [];
  page.on('request', (request: { url: () => string }) => {
    const call = /\/admin\/cocreation\/card\/(tidy|desk\/(?:save|write|drop))$/.exec(request.url());
    if (call) cardCalls.push(call[1]!);
  });
  const calls = (name: string) => cardCalls.filter((call) => call === name).length;
  const wait = (ms = 600) => quietWait(page, ms);
  const json = async (path: string, body: unknown) => (await f.post(path, body)).json();

  // ---- synthetic notes straight into the tables (what a player's submit writes) ----
  const principal = f.store.get<{ id: string }>('SELECT id FROM web_principals ORDER BY rowid LIMIT 1')!.id;
  const NOW = FIXTURE_NOW;
  let seq = 0;
  const submission = (
    id: string,
    characterId: string,
    answers: { card: string; field: string; kind?: 'text' | 'dialogue'; value: unknown }[],
    over: { kind?: string; partner?: string } = {},
  ) => {
    f.store.run(
      `INSERT INTO web_cocreation_submissions(id,character_id,principal_id,request_id,request_hash,created_at,kind,partner_id)
      VALUES (?,?,?,?,?,?,?,?)`,
      id,
      characterId,
      principal,
      `req-${id}`,
      'c'.repeat(64),
      NOW - 600_000 + ++seq * 1000,
      over.kind ?? 'character',
      over.partner ?? null,
    );
    answers.forEach((answer, ordinal) =>
      f.store.run(
        'INSERT INTO web_cocreation_answers(submission_id,ordinal,card_id,target_field,kind,text_json) VALUES (?,?,?,?,?,?)',
        id,
        ordinal,
        answer.card,
        answer.field,
        answer.kind ?? 'text',
        JSON.stringify(answer.value),
      ),
    );
  };
  const texts: { id: string; character: string; text: string }[] = [];
  // two relation notes and one memo
  const relation = (id: string, members: string[], text: string) => {
    submission(id, members[0]!, [{ card: 'pair-story', field: 'free', value: text }], {
      kind: 'pair',
      partner: members[1]!,
    });
    f.store.run(
      'INSERT INTO web_cocreation_relations(submission_id,member_count,set_key,reason) VALUES (?,?,?,?)',
      id,
      members.length,
      [...members].sort().join('|'),
      null,
    );
    members.forEach((m, i) => f.store.run('INSERT INTO web_cocreation_members VALUES (?,?,?)', id, i, m));
    texts.push({ id, character: members[0]!, text });
  };
  relation('n-rel-a', ['wei-guagua', 'jojo'], '她们是邻居，住同一栋楼。');
  relation('n-rel-b', ['jojo', 'chen-jimi'], '他们在旧书店认识。');
  submission('n-memo', '_memo', [{ card: 'memo', field: 'free', value: '给制作组的话' }], { kind: 'memo' });
  // the character notes are newer, so they come first in the list
  for (const [index, character] of IDS.entries()) {
    const k = (kind: string) => `${kind}${character}${index}`;
    const make = (
      n: string,
      card: string,
      field: string,
      value: unknown,
      text: string,
      kind: 'text' | 'dialogue' = 'text',
    ) => {
      const id = `n-${character}-${n}`;
      submission(id, character, [{ card, field, kind, value }]);
      texts.push({ id, character, text });
    };
    make('theme', 'theme-catchphrase', 'speechStyle', k('口头禅'), k('口头禅'));
    make('know', 'theme-know', 'persona', k('性格'), k('性格'));
    make('day', 'day-morning', 'free', k('早起'), k('早起'));
    make('habit', 'theme-habit', 'interests', k('习惯'), k('习惯'));
    make('talk', 'dialogue', 'dialogueExamples', { player: k('玩家说'), replies: [k('回答')] }, k('回答'), 'dialogue');
  }
  const characterTexts = texts.filter((entry) => !entry.id.startsWith('n-rel'));
  const total = texts.length;

  const draftOf = async (id: string) => (await json(`characters/${id}/detail`, {})).draft;
  const contains = async (id: string, text: string) => {
    const detail = await json(`characters/${id}/detail`, {});
    return (
      JSON.stringify(detail.draft?.profile ?? {}).includes(text) ||
      JSON.stringify(detail.published?.profile ?? {}).includes(text)
    );
  };

  for (const [width, height] of [
    [1440, 900],
    [1280, 800],
    [1024, 800],
  ] as const) {
    await page.setViewportSize({ width, height });
    const at = `${width}`;
    const shot = async (name: string) => {
      if (shots) {
        await wait(300);
        await page.screenshot({ path: join(shots, `adopt-55-${name}-${at}.png`), fullPage: true });
      }
    };
    await page.goto(`${f.origin}/?mode=provider-admin#/cocreation`);
    await page.reload();
    await page.locator('.cc-row-open').first().waitFor({ timeout: 20_000 });
    await wait(900);

    if (at === '1440') {
      // opens on 新
      const pressed = await page.locator('.cc-chip-row [aria-pressed="true"]').allInnerTexts();
      check(
        pressed.some((text: string) => text.trim() === '新'),
        `${at}: the list opens on 新 (${pressed.join('|')})`,
      );
      const before = await page.locator('.cc-row').count();
      check(before >= total - 0 && before >= 15, `${at}: ${before} cards are listed`);
      await shot('new-list');

      // 1. a single 采纳; no revision is sent; the card leaves; the next one opens
      const firstWho: string = await page.locator('.cc-detail .cc-answer').first().innerText();
      check((await page.locator('.cc-adopt-now').count()) >= 1, `${at}: the open card has 采纳`);
      await page.locator('.cc-adopt-now').first().click();
      await page.waitForFunction((n: number) => document.querySelectorAll('.cc-row').length === n, before - 1, {
        timeout: 10_000,
      });
      await wait(600);
      const nextWho: string = await page.locator('.cc-detail .cc-answer').first().innerText();
      check(nextWho !== firstWho, `${at}: the next card opened by itself (${firstWho} → ${nextWho})`);
      check(!/expectedRevision/.test(sent.join('\n')), `${at}: no revision is sent with an adoption`);
      await shot('after-one');

      // 2. several in a row, quickly: no conflict, one card leaves each time
      const rowsNow = async () => page.locator('.cc-row').count();
      for (let i = 0; i < 6; i++) {
        const n = await rowsNow();
        const button = page.locator('.cc-adopt-now:not([disabled])').first();
        await button.waitFor({ timeout: 10_000 });
        await button.click();
        await page.waitForFunction((count: number) => document.querySelectorAll('.cc-row').length === count - 1, n, {
          timeout: 10_000,
        });
        await page.waitForTimeout(150);
      }
      check(
        (await page.locator('.cc-adopt-report:not([hidden])').count()) === 0,
        `${at}: seven adoptions in a row: nothing refused`,
      );

      // 3. a publish in between (a colour-only one: a draft that differs from the live version only in its colour)
      const was = await json('characters/wei-guagua/detail', {});
      const profile = structuredClone(was.draft?.profile ?? was.published.profile);
      profile.template.version = was.published.version + 1;
      profile.presentation.color = was.published.profile.presentation.color === '#336699' ? '#339966' : '#336699';
      // only when there is no adopted draft on top of it: this character's drafts are saved after, below
      if (!was.draft) {
        const saved = await json('characters/wei-guagua/save', { expectedRevision: null, profile });
        const published = await f.post(
          'characters/wei-guagua/publish',
          {
            requestId: randomUUID(),
            draftRevision: saved.revision,
            profileHash: saved.contentHash,
            acknowledgeReview: true,
          },
          false,
        );
        check(
          [200, 201].includes(published.status()),
          `${at}: a colour-only publish in between (${published.status()})`,
        );
      }

      // 4. the old error: a page that read the character before the draft moved on saves after it
      const jojo = await json('characters/jojo/detail', {});
      const stale = structuredClone(jojo.draft?.profile ?? jojo.published.profile);
      const staleRevision = jojo.draft?.revision ?? null;
      if (!jojo.draft) stale.template.version = jojo.published.version + 1;
      // ... an adoption writes into the draft after the page was read ...
      const late = await json('cocreation/adopt-answers', { items: [{ id: 'n-jojo-know', ordinal: 0 }] });
      check(
        late.results[0]?.ok === true,
        `${at}: an adoption through the route works (${JSON.stringify(late.results)})`,
      );
      stale.presentation.publicDescription = `${stale.presentation.publicDescription ?? ''}（页面上改的）`;
      const merged = await f.post('characters/jojo/save', { expectedRevision: staleRevision, profile: stale }, false);
      check(
        [200, 201].includes(merged.status()),
        `${at}: a save after the draft moved on is merged, not refused (${merged.status()})`,
      );

      // 5. 采纳所选: everything left, in one action
      await page.reload();
      await page.locator('.cc-row-open').first().waitFor({ timeout: 20_000 });
      await wait(800);
      await tickThenSelectAll(page);
      check((await page.locator('.cc-adopt-selected').count()) === 1, `${at}: 采纳所选 appears with the ticks`);
      await shot('ticked');
      await page.locator('.cc-adopt-selected').click();
      await page.locator('.cc-adopt-report:not([hidden])').waitFor({ timeout: 15_000 });
      await wait(900);
      const report: string = await page.locator('.cc-adopt-report').innerText();
      check(/留言条没有采纳/.test(report), `${at}: the memo is named in the report (${report.slice(0, 80)})`);
      check(!/[A-Z]{3,}_[A-Z_]{3,}/.test(report), `${at}: the report shows no raw code`);
      check(
        (await page.locator('.cc-row').count()) <= 1,
        `${at}: every adopted card left 新 (${await page.locator('.cc-row').count()} left)`,
      );
      await shot('bulk-done');

      // every answer is in a draft (or the published version after the colour-only publish), each once
      for (const entry of characterTexts) {
        const owner = entry.character;
        check(await contains(owner, entry.text), `${at}: "${entry.text}" is in ${owner}'s draft`);
      }
      const castDraft = await json('cast/draft', {});
      const groups = JSON.stringify(castDraft.doc.groups);
      check(
        groups.includes('她们是邻居') && groups.includes('他们在旧书店认识'),
        `${at}: both relation notes are stories of the cast draft`,
      );
      check((await json('cast/versions', {})).versions.length === 0, `${at}: the cast was never published`);
      const adoptedAnswers = f.store.get<{ n: number }>(
        'SELECT count(*) n FROM web_cocreation_answers WHERE adopted_at IS NOT NULL AND substr(submission_id,1,2)=\x27n-\x27',
      )!.n;
      const paidAnswers = f.store.get<{ n: number }>(
        'SELECT count(*) n FROM web_cocreation_answers WHERE adopt_paid=1 AND substr(submission_id,1,2)=\x27n-\x27',
      )!.n;
      check(adoptedAnswers === total, `${at}: ${adoptedAnswers} of ${total} answers adopted`);
      check(paidAnswers === total, `${at}: each answer's reward is settled once (${paidAnswers})`);
      // doing it all again changes nothing (idempotent per answer)
      const again = await json('cocreation/adopt-answers', {
        items: texts.map((entry) => ({ id: entry.id, ordinal: 0 })),
      });
      check(
        again.results.every((r: { ok: boolean; duplicate?: boolean }) => r.ok && r.duplicate === true),
        `${at}: a second adoption of everything is all duplicates`,
      );
      check(
        f.store.get<{ n: number }>(
          'SELECT count(*) n FROM web_cocreation_answers WHERE adopt_paid=1 AND substr(submission_id,1,2)=\x27n-\x27',
        )!.n === paidAnswers,
        `${at}: and pays nothing again`,
      );

      // 6. they stay findable under their filters
      await page.locator('.cc-filter-chip', { hasText: '已处理' }).click();
      await page.locator('.cc-handled-table .ot-row').first().waitFor({ timeout: 15_000 });
      await wait(700);
      check((await handledRows(page)) >= total - 1, `${at}: 已处理 lists them (${await handledRows(page)})`);
      await shot('processed');

      // 7. a full 说话风格 card names its refusal (the second of two long ones)
      const long = '长'.repeat(290);
      submission('n-long-1', 'jojo', [{ card: 'catchphrase', field: 'speechStyle', value: long }]);
      submission('n-long-2', 'jojo', [
        { card: 'catchphrase', field: 'speechStyle', value: '又一句口头禅，加起来超过三百字' },
      ]);
      // the card already holds the earlier catchphrase, so make room: the first long one cannot fit either
      await page.reload();
      await page.locator('.cc-filter-chip', { hasText: '新' }).first().click();
      await page.locator('.cc-row-open').first().waitFor({ timeout: 15_000 });
      await wait(600);
      await tickThenSelectAll(page);
      await page.locator('.cc-adopt-selected').click();
      await page.locator('.cc-adopt-report:not([hidden])').waitFor({ timeout: 15_000 });
      const refusal: string = await page.locator('.cc-adopt-report').innerText();
      check(/这一栏最多 300 字/.test(refusal), `${at}: a full 说话风格 is named (${refusal.slice(0, 120)})`);
      check(!/n-long|@/.test(refusal), `${at}: the refusal shows no id`);
      await shot('refused');
      // leave the list as it was for the second width
      f.store.run("DELETE FROM web_cocreation_answers WHERE submission_id IN ('n-long-1','n-long-2')");
      f.store.run("DELETE FROM web_cocreation_submissions WHERE id IN ('n-long-1','n-long-2')");

      // 8. 改写后加入草稿 into 公开资料 (a list with its own limits) and into one named part of 边界
      const own = await json('characters/jojo/detail', {});
      const bounded = structuredClone(own.draft.profile);
      bounded.template.publicFacts = ['会弹尤克里里'];
      bounded.template.authorCanon.settings.boundaries = { 不可改变的核心设定: '是虚构角色' };
      await json('characters/jojo/save', { expectedRevision: own.draft.revision, profile: bounded });
      submission('n-free-1', 'jojo', [{ card: 'theme-recent', field: 'free', value: '周末总去海边捡贝壳'.repeat(4) }]);
      submission('n-free-2', 'jojo', [
        { card: 'cannot-stand', field: 'boundaries', value: '从不拿朋友的伤心事开玩笑' },
      ]);
      const openOnly = async (text: string) => {
        await page.reload();
        await page.locator('.cc-filter-chip', { hasText: '新' }).first().click();
        await page.locator('.cc-row', { hasText: text }).locator('.cc-row-open').waitFor({ timeout: 15_000 });
        if ((await page.locator('.cc-detail .cc-answer', { hasText: text }).count()) === 0)
          await page.locator('.cc-row', { hasText: text }).locator('.cc-row-open').click();
        await page.locator('.cc-detail .cc-answer', { hasText: text }).waitFor({ timeout: 10_000 });
        await wait(500);
      };
      const cardsShown = () => page.locator('.cc-draft-card:visible').count();
      const insert = async () => {
        if (!(await page.locator('.cc-adopt-open').first().isVisible())) await page.locator('.cc-more').first().click();
        await page.locator('.cc-adopt-open:not([disabled])').first().click();
        await wait(400);
      };
      await openOnly('周末总去海边捡贝壳');
      const opened = await page.locator('.cc-target select').inputValue();
      check(opened === 'recentNews', `${at}: a 「他的近况」 note opens on 近期动态 (${opened})`);
      await page.locator('.cc-target select').selectOption('publicFacts');
      await wait(400);
      check((await cardsShown()) === 1, `${at}: 公开资料 shows the one stored fact before the note goes in`);
      await insert();
      check((await cardsShown()) === 2, `${at}: the note is a fact of its own`);
      const over: string = await page.locator('.cc-adopt-error').innerText();
      check(/最多 30 字/.test(over), `${at}: a fact over the limit is named in the box (${over})`);
      await shot('fact-over');
      await page.locator('.cc-draft-card:visible textarea').last().fill('周末总去海边捡贝壳');
      check(!(await page.locator('.cc-adopt-error').isVisible()), `${at}: the sentence goes away once it fits`);
      await page.locator('.cc-adopt-save:not([disabled])').click();
      await page.locator('.cc-row', { hasText: '周末总去海边捡贝壳' }).waitFor({ state: 'detached', timeout: 10_000 });
      await openOnly('从不拿朋友的伤心事开玩笑');
      check((await cardsShown()) === 4, `${at}: 边界 shows its four named parts`);
      await insert();
      await shot('boundary-parts');
      await page.locator('.cc-adopt-save:not([disabled])').click();
      await page
        .locator('.cc-row', { hasText: '从不拿朋友的伤心事开玩笑' })
        .waitFor({ state: 'detached', timeout: 10_000 });
      const { template } = (await draftOf('jojo')).profile;
      check(
        JSON.stringify(template.publicFacts) === JSON.stringify(['会弹尤克里里', '周末总去海边捡贝壳']),
        `${at}: the fact is in the draft (${JSON.stringify(template.publicFacts)})`,
      );
      check(
        JSON.stringify(template.authorCanon.settings.boundaries) ===
          JSON.stringify({
            不可改变的核心设定: '是虚构角色',
            不符合角色的行为·表达: '从不拿朋友的伤心事开玩笑',
          }),
        `${at}: the boundary note is in its part, the other part as it was`,
      );
    } else {
      // the second width: the same page, no sideways scroll, nothing cut off
      await page.locator('.cc-filter-chip', { hasText: '已处理' }).click();
      await page.locator('.cc-handled-table .ot-row').first().waitFor({ timeout: 15_000 });
      await wait(600);
      await shot('processed');

      // the draft the proposals stand beside: 说话风格 with a habit the fixture's answer contradicts
      const was = await json('characters/wei-guagua/detail', {});
      const profile = structuredClone(was.draft?.profile ?? was.published.profile);
      if (!was.draft) profile.template.version = was.published.version + 1;
      profile.template.authorCanon ??= { kind: 'author_canon', settings: {} };
      profile.template.authorCanon.settings.speechStyle = `常说“没事没事”。${'着急的时候语速会变快，句子很短；'.repeat(12)}`;
      delete profile.template.authorCanon.settings.dailyLife;
      delete profile.template.recentNews;
      await json('characters/wei-guagua/save', { expectedRevision: was.draft?.revision ?? null, profile });
      const before = JSON.stringify((await draftOf('wei-guagua')).profile);
      const note = (n: string, character: string, text: string) =>
        submission(`n-free-${at}-${n}`, character, [{ card: 'catchphrase', field: 'speechStyle', value: text }]);
      note('a', 'wei-guagua', `阳台的花${at}`);
      note('b', 'wei-guagua', `很少说没事${at}`);
      note('c', 'jojo', `另一个角色${at}`);
      await page.reload();
      const card = (text: string) => page.locator('.cc-row', { hasText: `${text}${at}` });
      await card('阳台的花').waitFor({ timeout: 15_000 });
      await wait(600);

      // the bar stands where the filter line was: one line, the same height, nothing covered
      const lineBox = () =>
        page.evaluate(() => {
          const shown = [...document.querySelectorAll<HTMLElement>('.cc-filter-row, .cc-bulk')].filter(
            (node) => node.offsetParent !== null,
          );
          const box = shown[0]!.getBoundingClientRect();
          const parts = [...shown[0]!.querySelectorAll<HTMLElement>('button, input, b')].filter(
            (node) => node.offsetParent !== null,
          );
          const middles = parts.map((node) => {
            const { top, height } = node.getBoundingClientRect();
            return top + height / 2;
          });
          return {
            count: shown.length,
            // where it is on the page: a click may scroll it
            top: Math.round(box.top + window.scrollY),
            height: box.height,
            oneLine: Math.max(...middles) - Math.min(...middles) < 4,
            inside: parts.every((node) => node.getBoundingClientRect().right <= box.right + 1),
          };
        });
      const filters = await lineBox();
      check(filters.oneLine && filters.inside, `${at}: the filter line is one line (${JSON.stringify(filters)})`);
      await card('阳台的花').locator('.cc-check').click();
      await card('另一个角色').locator('.cc-check').click();
      await wait(300);
      const bar = await lineBox();
      check(
        bar.count === 1 && bar.top === filters.top && bar.height === 40,
        `${at}: the bulk bar takes the place of the filter line (${JSON.stringify([filters, bar])})`,
      );
      check(bar.oneLine && bar.inside, `${at}: the bulk bar is one line (${JSON.stringify(bar)})`);
      const pay = page.locator('.cc-bulk .pw-send');
      check(await pay.isDisabled(), `${at}: two characters cannot be sorted together`);
      await page.locator('.cc-bulk .pw-sendbar').hover();
      await wait(300);
      check(
        (await textOf(page, '.cc-bulk .ad-tip')) === '只能选同一个角色的投稿',
        `${at}: the hover says why it is off`,
      );
      await shot('two-characters');
      await card('另一个角色').locator('.cc-check').click();
      await card('很少说没事').locator('.cc-check').click();
      const perRow = await page.evaluate(
        () => getComputedStyle(document.querySelector('.cc-list')!).gridTemplateColumns.split(' ').length,
      );
      check(perRow === (width < 1280 ? 2 : 3), `${at}: ${perRow} cards to a row`);
      const under = await page.evaluate(() => {
        const open = document.querySelector('.cc-row:has([aria-expanded="true"])')!.getBoundingClientRect();
        return document.querySelector('.cc-detail')!.getBoundingClientRect().top - open.bottom;
      });
      check(under >= 0 && under < 40, `${at}: the open note is under its own row (${under})`);

      // the first press asks, the second sends once
      await pay.click();
      check((await pay.textContent()) === '确认付费 · 1 次', `${at}: the first press asks for the payment`);
      check(calls('tidy') === 0, `${at}: and sends nothing`);
      await shot('ticked');
      await pay.dblclick();
      check((await page.locator('.cc-desk .ad-skeleton').count()) >= 1, `${at}: 整理台 opens with skeleton rows`);
      const row = (field: string) => page.locator(`.cc-desk-row[data-field="${field}"]`);
      await row('speechStyle').waitFor({ timeout: 15_000 });
      await wait(700);
      check(calls('tidy') === 1, `${at}: the second press sends once (${calls('tidy')})`);

      // the marks, and the contradiction that holds both buttons
      const order = await page.$$eval('.cc-desk-row[data-field]', (n: HTMLElement[]) => n.map((x) => x.dataset.field));
      check(order[0] === 'speechStyle' && order.length === 4, `${at}: the contradiction is first (${order.join()})`);
      check((await row('speechStyle').locator('mark.cc-clash').count()) === 2, `${at}: both sides show what clashes`);
      check((await row('dailyLife').locator('mark.pd-add').count()) === 1, `${at}: an addition is marked`);
      const [save, write] = [page.locator('.cc-desk-save'), page.locator('.cc-desk-write')];
      const off = async () => [await save.isDisabled(), await write.isDisabled()].join();
      check((await off()) === 'true,true', `${at}: both buttons are off before 已核对`);
      check((await textOf(page, '.cc-desk-waiting')) === '1 处矛盾没核对', `${at}: and it says what waits`);
      await shot('desk');
      const spilled = await page.$$eval('.cc-desk-row[data-field]', (rows: HTMLElement[]) =>
        rows.flatMap((node) => {
          const { right } = node.getBoundingClientRect();
          return [...node.querySelectorAll<HTMLElement>('textarea, input, select, button')]
            .filter((part) => part.offsetParent !== null && part.getBoundingClientRect().right > right + 1)
            .map((part) => `${node.dataset.field} ${part.tagName}`);
        }),
      );
      check(spilled.length === 0, `${at}: nothing stands out of its row (${spilled.join()})`);
      const lines = await row('recentNews')
        .locator('textarea')
        .evaluateAll((n: HTMLElement[]) => n.map((x) => x.getBoundingClientRect()).map((x) => [x.top, x.bottom]));
      check(lines[1]![0]! >= lines[0]![1]!, `${at}: what stays is under what happened (${JSON.stringify(lines)})`);
      const areas = row('speechStyle').locator('textarea');
      const heights = await areas.evaluateAll((n: HTMLElement[]) => n.map((x) => x.getBoundingClientRect().height));
      check(Math.max(...heights) <= 252, `${at}: a long text stops at ten lines (${heights.join()})`);
      const tick = row('speechStyle').locator('.cc-desk-clash input');
      await tick.click();
      check((await off()) === 'false,false', `${at}: 已核对 turns both on`);
      const proposed: string = await areas.last().inputValue();
      await areas.last().fill(proposed.replace('很少', '不太'));
      check(!(await tick.isChecked()) && (await off()) === 'true,true', `${at}: an edit clears the tick`);
      await row('speechStyle').locator('.cc-desk-back').click();
      check(
        (await row('speechStyle').locator('mark').count()) === 0 && (await off()) === 'false,false',
        `${at}: 撤回 puts the field back and closes the contradiction`,
      );

      // what is typed is what is stored; 保存 leaves the draft alone
      await row('dailyLife').locator('textarea').last().fill('晚上会听着广播浇花。');
      await save.click();
      await page.waitForFunction(() => /已保存/.test(document.querySelector('.admin-shell')!.textContent!), null, {
        timeout: 10_000,
      });
      await wait(500);
      check((await row('dailyLife').count()) === 1, `${at}: 保存 stays on 整理台`);
      check(JSON.stringify((await draftOf('wei-guagua')).profile) === before, `${at}: 保存 does not touch the draft`);
      await page.reload();
      await page.locator('.seg-button', { hasText: '整理台 1' }).click({ timeout: 15_000 });
      await row('dailyLife').waitFor({ timeout: 15_000 });
      await wait(500);
      check(
        (await row('dailyLife').locator('textarea').last().inputValue()) === '晚上会听着广播浇花。',
        `${at}: the typed text is what was saved`,
      );
      await page.locator('.seg-button', { hasText: '投稿' }).click();
      check(
        (await card('很少说没事').count()) === 0 && (await card('阳台的花').count()) === 1,
        `${at}: the used note left 新, the one that was left out did not`,
      );
      await page.locator('.seg-button', { hasText: '整理台 1' }).click();
      await write.dblclick();
      await page.locator('a.cc-go').waitFor({ timeout: 10_000 });
      await wait(400);
      check(calls('desk/write') === 1, `${at}: 写进角色草稿 writes once (${calls('desk/write')})`);
      const { template } = (await draftOf('wei-guagua')).profile;
      const text = JSON.stringify(template);
      check(
        text.includes('晚上会听着广播浇花。') && !text.includes('很少常说') && !text.includes('不太常说'),
        `${at}: the draft has the typed words and not what was taken back`,
      );
      check(
        template.recentNews?.length === 1 && template.recentNews[0].lasting?.text === '短头发',
        `${at}: the 近期动态 line went in with what stays (${JSON.stringify(template.recentNews)})`,
      );
      const title = await page.evaluate(() => {
        const head = document.querySelector('#admin-cocreation .page-head')!;
        const [name, actions] = [head.querySelector('h2')!, head.querySelector('.page-head-actions')!];
        const [a, b] = [name.getBoundingClientRect(), actions.getBoundingClientRect()];
        return a.right <= b.left && a.height < 40;
      });
      check(title, `${at}: the title stays on one line and nothing covers it`);
      check((await page.locator('.cc-desk-chips button').count()) === 0, `${at}: the character's chip is gone`);
      await shot('written');

      // a run that may have happened is never sent again
      await page.locator('.seg-button', { hasText: '投稿' }).click();
      note('d', 'jojo', `失败${at}`);
      await page.reload();
      await card('失败').waitFor({ timeout: 15_000 });
      await wait(500);
      await card('失败').locator('.cc-check').click();
      await pay.click();
      await pay.click();
      await page.locator('.cc-desk-failed').waitFor({ timeout: 15_000 });
      await wait(400);
      check((await page.locator('.cc-desk-failed .pw-send').count()) === 0, `${at}: an unknown run has no 重试`);
      check(calls('tidy') === 2, `${at}: and is sent once (${calls('tidy')})`);
      await shot('unknown');
      cardCalls.length = 0;
      f.store.run(`DELETE FROM web_cocreation_answers WHERE submission_id IN ('n-free-${at}-c','n-free-${at}-d')`);
      f.store.run(`DELETE FROM web_cocreation_submissions WHERE id IN ('n-free-${at}-c','n-free-${at}-d')`);
    }

    // hygiene
    const body: string = await page.locator('body').innerText();
    check(!/n-(rel|memo|long|free)|n-wei|n-jojo|n-chen|@/.test(body), `${at}: no id, email or nickname on the page`);
    check(!/现行|服务器草稿|修订/.test(body), `${at}: no forbidden wording`);
    check(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      `${at}: no sideways scroll`,
    );
    check(
      await page.evaluate(() =>
        [...document.querySelectorAll('.cc-adopt-now, .cc-adopt-all, .cc-adopt-selected')].every(
          (node) =>
            (node as HTMLElement).getBoundingClientRect().height >= 28 || (node as HTMLElement).offsetParent === null,
        ),
      ),
      `${at}: 采纳 buttons are a normal tap size`,
    );
  }
} finally {
  await f.close();
}
check(errors.length === 0, `browser errors: ${errors.slice(0, 3).join(' | ')}`);
if (problems.length) {
  console.error(`check-web-adopt-55-browser: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('check-web-adopt-55-browser: ok');

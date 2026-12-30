import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { ADMIN_AUDIT_RULES } from './admin-audit-rules.ts';
import { startConsoleFixture } from './console-fixture-24b6.ts';

/**
 * Checks in a REAL browser (Chromium) on the synthetic site of console-fixture-24b6.ts: 首页顺序 (drag by keyboard, saved for the home page),
 * the avatar upload (circle, 保存草稿, 发布 with no 预演, the public picture's headers), 整理预演 (select, one confirm naming the count,
 * the bills stay), 测试对话 deletion and 已关闭账号 (policy, list, delete one), 玩家反馈 (its name, its table, the 未听 items of any age) -
 * and what a non-owner does NOT see. At 1440×900 and 1280×800.
 *
 * usage: node scripts/check-web-owner-31-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
type Page = any;
const SIZES = [
  [1440, 900],
  [1280, 800],
] as const;
const FIXTURES = new URL('../tests/web/fixtures/avatars/', import.meta.url);

const f = await startConsoleFixture({ provider: { draftMs: 80, reviewMs: 80 }, chatReview: true });
const errors: string[] = [];
let failure: unknown = null;
try {
  const okPost = async (path: string, data: unknown) => {
    const response = await f.post(path, data);
    assert.equal(response.status(), 200, `${path}: ${await response.text()}`);
    return response.json();
  };
  const T = Date.parse('2026-11-20T10:00:00Z');
  // ---- 已关闭账号 and 测试对话: archived copies (no foreign keys), as the transaction that closes an account writes them ----
  const archive = (label: string, code: string, characterId: string, lines: string[], at: number) =>
    lines.forEach((text, i) =>
      f.store.run(
        'INSERT INTO web_review_archive VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        label,
        code,
        characterId,
        i,
        '2026-11-18 21:0' + i,
        i % 2 ? 'character' : 'player',
        text,
        'ok',
        null,
        0,
        at,
        at + 180 * 86_400_000,
      ),
    );
  // Closed at 04:00 UTC, which is the evening before in Los Angeles.
  const closed = (code: string, number: string, daysAgo: number) => {
    const at = T - daysAgo * 86_400_000 - 6 * 3_600_000;
    f.store.run('INSERT INTO web_closed_accounts VALUES (?,?,?,?)', code, number, at, at + 180 * 86_400_000);
  };
  const seed = () => {
    f.store.run('DELETE FROM web_review_archive');
    f.store.run('DELETE FROM web_closed_accounts');
    archive('JOJO-K7M2', 'K7M2', 'jojo', ['你好', '在的', '今天好吗', '还不错'], T - 2 * 86_400_000);
    archive('JOJO-Q9ZH', 'Q9ZH', 'jojo', ['早安', '早'], T - 5 * 86_400_000);
    archive('JOJO-W3X4', 'W3X4', 'jojo', ['晚安', '晚安'], T - 9 * 86_400_000);
    closed('K7M2', '0123ABCD', 2);
    closed('Q9ZH', '4567EFGH', 5);
  };

  // ---- a second administrator: 角色 category but not the owner ----
  const grant = await okPost('members/issue', {
    requestId: randomUUID(),
    label: '角色管理员',
    memberId: null,
    permissions: ['category.characters', 'characters.read:*', 'conversations.read'],
  });
  const helper = await f.browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } });
  assert.equal(
    (
      await helper.request.post(`${f.API}/admin/login`, {
        data: { token: grant.token },
        headers: { origin: f.config.origin },
      })
    ).status(),
    200,
  );

  const watch = (page: Page) => {
    page.on('pageerror', (error: unknown) => errors.push(String(error)));
    page.on('console', (m: { type: () => string; text: () => string }) => {
      if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(`console: ${m.text()}`);
    });
    page.on('response', (r: { status: () => number; url: () => string }) => {
      if (r.status() >= 400) errors.push(`${r.status()} ${r.url()}`);
    });
  };
  const open = async (context: typeof f.context, route: string, width = 1440, height = 900) => {
    const page: Page = await context.newPage();
    watch(page);
    await page.setViewportSize({ width, height });
    await page.goto(`${f.origin}/?mode=provider-admin#/${route}`);
    await page.locator('.admin-content').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(900);
    return page;
  };
  const snap = async (page: Page, name: string) => {
    await page.waitForTimeout(450);
    if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
  };
  const catalog = () =>
    f.store
      .all<{ character_id: string }>('SELECT character_id FROM web_character_catalog ORDER BY position')
      .map((r) => r.character_id);

  // =============== 1. 首页顺序 ===============
  for (const [width, height] of SIZES) {
    const page = await open(f.context, 'characters/jojo', width, height);
    // the rail is 64 px at rest and 首页顺序 opens with it, so the pointer goes onto the rail first.
    await page.locator('.wb-roster').hover();
    await page.locator('#wb-arc').waitFor({ timeout: 15_000 });
    const before = catalog();
    await page.locator('#wb-arc').click();
    await page.locator('.arc-row').first().waitFor();
    assert.equal(await page.locator('.arc-row').count(), before.length, 'one row per card on the arc');
    assert.equal((await page.locator('.arc-row .arc-pos').first().textContent())?.trim(), '1');
    await snap(page, `arc-open-${width}`);
    // the 15 cards read as one sequence in rows of 3: Alt+→ moves one place
    await page.locator('.arc-row').first().focus();
    await page.keyboard.press('Alt+ArrowRight');
    await page.waitForTimeout(900);
    const after = catalog();
    assert.deepEqual(after.slice(0, 2), [before[1], before[0]], `saved for everyone at ${width}`);
    assert.equal((await page.locator('.arc-row .arc-name').first().textContent())?.trim() !== '', true);
    await snap(page, `arc-moved-${width}`);
    await page.locator('.arc-row').nth(1).focus();
    await page.keyboard.press('Alt+ArrowLeft');
    await page.waitForTimeout(900);
    assert.deepEqual(catalog(), before, 'Alt+← puts it back');
    if (width === 1440) {
      // Alt+↓ is one row (three places); Alt+↑ brings it back
      await page.locator('.arc-row').first().focus();
      await page.keyboard.press('Alt+ArrowDown');
      await page.waitForTimeout(900);
      assert.deepEqual(catalog().slice(0, 4), [before[1], before[2], before[3], before[0]], 'one row down');
      await page.locator('.arc-row').nth(3).focus();
      await page.keyboard.press('Alt+ArrowUp');
      await page.waitForTimeout(900);
      assert.deepEqual(catalog(), before);
      // pointer drag across rows: the first tile is dropped on the last one (any position), then dragged back to the first
      const grip = (i: number) => page.locator('.arc-row').nth(i).locator('.arc-grip');
      const centre = async (i: number) => {
        const box = (await page.locator('.arc-row').nth(i).boundingBox())!;
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      };
      const last = before.length - 1;
      const from = await grip(0).boundingBox();
      const target = await centre(last);
      await page.mouse.move(from!.x + from!.width / 2, from!.y + from!.height / 2);
      await page.mouse.down();
      await page.mouse.move(target.x - 40, target.y - 10, { steps: 12 });
      await snap(page, 'arc-dragging-1440');
      await page.mouse.move(target.x, target.y, { steps: 4 });
      await page.mouse.up();
      await page.waitForTimeout(1100);
      assert.deepEqual(catalog(), [...before.slice(1), before[0]], 'dropped across rows, at the last place');
      const g = await grip(last).boundingBox();
      const top = await centre(0);
      await page.mouse.move(g!.x + g!.width / 2, g!.y + g!.height / 2);
      await page.mouse.down();
      await page.mouse.move(top.x, top.y, { steps: 12 });
      await page.mouse.up();
      await page.waitForTimeout(1100);
      assert.deepEqual(catalog(), before, 'and back to the first place');
    }
    await page.close();
  }
  {
    // another administrator with the 角色 category may order the arc; one without it never sees the button
    const page = await open(helper, 'characters/jojo');
    await page.locator('.wb-roster').hover(); // (the tool opens with the rail)
    await page.locator('#wb-arc').waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('#wb-arc').isVisible(), true);
    await page.close();
  }

  // =============== 2. the avatar ===============
  // the server takes only square PNGs (the browser crops), so the upload uses sq-a.png, not the 97x73 a.png.
  const png = join(FIXTURES.pathname, 'sq-a.png');
  for (const [width, height] of SIZES) {
    const page = await open(f.context, 'characters/jojo', width, height);
    await page.locator('.wb-card').first().waitFor();
    // 身份与网页展示 is the first tab
    await page.locator('.av-field').scrollIntoViewIfNeeded();
    if (width === 1440) {
      assert.equal(await page.locator('.av-circle').getAttribute('data-empty'), 'true');
      assert.ok((await page.locator('.av-circle').textContent())?.trim(), 'the initials are the fallback');
      await snap(page, 'avatar-empty-1440');
      await page.locator('.av-field input[type=file]').setInputFiles(join(FIXTURES.pathname, 'icon.svg'));
      await page.waitForTimeout(400);
      assert.match(
        (await page.locator('.av-line').textContent()) ?? '',
        /PNG、JPEG 或 WebP/,
        'an SVG is refused with its reason',
      );
      await page.locator('.av-field input[type=file]').setInputFiles(png);
      await page.locator('.av-circle[data-empty="false"]').waitFor({ timeout: 15_000 });
      assert.match((await page.locator('.av-line').textContent()) ?? '', /保存草稿后发布生效/);
      await snap(page, 'avatar-uploaded-1440');
      await page.locator('.wb-savebar button:has-text("保存草稿")').first().click();
      await page.waitForTimeout(1200);
      const detail = await okPost('characters/jojo/detail', {});
      assert.ok(detail.draft.profile.presentation.avatar.id, 'the draft names the picture');
      assert.equal(detail.avatar.current.source, 'png');
      // 发布 needs no 预演: the same call the 发布 tab makes for a colour-only change
      const published = await okPost('characters/jojo/publish', {
        requestId: randomUUID(),
        draftRevision: detail.draft.revision,
        profileHash: detail.draft.contentHash,
        acknowledgeReview: true,
      }).catch(async () => null);
      // (jojo's draft carries other changes too, so it still needs its 预演: the picture alone is tested on another character below)
      void published;
    } else {
      assert.equal(
        await page.locator('.av-circle').getAttribute('data-empty'),
        'false',
        'the saved picture is there after a reload',
      );
      await snap(page, 'avatar-saved-1280');
    }
    await page.close();
  }
  {
    // a picture on its own is published with no 预演, then served publicly
    const upload = await okPost('characters/wei-guagua/avatar-upload', {
      base64: readFileSync(png).toString('base64'),
    });
    const detail = await okPost('characters/wei-guagua/detail', {});
    const profile = structuredClone(detail.published.profile);
    profile.template.version = detail.published.version + 1;
    profile.presentation.avatar = { id: upload.avatar.id };
    const draft = await okPost('characters/wei-guagua/save', {
      expectedRevision: detail.draft?.revision ?? null,
      profile,
    });
    const live = await okPost('characters/wei-guagua/publish', {
      requestId: randomUUID(),
      draftRevision: draft.revision,
      profileHash: draft.contentHash,
      acknowledgeReview: true,
    });
    assert.equal(live.previewId, null);
    const anonymous = await f.browser.newContext({ ignoreHTTPSErrors: true });
    const image = await anonymous.request.get(`${f.API}/public-image/${upload.avatar.id}`, {
      headers: { cookie: 'x=1' },
    });
    assert.equal(image.status(), 200);
    const headers = image.headers();
    assert.equal(headers['content-type'], 'image/png');
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.match(headers['cache-control'] ?? '', /public, max-age=31536000, immutable/);
    assert.equal(headers['set-cookie'], undefined);
    assert.equal((await image.body()).subarray(1, 4).toString(), 'PNG');
    assert.equal((await anonymous.request.get(`${f.API}/public-image/${'0'.repeat(64)}`)).status(), 404);
    await anonymous.close();
  }

  // =============== 3. 整理预演 ===============
  {
    const page = await open(f.context, 'characters/chen-jimi');
    const detail = await okPost('characters/chen-jimi/detail', {});
    const draftRevision = detail.draft?.revision ?? null;
    void draftRevision;
    // two single previews and one run, run through the offline provider
    const profile = structuredClone(detail.published.profile);
    profile.template.version = detail.published.version + 1;
    profile.template.persona += '（预演用）';
    const draft = await okPost('characters/chen-jimi/save', {
      expectedRevision: detail.draft?.revision ?? null,
      profile,
    });
    const started = await f.post(
      'characters/chen-jimi/run-start',
      {
        requestId: randomUUID(),
        draftRevision: draft.revision,
        profileHash: draft.contentHash,
        inputs: [{ text: '今天好吗' }, { text: '晚上吃什么' }],
      },
      false,
    );
    assert.equal(started.status(), 202);
    for (let i = 0; i < 80; i++) {
      const busy = f.store.get("SELECT 1 FROM admin_previews WHERE status IN ('queued','generating')");
      if (!busy) break;
      await page.waitForTimeout(250);
    }
    await page.reload();
    await page.locator('.wb-card .wb-tab', { hasText: /^预演/ }).click();
    await page.locator('.pw-feed .pw-run-head').first().waitFor({ timeout: 20_000 });
    const ledger = () =>
      JSON.stringify(
        f.store.all(
          'SELECT preview_id,phase,state,charged_micros,receipt_json FROM web_character_preview_attempts ORDER BY preview_id,phase',
        ),
      );
    const before = ledger();
    // the 多轮预演 panel has its own 整理预演 bar, so these selectors name the single-preview bar (.pw > .pw-manage).
    // The 预演 tab has ONE 整理预演, on its own row above the two halves (.pw-tools); it puts its
    // checkboxes on the single previews and on the 多轮预演 runs alike.
    const bar = page.locator('.pw-tools > .pw-manage');
    await bar.locator('button:has-text("整理预演")').click();
    await page.locator('.pw-feed .pm-tick input').first().check();
    assert.match((await bar.locator('.pm-count').textContent()) ?? '', /已选 1 项/);
    await snap(page, 'previews-selected-1440');
    await bar.locator('.pm-bar button:has-text("删除所选…")').click();
    await bar.locator('.pm-confirm').locator('.ic-text').first().waitFor();
    const message = (await bar.locator('.pm-confirm .ic-text').textContent()) ?? '';
    assert.match(message, /1 个运行.*共 2 条/, 'the question names how many');
    await snap(page, 'previews-confirm-1440');
    await bar.locator('.pm-confirm .ic-go').click();
    await page.waitForTimeout(1500);
    assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM web_preview_runs')!.n, 0);
    assert.equal(ledger(), before, 'the bills are exactly as they were');
    await page.close();
  }

  // =============== 4. 测试对话 deletion and 已关闭账号 (owner) ===============
  for (const [width, height] of SIZES) {
    seed();
    const page = await open(f.context, 'conversations', width, height);
    await page.locator('.review-list .admin-table tbody tr').first().waitFor({ timeout: 15_000 });
    const owner = page.locator('.review-list .admin-table-region:not([hidden])');
    assert.equal(await owner.locator('tbody tr').count(), 3, 'the three archived transcripts');
    await snap(page, `conversations-${width}`);
    if (width === 1440) {
      await owner.locator('tbody tr').nth(0).locator('input[type=checkbox]').check();
      await page.locator('.admin-bulk-bar button:has-text("删除所选…")').click();
      assert.match((await page.locator('.review-confirm .ic-text').textContent()) ?? '', /永久删除 1 条测试对话/);
      await page.locator('.review-confirm .ic-go').click();
      await page.waitForTimeout(1200);
      assert.equal(await owner.locator('tbody tr').count(), 2);
      // 删除此对话 works from INSIDE an open conversation too: the same question, then back to the list with the row gone
      await owner.locator('tbody tr', { hasText: 'W3X4' }).click();
      await page.locator('.review-detail .review-lines').waitFor({ timeout: 10_000 });
      await page.locator('.review-detail button:has-text("删除此对话…")').click();
      await page.locator('.review-detail .review-confirm .ic-text').waitFor({ timeout: 5_000 });
      assert.match(
        (await page.locator('.review-detail .review-confirm .ic-text').textContent()) ?? '',
        /永久删除 1 条测试对话/,
      );
      await snap(page, 'conversation-detail-delete-1440');
      await page.locator('.review-detail .review-confirm .ic-go').click();
      await page.locator('.review-list').waitFor({ state: 'visible', timeout: 10_000 });
      await page.waitForTimeout(1000);
      assert.equal(await owner.locator('tbody tr', { hasText: 'W3X4' }).count(), 0, 'the row is gone from the list');
      assert.equal(await owner.locator('tbody tr').count(), 1);
      assert.equal(
        f.store.get<{ n: number }>("SELECT count(*) n FROM web_review_archive WHERE review_code='W3X4'")!.n,
        0,
        'and its lines are deleted',
      );
    }
    // 已关闭账号: 玩家编号 and the closing day only
    const panel = page.locator('.closed-panel');
    await panel.waitFor();
    const cells = await panel.locator('tbody td').allTextContents();
    assert.ok(
      cells.some((c: string) => /^[0-9A-Z]{8}$/.test(c)),
      'a 玩家编号',
    );
    assert.ok(cells.includes('2026-11-14'), `the closing day in Los Angeles: ${cells.join(' / ')}`);
    assert.match((await panel.locator('thead').textContent()) ?? '', /关闭日期（洛杉矶时间）/);
    assert.ok(!/@|昵称|principal|world/i.test((await panel.textContent()) ?? ''), 'no email, nickname or id');
    await snap(page, `closed-${width}`);
    if (width === 1440) {
      assert.equal(await panel.locator('.seg-button[aria-pressed="true"]').textContent(), '按保留期');
      await panel.locator('.seg-button:has-text("立即")').click();
      await page.waitForTimeout(800);
      assert.equal(
        f.store.get<{ value: string }>("SELECT value FROM web_owner_settings WHERE key='closed_chats'")!.value,
        'immediate',
      );
      await panel.locator('.seg-button:has-text("按保留期")').click();
      await page.waitForTimeout(800);
      await panel.locator('tbody tr').first().locator('button').click();
      await page.locator('.review-confirm .ic-go').waitFor();
      await page.locator('.review-confirm .ic-go').click();
      await page.waitForTimeout(1200);
      // the first transcript's deletion took its list row with it (nothing was left under that code); this deletion took the other
      assert.equal(f.store.get<{ n: number }>('SELECT count(*) n FROM web_closed_accounts')!.n, 0);
      assert.equal(
        f.store.get<{ n: number }>("SELECT count(*) n FROM web_review_archive WHERE review_code IN ('K7M2','Q9ZH')")!.n,
        0,
      );
    }
    await page.close();
  }
  {
    // a non-owner reader: no checkboxes, no delete, no 已关闭账号, no 整理预演
    const page = await open(helper, 'conversations');
    await page.locator('.review-list .admin-table tbody tr').first().waitFor({ timeout: 15_000 });
    assert.equal(await page.locator('.admin-bulk-bar:visible').count(), 0);
    assert.equal(await page.locator('.review-list input[type=checkbox]').count(), 0);
    assert.equal(await page.locator('.closed-panel:visible').count(), 0);
    // A closed account's group: one row under the same code, each reply named by its character, the system line in place.
    const at = T - 2 * 86_400_000;
    const label = '群聊-K7M2-CF5T9QX';
    const names = ['', 'jojo', 'wei-guagua', 'chen-jimi'];
    const said = ['大家好', '在的', '我也在', '玩家把陈吉米踢出了群聊'];
    archive(label, 'K7M2', '', said, at);
    for (const [i, id] of names.entries())
      f.store.run(
        'UPDATE web_review_archive SET character_id=?,speaker=? WHERE label=? AND line_order=?',
        id,
        i === 1 || i === 2 ? 'character' : 'player',
        label,
        i,
      );
    const shownAs = (id: string) =>
      okPost(`characters/${id}/detail`, {}).then((d) => d.published.profile.presentation.displayName as string);
    await page.reload();
    await page.locator('.review-list .admin-table tbody tr', { hasText: label }).click();
    await page.locator('.review-detail .review-lines').waitFor({ timeout: 10_000 });
    assert.deepEqual(await page.locator('.review-detail .review-speaker').allTextContents(), [
      '玩家',
      await shownAs('jojo'),
      await shownAs('wei-guagua'),
      '系统',
    ]);
    assert.deepEqual(await page.locator('.review-detail .review-text').allTextContents(), said);
    assert.equal(await page.locator('.review-detail button:has-text("导出该角色全部对话 CSV")').count(), 0);
    await snap(page, 'conversation-group-1440');
    await page.close();
  }
  // =============== 5. 玩家反馈 (owner) ===============
  {
    // Six 👎 and one 👍 with their texts: one 未听 and one 已听 are 40 days old, outside the 7-day range.
    const DAY = 86_400_000;
    f.store.db.exec('PRAGMA foreign_keys=OFF');
    f.store.run("INSERT INTO api_players VALUES ('fb-player',?)", T);
    f.store.run("INSERT INTO worlds VALUES ('fb-world','fb-player','UTC','{}')");
    f.store.run(
      "INSERT INTO web_principals(id,player_id,world_id,kind) VALUES ('fb-who','fb-player','fb-world','guest')",
    );
    const rate = (
      n: number,
      characterId: string,
      daysAgo: number,
      body: string,
      o: { up?: true; heard?: true } = {},
    ) => {
      const at = T - daysAgo * DAY;
      f.store.run("INSERT OR IGNORE INTO world_characters VALUES ('fb-world',?,'new')", characterId);
      f.store.run(
        "INSERT OR IGNORE INTO conversations VALUES ('fb-world',?,'private',?)",
        `fb-${characterId}`,
        characterId,
      );
      const say = (id: string, kind: 'player' | 'character', text: string) =>
        f.store.run(
          `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery,proactive) VALUES (?,'fb-world',?,?,?,?,?,'text',0)`,
          id,
          `fb-${characterId}`,
          kind,
          kind === 'player' ? 'fb-world' : characterId,
          text,
          at,
        );
      say(`fb-said-${n}`, 'player', '今天下班好晚，路上都没人了');
      say(`fb-reply-${n}`, 'character', body);
      f.store.run(
        `INSERT INTO web_operations(id,principal_id,request_id,payload_hash,world_id,conversation_id,character_id,input_message_id,ip_window_id,status,quota_state,created_at,deadline_at,metering_type)
        VALUES (?,'fb-who',?,?,'fb-world',?,?,?,NULL,'published','used',?,?,'entitled')`,
        `fb-op-${n}`,
        `fb-req-${n}`,
        'p'.repeat(64),
        `fb-${characterId}`,
        characterId,
        `fb-said-${n}`,
        at,
        at + 60_000,
      );
      f.store.run(
        `INSERT INTO web_publication_items(operation_id,ordinal,message_id,media_id,origin) VALUES (?,0,?,?,'narrative')`,
        `fb-op-${n}`,
        `fb-reply-${n}`,
        `fb-media-${n}`,
      );
      f.store.run(
        "INSERT INTO web_feedback VALUES ('fb-who',?,'fb-world',?,?,?,?,?,?,?,?,?,?)",
        `fb-reply-${n}`,
        `fb-${characterId}`,
        characterId,
        `fb-op-${n}`,
        o.up ? 'up' : 'down',
        o.up ? null : n % 2 ? 'voice' : 'content',
        n % 2 ? 'v8' : 'v7',
        n % 2 ? 'deepseek' : 'gemini',
        at,
        at,
        o.heard ? at : null,
      );
    };
    rate(1, 'jojo', 1, '那你到家先把鞋踢掉，坐一会儿再去洗澡，灯给你留着呢');
    rate(2, 'chen-jimi', 2, '哦');
    rate(3, 'wei-guagua', 3, '路上小心点，到家说一声', { heard: true });
    rate(4, 'jojo', 4, '我也刚忙完，正好陪你走一段');
    rate(5, 'jojo', 1, '在呢在呢', { up: true });
    rate(6, 'jojo', 40, '四十天前还没处理的这一条');
    rate(7, 'jojo', 40, '四十天前已经听过的这一条', { heard: true });
    f.store.db.exec('PRAGMA foreign_keys=ON');

    const page = await open(f.context, 'feedback', 1280, 800);
    const panel = page.locator('section[data-panel="feedback"]');
    const list = panel.locator('.ot[aria-label="踩"]');
    const rows = list.locator('.ot-item');
    const pending = panel.locator('[data-seg="unheard"] > span').first();
    const pick = async (id: string) => {
      await panel.locator(`[data-seg="${id}"]`).click();
      await page.waitForTimeout(700);
    };
    await rows.first().waitFor({ timeout: 15_000 });
    // rated at 10:00 UTC, which is 02:00 in Los Angeles (and was shown as 18:00, UTC+8)
    assert.equal(await list.locator('.ot-row').first().locator('.ot-cell').nth(0).textContent(), '2026-11-19 02:00:00');
    assert.equal((await page.locator('.admin-nav [data-page="feedback"]').textContent())?.trim(), '玩家反馈');
    assert.match((await panel.locator('.page-head h2').textContent()) ?? '', /^玩家反馈/, 'the page title');
    assert.ok(!((await page.locator('.admin-shell').textContent()) ?? '').includes('语音反馈'), 'the old name is gone');

    // the tables are the console's own, and every header is on screen, on its row's columns
    assert.equal(await panel.locator('[class^="fb-"], [class*=" fb-"]').count(), 0, 'no class without a rule');
    const seen = await panel.evaluate((node: HTMLElement) =>
      [...node.querySelectorAll<HTMLElement>('.ot')].map((table) => {
        const head = table.querySelector<HTMLElement>('.ot-head')!;
        const row = table.querySelector<HTMLElement>('.ot-row')!;
        const left = (n: Element) => Math.round(n.getBoundingClientRect().left);
        return {
          name: table.getAttribute('aria-label'),
          display: getComputedStyle(head).display,
          headers: [...head.children]
            .filter((c) => !c.hasAttribute('aria-hidden'))
            .map((c) => {
              const r = c.getBoundingClientRect();
              return { text: c.textContent, on: r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth };
            }),
          aligned: [...head.children].every((c, i) => left(c) === left(row.children[i]!)),
        };
      }),
    );
    assert.deepEqual(
      seen.map((t: { name: string }) => t.name),
      ['按角色', '按回复写法', '按模型', '踩'],
    );
    assert.deepEqual(
      seen[3].headers.map((c: { text: string }) => c.text),
      ['时间', '对话', '踩的是', '回复', '语音', '已听'],
    );
    for (const t of seen) {
      assert.equal(t.display, 'grid', `${t.name}: the shared table's own layout`);
      assert.ok(t.aligned, `${t.name}: a header stands over its column`);
      assert.deepEqual(
        t.headers.filter((c: { on: boolean }) => !c.on),
        [],
        `${t.name}: every header is visible at 1280`,
      );
    }
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'the page does not scroll sideways',
    );
    await snap(page, 'feedback-1280');

    // 7 天: the figures follow the range; an item still 未听 stays, however old, and a 已听 one of that age does not
    await pick('7');
    const figures = await panel.locator('.ov-big').allTextContents();
    assert.deepEqual(figures, ['1', '4', '2', '2'], '赞 · 踩 · 语音 · 内容 of the 7 days');
    assert.equal(await rows.count(), 5);
    assert.equal(
      await list.locator('.ot-row', { hasText: '四十天前还没处理的这一条' }).count(),
      1,
      'the old 未听 item',
    );
    assert.equal(await list.locator('.ot-row', { hasText: '四十天前已经听过的这一条' }).count(), 0);
    assert.equal(await pending.textContent(), '未听 4', 'the count takes every age');
    await pick('unheard');
    assert.equal(await rows.count(), 4, '未听 lists what it counts');
    await snap(page, 'feedback-unheard-7-days-1280');
    await pick('90');
    assert.equal(await pending.textContent(), '未听 4', 'and no range changes it');

    // a row opens the whole turn; 标为已听 takes the item off the count
    const old = rows.filter({ hasText: '四十天前还没处理的这一条' });
    await old.locator('.ot-row').click();
    await old.locator('.ot-detail .admin-kv').waitFor();
    assert.match((await old.locator('.ot-detail').textContent()) ?? '', /今天下班好晚，路上都没人了/);
    await snap(page, 'feedback-open-row-1280');
    // the layout rules on the page WITH data and a row open (admin-audit sees this page empty)
    for (const [rule, found] of Object.entries(await page.evaluate(ADMIN_AUDIT_RULES, {})))
      assert.deepEqual(found, [], `layout rule ${rule}`);
    await old.locator('[data-heard]').click();
    await page.waitForTimeout(700);
    assert.equal(await pending.textContent(), '未听 3');
    await page.close();

    const other = await open(helper, 'characters/jojo');
    assert.equal(await other.locator('.admin-nav [data-page="feedback"]:visible').count(), 0, 'the owner only');
    await other.close();
  }
  assert.deepEqual(errors, []);
  console.log('part 31 browser: ok');
} catch (error) {
  failure = error;
} finally {
  await f.close();
}
if (failure) {
  console.error(failure);
  process.exit(1);
}

import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { localRuntime, initProviderInstance } from '../apps/server/platform/web-local-config.ts';
import { WebProviderOffline } from '../apps/server/generation/web-provider-offline.ts';
import { WebCharacterPreviewRunner } from '../apps/server/characters/web-character-preview-runner.ts';
import { WebProviderRunner } from '../apps/server/generation/web-provider-runner.ts';
import { WebProviderServer } from '../apps/server/generation/web-provider-server.ts';
import { DeepSeekTextGenerator } from '../apps/server/generation/deepseek.ts';
import { syntheticTone } from '../apps/server/platform/web-local-fake.ts';
import { SYNTHETIC_TRIAL_FOOTER } from '../apps/server/conversation/web-vertical-publisher.ts';
import { WebAccountAdmin } from '../apps/server/admin/web-account-admin.ts';
import { readDraft, saveDraft } from '../apps/server/cast/cast-store.ts';
import { WEB_PROVIDER_WELCOME } from '../config/web-v1.ts';
import { migrateProvider, openProviderStore } from './web-provider.ts';
import { syntheticSelection } from '../tests/web/fixtures/provider-selection.ts';

/**
 * 导入文件 as a three-way merge and 草稿记录 on 关系与故事, in a REAL browser (Chromium) on a real migrated provider-local
 * instance (schema 131; the history is a runtime step). The walk the owner asked for:
 *   export -> change the draft in the console -> change the file -> the preview shows exactly the expected conflicts -> resolve ->
 *   合并到草稿 -> the merged draft is right and 草稿记录 lists the import as its own revision -> open its difference -> 恢复到这一稿;
 *   and the replace path: an old (schema 2) file -> 整份替换 with the list of what goes -> confirm in the panel.
 * Every state of the panel and of 草稿记录 is photographed when a screenshot directory is given (1280 or 1440 wide via WIDTH).
 *
 * usage: WIDTH=1440 node scripts/check-web-cast-merge-24b8-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
const WIDTH = Number(process.env.WIDTH ?? 1440);
if (shots) mkdirSync(shots, { recursive: true });

// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
function loadPlaywright(): any {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
    '/node-tools/node_modules/playwright',
    '/opt/node22/lib/node_modules/playwright',
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      return createRequire(import.meta.url)(candidate);
    } catch {
      /* try the next one */
    }
  }
  throw new Error('Playwright is not installed: set PLAYWRIGHT_MODULE to its directory');
}

const NOW = Date.parse('2026-10-28T09:30:00Z');
const { parent } = localRuntime();
mkdirSync(parent, { recursive: true, mode: 0o700 });
const root = join(parent, `provider-castmerge-${randomUUID().slice(0, 12)}`);
initProviderInstance(root);
migrateProvider(root, syntheticSelection(), NOW - 20 * 86_400_000);
const { config, store } = openProviderStore(root);
const clock = { now: () => NOW };
const ledger = new WebProviderOffline(store, clock);
for (const characterId of ['wei-guagua', 'jojo', 'chen-jimi'] as const) {
  const voiceVersion = `${characterId}-fish:v1`;
  ledger.registerApprovedFooter({
    characterId,
    voiceVersion,
    body: SYNTHETIC_TRIAL_FOOTER,
    wav: syntheticTone(),
    approved: true,
  });
  ledger.registerWelcome({
    characterId,
    voiceVersion,
    body: WEB_PROVIDER_WELCOME[characterId].text,
    wav: syntheticTone(),
  });
}
const offlineText = new DeepSeekTextGenerator({
  apiKey: 'offline-only',
  fetch: async () => new Response('{}', { status: 500 }),
});
const runner = new WebProviderRunner(store, clock, offlineText, async (request) => ({
  audio: syntheticTone(),
  receipt: { id: 'fake' },
  usageUnits: request.billedTextBytes,
}));
const previews = new WebCharacterPreviewRunner(store, clock, offlineText, {
  reserve() {},
  settle() {},
  read: () => ({}),
});
const app = new WebProviderServer(store, config, clock, runner, undefined, previews, { signupEnabled: false });
await app.listen();

// ---- the draft the walk starts from: three characters, ratings, a direction, two stories, a meme -----------------------------------
const T = (text: string) => ({ text });
const card = (id: string, name: string, line: string) => ({
  characterId: id,
  identity: { oneLiner: line, names: [T(name)], aliases: [], selfConcept: '', prototype: null },
  profile: `${name}的简介`,
  personality: '',
  speech: { catchphrases: [], samples: [], avoid: [] },
  experiences: [],
  performance: '',
  hidden: [],
  unmapped: '',
});
const seed = {
  schema: 2,
  world: { background: '虚构的海边小城。' },
  characters: [
    card('wei-guagua', '瓜瓜', '开店的'),
    card('jojo', 'JOJO', '读书的'),
    card('chen-jimi', '陈吉米', '排练的'),
  ],
  people: [],
  ratings: { 'wei-guagua': { jojo: 4, 'chen-jimi': 3 }, jojo: { 'wei-guagua': 2.5 } },
  directions: [{ from: 'wei-guagua', to: 'jojo', addresses: [T('小乔'), T('老乔')], treatment: '互怼' }],
  groups: [],
  stories: [
    {
      title: '雨夜',
      summary: '雨夜的事',
      details: '',
      period: { start: '', end: '' },
      participants: ['wei-guagua', 'jojo'],
      boundary: '',
      overrides: [],
    },
    {
      title: '旅行',
      summary: '去了海边',
      details: '',
      period: { start: '', end: '' },
      participants: ['wei-guagua'],
      boundary: '',
      overrides: [],
    },
  ],
  memes: [{ key: '行吧', parties: ['wei-guagua', 'jojo'], meaning: '无奈', trigger: '', prohibited: '' }],
};
saveDraft(store, NOW, readDraft(store).revision, seed, { memberId: null });

const { chromium } = loadPlaywright();
const browser = await chromium.launch(
  process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {},
);
const origin = new URL(config.origin).origin;
const API = `${origin}/api/web/provider`;
const errors: string[] = [];
let failure: unknown;
try {
  const admins = new WebAccountAdmin(store, clock, config.origin);
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: WIDTH, height: 900 },
    acceptDownloads: true,
  });
  const login = await context.request.post(`${API}/admin/login`, {
    data: { token: admins.issueLoginGrant().token },
    headers: { origin: config.origin },
  });
  assert.equal(login.status(), 200);
  const page = await context.newPage();
  page.on('pageerror', (error: unknown) => errors.push(String(error)));
  page.on('console', (message: { type: () => string; text: () => string }) => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`);
  });
  page.on('response', (response: { status: () => number; url: () => string }) => {
    if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
  });
  const shot = async (name: string, selector?: string) => {
    if (!shots) return;
    await page.waitForTimeout(450);
    if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(shots, `${name}-${WIDTH}.png`) });
  };
  const rows = (sql: string) => store.all<Record<string, unknown>>(sql);
  const draft = () => readDraft(store);
  const panel = page.locator('.ci-panel').filter({ visible: true });
  const button = (label: string) => panel.locator('button', { hasText: label });
  const chooseFile = async (name: string, value: unknown) => {
    await page.setInputFiles('[data-cast-file]', {
      name,
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(value)),
    });
  };

  await page.goto(`${origin}/?mode=provider-admin#/cast`);
  await page.locator('.cs-grid').first().waitFor({ timeout: 20_000 });
  await page.waitForTimeout(800);
  await shot('01-page');

  // ---- export: the file names the draft it came from -------------------------------------------------------------------------
  await page.locator('.cs-versions-btn').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('.cs-versions button', { hasText: '导出文件' }).click(),
  ]);
  const exported = JSON.parse(readFileSync(await download.path(), 'utf8'));
  assert.equal(exported.schema, 3);
  assert.deepEqual(Object.keys(exported).slice(0, 4), ['format', 'version', 'schema', 'base']);
  const baseRevision = exported.base.revision as number;
  assert.equal(baseRevision, draft().revision);
  assert.equal(exported.base.digest, draft().digest);
  if (shots) writeFileSync(join(shots, 'exported-cast.json'), `${JSON.stringify(exported, null, 2)}\n`);

  // ---- change the draft IN THE CONSOLE (瓜瓜's 一句话) and elsewhere (another administrator: the world background) ----------------
  await page.keyboard.press('Escape');
  await page.locator('.cs-head-col, .cs-head-row').filter({ hasText: '瓜瓜' }).first().click();
  const oneLiner = page.locator('input[aria-label="一句话"]').first();
  await oneLiner.waitFor({ timeout: 10_000 });
  await oneLiner.fill('草稿里改的一句话');
  await page.locator('.cs-save').click();
  await page.waitForFunction(() => /草稿 #\d+/.test(document.querySelector('.cs-versions')?.textContent ?? ''), null, {
    timeout: 15_000,
  });
  await page.waitForTimeout(600);
  assert.equal(draft().doc.characters[0]!.identity.oneLiner, '草稿里改的一句话');
  saveDraft(
    store,
    NOW,
    draft().revision,
    { ...draft().doc, world: { background: '另一位管理员改的世界背景。' } },
    { memberId: null },
  );
  const movedRevision = draft().revision;
  assert.ok(movedRevision >= baseRevision + 2);
  await page.reload();
  await page.locator('.cs-grid').first().waitFor({ timeout: 20_000 });
  await page.waitForTimeout(800);

  // ---- change the FILE: same 一句话 (a conflict), 乙's 简介 (file only), the 旅行 story deleted (the draft left it alone), a new story, a new meme
  const file = structuredClone(exported);
  file.characters[0].identity.oneLiner = '文件里改的一句话';
  file.characters[1].profile = '文件里改的简介';
  file.stories = file.stories.filter((s: { title: string }) => s.title !== '旅行');
  file.stories.push({
    title: '文件新故事',
    summary: '只有文件里有',
    details: '',
    period: { start: '', end: '' },
    participants: ['jojo', 'chen-jimi'],
    boundary: '',
    overrides: [],
  });
  file.memes.push({ key: '新梗', parties: [], meaning: '文件新加的', trigger: '', prohibited: '' });
  file.ratings.jojo['chen-jimi'] = 4.5;

  // ---- open the panel, choose the file: exactly one conflict, nothing written -----------------------------------------------------
  await page.locator('.cs-versions-btn').click();
  await page.locator('.cs-versions button', { hasText: '导入文件' }).click();
  await panel.waitFor({ timeout: 10_000 });
  assert.match(await panel.locator('.pi-steps').innerText(), /选择文件[\s\S]*预览[\s\S]*处理冲突[\s\S]*合并到草稿/);
  await shot('02-panel-empty', '.ci-panel');
  const before = { rev: draft().revision, history: rows('SELECT revision FROM web_cast_draft_revisions').length };
  await chooseFile('edited.json', file);
  await panel.locator('.ci-conflicts').waitFor({ timeout: 20_000 });
  await page.waitForTimeout(500);
  const text = await panel.innerText();
  assert.match(text, /合并/);
  assert.match(text, new RegExp(`来自草稿 #${baseRevision}`));
  assert.equal(await panel.locator('.ci-conflicts .ot-row').count(), 1, 'exactly one conflict');
  assert.match(await panel.locator('.ci-conflicts .ot-row').innerText(), /角色 · 瓜瓜 · 一句话/);
  assert.match(text, /还有 1 处没选/);
  assert.equal(draft().revision, before.rev, 'choosing a file wrote nothing');
  assert.equal(rows('SELECT revision FROM web_cast_draft_revisions').length, before.history);
  const merge = button('合并到草稿');
  assert.equal(await merge.isDisabled(), true, 'locked while a conflict is open');
  assert.match((await merge.getAttribute('title')) ?? '', /还有 1 处冲突没有选/);
  // the one solid button of the panel: 合并到草稿 is the only .admin-primary inside it
  assert.equal(await panel.locator('.admin-primary:visible').count(), 1);
  // the summary counts per kind, a row opens its items below
  const summary = await panel.locator('.ci-table').first().innerText();
  assert.match(summary, /角色/);
  assert.match(summary, /故事/);
  await panel.locator('.ci-table').first().locator('.ot-row', { hasText: '故事' }).click();
  await page.waitForTimeout(450);
  assert.match(await panel.locator('.ci-names').first().innerText(), /文件新故事|旅行/);
  await shot('03-preview-merge', '.ci-panel');
  await panel.locator('.ci-table').first().locator('.ot-row', { hasText: '故事' }).click();

  // the conflict opens BELOW its row: 草稿 and 文件 side by side, the base on hover
  await panel.locator('.ci-conflicts .ot-row').click();
  await page.waitForTimeout(450);
  const sides = await panel.locator('.ci-side').allInnerTexts();
  assert.ok(sides[0]!.includes('草稿里改的一句话') && sides[1]!.includes('文件里改的一句话'), sides.join('|'));
  await panel.locator('.ci-side').first().hover();
  await page.waitForTimeout(400);
  assert.match(await panel.locator('.ci-side .ad-tip').first().innerText(), /导出时：开店的/);
  await shot('04-conflict-open', '.ci-panel');
  await panel.locator('.ci-side').first().hover();

  // choose the file's side: the count, the badge and the button follow; the merged result's problems are asked again
  await panel.locator('[data-seg="file"]').click();
  await page.waitForTimeout(700);
  assert.match(await panel.innerText(), /都选好了/);
  assert.equal(await merge.isDisabled(), false);
  await shot('05-resolved', '.ci-panel');
  // 全部用草稿 / 全部用文件 only touch what is still open: flip the choice back, then use the bulk button on nothing
  await panel.locator('button', { hasText: '全部用草稿' }).click();
  assert.match(
    await panel.locator('.ci-conflicts .admin-badge').first().innerText(),
    /文件/,
    'a decided conflict keeps its choice',
  );

  // ---- 合并到草稿 ----------------------------------------------------------------------------------------------------------------------
  await merge.click();
  await panel.locator('.ci-done').waitFor({ timeout: 20_000 });
  await page.waitForTimeout(800);
  assert.match(await panel.locator('.ci-done').innerText(), /已合并/);
  await shot('06-done', '.ci-panel');
  const merged = draft();
  assert.equal(merged.revision, movedRevision + 1);
  assert.equal(merged.doc.characters[0]!.identity.oneLiner, '文件里改的一句话', 'resolved to the file');
  assert.equal(merged.doc.characters[1]!.profile, '文件里改的简介', 'the file-only change came in');
  assert.equal(
    merged.doc.world.background,
    '另一位管理员改的世界背景。',
    "the other administrator's change was not undone",
  );
  assert.deepEqual(
    merged.doc.stories.map((s) => s.title),
    ['雨夜', '文件新故事'],
    '旅行 was deleted by the file (the draft left it alone), the new story was added',
  );
  assert.deepEqual(
    merged.doc.memes.map((m) => m.key),
    ['行吧', '新梗'],
  );
  assert.equal(merged.doc.ratings.jojo!['chen-jimi'], 4.5);
  assert.equal(rows('SELECT version FROM web_cast_publications').length, 0, 'nothing was published');
  const last = rows('SELECT revision,kind FROM web_cast_draft_revisions ORDER BY revision DESC LIMIT 1')[0]!;
  assert.deepEqual([last.revision, last.kind], [merged.revision, 'import']);

  // ---- 草稿记录: the import is its own revision; its difference opens below; 恢复到这一稿 asks in the row ----------------------------
  const history = page.locator('.cs-history-card');
  // Its read is held, then answered with a 500, then let through: it never says it is empty before it knows.
  const EMPTY = /还没有保存过的草稿/;
  const quietErrors = errors.length;
  let answer = (_status: 500) => {};
  const held = new Promise<500>((done) => {
    answer = done;
  });
  await page.route(
    '**/admin/cast/history',
    async (route: { fulfill: (response: object) => Promise<void> }) =>
      route.fulfill({ status: await held, contentType: 'application/json', body: '{"error":"INTERNAL_ERROR"}' }),
    { times: 1 },
  );
  await Promise.all([page.waitForRequest('**/admin/cast/history'), history.locator('summary').click()]);
  assert.doesNotMatch(await history.innerText(), EMPTY, 'not empty while it is being read');
  assert.equal(
    await history.locator('.ad-list-state[data-state="loading"]').isVisible(),
    true,
    'it says it is reading',
  );
  assert.equal(await history.locator('.ot').isVisible(), false, 'no table before the rows are known');
  answer(500);
  const failed = history.locator('.ad-list-state[data-state="failed"]');
  await failed.waitFor({ timeout: 15_000 });
  assert.match(await failed.innerText(), /草稿记录没有读取成功。/);
  assert.equal(
    (await history.locator('.cs-history').innerText()).trim(),
    (await failed.innerText()).trim(),
    'after a failed read there is only the failure note',
  );
  assert.ok(
    errors.splice(quietErrors).every((line) => /\b500\b/.test(line)),
    'the held read is the only thing that failed',
  );
  await failed.locator('button', { hasText: '重试' }).click();
  await history.locator('.ot-row').first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(500);
  const firstRow = history.locator('.ot-row').first();
  const badge = /草稿 #(\d+)/.exec(await page.locator('.page-head .head-status').filter({ visible: true }).innerText());
  assert.equal(
    /#(\d+)/.exec(await firstRow.innerText())?.[1],
    badge![1],
    'the newest row is the draft the badge names',
  );
  assert.match(await firstRow.innerText(), new RegExp(`#${merged.revision}`));
  assert.match(await firstRow.innerText(), /导入文件 · 改了 \d+ 处/);
  assert.match(await firstRow.innerText(), /当前/);
  await shot('07-history', '.cs-history-card');
  await firstRow.click();
  await history.locator('.ch-change').first().waitFor({ timeout: 10_000 });
  await page.waitForTimeout(500);
  assert.match(await history.locator('.vh-detail').innerText(), /一句话/);
  await shot('08-history-detail', '.cs-history-card');
  await firstRow.click();
  const older = history.locator('.ot-row').nth(1);
  await older.locator('button', { hasText: '恢复到这一稿' }).click();
  await page.waitForTimeout(450);
  assert.match(await history.locator('.vh-confirm').innerText(), /不发布/);
  await shot('09-history-restore-ask', '.cs-history-card');
  await history.locator('[data-restore-go]').click();
  await page.waitForFunction(
    (n: number) => new RegExp(`草稿 #${n}`).test(document.querySelector('.cs-versions')?.textContent ?? ''),
    merged.revision + 1,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(800);
  assert.equal(draft().revision, merged.revision + 1);
  assert.equal(rows('SELECT kind FROM web_cast_draft_revisions ORDER BY revision DESC LIMIT 1')[0]!.kind, 'restore');
  assert.equal(rows('SELECT version FROM web_cast_publications').length, 0, 'a restore never publishes');
  assert.match(await history.locator('.ot-row').first().innerText(), /恢复到 #\d+/);
  await shot('10-history-after-restore', '.cs-history-card');

  // ---- the replace path: a schema-2 file has no base, so it replaces the whole draft -------------------------------------------------
  await page.locator('.cs-versions-btn').click();
  await page.locator('.cs-versions button', { hasText: '导入文件' }).click();
  await panel.waitFor({ timeout: 10_000 });
  const old = structuredClone(exported);
  old.schema = 2;
  delete old.base;
  old.characters = old.characters.filter((c: { characterId: string }) => c.characterId !== 'chen-jimi');
  delete old.ratings['wei-guagua']['chen-jimi'];
  old.world.background = '旧文件里的世界背景。';
  const beforeReplace = draft().revision;
  await chooseFile('old.json', old);
  await panel.locator('.ci-replace').waitFor({ timeout: 20_000 });
  await page.waitForTimeout(500);
  const warning = await panel.locator('.ci-replace').innerText();
  assert.match(await panel.locator('.ci-mode').innerText(), /整份替换/);
  assert.match(warning, /会被移除/);
  assert.match(warning, /会被覆盖/);
  assert.match(warning, /角色 · 陈吉米/);
  assert.match(warning, /世界背景/);
  assert.match(await panel.locator('.pi-steps').innerText(), /整份替换/);
  assert.equal(draft().revision, beforeReplace, 'the preview wrote nothing');
  assert.equal(await panel.locator('.ci-conflicts').count(), 0, 'no conflicts in replace mode');
  await shot('11-preview-replace', '.ci-panel');
  const replace = button('整份替换草稿');
  assert.equal(await replace.isDisabled(), false);
  await replace.click();
  await page.waitForTimeout(450);
  assert.match(await panel.locator('.ci-ask').innerText(), /将移除 \d+ 项、覆盖 \d+ 项/);
  await shot('12-replace-confirm', '.ci-panel');
  await panel.locator('[data-ask="cancel"]').click();
  assert.equal(draft().revision, beforeReplace, 'cancelling the question wrote nothing');
  await replace.click();
  await panel.locator('[data-ask="go"]').click();
  await panel.locator('.ci-done').waitFor({ timeout: 20_000 });
  await page.waitForTimeout(800);
  assert.match(await panel.locator('.ci-done').innerText(), /已替换/);
  assert.equal(draft().doc.world.background, '旧文件里的世界背景。');
  assert.equal(draft().doc.characters.length, 2);
  assert.equal(rows('SELECT kind FROM web_cast_draft_revisions ORDER BY revision DESC LIMIT 1')[0]!.kind, 'import');
  await shot('13-replace-done', '.ci-panel');

  // ---- a broken file: the merged result's problems, in words, and the button stays off --------------------------------------------------
  await panel.locator('button', { hasText: '再导入一份' }).click();
  const broken = structuredClone(old);
  broken.ratings['wei-guagua'].jojo = 3.3;
  await chooseFile('broken.json', broken);
  await panel.locator('.ci-problems .pi-block').waitFor({ timeout: 20_000 });
  assert.equal(await button('整份替换草稿').isDisabled(), true);
  assert.match(await panel.locator('.ci-problems').innerText(), /半星/);
  await shot('14-problems', '.ci-panel');
  await panel.locator('button', { hasText: '关闭' }).first().click();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.ci-panel').filter({ visible: true }).count(), 0, 'the panel closes');

  assert.deepEqual(errors, [], 'no uncaught page errors');
  process.stdout.write(`cast merge browser check (${WIDTH}): PASS\n`);
} catch (error) {
  failure = error;
  process.stderr.write(`page errors so far: ${JSON.stringify(errors)}\n`);
} finally {
  await browser.close();
  await app.close();
  store.close();
}
if (failure) {
  console.error(failure);
  process.exitCode = 1;
}

import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { startConsoleFixture } from './console-fixture-24b6.ts';
import { importLongContent } from './console-long-content-24b7b.ts';
import { ADMIN_AUDIT_RULES, type AuditOut } from './admin-audit-rules.ts';
import { showSystemSections } from './console-system-mock-24b7g.ts';

/**
 * The admin console's layout and copy rules (offline provider only; nothing reaches a provider), from
 * docs/ADMIN_LAYOUT.md (§1, §13, §13b, §14, §15) and docs/ADMIN_COPY.md (placeholders), measured in a real browser on every page, every
 * 角色工作台 tab (a character that was never published and one with versions), at rest and with every fold open, at 1280×800 and 1440×900:
 *   primary · placeholder · hscroll · switches · boxes · dialogs · nesting · rows · tablerows · fill— see scripts/admin-audit-rules.ts for what each one measures;
 *   T.  a growing box, typed into, grows with its text and stops at 10 lines, then scrolls inside itself (the page does not jump);
 *   S.  no admin source opens a drawer or a dialog except the leave-with-unsaved-changes dialog (关系与故事's 版本 menu is a popover).
 *
 * usage: node scripts/check-web-admin-audit-browser.ts [screenshot-dir]   (run `pnpm web:player:build` first)
 */
const shots = process.argv[2] && process.argv[2] !== '-' ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });
const problems: string[] = [];
const check = (ok: boolean, message: string) => {
  if (!ok) problems.push(message);
};

// ---------------- S. drawers and dialogs, in the source ----------------
const ADMIN = resolve('apps/player-web/src/features/admin');
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) =>
    statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : n.endsWith('.ts') ? [join(dir, n)] : [],
  );
const DIALOG_HOMES = new Set(['ui/leave-dialog.ts']);
for (const file of walk(ADMIN)) {
  const rel = relative(ADMIN, file);
  if (DIALOG_HOMES.has(rel)) continue;
  const src = readFileSync(file, 'utf8');
  check(!/from '[./]*(ui\/)?drawer\.ts'/.test(src), `source: ${rel} opens a drawer (ui/drawer.ts)`);
  check(!/from '[./]*(ui\/)?confirm-dialog\.ts'/.test(src), `source: ${rel} opens a confirm dialog`);
  check(!/role: '(alert)?dialog'/.test(src), `source: ${rel} draws a dialog`);
}

const f = await startConsoleFixture({
  provider: { draftMs: 300, reviewMs: 300 },
  speech: true,
  chatReview: true,
  groupChat: 'testers',
});
let failure: unknown = null;
try {
  await importLongContent(f);
  const list = await (await f.post('characters/list', {})).json();
  const lqy = list.characters.find((c: { displayName: string }) => c.displayName === '青野').characterId as string;
  const page = await f.context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error: unknown) => errors.push(`pageerror ${String(error)}`));
  const go = async (hash: string, ready = '.admin-shell') => {
    await page.goto(`${f.origin}/?mode=provider-admin#/${hash}`);
    await page.reload();
    await page.locator(ready).first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(1600);
    if (hash === 'system') await showSystemSections(page);
  };
  const openFolds = async () => {
    await page.evaluate(() => {
      for (const d of document.querySelectorAll('.admin-shell details:not([open])'))
        (d.querySelector(':scope > summary') as HTMLElement | null)?.click();
      // (a fold's own summary was clicked above: its aria-expanded is updated on toggle, later, so a second click would shut it again)
      for (const b of document.querySelectorAll('.admin-shell [aria-expanded="false"]'))
        if (!b.closest('.admin-nav, .wb-roster, [aria-haspopup]') && !b.matches('details > summary'))
          (b as HTMLElement).click?.();
    });
    await page.waitForTimeout(700);
  };
  const seen = new Map<string, Set<string>>();
  const scan = async (at: string, where: string) => {
    const out = (await page.evaluate(ADMIN_AUDIT_RULES, {})) as AuditOut;
    for (const [rule, found] of Object.entries(out) as Array<[keyof AuditOut, string[]]>)
      for (const x of found) {
        const key = `${rule}: ${where}: ${x}`;
        if (!seen.has(key)) seen.set(key, new Set());
        seen.get(key)!.add(at);
      }
  };

  const PAGES = [
    'overview',
    'cast',
    'memes',
    'cocreation',
    'invites',
    'points',
    'broadcast',
    'conversations',
    'feedback',
    'costs',
    'models',
    'system',
    'members',
    'account',
  ];
  for (const size of ['1280x800', '1440x900']) {
    const [w, h] = size.split('x').map(Number);
    await page.setViewportSize({ width: w!, height: h! });
    for (const p of PAGES) {
      await go(p);
      await scan(size, p);
      if (shots && size === '1280x800') await page.screenshot({ path: `${shots}/${p}.png`, fullPage: true });
      await openFolds();
      await scan(size, `${p} (open)`);
    }
    for (const id of ['jojo', lqy]) {
      await go(`characters/${id}`, '.wb-tab');
      const tabNames = (await page.$$eval('.wb-tab', (n: Element[]) =>
        n.map((x) => (x.querySelector('span') ?? x).textContent!.trim()),
      )) as string[];
      for (const t of tabNames) {
        await page.locator(`button.wb-tab:has-text("${t}")`).first().click();
        await page.waitForTimeout(600);
        const who = id === 'jojo' ? 'jojo' : '青野';
        await scan(size, `${who} ${t}`);
        await openFolds();
        await scan(size, `${who} ${t} (open)`);
      }
    }
  }
  for (const [key, sizes] of seen) problems.push(`${[...sizes].join(',')} ${key}`);

  // ---------------- T. a growing box, typed into ----------------
  await page.setViewportSize({ width: 1280, height: 800 });
  await go('characters/jojo', '.wb-tab');
  let probed = false;
  for (const t of ['性格', '经历', '其余设定', '欢迎内容']) {
    await page.locator(`button.wb-tab:has-text("${t}")`).first().click();
    await page.waitForTimeout(600);
    const box = page.locator('textarea.gb[data-grow="para"]:visible').first();
    if (!(await box.count())) continue;
    probed = true;
    const before = await page.evaluate(() => document.scrollingElement!.scrollTop);
    const measure = () =>
      box.evaluate((n: HTMLTextAreaElement) => {
        const cs = getComputedStyle(n);
        const line = parseFloat(cs.lineHeight);
        const pad =
          parseFloat(cs.paddingTop) +
          parseFloat(cs.paddingBottom) +
          parseFloat(cs.borderTopWidth) +
          parseFloat(cs.borderBottomWidth);
        return {
          lines: (n.offsetHeight - pad) / line,
          scrolls: n.scrollHeight > n.clientHeight + 1,
        };
      });
    await box.fill('一\n二\n三\n四\n五\n六');
    await page.waitForTimeout(200);
    const six = await measure();
    check(
      six.lines >= 5.6 && !six.scrolls,
      `T: a ${t} box with 6 lines shows ${six.lines.toFixed(1)} lines (scrolls: ${six.scrolls})`,
    );
    await box.fill(Array.from({ length: 30 }, (_, i) => `第${i + 1}行`).join('\n'));
    await page.waitForTimeout(200);
    const thirty = await measure();
    check(
      Math.abs(thirty.lines - 10) < 0.6 && thirty.scrolls,
      `T: a ${t} box with 30 lines shows ${thirty.lines.toFixed(1)} lines (scrolls: ${thirty.scrolls})`,
    );
    const after = await page.evaluate(() => document.scrollingElement!.scrollTop);
    check(Math.abs(after - before) < 400, `T: typing 30 lines moved the page by ${after - before} px`);
    break;
  }
  check(probed, 'T: no growing paragraph box found on jojo 性格 / 经历 / 其余设定 / 欢迎内容');
  if (errors.length) problems.push(...errors);
} catch (error) {
  failure = error;
} finally {
  for (const p of problems.slice(0, 300)) console.log(' -', p);
  await f.close?.();
}
if (failure) throw failure;
if (problems.length) {
  console.error(`${problems.length} problem(s)`);
  process.exit(1);
}
console.log(
  'admin audit: one primary, placeholders, no sideways scroll, switches first, growing boxes, no drawers: ok',
);
process.exit(0);

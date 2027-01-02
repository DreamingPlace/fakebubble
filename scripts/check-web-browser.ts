import './player-build-guard.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { localRuntime, initProviderInstance } from '../apps/server/platform/web-local-config.ts';
import { WebProviderOffline } from '../apps/server/generation/web-provider-offline.ts';
import { WebProviderRunner } from '../apps/server/generation/web-provider-runner.ts';
import { WebProviderServer } from '../apps/server/generation/web-provider-server.ts';
import { DeepSeekTextGenerator } from '../apps/server/generation/deepseek.ts';
import { readWebV7Request } from '../apps/server/generation/web-v7-request.ts';
import { syntheticTone } from '../apps/server/platform/web-local-fake.ts';
import { SYNTHETIC_TRIAL_FOOTER } from '../apps/server/conversation/web-vertical-publisher.ts';
import { WEB_PROVIDER_WELCOME } from '../config/web-v1.ts';
import { infoCopy } from '../apps/player-web/src/features/account/my-info.ts';
import { cocreationCopy } from '../apps/player-web/src/features/cocreation/cocreation-sheet.ts';
import { errorText } from '../apps/player-web/src/features/prototype/provider-binding.ts';
import { WebProviderBudget } from '../apps/server/budget/web-provider-budget.ts';
import { finished } from './console-quiet.ts';
import { migrateProvider, openProviderStore } from './web-provider.ts';
import { syntheticSelection } from '../tests/web/fixtures/provider-selection.ts';
import { acceptedAuditEnvelope, draftEnvelope, plainEnvelope, writerCheckEnvelope } from '../tests/text-fixtures.ts';
import { setPlayerModel } from '../apps/server/admission/web-points.ts';
import { writeGroupSettings } from '../apps/server/groups/web-group-settings.ts';

/**
 * the signed-out page, signup and login in a REAL browser (Chromium): JavaScript runs, cookies are set and sent by the
 * browser, and nothing is replayed. The server is the provider-local listener over HTTPS with offline providers and a captured
 * mailbox; the player is the build in apps/player-web/dist (run `pnpm web:player:build` first).
 *
 * usage: node scripts/check-web-browser.ts [screenshot-dir]
 * CHECK_BROWSER_ENGINE=webkit runs the account and group steps in WebKit (the engine for iOS) and stops there: the steps after them
 * drag with real touches, which Playwright can only make in Chromium. The default is every step in Chromium.
 * Playwright is not a dependency of the repository: it is resolved from PLAYWRIGHT_MODULE, the working tree, or the usual global
 * tool directories, and the script exits with a clear message when no Chromium is available.
 */
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });

type Cookie = { name: string; value: string; httpOnly: boolean; secure: boolean; expires: number };

// Playwright is not a repository dependency, so it has no types here.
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

/**
 * waits until the page is AT REST - the cards and the avatar row have not moved for `quiet` ms - instead of sleeping for a
 * time that a slow machine overruns. It looks at where things are (to 0.5 px), so a turn still in flight keeps it waiting, and it
 * fails with a clear message when nothing settles within `limit` ms.
 */
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
const settle = (page: any, quiet = 300, limit = 15_000): Promise<void> =>
  page.evaluate(
    ({ quiet, limit }: { quiet: number; limit: number }) =>
      new Promise<void>((resolve, reject) => {
        const started = performance.now();
        let last = '';
        let since = started;
        const look = () =>
          [...document.querySelectorAll('.card-slot, .avatar-choice')]
            .map((el) => {
              const r = el.getBoundingClientRect();
              return `${Math.round(r.x * 2)},${Math.round(r.y * 2)},${Math.round(r.width * 2)},${el.className}`;
            })
            .join('|');
        const tick = () => {
          const now = performance.now();
          const seen = look();
          if (seen !== last) {
            last = seen;
            since = now;
          }
          if (now - since >= quiet) return resolve();
          if (now - started > limit) return reject(new Error('the page did not come to rest'));
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    { quiet, limit },
  );

/**
 * the lowest contrast of each text against the pixels really painted behind it (a gradient has no one background colour): the texts are
 * made invisible, the page is photographed, and each one's colour (with the opacity it is shown at) is compared with every pixel that
 * was behind its letters.
 */
const lowestContrast = async (page: any, selectors: string[]): Promise<Record<string, number>> => {
  const texts = await page.evaluate(
    (list: string[]) =>
      list.map((selector) => {
        const el = [...document.querySelectorAll<HTMLElement>(selector)].find((node) => node.checkVisibility())!;
        let opacity = 1;
        for (let n: Element | null = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
        const colour = (getComputedStyle(el).color.match(/[\d.]+/g) ?? []).map(Number);
        const letters = document.createRange();
        letters.selectNodeContents(el);
        const { x, y, width, height } = letters.getBoundingClientRect();
        return { selector, colour, alpha: opacity * (colour[3] ?? 1), box: [x, y, width, height].map(Math.round) };
      }),
    selectors,
  );
  const show = (visible: boolean) =>
    page.evaluate(
      ({ list, visible }: { list: string[]; visible: boolean }) => {
        for (const el of document.querySelectorAll<HTMLElement>(list.join()))
          for (const [name, value] of [
            ['transition', 'none'],
            ['color', 'transparent'],
          ] as const)
            if (visible) el.style.removeProperty(name);
            else el.style.setProperty(name, value);
      },
      { list: selectors, visible },
    );
  await show(false);
  const picture = await page.screenshot({ scale: 'css' });
  await show(true);
  return page.evaluate(
    async ({
      png,
      texts,
    }: {
      png: string;
      texts: { selector: string; colour: number[]; alpha: number; box: number[] }[];
    }) => {
      const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
      const paint = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
      paint.drawImage(bitmap, 0, 0);
      const light = (rgb: number[]) => {
        const [r, g, b] = rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      return Object.fromEntries(
        texts.map(({ selector, colour, alpha, box }) => {
          const { data } = paint.getImageData(box[0]!, box[1]!, box[2]!, box[3]!);
          let lowest = 21;
          for (let i = 0; i < data.length; i += 4) {
            const under = [data[i]!, data[i + 1]!, data[i + 2]!];
            const [a, b] = [light(under), light(under.map((v, k) => colour[k]! * alpha + v * (1 - alpha)))];
            lowest = Math.min(lowest, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
          }
          return [selector, Number(lowest.toFixed(2))];
        }),
      );
    },
    { png: picture.toString('base64'), texts },
  );
};

const PASSWORD = 'correct horse battery';
const EMAIL = 'browser.player@example.com';
const { parent } = localRuntime();
mkdirSync(parent, { recursive: true, mode: 0o700 });
const root = join(parent, `provider-browser-${randomUUID().slice(0, 12)}`);
initProviderInstance(root);
migrateProvider(root, syntheticSelection());
const { config, store } = openProviderStore(root);
const clock = { now: () => Date.now() };
const budgetPath = join(root, 'browser-budget.sqlite');
WebProviderBudget.initialize(
  budgetPath,
  ['deepseek', 'fish'].map((provider) => ({
    source: 'synthetic',
    provider: provider as 'deepseek' | 'fish',
    digest: 'a'.repeat(64),
    spentMicros: 0,
    heldMicros: 0,
  })),
);
const shared = new WebProviderBudget(budgetPath, clock);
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
  if (characterId !== 'chen-jimi')
    ledger.registerWelcome({
      characterId,
      voiceVersion,
      body: WEB_PROVIDER_WELCOME[characterId].text,
      wav: syntheticTone(),
    });
}
const running = () =>
  store.get<{ id: string }>("SELECT id FROM web_operations WHERE status='text_running' ORDER BY admission_seq LIMIT 1")!
    .id;
let heldReply: { asked: boolean; released: Promise<void> } | undefined;
/** Keeps the next reply's model request in flight until `release`: offline it is over sooner than the page looks at the turn again. */
const holdReply = () => {
  let letGo = () => {};
  const held = { asked: false, released: new Promise<void>((resolve) => (letGo = resolve)) };
  heldReply = held;
  return {
    /** The model has been asked: the turn is replying, and stays so until `release`. */
    inFlight: () => held.asked,
    release: () => {
      heldReply = undefined;
      letGo();
    },
  };
};
const text = new DeepSeekTextGenerator({
  apiKey: 'offline-only',
  fetch: async (_url, init) => {
    const { request } = readWebV7Request(store, running());
    if (heldReply) {
      heldReply.asked = true;
      await heldReply.released;
    }
    const tool = JSON.parse(String(init?.body)).tools?.[0].function;
    // A group reply: two plain lines, then the forced check that keeps them.
    if (!tool) return Response.json(plainEnvelope('好呀，我也想去\n那就说定了'));
    if (tool.name === 'submit_reply_check') return Response.json(writerCheckEnvelope(tool.parameters.properties));
    return Response.json(
      tool.name === 'submit_dialogue_draft' ? draftEnvelope(request) : acceptedAuditEnvelope(request),
    );
  },
});
const runner = new WebProviderRunner(
  store,
  clock,
  text,
  // Long enough for a clip to be seen playing.
  async (request) => ({ audio: syntheticTone(1500), receipt: { id: 'fake' }, usageUnits: request.billedTextBytes }),
  shared,
);
const mails: { to: string; kind: string; code: string | null }[] = [];
const app = new WebProviderServer(store, config, clock, runner, undefined, undefined, {
  signupEnabled: true,
  mailer: {
    send: async (message: { to: string; kind: string; code: string | null }) => void mails.push(message),
    waitUntil: (task: Promise<void>) => void task,
  },
  dailyCap: 50,
});
await app.listen();

const { chromium, webkit } = loadPlaywright();
const inWebkit = process.env.CHECK_BROWSER_ENGINE === 'webkit';
const browser = inWebkit
  ? await webkit.launch()
  : await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {});
console.log(`engine: ${inWebkit ? 'webkit' : 'chromium'}`);
// a first visit lands on a RANDOM character; this script's steps start from the first card, so every context
// it opens fixes Math.random to 0 (the first character).
const openContext = browser.newContext.bind(browser);
browser.newContext = async (...args: Parameters<typeof openContext>) => {
  const made = await openContext(...args);
  await made.addInitScript(() => {
    Math.random = () => 0;
  });
  return made;
};
const origin = new URL(config.origin).origin;

/** Every request for groups this page makes from now on. */
const groupRequests = (view: any) => {
  const asked: string[] = [];
  view.on('request', (request: { url(): string; method(): string }) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/web/provider/groups')) asked.push(`${request.method()} ${pathname}`);
  });
  return asked;
};

/**
 * the group screens, on the page of a registered player: absent while GROUP_CHAT is off or says testers and this player is none;
 * then made, renamed, changed and deleted with real taps against the real routes. It leaves GROUP_CHAT off again.
 */
async function checkGroups(view: any) {
  const open = (groupChat?: 'testers' | 'all') => Object.assign(store, { groupChat });
  // Group chat needs registered players, who exist only with the free tier on; the rest of this script runs without it.
  const { publicFreeTier } = store;
  Object.assign(store, { publicFreeTier: true });
  const asked = groupRequests(view);
  const load = async () => {
    asked.length = 0;
    await view.goto(`${origin}/?mode=provider`);
    await view.waitForLoadState('networkidle');
    await finished(view);
  };
  const picture = async (name: string) => {
    if (shots) await view.screenshot({ path: join(shots, `${name}.png`) });
  };
  const tab = (name: string) => view.getByRole('tab', { name, exact: true });
  const choose = (name: string) => view.locator('.group-choice', { hasText: name }).click();
  const front = view.locator('.group-card.is-active:not(.is-leaving)');
  const menu = async (item: string) => {
    await front.locator('.group-more').click();
    await view.getByRole('menuitem', { name: item }).click();
  };
  let worn = '';
  const wear = async (colorScheme: 'light' | 'dark') => {
    worn = colorScheme;
    await view.emulateMedia({ colorScheme });
    // The theme's cross-fade: theme.ts puts this class on with the new theme and takes it off when the time for the fade is up.
    await view.locator(`html[data-theme="${colorScheme}"]:not(.theme-fade)`).waitFor({ state: 'attached' });
    await finished(view);
  };
  // Every text reads at 4.5:1 or more, by day and by night; the disabled ones and the decorations are not text to read.
  const read = async (selectors: string[]) => {
    await finished(view);
    for (const [selector, ratio] of Object.entries(await lowestContrast(view, selectors)))
      assert.ok(ratio >= 4.5, `${worn} ${selector}: ${ratio}:1`);
  };

  for (const flag of [undefined, 'testers'] as const) {
    open(flag);
    await load();
    assert.equal(await view.locator('.side-switch, .group-side, .group-card, .group-backdrop').count(), 0);
    assert.equal(await view.locator('.page-shell').getAttribute('data-side'), null, `no group screens for ${flag}`);
    // Not at the start, and not while the private side is used either.
    await view.locator('.avatar-choice[aria-label^="选择"]').first().click();
    await view.mouse.click(210, 380);
    await view.waitForSelector('.page-shell[data-phase="chat"]');
    await view.waitForLoadState('networkidle');
    assert.deepEqual(asked, [], `the page asks for no group for ${flag}`);
  }
  store.run(
    `INSERT INTO web_admin_members(id,role,label,email,password_hash,created_at,permissions_json)
    VALUES ('tester','admin','tester',?,'x',0,'[]')`,
    EMAIL,
  );
  await load();
  assert.deepEqual(asked, ['GET /api/web/provider/groups'], 'a tester’s page asks for the list, once');
  assert.equal(await view.locator('.side-switch').count(), 1);
  store.run("DELETE FROM web_admin_members WHERE id='tester'");
  open('all');

  // The pill: 私聊 left and on. The empty card has 新建群聊 in its exact centre.
  assert.deepEqual(await view.getByRole('tab').allInnerTexts(), ['私聊', '群聊']);
  assert.equal(await tab('私聊').getAttribute('aria-selected'), 'true');
  await tab('群聊').click();
  await finished(view);
  assert.equal(await view.locator('.card-slot.is-active').isVisible(), false, 'the private cards are gone');
  const card = await front.boundingBox();
  const word = await front.locator('.group-new-word').evaluate((el: Element) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const box = range.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  assert.ok(Math.abs(word.x - card.x - card.width / 2) < 1.5, '新建群聊 is centred sideways');
  assert.ok(Math.abs(word.y - card.y - card.height / 2) < 1.5, 'and up and down');
  await picture('group-empty-420');

  // Sliding the pill changes the side both ways.
  const pill = await view.locator('.side-switch').boundingBox();
  const slide = async (from: number, to: number) => {
    await view.mouse.move(pill.x + pill.width * from, pill.y + 22);
    await view.mouse.down();
    await view.mouse.move(pill.x + pill.width * to, pill.y + 22, { steps: 6 });
    await view.mouse.up();
    await finished(view);
  };
  await slide(0.75, 0.2);
  assert.equal(await tab('私聊').getAttribute('aria-selected'), 'true', 'a slide to the left opens 私聊');
  assert.equal(await view.locator('.card-slot.is-active').isVisible(), true);
  await slide(0.25, 0.8);
  assert.equal(await tab('群聊').getAttribute('aria-selected'), 'true', 'a slide to the right opens 群聊');

  // Making one: 开始群聊 appears with the second member; the group has the default name.
  await front.click();
  await view.locator('.group-pick').waitFor();
  await choose('瓜瓜');
  assert.equal(await view.getByRole('button', { name: '开始群聊' }).isVisible(), false);
  await choose('JOJO');
  await view.getByRole('button', { name: '开始群聊' }).click();
  await view.locator('.group-pick').waitFor({ state: 'detached' });
  // The new group's chat opens at once; its back button leads to the card.
  await view.locator('.group-chat .back-button').click();
  await view.locator('.group-page').waitFor({ state: 'detached' });
  await finished(view);
  assert.equal(await front.locator('.group-name').innerText(), '新建群聊');
  assert.equal(await view.evaluate(() => document.activeElement!.getAttribute('aria-label')), '打开新建群聊');
  assert.equal(await front.locator('.group-names').innerText(), '瓜瓜、JOJO');

  await menu('重命名');
  await view.getByRole('textbox', { name: '重命名' }).fill('海边小分队');
  await view.getByRole('button', { name: '保存' }).click();
  await front.locator('.group-name', { hasText: '海边小分队' }).waitFor();
  await view.locator('.reset-dim').waitFor({ state: 'detached' });
  assert.match(
    await view.evaluate(() => document.activeElement!.className),
    /group-more/,
    'the focus is back on the menu’s button',
  );
  assert.equal(
    await view.locator('.page-shell').evaluate((el: Element) => el.scrollWidth - el.clientWidth),
    0,
    'the cards beside the front one never make the page wider',
  );

  // 群聊: the card opens the group's chat. Two members answer every turn here, so the steps are the same each run.
  writeGroupSettings(store, clock.now(), 'browser-check', {
    priceMultiplier: 2,
    maxSpeakers: 2,
    speakerWeights: [0, 100],
  });
  const chat = view.locator('.group-chat .group-chat-card');
  const field = chat.locator('textarea');
  const title = chat.locator('.chat-head strong');
  const replies = chat.locator('.message-row.incoming');
  const mine = chat.locator('.message-row.outgoing');
  const openChat = async () => {
    await front.locator('.group-open').click();
    await chat.waitFor();
    await finished(view);
  };
  const closeChat = async () => {
    await chat.locator('.back-button').click();
    await view.locator('.group-page').waitFor({ state: 'detached' });
  };
  /** Watches every clip the page starts; `refuse` blocks the next one as a browser blocks autoplay. */
  const listen = () =>
    view.evaluate(() => {
      const clips = { all: [] as HTMLMediaElement[], most: 0, refuse: 0 };
      Object.assign(window, { clips });
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        if (clips.refuse > 0) {
          clips.refuse -= 1;
          return Promise.reject(new DOMException('blocked', 'NotAllowedError'));
        }
        clips.most = Math.max(clips.most, 1 + clips.all.filter((other) => !other.paused).length);
        clips.all.push(this);
        return play.call(this);
      };
    });
  /** How many clips were started, how many sound now, and the most that ever sounded at once. */
  const clips = (): Promise<{ started: number; now: number; most: number }> =>
    view.evaluate(() => {
      const { all, most } = (window as unknown as { clips: { all: HTMLMediaElement[]; most: number } }).clips;
      return { started: all.length, now: all.filter((clip) => !clip.paused).length, most };
    });
  /** Every bubble of the turn is on the page and the title is the group's name again. */
  const answered = async (count: number) => {
    await replies.nth(count - 1).waitFor({ timeout: 30_000 });
    await title.filter({ hasText: '海边小分队' }).waitFor({ timeout: 30_000 });
  };
  /** `count` clips were started and all of them are over. */
  const played = (count: number) =>
    view.waitForFunction(
      (expected: number) => {
        const { all } = (window as unknown as { clips: { all: HTMLMediaElement[] } }).clips;
        return all.length === expected && all.every((clip) => clip.paused);
      },
      count,
      { timeout: 30_000 },
    );

  await openChat();
  await listen();
  assert.equal(await title.innerText(), '海边小分队');
  assert.equal(await chat.locator('.group-opening .group-avatar').count(), 2, 'before the first message: who is here');
  assert.equal(await chat.locator('.send-button').isDisabled(), true);
  await picture('group-chat-started-420');
  await field.click();
  await field.pressSequentially('@');
  assert.deepEqual(await chat.locator('.mention-name').allInnerTexts(), ['瓜瓜', 'JOJO']);
  await view.keyboard.press('ArrowDown');
  await view.keyboard.press('Enter');
  assert.equal(await field.inputValue(), '@JOJO ', 'the arrows move, Enter writes the name');
  await field.pressSequentially('@');
  await view.keyboard.press('Escape');
  assert.equal(await chat.locator('.mention-list').count(), 0, 'Escape closes the list only');
  assert.equal(await view.locator('.group-page').count(), 1);
  await field.fill('@JOJO ');
  await chat.locator('.group-at').click();
  await finished(view);
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await read(['.group-chat .mention-row:not(:disabled) .mention-name']);
    await picture(`group-chat-mention-${colorScheme}-420`);
  }
  await finished(view);
  await chat.getByRole('option', { name: '瓜瓜' }).click();
  await field.pressSequentially('周末去看海吧');
  // The Enter that confirms a word of an input method sends nothing. WebKit fires it once the composition is over: only 229 is left.
  const composed = await field.inputValue();
  for (const key of [
    { isComposing: true, keyCode: 229 },
    { isComposing: false, keyCode: 229 },
  ])
    await field.evaluate(
      (el: HTMLElement, init: object) =>
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })),
      key,
    );
  await finished(view);
  assert.equal(await mine.count(), 0, 'Enter while composing sends nothing');
  assert.equal(await field.inputValue(), composed);
  // The emoji panel takes the place of the member list, and a pick goes in at the cursor.
  const typed = await field.inputValue();
  const emojiPanel = chat.locator('.emoji-panel');
  await chat.locator('.emoji-button').click();
  await finished(view);
  assert.equal(await emojiPanel.locator('.emoji-pick').count(), 84);
  const [inside, around] = [await emojiPanel.boundingBox(), await chat.boundingBox()];
  assert.ok(inside.x >= around.x && inside.x + inside.width <= around.x + around.width, 'the panel is inside the chat');
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await picture(`group-chat-emoji-${colorScheme}-420`);
  }
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length - 1, el.value.length - 1));
  await emojiPanel.getByRole('button', { name: '😂', exact: true }).click();
  await emojiPanel.getByRole('button', { name: '❤️', exact: true }).click();
  assert.equal(await field.inputValue(), `${typed.slice(0, -1)}😂❤️${typed.slice(-1)}`);
  await view.keyboard.press('Escape');
  assert.equal(await emojiPanel.count(), 0, 'Escape closes the panel only');
  assert.equal(await view.locator('.group-page').count(), 1);
  const reply = holdReply();
  try {
    await view.keyboard.press('Enter');
    await mine.locator('.mention').first().waitFor();
    assert.deepEqual(await mine.locator('.mention').allInnerTexts(), ['@JOJO', '@瓜瓜']);
    assert.equal(await chat.locator('.group-opening').isVisible(), false);
    // The wait lasts as long as the page keeps looking at the turn; the quiet period before a reply is about seven looks.
    for (let looks = 0; !reply.inFlight(); looks++) {
      assert.ok(looks < 100, 'the group’s turn never started');
      await view.waitForResponse((response: { url(): string }) =>
        /\/(turn|operations\/[^/]+)$/.test(new URL(response.url()).pathname),
      );
    }
    await title.filter({ hasText: '有人正在讲话中' }).waitFor();
  } finally {
    reply.release();
  }
  await replies.first().waitFor({ timeout: 30_000 });
  await chat.locator('.play-button[data-playing="true"]').first().waitFor({ timeout: 15_000 });
  await picture('group-chat-speaking-420');
  await answered(4);
  // Both mentioned members answered, the first mentioned first; one name and one picture for each run of bubbles.
  assert.deepEqual(await chat.locator('.group-speaker:visible').allInnerTexts(), ['JOJO', '瓜瓜']);
  assert.equal(await chat.locator('.message-avatar:visible').count(), 2);
  const voiced = await chat.locator('.message-row.incoming .play-button').count();
  assert.ok(voiced > 0, 'a reply has voice');
  await played(voiced);
  assert.equal((await clips()).most, 1, 'every clip once, never two at once');
  assert.equal(await field.inputValue(), '');
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await read([
      '.group-chat .chat-head strong',
      '.group-chat .group-speaker',
      '.group-chat .message-row.outgoing .text-bubble',
      '.group-chat .mention',
    ]);
    await picture(`group-chat-${colorScheme}-420`);
  }
  // The long-press menu of a reply: 引用, 赞 and 踩, and no card of a single character to share.
  const held = async (row: any) => {
    const bubble = row.locator('.voice-bubble, .incoming-text').first();
    await bubble.click({ button: 'right' });
    await view.locator('.msg-menu').waitFor();
  };
  await held(replies.first());
  assert.deepEqual(
    await view
      .locator('.msg-menu-item')
      .evaluateAll((all: Element[]) => all.map((el) => el.getAttribute('aria-label'))),
    ['引用', '赞', '踩'],
    'no card of a single character to share in a group',
  );
  await view.getByRole('menuitem', { name: '赞' }).click();
  await replies.first().locator('.rating-mark[data-rating="up"]').waitFor();
  await held(replies.first());
  await view.getByRole('menuitem', { name: '引用' }).click();
  assert.match(await chat.locator('.quote-strip').innerText(), /JOJO/);
  // Autoplay blocked: the waiting play button pulses, no toast, and one tap plays it and the rest in order.
  await view.evaluate(() => Object.assign((window as unknown as { clips: object }).clips, { refuse: 1 }));
  const before = (await clips()).started;
  await field.fill('你们几点出发');
  await chat.locator('.send-button').click();
  const pulsing = chat.locator('.play-button[data-blocked="true"]');
  await pulsing.waitFor({ timeout: 30_000 });
  assert.equal(
    await pulsing
      .locator('svg')
      .first()
      .evaluate((el: Element) => getComputedStyle(el).animationName),
    'group-blocked',
  );
  assert.equal(await view.getByText('点一下再播放语音').count(), 0);
  assert.match(await mine.last().locator('.quote-ref').innerText(), /JOJO/);
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await read(['.group-chat .quote-ref b', '.group-chat .quote-ref i']);
    await picture(`group-chat-quote-${colorScheme}-420`);
  }
  await replies.nth(7).waitFor({ timeout: 30_000 });
  await title.filter({ hasText: '海边小分队' }).waitFor({ timeout: 30_000 });
  assert.equal((await clips()).started, before, 'nothing plays past a blocked clip');
  await picture('group-chat-blocked-420');
  await pulsing.click();
  await chat.locator('.play-button[data-playing="true"]').waitFor();
  assert.equal(await chat.locator('.play-button[data-blocked="true"]').count(), 0);
  // A new message stops what is playing and drops what was waiting. This one is a single emoji: it is sent, shown as large as words
  // are, and answered.
  await chat.locator('.emoji-button').click();
  await chat.locator('.emoji-panel').getByRole('button', { name: '🥺', exact: true }).click();
  await chat.locator('.send-button').click();
  assert.equal(await chat.locator('.emoji-panel').count(), 0, 'sending closes the panel');
  await mine.last().locator('.text-bubble', { hasText: '🥺' }).waitFor();
  const letters = (row: any) => row.locator('.text-bubble').evaluate((el: Element) => getComputedStyle(el).fontSize);
  assert.equal(await letters(mine.last()), await letters(mine.first()), 'an emoji is the size of the text');
  assert.equal(await chat.locator('.play-button[data-playing="true"], [data-queued="true"]').count(), 0);
  assert.equal((await clips()).now, 0);
  await answered(12);
  assert.equal((await clips()).most, 1, 'clips never overlap');
  await picture('group-chat-later-420');
  // Leaving and coming back: everything is there, and nothing plays by itself again.
  await closeChat();
  const started = (await clips()).started;
  await openChat();
  assert.equal(await replies.count(), 12);
  assert.equal((await clips()).started, started);
  await closeChat();
  // After a reload too. The ⋯ menu offers the reply model to a player who can choose one.
  Object.assign(store, { playerModelChoice: ['deepseek', 'gemini', 'xai'] });
  // The account answer learned whether the free tier is on when the server started, before this part turned it on.
  const features = app['application'].playerAccounts!['options'].features!;
  Object.assign(features, { signupBonus: true });
  await load();
  const player = store.get<{ id: string }>(
    'SELECT principal_id id FROM web_player_logins WHERE email_norm=?',
    EMAIL,
  )!.id;
  const setBalance = (points: number) =>
    store.run('UPDATE web_points_balance SET balance=? WHERE principal_id=?', points, player);
  setBalance(50);
  await load();
  // A private reply is 10 points and 2 for its voice; a group turn is twice that.
  const headNote = view.locator('.head-note');
  assert.equal(await headNote.textContent(), '剩余 50 点 · 约可聊 4 条');
  await tab('群聊').click();
  await headNote.filter({ hasText: '剩余 50 点 · 约可聊 2 轮' }).waitFor({ state: 'attached' });
  await tab('私聊').click();
  await headNote.filter({ hasText: '剩余 50 点 · 约可聊 4 条' }).waitFor({ state: 'attached' });
  await tab('群聊').click();
  await finished(view);
  await openChat();
  await replies.nth(11).waitFor();
  await chat.locator('.chat-more').click();
  assert.deepEqual(
    (await view.getByRole('menuitem').allInnerTexts()).map((text: string) => text.split('\n')[0]),
    ['成员', '切换回复模型', '重命名', '删除群聊'],
  );
  const modelEntry = view.getByRole('menuitem', { name: '切换回复模型' });
  assert.match(await modelEntry.innerText(), /DeepSeek · 约 20 点\/轮/);
  await modelEntry.click();
  const models = view.locator('.mp-sheet');
  await models.waitFor();
  await finished(view);
  assert.equal(await models.locator('.mp-balance').innerText(), '剩余 50 点 · 约可聊 2 轮');
  assert.deepEqual(await models.locator('.mp-prices b').allInnerTexts(), [
    '约 20 点/轮',
    '语音 +4',
    '约 40 点/轮',
    '语音 +4',
    '约 50 点/轮',
    '语音 +4',
  ]);
  // 群聊推荐 is on Gemini only, and DeepSeek is still the one in use.
  const pickTag = view.locator('.mp-group-tag');
  assert.deepEqual(await pickTag.allInnerTexts(), ['群聊推荐']);
  assert.equal(await models.locator('[data-model="gemini"] .mp-group-tag').count(), 1);
  assert.equal(await models.locator('.mp-card.is-current').getAttribute('data-model'), 'deepseek');
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await read(['.mp-group-tag']);
  }
  await picture('group-model-sheet-420');
  const change = async (model: string) => {
    await models.locator(`[data-model="${model}"]`).click();
    await models.getByRole('button', { name: '换', exact: true }).click();
    await models.waitFor({ state: 'detached' });
  };
  await change('gemini');
  // The ⋯ menu names only the chosen model, so the label is there once the player has chosen Gemini.
  await chat.locator('.chat-more').click();
  assert.match(await modelEntry.innerText(), /Gemini 3\.8 Flash · 约 40 点\/轮\s*群聊推荐/);
  await finished(view);
  await picture('group-model-menu-420');
  // On the narrowest phone the name wraps, and 当前 beside it stays whole, on one line inside its pill.
  await modelEntry.click();
  await models.waitFor();
  await view.setViewportSize({ width: 320, height: 640 });
  await finished(view);
  const current = await models.locator('[data-model="gemini"] .mp-tag').evaluate((el: Element) => {
    const text = document.createRange();
    text.selectNodeContents(el);
    const [pill, word] = [el.getBoundingClientRect(), text.getBoundingClientRect()];
    return { lines: text.getClientRects().length, spare: [pill.width - word.width, pill.height - word.height] };
  });
  assert.equal(current.lines, 1, '当前 is on one line');
  assert.ok(Math.min(...current.spare) >= 0, `当前 fits its pill: ${current.spare}`);
  await picture('group-model-sheet-320');
  await view.setViewportSize({ width: 420, height: 860 });
  await finished(view);
  await view.keyboard.press('Escape');
  await models.waitFor({ state: 'detached' });
  await closeChat();
  // The same choice in a private chat has no label, in the menu or in the sheet.
  await tab('私聊').click();
  await finished(view);
  await view.locator('.avatar-choice[aria-label^="选择"]').first().click();
  await view.mouse.click(210, 380);
  await view.waitForSelector('.page-shell[data-phase="chat"]');
  await finished(view);
  const privateChat = view.locator('.card-slot.is-chat');
  await privateChat.locator('.chat-more').click();
  assert.match(await modelEntry.innerText(), /Gemini 3\.8 Flash · 约 20 点\/条$/);
  assert.equal(await pickTag.count(), 0);
  await modelEntry.click();
  await models.waitFor();
  await finished(view);
  assert.equal(await models.locator('[data-model="gemini"]').count(), 1);
  assert.equal(await pickTag.count(), 0);
  await picture('private-model-sheet-420');
  await change('deepseek');
  await privateChat.locator('.back-button').click();
  await tab('群聊').click();
  await finished(view);
  await openChat();
  await replies.nth(11).waitFor();

  // An invited player on points, with enough for a private reply and not for a group turn: the page says the points are short, and the
  // bubble stays the player's own, on the right where it was, with their picture, and the draft in the field.
  store.run(
    `INSERT INTO web_entitlements(id,principal_id,source,kind,daily_amount,total_cap,starts_at,created_at)
    VALUES ('browser-invited',?,'admin','daily_refill',1,1000,?,?)`,
    player,
    clock.now(),
    clock.now(),
  );
  const pointsShort = () => view.locator('.toast.visible', { hasText: errorText.POINTS_INSUFFICIENT }).waitFor();
  const earn = view.locator('.site-head').getByRole('button', { name: infoCopy.earn });
  const sentEdge = await mine.last().locator('.text-bubble').boundingBox();
  const right = (box: { x: number; width: number }) => box.x + box.width;
  /** A bubble that was not sent ends where a sent one (`sent`) ends, beside the player's picture, and its note is under it. */
  const keptOnTheRight = (kept: Awaited<ReturnType<typeof placeOf>>, sent: typeof sentEdge) => {
    assert.ok(Math.abs(right(kept.bubble) - right(sent)) < 1, 'the unsent bubble ends where the sent ones end');
    assert.ok(kept.note.y >= kept.bubble.y + kept.bubble.height, 'what became of it is under it');
    assert.ok(Math.abs(right(kept.note) - right(kept.row)) < 1, 'and on the right');
  };
  const placeOf = async (row: typeof chat) => ({
    row: await row.boundingBox(),
    bubble: await row.locator('.text-bubble').boundingBox(),
    note: await row.locator('.message-send-state').boundingBox(),
  });
  setBalance(15);
  await field.fill('再约一次');
  await field.press('Enter');
  const unsent = chat.locator('.message-row.outgoing.not-sent');
  await unsent.locator('.message-send-state').waitFor();
  await pointsShort();
  assert.equal(await unsent.locator('.message-send-state').innerText(), '未发送 · 草稿已保留');
  assert.equal(await field.inputValue(), '再约一次');
  await finished(view);
  await picture('group-chat-no-points-420');
  keptOnTheRight(await placeOf(unsent), sentEdge);
  // Points again: the same draft is sent, the bubble that was not leaves the chat, and the two members answer.
  setBalance(100);
  const earlier = await replies.count();
  await field.press('Enter');
  await unsent.waitFor({ state: 'detached' });
  assert.equal(await mine.filter({ hasText: '再约一次' }).count(), 1);
  await answered(earlier + 4);
  await finished(view);
  await closeChat();
  setBalance(15);
  await load();
  assert.equal(await earn.count(), 0, 'a private reply is still paid for');
  await tab('群聊').click();
  await headNote.filter({ hasText: '约可聊 0 轮' }).waitFor({ state: 'attached' });
  await earn.waitFor();
  await finished(view);
  await picture('group-no-points-420');

  // The same in a private chat, where not even one reply is paid for any more once the bubble is on its way.
  await tab('私聊').click();
  await finished(view);
  await view.locator('.avatar-choice[aria-label^="选择"]').first().click();
  await view.mouse.click(210, 380);
  await view.waitForSelector('.page-shell[data-phase="chat"]');
  await finished(view);
  const own = view.locator('.card-slot.is-active');
  const words = own.locator('.composer textarea');
  await words.fill('在吗');
  setPlayerModel(store, clock.now(), player, 'gemini');
  await words.press('Enter');
  const left = own.locator('.message-row.not-sent');
  await left.waitFor();
  await pointsShort();
  assert.equal(await words.inputValue(), '在吗');
  await finished(view);
  await picture('private-chat-no-points-420');
  const leftPlace = await placeOf(left);
  setBalance(100);
  // The reply takes a while, as a real one does: the page looks at the turn every 600 ms.
  const answer = holdReply();
  try {
    await words.press('Enter');
    await left.waitFor({ state: 'detached' });
    const resent = own.locator('.message-row.outgoing', { hasText: '在吗' });
    assert.equal(await resent.count(), 1);
    await finished(view);
    keptOnTheRight(leftPlace, await resent.locator('.text-bubble').boundingBox());
    await own.locator('.chat-head strong', { hasText: '正在讲话中' }).waitFor();
  } finally {
    answer.release();
  }
  await own.locator('.message-row.incoming[data-message-id]').last().waitFor({ timeout: 60_000 });
  setBalance(5);
  await load();
  assert.equal(await headNote.textContent(), '剩余 5 点 · 约可聊 0 条');
  await picture('private-no-points-420');
  await earn.click();
  await view.locator('.earn-sheet').waitFor();
  await view.keyboard.press('Escape');
  await view.locator('.earn-sheet').waitFor({ state: 'detached' });
  await tab('群聊').click();
  await finished(view);
  Object.assign(store, { playerModelChoice: undefined });
  Object.assign(features, { signupBonus: false });

  // On a computer the chat is where a private one is, under the pill, which still leaves it.
  await view.setViewportSize({ width: 1440, height: 900 });
  await finished(view);
  await openChat();
  const panel = await view.locator('.group-chat .group-panel').boundingBox();
  assert.deepEqual([Math.round(panel.width), Math.round(panel.height)], [440, 756]);
  await picture('group-chat-pc');
  await tab('私聊').click();
  await view.locator('.group-page').waitFor({ state: 'detached' });
  await tab('群聊').click();
  await view.setViewportSize({ width: 420, height: 860 });
  await finished(view);

  // 成员: a third one in, one kicked out, and two is the smallest group. The line that says so is in the chat.
  await menu('成员');
  assert.equal(await view.getByRole('button', { name: '踢出瓜瓜' }).isDisabled(), true, 'two members stay two');
  await view.getByRole('button', { name: '添加成员' }).click();
  await choose('陈吉米');
  await view.locator('.group-pick-go').click();
  await view.locator('.group-pick').waitFor({ state: 'detached' });
  assert.deepEqual(await view.locator('.group-member-name').allInnerTexts(), ['瓜瓜', 'JOJO', '陈吉米']);
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await read(['.group-kick']);
  }
  await view.getByRole('button', { name: '踢出JOJO' }).click();
  await view.getByRole('alertdialog').getByRole('button', { name: '踢出' }).click();
  await view.locator('.group-member', { hasText: 'JOJO' }).waitFor({ state: 'detached' });
  assert.deepEqual(await view.locator('.group-member-name').allInnerTexts(), ['瓜瓜', '陈吉米']);
  await view.getByRole('button', { name: '返回' }).click();
  await view.locator('.group-page').waitFor({ state: 'detached' });
  await openChat();
  const line = chat.locator('.narration', { hasText: '你把JOJO踢出了群聊' });
  await line.waitFor();
  await picture('group-chat-kicked-420');
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await read(['.group-chat .narration']);
  }

  // A member that goes offline stays, grey, with its name.
  const row = store.get<{ character_id: string; version: number; position: number }>(
    "SELECT * FROM web_character_catalog WHERE character_id='chen-jimi'",
  )!;
  store.run("DELETE FROM web_character_catalog WHERE character_id='chen-jimi'");
  await load();
  await tab('群聊').click();
  await finished(view);
  assert.equal(await front.locator('.group-names').innerText(), '瓜瓜、陈吉米');
  const gone = front.locator('.group-cluster .group-avatar.is-offline');
  assert.equal(await gone.count(), 1);
  assert.equal(await gone.evaluate((el: Element) => getComputedStyle(el).filter), 'grayscale(1)');
  // One member who can answer is left: the history is there, and adding one stands where the composer was.
  await openChat();
  await line.waitFor();
  await replies.first().waitFor();
  assert.equal(await chat.locator('.composer').isVisible(), false);
  assert.equal(await chat.getByRole('button', { name: '添加成员' }).isVisible(), true);
  await picture('group-chat-too-few-420');
  for (const colorScheme of ['dark', 'light'] as const) {
    await wear(colorScheme);
    await read(['.group-chat .group-add', '.group-chat .narration']);
  }
  await closeChat();
  await menu('成员');
  await view.getByRole('listitem', { name: '陈吉米，离线' }).waitFor();

  // The rest of the texts, with an offline member among them.
  for (const colorScheme of ['light', 'dark'] as const) {
    await wear(colorScheme);
    await read(['.group-page-title', '.group-member-name', '.is-offline .group-member-name', '.group-add']);
    await picture(`group-members-${colorScheme}-420`);
    await view.getByRole('button', { name: '返回' }).click();
    await view.locator('.group-page').waitFor({ state: 'detached' });
    await read([
      '.side-tab.is-on',
      '.side-tab:not(.is-on)',
      '.is-active .group-name',
      '.is-active .group-names',
      '.is-active .group-brand',
    ]);
    await picture(`group-card-${colorScheme}-420`);
    await menu('重命名');
    await read(['.reset-title', '.reset-button.is-go', '.reset-button:not(.is-go)']);
    await view.keyboard.press('Escape');
    await view.locator('.reset-dim').waitFor({ state: 'detached' });
    await view.locator('.group-dot').last().click();
    await read(['.group-card.is-active .group-new-word']);
    await front.click();
    await read(['.group-pick-word', '.group-choice-name']);
    await choose('瓜瓜');
    await choose('JOJO');
    await read(['.group-pick-go']);
    await view.getByRole('button', { name: '返回' }).click();
    await view.locator('.group-page').waitFor({ state: 'detached' });
    await view.locator('.group-dot').first().click();
    await finished(view);
    await menu('成员');
  }

  // With reduced motion the same steps move nothing. The page looks at every frame while reduced motion is on, so a short fade is seen
  // however late this script asks, and what ended before it came on is never counted.
  await wear('light');
  await view.evaluate(() => {
    const moved = new Set<string>();
    Object.assign(window, { moved });
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const look = () => {
      if (!reduced.matches) return;
      for (const move of document.getAnimations()) {
        const target = (move.effect as KeyframeEffect | null)?.target;
        const ms = Number(move.effect?.getComputedTiming().duration);
        // The page's one rule for reduced motion leaves every transition 0.01 ms.
        if (move.playState !== 'running' || !(ms > 1)) continue;
        if (!target?.closest('.group-side, .group-page, .side-row, .main-area')) continue;
        const name = move instanceof CSSTransition ? move.transitionProperty : (move as CSSAnimation).animationName;
        moved.add(`${target.getAttribute('class')}: ${name}, ${ms} ms`);
      }
      requestAnimationFrame(look);
    };
    reduced.addEventListener('change', look);
  });
  await view.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  const still = async (what: string) =>
    assert.deepEqual(
      await view.evaluate(async () => {
        // The step just taken shows in the next frame, which has been looked at by the one after it.
        for (let frame = 0; frame < 2; frame += 1) await new Promise(requestAnimationFrame);
        const { moved } = window as unknown as { moved: Set<string> };
        const seen = [...moved];
        moved.clear();
        return seen;
      }),
      [],
      `${what} stands still when motion is reduced`,
    );
  await view.getByRole('button', { name: '返回' }).click();
  await view.locator('.group-page').waitFor({ state: 'detached' });
  await tab('私聊').click();
  await still('the pill');
  await tab('群聊').click();
  await still('the group side');
  await view.locator('.group-dot').last().click();
  await still('the row of cards');
  await front.click();
  await choose('瓜瓜');
  await still('the table');
  await view.keyboard.press('Escape');
  await view.locator('.group-page').waitFor({ state: 'detached' });
  await view.locator('.group-dot').first().click();
  await front.locator('.group-open').click();
  await chat.waitFor();
  await still('the chat');
  await chat.locator('.back-button').click();
  await view.locator('.group-page').waitFor({ state: 'detached' });
  await view.emulateMedia({ colorScheme: null, reducedMotion: null });

  store.run('INSERT INTO web_character_catalog VALUES (?,?,?)', row.character_id, row.version, row.position);
  await view.locator('.group-dot').first().click();
  await finished(view);
  await menu('删除群聊');
  await view.getByText('删除「海边小分队」？').waitFor();
  await view.getByRole('button', { name: '删除', exact: true }).click();
  await view.locator('.group-card.is-group').waitFor({ state: 'detached' });
  assert.equal(await front.locator('.group-new-word').innerText(), '新建群聊', 'only the empty card is left');
  open();
  Object.assign(store, { publicFreeTier });
}
let failure: unknown;
/** Thrown where a WebKit run ends: the clean-up is the same, and it is not a failure. */
const webkitDone = new Error('the rest of the steps need Chromium');
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 420, height: 860 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error: unknown) => errors.push(String(error)));
  const shot = async (name: string) => {
    await page.waitForTimeout(800); // let the sheet's fade-in finish
    if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
  };

  // The bare URL opens the player (the demo prototype is gone).
  const first = await page.goto(`${origin}/`);
  // the bare URL serves the player directly (no 302, no extra
  // round trip), so the address stays as it was typed; the page is the same player.
  assert.equal(new URL(page.url()).searchParams.get('mode'), null, 'the bare URL is served directly, with no redirect');
  assert.ok(first && first.status() === 200);
  await page.locator('button:visible').first().waitFor({ timeout: 15_000 });
  const cookieName = config.cookieName;
  // The first screen draws before the session exists and the session arrives in the background, so the cookie is set a moment later. Wait (up to 15 s) until the server has
  // set it, then assert it exactly as before.
  const hasGuestCookie = async () =>
    (await context.cookies()).some((cookie: Cookie) => cookie.name === cookieName && cookie.httpOnly && cookie.secure);
  for (let i = 0; i < 150 && !(await hasGuestCookie()); i++) await page.waitForTimeout(100);
  const cookies = await context.cookies();
  assert.ok(
    cookies.some((cookie: Cookie) => cookie.name === cookieName && cookie.httpOnly && cookie.secure),
    'the guest session is an httpOnly secure cookie set by the server',
  );

  // A dead cookie opens the signed-out page: the server clears it and the page offers 登录 / 注册 / 以访客继续.
  await context.clearCookies();
  await context.addCookies([
    { name: cookieName, value: 'dead-cookie-value', url: origin, httpOnly: true, secure: true, sameSite: 'Lax' },
  ]);
  await page.goto(`${origin}/?mode=provider`);
  await page.getByText('你还没有登录').waitFor({ timeout: 15_000 });
  for (const label of ['登录', '注册', '以访客继续'])
    await page.getByRole('button', { name: label, exact: true }).waitFor();
  assert.equal(
    (await context.cookies()).some(
      (cookie: Cookie) => cookie.name === cookieName && cookie.value === 'dead-cookie-value',
    ),
    false,
    'the dead cookie was cleared by the server',
  );
  await shot('signed-out');

  // 注册: the browser sends the code request, verifies, then sets a password and a nickname.
  await page.getByRole('button', { name: '注册', exact: true }).click();
  await page.getByLabel('邮箱').fill(EMAIL);
  await shot('signup-email');
  await page.getByRole('button', { name: '发送验证码' }).click();
  for (let i = 0; i < 100 && mails.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  const code = mails.at(-1)?.code;
  assert.ok(code, 'the mailbox received a code');
  await page.getByLabel('验证码（6 位数字）').fill(code);
  await page.getByRole('button', { name: '验证', exact: true }).click();
  const passwords = page.locator('input[type=password]');
  await passwords.first().waitFor({ timeout: 15_000 });
  await passwords.nth(0).fill(PASSWORD);
  await passwords.nth(1).fill(PASSWORD);
  await page.getByLabel('昵称').fill('阿泡');
  await shot('signup-password');
  await page.getByRole('button', { name: '完成注册' }).click();
  await page.getByText(/注册成功/).waitFor({ timeout: 15_000 });
  // The sheet closes itself and the page reloads as the signed-up player.
  await page.getByRole('button', { name: /阿泡/ }).first().waitFor({ timeout: 20_000 });
  await page.waitForLoadState('networkidle');
  const signedUp = (await context.cookies()).find((cookie: Cookie) => cookie.name === cookieName);
  assert.ok(signedUp && signedUp.httpOnly && signedUp.secure, 'signup left a session cookie');
  assert.ok(signedUp.expires > Date.now() / 1000 + 300 * 86_400, 'a signed-up session cookie is long-lived (400 days)');

  // 我的信息 for a registered player.
  await page.getByRole('button', { name: /阿泡/ }).first().click();
  await page.getByText('资料', { exact: true }).waitFor({ timeout: 15_000 });
  await page.getByText('注册玩家').waitFor();
  await page.getByText('b***@example.com').waitFor();
  await shot('my-info');
  assert.equal(await page.getByText(/恢复码/).count(), 0, 'no recovery-code UI anywhere');
  assert.equal(await page.getByText(/绑定邮箱/).count(), 0);
  await page.getByRole('button', { name: '退出登录' }).click();
  // Logging out ends the session: the page reloads as a fresh visitor and the signed-up cookie is gone.
  await page.getByRole('button', { name: '登录/注册' }).first().waitFor({ timeout: 15_000 });
  assert.equal(await page.getByRole('button', { name: /阿泡/ }).count(), 0, 'the nickname button is gone');
  assert.notEqual(
    (await context.cookies()).find((cookie: Cookie) => cookie.name === cookieName)?.value,
    signedUp.value,
    'logout replaced the signed-in session cookie',
  );

  // 登录 from a second browser context (another device): cookies start empty.
  const other = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 420, height: 860 } });
  const second = await other.newPage();
  second.on('pageerror', (error: unknown) => errors.push(String(error)));
  await other.addCookies([
    { name: cookieName, value: 'dead-cookie-value', url: origin, httpOnly: true, secure: true, sameSite: 'Lax' },
  ]);
  await second.goto(`${origin}/?mode=provider`);
  await second.getByRole('button', { name: '登录', exact: true }).click();
  await second.getByLabel('邮箱').fill(EMAIL);
  await second.locator('input[type=password]').first().fill(PASSWORD);
  await second.waitForTimeout(800);
  if (shots) await second.screenshot({ path: join(shots, 'login.png') });
  await second.getByRole('button', { name: '登录', exact: true }).last().click();
  await second.waitForLoadState('networkidle');
  await second.getByRole('button', { name: /阿泡/ }).first().waitFor({ timeout: 15_000 });
  const logged = (await other.cookies()).find((cookie: Cookie) => cookie.name === cookieName);
  assert.ok(logged && logged.httpOnly && logged.secure, 'login set a session cookie');
  await checkGroups(second);
  if (inWebkit) {
    assert.deepEqual(errors, [], 'no uncaught page errors');
    process.stdout.write('browser check: PASS (WebKit: account and group steps only)\n');
    throw webkitDone;
  }

  // ---- the player's pages in a phone-sized browser ------------------------------------------------------------------
  // A fresh guest on a 390x844 phone: the stack of cards, the swipe, the welcome pill, the chat's own colour (kept across a reload),
  // the guest's line in the middle, night mode (system and toggle) and the slide-up of the sheets.
  const phoneContext = async (colorScheme: 'light' | 'dark', lockGuest = false) => {
    const phone = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      colorScheme,
    });
    const view = await phone.newPage();
    view.on('pageerror', (error: unknown) => errors.push(String(error)));
    if (lockGuest)
      await view.route('**/bootstrap', async (route: any) => {
        const response = await route.fetch();
        const json = await response.json();
        if (json.access?.kind === 'guest') json.access.lockedCharacterIds = [];
        await route.fulfill({ response, json });
      });
    await view.goto(`${origin}/?mode=provider`);
    await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
    await settle(view);
    return { phone, view };
  };
  const selectedName = (view: any) => view.locator('.avatar-choice.selected').getAttribute('aria-label');
  {
    const { phone, view } = await phoneContext('light');
    // The stack: the front card is narrower than the screen and a neighbour peeks out on both sides.
    const front = await view.locator('.card-slot.is-active').boundingBox();
    assert.ok(front.width <= 300 && front.width >= 240, `the front card is ${front.width}px wide on a 390px phone`);
    assert.ok(Math.abs(front.x + front.width / 2 - 195) < 3, 'the front card is in the middle');
    for (const side of ['l', 'r']) {
      const box = await view.locator(`.card-slot[data-side="${side}"]:not(.is-hidden-slot)`).first().boundingBox();
      const shown =
        side === 'l' ? front.x - Math.max(box.x, 0) : Math.min(box.x + box.width, 390) - (front.x + front.width);
      assert.ok(shown >= 30, `the ${side} neighbour shows ${Math.round(shown)}px beside the front card`);
      assert.equal(
        await view
          .locator(`.card-slot[data-side="${side}"]:not(.is-hidden-slot)`)
          .first()
          .evaluate((el: Element) => getComputedStyle(el).visibility),
        'visible',
      );
    }
    // The welcome is a pill with a waveform and a length - and none of the welcome words is on the card.
    const face = view.locator('.card-slot.is-active .card-face');
    // the pill's waveform is drawn twice, the grey bars and the played copy over them (.pk-played), so the
    // single waveform is counted without the played copy; the played copy is asserted on its own.
    assert.equal(await face.locator('.face-voice .face-wave:not(.pk-played)').count(), 1);
    assert.equal(await face.locator('.face-voice .face-wave.pk-played').count(), 1);
    assert.match(await face.locator('.face-dur').innerText(), /^\d:\d\d$/);
    const faceText: string = await face.evaluate((el: HTMLElement) => el.textContent ?? '');
    for (const entry of Object.values(WEB_PROVIDER_WELCOME) as { text: string }[])
      assert.equal(faceText.includes(entry.text), false, 'no welcome transcript on the card');
    // Swipe: a sideways drag turns to the next card; the card in front changes.
    const before = await selectedName(view);
    await view.mouse.move(195, 420);
    await view.mouse.down();
    for (let step = 1; step <= 8; step++) await view.mouse.move(195 - step * 20, 420, { steps: 2 });
    await view.mouse.up();
    await settle(view);
    assert.notEqual(await selectedName(view), before, 'a swipe turns to another card');
    // Back to a character, then open its chat: the top bar fades and lifts (it is not removed), the chat fills the screen.
    await view.locator('.avatar-choice[aria-label^="选择"]').first().click();
    await settle(view);
    await view.mouse.click(195, 380);
    await view.waitForSelector('.page-shell[data-phase="chat"]');
    await settle(view);
    const bar = await view.locator('.site-head').evaluate((el: Element) => {
      const style = getComputedStyle(el);
      return {
        display: style.display,
        opacity: style.opacity,
        visibility: style.visibility,
        transform: style.transform,
      };
    });
    assert.notEqual(bar.display, 'none', 'the top bar is animated away, not removed');
    assert.equal(bar.opacity, '0');
    assert.equal(bar.visibility, 'hidden');
    const chat = await view.locator('.card-slot.is-chat').boundingBox();
    assert.ok(chat.width >= 388 && chat.height >= 840, `the chat fills the phone (${chat.width}x${chat.height})`);
    // The header is centred: the name sits in the middle of the card.
    const name = await view.locator('.card-slot.is-chat .chat-head strong').boundingBox();
    assert.ok(Math.abs(name.x + name.width / 2 - 195) < 4, 'the chat title is centred');
    // 外观: a preset, then a custom colour - applied at once, and still there after a reload.
    await view
      .locator('.chat-guide')
      .click({ timeout: 5000 })
      .catch(() => {});
    await view.locator('.card-slot.is-chat .chat-more').click();
    await view.getByRole('menuitem', { name: '外观' }).click();
    const sheetMotion = await view
      .locator('.look-sheet .mp-panel')
      .evaluate((el: Element) => getComputedStyle(el).animationName);
    assert.equal(sheetMotion, 'bb-up', 'the 外观 sheet slides up');
    const shellColour = () =>
      view.locator('.card-slot.is-chat .card-shell').evaluate((el: Element) => getComputedStyle(el).backgroundColor);
    await view.getByRole('radiogroup', { name: '背景' }).getByRole('radio', { name: '薄荷' }).click();
    await view.waitForTimeout(500);
    assert.equal(await shellColour(), 'rgb(221, 244, 234)', 'the preset is the chat background');
    await view.locator('.look-color').evaluate((el: HTMLInputElement) => {
      el.value = '#7fd6c2';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await view.waitForTimeout(500);
    assert.equal(await shellColour(), 'rgb(127, 214, 194)', 'a custom colour is the chat background');
    await view.getByRole('radiogroup', { name: '头像框' }).getByRole('radio', { name: '葡萄' }).click();
    await view.locator('.look-sheet .acct-close').click();
    await view.reload();
    await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
    await settle(view);
    await view.locator('.avatar-choice[aria-label^="选择"]').first().click();
    await settle(view);
    await view.mouse.click(195, 380);
    await view.waitForSelector('.page-shell[data-phase="chat"]');
    await settle(view);
    assert.equal(await shellColour(), 'rgb(127, 214, 194)', 'the colour is remembered for that character');
    assert.equal(
      await view.evaluate(() =>
        getComputedStyle(document.querySelector('.page-shell') as Element)
          .getPropertyValue('--own-a')
          .trim(),
      ),
      '#7C4DEB',
      'the player’s own avatar frame is remembered',
    );
    if (shots) await view.screenshot({ path: join(shots, 'chat-custom-390.png') });
    await phone.close();
  }
  {
    // The guest's line: in the middle of the chat area, below the header and above the input.
    const { phone, view } = await phoneContext('light', true);
    await view.locator('.avatar-choice[aria-label^="选择"]').first().click();
    await settle(view);
    await view.mouse.click(195, 380);
    await view.waitForSelector('.page-shell[data-phase="chat"]');
    await settle(view);
    const note = await view.locator('.card-slot.is-chat .guest-note').boundingBox();
    const head = await view.locator('.card-slot.is-chat .chat-head').boundingBox();
    const composer = await view.locator('.card-slot.is-chat .composer').boundingBox();
    assert.equal(await view.locator('.card-slot.is-chat .guest-note').innerText(), '新客人，就决定是这位小四四了吗？');
    assert.ok(note.y >= head.y + head.height - 1, 'the line is below the header');
    assert.ok(note.y + note.height <= composer.y, 'the line is not on the input');
    const middle = (head.y + head.height + composer.y) / 2;
    assert.ok(Math.abs(note.y + note.height / 2 - middle) < 40, 'the line is in the middle of the chat area');
    assert.ok(Math.abs(note.x + note.width / 2 - 195) < 4, 'and centred sideways');
    if (shots) await view.screenshot({ path: join(shots, 'guest-prompt-390.png') });
    await phone.close();
  }
  {
    // A guest sees the pill and the empty card; the card asks them to log in, and nothing is made.
    Object.assign(store, { groupChat: 'all' });
    const { phone, view } = await phoneContext('light');
    const asked = groupRequests(view);
    await view.reload();
    await view.getByRole('tab', { name: '群聊', exact: true }).click();
    await finished(view);
    await view.locator('.group-card.is-active').click();
    await view.locator('.acct-login').waitFor({ timeout: 5000 });
    assert.equal(await view.locator('.group-page').count(), 0);
    assert.deepEqual(asked, [], 'a guest has no list to ask for');
    Object.assign(store, { groupChat: undefined });
    await phone.close();
  }
  {
    // Night mode follows the system, and the toggle in 我的信息 overrides it; the account sheets slide up.
    const { phone, view } = await phoneContext('dark');
    const theme = () => view.evaluate(() => document.documentElement.getAttribute('data-theme'));
    const paper = () => view.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    assert.equal(await theme(), 'dark');
    assert.equal(await paper(), 'rgb(12, 11, 16)');
    await view.getByRole('button', { name: '我的信息' }).first().click();
    const motion = await view.locator('.mi-sheet').evaluate((el: Element) => getComputedStyle(el).animationName);
    assert.equal(motion, 'bb-sheet', '我的信息 slides up');
    await settle(view);
    if (shots) await view.screenshot({ path: join(shots, 'my-info-night-390.png') });
    await view.getByText('日间', { exact: true }).click();
    await settle(view);
    assert.equal(await theme(), 'light', 'the toggle overrides the system');
    // The paper colour fades over a transition: wait for the colour itself (the assertion below is unchanged).
    await view
      .waitForFunction(
        () => getComputedStyle(document.documentElement).backgroundColor === 'rgb(250, 248, 246)',
        null,
        {
          timeout: 10_000,
        },
      )
      .catch(() => {});
    assert.equal(await paper(), 'rgb(250, 248, 246)');
    await view.reload();
    await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
    assert.equal(await theme(), 'light', 'and the pick is remembered');
    await view.getByRole('button', { name: '登录/注册' }).first().click();
    const sheetMotionLogin = await view
      .locator('.acct-sheet')
      .evaluate((el: Element) => getComputedStyle(el).animationName);
    assert.equal(sheetMotionLogin, 'bb-sheet', 'the account sheets slide up');
    await phone.close();
  }

  // ---- the phone home is locked, the cards turn with real motion, the guest's co-creation hint ------------------------
  // A phone with a real touch (CDP touch events, not the mouse), so a drag goes through the browser's own gesture handling.
  const motionPhone = async (reduced = false, colorScheme: 'light' | 'dark' = 'light', width = 390, height = 844) => {
    const phone = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width, height },
      isMobile: true,
      hasTouch: true,
      colorScheme,
      ...(reduced ? { reducedMotion: 'reduce' } : {}),
    });
    const view = await phone.newPage();
    view.on('pageerror', (error: unknown) => errors.push(String(error)));
    await view.goto(`${origin}/?mode=provider`);
    await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
    await settle(view);
    const cdp = await phone.newCDPSession(view);
    const touch = (type: string, x: number, y: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    return { phone, view, touch };
  };
  // Marks the nearest card on the right (the one a swipe left brings to the front) and reports its centre x and opacity.
  const markNext = (view: any) =>
    view.evaluate(() => {
      document.querySelectorAll('[data-probe]').forEach((el) => el.removeAttribute('data-probe'));
      const centre = (el: Element) => {
        const r = el.getBoundingClientRect();
        return r.x + r.width / 2;
      };
      const next = [...document.querySelectorAll('.card-slot[data-side="r"]:not(.is-hidden-slot)')].sort(
        (a, b) => centre(a) - centre(b),
      )[0]!;
      next.setAttribute('data-probe', '1');
      return centre(next);
    });
  const probe = (view: any) =>
    view.evaluate(() => {
      const el = document.querySelector('[data-probe]')!;
      const r = el.getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        opacity: Number(getComputedStyle(el).opacity),
        active: el.classList.contains('is-active'),
      };
    });
  // Records the marked card's centre x and opacity on every animation frame until the turn is over: the card has become the front
  // card and has then been still for 8 frames and 250 ms (at most 8 s), so a check can tell a card that moves from one that jumps.
  // The end is that condition and never a time on the clock: the input that turns the card (a wheel, a tap, a key) reaches the page
  // some frames after the recording starts, later on a slower machine, and a recording closed before then reads a card that has not
  // moved yet. A turn that never happens is recorded for the full 8 s and fails the assertions below.
  type Frame = { t: number; x: number; opacity: number };
  const watchFrames = (view: any) =>
    view.evaluate(() => {
      const w = window as unknown as { __frames: Frame[]; __framesDone: boolean };
      w.__frames = [];
      w.__framesDone = false;
      const t0 = performance.now();
      let turned = false;
      let stillSince = t0;
      let stillFrames = 0;
      const tick = () => {
        const el = document.querySelector('[data-probe]')!;
        const r = el.getBoundingClientRect();
        const now = performance.now();
        const frame = { t: now - t0, x: r.x + r.width / 2, opacity: Number(getComputedStyle(el).opacity) };
        const prev = w.__frames.at(-1);
        let changed = !prev || Math.abs(prev.x - frame.x) > 0.05 || Math.abs(prev.opacity - frame.opacity) > 0.002;
        // The frame on which the turn is first seen starts the still time again: its transition has not advanced yet.
        if (!turned && el.classList.contains('is-active')) turned = changed = true;
        if (changed) {
          stillSince = now;
          stillFrames = 0;
        } else stillFrames++;
        w.__frames.push(frame);
        if ((turned && stillFrames >= 8 && now - stillSince >= 250) || now - t0 > 8000) w.__framesDone = true;
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  const framesOf = async (view: any): Promise<Frame[]> => {
    await view.waitForFunction(() => (window as unknown as { __framesDone: boolean }).__framesDone, null, {
      timeout: 15_000,
    });
    return view.evaluate(() => (window as unknown as { __frames: Frame[] }).__frames);
  };
  /** The card travels from `start` to rest through at least one frame in between, and its first move is not the rest position. */
  const assertTravels = (frames: Frame[], start: number, label: string) => {
    const end = frames.at(-1)!.x;
    assert.ok(Math.abs(end - 195) < 2 || Math.abs(end - start) > 20, `${label}: the card came to rest (${end})`);
    const between = frames.filter((f) => f.x < start - 0.5 && f.x > end + 0.5);
    assert.ok(
      between.length > 0,
      `${label} moves instead of jumping: ${start} -> ${end}, frames ${frames.map((f) => Math.round(f.x))}`,
    );
    const first = frames.find((f) => Math.abs(f.x - start) > 0.5)!;
    assert.ok(
      first.x > end + 0.5 && first.x < start,
      `${label}: the first frame that moves is not already at rest (${first.x})`,
    );
  };
  const swipeLeft = async (touch: any, view: any, dy: number) => {
    await touch('touchStart', 280, 400);
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', 280 - 16 * i, 400 + (dy * i) / 10);
      await view.waitForTimeout(16);
    }
    const start = (await probe(view)).x;
    await touch('touchEnd', 0, 0);
    return start;
  };
  {
    const { phone, view, touch } = await motionPhone();
    // The page does not scroll: a pure vertical drag leaves the document where it was, and nothing is taller than the screen.
    const doc = () =>
      view.evaluate(() => ({
        top: document.scrollingElement!.scrollTop,
        scrollHeight: document.scrollingElement!.scrollHeight,
        innerHeight,
        overflow: getComputedStyle(document.documentElement).overflow,
        touchAction: getComputedStyle(document.querySelector('.carousel')!).touchAction,
      }));
    const end = 195;
    const before = await doc();
    assert.equal(before.overflow, 'hidden', 'the phone home locks the document');
    assert.equal(before.touchAction, 'none', 'the browser leaves a drag on the stack to the page');
    if (shots) await view.screenshot({ path: join(shots, 'phone-home-before-vdrag.png') });
    await touch('touchStart', 195, 560);
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', 195, 560 - 40 * i);
      await view.waitForTimeout(16);
    }
    await touch('touchEnd', 0, 0);
    await view.waitForTimeout(500);
    const after = await doc();
    assert.equal(after.top, 0, 'a vertical drag does not scroll the phone home');
    assert.ok(
      after.scrollHeight <= after.innerHeight,
      `the phone home fits the screen (${after.scrollHeight}/${after.innerHeight})`,
    );
    if (shots) await view.screenshot({ path: join(shots, 'phone-home-after-vdrag.png') });

    // A swipe with some vertical drift: ~120 ms after release the new front card is on its way, not already there.
    await markNext(view);
    await touch('touchStart', 280, 400);
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', 280 - 16 * i, 400 + (30 * i) / 10);
      await view.waitForTimeout(16);
    }
    const swipeStart = (await probe(view)).x;
    await watchFrames(view);
    await touch('touchEnd', 0, 0);
    const swipeFrames = await framesOf(view);
    assert.ok((await probe(view)).active, 'the swipe turned to the card that was next');
    assertTravels(swipeFrames, swipeStart, 'a swipe with vertical drift');
    assert.ok(Math.abs(swipeFrames.at(-1)!.x - end) < 2, 'and comes to rest in the middle');
    // A tap on the neighbour turns to it with the same motion.
    const tapStart = await markNext(view);
    await watchFrames(view);
    await view.touchscreen.tap(Math.min(380, tapStart + 130), 400);
    const tapFrames = await framesOf(view);
    assert.ok((await probe(view)).active, 'a tap on the neighbour turns to it');
    assertTravels(tapFrames, tapStart, 'a tap on the neighbour');
    // The avatar row too.
    const avatarStart = await markNext(view);
    await watchFrames(view);
    await view
      .locator('.avatar-choice')
      .nth(
        await view.evaluate(() =>
          [...document.querySelectorAll('.card-slot')].findIndex((el) => el.hasAttribute('data-probe')),
        ),
      )
      .click();
    assertTravels(await framesOf(view), avatarStart, 'an avatar tap');
    // A toolbar sliding (a resize that keeps the width) does not move the stack sideways, in the middle of a swipe or after it.
    await touch('touchStart', 280, 400);
    for (let i = 1; i <= 5; i++) {
      await touch('touchMove', 280 - 16 * i, 410);
      await view.waitForTimeout(16);
    }
    // The front card's x once it has stopped easing toward the finger (the same number on 8 frames in a row; 5 s at most): the check is
    // about where the stack IS before and after the resize, not about a position caught while it is still settling.
    const dragX = () =>
      view.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const el = document.querySelector('.card-slot.is-active')!;
            const started = performance.now();
            let last = Number.NaN;
            let same = 0;
            const tick = () => {
              const x = el.getBoundingClientRect().x;
              same = Math.abs(x - last) < 0.05 ? same + 1 : 0;
              last = x;
              if (same >= 8 || performance.now() - started > 5000) resolve(x);
              else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          }),
      );
    const beforeResize = await dragX();
    await view.setViewportSize({ width: 390, height: 780 });
    // The condition, not a delay: the page has seen the new height and has painted two frames since.
    await view.waitForFunction(() => innerHeight === 780);
    await view.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.ok(Math.abs((await dragX()) - beforeResize) < 1, 'a height-only resize mid-swipe does not move the stack');
    await touch('touchEnd', 0, 0);
    await view.setViewportSize({ width: 390, height: 844 });
    await settle(view);
    await phone.close();
  }
  {
    // Reduced motion: no dry jump - the turn is a short slide, with at least one frame between start and end.
    const { phone, view, touch } = await motionPhone(true);
    await markNext(view);
    await touch('touchStart', 280, 400);
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', 280 - 16 * i, 400 + (30 * i) / 10);
      await view.waitForTimeout(16);
    }
    const dragStartX = (await probe(view)).x;
    await watchFrames(view);
    await touch('touchEnd', 0, 0);
    const frames = await framesOf(view);
    const rest = frames.at(-1)!;
    const between = frames.filter(
      (f) => (f.x < dragStartX - 0.5 && f.x > rest.x + 0.5) || (f.opacity > 0.01 && f.opacity < 0.99),
    );
    assert.ok(between.length > 0, `reduced motion still slides or fades (${dragStartX} -> ${rest.x})`);
    assert.equal(
      await view
        .locator('.card-slot.is-active .card-shell')
        .evaluate((el: Element) => getComputedStyle(el).animationName),
      'none',
      'the card slides; what is on it stands still',
    );
    await phone.close();
  }
  {
    // Desktop: the wheel and the arrow keys still animate, and the page is laid out as before.
    const desk = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 800 } });
    const view = await desk.newPage();
    view.on('pageerror', (error: unknown) => errors.push(String(error)));
    await view.goto(`${origin}/?mode=provider`);
    await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
    await settle(view);
    const lay = await view.evaluate(() => ({
      overflow: getComputedStyle(document.documentElement).overflow,
      touchAction: getComputedStyle(document.querySelector('.carousel')!).touchAction,
    }));
    assert.notEqual(lay.overflow, 'hidden', 'the desktop page is not locked');
    assert.equal(lay.touchAction, 'pan-y', 'the desktop carousel keeps its touch-action');
    const markDesktop = (view2: any) =>
      view2.evaluate(() => {
        document.querySelectorAll('[data-probe]').forEach((el) => el.removeAttribute('data-probe'));
        const next = [...document.querySelectorAll('.card-slot[data-side="r"]:not(.is-hidden-slot)')]
          .map((el) => ({ el, x: el.getBoundingClientRect().x }))
          .sort((a, b) => a.x - b.x)[0]!;
        next.el.setAttribute('data-probe', '1');
        return next.x + next.el.getBoundingClientRect().width / 2;
      });
    const box = (await view.locator('.carousel').boundingBox())!;
    await view.mouse.move(box.x + box.width / 2, box.y + 40);
    const turns: [string, () => Promise<void>][] = [
      ['wheel', () => view.mouse.wheel(80, 0)],
      [
        'arrow key',
        async () => {
          await view.locator('.carousel').focus();
          await view.keyboard.press('ArrowRight');
        },
      ],
    ];
    for (const [label, turn] of turns) {
      const start = await markDesktop(view);
      await watchFrames(view);
      await turn();
      assertTravels(await framesOf(view), start, `desktop ${label}`);
    }
    if (shots) await view.screenshot({ path: join(shots, 'desktop-home.png') });
    await desk.close();
  }
  {
    // Co-creation thank-you: a guest is told that signing up earns points; a signed-up player is not; a memo shows neither.
    const hintText = cocreationCopy.guestHint;
    const open = async (view: any) => {
      await view.locator('.avatar-choice[aria-label^="选择"]').first().click();
      await settle(view);
      await view.mouse.click(195, 380);
      await view.waitForSelector('.page-shell[data-phase="chat"]');
      await settle(view);
      await view
        .locator('.chat-guide')
        .click({ timeout: 5000 })
        .catch(() => {});
      await view.locator('.card-slot.is-chat .chat-more').click();
      await view.getByRole('menuitem', { name: /一起共创角色/ }).click();
      await view.locator('.cc-sheet').waitFor();
      await view.locator('.cc-face').first().waitFor();
      await finished(view);
    };
    // 交给 is enabled by the text: wait for the button (the condition), and when a fill landed before the editor was listening, type it
    // again once - the same text, the same click. Nothing is skipped: a send that never enables still fails with its own message.
    const sendWhenReady = async (view: any, area: any, text: string) => {
      await area.waitFor({ state: 'visible', timeout: 10_000 });
      await area.fill(text);
      const ready = () =>
        view.waitForFunction(() => !(document.querySelector('.cc-send') as HTMLButtonElement)?.disabled, null, {
          timeout: 5000,
        });
      await ready().catch(async () => {
        await area.fill('');
        await area.pressSequentially(text);
        await ready();
      });
      await view.locator('.cc-send').click();
    };
    const submitCards = async (view: any) => {
      // The deck is shuffled: the first card can be the dialogue card (two fields, written only when both are) or the pair card. A
      // single-field card is the one this check writes into, so the send enables with one text.
      // the deck is five fixed themes (a spent one is disabled), so take the first card that is still open.
      const card = view.locator('.cc-card[data-card^="theme-"]:not(.is-used)').first();
      // Only the card in front can be pressed: its dot brings it there.
      await view.locator(`.cc-dots [data-dot="${await card.getAttribute('data-card')}"]`).click();
      await card.locator('.cc-face').click();
      await sendWhenReady(view, card.locator('.cc-editor textarea:visible').first(), '爱吃甜的，笑起来像猫');
      await view.locator('.cc-thanks:not([hidden])').waitFor({ timeout: 10_000 });
      return view.locator('.cc-thanks-sub').innerText();
    };
    {
      const { phone, view } = await phoneContext('light');
      await open(view);
      const sub = await submitCards(view);
      assert.ok(sub.includes(hintText), `a guest's thank-you carries the hint: ${sub}`);
      assert.equal(sub.includes('共创奖励'), false);
      await view.waitForTimeout(500);
      if (shots) await view.screenshot({ path: join(shots, 'guest-thanks-390.png') });
      await phone.close();
    }
    {
      // A pair-story note is a co-creation submission too.
      const { phone, view } = await phoneContext('light');
      await open(view);
      // A pair story is written through the four steps of
      // the relation flow (choose, stars, reason, story).
      await view.locator('.cc-rel-dice').scrollIntoViewIfNeeded();
      await view.locator('.cc-rel-dice').click();
      // the card is the choose step, a sentence with the fixed main character and one
      // partner slot (no chip row); 下一步 sits on the card itself.
      assert.equal(await view.locator('.cc-rel-slot').count(), 1, 'the sentence has one partner slot');
      await view.locator('.cc-rel-card-next').click();
      await view.locator('.cc-rate').first().waitFor();
      for (const row of await view.locator('.cc-rate').all()) await row.locator('[data-stars="3"]').click();
      await view.locator('.cc-rel-next').click();
      await view.locator('.cc-rel-area').fill('她们话不多，但互相记得');
      await view.locator('.cc-rel-next').click();
      await view.locator('.cc-rel-area').fill('她们在雨天一起分过一把伞');
      await view.locator('.cc-rel-next').click();
      await view.locator('.cc-thanks:not([hidden])').waitFor({ timeout: 10_000 });
      assert.ok(
        (await view.locator('.cc-thanks-sub').innerText()).includes(hintText),
        'a guest pair note carries the hint',
      );
      await phone.close();
    }
    {
      const { phone, view } = await phoneContext('light');
      await open(view);
      await view.locator('.cc-memo-open').click();
      await view.locator('.cc-memo-area').fill('给制作组的一句话');
      await view.locator('.cc-memo-send').click();
      await view.getByText(cocreationCopy.memoThanks).waitFor({ timeout: 10_000 });
      assert.equal(await view.locator('.cc-thanks:not([hidden])').count(), 0, 'a memo has no thank-you screen');
      assert.equal(await view.locator('.cc-sheet').getByText(hintText).count(), 0, 'a memo carries no hint');
      assert.equal(await view.locator('.cc-sheet').getByText('共创奖励').count(), 0);
      await phone.close();
    }
    {
      // A signed-up player (the account made above) logs in on a fresh phone: the hint is gone, whether or not they earned.
      const phone = await browser.newContext({
        ignoreHTTPSErrors: true,
        viewport: { width: 390, height: 844 },
        hasTouch: true,
      });
      const view = await phone.newPage();
      view.on('pageerror', (error: unknown) => errors.push(String(error)));
      await phone.addCookies([
        { name: cookieName, value: 'dead-cookie-value', url: origin, httpOnly: true, secure: true, sameSite: 'Lax' },
      ]);
      await view.goto(`${origin}/?mode=provider`);
      await view.getByRole('button', { name: '登录', exact: true }).click();
      await view.getByLabel('邮箱').fill(EMAIL);
      await view.locator('input[type=password]').first().fill(PASSWORD);
      await view.getByRole('button', { name: '登录', exact: true }).last().click();
      await view.getByRole('button', { name: /阿泡/ }).first().waitFor({ timeout: 15_000 });
      await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
      await settle(view);
      // The server pays out only when points are configured; the check pins both answers by rewriting the reply's `earned`.
      for (const earned of [0, 3]) {
        await view.route('**/cocreation/submit', async (route: any) => {
          const response = await route.fetch();
          const json = await response.json();
          json.earned = earned;
          await route.fulfill({ response, json });
        });
        await view.reload();
        await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
        await settle(view);
        await open(view);
        const sub = await submitCards(view);
        assert.equal(sub.includes(hintText), false, `a signed-up player never sees the hint (earned ${earned})`);
        assert.equal(
          sub.includes('共创奖励'),
          earned > 0,
          `a signed-up player sees 共创奖励 only when they earned (${earned})`,
        );
        await view.unroute('**/cocreation/submit');
      }
      await phone.close();
    }
  }
  {
    // Reduced motion: the sheets do not slide and the top bar does not animate, whatever the page would otherwise do.
    const calm = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
      reducedMotion: 'reduce',
    });
    const view = await calm.newPage();
    view.on('pageerror', (error: unknown) => errors.push(String(error)));
    await view.goto(`${origin}/?mode=provider`);
    await view.locator('.card-slot.is-active .face-voice').waitFor({ timeout: 15_000 });
    await view.getByRole('button', { name: '登录/注册' }).first().click();
    assert.equal(
      await view.locator('.acct-sheet').evaluate((el: Element) => getComputedStyle(el).animationName),
      'none',
      'no slide-up under reduced motion',
    );
    await calm.close();
  }
  {
    // Dark-mode contrast on login error, invite error, world over-limit counter, and static legal pages.
    const { phone, view } = await phoneContext('dark');
    const measureDark = (selectors: string[]) =>
      view.evaluate((list: string[]) => {
        const ch = (css: string) => (css.match(/[\d.]+/g) ?? []).map(Number);
        const lum = ([r, g, b]: number[]) => {
          const [x, y, z] = [r!, g!, b!].map((v) => {
            const c = v / 255;
            return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
        };
        const blend = (top: number[], under: number[]) => {
          const a = top[3] ?? 1;
          return [
            top[0]! * a + under[0]! * (1 - a),
            top[1]! * a + under[1]! * (1 - a),
            top[2]! * a + under[2]! * (1 - a),
          ];
        };
        const behind = (el: Element) => {
          const layers: number[][] = [];
          for (let n: Element | null = el; n; n = n.parentElement) {
            const c = ch(getComputedStyle(n).backgroundColor);
            const a = c[3] ?? 1;
            if (a > 0) layers.push([c[0]!, c[1]!, c[2]!, a]);
            if (a >= 0.99) break;
          }
          return layers.reduceRight((under, layer) => blend(layer, under), [255, 255, 255]);
        };
        return list.map((selector) => {
          const el = document.querySelector(selector);
          if (!el) return { selector, missing: true, ratio: 0, bg: '', fg: [0, 0, 0] };
          const s = getComputedStyle(el);
          const bg = behind(el);
          const fg = ch(s.color);
          const [hi, lo] = [lum(bg), lum(fg)].sort((a, b) => b - a);
          return {
            selector,
            missing: false,
            ratio: Number(((hi! + 0.05) / (lo! + 0.05)).toFixed(2)),
            bg: s.backgroundColor,
            fg: [fg[0] ?? 0, fg[1] ?? 0, fg[2] ?? 0],
          };
        });
      }, selectors) as Promise<{ selector: string; missing: boolean; ratio: number; bg: string; fg: number[] }[]>;

    // Login error banner and 去注册 button
    await view.getByRole('button', { name: '登录/注册' }).first().click();
    await view.locator('.acct-login').waitFor({ timeout: 5000 });
    await view.locator('.acct-login input[type="email"]').fill('nobody-dark@example.com');
    await view.locator('.acct-login input[type="password"]').fill('wrongpass123');
    await view.locator('.acct-login button[type="submit"]').click();
    await view.locator('.acct-link.acct-goto-signup').waitFor({ timeout: 5000 });
    const loginDark = await measureDark(['.acct-login .acct-status:not(:empty)', '.acct-link.acct-goto-signup']);
    assert.notEqual(loginDark[0]!.bg, 'rgb(255, 228, 220)', 'dark login error banner is not day-coloured');
    assert.ok(loginDark[0]!.ratio >= 4.5, `dark login error text >= 4.5:1 (got ${loginDark[0]!.ratio})`);
    assert.ok(loginDark[1]!.ratio >= 4.5, `dark 去注册 button >= 4.5:1 (got ${loginDark[1]!.ratio})`);
    // Log in with the existing test account so redeeming an invalid invite code populates .invite-state.
    await view.locator('.acct-login input[type="email"]').fill(EMAIL);
    await view.locator('.acct-login input[type="password"]').fill(PASSWORD);
    await view.locator('.acct-login button[type="submit"]').click();
    await view.locator('.acct-login').waitFor({ state: 'detached', timeout: 10_000 });

    // Invite error text
    await view.getByRole('button', { name: /阿泡/ }).first().click();
    await view.locator('.mi-sheet').waitFor({ timeout: 5000 });
    await view.getByRole('button', { name: '输入邀请码' }).click();
    await view.locator('.invite-dialog').waitFor({ timeout: 5000 });
    await view.locator('.invite-dialog input').fill('BADCODE');
    await view.locator('.invite-dialog button[type="submit"]').click();
    await view.locator('.invite-state:not(:empty)').waitFor({ timeout: 5000 });
    const invDark = await measureDark(['.invite-state']);
    assert.ok(invDark[0]!.ratio >= 4.5, `dark invite error >= 4.5:1 (got ${invDark[0]!.ratio})`);
    await view.keyboard.press('Escape');
    await view
      .locator('.mi-sheet [aria-label="关闭"]')
      .first()
      .click()
      .catch(() => view.keyboard.press('Escape'));

    // World sheet over-limit counter keeps a visible warning colour at night
    await view.locator('.head-world').click();
    await view.locator('.wb-sheet').waitFor({ timeout: 5000 });
    await view.locator('.wb-area').fill('长'.repeat(1501));
    await view.locator('.wb-count[data-over="true"]').waitFor({ timeout: 5000 });
    const wbDark = await measureDark(['.wb-count[data-over="true"]']);
    const [wr, wg, wb] = wbDark[0]!.fg;
    assert.ok(wbDark[0]!.ratio >= 4.5, `dark world over-limit counter >= 4.5:1 (got ${wbDark[0]!.ratio})`);
    assert.ok(
      wr! - wg! >= 50 && wr! - wb! >= 50,
      `dark world over-limit counter keeps warning red/coral colour (got rgb(${wr},${wg},${wb}))`,
    );
    await view
      .locator('.wb-sheet [aria-label="关闭"]')
      .first()
      .click()
      .catch(() => view.keyboard.press('Escape'));

    // Static legal pages follow dark colour scheme
    for (const legalPath of ['/privacy.html', '/terms.html']) {
      await view.goto(`${origin}${legalPath}`);
      await view.locator('.legal-doc').waitFor({ timeout: 5000 });
      const legalDark = await measureDark([
        'body.legal-page',
        '.legal-doc',
        '.legal-doc .legal-meta',
        '.legal-doc nav a',
      ]);
      assert.notEqual(legalDark[0]!.bg, 'rgb(246, 244, 239)', `${legalPath} is dark in night mode`);
      for (const m of legalDark.slice(1)) {
        assert.ok(m.ratio >= 4.5, `${legalPath} ${m.selector} >= 4.5:1 in dark (got ${m.ratio})`);
      }
    }
    await phone.close();
  }
  assert.deepEqual(errors, [], 'no uncaught page errors');
  process.stdout.write('browser check: PASS\n');
} catch (error) {
  if (error !== webkitDone) failure = error;
} finally {
  await browser.close();
  await app.close();
  shared.close();
  try {
    store.close();
  } catch {
    /* already closed */
  }
}
if (failure) {
  console.error(failure);
  process.exitCode = 1;
}

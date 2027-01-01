import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { localRuntime, initProviderInstance } from '../apps/server/platform/web-local-config.ts';
import { WebProviderOffline } from '../apps/server/generation/web-provider-offline.ts';
import { DomainError } from '../packages/domain/errors.ts';
import { WebClipDirection } from '../apps/server/characters/web-clip-direction.ts';
import { WebCocreationTidy } from '../apps/server/cocreation/web-cocreation-tidy.ts';
import { WebCardTidy } from '../apps/server/cocreation/web-card-tidy.ts';
import { WebCocreationWordingGen } from '../apps/server/cocreation/web-cocreation-wordings-gen.ts';
import { COCREATION_POOL_THEMES } from '../packages/contracts/cocreation-wordings.ts';
import { WebAdminSpeech } from '../apps/server/characters/web-admin-speech.ts';
import { WebCharacterPreviewRunner } from '../apps/server/characters/web-character-preview-runner.ts';
import { WebProviderRunner } from '../apps/server/generation/web-provider-runner.ts';
import { WebProviderServer } from '../apps/server/generation/web-provider-server.ts';
import { WebCloudTextGenerator } from '../apps/server/cloudflare/web-generators.ts';
import { runWebTextJob } from '../apps/server/generation/web-text-job.ts';
import type { WebTextJob } from '../packages/contracts/web-generation-rpc.ts';
import type { ByokLister } from '../apps/server/byok/web-byok.ts';
import { DeepSeekTextGenerator } from '../apps/server/generation/deepseek.ts';
import { listPriceMicros, speechListMicrosPerByte } from '../apps/server/generation/model-list-prices.ts';
import { syntheticTone } from '../apps/server/platform/web-local-fake.ts';
import { SYNTHETIC_TRIAL_FOOTER } from '../apps/server/conversation/web-vertical-publisher.ts';
import { WebAccountAdmin } from '../apps/server/admin/web-account-admin.ts';
import { WEB_PROVIDER_WELCOME } from '../config/web-v1.ts';
import { migrateProvider, openProviderStore } from './web-provider.ts';
import { syntheticSelection } from '../tests/web/fixtures/provider-selection.ts';
import { SAMPLE_NAMES, sampleCastRaw, sampleId } from '../tests/web/fixtures/cast-sample.ts';
import { ROSTER_COLOURS } from '../apps/player-web/src/features/admin/ui/character-colour.ts';
import { characterProfileHash } from '../apps/server/characters/web-character-catalog.ts';
import { acceptedAuditEnvelope, auditReply, draftEnvelope, draftWire, toolEnvelope } from '../tests/text-fixtures.ts';
import { renewProviderPrices } from '../apps/server/generation/web-provider-configuration.ts';
import type { WebRuntimeStore } from '../apps/server/platform/web-store-contract.ts';
import {
  REHEARSAL_HINT_PROMPT_SHA256,
  REHEARSAL_STYLE_PROMPT_SHA256,
} from '../apps/server/characters/web-rehearsal-prompts.ts';

/**
 * the synthetic site the V3 console is looked at on (the browser audit and the screenshots). A real migrated
 * provider-local instance whose clock stands on 2026-11-20: fifteen characters (three of the instance's own, twelve live), a full
 * cast saved as the draft, nine co-creation notes, four invite batches, and a busy history of player counters and consumption.
 * Everything is SYNTHETIC ("[示例]" style); nothing reaches a provider.
 */
/**
 * The server's clock on this site is the fixture's: frozen at NOW (2026-11-20T10:00Z), or NOW plus the time since the fixture started
 * when an offline provider runs. The browser's own clock is real time, which has moved past NOW, so anything a page compares with a
 * server time (a broadcast that must be scheduled "a minute from now", a note's age, a countdown) would disagree by the days between.
 * Fixed ONCE, here: every context a script gets from a browser this module launched starts its clock at NOW and lets it run from there
 * (Playwright's `clock.install({time})` then `resume()`), so no script depends on today's date.
 */
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
async function startAtFixtureNow(context: any) {
  await context.clock.install({ time: NOW });
  await context.clock.resume();
}
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
function withFixtureClock(browser: any) {
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args: unknown[]) => {
    const context = await newContext(...args);
    await startAtFixtureNow(context);
    return context;
  };
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...args: unknown[]) => {
    const page = await newPage(...args);
    await startAtFixtureNow(page.context());
    return page;
  };
  return browser;
}
// biome-ignore lint/suspicious/noExplicitAny: untyped optional tool
export function loadPlaywright(): any {
  const candidates = [
    process.env.PLAYWRIGHT_MODULE,
    'playwright',
    '/node-tools/node_modules/playwright',
    '/opt/node22/lib/node_modules/playwright',
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    try {
      const playwright = createRequire(import.meta.url)(candidate);
      const launch = playwright.chromium.launch.bind(playwright.chromium);
      playwright.chromium.launch = async (...args: unknown[]) => withFixtureClock(await launch(...args));
      return playwright;
    } catch {
      /* try the next one */
    }
  }
  throw new Error('Playwright is not installed: set PLAYWRIGHT_MODULE to its directory');
}

export const OWN = ['wei-guagua', 'jojo', 'chen-jimi'] as const;
// Every one of the fifteen characters has its own 主色, one from the console's 15-colour palette (c04 … c15 take the first twelve).
const TINTS = ROSTER_COLOURS.slice(0, 12);
const OWN_COLOURS: Record<(typeof OWN)[number], string> = {
  'chen-jimi': ROSTER_COLOURS[12],
  jojo: ROSTER_COLOURS[13],
  'wei-guagua': ROSTER_COLOURS[14],
};
const DAY = 86_400_000;
export const NOW = Date.parse('2026-11-20T10:00:00Z');
const STARTED = Date.parse('2026-11-03T08:00:00Z');
const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * the OFFLINE provider the 预演 checks drive. Nothing leaves the machine. `draftMs` / `reviewMs` hold each phase long enough to
 * be looked at; an input that contains 「失败」 is answered with a provider error (the failed row). Without `provider` the fixture answers
 * every call with a 500, as before.
 */
export type FixtureProvider = { draftMs: number; reviewMs: number };
/**
 * `speech` turns the admin speech path on with an OFFLINE Fish stand-in (a short wait, then a synthetic tone), so 生成 and
 * 试听 can be looked at. Off by default: every earlier check sees the page as it was.
 */
/**
 * `freeTier: false` turns the free tier OFF (production has it on, and so does this fixture by default): only then does a
 * 结束成品 exist, so the checks that look at the footer slot ask for it.
 */
export type FixtureOptions = {
  provider?: FixtureProvider;
  cdpPort?: number;
  speech?: boolean;
  freeTier?: boolean;
  /** GROUP_CHAT on: 模型与价格 then has the 群聊 card. */
  groupChat?: 'testers' | 'all';
  /** turns 测试对话 on (CHAT_REVIEW_ENABLED) so the owner's deletion and 已关闭账号 can be looked at. */
  chatReview?: boolean;
  /** the sign-up sheet is open (PLAYER_SIGNUP), with the legal consent line and the 18+ tick, for the before/after screenshots. */
  signup?: boolean;
  /** BYOK on. `list` stands in for the generation Worker's model listing; `onCall` sees each reply call's URL, Authorization and model and may answer it. */
  byok?: {
    list: ByokLister;
    onCall?: (url: string, authorization: string, model: string) => Response | undefined;
  };
};

export async function startConsoleFixture(options: FixtureOptions = {}) {
  const { parent } = localRuntime();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = join(parent, `provider-console-${randomUUID().slice(0, 12)}`);
  initProviderInstance(root);
  migrateProvider(root, syntheticSelection(), STARTED);
  const { config, store } = openProviderStore(root);
  // With the offline provider the clock moves on (a preview's rows must be ordered by when they were made); otherwise it stands on NOW.
  const started = Date.now();
  const clock = { now: () => (options.provider ? NOW + (Date.now() - started) : NOW) };
  // Points and model choice are on (the Models and Points pages, daily-refill batches).
  Object.assign(store, {
    publicFreeTier: options.freeTier !== false,
    ...(options.chatReview ? { chatReview: true } : {}),
    ...(options.groupChat ? { groupChat: options.groupChat } : {}),
    playerModelChoice: ['deepseek', 'gemini', 'xai'],
  });
  const ledger = new WebProviderOffline(store, clock);
  for (const characterId of OWN) {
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
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  // Grok and Gemini are priced and offered on the synthetic site, so a 多轮预演 can run on all three columns.
  if (options.provider) renewProviderPrices(store as unknown as WebRuntimeStore, clock.now());
  /** The scripted answer of one column to one turn of a 多轮预演: three different manners, so the columns can be told apart. */
  const rehearsalDraft = (request: { scope: { worldId: string }; messages: Array<{ authorKind: string }> }) => {
    // a 新 column's world ends in -v8; it speaks like its model.
    const model = request.scope.worldId
      .replace(/-v8[pm]?$/, '')
      .split('-')
      .at(-1);
    const turn = request.messages.filter((m) => m.authorKind === 'player').length;
    const say: Record<string, string[][]> = {
      deepseek: [
        ['嗨～', '刚忙完一阵'],
        ['嗯嗯，我也是'],
        ['还没呢，一会儿再吃'],
        ['哈哈，真的吗'],
        ['周末想睡个懒觉'],
      ],
      gemini: [
        ['嗨！在呢，刚好有空', '你今天怎么样？'],
        ['听起来你有点累，早点睡哦'],
        ['我吃过啦，你呢？'],
        ['这个我也想知道，你觉得呢？'],
      ],
      xai: [
        ['你好，请问有什么可以帮你的？'],
        ['我理解你的感受，注意休息'],
        ['感谢你的分享，随时告诉我'],
        ['嗯，你说得对'],
      ],
    };
    const list = say[model ?? 'deepseek'] ?? say.deepseek!;
    const bubbles = list[(turn - 1) % list.length]!.map((text) => ({ text, expression: 'neutral' as const }));
    return { mode: 'casual' as const, bubbles, endsSession: false };
  };
  const fixtureFetch: typeof fetch = async (_url, init) => {
    const provider = options.provider;
    if (!provider) return new Response('{}', { status: 500 });
    const body = JSON.parse(String(init!.body));
    // a v8 draft is a plain completion (no tools); its second pass is the guard tool.
    const tool = body.tools ? (body.tools[0].function.name as string) : 'plain';
    const compare = store.get<{ request_json: string }>(
      "SELECT request_json FROM web_review_compare_cases WHERE status='generating'",
    );
    // columns run side by side, so several units generate at once; the call says which one it is for (DeepSeek: the scope
    // hash it carries; the other two: their own endpoint).
    const units = store.all<{ request_json: string; model_key: string }>(
      "SELECT request_json,model_key FROM web_rehearsal_units WHERE status='generating' AND request_json IS NOT NULL",
    );
    const url0 = String(_url);
    const named = url0.includes('x.ai') ? 'xai' : url0.includes('googleapis') ? 'gemini' : null;
    const scopeHash = (json: string) => {
      const scope = JSON.parse(json).scope;
      return createHash('sha256')
        .update(JSON.stringify([scope.worldId, scope.conversationId, scope.characterId]))
        .digest('hex');
    };
    const rehearsal =
      (typeof body.user_id === 'string' ? units.find((u) => scopeHash(u.request_json) === body.user_id) : undefined) ??
      (named ? units.find((u) => u.model_key.startsWith(named)) : undefined) ??
      units[0];
    const generating =
      compare ??
      rehearsal ??
      store.get<{ request_json: string }>("SELECT request_json FROM admin_previews WHERE status='generating'");
    if (!generating) return new Response('{}', { status: 500 });
    const request = JSON.parse(generating.request_json);
    if (rehearsal) {
      const draft = rehearsalDraft(request);
      const draftPhase = tool === 'submit_dialogue_draft' || tool === 'plain';
      await sleep(draftPhase ? provider.draftMs : provider.reviewMs);
      if (tool === 'plain') {
        const usage = { prompt_tokens: 900, completion_tokens: 60, total_tokens: 960 };
        const message = { role: 'assistant', content: draft.bubbles.map((b) => b.text).join('\n') };
        return Response.json({
          id: 'plain',
          model: body.model,
          choices: [{ finish_reason: 'stop', message }],
          usage,
        });
      }
      if (tool === 'submit_reply_check') {
        const properties = body.tools[0].function.parameters.properties;
        const answer = {
          fixes: [],
          mode: 'casual',
          endsSession: false,
          topics: [],
          factOps: [],
          ...(properties.sceneUpdate ? { sceneUpdate: null } : {}),
          ...(properties.relationshipEvents ? { relationshipEvents: [] } : {}),
        };
        return Response.json(toolEnvelope('submit_reply_check', answer));
      }
      if (!draftPhase)
        return Response.json(
          toolEnvelope('submit_dialogue_audit', (({ bubbleChecks: _c, ...a }) => a)(auditReply(request, draft))),
        );
      const args = draftWire(request, draft);
      const url = String(_url);
      const base = toolEnvelope('submit_dialogue_draft', args);
      const usage = { prompt_tokens: 1500, completion_tokens: 400, total_tokens: 1900 };
      if (url.includes('x.ai')) return Response.json({ ...base, model: 'grok-4.7', usage });
      if (url.includes('googleapis')) return Response.json({ ...base, model: 'gemini-3.8-flash', usage });
      return Response.json(base);
    }
    const text = String(request.messages?.[0]?.text ?? '');
    const draftPhase = tool === 'submit_dialogue_draft';
    await sleep(draftPhase ? provider.draftMs : provider.reviewMs);
    if (!compare && text.includes('失败')) return new Response('{}', { status: 500 });
    if (draftPhase) return Response.json(draftEnvelope(request));
    const envelope = acceptedAuditEnvelope(request);
    if (compare) {
      const args = JSON.parse(envelope.choices[0]!.message.tool_calls![0]!.function.arguments);
      for (const id of request.requiredMessageIds as string[])
        args.coverage[id] = { status: 'answered', supportQuote: '嗯', missingInformation: '' };
      envelope.choices[0]!.message.tool_calls![0]!.function.arguments = JSON.stringify(args);
    }
    return Response.json(envelope);
  };
  const offlineText = new DeepSeekTextGenerator({
    apiKey: 'offline-only',
    // keys for the two other writing models (offline: nothing is sent anywhere).
    keys: { xai: 'offline-x', gemini: 'offline-g' },
    fetch: fixtureFetch,
  });
  // with `byok` the replies run through the single-call path (the generation Worker's job runner), the only path a reply
  // written on a player's own key takes. This fixture's fetch serves only the console previews, so the reply's own calls are
  // answered from the frozen request itself, as the text fixtures do; `onCall` may refuse a call with its own answer.
  const replyText = options.byok
    ? new WebCloudTextGenerator({
        runText: (job: WebTextJob) =>
          runWebTextJob(
            {
              apiKey: 'offline-only',
              keys: { xai: 'offline-x', gemini: 'offline-g' },
              fetcher: async (url, init) => {
                const authorization = new Headers(init?.headers as HeadersInit).get('authorization') ?? '';
                const sent = JSON.parse(String(init?.body));
                const refused = options.byok!.onCall?.(String(url), authorization, String(sent.model ?? ''));
                if (refused) return refused;
                const tool = (sent.tools?.[0]?.function?.name ?? '') as string;
                return Response.json(
                  tool === 'submit_dialogue_draft' ? draftEnvelope(job.request) : acceptedAuditEnvelope(job.request),
                );
              },
              signal: new AbortController().signal,
            },
            job,
          ),
      } as never)
    : offlineText;
  const runner = new WebProviderRunner(store, clock, replyText as never, async (request) => ({
    audio: syntheticTone(),
    receipt: { id: 'fake' },
    usageUnits: request.billedTextBytes,
  }));
  const previews = new WebCharacterPreviewRunner(store, clock, offlineText, {
    reserve() {},
    settle() {},
    read: () => ({}),
  });
  // the judge on the synthetic site writes plain hints and says the same thing every time (nothing leaves the machine).
  previews.useRehearsalJudge({
    async completeJson(input) {
      await sleep(150);
      const hint = input.systemSha256 === REHEARSAL_HINT_PROMPT_SHA256;
      // the style judge flags each reply in a fixed pattern (the first column shares its own life more often).
      if (input.systemSha256 === REHEARSAL_STYLE_PROMPT_SHA256) {
        const n = (JSON.parse(input.user) as { turns: unknown[] }).turns.length;
        const mod = (k: number) => Array.from({ length: n }, (_, i) => i % k !== 0);
        const text = JSON.stringify({ own: mod(2), topic: mod(3), emotion: mod(2) });
        return { text, inputTokens: 600, outputTokens: 60, model: input.model, receipt: { id: 'fake-judge' } };
      }
      const text = hint
        ? JSON.stringify({ hints: ['那次淋了一身的事还记得吗', '上回在海边那档子事'], negative: '你生日哪天' })
        : JSON.stringify({ hints: [true, false], negative: false, ownSide: true });
      return { text, inputTokens: 600, outputTokens: 60, model: input.model, receipt: { id: 'fake-judge' } };
    },
  });
  if (options.speech)
    previews.useSpeech(
      new WebAdminSpeech(
        store,
        clock,
        async (request) => {
          await sleep(500);
          // a text with 「失败」 in it is answered as a provider failure (the UNKNOWN slot with its code).
          if (JSON.parse(request.body).text.includes('失败')) throw new DomainError('WEB_PROVIDER_WIRE_MISMATCH');
          return { audio: syntheticTone(900), receipt: { id: 'fake-speech' }, usageUnits: request.billedTextBytes };
        },
        { reserve() {}, settle() {}, read: () => ({}) },
      ),
    );
  // 按反馈重录 on the synthetic site: a stand-in text model that places a direction and a laugh inside the line.
  if (options.speech)
    previews.useDirection(
      new WebClipDirection(
        store,
        clock,
        {
          model: 'deepseek-flash',
          async completePlain(input) {
            await sleep(300);
            const { line } = JSON.parse(input.user) as { line: string };
            const at = Math.min(2, line.length);
            return {
              text: `[lazy, drawn out]${line.slice(0, at)}[small laugh]${line.slice(at)}`,
              inputTokens: 120,
              outputTokens: 30,
              model: 'deepseek-flash',
              receipt: { id: 'fake-direction' },
            };
          },
        },
        { reserve() {}, settle() {}, read: () => ({}) },
      ),
    );
  // 整理 in the co-creation inbox on the synthetic site: a stand-in text model that returns a tidied story and one flag.
  previews.useTidy(
    new WebCocreationTidy(
      store,
      clock,
      {
        model: 'deepseek-flash',
        async completePlain(input) {
          await sleep(300);
          const { text } = JSON.parse(input.user) as { text: string };
          return {
            text: JSON.stringify({ story: `（整理）${text}`.slice(0, 400), flags: ['像是玩家自己的经历'] }),
            inputTokens: 120,
            outputTokens: 40,
            model: 'deepseek-flash',
            receipt: { id: 'fake-tidy' },
          };
        },
      },
      { reserve() {}, settle() {}, read: () => ({}) },
    ),
  );
  // AI 整理入卡 on the synthetic site: a stand-in text model that answers every run alike: a contradiction of the first words of 说话风格,
  // additions of each kind, and the last note left out. A note with 「失败」 in it is a provider failure (an UNKNOWN call), one with
  // 「不合格」 an answer that cannot be read.
  previews.useCardTidy(
    new WebCardTidy(
      store,
      clock,
      {
        model: 'deepseek-flash',
        async completePlain(input) {
          await sleep(600);
          if (input.user.includes('失败')) throw new DomainError('WEB_PROVIDER_WIRE_MISMATCH');
          const { fields, notes, today } = JSON.parse(input.user) as {
            fields: { field: string; text?: string }[];
            notes: unknown[];
            today: string;
          };
          const speech = fields.find((place) => place.field === 'speechStyle')?.text ?? '';
          const first = speech.split(/[。；，\n]/)[0]!;
          const change = (field: string, part: string, text: string, replaces = '') => ({
            field,
            part,
            notes: [1],
            replaces,
            text,
          });
          const changes = [
            change('dailyLife', 'evening', '晚上会给阳台的花浇水。'),
            first && speech.split(first).length === 2
              ? change('speechStyle', '', `很少${first}`, first)
              : change('speechStyle', '', '着急时会说“等等等等”。'),
            {
              field: 'dialogueExamples',
              part: '日常闲聊',
              notes: [1],
              replaces: '',
              player: '今天忙吗',
              reply: ['忙完了，在浇花。'],
            },
            {
              ...change('recentNews', '', '剪了短发'),
              date: today,
              lasting: { field: 'publicFacts', text: '短头发', replaces: '' },
            },
          ];
          const leftOut = [{ note: notes.length, detail: '喜欢的颜色每天都不一样', reason: '没有合适的栏目。' }];
          return {
            text: input.user.includes('不合格') ? '好的' : JSON.stringify({ changes, leftOut }),
            inputTokens: 900,
            outputTokens: 300,
            model: 'deepseek-flash',
            receipt: { id: 'fake-card-tidy' },
          };
        },
      },
      { reserve() {}, settle() {}, read: () => ({}) },
    ),
  );
  // 生成 of the wording pool on the synthetic site: a stand-in text model that drafts eight wordings per theme.
  previews.useWordingGen(
    new WebCocreationWordingGen(
      store,
      clock,
      {
        model: 'deepseek-flash',
        async completePlain() {
          await sleep(300);
          const wordings = Object.fromEntries(
            COCREATION_POOL_THEMES.map((theme) => [
              theme.id,
              Array.from({ length: 8 }, (_, n) => `{name}的第${n + 1}个问题（${theme.id}）`),
            ]),
          );
          return {
            text: JSON.stringify({ wordings }),
            inputTokens: 300,
            outputTokens: 500,
            model: 'deepseek-flash',
            receipt: { id: 'fake-wordings' },
          };
        },
      },
      { reserve() {}, settle() {}, read: () => ({}) },
    ),
  );
  const app = new WebProviderServer(store, config, clock, runner, undefined, previews, {
    signupEnabled: options.signup === true,
    ...(options.byok
      ? {
          byok: {
            enabled: true,
            list: options.byok.list,
          },
        }
      : {}),
    ...(options.signup === true
      ? {
          mailer: { send: async () => undefined, waitUntil: (task: Promise<void>) => void task },
          dailyCap: 50,
        }
      : {}),
  });

  // ---- twelve more live characters (c04 … c15), written straight into the catalog tables as a publication would ----
  const template0 = JSON.parse(
    store.get<{ config_json: string }>("SELECT config_json FROM character_templates WHERE id='jojo'")!.config_json,
  );
  Array.from({ length: 12 }, (_, i) => sampleId(i + 3)).forEach((id, i) => {
    const name = SAMPLE_NAMES[Number(id.slice(1)) - 1]!;
    const template = { ...structuredClone(template0), id, name, version: 1, persona: `${name}是一个虚构的高中生。` };
    delete template.voice;
    const profile = {
      template,
      presentation: {
        displayName: name,
        publicDescription: '',
        welcome: { text: `${name}：来啦？`, version: 'welcome-v1' },
        color: TINTS[i]!,
      },
    };
    const text = JSON.stringify(template);
    store.run('INSERT INTO character_templates VALUES (?,?,?)', id, 1, text);
    store.run('INSERT INTO character_template_versions VALUES (?,?,?,NULL)', id, 1, text);
    store.run(
      'INSERT INTO web_character_versions VALUES (?,?,?,?,NULL)',
      id,
      1,
      JSON.stringify(profile),
      characterProfileHash(profile),
    );
    store.run('INSERT INTO web_character_catalog VALUES (?,?,?)', id, 1, i + 3);
  });

  // ---- synthetic history: player counters and consumption (a seeded generator, so a re-run draws the same picture) ----
  let seed = 22_011_120;
  const rnd = (max: number) => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return Math.floor((seed / 4_294_967_296) * max);
  };
  const put = (d: string, metric: string, value: number, characterId = '', model = '') =>
    store.run(
      `INSERT INTO web_stats_daily(day,metric,character_id,model,value) VALUES (?,?,?,?,?)
      ON CONFLICT(day,metric,character_id,model) DO UPDATE SET value=value+excluded.value`,
      d,
      metric,
      characterId,
      model,
      value,
    );
  const MODELS = ['', 'deepseek', 'gemini', 'xai'];
  for (let at = Date.parse('2026-11-03T00:00:00Z'); at <= NOW; at += DAY) {
    const d = day(at),
      signups = 2 + rnd(7),
      guests = 10 + rnd(25);
    put(d, 'signups', signups);
    put(d, 'new_guests', guests);
    put(d, 'active_registered', 18 + rnd(30));
    put(d, 'active_guest', guests + rnd(10));
    put(d, 'chat_registered', 9 + rnd(18));
    put(d, 'chat_guest', Math.floor(guests * 0.7));
    put(d, 'purge_expired', rnd(Math.max(1, Math.floor(guests / 3))));
    for (const characterId of OWN)
      for (const model of MODELS) {
        if (rnd(3) === 0) continue;
        const published = 8 + rnd(40);
        put(d, 'reply_published', published, characterId, model);
        put(d, 'reply_voice', Math.floor(published * 0.85), characterId, model);
        if (rnd(3) === 0) put(d, 'reply_failed', 1 + rnd(3), characterId, model);
        if (model) put(d, 'points_spent', published * (model === 'xai' ? 27 : model === 'gemini' ? 22 : 12), '', model);
      }
    if (at <= NOW - 2 * DAY) {
      put(d, 'd1_cohort', signups);
      put(d, 'd1_retained', Math.round(signups * (0.3 + rnd(30) / 100)));
    }
    if (at <= NOW - 8 * DAY) {
      put(d, 'd7_cohort', signups);
      put(d, 'd7_retained', Math.round(signups * (0.1 + rnd(25) / 100)));
    }
  }
  const usage = (
    d: string,
    provider: string,
    model: string,
    phase: string,
    calls: number,
    units: number,
    bytes = 0,
  ) => {
    const input = phase === 'speech' ? 0 : units,
      output = phase === 'speech' ? 0 : Math.round(units / 6);
    const cost =
      phase === 'speech'
        ? bytes * speechListMicrosPerByte(model, d)
        : listPriceMicros(provider, model, {
            inputTokens: input,
            cachedInputTokens: Math.round(input * 0.4),
            outputTokens: output,
          });
    store.run(
      `INSERT INTO web_provider_usage(day,provider,model,phase,calls,input_tokens,cached_input_tokens,output_tokens,bytes,cost_micros,replies,ledger_charged_micros)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      d,
      provider,
      model,
      phase,
      calls,
      input,
      Math.round(input * 0.4),
      output,
      bytes,
      cost,
      phase === 'speech' ? 0 : calls,
      d >= day(STARTED) ? Math.round(cost * 1.8) : 0,
    );
  };
  for (let at = Date.parse('2026-10-18T00:00:00Z'); at <= NOW; at += DAY) {
    const d = day(at),
      n = 60 + rnd(120);
    usage(d, 'deepseek', 'deepseek-v4-flash', 'draft', n, n * (2400 + rnd(600)));
    usage(d, 'deepseek', 'deepseek-v4-flash', 'review', n, n * (1800 + rnd(400)));
    if (rnd(2)) usage(d, 'gemini', 'gemini-3.8-flash', 'draft', 12 + rnd(30), 30_000 + rnd(30_000));
    if (rnd(2)) usage(d, 'xai', 'grok-4.7', 'draft', 8 + rnd(25), 25_000 + rnd(30_000));
    usage(d, 'fish', 's2.1-pro', 'speech', n, 0, n * (260 + rnd(80)));
    if (rnd(2)) usage(d, 'fish', 'drama-3', 'speech', 10 + rnd(30), 0, (10 + rnd(30)) * 280);
  }

  // Per-type spend for every day the counters ran (from 2026-11-03), split from what the ledger charged that day; text and voice.
  store.run("DELETE FROM web_stats_daily WHERE metric='extras_started'");
  store.run(
    "INSERT INTO web_stats_daily(day,metric,character_id,model,value) VALUES ('2026-11-03','extras_started','','',1)",
  );
  const shares: [string, number][] = [
    ['guest', 0.2],
    ['registered', 0.3],
    ['daily_refill', 0.25],
    ['unlimited', 0.15],
    ['test', 0.1],
  ];
  for (let at = STARTED; at <= NOW; at += DAY) {
    const d = day(at);
    for (const [kind, phases] of [
      ['text', ['draft', 'review']],
      ['voice', ['speech']],
    ] as const) {
      const total =
        store.get<{ n: number | null }>(
          `SELECT sum(ledger_charged_micros) n FROM web_provider_usage WHERE day=? AND phase IN (${phases.map(() => '?').join(',')})`,
          d,
          ...phases,
        )?.n ?? 0;
      let left = total;
      shares.forEach(([type, share], i) => {
        const part = i === shares.length - 1 ? left : Math.round(total * share);
        left -= part;
        store.run(
          'INSERT INTO web_stats_spend(day,user_type,kind,calls,charged_micros) VALUES (?,?,?,?,?)',
          d,
          type,
          kind,
          1,
          part,
        );
      });
    }
  }

  await app.listen();
  const { chromium } = loadPlaywright();
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_CHROMIUM ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM } : {}),
    ...(options.cdpPort ? { args: [`--remote-debugging-port=${options.cdpPort}`] } : {}),
  });
  const origin = new URL(config.origin).origin;
  const API = `${origin}/api/web/provider`;
  const admins = new WebAccountAdmin(store, clock, config.origin);
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
  const loginResponse = await context.request.post(`${API}/admin/login`, {
    data: { token: admins.issueLoginGrant().token },
    headers: { origin: config.origin },
  });
  assert.equal(loginResponse.status(), 200);
  const csrf = (await loginResponse.json()).csrf as string;
  const post = async (path: string, data: unknown, ok = true) => {
    const response = await context.request.post(`${API}/admin/${path}`, {
      data,
      headers: { origin: config.origin, 'x-csrf-token': csrf },
    });
    if (ok) assert.ok([200, 201].includes(response.status()), `${path}: ${await response.text()}`);
    return response;
  };

  // ---- jojo gets a saved draft (two sections differ from the published profile) ----
  const detail = await (await post('characters/jojo/detail', {})).json();
  const next = structuredClone(detail.published.profile);
  next.template.version = detail.published.version + 1;
  // A removal and an addition, so 资料改动 has both colours to show.
  next.template.persona = next.template.persona.replace('合成角色，非真实材料', '合成角色，说话更慢一点');
  if (next.template.persona === detail.published.profile.template.persona) next.template.persona += ' 说话更慢一点。';
  next.presentation.welcomes[0]!.text += '（新）';
  // The structured editors have something to show: chips, a text, example pairs and 经历 cards (all existing settings keys).
  next.template.authorCanon = {
    kind: 'author_canon',
    settings: {
      ...(next.template.authorCanon?.settings ?? {}),
      speechStyle: ['温柔', '爱用“嗯”', '不说脏话'],
      dialogueStyle: '短句，不爱解释，偶尔吐槽',
      dialogueExamples: [
        { situation: '日常聊天', player: '你今天好厉害', reply: ['才没有', '哼'] },
        { situation: '熬夜', player: '我再玩十分钟', reply: ['十分钟？你上次说十分钟玩到三点。睡。'] },
      ],
      background: [
        { title: '小时候', text: '在海边的小镇长大，夏天总在码头边写作业。' },
        { title: '高中', text: '加入了游戏社，第一次学会开黑。' },
      ],
    },
  };
  next.presentation.color = OWN_COLOURS.jojo;
  await post('characters/jojo/save', { expectedRevision: null, profile: next });
  // The other two own characters get theirs as a colour-only publication (no 预演 is needed for a colour and nothing else).
  for (const id of ['chen-jimi', 'wei-guagua'] as const) {
    const was = await (await post(`characters/${id}/detail`, {})).json();
    const profile = structuredClone(was.published.profile);
    profile.template.version = was.published.version + 1;
    profile.presentation.color = OWN_COLOURS[id];
    const draft = await (await post(`characters/${id}/save`, { expectedRevision: null, profile })).json();
    await post(`characters/${id}/publish`, {
      requestId: randomUUID(),
      draftRevision: draft.revision,
      profileHash: draft.contentHash,
      acknowledgeReview: true,
    });
  }

  // ---- the full cast, as the draft ----
  const castDoc = JSON.parse(
    JSON.stringify(sampleCastRaw()).replace(
      /"(c\d\d)"/g,
      (_, id: string) => `"${Number(id.slice(1)) <= 3 ? OWN[Number(id.slice(1)) - 1] : id}"`,
    ),
  );
  const draftNow = await (await post('cast/draft', {})).json();
  await post('cast/save', { requestId: randomUUID(), expectedRevision: draftNow.revision, doc: castDoc });

  // ---- a player's first visit creates the principal the synthetic notes belong to; nine notes ----
  const player = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 420, height: 860 } });
  const home = await player.newPage();
  await home.goto(`${origin}/?mode=provider`);
  await home.locator('button:visible').first().waitFor({ timeout: 20_000 });
  await home.waitForTimeout(1200);
  const principal = store.get<{ id: string }>('SELECT id FROM web_principals ORDER BY rowid LIMIT 1')!.id;
  await player.close();
  const notes = [
    [
      'jojo',
      'persona',
      'text',
      '"这把是我 carry 的，你承认吧。"说完又补一句"你也还行"。这一段故意写得很长很长，用来看卡片的文字会不会渐隐而卡片不会变高，也看一行里会不会装不下。',
      'new',
      1,
    ],
    ['jojo', 'speechStyle', 'text', '"网卡了。"然后马上开下一把。', 'new', 0],
    [
      'jojo',
      'dialogueExamples',
      'dialogue',
      { player: '我再玩十分钟', replies: ['十分钟？你上次说十分钟玩到三点。睡。'] },
      'processed',
      0,
    ],
    ['wei-guagua', 'persona', 'text', '装作很凶地问你吃饭没，问完就开始碎碎念。', 'new', 1],
    ['chen-jimi', 'free', 'text', '这句太像客服了，不像他会说的话。', 'archived', 0],
    ['wei-guagua', 'speechStyle', 'text', '口头禅可以加一个"我跟你讲"。', 'new', 0],
    ['jojo', 'interests', 'text', '他小时候在网吧长大，现在还爱打游戏。', 'new', 0],
    ['chen-jimi', 'persona', 'text', '嘴硬心软，被夸的时候会转移话题。', 'processed', 1],
    ['jojo', 'free', 'text', '遇到不懂的梗别装懂。', 'new', 0],
  ] as const;
  notes.forEach(([characterId, field, kind, body, status, star], index) => {
    const id = `note-${index + 1}`;
    store.run(
      `INSERT INTO web_cocreation_submissions(id,character_id,principal_id,request_id,request_hash,created_at,status,starred) VALUES (?,?,?,?,?,?,?,?)`,
      id,
      characterId,
      principal,
      `req-${index}`,
      'a'.repeat(64),
      NOW - (index + 1) * 3_600_000,
      status,
      star,
    );
    store.run(
      `INSERT INTO web_cocreation_answers(submission_id,ordinal,card_id,target_field,kind,text_json) VALUES (?,?,?,?,?,?)`,
      id,
      0,
      'free-1',
      field,
      kind,
      JSON.stringify(body),
    );
  });

  // ---- two more administrators, so 管理员与权限 has people whose permission grid opens below their row ----
  for (const [label, permissions] of [
    ['共创写手 · 小雨', ['characters.read:*', 'cast.read', 'cocreation.read']],
    ['运营 · 阿杰', ['stats.read', 'invites.read', 'points.grant']],
    ['指定角色 · 小林', ['characters.read:jojo', 'characters.edit:jojo', 'cast.read']],
  ] as const)
    await post('members/issue', { requestId: randomUUID(), label, memberId: null, permissions });

  // ---- four invite batches ----
  const batches = [
    { name: '十月朋友', count: 30, tier: { kind: 'daily_refill', dailyAmount: 50, cap: 1000 }, durationDays: null },
    { name: '测试组 · 第二批', count: 10, tier: { kind: 'unlimited' }, durationDays: 30, test: true },
    { name: '共创者', count: 5, tier: { kind: 'daily_refill', dailyAmount: 80, cap: 2000 }, durationDays: null },
    { name: '早鸟', count: 8, tier: { kind: 'unlimited' }, durationDays: null },
  ];
  for (const batch of batches)
    await post('invites/batch-create', { requestId: randomUUID(), redeemBy: null, ...batch });

  return {
    origin,
    API,
    store,
    config,
    clock,
    browser,
    context,
    csrf,
    post,
    admins,
    root,
    /** Leaves one note (the "one remaining card" case) or restores nothing else; returns the notes kept. */
    keepOneNote() {
      store.run("DELETE FROM web_cocreation_answers WHERE submission_id<>'note-1'");
      store.run("DELETE FROM web_cocreation_submissions WHERE id<>'note-1'");
    },
    async close() {
      await browser.close();
      await app.close?.();
    },
  };
}

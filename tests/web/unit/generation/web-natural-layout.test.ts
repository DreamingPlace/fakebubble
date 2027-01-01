import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { TextGenerationRequest, TodayContext } from '../../../../packages/contracts/index.ts';
import type { CastRequestContext, CastView } from '../../../../packages/contracts/web-cast.ts';
import { compileCastView, compileFullView } from '../../../../apps/server/cast/cast-compile.ts';
import { castDigest } from '../../../../apps/server/cast/cast-store.ts';
import {
  CAST_SELECT_TURNS,
  castSelectFingerprint,
  castViewOf,
  emptyPicked,
  pickCastItems,
  selectCastView,
  unionPicked,
} from '../../../../apps/server/cast/cast-select.ts';
import { castPromptHash } from '../../../../apps/server/generation/cast-prompt.ts';
import { PROMPTS_V8 } from '../../../../apps/server/generation/writer-prompts.generated.ts';
import { PROMPTS_NATURAL } from '../../../../apps/server/generation/natural-prompts.generated.ts';
import { DeepSeekTextGenerator } from '../../../../apps/server/generation/deepseek.ts';
import { SEED_CHARACTER_PROMPT } from '../../../../apps/server/generation/seed-prompt.ts';
import {
  PROFILE_CARD_HEAD,
  PROFILE_EXAMPLES_HEAD,
  canonWithoutProfile,
  profileCardBlock,
} from '../../../../apps/server/generation/writer-profile.ts';
import { memesBlock } from '../../../../apps/server/generation/writer-memes.ts';
import {
  WRITER_BATCH_NOTE,
  WRITER_TODAY_NOTE,
  WRITER_NATURAL_GUARD_SHA256,
  WRITER_NATURAL_LAYOUT_SHA256,
  naturalGuardHash,
  naturalLayoutFingerprint,
  naturalLayoutHash,
  parseDraft,
  writerDraftMessages,
  writerGuardMessages,
  type WriterDraft,
} from '../../../../apps/server/generation/writer-v8.ts';
import { renderNaturalPromptsModule, renderWriterPromptsModule } from '../../../../scripts/build-prompts.ts';
import { rehearsalRequest, type RehearsalFrozen } from '../../../../apps/server/characters/web-rehearsal-request.ts';
import { textRequest } from '../../../text-fixtures.ts';
import { SAMPLE_NAMES, sampleCast, sampleId } from '../../fixtures/cast-sample.ts';

const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// ---- fixtures: the fifteen characters of the sample cast, each with her own persona, 核心卡, examples and names -------------------

const DOC = sampleCast();
const FULL = SAMPLE_NAMES.map((_, i) => compileFullView(DOC, sampleId(i)));
const contextOf = (view: CastView): CastRequestContext => ({
  version: 7,
  digest: castDigest(JSON.stringify(view)),
  promptHash: castPromptHash(),
  view,
});
const canonOf = (i: number) => ({
  kind: 'author_canon',
  settings: {
    speechStyle: `短句，第${i}号的口头禅是「真的假的」。`,
    humorStyle: '冷幽默，爱自嘲。',
    ...(i % 3 === 0 ? { neverSay: '不说脏话。' } : {}),
    dialogueStyle: '一次一两句。',
    boundaries: { 知道但不会说出口的事: `第${i}号小时候搬过三次家` },
    profileFacts: [`喜欢第${i}种口味的冰淇淋`],
    dialogueExamples: [
      { situation: '日常闲聊', player: '在干嘛', reply: [`刚练完舞${i}`] },
      { situation: '抱怨', player: '好累啊', reply: ['那就歇会儿'] },
      { situation: '分享日常', player: '我今天吃了火锅', reply: ['好吃吗'] },
      { situation: '未分类', player: '早', reply: ['早啊'] },
    ],
  },
});
const rosterOf = (view: CastView) =>
  view.others
    .filter((other) => SAMPLE_NAMES.includes(other.name))
    .map(({ name, aliases, oneLiner }) => ({
      name,
      aliases: aliases.slice(0, 12),
      oneLiner: [...oneLiner].slice(0, 100).join(''),
    }));
const BASE = textRequest();
const message = (id: string, authorKind: 'player' | 'character', text: string, at: number, extra = {}) => ({
  ...BASE.messages[0]!,
  id,
  authorKind,
  authorId: authorKind === 'player' ? 'text-player' : 'character',
  text,
  createdAt: at,
  ...extra,
});
const PLAYER_LINES = [
  '今天和{mate}一起排练了，好累',
  '晚上吃了火锅，超辣',
  '你还记得上次那个暗号吗',
  '说真的，我在考虑要不要辞职',
  '哈哈你这人真有意思',
  '有点难过，想哭',
];
/** Turn `turn` (1–6) of one conversation with character `i`: every earlier line and her replies, then the new one. */
const conversation = (i: number, turn: number) => {
  const mate = SAMPLE_NAMES[(i + 1) % 15]!;
  const lines: ReturnType<typeof message>[] = [];
  for (let k = 1; k <= turn; k++) {
    const at = BASE.now + (k - 1) * 120_000;
    lines.push(
      message(k === turn ? 'question-1' : `p${k}`, 'player', PLAYER_LINES[k - 1]!.replace('{mate}', mate), at),
    );
    if (k < turn) lines.push(message(`c${k}`, 'character', `嗯嗯，第${k}句回复`, at + 5_000));
  }
  return { messages: lines, now: BASE.now + (turn - 1) * 120_000 + 4_000 };
};
/** One 新+档案 request of character `i` (no switch): her template, the full cast view, the roster, her names, turn one. */
function seeded(i: number, over: Record<string, unknown> = {}): TextGenerationRequest {
  const { relationship: _drop, ...base } = BASE;
  const id = sampleId(i),
    name = SAMPLE_NAMES[i]!;
  return {
    ...base,
    ...conversation(i, 1),
    scope: { ...base.scope, characterId: id },
    writer: 'v8',
    writerProfile: true,
    character: {
      ...base.character,
      id,
      name,
      persona: `${name}，二十岁，舞团练习生，第${i}号。`,
      authorCanon: canonOf(i),
      ...(i % 4 === 0 ? { seed: true } : {}),
    },
    cast: contextOf(FULL[i]!),
    roster: rosterOf(FULL[i]!),
    ownNames: [{ text: name, kind: '自称', attitude: 'likes' }],
    ...over,
  } as TextGenerationRequest;
}
const BIRTHDAY: TodayContext = {
  selfBirthday: { offsetDays: 0 },
  teammateBirthdays: [{ name: SAMPLE_NAMES[1]!, offsetDays: 1 }],
  calendarEvents: [{ name: '中秋', tier: 'major', offsetDays: 1 }],
};
const MEME_HITS = [{ term: '松弛感', meaning: '放松自在', level: 'use' }];
/** The request variants the off-path golden covers (everything a 新 / 新+档案 / 新+档案+梗 request can carry). */
const variants = (): Record<string, [TextGenerationRequest, Parameters<typeof writerDraftMessages>[1]]> => {
  const { relationship: _drop, ...plain } = BASE;
  const zero = seeded(0);
  return {
    plainV8: [{ ...plain, writer: 'v8' } as TextGenerationRequest, undefined],
    ...Object.fromEntries(SAMPLE_NAMES.map((_, i) => [`seeded${i}`, [seeded(i), 'deepseek']])),
    gemini: [zero, 'gemini'],
    xai: [zero, 'xai'],
    byok: [zero, 'anthropic'],
    none: [zero, undefined],
    voice: [seeded(0, { deliveryMode: 'voice', voiceDirections: true }), 'deepseek'],
    noCast: [seeded(1, { cast: undefined }), 'deepseek'],
    noProfile: [seeded(2, { writerProfile: undefined }), 'deepseek'],
    memes: [seeded(3, { writerMemes: true, memeHits: MEME_HITS }), 'deepseek'],
    batch: [
      seeded(4, {
        messages: [
          message('m0', 'player', '在吗', BASE.now - 1_000),
          message('question-1', 'player', '好累', BASE.now),
        ],
        requiredMessageIds: ['m0', 'question-1'],
      }),
      'deepseek',
    ],
    quote: [
      seeded(5, {
        messages: [
          message('question-1', 'player', '你刚才说的那个', BASE.now, {
            replyTo: {
              id: 'c0',
              authorKind: 'character',
              authorId: 'character',
              text: '旧话',
              delivery: 'text',
            },
          }),
        ],
      }),
      'deepseek',
    ],
    rest: [
      seeded(6, {
        ...conversation(6, 6),
        recentAims: ['被接住', '心动'],
        opening: { text: '嗨，你来啦', context: '刚下课' },
        chatReset: { at: BASE.now - 50_000, by: '经纪人' },
      }),
      'gemini',
    ],
  };
};

/** Taken on origin/main (before the four-layer layout existed) with the variants above, `writerDraftMessages` as it was. */
const OFF_GOLDEN: Record<string, string> = {
  plainV8: 'e379b95c3092e443f77c90dd15c9fd738f2e3368d6fbd580617b584825d3d6ad',
  seeded0: '9b53a60488edfe550df8dd8e6bd52809aa2fd233f82efa3ea0292c66493ea9c5',
  seeded1: 'a6638c013ce82f7f83b827f44d62265f4b8000edda329b3da6af9a0298bba287',
  seeded2: '3ef3a423d508f1ea14463b78d78f5354413a7ae8a7ce2859a150919a294f634c',
  seeded3: 'ae7490e1bff47ae1d8f2c1b01e6fe677cd7566ddc6055312139b678b56a01d89',
  seeded4: 'ed8f9e9132ab4fc7ed0208556c3951d209bfe86310cbce0378a13f8d3cb523a3',
  seeded5: 'b42f53c60755640b48f26227e3b3db264f24cd4721c33448ad8ff59af1c7600c',
  seeded6: 'e25b8568e92da32fabf86a4a8ae0dd256c6426b9923ea302eb313d5abfeeaffa',
  seeded7: '45fa60958548d3b56620f740f963b70742f4f6bcc9d29fdeb82d7812db7beb90',
  seeded8: 'e6392767f170bb0e305a68af7508e453a67c841dc998e11937b1fff42c6d2b07',
  seeded9: '5328afa1b19db35c6831b9f56cce4ce8211fcf0afdced548f32aff7afe270e06',
  seeded10: 'b9fefd033578a9df6c0c2080b9f7d472eabc2b3670f5f6f83e59079648c0daf1',
  seeded11: '1f99d549555024f6a78d7be2440619cc6ebc6c9a166e6e5c9edec90c1c94b430',
  seeded12: '720d60c2e16d78addff625691bddfcaca7829684df0d3ebca451fe5ee702ce87',
  seeded13: 'a4d7548752279de1e6923565a2f20f6f65088f351692ee4483d85c95ae1f17d3',
  seeded14: '71f256d7d89ffbd47a1c1598334d1a02dc135edfc70f91ca1d2fefd9b9e9845e',
  gemini: '74eefc604dcc4449d97beb7ee89026b754a7b6f85d3f46d42d454e6addca9a25',
  xai: '01665fb1158202704ac1b6671a2252329164248884c61b4774fbb37334df0e8d',
  byok: '7612ad4119cf10a08b2d09ab5b8ad4937d79b8dee2019feafb072b26179a415b',
  none: '7612ad4119cf10a08b2d09ab5b8ad4937d79b8dee2019feafb072b26179a415b',
  voice: 'df50509c26d114fc2a52a02f18ffcb1ef2f3c18054f676ece4724d8c8841ddd1',
  noCast: '84470ea366ec77331a4a857f3308ef8bd74347d52f013410e1f69a160e42099f',
  noProfile: '539ef694107ee01075824f17b6514323ac15606191cdd8032cc52f9deb4ba892',
  memes: 'b481d27cfa6709aab3c34cc56d2b83d57be56db439b0afa58e5886ffe06ee99b',
  batch: '9905e647341de25eedd908ec73f4c4eb68622cdf274b6e75120926a58600adeb',
  quote: 'f4681bbd3d1aac28c4458f99c803a38779b88e5114b1378c247d7f97fdd77ded',
  rest: '59f71a17b3b986c98ec551607fdc26dc925b2a35864e68a350843d750fedfc8e',
};

test('without naturalWriter every writer draft is byte-identical to main', () => {
  const got = Object.fromEntries(
    Object.entries(variants()).map(([name, [request, provider]]) => [
      name,
      sha(writerDraftMessages(request, provider)),
    ]),
  );
  assert.deepEqual(got, OFF_GOLDEN);
});

// ---- the rehearsal --------------------------------------------------------------------------------------------------------------

const COLUMNS = ['deepseek', 'deepseek-v8', 'deepseek-v8p', 'deepseek-v8m'];
const REHEARSAL_LINES = PLAYER_LINES.map((line) => line.replace('{mate}', SAMPLE_NAMES[1]!));
const poolOf = (view: CastView, players: readonly string[]) => {
  let picked = emptyPicked();
  players.forEach((_, at) => {
    picked = unionPicked(picked, pickCastItems(view, players.slice(Math.max(0, at - 2), at + 1).reverse()));
  });
  return contextOf(castViewOf(view, picked));
};
const frozenRun = (over: Partial<RehearsalFrozen> = {}): RehearsalFrozen => {
  const template = seeded(0).character;
  return {
    template,
    opening: { text: '嗨，你来啦', context: '刚下课' },
    roster: rosterOf(FULL[0]!),
    ownNames: [{ text: SAMPLE_NAMES[0]!, kind: '自称', attitude: 'likes' }],
    cast: contextOf(compileCastView(DOC, sampleId(0))),
    castPool: poolOf(FULL[0]!, REHEARSAL_LINES),
    memeOff: [],
    baseAt: BASE.now,
    ...over,
  };
};
/** Every column's request for turns 1–3 of a run frozen as given. */
const rehearsalRequests = (frozen: RehearsalFrozen) =>
  Object.fromEntries(
    COLUMNS.map((model) => [
      model,
      [1, 2, 3].map((turn) =>
        rehearsalRequest(frozen, 'run', model, turn, REHEARSAL_LINES, [['嗯'], ['好呀', '然后呢']], ['被接住']),
      ),
    ]),
  );
const { castPool: _pool, ...WITHOUT_POOL } = frozenRun();

/** Taken on origin/main: every column of a run with a castPool, and of an older run that froze none. */
const REHEARSAL_GOLDEN: Record<string, Record<string, string>> = {
  pooled: {
    deepseek: '5071ac8e44af7ecb6d87946eedc43b857fc87bcbf63a91d296c0fe787741fff4',
    'deepseek-v8': '57ccf7be963c50f5f89827709aa48a6dbe971bc35ebf0dbbae597b6886ad5327',
    'deepseek-v8p': '84c01f5ca26a5f738200bb917d13660b904ca387574e4b7e3c24948c7b7108f7',
    'deepseek-v8m': '1a5f1de1ebe202fc3fb155c2aae38c7943761326d5ebef87db6525380a04c8d5',
  },
  older: {
    deepseek: '5071ac8e44af7ecb6d87946eedc43b857fc87bcbf63a91d296c0fe787741fff4',
    'deepseek-v8': '57ccf7be963c50f5f89827709aa48a6dbe971bc35ebf0dbbae597b6886ad5327',
    'deepseek-v8p': '84c01f5ca26a5f738200bb917d13660b904ca387574e4b7e3c24948c7b7108f7',
    'deepseek-v8m': '95b93c5415f888f925c55861e5d7e067b446334007476fcb81deef79b6c920a4',
  },
};

test('without naturalWriter every rehearsal column sends the request it sent on main', () => {
  const hashes = (frozen: RehearsalFrozen) =>
    Object.fromEntries(Object.entries(rehearsalRequests(frozen)).map(([model, list]) => [model, sha(list)]));
  assert.deepEqual(
    {
      pooled: hashes(frozenRun()),
      older: hashes(WITHOUT_POOL as RehearsalFrozen),
    },
    REHEARSAL_GOLDEN,
  );
});

// ---- the natural path ----------------------------------------------------------------------------------------------------------

const natural = (i: number, over: Record<string, unknown> = {}) => seeded(i, { naturalWriter: true, ...over });
const draft = (request: TextGenerationRequest, provider: Parameters<typeof writerDraftMessages>[1] = 'deepseek') => {
  const [system, user] = writerDraftMessages(request, provider);
  return {
    system: system!.content,
    user: JSON.parse(user!.content) as Record<string, unknown>,
    raw: user!.content,
  };
};
const playersOf = (request: TextGenerationRequest) =>
  request.messages
    .filter((m) => m.authorKind === 'player')
    .map((m) => m.text)
    .reverse()
    .slice(0, CAST_SELECT_TURNS);
/** The natural draft's addenda: each model has its own copy. */
const NATURAL_ADDENDA = {
  deepseek: PROMPTS_NATURAL.naturalAddendumDeepseek,
  gemini: PROMPTS_NATURAL.naturalAddendumGemini,
  xai: PROMPTS_NATURAL.naturalAddendumGrok,
};
/** The site-wide part (L1) of a request that carries a cast, spelled out from its parts. */
const siteWide = (world: CastView['world'], provider: keyof typeof NATURAL_ADDENDA = 'deepseek') =>
  `${PROMPTS_NATURAL.naturalWriter}\n${NATURAL_ADDENDA[provider]}\n\n${PROMPTS_NATURAL.naturalLayout}\n${PROMPTS_V8.castContext}\n` +
  `${PROMPTS_NATURAL.naturalCastLayout}\n\n共享世界观（world，JSON）：${JSON.stringify(world)}`;
const personaAt = (system: string, request: TextGenerationRequest) =>
  system.indexOf(`\n\n你是${request.character.name}。\n${request.character.persona}`);

test('the two layout notes are their own pinned files, built into the natural module; PROMPTS_V8 and the guard pin are unchanged', () => {
  for (const [file, key, length] of [
    ['natural-layout.md', 'naturalLayout', 177],
    ['natural-cast-layout.md', 'naturalCastLayout', 182],
  ] as const) {
    const text = readFileSync(new URL(`../../../../prompts/v8/${file}`, import.meta.url), 'utf8');
    assert.equal(text, `${PROMPTS_NATURAL[key]}\n`, file);
    assert.equal([...PROMPTS_NATURAL[key]].length, length, file);
    assert.ok(renderNaturalPromptsModule().includes(JSON.stringify(PROMPTS_NATURAL[key])));
    assert.ok(!renderWriterPromptsModule().includes(JSON.stringify(PROMPTS_NATURAL[key])));
    assert.ok(!(key in PROMPTS_V8));
  }
  assert.deepEqual(naturalLayoutFingerprint(), [
    'b1_4layer_v1',
    PROMPTS_NATURAL.naturalLayout,
    PROMPTS_NATURAL.naturalCastLayout,
    PROMPTS_NATURAL.naturalWriter,
    NATURAL_ADDENDA,
    PROMPTS_NATURAL.naturalCardHead,
    PROMPTS_NATURAL.naturalExamplesHead,
    { self: '你', player: '对方' },
    castSelectFingerprint(),
  ]);
  assert.equal(naturalLayoutHash(), WRITER_NATURAL_LAYOUT_SHA256);
  assert.equal(WRITER_NATURAL_LAYOUT_SHA256, '6784888e6ad6a1d0233644be7e53ef1151f839116f704e38cb24b29ace247cfc');
  assert.equal(naturalGuardHash(), WRITER_NATURAL_GUARD_SHA256);
  assert.equal(WRITER_NATURAL_GUARD_SHA256, '478cff210b5482bcce3a0f4ead636a24becf1115b40e9ad78dc70468a94e0acd');
});

test('natural: still two messages; system is the site-wide rules then her own settings, in exactly this order', () => {
  for (const i of [0, 1]) {
    const request = natural(i);
    const messages = writerDraftMessages(request, 'deepseek');
    assert.deepEqual(
      messages.map((m) => m.role),
      ['system', 'user'],
    );
    const view = selectCastView(request.cast!.view, playersOf(request));
    const canon = canonWithoutProfile(request.character.authorCanon as { settings?: unknown });
    const card = profileCardBlock(request.character.authorCanon, PROMPTS_NATURAL.naturalCardHead);
    assert.ok(card.length > 0);
    assert.equal(
      messages[0]!.content,
      siteWide(view.world) +
        (i === 0 ? `\n\n${SEED_CHARACTER_PROMPT}` : '') +
        `\n\n共享世界角色静态设定（staticCast，JSON）：${JSON.stringify({ self: view.self, others: view.others, relations: view.relations })}` +
        `\n\n你自己的名字和别人对你的叫法（ownNames，JSON：kind是类型，attitude是你对它的态度，likes喜欢、ok可以、dislikes不喜欢）：${JSON.stringify(request.ownNames)}` +
        `\n\n作者设定（JSON）：${JSON.stringify(canon)}` +
        `\n\n你是${request.character.name}。\n${request.character.persona}` +
        `\n\n${card}`,
    );
  }
  // the gemini addendum and the voice directions stay where they are in the rules; a BYOK provider gets no addendum
  const voice = draft(natural(2, { deliveryMode: 'voice', voiceDirections: true }), 'gemini').system;
  assert.ok(
    voice.startsWith(
      `${PROMPTS_NATURAL.naturalWriter}\n${NATURAL_ADDENDA.gemini}${PROMPTS_V8.writerDirections}\n\n${PROMPTS_NATURAL.naturalLayout}\n`,
    ),
  );
  assert.ok(
    draft(natural(2), 'anthropic').system.startsWith(
      `${PROMPTS_NATURAL.naturalWriter}\n\n${PROMPTS_NATURAL.naturalLayout}\n`,
    ),
  );
  // the switch rides on 新+档案 only
  assert.throws(() => writerDraftMessages(natural(3, { writerProfile: undefined }), 'deepseek'), {
    code: 'WRITER_V8_REQUIRED',
  });
});

test('natural: the user JSON is the session and the history, then what this turn decides; no top-level cast', () => {
  const request = natural(6, {
    ...conversation(6, 6),
    recentAims: ['被接住', '心动'],
    opening: { text: '嗨，你来啦', context: '刚下课' },
    chatReset: { at: BASE.now - 50_000, by: '经纪人' },
    requiredMessageIds: ['p5', 'question-1'],
    writerMemes: true,
    memeHits: MEME_HITS,
    todayContext: BIRTHDAY,
  });
  const { system, user } = draft(request);
  assert.deepEqual(Object.keys(user), [
    'age',
    'relationshipContext',
    'playerIntroduction',
    'playerFacts',
    'memories',
    'memoryCorrections',
    'sceneContext',
    'opening',
    'chatReset',
    'shortTermTurns',
    'messages',
    'castDynamic',
    'pickedExamples',
    'memes',
    'batchNote',
    'todayNote',
    'recentAims',
    'todayContext',
    'characterTimeZone',
    'characterLocalTime',
    'localWeekday',
  ]);
  const view = selectCastView(request.cast!.view, playersOf(request));
  assert.deepEqual(user.castDynamic, {
    groups: view.groups,
    stories: view.stories,
    memes: view.memes,
  });
  assert.equal(user.memes, memesBlock(request.memeHits));
  assert.equal(user.batchNote, WRITER_BATCH_NOTE);
  assert.equal(user.todayNote, WRITER_TODAY_NOTE);
  assert.deepEqual(user.todayContext, BIRTHDAY);
  assert.equal(typeof user.pickedExamples, 'string');
  assert.ok((user.pickedExamples as string).length > 0);
  // the same context the off path sends, field for field, but for the cast (split into the three layers)
  const { naturalWriter: _switch, ...offRequest } = request;
  const off = JSON.parse(writerDraftMessages(offRequest as TextGenerationRequest, 'deepseek')[1]!.content) as Record<
    string,
    unknown
  >;
  for (const key of Object.keys(user).filter((key) => key in off)) assert.deepEqual(user[key], off[key], key);
  assert.ok('cast' in off && !('cast' in user));
  // what moved to the user JSON is no longer in the system message
  for (const moved of [user.pickedExamples as string, user.memes as string, WRITER_BATCH_NOTE, WRITER_TODAY_NOTE])
    assert.ok(!system.includes(moved));
  // a quote alone also brings the batch note; a single plain message brings none of the optional keys
  const quoted = draft(
    natural(5, {
      messages: [
        message('question-1', 'player', '你刚才说的那个', BASE.now, {
          replyTo: {
            id: 'c0',
            authorKind: 'character',
            authorId: 'character',
            text: '旧话',
            delivery: 'text',
          },
        }),
      ],
    }),
  ).user;
  assert.equal(quoted.batchNote, WRITER_BATCH_NOTE);
  const bare = draft(
    natural(7, {
      character: { ...natural(7).character, authorCanon: undefined },
    }),
  ).user;
  for (const key of [
    'opening',
    'chatReset',
    'pickedExamples',
    'memes',
    'batchNote',
    'todayNote',
    'recentAims',
    'todayContext',
  ])
    assert.ok(!(key in bare), key);
});

test('natural: a birthday and an ordinary day give the same L1 and L2 bytes; the day lives in the user JSON only', () => {
  for (let i = 0; i < 15; i++)
    for (const over of [{}, { requiredMessageIds: ['p1', 'question-1'], ...conversation(i, 2) }]) {
      const ordinary = draft(natural(i, over));
      for (const day of [
        BIRTHDAY,
        { calendarEvents: [{ name: '七夕', tier: 'fun', offsetDays: 0 }] },
      ] as TodayContext[]) {
        const special = draft(natural(i, { ...over, todayContext: day }));
        assert.equal(special.system, ordinary.system, SAMPLE_NAMES[i]);
        assert.ok(!special.system.includes(WRITER_TODAY_NOTE));
        assert.equal(special.user.todayNote, WRITER_TODAY_NOTE);
        assert.deepEqual(special.user.todayContext, day);
        // everything but the two keys is the ordinary day's user JSON
        const { todayNote: _note, todayContext: _day, ...rest } = special.user;
        assert.deepEqual(rest, ordinary.user);
        assert.deepEqual(Object.keys(rest), Object.keys(ordinary.user));
      }
      assert.ok(!('todayNote' in ordinary.user) && !('todayContext' in ordinary.user));
    }
  // the off path still ends its system message with the words on such a day
  const off = writerDraftMessages(seeded(0, { todayContext: BIRTHDAY }), 'deepseek')[0]!.content;
  assert.ok(off.endsWith(`\n\n${WRITER_TODAY_NOTE}`));
});

test('natural: L1 is the same bytes for all fifteen characters; their own settings start right after it', () => {
  const prefix = siteWide(FULL[0]!.world);
  const systems = SAMPLE_NAMES.map((_, i) => draft(natural(i)).system);
  for (const [i, system] of systems.entries()) {
    assert.ok(system.startsWith(prefix), SAMPLE_NAMES[i]);
    assert.ok(
      system.slice(prefix.length).startsWith(i % 4 === 0 ? `\n\n${SEED_CHARACTER_PROMPT}` : '\n\n共享世界角色静态设定'),
      SAMPLE_NAMES[i],
    );
  }
  assert.equal(new Set(systems.map((system) => system.slice(0, prefix.length))).size, 1);
  assert.equal(new Set(systems).size, 15);
});

test('natural: editing the persona keeps everything through the canon; editing the 核心卡 keeps the persona too', () => {
  for (let i = 0; i < 15; i++) {
    const request = natural(i);
    const { system } = draft(request);
    const persona = personaAt(system, request);
    const cardAt = system.indexOf(`\n\n${PROMPTS_NATURAL.naturalCardHead}`);
    assert.ok(
      persona > system.indexOf('作者设定（JSON）') &&
        cardAt > persona &&
        system.endsWith(profileCardBlock(request.character.authorCanon, PROMPTS_NATURAL.naturalCardHead)),
    );
    const edited = draft({
      ...request,
      character: {
        ...request.character,
        persona: `${request.character.persona}又改了一句。`,
      },
    }).system;
    assert.equal(edited.slice(0, persona), system.slice(0, persona));
    assert.notEqual(edited, system);
    const canon = request.character.authorCanon!;
    for (const field of ['speechStyle', 'humorStyle', 'neverSay', 'dialogueStyle']) {
      const card = draft({
        ...request,
        character: {
          ...request.character,
          authorCanon: {
            ...canon,
            settings: { ...canon.settings, [field]: '改过的一句。' },
          },
        },
      }).system;
      assert.equal(card.slice(0, cardAt), system.slice(0, cardAt), field);
      assert.notEqual(card, system, field);
    }
  }
});

test('natural: editing the tagged examples, and turns one to six of a conversation, keep the whole system message', () => {
  for (let i = 0; i < 15; i++) {
    const request = natural(i);
    const { system } = draft(request);
    const canon = request.character.authorCanon!;
    const examples = draft({
      ...request,
      character: {
        ...request.character,
        authorCanon: {
          ...canon,
          settings: {
            ...canon.settings,
            dialogueExamples: [
              {
                situation: '日常闲聊',
                player: '吃了吗',
                reply: ['吃了，你呢'],
              },
              { situation: '未分类', player: '早', reply: ['早啊'] },
            ],
          },
        },
      },
    });
    assert.equal(examples.system, system);
    const turns = [1, 2, 3, 4, 5, 6].map((turn) =>
      draft(
        natural(i, {
          ...conversation(i, turn),
          recentAims: turn > 1 ? ['被接住'] : undefined,
        }),
      ),
    );
    for (const turn of turns) assert.equal(turn.system, system);
    // the history only grows at the end of the messages; the per-turn tail comes after it
    for (let t = 1; t < 6; t++) {
      const before = turns[t - 1]!.user.messages as { id: string }[];
      const after = turns[t]!.user.messages as { id: string }[];
      assert.deepEqual(
        after.slice(0, before.length - 1).map((m) => m.id),
        before.slice(0, -1).map((m) => m.id),
      );
    }
  }
});

test('natural without a cast: no world and no static cast, the roster stays and nothing else moves', () => {
  const request = natural(1, { cast: undefined });
  const { system, user } = draft(request);
  assert.ok(
    system.startsWith(
      `${PROMPTS_NATURAL.naturalWriter}\n${NATURAL_ADDENDA.deepseek}\n\n${PROMPTS_NATURAL.naturalLayout}\n\n`,
    ),
  );
  assert.ok(!system.includes(PROMPTS_V8.castContext) && !system.includes(PROMPTS_NATURAL.naturalCastLayout));
  assert.ok(!system.includes('共享世界观（world') && !system.includes('共享世界角色静态设定'));
  const roster = `\n\n队友名单（JSON，只有名片）：${JSON.stringify(request.roster!.map(({ name, aliases, oneLiner }) => ({ name, ...(aliases.length ? { aliases } : {}), ...(oneLiner ? { oneLiner } : {}) })))}`;
  assert.ok(system.includes(roster));
  assert.ok(system.indexOf(roster) < system.indexOf('你自己的名字和别人对你的叫法'));
  assert.ok(!('castDynamic' in user) && !('cast' in user));
});

test('natural: the roster is never sent twice; a teammate the cast does not hold still gets her card', () => {
  for (let i = 0; i < 15; i++) {
    const request = natural(i);
    assert.ok(request.roster!.length >= 14);
    const others = new Set(request.cast!.view.others.map((o) => o.name));
    assert.deepEqual(
      request.roster!.filter((card) => !others.has(card.name)),
      [],
      'every roster card is already in the cast',
    );
    assert.ok(!draft(request).system.includes('队友名单（JSON'));
  }
  const newcomer = {
    name: '新来的',
    aliases: ['小新'],
    oneLiner: '刚加入的成员',
  };
  const request = natural(2, { roster: [...natural(2).roster!, newcomer] });
  const { system } = draft(request);
  const block = `\n\n队友名单（JSON，只有名片）：${JSON.stringify([newcomer])}`;
  assert.ok(system.includes(block));
  // it is part of the static cast block, before her names
  assert.ok(system.indexOf('共享世界角色静态设定') < system.indexOf(block));
  assert.ok(system.indexOf(block) < system.indexOf('你自己的名字和别人对你的叫法'));
});

/** Teammate cards that carry a birthday, as the roster freezes them. */
const withBirthdays = (cards: NonNullable<TextGenerationRequest['roster']>) =>
  cards.map((card, at) => ({
    ...card,
    birthday: `${String((at % 12) + 1).padStart(2, '0')}-${String((at % 27) + 1).padStart(2, '0')}`,
  }));
const rosterJson = (cards: unknown) => `\n\n队友名单（JSON，只有名片）：${JSON.stringify(cards)}`;

test('natural: birthdays sit in the stable part with the roster, and L1 and L2 are the same bytes on every day', () => {
  const cards = withBirthdays(natural(1).roster!);
  const days = [
    {},
    { todayContext: BIRTHDAY },
    { todayContext: { calendarEvents: [{ name: '七夕', tier: 'fun', offsetDays: 0 }] } },
    { now: BASE.now + 10 * 86_400_000 },
    { now: BASE.now + 200 * 86_400_000, todayContext: BIRTHDAY },
  ];
  for (const withCast of [false, true]) {
    // with no cast the whole roster is printed; with one, only a teammate it does not hold (here a newcomer)
    const newcomer = { name: '新来的', aliases: ['小新'], oneLiner: '刚加入的成员', birthday: '02-29' };
    const roster = withCast ? [...cards, newcomer] : cards;
    const printed = withCast ? [newcomer] : cards;
    const base = draft(natural(1, { ...(withCast ? {} : { cast: undefined }), roster }));
    assert.ok(base.system.includes(rosterJson(printed)), `cast: ${withCast}`);
    if (!withCast)
      assert.ok(base.system.indexOf(rosterJson(printed)) < base.system.indexOf('你自己的名字和别人对你的叫法'));
    for (const day of days) {
      const other = draft(natural(1, { ...(withCast ? {} : { cast: undefined }), roster, ...day }));
      assert.equal(other.system, base.system, `cast: ${withCast} ${JSON.stringify(day)}`);
    }
    // the birthday is in the stable part only as month and day of the roster, never as a date with a year
    assert.ok(!/\d{4}-\d{2}-\d{2}/.test(base.system));
    assert.ok(!base.raw.includes('"birthday"'), 'the birthday is not in the user JSON');
  }
});

test('natural: a teammate the cast view holds gets no birthday a second time; the view itself carries none', () => {
  const request = natural(2);
  const view = selectCastView(request.cast!.view, playersOf(request));
  for (const other of view.others) assert.ok(!('birthday' in other), `the cast card of ${other.name} has none`);
  const held = new Set(view.others.map((other) => other.name));
  const cards = withBirthdays(request.roster!);
  assert.ok(
    cards.every((card) => held.has(card.name)),
    'the seeded roster is the cast’s own teammates',
  );
  const newcomer = { name: '新来的', aliases: [], oneLiner: '刚加入', birthday: '12-25' };
  const { system } = draft(natural(2, { roster: [...cards, newcomer] }));
  const count = (needle: string) => system.split(needle).length - 1;
  for (const card of cards) assert.equal(count(`"birthday":"${card.birthday}"`), 0, card.name);
  const { aliases: _none, ...printed } = newcomer;
  assert.ok(system.includes(rosterJson([printed])), 'only the newcomer is printed');
  assert.equal(count('"birthday":"12-25"'), 1);
});

test('natural with 新+档案+梗: the memes go to the user JSON, the system message is the 新+档案 one', () => {
  const plain = draft(natural(3));
  const memes = draft(natural(3, { writerMemes: true, memeHits: MEME_HITS }));
  assert.equal(memes.system, plain.system);
  assert.equal(memes.user.memes, memesBlock(MEME_HITS as never));
  assert.ok(!memes.system.includes(memesBlock(MEME_HITS as never)));
  const keys = Object.keys(memes.user);
  assert.ok(
    keys.indexOf('memes') > keys.indexOf('castDynamic') && keys.indexOf('memes') < keys.indexOf('characterTimeZone'),
  );
  // no hit, no key
  assert.ok(!('memes' in draft(natural(3, { writerMemes: true })).user));
});

test('natural: selecting the cast again gives the same view, so a frozen request and a full view send the same bytes', () => {
  for (let i = 0; i < 15; i++)
    for (let turn = 1; turn <= 6; turn++) {
      const request = natural(i, conversation(i, turn));
      const players = playersOf(request);
      const once = selectCastView(FULL[i]!, players);
      assert.deepEqual(selectCastView(once, players), once, `${SAMPLE_NAMES[i]} turn ${turn}`);
      assert.deepEqual(
        writerDraftMessages({ ...request, cast: contextOf(once) }, 'deepseek'),
        writerDraftMessages(request, 'deepseek'),
      );
    }
  // a full view is cut down: what was not selected is not sent
  const big = draft(natural(0));
  assert.ok(
    big.raw.length + big.system.length <
      JSON.stringify(FULL[0]).length + draft(seeded(0)).system.length + draft(seeded(0)).raw.length,
  );
});

test('natural in the rehearsal: a 新+档案 column selects its cast from the pool; 新+档案+梗 is unchanged', () => {
  const on = rehearsalRequests(frozenRun({ naturalWriter: true }));
  const off = rehearsalRequests(frozenRun());
  for (const turn of [0, 1, 2]) {
    const players = REHEARSAL_LINES.slice(0, turn + 1)
      .reverse()
      .slice(0, CAST_SELECT_TURNS);
    const v8p = on['deepseek-v8p']![turn]!;
    const pool = frozenRun().castPool!;
    const view = selectCastView(pool.view, players);
    assert.deepEqual(v8p.cast, {
      ...pool,
      digest: castDigest(JSON.stringify(view)),
      view,
    });
    assert.equal(v8p.naturalWriter, true);
    assert.ok(!('memeHits' in v8p) && !('writerMemes' in v8p));
    for (const model of ['deepseek-v8m', 'deepseek', 'deepseek-v8']) {
      const { naturalWriter: _field, ...rest } = on[model]![turn]!;
      assert.deepEqual(rest, off[model]![turn], `${model} turn ${turn + 1}`);
    }
  }
});

// ---- the natural path's own words ----------------------------------------------------------------------------------------------

/** The rule lines the natural draft has and writer.md does not. */
const NO_CALL = '- 你们是在发文字和语音消息';
const CATCHPHRASE =
  '- 口头禅和语气词是偶尔的习惯，不是每轮都要有；最近几轮刚用过的口头禅或固定开头，接下来几轮别再用，直接说话。';

test('natural rules are writer.md with three lines changed and two added', () => {
  const was = PROMPTS_V8.writer.split('\n'),
    now = PROMPTS_NATURAL.naturalWriter.split('\n').filter((line) => !line.startsWith(NO_CALL) && line !== CATCHPHRASE);
  assert.equal(now.length, was.length, 'a change to writer.md has to be carried into natural-writer.md');
  const changed = now.filter((line, i) => line !== was[i]);
  assert.deepEqual(
    changed.map((line) => line.slice(0, 6)),
    ['- 短就是短', '- 共同经历', '- 对方认真'],
  );
  assert.ok(changed[0]!.includes('对方只是简单一句，回一到两条就够，三条不是默认'));
  assert.ok(changed[1]!.includes('没记录的细节、事件、物件、地点一概不编'));
  assert.ok(changed[1]!.includes('也不裹在“好像/印象里/似乎/记不太清”里说出来'));
  assert.ok(changed[1]!.includes('干脆地说不记得、没印象，或让对方说说看，可以俏皮'));
  assert.ok(!PROMPTS_NATURAL.naturalWriter.includes('像拿不准的人那样答'));
  assert.ok([...PROMPTS_NATURAL.naturalWriter].length < 4000);
});

test('natural rules: after a three-bubble reply the next is one or two, unless the player asked for more, for every provider', () => {
  const cap = '你上一次回了三条，这次就只回一到两条，除非对方要你多说。';
  const length = PROMPTS_NATURAL.naturalWriter.split('\n').find((line) => line.startsWith('- 短就是短'))!;
  // it follows the reasons to say more, so it limits them too
  assert.ok(length.endsWith(`才多说。${cap}每句只说一件事。`), length);
  for (const provider of ['deepseek', 'gemini', 'xai', 'anthropic'] as const)
    assert.equal(draft(natural(2), provider).system.split(cap).length, 2, provider);
  assert.ok(!writerDraftMessages(seeded(2), 'gemini')[0]!.content.includes(cap));
});

test('natural rules: a catchphrase is a habit, not a requirement of every line, for every provider', () => {
  const head = '说话档案（你平时的说话习惯，自然带出来就好，不用每句都贴口头禅）：';
  assert.equal(PROMPTS_NATURAL.naturalCardHead, head);
  assert.equal(PROFILE_CARD_HEAD, '说话档案（你自己说话的方式，每一句都要符合）：');
  for (const provider of ['deepseek', 'gemini', 'xai', 'anthropic'] as const) {
    const { system } = draft(natural(2), provider);
    assert.equal(system.split(`\n${CATCHPHRASE}\n`).length, 2, provider);
    assert.equal(system.split(`\n\n${head}\n- `).length, 2, provider);
    assert.ok(!system.includes(PROFILE_CARD_HEAD), provider);
  }
  const off = writerDraftMessages(seeded(2), 'deepseek')[0]!.content;
  assert.ok(off.includes(`\n\n${PROFILE_CARD_HEAD}\n- `));
  assert.ok(!off.includes(head) && !off.includes(CATCHPHRASE));
});

test('natural rules: messages are never a live line, for every provider', () => {
  const rules = PROMPTS_NATURAL.naturalWriter.split('\n').filter((line) => line.startsWith(NO_CALL));
  assert.equal(rules.length, 1);
  for (const phrase of ['不说、也不暗示正在通话或一直连着', '“别挂”', '“一直讲，一秒都不要断”', '“开着麦”', '走夜路'])
    assert.ok(rules[0]!.includes(phrase), phrase);
  for (const provider of ['deepseek', 'gemini', 'xai', 'anthropic'] as const)
    assert.ok(draft(natural(2), provider).system.includes(rules[0]!), provider);
  assert.ok(!writerDraftMessages(seeded(2), 'deepseek')[0]!.content.includes(NO_CALL));
});

test('natural rules: a claimed past is not confirmed, and 你是AI吗 has no set answer', () => {
  const rules = PROMPTS_NATURAL.naturalWriter;
  assert.ok(rules.includes('对方说得再肯定也不确认（记得、认赌认输、答应兑现或赔礼、接着讲当时怎样，都算确认）'));
  assert.ok(rules.includes('没有固定说法，不套现成句式'));
  assert.ok(!rules.includes('嗯，我是AI'));
  assert.ok(PROMPTS_V8.writer.includes('嗯，我是AI'), 'writer.md is unchanged');
});

test('natural Grok: no line about herself in every reply, and nothing from her last two replies again', () => {
  const system = draft(natural(2), 'xai').system;
  assert.ok(system.startsWith(`${PROMPTS_NATURAL.naturalWriter}\n${PROMPTS_NATURAL.naturalAddendumGrok}\n\n`));
  assert.ok(!system.includes('每次回复里至少有一句是你自己的'));
  for (const phrase of [
    '回复结尾不要带问句',
    '不用每次都交代你此刻在做什么',
    '你最近两次回复里出现过的物件和动作，这次不再提',
  ])
    assert.ok(system.includes(phrase), phrase);
  assert.ok(writerDraftMessages(seeded(2), 'xai')[0]!.content.includes(PROMPTS_V8.writerAddendumGrok));
});

test('natural Gemini: light wit, no interrogating absolutes; the rule on calls is in the shared rules', () => {
  const addendum = PROMPTS_NATURAL.naturalAddendumGemini;
  // The one-question line is kept; the nudge to talk about her own life and news is not, since it kept Gemini at three bubbles.
  const [head, nudge, question] = PROMPTS_V8.writerAddendumGemini.split('\n');
  assert.ok(addendum.startsWith(`${head}\n${question}\n`));
  assert.ok(nudge!.includes('生活和近况') && !addendum.includes('生活和近况'));
  assert.ok(!addendum.includes('通电话'));
  for (const phrase of ['你是不是把哪篇同人看串了', '编的', '翻聊天记录给我看证据'])
    assert.ok(addendum.includes(`“${phrase}”`), phrase);
  for (const phrase of ['不可能', '别装', '必须']) assert.ok(addendum.includes(`“${phrase}”`), phrase);
  assert.ok(draft(natural(2), 'gemini').system.includes(addendum));
  assert.ok(!writerDraftMessages(seeded(2), 'gemini')[0]!.content.includes('同人'));
});

test('natural DeepSeek: the request it is sent carries its own addendum at temperature 1.2; the other path keeps the pinned one', async () => {
  const sent: { temperature: number; messages: { role: string; content: string }[] }[] = [];
  const generator = new DeepSeekTextGenerator({
    apiKey: 'offline-only',
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init!.body)));
      return new Response('{}', { status: 400 });
    },
  });
  const wire = async (request: TextGenerationRequest) => {
    sent.length = 0;
    await assert.rejects(generator.generateAcceptedStages(request, AbortSignal.timeout(5000), async () => {}));
    return sent[0]!;
  };
  const addendum = PROMPTS_NATURAL.naturalAddendumDeepseek;
  // The pinned addendum's line is kept, and one line on tone follows it.
  assert.ok(addendum.startsWith(`${PROMPTS_V8.writerAddendumDeepseek}\n- 像熟人发消息，`));
  assert.equal(addendum.split('\n').length, 3);
  for (const phrase of ['我不评价', '不评判', '说最堵的那句', '要是……可你要是……', '我不往心里去', '属于是'])
    assert.ok(addendum.includes(`“${phrase}”`), phrase);

  const on = await wire(natural(2));
  assert.equal(on.temperature, 1.2);
  assert.ok(on.messages[0]!.content.startsWith(`${PROMPTS_NATURAL.naturalWriter}\n${addendum}\n\n`));
  const off = await wire(seeded(2));
  assert.equal(off.temperature, 1.2, 'the sampling is one value for both paths');
  assert.deepEqual(off.messages, writerDraftMessages(seeded(2), 'deepseek'));
  assert.ok(off.messages[0]!.content.includes(`${PROMPTS_V8.writer}\n${PROMPTS_V8.writerAddendumDeepseek}\n`));
  assert.ok(!off.messages[0]!.content.includes('像熟人发消息'));
});

test('natural: the picked examples are borrowed for rhythm and measure only; the examples themselves are the same', () => {
  const [head, ...body] = (draft(natural(0)).user.pickedExamples as string).split('\n');
  assert.equal(head, PROMPTS_NATURAL.naturalExamplesHead);
  assert.ok(head.includes('只借节奏和分寸') && head.includes('片名歌名、物件和情节一样都不带过来'));
  assert.ok(head.includes('里面的句子一句都不原样再说'));
  assert.ok(body.length > 1);
  const off = writerDraftMessages(seeded(0), 'deepseek')[0]!.content;
  assert.ok(off.includes(`${PROFILE_EXAMPLES_HEAD}\n${body.join('\n')}`));
});

test('natural: a quoted bubble says who wrote it, 你 or 对方; the off path and the guard are as they were', () => {
  const quoting = (authorKind: 'character' | 'player') => {
    const replyTo = {
      id: 'q',
      authorKind,
      authorId: authorKind === 'player' ? 'text-player' : 'character',
      text: '旧话',
      delivery: 'text',
    };
    return natural(5, { messages: [message('question-1', 'player', '就这个', BASE.now, { replyTo })] });
  };
  const authorOf = (request: TextGenerationRequest) =>
    (draft(request).user.messages as { replyTo: { author?: string } }[])[0]!.replyTo.author;
  assert.equal(authorOf(quoting('character')), '你');
  assert.equal(authorOf(quoting('player')), '对方');
  const { naturalWriter: _switch, ...off } = quoting('character');
  assert.ok(!writerDraftMessages(off as TextGenerationRequest, 'deepseek')[1]!.content.includes('"author"'));
  const request = quoting('character');
  const reply = parseDraft({ text: '好' }, request) as WriterDraft;
  assert.ok(!writerGuardMessages(request, reply)[1]!.content.includes('"author"'));
});

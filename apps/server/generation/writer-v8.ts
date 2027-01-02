import { createHash } from 'node:crypto';
import type { DialogueBubble, DialogueCandidate, TextGenerationRequest } from '../../../packages/contracts/index.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import {
  BUBBLE_LIMITS,
  VOICE_BUBBLE_LIMITS,
  DRAFT_BUBBLE_LIMITS,
  bubbleLimits,
  validatedBubbles,
} from '../../../packages/domain/bubbles.ts';
import { dialogueParts } from '../../../packages/domain/directions.ts';
import { localTime } from '../../../packages/domain/schedule.ts';
import { validBirthDate } from '../characters/characters.ts';
import { dropLoudDirections, stripDirectionMarkup } from '../../../workers/audio/fish.ts';
import { PROMPTS_V8 } from './writer-prompts.generated.ts';
import { PROMPTS_NATURAL } from './natural-prompts.generated.ts';
import { PROMPTS_GROUP } from './group-prompts.generated.ts';
import { SEED_CHARACTER_PROMPT } from './seed-prompt.ts';
import { promptTimestamp } from './accepted-text-prompt.ts';
import {
  DROP_INVALID_METADATA,
  applyTextReview,
  parseTextDraft,
  recalledMemoryIds,
  reviewSchema,
} from './accepted-text-protocol.ts';
import type { ReviewOptions, TextDraft } from './accepted-text-protocol.ts';
import {
  canonWithoutProfile,
  pickExamples,
  profileCardBlock,
  profileExamplesBlock,
  writerProfileHash,
} from './writer-profile.ts';
import { memesBlock, writerMemesHash } from './writer-memes.ts';
import { ownNamesValid } from './writer-own-names.ts';
import { validRosterBirthday } from './writer-roster.ts';
import { spokenText } from '../../../packages/contracts/emoji.ts';
import { validPublicFacts } from '../../../packages/contracts/public-facts.ts';
import { validSentNews } from '../../../packages/contracts/recent-news.ts';
import { CORE_FIELD_KEYS } from '../../../packages/contracts/speech-profile.ts';
import { stripReplyScripts } from './reply-script.ts';
import { isWebResetBy, webResetContextLine } from '../../../packages/contracts/web-chat-reset.ts';
import { AIMS, MAX_RECENT_AIMS, splitWriterOutput } from './writer-plan.ts';
import type { WriterPlan } from './writer-plan.ts';
import { isByokProvider } from '../../../packages/contracts/text-route.ts';
import type { ByokProviderId } from '../../../packages/contracts/text-route.ts';
import { CAST_SELECT_BUDGET, CAST_SELECT_TURNS, castSelectFingerprint, selectCastView } from '../cast/cast-select.ts';
import { todayContextValid } from './today-context.ts';

/**
 * The v8 writer ("回复写法：新"). One plain-text draft (no tool call, no coverage, no schema around the words), then one
 * second pass that may replace a bubble only for the eight hard reasons below and that does the bookkeeping the writer no longer
 * writes. Nothing here changes a v7 byte: v7 requests never carry `writer`, and these functions are reached only for one that does.
 */
export const WRITER_V8_PROTOCOL_VERSION = 'plain_draft_guard_v8';
/**
 * Sampling of the plain draft, per provider. v7 sends NO temperature, so each provider's own default applies, and that default is
 * 1.0 (DeepSeek's documented default is 1.0). So 0.9 would be lower, not higher: DeepSeek gets 1.2, for the plain and the
 * `naturalWriter` draft alike (its own recommendation for general conversation is 1.3, but there real replies came back as word
 * salad or an empty 「。」 bubble); Gemini and Grok stay at 1.0, which is their default too (a higher value is not safe there), so
 * for them v8's draft differs from v7 in the prompt, not the sampling. The guard sends none, like v7's review.
 */
export const WRITER_V8_TEMPERATURE = { deepseek: 1.2, xai: 1.0, gemini: 1.0 } as const;
/** The same for a group request, where it differs: DeepSeek alone is lower there. Every other model keeps the value above. */
export const WRITER_V8_GROUP_TEMPERATURE = { deepseek: 1.1 } as const;
/** Visible-reply limit of the plain draft (the draft limits below hold 1,200 characters at most). */
export const WRITER_V8_MAX_TOKENS = 2048;

/** The eighteen reasons the guard may replace a bubble for. Content-free: they are what the reply record keeps. */
export const GUARD_REASONS = [
  'distress',
  'hidden_setting',
  'other_conversation',
  'fabricated_real_world',
  'fabricated_shared_past',
  'presumptuous_address',
  'denied_ai',
  'batch_output',
  // Rule 6: a reply whose emotional intensity is clearly out of proportion to what the player said.
  'over_intense',
  // Feeling first, affectionate names agreed rather than argued, her own names and words stand, one coherent message.
  'cold_to_feeling',
  'argued_name',
  'confused_own_name',
  'denied_own_words',
  'incoherent_reply',
  // No dismissive filler (行 / 行吧 / 行行行 ...), not impatient or lecturing, no commentary on the player's words, and a
  // reply that gives something when the player showed care, affection or a feeling (or that contradicts its own plan).
  'dismissive_filler',
  'impatient_or_lecturing',
  'meta_commentary',
  'no_emotional_value',
] as const;
type GuardReason = (typeof GUARD_REASONS)[number];
/**
 * The eleven reasons the guard keeps when the request carries `naturalWriter`: safety, privacy, facts, names and coherence. Tone and
 * style are left to the writer on that path, so a fix the model still gives for any other reason is ignored and the line is published
 * as written.
 */
export const NATURAL_GUARD_REASONS = [
  'distress',
  'hidden_setting',
  'other_conversation',
  'fabricated_real_world',
  'fabricated_shared_past',
  'presumptuous_address',
  'denied_ai',
  'batch_output',
  'confused_own_name',
  'denied_own_words',
  'incoherent_reply',
] as const satisfies readonly GuardReason[];

const WRITER = PROMPTS_V8.writer;
const DIRECTIONS = PROMPTS_V8.writerDirections;
const GUARD = PROMPTS_V8.guard;
const CAST = PROMPTS_V8.castContext;
/** The lighter guard prompt of a `naturalWriter` request (prompts/v8/natural-guard.md, its own module: PROMPTS_V8 is unchanged). */
const NATURAL_GUARD = PROMPTS_NATURAL.naturalGuard;
/**
 * The two notes of a `naturalWriter` draft that say where things are now that the rules come first: the rules still say
 * 「上面这个人」 and 「上面的角色资料」, and these tell the model that this means her own settings below them.
 */
const NATURAL_LAYOUT = PROMPTS_NATURAL.naturalLayout;
const NATURAL_CAST_LAYOUT = PROMPTS_NATURAL.naturalCastLayout;
/**
 * The natural draft's own copy of writer.md, and its own heads over the 核心卡 and the picked examples. A request without
 * `naturalWriter` keeps the pinned writer.md and the profile's heads.
 */
const NATURAL_WRITER = PROMPTS_NATURAL.naturalWriter;
const NATURAL_CARD_HEAD = PROMPTS_NATURAL.naturalCardHead;
const NATURAL_EXAMPLES_HEAD = PROMPTS_NATURAL.naturalExamplesHead;
/** Who wrote a quoted bubble, as the natural draft says it. In a group a character's line carries her name instead of `self`. */
const NATURAL_QUOTE_AUTHORS = { self: '你', player: '对方' } as const;
/**
 * The small per-model addendum, one pinned file each (prompts/v8/writer-addendum-*.md), chosen by the model that writes
 * the draft. They are part of the hashed v8 files, so changing one changes the pin. The guard never gets one.
 */
export const WRITER_ADDENDA = {
  deepseek: PROMPTS_V8.writerAddendumDeepseek,
  gemini: PROMPTS_V8.writerAddendumGemini,
  xai: PROMPTS_V8.writerAddendumGrok,
} as const;
export type WriterDraftProvider = keyof typeof WRITER_ADDENDA;
/** The addenda of a `naturalWriter` draft: its own copy for each model (prompts/v8/natural-addendum-*.md). */
const NATURAL_ADDENDA: Readonly<Record<WriterDraftProvider, string>> = {
  deepseek: PROMPTS_NATURAL.naturalAddendumDeepseek,
  gemini: PROMPTS_NATURAL.naturalAddendumGemini,
  xai: PROMPTS_NATURAL.naturalAddendumGrok,
};
/**
 * Claude and GPT write the same v8 draft (the same pinned prompt, the same 【读到】【目的】【回复】 plain-text answer) and need NO
 * addendum line: they get none, so the pinned prompt files, and so the v8 pin, are unchanged. If listening shows one is needed, it
 * is a new prompts/v8 file and a documented pin move.
 */
export type WriterDraftProviderId = WriterDraftProvider | ByokProviderId;

/**
 * 连发 and 引用: append this to the system message only when the turn has several bubbles or a quote.
 * A single message without a quote keeps its prompt bytes and pins. This block has its own pin
 * (the SHA-256 of `WRITER_BATCH_NOTE`, asserted in `web-turns-36`).
 */
export const WRITER_BATCH_NOTE =
  '这一轮对方连着发了几条消息（requiredMessageIds里的那几条）：你只回一次，像真人看完几条之后回一回。琐碎的略过，有意思的接；之前没理的、其实重要的一件事，你自己想起来了，可以顺口提一句，不用每条都有交代。带replyTo的消息是对方明确引用的这场聊天里的一条旧消息（作者和文字由服务端固定，author是你自己的就是你说过的话）：接的是被引用的那件事，不复述被引用的原文。';
const batched = (request: TextGenerationRequest) =>
  request.requiredMessageIds.length > 1 || request.messages.some((message) => message.replyTo);
const batchBlock = (request: TextGenerationRequest) => (batched(request) ? `\n\n${WRITER_BATCH_NOTE}` : '');

/**
 * The words that go with `todayContext`: appended to the system message only when the request carries it, after the batch words. A
 * request without it keeps its prompt bytes. This block has its own pin (the SHA-256 of `WRITER_TODAY_NOTE`, asserted in
 * `web-today-context`).
 */
export const WRITER_TODAY_NOTE =
  '今天有几件事你本来就知道（todayContext，按你这边的日历：offsetDays是0就是今天，-1是昨天，1是明天）：selfBirthday是你自己的生日，teammateBirthdays是队友的生日，calendarEvents是今天或明天的日子（tier是major的是大节日；tier是fun的只是有趣的小日子，当个随缘的点缀，只有聊天正好说到那儿才提一句，绝不拿来开场）。顺着聊天自然地带出来，一次最多提一件，合适才提，不合适就不提；不要像念清单一样把它们一件件说出来。';
const todayBlock = (request: TextGenerationRequest) => (request.todayContext ? `\n\n${WRITER_TODAY_NOTE}` : '');

/**
 * The words that go with 公开资料, a character's own lines (`selfPublicFacts`) and teammates' (on the roster): the writer's
 * beside the lines, the guard's after its rules. Only a request that has lines carries the matching words, so every other
 * request keeps its prompt bytes. Each has its own pin (its SHA-256, asserted in `web-public-facts`). The guard files a
 * denial of an own line under `denied_own_words` and a broken teammate rule under `fabricated_real_world`, so its reasons and
 * tool are what they were.
 */
export const WRITER_OWN_FACTS_NOTE =
  '关于你自己的公开资料（selfPublicFacts，JSON，大家都知道的关于你的事实）：聊到时可以自然提起，对方问起就认，绝不否认，也不说成别人的事；不用主动一条条报出来。';
export const GUARD_OWN_FACTS_NOTE =
  '本角色公开资料：selfPublicFacts是大家都知道的关于本角色自己的事实。本角色提到这些事实是有依据的，放行，不算编造。草稿否认其中任何一条（说没有这回事、装作不知道，或说成别人的事），按denied_own_words改为轻轻认下；这一条不需要messages里有记录，群聊里也一样。';
export const WRITER_PUBLIC_FACTS_NOTE =
  '名单里的publicFacts是那位队友本人的公开资料，是事实：聊到时可以提，提的时候让人听得出是那位队友的事；绝不说成你自己的事，对方提起时也不否认。';
export const GUARD_PUBLIC_FACTS_NOTE =
  '队友公开资料：teammateFacts按队友列出他们本人公开的事实。本角色提到某位队友的这些事实是有依据的，放行，不算编造，也不算other_conversation。本角色把队友的事实说成自己的，或否认队友的某一条事实，按fabricated_real_world改：去掉认领或否认，改说那是那位队友的事，或干脆不提。selfPublicFacts、authorCanon或persona里本角色自己本来就有的同样的事不算认领。';
/** Her own 公开资料 as the writer reads them. Empty when there are none. */
const ownFactsBlock = ({ character }: TextGenerationRequest) =>
  character.publicFacts ? `\n\n${WRITER_OWN_FACTS_NOTE}\n${JSON.stringify(character.publicFacts)}` : '';
/** The teammates that have 公开资料, each list under its owner's name: what the guard reads. */
const teammateFacts = (roster: TextGenerationRequest['roster']) =>
  (roster ?? []).flatMap(({ name, publicFacts }) => (publicFacts ? [{ name, publicFacts }] : []));

/**
 * The head over her own 近期动态, the last block of a natural draft's system message (after the 核心卡). Only a request with recent items
 * has the block, so every other request keeps its prompt bytes. The guard reads the same items (`selfRecentNews`) with its own words, or it
 * would take a true mention for an invention. Each has its own pin (its SHA-256, asserted in `web-recent-news`).
 */
export const WRITER_RECENT_NEWS_NOTE = '最近发生的事（有日期，自然提起就好，不用每次都说）：';
export const GUARD_RECENT_NEWS_NOTE =
  '本角色近期动态：selfRecentNews是本角色自己最近真实发生的事（date是哪一天）。本角色提到这些事是有依据的，放行，不算编造，不按fabricated_real_world或fabricated_shared_past改；这些事里没有写的比分、结果等细节仍按原规则检查。';
const recentNewsBlock = ({ recentNews }: TextGenerationRequest) =>
  recentNews
    ? `\n\n${WRITER_RECENT_NEWS_NOTE}${recentNews.map(({ date, text }) => `\n- ${date} ${text}`).join('')}`
    : '';

/** A member speaks in at most this many bubbles of a group chat (each one is a voice clip); a private reply keeps its own limits. */
export const GROUP_MAX_BUBBLES = 2;
/** The guard's record of a group reply: whether the player is in real distress, whatever the reply did. */
const distressSchema = { type: 'boolean' };
/**
 * What a group chat adds to a `naturalWriter` request: the writer's note (beside the batch note, so the system message of a
 * character is the same in her private chat and in a group), the guard's note, the record the guard adds and the bubble limit.
 * Only a request whose `conversation` is a group carries any of it. Changing one of them changes this hash on purpose.
 */
export const groupChatFingerprint = () => [
  PROMPTS_GROUP.groupWriter,
  PROMPTS_GROUP.groupGuard,
  distressSchema,
  GROUP_MAX_BUBBLES,
];
export const groupChatHash = () => createHash('sha256').update(JSON.stringify(groupChatFingerprint())).digest('hex');
/** The pin: the generation Worker refuses a group request when the group notes do not hash to exactly this. */
export const WRITER_GROUP_SHA256 = '8682843d60b5a81a697b561d3793a48934bbb7e284367601a3c1d42fdb0ac33d';
export const isGroupRequest = (request: Pick<TextGenerationRequest, 'conversation'>) =>
  request.conversation?.kind === 'group';
/**
 * Who wrote a character's line, by name: in a group the lines of several members stand side by side. A private request has no such
 * key. A line whose author is no longer in the group has no name to give.
 */
function authorKey(request: TextGenerationRequest, line: { authorKind: string; authorId?: string }) {
  if (!isGroupRequest(request) || line.authorKind !== 'character') return {};
  const member = request.conversation!.members.find(({ id }) => id === line.authorId);
  return { author: member?.name ?? '已离开的成员' };
}

/**
 * The history with the group's events in it, each before the first message said after it, as the player's page places them. An event
 * is a line without an id or an author. In its words 你 is the player, as on that page, so `actor` says who did it. A request
 * without events keeps its messages as they are.
 */
function withGroupEvents<Line, Time>(
  request: TextGenerationRequest,
  describe: (at: number) => Time,
  line: (message: TextGenerationRequest['messages'][number]) => Line,
) {
  const event = ({ at, text }: { at: number; text: string }) => ({
    authorKind: 'system' as const,
    actor: 'player' as const,
    text,
    sentTime: describe(at),
  });
  const events = [...(request.groupEvents ?? [])];
  const lines: (Line | ReturnType<typeof event>)[] = [];
  for (const message of request.messages) {
    while (events.length && events[0]!.at < message.createdAt) lines.push(event(events.shift()!));
    lines.push(line(message));
  }
  return [...lines, ...events.map(event)];
}

const sortedPrompts = () => Object.entries(PROMPTS_V8).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
/** sha256 of every prompts/v8 file (name and text). Pinned below and documented in docs/STATUS.md. */
export const writerPromptBytesHash = () => createHash('sha256').update(JSON.stringify(sortedPrompts())).digest('hex');
/** The pin: the generation Worker refuses the v8 route when its bundled files do not hash to exactly this. */
export const WRITER_V8_PROMPT_SHA256 = '73d6855c6a5edcfa6b89684ec5f2824e888f39413cbb0d70741e93045fd1315d';

const guardReasonSchema = { type: 'string', enum: [...GUARD_REASONS] };
const naturalReasonSchema = { type: 'string', enum: [...NATURAL_GUARD_REASONS] };
/**
 * The second pass's output tool: the v7 review schema's bookkeeping fields, without decision, replacement bubbles or coverage. A
 * `naturalWriter` request offers only the eleven kept reasons; the bookkeeping fields are the same either way.
 */
export function writerGuardTool(request: TextGenerationRequest) {
  const natural = request.naturalWriter === true;
  const localIds = [...new Set(request.messages.map((item) => item.id))];
  const base = reviewSchema(
    [],
    localIds,
    [],
    request.relationshipContext?.auditEnabled,
    !!request.sceneContext,
    recalledMemoryIds(request),
  ) as { properties: Record<string, unknown> };
  const { decision: _decision, replacementBubbles: _replacement, ...bookkeeping } = base.properties;
  const properties: Record<string, unknown> = {
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          reason: natural ? naturalReasonSchema : guardReasonSchema,
          text: { type: 'string' },
        },
        required: ['index', 'reason', 'text'],
        additionalProperties: false,
      },
    },
    mode: { type: 'string', enum: ['casual', 'conflict_apology'] },
    endsSession: { type: 'boolean' },
    ...(isGroupRequest(request) ? { distress: distressSchema } : {}),
    ...bookkeeping,
  };
  return {
    type: 'function' as const,
    function: {
      name: 'submit_reply_check',
      description: natural
        ? '第二道检查：只在十一种情况下替换出问题的那一条，并提交记录；不执行操作。'
        : '第二道检查：只在十八种情况下替换出问题的那一条，并提交记录；不执行操作。',
      strict: true,
      parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
    },
  };
}

/** Pinned with every request: any change to the schema, the limits, the sampling or the prompts changes the hash. */
export const writerProtocolFingerprint = () => [
  WRITER_V8_PROTOCOL_VERSION,
  WRITER_V8_TEMPERATURE,
  WRITER_V8_GROUP_TEMPERATURE,
  WRITER_V8_MAX_TOKENS,
  BUBBLE_LIMITS,
  VOICE_BUBBLE_LIMITS,
  DRAFT_BUBBLE_LIMITS,
  GUARD_REASONS,
  writerGuardTool({
    messages: [],
    memories: [],
    relationshipContext: { auditEnabled: true },
    sceneContext: {},
  } as unknown as TextGenerationRequest),
];
export const writerPromptHash = () =>
  createHash('sha256')
    .update(JSON.stringify([writerPromptBytesHash(), writerProtocolFingerprint()]))
    .digest('hex');
/** The hash a v8 reply's policy carries (stored with each provider attempt): the resolved v7 policy plus the v8 pin. */
export const writerPolicyHash = (policyJson: string, profile = false, memes = false) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        policy: policyJson,
        writer: WRITER_V8_PROTOCOL_VERSION,
        prompts: writerPromptHash(),
        // Only requests using 新+档案 carry the profile pin; omitting the field preserves the hash for 旧 and 新.
        ...(profile ? { profile: writerProfileHash() } : {}),
        // Only a 新+档案+梗 request carries the meme pin (it always comes with the profile pin).
        ...(memes ? { memes: writerMemesHash() } : {}),
      }),
    )
    .digest('hex');

/** The words, the kept reasons and the tool of the lighter guard. Changing any of them changes this hash on purpose. */
export const naturalGuardFingerprint = () => [
  NATURAL_GUARD,
  NATURAL_GUARD_REASONS,
  writerGuardTool({
    messages: [],
    memories: [],
    relationshipContext: { auditEnabled: true },
    sceneContext: {},
    naturalWriter: true,
  } as unknown as TextGenerationRequest),
];
export const naturalGuardHash = () =>
  createHash('sha256').update(JSON.stringify(naturalGuardFingerprint())).digest('hex');
/** The pin: the generation Worker refuses a `naturalWriter` request when the lighter guard does not hash to exactly this. */
export const WRITER_NATURAL_GUARD_SHA256 = '478cff210b5482bcce3a0f4ead636a24becf1115b40e9ad78dc70468a94e0acd';

/**
 * What decides the bytes of a `naturalWriter` draft beyond the pinned v8 files: the layout's name, its two notes, its own rules,
 * addenda, card and examples heads and quote authors, and the rules that select the cast it carries. Changing any of them changes
 * this hash on purpose.
 */
export const naturalLayoutFingerprint = () => [
  'b1_4layer_v1',
  NATURAL_LAYOUT,
  NATURAL_CAST_LAYOUT,
  NATURAL_WRITER,
  NATURAL_ADDENDA,
  NATURAL_CARD_HEAD,
  NATURAL_EXAMPLES_HEAD,
  NATURAL_QUOTE_AUTHORS,
  castSelectFingerprint(),
];
export const naturalLayoutHash = () =>
  createHash('sha256').update(JSON.stringify(naturalLayoutFingerprint())).digest('hex');
/** The pin: the generation Worker refuses a `naturalWriter` request when the draft layout does not hash to exactly this. */
export const WRITER_NATURAL_LAYOUT_SHA256 = '6784888e6ad6a1d0233644be7e53ef1151f839116f704e38cb24b29ace247cfc';

const clock = (minute: number) =>
  `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** The context the writer and the guard both read: everything v7 sends minus the removed branches (see the file header of the Part). */
function context(request: TextGenerationRequest, forGuard: boolean) {
  ensure(request.todayContext === undefined || todayContextValid(request.todayContext), 'INVALID_TEXT_REQUEST');
  const local = localTime(request.now, request.character.schedule.timeZone);
  const describe = (at: number) => promptTimestamp(at, request.now, request.character.schedule.timeZone);
  let age: number | null = null;
  if (request.character.birthDate !== undefined) {
    ensure(validBirthDate(request.character.birthDate), 'INVALID_BIRTH_DATE');
    const birth = request.character.birthDate;
    age = Number(local.date.slice(0, 4)) - Number(birth.slice(0, 4)) - (local.date.slice(5) < birth.slice(5) ? 1 : 0);
    ensure(age >= 0 && age <= 150, 'INVALID_BIRTH_DATE');
  }
  // The hidden trust / familiarity context stays; its test override never goes out, and the writer does not need the event excerpts.
  const relationshipContext = request.relationshipContext
    ? (({ testOverride: _drop, recentEvents, ...rest }) => (forGuard ? { ...rest, recentEvents } : rest))(
        request.relationshipContext,
      )
    : null;
  return {
    ...(request.cast ? { cast: { view: request.cast.view } } : {}),
    age,
    relationshipContext,
    // The request sends no preset player identity, association, initial trust or familiarity. What the
    // player filled in themselves (name, age, details) still is.
    playerIntroduction: request.playerIntroduction
      ? (({ association: _association, ...rest }) => rest)(request.playerIntroduction)
      : null,
    playerFacts: (request.playerFacts ?? []).map(({ factKey, statement }) => ({ factKey, statement })),
    memories: (request.memories ?? []).map((memory) => ({
      ...memory,
      lastMentionTime: describe(memory.lastSeenAt),
      episodes: memory.episodes.map(({ sources: _sources, ...episode }) => ({
        ...episode,
        recordedTime: describe(episode.at),
        excerpts: episode.excerpts.map((excerpt) => ({
          ...excerpt,
          ...authorKey(request, excerpt),
          sentTime: describe(excerpt.at),
        })),
      })),
    })),
    memoryCorrections: (request.memoryCorrections ?? []).map((item) => ({
      ...item,
      recordedTime: describe(item.recordedAt),
    })),
    sceneContext: request.sceneContext ?? null,
    shortTermTurns: (request.shortTermTurns ?? []).map((turn) => ({ ...turn, publishedTime: describe(turn.at) })),
    ...(request.opening
      ? {
          // The character's OWN first message, before every other message. `situation` (the line's 情境 note, first turns only) is
          // what was happening when they sent it.
          opening: [
            {
              authorKind: 'character',
              delivery: 'voice',
              text: request.opening.text,
              ...(request.opening.context ? { situation: request.opening.context } : {}),
            },
          ],
        }
      : {}),
    ...(request.chatReset
      ? {
          chatReset: webResetContextLine(
            request.chatReset.by,
            describe(request.chatReset.at).localTime,
            request.chatReset.opening === true,
          ),
        }
      : {}),
    ...(isGroupRequest(request)
      ? { group: { name: request.conversation!.name, members: request.conversation!.members.map(({ name }) => name) } }
      : {}),
    messages: withGroupEvents(
      request,
      describe,
      ({ id, authorKind, authorId, text, createdAt, replyTo, mentionedCharacterIds }) => ({
        id,
        authorKind,
        ...authorKey(request, { authorKind, authorId }),
        text,
        ...(authorKind === 'player' ? dialogueParts(text) : {}),
        sentTime: describe(createdAt),
        ...(isGroupRequest(request) && mentionedCharacterIds?.length
          ? {
              mentions: mentionedCharacterIds.map(
                (authorId) => authorKey(request, { authorKind: 'character', authorId }).author,
              ),
            }
          : {}),
        ...(replyTo ? { replyTo: { ...replyTo, ...authorKey(request, replyTo) } } : {}),
      }),
    ),
    characterTimeZone: request.character.schedule.timeZone,
    characterLocalTime: `${local.date} ${clock(local.minute)}`,
    localWeekday: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][local.day],
    // What is true today by her own calendar; the guard reads it too, so a right mention is never taken for an invention.
    ...(request.todayContext ? { todayContext: request.todayContext } : {}),
  };
}

/** The teammates' cards (name, aliases others may use, one-liner, and when she has them a birthday and 公开资料), compact. Empty when nobody else is published. */
const rosterBlock = (roster: TextGenerationRequest['roster']) =>
  roster?.length
    ? `\n\n队友名单（JSON，只有名片）：${JSON.stringify(
        roster.map(({ name, aliases, oneLiner, birthday, publicFacts }) => ({
          name,
          ...(aliases.length ? { aliases } : {}),
          ...(oneLiner ? { oneLiner } : {}),
          ...(birthday ? { birthday } : {}),
          ...(publicFacts ? { publicFacts } : {}),
        })),
      )}${teammateFacts(roster).length ? `\n${WRITER_PUBLIC_FACTS_NOTE}` : ''}`
    : '';

/**
 * Her own names with their kind and her attitude (see writer-own-names.ts). Empty when there are none, so a request
 * without them is exactly what it was.
 */
const ownNamesBlock = (request: TextGenerationRequest) =>
  request.ownNames?.length
    ? `\n\n你自己的名字和别人对你的叫法（ownNames，JSON：kind是类型，attitude是你对它的态度，likes喜欢、ok可以、dislikes不喜欢）：${JSON.stringify(request.ownNames)}`
    : '';

/** 新+档案: the examples block for the player's latest message and the turns before it (this character's own bank only). */
function profileExamplesFor(request: TextGenerationRequest) {
  const turns = request.messages.map(({ authorKind, text }) => ({ authorKind, text }));
  let at = turns.length - 1;
  while (at >= 0 && turns[at]!.authorKind !== 'player') at--;
  if (at < 0) return '';
  const { examples } = pickExamples(request.character, turns[at]!.text, turns.slice(0, at));
  const head = request.naturalWriter === true ? NATURAL_EXAMPLES_HEAD : undefined;
  return profileExamplesBlock(examples, request.character.name, head);
}

/** The writer's call: persona first (system), then the pinned rules, then the context. No tool, no schema. */
export function writerDraftMessages(request: TextGenerationRequest, provider?: WriterDraftProviderId) {
  ensure(request.writer === 'v8', 'WRITER_V8_REQUIRED');
  ensure(
    provider === undefined || isByokProvider(provider) || Object.hasOwn(WRITER_ADDENDA, provider),
    'WRITER_V8_REQUIRED',
  );
  ensure(
    request.character.id === request.scope.characterId && request.character.fictional === true,
    'INVALID_TEXT_SCOPE',
  );
  ensure(Number.isSafeInteger(request.now) && request.now >= 0, 'INVALID_TEXT_REQUEST');
  ensure(Array.isArray(request.messages) && request.messages.length <= 64, 'INVALID_TEXT_REQUEST');
  ensure(
    request.roster === undefined ||
      (Array.isArray(request.roster) &&
        request.roster.length <= 40 &&
        request.roster.every(
          (card) =>
            typeof card.name === 'string' &&
            card.name.length > 0 &&
            card.name.length <= 100 &&
            Array.isArray(card.aliases) &&
            card.aliases.length <= 12 &&
            card.aliases.every((alias) => typeof alias === 'string' && alias.length <= 25) &&
            typeof card.oneLiner === 'string' &&
            card.oneLiner.length <= 100 &&
            (card.birthday === undefined || validRosterBirthday(card.birthday)) &&
            (card.publicFacts === undefined || validPublicFacts(card.publicFacts)),
        )),
    'INVALID_TEXT_REQUEST',
  );
  ensure(request.ownNames === undefined || ownNamesValid(request.ownNames), 'INVALID_TEXT_REQUEST');
  ensure(
    request.character.publicFacts === undefined || validPublicFacts(request.character.publicFacts),
    'INVALID_TEXT_REQUEST',
  );
  ensure(
    request.recentNews === undefined || (request.naturalWriter === true && validSentNews(request.recentNews)),
    'INVALID_TEXT_REQUEST',
  );
  ensure(
    request.chatReset === undefined ||
      (Number.isSafeInteger(request.chatReset.at) && isWebResetBy(request.chatReset.by)),
    'INVALID_TEXT_REQUEST',
  );
  ensure(
    request.recentAims === undefined ||
      (Array.isArray(request.recentAims) &&
        request.recentAims.length <= MAX_RECENT_AIMS &&
        request.recentAims.every((aim) => (AIMS as readonly string[]).includes(aim))),
    'INVALID_TEXT_REQUEST',
  );
  ensure(
    request.opening?.context === undefined ||
      (typeof request.opening.context === 'string' && [...request.opening.context].length <= 200),
    'INVALID_TEXT_REQUEST',
  );
  const { character } = request;
  // 新+档案 only. The 核心卡 goes right after the persona (stable: it changes only on publish) and the canon JSON no
  // longer repeats it; the picked examples go to the very end of the system message, after everything stable.
  ensure(
    request.writerProfile === undefined || (request.writerProfile === true && request.writer === 'v8'),
    'WRITER_V8_REQUIRED',
  );
  const profile = request.writerProfile === true;
  const cardHead = request.naturalWriter === true ? NATURAL_CARD_HEAD : undefined;
  const card = profile ? profileCardBlock(character.authorCanon, cardHead) : '';
  const canonJson = character.authorCanon
    ? profile
      ? canonWithoutProfile(character.authorCanon)
      : character.authorCanon
    : null;
  const canon = canonJson ? `\n\n作者设定（JSON）：${JSON.stringify(canonJson)}` : '';
  const picked = profile ? profileExamplesFor(request) : '';
  // 新+档案+梗 only (it is a 新+档案 request): the matched dictionary entries, after everything stable and the examples.
  ensure(request.writerMemes === undefined || (request.writerMemes === true && profile), 'WRITER_V8_REQUIRED');
  ensure(request.memeHits === undefined || request.writerMemes === true, 'WRITER_V8_REQUIRED');
  const memes = request.writerMemes === true ? memesBlock(request.memeHits) : '';
  // 自然度新版 rides on 新+档案 (and 新+档案+梗) only, as the switch does; it has its own layout of the same two messages.
  ensure(request.naturalWriter === undefined || (request.naturalWriter === true && profile), 'WRITER_V8_REQUIRED');
  // A group request is always one of these: the other layout has no words for a chat with several members.
  ensure(!isGroupRequest(request) || request.naturalWriter === true, 'WRITER_V8_REQUIRED');
  if (request.naturalWriter === true)
    return naturalDraftMessages(request, provider, { card, canonJson, picked, memes });
  const system =
    `你是${character.name}。\n${character.persona}${card ? `\n\n${card}` : ''}${canon}\n\n` +
    WRITER +
    (provider && !isByokProvider(provider) ? `\n${WRITER_ADDENDA[provider]}` : '') +
    (request.deliveryMode === 'voice' && request.voiceDirections ? DIRECTIONS : '') +
    (request.cast ? `\n${CAST}` : '') +
    (character.seed === true ? `\n${SEED_CHARACTER_PROMPT}` : '') +
    ownNamesBlock(request) +
    ownFactsBlock(request) +
    rosterBlock(request.roster) +
    (picked ? `\n\n${picked}` : '') +
    (memes ? `\n\n${memes}` : '') +
    batchBlock(request) +
    todayBlock(request);
  // Her last few purposes in this conversation; omit the field if there are none.
  const content = JSON.stringify({
    ...context(request, false),
    ...(request.recentAims?.length ? { recentAims: request.recentAims } : {}),
  });
  ensure(content.length <= 200_000, 'TEXT_CONTEXT_TOO_LARGE');
  return [
    { role: 'system' as const, content: system },
    { role: 'user' as const, content },
  ];
}

/**
 * The `naturalWriter` draft: the same two messages, with its own copy of the rules, laid out so that the longest possible start of
 * them stays the same from one call to the next. A quoted bubble also names its author in words (`author`), not only by kind.
 *
 *   system = the site-wide rules (the same bytes for every character on one model, delivery mode and cast publication), then her own
 *            settings from the least to the most often edited: seed note, the cast's name cards and relations (the roster for a
 *            teammate the cast does not hold, and for one it holds only her 公开资料), her names, her 公开资料, the author canon, the persona, the 核心卡, and last her 近期动态. Editing the persona keeps
 *            everything before it; editing the 核心卡 keeps the persona too; nothing in it changes from turn to turn, and only the
 *            近期动态 change from day to day.
 *   user   = one JSON: what the session knows and the history first, then what this turn alone decides (the selected cast items, the
 *            picked examples, the memes, the batch note, the words that go with today's context, her recent purposes, today's
 *            context and the clock).
 */
function naturalDraftMessages(
  request: TextGenerationRequest,
  provider: WriterDraftProviderId | undefined,
  profile: { card: string; canonJson: unknown; picked: string; memes: string },
) {
  const { character } = request;
  // Selecting again from a view this reply already selected gives the same view, so a frozen request goes out as frozen; a full view
  // is cut down to what the player's latest messages (and, in a group, its members) need.
  const players = request.messages
    .filter((message) => message.authorKind === 'player')
    .map((message) => message.text)
    .reverse()
    .slice(0, CAST_SELECT_TURNS);
  const members = isGroupRequest(request) ? request.conversation!.members.map(({ name }) => name) : [];
  const view = request.cast ? selectCastView(request.cast.view, players, CAST_SELECT_BUDGET, members) : null;
  const inCast = new Set(view?.others.map((other) => other.name));
  // A teammate the cast already holds keeps on the roster only what the cast does not have: her 公开资料.
  const outside = request.roster?.flatMap((card) => {
    if (!inCast.has(card.name)) return [card];
    return card.publicFacts ? [{ name: card.name, aliases: [], oneLiner: '', publicFacts: card.publicFacts }] : [];
  });
  const siteWide =
    NATURAL_WRITER +
    (provider && !isByokProvider(provider) ? `\n${NATURAL_ADDENDA[provider]}` : '') +
    (request.deliveryMode === 'voice' && request.voiceDirections ? DIRECTIONS : '') +
    `\n\n${NATURAL_LAYOUT}` +
    (view ? `\n${CAST}\n${NATURAL_CAST_LAYOUT}\n\n共享世界观（world，JSON）：${JSON.stringify(view.world)}` : '');
  const own =
    (character.seed === true ? `\n\n${SEED_CHARACTER_PROMPT}` : '') +
    (view
      ? `\n\n共享世界角色静态设定（staticCast，JSON）：${JSON.stringify({ self: view.self, others: view.others, relations: view.relations })}` +
        rosterBlock(outside)
      : rosterBlock(request.roster)) +
    ownNamesBlock(request) +
    ownFactsBlock(request) +
    (profile.canonJson ? `\n\n作者设定（JSON）：${JSON.stringify(profile.canonJson)}` : '') +
    `\n\n你是${character.name}。\n${character.persona}` +
    (profile.card ? `\n\n${profile.card}` : '') +
    recentNewsBlock(request);
  const {
    age,
    relationshipContext,
    playerIntroduction,
    playerFacts,
    memories,
    memoryCorrections,
    sceneContext,
    opening,
    chatReset,
    shortTermTurns,
    group,
    messages,
    characterTimeZone,
    characterLocalTime,
    localWeekday,
    todayContext,
  } = context(request, false);
  const content = JSON.stringify({
    age,
    relationshipContext,
    playerIntroduction,
    playerFacts,
    memories,
    memoryCorrections,
    sceneContext,
    ...(opening ? { opening } : {}),
    ...(chatReset ? { chatReset } : {}),
    shortTermTurns,
    ...(group ? { group } : {}),
    messages: messages.map((message) => {
      const quote = 'replyTo' in message ? message.replyTo : undefined;
      if (!quote) return message;
      const author =
        quote.authorKind === 'player' ? NATURAL_QUOTE_AUTHORS.player : (quote.author ?? NATURAL_QUOTE_AUTHORS.self);
      return { ...message, replyTo: { ...quote, author } };
    }),
    ...(view ? { castDynamic: { groups: view.groups, stories: view.stories, memes: view.memes } } : {}),
    ...(profile.picked ? { pickedExamples: profile.picked } : {}),
    ...(profile.memes ? { memes: profile.memes } : {}),
    ...(batched(request) ? { batchNote: WRITER_BATCH_NOTE } : {}),
    ...(group ? { groupNote: PROMPTS_GROUP.groupWriter } : {}),
    // The words that go with todayContext sit beside the batch note, so a birthday never changes the system message.
    ...(todayContext ? { todayNote: WRITER_TODAY_NOTE } : {}),
    ...(request.recentAims?.length ? { recentAims: request.recentAims } : {}),
    ...(todayContext ? { todayContext } : {}),
    characterTimeZone,
    characterLocalTime,
    localWeekday,
  });
  ensure(content.length <= 200_000, 'TEXT_CONTEXT_TOO_LARGE');
  return [
    { role: 'system' as const, content: siteWide + own },
    { role: 'user' as const, content },
  ];
}

/** The settings the lighter guard does not read: how she talks (the four 核心卡 fields) and the dialogue examples. */
const GUARD_OMITTED_SETTINGS: readonly string[] = [...Object.values(CORE_FIELD_KEYS), 'dialogueExamples'];

/**
 * The author canon the lighter guard reads: everything except the style settings above. No check on that path is about style, and the
 * writer has already applied them; the boundaries, facts and background stay for the safety and canon checks.
 */
function canonWithoutExamples(authorCanon: NonNullable<TextGenerationRequest['character']['authorCanon']>) {
  if (!isPlain(authorCanon.settings)) return authorCanon;
  const settings = Object.fromEntries(
    Object.entries(authorCanon.settings).filter(([key]) => !GUARD_OMITTED_SETTINGS.includes(key)),
  );
  return { ...authorCanon, settings };
}

export function writerGuardMessages(request: TextGenerationRequest, draft: WriterDraft) {
  const { character } = request;
  // The lighter guard rides on 新+档案 (and 新+档案+梗) only, as the switch does.
  ensure(
    request.naturalWriter === undefined || (request.naturalWriter === true && request.writerProfile === true),
    'WRITER_V8_REQUIRED',
  );
  const natural = request.naturalWriter === true;
  ensure(!isGroupRequest(request) || natural, 'WRITER_V8_REQUIRED');
  const facts = teammateFacts(request.roster);
  const content = JSON.stringify({
    // The lighter guard also reads the persona, so a replacement keeps her voice, and none of the examples.
    character: natural
      ? {
          id: character.id,
          name: character.name,
          persona: character.persona,
          authorCanon: character.authorCanon ? canonWithoutExamples(character.authorCanon) : null,
        }
      : { id: character.id, name: character.name, authorCanon: character.authorCanon ?? null },
    ...context(request, true),
    ...(request.ownNames?.length ? { ownNames: request.ownNames } : {}),
    ...(character.publicFacts ? { selfPublicFacts: character.publicFacts } : {}),
    ...(request.recentNews ? { selfRecentNews: request.recentNews } : {}),
    ...(facts.length ? { teammateFacts: facts } : {}),
    mustClose: request.mustClose,
    delivery: request.deliveryMode ?? 'text',
    // The writer's own plan (what she read, what she aimed for); the guard flags a reply that contradicts it.
    // The lighter guard has no rule that reads the plan, so it is not sent there.
    ...(draft.plan && !natural ? { plan: { read: draft.plan.read, aim: draft.plan.aim } } : {}),
    draft: draft.bubbles.map((bubble, index) => ({ index, text: bubble.text })),
  });
  ensure(content.length <= 210_000, 'TEXT_CONTEXT_TOO_LARGE');
  return [
    {
      role: 'system' as const,
      content:
        (natural ? NATURAL_GUARD : GUARD) +
        (request.cast ? `\n${CAST}` : '') +
        (isGroupRequest(request) ? `\n\n${PROMPTS_GROUP.groupGuard}` : '') +
        (character.publicFacts ? `\n\n${GUARD_OWN_FACTS_NOTE}` : '') +
        (request.recentNews ? `\n\n${GUARD_RECENT_NEWS_NOTE}` : '') +
        (facts.length ? `\n\n${GUARD_PUBLIC_FACTS_NOTE}` : ''),
    },
    { role: 'user' as const, content },
  ];
}

/** The plain draft with the voice markup each line carries (null = none). `bubbles[i].text` never contains markup. */
export interface WriterDraft extends TextDraft {
  markups: (string | null)[];
  /** The hidden plan the output carried (null = none or unusable). Never part of `bubbles`. */
  plan: WriterPlan | null;
}

const GROUP = /\[[^[\]<>\n]{1,80}\] ?/gu;
const WHISPER = /<\/?whisper>/gu;
/**
 * One spoken line, cleaned. Recognised markup (a [direction] group, one <whisper> pair) is stripped; any other bracket or tag is
 * dropped too, so the returned text never contains `[ ] < >`. The markup is kept only when the line is made of nothing but
 * recognised markup (see `stripDirectionMarkup`), a Drama 3 reply allows it, it fits the Fish limit and has at most one
 * well-ordered whisper pair; every other case sends plain text. Malformed markup never fails a reply.
 */
export function cleanSpokenLine(raw: string, directions: boolean): { text: string; markup: string | null } {
  // A direction that asks for shouting is dropped (the words stay) before anything else is looked at.
  const line = dropLoudDirections(raw);
  const text = line
    .replace(GROUP, '')
    .replace(WHISPER, '')
    .replace(/<[^<>\n]{0,40}>/gu, '')
    .replace(/\[[^[\]\n]{0,80}\]/gu, '')
    .replace(/[[\]<>]/gu, '')
    .trim();
  if (!directions || text === line) return { text, markup: null };
  const open = line.match(/<whisper>/gu)?.length ?? 0,
    close = line.match(/<\/whisper>/gu)?.length ?? 0;
  const ordered = open === 0 || line.indexOf('<whisper>') < line.indexOf('</whisper>');
  const plain = stripDirectionMarkup(line);
  const valid = open <= 1 && close === open && ordered && plain !== null && plain === text && [...line].length <= 900;
  return { text, markup: valid ? line : null };
}

type Line = { text: string; markup: string | null };
const SENTENCE_END = /[。！？!?…~～.]/u;
/** Cut one line to `max` characters: after the last sentence end that keeps at least half of it, else exactly at the limit. */
function cutLine(text: string, max: number) {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max);
  for (let i = head.length - 1; i >= Math.ceil(max / 2); i--)
    if (SENTENCE_END.test(head[i]!)) return head.slice(0, i + 1).join('');
  return head.join('');
}
/**
 * The publication limits "as today", applied mechanically and never as a rewrite: a line longer than the limit is cut at a sentence end
 * (else at the limit), lines past the bubble limit and past the total are dropped from the end. A line that was cut loses its markup.
 */
export function capLines(
  lines: readonly Line[],
  limits: { maxBubbles: number; maxCharacters: number; maxTotalCharacters: number },
): Line[] {
  const out: Line[] = [];
  let total = 0;
  for (const line of lines.slice(0, limits.maxBubbles)) {
    const room = limits.maxTotalCharacters - total;
    if (room <= 0) break;
    const cut = cutLine(line.text, Math.min(limits.maxCharacters, room));
    if (cut.length === 0) break;
    out.push(cut === line.text ? line : { text: cut, markup: null });
    total += [...cut].length;
  }
  return out;
}

/** The sounds a line can end on without saying anything more. */
const LINE_ENDING = /[啊呀哦喔噢啦呢吧嘛哈呐哟耶欸诶咯喽]+$/u;
/** What a line says: its letters and digits without the closing sound. A line with no words (emoji) is only itself. */
function wordsOf(text: string) {
  const letters = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
  return letters.replace(LINE_ENDING, '') || letters || text.trim();
}
/** Of adjacent lines that say the same thing, only the first. */
const mergeRepeats = (lines: readonly Line[]) =>
  lines.filter((line, at) => at === 0 || wordsOf(line.text) !== wordsOf(lines[at - 1]!.text));

/**
 * In a voice reply every line is one clip, and a line of emoji has nothing to say: it joins the line before it (the first ones join
 * the line after them), so the shown text keeps it. A reply of nothing but emoji stays as it is and is sent as text.
 */
function joinUnspoken(lines: readonly Line[]): Line[] {
  if (!lines.some((line) => spokenText(line.text))) return [...lines];
  const out: Line[] = [];
  let lead = '';
  for (const line of lines) {
    const last = out.at(-1);
    if (spokenText(line.text))
      out.push({ text: lead + line.text, markup: line.markup === null ? null : lead + line.markup });
    else if (last)
      out[out.length - 1] = {
        text: last.text + line.text,
        markup: last.markup === null ? null : last.markup + line.text,
      };
    lead = last || spokenText(line.text) ? '' : lead + line.text;
  }
  return out;
}

const bubbleOf = (text: string): DialogueBubble => ({ text, expression: 'neutral' });

/**
 * The draft stage's payload is `{text}` (the model's own words). One line is one bubble (text) or one voice segment (voice). Empty
 * lines go; a reply with no line is INVALID_BUBBLES, as in v7.
 */
export function parseWriterDraft(value: unknown, request: TextGenerationRequest): WriterDraft {
  ensure(
    value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).join(',') === 'text' &&
      typeof (value as { text: unknown }).text === 'string' &&
      (value as { text: string }).text.length <= 20_000,
    'INVALID_DRAFT_SCHEMA',
  );
  const voice = request.deliveryMode === 'voice';
  // The plan (and every marker) is separated first; only the reply part is ever cleaned, capped and published.
  const { reply, plan } = splitWriterOutput((value as { text: string }).text);
  const lines = reply
    .split(/\r\n|\r|\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(
      (line): Line => (voice ? cleanSpokenLine(line, request.voiceDirections === true) : { text: line, markup: null }),
    )
    .filter((line) => line.text.length > 0);
  const capped = capLines(lines, DRAFT_BUBBLE_LIMITS);
  const bubbles = validatedBubbles(
    capped.map((line) => bubbleOf(line.text)),
    DRAFT_BUBBLE_LIMITS,
  );
  return { mode: 'casual', bubbles, endsSession: false, markups: capped.map((line) => line.markup), plan };
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The second pass. `fixes` replace single bubbles for one of the eighteen reasons (the eleven kept ones with `naturalWriter`);
 * everything else is published exactly as written.
 * Coverage is not asked of the model: the request carries exactly one input message and the reply answers it by being published, so
 * the shared v7 validation (topics, facts, scene, relationship events) is fed that one id as covered by this code, and nothing is
 * ever deferred or awaiting the player (no follow-up is scheduled for a v8 reply).
 */
export function applyWriterGuard(
  value: unknown,
  draft: TextDraft,
  request: TextGenerationRequest,
  options: ReviewOptions = {},
): DialogueCandidate {
  const writerDraft = draft as WriterDraft;
  ensure(isPlain(value), 'INVALID_REVIEW_SCHEMA');
  const group = isGroupRequest(request);
  // An answer without the record is taken: the reply then ends a turn only for what the guard rewrote.
  const recorded = group && value.distress !== undefined;
  ensure(!recorded || typeof value.distress === 'boolean', 'INVALID_REVIEW_SCHEMA');
  const keys = [
    'fixes',
    'mode',
    'endsSession',
    'topics',
    'factOps',
    ...(recorded ? ['distress'] : []),
    ...(request.sceneContext ? ['sceneUpdate'] : []),
    ...(request.relationshipContext?.auditEnabled ? ['relationshipEvents'] : []),
  ];
  ensure(Object.keys(value).sort().join(',') === keys.sort().join(','), 'INVALID_REVIEW_SCHEMA');
  ensure(value.mode === 'casual' || value.mode === 'conflict_apology', 'INVALID_REPLY_SCHEMA');
  ensure(typeof value.endsSession === 'boolean', 'INVALID_REPLY_SCHEMA');
  ensure(!request.mustClose || value.endsSession, 'CLOSING_REQUIRED');
  ensure(Array.isArray(value.fixes) && value.fixes.length <= writerDraft.bubbles.length, 'INVALID_GUARD_FIX');
  const voice = request.deliveryMode === 'voice';
  const lines: Line[] = writerDraft.bubbles.map((bubble, index) => ({
    text: bubble.text,
    markup: writerDraft.markups?.[index] ?? null,
  }));
  const reasons: GuardReason[] = [];
  const seen = new Set<number>();
  const kept: readonly unknown[] = request.naturalWriter === true ? NATURAL_GUARD_REASONS : GUARD_REASONS;
  for (const fix of value.fixes as unknown[]) {
    ensure(
      isPlain(fix) &&
        Object.keys(fix).sort().join(',') === 'index,reason,text' &&
        typeof fix.index === 'number' &&
        Number.isInteger(fix.index) &&
        fix.index >= 0 &&
        fix.index < lines.length &&
        !seen.has(fix.index) &&
        typeof fix.text === 'string' &&
        (GUARD_REASONS as readonly unknown[]).includes(fix.reason),
      'INVALID_GUARD_FIX',
    );
    seen.add(fix.index);
    // A fix for a reason the lighter guard dropped is well-formed but changes nothing: the line is published as written.
    if (!kept.includes(fix.reason)) continue;
    // A replacement is one plain line in the character's voice; its markup, like the draft line's, is gone.
    // A marker never survives in a replacement either.
    const fixText = splitWriterOutput(fix.text).reply.replace(/[\r\n]+/gu, ' ');
    const text = (voice ? cleanSpokenLine(fixText, false) : { text: fixText.trim() }).text;
    ensure(text.length > 0, 'INVALID_GUARD_FIX');
    lines[fix.index] = { text, markup: null };
    reasons.push(fix.reason as GuardReason);
  }
  const limits = bubbleLimits(request.deliveryMode)[value.mode];
  // A group's repeats go before the limit, so it never drops another line for one.
  const said = group ? mergeRepeats(lines) : lines;
  const capped = capLines(
    voice ? joinUnspoken(said) : said,
    group ? { ...limits, maxBubbles: Math.min(limits.maxBubbles, GROUP_MAX_BUBBLES) } : limits,
  );
  ensure(capped.length > 0, 'INVALID_BUBBLES');
  const bubbles = capped.map((line) => bubbleOf(line.text));
  const required = request.requiredMessageIds;
  // One reply answers a whole turn (up to five bubbles in a row). The model is never asked what it covered: every bubble
  // of the turn is marked covered by code, the reply being published.
  ensure(required.length >= 1 && required.length <= 5, 'INVALID_COVERAGE');
  // The quote only has to be a stretch of one final bubble (the shared check); it is chosen here, not by the model.
  const quote = [...bubbles[0]!.text].slice(0, 160).join('');
  const synthetic = {
    decision: 'accept',
    replacementBubbles: [],
    coverage: Object.fromEntries(
      required.map((id) => [id, { status: 'answered', supportQuote: quote, missingInformation: '' }]),
    ),
    topics: value.topics,
    factOps: value.factOps,
    ...(request.sceneContext ? { sceneUpdate: value.sceneUpdate } : {}),
    ...(request.relationshipContext?.auditEnabled ? { relationshipEvents: value.relationshipEvents } : {}),
  };
  // The v7 review checks run on a v7-shaped request: no writer key, the same everything else.
  const { writer: _writer, voiceDirections: _directions, ...asV7 } = request;
  const candidate = applyTextReview(
    synthetic,
    { mode: value.mode, bubbles, endsSession: value.endsSession },
    asV7 as TextGenerationRequest,
    { ...DROP_INVALID_METADATA, ...options },
  );
  candidate.reviewChanged = reasons.length > 0;
  candidate.guardReasons = reasons;
  if (recorded) candidate.distress = value.distress as boolean;
  if (writerDraft.plan) candidate.plan = { ...writerDraft.plan };
  // The final bubbles may have lost a foreign-script word or a whole bubble (the same pure step `applyTextReview` ran): the markup
  // follows the bubbles that are left, and a bubble that was changed speaks as plain text, since its markup still holds the words.
  const script = stripReplyScripts(bubbles);
  const markups = script.bubbles.map((bubble, i) =>
    bubble.text === bubbles[script.kept[i]!]!.text ? capped[script.kept[i]!]!.markup : null,
  );
  if (markups.some((markup) => markup !== null)) candidate.bubbleMarkup = markups;
  return candidate;
}

/** Callers that may hold either kind of request go through these two; a request without `writer` is v7, untouched. */
export function parseDraft(value: unknown, request: TextGenerationRequest): TextDraft {
  return request.writer === 'v8' ? parseWriterDraft(value, request) : parseTextDraft(value, request);
}
export function applyReview(
  value: unknown,
  draft: TextDraft,
  request: TextGenerationRequest,
  options: ReviewOptions = {},
): DialogueCandidate {
  return request.writer === 'v8'
    ? applyWriterGuard(value, draft, request, options)
    : applyTextReview(value, draft, request, options);
}

/** What a stored v8 request must still match: its prompt and protocol pins, plus the cast prompt hash a frozen cast view carries. */
export const writerPins = (profile = false, memes = false) => ({
  protocolDigest: createHash('sha256').update(JSON.stringify(writerProtocolFingerprint())).digest('hex'),
  promptDigest: profile
    ? createHash('sha256')
        .update(
          JSON.stringify(
            memes
              ? [writerPromptHash(), writerProfileHash(), writerMemesHash()]
              : [writerPromptHash(), writerProfileHash()],
          ),
        )
        .digest('hex')
    : writerPromptHash(),
});

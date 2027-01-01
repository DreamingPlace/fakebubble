import type { MemoryCorrection } from './memory.ts';
import type { AutonomyPolicy } from './autonomy.ts';
import type { VoiceBinding } from './media.ts';
import type { PlayerIntroductionContext } from './profile.ts';
import type { ProviderDeclaration, ProviderMeter } from './provider-calls.ts';
import type { RecentNewsItem, SentNewsItem } from './recent-news.ts';
export type { AutonomyPolicy } from './autonomy.ts';
export type RelationshipPreset = 'new' | 'friend' | 'close_friend' | 'lover';
export type Weekday = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export interface ScheduleSlot {
  startMinute: number;
  endMinute: number;
  probability: number;
  catchUp: boolean;
}
export interface WeeklySchedule {
  timeZone: string;
  days: Record<Weekday, ScheduleSlot[]>;
}
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export interface CharacterTemplate {
  id: string;
  name: string;
  version: number;
  fictional: true;
  persona: string;
  schedule: WeeklySchedule;
  // Absent on legacy templates: no automatic private-contact opportunities.
  autonomy?: AutonomyPolicy;
  // Only an explicitly approved, immutable voice version enables voice delivery.
  voice?: VoiceBinding;
  birthDate?: string;
  authorCanon?: { kind: 'author_canon'; settings: Record<string, JsonValue> };
  // a seed ("成长中") character - only `true` is ever stored; absent means a finished character. Frozen with the template.
  seed?: true;
  // 公开资料 (public-facts.ts): plain facts everyone knows about this character; their own prompts and teammates' carry them. Absent when none.
  publicFacts?: string[];
  // 近期动态 (recent-news.ts): dated lines about what happened to them lately. Stored here only; a request never carries the stored list. Absent when none.
  recentNews?: RecentNewsItem[];
}
// Trusted application context, resolved from credentials by the future HTTP layer.
export interface PlayerContext {
  playerId: string;
  worldId: string;
}
export interface TodayContext {
  selfBirthday?: { offsetDays: -1 | 0 | 1 };
  teammateBirthdays?: { name: string; offsetDays: -1 | 0 | 1 }[];
  calendarEvents?: { name: string; tier: 'major' | 'fun'; offsetDays: 0 | 1 }[];
}
export interface CharacterScope extends PlayerContext {
  conversationId: string;
  characterId: string;
}
export interface MessageQuote {
  expired?: true;
  id: string;
  authorKind: 'player' | 'character';
  authorId: string;
  text: string;
  delivery: 'text' | 'voice';
}
export interface MessageDTO {
  id: string;
  worldId: string;
  conversationId: string;
  authorKind: 'player' | 'character';
  authorId: string;
  text: string;
  createdAt: number;
  delivery: 'text' | 'voice';
  voiceFallback: boolean;
  mediaId: string | null;
  proactive: boolean;
  mentionedCharacterIds?: string[];
  replyTo?: MessageQuote;
}
export interface ReplyCandidate {
  text: string;
  coveredMessageIds: string[];
  delivery: 'text' | 'voice';
  voiceFallback?: boolean;
  mediaId?: string;
  endsSession?: boolean;
}
export const EXPRESSIONS = [
  'neutral',
  'upbeat',
  'soft',
  'hesitant',
  'serious',
  'playful',
  'mock_annoyed',
  'excited',
  'sad',
  'surprised',
] as const;
export type Expression = (typeof EXPRESSIONS)[number];
/**
 * Whitelist of one-shot sound cues the draft model may pick per spoken bubble. The server alone renders a cue into the
 * speech payload (Drama 3 only); the model never writes brackets or tags. Only tags spelled out in the Drama 3 docs are
 * listed (docs/PROVIDERS.md): add one only after verifying its spelling.
 */
export const SOUND_CUES = ['small_laugh', 'shaky_breath'] as const;
export type SoundCue = (typeof SOUND_CUES)[number];
export interface DialogueBubble {
  text: string;
  expression: Expression;
  /** Optional; never part of the displayed text. */
  soundCue?: SoundCue;
}
export interface TopicCandidate {
  key: string;
  // Set only after resolving an authorized existing memory in the reviewed request.
  linkedMemoryId?: string;
  summary: string;
  sourceKind: 'fictional_daily' | 'player_statement' | 'conversation';
  evidenceMessageIds: string[];
  sourceEvidenceIds?: string[];
  // The review's 1–10 importance; absent in candidates stored before it existed.
  importance?: number;
}
/** A stable fact the player stated about themselves; written only from player-authored messages of the request. */
export interface FactOp {
  op: 'add' | 'update' | 'retire';
  factKey: string;
  statement: string;
  importance: number;
  evidenceMessageIds: string[];
}
export interface DialogueCandidate extends ReplyCandidate {
  sceneUpdate?: import('./scenes.ts').SceneUpdate | null;
  relationshipEvents?: import('./relationships.ts').RelationshipEventCandidate[];
  bubbles: DialogueBubble[];
  mode: 'casual' | 'conflict_apology';
  deferredMessageIds: string[];
  awaitingPlayerMessageIds: string[];
  topics: TopicCandidate[];
  factOps?: FactOp[];
  endsSession: boolean;
  // Set by the review step, never by the model's draft: true when the review replaced the draft's bubbles.
  reviewChanged?: boolean;
  // Set by the review step: the reviewer said "reject" but returned publishable replacement bubbles, which were
  // published as an "accept" of them. Kept in the stored reply, so the preview run data shows it.
  reviewDecisionNormalized?: boolean;
  // Set by the review step: the model's topics / factOps were invalid after normalization and were dropped (the reply
  // itself was valid), so no memory is stored for the turn. Counted in the daily metrics.
  topicsDropped?: boolean;
  factsDropped?: boolean;
  // Set by the review step: how many stretches of letters from a script the reply never uses were removed from its bubbles.
  // Absent when none were.
  scriptStripped?: number;
  // (v8): the voice markup of each bubble (Drama 3 directions), aligned with `bubbles`; `text` is always the stripped
  // text. Absent on every v7 reply.
  bubbleMarkup?: (string | null)[];
  // (v8): the guard's reasons for each bubble it replaced (codes only, no content). Absent on v7; [] when it changed nothing.
  guardReasons?: string[];
  // (v8, group chat): the guard found the player in real distress. Absent on private replies and when it did not say.
  distress?: boolean;
  // (v8): the writer's hidden plan, kept for the owner only (the preview run, its export, the rehearsal lines). `read` is what
  // she read behind the player's words, `aim` her purpose with a few words of how, `aims` the closed-list purposes it names. Never
  // published, spoken or shown to a player. Absent on v7 and when the writer wrote no usable plan.
  plan?: { read: string; aim: string; aims: string[] };
}
export interface TopicMemory {
  // Only the deferred memory-link experiment adds a catalog ID to model recall.
  id?: string;
  key: string;
  tier: 'short' | 'long';
  playerMentions: number;
  recallWeight: number;
  // 1 (small talk) to 10 (identity, relationships, health, major life events); absent in older fixtures.
  importance?: number;
  lastSeenAt: number;
  episodes: {
    summary: string;
    sourceKind: TopicCandidate['sourceKind'];
    messageIds: string[];
    at: number;
    sources?: ContextEvidence[];
    excerpts: { id: string; authorKind: 'player' | 'character'; authorId?: string; text: string; at: number }[];
  }[];
}
export interface ContextEvidence {
  id: string;
  kind: string;
  text: string;
  observedAt: number;
}
export interface ShortTermTurn {
  id: string;
  at: number;
  messages: { id: string; text: string; expression: Expression }[];
}
export interface TextGenerationRequest {
  jobId: string;
  scope: Pick<CharacterScope, 'worldId' | 'conversationId' | 'characterId'>;
  now: number;
  // Earlier failed attempts for these covered inputs, not a character's fictional reason for replying late.
  priorServiceFailure?: boolean;
  // the v8 writer does not send a relationship preset, so a v8 request has none. Every v7 request still carries it.
  relationship?: RelationshipPreset;
  // absent = the v7 writer (every byte of the request is what it was). 'v8' = the plain-text writer; frozen with the
  // request, so a reply in flight finishes with the writer it started with.
  writer?: 'v8';
  // 新+档案 (rehearsal columns only for now): the v8 writer plus the character's own 核心卡 and examples. Absent = 新, untouched.
  writerProfile?: true;
  // 新+档案+梗 (needs writerProfile): the dictionary entries the player's recent messages contain, each with THIS character's
  // level, frozen with the request. `writerMemes` alone (no hits) is a reply where nothing matched: nothing about memes is printed.
  writerMemes?: true;
  memeHits?: import('./web-memes.ts').MemeHit[];
  // 自然度新版 (needs writerProfile: 新+档案 or 新+档案+梗): the owner's experimental switch, frozen with the request. Absent = off, and
  // then the request, the writer pins and the protocol digest are what they were without the switch.
  naturalWriter?: true;
  // (v8 only, 多轮预演 columns only): the sampling temperature of the plain draft in place of the pinned one. Absent = the pinned
  // sampling, and then the request is what it was; the guard never takes one.
  draftTemperature?: number;
  // (v8, voice only): the frozen voice model of this reply is Drama 3, so a spoken line may carry inline directions.
  voiceDirections?: boolean;
  sceneContext?: import('./scenes.ts').SceneState;
  relationshipContext?: import('./relationships.ts').RelationshipContext;
  playerIntroduction?: PlayerIntroductionContext;
  // Active stable facts the player stated about themselves (at most 20, most important first); omitted for guests.
  playerFacts?: { factKey: string; statement: string }[];
  // Speech still returns text for review, but each bubble must form a complete spoken unit.
  deliveryMode?: 'text' | 'voice';
  requiredMessageIds: string[];
  character: CharacterTemplate;
  // (CAST_CONTEXT_ENABLED): the shared-world view compiled for this character. Absent - never null - while the switch is off.
  cast?: import('./web-cast.ts').CastRequestContext;
  conversation?: ({ kind: 'group' } | { kind: 'moment'; postMessageId: string } | { kind: 'moment_post' }) & {
    name: string;
    members: { id: string; name: string }[];
  };
  // (group only): what the player did to the group during the stretch of `messages`, oldest first, in the words the player's page
  // shows. Not a message: nobody said it and nothing can cite it. Absent - never null, never empty - when nothing happened.
  groupEvents?: { at: number; text: string }[];
  // the character's welcome line, from the published revision the template was frozen from, said as the character's
  // first line when the history reaches the start of a normal chat. Absent - never null - otherwise.
  opening?: {
    text: string /** (v8 only): the 情境 note of that line, while the chat is young. Never spoken. */;
    context?: string;
  };
  // 重新开始: present only when the player has reset this chat: when, who checked the phone in the story, and whether this reply is the opening line. Absent - never null - otherwise.
  chatReset?: { at: number; by: import('./web-chat-reset.ts').WebResetBy; opening?: true };
  /**
   * (v8 only): the compact roster of the OTHER published characters, in the console's catalog order: a name, the aliases
   * others may use and the cast card's one-liner, and, only when there is one, her birthday as "MM-DD" (never the year) and her 公开资料. No hidden setting, no relationship.
   * Absent on a v7 request.
   */
  roster?: { name: string; aliases: string[]; oneLiner: string; birthday?: string; publicFacts?: string[] }[];
  /**
   * (v8 only): the character's OWN names, each with its kind (自称 / 别名 / 中性称呼 / 黑称 / 饰演过的角色) and her attitude to it
   * (likes / ok / dislikes): the published cast file's aliases merged with the profile settings (the cast file wins on a conflict),
   * whatever CAST_CONTEXT_ENABLED says. Absent on a v7 request and when the character has none.
   */
  ownNames?: { text: string; kind: string; attitude: 'likes' | 'ok' | 'dislikes' }[];
  /**
   * (v8 only): the purposes (from the closed list in writer-plan.ts) of her last few replies in this conversation, oldest
   * first, at most 3, so the writer varies them. Absent when there is none, so such a request is what it was.
   */
  recentAims?: string[];
  /**
   * (v8 only): what is true today by the character's OWN calendar date (her time zone), frozen with the request: her birthday
   * and a teammate's when it was yesterday, is today or is tomorrow (month and day only, never a year), and the calendar days of today
   * (a major day also of tomorrow; a fun day, optional colour, only today), each with its tier. `offsetDays` is 0 for today, -1 for yesterday and 1 for tomorrow. Absent when there is nothing to
   * report, so such a request is what it was.
   */
  todayContext?: TodayContext;
  /**
   * (natural path only): the character's OWN 近期动态 that count by her own calendar when the request is built, without their lasting lines.
   * Absent when none does, so such a request is what it was.
   */
  recentNews?: SentNewsItem[];
  messages: MessageDTO[];
  mustClose: boolean;
  // Untrusted source/memory records, never interpolated as developer instructions.
  evidence: ContextEvidence[];
  memories?: TopicMemory[];
  memoryCorrections?: MemoryCorrection[];
  shortTermTurns?: ShortTermTurn[];
  clarifications?: { messageId: string; messages: { id: string; text: string }[] }[];
  // Present only for an authorized proactive job; null key means a fresh topic.
  proactiveTopic?: { key: string | null };
}
export interface TextGenerationResult {
  reply: DialogueCandidate;
  provider: 'deepseek' | 'xai' | 'gemini' | 'anthropic' | 'openai';
  model: string;
  // Provider-reported alias, not a verified immutable model version.
  reportedModel?: string;
  requestId: string | null;
  elapsedMs: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheHitInputTokens?: number;
    cacheMissInputTokens?: number;
  } | null;
  stages?: TextGenerationStage[];
}
export interface TextGenerationStage {
  stage: 'draft' | 'review';
  // Optional only for historical records written before per-stage model selection.
  model?: string;
  reportedModel?: string;
  status: 'succeeded' | 'failed';
  requestId: string | null;
  elapsedMs: number;
  usage: TextGenerationResult['usage'];
  errorCode?: string;
  // Shape/count diagnostics only, never draft text or an untrusted expression string.
  presentation?: BubblePresentationCheck;
}
/** Opt-in accepted-v7 handoff; never included in generic results or safe failure metadata. */
export interface AcceptedV7StageOutput {
  jobId: string;
  requestDigest: string;
  policyHash: string;
  wireRequestHash: string;
  stage: 'draft' | 'review';
  payload: unknown;
  metadata: TextGenerationStage;
}
export interface BubblePresentationCheck {
  bubbleCount: number | null;
  charactersPerBubble: (number | null)[];
  totalCharacters: number | null;
  issues: {
    code:
      | 'not_array'
      | 'bubble_count'
      | 'bubble_shape'
      | 'text_type'
      | 'empty_text'
      | 'text_length'
      | 'line_break'
      | 'control_character'
      | 'expression'
      | 'sound_cue'
      | 'total_length';
    bubbleIndex?: number;
  }[];
}
export interface TextGenerator extends ProviderDeclaration {
  readonly policyHash?: string;
  readonly textProtocol?: 'accepted-v7';
  generate(request: TextGenerationRequest, signal: AbortSignal, meter?: ProviderMeter): Promise<TextGenerationResult>;
}
export interface Clock {
  now(): number;
}

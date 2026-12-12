// Accepted v7 baseline from 初v.0.0.0911; kept separate from the deferred v8–v10 experiment.
import { createHash } from 'node:crypto';
import type { TextGenerationRequest } from '../../../packages/contracts/index.ts';
import { EXPRESSIONS } from '../../../packages/contracts/index.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { localTime } from '../../../packages/domain/schedule.ts';
import { validBirthDate } from '../characters/characters.ts';
import { protocolFingerprint } from './accepted-text-protocol.ts';
import type { TextDraft } from './accepted-text-protocol.ts';
import { bubbleLimits, inspectBubbles } from '../../../packages/domain/bubbles.ts';
import { dialogueParts } from '../../../packages/domain/directions.ts';

import { PROMPTS_V7 } from './prompts.generated.ts';
import { CAST_CONTEXT_PROMPT, CAST_REVIEW_PROMPT, castPromptHash } from './cast-prompt.ts';
import { SEED_CHARACTER_PROMPT, SEED_REVIEW_PROMPT } from './seed-prompt.ts';
import { CAST_LIMITS } from '../../../packages/contracts/web-cast.ts';
import { isWebResetBy, webResetContextLine } from '../../../packages/contracts/web-chat-reset.ts';

const TEXT_CONTENT_RULES = PROMPTS_V7.textContentRules.replace('{{EXPRESSIONS}}', EXPRESSIONS.join('/'));
const { chatPresentationTask: CHAT_PRESENTATION_TASK, timeContextTask: TIME_CONTEXT_TASK } = PROMPTS_V7;
const {
  speechDraftTask: SPEECH_DRAFT_TASK,
  speechReviewTask: SPEECH_REVIEW_TASK,
  momentPostTask: MOMENT_POST_TASK,
} = PROMPTS_V7;

/** Longest welcome line carried into a request, in code points. */
const OPENING_MAX = 500;

// The app accepts text only from players; the draft and review prompts both state this (responseConstraints.playerInputKinds).
const PLAYER_INPUT_KINDS = ['text'] as const;
const PLAYER_CHANNEL_RULES = PROMPTS_V7.playerChannelRules;
// Help vs. tool abuse, in-character deflection, distress carve-out and slang; both stages share it (Part 11b).
const CHAT_BOUNDARY_RULES = PROMPTS_V7.chatBoundaryRules;

export const TEXT_SYSTEM_PROMPT =
  TEXT_CONTENT_RULES +
  '\n' +
  PLAYER_CHANNEL_RULES +
  '\n' +
  CHAT_BOUNDARY_RULES +
  PROMPTS_V7.draftSystemBody +
  CHAT_PRESENTATION_TASK +
  TIME_CONTEXT_TASK;

export const TEXT_REVIEW_PROMPT =
  TEXT_CONTENT_RULES +
  '\n' +
  PLAYER_CHANNEL_RULES +
  '\n' +
  CHAT_BOUNDARY_RULES +
  PROMPTS_V7.reviewSystemBody +
  CHAT_PRESENTATION_TASK +
  PROMPTS_V7.reviewFinalCheck +
  TIME_CONTEXT_TASK;

export function promptTimestamp(at: number, now: number, timeZone: string) {
  const local = localTime(at, timeZone),
    current = localTime(now, timeZone);
  const minutes = Math.floor((now - at) / 60_000);
  return {
    localTime: `${local.date} ${String(Math.floor(local.minute / 60)).padStart(2, '0')}:${String(local.minute % 60).padStart(2, '0')}`,
    calendarDaysAgo: (Date.parse(current.date + 'T00:00:00Z') - Date.parse(local.date + 'T00:00:00Z')) / 86_400_000,
    elapsed:
      minutes < 0
        ? '时间晚于当前时钟，间隔未知'
        : minutes < 1
          ? '不足1分钟'
          : minutes < 60
            ? `${minutes}分钟`
            : `${Math.floor(minutes / 60)}小时${minutes % 60}分钟`,
  };
}

/** Every prompts/v7 file, in file-name order, so editing any block (including the voice tasks) changes the hash. */
export const promptBlocks = (blocks: Record<string, string> = PROMPTS_V7) =>
  Object.entries(blocks).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

export const textPromptHash = (blocks: Record<string, string> = PROMPTS_V7) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        TEXT_SYSTEM_PROMPT,
        TEXT_REVIEW_PROMPT,
        MOMENT_POST_TASK,
        PLAYER_INPUT_KINDS,
        protocolFingerprint(),
        promptBlocks(blocks),
      ]),
    )
    .digest('hex');

export function promptMessages(request: TextGenerationRequest) {
  ensure(
    request.character.id === request.scope.characterId && request.character.fictional === true,
    'INVALID_TEXT_SCOPE',
  );
  ensure(
    Number.isSafeInteger(request.now) && request.now >= 0 && typeof request.mustClose === 'boolean',
    'INVALID_TEXT_REQUEST',
  );
  ensure(
    request.priorServiceFailure === undefined || typeof request.priorServiceFailure === 'boolean',
    'INVALID_TEXT_REQUEST',
  );
  ensure(
    request.relationship !== undefined && ['new', 'friend', 'close_friend', 'lover'].includes(request.relationship),
    'INVALID_RELATIONSHIP',
  );
  ensure(
    Array.isArray(request.requiredMessageIds) &&
      request.requiredMessageIds.length <= 32 &&
      new Set(request.requiredMessageIds).size === request.requiredMessageIds.length &&
      request.requiredMessageIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 128),
    'INVALID_COVERAGE',
  );
  ensure(Array.isArray(request.messages) && request.messages.length <= 64, 'INVALID_TEXT_REQUEST');
  ensure(
    Array.isArray(request.evidence) &&
      request.evidence.length <= 12 &&
      new Set(request.evidence.map((item) => item.id)).size === request.evidence.length &&
      request.evidence.every(
        (item) =>
          typeof item.id === 'string' &&
          item.id.length > 0 &&
          item.id.length <= 128 &&
          typeof item.kind === 'string' &&
          typeof item.text === 'string' &&
          item.text.length <= 8000 &&
          Number.isSafeInteger(item.observedAt) &&
          item.observedAt >= 0,
      ),
    'INVALID_SOURCE_EVIDENCE',
  );
  const conversation = request.conversation;
  if (conversation) {
    ensure(
      ['group', 'moment', 'moment_post'].includes(conversation.kind) &&
        typeof conversation.name === 'string' &&
        conversation.name.length <= 80 &&
        Array.isArray(conversation.members) &&
        conversation.members.length >= (conversation.kind === 'group' ? 2 : 1) &&
        conversation.members.length <= 32 &&
        conversation.members.every(
          (member) =>
            typeof member.id === 'string' &&
            member.id.length > 0 &&
            member.id.length <= 128 &&
            typeof member.name === 'string' &&
            member.name.length <= 100,
        ) &&
        new Set(conversation.members.map((member) => member.id)).size === conversation.members.length &&
        conversation.members.some((member) => member.id === request.character.id),
      'INVALID_TEXT_SCOPE',
    );
    if (conversation.kind === 'moment')
      ensure(
        typeof conversation.postMessageId === 'string' &&
          request.messages.some((message) => message.id === conversation.postMessageId),
        'INVALID_TEXT_SCOPE',
      );
    if (conversation.kind === 'moment_post')
      ensure(
        request.requiredMessageIds.length === 0 &&
          request.messages.length === 0 &&
          !request.playerIntroduction &&
          !request.relationshipContext &&
          !request.sceneContext &&
          !request.proactiveTopic &&
          request.deliveryMode === 'text' &&
          !request.mustClose,
        'INVALID_TEXT_SCOPE',
      );
  }
  // Part 26a: the opening line belongs to a normal private chat only; a group, a moment or a moment post never carries it.
  if (request.opening !== undefined)
    ensure(
      !conversation &&
        typeof request.opening === 'object' &&
        request.opening !== null &&
        typeof request.opening.text === 'string' &&
        request.opening.text.trim().length > 0 &&
        [...request.opening.text].length <= OPENING_MAX,
      'INVALID_TEXT_REQUEST',
    );
  const authors = new Set(conversation?.members.map((member) => member.id) ?? [request.character.id]);
  for (const message of request.messages) {
    ensure(
      message.worldId === request.scope.worldId && message.conversationId === request.scope.conversationId,
      'INVALID_TEXT_SCOPE',
    );
    ensure(
      (message.authorKind === 'player' || (message.authorKind === 'character' && authors.has(message.authorId))) &&
        typeof message.text === 'string' &&
        message.text.length <= 8000,
      'INVALID_TEXT_SCOPE',
    );
  }
  ensure(
    request.chatReset === undefined ||
      (Number.isSafeInteger(request.chatReset.at) && isWebResetBy(request.chatReset.by)),
    'INVALID_TEXT_REQUEST',
  );
  const playerFacts = request.playerFacts ?? [];
  ensure(
    Array.isArray(playerFacts) &&
      playerFacts.length <= 20 &&
      playerFacts.every(
        (fact) =>
          typeof fact.factKey === 'string' &&
          fact.factKey.length > 0 &&
          [...fact.factKey].length <= 64 &&
          typeof fact.statement === 'string' &&
          [...fact.statement].length <= 240,
      ),
    'INVALID_TEXT_REQUEST',
  );
  const ids = new Set(request.messages.map((message) => message.id));
  const playerIds = new Set(
    request.messages.filter((message) => message.authorKind === 'player').map((message) => message.id),
  );
  ensure(
    ids.size === request.messages.length && request.requiredMessageIds.every((id) => playerIds.has(id)),
    'INVALID_COVERAGE',
  );
  const clarifications = request.clarifications ?? [];
  ensure(
    Array.isArray(clarifications) &&
      clarifications.length <= 32 &&
      new Set(clarifications.map((item) => item.messageId)).size === clarifications.length &&
      clarifications.every(
        (item) =>
          request.requiredMessageIds.includes(item.messageId) &&
          Array.isArray(item.messages) &&
          item.messages.length >= 1 &&
          item.messages.length <= 6 &&
          item.messages.every(
            (message) =>
              typeof message.id === 'string' &&
              message.id.length > 0 &&
              message.id.length <= 128 &&
              typeof message.text === 'string' &&
              [...message.text].length <= 160,
          ),
      ),
    'INVALID_CLARIFICATION_CONTEXT',
  );
  // Part 24a: a request that carries `cast` was frozen with the cast prompt files of this build; anything else is not read.
  const cast = request.cast;
  if (cast !== undefined)
    ensure(
      typeof cast === 'object' &&
        cast !== null &&
        Number.isSafeInteger(cast.version) &&
        cast.version > 0 &&
        typeof cast.digest === 'string' &&
        /^[a-f0-9]{64}$/.test(cast.digest) &&
        cast.promptHash === castPromptHash() &&
        typeof cast.view === 'object' &&
        cast.view !== null &&
        JSON.stringify(cast.view).length <= CAST_LIMITS.viewMax,
      'INVALID_CAST_CONTEXT',
    );
  const local = localTime(request.now, request.character.schedule.timeZone);
  const describeTime = (at: number) => promptTimestamp(at, request.now, request.character.schedule.timeZone);
  const coveredTimes = request.messages
    .filter((message) => request.requiredMessageIds.includes(message.id))
    .map((message) => message.createdAt);
  let age: number | null = null;
  if (request.character.birthDate !== undefined) {
    ensure(validBirthDate(request.character.birthDate), 'INVALID_BIRTH_DATE');
    const birth = request.character.birthDate;
    age = Number(local.date.slice(0, 4)) - Number(birth.slice(0, 4)) - (local.date.slice(5) < birth.slice(5) ? 1 : 0);
    ensure(age >= 0 && age <= 150, 'INVALID_BIRTH_DATE');
  }
  const content = JSON.stringify({
    responseConstraints: {
      playerInputKinds: PLAYER_INPUT_KINDS,
      expressionEnum: EXPRESSIONS,
      deliveryMode: request.deliveryMode ?? 'text',
      interactionKind:
        conversation?.kind === 'moment_post'
          ? 'moment_post'
          : request.proactiveTopic
            ? 'proactive_private_contact'
            : 'reply',
      bubbleLimits: bubbleLimits(request.deliveryMode),
      contextCoverage: { messages: 'bounded_excerpt', groupEvidence: 'observed_excerpt_only' },
    },
    character: {
      id: request.character.id,
      name: request.character.name,
      persona: request.character.persona,
      authorCanon: request.character.authorCanon ?? null,
    },
    // Right after `character`, so the per-character prefix of the prompt stays stable (DeepSeek's prefix cache). Absent, not null,
    // while the switch is off: those prompts are byte-identical to what they were before Part 24a.
    ...(cast ? { cast: { view: cast.view } } : {}),
    age,
    relationship: conversation ? null : request.relationship,
    relationshipContext: request.relationshipContext ?? null,
    playerIntroduction: request.playerIntroduction ?? null,
    playerFacts: playerFacts.map(({ factKey, statement }) => ({ factKey, statement })),
    conversation: conversation ?? null,
    memories: (request.memories ?? []).map((memory) => ({
      ...memory,
      lastMentionTime: describeTime(memory.lastSeenAt),
      episodes: memory.episodes.map(({ sources, ...episode }) => ({
        ...episode,
        recordedTime: describeTime(episode.at),
        excerpts: episode.excerpts.map((excerpt) => ({ ...excerpt, sentTime: describeTime(excerpt.at) })),
        ...(sources?.length ? { sourceEvidenceIds: sources.map((source) => source.id) } : {}),
      })),
    })),
    memoryCorrections: (request.memoryCorrections ?? []).map((item) => ({
      ...item,
      recordedTime: describeTime(item.recordedAt),
    })),
    sceneContext: request.sceneContext ?? null,
    evidence: request.evidence.map((item) => ({ ...item, observedTime: describeTime(item.observedAt) })),
    shortTermTurns: (request.shortTermTurns ?? []).map((turn) => ({ ...turn, publishedTime: describeTime(turn.at) })),
    clarifications,
    proactiveTopic: request.proactiveTopic ?? null,
    requiredMessageIds: request.requiredMessageIds,
    mustClose: request.mustClose,
    // Right before `messages`; key absent (not null) when there is no opening, so those prompts are byte-identical to before Part 26a.
    ...(request.opening
      ? { opening: [{ authorKind: 'character', delivery: 'voice', text: request.opening.text }] }
      : {}),
    // After the opening and before `messages`; absent unless the player has reset this chat, so every other prompt is what it was.
    ...(request.chatReset
      ? {
          chatReset: webResetContextLine(
            request.chatReset.by,
            describeTime(request.chatReset.at).localTime,
            request.chatReset.opening === true,
          ),
        }
      : {}),
    messages: request.messages.map(({ id, authorKind, authorId, text, createdAt, mentionedCharacterIds, replyTo }) => ({
      id,
      authorKind,
      text,
      ...(authorKind === 'player' && (!conversation || conversation.kind === 'group') ? dialogueParts(text) : {}),
      createdAt,
      sentTime: describeTime(createdAt),
      ...(replyTo ? { replyTo } : {}),
      ...(conversation ? { authorId, mentionedCharacterIds: mentionedCharacterIds ?? [] } : {}),
    })),
    characterTimeZone: request.character.schedule.timeZone,
    characterLocalTime: `${local.date} ${String(Math.floor(local.minute / 60)).padStart(2, '0')}:${String(local.minute % 60).padStart(2, '0')}`,
    localWeekday: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][local.day],
    responseTiming: {
      oldestCoveredInput: coveredTimes.length ? describeTime(Math.min(...coveredTimes)) : null,
      newestCoveredInput: coveredTimes.length ? describeTime(Math.max(...coveredTimes)) : null,
      priorServiceFailure: request.priorServiceFailure ?? null,
    },
  });
  ensure(content.length <= 200_000, 'TEXT_CONTEXT_TOO_LARGE');
  return [
    {
      role: 'system' as const,
      content:
        TEXT_SYSTEM_PROMPT +
        (conversation?.kind === 'moment_post'
          ? MOMENT_POST_TASK
          : request.deliveryMode === 'voice'
            ? SPEECH_DRAFT_TASK
            : '') +
        (cast ? CAST_CONTEXT_PROMPT : '') +
        // Part 24c: a seed character ("成长中") is read with one more block; any other character's bytes are unchanged.
        (request.character.seed === true ? SEED_CHARACTER_PROMPT : ''),
    },
    { role: 'user' as const, content },
  ];
}

export function reviewPromptMessages(request: TextGenerationRequest, draft: TextDraft) {
  const messages = promptMessages(request);
  messages[0]!.content =
    TEXT_REVIEW_PROMPT +
    (request.conversation?.kind === 'moment_post'
      ? MOMENT_POST_TASK
      : request.deliveryMode === 'voice'
        ? SPEECH_REVIEW_TASK
        : '') +
    (request.cast ? CAST_REVIEW_PROMPT : '') +
    (request.character.seed === true ? SEED_REVIEW_PROMPT : '');
  messages[1]!.content = JSON.stringify({
    ...JSON.parse(messages[1]!.content),
    draftPresentationCheck: inspectBubbles(draft.bubbles, bubbleLimits(request.deliveryMode)[draft.mode]),
    draftPresentation: { mode: draft.mode, bubbles: draft.bubbles, endsSession: draft.endsSession },
  });
  ensure(messages[1]!.content.length <= 210_000, 'TEXT_CONTEXT_TOO_LARGE');
  return messages;
}

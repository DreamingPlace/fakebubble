import { turnMemberIds, turnMembersOf, turnQuotes } from '../turns/web-turns.ts';
import { broadcastContextMessages } from '../broadcast/web-broadcast-read.ts';
import { createHash } from 'node:crypto';
import type {
  CharacterScope,
  DialogueCandidate,
  MessageDTO,
  TextGenerationRequest,
} from '../../../packages/contracts/index.ts';
import { DIALOGUE } from '../../../packages/domain/dialogue.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { protocolFingerprint } from './accepted-text-protocol.ts';
import { resolveVoiceModel, type VoiceModelBinding } from '../../../packages/contracts/audio.ts';
import { groupKickedLine, groupRenamedLine } from '../../../packages/contracts/web-groups.ts';
import { NEW_PLAYER_RELATIONSHIP } from '../../../packages/contracts/relationships.ts';
import { siteVoiceModel } from './web-voice-model-setting.ts';
import { readNaturalWriter } from './web-natural-writer.ts';
import { readWriter } from './web-writer-setting.ts';
import { writerPins } from './writer-v8.ts';
import { latestChatReset } from '../admission/web-chat-reset-schema.ts';
import { WEB_RESET_BEATS } from '../../../packages/contracts/web-chat-reset.ts';
import { textPromptHash } from './accepted-text-prompt.ts';
import { recallMemories, recallPlayerFacts } from '../memory/memory.ts';
import { embeddingHash } from '../memory/memory-embeddings.ts';
import { queryText } from './web-embed-ledger.ts';
import { memoryVersion, recallCorrections } from '../memory/memory-review.ts';
import { playerContextKey, playerIntroduction } from '../conversation/player-profile.ts';
import { relationshipContext, relationshipVersion } from '../conversation/relationships.ts';
import { projectedSceneStyle, sceneRevision, sceneState } from '../conversation/scenes.ts';
import { userStore } from '../platform/store-boundary.ts';
import type { WebRuntimeStore as WebStore } from '../platform/web-store-contract.ts';
import { readInputSnapshot } from './web-input-snapshot.ts';
import { recallsMemory } from '../admission/web-free-tier.ts';
import { castDigest, castRequestContext, readPublication } from '../cast/cast-store.ts';
import { compileFullView } from '../cast/cast-compile.ts';
import { CAST_SELECT_BUDGET, CAST_SELECT_TURNS, selectCastView } from '../cast/cast-select.ts';
import { readMemeLibrary } from '../memes/web-meme-library.ts';
import { matchMemes } from '../memes/meme-match.ts';
import { MEME_TURNS, readMemeUse } from '../../../packages/contracts/web-memes.ts';
import { castPromptHash } from './cast-prompt.ts';
import { frozenOpening, openingForWriter } from './opening-line.ts';
import { writerOwnNames } from './writer-own-names.ts';
import { todayTeammates, writerTeammates } from './writer-roster.ts';
import { todayContextAt } from './today-context.ts';
import { recentNewsAt, requestCharacter, settledAt } from './recent-news.ts';
import { groupEvents, groupOf } from '../groups/web-group-conversation.ts';
import { MAX_RECENT_AIMS } from './writer-plan.ts';

/** Messages (published prior turns + the current input) a request carries; the opening is added only when none was cut. */
const HISTORY_WINDOW = 24;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
interface MessageRow {
  id: string;
  world_id: string;
  conversation_id: string;
  author_kind: 'player' | 'character';
  author_id: string;
  body: string;
  created_at: number;
  delivery: 'text' | 'voice';
  voice_fallback: number;
  media_id: string | null;
  proactive: number;
  /** The characters a group bubble mentions; NULL on every other message. */
  mentioned_ids_json: string | null;
  seq: number;
}
interface RequestRow {
  operation_id: string;
  principal_id: string;
  player_id: string;
  world_id: string;
  conversation_id: string;
  character_id: string;
  input_message_id: string;
  request_json: string;
  request_digest: string;
  protocol_digest: string;
  prompt_digest: string;
  memory_version: number;
  player_context_key: string;
  relationship_version: number;
  scene_revision: number;
  voice_version: string;
  frozen_at: number;
}
const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, at) => id === b[at]);

function dto(row: MessageRow): MessageDTO {
  return {
    id: row.id,
    worldId: row.world_id,
    conversationId: row.conversation_id,
    authorKind: row.author_kind,
    authorId: row.author_id,
    text: row.body,
    createdAt: row.created_at,
    delivery: row.delivery,
    voiceFallback: !!row.voice_fallback,
    mediaId: row.media_id,
    proactive: !!row.proactive,
    ...(row.mentioned_ids_json ? { mentionedCharacterIds: JSON.parse(row.mentioned_ids_json) as string[] } : {}),
  };
}

/** The player's input embedded for this reply: in memory only, produced before the freeze and never stored. */
/** The key is absent (not an empty list) when the character has no names, so the request is what it was. */
const ownNamesKey = (names: ReturnType<typeof writerOwnNames>) => (names.length ? { ownNames: names } : {});

export interface QueryEmbedding {
  model: string;
  vector: Float32Array;
  /** sha256 of the exact text that was embedded */
  digest: string;
}

const withoutTestOverride = <T extends { testOverride?: unknown }>({ testOverride: _drop, ...rest }: T) => rest;

/**
 * The protocol and prompt digests a stored request must carry: v7's for a request without `writer`, the pinned v8 ones for a v8
 * request. Anything else (a v8 request holding v7 pins, or the reverse) is refused.
 */
export function framePinsMatch(
  row: { protocol_digest: string; prompt_digest: string },
  request: Pick<TextGenerationRequest, 'writer' | 'writerProfile' | 'writerMemes'>,
) {
  if (request.writer === 'v8') {
    const pins = writerPins(request.writerProfile === true, request.writerMemes === true);
    return row.protocol_digest === pins.protocolDigest && row.prompt_digest === pins.promptDigest;
  }
  return (
    request.writer === undefined &&
    digest(JSON.stringify(protocolFingerprint())) === row.protocol_digest &&
    textPromptHash() === row.prompt_digest
  );
}

/**
 * Caller owns the first text-claim transaction. Never scans unproven messages as context. The optional query
 * embedding was computed BEFORE this call (the claim waits for it, up to its short timeout), so the recall result frozen
 * here is final and the request stays immutable; without it recall is lexical only.
 */
export function freezeWebV7Request(store: WebStore, operationId: string, now: number, queryEmbedding?: QueryEmbedding) {
  ensure(!store.get('SELECT 1 FROM web_v7_requests WHERE operation_id=?', operationId), 'WEB_V7_REQUEST_EXISTS');
  const operation = store.get<{
    id: string;
    principal_id: string;
    world_id: string;
    conversation_id: string;
    character_id: string;
    input_message_id: string;
    conversation_kind: 'private' | 'group';
  }>(
    `SELECT *,(SELECT kind FROM conversations c WHERE c.world_id=o.world_id AND c.id=o.conversation_id) conversation_kind
    FROM web_operations o WHERE id=?`,
    operationId,
  );
  ensure(operation, 'WEB_OPERATION_NOT_FOUND');
  const input = readInputSnapshot(store, {
    operation_id: operation.id,
    principal_id: operation.principal_id,
    world_id: operation.world_id,
    conversation_id: operation.conversation_id,
    character_id: operation.character_id,
    input_message_id: operation.input_message_id,
  });
  const scope: CharacterScope = {
    playerId: input.player_id,
    worldId: input.world_id,
    conversationId: input.conversation_id,
    characterId: input.character_id,
  };
  // 重新开始: the chat the writer reads starts at the latest reset (its opening line's input is the first message of the window).
  // Nothing from before it is read: no earlier turn, no broadcast, no opening line, no short-term turn.
  const reset = latestChatReset(store, input.world_id, input.conversation_id);
  // A private chat's turns are all this character's. In a group she reads what every member answered; what is hers alone (her
  // memories, her short-term turns, her purposes) stays keyed to her.
  const group = operation.conversation_kind === 'group' ? groupOf(store, input.world_id, input.conversation_id) : null;
  // A turn stands where its input message does. In a group a later speaker's input is another member's line, which is gone when
  // that character was deleted: its turn then stands at its own first line, and before the turn that answered that line.
  const firstLine = `(SELECT min(l.seq) FROM web_publication_items i JOIN messages l ON l.id=i.message_id
    WHERE i.operation_id=p.operation_id)`;
  const at = group ? `coalesce(m.seq,${firstLine})` : 'm.seq';
  const prior = store.all<{
    operation_id: string;
    input_message_id: string;
    job_id: string;
    character_id: string;
    input_author: 'player' | 'character' | null;
  }>(
    `SELECT p.operation_id,p.input_message_id,p.job_id,p.character_id,m.author_kind input_author
    FROM web_publications p ${group ? 'LEFT JOIN' : 'JOIN'} messages m ON m.id=p.input_message_id
    WHERE p.principal_id=? AND p.player_id=? AND p.world_id=? AND p.conversation_id=?
      ${group ? '' : 'AND p.character_id=?'} AND ${at}<? AND ${at}>=? ORDER BY ${at}${group ? `,${firstLine}` : ''}`,
    operation.principal_id,
    input.player_id,
    input.world_id,
    input.conversation_id,
    ...(group ? [] : [input.character_id]),
    input.input_seq,
    reset?.seq ?? 0,
  );
  const allowed = new Set<string>([input.input_message_id]);
  const orderedIds: string[] = [];
  const priorJobs = new Set(prior.map((row) => row.job_id));
  // The bubbles and the published lines of every prior turn are read together, once each: the number of reads does not depend on the
  // length of the chat. This turn's own bubbles ride along with the bubbles of the prior ones.
  const bubbles = turnMembersOf(store, [
    ...prior,
    { operation_id: operationId, input_message_id: input.input_message_id },
  ]);
  const lines = publishedLines(
    store,
    prior.map((row) => row.operation_id),
  );
  // Each message once: the line a later speaker of a group turn answers is already there as the line of the one before it.
  const read = new Set<string>();
  const add = (id: string) => {
    allowed.add(id);
    if (read.has(id)) return;
    read.add(id);
    orderedIds.push(id);
  };
  for (const row of prior) {
    // A prior turn answered every bubble of its batch (a single message answered itself), in the order they were sent. A later
    // speaker of a group turn answered a line, which is read with the reply that said it.
    if (row.input_author === 'player') bubbles.get(row.operation_id)!.forEach(add);
    lines.get(row.operation_id)?.forEach(add);
  }
  // This turn's own bubbles, in order; the last one is the input message.
  const members = bubbles.get(operationId)!;
  members.forEach(add);
  // What the character was broadcast to this player is the character's own earlier message in this conversation, in order.
  const broadcast = broadcastContextMessages(
    store,
    {
      principalId: operation.principal_id,
      worldId: scope.worldId,
      conversationId: scope.conversationId,
      characterId: scope.characterId,
    },
    input.input_seq,
  ).filter((item) => item.seq >= (reset?.seq ?? 0));
  if (broadcast.length) {
    const seqs = new Map(
      store
        .all<{ id: string; seq: number }>(
          `SELECT id,seq FROM messages WHERE world_id=? AND conversation_id=? AND id IN (SELECT value FROM json_each(?))`,
          scope.worldId,
          scope.conversationId,
          JSON.stringify(orderedIds),
        )
        .map((row) => [row.id, row.seq] as const),
    );
    for (const item of broadcast) {
      allowed.add(item.id);
      seqs.set(item.id, item.seq);
      const at = orderedIds.findIndex((id) => (seqs.get(id) ?? Number.MAX_SAFE_INTEGER) > item.seq);
      orderedIds.splice(at === -1 ? orderedIds.length : at, 0, item.id);
    }
  }
  // A source this reply may not read is left out of THIS request and counted under its refusal code; the reply itself still goes on. The
  // checks run before v7 ranking and the limit, so a skipped topic never changes which of the others are selected.
  const skipped = new Map<string, number>();
  const skip = (code: string) => skipped.set(code, (skipped.get(code) ?? 0) + 1);
  const brokenTopics = new Set<string>();
  const trusted = (json: string) => {
    let ids: unknown;
    try {
      ids = JSON.parse(json);
    } catch {
      return false;
    }
    return Array.isArray(ids) && ids.every((id) => typeof id === 'string' && allowed.has(id));
  };
  for (const episode of store.all<{ job_id: string; topic_key: string; evidence_ids_json: string }>(
    `SELECT job_id,topic_key,evidence_ids_json FROM memory_episodes WHERE world_id=? AND conversation_id=? AND character_id=?`,
    scope.worldId,
    scope.conversationId,
    scope.characterId,
  ))
    if (!priorJobs.has(episode.job_id) || !trusted(episode.evidence_ids_json)) {
      if (!brokenTopics.has(episode.topic_key)) skip('WEB_V7_MEMORY_SOURCE_UNTRUSTED');
      brokenTopics.add(episode.topic_key);
    }
  for (const topic of store.all<{ topic_key: string }>(
    `SELECT t.topic_key FROM memory_topics t WHERE t.world_id=? AND t.conversation_id=?
    AND t.character_id=? AND NOT EXISTS (SELECT 1 FROM memory_episodes e
      WHERE e.world_id=t.world_id AND e.conversation_id=t.conversation_id
        AND e.character_id=t.character_id AND e.topic_key=t.topic_key)`,
    scope.worldId,
    scope.conversationId,
    scope.characterId,
  )) {
    if (!brokenTopics.has(topic.topic_key)) skip('WEB_V7_MEMORY_SOURCE_UNTRUSTED');
    brokenTopics.add(topic.topic_key);
  }
  for (const source of store.all<{ topic_key: string }>(
    `SELECT DISTINCT topic_key FROM memory_episode_sources WHERE world_id=? AND conversation_id=? AND character_id=?`,
    scope.worldId,
    scope.conversationId,
    scope.characterId,
  )) {
    if (!brokenTopics.has(source.topic_key)) skip('WEB_V7_EXTERNAL_EVIDENCE_UNSUPPORTED');
    brokenTopics.add(source.topic_key);
  }
  const brokenCorrections = new Set<string>();
  for (const row of store.all<{ topic_key: string; evidence_ids_json: string }>(
    `SELECT topic_key,evidence_ids_json FROM memory_corrections
    WHERE world_id=? AND conversation_id=? AND character_id=?`,
    scope.worldId,
    scope.conversationId,
    scope.characterId,
  ))
    if (!trusted(row.evidence_ids_json)) {
      if (!brokenCorrections.has(row.topic_key)) skip('WEB_V7_CORRECTION_SOURCE_UNTRUSTED');
      brokenCorrections.add(row.topic_key);
    }
  // The relationship and scene states are running totals of their events: one event from a reply that was never published taints the
  // total, so the whole context is left out of this request (the reply then carries no relationship or scene update).
  const relationshipUntrustedCount = store
    .all<{ job_id: string }>(
      `SELECT job_id FROM relationship_events WHERE world_id=?
    AND conversation_id=? AND character_id=?`,
      scope.worldId,
      scope.conversationId,
      scope.characterId,
    )
    .filter((row) => !priorJobs.has(row.job_id)).length;
  const relationshipUntrusted = relationshipUntrustedCount > 0;
  if (relationshipUntrusted) skip('WEB_V7_RELATIONSHIP_SOURCE_UNTRUSTED');
  const sceneUntrustedCount = store
    .all<{ job_id: string }>(
      `SELECT job_id FROM scene_events WHERE world_id=?
    AND conversation_id=? AND character_id=? AND source='dialogue'`,
      scope.worldId,
      scope.conversationId,
      scope.characterId,
    )
    .filter((row) => !priorJobs.has(row.job_id)).length;
  const sceneUntrusted = sceneUntrustedCount > 0;
  if (sceneUntrusted) skip('WEB_V7_SCENE_SOURCE_UNTRUSTED');
  const ids = orderedIds.slice(-HISTORY_WINDOW),
    source = store.all<MessageRow>(
      `SELECT * FROM messages
    WHERE world_id=? AND conversation_id=? AND id IN (${ids.map(() => '?').join(',')})`,
      scope.worldId,
      scope.conversationId,
      ...ids,
    );
  const byId = new Map(source.map((row) => [row.id, row]));
  const selected = ids.map((id) => byId.get(id));
  ensure(
    selected.some((row) => row?.id === input.input_message_id) &&
      selected.every((row) => row && (row.id === input.input_message_id || allowed.has(row.id))),
    'WEB_V7_CONTEXT_SOURCE_INVALID',
  );
  // The events of the same stretch: from the oldest message carried, or from the start when nothing was cut. One made after the
  // input message is among them, since the member writes after it. Never more of them than messages.
  const events = group
    ? groupEvents(
        store,
        scope.worldId,
        scope.conversationId,
        orderedIds.length > HISTORY_WINDOW ? selected[0]!.created_at : 0,
        Number.MAX_SAFE_INTEGER,
      ).slice(-HISTORY_WINDOW)
    : [];
  const frozen = JSON.parse(input.template_json) as TextGenerationRequest['character'];
  ensure(
    frozen &&
      frozen.id === scope.characterId &&
      frozen.version === input.template_version &&
      frozen.fictional === true &&
      typeof frozen.persona === 'string' &&
      frozen.schedule !== undefined,
    'WEB_V7_TEMPLATE_INVALID',
  );
  // The card as it reads now, for everything below: a 近期动态 that is over has left its lasting line in its field.
  const template = settledAt(frozen, now);
  const snapshotCast = castRequestContext(input);
  const relationship = store.get<{ relationship: TextGenerationRequest['relationship'] }>(
    'SELECT relationship FROM world_characters WHERE world_id=? AND character_id=?',
    scope.worldId,
    scope.characterId,
  )?.relationship;
  ensure(relationship, 'WEB_CHARACTER_UNAVAILABLE');
  const access = store.get<{ kind: 'guest' | 'account'; active: number | null }>(
    `SELECT p.kind,a.active FROM web_principals p LEFT JOIN web_accounts a ON a.principal_id=p.id
      WHERE p.id=? AND p.player_id=? AND p.world_id=?`,
    operation.principal_id,
    scope.playerId,
    scope.worldId,
  );
  ensure(
    access && (access.kind === 'guest' || (access.kind === 'account' && access.active === 1)),
    'WEB_V7_MEMORY_ENTITLEMENT_REQUIRED',
  );
  const recalls = recallsMemory(store, access.kind, operation.principal_id);
  const query = input.input_body;
  // A vector counts only for exactly the text that was embedded: the frozen input.
  const semantic =
    queryEmbedding && queryEmbedding.digest === embeddingHash(queryText(query))
      ? { model: queryEmbedding.model, vector: queryEmbedding.vector }
      : undefined;
  const memories = recalls ? recallMemories(userStore(store), scope, now, query, 12, semantic, brokenTopics) : [];
  const corrections = recalls
    ? recallCorrections(
        userStore(store),
        scope,
        query,
        memories.map((memory) => memory.key),
        { skipTopics: brokenCorrections, onSkip: skip },
      )
    : [];
  // Closeness and the scene belong to the two of them: a group has neither.
  const relationshipState =
    group || relationshipUntrusted ? null : relationshipContext(userStore(store), scope, relationship);
  const scene = group || sceneUntrusted ? null : sceneState(userStore(store), scope, now);
  const shortTermTurns = priorJobs.size
    ? store
        .all<{ job_id: string; at: number }>(
          `SELECT p.job_id,min(m.created_at) at
    FROM web_publications p JOIN web_publication_items i ON i.operation_id=p.operation_id
      AND i.origin IN ('narrative','text_fallback')
      JOIN messages m ON m.id=i.message_id WHERE p.principal_id=? AND p.player_id=? AND p.world_id=?
      AND p.conversation_id=? AND p.character_id=? AND m.created_at>?
      AND p.job_id IN (SELECT value FROM json_each(?))
    GROUP BY p.job_id ORDER BY max(m.seq) DESC LIMIT 8`,
          operation.principal_id,
          scope.playerId,
          scope.worldId,
          scope.conversationId,
          scope.characterId,
          now - DIALOGUE.shortMemoryMs,
          JSON.stringify([...priorJobs]),
        )
        .reverse()
        .map((row) => ({ job_id: row.job_id, at: row.at }))
    : [];
  const shortTermBubbles = shortTermMessages(
    store,
    scope,
    shortTermTurns.map((turn) => turn.job_id),
  );
  // The welcome line of the frozen revision is the character's first line when nothing was cut from the eligible history:
  // every published prior turn and the current input fit the window. Unpublished or failed inputs are not eligible history.
  const opening =
    !group && !reset && orderedIds.length <= HISTORY_WINDOW
      ? frozenOpening(store, scope.characterId, input.template_version, scope.worldId)
      : undefined;
  const introduction = playerIntroduction(userStore(store), scope);
  const facts = recalls ? recallPlayerFacts(userStore(store), scope) : [];
  // The owner's switch is read ONCE, here, and frozen with the request. v7 requests gain no key at all.
  // 新+档案 ('v8p') is the v8 writer plus the profile flag, frozen with the request (the 多轮预演 column's request).
  const choice = readWriter(store);
  // A group is always written on the natural path of 新+档案, whatever the two switches say; 新+档案+梗 keeps its memes there too.
  const v8 = group !== null || choice !== 'v7';
  // 新+档案+梗. The player's last messages of THIS window (the published prior turns and the input, nothing unproven),
  // latest first, are read for dictionary terms and for the cast selection; both results are frozen in the request.
  const memes = choice === 'v8m';
  const profile = group !== null || choice === 'v8p' || memes;
  // 自然度新版 (新+档案 and 新+档案+梗 only): read once here and frozen with the request; it selects the cast as 新+档案+梗 does.
  const natural = group !== null || (profile && readNaturalWriter(store));
  const playerTexts =
    memes || natural
      ? selected
          .filter((row) => row?.author_kind === 'player')
          .map((row) => row!.body)
          .reverse()
          .slice(0, Math.max(MEME_TURNS, CAST_SELECT_TURNS))
      : [];
  // The EFFECTIVE library (shipped + the owner's own entries, with his edits, switches and deletions), read live per reply.
  const effective = memes ? readMemeLibrary(store) : null;
  const memeHits = effective
    ? matchMemes(playerTexts, effective.off, readMemeUse(template), undefined, effective.library)
    : [];
  const teammates = v8 ? writerTeammates(store as never, scope.characterId, now) : [];
  const groupMembers = group
    ? // The player may have removed her after she was picked: this one answer is still a member's.
      [...new Set([...group.memberIds, scope.characterId])].map((id) => ({
        id,
        name:
          id === scope.characterId
            ? template.name
            : // The name her teammates' cards use; a member who is offline has no card.
              (teammates.find((teammate) => teammate.characterId === id)?.card.name ?? templateName(store, id)),
      }))
    : [];
  // The cast the snapshot froze stays the cast of this reply (its publication version); 新+档案+梗 and 自然度新版 keep only what this
  // reply needs.
  const cast =
    (memes || natural) && snapshotCast
      ? (() => {
          const published = readPublication(store, snapshotCast.version);
          ensure(
            published.doc.characters.some((c) => c.characterId === scope.characterId),
            'WEB_V7_CAST_INVALID',
          );
          const view = selectCastView(
            compileFullView(published.doc, scope.characterId),
            playerTexts,
            CAST_SELECT_BUDGET,
            groupMembers.map(({ name }) => name),
          );
          return { ...snapshotCast, digest: castDigest(JSON.stringify(view)), view };
        })()
      : snapshotCast;
  const schemaVersion = store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1;
  const voiceBinding =
    schemaVersion >= 113
      ? store.get<{ voice_version: string; model: VoiceModelBinding }>(
          `SELECT voice_version,model FROM web_provider_voice_bindings
      WHERE character_id=? AND approved=1
        AND source IN ('synthetic_fixture','user_selected')`,
          scope.characterId,
        )
      : undefined;
  const todayContext = v8
    ? todayContextAt(now, template.schedule.timeZone, template.birthDate, todayTeammates(teammates))
    : undefined;
  const recentNews = natural ? recentNewsAt(template, now) : undefined;
  // The quotes of this window's bubbles (same conversation only), as `replyTo`; a request without quotes gains no key.
  const quotes = turnQuotes(store, scope.worldId, scope.conversationId, ids);
  const request: TextGenerationRequest = {
    jobId: operation.id,
    scope: { worldId: scope.worldId, conversationId: scope.conversationId, characterId: scope.characterId },
    now,
    ...(v8 ? { writer: 'v8' as const } : { relationship }),
    ...(profile ? { writerProfile: true as const } : {}),
    ...(memes ? { writerMemes: true as const, ...(memeHits.length ? { memeHits } : {}) } : {}),
    ...(natural ? { naturalWriter: true as const } : {}),
    ...(group
      ? {
          conversation: {
            kind: 'group' as const,
            name: group.name,
            members: groupMembers,
          },
        }
      : {}),
    ...(events.length
      ? {
          groupEvents: events.map((event) => ({
            at: event.createdAt,
            text:
              event.kind === 'renamed'
                ? groupRenamedLine(event.newName)
                : groupKickedLine(templateName(store, event.characterId)),
          })),
        }
      : {}),
    ...(v8 && voiceBinding && resolveVoiceModel(voiceBinding.model, siteVoiceModel(store)) === 'drama-3'
      ? { voiceDirections: true }
      : {}),
    ...(relationshipState
      ? { relationshipContext: v8 ? withoutTestOverride(relationshipState) : relationshipState }
      : {}),
    ...(scene ? { sceneContext: scene } : {}),
    ...(introduction ? { playerIntroduction: introduction } : {}),
    ...(facts.length ? { playerFacts: facts } : {}),
    deliveryMode: 'voice',
    requiredMessageIds: members,
    character: requestCharacter(template, now),
    // Only a snapshot that froze a cast view carries `cast`. The key is absent (not null) otherwise, so the serialized
    // request and its digest are what they were before.
    ...(cast ? { cast } : {}),
    ...(reset
      ? {
          chatReset: {
            at: reset.at,
            by: WEB_RESET_BEATS[reset.beat]!.by,
            ...(input.input_seq === reset.seq ? { opening: true as const } : {}),
          },
        }
      : {}),
    ...(opening
      ? { opening: openingForWriter(opening, v8, selected.filter((row) => row?.author_kind === 'player').length) }
      : {}),
    // The v8 writer's teammates (public catalog data); a v7 request gains no key.
    ...(v8 ? { roster: teammates.map(({ card }) => card) } : {}),
    // Her birthday, a teammate's and the festivals of today and tomorrow by her own calendar; absent on an ordinary day.
    ...(todayContext ? { todayContext } : {}),
    ...(recentNews ? { recentNews } : {}),
    // Her own names with kind and attitude (published cast file + profile settings), whatever CAST_CONTEXT_ENABLED says.
    ...(v8 ? ownNamesKey(writerOwnNames(store as never, scope.characterId, template)) : {}),
    // Her last few purposes in this conversation, read from the stored candidates of her earlier published replies (the
    // plan rides in the candidate JSON; no new column). Absent when there are none, so such a request is what it was.
    ...(v8
      ? recentAimsKey(
          store,
          prior.filter((row) => row.character_id === scope.characterId).map((row) => row.operation_id),
        )
      : {}),
    // A bubble that quotes carries it as `replyTo` (same conversation only); every other message is as it was.
    messages: selected.map((row) => {
      const quote = quotes.get(row!.id);
      return quote ? { ...dto(row!), replyTo: quote } : dto(row!);
    }),
    mustClose: false,
    evidence: [],
    memories,
    memoryCorrections: corrections,
    shortTermTurns: shortTermTurns.map((turn) => ({
      id: turn.job_id,
      at: turn.at,
      messages: shortTermBubbles.get(turn.job_id) ?? [],
    })),
  };
  // Codes and counts only: no id, no topic, no text.
  if (skipped.size) console.log(JSON.stringify({ event: 'web_request_skipped', items: Object.fromEntries(skipped) }));
  if (relationshipUntrusted)
    console.log(
      JSON.stringify({ event: 'web_context_dropped', kind: 'relationship', count: relationshipUntrustedCount }),
    );
  if (sceneUntrusted)
    console.log(JSON.stringify({ event: 'web_context_dropped', kind: 'scene', count: sceneUntrustedCount }));
  const serialized = JSON.stringify(request),
    requestDigest = digest(serialized),
    pins = v8
      ? writerPins(profile, memes)
      : { protocolDigest: digest(JSON.stringify(protocolFingerprint())), promptDigest: textPromptHash() };
  const voiceVersion =
    schemaVersion >= 113
      ? voiceBinding?.voice_version
      : `synthetic_test:${scope.characterId}:${input.template_version}`;
  ensure(voiceVersion, 'WEB_PROVIDER_VOICE_UNAPPROVED');
  store.run(
    `INSERT INTO web_v7_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    operation.id,
    operation.principal_id,
    scope.playerId,
    scope.worldId,
    scope.conversationId,
    scope.characterId,
    input.input_message_id,
    serialized,
    requestDigest,
    pins.protocolDigest,
    pins.promptDigest,
    memoryVersion(userStore(store), scope),
    playerContextKey(userStore(store), scope),
    group ? 0 : relationshipVersion(userStore(store), scope),
    sceneRevision(userStore(store), scope),
    voiceVersion,
    now,
  );
  return requestDigest;
}

const templateName = (store: WebStore, characterId: string) =>
  store.get<{ name: string }>(
    "SELECT json_extract(config_json,'$.name') name FROM character_templates WHERE id=?",
    characterId,
  )!.name;

/**
 * The message ids a published turn put in the chat (its narrative and text-fallback lines), in order, keyed by operation id. One read
 * for any number of turns: the ids travel as ONE bound value through json_each, not as a parameter list.
 */
function publishedLines(store: WebStore, operationIds: readonly string[]) {
  const lines = new Map<string, string[]>();
  if (!operationIds.length) return lines;
  for (const item of store.all<{ operation_id: string; message_id: string }>(
    `SELECT operation_id,message_id FROM web_publication_items
    WHERE operation_id IN (SELECT value FROM json_each(?)) AND origin IN ('narrative','text_fallback')
    ORDER BY operation_id,ordinal`,
    JSON.stringify(operationIds),
  )) {
    const ids = lines.get(item.operation_id);
    if (ids) ids.push(item.message_id);
    else lines.set(item.operation_id, [item.message_id]);
  }
  return lines;
}

/** The bubbles of the short-term turns (same conversation only), in order, keyed by job id: one read for all of them. */
function shortTermMessages(store: WebStore, scope: CharacterScope, jobIds: readonly string[]) {
  const messages = new Map<string, { id: string; text: string; expression: 'neutral' }[]>();
  if (!jobIds.length) return messages;
  for (const row of store.all<{ job_id: string; id: string; text: string; expression: 'neutral' }>(
    `SELECT b.job_id,m.id,m.body text,b.expression
    FROM dialogue_bubbles b JOIN messages m ON m.id=b.message_id
    WHERE b.job_id IN (SELECT value FROM json_each(?)) AND b.world_id=? AND b.conversation_id=?
    ORDER BY b.job_id,b.ordinal`,
    JSON.stringify(jobIds),
    scope.worldId,
    scope.conversationId,
  )) {
    const bubble = { id: row.id, text: row.text, expression: row.expression };
    const list = messages.get(row.job_id);
    if (list) list.push(bubble);
    else messages.set(row.job_id, [bubble]);
  }
  return messages;
}

/** The first purpose of each of her last published replies that carried a plan, oldest first (at most MAX_RECENT_AIMS). */
function recentAimsKey(store: WebStore, operationIds: readonly string[]) {
  const aims: string[] = [];
  if (!store.has('web_provider_candidates', 'table')) return {};
  const last = operationIds.slice(-12);
  const candidates = new Map(
    last.length
      ? store
          .all<{ operation_id: string; candidate_json: string }>(
            `SELECT operation_id,candidate_json FROM web_provider_candidates
            WHERE operation_id IN (SELECT value FROM json_each(?))`,
            JSON.stringify(last),
          )
          .map((row) => [row.operation_id, row] as const)
      : [],
  );
  for (const operationId of last) {
    const row = candidates.get(operationId);
    if (!row) continue;
    try {
      const aim = (JSON.parse(row.candidate_json) as { plan?: { aims?: unknown } }).plan?.aims;
      if (Array.isArray(aim) && typeof aim[0] === 'string') aims.push(aim[0]);
    } catch {
      /* a candidate that does not parse has no aim */
    }
  }
  return aims.length ? { recentAims: aims.slice(-MAX_RECENT_AIMS) } : {};
}

export function readWebV7Request(
  store: WebStore,
  operationId: string,
): { request: TextGenerationRequest; row: RequestRow } {
  const row = store.get<RequestRow>('SELECT * FROM web_v7_requests WHERE operation_id=?', operationId);
  ensure(row && digest(row.request_json) === row.request_digest, 'WEB_V7_REQUEST_INVALID');
  const request = JSON.parse(row.request_json) as TextGenerationRequest;
  ensure(framePinsMatch(row, request), 'WEB_V7_REQUEST_INVALID');
  // A frozen cast view is read with the cast prompt files it was frozen with.
  ensure(request.cast === undefined || request.cast.promptHash === castPromptHash(), 'WEB_V7_REQUEST_INVALID');
  ensure(
    request.jobId === operationId &&
      request.scope.worldId === row.world_id &&
      request.scope.conversationId === row.conversation_id &&
      request.scope.characterId === row.character_id &&
      sameIds(request.requiredMessageIds, turnMemberIds(store, operationId, row.input_message_id)),
    'WEB_V7_REQUEST_INVALID',
  );
  return { request, row };
}

/** Reuse v7 scene consent and later-input checks without creating an old leased job. */
export function checkWebV7SceneAtDispatch(store: WebStore, operationId: string, now: number) {
  const { request, row } = readWebV7Request(store, operationId);
  const stored = store.get<{ candidate_json: string; candidate_digest: string; request_digest: string }>(
    (store.get<{ user_version: number }>('PRAGMA user_version')?.user_version ?? -1) >= 113
      ? 'SELECT * FROM web_provider_candidates WHERE operation_id=?'
      : 'SELECT * FROM web_v7_candidates WHERE operation_id=?',
    operationId,
  );
  ensure(
    stored && stored.request_digest === row.request_digest && digest(stored.candidate_json) === stored.candidate_digest,
    'WEB_V7_CANDIDATE_INVALID',
  );
  const snapshot = readInputSnapshot(store, {
    operation_id: operationId,
    principal_id: row.principal_id,
    world_id: row.world_id,
    conversation_id: row.conversation_id,
    character_id: row.character_id,
    input_message_id: row.input_message_id,
  });
  ensure(Number.isSafeInteger(snapshot.input_seq) && snapshot.input_seq > 0, 'WEB_INPUT_SNAPSHOT_SOURCE_INVALID');
  const scope: CharacterScope = {
    playerId: row.player_id,
    worldId: row.world_id,
    conversationId: row.conversation_id,
    characterId: row.character_id,
  };
  ensure(sceneRevision(userStore(store), scope) === row.scene_revision, 'SCENE_CONTEXT_CHANGED');
  return projectedSceneStyle(
    userStore(store),
    scope,
    operationId,
    JSON.parse(stored.candidate_json) as DialogueCandidate,
    request.sceneContext,
    request.messages,
    // A v8 request has no relationship preset. It takes `new`, the only value the server writes for a live chat.
    request.relationship ?? NEW_PLAYER_RELATIONSHIP,
    now,
    snapshot.input_seq,
  );
}

import { createHash } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import {
  WEB_RESET_BEATS,
  WEB_RESET_COOLDOWN_MS,
  WEB_RESET_INPUT_TEXT,
  webResetBeatText,
} from '../../../packages/contracts/web-chat-reset.ts';
import { RetryAfterError, ensure } from '../../../packages/domain/errors.ts';
import { recordReplyEnd } from '../budget/web-reply-ends.ts';
import type { WebAdmission } from '../admission/web-admission.ts';
import { openStatusSql } from '../admission/web-operation-status.ts';
import { requireWebContent } from '../admission/web-retention.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import {
  publishedWebCharacters,
  requirePublishedWebCharacter,
  webCharacterOnline,
} from '../characters/web-character-catalog.ts';
import { recordStat } from '../stats/web-stats.ts';
import { chatResetInstalled } from './web-chat-reset-schema.ts';

/**
 * 重新开始: the player starts one chat over. The chat keeps every earlier message (the page shows them as they were); what changes is
 * what the character knows.
 *
 * DELETED for this player and this character only (their conversation's rows, by world + conversation):
 *   - her memories of the player: topics, episodes, mentions, corrections, the catalog and its version, the stated facts (which
 *     is where a name the two agreed on, like 宝宝, lives) and the memory vectors;
 *   - the relationship event log (what the writer read as "what happened") and the scene log and state.
 * KEPT: the messages, the replies and their audio, the points and money of every reply, every provider call (an UNKNOWN call keeps
 *   its reservation), the trust and familiarity totals (the story says they knew each other), the player's own name card and the
 *   relationship they chose at the start (both are the player's, not this character's), and every other character's data.
 *
 * The next reply the writer sees starts at the reset: see freezeWebV7Request (`latestChatReset`).
 */
const MEMORY_TABLES = [
  'memory_facts',
  'memory_embeddings',
  'memory_episode_sources',
  'memory_mentions',
  'memory_episodes',
  'memory_corrections',
  'memory_catalog',
  'memory_context_versions',
  'memory_topics',
] as const;
const STATE_TABLES = [
  'relationship_corrections',
  'relationship_reviews',
  'relationship_events',
  'relationship_job_contexts',
  'scene_events',
  'scene_job_contexts',
  'scene_end_requests',
  'scene_states',
] as const;

export interface WebChatResetResult {
  operationId: string;
  at: number;
  availableAt: number;
  beat: number;
  duplicate: boolean;
}
export interface WebChatResetDeps {
  store: WebRuntimeStore;
  clock: Clock;
  nextId: () => string;
  admission: WebAdmission;
}
/** Ends one open reply (the same end as the player's own cancel). */
export type CancelReply = (operationId: string, principalId: string) => unknown;

/** The story beat of a request id: the same request always tells the same one. */
export const beatOfRequest = (requestId: string) =>
  Number.parseInt(createHash('sha256').update(requestId).digest('hex').slice(0, 8), 16) % WEB_RESET_BEATS.length;

export class WebChatReset {
  private readonly deps: WebChatResetDeps;
  constructor(deps: WebChatResetDeps) {
    this.deps = deps;
  }

  /** When the player may reset this character again; null when they may now (or the chat has never been reset). */
  availableAt(worldId: string, characterId: string): number | null {
    const { store, clock } = this.deps;
    if (!chatResetInstalled(store)) return null;
    const last = store.get<{ at: number }>(
      'SELECT max(at) at FROM web_chat_resets WHERE world_id=? AND character_id=?',
      worldId,
      characterId,
    )?.at;
    if (last === null || last === undefined) return null;
    const until = last + WEB_RESET_COOLDOWN_MS;
    return until > clock.now() ? until : null;
  }

  /** The narration line of a beat for this character, as the chat shows it. */
  beatText(characterId: string, beat: number) {
    const name = publishedWebCharacters(this.deps.store).find((entry) => entry.characterId === characterId)
      ?.presentation.displayName;
    return name ? webResetBeatText(beat, name) : '';
  }

  /** What the page is told of a reset: when it happened, when the next one is possible, and the narration line. */
  view(characterId: string, result: Pick<WebChatResetResult, 'at' | 'availableAt' | 'beat'>) {
    return { at: result.at, availableAt: result.availableAt, text: this.beatText(characterId, result.beat) };
  }

  reset(
    input: { principalId: string; characterId: string; requestId: string },
    cancel: CancelReply,
  ): WebChatResetResult {
    const { store, clock, nextId, admission } = this.deps;
    ensure(/^[A-Za-z0-9_.-]{1,100}$/.test(input.requestId), 'INVALID_REQUEST_ID');
    return store.transaction(() => {
      ensure(chatResetInstalled(store), 'WEB_RESET_UNAVAILABLE');
      const principal = store.get<{ id: string; player_id: string; world_id: string }>(
        'SELECT id,player_id,world_id FROM web_principals WHERE id=?',
        input.principalId,
      );
      ensure(principal, 'WEB_PRINCIPAL_NOT_FOUND');
      requireWebContent(store, clock, principal.id, principal.world_id);
      const repeated = store.get<{ seq: number; at: number; beat: number; operation_id: string; character_id: string }>(
        'SELECT seq,at,beat,operation_id,character_id FROM web_chat_resets WHERE world_id=? AND request_id=?',
        principal.world_id,
        input.requestId,
      );
      if (repeated) {
        ensure(repeated.character_id === input.characterId, 'IDEMPOTENCY_CONFLICT');
        return {
          operationId: repeated.operation_id,
          at: repeated.at,
          availableAt: repeated.at + WEB_RESET_COOLDOWN_MS,
          beat: repeated.beat,
          duplicate: true,
        };
      }
      requirePublishedWebCharacter(store, input.characterId);
      ensure(webCharacterOnline(store, input.characterId), 'WEB_CHARACTER_UNAVAILABLE');
      const conversation = store.get<{ id: string }>(
        "SELECT id FROM conversations WHERE world_id=? AND private_character_id=? AND kind='private'",
        principal.world_id,
        input.characterId,
      );
      // A chat that was never started has nothing to start over.
      ensure(conversation, 'WEB_RESET_NOT_STARTED');
      const now = clock.now();
      const wait = this.availableAt(principal.world_id, input.characterId);
      if (wait !== null) throw new RetryAfterError('WEB_RESET_COOLDOWN', Math.max(1, wait - now));
      this.endOpenReplies(principal.id, principal.world_id, conversation.id, cancel);
      this.forget(principal.world_id, conversation.id);
      // The opening line answers an in-story action of the player. The message is the first of the new window; the chat never shows it.
      const messageId = nextId();
      const requestId = `${input.requestId}.r`;
      store.run(
        `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery,request_id,request_hash)
        VALUES (?,?,?,'player',?,?,?,'text',?,?)`,
        messageId,
        principal.world_id,
        conversation.id,
        principal.player_id,
        WEB_RESET_INPUT_TEXT,
        now,
        requestId,
        createHash('sha256')
          .update(JSON.stringify([input.characterId, WEB_RESET_INPUT_TEXT, 'voice']))
          .digest('hex'),
      );
      const seq = store.get<{ seq: number }>('SELECT seq FROM messages WHERE id=?', messageId)!.seq;
      const beat = beatOfRequest(input.requestId);
      store.run(
        'INSERT INTO web_chat_resets(world_id,conversation_id,seq,character_id,request_id,at,beat) VALUES (?,?,?,?,?,?,?)',
        principal.world_id,
        conversation.id,
        seq,
        input.characterId,
        input.requestId,
        now,
        beat,
      );
      const admitted = admission.admit({
        principalId: principal.id,
        ipHash: '0'.repeat(64),
        requestId,
        text: WEB_RESET_INPUT_TEXT,
        characterId: input.characterId,
        anchor: { messageId, conversationId: conversation.id },
        ownerPays: true,
      });
      store.run(
        'UPDATE web_chat_resets SET operation_id=? WHERE world_id=? AND conversation_id=? AND seq=?',
        admitted.operationId,
        principal.world_id,
        conversation.id,
        seq,
      );
      // The count per character and day outlives the player's data (the purge never reads it): counts only, no player.
      recordStat(store, 'chat_reset', now, 1, input.characterId);
      return {
        operationId: admitted.operationId,
        at: now,
        availableAt: now + WEB_RESET_COOLDOWN_MS,
        beat,
        duplicate: false,
      };
    });
  }

  /**
   * Everything still queued or stuck in this conversation ends once, as RESET_BY_PLAYER, so the next message starts clean. The end
   * is the player's cancel (quota and slots are released as for any cancel); a provider call that may have been sent stays UNKNOWN
   * with its reservation, and blocks nothing. Bubbles still waiting for their turn are refused with the same code.
   */
  private endOpenReplies(principalId: string, worldId: string, conversationId: string, cancel: CancelReply) {
    const { store, clock } = this.deps;
    const now = clock.now();
    for (const op of store.all<{ id: string; status: string }>(
      `SELECT id,status FROM web_operations WHERE principal_id=? AND world_id=? AND conversation_id=? AND ${openStatusSql()}`,
      principalId,
      worldId,
      conversationId,
    )) {
      // The end is written first: the first end of a reply is the one that stays, so the cancel below leaves this code.
      recordReplyEnd(store, { operationId: op.id, now, from: op.status, cause: { reason: 'reset' } });
      cancel(op.id, principalId);
    }
    if (store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_turn_bubbles'"))
      store.run(
        `UPDATE web_turn_bubbles SET state='refused',refused_code='RESET_BY_PLAYER'
        WHERE principal_id=? AND world_id=? AND conversation_id=? AND state='pending'`,
        principalId,
        worldId,
        conversationId,
      );
  }

  private forget(worldId: string, conversationId: string) {
    const { store } = this.deps;
    for (const table of [...MEMORY_TABLES, ...STATE_TABLES])
      if (store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table))
        store.run(`DELETE FROM ${table} WHERE world_id=? AND conversation_id=?`, worldId, conversationId);
  }
}

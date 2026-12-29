import { createHash } from 'node:crypto';
import { runningStatusSql } from '../admission/web-operation-status.ts';
import type { Clock, MessageQuote } from '../../../packages/contracts/index.ts';
import { GROUP_MEMBERS_MAX } from '../../../packages/contracts/web-groups.ts';
import { WEB_LIMITS } from '../../../config/web-v1.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { transientRefusal, type WebAdmission } from '../admission/web-admission.ts';
import { countReplyHour } from '../budget/web-reply-ends.ts';
import { requireWebContent, webDataLifecycleEnabled } from '../admission/web-retention.ts';
import { requirePublishedWebCharacter, webCharacterOnline } from '../characters/web-character-catalog.ts';
import { WebGroupChain } from '../groups/web-group-chain.ts';
import { GROUP_TURN, openGroupTurn } from '../groups/web-group-conversation.ts';
import { followedTurn } from '../groups/web-group-turns-schema.ts';
import type { WebGroups } from '../groups/web-groups.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { TURN_MAX_BUBBLES, TURN_MAX_PENDING, TURN_QUIET_MS, webTurnsInstalled } from './web-turn-schema.ts';

/**
 * 连发. The only writer of the turn rows. A bubble is stored the moment it is sent (an ordinary `messages` row plus a
 * `web_turn_bubbles` row, idempotent per request id), so nothing is lost on reload, offline or a closed tab. The reply is a TURN:
 * one operation that answers the whole batch. It is admitted (and charged) ONCE, when the batch closes:
 *   - the player has been quiet for TURN_QUIET_MS (4 s) after the last bubble, or
 *   - TURN_MAX_BUBBLES (5) bubbles are waiting (closed inside the request that stored the fifth), and
 *   - no earlier turn of this conversation is still running (bubbles sent meanwhile wait for the next turn).
 * The closing is the business object's own: `pass(now)` runs from its alarm (Cloudflare) or its timer (local server), never from
 * the open page. The turn's input message is its LAST bubble, so every table that keys one input message per operation keeps its
 * meaning; the earlier bubbles are found through `web_turn_bubbles.operation_id` (see `turnMemberIds`).
 * Money: the turn goes through WebAdmission.admit exactly like a single message, so one reservation / one charge per reply, and the
 * budget, UNKNOWN and re-queue rules downstream are untouched.
 *
 * A group's turn is the same turn: the same storage, the same closing, the same admission. What differs is that nobody is named when
 * the bubble is sent (the row's character is GROUP_TURN): the speakers are picked when the turn closes, the turn's operation is the
 * first one's, and the others follow one by one (groups/web-group-chain.ts). While such a turn runs, the player's other batches wait
 * (admission refuses them for now), and a new bubble in that group ends it after the reply being written.
 */
export interface TurnActor {
  principalId: string;
  world_id: string;
  player_id: string;
}
export interface GroupTurnView extends TurnView {
  /** The member who is replying, or about to; null until the turn is closed. */
  characterId: string | null;
}
export interface TurnView {
  state: 'idle' | 'collecting' | 'replying' | 'refused';
  /** When the quiet period ends (collecting only); null otherwise. */
  dueAt: number | null;
  pending: number;
  operationId: string | null;
  errorCode: string | null;
}
const REQUEST_ID = /^[A-Za-z0-9_.-]{1,128}$/;
// Index-driven, the same rows as status NOT IN ('published','cancelled','failed','unknown').
const BUSY = runningStatusSql();
export const TURN_RETRY_MS = 2_000;

/**
 * The bubbles each of several turns answers, in the order they were sent, keyed by operation id. An operation with no bubble rows
 * (a single message) answers its own input. One read however many turns: the operation ids travel as ONE bound value through
 * json_each, so neither the chat's length nor SQLite's 100-parameter limit bounds it.
 */
export function turnMembersOf(
  store: Pick<WebRuntimeStore, 'all' | 'get' | 'has'>,
  turns: readonly { operation_id: string; input_message_id: string }[],
): Map<string, string[]> {
  const bubbles = new Map<string, string[]>();
  if (turns.length && webTurnsInstalled(store))
    for (const row of store.all<{ operation_id: string; message_id: string }>(
      `SELECT b.operation_id,b.message_id FROM web_turn_bubbles b JOIN messages m ON m.id=b.message_id
      WHERE b.operation_id IN (SELECT value FROM json_each(?)) AND b.state='turn' ORDER BY b.operation_id,m.seq`,
      JSON.stringify(turns.map((turn) => turn.operation_id)),
    )) {
      const ids = bubbles.get(row.operation_id);
      if (ids) ids.push(row.message_id);
      else bubbles.set(row.operation_id, [row.message_id]);
    }
  return new Map(turns.map((turn) => [turn.operation_id, bubbles.get(turn.operation_id) ?? [turn.input_message_id]]));
}

/** The bubbles one turn answers, in the order they were sent (see `turnMembersOf`). */
export function turnMemberIds(
  store: Pick<WebRuntimeStore, 'all' | 'get' | 'has'>,
  operationId: string,
  inputMessageId: string,
): string[] {
  return turnMembersOf(store, [{ operation_id: operationId, input_message_id: inputMessageId }]).get(operationId)!;
}

/**
 * The player's bubbles a reply belongs to: its own turn's, and for a later speaker of a group turn the ones the turn's first reply
 * answered (its own input is the line of the speaker before it).
 */
export function turnPlayerIds(
  store: Pick<WebRuntimeStore, 'all' | 'get' | 'has'>,
  operationId: string,
  inputMessageId: string,
): string[] {
  const turn = followedTurn(store, operationId);
  if (turn === undefined) return turnMemberIds(store, operationId, inputMessageId);
  return store
    .all<{ message_id: string }>(
      `SELECT b.message_id FROM web_turn_bubbles b JOIN messages m ON m.id=b.message_id
      WHERE b.operation_id=? AND b.state='turn' ORDER BY m.seq`,
      turn,
    )
    .map((row) => row.message_id);
}

export class WebTurns {
  private readonly store: WebRuntimeStore;
  private readonly clock: Clock;
  private readonly admission: WebAdmission;
  private readonly nextId: () => string;
  /** Absent in a harness without groups: there is no group to send a bubble to. */
  private readonly groups: WebGroups | undefined;
  private readonly chain: WebGroupChain | undefined;
  /** Called after a turn is admitted so the executor can start it at once. */
  onAdmitted: (() => void) | null = null;
  constructor(
    store: WebRuntimeStore,
    clock: Clock,
    admission: WebAdmission,
    nextId: () => string = () => globalThis.crypto.randomUUID(),
    groups?: WebGroups,
    groupSeed: () => string = () => globalThis.crypto.randomUUID(),
  ) {
    this.store = store;
    this.clock = clock;
    this.admission = admission;
    this.nextId = nextId;
    this.groups = groups;
    this.chain = groups && new WebGroupChain(store, clock, admission, groups, groupSeed);
  }

  /**
   * Stores one bubble. The text rules, the access decisions and the queue limits are admit()'s own (a dry run), so a bubble is
   * accepted only when the turn it will join could be admitted. A quote must name a message of THIS conversation.
   */
  addBubble(
    actor: TurnActor,
    input: { requestId: string; characterId: string; text: string; quoteMessageId?: string | null; ipHash: string },
  ) {
    ensure(typeof input.characterId === 'string', 'INVALID_TEXT');
    return this.storeBubble(actor, input, [input.characterId], () => {
      requirePublishedWebCharacter(this.store, input.characterId);
      ensure(webCharacterOnline(this.store, input.characterId), 'WEB_CHARACTER_UNAVAILABLE');
      return {
        speaker: input.characterId,
        conversationId:
          this.store.get<{ id: string }>(
            `SELECT id FROM conversations WHERE world_id=? AND private_character_id=? AND kind='private'`,
            actor.world_id,
            input.characterId,
          )?.id ?? null,
        create: () => this.admission.createConversation(actor.world_id, input.characterId).id,
      };
    });
  }

  /**
   * One bubble to a group: the same rules as a private one, and the members it @mentions, who must be in the group. A group with fewer
   * than two members who can answer takes no new bubble (GROUP_CHAT_NEEDS_MEMBERS).
   */
  addGroupBubble(
    actor: TurnActor,
    input: {
      requestId: string;
      groupId: string;
      text: string;
      quoteMessageId?: string | null;
      mentions?: readonly string[];
      ipHash: string;
    },
  ) {
    const mentions = input.mentions ?? [];
    ensure(
      Array.isArray(mentions) &&
        mentions.length <= GROUP_MEMBERS_MAX &&
        mentions.every((id) => typeof id === 'string') &&
        new Set(mentions).size === mentions.length,
      'INVALID_REQUEST',
    );
    const sent = this.storeBubble(actor, input, [input.groupId, mentions], () => {
      ensure(this.groups, 'NOT_FOUND');
      const { memberIds, availableIds } = openGroupTurn(this.store, this.groups, actor, input.groupId);
      ensure(
        mentions.every((id) => memberIds.includes(id)),
        'GROUP_MENTION_INVALID',
      );
      return {
        speaker: GROUP_TURN,
        // Whoever is picked is admitted under the same rules; the first of them stands in for the dry run.
        admitAs: availableIds[0]!,
        conversationId: input.groupId,
        mentions,
      };
    });
    return { ...sent, turn: this.groupView(actor, input.groupId, sent.turn) };
  }

  /** `to`: what the request id stands for besides the text and the quote. `open` runs inside the transaction, after the lifecycle gate. */
  private storeBubble(
    actor: TurnActor,
    input: { requestId: string; text: string; quoteMessageId?: string | null; ipHash: string },
    to: readonly unknown[],
    open: () => {
      speaker: string;
      admitAs?: string;
      conversationId: string | null;
      create?: () => string;
      mentions?: readonly string[];
    },
  ) {
    ensure(REQUEST_ID.test(input.requestId), 'INVALID_REQUEST_ID');
    ensure(typeof input.text === 'string', 'INVALID_TEXT');
    ensure(
      input.quoteMessageId === undefined ||
        input.quoteMessageId === null ||
        (typeof input.quoteMessageId === 'string' && REQUEST_ID.test(input.quoteMessageId)),
      'INVALID_REQUEST',
    );
    const quote = input.quoteMessageId ?? null;
    const hash = createHash('sha256')
      .update(JSON.stringify([...to, input.text, quote, 'bubble']))
      .digest('hex');
    return this.store.transaction(() => {
      const prior = this.store.get<{ message_id: string; request_hash: string; conversation_id: string }>(
        'SELECT message_id,request_hash,conversation_id FROM web_turn_bubbles WHERE principal_id=? AND request_id=?',
        actor.principalId,
        input.requestId,
      );
      if (prior) {
        ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
        return {
          messageId: prior.message_id,
          conversationId: prior.conversation_id,
          duplicate: true as const,
          turn: this.viewConversation(actor, prior.conversation_id),
        };
      }
      // The lifecycle gate precedes everything else: expired content stays private.
      if (webDataLifecycleEnabled(this.store))
        requireWebContent(this.store, this.clock, actor.principalId, actor.world_id);
      const opened = open();
      ensure(
        input.text.trim().length > 0 &&
          [...input.text].length <= WEB_LIMITS.maxInputCodePoints &&
          !/[\u0000-\u001f\u007f]/u.test(input.text),
        'INVALID_TEXT',
      );
      // The same decisions a single message gets (entitlement, points, trial counters, queue limits); nothing is written.
      this.admission.canAdmit({
        principalId: actor.principalId,
        characterId: opened.admitAs ?? opened.speaker,
        text: input.text,
        ipHash: input.ipHash,
        ...(opened.speaker === GROUP_TURN ? { group: true as const } : {}),
      });
      if (quote !== null)
        // Scoped to this identity, world and conversation: another conversation's message (or a message that does not exist) is refused.
        ensure(
          opened.conversationId !== null &&
            this.store.get(
              'SELECT 1 FROM messages WHERE id=? AND world_id=? AND conversation_id=?',
              quote,
              actor.world_id,
              opened.conversationId,
            ),
          'QUOTE_UNAVAILABLE',
        );
      const waiting = opened.conversationId
        ? this.store.get<{ n: number }>(
            "SELECT count(*) n FROM web_turn_bubbles WHERE principal_id=? AND world_id=? AND conversation_id=? AND state='pending'",
            actor.principalId,
            actor.world_id,
            opened.conversationId,
          )!.n
        : 0;
      ensure(waiting < TURN_MAX_PENDING, 'WEB_TURN_BUBBLES_FULL');
      const conversationId = opened.conversationId ?? opened.create!();
      const now = this.clock.now();
      const messageId = this.nextId();
      this.store.run(
        `INSERT INTO messages(id,world_id,conversation_id,author_kind,author_id,body,created_at,delivery,request_id,request_hash,
          mentioned_ids_json) VALUES (?,?,?,'player',?,?,?,'text',?,?,?)`,
        messageId,
        actor.world_id,
        conversationId,
        actor.player_id,
        input.text,
        now,
        input.requestId,
        hash,
        opened.mentions?.length ? JSON.stringify(opened.mentions) : null,
      );
      this.store.run(
        'INSERT INTO outbox(world_id,conversation_id,message_id,created_at) VALUES (?,?,?,?)',
        actor.world_id,
        conversationId,
        messageId,
        now,
      );
      this.store.run(
        `INSERT INTO web_turn_bubbles(message_id,principal_id,world_id,conversation_id,character_id,request_id,request_hash,
          quote_message_id,ip_hash,created_at,state) VALUES (?,?,?,?,?,?,?,?,?,?,'pending')`,
        messageId,
        actor.principalId,
        actor.world_id,
        conversationId,
        opened.speaker,
        input.requestId,
        hash,
        quote,
        input.ipHash,
        now,
      );
      if (opened.speaker === GROUP_TURN) this.chain!.supersede(actor.principalId, conversationId);
      // The fifth waiting bubble closes the batch right now (when no reply is running); otherwise the quiet period decides.
      this.closeConversation(actor.principalId, actor.world_id, conversationId, now, true);
      return {
        messageId,
        conversationId,
        duplicate: false as const,
        turn: this.viewConversation(actor, conversationId),
      };
    });
  }

  /** What the page shows: nothing, collecting (with the moment the quiet period ends), her reply running, or a refused turn. */
  view(actor: TurnActor, characterId: string): TurnView {
    const conversation = this.store.get<{ id: string }>(
      `SELECT id FROM conversations WHERE world_id=? AND private_character_id=? AND kind='private'`,
      actor.world_id,
      characterId,
    );
    return this.viewConversation(actor, conversation?.id);
  }

  /** The same for a group: a member is replying, whichever it is. */
  viewGroup(actor: TurnActor, groupId: string): GroupTurnView {
    ensure(this.groups, 'NOT_FOUND');
    this.groups.requireReadable(actor, groupId);
    return this.groupView(actor, groupId, this.viewConversation(actor, groupId));
  }

  private groupView(actor: TurnActor, groupId: string, turn: TurnView): GroupTurnView {
    // Between two speakers nothing is running, yet the next one is coming.
    const next = turn.state === 'replying' ? null : this.chain?.next(actor.principalId, groupId);
    if (next) return { ...turn, state: 'replying', dueAt: null, operationId: null, characterId: next };
    const speaker = this.store.get<{ character_id: string }>(
      'SELECT character_id FROM web_operations WHERE id=?',
      turn.operationId,
    );
    return { ...turn, characterId: speaker?.character_id ?? null };
  }

  private viewConversation(actor: TurnActor, conversationId: string | undefined): TurnView {
    const idle: TurnView = { state: 'idle', dueAt: null, pending: 0, operationId: null, errorCode: null };
    if (conversationId === undefined || !webTurnsInstalled(this.store)) return idle;
    const busy = this.store.get<{ id: string }>(
      `SELECT id FROM web_operations WHERE principal_id=? AND world_id=? AND conversation_id=? AND ${BUSY} ORDER BY created_at DESC LIMIT 1`,
      actor.principalId,
      actor.world_id,
      conversationId,
    );
    const pending = this.store.get<{ n: number; last: number | null }>(
      "SELECT count(*) n,max(created_at) last FROM web_turn_bubbles WHERE principal_id=? AND world_id=? AND conversation_id=? AND state='pending'",
      actor.principalId,
      actor.world_id,
      conversationId,
    )!;
    if (busy) return { state: 'replying', dueAt: null, pending: pending.n, operationId: busy.id, errorCode: null };
    if (pending.n > 0)
      return {
        state: 'collecting',
        dueAt: pending.n >= TURN_MAX_BUBBLES ? this.clock.now() : (pending.last ?? this.clock.now()) + TURN_QUIET_MS,
        pending: pending.n,
        operationId: null,
        errorCode: null,
      };
    const refused = this.store.get<{ refused_code: string }>(
      `SELECT refused_code FROM web_turn_bubbles WHERE principal_id=? AND world_id=? AND conversation_id=? AND state='refused'
      ORDER BY created_at DESC LIMIT 1`,
      actor.principalId,
      actor.world_id,
      conversationId,
    );
    const last = this.store.get<{ operation_id: string | null }>(
      `SELECT operation_id FROM web_turn_bubbles WHERE principal_id=? AND world_id=? AND conversation_id=? AND state='turn'
      ORDER BY created_at DESC LIMIT 1`,
      actor.principalId,
      actor.world_id,
      conversationId,
    );
    if (refused && !last)
      return { state: 'refused', dueAt: null, pending: 0, operationId: null, errorCode: refused.refused_code };
    return {
      state: 'idle',
      dueAt: null,
      pending: 0,
      operationId: last?.operation_id ?? null,
      errorCode: refused?.refused_code ?? null,
    };
  }

  /**
   * Closes the batch of one conversation when it is due (or `force`d by the fifth bubble). Returns the operation id or null.
   * Runs inside the caller's transaction. An operation of this conversation that is still running keeps the bubbles waiting.
   */
  private closeConversation(
    principalId: string,
    worldId: string,
    conversationId: string,
    now: number,
    fiveCloses = false,
  ) {
    const pending = this.store.all<{
      message_id: string;
      character_id: string;
      ip_hash: string;
      created_at: number;
      body: string;
      mentioned_ids_json: string | null;
      quote_message_id: string | null;
    }>(
      `SELECT b.message_id,b.character_id,b.ip_hash,b.created_at,m.body,m.mentioned_ids_json,b.quote_message_id
      FROM web_turn_bubbles b JOIN messages m ON m.id=b.message_id
      WHERE b.principal_id=? AND b.world_id=? AND b.conversation_id=? AND b.state='pending' ORDER BY m.seq LIMIT ?`,
      principalId,
      worldId,
      conversationId,
      TURN_MAX_BUBBLES,
    );
    if (!pending.length) return null;
    const last = pending[pending.length - 1]!;
    const full = pending.length >= TURN_MAX_BUBBLES;
    if (!(full || (!fiveCloses && now >= last.created_at + TURN_QUIET_MS))) return null;
    if (
      this.store.get(
        `SELECT 1 FROM web_operations WHERE principal_id=? AND world_id=? AND conversation_id=? AND ${BUSY} LIMIT 1`,
        principalId,
        worldId,
        conversationId,
      )
    )
      return null;
    const first = pending[0]!;
    const refuse = (code: string) => {
      countReplyHour(this.store, now, 'batch_refused', code, 'batching');
      for (const bubble of pending)
        this.store.run(
          "UPDATE web_turn_bubbles SET state='refused',refused_code=? WHERE message_id=? AND state='pending'",
          code,
          bubble.message_id,
        );
      return null;
    };
    let admitted: { operationId: string };
    try {
      // Guarded: a refusal here must not abort the caller's transaction (the bubbles are already stored).
      admitted = this.store.transaction(() => {
        const picked =
          first.character_id === GROUP_TURN
            ? this.chain!.pick({ principalId, world_id: worldId }, conversationId, pending)
            : null;
        const turn = this.admission.admit({
          principalId,
          requestId: `turn.${first.message_id}`,
          characterId: picked ? picked.order[0]! : first.character_id,
          text: last.body,
          ipHash: first.ip_hash,
          anchor: { messageId: last.message_id, conversationId },
          ...(picked ? { group: true as const } : {}),
        });
        if (picked) this.chain!.begin({ operationId: turn.operationId, principalId, worldId, conversationId }, picked);
        return turn;
      });
    } catch (error) {
      if (transientRefusal(error)) return null;
      return refuse(error instanceof DomainError ? error.code : 'TURN_NOT_ADMITTED');
    }
    for (const bubble of pending)
      this.store.run(
        "UPDATE web_turn_bubbles SET state='turn',operation_id=? WHERE message_id=? AND state='pending'",
        admitted.operationId,
        bubble.message_id,
      );
    this.onAdmitted?.();
    return admitted.operationId;
  }

  /**
   * Moves group turns on and closes every batch whose quiet period is over; answers the number of batches closed. Idempotent; the
   * alarm and the timer both call it.
   */
  pass(now = this.clock.now()) {
    if (!webTurnsInstalled(this.store)) return 0;
    // A group turn whose reply is done moves on, or ends, before the batches that wait for it are closed.
    if (this.chain?.advance()) this.onAdmitted?.();
    const groups = this.store.all<{ principal_id: string; world_id: string; conversation_id: string }>(
      "SELECT DISTINCT principal_id,world_id,conversation_id FROM web_turn_bubbles WHERE state='pending'",
    );
    let closed = 0;
    for (const group of groups)
      if (
        this.store.transaction(() =>
          this.closeConversation(group.principal_id, group.world_id, group.conversation_id, now),
        )
      )
        closed++;
    return closed;
  }

  /**
   * The next moment `pass` has work: a group turn ready to move on, or the quiet period of the oldest-due batch (a batch that could
   * not close is retried later).
   */
  nextDue(now = this.clock.now()): number | null {
    if (!webTurnsInstalled(this.store)) return null;
    const rows = this.store.all<{ n: number; last: number }>(
      `SELECT count(*) n,max(created_at) last FROM web_turn_bubbles WHERE state='pending'
      GROUP BY principal_id,world_id,conversation_id`,
    );
    let next = this.chain?.nextDue(now) ?? Infinity;
    for (const row of rows) {
      const due = row.n >= TURN_MAX_BUBBLES ? now : row.last + TURN_QUIET_MS;
      next = Math.min(next, due > now ? due : now + TURN_RETRY_MS);
    }
    return Number.isFinite(next) ? next : null;
  }
}

/**
 * The quotes of a set of bubbles, as the writer's request carries them (`messages[].replyTo`: who wrote the quoted message and what it
 * said, fixed by the server). Read only from the SAME conversation; a quoted message that is gone is left out. The text is cut at
 * 500 characters so a long message cannot grow the request.
 */
export function turnQuotes(
  store: Pick<WebRuntimeStore, 'all' | 'get' | 'has'>,
  worldId: string,
  conversationId: string,
  messageIds: string[],
): Map<string, MessageQuote> {
  const out = new Map<string, MessageQuote>();
  if (!messageIds.length || !webTurnsInstalled(store)) return out;
  const rows = store.all<{
    message_id: string;
    id: string;
    author_kind: 'player' | 'character';
    author_id: string;
    body: string;
    delivery: 'text' | 'voice';
  }>(
    `SELECT b.message_id,q.id,q.author_kind,q.author_id,q.body,q.delivery
    FROM web_turn_bubbles b JOIN messages q ON q.id=b.quote_message_id AND q.world_id=b.world_id AND q.conversation_id=b.conversation_id
    WHERE b.world_id=? AND b.conversation_id=? AND b.message_id IN (${messageIds.map(() => '?').join(',')})`,
    worldId,
    conversationId,
    ...messageIds,
  );
  for (const row of rows)
    out.set(row.message_id, {
      id: row.id,
      authorKind: row.author_kind,
      authorId: row.author_id,
      text: [...row.body].slice(0, 500).join(''),
      delivery: row.delivery,
    });
  return out;
}

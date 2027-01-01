import { WEB_LIMITS } from '../../../config/web-v1.ts';
import type { CastDoc } from '../../../packages/contracts/web-cast.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError } from '../../../packages/domain/errors.ts';
import { transientRefusal, type WebAdmission } from '../admission/web-admission.ts';
import { runningStatusSql } from '../admission/web-operation-status.ts';
import { castFold, castTriggerWords } from '../cast/cast-select.ts';
import { castTablesExist, latestPublication } from '../cast/cast-store.ts';
import { writerTeammates } from '../generation/writer-roster.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import { openGroupTurn } from './web-group-conversation.ts';
import { directSpeakers, followedSpeaker, isShortQuestion, WORDS } from './web-group-director.ts';
import { readGroupSettings } from './web-group-settings.ts';
import { webGroupTurnsInstalled } from './web-group-turns-schema.ts';
import type { GroupOwner, WebGroups } from './web-groups.ts';

/**
 * The chain of a group turn. The speakers and their order are drawn once, when the turn closes, and saved with the first one's
 * operation; after that nothing is picked again. Speaker k+1 is admitted only after speaker k has published, on speaker k's last
 * bubble, so it reads the player's bubbles and every earlier reply of the turn. Only the first reply is charged; each one reserves
 * and settles the shared budget like any reply. The turn ends early when
 *   - a reply is not published (failed, cancelled or unknown), whichever speaker it was,
 *   - the guard found the player in distress when it checked the first reply, or rewrote that reply for a safety reason,
 *   - the player spoke again: a reply whose call has been sent still arrives, without autoplay; one that was not sent is skipped,
 *   - the group can no longer take a turn, or the next speaker is refused.
 * `advance` is all there is to run after a restart: everything it needs is in the tables.
 */

/** The guard's reason codes that end a turn after its first speaker: the player's safety, a private matter, saying it is no AI. */
export const GROUP_SAFETY_REASONS = ['distress', 'hidden_setting', 'other_conversation', 'denied_ai'] as const;
/** A member with none of the group's last lines counts as quiet. */
const RECENT_LINES = 6;
/** Enough messages to hold the turn before a question: at most 5 bubbles of the player and 2 of each of 8 speakers. */
const TURN_LINES = 21;
/** A next speaker refused for now (a full queue) is tried again after this. */
const RETRY_MS = 2_000;

export interface PickedSpeakers {
  seed: string;
  order: string[];
}
export interface TurnBubble {
  message_id: string;
  body: string;
  mentioned_ids_json: string | null;
  quote_message_id: string | null;
}
type EndCode = 'done' | 'safety' | 'failed' | 'superseded' | 'members' | 'refused' | 'removed';
interface TurnRow {
  id: string;
  principal_id: string;
  world_id: string;
  conversation_id: string;
  superseded: 0 | 1;
}

export class WebGroupChain {
  private readonly store: WebRuntimeStore;
  private readonly clock: Clock;
  private readonly admission: WebAdmission;
  private readonly groups: WebGroups;
  private readonly nextSeed: () => string;
  /** Turns whose next speaker was refused for now: they are not due again at once. Only a hint, so memory is enough. */
  private readonly blocked = new Set<string>();
  constructor(
    store: WebRuntimeStore,
    clock: Clock,
    admission: WebAdmission,
    groups: WebGroups,
    nextSeed: () => string,
  ) {
    this.store = store;
    this.clock = clock;
    this.admission = admission;
    this.groups = groups;
    this.nextSeed = nextSeed;
  }

  /** Who answers the turn these bubbles make, in order. Writes nothing but the members' places in the conversation. */
  pick(owner: GroupOwner, groupId: string, bubbles: readonly TurnBubble[]): PickedSpeakers {
    const { availableIds } = openGroupTurn(this.store, this.groups, owner, groupId);
    const seed = this.nextSeed();
    const { maxSpeakers, speakerWeights } = readGroupSettings(this.store);
    const lines = this.store.all<{ author_id: string }>(
      `SELECT author_id FROM messages WHERE world_id=? AND conversation_id=? AND author_kind='character'
      ORDER BY seq DESC LIMIT ?`,
      owner.world_id,
      groupId,
      RECENT_LINES,
    );
    const previous = lines[0]?.author_id ?? null;
    const mentioned = [
      ...new Set(bubbles.flatMap(({ mentioned_ids_json: ids }) => (ids ? (JSON.parse(ids) as string[]) : []))),
    ].filter((id) => availableIds.includes(id));
    const quoted = new Set(
      bubbles.map(
        (bubble) =>
          this.store.get<{ author_id: string }>(
            `SELECT author_id FROM messages WHERE id=? AND world_id=? AND conversation_id=? AND author_kind='character'`,
            bubble.quote_message_id,
            owner.world_id,
            groupId,
          )?.author_id,
      ),
    );
    const cast = castTablesExist(this.store) ? latestPublication(this.store)?.doc : undefined;
    const cards = new Map(
      writerTeammates(this.store, '', this.clock.now()).map(({ characterId, card }) => [characterId, card]),
    );
    const body = bubbles.map((bubble) => bubble.body).join('\n');
    const text = castFold(body);
    const said = (words: readonly string[]) => words.some((word) => text.includes(word));
    const named = (characterId: string) => {
      const card = cards.get(characterId);
      return !!card && said([card.name, ...card.aliases].map(castFold).filter((name) => [...name].length >= 2));
    };
    const known = (characterId: string) => said(factWords(cards.get(characterId)?.publicFacts));
    // What the player was looking at, newest first: the replies directly before the question, and the bubbles those answered. An
    // unanswered bubble of theirs in between leaves no replies, and one that arrived after they asked is not among them.
    const before = this.store.all<{ kind: string; author_id: string; body: string; mentioned_ids_json: string | null }>(
      `SELECT author_kind kind,author_id,body,mentioned_ids_json FROM messages
      WHERE world_id=? AND conversation_id=? AND seq<(SELECT seq FROM messages WHERE id=?) ORDER BY seq DESC LIMIT ?`,
      owner.world_id,
      groupId,
      bubbles[0]!.message_id,
      TURN_LINES,
    );
    const until = (rows: typeof before, kind: string) => {
      const end = rows.findIndex((row) => row.kind === kind);
      return end < 0 ? rows : rows.slice(0, end);
    };
    const replies = until(before, 'player');
    // When the question touches 公开资料, it asks a member who has such a line: one of them who replied, or nobody who did.
    const knowing = availableIds.filter(known);
    const asked = followedSpeaker(
      text,
      replies
        .filter((row) => (knowing.length ? knowing : availableIds).includes(row.author_id))
        .map((row) => ({ characterId: row.author_id, text: castFold(row.body) }))
        .reverse(),
      until(before.slice(replies.length), 'character').flatMap(({ mentioned_ids_json: ids }) =>
        ids ? (JSON.parse(ids) as string[]) : [],
      ),
    );
    // Any mention, quote or name counts here, also one of a character who cannot answer now.
    const followUp =
      isShortQuestion(body) &&
      !bubbles.some((bubble) => bubble.mentioned_ids_json || bubble.quote_message_id) &&
      ![...cards.keys()].some(named)
        ? asked
        : null;
    return {
      seed,
      order: directSpeakers({
        seed,
        maxSpeakers,
        speakerWeights,
        previous,
        followUp,
        rating: (from, to) => cast?.ratings[from]?.[to],
        members: availableIds.map((characterId) => ({
          characterId,
          mentioned: mentioned.includes(characterId) ? mentioned.indexOf(characterId) : null,
          quoted: quoted.has(characterId),
          named: named(characterId),
          onTopic: said(topicWords(cast, characterId)) || known(characterId),
          spokeLast: characterId === previous,
          quiet: !lines.some((line) => line.author_id === characterId),
        })),
      }),
    };
  }

  /** Saves the list with the first speaker's operation, in the caller's transaction: both happen or neither does. */
  begin(
    lead: { operationId: string; principalId: string; worldId: string; conversationId: string },
    picked: PickedSpeakers,
  ) {
    this.store.run(
      `INSERT INTO web_group_turns(id,principal_id,world_id,conversation_id,seed,state,created_at) VALUES (?,?,?,?,?,'active',?)`,
      lead.operationId,
      lead.principalId,
      lead.worldId,
      lead.conversationId,
      picked.seed,
      this.clock.now(),
    );
    for (const [position, characterId] of picked.order.entries())
      this.store.run(
        `INSERT INTO web_group_turn_speakers(turn_id,world_id,conversation_id,position,character_id,operation_id)
        VALUES (?,?,?,?,?,?)`,
        lead.operationId,
        lead.worldId,
        lead.conversationId,
        position,
        characterId,
        position === 0 ? lead.operationId : null,
      );
  }

  /**
   * The player spoke again: speakers not admitted yet are skipped, the runner skips an admitted one whose call it has not sent
   * (`talkedOver`), and a reply already sent arrives without autoplay. The turn ends once the current reply is final: here and now
   * when it already is, so the new bubbles are not held back. In the caller's transaction.
   */
  supersede(principalId: string, conversationId: string) {
    if (!webGroupTurnsInstalled(this.store)) return;
    const turn = this.active(principalId, conversationId);
    if (!turn) return;
    this.store.run('UPDATE web_group_turns SET superseded=1 WHERE id=?', turn.id);
    this.store.run(
      `UPDATE web_group_turn_speakers SET quiet=1 WHERE turn_id=?
      AND operation_id IN (SELECT id FROM web_operations WHERE ${runningStatusSql()})`,
      turn.id,
    );
    // A superseded turn admits nobody: this can only end it.
    this.step({ ...turn, superseded: 1 });
  }

  /** The speaker still to come in this conversation's running turn, or null. */
  next(principalId: string, conversationId: string): string | null {
    if (!webGroupTurnsInstalled(this.store)) return null;
    const turn = this.active(principalId, conversationId);
    if (!turn || turn.superseded) return null;
    return (
      this.store.get<{ character_id: string }>(
        `SELECT character_id FROM web_group_turn_speakers WHERE turn_id=? AND position>
        (SELECT max(position) FROM web_group_turn_speakers WHERE turn_id=? AND operation_id IS NOT NULL) ORDER BY position LIMIT 1`,
        turn.id,
        turn.id,
      )?.character_id ?? null
    );
  }

  /**
   * Moves every running turn whose current reply is final: admits the next speaker, or ends the turn. Idempotent; the alarm and the
   * timer call it through the turns' `pass`. Answers the number of speakers admitted.
   */
  advance(): number {
    let admitted = 0;
    for (const turn of this.running()) {
      try {
        if (this.store.transaction(() => this.step(turn))) admitted++;
        this.blocked.delete(turn.id);
      } catch (error) {
        if (transientRefusal(error)) {
          this.blocked.add(turn.id);
          continue;
        }
        // One turn's refusal never stops the others, or the batches that wait behind this player's turn.
        console.log(
          JSON.stringify({
            event: 'web_group_turn_refused',
            code: error instanceof DomainError ? error.code : 'TURN_NOT_ADMITTED',
          }),
        );
        this.end(turn.id, 'refused');
      }
    }
    return admitted;
  }

  /** The next moment `advance` has work. A reply still running wakes the alarm itself when it ends. */
  nextDue(now: number): number | null {
    let next: number | null = null;
    for (const turn of this.running()) {
      if (this.current(turn.id)?.running) continue;
      const due = this.blocked.has(turn.id) ? now + RETRY_MS : now;
      next = next === null ? due : Math.min(next, due);
    }
    return next;
  }

  private running() {
    if (!webGroupTurnsInstalled(this.store)) return [];
    return this.store.all<TurnRow>(
      `SELECT id,principal_id,world_id,conversation_id,superseded FROM web_group_turns WHERE state='active' ORDER BY created_at,id`,
    );
  }

  private active(principalId: string, conversationId: string) {
    return this.store.get<TurnRow>(
      `SELECT id,principal_id,world_id,conversation_id,superseded FROM web_group_turns
      WHERE principal_id=? AND state='active' AND conversation_id=?`,
      principalId,
      conversationId,
    );
  }

  /** The last admitted speaker of a turn and where its reply stands. */
  private current(turnId: string) {
    const row = this.store.get<{ position: number; operation_id: string; status: string | null; running: number }>(
      `SELECT s.position,s.operation_id,o.status,coalesce(${runningStatusSql('o.')},0) running FROM web_group_turn_speakers s
      LEFT JOIN web_operations o ON o.id=s.operation_id
      WHERE s.turn_id=? AND s.operation_id IS NOT NULL ORDER BY s.position DESC LIMIT 1`,
      turnId,
    );
    return row && { ...row, running: row.running === 1 };
  }

  private end(turnId: string, code: EndCode) {
    this.blocked.delete(turnId);
    this.store.run("UPDATE web_group_turns SET state='ended',end_code=? WHERE id=? AND state='active'", code, turnId);
  }

  /** One turn, inside one transaction. True when a speaker was admitted. */
  private step(turn: TurnRow): boolean {
    const current = this.current(turn.id);
    if (current?.running) return false;
    const stop = (code: EndCode) => {
      this.end(turn.id, code);
      return false;
    };
    if (!current) return stop('removed');
    if (current.status !== 'published')
      return stop(turn.superseded && current.status === 'cancelled' ? 'superseded' : 'failed');
    if (current.position === 0 && this.safetyStop(current.operation_id)) return stop('safety');
    if (turn.superseded) return stop('superseded');
    const owner = { principalId: turn.principal_id, world_id: turn.world_id };
    let availableIds: string[];
    try {
      ({ availableIds } = openGroupTurn(this.store, this.groups, owner, turn.conversation_id));
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      return stop('members');
    }
    const next = this.store
      .all<{ position: number; character_id: string }>(
        'SELECT position,character_id FROM web_group_turn_speakers WHERE turn_id=? AND position>? ORDER BY position',
        turn.id,
        current.position,
      )
      .find((speaker) => availableIds.includes(speaker.character_id));
    if (!next) return stop('done');
    const line = this.store.get<{ id: string; body: string }>(
      `SELECT m.id,m.body FROM web_publication_items i JOIN messages m ON m.id=i.message_id
      WHERE i.operation_id=? AND i.origin IN ('narrative','text_fallback') ORDER BY i.ordinal DESC LIMIT 1`,
      current.operation_id,
    );
    if (!line) return stop('removed');
    const { operationId } = this.admission.admit({
      principalId: turn.principal_id,
      requestId: `group.${turn.id}.${next.position}`,
      characterId: next.character_id,
      text: [...line.body].slice(0, WEB_LIMITS.maxInputCodePoints).join(''),
      ipHash: this.store.get<{ ip_hash: string }>(
        'SELECT ip_hash FROM web_turn_bubbles WHERE operation_id=? LIMIT 1',
        turn.id,
      )!.ip_hash,
      anchor: { messageId: line.id, conversationId: turn.conversation_id },
      follows: turn.id,
    });
    this.store.run(
      'UPDATE web_group_turn_speakers SET operation_id=? WHERE turn_id=? AND position=?',
      operationId,
      turn.id,
      next.position,
    );
    return true;
  }

  /** Whether the candidate stored with this reply ends the turn: the guard's distress record, or a reason it applied. */
  private safetyStop(operationId: string) {
    const schema = this.store.get<{ user_version: number }>('PRAGMA user_version')!.user_version;
    return !!this.store.get(
      `SELECT 1 FROM ${schema >= 113 ? 'web_provider_candidates' : 'web_v7_candidates'} c WHERE c.operation_id=?
      AND (json_extract(c.candidate_json,'$.distress')=1 OR EXISTS(
        SELECT 1 FROM json_each(c.candidate_json,'$.guardReasons') r WHERE r.value IN (SELECT value FROM json_each(?))))`,
      operationId,
      JSON.stringify(GROUP_SAFETY_REASONS),
    );
  }
}

/** The words that put a character on topic: the stories, inside jokes and groups of the cast it is part of. */
function topicWords(cast: CastDoc | undefined, characterId: string) {
  if (!cast) return [];
  return [
    ...cast.stories.filter((s) => s.participants.includes(characterId)).map((s) => s.title),
    ...cast.memes.filter((m) => m.parties.includes(characterId)).flatMap((m) => [m.key, m.trigger]),
    ...cast.groups
      .filter((g) => g.members.includes(characterId))
      .flatMap((g) => [g.name, ...g.stories.map((s) => s.title)]),
  ].flatMap(castTriggerWords);
}

/** Words of a 公开资料 line that say nothing about what the line is about: a turn with one of them is about anything. */
const FILLER_WORDS = new Set(
  (
    '一只 一个 一直 一起 两只 两个 养了 喜欢 最喜欢 名字 自己 家里 我家 平时 每天 经常 有时 时候 以前 现在 最近 特别 非常 ' +
    '有点 比较 没有 不会 不是 可以 因为 所以 但是 还是 都要 的是 什么 怎么'
  ).split(' '),
);
/** A pet is named by one character, too short to be a word here, and still what a question is about (「你家猫叫什么」). */
const ANIMALS = /[猫狗兔鸟鱼龟]/gu;

/**
 * One-character words that stand beside a name and are no part of it. Without this stop, 叫/拿/铁/的/猫 would join into one word that
 * no turn ever says.
 */
const NAME_BREAKS = new Set('的了在是有会也都和跟最很我你她他它想叫吃喝看玩追弹打只个');

/** One-character verbs that join the word after them when the segmenter does not know it (考/雅/思): that word counts on its own too. */
const LEADING_VERBS = new Set('考学练去做写画唱跳听读教买养爱骑开拍刷逛烤煮种');

/**
 * The words of a character's 公开资料 lines. A line is one phrase (「老家在成都」), so it is cut into its words, unlike a title. The
 * segmenter cuts a word it does not know into single characters (球/球, 拿/铁), so neighbouring ones are joined again.
 */
function factWords(lines: readonly string[] = []) {
  return lines.map(castFold).flatMap((line) => {
    const words: string[] = [];
    let run = '';
    const endRun = () => {
      words.push(run);
      if (LEADING_VERBS.has(run.charAt(0))) words.push(run.slice(1));
      run = '';
    };
    for (const { segment, isWordLike } of WORDS.segment(line)) {
      if (isWordLike && [...segment].length === 1 && !NAME_BREAKS.has(segment)) {
        run += segment;
        continue;
      }
      endRun();
      if (isWordLike) words.push(segment);
    }
    endRun();
    return [
      ...words.filter((word) => [...word].length >= 2 && !FILLER_WORDS.has(word)),
      ...(line.match(ANIMALS) ?? []),
    ];
  });
}

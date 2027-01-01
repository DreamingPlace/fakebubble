import type { TextGenerationRequest } from '../../../packages/contracts/index.ts';
import type { CastRequestContext } from '../../../packages/contracts/web-cast.ts';
import { NEW_PLAYER_RELATIONSHIP } from '../../../packages/contracts/relationships.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { promptMessages } from '../generation/accepted-text-prompt.ts';
import { writerDraftMessages } from '../generation/writer-v8.ts';
import { MAX_RECENT_AIMS } from '../generation/writer-plan.ts';
import { openingForWriter } from '../generation/opening-line.ts';
import { parseRehearsalColumn, type RehearsalColumn } from '../../../packages/contracts/web-rehearsal.ts';
import { MEME_TURNS, readMemeUse, withoutMemeUse } from '../../../packages/contracts/web-memes.ts';
import { withoutRecentNews } from '../../../packages/contracts/recent-news.ts';
import { castDigest, castPoolForPreview } from '../cast/cast-store.ts';
import { CAST_SELECT_TURNS, selectCastView } from '../cast/cast-select.ts';
import { matchMemes } from '../memes/meme-match.ts';
import { matchLibraryOf, readMemeLibraryState } from '../memes/web-meme-library.ts';
import { recentNewsAt, todayContextAt } from '../generation/today-context.ts';
import { todayTeammates, writerTeammates } from '../generation/writer-roster.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The request one model gets for one turn of a script. Every 预演 starts like a NEW player: the relationship the chat
 * pipeline gives a new player (`NEW_PLAYER_RELATIONSHIP`) and no relationship context, no memories, no facts, no scene. Nothing here
 * reads a player: the history is the script's own lines and this model's own earlier replies.
 */
/** The live chat reads the last 24 messages (HISTORY_WINDOW in web-v7-request.ts); so does a rehearsal. */
export const REHEARSAL_HISTORY_WINDOW = 24;
const TURN_GAP_MS = 120_000;

/** Everything a run freezes when it is queued; the cells are built from it and from the script, never from a live draft. */
export interface RehearsalFrozen {
  template: TextGenerationRequest['character'];
  /** `context` is the line's 情境 note; only a 新 column reads it. */
  opening?: { text: string; context?: string };
  /** The teammates a 新 column gets (frozen with the run; absent when no 新 column runs). */
  roster?: NonNullable<TextGenerationRequest['roster']>;
  /** Her birthday, a teammate's and the festivals of the run's day, by her own calendar (a 新 column only; absent on an ordinary day). */
  todayContext?: TextGenerationRequest['todayContext'];
  /** Her own names for a 新 column (the cast DRAFT's aliases merged with the profile settings). */
  ownNames?: NonNullable<TextGenerationRequest['ownNames']>;
  cast?: CastRequestContext;
  /**
   * For a 新+档案+梗 column, and a 新+档案 column of a run with 自然度新版: the items of the character's full cast that any turn
   * of the run may select (the union of what each turn's player messages select, plus the source items of a 梗与故事 run), as a
   * view. Each turn selects its own context from it; absent when no such column runs or the run has no 带关系与故事.
   */
  castPool?: CastRequestContext;
  /** For a 新+档案+梗 column only: the dictionary entries switched off when the run was queued. */
  memeOff?: string[];
  /** The owner's own entries and his edited meanings, frozen with the run beside `memeOff` (absent = the shipped library). */
  memeOwn?: { term: string; meaning: string }[];
  memeMeanings?: Record<string, string>;
  /** 自然度新版 (set when the run asked for it; only a 新+档案 or 新+档案+梗 column carries it into its requests). Absent = off. */
  naturalWriter?: true;
  /** The clock of the first turn. */
  baseAt: number;
  /** Set when the run used the LIVE published version of the character (no draft); the version it ran on. */
  liveVersion?: number;
}

/**
 * The dictionary's matches in a run, by code from its player turns and what the run froze (the same on every read):
 * the effective library AT THE START of the run - the keys off, the owner's own entries and his edited meanings - never today's.
 */
export function memeCountsOf(frozen: RehearsalFrozen, players: readonly string[]) {
  const off = new Set(frozen.memeOff ?? []);
  // A run freezes memeOff, memeOwn and memeMeanings together and only when it has a 梗 column; a run without one writes none of
  // the three keys and counts against the shipped library.
  const library = matchLibraryOf({ own: frozen.memeOwn ?? [], meanings: frozen.memeMeanings ?? {} });
  const use = readMemeUse(frozen.template);
  const counts = { matched: 0, given: 0, use: 0, know: 0, avoid: 0 };
  players.forEach((_, at) => {
    const window = players.slice(Math.max(0, at - MEME_TURNS + 1), at + 1).reverse();
    counts.matched += matchMemes(window, off, use, Number.MAX_SAFE_INTEGER, library).length;
    for (const hit of matchMemes(window, off, use, undefined, library)) {
      counts.given++;
      counts[hit.level]++;
    }
  });
  return counts;
}

/**
 * What the columns of one 预演 read from the store, frozen when it is queued. `windows` are the player messages each turn reads (latest
 * first); `castSource` is where `cast` came from, and the selecting columns take their pool from the same place.
 */
export function freezeRehearsal(
  store: BusinessStore,
  input: {
    template: RehearsalFrozen['template'];
    opening: RehearsalFrozen['opening'];
    columns: readonly WritingStyle[];
    naturalWriter: boolean;
    ownNames: NonNullable<RehearsalFrozen['ownNames']>;
    cast: CastRequestContext | undefined;
    castSource: 'published' | 'draft';
    windows: readonly (readonly string[])[];
    baseAt: number;
  },
): RehearsalFrozen {
  const { template, opening, columns, naturalWriter, ownNames, cast, baseAt } = input;
  const hasV8 = columns.some((column) => column.writer === 'v8');
  const memesColumn = columns.some((column) => column.memes);
  const teammates = hasV8 ? writerTeammates(store, template.id) : [];
  // By the character's own calendar at the start of the run; every turn of the run reads the same (absent on an ordinary day).
  const todayContext = hasV8
    ? todayContextAt(baseAt, template.schedule.timeZone, template.birthDate, todayTeammates(teammates))
    : undefined;
  return {
    template,
    ...(opening ? { opening } : {}),
    ...(hasV8 ? { roster: teammates.map(({ card }) => card) } : {}),
    ...(todayContext ? { todayContext } : {}),
    ...(hasV8 && ownNames.length ? { ownNames } : {}),
    ...(cast ? { cast } : {}),
    // What a 新+档案+梗 column needs of the dictionary and the cast, frozen with the run.
    // The effective library at the start of the run (the keys off, the owner's own entries, his edited meanings).
    ...(memesColumn
      ? (({ off, own, meanings }) => ({ memeOff: off, memeOwn: own, memeMeanings: meanings }))(
          readMemeLibraryState(store),
        )
      : {}),
    // The cast items any turn may select: a 新+档案+梗 column and, with 自然度新版, a 新+档案 column select from them.
    ...((memesColumn || naturalWriter) && cast
      ? { castPool: castPoolForPreview(store, template.id, input.windows, input.castSource) }
      : {}),
    ...(naturalWriter ? { naturalWriter: true as const } : {}),
    baseAt,
  };
}

/** The writing style of a column: everything of it that shapes the request (the model is the route's business). */
export type WritingStyle = Pick<RehearsalColumn, 'writer' | 'profile' | 'memes' | 'temperature'>;

/** Whose request it is and when it is answered: what a cell of a run and a 单次预演 do not share. */
export interface RequestFrame {
  jobId: string;
  worldId: string;
  conversationId: string;
  /** The author of the player's lines. */
  playerId: string;
  now: number;
}

export const rehearsalJobId = (runId: string, model: string, turn: number) => `${runId}-${model}-${turn}`;

/** `model` is a column key (`deepseek`, `deepseek-v8`); `replies[i]` are the bubbles this column said to turn i + 1. */
export function rehearsalRequest(
  frozen: RehearsalFrozen,
  runId: string,
  model: string,
  turn: number,
  players: readonly string[],
  replies: readonly (readonly string[])[],
  aims: readonly string[] = [],
): TextGenerationRequest {
  return turnRequest(
    frozen,
    parseRehearsalColumn(model) ?? { writer: 'v7', profile: false, memes: false },
    {
      jobId: rehearsalJobId(runId, model, turn),
      worldId: `admin-rehearsal-${runId}-${model}`,
      conversationId: `${runId}-${model}`,
      playerId: 'admin-rehearsal',
      now: frozen.baseAt + (turn - 1) * TURN_GAP_MS + 4_000,
    },
    turn,
    players,
    replies,
    aims,
  );
}

/** The request of one turn in one writing style, for a cell of a run and for a 单次预演 (which is turn 1 of one line). */
export function turnRequest(
  frozen: RehearsalFrozen,
  column: WritingStyle,
  frame: RequestFrame,
  turn: number,
  players: readonly string[],
  replies: readonly (readonly string[])[],
  aims: readonly string[] = [],
): TextGenerationRequest {
  ensure(turn >= 1 && turn <= players.length && replies.length >= turn - 1, 'REHEARSAL_REQUEST_INVALID');
  const v8 = column.writer === 'v8';
  const { worldId, conversationId } = frame;
  const characterId = frozen.template.id;
  const all: TextGenerationRequest['messages'] = [];
  for (let i = 1; i <= turn; i++) {
    const at = frozen.baseAt + (i - 1) * TURN_GAP_MS;
    all.push({
      id: `p${i}`,
      worldId,
      conversationId,
      authorKind: 'player',
      authorId: frame.playerId,
      text: players[i - 1]!,
      createdAt: at,
      delivery: 'text',
      voiceFallback: false,
      mediaId: null,
      proactive: false,
    });
    if (i < turn)
      replies[i - 1]!.forEach((text, b) =>
        all.push({
          id: `c${i}-${b + 1}`,
          worldId,
          conversationId,
          authorKind: 'character',
          authorId: characterId,
          text,
          createdAt: at + 5_000 + b,
          delivery: 'text',
          voiceFallback: false,
          mediaId: null,
          proactive: false,
        }),
      );
  }
  const messages = all.slice(-REHEARSAL_HISTORY_WINDOW);
  // 新+档案+梗, and a 新+档案 column with 自然度新版, select this turn's cast; only 新+档案+梗 reads the dictionary.
  const slimCast = column.memes || (column.profile && frozen.naturalWriter === true);
  // The player's last messages of this window (latest first), read for dictionary terms and for the cast.
  const playerTexts = slimCast
    ? messages
        .filter((message) => message.authorKind === 'player')
        .map((message) => message.text)
        .reverse()
        .slice(0, Math.max(MEME_TURNS, CAST_SELECT_TURNS))
    : [];
  const memeHits = column.memes
    ? matchMemes(
        playerTexts,
        new Set(frozen.memeOff ?? []),
        readMemeUse(frozen.template),
        undefined,
        matchLibraryOf({ own: frozen.memeOwn ?? [], meanings: frozen.memeMeanings ?? {} }),
      )
    : [];
  // The pool the run froze. A run freezes one whenever it has a cast and a column that selects (web-rehearsal.ts); with no pool
  // there is no cast to select from, and the request carries none.
  const source = frozen.castPool;
  const selectedCast =
    slimCast && source
      ? (() => {
          const view = selectCastView(source.view, playerTexts);
          return { ...structuredClone(source), digest: castDigest(JSON.stringify(view)), view };
        })()
      : undefined;
  const natural = column.profile && frozen.naturalWriter === true;
  const recentNews = natural
    ? recentNewsAt(frame.now, frozen.template.schedule.timeZone, frozen.template.recentNews)
    : undefined;
  const request: TextGenerationRequest = {
    jobId: frame.jobId,
    scope: { worldId, conversationId, characterId },
    now: frame.now,
    // The character's own meme settings never reach a prompt (the matched entries carry the level).
    character: structuredClone(withoutRecentNews(withoutMemeUse(frozen.template))),
    ...(slimCast
      ? selectedCast
        ? { cast: selectedCast }
        : {}
      : frozen.cast
        ? { cast: structuredClone(frozen.cast) }
        : {}),
    // A 新 column runs the v8 writer, which sends no relationship preset. Never the live switch: the column decides.
    ...(v8 ? { writer: 'v8' as const } : { relationship: NEW_PLAYER_RELATIONSHIP }),
    // A 新+档案 column adds the character's own 核心卡 and examples (writer-profile.ts); never the live switch.
    ...(column.profile ? { writerProfile: true as const } : {}),
    // 新+档案+梗 adds the matched meanings (frozen in the request; none matched = nothing is printed).
    ...(column.memes ? { writerMemes: true as const, ...(memeHits.length ? { memeHits } : {}) } : {}),
    // 自然度新版: a choice of the run, never of the live switch; only the profile columns have the path.
    ...(natural ? { naturalWriter: true as const } : {}),
    // A column with its own draft temperature, frozen in the run's column key and in this request.
    ...(column.temperature === undefined ? {} : { draftTemperature: column.temperature }),
    requiredMessageIds: [`p${turn}`],
    mustClose: false,
    evidence: [],
    deliveryMode: frozen.template.voice ? 'voice' : 'text',
    // The welcome line is the character's first line only while the history still reaches the start of the chat.
    ...(frozen.opening && all.length <= REHEARSAL_HISTORY_WINDOW
      ? { opening: openingForWriter(frozen.opening, v8, turn) }
      : {}),
    ...(v8 && frozen.roster ? { roster: structuredClone(frozen.roster) } : {}),
    ...(v8 && frozen.todayContext ? { todayContext: structuredClone(frozen.todayContext) } : {}),
    ...(recentNews ? { recentNews: structuredClone(recentNews) } : {}),
    ...(v8 && frozen.ownNames?.length ? { ownNames: structuredClone(frozen.ownNames) } : {}),
    // Her last few purposes in this run (a 新 column only; none = no key).
    ...(v8 && aims.length ? { recentAims: aims.slice(-MAX_RECENT_AIMS) } : {}),
    messages,
  };
  if (v8) writerDraftMessages(request);
  else promptMessages(request);
  return request;
}

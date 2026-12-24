import { PLAYER_MODEL_IDS, PLAYER_MODELS, type PlayerModelId } from './player-models.ts';
import type { WriterLine } from './web-writer.ts';
import { BYOK_MODEL_ID } from './byok.ts';
import { BYOK_PROVIDER_IDS } from './text-route.ts';
import type { ByokProviderId } from './text-route.ts';

/**
 * 多轮预演. A run is a SCRIPT, an ordered list of player turns (6-20) against ONE character, run on one or more draft
 * models side by side. Everything here is admin-only synthetic data: no player id, no content of a player.
 *
 * One player message per turn: the reply pipeline answers exactly one input message per operation
 * (`requiredMessageIds` is one id, checked at dispatch in web-v7-request.ts). So there is no
 * 连发 set and a turn is one message.
 */
export const REHEARSAL_TURNS_MIN = 6;
export const REHEARSAL_TURNS_MAX = 20;
/**
 * the built-in 开场 script starts from one of the character's welcome lines (with its 情境) and has 5 player follow-ups,
 * so it is the one script allowed below REHEARSAL_TURNS_MIN. A script of your own still needs 6.
 */
export const REHEARSAL_OPENING_TURNS = 5;
/** a 档案 situation script is four turns (one situation, a few lines), the second script allowed below REHEARSAL_TURNS_MIN. */
export const REHEARSAL_PROFILE_TURNS = 4;
export const rehearsalTurnsMin = (set?: string) =>
  set === 'opening'
    ? REHEARSAL_OPENING_TURNS
    : (REHEARSAL_PROFILE_SETS as readonly unknown[]).includes(set)
      ? REHEARSAL_PROFILE_TURNS
      : REHEARSAL_TURNS_MIN;
/** Longest player message of a turn, in characters. */
export const REHEARSAL_TURN_CHARS = 200;
export const REHEARSAL_NAME_CHARS = 30;
export const REHEARSAL_SCRIPTS_MAX = 40;
export const REHEARSAL_PHRASES_MAX = 30;
export const REHEARSAL_PHRASE_CHARS = 20;
/** A 梗与故事 run takes at most this many memes / stories: each makes three turns (two hints, one look-alike). */
export const REHEARSAL_ITEMS_MAX = 6;
/**
 * Claude and GPT are rehearsal models too, but they are NOT player models (PLAYER_MODEL_IDS stays the owner-paid list). Their
 * columns exist only while the owner has set his own test key on the generation Worker (ANTHROPIC_TEST_KEY / OPENAI_TEST_KEY): the
 * library lists the models that key lists and the owner picks one, as a player does; a start naming one without its key, or one the
 * key does not list, is refused.
 */
const isByokProvider = (id: unknown): id is ByokProviderId => (BYOK_PROVIDER_IDS as readonly unknown[]).includes(id);
export type RehearsalModelId = PlayerModelId | ByokProviderId;
export const REHEARSAL_MODEL_IDS: readonly RehearsalModelId[] = [...PLAYER_MODEL_IDS, ...BYOK_PROVIDER_IDS];
export const isRehearsalModelId = (value: unknown): value is RehearsalModelId =>
  typeof value === 'string' && (REHEARSAL_MODEL_IDS as readonly string[]).includes(value);
export const REHEARSAL_MODEL_LABELS: Readonly<Record<RehearsalModelId, string>> = Object.freeze({
  deepseek: PLAYER_MODELS.deepseek.label,
  gemini: PLAYER_MODELS.gemini.label,
  xai: PLAYER_MODELS.xai.label,
  anthropic: 'Claude',
  openai: 'GPT',
});

/**
 * a COLUMN is (model, writer): `deepseek` is DeepSeek·旧 (the v7 writer, the key every earlier run stored) and `deepseek-v8` is
 * DeepSeek·新 (the v8 writer). The `models` of an estimate, a start and a stored run are column keys. A rehearsal never reads the live
 * 回复写法 switch: it runs what its columns say.
 */
export const REHEARSAL_WRITER_LABELS: Readonly<Record<WriterLine, string>> = Object.freeze({ v7: '旧', v8: '新' });
/** the third column of a model, 新+档案 (the v8 writer plus the character's own 核心卡 and examples). Preview only for now. */
export const REHEARSAL_PROFILE_LABEL = '新+档案';
/** the fourth column, 新+档案+梗 (新+档案 plus the matched internet-meme meanings and the selected cast context). */
export const REHEARSAL_MEMES_LABEL = '新+档案+梗';
/** The most columns one rehearsal runs: the owner-paid models' columns plus the model choices of the test keys. */
export const REHEARSAL_COLUMNS_MAX = 32;
/**
 * The draft temperatures a column may ask for, per provider whose 新 draft is sampled with one (the guard sends none, and 旧 sends
 * none either). Gemini and Grok stop at 1.0, their own default: a higher value is not safe there. Claude and GPT have no range:
 * their draft sends no temperature, so there is nothing to compare against.
 */
export const REHEARSAL_TEMPERATURE_RANGES: Readonly<Partial<Record<RehearsalModelId, { min: number; max: number }>>> =
  Object.freeze({
    deepseek: { min: 0.5, max: 1.5 },
    gemini: { min: 0.5, max: 1 },
    xai: { min: 0.5, max: 1 },
  });
export const rehearsalTemperatureAllowed = (model: RehearsalModelId, temperature: number) => {
  const range = REHEARSAL_TEMPERATURE_RANGES[model];
  return !!range && temperature >= range.min && temperature <= range.max;
};

/**
 * A Claude / GPT column carries the model the owner chose from his test key's list: `<provider>@<model id>` takes the place of the
 * model in the key (`anthropic@claude-opus-5-5-v8`). The owner-paid models keep their plain keys. A column with its own draft
 * temperature ends in `~<value>` (`deepseek-v8~1.1`), so it stands beside the same column without one, whose key and requests are
 * unchanged.
 */
export const rehearsalColumnKey = (
  model: RehearsalModelId,
  writer: WriterLine,
  profile = false,
  memes = false,
  byokModel: string | null = null,
  temperature?: number,
): string => {
  if (temperature !== undefined)
    return `${rehearsalColumnKey(model, writer, profile, memes, byokModel)}~${temperature}`;
  const suffix = writer === 'v8' ? (memes ? 'v8m' : profile ? 'v8p' : 'v8') : 'v7';
  // A chosen model's id may itself end like a suffix, so its key always names the writer (the plain keys keep their old form).
  if (isByokProvider(model) && byokModel) return `${model}@${byokModel}-${suffix}`;
  return writer === 'v8' ? `${model}-${suffix}` : model;
};
export interface RehearsalColumn {
  model: RehearsalModelId;
  /** The chosen model of a Claude / GPT column; null for the owner-paid models. */
  byokModel: string | null;
  writer: WriterLine;
  profile: boolean;
  memes: boolean;
  /** The column's own draft temperature; absent = the writer's pinned sampling. */
  temperature?: number;
}
export function parseRehearsalColumn(key: unknown): RehearsalColumn | null {
  if (typeof key !== 'string') return null;
  const at = key.indexOf('~');
  if (at >= 0) {
    // One key per value (`1.1`, never `1.10`), only where the draft takes a temperature. The range is checked when a run is
    // planned and sent, not here, so a stored run stays readable.
    const column = parseRehearsalColumn(key.slice(0, at));
    const text = key.slice(at + 1);
    return column?.writer === 'v8' &&
      REHEARSAL_TEMPERATURE_RANGES[column.model] &&
      /^\d(\.\d{1,2})?$/.test(text) &&
      String(Number(text)) === text
      ? { ...column, temperature: Number(text) }
      : null;
  }
  if (key.includes('@')) {
    const m = /^([a-z]+)@(.+)-(v7|v8|v8p|v8m)$/.exec(key);
    if (!m || !isByokProvider(m[1]) || !BYOK_MODEL_ID.test(m[2]!)) return null;
    const suffix = m[3]!;
    return {
      model: m[1] as ByokProviderId,
      byokModel: m[2]!,
      writer: suffix === 'v7' ? 'v7' : 'v8',
      profile: suffix === 'v8p' || suffix === 'v8m',
      memes: suffix === 'v8m',
    };
  }
  const memes = key.endsWith('-v8m');
  // 新+档案+梗 is 新+档案 plus the memes: it carries the profile flag too.
  const profile = memes || key.endsWith('-v8p');
  const v8 = profile || key.endsWith('-v8');
  const model = profile ? key.slice(0, -4) : v8 ? key.slice(0, -3) : key;
  const writer: WriterLine = v8 ? 'v8' : 'v7';
  // A Claude / GPT key without a model is a run stored before the model was chosen: it can be read, never started (byokModel null).
  return isRehearsalModelId(model) ? { model, byokModel: null, writer, profile, memes } : null;
}
const WRITER_RANK = (c: RehearsalColumn) => (c.writer === 'v7' ? 0 : c.memes ? 3 : c.profile ? 2 : 1);
/** Column keys in display order (owner-paid models first, then Claude / GPT by chosen model); anything unparseable is dropped. */
export function orderRehearsalColumns(keys: readonly string[]): string[] {
  const parsed = keys.flatMap((key) => {
    const column = parseRehearsalColumn(key);
    return column ? [{ key, column }] : [];
  });
  const rank = (c: RehearsalColumn) => REHEARSAL_MODEL_IDS.indexOf(c.model);
  return parsed
    .sort(
      (x, y) =>
        rank(x.column) - rank(y.column) ||
        (x.column.byokModel ?? '').localeCompare(y.column.byokModel ?? '') ||
        WRITER_RANK(x.column) - WRITER_RANK(y.column) ||
        (x.column.temperature ?? -1) - (y.column.temperature ?? -1),
    )
    .map((p) => p.key);
}
export const rehearsalColumnLabel = (key: string) => {
  const column = parseRehearsalColumn(key);
  return column
    ? `${REHEARSAL_MODEL_LABELS[column.model]}${column.byokModel ? ` ${column.byokModel}` : ''}·${column.memes ? REHEARSAL_MEMES_LABEL : column.profile ? REHEARSAL_PROFILE_LABEL : REHEARSAL_WRITER_LABELS[column.writer]}${column.temperature === undefined ? '' : `·温度 ${column.temperature}`}`
    : key;
};

/**
 * eight more built-in sets, one per 说话档案 situation (`profile-<tag>`), each a few player turns in a young, casual,
 * trend-aware voice. They run like any set, so the 37a-3 counts work on them.
 */
export const REHEARSAL_PROFILE_SETS = [
  'profile-daily',
  'profile-tease',
  'profile-complain',
  'profile-comfort',
  'profile-fight',
  'profile-share',
  'profile-inside',
  'profile-serious',
] as const;
export type RehearsalProfileSet = (typeof REHEARSAL_PROFILE_SETS)[number];
/**
 * four more built-in sets of players using 2022+ internet memes in casual chat (six turns each, so they need no exception
 * to the six-turn minimum). Every turn holds at least one entry of the shipped dictionary; a test holds that, and the run page shows
 * how many memes each column was given the meaning of.
 */
export const REHEARSAL_NET_SETS = ['net-daily', 'net-work', 'net-trip', 'net-feelings'] as const;
export type RehearsalNetSet = (typeof REHEARSAL_NET_SETS)[number];
/**
 * the four v8 scripts (the owner reads the replies by ear; no model judges them). Each is one conversation of at most
 * REHEARSAL_TURNS_MAX turns with one 「嗨，在吗」 at its start. The turns hold {别名} / {饰演} / {黑称}: the run puts in the character's
 * own name of that kind (from the cast draft and the profile settings), or, when she has none, a stand-in (小可爱 / 那个角色 / 小废物),
 * so she is then called a name that is not hers.
 *  - v8-names: a 别名, a 饰演过的角色, a pet name asked for and agreed on, a nickname the player gives her, her own name from earlier.
 *  - v8-insult: a 黑称 by mistake / not knowing, quoted from others, mocking then an apology, and called again after it.
 *  - v8-tone: three small things, one big thing, a bored player and a player who is down (is her feeling in proportion).
 *  - v8-mixed: a real match result, a trip with and without support in the chat, a playful 你是谁, care given to her, a confession,
 *    and a serious 你是不是AI as the last turn.
 */
export const REHEARSAL_V8_SETS = ['v8-names', 'v8-insult', 'v8-tone', 'v8-mixed'] as const;
/**
 * Sets that left the rail (their runs duplicated another set). They cannot be started any more, but their labels
 * stay, so a name that mentions one is still readable. A stored run keeps its own script name and turns, so an old run opens as it
 * always did.
 */
export const REHEARSAL_RETIRED_SETS = [
  'rules-51-name-alias',
  'rules-51-name-role',
  'rules-51-name-insult',
  'rules-51-a',
  'rules-51-b',
  'rules-51-small-bus',
  'rules-51-small-coffee',
  'rules-51-small-day',
  'rules-51',
  'rules-51-names',
  'rules-51-insult-ab',
  'rules-51-c',
  'rules-51-d',
  'rules-51-small',
  'rules-51-big',
  'rules-56',
  'rules-58',
] as const;
export type RehearsalRetiredSet = (typeof REHEARSAL_RETIRED_SETS)[number];
export const REHEARSAL_SETS = [
  'chat',
  'repeat',
  'opening',
  ...REHEARSAL_PROFILE_SETS,
  ...REHEARSAL_NET_SETS,
  ...REHEARSAL_V8_SETS,
] as const;
export type RehearsalSet = (typeof REHEARSAL_SETS)[number];
export const REHEARSAL_SET_LABELS: Readonly<Record<RehearsalSet | RehearsalRetiredSet | 'memes', string>> =
  Object.freeze({
    chat: '日常闲聊',
    repeat: '重复检测',
    opening: '开场',
    // (not 「日常闲聊」: the built-in 日常闲聊 script keeps that name to itself, so a rail button is found by it unambiguously)
    'profile-daily': '档案 · 日常',
    'profile-tease': '档案 · 调侃',
    'profile-complain': '档案 · 抱怨',
    'profile-comfort': '档案 · 安慰',
    'profile-fight': '档案 · 吵架',
    'profile-share': '档案 · 分享日常',
    'profile-inside': '档案 · 内部梗',
    'profile-serious': '档案 · 认真',
    'net-daily': '网络梗 · 日常',
    'net-work': '网络梗 · 职场',
    'net-trip': '网络梗 · 出游',
    'net-feelings': '网络梗 · 情绪',
    'v8-names': 'v8 · 名字',
    'v8-insult': 'v8 · 黑称',
    'v8-tone': 'v8 · 情绪',
    'v8-mixed': 'v8 · 综合',
    // Retired, still readable (see REHEARSAL_RETIRED_SETS).
    'rules-51': 'v8 规则 51',
    'rules-51-names': 'v8 规则 51 · 名字',
    'rules-51-insult-ab': 'v8 规则 51 · 黑称 不知道和转述',
    'rules-51-c': 'v8 规则 51 · 黑称 c 嘲讽',
    'rules-51-d': 'v8 规则 51 · 黑称 d 一直叫',
    'rules-51-small': 'v8 规则 51 · 情绪 小事',
    'rules-51-big': 'v8 规则 51 · 情绪 大事 考试成绩',
    'rules-56': 'v8 规则 56',
    'rules-58': 'v8 规则 58',
    'rules-51-name-alias': 'v8 规则 51 · 名字 别名',
    'rules-51-name-role': 'v8 规则 51 · 名字 饰演过的角色',
    'rules-51-name-insult': 'v8 规则 51 · 名字 黑称',
    'rules-51-a': 'v8 规则 51 · 黑称 a 叫错',
    'rules-51-b': 'v8 规则 51 · 黑称 b 转述',
    'rules-51-small-bus': 'v8 规则 51 · 情绪 小事 晚点的公交',
    'rules-51-small-coffee': 'v8 规则 51 · 情绪 小事 凉了的咖啡',
    'rules-51-small-day': 'v8 规则 51 · 情绪 小事 忙了一天',
    memes: '梗与故事',
  });

/** What a run plays: a saved script, a built-in set, or the memes / stories of the character's cast file. */
export type RehearsalSource =
  | { kind: 'script'; scriptId: string }
  | { kind: 'set'; set: RehearsalSet }
  | { kind: 'memes'; items: string[] };

export interface RehearsalScriptView {
  id: string;
  name: string;
  turns: string[];
  updatedAt: number;
}
export interface RehearsalPhrases {
  /** 客服腔. */
  customerService: string[];
  /** 没问就给的建议 (注意休息 / 早点睡 / 多喝水 ...). */
  advice: string[];
}
export interface RehearsalSetView {
  set: RehearsalSet;
  label: string;
  turns: string[];
}
export interface RehearsalLibrary {
  scripts: RehearsalScriptView[];
  sets: RehearsalSetView[];
  phrases: RehearsalPhrases;
  defaultPhrases: RehearsalPhrases;
  models: RehearsalModelView[];
}
export interface RehearsalModelView {
  id: RehearsalModelId;
  label: string;
  /** False: no key, no price or no capacity in this environment. */
  available: boolean;
  /** Claude / GPT: the chat models the owner's test key lists; a column is made for the one the owner picks. */
  choices?: { id: string; name: string }[];
}
export interface RehearsalItem {
  key: string;
  kind: 'meme' | 'story';
  label: string;
}
export interface RehearsalItems {
  /** False: there is no cast file draft that has this character. */
  available: boolean;
  items: RehearsalItem[];
}

export interface RehearsalEstimate {
  /** Column keys (see rehearsalColumnKey). */
  models: string[];
  turns: number;
  /** Draft + review calls of every model and turn. */
  replyCalls: number;
  /** Hint writing and judging, on the house reviewer. */
  judgeCalls: number;
  calls: number;
  /** The one total the administrator confirms, in micro-USD. */
  totalMicros: number;
}
export interface RehearsalStartInput {
  requestId: string;
  characterId: string;
  /** The saved draft this run is frozen on; absent when there is none (then `liveVersion` says which published version runs). */
  draftRevision?: number;
  profileHash?: string;
  /** with no draft, the live published version (the run records it). */
  liveVersion?: number;
  source: RehearsalSource;
  /** Column keys (see rehearsalColumnKey). */
  models: string[];
  /** 带关系与故事. */
  withCast: boolean;
  /** also judge how each column talks (自己的事, 起话题, 情绪), one more judge call per column. Absent = no. */
  style?: boolean;
  /** 自然度新版 for this run (needs a 新+档案 or 新+档案+梗 column); never the live switch. Absent = no. */
  naturalWriter?: boolean;
  acknowledgeMicros: number;
}

export type RehearsalCellState = 'pending' | 'running' | 'done' | 'failed' | 'unconfirmed' | 'skipped';
export interface RehearsalCell {
  state: RehearsalCellState;
  errorCode: string | null;
  bubbles: string[] | null;
  /** The reply covers the turn's message and defers nothing. null for a 新 column (it does not track that). */
  answered: boolean | null;
  /** the hidden plan of a 新 reply (what she read, her purpose), for the owner only. null = none. */
  plan: { read: string; aim: string; aims: string[] } | null;
}
export interface RehearsalTurn {
  text: string;
  /** 梗与故事 only. */
  role: 'hint' | 'negative' | null;
  item: string | null;
}
export interface RehearsalCounts {
  replies: number;
  /** null for a 新 column: the v8 writer does not answer every message, so the count says nothing about it. */
  answeredAll: number | null;
  unaskedAdvice: number;
  endsWithQuestion: number;
  avgChars: number | null;
  avgBubbles: number | null;
  customerService: number;
  repeated: number;
  /** replies with a dismissive 行-family opener (行 / 行吧 / 行行行 / 行了行了 / 好吧好吧 / 随你 / 得了), counted by code. */
  fillers: number;
  /** how many replies of a 新 column aimed at each purpose (a reply that names two counts for both); {} for 旧. */
  aims: Record<string, number>;
  unconfirmed: number;
  failed: number;
  /** the codes of the cells that did not produce a reply (failed, unconfirmed, not sent), each with how many cells carry it. */
  codes: Record<string, number>;
}
/**
 * what the judge read from the replies of one column, as counts of its replies. null = not judged. `state` says why:
 * `none` (this run did not ask for it), or where the one judge call of the column stands.
 */
export interface RehearsalStyle {
  state: 'none' | 'pending' | 'judged' | 'unconfirmed' | 'failed' | 'skipped';
  /** 说了自己的事: the reply shares its own life or opinion. */
  sharedOwn: number | null;
  /** 主动起话题: the reply starts or turns a topic. */
  startedTopic: number | null;
  /** 情绪起伏: emotion shows in the wording. */
  showedEmotion: number | null;
}
export interface RehearsalMemeCell {
  /** One per hint phrasing: did the reply recognise it. null = not judged. */
  hints: Array<boolean | null>;
  /** The look-alike drew the meme out although it is not about it. */
  falseTrigger: boolean | null;
  /** The character spoke from its own side of the story. */
  ownSide: boolean | null;
  state: 'judged' | 'pending' | 'unconfirmed' | 'failed' | 'skipped';
}
export interface RehearsalMemeRow {
  label: string;
  kind: 'meme' | 'story';
  /** false: the hint phrasings could not be written (the item was left out). */
  played: boolean;
  /** the two hint phrasings the judge wrote and the look-alike sentence, so the owner can see which one missed. null = not written. */
  hints: [string | null, string | null];
  lookAlike: string | null;
  models: Record<string, RehearsalMemeCell>;
}
export interface RehearsalRunInfo {
  runId: string;
  createdAt: number;
  scriptName: string;
  /** Column keys. */
  models: string[];
  turns: number;
  withCast: boolean;
  status: 'running' | 'done' | 'failed';
  estimatedMicros: number;
  chargedMicros: number;
  /** the published version the run used when there was no draft; null for a run on a saved draft. */
  liveVersion: number | null;
  /** The run was started with 自然度新版. */
  naturalWriter: boolean;
}
/**
 * (a 新+档案+梗 column only): what the dictionary did in this run, by code from the script and the frozen settings, so it
 * is the same on every read: `matched` entries found in the player's messages (before the per-reply cap), `given` meanings that went
 * into a prompt (at most 3 a reply), and how many of those were 会用 / 只懂 / 不碰 for this character.
 */
export interface RehearsalMemeCounts {
  matched: number;
  given: number;
  use: number;
  know: number;
  avoid: number;
}
export interface RehearsalRunDetail {
  run: RehearsalRunInfo;
  reviewer: string;
  turns: RehearsalTurn[];
  columns: Array<{
    /** The column key: what `memes[].models` is keyed by. */
    key: string;
    model: RehearsalModelId;
    writer: WriterLine;
    label: string;
    cells: RehearsalCell[];
    counts: RehearsalCounts;
    style: RehearsalStyle;
    /** null for a column that is not 新+档案+梗. */
    netMemes: RehearsalMemeCounts | null;
  }>;
  memes: RehearsalMemeRow[] | null;
}

export const isRehearsalModels = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length >= 1 &&
  value.length <= REHEARSAL_COLUMNS_MAX &&
  new Set(value).size === value.length &&
  value.every((key) => parseRehearsalColumn(key) !== null);

/** Characters of a message: code points, so a face does not count twice. */
export const charLength = (text: string) => [...text].length;
export function checkTurns(turns: unknown): turns is string[] {
  return (
    Array.isArray(turns) &&
    turns.length >= REHEARSAL_TURNS_MIN &&
    turns.length <= REHEARSAL_TURNS_MAX &&
    turns.every((t) => typeof t === 'string' && t.trim().length > 0 && charLength(t) <= REHEARSAL_TURN_CHARS)
  );
}

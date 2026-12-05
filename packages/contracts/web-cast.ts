/**
 * The cast (Part 24a): one versioned document for the shared world - characters, relationships, groups, stories and memes - and the
 * per-character view the prompt receives. Types and limits only; apps/server/cast/ validates and compiles.
 *
 * Every editable entry carries a stable, server-generated `id` (kept across edits; later overrides and the console refer to it).
 * A chat character is keyed by its character_templates id (`characterId`); a person who is not a chat character is a `people` entry.
 */
export const CAST_SCHEMA = 2;
/** The previous document schema. Read (in memory, losslessly) and never written; see apps/server/cast/cast-upgrade.ts. */
export const CAST_LEGACY_SCHEMA = 1;

/**
 * LENGTH CONVENTION. Every text limit of the cast is JavaScript string length, i.e. UTF-16 code units: one 汉字 = 1, one ASCII letter
 * = 1, one emoji outside the BMP = 2, a combining mark = 1. Spaces inside an item are part of it ("Mary Jane" is 9) and are never
 * split on or collapsed. Leading / trailing whitespace, line breaks and control characters in an alias or an address are REJECTED
 * with a located error, never trimmed. `castLength` and `castItemProblem` are the one implementation of this, used by the server
 * validator and the admin editor alike (docs/CAST_FILE.md says the same in words). Part 24l: an identity alias (any kind) holds up to
 * CAST_LIMITS.alias = 25 units; an address (称呼) item stays at CAST_LIMITS.address = 16.
 */
export const castLength = (value: string): number => value.length;
/** Why an alias / address item is refused (null: it is fine). */
export type CastItemProblem = 'empty' | 'control' | 'space' | 'long';
// C0 and C1 controls (this includes tab, CR, LF, NEL) and the Unicode line / paragraph separators.
const ITEM_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const ITEM_EDGE_SPACE = /^\s|\s$/u;
export function castItemProblem(value: string, max: number): CastItemProblem | null {
  if (value.length === 0) return 'empty';
  if (ITEM_CONTROL.test(value)) return 'control';
  if (ITEM_EDGE_SPACE.test(value)) return 'space';
  return castLength(value) > max ? 'long' : null;
}

/** The issue code of each item problem (the server validator and the admin editor report the same code, so the same sentence). */
export const CAST_ITEM_CODE: Readonly<Record<CastItemProblem, string>> = Object.freeze({
  empty: 'CAST_ITEM_EMPTY',
  control: 'CAST_ITEM_CONTROL',
  space: 'CAST_ITEM_EDGE_SPACE',
  long: 'CAST_ITEM_TOO_LONG',
});

/** Per-field caps (JavaScript string length, see above) and counts. The document as a whole is capped by CAST_DOC_MAX. */
export const CAST_LIMITS = Object.freeze({
  /**
   * doc_json (and so a draft or a publication) never exceeds this many characters ...
   * Part 37c-1: 300,000 -> 640,000 for the 10x library (stories 600, inside jokes 300, groups 600) ...
   */
  docMax: 640_000,
  /**
   * ... AND never exceeds this many UTF-8 BYTES. Cloudflare's Durable Object SQLite holds at most 2 MiB (2,097,152 bytes) in one
   * value, and a 汉字 is 3 bytes, so the count above alone is not enough (640,000 汉字 = 1,920,000 bytes plus the JSON's own marks).
   * With this check the stored document, draft and every publication alike, is at most 1,900,000 bytes (197,152 under the limit
   * for the row's other columns), so it is stored inline and read back whole: no R2 object is needed for it.
   */
  docBytesMax: 1_900_000,
  /** Compiled view of ONE character, JSON.stringify length (see compileCastView for what is dropped when it is over). */
  viewMax: 24_000,
  chatCharacters: 15,
  people: 40,
  groups: 600,
  stories: 600,
  memes: 300,
  groupStories: 8,
  worldBackground: 3_000,
  idLength: 128,
  // identity
  oneLiner: 40,
  names: 3,
  peopleNames: 2,
  name: 12,
  aliases: 12,
  alias: 25,
  selfConcept: 240,
  prototypeText: 150,
  // sections of a chat character
  profile: 800,
  personality: 800,
  performance: 600,
  unmapped: 6_000,
  catchphrases: 5,
  catchphrase: 30,
  samples: 5,
  sample: 100,
  avoid: 5,
  avoidText: 50,
  experiences: 4,
  experienceTitle: 24,
  experienceText: 280,
  hidden: 5,
  hiddenText: 120,
  // relationships
  /** 称呼: forms of address for one direction, in order. */
  addresses: 6,
  address: 16,
  treatment: 100,
  /** Part 59: 关系注解 of one pair (how fans see them); at most pairNotes entries, one per unordered pair. */
  pairNote: 200,
  pairNotes: 400,
  /** Document totals. 180 is 15 characters x 12 aliases, so it only binds if the character cap is ever raised; 1,200 binds. */
  aliasesTotal: 180,
  addressesTotal: 1_200,
  // groups and stories
  groupName: 30,
  groupBackground: 120,
  groupMembers: 15,
  storyTitle: 30,
  storySummary: 600,
  storyDetails: 2_000,
  storyBoundary: 100,
  storyPeriod: 20,
  storyParticipants: 20,
  storyOverrides: 15,
  // memes
  memeKey: 24,
  memeParties: 8,
  memeMeaning: 120,
  memeTrigger: 100,
  memeProhibited: 100,
});

/**
 * Request body limit of cast/save and of a cast file: a stored document is at most CAST_LIMITS.docBytesMax (1,900,000) bytes; a file
 * may be written with indentation, which the limit allows for.
 */
export const CAST_BODY_LIMIT = 4_000_000;
/** Is this canonical document JSON over the cast's character or byte limit (Part 37c-1: both apply)? */
export const castDocTooLarge = (json: string): boolean =>
  json.length > CAST_LIMITS.docMax || new TextEncoder().encode(json).length > CAST_LIMITS.docBytesMax;

export type CastAliasAttitude = 'likes' | 'ok' | 'dislikes';
export const CAST_ALIAS_ATTITUDES: readonly CastAliasAttitude[] = ['likes', 'ok', 'dislikes'];
export const CAST_ALIAS_ATTITUDE_LABEL: Readonly<Record<CastAliasAttitude, string>> = Object.freeze({
  likes: '喜欢',
  ok: '可以',
  dislikes: '不喜欢',
});
/** self 自称: how he refers to himself. other 别名: an alias / English name / nickname others may call him. neutral 中性称呼. insult 黑称. */
export type CastAliasKind = 'self' | 'other' | 'neutral' | 'insult';
export const CAST_ALIAS_KINDS: readonly CastAliasKind[] = ['self', 'other', 'neutral', 'insult'];
export const CAST_ALIAS_KIND_LABEL: Readonly<Record<CastAliasKind, string>> = Object.freeze({
  self: '自称',
  other: '别名',
  neutral: '中性称呼',
  insult: '黑称',
});
/** 亲历 / 听说 / 不知道. */
export type CastKnowledge = 'lived' | 'heard' | 'unknown';
export const CAST_KNOWLEDGE: readonly CastKnowledge[] = ['lived', 'heard', 'unknown'];
/** How the prompt (and the console) spells each level. */
export const CAST_KNOWLEDGE_LABEL: Readonly<Record<CastKnowledge, string>> = Object.freeze({
  lived: '亲历',
  heard: '听说',
  unknown: '不知道',
});

/** The rule printed in a compiled view next to the names a character must not be called by. */
export const CAST_DO_NOT_CALL_RULE = '不要主动这样叫';

export interface CastText {
  id: string;
  text: string;
}
export interface CastAlias extends CastText {
  /** What kind of name this is. Kept as written; never inferred from `attitude`. */
  kind: CastAliasKind;
  /** How the character feels about being called this. Kept as written; never inferred from `kind`. */
  attitude: CastAliasAttitude;
}
export interface CastExperience {
  id: string;
  title: string;
  text: string;
}
/** `start` / `end` are '' or YYYY, YYYY-MM or YYYY-MM-DD. A story with no start sorts as the oldest. */
export interface CastPeriod {
  start: string;
  end: string;
}
export interface CastCharacter {
  /** The character_templates id. */
  characterId: string;
  identity: {
    oneLiner: string;
    names: CastText[];
    aliases: CastAlias[];
    selfConcept: string;
    /** A `people` entry of kind 'prototype' this character is modelled on, and what is and is not taken from it. */
    prototype: { personId: string; inherited: string; notInherited: string } | null;
  };
  profile: string;
  personality: string;
  speech: { catchphrases: CastText[]; samples: CastText[]; avoid: CastText[] };
  experiences: CastExperience[];
  /** 演绎说明: how to play the character. Never shown to anyone else's prompt. */
  performance: string;
  /** Settings the character knows but never states directly. Never shown to anyone else's prompt. */
  hidden: CastText[];
  /** What import-legacy could not map (kept so nothing is lost). Not part of the compiled view. */
  unmapped: string;
}
export interface CastPerson {
  id: string;
  kind: 'person' | 'prototype';
  names: CastText[];
  oneLiner: string;
}
/** How `from` treats `to` (称呼: what from calls to; 相处: how from behaves with to). */
export interface CastDirection {
  id: string;
  from: string;
  to: string;
  /** 称呼: every form of address `from` uses for `to`, in order (0..6 items, each 1-16). */
  addresses: CastText[];
  treatment: string;
}
/**
 * Part 59: 关系注解 - one note about an UNORDERED pair (a, b), e.g. the reason players give for two characters' relation. Optional in
 * the document (no migration, no schema bump: a document without it is unchanged); it reaches the cast view of both characters.
 */
export interface CastPairNote {
  id: string;
  a: string;
  b: string;
  text: string;
}
export interface CastGroupStory {
  id: string;
  title: string;
  summary: string;
  details: string;
  period: CastPeriod;
  boundary: string;
}
export interface CastGroup {
  id: string;
  name: string;
  /** Chat character ids. */
  members: string[];
  /** 组合背景. */
  background: string;
  stories: CastGroupStory[];
}
export interface CastOverride {
  id: string;
  characterId: string;
  level: CastKnowledge;
}
export interface CastStory {
  id: string;
  title: string;
  summary: string;
  details: string;
  period: CastPeriod;
  /** Chat character ids and people ids. */
  participants: string[];
  /** 叙述边界: what the character may and may not do with this story. */
  boundary: string;
  overrides: CastOverride[];
}
export interface CastMeme {
  id: string;
  key: string;
  /** Chat character ids and people ids. */
  parties: string[];
  meaning: string;
  trigger: string;
  prohibited: string;
}
export interface CastDoc {
  schema: typeof CAST_SCHEMA;
  world: { background: string };
  characters: CastCharacter[];
  people: CastPerson[];
  /** ratings[A][B] = how A feels about B (row → column), 0-5 in steps of 0.5. A missing entry is "not set", which is not 0. */
  ratings: Record<string, Record<string, number>>;
  directions: CastDirection[];
  groups: CastGroup[];
  stories: CastStory[];
  memes: CastMeme[];
  /** Part 59 (optional): 关系注解 of pairs. */
  pairNotes?: CastPairNote[];
}

export interface CastIssue {
  /** Machine code, e.g. CAST_DUPLICATE_ID. */
  code: string;
  /** Where, spelled with ids and indexes only - never with content. */
  path: string;
}
export interface CastValidation {
  errors: CastIssue[];
  warnings: CastIssue[];
}

/** What the prompt carries for one character (request.cast.view). Spelled for the model: Chinese values for the levels. */
export interface CastCard {
  name: string;
  names: string[];
  /** Names others may use: kind 'other' / 'neutral' whose attitude is likes / ok. Never 自称, never 黑称. */
  aliases: string[];
  /** 黑称 and every name he dislikes: listed so they are NOT used. Absent when there are none. */
  doNotCall?: { rule: string; items: string[] };
  oneLiner: string;
}
export interface CastViewStory {
  title: string;
  level: '亲历' | '听说';
  period: CastPeriod;
  participants: string[];
  narrationBoundary: string;
  summary: string;
  /** Only a story the character lived carries details; one he heard of is the summary alone. */
  details?: string;
}
export interface CastView {
  world: { background: string };
  self: {
    name: string;
    oneLiner: string;
    names: string[];
    /** `kind` is spelled for the model: 自称 / 别名 / 中性称呼 / 黑称. */
    aliases: { text: string; kind: string; attitude: CastAliasAttitude }[];
  };
  others: CastCard[];
  relations: { to: string; rating?: number; addresses?: string[]; treatment?: string; note?: string }[];
  groups: {
    name: string;
    members: string[];
    background: string;
    stories: (Omit<CastViewStory, 'level' | 'participants'> & { level: '亲历' })[];
  }[];
  stories: CastViewStory[];
  memes: { key: string; parties: string[]; meaning: string; trigger: string; prohibited: string }[];
}
/** The frozen/transported form: the view plus the publication it came from. */
export interface CastRequestContext {
  version: number;
  digest: string;
  /** castPromptHash(): the two cast prompt files this view is read with. */
  promptHash: string;
  view: CastView;
}

/**
 * The cast file (Part 24b-5): the cast document plus a header, for bulk filling offline and for backups. A character that does not
 * exist yet is keyed `new:<name>` (everywhere it is referred to); only such a character may carry a `workbench` block, which seeds
 * the draft character created for it. apps/server/cast/cast-file.ts reads and validates it; scripts/cast-file.ts is the local check.
 */
export const CAST_FILE_FORMAT = 'burbur-cast';
export const CAST_FILE_VERSION = 1;
/**
 * The file schema (Part 24b-8): 3 adds `base` - the draft revision and digest the file was exported from, which is what lets an import
 * MERGE. Schema 1 and 2 files still import (as a whole-draft replacement). It is NOT the schema of the document inside (CAST_SCHEMA).
 */
export const CAST_FILE_SCHEMA = 3;
export const CAST_FILE_NEW_PREFIX = 'new:';
/** Caps of the `workbench` block (角色工作台 keeps its own, larger ones; a file seeds only a short summary). */
export const CAST_FILE_LIMITS = Object.freeze({ newKey: 40, displayName: 12, persona: 300, welcome: 200 });
export interface CastWorkbenchSeed {
  displayName: string;
  /** A short summary that matches the cast entry. The full character lives in the cast. */
  persona: string;
  welcome: string;
}
/** One problem in a cast file, in words: `who` is the character it is about (null: nothing in particular). */
export interface CastFileProblem {
  code: string;
  path: string;
  who: string | null;
  text: string;
}
export interface CastFileSummary {
  charactersAdded: string[];
  charactersChanged: string[];
  charactersRemoved: string[];
  people: number;
  ratings: number;
  directions: number;
  groups: number;
  stories: number;
  memes: number;
  /** The file leaves the draft exactly as it is. */
  unchanged: boolean;
}
export interface CastFileViewReport {
  name: string;
  /** The view before the cap is applied, and after it (JSON.stringify length). */
  size: number;
  finalSize: number;
  max: number;
  /** Titles / keys of what the cap would leave out of this character's view. */
  dropped: string[];
}

// ---- Part 24b-8: the cast file import as a three-way merge, and the history of the draft -----------------------------------------
/** What an unresolved conflict is settled with: the draft's value or the file's. */
export type CastChoice = 'draft' | 'file';
export const CAST_CHOICES: readonly CastChoice[] = ['draft', 'file'];
export type CastKindName =
  | 'world'
  | 'characters'
  | 'people'
  | 'ratings'
  | 'directions'
  | 'groups'
  | 'stories'
  | 'memes'
  | 'pairNotes';
export const CAST_KIND_ORDER: readonly CastKindName[] = [
  'world',
  'characters',
  'people',
  'ratings',
  'directions',
  'groups',
  'stories',
  'memes',
  'pairNotes',
];
export const CAST_KIND_LABEL: Readonly<Record<CastKindName, string>> = Object.freeze({
  world: '世界背景',
  characters: '角色',
  people: '人物',
  ratings: '评分',
  directions: '称呼与相处',
  groups: '组合',
  stories: '故事',
  memes: '梗',
  pairNotes: '关系注解',
});

export interface CastConflict {
  /** Stable for the same three documents; the import names its resolutions by it. Never shown. */
  key: string;
  kind: CastKindName;
  /** The character / story / group the value belongs to, as a name (never an id). */
  who: string;
  /** Where inside it. */
  place: string;
  /** Readable values; null = there is none (not there, or deleted). */
  base: string | null;
  draft: string | null;
  file: string | null;
}
/** One readable change of one document to another (the merge summary, the replace warning, the draft history). */
export interface CastChange {
  kind: CastKindName;
  op: 'added' | 'changed' | 'removed';
  name: string;
  /** What the item is, in a line (for an added or a removed one). */
  summary: string;
  /** What changed inside it (for a changed one). */
  fields: { label: string; before: string | null; after: string | null }[];
}

/** The draft a file was exported from: the revision and the digest of that revision's document. */
export interface CastFileBase {
  revision: number;
  digest: string;
}
/**
 * Why an import merges or replaces. `base-found`: the file names a draft revision that the history still has, with the same digest,
 * so it is MERGED. The others cannot merge and replace the whole draft: `schema` (a file of schema 1 or 2 has no base), `no-base`
 * (written by hand), `pruned` (the revision is no longer in the history), `digest` (the revision is there, but it is not the one
 * the file was made from).
 */
export type CastImportReason = 'base-found' | 'schema' | 'no-base' | 'pruned' | 'digest';
export type CastImportMode = 'merge' | 'replace';
/** The summary of a merge or a replacement: per kind, the names (never ids) of what is added, changed and removed. */
export interface CastChangeRow {
  kind: CastKindName;
  label: string;
  added: string[];
  changed: string[];
  removed: string[];
}
export type CastDraftRevisionKind = 'baseline' | 'save' | 'import' | 'restore';
/** The mark of the administrator who wrote a revision (the member's place in the 管理员与权限 order, and the label they were given). */
export interface CastDraftBy {
  index: number | null;
  initial: string;
  label: string;
}
export interface CastDraftRevisionRow {
  revision: number;
  kind: CastDraftRevisionKind;
  /** The revision a restore copied. */
  fromRevision: number | null;
  createdAt: number;
  /** Null for the baseline (the draft as it was when the history began). */
  by: CastDraftBy | null;
  /** One line: how many places this revision changed against the one before it. */
  summary: string;
  /** Is this revision the draft now? */
  current: boolean;
}

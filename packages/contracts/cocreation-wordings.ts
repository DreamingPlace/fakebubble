/**
 * the five themes of a character's co-creation sheet and the WORDING POOL behind them. A theme is the card (what the note is
 * about); a wording is the question the player is shown for it. Each character has a pool of wordings per text theme, edited in the
 * console (共创收件箱 → 「题目」); the sheet shows ONE enabled wording per theme, picked at random each time it opens and on ↻. An empty pool
 * falls back to the plain default of the theme. `{name}` in a wording is replaced with the character's display name. 「他会怎么回」 has no
 * pool: its question is always the plain default.
 */
import type { CocreationKind, CocreationTargetField } from './cocreation-cards.ts';

export const COCREATION_THEME_IDS = [
  'theme-know',
  'theme-experience',
  'theme-habit',
  'theme-reply',
  'theme-recent',
] as const;
export type CocreationThemeId = (typeof COCREATION_THEME_IDS)[number];
/** The themes whose question comes from the wording pool, in the order of the sheet. */
export const COCREATION_POOL_THEME_IDS = ['theme-know', 'theme-experience', 'theme-habit', 'theme-recent'] as const;
export type CocreationPoolThemeId = (typeof COCREATION_POOL_THEME_IDS)[number];
export type CocreationTheme = {
  id: CocreationThemeId | 'theme-catchphrase';
  /** The theme's name in the console (and what an inbox row shows for a note of this theme). */
  label: string;
  /** Used when a character's pool of this theme has no enabled wording. */
  fallback: string;
  targetField: CocreationTargetField;
  /** 'dialogue': a short situation and the character's one line, which is what a 说话样本 holds. */
  kind: CocreationKind;
};
/** In the order the sheet shows them. */
export const COCREATION_THEMES: readonly CocreationTheme[] = Object.freeze([
  {
    id: 'theme-know',
    label: '认识这个人',
    fallback: '你眼中的{name}是什么样的人？',
    targetField: 'persona',
    kind: 'text',
  },
  {
    id: 'theme-experience',
    label: '他的经历',
    fallback: '{name}经历过哪些事？',
    targetField: 'personalityLayers',
    kind: 'text',
  },
  { id: 'theme-habit', label: '他的习惯', fallback: '{name}有哪些小习惯？', targetField: 'interests', kind: 'text' },
  {
    id: 'theme-reply',
    label: '他会怎么回',
    fallback: '{name}会怎么回？',
    targetField: 'dialogueExamples',
    kind: 'dialogue',
  },
  { id: 'theme-recent', label: '他的近况', fallback: '{name}最近在忙什么？', targetField: 'free', kind: 'text' },
] satisfies CocreationTheme[]);
export const COCREATION_POOL_THEMES = COCREATION_THEMES.filter(
  (theme): theme is CocreationTheme & { id: CocreationPoolThemeId } => isPoolThemeId(theme.id),
);
/** No longer on the sheet. Its notes keep this theme and its field, and a sheet loaded before the change can still hand one over. */
export const COCREATION_RETIRED_THEMES: readonly CocreationTheme[] = Object.freeze([
  {
    id: 'theme-catchphrase',
    label: '他的口头禅',
    fallback: '{name}常挂在嘴边的话',
    targetField: 'speechStyle',
    kind: 'text',
  },
] satisfies CocreationTheme[]);
/** The theme a note's card id stands for, offered today or not. */
export const cocreationTheme = (id: unknown) =>
  [...COCREATION_THEMES, ...COCREATION_RETIRED_THEMES].find((theme) => theme.id === id);
export function isPoolThemeId(id: unknown): id is CocreationPoolThemeId {
  return (COCREATION_POOL_THEME_IDS as readonly unknown[]).includes(id);
}

export const COCREATION_WORDING_LIMITS = Object.freeze({
  /** Code points of one wording (the template, `{name}` counted as written). */
  text: 80,
  /** Wordings of one theme of one character, enabled or not. */
  perTheme: 60,
  /** One generation drafts this many wordings per theme (the model's answer is refused outside the range). */
  generatedMin: 6,
  generatedMax: 10,
});

/** A wording: non-blank, one line, no control characters, within the limit. */
export const cocreationWordingOk = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.trim() === value &&
  [...value].length <= COCREATION_WORDING_LIMITS.text &&
  !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);

/** Why a wording of 批量导入 is not taken: one reason per wording, the first that holds. */
export const WORDING_IMPORT_PROBLEMS = [
  'CHARACTER',
  'OTHER_CHARACTER',
  'THEME',
  'TEXT',
  'NO_NAME',
  'CALLED',
  'DUPLICATE',
  'FULL',
] as const;
export type WordingImportProblem = (typeof WORDING_IMPORT_PROBLEMS)[number];
export type WordingImportPreview = {
  /** Characters the content has wordings for, in the console's order. */
  characters: { characterId: string; ready: number; refused: number }[];
  /** `character` and `theme` are what the content says; `characterId` is null when no live character is meant. */
  problems: {
    characterId: string | null;
    character: string;
    theme: string;
    text: string;
    reason: WordingImportProblem;
  }[];
};

export const renderWording = (template: string, name: string) => template.replaceAll('{name}', name);

/**
 * The wording one theme shows: one entry of `enabled` (the character's enabled wordings of the theme, in any order) picked with
 * `random() ∈ [0,1)`, else the theme's plain default. Never anything but an enabled entry.
 */
export function pickWording(theme: CocreationTheme, enabled: readonly string[], name: string, random: () => number) {
  const pool = enabled.filter(cocreationWordingOk);
  const at = pool.length === 0 ? -1 : Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)));
  return renderWording(at < 0 ? theme.fallback : pool[at]!, name);
}

/** What a player's note records of the question it answered: the exact text shown (the name already filled in). */
export const COCREATION_SHOWN_MAX = 200;

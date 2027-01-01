import {
  COCREATION_POOL_THEMES,
  COCREATION_RETIRED_THEMES,
  COCREATION_THEMES,
  COCREATION_WORDING_LIMITS,
  cocreationWordingOk,
  type CocreationPoolThemeId,
  type WordingImportPreview,
  type WordingImportProblem,
} from '../../../packages/contracts/cocreation-wordings.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { castFold } from '../cast/cast-select.ts';
import { namesCharacter } from './web-cocreation-wordings-gen.ts';

/**
 * 批量导入 of 「题目」: what was pasted or uploaded, read into wordings and checked. Two forms:
 *   JSON  {"<character>":{"<theme>":["…"]}}, or {"<theme>":["…"]} for the character picked on the page;
 *   text  a line "# <character>", a line "# <theme>", then one wording per line (the number of # does not matter).
 * A character is its id or a name only it has; a theme is its id or its label. Every wording is either ready or listed with its reason.
 */
/** Fifteen characters with every theme full is 4,500 wordings of at most 80 code points: about 1.2 MB as JSON. */
export const WORDINGS_IMPORT_BODY_LIMIT = 1_500_000;
type Row = { character: string | null; theme: string | null; text: string };
/** A character a wording can be for: `names` is everything it is called (the same names the generator's answer is checked with). */
export type ImportTarget = {
  characterId: string;
  names: readonly string[];
  existing: { themeId: string; text: string }[];
};
export type ImportPlan = {
  ready: { characterId: string; themeId: CocreationPoolThemeId; text: string }[];
  preview: WordingImportPreview;
};

const called = (label: string) => (theme: { id: string; label: string }) => theme.id === label || theme.label === label;
/** A theme wordings can be imported for: one with a pool. */
const themeOf = (label: string) => COCREATION_POOL_THEMES.find(called(label));
/** Any theme, with a pool or not: such a heading is never a character, so the themes after it stay with theirs. */
const isThemeHeading = (label: string) => [...COCREATION_THEMES, ...COCREATION_RETIRED_THEMES].some(called(label));
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function jsonRows(source: string): Row[] {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    throw new DomainError('COCREATION_WORDINGS_IMPORT_UNREADABLE');
  }
  const rows: Row[] = [];
  const themes = (character: string | null, record: unknown) => {
    ensure(isRecord(record), 'COCREATION_WORDINGS_IMPORT_UNREADABLE');
    for (const [theme, list] of Object.entries(record)) {
      ensure(Array.isArray(list), 'COCREATION_WORDINGS_IMPORT_UNREADABLE');
      for (const item of list) {
        ensure(typeof item === 'string', 'COCREATION_WORDINGS_IMPORT_UNREADABLE');
        rows.push({ character, theme: theme.trim(), text: item.trim() });
      }
    }
  };
  ensure(isRecord(value), 'COCREATION_WORDINGS_IMPORT_UNREADABLE');
  if (Object.values(value).some(Array.isArray)) themes(null, value);
  else for (const [character, record] of Object.entries(value)) themes(character.trim(), record);
  return rows;
}

function textRows(source: string): Row[] {
  const rows: Row[] = [];
  let character: string | null = null,
    theme: string | null = null;
  for (const raw of source.split(/\r\n|[\n\r\u2028\u2029]/u)) {
    const line = raw.trim();
    if (line === '') continue;
    const heading = /^#+\s*(.*)$/u.exec(line);
    if (heading) {
      const label = heading[1]!.trim();
      if (isThemeHeading(label)) theme = label;
      else {
        character = label;
        theme = null;
      }
      // A list mark in front of a wording is the list's, not the player's.
    } else rows.push({ character, theme, text: line.replace(/^(?:[-*•]\s+|\d+[.、)）]\s*)/u, '') });
  }
  return rows;
}

/** `chosen` is the character picked on the page (null: the content says whose each wording is). Plain reading: nothing is written. */
export function planWordingImport(
  source: unknown,
  chosen: string | null,
  targets: readonly ImportTarget[],
): ImportPlan {
  ensure(typeof source === 'string', 'INVALID_REQUEST');
  const text = source.replace(/^\uFEFF/u, '').trim();
  // A wording may itself start with {name}, so a brace alone does not make it JSON.
  const rows = /^(?:\{\s*["}]|\[)/u.test(text) ? jsonRows(text) : textRows(text);
  ensure(rows.length > 0, 'COCREATION_WORDINGS_IMPORT_EMPTY');
  const find = (label: string | null): ImportTarget | undefined => {
    if (label === null) return targets.find((target) => target.characterId === chosen);
    const byId = targets.find((target) => target.characterId === label);
    if (byId) return byId;
    const named = targets.filter((target) => target.names.some((name) => castFold(name) === castFold(label)));
    return named.length === 1 ? named[0] : undefined;
  };
  const taken = new Map<string, Set<string>>();
  const poolOf = (target: ImportTarget, themeId: string) => {
    const key = `${target.characterId}|${themeId}`;
    if (!taken.has(key))
      taken.set(key, new Set(target.existing.filter((entry) => entry.themeId === themeId).map((entry) => entry.text)));
    return taken.get(key)!;
  };
  const ready: ImportPlan['ready'] = [];
  const problems: WordingImportPreview['problems'] = [];
  for (const row of rows) {
    const target = find(row.character),
      theme = row.theme === null ? undefined : themeOf(row.theme);
    const reason = ((): WordingImportProblem | null => {
      if (!target) return 'CHARACTER';
      if (chosen !== null && target.characterId !== chosen) return 'OTHER_CHARACTER';
      if (!theme) return 'THEME';
      if (!cocreationWordingOk(row.text)) return 'TEXT';
      if (!row.text.includes('{name}')) return 'NO_NAME';
      if (namesCharacter(row.text, target.names)) return 'CALLED';
      const pool = poolOf(target, theme.id);
      if (pool.has(row.text)) return 'DUPLICATE';
      return pool.size >= COCREATION_WORDING_LIMITS.perTheme ? 'FULL' : null;
    })();
    if (reason)
      problems.push({
        characterId: target?.characterId ?? null,
        character: row.character ?? '',
        theme: theme?.label ?? row.theme ?? '',
        text: row.text,
        reason,
      });
    else {
      poolOf(target!, theme!.id).add(row.text);
      ready.push({ characterId: target!.characterId, themeId: theme!.id, text: row.text });
    }
  }
  return {
    ready,
    preview: {
      characters: targets
        .map(({ characterId }) => ({
          characterId,
          ready: ready.filter((item) => item.characterId === characterId).length,
          refused: problems.filter((item) => item.characterId === characterId).length,
        }))
        .filter((line) => line.ready + line.refused > 0),
      problems,
    },
  };
}

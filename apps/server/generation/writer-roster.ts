import type { TextGenerationRequest } from '../../../packages/contracts/index.ts';
import type { CastCharacter } from '../../../packages/contracts/web-cast.ts';
import { othersAliases } from '../cast/cast-compile.ts';
import { castTablesExist, latestPublication } from '../cast/cast-store.ts';
import { validBirthDate } from '../characters/characters.ts';
import { publishedWebCharacters } from '../characters/web-character-catalog.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

/**
 * The v8 writer's teammates. Every other character on the home page, in the console's catalog order (the same
 * `position` the owner arranges), as a card: a name, the aliases others may use and the cast card's one-liner. A character the
 * published cast file does not hold has its public name and public description instead. A card also carries her birthday
 * ("MM-DD", never the year; absent when the template has none or an invalid one) and a few public facts (see `publicFacts`; absent
 * when there are none). Never a hidden setting, 演绎说明, relationship or story: those still need CAST_CONTEXT_ENABLED. This is read
 * whether or not that switch is on, once, when the request is frozen. Public catalog and cast publication data only: no player,
 * world or conversation is read.
 */
export type WriterRoster = NonNullable<TextGenerationRequest['roster']>;
const ONE_LINER_FALLBACK = 40;

/** A fact is at most this many characters (JavaScript string length, the cast file's own convention). */
export const ROSTER_FACT_MAX = 50;
/**
 * A card holds at most this many facts. A card is a name tag, not a profile: 3 facts of at most 50 characters add at most 150
 * characters to a teammate (one more line than the one-liner), so 14 teammates stay near 2,000 characters of the stable prefix.
 */
export const ROSTER_FACTS_MAX = 3;

/** `birthDate` ("YYYY-MM-DD", a real date) as "MM-DD"; undefined for anything else. Feb 29 stays "02-29". */
export const rosterBirthday = (birthDate: unknown): string | undefined =>
  validBirthDate(birthDate) ? birthDate.slice(5) : undefined;

/** Whether a card's birthday is a real "MM-DD" (a leap day counts: it is a day of some year). */
export const validRosterBirthday = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{2}-\d{2}$/.test(value) && validBirthDate(`2000-${value}`);

/**
 * Text that stands where a value should be: empty, only marks, the usual "to fill in" words, or the template's own field label
 * or fill-in markers ({{x}}, <x>, 【x】, （请填写…）).
 */
const PLACEHOLDER_WORDS =
  /^(?:待补充|待填写?|待定|暂无|无|没有|未设置|未设定|未填写?|未知|不详|同上|tbd|todo|n\/?a|none|null|undefined|x{2,}|\?+)$/iu;
const TEMPLATE_LABELS = new Set(['口头禅', '常用词与口头禅', '常用词', '口头禅与常用词']);
const TEMPLATE_MARKERS = /\{\{|\}\}|^<.*>$|^【.*】$|^[（(].*(?:填写|填入|示例|待补).*[）)]$/u;
export function isPlaceholderText(text: string): boolean {
  const value = text.trim();
  if (value === '') return true;
  // Nothing but punctuation, symbols and space.
  if (!/[\p{L}\p{N}]/u.test(value)) return true;
  return PLACEHOLDER_WORDS.test(value) || TEMPLATE_LABELS.has(value) || TEMPLATE_MARKERS.test(value);
}

/**
 * The public facts of a published cast card, in this order, each as "label：text":
 *   speech.catchphrases (口头禅)
 * Nothing else of the card is read. docs/CAST_FILE.md gives other characters only the name, aliases and one-liner of a card;
 * 口头禅 is what a character says out loud to everybody, so it is the one more field a teammate may know. `profile`, `personality`,
 * `experiences`, `selfConcept` and `prototype` are free text with no public marking (a profile may say where she lives), and
 * `hidden`, `performance`, `speech.samples`, `speech.avoid`, `unmapped` and every story, group, meme and relation are the
 * character's own; none of them is read here.
 * A fact over ROSTER_FACT_MAX is dropped, never cut; a placeholder, an empty text, a repeat and the card's own one-liner are
 * skipped; at most ROSTER_FACTS_MAX are kept, the first ones in the file's order.
 */
export function publicFacts(card: Pick<CastCharacter, 'identity' | 'speech'>): string[] {
  const facts: string[] = [];
  for (const { text } of card.speech.catchphrases) {
    if (typeof text !== 'string' || isPlaceholderText(text)) continue;
    const value = text.trim();
    const fact = `口头禅：${value}`;
    if (value === card.identity.oneLiner.trim() || fact.length > ROSTER_FACT_MAX || facts.includes(fact)) continue;
    facts.push(fact);
    if (facts.length === ROSTER_FACTS_MAX) break;
  }
  return facts;
}

/** A teammate's card and, when the published template has one, the birth date `todayContext` compares (never printed in the roster). */
export interface WriterTeammate {
  card: WriterRoster[number];
  birthDate?: unknown;
}

export function writerTeammates(store: Pick<BusinessStore, 'get' | 'all'>, selfId: string): WriterTeammate[] {
  // No durable catalog (an offline store that never installed it): nobody else is published, so there is no roster.
  if (!store.get("SELECT 1 FROM sqlite_master WHERE name='web_character_catalog'")) return [];
  const doc = castTablesExist(store) ? latestPublication(store)?.doc : undefined;
  return publishedWebCharacters(store as BusinessStore)
    .filter((entry) => entry.characterId !== selfId)
    .map((entry) => {
      const card = doc?.characters.find((c) => c.characterId === entry.characterId);
      const birthDate = entry.template.birthDate;
      const birthday = rosterBirthday(birthDate);
      if (card) {
        const facts = publicFacts(card);
        return {
          card: {
            name: card.identity.names[0]!.text,
            aliases: othersAliases(card.identity.aliases).aliases,
            oneLiner: card.identity.oneLiner,
            ...(birthday ? { birthday } : {}),
            ...(facts.length ? { facts } : {}),
          },
          birthDate,
        };
      }
      return {
        card: {
          name: entry.presentation.displayName,
          aliases: [],
          oneLiner: [...entry.presentation.publicDescription].slice(0, ONE_LINER_FALLBACK).join(''),
          ...(birthday ? { birthday } : {}),
        },
        birthDate,
      };
    });
}

/** The teammates `todayContext` reads, by the name their roster card carries. */
export const todayTeammates = (teammates: readonly WriterTeammate[]) =>
  teammates.map(({ card, birthDate }) => ({ name: card.name, birthDate }));

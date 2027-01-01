import type { TextGenerationRequest } from '../../../packages/contracts/index.ts';
import { validPublicFacts } from '../../../packages/contracts/public-facts.ts';
import { othersAliases } from '../cast/cast-compile.ts';
import { castTablesExist, latestPublication } from '../cast/cast-store.ts';
import { validBirthDate } from '../characters/characters.ts';
import { publishedWebCharacters } from '../characters/web-character-catalog.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { settledAt } from './recent-news.ts';

/**
 * The v8 writer's teammates. Every other character on the home page, in the console's catalog order (the same
 * `position` the owner arranges), as a card: a name, the aliases others may use and the cast card's one-liner. A character the
 * published cast file does not hold has its public name and public description instead. A card also carries her birthday
 * ("MM-DD", never the year; absent when the template has none or an invalid one) and her 公开资料 (`publicFacts`, absent when
 * none). Never a hidden setting, 演绎说明, relationship or story: those still need CAST_CONTEXT_ENABLED. This is read
 * whether or not that switch is on, once, when the request is frozen. Public catalog and cast publication data only: no player,
 * world or conversation is read.
 */
export type WriterRoster = NonNullable<TextGenerationRequest['roster']>;
const ONE_LINER_FALLBACK = 40;

/** `birthDate` ("YYYY-MM-DD", a real date) as "MM-DD"; undefined for anything else. Feb 29 stays "02-29". */
export const rosterBirthday = (birthDate: unknown): string | undefined =>
  validBirthDate(birthDate) ? birthDate.slice(5) : undefined;

/** Whether a card's birthday is a real "MM-DD" (a leap day counts: it is a day of some year). */
export const validRosterBirthday = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{2}-\d{2}$/.test(value) && validBirthDate(`2000-${value}`);

/** A teammate's card and, when the published template has one, the birth date `todayContext` compares (the roster prints only its month and day, as `birthday`). */
export interface WriterTeammate {
  characterId: string;
  card: WriterRoster[number];
  birthDate?: unknown;
}

/** `now`: a teammate's 公开资料 are read as they stand then (a 近期动态 that is over may have left its line there). */
export function writerTeammates(
  store: Pick<BusinessStore, 'get' | 'all' | 'has'>,
  selfId: string,
  now: number,
): WriterTeammate[] {
  // No durable catalog (an offline store that never installed it): nobody else is published, so there is no roster.
  if (!store.has('web_character_catalog')) return [];
  const doc = castTablesExist(store) ? latestPublication(store)?.doc : undefined;
  return publishedWebCharacters(store as BusinessStore)
    .filter((entry) => entry.characterId !== selfId)
    .map((entry) => {
      const card = doc?.characters.find((c) => c.characterId === entry.characterId);
      const birthDate = entry.template.birthDate;
      const birthday = rosterBirthday(birthDate);
      const facts = settledAt(entry.template, now).publicFacts;
      const known = {
        ...(birthday ? { birthday } : {}),
        ...(validPublicFacts(facts) ? { publicFacts: facts } : {}),
      };
      if (card)
        return {
          characterId: entry.characterId,
          card: {
            name: card.identity.names[0]!.text,
            aliases: othersAliases(card.identity.aliases).aliases,
            oneLiner: card.identity.oneLiner,
            ...known,
          },
          birthDate,
        };
      return {
        characterId: entry.characterId,
        card: {
          name: entry.presentation.displayName,
          aliases: [],
          oneLiner: [...entry.presentation.publicDescription].slice(0, ONE_LINER_FALLBACK).join(''),
          ...known,
        },
        birthDate,
      };
    });
}

/** The teammates `todayContext` reads, by the name their roster card carries. */
export const todayTeammates = (teammates: readonly WriterTeammate[]) =>
  teammates.map(({ card, birthDate }) => ({ name: card.name, birthDate }));

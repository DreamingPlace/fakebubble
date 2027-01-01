import type { BusinessStore } from '../platform/store-contract.ts';
export const cocreationTablesExist = (store: Pick<BusinessStore, 'has'>) =>
  store.has('web_cocreation_submissions', 'table');

/** The relation tables exist (installed by a runtime step, not a migration). */
const relationsExist = (store: Pick<BusinessStore, 'has'>) => store.has('web_cocreation_relation_schema', 'table');

/**
 * A purged submission takes its members, ratings and relation row with it (so a purged player's ratings leave the statistics),
 * and the text of its 整理 result goes; the 整理 ledger row itself stays (money is never forgotten) and holds no player content.
 */
function purgeRelations(store: Pick<BusinessStore, 'run' | 'get' | 'has'>, condition: string, args: string[]) {
  if (!relationsExist(store)) return;
  const ids = `SELECT id FROM web_cocreation_submissions WHERE ${condition}`;
  store.run(`UPDATE web_cocreation_tidy_calls SET result_json=NULL WHERE submission_id IN (${ids})`, ...args);
  for (const table of ['web_cocreation_ratings', 'web_cocreation_members', 'web_cocreation_relations'])
    store.run(`DELETE FROM ${table} WHERE submission_id IN (${ids})`, ...args);
}

/** The proposals AI 整理入卡 made from a purged submission (alone or with others) go; the ledger row stays, as for 整理. */
function purgeCardTidy(store: Pick<BusinessStore, 'run' | 'has'>, condition: string, args: string[]) {
  if (!store.has('web_card_tidy_schema', 'table')) return;
  store.run(
    `UPDATE web_card_tidy_calls SET result_json=NULL WHERE result_json IS NOT NULL AND EXISTS (
      SELECT 1 FROM json_each(sources_json) WHERE value IN (SELECT id FROM web_cocreation_submissions WHERE ${condition}))`,
    ...args,
  );
}

/**
 * The 整理台 of a deleted character goes whole. A purged submission takes its notes and every proposal and left-out detail made from it
 * (alone or with others) with what was typed there; the rest of the desk stays, at a new revision. A desk with no note left is gone.
 */
function purgeCardDesks(
  store: Pick<BusinessStore, 'run' | 'has'>,
  condition: string,
  args: string[],
  characterId: string | undefined,
) {
  if (!store.has('web_card_desk_schema', 'table')) return;
  const noteGone = `submission_id IN (SELECT id FROM web_cocreation_submissions WHERE ${condition})`;
  store.run(
    `UPDATE web_card_desks SET revision=revision+1 WHERE id IN (SELECT desk_id FROM web_card_desk_notes WHERE ${noteGone})`,
    ...args,
  );
  store.run(
    `DELETE FROM web_card_desk_items WHERE EXISTS (
      SELECT 1 FROM web_card_desk_notes WHERE desk_id=web_card_desk_items.desk_id
      AND n IN (SELECT value FROM json_each(web_card_desk_items.notes_json)) AND ${noteGone})`,
    ...args,
  );
  store.run(`DELETE FROM web_card_desk_notes WHERE ${noteGone}`, ...args);
  if (characterId !== undefined)
    for (const table of ['web_card_desk_items', 'web_card_desk_notes'])
      store.run(
        `DELETE FROM ${table} WHERE desk_id IN (SELECT id FROM web_card_desks WHERE character_id=?)`,
        characterId,
      );
  store.run('DELETE FROM web_card_desks WHERE id NOT IN (SELECT desk_id FROM web_card_desk_notes)');
}

/** The wording tables exist (installed by a runtime step, not a migration). */
const wordingsExist = (store: Pick<BusinessStore, 'has'>) => store.has('web_cocreation_wording_schema', 'table');

/** The world background suggestions table exists (installed by a runtime step, not a migration). */
const worldbgExists = (store: Pick<BusinessStore, 'has'>) => store.has('web_cocreation_worldbg_schema', 'table');

/** Migration 131's pair column exists. */
const pairsExist = (store: Pick<BusinessStore, 'get'>) =>
  !!store.get("SELECT 1 FROM pragma_table_info('web_cocreation_submissions') WHERE name='partner_id'");

/**
 * Deletes co-creation submissions (answers first) of one character, of one player, or of one player's idea for one
 * character. Players' ideas are user data: they go with a deleted character and with a purged player.
 */
export function purgeCocreation(
  store: Pick<BusinessStore, 'get' | 'run' | 'has'>,
  scope: { characterId?: string; principalId?: string },
) {
  if (!cocreationTablesExist(store)) return;
  const where: string[] = [],
    args: string[] = [];
  if (scope.characterId !== undefined) {
    // A pair story is about both of its characters, so it goes with either of them.
    if (pairsExist(store)) {
      where.push(
        relationsExist(store)
          ? '(character_id=? OR partner_id=? OR id IN (SELECT submission_id FROM web_cocreation_members WHERE character_id=?))'
          : '(character_id=? OR partner_id=?)',
      );
      args.push(scope.characterId, scope.characterId);
      if (relationsExist(store)) args.push(scope.characterId);
    } else {
      where.push('character_id=?');
      args.push(scope.characterId);
    }
  }
  if (scope.principalId !== undefined) {
    where.push('principal_id=?');
    args.push(scope.principalId);
  }
  if (where.length === 0) throw new Error('COCREATION_PURGE_SCOPE_REQUIRED');
  // A world background suggestion is about no character; it goes with its player (never with a deleted character).
  if (scope.principalId !== undefined && scope.characterId === undefined && worldbgExists(store))
    store.run('DELETE FROM web_cocreation_worldbg_items WHERE principal_id=?', scope.principalId);
  const condition = where.join(' AND ');
  // Before the relation rows go: the condition may read the members table.
  purgeCardTidy(store, condition, args);
  purgeCardDesks(store, condition, args, scope.principalId === undefined ? scope.characterId : undefined);
  purgeRelations(store, condition, args);
  // The per-item marks go with their submission.
  if (store.has('web_cocreation_marks_schema', 'table'))
    store.run(
      `DELETE FROM web_cocreation_item_marks WHERE submission_id IN (SELECT id FROM web_cocreation_submissions WHERE ${condition})`,
      ...args,
    );
  // The wording a player was shown goes with the answer; a deleted character's pool goes with it (the generation ledger holds no text).
  if (wordingsExist(store)) {
    store.run(
      `DELETE FROM web_cocreation_answer_wordings WHERE submission_id IN (SELECT id FROM web_cocreation_submissions WHERE ${condition})`,
      ...args,
    );
    if (scope.characterId !== undefined && scope.principalId === undefined)
      store.run('DELETE FROM web_cocreation_wordings WHERE character_id=?', scope.characterId);
  }
  store.run(
    `DELETE FROM web_cocreation_answers WHERE submission_id IN (SELECT id FROM web_cocreation_submissions WHERE ${condition})`,
    ...args,
  );
  store.run(`DELETE FROM web_cocreation_submissions WHERE ${condition}`, ...args);
}

/** True while any submission of the scope remains: the audits fail closed on it. */
export function cocreationRemains(
  store: Pick<BusinessStore, 'get' | 'has'>,
  scope: { characterId?: string; principalIds?: string[] },
) {
  if (!cocreationTablesExist(store)) return false;
  if (
    scope.characterId !== undefined &&
    store.has('web_card_desk_schema', 'table') &&
    store.get('SELECT 1 FROM web_card_desks WHERE character_id=?', scope.characterId)
  )
    return true;
  if (scope.characterId !== undefined)
    return !!store.get(
      pairsExist(store)
        ? relationsExist(store)
          ? 'SELECT 1 FROM web_cocreation_submissions WHERE character_id=? OR partner_id=? OR id IN (SELECT submission_id FROM web_cocreation_members WHERE character_id=?) LIMIT 1'
          : 'SELECT 1 FROM web_cocreation_submissions WHERE character_id=? OR partner_id=? LIMIT 1'
        : 'SELECT 1 FROM web_cocreation_submissions WHERE character_id=? LIMIT 1',
      ...(pairsExist(store)
        ? relationsExist(store)
          ? [scope.characterId, scope.characterId, scope.characterId]
          : [scope.characterId, scope.characterId]
        : [scope.characterId]),
    );
  const ids = scope.principalIds ?? [];
  if (ids.length === 0) return false;
  if (
    worldbgExists(store) &&
    store.get(
      `SELECT 1 FROM web_cocreation_worldbg_items WHERE principal_id IN (${ids.map(() => '?').join(',')}) LIMIT 1`,
      ...ids,
    )
  )
    return true;
  return !!store.get(
    `SELECT 1 FROM web_cocreation_submissions WHERE principal_id IN (${ids.map(() => '?').join(',')}) LIMIT 1`,
    ...ids,
  );
}

import { createHash } from 'node:crypto';
import {
  COCREATION_POOL_THEME_IDS,
  COCREATION_WORDING_LIMITS,
  cocreationWordingOk,
  isPoolThemeId,
  type CocreationPoolThemeId,
} from '../../../packages/contracts/cocreation-wordings.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import { consoleCharacterOrder } from '../characters/web-character-order.ts';
import { webCharacterDeleted } from '../characters/web-character-deleted.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import type { WordingDrafts } from './web-cocreation-wordings-gen.ts';
import type { ImportPlan } from './web-cocreation-wordings-import.ts';

export type WordingEntry = {
  id: string;
  characterId: string;
  themeId: CocreationPoolThemeId;
  text: string;
  enabled: boolean;
  source: 'manual' | 'generated';
};
interface Row {
  id: string;
  character_id: string;
  theme_id: CocreationPoolThemeId;
  text: string;
  enabled: number;
  source: 'manual' | 'generated';
  request_id: string | null;
  request_hash: string | null;
}
const entry = (row: Row): WordingEntry => ({
  id: row.id,
  characterId: row.character_id,
  themeId: row.theme_id,
  text: row.text,
  enabled: row.enabled === 1,
  source: row.source,
});
/** Wordings one bulk request may name (a character has at most 4 themes × 60 wordings). */
export const WORDING_BULK_MAX = 300;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifierOk = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
/** The distinct ids one bulk request names. */
const idListOk = (ids: unknown): ids is string[] =>
  Array.isArray(ids) &&
  ids.length >= 1 &&
  ids.length <= WORDING_BULK_MAX &&
  new Set(ids).size === ids.length &&
  ids.every(identifierOk);

/**
 * The wording pool of every character's themes. Plain storage rules; who may call it (session, CSRF, Origin, permission) and the
 * audit line are the business object's. Nothing here calls a provider.
 */
export class WordingPool {
  private readonly store: BusinessStore;
  private readonly now: () => number;
  private readonly nextId: () => string;
  constructor(store: BusinessStore, now: () => number, nextId: () => string) {
    this.store = store;
    this.now = now;
    this.nextId = nextId;
  }
  /** A live character the pool can be about (in the catalog and not deleted). */
  characterOk(characterId: unknown): characterId is string {
    return (
      identifierOk(characterId) &&
      !!this.store.get('SELECT 1 FROM web_character_catalog WHERE character_id=?', characterId) &&
      !webCharacterDeleted(this.store, characterId)
    );
  }
  /** The enabled wordings of one character per theme, for the player's sheet: text only, no ids and no switched-off entry. */
  enabled(characterId: string): Record<CocreationPoolThemeId, string[]> {
    const out = Object.fromEntries(COCREATION_POOL_THEME_IDS.map((id) => [id, [] as string[]])) as Record<
      CocreationPoolThemeId,
      string[]
    >;
    for (const row of this.store.all<{ theme_id: CocreationPoolThemeId; text: string }>(
      'SELECT theme_id,text FROM web_cocreation_wordings WHERE character_id=? AND enabled=1 ORDER BY created_at,id',
      characterId,
    ))
      out[row.theme_id]?.push(row.text);
    return out;
  }
  /** Every entry of every live character (the console's 「题目」), with the characters in console order; wordings of a retired theme stay stored. */
  all() {
    const order = consoleCharacterOrder(this.store).filter((id) => this.characterOk(id));
    const rank = new Map(order.map((id, at) => [id, at] as const));
    const entries = this.store
      .all<Row>('SELECT * FROM web_cocreation_wordings ORDER BY created_at,id')
      .filter((row) => rank.has(row.character_id) && isPoolThemeId(row.theme_id))
      .map(entry);
    return { order, entries };
  }
  forCharacter(characterId: string) {
    return this.store
      .all<Row>('SELECT * FROM web_cocreation_wordings WHERE character_id=? ORDER BY created_at,id', characterId)
      .filter((row) => isPoolThemeId(row.theme_id))
      .map(entry);
  }
  private count(characterId: string, themeId: string) {
    return (
      this.store.get<{ n: number }>(
        'SELECT count(*) n FROM web_cocreation_wordings WHERE character_id=? AND theme_id=?',
        characterId,
        themeId,
      )?.n ?? 0
    );
  }
  private row(id: unknown) {
    ensure(identifierOk(id), 'INVALID_REQUEST');
    const row = this.store.get<Row>('SELECT * FROM web_cocreation_wordings WHERE id=?', id);
    ensure(row, 'NOT_FOUND');
    return row;
  }
  private insert(row: {
    characterId: string;
    themeId: CocreationPoolThemeId;
    text: string;
    enabled: boolean;
    source: 'manual' | 'generated';
    requestId: string | null;
    requestHash: string | null;
  }) {
    const id = this.nextId(),
      now = this.now();
    this.store.run(
      `INSERT INTO web_cocreation_wordings(id,character_id,theme_id,text,enabled,source,request_id,request_hash,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
      id,
      row.characterId,
      row.themeId,
      row.text,
      row.enabled ? 1 : 0,
      row.source,
      row.requestId,
      row.requestHash,
      now,
      now,
    );
    return id;
  }
  /** Add one wording. Idempotent per request id: the same content returns the same entry, other content is IDEMPOTENCY_CONFLICT. */
  add(input: { characterId: unknown; themeId: unknown; text: unknown; enabled: unknown; requestId: unknown }) {
    ensure(
      identifierOk(input.requestId) &&
        isPoolThemeId(input.themeId) &&
        cocreationWordingOk(input.text) &&
        typeof input.enabled === 'boolean',
      'INVALID_REQUEST',
    );
    const themeId = input.themeId as CocreationPoolThemeId,
      text = input.text as string,
      enabled = input.enabled as boolean,
      requestId = input.requestId as string;
    return this.store.transaction(() => {
      ensure(this.characterOk(input.characterId), 'NOT_FOUND');
      const characterId = input.characterId as string,
        hash = sha(['wording', characterId, themeId, text, enabled]);
      const prior = this.store.get<Row>('SELECT * FROM web_cocreation_wordings WHERE request_id=?', requestId);
      if (prior) {
        ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
        return entry(prior);
      }
      ensure(this.count(characterId, themeId) < COCREATION_WORDING_LIMITS.perTheme, 'COCREATION_WORDINGS_FULL');
      return entry(
        this.row(this.insert({ characterId, themeId, text, enabled, source: 'manual', requestId, requestHash: hash })),
      );
    });
  }
  /** Replace the text (setting the same text again changes nothing). */
  edit(id: unknown, text: unknown) {
    ensure(cocreationWordingOk(text), 'INVALID_REQUEST');
    return this.store.transaction(() => {
      const row = this.row(id);
      if (row.text !== text)
        this.store.run('UPDATE web_cocreation_wordings SET text=?,updated_at=? WHERE id=?', text, this.now(), row.id);
      return entry(this.row(row.id));
    });
  }
  setEnabled(id: unknown, enabled: unknown) {
    ensure(typeof enabled === 'boolean', 'INVALID_REQUEST');
    return this.store.transaction(() => {
      const row = this.row(id);
      if ((row.enabled === 1) !== enabled)
        this.store.run(
          'UPDATE web_cocreation_wordings SET enabled=?,updated_at=? WHERE id=?',
          enabled ? 1 : 0,
          this.now(),
          row.id,
        );
      return entry(this.row(row.id));
    });
  }
  /**
   * Switch many wordings on or off in one go. ONLY the online status changes (the text is immutable here too). Idempotent: a
   * wording already in the asked state is `unchanged`, so repeating the request changes nothing and answers the same. An id that is not
   * a wording is `failed` (NOT_FOUND), never skipped quietly: every id asked for lands in exactly one of the three lists. One
   * transaction: a storage error undoes the whole request, so there is no silent half-success.
   */
  setEnabledMany(ids: unknown, enabled: unknown) {
    ensure(typeof enabled === 'boolean' && idListOk(ids), 'INVALID_REQUEST');
    return this.store.transaction(() => {
      const switched: string[] = [],
        unchanged: string[] = [],
        failed: { id: string; code: 'NOT_FOUND' }[] = [];
      const now = this.now();
      for (const id of ids) {
        const row = this.store.get<Row>('SELECT * FROM web_cocreation_wordings WHERE id=?', id);
        if (!row) failed.push({ id, code: 'NOT_FOUND' });
        else if ((row.enabled === 1) === enabled) unchanged.push(id);
        else {
          this.store.run(
            'UPDATE web_cocreation_wordings SET enabled=?,updated_at=? WHERE id=?',
            enabled ? 1 : 0,
            now,
            id,
          );
          switched.push(id);
        }
      }
      return { enabled: enabled as boolean, switched, unchanged, failed };
    });
  }
  /** Delete one wording; deleting what is already gone is the same answer. */
  remove(id: unknown) {
    ensure(identifierOk(id), 'INVALID_REQUEST');
    this.store.run('DELETE FROM web_cocreation_wordings WHERE id=?', id);
    return { id, deleted: true as const };
  }
  /**
   * Delete the named wordings of one character: the ones the administrator saw when they asked, so a wording added meanwhile stays.
   * An id that is already gone, or is another character's, deletes nothing. Returns how many went.
   */
  clear(characterId: unknown, ids: unknown) {
    ensure(identifierOk(characterId) && idListOk(ids), 'INVALID_REQUEST');
    return this.store.transaction(() => {
      const mine = new Set(this.forCharacter(characterId).map((own) => own.id));
      const gone = ids.filter((id) => mine.has(id));
      for (const id of gone) this.store.run('DELETE FROM web_cocreation_wordings WHERE id=?', id);
      return { cleared: gone.length };
    });
  }
  /** Land what an import's preview called ready, all switched on or all off. The caller's request record makes it run once. */
  landImport(ready: ImportPlan['ready'], enabled: boolean) {
    this.store.transaction(() => {
      for (const wording of ready)
        this.insert({ ...wording, enabled, source: 'manual', requestId: null, requestHash: null });
    });
  }
  /** Land generated drafts: switched OFF, skipping what the character already has, within the cap. Returns how many were added. */
  landDrafts(characterId: string, requestId: string, drafts: WordingDrafts) {
    let added = 0;
    for (const themeId of COCREATION_POOL_THEME_IDS) {
      const have = new Set(
        this.store
          .all<{ text: string }>(
            'SELECT text FROM web_cocreation_wordings WHERE character_id=? AND theme_id=?',
            characterId,
            themeId,
          )
          .map((row) => row.text),
      );
      let room = COCREATION_WORDING_LIMITS.perTheme - have.size;
      drafts[themeId].forEach((text, at) => {
        if (room <= 0 || have.has(text)) return;
        this.insert({
          characterId,
          themeId,
          text,
          enabled: false,
          source: 'generated',
          requestId: `${requestId}#${themeId}#${at}`,
          requestHash: sha(['generated', characterId, themeId, text]),
        });
        have.add(text);
        room -= 1;
        added += 1;
      });
    }
    return added;
  }
}

import { randomUUID } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { isByokProvider } from '../../../packages/contracts/text-route.ts';
import { writerDraftMessages, writerGuardMessages, type WriterDraftProviderId } from '../generation/writer-v8.ts';
import type { WriterDraft } from '../generation/writer-v8.ts';
import {
  orderRehearsalColumns,
  REHEARSAL_ITEMS_MAX,
  REHEARSAL_MODEL_IDS,
  REHEARSAL_MODEL_LABELS,
  REHEARSAL_NAME_CHARS,
  REHEARSAL_PHRASE_CHARS,
  REHEARSAL_PHRASES_MAX,
  REHEARSAL_SET_LABELS,
  REHEARSAL_SCRIPTS_MAX,
  REHEARSAL_TURNS_MAX,
  rehearsalTurnsMin,
  REHEARSAL_SETS,
  charLength,
  checkTurns,
  isRehearsalModels,
  parseRehearsalColumn,
  rehearsalTemperatureAllowed,
  type RehearsalSet,
  rehearsalColumnLabel,
  type RehearsalCell,
  type RehearsalEstimate,
  type RehearsalItems,
  type RehearsalLibrary,
  type RehearsalMemeCell,
  type RehearsalMemeRow,
  type RehearsalStyle,
  type RehearsalPhrases,
  type RehearsalRunDetail,
  type RehearsalRunInfo,
  type RehearsalScriptView,
  type RehearsalSource,
  type RehearsalTurn,
} from '../../../packages/contracts/web-rehearsal.ts';
import { REVIEW_MODEL_LABELS, type ReviewModelId } from '../../../packages/contracts/review-model.ts';
import type { CastView } from '../../../packages/contracts/web-cast.ts';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { castForPreview, castPoolForPreview } from '../cast/cast-store.ts';
import { readMemeLibraryState } from '../memes/web-meme-library.ts';
import { MEME_TURNS } from '../../../packages/contracts/web-memes.ts';
import { currentReviewModel } from '../admission/web-review-model.ts';
import { promptMessages } from '../generation/accepted-text-prompt.ts';
import { listPriceMicros } from '../generation/model-list-prices.ts';
import { openingFrom } from '../generation/opening-line.ts';
import { mergeOwnNames, ownNamesFromAliases, ownNamesFromProfile } from '../generation/writer-own-names.ts';
import { todayTeammates, writerTeammates } from '../generation/writer-roster.ts';
import { todayContextAt } from '../generation/today-context.ts';
import { modelUsableHere, rehearsalChoices, rehearsalDraftRef } from '../generation/web-text-routing.ts';
import { contentHash } from './admin-content-hash.ts';
import { identifier, keys, record } from './template-validation.ts';
import { REHEARSAL_STYLE_ITEM } from './web-rehearsal-prompts.ts';
import { characterProfileHash, upgradedProfile, type StoredWebCharacterProfile } from './web-character-catalog.ts';
import { requirePreviewActor } from './web-character-preview.ts';
import { webCharacterDeleted } from './web-character-deleted.ts';
import { cleanPhrases, countReplies, DEFAULT_PHRASES, type AnalysedReply } from './web-rehearsal-analysis.ts';
import { memeCountsOf, rehearsalRequest, type RehearsalFrozen } from './web-rehearsal-request.ts';
import { rehearsalNotErased } from './web-rehearsal-erase.ts';
import { builtinSet, builtinSets, itemSpec, memeItems, memeItemsAllowed, memeTurnPlan } from './web-rehearsal-sets.ts';

export interface RehearsalActor {
  memberId: string;
  sessionId: string;
}
const REQUEST_ID = /^[A-Za-z0-9_.-]{8,64}$/;
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
/** The clock every estimate is computed at, so a total is a function of the inputs alone. */
/** How many cells carry each code (a cell without a reply that has one). Codes only: never a message or an id. */
const errorCodes = (cells: readonly { errorCode: string | null }[]) => {
  const out: Record<string, number> = {};
  for (const cell of cells) if (cell.errorCode) out[cell.errorCode] = (out[cell.errorCode] ?? 0) + 1;
  return out;
};
const ESTIMATE_AT = Date.parse('2026-11-04T04:00:00Z');
const REPLY_CHARS = 60;

export interface RehearsalPlan {
  turns: Array<{ text: string | null; role: 'hint' | 'negative' | null; item: string | null }>;
  scriptName: string;
  sourceKind: 'script' | 'set' | 'memes';
  models: string[];
  withCast: boolean;
  frozen: RehearsalFrozen;
  items: Array<{ key: string; kind: 'meme' | 'story'; label: string; spec: Record<string, unknown> }>;
  castView: CastView | null;
  profileHash: string;
  /** 0 when the run is on the live published version (frozen.liveVersion says which). */
  draftRevision: number;
  estimate: RehearsalEstimate;
  /** The run judges the style of every column's replies. */
  style: boolean;
}

interface UnitRow {
  run_id: string;
  seq: number;
  kind: 'hint' | 'cell' | 'judge';
  model_key: string | null;
  turn: number | null;
  item_key: string | null;
  status: 'queued' | 'generating' | 'done' | 'failed' | 'unconfirmed' | 'skipped';
  error_code: string | null;
  result_json: string | null;
}

export class WebRehearsal {
  private readonly store: BusinessStore;
  private readonly clock: Clock;
  private readonly id: () => string;
  constructor(store: BusinessStore, clock: Clock, nextId: () => string = randomUUID) {
    this.store = store;
    this.clock = clock;
    this.id = nextId;
  }
  private now() {
    const now = this.clock.now();
    ensure(natural(now), 'INVALID_TIME');
    return now;
  }

  // ---- phrase lists, scripts ---------------------------------------------------------------------------------------

  phrases(): RehearsalPhrases {
    const read = (kind: 'customerService' | 'advice') => {
      const row = this.store.get<{ phrases_json: string }>(
        'SELECT phrases_json FROM web_rehearsal_phrases WHERE kind=?',
        kind,
      );
      return row ? (JSON.parse(row.phrases_json) as string[]) : [...DEFAULT_PHRASES[kind]];
    };
    return { customerService: read('customerService'), advice: read('advice') };
  }
  private models(): RehearsalLibrary['models'] {
    const now = this.now();
    // Claude / GPT are listed ONLY while the owner's test key is set, with the models that key lists to choose from.
    return REHEARSAL_MODEL_IDS.filter((id) => !isByokProvider(id) || modelUsableHere(this.store, id, now)).map(
      (id) => ({
        id,
        label: REHEARSAL_MODEL_LABELS[id],
        available: modelUsableHere(this.store, id, now),
        ...(isByokProvider(id) ? { choices: rehearsalChoices(this.store, id) } : {}),
      }),
    );
  }
  private scriptView(row: { id: string; name: string; turns_json: string; updated_at: number }): RehearsalScriptView {
    return { id: row.id, name: row.name, turns: JSON.parse(row.turns_json) as string[], updatedAt: row.updated_at };
  }
  library(): RehearsalLibrary {
    return {
      scripts: this.store
        .all<{ id: string; name: string; turns_json: string; updated_at: number }>(
          'SELECT id,name,turns_json,updated_at FROM web_rehearsal_scripts ORDER BY updated_at DESC,id',
        )
        .map((row) => this.scriptView(row)),
      sets: builtinSets(),
      phrases: this.phrases(),
      defaultPhrases: { customerService: [...DEFAULT_PHRASES.customerService], advice: [...DEFAULT_PHRASES.advice] },
      models: this.models(),
    };
  }
  /** A write that is idempotent per request id: the same id and body answers what it answered; another body is a conflict. */
  private once<T>(requestId: unknown, kind: string, body: unknown, work: (now: number) => T): T {
    ensure(typeof requestId === 'string' && REQUEST_ID.test(requestId), 'INVALID_REQUEST');
    const hash = contentHash([kind, body]);
    return this.store.transaction(() => {
      const prior = this.store.get<{ request_hash: string; result_json: string; kind: string }>(
        'SELECT request_hash,result_json,kind FROM web_rehearsal_requests WHERE request_id=?',
        requestId,
      );
      if (prior) {
        ensure(prior.request_hash === hash && prior.kind === kind, 'IDEMPOTENCY_CONFLICT');
        return JSON.parse(prior.result_json) as T;
      }
      const now = this.now();
      const result = work(now);
      this.store.run(
        'INSERT INTO web_rehearsal_requests(request_id,kind,request_hash,result_json,created_at) VALUES (?,?,?,?,?)',
        requestId,
        kind,
        hash,
        JSON.stringify(result),
        now,
      );
      return result;
    });
  }
  saveScript(actor: RehearsalActor, input: unknown): RehearsalScriptView {
    record(input);
    keys(input, ['requestId', 'id', 'name', 'turns']);
    const { requestId, id, name, turns } = input;
    ensure(
      typeof name === 'string' && name.trim().length > 0 && charLength(name.trim()) <= REHEARSAL_NAME_CHARS,
      'INVALID_REHEARSAL_SCRIPT',
    );
    ensure(checkTurns(turns), 'INVALID_REHEARSAL_SCRIPT');
    ensure(id === null || id === undefined || typeof id === 'string', 'INVALID_REHEARSAL_SCRIPT');
    if (typeof id === 'string') identifier(id);
    const clean = name.trim();
    return this.once(requestId, 'script-save', [id ?? null, clean, turns.map((t) => t.trim())], (now) => {
      const taken = this.store.get<{ id: string }>('SELECT id FROM web_rehearsal_scripts WHERE name=?', clean);
      let scriptId = typeof id === 'string' ? id : null;
      if (scriptId) {
        ensure(this.store.get('SELECT 1 FROM web_rehearsal_scripts WHERE id=?', scriptId), 'NOT_FOUND');
        ensure(!taken || taken.id === scriptId, 'REHEARSAL_NAME_TAKEN');
        this.store.run(
          'UPDATE web_rehearsal_scripts SET name=?,turns_json=?,updated_at=? WHERE id=?',
          clean,
          JSON.stringify(turns.map((t) => t.trim())),
          now,
          scriptId,
        );
      } else {
        ensure(!taken, 'REHEARSAL_NAME_TAKEN');
        ensure(
          this.store.get<{ n: number }>('SELECT count(*) n FROM web_rehearsal_scripts')!.n < REHEARSAL_SCRIPTS_MAX,
          'REHEARSAL_SCRIPTS_FULL',
        );
        scriptId = this.id();
        identifier(scriptId);
        this.store.run(
          'INSERT INTO web_rehearsal_scripts(id,name,turns_json,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)',
          scriptId,
          clean,
          JSON.stringify(turns.map((t) => t.trim())),
          actor.memberId,
          now,
          now,
        );
      }
      this.audit(actor, 'rehearsal-script-saved', scriptId, now);
      return this.scriptView(
        this.store.get<{ id: string; name: string; turns_json: string; updated_at: number }>(
          'SELECT id,name,turns_json,updated_at FROM web_rehearsal_scripts WHERE id=?',
          scriptId,
        )!,
      );
    });
  }
  deleteScript(actor: RehearsalActor, input: unknown) {
    record(input);
    keys(input, ['requestId', 'id']);
    identifier(input.id);
    const id = input.id;
    return this.once(input.requestId, 'script-delete', id, (now) => {
      this.store.run('DELETE FROM web_rehearsal_scripts WHERE id=?', id);
      this.audit(actor, 'rehearsal-script-deleted', id, now);
      return { id };
    });
  }
  savePhrases(actor: RehearsalActor, input: unknown): RehearsalPhrases {
    record(input);
    keys(input, ['requestId', 'customerService', 'advice']);
    const customerService = cleanPhrases(input.customerService, REHEARSAL_PHRASES_MAX, REHEARSAL_PHRASE_CHARS);
    const advice = cleanPhrases(input.advice, REHEARSAL_PHRASES_MAX, REHEARSAL_PHRASE_CHARS);
    ensure(customerService && advice, 'INVALID_REHEARSAL_PHRASES');
    return this.once(input.requestId, 'phrases-save', [customerService, advice], (now) => {
      for (const [kind, list] of [
        ['customerService', customerService],
        ['advice', advice],
      ] as const)
        this.store.run(
          `INSERT INTO web_rehearsal_phrases(kind,phrases_json,updated_by,updated_at) VALUES (?,?,?,?)
          ON CONFLICT(kind) DO UPDATE SET phrases_json=excluded.phrases_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
          kind,
          JSON.stringify(list),
          actor.memberId,
          now,
        );
      this.audit(actor, 'rehearsal-phrases-saved', 'phrases', now);
      return { customerService, advice };
    });
  }
  private audit(actor: RehearsalActor, action: string, target: string, now: number) {
    this.store.run(
      'INSERT INTO web_admin_audit(actor_id,action,target_id,created_at) VALUES (?,?,?,?)',
      actor.memberId,
      action,
      target,
      now,
    );
  }

  // ---- the plan of a run -------------------------------------------------------------------------------------------

  private draft(characterId: string, revision: number, profileHash: string) {
    const draft = this.store.get<{ profile_json: string; content_hash: string }>(
      `SELECT r.* FROM web_character_revisions r JOIN web_character_drafts d ON d.character_id=r.character_id AND d.revision=r.revision
      WHERE r.character_id=? AND r.revision=?`,
      characterId,
      revision,
    );
    ensure(draft?.content_hash === profileHash, 'DRAFT_CONFLICT');
    const stored = JSON.parse(draft.profile_json) as StoredWebCharacterProfile;
    ensure(characterProfileHash(stored) === profileHash, 'DRAFT_CONFLICT');
    return upgradedProfile(stored);
  }
  /** The live published version of the character, when it is the one the catalog serves now and still reads as `version`. */
  private live(characterId: string, version: number) {
    const row = this.store.get<{ profile_json: string; content_hash: string }>(
      `SELECT v.profile_json,v.content_hash FROM web_character_versions v
      JOIN web_character_catalog c ON c.character_id=v.character_id AND c.version=v.version
      WHERE v.character_id=? AND v.version=?`,
      characterId,
      version,
    );
    ensure(row, 'DRAFT_CONFLICT');
    const stored = JSON.parse(row.profile_json) as StoredWebCharacterProfile;
    ensure(characterProfileHash(stored) === row.content_hash, 'DRAFT_CONFLICT');
    return { profile: upgradedProfile(stored), hash: row.content_hash };
  }
  /** The cast view of the CURRENT cast file (the draft), whatever CAST_CONTEXT_ENABLED says for live chat. */
  private castOf(characterId: string) {
    return castForPreview(this.store, characterId, 'draft');
  }
  /**
   * Her own names for this run: the cast DRAFT's aliases (what the owner is testing) merged with the profile settings of the
   * version being rehearsed, the cast winning. Empty when there is no cast file.
   */
  private ownNamesOf(characterId: string, template: { name?: string; authorCanon?: unknown }) {
    let cast: ReturnType<typeof ownNamesFromAliases> = [];
    try {
      const view = this.castOf(characterId)?.view;
      if (view) cast = ownNamesFromAliases(view.self.aliases);
    } catch {
      // no cast file: only the profile settings
    }
    return mergeOwnNames(ownNamesFromProfile(template), cast);
  }
  items(characterId: string): RehearsalItems {
    try {
      const cast = this.castOf(characterId);
      return { available: true, items: cast ? memeItems(cast.view) : [] };
    } catch {
      return { available: false, items: [] };
    }
  }
  private parseSource(value: unknown): RehearsalSource {
    record(value);
    ensure(typeof value.kind === 'string', 'INVALID_REHEARSAL_SOURCE');
    if (value.kind === 'script') {
      keys(value, ['kind', 'scriptId']);
      identifier(value.scriptId);
      return { kind: 'script', scriptId: value.scriptId };
    }
    if (value.kind === 'set') {
      keys(value, ['kind', 'set']);
      ensure((REHEARSAL_SETS as readonly unknown[]).includes(value.set), 'INVALID_REHEARSAL_SOURCE');
      return { kind: 'set', set: value.set as RehearsalSet };
    }
    keys(value, ['kind', 'items']);
    ensure(
      value.kind === 'memes' &&
        Array.isArray(value.items) &&
        value.items.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 100) &&
        new Set(value.items).size === value.items.length,
      'INVALID_REHEARSAL_SOURCE',
    );
    return { kind: 'memes', items: value.items as string[] };
  }

  /** What a run with these inputs would be, or why not. The estimate is a function of the plan alone. */
  plan(characterId: string, input: Record<string, unknown>): RehearsalPlan {
    identifier(characterId);
    // a saved draft (revision + its hash), or - when there is none - the live published version (its number)
    const onLive = input.liveVersion !== undefined;
    ensure(
      onLive
        ? input.draftRevision === undefined &&
            input.profileHash === undefined &&
            Number.isSafeInteger(input.liveVersion) &&
            Number(input.liveVersion) > 0
        : Number.isSafeInteger(input.draftRevision) &&
            Number(input.draftRevision) > 0 &&
            typeof input.profileHash === 'string' &&
            /^[a-f0-9]{64}$/.test(input.profileHash),
      'INVALID_DRAFT_REVISION',
    );
    ensure(isRehearsalModels(input.models), 'INVALID_REHEARSAL_MODELS');
    ensure(typeof input.withCast === 'boolean', 'INVALID_REQUEST');
    // Judging the style of the replies is a choice of the run (one more judge call per column, in the estimate).
    ensure(input.style === undefined || typeof input.style === 'boolean', 'INVALID_REQUEST');
    const style = input.style === true;
    // 自然度新版 is a choice of the run, like style: the live switch is never read. It needs a 新+档案 or 新+档案+梗 column.
    ensure(input.naturalWriter === undefined || typeof input.naturalWriter === 'boolean', 'INVALID_REQUEST');
    const naturalWriter = input.naturalWriter === true;
    const source = this.parseSource(input.source);
    // Column keys, in display order (each model's 旧 then 新). A rehearsal never reads the live 回复写法 switch.
    const models = orderRehearsalColumns(input.models as string[]);
    const now = this.now();
    for (const key of models) {
      const { model, byokModel, temperature } = parseRehearsalColumn(key)!;
      ensure(
        temperature === undefined || rehearsalTemperatureAllowed(model, temperature),
        'REHEARSAL_TEMPERATURE_INVALID',
      );
      ensure(modelUsableHere(this.store, model, now, byokModel), 'REHEARSAL_MODEL_UNAVAILABLE');
    }
    ensure(!webCharacterDeleted(this.store, characterId), 'CHARACTER_DELETED');
    const based = onLive
      ? this.live(characterId, input.liveVersion as number)
      : {
          profile: this.draft(characterId, input.draftRevision as number, input.profileHash as string),
          hash: input.profileHash as string,
        };
    const profile = based.profile;
    const ownNames = this.ownNamesOf(characterId, profile.template);
    const withCast = input.withCast as boolean;
    ensure(source.kind !== 'memes' || withCast, 'REHEARSAL_MEMES_NEED_CAST');
    const cast = withCast ? this.castOf(characterId) : undefined;
    let turns: RehearsalPlan['turns'];
    let scriptName: string;
    let items: RehearsalPlan['items'] = [];
    if (source.kind === 'script') {
      const row = this.store.get<{ name: string; turns_json: string }>(
        'SELECT name,turns_json FROM web_rehearsal_scripts WHERE id=?',
        source.scriptId,
      );
      ensure(row, 'NOT_FOUND');
      scriptName = row.name;
      turns = (JSON.parse(row.turns_json) as string[]).map((text) => ({ text, role: null, item: null }));
    } else if (source.kind === 'set') {
      scriptName = REHEARSAL_SET_LABELS[source.set];
      turns = builtinSet(source.set, ownNames).map((text) => ({ text, role: null, item: null }));
    } else {
      ensure(cast, 'CAST_CHARACTER_NOT_IN_CAST');
      ensure(memeItemsAllowed(source.items.length), 'INVALID_REHEARSAL_SOURCE');
      ensure(source.items.length <= REHEARSAL_ITEMS_MAX, 'INVALID_REHEARSAL_SOURCE');
      const known = memeItems(cast.view);
      for (const key of source.items) {
        const found = known.find((item) => item.key === key);
        const spec = itemSpec(cast.view, key);
        ensure(found && spec, 'INVALID_REHEARSAL_SOURCE');
        items.push({ key, kind: found.kind, label: found.label, spec });
      }
      scriptName = '梗与故事';
      turns = memeTurnPlan(source.items).map((slot) => ({ text: null, role: slot.role, item: slot.item }));
      // Turns of one item keep their order: hint 1, look-alike, hint 2 (the plan is the slot order; texts come with the hints).
    }
    ensure(
      turns.length >= rehearsalTurnsMin(source.kind === 'set' ? source.set : undefined) &&
        turns.length <= REHEARSAL_TURNS_MAX,
      'INVALID_REHEARSAL_SCRIPT',
    );
    // The conversation starts from the first welcome line; 开场 starts from the first one that has a 情境 note (else the first).
    const lines = profile.presentation.welcomes;
    const line =
      (source.kind === 'set' && source.set === 'opening' ? lines.find((l) => l.context) : undefined) ?? lines[0];
    const opening = openingFrom(line?.text, line?.context);
    const memesColumn = models.some((key) => parseRehearsalColumn(key)?.memes === true);
    ensure(
      !naturalWriter || models.some((key) => parseRehearsalColumn(key)?.profile === true),
      'REHEARSAL_NATURAL_NEEDS_PROFILE',
    );
    const hasV8 = models.some((key) => parseRehearsalColumn(key)?.writer === 'v8');
    const teammates = hasV8 ? writerTeammates(this.store, characterId) : [];
    // By the character's own calendar at the start of the run; every turn of the run reads the same (absent on an ordinary day).
    const todayContext = hasV8
      ? todayContextAt(now, profile.template.schedule.timeZone, profile.template.birthDate, todayTeammates(teammates))
      : undefined;
    const frozen: RehearsalFrozen = {
      template: profile.template,
      ...(opening ? { opening } : {}),
      ...(hasV8 ? { roster: teammates.map(({ card }) => card) } : {}),
      ...(todayContext ? { todayContext } : {}),
      ...(models.some((key) => parseRehearsalColumn(key)?.writer === 'v8') && ownNames.length ? { ownNames } : {}),
      ...(cast ? { cast } : {}),
      // What a 新+档案+梗 column needs of the dictionary and the cast, frozen with the run.
      // The effective library at the start of the run (the keys off, the owner's own entries, his edited meanings).
      ...(memesColumn
        ? (({ off, own, meanings }) => ({ memeOff: off, memeOwn: own, memeMeanings: meanings }))(
            readMemeLibraryState(this.store),
          )
        : {}),
      // The cast items any turn may select: a 新+档案+梗 column and, with 自然度新版, a 新+档案 column select from them.
      ...((memesColumn || naturalWriter) && cast
        ? {
            castPool: castPoolForPreview(this.store, characterId, [
              ...turns.map((_, at) =>
                turns
                  .slice(Math.max(0, at - MEME_TURNS + 1), at + 1)
                  .map((turn) => turn.text ?? '')
                  .reverse(),
              ),
              // A 梗与故事 run writes its turns later: its own items are always in the pool.
              ...(items.length ? [items.map((item) => item.label)] : []),
            ]),
          }
        : {}),
      ...(naturalWriter ? { naturalWriter: true as const } : {}),
      baseAt: now,
      ...(onLive ? { liveVersion: input.liveVersion as number } : {}),
    };
    return {
      turns,
      scriptName,
      sourceKind: source.kind,
      models,
      withCast,
      frozen,
      items,
      castView: cast?.view ?? null,
      profileHash: based.hash,
      draftRevision: onLive ? 0 : (input.draftRevision as number),
      estimate: this.estimateOf(frozen, turns, models, items.length, style),
      style,
    };
  }

  /**
   * About what the run costs, in micro-USD at LIST price: tokens estimated from the size of the prompt the first turn would send
   * (the character, the cast view, the history growing by what the lines and replies add) and typical output. A guide, not a promise;
   * what every call HOLDS is decided at its own reservation, from the real request.
   */
  private estimateOf(
    frozen: RehearsalFrozen,
    turns: RehearsalPlan['turns'],
    models: string[],
    itemCount: number,
    judgeStyle: boolean,
  ): RehearsalEstimate {
    const reviewer = currentReviewModel(this.store);
    const fixed = { ...frozen, baseAt: ESTIMATE_AT };
    const players = turns.map((t) => t.text ?? '你知道那件事吧');
    const first = rehearsalRequest(fixed, 'estimate', 'estimate', 1, players, []);
    const baseBytes = Buffer.byteLength(JSON.stringify(promptMessages(first)), 'utf8');
    // A 新 column sends the v8 prompt (much shorter) and its second pass is the guard (a bigger prompt, a short answer).
    const v8First = rehearsalRequest(fixed, 'estimate', 'deepseek-v8', 1, players, []);
    // A 新+档案 column's draft prompt is the same plus the card and the picked examples (the first turn's pick).
    const v8ProfileFirst = models.some((key) => parseRehearsalColumn(key)?.profile)
      ? rehearsalRequest(fixed, 'estimate', 'deepseek-v8p', 1, players, [])
      : v8First;
    // A 新+档案+梗 column adds the first turn's matched meanings and its selected cast context.
    const v8MemesFirst = models.some((key) => parseRehearsalColumn(key)?.memes)
      ? rehearsalRequest(fixed, 'estimate', 'deepseek-v8m', 1, players, [])
      : v8ProfileFirst;
    // The draft prompt carries the addendum of the model that writes it, so its size is per provider.
    const v8Draft = (provider: WriterDraftProviderId, profile = false, memes = false) =>
      Buffer.byteLength(
        JSON.stringify(writerDraftMessages(memes ? v8MemesFirst : profile ? v8ProfileFirst : v8First, provider)),
        'utf8',
      );
    const v8Guard = Buffer.byteLength(
      JSON.stringify(
        writerGuardMessages(v8First, {
          mode: 'casual',
          bubbles: [],
          endsSession: false,
          markups: [],
          plan: null,
        } as WriterDraft),
      ),
      'utf8',
    );
    let total = 0;
    for (const key of models) {
      const column = parseRehearsalColumn(key)!;
      const ref = rehearsalDraftRef(this.store, column);
      // xAI and Gemini think before they answer: billed as output.
      const thinking = column.model === 'deepseek' ? 0 : 1200;
      for (let t = 1; t <= turns.length; t++) {
        const growth = (t - 1) * (REPLY_CHARS * 3 + 2 * 260);
        if (column.writer === 'v8') {
          total += listPriceMicros(ref.provider, ref.model, {
            inputTokens: Math.ceil((v8Draft(ref.provider, column.profile, column.memes) + growth) / 2),
            // The hidden plan (read + aim) is about 80 more output tokens.
            outputTokens: 200 + thinking,
          });
          total += listPriceMicros('deepseek', reviewer, {
            inputTokens: Math.ceil((v8Guard + growth) / 2) + 150,
            outputTokens: 260,
          });
        } else {
          const inTokens = Math.ceil((baseBytes + growth) / 2);
          total += listPriceMicros(ref.provider, ref.model, { inputTokens: inTokens, outputTokens: 250 + thinking });
          total += listPriceMicros('deepseek', reviewer, { inputTokens: inTokens + 300, outputTokens: 600 });
        }
      }
    }
    // Judge calls, on the house reviewer: one hint writer per item, one verdict per model and item.
    const hint = listPriceMicros('deepseek', reviewer, { inputTokens: 700, outputTokens: 200 });
    const verdict = listPriceMicros('deepseek', reviewer, { inputTokens: 1200 + REPLY_CHARS * 6, outputTokens: 120 });
    // One style call per column when the run judges style; it reads every reply of the column.
    const styleCalls = judgeStyle ? models.length : 0;
    const style = listPriceMicros('deepseek', reviewer, {
      inputTokens: 700 + turns.length * (REPLY_CHARS + 40) * 2,
      outputTokens: 40 + turns.length * 12,
    });
    const judgeCalls = itemCount * (1 + models.length) + styleCalls;
    total += itemCount * hint + itemCount * models.length * verdict + styleCalls * style;
    const replyCalls = models.length * turns.length * 2;
    return { models, turns: turns.length, replyCalls, judgeCalls, calls: replyCalls + judgeCalls, totalMicros: total };
  }
  estimate(characterId: string, input: unknown): RehearsalEstimate {
    record(input);
    keys(input, [
      'draftRevision',
      'profileHash',
      'liveVersion',
      'source',
      'models',
      'withCast',
      'style',
      'naturalWriter',
    ]);
    return this.plan(characterId, input).estimate;
  }

  // ---- start, read ---------------------------------------------------------------------------------------------------

  start(actor: RehearsalActor, characterId: string, input: unknown) {
    record(input);
    keys(input, [
      'requestId',
      'draftRevision',
      'profileHash',
      'liveVersion',
      'source',
      'models',
      'withCast',
      'style',
      'naturalWriter',
      'acknowledgeMicros',
    ]);
    ensure(typeof input.requestId === 'string' && REQUEST_ID.test(input.requestId), 'INVALID_REQUEST');
    ensure(natural(input.acknowledgeMicros), 'INVALID_REQUEST');
    const requestId = input.requestId;
    const hash = contentHash([actor.memberId, characterId, 'rehearsal', input]);
    return this.store.transaction(() => {
      const now = this.now();
      requirePreviewActor(this.store, now, actor, characterId);
      const prior = this.store.get<{ id: string; request_hash: string }>(
        'SELECT id,request_hash FROM web_rehearsal_runs WHERE request_id=?',
        requestId,
      );
      if (prior) {
        ensure(prior.request_hash === hash, 'IDEMPOTENCY_CONFLICT');
        return { runId: prior.id, replayed: true };
      }
      const plan = this.plan(characterId, input);
      ensure(plan.estimate.totalMicros === input.acknowledgeMicros, 'REHEARSAL_ESTIMATE_CHANGED');
      ensure(
        !this.store.get("SELECT 1 FROM web_rehearsal_units WHERE status IN ('queued','generating') LIMIT 1"),
        'REHEARSAL_RUN_ACTIVE',
      );
      const runId = this.id();
      identifier(runId);
      const reviewer = currentReviewModel(this.store);
      const frozenJson = JSON.stringify(plan.frozen);
      this.store.run(
        `INSERT INTO web_rehearsal_runs(id,request_id,request_hash,character_id,draft_revision,profile_hash,script_name,source_kind,
        models_json,with_cast,frozen_json,frozen_digest,reviewer,estimated_micros,member_id,session_id,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        runId,
        requestId,
        hash,
        characterId,
        plan.draftRevision,
        plan.profileHash,
        plan.scriptName,
        plan.sourceKind,
        JSON.stringify(plan.models),
        plan.withCast ? 1 : 0,
        frozenJson,
        contentHash(plan.frozen),
        reviewer,
        plan.estimate.totalMicros,
        actor.memberId,
        actor.sessionId,
        now,
      );
      plan.turns.forEach((turn, index) =>
        this.store.run(
          'INSERT INTO web_rehearsal_turns(run_id,turn,text,role,item_key) VALUES (?,?,?,?,?)',
          runId,
          index + 1,
          turn.text,
          turn.role,
          turn.item,
        ),
      );
      for (const item of plan.items)
        this.store.run(
          'INSERT INTO web_rehearsal_items(run_id,item_key,kind,label,spec_json,state) VALUES (?,?,?,?,?,?)',
          runId,
          item.key,
          item.kind,
          item.label,
          JSON.stringify(item.spec),
          'pending',
        );
      let seq = 0;
      const unit = (
        kind: 'hint' | 'cell' | 'judge',
        model: string | null,
        turn: number | null,
        item: string | null,
      ) => {
        seq++;
        this.store.run(
          `INSERT INTO web_rehearsal_units(run_id,seq,kind,model_key,turn,item_key,status,deadline_at,retry_at)
          VALUES (?,?,?,?,?,?,'queued',?,?)`,
          runId,
          seq,
          kind,
          model,
          turn,
          item,
          now + 1_800_000 + seq * 90_000,
          now,
        );
      };
      for (const item of plan.items) unit('hint', null, null, item.key);
      for (let t = 1; t <= plan.turns.length; t++) for (const model of plan.models) unit('cell', model, t, null);
      for (const model of plan.models) for (const item of plan.items) unit('judge', model, null, item.key);
      // A run that asked for it also has each column's replies judged for style (the units are the record of that).
      if (plan.style) for (const model of plan.models) unit('judge', model, null, REHEARSAL_STYLE_ITEM);
      this.audit(actor, 'rehearsal-queued', runId, now);
      return { runId, replayed: false };
    });
  }

  list(characterId: string): RehearsalRunInfo[] {
    identifier(characterId);
    return this.store
      .all<{ id: string }>(
        `SELECT id FROM web_rehearsal_runs r WHERE character_id=?${rehearsalNotErased(this.store)} ORDER BY created_at DESC,id DESC LIMIT 20`,
        characterId,
      )
      .map((row) => this.info(row.id)!);
  }
  private info(runId: string): RehearsalRunInfo | null {
    const run = this.store.get<{
      id: string;
      created_at: number;
      script_name: string;
      models_json: string;
      with_cast: number;
      estimated_micros: number;
      frozen_json: string;
    }>('SELECT * FROM web_rehearsal_runs WHERE id=?', runId);
    if (!run) return null;
    const turns = this.store.get<{ n: number }>('SELECT count(*) n FROM web_rehearsal_turns WHERE run_id=?', runId)!.n;
    const open = this.store.get(
      "SELECT 1 FROM web_rehearsal_units WHERE run_id=? AND status IN ('queued','generating')",
      runId,
    );
    const done = this.store.get("SELECT 1 FROM web_rehearsal_units WHERE run_id=? AND status='done'", runId);
    const charged = this.store.get<{ n: number | null }>(
      "SELECT sum(charged_micros) n FROM web_rehearsal_calls WHERE run_id=? AND state='known'",
      runId,
    )!.n;
    const frozen = JSON.parse(run.frozen_json) as Pick<RehearsalFrozen, 'liveVersion' | 'naturalWriter'>;
    return {
      runId,
      createdAt: run.created_at,
      scriptName: run.script_name,
      models: JSON.parse(run.models_json) as string[],
      turns,
      withCast: run.with_cast === 1,
      status: open ? 'running' : done ? 'done' : 'failed',
      estimatedMicros: run.estimated_micros,
      chargedMicros: charged ?? 0,
      liveVersion: frozen.liveVersion ?? null,
      naturalWriter: frozen.naturalWriter === true,
    };
  }

  /** The dictionary's matches in a run, by code from its turns and what it froze (the same on every read). */
  private memeCounts(runId: string, players: readonly string[]) {
    const frozen = JSON.parse(
      this.store.get<{ frozen_json: string }>('SELECT frozen_json FROM web_rehearsal_runs WHERE id=?', runId)!
        .frozen_json,
    ) as RehearsalFrozen;
    return memeCountsOf(frozen, players);
  }

  /** The whole run, computed from what is stored. `characterId` must be the run's: another character's run is not found. */
  detail(characterId: string, runId: unknown): RehearsalRunDetail {
    identifier(characterId);
    identifier(runId);
    const run = this.store.get<{ character_id: string; reviewer: string }>(
      `SELECT character_id,reviewer FROM web_rehearsal_runs r WHERE id=?${rehearsalNotErased(this.store)}`,
      runId,
    );
    ensure(run && run.character_id === characterId, 'NOT_FOUND');
    const info = this.info(runId)!;
    const turnRows = this.store.all<{
      turn: number;
      text: string | null;
      role: 'hint' | 'negative' | null;
      item_key: string | null;
    }>('SELECT turn,text,role,item_key FROM web_rehearsal_turns WHERE run_id=? ORDER BY turn', runId);
    const units = this.store.all<UnitRow>('SELECT * FROM web_rehearsal_units WHERE run_id=? ORDER BY seq', runId);
    const items = this.store.all<{ item_key: string; kind: 'meme' | 'story'; label: string; state: string }>(
      'SELECT item_key,kind,label,state FROM web_rehearsal_items WHERE run_id=? ORDER BY rowid',
      runId,
    );
    const lists = this.phrases();
    const turns: RehearsalTurn[] = turnRows.map((row) => ({
      text: row.text ?? '',
      role: row.role,
      item: row.item_key ? (items.find((i) => i.item_key === row.item_key)?.label ?? null) : null,
    }));
    const cellState = (status: UnitRow['status']): RehearsalCell['state'] =>
      status === 'queued' ? 'pending' : status === 'generating' ? 'running' : status;
    const columns = info.models.map((key) => {
      const column = parseRehearsalColumn(key)!;
      const cells: RehearsalCell[] = turnRows.map((turn) => {
        const unit = units.find((u) => u.kind === 'cell' && u.model_key === key && u.turn === turn.turn);
        const result = unit?.result_json
          ? (JSON.parse(unit.result_json) as {
              bubbles: string[];
              answered: boolean | null;
              plan?: { read: string; aim: string; aims: string[] } | null;
            })
          : null;
        return {
          state: unit ? cellState(unit.status) : 'pending',
          errorCode: unit?.error_code ?? null,
          bubbles: unit?.status === 'done' && result ? result.bubbles : null,
          answered: unit?.status === 'done' && result ? result.answered : null,
          plan: unit?.status === 'done' && result?.plan ? result.plan : null,
        };
      });
      const analysed: AnalysedReply[] = [];
      cells.forEach((cell, index) => {
        if (cell.state === 'done' && cell.bubbles) {
          analysed.push({
            player: turnRows[index]!.text ?? '',
            bubbles: cell.bubbles,
            answered: column.writer === 'v8' ? null : cell.answered === true,
            ...(cell.plan ? { aims: cell.plan.aims } : {}),
          });
        }
      });
      // The column's style verdict (one flag per reply, in the order of the replies counted above).
      const styleUnit = units.find(
        (u) => u.kind === 'judge' && u.model_key === key && u.item_key === REHEARSAL_STYLE_ITEM,
      );
      const flags =
        styleUnit?.status === 'done' && styleUnit.result_json
          ? (JSON.parse(styleUnit.result_json) as { own: boolean[]; topic: boolean[]; emotion: boolean[] })
          : null;
      const tally = (list: boolean[] | undefined) => (list ? list.filter(Boolean).length : null);
      const style: RehearsalStyle = {
        state: !styleUnit
          ? 'none'
          : flags
            ? 'judged'
            : styleUnit.status === 'unconfirmed' || styleUnit.status === 'failed' || styleUnit.status === 'skipped'
              ? styleUnit.status
              : 'pending',
        sharedOwn: tally(flags?.own),
        startedTopic: tally(flags?.topic),
        showedEmotion: tally(flags?.emotion),
      };
      return {
        key,
        model: column.model,
        writer: column.writer,
        // 旧 / 新 is named only when the run compares writers; a run of 旧 columns reads as it always did.
        label: info.models.some((k) => parseRehearsalColumn(k)?.writer === 'v8')
          ? rehearsalColumnLabel(key)
          : REHEARSAL_MODEL_LABELS[column.model],
        cells,
        counts: countReplies(analysed, lists, {
          unconfirmed: cells.filter((c) => c.state === 'unconfirmed').length,
          failed: cells.filter((c) => c.state === 'failed').length,
          codes: errorCodes(cells),
        }),
        style,
        netMemes: column.memes
          ? this.memeCounts(
              runId,
              turnRows.map((t) => t.text ?? ''),
            )
          : null,
      };
    });
    let memes: RehearsalMemeRow[] | null = null;
    if (items.length > 0)
      memes = items.map((item) => {
        const texts = turnRows.filter((t) => t.item_key === item.item_key);
        const hintTexts = texts.filter((t) => t.role === 'hint').map((t) => t.text ?? '');
        const negative = texts.find((t) => t.role === 'negative')?.text ?? null;
        const models: Record<string, RehearsalMemeCell> = {};
        for (const model of info.models) {
          const unit = units.find((u) => u.kind === 'judge' && u.model_key === model && u.item_key === item.item_key);
          const empty: RehearsalMemeCell = { hints: [null, null], falseTrigger: null, ownSide: null, state: 'pending' };
          if (!unit) {
            models[model] = empty;
            continue;
          }
          if (unit.status === 'done' && unit.result_json) {
            const verdict = JSON.parse(unit.result_json) as {
              hints: [boolean, boolean];
              negative: boolean;
              ownSide: boolean | null;
            };
            models[model] = {
              hints: verdict.hints,
              falseTrigger: verdict.negative,
              ownSide: verdict.ownSide,
              state: 'judged',
            };
          } else
            models[model] = {
              ...empty,
              state:
                unit.status === 'unconfirmed'
                  ? 'unconfirmed'
                  : unit.status === 'failed'
                    ? 'failed'
                    : unit.status === 'skipped'
                      ? 'skipped'
                      : 'pending',
            };
        }
        return {
          label: item.label,
          kind: item.kind,
          played: item.state !== 'dropped',
          hints: [hintTexts[0] ?? null, hintTexts[1] ?? null],
          lookAlike: negative,
          models,
        };
      });
    return {
      run: info,
      reviewer: REVIEW_MODEL_LABELS[run.reviewer as ReviewModelId] ?? run.reviewer,
      turns,
      columns,
      memes,
    };
  }
}

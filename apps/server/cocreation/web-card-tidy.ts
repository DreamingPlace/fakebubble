import { randomUUID } from 'node:crypto';
import type { CharacterTemplate, Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { localTime } from '../../../packages/domain/schedule.ts';
import { WebPaidCall, type PaidCallSpec, type PaidRow, type PaidVerdict } from '../budget/web-paid-call.ts';
import { budgetHash } from '../budget/web-provider-budget-contract.ts';
import { contentHash } from '../characters/admin-content-hash.ts';
import { validatedTemplate } from '../characters/template-validation.ts';
import type { ClipDirectionBudget, ClipDirectionModel } from '../characters/web-clip-direction.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import {
  cardCanon,
  cardPlaces,
  parseCardAnswer,
  reviewCard,
  type CardCheck,
  type CardReview,
} from './web-card-tidy-fields.ts';
import { CARD_TIDY_OUTPUT_TOKENS, CARD_TIDY_PROMPT, CARD_TIDY_USER_MAX } from './web-card-tidy-prompt.ts';

/**
 * AI 整理入卡: ONE budgeted call on the draft text model that sorts the ticked notes about one character into proposed changes of its
 * profile, plus the list of what was left out or shortened and why. The proposals go on the character's 整理台 (`land`): nothing is
 * written to the draft, no note is marked and nobody is paid. Money exactly as for 整理 and every other provider call: the price must be
 * in force, the local hold and the shared-budget reservation are made BEFORE the provider is called; an UNKNOWN call is never sent again
 * and its hold is never released; a known bill is settled once. Idempotent per request id.
 */
/** `at` is when the player sent it: a note says 昨天 about the day before that. */
export type CardNote = { id: string; ordinal: number; at: number; question: string } & (
  | { text: string }
  | { player: string; replies: string[] }
);
export type CardTidyInput = {
  characterId: string;
  requestId: string;
  name: string;
  /** The draft revision the proposals are for; null when the character has no draft and the live profile was read. */
  revision: number | null;
  template: CharacterTemplate;
  notes: CardNote[];
  /** The draft save's own refusal of a lasting line of 近期动态 that reads like another character's. */
  requireOwnLasting: CardCheck['requireOwnLasting'];
  /** Keeps the proposals, in the transaction that records the bill: they are stored once, and never without it. */
  land: (result: CardTidyResult) => void;
};
/** The review, with each note named by its number in `notes` (1 is the first). */
export type CardTidyResult = CardReview & {
  revision: number | null;
  notes: { id: string; ordinal: number }[];
};
type Actor = { memberId: string; sessionId: string };
interface Row extends PaidRow {
  result_json: string | null;
}
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

/** The exact model-facing user message. It carries no submission id and nothing about who wrote a note. */
export function cardTidyUserMessage(input: Pick<CardTidyInput, 'name' | 'template' | 'notes'>, now: number): string {
  const day = (at: number) => localTime(at, input.template.schedule.timeZone).date;
  return JSON.stringify({
    character: input.name,
    today: day(now),
    fields: cardPlaces(input.template),
    canon: cardCanon(input.template),
    notes: input.notes.map(({ id: _id, ordinal: _ordinal, at, ...note }, index) => ({
      n: index + 1,
      date: day(at),
      ...note,
    })),
  });
}
const noteText = (note: CardNote) => ('text' in note ? note.text : [note.player, ...note.replies].join('\n'));

/** The ledger's paid-call spec: 系统状态's list of unknown calls reads the same. */
export const CARD_TIDY_CALLS: PaidCallSpec<'deepseek'> = {
  source: 'card',
  table: 'web_card_tidy_calls',
  provider: 'deepseek',
  codes: {
    unknown: 'CARD_TIDY_UNKNOWN',
    invalid: 'CARD_TIDY_INVALID',
    billUnconfirmed: 'CARD_TIDY_BILL_UNCONFIRMED',
    providerFailed: 'CARD_TIDY_PROVIDER_FAILED',
    restarted: 'CARD_TIDY_RESTARTED',
    inProgress: 'CARD_TIDY_BUSY',
    busy: 'CARD_TIDY_BUSY',
  },
  logEvent: 'card_tidy_unknown',
  optional: true,
};
export class WebCardTidy {
  private readonly store: BusinessStore;
  private readonly clock: Clock;
  private readonly model: ClipDirectionModel;
  private readonly paid: WebPaidCall<'deepseek'>;
  private readonly nextId: () => string;
  constructor(
    store: BusinessStore,
    clock: Clock,
    model: ClipDirectionModel,
    budget: ClipDirectionBudget,
    nextId: () => string = randomUUID,
  ) {
    this.store = store;
    this.clock = clock;
    this.model = model;
    this.paid = new WebPaidCall(store, clock, budget, CARD_TIDY_CALLS);
    this.nextId = nextId;
  }
  installed() {
    return this.paid.installed();
  }
  private now() {
    const now = this.clock.now();
    ensure(natural(now), 'INVALID_TIME');
    return now;
  }
  private price() {
    const now = this.now();
    return this.store.get<{ id: string; upper_micros_per_unit: number }>(
      `SELECT id,upper_micros_per_unit FROM web_provider_prices
      WHERE provider='deepseek' AND phase='draft' AND model=? AND currency='USD' AND unit='token' AND valid_from<=? AND valid_until>?
      ORDER BY version DESC LIMIT 1`,
      this.model.model,
      now,
      now,
    );
  }
  private row(requestId: string) {
    return this.store.get<Row>('SELECT * FROM web_card_tidy_calls WHERE request_id=?', requestId);
  }
  /** Sort the notes into proposals. A replay of the same request id never sends again. */
  async tidy(authorize: () => Actor, input: CardTidyInput): Promise<CardTidyResult> {
    const actor = authorize();
    const notes = input.notes.map(({ id, ordinal }) => ({ id, ordinal }));
    // The request is who asked about which notes: the draft moves on once a proposal is saved, so it is not hashed here.
    const requestHash = contentHash([actor.memberId, input.characterId, notes]);
    const prior = this.row(input.requestId);
    if (prior) return this.replay(prior, requestHash);
    // A profile a save would refuse as it stands cannot take a change: said before anything is paid for.
    const template = validatedTemplate(input.template);
    const now = this.now();
    const user = cardTidyUserMessage({ ...input, template }, now);
    ensure(user.length <= CARD_TIDY_USER_MAX, 'CARD_TIDY_TOO_LARGE');
    const price = this.price();
    if (!price) throw new DomainError('WEB_PROVIDER_PRICE_REQUIRED');
    // Most tokens the request can use: every input byte is at least one token, plus the output bound.
    const max = Buffer.byteLength(CARD_TIDY_PROMPT, 'utf8') + Buffer.byteLength(user, 'utf8') + CARD_TIDY_OUTPUT_TOKENS,
      held = max * price.upper_micros_per_unit;
    ensure(natural(held) && held > 0, 'CARD_TIDY_INVALID');
    const instance = this.store.get<{ instance_id: string }>('SELECT instance_id FROM web_instance WHERE singleton=1');
    ensure(instance, 'WEB_LOCAL_INSTANCE_MISMATCH');
    const id = this.nextId(),
      budgetId = JSON.stringify([instance.instance_id, 'card-tidy', id]),
      fingerprint = budgetHash([
        actor.memberId,
        input.characterId,
        input.requestId,
        requestHash,
        contentHash(user),
        this.model.model,
        price.id,
        max,
        held,
      ]),
      sources = JSON.stringify([...new Set(notes.map((note) => note.id))]);
    const check = {
      today: localTime(now, template.schedule.timeZone).date,
      requireOwnLasting: input.requireOwnLasting,
    };
    this.paid.assertCapacity();
    // 1. The local hold and the intent row are one transaction.
    this.paid.hold(
      held,
      () => {
        const current = authorize();
        ensure(this.row(input.requestId) === undefined, 'CARD_TIDY_INVALID');
        return current;
      },
      (current) =>
        this.store.run(
          `INSERT INTO web_card_tidy_calls(id,request_id,request_hash,character_id,sources_json,model,price_id,max_units,held_micros,
          budget_id,fingerprint,state,member_id,session_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'intent',?,?,?)`,
          id,
          input.requestId,
          requestHash,
          input.characterId,
          sources,
          this.model.model,
          price.id,
          max,
          held,
          budgetId,
          fingerprint,
          current.memberId,
          current.sessionId,
          this.now(),
        ),
    );
    const { landed } = await this.paid.execute({
      id,
      budgetId,
      fingerprint,
      held,
      maxUnits: max,
      authorize,
      send: (gate) =>
        this.model.completePlain(
          { system: CARD_TIDY_PROMPT, user, maxTokens: CARD_TIDY_OUTPUT_TOKENS },
          new AbortController().signal,
          gate,
        ),
      bill: (answer) => ({
        wire: answer.model === this.model.model,
        units: answer.inputTokens + answer.outputTokens,
        receipt: answer.receipt,
      }),
      // The bill is recorded whatever the text turns out to be.
      judge: (answer): PaidVerdict<CardTidyResult | null> => {
        const parsed = parseCardAnswer(answer.text, notes.length);
        // A note that was purged while the call ran takes its text with it: nothing made from it is kept or shown.
        const purged = this.store.get(
          'SELECT 1 FROM json_each(?) WHERE value NOT IN (SELECT id FROM web_cocreation_submissions) LIMIT 1',
          sources,
        );
        const review = () => {
          try {
            return parsed && !purged ? reviewCard(template, parsed, input.notes.map(noteText), check) : null;
          } catch {
            // The call has been paid for: a review that fails shows nothing, and never keeps the bill from being recorded.
            return null;
          }
        };
        const reviewed = review();
        const result = reviewed && { revision: input.revision, notes, ...reviewed };
        return {
          code: result ? null : purged ? 'NOT_FOUND' : 'CARD_TIDY_INVALID',
          land: () => {
            if (result) input.land(result);
            return result;
          },
          columns: () => ({ result_json: result ? JSON.stringify(result) : null }),
        };
      },
    });
    if (!landed) throw new DomainError('CARD_TIDY_INVALID');
    return landed;
  }
  private replay(prior: Row, requestHash: string): CardTidyResult {
    return this.paid.replay(prior, requestHash, (row) => {
      ensure(row.outcome === 'succeeded', row.error_code ?? 'CARD_TIDY_INVALID');
      // The text went with a purged note.
      ensure(row.result_json, 'NOT_FOUND');
      return JSON.parse(row.result_json) as CardTidyResult;
    });
  }
  /** A call still in flight or a known bill not yet settled: the owner's timer keeps coming back for it. */
  pending() {
    return this.paid.pending();
  }
  /** After a restart: a call that may have been sent becomes unknown (never resent, hold kept); a known bill is settled. */
  recoverBills() {
    return this.paid.recoverBills();
  }
}

import { randomUUID } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { stripDirectionMarkup } from '../../../workers/audio/fish.ts';
import { WebPaidCall, type PaidCallBudget, type PaidCallSpec, type PaidRow } from '../budget/web-paid-call.ts';
import { budgetHash } from '../budget/web-provider-budget-contract.ts';
import { CLIP_DIRECTION_PROMPT } from './clip-direction-prompt.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { contentHash } from './admin-content-hash.ts';
import { webCharacterDeleted } from './web-character-deleted.ts';
import { identifier } from './template-validation.ts';

/**
 * 按反馈重录, the text half. The draft text model rewrites ONE line with direction markup placed inside the
 * sentence, following the person's feedback. Money exactly as for every other call: the price must be in force, the local hold and
 * the shared-budget reservation are made BEFORE the provider is called, an UNKNOWN call is never sent again and keeps its hold,
 * a known bill is settled once. The hard rule is checked after the bill is recorded: removing the markup must give back the
 * line's exact text, else the answer is refused (CLIP_MARKUP_MISMATCH) and nothing is stored but the ledger row.
 */
export const CLIP_FEEDBACK_MAX = 200;
const OUTPUT_TOKENS = 700;

export type ClipDirectionBudget = PaidCallBudget<'deepseek'>;
export interface ClipDirectionModel {
  readonly model: string;
  completePlain(
    input: { system: string; user: string; maxTokens: number },
    signal: AbortSignal,
    /** The send gate: called at the last moment before the request leaves (the generation Worker calls it back). */
    authorize?: () => void | Promise<void>,
  ): Promise<{ text: string; inputTokens: number; outputTokens: number; model: string; receipt: unknown }>;
}
type Actor = { memberId: string; sessionId: string };
interface Row extends PaidRow {
  markup: string | null;
}
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

/** The exact text of one model-facing request, so the estimate and the call agree. */
const userMessage = (text: string, feedback: string) => JSON.stringify({ line: text, feedback });

/** The ledger's paid-call spec: 系统状态's list of unknown calls reads the same. */
export const CLIP_DIRECTION_CALLS: PaidCallSpec<'deepseek'> = {
  source: 'clip',
  table: 'web_clip_direction_calls',
  provider: 'deepseek',
  codes: {
    unknown: 'CLIP_DIRECTION_UNKNOWN',
    invalid: 'SPEECH_REQUEST_INVALID',
    billUnconfirmed: 'SPEECH_BILL_UNCONFIRMED',
    providerFailed: 'SPEECH_PROVIDER_FAILED',
    restarted: 'SPEECH_RESTARTED',
    inProgress: 'SPEECH_IN_PROGRESS',
    busy: 'SPEECH_BUSY',
  },
  logEvent: 'clip_direction_unknown',
};
export class WebClipDirection {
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
    this.paid = new WebPaidCall(store, clock, budget, CLIP_DIRECTION_CALLS);
    this.nextId = nextId;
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
  /** Most tokens the request can use: every input byte is at least one token, plus the output bound. */
  private bound(text: string, feedback: string) {
    const bytes =
      Buffer.byteLength(CLIP_DIRECTION_PROMPT, 'utf8') + Buffer.byteLength(userMessage(text, feedback), 'utf8');
    return bytes + OUTPUT_TOKENS;
  }
  private valid(text: string, feedback: unknown): asserts feedback is string {
    ensure(
      typeof feedback === 'string' &&
        feedback.trim().length > 0 &&
        [...feedback].length <= CLIP_FEEDBACK_MAX &&
        typeof text === 'string' &&
        text.length > 0,
      'CLIP_FEEDBACK_INVALID',
    );
  }
  /** What the rewrite would hold, or why not. */
  estimate(text: string, feedback: unknown) {
    try {
      this.valid(text, feedback);
    } catch {
      return { ok: false as const, reason: 'FEEDBACK_INVALID' };
    }
    const price = this.price();
    if (!price) return { ok: false as const, reason: 'PRICE_MISSING' };
    return { ok: true as const, estimateMicros: this.bound(text, feedback) * price.upper_micros_per_unit };
  }
  private row(requestId: string) {
    return this.store.get<Row>('SELECT * FROM web_clip_direction_calls WHERE request_id=?', requestId);
  }
  /** Rewrite `text` with markup per `feedback`. Idempotent per requestId: a replay never sends again. */
  async direct(
    authorize: () => Actor,
    input: { characterId: string; slotKey: string; requestId: string; text: string; feedback: unknown },
  ): Promise<{ markup: string }> {
    const actor = authorize();
    identifier(input.requestId);
    this.valid(input.text, input.feedback);
    const feedback = input.feedback;
    ensure(!webCharacterDeleted(this.store, input.characterId), 'CHARACTER_DELETED');
    const requestHash = contentHash([actor.memberId, input.characterId, input.slotKey, input.text, feedback]);
    const prior = this.row(input.requestId);
    if (prior) return this.replay(prior, requestHash, input.text);
    const price = this.price();
    if (!price) throw new DomainError('WEB_PROVIDER_PRICE_REQUIRED');
    const max = this.bound(input.text, feedback),
      held = max * price.upper_micros_per_unit;
    ensure(natural(held) && held > 0, 'CLIP_FEEDBACK_INVALID');
    const instance = this.store.get<{ instance_id: string }>('SELECT instance_id FROM web_instance WHERE singleton=1');
    ensure(instance, 'WEB_LOCAL_INSTANCE_MISMATCH');
    const id = this.nextId(),
      budgetId = JSON.stringify([instance.instance_id, 'clip-direction', id]),
      fingerprint = budgetHash([
        actor.memberId,
        input.characterId,
        input.requestId,
        requestHash,
        this.model.model,
        price.id,
        max,
        held,
      ]);
    this.paid.assertCapacity();
    // 1. The local hold and the intent row are one transaction.
    this.paid.hold(
      held,
      () => {
        const current = authorize();
        ensure(this.row(input.requestId) === undefined, 'SPEECH_REQUEST_INVALID');
        return current;
      },
      (current) =>
        this.store.run(
          `INSERT INTO web_clip_direction_calls(id,request_id,request_hash,character_id,slot_key,model,price_id,max_units,held_micros,
          budget_id,fingerprint,state,member_id,session_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'intent',?,?,?)`,
          id,
          input.requestId,
          requestHash,
          input.characterId,
          input.slotKey,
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
    const { result } = await this.paid.execute({
      id,
      budgetId,
      fingerprint,
      held,
      maxUnits: max,
      authorize,
      send: (gate) =>
        this.model.completePlain(
          { system: CLIP_DIRECTION_PROMPT, user: userMessage(input.text, feedback), maxTokens: OUTPUT_TOKENS },
          new AbortController().signal,
          gate,
        ),
      atGate: () => ensure(!webCharacterDeleted(this.store, input.characterId), 'CHARACTER_DELETED'),
      // The model that answered must be the one the hold was priced for.
      bill: (answer) => ({
        wire: answer.model === this.model.model,
        units: answer.inputTokens + answer.outputTokens,
        receipt: answer.receipt,
      }),
      // The hard rule is checked after the bill is recorded: removing the markup must give back the line's exact text.
      judge: (answer) => {
        const markup = answer.text.trim();
        const code =
          stripDirectionMarkup(markup) === input.text && [...markup].length <= 900 ? null : 'CLIP_MARKUP_MISMATCH';
        return { code, columns: () => ({ markup: code ? null : markup }) };
      },
    });
    return { markup: result.text.trim() };
  }
  private replay(prior: Row, requestHash: string, text: string): { markup: string } {
    return this.paid.replay(prior, requestHash, (row) => {
      ensure(row.outcome === 'succeeded' && row.markup, row.error_code ?? 'CLIP_MARKUP_MISMATCH');
      ensure(stripDirectionMarkup(row.markup) === text, 'CLIP_MARKUP_MISMATCH');
      return { markup: row.markup };
    });
  }
  /** After a restart (driven by the admin speech recovery): a call that may have been sent becomes unknown, a known bill is settled. */
  recoverBills() {
    return this.paid.recoverBills();
  }
  pending() {
    return this.paid.pending();
  }
  /** The latest unresolved call of a slot (UNKNOWN or refused), for the slot to show 「未确认 · CODE」. */
  issues(characterId: string) {
    return this.store.all<{
      slot_key: string;
      state: string;
      error_code: string | null;
      receipt_json: string | null;
      created_at: number;
    }>(
      `SELECT slot_key,state,error_code,receipt_json,created_at FROM web_clip_direction_calls
      WHERE character_id=? AND (state IN ('unknown','released') OR (state='known' AND outcome='failed')) ORDER BY created_at DESC,rowid DESC`,
      characterId,
    );
  }
}

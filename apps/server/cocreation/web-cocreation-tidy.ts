import { randomUUID } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { WebPaidCall, type PaidCallSpec, type PaidRow, type PaidVerdict } from '../budget/web-paid-call.ts';
import { budgetHash } from '../budget/web-provider-budget-contract.ts';
import { contentHash } from '../characters/admin-content-hash.ts';
import type { ClipDirectionBudget, ClipDirectionModel } from '../characters/web-clip-direction.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { COCREATION_TIDY_PROMPT } from './web-cocreation-tidy-prompt.ts';

/**
 * 整理, the optional text half of the inbox. ONE budgeted call on the draft text model that tidies a submission into a story
 * entry and flags personal content or a contradiction of the canon. It only returns text: the administrator's edit box is filled, nothing
 * is adopted, nothing is written to the cast. Money exactly as for every other provider call (the clip-direction pattern): the price
 * must be in force, the local hold and the shared-budget reservation are made BEFORE the provider is called; an UNKNOWN call is never
 * sent again and its hold is never released; a known bill is settled once. Idempotent per request id.
 */
export const TIDY_OUTPUT_TOKENS = 900;
export const TIDY_USER_MAX = 3800;
export type TidyResult = { story: string; flags: string[] };
export type TidyInput = { members: string[]; text: string; reason: string; world: string; canon: string[] };
type Actor = { memberId: string; sessionId: string };
interface Row extends PaidRow {
  submission_id: string;
  result_json: string | null;
}
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const clip = (value: string, max: number) => [...value].slice(0, max).join('');

/** The exact model-facing user message: the canon context is trimmed (deterministically) so it never exceeds TIDY_USER_MAX. */
export function tidyUserMessage(input: TidyInput): string {
  let world = clip(input.world, 600);
  let canon = input.canon.slice(0, 6).map((line) => clip(line, 100));
  const build = () => JSON.stringify({ members: input.members, text: input.text, reason: input.reason, world, canon });
  let message = build();
  while (message.length > TIDY_USER_MAX && (canon.length > 0 || world.length > 0)) {
    if (canon.length > 0) canon = canon.slice(0, -1);
    else world = clip(world, Math.max(0, world.length - 100));
    message = build();
  }
  return message;
}

/** The reply must be exactly {"story","flags"}; the story at most 600 code points, up to three short flags. */
export function parseTidy(text: string): TidyResult | null {
  try {
    const value = JSON.parse(text.trim()) as unknown;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'flags,story') return null;
    const { story, flags } = record;
    if (
      typeof story !== 'string' ||
      story.trim() === '' ||
      [...story].length > 600 ||
      /[\u0000-\u001f\u007f]/u.test(story)
    )
      return null;
    if (
      !Array.isArray(flags) ||
      flags.length > 3 ||
      !flags.every(
        (f) => typeof f === 'string' && f.trim() !== '' && [...f].length <= 60 && !/[\u0000-\u001f\u007f]/u.test(f),
      )
    )
      return null;
    return { story, flags: flags as string[] };
  } catch {
    return null;
  }
}

/** The ledger's paid-call spec: 系统状态's list of unknown calls reads the same. */
export const COCREATION_TIDY_CALLS: PaidCallSpec<'deepseek'> = {
  source: 'tidy',
  table: 'web_cocreation_tidy_calls',
  provider: 'deepseek',
  codes: {
    unknown: 'COCREATION_TIDY_UNKNOWN',
    invalid: 'COCREATION_TIDY_INVALID',
    billUnconfirmed: 'COCREATION_TIDY_BILL_UNCONFIRMED',
    providerFailed: 'COCREATION_TIDY_PROVIDER_FAILED',
    restarted: 'COCREATION_TIDY_RESTARTED',
    inProgress: 'COCREATION_TIDY_BUSY',
    busy: 'COCREATION_TIDY_BUSY',
  },
  logEvent: 'cocreation_tidy_unknown',
  optional: true,
};
export class WebCocreationTidy {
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
    this.paid = new WebPaidCall(store, clock, budget, COCREATION_TIDY_CALLS);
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
  private bound(user: string) {
    return Buffer.byteLength(COCREATION_TIDY_PROMPT, 'utf8') + Buffer.byteLength(user, 'utf8') + TIDY_OUTPUT_TOKENS;
  }
  /** What a 整理 would hold, or why not (the button's hover). */
  estimate(input: TidyInput) {
    if (!this.paid.installed()) return { ok: false as const, reason: 'UNAVAILABLE' };
    const price = this.price();
    if (!price) return { ok: false as const, reason: 'PRICE_MISSING' };
    return { ok: true as const, estimateMicros: this.bound(tidyUserMessage(input)) * price.upper_micros_per_unit };
  }
  private row(requestId: string) {
    return this.store.get<Row>('SELECT * FROM web_cocreation_tidy_calls WHERE request_id=?', requestId);
  }
  /** Tidy one submission's text. A replay of the same request id never sends again. */
  async tidy(
    authorize: () => Actor,
    input: { submissionId: string; requestId: string; content: TidyInput },
  ): Promise<TidyResult> {
    const actor = authorize();
    const user = tidyUserMessage(input.content);
    const requestHash = contentHash([actor.memberId, input.submissionId, user]);
    const prior = this.row(input.requestId);
    if (prior) return this.replay(prior, requestHash);
    const price = this.price();
    if (!price) throw new DomainError('WEB_PROVIDER_PRICE_REQUIRED');
    const max = this.bound(user),
      held = max * price.upper_micros_per_unit;
    ensure(natural(held) && held > 0, 'COCREATION_TIDY_INVALID');
    const instance = this.store.get<{ instance_id: string }>('SELECT instance_id FROM web_instance WHERE singleton=1');
    ensure(instance, 'WEB_LOCAL_INSTANCE_MISMATCH');
    const id = this.nextId(),
      budgetId = JSON.stringify([instance.instance_id, 'cocreation-tidy', id]),
      fingerprint = budgetHash([
        actor.memberId,
        input.submissionId,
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
        ensure(this.row(input.requestId) === undefined, 'COCREATION_TIDY_INVALID');
        return current;
      },
      (current) =>
        this.store.run(
          `INSERT INTO web_cocreation_tidy_calls(id,request_id,request_hash,submission_id,model,price_id,max_units,held_micros,
          budget_id,fingerprint,state,member_id,session_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,'intent',?,?,?)`,
          id,
          input.requestId,
          requestHash,
          input.submissionId,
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
          { system: COCREATION_TIDY_PROMPT, user, maxTokens: TIDY_OUTPUT_TOKENS },
          new AbortController().signal,
          gate,
        ),
      bill: (answer) => ({
        wire: answer.model === this.model.model,
        units: answer.inputTokens + answer.outputTokens,
        receipt: answer.receipt,
      }),
      // The bill is recorded whatever the text turns out to be.
      judge: (answer): PaidVerdict<TidyResult | null> => {
        const parsed = parseTidy(answer.text);
        return {
          code: parsed ? null : 'COCREATION_TIDY_INVALID',
          land: () => parsed,
          columns: () => ({ result_json: parsed ? JSON.stringify(parsed) : null }),
        };
      },
    });
    if (!landed) throw new DomainError('COCREATION_TIDY_INVALID');
    return landed;
  }
  private replay(prior: Row, requestHash: string): TidyResult {
    return this.paid.replay(prior, requestHash, (row) => {
      ensure(row.outcome === 'succeeded' && row.result_json, row.error_code ?? 'COCREATION_TIDY_INVALID');
      return JSON.parse(row.result_json) as TidyResult;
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

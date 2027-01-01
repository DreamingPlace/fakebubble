import { randomUUID } from 'node:crypto';
import type { Clock } from '../../../packages/contracts/index.ts';
import {
  COCREATION_POOL_THEMES,
  COCREATION_WORDING_LIMITS,
  cocreationWordingOk,
  type CocreationPoolThemeId,
} from '../../../packages/contracts/cocreation-wordings.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import { WebPaidCall, type PaidCallSpec, type PaidRow, type PaidVerdict } from '../budget/web-paid-call.ts';
import { budgetHash } from '../budget/web-provider-budget-contract.ts';
import { castFold } from '../cast/cast-select.ts';
import { contentHash } from '../characters/admin-content-hash.ts';
import type { ClipDirectionBudget, ClipDirectionModel } from '../characters/web-clip-direction.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { COCREATION_WORDINGS_PROMPT } from './web-cocreation-wordings-prompt.ts';

/**
 * 生成, the optional text half of 「题目」. ONE budgeted call on the draft text model per character that drafts 6-10 wordings per
 * theme. The drafts land in that character's pool SWITCHED OFF: nothing reaches a player until an administrator edits and switches it on.
 * Money exactly as for 整理 and every other provider call: the price must be in force, the local hold and the shared-budget reservation are
 * made BEFORE the provider is called; an UNKNOWN call is never sent again and its hold is never released; a known bill is settled once.
 * Idempotent per request id. The confirmed estimate must cover the hold (COCREATION_WORDINGS_ESTIMATE_STALE otherwise).
 */
export const WORDINGS_OUTPUT_TOKENS = 2400;
export const WORDINGS_USER_MAX = 3800;
/** `names` is everything the character is called. It is never sent: it masks the texts that are, and it checks the answer. */
export type WordingsInput = { names: string[]; persona: string; publicFacts: string[]; existing: string[] };
export type WordingDrafts = Record<CocreationPoolThemeId, string[]>;
type Actor = { memberId: string; sessionId: string };
interface Row extends PaidRow {
  character_id: string;
  added: number | null;
}
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const clip = (value: string, max: number) => [...value].slice(0, max).join('');

/** Every name of the character in a text becomes {name}; the longest name first, so a nickname inside a full name leaves no remainder. */
function maskNames(text: string, names: readonly string[]): string {
  const known = names.filter((name) => name.trim() !== '').sort((a, b) => b.length - a.length);
  if (known.length === 0) return text;
  const any = known.map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|');
  return text.replace(new RegExp(any, 'giu'), '{name}');
}

/** 他 / 她 standing for one person. 吉他, 其他 and 他们 / 她们 are other words; 尤其他 is 尤其 + 他. */
const BARE_PRONOUN = /(?<!吉|(?<!尤)其)[他她](?!们)/u;
/** Whether a wording calls the character anything but {name}. */
export function namesCharacter(wording: string, names: readonly string[]): boolean {
  const rest = castFold(wording.replaceAll('{name}', ' '));
  return BARE_PRONOUN.test(rest) || names.some((name) => name.trim() !== '' && rest.includes(castFold(name)));
}

/**
 * The exact model-facing user message, without any name of the character. The persona and the 公开资料 travel together as the
 * "personality" the system prompt describes. The existing wordings are trimmed (deterministically) so it never exceeds WORDINGS_USER_MAX.
 */
export function wordingsUserMessage(input: WordingsInput): string {
  const masked = (text: string, max: number) => clip(maskNames(text, input.names), max);
  const personality = [masked(input.persona, 300), ...input.publicFacts.map((fact) => masked(fact, 60))].join('\n');
  let existing = input.existing.slice(0, 30).map((line) => masked(line, 40));
  const build = () =>
    JSON.stringify({
      personality,
      themes: COCREATION_POOL_THEMES.map(({ id, label }) => ({ id, label })),
      existing,
    });
  let message = build();
  while (message.length > WORDINGS_USER_MAX && existing.length > 0) {
    existing = existing.slice(0, -1);
    message = build();
  }
  return message;
}

/** The reply must be exactly {"wordings":{<each theme id>:[...]}}; wordings that do not pass, or that call the character by a name or by 他 / 她, are dropped; a theme left with fewer than six refuses the whole answer. */
export function parseWordings(text: string, names: readonly string[]): WordingDrafts | null {
  try {
    const value = JSON.parse(text.trim()) as unknown;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const top = value as Record<string, unknown>;
    if (Object.keys(top).join(',') !== 'wordings') return null;
    const wordings = top.wordings;
    if (wordings === null || typeof wordings !== 'object' || Array.isArray(wordings)) return null;
    const record = wordings as Record<string, unknown>;
    if (
      Object.keys(record).sort().join(',') !==
      COCREATION_POOL_THEMES.map((t) => t.id)
        .sort()
        .join(',')
    )
      return null;
    const out = {} as WordingDrafts;
    for (const theme of COCREATION_POOL_THEMES) {
      const list = record[theme.id];
      if (!Array.isArray(list)) return null;
      const seen = new Set<string>();
      const kept: string[] = [];
      for (const item of list) {
        if (typeof item !== 'string') continue;
        const wording = item.trim();
        if (!cocreationWordingOk(wording) || seen.has(wording) || namesCharacter(wording, names)) continue;
        seen.add(wording);
        kept.push(wording);
      }
      if (kept.length < COCREATION_WORDING_LIMITS.generatedMin) return null;
      out[theme.id] = kept.slice(0, COCREATION_WORDING_LIMITS.generatedMax);
    }
    return out;
  } catch {
    return null;
  }
}

/** The ledger's paid-call spec: 系统状态's list of unknown calls reads the same. */
export const COCREATION_WORDING_CALLS: PaidCallSpec<'deepseek'> = {
  source: 'wordings',
  table: 'web_cocreation_wording_calls',
  provider: 'deepseek',
  codes: {
    unknown: 'COCREATION_WORDINGS_UNKNOWN',
    invalid: 'COCREATION_WORDINGS_INVALID',
    billUnconfirmed: 'COCREATION_WORDINGS_BILL_UNCONFIRMED',
    providerFailed: 'COCREATION_WORDINGS_PROVIDER_FAILED',
    restarted: 'COCREATION_WORDINGS_RESTARTED',
    inProgress: 'COCREATION_WORDINGS_BUSY',
    busy: 'COCREATION_WORDINGS_BUSY',
  },
  logEvent: 'cocreation_wordings_unknown',
  optional: true,
};
export class WebCocreationWordingGen {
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
    this.paid = new WebPaidCall(store, clock, budget, COCREATION_WORDING_CALLS);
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
    return (
      Buffer.byteLength(COCREATION_WORDINGS_PROMPT, 'utf8') + Buffer.byteLength(user, 'utf8') + WORDINGS_OUTPUT_TOKENS
    );
  }
  /** What a 生成 for this character would hold, or why not. */
  estimate(input: WordingsInput) {
    if (!this.paid.installed()) return { ok: false as const, reason: 'UNAVAILABLE' };
    const price = this.price();
    if (!price) return { ok: false as const, reason: 'PRICE_MISSING' };
    return { ok: true as const, estimateMicros: this.bound(wordingsUserMessage(input)) * price.upper_micros_per_unit };
  }
  private row(requestId: string) {
    return this.store.get<Row>('SELECT * FROM web_cocreation_wording_calls WHERE request_id=?', requestId);
  }
  /**
   * Draft the wordings of one character. `land` writes the drafts into the pool (switched off) in the SAME transaction that records the
   * known bill, and returns how many it added. A replay of the same request id never sends again.
   */
  async generate(
    authorize: () => Actor,
    input: {
      characterId: string;
      requestId: string;
      acknowledgeMicros: number;
      content: WordingsInput;
      land: (drafts: WordingDrafts) => number;
    },
  ): Promise<{ added: number }> {
    const actor = authorize();
    const user = wordingsUserMessage(input.content);
    // The request is who asked for which character: the pool the message was built from moves on (the drafts land in it), so it is not hashed.
    const requestHash = contentHash([actor.memberId, input.characterId]);
    const prior = this.row(input.requestId);
    if (prior) return this.replay(prior, requestHash);
    const price = this.price();
    if (!price) throw new DomainError('WEB_PROVIDER_PRICE_REQUIRED');
    const max = this.bound(user),
      held = max * price.upper_micros_per_unit;
    ensure(natural(held) && held > 0, 'COCREATION_WORDINGS_INVALID');
    // The confirmed estimate is what the administrator saw: a price that moved since then is asked about again.
    ensure(natural(input.acknowledgeMicros) && input.acknowledgeMicros >= held, 'COCREATION_WORDINGS_ESTIMATE_STALE');
    const instance = this.store.get<{ instance_id: string }>('SELECT instance_id FROM web_instance WHERE singleton=1');
    ensure(instance, 'WEB_LOCAL_INSTANCE_MISMATCH');
    const id = this.nextId(),
      budgetId = JSON.stringify([instance.instance_id, 'cocreation-wordings', id]),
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
        ensure(this.row(input.requestId) === undefined, 'COCREATION_WORDINGS_INVALID');
        return current;
      },
      (current) =>
        this.store.run(
          `INSERT INTO web_cocreation_wording_calls(id,request_id,request_hash,character_id,model,price_id,max_units,held_micros,
          budget_id,fingerprint,state,member_id,session_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,'intent',?,?,?)`,
          id,
          input.requestId,
          requestHash,
          input.characterId,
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
          { system: COCREATION_WORDINGS_PROMPT, user, maxTokens: WORDINGS_OUTPUT_TOKENS },
          new AbortController().signal,
          gate,
        ),
      bill: (answer) => ({
        wire: answer.model === this.model.model,
        units: answer.inputTokens + answer.outputTokens,
        receipt: answer.receipt,
      }),
      // The bill is recorded whatever the text turns out to be; the drafts land in the same transaction.
      judge: (answer): PaidVerdict<number> => {
        const parsed = parseWordings(answer.text, input.content.names);
        return {
          code: parsed ? null : 'COCREATION_WORDINGS_INVALID',
          land: () => (parsed ? input.land(parsed) : 0),
          columns: (added) => ({ added: added ?? 0 }),
        };
      },
    });
    return { added: landed ?? 0 };
  }
  private replay(prior: Row, requestHash: string): { added: number } {
    return this.paid.replay(prior, requestHash, (row) => {
      ensure(row.outcome === 'succeeded', row.error_code ?? 'COCREATION_WORDINGS_INVALID');
      return { added: row.added ?? 0 };
    });
  }
  pending() {
    return this.paid.pending();
  }
  /** After a restart: a call that may have been sent becomes unknown (never resent, hold kept); a known bill is settled. */
  recoverBills() {
    return this.paid.recoverBills();
  }
}

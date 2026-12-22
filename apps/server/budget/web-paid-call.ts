import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError, ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import {
  causeCode,
  recoverEach,
  settleOrMarkMissing,
  UnsettledBills,
  type RecoveryTally,
} from './web-recovery-pass.ts';
import { PAID_CALL_RECONCILED, reconciledByOwner, type UnknownSource } from './web-unknown-bill.ts';

/**
 * The one paid-call path of the ledgers that make a single provider call per request (按反馈重录, admin speech, 整理, 生成): the
 * ledger decides what a request is, what it may hold and what the answer means; this object does the money, in the one order.
 *
 *   1. `hold`      the local hold and the intent row are one transaction;
 *   2. `execute`   the shared budget is reserved BEFORE the provider is called;
 *   3.             the possible-send boundary (the row says `sent` from here on);
 *   4.             the provider call, behind a send gate that is asked again at the last moment;
 *   5.             the bill is recorded once, whatever the answer turns out to be, and settled in the shared budget once.
 *
 * Once a call may have been sent, any failure leaves the attempt UNKNOWN: it keeps its hold and its reservation, and it is never
 * sent again (a request that comes back finds it UNKNOWN, a restart makes it UNKNOWN). Only a reservation that certainly did not
 * happen gives the local hold back: a refusal of the budget, or the budget guard holding the call back (backoff, unavailable) before
 * any RPC was sent. A timeout or any other failure of the RPC is not that: the reservation may exist, so the attempt is UNKNOWN.
 * Log lines carry codes only.
 */
export interface PaidCallBudget<P extends string> {
  reserve(id: string, provider: P, fingerprint: string, micros: number): void | Promise<void>;
  settle(id: string, fingerprint: string, micros: number, receipt: unknown): void | Promise<void>;
  /** The reservation as the budget has it, or undefined: a recovery asks before it gives up on a bill. */
  read(id: string, fingerprint: string): unknown;
}

/** The codes of a reserve that certainly sent nothing and reserved nothing: the budget refused, or the budget guard held the call back before any RPC. */
export const NOT_RESERVED: ReadonlySet<string> = new Set([
  'WEB_SHARED_BUDGET_EXHAUSTED',
  'WEB_BUDGET_BACKOFF',
  'WEB_BUDGET_UNAVAILABLE',
]);

/** The columns of a ledger row that the paid-call path reads and writes. A ledger row has more of its own. */
export interface PaidRow {
  id: string;
  request_hash: string;
  state: 'intent' | 'sent' | 'unknown' | 'known' | 'released';
  outcome: 'succeeded' | 'failed' | null;
  error_code: string | null;
  held_micros: number;
  budget_id: string;
  fingerprint: string;
  charged_micros: number | null;
  receipt_json: string | null;
  shared_settled: number;
}

export interface PaidCallSpec<P extends string> {
  /** Which ledger this is (a fixed word): the owner's list and the recovery's log line name it. */
  source: UnknownSource;
  /** The ledger's table. It holds the columns of `PaidRow` and `price_id`. A fixed name in the ledger's own code. */
  table: string;
  provider: P;
  /** The codes this ledger answers with. */
  codes: {
    /** The call may have been sent and its outcome is not known. */
    unknown: string;
    /** The row was not in the state the step needs (a replay raced it, a permission went away). */
    invalid: string;
    /** The recorded bill does not fit the hold. */
    billUnconfirmed: string;
    /** The attempt's cause when it was neither a coded error nor a message of the form CODE. */
    providerFailed: string;
    /** The cause of an attempt that was running when the process went away. */
    restarted: string;
    /** The same request comes back while its attempt is running in this process. */
    inProgress: string;
    /** Too many attempts are running in this process. */
    busy: string;
  };
  /** The event of the one log line written when an attempt becomes UNKNOWN. */
  logEvent: string;
  /** Fixed words (never an id or content) added to that line. */
  logFields?: (id: string) => Record<string, string>;
  /** The table may be missing (a database that predates its step): then there is nothing pending and nothing to recover. */
  optional?: boolean;
}

/** What the provider answered, read as a bill. */
export interface PaidBill {
  /** The answer is for the request that was priced (the model, the wire). */
  wire: boolean;
  /** Units used; must be a natural number within the bound the hold was made for. */
  units: number;
  /** What the provider reported about the call. An answer without one (undefined), or one that cannot be written as JSON, is not a bill. `null` is a receipt. */
  receipt: unknown;
}

/** What the ledger makes of an answer after the bill is known. */
export interface PaidVerdict<L> {
  /** Set when the answer is refused: the bill is recorded all the same, and the caller gets this code. */
  code: string | null;
  /** Runs in the transaction that records the bill, once the charge is checked: the ledger lands what the answer produced. Its value is handed back. */
  land?: () => L;
  /** Columns of the ledger row that the answer sets, given what `land` returned. The names are fixed column names in the ledger's own code. */
  columns: (landed: L | undefined) => Record<string, unknown>;
}

export interface PaidCall<R, L> {
  id: string;
  budgetId: string;
  fingerprint: string;
  held: number;
  /** The most units the hold covers. */
  maxUnits: number;
  /** Fails when the caller may no longer act. Asked at the possible-send boundary and again at the send gate. */
  authorize: () => unknown;
  /** More checks at the possible-send boundary, inside its transaction. */
  atBoundary?: () => void;
  /** More checks at the send gate. */
  atGate?: () => void;
  /** The provider call. `gate` is what the transport calls at the last moment before the request leaves. */
  send: (gate: () => void) => Promise<R>;
  /** Reads the answer as a bill. */
  bill: (result: R) => PaidBill;
  /** Judges the answer once the bill is known. */
  judge: (result: R) => PaidVerdict<L>;
}

const IN_FLIGHT_MAX = 2;
const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
/** A receipt as the JSON that is stored and settled; undefined when there is none or it cannot be written (`null` is written as `null`). */
export const serialized = (receipt: unknown): string | undefined => {
  try {
    return JSON.stringify(receipt);
  } catch {
    return undefined;
  }
};

export class WebPaidCall<P extends string> {
  private readonly store: BusinessStore;
  private readonly clock: Clock;
  private readonly budget: PaidCallBudget<P>;
  private readonly spec: PaidCallSpec<P>;
  private readonly inFlight = new Set<string>();
  private readonly settling = new Set<string>();
  private readonly unsettled: UnsettledBills<PaidRow & { created_at: number }>;
  constructor(store: BusinessStore, clock: Clock, budget: PaidCallBudget<P>, spec: PaidCallSpec<P>) {
    ensure(/^[a-z][a-z0-9_]*$/.test(spec.table), 'WEB_PAID_CALL_TABLE_INVALID');
    this.store = store;
    this.clock = clock;
    this.budget = budget;
    this.spec = spec;
    this.unsettled = new UnsettledBills(spec.table);
  }
  private now() {
    const now = this.clock.now();
    ensure(natural(now), 'INVALID_TIME');
    return now;
  }

  /** Fails when this process already runs as many attempts as it may. */
  assertCapacity() {
    ensure(this.inFlight.size < IN_FLIGHT_MAX, this.spec.codes.busy);
  }

  /**
   * Step 1: the local hold and the intent row, in one transaction. `check` runs first inside it (permission, state, a prior row)
   * and hands what it found to `insert`, which writes the intent row.
   */
  hold<T>(held: number, check: () => T, insert: (checked: T) => void) {
    this.store.transaction(() => {
      const checked = check();
      ensure(
        this.store.run(
          `UPDATE web_provider_spending SET held_micros=held_micros+?
          WHERE provider=? AND (limit_micros IS NULL OR held_micros+spent_micros+?<=limit_micros)
          AND held_micros<=9007199254740991-spent_micros-?`,
          held,
          this.spec.provider,
          held,
          held,
        ).changes === 1,
        'WEB_PROVIDER_BUDGET_EXHAUSTED',
      );
      insert(checked);
    });
  }

  /** Steps 2 to 5 for an attempt whose intent row exists. Returns what the ledger landed, or throws. */
  async execute<R, L>(call: PaidCall<R, L>): Promise<{ result: R; landed: L | undefined }> {
    const { codes, table } = this.spec;
    const { id } = call;
    this.inFlight.add(id);
    try {
      // 2. Reserve in the shared budget BEFORE the provider is called. A reserve that certainly reserved nothing returns the local hold.
      try {
        await this.budget.reserve(call.budgetId, this.spec.provider, call.fingerprint, call.held);
      } catch (error) {
        if (error instanceof DomainError && NOT_RESERVED.has(error.code)) {
          this.release(id, call.held, error.code);
          throw error;
        }
        this.markUnknown(id, causeCode(error, this.spec.codes.providerFailed));
        throw new DomainError(codes.unknown);
      }
      // 3. The possible-send boundary, with the permission rechecked after the awaits.
      try {
        this.store.transaction(() => {
          call.authorize();
          call.atBoundary?.();
          ensure(
            this.store.run(`UPDATE ${table} SET state='sent' WHERE id=? AND state='intent'`, id).changes === 1,
            codes.invalid,
          );
        });
      } catch (error) {
        // Reserved but not sent: there is no release API, so both holds stay and the call is never made.
        this.markUnknown(id, causeCode(error, this.spec.codes.providerFailed));
        throw error;
      }
      // 4. The call. Any failure from here on is UNKNOWN: kept, never retried.
      let result: R;
      try {
        result = await call.send(() => {
          call.authorize();
          call.atGate?.();
          ensure(this.store.get(`SELECT 1 FROM ${table} WHERE id=? AND state='sent'`, id) !== undefined, codes.invalid);
        });
      } catch (error) {
        this.markUnknown(id, causeCode(error, this.spec.codes.providerFailed));
        throw new DomainError(codes.unknown);
      }
      const bill = call.bill(result);
      if (!bill.wire) {
        this.markUnknown(id, 'WEB_PROVIDER_WIRE_MISMATCH');
        throw new DomainError(codes.unknown);
      }
      const receiptJson = serialized(bill.receipt);
      if (!natural(bill.units) || bill.units > call.maxUnits || receiptJson === undefined) {
        this.markUnknown(id, 'WEB_PROVIDER_USAGE_MISMATCH');
        throw new DomainError(codes.unknown);
      }
      // 5. The bill is known: recorded once, whatever the answer turns out to be, then settled in the shared budget once.
      const verdict = call.judge(result);
      const landed = this.confirm(id, bill.units, receiptJson, verdict);
      await this.settleShared(id).catch(() => undefined);
      if (verdict.code) throw new DomainError(verdict.code);
      return { result, landed };
    } finally {
      this.inFlight.delete(id);
    }
  }

  /**
   * A request id that was seen before: the same request returns what was recorded, never sends again. `known` reads the answer of
   * a known bill; every other state ends here as an error (released: its own refusal; running: busy; neither: it may have been
   * sent, so it becomes UNKNOWN and stays). A call the owner settled from the provider's bill has no answer, and the cause it went
   * UNKNOWN with says nothing about what it cost: it has its own code.
   */
  replay<Row extends PaidRow, T>(prior: Row, requestHash: string, known: (row: Row) => T): T {
    ensure(prior.request_hash === requestHash, 'IDEMPOTENCY_CONFLICT');
    if (prior.state === 'known') {
      if (prior.shared_settled === 0) void this.settleShared(prior.id).catch(() => undefined);
      if (reconciledByOwner(prior.receipt_json)) throw new DomainError(PAID_CALL_RECONCILED);
      return known(prior);
    }
    if (prior.state === 'released') throw new DomainError(prior.error_code ?? 'WEB_SHARED_BUDGET_EXHAUSTED');
    if (this.inFlight.has(prior.id)) throw new DomainError(this.spec.codes.inProgress);
    this.markUnknown(prior.id, this.spec.codes.restarted);
    throw new DomainError(this.spec.codes.unknown);
  }

  /** The table exists (without the runtime step there is nothing to recover or settle). */
  installed() {
    return !!this.store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", this.spec.table);
  }
  /** A call still in flight or a known bill not yet settled: the owner's timer keeps coming back for it. */
  pending() {
    if (this.spec.optional && !this.installed()) return false;
    return !!this.store.get(
      `SELECT 1 FROM ${this.spec.table} WHERE (state='known' AND shared_settled=0) OR state IN ('intent','sent') LIMIT 1`,
    );
  }
  /**
   * After a restart: a call that may have been sent becomes UNKNOWN (never resent, hold kept); a known bill is settled, or marked
   * settled when the shared budget has no entry for it (see `settleOrMarkMissing`).
   */
  async recoverBills(): Promise<RecoveryTally> {
    if (this.spec.optional && !this.installed()) return { recovered: 0, failed: 0 };
    const interrupted = this.store
      .all<{ id: string }>(`SELECT id FROM ${this.spec.table} WHERE state IN ('intent','sent') LIMIT 16`)
      .filter((row) => !this.inFlight.has(row.id));
    const now = this.now();
    return recoverEach(this.spec.source, [
      ...interrupted.map((row) => () => this.markUnknown(row.id, this.spec.codes.restarted)),
      ...this.unsettled.next(this.store).map(
        (row) => () =>
          settleOrMarkMissing({
            reservedAt: row.created_at,
            now,
            read: () => this.budget.read(row.budget_id, row.fingerprint),
            settle: () => this.settleShared(row.id),
            mark: () => this.markShared(row.id),
          }),
      ),
    ]);
  }

  /** Reserved or sent, outcome not known: both holds stay for ever. The cause (a fixed code) is kept on the row and logged once. */
  private markUnknown(id: string, code: string) {
    const changed = this.store.run(
      `UPDATE ${this.spec.table} SET state='unknown',error_code=? WHERE id=? AND state IN ('intent','sent')`,
      code,
      id,
    ).changes;
    if (changed !== 1) return;
    console.log(JSON.stringify({ event: this.spec.logEvent, ...this.spec.logFields?.(id), code }));
  }
  /** Refused before any reservation existed: the local hold goes back; the row stays as the record. */
  private release(id: string, held: number, code: string) {
    this.store.transaction(() => {
      if (
        this.store.run(
          `UPDATE ${this.spec.table} SET state='released',error_code=? WHERE id=? AND state='intent'`,
          code,
          id,
        ).changes === 1
      )
        ensure(
          this.store.run(
            'UPDATE web_provider_spending SET held_micros=held_micros-? WHERE provider=? AND held_micros>=?',
            held,
            this.spec.provider,
            held,
          ).changes === 1,
          'WEB_PROVIDER_BUDGET_CONFLICT',
        );
    });
  }
  /** The known bill: the row, the local spending and whatever the ledger lands go in one transaction. */
  private confirm<L>(id: string, units: number, receiptJson: string, verdict: PaidVerdict<L>) {
    const { codes, table } = this.spec;
    return this.store.transaction(() => {
      const row = this.store.get<PaidRow & { price_id: string }>(`SELECT * FROM ${table} WHERE id=?`, id);
      ensure(row && (row.state === 'sent' || row.state === 'unknown'), codes.billUnconfirmed);
      const price = this.store.get<{ upper_micros_per_unit: number }>(
        'SELECT upper_micros_per_unit FROM web_provider_prices WHERE id=?',
        row.price_id,
      )!;
      const charged = units * price.upper_micros_per_unit;
      ensure(natural(charged) && charged <= row.held_micros, codes.billUnconfirmed);
      const landed = verdict.land?.();
      const columns = verdict.columns(landed);
      const names = Object.keys(columns);
      this.store.run(
        `UPDATE ${table} SET state='known',outcome=?,error_code=?,charged_micros=?,receipt_json=?,settled_at=?${names
          .map((name) => `,${name}=?`)
          .join('')} WHERE id=?`,
        verdict.code ? 'failed' : 'succeeded',
        verdict.code,
        charged,
        receiptJson,
        this.now(),
        ...names.map((name) => columns[name] as null | string | number),
        id,
      );
      ensure(
        this.store.run(
          `UPDATE web_provider_spending SET held_micros=held_micros-?,spent_micros=spent_micros+?
          WHERE provider=? AND held_micros>=?`,
          row.held_micros,
          charged,
          this.spec.provider,
          row.held_micros,
        ).changes === 1,
        'WEB_PROVIDER_BUDGET_CONFLICT',
      );
      return landed;
    });
  }
  /** Settle a known bill in the shared budget, once. The flag is set only after the budget accepted it. */
  private async settleShared(id: string) {
    if (this.settling.has(id)) return;
    this.settling.add(id);
    try {
      const { table } = this.spec;
      const row = this.store.get<PaidRow>(`SELECT * FROM ${table} WHERE id=?`, id);
      if (!row || row.shared_settled === 1) return;
      ensure(
        row.state === 'known' && row.charged_micros !== null && row.receipt_json !== null,
        this.spec.codes.billUnconfirmed,
      );
      await this.budget.settle(row.budget_id, row.fingerprint, row.charged_micros, JSON.parse(row.receipt_json));
      this.markShared(id);
    } finally {
      this.settling.delete(id);
    }
  }
  /** The known bill needs nothing more from the shared budget. */
  private markShared(id: string) {
    this.store.run(`UPDATE ${this.spec.table} SET shared_settled=1 WHERE id=? AND state='known'`, id);
  }
}

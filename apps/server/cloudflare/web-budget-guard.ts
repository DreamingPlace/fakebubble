import type { Clock } from '../../../packages/contracts/index.ts';
import { DomainError } from '../../../packages/domain/errors.ts';
import type { Provider } from '../budget/web-provider-budget-contract.ts';
import type { WebBudgetStatusRPC, WebBudgetTopUpRPC } from './web-budget-client.ts';
import type { WebCloudBudget } from './web-budget.ts';

/**
 * Every call the business object makes to the budget Worker goes through this ONE guard (the reply runner, the side
 * runners - previews, 预演, admin speech, 按反馈重录, 整理, wording pool - owner alerts, 系统状态, inspect, the start check).
 *
 * Never a busy retry:
 *   - per call key (the shared reservation id; `summary` for the summary), a failed call is not made again before its backoff:
 *     1 s, doubling, at most 5 min. A call inside the backoff fails at once with WEB_BUDGET_BACKOFF, without an RPC;
 *   - a breaker: after BREAKER_FAILURES consecutive failures of the Worker itself (not a refusal it answered, e.g. EXHAUSTED or
 *     CONFLICT) it stops calling for a cool-down (30 s, doubling while it keeps failing, at most 5 min), fails every call at once
 *     with WEB_BUDGET_UNAVAILABLE, and logs ONE event when it opens (no id, no key: counts and a duration only).
 * Neither refuses anything the budget would have allowed: a refused reservation is a reply that does not start (nothing was sent);
 * an UNKNOWN call is untouched (it is never retried and its reservation never released, exactly as before).
 *
 * Readers that do not need fresh numbers (owner alerts, 系统状态, inspect, the start's grant check) share `cachedSummary`, at most
 * SUMMARY_MAX_AGE_MS old. A top-up (the owner's action), and every reserve or settle this object makes, drops it.
 */
export const BUDGET_BACKOFF_MIN_MS = 1_000;
export const BUDGET_BACKOFF_MAX_MS = 300_000;
export const BUDGET_BREAKER_FAILURES = 5;
export const BUDGET_BREAKER_COOLDOWN_MS = 30_000;
export const SUMMARY_MAX_AGE_MS = 60_000;
type Summary = ReturnType<WebCloudBudget['summary']>;
type Inner = WebBudgetStatusRPC & WebBudgetTopUpRPC;
/** A refusal the budget Worker answered (a code from the ledger itself): the Worker is up. */
const answered = (error: unknown) => {
  const code = error instanceof DomainError ? error.code : error instanceof Error ? error.message : '';
  return /^WEB_(SHARED|CLOUD_BUDGET|BUDGET_TOPUP)_[A-Z0-9_]+$/.test(code);
};

export class WebBudgetGuard implements WebBudgetStatusRPC, WebBudgetTopUpRPC {
  private readonly inner: Inner;
  private readonly clock: Clock;
  private readonly report: (event: Record<string, unknown>) => void;
  private readonly backoff = new Map<string, { failures: number; until: number }>();
  private consecutive = 0;
  private openUntil = 0;
  private cooldownMs = BUDGET_BREAKER_COOLDOWN_MS;
  private cache: { at: number; value: Summary } | null = null;
  private pendingSummary: Promise<Summary> | null = null;
  /** Calls refused here without an RPC (backoff or breaker): telemetry and tests. */
  skipped = 0;
  constructor(inner: Inner, clock: Clock, report: (event: Record<string, unknown>) => void = () => {}) {
    this.inner = inner;
    this.clock = clock;
    this.report = report;
  }
  /** When the breaker lets calls through again (0 = closed). The alarm never wakes for budget work before this. */
  get blockedUntil() {
    return this.openUntil > this.clock.now() ? this.openUntil : 0;
  }
  /** The earliest time a call for this key may be made again (0 = now). */
  retryAt(key: string) {
    const entry = this.backoff.get(key);
    return Math.max(entry && entry.until > this.clock.now() ? entry.until : 0, this.blockedUntil);
  }
  private async call<T>(key: string, work: () => Promise<T>): Promise<T> {
    const now = this.clock.now();
    if (this.openUntil > now) {
      this.skipped++;
      throw new DomainError('WEB_BUDGET_UNAVAILABLE');
    }
    const entry = this.backoff.get(key);
    if (entry && entry.until > now) {
      this.skipped++;
      throw new DomainError('WEB_BUDGET_BACKOFF');
    }
    try {
      const value = await work();
      this.backoff.delete(key);
      this.consecutive = 0;
      this.cooldownMs = BUDGET_BREAKER_COOLDOWN_MS;
      return value;
    } catch (error) {
      // A summary the Worker answered with a refusal (e.g. NOT_INITIALIZED before the owner's setup) is not a failure of the
      // Worker, costs it one row, and changes the moment an operator acts: it is not held back (the breaker still counts failures).
      if (key === 'summary' && answered(error)) {
        this.consecutive = 0;
        throw error;
      }
      const failures = (entry?.failures ?? 0) + 1;
      this.backoff.set(key, {
        failures,
        until: this.clock.now() + Math.min(BUDGET_BACKOFF_MAX_MS, BUDGET_BACKOFF_MIN_MS * 2 ** (failures - 1)),
      });
      // Bounded memory: the oldest keys go first (a key is a reservation; its caller is long gone after 5 min).
      if (this.backoff.size > 2_000) this.backoff.delete(this.backoff.keys().next().value!);
      if (answered(error)) this.consecutive = 0;
      else if (++this.consecutive >= BUDGET_BREAKER_FAILURES) {
        this.openUntil = this.clock.now() + this.cooldownMs;
        this.report({ event: 'web_budget_breaker_open', failures: this.consecutive, coolDownMs: this.cooldownMs });
        this.cooldownMs = Math.min(BUDGET_BACKOFF_MAX_MS, this.cooldownMs * 2);
      }
      throw error;
    }
  }
  summary() {
    return this.call('summary', () => this.inner.summary());
  }
  /** At most SUMMARY_MAX_AGE_MS old; concurrent readers share one RPC. */
  async cachedSummary(): Promise<Summary> {
    if (this.cache && this.clock.now() - this.cache.at < SUMMARY_MAX_AGE_MS) return this.cache.value;
    this.pendingSummary ??= this.summary()
      .then((value) => {
        this.cache = { at: this.clock.now(), value };
        return value;
      })
      .finally(() => {
        this.pendingSummary = null;
      });
    return this.pendingSummary;
  }
  read(id: string, fingerprint: string) {
    return this.call(`call:${id}`, () => this.inner.read(id, fingerprint));
  }
  /** A reserve or settle of this object changes the totals: the cached summary is dropped (it only saves polling, never hides spend). */
  reserve(id: string, provider: Provider, fingerprint: string, micros: number) {
    return this.call(`call:${id}`, () => this.inner.reserve(id, provider, fingerprint, micros)).finally(() => {
      this.cache = null;
    });
  }
  settle(id: string, fingerprint: string, micros: number, receipt: unknown) {
    return this.call(`call:${id}`, () => this.inner.settle(id, fingerprint, micros, receipt)).finally(() => {
      this.cache = null;
    });
  }
  /**
   * `inner` is a service-binding stub in production, where every property name is a remote method: a method is only ever called
   * as `this.inner.x(...)`, never read off the stub and then `.call`ed (that asks the budget Worker for a method named "call").
   */
  async topUp(requestId: string, provider: Provider, micros: number) {
    this.cache = null;
    return this.call(`topup:${requestId}`, () => this.inner.topUp(requestId, provider, micros));
  }
}

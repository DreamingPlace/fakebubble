import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import {
  budgetAttempt,
  budgetBucket,
  type BudgetAttemptKey,
  type Provider,
  type WebAttemptBudget,
} from '../budget/web-provider-budget-contract.ts';
import type { CloudBudgetEntry, WebCloudBudget } from './web-budget.ts';
import { recoverEach, reserveMayLand, settleOrMarkMissing } from '../budget/web-recovery-pass.ts';
import { sharedSettled } from '../budget/web-cost66-schema.ts';
import { clearPendingSettlement, markAttemptSettled, pendingSettlements } from '../budget/web-cost66b-schema.ts';
import { isReleasedUnsent, replyEnded, settleableCalls } from '../budget/web-unsent-calls.ts';

export interface WebBudgetRPC {
  reserve(id: string, provider: Provider, fingerprint: string, micros: number): Promise<void>;
  settle(id: string, fingerprint: string, micros: number, receipt: unknown): Promise<void>;
  read(id: string, fingerprint: string): Promise<CloudBudgetEntry | undefined>;
}
export interface WebBudgetStatusRPC extends WebBudgetRPC {
  summary(): Promise<ReturnType<WebCloudBudget['summary']>>;
}
/** The owner console's 预算充值. Only the business Worker's binding reaches it; see WebBudgetService. */
export interface WebBudgetTopUpRPC {
  topUp(requestId: string, provider: Provider, micros: number): Promise<ReturnType<WebCloudBudget['topUp']>>;
}
/** Private service binding only. No caller-supplied authority/URL or default USD3 namespace. */
export class WebCloudBudgetClient implements WebAttemptBudget {
  private readonly rpc: WebBudgetRPC;
  constructor(rpc: WebBudgetRPC) {
    this.rpc = rpc;
  }
  async beginAttempt(store: BusinessStore, key: BudgetAttemptKey, resume = false, requeued = false) {
    const { row, id, fingerprint } = budgetAttempt(store, key);
    ensure(row.state === 'not_sent', 'WEB_SHARED_ATTEMPT_UNRESOLVED');
    if (resume) {
      const held = await this.rpc.read(id, fingerprint);
      ensure(held?.charged_micros === null && held.held_micros === row.held_micros, 'WEB_SHARED_ATTEMPT_UNRESOLVED');
      return;
    }
    if (requeued) {
      const held = await this.rpc.read(id, fingerprint);
      if (held) {
        ensure(held.charged_micros === null && held.held_micros === row.held_micros, 'WEB_SHARED_ATTEMPT_UNRESOLVED');
        return;
      }
    }
    await this.rpc.reserve(id, budgetBucket(row.provider), fingerprint, row.held_micros);
  }
  async settleAttempt(store: BusinessStore, key: BudgetAttemptKey) {
    const { row, id, fingerprint } = budgetAttempt(store, key);
    ensure(row.state === 'known', 'WEB_SHARED_RECEIPT_INVALID');
    if (row.outcome === 'not_dispatched') {
      ensure(replyEnded(store, key.operationId), 'WEB_SHARED_RECEIPT_INVALID');
      // The restart may have come before the reserve, or the reserve may still be on its way: the call stays queued for a later start.
      if (!(await this.rpc.read(id, fingerprint))) return;
    }
    await this.rpc.settle(id, fingerprint, row.charged_micros, JSON.parse(row.receipt_json));
    markAttemptSettled(store, key, id);
  }
  /**
   * After a restart: every known bill the budget Worker has not confirmed yet is settled there. "Not confirmed yet" is
   * read from web_cost66_settled so startup does not read and settle every call again.
   * The first start after the step was installed still walks the old calls once (they are not marked yet); after that, none.
   */
  /**
   * The calls to settle are read from the queue web_cost66b_pending (filled by a trigger when a call becomes known,
   * emptied when the budget Worker accepted it): a start with nothing pending reads ~0 rows, not every known call ever made. A queued
   * call that is no longer a known bill, or is already covered by a settlement mark, just leaves the queue. A call that cannot be
   * settled stays in the queue for the next start and never keeps the others, or the start itself, waiting. A call the budget has no
   * entry for leaves the queue once it is old enough (see `settleOrMarkMissing`).
   */
  async recoverKnown(store: BusinessStore, now: number) {
    const keys: BudgetAttemptKey[] = pendingSettlements(store) ?? settleableCalls(store);
    await recoverEach(
      'live',
      keys.map((key) => () => this.recoverAttempt(store, key, now)),
    );
  }
  private async recoverAttempt(store: BusinessStore, key: BudgetAttemptKey, now: number) {
    const row = store.get<{ state: string; outcome: string | null; provider: string }>(
      'SELECT state,outcome,provider FROM web_provider_attempts WHERE operation_id=? AND phase=? AND ordinal=?',
      key.operationId,
      key.phase,
      key.ordinal,
    );
    if (!row || row.state !== 'known' || row.provider === 'byok') {
      clearPendingSettlement(store, key);
      return;
    }
    // A re-queued call that was never sent keeps its reservation for the next claim while its reply is open.
    if (isReleasedUnsent(row) && !replyEnded(store, key.operationId)) return;
    const { row: attempt, id, fingerprint } = budgetAttempt(store, key);
    if (sharedSettled(store, id)) {
      clearPendingSettlement(store, key);
      return;
    }
    // The attempt is reserved before it is marked sent, and a re-queued one is reserved long after its row was made.
    const reservedAt = attempt.sent_at ?? attempt.created_at;
    // The end of the reply already tried to settle a never-sent call. While its reserve may still land, a missing entry would decide
    // nothing, and every start would read it again: it is read once that time is over, when one read decides.
    if (isReleasedUnsent(row) && reserveMayLand(reservedAt, now)) return;
    return settleOrMarkMissing({
      reservedAt,
      now,
      read: () => this.rpc.read(id, fingerprint),
      settle: () => this.settleAttempt(store, key),
      mark: () => markAttemptSettled(store, key, id),
    });
  }
}

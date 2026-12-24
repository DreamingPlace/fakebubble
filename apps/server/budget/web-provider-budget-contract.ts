import { createHash } from 'node:crypto';
import { ensure } from '../../../packages/domain/errors.ts';
import type { BusinessStore } from '../platform/store-contract.ts';

export type Provider = 'deepseek' | 'fish';
/**
 * The shared (cross-instance) money authority knows two buckets: text and speech. xAI and Gemini count as text
 * providers WITHOUT a new grant ceremony: their spend books against the 'deepseek' (text) bucket, so one cap and one
 * unlimited/test policy cover all text providers together (never looser than before). The local per-provider ledger
 * (web_provider_spending) still tracks each real provider separately.
 */
export const budgetBucket = (provider: string): Provider => (provider === 'fish' ? 'fish' : 'deepseek');
export const bucketProviders = (bucket: Provider): readonly string[] =>
  bucket === 'fish' ? ['fish'] : ['deepseek', 'xai', 'gemini'];
export type BudgetAttemptKey = { operationId: string; phase: string; ordinal: number };
export interface WebAttemptBudget {
  /**
   * Persist the possible-send boundary. With resume=true the attempt was rejected by the provider (HTTP 429)
   * before it ran and is being retried: the shared reservation made for it must still exist and is reused, never
   * duplicated and never released.
   */
  /**
   * With requeued=true the stage was re-queued after a restart that proved the call was never sent: a shared
   * reservation left by the lost attempt is reused only if it still exists, is unsettled and matches this request exactly
   * (never duplicated, never released); an absent one is reserved as for a first attempt; anything else refuses before
   * any send.
   */
  beginAttempt(store: BusinessStore, key: BudgetAttemptKey, resume?: boolean, requeued?: boolean): void | Promise<void>;
  /**
   * Settle a known call at what it was charged. A call that was never sent is settled at zero once its reply has ended, and only
   * where a reservation for it exists.
   */
  settleAttempt(store: BusinessStore, key: BudgetAttemptKey): void | Promise<void>;
  /** At start: settle the known bills the shared budget has not accepted. A bill that fails never stops the others. */
  recoverKnown(store: BusinessStore, now: number): void | Promise<void>;
}
export const budgetHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Stable full-scope identity, shared by local and remote cumulative authorities. */
export function budgetAttempt(store: BusinessStore, key: BudgetAttemptKey) {
  const row = store.get<Record<string, any>>(
    `SELECT * FROM web_provider_attempts
    WHERE operation_id=? AND phase=? AND ordinal=?`,
    key.operationId,
    key.phase,
    key.ordinal,
  );
  const instance = store.get<{ instance_id: string }>('SELECT instance_id FROM web_instance WHERE singleton=1');
  ensure(row && instance, 'WEB_SHARED_INSTANCE_INVALID');
  // A text stage retried on the next model is a new attempt under the same key: its shared reservation gets a
  // generation suffix, so the abandoned (zero-settled) one is never reused. Generation 0 is the historical id.
  const generation =
    key.phase === 'speech' ||
    !store.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_provider_backups'")
      ? 0
      : (store.get<{ n: number }>(
          'SELECT count(*) n FROM web_provider_backups WHERE operation_id=? AND phase=?',
          key.operationId,
          key.phase,
        )?.n ?? 0);
  const id = JSON.stringify(
    generation === 0
      ? [instance.instance_id, key.operationId, key.phase, key.ordinal]
      : [instance.instance_id, key.operationId, key.phase, key.ordinal, generation],
  );
  const fingerprint = budgetHash([
    row.principal_id,
    row.player_id,
    row.world_id,
    row.conversation_id,
    row.character_id,
    row.input_message_id,
    row.request_digest,
    row.policy_hash,
    row.wire_request_hash,
    row.voice_version,
    row.provider,
    row.model,
    row.price_id,
    row.max_units,
    row.held_micros,
  ]);
  return { row, id, fingerprint };
}

export interface CloudBudgetGrant {
  version: 1;
  id: string;
  accountId: string;
  namespaceId: string;
  objectId: string;
  provider: Provider;
  micros: number;
  priorSpentMicros: number;
  priorHeldMicros: number;
  createdAt: number;
}
export type WebBudgetPolicy = 'test-cumulative' | 'production-unlimited';
/** Explicit operator authorization, not an allocation from the cumulative test ledger. */
export interface CloudProductionBudgetAuthorization extends CloudBudgetTarget {
  version: 2;
  id: string;
  provider: Provider;
  purpose: 'production';
  limit: 'unlimited';
  createdAt: number;
}
export type CloudBudgetAuthorization = CloudBudgetGrant | CloudProductionBudgetAuthorization;
export type CloudBudgetTarget = Pick<CloudBudgetGrant, 'accountId' | 'namespaceId' | 'objectId'>;
export function validateCloudBudgetTarget(target: CloudBudgetTarget) {
  ensure(
    /^[a-f0-9]{32}$/.test(target.accountId) &&
      /^[a-f0-9]{32}$/.test(target.namespaceId) &&
      /^[a-f0-9]{64}$/.test(target.objectId),
    'WEB_CLOUD_BUDGET_TARGET_INVALID',
  );
}
export function validateCloudBudgetGrant(grant: CloudBudgetGrant) {
  validateCloudBudgetTarget(grant);
  ensure(
    grant.version === 1 &&
      /^[A-Za-z0-9_-]{1,128}$/.test(grant.id) &&
      ['deepseek', 'fish'].includes(grant.provider) &&
      [grant.micros, grant.priorSpentMicros, grant.priorHeldMicros, grant.createdAt].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) &&
      grant.micros > 0 &&
      grant.micros + grant.priorSpentMicros + grant.priorHeldMicros <= 3_000_000,
    'WEB_CLOUD_BUDGET_GRANT_INVALID',
  );
}
export function validateCloudBudgetAuthorization(value: CloudBudgetAuthorization) {
  if (value.version === 1) return validateCloudBudgetGrant(value);
  validateCloudBudgetTarget(value);
  ensure(
    value.version === 2 &&
      value.purpose === 'production' &&
      value.limit === 'unlimited' &&
      Object.keys(value).sort().join(',') ===
        'accountId,createdAt,id,limit,namespaceId,objectId,provider,purpose,version' &&
      /^[A-Za-z0-9_-]{1,128}$/.test(value.id) &&
      ['deepseek', 'fish'].includes(value.provider) &&
      Number.isSafeInteger(value.createdAt) &&
      value.createdAt >= 0,
    'WEB_CLOUD_BUDGET_AUTHORIZATION_INVALID',
  );
}

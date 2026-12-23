import type { WebDurableStore } from '../../../apps/server/cloudflare/web-store.ts';

export type StoreFeatures = {
  publicFreeTier?: boolean;
  chatReview?: boolean;
  playerModelChoice?: readonly ('deepseek' | 'gemini' | 'xai')[];
};

export type PreviewMode = 'basic' | 'speech' | 'direction' | 'rehearsal' | 'rehearsal-byok';

export const fixtureIdentity = {
  instanceId: '00000000-0000-4000-8000-000000000001',
  recoveryEpoch: '00000000-0000-4000-8000-000000000002',
} as const;

export function fixtureAppConfig(instanceId: string) {
  return {
    mode: 'provider-cloud' as const,
    origin: 'https://fixture.invalid',
    cookieName: '__Host-fixture',
    instanceId,
    recoveryEpoch: fixtureIdentity.recoveryEpoch,
    ipKey: Buffer.alloc(32, 1).toString('base64url'),
    requestKey: Buffer.alloc(32, 2).toString('base64url'),
    sealKey: Buffer.alloc(32, 3).toString('base64url'),
    cursorKey: Buffer.alloc(32, 4).toString('base64url'),
  };
}

type StateNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};

/**
 * A guest's trial window is moved only through the object's own store: the retention sweep keeps its answer to "who is due"
 * until the store's write count moves, so a statement on the raw storage would go unseen. These take the store for that reason.
 */
type TrialRows =
  | { principalId: string; only?: 'active' | 'active-or-unstarted' }
  /** Every player who has an operation with the character. */
  | { characterId: string; only: 'active' }
  | { only: 'active' };

const TRIAL_STATES = { active: "state='active'", 'active-or-unstarted': "state IN ('active','unstarted')" };

/** Sets when the chosen windows end. Without `startedAt` the start moves 1 ms back, so it stays before the end. */
export function endTrial(
  store: WebDurableStore,
  rows: TrialRows,
  window: { expiresAt: number; startedAt?: number },
  also: { activate?: boolean; bumpRevision?: boolean } = {},
) {
  const set: string[] = also.activate ? ["state='active'"] : [];
  const values: (string | number)[] = [];
  if (window.startedAt === undefined) set.push('started_at=started_at-1');
  else {
    set.push('started_at=?');
    values.push(window.startedAt);
  }
  set.push('expires_at=?');
  values.push(window.expiresAt);
  if (also.bumpRevision) set.push('revision=revision+1');

  const where: string[] = [];
  if ('principalId' in rows) {
    where.push('principal_id=?');
    values.push(rows.principalId);
  }
  if (rows.only) where.push(TRIAL_STATES[rows.only]);
  if ('characterId' in rows) {
    where.push('principal_id IN (SELECT principal_id FROM web_operations WHERE character_id=?)');
    values.push(rows.characterId);
  }
  return store.run(`UPDATE web_guest_retention SET ${set.join(',')} WHERE ${where.join(' AND ')}`, ...values);
}

/** Moves one player's started window `ms` into the past, as if that much time had gone by. */
export function shiftTrial(store: WebDurableStore, principalId: string, ms: number) {
  return store.run(
    'UPDATE web_guest_retention SET started_at=started_at-?,expires_at=expires_at-? WHERE principal_id=? AND started_at IS NOT NULL',
    ms,
    ms,
    principalId,
  );
}

/** Only database probes let a request select another object in the same namespace. */
export function stateWorker(name: string, options?: { allowObjectQuery: true }) {
  return {
    fetch(request: Request, { STATE }: { STATE: StateNamespace }) {
      const object = options?.allowObjectQuery ? (new URL(request.url).searchParams.get('object') ?? name) : name;
      return STATE.get(STATE.idFromName(object)).fetch(request);
    },
  };
}

import { WorkerEntrypoint } from 'cloudflare:workers';
import type { WebDurableStore } from '../../../apps/server/cloudflare/web-store.ts';
import type { WebIsolatedGenerationSession } from '../../../workers/web-cloudflare/generation.ts';
import { DomainError } from '../../../packages/domain/errors.ts';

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

/** An email login on a principal, written without the mail flow. The store, because logins move the sweep's due time. */
export function addLogin(
  store: WebDurableStore,
  login: {
    principalId: string;
    email: string;
    at: number;
    passwordHash?: string;
    lastSeenAt?: number;
    /** Keep a login the principal already has. */
    ifAbsent?: boolean;
  },
) {
  const { principalId, email, at, passwordHash = 'x', lastSeenAt = at, ifAbsent = false } = login;
  return store.run(
    `INSERT ${ifAbsent ? 'OR IGNORE ' : ''}INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at) VALUES (?,?,?,?,?,?)`,
    principalId,
    email,
    passwordHash,
    at,
    at,
    lastSeenAt,
  );
}

/** One statement, through the object's store or its raw storage: the sweep's due time comes from neither table below. */
type Write = (sql: string, ...values: (string | number)[]) => unknown;

/** Puts the chosen provider attempts in the UNKNOWN state a lost response leaves; `sentAt` also moves when they left. */
export function markAttemptUnknown(write: Write, where: string, values: (string | number)[], sentAt?: number) {
  const sent = sentAt === undefined ? '' : 'sent_at=?,';
  write(
    `UPDATE web_provider_attempts SET state='unknown',${sent}settled_at=NULL,outcome=NULL,usage_units=NULL,charged_micros=NULL WHERE ${where}`,
    ...(sentAt === undefined ? [] : [sentAt]),
    ...values,
  );
}

/** An UNKNOWN call keeps its reservation: what settling it released goes back on the provider's hold. */
export function holdAgain(write: Write, attempt: { provider: string; held: number; charged: number }) {
  write(
    'UPDATE web_provider_spending SET held_micros=held_micros+?,spent_micros=spent_micros-? WHERE provider=?',
    attempt.held,
    attempt.charged,
    attempt.provider,
  );
}

/**
 * A fixture's own routes under one prefix; every other request goes to `next`, the class it extends. The route gets the
 * POST body (a GET has none) and returns the value to answer as JSON, or its own Response. A refusal answers 409 with its
 * code, and with the parts of it named in `carry`.
 */
export async function routes(
  request: Request,
  prefix: string,
  next: (request: Request) => Promise<Response>,
  carry: readonly ('detail' | 'retryAfterMs')[],
  route: (path: string, body: Record<string, any>) => unknown,
) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith(prefix)) return next(request);
  try {
    const body = request.method === 'POST' ? ((await request.json()) as Record<string, any>) : {};
    const value = await route(path, body);
    return value instanceof Response ? value : Response.json(value);
  } catch (error) {
    const refusal: Record<string, unknown> = { error: error instanceof DomainError ? error.code : String(error) };
    for (const part of carry) refusal[part] = (error as Partial<Record<typeof part, unknown>>)[part];
    return Response.json(refusal, { status: 409 });
  }
}

export type SyntheticSpeechJob = { wire: Parameters<WebIsolatedGenerationSession['speech']>[0]; callTimeoutMs: number };

/**
 * The service a synthetic generation Worker exports: `open`, and the single-call entries the business object uses for a
 * reply, each on a new session. A fixture extends it with what it reports or configures.
 */
export function syntheticService<Session extends WebIsolatedGenerationSession>(newSession: () => Session) {
  return class extends WorkerEntrypoint {
    open() {
      return newSession();
    }
    runText(job: Parameters<WebIsolatedGenerationSession['runText']>[0]) {
      return newSession().runText(job);
    }
    runSpeech(job: SyntheticSpeechJob) {
      return newSession().speech(job.wire, async () => {}, job.callTimeoutMs);
    }
  };
}

/** A synthetic service is reached over RPC only. */
export const rpcOnly = {
  fetch() {
    return new Response(null, { status: 404 });
  },
};

/** Only database probes let a request select another object in the same namespace. */
export function stateWorker(name: string, options?: { allowObjectQuery: true }) {
  return {
    fetch(request: Request, { STATE }: { STATE: StateNamespace }) {
      const object = options?.allowObjectQuery ? (new URL(request.url).searchParams.get('object') ?? name) : name;
      return STATE.get(STATE.idFromName(object)).fetch(request);
    },
  };
}

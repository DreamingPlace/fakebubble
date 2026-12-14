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

/** Only database probes let a request select another object in the same namespace. */
export function stateWorker(name: string, options?: { allowObjectQuery: true }) {
  return {
    fetch(request: Request, { STATE }: { STATE: StateNamespace }) {
      const object = options?.allowObjectQuery ? (new URL(request.url).searchParams.get('object') ?? name) : name;
      return STATE.get(STATE.idFromName(object)).fetch(request);
    },
  };
}

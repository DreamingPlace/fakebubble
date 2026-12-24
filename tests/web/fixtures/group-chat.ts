import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { WebProviderApplication } from '../../../apps/server/generation/web-provider-application.ts';
import { initProviderInstance, localRuntime } from '../../../apps/server/platform/web-local-config.ts';
import { migrateProvider, openProviderStore } from '../../../scripts/web-provider.ts';
import { syntheticSelection } from './provider-selection.ts';

const NOW = 1_800_000_000_000;
/** The three characters of the synthetic catalog. */
export const CAST = ['wei-guagua', 'jojo', 'chen-jimi'] as const;

/**
 * The application itself on the shipped schema (131 and every runtime step of a start), with registered players: what a group's
 * tests start from. Points and the model choice are on, as in production.
 */
export function groupChatFixture(t: TestContext, groupChat: 'testers' | 'all' | undefined = 'all') {
  const { parent } = localRuntime();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = join(parent, `provider-group-${randomUUID().slice(0, 12)}`);
  initProviderInstance(root);
  migrateProvider(root, syntheticSelection(), NOW);
  const { store } = openProviderStore(root);
  t.after(() => store.close());
  Object.assign(store, { publicFreeTier: true, playerModelChoice: ['deepseek', 'gemini', 'xai'], groupChat });
  let now = NOW;
  const clock = { now: () => now };
  const key = (n: number) => Buffer.alloc(32, n).toString('base64url');
  const application = new WebProviderApplication(store, clock, {
    mode: 'provider-local',
    origin: 'https://fixture.invalid',
    cookieName: '__Host-fixture',
    instanceId: store.instanceId,
    recoveryEpoch: store.get<{ recovery_epoch: string }>('SELECT recovery_epoch FROM web_instance WHERE singleton=1')!
      .recovery_epoch,
    ipKey: key(1),
    requestKey: key(2),
    sealKey: key(3),
    cursorKey: key(4),
  });
  /** A visitor of the site; `email`: registered with it. */
  const player = (email?: string) => {
    const ipHash = 'a'.repeat(64);
    const { access } = application.bootstrap(undefined, ipHash).body;
    if (email)
      store.run(
        `INSERT INTO web_player_logins(principal_id,email_norm,password_hash,created_at,password_changed_at,last_seen_at)
        VALUES (?,?,'x',?,?,?)`,
        access.principalId,
        email,
        now,
        now,
        now,
      );
    const actor = { principalId: access.principalId, world_id: access.worldId, player_id: access.playerId };
    application.access(actor as never, ipHash);
    return actor;
  };
  return {
    store,
    clock,
    application,
    player,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

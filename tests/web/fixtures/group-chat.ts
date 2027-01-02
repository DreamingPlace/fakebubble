import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { TextGenerationRequest } from '../../../packages/contracts/index.ts';
import { WebStageQueue } from '../../../apps/server/admission/web-stage-queue.ts';
import { WebCloudTextGenerator } from '../../../apps/server/cloudflare/web-generators.ts';
import { runWebTextJob } from '../../../apps/server/generation/web-text-job.ts';
import { DeepSeekTextGenerator } from '../../../apps/server/generation/deepseek.ts';
import { WebProviderApplication } from '../../../apps/server/generation/web-provider-application.ts';
import { WebProviderOffline } from '../../../apps/server/generation/web-provider-offline.ts';
import { WebProviderRunner } from '../../../apps/server/generation/web-provider-runner.ts';
import { readWebV7Request } from '../../../apps/server/generation/web-v7-request.ts';
import { syntheticTone } from '../../../apps/server/platform/web-local-fake.ts';
import { initProviderInstance, localRuntime } from '../../../apps/server/platform/web-local-config.ts';
import { migrateProvider, openProviderStore } from '../../../scripts/web-provider.ts';
import { MemoryBudget } from './memory-budget.ts';
import { syntheticSelection } from './provider-selection.ts';

const NOW = 1_800_000_000_000;
/** The three characters of the synthetic catalog. */
export const CAST = ['wei-guagua', 'jojo', 'chen-jimi'] as const;

/**
 * The application itself on the shipped schema (131 and every runtime step of a start), with registered players: what a group's
 * tests start from. Points and the model choice are on, as in production.
 */
export function groupChatFixture(
  t: TestContext,
  groupChat: 'testers' | 'all' | undefined = 'all',
  /** The catalog the application is migrated with. */
  selection = syntheticSelection(),
) {
  const { parent } = localRuntime();
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = join(parent, `provider-group-${randomUUID().slice(0, 12)}`);
  initProviderInstance(root);
  migrateProvider(root, selection, NOW);
  const { store } = openProviderStore(root);
  t.after(() => store.close());
  Object.assign(store, { publicFreeTier: true, playerModelChoice: ['deepseek', 'gemini', 'xai'], groupChat });
  let now = NOW;
  const clock = { now: () => now };
  const key = (n: number) => Buffer.alloc(32, n).toString('base64url');
  const runtime = {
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
  } as const;
  const application = new WebProviderApplication(store, clock, runtime);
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
    /** The application as a new process would build it: whatever it holds in memory is gone. */
    restart: () => new WebProviderApplication(store, clock, runtime),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

type Fix = { index: number; reason: string; text: string };

/**
 * Replies on fake providers through the real pipeline: the queue's claim, the writer, the guard, speech and the publication. Each
 * character's draft is one line naming them.
 */
export function groupReplies(
  f: Pick<ReturnType<typeof groupChatFixture>, 'store' | 'clock'>,
  options: {
    /** The guard's answer for this character's draft; none: the draft is published as written. */
    fixes?: (characterId: string) => Fix[];
    /** The guard's `distress` record for this character's draft; none: the guard's answer has no such key. */
    distress?: (characterId: string) => boolean;
    /** This character's draft; none: one line naming them. */
    line?: (characterId: string) => string;
    /** A character whose writer call is lost: it may or may not have run. */
    lost?: (characterId: string) => boolean;
    /** A character whose reply could not be voiced: it is published as text. */
    silent?: (characterId: string) => boolean;
    /** One call to generation that returns one result, as the deployment's Workers make it; none: stage by stage. */
    singleCall?: boolean;
    /** Runs right after each shared reservation, before anything of that stage is sent. */
    onReserve?: (key: { operationId: string; phase: string; ordinal: number }) => void;
  } = {},
) {
  const { store, clock } = f;
  const budget = new MemoryBudget();
  const hook = options.onReserve;
  if (hook) {
    const begin = budget.beginAttempt.bind(budget);
    budget.beginAttempt = (from, key, resume, requeued) => {
      begin(from, key, resume, requeued);
      hook(key);
    };
  }
  /** The frozen request of every draft call, in the order the calls were made. */
  const written: TextGenerationRequest[] = [];
  const running = () =>
    readWebV7Request(store, store.get<{ id: string }>("SELECT id FROM web_operations WHERE status='text_running'")!.id)
      .request;
  const usage = {
    prompt_tokens: 10,
    completion_tokens: 5,
    total_tokens: 15,
    prompt_cache_hit_tokens: 0,
    prompt_cache_miss_tokens: 10,
  };
  const fakeText = {
    apiKey: 'offline-only',
    fetch: (async (_url: unknown, init?: { body?: unknown }) => {
      const request = running(),
        { characterId } = request.scope;
      const body = JSON.parse(String(init?.body)) as {
        tools?: { function: { name: string; parameters: { properties: Record<string, unknown> } } }[];
      };
      const answer = (message: object, finish: string) =>
        Response.json({
          id: 'fake',
          model: 'deepseek-v4-flash',
          choices: [{ finish_reason: finish, message: { role: 'assistant', ...message } }],
          usage,
        });
      const tool = body.tools?.[0]?.function;
      if (!tool) {
        written.push(request);
        if (options.lost?.(characterId)) throw new Error('connection lost');
        return answer({ content: options.line?.(characterId) ?? `${characterId}接话` }, 'stop');
      }
      const check = {
        fixes: options.fixes?.(characterId) ?? [],
        ...(options.distress ? { distress: options.distress(characterId) } : {}),
        mode: 'casual',
        endsSession: false,
        topics: [],
        factOps: [],
        ...(tool.parameters.properties.sceneUpdate ? { sceneUpdate: null } : {}),
        ...(tool.parameters.properties.relationshipEvents ? { relationshipEvents: [] } : {}),
      };
      return answer(
        {
          content: null,
          tool_calls: [
            { id: 'call', type: 'function', function: { name: tool.name, arguments: JSON.stringify(check) } },
          ],
        },
        'tool_calls',
      );
    }) as typeof fetch,
  };
  const generator = options.singleCall
    ? new WebCloudTextGenerator({
        runText: (job: Parameters<typeof runWebTextJob>[1]) =>
          runWebTextJob(
            { apiKey: fakeText.apiKey, keys: {}, fetcher: fakeText.fetch, signal: new AbortController().signal },
            job,
          ),
      } as never)
    : new DeepSeekTextGenerator(fakeText);
  const runner = new WebProviderRunner(
    store,
    clock,
    generator as never,
    async (request) => ({ audio: syntheticTone(), receipt: { id: 'fake-fish' }, usageUnits: request.billedTextBytes }),
    budget,
  );
  const queue = new WebStageQueue(store, clock, randomUUID);
  const signal = () => new AbortController().signal;
  return {
    budget,
    runner,
    written,
    /** Writes, speaks and publishes the reply that is waiting; answers its operation id, or null when none waits. */
    async reply() {
      const lease = queue.acquireCoordinator('test');
      try {
        const claim = queue.claimText(lease, 'text-worker');
        if (!claim) return null;
        await runner.runText(claim, signal());
        const { character_id: speaker, status: reviewed } = store.get<{ character_id: string; status: string }>(
          'SELECT character_id,status FROM web_operations WHERE id=?',
          claim.operationId,
        )!;
        if (reviewed === 'text_ready' && options.silent?.(speaker)) {
          new WebProviderOffline(store, clock).beginVoiceClaimFallback(claim.operationId, {
            reason: 'voice_claim_refused',
            code: 'WEB_PROVIDER_VOICE_UNAPPROVED',
          });
          await runner.publishTextFallback(lease, claim.operationId);
        }
        for (
          let audio = queue.claimAudio(lease, 'audio-worker');
          audio;
          audio = queue.claimAudio(lease, 'audio-worker')
        )
          await runner.runSpeech(audio, signal());
        const { status } = store.get<{ status: string }>(
          'SELECT status FROM web_operations WHERE id=?',
          claim.operationId,
        )!;
        if (status === 'audio_pending') await runner.publishAsync(lease, claim.operationId);
        return claim.operationId;
      } finally {
        queue.releaseCoordinator(lease);
      }
    },
  };
}

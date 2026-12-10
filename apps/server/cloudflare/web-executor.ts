import { WebCharacterDeletion } from '../characters/web-character-deletion.ts';
import { openStatusSql } from '../admission/web-operation-status.ts';
import { WebCharacterPreviewExecutor } from '../characters/web-character-preview-executor.ts';
import type { WebCharacterPreviewRunner } from '../characters/web-character-preview-runner.ts';
import type { Clock } from '../../../packages/contracts/index.ts';
import type { WebRuntimeStore } from '../platform/web-store-contract.ts';
import type { WebProviderRunner } from '../generation/web-provider-runner.ts';
import { WebProviderExecutor } from '../generation/web-provider-executor.ts';
import { WEB_LIMITS } from '../../../config/web-v1.ts';
import { webConcurrency } from '../../../config/web-concurrency.ts';
import { audioStartedSql, metricsEnabled } from '../admission/web-stage-metrics.ts';
import { DomainError } from '../../../packages/domain/errors.ts';
import { CloudQueueAlarm, type AlarmDue, type AlarmStorage } from './queue-alarm.ts';
import { webEmbedNextDue } from '../generation/web-embed-ledger.ts';
import type { WebBroadcast } from '../broadcast/web-broadcast.ts';
import type { WebTurns } from '../turns/web-turns.ts';

/** A deadline for uncertain work is a classification wake, never a permission to resend it. */
export function webProviderNextDue(store: WebRuntimeStore, now: number, ownsCoordinator = false): number | null {
  return webProviderNextDueSource(store, now, ownsCoordinator)?.at ?? null;
}
/** The same, with the name of the clause that set it (Part 66: the alarm names its source when it backs off; never an id). */
export function webProviderNextDueSource(
  store: WebRuntimeStore,
  now: number,
  ownsCoordinator = false,
  /** Part 66: when an operation whose end was refused may be tried again (WebProviderExecutor.retryAt). */
  retryAt: (operationId: string) => number = () => 0,
): AlarmDue | null {
  const operations = store.all<{
    id: string;
    status: string;
    deadline_at: number;
    text_queued_at: number;
    audio_wait_started_at: number | null;
    audio_wait_used_ms: number | null;
  }>(`SELECT * FROM web_operations WHERE ${openStatusSql()}`);
  if (!operations.length) return null;
  const fallbackWaitMs = metricsEnabled(store) ? webConcurrency(store).audioFallbackWaitMs : null;
  // Operations that already started audio are exempt from the wait fallback, so it never schedules a wake for them.
  const audioStarted = new Set(
    fallbackWaitMs === null
      ? []
      : store
          .all<{
            id: string;
          }>(
            `SELECT o.id FROM web_operations o WHERE o.status IN ('text_ready','audio_pending') AND ${audioStartedSql('o')}`,
          )
          .map((row) => row.id),
  );
  const coordinatorUntil = store.get<{ coordinator_expires_at: number }>(
    'SELECT coordinator_expires_at FROM web_scheduler_state WHERE singleton=1',
  )!.coordinator_expires_at;
  /**
   * Part 66b: nothing polls while a reply is in flight. Since Part 54 every stage runs as an awaited call, and when it settles the
   * executor wakes the alarm (activity.settled): the next stage is claimed then. So a ready stage is due NOW only while its stage
   * has a free slot (the pass will claim it); while every slot is taken it waits for a running stage to finish - that stage's
   * settle wakes the alarm - with the coordinator heartbeat as the watchdog. Measured before: one voice reply = 4 alarm runs
   * (accept, text done, publish, tail); a ready stage with no free slot ran the alarm every second until a slot freed.
   */
  const running = new Map(
    store
      .all<{ status: string; n: number }>(
        "SELECT status,count(*) n FROM web_operations WHERE status IN ('text_running','audio_running') GROUP BY status",
      )
      .map((row) => [row.status, row.n]),
  );
  const limits = webConcurrency(store);
  const slotFree = (status: string) =>
    status === 'queued'
      ? (running.get('text_running') ?? 0) < limits.maxTextRunning
      : (running.get('audio_running') ?? 0) < limits.maxAudioRunning;
  const heartbeatAt = Math.max(now, coordinatorUntil - WEB_LIMITS.coordinatorLeaseMs / 3);
  let best: AlarmDue = { at: Infinity, source: 'operation' };
  // On a tie a poll wins: a reply in flight keeps its 1 s cadence next to a stuck item (see AlarmDue.poll).
  const consider = (at: number, source: string, poll = false) => {
    if (at < best.at || (at === best.at && poll && !best.poll)) best = { at, source, ...(poll ? { poll } : {}) };
  };
  for (const row of operations) {
    const queueDeadline =
      row.status === 'queued'
        ? row.text_queued_at + WEB_LIMITS.queueWaitMs
        : ['text_ready', 'audio_pending'].includes(row.status) &&
            row.audio_wait_started_at !== null &&
            !audioStarted.has(row.id)
          ? row.audio_wait_started_at + WEB_LIMITS.queueWaitMs - (row.audio_wait_used_ms ?? 0)
          : Infinity;
    const work = [
      'queued',
      'text_running',
      'text_ready',
      'audio_pending',
      'audio_running',
      'ready_to_publish',
    ].includes(row.status);
    const ready = ['queued', 'text_ready', 'audio_pending'].includes(row.status);
    // A stage returned after an HTTP 429 becomes claimable only at its backoff end (text_queued_at or
    // audio_wait_started_at in the future); waiting for an audio slot ends in a text fallback after the wait.
    const readyAt =
      row.status === 'queued'
        ? row.text_queued_at
        : ['text_ready', 'audio_pending'].includes(row.status)
          ? (row.audio_wait_started_at ?? 0)
          : 0;
    const fallbackDue =
      fallbackWaitMs !== null &&
      !audioStarted.has(row.id) &&
      ['text_ready', 'audio_pending'].includes(row.status) &&
      row.audio_wait_started_at !== null
        ? Math.max(
            row.audio_wait_started_at,
            row.audio_wait_started_at + fallbackWaitMs - (row.audio_wait_used_ms ?? 0),
          )
        : Infinity;
    consider(Math.max(row.deadline_at, retryAt(row.id)), `operation-deadline-${row.status}`);
    consider(queueDeadline, 'queue-deadline');
    consider(fallbackDue, 'audio-fallback');
    if (work)
      consider(
        ownsCoordinator && ready
          ? slotFree(row.status)
            ? Math.max(now, readyAt)
            : Math.max(heartbeatAt, readyAt)
          : Math.max(now, coordinatorUntil),
        ownsCoordinator && ready ? 'ready-stage' : 'coordinator',
        row.deadline_at > now,
      );
  }
  return { ...best, at: Math.max(now, best.at) };
}

/** Shared business scheduler with persistent at-least-once wakes; no timer is started at construction. */
export class WebCloudExecutor {
  readonly executor: WebProviderExecutor;
  private readonly previews: WebCharacterPreviewExecutor | undefined;
  private readonly alarmQueue: CloudQueueAlarm;
  /** Part 66: every source of the next wake with its due time (fixed names, no id): operators and tests. */
  readonly dueSources: () => { source: string; at: number | null }[];
  constructor(
    ctx: { storage: AlarmStorage; waitUntil(task: Promise<void>): void },
    store: WebRuntimeStore,
    clock: Clock,
    runner: WebProviderRunner,
    /** Retention and owner alerts (a bare number is named `maintenance`). */
    maintenanceDue?: () => number | AlarmDue | null,
    previews?: WebCharacterPreviewRunner,
    /** Part 42: 广播 is started and delivered by this alarm (its own batches), with no other request. */
    broadcast?: WebBroadcast,
    /** Part 54: runs each stage in its own request context (see WebProviderExecutor.dispatch). */
    dispatch?: (launchId: string) => Promise<unknown>,
    /** Part 36: a batch of bubbles is closed (and its reply started) by this alarm once the player has been quiet for 4 s. */
    turns?: WebTurns,
    /** Part 66b: the alarm's events (the no-progress guard's, which the business object turns into an owner alert). */
    report?: (event: Record<string, unknown>) => void,
  ) {
    this.executor = new WebProviderExecutor(
      store,
      clock,
      runner,
      {
        hold: (task) => ctx.waitUntil(task),
        settled: () => this.alarmQueue.wake(),
      },
      dispatch,
    );
    if (previews)
      this.previews = new WebCharacterPreviewExecutor(previews, {
        hold: (task) => ctx.waitUntil(task),
        settled: () => this.alarmQueue.wake(),
      });
    const deletion = store.get("SELECT 1 FROM sqlite_master WHERE name='web_character_deletion_schema'")
      ? new WebCharacterDeletion(store, clock)
      : null;
    this.alarmQueue = new CloudQueueAlarm(
      ctx.storage,
      clock,
      async () => {
        await deletion?.sweep();
        // A broadcast is written in short batches (a cursor and per-message keys), yielding between them so chat is served.
        try {
          await broadcast?.pass();
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'web_broadcast_pass_failed',
              code: (error as { code?: string }).code ?? 'ERROR',
            }),
          );
        }
        // Part 36: close the batches whose quiet period is over before the pass that starts queued replies.
        try {
          turns?.pass();
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'web_turn_pass_failed',
              code: (error as { code?: string }).code ?? 'ERROR',
            }),
          );
        }
        this.previews?.kick();
        try {
          this.executor.managedPass(`web-cloud-${store.instanceId}`);
        } catch (error) {
          // A restarted object waits for the original coordinator, never steals its lease.
          if (!(error instanceof DomainError) || error.code !== 'WEB_COORDINATOR_BUSY') throw error;
        }
      },
      () =>
        this.dueSources()
          .filter((due): due is AlarmDue => due.at !== null)
          .map((due) => ({ ...due, at: due.at })),
      () => (store as { writes?: number }).writes ?? Math.random(),
      report,
    );
    this.dueSources = () => {
      const now = clock.now();
      const heartbeat = this.executor.managedHeartbeat;
      const maintenance = maintenanceDue?.() ?? null;
      const provider = webProviderNextDueSource(store, now, heartbeat !== null, (id) => this.executor.retryAt(id));
      return [
        provider ?? { source: 'operation', at: null },
        { source: 'heartbeat', at: heartbeat },
        typeof maintenance === 'number' || maintenance === null
          ? { source: 'maintenance', at: maintenance }
          : maintenance,
        { source: 'embed', at: webEmbedNextDue(store, now) },
        { source: 'previews', at: this.previews?.nextDue() ?? null },
        { source: 'deletion', at: deletion?.nextDue() ?? null },
        { source: 'broadcast', at: broadcast?.nextDue(now) ?? null },
        { source: 'turns', at: turns?.nextDue(now) ?? null },
      ];
    };
  }
  /** Part 66: the alarm's last decision (when, which source, how many pumps in a row made no progress). */
  get alarmState() {
    return this.alarmQueue.last;
  }
  wake() {
    return this.alarmQueue.wake();
  }
  alarm() {
    return this.alarmQueue.alarm();
  }
  async stop() {
    await this.alarmQueue.stop();
    await this.executor.close();
    await this.previews?.close();
  }
}

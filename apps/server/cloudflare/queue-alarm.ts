import type { Clock } from '../../../packages/contracts/index.ts';
import { ensure } from '../../../packages/domain/errors.ts';

export interface AlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}
/** When the alarm must run next, and which source asked (a fixed name: never an id). */
/**
 * `poll`: work in flight on a reply that is not past its deadline (take the coordinator lease, claim a ready stage). It keeps the
 * 1 s cadence (as before Part 66): it ends at the reply's deadline at the latest, after which the reply's own deadline source (and
 * its retry round) take over. Only sources without `poll` can be held back as stuck.
 */
export type AlarmDue = { at: number; source: string; poll?: boolean };
/**
 * Part 66: the no-progress backoff. A pump after which a source is ALREADY due again, as it was before the pump, with no state
 * written and no wake() in between, made no progress for that source: re-running it in one second can only repeat it. Before
 * Part 66 such an item (one that never completes and keeps a due time in the past) made the alarm run every second for ever:
 * 3 600 runs an hour with no traffic. Now, when every source that is due is such a stuck source, the next run waits 30 s, doubling
 * to 10 min, or until the next other source is due, whichever is first; a write or a real wake() ends it (a wake is still served
 * within 1 s). One event names the stuck source(s) when the backoff engages (fixed names, no id).
 */
export const NO_PROGRESS_MIN_MS = 30_000;
export const NO_PROGRESS_MAX_MS = 600_000;
/** One persistent DO alarm. Replay invokes existing durable queues, never replays a provider request directly. */
export class CloudQueueAlarm {
  #serial: Promise<void> = Promise.resolve();
  #revision = 0;
  #running = false;
  #stopped = false;
  #idle = 0;
  readonly storage: AlarmStorage;
  readonly clock: Clock;
  readonly pump: () => Promise<void>;
  readonly nextDue: () => AlarmDue[];
  readonly progress: () => number;
  readonly report: (event: Record<string, unknown>) => void;
  /** The last decision, for operators and tests: when, why, and how many pumps in a row made no progress. */
  last: { at: number | null; source: string | null; idlePumps: number } = { at: null, source: null, idlePumps: 0 };
  constructor(
    storage: AlarmStorage,
    clock: Clock,
    pump: () => Promise<void>,
    /** Every source with a due time (any order; null times left out by the caller). */
    nextDue: () => AlarmDue[],
    /** A number that changes whenever the pump wrote state (Part 66); absent = every pump counts as progress. */
    progress?: () => number,
    report: (event: Record<string, unknown>) => void = (event) => console.error(JSON.stringify(event)),
  ) {
    this.storage = storage;
    this.clock = clock;
    this.pump = pump;
    this.nextDue = nextDue;
    this.progress = progress ?? (() => this.#revision + Math.random());
    this.report = report;
  }
  private schedule(work: () => Promise<void>) {
    const pending = this.#serial.then(work);
    this.#serial = pending.catch(() => {});
    return pending;
  }
  wake() {
    if (this.#stopped) return Promise.resolve();
    this.#revision++;
    this.#idle = 0;
    return this.schedule(async () => {
      if (this.#stopped) return;
      const at = this.clock.now() + 1000,
        prior = await this.storage.getAlarm();
      if (prior === null || prior > at) await this.storage.setAlarm(at);
    });
  }
  async stop() {
    this.#stopped = true;
    this.#revision++;
    await this.schedule(() => this.storage.deleteAlarm());
  }
  async alarm() {
    if (this.#stopped || this.#running) return;
    this.#running = true;
    const revision = this.#revision;
    try {
      // Persist a watchdog BEFORE processing; a crash cannot depend on a successful finally block.
      await this.schedule(async () => {
        if (!this.#stopped) await this.storage.setAlarm(this.clock.now() + 30_000);
      });
      if (this.#stopped) return;
      const before = this.progress();
      const dueBefore = new Set(
        this.nextDue()
          .filter((due) => due.at <= this.clock.now())
          .map((due) => due.source),
      );
      await this.pump();
      const wrote = this.progress() !== before;
      await this.schedule(async () => {
        if (this.#stopped) return;
        const all = this.nextDue(),
          current = await this.storage.getAlarm();
        const now = this.clock.now();
        for (const due of all) ensure(Number.isSafeInteger(due.at) && due.at >= 0, 'INVALID_ALARM_TIME');
        if (all.length) {
          const woken = revision !== this.#revision;
          const immediate = all.filter((due) => due.at <= now + 1000);
          const stuck =
            !wrote &&
            !woken &&
            immediate.length > 0 &&
            immediate.every((due) => !due.poll && dueBefore.has(due.source));
          const earliest = all.reduce((a, b) => (b.at < a.at ? b : a));
          let at = Math.max(now + 1000, earliest.at),
            source = earliest.source;
          if (stuck) {
            this.#idle++;
            const wait = Math.min(NO_PROGRESS_MAX_MS, NO_PROGRESS_MIN_MS * 2 ** (this.#idle - 1));
            const names = [...new Set(immediate.map((due) => due.source))].sort().join(',');
            if (this.#idle === 1) this.report({ event: 'web_alarm_no_progress', source: names, waitMs: wait });
            // Only the stuck sources wait: any other source still runs when it is due.
            const others = all.filter((due) => due.at > now + 1000);
            at = Math.min(now + wait, ...others.map((due) => due.at));
            source = names;
          } else if (!woken) this.#idle = 0;
          this.last = { at, source, idlePumps: this.#idle };
          // A concurrent HTTP wake must not be postponed by the tail of an older pump.
          await this.storage.setAlarm(woken && current !== null ? Math.min(current, at) : at);
        } else {
          this.#idle = 0;
          this.last = { at: null, source: null, idlePumps: 0 };
          if (revision === this.#revision) await this.storage.deleteAlarm();
        }
      });
    } finally {
      this.#running = false;
    }
  }
}

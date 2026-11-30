/**
 * The schedule clock (`docs/schedules.md`, Claiming): ONE timer that claims
 * due occurrences and runs the retention sweep.
 *
 * The timer is armed at the earlier of the earliest enabled `next_due_at_ms`
 * and the maintenance deadline, never more than 24 hours out. The maintenance
 * deadline is the boot time at start and, after each COMPLETED sweep, that
 * sweep's time plus 24 hours. Re-arming for a store write or a settings change
 * never moves it later, so a stream of writes cannot starve the sweep.
 *
 * A tick settles every due Schedule through `scheduleStore.claimDue` (one
 * transaction each: claim the latest within the grace window, record the
 * others `missed`, advance `next_due_at_ms`) and runs the sweep when its
 * deadline has come. A tick that fails anywhere logs it and does not re-arm
 * sooner than {@link SCHEDULE_CLOCK_RETRY_MS}, so a persistent failure never
 * spins.
 *
 * The clock holds no Pause all state. The store keeps it, and each switch
 * settles what fell due before it under the state before it, so a late tick
 * (a back-off, a timer running late, a restart) finds only due times that fell
 * in the current state. While paused a tick still records misses and advances.
 *
 * While started, the clock hears every claim through `scheduleStore.onClaimed`,
 * the ticks' own and a Pause all switch's, and hands each to the `claimed`
 * hook after it committed, with the target read from the frozen occurrence.
 */
import { onSettingsChanged } from "../settingsService.ts";
import { getSettings } from "../settings.ts";
import {
  scheduleStore,
  type ScheduleClaimPolicy,
  type ScheduleOccurrenceRecord,
} from "../db/scheduleStore.ts";
import { errorText } from "../errors.ts";
import {
  scheduleTargetSessionId,
  type ScheduleSettings,
} from "@assistant/shared/schedules";

const MINUTE_MS = 60_000;
/** The longest the timer waits before it reads the wall clock again. */
export const SCHEDULE_CLOCK_MAX_DELAY_MS = 24 * 60 * MINUTE_MS;
/** The soonest a tick runs again after one that failed. */
export const SCHEDULE_CLOCK_RETRY_MS = MINUTE_MS;

/** What the clock needs from the store; the real one in production. */
type ScheduleClockStore = Pick<
  typeof scheduleStore,
  | "earliestDueAtMs"
  | "dueIds"
  | "claimDue"
  | "runMaintenance"
  | "onWrite"
  | "onClaimed"
>;

/** The `schedules` settings, and a way to hear that they changed. */
interface ScheduleClockSettings {
  read(): ScheduleSettings;
  onChange(listener: () => void): () => void;
}

interface ScheduleClockTimers {
  set(fire: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

interface ScheduleClockOptions {
  store?: ScheduleClockStore;
  settings?: ScheduleClockSettings;
  now?: () => number;
  timers?: ScheduleClockTimers;
  /**
   * Runs once per occurrence claimed while the clock is started, by a tick or
   * a Pause all switch, after its claim committed, with the target from the
   * frozen occurrence row. A wake, not a durable event: a claim committed
   * while stopped stays owed and is not replayed by `start`. In production it
   * wakes the target's scheduled prompts lane.
   */
  claimed?: (
    targetSessionId: string,
    occurrence: ScheduleOccurrenceRecord,
  ) => void;
  /**
   * The same, for a new-session occurrence: there is no session to wake, so
   * production starts one (`startScheduledSession`). Never called at boot
   * for a claim made before it.
   */
  claimedNewSession?: (occurrence: ScheduleOccurrenceRecord) => void;
}

export interface ScheduleClock {
  /** Arm the clock and run the boot tick (maintenance is due at once). */
  start(): void;
  /** Disarm the timer and stop listening; a later start begins afresh. */
  stop(): void;
  /** When the next maintenance sweep is due, while started. */
  maintenanceDueAtMs(): number | undefined;
}

const productionSettings: ScheduleClockSettings = {
  read: () => getSettings().schedules,
  onChange: (listener) =>
    onSettingsChanged(({ sections }) => {
      if (sections.includes("schedules")) listener();
    }),
};

const productionTimers: ScheduleClockTimers = {
  set: (fire, delayMs) => {
    const handle = setTimeout(fire, delayMs);
    handle.unref?.();
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function warn(what: string, err: unknown): void {
  console.warn(`[schedules] ${what}:`, errorText(err));
}

export function createScheduleClock(
  options: ScheduleClockOptions = {},
): ScheduleClock {
  const store = options.store ?? scheduleStore;
  const settings = options.settings ?? productionSettings;
  const now = options.now ?? Date.now;
  const timers = options.timers ?? productionTimers;
  const claimed = options.claimed ?? (() => {});
  const claimedNewSession = options.claimedNewSession ?? (() => {});

  let running = false;
  let ticking = false;
  let handle: unknown;
  let maintenanceDueAtMs = 0;
  /** Set by a failed tick: no timer fires before it. */
  let retryNotBeforeMs: number | undefined;
  let unsubscribe: Array<() => void> = [];

  function claimedNow(occurrence: ScheduleOccurrenceRecord): void {
    // A new-session occurrence has no existing session to wake: it starts one.
    const targetSessionId = scheduleTargetSessionId(occurrence.target);
    try {
      if (targetSessionId === undefined) claimedNewSession(occurrence);
      else claimed(targetSessionId, occurrence);
    } catch (err) {
      warn(`the claimed hook for ${occurrence.id} failed`, err);
    }
  }

  function disarm(): void {
    if (handle !== undefined) timers.clear(handle);
    handle = undefined;
  }

  function arm(): void {
    if (!running || ticking) return;
    disarm();
    const at = now();
    let fireAt = Math.min(maintenanceDueAtMs, at + SCHEDULE_CLOCK_MAX_DELAY_MS);
    try {
      const due = store.earliestDueAtMs();
      if (due !== undefined) fireAt = Math.min(fireAt, due);
    } catch (err) {
      warn("reading the next due time failed", err);
      fireAt = at + SCHEDULE_CLOCK_RETRY_MS;
    }
    if (retryNotBeforeMs !== undefined)
      fireAt = Math.max(fireAt, retryNotBeforeMs);
    handle = timers.set(
      () => {
        handle = undefined;
        tick();
      },
      Math.max(0, fireAt - at),
    );
  }

  /** Claim what is due, sweep when the deadline came, then re-arm. */
  function tick(): void {
    if (!running || ticking) return;
    disarm();
    ticking = true;
    const at = now();
    let failed = false;
    let policy: ScheduleClaimPolicy | undefined;
    try {
      try {
        policy = {
          graceMs: settings.read().graceWindowMinutes * MINUTE_MS,
        };
      } catch (err) {
        failed = true;
        warn("reading the schedule settings failed", err);
      }
      if (policy)
        for (const id of store.dueIds(at))
          try {
            // The claim reaches the hook through `onClaimed`, after commit.
            store.claimDue(id, at, policy);
          } catch (err) {
            failed = true;
            warn(`claiming ${id} failed`, err);
          }
      if (at >= maintenanceDueAtMs) {
        try {
          store.runMaintenance(at);
          maintenanceDueAtMs = at + SCHEDULE_CLOCK_MAX_DELAY_MS;
        } catch (err) {
          failed = true;
          warn("the maintenance sweep failed", err);
        }
      }
      // A due time the tick did not move past would fire again at once.
      const due = store.earliestDueAtMs();
      if (!failed && policy && due !== undefined && due <= at) {
        failed = true;
        console.warn(
          `[schedules] a due time at ${due} did not advance past ${at}`,
        );
      }
    } catch (err) {
      failed = true;
      warn("the schedule clock tick failed", err);
    } finally {
      ticking = false;
    }
    retryNotBeforeMs = failed ? at + SCHEDULE_CLOCK_RETRY_MS : undefined;
    arm();
  }

  return {
    start() {
      if (running) return;
      running = true;
      maintenanceDueAtMs = now();
      retryNotBeforeMs = undefined;
      // Subscribed before the boot tick, so its claims reach the hook too.
      unsubscribe = [
        store.onClaimed(claimedNow),
        store.onWrite(arm),
        settings.onChange(arm),
      ];
      tick();
    },
    stop() {
      running = false;
      disarm();
      for (const off of unsubscribe) off();
      unsubscribe = [];
    },
    maintenanceDueAtMs: () => (running ? maintenanceDueAtMs : undefined),
  };
}

let production: ScheduleClock | undefined;

/**
 * Boot: start the one production clock, after delivery recovery. `claimed`
 * wakes the target's delivery for every occurrence claimed while it runs.
 */
export function startScheduleClock(
  options: Pick<ScheduleClockOptions, "claimed" | "claimedNewSession"> = {},
): void {
  production ??= createScheduleClock(options);
  production.start();
}

/** Shutdown: the clock claims nothing more in this process. */
export function stopScheduleClock(): void {
  production?.stop();
}

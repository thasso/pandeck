/**
 * Turn-result alerts wait until the session is REALLY idle (`docs/notifications.md`).
 *
 * A run completing is not the session finishing: its idle edge drains queued
 * work at once (steering, peer replies, background-work wakes, scheduled
 * prompts) and runs auto-approvals whose outcomes become the next turn. Pushing
 * on each completion therefore buzzed once per turn of a chain the user never
 * had to touch. This gate HOLDS the alert a completion earned and sends it only
 * after the session has shown no activity for {@link IDLE_ALERT_GRACE_MS}:
 *
 * - A held alert always has a timer. Run starts, completions and closed turns
 *   (synthetic host commands included) only refresh its quiet window; a missed
 *   event can delay an alert, never strand it.
 * - HARD busy — a run, a delivery pass, an executing auto-approval — always
 *   waits: it is the chain still working. SOFT busy — delivery owed, an
 *   auto-approval not yet executing, awaited background work — waits up to the
 *   `notificationBackgroundHoldMinutes` cap. Awaited background work at the
 *   cap is announced as still waiting. Service work never holds.
 * - The chain carries one alert; a failure in it is never downgraded.
 * - A session someone is looking at in a visible, focused window drops its
 *   alert: they saw it. So do a Stop, deletion, and a block alert.
 * - Shutdown and reload flush held alerts (`flush`): a chain that resumes on
 *   boot is dropped (its resumed turn alerts), one parked on background work
 *   waits for the background drain, and a settled one goes out before exit.
 *
 * Only the turn-result alert is gated. Block alerts stay immediate.
 */
import type { AgentStopReason } from "@assistant/shared/session";
import type { AppWebPushNotification } from "./webPush.ts";

export const IDLE_ALERT_GRACE_MS = 5_000;
/** How often a shutdown flush re-checks chains it is waiting on. */
const FLUSH_POLL_MS = 250;

/** One awaited background item still running for the session. */
export interface AwaitedBackgroundWork {
  label: string;
}

export interface IdleAlertHost {
  /** The session still exists and is not deleted. */
  exists(sessionId: string): boolean;
  /** HARD: a provider run or synthetic turn is in flight. */
  running(sessionId: string): boolean;
  /** HARD: a delivery pass (auto-approvals included) is queued or running. */
  deliveryInFlight(sessionId: string): boolean;
  /** HARD: an auto-approved card is executing right now. */
  autoApprovalExecuting(sessionId: string): boolean;
  /** SOFT: a delivery lane owes a turn it may still take. */
  deliveryOwed(sessionId: string): boolean;
  /** SOFT: an auto-approved card waits for its idle-edge execution. */
  autoApprovalPending(sessionId: string): boolean;
  /** SOFT: awaited (not service) background work still running. */
  awaitedBackgroundWork(sessionId: string): AwaitedBackgroundWork[];
  /** Someone has this session open in a visible, focused window. */
  attended(sessionId: string): boolean;
  /** The soft-busy cap, read fresh so a Settings edit applies at once. */
  backgroundHoldMs(): number;
  send(notification: AppWebPushNotification): Promise<void>;
}

/** What a completion asks the gate to deliver once the session settles. */
export interface HeldAlert {
  notification: AppWebPushNotification;
  failed: boolean;
  /** The alert to send instead when the background hold cap runs out. */
  waiting(label: string): AppWebPushNotification;
}

interface Pending extends HeldAlert {
  /** The latest completion in the chain; the soft-busy cap counts from it. */
  completedAt: number;
  /** The last activity observed; the quiet window counts from it. */
  activeAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer),
};

function warn(err: unknown): void {
  console.warn(
    "[web-push] idle alert delivery failed:",
    err instanceof Error ? err.message : String(err),
  );
}

export function createIdleAlertGate(host: IdleAlertHost, clock = systemClock) {
  const pending = new Map<string, Pending>();

  function disarm(entry: Pending): void {
    if (entry.timer !== undefined) clock.clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  function arm(sessionId: string, entry: Pending, ms: number): void {
    disarm(entry);
    entry.timer = clock.setTimeout(
      () => {
        entry.timer = undefined;
        evaluate(sessionId, entry);
      },
      Math.max(0, ms),
    );
  }

  function drop(sessionId: string): void {
    const entry = pending.get(sessionId);
    if (!entry) return;
    disarm(entry);
    pending.delete(sessionId);
  }

  /** Activity: the quiet window starts over. */
  function touch(sessionId: string): void {
    const entry = pending.get(sessionId);
    if (!entry) return;
    entry.activeAt = clock.now();
    arm(sessionId, entry, IDLE_ALERT_GRACE_MS);
  }

  function hardBusy(sessionId: string): boolean {
    return (
      host.running(sessionId) ||
      host.deliveryInFlight(sessionId) ||
      host.autoApprovalExecuting(sessionId)
    );
  }

  function softBusy(sessionId: string): boolean {
    return host.deliveryOwed(sessionId) || host.autoApprovalPending(sessionId);
  }

  function evaluate(sessionId: string, entry: Pending): void {
    // A newer completion replaced this entry, or something cleared it.
    if (pending.get(sessionId) !== entry) return;
    const now = clock.now();
    if (hardBusy(sessionId)) {
      entry.activeAt = now;
      arm(sessionId, entry, IDLE_ALERT_GRACE_MS);
      return;
    }
    const quietFor = now - entry.activeAt;
    if (quietFor < IDLE_ALERT_GRACE_MS) {
      arm(sessionId, entry, IDLE_ALERT_GRACE_MS - quietFor);
      return;
    }
    const capReached = now - entry.completedAt >= host.backgroundHoldMs();
    const background = host.awaitedBackgroundWork(sessionId);
    if (!capReached && (softBusy(sessionId) || background.length > 0)) {
      arm(sessionId, entry, IDLE_ALERT_GRACE_MS);
      return;
    }
    pending.delete(sessionId);
    if (!host.exists(sessionId) || host.attended(sessionId)) return;
    const waitingOn = background[0];
    host
      .send(waitingOn ? entry.waiting(waitingOn.label) : entry.notification)
      .catch(warn);
  }

  return {
    /** A completion earned an alert: hold it until the session settles. */
    hold(sessionId: string, alert: HeldAlert): void {
      const previous = pending.get(sessionId);
      if (previous) disarm(previous);
      const keepFailure = previous?.failed === true && !alert.failed;
      const now = clock.now();
      const entry: Pending = {
        ...(keepFailure ? previous : alert),
        completedAt: now,
        activeAt: now,
        timer: undefined,
      };
      pending.set(sessionId, entry);
      arm(sessionId, entry, IDLE_ALERT_GRACE_MS);
    },
    /** Every run start: the chain continues. */
    runStarted(sessionId: string): void {
      touch(sessionId);
    },
    /**
     * Every turn close, synthetic host commands included, which end without a
     * provider completion. It awards nothing; it only marks activity.
     */
    turnClosed(sessionId: string): void {
      touch(sessionId);
    },
    /**
     * Every provider run completion, before {@link hold} is offered one. One
     * that earns nothing still ends a link of the chain; an aborted one is the
     * user present and acting, so whatever was held is moot.
     */
    runCompleted(sessionId: string, stopReason: AgentStopReason): void {
      if (stopReason === "aborted") {
        drop(sessionId);
        return;
      }
      const entry = pending.get(sessionId);
      if (!entry) return;
      entry.completedAt = clock.now();
      touch(sessionId);
    },
    /** The user pressed Stop, whether or not a run was still live to abort. */
    stopped(sessionId: string): void {
      drop(sessionId);
    },
    /** A block alert went out: it is the one alert for this wait. */
    blocked(sessionId: string): void {
      drop(sessionId);
    },
    /**
     * Reload or shutdown. A held chain goes one of three ways:
     *
     * - It RESUMES after the restart: owed delivery and auto-approvals are
     *   durable rows delivered on boot, and that turn earns its own alert. The
     *   held one is dropped, never sent as "finished" for work still going.
     *   An executing auto-approval is waited out first, within the timeout.
     * - It is parked on awaited background work, which the background drain
     *   (running beside this one) lets finish or stops, and which does NOT
     *   wake the session after a restart. Wait for that drain, then send; work
     *   still active at the timeout is announced as still waiting.
     * - It is settled: send it now.
     *
     * Bounded, so neither a stuck drain nor a slow push service holds the exit.
     */
    async flush(timeoutMs: number): Promise<void> {
      const deadline = clock.now() + timeoutMs;
      for (const entry of pending.values()) disarm(entry);
      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          clock.setTimeout(resolve, ms);
        });
      const unsettled = () =>
        [...pending.keys()].some(
          (id) =>
            hardBusy(id) ||
            (!softBusy(id) && host.awaitedBackgroundWork(id).length > 0),
        );
      while (clock.now() < deadline && unsettled())
        await sleep(Math.min(FLUSH_POLL_MS, deadline - clock.now()));
      const sends: Promise<void>[] = [];
      for (const [id, entry] of [...pending]) {
        pending.delete(id);
        disarm(entry);
        if (hardBusy(id) || softBusy(id)) continue;
        if (!host.exists(id) || host.attended(id)) continue;
        const waitingOn = host.awaitedBackgroundWork(id)[0];
        sends.push(
          host
            .send(
              waitingOn ? entry.waiting(waitingOn.label) : entry.notification,
            )
            .catch(warn),
        );
      }
      const left = Math.max(0, deadline - clock.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(sends),
        new Promise<void>((resolve) => {
          timer = clock.setTimeout(resolve, left);
        }),
      ]);
      if (timer !== undefined) clock.clearTimeout(timer);
    },
    /**
     * The session is mid-chain: running, about to run, or parked on awaited
     * background work. Its own idle alert will report the outcome, so an
     * outside alert about the same work (CI concluding) would be a second one.
     */
    busy(sessionId: string): boolean {
      return (
        hardBusy(sessionId) ||
        softBusy(sessionId) ||
        host.awaitedBackgroundWork(sessionId).length > 0
      );
    },
    /** Whether a held alert waits on this session (tests, diagnostics). */
    holds(sessionId: string): boolean {
      return pending.has(sessionId);
    },
    clear(): void {
      for (const entry of pending.values()) disarm(entry);
      pending.clear();
    },
  };
}

export type IdleAlertGate = ReturnType<typeof createIdleAlertGate>;

/**
 * The process gate, installed at boot (`index.ts`). Until then — and in unit
 * tests that never boot — a held alert is delivered at once, which is the old
 * behavior and the safe failure: never zero alerts.
 */
let gate: IdleAlertGate | null = null;

export function installIdleAlertGate(next: IdleAlertGate | null): void {
  gate?.clear();
  gate = next;
}

export function idleAlertGate(): IdleAlertGate | null {
  return gate;
}

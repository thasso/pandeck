/**
 * Turn-result alerts wait until the session is REALLY idle (`docs/notifications.md`).
 *
 * A run completing is not the session finishing: its idle edge drains queued
 * work at once (steering, peer replies, background-work wakes, scheduled
 * prompts) and runs auto-approvals whose outcomes become the next turn. Pushing
 * on each completion therefore buzzed once per turn of a chain the user never
 * had to touch. This gate HOLDS the alert a completion earned and sends it only
 * after the session has stayed quiet for {@link IDLE_ALERT_GRACE_MS}:
 *
 * - A later run starting pauses the gate; the held alert carries forward, so a
 *   chain of turns ends in ONE alert. A failure anywhere in the chain is never
 *   downgraded by a later success.
 * - Delivery still owed or in flight, and auto-approvals still pending, are
 *   busy: they are about to become a turn.
 * - Awaited background work holds the alert until its wake-up turn ends, up to
 *   the `notificationBackgroundHoldMinutes` cap. At the cap the alert goes out
 *   anyway, worded as waiting on that work. Service work never holds.
 * - A session someone is looking at in a visible, focused window drops its
 *   alert: they saw it.
 * - A block alert (approval, question) supersedes whatever is held.
 *
 * Only the turn-result alert is gated. Block alerts stay immediate.
 */
import type { AgentStopReason } from "@assistant/shared/session";
import type { AppWebPushNotification } from "./webPush.ts";

export const IDLE_ALERT_GRACE_MS = 5_000;

/** One awaited background item still running for the session. */
export interface AwaitedBackgroundWork {
  label: string;
}

export interface IdleAlertHost {
  /** The session still exists and is not deleted. */
  exists(sessionId: string): boolean;
  /** A provider run is in flight. */
  running(sessionId: string): boolean;
  /** Queued delivery is in flight or owed: it is about to become a turn. */
  deliveryPending(sessionId: string): boolean;
  /** An auto-approved card has not finished executing. */
  autoApprovalPending(sessionId: string): boolean;
  /** Awaited (not service) background work still running. */
  awaitedBackgroundWork(sessionId: string): AwaitedBackgroundWork[];
  /** Someone has this session open in a visible, focused window. */
  attended(sessionId: string): boolean;
  /** The background hold cap, read fresh so a Settings edit applies at once. */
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
  /** The latest completion in the chain; the background cap counts from it. */
  completedAt: number;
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

export function createIdleAlertGate(host: IdleAlertHost, clock = systemClock) {
  const pending = new Map<string, Pending>();

  function disarm(entry: Pending): void {
    if (entry.timer !== undefined) clock.clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  function arm(sessionId: string, entry: Pending, ms: number): void {
    disarm(entry);
    entry.timer = clock.setTimeout(() => {
      entry.timer = undefined;
      void evaluate(sessionId, entry);
    }, ms);
  }

  function drop(sessionId: string): void {
    const entry = pending.get(sessionId);
    if (!entry) return;
    disarm(entry);
    pending.delete(sessionId);
  }

  async function deliver(
    sessionId: string,
    notification: AppWebPushNotification,
  ): Promise<void> {
    pending.delete(sessionId);
    try {
      await host.send(notification);
    } catch (err) {
      console.warn(
        "[web-push] idle alert delivery failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async function evaluate(sessionId: string, entry: Pending): Promise<void> {
    // A newer completion replaced this entry, or a block/abort cleared it.
    if (pending.get(sessionId) !== entry) return;
    // The next completion re-arms; nothing to decide while a run is live.
    if (host.running(sessionId)) return;
    const elapsed = clock.now() - entry.completedAt;
    const cap = host.backgroundHoldMs();
    const capReached = elapsed >= cap;
    if (
      !capReached &&
      (host.deliveryPending(sessionId) || host.autoApprovalPending(sessionId))
    ) {
      arm(sessionId, entry, IDLE_ALERT_GRACE_MS);
      return;
    }
    const background = host.awaitedBackgroundWork(sessionId);
    if (background.length > 0 && !capReached) {
      // Its wake-up turn will carry the alert forward. Check again at the cap.
      arm(sessionId, entry, cap - elapsed);
      return;
    }
    if (!host.exists(sessionId) || host.attended(sessionId)) {
      pending.delete(sessionId);
      return;
    }
    const waitingOn = background[0];
    await deliver(
      sessionId,
      waitingOn ? entry.waiting(waitingOn.label) : entry.notification,
    );
  }

  return {
    /** A completion earned an alert: hold it until the session settles. */
    hold(sessionId: string, alert: HeldAlert): void {
      const previous = pending.get(sessionId);
      if (previous) disarm(previous);
      const keepFailure = previous?.failed === true && !alert.failed;
      const entry: Pending = {
        ...(keepFailure ? previous : alert),
        completedAt: clock.now(),
        timer: undefined,
      };
      pending.set(sessionId, entry);
      arm(sessionId, entry, IDLE_ALERT_GRACE_MS);
    },
    /** Every run start: the chain continues, so the held alert waits. */
    runStarted(sessionId: string): void {
      const entry = pending.get(sessionId);
      if (entry) disarm(entry);
    },
    /**
     * Every run completion, before {@link hold} is offered one. A completion
     * that earns nothing still ends a link of the chain; a Stop is the user
     * present and acting, so whatever was held is moot.
     */
    runCompleted(sessionId: string, stopReason: AgentStopReason): void {
      if (stopReason === "aborted") {
        drop(sessionId);
        return;
      }
      const entry = pending.get(sessionId);
      if (!entry) return;
      entry.completedAt = clock.now();
      arm(sessionId, entry, IDLE_ALERT_GRACE_MS);
    },
    /** A block alert went out: it is the one alert for this wait. */
    blocked(sessionId: string): void {
      drop(sessionId);
    },
    /** The session is gone. */
    forget(sessionId: string): void {
      drop(sessionId);
    },
    /**
     * The session is mid-chain: running, about to run, or parked on awaited
     * background work. Its own idle alert will report the outcome, so an
     * outside alert about the same work (CI concluding) would be a second one.
     */
    busy(sessionId: string): boolean {
      return (
        host.running(sessionId) ||
        host.deliveryPending(sessionId) ||
        host.autoApprovalPending(sessionId) ||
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

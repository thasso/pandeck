import type {
  CoderActivityStatus,
  CoderAppStatus,
  CoderReportFailure,
  InstanceActivityReasons,
  ServerMessage,
} from "@assistant/shared";
import type { CODER_APP_STATUS } from "../config.ts";
import { readInstanceActivity } from "../instanceActivity.ts";
import { sessionRuntime } from "../session/runtimeInstance.ts";
import { updateAppStatus } from "./agentSocket.ts";

const SAMPLE_MS = 30_000;
const RENEW_MS = 10 * 60_000;
const FIRST_RETRY_MS = 15_000;
type Config = typeof CODER_APP_STATUS;

function reportMessage(
  state: CoderAppStatus,
  reasons: InstanceActivityReasons,
) {
  if (state === "idle") return "Pandeck idle";
  const counts = [
    [reasons.turns, "turn"],
    [reasons.backgroundJobs, "background job"],
    [reasons.monitors, "monitor"],
    [reasons.watches, "Watch", "Watches"],
  ] as const;
  const detail = counts
    .filter(([count]) => count > 0)
    .map(
      ([count, label, plural]) =>
        `${count} ${count === 1 ? label : (plural ?? `${label}s`)}`,
    )
    .join(", ");
  return `Pandeck working: ${detail}`;
}

export function startCoderActivityReporter({
  config,
  read,
  subscribe,
  publish,
  send = updateAppStatus,
}: {
  config: Config;
  read: () => ReturnType<typeof readInstanceActivity>;
  subscribe: (sample: () => void) => () => void;
  publish: (status: CoderActivityStatus) => void;
  send?: typeof updateAppStatus;
}): (() => void) | undefined {
  if (!config) return undefined;
  const { slug, socketPath } = config;
  let announced: CoderActivityStatus | undefined;
  let report: CoderActivityStatus["report"] = { state: "pending" };
  let lastReportedAt: number | undefined;
  let inFlight = false;
  let stopped = false;
  let lastAttempted: CoderAppStatus | undefined;
  let nextAttempt = 0;
  let retryMs = FIRST_RETRY_MS;
  let wakeup: ReturnType<typeof setTimeout> | undefined;

  function announce(next: CoderActivityStatus): void {
    const prior = announced;
    if (
      prior?.report === next.report &&
      prior.stale === next.stale &&
      prior.busy === next.busy &&
      prior.reasons.turns === next.reasons.turns &&
      prior.reasons.backgroundJobs === next.reasons.backgroundJobs &&
      prior.reasons.monitors === next.reasons.monitors &&
      prior.reasons.watches === next.reasons.watches
    )
      return;
    announced = next;
    publish(next);
  }

  function clearWakeup(): void {
    clearTimeout(wakeup);
    wakeup = undefined;
  }

  async function reportToCoder(
    state: CoderAppStatus,
    reasons: InstanceActivityReasons,
  ): Promise<void> {
    clearWakeup();
    if (lastAttempted !== state) retryMs = FIRST_RETRY_MS;
    lastAttempted = state;
    inFlight = true;
    let error: CoderReportFailure | undefined;
    try {
      error = await send({
        slug,
        socketPath,
        state,
        message: reportMessage(state, reasons),
      });
    } catch {
      error = "unavailable";
    }
    if (stopped) return;
    inFlight = false;
    const at = Date.now();
    if (error) {
      report = {
        state: "failed",
        error,
        at,
        ...(lastReportedAt === undefined ? {} : { lastReportedAt }),
      };
      nextAttempt = performance.now() + retryMs;
      retryMs = Math.min(retryMs * 2, RENEW_MS);
    } else {
      lastReportedAt = at;
      report = { state: "reported", as: state, at };
      nextAttempt =
        state === "working" ? performance.now() + RENEW_MS : Infinity;
      retryMs = FIRST_RETRY_MS;
    }
    // Re-read after the call. A turn, job or Watch can change during I/O.
    sample();
  }

  function sample(): void {
    if (stopped) return;
    let activity: ReturnType<typeof readInstanceActivity>;
    try {
      activity = read();
    } catch {
      // A store failure is not evidence of idleness. Keep the last sample (if
      // any), mark it stale, and wait for an event or the next 30s sample.
      clearWakeup();
      if (announced) announce({ ...announced, stale: true, report });
      return;
    }
    announce({ ...activity, report });
    if (inFlight) return;
    const desired = activity.busy ? "working" : "idle";
    const remaining = nextAttempt - performance.now();
    if (desired !== lastAttempted || remaining <= 0) {
      void reportToCoder(desired, activity.reasons);
    } else if (Number.isFinite(remaining) && wakeup === undefined) {
      wakeup = setTimeout(() => {
        wakeup = undefined;
        sample();
      }, remaining);
      wakeup.unref();
    }
  }

  const unsubscribe = subscribe(sample);
  const interval = setInterval(sample, SAMPLE_MS);
  interval.unref();
  sample();
  return () => {
    stopped = true;
    unsubscribe();
    clearInterval(interval);
    clearWakeup();
  };
}

let announced: CoderActivityStatus | undefined;
let broadcast: ((message: ServerMessage) => void) | undefined;

export function setCoderActivityBroadcaster(
  send: (message: ServerMessage) => void,
): void {
  broadcast = send;
}

export function followCoderActivity(
  config: Config,
  runningTurns: () => number,
  send = updateAppStatus,
): (() => void) | undefined {
  const stop = startCoderActivityReporter({
    config,
    read: () => readInstanceActivity({ now: Date.now(), runningTurns }),
    subscribe: (sample) =>
      sessionRuntime.subscribeEvents((_sessionId, event) => {
        if (event.type === "runStateChanged") sample();
      }),
    publish: (status) => {
      announced = status;
      broadcast?.({ type: "coderActivity", status });
    },
    send,
  });
  if (!stop) return undefined;
  return () => {
    stop();
    announced = undefined;
  };
}

export function sendCoderActivityTo(connection: {
  send: (message: ServerMessage) => void;
}): void {
  if (announced) connection.send({ type: "coderActivity", status: announced });
}

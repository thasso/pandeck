import type { ScheduleWakeSnapshot } from "./scheduleWakePublisher.ts";

const IDLE_MS = 5 * 60_000;
const IMMINENT_MS = 10 * 60_000;
const SAMPLE_MS = 30_000;

type Subscribe = (listener: () => void) => () => void;
type Authority = Extract<
  NonNullable<ScheduleWakeSnapshot["connection"]>,
  { release: unknown }
>;

function unrefTimeout(delay: number, fire: () => void): () => void {
  const timer = setTimeout(fire, delay);
  timer.unref();
  return () => clearTimeout(timer);
}

/** Release only a current gateway-owned build, after one continuous idle window. */
export function createScheduledRelease({
  store,
  readActivity,
  onSettingsChange,
  onWorkChange,
  onTurnChange,
  log,
  now = Date.now,
  elapsed = () => performance.now(),
  after = unrefTimeout,
}: {
  store: {
    paused(): boolean;
    earliestDueAtMs(): number | undefined;
    claimedOccurrences(): readonly unknown[];
    onWrite: Subscribe;
  };
  readActivity: (now: number) => { busy: boolean };
  onSettingsChange: Subscribe;
  onWorkChange: Subscribe;
  onTurnChange: Subscribe;
  log: (diagnostic: string) => void;
  now?: () => number;
  elapsed?: () => number;
  after?: (delay: number, fire: () => void) => () => void;
}) {
  let off: (() => void)[] = [];
  let started = false;
  let stopped = false;
  let terminal = false;
  let firstBuild: Authority["scheduledStart"] | undefined;
  let receipt: Authority | undefined;
  let idleSince: number | undefined;
  let timer: { cancel: () => void } | undefined;

  function cancelTimer(): void {
    const previous = timer;
    timer = undefined;
    previous?.cancel();
  }

  function idle(dueAtMs: number, wall: number): boolean {
    try {
      if (readActivity(wall).busy || wall < dueAtMs) return false;
      if (store.claimedOccurrences().length > 0) return false;
      if (store.paused()) return true;
      const next = store.earliestDueAtMs();
      return (
        next === undefined ||
        (Number.isSafeInteger(next) && next > wall + IMMINENT_MS)
      );
    } catch {
      return false;
    }
  }

  async function send(authority: Authority): Promise<void> {
    // Any answer or failure is terminal. A timeout does not prove no stop.
    try {
      if (await authority.release()) return;
    } catch {
      // Logs never carry upstream replies or exceptions.
    }
    log("scheduleWake: release_not_confirmed");
  }

  function evaluate(timerFired = false): void {
    cancelTimer();
    const current = receipt;
    if (!started || stopped || terminal || !current) return;
    const due = current.scheduledStart.dueAtMs;
    const wall = now();
    let delay = wall < due ? Math.min(SAMPLE_MS, due - wall) : SAMPLE_MS;
    if (!idle(due, wall)) idleSince = undefined;
    else {
      const at = elapsed();
      idleSince ??= at;
      const left = idleSince + IDLE_MS - at;
      // Edges take a synchronous sample but don't dispatch from a store writer,
      // an observer, or a link callback. Only a current timer can dispatch.
      if (timerFired && left <= 0) {
        if (idle(due, now()) && receipt === current && !stopped && !terminal) {
          terminal = true;
          void send(current);
          return;
        }
        idleSince = undefined;
      } else delay = Math.min(delay, Math.max(1, left));
    }
    if (stopped || terminal || receipt !== current) return;
    const next = {
      cancel: after(delay, () => {
        if (timer === next) evaluate(true);
      }),
    };
    timer = next;
  }

  return {
    update({ attendedThisBoot, connection }: ScheduleWakeSnapshot): void {
      if (stopped || terminal) return;
      const start = connection?.scheduledStart;
      if (attendedThisBoot || start?.attended) terminal = true;
      else if (start) {
        if (
          firstBuild &&
          (firstBuild.buildId !== start.buildId ||
            firstBuild.dueAtMs !== start.dueAtMs)
        ) {
          terminal = true;
          log("scheduleWake: release_receipt_changed");
        } else firstBuild ??= start;
      }
      if (!start || receipt?.generation !== connection.generation)
        idleSince = undefined;
      receipt =
        !terminal && connection?.scheduledStart ? connection : undefined;
      evaluate();
    },
    start(): void {
      if (started || stopped) return;
      started = true;
      const sample = () => evaluate();
      off = [
        store.onWrite(sample),
        onSettingsChange(sample),
        onWorkChange(sample),
        onTurnChange(() => {
          // Any turn edge invalidates elapsed idle, even if its busy state is
          // no longer observable by the time the runtime notifies us.
          idleSince = undefined;
          sample();
        }),
      ];
      sample();
    },
    stop(): void {
      stopped = true;
      cancelTimer();
      receipt = undefined;
      for (const unsubscribe of off) unsubscribe();
      off = [];
    },
  };
}

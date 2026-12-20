import {
  GoogleAnswerError,
  GoogleFileTooLargeError,
  GoogleHttpError,
  type GoogleReadContext,
  GoogleReadRefusal,
  GoogleTooLargeError,
  isInsufficientScope,
} from "./googleApi.ts";
import {
  findMeetRecordsForCalendarEvent,
  type MeetRecordForCalendarEvent,
} from "./googleWorkspaceLinking.ts";

export const CALENDAR_MEET_CONCURRENCY = 4;
export const CALENDAR_MEET_LOOKAHEAD = 4;
export const CALENDAR_MEET_CHAIN_REQUESTS = 100;
export const CALENDAR_PAGE_REQUEST_RESERVE = 50;
export const CALENDAR_MEET_START_BUDGET_MS = 60_000;
export const CALENDAR_MEET_CUTOFF_MS = 90_000;
export const CALENDAR_PAGE_FINISH_MS = 15_000;

export class CalendarChainStop extends Error {
  constructor(readonly reason: "allotment" | "cutoff" | "close") {
    super(`Meet chain stop: ${reason}`);
    this.name = "CalendarChainStop";
  }
}

export function chainContext(
  ctx: GoogleReadContext,
  { allotment, controller }: { allotment: number; controller: AbortController },
) {
  const { signal: call, policy: parent } = ctx;
  let used = 0;
  function isLocalStop(err: unknown): boolean {
    if (call?.aborted || !controller.signal.aborted) return false;
    if (
      err instanceof GoogleHttpError ||
      err instanceof GoogleAnswerError ||
      err instanceof GoogleTooLargeError ||
      err instanceof GoogleFileTooLargeError ||
      err instanceof GoogleReadRefusal ||
      isInsufficientScope(err)
    )
      return false;
    const reason: unknown = controller.signal.reason;
    if (err === reason || err instanceof CalendarChainStop) return true;
    if (!err || typeof err !== "object") return false;
    const { cause, name } = err as { cause?: unknown; name?: unknown };
    return cause === reason || name === "AbortError";
  }
  const context: GoogleReadContext = {
    ...ctx,
    signal: call
      ? AbortSignal.any([call, controller.signal])
      : controller.signal,
    policy: {
      ...parent,
      beforeRequest(signal) {
        call?.throwIfAborted();
        controller.signal.throwIfAborted();
        if (used >= allotment) {
          const stop = new CalendarChainStop("allotment");
          controller.abort(stop);
          throw stop;
        }
        parent.beforeRequest(signal);
        used++;
      },
      afterFailure(err) {
        if (!isLocalStop(err)) parent.afterFailure(err);
      },
      isTerminal(err) {
        return !!call?.aborted || isLocalStop(err) || parent.isTerminal(err);
      },
    },
  };
  return { context, isLocalStop, used: () => used };
}

/**
 * Why an event's Meet details did not load: a start refusal (`start_budget`,
 * `cutoff`, `reservation`) or a running chain's local stop (`allotment`,
 * `cutoff`). `closed` covers a close, a fatal error or the call's abort, none
 * of which leaves a page to publish.
 */
export type MeetNotLoadedCause =
  "start_budget" | "cutoff" | "reservation" | "allotment" | "closed";

type MeetOutcome =
  | { kind: "enriched"; meetRecords: MeetRecordForCalendarEvent[] }
  | { kind: "notLoaded"; cause: MeetNotLoadedCause };

type Settlement = MeetOutcome | { kind: "error"; error: unknown };
const notLoaded = (cause: MeetNotLoadedCause): MeetOutcome => ({
  kind: "notLoaded",
  cause,
});
const STOP_CAUSE: Record<CalendarChainStop["reason"], MeetNotLoadedCause> = {
  allotment: "allotment",
  cutoff: "cutoff",
  close: "closed",
};

/**
 * The chains of one card read, for its log line (Task-1693). Every started
 * chain settles as exactly one of completed, stopped or failed; `discarded`
 * overlaps them: started chains whose event is not on the page.
 */
export interface CalendarMeetChainStats {
  started: number;
  completed: number;
  stopped: number;
  failed: number;
  discarded: number;
  peak: number;
  /** Requests the chains sent; `maxChainRequests` is the most one chain sent. */
  meetRequests: number;
  maxChainRequests: number;
}

type ChainEvent = Parameters<
  typeof findMeetRecordsForCalendarEvent
>[0]["event"];
type Offer = {
  event: ChainEvent;
  settled: Promise<Settlement>;
  settle(outcome: Settlement): void;
};

type Running = ReturnType<typeof chainContext> & {
  controller: AbortController;
  done: Promise<void>;
};

export type CalendarMeetTimers = {
  setTimeout(
    callback: () => void,
    delayMs: number,
  ): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};

/** Offers are in event order; only delivered outcomes advance the window. */
export function createMeetChains(
  ctx: GoogleReadContext,
  options: {
    includeArtifacts: boolean;
    concurrency: number;
    lookahead: number;
    allotment: number;
    reserve: number;
    startBudgetMs: number;
    cutoffAt: number;
    now: () => number;
    timers: CalendarMeetTimers;
    start: number;
  },
) {
  const {
    concurrency,
    lookahead,
    reserve,
    startBudgetMs,
    cutoffAt,
    now,
    timers,
    start,
  } = options;
  const allotment = Number.isFinite(ctx.policy.requestsRemaining())
    ? options.allotment
    : Infinity;
  const offers = new Map<number, Offer>();
  const running = new Map<number, Running>();
  let next = 0;
  let nextStart = 0;
  let closed = false;
  let fatal: { error: unknown } | undefined;
  let closing: Promise<{ error: unknown } | undefined> | undefined;
  // Counts only: never read by scheduling.
  const counts = { started: 0, completed: 0, stopped: 0, failed: 0, peak: 0 };
  const chainUse = new Map<number, () => number>();

  function stopRunning(reason: "cutoff" | "close") {
    for (const { controller } of running.values()) {
      if (!controller.signal.aborted)
        controller.abort(new CalendarChainStop(reason));
    }
  }

  const cutoff = timers.setTimeout(
    () => stopRunning("cutoff"),
    Math.max(0, cutoffAt - now()),
  );

  function canReserve() {
    if (allotment === Infinity) return true;
    let free = ctx.policy.requestsRemaining();
    for (const chain of running.values()) free -= allotment - chain.used();
    return free >= allotment + reserve;
  }

  /** The first refusal in check order; `canReserve` only after the rest. */
  function refusal(time: number): MeetNotLoadedCause | undefined {
    if (closed || fatal || ctx.signal?.aborted) return "closed";
    if (time - start >= startBudgetMs) return "start_budget";
    if (time >= cutoffAt) return "cutoff";
    if (!canReserve()) return "reservation";
    return undefined;
  }

  function pump() {
    while (nextStart < next + lookahead && running.size < concurrency) {
      const offer = offers.get(nextStart);
      if (!offer) break;
      const i = nextStart++;
      const refused = refusal(now());
      if (refused) {
        offer.settle(notLoaded(refused));
        continue;
      }
      const controller = new AbortController();
      const wrapped = chainContext(ctx, { allotment, controller });
      // Register before entering the chain, including its synchronous first request.
      const done = Promise.resolve().then(async () => {
        try {
          const meetRecords = await findMeetRecordsForCalendarEvent({
            ctx: wrapped.context,
            event: offer.event,
            includeParticipants: true,
            includeParticipantSessions: true,
            includeArtifacts: options.includeArtifacts,
          });
          if (ctx.signal?.aborted) fatal ??= { error: ctx.signal.reason };
          counts.completed++;
          offer.settle({ kind: "enriched", meetRecords });
        } catch (error) {
          if (wrapped.isLocalStop(error)) {
            const stop: unknown = controller.signal.reason;
            counts.stopped++;
            offer.settle(
              notLoaded(
                stop instanceof CalendarChainStop
                  ? STOP_CAUSE[stop.reason]
                  : "closed",
              ),
            );
          } else {
            counts.failed++;
            if (ctx.signal?.aborted) fatal ??= { error: ctx.signal.reason };
            else if (ctx.policy.isTerminal(error)) fatal ??= { error };
            offer.settle({ kind: "error", error });
          }
        } finally {
          running.delete(i);
          pump();
        }
      });
      running.set(i, { ...wrapped, controller, done });
      counts.started++;
      counts.peak = Math.max(counts.peak, running.size);
      chainUse.set(i, wrapped.used);
    }
  }

  return {
    offer(i: number, event: ChainEvent) {
      let settle!: Offer["settle"];
      const settled = new Promise<Settlement>((resolve) => {
        settle = resolve;
      });
      offers.set(i, { event, settled, settle });
      pump();
    },
    async outcome(i: number): Promise<MeetOutcome> {
      const offer = offers.get(i);
      if (i !== next || !offer)
        throw new Error("Meet outcomes must be consumed in offered order.");
      const outcome = await offer.settled;
      offers.delete(i);
      next++;
      pump();
      if (outcome.kind === "error") throw outcome.error;
      return outcome;
    },
    close() {
      if (closing) return closing;
      closed = true;
      timers.clearTimeout(cutoff);
      stopRunning("close");
      for (const [i, offer] of offers)
        if (i >= nextStart) offer.settle(notLoaded("closed"));
      closing = Promise.all([...running.values()].map(({ done }) => done)).then(
        () => fatal,
      );
      return closing;
    },
    /** Read after `close()` settles; `admitted` is the page's event count. */
    stats(admitted: number): CalendarMeetChainStats {
      let discarded = 0;
      let meetRequests = 0;
      let maxChainRequests = 0;
      for (const [i, used] of chainUse) {
        if (i >= admitted) discarded++;
        meetRequests += used();
        maxChainRequests = Math.max(maxChainRequests, used());
      }
      return { ...counts, discarded, meetRequests, maxChainRequests };
    },
  };
}

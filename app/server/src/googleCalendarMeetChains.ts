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

type MeetOutcome =
  | { kind: "enriched"; meetRecords: MeetRecordForCalendarEvent[] }
  | { kind: "notLoaded" };

type Settlement = MeetOutcome | { kind: "error"; error: unknown };
const notLoaded: MeetOutcome = { kind: "notLoaded" };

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

  function pump() {
    while (nextStart < next + lookahead && running.size < concurrency) {
      const offer = offers.get(nextStart);
      if (!offer) break;
      const i = nextStart++;
      const time = now();
      if (
        closed ||
        fatal ||
        ctx.signal?.aborted ||
        time - start >= startBudgetMs ||
        time >= cutoffAt ||
        !canReserve()
      ) {
        offer.settle(notLoaded);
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
          offer.settle({ kind: "enriched", meetRecords });
        } catch (error) {
          if (wrapped.isLocalStop(error)) offer.settle(notLoaded);
          else {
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
        if (i >= nextStart) offer.settle(notLoaded);
      closing = Promise.all([...running.values()].map(({ done }) => done)).then(
        () => fatal,
      );
      return closing;
    },
  };
}

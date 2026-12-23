import type {
  CoderActivityStatus,
  CoderReportFailure,
  InstanceActivityReasons,
} from "@assistant/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  followCoderActivity,
  sendCoderActivityTo,
  startCoderActivityReporter,
} from "./coderActivityReporter.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";
import type { updateAppStatus } from "./agentSocket.ts";

const CONFIG = {
  slug: "pandeck",
  socketPath: "/tmp/synthetic-coder-agent.sock",
};
const NO_WORK: InstanceActivityReasons = {
  turns: 0,
  backgroundJobs: 0,
  monitors: 0,
  watches: 0,
};
const stops: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "Date",
      "performance",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  vi.setSystemTime(0);
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

function start({
  initial = NO_WORK,
  send = vi.fn<typeof updateAppStatus>().mockResolvedValue(undefined),
}: {
  initial?: InstanceActivityReasons;
  send?: ReturnType<typeof vi.fn<typeof updateAppStatus>>;
} = {}) {
  let reasons = initial;
  let readFails = false;
  let sample = () => {};
  const messages: CoderActivityStatus[] = [];
  const unsubscribe = vi.fn();
  const read = vi.fn(() => {
    if (readFails) throw new Error("synthetic store fault");
    return { busy: Object.values(reasons).some((n) => n > 0), reasons };
  });
  const stop = startCoderActivityReporter({
    config: CONFIG,
    read,
    subscribe: (listener) => {
      sample = listener;
      expect(read).not.toHaveBeenCalled();
      return unsubscribe;
    },
    publish: (message) => messages.push(message),
    send,
  })!;
  stops.push(stop);
  return {
    send,
    read,
    messages,
    unsubscribe,
    stop,
    states: () => send.mock.calls.map(([request]) => request.state),
    change(patch: Partial<InstanceActivityReasons>, emit = true) {
      reasons = { ...reasons, ...patch };
      if (emit) sample();
    },
    failRead(fail: boolean) {
      readFails = fail;
      sample();
    },
  };
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

test("unconfigured: no read, subscription, timers, calls, publication or replay", () => {
  const read = vi.fn();
  const subscribe = vi.fn();
  const publish = vi.fn();
  const send = vi.fn<typeof updateAppStatus>();
  const connection = { send: vi.fn() };
  expect(
    startCoderActivityReporter({
      config: undefined,
      read,
      subscribe,
      publish,
      send,
    }),
  ).toBeUndefined();
  expect(followCoderActivity(undefined, read, send)).toBeUndefined();
  sendCoderActivityTo(connection);
  expect(read).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(connection.send).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("a quiet live turn renews every ten minutes; idle reports once and stays quiet", async () => {
  const reporter = start({ initial: { ...NO_WORK, turns: 1 } });
  await tick(0);
  expect(reporter.messages[0]?.report).toEqual({ state: "pending" });
  expect(reporter.states()).toEqual(["working"]);
  await tick(599_999);
  expect(reporter.states()).toEqual(["working"]);
  await tick(1);
  expect(reporter.states()).toEqual(["working", "working"]);
  expect(reporter.messages.at(-1)?.report).toEqual({
    state: "reported",
    as: "working",
    at: 600_000,
  });
  await tick(55 * 60_000);
  expect(reporter.states()).toEqual(Array<string>(7).fill("working"));
  reporter.change({ turns: 0 });
  await tick(0);
  expect(reporter.states().slice(-2)).toEqual(["working", "idle"]);
  const messageCount = reporter.messages.length;
  await tick(120 * 60_000);
  expect(reporter.states()).toHaveLength(8);
  expect(reporter.messages).toHaveLength(messageCount);
});

test("background and Watch changes are caught at the next sample; counts alone do not write", async () => {
  const reporter = start();
  await tick(0);
  reporter.change({ watches: 2, backgroundJobs: 1, monitors: 1 }, false);
  await tick(29_999);
  expect(reporter.states()).toEqual(["idle"]);
  await tick(1);
  expect(reporter.states()).toEqual(["idle", "working"]);
  expect(reporter.send.mock.lastCall?.[0].message).toBe(
    "Pandeck working: 1 background job, 1 monitor, 2 Watches",
  );
  reporter.change({ watches: 0 }, false);
  await tick(30_000);
  expect(reporter.messages.at(-1)).toMatchObject({
    busy: true,
    reasons: { watches: 0, monitors: 1, backgroundJobs: 1 },
  });
  expect(reporter.states()).toEqual(["idle", "working"]);
  reporter.change({ backgroundJobs: 0, monitors: 0 }, false);
  await tick(30_000);
  expect(reporter.states()).toEqual(["idle", "working", "idle"]);
});

test("retries run on backoff, not sample boundaries, and recover the last outcome", async () => {
  const send = vi
    .fn<typeof updateAppStatus>()
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce("unavailable")
    .mockResolvedValueOnce("rejected")
    .mockResolvedValue(undefined);
  const reporter = start({ send });
  await tick(0);
  await tick(1_000);
  reporter.change({ turns: 1 });
  await tick(0);
  expect(reporter.messages.at(-1)?.report).toEqual({
    state: "failed",
    error: "unavailable",
    at: 1_000,
    lastReportedAt: 0,
  });
  await tick(14_999);
  expect(send).toHaveBeenCalledTimes(2);
  await tick(1);
  expect(reporter.messages.at(-1)?.report).toMatchObject({
    state: "failed",
    error: "rejected",
    at: 16_000,
  });
  await tick(29_999);
  expect(send).toHaveBeenCalledTimes(3);
  await tick(1);
  expect(reporter.messages.at(-1)?.report).toEqual({
    state: "reported",
    as: "working",
    at: 46_000,
  });
  expect(reporter.states()).toEqual(["idle", "working", "working", "working"]);
});

test("one in-flight call, then the latest state, even if it flipped twice", async () => {
  const pending = deferred<CoderReportFailure | undefined>();
  const send = vi
    .fn<typeof updateAppStatus>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(undefined);
  const reporter = start({ initial: { ...NO_WORK, turns: 1 }, send });
  reporter.change({ turns: 0 });
  reporter.change({ monitors: 1 });
  reporter.change({ monitors: 0 }, false);
  expect(reporter.states()).toEqual(["working"]);
  pending.resolve("timeout");
  await tick(0);
  expect(reporter.states()).toEqual(["working", "idle"]);
  expect(reporter.messages.at(-1)).toMatchObject({
    busy: false,
    report: { state: "reported", as: "idle" },
  });
});

test("a read fault is contained and cannot be reported as idle", async () => {
  const reporter = start({ initial: { ...NO_WORK, turns: 1 } });
  await tick(0);
  expect(() => reporter.failRead(true)).not.toThrow();
  reporter.change({ turns: 0 }, false);
  await tick(10 * 60_000);
  expect(reporter.states()).toEqual(["working"]);
  expect(reporter.messages.at(-1)).toMatchObject({
    busy: true,
    stale: true,
    reasons: { turns: 1 },
  });
  reporter.failRead(false);
  await tick(0);
  expect(reporter.states()).toEqual(["working", "idle"]);
  expect(reporter.messages.at(-1)?.stale).toBeUndefined();
});

test("both timers are unref'ed and stop detaches the observer", async () => {
  const fakeTimeout = globalThis.setTimeout;
  const fakeInterval = globalThis.setInterval;
  const refs: boolean[] = [];
  const timeout = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((...args) => {
      const timer = fakeTimeout(...args);
      const unref = timer.unref.bind(timer);
      vi.spyOn(timer, "unref").mockImplementation(() => {
        const result = unref();
        refs.push(timer.hasRef());
        return result;
      });
      return timer;
    });
  const interval = vi
    .spyOn(globalThis, "setInterval")
    .mockImplementation((...args) => {
      const timer = fakeInterval(...args);
      const unref = timer.unref.bind(timer);
      vi.spyOn(timer, "unref").mockImplementation(() => {
        const result = unref();
        refs.push(timer.hasRef());
        return result;
      });
      return timer;
    });
  try {
    const reporter = start({ initial: { ...NO_WORK, turns: 1 } });
    await tick(0);
    expect(refs).toEqual([false, false]);
    reporter.stop();
    expect(reporter.unsubscribe).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    timeout.mockRestore();
    interval.mockRestore();
  }
});

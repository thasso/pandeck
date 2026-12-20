import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EDGE_MAX_LIST_PAGES,
  edgeReadPolicy,
  GoogleAnswerError,
  GoogleFileTooLargeError,
  GoogleHttpError,
  GoogleReadRefusal,
  GoogleTooLargeError,
  googleGetJson,
} from "./googleApi.ts";
import {
  CALENDAR_MEET_CHAIN_REQUESTS,
  CALENDAR_MEET_CONCURRENCY,
  CALENDAR_MEET_HEADROOM_REQUESTS,
  CALENDAR_MEET_LOOKAHEAD,
  CALENDAR_PAGE_REQUEST_RESERVE,
  CalendarChainStop,
  chainContext,
  createMeetChains,
} from "./googleCalendarMeetChains.ts";
import { listMeetArtifactsForConferenceRecord } from "./googleMeetArtifacts.ts";
import {
  controlledClock,
  hold,
  meetRows,
  testContext,
} from "./test/googleCalendarChainFixtures.ts";
import {
  calendarRangeFake,
  fakeMeetCode,
} from "./test/googleCalendarRangeFake.ts";

const options = {
  includeArtifacts: true,
  concurrency: 4,
  lookahead: 4,
  ceiling: 100,
  reserve: 50,
  headroom: 30,
  startBudgetMs: 60_000,
  cutoffAt: 90_000,
  start: 0,
};

afterEach(() => vi.unstubAllGlobals());

describe("Meet chain scheduling", () => {
  it("keeps the window equal to concurrency and reserves a full edge listing", () => {
    expect(CALENDAR_MEET_CONCURRENCY).toBe(4);
    expect(CALENDAR_MEET_LOOKAHEAD).toBe(CALENDAR_MEET_CONCURRENCY);
    expect(CALENDAR_PAGE_REQUEST_RESERVE).toBeGreaterThanOrEqual(
      EDGE_MAX_LIST_PAGES,
    );
    expect(CALENDAR_MEET_CHAIN_REQUESTS).toBe(100);
    // The youngest chain can start on a fresh 600-request edge call even
    // after a timezone read and the first Calendar page.
    expect(
      CALENDAR_MEET_HEADROOM_REQUESTS * (CALENDAR_MEET_CONCURRENCY - 1) +
        CALENDAR_PAGE_REQUEST_RESERVE +
        2,
    ).toBeLessThan(600);
  });

  it("runs four local chains before any completes; consumes and refills in order", async () => {
    const rows = meetRows(6);
    const gate = hold();
    const fake = calendarRangeFake({ rows, gate: () => gate.promise });
    fake.install();
    const chains = createMeetChains(testContext(), {
      ...options,
      ...controlledClock(),
    });
    try {
      rows.forEach((row, i) => chains.offer(i, row));
      const first = chains.outcome(0);
      await vi.waitFor(() =>
        expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]),
      );
      expect(fake.inFlight).toBe(4);
      gate.resolve();
      expect(await first).toEqual({ kind: "enriched", meetRecords: [] });
      for (let i = 1; i < rows.length; i++)
        expect(await chains.outcome(i)).toEqual({
          kind: "enriched",
          meetRecords: [],
        });
      expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3", "e-4", "e-5"]);
      expect(fake.maxInFlight).toBe(4);
    } finally {
      expect(await chains.close()).toBeUndefined();
    }
  });

  it("does not consume a held outcome or refill from later settled chains", async () => {
    const rows = meetRows(6);
    const holdFirst = hold();
    const holdTail = hold();
    const fake = calendarRangeFake({
      rows,
      gate: async (url) => {
        const filter = url.searchParams.get("filter") ?? "";
        if (filter.includes("syn-thet-aac")) await holdFirst.promise;
        if (filter.includes("syn-thet-aec")) await holdTail.promise;
      },
    });
    fake.install();
    const chains = createMeetChains(testContext(), {
      ...options,
      ...controlledClock(),
    });
    try {
      rows.forEach((row, i) => chains.offer(i, row));
      const first = chains.outcome(0);
      await vi.waitFor(() => {
        expect(fake.meetLookups).toEqual(["e-1", "e-2", "e-3"]);
        expect(fake.inFlight).toBe(1);
      });
      expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]);
      holdFirst.resolve();
      expect((await first).kind).toBe("enriched");
      expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3", "e-4"]);
    } finally {
      expect(await chains.close()).toBeUndefined();
    }
    expect(fake.inFlight).toBe(0);
    expect(fake.started.length).toBeLessThanOrEqual(1 + 4);
  });

  it("refuses new starts at 60s and cuts running chains at 90s", async () => {
    const rows = meetRows(2);
    const gate = hold();
    const fake = calendarRangeFake({ rows, gate: () => gate.promise });
    fake.install();
    const clock = controlledClock();
    const chains = createMeetChains(testContext(), { ...options, ...clock });
    try {
      chains.offer(0, rows[0]!);
      const result = chains.outcome(0);
      await vi.waitFor(() => expect(fake.started).toEqual(["e-0"]));
      clock.advanceTo(60_000);
      chains.offer(1, rows[1]!);
      expect(fake.inFlight).toBe(1);
      clock.advanceTo(90_000);
      expect(await result).toEqual({ kind: "notLoaded", cause: "cutoff" });
      expect(await chains.outcome(1)).toEqual({
        kind: "notLoaded",
        cause: "start_budget",
      });
      expect(fake.started).toEqual(["e-0"]);
    } finally {
      expect(await chains.close()).toBeUndefined();
    }
    expect(fake.inFlight).toBe(0);
    expect(chains.stats(1)).toEqual({
      started: 1,
      completed: 0,
      stopped: 1,
      failed: 0,
      discarded: 0,
      peak: 1,
      meetRequests: 1,
      maxChainRequests: 1,
    });
    expect(chains.stats(0)).toMatchObject({ discarded: 1 });
  });

  it("admits a fourth edge start with 300 requests left", async () => {
    const rows = meetRows(4);
    const gate = hold();
    const fake = calendarRangeFake({ rows, gate: () => gate.promise });
    fake.install();
    const ctx = testContext(undefined, true);
    ctx.policy = edgeReadPolicy({
      signal: ctx.signal!,
      maxRequests: 300,
      describeFailure: () => "fixed error",
    });
    const chains = createMeetChains(ctx, {
      ...options,
      ...controlledClock(),
    });
    try {
      rows.forEach((row, i) => chains.offer(i, row));
      // The youngest start needs 50 + 3 × 30 left after its first request.
      await vi.waitFor(() =>
        expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]),
      );
      gate.resolve();
      for (let i = 0; i < rows.length; i++)
        expect(await chains.outcome(i)).toEqual({
          kind: "enriched",
          meetRecords: [],
        });
    } finally {
      expect(await chains.close()).toBeUndefined();
    }
    expect(chains.stats(4)).toMatchObject({
      started: 4,
      completed: 4,
      stopped: 0,
      peak: 4,
    });
    expect(ctx.policy.requestsRemaining()).toBe(296);
  });

  it("names a reservation refusal without changing the edge reservation", async () => {
    const rows = meetRows(2);
    const gate = hold();
    const fake = calendarRangeFake({ rows, gate: () => gate.promise });
    fake.install();
    const ctx = testContext(undefined, true);
    // 80 leaves 79 after a second start's first request, under its floor of
    // 50 + 1 × 30; the first start needs only 50.
    ctx.policy = edgeReadPolicy({
      signal: ctx.signal!,
      maxRequests: 80,
      describeFailure: () => "fixed error",
    });
    const chains = createMeetChains(ctx, {
      ...options,
      ...controlledClock(),
    });
    try {
      chains.offer(0, rows[0]!);
      chains.offer(1, rows[1]!);
      await vi.waitFor(() => expect(fake.started).toEqual(["e-0"]));
      gate.resolve();
      expect(await chains.outcome(0)).toMatchObject({ kind: "enriched" });
      expect(await chains.outcome(1)).toEqual({
        kind: "notLoaded",
        cause: "reservation",
      });
    } finally {
      expect(await chains.close()).toBeUndefined();
    }
    expect(chains.stats(2)).toEqual({
      started: 1,
      completed: 1,
      stopped: 0,
      failed: 0,
      discarded: 0,
      peak: 1,
      meetRequests: 1,
      maxChainRequests: 1,
    });
  });

  it("stops a younger running chain at the pool floor, never the call", async () => {
    const rows = meetRows(2);
    const head = hold();
    const fake = calendarRangeFake({
      rows,
      records: ["e-1"],
      participants: 20,
      gate: (url) =>
        url.searchParams.get("filter")?.includes(fakeMeetCode(0))
          ? head.promise
          : Promise.resolve(),
    });
    fake.install();
    const ctx = testContext(undefined, true);
    ctx.policy = edgeReadPolicy({
      signal: ctx.signal!,
      maxRequests: 100,
      describeFailure: () => "fixed error",
    });
    const afterFailure = vi.fn(ctx.policy.afterFailure);
    ctx.policy = { ...ctx.policy, afterFailure };
    const chains = createMeetChains(ctx, {
      ...options,
      ...controlledClock(),
    });
    try {
      rows.forEach((row, i) => chains.offer(i, row));
      // e-1 (rank 1) costs 24 but may draw only while 80 remain after a
      // request: from 99 down to 80, 19 requests.
      await vi.waitFor(() => expect(ctx.policy.requestsRemaining()).toBe(80));
      head.resolve();
      expect(await chains.outcome(0)).toEqual({
        kind: "enriched",
        meetRecords: [],
      });
      expect(await chains.outcome(1)).toEqual({
        kind: "notLoaded",
        cause: "reservation",
      });
    } finally {
      expect(await chains.close()).toBeUndefined();
    }
    expect(chains.stats(2)).toEqual({
      started: 2,
      completed: 1,
      stopped: 1,
      failed: 0,
      discarded: 0,
      peak: 2,
      meetRequests: 20,
      maxChainRequests: 19,
    });
    expect(ctx.policy.requestsRemaining()).toBe(80);
    expect(ctx.policy.requestsRemaining()).toBeGreaterThanOrEqual(50);
    expect(afterFailure).not.toHaveBeenCalled();
    expect(fake.inFlight).toBe(0);
  });

  it("computes a chain's rank live, so it regains room when older chains end", async () => {
    const rows = meetRows(2);
    const younger = hold();
    const fake = calendarRangeFake({
      rows,
      records: ["e-0", "e-1"],
      participants: (id) => (id === "e-0" ? 15 : 6),
      gate: (url) =>
        url.pathname === "/v2/conferenceRecords" &&
        url.searchParams.get("filter")?.includes(fakeMeetCode(1))
          ? younger.promise
          : Promise.resolve(),
    });
    fake.install();
    const ctx = testContext(undefined, true);
    ctx.policy = edgeReadPolicy({
      signal: ctx.signal!,
      maxRequests: 100,
      describeFailure: () => "fixed error",
    });
    const chains = createMeetChains(ctx, {
      ...options,
      ...controlledClock(),
    });
    try {
      rows.forEach((row, i) => chains.offer(i, row));
      // e-1's first request is admitted at rank 1 and held; e-0 costs 19.
      expect(await chains.outcome(0)).toMatchObject({ kind: "enriched" });
      expect(ctx.policy.requestsRemaining()).toBe(80);
      // Its next request leaves 79: under the rank-1 floor of 80, above the
      // rank-0 floor of 50 it now has.
      younger.resolve();
      const outcome = await chains.outcome(1);
      expect(outcome).toMatchObject({ kind: "enriched" });
      expect(outcome.kind === "enriched" && outcome.meetRecords).toHaveLength(
        1,
      );
    } finally {
      expect(await chains.close()).toBeUndefined();
    }
    expect(chains.stats(2)).toMatchObject({
      started: 2,
      completed: 2,
      stopped: 0,
      meetRequests: 29,
      maxChainRequests: 19,
    });
    expect(ctx.policy.requestsRemaining()).toBe(71);
  });
});

describe("chain policy", () => {
  it("blocks a request before fetch even with the no-op local parent", async () => {
    const call = new AbortController();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const reason = new Error("caller gone");
    call.abort(reason);
    const wrapped = chainContext(testContext(call), {
      ceiling: Infinity,
      floor: () => 0,
      controller: new AbortController(),
    });
    await expect(
      googleGetJson(wrapped.context, "meetRecords", "conferenceRecords"),
    ).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
    expect(wrapped.used()).toBe(0);
    expect(wrapped.isLocalStop(reason)).toBe(false);
    expect(wrapped.context.policy.isTerminal(reason)).toBe(true);
  });

  it("aborts on allotment without consuming or stopping the parent policy", async () => {
    const ctx = testContext(undefined, true);
    const afterFailure = vi.fn(ctx.policy.afterFailure);
    ctx.policy = { ...ctx.policy, afterFailure };
    const controller = new AbortController();
    const wrapped = chainContext(ctx, {
      ceiling: 1,
      floor: () => 50,
      controller,
    });
    const fetch = vi.fn(async () => Response.json({ conferenceRecords: [] }));
    vi.stubGlobal("fetch", fetch);
    const list = () =>
      googleGetJson(wrapped.context, "meetRecords", "conferenceRecords");
    await list();
    const rejected = await list().catch((err: unknown) => err);
    expect(rejected).toBe(controller.signal.reason);
    expect(rejected).toMatchObject({ reason: "allotment" });
    expect(wrapped.isLocalStop(rejected)).toBe(true);
    expect(wrapped.context.policy.isTerminal(rejected)).toBe(true);
    expect(afterFailure).not.toHaveBeenCalled();
    expect(wrapped.used()).toBe(1);
    expect(ctx.policy.requestsRemaining()).toBe(599);
    await googleGetJson(ctx, "meetRecords", "conferenceRecords");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(ctx.policy.requestsRemaining()).toBe(598);
  });

  it.each(["cutoff", "reserve"] as const)(
    "never reclassifies a Google failure when a %s stop fires",
    (reason) => {
      const controller = new AbortController();
      const ctx = testContext(undefined, true);
      const wrapped = chainContext(ctx, {
        ceiling: 100,
        floor: () => 50,
        controller,
      });
      const stop = new CalendarChainStop(reason);
      controller.abort(stop);
      for (const err of [
        new GoogleHttpError("meet", 401, "{}"),
        new GoogleHttpError(
          "meet",
          403,
          '{"error":{"errors":[{"reason":"insufficientPermissions"}]}}',
        ),
        new GoogleAnswerError(),
        new GoogleTooLargeError(),
        new GoogleFileTooLargeError(),
        new GoogleReadRefusal("input", "fixture"),
      ]) {
        err.cause = stop;
        err.name = "AbortError";
        expect(wrapped.isLocalStop(err)).toBe(false);
      }
    },
  );

  it("rethrows a caller abort from transcript entries instead of recording a text preview", async () => {
    const call = new AbortController();
    const reason = new Error("caller gone");
    const { context } = chainContext(testContext(call), {
      ceiling: Infinity,
      floor: () => 0,
      controller: new AbortController(),
    });
    const describeFailure = vi.fn(context.policy.describeFailure);
    context.policy = { ...context.policy, describeFailure };
    const held = hold();
    const arrived = hold();
    const fake = calendarRangeFake({
      rows: meetRows(1),
      records: ["e-0"],
      gate: (url) => {
        if (!url.pathname.endsWith("/entries")) return Promise.resolve();
        arrived.resolve();
        return held.promise;
      },
    });
    fake.install();
    const result = listMeetArtifactsForConferenceRecord({
      ctx: context,
      recordName: "conferenceRecords/e-0",
      includeTranscriptEntries: true,
    });
    const observed = result.catch((err: unknown) => err);
    await arrived.promise;
    call.abort(reason);
    expect(await observed).toBe(reason);
    expect(describeFailure).not.toHaveBeenCalled();
    expect(fake.inFlight).toBe(0);
  });

  it.each([
    ["headers", "chain"],
    ["headers", "caller"],
    ["body", "chain"],
    ["body", "caller"],
  ] as const)(
    "keeps real fetch abort identity while waiting for %s (%s)",
    async (phase, who) => {
      const arrived = hold();
      const reading = hold();
      const server = createServer((_req, res) => {
        if (phase === "body") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.write('{"conferenceRecords":');
        }
        arrived.resolve();
      });
      server.listen(0, "127.0.0.1");
      try {
        await once(server, "listening");
        const address = server.address();
        if (typeof address !== "object" || !address)
          throw new Error("No test server address");
        const call = new AbortController();
        const chain = new AbortController();
        const ctx = testContext(call);
        const afterFailure = vi.fn(ctx.policy.afterFailure);
        const readBody = ctx.policy.readBody;
        ctx.policy = {
          ...ctx.policy,
          afterFailure,
          readBody(res) {
            reading.resolve();
            return readBody(res);
          },
        };
        const wrapped = chainContext(ctx, {
          ceiling: Infinity,
          floor: () => 0,
          controller: chain,
        });
        const read = googleGetJson(
          wrapped.context,
          "meetRecords",
          `http://127.0.0.1:${address.port}/held`,
        );
        const local = who === "chain";
        const reason = local
          ? new CalendarChainStop("cutoff")
          : new Error("caller gone");
        const observed = read.catch((err: unknown) => err);
        await arrived.promise;
        if (phase === "body") await reading.promise;
        (local ? chain : call).abort(reason);
        expect(await observed).toBe(reason);
        expect(wrapped.isLocalStop(reason)).toBe(local);
        expect(wrapped.context.policy.isTerminal(reason)).toBe(true);
        expect(afterFailure).toHaveBeenCalledTimes(local ? 0 : 1);
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections();
        });
      }
    },
  );
});

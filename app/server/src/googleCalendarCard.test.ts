import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GoogleHttpError,
  GoogleReadRefusal,
  GoogleTooLargeError,
  edgeReadPolicy,
} from "./googleApi.ts";
import {
  CALENDAR_CARD_MAX_BYTES,
  widestCalendarPage,
} from "./googleCalendarBudget.ts";
import { calendarCardLogLine } from "./googleCalendarCardLog.ts";
import {
  prepareCalendarEventsRead,
  runCalendarCardRead,
} from "./googleCalendarRead.ts";
import { TOOL_CARD_PAYLOAD_MAX_BYTES } from "./mcp/tool.ts";
import {
  BUSY_MEET_RECORDS,
  BUSY_WEEK_ALL_ELIGIBLE,
  BUSY_WEEK_ARGS,
  BUSY_WEEK_DIGEST_ROWS,
  BUSY_WEEK_ROWS,
} from "./test/googleCalendarBusyWeek.ts";
import {
  controlledClock,
  hold,
  meetRows,
  testContext,
} from "./test/googleCalendarChainFixtures.ts";
import {
  calendarRangeFake,
  timedCalendarRow,
} from "./test/googleCalendarRangeFake.ts";

const guidance =
  "The UI shows these events in a Calendar card. Do not repeat them; add only conflicts, caveats or context the card does not show. Links and Meet details are in the card; for an event's link or details, call again with render=false and a narrow range.";
const rowFields =
  "start,end,title,response,flags (M Meet, N notes or transcript, R recording),attendees";
const refusal =
  "The Calendar answer could not be reduced below the tool output limit. Narrow the date range or add a query.";
const bytes = (value: object) => Buffer.byteLength(JSON.stringify(value));
const read = (
  params: Parameters<typeof prepareCalendarEventsRead>[0] = {},
  ctx = testContext(),
  options: Partial<Parameters<typeof runCalendarCardRead>[2]> = {},
) =>
  runCalendarCardRead(
    prepareCalendarEventsRead({ ...BUSY_WEEK_ARGS, ...params }, ctx.timeZone, {
      cardMode: true,
    }),
    ctx,
    { deadlineAt: Date.now() + 120_000, ...options },
  );

function checkPage(page: Awaited<ReturnType<typeof read>>, offset = 0) {
  for (const key of [
    "offset",
    "firstEventNumber",
    "truncated",
    "nextOffset",
    "scanLimitReached",
    "omittedEventCount",
    "moreBeyondFetched",
    "continuation",
  ] as const)
    expect(Reflect.get(page.card, key)).toEqual(Reflect.get(page.digest, key));
  const next = Reflect.get(page.card, "nextOffset") as number | undefined;
  if (next !== undefined) expect(next).toBeGreaterThan(offset);
  expect(bytes(page.digest)).toBeLessThanOrEqual(4_244);
  expect(bytes(page.card)).toBeLessThanOrEqual(200_000);
  expect(page.digest.eventCount).toBe(page.card.events.length);
  expect(Object.values(page.digest.days).flat()).toHaveLength(
    page.card.events.length,
  );
  return next;
}

const wrappedErrorResponse = (status: number) =>
  Response.json(
    {
      error: {
        errors: [
          { reason: status === 403 ? "insufficientPermissions" : "fixture" },
        ],
      },
    },
    { status },
  );

afterEach(() => vi.unstubAllGlobals());

it("returns the busy week as one card and one independently specified digest", async () => {
  const fake = calendarRangeFake({
    rows: BUSY_WEEK_ROWS,
    records: BUSY_MEET_RECORDS,
  });
  fake.install();
  const page = await read();
  expect(checkPage(page)).toBeUndefined();
  expect(page.card).not.toHaveProperty("truncated");
  expect(page.digest).not.toHaveProperty("truncated");
  expect(page.card.renderRequested).toBe(true);
  expect(page.digest).toMatchObject({
    cardShown: true,
    calendarSummary: "Synthetic Calendar",
    rowFields,
    presentationGuidance: guidance,
  });
  const actual = Object.entries(page.digest.days).flatMap(([day, rows]) =>
    rows.map((row) => [day, row]),
  );
  expect(page.card.events.map(({ id }) => id)).toEqual(BUSY_WEEK_ALL_ELIGIBLE);
  expect(
    actual.map(([day, row], i) => [page.card.events[i]?.id, day, row]),
  ).toEqual(BUSY_WEEK_DIGEST_ROWS);
  expect(JSON.stringify(page.digest)).not.toContain("calendar/event?");
  expect(fake.calendarRequests).toHaveLength(1);
  const events = BUSY_WEEK_ALL_ELIGIBLE.length;
  // Only events with a Meet lookup start a chain. The fixture puts
  // conferenceData on rows 1..25 and 27, but not on all-day row 8 or the
  // Zoom row 25; cancelled row 23 is not eligible; no row has a hangoutLink.
  const lookups = 25 - 2 + 1 - 1;
  expect(lookups).toBe(23);
  expect(page.report).toMatchObject({
    end: "end_of_range",
    firstMeet: "none",
    events,
    offset: 0,
    nextOffset: undefined,
    chains: {
      started: lookups,
      completed: lookups,
      stopped: 0,
      failed: 0,
      discarded: 0,
      peak: 4,
    },
  });
  expect(CALENDAR_CARD_MAX_BYTES).toBeLessThan(TOOL_CARD_PAYLOAD_MAX_BYTES);
  console.info(
    `Busy week: card ${bytes(page.card)} bytes, digest ${bytes(page.digest)} bytes`,
  );
});

it("prepares card mode with full expansions and default 100 without changing explicit values", () => {
  expect(
    prepareCalendarEventsRead(BUSY_WEEK_ARGS, "UTC", { cardMode: true }),
  ).toMatchObject({
    detailLevel: "full",
    includeDescriptions: true,
    includeMeetRecords: true,
    includeMeetArtifacts: true,
    maxResults: 100,
  });
  expect(
    prepareCalendarEventsRead(
      {
        ...BUSY_WEEK_ARGS,
        detailLevel: "compact",
        maxResults: 500.9,
        includeMeetRecords: false,
      },
      "UTC",
      { cardMode: true },
    ),
  ).toMatchObject({
    detailLevel: "compact",
    includeDescriptions: true,
    includeMeetRecords: true,
    includeMeetArtifacts: true,
    maxResults: 500,
  });
});

function modelRows(start: number, end: number) {
  return Array.from({ length: end - start }, (_, j) => {
    const i = start + j;
    return [`e-${i}`, ["10:00", "11:00", `event ${i}`, null, "", 1]];
  });
}

function monthRows(count: number, location?: string) {
  return Array.from({ length: count }, (_, i) =>
    timedCalendarRow(`e-${i}`, {
      summary: `event ${i}`,
      attendees: [{ email: "guest@example.test" }],
      ...(location ? { location } : {}),
    }),
  );
}

function checkTuples(
  page: Awaited<ReturnType<typeof read>>,
  start: number,
  end: number,
) {
  const actual = Object.values(page.digest.days).flat();
  expect(page.card.events.map(({ id }, i) => [id, actual[i]])).toEqual(
    modelRows(start, end),
  );
}

it("converts card descriptions with the shared scanner at 4,000 units", async () => {
  calendarRangeFake({
    rows: [
      timedCalendarRow("markup", { description: "A<b>B</b>C" }),
      timedCalendarRow("long", { description: "x".repeat(4001) }),
    ],
  }).install();
  const page = await read();
  const events = Object.fromEntries(
    page.card.events.map((event) => [event.id, event]),
  );
  for (const event of Object.values(events))
    expect(event).not.toHaveProperty("descriptionShortened");
  expect(events.markup?.description).toBe("A B C");
  expect(events.long?.description).toBe(`${"x".repeat(4000)}…`);
});

describe("two-sided paging", () => {
  it.each([undefined, 37])(
    "walks all 150 events across raw pages of %s, starting at offset 0",
    async (pageSize) => {
      const fake = calendarRangeFake({
        rows: monthRows(150),
        ...(pageSize === undefined ? {} : { pageSize }),
      });
      fake.install();
      let cursor = 0;
      for (const end of [50, 100, 150]) {
        const page = await read({ offset: cursor, maxResults: 50 });
        checkTuples(page, cursor, end);
        expect(page.report).toMatchObject({
          end: end < 150 ? "max_results" : "end_of_range",
          events: 50,
          offset: cursor,
          nextOffset: end < 150 ? end : undefined,
        });
        if (end < 150) {
          expect(page.card).toMatchObject({
            offset: cursor,
            firstEventNumber: cursor + 1,
            truncated: true,
            nextOffset: end,
          });
          expect(checkPage(page, cursor)).toBe(end);
        } else {
          expect(page.card).toMatchObject({
            offset: 100,
            firstEventNumber: 101,
          });
          expect(checkPage(page, cursor)).toBeUndefined();
          expect(page.card).not.toHaveProperty("truncated");
        }
        cursor = end;
      }
    },
  );

  it("stops on the card's byte cap before the digest is full", async () => {
    calendarRangeFake({ rows: monthRows(5, "x".repeat(80_000)) }).install();
    let cursor = 0;
    for (const end of [2, 4, 5]) {
      const page = await read({ offset: cursor });
      checkTuples(page, cursor, end);
      expect(page.report.end).toBe(end < 5 ? "card_fit" : "end_of_range");
      if (end < 5) {
        expect(page.digest).toMatchObject({
          continuation: `Showing events ${cursor + 1}–${end} to stay within the tool output limit. For the next events, call again with exactly the same arguments plus offset=${end}; if this was a rendered card, keep render:true so the next card follows. Events can repeat or be skipped if the calendar changes between calls.`,
          omittedEventCount: 5 - end,
          moreBeyondFetched: false,
        });
      }
      expect(checkPage(page, cursor)).toBe(end < 5 ? end : undefined);
      cursor = end;
    }
  });

  it("stops on the digest before the card is full without losing events", async () => {
    calendarRangeFake({ rows: monthRows(150) }).install();
    const first = await read();
    // 83 of these literal tuples fit with paging fields reserved; 84 need 4,268 bytes.
    expect(checkPage(first)).toBe(83);
    expect(first.card).toMatchObject({
      firstEventNumber: 1,
      omittedEventCount: 67,
      moreBeyondFetched: false,
    });
    expect(bytes(first.card)).toBeLessThan(100_000);
    checkTuples(first, 0, 83);
    expect(first.report).toMatchObject({
      end: "digest_fit",
      events: 83,
      nextOffset: 83,
    });
    const second = await read({ offset: 83 });
    expect(checkPage(second, 83)).toBeUndefined();
    expect(second.report).toMatchObject({ end: "end_of_range", offset: 83 });
    expect(second.card).toMatchObject({ offset: 83, firstEventNumber: 84 });
    checkTuples(second, 83, 150);
  });

  it.each([0, 1_600])(
    "scans only 500 new filtered rows from offset %i",
    async (offset) => {
      const rows = Array.from({ length: offset + 501 }, (_, i) =>
        timedCalendarRow(`filtered-${i}`, { status: "cancelled" }),
      );
      rows.push(timedCalendarRow("later"));
      calendarRangeFake({
        rows,
        pageSize: 125,
        returnCancelled: true,
      }).install();
      const page = await read({ offset });
      expect(page.card).toMatchObject({
        offset,
        eventCount: 0,
        firstEventNumber: 1,
        omittedEventCount: 0,
        moreBeyondFetched: true,
      });
      expect(page.card.events).toEqual([]);
      expect(page.digest.days).toEqual({});
      expect(checkPage(page, offset)).toBe(offset ? undefined : 500);
      expect(page.report).toMatchObject({
        end: "scan_limit",
        events: 0,
        offset,
        nextOffset: offset ? undefined : 500,
      });
      if (offset) expect(page.card).toHaveProperty("scanLimitReached", true);
      else {
        const continuation = await read({ offset: 500 });
        expect(checkPage(continuation, 500)).toBeUndefined();
        expect(continuation.card).toMatchObject({
          firstEventNumber: 1,
          events: [{ id: "later" }],
        });
        expect(continuation.digest.days).toEqual({
          "2026-07-06": [["10:00", "11:00", "later", null, "", 0]],
        });
      }
    },
  );

  it("can fit an otherwise rejected last row after a one-page raw lookahead", async () => {
    const rows = meetRows(2);
    rows[0]!.location = "x".repeat(2_000);
    rows[1]!.status = "cancelled";
    const fake = calendarRangeFake({
      rows,
      pageSize: 1,
      returnCancelled: true,
    });
    fake.install();
    const full = await read();
    const targetBytes = bytes(full.card) + bytes({ truncated: false });
    const page = await read({}, testContext(), { targetBytes });
    expect(checkPage(page)).toBeUndefined();
    expect(page.card).toMatchObject({
      truncated: false,
      events: [{ id: "e-0" }],
    });
    expect(page.digest).toMatchObject({
      truncated: false,
      days: { "2026-07-06": [["10:00", "11:00", "e-0", null, "M", 0]] },
    });
    expect(fake.calendarRequests).toHaveLength(4);
    expect(fake.started).toEqual(["e-0", "e-0"]);
    expect(full.report.end).toBe("end_of_range");
    expect(page.report).toMatchObject({ end: "end_of_range", events: 1 });
  });
});

describe("production Meet scheduling", () => {
  it("offers four eligible fetched events before awaiting event 0, then refills in order", async () => {
    const rows = meetRows(6);
    // The raw row between events 0 and 1 is ineligible and must not occupy a slot.
    rows.splice(1, 0, timedCalendarRow("filtered", { status: "cancelled" }));
    const gate = hold();
    const fake = calendarRangeFake({
      rows,
      returnCancelled: true,
      gate: (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? gate.promise
          : Promise.resolve(),
    });
    fake.install();
    const result = read();
    try {
      await vi.waitFor(() =>
        expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]),
      );
      expect(fake.inFlight).toBe(4);
      expect(fake.calendarRequests).toHaveLength(1);
    } finally {
      gate.resolve();
      await result;
    }
    const page = await result;
    expect(checkPage(page)).toBeUndefined();
    expect(page.card.events.map(({ id }) => id)).toEqual([
      "e-0",
      "e-1",
      "e-2",
      "e-3",
      "e-4",
      "e-5",
    ]);
    expect(page.card.events.every((event) => !event.meetDetailsNotLoaded)).toBe(
      true,
    );
    expect(fake.maxInFlight).toBe(4);
    expect(fake.inFlight).toBe(0);
  });

  it("holds the window at 4 even as later outcomes settle, then drains discarded chains", async () => {
    const rows = meetRows(6);
    rows[1]!.location = "x".repeat(210_000);
    const first = hold();
    const tail = hold();
    let closeReason: unknown;
    const fake = calendarRangeFake({
      rows,
      gate: async (url, signal) => {
        const filter = url.searchParams.get("filter") ?? "";
        if (filter.includes("syn-thet-aac")) await first.promise;
        if (filter.includes("syn-thet-aec")) {
          signal?.addEventListener(
            "abort",
            () => {
              closeReason = signal.reason;
            },
            { once: true },
          );
          await tail.promise;
        }
      },
    });
    fake.install();
    const result = read();
    try {
      await vi.waitFor(() => {
        expect(fake.meetLookups).toEqual(["e-1", "e-2", "e-3"]);
        expect(fake.inFlight).toBe(1);
      });
      expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]);
    } finally {
      first.resolve();
      await result;
    }
    const page = await result;
    expect(checkPage(page)).toBe(1);
    expect(page.card.events).toMatchObject([{ id: "e-0" }]);
    expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3", "e-4"]);
    expect(fake.started.length).toBeLessThanOrEqual(
      page.card.events.length + 4,
    );
    expect(closeReason).toMatchObject({ reason: "close" });
    expect(fake.inFlight).toBe(0);
    expect(fake.calendarRequests).toHaveLength(1);
    expect(page.report).toMatchObject({
      end: "card_fit",
      events: 1,
      chains: {
        started: 5,
        completed: 4,
        stopped: 1,
        failed: 0,
        discarded: 4,
        peak: 4,
      },
    });
  });

  it("keeps four variable-cost chains inside the edge pool and returns a shorter page", async () => {
    const rows = meetRows(8);
    const ids = rows.map(({ id }) => id);
    const start = hold();
    const fixture = calendarRangeFake({
      rows,
      records: ids,
      participants: (id) => [90, 85, 88, 91, 90][Number(id.slice(2))] ?? 90,
      gate: (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? start.promise
          : Promise.resolve(),
    });
    fixture.install();
    const ctx = testContext(undefined, true);
    const pagePromise = read({}, ctx);
    try {
      await vi.waitFor(() =>
        expect(fixture.started).toEqual(["e-0", "e-1", "e-2", "e-3"]),
      );
      expect(fixture.inFlight).toBe(4);
    } finally {
      start.resolve();
      await pagePromise;
    }
    const page = await pagePromise;
    // The 8 chains need 746 requests, more than the pool's 549; how many
    // complete depends on interleaving, so only invariants are asserted.
    const remaining = ctx.policy.requestsRemaining();
    const events = page.report.events;
    expect(events).toBeGreaterThanOrEqual(1);
    expect(events).toBeLessThan(rows.length);
    expect(checkPage(page)).toBe(events);
    expect(page.card.events.map(({ id }) => id)).toEqual(ids.slice(0, events));
    for (const event of page.card.events) {
      expect(event).not.toHaveProperty("meetDetailsNotLoaded");
      expect(event.meetRecords).toHaveLength(1);
    }
    expect(remaining).toBeGreaterThanOrEqual(50);
    expect(fixture.inFlight).toBe(0);
    const { chains } = page.report;
    expect(chains.started).toBe(chains.completed + chains.stopped);
    expect(page.report).toMatchObject({
      end: "request_reservation",
      firstMeet: "none",
      chains: {
        failed: 0,
        meetRequests: 600 - remaining - fixture.calendarRequests.length,
      },
    });
  });

  it("fits a live-shaped Meet week in one edge page under the 600 cap", async () => {
    // Task-1693: the live busy week sent about 250 Meet requests, at most 28
    // in one chain. Every row here has a Meet code, stricter than live.
    const recorded = {
      "e-3": 24,
      "e-7": 24,
      "e-12": 22,
      "e-18": 20,
      "e-22": 18,
      "e-26": 16,
      "e-30": 14,
      "e-33": 10,
      "e-35": 24,
      "e-37": 10,
    } as Record<string, number>;
    const rows = meetRows(38);
    const fake = calendarRangeFake({
      rows,
      records: Object.keys(recorded),
      participants: (id) => recorded[id]!,
    });
    fake.install();
    const ctx = testContext(undefined, true);
    const page = await read({}, ctx);
    // Fake routes: a recorded chain costs P + 4 (records, participants, P
    // sessions, transcripts, recordings); an unrecorded one costs 1.
    const participants = Object.values(recorded);
    const meetRequests =
      participants.reduce((sum, p) => sum + p + 4, 0) +
      (rows.length - participants.length);
    expect(meetRequests).toBe(250);
    expect(checkPage(page)).toBeUndefined();
    expect(page.card.events.map(({ id }) => id)).toEqual(
      rows.map(({ id }) => id),
    );
    expect(page.card.events.some((event) => event.meetDetailsNotLoaded)).toBe(
      false,
    );
    expect(page.report).toMatchObject({
      end: "end_of_range",
      firstMeet: "none",
      events: 38,
      nextOffset: undefined,
      chains: {
        started: 38,
        completed: 38,
        stopped: 0,
        failed: 0,
        discarded: 0,
        meetRequests,
        maxChainRequests: 28,
      },
    });
    expect(fake.calendarRequests).toHaveLength(1);
    expect(600 - ctx.policy.requestsRemaining()).toBe(251);
    const line = calendarCardLogLine(page.report, {
      requests: 600 - ctx.policy.requestsRemaining(),
      cap: 600,
      digest: JSON.stringify(page.digest),
      card: JSON.stringify(page.card),
    });
    console.info(`Live-shaped week log line: ${line}`);
  });

  it("does not apply the edge allotment to a local Meet chain", async () => {
    const fake = calendarRangeFake({
      rows: meetRows(1),
      records: ["e-0"],
      participants: 101,
    });
    fake.install();
    const page = await read();
    expect(checkPage(page)).toBeUndefined();
    expect(page.card.events).toMatchObject([
      { id: "e-0", meetRecords: [{ participantCount: 101 }] },
    ]);
    expect(page.card.events[0]).not.toHaveProperty("meetDetailsNotLoaded");
    expect(
      fake.requestsByPath.get("/v2/conferenceRecords/e-0/recordings"),
    ).toBe(1);
  });

  it("does not offer beyond maxResults or fetch across pages purely for enrichment", async () => {
    const rows = meetRows(6);
    const fake = calendarRangeFake({ rows, pageSize: 4 });
    fake.install();
    const page = await read({ maxResults: 2 });
    expect(checkPage(page)).toBe(2);
    expect(page.report).toMatchObject({ end: "max_results", events: 2 });
    expect(fake.started).toEqual(["e-0", "e-1"]);
    expect(fake.calendarRequests).toHaveLength(1);
  });

  it.each([401, 403, 500])(
    "handles discarded lookahead HTTP %i according to the parent policy",
    async (status) => {
      const rows = meetRows(4);
      rows[1]!.location = "x".repeat(210_000);
      const first = hold();
      const failed = hold();
      const fake = calendarRangeFake({
        rows,
        gate: async (url) => {
          const filter = url.searchParams.get("filter") ?? "";
          if (filter.includes("syn-thet-aac")) await first.promise;
          if (filter.includes("syn-thet-acc"))
            return wrappedErrorResponse(status);
          return undefined;
        },
      });
      fake.install();
      const ctx = testContext(undefined, true);
      const afterFailure = ctx.policy.afterFailure;
      ctx.policy = {
        ...ctx.policy,
        afterFailure(err) {
          afterFailure(err);
          failed.resolve();
        },
      };
      const result = read({}, ctx);
      const observed = result.catch((err: unknown) => err);
      await failed.promise;
      first.resolve();
      if (status === 500) {
        const page = await result;
        expect(checkPage(page)).toBe(1);
        expect(page.report).toMatchObject({
          end: "card_fit",
          chains: { failed: 1, discarded: 3 },
        });
      } else expect(await observed).toMatchObject({ status });
      expect(fake.inFlight).toBe(0);
    },
  );

  it.each([401, 403, "bytes"] as const)(
    "fails an admitted event on terminal %s",
    async (failure) => {
      const rows = meetRows(1);
      calendarRangeFake({
        rows,
        gate: async (url) => {
          if (url.pathname !== "/v2/conferenceRecords") return;
          if (failure !== "bytes") return wrappedErrorResponse(failure);
          return new Response(new Uint8Array(16 * 1024 * 1024 + 1));
        },
      }).install();
      const result = read({}, testContext(undefined, true));
      if (failure === "bytes")
        await expect(result).rejects.toBeInstanceOf(GoogleTooLargeError);
      else await expect(result).rejects.toMatchObject({ status: failure });
    },
  );

  it("does not turn a genuine 401 into a local stop while the chain unwinds", async () => {
    const clock = controlledClock();
    const rows = meetRows(1);
    const fake = calendarRangeFake({
      rows,
      gate: async (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? wrappedErrorResponse(401)
          : undefined,
    });
    fake.install();
    const ctx = testContext(undefined, true);
    const afterFailure = ctx.policy.afterFailure;
    let delivered: unknown;
    ctx.policy = {
      ...ctx.policy,
      afterFailure(err) {
        delivered = err;
        afterFailure(err);
        clock.advanceTo(90_000);
      },
    };
    const result = read({}, ctx, { ...clock, deadlineAt: 120_000 });
    await expect(result).rejects.toMatchObject({ status: 401 });
    expect(delivered).toBeInstanceOf(GoogleHttpError);
    await expect(result).rejects.toBe(delivered);
    expect(fake.inFlight).toBe(0);
  });

  it.each([401, 500])(
    "handles cutoff during an edge error body (HTTP %i)",
    async (status) => {
      const clock = controlledClock();
      const reading = hold();
      const ctx = testContext(undefined, true);
      const readErrorBody = ctx.policy.readErrorBody;
      const afterFailure = vi.fn(ctx.policy.afterFailure);
      const describeFailure = vi.fn(ctx.policy.describeFailure);
      ctx.policy = {
        ...ctx.policy,
        readErrorBody(res, signal) {
          reading.resolve();
          return readErrorBody(res, signal);
        },
        afterFailure,
        describeFailure,
      };
      const fake = calendarRangeFake({
        rows: meetRows(1),
        records: ["e-0"],
        gate: async (url, signal) => {
          if (!url.pathname.endsWith("/recordings")) return;
          return new Response(
            new ReadableStream({
              start(stream) {
                signal?.addEventListener(
                  "abort",
                  () => stream.error(signal.reason),
                  { once: true },
                );
              },
            }),
            { status },
          );
        },
      });
      fake.install();
      const result = read({}, ctx, { ...clock, deadlineAt: 120_000 });
      const observed = result.catch((err: unknown) => err);
      await reading.promise;
      clock.advanceTo(90_000);
      if (status === 500) {
        const page = await result;
        expect(page.card.events).toMatchObject([
          { id: "e-0", meetDetailsNotLoaded: true, meetRecords: [] },
        ]);
        expect(checkPage(page)).toBeUndefined();
        expect(page.report).toMatchObject({
          end: "end_of_range",
          firstMeet: "meet_cutoff",
          chains: { started: 1, stopped: 1, discarded: 0 },
        });
        expect(afterFailure).not.toHaveBeenCalled();
      } else {
        expect(await observed).toMatchObject({ status });
        expect(afterFailure).toHaveBeenCalledOnce();
      }
      expect(describeFailure).not.toHaveBeenCalled();
    },
  );

  it("keeps non-terminal artifact failures on the row, including when a recording exists", async () => {
    const rows = meetRows(1);
    rows[0]!.organizer = { self: true };
    calendarRangeFake({
      rows,
      records: ["e-0"],
      gate: async (url) => {
        if (url.pathname.endsWith("/transcripts"))
          return wrappedErrorResponse(500);
        if (url.pathname.endsWith("/recordings"))
          return Response.json({
            recordings: [
              {
                name: "conferenceRecords/e-0/recordings/r",
                driveDestination: { file: "files/r" },
              },
            ],
          });
        return undefined;
      },
    }).install();
    const page = await read({}, testContext(undefined, true));
    expect(checkPage(page)).toBeUndefined();
    expect(page.card.events).toMatchObject([
      {
        meetRecords: [
          {
            artifactErrors: ["transcripts: fixed error"],
            artifacts: [{ kind: "recording" }],
          },
        ],
      },
    ]);
    expect(page.digest.days).toEqual({
      "2026-07-06": [["10:00", "11:00", "e-0", "organizer", "MR", 0]],
    });
  });
});

describe("call abort wins before publication", () => {
  it.each(["transcripts", "recordings"])(
    "rethrows a caller abort at the last event's %s, in both cutoff orders",
    async (artifact) => {
      for (const ordering of [
        "call only",
        "cutoff first",
        "call first",
      ] as const) {
        const rows = meetRows(2);
        const clock = controlledClock();
        const caller = new AbortController();
        const reason = new Error(`caller aborted: ${ordering}`);
        const ctx = testContext(caller);
        const describeFailure = vi.fn(ctx.policy.describeFailure);
        ctx.policy = { ...ctx.policy, describeFailure };
        const arrived = hold();
        const held = hold();
        let firstAbort: unknown;
        const fake = calendarRangeFake({
          rows,
          records: ["e-1"],
          gate: (url, signal) => {
            if (url.pathname !== `/v2/conferenceRecords/e-1/${artifact}`)
              return Promise.resolve();
            signal?.addEventListener(
              "abort",
              () => {
                firstAbort = signal.reason;
              },
              { once: true },
            );
            arrived.resolve();
            return held.promise;
          },
        });
        fake.install();
        const result = read({}, ctx, { ...clock, deadlineAt: 120_000 });
        const observed = result.catch((err: unknown) => err);
        await arrived.promise;
        if (ordering === "cutoff first") clock.advanceTo(90_000);
        caller.abort(reason);
        if (ordering === "call first") clock.advanceTo(90_000);
        expect(await observed).toBe(reason);
        if (ordering === "cutoff first")
          expect(firstAbort).toMatchObject({ reason: "cutoff" });
        else expect(firstAbort).toBe(reason);
        expect(describeFailure).not.toHaveBeenCalled();
        expect(fake.inFlight).toBe(0);
      }
    },
  );

  it.each(["transcripts", "recordings"])(
    "rethrows a caller abort in both close orders with discarded %s held",
    async (artifact) => {
      for (const ordering of ["close first", "call first"] as const) {
        const rows = meetRows(3);
        rows[1]!.location = "x".repeat(210_000);
        const clock = controlledClock();
        const caller = new AbortController();
        const reason = new Error(`caller aborted: ${ordering}`);
        const first = hold();
        const held = hold();
        const arrived = hold();
        let firstAbort: unknown;
        const fake = calendarRangeFake({
          rows,
          records: ["e-2"],
          gate: async (url, signal) => {
            if (url.searchParams.get("filter")?.includes("syn-thet-aac"))
              await first.promise;
            if (url.pathname !== `/v2/conferenceRecords/e-2/${artifact}`)
              return;
            signal?.addEventListener(
              "abort",
              () => {
                firstAbort = signal.reason;
                if (ordering === "close first") caller.abort(reason);
              },
              { once: true },
            );
            arrived.resolve();
            await held.promise;
          },
        });
        fake.install();
        // clearTimeout is the first effect of close, before it aborts the chain.
        const timers = {
          ...clock.timers,
          clearTimeout(timer: ReturnType<typeof setTimeout>) {
            if (ordering === "call first") caller.abort(reason);
            clock.timers.clearTimeout(timer);
          },
        };
        const result = read({}, testContext(caller), {
          ...clock,
          timers,
          deadlineAt: 120_000,
        });
        const observed = result.catch((err: unknown) => err);
        await arrived.promise;
        first.resolve();
        expect(await observed).toBe(reason);
        if (ordering === "close first")
          expect(firstAbort).toMatchObject({ reason: "close" });
        else expect(firstAbort).toBe(reason);
        expect(fake.inFlight).toBe(0);
      }
    },
  );
});

describe("first-event progress", () => {
  it("floors a first event over 200 KB at L2, then finds the next eligible raw offset", async () => {
    const rows = meetRows(3);
    rows[0]!.location = "x".repeat(200_000);
    rows[1]!.status = "cancelled";
    const fake = calendarRangeFake({
      rows,
      pageSize: 1,
      returnCancelled: true,
      records: ["e-0"],
      gate: async (url) =>
        url.pathname.endsWith("/transcripts")
          ? Response.json({
              transcripts: Array.from({ length: 400 }, (_, i) => ({
                name: `conferenceRecords/e-0/transcripts/t-${i}`,
                docsDestination: {
                  document: `https://docs.google.com/document/d/fixture-${i}/edit`,
                },
              })),
            })
          : undefined,
    });
    fake.install();
    const page = await read();
    expect(checkPage(page)).toBe(2);
    expect(page.card.events).toMatchObject([
      {
        id: "e-0",
        omittedDetails: expect.arrayContaining(["location", "meetRecords"]),
      },
    ]);
    expect(page.digest.days).toEqual({
      "2026-07-06": [["10:00", "11:00", "e-0", null, "MN", 0]],
    });
    expect(fake.started).toEqual(["e-0"]);
    expect(page.report).toMatchObject({
      end: "card_floor",
      events: 1,
      nextOffset: 2,
    });
  });

  it("classifies a page that cannot even fit the floor", async () => {
    calendarRangeFake({ rows: monthRows(1) }).install();
    const result = read({}, testContext(), { targetBytes: 300 });
    await expect(result).rejects.toBeInstanceOf(GoogleReadRefusal);
    await expect(result).rejects.toMatchObject({
      code: "input",
      message: refusal,
    });
  });

  it.each([false, true])(
    "keeps only the first allotment stop, notes attachment: %s",
    async (notes) => {
      const rows = meetRows(3);
      if (notes)
        rows[0]!.attachments = [
          {
            title: "Meeting notes",
            fileUrl: "https://docs.google.com/document/d/fixture/edit",
          },
        ];
      const fake = calendarRangeFake({
        rows,
        pageSize: 1,
        records: ["e-0", "e-1", "e-2"],
        participants: (id) => (id === "e-1" ? 6 : 101),
      });
      fake.install();
      const ctx = testContext(undefined, true);
      const afterFailure = vi.fn(ctx.policy.afterFailure);
      ctx.policy = { ...ctx.policy, afterFailure };
      const page = await read({}, ctx);
      expect(page.card.events).toMatchObject([
        { id: "e-0", meetRecords: [], meetDetailsNotLoaded: true },
        { id: "e-1", meetRecords: [{ participantCount: 6 }] },
      ]);
      expect(page.card.events[1]).not.toHaveProperty("meetDetailsNotLoaded");
      if (notes)
        expect(page.card.events[0]?.attachments).toMatchObject([
          { title: "Meeting notes" },
        ]);
      expect(page.digest.days).toEqual({
        "2026-07-06": [
          ["10:00", "11:00", "e-0", null, notes ? "MN" : "M", 0],
          ["10:00", "11:00", "e-1", null, "MN", 0],
        ],
      });
      expect(page.digest).not.toHaveProperty("meetDetailsNotLoaded");
      expect(checkPage(page)).toBe(2);
      expect(fake.calendarRequests).toHaveLength(3);
      expect(afterFailure).not.toHaveBeenCalled();
      expect(ctx.policy.requestsRemaining()).toBe(387);
      expect(page.report).toMatchObject({
        end: "meet_chain_allotment",
        firstMeet: "meet_chain_allotment",
        events: 2,
        chains: {
          started: 3,
          completed: 1,
          stopped: 2,
          discarded: 1,
          meetRequests: 600 - 387 - 3,
          maxChainRequests: 100,
        },
      });
      expect(() => ctx.policy.beforeRequest(ctx.signal)).not.toThrow();
    },
  );

  it("keeps the first cutoff stop through the L4 floor, not the second event", async () => {
    const rows = meetRows(2);
    rows[0]!.location = "x".repeat(210_000);
    const gate = hold();
    const fake = calendarRangeFake({
      rows,
      gate: (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? gate.promise
          : Promise.resolve(),
    });
    fake.install();
    const clock = controlledClock();
    const result = read({}, testContext(), { ...clock, deadlineAt: 120_000 });
    await vi.waitFor(() => expect(fake.started).toEqual(["e-0", "e-1"]));
    clock.advanceTo(90_000);
    const page = await result;
    expect(checkPage(page)).toBe(1);
    expect(page.card.events).toMatchObject([
      {
        id: "e-0",
        meetRecords: [],
        meetDetailsNotLoaded: true,
        omittedDetails: expect.arrayContaining(["location"]),
      },
    ]);
    expect(page.digest.days).toEqual({
      "2026-07-06": [["10:00", "11:00", "e-0", null, "M", 0]],
    });
    expect(fake.inFlight).toBe(0);
    expect(page.report).toMatchObject({
      end: "card_floor",
      firstMeet: "meet_cutoff",
      events: 1,
    });
  });
});

describe("page-end report", () => {
  const PAGE_FIELDS = [
    "truncated",
    "offset",
    "firstEventNumber",
    "omittedEventCount",
    "moreBeyondFetched",
    "nextOffset",
    "scanLimitReached",
    "continuation",
  ];

  it("ends on the Meet start budget at the first refused start", async () => {
    const rows = meetRows(5);
    const gate = hold();
    const fake = calendarRangeFake({
      rows,
      gate: (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? gate.promise
          : Promise.resolve(),
    });
    fake.install();
    const clock = controlledClock();
    const result = read({}, testContext(), { ...clock, deadlineAt: 120_000 });
    await vi.waitFor(() =>
      expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]),
    );
    clock.advanceTo(60_000);
    gate.resolve();
    const page = await result;
    expect(checkPage(page)).toBe(4);
    expect(page.report).toMatchObject({
      end: "meet_start_budget",
      firstMeet: "none",
      events: 4,
      nextOffset: 4,
      chains: { started: 4, completed: 4, stopped: 0, discarded: 0 },
    });
  });

  it("ends on the Meet cutoff after a first event without Meet details", async () => {
    const rows = meetRows(2);
    const gate = hold();
    const fake = calendarRangeFake({
      rows,
      gate: (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? gate.promise
          : Promise.resolve(),
    });
    fake.install();
    const clock = controlledClock();
    const result = read({}, testContext(), { ...clock, deadlineAt: 120_000 });
    await vi.waitFor(() => expect(fake.started).toEqual(["e-0", "e-1"]));
    clock.advanceTo(90_000);
    const page = await result;
    expect(checkPage(page)).toBe(1);
    expect(page.card.events).toMatchObject([
      { id: "e-0", meetDetailsNotLoaded: true },
    ]);
    expect(page.report).toMatchObject({
      end: "meet_cutoff",
      firstMeet: "meet_cutoff",
      events: 1,
      chains: { started: 2, completed: 0, stopped: 2, discarded: 1 },
    });
  });

  it("ends on the edge request reservation under a 60-request cap", async () => {
    const fake = calendarRangeFake({ rows: meetRows(4) });
    fake.install();
    const ctx = testContext(undefined, true);
    // 59 remain after the Calendar page: start 0 leaves 58 (floor 50), start
    // 1 would leave 58 under its floor of 50 + 30.
    ctx.policy = edgeReadPolicy({
      signal: ctx.signal!,
      maxRequests: 60,
      describeFailure: () => "fixed error",
    });
    const page = await read({}, ctx);
    expect(checkPage(page)).toBe(1);
    expect(fake.started).toEqual(["e-0"]);
    expect(page.card.events.every((event) => !event.meetDetailsNotLoaded)).toBe(
      true,
    );
    expect(page.report).toMatchObject({
      end: "request_reservation",
      firstMeet: "none",
      events: 1,
      chains: {
        started: 1,
        completed: 1,
        discarded: 0,
        meetRequests: 1,
        maxChainRequests: 1,
      },
    });
    expect(60 - ctx.policy.requestsRemaining()).toBe(
      fake.calendarRequests.length + page.report.chains.meetRequests,
    );
  });

  it("settles events without a Meet lookup past the start budget, starting no chain", async () => {
    const meet = meetRows(7);
    const rows = [
      ...meet.slice(0, 4),
      timedCalendarRow("plain-4"),
      timedCalendarRow("plain-5"),
      meet[6]!,
    ];
    const gate = hold();
    const fake = calendarRangeFake({
      rows,
      gate: (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? gate.promise
          : Promise.resolve(),
    });
    fake.install();
    const clock = controlledClock();
    const result = read({}, testContext(), { ...clock, deadlineAt: 120_000 });
    await vi.waitFor(() =>
      expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]),
    );
    clock.advanceTo(60_000);
    gate.resolve();
    const page = await result;
    expect(checkPage(page)).toBe(6);
    expect(page.card.events.map(({ id }) => id)).toEqual(
      rows.slice(0, 6).map(({ id }) => id),
    );
    expect(page.card.events.some((event) => event.meetDetailsNotLoaded)).toBe(
      false,
    );
    expect(fake.started).toEqual(["e-0", "e-1", "e-2", "e-3"]);
    expect(page.report).toMatchObject({
      end: "meet_start_budget",
      firstMeet: "none",
      events: 6,
      nextOffset: 6,
      chains: { started: 4, completed: 4, stopped: 0, discarded: 0 },
    });
  });

  it("keeps a first event over the pool on the page without Meet details", async () => {
    // e-0 costs 10; 59 remain after the Calendar page, so it may draw 9.
    const fake = calendarRangeFake({ rows: meetRows(4), records: ["e-0"] });
    fake.install();
    const ctx = testContext(undefined, true);
    ctx.policy = edgeReadPolicy({
      signal: ctx.signal!,
      maxRequests: 60,
      describeFailure: () => "fixed error",
    });
    const page = await read({}, ctx);
    expect(checkPage(page)).toBe(1);
    expect(page.card.events).toMatchObject([
      { id: "e-0", meetRecords: [], meetDetailsNotLoaded: true },
    ]);
    expect(fake.started).toEqual(["e-0"]);
    expect(page.report).toMatchObject({
      end: "request_reservation",
      firstMeet: "request_reservation",
      events: 1,
      chains: {
        started: 1,
        completed: 0,
        stopped: 1,
        failed: 0,
        meetRequests: 9,
      },
    });
    expect(ctx.policy.requestsRemaining()).toBe(50);
  });

  it("fetches a Calendar page after Meet chains drained the pool to its floor", async () => {
    // e-0 costs 44 + 4 = 48 and e-1 costs 1: 99 − 49 leaves exactly 50.
    let remainingAtFollowUp: number | undefined;
    const ctx = testContext(undefined, true);
    ctx.policy = edgeReadPolicy({
      signal: ctx.signal!,
      maxRequests: 100,
      describeFailure: () => "fixed error",
    });
    const fake = calendarRangeFake({
      rows: meetRows(4),
      pageSize: 2,
      records: ["e-0"],
      participants: 44,
      gate: async (url) => {
        if (url.searchParams.has("pageToken"))
          remainingAtFollowUp = ctx.policy.requestsRemaining();
      },
    });
    fake.install();
    const page = await read({}, ctx);
    // Observed after the follow-up was counted: 50 remained before it.
    expect(remainingAtFollowUp).toBe(49);
    expect(fake.calendarRequests).toHaveLength(2);
    expect(checkPage(page)).toBe(2);
    expect(page.card.events.map(({ id }) => id)).toEqual(["e-0", "e-1"]);
    expect(fake.started).toEqual(["e-0", "e-1"]);
    expect(page.report).toMatchObject({
      end: "request_reservation",
      firstMeet: "none",
      events: 2,
      nextOffset: 2,
      chains: { started: 2, completed: 2, meetRequests: 49 },
    });
    expect(ctx.policy.requestsRemaining()).toBe(49);
  });

  it("pages a pathological week of ceiling-cost chains to its end under the cap", async () => {
    const rows = meetRows(16);
    const ids = rows.map(({ id }) => id);
    const fake = calendarRangeFake({ rows, records: ids, participants: 96 });
    fake.install();
    const seen: string[] = [];
    let offset: number | undefined = 0;
    for (let pages = 0; offset !== undefined && pages < ids.length; pages++) {
      const ctx = testContext(undefined, true);
      const before = fake.calendarRequests.length;
      const page: Awaited<ReturnType<typeof read>> = await read(
        { offset },
        ctx,
      );
      expect(fake.calendarRequests.length - before).toBe(1);
      const next = checkPage(page, offset);
      const { report } = page;
      const { chains } = report;
      expect(ctx.policy.requestsRemaining()).toBeGreaterThanOrEqual(50);
      expect(chains.meetRequests).toBeLessThanOrEqual(549);
      expect(chains.maxChainRequests).toBeLessThanOrEqual(100);
      expect(chains.failed).toBe(0);
      expect(chains.started).toBe(
        chains.completed + chains.stopped + chains.failed,
      );
      expect(report.events).toBeGreaterThanOrEqual(1);
      if (next !== undefined)
        expect(report).toMatchObject({
          end: "request_reservation",
          nextOffset: offset + report.events,
        });
      else expect(report.end).toBe("end_of_range");
      for (const event of page.card.events.slice(1))
        expect(event).not.toHaveProperty("meetDetailsNotLoaded");
      seen.push(...page.card.events.map(({ id }) => id));
      offset = next;
    }
    expect(offset).toBeUndefined();
    expect(seen).toEqual(ids);
  });

  it("names both fitters when the card and the digest fail on the same event", async () => {
    calendarRangeFake({ rows: monthRows(150) }).install();
    const first = await read();
    expect(first.report).toMatchObject({ end: "digest_fit", events: 83 });
    // An upper bound: these 83 events' card bytes under worst paging.
    const payload = Object.fromEntries(
      Object.entries(first.card).filter(([key]) => !PAGE_FIELDS.includes(key)),
    );
    let fits = bytes({ ...payload, ...widestCalendarPage });
    let fails = 0;
    const admits83 = async (targetBytes: number) =>
      (await read({}, testContext(), { targetBytes }).catch(() => undefined))
        ?.report.events === 83;
    expect(await admits83(fits)).toBe(true);
    // The smallest card target that still admits 83 events cannot admit 84,
    // so event 84 fails the card and the digest together.
    while (fits - fails > 1) {
      const mid = Math.floor((fits + fails) / 2);
      if (await admits83(mid)) fits = mid;
      else fails = mid;
    }
    const page = await read({}, testContext(), { targetBytes: fits });
    expect(checkPage(page)).toBe(83);
    expect(page.report).toMatchObject({
      end: "card_and_digest_fit",
      events: 83,
    });
  });

  it("logs only enums and numbers, never fixture text", async () => {
    calendarRangeFake({
      rows: BUSY_WEEK_ROWS,
      records: BUSY_MEET_RECORDS,
    }).install();
    const ctx = testContext(undefined, true);
    const page = await read({}, ctx);
    const line = calendarCardLogLine(page.report, {
      requests: 600 - ctx.policy.requestsRemaining(),
      cap: 600,
      digest: JSON.stringify(page.digest),
      card: JSON.stringify(page.card),
    });
    console.info(`Busy week log line: ${line}`);
    expect(line).toMatch(/^calendar card( [a-z_]+=([a-z_]+|\d+))+$/);
    expect(
      line
        .split(" ")
        .slice(2)
        .map((field) => field.split("=")[0]),
    ).toEqual([
      "end",
      "first_meet",
      "events",
      "offset",
      "next_offset",
      "requests",
      "cap",
      "meet_requests",
      "max_chain_requests",
      "chains_started",
      "chains_completed",
      "chains_stopped",
      "chains_failed",
      "chains_discarded",
      "peak_chains",
      "elapsed_ms",
      "digest_bytes",
      "card_bytes",
    ]);
    expect(line).toContain(
      ` digest_bytes=${bytes(page.digest)} card_bytes=${bytes(page.card)}`,
    );
    const texts = new Set<string>();
    const collect = (value: unknown): void => {
      if (typeof value === "string") {
        if (/[A-Za-z]/.test(value) && value.length >= 3) texts.add(value);
      } else if (value && typeof value === "object")
        Object.values(value).forEach(collect);
    };
    collect(BUSY_WEEK_ROWS);
    collect(page.card.events);
    expect(texts.size).toBeGreaterThan(100);
    expect([...texts].filter((text) => line.includes(text))).toEqual([]);
  });
});

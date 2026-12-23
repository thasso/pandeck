import { readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import {
  GoogleReadRefusal,
  LOCAL_POLICY,
  type GoogleReadContext,
} from "./googleApi.ts";
import {
  capCalendarEnvelope,
  fitCalendarAnswer,
} from "./googleCalendarBudget.ts";
import {
  prepareCalendarEventsRead,
  runCalendarEventsRead,
  type ListCalendarEventsParams,
} from "./googleCalendarRead.ts";
import {
  CALENDAR_CARD_ENVELOPE,
  CALENDAR_CARD_EVENTS,
} from "./test/googleCalendarCardFixture.ts";
import {
  BUSY_WEEK_ARGS,
  BUSY_WEEK_ROWS,
  BUSY_WEEK_ACCEPTED,
  BUSY_WEEK_ALL_ELIGIBLE,
  BUSY_TUESDAY,
  BUSY_MEET_RECORDS,
} from "./test/googleCalendarBusyWeek.ts";
import {
  calendarRangeFake,
  DECLINED_SELF,
  fakeMeetCode,
  timedCalendarRow,
} from "./test/googleCalendarRangeFake.ts";

import { GOOGLE_TEST_TOKEN } from "./test/googleReadFixtures.ts";

const DATE = "2026-07-06";
const SIZE_TEXT =
  "The Calendar answer could not be reduced below the tool output limit. Narrow the date range or add a query.";
const OFFSET_TEXT =
  "offset must be a whole number from 0 to 2000; pass nextOffset from a truncated answer.";
const ctx: GoogleReadContext = {
  accessToken: GOOGLE_TEST_TOKEN,
  timeZone: "Europe/Berlin",
  cacheKey: "synthetic-calendar",
  policy: LOCAL_POLICY,
};

// Only the documented output fields this test reads. Compile-time checking
// of the read result also catches accidental shape changes.
type Page = Awaited<ReturnType<typeof runCalendarEventsRead>> & {
  offset?: number;
  firstEventNumber?: number;
  truncated?: boolean;
  nextOffset?: number;
  scanLimitReached?: boolean;
  omittedEventCount?: number;
  moreBeyondFetched?: boolean;
  continuation?: string;
};
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
function read(
  args: ListCalendarEventsParams = {},
  target?: number,
  context = ctx,
): Promise<Page> {
  return runCalendarEventsRead(
    prepareCalendarEventsRead({ date: DATE, ...args }, context.timeZone),
    context,
    target,
  );
}

afterEach(() => vi.unstubAllGlobals());

async function collect(
  getPage: (offset: number) => Promise<Page>,
  expected: string[],
  options: { offset?: number; initialOrdinal?: number; maxPages?: number } = {},
) {
  const ids = [];
  const pages = [];
  let offset = options.offset ?? 0;
  for (let call = 0; call < (options.maxPages ?? 42); call++) {
    const page = await getPage(offset);
    expect(bytes(page)).toBeLessThanOrEqual(4244);
    expect(page.eventCount).toBe(page.events.length);
    if (page.firstEventNumber !== undefined)
      expect(page.firstEventNumber).toBe(
        (options.initialOrdinal ?? 1) + ids.length,
      );
    ids.push(...page.events.map((event) => event.id));
    pages.push(page);
    if (page.nextOffset === undefined) {
      expect(ids).toEqual(expected);
      return pages;
    }
    expect(page.nextOffset).toBeGreaterThan(offset);
    expect(page.nextOffset).toBeLessThanOrEqual(2000);
    offset = page.nextOffset;
  }
  throw new Error("Calendar did not terminate within the call bound");
}

const cases = [
  {
    name: "compact",
    args: { detailLevel: "compact" as const },
    dates: BUSY_WEEK_ARGS,
    ids: BUSY_WEEK_ALL_ELIGIBLE,
  },
  {
    name: "standard",
    args: {
      detailLevel: "standard" as const,
      includeDescriptions: true,
      includeDeclined: false,
    },
    dates: BUSY_WEEK_ARGS,
    ids: BUSY_WEEK_ACCEPTED,
  },
  {
    name: "full",
    args: { detailLevel: "full" as const },
    dates: BUSY_WEEK_ARGS,
    ids: BUSY_WEEK_ALL_ELIGIBLE,
  },
  {
    name: "render",
    args: { render: true },
    dates: BUSY_WEEK_ARGS,
    ids: BUSY_WEEK_ALL_ELIGIBLE,
  },
  {
    name: "render, maxResults 1",
    args: { render: true, maxResults: 1 },
    dates: BUSY_WEEK_ARGS,
    ids: BUSY_WEEK_ALL_ELIGIBLE,
  },
  {
    name: "date",
    args: { render: true },
    dates: { date: "2026-07-07" },
    ids: BUSY_TUESDAY,
  },
  {
    name: "date, maxResults 1",
    args: { render: true, maxResults: 1 },
    dates: { date: "2026-07-07" },
    ids: BUSY_TUESDAY,
  },
];

test.each(cases)(
  "stable busy-week coverage: $name",
  async ({ name, dates, args, ids }) => {
    const fake = calendarRangeFake({
      rows: BUSY_WEEK_ROWS,
      pageSize: 7,
      records: BUSY_MEET_RECORDS,
      returnCancelled: true,
    });
    fake.install();
    const pages = await collect(
      (offset) =>
        runCalendarEventsRead(
          prepareCalendarEventsRead(
            { ...dates, ...args, offset },
            ctx.timeZone,
          ),
          ctx,
        ),
      ids,
    );
    if (args.render)
      expect(pages.every((page) => page.detailLevel === "full")).toBe(true);
    // Optional synthetic fixture receipt for delivery, not routine test output.
    if (process.env.CALENDAR_FIXTURE_RECEIPT === "1")
      process.stdout.write(
        `${name}: ${pages.length} pages, bytes=${pages.map(bytes).join(",")}\n`,
      );
  },
);

test("raw cursors consume leading and interior filtered rows without Meet lookups", async () => {
  function meetRow(id: string, index: number, extra = {}) {
    return timedCalendarRow(id, {
      conferenceData: { conferenceId: fakeMeetCode(index) },
      ...extra,
    });
  }
  const fake = calendarRangeFake({
    returnCancelled: true,
    pageSize: 7,
    rows: [
      ...Array.from({ length: 30 }, (_, index) =>
        meetRow(`declined-${index}`, index, DECLINED_SELF),
      ),
      meetRow("allowed-a", 30),
      meetRow("cancelled-a", 31, { status: "cancelled" }),
      meetRow("declined-inner", 32, DECLINED_SELF),
      meetRow("allowed-b", 33),
      meetRow("cancelled-b", 34, { status: "cancelled" }),
      meetRow("allowed-c", 35),
    ],
  });
  fake.install();
  const lookups: string[][] = [];
  const pages = await collect(
    async (offset) => {
      const start = fake.meetLookups.length;
      const result = await read({
        includeDeclined: false,
        includeMeetRecords: true,
        maxResults: 1,
        offset,
      });
      lookups.push(fake.meetLookups.slice(start));
      return result;
    },
    ["allowed-a", "allowed-b", "allowed-c"],
  );
  expect(pages.map((page) => page.nextOffset)).toEqual([33, 35, undefined]);
  expect(pages[0]?.firstEventNumber).toBe(1);
  expect(lookups).toEqual([["allowed-a"], ["allowed-b"], ["allowed-c"]]);
  expect(
    fake.calendarRequests.every(
      (url) => url.searchParams.get("showDeleted") === "false",
    ),
  ).toBe(true);

  const skipped = fake.meetLookups.length;
  const afterTen = await read({
    offset: 10,
    maxResults: 1,
    includeMeetRecords: true,
  });
  expect(afterTen.events.map(({ id }) => id)).toEqual(["declined-10"]);
  expect(afterTen.firstEventNumber).toBe(11);
  expect(fake.meetLookups.slice(skipped)).toEqual(["declined-10"]);
});

test("a window with 500 filtered rows continues without events", async () => {
  calendarRangeFake({
    pageSize: 70,
    rows: [
      ...Array.from({ length: 600 }, (_, index) =>
        timedCalendarRow(`ignored-${index}`, DECLINED_SELF),
      ),
      timedCalendarRow("later"),
    ],
  }).install();
  const pages = await collect(
    (offset) => read({ offset, includeDeclined: false }),
    ["later"],
  );
  expect(pages[0]).toMatchObject({
    eventCount: 0,
    offset: 0,
    nextOffset: 500,
    omittedEventCount: 0,
    moreBeyondFetched: true,
  });
  expect(pages[0]?.continuation).toBe(
    "No events matched in this part of the range. Call again with exactly the same arguments plus offset=500 to continue; if this was a rendered card, keep render:true. Events can repeat or be skipped if the calendar changes between calls.",
  );
});

test("issues 2,000 at the boundary, then gives the exact terminal continuation", async () => {
  calendarRangeFake({
    rows: Array.from({ length: 2100 }, (_, index) =>
      timedCalendarRow(`dense-${index}`),
    ),
  }).install();
  const pages = await collect(
    (offset) => read({ offset, maxResults: 1 }),
    ["dense-1998", "dense-1999", "dense-2000"],
    { offset: 1998, initialOrdinal: 1999, maxPages: 4 },
  );
  expect(pages.map((page) => page.nextOffset)).toEqual([1999, 2000, undefined]);
  expect(pages[2]).toMatchObject({
    truncated: true,
    scanLimitReached: true,
    eventCount: 1,
    offset: 2000,
    firstEventNumber: 2001,
    omittedEventCount: 99,
    moreBeyondFetched: false,
    continuation:
      "Showing events 2001–2001. This range has too many calendar entries to page through further; narrow the date range or add a query to see the rest.",
  });
  expect(pages[2]).not.toHaveProperty("nextOffset");
  for (const offset of [2001, 0.1, -1, Number.NaN]) {
    expect(() =>
      prepareCalendarEventsRead({ date: DATE, offset }, ctx.timeZone),
    ).toThrow(OFFSET_TEXT);
  }
});

test("caps escaped envelope strings, including on an empty scan-limit page", async () => {
  const escaped = '"\\\u0001'.repeat(100);
  const envelope = { summary: escaped, timeZone: "Z".repeat(200) };
  const calendarId = "📅".repeat(300);
  for (const offset of [0, 1999]) {
    const query = "😀\u0001".repeat(offset === 0 ? 5000 : 14);
    calendarRangeFake({
      ...envelope,
      rows:
        offset === 0
          ? []
          : Array.from({ length: 2500 }, (_, index) =>
              timedCalendarRow(`declined-${index}`, {
                ...DECLINED_SELF,
                description: query,
              }),
            ),
    }).install();
    const page = await read({
      offset,
      query,
      calendarId,
      includeDeclined: false,
    });
    expect(page.events).toEqual([]);
    expect(bytes(page)).toBeLessThan(4244);
    for (const key of [
      "calendarId",
      "calendarSummary",
      "query",
      "calendarTimeZone",
    ] as const) {
      expect(page[key]?.endsWith("…")).toBe(true);
      expect(bytes(page[key])).toBeLessThanOrEqual(
        key === "calendarTimeZone" ? 64 : 128,
      );
    }
    if (offset > 0) {
      expect(page).toMatchObject({
        truncated: true,
        scanLimitReached: true,
        moreBeyondFetched: true,
        continuation:
          "This range has too many calendar entries to page through further; narrow the date range or add a query.",
      });
      expect(page).not.toHaveProperty("nextOffset");
    }
  }
});

test("L0 is byte-exact, L1 strips only invisible fields, L2 discloses cuts that save bytes", () => {
  const envelope = { calendarId: "primary" };
  const candidates = [
    {
      id: "one",
      title: "Synthetic meeting",
      attendees: [{ displayName: "Long attendee name".repeat(30) }],
      description: "D".repeat(1000),
      meetRecords: [
        {
          participants: Array.from({ length: 12 }, (_, i) => ({
            displayName: `Guest ${i}`.repeat(5),
          })),
          artifacts: [{ textPreview: "Transcript ".repeat(75) }],
        },
      ],
    },
  ];
  const size = bytes({ ...envelope, eventCount: 1, events: candidates });
  const fitAt = (targetBytes: number) =>
    fitCalendarAnswer(envelope, candidates, { paging: "none", targetBytes });
  expect(fitAt(size)).toMatchObject({
    level: 0,
    payload: { events: candidates },
  });
  const l1 = fitAt(size - 1);
  expect(l1).toMatchObject({
    level: 1,
    payload: { reducedFields: ["attendees"] },
  });
  expect(l1?.payload.events[0]).not.toHaveProperty("descriptionShortened");
  const l2 = fitAt(1550);
  expect(l2).toMatchObject({
    level: 2,
    payload: {
      events: [
        {
          description: `${"D".repeat(500)}…`,
          descriptionShortened: true,
          meetRecords: [{ participantsOmitted: 2 }],
        },
      ],
    },
  });
  expect(
    l2?.payload.events[0]?.meetRecords[0].artifacts[0].textPreview,
  ).toHaveLength(201);
  expect(l2?.payload.events[0]?.meetRecords[0].participants).toHaveLength(10);
});

test("the web parity fixture matches the actual L0 and L1 fitter output", () => {
  const original = fitCalendarAnswer(
    CALENDAR_CARD_ENVELOPE,
    CALENDAR_CARD_EVENTS,
    { paging: "none" },
  );
  const trimmed = fitCalendarAnswer(
    CALENDAR_CARD_ENVELOPE,
    CALENDAR_CARD_EVENTS,
    { paging: "none", targetBytes: bytes(original?.payload) - 1 },
  );
  expect(original?.level).toBe(0);
  expect(trimmed?.level).toBe(1);
  const webFixture = readFileSync(
    new URL(
      "../../web/src/components/calendarCardBudget.fixture.json",
      import.meta.url,
    ),
    "utf8",
  );
  expect(JSON.parse(webFixture)).toEqual({
    original: original?.payload,
    trimmed: trimmed?.payload,
  });
});

test("transactional byte boundary retains the prior projection and does not skip or over-enrich", async () => {
  const ids = [
    "boundary-a",
    "boundary-b",
    "boundary-c",
    "boundary-d",
    "boundary-e",
  ];
  const rows = ids.map((id, index) =>
    timedCalendarRow(id, {
      description: "d".repeat(501 + index),
      conferenceData: { conferenceId: fakeMeetCode(index) },
      attendees: [{ displayName: "Long name".repeat(40) }],
    }),
  );
  const fake = calendarRangeFake({ rows, pageSize: 3 });
  fake.install();
  const observed: string[][] = [];
  const target = 3340;
  const pages = await collect(
    async (offset) => {
      const start = fake.meetLookups.length;
      const page = await read({ render: true, offset }, target);
      observed.push(fake.meetLookups.slice(start));
      return page;
    },
    ["boundary-a", "boundary-b", "boundary-c", "boundary-d", "boundary-e"],
  );
  expect(pages.map((page) => page.events.map(({ id }) => id))).toEqual([
    ["boundary-a", "boundary-b"],
    ["boundary-c", "boundary-d"],
    ["boundary-e"],
  ]);
  expect(observed).toEqual([
    ["boundary-a", "boundary-b", "boundary-c"],
    ["boundary-c", "boundary-d", "boundary-e"],
    ["boundary-e"],
  ]);
  expect(pages[0]?.reducedFields).toContain("attendees");
  expect(pages[0]?.events.map((event) => event.description)).toEqual([
    "d".repeat(501),
    "d".repeat(502),
  ]);
  expect(pages[0]?.events.every((event) => !event.descriptionShortened)).toBe(
    true,
  );
  // The byte rejection at C must leave exactly the projection committed for
  // A+B. Hitting maxResults at C obtains that state without attempting a refit.
  const committed = await read({ render: true, maxResults: 2 }, target);
  expect(JSON.stringify(pages[0]?.events)).toBe(
    JSON.stringify(committed.events),
  );
  expect(pages[0]?.reducedFields).toEqual(committed.reducedFields);
  expect(pages[0]).toMatchObject({
    nextOffset: 2,
    omittedEventCount: 3,
    moreBeyondFetched: false,
  });
});

test("unpaged retry fits the final event after a single raw-only Google lookahead", async () => {
  const rows = [
    timedCalendarRow("fit-final-a", {
      location: "A".repeat(760),
      conferenceData: { conferenceId: fakeMeetCode(0) },
    }),
    timedCalendarRow("fit-final-b", {
      location: "B".repeat(760),
      conferenceData: { conferenceId: fakeMeetCode(1) },
    }),
    timedCalendarRow("filtered-lookahead", {
      ...DECLINED_SELF,
      conferenceData: { conferenceId: fakeMeetCode(2) },
    }),
  ];
  const fake = calendarRangeFake({ rows, pageSize: 2 });
  fake.install();
  const args = { includeMeetRecords: true, includeDeclined: false };
  const answer = await read(args, 3000);
  expect(answer.events.map(({ id }) => id)).toEqual([
    "fit-final-a",
    "fit-final-b",
  ]);
  expect(answer.truncated).toBe(false);
  expect(answer).not.toHaveProperty("nextOffset");
  expect(answer.reducedFields).toContain("attendeeSummary");
  expect(fake.calendarRequests).toHaveLength(2);
  expect(fake.meetLookups).toEqual(["fit-final-a", "fit-final-b"]);

  // A token after the lookahead means the last event has not been proved.
  const unresolved = calendarRangeFake({
    rows: [
      ...rows,
      timedCalendarRow("another-filtered", DECLINED_SELF),
      timedCalendarRow("further-filtered", DECLINED_SELF),
    ],
    pageSize: 2,
  });
  unresolved.install();
  const continued = await read(args, 3000);
  expect(continued.events.map(({ id }) => id)).toEqual(["fit-final-a"]);
  expect(continued).toMatchObject({
    truncated: true,
    nextOffset: 1,
    omittedEventCount: 1,
    moreBeyondFetched: true,
  });
  expect(unresolved.calendarRequests).toHaveLength(2);
  expect(unresolved.meetLookups).toEqual(["fit-final-a", "fit-final-b"]);
});

test.each(["😀", '"\\\u0001'])(
  "oversized row takes a capped floor or the classified refusal: %j",
  async (glyph) => {
    const source = {
      id: glyph.repeat(1024),
      title: glyph.repeat(300),
      location: glyph.repeat(300),
      htmlLink: `https://example.test/${glyph.repeat(2000)}`,
      description: glyph.repeat(1000),
      conferenceLinks: [{ uri: `https://zoom.us/j/${glyph.repeat(500)}` }],
      localStart: glyph.repeat(200),
      localEnd: glyph.repeat(200),
      duration: glyph.repeat(200),
      selfAttendee: { responseStatus: glyph.repeat(200) },
      meetRecords: [
        {
          artifacts: Array.from({ length: 50 }, () => ({
            textPreview: glyph.repeat(400),
          })),
          artifactErrors: Array(20).fill(glyph.repeat(20)),
          participants: Array.from({ length: 30 }, () => ({
            participantSessions: Array(10).fill({
              localStart: glyph.repeat(40),
            }),
          })),
        },
      ],
    };
    const envelope = capCalendarEnvelope({
      calendarId: glyph.repeat(500),
      calendarSummary: glyph.repeat(500),
      calendarTimeZone: glyph.repeat(500),
      query: glyph.repeat(500),
    });
    const fit = fitCalendarAnswer(envelope, [source], {
      paging: "worst",
      floor: true,
    });
    expect(fit?.level).toBe(4);
    const floor = fit?.payload.events[0];
    expect(floor?.omittedDetails).toEqual([
      "conferenceLinks",
      "description",
      "duration",
      "htmlLink",
      "id",
      "localEnd",
      "localStart",
      "location",
      "meetRecords",
      "selfAttendee",
      "title",
    ]);
    expect(floor).not.toHaveProperty("htmlLink");
    expect(floor).not.toHaveProperty("meetRecords");
    expect(bytes(floor?.id)).toBeLessThanOrEqual(256);
    expect(bytes(floor?.localStart)).toBeLessThanOrEqual(64);
    expect(bytes(fit?.payload)).toBeLessThanOrEqual(4244);

    calendarRangeFake({
      rows: [timedCalendarRow("too-big", { description: source.description })],
    }).install();
    await expect(read({ render: true }, 300)).rejects.toMatchObject({
      code: "input",
      message: SIZE_TEXT,
    });
    await expect(read({}, 300)).rejects.toBeInstanceOf(GoogleReadRefusal);
  },
);

test("Meet failure propagates and an aborted scan never starts another request", async () => {
  const fake = calendarRangeFake({
    meetFailure: true,
    rows: [
      timedCalendarRow("meet-failure", {
        conferenceData: { conferenceId: fakeMeetCode(0) },
      }),
    ],
  });
  fake.install();
  await expect(read({ render: true })).rejects.toMatchObject({ status: 500 });
  expect(fake.meetLookups).toEqual(["meet-failure"]);

  const during = calendarRangeFake({
    rows: [
      timedCalendarRow("will-abort", {
        conferenceData: { conferenceId: fakeMeetCode(0) },
      }),
    ],
  });
  const controller = new AbortController();
  vi.stubGlobal("fetch", (url: string) => {
    const response = during.respond(new URL(url));
    controller.abort(new Error("synthetic Calendar abort"));
    return Promise.resolve(response);
  });
  await expect(
    read({ render: true }, undefined, { ...ctx, signal: controller.signal }),
  ).rejects.toThrow("synthetic Calendar abort");
  expect(during.calendarRequests).toHaveLength(1);
  expect(during.meetLookups).toEqual([]);
});

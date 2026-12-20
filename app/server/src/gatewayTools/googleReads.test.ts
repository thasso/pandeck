/**
 * The edge's five Google reads (Task-1574 plan v03): parity with the local
 * literals plus only `timeZone` (AC1), destinations and redirects (AC1b),
 * the area gate (AC3), nested failures, aborts and the export fallback
 * (AC4b), the zone (AC5), budgets (AC6), answer shapes (AC6b), per-user
 * caches (AC8), the log lines (AC11) and the descriptors' bounds. Through
 * the tool host over `EDGE_TOOLS`, with global `fetch` stubbed by the shared
 * fake Google. Every token, subject, email and id is fake.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { clearCalendarTimeZoneCaches } from "../googleCalendarRead.ts";
import { clearGmailLabelCaches } from "../googleGmailRead.ts";
import {
  GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
  GOOGLE_DRIVE_GET_FILE_DESCRIPTION,
  GOOGLE_DRIVE_SEARCH_FILES_DESCRIPTION,
  GOOGLE_GMAIL_READ_DESCRIPTION,
  GOOGLE_MEET_LIST_RECORDS_DESCRIPTION,
  googleCalendarListEventsParamsSchema,
  googleDriveGetFileParamsSchema,
  googleDriveSearchFilesParamsSchema,
  googleGmailReadParamsSchema,
  googleMeetListRecordsParamsSchema,
} from "../googleReadSchemas.ts";
import {
  BUSY_WEEK_ARGS,
  BUSY_WEEK_ROWS,
  BUSY_WEEK_ALL_ELIGIBLE,
  BUSY_MEET_RECORDS,
} from "../test/googleCalendarBusyWeek.ts";
import {
  CALENDAR_CARD_GUIDANCE,
  CALENDAR_CARD_ROW_FIELDS,
  CALENDAR_FIRST_EVENT_CONTINUATION,
} from "../test/googleCalendarCardFixture.ts";
import { meetRows } from "../test/googleCalendarChainFixtures.ts";
import {
  calendarRangeFake,
  calendarRouteBoundaryRow,
  calendarRouteRows,
} from "../test/googleCalendarRangeFake.ts";
import * as L from "../test/googleReadLiterals.ts";
import {
  GOOGLE_401_BODY,
  GOOGLE_403_INSUFFICIENT_PERMISSIONS_BODY,
  GOOGLE_403_SCOPE_INSUFFICIENT_BODY,
  GOOGLE_500_BODY,
  GOOGLE_TEST_DATE,
  GOOGLE_TEST_TOKEN,
  type GoogleFetchStub,
  type GoogleResponder,
  failPath,
  prefixThenErrorResponse,
  stubGoogleFetch,
} from "../test/googleReadFixtures.ts";
import type { ObjectSchema } from "./descriptor.ts";
import { GOOGLE_EDGE_READS } from "./googleReads.ts";
import { createToolHost, type ToolCaller } from "./host.ts";
import type { CredentialOutcome } from "./toolCredential.ts";
import { EDGE_TOOLS } from "./tools.ts";

vi.mock("../googleCalendarRead.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../googleCalendarRead.ts")>();
  return {
    ...actual,
    runCalendarEventsRead: (
      read: Parameters<typeof actual.runCalendarEventsRead>[0],
      ctx: Parameters<typeof actual.runCalendarEventsRead>[1],
    ) =>
      actual.runCalendarEventsRead(
        read,
        ctx,
        read.calendarId === "synthetic-small-budget" ? 300 : undefined,
      ),
  };
});

const SCOPE = (...names: string[]) =>
  names.map((name) => `https://www.googleapis.com/auth/${name}`).join(" ");
const ALL_SCOPES = `openid ${SCOPE(
  "userinfo.email",
  "gmail.modify",
  "drive.readonly",
  "calendar.readonly",
  "meetings.space.readonly",
)}`;
/** 2026-12-04T13:05:07.890Z: the log line keeps the second. */
const EXPIRES_AT = Date.UTC(2026, 11, 4, 13, 5, 7, 890);
const EMAIL = "ada.edge@example.test";

function viewOf(overrides: Record<string, unknown> = {}) {
  return {
    kind: "google-oauth",
    subject: "subject-a",
    email: EMAIL,
    scope: ALL_SCOPES,
    accessToken: GOOGLE_TEST_TOKEN,
    expiresAt: EXPIRES_AT,
    ...overrides,
  };
}

const BERLIN = { timeZone: "Europe/Berlin" } as const;
const MEET_FULL = {
  includeArtifacts: true,
  includeTranscriptEntries: true,
  detailLevel: "full",
} as const;

const UNREADABLE = "Google's answer could not be read.";
const TOO_LARGE = "Google's answer was too large to read.";
const NO_ANSWER = "Google did not answer; try again.";
const REJECTED =
  "Google rejected the credential; connect Google again on the gateway's page.";
const notGranted = (area: string) =>
  `Google did not grant ${area}; connect Google again on the gateway's page and allow it.`;

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  clearGmailLabelCaches();
  clearCalendarTimeZoneCaches();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function callerOf(
  view: object = viewOf(),
  signal?: AbortSignal,
): ToolCaller & { reads: string[] } {
  const reads: string[] = [];
  return {
    clientId: "client-google-1",
    exposed: () => true,
    reads,
    ...(signal ? { signal } : {}),
    credential: (integration) => {
      reads.push(integration);
      return Promise.resolve<CredentialOutcome>({
        ok: true,
        credential: JSON.stringify(view),
      });
    },
  };
}

const host = () =>
  createToolHost(EDGE_TOOLS, { log: (line) => lines.push(line) });

async function call(
  name: string,
  args: object,
  caller: ToolCaller = callerOf(),
) {
  return host().call(name, args, caller);
}

/** The ok answer's payload. */
async function payload(name: string, args: object, caller?: ToolCaller) {
  const answer = await call(name, args, caller);
  assert.ok(answer.ok, JSON.stringify(answer));
  return JSON.parse(answer.text) as Record<string, unknown>;
}

async function failsWith(
  name: string,
  args: object,
  message: string,
  caller?: ToolCaller,
) {
  assert.deepEqual(await call(name, args, caller), {
    ok: false,
    code: "tool_error",
    message,
  });
}

/** Every request went to a fixture route with the view's token. */
function assertRouted(stub: GoogleFetchStub): void {
  assert.deepEqual(stub.unrouted, []);
  for (const request of stub.seen)
    assert.equal(request.auth, `Bearer ${GOOGLE_TEST_TOKEN}`);
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("Calendar card mode through the tool host", () => {
  const name = "google_calendar_list_events";
  const requestCard = (view?: object) => ({
    ...callerOf(view),
    cardPayload: true as const,
  });

  test("separates the busy week from its digest, adds the zone and preserves paging copy", async () => {
    calendarRangeFake({
      rows: BUSY_WEEK_ROWS,
      records: BUSY_MEET_RECORDS,
    }).install();
    const tools = host();
    const args = { ...BUSY_WEEK_ARGS, ...BERLIN };
    const answer = await tools.callForClient(name, args, requestCard());
    assert.ok(answer.ok && answer.cardPayload);
    assert.ok(Buffer.byteLength(answer.text) <= 4_500);
    assert.ok(Buffer.byteLength(answer.cardPayload) <= 200_000);
    const digest = JSON.parse(answer.text);
    const card = JSON.parse(answer.cardPayload);
    assert.equal(digest.cardShown, true);
    assert.equal(digest.eventCount, 39);
    assert.deepEqual(
      card.events.map((row: { id: string }) => row.id),
      BUSY_WEEK_ALL_ELIGIBLE,
    );
    assert.equal(digest.truncated, undefined);
    assert.equal(card.truncated, undefined);
    assert.ok(!answer.text.includes("calendar/event?eid="));
    for (const result of [digest, card])
      assert.equal(result.timeZone, "Europe/Berlin");
    // One card line, right after the call's outcome line, sized as published.
    assert.equal(lines.length, 3);
    assert.match(
      lines[1]!,
      /^tool google_calendar_list_events client client-google-1 ok \d+ms$/,
    );
    assert.match(
      lines[2]!,
      new RegExp(
        `^calendar card end=end_of_range first_meet=none events=39 offset=0 next_offset=none requests=\\d+ cap=600 .* digest_bytes=${Buffer.byteLength(answer.text)} card_bytes=${Buffer.byteLength(answer.cardPayload)}$`,
      ),
    );
    for (const row of card.events as { id: string; summary?: string }[])
      for (const text of [row.id, row.summary])
        if (text) assert.ok(!lines[2]!.includes(text), text);
    lines = [];
    const paged = await tools.callForClient(
      name,
      { ...args, maxResults: 1 },
      requestCard(),
    );
    assert.ok(paged.ok && paged.cardPayload);
    const page = JSON.parse(paged.text);
    assert.equal(page.nextOffset, 1);
    assert.equal(page.presentationGuidance, CALENDAR_CARD_GUIDANCE);
    assert.equal(page.rowFields, CALENDAR_CARD_ROW_FIELDS);
    assert.equal(page.continuation, CALENDAR_FIRST_EVENT_CONTINUATION);
    assert.equal(
      JSON.parse(paged.cardPayload).continuation,
      CALENDAR_FIRST_EVENT_CONTINUATION,
    );
    assert.match(
      lines.at(-1)!,
      /^calendar card end=max_results first_meet=none events=1 offset=0 next_offset=1 /,
    );
    lines = [];
    const old = await tools.callForClient(name, args, callerOf());
    assert.ok(old.ok);
    assert.ok(!lines.some((line) => line.startsWith("calendar card")));
    assert.equal(old.cardPayload, undefined);
    assert.equal(JSON.parse(old.text).cardShown, undefined);
    assert.ok(Buffer.byteLength(old.text) <= 4_500);
  });

  test("only the card call can spend more than 200 Google requests", async () => {
    const rows = meetRows(3);
    const make = () =>
      calendarRangeFake({
        rows,
        records: ["e-0", "e-1", "e-2"],
        participants: 90,
      });
    const count = (fake: ReturnType<typeof make>) =>
      [...fake.requestsByPath.values()].reduce((a, b) => a + b, 0);
    const fake = make();
    fake.install();
    const tools = host();
    const args = {
      date: GOOGLE_TEST_DATE,
      ...BERLIN,
      detailLevel: "compact",
      includeMeetRecords: true,
      includeMeetArtifacts: true,
    };
    const answer = await tools.callForClient(name, args, requestCard());
    assert.ok(answer.ok && answer.cardPayload);
    assert.equal(JSON.parse(answer.cardPayload).eventCount, 3);
    assert.equal(count(fake), 283);
    const cardLines = lines.filter((line) => line.startsWith("calendar card"));
    assert.equal(cardLines.length, 1);
    assert.match(
      cardLines[0]!,
      / requests=283 cap=600 meet_requests=282 max_chain_requests=94 /,
    );
    const plain = make();
    plain.install();
    assert.deepEqual(await tools.callForClient(name, args, callerOf()), {
      ok: false,
      code: "tool_error",
      message: TOO_LARGE,
    });
    assert.equal(count(plain), 200);
  });

  test.each([{}, { includeMeetRecords: false, includeMeetArtifacts: false }])(
    "requires the Meet grant before any Google read, flags %j",
    async (flags) => {
      const calendarOnly = viewOf({
        scope: `openid ${SCOPE("calendar.readonly")}`,
      });
      const fake = calendarRangeFake({ rows: [] });
      fake.install();
      const tools = host();
      const args = { date: GOOGLE_TEST_DATE, ...flags };
      assert.deepEqual(
        await tools.callForClient(name, args, requestCard(calendarOnly)),
        { ok: false, code: "tool_error", message: notGranted("Meet") },
      );
      assert.equal(fake.requestsByPath.size, 0);
      assert.ok(!lines.some((line) => line.startsWith("calendar card")));
      const plain = await tools.callForClient(
        name,
        args,
        callerOf(calendarOnly),
      );
      assert.ok(plain.ok);
      assert.ok(fake.requestsByPath.size > 0);
      // Even an opted-in caller object cannot select card mode on /mcp.
      const mcp = await tools.mcpCall(name, args, requestCard(calendarOnly));
      assert.ok(mcp.ok);
      assert.equal(mcp.cardPayload, undefined);
      assert.equal(JSON.parse(mcp.text).cardShown, undefined);
      assert.ok(!lines.some((line) => line.startsWith("calendar card")));
    },
  );

  test("counts the Calendar timezone read in the card line's requests", async () => {
    const fake = calendarRangeFake({ rows: meetRows(2) });
    fake.install();
    const answer = await host().callForClient(
      name,
      { date: GOOGLE_TEST_DATE },
      requestCard(),
    );
    assert.ok(answer.ok && answer.cardPayload);
    assert.equal(
      fake.requestsByPath.get("/calendar/v3/users/me/settings/timezone"),
      1,
    );
    const total = [...fake.requestsByPath.values()].reduce((a, b) => a + b, 0);
    assert.equal(total, 4);
    const cardLines = lines.filter((line) => line.startsWith("calendar card"));
    assert.deepEqual(cardLines.length, 1);
    assert.match(
      cardLines[0]!,
      /^calendar card end=end_of_range first_meet=none events=2 offset=0 next_offset=none requests=4 cap=600 meet_requests=2 max_chain_requests=1 chains_started=2 chains_completed=2 chains_stopped=0 chains_failed=0 chains_discarded=0 peak_chains=2 elapsed_ms=\d+ digest_bytes=\d+ card_bytes=\d+$/,
    );
  });

  test("a failed card call logs no card line", async () => {
    calendarRangeFake({
      rows: meetRows(1),
      gate: async (url) =>
        url.pathname === "/v2/conferenceRecords"
          ? json({ error: { code: 401 } }, 401)
          : undefined,
    }).install();
    const answer = await host().callForClient(
      name,
      { date: GOOGLE_TEST_DATE, ...BERLIN },
      requestCard(),
    );
    assert.ok(!answer.ok);
    assert.equal(lines.length, 2);
    assert.match(
      lines[1]!,
      /^tool google_calendar_list_events client client-google-1 tool_error \d+ms$/,
    );
  });
});

describe("Calendar byte-bounded edge contract", () => {
  const tool = "google_calendar_list_events";
  test("the descriptor tells callers when to continue and when to narrow", () => {
    const calendar = GOOGLE_EDGE_READS.find((entry) => entry.name === tool)!;
    assert.ok(
      calendar.description.endsWith(
        "Answers are size-bounded: reducedFields and omittedDetails name trimmed detail; when nextOffset is present, repeat the call with offset=nextOffset; when scanLimitReached is true, narrow the range or add a query instead.",
      ),
    );
    assert.ok(calendar.description.length <= 1024);
    assert.ok(JSON.stringify(calendar.inputSchema).length <= 4096);
    assert.deepEqual(calendar.inputSchema.properties.offset, {
      type: "number",
      description:
        "Continuation cursor, a whole number from 0 to 2000. Pass nextOffset from a truncated answer, with every other argument unchanged.",
    });
  });

  test("the host serializes a near-limit complete answer", async () => {
    calendarRangeFake({ rows: [calendarRouteBoundaryRow()] }).install();
    const args = { date: GOOGLE_TEST_DATE, detailLevel: "full", ...BERLIN };
    const answer = await call(tool, args);
    assert.ok(answer.ok, JSON.stringify(answer));
    const edge = JSON.parse(answer.text);
    const { timeZone, ...core } = edge;
    assert.equal(timeZone, "Europe/Berlin");
    const coreBytes = Buffer.byteLength(JSON.stringify(core));
    assert.ok(
      coreBytes >= 4228 && coreBytes <= 4244,
      `Core page was ${coreBytes} bytes`,
    );
    assert.ok(Buffer.byteLength(answer.text) <= 4500);
    assert.equal(core.nextOffset, undefined);
  });

  test("the host serializes a paged answer and its floored continuation", async () => {
    calendarRangeFake({ rows: calendarRouteRows() }).install();
    const args = { date: GOOGLE_TEST_DATE, detailLevel: "full", ...BERLIN };
    const answer = await call(tool, args);
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.ok(Buffer.byteLength(answer.text) <= 4500);
    const page = JSON.parse(answer.text);
    assert.equal(page.nextOffset, 1);
    assert.ok(page.reducedFields.includes("markdownLink"));
    assert.equal(page.events[0].descriptionShortened, true);
    const tail = await call(tool, { ...args, offset: 1 });
    assert.ok(tail.ok, JSON.stringify(tail));
    assert.ok(Buffer.byteLength(tail.text) <= 4500);
    assert.ok(
      JSON.parse(tail.text).events[0].omittedDetails.includes("location"),
    );
  });

  test("the host classifies offset and size refusals without substituting a generic Google error", async () => {
    const fake = calendarRangeFake({ rows: [] });
    fake.install();
    const caller = callerOf();
    await failsWith(
      tool,
      { date: GOOGLE_TEST_DATE, offset: 2001, ...BERLIN },
      "offset must be a whole number from 0 to 2000; pass nextOffset from a truncated answer.",
      caller,
    );
    assert.deepEqual(caller.reads, []);
    assert.deepEqual(fake.calendarRequests, []);
    await failsWith(
      tool,
      {
        date: GOOGLE_TEST_DATE,
        calendarId: "synthetic-small-budget",
        ...BERLIN,
      },
      "The Calendar answer could not be reduced below the tool output limit. Narrow the date range or add a query.",
      caller,
    );
    assert.equal(fake.calendarRequests.length, 1);
  });
});

// ---------------------------------------------------------------- AC1

describe("AC1 parity: the local literal plus only timeZone", () => {
  const rows: Array<[string, string, object, string, string]> = [
    [
      "calendar day",
      "google_calendar_list_events",
      { date: GOOGLE_TEST_DATE },
      L.CALENDAR_PLAIN,
      L.CALENDAR_PLAIN_REQUESTS,
    ],
    [
      "drive search, two pages",
      "google_drive_search_files",
      { query: "Planning", maxResults: 3 },
      L.DRIVE_SEARCH_PLAIN,
      L.DRIVE_SEARCH_PLAIN_REQUESTS,
    ],
    [
      "drive folder listing",
      "google_drive_search_files",
      {
        folderId: "https://drive.google.com/drive/folders/folder-1",
        date: GOOGLE_TEST_DATE,
        meetingArtifactsOnly: true,
      },
      L.DRIVE_SEARCH_FOLDER,
      L.DRIVE_SEARCH_FOLDER_REQUESTS,
    ],
    [
      "drive Doc export",
      "google_drive_get_file",
      { fileId: "doc-1" },
      L.DRIVE_GET_DOC,
      L.DRIVE_GET_DOC_REQUESTS,
    ],
    [
      "drive alt=media",
      "google_drive_get_file",
      { fileId: "txt-1" },
      L.DRIVE_GET_TEXT,
      L.DRIVE_GET_TEXT_REQUESTS,
    ],
    [
      "drive truncation",
      "google_drive_get_file",
      { fileId: "long-1" },
      L.DRIVE_GET_TRUNCATED,
      L.DRIVE_GET_TRUNCATED_REQUESTS,
    ],
    [
      "gmail search",
      "google_gmail_read",
      {
        mode: "search",
        query: "newer:2026/07/01",
        labelIds: ["INBOX", " Label_1 "],
        maxResults: 5,
      },
      L.GMAIL_SEARCH,
      L.GMAIL_SEARCH_REQUESTS,
    ],
    [
      "gmail thread",
      "google_gmail_read",
      { mode: "thread", threadId: "th-1" },
      L.GMAIL_THREAD,
      L.GMAIL_THREAD_REQUESTS,
    ],
    [
      "gmail message",
      "google_gmail_read",
      { mode: "message", messageId: "msg-1" },
      L.GMAIL_MESSAGE,
      L.GMAIL_MESSAGE_REQUESTS,
    ],
    [
      "meet range",
      "google_meet_list_records",
      {
        from: "2026-07-06T00:00:00+02:00",
        to: "2026-07-07T00:00:00+02:00",
        ...MEET_FULL,
      },
      L.MEET_RANGE,
      L.MEET_RANGE_REQUESTS,
    ],
    [
      "meet artifacts",
      "google_meet_list_records",
      { date: GOOGLE_TEST_DATE, ...MEET_FULL },
      L.MEET_ARTIFACTS,
      L.MEET_ARTIFACTS_REQUESTS,
    ],
    [
      "meet participants",
      "google_meet_list_records",
      {
        date: GOOGLE_TEST_DATE,
        includeParticipants: true,
        includeParticipantSessions: true,
        ...MEET_FULL,
      },
      L.MEET_PARTICIPANTS,
      L.MEET_PARTICIPANTS_REQUESTS,
    ],
    [
      "meet calendar matches",
      "google_meet_list_records",
      {
        date: GOOGLE_TEST_DATE,
        includeCalendarMatches: true,
        includeSpaceDetails: true,
        ...MEET_FULL,
      },
      L.MEET_CALENDAR_MATCHES,
      L.MEET_CALENDAR_MATCHES_REQUESTS,
    ],
  ];
  for (const [label, name, args, literal, requests] of rows)
    test(label, async () => {
      const stub = stubGoogleFetch();
      assert.deepEqual(await payload(name, { ...args, ...BERLIN }), {
        ...JSON.parse(literal),
        timeZone: "Europe/Berlin",
      });
      // The same requests as the local tool: no settings read with an input zone.
      assert.equal(stub.requestLines(), requests);
      assertRouted(stub);
    });

  test("the edge lists the five, read-only, with google action keys", () => {
    assert.deepEqual(
      GOOGLE_EDGE_READS.map((tool) => [
        tool.name,
        tool.effect,
        tool.actionKey,
        tool.integration,
        tool.maxResultChars,
      ]),
      [
        [
          "google_calendar_list_events",
          "read",
          "google:calendar_list_events",
          "google",
          250_000,
        ],
        [
          "google_drive_search_files",
          "read",
          "google:drive_search_files",
          "google",
          150_000,
        ],
        [
          "google_drive_get_file",
          "read",
          "google:drive_get_file",
          "google",
          250_000,
        ],
        ["google_gmail_read", "read", "google:gmail_read", "google", 250_000],
        [
          "google_meet_list_records",
          "read",
          "google:meet_list_records",
          "google",
          250_000,
        ],
      ],
    );
    for (const tool of GOOGLE_EDGE_READS)
      assert.ok(EDGE_TOOLS.includes(tool), tool.name);
  });
});

// ---------------------------------------------------------- descriptors

describe("descriptors: no render, timeZone added, within the client's bounds", () => {
  const locals: Array<[string, string, ObjectSchema]> = [
    [
      "google_calendar_list_events",
      GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
      googleCalendarListEventsParamsSchema,
    ],
    [
      "google_drive_search_files",
      GOOGLE_DRIVE_SEARCH_FILES_DESCRIPTION,
      googleDriveSearchFilesParamsSchema,
    ],
    [
      "google_drive_get_file",
      GOOGLE_DRIVE_GET_FILE_DESCRIPTION,
      googleDriveGetFileParamsSchema,
    ],
    [
      "google_gmail_read",
      GOOGLE_GMAIL_READ_DESCRIPTION,
      googleGmailReadParamsSchema,
    ],
    [
      "google_meet_list_records",
      GOOGLE_MEET_LIST_RECORDS_DESCRIPTION,
      googleMeetListRecordsParamsSchema,
    ],
  ];

  test("each schema is the local one without render and with timeZone", () => {
    for (const [name, , local] of locals) {
      const tool = GOOGLE_EDGE_READS.find((t) => t.name === name);
      assert.ok(tool, name);
      const schema = tool.inputSchema;
      assert.ok(JSON.stringify(schema).length <= 4_096, name);
      assert.ok(tool.description.length <= 1_024, name);
      assert.ok(!/render/i.test(JSON.stringify(schema)), name);
      assert.ok(!/render/i.test(tool.description), name);
      assert.equal(schema.properties.timeZone?.type, "string");
      assert.deepEqual(
        Object.keys(schema.properties),
        [
          ...Object.keys(local.properties).filter((key) => key !== "render"),
          "timeZone",
        ],
        name,
      );
      assert.equal(schema.additionalProperties, local.additionalProperties);
      assert.deepEqual(schema.required, local.required);
      for (const [key, property] of Object.entries(schema.properties)) {
        if (key === "timeZone") continue;
        const { description: _edge, ...edgeRest } = property;
        const { description: _local, ...localRest } = local.properties[key]!;
        assert.deepEqual(edgeRest, localRest, `${name}.${key}`);
      }
    }
  });

  test("only Drive get's description changes: it drops google_drive_download", () => {
    for (const [name, description] of locals) {
      const tool = GOOGLE_EDGE_READS.find((t) => t.name === name)!;
      if (name === "google_drive_get_file") {
        assert.ok(!tool.description.includes("google_drive_download"));
        assert.ok(description.startsWith(tool.description.slice(0, 40)));
      } else assert.equal(tool.description, description, name);
    }
  });

  test("the rewritten property descriptions", () => {
    const meet = GOOGLE_EDGE_READS.find(
      (t) => t.name === "google_meet_list_records",
    )!.inputSchema.properties;
    assert.equal(
      meet.includeSpaceDetails?.description,
      "Fetch Meet space details such as meetingCode and meetingUri. Defaults to false unless filtering by meeting code.",
    );
    assert.equal(
      meet.includeParticipants?.description,
      "Fetch participants for each conference record. Defaults to false unless participantFilter is provided.",
    );
    assert.equal(
      meet.includeParticipantSessions?.description,
      "Fetch join/leave sessions for loaded participants. Defaults to false unless participantFilter is provided.",
    );
    assert.equal(
      meet.includeCalendarMatches?.description,
      "Deterministically fetch matching Calendar events by Meet code. Defaults to false.",
    );
    assert.equal(
      meet.includeArtifacts?.description,
      "Fetch Meet-generated transcripts/notes and recordings metadata. Defaults to false unless detailLevel=full.",
    );
    assert.ok(
      meet.detailLevel?.description?.endsWith("verbose API/resource details."),
    );
    const calendar = GOOGLE_EDGE_READS.find(
      (t) => t.name === "google_calendar_list_events",
    )!.inputSchema.properties;
    assert.equal(
      calendar.maxResults?.description,
      "Maximum events to return from offset on. Defaults to 25, maximum 500.",
    );
    assert.ok(
      calendar.detailLevel?.description?.endsWith(
        "verbose Meet participant/link details.",
      ),
    );
  });

  test("render is refused by the schema, before any read", async () => {
    const stub = stubGoogleFetch();
    const caller = callerOf();
    const answer = await call(
      "google_calendar_list_events",
      { date: GOOGLE_TEST_DATE, render: true },
      caller,
    );
    assert.equal(answer.ok, false);
    assert.equal(!answer.ok && answer.code, "invalid_params");
    assert.deepEqual(caller.reads, []);
    assert.equal(stub.seen.length, 0);
  });
});

// --------------------------------------------------------------- AC1b

const GOOGLE_BASES = [
  "https://www.googleapis.com/calendar/v3/",
  "https://www.googleapis.com/drive/v3/",
  "https://gmail.googleapis.com/gmail/v1/users/me/",
  "https://meet.googleapis.com/v2/",
];

/** Throws, failing the call, for any URL outside the four API bases. */
function onlyGoogle(answer?: GoogleResponder): GoogleResponder {
  return (url) => {
    if (!GOOGLE_BASES.some((base) => url.href.startsWith(base)))
      throw new Error(`request outside Google's API bases: ${url.href}`);
    return answer?.(url);
  };
}

const meetRecords = (records: unknown[]): GoogleResponder =>
  onlyGoogle((url) =>
    url.pathname === "/v2/conferenceRecords"
      ? json({ conferenceRecords: records })
      : undefined,
  );

describe("AC1b destinations and redirects", () => {
  for (const name of [
    "https://attacker.invalid/x",
    "//attacker.invalid/x",
    "conferenceRecords/../x",
    "conferenceRecords/./x",
    "spaces/a?b",
    "conferenceRecords/rec-1/participants/%2e%2e",
  ])
    test(`a conference record named ${name} is unreadable, with no request using it`, async () => {
      const stub = stubGoogleFetch(
        meetRecords([
          { name, startTime: "2026-07-06T08:02:00Z", space: "spaces/space-1" },
        ]),
      );
      await failsWith(
        "google_meet_list_records",
        { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
        UNREADABLE,
      );
      assert.equal(stub.seen.length, 1);
    });

  test("a record's space outside the pattern is unreadable", async () => {
    const stub = stubGoogleFetch(
      meetRecords([
        {
          name: "conferenceRecords/rec-1",
          startTime: "2026-07-06T08:02:00Z",
          space: "spaces/../calendar",
        },
      ]),
    );
    await failsWith(
      "google_meet_list_records",
      { meetingCode: "abc-defg-hij", ...BERLIN },
      UNREADABLE,
    );
    assert.equal(stub.seen.length, 1);
  });

  test("a transcript name outside the pattern is a nested unreadable text, no entries request", async () => {
    const stub = stubGoogleFetch(
      onlyGoogle((url) =>
        url.pathname.endsWith("/transcripts")
          ? json({ transcripts: [{ name: "conferenceRecords/rec-1/../x" }] })
          : undefined,
      ),
    );
    const result = await payload("google_meet_list_records", {
      date: GOOGLE_TEST_DATE,
      ...MEET_FULL,
      ...BERLIN,
    });
    const record = (result.records as Array<Record<string, unknown>>)[0]!;
    assert.deepEqual(record.artifactErrors, [`transcripts: ${UNREADABLE}`]);
    assert.ok(!stub.seen.some((r) => r.url.pathname.endsWith("/entries")));
    assertRouted(stub);
  });

  test("a hostile caller id is encoded into one path segment under the base", async () => {
    const stub = stubGoogleFetch(onlyGoogle());
    await call("google_drive_get_file", {
      fileId: "../../gmail?x=1",
      ...BERLIN,
    });
    await call("google_gmail_read", {
      mode: "thread",
      threadId: "../messages/x",
      ...BERLIN,
    });
    for (const { url } of stub.seen)
      assert.ok(
        GOOGLE_BASES.some((base) => url.href.startsWith(base)),
        url.href,
      );
    assert.ok(stub.seen.length >= 1);
    for (const { url } of stub.seen)
      assert.ok(!url.pathname.includes("/../"), url.href);
  });

  for (const location of [
    "https://www.googleapis.com/drive/v3/files/doc-2",
    "https://attacker.invalid/steal",
  ])
    test(`a 302 to ${location} is answered, never followed`, async () => {
      const inits: Array<RequestInit | undefined> = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: string, init?: RequestInit) => {
          inits.push(init);
          return new Response(null, { status: 302, headers: { location } });
        }),
      );
      await failsWith(
        "google_drive_get_file",
        { fileId: "doc-1", ...BERLIN },
        "Google answered HTTP 302.",
      );
      assert.equal(inits.length, 1);
      assert.equal(inits[0]?.redirect, "manual");
    });
});

// ---------------------------------------------------------------- F002 edge preflight

describe("Meet missing-filter preflight precedes credentials and timezone", () => {
  const guidance =
    "Provide at least date, from/to, or meetingCode to avoid an unbounded Google Meet query.";

  for (const meetingCode of [undefined, "   "]) {
    const args = meetingCode === undefined ? {} : { meetingCode };
    test(`rejects ${meetingCode === undefined ? "an absent" : "a blank"} meetingCode before any effects`, async () => {
      const stub = stubGoogleFetch(() => {
        throw new Error("Google fetch must not run");
      });
      let credentialReads = 0;
      const caller: ToolCaller = {
        clientId: "client-google-1",
        exposed: () => true,
        credential: () => {
          credentialReads += 1;
          throw new Error("credential read must not run");
        },
      };

      await failsWith("google_meet_list_records", args, guidance, caller);
      assert.equal(credentialReads, 0);
      assert.deepEqual(stub.seen, []);
      assert.ok(!lines.some((line) => line.startsWith("google view")));
    });
  }

  for (const [label, outcome] of [
    ["absent credential", { ok: false, absent: true }],
    ["rejected credential", { ok: false, rejected: true }],
  ] as const)
    test(`${label} is not consulted for an empty filter`, async () => {
      const stub = stubGoogleFetch();
      let credentialReads = 0;
      const caller: ToolCaller = {
        clientId: "client-google-1",
        exposed: () => true,
        credential: () => {
          credentialReads += 1;
          return Promise.resolve(outcome);
        },
      };
      await failsWith("google_meet_list_records", {}, guidance, caller);
      assert.equal(credentialReads, 0);
      assert.deepEqual(stub.seen, []);
      assert.ok(!lines.some((line) => line.startsWith("google view")));
    });

  test("Calendar timezone failures are not reached for an empty filter", async () => {
    const stub = stubGoogleFetch(() => {
      throw new Error("Calendar timezone request must not run");
    });
    const caller = callerOf(
      viewOf({
        scope: `openid ${SCOPE("meetings.space.readonly", "calendar.readonly")}`,
      }),
    );
    await failsWith("google_meet_list_records", {}, guidance, caller);
    assert.deepEqual(caller.reads, []);
    assert.deepEqual(stub.seen, []);
    assert.ok(!lines.some((line) => line.startsWith("google view")));
  });
});

// ---------------------------------------------------------------- AC2

/** Arguments each tool's own input checks accept. */
const MINIMAL_ARGS: Record<string, object> = {
  google_calendar_list_events: { date: GOOGLE_TEST_DATE },
  google_drive_search_files: {},
  google_drive_get_file: { fileId: "doc-1" },
  google_gmail_read: { mode: "search" },
  google_meet_list_records: { date: GOOGLE_TEST_DATE },
};

describe("AC2 credential outcomes reach no Google request", () => {
  const outcomes: Array<[CredentialOutcome, string]> = [
    [
      { ok: false, absent: true },
      "Google is not connected for this user; connect it on the gateway's page.",
    ],
    [{ ok: false, rejected: true }, REJECTED],
    [
      { ok: true, credential: JSON.stringify(viewOf({ kind: "slack-oauth" })) },
      "The stored Google credential is invalid; connect Google again on the gateway's page.",
    ],
    [
      { ok: true, credential: "not json" },
      "The stored Google credential is invalid; connect Google again on the gateway's page.",
    ],
  ];
  for (const [outcome, message] of outcomes)
    test(message, async () => {
      const stub = stubGoogleFetch();
      const reads: string[] = [];
      const caller: ToolCaller = {
        clientId: "client-google-1",
        exposed: () => true,
        credential: (integration) => {
          reads.push(integration);
          return Promise.resolve(outcome);
        },
      };
      for (const tool of GOOGLE_EDGE_READS)
        await failsWith(tool.name, MINIMAL_ARGS[tool.name]!, message, caller);
      assert.deepEqual(reads, Array(5).fill("google"));
      assert.equal(stub.seen.length, 0);
      assert.ok(!lines.some((line) => line.startsWith("google view")));
    });
});

// ---------------------------------------------------------------- AC3

describe("AC3 the area gate", () => {
  const CAL = SCOPE("calendar.readonly");
  const MEET = SCOPE("meetings.space.readonly");
  const DRIVE = SCOPE("drive.readonly");
  /** The last column is the refusal text, or "ok". */
  const rows: Array<[string, string, string, object, string]> = [
    [
      "calendar-only + includeMeetRecords",
      `openid ${CAL}`,
      "google_calendar_list_events",
      { includeMeetRecords: true },
      notGranted("Meet"),
    ],
    [
      "calendar-only + includeMeetArtifacts",
      `openid ${CAL}`,
      "google_calendar_list_events",
      { includeMeetArtifacts: true },
      notGranted("Meet"),
    ],
    [
      "calendar-only, Meet flags off",
      `openid ${CAL}`,
      "google_calendar_list_events",
      {},
      "ok",
    ],
    [
      "meet-only + includeCalendarMatches",
      MEET,
      "google_meet_list_records",
      { includeCalendarMatches: true },
      notGranted("Calendar"),
    ],
    ["meet-only, matches off", MEET, "google_meet_list_records", {}, "ok"],
    ["drive-only + gmail", DRIVE, "google_gmail_read", {}, notGranted("Gmail")],
    [
      "calendar.readonly.x is not Calendar",
      SCOPE("calendar.readonly.x"),
      "google_calendar_list_events",
      {},
      notGranted("Calendar"),
    ],
    [
      "a bare suffix is not Calendar",
      "calendar.readonly",
      "google_calendar_list_events",
      {},
      notGranted("Calendar"),
    ],
    [
      "a double space still grants Calendar",
      `${CAL}  ${DRIVE}`,
      "google_calendar_list_events",
      {},
      "ok",
    ],
    [
      "a double space still grants Drive",
      `${CAL}  ${DRIVE}`,
      "google_drive_search_files",
      {},
      "ok",
    ],
    [
      "empty scope, calendar",
      "",
      "google_calendar_list_events",
      {},
      notGranted("Calendar"),
    ],
    [
      "empty scope, drive search",
      "",
      "google_drive_search_files",
      {},
      notGranted("Drive"),
    ],
    [
      "empty scope, drive get",
      "",
      "google_drive_get_file",
      {},
      notGranted("Drive"),
    ],
    ["empty scope, gmail", "", "google_gmail_read", {}, notGranted("Gmail")],
    [
      "empty scope, meet",
      "",
      "google_meet_list_records",
      {},
      notGranted("Meet"),
    ],
    [
      "empty scope, meet with matches: Calendar comes before Meet",
      "",
      "google_meet_list_records",
      { includeCalendarMatches: true },
      notGranted("Calendar"),
    ],
  ];
  for (const [label, scope, name, args, expected] of rows)
    test(label, async () => {
      const stub = stubGoogleFetch(
        onlyGoogle((url) =>
          url.pathname === "/calendar/v3/users/me/settings/timezone"
            ? json({ value: "Europe/Berlin" })
            : undefined,
        ),
      );
      const caller = callerOf(viewOf({ scope }));
      const answer = await call(
        name,
        { ...MINIMAL_ARGS[name], ...args },
        caller,
      );
      if (expected === "ok") {
        assert.ok(answer.ok, JSON.stringify(answer));
        assertRouted(stub);
        if (!scope.includes("calendar.readonly")) {
          // No Calendar grant: UTC, and no settings read.
          assert.equal(JSON.parse(answer.text).timeZone, "UTC");
          assert.ok(
            !stub.seen.some((r) => r.url.pathname.includes("/settings/")),
          );
        }
      } else {
        assert.deepEqual(answer, {
          ok: false,
          code: "tool_error",
          message: expected,
        });
        assert.equal(stub.seen.length, 0);
      }
    });

  for (const [shape, body] of [
    ["errors[].reason", GOOGLE_403_INSUFFICIENT_PERMISSIONS_BODY],
    ["details[].reason", GOOGLE_403_SCOPE_INSUFFICIENT_BODY],
  ] as const) {
    test(`a 403 with ${shape} at Calendar events answers the Calendar text`, async () => {
      stubGoogleFetch(failPath("/events", 403, body));
      await failsWith(
        "google_calendar_list_events",
        { date: GOOGLE_TEST_DATE, ...BERLIN },
        notGranted("Calendar"),
      );
    });

    test(`a 403 with ${shape} at the Meet transcripts listing ends the whole call`, async () => {
      const stub = stubGoogleFetch(failPath("/transcripts", 403, body));
      await failsWith(
        "google_meet_list_records",
        { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
        notGranted("Meet"),
      );
      const at = stub.seen.findIndex((r) =>
        r.url.pathname.endsWith("/transcripts"),
      );
      assert.equal(at, stub.seen.length - 1, "no request after the 403");
    });

    test(`a 403 with ${shape} at transcript entries ends the whole call`, async () => {
      const stub = stubGoogleFetch(failPath("/entries", 403, body));
      await failsWith(
        "google_meet_list_records",
        { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
        notGranted("Meet"),
      );
      assert.ok(stub.seen.at(-1)!.url.pathname.endsWith("/entries"));
    });
  }
});

// --------------------------------------------------------------- AC4b

/** `literal` parsed, with `edit` applied and the zone added. */
function edited(literal: string, edit: (value: any) => void) {
  const value = JSON.parse(literal);
  edit(value);
  return { ...value, timeZone: "Europe/Berlin" };
}

describe("AC4b nested failures, aborts and the export fallback", () => {
  const nested: Array<[string, GoogleResponder, string, (v: any) => void]> = [
    [
      "transcripts listing 500 (sentinel body)",
      failPath("/transcripts", 500, { error: { message: "sentinel-nested" } }),
      L.MEET_TRANSCRIPTS_500,
      (v) => {
        v.records[0].artifactErrors = [
          "transcripts: Google answered HTTP 500.",
        ];
      },
    ],
    [
      "recordings 403, another reason",
      failPath("/recordings", 403, {
        error: { errors: [{ reason: "forbidden" }] },
      }),
      L.MEET_RECORDINGS_500,
      (v) => {
        v.records[0].artifactErrors = [
          "recordings: Google refused the Meet read.",
        ];
      },
    ],
    [
      "entries 500",
      failPath("/entries", 500, GOOGLE_500_BODY),
      L.MEET_ENTRIES_500,
      (v) => {
        v.records[0].artifacts[0].textPreview =
          "Could not load transcript entries: Google answered HTTP 500.";
      },
    ],
  ];
  for (const [label, responder, literal, edit] of nested)
    test(`Meet: ${label} keeps the local payload with the fixed nested text`, async () => {
      const stub = stubGoogleFetch(responder);
      assert.deepEqual(
        await payload("google_meet_list_records", {
          date: GOOGLE_TEST_DATE,
          ...MEET_FULL,
          ...BERLIN,
        }),
        edited(literal, edit),
      );
      assert.ok(!JSON.stringify(stub.seen).includes("sentinel"));
    });

  test("Calendar's Meet enrichment records the same fixed text", async () => {
    stubGoogleFetch(failPath("/transcripts", 500, GOOGLE_500_BODY));
    assert.deepEqual(
      await payload("google_calendar_list_events", {
        date: GOOGLE_TEST_DATE,
        includeMeetRecords: true,
        includeMeetArtifacts: true,
        ...BERLIN,
      }),
      edited(L.CALENDAR_ENRICHMENT_FAILURE, (v) => {
        v.events[1].meetRecords[0].artifactErrors = [
          "transcripts: Google answered HTTP 500.",
        ];
      }),
    );
  });

  for (const path of ["/transcripts", "/recordings", "/entries"])
    test(`a 401 at ${path} ends the whole call with the rejected text`, async () => {
      const stub = stubGoogleFetch(failPath(path, 401, GOOGLE_401_BODY));
      await failsWith(
        "google_meet_list_records",
        { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
        REJECTED,
      );
      assert.ok(stub.seen.at(-1)!.url.pathname.endsWith(path));
    });

  test("an abort during the transcripts listing answers cancelled, and nothing is sent after", async () => {
    const controller = new AbortController();
    const stub = stubGoogleFetch((url) => {
      if (!url.pathname.endsWith("/transcripts")) return undefined;
      controller.abort();
      return json({ transcripts: [] });
    });
    const answer = await call(
      "google_meet_list_records",
      { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
      callerOf(viewOf(), controller.signal),
    );
    assert.equal(!answer.ok && answer.code, "cancelled");
    const sent = stub.seen.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(stub.seen.length, sent);
    assert.ok(stub.seen.at(-1)!.url.pathname.endsWith("/transcripts"));
  });

  const isMarkdown = (url: URL) =>
    url.searchParams.get("mimeType") === "text/markdown";
  const exportRequests = (stub: GoogleFetchStub) =>
    stub.seen
      .filter((r) => r.url.pathname.endsWith("/export"))
      .map((r) => r.url.searchParams.get("mimeType"));

  test("export: markdown 400, then plain", async () => {
    const stub = stubGoogleFetch(
      failPath("/export", 400, { error: { message: "sentinel" } }, isMarkdown),
    );
    const result = await payload("google_drive_get_file", {
      fileId: "doc-1",
      ...BERLIN,
    });
    assert.equal(result.exportMimeType, "text/plain");
    assert.equal(
      result.text,
      "Planning notes\n\nRoadmap: ship v2\nOwner: Ada\n",
    );
    assert.deepEqual(exportRequests(stub), ["text/markdown", "text/plain"]);
  });

  for (const [status, body, message] of [
    [500, GOOGLE_500_BODY, "Google answered HTTP 500."],
    [401, GOOGLE_401_BODY, REJECTED],
  ] as const)
    test(`export: markdown ${status} ends the call with no plain request`, async () => {
      const stub = stubGoogleFetch(
        failPath("/export", status, body, isMarkdown),
      );
      await failsWith(
        "google_drive_get_file",
        { fileId: "doc-1", ...BERLIN },
        message,
      );
      assert.deepEqual(exportRequests(stub), ["text/markdown"]);
    });

  test("export: every format 400 answers the export text", async () => {
    const stub = stubGoogleFetch(failPath("/export", 400, { error: {} }));
    await failsWith(
      "google_drive_get_file",
      { fileId: "doc-1", ...BERLIN },
      "Google could not export this file as text.",
    );
    assert.deepEqual(exportRequests(stub), ["text/markdown", "text/plain"]);
  });

  test("a folder and a non-text file answer the edge's texts", async () => {
    stubGoogleFetch();
    await failsWith(
      "google_drive_get_file",
      { fileId: "folder-1", ...BERLIN },
      "That id is a Drive folder; list its contents with google_drive_search_files and folderId.",
    );
    await failsWith(
      "google_drive_get_file",
      { fileId: "pdf-1", ...BERLIN },
      "This file is not readable as text; open its webViewLink.",
    );
  });
});

/** A Google answer with `status` whose body stream fails before any byte. */
const failedBody = (status: number) =>
  new Response(
    new ReadableStream({
      pull(controller) {
        controller.error(new Error("sentinel-body-reset"));
      },
    }),
    { status },
  );

const failBodyAt =
  (
    suffix: string,
    status = 401,
    match: (url: URL) => boolean = () => true,
  ): GoogleResponder =>
  (url) =>
    url.pathname.endsWith(suffix) && match(url)
      ? failedBody(status)
      : undefined;

/** No request starts after the answer, even a tick later. */
async function assertLastRequest(stub: GoogleFetchStub, suffix: string) {
  const sent = stub.seen.length;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stub.seen.length, sent);
  assert.ok(
    stub.seen.at(-1)!.url.pathname.endsWith(suffix),
    stub.requestLines(),
  );
}

describe("F001 an error answer whose body fails keeps its known status", () => {
  for (const path of ["/transcripts", "/recordings", "/entries"])
    test(`a 401 at ${path} with a failed body ends the whole call`, async () => {
      const stub = stubGoogleFetch(failBodyAt(path));
      await failsWith(
        "google_meet_list_records",
        { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
        REJECTED,
      );
      await assertLastRequest(stub, path);
    });

  test("Calendar's Meet enrichment: a 401 with a failed body ends the call", async () => {
    const stub = stubGoogleFetch(failBodyAt("/transcripts"));
    await failsWith(
      "google_calendar_list_events",
      {
        date: GOOGLE_TEST_DATE,
        includeMeetRecords: true,
        includeMeetArtifacts: true,
        ...BERLIN,
      },
      REJECTED,
    );
    await assertLastRequest(stub, "/transcripts");
  });

  test("a top-level JSON 401 with a failed body answers the rejected text", async () => {
    const stub = stubGoogleFetch(failBodyAt("/files"));
    await failsWith("google_drive_search_files", BERLIN, REJECTED);
    await assertLastRequest(stub, "/files");
    const meet = stubGoogleFetch(failBodyAt("/conferenceRecords"));
    await failsWith(
      "google_meet_list_records",
      { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
      REJECTED,
    );
    await assertLastRequest(meet, "/conferenceRecords");
  });

  test("a Drive text 401 with a failed body answers the rejected text", async () => {
    const stub = stubGoogleFetch(
      failBodyAt(
        "/files/txt-1",
        401,
        (url) => url.searchParams.get("alt") === "media",
      ),
    );
    await failsWith(
      "google_drive_get_file",
      { fileId: "txt-1", ...BERLIN },
      REJECTED,
    );
    await assertLastRequest(stub, "/files/txt-1");
  });

  test("an export 401 with a failed body tries no other format", async () => {
    const stub = stubGoogleFetch(failBodyAt("/export"));
    await failsWith(
      "google_drive_get_file",
      { fileId: "doc-1", ...BERLIN },
      REJECTED,
    );
    await assertLastRequest(stub, "/export");
    assert.equal(
      stub.seen.filter((r) => r.url.pathname.endsWith("/export")).length,
      1,
    );
  });

  test("an unreadable 403 body is not taken for a missing scope", async () => {
    stubGoogleFetch(failBodyAt("/files", 403));
    await failsWith(
      "google_drive_search_files",
      BERLIN,
      "Google refused the Drive read.",
    );
    const stub = stubGoogleFetch(failBodyAt("/transcripts", 403));
    assert.deepEqual(
      await payload("google_meet_list_records", {
        date: GOOGLE_TEST_DATE,
        ...MEET_FULL,
        ...BERLIN,
      }),
      edited(L.MEET_TRANSCRIPTS_500, (v) => {
        v.records[0].artifactErrors = [
          "transcripts: Google refused the Meet read.",
        ];
      }),
    );
    assert.ok(stub.seen.some((r) => r.url.pathname.endsWith("/recordings")));
  });

  test("a 429 or 500 with a failed body keeps its own text", async () => {
    stubGoogleFetch(failBodyAt("/files", 429));
    await failsWith(
      "google_drive_search_files",
      BERLIN,
      "Google is rate-limiting the Drive API; try again in a minute.",
    );
    stubGoogleFetch(failBodyAt("/files", 500));
    await failsWith(
      "google_drive_search_files",
      BERLIN,
      "Google answered HTTP 500.",
    );
  });

  test("an abort while a 401 body is read still answers cancelled", async () => {
    const controller = new AbortController();
    const stub = stubGoogleFetch((url) => {
      if (!url.pathname.endsWith("/transcripts")) return undefined;
      return new Response(
        new ReadableStream({
          pull(body) {
            controller.abort();
            body.error(new DOMException("aborted", "AbortError"));
          },
        }),
        { status: 401 },
      );
    });
    const answer = await call(
      "google_meet_list_records",
      { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN },
      callerOf(viewOf(), controller.signal),
    );
    assert.equal(!answer.ok && answer.code, "cancelled");
    await assertLastRequest(stub, "/transcripts");
  });
});

// ---------------------------------------------------------------- AC5

describe("AC5 the zone", () => {
  const SETTINGS = "/calendar/v3/users/me/settings/timezone";
  const settings =
    (value: unknown): GoogleResponder =>
    (url) =>
      url.pathname === SETTINGS ? json(value) : undefined;
  const settingsReads = (stub: GoogleFetchStub) =>
    stub.seen.filter((r) => r.url.pathname === SETTINGS).length;

  test("an invalid timeZone is refused before the credential read", async () => {
    for (const timeZone of [
      "Mars/Base",
      "../etc",
      "",
      "Europe/Berlin\n",
      "x".repeat(65),
    ]) {
      const stub = stubGoogleFetch();
      const caller = callerOf();
      await failsWith(
        "google_drive_search_files",
        { timeZone },
        "timeZone must be an IANA time zone such as Europe/Berlin.",
        caller,
      );
      assert.deepEqual(caller.reads, [], JSON.stringify(timeZone));
      assert.equal(stub.seen.length, 0);
    }
    // A non-string fails the schema, also before the credential read.
    const caller = callerOf();
    const answer = await call(
      "google_drive_search_files",
      { timeZone: 5 },
      caller,
    );
    assert.equal(!answer.ok && answer.code, "invalid_params");
    assert.deepEqual(caller.reads, []);
  });

  test("an input zone wins: no settings read", async () => {
    const stub = stubGoogleFetch(settings({ value: "Asia/Tokyo" }));
    const result = await payload("google_calendar_list_events", {
      date: GOOGLE_TEST_DATE,
      timeZone: "America/New_York",
    });
    assert.equal(result.timeZone, "America/New_York");
    assert.equal(settingsReads(stub), 0);
  });

  test("the Calendar setting is used, cached per subject for 10 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 6, 6, 8));
    const stub = stubGoogleFetch(settings({ value: "Asia/Tokyo" }));
    const a = callerOf(viewOf({ subject: "subject-a" }));
    const b = callerOf(viewOf({ subject: "subject-b" }));
    const read = (caller: ToolCaller) =>
      payload("google_drive_search_files", {}, caller);
    assert.equal((await read(a)).timeZone, "Asia/Tokyo");
    await read(a);
    assert.equal(settingsReads(stub), 1);
    await read(b);
    assert.equal(settingsReads(stub), 2);
    vi.setSystemTime(Date.UTC(2026, 6, 6, 8, 10, 1));
    await read(a);
    assert.equal(settingsReads(stub), 3);
    assert.ok(stub.seen.every((r) => !r.url.search.includes("Tokyo")));
  });

  for (const [label, body] of [
    ["missing value", {}],
    ["non-string value", { value: 5 }],
    ["unknown zone", { value: "Mars/Base" }],
    ["empty body", ""],
  ] as const)
    test(`a settings answer with ${label} is unreadable`, async () => {
      const stub = stubGoogleFetch((url) =>
        url.pathname === SETTINGS
          ? body === ""
            ? new Response("", { status: 200 })
            : json(body)
          : undefined,
      );
      await failsWith("google_drive_search_files", {}, UNREADABLE);
      assert.equal(stub.seen.length, 1);
    });

  test("a December date in Europe/Berlin is UTC+1", async () => {
    const stub = stubGoogleFetch();
    await payload("google_calendar_list_events", {
      date: "2026-12-04",
      ...BERLIN,
    });
    const first = stub.seen[0]!.url;
    assert.equal(first.searchParams.get("timeMin"), "2026-12-03T23:00:00.000Z");
    assert.equal(first.searchParams.get("timeMax"), "2026-12-04T23:00:00.000Z");
  });
});

// ---------------------------------------------------------------- AC6

describe("AC6 budgets and readers on the edge", () => {
  test("a listing whose token never ends stops after 50 pages", async () => {
    let page = 0;
    const stub = stubGoogleFetch((url) =>
      url.pathname === "/drive/v3/files"
        ? json({ files: [], nextPageToken: `page-${++page}` })
        : undefined,
    );
    await failsWith("google_drive_search_files", BERLIN, TOO_LARGE);
    assert.equal(stub.seen.length, 50);
  });

  test("a repeated page token is unreadable after 2 requests", async () => {
    const stub = stubGoogleFetch((url) =>
      url.pathname === "/drive/v3/files"
        ? json({ files: [], nextPageToken: "again" })
        : undefined,
    );
    await failsWith("google_drive_search_files", BERLIN, UNREADABLE);
    assert.equal(stub.seen.length, 2);
  });

  test("a Meet read needing 201 requests is too large; the 201st is never sent", async () => {
    const records = Array.from({ length: 150 }, (_, i) => ({
      name: `conferenceRecords/r-${i}`,
      startTime: "2026-07-06T08:00:00Z",
      endTime: "2026-07-06T08:30:00Z",
      space: "spaces/space-1",
    }));
    const stub = stubGoogleFetch((url) => {
      if (url.pathname === "/v2/conferenceRecords")
        return json({ conferenceRecords: records });
      if (/\/v2\/conferenceRecords\/r-\d+\/transcripts$/.test(url.pathname))
        return json({});
      if (/\/v2\/conferenceRecords\/r-\d+\/recordings$/.test(url.pathname))
        return json({});
      return undefined;
    });
    await failsWith(
      "google_meet_list_records",
      {
        date: GOOGLE_TEST_DATE,
        includeArtifacts: true,
        maxRecords: 500,
        ...BERLIN,
      },
      TOO_LARGE,
    );
    assert.equal(stub.seen.length, 200);
    assertRouted(stub);
  });

  test("the call's answers past 48 MiB in total are too large", async () => {
    const big = "x".repeat(15 * 1024 * 1024);
    let page = 0;
    const stub = stubGoogleFetch((url) =>
      url.pathname === "/drive/v3/files"
        ? json({ files: [], nextPageToken: `page-${++page}`, pad: big })
        : undefined,
    );
    await failsWith("google_drive_search_files", BERLIN, TOO_LARGE);
    assert.equal(stub.seen.length, 4);
  });

  test("one JSON answer past 16 MiB is too large, its body cancelled", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let sent = 0;
    stubGoogleFetch((url) =>
      url.pathname === "/drive/v3/files"
        ? new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                sent += 1;
                controller.enqueue(chunk);
              },
              cancel() {
                cancelled = true;
              },
            }),
            { status: 200 },
          )
        : undefined,
    );
    await failsWith("google_drive_search_files", BERLIN, TOO_LARGE);
    assert.ok(cancelled);
    assert.ok(sent <= 18, `pulled ${sent} MiB`);
  });

  for (const [label, fileId] of [
    ["export", "stream-doc"],
    ["alt=media", "stream-txt"],
  ])
    test(`a ${label} stream failing after the prefix is a truncated success`, async () => {
      const stub = stubGoogleFetch();
      const result = await payload("google_drive_get_file", {
        fileId,
        ...BERLIN,
      });
      const text = JSON.stringify(result);
      assert.ok(text.includes("p".repeat(12_000)));
      assert.ok(!text.includes("p".repeat(12_001)));
      assert.ok(!text.includes("stream reset"));
      assert.ok(!stub.seen.some((r) => r.url.search.includes("text%2Fplain")));
    });

  test("a stream failing before the prefix answers no answer, with no plain export", async () => {
    const stub = stubGoogleFetch((url) =>
      url.pathname.endsWith("/export")
        ? prefixThenErrorResponse(100)
        : undefined,
    );
    await failsWith(
      "google_drive_get_file",
      { fileId: "doc-1", ...BERLIN },
      NO_ANSWER,
    );
    assert.equal(
      stub.seen.filter((r) => r.url.pathname.endsWith("/export")).length,
      1,
    );
  });

  test("a network failure answers no answer, echoing nothing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed: sentinel-network");
      }),
    );
    await failsWith("google_drive_search_files", BERLIN, NO_ANSWER);
  });
});

// --------------------------------------------------------------- AC6b

type Endpoint = {
  label: string;
  tool: string;
  args: object;
  match: (url: URL) => boolean;
  /** Undefined: the call fails with the unreadable text. */
  nested?: (result: any) => unknown;
  nestedText?: string;
  bodies: unknown[];
};

const listBodies = (collection: string, item: object) => [
  "",
  "{",
  [],
  "a string",
  null,
  { [collection]: {} },
  { [collection]: [1] },
  { [collection]: [item], nextPageToken: 5 },
];

const meetArgs = { date: GOOGLE_TEST_DATE, ...MEET_FULL, ...BERLIN };

const ENDPOINTS: Endpoint[] = [
  {
    label: "1 Calendar events",
    tool: "google_calendar_list_events",
    args: { date: GOOGLE_TEST_DATE, ...BERLIN },
    match: (url) => url.pathname.endsWith("/events"),
    bodies: [
      ...listBodies("items", {}),
      { items: [], timeZone: 5 },
      { items: [], summary: {} },
    ],
  },
  {
    label: "3 Drive files",
    tool: "google_drive_search_files",
    args: BERLIN,
    match: (url) => url.pathname === "/drive/v3/files",
    bodies: listBodies("files", {}),
  },
  {
    label: "4 Drive file metadata",
    tool: "google_drive_get_file",
    args: { fileId: "doc-1", ...BERLIN },
    match: (url) =>
      url.pathname === "/drive/v3/files/doc-1" && !url.searchParams.has("alt"),
    bodies: [
      "",
      [],
      { id: 5, mimeType: "text/plain" },
      { id: "doc-1" },
      { id: "doc-1", mimeType: 5 },
    ],
  },
  {
    label: "6 Gmail labels",
    tool: "google_gmail_read",
    args: { mode: "search", labelIds: ["Label_1"], ...BERLIN },
    match: (url) => url.pathname.endsWith("/labels"),
    bodies: [...listBodies("labels", { id: "L" }), { labels: [{ id: 5 }] }],
  },
  {
    label: "7 Gmail threads",
    tool: "google_gmail_read",
    args: { mode: "search", ...BERLIN },
    match: (url) => url.pathname.endsWith("/users/me/threads"),
    bodies: [
      ...listBodies("threads", { id: "th-1" }),
      { threads: [{ snippet: "no id" }] },
    ],
  },
  {
    label: "8 Gmail thread (metadata, in search)",
    tool: "google_gmail_read",
    args: { mode: "search", ...BERLIN },
    match: (url) => /\/threads\/th-[12]$/.test(url.pathname),
    bodies: [
      "",
      [],
      { messages: [] },
      { id: 5 },
      { id: "th-1", messages: {} },
      { id: "th-1", messages: [1] },
    ],
  },
  {
    label: "8 Gmail thread (full)",
    tool: "google_gmail_read",
    args: { mode: "thread", threadId: "th-1", ...BERLIN },
    match: (url) => url.pathname.endsWith("/threads/th-1"),
    bodies: ["", { id: "th-1", messages: "x" }],
  },
  {
    label: "9 Gmail message",
    tool: "google_gmail_read",
    args: { mode: "message", messageId: "msg-1", ...BERLIN },
    match: (url) => url.pathname.endsWith("/messages/msg-1"),
    bodies: ["", [], { payload: {} }, { id: "msg-1", payload: "x" }],
  },
  {
    label: "11 Meet records",
    tool: "google_meet_list_records",
    args: meetArgs,
    match: (url) => url.pathname === "/v2/conferenceRecords",
    bodies: [
      ...listBodies("conferenceRecords", { name: "conferenceRecords/rec-1" }),
      { conferenceRecords: [{ name: 5 }] },
      { conferenceRecords: [{ startTime: "2026-07-06T08:00:00Z" }] },
      { conferenceRecords: [{ name: "conferenceRecords/r", space: 5 }] },
    ],
  },
  {
    label: "12 Meet space",
    tool: "google_meet_list_records",
    args: { ...meetArgs, includeSpaceDetails: true },
    match: (url) => url.pathname === "/v2/spaces/space-1",
    bodies: ["", [], {}, { name: "spaces/../x" }],
  },
  {
    label: "13 Meet participants",
    tool: "google_meet_list_records",
    args: { ...meetArgs, includeParticipants: true },
    match: (url) => url.pathname.endsWith("/participants"),
    bodies: [
      ...listBodies("participants", {
        name: "conferenceRecords/rec-1/participants/p-1",
      }),
      { participants: [{ name: "users/1" }] },
    ],
  },
  {
    label: "14 Meet participant sessions",
    tool: "google_meet_list_records",
    args: {
      ...meetArgs,
      includeParticipants: true,
      includeParticipantSessions: true,
    },
    match: (url) => url.pathname.endsWith("/participantSessions"),
    bodies: listBodies("participantSessions", {}),
  },
  {
    label: "15 Meet transcripts (nested)",
    tool: "google_meet_list_records",
    args: meetArgs,
    match: (url) => url.pathname.endsWith("/transcripts"),
    nested: (result) => result.records[0].artifactErrors,
    nestedText: `transcripts: ${UNREADABLE}`,
    bodies: [
      ...listBodies("transcripts", {
        name: "conferenceRecords/rec-1/transcripts/t-1",
      }),
      { transcripts: [{}] },
    ],
  },
  {
    label: "16 Meet recordings (nested)",
    tool: "google_meet_list_records",
    args: meetArgs,
    match: (url) => url.pathname.endsWith("/recordings"),
    nested: (result) => result.records[0].artifactErrors,
    nestedText: `recordings: ${UNREADABLE}`,
    bodies: listBodies("recordings", {}),
  },
  {
    label: "17 Meet transcript entries (nested)",
    tool: "google_meet_list_records",
    args: meetArgs,
    match: (url) => url.pathname.endsWith("/entries"),
    nested: (result) =>
      result.records[0].artifacts.find(
        (a: { textPreview?: string }) => a.textPreview !== undefined,
      )?.textPreview,
    nestedText: `Could not load transcript entries: ${UNREADABLE}`,
    bodies: [
      ...listBodies("transcriptEntries", { text: "hi" }),
      { transcriptEntries: [{ text: 5 }] },
    ],
  },
];

const bodyResponse = (body: unknown) =>
  typeof body === "string" ? new Response(body, { status: 200 }) : json(body);

describe("AC6b minimum answer shapes, failing closed", () => {
  for (const endpoint of ENDPOINTS)
    test(endpoint.label, async () => {
      for (const body of endpoint.bodies) {
        clearGmailLabelCaches();
        const stub = stubGoogleFetch((url) =>
          endpoint.match(url) ? bodyResponse(body) : undefined,
        );
        const answer = await call(endpoint.tool, endpoint.args);
        const what = `${endpoint.label}: ${JSON.stringify(body)}`;
        if (endpoint.nested) {
          assert.ok(answer.ok, `${what} → ${JSON.stringify(answer)}`);
          const value = endpoint.nested(JSON.parse(answer.text));
          assert.ok(
            Array.isArray(value)
              ? value.includes(endpoint.nestedText)
              : value === endpoint.nestedText,
            `${what} → ${JSON.stringify(value)}`,
          );
        } else
          assert.deepEqual(
            answer,
            { ok: false, code: "tool_error", message: UNREADABLE },
            what,
          );
        assert.ok(
          stub.seen.some((r) => endpoint.match(r.url)),
          what,
        );
        vi.unstubAllGlobals();
      }
    });

  for (const [label, tool, args, path, key] of [
    [
      "Calendar events",
      "google_calendar_list_events",
      { date: GOOGLE_TEST_DATE },
      "/events",
      "events",
    ],
    [
      "Drive files",
      "google_drive_search_files",
      {},
      "/drive/v3/files",
      "files",
    ],
    [
      "Meet records",
      "google_meet_list_records",
      { date: GOOGLE_TEST_DATE },
      "/v2/conferenceRecords",
      "records",
    ],
  ] as const)
    test(`a well-formed empty ${label} answer is ok with zero items`, async () => {
      stubGoogleFetch((url) =>
        url.pathname.endsWith(path) ? json({}) : undefined,
      );
      const result = await payload(tool, { ...args, ...BERLIN });
      assert.deepEqual(result[key], []);
    });
});

// ---------------------------------------------------------------- AC8

describe("AC8 per-user caches", () => {
  const labelReads = (stub: GoogleFetchStub) =>
    stub.seen.filter((r) => r.url.pathname.endsWith("/labels")).length;
  const args = { mode: "search", labelIds: ["Label_1"], ...BERLIN };

  test("Gmail labels read for one subject are not served to another", async () => {
    const stub = stubGoogleFetch();
    const a = callerOf(viewOf({ subject: "subject-a" }));
    await payload("google_gmail_read", args, a);
    await payload("google_gmail_read", args, a);
    assert.equal(labelReads(stub), 1);
    await payload(
      "google_gmail_read",
      args,
      callerOf(viewOf({ subject: "subject-b" })),
    );
    assert.equal(labelReads(stub), 2);
  });
});

// --------------------------------------------------------------- AC11

describe("AC11 the google view line", () => {
  test("one call logs the view's expiry to the second, then the tool line", async () => {
    stubGoogleFetch();
    await payload("google_drive_get_file", { fileId: "doc-1", ...BERLIN });
    assert.equal(lines.length, 2);
    assert.equal(
      lines[0],
      "google view google_drive_get_file client client-google-1 expires 2026-12-04T13:05:07Z",
    );
    assert.match(
      lines[1]!,
      /^tool google_drive_get_file client client-google-1 ok \d+ms$/,
    );
  });

  test("no line holds the token, email, scope, subject, query or zone", async () => {
    stubGoogleFetch();
    await payload("google_gmail_read", {
      mode: "search",
      query: "from:sentinel-query",
      timeZone: "Asia/Kathmandu",
    });
    await call("google_drive_get_file", { fileId: "sentinel-id", ...BERLIN });
    const logged = lines.join("\n");
    assert.ok(logged.includes("google view google_gmail_read"));
    for (const secret of [
      GOOGLE_TEST_TOKEN,
      EMAIL,
      "auth/",
      "subject-a",
      "sentinel",
      "Kathmandu",
      "Berlin",
    ])
      assert.ok(!logged.includes(secret), secret);
  });
});

// ------------------------------------------------------ result bounds

describe("maximal answers fit each tool's maxResultChars", () => {
  const cap = (name: string) =>
    GOOGLE_EDGE_READS.find((t) => t.name === name)!.maxResultChars!;
  const long = (n: number) => "w".repeat(n);

  test("Drive get with maxChars 100,000", async () => {
    stubGoogleFetch((url) =>
      url.pathname === "/drive/v3/files/long-1" &&
      url.searchParams.get("alt") === "media"
        ? new Response("é".repeat(150_000), { status: 200 })
        : undefined,
    );
    const answer = await call("google_drive_get_file", {
      fileId: "long-1",
      maxChars: 100_000,
      ...BERLIN,
    });
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.ok(answer.text.length <= cap("google_drive_get_file"));
  });

  test("Gmail message with maxChars 100,000", async () => {
    const data = Buffer.from(long(150_000)).toString("base64url");
    stubGoogleFetch((url) =>
      url.pathname.endsWith("/messages/msg-big")
        ? json({
            id: "msg-big",
            threadId: "th-big",
            payload: {
              mimeType: "text/plain",
              headers: [{ name: "Subject", value: long(900) }],
              body: { size: 150_000, data },
            },
          })
        : undefined,
    );
    const answer = await call("google_gmail_read", {
      mode: "message",
      messageId: "msg-big",
      maxChars: 100_000,
      ...BERLIN,
    });
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.ok(answer.text.length <= cap("google_gmail_read"));
  });

  test("Drive search with 100 files", async () => {
    const files = Array.from({ length: 100 }, (_, i) => ({
      id: `f-${i}`,
      name: long(200),
      mimeType: "text/plain",
      webViewLink: `https://drive.google.com/file/d/f-${i}/view`,
      modifiedTime: "2026-07-06T08:00:00Z",
      owners: [{ displayName: long(60), emailAddress: "o@example.test" }],
    }));
    stubGoogleFetch((url) =>
      url.pathname === "/drive/v3/files" ? json({ files }) : undefined,
    );
    const answer = await call("google_drive_search_files", {
      maxResults: 100,
      ...BERLIN,
    });
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.ok(answer.text.length <= cap("google_drive_search_files"));
  });

  test("Gmail search with 50 threads in compact detail", async () => {
    const threads = Array.from({ length: 50 }, (_, i) => ({ id: `t-${i}` }));
    stubGoogleFetch((url) => {
      if (url.pathname.endsWith("/users/me/threads")) return json({ threads });
      const match = url.pathname.match(/\/threads\/(t-\d+)$/);
      if (!match) return undefined;
      return json({
        id: match[1],
        messages: [
          {
            id: `m-${match[1]}`,
            threadId: match[1],
            snippet: long(200),
            labelIds: ["INBOX"],
            payload: {
              headers: [
                { name: "Subject", value: long(200) },
                { name: "From", value: long(100) },
              ],
            },
          },
        ],
      });
    });
    const answer = await call("google_gmail_read", {
      mode: "search",
      maxResults: 50,
      ...BERLIN,
    });
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.ok(answer.text.length <= cap("google_gmail_read"));
  });
});

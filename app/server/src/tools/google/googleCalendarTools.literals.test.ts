/**
 * Calendar literals: small answers retain their original payload after compact
 * serialization. The full render fixture fits in one card, separate from
 * the model's compact digest.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createSessionToolServer } from "../../mcp/sessionToolServer.ts";
import { calendarRangeFake } from "../../test/googleCalendarRangeFake.ts";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({ enabled: true }),
  ensureGoogleAccessToken: async () => "google-test-token",
}));
vi.mock("../../googleCalendarRead.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../googleCalendarRead.ts")>();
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
vi.mock("../../userProfile.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../userProfile.ts")>()),
  userTimeZone: () => "Europe/Berlin",
}));

import * as L from "../../test/googleReadLiterals.ts";
import {
  CALENDAR_CARD_GUIDANCE,
  CALENDAR_CARD_ROW_FIELDS,
  CALENDAR_FIRST_EVENT_CONTINUATION,
} from "../../test/googleCalendarCardFixture.ts";
import {
  GOOGLE_500_BODY,
  GOOGLE_TEST_DATE,
  type GoogleFetchStub,
  failPath,
  stubGoogleFetch,
  thrownMessage,
} from "../../test/googleReadFixtures.ts";
import { assistantGoogleCalendarTools } from "./googleCalendarTools.ts";

const tool = assistantGoogleCalendarTools[0]!;
const context = {
  toolCallId: "calendar-literal",
  session: {
    sessionId: "calendar-literal",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
  signal: new AbortController().signal,
};

async function resultText(params: Record<string, unknown>): Promise<string> {
  const result = await tool.execute(params, context);
  const first = result.content[0];
  return first?.type === "text" ? first.text : "<no text content>";
}

function expectRouted(stub: GoogleFetchStub): void {
  expect(stub.unrouted).toEqual([]);
  for (const request of stub.seen)
    expect(request.auth).toBe("Bearer google-test-token");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("google_calendar_list_events literals", () => {
  test("plain day listing", async () => {
    const stub = stubGoogleFetch();
    expect(await resultText({ date: GOOGLE_TEST_DATE })).toBe(
      JSON.stringify(JSON.parse(L.CALENDAR_PLAIN)),
    );
    expect(stub.requestLines()).toBe(L.CALENDAR_PLAIN_REQUESTS);
    expectRouted(stub);
  });

  test("render: true with Meet records and artifacts", async () => {
    const stub = stubGoogleFetch();
    const result = await tool.execute(
      { date: GOOGLE_TEST_DATE, render: true },
      context,
    );
    expect(result.cardPayload).toBe(
      JSON.stringify(JSON.parse(L.CALENDAR_RENDER)),
    );
    const first = result.content[0];
    if (first?.type !== "text") throw new Error("Missing Calendar digest");
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(4_244);
    const digest = JSON.parse(first.text);
    expect(digest).toMatchObject({
      cardShown: true,
      eventCount: 3,
      presentationGuidance: CALENDAR_CARD_GUIDANCE,
      rowFields: CALENDAR_CARD_ROW_FIELDS,
      days: {
        "2026-07-06": [
          ["all-day", "all-day", "Offsite", null, "", 0],
          ["10:00", "11:00", "Team planning", "accepted", "MNR", 3],
          ["15:00", "15:30", "Vendor call", "declined", "M", 1],
        ],
      },
    });
    expect(digest).not.toHaveProperty("truncated");
    expect(result.details).toEqual(digest);
    expect(stub.requestLines()).toBe(L.CALENDAR_RENDER_REQUESTS);
    expectRouted(stub);

    const page = JSON.parse(
      await resultText({ date: GOOGLE_TEST_DATE, render: true, maxResults: 1 }),
    );
    expect(page).toMatchObject({
      nextOffset: 1,
      continuation: CALENDAR_FIRST_EVENT_CONTINUATION,
      presentationGuidance: CALENDAR_CARD_GUIDANCE,
      rowFields: CALENDAR_CARD_ROW_FIELDS,
    });
  });

  test("includeMeetRecords with a transcripts listing failure", async () => {
    const stub = stubGoogleFetch(
      failPath("/transcripts", 500, GOOGLE_500_BODY),
    );
    expect(
      await resultText({
        date: GOOGLE_TEST_DATE,
        includeMeetRecords: true,
        includeMeetArtifacts: true,
      }),
    ).toBe(JSON.stringify(JSON.parse(L.CALENDAR_ENRICHMENT_FAILURE)));
    expect(stub.requestLines()).toBe(L.CALENDAR_ENRICHMENT_FAILURE_REQUESTS);
    expectRouted(stub);
  });

  test("Calendar input and budget refusals are errors locally and over MCP", async () => {
    const fake = calendarRangeFake({ rows: [] });
    fake.install();
    const server = createSessionToolServer({
      sessionId: context.session.sessionId,
      harness: "pi",
      tools: () => [tool],
      activeToolNames: () => new Set([tool.name]),
      session: () => context.session,
    });
    const client = new Client({ name: "synthetic-calendar", version: "0.0.0" });
    const [caller, host] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(caller), server.server.connect(host)]);
      for (const [arguments_, message] of [
        [
          { date: GOOGLE_TEST_DATE, offset: 2001 },
          "offset must be a whole number from 0 to 2000; pass nextOffset from a truncated answer.",
        ],
        [
          { date: GOOGLE_TEST_DATE, calendarId: "synthetic-small-budget" },
          "The Calendar answer could not be reduced below the tool output limit. Narrow the date range or add a query.",
        ],
      ] as const) {
        await expect(tool.execute(arguments_, context)).rejects.toThrow(
          message,
        );
        const result = await client.callTool({
          name: tool.name,
          arguments: arguments_,
        });
        expect(result).toMatchObject({
          isError: true,
          content: [{ type: "text", text: message }],
        });
      }
      expect(fake.calendarRequests).toHaveLength(2);
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("includeMeetRecords with a conference records failure throws", async () => {
    const stub = stubGoogleFetch(
      failPath("/conferenceRecords", 500, GOOGLE_500_BODY),
    );
    expect(
      await thrownMessage(() =>
        resultText({ date: GOOGLE_TEST_DATE, includeMeetRecords: true }),
      ),
    ).toBe(L.CALENDAR_MEET_RECORDS_FAILURE);
    expect(stub.requestLines()).toBe(L.CALENDAR_MEET_RECORDS_FAILURE_REQUESTS);
    expectRouted(stub);
  });
});

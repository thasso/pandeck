/**
 * Literal characterization of `google_calendar_list_events` (Task-1574 AC7):
 * the exact result text, request list or thrown message of today's local
 * tool for the fixtures in `googleReadFixtures.ts`. Later commits keep these
 * expectations; only the mock wiring may move.
 */
import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({ enabled: true }),
  ensureGoogleAccessToken: async () => "google-test-token",
}));
vi.mock("../../userProfile.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../userProfile.ts")>()),
  userTimeZone: () => "Europe/Berlin",
}));

import * as L from "../../test/googleReadLiterals.ts";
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
    expect(await resultText({ date: GOOGLE_TEST_DATE })).toBe(L.CALENDAR_PLAIN);
    expect(stub.requestLines()).toBe(L.CALENDAR_PLAIN_REQUESTS);
    expectRouted(stub);
  });

  test("render: true with Meet records and artifacts", async () => {
    const stub = stubGoogleFetch();
    expect(await resultText({ date: GOOGLE_TEST_DATE, render: true })).toBe(
      L.CALENDAR_RENDER,
    );
    expect(stub.requestLines()).toBe(L.CALENDAR_RENDER_REQUESTS);
    expectRouted(stub);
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
    ).toBe(L.CALENDAR_ENRICHMENT_FAILURE);
    expect(stub.requestLines()).toBe(L.CALENDAR_ENRICHMENT_FAILURE_REQUESTS);
    expectRouted(stub);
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

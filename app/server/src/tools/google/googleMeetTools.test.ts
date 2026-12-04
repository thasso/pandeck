/**
 * Literal characterization of `google_meet_list_records` (Task-1574 AC7):
 * the exact result text and request list of today's local tool for the
 * fixtures in `googleReadFixtures.ts`, including the nested transcript,
 * recording and entry failures that today land in `artifactErrors` or
 * `textPreview`. Later commits keep these expectations; only the mock wiring
 * may move.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({ enabled: true }),
  ensureGoogleAccessToken: vi.fn(async () => "google-test-token"),
}));
vi.mock("../../userProfile.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../userProfile.ts")>()),
  userTimeZone: () => "Europe/Berlin",
}));

import * as L from "../../test/googleReadLiterals.ts";
import {
  GOOGLE_401_BODY,
  GOOGLE_403_INSUFFICIENT_PERMISSIONS_BODY,
  GOOGLE_403_SCOPE_INSUFFICIENT_BODY,
  GOOGLE_500_BODY,
  GOOGLE_TEST_DATE,
  type GoogleFetchStub,
  type GoogleResponder,
  failPath,
  stubGoogleFetch,
} from "../../test/googleReadFixtures.ts";
import { ensureGoogleAccessToken } from "../../googleSettings.ts";
import { assistantGoogleMeetTools } from "./googleMeetTools.ts";

const tool = assistantGoogleMeetTools[0]!;
const context = {
  toolCallId: "meet-literal",
  session: {
    sessionId: "meet-literal",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
  signal: new AbortController().signal,
};

const FULL = {
  includeArtifacts: true,
  includeTranscriptEntries: true,
  detailLevel: "full",
} as const;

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

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("google_meet_list_records literals", () => {
  test("LOCAL still reads the token before refusing a missing filter", async () => {
    const stub = stubGoogleFetch();
    await expect(tool.execute({}, context)).rejects.toThrow(
      "Provide at least date, from/to, or meetingCode to avoid an unbounded Google Meet query.",
    );
    expect(ensureGoogleAccessToken).toHaveBeenCalledOnce();
    expect(stub.seen).toEqual([]);
  });

  test("RFC3339 range", async () => {
    const stub = stubGoogleFetch();
    expect(
      await resultText({
        from: "2026-07-06T00:00:00+02:00",
        to: "2026-07-07T00:00:00+02:00",
        ...FULL,
      }),
    ).toBe(L.MEET_RANGE);
    expect(stub.requestLines()).toBe(L.MEET_RANGE_REQUESTS);
    expectRouted(stub);
  });

  test("artifacts with transcript entries", async () => {
    const stub = stubGoogleFetch();
    expect(await resultText({ date: GOOGLE_TEST_DATE, ...FULL })).toBe(
      L.MEET_ARTIFACTS,
    );
    expect(stub.requestLines()).toBe(L.MEET_ARTIFACTS_REQUESTS);
    expectRouted(stub);
  });

  test("participants and sessions", async () => {
    const stub = stubGoogleFetch();
    expect(
      await resultText({
        date: GOOGLE_TEST_DATE,
        includeParticipants: true,
        includeParticipantSessions: true,
        ...FULL,
      }),
    ).toBe(L.MEET_PARTICIPANTS);
    expect(stub.requestLines()).toBe(L.MEET_PARTICIPANTS_REQUESTS);
    expectRouted(stub);
  });

  test("calendar matches", async () => {
    const stub = stubGoogleFetch();
    expect(
      await resultText({
        date: GOOGLE_TEST_DATE,
        includeCalendarMatches: true,
        includeSpaceDetails: true,
        ...FULL,
      }),
    ).toBe(L.MEET_CALENDAR_MATCHES);
    expect(stub.requestLines()).toBe(L.MEET_CALENDAR_MATCHES_REQUESTS);
    expectRouted(stub);
  });
});

describe("google_meet_list_records nested failure literals", () => {
  const rows: Array<[string, GoogleResponder, string, string]> = [
    [
      "transcripts listing 500",
      failPath("/transcripts", 500, GOOGLE_500_BODY),
      L.MEET_TRANSCRIPTS_500,
      L.MEET_TRANSCRIPTS_500_REQUESTS,
    ],
    [
      "recordings listing 500",
      failPath("/recordings", 500, GOOGLE_500_BODY),
      L.MEET_RECORDINGS_500,
      L.MEET_RECORDINGS_500_REQUESTS,
    ],
    [
      "transcript entries 500",
      failPath("/entries", 500, GOOGLE_500_BODY),
      L.MEET_ENTRIES_500,
      L.MEET_ENTRIES_500_REQUESTS,
    ],
    [
      "transcripts listing 401",
      failPath("/transcripts", 401, GOOGLE_401_BODY),
      L.MEET_TRANSCRIPTS_401,
      L.MEET_TRANSCRIPTS_401_REQUESTS,
    ],
    [
      "recordings listing 401",
      failPath("/recordings", 401, GOOGLE_401_BODY),
      L.MEET_RECORDINGS_401,
      L.MEET_RECORDINGS_401_REQUESTS,
    ],
    [
      "transcript entries 401",
      failPath("/entries", 401, GOOGLE_401_BODY),
      L.MEET_ENTRIES_401,
      L.MEET_ENTRIES_401_REQUESTS,
    ],
    [
      "transcripts listing 403 insufficientPermissions",
      failPath("/transcripts", 403, GOOGLE_403_INSUFFICIENT_PERMISSIONS_BODY),
      L.MEET_TRANSCRIPTS_403_SCOPE,
      L.MEET_TRANSCRIPTS_403_SCOPE_REQUESTS,
    ],
    [
      "transcript entries 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT",
      failPath("/entries", 403, GOOGLE_403_SCOPE_INSUFFICIENT_BODY),
      L.MEET_ENTRIES_403_SCOPE,
      L.MEET_ENTRIES_403_SCOPE_REQUESTS,
    ],
  ];

  test.each(rows)("%s", async (_name, answer, text, requests) => {
    const stub = stubGoogleFetch(answer);
    expect(await resultText({ date: GOOGLE_TEST_DATE, ...FULL })).toBe(text);
    expect(stub.requestLines()).toBe(requests);
    expectRouted(stub);
  });
});

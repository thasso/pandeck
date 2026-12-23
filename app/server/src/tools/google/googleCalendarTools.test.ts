import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../../googleSettings.ts", () => ({
  getGoogleToolConfig: () => ({ enabled: true }),
  ensureGoogleAccessToken: async () => "calendar-token",
}));
vi.mock("../../userProfile.ts", () => ({
  userTimeZone: () => "Europe/Berlin",
}));
// Partial: the scheduler's real `meetLookupCode` decides which events start a chain.
vi.mock("../../googleWorkspaceLinking.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../googleWorkspaceLinking.ts")>()),
  findMeetRecordsForCalendarEvent: vi.fn(async () => []),
}));

import { findMeetRecordsForCalendarEvent } from "../../googleWorkspaceLinking.ts";
import { assistantGoogleCalendarTools } from "./googleCalendarTools.ts";

const tool = assistantGoogleCalendarTools[0]!;
const context = {
  toolCallId: "calendar-test",
  session: {
    sessionId: "calendar-test",
    harness: "pi" as const,
    agentType: "assistant" as const,
  },
  signal: new AbortController().signal,
};

function event(id: string, responseStatus = "accepted") {
  return {
    id,
    summary: "Planning",
    htmlLink: `https://calendar.google.com/event?eid=${id}`,
    start: { dateTime: "2026-07-06T08:00:00Z" },
    end: { dateTime: "2026-07-06T09:00:00Z" },
    description: "Agenda",
    attendees: [{ email: "me@example.com", self: true, responseStatus }],
    conferenceData: {
      conferenceId: "abc-defg-hij",
      conferenceSolution: { key: { type: "hangoutsMeet" } },
      entryPoints: [
        {
          entryPointType: "video",
          uri: "https://meet.google.com/abc-defg-hij",
        },
      ],
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("retained Google Calendar agent tool", () => {
  test("lists a bounded user-local day with auth, pagination and declined filtering", async () => {
    const requests: URL[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);
      expect(init?.headers).toMatchObject({
        Authorization: "Bearer calendar-token",
      });
      return Response.json(
        url.searchParams.has("pageToken")
          ? {
              items: [
                event("declined", "declined"),
                { ...event("cancelled"), status: "cancelled" },
              ],
            }
          : {
              summary: "Work",
              timeZone: "Europe/Berlin",
              items: [event("accepted")],
              nextPageToken: "page-2",
            },
      );
    });
    const result = await tool.execute(
      { date: "2026-07-06", includeDeclined: false },
      context,
    );
    const payload = JSON.parse(
      result.content[0]!.type === "text" ? result.content[0]!.text : "{}",
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]!.pathname).toBe("/calendar/v3/calendars/primary/events");
    expect(requests[0]!.searchParams.get("timeMin")).toBe(
      "2026-07-05T22:00:00.000Z",
    );
    expect(requests[0]!.searchParams.get("timeMax")).toBe(
      "2026-07-06T22:00:00.000Z",
    );
    expect(payload.eventCount).toBe(1);
    expect(payload.events[0]).toMatchObject({
      id: "accepted",
      title: "Planning",
    });
    expect(payload.events[0].markdownLink).toContain(
      "https://calendar.google.com/event?eid=accepted",
    );
    expect(findMeetRecordsForCalendarEvent).not.toHaveBeenCalled();
  });

  test("returns rich Calendar card data separately from the compact digest", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ items: [event("rich")] }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await tool.execute(
      { date: "2026-07-06", render: true },
      context,
    );
    const payload = JSON.parse(
      result.content[0]!.type === "text" ? result.content[0]!.text : "{}",
    );
    expect(payload).toMatchObject({
      cardShown: true,
      eventCount: 1,
      days: {
        "2026-07-06": [["10:00", "11:00", "Planning", "accepted", "M", 1]],
      },
    });
    expect(result.details).toEqual(payload);
    expect(payload).not.toHaveProperty("events");
    const card = JSON.parse(result.cardPayload!);
    expect(card).toMatchObject({
      renderRequested: true,
      detailLevel: "full",
      eventCount: 1,
    });
    expect(card.events[0]).toMatchObject({
      description: "Agenda",
      attendees: [{ self: true, responseStatus: "accepted" }],
    });
    expect(findMeetRecordsForCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        includeArtifacts: true,
        includeParticipants: true,
      }),
    );
    // Counting requests keeps the local policy unbounded for the chains.
    const { ctx } = vi.mocked(findMeetRecordsForCalendarEvent).mock
      .calls[0]![0];
    expect(ctx.policy.requestsRemaining()).toBe(Infinity);
    const text =
      result.content[0]!.type === "text" ? result.content[0]!.text : "";
    expect(log.mock.calls).toEqual([
      [
        expect.stringMatching(
          new RegExp(
            `^\\[tools\\] calendar card end=end_of_range first_meet=none events=1 offset=0 next_offset=none requests=1 cap=unlimited meet_requests=0 max_chain_requests=0 chains_started=1 chains_completed=1 chains_stopped=0 chains_failed=0 chains_discarded=0 peak_chains=1 elapsed_ms=\\d+ digest_bytes=${Buffer.byteLength(text)} card_bytes=${Buffer.byteLength(result.cardPayload!)}$`,
          ),
        ),
      ],
    ]);
    for (const secret of ["Planning", "rich", "me@example.com", "abc-defg"])
      expect(String(log.mock.calls[0]![0])).not.toContain(secret);
  });

  test("counts each local Google request and logs no line for a failed card", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ items: [event("one")], nextPageToken: "page-2" }),
      )
      .mockResolvedValueOnce(Response.json({ items: [event("two")] }));
    await tool.execute({ date: "2026-07-06", render: true }, context);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toMatch(
      / events=2 .* requests=2 cap=unlimited /,
    );
    log.mockClear();
    fetch.mockResolvedValue(new Response("{}", { status: 500 }));
    await expect(
      tool.execute({ date: "2026-07-06", render: true }, context),
    ).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();
  });

  test("refuses an unbounded query before requesting credentials or events", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    await expect(tool.execute({}, context)).rejects.toThrow(
      "Provide date or both from and to",
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});

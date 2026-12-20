import { vi } from "vitest";

export type FakeCalendarRow = {
  id: string;
  summary?: string;
  status?: string;
  description?: string;
  start: { date?: string; dateTime?: string };
  end: { date?: string; dateTime?: string };
  conferenceData?: { conferenceId?: string };
  hangoutLink?: string;
  [field: string]: unknown;
};

export function timedCalendarRow(
  id: string,
  extra: Partial<FakeCalendarRow> = {},
): FakeCalendarRow {
  return {
    id,
    summary: id,
    start: { dateTime: "2026-07-06T08:00:00Z" },
    end: { dateTime: "2026-07-06T09:00:00Z" },
    ...extra,
  };
}

export function fakeMeetCode(index: number) {
  return `syn-thet-${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}c`;
}

export const DECLINED_SELF = {
  attendees: [{ self: true, responseStatus: "declined" }],
};

const isCalendarEvents = (url: URL) =>
  /^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(url.pathname);
const stamp = (time: FakeCalendarRow["start"]) =>
  Date.parse(time.dateTime ?? `${time.date}T00:00:00+02:00`);
const json = (body: object, status = 200) => Response.json(body, { status });

/** A stable Calendar snapshot. Equal start times retain fixture order. */
export function calendarRangeFake(options: {
  rows: FakeCalendarRow[];
  pageSize?: number;
  summary?: string;
  timeZone?: string;
  // Google can return cancelled rows in a listing even when showDeleted=false.
  returnCancelled?: boolean;
  records?: readonly string[];
  meetFailure?: boolean;
  participants?: number | ((recordId: string) => number);
  gate?: (url: URL, signal?: AbortSignal | null) => Promise<Response | void>;
}) {
  const { rows, records = [] } = options;
  const sorted = rows.slice().sort((a, b) => stamp(a.start) - stamp(b.start));
  const meetByCode = new Map(
    rows.flatMap((row) => {
      const code = row.conferenceData?.conferenceId;
      return code ? [[code, row] as const] : [];
    }),
  );
  const calendarRequests: URL[] = [];
  const meetLookups: string[] = [];
  const started: string[] = [];
  const requestsByPath = new Map<string, number>();
  let inFlight = 0;
  let maxInFlight = 0;

  function lookupEvent(url: URL) {
    const code = url.searchParams
      .get("filter")
      ?.match(/space\.meeting_code = "([^"]*)"/)?.[1];
    const event = code ? meetByCode.get(code) : undefined;
    if (!event) throw new Error(`Unknown fake Meet code ${code}`);
    return event;
  }
  const recordedRows = new Map(
    rows.filter(({ id }) => records.includes(id)).map((row) => [row.id, row]),
  );

  function respond(url: URL): Response | undefined {
    if (url.pathname === "/calendar/v3/users/me/settings/timezone")
      return json({ value: "Europe/Berlin" });
    if (isCalendarEvents(url)) {
      calendarRequests.push(url);
      if (
        url.searchParams.get("orderBy") !== "startTime" ||
        url.searchParams.get("singleEvents") !== "true"
      )
        throw new Error("Expected chronological expanded Calendar rows");
      const from = Date.parse(url.searchParams.get("timeMin")!);
      const to = Date.parse(url.searchParams.get("timeMax")!);
      const showDeleted =
        options.returnCancelled ||
        url.searchParams.get("showDeleted") === "true";
      const q = url.searchParams.get("q")?.toLowerCase();
      const matching = sorted.filter(
        (row) =>
          stamp(row.start) < to &&
          stamp(row.end) > from &&
          (showDeleted || row.status !== "cancelled") &&
          (!q ||
            [row.summary, row.description].some((value) =>
              value?.toLowerCase().includes(q),
            )),
      );
      const token = url.searchParams.get("pageToken");
      const start = token === null ? 0 : Number(token.replace(/^raw-/, ""));
      const limit = Number(url.searchParams.get("maxResults"));
      if (!Number.isInteger(start) || !(limit >= 1 && limit <= 250))
        throw new Error("Invalid Calendar page request");
      const next = start + Math.min(limit, options.pageSize ?? limit);
      return json({
        summary: options.summary ?? "Synthetic Calendar",
        timeZone: options.timeZone ?? "Europe/Berlin",
        items: matching.slice(start, next),
        ...(next < matching.length ? { nextPageToken: `raw-${next}` } : {}),
      });
    }
    if (url.pathname === "/v2/conferenceRecords") {
      const event = lookupEvent(url);
      meetLookups.push(event.id);
      if (options.meetFailure)
        return json({ error: "synthetic Meet outage" }, 500);
      return json({
        conferenceRecords: recordedRows.has(event.id)
          ? [
              {
                name: `conferenceRecords/${event.id}`,
                startTime: event.start.dateTime,
                endTime: event.end.dateTime,
              },
            ]
          : [],
      });
    }
    const record = url.pathname.match(
      /^\/v2\/conferenceRecords\/([^/]+)\/(.+)$/,
    );
    if (!record) return undefined;
    const id = record[1]!;
    const event = recordedRows.get(id);
    if (!event) return undefined;
    const path = record[2]!;
    if (path === "participants") {
      const count =
        typeof options.participants === "function"
          ? options.participants(id)
          : (options.participants ?? 6);
      return json({
        participants: Array.from({ length: count }, (_, index) => ({
          name: `conferenceRecords/${id}/participants/p-${index}`,
          signedinUser: {
            user: `users/${index}`,
            ...(index > 0 ? { displayName: `Participant ${index}` } : {}),
          },
        })),
      });
    }
    if (path.endsWith("/participantSessions"))
      return json({
        participantSessions: [
          { startTime: event.start.dateTime, endTime: event.end.dateTime },
          { startTime: event.start.dateTime, endTime: event.end.dateTime },
        ],
      });
    if (path === "transcripts")
      return json({
        transcripts: [
          {
            name: `conferenceRecords/${id}/transcripts/synthetic-transcript`,
            state: "FILE_GENERATED",
            startTime: event.start.dateTime,
            endTime: event.end.dateTime,
            docsDestination: {
              document: `https://docs.google.com/document/d/notes-${id}/edit`,
              exportUri: `https://docs.google.com/document/d/notes-${id}/export?format=txt`,
            },
          },
        ],
      });
    if (path === "transcripts/synthetic-transcript/entries")
      return json({
        transcriptEntries: [{ text: "Synthetic transcript text. ".repeat(12) }],
      });
    if (path === "recordings") return json({ recordings: [] });
    return undefined;
  }

  function install() {
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const signal = init?.signal;
        signal?.throwIfAborted();
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === "/v2/conferenceRecords")
          started.push(lookupEvent(url).id);
        requestsByPath.set(
          url.pathname,
          (requestsByPath.get(url.pathname) ?? 0) + 1,
        );
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          const override =
            options.gate &&
            (await waitAtGate(options.gate(url, signal), signal));
          const response = override ?? respond(url);
          if (!response)
            throw new Error(`Unrouted synthetic Google request: ${url}`);
          return response;
        } finally {
          inFlight--;
        }
      },
    );
  }
  return {
    respond,
    install,
    calendarRequests,
    meetLookups,
    started,
    requestsByPath,
    get inFlight() {
      return inFlight;
    },
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

async function waitAtGate(
  gate: Promise<Response | void>,
  signal?: AbortSignal | null,
) {
  if (!signal) return gate;
  let abort!: () => void;
  const aborted = new Promise<void>((resolve) => {
    abort = resolve;
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    const response = await Promise.race([gate, aborted]);
    signal.throwIfAborted();
    return response;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// A narrow range: the first row fits with disclosed shortened detail; the
// second must be floored in its own answer.
export function calendarRouteBoundaryRow() {
  return timedCalendarRow("near-limit-complete", {
    location: "x".repeat(2276),
    description: "Synthetic description. ".repeat(150),
  });
}

export function calendarRouteRows() {
  return [
    timedCalendarRow("near-edge-budget", {
      summary: "Near the byte limit",
      location: "x".repeat(1700),
      description: "Synthetic description. ".repeat(150),
      htmlLink:
        "https://calendar.google.com/calendar/event?eid=near-edge-budget",
    }),
    timedCalendarRow("floor-after-page", {
      location: "界".repeat(2500),
      description: "Synthetic description. ".repeat(150),
    }),
  ];
}

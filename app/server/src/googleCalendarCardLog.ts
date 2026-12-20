/**
 * The log line of one published Calendar card page (Task-1693): why the page
 * ended and what the call spent. Counts, enums and sizes only, never event
 * data, input strings or ids. `docs/google-read-tools.md` ("Calendar card
 * mode") documents every field and value.
 */
import type {
  CalendarMeetChainStats,
  MeetNotLoadedCause,
} from "./googleCalendarMeetChains.ts";

/** A Meet cause as a page-end or `first_meet` value. */
export type CalendarMeetEnd =
  | "meet_start_budget"
  | "meet_cutoff"
  | "request_reservation"
  | "meet_chain_allotment"
  /** Unexpected on a published page; a bug signal if it is ever logged. */
  | "meet_closed";

/** The `scan()` branch that published the page. */
export type CalendarCardEnd =
  | "end_of_range"
  | "scan_limit"
  | "max_results"
  | "card_floor"
  | "digest_fit"
  | "card_fit"
  | "card_and_digest_fit"
  | CalendarMeetEnd;

const MEET_END: Record<MeetNotLoadedCause, CalendarMeetEnd> = {
  start_budget: "meet_start_budget",
  cutoff: "meet_cutoff",
  reservation: "request_reservation",
  allotment: "meet_chain_allotment",
  closed: "meet_closed",
};

export function calendarMeetEnd(cause: MeetNotLoadedCause): CalendarMeetEnd {
  return MEET_END[cause];
}

/** What the card core knows when it returns a page. */
export interface CalendarCardReport {
  end: CalendarCardEnd;
  /** D16: why the page's first event shows without Meet details, if it does. */
  firstMeet: CalendarMeetEnd | "none";
  events: number;
  offset: number;
  nextOffset: number | undefined;
  chains: CalendarMeetChainStats;
  /** Card-core time through chain close, on the core's clock. */
  elapsedMs: number;
}

/** The line without a prefix; the caller's log adds `[tools] `. */
export function calendarCardLogLine(
  report: CalendarCardReport,
  call: {
    /** Google API requests of the whole call, timezone read included. */
    requests: number;
    cap: number | "unlimited";
    /** The exact published digest text and card payload. */
    digest: string;
    card: string;
  },
): string {
  const { chains } = report;
  const fields: [string, string | number][] = [
    ["end", report.end],
    ["first_meet", report.firstMeet],
    ["events", report.events],
    ["offset", report.offset],
    ["next_offset", report.nextOffset ?? "none"],
    ["requests", call.requests],
    ["cap", call.cap],
    ["meet_requests", chains.meetRequests],
    ["max_chain_requests", chains.maxChainRequests],
    ["chains_started", chains.started],
    ["chains_completed", chains.completed],
    ["chains_stopped", chains.stopped],
    ["chains_failed", chains.failed],
    ["chains_discarded", chains.discarded],
    ["peak_chains", chains.peak],
    ["elapsed_ms", report.elapsedMs],
    ["digest_bytes", Buffer.byteLength(call.digest, "utf8")],
    ["card_bytes", Buffer.byteLength(call.card, "utf8")],
  ];
  return `calendar card ${fields.map(([key, value]) => `${key}=${value}`).join(" ")}`;
}

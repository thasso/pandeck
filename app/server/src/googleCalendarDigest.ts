import { isMinutesLike } from "@assistant/shared/toolCards";
import {
  CALENDAR_CORE_TARGET_BYTES,
  calendarAnswerBytes,
  capJsonString,
  widestCalendarPage,
} from "./googleCalendarBudget.ts";

type DigestEvent = {
  allDay: boolean;
  localStart: string | null;
  localEnd: string | null;
  title: string;
  organizer: { self: boolean } | null;
  selfAttendee: { responseStatus: string | null } | null;
  attendeeSummary: { total: number };
  conferenceLinks: readonly { provider: string }[];
  attachments: readonly { title: string | null; mimeType: string | null }[];
  meetRecords: readonly { artifacts: readonly { kind: string }[] }[];
};

type DigestRow = [
  start: string | null,
  end: string | null,
  title: string,
  response: string | null,
  flags: string,
  attendees: number,
];

// The read core's normalized local fields are DD.MM.YYYY, HH:MM for
// timed events and ISO date strings for all-day events.
const localStamp = /^(\d{2})\.(\d{2})\.(\d{4}), (\d{2}:\d{2})$/;
const localDay = /^\d{4}-\d{2}-\d{2}$/;
const responses = new Set(["accepted", "declined", "tentative", "needsAction"]);

export function calendarDigestRow(event: DigestEvent) {
  const start = localStamp.exec(event.localStart ?? "");
  const end = localStamp.exec(event.localEnd ?? "");
  const day = event.allDay
    ? localDay.test(event.localStart ?? "")
      ? event.localStart
      : null
    : start && `${start[3]}-${start[2]}-${start[1]}`;
  const response = event.selfAttendee?.responseStatus ?? null;
  const m = event.conferenceLinks.some(
    ({ provider }) => provider === "google-meet",
  );
  const n =
    event.attachments.some(({ title, mimeType }) =>
      isMinutesLike(title || "Calendar attachment", mimeType),
    ) ||
    event.meetRecords.some(({ artifacts }) =>
      artifacts.some(({ kind }) => kind !== "recording"),
    );
  const r = event.meetRecords.some(({ artifacts }) =>
    artifacts.some(({ kind }) => kind === "recording"),
  );
  const row: DigestRow = [
    event.allDay ? "all-day" : (start?.[4] ?? null),
    event.allDay ? "all-day" : (end?.[4] ?? null),
    capJsonString(event.title, 40),
    event.organizer?.self
      ? "organizer"
      : response && responses.has(response)
        ? response
        : null,
    `${m ? "M" : ""}${n ? "N" : ""}${r ? "R" : ""}`,
    event.attendeeSummary.total,
  ];
  return { day: day ?? "unknown", row };
}

export function fitCalendarDigest(
  envelope: {
    calendarSummary: string | null;
    localFrom: string | null;
    localTo: string | null;
    query: string | null;
  },
  rows: readonly ReturnType<typeof calendarDigestRow>[],
  options: { paging: "worst" | "none"; completeFields?: object },
) {
  const days: Record<string, DigestRow[]> = {};
  for (const { day, row } of rows) (days[day] ??= []).push(row);
  const digest = {
    cardShown: true as const,
    calendarSummary: envelope.calendarSummary,
    localFrom: envelope.localFrom,
    localTo: envelope.localTo,
    query: envelope.query,
    eventCount: rows.length,
    presentationGuidance:
      "The UI shows these events in a Calendar card. Do not repeat them; add only conflicts, caveats or context the card does not show. Links and Meet details are in the card; for an event's link or details, call again with render=false and a narrow range.",
    rowFields:
      "start,end,title,response,flags (M Meet, N notes or transcript, R recording),attendees",
    days,
  };
  const fields =
    options.paging === "worst" ? widestCalendarPage : options.completeFields;
  return calendarAnswerBytes({ ...digest, ...fields }) <=
    CALENDAR_CORE_TARGET_BYTES
    ? digest
    : undefined;
}

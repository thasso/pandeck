const CALENDAR_ANSWER_MAX_BYTES = 4_500;
// The edge adds a bounded IANA zone; client render rewrites guidance only.
const CALENDAR_ROUTE_RESERVE_BYTES = 256;
export const CALENDAR_CORE_TARGET_BYTES =
  CALENDAR_ANSWER_MAX_BYTES - CALENDAR_ROUTE_RESERVE_BYTES;
export const CALENDAR_MAX_OFFSET = 2_000;
export const CALENDAR_MAX_SCAN_ROWS = 500;
export const CALENDAR_CARD_MAX_BYTES = 200_000;

// The read core's existing Calendar/Meet projections, before serialization.
type Row = Record<string, any>;

export function calendarAnswerBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Caps a string's JSON encoding, including quotes and escapes. */
export function capJsonString(value: string, cap: number): string {
  if (calendarAnswerBytes(value) <= cap) return value;
  let bytes = calendarAnswerBytes("…");
  let end = 0;
  for (const point of value) {
    bytes += calendarAnswerBytes(point) - 2;
    if (bytes > cap) break;
    end += point.length;
  }
  return `${value.slice(0, end)}…`;
}

export function capCalendarEnvelope<
  T extends {
    calendarId: string;
    calendarSummary: string | null;
    calendarTimeZone: string | null;
    query: string | null;
  },
>(envelope: T): T {
  return {
    ...envelope,
    calendarId: capJsonString(envelope.calendarId, 128),
    calendarSummary:
      envelope.calendarSummary === null
        ? null
        : capJsonString(envelope.calendarSummary, 128),
    calendarTimeZone:
      envelope.calendarTimeZone === null
        ? null
        : capJsonString(envelope.calendarTimeZone, 64),
    query: envelope.query === null ? null : capJsonString(envelope.query, 128),
  };
}

const EVENT_INVISIBLE = [
  "markdownLink",
  "durationSeconds",
  "start",
  "end",
  "attendees",
  "attendeeSummary",
  "organizer",
  "creator",
  "recurrence",
  "recurringEventId",
  "originalStartTime",
  "iCalUID",
  "created",
  "updated",
  "startTimeZone",
  "endTimeZone",
  "visibility",
  "eventType",
  "transparency",
];

function trimInvisible(event: Row, removed: Set<string>): Row {
  function drop(row: Row, keys: string[]) {
    for (const key of keys) {
      if (row[key] !== undefined) removed.add(key);
      delete row[key];
    }
  }
  function trimArray(row: Row, key: string, trim: (item: Row) => Row) {
    if (Array.isArray(row[key])) row[key] = row[key].map(trim);
  }
  function keep(row: Row, group: string, keys: string[]): Row {
    if (Object.keys(row).some((key) => !keys.includes(key))) removed.add(group);
    return Object.fromEntries(
      keys
        .filter((key) => row[key] !== undefined)
        .map((key) => [key, row[key]]),
    );
  }

  const trimmed = { ...event };
  drop(trimmed, EVENT_INVISIBLE);
  if (trimmed.meet) trimmed.meet = keep(trimmed.meet, "meet", ["meetingUri"]);
  if (trimmed.conferenceLinks?.length > 1) {
    removed.add("conferenceLinks");
    trimmed.conferenceLinks = trimmed.conferenceLinks.slice(0, 1);
  }
  trimArray(trimmed, "attachments", (attachment) => {
    const result = { ...attachment };
    drop(result, ["markdownLink", "iconLink"]);
    return result;
  });
  trimArray(trimmed, "meetRecords", (record) => {
    const result = { ...record };
    drop(result, [
      "startTime",
      "endTime",
      "overlapSeconds",
      "overlap",
      "matchReason",
      "participantCount",
      "artifactSummary",
    ]);
    trimArray(result, "artifacts", (artifact) => {
      const projected = { ...artifact };
      drop(projected, [
        "name",
        "startTime",
        "endTime",
        "documentId",
        "destination",
      ]);
      if (projected.webViewLink) drop(projected, ["exportUri"]);
      return projected;
    });
    trimArray(result, "participants", (participant) => {
      const projected = keep(participant, "participants", [
        "displayName",
        "signedInUser",
        "participantSessions",
      ]);
      if (projected.signedInUser)
        projected.signedInUser = keep(projected.signedInUser, "participants", [
          "displayName",
          "user",
        ]);
      trimArray(projected, "participantSessions", (session) =>
        keep(session, "participantSessions", [
          "localStart",
          "localEnd",
          "duration",
        ]),
      );
      return projected;
    });
    return result;
  });
  return trimmed;
}

function shortenText(value: string, length: number): string {
  const points = Array.from(value);
  return points.length > length
    ? `${points.slice(0, length).join("")}…`
    : value;
}

function trimVisible(event: Row): Row {
  let projected = { ...event };
  if (typeof event.description === "string") {
    const description = shortenText(event.description, 500);
    const shortened = { ...event, description, descriptionShortened: true };
    if (calendarAnswerBytes(shortened) < calendarAnswerBytes(event))
      projected = shortened;
  }
  if (!event.meetRecords) return projected;
  projected.meetRecords = (event.meetRecords as Row[]).map((record) => {
    let next = { ...record };
    if (record.artifacts) {
      next.artifacts = (record.artifacts as Row[]).map((artifact) => {
        if (typeof artifact.textPreview !== "string") return artifact;
        const textPreview = shortenText(artifact.textPreview, 200);
        return calendarAnswerBytes(textPreview) <
          calendarAnswerBytes(artifact.textPreview)
          ? { ...artifact, textPreview }
          : artifact;
      });
    }
    if (record.participants?.length > 10) {
      const limited = {
        ...next,
        participants: record.participants.slice(0, 10),
        participantsOmitted: record.participants.length - 10,
      };
      if (calendarAnswerBytes(limited) < calendarAnswerBytes(next))
        next = limited;
    }
    return next;
  });
  return projected;
}

function floorEvent(event: Row): Row {
  const row: Row = {};
  const omitted = new Set<string>();
  const stringCaps = {
    id: 256,
    title: 256,
    location: 128,
    localStart: 64,
    localEnd: 64,
  };
  for (const [key, cap] of Object.entries(stringCaps)) {
    if (typeof event[key] !== "string") continue;
    row[key] = capJsonString(event[key], cap);
    if (row[key] !== event[key]) omitted.add(key);
  }
  function fits(value: unknown, cap: number): value is string {
    return typeof value === "string" && calendarAnswerBytes(value) <= cap;
  }
  for (const [key, cap] of [
    ["htmlLink", 512],
    ["duration", 32],
  ] as const) {
    if (fits(event[key], cap)) row[key] = event[key];
  }
  if (fits(event.selfAttendee?.responseStatus, 32)) {
    row.selfAttendee = { responseStatus: event.selfAttendee.responseStatus };
  }
  const conferenceLink = event.conferenceLinks?.[0];
  if (conferenceLink) {
    if (fits(conferenceLink.uri, 256)) row.conferenceLinks = [conferenceLink];
  } else if (fits(event.meet?.meetingUri, 256)) {
    row.meet = { meetingUri: event.meet.meetingUri };
  }
  if (event.meetDetailsNotLoaded === true) {
    row.meetRecords = [];
    row.meetDetailsNotLoaded = true;
  }
  for (const [key, value] of Object.entries(event)) {
    if (
      value == null ||
      value === "" ||
      (Array.isArray(value) && !value.length)
    )
      continue;
    if (
      calendarAnswerBytes(value) !==
      (row[key] === undefined ? 0 : calendarAnswerBytes(row[key]))
    )
      omitted.add(key);
  }
  return { ...row, omittedDetails: [...omitted].sort() };
}

function continuationText(info: {
  firstEventNumber: number;
  eventCount: number;
  nextOffset?: number;
}): string {
  const { firstEventNumber, eventCount, nextOffset } = info;
  const last = firstEventNumber + eventCount - 1;
  const events = `Showing events ${firstEventNumber}–${last}`;
  if (nextOffset === undefined) {
    const limit =
      "This range has too many calendar entries to page through further; narrow the date range or add a query";
    return eventCount ? `${events}. ${limit} to see the rest.` : `${limit}.`;
  }
  const repeat = `with exactly the same arguments plus offset=${nextOffset}`;
  const caveat =
    "Events can repeat or be skipped if the calendar changes between calls.";
  return eventCount
    ? `${events} to stay within the tool output limit. For the next events, call again ${repeat}; if this was a rendered card, keep render:true so the next card follows. ${caveat}`
    : `No events matched in this part of the range. Call again ${repeat} to continue; if this was a rendered card, keep render:true. ${caveat}`;
}

export function calendarPageFields(info: {
  offset: number;
  firstEventNumber: number;
  eventCount: number;
  nextRawRow: number;
  omittedEventCount: number;
  moreBeyondFetched: boolean;
}) {
  const {
    offset,
    firstEventNumber,
    eventCount,
    nextRawRow,
    omittedEventCount,
    moreBeyondFetched,
  } = info;
  const cursor =
    nextRawRow <= CALENDAR_MAX_OFFSET
      ? { nextOffset: nextRawRow }
      : { scanLimitReached: true as const };
  return {
    truncated: true as const,
    offset,
    firstEventNumber,
    omittedEventCount,
    moreBeyondFetched,
    ...cursor,
    continuation: continuationText({ firstEventNumber, eventCount, ...cursor }),
  };
}

const MAX_ORDINAL = CALENDAR_MAX_OFFSET + CALENDAR_MAX_SCAN_ROWS;
// Deliberately reserve for both continuation variants together. The false
// boolean is wider, and the longer (nonterminal) continuation dominates.
export const widestCalendarPage = {
  truncated: true,
  offset: CALENDAR_MAX_OFFSET,
  firstEventNumber: MAX_ORDINAL,
  omittedEventCount: MAX_ORDINAL,
  moreBeyondFetched: false,
  nextOffset: CALENDAR_MAX_OFFSET,
  scanLimitReached: true,
  continuation: continuationText({
    firstEventNumber: MAX_ORDINAL,
    eventCount: 1,
    nextOffset: CALENDAR_MAX_OFFSET,
  }),
};

type FitOptions = {
  paging: "worst" | "none";
  completeFields?: {
    offset?: number;
    firstEventNumber?: number;
    truncated?: false;
  };
  targetBytes?: number;
  floor?: boolean;
};

/** Fit the entire prefix or nothing. Never substitute a shorter prefix. */
export function fitCalendarAnswer<T extends object>(
  envelope: T,
  candidates: Row[],
  options: FitOptions,
) {
  const {
    paging,
    completeFields,
    targetBytes = CALENDAR_CORE_TARGET_BYTES,
    floor,
  } = options;
  const fields = paging === "worst" ? widestCalendarPage : completeFields;
  function fit(events: Row[], level: 0 | 1 | 2 | 4, reducedFields?: string[]) {
    const payload = {
      ...envelope,
      eventCount: events.length,
      events,
      ...(reducedFields?.length ? { reducedFields } : {}),
    };
    return calendarAnswerBytes({ ...payload, ...fields }) <= targetBytes
      ? { payload, admittedCount: events.length, level }
      : undefined;
  }
  const original = fit(candidates, 0);
  if (original) return original;
  if (!candidates.length) return undefined;
  const removed = new Set<string>();
  const invisible = candidates.map((event) => trimInvisible(event, removed));
  const reducedFields = [...removed].sort();
  return (
    fit(invisible, 1, reducedFields) ??
    fit(invisible.map(trimVisible), 2, reducedFields) ??
    (floor && candidates.length === 1
      ? fit([floorEvent(candidates[0]!)], 4)
      : undefined)
  );
}

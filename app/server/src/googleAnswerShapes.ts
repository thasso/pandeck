/**
 * Every Google JSON endpoint the read core calls, with its API and the
 * minimum shape a 2xx answer must have before the edge uses it (Task-1574
 * AC6b). Only a strict policy (the edge) checks a shape; the local policy
 * keeps today's casts. Import-free.
 *
 * A list answer has one envelope: an object whose collection is absent (an
 * empty list) or an array of objects, and whose `nextPageToken` is absent or
 * a string. A Meet resource name taken from an answer goes into the next
 * request's path, so it must match `isMeetResourceName` first (AC1b).
 */

type Shape = (value: unknown) => boolean;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalObjectArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every(isObject));
}

const MEET_RESOURCE_NAME_RE =
  /^(conferenceRecords|spaces)\/[A-Za-z0-9._~-]+(\/(participants|participantSessions|transcripts|recordings|entries)\/[A-Za-z0-9._~-]+)*$/;

/**
 * A Meet resource name (record, space, participant, transcript) safe to put
 * in a request path: Google's own pattern, and no `.` or `..` segment.
 */
export function isMeetResourceName(value: unknown): boolean {
  return (
    typeof value === "string" &&
    MEET_RESOURCE_NAME_RE.test(value) &&
    !value.split("/").some((segment) => segment === "." || segment === "..")
  );
}

/** Whether `Intl` knows `value` as an IANA zone name (not an offset). */
export function isIanaTimeZone(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length > 64 ||
    !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(value)
  )
    return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** A list envelope whose `collection` items each pass `item`. */
function list(
  collection: string,
  item: (value: Record<string, unknown>) => boolean = () => true,
): Shape {
  return (value) => {
    if (!isObject(value) || !isOptionalString(value.nextPageToken))
      return false;
    const items = value[collection];
    return (
      items === undefined ||
      (Array.isArray(items) &&
        items.every((entry) => isObject(entry) && item(entry)))
    );
  };
}

const named = (entry: Record<string, unknown>) =>
  isMeetResourceName(entry.name);

const GOOGLE_JSON_ENDPOINTS = {
  /** (1) Calendar events list. */
  calendarEvents: {
    api: "calendar",
    shape: (value: unknown) =>
      list("items")(value) &&
      isOptionalString((value as Record<string, unknown>).timeZone) &&
      isOptionalString((value as Record<string, unknown>).summary),
  },
  /** (2) The user's Calendar time zone setting (edge only). */
  calendarTimeZone: {
    api: "calendar",
    shape: (value: unknown) => isObject(value) && isIanaTimeZone(value.value),
  },
  /** (3) Drive files list. */
  driveFiles: { api: "drive", shape: list("files") },
  /** (4) Drive file metadata. */
  driveFile: {
    api: "drive",
    shape: (value: unknown) =>
      isObject(value) &&
      typeof value.id === "string" &&
      typeof value.mimeType === "string",
  },
  /**
   * (5) Drive's `about?fields=importFormats` (Task-1713): an object of
   * source types, each a list of the Google types it can be imported as.
   */
  driveAbout: {
    api: "drive",
    shape: (value: unknown) =>
      isObject(value) &&
      isObject(value.importFormats) &&
      Object.values(value.importFormats).every(
        (types) =>
          Array.isArray(types) &&
          types.every((type) => typeof type === "string"),
      ),
  },
  /** (6) Gmail labels. */
  gmailLabels: {
    api: "gmail",
    shape: list("labels", (label) => typeof label.id === "string"),
  },
  /** (7) Gmail threads list. */
  gmailThreads: {
    api: "gmail",
    shape: list("threads", (thread) => typeof thread.id === "string"),
  },
  /** (8) Gmail thread, `format=metadata` or `format=full`. */
  gmailThread: {
    api: "gmail",
    shape: (value: unknown) =>
      isObject(value) &&
      typeof value.id === "string" &&
      isOptionalObjectArray(value.messages),
  },
  /** (9) Gmail message. */
  gmailMessage: {
    api: "gmail",
    shape: (value: unknown) =>
      isObject(value) &&
      typeof value.id === "string" &&
      (value.payload === undefined || isObject(value.payload)),
  },
  /** (10) Gmail attachment; no edge tool reads one, but it stays checked. */
  gmailAttachment: {
    api: "gmail",
    shape: (value: unknown) =>
      isObject(value) && typeof value.data === "string",
  },
  /** (11) Meet conference records; a record's `space` is a request path too. */
  meetRecords: {
    api: "meet",
    shape: list(
      "conferenceRecords",
      (record) =>
        named(record) &&
        (record.space === undefined || isMeetResourceName(record.space)),
    ),
  },
  /** (12) Meet space. */
  meetSpace: {
    api: "meet",
    shape: (value: unknown) => isObject(value) && named(value),
  },
  /** (13) Meet participants. */
  meetParticipants: { api: "meet", shape: list("participants", named) },
  /** (14) Meet participant sessions. */
  meetParticipantSessions: { api: "meet", shape: list("participantSessions") },
  /** (15) Meet transcripts. */
  meetTranscripts: { api: "meet", shape: list("transcripts", named) },
  /** (16) Meet recordings. */
  meetRecordings: { api: "meet", shape: list("recordings") },
  /** (17) Meet transcript entries. */
  meetTranscriptEntries: {
    api: "meet",
    shape: list("transcriptEntries", (entry) => isOptionalString(entry.text)),
  },
} as const satisfies Record<
  string,
  { api: "calendar" | "drive" | "gmail" | "meet"; shape: Shape }
>;

/** One JSON endpoint of the read core. */
export type GoogleJsonEndpoint = keyof typeof GOOGLE_JSON_ENDPOINTS;

/** The API `endpoint` belongs to. */
export function endpointApi(
  endpoint: GoogleJsonEndpoint,
): (typeof GOOGLE_JSON_ENDPOINTS)[GoogleJsonEndpoint]["api"] {
  return GOOGLE_JSON_ENDPOINTS[endpoint].api;
}

/** Whether a parsed 2xx answer has `endpoint`'s minimum shape. */
export function hasEndpointShape(
  endpoint: GoogleJsonEndpoint,
  value: unknown,
): boolean {
  return GOOGLE_JSON_ENDPOINTS[endpoint].shape(value);
}

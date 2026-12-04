/**
 * Google read fixtures (Task-1574): one fake Google answering the Calendar,
 * Drive, Gmail and Meet requests the local read tools send, shared by their
 * literal characterization tests (`googleReadLiterals.ts`) and, later, the
 * edge's parity tests. Every value is fake; the zone is Europe/Berlin and the
 * day 2026-07-06.
 */
import { vi } from "vitest";

export const GOOGLE_TEST_TOKEN = "google-test-token";
export const GOOGLE_TEST_TIME_ZONE = "Europe/Berlin";
export const GOOGLE_TEST_DATE = "2026-07-06";

export interface SeenGoogleRequest {
  url: URL;
  auth: string | null;
}

export type GoogleResponder = (
  url: URL,
) => Response | Promise<Response> | undefined;

export interface GoogleFetchStub {
  /** Every request, in order. */
  seen: SeenGoogleRequest[];
  /** Requests neither the test nor the fixtures answered (answered 404). */
  unrouted: string[];
  /** The requested URLs, one per line, for a literal comparison. */
  requestLines(): string;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function text(value: string): Response {
  return new Response(value, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });
}

/** A Google JSON error answer. */
export function googleError(status: number, body: unknown): Response {
  return json(body, status);
}

export const GOOGLE_500_BODY = {
  error: { code: 500, message: "Internal error.", status: "INTERNAL" },
};

export const GOOGLE_401_BODY = {
  error: {
    code: 401,
    message: "Request had invalid authentication credentials.",
    status: "UNAUTHENTICATED",
  },
};

/** The 403 shape that names the reason in `error.errors[].reason`. */
export const GOOGLE_403_INSUFFICIENT_PERMISSIONS_BODY = {
  error: {
    code: 403,
    message: "Request had insufficient authentication scopes.",
    errors: [
      {
        message: "Insufficient Permission",
        domain: "global",
        reason: "insufficientPermissions",
      },
    ],
    status: "PERMISSION_DENIED",
  },
};

/** The 403 shape that names the reason in `error.details[].reason`. */
export const GOOGLE_403_SCOPE_INSUFFICIENT_BODY = {
  error: {
    code: 403,
    message: "Request had insufficient authentication scopes.",
    status: "PERMISSION_DENIED",
    details: [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
        domain: "googleapis.com",
        metadata: { service: "meet.googleapis.com" },
      },
    ],
  },
};

/**
 * A 200 text body that yields `chars` characters and then fails
 * asynchronously, on the next pull, after the prefix was delivered.
 */
export function prefixThenErrorResponse(chars: number): Response {
  const encoder = new TextEncoder();
  let delivered = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!delivered) {
          delivered = true;
          controller.enqueue(encoder.encode("p".repeat(chars)));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        controller.error(new Error("stream reset after the prefix"));
      },
    }),
    { status: 200, headers: { "content-type": "text/plain" } },
  );
}

// ---------------------------------------------------------------- Calendar

const MEET_CODE = "abc-defg-hij";

const CALENDAR_PLANNING = {
  kind: "calendar#event",
  id: "ev-planning",
  iCalUID: "ev-planning@google.com",
  status: "confirmed",
  htmlLink: "https://www.google.com/calendar/event?eid=ev-planning",
  created: "2026-06-30T09:00:00.000Z",
  updated: "2026-07-01T10:00:00.000Z",
  summary: "Team planning",
  description: "Agenda: <b>roadmap</b><br>Second line",
  location: "Room 4",
  creator: { email: "ada@example.com", displayName: "Ada Example" },
  organizer: { email: "ada@example.com", displayName: "Ada Example" },
  start: { dateTime: "2026-07-06T10:00:00+02:00", timeZone: "Europe/Berlin" },
  end: { dateTime: "2026-07-06T11:00:00+02:00", timeZone: "Europe/Berlin" },
  attendees: [
    {
      email: "ada@example.com",
      displayName: "Ada Example",
      organizer: true,
      responseStatus: "accepted",
    },
    {
      email: "me@example.com",
      self: true,
      responseStatus: "accepted",
    },
    {
      email: "bob@example.com",
      displayName: "Bob Example",
      optional: true,
      responseStatus: "tentative",
    },
  ],
  hangoutLink: `https://meet.google.com/${MEET_CODE}`,
  conferenceData: {
    conferenceId: MEET_CODE,
    conferenceSolution: {
      key: { type: "hangoutsMeet" },
      name: "Google Meet",
      iconUri: "https://example.com/meet.png",
    },
    entryPoints: [
      {
        entryPointType: "video",
        uri: `https://meet.google.com/${MEET_CODE}`,
        label: `meet.google.com/${MEET_CODE}`,
        meetingCode: MEET_CODE,
      },
      {
        entryPointType: "phone",
        uri: "tel:+49-30-0000000",
        label: "+49 30 0000000",
        pin: "123456",
      },
    ],
  },
  attachments: [
    {
      fileUrl: "https://docs.google.com/document/d/doc-1/edit",
      title: "Planning notes",
      mimeType: "application/vnd.google-apps.document",
      iconLink: "https://example.com/doc.png",
      fileId: "doc-1",
    },
  ],
  eventType: "default",
};

const CALENDAR_OFFSITE = {
  kind: "calendar#event",
  id: "ev-offsite",
  status: "confirmed",
  htmlLink: "https://www.google.com/calendar/event?eid=ev-offsite",
  summary: "Offsite",
  start: { date: "2026-07-06" },
  end: { date: "2026-07-07" },
  transparency: "transparent",
  eventType: "default",
};

const CALENDAR_DECLINED = {
  kind: "calendar#event",
  id: "ev-vendor",
  status: "confirmed",
  htmlLink: "https://www.google.com/calendar/event?eid=ev-vendor",
  summary: "Vendor call",
  start: { dateTime: "2026-07-06T15:00:00+02:00" },
  end: { dateTime: "2026-07-06T15:30:00+02:00" },
  attendees: [
    { email: "me@example.com", self: true, responseStatus: "declined" },
  ],
  hangoutLink: "https://meet.google.com/xyz-abcd-efg",
  eventType: "default",
};

function calendarEventsAnswer(url: URL): Response {
  if (url.searchParams.get("pageToken") === "cal-page-2")
    return json({
      kind: "calendar#events",
      items: [CALENDAR_DECLINED],
    });
  return json({
    kind: "calendar#events",
    summary: "me@example.com",
    timeZone: "Europe/Berlin",
    items: [CALENDAR_OFFSITE, CALENDAR_PLANNING],
    nextPageToken: "cal-page-2",
  });
}

// -------------------------------------------------------------------- Meet

const MEET_RECORD = {
  name: "conferenceRecords/rec-1",
  startTime: "2026-07-06T08:02:00Z",
  endTime: "2026-07-06T08:55:00Z",
  expireTime: "2026-08-05T08:55:00Z",
  space: "spaces/space-1",
};

const MEET_SPACE = {
  name: "spaces/space-1",
  meetingUri: `https://meet.google.com/${MEET_CODE}`,
  meetingCode: MEET_CODE,
  config: { accessType: "TRUSTED", entryPointAccess: "ALL" },
};

const MEET_PARTICIPANT_ADA = {
  name: "conferenceRecords/rec-1/participants/p-1",
  earliestStartTime: "2026-07-06T08:02:00Z",
  latestEndTime: "2026-07-06T08:55:00Z",
  signedinUser: { user: "users/111", displayName: "Ada Example" },
};

const MEET_PARTICIPANT_GUEST = {
  name: "conferenceRecords/rec-1/participants/p-2",
  earliestStartTime: "2026-07-06T08:10:00Z",
  latestEndTime: "2026-07-06T08:20:00Z",
  anonymousUser: { displayName: "Guest Caller" },
};

const MEET_SESSIONS: Record<string, unknown[]> = {
  "conferenceRecords/rec-1/participants/p-1": [
    {
      name: "conferenceRecords/rec-1/participants/p-1/participantSessions/s-1",
      startTime: "2026-07-06T08:02:00Z",
      endTime: "2026-07-06T08:30:00Z",
    },
    {
      name: "conferenceRecords/rec-1/participants/p-1/participantSessions/s-2",
      startTime: "2026-07-06T08:35:00Z",
      endTime: "2026-07-06T08:55:00Z",
    },
  ],
  "conferenceRecords/rec-1/participants/p-2": [
    {
      name: "conferenceRecords/rec-1/participants/p-2/participantSessions/s-3",
      startTime: "2026-07-06T08:10:00Z",
      endTime: "2026-07-06T08:20:00Z",
    },
  ],
};

const MEET_TRANSCRIPT = {
  name: "conferenceRecords/rec-1/transcripts/t-1",
  state: "FILE_GENERATED",
  startTime: "2026-07-06T08:03:00Z",
  endTime: "2026-07-06T08:54:00Z",
  docsDestination: {
    document: "1TranscriptDocId_abcdefghijk",
    exportUri:
      "https://docs.google.com/document/d/1TranscriptDocId_abcdefghijk/export?format=txt",
  },
};

const MEET_ENTRIES = [
  {
    name: "conferenceRecords/rec-1/transcripts/t-1/entries/e-1",
    participant: "conferenceRecords/rec-1/participants/p-1",
    text: "Hello everyone.",
    languageCode: "en-US",
    startTime: "2026-07-06T08:03:10Z",
    endTime: "2026-07-06T08:03:12Z",
  },
  {
    name: "conferenceRecords/rec-1/transcripts/t-1/entries/e-2",
    participant: "conferenceRecords/rec-1/participants/p-2",
    text: "Let us start with the roadmap.",
    languageCode: "en-US",
    startTime: "2026-07-06T08:10:30Z",
    endTime: "2026-07-06T08:10:34Z",
  },
];

const MEET_RECORDING = {
  name: "conferenceRecords/rec-1/recordings/r-1",
  state: "FILE_GENERATED",
  startTime: "2026-07-06T08:02:30Z",
  endTime: "2026-07-06T08:54:30Z",
  driveDestination: {
    file: "1RecordingFileId_abcdefghij",
    exportUri:
      "https://drive.google.com/file/d/1RecordingFileId_abcdefghij/view",
  },
};

function meetAnswer(url: URL): Response | undefined {
  const path = url.pathname.replace(/^\/v2\//, "");
  const pageToken = url.searchParams.get("pageToken");
  if (path === "conferenceRecords") {
    const filter = url.searchParams.get("filter") ?? "";
    const codeMatch = filter.match(/space\.meeting_code = "([^"]*)"/);
    const matches = !codeMatch || codeMatch[1] === MEET_CODE;
    return json(matches ? { conferenceRecords: [MEET_RECORD] } : {});
  }
  if (path === "spaces/space-1") return json(MEET_SPACE);
  if (path === "conferenceRecords/rec-1/participants")
    return json(
      pageToken === "participants-2"
        ? { participants: [MEET_PARTICIPANT_GUEST] }
        : {
            participants: [MEET_PARTICIPANT_ADA],
            nextPageToken: "participants-2",
          },
    );
  const sessions = path.match(/^(.*)\/participantSessions$/);
  if (sessions && MEET_SESSIONS[sessions[1]!])
    return json({ participantSessions: MEET_SESSIONS[sessions[1]!] });
  if (path === "conferenceRecords/rec-1/transcripts")
    return json({ transcripts: [MEET_TRANSCRIPT] });
  if (path === "conferenceRecords/rec-1/transcripts/t-1/entries")
    return json({ transcriptEntries: MEET_ENTRIES });
  if (path === "conferenceRecords/rec-1/recordings")
    return json({ recordings: [MEET_RECORDING] });
  return undefined;
}

// ------------------------------------------------------------------- Drive

const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";

function driveFile(
  id: string,
  name: string,
  mimeType: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    name,
    mimeType,
    webViewLink: `https://drive.google.com/file/d/${id}/view`,
    iconLink: `https://example.com/icons/${id}.png`,
    createdTime: "2026-07-01T09:00:00.000Z",
    modifiedTime: "2026-07-06T07:15:00.000Z",
    parents: ["folder-1"],
    owners: [{ displayName: "Ada Example", emailAddress: "ada@example.com" }],
    lastModifyingUser: {
      displayName: "Bob Example",
      emailAddress: "bob@example.com",
    },
    ...extra,
  };
}

const DRIVE_DOC = driveFile("doc-1", "Planning notes", GOOGLE_DOC_MIME, {
  description: "Notes from the planning meeting",
  webViewLink: "https://docs.google.com/document/d/doc-1/edit",
  exportLinks: {
    "text/markdown":
      "https://docs.google.com/feeds/download/documents/export/Export?id=doc-1&exportFormat=md",
    "text/plain":
      "https://docs.google.com/feeds/download/documents/export/Export?id=doc-1&exportFormat=txt",
  },
});

const DRIVE_FILES: Record<string, Record<string, unknown>> = {
  "doc-1": DRIVE_DOC,
  "txt-1": driveFile("txt-1", "notes.txt", "text/plain", { size: "26" }),
  "long-1": driveFile("long-1", "long.txt", "text/plain", { size: "13000" }),
  "stream-doc": driveFile("stream-doc", "Streamed doc", GOOGLE_DOC_MIME),
  "stream-txt": driveFile("stream-txt", "streamed.txt", "text/plain"),
  "folder-1": driveFile(
    "folder-1",
    "Team folder",
    "application/vnd.google-apps.folder",
  ),
  "pdf-1": driveFile("pdf-1", "Slides.pdf", "application/pdf", {
    size: "52341",
  }),
};

export const DRIVE_DOC_MARKDOWN =
  "# Planning notes\n\n- Roadmap: ship *v2*\n- Owner: Ada\n";
export const DRIVE_DOC_PLAIN =
  "Planning notes\n\nRoadmap: ship v2\nOwner: Ada\n";
const DRIVE_TXT = "Plain text notes\nline two\n";

/** 13,000 characters: 1,300 numbered lines of 10 characters each. */
export const DRIVE_LONG_TEXT = Array.from(
  { length: 1300 },
  (_, index) => `line ${String(index + 1).padStart(4, "0")}\n`,
).join("");

/** The streamed fixtures yield the default `maxChars` (12,000) plus 2. */
export const DRIVE_STREAM_PREFIX_CHARS = 12_002;

function driveAnswer(url: URL): Response | undefined {
  const path = url.pathname.replace(/^\/drive\/v3\//, "");
  if (path === "files") {
    if (url.searchParams.get("pageToken") === "drive-page-2")
      return json({ files: [DRIVE_FILES["txt-1"]] });
    return json({
      nextPageToken: "drive-page-2",
      files: [DRIVE_DOC, DRIVE_FILES["pdf-1"]],
    });
  }
  const exported = path.match(/^files\/([^/]+)\/export$/);
  if (exported) {
    const mimeType = url.searchParams.get("mimeType");
    if (exported[1] === "doc-1")
      return text(
        mimeType === "text/markdown" ? DRIVE_DOC_MARKDOWN : DRIVE_DOC_PLAIN,
      );
    if (exported[1] === "stream-doc")
      return mimeType === "text/markdown"
        ? prefixThenErrorResponse(DRIVE_STREAM_PREFIX_CHARS)
        : text("Recovered plain text\n");
    return undefined;
  }
  const file = path.match(/^files\/([^/]+)$/);
  if (!file) return undefined;
  const id = decodeURIComponent(file[1]!);
  if (url.searchParams.get("alt") === "media") {
    if (id === "txt-1") return text(DRIVE_TXT);
    if (id === "long-1") return text(DRIVE_LONG_TEXT);
    if (id === "stream-txt")
      return prefixThenErrorResponse(DRIVE_STREAM_PREFIX_CHARS);
    return undefined;
  }
  return DRIVE_FILES[id] ? json(DRIVE_FILES[id]) : undefined;
}

// ------------------------------------------------------------------- Gmail

function base64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

const GMAIL_LABELS = [
  { id: "INBOX", name: "INBOX", type: "system" },
  { id: "UNREAD", name: "UNREAD", type: "system" },
  { id: "IMPORTANT", name: "IMPORTANT", type: "system" },
  { id: "STARRED", name: "STARRED", type: "system" },
  { id: "SENT", name: "SENT", type: "system" },
  { id: "CATEGORY_PERSONAL", name: "CATEGORY_PERSONAL", type: "system" },
  { id: "CATEGORY_UPDATES", name: "CATEGORY_UPDATES", type: "system" },
  { id: "Label_1", name: "Projects", type: "user" },
];

function headers(values: Record<string, string>) {
  return Object.entries(values).map(([name, value]) => ({ name, value }));
}

const GMAIL_MESSAGE_1 = {
  id: "msg-1",
  threadId: "th-1",
  labelIds: ["INBOX", "UNREAD", "IMPORTANT", "Label_1"],
  snippet: "Here is the agenda for Monday",
  historyId: "9001",
  internalDate: String(Date.parse("2026-07-06T07:30:00Z")),
  sizeEstimate: 2048,
  payload: {
    partId: "",
    mimeType: "multipart/alternative",
    headers: headers({
      Subject: "Planning agenda",
      From: '"Ada Example" <ada@example.com>',
      To: "me@example.com",
      Cc: "bob@example.com",
      Date: "Mon, 6 Jul 2026 09:30:00 +0200",
      "Message-ID": "<msg-1@example.com>",
    }),
    body: { size: 0 },
    parts: [
      {
        partId: "0",
        mimeType: "text/plain",
        headers: headers({ "Content-Type": "text/plain; charset=UTF-8" }),
        body: {
          size: 58,
          data: base64Url(
            "Hi team,\n\nHere is the agenda for Monday.\n\nThanks, Ada\n",
          ),
        },
      },
      {
        partId: "1",
        mimeType: "text/html",
        headers: headers({ "Content-Type": "text/html; charset=UTF-8" }),
        body: {
          size: 80,
          data: base64Url(
            "<p>Hi team,</p><p>Here is the <b>agenda</b> for Monday.</p>",
          ),
        },
      },
    ],
  },
};

const GMAIL_MESSAGE_2 = {
  id: "msg-2",
  threadId: "th-1",
  labelIds: ["INBOX", "SENT", "STARRED"],
  snippet: "Attached the owner list",
  historyId: "9002",
  internalDate: String(Date.parse("2026-07-06T07:45:00Z")),
  sizeEstimate: 4096,
  payload: {
    partId: "",
    mimeType: "multipart/mixed",
    headers: headers({
      Subject: "Re: Planning agenda",
      From: "Me <me@example.com>",
      To: '"Ada Example" <ada@example.com>',
      Date: "Mon, 6 Jul 2026 09:45:00 +0200",
      "Message-ID": "<msg-2@example.com>",
      "In-Reply-To": "<msg-1@example.com>",
      References: "<msg-1@example.com>",
    }),
    body: { size: 0 },
    parts: [
      {
        partId: "0",
        mimeType: "text/html",
        headers: headers({ "Content-Type": "text/html; charset=UTF-8" }),
        body: {
          size: 60,
          data: base64Url(
            "<div>Attached the owner list.<br>See you there.</div>",
          ),
        },
      },
      {
        partId: "1",
        mimeType: "text/csv",
        filename: "owners.csv",
        headers: headers({
          "Content-Type": 'text/csv; name="owners.csv"',
          "Content-Disposition": 'attachment; filename="owners.csv"',
        }),
        body: { attachmentId: "att-1", size: 30 },
      },
      {
        partId: "2",
        mimeType: "image/png",
        filename: "logo.png",
        headers: headers({ "Content-Type": 'image/png; name="logo.png"' }),
        body: { attachmentId: "att-2", size: 1200 },
      },
    ],
  },
};

const GMAIL_MESSAGE_3 = {
  id: "msg-3",
  threadId: "th-2",
  labelIds: ["CATEGORY_UPDATES"],
  snippet: "Your weekly report is ready",
  historyId: "8001",
  internalDate: String(Date.parse("2026-07-05T16:00:00Z")),
  sizeEstimate: 1024,
  payload: {
    partId: "",
    mimeType: "text/plain",
    headers: headers({
      Subject: "Weekly report",
      From: "reports@example.com",
      To: "me@example.com",
      Date: "Sun, 5 Jul 2026 18:00:00 +0200",
    }),
    body: { size: 28, data: base64Url("Your weekly report is ready.") },
  },
};

const GMAIL_THREADS: Record<string, Array<typeof GMAIL_MESSAGE_1>> = {
  "th-1": [GMAIL_MESSAGE_2, GMAIL_MESSAGE_1] as Array<typeof GMAIL_MESSAGE_1>,
  "th-2": [GMAIL_MESSAGE_3] as unknown as Array<typeof GMAIL_MESSAGE_1>,
};

const GMAIL_ATTACHMENT_TEXT = "name,role\nAda,lead\nBob,notes\n";

/** A message as Gmail's `format=metadata` answers it: headers, no bodies. */
function metadataMessage(message: typeof GMAIL_MESSAGE_1) {
  const { payload, ...rest } = message;
  return {
    ...rest,
    payload: {
      partId: payload.partId,
      mimeType: payload.mimeType,
      headers: payload.headers,
    },
  };
}

function gmailAnswer(url: URL): Response | undefined {
  const path = url.pathname.replace(/^\/gmail\/v1\/users\/me\//, "");
  if (path === "labels") return json({ labels: GMAIL_LABELS });
  if (path === "threads")
    return json({
      threads: [
        {
          id: "th-2",
          snippet: "Your weekly report is ready",
          historyId: "8001",
        },
        { id: "th-1", snippet: "Attached the owner list", historyId: "9002" },
      ],
      resultSizeEstimate: 2,
    });
  const thread = path.match(/^threads\/([^/]+)$/);
  if (thread && GMAIL_THREADS[thread[1]!]) {
    const messages = GMAIL_THREADS[thread[1]!]!;
    const format = url.searchParams.get("format");
    return json({
      id: thread[1],
      historyId: messages[0]!.historyId,
      messages:
        format === "metadata" ? messages.map(metadataMessage) : messages,
    });
  }
  if (path === "messages/msg-1") return json(GMAIL_MESSAGE_1);
  if (path === "messages/msg-2/attachments/att-1")
    return json({
      size: GMAIL_ATTACHMENT_TEXT.length,
      data: base64Url(GMAIL_ATTACHMENT_TEXT),
    });
  return undefined;
}

// --------------------------------------------------------------- Responder

/** The fixtures' answer for a Google API URL, or undefined. */
export function googleReadAnswer(url: URL): Response | undefined {
  if (url.origin === "https://www.googleapis.com") {
    if (url.pathname.startsWith("/calendar/v3/calendars/primary/events"))
      return calendarEventsAnswer(url);
    if (url.pathname.startsWith("/drive/v3/")) return driveAnswer(url);
  }
  if (url.origin === "https://meet.googleapis.com") return meetAnswer(url);
  if (url.origin === "https://gmail.googleapis.com") return gmailAnswer(url);
  return undefined;
}

/**
 * Stubs global `fetch`; `answer` goes first, the fixtures answer what it
 * leaves undefined, and an unknown request is recorded and answered 404.
 */
export function stubGoogleFetch(answer?: GoogleResponder): GoogleFetchStub {
  const seen: SeenGoogleRequest[] = [];
  const unrouted: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      seen.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
      });
      const answered = (await answer?.(url)) ?? googleReadAnswer(url);
      if (answered) return answered;
      unrouted.push(url.href);
      return json({ error: { code: 404, message: "unrouted" } }, 404);
    }),
  );
  return {
    seen,
    unrouted,
    requestLines: () => seen.map((request) => request.url.href).join("\n"),
  };
}

/** Answers `status` with `body` for the URL whose path ends with `suffix`. */
export function failPath(
  suffix: string,
  status: number,
  body: unknown,
  match: (url: URL) => boolean = () => true,
): GoogleResponder {
  return (url) =>
    url.pathname.endsWith(suffix) && match(url)
      ? googleError(status, body)
      : undefined;
}

/** The thrown message of `run`, or a marker when it did not throw. */
export async function thrownMessage(
  run: () => Promise<unknown>,
): Promise<string> {
  try {
    await run();
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return "<did not throw>";
}

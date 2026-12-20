/**
 * The five Google reads' descriptions and parameter schemas (Task-1574): one
 * object each, which the local `google_*` read tools
 * (`tools/google/google*Tools.ts`) offer and the gateway edge can offer where
 * its contract is the same. `as const`, so each is the edge's
 * `ObjectSchema` too. Import-free.
 */

export const GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION =
  "List read-only Google Calendar events for a date/range from a calendar, including attendees, response status, links, and Meet conference details. An event does not prove attendance on its own — ask for includeMeetRecords, or use google_meet_list_records, and weigh selfAttendee.responseStatus (a declined meeting is normally not attended). Cite an event with its markdownLink, or htmlLink as the href; never write a placeholder link like [title](...), and leave the title unlinked if you have neither. Answers are size-bounded: reducedFields and omittedDetails name trimmed detail; when nextOffset is present, repeat the call with offset=nextOffset; when scanLimitReached is true, narrow the range or add a query instead.";

export const googleCalendarListEventsParamsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    date: {
      type: "string",
      description:
        "User-local day in YYYY-MM-DD format. Expands to that day's start/end range.",
    },
    from: {
      type: "string",
      description:
        "RFC3339 lower bound for event start/end overlap. Optional if date is provided.",
    },
    to: {
      type: "string",
      description:
        "RFC3339 upper bound for event start/end overlap. Optional if date is provided.",
    },
    calendarId: {
      type: "string",
      description: "Calendar id to read. Defaults to primary.",
    },
    query: {
      type: "string",
      description: "Optional Google Calendar full-text search query (q).",
    },
    includeDeclined: {
      type: "boolean",
      description:
        "Include events where the configured Google user declined. Defaults to true so declined meetings are visible as evidence.",
    },
    includeCancelled: {
      type: "boolean",
      description: "Include cancelled events. Defaults to false.",
    },
    includeDescriptions: {
      type: "boolean",
      description:
        "Include event descriptions, truncated to keep output readable. Defaults to false in compact mode; request explicitly when descriptions are needed.",
    },
    includeMeetRecords: {
      type: "boolean",
      description:
        "For events with a Google Meet code, deterministically fetch matching Meet conference records from the same user-local day. Defaults to false; request explicitly for attendance evidence.",
    },
    includeMeetArtifacts: {
      type: "boolean",
      description:
        "When Meet records are included, also fetch Meet-generated transcripts/notes and recordings metadata. Defaults to false unless explicitly requested. An artifact with a driveFileId is retrieved with google_drive_get_file before you summarize it.",
    },
    detailLevel: {
      type: "string",
      enum: ["compact", "standard", "full"],
      description:
        "How much event detail to return. compact is the default and returns agenda/evidence rows; standard includes attendees/descriptions when requested; full preserves verbose Meet participant/link details. render=true uses full.",
    },
    render: {
      type: "boolean",
      description:
        "Set true only when the user explicitly asks for a visual/card/table/agenda-style display. The UI will render a rich Calendar card in addition to the assistant's text; do not repeat the rendered events in prose, add only what the card does not show (conflicts, missing attendance evidence, caveats). With render=true the text answer lists the card's events as compact rows; the card shows the details.",
    },
    maxResults: {
      type: "number",
      description:
        "Maximum events to return from offset on. Defaults to 25 (100 with render=true), maximum 500.",
    },
    offset: {
      type: "number",
      description:
        "Continuation cursor, a whole number from 0 to 2000. Pass nextOffset from a truncated answer, with every other argument unchanged.",
    },
  },
} as const;

export const GOOGLE_DRIVE_SEARCH_FILES_DESCRIPTION =
  "Search read-only Google Drive files, including Google Docs such as Meet notes and transcripts — use it to find documents, meeting minutes, notes, or recordings, and to list what a folder contains via folderId. Results are one page: follow nextPageToken to enumerate the rest. For minutes, prefer a known Calendar attachment first, otherwise search the meeting title with its user-local date and meetingArtifactsOnly=true. Search is index-based, so very new or inaccessible documents can be missing. Retrieve a chosen document with google_drive_get_file before summarizing it, and cite files with markdownLink/webViewLink, never a placeholder like [title](...).";

export const googleDriveSearchFilesParamsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      description:
        "Simple text query matched against Drive file name and full text. Best for titles, meeting names, or distinctive phrases.",
    },
    name: {
      type: "string",
      description: "Substring that must appear in the file name.",
    },
    fullText: {
      type: "string",
      description: "Text that must appear in indexed file content/full text.",
    },
    folderId: {
      type: "string",
      description:
        "Folder id or folder URL whose direct children are listed. Alone it enumerates the whole folder in natural name order; combined with the other filters it searches inside that folder only. Subfolders come back interleaved with files, as entries with the folder MIME type — list one of them to descend. Find a folder id with foldersOnly=true.",
    },
    foldersOnly: {
      type: "boolean",
      description:
        "Return only folders. Use it to locate a folder by name before listing it with folderId. Defaults to false.",
    },
    mimeType: {
      type: "string",
      description:
        "Restrict to one MIME type, e.g. application/vnd.google-apps.document.",
    },
    mimeTypes: {
      type: "array",
      items: { type: "string" },
      description: "Restrict to any of these MIME types.",
    },
    date: {
      type: "string",
      description:
        "User-local YYYY-MM-DD day. Searches files created or modified during that day.",
    },
    createdFrom: {
      type: "string",
      description: "RFC3339 lower bound for createdTime.",
    },
    createdTo: {
      type: "string",
      description: "RFC3339 upper bound for createdTime.",
    },
    modifiedFrom: {
      type: "string",
      description: "RFC3339 lower bound for modifiedTime.",
    },
    modifiedTo: {
      type: "string",
      description: "RFC3339 upper bound for modifiedTime.",
    },
    meetingArtifactsOnly: {
      type: "boolean",
      description:
        "Restrict to likely meeting notes/transcripts/recordings documents. Defaults to false.",
    },
    includeTrashed: {
      type: "boolean",
      description: "Include trashed files. Defaults to false.",
    },
    maxResults: {
      type: "number",
      description: "Maximum files to return. Defaults to 20, maximum 100.",
    },
    pageToken: {
      type: "string",
      description:
        "nextPageToken from a previous call, to continue enumerating with the same filters.",
    },
  },
} as const;

export const GOOGLE_DRIVE_GET_FILE_DESCRIPTION =
  "Retrieve Drive file metadata and export/download readable document text into assistant context. Google Docs export as text/markdown (falling back to text/plain); other files download only when their MIME type is text-like. Use google_drive_download when the user wants the actual file or a folder ZIP. Cite the document with markdownLink/webViewLink, never a placeholder like [title](...).";

export const googleDriveGetFileParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["fileId"],
  properties: {
    fileId: {
      type: "string",
      description: "Google Drive file id or file URL to retrieve/export.",
    },
    exportMimeType: {
      type: "string",
      description:
        "Export MIME type for Google Workspace files. Defaults to text/markdown with fallback to text/plain for Google Docs.",
    },
    maxChars: {
      type: "number",
      description:
        "Maximum extracted text characters to return. Defaults to 12000, maximum 100000. For longer text, download the file and read the saved copy in parts.",
    },
    render: {
      type: "boolean",
      description:
        "Set true when the user explicitly asks to display/render the document nicely in the UI. The UI then shows a document preview: answer or summarize instead of repeating the full document in prose.",
    },
  },
} as const;

export const GOOGLE_GMAIL_READ_DESCRIPTION =
  "Read-only Gmail access for searching email threads and fetching selected thread/message contents. Search is thread-aware and returns metadata, labels, participants, read/unread state and snippets but no bodies — a thread counts as unread when any message in it carries UNREAD. Do not pull bodies for every hit: use mode=thread/message only for the relevant one(s). Cite an email with its gmailUrl, never a placeholder like [email](...).";

export const googleGmailReadParamsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["mode"],
  properties: {
    mode: {
      type: "string",
      enum: ["search", "thread", "message"],
      description:
        "What to read: search Gmail as threads, fetch one full thread, or fetch one full message.",
    },
    query: {
      type: "string",
      description:
        "Gmail search syntax query for mode=search, e.g. 'from:alice newer:2026/06/01', 'label:Minutes', or 'in:inbox'. Defaults to in:inbox.",
    },
    threadId: {
      type: "string",
      description:
        "Gmail thread id for mode=thread. Search results return thread ids.",
    },
    messageId: {
      type: "string",
      description:
        "Gmail message id for mode=message. Search/thread results return message ids.",
    },
    labelIds: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional Gmail label ids to restrict search, e.g. INBOX, UNREAD, SENT, Label_123.",
    },
    includeSpamTrash: {
      type: "boolean",
      description: "Include Spam and Trash in searches. Defaults to false.",
    },
    maxResults: {
      type: "number",
      description:
        "Maximum threads returned by search. Defaults to 10, maximum 50.",
    },
    maxChars: {
      type: "number",
      description:
        "Maximum body text characters returned for mode=thread/message. Defaults to 12000, maximum 100000.",
    },
    render: {
      type: "boolean",
      description:
        "Set true when the user explicitly asks for a visual Gmail table/thread display. Search render shows only metadata/snippets; browser expansion loads thread bodies without adding them to assistant context.",
    },
  },
} as const;

export const GOOGLE_MEET_LIST_RECORDS_DESCRIPTION =
  "List read-only Google Meet conference records, optional space details, participants, and participant join/leave sessions — the tool for actual attendance, join/leave times, and ad-hoc calls. A participant session is far stronger attendance evidence than a calendar event; use participantFilter so a lookup for one person does not return every attendee. calendarMatches are deterministic (same Meet code, same user-local day); cite them with markdownLink, or htmlLink as the href, never a placeholder like [title](...).";

export const googleMeetListRecordsParamsSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    date: {
      type: "string",
      description:
        "User-local day in YYYY-MM-DD format. Expands to that day's start/end filter.",
    },
    from: {
      type: "string",
      description:
        "RFC3339 lower bound for conference start_time, inclusive. Optional if date is provided.",
    },
    to: {
      type: "string",
      description:
        "RFC3339 upper bound for conference start_time, exclusive. Optional if date is provided.",
    },
    meetingCode: {
      type: "string",
      description: "Optional Meet code filter, for example abc-defg-hij.",
    },
    participantFilter: {
      type: "string",
      description:
        "Optional case-insensitive substring filter applied to participant display names and signed-in user resource IDs after participants are loaded, e.g. a first name. Records without matching participants are omitted.",
    },
    includeSpaceDetails: {
      type: "boolean",
      description:
        "Fetch Meet space details such as meetingCode and meetingUri. Defaults to false unless rendering or filtering by meeting code.",
    },
    includeParticipants: {
      type: "boolean",
      description:
        "Fetch participants for each conference record. Defaults to false unless participantFilter is provided or render=true.",
    },
    includeParticipantSessions: {
      type: "boolean",
      description:
        "Fetch join/leave sessions for loaded participants. Defaults to false unless participantFilter is provided or render=true.",
    },
    includeCalendarMatches: {
      type: "boolean",
      description:
        "Deterministically fetch matching Calendar events by Meet code. Defaults to false unless render=true.",
    },
    includeArtifacts: {
      type: "boolean",
      description:
        "Fetch Meet-generated transcripts/notes and recordings metadata. Defaults to false unless render=true or detailLevel=full.",
    },
    includeTranscriptEntries: {
      type: "boolean",
      description:
        "Also fetch transcript entry text previews from the Meet API when transcripts exist. Defaults to false; use google_drive_get_file with artifact driveFileId for full docs.",
    },
    calendarId: {
      type: "string",
      description:
        "Calendar id used for calendar matching. Defaults to primary.",
    },
    detailLevel: {
      type: "string",
      enum: ["compact", "standard", "full"],
      description:
        "How much record detail to return. compact is default and returns attendance evidence rows; standard includes compact participant sessions and artifact metadata; full preserves verbose API/resource details. render=true uses full.",
    },
    render: {
      type: "boolean",
      description:
        "Set true only when the user explicitly asks for a visual/card/table/agenda-style display. The UI will render a rich Meet card in addition to the assistant's text; do not repeat the rendered records in prose, add only what the cards do not show (attendance gaps, unmatched calendar context, caveats).",
    },
    maxRecords: {
      type: "number",
      description:
        "Maximum conference records to return. Defaults to 25, maximum 500.",
    },
  },
} as const;

/**
 * The edge's five Google reads (Task-1574): Pandeck's own
 * `google_calendar_list_events`, `google_drive_search_files`,
 * `google_drive_get_file`, `google_gmail_read` and
 * `google_meet_list_records` over the shared read core, run as the calling
 * user with the vault's Google access view. Read-only, no approval.
 *
 * Where the edge differs from the local tools (plan v03):
 * - no `render` argument; client connections opt in to a Calendar card out
 *   of band. Every schema gains `timeZone`, and the answer names the zone
 *   it used (`googleRead.ts`);
 * - `google_drive_get_file`'s description drops `google_drive_download`,
 *   which the edge does not offer;
 * - the edge's policy: fixed failure texts, the area gate, Google's API
 *   hosts only, no redirects, minimum answer shapes, bounded reads.
 *
 * Each description stays within 1,024 characters and each schema's JSON
 * within 4,096, the client mode's limits, so a later client can admit them
 * unchanged.
 */
import {
  CALENDAR_CARD_MAX_BYTES,
  calendarAnswerBytes,
} from "../googleCalendarBudget.ts";
import { calendarCardLogLine } from "../googleCalendarCardLog.ts";
import {
  prepareCalendarEventsRead,
  runCalendarCardRead,
  runCalendarEventsRead,
  type ListCalendarEventsParams,
} from "../googleCalendarRead.ts";
import {
  checkDriveSearchParams,
  prepareDriveGet,
  runDriveGet,
  runDriveSearch,
  type GetDriveFileParams,
  type SearchDriveFilesParams,
} from "../googleDriveRead.ts";
import {
  checkGmailReadParams,
  runGmailRead,
  type GmailReadParams,
} from "../googleGmailRead.ts";
import {
  meetRecordsFilter,
  prepareMeetRecordsRead,
  runMeetRecordsRead,
  type ListMeetRecordsParams,
} from "../googleMeetRead.ts";
import {
  GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
  GOOGLE_DRIVE_GET_FILE_DESCRIPTION,
  GOOGLE_DRIVE_SEARCH_FILES_DESCRIPTION,
  GOOGLE_GMAIL_READ_DESCRIPTION,
  GOOGLE_MEET_LIST_RECORDS_DESCRIPTION,
  googleCalendarListEventsParamsSchema,
  googleDriveGetFileParamsSchema,
  googleDriveSearchFilesParamsSchema,
  googleGmailReadParamsSchema,
  googleMeetListRecordsParamsSchema,
} from "../googleReadSchemas.ts";
import {
  CardResult,
  type GoogleToolDescriptor,
  type ObjectSchema,
} from "./descriptor.ts";
import { runEdgeGoogleRead } from "./googleRead.ts";

/** Answers with document or mail text up to 100,000 characters. */
const TEXT_RESULT_CHARS = 250_000;
/** A page of at most 100 files. */
const LIST_RESULT_CHARS = 150_000;
/** The two optionally enriched reads need more time than the host default. */
const ENRICHED_READ_DEADLINE_MS = 120_000;
const EDGE_CALENDAR_CARD_MAX_CALL_REQUESTS = 600;

const READ = { effect: "read", integration: "google" } as const;

type SchemaProperty = ObjectSchema["properties"][string];

const TIME_ZONE_PROPERTY: SchemaProperty = {
  type: "string",
  description:
    "IANA time zone for dates and local times, e.g. Europe/Berlin. Defaults to the user's Google Calendar setting when Calendar is granted, else UTC; the answer's timeZone names the zone used.",
};

/**
 * A local schema as the edge offers it: no `render`, `timeZone` added, and
 * the property descriptions in `describe` replaced (those that mention
 * `render`).
 */
function edgeSchema(
  local: ObjectSchema,
  describe: Readonly<Record<string, string>> = {},
): ObjectSchema {
  const properties: Record<string, SchemaProperty> = {};
  for (const [name, property] of Object.entries(local.properties)) {
    if (name === "render") continue;
    const description = describe[name];
    properties[name] =
      description === undefined ? property : { ...property, description };
  }
  properties.timeZone = TIME_ZONE_PROPERTY;
  return { ...local, properties };
}

/** `text` without `sentence`, which it must contain. */
function without(text: string, sentence: string): string {
  if (!text.includes(sentence))
    throw new Error("an edge description no longer matches its local text");
  return text.replace(sentence, "");
}

const calendarProperties = googleCalendarListEventsParamsSchema.properties;
const meetProperties = googleMeetListRecordsParamsSchema.properties;

const GOOGLE_EDGE_CALENDAR_SCHEMA = edgeSchema(
  googleCalendarListEventsParamsSchema,
  {
    detailLevel: without(
      calendarProperties.detailLevel.description,
      " render=true uses full.",
    ),
    maxResults: without(
      calendarProperties.maxResults.description,
      " (100 with render=true)",
    ),
  },
);

const GOOGLE_EDGE_DRIVE_SEARCH_SCHEMA = edgeSchema(
  googleDriveSearchFilesParamsSchema,
);

const GOOGLE_EDGE_DRIVE_GET_SCHEMA = edgeSchema(googleDriveGetFileParamsSchema);

const GOOGLE_EDGE_GMAIL_SCHEMA = edgeSchema(googleGmailReadParamsSchema);

const GOOGLE_EDGE_MEET_SCHEMA = edgeSchema(googleMeetListRecordsParamsSchema, {
  includeSpaceDetails: without(
    meetProperties.includeSpaceDetails.description,
    "rendering or ",
  ),
  includeParticipants: without(
    meetProperties.includeParticipants.description,
    " or render=true",
  ),
  includeParticipantSessions: without(
    meetProperties.includeParticipantSessions.description,
    " or render=true",
  ),
  includeCalendarMatches: without(
    meetProperties.includeCalendarMatches.description,
    " unless render=true",
  ),
  includeArtifacts: without(
    meetProperties.includeArtifacts.description,
    "render=true or ",
  ),
  detailLevel: without(
    meetProperties.detailLevel.description,
    " render=true uses full.",
  ),
});

const GOOGLE_EDGE_DRIVE_GET_DESCRIPTION = without(
  GOOGLE_DRIVE_GET_FILE_DESCRIPTION,
  " Use google_drive_download when the user wants the actual file or a folder ZIP.",
);

const googleCalendarListEventsEdge: GoogleToolDescriptor = {
  ...READ,
  name: "google_calendar_list_events",
  actionKey: "google:calendar_list_events",
  description: GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
  inputSchema: GOOGLE_EDGE_CALENDAR_SCHEMA,
  maxResultChars: TEXT_RESULT_CHARS,
  deadlineMs: ENRICHED_READ_DEADLINE_MS,
  execute: (params, ctx) => {
    const input = params as ListCalendarEventsParams;
    if (ctx.cardPayload) {
      const cardMode = { cardMode: true };
      return runEdgeGoogleRead(ctx, params, {
        areas: ["calendar", "meet"],
        maxRequests: EDGE_CALENDAR_CARD_MAX_CALL_REQUESTS,
        check: () => {
          prepareCalendarEventsRead(input, "UTC", cardMode);
        },
        run: async (google) => {
          const { timeZone } = google;
          const { digest, card, report } = await runCalendarCardRead(
            prepareCalendarEventsRead(input, timeZone, cardMode),
            google,
            {
              deadlineAt: ctx.deadlineAt,
              // Reserve the field plus its comma for the final serialized card.
              targetBytes:
                CALENDAR_CARD_MAX_BYTES -
                (calendarAnswerBytes({ timeZone }) - 1),
            },
          );
          const json = { ...digest, timeZone };
          const cardPayload = JSON.stringify({ ...card, timeZone });
          // One policy served the zone read too, so this is the whole call.
          const requests =
            EDGE_CALENDAR_CARD_MAX_CALL_REQUESTS -
            google.policy.requestsRemaining();
          return new CardResult(
            json,
            cardPayload,
            calendarCardLogLine(report, {
              requests,
              cap: EDGE_CALENDAR_CARD_MAX_CALL_REQUESTS,
              digest: JSON.stringify(json),
              card: cardPayload,
            }),
          );
        },
      });
    }
    return runEdgeGoogleRead(ctx, params, {
      areas:
        input.includeMeetRecords === true || input.includeMeetArtifacts === true
          ? ["calendar", "meet"]
          : ["calendar"],
      check: () => {
        prepareCalendarEventsRead(input, "UTC");
      },
      run: (google) =>
        runCalendarEventsRead(
          prepareCalendarEventsRead(input, google.timeZone),
          google,
        ),
    });
  },
};

const googleDriveSearchFilesEdge: GoogleToolDescriptor = {
  ...READ,
  name: "google_drive_search_files",
  actionKey: "google:drive_search_files",
  description: GOOGLE_DRIVE_SEARCH_FILES_DESCRIPTION,
  inputSchema: GOOGLE_EDGE_DRIVE_SEARCH_SCHEMA,
  maxResultChars: LIST_RESULT_CHARS,
  execute: (params, ctx) => {
    const input = params as SearchDriveFilesParams;
    return runEdgeGoogleRead(ctx, params, {
      areas: ["drive"],
      check: () => checkDriveSearchParams(input),
      run: (google) => runDriveSearch(input, google),
    });
  },
};

const googleDriveGetFileEdge: GoogleToolDescriptor = {
  ...READ,
  name: "google_drive_get_file",
  actionKey: "google:drive_get_file",
  description: GOOGLE_EDGE_DRIVE_GET_DESCRIPTION,
  inputSchema: GOOGLE_EDGE_DRIVE_GET_SCHEMA,
  maxResultChars: TEXT_RESULT_CHARS,
  execute: (params, ctx) => {
    const input = params as GetDriveFileParams;
    return runEdgeGoogleRead(ctx, params, {
      areas: ["drive"],
      check: () => {
        prepareDriveGet(input);
      },
      run: (google) => runDriveGet(prepareDriveGet(input), google),
    });
  },
};

const googleGmailReadEdge: GoogleToolDescriptor = {
  ...READ,
  name: "google_gmail_read",
  actionKey: "google:gmail_read",
  description: GOOGLE_GMAIL_READ_DESCRIPTION,
  inputSchema: GOOGLE_EDGE_GMAIL_SCHEMA,
  maxResultChars: TEXT_RESULT_CHARS,
  execute: (params, ctx) => {
    const input = params as unknown as GmailReadParams;
    return runEdgeGoogleRead(ctx, params, {
      areas: ["gmail"],
      check: () => checkGmailReadParams(input),
      run: (google) => runGmailRead(input, google),
    });
  },
};

const googleMeetListRecordsEdge: GoogleToolDescriptor = {
  ...READ,
  name: "google_meet_list_records",
  actionKey: "google:meet_list_records",
  description: GOOGLE_MEET_LIST_RECORDS_DESCRIPTION,
  inputSchema: GOOGLE_EDGE_MEET_SCHEMA,
  maxResultChars: TEXT_RESULT_CHARS,
  deadlineMs: ENRICHED_READ_DEADLINE_MS,
  execute: (params, ctx) => {
    const input = params as ListMeetRecordsParams;
    return runEdgeGoogleRead(ctx, params, {
      areas:
        input.includeCalendarMatches === true ? ["meet", "calendar"] : ["meet"],
      check: () => {
        meetRecordsFilter(prepareMeetRecordsRead(input, "UTC"));
      },
      run: (google) =>
        runMeetRecordsRead(
          prepareMeetRecordsRead(input, google.timeZone),
          google,
        ),
    });
  },
};

/** The five, in the order the edge lists them. */
export const GOOGLE_EDGE_READS: readonly GoogleToolDescriptor[] = [
  googleCalendarListEventsEdge,
  googleDriveSearchFilesEdge,
  googleDriveGetFileEdge,
  googleGmailReadEdge,
  googleMeetListRecordsEdge,
];

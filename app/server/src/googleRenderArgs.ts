import { GOOGLE_WORKSPACE_CARD_TOOLS } from "@assistant/shared/toolCards";
import {
  googleCalendarListEventsParamsSchema,
  googleDriveGetFileParamsSchema,
  googleGmailReadParamsSchema,
  googleMeetListRecordsParamsSchema,
} from "./googleReadSchemas.ts";

export const GOOGLE_CARD_RENDER_TOOLS = GOOGLE_WORKSPACE_CARD_TOOLS;

const schemas = {
  google_calendar_list_events: googleCalendarListEventsParamsSchema,
  google_meet_list_records: googleMeetListRecordsParamsSchema,
  google_drive_get_file: googleDriveGetFileParamsSchema,
  google_gmail_read: googleGmailReadParamsSchema,
};

export function renderProperty(name: string) {
  const cardName = GOOGLE_CARD_RENDER_TOOLS.find((tool) => tool === name);
  return cardName ? schemas[cardName].properties.render : undefined;
}

/** Correct model-facing presentation metadata without changing card data. */
export function renderedGoogleAnswer(text: string): string {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return text;
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    ("cardShown" in payload && payload.cardShown === true) ||
    "error" in payload ||
    !("renderRequested" in payload) ||
    typeof payload.renderRequested !== "boolean"
  )
    return text;
  return JSON.stringify({
    ...payload,
    renderRequested: true,
    presentationGuidance:
      "The UI renders this result as a rich Google Workspace card. Do not duplicate the full result in text; only add concise context not already visible in the card. Use real links from the result for citations.",
  });
}

/** Mirror the local prepare cores without sending the local-only render flag. */
export function expandRenderArgs(
  name: string,
  params: Record<string, unknown>,
) {
  const { render, ...args } = params;
  if (render !== true) return args;
  if (name === "google_calendar_list_events") {
    return {
      ...args,
      detailLevel: args.detailLevel ?? "full",
      includeDescriptions: true,
      includeMeetRecords: true,
      includeMeetArtifacts: true,
      maxResults: args.maxResults ?? 100,
    };
  }
  if (name === "google_meet_list_records") {
    return {
      ...args,
      detailLevel: args.detailLevel ?? "full",
      includeSpaceDetails: true,
      includeParticipants: true,
      includeParticipantSessions: true,
      includeCalendarMatches: true,
      includeArtifacts: true,
    };
  }
  return args;
}

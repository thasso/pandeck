import { defineAgentTool } from "../../mcp/tool.ts";
import {
  ensureGoogleAccessToken,
  getGoogleToolConfig,
} from "../../googleSettings.ts";
import {
  type ListCalendarEventsParams,
  prepareCalendarEventsRead,
  runCalendarEventsRead,
} from "../../googleCalendarRead.ts";
import {
  GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
  googleCalendarListEventsParamsSchema,
} from "../../googleReadSchemas.ts";
import { userTimeZone } from "../../userProfile.ts";
import { localGoogleContext } from "./googleLocalContext.ts";

const googleCalendarListEventsTool = defineAgentTool<ListCalendarEventsParams>({
  name: "google_calendar_list_events",
  label: "Google Calendar: List Events",
  description: GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
  parameters: googleCalendarListEventsParamsSchema,
  async execute(params) {
    const timeZone = userTimeZone();
    const read = prepareCalendarEventsRead(params, timeZone);
    const config = getGoogleToolConfig();
    const accessToken = await ensureGoogleAccessToken(config);
    const payload = await runCalendarEventsRead(
      read,
      localGoogleContext(accessToken, timeZone),
    );
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      details: payload,
    };
  },
});

export const assistantGoogleCalendarTools = [googleCalendarListEventsTool];

import { defineAgentTool, type ToolResult } from "../../mcp/tool.ts";
import {
  ensureGoogleAccessToken,
  getGoogleToolConfig,
} from "../../googleSettings.ts";
import {
  type ListCalendarEventsParams,
  prepareCalendarEventsRead,
  runCalendarCardRead,
  runCalendarEventsRead,
} from "../../googleCalendarRead.ts";
import {
  GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
  googleCalendarListEventsParamsSchema,
} from "../../googleReadSchemas.ts";
import { raceAbort } from "../../httpRetry.ts";
import { userTimeZone } from "../../userProfile.ts";
import { localGoogleContext } from "./googleLocalContext.ts";

const LOCAL_CALENDAR_CARD_DEADLINE_MS = 120_000;

async function readCalendarCard(
  params: ListCalendarEventsParams,
  caller?: AbortSignal,
): Promise<ToolResult> {
  const deadline = new AbortController();
  const deadlineAt = Date.now() + LOCAL_CALENDAR_CARD_DEADLINE_MS;
  const timer = setTimeout(
    () => deadline.abort(),
    LOCAL_CALENDAR_CARD_DEADLINE_MS,
  );
  const signal = caller
    ? AbortSignal.any([caller, deadline.signal])
    : deadline.signal;
  try {
    signal.throwIfAborted();
    const timeZone = userTimeZone();
    const read = prepareCalendarEventsRead(params, timeZone, {
      cardMode: true,
    });
    const token = await raceAbort(
      ensureGoogleAccessToken(getGoogleToolConfig(), signal),
      signal,
    );
    signal.throwIfAborted();
    const { digest, card } = await runCalendarCardRead(
      read,
      localGoogleContext(token, timeZone, signal),
      { deadlineAt },
    );
    signal.throwIfAborted();
    return {
      content: [{ type: "text", text: JSON.stringify(digest) }],
      details: digest,
      cardPayload: JSON.stringify(card),
    };
  } catch (err) {
    caller?.throwIfAborted();
    if (deadline.signal.aborted) throw new Error("The tool timed out.");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const googleCalendarListEventsTool = defineAgentTool<ListCalendarEventsParams>({
  name: "google_calendar_list_events",
  label: "Google Calendar: List Events",
  description: GOOGLE_CALENDAR_LIST_EVENTS_DESCRIPTION,
  parameters: googleCalendarListEventsParamsSchema,
  async execute(params, ctx) {
    if (params.render === true) return readCalendarCard(params, ctx.signal);
    const timeZone = userTimeZone();
    const read = prepareCalendarEventsRead(params, timeZone);
    const config = getGoogleToolConfig();
    const accessToken = await ensureGoogleAccessToken(config);
    const payload = await runCalendarEventsRead(
      read,
      localGoogleContext(accessToken, timeZone, ctx.signal),
    );
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      details: payload,
    };
  },
});

export const assistantGoogleCalendarTools = [googleCalendarListEventsTool];

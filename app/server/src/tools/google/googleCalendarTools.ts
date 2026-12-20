import { defineAgentTool, type ToolResult } from "../../mcp/tool.ts";
import {
  ensureGoogleAccessToken,
  getGoogleToolConfig,
} from "../../googleSettings.ts";
import type { GoogleReadContext } from "../../googleApi.ts";
import { calendarCardLogLine } from "../../googleCalendarCardLog.ts";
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

/**
 * Counts the Google requests the local policy admits, for the card log line.
 * `requestsRemaining()` stays the parent's (Infinity), so chain scheduling
 * stays unbounded: no request ceiling or pool floor.
 */
function countingContext(ctx: GoogleReadContext) {
  const { policy } = ctx;
  let requests = 0;
  return {
    ctx: {
      ...ctx,
      policy: {
        ...policy,
        beforeRequest(signal: AbortSignal | undefined) {
          policy.beforeRequest(signal);
          requests++;
        },
      },
    },
    requests: () => requests,
  };
}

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
    const counted = countingContext(
      localGoogleContext(token, timeZone, signal),
    );
    const { digest, card, report } = await runCalendarCardRead(
      read,
      counted.ctx,
      { deadlineAt },
    );
    signal.throwIfAborted();
    const text = JSON.stringify(digest);
    const cardPayload = JSON.stringify(card);
    console.log(
      `[tools] ${calendarCardLogLine(report, {
        requests: counted.requests(),
        cap: "unlimited",
        digest: text,
        card: cardPayload,
      })}`,
    );
    return {
      content: [{ type: "text", text }],
      details: digest,
      cardPayload,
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

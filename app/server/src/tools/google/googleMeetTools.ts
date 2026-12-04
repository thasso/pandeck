import { defineAgentTool } from "../../mcp/tool.ts";
import {
  ensureGoogleAccessToken,
  getGoogleToolConfig,
} from "../../googleSettings.ts";
import {
  type ListMeetRecordsParams,
  prepareMeetRecordsRead,
  runMeetRecordsRead,
} from "../../googleMeetRead.ts";
import {
  GOOGLE_MEET_LIST_RECORDS_DESCRIPTION,
  googleMeetListRecordsParamsSchema,
} from "../../googleReadSchemas.ts";
import { userTimeZone } from "../../userProfile.ts";
import { localGoogleContext } from "./googleLocalContext.ts";

const googleMeetListRecordsTool = defineAgentTool<ListMeetRecordsParams>({
  name: "google_meet_list_records",
  label: "Google Meet: List Conference Records",
  description: GOOGLE_MEET_LIST_RECORDS_DESCRIPTION,
  parameters: googleMeetListRecordsParamsSchema,
  async execute(params) {
    const timeZone = userTimeZone();
    const read = prepareMeetRecordsRead(params, timeZone);
    const config = getGoogleToolConfig();
    const accessToken = await ensureGoogleAccessToken(config);
    const payload = await runMeetRecordsRead(
      read,
      localGoogleContext(accessToken, timeZone),
    );
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      details: payload,
    };
  },
});

export const assistantGoogleMeetTools = [googleMeetListRecordsTool];

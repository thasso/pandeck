import { defineAgentTool } from "../../mcp/tool.ts";
import {
  ensureGoogleAccessToken,
  getGoogleToolConfig,
} from "../../googleSettings.ts";
import {
  type GmailReadParams,
  readGmailThreadPreview,
  runGmailRead,
} from "../../googleGmailRead.ts";
import {
  GOOGLE_GMAIL_READ_DESCRIPTION,
  googleGmailReadParamsSchema,
} from "../../googleReadSchemas.ts";
import { userTimeZone } from "../../userProfile.ts";
import { localGoogleContext } from "./googleLocalContext.ts";

const googleGmailReadTool = defineAgentTool<GmailReadParams>({
  name: "google_gmail_read",
  label: "Gmail: Read/Search",
  description: GOOGLE_GMAIL_READ_DESCRIPTION,
  parameters: googleGmailReadParamsSchema,
  async execute(params) {
    const timeZone = userTimeZone();
    const config = getGoogleToolConfig();
    const accessToken = await ensureGoogleAccessToken(config);
    const payload = await runGmailRead(
      params,
      localGoogleContext(accessToken, timeZone),
    );
    return {
      content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
      details: payload,
    };
  },
});

export const assistantGoogleGmailTools = [googleGmailReadTool];

export async function getGmailThreadTextPreview(
  threadId: string,
  maxChars = 20_000,
) {
  const cleanThreadId = threadId.trim();
  if (!cleanThreadId) throw new Error("threadId is required.");
  const timeZone = userTimeZone();
  const config = getGoogleToolConfig();
  const accessToken = await ensureGoogleAccessToken(config);
  return readGmailThreadPreview(
    localGoogleContext(accessToken, timeZone),
    cleanThreadId,
    maxChars,
  );
}

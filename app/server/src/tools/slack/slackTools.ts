import { defineAgentTool, type ToolCallContext } from "../../mcp/tool.ts";
import { getSlackPublicApiConfig } from "../../slackSettings.ts";
import { stageSessionAttachment } from "../../sessionAttachments.ts";
import {
  SLACK_FILE_READ_DESCRIPTION,
  SLACK_FILE_READ_LABEL,
  runSlackFileRead,
  slackFileMaxBytes,
  slackFileReadParamsSchema,
  type SlackFileReadParams,
} from "../../slackFileRead.ts";
import {
  SLACK_CONVERSATION_READ_DESCRIPTION,
  SLACK_SEARCH_DESCRIPTION,
  SLACK_THREAD_READ_DESCRIPTION,
  SLACK_UNREAD_DESCRIPTION,
  runSlackConversationRead,
  runSlackSearch,
  runSlackThreadRead,
  runSlackUnread,
  slackConversationReadParamsSchema,
  slackSearchParamsSchema,
  slackThreadReadParamsSchema,
  slackUnreadParamsSchema,
  type SlackConversationReadParams,
  type SlackReadConfig,
  type SlackSearchParams,
  type SlackThreadReadParams,
  type SlackUnreadParams,
} from "../../slackRead.ts";

export { clearSlackMetadataCaches } from "../../slackRead.ts";

export const slackSearchTool = defineAgentTool<SlackSearchParams>({
  name: "slack_search",
  label: "Slack: Search",
  description: SLACK_SEARCH_DESCRIPTION,
  parameters: slackSearchParamsSchema,
  async execute(params, ctx) {
    return result(await runSlackSearch(params, localConfig(), deps(ctx)));
  },
});

export const slackConversationReadTool =
  defineAgentTool<SlackConversationReadParams>({
    name: "slack_conversation_read",
    label: "Slack: Read conversation",
    description: SLACK_CONVERSATION_READ_DESCRIPTION,
    parameters: slackConversationReadParamsSchema,
    async execute(params, ctx) {
      return result(
        await runSlackConversationRead(params, localConfig(), deps(ctx)),
      );
    },
  });

export const slackThreadReadTool = defineAgentTool<SlackThreadReadParams>({
  name: "slack_thread_read",
  label: "Slack: Read thread",
  description: SLACK_THREAD_READ_DESCRIPTION,
  parameters: slackThreadReadParamsSchema,
  async execute(params, ctx) {
    return result(await runSlackThreadRead(params, localConfig(), deps(ctx)));
  },
});

export const slackUnreadTool = defineAgentTool<SlackUnreadParams>({
  name: "slack_unread",
  label: "Slack: Read personal unread messages",
  description: SLACK_UNREAD_DESCRIPTION,
  parameters: slackUnreadParamsSchema,
  async execute(params, ctx) {
    return result(await runSlackUnread(params, localConfig(), deps(ctx)));
  },
});

export const slackFileReadTool = defineAgentTool<SlackFileReadParams>({
  name: "slack_file_read",
  label: SLACK_FILE_READ_LABEL,
  description: SLACK_FILE_READ_DESCRIPTION,
  parameters: slackFileReadParamsSchema,
  async execute(params, ctx) {
    const config = getSlackPublicApiConfig();
    const outcome = await runSlackFileRead(params, config, {
      signal: ctx.signal,
      maxBytes: slackFileMaxBytes(params),
    });
    if (outcome.kind === "json") return result(outcome.payload);
    // Binary files (PDF, images, docs, …) are staged into the session
    // attachment store BY REFERENCE: the raw bytes never enter the model
    // context. Follow up with kb_write (sourceAttachmentId) to copy the file
    // into the KB.
    const staged = stageSessionAttachment(ctx.session.sessionId, {
      ...outcome.file,
      source: "slack",
    });
    return result({
      ...outcome.payload,
      status: "saved_attachment",
      attachment: {
        id: staged.id,
        name: staged.name,
        mimeType: staged.mimeType,
        size: staged.size,
      },
      downloadedBytes: outcome.file.bytes.byteLength,
    });
  },
});

export const assistantSlackTools = [
  slackSearchTool,
  slackConversationReadTool,
  slackThreadReadTool,
  slackUnreadTool,
  slackFileReadTool,
];

/**
 * The core's config for the local tools: metadata keyed by team and token
 * tail as before, and `slack_unread` re-lists conversations on every call.
 */
function localConfig(): SlackReadConfig {
  const config = getSlackPublicApiConfig();
  return {
    ...config,
    cacheKey: `${config.teamId}:${config.token.slice(-12)}`,
    unreadListMaxAgeMs: 0,
  };
}
function deps(ctx: ToolCallContext) {
  return { signal: ctx.signal };
}
function result(payload: Record<string, unknown>) {
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(payload, null, 2) },
    ],
    details: payload,
  };
}

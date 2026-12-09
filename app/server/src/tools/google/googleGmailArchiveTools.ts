import type { ApprovalCard } from "@assistant/shared";
import { errorText } from "../../errors.ts";
import {
  GMAIL_ARCHIVE_DESCRIPTION,
  GMAIL_ARCHIVE_LABEL,
  GMAIL_ARCHIVE_TOOL,
  GMAIL_BATCH_MODIFY_PATH,
  GMAIL_MODIFY_SCOPE,
  MAX_ARCHIVE_MESSAGES,
  MAX_ARCHIVE_THREADS,
  NO_INBOX_MESSAGES,
  collectInboxItems,
  distinctThreadIds,
  gmailArchiveParamsSchema,
  gmailArchiveProposalText,
  gmailArchiveRequestBody,
  gmailArchiveSummary,
  gmailArchiveTitle,
  summarizeGmailArchive,
  tooManyMessagesText,
  type GmailArchiveItem,
  type GmailThreadMetadata,
} from "../../gmailArchive.ts";
import {
  ensureGoogleAccessToken,
  getGoogleToolConfig,
} from "../../googleSettings.ts";
import { defineAgentTool } from "../../mcp/tool.ts";
import {
  approvalCardReference,
  createApproval,
  registerApprovalExecutor,
} from "../../pendingApprovals.ts";
import { applyOnGateway } from "../gateway/remoteApply.ts";
import { GATEWAY_ROUTE } from "../gateway/remoteWriteRules.ts";

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me/";

type GmailArchiveParams = {
  threadIds?: string[];
};

/**
 * Resolve thread ids into frozen message ids before asking. Approving can then
 * use Gmail's one batchModify request without sweeping in mail that arrived
 * while the card was waiting.
 */
export const googleGmailArchiveTool = defineAgentTool<GmailArchiveParams>({
  name: GMAIL_ARCHIVE_TOOL,
  label: GMAIL_ARCHIVE_LABEL,
  description: GMAIL_ARCHIVE_DESCRIPTION,
  parameters: gmailArchiveParamsSchema,
  async execute(params, ctx) {
    const threadIds = normalizeThreadIds(params.threadIds);
    const config = getGoogleToolConfig();
    if (!config.grantedScopes.includes(GMAIL_MODIFY_SCOPE))
      throw new Error(
        "Gmail archive permission is not granted. Reauthorize Google Workspace in Settings before preparing an archive approval.",
      );
    const accessToken = await ensureGoogleAccessToken(config);
    const items: GmailArchiveItem[] = [];
    const seenMessageIds = new Set<string>();

    for (const threadId of threadIds) {
      const thread = await getThreadMetadata(threadId, accessToken, ctx.signal);
      collectInboxItems(thread, threadId, seenMessageIds, items);
    }

    if (items.length === 0) throw new Error(NO_INBOX_MESSAGES);
    if (items.length > MAX_ARCHIVE_MESSAGES)
      throw new Error(tooManyMessagesText(items.length));

    const card = createApproval({
      sessionId: ctx.session.sessionId,
      kind: "gmailArchive",
      title: gmailArchiveTitle(items.length),
      summary: gmailArchiveSummary(items.length, threadIds.length),
      sourceToolCallId: ctx.toolCallId,
      body: { kind: "gmailArchive", items },
    });

    return {
      content: [
        {
          type: "text",
          text: gmailArchiveProposalText(
            items.length,
            approvalCardReference(card),
          ),
        },
      ],
      terminate: true,
    };
  },
});

// A gateway-prepared card (`context.via`) applies only through the gateway
// (Task-1576 AC12), never with the local Google credential.
registerApprovalExecutor("gmailArchive", {
  routes: [GATEWAY_ROUTE],
  async execute(card: ApprovalCard, context) {
    if (context.via === GATEWAY_ROUTE)
      return applyOnGateway(card, "gmailArchive", context);
    if (card.body.kind !== "gmailArchive")
      throw new Error("Mismatched approval body for gmailArchive.");
    if (card.body.items.length === 0)
      throw new Error("The Gmail archive approval contains no messages.");
    if (card.body.items.length > MAX_ARCHIVE_MESSAGES)
      throw new Error(
        `The Gmail archive approval exceeds the ${MAX_ARCHIVE_MESSAGES}-message limit.`,
      );

    const config = getGoogleToolConfig();
    if (!config.grantedScopes.includes(GMAIL_MODIFY_SCOPE))
      throw new Error(
        "Gmail archive permission is no longer granted. Reauthorize Google Workspace in Settings, then prepare a new archive approval.",
      );
    const accessToken = await ensureGoogleAccessToken(config);
    await gmailRequest(
      GMAIL_BATCH_MODIFY_PATH,
      accessToken,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: gmailArchiveRequestBody(
          card.body.items.map((item) => item.messageId),
        ),
      },
      "archive email",
    );
    return { resultSummary: summarizeGmailArchive(card.body.items.length) };
  },
});

export const assistantGoogleGmailArchiveTools = [googleGmailArchiveTool];

function normalizeThreadIds(value: string[] | undefined): string[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error("threadIds must contain at least one Gmail thread id.");
  if (value.length > MAX_ARCHIVE_THREADS)
    throw new Error(
      `threadIds accepts at most ${MAX_ARCHIVE_THREADS} Gmail threads.`,
    );
  const ids = distinctThreadIds(value);
  if (ids.length === 0)
    throw new Error("threadIds must contain at least one Gmail thread id.");
  return ids;
}

async function getThreadMetadata(
  threadId: string,
  accessToken: string,
  signal?: AbortSignal,
): Promise<GmailThreadMetadata> {
  const params = new URLSearchParams({ format: "metadata" });
  params.append("metadataHeaders", "From");
  params.append("metadataHeaders", "Subject");
  return gmailRequest<GmailThreadMetadata>(
    `threads/${encodeURIComponent(threadId)}?${params}`,
    accessToken,
    { method: "GET", ...(signal ? { signal } : {}) },
    "read email metadata",
  );
}

async function gmailRequest<T = Record<string, never>>(
  path: string,
  accessToken: string,
  init: RequestInit,
  action: string,
): Promise<T> {
  const response = await fetch(`${GMAIL_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      ...init.headers,
    },
  });
  const text = await response.text();
  if (!response.ok) {
    const reconnect =
      response.status === 401 || response.status === 403
        ? " Reconnect Google Workspace in Settings so Gmail archive permission is granted."
        : "";
    const uncertain =
      action === "archive email"
        ? " Gmail did not confirm the archive. Check the inbox before trying again."
        : "";
    throw new Error(
      `Gmail could not ${action} (HTTP ${response.status}): ${text.slice(0, 700)}.${reconnect}${uncertain}`,
    );
  }
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw new Error(`Gmail returned an invalid response: ${errorText(err)}`);
  }
}

/** The edge's tools (Task-1397): adding one is its module plus one line. */
import { confluenceDownloadAttachment } from "./confluenceDownload.ts";
import { confluenceGetPage } from "./confluenceGetPage.ts";
import { confluenceLookup } from "./confluenceLookup.ts";
import {
  confluenceDeleteSwitchFor,
  confluenceMutatePageTool,
  type ConfluenceDeleteSwitch,
} from "./confluenceMutatePage.ts";
import { confluenceSearch } from "./confluenceSearch.ts";
import type { ToolDescriptor } from "./descriptor.ts";
import { gatewayUploadBegin } from "./gatewayUploadBegin.ts";
import { googleGmailArchive } from "./gmailArchive.ts";
import { githubDeleteBranchEdge } from "./githubDeleteBranch.ts";
import { githubDownloadFile } from "./githubDownload.ts";
import { githubMutateIssueEdge } from "./githubMutateIssue.ts";
import { githubListNotificationsEdge } from "./githubNotifications.ts";
import { GITHUB_PULL_REQUEST_WRITES } from "./githubPullRequestWrites.ts";
import { githubGetRefChecksEdge } from "./githubRefChecks.ts";
import { GITHUB_EDGE_READS } from "./githubReads.ts";
import { githubRerunActionsRunEdge } from "./githubRerunActionsRun.ts";
import { googleDriveDownload } from "./googleDriveDownload.ts";
import { googleDriveUpload } from "./googleDriveUpload.ts";
import { GOOGLE_EDGE_READS } from "./googleReads.ts";
import {
  googleDrivePreview,
  googleGmailThreadPreview,
} from "./googlePreviews.ts";
import { jiraDownloadAttachment } from "./jiraDownload.ts";
import { jiraGetIssue } from "./jiraGetIssue.ts";
import { jiraLookup } from "./jiraLookup.ts";
import { jiraMutateIssue } from "./jiraMutateIssue.ts";
import { jiraSearchIssues } from "./jiraSearchIssues.ts";
import type { McpTransfers } from "./mcpTransfers.ts";
import { slackConversationRead } from "./slackConversationRead.ts";
import { slackFileRead } from "./slackFileRead.ts";
import { slackSearch } from "./slackSearch.ts";
import { slackThreadRead } from "./slackThreadRead.ts";
import { slackUnread } from "./slackUnread.ts";

/**
 * The edge's tools for a start's options: `confluenceDeletes` reaches
 * `confluence_mutate_page`'s gate and nothing else, both off when absent;
 * `transfers`, the edge's `/mcp` address registry, adds the upload issuer
 * (Task-1470), which is absent without it.
 */
export function edgeTools(
  options: {
    confluenceDeletes?: ConfluenceDeleteSwitch;
    transfers?: Pick<McpTransfers, "begin">;
  } = {},
): readonly ToolDescriptor[] {
  return [
    jiraGetIssue,
    jiraSearchIssues,
    jiraLookup,
    jiraDownloadAttachment,
    confluenceSearch,
    confluenceGetPage,
    confluenceLookup,
    confluenceDownloadAttachment,
    slackSearch,
    slackConversationRead,
    slackThreadRead,
    slackUnread,
    slackFileRead,
    ...GITHUB_EDGE_READS,
    githubListNotificationsEdge,
    githubGetRefChecksEdge,
    githubDownloadFile,
    githubMutateIssueEdge,
    githubRerunActionsRunEdge,
    githubDeleteBranchEdge,
    ...GITHUB_PULL_REQUEST_WRITES,
    ...GOOGLE_EDGE_READS,
    googleDrivePreview,
    googleGmailThreadPreview,
    googleDriveDownload,
    jiraMutateIssue,
    confluenceMutatePageTool(
      options.confluenceDeletes ?? confluenceDeleteSwitchFor(undefined),
    ),
    googleGmailArchive,
    googleDriveUpload,
    ...(options.transfers ? [gatewayUploadBegin(options.transfers)] : []),
  ];
}

/** The tools with every switch at its default (deletes off). */
export const EDGE_TOOLS: readonly ToolDescriptor[] = edgeTools();

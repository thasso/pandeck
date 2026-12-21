/**
 * `jira_lookup` on the edge (Task-1439): Pandeck's own discovery (fields,
 * projects, users, issue link types, sprints, an issue's attachments), with
 * the same schema, description and payload, run with the calling user's
 * Atlassian credential. Read-only, no approval.
 */
import { JiraAttachmentReadError } from "../jiraAttachments.ts";
import {
  JIRA_LOOKUP_DESCRIPTION,
  lookupParamsSchema,
  runJiraLookup,
  type LookupParams,
} from "../jiraLookup.ts";
import { jiraConfigOf } from "./atlassian.ts";
import { ToolError, type ToolDescriptor } from "./descriptor.ts";
import { edgeReadDeps, jiraReadFailure } from "./jiraRead.ts";

/**
 * An attachment list over the 4 MiB read: the local wording, without the
 * caller's issue (Task-1704).
 */
export const ATTACHMENT_LIST_TOO_LARGE =
  "The attachment list is larger than the 4 MiB read limit; nothing was listed.";

export const jiraLookup: ToolDescriptor = {
  name: "jira_lookup",
  description: JIRA_LOOKUP_DESCRIPTION,
  inputSchema: lookupParamsSchema,
  effect: "read",
  actionKey: "jira:read",
  integration: "atlassian",
  async execute(params, ctx) {
    // Nothing goes upstream before the credential is here.
    const credential = await ctx.credential();
    const config = jiraConfigOf(credential);
    try {
      return await runJiraLookup(
        config,
        params as LookupParams,
        edgeReadDeps(config, ctx.signal),
      );
    } catch (err) {
      if (
        err instanceof JiraAttachmentReadError &&
        err.reason === "list_too_large"
      )
        throw new ToolError(ATTACHMENT_LIST_TOO_LARGE);
      jiraReadFailure(err, credential);
    }
  },
};

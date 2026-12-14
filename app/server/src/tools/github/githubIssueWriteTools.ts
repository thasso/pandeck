/*
 * Approval adapter for issue writes (including issue fields on pull requests).
 * All GitHub reads and writes live in the shared mutation core.
 */
import { defineAgentTool } from "../../mcp/tool.ts";
import { githubWriteConfigFor } from "../../githubSettings.ts";
import { resolveAuthenticatedLogin } from "../../githubClient.ts";
import {
  applyIssueMutation,
  issueChangeLabels,
  positiveIssueNumber,
  prepareIssueMutation,
  type GithubIssueMutationFields,
} from "../../githubIssueMutate.ts";
import {
  approvalCardReference,
  createApproval,
  proposalSnapshot,
  registerApprovalExecutor,
} from "../../pendingApprovals.ts";
import { invalidateGithubPullRequestWrite } from "../../pullRequestInventorySync.ts";
import { resolveRepo } from "./githubTools.ts";
import type { ApprovalCard } from "@assistant/shared";

type MutateIssueParams = GithubIssueMutationFields & { repo: string };

export const githubMutateIssueTool = defineAgentTool<MutateIssueParams>({
  name: "github_mutate_issue",
  label: "GitHub: Prepare Issue Changes",
  description:
    "Prepare a GitHub issue write for the user to approve: create an issue, edit one (title, description, open/closed state, assignees, labels), comment on it, or add/remove labels. `number` may be a pull request for label, comment, state and assignee changes — GitHub stores those on the issue behind every PR; a PR description or review goes through the github_*_pull_request tools. Use it only when the user asks for the change, and ask when the repository or value is ambiguous. Never writes until approved.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "operation"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      operation: {
        type: "string",
        enum: ["create", "edit", "comment", "label"],
        description:
          "create a new issue; edit fields; comment; label = only add/remove labels.",
      },
      number: {
        type: "number",
        description: "Issue or pull-request number. Required except on create.",
      },
      title: {
        type: "string",
        description: "create: required title. edit: replacement title.",
      },
      body: {
        type: "string",
        description:
          "create: description (Markdown). edit: COMPLETE replacement description; read the issue first, an empty string clears it.",
      },
      state: {
        type: "string",
        enum: ["open", "closed"],
        description: "edit: close or reopen.",
      },
      stateReason: {
        type: "string",
        enum: ["completed", "not_planned"],
        description: "edit: why it is closed. Defaults to completed.",
      },
      labels: {
        type: "array",
        items: { type: "string" },
        description: "create: initial labels.",
      },
      assignees: {
        type: "array",
        items: { type: "string" },
        description:
          "create: initial assignee logins. Only the exact string '@me' means the authenticated user.",
      },
      addLabels: {
        type: "array",
        items: { type: "string" },
        description:
          "edit/label: labels to add. A name the repository lacks is CREATED by GitHub; the card flags it.",
      },
      removeLabels: {
        type: "array",
        items: { type: "string" },
        description: "edit/label: labels to remove.",
      },
      addAssignees: {
        type: "array",
        items: { type: "string" },
        description:
          "edit: logins to assign. Only the exact string '@me' means the authenticated user.",
      },
      removeAssignees: {
        type: "array",
        items: { type: "string" },
        description: "edit: logins to unassign.",
      },
      comment: {
        type: "string",
        description: "comment: the comment text (Markdown).",
      },
    },
  },
  async execute(params, ctx) {
    const { owner, repo } = resolveRepo(params.repo);
    const config = githubWriteConfigFor(owner, repo, "github_mutate_issue");
    const body = await prepareIssueMutation(
      config,
      { ...params, owner, repo },
      {
        resolveSelf: resolveAuthenticatedLogin,
        snapshot: proposalSnapshot,
      },
      ctx.signal,
    );
    const { operation, repo: repoName } = body;
    // Create never stores the supplied number, but the prepared text has
    // always echoed it when present.
    const number = body.number ?? positiveIssueNumber(params.number);
    const target = number !== undefined ? `${repoName}#${number}` : repoName;
    const title =
      operation === "create"
        ? `Create GitHub issue in ${repoName}`
        : operation === "comment"
          ? `Comment on ${target}`
          : operation === "label"
            ? `Change labels on ${target}`
            : `Edit ${target}`;
    const summary =
      operation === "create"
        ? (body.title ?? "")
        : operation === "comment"
          ? target
          : issueChangeLabels(body).join(" · ");
    const card = createApproval({
      sessionId: ctx.session.sessionId,
      kind: "githubIssue",
      title,
      ...(summary ? { summary } : {}),
      sourceToolCallId: ctx.toolCallId,
      body,
    });
    const newLabelNote = body.newLabels?.length
      ? ` Approving creates new label(s): ${body.newLabels.join(", ")}.`
      : "";
    return {
      content: [
        {
          type: "text",
          text: `Prepared a GitHub issue ${operation} proposal for ${target} pending your approval.${newLabelNote} Do not claim it succeeded until the approved result appears. ${approvalCardReference(card)}`,
        },
      ],
      terminate: true,
    };
  },
});

registerApprovalExecutor("githubIssue", {
  async execute(card: ApprovalCard) {
    if (card.body.kind !== "githubIssue")
      throw new Error("Mismatched approval body for githubIssue.");
    const b = card.body;
    const [owner, repoName] = b.repo.split("/");
    try {
      const config = githubWriteConfigFor(
        owner!,
        repoName!,
        "github_mutate_issue",
      );
      const { resultSummary, resultUrl } = await applyIssueMutation(config, b, {
        describeError: (error) =>
          error instanceof Error ? error.message : String(error),
      });
      return {
        resultSummary,
        ...(resultUrl !== undefined ? { resultUrl } : {}),
      };
    } finally {
      // The number may be a pull request whose state or labels the inventory
      // shows; a partial failure may already have changed it.
      if (b.number !== undefined && b.operation !== "comment") {
        invalidateGithubPullRequestWrite(owner!, repoName!, b.number);
      }
    }
  },
});

export const githubIssueWriteTools = [githubMutateIssueTool];

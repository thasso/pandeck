/**
 * GitHub PR write tools (coding personas only, gate `github`): approval-gated
 * pull-request creation, description edits, reviews, comments, reviewer/assignee changes,
 * and closing without merging. These
 * tools NEVER write during the model turn — each stages a PENDING approval via
 * the shared `../../pendingApprovals.ts` subsystem and returns a bounded
 * summary; the write executes server-side only after the user approves the card
 * (works on pi AND claude-sdk, with attention + agent-resume). Reads live in
 * `githubTools.ts`.
 */
import { defineAgentTool } from "../../mcp/tool.ts";
import { githubWriteConfigFor } from "../../githubSettings.ts";
import { resolveAuthenticatedLogin } from "../../githubClient.ts";
import {
  applyAssign,
  applyClose,
  applyComment,
  applyCreate,
  applyEdit,
  applyReady,
  applyResolveThread,
  applyReview,
  prepareAssign,
  prepareClose,
  prepareComment,
  prepareCreate,
  prepareEdit,
  prepareReady,
  prepareResolveThread,
  prepareReview,
} from "../../githubPullRequestMutate.ts";
import {
  approvalCardReference,
  createApproval,
  proposalSnapshot,
  registerApprovalExecutor,
} from "../../pendingApprovals.ts";
import { invalidateGithubPullRequestWrite } from "../../pullRequestInventorySync.ts";
import {
  hostingProviderFor,
  githubPullRequestDescription,
} from "../../gitHosting.ts";
import { resolveRepo } from "./githubTools.ts";
import { hostedPullRequestLock } from "../pullRequestMutationLock.ts";
import type {
  ApprovalCard,
  GithubPrInlineCommentDisplay,
  GithubPrReviewEvent,
  GithubPullRequestApprovalBody,
} from "@assistant/shared";

export { cleanLogins, isSelfAlias } from "../../githubMutationNames.ts";

type CreatePullRequestParams = {
  repo: string;
  title: string;
  head: string;
  base: string;
  body?: string;
  draft?: boolean;
};
type EditPullRequestParams = {
  repo: string;
  number: number;
  body?: string;
  base?: string;
};
type ReadyPullRequestParams = { repo: string; number: number };
type ReviewPullRequestParams = {
  repo: string;
  number: number;
  event: GithubPrReviewEvent;
  summary?: string;
  comments?: GithubPrInlineCommentDisplay[];
};
type CommentPullRequestParams = {
  repo: string;
  number: number;
  body: string;
  replyToCommentId?: string;
};
type ResolveReviewThreadParams = {
  repo: string;
  number: number;
  threadId: string;
  resolved: boolean;
};
type ClosePullRequestParams = {
  repo: string;
  number: number;
  comment?: string;
  deleteBranch?: boolean;
};
type AssignPullRequestParams = {
  repo: string;
  number: number;
  addReviewers?: string[];
  removeReviewers?: string[];
  addReviewerTeams?: string[];
  removeReviewerTeams?: string[];
  addAssignees?: string[];
  removeAssignees?: string[];
};

const PENDING_NOTE =
  "Do not claim it succeeded until the approved result appears.";

export const githubCreatePullRequestTool =
  defineAgentTool<CreatePullRequestParams>({
    name: "github_create_pull_request",
    label: "GitHub: Create Pull Request",
    description:
      "Prepare a GitHub pull request for the user to approve. This never writes immediately: it stages a pending approval card; the PR is opened only after the user approves.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "title", "head", "base"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        title: { type: "string", description: "Pull request title." },
        head: {
          type: "string",
          description: "Head branch (the branch with the changes).",
        },
        base: {
          type: "string",
          description: "Base branch to merge into, e.g. main.",
        },
        body: {
          type: "string",
          description: "Pull request description (Markdown).",
        },
        draft: {
          type: "boolean",
          description: "Open as a draft PR. Defaults to false.",
        },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      githubWriteConfigFor(owner, repo, "github_create_pull_request");
      const fields = prepareCreate(params);
      const { head, base } = fields;
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "create",
        repo: `${owner}/${repo}`,
        ...fields,
      };
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: "Create pull request",
        summary: `${owner}/${repo}: ${head} → ${base}`,
        sourceToolCallId: ctx.toolCallId,
        body,
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared a pull-request proposal (${owner}/${repo}: ${head} → ${base}) pending your approval. ${PENDING_NOTE} ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  });

export const githubEditPullRequestTool = defineAgentTool<EditPullRequestParams>(
  {
    name: "github_edit_pull_request",
    label: "GitHub: Edit Pull Request",
    description:
      "Prepare an edit of an existing GitHub pull request: a replacement description, a new base branch (retarget), or both. An empty body clears the description. Never writes until the user approves the proposal. For managed worktrees, use worktree_update_pull_request_body for the description, or worktree_set_base and worktree_retarget_pull_request to retarget.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        number: { type: "number", description: "Pull-request number." },
        body: {
          type: "string",
          description:
            "Complete replacement description (Markdown); use an empty string to clear it. Omit to keep the description.",
        },
        base: {
          type: "string",
          description:
            "Branch to retarget the pull request onto; it must exist on the remote. Omit to keep the base.",
        },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      const config = githubWriteConfigFor(
        owner,
        repo,
        "github_edit_pull_request",
      );
      const edit = await prepareEdit(params, {
        snapshot: () =>
          proposalSnapshot(
            () =>
              githubPullRequestDescription(
                { owner, repo },
                config,
                params.number,
                ctx.signal,
              ),
            ctx.signal,
          ),
      });
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "edit",
        repo: `${owner}/${repo}`,
        ...edit.fields,
      };
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: edit.title,
        summary: `${owner}/${repo}#${params.number}${edit.fields.base ? ` → ${edit.fields.base}` : ""}`,
        sourceToolCallId: ctx.toolCallId,
        body,
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared ${edit.what} for ${owner}/${repo}#${params.number} pending your approval. ${PENDING_NOTE} ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  },
);

export const githubReadyPullRequestTool =
  defineAgentTool<ReadyPullRequestParams>({
    name: "github_ready_pull_request",
    label: "GitHub: Mark Pull Request Ready",
    description:
      "Propose moving an open GitHub draft pull request into reviewable state. This does not merge it or guarantee checks/reviews pass. Requires user approval before the provider write. For managed worktrees, use worktree_ready_pull_request instead.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        number: { type: "number", description: "Pull-request number." },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      githubWriteConfigFor(owner, repo, "github_ready_pull_request");
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "ready",
        repo: `${owner}/${repo}`,
        ...prepareReady(params),
      };
      createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: "Mark draft pull request ready",
        summary: `${owner}/${repo}#${params.number}`,
        sourceToolCallId: ctx.toolCallId,
        body,
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared a ready-for-review proposal for ${owner}/${repo}#${params.number} pending your approval. ${PENDING_NOTE}`,
          },
        ],
        terminate: true,
      };
    },
  });

export const githubReviewPullRequestTool =
  defineAgentTool<ReviewPullRequestParams>({
    name: "github_review_pull_request",
    label: "GitHub: Review Pull Request",
    description:
      "Prepare a GitHub pull-request review (COMMENT / APPROVE / REQUEST_CHANGES) with an optional summary and inline comments, for the user to approve. Never submits until approved.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number", "event"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        number: { type: "number", description: "Pull-request number." },
        event: {
          type: "string",
          enum: ["COMMENT", "APPROVE", "REQUEST_CHANGES"],
          description: "Review verdict.",
        },
        summary: {
          type: "string",
          description: "Overall review body (Markdown).",
        },
        comments: {
          type: "array",
          description: "Inline review comments anchored to diff lines.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["path", "line", "body"],
            properties: {
              path: {
                type: "string",
                description: "File path within the repo.",
              },
              line: {
                type: "number",
                description: "Line number on the PR diff.",
              },
              side: {
                type: "string",
                enum: ["LEFT", "RIGHT"],
                description: "Diff side; RIGHT (post-change) by default.",
              },
              body: { type: "string", description: "Comment text." },
              suggestion: {
                type: "string",
                description:
                  "Optional replacement code; rendered as a GitHub suggestion block.",
              },
            },
          },
        },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      githubWriteConfigFor(owner, repo, "github_review_pull_request");
      const fields = prepareReview(params);
      const { pullNumber } = fields;
      const comments = fields.inlineComments ?? [];
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "review",
        repo: `${owner}/${repo}`,
        ...fields,
      };
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: `Submit review (${params.event})`,
        summary: `${owner}/${repo}#${pullNumber} · ${comments.length} inline comment(s)`,
        sourceToolCallId: ctx.toolCallId,
        body,
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared a ${params.event} review proposal for ${owner}/${repo}#${pullNumber} (${comments.length} inline comment(s)) pending your approval. ${PENDING_NOTE} ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  });

export const githubCommentPullRequestTool =
  defineAgentTool<CommentPullRequestParams>({
    name: "github_comment_pull_request",
    label: "GitHub: Comment on Pull Request",
    description:
      "Prepare a GitHub pull-request comment for the user to approve — a general timeline comment, or a reply to an existing review comment. Never posts until approved.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number", "body"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        number: { type: "number", description: "Pull-request number." },
        body: { type: "string", description: "Comment text (Markdown)." },
        replyToCommentId: {
          type: "string",
          description:
            "Reply to this review comment id (from github_get_pull_request review threads). Omit for a general timeline comment.",
        },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      githubWriteConfigFor(owner, repo, "github_comment_pull_request");
      const fields = prepareComment(params);
      const { pullNumber } = fields;
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "comment",
        repo: `${owner}/${repo}`,
        ...fields,
      };
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: params.replyToCommentId
          ? "Reply to review comment"
          : "Comment on pull request",
        summary: `${owner}/${repo}#${pullNumber}`,
        sourceToolCallId: ctx.toolCallId,
        body,
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared a comment proposal for ${owner}/${repo}#${pullNumber} pending your approval. ${PENDING_NOTE} ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  });

export const githubResolveReviewThreadTool =
  defineAgentTool<ResolveReviewThreadParams>({
    name: "github_resolve_review_thread",
    label: "GitHub: Resolve or Reopen Review Thread",
    description:
      "Resolve or reopen a GitHub pull-request review thread. Read github_get_pull_request with includeReviewThreads for its GraphQL thread id, not a comment id. Stages an approval card covered by the github:comment session grant, including inherited grants; writes only after approval. Forgejo's API does not support resolving or reopening review conversations.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number", "threadId", "resolved"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        number: { type: "number", description: "Pull-request number." },
        threadId: {
          type: "string",
          description:
            "GraphQL review-thread id from github_get_pull_request, not the numeric comment id.",
        },
        resolved: {
          type: "boolean",
          description: "true to resolve, false to reopen.",
        },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      githubWriteConfigFor(owner, repo, "github_resolve_review_thread");
      const fields = prepareResolveThread(params);
      const action = params.resolved ? "Resolve" : "Reopen";
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: `${action} review thread`,
        summary: `${owner}/${repo}#${params.number}`,
        sourceToolCallId: ctx.toolCallId,
        body: {
          kind: "githubPullRequest",
          operation: "resolveThread",
          repo: `${owner}/${repo}`,
          ...fields,
        },
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared a proposal to ${action.toLowerCase()} a review thread on ${owner}/${repo}#${params.number}. ${PENDING_NOTE} ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  });

export const githubAssignPullRequestTool =
  defineAgentTool<AssignPullRequestParams>({
    name: "github_assign_pull_request",
    label: "GitHub: Assign Pull Request",
    description:
      "Prepare a change to who is on a GitHub pull request, for the user to approve: request or cancel REVIEWS from users and org teams, and add or remove ASSIGNEES. Reviewers and assignees are independent — asking someone to review does not assign the PR to them, so pick the list the user meant. Omitted lists are left untouched. Never writes until approved.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        number: { type: "number", description: "Pull-request number." },
        addReviewers: {
          type: "array",
          items: { type: "string" },
          description:
            "Logins to request a review from. Only the exact string '@me' means the authenticated GitHub user; a bare 'me' is the account of that name. GitHub rejects the pull request's own author.",
        },
        removeReviewers: {
          type: "array",
          items: { type: "string" },
          description:
            "Logins whose pending review request is cancelled. Does not remove a review already submitted.",
        },
        addReviewerTeams: {
          type: "array",
          items: { type: "string" },
          description:
            "Org team slugs to request a review from, e.g. 'platform'.",
        },
        removeReviewerTeams: {
          type: "array",
          items: { type: "string" },
          description: "Org team slugs whose review request is cancelled.",
        },
        addAssignees: {
          type: "array",
          items: { type: "string" },
          description:
            "Logins to assign the pull request to (who OWNS the work). Only the exact string '@me' means the authenticated GitHub user. GitHub silently ignores a login without push access to the repo.",
        },
        removeAssignees: {
          type: "array",
          items: { type: "string" },
          description: "Logins to unassign from the pull request.",
        },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      const config = githubWriteConfigFor(
        owner,
        repo,
        "github_assign_pull_request",
      );
      const { fields, changes } = await prepareAssign(params, {
        resolveSelf: () => resolveAuthenticatedLogin(config, ctx.signal),
      });
      const { pullNumber } = fields;
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "assign",
        repo: `${owner}/${repo}`,
        ...fields,
      };
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: "Change pull-request reviewers/assignees",
        summary: `${owner}/${repo}#${pullNumber} · ${changes.join(" · ")}`,
        sourceToolCallId: ctx.toolCallId,
        body,
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared a reviewer/assignee change for ${owner}/${repo}#${pullNumber} (${changes.join("; ")}) pending your approval. ${PENDING_NOTE} ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  });

export const githubClosePullRequestTool =
  defineAgentTool<ClosePullRequestParams>({
    name: "github_close_pull_request",
    label: "GitHub: Close Pull Request",
    description:
      "Prepare closing an open GitHub pull request WITHOUT merging, for the user to approve: optionally post a comment first and delete the head branch after. The card binds the current head; approval closes only if the pull request is still open at that commit. Never writes until approved. For a managed worktree's pull request, use worktree_finish_pull_request with action close.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["repo", "number"],
      properties: {
        repo: { type: "string", description: "Repository as 'owner/repo'." },
        number: { type: "number", description: "Pull-request number." },
        comment: {
          type: "string",
          description:
            "Comment (Markdown) posted on the pull request before it closes, usually why. If it cannot be posted, nothing is closed.",
        },
        deleteBranch: {
          type: "boolean",
          description:
            "Also delete the head branch after a confirmed close. Defaults to false. Kept anyway when it lives on a fork, moved past the closed head, or another open pull request targets it.",
        },
      },
    },
    async execute(params, ctx) {
      const { owner, repo } = resolveRepo(params.repo);
      const provider = hostingProviderFor(
        { service: "github", owner, repo },
        ctx.signal,
        githubWriteConfigFor(owner, repo, "github_close_pull_request"),
      );
      const fields = await prepareClose(provider, params);
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "close",
        repo: `${owner}/${repo}`,
        ...fields,
      };
      const card = createApproval({
        sessionId: ctx.session.sessionId,
        kind: "githubPullRequest",
        title: fields.deleteBranch
          ? "Close pull request and delete branch"
          : "Close pull request",
        summary: `${owner}/${repo}#${fields.pullNumber}: ${fields.head} → ${fields.base}`,
        sourceToolCallId: ctx.toolCallId,
        body,
      });
      return {
        content: [
          {
            type: "text",
            text: `Prepared closing ${owner}/${repo}#${fields.pullNumber} without merging pending your approval. ${PENDING_NOTE} ${approvalCardReference(card)}`,
          },
        ],
        terminate: true,
      };
    },
  });

/** Execute an approved GitHub PR write against the API. */
registerApprovalExecutor("githubPullRequest", {
  async execute(card: ApprovalCard) {
    if (card.body.kind !== "githubPullRequest")
      throw new Error("Mismatched approval body for githubPullRequest.");
    const b = card.body;
    try {
      return await executeApprovedWrite(b);
    } finally {
      // Also after a failure: an assignment's earlier steps may have landed.
      // A plain comment changes nothing the inventory shows.
      if (b.operation !== "comment") {
        const [owner, repoName] = b.repo.split("/");
        invalidateGithubPullRequestWrite(
          owner!,
          repoName!,
          b.operation === "create" ? b.resultNumber : b.pullNumber,
        );
      }
    }
  },
});

/** The tool behind each approved pull-request operation (Task-1551 tag). */
const PR_OPERATION_TOOLS: Record<
  GithubPullRequestApprovalBody["operation"],
  string
> = {
  create: "github_create_pull_request",
  edit: "github_edit_pull_request",
  ready: "github_ready_pull_request",
  review: "github_review_pull_request",
  comment: "github_comment_pull_request",
  resolveThread: "github_resolve_review_thread",
  assign: "github_assign_pull_request",
  close: "github_close_pull_request",
};

async function executeApprovedWrite(b: GithubPullRequestApprovalBody) {
  const [owner, repoName] = b.repo.split("/");
  const provider = hostingProviderFor(
    { service: "github", owner: owner!, repo: repoName! },
    undefined,
    githubWriteConfigFor(owner!, repoName!, PR_OPERATION_TOOLS[b.operation]),
  );

  switch (b.operation) {
    case "create":
      return applyCreate(provider, b);
    case "resolveThread":
      return applyResolveThread(provider, b);
    case "close": {
      // The card shows only the text: the structured outcome stays here.
      const { resultSummary, resultUrl } = await applyClose(
        provider,
        b,
        `${provider.repoWebUrl}/pull/${b.pullNumber}`,
        hostedPullRequestLock(provider, b.pullNumber!),
      );
      return { resultSummary, resultUrl };
    }
    case "ready":
      return applyReady(provider, b);
    case "edit":
      return applyEdit(
        provider,
        b,
        `${provider.repoWebUrl}/pull/${b.pullNumber}`,
        hostedPullRequestLock(provider, b.pullNumber!),
      );
    case "review":
      return applyReview(provider, b);
    case "assign":
      return applyAssign(provider, b);
    case "comment":
    default:
      return applyComment(provider, b);
  }
}

export const githubPrWriteTools = [
  githubCreatePullRequestTool,
  githubEditPullRequestTool,
  githubReadyPullRequestTool,
  githubReviewPullRequestTool,
  githubCommentPullRequestTool,
  githubResolveReviewThreadTool,
  githubAssignPullRequestTool,
  githubClosePullRequestTool,
];

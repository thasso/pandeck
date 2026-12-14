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
  approvalCardReference,
  createApproval,
  proposalSnapshot,
  registerApprovalExecutor,
} from "../../pendingApprovals.ts";
import { invalidateGithubPullRequestWrite } from "../../pullRequestInventorySync.ts";
import {
  hostingProviderFor,
  githubPullRequestDescription,
  type PullRequestReviewersInput,
  type PullRequestAssigneesInput,
} from "../../gitHosting.ts";
import { resolveRepo } from "./githubTools.ts";
import { applyPullRequestEdit, pullRequestEdit } from "../pullRequestEdit.ts";
import {
  applyPullRequestClose,
  pullRequestCloseProposal,
} from "../pullRequestClose.ts";
import type {
  ApprovalCard,
  GithubPrInlineCommentDisplay,
  GithubPrReviewEvent,
  GithubPullRequestApprovalBody,
} from "@assistant/shared";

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
      const title = params.title.trim();
      const head = params.head.trim();
      const base = params.base.trim();
      if (!title)
        throw new Error("title must be a non-empty pull-request title.");
      if (!head || !base)
        throw new Error("head and base branches are required.");
      const prBodyValue = params.body?.trim() || undefined;
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "create",
        repo: `${owner}/${repo}`,
        title,
        head,
        base,
        ...(prBodyValue !== undefined ? { prBody: prBodyValue } : {}),
        draft: params.draft === true,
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
      if (!Number.isInteger(params.number) || params.number < 1)
        throw new Error("number must be a valid pull-request number.");
      const edit = pullRequestEdit(params);
      // A base-only retarget replaces no text, so there is nothing to compare.
      const previousPrBody =
        edit.fields.prBody === undefined
          ? undefined
          : await proposalSnapshot(
              () =>
                githubPullRequestDescription(
                  { owner, repo },
                  config,
                  params.number,
                  ctx.signal,
                ),
              ctx.signal,
            );
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "edit",
        repo: `${owner}/${repo}`,
        pullNumber: params.number,
        ...edit.fields,
        ...(previousPrBody !== undefined ? { previousPrBody } : {}),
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
      if (!Number.isInteger(params.number) || params.number < 1)
        throw new Error("number must be a valid pull-request number.");
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "ready",
        repo: `${owner}/${repo}`,
        pullNumber: params.number,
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
      if (!Number.isFinite(params.number) || params.number < 1)
        throw new Error("number must be a valid pull-request number.");
      const pullNumber = Math.trunc(params.number);
      const comments = (params.comments ?? [])
        .map((c) => ({
          path: String(c.path).trim(),
          line: Math.trunc(c.line),
          ...(c.side ? { side: c.side } : {}),
          body: String(c.body),
          ...(c.suggestion ? { suggestion: String(c.suggestion) } : {}),
        }))
        .filter((c) => c.path && Number.isFinite(c.line));
      const reviewSummaryValue = params.summary?.trim() || undefined;
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "review",
        repo: `${owner}/${repo}`,
        pullNumber,
        reviewEvent: params.event,
        ...(reviewSummaryValue !== undefined
          ? { reviewSummary: reviewSummaryValue }
          : {}),
        ...(comments.length ? { inlineComments: comments } : {}),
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
      if (!Number.isFinite(params.number) || params.number < 1)
        throw new Error("number must be a valid pull-request number.");
      const pullNumber = Math.trunc(params.number);
      const commentBody = params.body.trim();
      if (!commentBody) throw new Error("body must be a non-empty comment.");
      const replyId = params.replyToCommentId;
      if (
        replyId !== undefined &&
        (typeof replyId !== "string" ||
          !/^[1-9]\d*$/.test(replyId) ||
          !Number.isSafeInteger(Number(replyId)))
      )
        throw new Error(
          "replyToCommentId must be a positive safe decimal-string comment id.",
        );
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "comment",
        repo: `${owner}/${repo}`,
        pullNumber,
        commentBody,
        ...(replyId !== undefined ? { replyToCommentId: Number(replyId) } : {}),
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
      if (!Number.isSafeInteger(params.number) || params.number < 1)
        throw new Error("number must be a valid pull-request number.");
      if (typeof params.threadId !== "string" || !params.threadId.trim())
        throw new Error("threadId must be a non-empty review-thread id.");
      if (typeof params.resolved !== "boolean")
        throw new Error("resolved must be a boolean.");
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
          pullNumber: params.number,
          threadId: params.threadId.trim(),
          resolved: params.resolved,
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

/**
 * Shape each value, THEN drop empties and de-duplicate: shaping is what turns
 * `org/` into nothing and makes `org/platform` and `platform` the same team, so
 * filtering before it would let both through to the card and the API. Order
 * preserved.
 */
function normalizeNames(
  values: readonly string[] | undefined,
  shape: (value: string) => string,
): string[] {
  const out: string[] = [];
  for (const raw of values ?? []) {
    const name = shape(String(raw).trim()).trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Logins are bare: a leading `@` is accepted and dropped. */
export function cleanLogins(values: readonly string[] | undefined): string[] {
  return normalizeNames(values, (value) => value.replace(/^@+/, ""));
}

/** Team slugs are the bare slug; `org/team` and a leading `@` are accepted. */
function cleanTeamSlugs(values: readonly string[] | undefined): string[] {
  return normalizeNames(
    values,
    (value) => value.replace(/^@+/, "").split("/").pop() ?? "",
  );
}

/**
 * ONLY the `@`-prefixed form is the self alias: `me` is a real GitHub account,
 * so a request naming it must reach that account and not the token's owner.
 */
export function isSelfAlias(value: string): boolean {
  return /^@me$/i.test(String(value).trim());
}

type AssignmentStep = { label: string } & (
  | { target: "reviewers"; input: PullRequestReviewersInput }
  | { target: "assignees"; input: PullRequestAssigneesInput }
);

/**
 * The people changes an `assign` proposal carries, in execution order and
 * without the lists it leaves alone. One source for both the card's wording and
 * the API calls, so a failure can name exactly which steps already landed.
 */
function assignmentSteps(
  body: GithubPullRequestApprovalBody,
): AssignmentStep[] {
  const reviewers = (logins?: string[], teams?: string[]) => ({
    names: [...(logins ?? []), ...(teams ?? []).map((slug) => `team:${slug}`)],
    payload: {
      ...(logins?.length ? { users: logins } : {}),
      ...(teams?.length ? { teams } : {}),
    },
  });
  const requested = reviewers(body.addReviewers, body.addReviewerTeams);
  const unrequested = reviewers(body.removeReviewers, body.removeReviewerTeams);
  return [
    {
      label: `request review: ${requested.names.join(", ")}`,
      target: "reviewers" as const,
      input: { action: "add" as const, ...requested.payload },
    },
    {
      label: `cancel review request: ${unrequested.names.join(", ")}`,
      target: "reviewers" as const,
      input: { action: "remove" as const, ...unrequested.payload },
    },
    {
      label: `assign: ${(body.addAssignees ?? []).join(", ")}`,
      target: "assignees" as const,
      input: { action: "add" as const, names: body.addAssignees ?? [] },
    },
    {
      label: `unassign: ${(body.removeAssignees ?? []).join(", ")}`,
      target: "assignees" as const,
      input: { action: "remove" as const, names: body.removeAssignees ?? [] },
    },
  ].filter((step) =>
    step.target === "assignees"
      ? step.input.names.length > 0
      : Boolean(step.input.users?.length || step.input.teams?.length),
  );
}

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
      if (!Number.isFinite(params.number) || params.number < 1)
        throw new Error("number must be a valid pull-request number.");
      const pullNumber = Math.trunc(params.number);
      // The alias is resolved on the RAW input, before `@` stripping makes
      // `@me` and the real account `me` look alike.
      const raw = {
        addReviewers: params.addReviewers ?? [],
        removeReviewers: params.removeReviewers ?? [],
        addAssignees: params.addAssignees ?? [],
        removeAssignees: params.removeAssignees ?? [],
      };
      if (Object.values(raw).some((list) => list.some(isSelfAlias))) {
        const self = await resolveAuthenticatedLogin(config, ctx.signal);
        if (!self)
          throw new Error(
            "Could not resolve '@me': the configured GitHub token did not return an authenticated user.",
          );
        for (const [key, list] of Object.entries(raw))
          raw[key as keyof typeof raw] = list.map((value) =>
            isSelfAlias(value) ? self : value,
          );
      }
      const people = {
        addReviewers: cleanLogins(raw.addReviewers),
        removeReviewers: cleanLogins(raw.removeReviewers),
        addAssignees: cleanLogins(raw.addAssignees),
        removeAssignees: cleanLogins(raw.removeAssignees),
      };
      const teams = {
        addReviewerTeams: cleanTeamSlugs(params.addReviewerTeams),
        removeReviewerTeams: cleanTeamSlugs(params.removeReviewerTeams),
      };
      const lists = { ...people, ...teams };
      const body: GithubPullRequestApprovalBody = {
        kind: "githubPullRequest",
        operation: "assign",
        repo: `${owner}/${repo}`,
        pullNumber,
      };
      // An empty list stays ABSENT: the executor treats a present list as work
      // to do, and the card renders only the lists that change.
      for (const [key, list] of Object.entries(lists))
        if (list.length) body[key as keyof typeof lists] = list;
      const changes = assignmentSteps(body).map((step) => step.label);
      if (!changes.length)
        throw new Error(
          "Name at least one reviewer, reviewer team, or assignee to add or remove.",
        );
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
      const fields = await pullRequestCloseProposal(provider, params);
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

  if (b.operation === "create") {
    const created = await provider.createPullRequest({
      title: b.title!,
      head: b.head!,
      base: b.base!,
      body: b.prBody ?? "",
      draft: b.draft === true,
    });
    if (created.number !== undefined) b.resultNumber = created.number;
    return {
      resultSummary: created.number
        ? `Opened pull request #${created.number}`
        : "Opened pull request",
      ...(created.url !== undefined ? { resultUrl: created.url } : {}),
    };
  }

  if (b.operation === "resolveThread") {
    if (!provider.setPullRequestReviewThreadResolved)
      throw new Error("Provider does not support review-thread resolution.");
    await provider.setPullRequestReviewThreadResolved(
      b.pullNumber!,
      b.threadId!,
      b.resolved!,
    );
    return {
      resultSummary: `${b.resolved ? "Resolved" : "Reopened"} review thread on #${b.pullNumber}`,
      resultUrl: `https://github.com/${b.repo}/pull/${b.pullNumber}`,
    };
  }

  if (b.operation === "close") {
    if (
      !Number.isInteger(b.pullNumber) ||
      (b.pullNumber ?? 0) < 1 ||
      !b.headSha
    )
      throw new Error(
        "Close proposal is missing its pull-request number or bound head.",
      );
    return applyPullRequestClose(
      provider,
      {
        pullNumber: b.pullNumber!,
        head: b.head ?? "",
        base: b.base ?? "",
        headSha: b.headSha,
        ...(b.commentBody ? { commentBody: b.commentBody } : {}),
        ...(b.deleteBranch ? { deleteBranch: true } : {}),
      },
      `${provider.repoWebUrl}/pull/${b.pullNumber}`,
    );
  }

  if (b.operation === "ready") {
    if (!Number.isInteger(b.pullNumber) || (b.pullNumber ?? 0) < 1)
      throw new Error("Ready proposal is missing its pull-request number.");
    const detail = await provider.pullRequestDetail(b.pullNumber!);
    if (!detail || detail.state !== "open" || detail.merged || !detail.draft)
      throw new Error(
        `Pull request #${b.pullNumber} is not an open draft; nothing was changed.`,
      );
    await provider.markPullRequestReady(b.pullNumber!);
    return {
      resultSummary: `Marked pull request #${b.pullNumber} ready for review`,
      resultUrl: `${provider.repoWebUrl}/pull/${b.pullNumber}`,
    };
  }

  if (b.operation === "edit") {
    if (
      typeof b.pullNumber !== "number" ||
      (typeof b.prBody !== "string" && !b.base)
    )
      throw new Error(
        "Edit proposal is missing its pull-request number or its changes.",
      );
    const edited = await applyPullRequestEdit(provider, {
      ...b,
      pullNumber: b.pullNumber,
    });
    return {
      resultUrl: `${provider.repoWebUrl}/pull/${b.pullNumber}`,
      ...edited,
    };
  }

  if (b.operation === "review") {
    if (typeof b.pullNumber !== "number")
      throw new Error("Review proposal is missing a pull-request number.");
    const result = await provider.submitPullRequestReview(b.pullNumber, {
      event: b.reviewEvent ?? "COMMENT",
      ...(b.reviewSummary !== undefined ? { body: b.reviewSummary } : {}),
      ...(b.inlineComments ? { comments: b.inlineComments } : {}),
    });
    return {
      resultSummary: `Submitted ${b.reviewEvent ?? "COMMENT"} review on #${b.pullNumber}`,
      ...(result.url !== undefined ? { resultUrl: result.url } : {}),
    };
  }

  if (b.operation === "assign") {
    if (typeof b.pullNumber !== "number")
      throw new Error("Assignment proposal is missing a pull-request number.");
    const steps = assignmentSteps(b);
    // Preflight every needed capability before any of the ordered writes.
    if (
      steps.some((step) => step.target === "reviewers") &&
      !provider.updatePullRequestReviewers
    )
      throw new Error("Provider does not support reviewer assignment.");
    if (
      steps.some((step) => step.target === "assignees") &&
      !provider.updatePullRequestAssignees
    )
      throw new Error("Provider does not support assignee assignment.");
    let url: string | undefined;
    const applied: string[] = [];
    for (const step of steps) {
      try {
        const result =
          step.target === "reviewers"
            ? await provider.updatePullRequestReviewers!(
                b.pullNumber,
                step.input,
              )
            : await provider.updatePullRequestAssignees!(
                b.pullNumber,
                step.input,
              );
        if (!url && typeof result.url === "string") url = result.url;
        applied.push(step.label);
      } catch (error) {
        // Each step is its own request, so earlier ones already landed on
        // GitHub: name them rather than let the failure read as "nothing
        // happened".
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          applied.length
            ? `${message} — already applied: ${applied.join("; ")}`
            : message,
        );
      }
    }
    return {
      resultSummary: `#${b.pullNumber} — ${applied.join("; ")}`,
      ...(url !== undefined ? { resultUrl: url } : {}),
    };
  }

  // comment
  if (typeof b.pullNumber !== "number")
    throw new Error("Comment proposal is missing a pull-request number.");
  if (typeof b.replyToCommentId === "number") {
    if (!provider.replyToPullRequestReviewComment)
      throw new Error("Provider does not support replies to review comments.");
    const result = await provider.replyToPullRequestReviewComment(
      b.pullNumber,
      b.replyToCommentId,
      b.commentBody ?? "",
    );
    return {
      resultSummary: `Replied to review comment on #${b.pullNumber}`,
      ...(result.url !== undefined ? { resultUrl: result.url } : {}),
    };
  }
  const result = await provider.commentPullRequest(
    b.pullNumber,
    b.commentBody ?? "",
  );
  return {
    resultSummary: `Commented on #${b.pullNumber}`,
    ...(result.url !== undefined ? { resultUrl: result.url } : {}),
  };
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

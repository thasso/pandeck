/**
 * The eight GitHub pull-request writes on `/mcp` (Task-1630): Pandeck's
 * operations from `githubPullRequestMutate.ts`, run in one call with no card.
 * Each routes and fences through `runGithubWrite` (B2's runner and mapper):
 * prepare makes the operation's checks and reads, apply its writes over
 * `githubPullRequestPort`. Ready and resolve use the edge's own splits, so
 * their reads stay in prepare and only the write is left for apply.
 *
 * Apply gets the runner's `stopBefore` and a `describeError` that maps a
 * failing step through the write mapper before the operation names the steps
 * that already landed. There is no lock here: the hosted mutation lock is
 * Pandeck's, and the edge's edit reads no snapshot for a card.
 *
 * Every answer is `{repo, number, …facts, summary, url?}`. Facts come from
 * the operation's result fields, never from its summary text.
 */
import type {
  GithubPrInlineCommentDisplay,
  GithubPrReviewEvent,
  GithubPullRequestApprovalBody,
} from "@assistant/shared/githubMutation";
import { resolveAuthenticatedLogin } from "../githubClient.ts";
import {
  applyAssign,
  applyClose,
  applyComment,
  applyCreate,
  applyEdit,
  applyGithubReady,
  applyGithubResolveThread,
  applyReview,
  githubPullRequestPort,
  prepareAssign,
  prepareClose,
  prepareComment,
  prepareCreate,
  prepareEdit,
  prepareGithubReady,
  prepareGithubResolveThread,
  prepareReview,
} from "../githubPullRequestMutate.ts";
import type { GithubToolDescriptor, ObjectSchema } from "./descriptor.ts";
import { runGithubWrite } from "./githubWriteCall.ts";
import {
  GITHUB_WRITE_DESCRIPTOR,
  githubIdentifier,
  githubNumber,
  githubWriteTarget,
  sentGithubWrite,
} from "./githubWriteProjection.ts";
import type { SecretHolder } from "./upstreamText.ts";
import { projectText, vettedUrl } from "./writeResult.ts";

const ON_MCP =
  " Writes immediately when called; no approval card on /mcp. Enabled per user on the gateway page. A cancelled request already sent to GitHub may still apply.";
/** The summary when GitHub's own cannot be shown. */
const APPLIED = "GitHub applied the change.";
/** Close composes up to three mapped reasons; each is capped at 1,000. */
const SUMMARY_MAX = 4_000;

const repoProperty = {
  type: "string",
  description: "Repository as 'owner/repo'.",
} as const;
const numberProperty = {
  type: "number",
  description: "Pull-request number.",
} as const;

type Target = { owner: string; repo: string };
type Describe = (error: unknown, signal: AbortSignal) => string;
type Facts = Readonly<Record<string, boolean>>;
type EditFields = Awaited<ReturnType<typeof prepareEdit>>["fields"];

/**
 * The apply hooks: the runner's cutoff, the write mapper and the answer's own
 * URL vetting for a URL a core composes into text, never a lock.
 */
function applyHooks(
  config: { token: string },
  target: Target,
  describe: Describe,
  signal: AbortSignal,
  stopBefore: () => string | undefined,
) {
  return {
    stopBefore,
    describeError: (error: unknown) => describe(error, signal),
    projectUrl: (url: string) =>
      vettedUrl(
        url,
        `${target.owner}/${target.repo}`,
        { accessToken: config.token },
        "github.com",
      ),
  };
}

function cardBody(
  operation: GithubPullRequestApprovalBody["operation"],
  target: Target,
  fields: Omit<GithubPullRequestApprovalBody, "kind" | "operation" | "repo">,
): GithubPullRequestApprovalBody {
  return {
    kind: "githubPullRequest",
    operation,
    repo: `${target.owner}/${target.repo}`,
    ...fields,
  };
}

/**
 * The common answer. The shrink fallback keeps the repository, the number
 * and the facts, with the fixed summary.
 */
function answer(
  credential: SecretHolder,
  target: Target,
  number: number | undefined,
  applied: { resultSummary: string; resultUrl?: string },
  facts: Facts = {},
) {
  const repo = githubIdentifier(`${target.owner}/${target.repo}`, credential);
  const id = githubNumber(number);
  const url = vettedUrl(applied.resultUrl, repo, credential, "github.com");
  const summary = projectText(
    applied.resultSummary,
    credential,
    SUMMARY_MAX,
    APPLIED,
  );
  return sentGithubWrite(
    {
      repo: repo ?? "[redacted]",
      ...(id !== undefined ? { number: id } : {}),
      ...facts,
      summary,
      ...(url !== undefined ? { url } : {}),
    },
    credential,
    (kept) => ({
      repo: kept.repo,
      ...(kept.number !== undefined ? { number: kept.number } : {}),
      ...facts,
      summary: APPLIED,
    }),
  );
}

function descriptor(
  name: string,
  description: string,
  properties: ObjectSchema["properties"],
  required: readonly string[],
  execute: (
    params: Record<string, unknown>,
    ctx: Parameters<GithubToolDescriptor["execute"]>[1],
    target: Target,
  ) => Promise<unknown>,
): GithubToolDescriptor {
  return {
    ...GITHUB_WRITE_DESCRIPTOR,
    name,
    description: description + ON_MCP,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["repo", ...required],
      properties: { repo: repoProperty, ...properties },
    },
    execute: async (params, ctx) =>
      execute(params, ctx, githubWriteTarget(params.repo as string)),
  };
}

const createEdge = descriptor(
  "github_create_pull_request",
  "Open a GitHub pull request from a head branch into a base branch.",
  {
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
  ["title", "head", "base"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config) => ({
        prepare: async () =>
          cardBody(
            "create",
            target,
            prepareCreate(
              params as {
                title: string;
                head: string;
                base: string;
                body?: string;
                draft?: boolean;
              },
            ),
          ),
        apply: (body: GithubPullRequestApprovalBody, signal) =>
          applyCreate(githubPullRequestPort(config, target, {}, signal), body),
      }),
    );
    return answer(credential, target, prepared.resultNumber, applied, {
      draft: prepared.draft === true,
    });
  },
);

const editEdge = descriptor(
  "github_edit_pull_request",
  "Edit an existing GitHub pull request: a replacement description, a new base branch (retarget), or both. An empty body clears the description.",
  {
    number: numberProperty,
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
  ["number"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config, describe) => ({
        // No snapshot hook: the replaced description is read only for a card.
        prepare: async () =>
          (
            await prepareEdit(
              params as { number: number; body?: string; base?: string },
            )
          ).fields,
        apply: (fields: EditFields, signal, stopBefore) => {
          const hooks = applyHooks(
            config,
            target,
            describe,
            signal,
            stopBefore,
          );
          const port = githubPullRequestPort(config, target, hooks, signal);
          return applyEdit(
            port,
            fields,
            `${port.repoWebUrl}/pull/${fields.pullNumber}`,
            hooks,
          );
        },
      }),
    );
    return answer(credential, target, prepared.pullNumber, applied);
  },
);

const readyEdge = descriptor(
  "github_ready_pull_request",
  "Move an open GitHub draft pull request into reviewable state. This does not merge it or guarantee checks/reviews pass.",
  { number: numberProperty },
  ["number"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config) => ({
        prepare: (signal) =>
          prepareGithubReady(
            config,
            target,
            { number: params.number as number },
            signal,
          ),
        apply: (ready, signal) =>
          applyGithubReady(config, target, ready, signal),
      }),
    );
    return answer(credential, target, prepared.pullNumber, applied);
  },
);

const reviewEdge = descriptor(
  "github_review_pull_request",
  "Submit a GitHub pull-request review (COMMENT / APPROVE / REQUEST_CHANGES) with an optional summary and inline comments.",
  {
    number: numberProperty,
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
          path: { type: "string", description: "File path within the repo." },
          line: { type: "number", description: "Line number on the PR diff." },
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
  ["number", "event"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config) => ({
        prepare: async () =>
          cardBody(
            "review",
            target,
            prepareReview(
              params as {
                number: number;
                event: GithubPrReviewEvent;
                summary?: string;
                comments?: GithubPrInlineCommentDisplay[];
              },
            ),
          ),
        apply: (body: GithubPullRequestApprovalBody, signal) =>
          applyReview(githubPullRequestPort(config, target, {}, signal), body),
      }),
    );
    return answer(credential, target, prepared.pullNumber, applied);
  },
);

const commentEdge = descriptor(
  "github_comment_pull_request",
  "Comment on a GitHub pull request: a general timeline comment, or a reply to an existing review comment.",
  {
    number: numberProperty,
    body: { type: "string", description: "Comment text (Markdown)." },
    replyToCommentId: {
      type: "string",
      description:
        "Reply to this review comment id (from github_get_pull_request review threads). Omit for a general timeline comment.",
    },
  },
  ["number", "body"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config) => ({
        prepare: async () =>
          cardBody(
            "comment",
            target,
            prepareComment(
              params as {
                number: number;
                body: string;
                replyToCommentId?: string;
              },
            ),
          ),
        apply: (body: GithubPullRequestApprovalBody, signal) =>
          applyComment(githubPullRequestPort(config, target, {}, signal), body),
      }),
    );
    return answer(credential, target, prepared.pullNumber, applied);
  },
);

const resolveEdge = descriptor(
  "github_resolve_review_thread",
  "Resolve or reopen a GitHub pull-request review thread. Read github_get_pull_request with includeReviewThreads for its GraphQL thread id, not a comment id.",
  {
    number: numberProperty,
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
  ["number", "threadId", "resolved"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config) => ({
        prepare: (signal) =>
          prepareGithubResolveThread(
            config,
            target,
            params as { number: number; threadId: string; resolved: boolean },
            signal,
          ),
        apply: (thread, signal) =>
          applyGithubResolveThread(config, target, thread, signal),
      }),
    );
    return answer(credential, target, prepared.pullNumber, applied, {
      resolved: prepared.resolved,
    });
  },
);

const loginsProperty = (description: string) =>
  ({ type: "array", items: { type: "string" }, description }) as const;

const assignEdge = descriptor(
  "github_assign_pull_request",
  "Change who is on a GitHub pull request: request or cancel REVIEWS from users and org teams, and add or remove ASSIGNEES. Reviewers and assignees are independent — asking someone to review does not assign the PR to them, so pick the list the user meant. Omitted lists are left untouched.",
  {
    number: numberProperty,
    addReviewers: loginsProperty(
      "Logins to request a review from. Only the exact string '@me' means the authenticated GitHub user; a bare 'me' is the account of that name. GitHub rejects the pull request's own author.",
    ),
    removeReviewers: loginsProperty(
      "Logins whose pending review request is cancelled. Does not remove a review already submitted.",
    ),
    addReviewerTeams: loginsProperty(
      "Org team slugs to request a review from, e.g. 'platform'.",
    ),
    removeReviewerTeams: loginsProperty(
      "Org team slugs whose review request is cancelled.",
    ),
    addAssignees: loginsProperty(
      "Logins to assign the pull request to (who OWNS the work). Only the exact string '@me' means the authenticated GitHub user. GitHub silently ignores a login without push access to the repo.",
    ),
    removeAssignees: loginsProperty(
      "Logins to unassign from the pull request.",
    ),
  },
  ["number"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config, describe) => ({
        prepare: async (signal) =>
          cardBody(
            "assign",
            target,
            (
              await prepareAssign(
                params as Parameters<typeof prepareAssign>[0],
                {
                  resolveSelf: () => resolveAuthenticatedLogin(config, signal),
                },
              )
            ).fields,
          ),
        apply: (body, signal, stopBefore) => {
          const hooks = applyHooks(
            config,
            target,
            describe,
            signal,
            stopBefore,
          );
          return applyAssign(
            githubPullRequestPort(config, target, hooks, signal),
            body,
            hooks,
          );
        },
      }),
    );
    return answer(credential, target, prepared.pullNumber, applied);
  },
);

const closeEdge = descriptor(
  "github_close_pull_request",
  "Close an open GitHub pull request WITHOUT merging: optionally post a comment first and delete the head branch after. The call reads the pull request's head first and closes only while it is still open at that commit. The answer's closed, commentPosted and branchDeleted say what happened.",
  {
    number: numberProperty,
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
  ["number"],
  async (params, ctx, target) => {
    const { credential, prepared, applied } = await runGithubWrite(
      ctx,
      target,
      (config, describe) => ({
        prepare: (signal) =>
          prepareClose(
            githubPullRequestPort(config, target, {}, signal),
            params as {
              number: number;
              comment?: string;
              deleteBranch?: boolean;
            },
          ),
        apply: (close, signal, stopBefore) => {
          const port = githubPullRequestPort(
            config,
            target,
            applyHooks(config, target, describe, signal, stopBefore),
            signal,
          );
          return applyClose(
            port,
            close,
            `${port.repoWebUrl}/pull/${close.pullNumber}`,
          );
        },
      }),
    );
    const { closed, commentPosted, branchDeleted } = applied.close;
    return answer(credential, target, prepared.pullNumber, applied, {
      closed,
      commentPosted,
      ...(branchDeleted !== undefined ? { branchDeleted } : {}),
    });
  },
);

/** In Pandeck's catalog order. */
export const GITHUB_PULL_REQUEST_WRITES: readonly GithubToolDescriptor[] = [
  createEdge,
  editEdge,
  readyEdge,
  reviewEdge,
  commentEdge,
  resolveEdge,
  assignEdge,
  closeEdge,
];

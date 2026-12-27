import {
  GITHUB_ACTIONS_RUN_ID_MAX,
  GITHUB_ACTIONS_WORKFLOW_EVENTS,
  githubActionsRunLocator,
  isGithubActionsWorkflowFile,
  GITHUB_CI_WATCH_EVENTS,
  GITHUB_COMMENT_AUTHORS,
  GITHUB_ISSUE_WATCH_EVENTS,
  GITHUB_REVIEW_REQUEST_RECIPIENTS,
  GITHUB_WATCH_LOGIN,
  GITHUB_REVIEW_WATCH_EVENTS,
  GITHUB_WATCH_EVENTS,
  githubWatchRepo,
  githubWatchSha,
  githubIssueWatchStartAllowed,
  githubWatchStartAllowed,
  GITHUB_GRAPHQL_INT_MAX,
  GITHUB_THREAD_PULL_NUMBER_MAX,
  isGithubIssueWatchNumber,
  isGithubThreadPullNumber,
  isGithubThreadResolutionPullNumber,
  isGithubWatchLogin,
  isGithubWatchNumber,
  SLACK_CHANNEL_ID,
  SLACK_TS,
  SLACK_USER_ID,
  type WatchDetail,
  type WatchEdit,
} from "@assistant/shared/watches";
import {
  effectiveWatchState,
  isGithubIssueCommentWatch,
  isGithubIssueWatch,
  isGithubReviewRequestWatch,
  isGithubActionsRunWatch,
  isGithubActionsWorkflowWatch,
  isGmailWatch,
  isGithubPullRequestCommentWatch,
  isGithubThreadResolutionWatch,
  sessionBoundTargetAgrees,
  watchStore,
  type WatchRecord,
} from "../db/watchStore.ts";
import { defineAgentTool, type ToolResult } from "../mcp/tool.ts";
import { approvalCardReference } from "../pendingApprovals.ts";
import type { AgentWatchOperation } from "../watches/watchChangeApproval.ts";
import {
  publicThreadReplyLocator,
  publicThreadReplySettings,
} from "../watches/watchGithubThreadReplies.ts";
import {
  publicThreadResolutionLocator,
  publicThreadResolutionProgress,
} from "../watches/watchGithubThreadResolution.ts";
import {
  publicPullRequestCommentLocator,
  publicPullRequestCommentProgress,
} from "../watches/watchGithubPullRequestComments.ts";
import {
  publicIssueProgress,
  publicIssueSource,
} from "../watches/watchGithubIssueState.ts";
import {
  publicIssueCommentLocator,
  publicIssueCommentProgress,
} from "../watches/watchGithubIssueComments.ts";
import {
  publicReviewRequestProgress,
  publicReviewRequestSource,
} from "../watches/watchGithubReviewRequests.ts";
import {
  publicActionsRunProgress,
  publicActionsRunSettings,
  publicActionsRunSource,
} from "../watches/watchGithubActionsRun.ts";
import {
  publicActionsWorkflowProgress,
  publicActionsWorkflowSettings,
  publicActionsWorkflowSource,
} from "../watches/watchGithubActionsWorkflow.ts";
import {
  publicGmailProgress,
  publicGmailSettings,
  publicGmailSource,
} from "../watches/watchGmailState.ts";

const WATCH_ID = /^[a-f\d-]{36}$/;
const STATES = ["active", "paused", "completed", "expired"] as const;
const FREQUENCIES = ["once", "continuous"] as const;
const MAX_RESULTS = 50;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a Watch request object.");
  return value as Record<string, unknown>;
}

function exact(fields: Record<string, unknown>, allowed: readonly string[]) {
  const extra = Object.keys(fields).find((key) => !allowed.includes(key));
  if (extra !== undefined) throw new Error(`Unexpected Watch field: ${extra}.`);
}

function text(value: unknown, key: string, max: number): string {
  if (typeof value !== "string" || value.length > max || !value.trim())
    throw new Error(
      `${key} must be a non-empty string of at most ${max} characters.`,
    );
  return value;
}

function integer(
  value: unknown,
  key: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new Error(`${key} must be a whole number from ${min} to ${max}.`);
  return value;
}

function oneOf<T extends string>(
  value: unknown,
  key: string,
  values: readonly T[],
): T {
  const found = values.find((item) => item === value);
  if (found === undefined)
    throw new Error(`${key} must be ${values.join(" or ")}.`);
  return found;
}

function watchId(value: unknown): string {
  if (typeof value !== "string" || !WATCH_ID.test(value))
    throw new Error("Invalid Watch ID.");
  return value;
}

function compact(details: unknown): ToolResult {
  return {
    details,
    content: [{ type: "text", text: JSON.stringify(details) }],
  };
}

const idSchema = {
  type: "string",
  pattern: WATCH_ID.source,
  description: "Watch ID returned by watch_read.",
};
const versionSchema = {
  type: "integer",
  minimum: 0,
  description: "The Watch's version returned by watch_read.",
};
const targetSchema = {
  type: "string",
  minLength: 1,
  maxLength: 200,
  description: "An existing visible session ID. Defaults to this session.",
};
const editFields = {
  name: { type: "string", minLength: 1, maxLength: 120 },
  prompt: {
    type: "string",
    minLength: 1,
    maxLength: 8000,
    description: "A self-contained prompt to send when the Watch matches.",
  },
  frequency: { type: "string", enum: FREQUENCIES },
  expiresAtMs: {
    type: "integer",
    minimum: 1,
    description: "Expiry as a Unix timestamp in milliseconds, within one year.",
  },
};
const createFields = {
  ...editFields,
  targetSessionId: targetSchema,
  issueKey: {
    type: "string",
    minLength: 1,
    maxLength: 100,
    description: "Issue key on the configured Jira site, such as PROJECT-42.",
  },
  authorAccountId: {
    type: "string",
    minLength: 1,
    maxLength: 128,
    description: "Optional exact Jira author account ID.",
  },
  afterCommentId: {
    type: "string",
    minLength: 1,
    maxLength: 32,
    description:
      "Start after this numeric Jira comment ID, or omit to start when the Watch is created.",
  },
};
const slackCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "slackThreadReply" },
  channelId: {
    type: "string",
    pattern: SLACK_CHANNEL_ID.source,
    description:
      "Exact Slack conversation ID of the thread: a channel, private channel or DM (C…, G… or D…).",
  },
  threadTs: {
    type: "string",
    pattern: SLACK_TS.source,
    description:
      "The thread root message's exact ts string with six fractional digits, such as 1717426730.000100.",
  },
  actorUserId: {
    type: "string",
    pattern: SLACK_USER_ID.source,
    description:
      "Optional exact Slack user ID (U… or W…) whose replies match. Never the connected account.",
  },
  start: {
    type: "string",
    enum: ["now", "afterRoot"],
    default: "now",
    description:
      "now: only replies after the Watch is created. afterRoot: replies already in the thread match too.",
  },
};
/**
 * `githubWatchRepo`'s grammar as a schema pattern, so the published review
 * variant refuses what the runtime refuses: one slash, an owner, and a
 * repository name that is neither `.` nor `..`. No lookahead, for any
 * harness's validator.
 */
const GITHUB_REPO_PATTERN =
  "^[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}|\\.[A-Za-z0-9_-][A-Za-z0-9._-]{0,98}|\\.\\.[A-Za-z0-9._-]{1,98})$";
const githubCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubPullRequestState" },
  repo: {
    type: "string",
    minLength: 3,
    maxLength: 140,
    description: "The pull request's GitHub.com base repository as owner/repo.",
  },
  number: { type: "integer", minimum: 1, description: "Pull request number." },
  event: {
    type: "string",
    enum: GITHUB_WATCH_EVENTS,
    description:
      "merged; closed (without merging); reopened (after a close the Watch saw); headChanged (a check sees another head commit than the check before, after a push or force-push; who pushed is unknown); conflict (two checks in a row see a merge conflict at the same head and base branch, after one saw none). Checked about every 5 minutes, so changes undone between checks can be missed. A merge ends the Watch; a close also ends headChanged and conflict.",
  },
  start: {
    type: "string",
    enum: ["now", "includeCurrent"],
    default: "now",
    description:
      "now: only changes after creation. includeCurrent: an already merged or closed pull request matches at once; only for merged and closed.",
  },
};
const githubCiCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubCi" },
  repo: githubCreateFields.repo,
  number: {
    type: "integer",
    minimum: 1,
    description:
      "Follow this open pull request's head, re-read at every check, including later pushes. Give number or sha, not both. A merge or close ends the Watch.",
  },
  sha: {
    type: "string",
    pattern: "^[0-9a-fA-F]{40}$",
    description:
      "Stay on this full 40-character commit SHA, whatever is pushed later.",
  },
  event: {
    type: "string",
    enum: GITHUB_CI_WATCH_EVENTS,
    description:
      "The latest check runs and statuses at the commit. failed: first visible failure, even while others run. completed: all finished. succeeded: all finished, none failed. Skipped and neutral pass; cancelled, timed out, stale and action required fail. Checked about every 5 minutes, so a short outcome can be missed.",
  },
  start: {
    type: "string",
    enum: ["now", "includeCurrent"],
    default: "now",
    description:
      "now: only outcomes after creation. includeCurrent: an outcome already showing matches at once.",
  },
};
const githubReviewCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubPullRequestReview" },
  repo: { ...githubCreateFields.repo, pattern: GITHUB_REPO_PATTERN },
  number: {
    type: "integer",
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    description: "Number of an open pull request.",
  },
  event: {
    type: "string",
    enum: GITHUB_REVIEW_WATCH_EVENTS,
    description:
      "A review first seen at a check, submitted by another account than the connected one. submitted: an approval, a change request, or a comment review with a written summary; inline-only comments never count. approved; changesRequested. Checked about every 5 minutes. After a merge or close, one final check runs, then the Watch ends.",
  },
  start: {
    type: "string",
    enum: ["now"],
    default: "now",
    description: "now: reviews already on the pull request never count.",
  },
};
const githubThreadReplyCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubReviewThreadReply" },
  repo: githubReviewCreateFields.repo,
  number: {
    type: "integer",
    minimum: 1,
    maximum: GITHUB_THREAD_PULL_NUMBER_MAX,
    description: "Number of an open pull request.",
  },
  rootCommentId: {
    type: "integer",
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    description:
      "ID of the discussion's original inline review comment (the r… in its #discussion_r… link), never a reply's. Only direct replies to it by another account than the connected one, first seen at a check, count. Checked about every 5 minutes. After a merge or close, one final check runs, then the Watch ends.",
  },
  start: {
    type: "string",
    enum: ["now"],
    default: "now",
    description: "now: replies already in the discussion never count.",
  },
};
const githubThreadResolvedCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubReviewThreadResolved" },
  repo: githubReviewCreateFields.repo,
  number: {
    type: "integer",
    minimum: 1,
    maximum: GITHUB_GRAPHQL_INT_MAX,
    description: "Number of an open pull request.",
  },
  rootCommentId: {
    type: "integer",
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    description:
      "ID of the discussion's original inline review comment (the r… in its #discussion_r… link), never a reply's. Matches when a check sees the discussion resolved, by anyone, after a check saw it unresolved; continuous matches again after one sees it reopened. Checked about every 5 minutes, so a resolve undone in between can be missed. After a merge or close, one final check runs, then the Watch ends.",
  },
  start: {
    type: "string",
    enum: ["now"],
    default: "now",
    description: "now: a discussion already resolved never counts.",
  },
};
const githubPullRequestCommentCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubPullRequestComment" },
  repo: githubReviewCreateFields.repo,
  number: {
    type: "integer",
    minimum: 1,
    maximum: GITHUB_GRAPHQL_INT_MAX,
    description:
      "Number of an open pull request. Only its general conversation comments count, never inline review comments or review summaries. Checked about every 5 minutes. After a merge or close, one final check runs, then the Watch ends.",
  },
  authors: {
    type: "string",
    enum: GITHUB_COMMENT_AUTHORS,
    description:
      "Whose new comments count. all: everyone's, the connected account's own included, so a reply posted for this Watch can match a continuous Watch again. bots: only authors GitHub itself classifies as bots, never by name. user: only the account authorLogin names at setup, even if it is renamed later.",
  },
  authorLogin: {
    type: "string",
    pattern: GITHUB_WATCH_LOGIN.source,
    description:
      "Only with authors user: a GitHub username without @, never the connected account. Looked up once at setup, never again.",
  },
  start: {
    type: "string",
    enum: ["now"],
    default: "now",
    description: "now: comments already on the pull request never count.",
  },
};
const githubIssueCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubIssueState" },
  repo: githubReviewCreateFields.repo,
  number: {
    type: "integer",
    minimum: 1,
    maximum: GITHUB_GRAPHQL_INT_MAX,
    description:
      "Number of an issue, never a pull request: a pull request's number is refused. Checked about every 5 minutes, so a close undone before the next check, or a reopen closed again, is missed.",
  },
  event: {
    type: "string",
    enum: GITHUB_ISSUE_WATCH_EVENTS,
    description:
      "closed: a check sees the issue closed, by anyone, after a check saw it open. reopened: a check sees it open after a check saw it closed. Continuous matches each such change; the issue's comments never count.",
  },
  start: {
    type: "string",
    enum: ["now", "includeCurrent"],
    default: "now",
    description:
      "now: only a change after setup counts. includeCurrent: only with closed; an issue already closed at setup matches once right away.",
  },
};
const githubIssueCommentCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubIssueComment" },
  repo: githubReviewCreateFields.repo,
  number: {
    type: "integer",
    minimum: 1,
    maximum: GITHUB_GRAPHQL_INT_MAX,
    description:
      "Number of an issue, never a pull request: a pull request's number is refused. Open or closed: a closed issue stays watched, and closing or reopening it never matches. Checked about every 5 minutes.",
  },
  authors: githubPullRequestCommentCreateFields.authors,
  authorLogin: githubPullRequestCommentCreateFields.authorLogin,
  start: {
    type: "string",
    enum: ["now"],
    default: "now",
    description: "now: comments already on the issue never count.",
  },
};
const githubReviewRequestCreateFields = {
  ...editFields,
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubReviewRequest" },
  repo: githubReviewCreateFields.repo,
  recipient: {
    type: "string",
    enum: GITHUB_REVIEW_REQUEST_RECIPIENTS,
    description:
      "Whose review requests on the repository's open pull requests, drafts included, count. me: requests naming the connected account. teams: requests naming a team GitHub shows it as a member of (at most 99 visible teams). both: either. Requests already pending at setup match right away; a request matches again only after a check saw it gone. Checked about every 5 minutes; a repository with more than 1,000 open pull requests can't be watched.",
  },
};
const githubActionsRunCreateFields = {
  ...editFields,
  frequency: { type: "string", const: "once" },
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubActionsRun" },
  url: {
    type: "string",
    maxLength: 300,
    description:
      "The run's link exactly as GitHub shows it, https://github.com/owner/repo/actions/runs/123, or repo and runId instead, never both. Prompts once when a check sees the run completed, whatever its conclusion, right away if it already is. Checked about every 5 minutes.",
  },
  repo: githubReviewCreateFields.repo,
  runId: {
    type: "integer",
    minimum: 1,
    maximum: GITHUB_ACTIONS_RUN_ID_MAX,
  },
};
const githubActionsWorkflowCreateFields = {
  ...editFields,
  frequency: {
    type: "string",
    enum: FREQUENCIES,
    description:
      "once: prompts for the lowest-numbered matching run of the first check that finds any, then ends. continuous: prompts once per check that finds matches, counting all of them and naming up to three.",
  },
  targetSessionId: targetSchema,
  source: { type: "string", const: "githubActionsWorkflow" },
  repo: githubReviewCreateFields.repo,
  workflowFile: {
    type: "string",
    minLength: 5,
    maxLength: 96,
    description:
      "The workflow's file name in .github/workflows, ending .yml or .yaml, like deploy.yml: never a path, link or display name.",
  },
  event: {
    type: "string",
    enum: GITHUB_ACTIONS_WORKFLOW_EVENTS,
    description:
      "failures: an attempt concluding failure, timed_out or startup_failure. completed: any conclusion, cancelled and skipped included. Setup is silent: attempts already finished never match, and unfinished runs among the newest 100 are followed. Later checks read the newest 100 runs and page deeper for new runs back to the last checkpoint and for followed unfinished runs, at most 1,000 runs. A rerun of a run last seen finished is picked up only within the newest 100; once followed, a run's latest attempt matches when it finishes, even deeper or after a newer attempt replaced it. GitHub can replace attempts between checks, so some can be missed. Checked about every 5 minutes.",
  },
};
const gmailCreateFields = {
  ...editFields,
  frequency: {
    type: "string",
    enum: FREQUENCIES,
    description:
      "once: prompts for the first check that finds a new qualifying message, then ends. continuous: prompts once per check that finds any, counting all of them.",
  },
  targetSessionId: targetSchema,
  source: { type: "string", const: "gmailThreadReply" },
  threadId: {
    type: "string",
    minLength: 1,
    maxLength: 256,
    description:
      "The exact Gmail API thread ID on the connected Google account (letters, digits, - or _), never a link or search. Setup is silent: messages already in the thread never match. Drafts, sent, spam and trash never count; archived replies do. Checked about every 3 minutes, at most 1,000 messages over the Watch's life.",
  },
  senderEmail: {
    type: "string",
    minLength: 1,
    maxLength: 320,
    description:
      "Optional single email address the From header must name. From is not proof of who sent a message. Omit to count every qualifying message.",
  },
};
const readFields = {
  id: idSchema,
  targetSessionId: targetSchema,
  state: { type: "string", enum: STATES },
  maxResults: {
    type: "integer",
    minimum: 1,
    maximum: MAX_RESULTS,
    default: 20,
  },
};

function slackId(value: unknown, key: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value))
    throw new Error(`${key} must match ${pattern.source}.`);
  return value;
}

function createSettings(caller: string, fields: Record<string, unknown>) {
  const target = fields.targetSessionId;
  const expiry = fields.expiresAtMs;
  return {
    kind: "create" as const,
    sessionId:
      target === undefined ? caller : text(target, "targetSessionId", 200),
    name: text(fields.name, "name", 120),
    prompt: text(fields.prompt, "prompt", 8000),
    frequency: oneOf(fields.frequency, "frequency", FREQUENCIES),
    ...(expiry === undefined
      ? {}
      : { expiresAtMs: integer(expiry, "expiresAtMs", 1) }),
  };
}

function createRequest(
  caller: string,
  fields: Record<string, unknown>,
): AgentWatchOperation {
  if (fields.source === "githubCi") {
    exact(fields, ["operation", ...Object.keys(githubCiCreateFields)]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if ((fields.number === undefined) === (fields.sha === undefined))
      throw new Error("Give exactly one of number or sha.");
    if (fields.number !== undefined && !isGithubWatchNumber(fields.number))
      throw new Error("number must be a positive whole number.");
    const sha =
      fields.sha === undefined ? undefined : githubWatchSha(fields.sha);
    if (fields.sha !== undefined && sha === undefined)
      throw new Error("sha must be a full 40-character commit SHA.");
    const event = oneOf(fields.event, "event", GITHUB_CI_WATCH_EVENTS);
    const start =
      fields.start === undefined
        ? "now"
        : oneOf(fields.start, "start", ["now", "includeCurrent"] as const);
    const settings = {
      ...createSettings(caller, fields),
      source: "githubCi" as const,
      repo: fields.repo as string,
      event,
      start,
    };
    return {
      operation: "create",
      command:
        sha !== undefined
          ? { ...settings, sha }
          : { ...settings, number: fields.number as number },
    };
  }
  if (fields.source === "githubReviewRequest") {
    exact(fields, [
      "operation",
      ...Object.keys(githubReviewRequestCreateFields),
    ]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "githubReviewRequest",
        repo: fields.repo as string,
        recipient: oneOf(
          fields.recipient,
          "recipient",
          GITHUB_REVIEW_REQUEST_RECIPIENTS,
        ),
        // The one start: requests pending at setup count.
        start: "includeCurrent",
      },
    };
  }
  if (fields.source === "gmailThreadReply") {
    exact(fields, ["operation", ...Object.keys(gmailCreateFields)]);
    // Passed as given: the create trims outer spaces and refuses anything
    // else that isn't one exact thread ID or sender address.
    if (typeof fields.threadId !== "string" || fields.threadId.length > 256)
      throw new Error("threadId must be a Gmail thread ID.");
    const sender = fields.senderEmail;
    if (
      sender !== undefined &&
      (typeof sender !== "string" || sender.length > 320)
    )
      throw new Error("senderEmail must be one email address.");
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "gmailThreadReply",
        threadId: fields.threadId,
        ...(sender === undefined ? {} : { senderEmail: sender }),
      },
    };
  }
  if (fields.source === "githubActionsWorkflow") {
    exact(fields, [
      "operation",
      ...Object.keys(githubActionsWorkflowCreateFields),
    ]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if (!isGithubActionsWorkflowFile(fields.workflowFile))
      throw new Error(
        "workflowFile must be a file name in .github/workflows ending .yml or .yaml, like deploy.yml.",
      );
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "githubActionsWorkflow",
        repo: fields.repo as string,
        workflowFile: fields.workflowFile,
        event: oneOf(fields.event, "event", GITHUB_ACTIONS_WORKFLOW_EVENTS),
      },
    };
  }
  if (fields.source === "githubActionsRun") {
    exact(fields, ["operation", ...Object.keys(githubActionsRunCreateFields)]);
    if (fields.frequency !== "once")
      throw new Error("frequency must be once for an Actions run Watch.");
    const locator = githubActionsRunLocator(fields);
    if (!locator)
      throw new Error(
        "Give url as https://github.com/owner/repo/actions/runs/ID, or repo and runId, not both.",
      );
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        frequency: "once",
        source: "githubActionsRun",
        ...locator,
      },
    };
  }
  if (fields.source === "githubIssueState") {
    exact(fields, ["operation", ...Object.keys(githubIssueCreateFields)]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if (!isGithubIssueWatchNumber(fields.number))
      throw new Error(
        "number must be a positive whole number of at most 2147483647.",
      );
    const event = oneOf(fields.event, "event", GITHUB_ISSUE_WATCH_EVENTS);
    const start =
      fields.start === undefined
        ? "now"
        : oneOf(fields.start, "start", ["now", "includeCurrent"] as const);
    if (!githubIssueWatchStartAllowed(event, start))
      throw new Error("start includeCurrent is only for event closed.");
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "githubIssueState",
        repo: fields.repo as string,
        number: fields.number,
        event,
        start,
      },
    };
  }
  if (
    fields.source === "githubPullRequestComment" ||
    fields.source === "githubIssueComment"
  ) {
    const issue = fields.source === "githubIssueComment";
    exact(fields, [
      "operation",
      ...Object.keys(
        issue
          ? githubIssueCommentCreateFields
          : githubPullRequestCommentCreateFields,
      ),
    ]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if (
      issue
        ? !isGithubIssueWatchNumber(fields.number)
        : !isGithubThreadResolutionPullNumber(fields.number)
    )
      throw new Error(
        "number must be a positive whole number of at most 2147483647.",
      );
    const authors = oneOf(fields.authors, "authors", GITHUB_COMMENT_AUTHORS);
    if (authors !== "user" && fields.authorLogin !== undefined)
      throw new Error("authorLogin is only for authors user.");
    if (authors === "user" && !isGithubWatchLogin(fields.authorLogin))
      throw new Error("authorLogin must be a GitHub username without @.");
    const start =
      fields.start === undefined
        ? "now"
        : oneOf(fields.start, "start", ["now"] as const);
    const settings = {
      ...createSettings(caller, fields),
      source: issue
        ? ("githubIssueComment" as const)
        : ("githubPullRequestComment" as const),
      repo: fields.repo as string,
      number: fields.number as number,
      start,
    };
    return {
      operation: "create",
      command:
        authors === "user"
          ? { ...settings, authors, authorLogin: fields.authorLogin as string }
          : { ...settings, authors },
    };
  }
  if (fields.source === "githubReviewThreadResolved") {
    exact(fields, [
      "operation",
      ...Object.keys(githubThreadResolvedCreateFields),
    ]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if (!isGithubThreadResolutionPullNumber(fields.number))
      throw new Error(
        "number must be a positive whole number of at most 2147483647.",
      );
    if (!isGithubWatchNumber(fields.rootCommentId))
      throw new Error("rootCommentId must be a positive whole number.");
    const start =
      fields.start === undefined
        ? "now"
        : oneOf(fields.start, "start", ["now"] as const);
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "githubReviewThreadResolved",
        repo: fields.repo as string,
        number: fields.number,
        rootCommentId: fields.rootCommentId,
        start,
      },
    };
  }
  if (fields.source === "githubReviewThreadReply") {
    exact(fields, ["operation", ...Object.keys(githubThreadReplyCreateFields)]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if (!isGithubThreadPullNumber(fields.number))
      throw new Error(
        "number must be a positive whole number of at most 12 digits.",
      );
    if (!isGithubWatchNumber(fields.rootCommentId))
      throw new Error("rootCommentId must be a positive whole number.");
    const start =
      fields.start === undefined
        ? "now"
        : oneOf(fields.start, "start", ["now"] as const);
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "githubReviewThreadReply",
        repo: fields.repo as string,
        number: fields.number,
        rootCommentId: fields.rootCommentId,
        start,
      },
    };
  }
  if (fields.source === "githubPullRequestReview") {
    exact(fields, ["operation", ...Object.keys(githubReviewCreateFields)]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if (!isGithubWatchNumber(fields.number))
      throw new Error("number must be a positive whole number.");
    const event = oneOf(fields.event, "event", GITHUB_REVIEW_WATCH_EVENTS);
    const start =
      fields.start === undefined
        ? "now"
        : oneOf(fields.start, "start", ["now"] as const);
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "githubPullRequestReview",
        repo: fields.repo as string,
        number: fields.number,
        event,
        start,
      },
    };
  }
  if (fields.source === "githubPullRequestState") {
    exact(fields, ["operation", ...Object.keys(githubCreateFields)]);
    if (!githubWatchRepo(fields.repo))
      throw new Error("repo must be owner/repo.");
    if (!isGithubWatchNumber(fields.number))
      throw new Error("number must be a positive whole number.");
    const event = oneOf(fields.event, "event", GITHUB_WATCH_EVENTS);
    const start =
      fields.start === undefined
        ? "now"
        : oneOf(fields.start, "start", ["now", "includeCurrent"] as const);
    if (!githubWatchStartAllowed(event, start))
      throw new Error(`start includeCurrent can't be used with ${event}.`);
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "githubPullRequestState",
        repo: fields.repo as string,
        number: fields.number,
        event,
        start,
      },
    };
  }
  if (fields.source !== undefined) {
    oneOf(fields.source, "source", [
      "slackThreadReply",
      "githubPullRequestState",
      "githubCi",
      "githubPullRequestReview",
      "githubReviewThreadReply",
      "githubReviewThreadResolved",
      "githubPullRequestComment",
      "githubIssueState",
      "githubIssueComment",
      "githubReviewRequest",
      "githubActionsRun",
      "githubActionsWorkflow",
    ] as const);
    exact(fields, ["operation", ...Object.keys(slackCreateFields)]);
    const actor = fields.actorUserId;
    return {
      operation: "create",
      command: {
        ...createSettings(caller, fields),
        source: "slackThreadReply",
        channelId: slackId(fields.channelId, "channelId", SLACK_CHANNEL_ID),
        threadTs: slackId(fields.threadTs, "threadTs", SLACK_TS),
        ...(actor === undefined
          ? {}
          : { actorUserId: slackId(actor, "actorUserId", SLACK_USER_ID) }),
        start:
          fields.start === undefined
            ? "now"
            : oneOf(fields.start, "start", ["now", "afterRoot"] as const),
      },
    };
  }
  exact(fields, ["operation", ...Object.keys(createFields)]);
  const author = fields.authorAccountId;
  const anchor = fields.afterCommentId;
  return {
    operation: "create",
    command: {
      ...createSettings(caller, fields),
      issueKey: text(fields.issueKey, "issueKey", 100),
      ...(author === undefined
        ? {}
        : { authorAccountId: text(author, "authorAccountId", 128) }),
      ...(anchor === undefined
        ? {}
        : { afterCommentId: text(anchor, "afterCommentId", 32) }),
    },
  };
}

function editRequest(fields: unknown): WatchEdit {
  const edit = object(fields);
  exact(edit, Object.keys(editFields));
  if (!Object.keys(edit).length)
    throw new Error("Supply at least one setting to edit.");
  const { name, prompt, frequency, expiresAtMs } = edit;
  return {
    ...(name === undefined ? {} : { name: text(name, "name", 120) }),
    ...(prompt === undefined ? {} : { prompt: text(prompt, "prompt", 8000) }),
    ...(frequency === undefined
      ? {}
      : { frequency: oneOf(frequency, "frequency", FREQUENCIES) }),
    ...(expiresAtMs === undefined
      ? {}
      : {
          expiresAtMs:
            expiresAtMs === null
              ? null
              : integer(expiresAtMs, "expiresAtMs", 1),
        }),
  };
}

function request(
  caller: string,
  args: Record<string, unknown>,
): AgentWatchOperation {
  exact(args, ["request"]);
  const fields = object(args.request);
  const operation = oneOf(fields.operation, "operation", [
    "create",
    "update",
    "pause",
    "resume",
    "delete",
  ] as const);
  if (operation === "create") return createRequest(caller, fields);
  if (operation === "update") {
    exact(fields, ["operation", "id", "version", "edit"]);
    return {
      operation,
      id: watchId(fields.id),
      version: integer(fields.version, "version", 0),
      edit: editRequest(fields.edit),
    };
  }
  exact(fields, ["operation", "id", "version"]);
  return {
    operation,
    id: watchId(fields.id),
    version: integer(fields.version, "version", 0),
  };
}

function variant(
  operation: string,
  fields: Record<string, unknown>,
  required: string[],
) {
  return {
    type: "object",
    additionalProperties: false,
    properties: { operation: { type: "string", const: operation }, ...fields },
    required: ["operation", ...required],
  };
}

/** A listed Watch's settings: never its prompt. */
function listedSettings({
  name,
  frequency,
  expiresAtMs,
}: Pick<WatchDetail, "name" | "frequency" | "expiresAtMs">) {
  return { name, frequency, expiresAtMs };
}

/**
 * A listed Watch's last check and delivery status: a discussion resolution,
 * pull request comment, issue or issue comment Watch's only as checked
 * scalars, whatever a restore left in its progress.
 */
function listedProgress(row: WatchRecord) {
  const { lastCheckedAtMs, checkError, delivery } =
    isGithubThreadResolutionWatch(row)
      ? publicThreadResolutionProgress(row)
      : isGithubPullRequestCommentWatch(row)
        ? publicPullRequestCommentProgress(row)
        : isGithubIssueWatch(row)
          ? publicIssueProgress(row)
          : isGithubIssueCommentWatch(row)
            ? publicIssueCommentProgress(row)
            : isGithubReviewRequestWatch(row)
              ? publicReviewRequestProgress(row)
              : isGithubActionsRunWatch(row)
                ? publicActionsRunProgress(row)
                : isGithubActionsWorkflowWatch(row)
                  ? publicActionsWorkflowProgress(row)
                  : isGmailWatch(row)
                    ? publicGmailProgress(row)
                    : row.progress;
  return {
    lastCheckedAtMs,
    checkFailed: checkError !== undefined,
    delivery: delivery?.state,
  };
}

function historyOf(detail: WatchDetail) {
  return detail.history.map(({ delivery, ...match }) => ({
    ...match,
    ...(delivery
      ? { delivery: { state: delivery.state, atMs: delivery.atMs } }
      : {}),
  }));
}

const read = defineAgentTool({
  name: "watch_read",
  label: "Watches: Read",
  description:
    "List Watches for this session or one named visible target, or read a Watch by ID with its prompt, source settings, version and bounded match history. Do not combine an ID with list filters.",
  searchHint:
    "watch Jira comments Slack thread replies GitHub pull request events CI pending prompt list inspect",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: readFields,
  },
  async execute(params, ctx) {
    exact(params, Object.keys(readFields));
    const { watchAgentCaller, agentWatchTarget, assertAgentWatch } =
      await import("../watches/watchAgentAuthority.ts");
    const caller = watchAgentCaller(ctx.session.sessionId);
    const now = Date.now();
    if (params.id !== undefined) {
      exact(params, ["id"]);
      const id = watchId(params.id);
      const row = watchStore.get(id);
      if (!row) throw new Error("Watch not found.");
      assertAgentWatch(caller, row);
      const detail = watchStore.detail(id)!;
      return compact({
        ...detail,
        history: historyOf(detail),
        sessionId: row.sessionId,
        state: effectiveWatchState(row, now),
      });
    }
    const sessionId =
      params.targetSessionId === undefined
        ? caller.id
        : text(params.targetSessionId, "targetSessionId", 200);
    agentWatchTarget(caller, sessionId);
    const max =
      params.maxResults === undefined
        ? 20
        : integer(params.maxResults, "maxResults", 1, MAX_RESULTS);
    const state =
      params.state === undefined
        ? undefined
        : oneOf(params.state, "state", STATES);
    // Before any filter or limit: a Watch it may not see counts nowhere.
    const matches = watchStore
      .forSession(sessionId)
      .filter(sessionBoundTargetAgrees)
      .map((row) => ({ ...row, state: effectiveWatchState(row, now) }))
      .filter((row) => state === undefined || row.state === state);
    const watches = matches.slice(0, max).map((row) => {
      const { id, version, state, definition } = row;
      return {
        id,
        version,
        state,
        // A review discussion, discussion resolution, pull request comment,
        // issue or issue comment Watch shows only rebuilt scalars, a comment
        // Watch never its author filter or username, an issue Watch never
        // its pin.
        ...(definition.source.kind === "githubReviewThreadReply" ||
        definition.source.kind === "githubReviewThreadResolved" ||
        definition.source.kind === "githubPullRequestComment" ||
        definition.source.kind === "githubIssueState" ||
        definition.source.kind === "githubIssueComment" ||
        definition.source.kind === "githubReviewRequest"
          ? listedSettings(publicThreadReplySettings(definition))
          : definition.source.kind === "githubActionsRun"
            ? listedSettings(publicActionsRunSettings(definition))
            : definition.source.kind === "githubActionsWorkflow"
              ? listedSettings(publicActionsWorkflowSettings(definition))
              : definition.source.kind === "gmailThreadReply"
                ? listedSettings(publicGmailSettings(definition))
                : {
                    name: definition.name,
                    frequency: definition.frequency,
                    expiresAtMs: definition.expiresAtMs,
                  }),
        source:
          definition.source.kind === "jiraComment"
            ? {
                kind: definition.source.kind,
                site: definition.source.site,
                issueKey: definition.source.issueKey,
              }
            : definition.source.kind === "slackThreadReply"
              ? {
                  kind: definition.source.kind,
                  channelId: definition.source.channelId,
                  threadTs: definition.source.threadTs,
                }
              : definition.source.kind === "gmailThreadReply"
                ? // Its thread alone, never its sender filter.
                  (({ kind, threadId }) => ({ kind, threadId }))(
                    publicGmailSource(definition.source, false),
                  )
                : definition.source.kind === "githubReviewThreadReply"
                  ? publicThreadReplyLocator(definition.source)
                  : definition.source.kind === "githubReviewThreadResolved"
                    ? publicThreadResolutionLocator(definition.source)
                    : definition.source.kind === "githubPullRequestComment"
                      ? publicPullRequestCommentLocator(definition.source)
                      : definition.source.kind === "githubIssueComment"
                        ? publicIssueCommentLocator(definition.source)
                        : definition.source.kind === "githubActionsRun"
                          ? publicActionsRunSource(definition.source)
                          : definition.source.kind === "githubActionsWorkflow"
                            ? publicActionsWorkflowSource(definition.source)
                            : definition.source.kind === "githubReviewRequest"
                              ? (({ kind, repo, recipient }) => ({
                                  kind,
                                  repo,
                                  recipient,
                                }))(
                                  publicReviewRequestSource(definition.source),
                                )
                              : definition.source.kind === "githubIssueState"
                                ? (({ kind, repo, number, event }) => ({
                                    kind,
                                    repo,
                                    number,
                                    event,
                                  }))(publicIssueSource(definition.source))
                                : definition.source.kind === "githubCi" &&
                                    definition.source.sha !== undefined
                                  ? {
                                      kind: definition.source.kind,
                                      repo: definition.source.repo,
                                      sha: definition.source.sha,
                                      event: definition.source.event,
                                    }
                                  : {
                                      kind: definition.source.kind,
                                      repo: definition.source.repo,
                                      number: definition.source.number,
                                      event: definition.source.event,
                                    },
        ...listedProgress(row),
      };
    });
    return compact({
      sessionId,
      watches,
      count: watches.length,
      truncated: watches.length < matches.length,
    });
  },
});

const manage = defineAgentTool({
  name: "watch_manage",
  label: "Watches: Manage",
  description:
    "Propose one Watch operation: create, update, pause, resume or delete. A Watch watches a Jira issue's comments, with source slackThreadReply an exact Slack thread's replies on the connected personal account, with source githubPullRequestState one GitHub.com pull request's merge, close, reopen, head change or confirmed merge conflict, with source githubCi the CI outcome of an open pull request's head or one commit, with source githubPullRequestReview new reviews on one open GitHub.com pull request, with source githubReviewThreadReply new replies to one inline review discussion there, with source githubReviewThreadResolved that discussion's resolution, with source githubPullRequestComment new general comments there by everyone, bots or one user, with source githubIssueState one GitHub.com issue being closed or reopened, with source githubIssueComment new comments on one GitHub.com issue, open or closed, by everyone, bots or one user, with source githubReviewRequest review requests for the connected account or its teams on one GitHub.com repository's open pull requests, with source githubActionsRun one GitHub.com Actions workflow run finishing, whatever its conclusion, with source githubActionsWorkflow later runs of one GitHub.com repository's workflow file finishing, failures or every completion, or with source gmailThreadReply new messages in one Gmail thread on the connected Google account, optionally from one sender, and prompts an existing session on a match, not on a timer. It never writes to Jira, Slack, GitHub or Gmail. Create defaults to this session. The source, author, user, sender or recipient filter, event and start can't be changed later. Every action makes a card; a matching grant can approve an action for this session, never another target. Read the current version before changing a Watch. End your turn after proposing.",
  searchHint:
    "watch wait for Jira ticket comment Slack thread reply GitHub pull request merged closed reopened push head conflict CI checks failed passed commit review approved changes requested discussion thread reply comment bot issue comments review requested actions workflow run finished build gmail email thread reply event wake notify once continuous",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["request"],
    properties: {
      request: {
        oneOf: [
          variant("create", createFields, [
            "name",
            "prompt",
            "issueKey",
            "frequency",
          ]),
          variant("create", slackCreateFields, [
            "source",
            "name",
            "prompt",
            "channelId",
            "threadTs",
            "frequency",
          ]),
          {
            ...variant("create", githubCreateFields, [
              "source",
              "name",
              "prompt",
              "repo",
              "number",
              "event",
              "frequency",
            ]),
            // includeCurrent only with merged or closed; an omitted start is now.
            anyOf: [
              { properties: { event: { enum: ["merged", "closed"] } } },
              { properties: { start: { const: "now" } } },
            ],
          },
          {
            ...variant("create", githubCiCreateFields, [
              "source",
              "name",
              "prompt",
              "repo",
              "event",
              "frequency",
            ]),
            oneOf: [{ required: ["number"] }, { required: ["sha"] }],
          },
          variant("create", githubReviewCreateFields, [
            "source",
            "name",
            "prompt",
            "repo",
            "number",
            "event",
            "frequency",
          ]),
          variant("create", githubThreadResolvedCreateFields, [
            "source",
            "name",
            "prompt",
            "repo",
            "number",
            "rootCommentId",
            "frequency",
          ]),
          {
            ...variant("create", githubPullRequestCommentCreateFields, [
              "source",
              "name",
              "prompt",
              "repo",
              "number",
              "authors",
              "frequency",
            ]),
            // authors user needs its username, and only it takes one: the
            // pattern needs a character, so maxLength 0 refuses any login.
            anyOf: [
              {
                properties: {
                  authors: { enum: ["all", "bots"] },
                  authorLogin: { maxLength: 0 },
                },
              },
              {
                properties: { authors: { const: "user" } },
                required: ["authorLogin"],
              },
            ],
          },
          {
            ...variant("create", githubIssueCreateFields, [
              "source",
              "name",
              "prompt",
              "repo",
              "number",
              "event",
              "frequency",
            ]),
            // includeCurrent only with closed; an omitted start is now.
            anyOf: [
              { properties: { event: { const: "closed" } } },
              { properties: { start: { const: "now" } } },
            ],
          },
          {
            ...variant("create", githubIssueCommentCreateFields, [
              "source",
              "name",
              "prompt",
              "repo",
              "number",
              "authors",
              "frequency",
            ]),
            // As for pull request comments: authors user needs its username.
            anyOf: [
              {
                properties: {
                  authors: { enum: ["all", "bots"] },
                  authorLogin: { maxLength: 0 },
                },
              },
              {
                properties: { authors: { const: "user" } },
                required: ["authorLogin"],
              },
            ],
          },
          variant("create", githubReviewRequestCreateFields, [
            "source",
            "name",
            "prompt",
            "repo",
            "recipient",
            "frequency",
          ]),
          variant("create", githubActionsRunCreateFields, [
            "source",
            "name",
            "prompt",
            "frequency",
          ]),
          variant("create", gmailCreateFields, [
            "source",
            "name",
            "prompt",
            "threadId",
            "frequency",
          ]),
          variant("create", githubActionsWorkflowCreateFields, [
            "source",
            "name",
            "prompt",
            "repo",
            "workflowFile",
            "event",
            "frequency",
          ]),
          variant("create", githubThreadReplyCreateFields, [
            "source",
            "name",
            "prompt",
            "repo",
            "number",
            "rootCommentId",
            "frequency",
          ]),
          variant(
            "update",
            {
              id: idSchema,
              version: versionSchema,
              edit: {
                type: "object",
                additionalProperties: false,
                minProperties: 1,
                properties: {
                  ...editFields,
                  expiresAtMs: {
                    ...editFields.expiresAtMs,
                    type: ["integer", "null"],
                    description:
                      "Expiry as a Unix timestamp in milliseconds; null clears it.",
                  },
                },
              },
            },
            ["id", "version", "edit"],
          ),
          ...["pause", "resume", "delete"].map((operation) =>
            variant(operation, { id: idSchema, version: versionSchema }, [
              "id",
              "version",
            ]),
          ),
        ],
      },
    },
  },
  async execute(params, ctx) {
    const caller = ctx.session.sessionId;
    const input = request(caller, params);
    const { proposeWatchChange } =
      await import("../watches/watchChangeApproval.ts");
    const card = await proposeWatchChange(
      caller,
      ctx.toolCallId,
      input,
      ctx.signal,
    );
    return {
      ...compact({
        operation: input.operation,
        ...(input.operation === "create" ? {} : { watchId: input.id }),
        approvalCardReference: approvalCardReference(card),
      }),
      terminate: true,
    };
  },
});

export const watchTools = [read, manage];

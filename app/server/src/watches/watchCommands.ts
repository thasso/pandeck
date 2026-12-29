import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  confirmedJiraComment,
  isJiraMutationItemIndex,
} from "@assistant/shared/jiraMutation";
import {
  GITHUB_CI_WATCH_EVENTS,
  GITHUB_ISSUE_WATCH_EVENTS,
  GITHUB_REVIEW_WATCH_EVENTS,
  GITHUB_WATCH_EVENTS,
  githubCiEventHolds,
  githubIssueWatchStartAllowed,
  githubWatchRepo,
  githubWatchSha,
  githubWatchStartAllowed,
  isGithubIssueWatchNumber,
  isGithubPullRequestChangeEvent,
  isGithubThreadPullNumber,
  isGithubThreadResolutionPullNumber,
  isGithubWatchLogin,
  isGithubWatchNumber,
  jiraSiteOf,
  mergedBuildWatchTarget,
  SLACK_CHANNEL_ID,
  SLACK_TS,
  SLACK_USER_ID,
  watchEnded,
  type GithubCiWatchCreate,
  type GithubCiWatchSource,
  type GithubIssueCommentWatchCreate,
  type GithubIssueCommentWatchSource,
  type GithubActionsRunEventRef,
  type GithubActionsRunWatchCreate,
  type GithubActionsRunWatchSource,
  githubActionsRunLocator,
  isGithubActionsWorkflowEvent,
  isGithubActionsWorkflowFile,
  type GithubActionsWorkflowWatchCreate,
  type GithubActionsWorkflowWatchSource,
  type GithubReviewRequestEventRef,
  type GithubReviewRequestWatchCreate,
  type GithubReviewRequestWatchSource,
  type GithubIssueWatchCreate,
  type GithubIssueWatchSource,
  type GithubMergedBuildWatchCreate,
  type GithubPullRequestCommentWatchCreate,
  type GithubPullRequestCommentWatchSource,
  type GithubPullRequestWatchCreate,
  type GithubPullRequestWatchSource,
  type GithubReviewThreadReplyWatchCreate,
  type GithubReviewThreadReplyWatchSource,
  type GithubReviewThreadResolvedWatchCreate,
  type GithubReviewThreadResolvedWatchSource,
  type GithubReviewWatchCreate,
  type GithubReviewWatchSource,
  gmailWatchThreadId,
  type GmailThreadReplyWatchCreate,
  type GmailThreadReplyWatchSource,
  type JiraWatchCreate,
  type MergedBuildWatchTarget,
  type SlackThreadWatchSource,
  type SlackWatchCreate,
  type WatchCommand,
  type WatchCreate,
  type WatchDetail,
  type WatchEdit,
  GITHUB_REVIEW_REQUEST_RECIPIENTS,
} from "@assistant/shared/watches";
import {
  effectiveWatchState,
  hasPending,
  isGithubSourceWatch,
  issueCommentsDamaged,
  isSlackWatch,
  reviewRequestsDamaged,
  actionsRunDamaged,
  actionsWorkflowDamaged,
  gmailDamaged,
  gmailTargetAgrees,
  isGithubActionsRunWatch,
  isGmailWatch,
  WATCH_INTERVAL_MS,
  watchStore,
  watchStoredUnreadably,
  type GithubCiWatchCursor,
  type GithubCiWatchDefinition,
  type GithubIssueCommentWatchCursor,
  type GithubIssueCommentWatchDefinition,
  type GithubReviewRequestWatchCursor,
  type GithubReviewRequestWatchDefinition,
  type GithubActionsRunWatchCursor,
  type GithubActionsRunWatchDefinition,
  type GithubActionsWorkflowWatchCursor,
  type GithubActionsWorkflowWatchDefinition,
  type GithubIssueWatchCursor,
  type GithubIssueWatchDefinition,
  type GithubPullRequestCommentWatchCursor,
  type GithubPullRequestCommentWatchDefinition,
  type GithubReviewWatchCursor,
  type GithubReviewWatchDefinition,
  type GithubThreadReplyWatchCursor,
  type GithubThreadReplyWatchDefinition,
  type GithubThreadResolutionWatchCursor,
  type GithubThreadResolutionWatchDefinition,
  type GithubWatchCursor,
  type GithubWatchDefinition,
  type GmailThreadReplyWatchCursor,
  type GmailThreadReplyWatchDefinition,
  type JiraWatchCursor,
  type JiraWatchDefinition,
  type SlackWatchDefinition,
  type WatchDefinition,
  type WatchRecord,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import { baseKeyOf, isGithubNodeId } from "../githubPullRequestLifecycle.ts";
import { isGithubThreadId } from "../githubThreadResolutionEvidence.ts";
import { githubReviewRequestScanHasTeams } from "../githubReviewRequestEvidence.ts";
import { isGithubActionsRunPins } from "../githubActionsRunEvidence.ts";
import { isGithubWorkflowPins } from "../githubActionsWorkflowEvidence.ts";
import { approvalForId } from "../pendingApprovals.ts";
import { assertUserTarget } from "../schedules/scheduleUserTarget.ts";
import {
  isSlackWatchBinding,
  sameSlackWatchBinding,
  type SlackWatchBinding,
} from "../slackWatchContract.ts";
import { SlackWatchError } from "../slackWatchRead.ts";
import {
  accountIdPattern,
  connectWatchJira,
  issueKeyPattern,
  jiraId,
  watchJiraReason,
} from "./watchJira.ts";
import { targetState } from "./watchCheckCommit.ts";
import {
  isWatchGithubBinding,
  WatchGithubError,
  watchGithubBatch,
} from "./watchGithub.ts";
import { githubChangeBaseline } from "./watchGithubChanges.ts";
import { githubCiMatchRef } from "./watchGithubCi.ts";
import { githubIssueCurrentMatch } from "./watchGithubIssueState.ts";
import { githubIssueCommentBaseline } from "./watchGithubIssueComments.ts";
import {
  githubReviewRequestStep,
  reviewRequestMatchesFor,
} from "./watchGithubReviewRequests.ts";
import { githubPullRequestCommentBaseline } from "./watchGithubPullRequestComments.ts";
import {
  githubActionsRunPinsOf,
  githubActionsRunStep,
} from "./watchGithubActionsRun.ts";
import { githubWorkflowPinsOf } from "./watchGithubActionsWorkflow.ts";
import { githubWorkflowBaseline } from "./watchGithubActionsWorkflowScan.ts";
import { githubReviewBaseline } from "./watchGithubReviews.ts";
import { githubThreadReplyBaseline } from "./watchGithubThreadReplies.ts";
import { GITHUB_WATCH_INTERVAL_MS } from "./watchGithubPolling.ts";
import { connectSlackWatch, type SlackWatchConnection } from "./watchSlack.ts";
import {
  isGmailWatchBinding,
  normalizeGmailWatchSender,
  sameGmailWatchBinding,
  type GmailWatchBinding,
} from "../gmailWatchContract.ts";
import { GmailWatchError, gmailWatchFailure } from "../gmailWatchRead.ts";
import {
  checkGmailWatchThread,
  identifyGmailWatch,
  type GmailWatchAuthority,
} from "./watchGmail.ts";
import {
  GMAIL_WATCH_TEXTS,
  gmailBaseline,
  gmailBindingOf,
} from "./watchGmailState.ts";
import { SlackWatchCooldown } from "./watchSlackBackoff.ts";

const MAX_EXPIRY = 366 * 24 * 60 * 60_000;
const CREATE_IO_MS = 45_000;
const APPROVAL_MAX_WAIT_MS = 60_000;
const APPROVAL_CREATE_MS = 2 * CREATE_IO_MS + APPROVAL_MAX_WAIT_MS;

export class WatchCommandError extends Error {}

export function assertWatchTarget(sessionId: string): void {
  try {
    assertUserTarget(sessionId);
  } catch {
    throw new WatchCommandError("This session is not available for Watches.");
  }
  if (targetState(sessionId) === "missing")
    throw new WatchCommandError("This session is not available for Watches.");
}

let creating = 0;
let slackApprovalRetries = 0;

function cleanName(name: string): string {
  const clean = name.replace(/\s+/g, " ").trim();
  if (!clean) throw new WatchCommandError("Enter a name.");
  return clean;
}

function cleanPrompt(prompt: string): string {
  const clean = prompt.trim();
  if (!clean) throw new WatchCommandError("Enter a prompt.");
  return clean;
}

function assertExpiry(expiresAtMs: number, now: number): void {
  if (expiresAtMs <= now || expiresAtMs > now + MAX_EXPIRY)
    throw new WatchCommandError("Choose an expiry within the next year.");
}

interface JiraCreatePlan {
  definition: JiraWatchDefinition;
  cursor: JiraWatchCursor;
}

interface SlackCreatePlan {
  definition: SlackWatchDefinition;
  /** The create request's or the approved execution's clock, never a proposal's. */
  requestedAtMs: number;
}

interface GithubCreatePlan {
  definition: GithubWatchDefinition;
  /**
   * The baseline proven while resolving: the state, and a head change or
   * conflict Watch's evidence. A preview's is shown, never kept.
   */
  observed: GithubWatchCursor;
}

interface GithubCiCreatePlan {
  definition: GithubCiWatchDefinition;
  /** The commit and outcome proven while resolving: a preview's is shown, never kept. */
  observedCi: GithubCiWatchCursor;
}

interface GithubReviewCreatePlan {
  definition: GithubReviewWatchDefinition;
  /**
   * The submitted reviews an execution proved: absent from a preview, which
   * proves only the account and the open pull request and pins no baseline.
   */
  reviewed?: GithubReviewWatchCursor;
}

interface GithubThreadReplyCreatePlan {
  definition: GithubThreadReplyWatchDefinition;
  /**
   * The direct replies an execution proved under the original comment it
   * found: absent from a preview, which proves only the account and the
   * open pull request, never the comment, and pins no baseline.
   */
  answered?: GithubThreadReplyWatchCursor;
}

interface GithubThreadResolutionCreatePlan {
  /**
   * Without the thread pin: a preview proves only the account and the open
   * pull request, never the discussion.
   */
  definition: Omit<GithubThreadResolutionWatchDefinition, "threadId">;
  /**
   * The thread an execution found for the original comment and the state it
   * read there: absent from a preview, which pins no thread or baseline.
   */
  baseline?: { threadId: string; cursor: GithubThreadResolutionWatchCursor };
}

interface GithubPullRequestCommentCreatePlan {
  /**
   * With the named account's ID for a named filter: a preview resolves the
   * username, so the approval binds the account it reviewed.
   */
  definition: GithubPullRequestCommentWatchDefinition;
  /**
   * Every comment ID an execution's complete list showed: absent from a
   * preview, which reads no comment and pins no baseline.
   */
  seen?: GithubPullRequestCommentWatchCursor;
}

interface GithubIssueCreatePlan {
  /** With the issue's node ID: the approval binds the issue it reviewed. */
  definition: GithubIssueWatchDefinition;
  /**
   * The state an execution's own read proved: absent from a preview, whose
   * state is never kept, shown or bound.
   */
  observed?: GithubIssueWatchCursor;
}

interface GithubIssueCommentCreatePlan {
  /**
   * With the issue's node ID and, for a named filter, the named account's
   * ID: the approval binds the issue and account it reviewed.
   */
  definition: GithubIssueCommentWatchDefinition;
  /**
   * Every comment ID an execution's complete list showed: absent from a
   * preview, which reads no comment and pins no baseline.
   */
  seen?: GithubIssueCommentWatchCursor;
}

interface GithubReviewRequestCreatePlan {
  /** With the repository's node ID: the approval binds the repository it reviewed. */
  definition: GithubReviewRequestWatchDefinition;
  /**
   * The requests an execution's whole scan found counting now, and the
   * match they owe at once: absent from a preview, which lists no pull
   * request and reads no team.
   */
  observed?: {
    cursor: GithubReviewRequestWatchCursor;
    match?: {
      reviewRequests: GithubReviewRequestEventRef;
      count: number;
    };
  };
}

interface GithubActionsRunCreatePlan {
  /** With the run's pins: the approval binds the run it reviewed. */
  definition: GithubActionsRunWatchDefinition;
  /**
   * The attempt an execution's own read proved, and the match it owes at
   * once when that attempt had completed: absent from a preview, which
   * proves only the account and the run's identity and owes nothing.
   */
  observed?: {
    cursor: GithubActionsRunWatchCursor;
    match?: { actionsRun: GithubActionsRunEventRef; count: 1 };
  };
}

interface GithubActionsWorkflowCreatePlan {
  /** With the workflow's pins: the approval binds the workflow it reviewed. */
  definition: GithubActionsWorkflowWatchDefinition;
  /**
   * The baseline an execution's own first page proved: absent from a
   * preview, which proves the account, repository, workflow and first page
   * but owes and saves nothing. Never a match: no run before it prompts.
   */
  observed?: { cursor: GithubActionsWorkflowWatchCursor };
}

interface GmailCreatePlan {
  /** With the account binding: the approval binds the account it reviewed. */
  definition: GmailThreadReplyWatchDefinition;
  /**
   * The silent baseline an execution's own thread read proved, every
   * visible ID: absent from a preview, which proves the account and the
   * thread but owes and saves nothing.
   */
  observed?: { cursor: GmailThreadReplyWatchCursor };
}

type WatchCreatePlan =
  | JiraCreatePlan
  | SlackCreatePlan
  | GmailCreatePlan
  | GithubCreatePlan
  | GithubCiCreatePlan
  | GithubReviewCreatePlan
  | GithubThreadReplyCreatePlan
  | GithubThreadResolutionCreatePlan
  | GithubPullRequestCommentCreatePlan
  | GithubIssueCreatePlan
  | GithubIssueCommentCreatePlan
  | GithubReviewRequestCreatePlan
  | GithubActionsRunCreatePlan
  | GithubActionsWorkflowCreatePlan;

/** What an approval card shows for a create: a preview's definition. */
export type WatchCreatePreview = WatchCreatePlan["definition"];

/**
 * What an approval pins between proposal and execution, kept server-side:
 * the exact source and the connected account it was resolved with.
 */
export type WatchCreateBinding =
  | {
      source: JiraWatchDefinition["source"];
      authority: JiraWatchDefinition["authority"];
      anchor?: JiraWatchCursor;
    }
  | { source: SlackThreadWatchSource; authority: SlackWatchBinding }
  | {
      /** Never a message the preview saw: execution takes its own baseline. */
      source: GmailThreadReplyWatchSource;
      authority: GmailWatchBinding;
    }
  | {
      source: GithubPullRequestWatchSource;
      authority: GithubWatchDefinition["authority"];
      pullRequestNodeId: string;
    }
  | {
      source: GithubCiWatchSource;
      authority: GithubCiWatchDefinition["authority"];
      repositoryId: number;
      /** Only for a followed pull request; its head is never pinned. */
      pullRequestNodeId?: string;
    }
  | {
      source: GithubReviewWatchSource;
      authority: GithubReviewWatchDefinition["authority"];
      pullRequestNodeId: string;
    }
  | {
      source: GithubReviewThreadReplyWatchSource;
      authority: GithubThreadReplyWatchDefinition["authority"];
      pullRequestNodeId: string;
    }
  | {
      /** Never the thread: a preview doesn't look it up. */
      source: GithubReviewThreadResolvedWatchSource;
      authority: GithubThreadResolutionWatchDefinition["authority"];
      pullRequestNodeId: string;
    }
  | {
      source: GithubPullRequestCommentWatchSource;
      authority: GithubPullRequestCommentWatchDefinition["authority"];
      pullRequestNodeId: string;
      /** Only for a named filter: the account the reviewed username named. */
      authorAccountId?: number;
    }
  | {
      /** Never the state the preview saw: execution reads it again. */
      source: GithubIssueWatchSource;
      authority: GithubIssueWatchDefinition["authority"];
      issueNodeId: string;
    }
  | {
      /** Never a comment the preview saw: it reads none. */
      source: GithubIssueCommentWatchSource;
      authority: GithubIssueCommentWatchDefinition["authority"];
      issueNodeId: string;
      /** Only for a named filter: the account the reviewed username named. */
      authorAccountId?: number;
    }
  | {
      /** Never a request the preview saw: it lists none. */
      source: GithubReviewRequestWatchSource;
      authority: GithubReviewRequestWatchDefinition["authority"];
      repositoryNodeId: string;
    }
  | {
      /** Never the attempt or conclusion the preview saw: it owes nothing. */
      source: GithubActionsRunWatchSource;
      authority: GithubActionsRunWatchDefinition["authority"];
      actionsRunPin: GithubActionsRunWatchDefinition["actionsRunPin"];
    }
  | {
      /** Never a run the preview saw: execution takes its own baseline. */
      source: GithubActionsWorkflowWatchSource;
      authority: GithubActionsWorkflowWatchDefinition["authority"];
      actionsWorkflowPin: GithubActionsWorkflowWatchDefinition["actionsWorkflowPin"];
    };

function isGmailPlan(plan: WatchCreatePlan): plan is GmailCreatePlan {
  return plan.definition.source.kind === "gmailThreadReply";
}

function isGithubActionsWorkflowPlan(
  plan: WatchCreatePlan,
): plan is GithubActionsWorkflowCreatePlan {
  return plan.definition.source.kind === "githubActionsWorkflow";
}

function isGithubActionsRunPlan(
  plan: WatchCreatePlan,
): plan is GithubActionsRunCreatePlan {
  return plan.definition.source.kind === "githubActionsRun";
}

function isGithubReviewRequestPlan(
  plan: WatchCreatePlan,
): plan is GithubReviewRequestCreatePlan {
  return plan.definition.source.kind === "githubReviewRequest";
}

function isGithubIssuePlan(
  plan: WatchCreatePlan,
): plan is GithubIssueCreatePlan {
  return plan.definition.source.kind === "githubIssueState";
}

function isGithubIssueCommentPlan(
  plan: WatchCreatePlan,
): plan is GithubIssueCommentCreatePlan {
  return plan.definition.source.kind === "githubIssueComment";
}

function isGithubPullRequestCommentPlan(
  plan: WatchCreatePlan,
): plan is GithubPullRequestCommentCreatePlan {
  return plan.definition.source.kind === "githubPullRequestComment";
}

function isGithubThreadResolutionPlan(
  plan: WatchCreatePlan,
): plan is GithubThreadResolutionCreatePlan {
  return plan.definition.source.kind === "githubReviewThreadResolved";
}

function isGithubThreadReplyPlan(
  plan: WatchCreatePlan,
): plan is GithubThreadReplyCreatePlan {
  return plan.definition.source.kind === "githubReviewThreadReply";
}

function isGithubReviewPlan(
  plan: WatchCreatePlan,
): plan is GithubReviewCreatePlan {
  return plan.definition.source.kind === "githubPullRequestReview";
}

/**
 * A start-now cursor is chosen at execution; a reviewed comment anchor is
 * fixed. A GitHub Watch pins its account and pull request, never the state
 * the proposal saw: execution proves the baseline again. A CI Watch pins its
 * account, repository ID and a followed pull request's node ID, never a head
 * or an outcome.
 */
export function watchCreateBinding(plan: WatchCreatePlan): WatchCreateBinding {
  if (isGmailPlan(plan)) {
    const { source, authority } = plan.definition;
    return { source: { ...source }, authority: gmailBindingOf(authority) };
  }
  if (isGithubActionsWorkflowPlan(plan)) {
    const { source, authority, actionsWorkflowPin } = plan.definition;
    return {
      source: { ...source },
      authority: { ...authority },
      actionsWorkflowPin: githubWorkflowPinsOf(actionsWorkflowPin),
    };
  }
  if (isGithubActionsRunPlan(plan)) {
    const { source, authority, actionsRunPin } = plan.definition;
    return {
      source: { ...source },
      authority: { ...authority },
      actionsRunPin: githubActionsRunPinsOf(actionsRunPin),
    };
  }
  if (isGithubReviewRequestPlan(plan)) {
    const { source, authority, repositoryNodeId } = plan.definition;
    return { source, authority, repositoryNodeId };
  }
  if (isGithubIssueCommentPlan(plan)) {
    const { source, authority, issueNodeId, authorAccountId } = plan.definition;
    return {
      source,
      authority,
      issueNodeId,
      ...(authorAccountId === undefined ? {} : { authorAccountId }),
    };
  }
  if (isGithubIssuePlan(plan)) {
    const { source, authority, issueNodeId } = plan.definition;
    return { source, authority, issueNodeId };
  }
  if (isGithubPullRequestCommentPlan(plan)) {
    const { source, authority, pullRequestNodeId, authorAccountId } =
      plan.definition;
    return {
      source,
      authority,
      pullRequestNodeId,
      ...(authorAccountId === undefined ? {} : { authorAccountId }),
    };
  }
  if (isGithubThreadResolutionPlan(plan)) {
    const { source, authority, pullRequestNodeId } = plan.definition;
    return { source, authority, pullRequestNodeId };
  }
  if (isGithubThreadReplyPlan(plan)) {
    const { source, authority, pullRequestNodeId } = plan.definition;
    return { source, authority, pullRequestNodeId };
  }
  if (isGithubReviewPlan(plan)) {
    const { source, authority, pullRequestNodeId } = plan.definition;
    return { source, authority, pullRequestNodeId };
  }
  if ("observedCi" in plan) {
    const { source, authority, repositoryId, pullRequestNodeId } =
      plan.definition;
    return {
      source,
      authority,
      repositoryId,
      ...(pullRequestNodeId === undefined ? {} : { pullRequestNodeId }),
    };
  }
  if ("observed" in plan) {
    const { source, authority, pullRequestNodeId } = plan.definition;
    return { source, authority, pullRequestNodeId };
  }
  if ("requestedAtMs" in plan) {
    const { source, authority } = plan.definition;
    return { source, authority };
  }
  const { source, authority } = plan.definition;
  const { cursor } = plan;
  return { source, authority, ...(cursor.commentId ? { anchor: cursor } : {}) };
}

/**
 * The site a Watch after a posted comment must use, read from the session's
 * own approval card, never from the request: the card must be this
 * session's, approved, and hold a confirmed comment post on the same issue
 * and comment the request names.
 */
function postedCommentSite(
  command: JiraWatchCreate,
  key: string,
  anchor: string | undefined,
): string | undefined {
  const ref = command.postedComment;
  if (!ref) return undefined;
  const card =
    typeof ref.approvalId === "string"
      ? approvalForId(ref.approvalId)
      : undefined;
  const body = card?.body.kind === "jiraIssue" ? card.body : undefined;
  const item = isJiraMutationItemIndex(ref.itemIndex)
    ? body?.items[ref.itemIndex]
    : undefined;
  const posted = item ? confirmedJiraComment(item) : undefined;
  const site = jiraSiteOf(body?.jiraHost);
  if (
    !card ||
    card.sessionId !== command.sessionId ||
    card.decision !== "approved" ||
    (card.status !== "executed" && card.status !== "failed") ||
    !posted ||
    !site
  )
    throw new WatchCommandError(
      "This session has no confirmed Jira comment post to start the Watch after.",
    );
  if (posted.issueKey !== key || posted.commentId !== anchor)
    throw new WatchCommandError(
      "The Watch's issue and starting comment must be the posted comment's.",
    );
  return site;
}

function startCreate(): () => void {
  if (creating >= 4)
    throw new WatchCommandError(
      "Too many Watches are being created. Try again shortly.",
    );
  creating++;
  let done = false;
  return () => {
    if (!done) creating--;
    done = true;
  };
}

function createSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(CREATE_IO_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function resolveJiraCreate(
  command: JiraWatchCreate,
  signal?: AbortSignal,
  binding?: JiraCreateBinding,
) {
  const start = Date.now();
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  const key = command.issueKey.trim().toUpperCase();
  const authorAccountId = command.authorAccountId?.trim();
  const anchor = command.afterCommentId?.trim();
  if (!issueKeyPattern.test(key))
    throw new WatchCommandError("Enter a Jira issue key, like PROJECT-42.");
  if (authorAccountId && !accountIdPattern.test(authorAccountId))
    throw new WatchCommandError("Enter an exact Jira author account ID.");
  if (anchor && !jiraId.test(anchor))
    throw new WatchCommandError("Enter the numeric Jira comment ID.");
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, start);
  const postedSite = postedCommentSite(command, key, anchor);
  if (
    postedSite !== undefined &&
    command.site !== undefined &&
    command.site !== postedSite
  )
    throw new WatchCommandError(
      "The Jira connection changed since this comment was posted. Review the Watch and try again.",
    );
  const expectedSite = postedSite ?? command.site;
  const finish = startCreate();
  try {
    const jira = await connectWatchJira(createSignal(signal));
    if (
      binding &&
      (binding.source.site !== jira.site ||
        binding.authority.mode !== jira.authority.mode ||
        binding.authority.accountId !== jira.authority.accountId)
    )
      throw new WatchCommandError(
        "The Jira connection changed. Ask for the Watch again.",
      );
    if (expectedSite !== undefined && expectedSite !== jira.site)
      throw new WatchCommandError(
        postedSite !== undefined
          ? "Jira is now connected to a different site than the one this comment was posted on."
          : "The Jira connection changed. Review the Watch and try again.",
      );
    const issue = await jira.issue(key);
    if (
      binding &&
      (binding.source.issueId !== issue.issueId ||
        binding.source.issueKey !== issue.issueKey)
    )
      throw new WatchCommandError(
        "The Jira issue changed. Ask for the Watch again.",
      );
    const comment = anchor
      ? await jira.comment(issue.issueId, anchor)
      : undefined;
    // The posting account wrote the comment; another connected account
    // would give the Watch different authority and a different own-comment
    // exclusion than the post it follows.
    if (
      postedSite !== undefined &&
      comment?.authorAccountId !== jira.authority.accountId
    )
      throw new WatchCommandError(
        "The connected Jira account didn't post this comment. Reconnect the account that posted it, or add the Watch by hand.",
      );
    await jira.assertCurrent();
    signal?.throwIfAborted();
    if (authorAccountId === jira.authority.accountId)
      throw new WatchCommandError("A Watch can't match its own Jira account.");
    const plan: JiraCreatePlan = {
      definition: {
        name,
        source: {
          kind: "jiraComment",
          site: jira.site,
          ...issue,
          ...(authorAccountId ? { authorAccountId } : {}),
          start: anchor
            ? { kind: "afterComment", commentId: anchor }
            : { kind: "now" },
        },
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: jira.authority,
      },
      cursor: comment
        ? { commentId: comment.commentId, createdAtMs: comment.createdAtMs }
        : { createdAtMs: start },
    };
    if (
      binding &&
      JSON.stringify(watchCreateBinding(plan)) !== JSON.stringify(binding)
    )
      throw new WatchCommandError(
        "The Jira starting point changed. Ask for the Watch again.",
      );
    return { plan, jira };
  } catch (error) {
    if (error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(watchJiraReason(error));
  } finally {
    finish();
  }
}

type SlackCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "slackThreadReply" } }
>;
type GithubCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubPullRequestState" } }
>;
type GithubCiCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubCi" } }
>;
type GithubReviewCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubPullRequestReview" } }
>;
type GithubThreadReplyCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubReviewThreadReply" } }
>;
type GithubThreadResolutionCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubReviewThreadResolved" } }
>;
type GithubPullRequestCommentCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubPullRequestComment" } }
>;
type GithubIssueCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubIssueState" } }
>;
type GithubIssueCommentCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubIssueComment" } }
>;
type GithubReviewRequestCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubReviewRequest" } }
>;
type GithubActionsRunCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubActionsRun" } }
>;
type GithubActionsWorkflowCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "githubActionsWorkflow" } }
>;
type GmailCreateBinding = Extract<
  WatchCreateBinding,
  { source: { kind: "gmailThreadReply" } }
>;
type JiraCreateBinding = Exclude<
  WatchCreateBinding,
  | SlackCreateBinding
  | GmailCreateBinding
  | GithubCreateBinding
  | GithubCiCreateBinding
  | GithubReviewCreateBinding
  | GithubThreadReplyCreateBinding
  | GithubThreadResolutionCreateBinding
  | GithubPullRequestCommentCreateBinding
  | GithubIssueCreateBinding
  | GithubIssueCommentCreateBinding
  | GithubReviewRequestCreateBinding
  | GithubActionsRunCreateBinding
  | GithubActionsWorkflowCreateBinding
>;

function isSlackBinding(
  binding: WatchCreateBinding,
): binding is SlackCreateBinding {
  return binding.source.kind === "slackThreadReply";
}

function isGmailBinding(
  binding: WatchCreateBinding,
): binding is GmailCreateBinding {
  return binding.source.kind === "gmailThreadReply";
}

function isGithubBinding(
  binding: WatchCreateBinding,
): binding is GithubCreateBinding {
  return binding.source.kind === "githubPullRequestState";
}

function isGithubCiBinding(
  binding: WatchCreateBinding,
): binding is GithubCiCreateBinding {
  return binding.source.kind === "githubCi";
}

function isGithubReviewBinding(
  binding: WatchCreateBinding,
): binding is GithubReviewCreateBinding {
  return binding.source.kind === "githubPullRequestReview";
}

function isGithubThreadReplyBinding(
  binding: WatchCreateBinding,
): binding is GithubThreadReplyCreateBinding {
  return binding.source.kind === "githubReviewThreadReply";
}

function isGithubThreadResolutionBinding(
  binding: WatchCreateBinding,
): binding is GithubThreadResolutionCreateBinding {
  return binding.source.kind === "githubReviewThreadResolved";
}

function isGithubPullRequestCommentBinding(
  binding: WatchCreateBinding,
): binding is GithubPullRequestCommentCreateBinding {
  return binding.source.kind === "githubPullRequestComment";
}

function isGithubIssueBinding(
  binding: WatchCreateBinding,
): binding is GithubIssueCreateBinding {
  return binding.source.kind === "githubIssueState";
}

function isGithubIssueCommentBinding(
  binding: WatchCreateBinding,
): binding is GithubIssueCommentCreateBinding {
  return binding.source.kind === "githubIssueComment";
}

function isGithubActionsRunBinding(
  binding: WatchCreateBinding,
): binding is GithubActionsRunCreateBinding {
  return binding.source.kind === "githubActionsRun";
}

function isGithubActionsWorkflowBinding(
  binding: WatchCreateBinding,
): binding is GithubActionsWorkflowCreateBinding {
  return binding.source.kind === "githubActionsWorkflow";
}

function isGithubReviewRequestBinding(
  binding: WatchCreateBinding,
): binding is GithubReviewRequestCreateBinding {
  return binding.source.kind === "githubReviewRequest";
}

/**
 * Exact repository, one target, event and start only, refused rather than
 * corrected: a pull request number or a full commit SHA, never both, a
 * link, a branch or a short SHA. The SHA is stored lowercase.
 */
function githubCiCreateSource(
  command: GithubCiWatchCreate,
): GithubCiWatchSource {
  const repo = typeof command.repo === "string" ? command.repo.trim() : "";
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  const hasNumber = command.number !== undefined;
  const hasSha = command.sha !== undefined;
  if (hasNumber === hasSha)
    throw new WatchCommandError(
      "Choose either a pull request number or a full commit SHA.",
    );
  const sha = hasSha ? githubWatchSha(command.sha) : undefined;
  if (hasSha && !sha)
    throw new WatchCommandError(
      "Enter the full 40-character commit SHA, not a branch, tag or short SHA.",
    );
  if (hasNumber && !isGithubWatchNumber(command.number))
    throw new WatchCommandError("Enter the pull request number.");
  const event = GITHUB_CI_WATCH_EVENTS.find((item) => item === command.event);
  if (!event)
    throw new WatchCommandError(
      "Choose first failure, all finished or all passed.",
    );
  if (command.start !== "now" && command.start !== "includeCurrent")
    throw new WatchCommandError("Choose where the Watch starts.");
  const settings = {
    kind: "githubCi" as const,
    repo,
    event,
    start: { kind: command.start },
  };
  return sha !== undefined
    ? { ...settings, sha }
    : { ...settings, number: command.number! };
}

/**
 * Prove the GitHub route's account, a followed pull request (open, with its
 * head) and the commit's CI outcome. A followed pull request is read again
 * after the CI read and must still be open at the same head, else creation
 * is refused rather than kept on a moving target. With a reviewed binding,
 * only that route, account, repository and pull request are accepted.
 */
async function resolveGithubCiCreate(
  command: GithubCiWatchCreate,
  signal?: AbortSignal,
  approval?: { binding: GithubCiCreateBinding; assertAllowed: () => void },
) {
  const requestedAtMs = Date.now();
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  const source = githubCiCreateSource(command);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = approval?.binding;
  if (binding && !isDeepStrictEqual(binding.source, source))
    throw new WatchCommandError(
      "The CI Watch changed. Ask for the Watch again.",
    );
  // An approval executes only the reviewed repository and pull request.
  const follows = source.number !== undefined;
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  if (
    binding &&
    (!Number.isSafeInteger(binding.repositoryId) ||
      binding.repositoryId <= 0 ||
      (follows
        ? typeof binding.pullRequestNodeId !== "string" ||
          !binding.pullRequestNodeId
        : binding.pullRequestNodeId !== undefined))
  )
    throw new WatchCommandError(
      "The reviewed repository or pull request is missing. Ask for the Watch again.",
    );
  const finish = startCreate();
  try {
    approval?.assertAllowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
    }).connect({ owner, repo }, binding?.authority);
    approval?.assertAllowed();
    let pullRequestNodeId: string | undefined;
    let sha = source.sha;
    if (source.number !== undefined) {
      const pull = await github.pullRequest(
        source.number,
        binding?.pullRequestNodeId,
      );
      github.assertCurrent();
      if (pull.state !== "open")
        throw new WatchCommandError(
          "This pull request isn't open, so it has no head to follow. Watch a commit instead.",
        );
      if (pull.headSha === undefined) throw new WatchGithubError("evidence");
      pullRequestNodeId = pull.nodeId;
      sha = pull.headSha;
    }
    const evidence = await github.commitChecks(sha!, binding?.repositoryId);
    if (source.number !== undefined) {
      const confirmed = await github.pullRequest(
        source.number,
        pullRequestNodeId,
      );
      github.assertCurrent();
      if (confirmed.state !== "open")
        throw new WatchCommandError(
          "The pull request closed during setup, so it has no head to follow.",
        );
      if (confirmed.headSha !== evidence.sha)
        throw new WatchCommandError(
          "The pull request's head changed during setup. Try again.",
        );
    }
    github.assertCurrent();
    const plan: GithubCiCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        repositoryId: evidence.repositoryId,
        ...(pullRequestNodeId === undefined ? {} : { pullRequestNodeId }),
      },
      observedCi: { sha: evidence.sha, outcome: evidence.outcome },
    };
    return { plan, github };
  } catch (error) {
    if (error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

const MERGED_BUILD_CARD_GONE =
  "This session has no confirmed GitHub merge to watch the build of.";

/**
 * The confirmed merge the create names, read from this session's own
 * approval card, never from the request: the same rule as the card's button
 * ({@link mergedBuildWatchTarget}). The request's repository and number
 * must be the card's; they only show the form agreed.
 */
function mergedBuildCard(
  command: GithubMergedBuildWatchCreate,
): MergedBuildWatchTarget {
  const target = mergedBuildWatchTarget(approvalForId(command.approvalId));
  // The card found must be the one asked for, by its own ID too: a restored
  // row holding another card's record is not this approval.
  if (
    !target ||
    target.approvalId !== command.approvalId ||
    target.sessionId !== command.sessionId
  )
    throw new WatchCommandError(MERGED_BUILD_CARD_GONE);
  if (target.repo !== command.repo || target.number !== command.number)
    throw new WatchCommandError(
      "The Watch's pull request must be the merged one. Open the merge card again.",
    );
  return target;
}

/** Fixed texts for a merged pull request whose landed commit isn't proven. */
const MERGED_BUILD_UNPROVEN = {
  notMerged:
    "GitHub doesn't show this pull request as merged yet. Try again in a minute.",
  noResult:
    "GitHub didn't name the commit this merge landed. Try again in a minute.",
  head: "GitHub's merged pull request has another head than the one approved, so its build isn't the approved merge's. Nothing was created.",
  base: "GitHub's merged pull request has another base branch than the approved one. Nothing was created.",
  repository:
    "GitHub named another repository for the landed commit than the merged pull request's. Nothing was created.",
} as const;

/**
 * **Watch the resulting build** (`docs/watches.md`): from this session's own
 * confirmed GitHub merge card, ask GitHub once which commit landed, then
 * create an ordinary first-failure CI Watch pinned to that commit, including
 * a failure already showing. One creation slot and one deadline cover the
 * whole operation. `assertAllowed` (viewer, session, card) runs before every
 * request leaves, after every answer and right before the insert; any drift
 * saves nothing and never adopts another target.
 */
async function saveMergedBuildCreate(
  command: GithubMergedBuildWatchCreate,
  canSave: () => boolean,
): Promise<string> {
  const requestedAtMs = Date.now();
  const { sessionId, frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const target = mergedBuildCard(command);
  const assertAllowed = () => {
    if (!canSave())
      throw new WatchCommandError(
        "Open this session again to create its Watch.",
      );
    assertWatchTarget(sessionId);
    if (!isDeepStrictEqual(mergedBuildCard(command), target))
      throw new WatchCommandError(MERGED_BUILD_CARD_GONE);
    if (expiresAtMs !== undefined && expiresAtMs <= Date.now())
      throw new WatchCommandError(
        "The expiry has passed. Choose a later time.",
      );
  };
  const finish = startCreate();
  try {
    let plan: GithubCiCreatePlan;
    try {
      const { owner, repo } = githubWatchRepo(target.repo)!;
      const github = await watchGithubBatch({
        signal: createSignal(),
        beforeDispatch: () => assertAllowed(),
      }).connect({ owner, repo });
      assertAllowed();
      const pull = await github.pullRequest(target.number);
      github.assertCurrent();
      assertAllowed();
      if (pull.state !== "merged")
        throw new WatchCommandError(MERGED_BUILD_UNPROVEN.notMerged);
      const result = pull.mergedResult;
      if (!result) throw new WatchCommandError(MERGED_BUILD_UNPROVEN.noResult);
      if (result.headSha !== target.headSha)
        throw new WatchCommandError(MERGED_BUILD_UNPROVEN.head);
      if (result.baseKey !== baseKeyOf(target.baseBranch))
        throw new WatchCommandError(MERGED_BUILD_UNPROVEN.base);
      let evidence;
      try {
        evidence = await github.commitChecks(
          result.commitSha,
          result.baseRepositoryId,
        );
      } catch (error) {
        if (error instanceof WatchGithubError && error.kind === "repository")
          throw new WatchCommandError(MERGED_BUILD_UNPROVEN.repository);
        throw error;
      }
      if (evidence.sha !== result.commitSha)
        throw new WatchGithubError("ciEvidence");
      const source: GithubCiWatchSource = {
        kind: "githubCi",
        repo: target.repo,
        sha: result.commitSha,
        event: "failed",
        start: { kind: "includeCurrent" },
      };
      plan = {
        definition: {
          name,
          source,
          reaction: { kind: "promptSession", prompt },
          frequency,
          ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
          authority: { ...github.binding },
          repositoryId: evidence.repositoryId,
        },
        observedCi: { sha: evidence.sha, outcome: evidence.outcome },
      };
      // Synchronous from here to the insert.
      github.assertCurrent();
    } catch (error) {
      if (error instanceof WatchCommandError) throw error;
      throw new WatchCommandError(
        error instanceof WatchGithubError
          ? error.message
          : "Couldn't read GitHub. Check the connection and try again.",
      );
    }
    // Local from here: the store's own refusal (the Watch limit) or failure
    // reaches the connection as the manual creates' does, never as GitHub's.
    assertAllowed();
    return insertGithubCi(sessionId, plan, Date.now());
  } finally {
    finish();
  }
}

/** Exact locator, event and start only, refused rather than corrected. */
function githubCreateSource(
  command: GithubPullRequestWatchCreate,
): GithubPullRequestWatchSource {
  const repo = typeof command.repo === "string" ? command.repo.trim() : "";
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubWatchNumber(command.number))
    throw new WatchCommandError("Enter the pull request number.");
  const event = GITHUB_WATCH_EVENTS.find((item) => item === command.event);
  if (!event)
    throw new WatchCommandError(
      "Choose merged, closed without merging, reopened, head changed or merge conflict.",
    );
  if (command.start !== "now" && command.start !== "includeCurrent")
    throw new WatchCommandError("Choose where the Watch starts.");
  if (!githubWatchStartAllowed(event, command.start))
    throw new WatchCommandError(
      event === "reopened"
        ? "A reopen only counts once the Watch has seen the pull request closed. Start from now."
        : "A head change or conflict only counts once a later check sees it. Start from now.",
    );
  return {
    kind: "githubPullRequestState",
    repo,
    number: command.number,
    event,
    start: { kind: command.start },
  };
}

/**
 * Prove the GitHub route's account and the pull request's state, and for a
 * head change or conflict Watch its baseline on the open pull request. With
 * a reviewed binding, only that route, account and pull request are
 * accepted, checked before any read.
 */
async function resolveGithubCreate(
  command: GithubPullRequestWatchCreate,
  signal?: AbortSignal,
  approval?: { binding: GithubCreateBinding; assertAllowed: () => void },
) {
  const requestedAtMs = Date.now();
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  const source = githubCreateSource(command);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = approval?.binding;
  if (binding && !isDeepStrictEqual(binding.source, source))
    throw new WatchCommandError(
      "The pull request Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed pull request: without its pin it
  // would adopt whatever the number names now.
  if (binding && !isGithubNodeId(binding.pullRequestNodeId))
    throw new WatchCommandError(
      "The reviewed pull request is missing. Ask for the Watch again.",
    );
  const finish = startCreate();
  try {
    approval?.assertAllowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
    }).connect({ owner, repo }, binding?.authority);
    approval?.assertAllowed();
    const pull = await github.pullRequest(
      source.number,
      binding?.pullRequestNodeId,
    );
    github.assertCurrent();
    if (
      pull.state === "merged" &&
      !(source.event === "merged" && source.start.kind === "includeCurrent")
    )
      throw new WatchCommandError(
        "This pull request has already merged, so its state can't change again.",
      );
    let observed: GithubWatchCursor = { prState: pull.state };
    if (isGithubPullRequestChangeEvent(source.event)) {
      if (pull.state !== "open")
        throw new WatchCommandError(
          "This pull request is closed, so its head and conflicts can't change. Watch for it to reopen instead.",
        );
      const baseline = githubChangeBaseline(source.event, pull);
      if (baseline === "computing")
        throw new WatchCommandError(
          "GitHub is still checking this pull request for conflicts. Try again in a minute.",
        );
      if (baseline === "evidence")
        throw new WatchGithubError(
          source.event === "conflict" && pull.headSha !== undefined
            ? "conflictEvidence"
            : "evidence",
        );
      observed = baseline;
    }
    const plan: GithubCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        pullRequestNodeId: pull.nodeId,
      },
      observed,
    };
    return { plan, github };
  } catch (error) {
    if (error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

/** Every key a review create may carry; all but the expiry are required. */
const GITHUB_REVIEW_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "repo",
  "number",
  "event",
  "start",
];

/**
 * Exact keys, settings, locator, event and the one start, refused rather
 * than corrected: a direct caller is held to the client's and the tool's
 * shape, so no foreign or mixed field reaches a read.
 */
function githubReviewCreateSource(
  command: GithubReviewWatchCreate,
): GithubReviewWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some((key) => !GITHUB_REVIEW_CREATE_KEYS.includes(key))
  )
    throw new WatchCommandError(
      "A review Watch takes only its repository, pull request, event and start.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubPullRequestReview" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo } = command;
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubWatchNumber(command.number))
    throw new WatchCommandError("Enter the pull request number.");
  const event = GITHUB_REVIEW_WATCH_EVENTS.find(
    (item) => item === command.event,
  );
  if (!event)
    throw new WatchCommandError(
      "Choose review submitted, approval received or changes requested.",
    );
  if (command.start !== "now")
    throw new WatchCommandError(
      "A review Watch only counts reviews submitted after it starts.",
    );
  return {
    kind: "githubPullRequestReview",
    repo,
    number: command.number,
    event,
    start: { kind: "now" },
  };
}

/**
 * Prove the GitHub route's account and that the pull request is open. A
 * preview stops there and pins no reviews. An `execution`, a manual create
 * or an approved one, then reads the complete review list, each full page
 * confirmed, and reads the pull request again: it must be the same one and
 * still open, else creation is refused. Its authority, target and expiry are
 * checked synchronously right before every request leaves (`beforeDispatch`),
 * so the first barred send stops the create unsent. With a reviewed binding,
 * only that route, account and pull request are accepted, checked before any
 * read. One deadline and one create slot cover every read.
 */
async function resolveGithubReviewCreate(
  command: GithubReviewWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubReviewCreateBinding;
    assertAllowed: () => void;
  },
) {
  const requestedAtMs = Date.now();
  const source = githubReviewCreateSource(command);
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !==
      "authority,pullRequestNodeId,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The review Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed pull request: without its pin it
  // would adopt whatever the number names now.
  if (binding && !isGithubNodeId(binding.pullRequestNodeId))
    throw new WatchCommandError(
      "The reviewed pull request is missing. Ask for the Watch again.",
    );
  // The executing authority's own refusal (a revoked grant, a connection
  // that left the session, say) passes through as is.
  let refusal: unknown;
  const allowed = () => {
    if (!execution) return;
    try {
      execution.assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    // An execution checks its authority, target and expiry right before each
    // request leaves, so none is sent once the caller lost it; a preview has
    // only its cancellation.
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(execution ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    const pull = await github.pullRequest(
      source.number,
      binding?.pullRequestNodeId,
    );
    github.assertCurrent();
    const closed = () =>
      new WatchCommandError(
        "This pull request isn't open, so it can't get new reviews to watch.",
      );
    if (pull.state !== "open") throw closed();
    let reviewed: GithubReviewWatchCursor | undefined;
    if (execution) {
      const reviews = await github.reviews(pull, { confirm: true });
      allowed();
      const confirmed = await github.pullRequest(source.number, pull.nodeId);
      github.assertCurrent();
      if (confirmed.state !== "open") throw closed();
      reviewed = githubReviewBaseline(reviews);
    }
    const plan: GithubReviewCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        pullRequestNodeId: pull.nodeId,
      },
      ...(reviewed ? { reviewed } : {}),
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

/**
 * Every key a review discussion or discussion resolution create may carry;
 * all but the expiry are required.
 */
const GITHUB_THREAD_REPLY_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "repo",
  "number",
  "rootCommentId",
  "start",
];

/**
 * Exact keys, settings, locator, original comment ID and the one start,
 * refused rather than corrected: a direct caller is held to the client's
 * and the tool's shape, so no foreign or mixed field reaches a read.
 */
function githubThreadReplyCreateSource(
  command: GithubReviewThreadReplyWatchCreate,
): GithubReviewThreadReplyWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some(
      (key) => !GITHUB_THREAD_REPLY_CREATE_KEYS.includes(key),
    )
  )
    throw new WatchCommandError(
      "A review discussion Watch takes only its repository, pull request, original comment and start.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubReviewThreadReply" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo } = command;
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubThreadPullNumber(command.number))
    throw new WatchCommandError(
      "Enter the pull request number (at most 12 digits).",
    );
  if (!isGithubWatchNumber(command.rootCommentId))
    throw new WatchCommandError(
      "Enter the original comment's ID from its link (#discussion_r…).",
    );
  if (command.start !== "now")
    throw new WatchCommandError(
      "A review discussion Watch only counts replies first seen after it starts.",
    );
  return {
    kind: "githubReviewThreadReply",
    repo,
    number: command.number,
    rootCommentId: command.rootCommentId,
    start: { kind: "now" },
  };
}

const THREAD_ROOT_REFUSAL = {
  rootMissing:
    "GitHub doesn't show that comment on this pull request. Use the link of the discussion's original inline comment.",
  notRoot:
    "That comment is a reply. Use the link of the discussion's original inline comment instead.",
  replyLimit:
    "This discussion has more replies than a Watch can track (at most 999).",
} as const;

/**
 * Prove the GitHub route's account and that the pull request is open. A
 * preview stops there: it never reads the comments, so the original comment
 * it shows is only requested. An `execution`, a manual create or an
 * approved one, then reads the complete inline comment list, each full
 * page confirmed, requires the requested comment on it as a top-level
 * comment (never adopting a reply's parent), takes its direct replies as
 * the baseline and reads the pull request again: it must be the same one
 * and still open. Authority, target and expiry are checked synchronously
 * right before every request leaves (`beforeDispatch`), so the first barred
 * send stops the create unsent. With a reviewed binding, only that route,
 * account and pull request are accepted, checked before any read. One
 * deadline and one create slot cover every read.
 */
async function resolveGithubThreadReplyCreate(
  command: GithubReviewThreadReplyWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubThreadReplyCreateBinding;
    assertAllowed: () => void;
  },
) {
  const requestedAtMs = Date.now();
  const source = githubThreadReplyCreateSource(command);
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !==
      "authority,pullRequestNodeId,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The review discussion Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed pull request: without its pin it
  // would adopt whatever the number names now.
  if (binding && !isGithubNodeId(binding.pullRequestNodeId))
    throw new WatchCommandError(
      "The reviewed pull request is missing. Ask for the Watch again.",
    );
  // The executing authority's own refusal (a revoked grant, a connection
  // that left the session, say) passes through as is.
  let refusal: unknown;
  const allowed = () => {
    if (!execution) return;
    try {
      execution.assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    // An execution checks its authority, target and expiry right before each
    // request leaves, so none is sent once the caller lost it; a preview has
    // only its cancellation.
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(execution ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    const pull = await github.pullRequest(
      source.number,
      binding?.pullRequestNodeId,
    );
    github.assertCurrent();
    const closed = () =>
      new WatchCommandError(
        "This pull request isn't open, so its discussions can't get new replies to watch.",
      );
    if (pull.state !== "open") throw closed();
    let answered: GithubThreadReplyWatchCursor | undefined;
    if (execution) {
      const comments = await github.reviewComments(pull, { confirm: true });
      allowed();
      github.assertCurrent();
      const baseline = githubThreadReplyBaseline(
        source.rootCommentId,
        comments,
      );
      if ("error" in baseline)
        throw new WatchCommandError(THREAD_ROOT_REFUSAL[baseline.error]);
      const confirmed = await github.pullRequest(source.number, pull.nodeId);
      github.assertCurrent();
      if (confirmed.state !== "open") throw closed();
      answered = baseline.cursor;
    }
    const plan: GithubThreadReplyCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        pullRequestNodeId: pull.nodeId,
      },
      ...(answered ? { answered } : {}),
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

/**
 * Exact keys, settings, locator, original comment ID and the one start,
 * refused rather than corrected, like a review discussion Watch's
 * ({@link githubThreadReplyCreateSource}); the pull request number must also
 * be a GraphQL `Int`. No event, filter, thread ID or `includeCurrent`.
 */
function githubThreadResolutionCreateSource(
  command: GithubReviewThreadResolvedWatchCreate,
): GithubReviewThreadResolvedWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some(
      (key) => !GITHUB_THREAD_REPLY_CREATE_KEYS.includes(key),
    )
  )
    throw new WatchCommandError(
      "A discussion resolution Watch takes only its repository, pull request, original comment and start.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubReviewThreadResolved" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo } = command;
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubThreadResolutionPullNumber(command.number))
    throw new WatchCommandError(
      "Enter the pull request number (at most 2147483647).",
    );
  if (!isGithubWatchNumber(command.rootCommentId))
    throw new WatchCommandError(
      "Enter the original comment's ID from its link (#discussion_r…).",
    );
  if (command.start !== "now")
    throw new WatchCommandError(
      "A discussion resolution Watch only counts a resolution it sees after it starts.",
    );
  return {
    kind: "githubReviewThreadResolved",
    repo,
    number: command.number,
    rootCommentId: command.rootCommentId,
    start: { kind: "now" },
  };
}

/**
 * Prove the GitHub route's account and that the pull request is open. A
 * preview stops there: it never looks up the discussion, so the original
 * comment it shows is only requested. An `execution`, a manual create or an
 * approved one, then finds the review thread the original comment opens
 * (every thread listed, at most 1,000; never a reply's thread), reads that
 * thread's state as the baseline and reads the pull request again: it must
 * be the same one and still open. A discussion already resolved is the
 * baseline and never matches. Authority, target and expiry are checked
 * synchronously right before every request leaves (`beforeDispatch`), so the
 * first barred send stops the create unsent. With a reviewed binding, only
 * that route, account and pull request are accepted, checked before any
 * read. One deadline and one create slot cover every read.
 */
async function resolveGithubThreadResolutionCreate(
  command: GithubReviewThreadResolvedWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubThreadResolutionCreateBinding;
    assertAllowed: () => void;
  },
) {
  const requestedAtMs = Date.now();
  const source = githubThreadResolutionCreateSource(command);
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !==
      "authority,pullRequestNodeId,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The discussion resolution Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed pull request: without its pin it
  // would adopt whatever the number names now.
  if (binding && !isGithubNodeId(binding.pullRequestNodeId))
    throw new WatchCommandError(
      "The reviewed pull request is missing. Ask for the Watch again.",
    );
  // The executing authority's own refusal passes through as is.
  let refusal: unknown;
  const allowed = () => {
    if (!execution) return;
    try {
      execution.assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(execution ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    const pull = await github.pullRequest(
      source.number,
      binding?.pullRequestNodeId,
    );
    github.assertCurrent();
    const closed = () =>
      new WatchCommandError(
        "This pull request isn't open, so its discussions can't be watched for resolution.",
      );
    if (pull.state !== "open") throw closed();
    let baseline: GithubThreadResolutionCreatePlan["baseline"];
    if (execution) {
      const threadId = await github.reviewThreadOf(pull, source.rootCommentId);
      allowed();
      github.assertCurrent();
      // The observation boundary: this read's state is the baseline.
      const resolved = await github.reviewThreadResolved(pull, threadId);
      allowed();
      github.assertCurrent();
      const confirmed = await github.pullRequest(source.number, pull.nodeId);
      github.assertCurrent();
      if (confirmed.state !== "open") throw closed();
      baseline = {
        threadId,
        cursor: { rootCommentId: source.rootCommentId, threadId, resolved },
      };
    }
    const plan: GithubThreadResolutionCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        pullRequestNodeId: pull.nodeId,
      },
      ...(baseline ? { baseline } : {}),
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

/**
 * Every key a pull request comment create may carry; all but the expiry and
 * a named filter's username are required.
 */
const GITHUB_PULL_REQUEST_COMMENT_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "repo",
  "number",
  "authors",
  "authorLogin",
  "start",
];

/**
 * Exact keys, settings, locator, author filter and the one start, refused
 * rather than corrected, like a discussion resolution Watch's
 * ({@link githubThreadResolutionCreateSource}). The filter is required and
 * never broadened: `all`, `bots`, or `user` with a bare GitHub username
 * (no `@`, no link), and a username with no other filter.
 */
function githubPullRequestCommentCreateSource(
  command: GithubPullRequestCommentWatchCreate,
): GithubPullRequestCommentWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some(
      (key) => !GITHUB_PULL_REQUEST_COMMENT_CREATE_KEYS.includes(key),
    )
  )
    throw new WatchCommandError(
      "A pull request comment Watch takes only its repository, pull request, comment authors and start.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubPullRequestComment" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo } = command;
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubThreadResolutionPullNumber(command.number))
    throw new WatchCommandError(
      "Enter the pull request number (at most 2147483647).",
    );
  const { authors } = fields;
  if (authors !== "all" && authors !== "bots" && authors !== "user")
    throw new WatchCommandError(
      "Choose whose comments count: everyone's, bots' or one user's.",
    );
  if (authors !== "user" && "authorLogin" in fields)
    throw new WatchCommandError(
      "A username applies only when one user's comments count.",
    );
  if (authors === "user" && !isGithubWatchLogin(fields.authorLogin))
    throw new WatchCommandError(
      "Enter the GitHub username without @, like octocat.",
    );
  if (command.start !== "now")
    throw new WatchCommandError(
      "A pull request comment Watch only counts comments posted after it starts.",
    );
  const locator = {
    kind: "githubPullRequestComment" as const,
    repo,
    number: command.number,
    start: { kind: "now" as const },
  };
  return authors === "user"
    ? { ...locator, authors, authorLogin: fields.authorLogin as string }
    : { ...locator, authors };
}

/**
 * Prove the GitHub route's account and that the pull request is open, and
 * for a named filter look up the account the username names now: never the
 * checking account, which fails as `userSelf`. A preview stops there and
 * reads no comment. An `execution`, a manual create or an approved one,
 * then reads the pull request's complete comment list as the baseline, every
 * comment whoever wrote it, and reads the pull request again: it must be the
 * same one and still open. With a reviewed binding, only that route,
 * account, pull request and (named only) author account are accepted: the
 * pins are checked before any read, and a username that names another
 * account now (renamed or reassigned since the review) fails before the
 * comment list. Authority, target and expiry are checked synchronously
 * right before every request leaves (`beforeDispatch`), so the first barred
 * send stops the create unsent. A preview has no execution, but runs its
 * proposer's `previewAllowed` (caller, target, cancellation) and the expiry
 * check the same way at each of its sends and after its last read, so a
 * proposal its caller can no longer make reads nothing more and yields no
 * card. One deadline and one create slot cover every read. The username is
 * never looked up again after creation.
 */
async function resolveGithubPullRequestCommentCreate(
  command: GithubPullRequestCommentWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubPullRequestCommentCreateBinding;
    assertAllowed: () => void;
  },
  previewAllowed?: () => void,
) {
  const requestedAtMs = Date.now();
  const source = githubPullRequestCommentCreateSource(command);
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  const named = source.authors === "user";
  if (
    binding &&
    (Object.keys(binding).sort().join() !==
      (named
        ? "authorAccountId,authority,pullRequestNodeId,source"
        : "authority,pullRequestNodeId,source") ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The pull request comment Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed pull request: without its pin it
  // would adopt whatever the number names now.
  if (binding && !isGithubNodeId(binding.pullRequestNodeId))
    throw new WatchCommandError(
      "The reviewed pull request is missing. Ask for the Watch again.",
    );
  // Nor would a named filter without the account it reviewed.
  if (
    binding &&
    named &&
    (!isGithubWatchNumber(binding.authorAccountId) ||
      binding.authorAccountId === binding.authority.accountId)
  )
    throw new WatchCommandError(
      "The reviewed GitHub user is missing. Ask for the Watch again.",
    );
  // The executing or proposing authority's own refusal passes through as is.
  let refusal: unknown;
  const assertAllowed = execution ? execution.assertAllowed : previewAllowed;
  const allowed = () => {
    if (!assertAllowed) return;
    try {
      assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(assertAllowed ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    const pull = await github.pullRequest(
      source.number,
      binding?.pullRequestNodeId,
    );
    github.assertCurrent();
    const closed = () =>
      new WatchCommandError(
        "This pull request isn't open, so its comments can't be watched.",
      );
    if (pull.state !== "open") throw closed();
    let authorAccountId: number | undefined;
    if (source.authors === "user") {
      allowed();
      authorAccountId = await github.userAccountId(pull, source.authorLogin);
      github.assertCurrent();
      if (binding && authorAccountId !== binding.authorAccountId)
        throw new WatchCommandError(
          "This GitHub username now names a different account than the one reviewed. Ask for the Watch again.",
        );
    }
    let seen: GithubPullRequestCommentCreatePlan["seen"];
    if (execution) {
      allowed();
      // The observation boundary: every comment this list shows is seen.
      const comments = await github.pullRequestComments(pull);
      allowed();
      github.assertCurrent();
      seen = githubPullRequestCommentBaseline(comments);
      if (!seen) throw new WatchGithubError("prCommentLimit");
      const confirmed = await github.pullRequest(source.number, pull.nodeId);
      github.assertCurrent();
      if (confirmed.state !== "open") throw closed();
    }
    // After the last read: nothing is planned for an authority lost in it.
    allowed();
    const plan: GithubPullRequestCommentCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        pullRequestNodeId: pull.nodeId,
        ...(authorAccountId === undefined ? {} : { authorAccountId }),
      },
      ...(seen ? { seen } : {}),
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

/** Every key an issue create may carry; all but the expiry are required. */
const GITHUB_ISSUE_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "repo",
  "number",
  "event",
  "start",
];

/**
 * Exact keys, settings, locator, event and start, refused rather than
 * corrected, like a pull request comment Watch's
 * ({@link githubPullRequestCommentCreateSource}): an issue number GraphQL
 * reads as an `Int`, `closed` or `reopened`, and `includeCurrent` only for
 * `closed`. Nothing is read for a refused request.
 */
function githubIssueCreateSource(
  command: GithubIssueWatchCreate,
): GithubIssueWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some((key) => !GITHUB_ISSUE_CREATE_KEYS.includes(key))
  )
    throw new WatchCommandError(
      "An issue Watch takes only its repository, issue number, event and start.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubIssueState" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo, number } = command;
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubIssueWatchNumber(number))
    throw new WatchCommandError("Enter the issue number (at most 2147483647).");
  const event = GITHUB_ISSUE_WATCH_EVENTS.find((item) => item === fields.event);
  if (!event) throw new WatchCommandError("Choose closed or reopened.");
  if (fields.start !== "now" && fields.start !== "includeCurrent")
    throw new WatchCommandError("Choose where the Watch starts.");
  if (!githubIssueWatchStartAllowed(event, fields.start))
    throw new WatchCommandError(
      "A reopen only counts once the Watch has seen the issue closed. Start from now.",
    );
  return {
    kind: "githubIssueState",
    repo,
    number,
    event,
    start: { kind: fields.start },
  };
}

/**
 * Prove the GitHub route's account and that the number names an issue,
 * never a pull request, with one account proof and one issue read. A
 * preview stops there: its state is never kept, shown or bound, and only
 * the issue's node ID is pinned for the approval. An `execution`, a manual
 * create or an approved one, keeps its own read as the baseline. With a
 * reviewed binding, only that route, account and issue node are accepted:
 * the whole binding is checked before any read, and the issue answered must
 * be that node. Authority, target and expiry are checked synchronously
 * right before every request leaves (`beforeDispatch`), after each await
 * and after the last read, so the first barred send stops the create
 * unsent; a preview runs its proposer's `previewAllowed` the same way. One
 * deadline and one create slot cover every read.
 */
async function resolveGithubIssueCreate(
  command: GithubIssueWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubIssueCreateBinding;
    assertAllowed: () => void;
  },
  previewAllowed?: () => void,
) {
  const requestedAtMs = Date.now();
  const source = githubIssueCreateSource(command);
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !== "authority,issueNodeId,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The issue Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed issue: without its pin it would
  // adopt whatever the number names now.
  if (binding && !isGithubThreadId(binding.issueNodeId))
    throw new WatchCommandError(
      "The reviewed issue is missing. Ask for the Watch again.",
    );
  // The executing or proposing authority's own refusal passes through as is.
  let refusal: unknown;
  const assertAllowed = execution ? execution.assertAllowed : previewAllowed;
  const allowed = () => {
    if (!assertAllowed) return;
    try {
      assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(assertAllowed ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    const issue = await github.issue(source.number, binding?.issueNodeId);
    github.assertCurrent();
    // After the last read: nothing is planned for an authority lost in it.
    allowed();
    const plan: GithubIssueCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        issueNodeId: issue.nodeId,
      },
      ...(execution ? { observed: { issueState: issue.state } } : {}),
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

/**
 * Exact keys, settings, locator, author filter and the one start, refused
 * rather than corrected, like a pull request comment Watch's
 * ({@link githubPullRequestCommentCreateSource}): an issue number GraphQL
 * reads as an `Int`, an explicit filter never broadened, a bare username
 * only with, and always with, one user's comments. Nothing is read for a
 * refused request.
 */
function githubIssueCommentCreateSource(
  command: GithubIssueCommentWatchCreate,
): GithubIssueCommentWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    // The same keys as a pull request comment create.
    Object.keys(fields).some(
      (key) => !GITHUB_PULL_REQUEST_COMMENT_CREATE_KEYS.includes(key),
    )
  )
    throw new WatchCommandError(
      "An issue comment Watch takes only its repository, issue number, comment authors and start.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubIssueComment" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo, number } = command;
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubIssueWatchNumber(number))
    throw new WatchCommandError("Enter the issue number (at most 2147483647).");
  const { authors } = fields;
  if (authors !== "all" && authors !== "bots" && authors !== "user")
    throw new WatchCommandError(
      "Choose whose comments count: everyone's, bots' or one user's.",
    );
  if (authors !== "user" && "authorLogin" in fields)
    throw new WatchCommandError(
      "A username applies only when one user's comments count.",
    );
  if (authors === "user" && !isGithubWatchLogin(fields.authorLogin))
    throw new WatchCommandError(
      "Enter the GitHub username without @, like octocat.",
    );
  if (fields.start !== "now")
    throw new WatchCommandError(
      "An issue comment Watch only counts comments posted after it starts.",
    );
  const locator = {
    kind: "githubIssueComment" as const,
    repo,
    number,
    start: { kind: "now" as const },
  };
  return authors === "user"
    ? { ...locator, authors, authorLogin: fields.authorLogin as string }
    : { ...locator, authors };
}

/**
 * Prove the GitHub route's account and that the number names an issue,
 * open or closed, never a pull request, and for a named filter look up the
 * account the username names now, through the very issue that read proved
 * (`userAccountId`): never the checking account, which fails as
 * `userSelf`. A preview stops there and reads no comment. An `execution`, a
 * manual create or an approved one, then reads the issue's complete comment
 * list as the baseline, every comment whoever wrote it; the issue's state
 * is never confirmed, as a closed issue is watched too. With a reviewed
 * binding, only that route, account, issue node and (named only) author
 * account are accepted: the pins are checked before any read, and a
 * username that names another account now (renamed or reassigned since the
 * review) fails before the comment list. Authority, target and expiry are
 * checked synchronously right before every request leaves
 * (`beforeDispatch`), after each await and after the last read, so the
 * first barred send stops the create unsent; a preview runs its proposer's
 * `previewAllowed` the same way. One deadline and one create slot cover
 * every read. The username is never looked up again after creation.
 */
async function resolveGithubIssueCommentCreate(
  command: GithubIssueCommentWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubIssueCommentCreateBinding;
    assertAllowed: () => void;
  },
  previewAllowed?: () => void,
) {
  const requestedAtMs = Date.now();
  const source = githubIssueCommentCreateSource(command);
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  const named = source.authors === "user";
  if (
    binding &&
    (Object.keys(binding).sort().join() !==
      (named
        ? "authorAccountId,authority,issueNodeId,source"
        : "authority,issueNodeId,source") ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The issue comment Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed issue: without its pin it would
  // adopt whatever the number names now.
  if (binding && !isGithubThreadId(binding.issueNodeId))
    throw new WatchCommandError(
      "The reviewed issue is missing. Ask for the Watch again.",
    );
  // Nor would a named filter without the account it reviewed.
  if (
    binding &&
    named &&
    (!isGithubWatchNumber(binding.authorAccountId) ||
      binding.authorAccountId === binding.authority.accountId)
  )
    throw new WatchCommandError(
      "The reviewed GitHub user is missing. Ask for the Watch again.",
    );
  // The executing or proposing authority's own refusal passes through as is.
  let refusal: unknown;
  const assertAllowed = execution ? execution.assertAllowed : previewAllowed;
  const allowed = () => {
    if (!assertAllowed) return;
    try {
      assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(assertAllowed ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    // The very object this read returns is the username lookup's subject.
    const issue = await github.issue(source.number, binding?.issueNodeId);
    github.assertCurrent();
    let authorAccountId: number | undefined;
    if (source.authors === "user") {
      allowed();
      authorAccountId = await github.userAccountId(issue, source.authorLogin);
      github.assertCurrent();
      if (binding && authorAccountId !== binding.authorAccountId)
        throw new WatchCommandError(
          "This GitHub username now names a different account than the one reviewed. Ask for the Watch again.",
        );
    }
    let seen: GithubIssueCommentCreatePlan["seen"];
    if (execution) {
      allowed();
      // The observation boundary: every comment this list shows is seen.
      const comments = await github.issueComments(source.number, issue.nodeId);
      allowed();
      github.assertCurrent();
      seen = githubIssueCommentBaseline(comments);
      if (!seen) throw new WatchGithubError("issueCommentLimit");
    }
    // After the last read: nothing is planned for an authority lost in it.
    allowed();
    const plan: GithubIssueCommentCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...github.binding },
        issueNodeId: issue.nodeId,
        ...(authorAccountId === undefined ? {} : { authorAccountId }),
      },
      ...(seen ? { seen } : {}),
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

const GITHUB_REVIEW_REQUEST_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "repo",
  "recipient",
  "start",
];

/**
 * Exact keys, settings, repository, recipient and the one start, refused
 * rather than corrected: no pull request number, reviewer, team, event or
 * pin, a recipient named explicitly and never defaulted. Nothing is read
 * for a refused request.
 */
function githubReviewRequestCreateSource(
  command: GithubReviewRequestWatchCreate,
): GithubReviewRequestWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some(
      (key) => !GITHUB_REVIEW_REQUEST_CREATE_KEYS.includes(key),
    )
  )
    throw new WatchCommandError(
      "A review request Watch takes only its repository, whose requests count and its start.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubReviewRequest" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo } = command;
  if (!githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  const recipient = GITHUB_REVIEW_REQUEST_RECIPIENTS.find(
    (item) => item === fields.recipient,
  );
  if (!recipient)
    throw new WatchCommandError("Choose whose review requests count.");
  if (fields.start !== "includeCurrent")
    throw new WatchCommandError(
      "A review request Watch always counts requests already pending.",
    );
  return {
    kind: "githubReviewRequest",
    repo,
    recipient,
    start: { kind: "includeCurrent" },
  };
}

/**
 * Prove the GitHub route's account and the repository. A preview stops
 * after one repository read: it lists no pull request, reads no team, and
 * pins only the repository's node ID for the approval. An `execution`, a
 * manual create or an approved one, scans the repository's open pull
 * requests whole (`reviewRequests`) and, for a choice including teams,
 * reads the account's team membership, so the requests counting now become
 * the Watch's set and owe a match at once. With a reviewed binding, only
 * that route, account and repository node are accepted: the whole binding
 * is checked before any read, and the scan's first page must name that
 * node. Authority, target and expiry are checked synchronously right before
 * every request leaves (`beforeDispatch`), after each await and after the
 * last read, so the first barred send stops the create unsent; a preview
 * runs its proposer's `previewAllowed` the same way. One deadline and one
 * create slot cover every read.
 */
async function resolveGithubReviewRequestCreate(
  command: GithubReviewRequestWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubReviewRequestCreateBinding;
    assertAllowed: () => void;
  },
  previewAllowed?: () => void,
) {
  const requestedAtMs = Date.now();
  const source = githubReviewRequestCreateSource(command);
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !==
      "authority,repositoryNodeId,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The review request Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed repository: without its pin it
  // would adopt whatever the name points at now.
  if (binding && !isGithubThreadId(binding.repositoryNodeId))
    throw new WatchCommandError(
      "The reviewed repository is missing. Ask for the Watch again.",
    );
  let refusal: unknown;
  const assertAllowed = execution ? execution.assertAllowed : previewAllowed;
  const allowed = () => {
    if (!assertAllowed) return;
    try {
      assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(assertAllowed ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    const settings = {
      name,
      source,
      reaction: { kind: "promptSession" as const, prompt },
      frequency,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      authority: { ...github.binding },
    };
    if (!execution) {
      const repositoryNodeId = await github.reviewRequestRepository();
      github.assertCurrent();
      allowed();
      const plan: GithubReviewRequestCreatePlan = {
        definition: { ...settings, repositoryNodeId },
      };
      return { plan, github };
    }
    // Me reads no Team field and no team. A team choice needs them all:
    // GitHub refusing them or hiding a reviewer fails it (`teamDetail`),
    // never falling back to Me.
    const scan = await github.reviewRequests(
      binding?.repositoryNodeId,
      source.recipient === "me" ? {} : { teams: () => true },
    );
    github.assertCurrent();
    allowed();
    if (source.recipient !== "me" && !githubReviewRequestScanHasTeams(scan))
      throw new WatchGithubError("teamDetail");
    const membership =
      source.recipient === "me" ? undefined : await github.teamMembership();
    github.assertCurrent();
    // After the last read: nothing is planned for an authority lost in it.
    allowed();
    const definition: GithubReviewRequestWatchDefinition = {
      ...settings,
      repositoryNodeId: scan.repositoryNodeId,
    };
    const step = githubReviewRequestStep(
      definition,
      { reviewRequests: [] },
      reviewRequestMatchesFor(
        scan,
        source.recipient,
        github.binding.accountId,
        membership,
      ),
      true,
    );
    if ("error" in step) throw new WatchGithubError(step.error);
    const plan: GithubReviewRequestCreatePlan = {
      definition,
      observed: {
        cursor: step.cursor,
        ...(step.match ? { match: step.match } : {}),
      },
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

const GITHUB_ACTIONS_RUN_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "url",
  "repo",
  "runId",
];

/**
 * Exact keys, settings and one run, refused rather than corrected: Once
 * only, and exactly one of the run's link or its repository and numeric run
 * ID (`githubActionsRunLocator`), never both, a part of either, an attempt,
 * a job, an event or a pin. Nothing is read, the account included, for a
 * refused request.
 */
function githubActionsRunCreateSource(
  command: GithubActionsRunWatchCreate,
): GithubActionsRunWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some(
      (key) => !GITHUB_ACTIONS_RUN_CREATE_KEYS.includes(key),
    )
  )
    throw new WatchCommandError(
      "An Actions run Watch takes only the run's link, or its repository and run ID.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubActionsRun" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  if (fields.frequency !== "once")
    throw new WatchCommandError(
      "An Actions run Watch prompts once, when the run finishes.",
    );
  const locator = githubActionsRunLocator(fields);
  if (!locator)
    throw new WatchCommandError(
      "Enter the run's link, like https://github.com/octo-org/web/actions/runs/123, or its repository and run ID.",
    );
  return { kind: "githubActionsRun", ...locator };
}

/**
 * Prove the GitHub route's account and read the run once (`actionsRun`):
 * GitHub must show that run in that repository. A preview stops there: it
 * pins the run's identity for the approval and owes nothing, whatever the
 * run's state. An `execution`, a manual create or an approved one, reads the
 * run again, so the attempt it proves becomes the Watch's cursor and, when
 * that attempt has completed, owes its one match at once (`current`). With a
 * reviewed binding, only that route, account and run identity are accepted:
 * the whole binding is checked before any read, and the read must prove the
 * pinned run. Authority, target and expiry are checked synchronously right
 * before every request leaves (`beforeDispatch`), after each await and after
 * the last read, so the first barred send stops the create unsent; a
 * preview runs its proposer's `previewAllowed` the same way. One deadline
 * and one create slot cover both reads.
 */
async function resolveGithubActionsRunCreate(
  command: GithubActionsRunWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubActionsRunCreateBinding;
    assertAllowed: () => void;
  },
  previewAllowed?: () => void,
) {
  const requestedAtMs = Date.now();
  const source = githubActionsRunCreateSource(command);
  const { expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !== "actionsRunPin,authority,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The Actions run Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed run: without its pins it would
  // adopt whatever the locator names now.
  if (binding && !isGithubActionsRunPins(binding.actionsRunPin))
    throw new WatchCommandError(
      "The reviewed run is missing. Ask for the Watch again.",
    );
  let refusal: unknown;
  const assertAllowed = execution ? execution.assertAllowed : previewAllowed;
  const allowed = () => {
    if (!assertAllowed) return;
    try {
      assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(assertAllowed ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    const run = await github.actionsRun(source.runId, binding?.actionsRunPin);
    github.assertCurrent();
    // After the last read: nothing is planned for an authority lost in it.
    allowed();
    const definition: GithubActionsRunWatchDefinition = {
      name,
      source,
      reaction: { kind: "promptSession" as const, prompt },
      frequency: "once",
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      authority: { ...github.binding },
      actionsRunPin: githubActionsRunPinsOf(run),
    };
    if (!execution) {
      const plan: GithubActionsRunCreatePlan = { definition };
      return { plan, github };
    }
    const step = githubActionsRunStep(source, undefined, run, true);
    if ("error" in step) throw new WatchGithubError(step.error);
    const plan: GithubActionsRunCreatePlan = {
      definition,
      observed: {
        cursor: step.cursor,
        ...(step.match ? { match: step.match } : {}),
      },
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

const GITHUB_ACTIONS_WORKFLOW_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "repo",
  "workflowFile",
  "event",
];

/**
 * Exact keys, settings and one workflow, refused rather than corrected:
 * its repository as `owner/repo`, its file name as it is in
 * `.github/workflows` (`isGithubActionsWorkflowFile`), which completions
 * count, and Once or Continuous. Never a link, run, attempt, branch, start
 * or pin. Nothing is read, the account included, for a refused request.
 */
function githubActionsWorkflowCreateSource(
  command: GithubActionsWorkflowWatchCreate,
): GithubActionsWorkflowWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (
    Object.keys(fields).some(
      (key) => !GITHUB_ACTIONS_WORKFLOW_CREATE_KEYS.includes(key),
    )
  )
    throw new WatchCommandError(
      "A workflow Watch takes only its repository, workflow file and which completions count.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "githubActionsWorkflow" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const { repo, workflowFile, event } = fields;
  if (typeof repo !== "string" || !githubWatchRepo(repo))
    throw new WatchCommandError(
      "Enter the repository as owner/repo, like octo-org/web.",
    );
  if (!isGithubActionsWorkflowFile(workflowFile))
    throw new WatchCommandError(
      "Enter the workflow's file name as it is in .github/workflows, like deploy.yml.",
    );
  if (!isGithubActionsWorkflowEvent(event))
    throw new WatchCommandError(
      "Choose which completions count: failures, or every completion.",
    );
  return { kind: "githubActionsWorkflow", repo, workflowFile, event };
}

/**
 * Prove the GitHub route's account, the repository, the workflow and its
 * first page of runs (`actionsWorkflow`). A preview stops there: it pins
 * the repository and workflow IDs for the approval and owes and saves
 * nothing. An `execution`, a manual create or an approved one, reads them
 * again, and that first page becomes the Watch's baseline
 * (`githubWorkflowBaseline`): every run already finished on it is consumed
 * silently, every unfinished one followed. No run before it ever prompts.
 * With a reviewed binding, only that route, account, source and pins are
 * accepted: the whole binding is checked before any read, and the read
 * must prove the pinned workflow. Authority, target and expiry are checked
 * synchronously right before every request leaves (`beforeDispatch`),
 * after each await and after the last read, so the first barred send stops
 * the create unsent; a preview runs its proposer's `previewAllowed` the
 * same way. One deadline and one create slot cover every read.
 */
async function resolveGithubActionsWorkflowCreate(
  command: GithubActionsWorkflowWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GithubActionsWorkflowCreateBinding;
    assertAllowed: () => void;
  },
  previewAllowed?: () => void,
) {
  const requestedAtMs = Date.now();
  const source = githubActionsWorkflowCreateSource(command);
  const { expiresAtMs, frequency } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !==
      "actionsWorkflowPin,authority,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The workflow Watch changed. Ask for the Watch again.",
    );
  if (binding && !isWatchGithubBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed GitHub connection is missing. Ask for the Watch again.",
    );
  // An approval executes only the reviewed workflow: without its pins it
  // would adopt whatever the file name names now.
  if (binding && !isGithubWorkflowPins(binding.actionsWorkflowPin))
    throw new WatchCommandError(
      "The reviewed workflow is missing. Ask for the Watch again.",
    );
  let refusal: unknown;
  const assertAllowed = execution ? execution.assertAllowed : previewAllowed;
  const allowed = () => {
    if (!assertAllowed) return;
    try {
      assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const { owner, repo } = githubWatchRepo(source.repo)!;
    const github = await watchGithubBatch({
      signal: createSignal(signal),
      ...(assertAllowed ? { beforeDispatch: allowed } : {}),
    }).connect({ owner, repo }, binding?.authority);
    allowed();
    // Page 1 alone: the baseline never needs a deeper page. Execution
    // proves the reviewed repository before it reads the workflow it names.
    const scan = await github.actionsWorkflow(
      source.workflowFile,
      binding?.actionsWorkflowPin,
      { proveRepository: true },
    );
    github.assertCurrent();
    // After the last read: nothing is planned for an authority lost in it.
    allowed();
    const definition: GithubActionsWorkflowWatchDefinition = {
      name,
      source,
      reaction: { kind: "promptSession" as const, prompt },
      frequency,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      authority: { ...github.binding },
      actionsWorkflowPin: githubWorkflowPinsOf(scan.pins),
    };
    if (!execution) {
      const plan: GithubActionsWorkflowCreatePlan = { definition };
      return { plan, github };
    }
    const plan: GithubActionsWorkflowCreatePlan = {
      definition,
      observed: {
        cursor: { actionsWorkflow: githubWorkflowBaseline(scan.prefix) },
      },
    };
    return { plan, github };
  } catch (error) {
    if (error === refusal || error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(
      error instanceof WatchGithubError
        ? error.message
        : "Couldn't read GitHub. Check the connection and try again.",
    );
  } finally {
    finish();
  }
}

const GMAIL_CREATE_KEYS = [
  "kind",
  "sessionId",
  "name",
  "prompt",
  "frequency",
  "expiresAtMs",
  "source",
  "threadId",
  "senderEmail",
];

/**
 * Exact keys, settings, one thread and at most one sender, refused rather
 * than corrected: the thread as its Gmail API ID (outer spaces trimmed, no
 * control character, never a link or search) and the sender as one
 * canonical address (`normalizeGmailWatchSender`). A sender sent at all
 * must be one: a blank or malformed filter is refused, never dropped.
 * Never a cursor, account, start or event. Nothing is read, the account
 * included, for a refused request.
 */
function gmailCreateSource(
  command: GmailThreadReplyWatchCreate,
): GmailThreadReplyWatchSource {
  const fields = command as unknown as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !GMAIL_CREATE_KEYS.includes(key)))
    throw new WatchCommandError(
      "A Gmail Watch takes only its thread ID and an optional sender address.",
    );
  if (
    fields.kind !== "create" ||
    fields.source !== "gmailThreadReply" ||
    typeof fields.sessionId !== "string" ||
    typeof fields.name !== "string" ||
    typeof fields.prompt !== "string" ||
    (fields.frequency !== "once" && fields.frequency !== "continuous") ||
    (fields.expiresAtMs !== undefined &&
      !Number.isSafeInteger(fields.expiresAtMs))
  )
    throw new WatchCommandError("This Watch request isn't valid.");
  const threadId = gmailWatchThreadId(fields.threadId);
  if (!threadId)
    throw new WatchCommandError(
      "Enter the Gmail thread ID exactly: letters, digits, - or _, like 18c2f0a1b2c3d4e5.",
    );
  if (!Object.hasOwn(fields, "senderEmail"))
    return { kind: "gmailThreadReply", threadId };
  const senderEmail = normalizeGmailWatchSender(fields.senderEmail);
  if (!senderEmail)
    throw new WatchCommandError(
      "Enter one sender email address, like name@example.com, or leave the sender out.",
    );
  return { kind: "gmailThreadReply", threadId, senderEmail };
}

/**
 * Prove the connected Google account and read the exact thread's message
 * metadata (`watchGmail.ts`). A preview stops there: it pins the account
 * binding for the approval and owes and saves nothing. An `execution`, a
 * manual create or an approved one, proves them again, and that read
 * becomes the Watch's silent baseline (`gmailBaseline`): every visible
 * message, excluded or not, is consumed. The baseline read never sends the
 * sender filter: From is not needed to consume what is there. With a
 * reviewed binding, only that account and source are accepted: the whole
 * binding is checked before any read, and a changed account fails
 * `identity_changed`, never rebinds. Authority, target and expiry are
 * checked synchronously at every gate of each read (`demand`), after each
 * await and after the last read; a preview runs its proposer's
 * `previewAllowed` the same way. One deadline and one create slot cover
 * every read.
 */
async function resolveGmailCreate(
  command: GmailThreadReplyWatchCreate,
  signal?: AbortSignal,
  execution?: {
    binding?: GmailCreateBinding;
    assertAllowed: () => void;
  },
  previewAllowed?: () => void,
): Promise<{ plan: GmailCreatePlan; live: GmailWatchAuthority }> {
  const requestedAtMs = Date.now();
  const source = gmailCreateSource(command);
  const { expiresAtMs, frequency } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = execution?.binding;
  if (
    binding &&
    (Object.keys(binding).sort().join() !== "authority,source" ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The Gmail Watch changed. Ask for the Watch again.",
    );
  if (binding && !isGmailWatchBinding(binding.authority))
    throw new WatchCommandError(
      "The reviewed Google connection is missing. Ask for the Watch again.",
    );
  let refusal: Error | undefined;
  const assertAllowed = execution ? execution.assertAllowed : previewAllowed;
  const allowed = () => {
    if (!assertAllowed) return;
    try {
      assertAllowed();
      assertCreateEdge(command, Date.now());
    } catch (error) {
      refusal ??=
        error instanceof Error ? error : new WatchCommandError(String(error));
      throw error;
    }
  };
  // A refusal at a gate cancels the read; the refusal is what is thrown.
  const demand = () => {
    try {
      allowed();
      return true;
    } catch {
      return false;
    }
  };
  const finish = startCreate();
  try {
    allowed();
    const readSignal = createSignal(signal);
    const identity = await identifyGmailWatch({
      signal: readSignal,
      demand,
      ...(binding ? { expected: gmailBindingOf(binding.authority) } : {}),
    });
    allowed();
    const check = await checkGmailWatchThread({
      signal: readSignal,
      demand,
      expected: gmailBindingOf(identity.binding),
      thread: { threadId: source.threadId },
    });
    // After the last read: nothing is planned for an authority lost in it.
    allowed();
    if (
      !identity.isCurrent() ||
      !check.isCurrent() ||
      !sameGmailWatchBinding(check.binding, identity.binding) ||
      check.threadId !== source.threadId
    )
      throw new GmailWatchError("identity_changed");
    const definition: GmailThreadReplyWatchDefinition = {
      name,
      source,
      reaction: { kind: "promptSession" as const, prompt },
      frequency,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      authority: gmailBindingOf(check.binding),
    };
    if (!execution) return { plan: { definition }, live: check };
    const cursor = gmailBaseline(check.messages);
    if (cursor === "overflow")
      throw new WatchCommandError(GMAIL_WATCH_TEXTS.overflow);
    return { plan: { definition, observed: { cursor } }, live: check };
  } catch (error) {
    if (refusal !== undefined) throw refusal;
    if (error instanceof WatchCommandError) throw error;
    throw new WatchCommandError(gmailWatchFailure(error).message);
  } finally {
    finish();
  }
}

/** Exact IDs only, refused rather than corrected: no link, name or rounding. */
function slackCreateSource(command: SlackWatchCreate): SlackThreadWatchSource {
  const channelId = command.channelId.trim();
  const threadTs = command.threadTs.trim();
  const actorUserId = command.actorUserId?.trim();
  if (!SLACK_CHANNEL_ID.test(channelId))
    throw new WatchCommandError(
      "Enter the Slack conversation ID, like C0123ABCD, G0123ABCD or D0123ABCD.",
    );
  if (!SLACK_TS.test(threadTs))
    throw new WatchCommandError(
      "Enter the thread's root timestamp with six digits after the dot, like 1717426730.000100.",
    );
  if (actorUserId !== undefined && !SLACK_USER_ID.test(actorUserId))
    throw new WatchCommandError(
      "Enter an exact Slack user ID, like U0123ABCD, or leave it empty.",
    );
  if (command.start !== "now" && command.start !== "afterRoot")
    throw new WatchCommandError("Choose where the Watch starts.");
  return {
    kind: "slackThreadReply",
    channelId,
    threadTs,
    ...(actorUserId ? { actorUserId } : {}),
    start: { kind: command.start },
  };
}

/**
 * Resolve a Slack Watch on the connected personal account, proving the exact
 * root. With a reviewed binding, only that account and the reviewed source
 * are accepted; the root is verified again either way.
 */
async function resolveSlackCreate(
  command: SlackWatchCreate,
  signal?: AbortSignal,
  approval?: { binding: SlackCreateBinding; assertAllowed: () => void },
): Promise<{ plan: SlackCreatePlan; live: SlackWatchConnection }> {
  const requestedAtMs = Date.now();
  const { frequency, expiresAtMs } = command;
  const name = cleanName(command.name);
  const prompt = cleanPrompt(command.prompt);
  const source = slackCreateSource(command);
  if (expiresAtMs !== undefined) assertExpiry(expiresAtMs, requestedAtMs);
  const binding = approval?.binding;
  if (
    binding &&
    (!isSlackWatchBinding(binding.authority) ||
      !isDeepStrictEqual(binding.source, source))
  )
    throw new WatchCommandError(
      "The Slack thread changed. Ask for the Watch again.",
    );
  const deadline = approval
    ? AbortSignal.timeout(APPROVAL_CREATE_MS)
    : undefined;
  const budget =
    deadline && signal
      ? AbortSignal.any([deadline, signal])
      : (deadline ?? signal);
  const assertAllowed = () => {
    budget?.throwIfAborted();
    if (approval) {
      approval.assertAllowed();
      assertCreateEdge(command, Date.now());
    }
  };
  const prove = async () => {
    assertAllowed();
    const finish = startCreate();
    try {
      const live = await connectSlackWatch({
        ...(binding ? { expected: binding.authority } : {}),
        signal: createSignal(budget),
      });
      if (binding && !sameSlackWatchBinding(live.binding, binding.authority))
        throw new SlackWatchError("identity_changed");
      // Never a Watch on the connected account's own replies: they never match.
      if (source.actorUserId === live.binding.userId)
        throw new WatchCommandError(
          "A Watch can't match its own Slack account.",
        );
      assertAllowed();
      await live.verify({
        channelId: source.channelId,
        threadTs: source.threadTs,
      });
      await live.assertCurrent();
      assertAllowed();
      return live;
    } finally {
      finish();
    }
  };
  try {
    let live: SlackWatchConnection;
    try {
      live = await prove();
    } catch (error) {
      if (!approval || !budget || !(error instanceof SlackWatchCooldown))
        throw error;
      const at = Date.now();
      if (
        (error.dispatched &&
          (error.retryAfterSeconds === undefined ||
            error.retryAfterSeconds * 1000 > APPROVAL_MAX_WAIT_MS)) ||
        error.until - at > APPROVAL_MAX_WAIT_MS ||
        Math.max(at, error.until) + CREATE_IO_MS >
          requestedAtMs + APPROVAL_CREATE_MS
      )
        throw error;
      // The first resolution and read slot have ended. Cap this separate
      // approval wait pool without tying up shared creation capacity.
      if (slackApprovalRetries >= 4) throw error;
      slackApprovalRetries++;
      try {
        await waitForSlackCooldown(Math.max(0, error.until - at), budget);
        live = await prove();
      } finally {
        slackApprovalRetries--;
      }
    }
    const plan: SlackCreatePlan = {
      definition: {
        name,
        source,
        reaction: { kind: "promptSession", prompt },
        frequency,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        authority: { ...live.binding },
      },
      requestedAtMs,
    };
    return { plan, live };
  } catch (error) {
    if (budget?.aborted)
      throw new WatchCommandError(
        new SlackWatchError(approval ? "timeout" : "cancelled").message,
      );
    if (error instanceof SlackWatchError)
      throw new WatchCommandError(error.message);
    throw error;
  }
}

function waitForSlackCooldown(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new SlackWatchError("cancelled"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * Resolve what the approval will show without writing a Watch. A pull
 * request comment, issue, issue comment or review request preview also
 * runs `previewAllowed` at each send and after its last read
 * (`resolveGithubPullRequestCommentCreate`, `resolveGithubIssueCreate`,
 * `resolveGithubIssueCommentCreate`, `resolveGithubReviewRequestCreate`).
 */
export async function previewWatchCreate(
  command: WatchCreate,
  signal?: AbortSignal,
  previewAllowed?: () => void,
): Promise<WatchCreatePlan> {
  assertWatchTarget(command.sessionId);
  if (command.source === "githubPullRequestState")
    return (await resolveGithubCreate(command, signal)).plan;
  if (command.source === "githubCi")
    return (await resolveGithubCiCreate(command, signal)).plan;
  if (command.source === "githubPullRequestReview")
    return (await resolveGithubReviewCreate(command, signal)).plan;
  if (command.source === "githubReviewThreadReply")
    return (await resolveGithubThreadReplyCreate(command, signal)).plan;
  if (command.source === "githubReviewThreadResolved")
    return (await resolveGithubThreadResolutionCreate(command, signal)).plan;
  if (command.source === "githubIssueState")
    return (
      await resolveGithubIssueCreate(command, signal, undefined, previewAllowed)
    ).plan;
  if (command.source === "githubIssueComment")
    return (
      await resolveGithubIssueCommentCreate(
        command,
        signal,
        undefined,
        previewAllowed,
      )
    ).plan;
  if (command.source === "githubActionsRun")
    return (
      await resolveGithubActionsRunCreate(
        command,
        signal,
        undefined,
        previewAllowed,
      )
    ).plan;
  if (command.source === "githubActionsWorkflow")
    return (
      await resolveGithubActionsWorkflowCreate(
        command,
        signal,
        undefined,
        previewAllowed,
      )
    ).plan;
  if (command.source === "githubReviewRequest")
    return (
      await resolveGithubReviewRequestCreate(
        command,
        signal,
        undefined,
        previewAllowed,
      )
    ).plan;
  if (command.source === "githubPullRequestComment")
    return (
      await resolveGithubPullRequestCommentCreate(
        command,
        signal,
        undefined,
        previewAllowed,
      )
    ).plan;
  if (command.source === "gmailThreadReply")
    return (
      await resolveGmailCreate(command, signal, undefined, previewAllowed)
    ).plan;
  return command.source === "slackThreadReply"
    ? (await resolveSlackCreate(command, signal)).plan
    : (await resolveJiraCreate(command, signal)).plan;
}

function assertCreateEdge(command: WatchCreate, now: number): void {
  assertWatchTarget(command.sessionId);
  if (command.expiresAtMs !== undefined && command.expiresAtMs <= now)
    throw new WatchCommandError("The expiry has passed. Choose a later time.");
}

/**
 * Insert a proven CI Watch with its baseline, and the match an explicit
 * includeCurrent owes now. Synchronous: callers recheck everything first.
 */
function insertGithubCi(
  sessionId: string,
  plan: GithubCiCreatePlan,
  now: number,
): string {
  const { definition, observedCi } = plan;
  const { source } = definition;
  // Only an explicit includeCurrent lets the outcome found now match.
  const matchesNow =
    source.start.kind === "includeCurrent" &&
    githubCiEventHolds(source.event, observedCi.outcome);
  const id = watchStore.createGithub(
    sessionId,
    definition,
    observedCi,
    now,
    now + GITHUB_WATCH_INTERVAL_MS,
    matchesNow
      ? {
          id: randomUUID(),
          matchedAtMs: now,
          count: 1,
          ci: githubCiMatchRef(source, observedCi, true),
        }
      : undefined,
  );
  if (matchesNow && targetState(sessionId) === "open")
    wakeSessionDelivery(sessionId);
  return id;
}

/**
 * Same create for a manual connection and a pinned agent approval. A
 * binding only ever comes from the server's own approval context.
 */
export async function saveWatchCreate(
  command: WatchCreate,
  assertAllowed: () => void,
  binding?: WatchCreateBinding,
): Promise<string> {
  assertWatchTarget(command.sessionId);
  if (command.source === "githubPullRequestState") {
    if (binding && !isGithubBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    const { plan, github } = await resolveGithubCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : undefined,
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent())
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    const { definition, observed } = plan;
    const { source } = definition;
    // Only an explicit includeCurrent lets the state found now match; a head
    // change or conflict never matches at creation.
    const currentEvent =
      (source.event === "merged" || source.event === "closed") &&
      source.start.kind === "includeCurrent" &&
      observed.prState === source.event
        ? source.event
        : undefined;
    const matchesNow = currentEvent !== undefined;
    const id = watchStore.createGithub(
      command.sessionId,
      definition,
      observed,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
      matchesNow
        ? {
            id: randomUUID(),
            matchedAtMs: now,
            count: 1,
            pullRequest: {
              kind: source.kind,
              repo: source.repo,
              number: source.number,
              event: currentEvent,
              current: true,
            },
          }
        : undefined,
    );
    if (matchesNow && targetState(command.sessionId) === "open")
      wakeSessionDelivery(command.sessionId);
    return id;
  }
  if (command.source === "githubCi") {
    if (binding && !isGithubCiBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    const { plan, github } = await resolveGithubCiCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : undefined,
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent())
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    return insertGithubCi(command.sessionId, plan, now);
  }
  if (command.source === "githubPullRequestReview") {
    if (binding && !isGithubReviewBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubReviewCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.reviewed)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The baseline holds every submitted review seen, so none matches now.
    return watchStore.createGithub(
      command.sessionId,
      plan.definition,
      plan.reviewed,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
    );
  }
  if (command.source === "githubReviewThreadReply") {
    if (binding && !isGithubThreadReplyBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubThreadReplyCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.answered)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The baseline holds every direct reply seen, so none matches now.
    return watchStore.createGithub(
      command.sessionId,
      plan.definition,
      plan.answered,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
    );
  }
  if (command.source === "githubReviewThreadResolved") {
    if (binding && !isGithubThreadResolutionBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubThreadResolutionCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.baseline)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The baseline is the state the selected thread read showed, resolved
    // or not, so nothing matches now.
    return watchStore.createGithub(
      command.sessionId,
      { ...plan.definition, threadId: plan.baseline.threadId },
      plan.baseline.cursor,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
    );
  }
  if (command.source === "githubPullRequestComment") {
    if (binding && !isGithubPullRequestCommentBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubPullRequestCommentCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.seen)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The baseline holds every comment seen, whoever wrote it, so none
    // matches now.
    return watchStore.createGithub(
      command.sessionId,
      plan.definition,
      plan.seen,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
    );
  }
  if (command.source === "githubIssueState") {
    if (binding && !isGithubIssueBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubIssueCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.observed)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // Only an explicit includeCurrent on an issue this create saw closed
    // owes a match now, pending in the same write as the baseline.
    const current = githubIssueCurrentMatch(
      plan.definition.source,
      plan.observed.issueState,
    );
    const id = watchStore.createGithub(
      command.sessionId,
      plan.definition,
      plan.observed,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
      current ? { id: randomUUID(), matchedAtMs: now, ...current } : undefined,
    );
    if (current && targetState(command.sessionId) === "open")
      wakeSessionDelivery(command.sessionId);
    return id;
  }
  if (command.source === "githubIssueComment") {
    if (binding && !isGithubIssueCommentBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubIssueCommentCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.seen)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The baseline holds every comment seen, whoever wrote it, so none
    // matches now, and nothing is owed.
    return watchStore.createGithub(
      command.sessionId,
      plan.definition,
      plan.seen,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
    );
  }
  if (command.source === "githubReviewRequest") {
    if (binding && !isGithubReviewRequestBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubReviewRequestCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.observed)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The requests counting now are the set, and any of them owes a match,
    // pending in the same write as the set and its history.
    const { cursor, match } = plan.observed;
    const id = watchStore.createGithub(
      command.sessionId,
      plan.definition,
      cursor,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
      match ? { id: randomUUID(), matchedAtMs: now, ...match } : undefined,
    );
    if (match && targetState(command.sessionId) === "open")
      wakeSessionDelivery(command.sessionId);
    return id;
  }
  if (command.source === "githubActionsRun") {
    if (binding && !isGithubActionsRunBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubActionsRunCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.observed)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The attempt read now is the cursor; a completed one owes its match,
    // pending in the same write as the cursor and its history.
    const { cursor, match } = plan.observed;
    const id = watchStore.createGithub(
      command.sessionId,
      plan.definition,
      cursor,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
      match ? { id: randomUUID(), matchedAtMs: now, ...match } : undefined,
    );
    if (match && targetState(command.sessionId) === "open")
      wakeSessionDelivery(command.sessionId);
    return id;
  }
  if (command.source === "githubActionsWorkflow") {
    if (binding && !isGithubActionsWorkflowBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each send.
    const { plan, github } = await resolveGithubActionsWorkflowCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!github.isCurrent() || !plan.observed)
      throw new WatchCommandError(
        "The GitHub connection changed during setup.",
      );
    // The first page read now is the baseline: nothing on it is owed.
    return watchStore.createGithub(
      command.sessionId,
      plan.definition,
      plan.observed.cursor,
      now,
      now + GITHUB_WATCH_INTERVAL_MS,
    );
  }
  if (command.source === "gmailThreadReply") {
    if (binding && !isGmailBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    // A manual create is an execution too: its connection guards each gate.
    const { plan, live } = await resolveGmailCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : { assertAllowed },
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!live.isCurrent() || !plan.observed)
      throw new WatchCommandError(
        "The Google connection changed during setup.",
      );
    // The thread read now is the baseline: nothing in it is owed.
    return watchStore.createGmail(
      command.sessionId,
      plan.definition,
      plan.observed.cursor,
      now,
      now + WATCH_INTERVAL_MS,
    );
  }
  if (command.source === "slackThreadReply") {
    if (binding && !isSlackBinding(binding))
      throw new WatchCommandError("The reviewed Watch source doesn't match.");
    const { plan, live } = await resolveSlackCreate(
      command,
      undefined,
      binding ? { binding, assertAllowed } : undefined,
    );
    // Synchronous from here to the insert.
    assertAllowed();
    const now = Date.now();
    assertCreateEdge(command, now);
    if (!live.isCurrent())
      throw new WatchCommandError("The Slack connection changed during setup.");
    return watchStore.createSlack(
      command.sessionId,
      plan.definition,
      plan.requestedAtMs,
      now,
    );
  }
  if (
    binding &&
    (isSlackBinding(binding) ||
      isGmailBinding(binding) ||
      isGithubBinding(binding) ||
      isGithubCiBinding(binding) ||
      isGithubReviewBinding(binding) ||
      isGithubThreadReplyBinding(binding) ||
      isGithubThreadResolutionBinding(binding) ||
      isGithubPullRequestCommentBinding(binding) ||
      isGithubIssueBinding(binding) ||
      isGithubIssueCommentBinding(binding) ||
      isGithubReviewRequestBinding(binding) ||
      isGithubActionsRunBinding(binding) ||
      isGithubActionsWorkflowBinding(binding))
  )
    throw new WatchCommandError("The reviewed Watch source doesn't match.");
  const { plan, jira } = await resolveJiraCreate(command, undefined, binding);
  assertAllowed();
  const now = Date.now();
  assertCreateEdge(command, now);
  if (!jira.isCurrent())
    throw new WatchCommandError("The Jira connection changed during setup.");
  return watchStore.create(
    command.sessionId,
    plan.definition,
    plan.cursor,
    now,
  );
}

/**
 * A record with damaged issue comment evidence (`issueCommentsDamaged`): an
 * issue comment Watch, or a stand-in for one, whose saved state isn't
 * exactly what its kind writes, or one whose own seen set survives under
 * another kind. Its checks and delivery refuse it, so the user may pause or
 * remove it but neither edit nor resume it. An edit would save settings over
 * the damage, and could even repair it into an owed match that delivers; a
 * resume would wake it. An issue Watch without that marker keeps its own
 * rules. Damaged review request, Actions run or workflow evidence
 * (`reviewRequestsDamaged`, `actionsRunDamaged`, `actionsWorkflowDamaged`),
 * on that kind or any other, is held the same way, and so is damaged Gmail
 * evidence (`gmailDamaged`), with the same fixed text.
 */
function assertUsableIssueComments(row: WatchRecord): void {
  if (
    issueCommentsDamaged(row) ||
    reviewRequestsDamaged(row) ||
    actionsRunDamaged(row) ||
    actionsWorkflowDamaged(row) ||
    gmailDamaged(row)
  )
    throw new WatchCommandError(new WatchGithubError("progress").message);
}

/**
 * Validate and project a Watch edit. Source, author and start can't change: those make a
 * different Watch. The caller names the version it edited, so a stale form
 * can't overwrite a newer edit, and a match owed under the current prompt is
 * never delivered with another one.
 */
export function editedWatchDefinition(
  row: WatchRecord,
  version: number,
  edit: WatchEdit,
  now: number,
): WatchDefinition {
  if (watchStoredUnreadably(row))
    throw new WatchCommandError(new WatchGithubError("progress").message);
  assertUsableIssueComments(row);
  if (row.version !== version)
    throw new WatchCommandError(
      "This Watch was changed elsewhere. Review the current settings and save again.",
    );
  if (watchEnded({ state: effectiveWatchState(row, now) }))
    throw new WatchCommandError(
      "This Watch has ended and can't be edited. Create a new Watch from its session.",
    );
  const before = row.definition;
  const next: WatchDefinition = { ...before };
  if (edit.name !== undefined) next.name = cleanName(edit.name);
  if (edit.prompt !== undefined)
    next.reaction = { kind: "promptSession", prompt: cleanPrompt(edit.prompt) };
  if (edit.frequency !== undefined) next.frequency = edit.frequency;
  // An Actions run Watch has no other setting: it prompts once.
  if (isGithubActionsRunWatch(row) && next.frequency !== "once")
    throw new WatchCommandError(
      "An Actions run Watch prompts once, when the run finishes.",
    );
  if (edit.expiresAtMs === null) delete next.expiresAtMs;
  else if (
    edit.expiresAtMs !== undefined &&
    edit.expiresAtMs !== before.expiresAtMs
  ) {
    assertExpiry(edit.expiresAtMs, now);
    next.expiresAtMs = edit.expiresAtMs;
  }
  if (
    hasPending(row) &&
    (next.reaction.prompt !== before.reaction.prompt ||
      next.frequency !== before.frequency)
  )
    throw new WatchCommandError(
      "A match is waiting to prompt the session with the current prompt and run setting. Change them after it's delivered, or remove this Watch and create a new one.",
    );
  return next;
}

function update(
  row: WatchRecord,
  version: number,
  edit: WatchEdit,
  now: number,
): number {
  const next = editedWatchDefinition(row, version, edit, now);
  if (JSON.stringify(next) === JSON.stringify(row.definition))
    return row.version;
  if (!watchStore.saveDefinition(row, next))
    throw new WatchCommandError(
      "This Watch changed while saving. Review it and try again.",
    );
  // The edit fenced any delivery read in flight; let it start again.
  if (hasPending(row)) wakeSessionDelivery(row.sessionId);
  return row.version + 1;
}

function setPaused(row: WatchRecord, paused: boolean, now: number): void {
  // Checked before anything is written or woken.
  if (!paused) assertUsableIssueComments(row);
  if (watchEnded({ state: effectiveWatchState(row, now) }))
    throw new WatchCommandError("This Watch has ended.");
  const state = paused ? "paused" : "active";
  if (state !== row.state) {
    // Do not drop a Slack, GitHub or Gmail retry deadline after a restart
    // or a manual pause. A GitHub or Gmail Watch's progress is kept as
    // stored, whatever a restore left in it: a damaged one stays damaged.
    const github = isGithubSourceWatch(row) || isGmailWatch(row);
    let progress = row.progress;
    if (!github && !isSlackWatch(row)) {
      const { deliveryRetryAtMs: _retry, ...jiraProgress } = row.progress;
      progress = jiraProgress;
    }
    if (
      !watchStore.save(row, {
        ...row,
        state,
        progress,
        generation: row.generation + 1,
        // Toggling the Watch shouldn't let a caller hammer a rate-limited resource.
        nextCheckAtMs: Math.max(
          now,
          row.nextCheckAtMs -
            (github || progress.checkError ? 0 : WATCH_INTERVAL_MS),
        ),
      })
    )
      throw new WatchCommandError(
        "This Watch changed while saving. Try again.",
      );
  }
  if (state === "active") wakeSessionDelivery(row.sessionId);
}

/**
 * A live Watch whose session the user can still see. A Gmail Watch whose
 * saved session disagrees with its row is nobody's, so it is refused before
 * either session is looked up (`gmailTargetAgrees`).
 */
function ownWatch(id: string): WatchRecord {
  const row = watchStore.get(id);
  if (!row || !gmailTargetAgrees(row))
    throw new WatchCommandError("This Watch no longer exists.");
  assertWatchTarget(row.sessionId);
  return row;
}

/**
 * The user's Watch writes. Creating needs the session open on this connection
 * (`canCreate`); the other writes name a Watch whose session the user can see,
 * open or not, and never read the integration.
 */
export async function changeWatch(
  command: WatchCommand,
  canCreate: (sessionId: string) => boolean,
): Promise<{ version: number } | undefined> {
  if (command.kind === "create") {
    const canSave = () => canCreate(command.sessionId);
    if (!canSave())
      throw new WatchCommandError("Open the session to add a Watch.");
    assertWatchTarget(command.sessionId);
    if (command.source === "githubMergedBuild") {
      await saveMergedBuildCreate(command, canSave);
      return;
    }
    await saveWatchCreate(command, () => {
      if (!canSave())
        throw new WatchCommandError(
          "Open this session again to create its Watch.",
        );
    });
    return;
  }
  const row = ownWatch(command.id);
  const now = Date.now();
  if (command.kind === "delete") watchStore.remove(row.id, row.sessionId);
  else if (command.kind === "setPaused") setPaused(row, command.paused, now);
  else return { version: update(row, command.version, command.edit, now) };
  return undefined;
}

/** One Watch's detail for the user, or `null` once it's gone or unreachable. */
export function watchDetailForUser(id: string): WatchDetail | null {
  const row = watchStore.get(id);
  if (!row || !gmailTargetAgrees(row)) return null;
  try {
    assertWatchTarget(row.sessionId);
  } catch {
    return null;
  }
  return watchStore.detail(id);
}

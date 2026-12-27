import { randomUUID } from "node:crypto";
import {
  githubWatchSha,
  isGithubPullRequestChangeEvent,
  watchHasPendingMatch,
  type GithubCiOutcome,
  type GithubCiWatchSource,
  type GithubPullRequestChangeEvent,
  type GithubPullRequestEventRef,
  type GithubPullRequestWatchSource,
  type GithubReviewThreadReplyWatchSource,
  type GithubReviewThreadResolvedWatchSource,
  type GithubPullRequestCommentWatchSource,
  type GithubIssueWatchSource,
  type GithubIssueCommentWatchSource,
  type GithubReviewRequestWatchSource,
  type GithubActionsRunWatchSource,
  type GithubActionsWorkflowWatchSource,
  type GithubReviewWatchSource,
  type GmailThreadReplyWatchSource,
  type JiraWatchSource,
  type SlackThreadWatchSource,
  type WatchDetail,
  type WatchHistoryEntry,
  type WatchMatchBatch,
  type WatchSummary,
} from "@assistant/shared/watches";
import type { StateDigestEntry } from "@assistant/shared";
import {
  compareSlackWatchTs,
  slackWatchTsAtMs,
  type SlackWatchBinding,
} from "../slackWatchContract.ts";
import { savedMs, savedReviewBatch } from "../watches/watchGithubReviews.ts";
import {
  publicThreadReplyLocator,
  publicThreadReplySettings,
  publicThreadReplySource,
  savedThreadReplyBatch,
} from "../watches/watchGithubThreadReplies.ts";
import {
  publicThreadResolutionLocator,
  publicThreadResolutionProgress,
  publicThreadResolutionSource,
  savedThreadResolutionBatch,
  savedThreadResolutionState,
  threadResolutionClaimsOwed,
  threadResolutionStatus,
} from "../watches/watchGithubThreadResolution.ts";
import {
  publicPullRequestCommentLocator,
  publicPullRequestCommentProgress,
  publicPullRequestCommentSource,
  pullRequestCommentClaimsOwed,
  pullRequestCommentStatus,
  savedPullRequestCommentBatch,
  savedPullRequestCommentState,
} from "../watches/watchGithubPullRequestComments.ts";
import {
  issueClaimsOwed,
  issueStatus,
  publicIssueLocator,
  publicIssueProgress,
  publicIssueSource,
  savedIssueBatch,
  savedIssueState,
} from "../watches/watchGithubIssueState.ts";
import {
  issueCommentClaimsOwed,
  publicIssueCommentLocator,
  publicIssueCommentProgress,
  publicIssueCommentSource,
  savedIssueCommentBatch,
  savedIssueCommentState,
} from "../watches/watchGithubIssueComments.ts";
import {
  publicReviewRequestLocator,
  publicReviewRequestProgress,
  publicReviewRequestSource,
  reviewRequestClaimsOwed,
  savedReviewRequestBatch,
  savedReviewRequestState,
} from "../watches/watchGithubReviewRequests.ts";
import {
  actionsRunClaimsOwed,
  publicActionsRunProgress,
  publicActionsRunSettings,
  publicActionsRunSource,
  savedActionsRunBatch,
  savedActionsRunState,
} from "../watches/watchGithubActionsRun.ts";
import type { GithubActionsRunPins } from "../githubActionsRunEvidence.ts";
import {
  actionsWorkflowClaimsOwed,
  publicActionsWorkflowProgress,
  publicActionsWorkflowSettings,
  publicActionsWorkflowSource,
  savedActionsWorkflowBatch,
  savedActionsWorkflowState,
} from "../watches/watchGithubActionsWorkflow.ts";
import type { GithubWorkflowPins } from "../githubActionsWorkflowEvidence.ts";
import type {
  GithubWorkflowCompletion,
  GithubWorkflowCursor,
} from "../watches/watchGithubActionsWorkflowScan.ts";
import {
  gmailClaimsOwed,
  gmailStatus,
  publicGmailProgress,
  publicGmailSettings,
  publicGmailSource,
  savedGmailBatch,
  savedGmailState,
} from "../watches/watchGmailState.ts";
import type { GmailWatchBinding } from "../gmailWatchContract.ts";
import { withChangeSet, type StateTopicWrites } from "./changeSet.ts";
import { getDb } from "./index.ts";

export const WATCH_INTERVAL_MS = 3 * 60_000;

export interface JiraWatchCursor {
  createdAtMs: number;
  // Missing only for a wall-clock starting point; excludes that millisecond.
  commentId?: string;
}

type SlackWatchCursor = { ts: string };
/**
 * A conflict Watch's progress (`docs/watches.md`): `clear` last saw no
 * conflict, so it can match; `suspected` saw one conflicting check at that
 * head and base branch (`baseKey`, a private equality key, never the name);
 * `conflicting` can't match again until a check sees no conflict. `headSha`
 * of `conflicting` is the head its match confirmed, absent when the conflict
 * already held at creation.
 */
export type GithubConflictCursor =
  | { state: "clear" }
  | { state: "suspected"; headSha: string; baseKey: string }
  | { state: "conflicting"; headSha?: string };

/**
 * The last pull request state a GitHub Watch proved; merged is final. A
 * head change Watch also keeps the head it last proved (40 lowercase hex),
 * a conflict Watch its {@link GithubConflictCursor}; both stay `open`.
 */
export type GithubWatchCursor = {
  prState: "open" | "closed" | "merged";
  headSha?: string;
  conflict?: GithubConflictCursor;
};
/**
 * The last CI outcome a GitHub CI Watch proved, and the exact commit it was
 * seen at: the observation, never the pull request's head now.
 */
export type GithubCiWatchCursor = { sha: string; outcome: GithubCiOutcome };
/**
 * A review Watch's progress (`docs/watches.md`): every submitted review ID
 * its checks have seen, ascending and unique, at most 999, never evicted.
 * `closing` is set only with a match owed by the final check after the pull
 * request merged or closed: delivering it ends the Watch.
 */
export type GithubReviewWatchCursor = {
  submitted: number[];
  closing?: "merged" | "closed";
};
/**
 * A review discussion Watch's progress (`docs/watches.md`): every direct
 * reply ID to its original comment its checks have seen, by any author,
 * ascending and unique, at most 999, never evicted. `closing` as for
 * {@link GithubReviewWatchCursor}.
 */
export type GithubThreadReplyWatchCursor = {
  replies: number[];
  closing?: "merged" | "closed";
};
/**
 * A discussion resolution Watch's progress (`docs/watches.md`): its original
 * comment and review thread, both checked against the definition's pins, and
 * whether the last successful check saw the discussion resolved. `closing`
 * as for {@link GithubReviewWatchCursor}.
 */
export type GithubThreadResolutionWatchCursor = {
  rootCommentId: number;
  threadId: string;
  resolved: boolean;
  closing?: "merged" | "closed";
};
/**
 * A pull request comment Watch's progress (`docs/watches.md`): every general
 * comment ID its creation and checks have seen, by any author, ascending and
 * unique, at most 1,000, never evicted. `closing` as for
 * {@link GithubReviewWatchCursor}.
 */
export type GithubPullRequestCommentWatchCursor = {
  comments: number[];
  closing?: "merged" | "closed";
};
/**
 * An issue Watch's progress (`docs/watches.md`): the state the last
 * successful check, or the create, proved for its pinned issue.
 */
export type GithubIssueWatchCursor = { issueState: "open" | "closed" };
/**
 * An issue comment Watch's progress (`docs/watches.md`): every comment ID
 * its creation and checks have seen on its pinned issue, by any author,
 * ascending and unique, at most 1,000, never evicted. Its own key, so it is
 * never read as a pull request comment Watch's `comments` or an issue
 * Watch's `issueState`.
 */
export type GithubIssueCommentWatchCursor = { issueCommentIds: number[] };
/**
 * A review request Watch's progress (`docs/watches.md`): the review
 * requests that counted for it at its last successful check (or its
 * create), by pull request number ascending, each pull request's request
 * node IDs ascending, at most 1,000 IDs in all. Every whole scan replaces
 * it, even with none. Its own key, so it is never read as another kind's.
 * Private: never in a summary, detail, card, history, log or prompt.
 */
export type GithubReviewRequestWatchCursor = {
  reviewRequests: Array<{ number: number; requestIds: string[] }>;
};
/**
 * An Actions run Watch's progress (`docs/watches.md`): the highest run
 * attempt a check (or its create) proved, never lowered. Its own key, so it
 * is never read as another kind's. Private: never in a summary, detail,
 * card, history, log or prompt; a match carries its own attempt.
 */
export type GithubActionsRunWatchCursor = { actionsRun: { attempt: number } };
/**
 * A workflow Watch's progress (`docs/watches.md`): the latest successful
 * first page of its workflow's runs and the unfinished runs still followed
 * below it (`isGithubWorkflowCursor`). Its own key, so it is never read as
 * another kind's. Private: never in a summary, detail, card, history, log
 * or prompt; a match carries its own runs.
 */
export type GithubActionsWorkflowWatchCursor = {
  actionsWorkflow: GithubWorkflowCursor;
};
/**
 * A Gmail thread reply Watch's progress (`docs/watches.md`): every message
 * ID it has seen in its thread, excluded and nonmatching ones included,
 * ascending, at most 1,000 over its life. Its own key, so it is never read
 * as another kind's. Private: never in a summary, detail, card, history,
 * log or prompt.
 */
export type GmailThreadReplyWatchCursor = { gmailSeen: string[] };
export type WatchCursor =
  | JiraWatchCursor
  | SlackWatchCursor
  | GmailThreadReplyWatchCursor
  | GithubWatchCursor
  | GithubCiWatchCursor
  | GithubReviewWatchCursor
  | GithubThreadReplyWatchCursor
  | GithubThreadResolutionWatchCursor
  | GithubPullRequestCommentWatchCursor
  | GithubIssueWatchCursor
  | GithubIssueCommentWatchCursor
  | GithubReviewRequestWatchCursor
  | GithubActionsRunWatchCursor
  | GithubActionsWorkflowWatchCursor;
type DefinitionSettings = Pick<
  WatchSummary,
  "name" | "frequency" | "expiresAtMs"
> & {
  reaction: { kind: "promptSession"; prompt: string };
};

export type JiraWatchDefinition = DefinitionSettings & {
  source: JiraWatchSource;
  authority: { mode: "local" | "gateway"; accountId: string };
};

export type SlackWatchDefinition = DefinitionSettings & {
  source: SlackThreadWatchSource;
  authority: SlackWatchBinding;
};

/**
 * The route and numeric account proven at creation, and the pull request's
 * GitHub node ID: private, never in a summary, detail or approval card.
 */
export type GithubWatchDefinition = DefinitionSettings & {
  source: GithubPullRequestWatchSource;
  authority: GithubWatchAuthority;
  pullRequestNodeId: string;
};

type GithubWatchAuthority = {
  route: "local-pat" | "gateway-app" | "gateway-pat";
  accountId: number;
  login: string;
};

/**
 * Like {@link GithubWatchDefinition}, plus GitHub's numeric repository ID
 * proven at creation. Only a Watch following a pull request pins its node
 * ID; a pinned commit has no pull request. Private, like the rest.
 */
export type GithubCiWatchDefinition = DefinitionSettings & {
  source: GithubCiWatchSource;
  authority: GithubWatchAuthority;
  repositoryId: number;
  pullRequestNodeId?: string;
};

/** Like {@link GithubWatchDefinition}, for new reviews on that pull request. */
export type GithubReviewWatchDefinition = DefinitionSettings & {
  source: GithubReviewWatchSource;
  authority: GithubWatchAuthority;
  pullRequestNodeId: string;
};

/**
 * Like {@link GithubWatchDefinition}, for new replies to one inline review
 * discussion on that pull request. The original comment is the source's;
 * its replies are never pinned here.
 */
export type GithubThreadReplyWatchDefinition = DefinitionSettings & {
  source: GithubReviewThreadReplyWatchSource;
  authority: GithubWatchAuthority;
  pullRequestNodeId: string;
};

/**
 * Like {@link GithubThreadReplyWatchDefinition}, for the resolution of that
 * discussion, plus the GraphQL node ID of its review thread found at
 * creation. Private, like the other pins: never in a summary, detail, card,
 * log or prompt.
 */
export type GithubThreadResolutionWatchDefinition = DefinitionSettings & {
  source: GithubReviewThreadResolvedWatchSource;
  authority: GithubWatchAuthority;
  pullRequestNodeId: string;
  threadId: string;
};

/**
 * Like {@link GithubWatchDefinition}, for new general comments on that pull
 * request, plus, only for `authors: "user"`, the account ID the named
 * username had at creation, never the checking account's. Private, like the
 * other pins: never in a summary, detail, card, history, log or prompt.
 */
export type GithubPullRequestCommentWatchDefinition = DefinitionSettings & {
  source: GithubPullRequestCommentWatchSource;
  authority: GithubWatchAuthority;
  pullRequestNodeId: string;
  authorAccountId?: number;
};

/**
 * The route and numeric account proven at creation, and the issue's GraphQL
 * node ID found then: private, never in a summary, detail, card, history,
 * log or prompt. Only that issue node ever answers a check.
 */
export type GithubIssueWatchDefinition = DefinitionSettings & {
  source: GithubIssueWatchSource;
  authority: GithubWatchAuthority;
  issueNodeId: string;
};

/**
 * Like {@link GithubIssueWatchDefinition}, for new comments on that issue,
 * plus, only for `authors: "user"`, the account ID the named username had at
 * creation, never the checking account's. Private, like the other pins:
 * never in a summary, detail, card, history, log or prompt.
 */
export type GithubIssueCommentWatchDefinition = DefinitionSettings & {
  source: GithubIssueCommentWatchSource;
  authority: GithubWatchAuthority;
  issueNodeId: string;
  authorAccountId?: number;
};

/**
 * A review request Watch's definition: its source, the proven account it
 * checks with and its repository's node ID, the pin every scan must prove.
 * Private, like the other pins: never in a summary, detail, card, history,
 * log or prompt.
 */
export type GithubReviewRequestWatchDefinition = DefinitionSettings & {
  source: GithubReviewRequestWatchSource;
  authority: GithubWatchAuthority;
  repositoryNodeId: string;
};

/**
 * An Actions run Watch's definition: its source (repository as entered and
 * run ID), always Once, the proven account it checks with and the run's
 * private pins (`actionsRunPin`: the run's node ID and its repository's
 * numeric and node IDs), which every read must prove. Private, like the
 * other pins: never in a summary, detail, card, history, log or prompt.
 */
export type GithubActionsRunWatchDefinition = DefinitionSettings & {
  source: GithubActionsRunWatchSource;
  authority: GithubWatchAuthority;
  actionsRunPin: GithubActionsRunPins;
};

/**
 * A workflow Watch's definition: its source (repository as entered,
 * workflow file and event), Once or Continuous, the proven account it
 * checks with and the private pins (`actionsWorkflowPin`: the repository's
 * and the workflow's numeric and node IDs), which every read must prove.
 * Private, like the other pins: never in a summary, detail, card, history,
 * log or prompt.
 */
export type GithubActionsWorkflowWatchDefinition = DefinitionSettings & {
  source: GithubActionsWorkflowWatchSource;
  authority: GithubWatchAuthority;
  actionsWorkflowPin: GithubWorkflowPins;
};

/**
 * A Gmail thread reply Watch's definition: its source (thread and optional
 * sender filter), Once or Continuous, and the private account binding
 * (`authority`) every read must prove again. Private, like the other
 * pins: never in a summary, detail, card, history, log or prompt.
 */
export type GmailThreadReplyWatchDefinition = DefinitionSettings & {
  source: GmailThreadReplyWatchSource;
  authority: GmailWatchBinding;
};

/**
 * The facts a Gmail Watch's owed match was made under, written with it and
 * dropped when it settles (`savedGmailState`): its batch, check time and
 * count, the new qualifying message IDs, the thread, filter, frequency,
 * account binding and target session. Private; never shown.
 */
export type GmailWatchOwed = {
  batchId: string;
  matchedAtMs: number;
  count: number;
  ids: string[];
  threadId: string;
  senderEmail?: string;
  frequency: WatchSummary["frequency"];
  binding: GmailWatchBinding;
  sessionId: string;
};

export type WatchDefinition =
  | JiraWatchDefinition
  | SlackWatchDefinition
  | GmailThreadReplyWatchDefinition
  | GithubWatchDefinition
  | GithubCiWatchDefinition
  | GithubReviewWatchDefinition
  | GithubThreadReplyWatchDefinition
  | GithubThreadResolutionWatchDefinition
  | GithubPullRequestCommentWatchDefinition
  | GithubIssueWatchDefinition
  | GithubIssueCommentWatchDefinition
  | GithubReviewRequestWatchDefinition
  | GithubActionsRunWatchDefinition
  | GithubActionsWorkflowWatchDefinition;

type Progress = Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery" | "endedBy"
> & {
  cursor: WatchCursor;
  failures?: number;
  deliveryRetryAtMs?: number;
  /** Last use of a Slack read opportunity by this match, not its retry deadline. */
  slackDeliveryUsedAtMs?: number;
  /** Keep this timed-out backlog separate until it completes a check. */
  scanIndependently?: true;
  /** Slack retry planning only, never evidence of coverage or a continuation. */
  slackRetryThrough?: string;
  /**
   * An Actions run Watch's own session, stamped at creation and kept by
   * every write: one whose row names another session is damage, never owed
   * there (`savedActionsRunState`). Private; never shown.
   */
  actionsRunSessionId?: string;
  /**
   * A workflow Watch's own session, stamped at creation and kept by every
   * write, as for an Actions run Watch (`savedActionsWorkflowState`).
   * Private; never shown.
   */
  actionsWorkflowSessionId?: string;
  /**
   * Every completion a workflow Watch's owed match counts, in descending
   * run number: written with the match, dropped when it settles. Private;
   * never shown, the match names up to three.
   */
  actionsWorkflowOwed?: GithubWorkflowCompletion[];
  /**
   * A Gmail Watch's own session, stamped at creation and kept by every
   * write, as for an Actions run Watch (`savedGmailState`). Private.
   */
  gmailSessionId?: string;
  /** A Gmail Watch's owed match evidence ({@link GmailWatchOwed}). */
  gmailOwed?: GmailWatchOwed;
};

export interface WatchRecord {
  id: string;
  sessionId: string;
  state: WatchSummary["state"];
  /** The `watches` topic revision; every write moves it, so it is also the CAS. */
  revision: number;
  generation: number;
  /** User edits of the definition. */
  version: number;
  nextCheckAtMs: number;
  definition: WatchDefinition;
  progress: Progress;
}

export type JiraWatchRecord = WatchRecord & {
  definition: JiraWatchDefinition;
  progress: Progress & { cursor: JiraWatchCursor };
};

export type SlackWatchRecord = WatchRecord & {
  definition: SlackWatchDefinition;
  progress: Progress & { cursor: SlackWatchCursor };
};

export type GithubWatchRecord = WatchRecord & {
  definition: GithubWatchDefinition;
  progress: Progress & { cursor: GithubWatchCursor };
};

export type GithubCiWatchRecord = WatchRecord & {
  definition: GithubCiWatchDefinition;
  progress: Progress & { cursor: GithubCiWatchCursor };
};

/**
 * A review Watch's record. Its saved cursor is typed but unchecked: every
 * check and delivery reads it strictly (`watchGithubReviews.ts`) first.
 */
export type GithubReviewWatchRecord = WatchRecord & {
  definition: GithubReviewWatchDefinition;
  progress: Progress & { cursor: GithubReviewWatchCursor };
};

/**
 * A review discussion Watch's record. Its saved cursor is typed but
 * unchecked: every check and delivery reads it strictly
 * (`watchGithubThreadReplies.ts`) first.
 */
export type GithubThreadReplyWatchRecord = WatchRecord & {
  definition: GithubThreadReplyWatchDefinition;
  progress: Progress & { cursor: GithubThreadReplyWatchCursor };
};

/**
 * A discussion resolution Watch's record. Its saved cursor is typed but
 * unchecked: every check and delivery reads it strictly
 * (`watchGithubThreadResolution.ts`) first.
 */
export type GithubThreadResolutionWatchRecord = WatchRecord & {
  definition: GithubThreadResolutionWatchDefinition;
  progress: Progress & { cursor: GithubThreadResolutionWatchCursor };
};

/**
 * A pull request comment Watch's record. Its saved state is typed but
 * unchecked: every consumer reads it strictly
 * (`watchGithubPullRequestComments.ts`) first.
 */
export type GithubPullRequestCommentWatchRecord = WatchRecord & {
  definition: GithubPullRequestCommentWatchDefinition;
  progress: Progress & { cursor: GithubPullRequestCommentWatchCursor };
};

/**
 * An issue Watch's record. Its saved state is typed but unchecked: every
 * consumer reads it strictly (`watchGithubIssueState.ts`) first.
 */
export type GithubIssueWatchRecord = WatchRecord & {
  definition: GithubIssueWatchDefinition;
  progress: Progress & { cursor: GithubIssueWatchCursor };
};

/**
 * An issue comment Watch's record. Its saved state is typed but unchecked:
 * every consumer reads it strictly (`watchGithubIssueComments.ts`) first.
 */
export type GithubIssueCommentWatchRecord = WatchRecord & {
  definition: GithubIssueCommentWatchDefinition;
  progress: Progress & { cursor: GithubIssueCommentWatchCursor };
};

/**
 * A review request Watch's record. Its saved state is typed but unchecked:
 * every consumer reads it strictly (`watchGithubReviewRequests.ts`) first.
 */
export type GithubReviewRequestWatchRecord = WatchRecord & {
  definition: GithubReviewRequestWatchDefinition;
  progress: Progress & { cursor: GithubReviewRequestWatchCursor };
};

/**
 * An Actions run Watch's record. Its saved state is typed but unchecked:
 * every consumer reads it strictly (`watchGithubActionsRun.ts`) first.
 */
export type GithubActionsRunWatchRecord = WatchRecord & {
  definition: GithubActionsRunWatchDefinition;
  progress: Progress & { cursor: GithubActionsRunWatchCursor };
};

/**
 * A workflow Watch's record. Its saved state is typed but unchecked: every
 * consumer reads it strictly (`watchGithubActionsWorkflow.ts`) first.
 */
export type GithubActionsWorkflowWatchRecord = WatchRecord & {
  definition: GithubActionsWorkflowWatchDefinition;
  progress: Progress & { cursor: GithubActionsWorkflowWatchCursor };
};

/**
 * A Gmail thread reply Watch's record. Its saved state is typed but
 * unchecked: every consumer reads it strictly (`watchGmailState.ts`) first.
 */
export type GmailThreadReplyWatchRecord = WatchRecord & {
  definition: GmailThreadReplyWatchDefinition;
  progress: Progress & { cursor: GmailThreadReplyWatchCursor };
};

/**
 * A Gmail Watch, by its source alone: its check and delivery read the
 * saved state strictly and fail only it. Never a GitHub, Jira or Slack
 * Watch, so it never falls to their arms.
 */
export function isGmailWatch(
  row: WatchRecord,
): row is GmailThreadReplyWatchRecord {
  return row.definition.source.kind === "gmailThreadReply";
}

export function isJiraWatch(row: WatchRecord): row is JiraWatchRecord {
  return (
    row.definition.source.kind === "jiraComment" &&
    "createdAtMs" in row.progress.cursor
  );
}

export function isSlackWatch(row: WatchRecord): row is SlackWatchRecord {
  return (
    row.definition.source.kind === "slackThreadReply" &&
    "ts" in row.progress.cursor
  );
}

export function isGithubWatch(row: WatchRecord): row is GithubWatchRecord {
  const { source } = row.definition;
  if (source.kind !== "githubPullRequestState") return false;
  // A head change or conflict Watch is one whatever its saved cursor holds:
  // its check and delivery read that cursor strictly and fail only it.
  return (
    isGithubPullRequestChangeEvent(source.event) ||
    "prState" in row.progress.cursor
  );
}

/**
 * A lifecycle Watch whose last check saw its pull request merged. A head
 * change or conflict Watch never saves a merged cursor, so it never counts.
 */
export function githubLifecycleMerged(row: GithubWatchRecord): boolean {
  return (
    !isGithubPullRequestChangeEvent(row.definition.source.event) &&
    row.progress.cursor.prState === "merged"
  );
}

export function isGithubCiWatch(row: WatchRecord): row is GithubCiWatchRecord {
  return (
    row.definition.source.kind === "githubCi" &&
    "outcome" in row.progress.cursor
  );
}

/**
 * A review Watch, by its source alone: its check and delivery read the saved
 * cursor strictly and fail only it, never as a default.
 */
export function isGithubReviewWatch(
  row: WatchRecord,
): row is GithubReviewWatchRecord {
  return row.definition.source.kind === "githubPullRequestReview";
}

/** A review discussion Watch, by its source alone, like a review Watch. */
export function isGithubThreadReplyWatch(
  row: WatchRecord,
): row is GithubThreadReplyWatchRecord {
  return row.definition.source.kind === "githubReviewThreadReply";
}

/** A discussion resolution Watch, by its source alone, like a review Watch. */
export function isGithubThreadResolutionWatch(
  row: WatchRecord,
): row is GithubThreadResolutionWatchRecord {
  return row.definition.source.kind === "githubReviewThreadResolved";
}

/** A pull request comment Watch, by its source alone, like a review Watch. */
export function isGithubPullRequestCommentWatch(
  row: WatchRecord,
): row is GithubPullRequestCommentWatchRecord {
  return row.definition.source.kind === "githubPullRequestComment";
}

/** An issue Watch, by its source alone, like a review Watch. */
export function isGithubIssueWatch(
  row: WatchRecord,
): row is GithubIssueWatchRecord {
  return row.definition.source.kind === "githubIssueState";
}

/** An issue comment Watch, by its source alone, like a review Watch. */
export function isGithubIssueCommentWatch(
  row: WatchRecord,
): row is GithubIssueCommentWatchRecord {
  return row.definition.source.kind === "githubIssueComment";
}

/** A review request Watch, by its source alone, like a review Watch. */
export function isGithubReviewRequestWatch(
  row: WatchRecord,
): row is GithubReviewRequestWatchRecord {
  return row.definition.source.kind === "githubReviewRequest";
}

/** An Actions run Watch, by its source alone, like a review request Watch. */
export function isGithubActionsRunWatch(
  row: WatchRecord,
): row is GithubActionsRunWatchRecord {
  return row.definition.source.kind === "githubActionsRun";
}

/** A workflow Watch, by its source alone, like an Actions run Watch. */
export function isGithubActionsWorkflowWatch(
  row: WatchRecord,
): row is GithubActionsWorkflowWatchRecord {
  return row.definition.source.kind === "githubActionsWorkflow";
}

/** Any kind of GitHub Watch: all poll, hold and deliver on one arm. */
export function isGithubSourceWatch(
  row: WatchRecord,
): row is
  | GithubWatchRecord
  | GithubCiWatchRecord
  | GithubReviewWatchRecord
  | GithubThreadReplyWatchRecord
  | GithubThreadResolutionWatchRecord
  | GithubPullRequestCommentWatchRecord
  | GithubIssueWatchRecord
  | GithubIssueCommentWatchRecord
  | GithubReviewRequestWatchRecord
  | GithubActionsRunWatchRecord
  | GithubActionsWorkflowWatchRecord {
  return (
    isGithubWatch(row) ||
    isGithubCiWatch(row) ||
    isGithubReviewWatch(row) ||
    isGithubThreadReplyWatch(row) ||
    isGithubThreadResolutionWatch(row) ||
    isGithubPullRequestCommentWatch(row) ||
    isGithubIssueWatch(row) ||
    isGithubIssueCommentWatch(row) ||
    isGithubReviewRequestWatch(row) ||
    isGithubActionsRunWatch(row) ||
    isGithubActionsWorkflowWatch(row)
  );
}

interface Row {
  id: string;
  session_id: string;
  state: WatchRecord["state"];
  revision: number;
  generation: number;
  version: number;
  next_check_at_ms: number;
  definition_json: string;
  progress_json: string;
}

const MAX_WATCHES = 200;
const MAX_PER_SESSION = 20;
const MAX_HISTORY = 20;
const TOMBSTONE_MS = 30 * 24 * 60 * 60_000;
const LIVE = "deleted_at_ms IS NULL";

/** The `watches` topic's revisions, stamped only through a change set. */
const watchTopicWrites: StateTopicWrites = {
  topic: "watches",
  sequence: "watch_revision",
  stamp: (ids, revision) => {
    const update = getDb().prepare(
      "UPDATE session_watches SET revision = ? WHERE id = ?",
    );
    for (const id of ids) update.run(revision, id);
  },
};

/** One write transaction whose touched Watches reach the topic after commit. */
function write<T>(fn: (touched: Set<string>) => T): T {
  return withChangeSet((changes) => {
    const touched = new Set<string>();
    const value = fn(touched);
    changes.touch(watchTopicWrites, [...touched]);
    return value;
  });
}

export class WatchCapacityError extends Error {}

/**
 * Stand-ins for an issue Watch's definition or progress that can't be read
 * as stored: never written back by any save (`save`, `saveDefinition`).
 */
const unreadable = new WeakSet<object>();

/**
 * Stand-in definitions whose stored record carried Actions run evidence
 * ({@link actionsRunMarked}) that the stand-in drops with its pins.
 */
const actionsRunEvidence = new WeakSet<object>();

/**
 * Stand-in definitions whose stored record carried workflow Watch evidence
 * ({@link actionsWorkflowMarked}) that the stand-in drops with its pins.
 */
const actionsWorkflowEvidence = new WeakSet<object>();

/**
 * Stand-in definitions whose stored record carried Gmail Watch evidence
 * ({@link gmailMarked}) that the stand-in drops with its binding.
 */
const gmailEvidence = new WeakSet<object>();

/** A plain object, or undefined: what a restore left needn't be one. */
function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parsed(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/**
 * Whether saved progress carries an issue comment Watch's own cursor marker
 * (`issueCommentIds`), whatever its value: only that kind writes one.
 */
function commentMarked(progress: unknown): boolean {
  return Object.hasOwn(
    objectOf(objectOf(progress)?.cursor) ?? {},
    "issueCommentIds",
  );
}

/**
 * Whether a saved definition or progress carries a review request Watch's
 * own evidence, whatever its value: its private repository pin
 * (`repositoryNodeId`) or its cursor marker (`reviewRequests`). Only that
 * kind writes either.
 */
function reviewRequestMarked(definition: unknown, progress: unknown): boolean {
  return (
    Object.hasOwn(objectOf(definition) ?? {}, "repositoryNodeId") ||
    Object.hasOwn(objectOf(objectOf(progress)?.cursor) ?? {}, "reviewRequests")
  );
}

/**
 * Whether a saved definition or progress carries an Actions run Watch's own
 * evidence, whatever its value: its private pins (`actionsRunPin`), its
 * cursor marker (`actionsRun`) or its session binding
 * (`actionsRunSessionId`). Only that kind writes any of them.
 */
function actionsRunMarked(definition: unknown, progress: unknown): boolean {
  return (
    Object.hasOwn(objectOf(definition) ?? {}, "actionsRunPin") ||
    Object.hasOwn(objectOf(objectOf(progress)?.cursor) ?? {}, "actionsRun") ||
    Object.hasOwn(objectOf(progress) ?? {}, "actionsRunSessionId")
  );
}

/**
 * Whether a saved definition or progress carries a workflow Watch's own
 * evidence, whatever its value: its private pins (`actionsWorkflowPin`),
 * its cursor marker (`actionsWorkflow`), its session binding
 * (`actionsWorkflowSessionId`) or its owed evidence
 * (`actionsWorkflowOwed`). Only that kind writes any of them.
 */
function actionsWorkflowMarked(
  definition: unknown,
  progress: unknown,
): boolean {
  const saved = objectOf(progress) ?? {};
  return (
    Object.hasOwn(objectOf(definition) ?? {}, "actionsWorkflowPin") ||
    Object.hasOwn(objectOf(saved.cursor) ?? {}, "actionsWorkflow") ||
    Object.hasOwn(saved, "actionsWorkflowSessionId") ||
    Object.hasOwn(saved, "actionsWorkflowOwed")
  );
}

/**
 * Whether a saved progress carries a Gmail Watch's own evidence, whatever
 * its value: its cursor marker (`gmailSeen`), its session binding
 * (`gmailSessionId`) or its owed evidence (`gmailOwed`). Only that kind
 * writes any of them; its definition's `authority` is a shared name, so
 * never evidence.
 */
function gmailMarked(_definition: unknown, progress: unknown): boolean {
  const saved = objectOf(progress) ?? {};
  return (
    Object.hasOwn(objectOf(saved.cursor) ?? {}, "gmailSeen") ||
    Object.hasOwn(saved, "gmailSessionId") ||
    Object.hasOwn(saved, "gmailOwed")
  );
}

/**
 * A stored row as a Watch record. An issue or issue comment Watch whose
 * source, definition or progress can't be read (lost, not an object, naming
 * another or no kind, or JSON that doesn't parse) is still read, so it can't
 * block its peers: its source kind, or its own private issue pin or cursor
 * marker (`issueState`, `issueCommentIds`) whatever its kind says, is the
 * only evidence it is one, never authority. The unreadable part becomes a
 * stand-in without a locator, pins or progress, so its saved-state check
 * (`savedIssueState`, `savedIssueCommentState`) fails it alone with the
 * fixed read failure: it is never read, delivered, settled or edited, and no
 * save rewrites what is stored. A stand-in is an issue comment Watch only
 * when the comment marker alone survives; any other or contradictory
 * evidence stays an issue Watch, which never reads a comment. A kind that
 * names either is kept, its contradictory pins or markers failing its own
 * check. A review request Watch is read the same way: its kind, or its own
 * repository pin or cursor marker whatever its kind says
 * ({@link reviewRequestMarked}), is evidence, never authority, and its
 * stand-in fails `savedReviewRequestState`. A stand-in is one only when no
 * issue evidence survives beside it. An Actions run Watch is read the same
 * way ({@link actionsRunMarked}, `savedActionsRunState`); its stand-in is
 * one only when neither issue nor review request evidence survives beside
 * it. So is a workflow Watch ({@link actionsWorkflowMarked},
 * `savedActionsWorkflowState`), its stand-in one only when no issue, review
 * request or Actions run evidence survives beside it. A Gmail Watch is
 * read the same way ({@link gmailMarked}, `savedGmailState`), its stand-in
 * one only when no GitHub pinned evidence survives beside it. Damage that
 * names none of these reads as before.
 */
function record(row: Row): WatchRecord {
  const base = {
    id: row.id,
    sessionId: row.session_id,
    state: row.state,
    revision: row.revision,
    generation: row.generation,
    version: row.version,
    nextCheckAtMs: row.next_check_at_ms,
  };
  const definition = parsed(row.definition_json);
  const progress = parsed(row.progress_json);
  const savedDefinition = objectOf(definition?.value);
  const savedProgress = objectOf(progress?.value);
  const kind = objectOf(savedDefinition?.source)?.kind;
  const named = kind === "githubIssueState" || kind === "githubIssueComment";
  const requestNamed = kind === "githubReviewRequest";
  const requestMarker = reviewRequestMarked(savedDefinition, savedProgress);
  const runNamed = kind === "githubActionsRun";
  const runMarker = actionsRunMarked(savedDefinition, savedProgress);
  const workflowNamed = kind === "githubActionsWorkflow";
  const workflowMarker = actionsWorkflowMarked(savedDefinition, savedProgress);
  const gmailNamed = kind === "gmailThreadReply";
  const gmailMarker = gmailMarked(savedDefinition, savedProgress);
  const cursor = objectOf(savedProgress?.cursor) ?? {};
  const stateMarker = Object.hasOwn(cursor, "issueState");
  const commentMarker = commentMarked(savedProgress);
  // Only an issue or issue comment Watch writes these, so whatever its kind
  // says it is one of them.
  const issue =
    named ||
    (!!savedDefinition && Object.hasOwn(savedDefinition, "issueNodeId")) ||
    stateMarker ||
    commentMarker;
  const requests = requestNamed || requestMarker;
  const runs = runNamed || runMarker;
  const workflows = workflowNamed || workflowMarker;
  const gmails = gmailNamed || gmailMarker;
  if (
    (!issue && !requests && !runs && !workflows && !gmails) ||
    ((named || requestNamed || runNamed || workflowNamed || gmailNamed) &&
      savedProgress)
  )
    return {
      ...base,
      // What parsed is kept; what didn't throws as it always has.
      definition: (definition
        ? definition.value
        : JSON.parse(row.definition_json)) as WatchDefinition,
      progress: (progress
        ? progress.value
        : JSON.parse(row.progress_json)) as Progress,
    };
  let standIn = savedDefinition as unknown as WatchDefinition;
  if (!named && !requestNamed && !runNamed && !workflowNamed && !gmailNamed) {
    // Its settings shown as stored scalars; never its pins or a locator.
    const {
      source: _source,
      authority: _authority,
      issueNodeId: _pin,
      repositoryNodeId: _repositoryPin,
      actionsRunPin: _runPin,
      actionsWorkflowPin: _workflowPin,
      ...settings
    } = savedDefinition ?? {};
    standIn = {
      ...settings,
      source: {
        kind: !issue
          ? requests
            ? "githubReviewRequest"
            : runs
              ? "githubActionsRun"
              : workflows
                ? "githubActionsWorkflow"
                : "gmailThreadReply"
          : commentMarker && !stateMarker
            ? "githubIssueComment"
            : "githubIssueState",
      },
    } as unknown as WatchDefinition;
    unreadable.add(standIn);
    if (runs) actionsRunEvidence.add(standIn);
    if (workflows) actionsWorkflowEvidence.add(standIn);
    if (gmails) gmailEvidence.add(standIn);
  }
  // Its progress, readable or not, is never written from this record.
  const saved = (savedProgress ?? {}) as Progress;
  unreadable.add(saved);
  return { ...base, definition: standIn, progress: saved };
}

/**
 * Whether this record stands in for an issue Watch whose stored definition
 * or progress can't be read ({@link record}): nothing edits it.
 */
export function watchStoredUnreadably(row: WatchRecord): boolean {
  return unreadable.has(row.definition) || unreadable.has(row.progress);
}

function get(id: string): WatchRecord | undefined {
  const row = getDb()
    .prepare(`SELECT * FROM session_watches WHERE id = ? AND ${LIVE}`)
    .get(id) as Row | undefined;
  return row && record(row);
}

function forSession(sessionId: string): WatchRecord[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM session_watches WHERE session_id = ? AND ${LIVE} ORDER BY rowid`,
    )
    .all(sessionId) as unknown as Row[];
  return rows.map(record);
}

function all(): WatchRecord[] {
  return (
    getDb()
      .prepare(`SELECT * FROM session_watches WHERE ${LIVE} ORDER BY rowid`)
      .all() as unknown as Row[]
  ).map(record);
}

function activeUnexpiredCount(now: number): number {
  const rows = getDb()
    .prepare(`SELECT * FROM session_watches WHERE state = 'active' AND ${LIVE}`)
    .all() as unknown as Row[];
  return rows
    .map(record)
    .filter((row) => gmailTargetAgrees(row) && !watchExpired(row, now)).length;
}

function due(now: number): WatchRecord[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM session_watches WHERE state = 'active' AND ${LIVE} AND next_check_at_ms <= ? ORDER BY next_check_at_ms, rowid`,
      )
      .all(now) as unknown as Row[]
  )
    .map(record)
    .filter((row) => gmailTargetAgrees(row) && !hasPending(row));
}

function insert(
  sessionId: string,
  definition: WatchDefinition,
  cursor: WatchCursor,
  now: number,
  initial: { nextCheckAtMs: number; progress: Progress } = {
    nextCheckAtMs: now,
    progress: { cursor },
  },
): string {
  return write((touched) => {
    const db = getDb();
    const { total } = db
      .prepare(`SELECT count(*) AS total FROM session_watches WHERE ${LIVE}`)
      .get() as { total: number };
    // Every stored Watch counts toward the total; a session is charged only
    // for its own.
    const own = (
      db
        .prepare(
          `SELECT * FROM session_watches WHERE session_id = ? AND ${LIVE}`,
        )
        .all(sessionId) as unknown as Row[]
    ).filter(storedTargetAgrees).length;
    if (total >= MAX_WATCHES || own >= MAX_PER_SESSION)
      throw new WatchCapacityError(
        "Watch limit reached. Remove an existing Watch first.",
      );
    const id = randomUUID();
    db.prepare(
      "INSERT INTO session_watches(id, session_id, state, next_check_at_ms, definition_json, progress_json) VALUES (?, ?, 'active', ?, ?, ?)",
    ).run(
      id,
      sessionId,
      initial.nextCheckAtMs,
      JSON.stringify(definition),
      JSON.stringify(initial.progress),
    );
    recordHistory(id, {
      sessionId,
      state: "active",
      definition,
      progress: initial.progress,
    });
    touched.add(id);
    return id;
  });
}

function create(
  sessionId: string,
  definition: JiraWatchDefinition,
  cursor: JiraWatchCursor,
  now: number,
): string {
  return insert(sessionId, definition, cursor, now);
}

/** Internal only: the caller must prove the root and live binding at admission. */
function createSlack(
  sessionId: string,
  definition: SlackWatchDefinition,
  requestedAtMs: number,
  now: number,
): string {
  const { threadTs, start } = definition.source;
  const clock = slackWatchTsAtMs(requestedAtMs);
  const ts =
    start.kind === "afterRoot" || compareSlackWatchTs(clock, threadTs) < 0
      ? threadTs
      : clock;
  return insert(sessionId, definition, { ts }, now);
}

/**
 * Internal only: the caller proved the account and read the thread at
 * admission; `cursor` is that silent baseline, every visible ID. Nothing is
 * owed at creation. The session binding is stamped here, its one write.
 */
function createGmail(
  sessionId: string,
  definition: GmailThreadReplyWatchDefinition,
  cursor: GmailThreadReplyWatchCursor,
  now: number,
  nextCheckAtMs: number,
): string {
  return insert(sessionId, definition, cursor, now, {
    nextCheckAtMs,
    progress: { cursor, gmailSessionId: sessionId, lastCheckedAtMs: now },
  });
}

/**
 * Internal only: the caller proved the account, the pull request and its
 * state (or the commit's CI outcome) at admission. The baseline is that
 * observation, checked again after one interval; a match owed at creation
 * is pending in the same transaction.
 */
function createGithub(
  sessionId: string,
  definition:
    | GithubWatchDefinition
    | GithubCiWatchDefinition
    | GithubReviewWatchDefinition
    | GithubThreadReplyWatchDefinition
    | GithubThreadResolutionWatchDefinition
    | GithubPullRequestCommentWatchDefinition
    | GithubIssueWatchDefinition
    | GithubIssueCommentWatchDefinition
    | GithubReviewRequestWatchDefinition
    | GithubActionsRunWatchDefinition
    | GithubActionsWorkflowWatchDefinition,
  cursor:
    | GithubWatchCursor
    | GithubCiWatchCursor
    | GithubReviewWatchCursor
    | GithubThreadReplyWatchCursor
    | GithubThreadResolutionWatchCursor
    | GithubPullRequestCommentWatchCursor
    | GithubIssueWatchCursor
    | GithubIssueCommentWatchCursor
    | GithubReviewRequestWatchCursor
    | GithubActionsRunWatchCursor
    | GithubActionsWorkflowWatchCursor,
  now: number,
  nextCheckAtMs: number,
  match?: WatchMatchBatch,
): string {
  return insert(sessionId, definition, cursor, now, {
    nextCheckAtMs,
    progress: {
      cursor,
      // The one place it is written: the session this Watch is created for.
      ...(definition.source.kind === "githubActionsRun"
        ? { actionsRunSessionId: sessionId }
        : definition.source.kind === "githubActionsWorkflow"
          ? { actionsWorkflowSessionId: sessionId }
          : {}),
      lastCheckedAtMs: now,
      ...(match
        ? { lastMatch: match, delivery: { state: "pending", atMs: now } }
        : {}),
    },
  });
}

/**
 * Keep the batch's newest outcome as its history entry, newest 20 kept.
 *
 * A review, review discussion or discussion resolution Watch's batch is
 * recorded only in the shape its check writes, and joins history only from the save that made it new (`previous` is the
 * stored batch's ID). A later save of the same batch (its delivery status,
 * a retry, pause, restart or expiry) moves only the outcome of the entry the
 * check recorded, and only while the stored batch still matches it: evidence
 * its delivery refuses never rewrites, adds or evicts an entry. A discussion
 * resolution Watch records nothing from a saved state other than exactly
 * what its kind writes (`savedThreadResolutionState`), its delivery status
 * included, before the write as after it: a damaged state stays unrecorded
 * when a pause or expiry changes only the state around it. Its status is
 * recorded without text naming a pin (`threadResolutionStatus`). A pull
 * request comment Watch is recorded the same way, by its own checks
 * (`savedPullRequestCommentState`), its status with only a fixed detail
 * (`pullRequestCommentStatus`), and so is an issue Watch
 * (`savedIssueState`, `issueStatus`), an issue comment Watch
 * (`savedIssueCommentState`, `issueStatus`) and a review request Watch
 * (`savedReviewRequestState`, `issueStatus`), and an Actions run Watch
 * (`savedActionsRunState`, `issueStatus`), and a workflow Watch
 * (`savedActionsWorkflowState`, `issueStatus`). A record of another kind
 * carrying review request, Actions run or workflow evidence
 * ({@link reviewRequestMarked}, {@link actionsRunMarked},
 * {@link actionsWorkflowMarked}) records nothing. A Gmail Watch is recorded
 * the same way (`savedGmailState`, `gmailStatus`), and a record of another
 * kind carrying Gmail evidence ({@link gmailMarked}) records nothing.
 */
function recordHistory(
  id: string,
  saved: Pick<WatchRecord, "sessionId" | "state" | "definition" | "progress">,
  before?: Pick<WatchRecord, "sessionId" | "state" | "definition" | "progress">,
): void {
  const { source } = saved.definition;
  const resolution = source.kind === "githubReviewThreadResolved";
  const comments = source.kind === "githubPullRequestComment";
  const issue = source.kind === "githubIssueState";
  const issueComments = source.kind === "githubIssueComment";
  const reviewRequests = source.kind === "githubReviewRequest";
  const actionsRun = source.kind === "githubActionsRun";
  const actionsWorkflow = source.kind === "githubActionsWorkflow";
  const gmail = source.kind === "gmailThreadReply";
  const states = [saved, ...(before ? [before] : [])];
  if (
    (!reviewRequests &&
      states.some((state) =>
        reviewRequestMarked(state.definition, state.progress),
      )) ||
    (!actionsRun &&
      states.some((state) =>
        actionsRunMarked(state.definition, state.progress),
      )) ||
    (!actionsWorkflow &&
      states.some((state) =>
        actionsWorkflowMarked(state.definition, state.progress),
      )) ||
    (!gmail &&
      states.some((state) => gmailMarked(state.definition, state.progress)))
  )
    return;
  if (
    (resolution ||
      comments ||
      issue ||
      issueComments ||
      reviewRequests ||
      actionsRun ||
      actionsWorkflow ||
      gmail) &&
    states.some(
      (state) =>
        "error" in
        (gmail
          ? savedGmailState(
              state as Pick<
                GmailThreadReplyWatchRecord,
                "sessionId" | "state" | "definition"
              > & { progress: unknown },
            )
          : actionsWorkflow
            ? savedActionsWorkflowState(
                state as Pick<
                  GithubActionsWorkflowWatchRecord,
                  "sessionId" | "state" | "definition"
                > & { progress: unknown },
              )
            : actionsRun
              ? savedActionsRunState(
                  state as Pick<
                    GithubActionsRunWatchRecord,
                    "sessionId" | "state" | "definition"
                  > & { progress: unknown },
                )
              : reviewRequests
                ? savedReviewRequestState(
                    state as Pick<
                      GithubReviewRequestWatchRecord,
                      "state" | "definition"
                    > & { progress: unknown },
                  )
                : issueComments
                  ? savedIssueCommentState(
                      state as Pick<
                        GithubIssueCommentWatchRecord,
                        "state" | "definition"
                      > & { progress: unknown },
                    )
                  : issue
                    ? savedIssueState(
                        state as Pick<
                          GithubIssueWatchRecord,
                          "state" | "definition"
                        > & {
                          progress: unknown;
                        },
                      )
                    : resolution
                      ? savedThreadResolutionState(
                          state as Pick<
                            GithubThreadResolutionWatchRecord,
                            "state" | "definition"
                          > & { progress: unknown },
                        )
                      : savedPullRequestCommentState(
                          state as Pick<
                            GithubPullRequestCommentWatchRecord,
                            "state" | "definition"
                          > & { progress: unknown },
                        )),
    )
  )
    return;
  const previous = before && storedBatchId(before.progress);
  const { progress } = saved;
  const delivery =
    resolution && progress.delivery
      ? threadResolutionStatus(
          saved.definition as GithubThreadResolutionWatchDefinition,
          progress.delivery,
        )
      : (comments ||
            issue ||
            issueComments ||
            reviewRequests ||
            actionsRun ||
            actionsWorkflow ||
            gmail) &&
          progress.delivery
        ? comments
          ? pullRequestCommentStatus(progress.delivery)
          : gmail
            ? gmailStatus(progress.delivery)
            : issueStatus(progress.delivery)
        : progress.delivery;
  const batch = progress.lastMatch;
  if (!batch) return;
  if (
    source.kind === "githubPullRequestReview" ||
    source.kind === "githubReviewThreadReply" ||
    source.kind === "githubReviewThreadResolved" ||
    source.kind === "githubPullRequestComment" ||
    source.kind === "githubIssueState" ||
    source.kind === "githubIssueComment" ||
    reviewRequests ||
    actionsRun ||
    actionsWorkflow ||
    gmail
  ) {
    // Before any lookup: a restored ID no check writes isn't even bindable.
    if (
      source.kind === "githubPullRequestReview"
        ? !savedReviewBatch(source, batch, "pending")
        : source.kind === "githubReviewThreadReply"
          ? !savedThreadReplyBatch(source, batch, "pending")
          : source.kind === "githubReviewThreadResolved"
            ? !savedThreadResolutionBatch(
                saved.definition as GithubThreadResolutionWatchDefinition,
                batch,
                "pending",
              )
            : source.kind === "githubPullRequestComment"
              ? !savedPullRequestCommentBatch(
                  saved.definition as GithubPullRequestCommentWatchDefinition,
                  batch,
                  "pending",
                )
              : source.kind === "githubIssueState"
                ? !savedIssueBatch(saved.definition, batch, "pending")
                : source.kind === "githubIssueComment"
                  ? !savedIssueCommentBatch(saved.definition, batch, "pending")
                  : reviewRequests
                    ? !savedReviewRequestBatch(
                        saved.definition,
                        batch,
                        "pending",
                      )
                    : actionsRun
                      ? !savedActionsRunBatch(
                          saved.definition,
                          batch,
                          "pending",
                        )
                      : gmail
                        ? !savedGmailBatch(saved.definition, batch, "pending")
                        : !savedActionsWorkflowBatch(
                            saved.definition,
                            batch,
                            "pending",
                          )
    )
      return;
    if (batch.id === previous) {
      recordReviewOutcome(id, batch, delivery);
      return;
    }
  }
  const entry: WatchHistoryEntry = {
    ...batch,
    ...(delivery ? { delivery } : {}),
  };
  const db = getDb();
  db.prepare(
    `INSERT INTO session_watch_history(watch_id, batch_id, matched_at_ms, entry_json) VALUES (?, ?, ?, ?)
     ON CONFLICT(watch_id, batch_id) DO UPDATE SET entry_json = excluded.entry_json`,
  ).run(id, batch.id, batch.matchedAtMs, JSON.stringify(entry));
  db.prepare(
    `DELETE FROM session_watch_history WHERE watch_id = ? AND batch_id NOT IN (
       SELECT batch_id FROM session_watch_history WHERE watch_id = ?
       ORDER BY matched_at_ms DESC, rowid DESC LIMIT ?)`,
  ).run(id, id, MAX_HISTORY);
}

/**
 * The delivery outcome of a review or review discussion batch's recorded
 * entry, its facts kept.
 */
function recordReviewOutcome(
  id: string,
  batch: WatchMatchBatch,
  delivery: Progress["delivery"],
): void {
  const db = getDb();
  const stored = db
    .prepare(
      "SELECT entry_json FROM session_watch_history WHERE watch_id = ? AND batch_id = ?",
    )
    .get(id, batch.id) as { entry_json: string } | undefined;
  if (!stored) return;
  let recorded: unknown;
  try {
    recorded = JSON.parse(stored.entry_json);
  } catch {
    return;
  }
  if (!recorded || typeof recorded !== "object") return;
  const { delivery: _delivery, ...facts } = recorded as WatchHistoryEntry;
  // Facts nesting deeper than the batch can't equal it, and serializing
  // them could overflow the stack inside the save's transaction: a mismatch,
  // left as stored like any other.
  const depth = jsonDepth(batch);
  if (jsonDepth(facts, depth) > depth) return;
  if (JSON.stringify(facts) !== JSON.stringify(batch)) return;
  const entry: WatchHistoryEntry = {
    ...facts,
    ...(delivery ? { delivery } : {}),
  };
  db.prepare(
    "UPDATE session_watch_history SET entry_json = ? WHERE watch_id = ? AND batch_id = ?",
  ).run(JSON.stringify(entry), id, batch.id);
}

/**
 * How many objects and arrays deep a value nests, walked without recursion
 * and given up just past `limit` (`limit + 1`), so parsed JSON of any depth
 * is measured safely.
 */
function jsonDepth(value: unknown, limit = Number.POSITIVE_INFINITY): number {
  let deepest = 0;
  const pending: Array<[unknown, number]> = [[value, 0]];
  for (let item = pending.pop(); item; item = pending.pop()) {
    const [node, above] = item;
    if (!node || typeof node !== "object") continue;
    if (above >= limit) return limit + 1;
    deepest = Math.max(deepest, above + 1);
    for (const child of Object.values(node)) pending.push([child, above + 1]);
  }
  return deepest;
}

/**
 * The stored batch's ID, read without trusting the progress around it: a
 * restored discussion resolution Watch's need not even be an object.
 */
function storedBatchId(progress: unknown): unknown {
  if (!progress || typeof progress !== "object") return undefined;
  const batch: unknown = (progress as { lastMatch?: unknown }).lastMatch;
  return batch && typeof batch === "object"
    ? (batch as { id?: unknown }).id
    : undefined;
}

/**
 * The one rule for issue comment damage, shared by state-only saves and the
 * user's edit and resume: an issue comment Watch (or a stand-in for one)
 * whose saved state isn't exactly what its kind writes
 * (`savedIssueCommentState`), or any other record whose progress still
 * carries that kind's own cursor marker ({@link commentMarked}), whatever
 * its value and whatever its stored or projected kind says, both markers
 * included. Such evidence only ever refuses: its progress is never
 * rewritten and it is never edited or resumed. It never makes the record an
 * issue comment Watch, which alone is read, delivered or settled as one.
 */
export function issueCommentsDamaged(row: WatchRecord): boolean {
  return isGithubIssueCommentWatch(row)
    ? "error" in
        savedIssueCommentState(
          row as Pick<GithubIssueCommentWatchRecord, "state" | "definition"> & {
            progress: unknown;
          },
        )
    : commentMarked(row.progress);
}

/**
 * The one rule for review request damage, as for issue comments: a review
 * request Watch (or a stand-in for one) whose saved state isn't exactly what
 * its kind writes (`savedReviewRequestState`), or any other record still
 * carrying that kind's own repository pin or cursor marker
 * ({@link reviewRequestMarked}), whatever its value and whatever its kind
 * says. Such evidence only ever refuses: the record is never polled,
 * delivered, settled, edited or resumed, and its progress is never
 * rewritten. It never makes the record a review request Watch.
 */
export function reviewRequestsDamaged(row: WatchRecord): boolean {
  return isGithubReviewRequestWatch(row)
    ? "error" in
        savedReviewRequestState(
          row as Pick<
            GithubReviewRequestWatchRecord,
            "state" | "definition"
          > & { progress: unknown },
        )
    : reviewRequestMarked(row.definition, row.progress);
}

/**
 * The one rule for Actions run damage, as for review requests: an Actions
 * run Watch (or a stand-in for one) whose saved state isn't exactly what its
 * kind writes (`savedActionsRunState`), or any other record still carrying
 * that kind's own pins or cursor marker ({@link actionsRunMarked}), whatever
 * its value and whatever its kind says. Such evidence only ever refuses: the
 * record is never polled, delivered, settled, edited or resumed, and its
 * progress is never rewritten. It never makes the record an Actions run
 * Watch.
 */
export function actionsRunDamaged(row: WatchRecord): boolean {
  return isGithubActionsRunWatch(row)
    ? "error" in
        savedActionsRunState(
          row as Pick<
            GithubActionsRunWatchRecord,
            "sessionId" | "state" | "definition"
          > & {
            progress: unknown;
          },
        )
    : actionsRunMarked(row.definition, row.progress);
}

/**
 * Whether an agent may take a record as a Watch of the session its row
 * names. One without Actions run evidence (its kind, or that kind's pins or
 * markers whatever its kind says, {@link actionsRunMarked}) may. One with
 * any needs the session binding its create stamped, naming exactly that
 * session: a missing, malformed or other session's binding is not
 * ownership, and never names the session to use instead. Unlike
 * {@link actionsRunDamaged}, other damage to its saved state doesn't matter
 * here.
 */
function actionsRunTargetAgrees(row: WatchRecord): boolean {
  const progress = objectOf(row.progress);
  if (
    objectOf(objectOf(row.definition)?.source)?.kind !== "githubActionsRun" &&
    !actionsRunMarked(row.definition, progress) &&
    !actionsRunEvidence.has(row.definition)
  )
    return true;
  const binding = progress?.actionsRunSessionId;
  return (
    typeof binding === "string" && binding !== "" && binding === row.sessionId
  );
}

/**
 * Progress without a workflow Watch's frozen evidence of an owed match
 * (`actionsWorkflowOwed`): what every write that settles or expires that
 * match saves, since the evidence lives exactly as long as the match is
 * owed, and the same for a Gmail Watch's (`gmailOwed`). Other kinds never
 * carry either.
 */
export function withoutOwedEvidence(progress: Progress): Progress {
  const {
    actionsWorkflowOwed: _owed,
    gmailOwed: _gmailOwed,
    ...rest
  } = progress;
  return rest;
}

/**
 * The one rule for workflow damage, as for Actions runs: a workflow Watch
 * (or a stand-in for one) whose saved state isn't exactly what its kind
 * writes (`savedActionsWorkflowState`), or any other record still carrying
 * that kind's own pins or markers ({@link actionsWorkflowMarked}), whatever
 * its value and whatever its kind says. Such evidence only ever refuses: the
 * record is never polled, delivered, settled, edited or resumed, and its
 * progress is never rewritten. It never makes the record a workflow Watch.
 */
export function actionsWorkflowDamaged(row: WatchRecord): boolean {
  return isGithubActionsWorkflowWatch(row)
    ? "error" in
        savedActionsWorkflowState(
          row as Pick<
            GithubActionsWorkflowWatchRecord,
            "sessionId" | "state" | "definition"
          > & { progress: unknown },
        )
    : actionsWorkflowMarked(row.definition, row.progress);
}

/**
 * Whether an agent may take a record as a Watch of the session its row
 * names, for workflow evidence as {@link actionsRunTargetAgrees} is for
 * Actions runs: one with any (its kind, or that kind's pins or markers
 * whatever its kind says) needs the session binding its create stamped,
 * naming exactly that session.
 */
function actionsWorkflowTargetAgrees(row: WatchRecord): boolean {
  const progress = objectOf(row.progress);
  if (
    objectOf(objectOf(row.definition)?.source)?.kind !==
      "githubActionsWorkflow" &&
    !actionsWorkflowMarked(row.definition, progress) &&
    !actionsWorkflowEvidence.has(row.definition)
  )
    return true;
  const binding = progress?.actionsWorkflowSessionId;
  return (
    typeof binding === "string" && binding !== "" && binding === row.sessionId
  );
}

/**
 * The one rule for Gmail damage, as for workflows: a Gmail Watch (or a
 * stand-in for one) whose saved state isn't exactly what its kind writes
 * (`savedGmailState`), or any other record still carrying that kind's own
 * binding or markers ({@link gmailMarked}), whatever its value and whatever
 * its kind says. Such evidence only ever refuses: the record is never
 * polled, delivered, settled, edited or resumed, and its progress is never
 * rewritten. It never makes the record a Gmail Watch.
 */
export function gmailDamaged(row: WatchRecord): boolean {
  return isGmailWatch(row)
    ? "error" in
        savedGmailState(
          row as Pick<
            GmailThreadReplyWatchRecord,
            "sessionId" | "state" | "definition"
          > & { progress: unknown },
        )
    : gmailMarked(row.definition, row.progress);
}

/**
 * Whether a record belongs to the session its row names, as far as Gmail
 * evidence can tell. One with any, whatever its kind says, needs the session
 * binding its create stamped, naming exactly that session, and no owed
 * evidence naming another. A record that fails is nobody's: neither ID is
 * trusted over the other, so no session is looked up, shown or charged for
 * it, no list, digest or count has it as a member, and nothing writes or
 * removes it. True for any record without Gmail evidence.
 */
export function gmailTargetAgrees(row: WatchRecord): boolean {
  const progress = objectOf(row.progress);
  if (
    objectOf(objectOf(row.definition)?.source)?.kind !== "gmailThreadReply" &&
    !gmailMarked(row.definition, progress) &&
    !gmailEvidence.has(row.definition)
  )
    return true;
  const binding = progress?.gmailSessionId;
  const owed = objectOf(progress?.gmailOwed);
  return (
    typeof binding === "string" &&
    binding !== "" &&
    binding === row.sessionId &&
    (!owed ||
      !Object.hasOwn(owed, "sessionId") ||
      owed.sessionId === row.sessionId)
  );
}

/**
 * {@link gmailTargetAgrees} for a stored row that may not even parse: one
 * that doesn't carries no Gmail evidence, and reads as it always has.
 */
function storedTargetAgrees(row: Row): boolean {
  let saved: WatchRecord;
  try {
    saved = record(row);
  } catch {
    return true;
  }
  return gmailTargetAgrees(saved);
}

/**
 * Whether an agent may take a record as a Watch of the session its row
 * names: no Actions run, workflow or Gmail evidence disagrees
 * ({@link actionsRunTargetAgrees}, {@link actionsWorkflowTargetAgrees},
 * {@link gmailTargetAgrees}).
 */
export function sessionBoundTargetAgrees(row: WatchRecord): boolean {
  return (
    actionsRunTargetAgrees(row) &&
    actionsWorkflowTargetAgrees(row) &&
    gmailTargetAgrees(row)
  );
}

/**
 * A compare-and-swap of state and progress: a check, delivery or toggle that
 * crossed another write (pause/resume, an edit, expiry or removal) fails.
 */
function save(before: WatchRecord, after: WatchRecord): boolean {
  if (!gmailTargetAgrees(before)) return false;
  // An unreadable record's progress stays as stored: only its own object
  // passes, and nothing derived from it is ever written. So does progress
  // with damaged issue comment evidence, whatever its kind: a pause,
  // deferral or expiry passes its own object, kept in SQL as stored, never
  // serialized again (a number past JSON's range would change, deep nesting
  // would throw). Damaged review request or Actions run evidence is kept
  // the same way, and so is damaged workflow or Gmail evidence.
  const damaged =
    issueCommentsDamaged(before) ||
    reviewRequestsDamaged(before) ||
    actionsRunDamaged(before) ||
    actionsWorkflowDamaged(before) ||
    gmailDamaged(before);
  const kept =
    unreadable.has(after.progress) ||
    (damaged && after.progress === before.progress);
  if ((unreadable.has(before.progress) || damaged) && !kept) return false;
  return write((touched) => {
    const saved =
      getDb()
        .prepare(
          `UPDATE session_watches SET state = ?, generation = ?, next_check_at_ms = ?, progress_json = ${kept ? "progress_json" : "?"} WHERE id = ? AND revision = ? AND ${LIVE}`,
        )
        .run(
          after.state,
          after.generation,
          after.nextCheckAtMs,
          ...(kept ? [] : [JSON.stringify(after.progress)]),
          before.id,
          before.revision,
        ).changes === 1;
    if (saved) {
      recordHistory(before.id, after, before);
      touched.add(before.id);
    }
    return saved;
  });
}

/**
 * A user edit of the definition, by the same compare-and-swap. It moves the
 * generation too, so a delivery read in flight starts again from the edit.
 */
function saveDefinition(
  before: WatchRecord,
  definition: WatchDefinition,
): boolean {
  if (watchStoredUnreadably(before) || !gmailTargetAgrees(before)) return false;
  return write((touched) => {
    const saved =
      getDb()
        .prepare(
          `UPDATE session_watches SET definition_json = ?, version = version + 1, generation = generation + 1 WHERE id = ? AND revision = ? AND ${LIVE}`,
        )
        .run(JSON.stringify(definition), before.id, before.revision).changes ===
      1;
    if (saved) touched.add(before.id);
    return saved;
  });
}

/** Leave tombstones that carry no definition, cursor or history. */
function tombstone(ids: readonly string[], touched: Set<string>): void {
  const db = getDb();
  const mark = db.prepare(
    `UPDATE session_watches SET deleted_at_ms = ?, definition_json = '{}', progress_json = '{}', generation = generation + 1 WHERE id = ? AND ${LIVE}`,
  );
  const history = db.prepare(
    "DELETE FROM session_watch_history WHERE watch_id = ?",
  );
  const now = Date.now();
  for (const id of ids) {
    if (mark.run(now, id).changes === 1) touched.add(id);
    history.run(id);
  }
}

function remove(id: string, sessionId: string): boolean {
  return write((touched) => {
    const row = get(id);
    if (!row || row.sessionId !== sessionId || !gmailTargetAgrees(row))
      return false;
    tombstone([id], touched);
    return true;
  });
}

function removeForSession(sessionId: string): void {
  write((touched) =>
    tombstone(
      forSession(sessionId)
        .filter(gmailTargetAgrees)
        .map((row) => row.id),
      touched,
    ),
  );
}

/** Drop tombstones a client could no longer be holding. */
function purgeTombstones(now: number): void {
  getDb()
    .prepare(
      "DELETE FROM session_watches WHERE deleted_at_ms IS NOT NULL AND deleted_at_ms <= ?",
    )
    .run(now - TOMBSTONE_MS);
}

export function watchExpired(row: WatchRecord, now: number): boolean {
  const expiry = row.definition.expiresAtMs;
  if (expiry === undefined) return false;
  // A review discussion Watch's restored expiry is a deadline only as a
  // create or edit writes it, never coerced. Anything else neither throws
  // nor ends the Watch here: its own saved-state check fails it alone,
  // before any read, resume or delivery (`savedThreadReplyState`), and so
  // does a discussion resolution Watch's (`savedThreadResolutionState`) and
  // a pull request comment Watch's (`savedPullRequestCommentState`).
  if (
    (isGithubThreadReplyWatch(row) ||
      isGithubThreadResolutionWatch(row) ||
      isGithubPullRequestCommentWatch(row) ||
      isGithubIssueWatch(row) ||
      isGithubIssueCommentWatch(row) ||
      isGithubReviewRequestWatch(row) ||
      isGithubActionsRunWatch(row) ||
      isGithubActionsWorkflowWatch(row) ||
      isGmailWatch(row)) &&
    !savedMs(expiry)
  )
    return false;
  return expiry <= now;
}

/** Clock-aware state, without the poller's transactional expiry write. */
export function effectiveWatchState(
  row: WatchRecord,
  now: number,
): WatchRecord["state"] {
  return (row.state === "active" || row.state === "paused") &&
    watchExpired(row, now)
    ? "expired"
    : row.state;
}

/**
 * Whether the Watch's saved progress claims a match is owed: such a Watch is
 * never polled. A discussion resolution Watch's claim is read without
 * trusting its progress, which a restore may have damaged; only
 * {@link usableProgress} says whether it can be delivered.
 */
export function hasPending(row: WatchRecord): boolean {
  return isGithubThreadResolutionWatch(row)
    ? threadResolutionClaimsOwed(row.progress)
    : isGithubPullRequestCommentWatch(row)
      ? pullRequestCommentClaimsOwed(row.progress)
      : isGithubIssueWatch(row)
        ? issueClaimsOwed(row.progress)
        : isGithubIssueCommentWatch(row)
          ? issueCommentClaimsOwed(row.progress)
          : isGithubReviewRequestWatch(row)
            ? reviewRequestClaimsOwed(row.progress)
            : isGithubActionsRunWatch(row)
              ? actionsRunClaimsOwed(row.progress)
              : isGithubActionsWorkflowWatch(row)
                ? actionsWorkflowClaimsOwed(row.progress)
                : isGmailWatch(row)
                  ? gmailClaimsOwed(row.progress)
                  : watchHasPendingMatch(row.progress);
}

/**
 * The progress a scheduler pass, delivery, expiry or approval may act on. A
 * discussion resolution Watch has one only while its whole saved state is
 * exactly what its kind writes (`savedThreadResolutionState`); a damaged one
 * has none, so nothing schedules, delivers, settles or rewrites it, and so
 * does a pull request comment Watch (`savedPullRequestCommentState`). Other
 * kinds keep their own checks. Review request damage, whatever the
 * record's kind ({@link reviewRequestsDamaged}), leaves none either, and
 * so does Actions run damage ({@link actionsRunDamaged}), workflow
 * damage ({@link actionsWorkflowDamaged}) and Gmail damage
 * ({@link gmailDamaged}).
 */
export function usableProgress(row: WatchRecord): Progress | undefined {
  if (
    reviewRequestsDamaged(row) ||
    actionsRunDamaged(row) ||
    actionsWorkflowDamaged(row) ||
    gmailDamaged(row)
  )
    return undefined;
  if (isGithubThreadResolutionWatch(row))
    return "error" in savedThreadResolutionState(row)
      ? undefined
      : row.progress;
  if (isGithubPullRequestCommentWatch(row))
    return "error" in savedPullRequestCommentState(row)
      ? undefined
      : row.progress;
  if (isGithubIssueWatch(row))
    return "error" in savedIssueState(row) ? undefined : row.progress;
  if (isGithubIssueCommentWatch(row))
    return "error" in savedIssueCommentState(row) ? undefined : row.progress;
  return row.progress;
}

/** A full commit SHA exactly as a check writes it: 40 lowercase hex. */
function checkedSha(value: unknown): value is string {
  return typeof value === "string" && githubWatchSha(value) === value;
}

/**
 * The head change or conflict ref a check of this Watch could have written,
 * rebuilt from its checked facts alone: this Watch's pull request and event,
 * never current, full lowercase commits, a head change between two
 * different heads. Anything else, including a ref whose own event claims
 * another kind, is undefined. Never checked against today's cursor: history
 * outlives it.
 */
function publicChangeRef(
  source: GithubPullRequestWatchSource,
  event: GithubPullRequestChangeEvent,
  ref: unknown,
): GithubPullRequestEventRef | undefined {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) return;
  const { headSha, previousHeadSha, ...locator } = ref as Record<
    string,
    unknown
  >;
  if (
    locator.kind !== source.kind ||
    locator.repo !== source.repo ||
    locator.number !== source.number ||
    locator.event !== event ||
    locator.current !== false ||
    !checkedSha(headSha)
  )
    return;
  const { kind, repo, number } = source;
  if (event === "conflict")
    return previousHeadSha === undefined
      ? { kind, repo, number, event, current: false, headSha }
      : undefined;
  return checkedSha(previousHeadSha) && previousHeadSha !== headSha
    ? { kind, repo, number, event, current: false, headSha, previousHeadSha }
    : undefined;
}

/**
 * A match as summaries and details show it, or undefined when it can't be
 * shown safely. The Watch's own definition decides, never the stored match:
 * a head change, conflict, review or review discussion Watch shows only a
 * batch rebuilt from checked facts, and no other Watch shows a change,
 * review or reply ref, which only those write. Delivery still checks the stored batch itself, never
 * this projection.
 */
function publicMatch(
  definition: WatchDefinition,
  batch: WatchHistoryEntry,
  delivery: "keep" | "drop",
): WatchHistoryEntry | undefined {
  const { source } = definition;
  // Rebuilt by source: a summary's batch in the exact shape a check saves
  // it, a history entry with its own delivery outcome.
  if (source.kind === "githubPullRequestReview")
    return savedReviewBatch(
      source,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubReviewThreadReply")
    return savedThreadReplyBatch(
      source,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubReviewThreadResolved")
    return savedThreadResolutionBatch(
      definition as GithubThreadResolutionWatchDefinition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubPullRequestComment")
    return savedPullRequestCommentBatch(
      definition as GithubPullRequestCommentWatchDefinition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubIssueState")
    return savedIssueBatch(
      definition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubIssueComment")
    return savedIssueCommentBatch(
      definition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubReviewRequest")
    return savedReviewRequestBatch(
      definition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubActionsRun")
    return savedActionsRunBatch(
      definition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "githubActionsWorkflow")
    return savedActionsWorkflowBatch(
      definition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  if (source.kind === "gmailThreadReply")
    return savedGmailBatch(
      definition,
      batch,
      delivery === "keep" ? "history" : "pending",
    );
  const { id, count, matchedAtMs } = batch;
  const facts =
    typeof id === "string" &&
    typeof count === "number" &&
    typeof matchedAtMs === "number";
  const status =
    delivery === "keep" && batch.delivery ? { delivery: batch.delivery } : {};
  const foreign = batch as {
    reviews?: unknown;
    threadReplies?: unknown;
    threadResolution?: unknown;
    prComments?: unknown;
    issue?: unknown;
    issueComments?: unknown;
    reviewRequests?: unknown;
    actionsRun?: unknown;
    actionsWorkflow?: unknown;
    gmailThread?: unknown;
  };
  if (
    foreign.reviews !== undefined ||
    foreign.threadReplies !== undefined ||
    foreign.threadResolution !== undefined ||
    foreign.prComments !== undefined ||
    foreign.issue !== undefined ||
    foreign.issueComments !== undefined ||
    foreign.reviewRequests !== undefined ||
    foreign.actionsRun !== undefined ||
    foreign.actionsWorkflow !== undefined ||
    foreign.gmailThread !== undefined
  )
    return;
  const ref: unknown = batch.pullRequest;
  if (
    source.kind !== "githubPullRequestState" ||
    !isGithubPullRequestChangeEvent(source.event)
  )
    return ref &&
      typeof ref === "object" &&
      isGithubPullRequestChangeEvent((ref as { event?: unknown }).event)
      ? undefined
      : batch;
  const pullRequest = publicChangeRef(source, source.event, ref);
  if (!pullRequest || !facts) return;
  return { id, count, matchedAtMs, pullRequest, ...status };
}

/**
 * The progress a summary shows: a discussion resolution Watch's only as
 * checked scalars, whatever a restore left (`publicThreadResolutionProgress`).
 */
function publicProgress(
  row: WatchRecord,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery" | "endedBy"
> {
  if (isGithubThreadResolutionWatch(row))
    return publicThreadResolutionProgress(row);
  if (isGithubPullRequestCommentWatch(row))
    return publicPullRequestCommentProgress(row);
  if (isGithubIssueWatch(row)) return publicIssueProgress(row);
  if (isGithubIssueCommentWatch(row)) return publicIssueCommentProgress(row);
  if (isGithubReviewRequestWatch(row)) return publicReviewRequestProgress(row);
  if (isGithubActionsRunWatch(row)) return publicActionsRunProgress(row);
  if (isGithubActionsWorkflowWatch(row))
    return publicActionsWorkflowProgress(row);
  if (isGmailWatch(row)) return publicGmailProgress(row);
  const { definition, progress } = row;
  const lastMatch =
    progress.lastMatch && publicMatch(definition, progress.lastMatch, "drop");
  return {
    ...(progress.lastCheckedAtMs === undefined
      ? {}
      : { lastCheckedAtMs: progress.lastCheckedAtMs }),
    ...(progress.checkError ? { checkError: progress.checkError } : {}),
    ...(lastMatch ? { lastMatch } : {}),
    ...(progress.delivery ? { delivery: progress.delivery } : {}),
    ...(progress.endedBy ? { endedBy: progress.endedBy } : {}),
  };
}

function summaryOf(row: WatchRecord): WatchSummary {
  const { id, sessionId, state, definition } = row;
  const source = definition.source;
  // A review discussion, discussion resolution or pull request comment
  // Watch shows only rebuilt scalars, damaged or not.
  const { name, frequency, expiresAtMs } =
    source.kind === "githubReviewThreadReply" ||
    source.kind === "githubReviewThreadResolved" ||
    source.kind === "githubPullRequestComment" ||
    source.kind === "githubIssueState" ||
    source.kind === "githubIssueComment" ||
    source.kind === "githubReviewRequest"
      ? publicThreadReplySettings(definition)
      : source.kind === "githubActionsRun"
        ? publicActionsRunSettings(definition)
        : source.kind === "githubActionsWorkflow"
          ? publicActionsWorkflowSettings(definition)
          : source.kind === "gmailThreadReply"
            ? publicGmailSettings(definition)
            : definition;
  return {
    id,
    sessionId,
    state,
    name,
    source:
      source.kind === "jiraComment"
        ? {
            kind: source.kind,
            site: source.site,
            issueKey: source.issueKey,
            issueId: source.issueId,
          }
        : source.kind === "slackThreadReply"
          ? {
              kind: source.kind,
              channelId: source.channelId,
              threadTs: source.threadTs,
            }
          : source.kind === "gmailThreadReply"
            ? // Its thread alone, never its sender filter.
              (({ kind, threadId }) => ({ kind, threadId }))(
                publicGmailSource(source, false),
              )
            : source.kind === "githubCi"
              ? source.number !== undefined
                ? {
                    kind: source.kind,
                    repo: source.repo,
                    number: source.number,
                  }
                : { kind: source.kind, repo: source.repo, sha: source.sha }
              : source.kind === "githubReviewThreadReply"
                ? publicThreadReplyLocator(source)
                : source.kind === "githubReviewThreadResolved"
                  ? publicThreadResolutionLocator(source)
                  : source.kind === "githubPullRequestComment"
                    ? // Its pull request alone, never its author filter.
                      publicPullRequestCommentLocator(source)
                    : source.kind === "githubIssueState"
                      ? publicIssueLocator(source)
                      : source.kind === "githubIssueComment"
                        ? // Its issue alone, never its author filter.
                          publicIssueCommentLocator(source)
                        : source.kind === "githubReviewRequest"
                          ? // Its repository alone, never its recipient.
                            publicReviewRequestLocator(source)
                          : source.kind === "githubActionsRun"
                            ? // Its repository and run ID, never its pins.
                              publicActionsRunSource(source)
                            : source.kind === "githubActionsWorkflow"
                              ? // Its repository, file and filter, never its pins.
                                publicActionsWorkflowSource(source)
                              : // A pull request state or review Watch: its pull request.
                                {
                                  kind: source.kind,
                                  repo: source.repo,
                                  number: source.number,
                                },
    frequency,
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    ...publicProgress(row),
  };
}

function summary(id: string): WatchSummary | undefined {
  const row = get(id);
  return row && gmailTargetAgrees(row) ? summaryOf(row) : undefined;
}

function list(): WatchSummary[] {
  return all().filter(gmailTargetAgrees).map(summaryOf);
}

/** The prompt, filters and bounded history of one live Watch. */
function detail(id: string): WatchDetail | null {
  const row = get(id);
  if (!row || !gmailTargetAgrees(row)) return null;
  const history = (
    getDb()
      .prepare(
        "SELECT entry_json FROM session_watch_history WHERE watch_id = ? ORDER BY matched_at_ms DESC, rowid DESC",
      )
      .all(id) as Array<{ entry_json: string }>
  ).flatMap((entry) => {
    // An issue, issue comment or review request Watch's entry that isn't
    // even JSON is left out, as stored; its other entries still show.
    const stored =
      row.definition.source.kind === "githubIssueState" ||
      row.definition.source.kind === "githubIssueComment" ||
      row.definition.source.kind === "githubReviewRequest" ||
      row.definition.source.kind === "githubActionsRun" ||
      row.definition.source.kind === "githubActionsWorkflow" ||
      row.definition.source.kind === "gmailThreadReply"
        ? parsed(entry.entry_json)
        : { value: JSON.parse(entry.entry_json) as unknown };
    const match =
      stored &&
      publicMatch(row.definition, stored.value as WatchHistoryEntry, "keep");
    return match ? [match] : [];
  });
  const { definition } = row;
  // A review discussion, discussion resolution or pull request comment
  // Watch's own fields only, rebuilt from scalars: nothing else stored, its
  // pins included, reaches a client.
  const { name, frequency, expiresAtMs, source, prompt } =
    definition.source.kind === "githubReviewThreadReply"
      ? {
          ...publicThreadReplySettings(definition),
          source: publicThreadReplySource(definition.source),
        }
      : definition.source.kind === "githubReviewThreadResolved"
        ? {
            ...publicThreadReplySettings(definition),
            source: publicThreadResolutionSource(definition.source),
          }
        : definition.source.kind === "githubPullRequestComment"
          ? {
              ...publicThreadReplySettings(definition),
              source: publicPullRequestCommentSource(definition.source),
            }
          : definition.source.kind === "githubIssueState"
            ? {
                ...publicThreadReplySettings(definition),
                source: publicIssueSource(definition.source),
              }
            : definition.source.kind === "githubIssueComment"
              ? {
                  ...publicThreadReplySettings(definition),
                  source: publicIssueCommentSource(definition.source),
                }
              : definition.source.kind === "githubReviewRequest"
                ? {
                    ...publicThreadReplySettings(definition),
                    source: publicReviewRequestSource(definition.source),
                  }
                : definition.source.kind === "githubActionsRun"
                  ? {
                      ...publicActionsRunSettings(definition),
                      source: publicActionsRunSource(definition.source),
                    }
                  : definition.source.kind === "githubActionsWorkflow"
                    ? {
                        ...publicActionsWorkflowSettings(definition),
                        source: publicActionsWorkflowSource(definition.source),
                      }
                    : definition.source.kind === "gmailThreadReply"
                      ? {
                          ...publicGmailSettings(definition),
                          // The authorized detail: its filter included.
                          source: publicGmailSource(definition.source, true),
                        }
                      : { ...definition, prompt: definition.reaction.prompt };
  return {
    id,
    version: row.version,
    name,
    frequency,
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    source,
    prompt,
    history,
  };
}

/**
 * `{revision, live}` for exactly these ids. A tombstone isn't live, and nor
 * is a Watch no session can claim ({@link gmailTargetAgrees}): both leave
 * the topic as a delete at their stored revision, as {@link summary},
 * {@link list} and {@link digest} leave them out.
 */
function revisionsFor(
  ids: readonly string[],
): Map<string, { revision: number; live: boolean }> {
  const read = getDb().prepare("SELECT * FROM session_watches WHERE id = ?");
  const out = new Map<string, { revision: number; live: boolean }>();
  for (const id of ids) {
    const row = read.get(id) as
      (Row & { deleted_at_ms: number | null }) | undefined;
    if (row)
      out.set(id, {
        revision: row.revision,
        live: row.deleted_at_ms === null && storedTargetAgrees(row),
      });
  }
  return out;
}

function digest(): StateDigestEntry[] {
  const rows = getDb()
    .prepare(`SELECT * FROM session_watches WHERE ${LIVE} ORDER BY id`)
    .all() as unknown as Row[];
  return rows
    .filter(storedTargetAgrees)
    .map(({ id, revision }) => ({ id, revision }));
}

export const watchStore = {
  get,
  all,
  activeUnexpiredCount,
  due,
  forSession,
  create,
  createSlack,
  createGithub,
  createGmail,
  save,
  saveDefinition,
  remove,
  removeForSession,
  purgeTombstones,
  summary,
  list,
  detail,
  revisionsFor,
  digest,
};

/**
 * GitHub pull request, CI, review, review discussion, discussion resolution
 * and pull request comment Watches (`docs/watches.md`): the lifecycle state
 * rules, the commit of one proven observation (the head change and conflict
 * rules are `watchGithubChanges.ts`, the review rules
 * `watchGithubReviews.ts`, the reply rules `watchGithubThreadReplies.ts`,
 * the resolution rules `watchGithubThreadResolution.ts`, the comment rules
 * `watchGithubPullRequestComments.ts`), and issue and issue comment Watches
 * (the issue rules `watchGithubIssueState.ts`, the issue comment rules
 * `watchGithubIssueComments.ts`), review request Watches
 * (`watchGithubReviewRequests.ts`), Actions run Watches
 * (`watchGithubActionsRun.ts`) and workflow Watches
 * (`watchGithubActionsWorkflow.ts`): the shared dispatch budget and the poll
 * arm. A check reads only through `watchGithub.ts`, which proves the
 * Watch's own route and account first.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  isGithubPullRequestChangeEvent,
  watchEnded,
  type GithubPullRequestChangeEvent,
  type GithubPullRequestLifecycleEvent,
} from "@assistant/shared/watches";
import {
  actionsRunDamaged,
  actionsWorkflowDamaged,
  isGithubActionsRunWatch,
  isGithubActionsWorkflowWatch,
  isGithubCiWatch,
  githubLifecycleMerged,
  isGithubIssueCommentWatch,
  isGithubIssueWatch,
  isGithubPullRequestCommentWatch,
  isGithubReviewRequestWatch,
  isGithubReviewWatch,
  isGithubSourceWatch,
  isGithubThreadReplyWatch,
  isGithubThreadResolutionWatch,
  isGithubWatch,
  watchExpired,
  watchStore,
  type GithubActionsRunWatchRecord,
  type GithubActionsWorkflowWatchRecord,
  type GithubCiWatchCursor,
  type GithubCiWatchRecord,
  type GithubIssueCommentWatchRecord,
  type GithubIssueWatchRecord,
  type GithubPullRequestCommentWatchRecord,
  type GithubReviewRequestWatchRecord,
  type GithubReviewWatchRecord,
  type GithubThreadReplyWatchRecord,
  type GithubThreadResolutionWatchRecord,
  type GithubWatchCursor,
  type GithubWatchRecord,
  reviewRequestsDamaged,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import type { GithubPullRequestLifecycle } from "../githubPullRequestLifecycle.ts";
import { MIN_RATE_LIMIT_REMAINING } from "../tools/pullRequestCheckWatch.ts";
import { stillCurrent, targetState } from "./watchCheckCommit.ts";
import {
  WatchGithubError,
  watchGithubBatch,
  type WatchGithubOptions,
  type WatchGithubWorkflowScan,
} from "./watchGithub.ts";
import { githubChangeStep } from "./watchGithubChanges.ts";
import { githubCiMatches, githubCiMatchRef } from "./watchGithubCi.ts";
import {
  githubReviewStep,
  savedReviewCursor,
  savedReviewDefinition,
} from "./watchGithubReviews.ts";
import type { GithubReview } from "../githubReviewEvidence.ts";
import type { GithubReviewComment } from "../githubReviewCommentEvidence.ts";
import type { GithubPullRequestComment } from "../githubPullRequestCommentEvidence.ts";
import {
  githubPullRequestCommentStep,
  savedPullRequestCommentState,
} from "./watchGithubPullRequestComments.ts";
import { githubIssueStep, savedIssueState } from "./watchGithubIssueState.ts";
import {
  githubIssueCommentStep,
  savedIssueCommentState,
} from "./watchGithubIssueComments.ts";
import type { GithubIssueComment } from "../githubIssueCommentEvidence.ts";
import {
  githubReviewRequestStep,
  reviewRequestMatchesFor,
  savedReviewRequestState,
} from "./watchGithubReviewRequests.ts";
import {
  githubReviewRequestHidden,
  githubReviewRequestScanHasTeams,
  type GithubReviewRequestScan,
  type GithubTeamMembership,
} from "../githubReviewRequestEvidence.ts";
import {
  githubThreadReplyStep,
  savedThreadReplyState,
} from "./watchGithubThreadReplies.ts";
import {
  githubActionsRunStep,
  savedActionsRunState,
} from "./watchGithubActionsRun.ts";
import type { GithubActionsRunEvidence } from "../githubActionsRunEvidence.ts";
import {
  githubActionsWorkflowObservation,
  savedActionsWorkflowState,
} from "./watchGithubActionsWorkflow.ts";
import {
  advanceGithubWorkflowCursor,
  type GithubWorkflowStep,
} from "./watchGithubActionsWorkflowScan.ts";
import {
  githubThreadResolutionStep,
  savedThreadResolutionState,
} from "./watchGithubThreadResolution.ts";

/**
 * Any kind of GitHub Watch: lifecycle, CI, review, review discussion,
 * discussion resolution, pull request comment, issue, issue comment, review
 * request, Actions run or workflow.
 */
type GithubSourceRecord =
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
  | GithubActionsWorkflowWatchRecord;
type WatchGithubCheck = Awaited<
  ReturnType<ReturnType<typeof watchGithubBatch>["connect"]>
>;

export const GITHUB_WATCH_INTERVAL_MS = 5 * 60_000;
const GROUPS_PER_TICK = 6;
/** The most distinct review threads a pull request group reads per tick. */
const THREADS_PER_GROUP = 6;
const CONCURRENCY = 2;
const TICK_MS = 120_000;
/** A throttle without a deadline GitHub named. */
const THROTTLE_FALLBACK_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 60 * 60_000;

type PrState = GithubWatchCursor["prState"];

/**
 * Whether moving between two proven snapshots is the Watch's event. Only
 * the step itself counts: merged from either state, open to closed without
 * merging, and closed without merging back to open. An unchanged state never
 * matches, and nothing leaves merged.
 */
export function githubWatchMatches(
  from: PrState,
  to: PrState,
  event: GithubPullRequestLifecycleEvent,
): boolean {
  if (from === to || from === "merged") return false;
  if (to === "merged") return event === "merged";
  if (to === "closed") return event === "closed";
  return event === "reopened";
}

type GithubChangeWatchRecord = GithubWatchRecord & {
  definition: {
    source: GithubWatchRecord["definition"]["source"] & {
      event: GithubPullRequestChangeEvent;
    };
  };
};

function isGithubChangeWatch(
  row: GithubWatchRecord,
): row is GithubChangeWatchRecord {
  return isGithubPullRequestChangeEvent(row.definition.source.event);
}

/**
 * Commit one proven snapshot of the pull request. For a lifecycle event
 * its state is the new cursor whether or not it matched, with the match
 * pending in the same revision. A merge that is not the Watch's event ends
 * it here; a matching one ends it once its delivery settles
 * (`watchDelivery.ts`). A head change or conflict Watch takes its own step.
 */
function saveGithubCheck(
  row: GithubWatchRecord,
  pull: GithubPullRequestLifecycle,
  now: number,
): void {
  if (isGithubChangeWatch(row)) {
    saveGithubChangeCheck(row, pull, now);
    return;
  }
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
  const observed = pull.state;
  const { source } = row.definition;
  // Not a change event (above), so one of the lifecycle events.
  const event = source.event as GithubPullRequestLifecycleEvent;
  const matched = githubWatchMatches(
    row.progress.cursor.prState,
    observed,
    event,
  );
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const endsUnmatched = observed === "merged" && !matched;
  const next: GithubWatchRecord = {
    ...row,
    state: endsUnmatched ? "completed" : row.state,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: {
      ...progress,
      cursor: { prState: observed },
      lastCheckedAtMs: now,
      ...(endsUnmatched ? { endedBy: "pullRequestMerged" as const } : {}),
    },
  };
  if (matched) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      count: 1,
      pullRequest: {
        kind: source.kind,
        repo: source.repo,
        number: source.number,
        event,
        current: false,
      },
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    matched &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/**
 * Commit one proven snapshot to a head change or conflict Watch
 * (`githubChangeStep`): the next cursor, with a match pending in the same
 * revision. A close or merge ends it without its event; evidence it needs
 * but lacks, or a corrupt cursor, fails only this Watch and keeps its
 * cursor.
 */
function saveGithubChangeCheck(
  row: GithubChangeWatchRecord,
  pull: GithubPullRequestLifecycle,
  now: number,
): void {
  if (pull.state !== "open") {
    endGithubByPullRequest(row, pull.state, now);
    return;
  }
  const step = githubChangeStep(row.definition.source, row.progress.cursor, {
    ...pull,
    state: "open",
  });
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const next: GithubWatchRecord = {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: step.cursor, lastCheckedAtMs: now },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      count: 1,
      pullRequest: step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/**
 * Commit one proven CI observation as the new cursor, matched or not, with a
 * match pending in the same revision. For a followed pull request the caller
 * confirmed the same open pull request at the same head after the CI read
 * before it passes a match here.
 */
function saveGithubCiCheck(
  row: GithubCiWatchRecord,
  observed: GithubCiWatchCursor,
  now: number,
): GithubCiWatchRecord | undefined {
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return undefined;
  const { source } = row.definition;
  const matched = githubCiMatches(row.progress.cursor, observed, source.event);
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const next: GithubCiWatchRecord = {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: observed, lastCheckedAtMs: now },
  };
  if (matched) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      count: 1,
      ci: githubCiMatchRef(source, observed, false),
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (!watchStore.save(row, next)) return undefined;
  if (matched && targetState(row.sessionId) === "open")
    wakeSessionDelivery(row.sessionId);
  // The row as written, still synchronous, so its revision is this save's.
  const saved = watchStore.get(row.id);
  return saved && isGithubCiWatch(saved) ? saved : undefined;
}

/**
 * A pull request a check proved merged or closed ends a CI Watch following
 * it, or a head change or conflict Watch, without its event; the cursor
 * stays the last observation.
 */
function endGithubByPullRequest(
  row: GithubSourceRecord,
  state: "closed" | "merged",
  now: number,
): void {
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  watchStore.save(row, {
    ...row,
    state: "completed",
    progress: {
      ...progress,
      lastCheckedAtMs: now,
      endedBy: state === "merged" ? "pullRequestMerged" : "pullRequestClosed",
    },
  });
}

/**
 * The followed pull request moved to another head after its CI read: no
 * observation of the old head is kept for a possible match, and the Watch
 * tries again at its next ordinary check, never sooner.
 */
function deferGithubCiCheck(row: GithubCiWatchRecord, now: number): void {
  if (watchExpired(row, now)) return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  watchStore.save(row, {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, lastCheckedAtMs: now },
  });
}

/**
 * Commit one complete review list to a review Watch (`githubReviewStep`):
 * the grown set of submitted IDs, with a match pending in the same
 * revision. On a merged or closed pull request this is the final check:
 * without a match the Watch ends here, with one it stays owed, its cursor
 * marked closing, and ends once that delivery settles
 * (`watchDelivery.ts`), even when Continuous. A corrupt cursor or an
 * overfull set fails only this Watch and keeps its cursor.
 */
function saveGithubReviewCheck(
  row: GithubReviewWatchRecord,
  state: PrState,
  reviews: readonly GithubReview[],
  now: number,
): void {
  const closing = state === "open" ? undefined : state;
  const { source, frequency } = row.definition;
  const step = githubReviewStep(
    source,
    frequency,
    row.progress.cursor,
    reviews,
    closing,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const ends = closing !== undefined && !step.match;
  const next: GithubReviewWatchRecord = {
    ...row,
    state: ends ? "completed" : row.state,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: {
      ...progress,
      cursor: step.cursor,
      lastCheckedAtMs: now,
      ...(ends
        ? {
            endedBy:
              closing === "merged"
                ? ("pullRequestMerged" as const)
                : ("pullRequestClosed" as const),
          }
        : {}),
    },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/** No review Watch of the group still needs the list: an unsent stop. */
class GithubReviewDemandGone extends Error {}

/**
 * Read and commit one complete review list for a group's still-current
 * review Watches, judged by the group's first pull request read, never the
 * CI confirmation: a merged or closed pull request's list is the final
 * check, each full page confirmed. A Watch whose saved cursor is corrupt
 * fails without a read, and with no Watch left nothing is read; once no
 * Watch still needs the list, no further page leaves and nothing fails. A
 * read error is thrown to the caller, which fails only these Watches.
 */
async function checkGithubReviewRows(
  github: WatchGithubCheck,
  rows: readonly GithubReviewWatchRecord[],
  pull: GithubPullRequestLifecycle,
  now: () => number,
): Promise<void> {
  let at = now();
  const live: GithubReviewWatchRecord[] = [];
  for (const row of rows) {
    if (!stillCurrent(row, at)) continue;
    const cursor = savedReviewCursor(row.progress.cursor);
    if (cursor && cursor.closing === undefined) live.push(row);
    else failGithubCheck(row, new WatchGithubError("progress"), at, undefined);
  }
  if (!live.length) return;
  let reviews: GithubReview[];
  try {
    reviews = await github.reviews(pull, {
      confirm: pull.state !== "open",
      demand: () => {
        if (!live.some((row) => stillCurrent(row, now())))
          throw new GithubReviewDemandGone();
      },
    });
  } catch (error) {
    if (error instanceof GithubReviewDemandGone) return;
    throw error;
  }
  // Synchronous from here to every save.
  github.assertCurrent();
  at = now();
  for (const row of live)
    if (stillCurrent(row, at))
      saveGithubReviewCheck(row, pull.state, reviews, at);
}

/**
 * Commit one complete inline review comment list to a review discussion
 * Watch (`githubThreadReplyStep`), exactly like a review Watch's check
 * ({@link saveGithubReviewCheck}): the grown set of direct reply IDs, a
 * match pending in the same revision, and on a merged or closed pull
 * request the final check, which ends the Watch without a match or leaves
 * it owed and closing with one. A corrupt cursor, an inconsistent
 * discussion or an overfull set fails only this Watch and keeps its cursor.
 */
function saveGithubThreadReplyCheck(
  row: GithubThreadReplyWatchRecord,
  state: PrState,
  comments: readonly GithubReviewComment[],
  now: number,
): void {
  const closing = state === "open" ? undefined : state;
  const { source, frequency } = row.definition;
  const step = githubThreadReplyStep(
    source,
    frequency,
    row.progress.cursor,
    comments,
    closing,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const ends = closing !== undefined && !step.match;
  const next: GithubThreadReplyWatchRecord = {
    ...row,
    state: ends ? "completed" : row.state,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: {
      ...progress,
      cursor: step.cursor,
      lastCheckedAtMs: now,
      ...(ends
        ? {
            endedBy:
              closing === "merged"
                ? ("pullRequestMerged" as const)
                : ("pullRequestClosed" as const),
          }
        : {}),
    },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/** No review discussion Watch of the group still needs the list. */
class GithubThreadReplyDemandGone extends Error {}

/**
 * Read and commit one complete inline review comment list for a group's
 * still-current review discussion Watches, whatever discussion each
 * follows: one list per pull request group, judged by the group's first
 * pull request read. A merged or closed pull request's list is the final
 * check, each full page confirmed; an open one's is read once. A Watch whose
 * saved cursor is corrupt failed before grouping, with no Watch left nothing
 * is read, and once no Watch still needs the list no further page leaves
 * and nothing fails. A read error is thrown to the caller, which fails only
 * these Watches.
 */
async function checkGithubThreadReplyRows(
  github: WatchGithubCheck,
  rows: readonly GithubThreadReplyWatchRecord[],
  pull: GithubPullRequestLifecycle,
  now: () => number,
): Promise<void> {
  let at = now();
  // Each saved cursor was checked before grouping; the step checks it again.
  const live = rows.filter((row) => stillCurrent(row, at));
  if (!live.length) return;
  let comments: GithubReviewComment[];
  try {
    comments = await github.reviewComments(pull, {
      confirm: pull.state !== "open",
      demand: () => {
        if (!live.some((row) => stillCurrent(row, now())))
          throw new GithubThreadReplyDemandGone();
      },
    });
  } catch (error) {
    if (error instanceof GithubThreadReplyDemandGone) return;
    throw error;
  }
  // Synchronous from here to every save.
  github.assertCurrent();
  at = now();
  for (const row of live)
    if (stillCurrent(row, at))
      saveGithubThreadReplyCheck(row, pull.state, comments, at);
}

/**
 * Commit one complete general comment list to a pull request comment Watch
 * (`githubPullRequestCommentStep`), exactly like a review discussion
 * Watch's check ({@link saveGithubThreadReplyCheck}): the grown set of seen
 * comment IDs, a match pending in the same revision, and on a merged or
 * closed pull request the final check, which ends the Watch without a match
 * or leaves it owed and closing with one. A corrupt cursor or an overfull
 * set fails only this Watch and keeps its cursor; a state damaged since the
 * check began is never rewritten.
 */
function saveGithubPullRequestCommentCheck(
  row: GithubPullRequestCommentWatchRecord,
  state: PrState,
  comments: readonly GithubPullRequestComment[],
  now: number,
): void {
  const closing = state === "open" ? undefined : state;
  const step = githubPullRequestCommentStep(
    row.definition,
    row.progress.cursor,
    comments,
    closing,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (
    watchExpired(row, now) ||
    targetState(row.sessionId) === "missing" ||
    !stillUsable(row)
  )
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const ends = closing !== undefined && !step.match;
  const next: GithubPullRequestCommentWatchRecord = {
    ...row,
    state: ends ? "completed" : row.state,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: {
      ...progress,
      cursor: step.cursor,
      lastCheckedAtMs: now,
      ...(ends
        ? {
            endedBy:
              closing === "merged"
                ? ("pullRequestMerged" as const)
                : ("pullRequestClosed" as const),
          }
        : {}),
    },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/** No pull request comment Watch of the group still needs the list. */
class GithubPullRequestCommentDemandGone extends Error {}

/**
 * Read and commit one complete general comment list for a group's
 * still-current pull request comment Watches, whatever author each counts
 * and whichever session it wakes: one list per pull request group, judged
 * by the group's first pull request read, so on a merged or closed pull
 * request it is the final check. A Watch whose saved state is damaged was
 * deferred before grouping, with no Watch left nothing is read, and once no
 * Watch still needs the list no further page leaves and nothing fails. A
 * read error is thrown to the caller, which fails only these Watches.
 */
async function checkGithubPullRequestCommentRows(
  github: WatchGithubCheck,
  rows: readonly GithubPullRequestCommentWatchRecord[],
  pull: GithubPullRequestLifecycle,
  now: () => number,
): Promise<void> {
  let at = now();
  // Each saved state was checked before grouping; the step checks it again.
  const live = rows.filter((row) => stillCurrent(row, at));
  if (!live.length) return;
  let comments: GithubPullRequestComment[];
  try {
    comments = await github.pullRequestComments(pull, {
      demand: () => {
        if (!live.some((row) => stillCurrent(row, now())))
          throw new GithubPullRequestCommentDemandGone();
      },
    });
  } catch (error) {
    if (error instanceof GithubPullRequestCommentDemandGone) return;
    throw error;
  }
  // Synchronous from here to every save.
  github.assertCurrent();
  at = now();
  for (const row of live)
    if (stillCurrent(row, at))
      saveGithubPullRequestCommentCheck(row, pull.state, comments, at);
}

/**
 * Commit one observed state of a discussion resolution Watch's review thread
 * (`githubThreadResolutionStep`): the observed state as the new cursor, a
 * match pending in the same revision. On a merged or closed pull request this
 * is the final check, exactly like a review Watch's
 * ({@link saveGithubReviewCheck}): without a match the Watch ends, with one
 * it stays owed and closing. A corrupt cursor fails only this Watch and keeps
 * it.
 */
function saveGithubThreadResolutionCheck(
  row: GithubThreadResolutionWatchRecord,
  state: PrState,
  resolved: boolean,
  now: number,
): void {
  const closing = state === "open" ? undefined : state;
  const step = githubThreadResolutionStep(
    row.definition,
    row.progress.cursor,
    resolved,
    closing,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (
    watchExpired(row, now) ||
    targetState(row.sessionId) === "missing" ||
    !stillUsable(row)
  )
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const ends = closing !== undefined && !step.match;
  const next: GithubThreadResolutionWatchRecord = {
    ...row,
    state: ends ? "completed" : row.state,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: {
      ...progress,
      cursor: step.cursor,
      lastCheckedAtMs: now,
      ...(ends
        ? {
            endedBy:
              closing === "merged"
                ? ("pullRequestMerged" as const)
                : ("pullRequestClosed" as const),
          }
        : {}),
    },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/**
 * Commit one proven state of an issue Watch's pinned issue
 * (`githubIssueStep`): the observed state as the new cursor, a match pending
 * in the same revision, before any wake. An issue never ends a Watch: Once
 * completes only when its match settles (`watchDelivery.ts`). A corrupt
 * cursor fails only this Watch; a state damaged since the check began is
 * never rewritten.
 */
function saveGithubIssueCheck(
  row: GithubIssueWatchRecord,
  observed: "open" | "closed",
  now: number,
): void {
  const step = githubIssueStep(
    row.definition.source,
    row.progress.cursor,
    observed,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (
    watchExpired(row, now) ||
    targetState(row.sessionId) === "missing" ||
    !stillUsable(row)
  )
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const next: GithubIssueWatchRecord = {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: step.cursor, lastCheckedAtMs: now },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/**
 * Commit one complete comment list of an issue comment Watch's pinned issue
 * (`githubIssueCommentStep`): the grown set of seen comment IDs, a match
 * pending in the same revision, before any wake. Whatever state the issue
 * is in: closing or reopening it never ends the Watch. A corrupt cursor or
 * an overfull set fails only this Watch and keeps its cursor; a state
 * damaged since the check began is never rewritten.
 */
function saveGithubIssueCommentCheck(
  row: GithubIssueCommentWatchRecord,
  comments: readonly GithubIssueComment[],
  now: number,
): void {
  const step = githubIssueCommentStep(
    row.definition,
    row.progress.cursor,
    comments,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (
    watchExpired(row, now) ||
    targetState(row.sessionId) === "missing" ||
    !stillUsable(row)
  )
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const next: GithubIssueCommentWatchRecord = {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: step.cursor, lastCheckedAtMs: now },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/** No issue comment Watch of the group still needs the list. */
class GithubIssueCommentDemandGone extends Error {}

/** How an issue group's reads report a failure of some of its Watches. */
interface IssueGroupControl {
  /** The poll was cancelled: nothing more is recorded. */
  cancelled: () => boolean;
  /** The tick's deadline passed or a cooldown began: nothing more leaves. */
  stopped: () => boolean;
  fail: (rows: readonly GithubSourceRecord[], error: unknown) => void;
}

/**
 * Read and commit one issue group's Watches, whatever event, filter, start
 * or frequency each has and whichever session it wakes. Only a Watch still
 * wanted counts ({@link issueStillWanted}), each at every send and before
 * each save.
 *
 * With an issue comment Watch still wanted, one complete comment list is
 * read for all of them, never a pull request: every page needs such a Watch
 * (`demand`), so an issue Watch alone never keeps the list going, and once
 * none is left no further page leaves and nothing fails. The issue state
 * the list's first page proved (`observe`) is committed for the issue
 * Watches at once, without waiting for later pages, and stands whatever the
 * rest of the list brings: a state, never a comment match. Only when no
 * such state reached them, the list stopped or failed before it, do still
 * wanted issue Watches get their own single state read, under the same
 * guards and cooldown (a throttle the list met holds it unsent), and never
 * after the tick stopped. Without a comment Watch still wanted, the issue
 * Watches take that one state read alone.
 *
 * A failure of the list fails only the comment Watches, and of the state,
 * only the issue Watches; their cursors are kept.
 */
async function checkGithubIssueRows(
  github: WatchGithubCheck,
  states: readonly GithubIssueWatchRecord[],
  comments: readonly GithubIssueCommentWatchRecord[],
  now: () => number,
  control: IssueGroupControl,
): Promise<void> {
  const head = states[0] ?? comments[0];
  if (!head) return;
  const { source, issueNodeId } = head.definition;
  const stateWanted = () => states.some((row) => issueStillWanted(row, now()));
  const commentWanted = () =>
    comments.some((row) => issueStillWanted(row, now()));
  let stateSeen = false;
  let stateFailure: { error: unknown } | undefined;
  // Synchronous from the proof to every save of the issue Watches.
  const commitState = (state: "open" | "closed") => {
    stateSeen = true;
    github.assertCurrent();
    const at = now();
    for (const row of states)
      if (issueStillWanted(row, at)) saveGithubIssueCheck(row, state, at);
  };
  let listFailure: { error: unknown } | undefined;
  if (commentWanted()) {
    try {
      const list = await github.issueComments(source.number, issueNodeId, {
        demand: () => {
          if (!commentWanted()) throw new GithubIssueCommentDemandGone();
        },
        // Never throws: a throw would end the list for the comment Watches.
        observe: (issue) => {
          if (!states.length) return;
          try {
            commitState(issue.state);
          } catch (error) {
            stateFailure = { error };
          }
        },
      });
      // Synchronous from here to every save of the comment Watches.
      github.assertCurrent();
      const at = now();
      for (const row of comments)
        if (issueStillWanted(row, at))
          saveGithubIssueCommentCheck(row, list, at);
    } catch (error) {
      if (!(error instanceof GithubIssueCommentDemandGone))
        listFailure = { error };
    }
  }
  if (control.cancelled()) return;
  if (listFailure) {
    // Learned before the state read below, so a throttle holds it unsent.
    noteGithubWatchThrottle(listFailure.error, now());
    control.fail(comments, listFailure.error);
  }
  if (
    !stateSeen &&
    !stateFailure &&
    states.length &&
    stateWanted() &&
    !control.stopped()
  ) {
    try {
      const issue = await github.issue(source.number, issueNodeId, {
        demand: () => {
          if (!stateWanted()) throw new GithubIssueCommentDemandGone();
        },
      });
      commitState(issue.state);
    } catch (error) {
      if (!(error instanceof GithubIssueCommentDemandGone))
        stateFailure = { error };
    }
  }
  if (stateFailure && !control.cancelled())
    control.fail(states, stateFailure.error);
}

/**
 * Commit one whole scan of a review request Watch's pinned repository
 * (`githubReviewRequestStep`): the requests that count for its recipient
 * now replace its saved set, with a match pending in the same revision,
 * before any wake. `membership` is the proven one for a choice including
 * teams, never consulted for Me. A Me Watch keeps the saved requests
 * GitHub now answers with a hidden reviewer on the same pull request
 * (`githubReviewRequestHidden`), from its own set only. A corrupt cursor,
 * a hidden request on another pull request or too many requests counting
 * fails only this Watch and keeps its set; a state damaged since the check
 * began is never rewritten.
 */
function saveGithubReviewRequestCheck(
  row: GithubReviewRequestWatchRecord,
  scan: GithubReviewRequestScan,
  accountId: number,
  membership: GithubTeamMembership | undefined,
  now: number,
): void {
  const step = githubReviewRequestStep(
    row.definition,
    row.progress.cursor,
    reviewRequestMatchesFor(
      scan,
      row.definition.source.recipient,
      accountId,
      membership,
    ),
    false,
    row.definition.source.recipient === "me"
      ? githubReviewRequestHidden(scan)
      : undefined,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (
    watchExpired(row, now) ||
    targetState(row.sessionId) === "missing" ||
    !stillUsable(row) ||
    !reviewRequestUnchanged(row, now)
  )
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const next: GithubReviewRequestWatchRecord = {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: step.cursor, lastCheckedAtMs: now },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/** No review request Watch of the group still needs the read. */
class GithubReviewRequestDemandGone extends Error {}

/**
 * Read and commit one repository group's review request Watches, whatever
 * recipient or frequency each has and whichever session it wakes: one whole
 * scan for all of them, then, only while a team or both Watch is still
 * wanted, one team membership read, shared by the batch's checks on the
 * same proof. Only a Watch still wanted counts ({@link issueStillWanted}),
 * each at every send and retry (`demand`) and before each save.
 *
 * The scan asks Team fields only while a team or both Watch is still
 * wanted; otherwise, a Me group included, it reads without them. Once
 * GitHub refuses the Team fields or hides a reviewer (`teamDetail`), every
 * team or both Watch still wanted fails at once with that fixed reason,
 * keeping its set and never narrowed; the scan then goes on without Team
 * fields for the Me Watches alone (the refused page asked once more), or
 * stops with none left. A later failure of that scan fails only the Me
 * Watches, never a team Watch twice.
 *
 * The Me Watches commit from the scan alone, before the membership read
 * leaves, so its failure never touches them. A team or both Watch commits
 * only with that membership, read only after a scan that proved team
 * detail: a failed or refused membership read fails them all with its
 * fixed reason and keeps their sets, never narrowed to the requests naming
 * the account alone. Any other failed scan is thrown to the group's
 * handler and fails every Watch still wanted. The tick's deadline or a
 * cooldown that began meanwhile leaves the team Watches due, unsent.
 */
async function checkGithubReviewRequestRows(
  github: WatchGithubCheck,
  rows: readonly GithubReviewRequestWatchRecord[],
  now: () => number,
  control: IssueGroupControl,
): Promise<void> {
  const head = rows[0];
  if (!head) return;
  const direct = rows.filter((row) => row.definition.source.recipient === "me");
  const teams = rows.filter((row) => row.definition.source.recipient !== "me");
  const live = (group: readonly GithubReviewRequestWatchRecord[]) => {
    const at = now();
    return group.some((row) => issueStillWanted(row, at));
  };
  const wanted = (group: readonly GithubReviewRequestWatchRecord[]) => () => {
    if (!live(group)) throw new GithubReviewRequestDemandGone();
  };
  /** GitHub withheld team detail: the team Watches already failed. */
  let teamFailed = false;
  let scan: GithubReviewRequestScan;
  try {
    scan = await github.reviewRequests(head.definition.repositoryNodeId, {
      // Once the team Watches failed, only a Me Watch keeps it going.
      demand: () => {
        if (!live(direct) && (teamFailed || !live(teams)))
          throw new GithubReviewRequestDemandGone();
      },
      teams: () => !teamFailed && live(teams),
      teamsUnavailable: (error) => {
        teamFailed = true;
        if (!control.cancelled()) control.fail(teams, error);
        if (!live(direct)) throw new GithubReviewRequestDemandGone();
      },
    });
  } catch (error) {
    if (error instanceof GithubReviewRequestDemandGone) return;
    if (!teamFailed) throw error;
    // The rest was read for the Me Watches alone.
    if (!control.cancelled()) control.fail(direct, error);
    return;
  }
  const { accountId } = github.binding;
  // Synchronous from here to every save of the Me Watches.
  github.assertCurrent();
  let at = now();
  for (const row of direct)
    if (issueStillWanted(row, at))
      saveGithubReviewRequestCheck(row, scan, accountId, undefined, at);
  if (teamFailed || control.cancelled() || control.stopped() || !live(teams))
    return;
  // No team Watch was wanted when a page left, so the scan proves no team
  // choice: they stay due, saved as they were.
  if (!githubReviewRequestScanHasTeams(scan)) return;
  let membership: GithubTeamMembership;
  try {
    membership = await github.teamMembership({ demand: wanted(teams) });
    // Synchronous from here to every save of the team Watches.
    github.assertCurrent();
  } catch (error) {
    if (error instanceof GithubReviewRequestDemandGone || control.cancelled())
      return;
    control.fail(teams, error);
    return;
  }
  at = now();
  for (const row of teams)
    if (issueStillWanted(row, at))
      saveGithubReviewRequestCheck(row, scan, accountId, membership, at);
}

/**
 * Commit one Actions run Watch's step from the group's one proven read,
 * compared with this Watch's own cursor: a lower attempt than it holds is
 * stale and moves nothing but the check time; a completed attempt is its
 * one match, pending in the same write as the cursor and its history. Only
 * while the stored row is still exactly the one the check began with
 * ({@link reviewRequestUnchanged}), synchronously after the read.
 */
function saveGithubActionsRunCheck(
  row: GithubActionsRunWatchRecord,
  run: GithubActionsRunEvidence,
  now: number,
): void {
  const step = githubActionsRunStep(
    row.definition.source,
    row.progress.cursor,
    run,
  );
  if ("error" in step) {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (
    watchExpired(row, now) ||
    targetState(row.sessionId) === "missing" ||
    !stillUsable(row) ||
    !reviewRequestUnchanged(row, now)
  )
    return;
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const next: GithubActionsRunWatchRecord = {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: step.cursor, lastCheckedAtMs: now },
  };
  if (step.match) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...step.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
  }
  if (
    watchStore.save(row, next) &&
    step.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/** No Actions run Watch of the group still needs the read. */
class GithubActionsRunDemandGone extends Error {}

/**
 * Read and commit one run group's Actions run Watches, whichever session
 * each wakes: one run read (`actionsRun`) for all of them, bound to the
 * group's pins, sent and retried only while at least one of them is still
 * wanted ({@link issueStillWanted}) and committed to each still wanted one
 * by its own cursor. A failed read is thrown to the group's handler, which
 * fails every Watch still wanted with its fixed reason and moves no cursor.
 */
async function checkGithubActionsRunRows(
  github: WatchGithubCheck,
  rows: readonly GithubActionsRunWatchRecord[],
  now: () => number,
): Promise<void> {
  const head = rows[0];
  if (!head) return;
  const live = () => {
    const at = now();
    return rows.some((row) => issueStillWanted(row, at));
  };
  let run: GithubActionsRunEvidence;
  try {
    run = await github.actionsRun(
      head.definition.source.runId,
      head.definition.actionsRunPin,
      {
        demand: () => {
          if (!live()) throw new GithubActionsRunDemandGone();
        },
      },
    );
  } catch (error) {
    if (error instanceof GithubActionsRunDemandGone) return;
    throw error;
  }
  // Synchronous from here to every save of the group.
  github.assertCurrent();
  const at = now();
  for (const row of rows)
    if (issueStillWanted(row, at)) saveGithubActionsRunCheck(row, run, at);
}

/** A decided judgement of one workflow Watch: advanced, or its own error. */
type GithubWorkflowDecision = Exclude<GithubWorkflowStep, { kind: "more" }>;

/**
 * Commit one workflow Watch's decision from the group's proven prefix, by
 * its own cursor and filter: its own error fails it alone and keeps its
 * cursor; an advance moves the cursor, and a match is pending in the same
 * write as the cursor, the frozen evidence of every match it counts
 * (`actionsWorkflowOwed`) and its history. Only while the stored row is
 * still exactly the one the check began with ({@link reviewRequestUnchanged}),
 * synchronously after the read. A next state its kind would refuse as
 * damage (`savedActionsWorkflowState`) is never written: the check fails
 * with the fixed evidence reason instead.
 */
function saveGithubActionsWorkflowCheck(
  row: GithubActionsWorkflowWatchRecord,
  step: GithubWorkflowDecision,
  now: number,
): void {
  if (step.kind === "error") {
    failGithubCheck(row, new WatchGithubError(step.error), now, undefined);
    return;
  }
  if (
    watchExpired(row, now) ||
    targetState(row.sessionId) === "missing" ||
    !stillUsable(row) ||
    !reviewRequestUnchanged(row, now)
  )
    return;
  const observation = githubActionsWorkflowObservation(
    row.definition.source,
    row.definition.frequency,
    step,
  );
  const { checkError: _error, failures: _failures, ...progress } = row.progress;
  const next: GithubActionsWorkflowWatchRecord = {
    ...row,
    nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
    progress: { ...progress, cursor: observation.cursor, lastCheckedAtMs: now },
  };
  if (observation.match && observation.owed) {
    next.progress.lastMatch = {
      id: randomUUID(),
      matchedAtMs: now,
      ...observation.match,
    };
    next.progress.delivery = { state: "pending", atMs: now };
    next.progress.actionsWorkflowOwed = observation.owed;
  }
  if ("error" in savedActionsWorkflowState(next)) {
    failGithubCheck(
      row,
      new WatchGithubError("workflowEvidence"),
      now,
      undefined,
    );
    return;
  }
  if (
    watchStore.save(row, next) &&
    observation.match &&
    targetState(row.sessionId) === "open"
  )
    wakeSessionDelivery(row.sessionId);
}

/** No workflow Watch of the group still needs the next read. */
class GithubActionsWorkflowDemandGone extends Error {}

/**
 * Read and commit one workflow group's Watches, whatever filter, frequency
 * or session each has: one scan (`actionsWorkflow`) for all of them, bound
 * to the group's pins. Each proven prefix is judged for every Watch still
 * wanted ({@link issueStillWanted}) and not yet decided, by its own cursor
 * and filter: a Watch whose minimum sufficient prefix is proven, or whose
 * own error is, is decided there and never needs a deeper page. The next
 * page is asked, and each of its sends and retries leaves, only while some
 * still wanted Watch is undecided. A Watch decided on a prefix commits
 * right there, synchronously while that prefix's proof is current, before
 * any deeper page is asked: a deeper page's failure, the tick's deadline
 * included, never takes it back. A failed scan is then thrown to the
 * group's handler, which fails only the Watches it left undecided and
 * unchanged.
 */
async function checkGithubActionsWorkflowRows(
  github: WatchGithubCheck,
  rows: readonly GithubActionsWorkflowWatchRecord[],
  now: () => number,
): Promise<void> {
  const head = rows[0];
  if (!head) return;
  const decided = new Set<GithubActionsWorkflowWatchRecord>();
  const undecided = () => {
    const at = now();
    return rows.filter((row) => !decided.has(row) && issueStillWanted(row, at));
  };
  const judge = (scan: WatchGithubWorkflowScan): boolean => {
    const steps: Array<
      [GithubActionsWorkflowWatchRecord, GithubWorkflowDecision]
    > = [];
    for (const row of undecided()) {
      const step = advanceGithubWorkflowCursor(
        row.progress.cursor.actionsWorkflow,
        scan.prefix,
        row.definition.source.event,
      );
      if (step.kind !== "more") steps.push([row, step]);
    }
    if (steps.length > 0) {
      // Synchronous from here to every save this prefix decided.
      github.assertCurrent();
      const at = now();
      for (const [row, step] of steps) {
        decided.add(row);
        if (issueStillWanted(row, at))
          saveGithubActionsWorkflowCheck(row, step, at);
      }
    }
    return undecided().length > 0;
  };
  let failure: { error: unknown } | undefined;
  try {
    await github.actionsWorkflow(
      head.definition.source.workflowFile,
      head.definition.actionsWorkflowPin,
      {
        demand: () => {
          if (undecided().length === 0)
            throw new GithubActionsWorkflowDemandGone();
        },
        more: judge,
      },
    );
  } catch (error) {
    if (!(error instanceof GithubActionsWorkflowDemandGone))
      failure = { error };
  }
  if (failure) throw failure.error;
}

/**
 * An issue, issue comment, review request, Actions run or workflow Watch still
 * current, still usable and whose target session still exists: a Watch that survives the removal of its
 * session until the next tick removes it is no reason to send, retry, fail,
 * hold or save anything for it. An archived target still counts. Its stored
 * row is read again each time: damage written without a new revision, such
 * as a lost pin or progress that no longer parses, makes it no reason
 * either, as it would be at the next tick (`stillUsable`).
 */
function issueStillWanted(row: GithubSourceRecord, now: number): boolean {
  return (
    stillCurrent(row, now) &&
    stillUsable(row) &&
    reviewRequestUnchanged(row, now) &&
    targetState(row.sessionId) !== "missing"
  );
}

/**
 * A review request, Actions run or workflow Watch's stored row, read again, is still
 * exactly the one its check began with: the same kind, revision, session,
 * state, generation, definition (source, recipient or run, pins, account,
 * expiry and settings) and progress, unexpired by its own stored expiry. A
 * row replaced without a new revision is no reason to send, retry, fail,
 * hold or commit anything from the old snapshot: its next tick reads it as
 * it now is. Other kinds pass.
 */
function reviewRequestUnchanged(row: GithubSourceRecord, now: number): boolean {
  const kind = isGithubReviewRequestWatch(row)
    ? isGithubReviewRequestWatch
    : isGithubActionsRunWatch(row)
      ? isGithubActionsRunWatch
      : isGithubActionsWorkflowWatch(row)
        ? isGithubActionsWorkflowWatch
        : undefined;
  if (!kind) return true;
  const latest = watchStore.get(row.id);
  return (
    !!latest &&
    kind(latest) &&
    latest.revision === row.revision &&
    latest.sessionId === row.sessionId &&
    latest.state === row.state &&
    latest.generation === row.generation &&
    !watchExpired(latest, now) &&
    isDeepStrictEqual(latest.definition, row.definition) &&
    isDeepStrictEqual(latest.progress, row.progress)
  );
}

/** No resolution Watch of one thread still needs its read. */
class GithubThreadResolutionDemandGone extends Error {}

/**
 * No Watch of a group still needs its account proof or first pull request
 * read: an unsent stop that records nothing.
 */
class GithubGroupDemandGone extends Error {}

/**
 * Refusals about one review thread alone: they fail only that thread's
 * Watches. Anything else (the route, account, cancellation, a throttle or
 * an unsupported edge) is common to the group.
 */
const THREAD_OWN_ERRORS: ReadonlySet<string> = new Set([
  "invalid",
  "threadStateEvidence",
  "threadUnavailable",
]);

/**
 * Read and commit each selected review thread's state for a group's
 * still-current discussion resolution Watches, serially, one exact node read
 * per thread shared by every Watch of it, judged by the group's first pull
 * request read: on a merged or closed pull request the read is the final
 * check. A thread whose Watches all stopped needing it is skipped unsent. A
 * refusal about one thread fails only its Watches; a common one fails the
 * thread being read and leaves later threads untouched and due, unless it
 * is an unsent hold, which they keep as their next check. Cancellation, the
 * tick's deadline or the shared cooldown stop before any further send.
 */
async function checkGithubThreadResolutionRows(
  github: WatchGithubCheck,
  rows: readonly GithubThreadResolutionWatchRecord[],
  pull: GithubPullRequestLifecycle,
  now: () => number,
  guard: {
    /** The poller's own cancellation: nothing more is recorded. */
    cancelled: () => boolean;
    /** Cancellation, the tick's deadline or the shared cooldown. */
    stopped: () => boolean;
    fail: (rows: readonly GithubSourceRecord[], error: unknown) => void;
  },
): Promise<void> {
  const { cancelled, stopped, fail } = guard;
  // Each saved state was checked before grouping; the step checks it again.
  const threads = new Map<string, GithubThreadResolutionWatchRecord[]>();
  for (const row of rows) {
    const subscribers = threads.get(row.definition.threadId);
    if (subscribers) subscribers.push(row);
    else threads.set(row.definition.threadId, [row]);
  }
  const order = [...threads];
  for (const [index, [threadId, subscribers]] of order.entries()) {
    if (stopped()) return;
    let at = now();
    const live = subscribers.filter((row) => stillCurrent(row, at));
    if (!live.length) continue;
    let resolved: boolean;
    try {
      resolved = await github.reviewThreadResolved(pull, threadId, {
        demand: () => {
          if (!live.some((row) => stillCurrent(row, now())))
            throw new GithubThreadResolutionDemandGone();
        },
      });
    } catch (error) {
      if (error instanceof GithubThreadResolutionDemandGone) continue;
      if (error instanceof WatchGithubError && error.kind === "aborted") {
        // Sent and cut off by the deadline: only this thread's read is lost.
        if (!cancelled()) fail(live, error);
        return;
      }
      if (
        error instanceof WatchGithubError &&
        THREAD_OWN_ERRORS.has(error.kind)
      ) {
        fail(live, error);
        continue;
      }
      // Unsent holds bind every later thread too; a sent common failure
      // binds only this one, and the cooldown it may set stops the rest.
      fail(
        error instanceof GithubWatchHold
          ? order.slice(index).flatMap(([, later]) => later)
          : live,
        error,
      );
      return;
    }
    // Synchronous from here to every save of this thread's Watches.
    github.assertCurrent();
    at = now();
    for (const row of live)
      if (stillCurrent(row, at))
        saveGithubThreadResolutionCheck(row, pull.state, resolved, at);
  }
}

/** No new GitHub Watch read may leave before `until`; nothing was sent. */
export class GithubWatchHold extends Error {
  constructor(readonly until: number) {
    // The throttle's own fixed text: shown and recorded like any other.
    super(new WatchGithubError("throttled").message);
    this.name = "GithubWatchHold";
  }
}

/**
 * The one GitHub Watch cooldown, shared by polls and deliveries: set by a
 * throttled answer, never by a request that stayed unsent.
 */
let cooldownUntil = 0;

/**
 * Learn a throttle GitHub actually answered with: every automatic read waits
 * for its deadline, whatever became of the Watch that asked. Returns that
 * deadline, or `undefined` for any other error.
 */
export function noteGithubWatchThrottle(
  error: unknown,
  now: number,
): number | undefined {
  if (!(error instanceof WatchGithubError) || error.kind !== "throttled")
    return undefined;
  const until = error.retryAt ?? now + THROTTLE_FALLBACK_MS;
  cooldownUntil = Math.max(cooldownUntil, until);
  return until;
}

/**
 * The saved row a throttled read's Watch became after its request left (an
 * edit, a pause or a resume), while it still names the same pull request,
 * route and account and has neither ended nor expired; a workflow Watch
 * also with the same cursor and owed evidence. Only a deadline of it may
 * move: the throttle is evidence about GitHub, not about the row.
 */
function liveSuccessor(
  row: GithubSourceRecord,
  now: number,
): GithubSourceRecord | undefined {
  const latest = watchStore.get(row.id);
  if (
    !latest ||
    !isGithubSourceWatch(latest) ||
    watchEnded(latest) ||
    watchExpired(latest, now) ||
    // A damaged resolution or comment Watch keeps its saved state as stored.
    (isGithubThreadResolutionWatch(latest) &&
      "error" in savedThreadResolutionState(latest)) ||
    (isGithubPullRequestCommentWatch(latest) &&
      "error" in savedPullRequestCommentState(latest)) ||
    (isGithubIssueWatch(latest) &&
      ("error" in savedIssueState(latest) ||
        targetState(latest.sessionId) === "missing")) ||
    (isGithubIssueCommentWatch(latest) &&
      ("error" in savedIssueCommentState(latest) ||
        targetState(latest.sessionId) === "missing")) ||
    ((isGithubReviewRequestWatch(latest) ||
      isGithubActionsRunWatch(latest) ||
      isGithubActionsWorkflowWatch(latest)) &&
      targetState(latest.sessionId) === "missing") ||
    reviewRequestsDamaged(latest) ||
    actionsRunDamaged(latest) ||
    actionsWorkflowDamaged(latest) ||
    // An Actions run or workflow read answered for its session's Watch: one
    // moved to another session is no longer that read's Watch.
    ((isGithubActionsRunWatch(row) || isGithubActionsWorkflowWatch(row)) &&
      latest.sessionId !== row.sessionId) ||
    // A workflow read answered for one checkpoint and the owed facts frozen
    // beside it: a cursor or evidence saved since, even at the same
    // revision, is another read's.
    (isGithubActionsWorkflowWatch(row) &&
      (!isDeepStrictEqual(latest.progress.cursor, row.progress.cursor) ||
        !isDeepStrictEqual(
          "actionsWorkflowOwed" in latest.progress
            ? latest.progress.actionsWorkflowOwed
            : undefined,
          row.progress.actionsWorkflowOwed,
        )))
  )
    return undefined;
  const pin = ({ definition }: GithubSourceRecord) => [
    definition.source,
    definition.authority,
    "pullRequestNodeId" in definition
      ? definition.pullRequestNodeId
      : undefined,
    "issueNodeId" in definition ? definition.issueNodeId : undefined,
    "repositoryId" in definition ? definition.repositoryId : undefined,
    "threadId" in definition ? definition.threadId : undefined,
    "authorAccountId" in definition ? definition.authorAccountId : undefined,
    "repositoryNodeId" in definition ? definition.repositoryNodeId : undefined,
    "actionsRunPin" in definition ? definition.actionsRunPin : undefined,
    "actionsWorkflowPin" in definition
      ? definition.actionsWorkflowPin
      : undefined,
  ];
  return isDeepStrictEqual(pin(latest), pin(row)) ? latest : undefined;
}

/** A stale polled row's Watch keeps the throttle as its next check. */
function holdLatestCheck(
  row: GithubSourceRecord,
  until: number,
  now: number,
): void {
  const latest = liveSuccessor(row, now);
  if (latest && latest.nextCheckAtMs < until)
    watchStore.save(latest, { ...latest, nextCheckAtMs: until });
}

/**
 * A delivery that stopped being owed in flight (paused, edited, target
 * archived) keeps the throttle as the retry time of that same owed batch.
 * An Actions run or workflow batch is that batch only with the facts it was
 * read for: another outcome saved under the same ID is not the one this read
 * answered.
 */
export function holdLatestDelivery(
  row: GithubSourceRecord,
  batch: NonNullable<GithubSourceRecord["progress"]["lastMatch"]>,
  until: number,
  now: number,
): void {
  const latest = liveSuccessor(row, now);
  if (
    latest?.progress.lastMatch?.id === batch.id &&
    ((!isGithubActionsRunWatch(row) && !isGithubActionsWorkflowWatch(row)) ||
      isDeepStrictEqual(latest.progress.lastMatch, batch)) &&
    latest.progress.delivery?.state === "pending" &&
    (latest.progress.deliveryRetryAtMs ?? 0) < until
  )
    watchStore.save(latest, {
      ...latest,
      progress: { ...latest.progress, deliveryRetryAtMs: until },
    });
}

/** GraphQL points an automatic read leaves for everything else. */
const MIN_GRAPHQL_REMAINING = 500;

/**
 * The automatic-read guard every poll and delivery passes as
 * `beforeDispatch`: the shared cooldown, then the reserve of the budget the
 * request draws from until its window resets: the route's REST core one,
 * or its separate GraphQL one, so a low GraphQL budget holds only GraphQL
 * reads. An unknown budget holds nothing.
 */
export function githubWatchDispatchGuard(
  now: () => number,
): NonNullable<WatchGithubOptions["beforeDispatch"]> {
  return (budget, resource) => {
    const at = now();
    if (cooldownUntil > at) throw new GithubWatchHold(cooldownUntil);
    const reserve =
      resource === "graphql" ? MIN_GRAPHQL_REMAINING : MIN_RATE_LIMIT_REMAINING;
    if (budget && budget.remaining < reserve && budget.resetAt > at)
      throw new GithubWatchHold(budget.resetAt);
  };
}

/** Whether the shared cooldown forbids starting any automatic read now. */
function githubWatchCoolingDown(now: number): boolean {
  return cooldownUntil > now;
}

/** Test seam: forget a cooldown another test's clock left behind. */
export function resetGithubWatchCooldown(): void {
  cooldownUntil = 0;
}

/**
 * A discussion resolution, pull request comment, issue or issue comment
 * Watch whose saved state isn't exactly what its kind writes
 * (`savedThreadResolutionState`, `savedPullRequestCommentState`,
 * `savedIssueState`, `savedIssueCommentState`) is checked again only after the longest
 * backoff, and nothing else of it is written: no failure count,
 * check time or reason that could rewrite the damage into a state a check
 * or delivery would accept. Its summary shows the fixed reason instead.
 */
function deferDamagedCheck(
  row:
    | GithubThreadResolutionWatchRecord
    | GithubPullRequestCommentWatchRecord
    | GithubIssueWatchRecord
    | GithubIssueCommentWatchRecord
    | GithubSourceRecord,
  now: number,
): void {
  watchStore.save(row, { ...row, nextCheckAtMs: now + MAX_BACKOFF_MS });
}

/**
 * Whether a discussion resolution, pull request comment, issue or issue
 * comment Watch's stored state, read again after a read's await, is still
 * one its kind writes: a save from the checked snapshot would otherwise
 * overwrite damage that appeared meanwhile.
 */
function stillUsable(row: GithubSourceRecord): boolean {
  if (isGithubThreadResolutionWatch(row)) {
    const latest = watchStore.get(row.id);
    return (
      !!latest &&
      isGithubThreadResolutionWatch(latest) &&
      !("error" in savedThreadResolutionState(latest))
    );
  }
  if (isGithubPullRequestCommentWatch(row)) {
    const latest = watchStore.get(row.id);
    return (
      !!latest &&
      isGithubPullRequestCommentWatch(latest) &&
      !("error" in savedPullRequestCommentState(latest))
    );
  }
  if (isGithubIssueWatch(row)) {
    const latest = watchStore.get(row.id);
    return (
      !!latest &&
      isGithubIssueWatch(latest) &&
      !("error" in savedIssueState(latest))
    );
  }
  if (isGithubIssueCommentWatch(row)) {
    const latest = watchStore.get(row.id);
    return (
      !!latest &&
      isGithubIssueCommentWatch(latest) &&
      !("error" in savedIssueCommentState(latest))
    );
  }
  if (isGithubReviewRequestWatch(row)) {
    const latest = watchStore.get(row.id);
    return (
      !!latest &&
      isGithubReviewRequestWatch(latest) &&
      !("error" in savedReviewRequestState(latest))
    );
  }
  if (isGithubActionsRunWatch(row)) {
    const latest = watchStore.get(row.id);
    return (
      !!latest &&
      isGithubActionsRunWatch(latest) &&
      !("error" in savedActionsRunState(latest))
    );
  }
  if (isGithubActionsWorkflowWatch(row)) {
    const latest = watchStore.get(row.id);
    return (
      !!latest &&
      isGithubActionsWorkflowWatch(latest) &&
      !("error" in savedActionsWorkflowState(latest))
    );
  }
  return true;
}

/** Record a failed or held check without moving the cursor. */
function failGithubCheck(
  row: GithubSourceRecord,
  error: unknown,
  now: number,
  throttledUntil: number | undefined,
): void {
  if (
    watchExpired(row, now) ||
    !stillUsable(row) ||
    !reviewRequestUnchanged(row, now) ||
    ((isGithubIssueWatch(row) ||
      isGithubIssueCommentWatch(row) ||
      isGithubReviewRequestWatch(row) ||
      isGithubActionsRunWatch(row) ||
      isGithubActionsWorkflowWatch(row)) &&
      targetState(row.sessionId) === "missing")
  )
    return;
  if (error instanceof GithubWatchHold) {
    // Unsent: a deadline, not a failure of this Watch.
    watchStore.save(row, {
      ...row,
      nextCheckAtMs: Math.max(row.nextCheckAtMs, error.until),
    });
    return;
  }
  const failure =
    error instanceof WatchGithubError ? error : new WatchGithubError("failed");
  const failures = Math.min(7, (row.progress.failures ?? 0) + 1);
  const backoff = Math.min(
    GITHUB_WATCH_INTERVAL_MS * 2 ** (failures - 1),
    MAX_BACKOFF_MS,
  );
  watchStore.save(row, {
    ...row,
    nextCheckAtMs: Math.max(now + backoff, throttledUntil ?? 0),
    progress: {
      ...row.progress,
      failures,
      lastCheckedAtMs: now,
      checkError: failure.message,
    },
  });
}

/** A merged pull request is final: such a row ends without another read. */
function settledByMerge(row: GithubWatchRecord): boolean {
  if (!githubLifecycleMerged(row)) return false;
  watchStore.save(row, {
    ...row,
    state: "completed",
    progress: { ...row.progress, endedBy: "pullRequestMerged" },
  });
  return true;
}

/**
 * The group a due GitHub Watch is checked in: a pull request's lifecycle,
 * review, discussion, comment and followed-head CI Watches share one route, account, repository
 * (ignoring case), number and node ID; a pinned commit's CI Watches share the route,
 * account, repository and commit instead, and never read a pull request. An
 * issue's state and comment Watches share the route, account, repository,
 * number and issue node ID, never a pull request's group, whatever their
 * event, filter or start. A repository's review request Watches share the
 * route, account, repository and its node ID, whatever their recipient.
 * One run's Actions run Watches share the route, account, repository, run
 * ID and all three private pins, whatever their session. One workflow's
 * Watches share the route, account, repository, exact workflow file and all
 * four private pins, whatever their filter, frequency, session or cursor.
 * A JSON array: no
 * opaque ID can run into its neighbour.
 */
function githubGroupKey(row: GithubSourceRecord): string {
  const { source, authority } = row.definition;
  const lane = [
    authority.route,
    authority.accountId,
    source.repo.toLowerCase(),
  ];
  if (isGithubActionsRunWatch(row)) {
    const { nodeId, repositoryId, repositoryNodeId } =
      row.definition.actionsRunPin;
    return JSON.stringify([
      "actionsRun",
      ...lane,
      row.definition.source.runId,
      nodeId,
      repositoryId,
      repositoryNodeId,
    ]);
  }
  if (isGithubActionsWorkflowWatch(row)) {
    const { repositoryId, repositoryNodeId, workflowId, workflowNodeId } =
      row.definition.actionsWorkflowPin;
    return JSON.stringify([
      "actionsWorkflow",
      ...lane,
      row.definition.source.workflowFile,
      repositoryId,
      repositoryNodeId,
      workflowId,
      workflowNodeId,
    ]);
  }
  if (isGithubReviewRequestWatch(row))
    return JSON.stringify([
      "reviewRequests",
      ...lane,
      row.definition.repositoryNodeId,
    ]);
  if (isGithubIssueWatch(row) || isGithubIssueCommentWatch(row))
    return JSON.stringify([
      "issue",
      ...lane,
      row.definition.source.number,
      row.definition.issueNodeId,
    ]);
  const { pullRequestNodeId } = row.definition;
  return JSON.stringify(
    source.kind === "githubCi" && source.sha !== undefined
      ? ["commit", ...lane, source.sha]
      : ["pull", ...lane, row.definition.source.number, pullRequestNodeId],
  );
}

/**
 * Read and commit the CI of one group's still-current CI Watches, all at the
 * same commit: a followed pull request's head as `pull` proved it, else the
 * pinned commit. The check-runs and status pair is shared by the batch, so
 * the same commit costs one pair per tick, whoever asks. A possible match on
 * a followed pull request commits only after one more pull request read
 * confirms the same open pull request at the same head; a nonmatching
 * observation commits without it. An error is thrown to the group's handler,
 * except a repository mismatch, which fails only that Watch.
 */
async function checkGithubCiRows(
  github: WatchGithubCheck,
  rows: readonly GithubCiWatchRecord[],
  pull: GithubPullRequestLifecycle | undefined,
  now: () => number,
): Promise<void> {
  const live = rows.filter((row) => stillCurrent(row, now()));
  if (!live.length) return;
  if (pull && pull.state !== "open") {
    github.assertCurrent();
    const at = now();
    for (const row of live)
      if (stillCurrent(row, at)) endGithubByPullRequest(row, pull.state, at);
    return;
  }
  // An open pull request without a usable head can't be observed now.
  if (pull && pull.headSha === undefined)
    throw new WatchGithubError("evidence");
  const observed = new Map<GithubCiWatchRecord, GithubCiWatchCursor>();
  const refused: GithubCiWatchRecord[] = [];
  for (const row of live) {
    const sha = pull?.headSha ?? row.definition.source.sha!;
    try {
      // Each Watch checks its own repository pin against the shared answer.
      const evidence = await github.commitChecks(
        sha,
        row.definition.repositoryId,
      );
      observed.set(row, { sha: evidence.sha, outcome: evidence.outcome });
    } catch (error) {
      if (!(error instanceof WatchGithubError) || error.kind !== "repository")
        throw error;
      refused.push(row);
    }
  }
  // Synchronous from here to every save without a confirmation.
  github.assertCurrent();
  let at = now();
  for (const row of refused)
    if (stillCurrent(row, at))
      failGithubCheck(row, new WatchGithubError("repository"), at, undefined);
  const matching: GithubCiWatchRecord[] = [];
  // Nonmatching observations commit now, so a failed confirmation keeps them.
  const settled: GithubCiWatchRecord[] = [];
  for (const [row, seen] of observed) {
    if (!stillCurrent(row, at)) continue;
    const { source } = row.definition;
    if (pull && githubCiMatches(row.progress.cursor, seen, source.event))
      matching.push(row);
    else {
      const saved = saveGithubCiCheck(row, seen, at);
      if (saved) settled.push(saved);
    }
  }
  if (!matching.length || !pull) return;
  const { number } = matching[0]!.definition.source;
  const confirmed = await github.pullRequest(
    number!,
    matching[0]!.definition.pullRequestNodeId,
  );
  // Synchronous from here to every confirmed save.
  github.assertCurrent();
  at = now();
  // A proven close or merge ends the group's other CI Watches too, as each
  // was saved above: one changed since (edited, paused, removed) or expired
  // keeps its newer row and sees the pull request at its next check.
  if (confirmed.state !== "open")
    for (const row of settled)
      if (stillCurrent(row, at))
        endGithubByPullRequest(row, confirmed.state, at);
  for (const row of matching) {
    if (!stillCurrent(row, at)) continue;
    if (confirmed.state !== "open")
      endGithubByPullRequest(row, confirmed.state, at);
    else if (confirmed.headSha === undefined)
      failGithubCheck(row, new WatchGithubError("evidence"), at, undefined);
    else if (confirmed.headSha !== pull.headSha) deferGithubCiCheck(row, at);
    else saveGithubCiCheck(row, observed.get(row)!, at);
  }
}

/**
 * A group's discussion resolution Watches of at most six distinct review
 * threads, the oldest due first, with every due Watch of each: the rest of
 * them leave the group untouched and stay due for a later tick, so they
 * never cost an identity or pull request read alone. `due` is oldest first.
 */
function selectThreads(rows: GithubSourceRecord[]): GithubSourceRecord[] {
  const threads = new Set<string>();
  return rows.filter((row) => {
    if (!isGithubThreadResolutionWatch(row)) return true;
    const { threadId } = row.definition;
    if (threads.has(threadId)) return true;
    if (threads.size >= THREADS_PER_GROUP) return false;
    threads.add(threadId);
    return true;
  });
}

/**
 * The GitHub arm of one poll tick: up to six groups of due Watches, two at a
 * time ({@link githubGroupKey}), across sessions and events: one identity
 * proof per route, one pull request read per pull request group, one CI
 * pair per commit, one review list per pull request group with a due
 * review Watch, one review comment list per pull request group with a
 * due review discussion Watch, shared by every discussion followed there,
 * one node read per review thread with a due resolution Watch, at most
 * six threads per group, and one general comment list per pull request
 * group with a due comment Watch, shared by every author filter and session
 * and never counted against the thread cap. An issue group reads only its
 * one issue: one comment list for every comment Watch, whose first page
 * also serves every issue Watch, or one state read when only issue Watches
 * are still wanted ({@link checkGithubIssueRows}). A review request group
 * scans its one repository for every recipient and session, then reads the
 * team membership only while a team or both Watch still wants it
 * ({@link checkGithubReviewRequestRows}). A run group reads its one run once
 * for every session's Watch of it ({@link checkGithubActionsRunRows}). A
 * workflow group scans its one workflow's runs once for every filter,
 * frequency and session, no deeper than its Watches still need
 * ({@link checkGithubActionsWorkflowRows}).
 */
export async function checkGithubWatches(
  due: readonly GithubSourceRecord[],
  signal: AbortSignal,
  now: () => number,
): Promise<void> {
  const tickAt = now();
  if (signal.aborted || githubWatchCoolingDown(tickAt)) return;
  const groups = new Map<string, GithubSourceRecord[]>();
  for (const row of due) {
    if (
      watchExpired(row, tickAt) ||
      (isGithubWatch(row) && settledByMerge(row))
    )
      continue;
    // A review Watch restored without its exact source and pins, or a
    // review discussion Watch without them, its settings or a cursor a check
    // could have written, fails alone, before its key is read, so it takes
    // no group slot, and with nothing sent for it. So does a discussion
    // resolution or pull request comment Watch whose saved state is anything
    // but what its kind writes, without even a failure written into it.
    if (
      (isGithubReviewWatch(row) && !savedReviewDefinition(row.definition)) ||
      (isGithubThreadReplyWatch(row) && "error" in savedThreadReplyState(row))
    ) {
      failGithubCheck(row, new WatchGithubError("progress"), tickAt, undefined);
      continue;
    }
    if (
      isGithubThreadResolutionWatch(row) &&
      "error" in savedThreadResolutionState(row)
    ) {
      deferDamagedCheck(row, tickAt);
      continue;
    }
    if (
      isGithubPullRequestCommentWatch(row) &&
      "error" in savedPullRequestCommentState(row)
    ) {
      deferDamagedCheck(row, tickAt);
      continue;
    }
    if (isGithubIssueWatch(row) && "error" in savedIssueState(row)) {
      deferDamagedCheck(row, tickAt);
      continue;
    }
    if (
      isGithubIssueCommentWatch(row) &&
      "error" in savedIssueCommentState(row)
    ) {
      deferDamagedCheck(row, tickAt);
      continue;
    }
    // Review request, Actions run or workflow evidence that isn't exactly
    // what that kind writes, on a Watch of that kind or any other, is never
    // read for or grouped.
    if (
      reviewRequestsDamaged(row) ||
      actionsRunDamaged(row) ||
      actionsWorkflowDamaged(row)
    ) {
      deferDamagedCheck(row, tickAt);
      continue;
    }
    const key = githubGroupKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else if (groups.size < GROUPS_PER_TICK) groups.set(key, [row]);
  }
  if (!groups.size) return;
  for (const [key, rows] of groups) groups.set(key, selectThreads(rows));
  const deadline = AbortSignal.timeout(TICK_MS);
  const bounded = AbortSignal.any([signal, deadline]);
  const batch = watchGithubBatch({
    signal: bounded,
    beforeDispatch: githubWatchDispatchGuard(now),
  });
  const pending = groups.values();
  const workers = await Promise.allSettled(
    Array.from({ length: CONCURRENCY }, async () => {
      for (const rows of pending) {
        // Unstarted groups stay due, oldest first, for the next tick.
        if (bounded.aborted || githubWatchCoolingDown(now())) return;
        const head = rows[0]!;
        // An issue or review request group's Watches need their target
        // session too.
        const requestGroup =
          isGithubReviewRequestWatch(head) ||
          isGithubActionsRunWatch(head) ||
          isGithubActionsWorkflowWatch(head);
        const issueGroup =
          isGithubIssueWatch(head) ||
          isGithubIssueCommentWatch(head) ||
          requestGroup;
        const live = issueGroup ? issueStillWanted : stillCurrent;
        const wanted = () => rows.some((row) => live(row, now()));
        if (!wanted()) continue;
        // Checked at every send of the group's proof and first pull request
        // read too, after a gateway queue wait and before each busy retry.
        // The proof is shared: it still leaves while another group waiting
        // for it needs it.
        const demand = () => {
          if (!wanted()) throw new GithubGroupDemandGone();
        };
        const { source, authority } = head.definition;
        const [owner, repo] = source.repo.split("/") as [string, string];
        const issues = rows.filter(isGithubIssueWatch);
        const issueComments = rows.filter(isGithubIssueCommentWatch);
        const lifecycle = rows.filter(isGithubWatch);
        const ci = rows.filter(isGithubCiWatch);
        const reviews = rows.filter(isGithubReviewWatch);
        const threads = rows.filter(isGithubThreadReplyWatch);
        const resolutions = rows.filter(isGithubThreadResolutionWatch);
        const comments = rows.filter(isGithubPullRequestCommentWatch);
        const fail = (
          failed: readonly GithubSourceRecord[],
          error: unknown,
        ): void => {
          const at = now();
          // Learned even when no Watch of the group is still current.
          const throttledUntil = noteGithubWatchThrottle(error, at);
          for (const row of failed)
            if (live(row, at)) failGithubCheck(row, error, at, throttledUntil);
            else if (throttledUntil !== undefined)
              holdLatestCheck(row, throttledUntil, at);
        };
        try {
          const github = await batch.connect({ owner, repo }, authority, {
            demand,
          });
          if (!wanted()) continue;
          // A workflow group scans its one workflow's runs.
          if (source.kind === "githubActionsWorkflow") {
            await checkGithubActionsWorkflowRows(
              github,
              rows.filter(isGithubActionsWorkflowWatch),
              now,
            );
            continue;
          }
          // A run group reads its one run, never a pull request or issue.
          if (source.kind === "githubActionsRun") {
            await checkGithubActionsRunRows(
              github,
              rows.filter(isGithubActionsRunWatch),
              now,
            );
            continue;
          }
          // A review request group scans its repository, never one pull
          // request or issue.
          if (source.kind === "githubReviewRequest") {
            await checkGithubReviewRequestRows(
              github,
              rows.filter(isGithubReviewRequestWatch),
              now,
              {
                cancelled: () => signal.aborted,
                stopped: () => bounded.aborted || githubWatchCoolingDown(now()),
                fail,
              },
            );
            continue;
          }
          // An issue group reads its one issue, never a pull request.
          if (issueGroup) {
            await checkGithubIssueRows(github, issues, issueComments, now, {
              cancelled: () => signal.aborted,
              stopped: () => bounded.aborted || githubWatchCoolingDown(now()),
              fail,
            });
            continue;
          }
          if (source.number === undefined) {
            await checkGithubCiRows(github, ci, undefined, now);
            continue;
          }
          const pull = await github.pullRequest(
            source.number,
            head.definition.pullRequestNodeId,
            { demand },
          );
          // Synchronous from here to every pull request Watch save of the
          // group: lifecycle, head change and conflict alike use this one
          // snapshot, never the CI confirmation below.
          github.assertCurrent();
          const at = now();
          for (const row of lifecycle)
            if (stillCurrent(row, at)) saveGithubCheck(row, pull, at);
          // The CI, review and comment reads after it fail only their own
          // Watches.
          const reads: Array<
            [readonly GithubSourceRecord[], () => Promise<void>]
          > = [
            [ci, () => checkGithubCiRows(github, ci, pull, now)],
            [reviews, () => checkGithubReviewRows(github, reviews, pull, now)],
            [
              threads,
              () => checkGithubThreadReplyRows(github, threads, pull, now),
            ],
            [
              resolutions,
              () =>
                checkGithubThreadResolutionRows(
                  github,
                  resolutions,
                  pull,
                  now,
                  {
                    cancelled: () => signal.aborted,
                    stopped: () =>
                      bounded.aborted || githubWatchCoolingDown(now()),
                    fail,
                  },
                ),
            ],
            [
              comments,
              () =>
                checkGithubPullRequestCommentRows(github, comments, pull, now),
            ],
          ];
          for (const [served, read] of reads) {
            try {
              await read();
            } catch (error) {
              if (signal.aborted) return;
              fail(served, error);
            }
          }
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof GithubGroupDemandGone) continue;
          fail(rows, error);
        }
      }
    }),
  );
  if (workers.some((worker) => worker.status === "rejected"))
    throw new Error("At least one GitHub Watch polling worker failed.");
}

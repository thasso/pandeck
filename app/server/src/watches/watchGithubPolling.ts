/**
 * GitHub pull request, CI, review and review discussion Watches
 * (`docs/watches.md`): the lifecycle state rules, the commit of one proven
 * observation (the head change and conflict rules are
 * `watchGithubChanges.ts`, the review rules `watchGithubReviews.ts`, the
 * reply rules `watchGithubThreadReplies.ts`), the shared dispatch budget and the poll arm. A check reads only through `watchGithub.ts`, which
 * proves the Watch's own route and account first.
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
  isGithubCiWatch,
  githubLifecycleMerged,
  isGithubReviewWatch,
  isGithubSourceWatch,
  isGithubThreadReplyWatch,
  isGithubWatch,
  watchExpired,
  watchStore,
  type GithubCiWatchCursor,
  type GithubCiWatchRecord,
  type GithubReviewWatchRecord,
  type GithubThreadReplyWatchRecord,
  type GithubWatchCursor,
  type GithubWatchRecord,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import type { GithubPullRequestLifecycle } from "../githubPullRequestLifecycle.ts";
import { MIN_RATE_LIMIT_REMAINING } from "../tools/pullRequestCheckWatch.ts";
import { stillCurrent, targetState } from "./watchCheckCommit.ts";
import {
  WatchGithubError,
  watchGithubBatch,
  type WatchGithubOptions,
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
import {
  githubThreadReplyStep,
  savedThreadReplyState,
} from "./watchGithubThreadReplies.ts";

/** Any kind of GitHub Watch: lifecycle, CI, review or review discussion. */
type GithubSourceRecord =
  | GithubWatchRecord
  | GithubCiWatchRecord
  | GithubReviewWatchRecord
  | GithubThreadReplyWatchRecord;
type WatchGithubCheck = Awaited<
  ReturnType<ReturnType<typeof watchGithubBatch>["connect"]>
>;

export const GITHUB_WATCH_INTERVAL_MS = 5 * 60_000;
const GROUPS_PER_TICK = 6;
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

/** No new GitHub Watch read may leave before `until`; nothing was sent. */
export class GithubWatchHold extends Error {
  constructor(readonly until: number) {
    super("GitHub rate limited the check. It will retry later.");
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
 * route and account and has neither ended nor expired. Only a deadline of
 * it may move: the throttle is evidence about GitHub, not about the row.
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
    watchExpired(latest, now)
  )
    return undefined;
  const pin = ({ definition }: GithubSourceRecord) => [
    definition.source,
    definition.authority,
    definition.pullRequestNodeId,
    "repositoryId" in definition ? definition.repositoryId : undefined,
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
 */
export function holdLatestDelivery(
  row: GithubSourceRecord,
  batchId: string,
  until: number,
  now: number,
): void {
  const latest = liveSuccessor(row, now);
  if (
    latest?.progress.lastMatch?.id === batchId &&
    latest.progress.delivery?.state === "pending" &&
    (latest.progress.deliveryRetryAtMs ?? 0) < until
  )
    watchStore.save(latest, {
      ...latest,
      progress: { ...latest.progress, deliveryRetryAtMs: until },
    });
}

/**
 * The automatic-read guard every poll and delivery passes as
 * `beforeDispatch`: the shared cooldown, then the route's REST core reserve
 * until its window resets.
 */
export function githubWatchDispatchGuard(
  now: () => number,
): NonNullable<WatchGithubOptions["beforeDispatch"]> {
  return (budget) => {
    const at = now();
    if (cooldownUntil > at) throw new GithubWatchHold(cooldownUntil);
    if (
      budget &&
      budget.remaining < MIN_RATE_LIMIT_REMAINING &&
      budget.resetAt > at
    )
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

/** Record a failed or held check without moving the cursor. */
function failGithubCheck(
  row: GithubSourceRecord,
  error: unknown,
  now: number,
  throttledUntil: number | undefined,
): void {
  if (watchExpired(row, now)) return;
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
 * review and followed-head CI Watches share one route, account, repository
 * (ignoring case), number and node ID; a pinned commit's CI Watches share the route,
 * account, repository and commit instead, and never read a pull request.
 */
function githubGroupKey(row: GithubSourceRecord): string {
  const { source, authority, pullRequestNodeId } = row.definition;
  const lane = [
    authority.route,
    authority.accountId,
    source.repo.toLowerCase(),
  ];
  return JSON.stringify(
    source.kind === "githubCi" && source.sha !== undefined
      ? ["commit", ...lane, source.sha]
      : ["pull", ...lane, source.number, pullRequestNodeId],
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
 * The GitHub arm of one poll tick: up to six groups of due Watches, two at a
 * time ({@link githubGroupKey}), across sessions and events: one identity
 * proof per route, one pull request read per pull request group, one CI
 * pair per commit, one review list per pull request group with a due
 * review Watch and one review comment list per pull request group with a
 * due review discussion Watch, shared by every discussion followed there.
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
    // review discussion Watch without them, its settings or a cursor a
    // check could have written, fails alone, before its key is read, so it
    // takes no group slot, and with nothing sent for it.
    if (
      (isGithubReviewWatch(row) && !savedReviewDefinition(row.definition)) ||
      (isGithubThreadReplyWatch(row) && "error" in savedThreadReplyState(row))
    ) {
      failGithubCheck(row, new WatchGithubError("progress"), tickAt, undefined);
      continue;
    }
    const key = githubGroupKey(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else if (groups.size < GROUPS_PER_TICK) groups.set(key, [row]);
  }
  if (!groups.size) return;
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
        const wanted = () => rows.some((row) => stillCurrent(row, now()));
        if (!wanted()) continue;
        const { source, authority, pullRequestNodeId } = head.definition;
        const [owner, repo] = source.repo.split("/") as [string, string];
        const lifecycle = rows.filter(isGithubWatch);
        const ci = rows.filter(isGithubCiWatch);
        const reviews = rows.filter(isGithubReviewWatch);
        const threads = rows.filter(isGithubThreadReplyWatch);
        const fail = (
          failed: readonly GithubSourceRecord[],
          error: unknown,
        ): void => {
          const at = now();
          // Learned even when no Watch of the group is still current.
          const throttledUntil = noteGithubWatchThrottle(error, at);
          for (const row of failed)
            if (stillCurrent(row, at))
              failGithubCheck(row, error, at, throttledUntil);
            else if (throttledUntil !== undefined)
              holdLatestCheck(row, throttledUntil, at);
        };
        try {
          const github = await batch.connect({ owner, repo }, authority);
          if (!wanted()) continue;
          if (source.number === undefined) {
            await checkGithubCiRows(github, ci, undefined, now);
            continue;
          }
          const pull = await github.pullRequest(
            source.number,
            pullRequestNodeId,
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
          fail(rows, error);
        }
      }
    }),
  );
  if (workers.some((worker) => worker.status === "rejected"))
    throw new Error("At least one GitHub Watch polling worker failed.");
}

/**
 * GitHub pull request lifecycle Watches (`docs/watches.md`): the state rules,
 * the commit of one proven observation, the shared dispatch budget and the
 * poll arm. A check reads only through `watchGithub.ts`, which proves the
 * Watch's own route and account first.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  watchEnded,
  type GithubPullRequestWatchEvent,
} from "@assistant/shared/watches";
import {
  isGithubWatch,
  watchExpired,
  watchStore,
  type GithubWatchCursor,
  type GithubWatchRecord,
} from "../db/watchStore.ts";
import { wakeSessionDelivery } from "../deliveryWake.ts";
import { MIN_RATE_LIMIT_REMAINING } from "../tools/pullRequestCheckWatch.ts";
import { stillCurrent, targetState } from "./watchCheckCommit.ts";
import {
  WatchGithubError,
  watchGithubBatch,
  type WatchGithubOptions,
} from "./watchGithub.ts";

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
  event: GithubPullRequestWatchEvent,
): boolean {
  if (from === to || from === "merged") return false;
  if (to === "merged") return event === "merged";
  if (to === "closed") return event === "closed";
  return event === "reopened";
}

/**
 * Commit one proven snapshot: its state is the new cursor whether or not it
 * matched, with the match pending in the same revision. A merge that is not
 * the Watch's event ends it here; a matching one ends it once its delivery
 * settles (`watchDelivery.ts`).
 */
function saveGithubCheck(
  row: GithubWatchRecord,
  observed: PrState,
  now: number,
): void {
  if (watchExpired(row, now) || targetState(row.sessionId) === "missing")
    return;
  const { source } = row.definition;
  const matched = githubWatchMatches(
    row.progress.cursor.prState,
    observed,
    source.event,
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
        event: source.event,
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
  row: GithubWatchRecord,
  now: number,
): GithubWatchRecord | undefined {
  const latest = watchStore.get(row.id);
  if (
    !latest ||
    !isGithubWatch(latest) ||
    watchEnded(latest) ||
    watchExpired(latest, now)
  )
    return undefined;
  const pin = ({ definition }: GithubWatchRecord) => [
    definition.source,
    definition.authority,
    definition.pullRequestNodeId,
  ];
  return isDeepStrictEqual(pin(latest), pin(row)) ? latest : undefined;
}

/** A stale polled row's Watch keeps the throttle as its next check. */
function holdLatestCheck(
  row: GithubWatchRecord,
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
  row: GithubWatchRecord,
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
  row: GithubWatchRecord,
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
  if (row.progress.cursor.prState !== "merged") return false;
  watchStore.save(row, {
    ...row,
    state: "completed",
    progress: { ...row.progress, endedBy: "pullRequestMerged" },
  });
  return true;
}

/**
 * The GitHub arm of one poll tick: up to six groups of due Watches, two at a
 * time. A group is every due Watch on the same route, account, repository
 * (ignoring case), number and pull request node ID, across sessions and
 * events: one identity proof per route and one pull request read per group.
 */
export async function checkGithubWatches(
  due: readonly GithubWatchRecord[],
  signal: AbortSignal,
  now: () => number,
): Promise<void> {
  const tickAt = now();
  if (signal.aborted || githubWatchCoolingDown(tickAt)) return;
  const groups = new Map<string, GithubWatchRecord[]>();
  for (const row of due) {
    if (watchExpired(row, tickAt) || settledByMerge(row)) continue;
    const { source, authority, pullRequestNodeId } = row.definition;
    const key = JSON.stringify([
      authority.route,
      authority.accountId,
      source.repo.toLowerCase(),
      source.number,
      pullRequestNodeId,
    ]);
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
        try {
          const github = await batch.connect({ owner, repo }, authority);
          if (!wanted()) continue;
          const pull = await github.pullRequest(
            source.number,
            pullRequestNodeId,
          );
          // Synchronous from here to every save of the group.
          github.assertCurrent();
          const at = now();
          for (const row of rows)
            if (stillCurrent(row, at)) saveGithubCheck(row, pull.state, at);
        } catch (error) {
          if (signal.aborted) return;
          const at = now();
          // Learned even when no Watch of the group is still current.
          const throttledUntil = noteGithubWatchThrottle(error, at);
          for (const row of rows)
            if (stillCurrent(row, at))
              failGithubCheck(row, error, at, throttledUntil);
            else if (throttledUntil !== undefined)
              holdLatestCheck(row, throttledUntil, at);
        }
      }
    }),
  );
  if (workers.some((worker) => worker.status === "rejected"))
    throw new Error("At least one GitHub Watch polling worker failed.");
}

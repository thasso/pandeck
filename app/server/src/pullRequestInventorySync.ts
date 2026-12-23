/**
 * Provider-backed Pull Requests inventory refresh.
 *
 * This is the only periodic caller of `buildPullRequestInventory`. It merges a
 * completed build into a versioned cache file; `GET /api/pull-requests` serves
 * that local snapshot without touching a provider. Refreshes coalesce so
 * startup, the timer, and a mutation hint cannot fan out duplicate reads.
 */
import type {
  PullRequestInventoryResponse,
  PullRequestUnfollowResponse,
} from "@assistant/shared";
import { BACKGROUND_PR_SYNC_ENABLED } from "./config.ts";
import { errorText } from "./errors.ts";
import {
  forgetAllOpenPullAnnotations,
  forgetOpenPullAnnotations,
} from "./gitHosting.ts";
import { GITHUB_WEB_BASE } from "./githubClient.ts";
import { normalizeForgejoBaseUrl } from "./forgejoClient.ts";
import { forgetForgejoViewerReviews } from "./forgejoViewerReview.ts";
import {
  buildPullRequestInventory,
  followViewer,
  invalidateAllPullRequestInventoryReads,
  invalidatePullRequestInventoryReads,
  type PullRequestInventoryBuild,
} from "./pullRequestInventory.ts";
import {
  selectedWithoutFollow,
  unfollowPullRequest,
  type PullRequestFollowIdentity,
} from "./pullRequestFollows.ts";
import {
  pullRequestInventoryResponse,
  readPullRequestInventorySnapshot,
  writePullRequestInventorySnapshot,
  type PullRequestInventorySnapshot,
} from "./pullRequestInventorySnapshot.ts";
import { pullRequestIdentity } from "./pullRequestIdentity.ts";
import { invalidateProjectPullRequests } from "./worktrees/worktreeHosting.ts";
import { listWorktreeRows } from "./worktrees/worktrees.ts";

/**
 * Five minutes: GitHub's REST budget (5,000/hour) is shared with every agent
 * tool, and a one-minute loop over a normal set of worktrees spent most of it.
 * Actions that change a pull request refresh immediately anyway.
 */
const REFRESH_INTERVAL_MS = 5 * 60_000;
const BUILD_TIMEOUT_MS = 90_000;
/** Invalidations this close together (a batch of removals) share one build. */
const REQUEST_COALESCE_MS = 2_000;
const FAILURE_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000];

export interface PullRequestInventorySyncOperations {
  /**
   * `current()` turns false once the build is obsolete (a mutation bumped the
   * epoch) or abandoned (it missed its deadline): it must then write nothing
   * durable (`buildPullRequestInventory`).
   */
  build(current: () => boolean): Promise<PullRequestInventoryBuild>;
  read(): PullRequestInventorySnapshot | null;
  write(snapshot: PullRequestInventorySnapshot): void;
  now(): number;
  /** Test override; production builds have one bounded deadline. */
  timeoutMs?: number;
}

const defaultOperations: PullRequestInventorySyncOperations = {
  async build(current) {
    return buildPullRequestInventory(await listWorktreeRows(), { current });
  },
  read: readPullRequestInventorySnapshot,
  write: writePullRequestInventorySnapshot,
  now: Date.now,
};

let operations = defaultOperations;
let inFlight: Promise<PullRequestInventoryResponse> | undefined;
let explicitRefresh: Promise<PullRequestInventoryResponse> | undefined;
let lastRefreshFailed = false;
/** Why the last refresh failed, for the client while it stays failed. */
let lastFailureReasons: string[] = [];
/** What the last completed build's lists could not read. */
let lastLimitations: string[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let started = false;
let consecutiveFailures = 0;
/** A provider mutation invalidates every build that started before it. */
let epoch = 0;
let requestTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * The last build started, settled or not. A build that missed its deadline is
 * abandoned, not stopped: it keeps running, and starting the next one beside
 * it doubled the provider and git load it was already too slow for.
 */
let runningBuild: Promise<void> | undefined;

function inventoryAnswer(
  snapshot: PullRequestInventorySnapshot | null,
  refreshing: boolean,
): PullRequestInventoryResponse {
  const sync = {
    automatic: BACKGROUND_PR_SYNC_ENABLED || started,
    refreshing,
    failed: lastRefreshFailed,
    ...(lastRefreshFailed && lastFailureReasons.length
      ? { failureReasons: lastFailureReasons }
      : {}),
    ...(lastLimitations.length ? { limitations: lastLimitations } : {}),
  };
  return snapshot
    ? { ...pullRequestInventoryResponse(snapshot), sync }
    : { status: "cold", items: [], fetchedAt: null, sync };
}

/** A local read, even when the cache is cold or a build failed. */
export function readPullRequestInventory(): PullRequestInventoryResponse {
  return inventoryAnswer(operations.read(), inFlight !== undefined);
}

/** Refresh now, sharing one provider-backed build with concurrent callers. */
export function refreshPullRequestInventorySnapshot(): Promise<PullRequestInventoryResponse> {
  if (inFlight) return inFlight;

  const refresh = refreshUntilCurrent()
    .then(
      (response) => {
        // Per-project failures already retain that project's previous rows. A
        // completed build must keep healthy projects on the normal cadence;
        // only rejection of the whole build drives the global backoff.
        consecutiveFailures = 0;
        return response;
      },
      (err) => {
        consecutiveFailures += 1;
        lastRefreshFailed = true;
        lastFailureReasons =
          err instanceof InventoryRefreshFailure ? err.reasons : [];
        throw err;
      },
    )
    .finally(() => {
      if (inFlight === refresh) inFlight = undefined;
    });
  inFlight = refresh;
  return refresh;
}

async function refreshUntilCurrent(): Promise<PullRequestInventoryResponse> {
  const timeoutMs = operations.timeoutMs ?? BUILD_TIMEOUT_MS;
  for (;;) {
    if (runningBuild) await settledOrAfter(runningBuild, timeoutMs);
    // Taken after the wait: a mutation during it is already visible to the
    // build that starts now, which must not be discarded for it.
    const startedAtEpoch = epoch;
    let abandoned = false;
    const pending = operations.build(
      () => !abandoned && startedAtEpoch === epoch,
    );
    const tracked = pending.then(
      () => undefined,
      () => undefined,
    );
    runningBuild = tracked;
    void tracked.then(() => {
      if (runningBuild === tracked) runningBuild = undefined;
    });
    const build = await withDeadline(pending, timeoutMs).catch((err) => {
      // Still running, but no longer ours: its late follow writes would land
      // over what the next build and the user did meanwhile.
      abandoned = true;
      throw err;
    });
    // A merge/checkout invalidated the world this build describes. Do not let
    // its late answer put an open PR or old local join back into the snapshot.
    if (startedAtEpoch !== epoch) continue;

    const snapshot = mergePullRequestInventoryBuild(
      operations.read(),
      build,
      operations.now(),
    );
    operations.write(snapshot);
    // Only a build whose snapshot landed speaks for what is served.
    lastLimitations = build.limitations;
    lastRefreshFailed = build.failedProjectIds.length > 0;
    lastFailureReasons = build.failureReasons;
    return inventoryAnswer(snapshot, false);
  }
}

/**
 * A whole refresh failed for causes the user can be told: `reasons` are
 * fixed sentences (`gitHostingFailureReason.ts`), never provider text.
 */
class InventoryRefreshFailure extends Error {
  constructor(
    message: string,
    readonly reasons: string[],
  ) {
    super(message);
    this.name = "InventoryRefreshFailure";
  }
}

/** Wait for `promise` to settle, but never longer than `ms`. */
async function settledOrAfter(
  promise: Promise<void>,
  ms: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new InventoryRefreshFailure(
            `Pull request inventory refresh timed out after ${timeoutMs} ms.`,
            ["The providers took too long to answer."],
          ),
        ),
      timeoutMs,
    );
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Keep a failed project's old rows and timestamp, except for terminal evidence
 * tied to worktrees whose provider reported an unrecognized lifecycle. A
 * successful build is authoritative, including an empty list. Projects no
 * longer represented by registered worktrees are swept.
 */
export function mergePullRequestInventoryBuild(
  previous: PullRequestInventorySnapshot | null,
  build: PullRequestInventoryBuild,
  builtAt: number,
): PullRequestInventorySnapshot {
  const failed = new Set(build.failedProjectIds);
  const unknown = new Set(build.unknownStateWorktreeIds);
  const projects: PullRequestInventorySnapshot["projects"] = {};
  for (const projectId of build.projectIds) {
    if (failed.has(projectId)) {
      const retained = previous?.projects[projectId];
      if (retained)
        projects[projectId] =
          unknown.size === 0
            ? retained
            : {
                fetchedAt: retained.fetchedAt,
                items: retained.items.filter(
                  (item) =>
                    item.state === "open" ||
                    item.worktreeId === undefined ||
                    !unknown.has(item.worktreeId),
                ),
              };
      continue;
    }
    projects[projectId] = {
      fetchedAt: builtAt,
      items: build.items.filter((item) => item.projectId === projectId),
    };
  }

  // A cold cache where every project failed knows nothing. Keep it cold rather
  // than turning an outage into a confident empty inventory.
  if (
    build.projectIds.length > 0 &&
    Object.keys(projects).length === 0 &&
    failed.size === build.projectIds.length
  )
    throw new InventoryRefreshFailure(
      "No pull request provider answered the inventory refresh.",
      build.failureReasons,
    );

  return { version: 1, builtAt, projects };
}

/**
 * The user asked for the providers' answer now ("Refresh" in the Pull Requests
 * view). Every provider cache the build would otherwise reuse — the project
 * lists, GitHub's open-list annotations, the per-pull-request reads — is
 * dropped first, and an in-flight build is made obsolete because it may already
 * have consumed them; then this joins the one coalesced refresh. It runs
 * whatever `BACKGROUND_PR_SYNC_ENABLED` says: that flag decides who owns the
 * TIMER, and one explicit request cannot multiply provider traffic.
 */
export function refreshPullRequestInventoryNow(): Promise<PullRequestInventoryResponse> {
  if (explicitRefresh) return explicitRefresh;
  invalidateProjectPullRequests();
  forgetAllOpenPullAnnotations();
  invalidateAllPullRequestInventoryReads();
  obsoletePullRequestInventoryBuild();
  explicitRefresh = refreshPullRequestInventorySnapshot().finally(() => {
    explicitRefresh = undefined;
  });
  return explicitRefresh;
}

/**
 * Request a refresh without declaring an older in-flight build stale. Requests
 * are coalesced: a burst (every removal of a batch cleanup invalidates) costs
 * one build shortly after it ends, not one per request.
 */
export function requestPullRequestInventoryRefresh(): void {
  if (!BACKGROUND_PR_SYNC_ENABLED || requestTimer) return;
  requestTimer = setTimeout(() => {
    requestTimer = undefined;
    void loggedRefresh();
  }, REQUEST_COALESCE_MS);
  requestTimer.unref?.();
}

/** Mark any in-flight build obsolete without starting provider work itself. */
export function obsoletePullRequestInventoryBuild(): void {
  epoch += 1;
}

/** Invalidate an in-flight build and immediately schedule its replacement. */
export function invalidatePullRequestInventorySnapshot(): void {
  obsoletePullRequestInventoryBuild();
  requestPullRequestInventoryRefresh();
}

/**
 * A checkout was removed. Forget what the snapshot joined to it NOW, with no
 * provider read: a merged or closed pull request was listed only for that
 * checkout and leaves the list, and an open one loses its local join. Then
 * rebuild as usual — the epoch bump keeps a build that started before the
 * removal from writing the checkout back.
 */
export function forgetWorktreeInPullRequestInventory(worktreeId: string): void {
  const snapshot = operations.read();
  if (snapshot) {
    let changed = false;
    const projects = Object.fromEntries(
      Object.entries(snapshot.projects).map(([projectId, project]) => {
        const items = project.items.flatMap((item) => {
          if (item.worktreeId !== worktreeId) return [item];
          changed = true;
          if (item.state !== "open") return [];
          const { worktreeId: _removed, ...rest } = item;
          return [rest];
        });
        return [projectId, { ...project, items }];
      }),
    );
    if (changed) operations.write({ ...snapshot, projects });
  }
  invalidatePullRequestInventorySnapshot();
}

/**
 * A review checkout now stands on this pull request's head. Join it in the
 * snapshot NOW, with no provider read, so the client's next local GET shows the
 * checkout without waiting for the rebuild. The checkout endpoint used to hold
 * its answer for up to two seconds so that rebuild could land first. Then
 * rebuild as usual: the epoch bump discards a build that started before the
 * checkout existed, so that build cannot write the old join back.
 */
export function joinWorktreeInPullRequestInventory(
  target: {
    projectId: string;
    provider: string;
    repositoryKey: string;
    number: number;
  },
  worktreeId: string,
  taskIds: readonly string[],
): void {
  const snapshot = operations.read();
  const project = snapshot?.projects[target.projectId];
  if (snapshot && project) {
    let changed = false;
    const items = project.items.map((item) => {
      if (
        item.provider !== target.provider ||
        item.repositoryKey !== target.repositoryKey ||
        item.number !== target.number
      )
        return item;
      const joinedTaskIds = [...new Set([...item.taskIds, ...taskIds])];
      if (
        item.worktreeId === worktreeId &&
        joinedTaskIds.length === item.taskIds.length
      )
        return item;
      changed = true;
      return { ...item, worktreeId, taskIds: joinedTaskIds };
    });
    if (changed)
      operations.write({
        ...snapshot,
        projects: {
          ...snapshot.projects,
          [target.projectId]: { ...project, items },
        },
      });
  }
  invalidatePullRequestInventorySnapshot();
}

/**
 * The user stopped following one pull request. Drop YOUR follow record — the
 * one of the account that is "you" now; another account's is not yours to end
 * — then take it out of the snapshot NOW, with no provider read: an item only
 * the follow kept (absent from the list, or listed for nobody but you as a
 * reviewer) leaves, any other one just loses its follow marker. The epoch bump
 * keeps a build that started before the unfollow from writing it back.
 */
export function unfollowPullRequestInInventory(
  identity: PullRequestFollowIdentity,
): PullRequestUnfollowResponse {
  const unfollowed = unfollowPullRequest(
    identity,
    followViewer(identity.provider, identity.repositoryKey),
  );
  const snapshot = unfollowed ? operations.read() : null;
  if (snapshot) {
    let changed = false;
    const projects = Object.fromEntries(
      Object.entries(snapshot.projects).map(([projectId, project]) => {
        const items = project.items.flatMap((item) => {
          if (
            item.projectId !== identity.projectId ||
            item.provider !== identity.provider ||
            item.repositoryKey !== identity.repositoryKey ||
            item.number !== identity.number ||
            !item.followed
          )
            return [item];
          changed = true;
          if (
            item.state === "open" &&
            (item.followed.unlisted || !selectedWithoutFollow(item))
          )
            return [];
          const { followed: _followed, stale: _stale, ...rest } = item;
          return [rest];
        });
        return [projectId, { ...project, items }];
      }),
    );
    if (changed) operations.write({ ...snapshot, projects });
  }
  invalidatePullRequestInventorySnapshot();
  return { unfollowed };
}

/**
 * A GitHub pull-request write from the generic PR tools. Inventory invalidation
 * stays here while provider annotations are also evicted by port mutators.
 * Forget what the open list, its annotations and the per-pull-request reads hold
 * for that repository and
 * rebuild now, rather than showing the old state for a whole sync period.
 */
export function invalidateGithubPullRequestWrite(
  owner: string,
  repo: string,
  number: number | undefined,
): void {
  forgetOpenPullAnnotations({ host: "github.com", owner, repo });
  invalidateProjectPullRequests();
  const identity =
    number === undefined
      ? undefined
      : pullRequestIdentity(
          "github",
          `${GITHUB_WEB_BASE}/${owner}/${repo}`,
          number,
        );
  if (identity) invalidatePullRequestInventoryReads(identity.key);
  invalidatePullRequestInventorySnapshot();
}

/**
 * The GitHub settings changed, and with them possibly the identity the lists
 * were read as: the project lists (authorship, review requests, your reviews)
 * are dropped and the inventory rebuilt, and a build already running under the
 * old identity may not land.
 */
export function rereadPullRequestsForGithubIdentity(): void {
  invalidateProjectPullRequests();
  invalidatePullRequestInventorySnapshot();
}

/** Forget cached Forgejo PR state after an approval-gated provider write. */
export function invalidateForgejoPullRequestWrite(
  baseUrl: string,
  owner: string,
  repo: string,
  number: number | undefined,
): void {
  const webBase = normalizeForgejoBaseUrl(baseUrl);
  forgetOpenPullAnnotations({ host: new URL(webBase).host, owner, repo });
  forgetForgejoViewerReviews(owner, repo);
  invalidateProjectPullRequests();
  const identity =
    number === undefined
      ? undefined
      : pullRequestIdentity("forgejo", `${webBase}/${owner}/${repo}`, number);
  if (identity) invalidatePullRequestInventoryReads(identity.key);
  invalidatePullRequestInventorySnapshot();
}

function loggedRefresh(): Promise<void> {
  return refreshPullRequestInventorySnapshot()
    .then(() => undefined)
    .catch((err) =>
      console.warn(
        "[pull-requests] background inventory refresh failed:",
        errorText(err),
      ),
    );
}

/**
 * Start the configured refresh loop and seed a cold cache at boot.
 *
 * The delay starts after a build COMPLETES rather than at its start. The
 * per-pull-request read caches stand for the same period, so a fixed interval
 * measured start-to-start could arrive just before their expiry and refresh
 * only every other tick.
 */
export function startPullRequestInventorySync(
  options: { force?: boolean } = {},
): void {
  if ((!BACKGROUND_PR_SYNC_ENABLED && !options.force) || started) return;
  started = true;
  void loggedRefresh().finally(scheduleNext);
}

function scheduleNext(): void {
  if (!started) return;
  const delay =
    consecutiveFailures === 0
      ? REFRESH_INTERVAL_MS
      : FAILURE_BACKOFF_MS[
          Math.min(consecutiveFailures - 1, FAILURE_BACKOFF_MS.length - 1)
        ]!;
  timer = setTimeout(() => {
    timer = undefined;
    void loggedRefresh().finally(scheduleNext);
  }, delay);
  timer.unref?.();
}

export function stopPullRequestInventorySync(): void {
  started = false;
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (requestTimer) clearTimeout(requestTimer);
  requestTimer = undefined;
}

/** Test seam. Set only while no refresh is in flight. */
export function setPullRequestInventorySyncOperationsForTests(
  next: PullRequestInventorySyncOperations | null,
): void {
  if (inFlight)
    throw new Error(
      "Cannot replace pull request inventory operations during a refresh.",
    );
  operations = next ?? defaultOperations;
}

/** Test seam. Call only after an awaited refresh has settled. */
export function resetPullRequestInventorySyncForTests(): void {
  stopPullRequestInventorySync();
  inFlight = undefined;
  explicitRefresh = undefined;
  lastRefreshFailed = false;
  lastFailureReasons = [];
  lastLimitations = [];
  runningBuild = undefined;
  epoch = 0;
  consecutiveFailures = 0;
  operations = defaultOperations;
}

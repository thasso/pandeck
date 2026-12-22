/**
 * Worktree-facing bridge to the git hosting seam (`../gitHosting.ts`): PR/CI
 * status for the worktree's branch + HEAD, and user-initiated PR creation.
 * Served by worktreeHttp.ts as GET `hosting` / POST `create-pr`.
 *
 * Status is TTL-cached per worktree — the strip polls while visible and
 * multiple clients may look at the same worktree; the hosting API doesn't
 * need to be hit for each of them. `worktreeHostingStatuses` serves the
 * Worktrees inbox over that same cache.
 *
 * A failed PULL-REQUEST lookup propagates out of here rather than degrading to
 * an empty payload: an empty payload is indistinguishable from "no PR, no CI",
 * so swallowing that outage would render it as a list of clean-looking
 * branches. The bulk path omits such a row; the single-worktree endpoint
 * answers 500 and its one caller already degrades.
 *
 * A provider with a batched read (GitHub: one GraphQL query per repository)
 * answers every row of a repository together, all or nothing; the per-row path
 * below is for providers without one.
 *
 * The other reads are ISOLATED from it. CI belongs to the local HEAD and the
 * review to the pull request, and an ANSWERED pull request must not disappear
 * because one of them is down — the Pull Requests inventory reads this
 * projection to find the merged pull request a checkout is still waiting on, so
 * losing the row over an unrelated CI outage would hide work that exists. Their
 * absence already means unknown in this payload, which is the honest answer. No
 * failure is ever cached, partial or total: the next caller may get a real one.
 */
import type {
  ProjectPullRequests,
  WorktreeCreatePrRequest,
  WorktreeCreatePrResponse,
  WorktreeHostingStatusResponse,
} from "@assistant/shared";
import { checkoutGitOn } from "../gitExec.ts";
import type { WorktreeRow } from "../db/worktreeStore.ts";
import {
  PullRequestStateUnknownError,
  ciBesideReviewGates,
  hostingProviderForRepo,
  repositoryCapabilitiesFor,
  type BranchStatus,
  type GitHostingProvider,
} from "../gitHosting.ts";
import { resolvePushTarget } from "../pushWorkflow.ts";
import { errorText } from "../errors.ts";
import { pullRequestProviderFailureReason } from "../gitHostingFailureReason.ts";
import { checkoutSideOf } from "./knowledgeCheckout.ts";
import { isMainWorktreeId } from "./worktreeResolve.ts";

const CACHE_MS = 15_000;

/** At most this many provider conversations at once, so a wide list of
 * worktrees does not open one connection per row against the same host. */
const BULK_CONCURRENCY = 4;

/**
 * `readAt` is when the provider was ASKED — the time the payload's facts are
 * as of, which a cached answer keeps (`pullRequestFollows.ts` orders reads by
 * it, so a cached "merged" cannot retire a follow observed open since).
 */
const cache = new Map<
  string,
  { at: number; readAt: number; payload: WorktreeHostingStatusResponse }
>();

/** One answered row, with when its provider was asked. */
interface StatusRead {
  payload: WorktreeHostingStatusResponse;
  readAt: number;
}

type StatusAnswer =
  | PromiseFulfilledResult<StatusRead>
  | (PromiseRejectedResult & { unknownState: boolean });

export function invalidateWorktreeHosting(worktreeId: string): void {
  cache.delete(worktreeId);
}

async function hostingProviderForWorktree(row: WorktreeRow) {
  const side = checkoutSideOf(row);
  if (isMainWorktreeId(row.id)) return hostingProviderForRepo(side, row.path);
  // A spawned branch's upstream is its publication repository. This must match
  // checked managed PR creation; falling back to origin preserves the ordinary
  // pre-publication status path when no unambiguous target exists yet.
  const remote = await checkoutGitOn(side)
    .resolveRepoRoot(row.path)
    .then((repoRoot) => resolvePushTarget(side, repoRoot, row.branch))
    .then((target) => target.remote)
    .catch(() => undefined);
  return hostingProviderForRepo(side, row.path, remote);
}

interface ResolvedRow {
  row: WorktreeRow;
  provider: GitHostingProvider | null;
  /** The local HEAD, or "" when it could not be read. */
  head: string;
}

async function resolveRow(row: WorktreeRow): Promise<ResolvedRow> {
  const provider = await hostingProviderForWorktree(row);
  if (!provider) return { row, provider, head: "" };
  const headRes = await checkoutGitOn(checkoutSideOf(row)).gitOptional(
    ["rev-parse", "--verify", "HEAD"],
    row.path,
  );
  return {
    row,
    provider,
    head: headRes.code === 0 ? headRes.stdout.trim() : "",
  };
}

export async function worktreeHostingStatus(
  row: WorktreeRow,
): Promise<WorktreeHostingStatusResponse> {
  const cached = cache.get(row.id);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.payload;
  const [answer] = await readStatuses([await resolveRow(row)]);
  if (answer!.status === "rejected") throw answer!.reason;
  return answer!.value.payload;
}

/**
 * Answer (and cache) resolved rows, in input order. Rows of one repository
 * whose provider has a batched read share ONE provider request — all answered
 * or all rejected — and every other row takes the per-row reads.
 */
async function readStatuses(rows: ResolvedRow[]): Promise<StatusAnswer[]> {
  const results: StatusAnswer[] = new Array(rows.length);
  const batches = new Map<
    string,
    { provider: GitHostingProvider; indexes: number[] }
  >();
  const jobs: Array<() => Promise<void>> = [];
  rows.forEach((resolved, index) => {
    const { provider } = resolved;
    if (provider?.branchStatuses) {
      const key = `${provider.kind} ${provider.repoWebUrl}`;
      const batch = batches.get(key) ?? { provider, indexes: [] };
      batch.indexes.push(index);
      batches.set(key, batch);
      return;
    }
    jobs.push(async () => {
      results[index] = await settleStatus(perRowStatus(resolved), "per-row");
    });
  });
  for (const { provider, indexes } of batches.values())
    jobs.push(async () => {
      const members = indexes.map((index) => rows[index]!);
      const askedAt = Date.now();
      try {
        const answers = await provider.branchStatuses!(
          members.map(({ row, head }) => ({
            // The main checkout IS the base branch; a PR for it is meaningless.
            branch: isMainWorktreeId(row.id) ? null : row.branch,
            headSha: head || null,
          })),
        );
        await Promise.all(
          indexes.map(async (index, position) => {
            results[index] = await settleStatus(
              batchedStatus(members[position]!, answers[position]!, askedAt),
              "batch",
            );
          }),
        );
      } catch (reason) {
        const unknownBranches = new Set(
          reason instanceof PullRequestStateUnknownError ? reason.branches : [],
        );
        for (const index of indexes) {
          const { row } = rows[index]!;
          results[index] = {
            status: "rejected",
            reason,
            unknownState:
              !isMainWorktreeId(row.id) && unknownBranches.has(row.branch),
          };
        }
      }
    });
  const workers = Array.from(
    { length: Math.min(BULK_CONCURRENCY, jobs.length) },
    async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) await job();
    },
  );
  await Promise.all(workers);
  return results;
}

function settleStatus(
  promise: Promise<StatusRead>,
  source: "per-row" | "batch",
): Promise<StatusAnswer> {
  return promise.then(
    (value) => ({ status: "fulfilled", value }),
    (reason: unknown) => ({
      status: "rejected",
      reason,
      unknownState:
        source === "per-row" && reason instanceof PullRequestStateUnknownError,
    }),
  );
}

/**
 * Capabilities decide which merge methods the page may OFFER, so they are read
 * whenever there is an open pull request to merge. Their own cache coalesces
 * this across worktrees of the same repository, and an unknown answer travels
 * as unknown: the picker then offers nothing.
 */
async function hostingPayload(
  row: WorktreeRow,
  provider: GitHostingProvider,
  { pr, ci: rawCi, review }: BranchStatus,
): Promise<WorktreeHostingStatusResponse> {
  const ci = ciBesideReviewGates(rawCi, review);
  const capabilities =
    pr && pr.state === "open"
      ? await repositoryCapabilitiesFor(provider)
      : undefined;
  return {
    worktreeId: row.id,
    provider: provider.kind,
    repoWebUrl: provider.repoWebUrl,
    ...(pr ? { pr } : {}),
    ...(ci ? { ci } : {}),
    ...(review ? { review } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}

/** A batched answer came in whole, so its payload is never degraded. */
async function batchedStatus(
  { row, provider }: ResolvedRow,
  answer: BranchStatus,
  readAt: number,
): Promise<StatusRead> {
  const payload = await hostingPayload(row, provider!, answer);
  cache.set(row.id, { at: Date.now(), readAt, payload });
  return { payload, readAt };
}

async function perRowStatus({
  row,
  provider,
  head,
}: ResolvedRow): Promise<StatusRead> {
  const readAt = Date.now();
  let payload: WorktreeHostingStatusResponse = { worktreeId: row.id };
  // Set by any read that failed WITHOUT taking the payload down with it; such a
  // payload is answered but not cached, so the failure is retried next time.
  let degraded = false;
  if (provider) {
    const [prRead, ciRead] = await Promise.allSettled([
      // The main checkout IS the base branch; a PR for it is meaningless.
      isMainWorktreeId(row.id)
        ? Promise.resolve(null)
        : provider.findPullRequestForBranch(row.branch),
      head ? provider.ciStatus(head) : Promise.resolve(null),
    ]);
    // The pull-request lookup is the one read this payload cannot be honest
    // without: it propagates.
    if (prRead.status === "rejected") throw prRead.reason;
    const pr = prRead.value;
    if (ciRead.status === "rejected") degraded = true;
    const ci = ciRead.status === "fulfilled" ? ciRead.value : null;
    // The review is a SECOND round trip and only an OPEN pr has one, so it is
    // asked for after the PR is known rather than speculatively for every row.
    // A merged/closed PR is reported as-is: `merged` is what ends a branch.
    const review =
      pr && pr.state === "open"
        ? await provider.pullRequestReview(pr.number).catch(() => {
            degraded = true;
            return null;
          })
        : null;
    payload = await hostingPayload(row, provider, { pr, ci, review });
  }
  if (!degraded) cache.set(row.id, { at: Date.now(), readAt, payload });
  return { payload, readAt };
}

/**
 * Open pull requests per project, keyed off each project's MAIN checkout —
 * a PR belongs to the repository, not to whichever worktree happens to exist,
 * and the whole point of this list is the PRs you have NO worktree for.
 *
 * Cached with a longer TTL than per-worktree status: a PR list changes on human
 * time, and this is a browse surface rather than a state indicator. A project
 * whose provider could not be listed is omitted, same rule as above.
 */
const PR_CACHE_MS = 60_000;
const prCache = new Map<
  string,
  {
    at: number;
    /** When the provider was asked: what the list's facts are as of. */
    readAt: number;
    payload: ProjectPullRequests | null;
    /** Why the read failed (`gitHostingFailureReason.ts`); absent = it did not. */
    failure?: { reason: string; cause: string };
    /** What the list could not read (`openListLimitation`). */
    limitation?: string;
  }
>();

/**
 * Failure causes already logged, kept for as long as some project still fails
 * with them: each distinct cause reaches the log once, not every refresh.
 */
let loggedListFailures = new Set<string>();

/** The log's copy of a cause: one line, bounded. */
function logCause(err: unknown): string {
  return errorText(err).replace(/\s+/g, " ").slice(0, 500);
}

/**
 * Bumped by every {@link invalidateProjectPullRequests}. A list read that
 * STARTED before an invalidation describes the repository from before the
 * change, so it still answers its caller but must not be written into the
 * cache — otherwise the refetch an action makes right after merging would
 * repopulate the very entry it dropped. It is one counter for all projects
 * because the cost of a missed WRITE is one extra read, while the cost of a
 * stale one is a merged pull request offered for merging again.
 */
let prCacheGeneration = 0;

/**
 * Forget one project's open pull requests (or every project's), because
 * something just changed one of them.
 *
 * The list stands for 60 s, which suits the background inventory cadence and
 * not the refresh that follows an action on a pull request IN it: a merge that
 * landed must not come back as open. `pullRequestInventory.ts` has the matching
 * per-pull-request invalidator; both are needed, since the inventory folds the
 * two reads.
 */
export function invalidateProjectPullRequests(projectId?: string): void {
  prCacheGeneration += 1;
  if (projectId === undefined) prCache.clear();
  else prCache.delete(projectId);
}

export interface ProjectPullRequestRead {
  lists: ProjectPullRequests[];
  /** Projects whose provider read failed; their persisted inventory stays put. */
  failedProjectIds: string[];
  /** Why each failed project's read failed, for the user; never provider text. */
  failureReasons: Record<string, string>;
  /** What a listed project's list could not read (`openListLimitation`). */
  limitations: Record<string, string>;
  /**
   * When each listed project's provider was asked — the time its facts are as
   * of, which a cached list keeps (`pullRequestFollows.ts` orders reads by it).
   */
  readAt: Record<string, number>;
}

export async function projectPullRequestsWithFailures(
  mains: WorktreeRow[],
): Promise<ProjectPullRequestRead> {
  const out: ProjectPullRequests[] = [];
  const failedProjectIds = new Set<string>();
  const failureReasons: Record<string, string> = {};
  const limitations: Record<string, string> = {};
  const causes = new Map<string, string[]>();
  const readAt: Record<string, number> = {};
  const settle = (
    projectId: string,
    failure: { reason: string; cause: string } | undefined,
    limitation: string | undefined,
  ): void => {
    if (limitation) limitations[projectId] = limitation;
    if (!failure) return;
    failedProjectIds.add(projectId);
    failureReasons[projectId] = failure.reason;
    causes.set(failure.cause, [
      ...(causes.get(failure.cause) ?? []),
      projectId,
    ]);
  };
  const queue = mains.filter((row) => isMainWorktreeId(row.id));
  const workers = Array.from(
    { length: Math.min(BULK_CONCURRENCY, queue.length) },
    async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        const cached = prCache.get(row.projectId);
        if (cached && Date.now() - cached.at < PR_CACHE_MS) {
          if (cached.payload) {
            out.push(cached.payload);
            readAt[row.projectId] = cached.readAt;
          }
          settle(row.projectId, cached.failure, cached.limitation);
          continue;
        }
        const generation = prCacheGeneration;
        const askedAt = Date.now();
        let payload: ProjectPullRequests | null = null;
        let failure: { reason: string; cause: string } | undefined;
        let limitation: string | undefined;
        try {
          const provider = await hostingProviderForRepo(
            checkoutSideOf(row),
            row.path,
          );
          const pulls = provider ? await provider.listOpenPullRequests() : null;
          if (provider && pulls) {
            payload = {
              projectId: row.projectId,
              provider: provider.kind,
              repoWebUrl: provider.repoWebUrl,
              pullRequests: pulls,
            };
            limitation = provider.openListLimitation?.();
          }
        } catch (err) {
          payload = null;
          failure = {
            reason: pullRequestProviderFailureReason(err),
            cause: logCause(err),
          };
        }
        if (generation === prCacheGeneration)
          prCache.set(row.projectId, {
            at: Date.now(),
            readAt: askedAt,
            payload,
            ...(failure ? { failure } : {}),
            ...(limitation ? { limitation } : {}),
          });
        if (payload) {
          out.push(payload);
          readAt[row.projectId] = askedAt;
        }
        settle(row.projectId, failure, limitation);
      }
    },
  );
  await Promise.all(workers);
  for (const [cause, projectIds] of causes)
    if (!loggedListFailures.has(cause))
      console.warn(
        `[pull-requests] could not list pull requests for ${projectIds.sort().join(", ")}:`,
        cause,
      );
  loggedListFailures = new Set(causes.keys());
  return {
    lists: out,
    failedProjectIds: [...failedProjectIds],
    failureReasons,
    limitations,
    readAt,
  };
}

/**
 * Hosting state for MANY worktrees, for the Worktrees inbox — which needs every
 * row's PR/CI to order the list, and cannot make one request per card.
 *
 * A row is OMITTED rather than returned empty when the read that throws is the
 * one the payload cannot be honest without — provider resolution or the
 * pull-request lookup: the inbox reads a missing entry as unknown and an empty
 * one as "no PR, no CI", so inventing the second from a failure would quietly
 * turn an outage into a list of clean-looking branches. A failed CI or review
 * read keeps the row, per the isolation described above. Per-row TTL caching is
 * shared with the single-worktree path, so an open detail page and this list do
 * not double up.
 */
export interface WorktreeHostingStatusRead {
  statuses: WorktreeHostingStatusResponse[];
  /** Worktrees whose provider identity or pull-request lookup failed. */
  failedWorktreeIds: string[];
  /** Why each failed worktree's read failed, for the user; never provider text. */
  failureReasons: Record<string, string>;
  /** Failed rows for which the provider returned an unrecognized lifecycle. */
  unknownStateWorktreeIds: string[];
  /** When each answered worktree's provider was asked, by worktree id. */
  readAt: Record<string, number>;
}

export async function worktreeHostingStatuses(
  rows: WorktreeRow[],
): Promise<WorktreeHostingStatusResponse[]> {
  return (await worktreeHostingStatusesWithFailures(rows)).statuses;
}

export async function worktreeHostingStatusesWithFailures(
  rows: WorktreeRow[],
): Promise<WorktreeHostingStatusRead> {
  const out: WorktreeHostingStatusResponse[] = [];
  const readAt: Record<string, number> = {};
  const failedWorktreeIds = new Set<string>();
  const failureReasons: Record<string, string> = {};
  const unknownStateWorktreeIds = new Set<string>();
  const misses: WorktreeRow[] = [];
  for (const row of rows) {
    const cached = cache.get(row.id);
    if (cached && Date.now() - cached.at < CACHE_MS) {
      out.push(cached.payload);
      readAt[row.id] = cached.readAt;
    } else misses.push(row);
  }
  const resolved: ResolvedRow[] = [];
  const queue = [...misses];
  const workers = Array.from(
    { length: Math.min(BULK_CONCURRENCY, queue.length) },
    async () => {
      for (let row = queue.shift(); row; row = queue.shift()) {
        try {
          resolved.push(await resolveRow(row));
        } catch (err) {
          failedWorktreeIds.add(row.id);
          failureReasons[row.id] = pullRequestProviderFailureReason(err);
        }
      }
    },
  );
  await Promise.all(workers);
  const answers = await readStatuses(resolved);
  answers.forEach((answer, index) => {
    if (answer.status === "fulfilled") {
      out.push(answer.value.payload);
      readAt[answer.value.payload.worktreeId] = answer.value.readAt;
    } else {
      // Omit the row. Preserve why it failed so inventory can distinguish
      // an outage from an explicit answer with an unrecognized lifecycle.
      const { id } = resolved[index]!.row;
      failedWorktreeIds.add(id);
      failureReasons[id] = pullRequestProviderFailureReason(answer.reason);
      if (answer.unknownState) unknownStateWorktreeIds.add(id);
    }
  });
  return {
    statuses: out,
    failedWorktreeIds: [...failedWorktreeIds],
    failureReasons,
    unknownStateWorktreeIds: [...unknownStateWorktreeIds],
    readAt,
  };
}

export async function createWorktreePullRequest(
  row: WorktreeRow,
  input: WorktreeCreatePrRequest,
): Promise<WorktreeCreatePrResponse> {
  if (isMainWorktreeId(row.id))
    throw new Error(
      "The main checkout has no branch to open a pull request for.",
    );
  const title = input.title?.trim();
  if (!title) throw new Error("Pull request title cannot be empty.");
  const provider = await hostingProviderForRepo(checkoutSideOf(row), row.path);
  if (!provider)
    throw new Error(
      "No git hosting provider is configured for this repository.",
    );
  const bodyValue = input.body?.trim() || undefined;
  const pr = await provider.createPullRequest({
    title,
    ...(bodyValue !== undefined ? { body: bodyValue } : {}),
    head: row.branch,
    base: row.baseBranch,
  });
  invalidateWorktreeHosting(row.id);
  invalidateProjectPullRequests(row.projectId);
  void import("../pullRequestInventorySync.ts")
    .then((sync) => sync.invalidatePullRequestInventorySnapshot())
    .catch(() => undefined);
  return { worktreeId: row.id, pr };
}

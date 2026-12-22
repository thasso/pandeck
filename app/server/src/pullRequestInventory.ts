/**
 * The Pull Requests view's inventory: every pull request that still wants
 * something from the user, in ONE projection. Served as GET `/api/pull-requests`
 * by `pullRequestHttp.ts`.
 *
 * Two sources, because the two halves of the view ask different questions:
 *
 * - WAITING ON YOU comes from each project's open pull-request list
 *   (`worktrees/worktreeHosting.ts`'s `projectPullRequests`, 60 s cache): the
 *   ones you opened plus the ones your review was requested on. A draft of
 *   yours is still yours, so drafts are listed and flagged, never hidden.
 * - NEEDS CLEANUP comes from the per-worktree hosting projection
 *   (`worktreeHostingStatuses`, 15 s cache), which already reads a branch's
 *   latest pull request in WHATEVER state. A merged or closed pull request
 *   whose head branch still has a local worktree is Needs cleanup — that
 *   checkout is the thing left to deal with, and this is what keeps the pull
 *   request visible until it is gone.
 *
 * Both are caches the worktree surfaces already fill, so an open worktree page
 * and this list coalesce onto the same provider conversations instead of
 * doubling them. `pullRequestInventorySync.ts` builds this projection in the
 * background and persists it; the HTTP view reads that local snapshot only.
 * Mergeability, the exact head and that head's CI live in neither cache, so they
 * are read per LISTED pull request through the coalescing per-read caches below.
 *
 * Everything here is keyed by REPOSITORY and number (`pullRequestIdentity.ts`),
 * never by number alone: a project's worktree may publish to a different
 * repository than its main checkout lists, and two repositories both having #7
 * is the normal case, so a number-keyed join hands one repository's sessions,
 * Tasks, authorship or review state to another's pull request.
 *
 * Absence means UNKNOWN throughout. A project whose provider could not be
 * reached contributes nothing rather than an empty slice, a failed CI/review
 * read leaves its field absent instead of inventing a clean answer, and one
 * project's failure never drops another's items.
 */
import type {
  GitHostingProviderKind,
  HostedPullRequest,
  PullRequestDetail,
  PullRequestInventoryItem,
  ProjectPullRequests,
  WorktreeCiStatus,
  WorktreeHostingStatusResponse,
  WorktreePullRequestReview,
} from "@assistant/shared";
import type { WorktreeRow } from "./db/worktreeStore.ts";
import {
  sessionIdsForWorktree,
  taskIdsForWorktree,
} from "./db/worktreeStore.ts";
import {
  ciBesideReviewGates,
  hostingProviderForRepo,
  MAX_VIEWER_REPLY_READS,
  repositoryCapabilitiesFor,
  type GitHostingProvider,
  type ProviderCiStatus,
  type ViewerRepliesRequest,
} from "./gitHosting.ts";
import {
  pullRequestCardLinksByPullRequest,
  type PullRequestCardLinks,
} from "./pullRequestCards.ts";
import {
  invalidateFollowRechecks,
  recheckFollows,
  type FollowRecheckRequest,
} from "./pullRequestFollowRecheck.ts";
import { currentGithubViewerLogin } from "./githubSettings.ts";
import { currentForgejoViewerLogin } from "./forgejoSettings.ts";
import { viewerReviewReadAs } from "./forgejoViewerReview.ts";
import {
  boundToViewer,
  followAppliesTo,
  followIdentityOf,
  followKey,
  followLookup,
  followMarker,
  followsPullRequest,
  type FollowViewer,
  lastKnownFields,
  listPullRequestFollows,
  observePullRequestFollows,
  readIsCurrentFor,
  retirePullRequestFollows,
  selectedWithoutFollow,
  viewerFor,
  type PullRequestFollowObservation,
  type PullRequestFollowRecord,
  type PullRequestFollowRetirement,
} from "./pullRequestFollows.ts";
import { pullRequestIdentity } from "./pullRequestIdentity.ts";
import { forgetRepliesSeen } from "./pullRequestRepliesSeen.ts";
import type { ReadViewerReplies } from "./githubViewerReplies.ts";
import { checkoutSideOf } from "./worktrees/knowledgeCheckout.ts";
import {
  isMainWorktreeId,
  mainWorktreeId,
} from "./worktrees/worktreeResolve.ts";
import {
  projectPullRequestsWithFailures,
  worktreeHostingStatusesWithFailures,
} from "./worktrees/worktreeHosting.ts";

/** At most this many provider conversations at once, as in the hosting bulk path. */
const CONCURRENCY = 4;

/**
 * How long one of the per-pull-request reads below stands. Deliberately the
 * background sync period: these reads annotate the project list, and refreshing
 * them faster would only ask the provider again about a pull request that list
 * still describes from the previous sync.
 */
const READ_CACHE_MS = 5 * 60_000;

/* ------------------------------ per-read caches ---------------------------- */

/**
 * One provider read, TTL-cached and COALESCED per pull request.
 *
 * Each read has its own store, which is what makes the failure rule work:
 * nothing but an ANSWER is ever cached, so a CI outage does not pin an absent
 * CI onto a pull request whose detail answered, and the next poll retries
 * exactly the read that failed. Concurrent callers — several browsers polling,
 * or the same build asking twice — join the in-flight promise instead of
 * issuing a second request.
 */
interface ReadStore<T> {
  values: Map<string, { at: number; value: T }>;
  inFlight: Map<string, Promise<T>>;
  /**
   * Bumped by every invalidation. A read that STARTED before one describes the
   * world from before the mutation that invalidated it, so it may still answer
   * its own caller but must never be written into the cache — otherwise an
   * action's own refetch repopulates exactly the stale answer it just dropped.
   */
  generation: number;
}

function readStore<T>(): ReadStore<T> {
  return { values: new Map(), inFlight: new Map(), generation: 0 };
}

/**
 * Above this many cached answers, expired ones are swept on the next miss. The
 * CI store is keyed by HEAD SHA, so an entry for a head nobody will ask about
 * again would otherwise sit there for the life of the process.
 */
const READ_CACHE_SWEEP_AT = 256;

async function cachedRead<T>(
  store: ReadStore<T>,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const cached = store.values.get(key);
  if (cached && Date.now() - cached.at < READ_CACHE_MS) return cached.value;
  const inFlight = store.inFlight.get(key);
  if (inFlight) return inFlight;
  if (store.values.size > READ_CACHE_SWEEP_AT) {
    const now = Date.now();
    for (const [stale, entry] of store.values)
      if (now - entry.at >= READ_CACHE_MS) store.values.delete(stale);
  }
  const generation = store.generation;
  const promise = Promise.resolve()
    .then(read)
    .then((value) => {
      if (store.generation === generation)
        store.values.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => {
      // Only retract OUR entry: a later call may already own the slot.
      if (store.inFlight.get(key) === promise) store.inFlight.delete(key);
    });
  store.inFlight.set(key, promise);
  return promise;
}

const detailReads = readStore<PullRequestDetail>();
const ciReads = readStore<ProviderCiStatus | null>();
const reviewReads = readStore<WorktreePullRequestReview>();
/**
 * Replies to you, keyed `<key>@<login>@<reviewedAt>`: a review of yours moves
 * the cursor and so reads again. Batched across pull requests, so it is filled
 * by `readViewerReplies` below rather than through `cachedRead`. The sync
 * period is the MINIMUM age before a re-read, not an expiry: an older answer
 * serves until its turn to be read again comes round. A re-read that FAILS
 * drops it: a failed read is unknown, never the old answer.
 */
const replyReads = readStore<ReadViewerReplies>();
/**
 * When each reply read was last ATTEMPTED, success or not, by the same keys:
 * builds pick the least recently attempted, so pull requests whose reads keep
 * failing cannot take every build's turns.
 */
const replyAttempts = new Map<string, number>();

/**
 * Drop every cached and in-flight read, for a user-requested refresh: the user
 * asked for the provider's answer NOW, and a read standing for the sync period
 * would hand back the one they are trying to replace.
 */
export function invalidateAllPullRequestInventoryReads(): void {
  invalidateFollowRechecks();
  for (const store of [detailReads, ciReads, reviewReads, replyReads]) {
    store.values.clear();
    store.inFlight.clear();
    store.generation += 1;
  }
}

/** Drop every cached read; the seam a test resets between cases. */
export function resetPullRequestInventoryCacheForTests(): void {
  invalidateAllPullRequestInventoryReads();
  replyAttempts.clear();
}

/**
 * Drop what this projection remembers about ONE pull request, after an action
 * changed it.
 *
 * These reads stand for 60 s, which is right for a poll and wrong for the
 * refetch an action makes immediately after merging: without this, that refetch
 * would hand the surface back the OPEN pull request the action just merged. The
 * scope is the pull request's own identity — its detail, its review, and the CI
 * of every head that identity was read for (`<key>@<sha>`) — so nothing else's
 * answer is thrown away.
 *
 * In-flight reads are dropped as well as cached ones, and the store generation
 * is bumped: a read that started before this call describes the world from
 * before the change, so it may not settle into the cache afterwards.
 */
export function invalidatePullRequestInventoryReads(key: string): void {
  invalidateFollowRechecks(key);
  for (const store of [detailReads, ciReads, reviewReads, replyReads]) {
    store.generation += 1;
    for (const cached of [...store.values.keys()])
      if (cached === key || cached.startsWith(`${key}@`))
        store.values.delete(cached);
    for (const pending of [...store.inFlight.keys()])
      if (pending === key || pending.startsWith(`${key}@`))
        store.inFlight.delete(pending);
  }
}

/**
 * What a listed OPEN pull request needs beyond its list entry: the mergeability
 * and head SHA a merge decision pins itself to, the CI of that exact head, and
 * the review state. Every field is optional because every one of these reads
 * can fail, and a failed read is unknown.
 */
interface PullRequestAnnotation {
  mergeable?: boolean | null;
  headSha?: string;
  ci?: WorktreeCiStatus;
  review?: WorktreePullRequestReview;
}

/**
 * Detail, head CI and review for one OPEN pull request, each read through its
 * own cache above.
 *
 * A provider that answers `null` where the seam documents it as "could not be
 * determined" (detail, review) is treated as a failed read — unknown, never
 * cached. `ciStatus`'s `null` is a real answer ("this head has no checks") and
 * is cached as one.
 *
 * Reuse the list entry's review, which pairs with its viewer evidence, or
 * fall back to the worktree projection's number-keyed review. Either takes
 * precedence over the shared annotation's review and gates CI in both paths
 * below. Skipping the review read writes nothing to its cache. Never reuse
 * the worktree projection's CI: it belongs to the local head, which need not
 * be the head the provider has.
 */
async function annotate(
  key: string,
  provider: GitHostingProvider,
  number: number,
  reusedReview: WorktreePullRequestReview | undefined,
): Promise<PullRequestAnnotation> {
  // A list read may already have cached detail and CI for this PR: no
  // per-pull-request round trip at all.
  const listed = provider.openPullRequestAnnotation?.(number);
  if (listed) {
    const ci = ciBesideReviewGates(listed.ci, reusedReview ?? listed.review);
    return {
      mergeable: listed.detail.mergeable,
      ...(listed.detail.headSha ? { headSha: listed.detail.headSha } : {}),
      ...(ci ? { ci } : {}),
      ...(reusedReview ? {} : { review: listed.review }),
    };
  }
  const annotation: PullRequestAnnotation = {};
  const detail = await cachedRead(detailReads, key, async () => {
    const value = await provider.pullRequestDetail(number);
    if (!value) throw new Error(`Pull request #${number} could not be read.`);
    return value;
  }).catch(() => undefined);
  if (detail) {
    // `mergeable` is three-valued and `null` is a real answer ("ask again"), so
    // it is assigned whenever the detail was read at all.
    annotation.mergeable = detail.mergeable;
    if (detail.headSha) annotation.headSha = detail.headSha;
  }
  const headSha = annotation.headSha;
  const rawCi = headSha
    ? await cachedRead(ciReads, `${key}@${headSha}`, () =>
        provider.ciStatus(headSha),
      ).catch(() => null)
    : null;
  if (!reusedReview) {
    const review = await cachedRead(reviewReads, key, async () => {
      const value = await provider.pullRequestReview(number);
      if (!value)
        throw new Error(`Review of #${number} could not be determined.`);
      return value;
    }).catch(() => undefined);
    if (review) annotation.review = review;
  }
  const ci = ciBesideReviewGates(rawCi, reusedReview ?? annotation.review);
  if (ci) annotation.ci = ci;
  return annotation;
}

/* -------------------------------- candidates ------------------------------- */

/** A merged/closed pull request whose head branch still has a local worktree. */
interface TerminalCandidate {
  /** Repository-scoped identity; the join key for everything about it. */
  key: string;
  /** Its addressable half (`owner/repo`), which the wire item carries. */
  repositoryKey: string;
  row: WorktreeRow;
  provider: GitHostingProviderKind;
  repoWebUrl: string;
  number: number;
  url: string;
  title: string;
  state: "merged" | "closed";
  /** When the branch projection asked the provider for that state. */
  readAt: number;
}

/** One selected OPEN pull request, with the repository that listed it. */
interface OpenCandidate {
  key: string;
  repositoryKey: string;
  provider: GitHostingProviderKind;
  repoWebUrl: string;
  pull: HostedPullRequest;
  /** Not in the open list: a followed pull request re-read directly. */
  unlisted?: true;
  /** When the provider was read for `pull` (`pullRequestFollows.ts`). */
  readAt: number;
}

/** A followed pull request shown from its last-known record. */
interface StaleCandidate {
  key: string;
  record: PullRequestFollowRecord;
  reason: "failed" | "skipped" | "unavailable";
}

/** Everything one project contributes, before annotation and local joins. */
interface ProjectCandidates {
  projectId: string;
  /** The project's main checkout, where its provider object is resolved from. */
  mainPath?: string;
  open: OpenCandidate[];
  terminal: TerminalCandidate[];
  stale: StaleCandidate[];
}

/** One pull request to project, with the context it needs. */
type InventoryUnit =
  | {
      kind: "open";
      projectId: string;
      provider: GitHostingProvider | null;
      candidate: OpenCandidate;
      /** The worktree projection's review for this exact pull request. */
      reusedReview?: WorktreePullRequestReview;
    }
  | {
      kind: "terminal";
      projectId: string;
      terminal: TerminalCandidate;
      /**
       * This SAME pull request's entry in the open list, when the 60 s list has
       * not caught up with its terminal state yet — the only thing that can
       * state authorship. Matched by identity, never by number.
       */
      listed?: HostedPullRequest;
    }
  | { kind: "stale"; projectId: string; stale: StaleCandidate };

/** The hosting projection of the worktree that published one pull request. */
interface HostingByKey {
  row: WorktreeRow;
  repositoryKey: string;
  provider: GitHostingProviderKind;
  repoWebUrl: string;
  status: WorktreeHostingStatusResponse;
  /** When the provider was asked for `status` (`worktreeHosting.ts`). */
  readAt: number;
}

/**
 * The inventory for the worktree rows of every registered project — the same
 * `listWorktreeRows()` set the hosting endpoints take, so the main checkouts
 * (which own the PR lists) and the spawned worktrees (which own the local
 * joins) come from one read.
 */
export interface PullRequestInventoryBuild {
  items: PullRequestInventoryItem[];
  /** Every project represented by the current registered worktree rows. */
  projectIds: string[];
  /** Projects whose provider-backed source failed during this build. */
  failedProjectIds: string[];
  /**
   * Why those sources failed, distinct and sorted: short fixed sentences for
   * the user (`gitHostingFailureReason.ts`), never provider text.
   */
  failureReasons: string[];
  /**
   * What answered lists could not read, distinct and sorted
   * (`GitHostingProvider.openListLimitation`).
   */
  limitations: string[];
  /** Worktrees whose provider reported an unrecognized lifecycle. */
  unknownStateWorktreeIds: string[];
}

/** Test-facing item-only facade; production needs the build metadata below. */
export async function pullRequestInventory(
  rows: WorktreeRow[],
): Promise<PullRequestInventoryItem[]> {
  return (await buildPullRequestInventory(rows)).items;
}

export interface PullRequestInventoryBuildOptions {
  /**
   * Whether this build still describes the world: false once a mutation made
   * it obsolete or its deadline abandoned it. Such a build writes nothing to
   * the follow store — it would put back what an unfollow just removed.
   */
  current?: () => boolean;
}

/** Build the inventory plus the failure metadata persistence needs. */
export async function buildPullRequestInventory(
  rows: WorktreeRow[],
  options: PullRequestInventoryBuildOptions = {},
): Promise<PullRequestInventoryBuild> {
  // Synthetic main records are never inventoried and never joined: the main
  // checkout IS the base branch, so it has no pull request of its own.
  const spawned = rows.filter(
    (row) => !isMainWorktreeId(row.id) && row.status === "active",
  );
  // Both reads have their own cache and their own bounded fan-out, and neither
  // needs the other's answer: running them together keeps one slow project from
  // serializing the other half of the inventory.
  const [listRead, hostingRead] = await Promise.all([
    projectPullRequestsWithFailures(rows),
    worktreeHostingStatusesWithFailures(spawned),
  ]);

  const lists = bindForgejoLists(listRead.lists);
  const hostingByKey = indexHosting(
    spawned,
    hostingRead.statuses,
    hostingRead.readAt,
  );
  // A list without a read time (none today) counts as read when this build
  // started: never newer than it is.
  const builtFrom = Date.now();
  const listReadAt = (projectId: string): number =>
    listRead.readAt[projectId] ?? builtFrom;
  const projects = groupCandidates(rows, lists, hostingByKey, listReadAt);
  const retired = await addFollowedCandidates(
    rows,
    projects,
    lists,
    new Set(listRead.failedProjectIds),
  );
  const cardLinks = pullRequestCardLinksByPullRequest();
  // The branch-name fallback below may only claim a worktree whose own
  // projection found NO pull request. One that did belongs to that pull request
  // — possibly in another repository, where the same branch name is another
  // piece of work — and lending it to a same-named branch elsewhere is exactly
  // the number-shaped guess this module refuses to make.
  const spokenFor = new Set(
    [...hostingByKey.values()].map((hosting) => hosting.row.id),
  );
  const worktreeByBranch = new Map(
    spawned
      .filter((row) => !spokenFor.has(row.id))
      .map((row) => [`${row.projectId}#${row.branch}`, row]),
  );

  const units = await inventoryUnits(projects);
  const replies = await readViewerReplies(units);
  const items: PullRequestInventoryItem[] = [];
  const queue = [...units];
  const workers = Array.from(
    { length: Math.min(CONCURRENCY, queue.length) },
    async () => {
      for (let unit = queue.shift(); unit; unit = queue.shift()) {
        try {
          items.push(
            await inventoryItem(
              unit,
              hostingByKey,
              worktreeByBranch,
              cardLinks,
              replies,
            ),
          );
        } catch {
          // One pull request's failure is its own: it drops out of the
          // inventory (absence means unknown) and every other one still
          // answers, whatever project it belongs to.
        }
      }
    },
  );
  await Promise.all(workers);
  if (options.current?.() ?? true)
    recordFollows(items, lists, projects, retired, listReadAt);
  else markFollowed(items, projects);

  // A stable order for a client that groups and sorts again anyway: newest pull
  // request first within a project, projects by id. The repository breaks the
  // tie, because one project may hold two repositories' #N and the fan-out
  // above finishes them in whatever order the provider answered.
  items.sort(
    (a, b) =>
      a.projectId.localeCompare(b.projectId) ||
      b.number - a.number ||
      a.repoWebUrl.localeCompare(b.repoWebUrl),
  );
  const projectByWorktree = new Map(rows.map((row) => [row.id, row.projectId]));
  const failedProjectIds = new Set(listRead.failedProjectIds);
  for (const worktreeId of hostingRead.failedWorktreeIds) {
    const projectId = projectByWorktree.get(worktreeId);
    if (projectId) failedProjectIds.add(projectId);
  }
  const distinct = (texts: string[]): string[] => [...new Set(texts)].sort();
  return {
    items,
    projectIds: [...new Set(rows.map((row) => row.projectId))].sort(),
    failedProjectIds: [...failedProjectIds].sort(),
    failureReasons: distinct([
      ...Object.values(listRead.failureReasons),
      ...Object.values(hostingRead.failureReasons),
    ]),
    limitations: distinct(Object.values(listRead.limitations)),
    unknownStateWorktreeIds: hostingRead.unknownStateWorktreeIds,
  };
}

/**
 * The worktree projections that FOUND a pull request, by that pull request's
 * repository-scoped identity — the worktree's own publication repository, which
 * is not necessarily the one its project's main checkout lists.
 */
function indexHosting(
  spawned: WorktreeRow[],
  hostingStatuses: WorktreeHostingStatusResponse[],
  readAt: Record<string, number>,
): Map<string, HostingByKey> {
  const rowById = new Map(spawned.map((row) => [row.id, row]));
  const out = new Map<string, HostingByKey>();
  for (const status of hostingStatuses) {
    const row = rowById.get(status.worktreeId);
    if (!row || !status.pr || !status.provider || !status.repoWebUrl) continue;
    const identity = pullRequestIdentity(
      status.provider,
      status.repoWebUrl,
      status.pr.number,
    );
    if (!identity) continue;
    out.set(identity.key, {
      row,
      repositoryKey: identity.repositoryKey,
      provider: status.provider,
      repoWebUrl: status.repoWebUrl,
      status,
      // A projection without a read time (none today) outranks no follow's
      // observation: it can still show the branch terminal, never retire.
      readAt: readAt[status.worktreeId] ?? 0,
    });
  }
  return out;
}

/**
 * Fold the two source reads into one bucket per project.
 *
 * A project appears only through what actually answered — its list, or the
 * worktree projections of its branches — so a provider outage removes that
 * project rather than flattening it to "no pull requests".
 */
function groupCandidates(
  rows: WorktreeRow[],
  lists: ProjectPullRequests[],
  hostingByKey: Map<string, HostingByKey>,
  listReadAt: (projectId: string) => number,
): ProjectCandidates[] {
  const byProject = new Map<string, ProjectCandidates>();
  const bucket = (projectId: string): ProjectCandidates => {
    const existing = byProject.get(projectId);
    if (existing) return existing;
    const mainPath = rows.find(
      (row) => row.projectId === projectId && isMainWorktreeId(row.id),
    )?.path;
    const created: ProjectCandidates = {
      projectId,
      ...(mainPath ? { mainPath } : {}),
      open: [],
      terminal: [],
      stale: [],
    };
    byProject.set(projectId, created);
    return created;
  };

  for (const list of lists) {
    // Selection: a pull request is listed when it is YOURS, when you are
    // assigned, or when your review was asked for — of you, or of a team you
    // are in. Everything else open on the repository is the Project page's
    // business, not this view's.
    for (const pull of list.pullRequests) {
      const identity = pullRequestIdentity(
        list.provider,
        list.repoWebUrl,
        pull.number,
      );
      if (!identity) continue;
      // ...and when you FOLLOW it: you reviewed it or were asked to, and it is
      // neither merged nor closed yet (`pullRequestFollows.ts`).
      if (
        !selectedWithoutFollow(pull) &&
        !followsPullRequest(
          {
            projectId: list.projectId,
            provider: list.provider,
            repositoryKey: identity.repositoryKey,
            number: pull.number,
          },
          pull,
          followViewer(list.provider, identity.repositoryKey),
          listReadAt(list.projectId),
        )
      )
        continue;
      bucket(list.projectId).open.push({
        key: identity.key,
        repositoryKey: identity.repositoryKey,
        provider: list.provider,
        repoWebUrl: list.repoWebUrl,
        pull,
        readAt: listReadAt(list.projectId),
      });
    }
  }

  for (const [
    key,
    { row, repositoryKey, provider, repoWebUrl, status, readAt },
  ] of hostingByKey) {
    if (!status.pr || status.pr.state === "open") continue;
    bucket(row.projectId).terminal.push({
      key,
      repositoryKey,
      row,
      provider,
      repoWebUrl,
      number: status.pr.number,
      url: status.pr.url,
      title: status.pr.title,
      state: status.pr.state,
      readAt,
    });
  }

  return [...byProject.values()];
}

let viewerLoginFor: (owner: string, repo: string) => string | null =
  currentGithubViewerLogin;

/** Test seam: who "you" are on GitHub; `undefined` restores the real source. */
export function setFollowViewerLoginForTests(
  loginFor: ((owner: string, repo: string) => string | null) | undefined,
): void {
  viewerLoginFor = loginFor ?? currentGithubViewerLogin;
}

let forgejoLoginFor: (repoWebUrl: string) => string | null =
  currentForgejoViewerLogin;

/** Test seam: who "you" are on Forgejo; `undefined` restores the real source. */
export function setForgejoViewerLoginForTests(
  loginFor: ((repoWebUrl: string) => string | null) | undefined,
): void {
  forgejoLoginFor = loginFor ?? currentForgejoViewerLogin;
}

/**
 * The lists with Forgejo review evidence kept only where it was read as who
 * "you" are on that instance NOW (`currentForgejoViewerLogin`), so that only
 * evidence bound to the current login starts, updates or selects a follow.
 * Forgejo follows carry no account (`viewerFor`), which is why this binds the
 * evidence itself; GitHub's is bound through the follow's account instead.
 */
function bindForgejoLists(lists: ProjectPullRequests[]): ProjectPullRequests[] {
  return lists.map((list) => {
    if (list.provider !== "forgejo") return list;
    const current = forgejoLoginFor(list.repoWebUrl);
    let changed = false;
    const pullRequests = list.pullRequests.map((pull) => {
      if (!pull.viewerReview || viewerReviewReadAs(pull.viewerReview, current))
        return pull;
      changed = true;
      const { viewerReview: _dropped, ...rest } = pull;
      return rest;
    });
    return changed ? { ...list, pullRequests } : list;
  });
}

/**
 * Who "you" are NOW for a follow on this repository ({@link FollowViewer}):
 * for GitHub the login the inventory binds your review evidence to on every
 * answer (`currentGithubViewerLogin`), `null` while none is proven; Forgejo
 * states no viewer, so `undefined`.
 */
export function followViewer(
  provider: GitHostingProviderKind,
  repositoryKey: string,
): FollowViewer {
  return viewerFor(provider, repositoryKey, viewerLoginFor);
}

/**
 * Followed pull requests the open lists do not name, re-read directly and
 * added to their project's bucket: an open answer as an ordinary open
 * candidate, an unread one as a STALE candidate from its last-known record.
 * Returns the follows the provider confirmed merged or closed — by a re-read
 * or by a worktree projection's terminal pull request — each with the time it
 * was READ: a follow that has seen a newer read since (reopened and observed
 * open) is not retired by it (`readIsCurrentFor`).
 *
 * A project whose list read FAILED is left alone: the snapshot keeps its
 * previous items, followed ones included, and missing from a list that did not
 * answer proves nothing. A follow that does not apply to who "you" are now
 * (`followAppliesTo`: another account, or none proven) is dormant — neither
 * shown nor rechecked. A confirmed merged or closed state still retires it: a
 * merged pull request is merged for every account.
 */
async function addFollowedCandidates(
  rows: WorktreeRow[],
  projects: ProjectCandidates[],
  lists: ProjectPullRequests[],
  failedProjectIds: Set<string>,
): Promise<PullRequestFollowRetirement[]> {
  const follows = listPullRequestFollows();
  if (!follows.length) return [];
  const listByProject = new Map(lists.map((list) => [list.projectId, list]));
  const projectIds = new Set(rows.map((row) => row.projectId));
  const bucketOf = (projectId: string): ProjectCandidates => {
    const existing = projects.find(
      (project) => project.projectId === projectId,
    );
    if (existing) return existing;
    const mainPath = rows.find(
      (row) => row.projectId === projectId && isMainWorktreeId(row.id),
    )?.path;
    const created: ProjectCandidates = {
      projectId,
      ...(mainPath ? { mainPath } : {}),
      open: [],
      terminal: [],
      stale: [],
    };
    projects.push(created);
    return created;
  };

  const retired: PullRequestFollowRetirement[] = [];
  const missing: PullRequestFollowRecord[] = [];
  for (const follow of follows) {
    if (!projectIds.has(follow.projectId)) continue;
    if (failedProjectIds.has(follow.projectId)) continue;
    const identity = pullRequestIdentity(
      follow.provider,
      follow.repoWebUrl,
      follow.number,
    );
    if (!identity) continue;
    const project = projects.find((p) => p.projectId === follow.projectId);
    const terminal = project?.terminal.find(
      (candidate) => candidate.key === identity.key,
    );
    // A branch projection older than what the follow has seen since (its 15 s
    // cache, a reopen in between) retires nothing; the store judges again
    // against the record as it is when the build records.
    if (terminal) {
      if (readIsCurrentFor(follow, terminal.readAt))
        retired.push({ identity: follow, readAt: terminal.readAt });
      continue;
    }
    if (
      !followAppliesTo(
        follow,
        followViewer(follow.provider, follow.repositoryKey),
      )
    )
      continue;
    const list = listByProject.get(follow.projectId);
    const listed = list?.pullRequests.some(
      (pull) =>
        pullRequestIdentity(list.provider, list.repoWebUrl, pull.number)
          ?.key === identity.key,
    );
    if (!listed) missing.push(follow);
  }
  if (!missing.length) return retired;

  const providers = new Map<string, Promise<GitHostingProvider | null>>();
  const requests: FollowRecheckRequest[] = [];
  for (const follow of missing) {
    const bucket = bucketOf(follow.projectId);
    let provider = providers.get(follow.projectId);
    if (!provider) {
      provider = resolveProvider(bucket);
      providers.set(follow.projectId, provider);
    }
    requests.push({
      key: pullRequestIdentity(
        follow.provider,
        follow.repoWebUrl,
        follow.number,
      )!.key,
      projectId: follow.projectId,
      record: follow,
      provider: await provider,
    });
  }
  const outcomes = await recheckFollows(requests);
  for (const request of requests) {
    const { record, key } = request;
    const outcome = outcomes.get(key) ?? {
      kind: "unread" as const,
      reason: "failed" as const,
    };
    const bucket = bucketOf(record.projectId);
    if (outcome.kind === "unread") {
      bucket.stale.push({ key, record, reason: outcome.reason });
      continue;
    }
    const { recheck, readAt } = outcome;
    // Only an explicit merged or closed answer retires; the providers leave a
    // pull request without a known state unanswered (`readPullRequests`). The
    // recheck cache never answers with a read older than the record, so an
    // older one here raced a newer observation: shown from the record.
    if (recheck.state === "merged" || recheck.state === "closed") {
      if (readIsCurrentFor(record, readAt))
        retired.push({ identity: record, readAt });
      else bucket.stale.push({ key, record, reason: "skipped" });
      continue;
    }
    // Read as someone else (the identity changed mid-build): nothing in it is
    // about you now, so it is shown from the record, as not re-read.
    if (
      !boundToViewer(
        recheck.pull,
        followViewer(record.provider, record.repositoryKey),
      )
    ) {
      bucket.stale.push({ key, record, reason: "skipped" });
      continue;
    }
    bucket.open.push({
      key,
      repositoryKey: record.repositoryKey,
      provider: record.provider,
      repoWebUrl: record.repoWebUrl,
      pull: recheck.pull,
      unlisted: true,
      readAt,
    });
  }
  return retired;
}

/**
 * Persist what this build learned about follows, then mark the items: every
 * listed pull request and every re-read open one is observed at the time its
 * provider was READ (starting, updating, or tracking an unfollow), confirmed
 * terminal ones are retired, and each open item followed afterwards carries
 * `followed`.
 */
function recordFollows(
  items: PullRequestInventoryItem[],
  lists: ProjectPullRequests[],
  projects: ProjectCandidates[],
  retired: PullRequestFollowRetirement[],
  listReadAt: (projectId: string) => number,
): void {
  const staleKeys = new Set(
    items.filter((item) => item.stale).map((item) => followKey(item)),
  );
  const headByKey = new Map(
    items.flatMap((item) =>
      item.state === "open" && item.headSha
        ? [[followKey(item), item.headSha] as const]
        : [],
    ),
  );
  const observations: PullRequestFollowObservation[] = [];
  const observe = (
    projectId: string,
    provider: GitHostingProviderKind,
    repoWebUrl: string,
    pull: HostedPullRequest,
    at: number,
  ): void => {
    const identity = followIdentityOf(
      projectId,
      provider,
      repoWebUrl,
      pull.number,
    );
    if (!identity || staleKeys.has(followKey(identity))) return;
    const headSha = headByKey.get(followKey(identity));
    observations.push({
      identity,
      repoWebUrl,
      pull,
      ...(headSha ? { headSha } : {}),
      at,
      viewer: followViewer(provider, identity.repositoryKey),
    });
  };
  for (const list of lists)
    for (const pull of list.pullRequests)
      observe(
        list.projectId,
        list.provider,
        list.repoWebUrl,
        pull,
        listReadAt(list.projectId),
      );
  for (const project of projects)
    for (const candidate of project.open)
      if (candidate.unlisted)
        observe(
          project.projectId,
          candidate.provider,
          candidate.repoWebUrl,
          candidate.pull,
          candidate.readAt,
        );
  observePullRequestFollows(observations);
  retirePullRequestFollows(retired);
  // A confirmed merged or closed pull request has nothing left to reply on.
  forgetRepliesSeen(retired.map((retirement) => retirement.identity));
  markFollowed(items, projects);
}

/** Mark each open item `followed` when "you" now follow it. */
function markFollowed(
  items: PullRequestInventoryItem[],
  projects: ProjectCandidates[],
): void {
  const unlisted = new Set(
    projects.flatMap((project) =>
      project.open.flatMap((candidate) =>
        candidate.unlisted
          ? [
              followKey({
                projectId: project.projectId,
                provider: candidate.provider,
                repositoryKey: candidate.repositoryKey,
                number: candidate.pull.number,
              }),
            ]
          : [],
      ),
    ),
  );
  const followOf = followLookup();
  for (const item of items) {
    if (item.state !== "open" || item.stale) continue;
    const follow = followOf(
      item,
      followViewer(item.provider, item.repositoryKey),
    );
    if (!follow) continue;
    item.followed = followMarker(follow, unlisted.has(followKey(item)));
  }
}

/**
 * One work unit per pull request to project, with its project's provider object
 * resolved once (a local `git remote get-url`, so it is read ahead of the
 * fan-out rather than inside every unit).
 *
 * A pull request the 60 s list still calls open, while the 15 s projection of
 * the SAME repository's branch already reports it merged or closed, is
 * TERMINAL: the fresher read wins, and the cleanup queue is where it belongs.
 * That de-duplication is by identity, so another repository's #N — a fork the
 * project also publishes to — cannot suppress this one.
 */
async function inventoryUnits(
  projects: ProjectCandidates[],
): Promise<InventoryUnit[]> {
  const units: InventoryUnit[] = [];
  for (const project of projects) {
    const terminalKeys = new Set(project.terminal.map((pr) => pr.key));
    const open = project.open.filter(
      (candidate) => !terminalKeys.has(candidate.key),
    );
    const provider = open.length ? await resolveProvider(project) : null;
    for (const candidate of open)
      units.push({
        kind: "open",
        projectId: project.projectId,
        provider,
        candidate,
      });
    const listedByKey = new Map(
      project.open.map((candidate) => [candidate.key, candidate.pull]),
    );
    for (const terminal of project.terminal) {
      const listed = listedByKey.get(terminal.key);
      units.push({
        kind: "terminal",
        projectId: project.projectId,
        terminal,
        ...(listed ? { listed } : {}),
      });
    }
    for (const stale of project.stale)
      units.push({ kind: "stale", projectId: project.projectId, stale });
  }
  return units;
}

/**
 * Most pull requests whose replies are read per build; the rest wait for a
 * later build, the never-tried first and then the longest since a try.
 */
const REPLY_READ_LIMIT = 50;
/** Reply batches in flight at once, across providers. */
const REPLY_READ_CONCURRENCY = 2;
/** Nothing starts, and calls in flight abort, past this. */
const REPLY_READ_BUDGET_MS = 20_000;

/**
 * Replies to you on the open pull requests you REVIEW — not yours, with a
 * review of yours on record or followed by you — through providers that offer
 * the read (`readViewerReplies`; GitHub). An answer younger than the sync
 * period is served as is. Older or missing ones are DUE: at most
 * {@link REPLY_READ_LIMIT} per build are read, never-tried first, then the
 * longest since the last TRY — the period equals the sync cadence, so a
 * first-come pick would read the same fifty every build and starve the rest,
 * and ordering by success would let fifty that always fail do the same. A due
 * answer not read this build keeps serving its last value. Reads go in batches
 * of {@link MAX_VIEWER_REPLY_READS}, two at a time, inside
 * {@link REPLY_READ_BUDGET_MS}. A pull request without an answer — not read
 * yet, or its read failed or left it out, even after an earlier success — is
 * simply absent: unknown, never "no replies" and never the old answer.
 * Answers for pull requests that are no longer candidates go.
 */
async function readViewerReplies(
  units: InventoryUnit[],
): Promise<Map<string, ReadViewerReplies>> {
  const out = new Map<string, ReadViewerReplies>();
  const followOf = followLookup();
  type Due = {
    provider: GitHostingProvider;
    key: string;
    cacheKey: string;
    request: ViewerRepliesRequest;
    /** When last attempted, failed or not; -Infinity = never. */
    triedAt: number;
  };
  const due: Due[] = [];
  const candidates = new Set<string>();
  const now = Date.now();
  for (const unit of units) {
    if (unit.kind !== "open" || !unit.provider?.readViewerReplies) continue;
    const { candidate } = unit;
    const { pull } = candidate;
    const login = pull.viewerReview?.login;
    if (pull.mine || !login) continue;
    const viewer = followViewer(candidate.provider, candidate.repositoryKey);
    // Only for the "you" proven now; evidence read as anyone else is no
    // evidence about you (`boundToViewer`).
    if (typeof viewer !== "string" || login.toLowerCase() !== viewer) continue;
    const reviewed = Boolean(pull.viewerReview?.latest);
    const followed = Boolean(
      followOf(
        {
          projectId: unit.projectId,
          provider: candidate.provider,
          repositoryKey: candidate.repositoryKey,
          number: pull.number,
        },
        viewer,
      ),
    );
    if (!reviewed && !followed) continue;
    const latest = pull.viewerReview?.latest;
    const reviewedAt =
      latest === undefined ? undefined : (latest?.submittedAt ?? null);
    const cacheKey = `${candidate.key}@${viewer}@${String(reviewedAt)}`;
    candidates.add(cacheKey);
    const cached = replyReads.values.get(cacheKey);
    if (cached) out.set(candidate.key, cached.value);
    if (cached && now - cached.at < READ_CACHE_MS) continue;
    due.push({
      provider: unit.provider,
      key: candidate.key,
      cacheKey,
      request: { number: pull.number, login: viewer, reviewedAt },
      triedAt: replyAttempts.get(cacheKey) ?? Number.NEGATIVE_INFINITY,
    });
  }
  // Only the current candidates' answers stay: bounded by the inventory.
  for (const cacheKey of [...replyReads.values.keys()])
    if (!candidates.has(cacheKey)) replyReads.values.delete(cacheKey);
  for (const cacheKey of [...replyAttempts.keys()])
    if (!candidates.has(cacheKey)) replyAttempts.delete(cacheKey);
  if (!due.length) return out;

  // Never tried first, then the longest since the last try — success or not.
  // Stable: equally old candidates keep inventory order.
  due.sort((a, b) =>
    a.triedAt === b.triedAt ? 0 : a.triedAt < b.triedAt ? -1 : 1,
  );
  const misses = new Map<GitHostingProvider, Due[]>();
  for (const entry of due.slice(0, REPLY_READ_LIMIT)) {
    const list = misses.get(entry.provider) ?? [];
    list.push(entry);
    misses.set(entry.provider, list);
  }

  const batches: Array<() => Promise<void>> = [];
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), REPLY_READ_BUDGET_MS);
  const generation = replyReads.generation;
  for (const [provider, wanted] of misses)
    for (
      let start = 0;
      start < wanted.length;
      start += MAX_VIEWER_REPLY_READS
    ) {
      const batch = wanted.slice(start, start + MAX_VIEWER_REPLY_READS);
      batches.push(async () => {
        const triedAt = Date.now();
        for (const entry of batch) replyAttempts.set(entry.cacheKey, triedAt);
        const answers = await provider.readViewerReplies!(
          batch.map((entry) => entry.request),
          { signal: budget.signal },
        ).catch(() => undefined);
        const current = replyReads.generation === generation;
        for (const entry of batch) {
          const value = answers?.get(entry.request.number);
          if (!value) {
            // Failed or left out: unknown now, and until a read succeeds —
            // never the answer from before.
            out.delete(entry.key);
            if (current) replyReads.values.delete(entry.cacheKey);
            continue;
          }
          out.set(entry.key, value);
          if (current)
            replyReads.values.set(entry.cacheKey, { at: Date.now(), value });
        }
      });
    }
  try {
    await Promise.all(
      Array.from(
        { length: Math.min(REPLY_READ_CONCURRENCY, batches.length) },
        async () => {
          for (let next = batches.shift(); next; next = batches.shift()) {
            if (budget.signal.aborted) return;
            await next();
          }
        },
      ),
    );
  } finally {
    clearTimeout(timer);
  }
  return out;
}

/**
 * The provider object for one project, resolved from its MAIN checkout — the
 * repository whose list produced these open pull requests. `null` when the
 * project has no main checkout or its remote resolves to no configured
 * provider; its pull requests then travel with the list facts alone.
 */
async function resolveProvider(
  project: ProjectCandidates,
): Promise<GitHostingProvider | null> {
  if (!project.mainPath) return null;
  return hostingProviderForRepo(
    checkoutSideOf({ id: mainWorktreeId(project.projectId) }),
    project.mainPath,
  ).catch(() => null);
}

async function inventoryItem(
  unit: InventoryUnit,
  hostingByKey: Map<string, HostingByKey>,
  worktreeByBranch: Map<string, WorktreeRow>,
  cardLinks: Map<string, PullRequestCardLinks>,
  replies: Map<string, ReadViewerReplies>,
): Promise<PullRequestInventoryItem> {
  if (unit.kind === "stale") {
    // Last-known facts only: no CI, mergeability or capabilities, so nothing
    // offers to merge on them, and the age travels with them.
    const { key, record, reason } = unit.stale;
    const worktree =
      hostingByKey.get(key)?.row ??
      worktreeByBranch.get(`${unit.projectId}#${record.headBranch}`);
    return {
      projectId: unit.projectId,
      ...lastKnownFields(record, reason),
      ...localJoins(key, worktree, cardLinks),
    };
  }
  if (unit.kind === "terminal") {
    // A terminal pull request is inventoried for its LOCAL consequence, so it
    // carries no CI, review, mergeability or capabilities: there is nothing
    // left to merge or review, and the branch's local head CI is not this pull
    // request's. Its head/base branches come from the worktree that found it.
    const { terminal, listed } = unit;
    return {
      projectId: unit.projectId,
      provider: terminal.provider,
      repositoryKey: terminal.repositoryKey,
      repoWebUrl: terminal.repoWebUrl,
      number: terminal.number,
      url: terminal.url,
      title: terminal.title,
      headBranch: terminal.row.branch,
      baseBranch: terminal.row.baseBranch,
      ...(listed?.author ? { author: listed.author } : {}),
      // Only the open-PR list can state authorship, and the entry above is this
      // pull request's own — matched by repository-scoped identity, so another
      // repository's #N can never lend it. A pull request that has already left
      // the list reports unknown rather than a guess from the fact that a local
      // branch survives.
      mine: listed?.mine ?? false,
      reviewRequested: listed?.reviewRequested ?? false,
      ...(listed?.draft ? { draft: true } : {}),
      ...(listed?.updatedAt !== undefined
        ? { updatedAt: listed.updatedAt }
        : {}),
      state: terminal.state,
      ...localJoins(terminal.key, terminal.row, cardLinks),
    };
  }

  const { candidate, provider } = unit;
  const hosting = hostingByKey.get(candidate.key);
  const { pull } = candidate;
  const reusedReview = pull.review ?? hosting?.status.review;
  const annotation: PullRequestAnnotation = provider
    ? await annotate(candidate.key, provider, pull.number, reusedReview)
    : {};
  // Capabilities decide which merge methods the view may OFFER, so they are
  // read for every open pull request. Their own per-repository cache coalesces
  // that across the project's pull requests, and an unknown answer travels as
  // unknown: the picker then offers nothing.
  const capabilities = provider
    ? await repositoryCapabilitiesFor(provider)
    : undefined;
  const review = reusedReview ?? annotation.review;
  // The worktree for this pull request is the one that PUBLISHED it when the
  // hosting projection found it there; otherwise the project's active worktree
  // standing on the head branch, which is the case where no projection has an
  // answer yet.
  const worktree =
    hosting?.row ??
    worktreeByBranch.get(`${unit.projectId}#${pull.headBranch}`);
  return {
    projectId: unit.projectId,
    provider: candidate.provider,
    repositoryKey: candidate.repositoryKey,
    repoWebUrl: candidate.repoWebUrl,
    number: pull.number,
    url: pull.url,
    title: pull.title,
    headBranch: pull.headBranch,
    baseBranch: pull.baseBranch,
    ...(pull.author ? { author: pull.author } : {}),
    mine: pull.mine,
    reviewRequested: pull.reviewRequested,
    ...(pull.assignedToMe ? { assignedToMe: true } : {}),
    ...(pull.teamReviewRequests
      ? { teamReviewRequests: pull.teamReviewRequests }
      : {}),
    ...(pull.draft ? { draft: true } : {}),
    ...(pull.updatedAt !== undefined ? { updatedAt: pull.updatedAt } : {}),
    state: "open",
    ...(annotation.ci ? { ci: annotation.ci } : {}),
    ...(review ? { review } : {}),
    // Your own reviews come from the open-PR list alone: a per-pull-request
    // annotation or the branch projection never reads them.
    ...(pull.viewerReview ? { viewerReview: pull.viewerReview } : {}),
    ...(replies.has(candidate.key)
      ? { viewerReplies: replies.get(candidate.key)! }
      : {}),
    ...("mergeable" in annotation ? { mergeable: annotation.mergeable } : {}),
    ...(annotation.headSha ? { headSha: annotation.headSha } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...localJoins(candidate.key, worktree, cardLinks),
  };
}

/**
 * The joins the client cannot make: the local worktree for this pull request,
 * the sessions reachable through it and through the pull request's `/pr` cards,
 * and the Tasks those two carry. IDs only, de-duplicated, worktree edges first.
 */
function localJoins(
  key: string,
  worktree: WorktreeRow | undefined,
  cardLinks: Map<string, PullRequestCardLinks>,
): Pick<PullRequestInventoryItem, "worktreeId" | "sessionIds" | "taskIds"> {
  const links = cardLinks.get(key);
  const sessionIds = unique([
    ...(worktree ? sessionIdsForWorktree(worktree.id) : []),
    ...(links?.sessionIds ?? []),
  ]);
  const taskIds = unique([
    ...(worktree ? taskIdsForWorktree(worktree.id) : []),
    ...(links?.taskIds ?? []),
  ]);
  return {
    ...(worktree ? { worktreeId: worktree.id } : {}),
    sessionIds,
    taskIds,
  };
}

function unique(ids: string[]): string[] {
  return [...new Set(ids)];
}

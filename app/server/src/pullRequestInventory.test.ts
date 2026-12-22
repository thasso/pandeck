/**
 * Unit tests for the Pull Requests inventory: which pull requests it selects,
 * the repository-scoped identity its joins and de-duplication rest on, the
 * caching/coalescing of its per-pull-request reads, and what it does with a
 * provider that will not answer. Providers are faked at the `gitHosting.ts`
 * seam; the worktree rows, link edges and `/pr` cards are the real stores. Run:
 *   pnpm --filter @assistant/server test src/pullRequestInventory.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type {
  HostedPullRequest,
  PullRequestDetail,
  PullRequestInventoryItem,
  TaskSummary,
} from "@assistant/shared";
import {
  insertWorktree,
  linkSessionToWorktree,
  linkTaskToWorktree,
  type WorktreeRow,
} from "./db/worktreeStore.ts";
import {
  PullRequestStateUnknownError,
  invalidateRepositoryCapabilities,
  type GitHostingProvider,
} from "./gitHosting.ts";
import { GithubHttpError } from "./githubClient.ts";
import {
  createPullRequestCard,
  resetPullRequestCardsStoreForTests,
  setPullRequestCardBroadcastForTests,
} from "./pullRequestCards.ts";
import {
  bindFollowsToViewer,
  listPullRequestFollows,
  observePullRequestFollows,
  resetPullRequestFollowsForTests,
  unfollowPullRequest,
  unloadPullRequestFollowsForTests,
} from "./pullRequestFollows.ts";
import {
  listRepliesSeenForTests,
  markRepliesSeen,
  resetRepliesSeenForTests,
} from "./pullRequestRepliesSeen.ts";
import {
  invalidateProjectPullRequests,
  invalidateWorktreeHosting,
} from "./worktrees/worktreeHosting.ts";
import { mainWorktreeId } from "./worktrees/worktreeResolve.ts";

const hoisted = vi.hoisted(() => ({ provider: vi.fn() }));

vi.mock("./gitExec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gitExec.ts")>();
  return {
    ...actual,
    checkoutGitOn: (side: Parameters<typeof actual.checkoutGitOn>[0]) => ({
      ...actual.checkoutGitOn(side),
      resolveRepoRoot: async () => "/repo",
      gitOptional: async () => ({
        code: 0,
        stdout: "h".repeat(40),
        stderr: "",
      }),
    }),
  };
});

vi.mock("./pushWorkflow.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pushWorkflow.ts")>();
  return {
    ...actual,
    resolvePushTarget: async () => ({ repoRoot: "/repo", remote: "origin" }),
  };
});

vi.mock("./gitHosting.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./gitHosting.ts")>();
  return { ...actual, hostingProviderForRepo: hoisted.provider };
});

const {
  buildPullRequestInventory,
  pullRequestInventory,
  invalidatePullRequestInventoryReads,
  resetPullRequestInventoryCacheForTests,
  setFollowViewerLoginForTests,
  setForgejoViewerLoginForTests,
} = await import("./pullRequestInventory.ts");
const {
  pullRequestInventoryResponse,
  readPullRequestInventorySnapshot,
  resetPullRequestInventorySnapshotForTests,
  unloadPullRequestInventorySnapshotForTests,
  writePullRequestInventorySnapshot,
} = await import("./pullRequestInventorySnapshot.ts");
const {
  readPullRequestInventory,
  refreshPullRequestInventorySnapshot,
  resetPullRequestInventorySyncForTests,
  setPullRequestInventorySyncOperationsForTests,
} = await import("./pullRequestInventorySync.ts");
const { invalidateFollowRechecks } =
  await import("./pullRequestFollowRecheck.ts");

/* --------------------------------- fixtures -------------------------------- */

/** `hostingProviderForRepo` answers per checkout PATH, as production does. */
function serveProviders(byPath: Record<string, GitHostingProvider>): void {
  hoisted.provider.mockImplementation(
    async (_side: unknown, path: string) => byPath[path] ?? null,
  );
}

function mainPath(projectId: string): string {
  return `/main/${projectId}`;
}

/** Web URL of one repository — the identity every join is keyed on. */
function repoWebUrl(repo: string): string {
  return `https://git.example/acme/${repo}`;
}

function pullUrl(repo: string, number: number): string {
  return `${repoWebUrl(repo)}/pulls/${number}`;
}

function mainRow(projectId: string): WorktreeRow {
  return {
    id: mainWorktreeId(projectId),
    projectId,
    mainRepoRoot: mainPath(projectId),
    path: mainPath(projectId),
    branch: "main",
    baseBranch: "main",
    baseCommit: "b".repeat(40),
    status: "active",
    mergeStateJson: null,
    createdAt: 1,
    updatedAt: 1,
    removedAt: null,
  };
}

/** A spawned row, persisted so the real link-edge readers can see it. */
function spawnedRow(
  projectId: string,
  id: string,
  branch: string,
  status: WorktreeRow["status"] = "active",
): WorktreeRow {
  const row: WorktreeRow = {
    id,
    projectId,
    mainRepoRoot: mainPath(projectId),
    path: `/worktrees/${id}`,
    branch,
    baseBranch: "main",
    baseCommit: "c".repeat(40),
    status,
    mergeStateJson: null,
    createdAt: 2,
    updatedAt: 2,
    removedAt: status === "removed" ? 3 : null,
  };
  insertWorktree(row);
  return row;
}

function pull(
  repo: string,
  number: number,
  overrides: Partial<HostedPullRequest> = {},
): HostedPullRequest {
  return {
    number,
    url: pullUrl(repo, number),
    title: `Pull ${number}`,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    author: "someone",
    mine: false,
    reviewRequested: false,
    ...overrides,
  };
}

function detail(
  number: number,
  overrides: Partial<PullRequestDetail> = {},
): PullRequestDetail {
  return {
    number,
    state: "open",
    merged: false,
    mergeable: true,
    draft: false,
    headSha: "a".repeat(40),
    headBranch: `feature-${number}`,
    baseBranch: "main",
    ...overrides,
  };
}

function provider(
  repo: string,
  overrides: Partial<GitHostingProvider> = {},
): GitHostingProvider {
  return {
    kind: "forgejo",
    // Distinct per repository, so the per-REPOSITORY capabilities cache cannot
    // answer one test's provider with another's.
    repository: { host: "git.example", owner: "acme", repo },
    repoWebUrl: repoWebUrl(repo),
    listOpenPullRequests: async () => [],
    findPullRequestForBranch: async () => null,
    pullRequestDetail: async (number: number) => detail(number),
    ciStatus: async () => ({ state: "success" as const, total: 3 }),
    pullRequestReview: async () => ({ changesRequested: false }),
    repositoryCapabilities: async () => ({
      defaultBranch: "main",
      mergeMethods: ["squash"],
    }),
    ...overrides,
  } as unknown as GitHostingProvider;
}

/** A `/pr` card for one repository's pull request, as the joins read it. */
function card(
  sessionId: string,
  repo: string,
  number: number,
  linkedTask?: TaskSummary,
): void {
  createPullRequestCard(
    {
      sessionId,
      status: "open",
      title: `Pull ${number}`,
      headBranch: `feature-${number}`,
      baseBranch: "main",
      provider: "forgejo",
      number,
      url: pullUrl(repo, number),
      ...(linkedTask ? { linkedTask } : {}),
    },
    {
      repoRoot: `/main/${repo}`,
      sessionKind: "developer",
      sessionId,
      headBranch: `feature-${number}`,
      baseBranch: "main",
      draft: false,
    },
  );
}

function task(id: string): TaskSummary {
  return { id, title: `Task ${id}`, status: "doing" } as TaskSummary;
}

afterEach(() => {
  resetPullRequestInventoryCacheForTests();
  resetPullRequestFollowsForTests();
  resetRepliesSeenForTests();
  setFollowViewerLoginForTests(undefined);
  setForgejoViewerLoginForTests(undefined);
  // The per-project PR list is module state too: a project id reused by a later
  // case must not be answered from this one.
  invalidateProjectPullRequests();
  invalidateRepositoryCapabilities();
  resetPullRequestCardsStoreForTests();
  setPullRequestCardBroadcastForTests(null);
  hoisted.provider.mockReset();
});

/* -------------------------------- selection -------------------------------- */

// The view is "what wants something from me", not "what is open on the repo":
// mine and review-requested are listed, a draft of mine is listed AND flagged,
// and somebody else's pull request is not listed at all.
test("open pull requests are selected by mine or review-requested", async () => {
  const projectId = "selection";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 10, { mine: true, author: "me" }),
        pull(projectId, 11, { reviewRequested: true }),
        pull(projectId, 12, { mine: true, draft: true, author: "me" }),
        pull(projectId, 13),
      ],
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);

  assert.deepEqual(
    items.map((item) => item.number),
    [12, 11, 10],
  );
  assert.equal(items.find((item) => item.number === 12)?.draft, true);
  assert.equal(items.find((item) => item.number === 11)?.mine, false);
  assert.equal(items.find((item) => item.number === 11)?.reviewRequested, true);
  for (const item of items) assert.equal(item.state, "open");
});

// When the open list already read a pull request's detail, head CI and review
// in the same request (GitHub's GraphQL list), nothing is read per pull request.
test("an annotation from the open list replaces the per-pull-request reads", async () => {
  const projectId = "annotated";
  const perRequest = vi.fn(async () => {
    throw new Error("per-pull-request read must not run");
  });
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 20, { mine: true, author: "me" }),
      ],
      openPullRequestAnnotation: (number: number) =>
        number === 20
          ? {
              detail: detail(20, { mergeable: false, headSha: "c".repeat(40) }),
              ci: { state: "failure" as const, total: 2 },
              review: { changesRequested: true },
            }
          : undefined,
      pullRequestDetail: perRequest,
      ciStatus: perRequest,
      pullRequestReview: perRequest,
    }),
  });

  const [item] = await pullRequestInventory([mainRow(projectId)]);

  assert.equal(perRequest.mock.calls.length, 0);
  assert.equal(item?.mergeable, false);
  assert.equal(item?.headSha, "c".repeat(40));
  assert.deepEqual(item?.ci, { state: "failure", total: 2 });
  assert.deepEqual(item?.review, { changesRequested: true });
});

// A review bot fails its own check while its "changes requested" review
// stands. Listed or read per pull request, that is "Review", not "CI failed".
test("a review bot's failing check is left out of CI", async () => {
  const projectId = "review-gate";
  const gated = {
    state: "failure" as const,
    total: 2,
    failedApps: ["cl-percy"],
    besideFailures: { state: "success" as const },
  };
  const review = {
    changesRequested: true,
    changesRequestedByApps: ["cl-percy"],
  };
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 21, { mine: true }),
        pull(projectId, 22, { mine: true }),
      ],
      openPullRequestAnnotation: (number: number) =>
        number === 21 ? { detail: detail(21), ci: gated, review } : undefined,
      ciStatus: async () => gated,
      pullRequestReview: async () => review,
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);

  for (const number of [21, 22]) {
    const item = items.find((candidate) => candidate.number === number);
    assert.deepEqual(item?.ci, { state: "success", total: 2 }, `#${number}`);
    assert.deepEqual(item?.review, review, `#${number}`);
  }
});

test("a list entry's review stays paired with its viewer evidence despite newer annotations", async () => {
  const projectId = "paired-review";
  const number = 23;
  const row = spawnedRow(projectId, "wt-paired-review", `feature-${number}`);
  const entry = {
    ...githubPull(projectId, number, { mine: true }),
    review: { changesRequested: false },
    viewerReview: { login: "me", latest: null, standing: null },
  };
  const newerReview = { changesRequested: true };
  const projectedReview = vi.fn(async () => newerReview);
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () => [entry],
      openPullRequestAnnotation: () => ({
        detail: detail(number, { headSha: "c".repeat(40) }),
        ci: { state: "success", total: 1 },
        review: newerReview,
      }),
    }),
    [row.path]: githubProvider(projectId, {
      findPullRequestForBranch: async () => ({
        number,
        url: entry.url,
        title: entry.title,
        state: "open",
      }),
      pullRequestReview: projectedReview,
    }),
  });

  const [item] = await pullRequestInventory([mainRow(projectId), row]);

  assert.equal(projectedReview.mock.calls.length, 1);
  assert.equal(item?.worktreeId, row.id);
  assert.equal(item?.headSha, "c".repeat(40));
  assert.deepEqual(item?.viewerReview, entry.viewerReview);
  assert.deepEqual(item?.review, { changesRequested: false });
});

test.each(["annotation", "per-request reads"] as const)(
  "the list review gates CI from %s",
  async (source) => {
    const projectId = `paired-ci-${source === "annotation" ? "annotated" : "direct"}`;
    const number = 24;
    const ci = {
      state: "failure" as const,
      total: 2,
      failedApps: ["cl-percy"],
      besideFailures: { state: "success" as const },
    };
    const review = {
      changesRequested: true,
      changesRequestedByApps: ["cl-percy"],
    };
    const otherReview = { changesRequested: true };
    const entry = {
      ...githubPull(projectId, number, { mine: true }),
      review,
      viewerReview: { login: "me", latest: null, standing: null },
    };
    const ciStatus = vi.fn(async () => ci);
    const pullRequestReview = vi.fn(async () => otherReview);
    serveProviders({
      [mainPath(projectId)]: githubProvider(projectId, {
        listOpenPullRequests: async () => [entry],
        ...(source === "annotation"
          ? {
              openPullRequestAnnotation: () => ({
                detail: detail(number),
                ci,
                review: otherReview,
              }),
            }
          : {}),
        ciStatus,
        pullRequestReview,
      }),
    });

    const [item] = await pullRequestInventory([mainRow(projectId)]);

    assert.equal(ciStatus.mock.calls.length, source === "annotation" ? 0 : 1);
    assert.deepEqual(item?.ci, { state: "success", total: 2 });
    assert.deepEqual(item?.review, review);
    assert.equal(pullRequestReview.mock.calls.length, 0);
  },
);

// A merged pull request is inventoried for the checkout it leaves behind: it
// stays visible exactly as long as that worktree does.
test("a merged pull request is listed while its worktree exists", async () => {
  const projectId = "cleanup";
  const row = spawnedRow(projectId, "wt-cleanup", "feature-merged");
  serveProviders({
    [mainPath(projectId)]: provider(projectId),
    [row.path]: provider(projectId, {
      findPullRequestForBranch: async () => ({
        number: 20,
        url: pullUrl(projectId, 20),
        title: "Merged work",
        state: "merged",
      }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId), row]);

  assert.deepEqual(
    items.map((item) => [item.number, item.state, item.worktreeId]),
    [[20, "merged", row.id]],
  );
  const [item] = items;
  assert.equal(item?.headBranch, "feature-merged");
  assert.equal(item?.baseBranch, "main");
  // Nothing left to merge or review, so nothing is claimed about either.
  assert.equal(item?.mergeable, undefined);
  assert.equal(item?.review, undefined);
  assert.equal(item?.capabilities, undefined);
  // The open-PR list is the only thing that can state authorship.
  assert.equal(item?.mine, false);
});

// Without a local worktree there is nothing to clean up, so a merged pull
// request is simply gone: a removed row does not resurrect it.
test("a merged pull request without an active worktree is excluded", async () => {
  const projectId = "no-cleanup";
  const row = spawnedRow(projectId, "wt-removed", "feature-gone", "removed");
  serveProviders({
    [mainPath(projectId)]: provider(projectId),
    [row.path]: provider(projectId, {
      findPullRequestForBranch: async () => ({
        number: 21,
        url: pullUrl(projectId, 21),
        title: "Merged and cleaned",
        state: "merged",
      }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId), row]);

  assert.deepEqual(items, []);
});

// The 15 s branch projection is fresher than the 60 s list, so a pull request
// both of them describe is inventoried ONCE, in the state that read reports.
test("a terminal branch projection supersedes the open list entry", async () => {
  const projectId = "terminal-wins";
  const row = spawnedRow(projectId, "wt-terminal-wins", "feature-22");
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 22, { mine: true, author: "me" }),
      ],
    }),
    [row.path]: provider(projectId, {
      findPullRequestForBranch: async () => ({
        number: 22,
        url: pullUrl(projectId, 22),
        title: "Pull 22",
        state: "merged",
      }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId), row]);

  assert.deepEqual(
    items.map((item) => [item.number, item.state]),
    [[22, "merged"]],
  );
  // The list entry is this same pull request, so its authorship is kept.
  assert.equal(items[0]?.mine, true);
  assert.equal(items[0]?.author, "me");
  assert.equal(items[0]?.worktreeId, row.id);
});

// The synthetic main record is the base branch, not a pull request: it is never
// inventoried and never joined as a worktree, whatever its branch is called.
test("the synthetic main record is never inventoried or joined", async () => {
  const projectId = "main-only";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 23, { mine: true, headBranch: "main" }),
      ],
      // Were a main record ever asked for its branch, this would become an item.
      findPullRequestForBranch: async () => ({
        number: 24,
        url: pullUrl(projectId, 24),
        title: "Merged base",
        state: "merged",
      }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);

  assert.deepEqual(
    items.map((item) => item.number),
    [23],
  );
  assert.equal(items[0]?.worktreeId, undefined);
});

/* --------------------------- repository identity --------------------------- */

// Every repository numbers its pull requests from 1, so #7 in two of them is
// ordinary: a card in one repository must not lend its session to the other.
test("same-number pull requests in two repositories join separately", async () => {
  card("session-alpha", "alpha", 7, task("task-alpha"));
  serveProviders({
    [mainPath("alpha")]: provider("alpha", {
      listOpenPullRequests: async () => [pull("alpha", 7, { mine: true })],
    }),
    [mainPath("beta")]: provider("beta", {
      listOpenPullRequests: async () => [pull("beta", 7, { mine: true })],
    }),
  });

  const items = await pullRequestInventory([mainRow("alpha"), mainRow("beta")]);

  const alpha = items.find((item) => item.projectId === "alpha");
  const beta = items.find((item) => item.projectId === "beta");
  assert.deepEqual(alpha?.sessionIds, ["session-alpha"]);
  assert.deepEqual(alpha?.taskIds, ["task-alpha"]);
  assert.deepEqual(beta?.sessionIds, []);
  assert.deepEqual(beta?.taskIds, []);
});

// One project can publish a worktree to another repository (a `pushurl` fork).
// A merged #7 there must not suppress the open #7 of the main repository.
test("a fork's terminal pull request cannot suppress the main repo's", async () => {
  const projectId = "fork-publisher";
  const row = spawnedRow(projectId, "wt-fork", "feature-7");
  serveProviders({
    [mainPath(projectId)]: provider("upstream", {
      listOpenPullRequests: async () => [
        pull("upstream", 7, { mine: true, author: "me" }),
      ],
    }),
    [row.path]: provider("fork", {
      findPullRequestForBranch: async () => ({
        number: 7,
        url: pullUrl("fork", 7),
        title: "Fork's seventh",
        state: "merged",
      }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId), row]);

  assert.deepEqual(
    items.map((item) => [item.number, item.state, item.repoWebUrl]),
    // Same project, same number, two repositories: the repository breaks the
    // ordering tie so the list is deterministic.
    [
      [7, "merged", repoWebUrl("fork")],
      [7, "open", repoWebUrl("upstream")],
    ],
  );
  // And each one carries the repository half of its identity, which is what
  // lets a CLIENT address them apart: project + number names both.
  assert.deepEqual(
    items.map((item) => item.repositoryKey),
    ["acme/fork", "acme/upstream"],
  );
  // The merged fork pull request is the one holding the checkout; the upstream
  // pull request of the same number does not borrow it.
  assert.equal(
    items.find((item) => item.state === "open")?.worktreeId,
    undefined,
  );
  assert.equal(
    items.find((item) => item.state === "merged")?.worktreeId,
    row.id,
  );
});

/* ---------------------------------- joins ---------------------------------- */

// The client cannot make these joins: it does not know which branch a worktree
// holds, and a `/pr` card's provider identity lives only in the server's store.
test("joins carry the worktree, its sessions and Tasks, and the card's", async () => {
  const projectId = "joins";
  const row = spawnedRow(projectId, "wt-joins", "feature-30");
  linkSessionToWorktree("session-worktree", row.id);
  linkTaskToWorktree("task-worktree", row.id);
  card("session-card", projectId, 30, task("task-card"));
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 30, { mine: true })],
    }),
    [row.path]: provider(projectId),
  });

  const items = await pullRequestInventory([mainRow(projectId), row]);

  assert.equal(items.length, 1);
  assert.equal(items[0]?.worktreeId, row.id);
  assert.deepEqual(items[0]?.sessionIds, ["session-worktree", "session-card"]);
  assert.deepEqual(items[0]?.taskIds, ["task-worktree", "task-card"]);
});

// A card for a DIFFERENT pull request number must not lend its session to this
// one, and a pull request with no local checkout joins nothing.
test("a pull request without local objects joins nothing", async () => {
  const projectId = "unjoined";
  card("session-other", projectId, 41);
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 40, { mine: true })],
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);

  assert.equal(items[0]?.worktreeId, undefined);
  assert.deepEqual(items[0]?.sessionIds, []);
  assert.deepEqual(items[0]?.taskIds, []);
});

/* ------------------------------ absent = unknown --------------------------- */

// One project's outage is that project's alone; it drops out of the inventory
// (absence means unknown) and every other project still answers.
test("a project whose list cannot be read never drops another's", async () => {
  const broken = "broken";
  const healthy = "healthy";
  serveProviders({
    [mainPath(broken)]: provider(broken, {
      listOpenPullRequests: async () => {
        throw new Error("forgejo unreachable");
      },
    }),
    [mainPath(healthy)]: provider(healthy, {
      listOpenPullRequests: async () => [pull(healthy, 50, { mine: true })],
    }),
  });

  const build = await buildPullRequestInventory([
    mainRow(broken),
    mainRow(healthy),
  ]);

  assert.deepEqual(
    build.items.map((item) => [item.projectId, item.number]),
    [[healthy, 50]],
  );
  assert.deepEqual(build.projectIds, [broken, healthy]);
  assert.deepEqual(build.failedProjectIds, [broken]);
});

// The cause of a failed list reaches the user as a fixed sentence, and the log
// once per distinct cause — not on every five-minute refresh.
test("a failed list says why, and logs each distinct cause once", async () => {
  const revoked = "revoked";
  const unscoped = "unscoped";
  const limited = "limited";
  // The provider (or a proxy) echoes a credential into its answer: it may
  // reach neither the log nor the wire.
  const unauthorized = new GithubHttpError(
    401,
    "GitHub 401: Bad credentials for token ghp_echoedSecret123",
    '{"message":"Bad credentials ghp_echoedSecret123"}',
  );
  serveProviders({
    [mainPath(revoked)]: provider(revoked, {
      listOpenPullRequests: async () => {
        throw unauthorized;
      },
    }),
    [mainPath(unscoped)]: provider(unscoped, {
      listOpenPullRequests: async () => {
        throw unauthorized;
      },
    }),
    [mainPath(limited)]: provider(limited, {
      listOpenPullRequests: async () => [pull(limited, 51, { mine: true })],
      openListLimitation: () => "Team review requests are not shown.",
    }),
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const rows = [mainRow(revoked), mainRow(unscoped), mainRow(limited)];
    const build = await buildPullRequestInventory(rows);

    assert.deepEqual(build.failedProjectIds, [revoked, unscoped]);
    assert.deepEqual(build.failureReasons, [
      "GitHub rejected the token; it may have expired or been revoked.",
    ]);
    assert.deepEqual(build.limitations, [
      "Team review requests are not shown.",
    ]);
    const logged = () =>
      warn.mock.calls.filter((call) =>
        String(call[1]).includes("(GithubHttpError 401)"),
      );
    assert.equal(logged().length, 1);
    assert.match(String(logged()[0]![0]), /revoked, unscoped/);
    assert.equal(
      String(logged()[0]![1]),
      "GitHub rejected the token; it may have expired or been revoked. (GithubHttpError 401)",
    );
    assert.doesNotMatch(
      JSON.stringify([warn.mock.calls, build.failureReasons]),
      /echoedSecret/,
    );

    // The same cause on the next refresh (cached or read again) is not news.
    await buildPullRequestInventory(rows);
    invalidateProjectPullRequests();
    await buildPullRequestInventory(rows);
    assert.equal(logged().length, 1);

    // Once it clears, its return is logged again.
    serveProviders({});
    invalidateProjectPullRequests();
    await buildPullRequestInventory(rows);
    serveProviders({
      [mainPath(revoked)]: provider(revoked, {
        listOpenPullRequests: async () => {
          throw unauthorized;
        },
      }),
    });
    invalidateProjectPullRequests();
    await buildPullRequestInventory(rows);
    assert.equal(logged().length, 2);
  } finally {
    warn.mockRestore();
  }
});

// A failed CI or review read leaves its field absent rather than inventing a
// clean answer — the pull request itself is still listed.
test("failed CI and review reads leave their fields absent", async () => {
  const projectId = "partial";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 60, { mine: true })],
      ciStatus: async () => {
        throw new Error("status API down");
      },
      pullRequestReview: async () => {
        throw new Error("reviews API down");
      },
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);

  assert.equal(items.length, 1);
  assert.equal(items[0]?.ci, undefined);
  assert.equal(items[0]?.review, undefined);
  // The detail read succeeded, so what it DID answer is still there.
  assert.equal(items[0]?.headSha, "a".repeat(40));
});

// `mergeable: null` means "ask again", never "conflicting", so it has to reach
// the client as null instead of collapsing into absent-or-false.
test("mergeable null survives as null", async () => {
  const projectId = "unknown-mergeable";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 70, { mine: true })],
      pullRequestDetail: async (number: number) =>
        detail(number, { mergeable: null }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);

  assert.equal(items.length, 1);
  assert.equal(items[0]?.mergeable, null);
  assert.ok("mergeable" in items[0]!);
});

// What the repository allows travels with an open pull request, beside the CI
// of the head the provider reported and the standing review.
test("an open pull request carries CI, review and capabilities", async () => {
  const projectId = "detail";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 80, { mine: true })],
      pullRequestReview: async () => ({
        changesRequested: true,
        unresolvedThreads: 2,
      }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);

  assert.deepEqual(items[0]?.ci, { state: "success", total: 3 });
  assert.deepEqual(items[0]?.review, {
    changesRequested: true,
    unresolvedThreads: 2,
  });
  assert.deepEqual(items[0]?.capabilities, {
    defaultBranch: "main",
    mergeMethods: ["squash"],
  });
  assert.equal(items[0]?.provider, "forgejo");
  assert.equal(items[0]?.repoWebUrl, repoWebUrl(projectId));
});

// Your own review is list evidence, carried apart from the aggregate review;
// a list without it (Forgejo) leaves it absent, which is unknown.
test("an open pull request carries your review evidence from the list", async () => {
  // These providers are Forgejo: its evidence holds only for who "you" are.
  setForgejoViewerLoginForTests(() => "me");
  const projectId = "viewer-review";
  const viewerReview = {
    login: "me",
    latest: {
      id: "PRR_1",
      verdict: "changes-requested" as const,
      submittedAt: 1_000,
      commitSha: "a".repeat(40),
    },
    standing: {
      id: "PRR_1",
      verdict: "changes-requested" as const,
      submittedAt: 1_000,
      commitSha: "a".repeat(40),
    },
  };
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 90, { reviewRequested: true, viewerReview }),
        pull(projectId, 91, { reviewRequested: true }),
      ],
      pullRequestReview: async () => ({ changesRequested: true }),
    }),
  });

  const items = await pullRequestInventory([mainRow(projectId)]);
  const byNumber = new Map(items.map((item) => [item.number, item]));

  assert.deepEqual(byNumber.get(90)?.viewerReview, viewerReview);
  assert.deepEqual(byNumber.get(90)?.review, { changesRequested: true });
  assert.equal("viewerReview" in byNumber.get(91)!, false);
});

/* ---------------------------- reads: cache + retry ------------------------- */

// Only ANSWERS are cached, and each read is cached on its own: a CI outage is
// retried on the next build while the detail that answered is not asked again.
test("a failed read is retried while the answered one stays cached", async () => {
  const projectId = "retry";
  let ciCalls = 0;
  const pullRequestDetail = vi.fn(async (number: number) => detail(number));
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 90, { mine: true })],
      pullRequestDetail,
      ciStatus: async () => {
        ciCalls += 1;
        if (ciCalls === 1) throw new Error("status API down");
        return { state: "failure" as const, total: 1 };
      },
    }),
  });

  const first = await pullRequestInventory([mainRow(projectId)]);
  const second = await pullRequestInventory([mainRow(projectId)]);

  assert.equal(first[0]?.ci, undefined);
  assert.deepEqual(second[0]?.ci, { state: "failure", total: 1 });
  assert.equal(ciCalls, 2);
  // The detail answered the first time and stands for the cache period.
  assert.equal(pullRequestDetail.mock.calls.length, 1);
});

// Two clients polling at once are ONE provider conversation: the second build
// joins the in-flight read instead of issuing its own.
test("concurrent builds coalesce onto one detail read", async () => {
  const projectId = "coalesce";
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  const pullRequestDetail = vi.fn(async (number: number) => {
    await gate;
    return detail(number);
  });
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 91, { mine: true })],
      pullRequestDetail,
    }),
  });

  const builds = Promise.all([
    pullRequestInventory([mainRow(projectId)]),
    pullRequestInventory([mainRow(projectId)]),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  const [first, second] = await builds;

  assert.equal(pullRequestDetail.mock.calls.length, 1);
  assert.equal(first[0]?.headSha, "a".repeat(40));
  assert.equal(second[0]?.headSha, "a".repeat(40));
});

// Reusing the worktree projection's review SKIPS the read rather than caching
// an absent one, so a later build whose projection has none still reads it.
test("the review read falls back when no projection answers it", async () => {
  const projectId = "review-reuse";
  const row = spawnedRow(projectId, "wt-review-reuse", "feature-92");
  const pullRequestReview = vi.fn(async () => ({ changesRequested: true }));
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [pull(projectId, 92, { mine: true })],
      pullRequestReview,
    }),
    // The worktree's own provider answers the projection's review, which the
    // first build then reuses instead of asking the repository again.
    [row.path]: provider(projectId, {
      findPullRequestForBranch: async () => ({
        number: 92,
        url: pullUrl(projectId, 92),
        title: "Pull 92",
        state: "open",
      }),
      pullRequestReview: async () => ({ changesRequested: false }),
    }),
  });

  const withWorktree = await pullRequestInventory([mainRow(projectId), row]);
  assert.deepEqual(withWorktree[0]?.review, { changesRequested: false });
  assert.equal(pullRequestReview.mock.calls.length, 0);

  // The checkout is gone; nothing cached a review, so it is read now.
  const withoutWorktree = await pullRequestInventory([mainRow(projectId)]);
  assert.deepEqual(withoutWorktree[0]?.review, { changesRequested: true });
  assert.equal(pullRequestReview.mock.calls.length, 1);
});

/* ------------------------------- invalidation ------------------------------ */

// An action on a pull request is followed IMMEDIATELY by a refetch of this
// projection, and both of its sources cache for 60 s. Without dropping what
// they remember about that pull request, the refetch hands the surface back the
// pull request the action just merged — still open.
test("invalidating one pull request lets the next read see the merge", async () => {
  const projectId = "invalidate";
  let open = true;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () =>
        open ? [pull(projectId, 30, { mine: true, author: "me" })] : [],
    }),
  });

  const before = await pullRequestInventory([mainRow(projectId)]);
  assert.deepEqual(
    before.map((item) => [item.number, item.state]),
    [[30, "open"]],
  );

  // The merge lands: the repository no longer lists it.
  open = false;
  // Without invalidation the 60 s list still describes it as open — which is
  // exactly the stale answer an action's own refetch would receive.
  assert.equal(
    (await pullRequestInventory([mainRow(projectId)]))[0]?.state,
    "open",
  );

  invalidateProjectPullRequests(projectId);
  invalidatePullRequestInventoryReads(`forgejo#acme/${projectId}#30`);

  assert.deepEqual(await pullRequestInventory([mainRow(projectId)]), []);
});

// A read that STARTED before the invalidation describes the repository from
// before the merge. It may still answer its own caller, but writing it into the
// cache afterwards would repopulate exactly what the action just dropped.
test("a list read in flight when the invalidation lands never repopulates the cache", async () => {
  const projectId = "generation";
  let release = () => undefined as void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => {
        calls += 1;
        if (calls === 1) {
          await gate;
          return [pull(projectId, 31, { mine: true, author: "me" })];
        }
        return [];
      },
    }),
  });

  const inFlight = pullRequestInventory([mainRow(projectId)]);
  // The merge happens while that read is still out.
  invalidateProjectPullRequests(projectId);
  release();
  assert.equal((await inFlight)[0]?.number, 31);

  // The next read must ask the provider again rather than be served the answer
  // the in-flight read carried.
  assert.deepEqual(await pullRequestInventory([mainRow(projectId)]), []);
  assert.equal(calls, 2);
});

/* --------------------------------- follows --------------------------------- */

// A follow keeps the pull requests you were asked to review, or reviewed, after
// the provider's list stops naming them (`pullRequestFollows.ts`).

const myReview = {
  login: "me",
  latest: {
    id: "R1",
    verdict: "changes-requested" as const,
    submittedAt: 100,
    commitSha: "a".repeat(40),
  },
};

/** Rebuild as a later sync would: the 60 s list and per-PR reads expired. */
async function rebuild(projectId: string) {
  invalidateProjectPullRequests(projectId);
  resetPullRequestInventoryCacheForTests();
  return buildPullRequestInventory([mainRow(projectId)]);
}

test("a PR you reviewed is followed even after the request is gone", async () => {
  // These providers are Forgejo: its evidence holds only for who "you" are.
  setForgejoViewerLoginForTests(() => "me");
  const projectId = "follow-start";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 40, { viewerReview: myReview }),
        pull(projectId, 41, { reviewRequested: true }),
        pull(projectId, 42),
      ],
    }),
  });

  const { items } = await buildPullRequestInventory([mainRow(projectId)]);

  assert.deepEqual(
    items.map((item) => [item.number, item.followed?.reasons]),
    [
      [41, ["review-requested"]],
      [40, ["reviewed"]],
    ],
  );
  assert.ok(items.every((item) => !item.followed?.unlisted && !item.stale));
  assert.equal(listPullRequestFollows().length, 2);
});

test("Forgejo review evidence selects, follows and is served only for the login proven now", async () => {
  const projectId = "forgejo-viewer";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 60, { viewerReview: myReview }),
      ],
    }),
  });

  // Unproven, or another account: the evidence proves nothing about you, so
  // nothing selects the pull request and no follow starts.
  for (const login of [null, "alex"]) {
    setForgejoViewerLoginForTests(() => login);
    const { items } = await rebuild(projectId);
    assert.deepEqual(items, []);
    assert.equal(listPullRequestFollows().length, 0);
  }

  // Proven as you (logins compare case-insensitively): the item carries your
  // evidence and a follow starts on it.
  setForgejoViewerLoginForTests(() => "ME");
  const { items } = await rebuild(projectId);
  assert.equal(items.length, 1);
  assert.deepEqual(items[0]?.viewerReview, myReview);
  assert.deepEqual(items[0]?.followed?.reasons, ["reviewed"]);
  assert.equal(listPullRequestFollows().length, 1);

  // Served under whoever "you" are when it is read.
  const answerAs = (login: string | null) =>
    pullRequestInventoryResponse(
      {
        version: 1,
        builtAt: 1,
        projects: { [projectId]: { items, fetchedAt: 1 } },
      },
      () => null,
      () => login,
    ).items[0];
  assert.deepEqual(answerAs("me")?.viewerReview, myReview);
  assert.equal(answerAs("alex")?.viewerReview, undefined);
  assert.equal(answerAs(null)?.viewerReview, undefined);
});

test("a followed PR missing from the list is rechecked, not dropped or closed", async () => {
  const projectId = "follow-recheck";
  let listed = true;
  const rechecked: number[][] = [];
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () =>
        listed ? [pull(projectId, 43, { reviewRequested: true })] : [],
      readPullRequests: async (numbers: number[]) => {
        rechecked.push(numbers);
        return new Map(
          numbers.map((number) => [
            number,
            {
              state: "open" as const,
              pull: pull(projectId, number, { viewerReview: myReview }),
            },
          ]),
        );
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  listed = false;

  const { items } = await rebuild(projectId);

  assert.deepEqual(rechecked, [[43]]);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item?.number, 43);
  assert.equal(item?.state, "open");
  assert.equal(item?.reviewRequested, false);
  assert.deepEqual(item?.followed?.reasons, ["review-requested", "reviewed"]);
  assert.equal(item?.followed?.unlisted, true);
  assert.equal(item?.stale, undefined);
  // The ordinary open annotations still apply: head, CI, capabilities.
  assert.equal(item?.headSha, "a".repeat(40));
  assert.equal(item?.ci?.state, "success");
  assert.deepEqual(item?.viewerReview, myReview);
  assert.ok(item?.capabilities);
});

test("a PR both listed and followed appears once, without a recheck", async () => {
  const projectId = "follow-dedupe";
  let rechecks = 0;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 44, { reviewRequested: true, viewerReview: myReview }),
      ],
      readPullRequests: async () => {
        rechecks += 1;
        return new Map();
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  const { items } = await rebuild(projectId);
  assert.deepEqual(
    items.map((item) => item.number),
    [44],
  );
  assert.equal(rechecks, 0);
});

test("a confirmed merge or close retires the follow", async () => {
  const projectId = "follow-retire";
  let listed = true;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () =>
        listed
          ? [
              pull(projectId, 45, { reviewRequested: true }),
              pull(projectId, 46, { reviewRequested: true }),
            ]
          : [],
      readPullRequests: async (numbers: number[]) =>
        new Map(
          numbers.map((number) => [
            number,
            {
              state: number === 45 ? ("merged" as const) : ("closed" as const),
              pull: pull(projectId, number),
            },
          ]),
        ),
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  listed = false;

  const { items } = await rebuild(projectId);

  assert.deepEqual(items, []);
  assert.deepEqual(listPullRequestFollows(), []);
});

test("a failed recheck keeps the follow and shows it stale with its age", async () => {
  // These providers are Forgejo: its evidence holds only for who "you" are.
  setForgejoViewerLoginForTests(() => "me");
  const projectId = "follow-stale";
  let listed = true;
  let failing = true;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () =>
        listed
          ? [
              pull(projectId, 47, {
                reviewRequested: true,
                viewerReview: myReview,
              }),
            ]
          : [],
      readPullRequests: async (numbers: number[]) => {
        if (failing) throw new Error("GitHub is down");
        return new Map(
          numbers.map((number) => [
            number,
            { state: "open" as const, pull: pull(projectId, number) },
          ]),
        );
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  const observedAt = listPullRequestFollows()[0]!.observedAt;
  listed = false;

  const { items } = await rebuild(projectId);

  assert.equal(items.length, 1);
  const [item] = items;
  assert.deepEqual(item?.stale, { observedAt, reason: "failed" });
  assert.equal(item?.followed?.unlisted, true);
  assert.equal(item?.title, "Pull 47");
  assert.equal(item?.headSha, "a".repeat(40));
  assert.deepEqual(item?.viewerReview, myReview);
  // Nothing to merge on: last-known facts carry no CI, mergeability or
  // capabilities.
  assert.equal(item?.ci, undefined);
  assert.equal("mergeable" in item!, false);
  assert.equal(item?.capabilities, undefined);
  assert.equal(listPullRequestFollows().length, 1);

  failing = false;
  const recovered = await rebuild(projectId);
  assert.equal(recovered.items[0]?.stale, undefined);
  assert.equal(recovered.items[0]?.followed?.unlisted, true);
});

test("a provider without direct reads shows the follow as unavailable", async () => {
  const projectId = "follow-unavailable";
  let listed = true;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () =>
        listed ? [pull(projectId, 48, { reviewRequested: true })] : [],
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  listed = false;
  const { items } = await rebuild(projectId);
  assert.equal(items[0]?.stale?.reason, "unavailable");
});

test("a list that failed proves nothing: no recheck, the project keeps its snapshot", async () => {
  const projectId = "follow-list-failed";
  let failing = false;
  let rechecks = 0;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => {
        if (failing) throw new Error("timeout");
        return [pull(projectId, 49, { reviewRequested: true })];
      },
      readPullRequests: async () => {
        rechecks += 1;
        return new Map();
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  failing = true;
  const build = await rebuild(projectId);
  assert.deepEqual(build.failedProjectIds, [projectId]);
  assert.equal(rechecks, 0);
  assert.equal(listPullRequestFollows().length, 1);
});

test("an unfollowed PR leaves once the list stops naming it", async () => {
  const projectId = "follow-unfollow";
  let listed = true;
  let rechecks = 0;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () =>
        listed ? [pull(projectId, 50, { viewerReview: myReview })] : [],
      readPullRequests: async () => {
        rechecks += 1;
        return new Map();
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  unfollowPullRequest(
    {
      projectId,
      provider: "forgejo",
      repositoryKey: `acme/${projectId}`,
      number: 50,
    },
    undefined,
  );

  // Listed for nobody but the old review: no longer selected.
  assert.deepEqual((await rebuild(projectId)).items, []);
  listed = false;
  assert.deepEqual((await rebuild(projectId)).items, []);
  assert.equal(rechecks, 0);
});

test("a terminal branch projection retires the follow too", async () => {
  const projectId = "follow-terminal-branch";
  let merged = false;
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () =>
        merged ? [] : [pull(projectId, 51, { reviewRequested: true })],
      findPullRequestForBranch: async () =>
        merged
          ? {
              number: 51,
              url: pullUrl(projectId, 51),
              title: "Pull 51",
              state: "merged",
            }
          : null,
    }),
    "/worktrees/wt-51": provider(projectId, {
      findPullRequestForBranch: async () =>
        merged
          ? {
              number: 51,
              url: pullUrl(projectId, 51),
              title: "Pull 51",
              state: "merged",
            }
          : null,
    }),
  });
  const rows = [
    mainRow(projectId),
    spawnedRow(projectId, "wt-51", "feature-51"),
  ];
  await buildPullRequestInventory(rows);
  assert.equal(listPullRequestFollows().length, 1);
  merged = true;
  invalidateProjectPullRequests(projectId);
  invalidateWorktreeHosting("wt-51");
  resetPullRequestInventoryCacheForTests();
  const { items } = await buildPullRequestInventory(rows);
  assert.deepEqual(
    items.map((item) => [item.number, item.state]),
    [[51, "merged"]],
  );
  assert.deepEqual(listPullRequestFollows(), []);
});

test.each([
  { batch: false, unknown: true },
  { batch: true, unknown: true },
  { batch: false, unknown: false },
  { batch: true, unknown: false },
])(
  "inventory sync and reload (batch=$batch, unrecognized lifecycle=$unknown)",
  async ({ batch, unknown }) => {
    const p = "retained-lifecycle";
    const q = "unrelated-lifecycle";
    const a = spawnedRow(p, `lifecycle-a-${batch}-${unknown}`, "feature-1");
    const b = spawnedRow(p, `lifecycle-b-${batch}-${unknown}`, "feature-2");
    const c = spawnedRow(q, `lifecycle-c-${batch}-${unknown}`, "feature-5");
    const rows = [mainRow(p), a, b, mainRow(q), c];
    const cached = (
      projectId: string,
      number: number,
      state: PullRequestInventoryItem["state"],
      worktreeId?: string,
    ): PullRequestInventoryItem => ({
      ...pull(projectId, number, { mine: true }),
      projectId,
      provider: "forgejo",
      repositoryKey: `acme/${projectId}`,
      repoWebUrl: repoWebUrl(projectId),
      state,
      ...(worktreeId ? { worktreeId } : {}),
      sessionIds: [],
      taskIds: [],
    });
    const seeded = [
      cached(p, 1, "merged", a.id),
      cached(p, 3, "open", a.id),
      cached(p, 2, "closed", b.id),
      cached(p, 4, "open"),
    ];
    const terminal = (
      projectId: string,
      number: number,
      state: "closed" | "merged",
    ) => ({
      number,
      url: pullUrl(projectId, number),
      title: `Pull ${number}`,
      state,
    });
    const recheck = vi.fn(async (_numbers: number[]) => new Map());
    const outage = new Error("HTTP 502");
    const refusal = unknown
      ? new PullRequestStateUnknownError(
          batch ? { branches: [a.branch], cause: outage } : { number: 1 },
        )
      : outage;
    let recovered = false;
    const perRow = provider(p, {
      findPullRequestForBranch: async (branch) => {
        if (branch === b.branch) return terminal(p, 2, "closed");
        if (recovered) return terminal(p, 1, "merged");
        throw refusal;
      },
    });
    const batchProvider = provider(p, {
      branchStatuses: async () => {
        throw refusal;
      },
    });
    serveProviders({
      [mainPath(p)]: provider(p, {
        listOpenPullRequests: async () =>
          [3, 4].map((number) => pull(p, number, { mine: true })),
        readPullRequests: recheck,
      }),
      [a.path]: batch ? batchProvider : perRow,
      [b.path]: batch ? batchProvider : perRow,
      [mainPath(q)]: provider(q),
      [c.path]: provider(q, {
        findPullRequestForBranch: async () => terminal(q, 5, "merged"),
      }),
    });
    const expireReads = () => {
      for (const row of rows) invalidateWorktreeHosting(row.id);
      invalidateProjectPullRequests();
      resetPullRequestInventoryCacheForTests();
    };
    const hasFollow = () =>
      listPullRequestFollows().some(
        (follow) => follow.projectId === p && follow.number === 1,
      );
    let now = 200;
    setForgejoViewerLoginForTests(() => "me");
    setPullRequestInventorySyncOperationsForTests({
      build: (current) => buildPullRequestInventory(rows, { current }),
      read: readPullRequestInventorySnapshot,
      write: writePullRequestInventorySnapshot,
      now: () => now,
    });
    try {
      writePullRequestInventorySnapshot({
        version: 1,
        builtAt: 100,
        projects: {
          [p]: { items: seeded, fetchedAt: 100 },
          [q]: { items: [cached(q, 5, "merged", c.id)], fetchedAt: 100 },
        },
      });
      observePullRequestFollows([
        {
          identity: {
            projectId: p,
            provider: "forgejo",
            repositoryKey: `acme/${p}`,
            number: 1,
          },
          repoWebUrl: repoWebUrl(p),
          // Forgejo follows use the unbound account key.
          viewer: undefined,
          at: 100,
          pull: {
            ...cached(p, 1, "open"),
            mine: false,
            reviewRequested: true,
            viewerReview: myReview,
          },
        },
      ]);
      assert.equal(hasFollow(), true);

      const answer = await refreshPullRequestInventorySnapshot();
      assert.equal(answer.sync.failed, true);
      assert.deepEqual(
        recheck.mock.calls.map(([numbers]) => numbers),
        [[1]],
      );
      const stored = readPullRequestInventorySnapshot();
      assert.deepEqual(stored?.projects[p], {
        items: unknown ? seeded.slice(1) : seeded,
        fetchedAt: 100,
      });
      assert.equal(stored?.projects[q]?.fetchedAt, 200);
      assert.deepEqual(
        stored?.projects[q]?.items.map((item) => [
          item.number,
          item.state,
          item.worktreeId,
        ]),
        [[5, "merged", c.id]],
      );
      assert.equal(hasFollow(), true);

      unloadPullRequestInventorySnapshotForTests();
      unloadPullRequestFollowsForTests();
      assert.deepEqual(readPullRequestInventorySnapshot(), stored);
      assert.equal(hasFollow(), true);
      assert.deepEqual(
        readPullRequestInventory()
          .items.map((item) => item.number)
          .sort(),
        unknown ? [2, 3, 4, 5] : [1, 2, 3, 4, 5],
      );

      if (!batch && unknown) {
        expireReads();
        recovered = true;
        now = 300;
        const recovery = await refreshPullRequestInventorySnapshot();
        assert.equal(recovery.sync.failed, false);
        assert.equal(
          readPullRequestInventorySnapshot()?.projects[p]?.fetchedAt,
          300,
        );
        const merged = recovery.items.find(
          (item) => item.projectId === p && item.number === 1,
        );
        assert.equal(merged?.state, "merged");
        assert.equal(merged?.worktreeId, a.id);
        assert.equal(hasFollow(), false);
      }
    } finally {
      expireReads();
      resetPullRequestInventorySyncForTests();
      resetPullRequestInventorySnapshotForTests();
    }
  },
);

/* ------------------- follows: bound to the current GitHub viewer ------------------ */

// "You" on GitHub are the login `currentGithubViewerLogin` proves NOW — the same
// source the snapshot answer binds your review evidence to.

function githubProvider(
  repo: string,
  overrides: Partial<GitHostingProvider> = {},
): GitHostingProvider {
  return provider(repo, {
    kind: "github",
    repository: { host: "github.com", owner: "acme", repo },
    repoWebUrl: `https://github.com/acme/${repo}`,
    ...overrides,
  } as Partial<GitHostingProvider>);
}

function githubPull(
  repo: string,
  number: number,
  overrides: Partial<HostedPullRequest> = {},
): HostedPullRequest {
  return pull(repo, number, {
    url: `https://github.com/acme/${repo}/pull/${number}`,
    ...overrides,
  });
}

test("GitHub follows belong to the current viewer: dormant for another login or none", async () => {
  const projectId = "follow-gh-viewer";
  let viewer: string | null = "Me";
  setFollowViewerLoginForTests(() => viewer);
  let listed = true;
  const rechecked: number[][] = [];
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () =>
        listed
          ? [
              githubPull(projectId, 60, { viewerReview: myReview }),
              githubPull(projectId, 61, {
                reviewRequested: true,
                viewerReview: { login: "me", latest: null },
              }),
            ]
          : [],
      readPullRequests: async (numbers: number[]) => {
        rechecked.push(numbers);
        return new Map(
          numbers.map((number) => [
            number,
            {
              state: "open" as const,
              pull: githubPull(projectId, number, { viewerReview: myReview }),
            },
          ]),
        );
      },
    }),
  });

  const first = await buildPullRequestInventory([mainRow(projectId)]);
  assert.deepEqual(
    first.items.map((item) => [item.number, item.followed?.reasons]).sort(),
    [
      [60, ["reviewed"]],
      [61, ["review-requested"]],
    ],
  );
  assert.deepEqual(
    listPullRequestFollows().map((follow) => follow.account),
    ["me", "me"],
  );

  // A replaced token: the list was read as "me", but "you" are "bob" now.
  viewer = "bob";
  const other = await rebuild(projectId);
  // Still requested of the reader, so listed — but not followed, and the
  // review-only one is not shown at all.
  assert.deepEqual(
    other.items.map((item) => [item.number, item.followed]),
    [[61, undefined]],
  );
  // No login proven yet: dormant too, and nothing is rechecked.
  viewer = null;
  listed = false;
  const unproven = await rebuild(projectId);
  assert.deepEqual(unproven.items, []);
  assert.deepEqual(rechecked, []);
  assert.deepEqual(
    listPullRequestFollows().map((follow) => [follow.number, follow.account]),
    [
      [60, "me"],
      [61, "me"],
    ],
  );

  // "You" again: the follows wake, rechecked because the list no longer names them.
  viewer = "me";
  const back = await rebuild(projectId);
  assert.deepEqual(rechecked, [[60, 61]]);
  assert.ok(back.items.every((item) => item.followed?.unlisted));
});

test("follow-derived items pass through the same viewer-review binding", async () => {
  const projectId = "follow-gh-bind";
  setFollowViewerLoginForTests(() => "me");
  let listed = true;
  let answer: "fail" | "as-me" | "as-someone-else" = "fail";
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () =>
        listed ? [githubPull(projectId, 62, { viewerReview: myReview })] : [],
      readPullRequests: async (numbers: number[]) => {
        if (answer === "fail") throw new Error("GitHub is down");
        const login = answer === "as-me" ? "me" : "someone-else";
        return new Map(
          numbers.map((number) => [
            number,
            {
              state: "open" as const,
              pull: githubPull(projectId, number, {
                viewerReview: { ...myReview, login },
              }),
            },
          ]),
        );
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  listed = false;
  const answerAs = (items: PullRequestInventoryItem[], login: string | null) =>
    pullRequestInventoryResponse(
      {
        version: 1,
        builtAt: 1,
        projects: { [projectId]: { items, fetchedAt: 1 } },
      },
      () => login,
    ).items;

  // A last-known item carries the record's evidence, and the answer binds it.
  const stale = (await rebuild(projectId)).items;
  assert.equal(stale[0]?.stale?.reason, "failed");
  assert.deepEqual(answerAs(stale, "me")[0]?.viewerReview, myReview);
  assert.equal(answerAs(stale, "bob")[0]?.viewerReview, undefined);
  assert.equal(answerAs(stale, null)[0]?.viewerReview, undefined);

  // A re-read open item is bound the same way.
  answer = "as-me";
  const unlisted = (await rebuild(projectId)).items;
  assert.equal(unlisted[0]?.followed?.unlisted, true);
  assert.deepEqual(answerAs(unlisted, "me")[0]?.viewerReview, myReview);
  assert.equal(answerAs(unlisted, "bob")[0]?.viewerReview, undefined);

  // A re-read answered as someone else proves nothing about you: last-known,
  // and the record is not rewritten with their evidence.
  answer = "as-someone-else";
  invalidateFollowRechecks();
  const foreign = (await rebuild(projectId)).items;
  assert.equal(foreign[0]?.stale?.reason, "skipped");
  assert.equal(listPullRequestFollows()[0]?.viewerReview?.login, "me");
});

/* ------------------------- A2-fix-1 regressions ------------------------- */

test("A2-F1: a served snapshot shows follows only to the account that owns them", async () => {
  const projectId = "follow-gh-serve";
  setFollowViewerLoginForTests(() => "me");
  let listed = true;
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () =>
        listed
          ? [
              githubPull(projectId, 70, { viewerReview: myReview }),
              githubPull(projectId, 71, {
                reviewRequested: true,
                viewerReview: { login: "me", latest: null },
              }),
            ]
          : [githubPull(projectId, 71, { reviewRequested: true })],
      readPullRequests: async () => {
        throw new Error("GitHub is down");
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  listed = false;
  // #70 is now last-known (stale, unlisted); #71 is still listed for review.
  const { items } = await rebuild(projectId);
  const answerAs = (login: string | null) =>
    pullRequestInventoryResponse(
      {
        version: 1,
        builtAt: 1,
        projects: { [projectId]: { items, fetchedAt: 1 } },
      },
      () => login,
    ).items.map((item) => [item.number, item.followed?.reasons ?? null]);

  assert.deepEqual(answerAs("me"), [
    [71, ["review-requested"]],
    [70, ["reviewed"]],
  ]);
  // Another account, or none proven: the follow-only item is not served at
  // all, and the listed one loses its follow marker.
  assert.deepEqual(answerAs("bob"), [[71, null]]);
  assert.deepEqual(answerAs(null), [[71, null]]);
});

test("selection binding preserves follow membership and the current account's stale request", async () => {
  const projectId = "follow-gh-selection";
  setFollowViewerLoginForTests(() => "alice");
  let firstList = true;
  const requested = (number: number) =>
    githubPull(projectId, number, {
      reviewRequested: true,
      viewerReview: { login: "alice", latest: null },
    });
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () =>
        firstList ? [requested(74), requested(75)] : [requested(75)],
      readPullRequests: async () => {
        throw new Error("GitHub is down");
      },
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  firstList = false;
  const { items } = await rebuild(projectId);
  const snapshot = {
    version: 1 as const,
    builtAt: 1,
    projects: { [projectId]: { items, fetchedAt: 1 } },
  };
  const alice = pullRequestInventoryResponse(snapshot, () => "alice").items;
  const stale = alice.find((item) => item.number === 74);
  assert.equal(stale?.stale?.reason, "failed");
  assert.equal(stale?.reviewRequested, true);

  const identities = (rows: PullRequestInventoryItem[]) =>
    rows.map((item) => [
      item.projectId,
      item.provider,
      item.repositoryKey,
      item.number,
    ]);
  for (const login of ["bob", null]) {
    const viewer = () => login;
    const served = pullRequestInventoryResponse(snapshot, viewer).items;
    assert.deepEqual(
      identities(served),
      identities(bindFollowsToViewer(items, viewer)),
    );
    assert.deepEqual(
      served.map((item) => [item.number, item.reviewRequested]),
      [[75, false]],
    );
  }
});

test("A2-F4: a build that is no longer current writes nothing to the follow store", async () => {
  const projectId = "follow-obsolete";
  serveProviders({
    [mainPath(projectId)]: provider(projectId, {
      listOpenPullRequests: async () => [
        pull(projectId, 72, { reviewRequested: true }),
      ],
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)], {
    current: () => false,
  });
  assert.deepEqual(listPullRequestFollows(), []);
  await rebuild(projectId);
  assert.equal(listPullRequestFollows().length, 1);
});

test("A2-N1: a follow's age is the provider read time, not the record time", async () => {
  const projectId = "follow-read-time";
  vi.useFakeTimers({ now: 10_000, toFake: ["Date"] });
  try {
    serveProviders({
      [mainPath(projectId)]: provider(projectId, {
        listOpenPullRequests: async () => {
          const listed = [pull(projectId, 73, { reviewRequested: true })];
          // The list answers, then the build takes a while to finish.
          vi.setSystemTime(25_000);
          return listed;
        },
      }),
    });
    await buildPullRequestInventory([mainRow(projectId)]);
    assert.equal(listPullRequestFollows()[0]?.observedAt, 10_000);
  } finally {
    vi.useRealTimers();
  }
});

/* --------------------------- A2-fix-2 regressions -------------------------- */

// A closed pull request can be reopened. Whatever read retires a follow — a
// direct re-read or a branch projection, fresh or cached — retires it only
// when the follow has seen nothing newer.

test("A2-R3: an old cached closed answer never retires a newer reopened follow", async () => {
  const projectId = "follow-reopened";
  vi.useFakeTimers({ now: 100_000, toFake: ["Date"] });
  try {
    let listed = true;
    let state: "open" | "closed" = "open";
    const rechecked: number[][] = [];
    serveProviders({
      [mainPath(projectId)]: provider(projectId, {
        listOpenPullRequests: async () =>
          listed ? [pull(projectId, 80, { reviewRequested: true })] : [],
        readPullRequests: async (numbers: number[]) => {
          rechecked.push(numbers);
          return new Map(
            numbers.map((number) => [
              number,
              { state, pull: pull(projectId, number) },
            ]),
          );
        },
      }),
    });
    const rows = [mainRow(projectId)];
    await buildPullRequestInventory(rows);
    assert.equal(listPullRequestFollows().length, 1);

    // Closed and gone from the list: the re-read confirms it and retires it.
    listed = false;
    state = "closed";
    vi.setSystemTime(110_000);
    invalidateProjectPullRequests(projectId);
    assert.deepEqual((await buildPullRequestInventory(rows)).items, []);
    assert.deepEqual(listPullRequestFollows(), []);

    // Reopened and requested again: a newer list follows it again.
    listed = true;
    state = "open";
    vi.setSystemTime(120_000);
    invalidateProjectPullRequests(projectId);
    await buildPullRequestInventory(rows);
    assert.equal(listPullRequestFollows()[0]?.since, 120_000);

    // The capped list moves on without it, well inside the re-read cache
    // period. The cached "closed" (read at 110 000) is older than the follow:
    // it is read again, and the provider now says open.
    listed = false;
    vi.setSystemTime(130_000);
    invalidateProjectPullRequests(projectId);
    const { items } = await buildPullRequestInventory(rows);
    assert.deepEqual(rechecked, [[80], [80]]);
    assert.deepEqual(
      items.map((item) => [item.number, item.state, item.followed?.unlisted]),
      [[80, "open", true]],
    );
    assert.equal(listPullRequestFollows().length, 1);
  } finally {
    vi.useRealTimers();
  }
});

test("A2-R3: a cached terminal branch projection older than the follow retires nothing", async () => {
  const projectId = "follow-reopened-branch";
  vi.useFakeTimers({ now: 200_000, toFake: ["Date"] });
  try {
    let reopened = false;
    const branchPull = () =>
      reopened
        ? null
        : {
            number: 81,
            url: pullUrl(projectId, 81),
            title: "Pull 81",
            state: "closed" as const,
          };
    serveProviders({
      [mainPath(projectId)]: provider(projectId, {
        listOpenPullRequests: async () =>
          reopened ? [pull(projectId, 81, { reviewRequested: true })] : [],
      }),
      "/worktrees/wt-81": provider(projectId, {
        findPullRequestForBranch: async () => branchPull(),
      }),
    });
    const rows = [
      mainRow(projectId),
      spawnedRow(projectId, "wt-81", "feature-81"),
    ];
    // The branch projection reads it closed at 200 000 and keeps that 15 s.
    await buildPullRequestInventory(rows);
    // Reopened and requested: the list, read at 205 000, starts a follow.
    reopened = true;
    vi.setSystemTime(205_000);
    invalidateProjectPullRequests(projectId);
    await buildPullRequestInventory(rows);
    assert.equal(listPullRequestFollows()[0]?.since, 205_000);
    // The next build still holds the 200 000 projection: it retires nothing.
    vi.setSystemTime(210_000);
    await buildPullRequestInventory(rows);
    assert.equal(listPullRequestFollows().length, 1);
    // A projection read after the follow's newest observation does retire it.
    reopened = false;
    vi.setSystemTime(230_000);
    invalidateWorktreeHosting("wt-81");
    await buildPullRequestInventory(rows);
    assert.deepEqual(listPullRequestFollows(), []);
  } finally {
    vi.useRealTimers();
  }
});

test("A2-R2: a snapshot built for one account serves the next account its own follow", async () => {
  const projectId = "follow-gh-two-accounts";
  let viewer = "alice";
  setFollowViewerLoginForTests(() => viewer);
  vi.useFakeTimers({ now: 300_000, toFake: ["Date"] });
  try {
    serveProviders({
      [mainPath(projectId)]: githubProvider(projectId, {
        listOpenPullRequests: async () => [
          viewer === "alice"
            ? githubPull(projectId, 82, {
                viewerReview: { ...myReview, login: "alice" },
              })
            : githubPull(projectId, 82, {
                reviewRequested: true,
                viewerReview: { login: "bob", latest: null },
              }),
        ],
      }),
    });
    // Alice reviewed #82; the snapshot is hers.
    const { items } = await buildPullRequestInventory([mainRow(projectId)]);
    // Bob follows #82 on a request of their own, at a later read.
    viewer = "bob";
    vi.setSystemTime(320_000);
    await rebuild(projectId);
    assert.equal(listPullRequestFollows().length, 2);

    // Serving Alice's snapshot to Bob (whose refresh failed) says why BOB
    // follows it, not that he reviewed it.
    const served = pullRequestInventoryResponse(
      {
        version: 1,
        builtAt: 1,
        projects: { [projectId]: { items, fetchedAt: 1 } },
      },
      () => "bob",
    ).items;
    assert.deepEqual(
      served.map((item) => [item.number, item.followed, item.viewerReview]),
      [[82, { since: 320_000, reasons: ["review-requested"] }, undefined]],
    );
  } finally {
    vi.useRealTimers();
  }
});

/* ------------------------------ replies to you ----------------------------- */

const replyTo = (id: string) => ({
  login: "me",
  threads: {
    replies: [
      { id, author: "alex", at: 200, url: `https://github.com/x#${id}` },
    ],
    count: 1,
  },
  comments: { replies: [], count: 0 },
});

function servedAs(
  projectId: string,
  items: PullRequestInventoryItem[],
  login: string | null,
): PullRequestInventoryItem[] {
  return pullRequestInventoryResponse(
    {
      version: 1,
      builtAt: 1,
      projects: { [projectId]: { items, fetchedAt: 1 } },
    },
    () => login,
  ).items;
}

test("replies to you are read for pull requests you review, never your own", async () => {
  const projectId = "replies-read";
  setFollowViewerLoginForTests(() => "Me");
  const asked: unknown[] = [];
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () => [
        githubPull(projectId, 80, { viewerReview: myReview }),
        githubPull(projectId, 81, {
          mine: true,
          author: "me",
          viewerReview: myReview,
        }),
        // Not reviewed, not followed: nothing of yours to reply to.
        githubPull(projectId, 82, {
          assignedToMe: true,
          viewerReview: { login: "me", latest: null },
        }),
      ],
      readViewerReplies: async (requests) => {
        asked.push(...requests);
        return new Map(
          requests.map((request) => [request.number, replyTo("r1")]),
        );
      },
    }),
  });

  const { items } = await buildPullRequestInventory([mainRow(projectId)]);

  assert.deepEqual(asked, [{ number: 80, login: "me", reviewedAt: 100 }]);
  const byNumber = new Map(items.map((item) => [item.number, item]));
  assert.deepEqual(byNumber.get(80)?.viewerReplies, replyTo("r1"));
  assert.equal(byNumber.get(81)?.viewerReplies, undefined);
  assert.equal(byNumber.get(82)?.viewerReplies, undefined);

  // Served: unread until marked on the head it stands on.
  const [served] = servedAs(projectId, [byNumber.get(80)!], "me");
  assert.equal(served?.viewerReplies?.threads.replies[0]?.seen, undefined);
  markRepliesSeen(
    {
      projectId,
      provider: "github",
      repositoryKey: served!.repositoryKey,
      number: 80,
    },
    "me",
    served!.headSha!,
    ["r1"],
  );
  const [read] = servedAs(projectId, [byNumber.get(80)!], "me");
  assert.equal(read?.viewerReplies?.threads.replies[0]?.seen, true);
});

test("a failed reply read leaves replies unknown, never none", async () => {
  const projectId = "replies-failed";
  setFollowViewerLoginForTests(() => "me");
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () => [
        githubPull(projectId, 83, { viewerReview: myReview }),
      ],
      readViewerReplies: async () => {
        throw new Error("GraphQL down");
      },
    }),
  });
  const { items } = await buildPullRequestInventory([mainRow(projectId)]);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.viewerReplies, undefined);
});

test("with no login proven, no replies are read or served", async () => {
  const projectId = "replies-unbound";
  let viewer: string | null = null;
  setFollowViewerLoginForTests(() => viewer);
  const read = vi.fn(
    async (requests: { number: number }[]) =>
      new Map(requests.map((request) => [request.number, replyTo("r1")])),
  );
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () => [
        githubPull(projectId, 84, {
          reviewRequested: true,
          viewerReview: myReview,
        }),
      ],
      readViewerReplies: read,
    }),
  });
  const unbound = await buildPullRequestInventory([mainRow(projectId)]);
  assert.equal(read.mock.calls.length, 0);
  assert.equal(unbound.items[0]?.viewerReplies, undefined);

  // Read as "me", then served while "you" are someone else or nobody.
  viewer = "me";
  const bound = await rebuild(projectId);
  assert.ok(bound.items[0]?.viewerReplies);
  assert.equal(
    servedAs(projectId, bound.items, "bob")[0]?.viewerReplies,
    undefined,
  );
  assert.equal(
    servedAs(projectId, bound.items, null)[0]?.viewerReplies,
    undefined,
  );
});

test("a retired follow takes its read replies with it", async () => {
  const projectId = "replies-retired";
  setFollowViewerLoginForTests(() => "me");
  let listed = true;
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () =>
        listed ? [githubPull(projectId, 85, { viewerReview: myReview })] : [],
      readPullRequests: async (numbers: number[]) =>
        new Map(
          numbers.map((number) => [
            number,
            {
              state: "merged" as const,
              pull: githubPull(projectId, number, { viewerReview: myReview }),
            },
          ]),
        ),
      readViewerReplies: async () => new Map(),
    }),
  });
  await buildPullRequestInventory([mainRow(projectId)]);
  const repositoryKey = `acme/${projectId}`;
  markRepliesSeen(
    { projectId, provider: "github", repositoryKey, number: 85 },
    "me",
    "a".repeat(40),
    ["r1"],
  );
  assert.equal(listRepliesSeenForTests().length, 1);
  listed = false;
  await rebuild(projectId);
  assert.equal(listPullRequestFollows().length, 0);
  assert.deepEqual(listRepliesSeenForTests(), []);
});

test("reply reads rotate: every candidate is read within ceil(n / limit) builds", async () => {
  const projectId = "replies-fair";
  setFollowViewerLoginForTests(() => "me");
  const numbers = Array.from({ length: 120 }, (_, index) => 1000 + index);
  const builds: number[][] = [];
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () =>
        numbers.map((number) =>
          githubPull(projectId, number, { viewerReview: myReview }),
        ),
      readViewerReplies: async (requests) => {
        builds.at(-1)!.push(...requests.map((request) => request.number));
        return new Map(
          requests.map((request) => [request.number, replyTo("r1")]),
        );
      },
    }),
  });
  vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
  try {
    let served = 0;
    for (let build = 0; build < 3; build += 1) {
      // The production cadence: the next build starts a sync period (and
      // the build's own time) after the last one ended.
      if (build > 0) vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
      invalidateProjectPullRequests(projectId);
      builds.push([]);
      const { items } = await buildPullRequestInventory([mainRow(projectId)]);
      served = items.filter((item) => item.viewerReplies).length;
      assert.ok(builds.at(-1)!.length <= 50, `build ${build} read too many`);
    }
    assert.deepEqual(
      [...new Set(builds.flat())].sort((a, b) => a - b),
      numbers,
    );
    // Evidence once read keeps serving until its re-read comes round.
    assert.equal(served, 120);
  } finally {
    vi.useRealTimers();
  }
});

test("reply reads rotate by last attempt: failing reads cannot starve the rest", async () => {
  const projectId = "replies-fair-failing";
  setFollowViewerLoginForTests(() => "me");
  // The first fifty in inventory order always fail; seventy after them work.
  const failing = Array.from({ length: 50 }, (_, index) => 2000 + index);
  const healthy = Array.from({ length: 70 }, (_, index) => 3000 + index);
  const read = new Set<number>();
  let perBuild = 0;
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () =>
        [...failing, ...healthy].map((number) =>
          githubPull(projectId, number, { viewerReview: myReview }),
        ),
      readViewerReplies: async (requests) => {
        perBuild += requests.length;
        if (requests.some((request) => request.number < 3000))
          throw new Error("GraphQL error on this batch");
        for (const request of requests) read.add(request.number);
        return new Map(
          requests.map((request) => [request.number, replyTo("r1")]),
        );
      },
    }),
  });
  vi.useFakeTimers({ now: 2_000_000, toFake: ["Date"] });
  try {
    for (let build = 0; build < 3; build += 1) {
      if (build > 0) vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
      invalidateProjectPullRequests(projectId);
      perBuild = 0;
      await buildPullRequestInventory([mainRow(projectId)]);
      assert.ok(perBuild <= 50, `build ${build} read ${perBuild}`);
    }
    assert.deepEqual(
      [...read].sort((a, b) => a - b),
      healthy,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("a failed re-read drops the old answer: unknown, never the last one", async () => {
  const projectId = "replies-warm-failed";
  setFollowViewerLoginForTests(() => "me");
  const none = {
    login: "me",
    threads: { replies: [], count: 0 },
    comments: { replies: [], count: 0 },
  };
  let answer: "none" | "throw" | "omit" = "none";
  serveProviders({
    [mainPath(projectId)]: githubProvider(projectId, {
      listOpenPullRequests: async () => [
        githubPull(projectId, 90, { viewerReview: myReview }),
        githubPull(projectId, 91, { viewerReview: myReview }),
      ],
      readViewerReplies: async (requests) => {
        if (answer === "throw") throw new Error("GraphQL down");
        return new Map(
          requests
            // "omit": the answer leaves #90 out.
            .filter((request) => answer !== "omit" || request.number !== 90)
            .map((request) => [request.number, none]),
        );
      },
    }),
  });
  const replies = (items: PullRequestInventoryItem[]) =>
    items
      .map((item) => [item.number, item.viewerReplies] as const)
      .sort(([a], [b]) => a - b);
  vi.useFakeTimers({ now: 3_000_000, toFake: ["Date"] });
  try {
    // Warm: complete, and empty.
    const warm = await buildPullRequestInventory([mainRow(projectId)]);
    assert.deepEqual(replies(warm.items), [
      [90, none],
      [91, none],
    ]);

    // Due but not re-read (no read this build): the older answer serves.
    answer = "throw";
    invalidateProjectPullRequests(projectId);
    const early = await buildPullRequestInventory([mainRow(projectId)]);
    assert.deepEqual(replies(early.items), [
      [90, none],
      [91, none],
    ]);

    // Re-read and failed: unknown, now and on the builds after.
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
    invalidateProjectPullRequests(projectId);
    const failed = await buildPullRequestInventory([mainRow(projectId)]);
    assert.deepEqual(replies(failed.items), [
      [90, undefined],
      [91, undefined],
    ]);
    answer = "none";
    invalidateProjectPullRequests(projectId);
    const back = await buildPullRequestInventory([mainRow(projectId)]);
    assert.deepEqual(replies(back.items), [
      [90, none],
      [91, none],
    ]);

    // A re-read that leaves one number out: that one is unknown.
    answer = "omit";
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
    invalidateProjectPullRequests(projectId);
    const omitted = await buildPullRequestInventory([mainRow(projectId)]);
    assert.deepEqual(replies(omitted.items), [
      [90, undefined],
      [91, none],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

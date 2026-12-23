import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { afterEach, test, vi } from "vitest";
import type { PullRequestInventoryItem } from "@assistant/shared";
import {
  forgetWorktreeInPullRequestInventory,
  invalidatePullRequestInventorySnapshot,
  joinWorktreeInPullRequestInventory,
  mergePullRequestInventoryBuild,
  obsoletePullRequestInventoryBuild,
  readPullRequestInventory,
  refreshPullRequestInventoryNow,
  refreshPullRequestInventorySnapshot,
  requestPullRequestInventoryRefresh,
  resetPullRequestInventorySyncForTests,
  setPullRequestInventorySyncOperationsForTests,
  startPullRequestInventorySync,
  stopPullRequestInventorySync,
  unfollowPullRequestInInventory,
  type PullRequestInventorySyncOperations,
} from "./pullRequestInventorySync.ts";
import {
  listPullRequestFollows,
  observePullRequestFollows,
  pullRequestFollowsPathForTests,
  resetPullRequestFollowsForTests,
} from "./pullRequestFollows.ts";
import {
  pullRequestInventoryResponse,
  type PullRequestInventorySnapshot,
} from "./pullRequestInventorySnapshot.ts";
import { setFollowViewerLoginForTests } from "./pullRequestInventory.ts";

function item(projectId: string, number: number): PullRequestInventoryItem {
  return {
    projectId,
    provider: "forgejo",
    repositoryKey: `acme/${projectId}`,
    repoWebUrl: `https://git.example/acme/${projectId}`,
    number,
    url: `https://git.example/acme/${projectId}/pulls/${number}`,
    title: `Pull ${number}`,
    headBranch: `feature-${number}`,
    baseBranch: "main",
    mine: true,
    reviewRequested: false,
    state: "open",
    sessionIds: [],
    taskIds: [],
  };
}

const emptyBuild = () => ({
  items: [],
  projectIds: [],
  failedProjectIds: [],
  failureReasons: [],
  limitations: [],
  unknownStateWorktreeIds: [],
});

function emptySnapshot(): PullRequestInventorySnapshot | null {
  return null;
}

afterEach(() => resetPullRequestInventorySyncForTests());

test("a refresh writes the completed provider projection", async () => {
  const write = vi.fn();
  const operations: PullRequestInventorySyncOperations = {
    build: async () => ({
      ...emptyBuild(),
      items: [item("pa", 7)],
      projectIds: ["pa"],
    }),
    read: emptySnapshot,
    write,
    now: () => 123,
  };

  setPullRequestInventorySyncOperationsForTests(operations);
  const response = await refreshPullRequestInventorySnapshot();

  assert.deepEqual(response, {
    status: "ready",
    items: [item("pa", 7)],
    fetchedAt: 123,
    sync: { automatic: false, refreshing: false, failed: false },
  });
  assert.deepEqual(write.mock.calls, [
    [
      {
        version: 1,
        builtAt: 123,
        projects: { pa: { items: [item("pa", 7)], fetchedAt: 123 } },
      },
    ],
  ]);
});

test("concurrent refresh requests share one build", async () => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const build = vi.fn(async () => {
    await gate;
    return {
      ...emptyBuild(),
      items: [item("pa", 8)],
      projectIds: ["pa"],
    };
  });
  const write = vi.fn();
  const operations: PullRequestInventorySyncOperations = {
    build,
    read: emptySnapshot,
    write,
    now: () => 456,
  };

  setPullRequestInventorySyncOperationsForTests(operations);
  const first = refreshPullRequestInventorySnapshot();
  const second = refreshPullRequestInventorySnapshot();
  release();

  assert.equal(first, second);
  await first;
  assert.equal(build.mock.calls.length, 1);
  assert.equal(write.mock.calls.length, 1);
});

test("invalidation discards an older in-flight build and rebuilds", async () => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const operations: PullRequestInventorySyncOperations = {
    async build() {
      calls += 1;
      if (calls === 1) await gate;
      return {
        ...emptyBuild(),
        items: [item("pa", calls)],
        projectIds: ["pa"],
      };
    },
    read: emptySnapshot,
    write: vi.fn(),
    now: () => 789,
  };

  setPullRequestInventorySyncOperationsForTests(operations);
  const refresh = refreshPullRequestInventorySnapshot();
  invalidatePullRequestInventorySnapshot();
  release();
  const response = await refresh;

  assert.equal(calls, 2);
  assert.deepEqual(response.items, [item("pa", 2)]);
  assert.equal(vi.mocked(operations.write).mock.calls.length, 1);
});

test("an explicit refresh supersedes an in-flight build, whatever the deployment gate says", async () => {
  // The tests run with the timer gate off: an explicit refresh still builds.
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const operations: PullRequestInventorySyncOperations = {
    async build() {
      calls += 1;
      if (calls === 1) await gate;
      return {
        ...emptyBuild(),
        items: [item("pa", calls)],
        projectIds: ["pa"],
      };
    },
    read: emptySnapshot,
    write: vi.fn(),
    now: () => 790,
  };

  setPullRequestInventorySyncOperationsForTests(operations);
  const background = refreshPullRequestInventorySnapshot();
  const explicit = refreshPullRequestInventoryNow();
  assert.equal(refreshPullRequestInventoryNow(), explicit);
  release();

  // One coalesced refresh, answered by the build that started after the click:
  // the first may have read the caches the click dropped.
  assert.equal(await explicit, await background);
  assert.equal(calls, 2);
  assert.deepEqual((await explicit).items, [item("pa", 2)]);
  assert.equal(vi.mocked(operations.write).mock.calls.length, 1);
});

test("a failed project retains its older rows while successful projects replace", () => {
  const previous: PullRequestInventorySnapshot = {
    version: 1,
    builtAt: 100,
    projects: {
      alpha: { items: [item("alpha", 1)], fetchedAt: 90 },
      beta: { items: [item("beta", 2)], fetchedAt: 100 },
      removed: { items: [item("removed", 3)], fetchedAt: 100 },
    },
  };

  const merged = mergePullRequestInventoryBuild(
    previous,
    {
      ...emptyBuild(),
      items: [item("beta", 4)],
      projectIds: ["alpha", "beta"],
      failedProjectIds: ["alpha"],
    },
    200,
  );

  assert.deepEqual(merged, {
    version: 1,
    builtAt: 200,
    projects: {
      alpha: { items: [item("alpha", 1)], fetchedAt: 90 },
      beta: { items: [item("beta", 4)], fetchedAt: 200 },
    },
  });
});

test("unknown lifecycle drops only joined terminal items from a retained project", () => {
  const open = { ...item("pa", 1), worktreeId: "unknown" };
  const unrelated = {
    ...item("pa", 2),
    state: "closed" as const,
    worktreeId: "other",
  };
  const unjoined = { ...item("pa", 3), state: "closed" as const };
  const previous: PullRequestInventorySnapshot = {
    version: 1,
    builtAt: 100,
    projects: {
      pa: {
        fetchedAt: 80,
        items: [
          open,
          unrelated,
          unjoined,
          { ...item("pa", 4), state: "merged", worktreeId: "unknown" },
          { ...item("pa", 5), state: "closed", worktreeId: "unknown" },
        ],
      },
    },
  };
  const merged = mergePullRequestInventoryBuild(
    previous,
    {
      ...emptyBuild(),
      projectIds: ["pa"],
      failedProjectIds: ["pa"],
      unknownStateWorktreeIds: ["unknown"],
    },
    200,
  );
  assert.deepEqual(merged, {
    version: 1,
    builtAt: 200,
    projects: { pa: { fetchedAt: 80, items: [open, unrelated, unjoined] } },
  });
  assert.equal(previous.projects.pa?.items.length, 5);
});

test("a successful empty project removes its old rows", () => {
  const previous: PullRequestInventorySnapshot = {
    version: 1,
    builtAt: 100,
    projects: { pa: { items: [item("pa", 1)], fetchedAt: 100 } },
  };

  const merged = mergePullRequestInventoryBuild(
    previous,
    { ...emptyBuild(), projectIds: ["pa"] },
    200,
  );

  assert.deepEqual(merged.projects.pa, { items: [], fetchedAt: 200 });
});

test("a cold all-provider failure stays cold", () => {
  assert.throws(
    () =>
      mergePullRequestInventoryBuild(
        null,
        {
          ...emptyBuild(),
          projectIds: ["pa"],
          failedProjectIds: ["pa"],
        },
        200,
      ),
    /No pull request provider answered/,
  );
});

test("a refresh deadline releases a build that never settles", async () => {
  vi.useFakeTimers();
  try {
    const operations: PullRequestInventorySyncOperations = {
      build: () => new Promise(() => {}),
      read: emptySnapshot,
      write: vi.fn(),
      now: () => 789,
      timeoutMs: 100,
    };
    setPullRequestInventorySyncOperationsForTests(operations);

    const refresh = refreshPullRequestInventorySnapshot();
    assert.deepEqual(readPullRequestInventory().sync, {
      automatic: false,
      refreshing: true,
      failed: false,
    });
    const rejected = assert.rejects(refresh, /timed out after 100 ms/);
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    assert.deepEqual(readPullRequestInventory(), {
      status: "cold",
      items: [],
      fetchedAt: null,
      sync: {
        automatic: false,
        refreshing: false,
        failed: true,
        failureReasons: ["The providers took too long to answer."],
      },
    });
  } finally {
    vi.useRealTimers();
  }
});

test("cold failure recovers to an authoritative empty snapshot on explicit retry", async () => {
  let snapshot: PullRequestInventorySnapshot | null = null;
  const build = vi
    .fn<PullRequestInventorySyncOperations["build"]>()
    .mockResolvedValueOnce({
      ...emptyBuild(),
      projectIds: ["pa"],
      failedProjectIds: ["pa"],
      failureReasons: ["The GitHub token lacks the read:org scope."],
    })
    .mockResolvedValueOnce({ ...emptyBuild(), projectIds: ["pa"] });
  setPullRequestInventorySyncOperationsForTests({
    build,
    read: () => snapshot,
    write: (next) => {
      snapshot = next;
    },
    now: () => 200,
  });
  await assert.rejects(
    refreshPullRequestInventoryNow(),
    /No pull request provider answered/,
  );
  assert.equal(readPullRequestInventory().status, "cold");
  assert.equal(readPullRequestInventory().sync.failed, true);
  // The cold answer says why, so the client need not show a bare failure.
  assert.deepEqual(readPullRequestInventory().sync.failureReasons, [
    "The GitHub token lacks the read:org scope.",
  ]);

  await refreshPullRequestInventoryNow();
  assert.deepEqual(readPullRequestInventory(), {
    status: "ready",
    items: [],
    fetchedAt: 200,
    sync: { automatic: false, refreshing: false, failed: false },
  });
});

test("the deployment gate disables the timer and unsolicited refresh requests", async () => {
  vi.useFakeTimers();
  try {
    const build = vi.fn(async () => emptyBuild());
    setPullRequestInventorySyncOperationsForTests({
      build,
      read: emptySnapshot,
      write: vi.fn(),
      now: () => 789,
    });

    startPullRequestInventorySync();
    requestPullRequestInventoryRefresh();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    assert.equal(build.mock.calls.length, 0);
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("a partial failure says why, and a limitation rides along until it clears", async () => {
  let snapshot: PullRequestInventorySnapshot | null = null;
  const limitation = "Team review requests are not shown.";
  const build = vi
    .fn<PullRequestInventorySyncOperations["build"]>()
    .mockResolvedValueOnce({
      ...emptyBuild(),
      items: [item("beta", 1)],
      projectIds: ["alpha", "beta"],
      failedProjectIds: ["alpha"],
      failureReasons: ["GitHub is not answering (HTTP 502)."],
      limitations: [limitation],
    })
    .mockResolvedValueOnce({
      ...emptyBuild(),
      items: [item("beta", 1)],
      projectIds: ["alpha", "beta"],
      limitations: [limitation],
    })
    .mockResolvedValueOnce({
      ...emptyBuild(),
      items: [item("beta", 1)],
      projectIds: ["alpha", "beta"],
    });
  setPullRequestInventorySyncOperationsForTests({
    build,
    read: () => snapshot,
    write: (next) => {
      snapshot = next;
    },
    now: () => 300,
  });

  await refreshPullRequestInventoryNow();
  assert.deepEqual(readPullRequestInventory().sync, {
    automatic: false,
    refreshing: false,
    failed: true,
    failureReasons: ["GitHub is not answering (HTTP 502)."],
    limitations: [limitation],
  });
  await refreshPullRequestInventoryNow();
  assert.deepEqual(readPullRequestInventory().sync, {
    automatic: false,
    refreshing: false,
    failed: false,
    limitations: [limitation],
  });
  await refreshPullRequestInventoryNow();
  assert.deepEqual(readPullRequestInventory().sync, {
    automatic: false,
    refreshing: false,
    failed: false,
  });
});

test("a build whose snapshot write fails publishes none of its limitations", async () => {
  setPullRequestInventorySyncOperationsForTests({
    build: async () => ({
      ...emptyBuild(),
      items: [item("pa", 1)],
      projectIds: ["pa"],
      limitations: ["Team review requests are not shown."],
    }),
    read: () => null,
    write: () => {
      throw new Error("disk full");
    },
    now: () => 400,
  });

  await assert.rejects(refreshPullRequestInventoryNow(), /disk full/);

  assert.equal(readPullRequestInventory().sync.limitations, undefined);
});

test("one failed project does not slow healthy projects below the normal cadence", async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const previous: PullRequestInventorySnapshot = {
      version: 1,
      builtAt: 100,
      projects: {
        alpha: { items: [item("alpha", 1)], fetchedAt: 100 },
      },
    };
    setPullRequestInventorySyncOperationsForTests({
      async build() {
        calls += 1;
        return {
          ...emptyBuild(),
          items: [item("beta", calls)],
          projectIds: ["alpha", "beta"],
          failedProjectIds: ["alpha"],
        };
      },
      read: () => previous,
      write: vi.fn(),
      now: () => 789,
    });

    startPullRequestInventorySync({ force: true });
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(calls, 1);
    assert.deepEqual(readPullRequestInventory().sync, {
      automatic: true,
      refreshing: false,
      failed: true,
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    assert.equal(calls, 2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    assert.equal(calls, 3);
  } finally {
    stopPullRequestInventorySync();
    vi.useRealTimers();
  }
});

test("the loop is idempotent, backs off repeated failures, and stops its timer", async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const operations: PullRequestInventorySyncOperations = {
      async build() {
        calls += 1;
        if (calls <= 2) throw new Error("provider unavailable");
        return emptyBuild();
      },
      read: emptySnapshot,
      write: vi.fn(),
      now: () => 789,
    };
    setPullRequestInventorySyncOperationsForTests(operations);

    startPullRequestInventorySync({ force: true });
    startPullRequestInventorySync({ force: true });
    await vi.advanceTimersByTimeAsync(0);
    assert.equal(calls, 1);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    assert.equal(calls, 2);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    assert.equal(calls, 2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    assert.equal(calls, 3);

    stopPullRequestInventorySync();
    assert.equal(vi.getTimerCount(), 0);
  } finally {
    vi.useRealTimers();
  }
});

test("a failed refresh does not replace the stored snapshot", async () => {
  const write = vi.fn();
  const operations: PullRequestInventorySyncOperations = {
    build: async () => {
      throw new Error("provider unavailable");
    },
    read: emptySnapshot,
    write,
    now: () => 789,
  };

  setPullRequestInventorySyncOperationsForTests(operations);
  await assert.rejects(
    refreshPullRequestInventorySnapshot(),
    /provider unavailable/,
  );
  assert.equal(write.mock.calls.length, 0);
});

test("a build that missed its deadline finishes before the next one starts", async () => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let running = 0;
  let peak = 0;
  let calls = 0;
  setPullRequestInventorySyncOperationsForTests({
    async build() {
      calls += 1;
      running += 1;
      peak = Math.max(peak, running);
      try {
        if (calls === 1) await gate;
        return { ...emptyBuild(), projectIds: ["pa"] };
      } finally {
        running -= 1;
      }
    },
    read: emptySnapshot,
    write: vi.fn(),
    now: () => 1,
    timeoutMs: 20,
  });

  await assert.rejects(refreshPullRequestInventorySnapshot(), /timed out/);
  const next = refreshPullRequestInventorySnapshot();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(calls, 1, "the abandoned build is still running");
  release();
  await next;
  assert.equal(calls, 2);
  assert.equal(peak, 1);
});

test("a mutation while waiting for an abandoned build does not discard the next one", async () => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  setPullRequestInventorySyncOperationsForTests({
    async build() {
      calls += 1;
      if (calls === 1) await gate;
      return { ...emptyBuild(), projectIds: ["pa"] };
    },
    read: emptySnapshot,
    write: vi.fn(),
    now: () => 1,
    timeoutMs: 20,
  });

  await assert.rejects(refreshPullRequestInventorySnapshot(), /timed out/);
  const next = refreshPullRequestInventorySnapshot();
  obsoletePullRequestInventoryBuild();
  release();
  await next;
  assert.equal(calls, 2, "the build after the wait already saw the mutation");
});

test("forgetting a removed worktree drops its terminal rows and unjoins open ones", async () => {
  const merged: PullRequestInventoryItem = {
    ...item("pa", 1),
    state: "merged",
    worktreeId: "wt",
  };
  const open: PullRequestInventoryItem = { ...item("pa", 2), worktreeId: "wt" };
  const other: PullRequestInventoryItem = {
    ...item("pa", 3),
    worktreeId: "elsewhere",
  };
  const write = vi.fn();
  setPullRequestInventorySyncOperationsForTests({
    build: async () => emptyBuild(),
    read: () => ({
      version: 1,
      builtAt: 1,
      projects: { pa: { items: [merged, open, other], fetchedAt: 1 } },
    }),
    write,
    now: () => 2,
  });

  forgetWorktreeInPullRequestInventory("wt");

  // Written at once, with no provider read: the list loses the merged row now.
  const { worktreeId: _gone, ...unjoined } = open;
  assert.deepEqual(write.mock.calls[0]?.[0].projects.pa.items, [
    unjoined,
    other,
  ]);
  stopPullRequestInventorySync();
});

test("forgetting a worktree the snapshot never joined writes nothing", () => {
  const write = vi.fn();
  setPullRequestInventorySyncOperationsForTests({
    build: async () => emptyBuild(),
    read: () => ({
      version: 1,
      builtAt: 1,
      projects: { pa: { items: [item("pa", 1)], fetchedAt: 1 } },
    }),
    write,
    now: () => 2,
  });

  forgetWorktreeInPullRequestInventory("wt");

  assert.equal(write.mock.calls.length, 0);
  stopPullRequestInventorySync();
});

test("a review checkout joins its pull request in the snapshot at once", () => {
  const target = { ...item("pa", 2), taskIds: ["t-pr"] };
  const neighbour = item("pa", 3);
  const elsewhere = item("other", 2);
  const write = vi.fn();
  setPullRequestInventorySyncOperationsForTests({
    build: async () => emptyBuild(),
    read: () => ({
      version: 1,
      builtAt: 1,
      projects: {
        pa: { items: [target, neighbour], fetchedAt: 1 },
        other: { items: [elsewhere], fetchedAt: 1 },
      },
    }),
    write,
    now: () => 2,
  });

  joinWorktreeInPullRequestInventory(
    {
      projectId: "pa",
      provider: "forgejo",
      repositoryKey: "acme/pa",
      number: 2,
    },
    "wt-review",
    ["t-checkout", "t-pr"],
  );

  // Written with no provider read: the checkout answer no longer waits for a
  // rebuild, so this is what the client's next local GET sees.
  const written = write.mock.calls[0]?.[0] as PullRequestInventorySnapshot;
  assert.deepEqual(written.projects.pa?.items, [
    { ...target, worktreeId: "wt-review", taskIds: ["t-pr", "t-checkout"] },
    neighbour,
  ]);
  assert.deepEqual(written.projects.other?.items, [elsewhere]);
  stopPullRequestInventorySync();
});

test("a joined checkout keeps your review evidence, still bound to the identity at serve time", () => {
  const review = {
    login: "alice",
    latest: { id: "PRR_1", verdict: "approved" as const, submittedAt: 100 },
    standing: { id: "PRR_1", verdict: "approved" as const, submittedAt: 100 },
  };
  const pull: PullRequestInventoryItem = {
    ...item("pa", 7),
    provider: "github",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://github.com/acme/pa",
    url: "https://github.com/acme/pa/pull/7",
    viewerReview: review,
  };
  const write = vi.fn();
  setPullRequestInventorySyncOperationsForTests({
    build: async () => emptyBuild(),
    read: () => ({
      version: 1,
      builtAt: 1,
      projects: { pa: { items: [pull], fetchedAt: 1 } },
    }),
    write,
    now: () => 2,
  });

  joinWorktreeInPullRequestInventory(
    {
      projectId: "pa",
      provider: "github",
      repositoryKey: "acme/pa",
      number: 7,
    },
    "wt-review",
    [],
  );

  // The join writes what was read, evidence included; the answer still binds
  // it to whoever is configured when it is served.
  const written = write.mock.calls[0]?.[0] as PullRequestInventorySnapshot;
  const served = (login: string | null) =>
    pullRequestInventoryResponse(written, () => login).items[0];
  assert.equal(served("alice")?.worktreeId, "wt-review");
  assert.deepEqual(served("alice")?.viewerReview, review);
  assert.equal(served("bob")?.worktreeId, "wt-review");
  assert.equal(served("bob")?.viewerReview, undefined);
  stopPullRequestInventorySync();
});

test("joining a checkout the snapshot already shows writes nothing", () => {
  const write = vi.fn();
  setPullRequestInventorySyncOperationsForTests({
    build: async () => emptyBuild(),
    read: () => ({
      version: 1,
      builtAt: 1,
      projects: {
        pa: {
          items: [{ ...item("pa", 1), worktreeId: "wt", taskIds: ["t"] }],
          fetchedAt: 1,
        },
      },
    }),
    write,
    now: () => 2,
  });

  joinWorktreeInPullRequestInventory(
    {
      projectId: "pa",
      provider: "forgejo",
      repositoryKey: "acme/pa",
      number: 1,
    },
    "wt",
    ["t"],
  );
  joinWorktreeInPullRequestInventory(
    {
      projectId: "cold",
      provider: "forgejo",
      repositoryKey: "acme/x",
      number: 1,
    },
    "wt",
    [],
  );

  assert.equal(write.mock.calls.length, 0);
  stopPullRequestInventorySync();
});

test("unfollow drops the record and, without a provider read, the items only it kept", () => {
  resetPullRequestFollowsForTests();
  const followed = { since: 1, reasons: ["reviewed" as const] };
  const unlisted: PullRequestInventoryItem = {
    ...item("pa", 1),
    mine: false,
    followed: { ...followed, unlisted: true },
    stale: { observedAt: 1, reason: "failed" },
  };
  // Listed, but for nobody but your old review.
  const reviewedOnly: PullRequestInventoryItem = {
    ...item("pa", 2),
    mine: false,
    followed,
  };
  // Still requested of you: stays, without the marker.
  const requested: PullRequestInventoryItem = {
    ...item("pa", 3),
    mine: false,
    reviewRequested: true,
    followed,
  };
  observePullRequestFollows(
    [1, 2, 3].map((number) => ({
      identity: {
        projectId: "pa",
        provider: "forgejo" as const,
        repositoryKey: "acme/pa",
        number,
      },
      repoWebUrl: "https://git.example/acme/pa",
      pull: { ...item("pa", number), mine: false, reviewRequested: true },
      viewer: undefined,
      at: 1,
    })),
  );
  let stored: PullRequestInventorySnapshot = {
    version: 1,
    builtAt: 1,
    projects: {
      pa: { items: [unlisted, reviewedOnly, requested], fetchedAt: 1 },
    },
  };
  const write = vi.fn((next: PullRequestInventorySnapshot) => {
    stored = next;
  });
  const build = vi.fn(async () => emptyBuild());
  setPullRequestInventorySyncOperationsForTests({
    build,
    read: () => stored,
    write,
    now: () => 2,
  });

  for (const number of [1, 2, 3])
    assert.deepEqual(
      unfollowPullRequestInInventory({
        projectId: "pa",
        provider: "forgejo",
        repositoryKey: "acme/pa",
        number,
      }),
      { unfollowed: true },
    );

  assert.deepEqual(listPullRequestFollows(), []);
  const { followed: _marker, ...unmarked } = requested;
  assert.deepEqual(write.mock.calls.at(-1)?.[0].projects.pa?.items, [unmarked]);
  assert.equal(build.mock.calls.length, 0);
  assert.deepEqual(
    unfollowPullRequestInInventory({
      projectId: "pa",
      provider: "forgejo",
      repositoryKey: "acme/pa",
      number: 1,
    }),
    { unfollowed: false },
  );
  stopPullRequestInventorySync();
  resetPullRequestFollowsForTests();
});

test("a failed unfollow leaves the snapshot alone and the in-flight build current", async () => {
  resetPullRequestFollowsForTests();
  const identity = {
    projectId: "pa",
    provider: "forgejo" as const,
    repositoryKey: "acme/pa",
    number: 7,
  };
  const followed: PullRequestInventoryItem = {
    ...item("pa", 7),
    mine: false,
    followed: { since: 1, reasons: ["review-requested"], unlisted: true },
  };
  const stored: PullRequestInventorySnapshot = {
    version: 1,
    builtAt: 1,
    projects: { pa: { items: [followed], fetchedAt: 1 } },
  };
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const currents: Array<() => boolean> = [];
  const write = vi.fn();
  setPullRequestInventorySyncOperationsForTests({
    async build(current) {
      currents.push(current);
      if (currents.length === 1) await gate;
      return { ...emptyBuild(), items: [followed], projectIds: ["pa"] };
    },
    read: () => stored,
    write,
    now: () => 2,
  });
  const refresh = refreshPullRequestInventorySnapshot();
  try {
    await vi.waitFor(() => assert.equal(currents.length, 1));
    assert.equal(currents[0]?.(), true);
    observePullRequestFollows([
      {
        identity,
        repoWebUrl: followed.repoWebUrl,
        pull: { ...followed, reviewRequested: true },
        viewer: undefined,
        at: 1,
      },
    ]);
    const before = listPullRequestFollows();
    assert.equal(before.length, 1);
    const tmp = `${pullRequestFollowsPathForTests()}.tmp`;
    mkdirSync(tmp);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      assert.throws(
        () => unfollowPullRequestInInventory(identity),
        /still following/,
      );
      assert.equal(currents[0]?.(), true);
      assert.equal(write.mock.calls.length, 0);
      assert.deepEqual(listPullRequestFollows(), before);
    } finally {
      rmSync(tmp, { recursive: true });
      warn.mockRestore();
    }
  } finally {
    release();
    try {
      await refresh;
    } finally {
      resetPullRequestInventorySyncForTests();
      resetPullRequestFollowsForTests();
    }
  }
  assert.equal(currents.length, 1);
  assert.deepEqual(write.mock.calls, [
    [
      {
        version: 1,
        builtAt: 2,
        projects: { pa: { items: [followed], fetchedAt: 2 } },
      },
    ],
  ]);
});

/* ------------------------- A2-fix-1 regressions ------------------------- */

test("A2-F4: a build abandoned at its deadline, or made obsolete, is told it is not current", async () => {
  const gated = (timeoutMs: number) => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const currents: Array<() => boolean> = [];
    setPullRequestInventorySyncOperationsForTests({
      async build(current) {
        currents.push(current);
        if (currents.length === 1) await gate;
        return { ...emptyBuild(), projectIds: ["pa"] };
      },
      read: emptySnapshot,
      write: vi.fn(),
      now: () => 1,
      timeoutMs,
    });
    return { currents, release: () => release() };
  };

  // Abandoned: still running, but its late follow writes would land over what
  // the next build and the user did meanwhile.
  const abandoned = gated(20);
  await assert.rejects(refreshPullRequestInventorySnapshot(), /timed out/);
  assert.equal(abandoned.currents[0]?.(), false);
  abandoned.release();
  await refreshPullRequestInventorySnapshot();
  assert.equal(abandoned.currents[1]?.(), true);
  resetPullRequestInventorySyncForTests();

  // Obsolete: an unfollow (or any mutation) lands while it runs.
  const obsolete = gated(5_000);
  const refresh = refreshPullRequestInventorySnapshot();
  await vi.waitFor(() => assert.equal(obsolete.currents.length, 1));
  assert.equal(obsolete.currents[0]?.(), true);
  obsoletePullRequestInventoryBuild();
  assert.equal(obsolete.currents[0]?.(), false);
  obsolete.release();
  await refresh;
  // Its answer was discarded and a current build replaced it.
  assert.equal(obsolete.currents.length, 2);
  assert.equal(obsolete.currents[1]?.(), true);
});

test("A2-F1: an unfollow under another account leaves that account's follow alone", () => {
  resetPullRequestFollowsForTests();
  const identity = {
    projectId: "gh",
    provider: "github" as const,
    repositoryKey: "acme/gh",
    number: 5,
  };
  observePullRequestFollows([
    {
      identity,
      repoWebUrl: "https://github.com/acme/gh",
      pull: {
        ...item("gh", 5),
        url: "https://github.com/acme/gh/pull/5",
        mine: false,
        reviewRequested: true,
        viewerReview: { login: "me" },
      },
      viewer: "me",
      at: 1,
    },
  ]);
  const followedItem: PullRequestInventoryItem = {
    ...item("gh", 5),
    provider: "github",
    mine: false,
    followed: { since: 1, reasons: ["review-requested"], unlisted: true },
  };
  const write = vi.fn();
  setPullRequestInventorySyncOperationsForTests({
    build: async () => emptyBuild(),
    read: () => ({
      version: 1,
      builtAt: 1,
      projects: { gh: { items: [followedItem], fetchedAt: 1 } },
    }),
    write,
    now: () => 2,
  });
  try {
    for (const login of ["bob", null]) {
      setFollowViewerLoginForTests(() => login);
      assert.deepEqual(unfollowPullRequestInInventory(identity), {
        unfollowed: false,
      });
    }
    assert.deepEqual(
      listPullRequestFollows().map((follow) => follow.account),
      ["me"],
    );
    assert.equal(write.mock.calls.length, 0);
    setFollowViewerLoginForTests(() => "me");
    assert.deepEqual(unfollowPullRequestInInventory(identity), {
      unfollowed: true,
    });
    assert.deepEqual(listPullRequestFollows(), []);
  } finally {
    setFollowViewerLoginForTests(undefined);
    stopPullRequestInventorySync();
    resetPullRequestFollowsForTests();
  }
});

/* -------------------------- A2-sync-2: B1 interplay ------------------------ */

test("a review checkout join and an unfollow keep each other's snapshot change and obsolete an in-flight build", async () => {
  resetPullRequestFollowsForTests();
  const identity = (number: number) => ({
    projectId: "pa",
    provider: "forgejo" as const,
    repositoryKey: "acme/pa",
    number,
  });
  observePullRequestFollows(
    [2, 3].map((number) => ({
      identity: identity(number),
      repoWebUrl: "https://git.example/acme/pa",
      pull: { ...item("pa", number), mine: false, reviewRequested: true },
      viewer: undefined,
      at: 1,
    })),
  );
  const followed = { since: 1, reasons: ["review-requested" as const] };
  // Both still requested of you, so an unfollow keeps them, unmarked.
  const listed = (number: number): PullRequestInventoryItem => ({
    ...item("pa", number),
    mine: false,
    reviewRequested: true,
    followed,
  });
  let stored: PullRequestInventorySnapshot = {
    version: 1,
    builtAt: 1,
    projects: { pa: { items: [listed(2), listed(3)], fetchedAt: 1 } },
  };
  const write = vi.fn((next: PullRequestInventorySnapshot) => {
    stored = next;
  });
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const currents: Array<() => boolean> = [];
  setPullRequestInventorySyncOperationsForTests({
    async build(current) {
      currents.push(current);
      // The first build started before the checkout and the unfollows: its
      // answer still has both follow markers and no join.
      if (currents.length === 1) {
        await gate;
        return {
          ...emptyBuild(),
          items: [listed(2), listed(3)],
          projectIds: ["pa"],
        };
      }
      return {
        ...emptyBuild(),
        items: stored.projects.pa!.items,
        projectIds: ["pa"],
      };
    },
    read: () => stored,
    write,
    now: () => 2,
    timeoutMs: 5_000,
  });
  const refresh = refreshPullRequestInventorySnapshot();
  await vi.waitFor(() => assert.equal(currents.length, 1));
  assert.equal(currents[0]?.(), true);

  // Join then unfollow #2; unfollow then join #3.
  joinWorktreeInPullRequestInventory(identity(2), "wt-2", ["t-2"]);
  assert.equal(currents[0]?.(), false);
  unfollowPullRequestInInventory(identity(2));
  unfollowPullRequestInInventory(identity(3));
  joinWorktreeInPullRequestInventory(identity(3), "wt-3", ["t-3"]);

  const unmarked = (number: number, worktreeId: string, taskId: string) => {
    const { followed: _followed, ...rest } = listed(number);
    return { ...rest, worktreeId, taskIds: [taskId] };
  };
  const expected = [unmarked(2, "wt-2", "t-2"), unmarked(3, "wt-3", "t-3")];
  assert.deepEqual(stored.projects.pa?.items, expected);
  // The join creates no follow, and the unfollows are not undone by it.
  assert.deepEqual(listPullRequestFollows(), []);

  // The obsolete build's answer is discarded, never written back over both.
  release();
  await refresh;
  assert.equal(currents.length, 2);
  assert.equal(currents[1]?.(), true);
  assert.deepEqual(stored.projects.pa?.items, expected);
  // Four local edits, then the current build: never the obsolete answer.
  assert.equal(write.mock.calls.length, 5);
  for (const [snapshot] of write.mock.calls)
    assert.notDeepEqual(snapshot.projects.pa?.items, [listed(2), listed(3)]);
  stopPullRequestInventorySync();
  resetPullRequestFollowsForTests();
});

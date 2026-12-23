import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import type { PullRequestInventoryItem } from "@assistant/shared";
import { bindGithubViewerSelection } from "./githubViewerReview.ts";
import {
  pullRequestInventoryResponse,
  pullRequestInventorySnapshotPathForTests,
  readPullRequestInventorySnapshot,
  resetPullRequestInventorySnapshotForTests,
  unloadPullRequestInventorySnapshotForTests,
  writePullRequestInventorySnapshot,
  type PullRequestInventorySnapshot,
} from "./pullRequestInventorySnapshot.ts";

function item(): PullRequestInventoryItem {
  return {
    projectId: "pa",
    provider: "forgejo",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://git.example/acme/pa",
    number: 7,
    url: "https://git.example/acme/pa/pulls/7",
    title: "Pull 7",
    headBranch: "feature-7",
    baseBranch: "main",
    mine: true,
    reviewRequested: false,
    state: "open",
    sessionIds: [],
    taskIds: [],
  };
}

function githubSelection(): PullRequestInventoryItem {
  return {
    ...item(),
    provider: "github",
    repoWebUrl: "https://github.com/acme/pa",
    url: "https://github.com/acme/pa/pull/7",
    mine: true,
    reviewRequested: true,
    assignedToMe: true,
    teamReviewRequests: ["core"],
    viewerReview: { login: "alice", latest: null, standing: null },
    review: { changesRequested: true },
    ci: { state: "success", total: 1 },
    author: "alice",
    headSha: "a".repeat(40),
    worktreeId: "wt-7",
  };
}

function snapshotOf(
  one: PullRequestInventoryItem,
): PullRequestInventorySnapshot {
  return {
    version: 1,
    builtAt: 200,
    projects: { pa: { items: [one], fetchedAt: 123 } },
  };
}

beforeEach(resetPullRequestInventorySnapshotForTests);
afterEach(resetPullRequestInventorySnapshotForTests);

test("the versioned snapshot survives a memory restart with its timestamp", () => {
  const snapshot: PullRequestInventorySnapshot = {
    version: 1,
    builtAt: 200,
    projects: { pa: { items: [item()], fetchedAt: 123 } },
  };
  writePullRequestInventorySnapshot(snapshot);
  unloadPullRequestInventorySnapshotForTests();

  assert.deepEqual(readPullRequestInventorySnapshot(), snapshot);
  assert.deepEqual(pullRequestInventoryResponse(snapshot), {
    status: "ready",
    items: [item()],
    fetchedAt: 123,
  });
});

test("a corrupt cache file is a cold cache", () => {
  const path = pullRequestInventorySnapshotPathForTests();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "not json", "utf8");
  unloadPullRequestInventorySnapshotForTests();

  assert.equal(readPullRequestInventorySnapshot(), null);
});

test("an unknown cache version is a cold cache", () => {
  const path = pullRequestInventorySnapshotPathForTests();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ version: 2, builtAt: 1, projects: {} }),
    "utf8",
  );
  unloadPullRequestInventorySnapshotForTests();

  assert.equal(readPullRequestInventorySnapshot(), null);
});

test("your review evidence is served only against the GitHub login configured now", () => {
  const github = (login: string | undefined): PullRequestInventoryItem => ({
    ...item(),
    provider: "github",
    repositoryKey: "acme/pa",
    repoWebUrl: "https://github.com/acme/pa",
    url: "https://github.com/acme/pa/pull/7",
    viewerReview: {
      ...(login ? { login } : {}),
      latest: {
        id: "PRR_1",
        verdict: "approved",
        submittedAt: 100,
      },
      standing: {
        id: "PRR_1",
        verdict: "approved",
        submittedAt: 100,
      },
    },
  });
  const snapshot = (one: PullRequestInventoryItem) => ({
    version: 1 as const,
    builtAt: 200,
    projects: { pa: { items: [one], fetchedAt: 123 } },
  });
  const served = (
    one: PullRequestInventoryItem,
    current: string | null,
  ): PullRequestInventoryItem =>
    pullRequestInventoryResponse(snapshot(one), (owner, repo) => {
      assert.deepEqual([owner, repo], ["acme", "pa"]);
      return current;
    }).items[0]!;

  // Read as alice, served after the PAT (or gateway connection) became bob's.
  assert.equal(served(github("alice"), "bob").viewerReview, undefined);
  // Nothing has proven who the configured identity is yet: unknown, not alice.
  assert.equal(served(github("alice"), null).viewerReview, undefined);
  // Evidence that names no login cannot be bound to anyone.
  assert.equal(served(github(undefined), "alice").viewerReview, undefined);
  // The same identity, whatever the case GitHub spelled it in.
  assert.deepEqual(served(github("alice"), "Alice"), github("alice"));
  // The rest of the row stays.
  assert.equal(served(github("alice"), "bob").title, "Pull 7");
  // A provider without such evidence is untouched.
  assert.deepEqual(served(item(), "bob"), item());
});

test("the GitHub selection binder changes only selection fields and reuses unaffected rows", () => {
  const row: PullRequestInventoryItem = {
    ...githubSelection(),
    followed: { since: 100, reasons: ["review-requested"] },
    viewerReplies: {
      login: "alice",
      threads: { replies: [], count: 0 },
      comments: { replies: [], count: 0 },
    },
  };
  const { assignedToMe: _assignee, teamReviewRequests: _teams, ...rest } = row;
  const cleared = { ...rest, mine: false, reviewRequested: false };
  const forgejo = item();
  const rows = [row, cleared, forgejo];
  assert.equal(
    bindGithubViewerSelection(rows, () => "Alice"),
    rows,
  );
  const bound = bindGithubViewerSelection(rows, () => "bob");
  assert.deepEqual(bound, [cleared, cleared, forgejo]);
  assert.equal(bound[1], cleared);
  assert.equal(bound[2], forgejo);
});

test("a snapshot served after an account switch clears only viewer-relative facts", () => {
  const row: PullRequestInventoryItem = {
    ...githubSelection(),
    followed: { since: 100, reasons: ["review-requested"] },
    viewerReplies: {
      login: "alice",
      threads: { replies: [], count: 0 },
      comments: { replies: [], count: 0 },
    },
  };
  const {
    assignedToMe: _assignee,
    teamReviewRequests: _teams,
    viewerReview: _review,
    followed: _follow,
    viewerReplies: _replies,
    ...rest
  } = row;
  assert.deepEqual(
    pullRequestInventoryResponse(snapshotOf(row), () => "bob").items,
    [{ ...rest, mine: false, reviewRequested: false }],
  );
});

test("an unproven login hides selection flags until the same login is proven", () => {
  const row = githubSelection();
  const snapshot = snapshotOf(row);
  const raw = structuredClone(snapshot);
  writePullRequestInventorySnapshot(snapshot);

  const {
    assignedToMe: _assignee,
    teamReviewRequests: _teams,
    viewerReview: _review,
    ...rest
  } = row;
  assert.deepEqual(pullRequestInventoryResponse(snapshot, () => null).items, [
    { ...rest, mine: false, reviewRequested: false },
  ]);
  assert.equal(
    pullRequestInventoryResponse(snapshot, () => "Alice").items[0],
    row,
  );
  assert.deepEqual(snapshot, raw);
  unloadPullRequestInventorySnapshotForTests();
  assert.deepEqual(readPullRequestInventorySnapshot(), raw);
});

test("a team selection without a GitHub login witness is dropped", () => {
  for (const viewerReview of [
    undefined,
    { incomplete: "unreadable" as const },
  ]) {
    const row = {
      ...githubSelection(),
      mine: false,
      reviewRequested: false,
    };
    if (viewerReview) row.viewerReview = viewerReview;
    else delete row.viewerReview;
    delete row.assignedToMe;
    assert.equal(
      "teamReviewRequests" in
        pullRequestInventoryResponse(snapshotOf(row), () => "alice").items[0]!,
      false,
    );
  }
});

test.each(["merged", "closed"] as const)(
  "a %s GitHub row has no viewer selection witness",
  (state) => {
    const row = { ...githubSelection(), state };
    delete row.viewerReview;
    delete row.assignedToMe;
    delete row.teamReviewRequests;
    assert.deepEqual(
      pullRequestInventoryResponse(snapshotOf(row), () => "alice").items,
      [{ ...row, mine: false, reviewRequested: false }],
    );
  },
);

test("GitHub account binding leaves Forgejo selection flags untouched", () => {
  const row = {
    ...item(),
    reviewRequested: true,
    assignedToMe: true,
    teamReviewRequests: ["core"],
  };
  assert.equal(
    pullRequestInventoryResponse(snapshotOf(row), () => "bob").items[0],
    row,
  );
});

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, test } from "vitest";
import type { PullRequestInventoryItem } from "@assistant/shared";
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

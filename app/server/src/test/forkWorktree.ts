import assert from "node:assert/strict";
import { join } from "node:path";
import type { WorktreeRetireResponse } from "@assistant/shared";
import { checkoutLifecycleOn } from "../checkoutLifecycle.ts";
import { checkoutGitOn, withRepoLock } from "../gitExec.ts";
import { checkoutSideOf } from "../worktrees/knowledgeCheckout.ts";
import { mainWorktreeId } from "../worktrees/worktreeResolve.ts";

/** A synthetic repo with no remote; the app provisions the commit and checkout. */
export async function createForkTestWorktree(root: string) {
  const { projectStore } = await import("../db/projectStore.ts");
  const { createWorktree } = await import("../worktrees/worktrees.ts");
  const id = "fork-fixture";
  const repo = join(root, "repo");
  const side = checkoutSideOf({ id: mainWorktreeId(id) });
  assert.equal(await checkoutLifecycleOn(side).createDir(repo), "created");
  const { git, repoLockKey } = checkoutGitOn(side);
  await withRepoLock(await repoLockKey(repo), () =>
    git(["init", "-b", "main"], repo),
  );
  const now = new Date().toISOString();
  projectStore.put({
    id,
    name: "Fork fixture",
    key: "FORK",
    description: "",
    status: "active",
    localPaths: [{ path: repo, kind: "repo", match: "prefix" }],
    worktreeRoot: join(root, "worktrees"),
    createdAt: now,
    updatedAt: now,
  });
  return createWorktree({ projectId: id, name: "test-fork" });
}

export const FORK_RETIRE_OPTIONS = { deleteBranch: false, force: false };
export function assertForkRetirementRefused(
  result: WorktreeRetireResponse | undefined,
): void {
  assert.equal(result?.status, "refused");
  assert.equal(result.refusalKind, "sessions");
  assert.equal(
    result.refusal,
    "A run is starting in this worktree right now. Nothing was removed — try again once it is idle.",
  );
}

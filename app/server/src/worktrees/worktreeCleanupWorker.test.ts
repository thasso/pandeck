/**
 * The cleanup queue's existence check on the Worker (W5, RD-W5-2): a Worker
 * failure makes that row's checkout `unknown` with a warning, never
 * `missing`, and every other row keeps the answer it had.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "worktree-cleanup-worker-"));
process.env.ASSISTANT_CWD = tmp;
process.env.ASSISTANT_BACKGROUND_FETCH = "0";

const { computeWorktreeCleanup } = await import("./worktreeCleanup.ts");
const { createWorktree } = await import("./worktrees.ts");
const { getWorktree, insertWorktree } = await import("../db/worktreeStore.ts");
const { refreshGitStatusesForTests } = await import("./worktreeWatcher.ts");
const { DEFAULT_WORKER_SIDE } = await import("../workers/placement.ts");
const { projectStore } = await import("../db/projectStore.ts");
const { scriptWorkerAnswersForTests } =
  await import("../test/workerAnswers.ts");
const { FILE_METHODS } = await import("../workerProtocol/fileMethods.ts");

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  );
}

const repoPath = join(tmp, "mainrepo");
mkdirSync(repoPath, { recursive: true });
sh(repoPath, "init", "-b", "main");
writeFileSync(join(repoPath, "readme.md"), "hello\n");
sh(repoPath, "add", "-A");
sh(repoPath, "commit", "-m", "init");
projectStore.put({
  id: "idle-proj",
  name: "Idle Project",
  key: "IDLE",
  description: "",
  status: "active",
  localPaths: [{ path: repoPath, kind: "repo", match: "prefix" }],
  worktreeRoot: join(tmp, "wt-root"),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

function row(id: string, path: string): void {
  insertWorktree({
    id,
    projectId: "idle-proj",
    mainRepoRoot: repoPath,
    path,
    branch: id,
    baseBranch: "main",
    baseCommit: "0".repeat(40),
    status: "active",
    mergeStateJson: null,
    branchCleanupOid: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    removedAt: null,
  });
}

test("a Worker failure at one row's existence check makes only that row unknown", async () => {
  const live = await createWorktree({ projectId: "idle-proj", name: "live" });
  const failing = await createWorktree({
    projectId: "idle-proj",
    name: "failing",
  });
  row("vanished", join(tmp, "wt-root", "never-there"));

  const kinds = async () =>
    Object.fromEntries(
      (await computeWorktreeCleanup()).map((item) => [
        item.worktree.id,
        item.facts.checkout,
      ]),
    );
  const before = await kinds();
  assert.equal(before.vanished, "missing");
  assert.equal(before[failing.id], "present");
  assert.equal(before[live.id], "present");

  const failingRow = getWorktree(failing.id)!;
  // Drive the repo watch's ref-batch status refresh without waiting for a
  // native event. It uses the same Worker method and path as cleanup.
  const scan = () =>
    refreshGitStatusesForTests(DEFAULT_WORKER_SIDE, [failingRow], repoPath, [
      join(repoPath, ".git", "refs", "heads", failingRow.branch!),
    ]);
  const cleanup = new AsyncLocalStorage<boolean>();
  const script = scriptWorkerAnswersForTests(FILE_METHODS.exists, [
    {
      // In-process protocol delivery inherits the request's async context.
      // Only cleanup owns the fault, regardless of which request goes first.
      match: (request) =>
        cleanup.getStore() === true && request.path === failing.path,
      action: "fail",
    },
  ]);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let after: Record<string, string | undefined>;
  let warnings: string[];
  try {
    const [facts, statuses] = await Promise.allSettled([
      cleanup.run(true, kinds),
      scan(),
    ]);
    if (facts.status === "rejected") throw facts.reason;
    if (statuses.status === "rejected") throw statuses.reason;
    assert.ok(
      statuses.value.get(failing.id)?.head,
      "the independent scan read HEAD",
    );
    after = facts.value;
    warnings = warn.mock.calls.map((call) => call.map(String).join(" "));
  } finally {
    script.disarm();
    warn.mockRestore();
  }

  assert.ok(script.seen.some((request) => request.action === "fail"));
  assert.deepEqual(after, { ...before, [failing.id]: "unknown" });
  assert.deepEqual(warnings, [
    `[worktrees] cleanup facts for ${failing.id} failed: Scripted Worker failure for files.exists.`,
  ]);

  const unscoped = scriptWorkerAnswersForTests(FILE_METHODS.exists, [
    { match: (request) => request.path === failing.path, action: "fail" },
  ]);
  try {
    await assert.rejects(scan, {
      message: "Scripted Worker failure for files.exists.",
    });
  } finally {
    unscoped.disarm();
  }
});

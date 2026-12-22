/**
 * Merge-back tests against a real temp git repo: squash and merge-commit happy
 * paths, precondition guards, and conflict detection (the merger-agent spawn
 * is exercised up to its model-unavailable fallback, which must leave the
 * merge in `conflicts` instead of failing).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import type { ServerMessage } from "@assistant/shared";
import { seedLegacyDefaultAccounts } from "../test/legacyDefaultAccounts.ts";

// Real spelling: git names checkouts by their real paths, and macOS spells
// the temp dir through the `/var` link.
const tmp = mkdtempSync(join(realpathSync(tmpdir()), "worktree-merge-test-"));
process.env.ASSISTANT_CWD = tmp;

const { createWorktree, hasUnmergedCommits } = await import("./worktrees.ts");
const { mainWorktreeId } = await import("./worktreeResolve.ts");
const { addWorktreeComment } = await import("./worktreeComments.ts");
const { mergeWorktree, mergePhase, reconcileWorktreeMergesOnBoot } =
  await import("./worktreeMerge.ts");
const { setWorktreeBroadcaster } = await import("./worktreeEvents.ts");
const { DEFAULT_WORKER_SIDE } = await import("../workers/placement.ts");
const { withRepoLock, checkoutGitOn } = await import("../gitExec.ts");
const { repoLockKey } = checkoutGitOn(DEFAULT_WORKER_SIDE);
const { getComment, getWorktree, updateWorktree } =
  await import("../db/worktreeStore.ts");
const { projectStore } = await import("../db/projectStore.ts");
const { worktreeIdForSession } = await import("../db/worktreeStore.ts");
const settings = await import("../settings.ts");
const slots = await import("../settingsModelSlots.ts");
const { claudeSdkStore } = await import("../claudeSdk/claudeSdkStore.ts");
const piModels = await import("../piSdk/models.ts");
const { piStore } = await import("../piSdk/piStore.ts");
const { sessionStore } = await import("../db/sessionStore.ts");

// Runs on an install that still has its protected default accounts.
await seedLegacyDefaultAccounts();

afterEach(() => vi.restoreAllMocks());

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  );
}

const repoPath = join(tmp, "mergerepo");
mkdirSync(repoPath, { recursive: true });
sh(repoPath, "init", "-b", "main");
writeFileSync(join(repoPath, "readme.md"), "hello\n");
sh(repoPath, "add", "-A");
sh(repoPath, "commit", "-m", "init");

projectStore.put({
  id: "mg-proj",
  name: "Merge Project",
  key: "MG",
  description: "",
  status: "active",
  localPaths: [{ path: repoPath, kind: "repo", match: "prefix" }],
  worktreeRoot: join(tmp, "wt-root"),
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

const mergeUpdates: Array<{ worktreeId: string; phase: string }> = [];
const recordMergeUpdate = (msg: ServerMessage) => {
  if (msg.type === "worktreeMergeUpdate")
    mergeUpdates.push({ worktreeId: msg.worktreeId, phase: msg.phase });
};
// Loaded first: the hub installs its own worktree broadcaster when it starts,
// which the merge-agent tests below would otherwise do mid-file.
await import("../hub.ts");
setWorktreeBroadcaster({
  broadcast: recordMergeUpdate,
  broadcastWorktree: (_id, msg) => recordMergeUpdate(msg),
});

test("squash merge lands the branch work as one commit on main", async () => {
  const record = await createWorktree({
    projectId: "mg-proj",
    name: "squashme",
  });
  writeFileSync(join(record.path, "feature.txt"), "feature\n");
  sh(record.path, "add", "-A");
  sh(record.path, "commit", "-m", "add feature");
  writeFileSync(join(record.path, "feature.txt"), "feature v2\n");
  sh(record.path, "commit", "-am", "tweak feature");
  const root = await addWorktreeComment({
    worktreeId: mainWorktreeId("mg-proj"),
    body: "review the branch before merge",
    author: { kind: "user" },
    anchor: {
      path: "feature.txt",
      side: "new",
      line: 1,
      ref: record.branch,
    },
  });
  const reply = await addWorktreeComment({
    worktreeId: mainWorktreeId("mg-proj"),
    parentId: root.id,
    body: "reply purges with root",
    author: { kind: "user" },
  });
  assert.equal(getComment(root.id)?.ownerWorktreeId, record.id);

  await mergeWorktree(record.id, "squash");
  assert.equal(mergePhase(record.id), "done");
  // One squashed commit on main containing the file.
  assert.match(sh(repoPath, "log", "--oneline", "-1"), /./);
  assert.equal(sh(repoPath, "show", "HEAD:feature.txt"), "feature v2\n");
  assert.equal(getComment(root.id), undefined);
  assert.equal(getComment(reply.id), undefined);
  // git cherry sees the squashed patch as contained.
  assert.equal(await hasUnmergedCommits(getWorktree(record.id)!), false);
});

test("a second merge request is refused while the first waits for the repository lock", async () => {
  const record = await createWorktree({
    projectId: "mg-proj",
    name: "single-merge-request",
  });
  writeFileSync(join(record.path, "single.txt"), "one merge\n");
  sh(record.path, "add", "single.txt");
  sh(record.path, "commit", "-m", "single merge work");

  let releaseLock!: () => void;
  let markLocked!: () => void;
  const locked = new Promise<void>((resolve) => {
    markLocked = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const lock = withRepoLock(await repoLockKey(repoPath), async () => {
    markLocked();
    await hold;
  });
  await locked;

  const first = mergeWorktree(record.id, "squash");
  try {
    await assert.rejects(
      () => mergeWorktree(record.id, "squash"),
      /merge is already in progress/,
    );
  } finally {
    releaseLock();
    await lock;
  }
  await first;
  assert.equal(mergePhase(record.id), "done");
  assert.equal(sh(repoPath, "show", "HEAD:single.txt"), "one merge\n");
});

test("boot reconciliation purges a branch subject whose merge completed across restart", async () => {
  const record = await createWorktree({
    projectId: "mg-proj",
    name: "reconciled-merge",
  });
  writeFileSync(join(record.path, "reconciled.txt"), "reconciled\n");
  sh(record.path, "add", "reconciled.txt");
  sh(record.path, "commit", "-m", "reconciled branch commit");
  const state = {
    strategy: "merge",
    phase: "conflicts",
    startedAt: Date.now(),
  };
  updateWorktree(record.id, { mergeStateJson: JSON.stringify(state) });
  const comment = await addWorktreeComment({
    worktreeId: mainWorktreeId("mg-proj"),
    body: "captured during interrupted merge",
    author: { kind: "user" },
    anchor: { path: "readme.md", side: "new", line: 1 },
  });
  assert.equal(getComment(comment.id)?.ownerSource, "merge-in-flight");

  sh(repoPath, "merge", "--no-ff", record.branch, "-m", "manual completion");
  await reconcileWorktreeMergesOnBoot();
  assert.equal(mergePhase(record.id), "done");
  assert.equal(getComment(comment.id), undefined);
});

test("merge refused while the main checkout is not on the base branch", async () => {
  const record = await createWorktree({
    projectId: "mg-proj",
    name: "wrongbase",
  });
  writeFileSync(join(record.path, "wb.txt"), "x\n");
  sh(record.path, "add", "-A");
  sh(record.path, "commit", "-m", "work");

  sh(repoPath, "checkout", "-b", "elsewhere");
  try {
    await assert.rejects(
      () => mergeWorktree(record.id, "squash"),
      /not "main"/,
    );
  } finally {
    sh(repoPath, "checkout", "main");
    sh(repoPath, "branch", "-D", "elsewhere");
  }
});

test("merge preconditions: dirty worktree refused; conflicts land in conflicts phase", async () => {
  const record = await createWorktree({
    projectId: "mg-proj",
    name: "conflictme",
  });

  // Dirty guard.
  writeFileSync(join(record.path, "readme.md"), "dirty\n");
  await assert.rejects(
    () => mergeWorktree(record.id, "merge"),
    /uncommitted changes/i,
  );
  sh(record.path, "checkout", "--", "readme.md");

  // Conflicting edits on both sides of the same line.
  writeFileSync(join(record.path, "readme.md"), "worktree version\n");
  sh(record.path, "commit", "-am", "worktree edit");
  writeFileSync(join(repoPath, "readme.md"), "main version\n");
  sh(repoPath, "commit", "-am", "main edit");

  mergeUpdates.length = 0;
  await mergeWorktree(record.id, "merge");
  // No merge-agent model is available in tests → the merge must stay in
  // "conflicts" (never "done"/"failed"), with the conflict recorded.
  const phase = mergePhase(record.id);
  assert.equal(phase, "conflicts");
  assert.ok(
    mergeUpdates.some(
      (update) =>
        update.worktreeId === record.id && update.phase === "conflicts",
    ),
  );
  // The conflicted merge is in progress in the main checkout.
  assert.match(sh(repoPath, "status"), /Unmerged paths|fix conflicts/i);
  sh(repoPath, "merge", "--abort");
});

/**
 * Conflicting edits to `file` on both sides, with the default (Claude) merge
 * agent enabled over a store stand-in; returns the worktree and what the
 * stand-in was asked, and which worktree its id was linked to at that moment.
 */
async function conflictWithAgent(name: string, file: string) {
  const record = await createWorktree({ projectId: "mg-proj", name });
  writeFileSync(join(repoPath, file), "base\n");
  sh(repoPath, "add", "-A");
  sh(repoPath, "commit", "-m", `add ${file}`);
  sh(record.path, "merge", "main");
  writeFileSync(join(record.path, file), "worktree version\n");
  sh(record.path, "commit", "-am", "worktree edit");
  writeFileSync(join(repoPath, file), "main version\n");
  sh(repoPath, "commit", "-am", "main edit");
  const real = settings.getSettings();
  vi.spyOn(settings, "getSettings").mockReturnValue({
    ...real,
    claudeSdk: { ...real.claudeSdk, enabled: true },
    worktrees: {
      ...real.worktrees,
      mergeAgent: {
        ...real.worktrees.mergeAgent,
        provider: "claude-sdk",
        modelId: "claude-opus-legacy",
      },
    },
  });
  const agent: {
    id?: string;
    cwd?: string | undefined;
    modelId?: string | undefined;
    linkedTo?: string | undefined;
  } = {};
  vi.spyOn(claudeSdkStore, "acquire").mockImplementation((id, opts) => {
    agent.id = id;
    agent.cwd = opts?.cwd;
    agent.modelId = opts?.modelId;
    agent.linkedTo = worktreeIdForSession(id);
    return { sessionId: id } as never;
  });
  return { record, agent };
}

test("a merge agent for the main checkout runs there and is linked to no worktree", async () => {
  const { record, agent } = await conflictWithAgent("agentmain", "a.md");
  await mergeWorktree(record.id, "merge");
  assert.equal(agent.cwd, repoPath);
  assert.equal(agent.modelId, "opus");
  assert.equal(agent.linkedTo, undefined);
  // Nor afterwards: the edge would reopen it in the wrong directory.
  assert.equal(worktreeIdForSession(agent.id!), undefined);
  sh(repoPath, "merge", "--abort");
  updateWorktree(record.id, { mergeStateJson: null });
});

test("a rebase merge agent runs in its worktree, linked before it exists", async () => {
  const { record, agent } = await conflictWithAgent("agentrebase", "b.md");
  await mergeWorktree(record.id, "rebase");
  assert.equal(agent.cwd, record.path);
  assert.equal(agent.linkedTo, record.id);
  assert.equal(worktreeIdForSession(agent.id!), record.id);
  sh(record.path, "rebase", "--abort");
  updateWorktree(record.id, { mergeStateJson: null });
});

test("a pi merge agent is recorded as pi and linked like a Claude one", async () => {
  const { record } = await conflictWithAgent("agentpi", "c.md");
  const real = settings.getSettings();
  vi.mocked(settings.getSettings).mockReturnValue({
    ...real,
    worktrees: {
      ...real.worktrees,
      mergeAgent: {
        ...real.worktrees.mergeAgent,
        provider: "openai-codex",
        modelId: "merge-model",
      },
    },
  });
  vi.spyOn(piModels, "findModelForProfile").mockResolvedValue({
    provider: "openai-codex",
    id: "merge-model",
  } as never);
  const acquireNew = vi.spyOn(piStore, "acquireNew").mockResolvedValue({
    sessionId: "agent-pi",
    sessionMode: "build",
  } as never);
  await mergeWorktree(record.id, "rebase");
  const opts = acquireNew.mock.calls[0]?.[3] as { cwd?: string } | undefined;
  assert.equal(acquireNew.mock.calls[0]?.[0], "workshop");
  assert.equal(opts?.cwd, record.path);
  assert.equal(worktreeIdForSession("agent-pi"), record.id);
  assert.equal(sessionStore.get("agent-pi")?.harness, "pi");
  assert.equal(sessionStore.get("agent-pi")?.mode, "build");
  sh(record.path, "rebase", "--abort");
  updateWorktree(record.id, { mergeStateJson: null });
});

test.each(["disabled Claude", "missing pi"] as const)(
  "%s merge models leave the conflict for manual resolution",
  async (kind) => {
    const disabled = kind === "disabled Claude";
    const { record, agent } = await conflictWithAgent(
      disabled ? "disabledclaude" : "missingpi",
      disabled ? "disabled-claude.md" : "missing-pi.md",
    );
    const real = settings.getSettings();
    vi.mocked(settings.getSettings).mockReturnValue({
      ...real,
      claudeSdk: { ...real.claudeSdk, enabled: false },
      worktrees: {
        ...real.worktrees,
        mergeAgent: disabled
          ? real.worktrees.mergeAgent
          : {
              ...real.worktrees.mergeAgent,
              provider: "openai-codex",
              modelId: "missing",
            },
      },
    });
    // Exercise preparation even if account selection would refuse earlier.
    const chosen = disabled ? "claude-default" : "default";
    const account = vi.spyOn(slots, "accountForSlot").mockResolvedValue(chosen);
    const lookup = vi
      .spyOn(piModels, "findModelForProfile")
      .mockResolvedValue(undefined);
    const acquireNew = vi
      .spyOn(piStore, "acquireNew")
      .mockRejectedValue(new Error("Unexpected engine creation"));
    try {
      await mergeWorktree(record.id, "rebase");
      assert.equal(mergePhase(record.id), "conflicts");
      assert.match(
        getWorktree(record.id)?.mergeStateJson ?? "",
        disabled
          ? /Claude SDK is disabled; configure a pi model for the merge agent/
          : /Merge-agent model openai-codex\/missing is not available/,
      );
      assert.equal(account.mock.calls.length, 1);
      assert.deepEqual(
        lookup.mock.calls,
        disabled ? [] : [[chosen, "openai-codex", "missing"]],
      );
      assert.equal(agent.id, undefined);
      assert.equal(acquireNew.mock.calls.length, 0);
    } finally {
      sh(record.path, "rebase", "--abort");
      updateWorktree(record.id, { mergeStateJson: null });
    }
  },
);

/* ---------------- checkout reads (`docs/workers.md`, W3b) ----------------- */

const {
  MALFORMED_ANSWERS,
  answerForPathForTests,
  answering,
  recordServedForTests,
} = await import("../test/workerAnswers.ts");
const { FILE_METHODS } = await import("../workerProtocol/fileMethods.ts");
const { WorkerMethodError } = await import("../workerProtocol/connection.ts");
const { captureNextNativeWatchForTests } = await import("../worker/watch.ts");
const { isWorkerFailure } = await import("../workers/fileClient.ts");
const { checkoutFilesOn } = await import("../checkoutFileAccess.ts");
const { pathExists: checkoutPathExists } = checkoutFilesOn(DEFAULT_WORKER_SIDE);
const { holdFileForTests } = await import("../fileReads.ts");
const { writeAsInProcessWorkerForTests } =
  await import("../workers/inProcessWorker.ts");

const INVALID_FRAME = new Uint8Array(8);
const mainMergeHead = join(repoPath, ".git", "MERGE_HEAD");

/** A worktree with one commit of its own on a new file. */
async function committedWorktree(name: string, projectId = "mg-proj") {
  const record = await createWorktree({ projectId, name });
  writeFileSync(join(record.path, `${name}.txt`), `${name}\n`);
  sh(record.path, "add", "-A");
  sh(record.path, "commit", "-m", `${name} work`);
  return record;
}

/** The error a malformed answer to `files.exists` of `path` gives. */
async function malformedExists(root: string, path: string): Promise<unknown> {
  const disarm = answerForPathForTests(
    FILE_METHODS.exists,
    path,
    answering(MALFORMED_ANSWERS[FILE_METHODS.exists]!),
  );
  try {
    await checkoutPathExists(root, path);
  } catch (error) {
    assert.ok(isWorkerFailure(error), String(error));
    return error;
  } finally {
    disarm();
  }
  assert.fail("expected a malformed answer");
}

/** The `nth` `files.exists` of `path` answered malformed. */
function malformedAt(path: string, nth = 1): () => void {
  let disarm = () => {};
  const at = (left: number): (() => void) =>
    answerForPathForTests(
      FILE_METHODS.exists,
      path,
      left === 1
        ? answering(MALFORMED_ANSWERS[FILE_METHODS.exists]!)
        : (payload, signal, real) => {
            disarm = at(left - 1);
            return real(payload, signal);
          },
    );
  disarm = at(nth);
  return () => disarm();
}

/** A `commit-msg` hook in the main checkout that refuses every commit. */
function refusingCommits(): () => void {
  const hook = join(repoPath, ".git", "hooks", "commit-msg");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  return () => rmSync(hook, { force: true });
}

const stateOf = (id: string) =>
  JSON.parse(getWorktree(id)!.mergeStateJson ?? "null") as {
    phase: string;
    conflictPaths?: string[];
    message?: string;
  } | null;

test("a merge serves the worktree's presence twice, before and under the lock", async () => {
  // Its own repository, whose git-dir watch is a substitute that reports
  // nothing. On the shared repository the watcher's status refresh, on its
  // debounce after the merge moves refs, also reads the checkout's presence,
  // and under load lands inside the recording: counts here are the merge's.
  const presenceRepo = join(tmp, "presencerepo");
  mkdirSync(presenceRepo);
  sh(presenceRepo, "init", "-b", "main");
  writeFileSync(join(presenceRepo, "readme.md"), "hello\n");
  sh(presenceRepo, "add", "-A");
  sh(presenceRepo, "commit", "-m", "init");
  projectStore.put({
    id: "mg-presence",
    name: "Merge Presence Project",
    key: "MGP",
    description: "",
    status: "active",
    localPaths: [{ path: presenceRepo, kind: "repo", match: "prefix" }],
    worktreeRoot: join(tmp, "wt-presence-root"),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const silentGitDir = captureNextNativeWatchForTests();
  const record = await committedWorktree("presence-served", "mg-presence");
  assert.equal(
    (await silentGitDir.subscribed).path,
    join(presenceRepo, ".git"),
    "the repository's only watch is the silent substitute",
  );
  const recorder = recordServedForTests([FILE_METHODS.exists]);
  try {
    await mergeWorktree(record.id, "squash");
  } finally {
    recorder.stop();
  }
  assert.equal(mergePhase(record.id), "done");
  // The merge's two; then the finished merge's status refresh
  // (`worktreeStatus.ts`) reads it once more.
  assert.deepEqual(
    recorder
      .pathsOf(FILE_METHODS.exists)
      .filter((path) => path === record.path),
    [record.path, record.path, record.path],
  );
});

test("a merge of a worktree whose directory is gone is refused as unknown", async () => {
  const record = await committedWorktree("presence-gone");
  rmSync(record.path, { recursive: true, force: true });
  try {
    await assert.rejects(
      () => mergeWorktree(record.id, "squash"),
      /^Error: Unknown worktree\.$/,
    );
    assert.equal(getWorktree(record.id)!.mergeStateJson, null);
  } finally {
    sh(repoPath, "worktree", "prune");
  }
});

test("a merge commit a hook refuses stays in conflicts with no paths, its MERGE_HEAD served", async () => {
  const record = await committedWorktree("hook-refused");
  const restore = refusingCommits();
  const recorder = recordServedForTests([FILE_METHODS.exists]);
  try {
    await mergeWorktree(record.id, "merge");
  } finally {
    recorder.stop();
    restore();
  }
  try {
    assert.ok(recorder.pathsOf(FILE_METHODS.exists).includes(mainMergeHead));
    assert.equal(stateOf(record.id)?.phase, "conflicts");
    assert.deepEqual(stateOf(record.id)?.conflictPaths, []);
  } finally {
    sh(repoPath, "merge", "--abort");
    updateWorktree(record.id, { mergeStateJson: null });
  }
});

test("a rebase a pre-rebase hook refuses fails, its markers served absent", async () => {
  const record = await committedWorktree("rebase-refused");
  writeFileSync(join(repoPath, "rebase-refused-main.txt"), "main moved\n");
  sh(repoPath, "add", "-A");
  sh(repoPath, "commit", "-m", "main moves past the worktree's base");
  // In the common hooks directory, which the worktree's rebase runs.
  const hook = join(repoPath, ".git", "hooks", "pre-rebase");
  writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const gitDir = sh(record.path, "rev-parse", "--absolute-git-dir").trim();
  const recorder = recordServedForTests([FILE_METHODS.exists]);
  try {
    await mergeWorktree(record.id, "rebase");
  } finally {
    recorder.stop();
    rmSync(hook, { force: true });
  }
  assert.deepEqual(
    recorder
      .pathsOf(FILE_METHODS.exists)
      .filter((path) => path.startsWith(`${gitDir}/`)),
    [join(gitDir, "rebase-merge"), join(gitDir, "rebase-apply")],
  );
  assert.equal(stateOf(record.id)?.phase, "failed");
  updateWorktree(record.id, { mergeStateJson: null });
});

test("boot reconciliation serves each strategy's markers", async () => {
  const merged = await committedWorktree("boot-merge-served");
  const rebased = await committedWorktree("boot-rebase-served");
  const gitDir = sh(rebased.path, "rev-parse", "--absolute-git-dir").trim();
  const conflicts = (strategy: string) =>
    JSON.stringify({ strategy, phase: "conflicts", startedAt: Date.now() });
  updateWorktree(merged.id, { mergeStateJson: conflicts("merge") });
  updateWorktree(rebased.id, { mergeStateJson: conflicts("rebase") });
  const recorder = recordServedForTests([FILE_METHODS.exists]);
  try {
    await reconcileWorktreeMergesOnBoot();
  } finally {
    recorder.stop();
    updateWorktree(merged.id, { mergeStateJson: null });
    updateWorktree(rebased.id, { mergeStateJson: null });
  }
  const served = recorder.pathsOf(FILE_METHODS.exists);
  assert.ok(served.includes(mainMergeHead));
  assert.deepEqual(
    served.filter((path) => path.startsWith(`${gitDir}/`)),
    [join(gitDir, "rebase-merge"), join(gitDir, "rebase-apply")],
  );
});

test("a Worker failure at the presence check rejects, and releases the claim", async () => {
  const record = await committedWorktree("presence-malformed");
  const expected = await malformedExists(record.path, record.path);
  const disarm = malformedAt(record.path);
  try {
    await assert.rejects(
      () => mergeWorktree(record.id, "squash"),
      (error) =>
        error instanceof Error && error.message === errorMessage(expected),
    );
  } finally {
    disarm();
  }
  assert.equal(getWorktree(record.id)!.mergeStateJson, null);
  // Not refused as already in progress: the pre-lock claim was released.
  await mergeWorktree(record.id, "squash");
  assert.equal(mergePhase(record.id), "done");
});

test("a coded refusal at the presence check rejects", async () => {
  const record = await committedWorktree("presence-refused");
  const disarm = answerForPathForTests(
    FILE_METHODS.exists,
    record.path,
    async () => {
      throw new WorkerMethodError("wrong_worker", "Not here.");
    },
  );
  try {
    const error = await mergeWorktree(record.id, "squash").then(
      () => assert.fail("expected a rejection"),
      (error: unknown) => error,
    );
    assert.ok(isWorkerFailure(error), String(error));
  } finally {
    disarm();
  }
  assert.equal(getWorktree(record.id)!.mergeStateJson, null);
});

test("a held presence check, a connection end, then release, rejects", async () => {
  const record = await committedWorktree("presence-held");
  const held = holdFileForTests(record.path, "exists");
  const pending = mergeWorktree(record.id, "squash").then(
    () => assert.fail("expected a rejection"),
    (error: unknown) => error,
  );
  await held.reached;
  writeAsInProcessWorkerForTests(INVALID_FRAME);
  held.release();
  const error = await pending;
  assert.match(String(error), /The Worker connection ended/);
  assert.ok(isWorkerFailure(error));
  assert.equal(getWorktree(record.id)!.mergeStateJson, null);
});

test("a Worker failure at the presence check under the lock rejects with no state", async () => {
  const record = await committedWorktree("locked-presence-malformed");
  const expected = await malformedExists(record.path, record.path);
  const disarm = malformedAt(record.path, 2);
  try {
    await assert.rejects(
      () => mergeWorktree(record.id, "squash"),
      (error) =>
        error instanceof Error && error.message === errorMessage(expected),
    );
  } finally {
    disarm();
  }
  assert.equal(getWorktree(record.id)!.mergeStateJson, null);
  assert.equal(mergePhase(record.id), "idle");
});

test("a Worker failure at the merge's MERGE_HEAD probe fails the merge, git state kept", async () => {
  const record = await committedWorktree("hook-malformed");
  const expected = await malformedExists(repoPath, mainMergeHead);
  const restore = refusingCommits();
  const disarm = malformedAt(mainMergeHead);
  try {
    await mergeWorktree(record.id, "merge");
  } finally {
    disarm();
    restore();
  }
  try {
    assert.equal(stateOf(record.id)?.phase, "failed");
    assert.equal(stateOf(record.id)?.message, errorMessage(expected));
    assert.ok(existsSync(mainMergeHead));
  } finally {
    sh(repoPath, "merge", "--abort");
    updateWorktree(record.id, { mergeStateJson: null });
  }
});

test("a Worker failure at boot reconciliation's MERGE_HEAD probe rejects it", async () => {
  const record = await committedWorktree("boot-malformed");
  updateWorktree(record.id, {
    mergeStateJson: JSON.stringify({
      strategy: "merge",
      phase: "conflicts",
      startedAt: Date.now(),
    }),
  });
  const expected = await malformedExists(repoPath, mainMergeHead);
  const disarm = malformedAt(mainMergeHead);
  try {
    await assert.rejects(
      () => reconcileWorktreeMergesOnBoot(),
      (error) =>
        error instanceof Error && error.message === errorMessage(expected),
    );
  } finally {
    disarm();
    updateWorktree(record.id, { mergeStateJson: null });
  }
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

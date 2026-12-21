/**
 * `prepareFork`: each engine's cut and refusals, and the parent's worktree
 * edge carried to the child.
 *   pnpm --filter @assistant/server test src/harnesses/fork.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "harness-fork-test-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

const { prepareFork } = await import("./fork.ts");
const { claudeSdkStore } = await import("../claudeSdk/claudeSdkStore.ts");
const { piStore } = await import("../piSdk/piStore.ts");
const worktreeStore = await import("../db/worktreeStore.ts");
const worktreeAdmission = await import("../db/worktreeAdmission.ts");
const { sessionStore } = await import("../db/sessionStore.ts");
const { getDb } = await import("../db/index.ts");
const { sessionRuntime } = await import("../session/runtimeInstance.ts");
const leases = await import("../session/sessionRunLease.ts");
const { CheckoutEdgeChangedError } = await import("../worktrees/sessionCwd.ts");
const worktrees = await import("../worktrees/worktrees.ts");
const compaction = await import("./compactionWindow.ts");
const { piNativeFile } = await import("../sessionStorage.ts");
const { claudeConfigDir, createCredentialProfile } =
  await import("../credentialProfiles.ts");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
  leases.resetSessionRunLeasesForTests();
});

const request = {
  id: "parent",
  kind: "developer",
  file: "/sessions/parent.jsonl",
  entryId: "entry-2",
} as const;

test("a Claude fork the transcript cannot cut is refused before anything is written", () => {
  const fork = vi.spyOn(claudeSdkStore, "forkSession");
  assert.deepEqual(
    prepareFork("claude-sdk", {
      ...request,
      position: "before",
      anchors: { entryFound: true, own: "native-2" },
    }),
    {
      refusal:
        "Failed to fork session: there is nothing before this prompt to branch from.",
    },
  );
  assert.deepEqual(
    prepareFork("claude-sdk", {
      ...request,
      position: "at",
      anchors: { entryFound: true },
    }),
    {
      refusal:
        "Failed to fork session: this message has no provider anchor to branch from.",
    },
  );
  assert.equal(fork.mock.calls.length, 0);
});

test("a pi fork without the entry's own anchor is refused before pi branches", () => {
  const fork = vi.spyOn(piStore, "forkSession");
  assert.deepEqual(
    prepareFork("pi", {
      ...request,
      position: "at",
      anchors: { entryFound: true },
    }),
    {
      refusal:
        "Failed to fork session: this message has no provider anchor to branch from.",
    },
  );
  assert.equal(fork.mock.calls.length, 0);
});

test("a Claude fork cuts at the chosen turn and carries the parent's worktree", async () => {
  vi.spyOn(worktreeStore, "worktreeIdForSession").mockImplementation((id) =>
    id === "parent" ? "wt-parent" : undefined,
  );
  const links: string[] = [];
  vi.spyOn(worktreeStore, "linkSessionToWorktree").mockImplementation(
    (sessionId, worktreeId) => void links.push(`${sessionId}->${worktreeId}`),
  );
  const fork = vi
    .spyOn(claudeSdkStore, "forkSession")
    .mockImplementation(async (parentId) => {
      const parent = sessionStore.get(parentId);
      sessionStore.claimScope({
        id: "child",
        harness: "claude-sdk",
        agentType: "developer",
        ...(parent?.requiresEnterprise ? { requiresEnterprise: true } : {}),
      });
      return { sessionId: "child" } as never;
    });

  sessionStore.upsert({
    id: "parent",
    harness: "claude-sdk",
    agentType: "developer",
    requiresEnterprise: true,
  });
  const prepared = prepareFork("claude-sdk", {
    ...request,
    position: "at",
    anchors: { entryFound: true, own: "native-2" },
  });
  assert.ok("fork" in prepared);
  const child = await prepared.fork();

  assert.equal(child.sessionId, "child");
  assert.equal(sessionStore.get("child")?.requiresEnterprise, true);
  assert.equal(fork.mock.calls[0]?.[0], "parent");
  assert.deepEqual(
    { ...fork.mock.calls[0]?.[1], forkOrigin: undefined },
    {
      anchor: "native-2",
      keepThroughEntryId: "entry-2",
      expectedWorktreeId: "wt-parent",
      unlinked: false,
      forkOrigin: undefined,
    },
  );
  assert.equal(fork.mock.calls[0]?.[1].forkOrigin.parentEntryId, "entry-2");
  assert.deepEqual(links, ["child->wt-parent"]);
});

test("a fork of a session whose worktree is being removed is refused before the engine forks", async () => {
  vi.spyOn(worktreeStore, "worktreeIdForSession").mockImplementation((id) =>
    id === "parent" ? "wt-retiring" : undefined,
  );
  const fork = vi.spyOn(claudeSdkStore, "forkSession");
  const prepared = prepareFork("claude-sdk", {
    ...request,
    position: "at",
    anchors: { entryFound: true, own: "native-2" },
  });
  assert.ok("fork" in prepared);
  const release = worktreeAdmission.enterWorktreeRemoval("wt-retiring");
  try {
    await assert.rejects(
      prepared.fork(),
      worktreeAdmission.WorktreeBeingRemovedError,
    );
  } finally {
    release();
  }
  assert.equal(fork.mock.calls.length, 0);
});

function insertWorktree(id: string): void {
  worktreeStore.insertWorktree({
    id,
    projectId: "proj",
    mainRepoRoot: join(tmp, "main"),
    path: join(tmp, id),
    branch: id,
    baseBranch: "main",
    baseCommit: "0".repeat(40),
    status: "active",
    mergeStateJson: null,
    branchCleanupOid: null,
    createdAt: 1,
    updatedAt: 1,
    removedAt: null,
  });
}

function prepareCheckoutFork(
  id: string,
  harness: "pi" | "claude-sdk",
  wt?: string,
) {
  sessionStore.upsert({ id, harness, agentType: "developer" });
  if (wt) worktreeStore.linkSessionToWorktree(id, wt);
  const prepared = prepareFork(harness, {
    ...request,
    id,
    position: harness === "pi" ? "before" : "at",
    anchors: { entryFound: true, own: "native-2" },
  });
  assert.ok("fork" in prepared);
  return prepared.fork;
}

function fakeChild(
  id: string,
  harness: "pi" | "claude-sdk" = "claude-sdk",
): never {
  sessionStore.claimScope({ id, harness, agentType: "developer" });
  return { sessionId: id } as never;
}

function assertRemovalAvailable(wt: string): void {
  const release = leases.reserveWorktreeForRemoval(wt, "test removal");
  assert.ok(release);
  release();
}

test("a spawned checkout refuses removal inside the fork and through the child link", async () => {
  const wt = "wt-r2";
  insertWorktree(wt);
  const run = prepareCheckoutFork("r2-parent", "claude-sdk", wt);
  const hold = vi.spyOn(leases, "beginWorktreeFork");
  vi.spyOn(claudeSdkStore, "forkSession").mockImplementationOnce(async () => {
    const release = leases.reserveWorktreeForRemoval(wt, "test removal");
    release?.();
    assert.equal(release, undefined, "cannot reserve during the native fork");
    return fakeChild("r2-child");
  });
  const link = worktreeStore.linkSessionToWorktree;
  vi.spyOn(worktreeStore, "linkSessionToWorktree").mockImplementationOnce(
    (id, worktree) => {
      const release = leases.reserveWorktreeForRemoval(wt, "test removal");
      release?.();
      assert.equal(
        release,
        undefined,
        "cannot reserve at the child link either",
      );
      link(id, worktree);
    },
  );
  const child = await run();
  assert.deepEqual(hold.mock.calls, [[wt]]);
  assert.equal(worktreeStore.worktreeIdForSession(child.sessionId), wt);
  assertRemovalAvailable(wt);
});

test("the child links to the checkout consumed by the engine, not the parent's replacement", async () => {
  const wt = "wt-captured";
  const other = "wt-other";
  insertWorktree(wt);
  insertWorktree(other);
  const parent = "captured-parent";
  const run = prepareCheckoutFork(parent, "claude-sdk", wt);
  vi.spyOn(claudeSdkStore, "forkSession").mockImplementationOnce(async () => {
    // The engine has consumed the original edge before this relink.
    worktreeStore.linkSessionToWorktree(parent, other);
    assertRemovalAvailable(other);
    return fakeChild("captured-child");
  });
  const child = await run();
  assert.equal(worktreeStore.worktreeIdForSession(parent), other);
  assert.equal(worktreeStore.worktreeIdForSession(child.sessionId), wt);
  assertRemovalAvailable(wt);
});

for (const stage of ["engine", "edge", "link", "compaction"] as const) {
  test(`a ${stage} failure releases the fork hold and permits retry`, async () => {
    const wt = `wt-fail-${stage}`;
    insertWorktree(wt);
    const run = prepareCheckoutFork(`parent-${stage}`, "claude-sdk", wt);
    const first = `first-${stage}`;
    const retry = `retry-${stage}`;
    const error =
      stage === "edge"
        ? new CheckoutEdgeChangedError()
        : new Error(`injected ${stage} failure`);
    const fork = vi
      .spyOn(claudeSdkStore, "forkSession")
      .mockImplementationOnce(async () => {
        if (stage === "edge" || stage === "engine") throw error;
        return fakeChild(first);
      })
      .mockImplementationOnce(async () => fakeChild(retry));
    const link = vi.spyOn(worktreeStore, "linkSessionToWorktree");
    if (stage === "link")
      link.mockImplementationOnce(() => {
        throw error;
      });
    if (stage === "compaction")
      vi.spyOn(compaction, "inheritCompactionWindow").mockRejectedValueOnce(
        error,
      );
    await assert.rejects(run(), error);
    assert.equal(
      link.mock.calls.length,
      stage === "engine" || stage === "edge" ? 0 : 1,
    );
    assert.equal(
      worktreeStore.worktreeIdForSession(first),
      stage === "compaction" ? wt : undefined,
    );
    assertRemovalAvailable(wt);
    assert.equal((await run()).sessionId, retry);
    assert.equal(fork.mock.calls.length, 2);
    assert.equal(worktreeStore.worktreeIdForSession(retry), wt);
    assertRemovalAvailable(wt);
  });
}

test("parallel forks hold the same checkout until the last child is linked", async () => {
  const wt = "wt-concurrent";
  insertWorktree(wt);
  const run = prepareCheckoutFork("concurrent-parent", "claude-sdk", wt);
  let resume!: () => void;
  const blocked = new Promise<void>((resolve) => {
    resume = resolve;
  });
  vi.spyOn(claudeSdkStore, "forkSession")
    .mockImplementationOnce(async () => {
      await blocked;
      return fakeChild("concurrent-last");
    })
    .mockImplementationOnce(async () => fakeChild("concurrent-first"));
  const pending = run();
  try {
    const first = await run();
    assert.equal(worktreeStore.worktreeIdForSession(first.sessionId), wt);
    const release = leases.reserveWorktreeForRemoval(wt, "test removal");
    release?.();
    assert.equal(release, undefined);
  } finally {
    resume();
    await pending;
  }
  assert.equal(
    worktreeStore.worktreeIdForSession((await pending).sessionId),
    wt,
  );
  assertRemovalAvailable(wt);
});

test("main is inherited and broadcast as usual without taking a fork hold", async () => {
  const wt = "main:proj";
  const run = prepareCheckoutFork("main-parent", "claude-sdk", wt);
  const hold = vi.spyOn(leases, "beginWorktreeFork");
  const broadcast = vi
    .spyOn(worktrees, "broadcastWorktreeEdgeChange")
    .mockImplementation(() => {});
  vi.spyOn(claudeSdkStore, "forkSession").mockImplementationOnce(async () => {
    assertRemovalAvailable(wt);
    return fakeChild("main-child");
  });
  assert.equal(worktreeStore.worktreeIdForSession((await run()).sessionId), wt);
  assert.equal(broadcast.mock.calls.length, 1);
  assert.deepEqual(hold.mock.calls, []);
});

for (const harness of ["pi", "claude-sdk"] as const) {
  test(`${harness} receives the exact expected edge and only starts unlinked after removal`, async () => {
    const hold = vi.spyOn(leases, "beginWorktreeFork");
    for (const state of ["active", "removed", "none"] as const) {
      const wt = `wt-${harness}-${state}`;
      if (state !== "none") insertWorktree(wt);
      const expectedWorktreeId = state === "none" ? undefined : wt;
      const run = prepareCheckoutFork(
        `${wt}-parent`,
        harness,
        expectedWorktreeId,
      );
      if (state === "removed") worktreeStore.markWorktreeRemovedForTests(wt);
      const childId = `${wt}-child`;
      const engine = async () => {
        if (state !== "active") assertRemovalAvailable(wt);
        return fakeChild(childId, harness);
      };
      const pi = vi
        .spyOn(piStore, "forkSession")
        .mockImplementationOnce(engine);
      const claude = vi
        .spyOn(claudeSdkStore, "forkSession")
        .mockImplementationOnce(engine);
      await run();
      const opts =
        harness === "pi" ? pi.mock.calls[0]?.[5] : claude.mock.calls[0]?.[1];
      assert.ok(opts);
      assert.ok(
        "expectedWorktreeId" in opts,
        "absent and explicitly undefined have different meanings",
      );
      assert.equal(opts.expectedWorktreeId, expectedWorktreeId);
      assert.equal(opts.unlinked, state === "removed");
      assert.equal(
        worktreeStore.worktreeIdForSession(childId),
        state === "active" ? wt : undefined,
      );
      pi.mockRestore();
      claude.mockRestore();
    }
    assert.deepEqual(hold.mock.calls, [[`wt-${harness}-active`]]);
  });
}

test("a pi engine claims inherited enterprise metadata before returning its fork", async () => {
  const parentId = "pi-enterprise-parent";
  const childId = "pi-enterprise-child";
  sessionStore.upsert({
    id: parentId,
    harness: "pi",
    agentType: "developer",
    requiresEnterprise: true,
  });
  vi.spyOn(piStore, "forkSession").mockImplementation(async () => {
    const parent = sessionStore.get(parentId);
    sessionStore.claimScope({
      id: childId,
      harness: "pi",
      agentType: "developer",
      ...(parent?.requiresEnterprise ? { requiresEnterprise: true } : {}),
    });
    return { sessionId: childId } as never;
  });
  const prepared = prepareFork("pi", {
    ...request,
    id: parentId,
    file: "/sessions/pi-enterprise-parent.jsonl",
    position: "before",
    anchors: { entryFound: true, own: "native-2" },
  });
  assert.ok("fork" in prepared);
  await prepared.fork();
  assert.equal(sessionStore.get(childId)?.requiresEnterprise, true);
});

test("a fork inherits the parent's stored compaction window", async () => {
  sessionStore.upsert({
    id: "window-parent",
    harness: "claude-sdk",
    agentType: "developer",
  });
  sessionStore.setCompactionWindow("window-parent", 180_000);
  const applied: Array<number | null> = [];
  vi.spyOn(claudeSdkStore, "forkSession").mockImplementation(async () => {
    sessionStore.upsert({
      id: "window-child",
      harness: "claude-sdk",
      agentType: "developer",
    });
    return {
      sessionId: "window-child",
      applyCompactionWindow: async (tokens: number | null) => {
        applied.push(tokens);
        return {};
      },
      broadcastState: () => {},
    } as never;
  });
  const prepared = prepareFork("claude-sdk", {
    ...request,
    id: "window-parent",
    position: "at",
    anchors: { entryFound: true, own: "native-2" },
  });
  assert.ok("fork" in prepared);
  await prepared.fork();
  assert.equal(sessionStore.get("window-child")?.compactionWindow, 180_000);
  assert.deepEqual(applied, [180_000]);
});

test("a fork copies none of the parent's held inputs, and the parent keeps them", async () => {
  const queue = await import("../promptQueue.ts");
  const { promptQueueStore } = await import("../db/promptQueueStore.ts");
  vi.spyOn(claudeSdkStore, "forkSession").mockImplementation(async () => {
    sessionStore.claimScope({
      id: "held-child",
      harness: "claude-sdk",
      agentType: "developer",
    });
    return { sessionId: "held-child" } as never;
  });
  sessionStore.upsert({
    id: "held-parent",
    harness: "claude-sdk",
    agentType: "developer",
  });
  queue.holdInput("held-parent", "/review-pr 7");
  const prepared = prepareFork("claude-sdk", {
    ...request,
    id: "held-parent",
    position: "at",
    anchors: { entryFound: true, own: "native-2" },
  });
  assert.ok("fork" in prepared);
  const child = await prepared.fork();
  assert.deepEqual(queue.promptQueueField(child.sessionId), {});
  assert.deepEqual(
    promptQueueStore.listHeld("held-parent").map((input) => input.text),
    ["/review-pr 7"],
  );
});

/**
 * Give `id` the bindings listed, in seq order, the last one active. Each is
 * `[harness, account, native id, startedSeq, resumedSeq?]`.
 */
function seedBindings(
  id: string,
  bindings: Array<
    [
      "pi" | "claude-sdk",
      string,
      string | null,
      number,
      number | null,
      string | null,
    ]
  >,
): void {
  const [first] = bindings;
  assert.ok(
    sessionStore.upsert({
      id,
      harness: first![0],
      agentType: "developer",
      credentialProfileId: first![1],
    }),
  );
  getDb()
    .prepare("DELETE FROM session_engine_binding WHERE session_id = ?")
    .run(id);
  bindings.forEach(
    ([harness, account, native, startedSeq, resumed, model], i) =>
      getDb()
        .prepare(
          `INSERT INTO session_engine_binding (
           session_id, seq, harness, credential_profile_id, provider, model,
           thinking_level, native_session_id, started_seq, started_run_id,
           resumed_seq, created_at_ms, ended_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, 'high', ?, ?, NULL, ?, ?, ?)`,
        )
        .run(
          id,
          i + 1,
          harness,
          account,
          harness === "pi" ? "openai-codex" : "claude",
          model,
          native,
          startedSeq,
          resumed,
          i + 1,
          i === bindings.length - 1 ? null : i + 2,
        ),
  );
}

/** A log for `forkAnchors`: `[seq, own anchor?]` per entry, ids `e<seq>`. */
function fakeLog(entries: Array<[number, string?]>) {
  return vi
    .spyOn(sessionRuntime, "forkAnchors")
    .mockImplementation((_id, entryId, nativeHolds) => {
      const index = entries.findIndex(([seq]) => `e${seq}` === entryId);
      if (index < 0) return { entryFound: false };
      const [seq, own] = entries[index]!;
      for (let i = index - 1; i >= 0; i--) {
        const [previousSeq, previous] = entries[i]!;
        if (!previous || (nativeHolds && !nativeHolds(previousSeq))) continue;
        return {
          entryFound: true,
          seq,
          ...(own ? { own } : {}),
          previous,
          previousEntryId: `e${previousSeq}`,
        };
      }
      return { entryFound: true, seq, ...(own ? { own } : {}) };
    });
}

test("a fork from an entry an earlier Claude binding wrote cuts that Claude session, on its account and model", async () => {
  const id = "claude-then-pi";
  seedBindings(id, [
    ["claude-sdk", "cp_claude", "native-claude", 0, null, "opus"],
    ["pi", "cp_pi", id, 10, null, "gpt-5.6-sol"],
  ]);
  fakeLog([
    [2, "claude-u"],
    [3, "claude-a"],
    [12, "pi-a"],
  ]);
  const claudeFork = vi
    .spyOn(claudeSdkStore, "forkSession")
    .mockResolvedValue({ sessionId: "child-c" } as never);
  const piFork = vi.spyOn(piStore, "forkSession");
  // The session runs on pi now; the entry is Claude's.
  const anchors = sessionRuntime.forkAnchors(id, "e3");
  const prepared = prepareFork("pi", {
    ...request,
    id,
    entryId: "e3",
    position: "at",
    anchors,
  });
  assert.ok("fork" in prepared);
  await prepared.fork();
  assert.equal(piFork.mock.calls.length, 0);
  assert.equal(claudeFork.mock.calls[0]?.[0], id);
  assert.equal(claudeFork.mock.calls[0]?.[1].anchor, "claude-a");
  assert.deepEqual(claudeFork.mock.calls[0]?.[1].binding, {
    nativeSessionId: "native-claude",
    credentialProfileId: "cp_claude",
    modelId: "opus",
    thinkingLevel: "high",
  });
});

test("a fork from an entry an earlier pi binding wrote cuts pi's transcript on its account", async () => {
  const id = "pi-then-claude";
  seedBindings(id, [
    ["pi", "cp_pi", id, 0, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_claude", "native-claude", 10, null, "opus"],
  ]);
  fakeLog([
    [2, "pi-u"],
    [3, "pi-a"],
    [12, "claude-a"],
  ]);
  const piFork = vi
    .spyOn(piStore, "forkSession")
    .mockResolvedValue({ sessionId: "child-p" } as never);
  const claudeFork = vi.spyOn(claudeSdkStore, "forkSession");
  const prepared = prepareFork("claude-sdk", {
    ...request,
    id,
    // The active binding's file names Claude's record, never pi's transcript.
    file: "/claude/record.json",
    entryId: "e3",
    position: "before",
    anchors: sessionRuntime.forkAnchors(id, "e3"),
  });
  assert.ok("fork" in prepared);
  await prepared.fork();
  assert.equal(claudeFork.mock.calls.length, 0);
  const [kind, file, anchor, position, entryId, cut] = piFork.mock.calls[0]!;
  assert.deepEqual(
    { kind, file, anchor, position, entryId, cut },
    {
      kind: "developer",
      file: piNativeFile(id, id),
      anchor: "pi-a",
      position: "before",
      entryId: "e3",
      cut: {
        credentialProfileId: "cp_pi",
        expectedWorktreeId: undefined,
        unlinked: false,
      },
    },
  );
});

test("a fork from the active binding after a switch cuts it, never at another engine's anchor", async () => {
  const id = "pi-then-claude-active";
  seedBindings(id, [
    ["pi", "cp_pi", id, 0, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_claude", "native-claude", 10, null, "opus"],
  ]);
  // Claude's first prompt on its fresh session: what precedes it is pi's.
  fakeLog([
    [3, "pi-a"],
    [11, "claude-u"],
    [12, "claude-a"],
  ]);
  const claudeFork = vi.spyOn(claudeSdkStore, "forkSession");
  assert.deepEqual(
    prepareFork("claude-sdk", {
      ...request,
      id,
      entryId: "e11",
      position: "before",
      anchors: sessionRuntime.forkAnchors(id, "e11"),
    }),
    {
      refusal:
        "Failed to fork session: there is nothing before this prompt to branch from.",
    },
  );
  assert.equal(claudeFork.mock.calls.length, 0);
});

test("a fork on a return finds its cut in the Claude session the return resumed", async () => {
  const id = "claude-pi-claude";
  seedBindings(id, [
    ["claude-sdk", "cp_claude", "native-claude", 0, null, "opus"],
    ["pi", "cp_pi", id, 10, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_claude", "native-claude", 20, 1, "sonnet"],
  ]);
  fakeLog([
    [3, "claude-a"],
    [12, "pi-a"],
    [21, "claude-u2"],
  ]);
  const claudeFork = vi
    .spyOn(claudeSdkStore, "forkSession")
    .mockResolvedValue({ sessionId: "child-r" } as never);
  const prepared = prepareFork("claude-sdk", {
    ...request,
    id,
    entryId: "e21",
    position: "before",
    anchors: sessionRuntime.forkAnchors(id, "e21"),
  });
  assert.ok("fork" in prepared);
  await prepared.fork();
  // pi's entry sits between them, but it is not in this native session.
  assert.equal(claudeFork.mock.calls[0]?.[1].anchor, "claude-a");
  assert.equal(claudeFork.mock.calls[0]?.[1].keepThroughEntryId, "e3");
  assert.deepEqual(claudeFork.mock.calls[0]?.[1].binding, {
    nativeSessionId: "native-claude",
    credentialProfileId: "cp_claude",
    modelId: "sonnet",
    thinkingLevel: "high",
  });
});

test("a session that never switched forks exactly as before", async () => {
  const id = "never-switched";
  sessionStore.upsert({
    id,
    harness: "claude-sdk",
    agentType: "developer",
    credentialProfileId: "cp_claude",
  });
  const anchors = vi.spyOn(sessionRuntime, "forkAnchors");
  const claudeFork = vi
    .spyOn(claudeSdkStore, "forkSession")
    .mockResolvedValue({ sessionId: "child-n" } as never);
  const prepared = prepareFork("claude-sdk", {
    ...request,
    id,
    position: "at",
    anchors: { entryFound: true, own: "native-2", seq: 4 },
  });
  assert.ok("fork" in prepared);
  await prepared.fork();
  assert.equal(anchors.mock.calls.length, 0);
  assert.equal("binding" in claudeFork.mock.calls[0]![1], false);
});

/** Put native Claude transcript `native` in `account`'s store. */
function holds(account: string, native: string): void {
  const project = join(claudeConfigDir(account), "projects", "p");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${native}.jsonl`), "{}\n");
}

/**
 * Fork `id` at `e<seq>` and answer what it cut: the Claude binding the store
 * was handed, or pi's account.
 */
async function forkAt(
  id: string,
  seq: number,
  position: "at" | "before" = "at",
): Promise<
  | { claude: { nativeSessionId?: string; credentialProfileId?: string } }
  | { pi: unknown }
> {
  const claudeFork = vi
    .spyOn(claudeSdkStore, "forkSession")
    .mockResolvedValue({ sessionId: `child-${seq}` } as never);
  const piFork = vi
    .spyOn(piStore, "forkSession")
    .mockResolvedValue({ sessionId: `child-${seq}` } as never);
  try {
    const prepared = prepareFork("claude-sdk", {
      ...request,
      id,
      entryId: `e${seq}`,
      position,
      anchors: sessionRuntime.forkAnchors(id, `e${seq}`),
    });
    assert.ok("fork" in prepared, `e${seq} forks`);
    await prepared.fork();
    const claude = claudeFork.mock.calls[0]?.[1].binding;
    if (claude) return { claude };
    return { pi: piFork.mock.calls[0]?.[5] };
  } finally {
    claudeFork.mockRestore();
    piFork.mockRestore();
  }
}

/** Each binding of a five-binding chain writes two entries, pi's at its own range. */
const CHAIN_LOG: Array<[number, string]> = [
  [2, "c1-u"],
  [3, "c1-a"],
  [12, "p2-u"],
  [13, "p2-a"],
  [22, "c3-u"],
  [23, "c3-a"],
  [32, "p4-u"],
  [33, "p4-a"],
  [42, "c5-u"],
  [43, "c5-a"],
];

test("a fork at each binding of a long chain cuts each native session where it lives: Claude A, pi, Claude B, pi, Claude A (F036)", async () => {
  const id = "chain-plain";
  seedBindings(id, [
    ["claude-sdk", "cp_chain_a", "native-plain", 0, null, "opus"],
    ["pi", "cp_pi", id, 10, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_chain_b", "native-plain", 20, 1, "opus"],
    ["pi", "cp_pi", id, 30, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_chain_a", "native-plain", 40, 3, "opus"],
  ]);
  // Both returns moved the one native session: A, then B, then back to A.
  holds("cp_chain_a", "native-plain");
  fakeLog(CHAIN_LOG);
  for (const seq of [3, 23, 43])
    assert.deepEqual(
      await forkAt(id, seq),
      {
        claude: {
          nativeSessionId: "native-plain",
          credentialProfileId: "cp_chain_a",
          modelId: "opus",
          thinkingLevel: "high",
        },
      },
      `e${seq}`,
    );
  for (const seq of [13, 33])
    assert.deepEqual(
      await forkAt(id, seq, "before"),
      {
        pi: {
          credentialProfileId: "cp_pi",
          expectedWorktreeId: undefined,
          unlinked: false,
        },
      },
      `e${seq}`,
    );
});

test("a clear on a later binding stops the move of the earlier native session: a fork of the first binding reads it where it stayed (F036)", async () => {
  const id = "chain-cleared";
  // B resumed N, was cleared and started M; the return to A moved only M.
  seedBindings(id, [
    ["claude-sdk", "cp_clear_a", "native-n", 0, null, "opus"],
    ["pi", "cp_pi", id, 10, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_clear_b", "native-m", 20, 1, "opus"],
    ["pi", "cp_pi", id, 30, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_clear_a", "native-m", 40, 3, "opus"],
  ]);
  holds("cp_clear_b", "native-n");
  holds("cp_clear_a", "native-m");
  fakeLog(CHAIN_LOG);
  const cut = async (seq: number) => {
    const forked = await forkAt(id, seq);
    assert.ok("claude" in forked);
    return [
      forked.claude.nativeSessionId,
      forked.claude.credentialProfileId,
    ] as const;
  };
  assert.deepEqual(await cut(3), ["native-n", "cp_clear_b"]);
  assert.deepEqual(await cut(23), ["native-m", "cp_clear_a"]);
  assert.deepEqual(await cut(43), ["native-m", "cp_clear_a"]);
});

test("a clear on the first binding before any move: its new native session is followed, the cleared one never (F036)", async () => {
  const id = "chain-first-cleared";
  // The first binding cleared N and started M before the session left
  // Claude; the return to B moved M, and N stayed on A.
  seedBindings(id, [
    ["claude-sdk", "cp_first_a", "native-m1", 0, null, "opus"],
    ["pi", "cp_pi", id, 10, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_first_b", "native-m1", 20, 1, "opus"],
  ]);
  holds("cp_first_a", "native-n1");
  holds("cp_first_b", "native-m1");
  fakeLog(CHAIN_LOG.slice(0, 6));
  for (const seq of [3, 23]) {
    const forked = await forkAt(id, seq);
    assert.ok("claude" in forked);
    assert.equal(forked.claude.nativeSessionId, "native-m1");
    assert.equal(forked.claude.credentialProfileId, "cp_first_b", `e${seq}`);
  }
});

test("a native session a clear left behind is found after an account move carried only the new one (F036)", async () => {
  const id = "chain-cleared-moved";
  // B resumed N, was cleared and started M, then moved in place to C: the
  // move carried M, and no binding names B any more.
  const b = createCredentialProfile({
    name: "Left behind",
    provider: "claude",
  });
  seedBindings(id, [
    ["claude-sdk", "cp_moved_a", "native-n2", 0, null, "opus"],
    ["pi", "cp_pi", id, 10, null, "gpt-5.6-sol"],
    ["claude-sdk", "cp_moved_c", "native-m2", 20, 1, "opus"],
  ]);
  holds(b.id, "native-n2");
  holds("cp_moved_c", "native-m2");
  fakeLog(CHAIN_LOG.slice(0, 6));
  const forked = await forkAt(id, 3);
  assert.ok("claude" in forked);
  assert.equal(forked.claude.nativeSessionId, "native-n2");
  assert.equal(forked.claude.credentialProfileId, b.id);
});

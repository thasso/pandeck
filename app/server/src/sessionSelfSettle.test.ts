/**
 * A session settling itself — and removing its own worktree first — is checked
 * when it asks and carried out only once the turn that asked has completed.
 * What is tested here is that split: what refuses at once, what a completed,
 * stopped or failed turn does with the request, and that a refusal at turn end
 * becomes a notice instead of a settle.
 *
 * Run:
 *   pnpm --filter @assistant/server test src/sessionSelfSettle.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import type { WorktreeRetireResponse } from "@assistant/shared";
import type { AgentStopReason } from "@assistant/shared/session";

const completion = vi.hoisted(() => ({
  listener: undefined as
    ((sessionId: string, stopReason: AgentStopReason) => void) | undefined,
}));

vi.mock("./session/runtime/liveSession.ts", () => ({
  subscribeSessionRunCompleted: (
    listener: (sessionId: string, stopReason: AgentStopReason) => void,
  ) => {
    completion.listener = listener;
    return () => {
      completion.listener = undefined;
    };
  },
}));

const {
  installSessionSelfSettle,
  requestSelfSettle,
  setSelfSettleOperationsForTests,
} = await import("./sessionSelfSettle.ts");

const SESSION = "session-1";
const WORKTREE = "wt-1";

let calls: string[];
let deferred: (() => void)[];
let uninstall: () => void;

function retired(): WorktreeRetireResponse {
  return {
    worktreeId: WORKTREE,
    status: "retired",
    branch: "feature",
    baseBranch: "main",
    branchDeleted: true,
    settledSessions: 1,
    deliveryVerified: true,
  };
}

function refusedRetire(refusal: string): WorktreeRetireResponse {
  return {
    worktreeId: WORKTREE,
    status: "refused",
    branch: "feature",
    baseBranch: "main",
    refusal,
    refusalKind: "git-guard",
  };
}

function operations(
  overrides: Parameters<typeof setSelfSettleOperationsForTests>[0] = {},
) {
  setSelfSettleOperationsForTests({
    worktreeIdForSession: () => WORKTREE,
    isDirectlyOwned: () => true,
    preflightRemoval: async (worktreeId, sessionId, force) => {
      calls.push(`preflight ${worktreeId} ${sessionId} force=${force}`);
      return undefined;
    },
    retire: async (worktreeId, force) => {
      calls.push(`retire ${worktreeId} force=${force}`);
      return retired();
    },
    settle: async (sessionId) => {
      calls.push(`settle ${sessionId}`);
      return undefined;
    },
    notice: async (sessionId, message) => {
      calls.push(`notice ${sessionId}: ${message}`);
    },
    defer: (run) => {
      deferred.push(run);
    },
    ...overrides,
  });
}

/** Complete the turn, then run what it deferred and let it finish. */
async function completeTurn(stopReason: AgentStopReason = "end") {
  completion.listener?.(SESSION, stopReason);
  for (const run of deferred.splice(0)) run();
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  calls = [];
  deferred = [];
  operations();
  uninstall = installSessionSelfSettle();
});

afterEach(() => {
  uninstall();
  setSelfSettleOperationsForTests(undefined);
});

test("removal is checked when asked and carried out after the turn completes", async () => {
  const answer = await requestSelfSettle(SESSION, { removeWorktree: true });
  assert.deepEqual(answer, { worktreeId: WORKTREE });
  assert.deepEqual(calls, [`preflight ${WORKTREE} ${SESSION} force=false`]);

  await completeTurn();
  assert.deepEqual(calls.slice(1), [
    `retire ${WORKTREE} force=false`,
    `settle ${SESSION}`,
  ]);
});

test("a plain settle touches no worktree", async () => {
  assert.deepEqual(await requestSelfSettle(SESSION), {});
  await completeTurn();
  assert.deepEqual(calls, [`settle ${SESSION}`]);
});

test("force is carried through to the removal", async () => {
  await requestSelfSettle(SESSION, { removeWorktree: true, force: true });
  await completeTurn();
  assert.deepEqual(calls, [
    `preflight ${WORKTREE} ${SESSION} force=true`,
    `retire ${WORKTREE} force=true`,
    `settle ${SESSION}`,
  ]);
});

test("a preflight refusal throws and schedules nothing", async () => {
  operations({
    preflightRemoval: async () =>
      "Worktree has uncommitted changes. Commit them or force-remove to discard.",
  });
  await assert.rejects(
    requestSelfSettle(SESSION, { removeWorktree: true }),
    /uncommitted changes/,
  );
  await completeTurn();
  assert.deepEqual(calls, []);
});

test("the main checkout is refused before any check", async () => {
  operations({ worktreeIdForSession: () => "main:pandeck" });
  await assert.rejects(
    requestSelfSettle(SESSION, { removeWorktree: true }),
    /main checkout, which is never removed/,
  );
  assert.deepEqual(calls, []);
});

test("a session without a managed worktree cannot ask for removal", async () => {
  operations({ worktreeIdForSession: () => undefined });
  await assert.rejects(
    requestSelfSettle(SESSION, { removeWorktree: true }),
    /does not run in a managed worktree/,
  );
});

test("a coordinator-owned child is refused: its coordinator settles it", async () => {
  operations({ isDirectlyOwned: () => false });
  await assert.rejects(requestSelfSettle(SESSION), /coordinator owns/);
  await completeTurn();
  assert.deepEqual(calls, []);
});

test("force without removeWorktree is refused", async () => {
  await assert.rejects(
    requestSelfSettle(SESSION, { force: true }),
    /force applies only with removeWorktree/,
  );
});

for (const stopReason of ["aborted", "error"] as const) {
  test(`a turn that ends ${stopReason} drops the request`, async () => {
    await requestSelfSettle(SESSION, { removeWorktree: true });
    await completeTurn(stopReason);
    // The request belonged to that turn: a later one does not revive it.
    await completeTurn("end");
    assert.deepEqual(calls, [`preflight ${WORKTREE} ${SESSION} force=false`]);
  });
}

test("the request belongs to one turn", async () => {
  await requestSelfSettle(SESSION);
  await completeTurn();
  await completeTurn();
  assert.deepEqual(calls, [`settle ${SESSION}`]);
});

test("a removal refused at turn end becomes a notice and does not settle", async () => {
  operations({
    retire: async () => refusedRetire("Worktree has uncommitted changes."),
  });
  await requestSelfSettle(SESSION, { removeWorktree: true });
  await completeTurn();
  assert.deepEqual(calls.slice(1), [
    `notice ${SESSION}: Worktree feature was not removed and this session was not settled: Worktree has uncommitted changes.`,
  ]);
});

test("a settle refused at turn end becomes a notice", async () => {
  operations({ settle: async () => "it holds a queued prompt." });
  await requestSelfSettle(SESSION, { removeWorktree: true });
  await completeTurn();
  assert.deepEqual(calls.slice(1), [
    `retire ${WORKTREE} force=false`,
    `notice ${SESSION}: The worktree was removed, but this session was not settled: it holds a queued prompt.`,
  ]);
});

test("a removal that throws becomes a notice", async () => {
  operations({
    retire: async () => {
      throw new Error("disk on fire");
    },
  });
  await requestSelfSettle(SESSION, { removeWorktree: true });
  await completeTurn();
  assert.deepEqual(calls.slice(1), [
    `notice ${SESSION}: Removing the worktree and settling failed: disk on fire`,
  ]);
});

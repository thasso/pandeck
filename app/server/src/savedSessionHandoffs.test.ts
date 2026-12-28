import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentQuestionResponse, ServerMessage } from "@assistant/shared";
import {
  drainAgentHandoffs,
  setAgentHandoffDeliveryStoppedForTests,
} from "./agentHandoffs.ts";
import { captureHumanResume, holdAutomaticTurns } from "./automaticTurnHold.ts";
import { Connection } from "./connection.ts";
import * as profiles from "./credentialProfiles.ts";
import { agentHandoffStore } from "./db/agentHandoffStore.ts";
import { sessionStore } from "./db/sessionStore.ts";
import type { WorktreeRow } from "./db/worktreeStore.ts";
import { setDeliveryWake } from "./deliveryWake.ts";
import { hub } from "./hub.ts";
import type { ToolCallContext } from "./mcp/tool.ts";
import {
  approvalForId,
  createApproval,
  setApprovalBroadcastForTests,
} from "./pendingApprovals.ts";
import * as actions from "./pullRequestActions.ts";
import {
  createPullRequestCard,
  pullRequestCardById,
  pullRequestCardRecord,
  setPullRequestCardBroadcastForTests,
} from "./pullRequestCards.ts";
import { SessionLogStore } from "./session/log/store.ts";
import * as settings from "./settings.ts";
import {
  setSignInReconcileIntervalForTests,
  watchSignInCards,
} from "./settingsInput.ts";
import * as settingsService from "./settingsService.ts";
import { ClaudeSdkSession } from "./test/claudeSdkSession.ts";
import { deferred } from "./test/deferred.ts";
import { FakeRuntimeDriver } from "./test/fakeRuntimeDriver.ts";
import { parseServerFrame } from "./test/serverFrames.ts";
import {
  askQuestionsTool,
  getAnsweredAgentQuestions,
  getPendingAgentQuestions,
} from "./tools/core/questionTool.ts";
import { WorktreeSyncConflictError } from "./worktrees/worktreeSync.ts";

const refusal = "Antigravity is not available in Pandeck yet.";
const connections: Connection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.dispose();
  setDeliveryWake(undefined);
  setAgentHandoffDeliveryStoppedForTests(false);
  setApprovalBroadcastForTests(null);
  setPullRequestCardBroadcastForTests(null);
  setSignInReconcileIntervalForTests(3_000);
  vi.restoreAllMocks();
});

function socket() {
  const frames: ServerMessage[] = [];
  const ws = {
    OPEN: 1,
    readyState: 1,
    send: (frame: string | Buffer) => frames.push(parseServerFrame(frame)),
  } as unknown as ConstructorParameters<typeof Connection>[0];
  const connection = new Connection(ws, undefined);
  connections.push(connection);
  return { connection, frames };
}

function session(id: string) {
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "assistant",
    title: id,
    messageCount: 1,
  });
  const log = new SessionLogStore().open(id);
  log.append({
    type: "message",
    role: "user",
    origin: { kind: "human" },
    content: [{ type: "text", text: "Fixture message" }],
  });
}

/** Synthetic read seam only: do not persist a binding for the saved engine. */
function savedOwner(id: string) {
  const base = sessionStore.getIncludingDeleted(id);
  if (!base) throw new Error(`Missing fixture ${id}`);
  const row = { ...base, harness: "antigravity" as const };
  const { get, getIncludingDeleted } = sessionStore;
  vi.spyOn(sessionStore, "get").mockImplementation((wanted) =>
    wanted === id ? row : get(wanted),
  );
  vi.spyOn(sessionStore, "getIncludingDeleted").mockImplementation((wanted) =>
    wanted === id ? row : getIncludingDeleted(wanted),
  );
}

/** Enough for a view upgrade; actual delivery uses the fake runtime below. */
function coldDriver(id: string) {
  return new ClaudeSdkSession(id, {
    agentType: "assistant",
    seam: vi.fn(async () => {
      throw new Error("Unexpected native execution");
    }),
  });
}

async function ask(id: string): Promise<AgentQuestionResponse> {
  await askQuestionsTool.execute(
    {
      title: "A fixture question",
      questions: [{ id: "choice", title: "Which option?", style: "text" }],
    },
    {
      session: { sessionId: id },
      toolCallId: `call-${id}`,
    } as unknown as ToolCallContext,
  );
  const [request] = getPendingAgentQuestions(id);
  if (!request) throw new Error(`No question for ${id}`);
  return {
    requestId: request.requestId,
    status: "submitted",
    answers: [
      {
        questionId: "choice",
        text: "The first option",
        disposition: "answered",
      },
    ],
    submittedAt: 1,
  };
}

function errors(frames: ServerMessage[]) {
  return frames.filter((frame) => frame.type === "error");
}

function expectPending(id: string, response: AgentQuestionResponse) {
  expect(
    getPendingAgentQuestions(id).map((question) => question.requestId),
  ).toEqual([response.requestId]);
  expect(getAnsweredAgentQuestions(id)).toEqual([]);
  expect(agentHandoffStore.listForSession(id)).toEqual([]);
}

const noDriver =
  "Failed to submit question responses: Active session cannot be prompted.";

describe("question responses from a detached view", () => {
  test.each([
    ["missing", noDriver],
    ["throwing", "Failed to submit question responses: Fixture reopen failed."],
  ])(
    "refuses a %s driver once, on the original session",
    async (mode, message) => {
      const id = `question-${mode}`;
      session(id);
      const response = await ask(id);
      const { connection, frames } = socket();
      await connection.handle({ type: "loadSession", id });
      const acquire = vi.spyOn(hub, "acquireById");
      if (mode === "missing") acquire.mockResolvedValue(undefined);
      else acquire.mockRejectedValue(new Error("Fixture reopen failed."));
      frames.length = 0;

      await connection.handle({ type: "respondToQuestion", response });

      expect(acquire.mock.calls).toEqual([[id]]);
      expectPending(id, response);
      expect(errors(frames)).toEqual([
        { type: "error", target: { type: "session", id }, message },
      ]);
    },
  );

  test("refuses after navigation without answering either session, then accepts a supported answer", async () => {
    const id = "question-left";
    const next = "question-next";
    session(id);
    session(next);
    const response = await ask(id);
    const nextResponse = await ask(next);
    const { connection, frames } = socket();
    await connection.handle({ type: "loadSession", id });
    const opening = deferred<ClaudeSdkSession>();
    const acquire = vi
      .spyOn(hub, "acquireById")
      .mockReturnValueOnce(opening.promise)
      .mockResolvedValueOnce(coldDriver(next));
    setAgentHandoffDeliveryStoppedForTests(true);
    const pending = connection.handle({ type: "respondToQuestion", response });
    expect(acquire.mock.calls).toEqual([[id]]);
    await connection.handle({ type: "loadSession", id: next });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "snapshot",
        snapshot: expect.objectContaining({ sessionId: next }),
      }),
    );
    frames.length = 0;
    opening.resolve(coldDriver(id));
    await pending;

    expectPending(id, response);
    expectPending(next, nextResponse);
    const refusalFrames = errors(frames);
    frames.length = 0;
    await connection.handle({
      type: "respondToQuestion",
      response: nextResponse,
    });
    expect(errors(frames)).toEqual([]);
    expect(getPendingAgentQuestions(next)).toEqual([]);
    expect(getAnsweredAgentQuestions(next)).toMatchObject([
      { response: { requestId: nextResponse.requestId } },
    ]);
    expect(agentHandoffStore.listForSession(next)).toMatchObject([
      {
        hidden: true,
        origin: { kind: "system", source: "agent-question-response" },
        prompt: expect.stringContaining("The first option"),
      },
    ]);
    expect(acquire.mock.calls).toEqual([[id], [next]]);
    expect(refusalFrames).toEqual([
      {
        type: "error",
        target: { type: "session", id },
        message:
          "Failed to submit question responses: The viewed session changed before the answer could be submitted.",
      },
    ]);
  });

  test("keeps exactly one correlated saved-owner refusal when acquisition changes owner", async () => {
    const id = "question-late-owner";
    session(id);
    const response = await ask(id);
    const { connection, frames } = socket();
    await connection.handle({ type: "loadSession", id });
    vi.spyOn(hub, "acquireById").mockImplementation(async () => {
      savedOwner(id);
      throw new Error(refusal);
    });
    frames.length = 0;

    await connection.handle({ type: "respondToQuestion", response });

    expectPending(id, response);
    expect(errors(frames)).toEqual([
      { type: "error", target: { type: "session", id }, message: refusal },
    ]);
  });
});

describe("automatically settled settings cards", () => {
  test.each([
    ["connect", true],
    ["signIn", true],
    ["connect", false],
    ["signIn", false],
  ] as const)(
    "keeps one %s outcome (saved-only: %s)",
    async (mode, unavailable) => {
      const id = `settings-${mode}-${unavailable}`;
      session(id);
      const wake = vi.fn();
      setDeliveryWake(wake);
      const fetch = vi.fn(() => {
        throw new Error("Unexpected network request");
      });
      vi.spyOn(globalThis, "fetch").mockImplementation(fetch);
      const account = {
        id: "fixture-account",
        provider: "openai-codex" as const,
      };
      const label =
        mode === "connect" ? "Google account connection" : "Fixture account";
      const title = `Complete ${label}`;
      const card = createApproval({
        sessionId: id,
        kind: "settingsInput",
        title,
        body:
          mode === "connect"
            ? {
                kind: "settingsInput",
                mode,
                label,
                wasConfigured: false,
                path: "google.connection",
                section: "google",
              }
            : {
                kind: "settingsInput",
                mode,
                label,
                wasConfigured: false,
                account,
                path: `accounts.${account.id}`,
                section: "openai",
              },
      });
      if (unavailable) holdAutomaticTurns(id);
      const stop = captureHumanResume(id);
      if (unavailable && mode === "connect") savedOwner(id);
      const settled = vi.fn();
      setApprovalBroadcastForTests((sessionId, updated) => {
        if (updated.id !== card.id || updated.status !== "executed") return;
        settled(sessionId);
        // A late owner change must be seen after resolution, not when it starts.
        if (unavailable && mode === "signIn") savedOwner(id);
      });
      let summary: string;
      if (mode === "connect") {
        const current = settings.getSettings();
        vi.spyOn(settings, "getSettings").mockReturnValue({
          ...current,
          google: { ...current.google, refreshTokenConfigured: true },
        });
        vi.spyOn(settingsService, "testSettingsSection").mockResolvedValue({
          ok: true,
          message: "Fixture check passed.",
        });
        summary = `${label}: connected. The connection test passed: Fixture check passed.`;
        await Promise.all([
          settingsService.announceSettingsWritten(["google"]),
          settingsService.announceSettingsWritten(["google"]),
        ]);
      } else {
        vi.spyOn(profiles, "credentialProfileSummaryById").mockImplementation(
          (wanted) =>
            wanted === account.id
              ? {
                  ...account,
                  name: label,
                  enabled: true,
                  enterprise: false,
                  status: "ready",
                  health: { state: "ok", since: null },
                  createdAt: 1,
                  updatedAt: 1,
                }
              : undefined,
        );
        summary = `${label}: signed in.`;
        watchSignInCards();
        watchSignInCards();
      }
      // All mocked effects and store writes settle on this turn's microtasks.
      await setImmediate();

      expect(approvalForId(card.id)).toMatchObject({
        status: "executed",
        resultSummary: summary,
      });
      expect(settled.mock.calls).toEqual([[id]]);
      expect(agentHandoffStore.listForSession(id)).toMatchObject([
        {
          sessionId: id,
          origin: { kind: "system", source: "approval-decision" },
          hidden: true,
          attempts: 0,
          prompt: `[approval decision]\nThe user APPROVED your proposed action: "${title}", and it executed successfully.\nResult: ${summary}`,
        },
      ]);
      expect(wake.mock.calls).toEqual(
        unavailable ? [] : [[id, false, undefined]],
      );
      expect(captureHumanResume(id)).toEqual(stop);
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

function pullRequest(id: string, conflicts = true) {
  const worktree: WorktreeRow = {
    id: `worktree-${id}`,
    path: `/fixture/${id}`,
    projectId: "fixture",
    mainRepoRoot: "/fixture",
    branch: "feature",
    baseBranch: "main",
    baseCommit: "fixture-commit",
    status: "active",
    mergeStateJson: null,
    createdAt: 1,
    updatedAt: 1,
    removedAt: null,
  };
  const card = createPullRequestCard(
    {
      sessionId: id,
      status: "open",
      title: "Fixture pull request",
      headBranch: "feature",
      baseBranch: "main",
      worktreeId: worktree.id,
    },
    {
      repoRoot: worktree.path,
      sessionKind: "assistant",
      sessionId: id,
      headBranch: "feature",
      baseBranch: "main",
      draft: false,
    },
  );
  const unused = () => {
    throw new Error("Unexpected worktree operation");
  };
  const sync = vi.fn<actions.PullRequestActionOperations["sync"]>(
    async (_row, operation) => {
      if (conflicts && operation === "rebase-main")
        throw new WorktreeSyncConflictError("Fixture conflict", operation);
      return "updated";
    },
  );
  const pushBranch = vi.fn(async () => ({ status: "pushed" }));
  const operations: actions.PullRequestActionOperations = {
    sync,
    pushBranch,
    worktreeRow: async (wanted) =>
      wanted === worktree.id ? worktree : undefined,
    mainRow: async () => ({
      ...worktree,
      id: "main:fixture",
      path: "/fixture",
    }),
    headCommit: async () => "fixture-head",
    resolveProvider: unused,
    refreshBase: unused,
    branchContained: unused,
    removeWorktree: unused,
    sessionSettleBlocker: unused,
    reserveWorktreeForRemoval: unused,
    liveSessionsForWorktree: unused,
    settleWorktreeSessions: unused,
  };
  const run = actions.runPullRequestCardAction;
  vi.spyOn(actions, "runPullRequestCardAction").mockImplementation(
    (id, action, options) => run(id, action, options, operations),
  );
  const broadcast =
    vi.fn<
      NonNullable<Parameters<typeof setPullRequestCardBroadcastForTests>[0]>
    >();
  setPullRequestCardBroadcastForTests(broadcast);
  const { connection, frames } = socket();
  const update = () =>
    connection.handle({
      type: "pullRequestCardAction",
      cardId: card.id,
      action: "update-with-main",
      requestId: "update-fixture",
    });
  return { card, run, operations, sync, pushBranch, broadcast, frames, update };
}

describe("pull request conflict handoffs", () => {
  test.each([
    ["saved", refusal],
    ["missing", "that session is not available."],
    ["throwing", "Fixture reopen failed."],
  ])(
    "records the failed handoff on the original card (%s)",
    async (mode, reason) => {
      const id = `rebase-${mode}`;
      session(id);
      if (mode === "saved") savedOwner(id);
      const { card, sync, pushBranch, broadcast, frames, update } =
        pullRequest(id);
      const acquire = vi.spyOn(hub, "acquireById");
      if (mode === "missing") acquire.mockResolvedValue(undefined);
      if (mode === "throwing") acquire.mockRejectedValue(new Error(reason));

      await update();

      expect(sync.mock.calls.map(([, op]) => op)).toEqual([
        "pull-rebase",
        "rebase-main",
      ]);
      expect(pushBranch).not.toHaveBeenCalled();
      const message = `Rebasing feature onto main hit a conflict and it could not be handed to this session's agent: ${reason} Rebase it yourself, or open the session and ask there.`;
      const stored = pullRequestCardRecord(card.id);
      expect(stored?.card).toMatchObject({
        sessionId: id,
        actionError: message,
      });
      expect(stored?.card.rebaseHandedOff).toBeUndefined();
      expect(stored?.card.busyAction).toBeUndefined();
      expect(
        broadcast.mock.calls
          .filter(([changed]) => changed.actionError)
          .map(([changed]) => changed),
      ).toEqual([stored?.card]);
      expect(frames).toEqual([
        { type: "mutationSettled", requestId: "update-fixture" },
      ]);
      expect(acquire.mock.calls).toEqual(mode === "saved" ? [] : [[id]]);
      expect(agentHandoffStore.listForSession(id)).toEqual([]);
    },
  );

  test("does not replace the result of a newer action with a late acquisition error", async () => {
    const id = "rebase-stale";
    session(id);
    const { card, run, operations, sync, frames, update } = pullRequest(id);
    const acquiring = deferred<void>();
    const open = deferred<Error>();
    vi.spyOn(hub, "acquireById").mockImplementation(() => {
      acquiring.resolve();
      return open.promise.then((error) => {
        throw error;
      });
    });
    const first = update();
    await acquiring.promise;
    expect(sync.mock.calls.map(([, op]) => op)).toEqual([
      "pull-rebase",
      "rebase-main",
    ]);
    const firstToken = pullRequestCardRecord(card.id)?.context.actionToken;
    const newer = await run(
      card.id,
      "update-with-main",
      {},
      { ...operations, sync: async () => "updated" },
    );
    expect(newer.actionToken).not.toBe(firstToken);
    open.resolve(new Error("Late fixture failure"));
    await first;

    expect(pullRequestCardById(card.id)).toEqual(newer.card);
    expect(frames).toEqual([
      { type: "mutationSettled", requestId: "update-fixture" },
    ]);
  });

  test("a saved owner does not block a deterministic rebase", async () => {
    const id = "rebase-deterministic";
    session(id);
    savedOwner(id);
    const { card, sync, pushBranch, update } = pullRequest(id, false);
    const acquire = vi.spyOn(hub, "acquireById");
    await update();
    expect(sync.mock.calls.map(([, op]) => op)).toEqual([
      "pull-rebase",
      "rebase-main",
    ]);
    expect(pushBranch).toHaveBeenCalledOnce();
    expect(acquire).not.toHaveBeenCalled();
    expect(pullRequestCardById(card.id)).toMatchObject({
      actionMessage:
        "Rebased feature onto main and force-pushed it with lease.",
    });
  });

  test("a supported rebase marks acceptance only once the queued prompt appends", async () => {
    const id = "rebase-receipt";
    session(id);
    const { card, sync, update } = pullRequest(id);
    setAgentHandoffDeliveryStoppedForTests(true);
    vi.spyOn(hub, "acquireById").mockResolvedValue(coldDriver(id));
    await update();
    expect(sync.mock.calls.map(([, op]) => op)).toEqual([
      "pull-rebase",
      "rebase-main",
    ]);
    expect(pullRequestCardById(card.id)?.rebaseHandedOff).toBeUndefined();
    expect(agentHandoffStore.listForSession(id)).toMatchObject([
      {
        hidden: false,
        outcomeRef: {
          kind: actions.PULL_REQUEST_REBASE_OUTCOME,
          id: card.id,
          token: pullRequestCardRecord(card.id)?.context.actionToken,
        },
      },
    ]);
    const driver = new FakeRuntimeDriver(id);
    setAgentHandoffDeliveryStoppedForTests(false);
    await drainAgentHandoffs(id, { driver, shouldStart: () => true });
    expect(driver.promptTexts).toEqual([
      expect.stringContaining(actions.PULL_REQUEST_REBASE_MARKER),
    ]);
    expect(agentHandoffStore.listForSession(id)).toEqual([]);
    expect(pullRequestCardById(card.id)?.rebaseHandedOff).toBe(true);
  });
});

import type {
  BackgroundWorkKind,
  BackgroundWorkState,
} from "@assistant/shared";
import { afterEach, expect, test } from "vitest";
import { backgroundWorkStore } from "./db/backgroundWorkStore.ts";
import { getDb } from "./db/index.ts";
import { scheduleStore } from "./db/scheduleStore.ts";
import { sessionStore } from "./db/sessionStore.ts";
import {
  watchStore,
  type WatchDefinition,
  type WatchRecord,
} from "./db/watchStore.ts";
import { readInstanceActivity } from "./instanceActivity.ts";
import { approvalForId, createApproval } from "./pendingApprovals.ts";
import type { ToolCallContext } from "./mcp/tool.ts";
import {
  askQuestionsTool,
  getPendingAgentQuestions,
} from "./tools/core/questionTool.ts";

const NOW = 1_800_000_000_000;
const NONE = { turns: 0, backgroundJobs: 0, monitors: 0, watches: 0 };
const read = (turns = 0) =>
  readInstanceActivity({ now: NOW, runningTurns: () => turns });
let sequence = 0;

function seed(harness: "pi" | "claude-sdk" = "pi") {
  const id = `activity-owner-${++sequence}`;
  sessionStore.upsert({
    id,
    harness,
    agentType: "developer",
    scope: "user",
    messageCount: 2,
  });
  return id;
}

afterEach(() => {
  getDb().exec(
    "DELETE FROM background_work_items; DELETE FROM background_hosts; DELETE FROM session_watches",
  );
});

test("an idle open session, pending question and approval, and future Schedule are idle", async () => {
  const sessionId = seed();
  await askQuestionsTool.execute(
    { questions: [{ id: "choice", title: "Choose", style: "text" }] },
    {
      session: { sessionId },
      toolCallId: "activity-test-question",
    } as unknown as ToolCallContext,
  );
  const approval = createApproval({
    sessionId,
    kind: "commit",
    title: "Commit",
    body: { kind: "commit", message: "fixture", files: ["fixture.ts"] },
  });
  scheduleStore.create(
    {
      name: "Future check",
      prompt: "Check the fixture",
      timing: { kind: "daily", time: "09:00", timeZone: "UTC" },
      target: { kind: "session", sessionId },
      createdBy: { kind: "session", sessionId },
      cardless: true,
    },
    NOW,
  );
  expect(getPendingAgentQuestions(sessionId)).toHaveLength(1);
  expect(approvalForId(approval.id)?.status).toBe("pending");
  expect(read()).toEqual({ busy: false, reasons: NONE });
  expect(read(2)).toEqual({ busy: true, reasons: { ...NONE, turns: 2 } });
});

test("counts admitted and running jobs, service intent, and both monitor kinds, not ended or removed jobs", () => {
  const ownerSessionId = seed();
  const reserve = (
    kind: BackgroundWorkKind = "shell",
    owner = ownerSessionId,
  ) =>
    backgroundWorkStore.reserveItem({
      ownerSessionId: owner,
      backend: "host-process",
      kind,
      label: "synthetic work",
      sourceRequestId: `activity-${++sequence}`,
      lifetimeMs: 60_000,
      settingsGeneration: 1,
      bootEpoch: "test",
      ownerLimit: 20,
      now: NOW,
    });
  reserve(); // pending launch
  const service = reserve();
  backgroundWorkStore.markRunning({ itemId: service.id, now: NOW });
  backgroundWorkStore.setIntent({
    itemId: service.id,
    ownerSessionId,
    intent: "service",
    now: NOW,
  });
  for (const kind of ["monitor-command", "monitor-websocket"] as const)
    backgroundWorkStore.markRunning({ itemId: reserve(kind).id, now: NOW });
  const native = backgroundWorkStore.reserveItem({
    ownerSessionId: seed("claude-sdk"),
    backend: "claude-query",
    kind: "shell",
    label: "synthetic native work",
    sourceRequestId: "activity-native-job",
    lifetimeMs: 60_000,
    settingsGeneration: 1,
    bootEpoch: "test",
    ownerLimit: 20,
    host: { epochKey: "activity-empty-host", emptyGraceMs: 60_000 },
    now: NOW,
  });
  backgroundWorkStore.setHostState({
    hostId: native.hostId!,
    state: "live",
    now: NOW,
  });
  expect(read().reasons.backgroundJobs).toBe(3);
  backgroundWorkStore.terminalize({
    itemId: native.id,
    state: "not-started",
    now: NOW,
  });
  expect(backgroundWorkStore.getHost(native.hostId!)?.state).toBe("live");
  const ended = [
    "completed",
    "failed",
    "not-started",
    "stopped",
    "lost",
  ] as const satisfies readonly BackgroundWorkState[];
  for (const state of ended)
    backgroundWorkStore.terminalize({ itemId: reserve().id, state, now: NOW });
  // Simulate a non-member restored row whose state still looks active.
  const removed = reserve();
  getDb()
    .prepare(
      "UPDATE background_work_items SET is_member = 0, deleted_at_ms = ? WHERE id = ?",
    )
    .run(NOW, removed.id);
  expect(read()).toEqual({
    busy: true,
    reasons: { ...NONE, backgroundJobs: 2, monitors: 2 },
  });
});

test("only live active unexpired Watches count, without writing expiry or revisions", () => {
  const sessionId = seed();
  const definition: WatchDefinition = {
    name: "Fixture Watch",
    source: {
      kind: "jiraComment",
      site: "fixture.invalid",
      issueKey: "TEST-42",
      issueId: "42",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Check the fixture" },
    frequency: "once",
    authority: { mode: "local", accountId: "self" },
  };
  const make = (expiresAtMs?: number) =>
    watchStore.create(
      sessionId,
      expiresAtMs === undefined ? definition : { ...definition, expiresAtMs },
      { createdAtMs: NOW - 60_000 },
      NOW - 60_000,
    );
  const setState = (id: string, state: WatchRecord["state"]) => {
    const row = watchStore.get(id)!;
    expect(watchStore.save(row, { ...row, state })).toBe(true);
  };
  const forever = make();
  const future = make(NOW + 1);
  const expiredByClock = make(NOW);
  const paused = make(NOW + 1);
  setState(paused, "paused");
  const ended = make();
  setState(ended, "completed");
  const expired = make();
  setState(expired, "expired");
  const removed = make();
  expect(watchStore.remove(removed, sessionId)).toBe(true);
  const ids = [
    forever,
    future,
    expiredByClock,
    paused,
    ended,
    expired,
    removed,
  ];
  const revisions = watchStore.revisionsFor(ids);
  expect(read()).toEqual({ busy: true, reasons: { ...NONE, watches: 2 } });
  expect(watchStore.revisionsFor(ids)).toEqual(revisions);
  expect(watchStore.get(expiredByClock)?.state).toBe("active");
});

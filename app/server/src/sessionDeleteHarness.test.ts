/**
 * Deleting a session is one flow whichever engine holds it: the engine
 * disposes it and deletes what it stored, and every harness-neutral cleanup
 * runs for both.
 *   pnpm --filter @assistant/server test src/sessionDeleteHarness.test.ts
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { recordSessionRowTouches } from "./test/sessionRowTouches.ts";

const tmp = mkdtempSync(join(tmpdir(), "session-delete-harness-"));
process.env.ASSISTANT_CWD = tmp;
process.env.DATA_DIR = join(tmp, "data");

const { Connection } = await import("./connection.ts");
const { sessionStore } = await import("./db/sessionStore.ts");
const { claudeSdkStore } = await import("./claudeSdk/claudeSdkStore.ts");
const { piStore } = await import("./piSdk/piStore.ts");
const { canonicalPiSessionPath } = await import("./sessionStorage.ts");
const questions = await import("./tools/core/questionTool.ts");
const promptQueue = await import("./promptQueue.ts");
const toolGroups = await import("./mcp/toolGroups/registry.ts");
const { projectStore } = await import("./db/projectStore.ts");
const statusAgent = await import("./sessionStatus/statusAgent.ts");
const { sessionStatusCardPath } = await import("./sessionStorage.ts");
await import("./hub.ts");

afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

function connection() {
  return new (
    Connection as unknown as new (ws: unknown) => {
      onDeleteSession(id: string): Promise<void>;
    }
  )({ OPEN: 1, readyState: 1, send: () => {} });
}

/** The harness-neutral cleanups a delete runs, as they were called. */
function cleanups() {
  return [
    vi.spyOn(questions, "clearPendingQuestion"),
    vi.spyOn(promptQueue, "deleteSessionPromptQueue"),
    vi.spyOn(toolGroups, "deleteToolGroupSessionData"),
    vi.spyOn(statusAgent, "deleteSessionStatusCard"),
  ];
}

test("a Claude session's delete runs the same cleanup a pi session's does", async () => {
  const id = "delete-claude-session";
  sessionStore.upsert({ id, harness: "claude-sdk", agentType: "assistant" });
  const remove = vi.spyOn(claudeSdkStore, "remove");
  const ran = cleanups();

  await connection().onDeleteSession(id);

  assert.deepEqual(remove.mock.calls, [[id]]);
  for (const cleanup of ran) assert.deepEqual(cleanup.mock.calls, [[id]]);
});

test("a pi session's delete evicts it and removes its transcript", async () => {
  const id = "delete-pi-session";
  sessionStore.upsert({ id, harness: "pi", agentType: "assistant" });
  const file = canonicalPiSessionPath(id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  const evict = vi.spyOn(piStore, "evict");
  const ran = cleanups();

  await connection().onDeleteSession(id);

  assert.deepEqual(evict.mock.calls, [[id]]);
  assert.equal(existsSync(file), false);
  for (const cleanup of ran) assert.deepEqual(cleanup.mock.calls, [[id]]);
});

test("a delete removes the session's status card", async () => {
  const id = "delete-session-with-status-card";
  sessionStore.upsert({ id, harness: "claude-sdk", agentType: "assistant" });
  const card = sessionStatusCardPath(id);
  mkdirSync(dirname(card), { recursive: true });
  writeFileSync(card, "{}");

  await connection().onDeleteSession(id);

  assert.equal(existsSync(card), false);
});

test("a cleanup step that fails leaves the rest of the delete to run", async () => {
  const id = "delete-claude-stuck-artifacts";
  sessionStore.upsert({ id, harness: "claude-sdk", agentType: "assistant" });
  const forget = vi.spyOn(projectStore, "forgetSessionProject");
  const remove = vi.spyOn(claudeSdkStore, "remove");
  vi.spyOn(toolGroups, "deleteToolGroupSessionData").mockImplementation(() => {
    throw new Error("EACCES: permission denied");
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const touches = recordSessionRowTouches();

  await connection()
    .onDeleteSession(id)
    .finally(() => touches.stop());

  assert.deepEqual(remove.mock.calls, [[id]]);
  assert.deepEqual(forget.mock.calls, [[id]]);
  assert.ok(touches.countFor(id) > 0, "the list still learns of it");
  assert.equal(warn.mock.calls.length, 1);
  assert.match(String(warn.mock.calls[0]?.[1]), /EACCES/);
});

test("a delete deletes the Schedules that target the session, and only those", async () => {
  const { scheduleStore } = await import("./db/scheduleStore.ts");
  const id = "delete-schedule-target";
  sessionStore.upsert({ id, harness: "claude-sdk", agentType: "assistant" });
  const schedule = (sessionId: string) =>
    scheduleStore.create({
      name: "Check",
      prompt: "Check CI",
      timing: { kind: "daily", time: "09:00", timeZone: "UTC" },
      target: { kind: "session", sessionId },
      createdBy: { kind: "user" },
    });
  const doomed = schedule(id);
  const other = schedule("delete-schedule-other-target");

  await connection().onDeleteSession(id);

  assert.equal(scheduleStore.get(doomed.id), undefined);
  assert.equal(
    scheduleStore.revisionsFor([doomed.id]).get(doomed.id)?.live,
    false,
  );
  assert.ok(scheduleStore.get(other.id));
});

test("DL1 deleting a session a new-session Schedule started removes only its link; the Schedule and its history stay", async () => {
  const { scheduleStore } = await import("./db/scheduleStore.ts");
  const { outgoing } = await import("./db/links.ts");
  const { SCHEDULE_INTERRUPTED_START_REASON } =
    await import("@assistant/shared/schedules");
  const due = Date.parse("2027-12-01T09:00:00Z");
  const day = 24 * 60 * 60_000;
  const grace = { graceMs: 60 * 60_000 };
  const created = scheduleStore.create(
    {
      name: "Roadmap update",
      prompt: "Update the roadmap",
      timing: { kind: "daily", time: "09:00", timeZone: "UTC" },
      target: {
        kind: "newSession",
        agentType: "assistant",
        projectId: "dl1-project",
        runtime: {
          provider: "openai-compatible",
          modelId: "chosen",
          thinkingLevel: "off",
        },
      },
      createdBy: { kind: "user" },
    },
    due - 60_000,
  );
  /** A pi session claimed for an occurrence: row and link, no transcript. */
  const start = (id: string, dueAtMs: number) => {
    const occurrence = scheduleStore.claimDue(
      created.id,
      dueAtMs,
      grace,
    ).claimed!;
    sessionStore.claimScope({
      id,
      harness: "pi",
      agentType: "assistant",
      scheduled: {
        admit: () => assert.ok(scheduleStore.markAttempted(occurrence.id)),
        link: { scheduleId: created.id, occurrenceId: occurrence.id },
        row: {
          title: "Roadmap update",
          provider: "openai-compatible",
          model: "chosen",
          thinkingLevel: "off",
          credentialProfileId: "dl1-profile",
        },
      },
    });
    assert.equal(scheduleStore.linkedSessionForOccurrence(occurrence.id), id);
    return occurrence.id;
  };
  // An interrupted start keeps its session, and an ordinary one started.
  const interrupted = start("dl1-interrupted", due);
  scheduleStore.settleOccurrence(interrupted, "failed", {
    sessionId: "dl1-interrupted",
    error: SCHEDULE_INTERRUPTED_START_REASON,
  });
  const started = start("dl1-started", due + day);
  scheduleStore.settleOccurrence(started, "started", {
    sessionId: "dl1-started",
  });

  await connection().onDeleteSession("dl1-interrupted");
  await connection().onDeleteSession("dl1-started");

  for (const id of ["dl1-interrupted", "dl1-started"]) {
    assert.equal(sessionStore.get(id), undefined, `${id} deleted`);
    assert.deepEqual(
      outgoing({ type: "session", id }, "scheduled_by"),
      [],
      `${id}: its link is removed`,
    );
  }
  assert.ok(scheduleStore.get(created.id), "the Schedule stays");
  assert.equal(
    scheduleStore.linkedSessionForOccurrence(interrupted),
    undefined,
  );
  const failed = scheduleStore.getOccurrence(interrupted);
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.error, SCHEDULE_INTERRUPTED_START_REASON);
  assert.equal(failed?.sessionId, "dl1-interrupted", "history keeps its id");
  const ordinary = scheduleStore.getOccurrence(started);
  assert.equal(ordinary?.state, "started");
  assert.equal(ordinary?.sessionId, "dl1-started");
});

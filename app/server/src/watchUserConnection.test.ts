import type { ServerMessage } from "@assistant/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "./connection.ts";
import { getDb } from "./db/index.ts";
import { sessionStore } from "./db/sessionStore.ts";
import { watchStore } from "./db/watchStore.ts";
import { hub } from "./hub.ts";
import {
  resetScheduleTools,
  seedSession,
  useSettings,
} from "./test/scheduleToolsFixture.ts";
import { validateClientMessage } from "./validateClientMessage.ts";
import { setWatchPublisher } from "./watches/watchPolling.ts";

const connect = vi.hoisted(() => vi.fn());
vi.mock("./watches/watchJira.ts", async (load) => ({
  ...(await load<typeof import("./watches/watchJira.ts")>()),
  connectWatchJira: connect,
}));

const command = {
  kind: "create",
  name: "QA response",
  issueKey: "test-42",
  authorAccountId: "person-1",
  afterCommentId: "11",
  prompt: "Assess the reply.",
  frequency: "once",
} as const;
const anchorTime = Date.parse("2026-03-01T10:00:00Z");
let own: string;
let other: string;
let connection: Connection;
let second: Connection;
let sent: ServerMessage[];
let otherSent: ServerMessage[];

function socket(
  out: ServerMessage[],
): ConstructorParameters<typeof Connection>[0] {
  return {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => out.push(JSON.parse(raw) as ServerMessage),
  } as unknown as ConstructorParameters<typeof Connection>[0];
}

beforeEach(async () => {
  await useSettings();
  getDb().exec("DELETE FROM session_watches");
  own = seedSession();
  other = seedSession();
  for (const id of [own, other])
    sessionStore.upsert({
      id,
      harness: "pi",
      agentType: "developer",
      messageCount: 1,
    });
  sent = [];
  otherSent = [];
  connection = new Connection(socket(sent));
  second = new Connection(socket(otherSent));
  vi.spyOn(connection, "viewingSessionId").mockReturnValue(own);
  vi.spyOn(second, "viewingSessionId").mockReturnValue(other);
  hub.register(connection);
  hub.register(second);
  setWatchPublisher((sessionId) =>
    hub.broadcastSessionWatches({
      type: "sessionWatches",
      sessionId,
      watches: watchStore.summaries(sessionId),
    }),
  );
  connect.mockResolvedValue({
    site: "watch-test.atlassian.net",
    authority: { mode: "local", accountId: "self" },
    issue: async (key: string) => ({ issueId: "42", issueKey: key }),
    comment: async () => ({
      commentId: "11",
      createdAtMs: anchorTime,
      authorAccountId: "self",
    }),
    assertCurrent: async () => {},
    isCurrent: () => true,
  });
});
afterEach(() => {
  connection.dispose();
  second.dispose();
  setWatchPublisher(() => {});
  connect.mockReset();
  resetScheduleTools();
});

it("creates an anchored watch in the viewed session and scopes all list pushes", async () => {
  await connection.handle({
    type: "changeSessionWatch",
    sessionId: own,
    requestId: "create",
    command,
  });
  expect(sent.map((msg) => msg.type)).toEqual([
    "sessionWatches",
    "mutationSettled",
  ]);
  expect(otherSent).toEqual([]);
  const row = watchStore.forSession(own)[0]!;
  expect(row.progress.cursor).toEqual({
    commentId: "11",
    createdAtMs: anchorTime,
  });
  expect(row.definition.source.issueKey).toBe("TEST-42");
  expect(JSON.stringify(sent)).not.toContain('"authority"');
  await second.handle({
    type: "changeSessionWatch",
    sessionId: other,
    requestId: "cross",
    command: { kind: "delete", id: row.id },
  });
  expect(otherSent.at(-1)).toMatchObject({
    type: "error",
    requestId: "cross",
    watchChange: true,
    message: "Watch not found.",
  });
  await connection.handle({
    type: "changeSessionWatch",
    sessionId: own,
    requestId: "pause",
    command: { kind: "setPaused", id: row.id, paused: true },
  });
  expect(watchStore.get(row.id)?.state).toBe("paused");
  await connection.handle({
    type: "changeSessionWatch",
    sessionId: own,
    requestId: "resume",
    command: { kind: "setPaused", id: row.id, paused: false },
  });
  expect(watchStore.get(row.id)?.state).toBe("active");
  await connection.handle({
    type: "changeSessionWatch",
    sessionId: own,
    requestId: "remove",
    command: { kind: "delete", id: row.id },
  });
  expect(watchStore.get(row.id)).toBeUndefined();
});

it("refuses an off-view command before Jira and fences a view change during setup", async () => {
  await second.handle({
    type: "changeSessionWatch",
    sessionId: own,
    requestId: "off-view",
    command,
  });
  expect(otherSent.at(-1)).toMatchObject({
    type: "error",
    requestId: "off-view",
    watchChange: true,
    message: expect.stringContaining("Open the session"),
  });
  expect(connect).not.toHaveBeenCalled();
  let finish!: (data: unknown) => void;
  connect.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const pending = connection.handle({
    type: "changeSessionWatch",
    sessionId: own,
    requestId: "old-view",
    command,
  });
  expect(connect).toHaveBeenCalledTimes(1);
  vi.mocked(connection.viewingSessionId).mockReturnValue(other);
  finish(await connect());
  await pending;
  expect(watchStore.forSession(own)).toEqual([]);
  expect(sent.at(-1)).toMatchObject({
    type: "error",
    requestId: "old-view",
    watchChange: true,
    message: expect.stringContaining("Open this session again"),
  });
});

it("rejects malformed or oversized Watch input in the socket decoder", () => {
  const msg = {
    type: "changeSessionWatch",
    sessionId: "session-id",
    requestId: "request",
    command,
  };
  expect(validateClientMessage(msg)).toMatchObject({ ok: true });
  for (const bad of [
    null,
    { kind: "create", name: "without prompt" },
    { ...command, prompt: "x".repeat(8001) },
    { kind: "setPaused", id: "bad", paused: "yes" },
  ])
    expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
      ok: false,
    });
});

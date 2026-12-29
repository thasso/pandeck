import type { ClientMessage, ServerMessage } from "@assistant/shared";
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
import {
  gmailBinding,
  gmailFake,
  resetGmailFake,
} from "./test/gmailWatchFake.ts";
import { validateClientMessage } from "./validateClientMessage.ts";
import { GMAIL_WATCH_TEXTS } from "./watches/watchGmailState.ts";

const connect = vi.hoisted(() => vi.fn());
vi.mock("./watches/watchGmail.ts", async () =>
  (await import("./test/gmailWatchFake.ts")).gmailWatchMock(),
);
vi.mock("./watches/watchJira.ts", async (load) => ({
  ...(await load<typeof import("./watches/watchJira.ts")>()),
  connectWatchJira: connect,
}));

let command: Extract<
  Extract<ClientMessage, { type: "changeWatch" }>["command"],
  { kind: "create" }
>;
const createFields = {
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
  getDb().exec("DELETE FROM session_watch_history");
  own = seedSession();
  other = seedSession();
  for (const id of [own, other])
    sessionStore.upsert({
      id,
      harness: "pi",
      agentType: "developer",
      messageCount: 1,
    });
  command = { ...createFields, sessionId: own };
  sent = [];
  otherSent = [];
  connection = new Connection(socket(sent));
  second = new Connection(socket(otherSent));
  vi.spyOn(connection, "viewingSessionId").mockReturnValue(own);
  vi.spyOn(second, "viewingSessionId").mockReturnValue(other);
  vi.spyOn(connection, "wantsTopic").mockImplementation(
    (topic) => topic === "watches",
  );
  vi.spyOn(second, "wantsTopic").mockImplementation(
    (topic) => topic === "watches",
  );
  hub.register(connection);
  hub.register(second);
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
  hub.unregister(connection);
  hub.unregister(second);
  connection.dispose();
  second.dispose();
  connect.mockReset();
  resetScheduleTools();
});

async function createOwn(): Promise<string> {
  await connection.handle({
    type: "changeWatch",
    requestId: "create",
    command,
  });
  return watchStore.forSession(own)[0]!.id;
}

function errorFor(out: ServerMessage[], requestId: string) {
  return out.find((msg) => msg.type === "error" && msg.requestId === requestId);
}

it("lets the user pause and resume a stored Slack Watch without clearing its delivery backoff", async () => {
  const now = Date.now();
  const id = watchStore.createSlack(
    own,
    {
      name: "Slack thread",
      frequency: "continuous",
      source: {
        kind: "slackThreadReply",
        channelId: "C123",
        threadTs: "1717426730.000001",
        start: { kind: "afterRoot" },
      },
      authority: { teamId: "T123", userId: "U123", source: "gateway-token" },
      reaction: { kind: "promptSession", prompt: "Assess the reply." },
    },
    now,
    now,
  );
  const row = watchStore.get(id)!;
  const retryAt = now + 700_000;
  expect(
    watchStore.save(row, {
      ...row,
      progress: { ...row.progress, deliveryRetryAtMs: retryAt },
    }),
  ).toBe(true);
  for (const paused of [true, false]) {
    await second.handle({
      type: "changeWatch",
      requestId: String(paused),
      command: { kind: "setPaused", id, paused },
    });
    expect(errorFor(otherSent, String(paused))).toBeUndefined();
    expect(watchStore.get(id)).toMatchObject({
      state: paused ? "paused" : "active",
      progress: {
        deliveryRetryAtMs: retryAt,
        cursor: { ts: "1717426730.000001" },
      },
    });
  }
  expect(connect).not.toHaveBeenCalled();
});

it("publishes a created Watch's summary to every holder before settling, without the prompt", async () => {
  await connection.handle({
    type: "changeWatch",
    requestId: "create",
    command,
  });
  expect(sent.map((msg) => msg.type)).toEqual([
    "stateEvents",
    "mutationSettled",
  ]);
  expect(otherSent.map((msg) => msg.type)).toEqual(["stateEvents"]);
  const row = watchStore.forSession(own)[0]!;
  expect(row.progress.cursor).toEqual({
    commentId: "11",
    createdAtMs: anchorTime,
  });
  expect(row.definition.source).toMatchObject({
    kind: "jiraComment",
    issueKey: "TEST-42",
  });
  const wire = JSON.stringify(sent);
  for (const secret of ['"authority"', "Assess the reply", "person-1"])
    expect(wire).not.toContain(secret);
  expect(sent[0]).toMatchObject({
    topic: "watches",
    events: [
      {
        kind: "upsert",
        id: row.id,
        revision: row.revision,
        item: { sessionId: own, name: "QA response", state: "active" },
      },
    ],
  });
});

it("lets the user pause, resume, edit and remove a Watch from another session's connection", async () => {
  const id = await createOwn();
  connect.mockClear();
  await second.handle({
    type: "changeWatch",
    requestId: "pause",
    command: { kind: "setPaused", id, paused: true },
  });
  expect(watchStore.get(id)?.state).toBe("paused");
  await second.handle({
    type: "changeWatch",
    requestId: "resume",
    command: { kind: "setPaused", id, paused: false },
  });
  expect(watchStore.get(id)?.state).toBe("active");
  await second.handle({ type: "getWatchDetail", id, requestId: "detail" });
  const detail = otherSent.find((msg) => msg.type === "watchDetail");
  expect(detail).toMatchObject({
    id,
    detail: {
      version: 0,
      prompt: "Assess the reply.",
      source: {
        authorAccountId: "person-1",
        start: { kind: "afterComment", commentId: "11" },
      },
      history: [],
    },
  });
  await second.handle({
    type: "changeWatch",
    requestId: "edit",
    command: {
      kind: "update",
      id,
      version: 0,
      edit: {
        name: "  QA   reply ",
        prompt: "Summarize it.",
        frequency: "continuous",
      },
    },
  });
  expect(errorFor(otherSent, "edit")).toBeUndefined();
  expect(watchStore.get(id)).toMatchObject({
    version: 1,
    definition: {
      name: "QA reply",
      frequency: "continuous",
      reaction: { prompt: "Summarize it." },
    },
  });
  // The source never changes, and no Jira read was needed for any of it.
  expect(watchStore.get(id)?.definition.source).toMatchObject({
    kind: "jiraComment",
    issueId: "42",
  });
  expect(connect).not.toHaveBeenCalled();
  otherSent.length = 0;
  await second.handle({
    type: "changeWatch",
    requestId: "remove",
    command: { kind: "delete", id },
  });
  expect(watchStore.get(id)).toBeUndefined();
  expect(otherSent.map((msg) => msg.type)).toEqual([
    "stateEvents",
    "mutationSettled",
  ]);
  expect(otherSent[0]).toMatchObject({
    events: [{ kind: "delete", id }],
  });
  const tomb = getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);
  expect(tomb).toEqual({ definition_json: "{}", progress_json: "{}" });
  await second.handle({ type: "getWatchDetail", id, requestId: "gone" });
  expect(otherSent.at(-2)).toMatchObject({ requestId: "gone", detail: null });
});

it("refuses stale edits, prompt changes for a pending match, and edits of ended Watches", async () => {
  const id = await createOwn();
  const edit = (requestId: string, version: number, change: object) =>
    connection.handle({
      type: "changeWatch",
      requestId,
      command: { kind: "update", id, version, edit: change },
    });
  await edit("first", 0, { name: "Renamed" });
  await edit("stale", 0, { prompt: "Overwrite." });
  expect(errorFor(sent, "stale")).toMatchObject({
    watchChange: true,
    message: expect.stringContaining("changed elsewhere"),
  });
  expect(
    sent.some(
      (msg) => msg.type === "mutationSettled" && msg.requestId === "stale",
    ),
  ).toBe(false);
  const row = watchStore.get(id)!;
  watchStore.save(row, {
    ...row,
    progress: {
      ...row.progress,
      lastMatch: { id: "batch-1", count: 1, comments: [], matchedAtMs: 5 },
      delivery: { state: "pending", atMs: 5 },
    },
  });
  for (const [requestId, change] of [
    ["prompt", { prompt: "Different." }],
    ["frequency", { frequency: "continuous" }],
  ] as const) {
    await edit(requestId, 1, change);
    expect(errorFor(sent, requestId)).toMatchObject({
      message: expect.stringContaining("A match is waiting"),
    });
  }
  expect(watchStore.get(id)?.definition.reaction.prompt).toBe(
    "Assess the reply.",
  );
  // A name or expiry change leaves the owed prompt alone, so it is allowed.
  const expiresAtMs = Date.now() + 60 * 60_000;
  await edit("expiry", 1, { name: "Still owed", expiresAtMs });
  expect(errorFor(sent, "expiry")).toBeUndefined();
  expect(watchStore.get(id)?.definition).toMatchObject({
    name: "Still owed",
    expiresAtMs,
    reaction: { prompt: "Assess the reply." },
  });
  await edit("past", 2, { expiresAtMs: Date.now() - 1 });
  expect(errorFor(sent, "past")).toMatchObject({
    message: expect.stringContaining("expiry"),
  });
  await edit("clear", 2, { expiresAtMs: null });
  expect(watchStore.get(id)?.definition.expiresAtMs).toBeUndefined();
  const ended = watchStore.get(id)!;
  watchStore.save(ended, { ...ended, state: "completed" });
  await edit("ended", 3, { name: "Too late" });
  expect(errorFor(sent, "ended")).toMatchObject({
    message: expect.stringContaining("has ended"),
  });
  await connection.handle({
    type: "changeWatch",
    requestId: "resume-ended",
    command: { kind: "setPaused", id, paused: false },
  });
  expect(errorFor(sent, "resume-ended")).toMatchObject({
    message: "This Watch has ended.",
  });

  // Past its expiry but not yet swept by maintenance counts as ended too.
  await connection.handle({
    type: "changeWatch",
    requestId: "create-lapsed",
    command: { ...command, name: "Lapsed" },
  });
  const lapsed = watchStore.forSession(own).find((row) => row.id !== id)!;
  watchStore.saveDefinition(lapsed, {
    ...lapsed.definition,
    expiresAtMs: Date.now() - 1,
  });
  await connection.handle({
    type: "changeWatch",
    requestId: "edit-lapsed",
    command: {
      kind: "update",
      id: lapsed.id,
      version: lapsed.version + 1,
      edit: { name: "Renamed late" },
    },
  });
  expect(errorFor(sent, "edit-lapsed")).toMatchObject({
    message: expect.stringContaining("has ended"),
  });
});

it("keeps a bounded history of batches with their latest delivery outcome", async () => {
  const id = await createOwn();
  for (let i = 0; i < 23; i++) {
    const row = watchStore.get(id)!;
    const lastMatch = {
      id: `batch-${i}`,
      count: 1,
      comments: [],
      matchedAtMs: 1000 + i,
    };
    watchStore.save(row, {
      ...row,
      progress: {
        ...row.progress,
        lastMatch,
        delivery: { state: "pending", atMs: 1000 + i },
      },
    });
    const pending = watchStore.get(id)!;
    watchStore.save(pending, {
      ...pending,
      progress: {
        ...pending.progress,
        delivery: { state: "delivered", atMs: 2000 + i },
      },
    });
  }
  const history = watchStore.detail(id)!.history;
  expect(history).toHaveLength(20);
  expect(history[0]).toMatchObject({
    id: "batch-22",
    delivery: { state: "delivered", atMs: 2022 },
  });
  expect(history.at(-1)?.id).toBe("batch-3");
});

it("refuses creation off-view before Jira and fences a view change during setup", async () => {
  await second.handle({
    type: "changeWatch",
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
    type: "changeWatch",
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

it("refuses a Watch whose session the user can't see", async () => {
  const id = await createOwn();
  sessionStore.remove(own);
  await second.handle({
    type: "changeWatch",
    requestId: "hidden",
    command: { kind: "setPaused", id, paused: true },
  });
  expect(errorFor(otherSent, "hidden")).toMatchObject({
    message: "This session is not available for Watches.",
  });
  await second.handle({ type: "getWatchDetail", id, requestId: "hidden-read" });
  expect(otherSent.at(-2)).toMatchObject({ detail: null });
});

it("rejects malformed or oversized Watch input in the socket decoder", () => {
  const msg = { type: "changeWatch", requestId: "request", command };
  expect(validateClientMessage(msg)).toMatchObject({ ok: true });
  const id = "00000000-0000-4000-8000-000000000000";
  expect(
    validateClientMessage({
      ...msg,
      command: { kind: "update", id, version: 2, edit: { expiresAtMs: null } },
    }),
  ).toMatchObject({ ok: true });
  const posted = {
    ...command,
    site: "example.atlassian.net",
    postedComment: { approvalId: "appr_1", itemIndex: 0 },
  };
  expect(validateClientMessage({ ...msg, command: posted })).toMatchObject({
    ok: true,
  });
  for (const bad of [
    null,
    { kind: "create", name: "without prompt" },
    { ...posted, site: 42 },
    { ...posted, site: "x".repeat(261) },
    { ...posted, postedComment: "appr_1" },
    { ...posted, postedComment: { approvalId: "", itemIndex: 0 } },
    { ...posted, postedComment: { approvalId: "appr_1", itemId: "item-1" } },
    { ...posted, postedComment: { approvalId: "appr_1" } },
    { ...posted, postedComment: { approvalId: "a".repeat(201), itemIndex: 9 } },
    ...[-1, 0.1, 10, "0", Number.MAX_SAFE_INTEGER].map((itemIndex) => ({
      ...posted,
      postedComment: { approvalId: "appr_1", itemIndex },
    })),
    { ...command, sessionId: undefined },
    { ...command, prompt: "x".repeat(8001) },
    { kind: "setPaused", id: "bad", paused: "yes" },
    { kind: "update", id, version: "1", edit: {} },
    { kind: "update", id, version: 1, edit: { issueKey: "OTHER-1" } },
    { kind: "update", id, version: 1, edit: { frequency: "hourly" } },
    { kind: "update", id, version: 1, edit: { name: "x".repeat(121) } },
  ])
    expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
      ok: false,
    });
  expect(
    validateClientMessage({ type: "getWatchDetail", id: "x", requestId: "r" }),
  ).toMatchObject({ ok: false });
});

it("answers a watches subscribe with summaries or a digest, and item reads with tombstones", async () => {
  const live = await createOwn();
  await connection.handle({
    type: "changeWatch",
    requestId: "create-2",
    command: { ...command, name: "Gone" },
  });
  const gone = watchStore.forSession(own).find((row) => row.id !== live)!.id;
  await connection.handle({
    type: "changeWatch",
    requestId: "remove",
    command: { kind: "delete", id: gone },
  });
  const out: ServerMessage[] = [];
  const viewer = new Connection(socket(out));
  try {
    await viewer.handle({ type: "subscribe", topics: ["watches"] });
    const list = out.find((msg) => msg.type === "watchList");
    expect(
      list?.type === "watchList" && list.items.map((item) => item.id),
    ).toEqual([live]);
    expect(JSON.stringify(list)).not.toContain("Assess the reply");
    expect(list?.type === "watchList" && list.revisions).toEqual([
      { id: live, revision: watchStore.get(live)!.revision },
    ]);

    const digestOut: ServerMessage[] = [];
    const digester = new Connection(socket(digestOut));
    await digester.handle({
      type: "subscribe",
      topics: ["watches"],
      digests: ["watches"],
    });
    digester.dispose();
    expect(digestOut.some((msg) => msg.type === "watchList")).toBe(false);
    expect(digestOut.find((msg) => msg.type === "stateDigest")).toMatchObject({
      topic: "watches",
      entries: [{ id: live, revision: watchStore.get(live)!.revision }],
    });

    out.length = 0;
    await viewer.handle({
      type: "getStateItems",
      topic: "watches",
      ids: [live, gone, "w_unknown"],
      requestId: "items-1",
    });
    const items = out.find((msg) => msg.type === "stateItems");
    expect(
      items?.type === "stateItems" &&
        items.events.map((event) => [event.id, event.kind]),
    ).toEqual([
      [live, "upsert"],
      [gone, "delete"],
    ]);
  } finally {
    viewer.dispose();
  }
});

it("fences a poll that read the Watch before a user edit", async () => {
  const id = await createOwn();
  const polled = watchStore.get(id)!;
  await second.handle({
    type: "changeWatch",
    requestId: "rename",
    command: {
      kind: "update",
      id,
      version: watchStore.detail(id)!.version,
      edit: { name: "Renamed" },
    },
  });
  expect(
    watchStore.save(polled, {
      ...polled,
      progress: { ...polled.progress, lastCheckedAtMs: 5 },
    }),
  ).toBe(false);
  expect(watchStore.summary(id)).toMatchObject({ name: "Renamed" });
  expect(watchStore.get(id)!.generation).toBeGreaterThan(polled.generation);
});

it("purges tombstones only after the retention window", async () => {
  const id = await createOwn();
  await connection.handle({
    type: "changeWatch",
    requestId: "remove",
    command: { kind: "delete", id },
  });
  const count = () =>
    (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM session_watches WHERE id = ?")
        .get(id) as { n: number }
    ).n;
  watchStore.purgeTombstones(Date.now() + 29 * 24 * 60 * 60_000);
  expect(count()).toBe(1);
  watchStore.purgeTombstones(Date.now() + 31 * 24 * 60 * 60_000);
  expect(count()).toBe(0);
});

it("answers an applied edit with the version it saved before settling, and a no-op with the current one", async () => {
  const id = await createOwn();
  sent.length = 0;
  await connection.handle({
    type: "changeWatch",
    requestId: "rename",
    command: { kind: "update", id, version: 0, edit: { name: "QA reply" } },
  });
  expect(sent.map((msg) => msg.type)).toEqual([
    "watchSaved",
    "stateEvents",
    "mutationSettled",
  ]);
  expect(sent[0]).toEqual({
    type: "watchSaved",
    requestId: "rename",
    id,
    version: 1,
  });
  sent.length = 0;
  await connection.handle({
    type: "changeWatch",
    requestId: "same",
    command: { kind: "update", id, version: 1, edit: { name: " QA  reply " } },
  });
  expect(sent.find((msg) => msg.type === "watchSaved")).toEqual({
    type: "watchSaved",
    requestId: "same",
    id,
    version: 1,
  });
  // The detail carries every editable setting at the version it names.
  expect(watchStore.detail(id)).toMatchObject({
    version: 1,
    name: "QA reply",
    frequency: "once",
    prompt: "Assess the reply.",
  });
  // Pause and remove answer only with the settle.
  sent.length = 0;
  await connection.handle({
    type: "changeWatch",
    requestId: "pause",
    command: { kind: "setPaused", id, paused: true },
  });
  expect(sent.some((msg) => msg.type === "watchSaved")).toBe(false);
});

it.each(["local", "gateway"] as const)(
  "creates a Gmail Watch over the %s reader through the socket decoder and production dispatch, keeping raw input to the runtime and showing only fixed failures",
  async (mode) => {
    const binding = gmailBinding("user", mode);
    resetGmailFake(binding);
    gmailFake.threads.set("thread-1", [{ id: "m1" }, { id: "m2" }]);
    const gmail = {
      kind: "create",
      source: "gmailThreadReply",
      sessionId: own,
      name: "Thread reply",
      prompt: "Answer the reply.",
      threadId: "  thread-1 ",
      senderEmail: " QA@Example.com",
      frequency: "continuous",
    } as const;
    const decode = (requestId: string, patch: Record<string, unknown> = {}) => {
      const result = validateClientMessage({
        type: "changeWatch",
        requestId,
        command: { ...gmail, ...patch },
      });
      if (!result.ok) throw new Error(result.reason);
      return result.msg;
    };
    // A control character passes the decoder and is refused by the runtime
    // before any read, never trimmed into a valid ID.
    await connection.handle(decode("tab", { threadId: "thread-1\t" }));
    expect(errorFor(sent, "tab")).toMatchObject({
      message: expect.stringContaining("thread ID"),
    });
    expect(gmailFake.calls).toEqual([]);
    gmailFake.fail = () => new Error("PRIVATE upstream text") as never;
    await connection.handle(decode("fail"));
    expect(errorFor(sent, "fail")).toMatchObject({
      message:
        "Couldn't read Gmail for this Watch. Check the connection and try again.",
    });
    gmailFake.fail = undefined;
    gmailFake.threads.set(
      "thread-1",
      Array.from({ length: 1001 }, (_, i) => ({ id: `m${i}` })),
    );
    await connection.handle(decode("overflow"));
    expect(errorFor(sent, "overflow")).toMatchObject({
      message: GMAIL_WATCH_TEXTS.overflow,
    });
    gmailFake.threads.set("thread-1", [{ id: "m1" }, { id: "m2" }]);
    gmailFake.calls = [];
    await connection.handle(decode("create"));
    expect(errorFor(sent, "create")).toBeUndefined();
    expect(gmailFake.calls.map((call) => [call.op, call.thread])).toEqual([
      ["identify", undefined],
      ["check", { threadId: "thread-1" }],
    ]);
    const [row] = watchStore.forSession(own);
    expect(row!.definition).toMatchObject({
      source: {
        kind: "gmailThreadReply",
        threadId: "thread-1",
        senderEmail: "qa@example.com",
      },
      authority: binding,
    });
    // Every holder gets the summary: the thread alone, never the sender,
    // binding, prompt, message IDs or upstream text.
    const event = otherSent.findLast((msg) => msg.type === "stateEvents");
    expect(event).toMatchObject({
      topic: "watches",
      events: [
        {
          kind: "upsert",
          item: {
            source: { kind: "gmailThreadReply", threadId: "thread-1" },
          },
        },
      ],
    });
    const wire = JSON.stringify([sent, otherSent]);
    for (const secret of [
      "qa@example.com",
      binding.digest,
      "PRIVATE",
      '"authority"',
      '"m1"',
      "Answer the reply",
    ])
      expect(wire).not.toContain(secret);
    // Off-view creation reads nothing.
    gmailFake.calls = [];
    await second.handle(decode("off-view"));
    expect(errorFor(otherSent, "off-view")).toBeDefined();
    expect(gmailFake.calls).toEqual([]);
  },
);

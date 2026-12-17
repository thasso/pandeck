import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { SlackWatchCreate } from "@assistant/shared/watches";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SLACK_STATIC_CONFIG } from "../config.ts";
import { Connection } from "../connection.ts";
import { getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isSlackWatch, watchStore } from "../db/watchStore.ts";
import { hub } from "../hub.ts";
import {
  approvalForId,
  approvalsForSession,
  grantApprovalForSession,
  resolveApproval,
  revokeApprovalGrant,
  runAutoApprovals,
  setApprovalBroadcastForTests,
} from "../pendingApprovals.ts";
import { installRemoteIntegrationPort } from "../remoteIntegrations.ts";
import { applyListing, markDisconnected } from "../remoteTools.ts";
import {
  slackWatchTsAtMs,
  type SlackWatchAnswer,
  type SlackWatchRequest,
} from "../slackWatchContract.ts";
import { updateSlackSettings } from "../slackSettings.ts";
import { fakeSlackWatchCredential } from "../test/slackWatchFixture.ts";
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import { installSlackWatchPort } from "./slackWatchPort.ts";
import { saveWatchCreate } from "./watchCommands.ts";
import { makeWatchPoller } from "./watchPolling.ts";

const jiraConnect = vi.hoisted(() => vi.fn());
vi.mock("./watchJira.ts", async (load) => ({
  ...(await load<typeof import("./watchJira.ts")>()),
  connectWatchJira: jiraConnect,
}));

const BASE = 1_717_426_730_000;
const ROOT = "1717426730.000100";
const SELF = "U123";
const TEAM = "T123";
const token = fakeSlackWatchCredential("create");
const rotated = fakeSlackWatchCredential("create-rotated");
const pins = {
  teamId: SLACK_STATIC_CONFIG.teamId,
  workspaceHost: SLACK_STATIC_CONFIG.workspaceHost,
};
const [, manage] = watchTools;
const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let viewing: string;
/** What auth.test answers, and what each conversations.replies call answers. */
let identity: { team_id: string; user_id: string };
let replies: (() => Response | Promise<Response>)[];
let requests: Record<string, string>[];
let auths: number;

const fields = {
  kind: "create",
  source: "slackThreadReply",
  name: "  Thread   reply ",
  channelId: "C0123ABCD",
  threadTs: ROOT,
  actorUserId: "U222",
  start: "now",
  prompt: "Assess the reply.",
  frequency: "continuous",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "slackThreadReply",
  name: "Thread reply",
  channelId: "C0123ABCD",
  threadTs: ROOT,
  actorUserId: "U222",
  prompt: "Assess the reply.",
  frequency: "once",
} as const;

function session() {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "Slack session",
    messageCount: 1,
  });
  sessions.push(id);
  return id;
}

const root = () =>
  Response.json({
    ok: true,
    messages: [{ type: "message", ts: ROOT, thread_ts: ROOT, user: "U222" }],
    has_more: false,
  });
const page = (messages: unknown[]) =>
  Response.json({ ok: true, messages, has_more: false });

function socket(out: ServerMessage[]) {
  return {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => out.push(JSON.parse(raw) as ServerMessage),
  } as unknown as ConstructorParameters<typeof Connection>[0];
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches; DELETE FROM slack_watch_quota;",
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(BASE + 5_000);
  Object.assign(SLACK_STATIC_CONFIG, {
    teamId: TEAM,
    workspaceHost: "example.slack.com",
  });
  vi.stubEnv("SLACK_USER_TOKEN", undefined);
  updateSlackSettings({ enabled: true, userToken: token });
  identity = { team_id: TEAM, user_id: SELF };
  replies = [];
  requests = [];
  auths = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "https://slack.com/api/auth.test") {
      auths++;
      return Response.json({
        ok: true,
        ...identity,
        url: "https://example.slack.com/",
      });
    }
    if (
      url !== "https://slack.com/api/conversations.replies" ||
      init.method !== "POST"
    )
      throw new Error(`Unexpected Slack call: ${url}`);
    requests.push(Object.fromEntries(init.body as URLSearchParams));
    const answer = replies.shift();
    if (!answer) throw new Error("Unexpected Slack request");
    return answer();
  });
  caller = session();
  viewing = caller;
  sent = [];
  connection = new Connection(socket(sent));
  vi.spyOn(connection, "viewingSessionId").mockImplementation(() => viewing);
  vi.spyOn(connection, "wantsTopic").mockImplementation(
    (topic) => topic === "watches",
  );
  hub.register(connection);
  setApprovalBroadcastForTests(
    () => {},
    () => {},
  );
});

afterEach(() => {
  hub.unregister(connection);
  connection.dispose();
  setApprovalBroadcastForTests(null);
  updateSlackSettings({ enabled: false, disconnect: true });
  Object.assign(SLACK_STATIC_CONFIG, pins);
  for (const id of sessions.splice(0)) sessionStore.remove(id);
  jiraConnect.mockReset();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function create(
  command: Partial<SlackWatchCreate> = {},
  requestId = "create",
) {
  await connection.handle({
    type: "changeWatch",
    requestId,
    command: { ...fields, sessionId: caller, ...command },
  });
  return sent.find(
    (msg) => msg.type === "error" && msg.requestId === requestId,
  );
}

const ctx = (id = caller) => ({
  toolCallId: "slack-watch-call",
  session: {
    sessionId: id,
    harness: "pi" as const,
    agentType: "developer" as const,
  },
});

async function propose(request: Record<string, unknown> = TOOL_CREATE) {
  await manage!.execute({ request }, ctx());
  const card = approvalsForSession(caller).at(-1)!;
  expect(card.body.kind).toBe("watchChange");
  return card;
}

const approve = (card: ApprovalCard) =>
  resolveApproval(card.id, "approved", undefined, { forSession: false });

function readStarted() {
  let notify!: () => void;
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  return { started, notify };
}

it("creates a start-now Slack Watch on the open session after proving the exact root, and checks it", async () => {
  replies.push(root);
  expect(await create()).toBeUndefined();
  expect(requests).toEqual([
    expect.objectContaining({ channel: "C0123ABCD", ts: ROOT, limit: "1" }),
  ]);
  const [row] = watchStore.forSession(caller);
  if (!row || !isSlackWatch(row)) throw new Error("Expected a Slack Watch");
  expect(row.definition).toEqual({
    name: "Thread reply",
    source: {
      kind: "slackThreadReply",
      channelId: "C0123ABCD",
      threadTs: ROOT,
      actorUserId: "U222",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Assess the reply." },
    frequency: "continuous",
    authority: { teamId: TEAM, userId: SELF, source: "local-settings" },
  });
  // The create request's clock, in Slack's six fractional digits.
  expect(row.progress.cursor).toEqual({ ts: slackWatchTsAtMs(BASE + 5_000) });
  // The topic summary carries neither the filter, start nor the account.
  expect(JSON.stringify(sent)).not.toMatch(/U123|T123|local-settings/);

  // The first check of the created Watch reads after its cursor only.
  vi.setSystemTime(BASE + 60_000);
  const reply = (ts: string, user = "U222") => ({
    type: "message",
    thread_ts: ROOT,
    ts,
    user,
  });
  replies.push(() =>
    page([reply("1717426736.000000", SELF), reply("1717426737.000000")]),
  );
  await makeWatchPoller({ now: () => BASE + 60_000 }).tick(
    new AbortController().signal,
  );
  expect(requests.at(-1)).toMatchObject({
    channel: "C0123ABCD",
    ts: ROOT,
    oldest: slackWatchTsAtMs(BASE + 5_000),
    latest: slackWatchTsAtMs(BASE + 60_000),
  });
  const checked = watchStore.get(row.id)!;
  expect(checked.progress).toMatchObject({
    cursor: { ts: "1717426737.000000" },
    lastMatch: {
      count: 1,
      replies: [expect.objectContaining({ ts: "1717426737.000000" })],
    },
  });
  expect(checked.progress.checkError).toBeUndefined();
});

it("starts after the root to include existing replies, and never earlier than the root", async () => {
  replies.push(root, root);
  expect(await create({ start: "afterRoot" })).toBeUndefined();
  // A request clock before the root still starts at the root.
  vi.setSystemTime(BASE - 60_000);
  expect(await create({ start: "now" }, "early")).toBeUndefined();
  expect(
    watchStore.forSession(caller).map((row) => row.progress.cursor),
  ).toEqual([{ ts: ROOT }, { ts: ROOT }]);
});

it.each([
  [{ channelId: "c0123abcd" }, "conversation ID"],
  [
    { channelId: "https://example.slack.com/archives/C0123ABCD" },
    "conversation ID",
  ],
  [{ threadTs: "1717426730.0001" }, "six digits"],
  [{ threadTs: "1717426730000100" }, "six digits"],
  [{ actorUserId: "Alice" }, "exact Slack user ID"],
  [{ start: "later" as never }, "Choose where"],
  [{ name: " " }, "Enter a name"],
] as const)("refuses %o before any Slack call", async (patch, message) => {
  // The socket decoder already refuses malformed IDs; the shared command
  // refuses them too, for agents and other callers.
  await expect(
    saveWatchCreate(
      { ...fields, sessionId: caller, ...patch } as SlackWatchCreate,
      () => {},
    ),
  ).rejects.toThrow(message);
  expect(auths).toBe(0);
  expect(requests).toEqual([]);
  expect(watchStore.list()).toEqual([]);
});

it("refuses the connected account as the user filter before reading the thread", async () => {
  expect(await create({ actorUserId: SELF })).toMatchObject({
    watchChange: true,
    message: "A Watch can't match its own Slack account.",
  });
  expect(requests).toEqual([]);
  expect(watchStore.list()).toEqual([]);
});

it("refuses a missing root, a reply as root, and a credential change during setup without writing", async () => {
  replies.push(() => page([]));
  expect(await create({}, "missing")).toMatchObject({
    message:
      "Slack could not find this thread or reply for the connected account.",
  });
  replies.push(() =>
    page([{ type: "message", ts: ROOT, thread_ts: "1717426729.000000" }]),
  );
  expect(await create({}, "reply")).toMatchObject({
    message: expect.stringContaining("could not find this thread"),
  });
  replies.push(() => {
    updateSlackSettings({ enabled: true, userToken: rotated });
    return root();
  });
  expect(await create({}, "rotated")).toMatchObject({
    message: expect.stringContaining("changed"),
  });
  expect(watchStore.list()).toEqual([]);
  // No raw Slack text or token in any refusal.
  expect(JSON.stringify(sent)).not.toContain("xoxp");
});

it("requires the same session open on this connection, before Slack and again after the root read", async () => {
  viewing = "elsewhere";
  expect(await create({}, "off-view")).toMatchObject({
    message: expect.stringContaining("Open the session"),
  });
  expect(auths).toBe(0);
  viewing = caller;
  replies.push(() => {
    viewing = "elsewhere";
    return root();
  });
  expect(await create({}, "moved")).toMatchObject({
    message: expect.stringContaining("Open this session again"),
  });
  expect(watchStore.list()).toEqual([]);
});

it("refuses mixed and malformed Slack creates in the socket decoder", () => {
  const msg = { type: "changeWatch", requestId: "r" };
  const command = { ...fields, sessionId: caller };
  expect(validateClientMessage({ ...msg, command })).toMatchObject({
    ok: true,
  });
  const { actorUserId: _actor, ...anyone } = command;
  expect(validateClientMessage({ ...msg, command: anyone })).toMatchObject({
    ok: true,
  });
  for (const bad of [
    { ...command, issueKey: "TEST-1" },
    { ...command, site: "example.atlassian.net" },
    { ...command, authorAccountId: "U222" },
    { ...command, postedComment: { approvalId: "a", itemIndex: 0 } },
    { ...command, source: "jiraComment" },
    { ...command, source: "slack" },
    { ...command, channelId: "C0123abcd" },
    { ...command, channelId: "U0123ABCD" },
    { ...command, threadTs: 1717426730.0001 },
    { ...command, threadTs: "1717426730.0001" },
    { ...command, threadTs: " 1717426730.000100" },
    { ...command, actorUserId: "" },
    { ...command, actorUserId: "B0123" },
    { ...command, start: undefined },
    { ...command, start: { kind: "now" } },
    { ...command, authority: { teamId: TEAM } },
    { ...command, cursor: { ts: ROOT } },
    {
      kind: "create",
      sessionId: caller,
      name: "Jira",
      issueKey: "TEST-1",
      prompt: "p",
      frequency: "once",
      channelId: "C0123ABCD",
    },
  ])
    expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
      ok: false,
    });
});

it("works through the gateway port with its own binding and no local fallback", async () => {
  const detach = installRemoteIntegrationPort({
    status: async () => ({ connected: false }),
    set: async () => ({ connected: false }),
    clear: async () => {},
  });
  const seen: SlackWatchRequest["kind"][] = [];
  let reordered = false;
  let gatewayUser = "U900";
  const peer = {};
  const unport = installSlackWatchPort({
    peer: () => peer,
    call: async (_peer, request): Promise<SlackWatchAnswer> => {
      seen.push(request.kind);
      if (request.kind === "identity")
        return {
          ok: true,
          result: {
            kind: "identity",
            binding: reordered
              ? { source: "gateway-oauth", userId: gatewayUser, teamId: TEAM }
              : { teamId: TEAM, userId: gatewayUser, source: "gateway-oauth" },
          },
        };
      return { ok: true, result: { kind: "root" } };
    },
  });
  applyListing([
    {
      name: "slack_thread_read",
      product: "slack",
      actionKey: "slack:read",
      effect: "read",
      description: "Read Slack thread",
      inputSchema: { type: "object" },
    },
  ]);
  try {
    expect(await create()).toBeUndefined();
    expect(seen).toEqual(["identity", "root", "identity"]);
    expect(watchStore.forSession(caller)[0]?.definition.authority).toEqual({
      teamId: TEAM,
      userId: "U900",
      source: "gateway-oauth",
    });
    const card = await propose();
    reordered = true;
    expect((await approve(card)).card.status).toBe("executed");
    expect(seen).toEqual(
      Array.from({ length: 3 }, () => ["identity", "root", "identity"]).flat(),
    );
    const changed = await propose();
    const before = seen.length;
    gatewayUser = "U999";
    expect((await approve(changed)).card).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Restore the Watch's connection"),
    });
    expect(seen.slice(before)).toEqual(["identity"]);
    expect(watchStore.forSession(caller)).toHaveLength(2);
    expect(auths).toBe(0);
    expect(requests).toEqual([]);
  } finally {
    unport();
    detach();
    markDisconnected();
  }
});

it("proposes a Slack create without writing or exposing the account, and starts it at approval", async () => {
  replies.push(root);
  const card = await propose({ ...TOOL_CREATE, start: "afterRoot" });
  expect(card.body).toMatchObject({
    operation: "create",
    grantEligible: true,
    settings: {
      name: "Thread reply",
      source: {
        kind: "slackThreadReply",
        channelId: "C0123ABCD",
        threadTs: ROOT,
        actorUserId: "U222",
        start: { kind: "afterRoot" },
      },
      frequency: "once",
      state: "active",
    },
  });
  expect(JSON.stringify(card)).not.toMatch(/U123|T123|local-settings/);
  expect(watchStore.list()).toEqual([]);

  replies.push(root);
  const now = await propose();
  vi.setSystemTime(BASE + 90_000);
  replies.push(root, root);
  expect((await approve(now)).card).toMatchObject({
    status: "executed",
    resultSummary: expect.stringContaining("Thread reply"),
  });
  expect((await approve(card)).card.status).toBe("executed");
  expect(requests).toHaveLength(4);
  expect(requests.every((r) => r.ts === ROOT && r.limit === "1")).toBe(true);
  expect(
    watchStore.forSession(caller).map((row) => row.progress.cursor),
  ).toEqual([{ ts: slackWatchTsAtMs(BASE + 90_000) }, { ts: ROOT }]);
  expect(watchStore.forSession(caller)[0]?.definition.authority).toEqual({
    teamId: TEAM,
    userId: SELF,
    source: "local-settings",
  });
});

it.each(["account", "team", "source", "root"] as const)(
  "fails an approved Slack create when the reviewed %s changes, without writing",
  async (change) => {
    replies.push(root);
    const card = await propose();
    if (change === "account") identity = { ...identity, user_id: "U999" };
    if (change === "team") identity = { ...identity, team_id: "T999" };
    if (change === "source") vi.stubEnv("SLACK_USER_TOKEN", rotated);
    if (change === "source")
      updateSlackSettings({ enabled: true, disconnect: true });
    replies.push(change === "root" ? () => page([]) : root);
    const before = requests.length;
    expect((await approve(card)).card.status).toBe("failed");
    expect(watchStore.list()).toEqual([]);
    // A different account never gets to read the reviewed thread.
    if (change !== "root") expect(requests.length).toBe(before);
  },
);

it.each(["click", "standing", "delayed", "revoked", "expired", "reconnected"])(
  "%s approval rechecks the exact Slack root under one successful resource call per minute",
  async (mode) => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(BASE + 5000);
    if (mode === "standing" || mode === "revoked")
      grantApprovalForSession(caller, "watch:create");
    const allowedAt = Date.now() + 60_000;
    const { started, notify } = readStarted();
    const read = () => {
      notify();
      return Date.now() >= allowedAt
        ? root()
        : new Response(null, {
            status: 429,
            headers: {
              "Retry-After": String(Math.ceil((allowedAt - Date.now()) / 1000)),
            },
          });
    };
    replies.push(root, read, read);
    const card = await propose({
      ...TOOL_CREATE,
      ...(mode === "expired" ? { expiresAtMs: allowedAt - 1000 } : {}),
    });
    if (mode === "delayed") await vi.advanceTimersByTimeAsync(90_000);
    const executionStart = Date.now();
    const execution =
      mode === "standing" || mode === "revoked"
        ? runAutoApprovals(caller, false)
        : approve(card);
    await started;
    await vi.advanceTimersByTimeAsync(0);
    if (mode !== "delayed") {
      expect(approvalForId(card.id)?.status).toBe("executing");
      await vi.advanceTimersByTimeAsync(59_000);
      expect(requests).toHaveLength(2);
      expect(watchStore.forSession(caller)).toEqual([]);
      if (mode === "revoked") revokeApprovalGrant(caller, "watch:create");
      if (mode === "reconnected") {
        updateSlackSettings({ userToken: rotated });
        identity = { ...identity, user_id: "U999" };
      }
      await vi.advanceTimersByTimeAsync(1000);
    }
    await execution;
    if (mode === "revoked" || mode === "expired" || mode === "reconnected") {
      const reason = {
        revoked: "The session grant was revoked.",
        expired: "The expiry has passed.",
        reconnected:
          "The Slack workspace, account or credential source changed.",
      }[mode];
      expect(approvalForId(card.id)).toMatchObject({
        status: "failed",
        error: expect.stringContaining(reason),
      });
      expect(requests).toHaveLength(2);
      expect(watchStore.forSession(caller)).toEqual([]);
    } else {
      expect(approvalForId(card.id)?.status).toBe("executed");
      expect(requests).toHaveLength(mode === "delayed" ? 2 : 3);
      expect(
        watchStore.forSession(caller).map((row) => row.progress.cursor),
      ).toEqual([{ ts: slackWatchTsAtMs(executionStart) }]);
    }
    expect(requests.every((r) => r.ts === ROOT && r.limit === "1")).toBe(true);
  },
);

it.each([60, 3600])(
  "refuses an approval after a %s-second limit that cannot be retried again",
  async (retryAfter) => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(BASE + 5000);
    const { started, notify } = readStarted();
    const read = () => {
      notify();
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": String(retryAfter) },
      });
    };
    replies.push(root, read, read);
    const card = await propose();
    const execution = approve(card);
    await started;
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await execution).card).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Slack rate limited"),
    });
    expect(requests).toHaveLength(retryAfter === 60 ? 3 : 2);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("does not write under a grant revoked or a target archived during the approval's root read", async () => {
  grantApprovalForSession(caller, "watch:create");
  replies.push(root);
  const card = await propose();
  replies.push(() => {
    revokeApprovalGrant(caller, "watch:create");
    return root();
  });
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)).toMatchObject({
    status: "failed",
    error: "The session grant was revoked.",
  });
  const target = session();
  replies.push(root);
  const cross = await propose({ ...TOOL_CREATE, targetSessionId: target });
  expect(cross.body).toMatchObject({ grantEligible: false });
  replies.push(() => {
    sessionStore.setArchived(target, true);
    return root();
  });
  expect((await approve(cross)).card.status).toBe("failed");
  expect(watchStore.list()).toEqual([]);
});

it("refuses mixed or malformed agent requests and the own account before any card", async () => {
  for (const [request, message] of [
    [
      { ...TOOL_CREATE, issueKey: "TEST-1" },
      "Unexpected Watch field: issueKey",
    ],
    [{ ...TOOL_CREATE, afterCommentId: "1" }, "Unexpected Watch field"],
    [{ ...TOOL_CREATE, source: "jiraComment" }, "source must be"],
    [{ ...TOOL_CREATE, threadTs: "1717426730.0001" }, "threadTs must match"],
    [{ ...TOOL_CREATE, channelId: "general" }, "channelId must match"],
    [{ ...TOOL_CREATE, actorUserId: "@alice" }, "actorUserId must match"],
    [{ ...TOOL_CREATE, start: "afterComment" }, "start must be"],
    [
      {
        operation: "create",
        name: "Jira",
        issueKey: "TEST-1",
        prompt: "p",
        frequency: "once",
        channelId: "C0123ABCD",
      },
      "Unexpected Watch field: channelId",
    ],
  ] as const)
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow(message);
  expect(auths).toBe(0);
  await expect(
    manage!.execute({ request: { ...TOOL_CREATE, actorUserId: SELF } }, ctx()),
  ).rejects.toThrow("own Slack account");
  expect(requests).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
  expect(jiraConnect).not.toHaveBeenCalled();
});

it("resumes a Slack Watch only under its saved account; pause needs no Slack", async () => {
  replies.push(root);
  await create();
  const row = watchStore.forSession(caller)[0]!;
  updateSlackSettings({ enabled: false });
  const pause = await propose({ operation: "pause", id: row.id, version: 0 });
  expect((await approve(pause)).card.status).toBe("executed");
  expect(watchStore.get(row.id)?.state).toBe("paused");

  updateSlackSettings({ enabled: true });
  identity = { ...identity, user_id: "U999" };
  const refused = await propose({
    operation: "resume",
    id: row.id,
    version: 0,
  });
  expect(refused.body).toMatchObject({
    before: { state: "paused" },
    settings: { state: "active" },
  });
  expect((await approve(refused)).card).toMatchObject({
    status: "failed",
    error: expect.stringContaining("Restore the Watch's connection"),
  });
  expect(watchStore.get(row.id)?.state).toBe("paused");

  identity = { team_id: TEAM, user_id: SELF };
  const resume = await propose({ operation: "resume", id: row.id, version: 0 });
  const reads = requests.length;
  expect((await approve(resume)).card.status).toBe("executed");
  expect(watchStore.get(row.id)?.state).toBe("active");
  // Resume checks the account, not the thread.
  expect(requests.length).toBe(reads);
});

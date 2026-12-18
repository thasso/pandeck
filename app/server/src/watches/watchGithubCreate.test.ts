/**
 * Creating a GitHub pull request lifecycle Watch (`docs/watches.md`): exact
 * locators refused before any request, by hand on the open session's own
 * connection, and by an agent through a card that pins the account and the
 * pull request but proves the state again at execution. A stubbed GitHub
 * REST API on the local PAT route; no live GitHub or credentials.
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubPullRequestWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubWatch, watchStore } from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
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
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import { changeWatch, saveWatchCreate } from "./watchCommands.ts";
import { GITHUB_WATCH_INTERVAL_MS } from "./watchGithubPolling.ts";

const TOKEN = "fake-github-watch-create-0001";
const NODE = "PR_kwDOCreate7";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const A = "a1".repeat(20);
const B = "b2".repeat(20);
const [, manage] = watchTools;
/** What no summary or read may show of a change Watch: its pin and cursor. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "pullRequestNodeId",
    "cursor",
    "conflict",
    "headSha",
    "baseKey",
  ],
  texts: [NODE, TOKEN, A, SENTINEL, "local-pat"],
  values: ["Octo"],
  numbers: [42],
};
type PrState = "open" | "closed" | "merged";

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
/** `"absent"` leaves `mergeable` out of the answer. */
let pr: {
  state: PrState;
  nodeId: string;
  head: string | null;
  mergeable: boolean | null | "absent";
};
let onPull: (() => void) | undefined;

const fields = {
  kind: "create",
  source: "githubPullRequestState",
  name: "  Merge   watch ",
  repo: "acme/web",
  number: 7,
  event: "merged",
  start: "now",
  prompt: "Deploy once it merges.",
  frequency: "once",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubPullRequestState",
  name: "Close watch",
  repo: "acme/web",
  number: 7,
  event: "closed",
  start: "includeCurrent",
  prompt: "Find out why it closed.",
  frequency: "once",
} as const;

/** `prefix` replaces the ID's first 8 hex digits, as a random one may. */
function session(prefix?: string) {
  const id = prefix ? `${prefix}${randomUUID().slice(8)}` : randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub session",
    messageCount: 1,
  });
  sessions.push(id);
  return id;
}

function socket(out: ServerMessage[]) {
  return {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => out.push(JSON.parse(raw) as ServerMessage),
  } as unknown as ConstructorParameters<typeof Connection>[0];
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  calls = [];
  user = { id: 42, login: "Octo" };
  pr = { state: "open", nodeId: NODE, head: A, mergeable: true };
  onPull = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === "/repos/acme/web/pulls/7") {
        onPull?.();
        return Response.json({
          number: 7,
          node_id: pr.nodeId,
          state: pr.state === "open" ? "open" : "closed",
          merged: pr.state === "merged",
          merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
          title: SENTINEL,
          ...(pr.head === null
            ? {}
            : { head: { sha: pr.head, ref: SENTINEL } }),
          base: { ref: SENTINEL, repo: { full_name: "acme/web" } },
          ...(pr.mergeable === "absent" ? {} : { mergeable: pr.mergeable }),
        });
      }
      return Response.json({ message: SENTINEL }, { status: 404 });
    }),
  );
  caller = session();
  sent = [];
  connection = new Connection(socket(sent));
  vi.spyOn(connection, "viewingSessionId").mockImplementation(() => caller);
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
  for (const id of sessions.splice(0)) sessionStore.remove(id);
  vi.unstubAllGlobals();
});

async function create(
  command: Partial<GithubPullRequestWatchCreate> = {},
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

const ctx = () => ({
  toolCallId: "github-watch-call",
  session: {
    sessionId: caller,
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

function only() {
  const rows = watchStore.forSession(caller);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  if (!isGithubWatch(row)) throw new Error("Expected a GitHub Watch");
  return row;
}

it("creates a start-now Watch on the open session after proving the account and pull request; the next check waits an interval", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  const row = only();
  expect(row.definition).toEqual({
    name: "Merge watch",
    source: {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event: "merged",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Deploy once it merges." },
    frequency: "once",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: NODE,
  });
  expect(row.progress.cursor).toEqual({ prState: "open" });
  expect(row.progress.delivery).toBeUndefined();
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  // Neither the account nor the node ID reaches the browser.
  expect(JSON.stringify(sent)).not.toMatch(/PR_kwDO|octo|local-pat|SENTINEL/i);
  expect(watchStore.detail(row.id)).not.toHaveProperty("authority");
  expect(JSON.stringify(watchStore.detail(row.id))).not.toMatch(
    /PR_kwDO|octo|local-pat/i,
  );
});

it.each([
  ["closed", "closed", true],
  ["merged", "merged", true],
  ["closed", "open", false],
  ["merged", "closed", false],
] as const)(
  "includeCurrent for %s on a %s pull request is pending at insertion: %s",
  async (event, state, matches) => {
    pr.state = state;
    expect(await create({ event, start: "includeCurrent" })).toBeUndefined();
    const row = only();
    expect(row.progress.cursor).toEqual({ prState: state });
    const history = watchStore.detail(row.id)!.history;
    if (!matches) {
      expect(row.progress.delivery).toBeUndefined();
      expect(history).toEqual([]);
      return;
    }
    expect(row.progress.delivery?.state).toBe("pending");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      count: 1,
      pullRequest: { event, current: true, repo: "acme/web", number: 7 },
      delivery: { state: "pending" },
    });
  },
);

it.each([
  ["closed", "now"],
  ["closed", "includeCurrent"],
  ["merged", "now"],
  ["reopened", "now"],
] as const)(
  "refuses a %s Watch starting %s on an already merged pull request",
  async (event, start) => {
    pr.state = "merged";
    const error = await create({ event, start });
    expect(error).toMatchObject({
      message: expect.stringContaining("already merged"),
    });
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses malformed, mixed or unsafe creates before any request", async () => {
  const msg = { type: "changeWatch", requestId: "r" };
  const base = { ...fields, sessionId: caller };
  for (const bad of [
    { ...base, repo: "https://github.com/acme/web" },
    { ...base, repo: "acme/web/pulls" },
    { ...base, repo: "acme/.." },
    { ...base, repo: "acme/web?x=1" },
    { ...base, repo: "-acme/web" },
    { ...base, number: 0 },
    { ...base, number: 1.5 },
    { ...base, number: "7" },
    { ...base, event: "closedOrMerged" },
    { ...base, event: "reopened", start: "includeCurrent" },
    { ...base, start: "afterRoot" },
    { ...base, issueKey: "PA-7" },
    { ...base, channelId: "C0123ABCD" },
    { ...base, nodeId: NODE },
    { ...base, cursor: { prState: "closed" } },
  ])
    expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
      ok: false,
    });
  expect(validateClientMessage({ ...msg, command: base })).toMatchObject({
    ok: true,
  });
  // The server refuses the same on its own, before reading GitHub.
  for (const bad of [
    { repo: "acme/.." },
    { number: -1 },
    { event: "reopened", start: "includeCurrent" },
  ] as const)
    await expect(
      saveWatchCreate(
        { ...base, ...bad } as GithubPullRequestWatchCreate,
        () => {},
      ),
    ).rejects.toThrow();
  expect(calls).toEqual([]);
});

it("refuses tool requests with another source's fields or an impossible start", async () => {
  for (const request of [
    { ...TOOL_CREATE, issueKey: "PA-7" },
    { ...TOOL_CREATE, event: "reopened" },
    { ...TOOL_CREATE, repo: "acme" },
    { ...TOOL_CREATE, number: 0 },
    { ...TOOL_CREATE, pullRequestNodeId: NODE },
  ])
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it("an approval pins the account and pull request, never the proposal's state", async () => {
  const card = await propose();
  expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  const body = JSON.stringify(card.body);
  expect(body).toContain('"event":"closed"');
  expect(body).toContain('"includeCurrent"');
  expect(body).not.toMatch(/PR_kwDO|octo|local-pat|accountId/i);
  // Closed between proposal and approval: execution sees it and owes it.
  pr.state = "closed";
  expect((await approve(card)).card.status).toBe("executed");
  const row = only();
  expect(row.progress.cursor).toEqual({ prState: "closed" });
  expect(row.progress.lastMatch?.pullRequest).toMatchObject({
    event: "closed",
    current: true,
  });
  expect(row.definition.pullRequestNodeId).toBe(NODE);
});

it("a proposal seen closed but executed open just records the open baseline", async () => {
  pr.state = "closed";
  const card = await propose();
  pr.state = "open";
  expect((await approve(card)).card.status).toBe("executed");
  const row = only();
  expect(row.progress.cursor).toEqual({ prState: "open" });
  expect(row.progress.lastMatch).toBeUndefined();
});

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced pull request", () => void (pr.nodeId = "PR_kwDOReplaced")],
  ["a disabled integration", () => updateGithubSettings({ enabled: false })],
])(
  "refuses execution after %s, with no Watch written",
  async (_name, change) => {
    const card = await propose();
    change();
    const result = await approve(card);
    updateGithubSettings({ enabled: true });
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(SENTINEL);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("accepts the same numeric account under a new login at execution", async () => {
  const card = await propose();
  user = { id: 42, login: "Octo-Renamed" };
  expect((await approve(card)).card.status).toBe("executed");
  expect(only().definition.authority).toEqual({
    route: "local-pat",
    accountId: 42,
    login: "octo-renamed",
  });
});

it("a grant revoked while execution reads GitHub writes nothing", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  onPull = () => revokeApprovalGrant(caller, "watch:create");
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)).toMatchObject({
    status: "failed",
    error: expect.stringContaining("revoked"),
  });
  expect(watchStore.forSession(caller)).toEqual([]);
});

/** Rewrite a pending card's private server context, then reopen the DB. */
function restore(
  card: ApprovalCard,
  edit: (binding: Record<string, unknown>) => void,
) {
  const stored = approvalStore.get(card.id)!;
  edit(stored.context.createBinding as Record<string, unknown>);
  approvalStore.update(stored);
  closeDb();
}

it.each([
  [
    "missing",
    (binding: Record<string, unknown>) => delete binding.pullRequestNodeId,
  ],
  [
    "empty",
    (binding: Record<string, unknown>) => void (binding.pullRequestNodeId = ""),
  ],
])(
  "refuses a restored create whose pull request pin is %s rather than adopting whatever the number names now",
  async (_name, damage) => {
    const card = await propose();
    restore(card, damage);
    pr.nodeId = "PR_kwDOReplaced";
    pr.state = "closed";
    calls = [];
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("a restored create keeps its pin: a replaced pull request is refused, the reviewed one executes", async () => {
  const replaced = await propose();
  restore(replaced, () => {});
  pr.nodeId = "PR_kwDOReplaced";
  expect((await approve(replaced)).card.status).toBe("failed");
  expect(watchStore.forSession(caller)).toEqual([]);
  pr.nodeId = NODE;
  const card = await propose();
  // Key order is not part of the pin.
  restore(card, (binding) => {
    binding.source = Object.fromEntries(
      Object.entries(binding.source as object).reverse(),
    );
  });
  expect((await approve(card)).card.status).toBe("executed");
  expect(only().definition.pullRequestNodeId).toBe(NODE);
});

it.each([
  ["disabled", () => updateGithubSettings({ enabled: false })],
  ["given another token", () => updateGithubSettings({ token: `${TOKEN}-b` })],
])(
  "an approved resume stays paused when GitHub is %s after the proof, before the write",
  async (_name, change) => {
    expect(await create()).toBeUndefined();
    const { id, version } = only();
    await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
    const card = await propose({ operation: "resume", id, version });
    // The executor's first look at the Watch after the identity proof.
    let proven = false;
    const get = watchStore.get.bind(watchStore);
    const spy = vi.spyOn(watchStore, "get").mockImplementation((key) => {
      if (proven) {
        proven = false;
        change();
      }
      return get(key);
    });
    calls = [];
    const fetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
      const response = await fetch(...args);
      proven = true;
      return response;
    });
    const result = await approve(card);
    spy.mockRestore();
    expect(calls).toEqual(["/user"]);
    expect(result.card.status).toBe("failed");
    expect(only().state).toBe("paused");
    // The same resume executes once the connection is back.
    updateGithubSettings({ enabled: true, token: TOKEN });
    const again = await propose({ operation: "resume", id, version });
    expect((await approve(again)).card.status).toBe("executed");
    expect(only().state).toBe("active");
  },
);

it.each([null, "open", {}, { prState: "merged" }])(
  "a head change Watch whose cursor was restored as %j still pauses, and resumes only after proving its own account",
  async (cursor) => {
    expect(await create({ event: "headChanged" })).toBeUndefined();
    const saved = only();
    expect(
      watchStore.save(saved, {
        ...saved,
        progress: { ...saved.progress, cursor: cursor as never },
      }),
    ).toBe(true);
    await changeWatch(
      { kind: "setPaused", id: saved.id, paused: true },
      () => false,
    );
    expect(only().state).toBe("paused");
    const { version } = only();
    user = { id: 43, login: "Octo" };
    calls = [];
    const refused = await propose({
      operation: "resume",
      id: saved.id,
      version,
    });
    expect((await approve(refused)).card.status).toBe("failed");
    expect(calls).toEqual(["/user"]);
    expect(only().state).toBe("paused");
    user = { id: 42, login: "Octo" };
    const again = await propose({ operation: "resume", id: saved.id, version });
    expect((await approve(again)).card.status).toBe("executed");
    expect(only().state).toBe("active");
    expect(only().progress.cursor).toEqual(cursor);
  },
);

it("watch_read lists the locator and event, never the account or node ID", async () => {
  expect(await create({ event: "closed" })).toBeUndefined();
  const [read] = watchTools;
  const listed = await read!.execute({}, ctx());
  const text = JSON.stringify(listed.details);
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: {
          kind: "githubPullRequestState",
          repo: "acme/web",
          number: 7,
          event: "closed",
        },
      },
    ],
  });
  const detail = await read!.execute({ id: only().id }, ctx());
  for (const out of [text, JSON.stringify(detail.details)])
    expect(out).not.toMatch(/PR_kwDO|octo|local-pat|accountId/i);
});

/* ------------------------ head change and conflict ------------------------ */

it.each([
  ["headChanged", true, { prState: "open", headSha: A }],
  ["conflict", true, { prState: "open", conflict: { state: "clear" } }],
  ["conflict", false, { prState: "open", conflict: { state: "conflicting" } }],
] as const)(
  "a %s Watch on an open pull request (mergeable %s) starts from its baseline with nothing owed; the next check waits an interval",
  async (event, mergeable, cursor) => {
    // A session ID that happens to contain the head's hex is not a leak.
    caller = session("a1a1a1a1");
    pr.mergeable = mergeable;
    const before = Date.now();
    expect(await create({ event, frequency: "continuous" })).toBeUndefined();
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
    const row = only();
    expect(row.progress.cursor).toEqual(cursor);
    expect(row.progress.lastMatch).toBeUndefined();
    expect(row.progress.delivery).toBeUndefined();
    expect(watchStore.detail(row.id)!.history).toEqual([]);
    expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
      before + GITHUB_WATCH_INTERVAL_MS,
    );
    expect(JSON.stringify(row)).not.toContain(SENTINEL);
    expectNoPrivateValues(watchStore.summary(row.id), PRIVATE);
  },
);

it.each([
  ["headChanged", { state: "closed" }, "is closed"],
  ["conflict", { state: "closed" }, "is closed"],
  ["headChanged", { state: "merged" }, "already merged"],
  ["conflict", { state: "merged" }, "already merged"],
  ["headChanged", { head: null }, "incomplete or inconsistent"],
  ["conflict", { head: null }, "incomplete or inconsistent"],
  ["conflict", { mergeable: "absent" }, "didn't show whether"],
  ["conflict", { mergeable: null }, "still checking"],
] as const)(
  "refuses a %s Watch when the pull request has %o, with nothing written",
  async (event, change, message) => {
    Object.assign(pr, change);
    const error = await create({ event });
    expect(error).toMatchObject({ message: expect.stringContaining(message) });
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("a conflict Watch still being computed can simply be asked for again", async () => {
  pr.mergeable = null;
  expect(await create({ event: "conflict" }, "first")).toBeDefined();
  expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  pr.mergeable = false;
  expect(await create({ event: "conflict" }, "second")).toBeUndefined();
  expect(only().progress.cursor.conflict).toEqual({ state: "conflicting" });
});

it("refuses includeCurrent for a head change or conflict in the client message, the server and the tool, before any request", async () => {
  const msg = { type: "changeWatch", requestId: "r" };
  for (const event of ["headChanged", "conflict"] as const) {
    const base = { ...fields, sessionId: caller, event };
    expect(
      validateClientMessage({
        ...msg,
        command: { ...base, start: "includeCurrent" },
      }),
    ).toMatchObject({ ok: false });
    expect(validateClientMessage({ ...msg, command: base })).toMatchObject({
      ok: true,
    });
    for (const bad of [
      { ...base, start: "includeCurrent" },
      { ...base, headSha: A },
      { ...base, baseRef: "main" },
    ])
      expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
        ok: false,
      });
    await expect(
      saveWatchCreate({ ...base, start: "includeCurrent" as const }, () => {}),
    ).rejects.toThrow("Start from now");
    for (const request of [
      { ...TOOL_CREATE, event },
      { ...TOOL_CREATE, event, start: "now", headSha: A },
    ])
      await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  }
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it("the published watch_manage schema allows includeCurrent only for merged and closed, as the runtime does", async () => {
  const { start: _start, ...omitted } = TOOL_CREATE;
  for (const event of [
    "merged",
    "closed",
    "reopened",
    "headChanged",
    "conflict",
  ] as const) {
    const current = event === "merged" || event === "closed";
    for (const [request, valid] of [
      [{ ...omitted, event }, true],
      [{ ...omitted, event, start: "now" }, true],
      [{ ...omitted, event, start: "includeCurrent" }, current],
    ] as const) {
      expect([request, Value.Check(manage!.parameters, { request })]).toEqual([
        request,
        valid,
      ]);
      if (!valid)
        await expect(manage!.execute({ request }, ctx())).rejects.toThrow(
          `start includeCurrent can't be used with ${event}`,
        );
    }
  }
  expect(calls).toEqual([]);
});

it.each(["headChanged", "conflict"] as const)(
  "an agent's %s Watch with start omitted or now pins the pull request, never the proposal's evidence, and starts from execution",
  async (event) => {
    const { start: _start, ...omitted } = TOOL_CREATE;
    for (const request of [
      { ...omitted, event },
      { ...omitted, event, start: "now" },
    ]) {
      getDb().exec("DELETE FROM session_watches;");
      pr.head = A;
      pr.mergeable = true;
      const card = await propose(request);
      expect(card.body).toMatchObject({
        settings: { source: { event, start: { kind: "now" } } },
      });
      const stored = JSON.stringify(approvalStore.get(card.id));
      expect(stored).not.toContain(A);
      expect(stored).not.toMatch(/mergeable|conflicting|"clear"/);
      // Between proposal and approval: a push, and a conflict appears.
      pr.head = B;
      pr.mergeable = false;
      calls = [];
      expect((await approve(card)).card.status).toBe("executed");
      expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
      const row = only();
      expect(row.progress.cursor).toEqual(
        event === "headChanged"
          ? { prState: "open", headSha: B }
          : { prState: "open", conflict: { state: "conflicting" } },
      );
      expect(row.progress.lastMatch).toBeUndefined();
      expect(row.progress.delivery).toBeUndefined();
    }
  },
);

it.each([
  ["closed at execution", () => void (pr.state = "closed")],
  ["still computing at execution", () => void (pr.mergeable = null)],
  ["without conflict evidence", () => void (pr.mergeable = "absent")],
])(
  "an approved conflict Watch %s fails with nothing written",
  async (_name, change) => {
    const card = await propose({
      ...TOOL_CREATE,
      event: "conflict",
      start: "now",
    });
    change();
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(SENTINEL);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each([
  [
    "a malformed pull request pin",
    (b: Record<string, unknown>) => void (b.pullRequestNodeId = "PR kw/../x"),
  ],
  [
    "a numeric pull request pin",
    (b: Record<string, unknown>) => void (b.pullRequestNodeId = 7),
  ],
  [
    "an account without a login",
    (b: Record<string, unknown>) =>
      void delete (b.authority as Record<string, unknown>).login,
  ],
  [
    "a string account ID",
    (b: Record<string, unknown>) =>
      void ((b.authority as Record<string, unknown>).accountId = "42"),
  ],
  [
    "an unknown route",
    (b: Record<string, unknown>) =>
      void ((b.authority as Record<string, unknown>).route = "other"),
  ],
  [
    "an extra authority field",
    (b: Record<string, unknown>) =>
      void ((b.authority as Record<string, unknown>).token = TOKEN),
  ],
])(
  "refuses a restored head change create with %s before any request",
  async (_name, damage) => {
    const card = await propose({
      ...TOOL_CREATE,
      event: "headChanged",
      start: "now",
    });
    restore(card, damage);
    calls = [];
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("watch_read lists a head change Watch's event and its history's commits, never a branch key or pin", async () => {
  caller = session("a1a1a1a1");
  expect(await create({ event: "headChanged" })).toBeUndefined();
  const [read] = watchTools;
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [{ source: { event: "headChanged", number: 7 } }],
  });
  const detail = await read!.execute({ id: only().id }, ctx());
  expectNoPrivateValues([listed.details, detail.details], PRIVATE);
  // The structural check still catches each private key and whole value.
  for (const leak of [
    { headSha: "x" },
    { baseKey: "x" },
    { pullRequestNodeId: "x" },
    { note: `at ${A}` },
    { node: NODE },
    { login: "x" },
    { name: "octo" },
    { id: 42 },
  ])
    expect(() =>
      expectNoPrivateValues([listed.details, leak], PRIVATE),
    ).toThrow();
});

it.each([
  ["headChanged", { previousHeadSha: A, headSha: B }],
  ["conflict", { headSha: A }],
] as const)(
  "watch_read shows a stored %s match's own fields only, whatever restored data added",
  async (event, commits) => {
    expect(await create({ event })).toBeUndefined();
    const valid = {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event,
      current: false,
      ...commits,
    } as const;
    const saved = only();
    expect(
      watchStore.save(saved, {
        ...saved,
        progress: {
          ...saved.progress,
          lastMatch: {
            id: "restored-batch",
            count: 1,
            matchedAtMs: Date.now(),
            pullRequest: {
              ...valid,
              baseKey: "f".repeat(64),
              baseRef: SENTINEL,
              login: "octo",
            } as never,
          },
          delivery: { state: "pending", atMs: Date.now() },
        },
      }),
    ).toBe(true);
    const [read] = watchTools;
    const listed = await read!.execute({}, ctx());
    const detail = await read!.execute({ id: saved.id }, ctx());
    expect(detail.details).toMatchObject({
      history: [{ id: "restored-batch", pullRequest: valid }],
    });
    expect(
      (detail.details as { history: { pullRequest: unknown }[] }).history[0]!
        .pullRequest,
    ).toEqual(valid);
    expectNoPrivateValues([listed.details, detail.details], {
      keys: ["baseKey", "baseRef", "login"],
      texts: [SENTINEL],
      values: ["octo"],
    });
  },
);

it.each(
  (["headChanged", "conflict"] as const).flatMap((event) =>
    (
      [
        ["an array event", { event: [event] }],
        ["a lifecycle event", { event: "merged" }],
        ["a head object", { headSha: { baseRef: SENTINEL } }],
        ["a base key as head", { headSha: "f".repeat(64) }],
        ["another repository", { repo: `acme/${SENTINEL}` }],
      ] as const
    ).map(([name, damage]) => [event, name, damage] as const),
  ),
)(
  "watch_read leaves out a stored %s match restored with %s, keeping the Watch and its pending state",
  async (event, _, damage) => {
    expect(await create({ event })).toBeUndefined();
    const saved = only();
    expect(
      watchStore.save(saved, {
        ...saved,
        progress: {
          ...saved.progress,
          lastMatch: {
            id: "restored-batch",
            count: 1,
            matchedAtMs: Date.now(),
            pullRequest: {
              kind: "githubPullRequestState",
              repo: "acme/web",
              number: 7,
              event,
              current: false,
              headSha: B,
              ...(event === "headChanged" ? { previousHeadSha: A } : {}),
              baseKey: "f".repeat(64),
              baseRef: SENTINEL,
              login: "octo",
              ...damage,
            } as never,
          },
          delivery: { state: "pending", atMs: Date.now() },
        },
      }),
    ).toBe(true);
    const [read] = watchTools;
    const listed = await read!.execute({}, ctx());
    const detail = await read!.execute({ id: saved.id }, ctx());
    expect(listed.details).toMatchObject({
      watches: [{ id: saved.id, delivery: "pending" }],
    });
    expect(detail.details).toMatchObject({ id: saved.id, history: [] });
    expectNoPrivateValues([listed.details, detail.details], {
      keys: ["baseKey", "baseRef", "login"],
      texts: [SENTINEL, "f".repeat(64)],
      values: ["octo"],
    });
    expect(only().progress.lastMatch?.id).toBe("restored-batch");
  },
);

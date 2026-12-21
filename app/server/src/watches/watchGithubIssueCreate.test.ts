/**
 * Creating a GitHub issue close/reopen Watch (`docs/watches.md`): exact
 * scalars refused rather than corrected before any request, by hand on the
 * open session's own connection, and by an agent through a card that pins
 * the account and the issue's node but never the state the preview saw:
 * execution reads the issue again and keeps that read as the baseline. Only
 * Closed with `includeCurrent` on an issue execution sees closed owes a
 * match at once. A stubbed GitHub REST and GraphQL API on the local PAT
 * route, and a fake gateway edge for its queue and busy retries; no live
 * GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubIssueCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubIssueWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubIssueWatch, watchStore } from "../db/watchStore.ts";
import { GITHUB_ISSUE_STATE } from "../githubIssueEvidence.ts";
import { githubRequest } from "../githubClient.ts";
import {
  githubConfigForRepo,
  updateGithubSettings,
} from "../githubSettings.ts";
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
import {
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubResult,
} from "../remoteGithub.ts";
import { deferred } from "../test/fakeLoginHoldLink.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import {
  changeWatch,
  previewWatchCreate,
  saveWatchCreate,
} from "./watchCommands.ts";
import {
  GITHUB_WATCH_INTERVAL_MS,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";
import { makeWatchPoller } from "./watchPolling.ts";

const TOKEN = "fake-github-issue-create-0001";
const NODE = "I_kwDOIssueCreate26242";
const SENTINEL = "SENTINEL-ISSUE-CREATE-TEXT";
const ISSUE = "/graphql:issue";
const EXECUTION = ["/user", ISSUE];
const [read, manage] = watchTools;
/** What no summary, list, card, read or error may show of an issue Watch. */
const PRIVATE = {
  keys: ["authority", "accountId", "login", "route", "issueNodeId", "cursor"],
  texts: [NODE, TOKEN, SENTINEL, "local-pat", "I_kwDO"],
  values: ["Octo", "octo"],
  numbers: [42],
};

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
/** What the number names: an issue, or a pull request of the repository. */
let issue: {
  typename: "Issue" | "PullRequest";
  nodeId: string;
  state: "OPEN" | "CLOSED";
};
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;

const fields = {
  kind: "create",
  source: "githubIssueState",
  name: "  Issue   watch ",
  repo: "acme/web",
  number: 26_242,
  event: "closed",
  start: "now",
  prompt: "Tell me what the close means.",
  frequency: "continuous",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubIssueState",
  name: "Parser issue",
  repo: "acme/web",
  number: 26_242,
  event: "closed",
  prompt: "Tell me what the close means.",
  frequency: "once",
} as const;

function issueAnswer(variables: Record<string, unknown>): Response {
  return Response.json({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        issueOrPullRequest:
          issue.typename === "PullRequest"
            ? { __typename: "PullRequest" }
            : {
                __typename: "Issue",
                id: issue.nodeId,
                number: variables.number,
                state: issue.state,
                title: SENTINEL,
                repository: { nameWithOwner: "acme/web" },
              },
      },
    },
  });
}

function session() {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub issue session",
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
  issue = { typename: "Issue", nodeId: NODE, state: "OPEN" };
  onPath = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      let path = url.pathname;
      let body: { query?: string; variables?: Record<string, unknown> } = {};
      if (path === "/graphql") {
        body = JSON.parse(String(init?.body)) as typeof body;
        path = body.query === GITHUB_ISSUE_STATE ? ISSUE : "/graphql:other";
      }
      calls.push(path);
      const custom = await onPath?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === ISSUE) return issueAnswer(body.variables ?? {});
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
  resetGateway();
  hub.unregister(connection);
  connection.dispose();
  setApprovalBroadcastForTests(null);
  for (const id of sessions.splice(0)) sessionStore.remove(id);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function create(
  command: Record<string, unknown> = {},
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
  toolCallId: "github-issue-watch-call",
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
  if (!isGithubIssueWatch(row)) throw new Error("Expected an issue Watch");
  return row;
}

/** A baseline that owes nothing: the state read, when, and no match. */
function expectQuiet(progress: unknown, state: "open" | "closed") {
  expect(progress).toEqual({
    cursor: { issueState: state },
    lastCheckedAtMs: expect.any(Number),
  });
}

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

it("creates for an open issue with its state as the baseline, owing nothing; the next check waits an interval", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.definition).toEqual({
    name: "Issue watch",
    source: {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      start: { kind: "now" },
    },
    reaction: {
      kind: "promptSession",
      prompt: "Tell me what the close means.",
    },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    issueNodeId: NODE,
  });
  expectQuiet(row.progress, "open");
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(watchStore.summary(row.id)!.source).toEqual({
    kind: "githubIssueState",
    repo: "acme/web",
    number: 26_242,
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubIssueState",
    repo: "acme/web",
    number: 26_242,
    event: "closed",
    start: { kind: "now" },
  });
  expectNoPrivateValues(
    [
      watchStore.summary(row.id),
      watchStore.list(),
      watchStore.detail(row.id),
      sent,
    ],
    PRIVATE,
  );
});

it("Closed from now on an issue already closed keeps closed as its baseline and owes nothing", async () => {
  issue.state = "CLOSED";
  expect(await create({ event: "closed", start: "now" })).toBeUndefined();
  const row = only();
  expectQuiet(row.progress, "closed");
  expect(watchStore.detail(row.id)!.history).toEqual([]);
});

it("Closed with includeCurrent on an issue already closed owes one current match, written with its baseline and history at once", async () => {
  issue.state = "CLOSED";
  const before = Date.now();
  expect(await create({ start: "includeCurrent" })).toBeUndefined();
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.progress).toMatchObject({
    cursor: { issueState: "closed" },
    lastMatch: {
      count: 1,
      issue: {
        kind: "githubIssueState",
        repo: "acme/web",
        number: 26_242,
        event: "closed",
        current: true,
      },
    },
    delivery: { state: "pending" },
  });
  expect(row.progress.lastMatch!.matchedAtMs).toBeGreaterThanOrEqual(before);
  const history = watchStore.detail(row.id)!.history;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    id: row.progress.lastMatch!.id,
    count: 1,
    issue: { event: "closed", current: true },
  });
  expectNoPrivateValues([watchStore.detail(row.id), sent], PRIVATE);
});

it("Closed with includeCurrent on an open issue owes nothing", async () => {
  expect(await create({ start: "includeCurrent" })).toBeUndefined();
  expectQuiet(only().progress, "open");
});

it.each(["OPEN", "CLOSED"] as const)(
  "Reopened from now on a %s issue keeps that baseline and owes nothing",
  async (state) => {
    issue.state = state;
    expect(await create({ event: "reopened" })).toBeUndefined();
    expectQuiet(only().progress, state === "OPEN" ? "open" : "closed");
  },
);

it("refuses a number naming a pull request after the one issue read, writing nothing and reading no pull request", async () => {
  issue.typename = "PullRequest";
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("is a pull request, not an issue"),
  });
  expect(calls).toEqual(EXECUTION);
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses an issue GitHub doesn't show, with the fixed text", async () => {
  onPath = (path) =>
    path === ISSUE
      ? Response.json({
          data: {
            repository: { nameWithOwner: "acme/web", issueOrPullRequest: null },
          },
        })
      : undefined;
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("didn't show this issue's state"),
  });
  expect(watchStore.forSession(caller)).toEqual([]);
});

const UNSAFE: Array<Record<string, unknown>> = [
  { number: 0 },
  { number: -1 },
  { number: 1.5 },
  { number: 2_147_483_648 },
  { number: "26242" },
  { repo: "acme/web/issues" },
  { repo: "https://github.com/acme/web" },
  { event: "merged" },
  { event: "headChanged" },
  { event: "Closed" },
  { start: "afterRoot" },
  { start: "includeCurrent", event: "reopened" },
];

it("a direct create takes exactly its own keys and scalars, refusing a missing, foreign, private or unsafe field before any request", async () => {
  const base = { ...fields, sessionId: caller };
  const { start: _start, ...noStart } = base;
  const { event: _event, ...noEvent } = base;
  const bad: Array<Record<string, unknown>> = [
    noStart,
    noEvent,
    ...UNSAFE.map((change) => ({ ...base, ...change })),
    { ...base, link: "https://github.com/acme/web/issues/26242" },
    { ...base, sha: "a1".repeat(20) },
    { ...base, rootCommentId: 51 },
    { ...base, authors: "all" },
    { ...base, issueKey: "PROJ-1" },
    { ...base, issueNodeId: NODE },
    { ...base, cursor: { issueState: "open" } },
    { ...base, authority: { route: "local-pat", accountId: 42, login: "o" } },
    { ...base, frequency: "daily" },
    { ...base, expiresAtMs: "soon" },
  ];
  const msg = { type: "changeWatch", requestId: "r" };
  for (const command of bad) {
    expect([command, validateClientMessage({ ...msg, command })]).toEqual([
      command,
      expect.objectContaining({ ok: false }),
    ]);
    for (const run of [
      () =>
        saveWatchCreate(command as unknown as GithubIssueWatchCreate, () => {}),
      () => previewWatchCreate(command as unknown as GithubIssueWatchCreate),
    ])
      await expect(
        run().then(
          () => "accepted",
          () => "refused",
        ),
      ).resolves.toBe("refused");
    expect([command, calls]).toEqual([command, []]);
  }
  for (const command of [
    base,
    { ...base, event: "reopened" },
    { ...base, start: "includeCurrent" },
    { ...base, number: 1 },
    { ...base, number: 2_147_483_647 },
  ])
    expect([command, validateClientMessage({ ...msg, command })]).toEqual([
      command,
      expect.objectContaining({ ok: true }),
    ]);
  expect(watchStore.list()).toEqual([]);
});

it("refuses Reopened with includeCurrent with its reason before any request", async () => {
  await expect(
    saveWatchCreate(
      {
        ...fields,
        sessionId: caller,
        event: "reopened" as const,
        start: "includeCurrent" as const,
      },
      () => {},
    ),
  ).rejects.toThrow(
    "A reopen only counts once the Watch has seen the issue closed",
  );
  expect(calls).toEqual([]);
});

it("the published watch_manage schema refuses what the runtime refuses; an omitted start is now", async () => {
  const valid = [
    TOOL_CREATE,
    { ...TOOL_CREATE, event: "reopened" },
    { ...TOOL_CREATE, start: "now" },
    { ...TOOL_CREATE, start: "includeCurrent" },
    { ...TOOL_CREATE, number: 2_147_483_647 },
  ];
  const invalid = [
    ...UNSAFE.map((change) => ({ ...TOOL_CREATE, ...change })),
    { ...TOOL_CREATE, event: "reopened", start: "includeCurrent" },
    (({ event: _e, ...rest }) => rest)(TOOL_CREATE),
    { ...TOOL_CREATE, issueNodeId: NODE },
    { ...TOOL_CREATE, authors: "all" },
    { ...TOOL_CREATE, link: "https://github.com/acme/web/issues/26242" },
  ];
  for (const request of valid)
    expect([request, Value.Check(manage!.parameters, { request })]).toEqual([
      request,
      true,
    ]);
  for (const request of invalid) {
    expect([request, Value.Check(manage!.parameters, { request })]).toEqual([
      request,
      false,
    ]);
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  }
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
  const card = await propose();
  expect(card.body).toMatchObject({
    settings: { source: { start: { kind: "now" } } },
  });
});

it("a proposal reads the account and the issue, binds only its node and never its state, and the card shows only public scalars", async () => {
  issue.state = "CLOSED";
  const card = await propose({ ...TOOL_CREATE, start: "includeCurrent" });
  expect(calls).toEqual(EXECUTION);
  expect(card.body).toMatchObject({
    operation: "create",
    settings: {
      source: {
        kind: "githubIssueState",
        repo: "acme/web",
        number: 26_242,
        event: "closed",
        start: { kind: "includeCurrent" },
      },
      frequency: "once",
    },
  });
  expectNoPrivateValues(card.body, PRIVATE);
  const binding = approvalStore.get(card.id)!.context.createBinding;
  expect(binding).toEqual({
    source: {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      start: { kind: "includeCurrent" },
    },
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    issueNodeId: NODE,
  });
  expect(watchStore.list()).toEqual([]);
});

it("a proposal seeing the issue closed, executed after it reopened, owes nothing: execution's read is the baseline", async () => {
  issue.state = "CLOSED";
  const card = await propose({ ...TOOL_CREATE, start: "includeCurrent" });
  issue.state = "OPEN";
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expectQuiet(row.progress, "open");
  expect(watchStore.detail(row.id)!.history).toEqual([]);
});

it("a proposal seeing the issue open, executed after it closed, owes one current match only when opted in", async () => {
  const optedIn = await propose({ ...TOOL_CREATE, start: "includeCurrent" });
  issue.state = "CLOSED";
  expect((await approve(optedIn)).card.status).toBe("executed");
  expect(only().progress).toMatchObject({
    cursor: { issueState: "closed" },
    lastMatch: { count: 1, issue: { current: true } },
    delivery: { state: "pending" },
  });
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  issue.state = "OPEN";
  const plain = await propose();
  issue.state = "CLOSED";
  expect((await approve(plain)).card.status).toBe("executed");
  expectQuiet(only().progress, "closed");
});

it("a session grant executes the create with the same reads and baseline", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  expect(only().definition.issueNodeId).toBe(NODE);
});

it.each([
  ["the account read", 1],
  ["the issue read", 2],
] as const)(
  "a granted create whose grant is revoked during %s sends nothing after it and writes nothing",
  async (_name, cut) => {
    grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    calls = [];
    onPath = () => {
      if (calls.length === cut) revokeApprovalGrant(caller, "watch:create");
    };
    await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("revoked"),
    });
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
  },
);

it.each([
  ["the account read", 1],
  ["the issue read", 2],
] as const)(
  "a manual create whose view moves away during %s sends nothing after it and writes nothing",
  async (_name, cut) => {
    const other = session();
    onPath = () => {
      if (calls.length === cut)
        vi.mocked(connection.viewingSessionId).mockReturnValue(other);
    };
    expect(await create()).toBeDefined();
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
  },
);

it("a create whose expiry passes during the issue read writes nothing", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const real = Date.now.bind(Date);
  onPath = (path) => {
    if (path === ISSUE)
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  expect(await create({ expiresAtMs })).toMatchObject({
    message: expect.stringContaining("expiry has passed"),
  });
  expect(calls).toEqual(EXECUTION);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each([
  [
    "the proposing session is archived",
    () => sessionStore.setArchived(caller, true),
    "can't use Watch tools",
  ],
  [
    "the target session is renamed",
    () =>
      sessionStore.upsert({
        id: caller,
        harness: "pi",
        agentType: "developer",
        title: "Renamed session",
        messageCount: 1,
      }),
    "target session changed",
  ],
] as const)(
  "a proposal where %s during the issue read, its final await, makes no card",
  async (_loss, lose, text) => {
    onPath = (path) => {
      if (path === ISSUE) lose();
    };
    await expect(
      manage!.execute({ request: TOOL_CREATE }, ctx()),
    ).rejects.toThrow(text);
    expect(calls).toEqual(EXECUTION);
    expect(approvalsForSession(caller)).toEqual([]);
  },
);

it("a proposal cancelled during the account read sends nothing after it and makes no card", async () => {
  const controller = new AbortController();
  onPath = () => {
    if (calls.length === 1) controller.abort();
  };
  await expect(
    manage!.execute(
      { request: TOOL_CREATE },
      { ...ctx(), signal: controller.signal },
    ),
  ).rejects.toThrow();
  expect(calls).toEqual(["/user"]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced issue node", () => void (issue.nodeId = "I_kwDOReplaced1")],
  [
    "a number now naming a pull request",
    () => void (issue.typename = "PullRequest"),
  ],
  ["a disabled integration", () => updateGithubSettings({ enabled: false })],
])(
  "refuses execution after %s, with no Watch written",
  async (_name, change) => {
    const card = await propose();
    change();
    calls = [];
    const result = await approve(card);
    updateGithubSettings({ enabled: true });
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(SENTINEL);
    expect(approvalForId(card.id)?.error).not.toContain("I_kwDO");
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each([
  [
    "its issue pin missing",
    (b: Record<string, unknown>) => delete b.issueNodeId,
  ],
  [
    "an issue pin that isn't a node ID",
    (b: Record<string, unknown>) => void (b.issueNodeId = "not a node"),
  ],
  [
    "an issue pin of another type",
    (b: Record<string, unknown>) => void (b.issueNodeId = 7),
  ],
  ["its account missing", (b: Record<string, unknown>) => delete b.authority],
  [
    "another event",
    (b: Record<string, unknown>) =>
      void ((b.source as Record<string, unknown>).event = "reopened"),
  ],
  [
    "an opted-in start",
    (b: Record<string, unknown>) =>
      void ((b.source as Record<string, unknown>).start = {
        kind: "includeCurrent",
      }),
  ],
  [
    "joined by a preview state",
    (b: Record<string, unknown>) =>
      void (b.observed = { issueState: "closed" }),
  ],
])(
  "refuses a restored create binding with %s before any read",
  async (_name, damage) => {
    const card = await propose();
    restore(card, damage);
    calls = [];
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("watch_read lists the issue and event, never the account, node or cursor; the detail shows the source as created", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        id,
        source: {
          kind: "githubIssueState",
          repo: "acme/web",
          number: 26_242,
          event: "closed",
        },
        frequency: "continuous",
      },
    ],
  });
  const detail = await read!.execute({ id }, ctx());
  expect(detail.details).toMatchObject({
    source: {
      kind: "githubIssueState",
      repo: "acme/web",
      number: 26_242,
      event: "closed",
      start: { kind: "now" },
    },
  });
  expectNoPrivateValues([listed, detail], PRIVATE);
});

/** Rewrite a saved Watch's definition directly, as a restore would. */
function damageDefinition(
  id: string,
  damage: (definition: Record<string, unknown>) => void,
) {
  const definition = structuredClone(
    watchStore.get(id)!.definition,
  ) as unknown as Record<string, unknown>;
  damage(definition);
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(JSON.stringify(definition), id);
}

async function paused() {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  return id;
}

it("an agent resume proves the Watch's own account again and never reads the issue, keeping its baseline", async () => {
  const id = await paused();
  issue.state = "CLOSED";
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  expectNoPrivateValues(card.body, PRIVATE);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(["/user"]);
  expect(only()).toMatchObject({
    state: "active",
    progress: { cursor: { issueState: "open" } },
  });
});

const DAMAGE = [
  [
    "its issue pin missing",
    (d: Record<string, unknown>) => delete d.issueNodeId,
  ],
  [
    "a GraphQL-unsafe issue number",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).number = 2_147_483_648),
  ],
  [
    "Reopened with includeCurrent",
    (d: Record<string, unknown>) => {
      const source = d.source as Record<string, unknown>;
      source.event = "reopened";
      source.start = { kind: "includeCurrent" };
    },
  ],
] as const;

it.each(DAMAGE)(
  "an agent resume or edit of an issue Watch restored with %s is refused at proposal: no card and no read",
  async (_name, damage) => {
    const id = await paused();
    damageDefinition(id, damage);
    closeDb();
    const { version } = watchStore.get(id)!;
    calls = [];
    await expect(
      manage!.execute({ request: { operation: "resume", id, version } }, ctx()),
    ).rejects.toThrow("saved progress can't be read");
    await expect(
      manage!.execute(
        { request: { operation: "update", id, version, edit: { name: "X" } } },
        ctx(),
      ),
    ).rejects.toThrow("saved progress can't be read");
    expect(approvalsForSession(caller)).toEqual([]);
    expect(calls).toEqual([]);
    expect(watchStore.get(id)!.state).toBe("paused");
  },
);

it("a valid resume proposal whose Watch is then damaged fails at execution before any read and stays paused", async () => {
  const id = await paused();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  damageDefinition(id, (d) => void delete d.issueNodeId);
  closeDb();
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  expect(approvalForId(card.id)?.error).toContain(
    "saved progress can't be read",
  );
  expect(calls).toEqual([]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("pause and removal of a damaged issue Watch are still proposed and run", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  damageDefinition(id, (d) => void delete d.issueNodeId);
  const pausedCard = await propose({
    operation: "pause",
    id,
    version: watchStore.get(id)!.version,
  });
  calls = [];
  expect((await approve(pausedCard)).card.status).toBe("executed");
  expect(watchStore.get(id)!.state).toBe("paused");
  const removed = await propose({
    operation: "delete",
    id,
    version: watchStore.get(id)!.version,
  });
  expect((await approve(removed)).card.status).toBe("executed");
  expect(watchStore.get(id)).toBeUndefined();
  expect(calls).toEqual([]);
});

it("an edit changes only the settings: the event, start, pin and baseline stay as created", async () => {
  expect(await create()).toBeUndefined();
  const { id, version } = only();
  calls = [];
  await changeWatch(
    {
      kind: "update",
      id,
      version,
      edit: { name: "Renamed", prompt: "Reply.", frequency: "once" },
    },
    () => false,
  );
  expect(calls).toEqual([]);
  expect(only()).toMatchObject({
    definition: {
      name: "Renamed",
      frequency: "once",
      source: { event: "closed", start: { kind: "now" } },
      issueNodeId: NODE,
    },
    progress: { cursor: { issueState: "open" } },
  });
});

/** The gateway App route; the edge answers as the stubbed GitHub above. */
let edgeHandle: RemoteGithubHandle | undefined;
/** Runs before the edge forwards a request; may answer it instead. */
let onEdge:
  | ((
      path: string,
    ) =>
      RemoteGithubResult | undefined | Promise<RemoteGithubResult | undefined>)
  | undefined;
const HOLD = "/repos/acme/hold";
/** One edge send GitHub's gateway finds busy, after `effect` runs. */
let busy: { path: string; effect: () => void; done: boolean } | undefined;

/** Leaves client mode; the one `afterEach` runs it first. */
function resetGateway() {
  edgeHandle?.uninstall();
  edgeHandle = undefined;
  onEdge = undefined;
  busy = undefined;
}

/** Client mode with an edge whose App covers `acme`, forwarding to `fetch`. */
async function gateway(limits: { busyRetryMs?: number[]; inFlight?: number }) {
  edgeHandle = installRemoteGithub(
    {
      async call(request) {
        if (request.path === "/user/installations")
          return {
            ok: true,
            answer: {
              status: 200,
              headers: {},
              body: JSON.stringify({
                installations: [
                  {
                    id: 1,
                    account: { login: "acme" },
                    repository_selection: "all",
                  },
                ],
              }),
              login: "octo",
            },
          };
        const custom = await onEdge?.(request.path);
        if (custom) return custom;
        const answer = await fetch(`https://api.github.com${request.path}`, {
          method: request.method,
          ...(request.body === undefined
            ? {}
            : { body: JSON.stringify(request.body) }),
        });
        if (busy && !busy.done && calls.at(-1) === busy.path) {
          busy.done = true;
          busy.effect();
          return { ok: false, code: "github_busy" };
        }
        return {
          ok: true,
          answer: {
            status: answer.status,
            headers: {},
            body: await answer.text(),
            login: "octo",
          },
        };
      },
    },
    { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9, ...limits } },
  );
  edgeHandle.connected(true);
  await vi.waitFor(() => {
    const config = githubConfigForRepo("acme", "web");
    expect(config).toHaveProperty("gateway");
    expect(config).not.toHaveProperty("credential");
  });
  calls = [];
}

it.each([
  ["account", "/user", ["/user"]],
  ["issue", ISSUE, EXECUTION],
] as const)(
  "on the gateway, a proposal whose caller is archived while its %s read is busy sends no retry and makes no card",
  async (_name, path, expected) => {
    await gateway({ busyRetryMs: [1] });
    busy = {
      path,
      effect: () => sessionStore.setArchived(caller, true),
      done: false,
    };
    await expect(
      manage!.execute({ request: TOOL_CREATE }, ctx()),
    ).rejects.toThrow("can't use Watch tools");
    expect(calls).toEqual(expected);
    expect(approvalsForSession(caller)).toEqual([]);
  },
);

it.each(["/user", ISSUE])(
  "control: on the gateway, a live proposal's busy %s read is retried once and it makes one card",
  async (path) => {
    await gateway({ busyRetryMs: [1] });
    busy = { path, effect: () => {}, done: false };
    await propose();
    expect(calls.filter((one) => one === path)).toHaveLength(2);
    expect(approvalsForSession(caller)).toHaveLength(1);
  },
);

it.each(["archived", "live"] as const)(
  "on the gateway, a granted create's account read waits in the queue and the target is %s when the slot frees",
  async (state) => {
    // Proposed on the gateway route, so the card binds that route.
    await gateway({ inFlight: 1 });
    grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    calls = [];
    const held = deferred<void>();
    const started = deferred<void>();
    onEdge = async (path): Promise<RemoteGithubResult | undefined> => {
      if (path !== HOLD) return;
      started.resolve();
      await held.promise;
      return {
        ok: true,
        answer: { status: 200, headers: {}, body: "{}", login: "octo" },
      };
    };
    const holding = githubRequest(
      githubConfigForRepo("acme", "web")!,
      "GET",
      HOLD,
    ).catch(() => undefined);
    await started.promise;
    const running = runAutoApprovals(caller, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Queued, not sent: the only slot is still taken.
    expect(calls).toEqual([]);
    if (state === "archived") sessionStore.setArchived(caller, true);
    held.resolve();
    await holding;
    await running;
    if (state === "archived") {
      expect(approvalForId(card.id)?.status).not.toBe("executed");
      expect(calls).toEqual([]);
      expect(watchStore.list()).toEqual([]);
    } else {
      expect(approvalForId(card.id)?.status).toBe("executed");
      expect(calls).toEqual(EXECUTION);
      expectQuiet(only().progress, "open");
    }
  },
);

/**
 * Each way an approved issue resume can lose its authority while its account
 * proof waits: the grant, the caller, the reviewed Watch (removed, edited,
 * damaged or expired) and the card's own executing status.
 */
const RESUME_LOSS = [
  [
    "its resume grant is revoked",
    () => revokeApprovalGrant(caller, "watch:resume"),
  ],
  ["its caller is archived", () => sessionStore.setArchived(caller, true)],
  ["the Watch is removed", (id: string) => void watchStore.remove(id, caller)],
  [
    "the Watch is edited",
    (id: string) => {
      const row = watchStore.get(id)!;
      watchStore.saveDefinition(row, { ...row.definition, name: "Edited" });
    },
  ],
  [
    "the Watch's issue pin is damaged",
    (id: string) => damageDefinition(id, (d) => void delete d.issueNodeId),
  ],
  [
    "the Watch's expiry passes",
    (id: string) =>
      damageDefinition(id, (d) => void (d.expiresAtMs = Date.now() - 1)),
  ],
  [
    "its card stops executing",
    (_id: string, card: ApprovalCard) => {
      const stored = approvalStore.get(card.id)!;
      approvalStore.update({
        ...stored,
        card: { ...stored.card, status: "failed" },
      });
    },
  ],
] as const;

/** A paused issue Watch on the gateway route with an auto-approved resume. */
async function gatewayResume(limits: {
  busyRetryMs?: number[];
  inFlight?: number;
}) {
  await gateway(limits);
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  grantApprovalForSession(caller, "watch:resume");
  const card = await propose({
    operation: "resume",
    id,
    version: watchStore.get(id)!.version,
  });
  calls = [];
  return { id, card };
}

/** Not resumed: still paused, or gone, and its card never executed. */
function notResumed(id: string, card: ApprovalCard) {
  expect(approvalForId(card.id)?.status).not.toBe("executed");
  const row = watchStore.get(id);
  if (row) expect(row.state).toBe("paused");
}

/** Holds the gateway's one slot until the returned release runs. */
async function holdSlot() {
  const held = deferred<void>();
  const started = deferred<void>();
  onEdge = async (path): Promise<RemoteGithubResult | undefined> => {
    if (path !== HOLD) return;
    started.resolve();
    await held.promise;
    return {
      ok: true,
      answer: { status: 200, headers: {}, body: "{}", login: "octo" },
    };
  };
  const holding = githubRequest(
    githubConfigForRepo("acme", "web")!,
    "GET",
    HOLD,
  ).catch(() => undefined);
  await started.promise;
  return async () => {
    held.resolve();
    await holding;
  };
}

it.each(RESUME_LOSS)(
  "on the gateway, an approved issue resume whose account proof is queued sends nothing once %s",
  async (_name, lose) => {
    const { id, card } = await gatewayResume({ inFlight: 1 });
    const release = await holdSlot();
    const running = runAutoApprovals(caller, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(calls).toEqual([]);
    lose(id, card);
    await release();
    await running;
    expect(calls).toEqual([]);
    notResumed(id, card);
  },
);

it.each(RESUME_LOSS)(
  "on the gateway, an approved issue resume whose account proof is busy sends no retry once %s",
  async (_name, lose) => {
    const { id, card } = await gatewayResume({ busyRetryMs: [1] });
    busy = { path: "/user", effect: () => lose(id, card), done: false };
    await runAutoApprovals(caller, false);
    expect(calls).toEqual(["/user"]);
    notResumed(id, card);
  },
);

it("an approved issue resume whose card stops executing while its account proof is in flight is not resumed", async () => {
  const id = await paused();
  const card = await propose({
    operation: "resume",
    id,
    version: watchStore.get(id)!.version,
  });
  calls = [];
  onPath = (path) => {
    if (path !== "/user") return;
    const stored = approvalStore.get(card.id)!;
    approvalStore.update({
      ...stored,
      card: { ...stored.card, status: "failed" },
    });
  };
  await approve(card);
  expect(calls).toEqual(["/user"]);
  expect(approvalForId(card.id)?.status).toBe("failed");
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("control: on the gateway, a live approved issue resume waits for the slot, proves the account once and resumes", async () => {
  const { id, card } = await gatewayResume({ inFlight: 1 });
  const release = await holdSlot();
  const running = runAutoApprovals(caller, false);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toEqual([]);
  await release();
  await running;
  expect(calls).toEqual(["/user"]);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(watchStore.get(id)).toMatchObject({
    state: "active",
    progress: { cursor: { issueState: "open" } },
  });
});

it("control: on the gateway, a live approved issue resume retries its busy account proof once and resumes", async () => {
  const { id, card } = await gatewayResume({ busyRetryMs: [1] });
  busy = { path: "/user", effect: () => {}, done: false };
  await runAutoApprovals(caller, false);
  expect(calls).toEqual(["/user", "/user"]);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(watchStore.get(id)!.state).toBe("active");
});

/** One poll at the created Watch's next check, its cooldown forgotten. */
async function pollAtNextCheck(id: string) {
  resetGithubWatchCooldown();
  const at = watchStore.get(id)!.nextCheckAtMs;
  await makeWatchPoller({ now: () => at }).tick(new AbortController().signal);
  return at;
}

it("on the gateway, a poll whose account proof is queued sends nothing once the Watch's session is removed", async () => {
  await gateway({ inFlight: 1 });
  expect(await create()).toBeUndefined();
  const stored = only();
  calls = [];
  const release = await holdSlot();
  const polling = pollAtNextCheck(stored.id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toEqual([]);
  sessionStore.remove(caller);
  await release();
  await polling;
  expect(calls).toEqual([]);
  expect(watchStore.get(stored.id)).toEqual(stored);
});

it.each([
  ["account proof", "/user", ["/user"]],
  ["issue read", ISSUE, ["/user", ISSUE]],
] as const)(
  "on the gateway, a poll whose %s is busy sends no retry once the Watch's session is removed, and writes nothing",
  async (_name, path, expected) => {
    await gateway({ busyRetryMs: [1] });
    expect(await create()).toBeUndefined();
    const stored = only();
    calls = [];
    busy = { path, effect: () => sessionStore.remove(caller), done: false };
    await pollAtNextCheck(stored.id);
    expect(calls).toEqual(expected);
    expect(watchStore.get(stored.id)).toEqual(stored);
  },
);

it.each([
  ["account proof", "/user", ["/user", "/user", ISSUE]],
  ["issue read", ISSUE, ["/user", ISSUE, ISSUE]],
] as const)(
  "control: on the gateway, a poll whose %s is busy is retried for an archived session's Watch, which is checked",
  async (_name, path, expected) => {
    await gateway({ busyRetryMs: [1] });
    expect(await create()).toBeUndefined();
    const { id } = only();
    calls = [];
    busy = {
      path,
      effect: () => sessionStore.setArchived(caller, true),
      done: false,
    };
    const at = await pollAtNextCheck(id);
    expect(calls).toEqual(expected);
    expect(only().progress.lastCheckedAtMs).toBe(at);
  },
);

it("watch_read lists and reads an issue Watch whose saved source is lost with the fixed read failure and no locator; pause and removal are still proposed and run", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  damageDefinition(id, (d) => void (d.source = null));
  const stored = getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        id,
        source: { kind: "githubIssueState", repo: "", number: 0 },
        checkFailed: true,
      },
    ],
  });
  const detail = await read!.execute({ id }, ctx());
  expect(detail.details).toMatchObject({
    source: { kind: "githubIssueState", repo: "", number: 0 },
    history: [],
  });
  expectNoPrivateValues([listed, detail], PRIVATE);
  calls = [];
  const pausedCard = await propose({
    operation: "pause",
    id,
    version: watchStore.get(id)!.version,
  });
  expectNoPrivateValues(pausedCard.body, PRIVATE);
  expect((await approve(pausedCard)).card.status).toBe("executed");
  expect(watchStore.get(id)!.state).toBe("paused");
  expect(
    getDb()
      .prepare(
        "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
      )
      .get(id),
  ).toEqual(stored);
  await expect(
    manage!.execute(
      {
        request: {
          operation: "resume",
          id,
          version: watchStore.get(id)!.version,
        },
      },
      ctx(),
    ),
  ).rejects.toThrow("saved progress can't be read");
  const removed = await propose({
    operation: "delete",
    id,
    version: watchStore.get(id)!.version,
  });
  expect((await approve(removed)).card.status).toBe("executed");
  expect(watchStore.get(id)).toBeUndefined();
  expect(calls).toEqual([]);
});

it("watch_read leaves out a stored history entry that isn't JSON and shows the Watch", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  getDb()
    .prepare(
      "INSERT INTO session_watch_history(watch_id, batch_id, matched_at_ms, entry_json) VALUES (?, ?, ?, '{')",
    )
    .run(id, randomUUID(), Date.now());
  const detail = await read!.execute({ id }, ctx());
  expect(detail.details).toMatchObject({
    source: { kind: "githubIssueState", repo: "acme/web", number: 26_242 },
    history: [],
  });
});

/** Overwrite one raw column of a saved Watch, as a damaged restore would. */
function rawRewrite(
  id: string,
  column: "definition_json" | "progress_json",
  text: string,
) {
  getDb()
    .prepare(`UPDATE session_watches SET ${column} = ? WHERE id = ?`)
    .run(text, id);
}

const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);

const UNREADABLE = [
  [
    "a null source",
    (id: string) => damageDefinition(id, (d) => void (d.source = null)),
  ],
  [
    "no source",
    (id: string) => damageDefinition(id, (d) => void delete d.source),
  ],
  [
    "a number as its source",
    (id: string) => damageDefinition(id, (d) => void (d.source = 7)),
  ],
  [
    "a source without a kind",
    (id: string) =>
      damageDefinition(id, (d) => void (d.source = { repo: "acme/web" })),
  ],
  [
    "a source kind that isn't text",
    (id: string) =>
      damageDefinition(
        id,
        (d) => void ((d.source as Record<string, unknown>).kind = {}),
      ),
  ],
  [
    "definition JSON that doesn't parse",
    (id: string) => rawRewrite(id, "definition_json", "{"),
  ],
  [
    "progress JSON that doesn't parse",
    (id: string) => rawRewrite(id, "progress_json", "{"),
  ],
  ...["githubIssueStat", "", "githubPullRequestState", "jiraComment"].map(
    (kind) =>
      [
        `the source kind ${JSON.stringify(kind)}`,
        (id: string) =>
          damageDefinition(
            id,
            (d) => void ((d.source as Record<string, unknown>).kind = kind),
          ),
      ] as const,
  ),
] as const;

it.each(["githubIssueStat", "githubCi", "slackThreadReply"])(
  "watch_read shows an issue Watch whose saved source kind is %s with the fixed read failure and no locator",
  async (kind) => {
    expect(await create()).toBeUndefined();
    const { id } = only();
    damageDefinition(
      id,
      (d) => void ((d.source as Record<string, unknown>).kind = kind),
    );
    const stored = rawOf(id);
    calls = [];
    const listed = await read!.execute({}, ctx());
    expect(listed.details).toMatchObject({
      watches: [
        {
          id,
          source: { kind: "githubIssueState", repo: "", number: 0 },
          checkFailed: true,
        },
      ],
    });
    const detail = await read!.execute({ id }, ctx());
    expect(detail.details).toMatchObject({
      source: { kind: "githubIssueState", repo: "", number: 0 },
      history: [],
    });
    expectNoPrivateValues([listed, detail], PRIVATE);
    expect(rawOf(id)).toEqual(stored);
    expect(calls).toEqual([]);
  },
);

it.each(UNREADABLE)(
  "an issue Watch with %s: a user pause, resume and removal still run, its stored columns kept until removed; an edit is refused",
  async (_name, damage) => {
    expect(await create()).toBeUndefined();
    const { id } = only();
    damage(id);
    const stored = rawOf(id);
    calls = [];
    await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
    expect(watchStore.get(id)!.state).toBe("paused");
    expect(rawOf(id)).toEqual(stored);
    await expect(
      changeWatch(
        {
          kind: "update",
          id,
          version: watchStore.get(id)!.version,
          edit: { name: "Renamed" },
        },
        () => false,
      ),
    ).rejects.toThrow(
      "This Watch's saved progress can't be read. Create a new Watch.",
    );
    expect(rawOf(id)).toEqual(stored);
    await changeWatch({ kind: "setPaused", id, paused: false }, () => false);
    expect(watchStore.get(id)!.state).toBe("active");
    expect(rawOf(id)).toEqual(stored);
    await changeWatch({ kind: "delete", id }, () => false);
    expect(watchStore.get(id)).toBeUndefined();
    expect(calls).toEqual([]);
  },
);

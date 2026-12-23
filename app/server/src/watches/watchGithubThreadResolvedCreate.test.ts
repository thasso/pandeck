/**
 * Creating a GitHub review discussion resolution Watch (`docs/watches.md`):
 * exact locators refused before any request, by hand on the open session's
 * own connection, and by an agent through a card that pins the account and
 * the pull request while execution finds the discussion and reads its state
 * as the baseline. A stubbed GitHub REST and GraphQL API on the local PAT
 * route; no live GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubThreadResolvedCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubReviewThreadResolvedWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubThreadResolutionWatch, watchStore } from "../db/watchStore.ts";
import { REVIEW_THREAD_OF } from "../githubGraphqlDocuments.ts";
import { REVIEW_THREAD_ORIGINALS } from "../githubThreadResolutionEvidence.ts";
import { updateGithubSettings } from "../githubSettings.ts";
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
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import {
  changeWatch,
  previewWatchCreate,
  saveWatchCreate,
} from "./watchCommands.ts";
import { GITHUB_WATCH_INTERVAL_MS } from "./watchGithubPolling.ts";

const TOKEN = "fake-github-resolution-create-0001";
const NODE = "PR_kwDOResolveCreate7";
const THREAD = "PRRT_kwDOResolveThread51";
const OTHER_THREAD = "PRRT_kwDOResolveThread52";
const SENTINEL = "SENTINEL-RESOLUTION-CREATE-TEXT";
const PULL = "/repos/acme/web/pulls/7";
const LOOKUP = "/graphql:lookup";
const STATE = "/graphql:state";
const EXECUTION = ["/user", PULL, LOOKUP, STATE, PULL];
const [read, manage] = watchTools;
/** What no summary, card or read may show of a resolution Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "pullRequestNodeId",
    "threadId",
    "cursor",
    "resolved",
  ],
  texts: [NODE, THREAD, "PRRT_", TOKEN, SENTINEL, "local-pat"],
  values: ["Octo", "octo"],
  numbers: [42],
};

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
let pr: { state: "open" | "closed" | "merged"; nodeId: string };
/** The pull request's review threads: each first comment's ID and thread. */
let threads: Array<{ first: number; id: string }>;
/** Each thread's resolution; `null` is a thread GitHub doesn't show. */
let resolution: Record<string, boolean | null>;
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;

const fields = {
  kind: "create",
  source: "githubReviewThreadResolved",
  name: "  Resolution   watch ",
  repo: "acme/web",
  number: 7,
  rootCommentId: 51,
  start: "now",
  prompt: "Continue once the reviewer is satisfied.",
  frequency: "once",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubReviewThreadResolved",
  name: "Parser comment resolved",
  repo: "acme/web",
  number: 7,
  rootCommentId: 51,
  prompt: "Continue once the reviewer is satisfied.",
  frequency: "continuous",
} as const;

function lookupAnswer(): Response {
  return Response.json({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        pullRequest: {
          id: pr.nodeId,
          number: 7,
          reviewThreads: {
            totalCount: threads.length,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: threads.map((thread) => ({
              id: thread.id,
              comments: {
                nodes: [
                  { fullDatabaseId: String(thread.first), replyTo: null },
                ],
              },
            })),
          },
        },
      },
    },
  });
}

function stateAnswer(id: string): Response {
  const state = resolution[id];
  return Response.json({
    data: {
      node:
        state === null || state === undefined
          ? null
          : {
              __typename: "PullRequestReviewThread",
              id,
              isResolved: state,
              pullRequest: {
                number: 7,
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
    title: "GitHub resolution session",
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
  pr = { state: "open", nodeId: NODE };
  threads = [
    { first: 51, id: THREAD },
    { first: 52, id: OTHER_THREAD },
  ];
  resolution = { [THREAD]: false, [OTHER_THREAD]: true };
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
        path = body.query === REVIEW_THREAD_ORIGINALS ? LOOKUP : STATE;
      }
      calls.push(path);
      const custom = await onPath?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === PULL)
        return Response.json({
          number: 7,
          node_id: pr.nodeId,
          state: pr.state === "open" ? "open" : "closed",
          merged: pr.state === "merged",
          merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
          title: SENTINEL,
          head: { sha: "a1".repeat(20), ref: SENTINEL },
          base: { ref: SENTINEL, repo: { full_name: "acme/web" } },
          mergeable: true,
        });
      if (path === LOOKUP) return lookupAnswer();
      if (path === STATE && body.query === REVIEW_THREAD_OF)
        return stateAnswer(String(body.variables?.id));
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function create(
  command: Partial<GithubReviewThreadResolvedWatchCreate> = {},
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
  toolCallId: "github-resolution-watch-call",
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
  if (!isGithubThreadResolutionWatch(row))
    throw new Error("Expected a resolution Watch");
  return row;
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

it("creates on the open session from the discussion's unresolved state, owing nothing; the next check waits an interval", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.definition).toEqual({
    name: "Resolution watch",
    source: {
      kind: "githubReviewThreadResolved",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
      start: { kind: "now" },
    },
    reaction: {
      kind: "promptSession",
      prompt: "Continue once the reviewer is satisfied.",
    },
    frequency: "once",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: NODE,
    threadId: THREAD,
  });
  expect(row.progress.cursor).toEqual({
    rootCommentId: 51,
    threadId: THREAD,
    resolved: false,
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(watchStore.summary(row.id)).toMatchObject({
    source: {
      kind: "githubReviewThreadResolved",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
    },
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubReviewThreadResolved",
    repo: "acme/web",
    number: 7,
    rootCommentId: 51,
    start: { kind: "now" },
  });
  expect(JSON.stringify(sent)).not.toMatch(
    /PR_kwDO|PRRT_|octo|local-pat|SENTINEL/i,
  );
  expectNoPrivateValues(
    [watchStore.summary(row.id), watchStore.detail(row.id), watchStore.list()],
    PRIVATE,
  );
  expectNoPrivateValues(sent, PRIVATE);
});

it("a discussion already resolved becomes the baseline and owes nothing", async () => {
  resolution[THREAD] = true;
  expect(await create()).toBeUndefined();
  const row = only();
  expect(row.progress.cursor).toEqual({
    rootCommentId: 51,
    threadId: THREAD,
    resolved: true,
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
});

it.each([
  ["a reply's ID", 90, "doesn't open a review discussion", [LOOKUP]],
  ["a comment the pull request doesn't show", 77, "doesn't open", [LOOKUP]],
])(
  "refuses %s after the discussion lookup, reading no state",
  async (_name, rootCommentId, text, graphql) => {
    const error = await create({ rootCommentId });
    expect(error).toMatchObject({ message: expect.stringContaining(text) });
    expect(calls).toEqual(["/user", PULL, ...graphql]);
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses a discussion GitHub doesn't show at the baseline read", async () => {
  resolution[THREAD] = null;
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("doesn't show this review discussion"),
  });
  expect(calls).toEqual(EXECUTION.slice(0, 4));
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses a lookup over 1,000 discussions with its own size text", async () => {
  threads = Array.from({ length: 1001 }, (_, index) => ({
    first: index + 1,
    id: `PRRT_${index + 1}`,
  }));
  const error = await create({ rootCommentId: 1 });
  expect(error).toMatchObject({
    message: expect.stringContaining("more review discussions"),
  });
  expect(calls).toEqual(["/user", PULL, LOOKUP]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each(["closed", "merged"] as const)(
  "refuses a %s pull request after its read, never reading discussions",
  async (state) => {
    pr.state = state;
    const error = await create();
    expect(error).toMatchObject({
      message: expect.stringContaining("isn't open"),
    });
    expect(calls).toEqual(["/user", PULL]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses a pull request closed or replaced during the discussion reads", async () => {
  onPath = (path) => {
    if (path === STATE) pr.state = "closed";
  };
  expect(await create({}, "closed")).toMatchObject({
    message: expect.stringContaining("isn't open"),
  });
  expect(calls).toEqual(EXECUTION);
  pr.state = "open";
  calls = [];
  onPath = (path) => {
    if (path === STATE) pr.nodeId = "PR_kwDOReplaced";
  };
  expect(await create({}, "replaced")).toBeDefined();
  expect(calls).toEqual(EXECUTION);
  expect(watchStore.forSession(caller)).toEqual([]);
});

const UNSAFE: Array<Record<string, unknown>> = [
  { rootCommentId: 0 },
  { rootCommentId: -51 },
  { rootCommentId: 51.5 },
  { rootCommentId: "51" },
  { rootCommentId: Number.MAX_SAFE_INTEGER + 1 },
  { number: 2_147_483_648 },
  { number: 999_999_999_999 },
  { number: 0 },
  { number: "7" },
  { start: "includeCurrent" },
  { start: "afterRoot" },
  { repo: "acme/web/pulls" },
  { repo: "https://github.com/acme/web" },
  { repo: " acme/web " },
];

it("a direct create takes exactly its own keys and locator, refusing a foreign, mixed or unsafe field before any request", async () => {
  const base = { ...fields, sessionId: caller };
  const { start: _start, ...noStart } = base;
  const { rootCommentId: _root, ...noRoot } = base;
  const bad: Array<Record<string, unknown>> = [
    noStart,
    noRoot,
    ...UNSAFE.map((change) => ({ ...base, ...change })),
    { ...base, link: "https://github.com/acme/web/pull/7#discussion_r51" },
    { ...base, event: "resolved" },
    { ...base, threadId: THREAD },
    { ...base, resolved: false },
    { ...base, sha: "a1".repeat(20) },
    { ...base, actorUserId: "U123" },
    { ...base, issueKey: "PA-7" },
    { ...base, pullRequestNodeId: NODE },
    { ...base, cursor: { resolved: false } },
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
        saveWatchCreate(
          command as unknown as GithubReviewThreadResolvedWatchCreate,
          () => {},
        ),
      () =>
        previewWatchCreate(
          command as unknown as GithubReviewThreadResolvedWatchCreate,
        ),
    ])
      await expect(
        run().then(
          () => "accepted",
          () => "refused",
        ),
      ).resolves.toBe("refused");
    expect([command, calls]).toEqual([command, []]);
  }
  for (const command of [base, { ...base, number: 2_147_483_647 }])
    expect(validateClientMessage({ ...msg, command })).toMatchObject({
      ok: true,
    });
  expect(watchStore.list()).toEqual([]);
  await saveWatchCreate(
    {
      ...base,
      expiresAtMs: Date.now() + 3_600_000,
    } as GithubReviewThreadResolvedWatchCreate,
    () => {},
  );
  expect(calls).toEqual(EXECUTION);
});

it("the published watch_manage schema refuses what the runtime refuses, and start may be omitted", async () => {
  const valid = [
    TOOL_CREATE,
    { ...TOOL_CREATE, start: "now" },
    { ...TOOL_CREATE, number: 2_147_483_647 },
    { ...TOOL_CREATE, rootCommentId: Number.MAX_SAFE_INTEGER },
  ];
  const invalid = [
    ...UNSAFE.map((change) => ({ ...TOOL_CREATE, ...change })),
    { ...TOOL_CREATE, event: "resolved" },
    { ...TOOL_CREATE, threadId: THREAD },
    { ...TOOL_CREATE, sha: "a1".repeat(20) },
    { ...TOOL_CREATE, pullRequestNodeId: NODE },
    { ...TOOL_CREATE, link: "https://github.com/acme/web/pull/7" },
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
});

it("refuses a Plan-mode session before any read or card", async () => {
  sessionStore.upsert({
    id: caller,
    harness: "pi",
    agentType: "developer",
    mode: "plan",
  });
  await expect(
    manage!.execute({ request: TOOL_CREATE }, ctx()),
  ).rejects.toThrow("Plan mode");
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it("a proposal reads only the account and pull request; a resolution before approval becomes the quiet baseline", async () => {
  // Even a reply's ID is only requested until execution looks it up.
  const card = await propose();
  expect(calls).toEqual(["/user", PULL]);
  expect(card.body).toMatchObject({
    settings: {
      source: {
        kind: "githubReviewThreadResolved",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
        start: { kind: "now" },
      },
    },
  });
  expectNoPrivateValues(card.body, PRIVATE);
  resolution[THREAD] = true;
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.progress.cursor).toEqual({
    rootCommentId: 51,
    threadId: THREAD,
    resolved: true,
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.definition.pullRequestNodeId).toBe(NODE);
});

it("an approved create for a reply's ID fails at execution and writes nothing", async () => {
  const card = await propose({ ...TOOL_CREATE, rootCommentId: 90 });
  expect(calls).toEqual(["/user", PULL]);
  const result = await approve(card);
  expect(result.card.status).toBe("failed");
  expect(approvalForId(card.id)?.error).toContain(
    "doesn't open a review discussion",
  );
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("a session grant executes the create with the same reads and baseline", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  expect(only().progress.cursor).toMatchObject({ resolved: false });
});

const CUTS = [
  ["the account read", 1],
  ["the pull request read", 2],
  ["the discussion lookup", 3],
  ["the state read", 4],
  ["the pull request confirmation", 5],
] as const;

it.each(CUTS)(
  "a granted create whose grant is revoked during %s sends nothing after it and keeps the revocation reason",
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

it.each(CUTS)(
  "a manual create whose view moves away during %s sends nothing after it",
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

it("a create whose expiry passes during the state read writes nothing", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const real = Date.now.bind(Date);
  onPath = (path) => {
    if (path === STATE)
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  const error = await create({ expiresAtMs });
  expect(error).toMatchObject({
    message: expect.stringContaining("expiry has passed"),
  });
  expect(calls).toEqual(EXECUTION.slice(0, 4));
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced pull request", () => void (pr.nodeId = "PR_kwDOReplaced")],
  ["a closed pull request", () => void (pr.state = "closed")],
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
    expect(calls).not.toContain(STATE);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each([
  [
    "missing",
    (binding: Record<string, unknown>) => delete binding.pullRequestNodeId,
  ],
  [
    "joined by a thread ID",
    (binding: Record<string, unknown>) => void (binding.threadId = THREAD),
  ],
  [
    "for another original comment",
    (binding: Record<string, unknown>) =>
      void ((binding.source as Record<string, unknown>).rootCommentId = 52),
  ],
  [
    "for the reply kind",
    (binding: Record<string, unknown>) =>
      void ((binding.source as Record<string, unknown>).kind =
        "githubReviewThreadReply"),
  ],
])(
  "refuses a restored create whose pin is %s before any read",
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

it("watch_read lists the discussion, never the account, node IDs or state", async () => {
  expect(await create()).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: {
          kind: "githubReviewThreadResolved",
          repo: "acme/web",
          number: 7,
          rootCommentId: 51,
        },
      },
    ],
  });
  const detail = await read!.execute({ id: only().id }, ctx());
  expectNoPrivateValues([listed.details, detail.details], PRIVATE);
  expect(JSON.stringify([listed, detail])).not.toContain("PRRT_");
});

it.each([
  ["its thread ID missing", (d: Record<string, unknown>) => delete d.threadId],
  [
    "a malformed thread ID",
    (d: Record<string, unknown>) => void (d.threadId = "PRRT x"),
  ],
  [
    "its pull request pin missing",
    (d: Record<string, unknown>) => delete d.pullRequestNodeId,
  ],
  [
    "a GraphQL-unsafe pull request number",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).number = 2_147_483_648),
  ],
])(
  "an agent resume of a resolution Watch restored with %s is refused before any read and stays paused",
  async (_name, damage) => {
    expect(await create()).toBeUndefined();
    const saved = only();
    const definition = structuredClone(saved.definition) as unknown as Record<
      string,
      unknown
    >;
    damage(definition);
    getDb()
      .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
      .run(JSON.stringify(definition), saved.id);
    await changeWatch(
      { kind: "setPaused", id: saved.id, paused: true },
      () => false,
    );
    closeDb();
    const { version } = watchStore.get(saved.id)!;
    const card = await propose({ operation: "resume", id: saved.id, version });
    calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.get(saved.id)!.state).toBe("paused");
  },
);

it("an agent resume proves the Watch's own account again, keeping the saved state", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  expectNoPrivateValues(card.body, PRIVATE);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(["/user"]);
  expect(only()).toMatchObject({
    state: "active",
    progress: {
      cursor: { rootCommentId: 51, threadId: THREAD, resolved: false },
    },
  });
});

/** A value no check writes, naming the private thread; it can't be coerced. */
const POISON = { toString: null, threadId: THREAD };

/** Rewrite one saved progress field, or the whole progress, as a restore would. */
function damageProgress(id: string, key: string | null, value: unknown) {
  const progress = structuredClone(
    watchStore.get(id)!.progress,
  ) as unknown as Record<string, unknown>;
  if (key !== null) progress[key] = value;
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(JSON.stringify(key === null ? value : progress), id);
}

const rawProgress = (id: string) =>
  (
    getDb()
      .prepare("SELECT progress_json FROM session_watches WHERE id = ?")
      .get(id) as { progress_json: string }
  ).progress_json;

it.each([
  ["last check time", "lastCheckedAtMs", POISON],
  ["delivery state", "delivery", { state: POISON, atMs: Date.now() }],
  ["check error", "checkError", POISON],
  ["whole progress", null, null],
])(
  "watch_read lists a damaged %s only as checked scalars",
  async (_name, key, value) => {
    expect(await create()).toBeUndefined();
    const { id } = only();
    damageProgress(id, key, value);
    const listed = await read!.execute({}, ctx());
    expectNoPrivateValues(listed, PRIVATE);
    expect(JSON.stringify(listed)).not.toContain("toString");
    const [entry] = (
      listed.details as { watches: Array<Record<string, unknown>> }
    ).watches;
    expect(entry).toMatchObject({ id, state: "active", checkFailed: true });
    expect(
      entry!.lastCheckedAtMs === undefined ||
        typeof entry!.lastCheckedAtMs === "number",
    ).toBe(true);
    expect(entry!.delivery).toBeUndefined();
  },
);

const UNUSABLE: Array<[string, string, unknown]> = [
  ["a cursor no check writes", "cursor", { resolved: "no" }],
  [
    "a pending status without a match",
    "delivery",
    { state: "pending", atMs: 1 },
  ],
  ["no progress at all", "", null],
];

it.each(UNUSABLE)(
  "an agent update of a Watch restored with %s is refused at proposal, before any read or card",
  async (_name, key, value) => {
    expect(await create()).toBeUndefined();
    const { id, version } = only();
    damageProgress(id, key || null, value);
    const stored = rawProgress(id);
    const cards = approvalsForSession(caller).length;
    calls = [];
    await expect(
      manage!.execute(
        {
          request: { operation: "update", id, version, edit: { name: "New" } },
        },
        ctx(),
      ),
    ).rejects.toThrow();
    expect(approvalsForSession(caller)).toHaveLength(cards);
    expect(calls).toEqual([]);
    expect(only().version).toBe(version);
    expect(rawProgress(id)).toBe(stored);
  },
);

it.each(UNUSABLE)(
  "an approved agent update whose Watch was restored with %s after the proposal fails, changing nothing",
  async (_name, key, value) => {
    expect(await create()).toBeUndefined();
    const { id, version } = only();
    const card = await propose({
      operation: "update",
      id,
      version,
      edit: { name: "New" },
    });
    damageProgress(id, key || null, value);
    const stored = rawProgress(id);
    calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(only()).toMatchObject({
      version,
      definition: { name: "Resolution watch" },
    });
    expect(rawProgress(id)).toBe(stored);
  },
);

it("a healthy agent name edit still executes, with the saved state kept", async () => {
  expect(await create()).toBeUndefined();
  const { id, version, progress } = only();
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "New" },
  });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual([]);
  expect(only()).toMatchObject({
    version: version + 1,
    definition: { name: "New" },
    progress,
  });
});

it.each(["pause", "delete"] as const)(
  "an agent can still %s a Watch restored with no progress at all, keeping what was stored",
  async (operation) => {
    expect(await create()).toBeUndefined();
    const { id, version } = only();
    damageProgress(id, null, null);
    const card = await propose({ operation, id, version });
    expect(card.body).toMatchObject({
      settings: { pendingMatch: false },
    });
    calls = [];
    expect((await approve(card)).card.status).toBe("executed");
    expect(calls).toEqual([]);
    if (operation === "delete")
      expect(watchStore.forSession(caller)).toEqual([]);
    else {
      expect(only().state).toBe("paused");
      expect(rawProgress(id)).toBe("null");
    }
  },
);

it("the user can still pause, resume, replace or clear the expiry of, and remove a Watch restored with no progress at all", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  damageProgress(id, null, null);
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  expect(only().state).toBe("paused");
  await changeWatch({ kind: "setPaused", id, paused: false }, () => false);
  expect(only().state).toBe("active");
  const expiresAtMs = Date.now() + 86_400_000;
  let { version } = only();
  await changeWatch(
    { kind: "update", id, version, edit: { expiresAtMs } },
    () => false,
  );
  expect(only().definition.expiresAtMs).toBe(expiresAtMs);
  ({ version } = only());
  await changeWatch(
    { kind: "update", id, version, edit: { expiresAtMs: null } },
    () => false,
  );
  expect(only().definition.expiresAtMs).toBeUndefined();
  expect(rawProgress(id)).toBe("null");
  await changeWatch({ kind: "delete", id }, () => false);
  expect(watchStore.forSession(caller)).toEqual([]);
});

/** A genuine owed match, saved as a check saves it: history records it clean. */
function matchNow(id: string) {
  const row = watchStore.get(id)!;
  if (!isGithubThreadResolutionWatch(row))
    throw new Error("Expected a resolution Watch");
  const matchedAtMs = Date.now();
  const lastMatch = {
    id: randomUUID(),
    count: 1 as const,
    matchedAtMs,
    threadResolution: {
      kind: "githubReviewThreadResolved" as const,
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
    },
  };
  expect(
    watchStore.save(row, {
      ...row,
      progress: {
        ...row.progress,
        cursor: { ...row.progress.cursor, resolved: true },
        lastMatch,
        delivery: { state: "pending", atMs: matchedAtMs },
      },
    }),
  ).toBe(true);
  return lastMatch;
}

const storedHistory = (id: string) =>
  (
    getDb()
      .prepare(
        "SELECT entry_json FROM session_watch_history WHERE watch_id = ?",
      )
      .all(id) as Array<{ entry_json: string }>
  ).map((entry) => entry.entry_json);

const REASON = "Waiting for the target session to become available.";

it.each([
  ["its own thread ID", `Wait: ${THREAD}`, false],
  ["its own pull request node ID", `Wait for ${NODE} again`, false],
  ["a legitimate reason", REASON, true],
])(
  "a delivery status naming %s reaches no history a real user pause records, nor any read of it",
  async (_name, detail, shown) => {
    expect(await create()).toBeUndefined();
    const { id } = only();
    const match = matchNow(id);
    const atMs = only().progress.delivery!.atMs;
    expect(watchStore.detail(id)!.history).toEqual([
      { ...match, delivery: { state: "pending", atMs } },
    ]);
    damageProgress(id, "delivery", { state: "pending", atMs, detail });
    const status = { state: "pending", atMs, ...(shown ? { detail } : {}) };
    expect(watchStore.summary(id)!.delivery).toEqual(status);
    await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
    expect(only().state).toBe("paused");
    expect(watchStore.summary(id)!.delivery).toEqual(status);
    expect(watchStore.detail(id)!.history).toEqual([
      { ...match, delivery: status },
    ]);
    // The outcome written, not only its projection, names neither pin.
    const written = storedHistory(id).join("\n");
    expect(written.includes(detail)).toBe(shown);
    for (const pin of [THREAD, NODE])
      expect(JSON.stringify(watchStore.detail(id))).not.toContain(pin);
    const byId = await read!.execute({ id }, ctx());
    expectNoPrivateValues(byId, PRIVATE);
  },
);

it.each(
  (["healthy", "damaged"] as const).flatMap((cursor) =>
    (
      [
        ["its own thread ID", `Wait: ${THREAD}`, false],
        ["its own pull request node ID", `${NODE}: wait`, false],
        ["a legitimate reason", REASON, true],
      ] as const
    ).map(([name, detail, shown]) => [name, cursor, detail, shown] as const),
  ),
)(
  "a restored history status naming %s, with today's cursor %s, shows its outcome and facts without that text, the stored entry kept",
  async (_name, cursor, detail, shown) => {
    expect(await create()).toBeUndefined();
    const { id } = only();
    const match = matchNow(id);
    const outcome = { state: "delivered", atMs: match.matchedAtMs + 1 };
    const entry = JSON.stringify({
      ...match,
      delivery: { ...outcome, detail },
    });
    getDb()
      .prepare(
        "UPDATE session_watch_history SET entry_json = ? WHERE watch_id = ?",
      )
      .run(entry, id);
    if (cursor === "damaged") damageProgress(id, "cursor", { resolved: "no" });
    expect(watchStore.detail(id)!.history).toEqual([
      { ...match, delivery: { ...outcome, ...(shown ? { detail } : {}) } },
    ]);
    for (const pin of [THREAD, NODE])
      expect(JSON.stringify(watchStore.detail(id))).not.toContain(pin);
    expectNoPrivateValues(await read!.execute({ id }, ctx()), PRIVATE);
    expect(storedHistory(id)).toEqual([entry]);
  },
);

it("an owed match as a check saves it still takes an agent update, its card showing the match", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  matchNow(id);
  const { version } = only();
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "New" },
  });
  expect(card.body).toMatchObject({ settings: { pendingMatch: true } });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual([]);
  expect(only().definition.name).toBe("New");
});

it.each([
  ["a failure count", { failures: 1 }],
  ["a check error", { checkError: "GitHub couldn't be reached." }],
  ["both", { failures: 1, checkError: "GitHub couldn't be reached." }],
])(
  "an agent update of an owed match restored with %s of a failed read is refused at proposal, before any read or card",
  async (_name, fields) => {
    expect(await create()).toBeUndefined();
    const { id } = only();
    matchNow(id);
    for (const [key, value] of Object.entries(fields))
      damageProgress(id, key, value);
    const { version } = only();
    const stored = rawProgress(id);
    const cards = approvalsForSession(caller).length;
    calls = [];
    await expect(
      manage!.execute(
        {
          request: { operation: "update", id, version, edit: { name: "New" } },
        },
        ctx(),
      ),
    ).rejects.toThrow();
    expect(approvalsForSession(caller)).toHaveLength(cards);
    expect(calls).toEqual([]);
    expect(only().version).toBe(version);
    expect(rawProgress(id)).toBe(stored);
  },
);

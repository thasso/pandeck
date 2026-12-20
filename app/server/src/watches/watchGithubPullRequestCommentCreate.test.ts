/**
 * Creating a GitHub pull request comment Watch (`docs/watches.md`): an
 * explicit author filter refused rather than corrected before any request,
 * by hand on the open session's own connection, and by an agent through a
 * card that pins the account, the pull request and (for one user) the
 * account the username named at review, while execution reads the complete
 * comment list as the baseline. A stubbed GitHub REST and GraphQL API on the
 * local PAT route; no live GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubPullRequestCommentCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import {
  GITHUB_WATCH_LOGIN,
  type GithubPullRequestCommentWatchCreate,
} from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  isGithubPullRequestCommentWatch,
  watchStore,
} from "../db/watchStore.ts";
import { WATCH_USER, WATCH_USER_LOGIN } from "../githubGraphqlDocuments.ts";
import { PULL_REQUEST_COMMENTS } from "../githubPullRequestCommentEvidence.ts";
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

const TOKEN = "fake-github-comment-create-0001";
const NODE = "PR_kwDOCommentCreate7";
const SENTINEL = "SENTINEL-COMMENT-CREATE-TEXT";
const PULL = "/repos/acme/web/pulls/7";
const COMMENTS = "/graphql:comments";
const USER = "/graphql:user";
const NAMED = "Ada-Lovelace";
const NAMED_ID = 9_001;
const ALL_EXECUTION = ["/user", PULL, COMMENTS, PULL];
const NAMED_EXECUTION = ["/user", PULL, USER, COMMENTS, PULL];
const [read, manage] = watchTools;
/** What no summary, list, card or read may show of a comment Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "authorAccountId",
    "login",
    "route",
    "pullRequestNodeId",
    "cursor",
    "comments",
  ],
  texts: [NODE, TOKEN, SENTINEL, "local-pat", "PR_kwDO"],
  values: ["Octo", "octo"],
  numbers: [42, NAMED_ID],
};
/** A summary or list additionally never shows the filter's username. */
const LISTED = { ...PRIVATE, keys: [...PRIVATE.keys, "authorLogin"] };
const LISTED_LOGIN = {
  ...LISTED,
  values: [...PRIVATE.values, NAMED, NAMED.toLowerCase()],
};

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
let pr: { state: "open" | "closed" | "merged"; nodeId: string };
/** The pull request's general comments, oldest first. */
let comments: Array<{
  id: number;
  author: { __typename: string; databaseId?: number } | null;
}>;
/** What GitHub's `user(login)` answers: an account, or none. */
let named: { login: string; databaseId: number } | null;
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;

/** One of every author a comment can have, in this order. */
const FIVE_AUTHORS = () => [
  { id: 101, author: { __typename: "User", databaseId: 42 } },
  { id: 102, author: null },
  { id: 103, author: { __typename: "Bot" } },
  { id: 104, author: { __typename: "User", databaseId: NAMED_ID } },
  { id: 105, author: { __typename: "User", databaseId: 500 } },
];

const fields = {
  kind: "create",
  source: "githubPullRequestComment",
  name: "  Comment   watch ",
  repo: "acme/web",
  number: 7,
  authors: "all",
  start: "now",
  prompt: "Answer the new comments.",
  frequency: "continuous",
} as const;
const NAMED_FIELDS = { authors: "user", authorLogin: NAMED } as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubPullRequestComment",
  name: "Parser comments",
  repo: "acme/web",
  number: 7,
  authors: "bots",
  prompt: "Answer the new comments.",
  frequency: "once",
} as const;
const TOOL_NAMED = {
  ...TOOL_CREATE,
  authors: "user",
  authorLogin: NAMED,
} as const;

function commentsAnswer(after: unknown): Response {
  const index = after === null ? 0 : Number(String(after).slice(1));
  const from = index * 100;
  const page = comments.slice(from, from + 100);
  const more = from + page.length < comments.length;
  return Response.json({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        pullRequest: {
          id: pr.nodeId,
          number: 7,
          comments: {
            totalCount: comments.length,
            pageInfo: {
              hasNextPage: more,
              endCursor: more ? `c${index + 1}` : null,
            },
            nodes: page.map((comment) => ({
              fullDatabaseId: String(comment.id),
              createdAt: "2026-11-30T09:30:00Z",
              author: comment.author,
            })),
          },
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
    title: "GitHub comment session",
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
  comments = FIVE_AUTHORS();
  named = { login: NAMED.toLowerCase(), databaseId: NAMED_ID };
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
        path =
          body.query === PULL_REQUEST_COMMENTS
            ? COMMENTS
            : body.query === WATCH_USER
              ? USER
              : "/graphql:other";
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
      if (path === COMMENTS) return commentsAnswer(body.variables?.after);
      if (path === USER) return Response.json({ data: { user: named } });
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
  toolCallId: "github-comment-watch-call",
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
  if (!isGithubPullRequestCommentWatch(row))
    throw new Error("Expected a pull request comment Watch");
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

it("the username grammar is the one the GitHub read takes, on both sides", () => {
  expect(GITHUB_WATCH_LOGIN.source).toBe(WATCH_USER_LOGIN.source);
  expect(GITHUB_WATCH_LOGIN.flags).toBe(WATCH_USER_LOGIN.flags);
});

it("creates for everyone's comments on the open session with every comment seen, whoever wrote it, owing nothing; the next check waits an interval", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(ALL_EXECUTION);
  const row = only();
  expect(row.definition).toEqual({
    name: "Comment watch",
    source: {
      kind: "githubPullRequestComment",
      repo: "acme/web",
      number: 7,
      authors: "all",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Answer the new comments." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: NODE,
  });
  expect(row.progress.cursor).toEqual({
    comments: [101, 102, 103, 104, 105],
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(watchStore.summary(row.id)!.source).toEqual({
    kind: "githubPullRequestComment",
    repo: "acme/web",
    number: 7,
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubPullRequestComment",
    repo: "acme/web",
    number: 7,
    authors: "all",
    start: { kind: "now" },
  });
  expect(JSON.stringify(sent)).not.toMatch(/PR_kwDO|octo|local-pat|SENTINEL/i);
  expectNoPrivateValues(
    [watchStore.summary(row.id), watchStore.list()],
    LISTED,
  );
  expectNoPrivateValues([watchStore.detail(row.id), sent], PRIVATE);
});

it("a bots filter reads no username and pins no author", async () => {
  expect(await create({ authors: "bots" })).toBeUndefined();
  expect(calls).toEqual(ALL_EXECUTION);
  const row = only();
  expect(row.definition.source).toEqual({
    kind: "githubPullRequestComment",
    repo: "acme/web",
    number: 7,
    authors: "bots",
    start: { kind: "now" },
  });
  expect("authorAccountId" in row.definition).toBe(false);
});

it("one user's filter pins the account the username names now, shown only in the detail as the name entered", async () => {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  expect(calls).toEqual(NAMED_EXECUTION);
  const row = only();
  expect(row.definition).toMatchObject({
    source: { authors: "user", authorLogin: NAMED },
    authorAccountId: NAMED_ID,
  });
  expect(row.progress.cursor).toEqual({
    comments: [101, 102, 103, 104, 105],
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubPullRequestComment",
    repo: "acme/web",
    number: 7,
    authors: "user",
    authorLogin: NAMED,
    start: { kind: "now" },
  });
  expectNoPrivateValues(
    [watchStore.summary(row.id), watchStore.list()],
    LISTED_LOGIN,
  );
  expectNoPrivateValues([watchStore.detail(row.id), sent], PRIVATE);
});

it("a pull request with no comments creates with an empty seen set", async () => {
  comments = [];
  expect(await create()).toBeUndefined();
  expect(only().progress.cursor).toEqual({ comments: [] });
});

it.each([
  ["no such user", () => void (named = null), "has no user"],
  [
    "the checking account's own username",
    () => void (named = { login: NAMED, databaseId: 42 }),
    "the GitHub account the Watch checks with",
  ],
  [
    "an answer for another username",
    () => void (named = { login: "someone-else", databaseId: NAMED_ID }),
    "incomplete or inconsistent answer for this username",
  ],
])(
  "refuses %s after the username read, reading no comment",
  async (_name, change, text) => {
    change();
    const error = await create(NAMED_FIELDS);
    expect(error).toMatchObject({ message: expect.stringContaining(text) });
    expect(calls).toEqual(["/user", PULL, USER]);
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses a pull request with over 1,000 comments with its size text", async () => {
  comments = Array.from({ length: 1001 }, (_, index) => ({
    id: index + 1,
    author: null,
  }));
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("more comments than a Watch can check"),
  });
  expect(calls).toEqual(["/user", PULL, COMMENTS]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("a baseline of exactly 1,000 comments, over ten pages, is accepted", async () => {
  comments = Array.from({ length: 1000 }, (_, index) => ({
    id: index + 1,
    author: null,
  }));
  expect(await create()).toBeUndefined();
  expect(calls.filter((path) => path === COMMENTS)).toHaveLength(10);
  expect(
    (only().progress.cursor as { comments: number[] }).comments,
  ).toHaveLength(1000);
});

it.each(["closed", "merged"] as const)(
  "refuses a %s pull request after its read, never reading a username or comment",
  async (state) => {
    pr.state = state;
    const error = await create(NAMED_FIELDS);
    expect(error).toMatchObject({
      message: expect.stringContaining("isn't open"),
    });
    expect(calls).toEqual(["/user", PULL]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses a pull request closed or replaced during the comment read", async () => {
  onPath = (path) => {
    if (path === COMMENTS) pr.state = "closed";
  };
  expect(await create({}, "closed")).toMatchObject({
    message: expect.stringContaining("isn't open"),
  });
  expect(calls).toEqual(ALL_EXECUTION);
  pr.state = "open";
  calls = [];
  onPath = (path) => {
    if (path === COMMENTS) pr.nodeId = "PR_kwDOReplaced";
  };
  expect(await create({}, "replaced")).toBeDefined();
  expect(watchStore.forSession(caller)).toEqual([]);
});

const UNSAFE: Array<Record<string, unknown>> = [
  { number: 0 },
  { number: 2_147_483_648 },
  { number: "7" },
  { start: "includeCurrent" },
  { repo: "acme/web/pulls" },
  { repo: "https://github.com/acme/web" },
  { authors: "everyone" },
  { authors: "bot" },
  { authors: "user" },
  { authors: "user", authorLogin: "" },
  { authors: "user", authorLogin: `@${NAMED}` },
  { authors: "user", authorLogin: ` ${NAMED}` },
  { authors: "user", authorLogin: `${NAMED} ` },
  { authors: "user", authorLogin: "-ada" },
  { authors: "user", authorLogin: "ada-" },
  { authors: "user", authorLogin: "a".repeat(40) },
  { authors: "user", authorLogin: "https://github.com/ada" },
  { authors: "user", authorLogin: "ada lovelace" },
  { authors: "user", authorLogin: 9001 },
  { authors: "all", authorLogin: NAMED },
  { authors: "bots", authorLogin: NAMED },
];

it("a direct create takes exactly its own keys, filter and locator, refusing a missing, foreign, broadened or unsafe field before any request", async () => {
  const base = { ...fields, sessionId: caller };
  const { start: _start, ...noStart } = base;
  const { authors: _authors, ...noAuthors } = base;
  const bad: Array<Record<string, unknown>> = [
    noStart,
    noAuthors,
    { ...noAuthors, authorLogin: NAMED },
    ...UNSAFE.map((change) => ({ ...base, ...change })),
    { ...base, link: "https://github.com/acme/web/pull/7#issuecomment-1" },
    { ...base, rootCommentId: 51 },
    { ...base, commentId: 101 },
    { ...base, event: "commented" },
    { ...base, authorAccountId: NAMED_ID },
    { ...base, ...NAMED_FIELDS, authorAccountId: NAMED_ID },
    { ...base, pullRequestNodeId: NODE },
    { ...base, cursor: { comments: [] } },
    { ...base, seen: [101] },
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
          command as unknown as GithubPullRequestCommentWatchCreate,
          () => {},
        ),
      () =>
        previewWatchCreate(
          command as unknown as GithubPullRequestCommentWatchCreate,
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
  for (const command of [
    base,
    { ...base, authors: "bots" },
    { ...base, ...NAMED_FIELDS },
    { ...base, authors: "user", authorLogin: "a" },
    { ...base, authors: "user", authorLogin: "a".repeat(39) },
    { ...base, number: 2_147_483_647 },
  ])
    expect([command, validateClientMessage({ ...msg, command })]).toEqual([
      command,
      expect.objectContaining({ ok: true }),
    ]);
  expect(watchStore.list()).toEqual([]);
});

it("the published watch_manage schema refuses what the runtime refuses, and start may be omitted", async () => {
  const valid = [
    TOOL_CREATE,
    TOOL_NAMED,
    { ...TOOL_CREATE, authors: "all" },
    { ...TOOL_CREATE, start: "now" },
    { ...TOOL_CREATE, number: 2_147_483_647 },
  ];
  const invalid = [
    ...UNSAFE.map((change) => ({ ...TOOL_CREATE, ...change })),
    (({ authors: _a, ...rest }) => rest)(TOOL_CREATE),
    { ...TOOL_CREATE, rootCommentId: 51 },
    { ...TOOL_CREATE, authorAccountId: NAMED_ID },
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

it("a proposal reads the account and pull request and, for one user, that username; never a comment, and comments before approval are the quiet baseline", async () => {
  const card = await propose(TOOL_NAMED);
  expect(calls).toEqual(["/user", PULL, USER]);
  expect(card.body).toMatchObject({
    settings: {
      source: {
        kind: "githubPullRequestComment",
        repo: "acme/web",
        number: 7,
        authors: "user",
        authorLogin: NAMED,
        start: { kind: "now" },
      },
    },
  });
  expectNoPrivateValues(card.body, PRIVATE);
  comments.push({
    id: 106,
    author: { __typename: "User", databaseId: NAMED_ID },
  });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(NAMED_EXECUTION);
  const row = only();
  expect(row.progress.cursor).toEqual({
    comments: [101, 102, 103, 104, 105, 106],
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.definition).toMatchObject({
    pullRequestNodeId: NODE,
    authorAccountId: NAMED_ID,
    frequency: "once",
  });
});

it("a bots proposal reads only the account and pull request", async () => {
  const card = await propose();
  expect(calls).toEqual(["/user", PULL]);
  expectNoPrivateValues(card.body, PRIVATE);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(ALL_EXECUTION);
});

it.each([
  [
    "renamed away, so the name finds no one",
    () => void (named = null),
    "has no user",
  ],
  [
    "reassigned to another account",
    () => void (named = { login: NAMED, databaseId: 9_002 }),
    "names a different account than the one reviewed",
  ],
])(
  "an approved one-user create whose username was %s fails before the comment list, writing nothing",
  async (_name, change, text) => {
    const card = await propose(TOOL_NAMED);
    change();
    calls = [];
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).toContain(text);
    expect(approvalForId(card.id)?.error).not.toContain("9002");
    expect(calls).toEqual(["/user", PULL, USER]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("a session grant executes the create with the same reads and baseline", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose(TOOL_NAMED);
  calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(calls).toEqual(NAMED_EXECUTION);
  expect(only().definition.authorAccountId).toBe(NAMED_ID);
});

const CUTS = [
  ["the account read", 1],
  ["the pull request read", 2],
  ["the username read", 3],
  ["the comment list", 4],
  ["the pull request confirmation", 5],
] as const;

it.each(CUTS)(
  "a granted create whose grant is revoked during %s sends nothing after it and keeps the revocation reason",
  async (_name, cut) => {
    grantApprovalForSession(caller, "watch:create");
    const card = await propose(TOOL_NAMED);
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
    expect(await create(NAMED_FIELDS)).toBeDefined();
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
  },
);

it("a create whose expiry passes during the comment list writes nothing", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const real = Date.now.bind(Date);
  onPath = (path) => {
    if (path === COMMENTS)
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  const error = await create({ expiresAtMs });
  expect(error).toMatchObject({
    message: expect.stringContaining("expiry has passed"),
  });
  expect(calls).toEqual(ALL_EXECUTION.slice(0, 3));
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced pull request", () => void (pr.nodeId = "PR_kwDOReplaced")],
  ["a closed pull request", () => void (pr.state = "closed")],
  ["a disabled integration", () => updateGithubSettings({ enabled: false })],
])(
  "refuses execution after %s, with no Watch written and no comment read",
  async (_name, change) => {
    const card = await propose(TOOL_NAMED);
    change();
    calls = [];
    const result = await approve(card);
    updateGithubSettings({ enabled: true });
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(SENTINEL);
    expect(calls).not.toContain(COMMENTS);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each([
  [
    "its pull request pin missing",
    (binding: Record<string, unknown>) => delete binding.pullRequestNodeId,
  ],
  [
    "its author pin missing",
    (binding: Record<string, unknown>) => delete binding.authorAccountId,
  ],
  [
    "an author pin naming the checking account",
    (binding: Record<string, unknown>) => void (binding.authorAccountId = 42),
  ],
  [
    "an author pin that isn't a positive number",
    (binding: Record<string, unknown>) =>
      void (binding.authorAccountId = String(NAMED_ID)),
  ],
  [
    "broadened to everyone",
    (binding: Record<string, unknown>) => {
      const source = binding.source as Record<string, unknown>;
      source.authors = "all";
      delete source.authorLogin;
    },
  ],
  [
    "for another username",
    (binding: Record<string, unknown>) =>
      void ((binding.source as Record<string, unknown>).authorLogin = "grace"),
  ],
  [
    "joined by a seen set",
    (binding: Record<string, unknown>) => void (binding.seen = [101]),
  ],
])(
  "refuses a restored one-user create with %s before any read",
  async (_name, damage) => {
    const card = await propose(TOOL_NAMED);
    restore(card, damage);
    calls = [];
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses a restored bots create that gained an author pin before any read", async () => {
  const card = await propose();
  restore(card, (binding) => void (binding.authorAccountId = NAMED_ID));
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual([]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("watch_read lists the pull request, never the filter, username, account, node ID or seen comments; the detail shows the filter as entered", async () => {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: {
          kind: "githubPullRequestComment",
          repo: "acme/web",
          number: 7,
        },
      },
    ],
  });
  expectNoPrivateValues(listed.details, LISTED_LOGIN);
  const detail = await read!.execute({ id: only().id }, ctx());
  expect(detail.details).toMatchObject({
    source: { authors: "user", authorLogin: NAMED },
  });
  expectNoPrivateValues(detail.details, PRIVATE);
});

it("an agent resume proves the Watch's own account again and never looks the username up, keeping the seen set", async () => {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  // Renamed and reassigned meanwhile: the Watch keeps its pinned account.
  named = { login: NAMED, databaseId: 9_002 };
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  expectNoPrivateValues(card.body, PRIVATE);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(["/user"]);
  expect(only()).toMatchObject({
    state: "active",
    definition: { authorAccountId: NAMED_ID },
    progress: { cursor: { comments: [101, 102, 103, 104, 105] } },
  });
});

it.each([
  [
    "its author pin missing",
    (d: Record<string, unknown>) => delete d.authorAccountId,
  ],
  [
    "its author pin equal to the checking account",
    (d: Record<string, unknown>) => void (d.authorAccountId = 42),
  ],
  [
    "its username removed",
    (d: Record<string, unknown>) =>
      delete (d.source as Record<string, unknown>).authorLogin,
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
  "an agent resume of a one-user Watch restored with %s is refused before any read and stays paused",
  async (_name, damage) => {
    expect(await create(NAMED_FIELDS)).toBeUndefined();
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

it("an edit changes only the settings: the filter, username and seen set stay as created", async () => {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  const { id, version } = only();
  await changeWatch(
    {
      kind: "update",
      id,
      version,
      edit: { name: "Renamed", prompt: "Reply.", frequency: "once" },
    },
    () => false,
  );
  expect(calls).toEqual(NAMED_EXECUTION);
  expect(only()).toMatchObject({
    definition: {
      name: "Renamed",
      frequency: "once",
      source: { authors: "user", authorLogin: NAMED },
      authorAccountId: NAMED_ID,
    },
    progress: { cursor: { comments: [101, 102, 103, 104, 105] } },
  });
});

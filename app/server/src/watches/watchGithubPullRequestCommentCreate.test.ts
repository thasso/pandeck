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

/** The first send of `path` (as `calls` names it) runs `effect`, then is busy once. */
function busyOnce(path: string, effect: () => void) {
  busy = { path, effect, done: false };
}

/** What a proposing caller can lose while its preview reads GitHub. */
const PREVIEW_LOSSES = [
  [
    "the proposing session is archived",
    () => sessionStore.setArchived(caller, true),
    "can't use Watch tools",
  ],
  [
    "the proposing session switches to Plan mode",
    () =>
      sessionStore.upsert({
        id: caller,
        harness: "pi",
        agentType: "developer",
        title: "GitHub comment session",
        messageCount: 1,
        mode: "plan",
      }),
    "Plan mode",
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
] as const;
const PREVIEW_CUTS = [
  ["the account read", 1],
  ["the pull request read", 2],
] as const;

it.each(
  PREVIEW_CUTS.flatMap(([read, cut]) =>
    PREVIEW_LOSSES.map(
      ([loss, lose, text]) => [loss, read, cut, lose, text] as const,
    ),
  ),
)(
  "a one-user proposal where %s during %s sends nothing after it and makes no card",
  async (_loss, _read, cut, lose, text) => {
    onPath = () => {
      if (calls.length === cut) lose();
    };
    await expect(
      manage!.execute({ request: TOOL_NAMED }, ctx()),
    ).rejects.toThrow(text);
    expect(calls).toHaveLength(cut);
    expect(approvalsForSession(caller)).toEqual([]);
  },
);

it("a one-user proposal whose expiry passes during the pull request read never looks the username up", async () => {
  const real = Date.now.bind(Date);
  const expiresAtMs = real() + 60_000;
  onPath = (path) => {
    if (path === PULL)
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  await expect(
    manage!.execute({ request: { ...TOOL_NAMED, expiresAtMs } }, ctx()),
  ).rejects.toThrow("expiry has passed");
  expect(calls).toEqual(["/user", PULL]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it.each([
  ["account", "/user", ["/user"]],
  ["pull request", PULL, ["/user", PULL]],
  ["username", USER, ["/user", PULL, USER]],
] as const)(
  "on the gateway, a one-user proposal whose caller is archived while its %s read is busy sends no retry and makes no card",
  async (_name, path, expected) => {
    await gateway({ busyRetryMs: [1] });
    busyOnce(path, () => sessionStore.setArchived(caller, true));
    await expect(
      manage!.execute({ request: TOOL_NAMED }, ctx()),
    ).rejects.toThrow("can't use Watch tools");
    expect(calls).toEqual(expected);
    expect(approvalsForSession(caller)).toEqual([]);
  },
);

it.each(["/user", PULL, USER])(
  "control: on the gateway, a live one-user proposal's busy %s read is retried once and it makes one card, reading no comment",
  async (path) => {
    await gateway({ busyRetryMs: [1] });
    busyOnce(path, () => {});
    await propose(TOOL_NAMED);
    expect(calls.filter((sent) => sent === path)).toHaveLength(2);
    expect(calls.filter((sent) => sent !== path)).toEqual(
      ["/user", PULL, USER].filter((sent) => sent !== path),
    );
    expect(approvalsForSession(caller)).toHaveLength(1);
  },
);

it.each(["archived", "live"] as const)(
  "on the gateway, a proposal's account read waits in the queue and the caller is %s when the slot frees",
  async (state) => {
    await gateway({ inFlight: 1 });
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
    const proposing = manage!.execute({ request: TOOL_NAMED }, ctx()).then(
      () => undefined,
      (error: unknown) => error,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    // Queued, not sent: the only slot is still taken.
    expect(calls).toEqual([]);
    if (state === "archived") sessionStore.setArchived(caller, true);
    held.resolve();
    await holding;
    const error = await proposing;
    if (state === "archived") {
      expect(error).toBeInstanceOf(Error);
      expect(calls).toEqual([]);
      expect(approvalsForSession(caller)).toEqual([]);
    } else {
      expect(error).toBeUndefined();
      expect(calls).toEqual(["/user", PULL, USER]);
      expect(approvalsForSession(caller)).toHaveLength(1);
    }
  },
);

it("a proposal cancelled during the account read sends nothing after it and makes no card", async () => {
  const controller = new AbortController();
  onPath = () => {
    if (calls.length === 1) controller.abort();
  };
  await expect(
    manage!.execute(
      { request: TOOL_NAMED },
      { ...ctx(), signal: controller.signal },
    ),
  ).rejects.toThrow();
  expect(calls).toEqual(["/user"]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it.each(PREVIEW_LOSSES)(
  "a one-user proposal where %s during the username read, its final await, makes no card",
  async (_loss, lose, text) => {
    onPath = (path) => {
      if (path === USER) lose();
    };
    await expect(
      manage!.execute({ request: TOOL_NAMED }, ctx()),
    ).rejects.toThrow(text);
    expect(calls).toEqual(["/user", PULL, USER]);
    expect(approvalsForSession(caller)).toEqual([]);
  },
);

it("a bots proposal whose caller is archived during the pull request read, its final await, makes no card", async () => {
  onPath = (path) => {
    if (path === PULL) sessionStore.setArchived(caller, true);
  };
  await expect(
    manage!.execute({ request: TOOL_CREATE }, ctx()),
  ).rejects.toThrow("can't use Watch tools");
  expect(calls).toEqual(["/user", PULL]);
  expect(approvalsForSession(caller)).toEqual([]);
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

/** Rewrite a saved Watch's progress directly, as a restore would. */
function restoreProgress(
  id: string,
  edit: (progress: Record<string, unknown>) => void,
) {
  const progress = structuredClone(
    watchStore.get(id)!.progress,
  ) as unknown as Record<string, unknown>;
  edit(progress);
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(JSON.stringify(progress), id);
}

/** Fixed check errors a comment Watch writes, each with common letters. */
const FIXED_CHECK_ERRORS = [
  "GitHub denied access. Check the connection and repository permissions.",
  "This pull request has more comments than a Watch can check (at most 1,000).",
  "This pull request has had more comments than a Watch can track (at most 1,000). Create a new Watch.",
] as const;

it.each(
  ["a", "Watch", "Pull", "Request", "GitHub"].flatMap((login) =>
    FIXED_CHECK_ERRORS.map((text) => [login, text] as const),
  ),
)(
  "watch_read reports the failed check of a named %s Watch whose check failed with %s (F001)",
  async (login, text) => {
    named = { login: login.toLowerCase(), databaseId: NAMED_ID };
    expect(
      await create({ ...NAMED_FIELDS, authorLogin: login }),
    ).toBeUndefined();
    const { id } = only();
    restoreProgress(id, (progress) => {
      progress.checkError = text;
      progress.failures = 1;
    });
    const listed = await read!.execute({}, ctx());
    expect(listed.details).toMatchObject({
      watches: [{ id, checkFailed: true }],
    });
  },
);

it.each([
  ["the checking account's ID", "Account 42 lost access to acme/web."],
  ["the checking account's login", "Octo lost access to acme/web."],
  ["GitHub's own text", `GitHub said: ${SENTINEL}`],
  ["the pull request node ID", `Pull request ${NODE} moved.`],
  ["the named account's ID", `User ${NAMED_ID} left.`],
  ["the configured username", `User ${NAMED} left.`],
])(
  "watch_read never shows a restored check error naming %s, and still reports the failed check (F002)",
  async (_name, text) => {
    expect(await create(NAMED_FIELDS)).toBeUndefined();
    const { id } = only();
    restoreProgress(id, (progress) => {
      progress.checkError = text;
      progress.failures = 1;
    });
    const listed = await read!.execute({}, ctx());
    expect(listed.details).toMatchObject({
      watches: [{ id, checkFailed: true }],
    });
    const detail = await read!.execute({ id }, ctx());
    expect(JSON.stringify([listed, detail])).not.toContain(text);
    expect(watchStore.get(id)!.progress.checkError).toBe(text);
  },
);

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

const RESUME_DAMAGE = [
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
] as const;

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

/** A paused one-user Watch, created and paused as the user would. */
async function pausedNamed() {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  return id;
}

it.each(RESUME_DAMAGE)(
  "an agent resume of a one-user Watch restored with %s is refused at proposal: no card and no read",
  async (_name, damage) => {
    const id = await pausedNamed();
    damageDefinition(id, damage);
    closeDb();
    const { version } = watchStore.get(id)!;
    calls = [];
    await expect(
      manage!.execute({ request: { operation: "resume", id, version } }, ctx()),
    ).rejects.toThrow("saved progress can't be read");
    expect(approvalsForSession(caller)).toEqual([]);
    expect(calls).toEqual([]);
    expect(watchStore.get(id)!.state).toBe("paused");
  },
);

it.each(RESUME_DAMAGE)(
  "a valid agent resume proposal whose Watch is then restored with %s fails at execution before any read and stays paused",
  async (_name, damage) => {
    const id = await pausedNamed();
    const { version } = watchStore.get(id)!;
    const card = await propose({ operation: "resume", id, version });
    damageDefinition(id, damage);
    closeDb();
    calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).toContain(
      "saved progress can't be read",
    );
    expect(calls).toEqual([]);
    expect(watchStore.get(id)!.state).toBe("paused");
  },
);

it("a valid agent resume whose Watch is damaged during its account proof fails after the proof and stays paused", async () => {
  const id = await pausedNamed();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  calls = [];
  onPath = (path) => {
    if (path === "/user")
      damageDefinition(id, (d) => void delete d.authorAccountId);
  };
  expect((await approve(card)).card.status).toBe("failed");
  expect(approvalForId(card.id)?.error).toContain(
    "saved progress can't be read",
  );
  expect(calls).toEqual(["/user"]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("pause and removal of a damaged comment Watch are still proposed and run", async () => {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  const { id } = only();
  damageDefinition(id, (d) => void delete d.authorAccountId);
  const paused = await propose({
    operation: "pause",
    id,
    version: watchStore.get(id)!.version,
  });
  calls = [];
  expect((await approve(paused)).card.status).toBe("executed");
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

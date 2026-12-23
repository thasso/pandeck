/**
 * Creating a GitHub issue comment Watch (`docs/watches.md`): an explicit
 * author filter refused rather than corrected before any request, by hand on
 * the open session's own connection, and by an agent through a card that
 * pins the account, the issue and (for one user) the account the username
 * named at review, while execution reads the complete comment list as the
 * baseline. Open and closed issues alike; a pull request's number is
 * refused. A stubbed GitHub REST and GraphQL API on the local PAT route; no
 * live GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubIssueCommentCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubIssueCommentWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubIssueCommentWatch, watchStore } from "../db/watchStore.ts";
import { WATCH_USER } from "../githubGraphqlDocuments.ts";
import { GITHUB_ISSUE_COMMENTS } from "../githubIssueCommentEvidence.ts";
import { GITHUB_ISSUE_STATE } from "../githubIssueEvidence.ts";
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

const TOKEN = "fake-github-issue-comment-create-0001";
const NODE = "I_kwDOIssueCommentCreate5";
const SENTINEL = "SENTINEL-ISSUE-COMMENT-CREATE-TEXT";
const NUMBER = 5_150;
const ISSUE = "/graphql:issue";
const LIST = "/graphql:issueComments";
const USER = "/graphql:user";
const NAMED = "Ada-Lovelace";
const NAMED_ID = 9_001;
const ALL_EXECUTION = ["/user", ISSUE, LIST];
const NAMED_EXECUTION = ["/user", ISSUE, USER, LIST];
const [read, manage] = watchTools;
/** What no summary, list, card or read may show of a comment Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "authorAccountId",
    "login",
    "route",
    "issueNodeId",
    "cursor",
    "issueCommentIds",
  ],
  texts: [NODE, TOKEN, SENTINEL, "local-pat", "I_kwDO"],
  values: ["Octo", "octo"],
  numbers: [42, NAMED_ID],
};
/** A summary or list additionally never shows the filter or its username. */
const LISTED = {
  ...PRIVATE,
  keys: [...PRIVATE.keys, "authors", "authorLogin"],
};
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
/** What the number names: an issue in a state with a node, or a pull request. */
let issue: {
  typename: "Issue" | "PullRequest";
  state: "OPEN" | "CLOSED";
  nodeId: string;
};
/** The issue's comments, oldest first. */
let comments: Array<{
  id: number;
  author: { __typename: string; databaseId?: number } | null;
}>;
/** What GitHub's `user(login)` answers: an account, or none. */
let named: { login: string; databaseId: number } | null;
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;

const FIVE_AUTHORS = () => [
  { id: 101, author: { __typename: "User", databaseId: 42 } },
  { id: 102, author: null },
  { id: 103, author: { __typename: "Bot" } },
  { id: 104, author: { __typename: "User", databaseId: NAMED_ID } },
  { id: 105, author: { __typename: "User", databaseId: 500 } },
];

const fields = {
  kind: "create",
  source: "githubIssueComment",
  name: "  Issue   comments ",
  repo: "acme/web",
  number: NUMBER,
  authors: "all",
  start: "now",
  prompt: "Answer the maintainer.",
  frequency: "continuous",
} as const;
const NAMED_FIELDS = { authors: "user", authorLogin: NAMED } as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubIssueComment",
  name: "Maintainer reply",
  repo: "acme/web",
  number: NUMBER,
  authors: "bots",
  prompt: "Answer the maintainer.",
  frequency: "once",
} as const;
const TOOL_NAMED = {
  ...TOOL_CREATE,
  authors: "user",
  authorLogin: NAMED,
} as const;

function issueNode(): Record<string, unknown> {
  return issue.typename === "PullRequest"
    ? { __typename: "PullRequest" }
    : {
        __typename: "Issue",
        id: issue.nodeId,
        number: NUMBER,
        state: issue.state,
        title: SENTINEL,
        repository: { nameWithOwner: "acme/web" },
      };
}

function listAnswer(after: unknown): Response {
  const index = after === null ? 0 : Number(String(after).slice(1));
  const from = index * 100;
  const page = comments.slice(from, from + 100);
  const more = from + page.length < comments.length;
  const node = issueNode();
  return Response.json({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        issueOrPullRequest:
          issue.typename === "PullRequest"
            ? node
            : {
                ...node,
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
    title: "GitHub issue comment session",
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
  issue = { typename: "Issue", state: "OPEN", nodeId: NODE };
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
          body.query === GITHUB_ISSUE_COMMENTS
            ? LIST
            : body.query === GITHUB_ISSUE_STATE
              ? ISSUE
              : body.query === WATCH_USER
                ? USER
                : "/graphql:other";
      }
      calls.push(path);
      const custom = await onPath?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === ISSUE)
        return Response.json({
          data: {
            repository: {
              nameWithOwner: "acme/web",
              issueOrPullRequest: issueNode(),
            },
          },
        });
      if (path === LIST) return listAnswer(body.variables?.after ?? null);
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
  toolCallId: "github-issue-comment-watch-call",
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
  if (!isGithubIssueCommentWatch(row))
    throw new Error("Expected an issue comment Watch");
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

it("creates for everyone's comments on the open session with every comment seen, whoever wrote it, owing nothing; the next check waits an interval", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(ALL_EXECUTION);
  const row = only();
  expect(row.definition).toEqual({
    name: "Issue comments",
    source: {
      kind: "githubIssueComment",
      repo: "acme/web",
      number: NUMBER,
      authors: "all",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Answer the maintainer." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    issueNodeId: NODE,
  });
  expect(row.progress.cursor).toEqual({
    issueCommentIds: [101, 102, 103, 104, 105],
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(watchStore.summary(row.id)!.source).toEqual({
    kind: "githubIssueComment",
    repo: "acme/web",
    number: NUMBER,
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubIssueComment",
    repo: "acme/web",
    number: NUMBER,
    authors: "all",
    start: { kind: "now" },
  });
  expect(JSON.stringify(sent)).not.toMatch(/I_kwDO|octo|local-pat|SENTINEL/i);
  expectNoPrivateValues(
    [watchStore.summary(row.id), watchStore.list()],
    LISTED,
  );
  expectNoPrivateValues([watchStore.detail(row.id), sent], PRIVATE);
});

it("a closed issue is watched like an open one, with no state confirmation", async () => {
  issue.state = "CLOSED";
  expect(await create({ authors: "bots" })).toBeUndefined();
  expect(calls).toEqual(ALL_EXECUTION);
  const row = only();
  expect(row.definition.source).toEqual({
    kind: "githubIssueComment",
    repo: "acme/web",
    number: NUMBER,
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
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubIssueComment",
    repo: "acme/web",
    number: NUMBER,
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

it("an issue with no comments creates with an empty seen set", async () => {
  comments = [];
  expect(await create()).toBeUndefined();
  expect(only().progress.cursor).toEqual({ issueCommentIds: [] });
});

it("refuses a pull request's number after the issue read, reading no username or comment", async () => {
  issue.typename = "PullRequest";
  const error = await create(NAMED_FIELDS);
  expect(error).toMatchObject({
    message: expect.stringContaining("is a pull request, not an issue"),
  });
  expect(calls).toEqual(["/user", ISSUE]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each([
  ["no such user", () => void (named = null), "has no user"],
  [
    "the checking account's own username",
    () => void (named = { login: NAMED, databaseId: 42 }),
    "the GitHub account the Watch checks with",
  ],
])(
  "refuses %s after the username read, reading no comment",
  async (_name, change, text) => {
    change();
    const error = await create(NAMED_FIELDS);
    expect(error).toMatchObject({ message: expect.stringContaining(text) });
    expect(calls).toEqual(["/user", ISSUE, USER]);
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses an issue with over 1,000 comments on the first page with its size text", async () => {
  comments = Array.from({ length: 1001 }, (_, index) => ({
    id: index + 1,
    author: null,
  }));
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining(
      "This issue has more comments than a Watch can check",
    ),
  });
  expect(calls).toEqual(["/user", ISSUE, LIST]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("a baseline of exactly 1,000 comments, over ten pages, is accepted", async () => {
  comments = Array.from({ length: 1000 }, (_, index) => ({
    id: index + 1,
    author: null,
  }));
  expect(await create()).toBeUndefined();
  expect(calls.filter((path) => path === LIST)).toHaveLength(10);
  expect(only().progress.cursor.issueCommentIds).toHaveLength(1000);
});

it("refuses an issue replaced during the comment read, writing nothing", async () => {
  onPath = (path) => {
    if (path === LIST) issue.nodeId = "I_kwDOReplaced";
  };
  expect(await create()).toBeDefined();
  expect(calls).toEqual(ALL_EXECUTION);
  expect(watchStore.forSession(caller)).toEqual([]);
});

const UNSAFE: Array<Record<string, unknown>> = [
  { number: 0 },
  { number: 2_147_483_648 },
  { number: String(NUMBER) },
  { start: "includeCurrent" },
  { repo: "acme/web/issues" },
  { repo: "https://github.com/acme/web" },
  { repo: "gitlab.com/acme/web" },
  { authors: "everyone" },
  { authors: "user" },
  { authors: "user", authorLogin: "" },
  { authors: "user", authorLogin: `@${NAMED}` },
  { authors: "user", authorLogin: ` ${NAMED}` },
  { authors: "user", authorLogin: "-ada" },
  { authors: "user", authorLogin: "a".repeat(40) },
  { authors: "user", authorLogin: "https://github.com/ada" },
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
    ...UNSAFE.map((change) => ({ ...base, ...change })),
    {
      ...base,
      link: `https://github.com/acme/web/issues/${NUMBER}#issuecomment-1`,
    },
    { ...base, commentId: 101 },
    { ...base, afterCommentId: "101" },
    { ...base, event: "closed" },
    { ...base, authorAccountId: NAMED_ID },
    { ...base, issueNodeId: NODE },
    { ...base, cursor: { issueCommentIds: [] } },
    { ...base, seen: [101] },
    { ...base, frequency: "daily" },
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
          command as unknown as GithubIssueCommentWatchCreate,
          () => {},
        ),
      () =>
        previewWatchCreate(command as unknown as GithubIssueCommentWatchCreate),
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
    { ...TOOL_CREATE, event: "closed" },
    { ...TOOL_CREATE, authorAccountId: NAMED_ID },
    { ...TOOL_CREATE, issueNodeId: NODE },
    { ...TOOL_CREATE, link: `https://github.com/acme/web/issues/${NUMBER}` },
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

it("a proposal reads the account and issue and, for one user, that username; never a comment, and comments before approval are the quiet baseline", async () => {
  const card = await propose(TOOL_NAMED);
  expect(calls).toEqual(["/user", ISSUE, USER]);
  expect(card.body).toMatchObject({
    settings: {
      source: {
        kind: "githubIssueComment",
        repo: "acme/web",
        number: NUMBER,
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
    issueCommentIds: [101, 102, 103, 104, 105, 106],
  });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.definition).toMatchObject({
    issueNodeId: NODE,
    authorAccountId: NAMED_ID,
    frequency: "once",
  });
});

it("a bots proposal reads only the account and issue", async () => {
  const card = await propose();
  expect(calls).toEqual(["/user", ISSUE]);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(ALL_EXECUTION);
});

it("a proposal whose caller is archived during the issue read, its final await for bots, makes no card", async () => {
  onPath = (path) => {
    if (path === ISSUE) sessionStore.setArchived(caller, true);
  };
  await expect(
    manage!.execute({ request: TOOL_CREATE }, ctx()),
  ).rejects.toThrow("can't use Watch tools");
  expect(calls).toEqual(["/user", ISSUE]);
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
    expect(calls).toEqual(["/user", ISSUE, USER]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced issue", () => void (issue.nodeId = "I_kwDOReplaced")],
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
    expect(calls).not.toContain(LIST);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("an issue closed between proposal and approval still creates", async () => {
  const card = await propose();
  issue.state = "CLOSED";
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(ALL_EXECUTION);
  expect(only().state).toBe("active");
});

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
  ["the issue read", 2],
  ["the username read", 3],
  ["the comment list", 4],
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
    if (path === LIST)
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  const error = await create({ expiresAtMs });
  expect(error).toMatchObject({
    message: expect.stringContaining("expiry has passed"),
  });
  expect(calls).toEqual(ALL_EXECUTION);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each([
  [
    "its issue pin missing",
    (binding: Record<string, unknown>) => delete binding.issueNodeId,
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
    "the source of a pull request comment Watch",
    (binding: Record<string, unknown>) =>
      void ((binding.source as Record<string, unknown>).kind =
        "githubPullRequestComment"),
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

it("watch_read lists the issue, never the filter, username, account, node ID or seen comments; the detail shows the filter as entered", async () => {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: {
          kind: "githubIssueComment",
          repo: "acme/web",
          number: NUMBER,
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
  named = { login: NAMED, databaseId: 9_002 };
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  expectNoPrivateValues(card.body, PRIVATE);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).not.toContain(USER);
  expect(calls).not.toContain(LIST);
  expect(only()).toMatchObject({
    state: "active",
    definition: { authorAccountId: NAMED_ID },
    progress: { cursor: { issueCommentIds: [101, 102, 103, 104, 105] } },
  });
});

it.each([
  [
    "its author pin missing",
    (d: Record<string, unknown>): void => {
      delete d.authorAccountId;
    },
  ],
  [
    "its issue pin missing",
    (d: Record<string, unknown>): void => {
      delete d.issueNodeId;
    },
  ],
  [
    "a GraphQL-unsafe issue number",
    (d: Record<string, unknown>): void => {
      (d.source as Record<string, unknown>).number = 2_147_483_648;
    },
  ],
] as const)(
  "an agent resume of a one-user Watch restored with %s is refused at proposal: no card and no read",
  async (_name, damage) => {
    expect(await create(NAMED_FIELDS)).toBeUndefined();
    const { id } = only();
    await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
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

it("an edit changes only the settings: the filter, username and seen set stay as created", async () => {
  expect(await create(NAMED_FIELDS)).toBeUndefined();
  const { id, version } = only();
  const card = await propose({
    operation: "update",
    id,
    version,
    edit: { name: "Renamed", frequency: "once" },
  });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual([]);
  expect(only()).toMatchObject({
    definition: {
      name: "Renamed",
      frequency: "once",
      source: { authors: "user", authorLogin: NAMED },
      authorAccountId: NAMED_ID,
    },
    progress: { cursor: { issueCommentIds: [101, 102, 103, 104, 105] } },
  });
});

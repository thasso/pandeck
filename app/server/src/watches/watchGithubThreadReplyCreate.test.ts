/**
 * Creating a GitHub review discussion Watch (`docs/watches.md`): exact
 * locators refused before any request, by hand on the open session's own
 * connection, and by an agent through a card that pins the account and the
 * pull request while execution reads the reply baseline. A stubbed GitHub
 * REST API on the local PAT route; no live GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubThreadReplyCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubReviewThreadReplyWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubThreadReplyWatch, watchStore } from "../db/watchStore.ts";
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

const TOKEN = "fake-github-thread-create-0001";
const NODE = "PR_kwDOThreadCreate7";
const SENTINEL = "SENTINEL-THREAD-CREATE-TEXT";
const PULL_URL = "https://api.github.com/repos/acme/web/pulls/7";
const [read, manage] = watchTools;
/** What no summary, card or read may show of a discussion Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "pullRequestNodeId",
    "cursor",
    "replies",
  ],
  texts: [NODE, TOKEN, SENTINEL, "local-pat"],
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
let commentList: Array<Record<string, unknown>>;
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;

const fields = {
  kind: "create",
  source: "githubReviewThreadReply",
  name: "  Discussion   watch ",
  repo: "acme/web",
  number: 7,
  rootCommentId: 51,
  start: "now",
  prompt: "Answer the reviewer.",
  frequency: "once",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubReviewThreadReply",
  name: "Replies on the parser comment",
  repo: "acme/web",
  number: 7,
  rootCommentId: 51,
  prompt: "Answer the reviewer.",
  frequency: "continuous",
} as const;

/** A comment as GitHub lists it; `parent` makes it a reply. */
function comment(
  id: number,
  parent?: number,
  by: number | null = 1000 + id,
): Record<string, unknown> {
  return {
    id,
    user: by === null ? null : { id: by, login: SENTINEL },
    body: SENTINEL,
    path: SENTINEL,
    diff_hunk: SENTINEL,
    created_at: "2026-12-18T20:51:42Z",
    html_url: SENTINEL,
    pull_request_url: PULL_URL,
    ...(parent !== undefined ? { in_reply_to_id: parent } : {}),
  };
}

/** One numbered page of a list, GitHub's 100 per page. */
const page = (list: unknown[], query: URLSearchParams) => {
  const number = Number(query.get("page"));
  return list.slice((number - 1) * 100, number * 100);
};

function session() {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub discussion session",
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
  // Root 51 with an existing reply 90, an own reply 91 and an unknown
  // author's 92; root 52 with its own reply 93.
  commentList = [
    comment(51),
    comment(90, 51),
    comment(91, 51, 42),
    comment(92, 51, null),
    comment(52),
    comment(93, 52),
  ];
  onPath = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const path = url.pathname;
      calls.push(path.endsWith("/comments") ? `${path}${url.search}` : path);
      const custom = await onPath?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === "/repos/acme/web/pulls/7")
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
      if (path === "/repos/acme/web/pulls/7/comments")
        return Response.json(page(commentList, url.searchParams));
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

const COMMENTS = "/repos/acme/web/pulls/7/comments?per_page=100&page=1";
const EXECUTION = [
  "/user",
  "/repos/acme/web/pulls/7",
  COMMENTS,
  "/repos/acme/web/pulls/7",
];

async function create(
  command: Partial<GithubReviewThreadReplyWatchCreate> = {},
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
  toolCallId: "github-thread-watch-call",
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
  if (!isGithubThreadReplyWatch(row))
    throw new Error("Expected a discussion Watch");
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

it("creates on the open session from a confirmed baseline of every direct reply, owing nothing; the next check waits an interval", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.definition).toEqual({
    name: "Discussion watch",
    source: {
      kind: "githubReviewThreadReply",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Answer the reviewer." },
    frequency: "once",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: NODE,
  });
  // Own and unknown authors alike; another discussion's reply never.
  expect(row.progress.cursor).toEqual({ replies: [90, 91, 92] });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(watchStore.summary(row.id)).toMatchObject({
    source: {
      kind: "githubReviewThreadReply",
      repo: "acme/web",
      number: 7,
      rootCommentId: 51,
    },
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubReviewThreadReply",
    repo: "acme/web",
    number: 7,
    rootCommentId: 51,
    start: { kind: "now" },
  });
  expect(JSON.stringify(sent)).not.toMatch(/PR_kwDO|octo|local-pat|SENTINEL/i);
  expectNoPrivateValues(
    [watchStore.summary(row.id), watchStore.list(), sent],
    PRIVATE,
  );
});

it("a discussion without replies starts from an empty set", async () => {
  commentList = [comment(51)];
  expect(await create()).toBeUndefined();
  expect(only().progress.cursor).toEqual({ replies: [] });
});

it("confirms each full page of a longer list once before trusting the baseline", async () => {
  commentList = [
    comment(51),
    ...Array.from({ length: 149 }, (_, index) => comment(index + 100, 51)),
  ];
  expect(await create()).toBeUndefined();
  expect(calls).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    COMMENTS,
    "/repos/acme/web/pulls/7/comments?per_page=100&page=2",
    COMMENTS,
    "/repos/acme/web/pulls/7",
  ]);
  expect(
    (only().progress.cursor as { replies: number[] }).replies,
  ).toHaveLength(149);
});

it("refuses a reply's link without adopting the comment it replies to", async () => {
  const error = await create({ rootCommentId: 90 });
  expect(error).toMatchObject({
    message: expect.stringContaining("That comment is a reply"),
  });
  expect(calls).toEqual(EXECUTION.slice(0, 3));
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses a comment the pull request doesn't show", async () => {
  const error = await create({ rootCommentId: 77 });
  expect(error).toMatchObject({
    message: expect.stringContaining("doesn't show that comment"),
  });
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses a list over 999 comments with its own size text", async () => {
  commentList = Array.from({ length: 1000 }, (_, index) => comment(index + 1));
  const error = await create({ rootCommentId: 1 });
  expect(error).toMatchObject({
    message: expect.stringMatching(/comment/i),
  });
  expect(error).not.toMatchObject({
    message: expect.stringContaining("more replies"),
  });
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each(["closed", "merged"] as const)(
  "refuses a %s pull request after its read, never reading the comments",
  async (state) => {
    pr.state = state;
    const error = await create();
    expect(error).toMatchObject({
      message: expect.stringContaining("isn't open"),
    });
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses a pull request closed or replaced during the comment read", async () => {
  onPath = (path) => {
    if (path.endsWith("/comments")) pr.state = "closed";
  };
  expect(await create({}, "closed")).toMatchObject({
    message: expect.stringContaining("isn't open"),
  });
  expect(calls).toEqual(EXECUTION);
  pr.state = "open";
  onPath = (path) => {
    if (path.endsWith("/comments")) pr.nodeId = "PR_kwDOReplaced";
  };
  expect(await create({}, "replaced")).toBeDefined();
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses an inconsistent comment list, with nothing written and no upstream text", async () => {
  commentList = [comment(51), comment(90, 51), comment(90, 51)];
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("incomplete or inconsistent"),
  });
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(watchStore.forSession(caller)).toEqual([]);
});

const UNSAFE: Array<Record<string, unknown>> = [
  { rootCommentId: 0 },
  { rootCommentId: -51 },
  { rootCommentId: 51.5 },
  { rootCommentId: "51" },
  { rootCommentId: Number.MAX_SAFE_INTEGER + 1 },
  { number: 1_000_000_000_000 },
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
    { ...base, event: "submitted" },
    { ...base, sha: "a1".repeat(20) },
    { ...base, actorUserId: "U123" },
    { ...base, authorAccountId: "x" },
    { ...base, issueKey: "PA-7" },
    { ...base, pullRequestNodeId: NODE },
    { ...base, cursor: { replies: [] } },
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
          command as unknown as GithubReviewThreadReplyWatchCreate,
          () => {},
        ),
      () =>
        previewWatchCreate(
          command as unknown as GithubReviewThreadReplyWatchCreate,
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
  expect(validateClientMessage({ ...msg, command: base })).toMatchObject({
    ok: true,
  });
  expect(
    validateClientMessage({
      ...msg,
      command: { ...base, number: 999_999_999_999 },
    }),
  ).toMatchObject({ ok: true });
  expect(watchStore.list()).toEqual([]);
  await saveWatchCreate(
    {
      ...base,
      expiresAtMs: Date.now() + 3_600_000,
    } as GithubReviewThreadReplyWatchCreate,
    () => {},
  );
  expect(calls).toEqual(EXECUTION);
});

it("the published watch_manage schema refuses what the runtime refuses, and start may be omitted", async () => {
  const valid = [
    TOOL_CREATE,
    { ...TOOL_CREATE, start: "now" },
    { ...TOOL_CREATE, number: 999_999_999_999 },
    { ...TOOL_CREATE, rootCommentId: Number.MAX_SAFE_INTEGER },
  ];
  const invalid = [
    ...UNSAFE.map((change) => ({ ...TOOL_CREATE, ...change })),
    { ...TOOL_CREATE, event: "submitted" },
    { ...TOOL_CREATE, sha: "a1".repeat(20) },
    { ...TOOL_CREATE, issueKey: "PA-7" },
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

it("a proposal reads only the account and pull request; a reply posted before approval joins the execution baseline", async () => {
  // Even a reply's ID is only requested until execution reads the list.
  const card = await propose();
  expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  expect(card.body).toMatchObject({
    settings: {
      source: {
        kind: "githubReviewThreadReply",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
        start: { kind: "now" },
      },
    },
  });
  expectNoPrivateValues(card.body, PRIVATE);
  commentList = [...commentList, comment(11, 51)];
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.progress.cursor).toEqual({ replies: [11, 90, 91, 92] });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.definition.pullRequestNodeId).toBe(NODE);
});

it("an approved create for a reply's ID fails at execution and writes nothing", async () => {
  const card = await propose({ ...TOOL_CREATE, rootCommentId: 90 });
  expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  const result = await approve(card);
  expect(result.card.status).toBe("failed");
  expect(approvalForId(card.id)?.error).toContain("That comment is a reply");
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("a session grant executes the create with the same reads and baseline", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  expect(only().progress.cursor).toEqual({ replies: [90, 91, 92] });
});

it.each([
  ["the account read", 1],
  ["the pull request read", 2],
  ["the first comment page", 3],
  ["the second comment page", 4],
  ["the page confirmation", 5],
])(
  "a granted create whose grant is revoked during %s sends nothing after it and keeps the revocation reason",
  async (_name, cut) => {
    grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    calls = [];
    commentList = [
      comment(51),
      ...Array.from({ length: 149 }, (_, index) => comment(index + 100, 51)),
    ];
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
  ["the pull request read", 2],
  ["the first comment page", 3],
  ["the second comment page", 4],
  ["the page confirmation", 5],
])(
  "a manual create whose view moves away during %s sends nothing after it",
  async (_name, cut) => {
    const other = session();
    commentList = [
      comment(51),
      ...Array.from({ length: 100 }, (_, index) => comment(index + 100, 51)),
    ];
    onPath = () => {
      if (calls.length === cut)
        vi.mocked(connection.viewingSessionId).mockReturnValue(other);
    };
    expect(await create()).toBeDefined();
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
  },
);

it("refuses a fifth concurrent create while four hold the shared slots", async () => {
  const gates: Array<() => void> = [];
  onPath = (path) =>
    path === "/user"
      ? new Promise<Response>((resolve) => {
          gates.push(() => resolve(Response.json({ ...user, bio: SENTINEL })));
        })
      : undefined;
  const pending = [1, 2, 3, 4].map((n) => create({}, `slot-${n}`));
  await vi.waitFor(() => expect(gates).toHaveLength(4));
  const refused = await create({}, "slot-5");
  expect(refused).toMatchObject({
    message: expect.stringContaining("Too many Watches"),
  });
  onPath = undefined;
  for (const open of gates) open();
  await Promise.all(pending);
  expect(watchStore.forSession(caller)).toHaveLength(4);
});

it("a create whose expiry passes during the comment read writes nothing", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const real = Date.now.bind(Date);
  onPath = (path) => {
    if (path.endsWith("/comments"))
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  const error = await create({ expiresAtMs });
  expect(error).toMatchObject({
    message: expect.stringContaining("expiry has passed"),
  });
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
    const result = await approve(card);
    updateGithubSettings({ enabled: true });
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(SENTINEL);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each([
  [
    "missing",
    (binding: Record<string, unknown>) => delete binding.pullRequestNodeId,
  ],
  [
    "joined by a foreign field",
    (binding: Record<string, unknown>) => void (binding.repositoryId = 9),
  ],
  [
    "for another original comment",
    (binding: Record<string, unknown>) =>
      void ((binding.source as Record<string, unknown>).rootCommentId = 52),
  ],
  [
    "for a string comment ID",
    (binding: Record<string, unknown>) =>
      void ((binding.source as Record<string, unknown>).rootCommentId = "51"),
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

it("watch_read lists the discussion, never the account, node ID or seen replies", async () => {
  expect(await create()).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: {
          kind: "githubReviewThreadReply",
          repo: "acme/web",
          number: 7,
          rootCommentId: 51,
        },
      },
    ],
  });
  const detail = await read!.execute({ id: only().id }, ctx());
  expectNoPrivateValues([listed.details, detail.details], PRIVATE);
});

it.each([
  [
    "its account binding missing",
    (d: Record<string, unknown>) => delete d.authority,
  ],
  [
    "its pull request pin missing",
    (d: Record<string, unknown>) => delete d.pullRequestNodeId,
  ],
  [
    "an unsafe original comment",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).rootCommentId = 0),
  ],
  [
    "a review event",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).event = "submitted"),
  ],
])(
  "an agent resume of a discussion Watch restored with %s is refused before any read and stays paused",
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

it("an agent resume proves the Watch's own account again", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  const card = await propose({
    operation: "resume",
    id,
    version: only().version,
  });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(["/user"]);
  expect(only().state).toBe("active");
});

/** Rewrite the saved definition and progress directly, as a restore would. */
function rewriteSaved(
  id: string,
  edit: (
    definition: Record<string, unknown>,
    progress: Record<string, unknown>,
  ) => void,
) {
  const saved = watchStore.get(id)!;
  const definition = structuredClone(saved.definition) as unknown as Record<
    string,
    unknown
  >;
  const progress = structuredClone(saved.progress) as unknown as Record<
    string,
    unknown
  >;
  edit(definition, progress);
  getDb()
    .prepare(
      "UPDATE session_watches SET definition_json = ?, progress_json = ? WHERE id = ?",
    )
    .run(JSON.stringify(definition), JSON.stringify(progress), id);
  closeDb();
}

/** A paused discussion Watch with an agent resume card already proposed. */
async function pausedWithResumeCard() {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  const card = await propose({
    operation: "resume",
    id,
    version: only().version,
  });
  return { id, card };
}

it.each([
  ["the original comment's ID in its set", { replies: [51] }],
  ["descending IDs", { replies: [92, 90] }],
  ["closing without an owed match", { replies: [90], closing: "closed" }],
  ["no set", null],
])(
  "an agent resume whose saved cursor was restored with %s after the proposal is refused before any read and stays paused",
  async (_name, cursor) => {
    const { id, card } = await pausedWithResumeCard();
    rewriteSaved(id, (_definition, progress) => {
      progress.cursor = cursor;
    });
    calls = [];
    const outcome = await approve(card);
    expect(calls).toEqual([]);
    expect(outcome.card.status).toBe("failed");
    expect(only().state).toBe("paused");
  },
);

it("an agent resume whose owed batch was restored with an unbindable ID is refused before any read", async () => {
  const { id, card } = await pausedWithResumeCard();
  rewriteSaved(id, (_definition, progress) => {
    progress.cursor = { replies: [90, 91, 92, 95] };
    progress.lastMatch = { id: {}, count: 1, matchedAtMs: Date.now() };
    progress.delivery = { state: "pending", atMs: Date.now() };
  });
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual([]);
  expect(only().state).toBe("paused");
});

it("an agent resume keeps a paused Watch's valid final owed match and an empty set resumes too", async () => {
  const { id, card } = await pausedWithResumeCard();
  const createdAtMs = Date.UTC(2026, 11, 18, 20, 51, 42);
  rewriteSaved(id, (_definition, progress) => {
    progress.cursor = { replies: [90, 91, 92, 95], closing: "merged" };
    progress.lastMatch = {
      id: randomUUID(),
      count: 1,
      matchedAtMs: Date.now(),
      threadReplies: [
        {
          kind: "githubReviewThreadReply",
          repo: "acme/web",
          number: 7,
          rootCommentId: 51,
          replyId: 95,
          createdAtMs,
        },
      ],
    };
    progress.delivery = { state: "pending", atMs: Date.now() };
  });
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls[0]).toBe("/user");
  expect(only().state).toBe("active");
  expect(only().progress.cursor).toEqual({
    replies: [90, 91, 92, 95],
    closing: "merged",
  });

  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  rewriteSaved(id, (_definition, progress) => {
    progress.cursor = { replies: [] };
    delete progress.lastMatch;
    delete progress.delivery;
  });
  const again = await propose({
    operation: "resume",
    id,
    version: only().version,
  });
  calls = [];
  expect((await approve(again)).card.status).toBe("executed");
  expect(calls).toEqual(["/user"]);
});

const NESTED: Array<[string, (d: Record<string, unknown>) => void]> = [
  [
    "repo",
    (d) =>
      void ((d.source as Record<string, unknown>).repo = { token: SENTINEL }),
  ],
  [
    "number",
    (d) =>
      void ((d.source as Record<string, unknown>).number = { token: SENTINEL }),
  ],
  [
    "rootCommentId",
    (d) =>
      void ((d.source as Record<string, unknown>).rootCommentId = {
        token: SENTINEL,
      }),
  ],
  [
    "source key",
    (d) =>
      void ((d.source as Record<string, unknown>).extra = { token: SENTINEL }),
  ],
  ["name", (d) => void (d.name = { token: SENTINEL })],
  [
    "prompt",
    (d) =>
      void ((d.reaction as Record<string, unknown>).prompt = {
        token: SENTINEL,
      }),
  ],
  ["frequency", (d) => void (d.frequency = { token: SENTINEL })],
  ["expiry", (d) => void (d.expiresAtMs = { token: SENTINEL })],
];

it.each(NESTED)(
  "a Watch restored with a nested %s shows only rebuilt scalars to watch_read and its cards, stays pausable and removable, and refuses an edit",
  async (_name, damage) => {
    expect(await create()).toBeUndefined();
    const saved = only();
    rewriteSaved(saved.id, (definition) => damage(definition));
    calls = [];
    const listed = await read!.execute({}, ctx());
    const detail = await read!.execute({ id: saved.id }, ctx());
    const pause = await propose({
      operation: "pause",
      id: saved.id,
      version: saved.version,
    });
    const shown = JSON.stringify([listed, detail, pause.body]);
    expect(shown).not.toContain(SENTINEL);
    expect(shown).not.toContain("token");
    expect(shown).not.toContain("extra");
    await expect(
      manage!.execute(
        {
          request: {
            operation: "update",
            id: saved.id,
            version: saved.version,
            edit: { name: "Renamed" },
          },
        },
        ctx(),
      ),
    ).rejects.toThrow("saved progress");
    expect((await approve(pause)).card.status).toBe("executed");
    expect(only().state).toBe("paused");
    const remove = await propose({
      operation: "delete",
      id: saved.id,
      version: only().version,
    });
    expect(JSON.stringify(remove.body)).not.toContain(SENTINEL);
    expect((await approve(remove)).card.status).toBe("executed");
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(calls).toEqual([]);
  },
);

const BAD_EXPIRIES: Array<[string, unknown]> = [
  ["an object without toString", { toString: null }],
  ["an array of one such object", [{ toString: false }]],
  ["an empty array", []],
  ["a number array", [1]],
  ["null", null],
  ["false", false],
  ["a numeric string", "1"],
  ["an empty object", {}],
  ["a negative time", -1],
];

it.each(BAD_EXPIRIES)(
  "a Watch restored with %s as its expiry reads as active without it, stays pausable and removable, and is never resumed",
  async (_name, expiry) => {
    expect(await create()).toBeUndefined();
    const saved = only();
    rewriteSaved(saved.id, (definition) => {
      definition.expiresAtMs = expiry;
    });
    calls = [];
    const listed = await read!.execute({}, ctx());
    const detail = await read!.execute({ id: saved.id }, ctx());
    expect(listed.details).toMatchObject({ watches: [{ state: "active" }] });
    expect(detail.details).toMatchObject({ state: "active" });
    expect(JSON.stringify([listed.details, detail.details])).not.toContain(
      "expiresAtMs",
    );
    const pause = await propose({
      operation: "pause",
      id: saved.id,
      version: saved.version,
    });
    expect(JSON.stringify(pause.body)).not.toContain("expiresAtMs");
    expect((await approve(pause)).card.status).toBe("executed");
    expect(only().state).toBe("paused");
    const resume = await propose({
      operation: "resume",
      id: saved.id,
      version: only().version,
    });
    expect((await approve(resume)).card.status).toBe("failed");
    expect(only().state).toBe("paused");
    expect(only().definition.expiresAtMs).toEqual(expiry);
    const remove = await propose({
      operation: "delete",
      id: saved.id,
      version: only().version,
    });
    expect((await approve(remove)).card.status).toBe("executed");
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(calls).toEqual([]);
  },
);

it("a valid saved expiry still reads: past as expired, future as active with its instant", async () => {
  expect(await create()).toBeUndefined();
  const saved = only();
  const future = Date.now() + 3_600_000;
  rewriteSaved(saved.id, (definition) => {
    definition.expiresAtMs = future;
  });
  expect((await read!.execute({ id: saved.id }, ctx())).details).toMatchObject({
    state: "active",
    expiresAtMs: future,
  });
  rewriteSaved(saved.id, (definition) => {
    definition.expiresAtMs = Date.now() - 1000;
  });
  expect((await read!.execute({}, ctx())).details).toMatchObject({
    watches: [{ state: "expired" }],
  });
});

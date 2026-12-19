/**
 * Creating a GitHub pull request review Watch (`docs/watches.md`): exact
 * locators refused before any request, by hand on the open session's own
 * connection, and by an agent through a card that pins the account and the
 * pull request while execution reads the review baseline. A stubbed GitHub
 * REST API on the local PAT route; no live GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubReviewCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubReviewWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubReviewWatch, watchStore } from "../db/watchStore.ts";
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

const TOKEN = "fake-github-review-create-0001";
const NODE = "PR_kwDOReviewCreate7";
const SENTINEL = "SENTINEL-REVIEW-CREATE-TEXT";
const [read, manage] = watchTools;
/** What no summary, card or read may show of a review Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "pullRequestNodeId",
    "cursor",
    "submitted",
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
let reviewList: Array<Record<string, unknown>>;
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;

const fields = {
  kind: "create",
  source: "githubPullRequestReview",
  name: "  Review   watch ",
  repo: "acme/web",
  number: 7,
  event: "approved",
  start: "now",
  prompt: "Merge once approved.",
  frequency: "once",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubPullRequestReview",
  name: "Changes requested",
  repo: "acme/web",
  number: 7,
  event: "changesRequested",
  prompt: "Address the requested changes.",
  frequency: "continuous",
} as const;

function review(
  id: number,
  state: string,
  by = 1000 + id,
): Record<string, unknown> {
  return {
    id,
    user: { id: by, login: SENTINEL },
    body: SENTINEL,
    state,
    html_url: SENTINEL,
    pull_request_url: "https://api.github.com/repos/acme/web/pulls/7",
    ...(state === "PENDING" ? {} : { submitted_at: "2026-12-18T20:51:42Z" }),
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
    title: "GitHub review session",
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
  reviewList = [
    review(90, "APPROVED"),
    review(91, "COMMENTED", 42),
    review(7, "PENDING"),
  ];
  onPath = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const path = url.pathname;
      calls.push(path.endsWith("/reviews") ? `${path}${url.search}` : path);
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
      if (path === "/repos/acme/web/pulls/7/reviews")
        return Response.json(page(reviewList, url.searchParams));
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

const REVIEWS = "/repos/acme/web/pulls/7/reviews?per_page=100&page=1";
const EXECUTION = [
  "/user",
  "/repos/acme/web/pulls/7",
  REVIEWS,
  "/repos/acme/web/pulls/7",
];

async function create(
  command: Partial<GithubReviewWatchCreate> = {},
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
  toolCallId: "github-review-watch-call",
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
  if (!isGithubReviewWatch(row)) throw new Error("Expected a review Watch");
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

it("creates on the open session from a confirmed baseline of every submitted review, owing nothing; the next check waits an interval", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.definition).toEqual({
    name: "Review watch",
    source: {
      kind: "githubPullRequestReview",
      repo: "acme/web",
      number: 7,
      event: "approved",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Merge once approved." },
    frequency: "once",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: NODE,
  });
  // Own and others' submissions alike; the draft isn't submitted yet.
  expect(row.progress.cursor).toEqual({ submitted: [90, 91] });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.progress.delivery).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(watchStore.summary(row.id)).toMatchObject({
    source: { kind: "githubPullRequestReview", repo: "acme/web", number: 7 },
  });
  expect(JSON.stringify(sent)).not.toMatch(/PR_kwDO|octo|local-pat|SENTINEL/i);
  expectNoPrivateValues(
    [watchStore.summary(row.id), watchStore.list(), sent],
    PRIVATE,
  );
});

it("confirms each full page of a longer list once before trusting the baseline", async () => {
  reviewList = Array.from({ length: 150 }, (_, index) =>
    review(index + 1, "COMMENTED"),
  );
  expect(await create()).toBeUndefined();
  expect(calls).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    REVIEWS,
    "/repos/acme/web/pulls/7/reviews?per_page=100&page=2",
    REVIEWS,
    "/repos/acme/web/pulls/7",
  ]);
  expect(
    (only().progress.cursor as { submitted: number[] }).submitted,
  ).toHaveLength(150);
});

it.each(["closed", "merged"] as const)(
  "refuses a %s pull request after one read, with nothing written",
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

it("refuses a pull request closed by the confirmation after the review read", async () => {
  onPath = (path) => {
    if (path.endsWith("/reviews")) pr.state = "closed";
  };
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("isn't open"),
  });
  expect(calls).toEqual(EXECUTION);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses a pull request replaced under the same number during the review read", async () => {
  onPath = (path) => {
    if (path.endsWith("/reviews")) pr.nodeId = "PR_kwDOReplaced";
  };
  expect(await create()).toBeDefined();
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses an incomplete review list, with nothing written and no upstream text", async () => {
  reviewList = [review(5, "APPROVED"), review(5, "APPROVED")];
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("incomplete or inconsistent"),
  });
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses malformed, mixed or unsafe creates before any request", async () => {
  const msg = { type: "changeWatch", requestId: "r" };
  const base = { ...fields, sessionId: caller };
  const { start: _start, ...noStart } = base;
  for (const bad of [
    noStart,
    { ...base, start: "includeCurrent" },
    { ...base, event: "merged" },
    { ...base, event: "commented" },
    { ...base, repo: "acme/web/pulls" },
    { ...base, number: 0 },
    { ...base, number: "7" },
    { ...base, sha: "a1".repeat(20) },
    { ...base, nodeId: NODE },
    { ...base, cursor: { submitted: [] } },
    { ...base, issueKey: "PA-7" },
  ])
    expect([bad, validateClientMessage({ ...msg, command: bad })]).toEqual([
      bad,
      expect.objectContaining({ ok: false }),
    ]);
  expect(validateClientMessage({ ...msg, command: base })).toMatchObject({
    ok: true,
  });
  for (const bad of [
    { start: "includeCurrent" },
    { event: "dismissed" },
    { repo: "acme/.." },
    { number: -1 },
  ])
    await expect(
      saveWatchCreate(
        { ...base, ...bad } as unknown as GithubReviewWatchCreate,
        () => {},
      ),
    ).rejects.toThrow();
  expect(calls).toEqual([]);
});

it("refuses creation for a session the connection isn't viewing, and fences a view change during the review read", async () => {
  const other = session();
  const offView = await create({ sessionId: other }, "off-view");
  expect(offView).toMatchObject({
    message: expect.stringContaining("Open the session"),
  });
  expect(calls).toEqual([]);
  onPath = (path) => {
    if (path.endsWith("/reviews"))
      vi.mocked(connection.viewingSessionId).mockReturnValue(other);
  };
  const fenced = await create({}, "fenced");
  expect(fenced).toMatchObject({
    message: expect.stringContaining("Open this session again"),
  });
  expect(watchStore.list()).toEqual([]);
});

it("refuses a create whose expiry passes during the reads", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const real = Date.now.bind(Date);
  onPath = (path) => {
    if (path.endsWith("/reviews"))
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  const error = await create({ expiresAtMs });
  expect(error).toMatchObject({
    message: expect.stringContaining("expiry has passed"),
  });
  expect(watchStore.forSession(caller)).toEqual([]);
});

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

it("refuses tool requests with mixed fields or another start before any request", async () => {
  for (const request of [
    { ...TOOL_CREATE, start: "includeCurrent" },
    { ...TOOL_CREATE, event: "merged" },
    { ...TOOL_CREATE, sha: "a1".repeat(20) },
    { ...TOOL_CREATE, issueKey: "PA-7" },
    { ...TOOL_CREATE, pullRequestNodeId: NODE },
    { ...TOOL_CREATE, repo: "acme" },
  ])
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it("the published watch_manage schema takes exactly the review events and start now, as the runtime does", async () => {
  for (const [request, valid] of [
    [TOOL_CREATE, true],
    [{ ...TOOL_CREATE, start: "now" }, true],
    [{ ...TOOL_CREATE, event: "submitted" }, true],
    [{ ...TOOL_CREATE, event: "approved" }, true],
    [{ ...TOOL_CREATE, start: "includeCurrent" }, false],
    [{ ...TOOL_CREATE, event: "merged" }, false],
    [{ ...TOOL_CREATE, event: "commented" }, false],
  ] as const) {
    expect([request, Value.Check(manage!.parameters, { request })]).toEqual([
      request,
      valid,
    ]);
    if (!valid)
      await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  }
  expect(
    calls.filter(
      (path) => path.endsWith("/reviews") || path.includes("reviews?"),
    ),
  ).toEqual([]);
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

it("a proposal reads only the account and pull request; a review submitted before approval joins the execution baseline", async () => {
  const card = await propose();
  expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  expect(card.body).toMatchObject({
    settings: {
      source: {
        kind: "githubPullRequestReview",
        event: "changesRequested",
        start: { kind: "now" },
      },
    },
  });
  expectNoPrivateValues(card.body, PRIVATE);
  reviewList = [...reviewList, review(11, "CHANGES_REQUESTED")];
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  const row = only();
  expect(row.progress.cursor).toEqual({ submitted: [11, 90, 91] });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.definition.pullRequestNodeId).toBe(NODE);
});

it("a session grant executes the create with the same reads and baseline", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(calls).toEqual(EXECUTION);
  expect(only().progress.cursor).toEqual({ submitted: [90, 91] });
});

it("a grant revoked during the review read writes nothing", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  onPath = (path) => {
    if (path.endsWith("/reviews")) revokeApprovalGrant(caller, "watch:create");
  };
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)).toMatchObject({
    status: "failed",
    error: expect.stringContaining("revoked"),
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
    "empty",
    (binding: Record<string, unknown>) => void (binding.pullRequestNodeId = ""),
  ],
  [
    "joined by a foreign field",
    (binding: Record<string, unknown>) => void (binding.repositoryId = 9),
  ],
  [
    "for another event",
    (binding: Record<string, unknown>) =>
      void ((binding.source as Record<string, unknown>).event = "approved"),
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

it("a restored create keeps its pin: a replaced pull request is refused, the reviewed one executes", async () => {
  const replaced = await propose();
  restore(replaced, () => {});
  pr.nodeId = "PR_kwDOReplaced";
  expect((await approve(replaced)).card.status).toBe("failed");
  expect(watchStore.forSession(caller)).toEqual([]);
  pr.nodeId = NODE;
  const card = await propose();
  restore(card, (binding) => {
    binding.source = Object.fromEntries(
      Object.entries(binding.source as object).reverse(),
    );
  });
  expect((await approve(card)).card.status).toBe("executed");
  expect(only().definition.pullRequestNodeId).toBe(NODE);
});

it("watch_read lists the pull request and event, never the account, node ID or cursor", async () => {
  expect(await create()).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: {
          kind: "githubPullRequestReview",
          repo: "acme/web",
          number: 7,
          event: "approved",
        },
      },
    ],
  });
  const detail = await read!.execute({ id: only().id }, ctx());
  expectNoPrivateValues([listed.details, detail.details], PRIVATE);
});

it("the published review schema refuses what the runtime refuses: a link, a dot segment or an unsafe number", async () => {
  const valid = [
    TOOL_CREATE,
    { ...TOOL_CREATE, repo: "a/b" },
    { ...TOOL_CREATE, repo: "acme/.github" },
    { ...TOOL_CREATE, repo: "acme/..web" },
    { ...TOOL_CREATE, repo: `${"o".repeat(39)}/${"r".repeat(100)}` },
    { ...TOOL_CREATE, number: Number.MAX_SAFE_INTEGER },
  ];
  const invalid = [
    { ...TOOL_CREATE, repo: "https://github.com/acme/web" },
    { ...TOOL_CREATE, repo: "github.com/acme/web" },
    { ...TOOL_CREATE, repo: "acme/web/pulls" },
    { ...TOOL_CREATE, repo: "acme/." },
    { ...TOOL_CREATE, repo: "acme/.." },
    { ...TOOL_CREATE, repo: "-acme/web" },
    { ...TOOL_CREATE, repo: " acme/web" },
    { ...TOOL_CREATE, repo: "acme/web?x" },
    { ...TOOL_CREATE, number: Number.MAX_SAFE_INTEGER + 1 },
    { ...TOOL_CREATE, number: 2 ** 60 },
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
  // The other GitHub variants keep their published shape.
  for (const source of ["githubPullRequestState", "githubCi"])
    expect(
      Value.Check(manage!.parameters, {
        request: {
          ...TOOL_CREATE,
          source,
          event: source === "githubCi" ? "failed" : "merged",
          repo: "acme/web/pulls",
          number: Number.MAX_SAFE_INTEGER + 1,
        },
      }),
    ).toBe(true);
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it("a direct review create takes exactly its own keys and locator, refusing a foreign or mixed field before any request", async () => {
  const base = { ...fields, sessionId: caller };
  const { start: _start, ...noStart } = base;
  const bad: Array<Record<string, unknown>> = [
    noStart,
    { ...base, sha: "a1".repeat(20) },
    { ...base, identity: { accountId: 7 } },
    { ...base, cursor: { submitted: [1] } },
    { ...base, actorUserId: "U123" },
    { ...base, authorAccountId: "x" },
    { ...base, issueKey: "PA-7" },
    { ...base, reviewer: "octo" },
    { ...base, channelId: "C123" },
    { ...base, pullRequestNodeId: NODE },
    { ...base, authority: { route: "local-pat", accountId: 42, login: "o" } },
    { ...base, repo: " acme/web " },
    { ...base, repo: "https://github.com/acme/web" },
    { ...base, number: Number.MAX_SAFE_INTEGER + 1 },
    { ...base, frequency: "daily" },
    { ...base, kind: "update" },
    { ...base, expiresAtMs: "soon" },
  ];
  for (const command of bad) {
    for (const run of [
      () =>
        saveWatchCreate(
          command as unknown as GithubReviewWatchCreate,
          () => {},
        ),
      () => previewWatchCreate(command as unknown as GithubReviewWatchCreate),
    ])
      await expect(
        run().then(
          () => "accepted",
          () => "refused",
        ),
      ).resolves.toBe("refused");
    expect([command, calls]).toEqual([command, []]);
  }
  expect(watchStore.list()).toEqual([]);
  // The exact command, with or without an expiry, still creates.
  await saveWatchCreate(
    { ...base, expiresAtMs: Date.now() + 3_600_000 } as GithubReviewWatchCreate,
    () => {},
  );
  expect(calls).toEqual(EXECUTION);
});

it("the client refuses a link or unsafe number for a review create before any request", async () => {
  const msg = { type: "changeWatch", requestId: "r" };
  const base = { ...fields, sessionId: caller };
  for (const bad of [
    { ...base, repo: "https://github.com/acme/web" },
    { ...base, number: Number.MAX_SAFE_INTEGER + 1 },
  ])
    expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
      ok: false,
    });
  expect(calls).toEqual([]);
});

it("a manual create sends nothing more once its connection is disposed during the account read", async () => {
  onPath = (path) => {
    if (path === "/user") connection.dispose();
  };
  await create();
  expect(calls).toEqual(["/user"]);
  expect(watchStore.list()).toEqual([]);
});

it("a manual create stops at the first send after the view moved away, even if the view would come back later", async () => {
  const other = session();
  let reads = 0;
  onPath = (path) => {
    if (path !== "/repos/acme/web/pulls/7") return;
    reads += 1;
    // Away while the first pull request read is answered; back only if a
    // later read were sent.
    vi.mocked(connection.viewingSessionId).mockReturnValue(
      reads === 1 ? other : caller,
    );
  };
  const refused = await create();
  expect(refused).toMatchObject({
    message: expect.stringContaining("Open this session again"),
  });
  expect(calls).toEqual(EXECUTION.slice(0, 2));
  expect(watchStore.list()).toEqual([]);
});

it.each([
  ["the account read", 1],
  ["the pull request read", 2],
  ["the first review page", 3],
  ["the second review page", 4],
  ["the page confirmation", 5],
])(
  "a manual create whose view moves away during %s sends nothing after it",
  async (_name, cut) => {
    const other = session();
    reviewList = Array.from({ length: 101 }, (_, index) =>
      review(index + 1, "APPROVED"),
    );
    onPath = () => {
      if (calls.length === cut)
        vi.mocked(connection.viewingSessionId).mockReturnValue(other);
    };
    expect(await create()).toBeDefined();
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
  },
);

it.each([
  ["the account read", 1],
  ["the pull request read", 2],
  ["the first review page", 3],
  ["the second review page", 4],
  ["the page confirmation", 5],
])(
  "a granted create whose grant is revoked during %s sends nothing after it and keeps the revocation reason",
  async (_name, cut) => {
    grantApprovalForSession(caller, "watch:create");
    const card = await propose();
    calls = [];
    reviewList = Array.from({ length: 150 }, (_, index) =>
      review(index + 1, "APPROVED"),
    );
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

it("a create whose expiry passes during the pull request read sends nothing after it", async () => {
  const expiresAtMs = Date.now() + 60_000;
  const real = Date.now.bind(Date);
  onPath = (path) => {
    if (path === "/repos/acme/web/pulls/7")
      vi.spyOn(Date, "now").mockImplementation(() => real() + 120_000);
  };
  const error = await create({ expiresAtMs });
  expect(error).toMatchObject({
    message: expect.stringContaining("expiry has passed"),
  });
  expect(calls).toEqual(EXECUTION.slice(0, 2));
  expect(watchStore.list()).toEqual([]);
});

it.each([
  [
    "its account binding missing",
    (d: Record<string, unknown>) => delete d.authority,
  ],
  [
    "its account binding joined by a field",
    (d: Record<string, unknown>) =>
      void ((d.authority as Record<string, unknown>).token = TOKEN),
  ],
  [
    "its pull request pin missing",
    (d: Record<string, unknown>) => delete d.pullRequestNodeId,
  ],
  [
    "another event",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).event = "commented"),
  ],
  [
    "a longer repository path",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).repo = "acme/web/other"),
  ],
  [
    "another start",
    (d: Record<string, unknown>) =>
      void ((d.source as Record<string, unknown>).start = {
        kind: "includeCurrent",
      }),
  ],
])(
  "an agent resume of a review Watch restored with %s is refused before any read and stays paused",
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
    user = { id: 77, login: "Octo" };
    const { version } = watchStore.get(saved.id)!;
    const card = await propose({ operation: "resume", id: saved.id, version });
    calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.get(saved.id)!.state).toBe("paused");
  },
);

it("an agent resume proves the Watch's own account again, a renamed login included", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  user = { id: 42, login: "Octo-Renamed" };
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

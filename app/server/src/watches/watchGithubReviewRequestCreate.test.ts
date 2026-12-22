/**
 * Creating a GitHub review request Watch (`docs/watches.md`): one
 * repository and a recipient (Me, My teams or both) refused rather than
 * corrected before any request, by hand on the open session's own
 * connection, and by an agent through a card that pins only the account and
 * the repository. A proposal proves the account and the repository and
 * reads no pull request or team; execution scans the open pull requests
 * (and, for a team choice, the account's teams) and owes the requests
 * already pending at once, in the same write as the set and its history.
 * A stubbed GitHub REST and GraphQL API on the local PAT route; no live
 * GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubReviewRequestCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type { GithubReviewRequestWatchCreate } from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubReviewRequestWatch, watchStore } from "../db/watchStore.ts";
import {
  GITHUB_REVIEW_REQUESTS,
  GITHUB_REVIEW_REQUEST_REPOSITORY,
} from "../githubReviewRequestEvidence.ts";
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
import { setDeliveryWake } from "../deliveryWake.ts";
import {
  changeWatch,
  previewWatchCreate,
  saveWatchCreate,
} from "./watchCommands.ts";
import { GITHUB_WATCH_INTERVAL_MS } from "./watchGithubPolling.ts";

const TOKEN = "fake-github-review-request-create-0001";
const REPO_ID = "R_kgDOReviewRequestCreate";
const SENTINEL = "SENTINEL-REVIEW-REQUEST-CREATE-TEXT";
const SCAN = "/graphql:reviewRequests";
const REPO = "/graphql:reviewRequestRepository";
const TEAMS = "/user/teams";
const ME_EXECUTION = ["/user", SCAN];
const TEAM_EXECUTION = ["/user", SCAN, TEAMS];
const PREVIEW = ["/user", REPO];
const [read, manage] = watchTools;
/** What no summary, list, card or read may show of a review request Watch. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "repositoryNodeId",
    "cursor",
    "requestIds",
  ],
  texts: [REPO_ID, "R_kgDO", "RR_", TOKEN, SENTINEL, "local-pat"],
  values: ["Octo", "octo"],
  numbers: [42, 7],
};

type Reviewer = { type: "User" | "Team"; id: number };
/** The scan document without Team fields, as a Me create sends it. */
const DIRECT = GITHUB_REVIEW_REQUESTS.replace(" ... on Team{databaseId}", "");
/** The fixed reason a team choice fails with when GitHub hides team detail. */
const TEAM_DETAIL =
  "GitHub didn't show which teams this repository's review requests are for. Choose Me to watch only requests for you.";
/** GitHub's refusal of the Team field to a token without `read:org`. */
const TEAM_FIELDS_REFUSED = {
  errors: [
    {
      type: "INSUFFICIENT_SCOPES",
      message:
        "Your token has not been granted the required scopes to execute this query. The 'databaseId' field requires one of the following scopes: ['read:org', 'read:discussion'], but your token has only been granted the: ['repo'] scopes. Please modify your token's scopes at: https://github.com/settings/tokens.",
    },
  ],
};
/** Every scan page sent, as `full:<after>` or `direct:<after>`. */
let docs: string[];
/** A token without Team access: the full document is refused, Teams are null. */
let teamAccess: boolean;
/** Request IDs GitHub answers with an explicit null reviewer. */
let hidden: Set<string>;
const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
let repositoryId: string;
let pulls: Array<{ number: number; requests: Array<[string, Reviewer]> }>;
let teamIds: number[];
/** Runs before GitHub answers each request; may replace the answer. */
let onPath: ((path: string) => Response | Promise<Response> | void) | undefined;

const me = (id: string): [string, Reviewer] => [id, { type: "User", id: 42 }];
const team = (id: string): [string, Reviewer] => [id, { type: "Team", id: 7 }];

const fields = {
  kind: "create",
  source: "githubReviewRequest",
  name: "  Review   requests ",
  repo: "acme/web",
  recipient: "me",
  start: "includeCurrent",
  prompt: "Review it.",
  frequency: "continuous",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubReviewRequest",
  name: "Team reviews",
  repo: "acme/web",
  recipient: "teams",
  prompt: "Review it.",
  frequency: "continuous",
} as const;

function scanAnswer(after: unknown, full = true): Response {
  const index = after === null ? 0 : Number(/^c(\d+)$/.exec(String(after))![1]);
  const from = index * 100;
  const page = pulls.slice(from, from + 100);
  const more = from + page.length < pulls.length;
  return Response.json({
    data: {
      repository: {
        id: repositoryId,
        nameWithOwner: "acme/web",
        pullRequests: {
          totalCount: pulls.length,
          pageInfo: {
            hasNextPage: more,
            endCursor: more ? `c${index + 1}` : null,
          },
          nodes: page.map((pull) => ({
            id: `PR_${pull.number}`,
            number: pull.number,
            state: "OPEN",
            title: SENTINEL,
            reviewRequests: {
              totalCount: pull.requests.length,
              pageInfo: { hasNextPage: false },
              nodes: pull.requests.map(([id, reviewer]) => ({
                id,
                requestedReviewer:
                  hidden.has(id) ||
                  (!full && !teamAccess && reviewer.type === "Team")
                    ? null
                    : full || reviewer.type === "User"
                      ? { __typename: reviewer.type, databaseId: reviewer.id }
                      : { __typename: "Team" },
              })),
            },
          })),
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
    title: "GitHub review request session",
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

let wakes: string[];

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  calls = [];
  user = { id: 42, login: "Octo" };
  repositoryId = REPO_ID;
  pulls = [
    { number: 2, requests: [me("RR_2a")] },
    { number: 5, requests: [team("RR_5a")] },
    { number: 6, requests: [me("RR_6a"), team("RR_6b")] },
  ];
  teamIds = [7];
  docs = [];
  teamAccess = true;
  hidden = new Set();
  onPath = undefined;
  wakes = [];
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      let path = url.pathname;
      let body: { query?: string; variables?: Record<string, unknown> } = {};
      if (path === "/graphql") {
        body = JSON.parse(String(init?.body)) as typeof body;
        if (body.query === GITHUB_REVIEW_REQUESTS || body.query === DIRECT)
          docs.push(
            `${body.query === DIRECT ? "direct" : "full"}:${String(body.variables?.after ?? null)}`,
          );
        path =
          body.query === GITHUB_REVIEW_REQUESTS || body.query === DIRECT
            ? SCAN
            : body.query === GITHUB_REVIEW_REQUEST_REPOSITORY
              ? REPO
              : "/graphql:other";
      }
      calls.push(path);
      const custom = await onPath?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === REPO)
        return Response.json({
          data: {
            repository: {
              id: repositoryId,
              nameWithOwner: "acme/web",
              url: SENTINEL,
            },
          },
        });
      if (path === SCAN && body.query === GITHUB_REVIEW_REQUESTS && !teamAccess)
        return Response.json(TEAM_FIELDS_REFUSED);
      if (path === SCAN)
        return scanAnswer(
          body.variables?.after ?? null,
          body.query === GITHUB_REVIEW_REQUESTS,
        );
      if (path === TEAMS)
        return Response.json(teamIds.map((id) => ({ id, name: SENTINEL })));
      return Response.json({ message: SENTINEL }, { status: 404 });
    }),
  );
  setDeliveryWake((sessionId) => void wakes.push(sessionId));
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
  setDeliveryWake(undefined);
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
  toolCallId: "github-review-request-watch-call",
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
  if (!isGithubReviewRequestWatch(row))
    throw new Error("Expected a review request Watch");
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

it("a Me create scans once and reads no team; the requests pending now are owed at once with their set and history, and the open session is woken", async () => {
  const before = Date.now();
  expect(await create()).toBeUndefined();
  expect(calls).toEqual(ME_EXECUTION);
  const row = only();
  expect(row.definition).toEqual({
    name: "Review requests",
    source: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "me",
      start: { kind: "includeCurrent" },
    },
    reaction: { kind: "promptSession", prompt: "Review it." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    repositoryNodeId: REPO_ID,
  });
  expect(row.progress.cursor).toEqual({
    reviewRequests: [
      { number: 2, requestIds: ["RR_2a"] },
      { number: 6, requestIds: ["RR_6a"] },
    ],
  });
  expect(row.progress.lastMatch).toMatchObject({
    count: 2,
    reviewRequests: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "me",
      numbers: [2, 6],
      current: true,
    },
  });
  expect(row.progress.delivery).toMatchObject({ state: "pending" });
  const history = watchStore.detail(row.id)!.history;
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    id: row.progress.lastMatch!.id,
    count: 2,
  });
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expect(wakes).toEqual([caller]);
  expect(watchStore.summary(row.id)!.source).toEqual({
    kind: "githubReviewRequest",
    repo: "acme/web",
  });
  expect(watchStore.detail(row.id)!.source).toEqual({
    kind: "githubReviewRequest",
    repo: "acme/web",
    recipient: "me",
    start: { kind: "includeCurrent" },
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

it.each([
  ["teams", [5, 6]],
  ["both", [2, 5, 6]],
] as const)(
  "a %s create reads the account's teams once after the scan",
  async (recipient, numbers) => {
    expect(await create({ recipient })).toBeUndefined();
    expect(calls).toEqual(TEAM_EXECUTION);
    expect(only().progress.lastMatch).toMatchObject({
      count: numbers.length,
      reviewRequests: { recipient, numbers, current: true },
    });
  },
);

it("a Once create with several pending owes only the lowest-numbered pull request", async () => {
  expect(
    await create({ frequency: "once", recipient: "both" }),
  ).toBeUndefined();
  expect(only().progress.lastMatch).toMatchObject({
    count: 1,
    reviewRequests: { numbers: [2] },
  });
});

it("nothing pending owes nothing and wakes nothing", async () => {
  pulls = [{ number: 9, requests: [team("RR_9a")] }];
  expect(await create()).toBeUndefined();
  const row = only();
  expect(row.progress.cursor).toEqual({ reviewRequests: [] });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(watchStore.detail(row.id)!.history).toEqual([]);
  expect(wakes).toEqual([]);
});

it.each([
  [
    "denied",
    () => Response.json({ message: SENTINEL }, { status: 403 }),
    "didn't let the connected account list its teams",
  ],
  [
    "over 99 teams",
    () => Response.json(Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }))),
    "more teams than a Watch can check (at most 99)",
  ],
  [
    "malformed",
    () => Response.json({ message: SENTINEL }),
    "didn't return a usable list of your teams",
  ],
])(
  "a team list %s refuses the create with Me guidance, writing nothing",
  async (_name, answer, text) => {
    onPath = (path) => (path === TEAMS ? answer() : undefined);
    const error = await create({ recipient: "teams" });
    expect(error).toMatchObject({ message: expect.stringContaining(text) });
    expect(JSON.stringify(error)).toContain("Choose Me");
    expect(JSON.stringify(error)).not.toContain(SENTINEL);
    expect(watchStore.list()).toEqual([]);
  },
);

it("U8: without Team access a Me create reads only the team-free document on every page, counts a page-two request beside a hidden reviewer and reads no team", async () => {
  teamAccess = false;
  pulls = Array.from({ length: 120 }, (_, i) => {
    const number = i + 1;
    return {
      number,
      requests:
        number === 5
          ? [team("RR_5a")]
          : number === 110
            ? [me("RR_110a"), ["RR_110h", { type: "User", id: 9 }]]
            : [],
    } as { number: number; requests: Array<[string, Reviewer]> };
  });
  hidden = new Set(["RR_110h"]);
  expect(await create()).toBeUndefined();
  expect(docs).toEqual(["direct:null", "direct:c1"]);
  expect(calls).toEqual(["/user", SCAN, SCAN]);
  const row = only();
  expect(row.progress.cursor).toEqual({
    reviewRequests: [{ number: 110, requestIds: ["RR_110a"] }],
  });
  expect(row.progress.lastMatch).toMatchObject({
    count: 1,
    reviewRequests: { numbers: [110], current: true },
  });
  expect(wakes).toEqual([caller]);
});

it.each(["teams", "both"] as const)(
  "U8: without Team access a %s create fails with the fixed reason after one refused page, writing nothing and reading no team",
  async (recipient) => {
    teamAccess = false;
    const error = await create({ recipient });
    expect(error).toMatchObject({
      message: expect.stringContaining(TEAM_DETAIL),
    });
    expect(docs).toEqual(["full:null"]);
    expect(calls).toEqual(["/user", SCAN]);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each(["teams", "both"] as const)(
  "U8: a %s create meeting a hidden reviewer beside a visible one fails with the fixed reason, never narrowed, writing nothing",
  async (recipient) => {
    pulls = [
      { number: 2, requests: [me("RR_2a")] },
      { number: 5, requests: [team("RR_5a"), team("RR_5h")] },
    ];
    hidden = new Set(["RR_5h"]);
    const error = await create({ recipient });
    expect(error).toMatchObject({
      message: expect.stringContaining(TEAM_DETAIL),
    });
    expect(docs).toEqual(["full:null"]);
    expect(calls).not.toContain(TEAMS);
    expect(watchStore.list()).toEqual([]);
  },
);

it("U8: an approved Me create without Team access reads only the team-free document", async () => {
  teamAccess = false;
  pulls = [
    { number: 6, requests: [me("RR_6a")] },
    { number: 11, requests: [team("RR_11a")] },
  ];
  const mine = await propose({ ...TOOL_CREATE, recipient: "me" });
  calls = [];
  docs = [];
  expect((await approve(mine)).card.status).toBe("executed");
  expect(docs).toEqual(["direct:null"]);
  expect(calls).toEqual(ME_EXECUTION);
  expect(only().progress.cursor).toEqual({
    reviewRequests: [{ number: 6, requestIds: ["RR_6a"] }],
  });
});

it("U8: an approved My teams create without Team access fails with the fixed reason and writes nothing", async () => {
  teamAccess = false;
  const teams = await propose();
  calls = [];
  docs = [];
  const result = await approve(teams);
  expect(result.card.status).toBe("failed");
  expect(approvalForId(teams.id)?.error).toContain(TEAM_DETAIL);
  expect(docs).toEqual(["full:null"]);
  expect(calls).not.toContain(TEAMS);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("a connection failure says so, never naming teams", async () => {
  onPath = (path) =>
    path === SCAN
      ? Response.json({ message: SENTINEL }, { status: 502 })
      : undefined;
  const error = await create({ recipient: "both" });
  expect(error).toBeDefined();
  expect(JSON.stringify(error)).not.toContain("Choose Me");
  expect(JSON.stringify(error)).not.toContain(SENTINEL);
  expect(watchStore.list()).toEqual([]);
});

it("refuses a repository with more than 1,000 open pull requests with its size text", async () => {
  pulls = Array.from({ length: 1_001 }, (_, i) => ({
    number: i + 1,
    requests: [],
  }));
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("more open pull requests"),
  });
  expect(calls).toEqual(ME_EXECUTION);
  expect(watchStore.list()).toEqual([]);
});

const UNSAFE: Array<Record<string, unknown>> = [
  { repo: "acme/web/pulls" },
  { repo: "https://github.com/acme/web" },
  { repo: "gitlab.com/acme/web" },
  { recipient: "everyone" },
  { recipient: "Me" },
  { recipient: "" },
  { start: "now" },
  { start: { kind: "includeCurrent" } },
];

it("a direct create takes exactly its own keys, refusing a missing, foreign or unsafe field before any request", async () => {
  const base = { ...fields, sessionId: caller };
  const { start: _start, ...noStart } = base;
  const { recipient: _recipient, ...noRecipient } = base;
  const bad: Array<Record<string, unknown>> = [
    noStart,
    noRecipient,
    ...UNSAFE.map((change) => ({ ...base, ...change })),
    { ...base, number: 5 },
    { ...base, repositoryNodeId: REPO_ID },
    { ...base, teamIds: [7] },
    { ...base, cursor: { reviewRequests: [] } },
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
          command as unknown as GithubReviewRequestWatchCreate,
          () => {},
        ),
      () =>
        previewWatchCreate(
          command as unknown as GithubReviewRequestWatchCreate,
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
    { ...base, recipient: "teams" },
    { ...base, recipient: "both" },
  ])
    expect([command, validateClientMessage({ ...msg, command })]).toEqual([
      command,
      expect.objectContaining({ ok: true }),
    ]);
  expect(watchStore.list()).toEqual([]);
});

it("the published watch_manage schema refuses what the runtime refuses, and takes no start", async () => {
  const valid = [
    TOOL_CREATE,
    { ...TOOL_CREATE, recipient: "me" },
    { ...TOOL_CREATE, recipient: "both" },
  ];
  const invalid = [
    ...UNSAFE.filter((change) => !("start" in change)).map((change) => ({
      ...TOOL_CREATE,
      ...change,
    })),
    (({ recipient: _r, ...rest }) => rest)(TOOL_CREATE),
    { ...TOOL_CREATE, start: "includeCurrent" },
    { ...TOOL_CREATE, repositoryNodeId: REPO_ID },
    { ...TOOL_CREATE, number: 5 },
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

it("a proposal proves only the account and repository, never a pull request or team; a request made before approval counts and one gone before it doesn't", async () => {
  const card = await propose();
  expect(calls).toEqual(PREVIEW);
  expect(card.body).toMatchObject({
    settings: {
      source: {
        kind: "githubReviewRequest",
        repo: "acme/web",
        recipient: "teams",
        start: { kind: "includeCurrent" },
      },
    },
  });
  expect(card.body).not.toHaveProperty("settings.pendingMatch", true);
  expectNoPrivateValues(card.body, PRIVATE);
  pulls = [
    { number: 6, requests: [me("RR_6a")] },
    { number: 11, requests: [team("RR_11a")] },
  ];
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(TEAM_EXECUTION);
  const row = only();
  expect(row.progress.cursor).toEqual({
    reviewRequests: [{ number: 11, requestIds: ["RR_11a"] }],
  });
  expect(row.progress.lastMatch).toMatchObject({
    count: 1,
    reviewRequests: { numbers: [11], current: true },
  });
  expect(wakes).toEqual([caller]);
});

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced repository", () => void (repositoryId = "R_kgDOReplaced")],
  ["a disabled integration", () => updateGithubSettings({ enabled: false })],
])(
  "refuses execution after %s, with no Watch written and no team read",
  async (_name, change) => {
    const card = await propose();
    change();
    calls = [];
    const result = await approve(card);
    updateGithubSettings({ enabled: true });
    expect(result.card.status).toBe("failed");
    expect(approvalForId(card.id)?.error).not.toContain(SENTINEL);
    expect(approvalForId(card.id)?.error).not.toContain("R_kgDO");
    expect(calls).not.toContain(TEAMS);
    expect(watchStore.forSession(caller)).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each<[string, (binding: Record<string, unknown>) => void]>([
  ["a missing repository pin", (b) => void delete b.repositoryNodeId],
  ["a malformed repository pin", (b) => void (b.repositoryNodeId = "x y")],
  [
    "a broadened recipient",
    (b) => void ((b.source as Record<string, unknown>).recipient = "both"),
  ],
  ["an extra key", (b) => void (b.teamIds = [7])],
  ["a missing authority", (b) => void delete b.authority],
])("refuses a restored create with %s before any read", async (_name, edit) => {
  const card = await propose();
  restore(card, edit);
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual([]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("a session grant executes the create with the same reads", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  calls = [];
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("executed");
  expect(calls).toEqual(TEAM_EXECUTION);
  expect(only().definition.repositoryNodeId).toBe(REPO_ID);
});

const CUTS = [
  ["the account read", 1],
  ["the scan", 2],
  ["the team read", 3],
] as const;

it.each(CUTS)(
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
    expect(wakes).toEqual([]);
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
    expect(await create({ recipient: "both" })).toBeDefined();
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
  },
);

it("watch_read lists the repository and recipient, never the account, node ID or set", async () => {
  expect(await create({ recipient: "both" })).toBeUndefined();
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: {
          kind: "githubReviewRequest",
          repo: "acme/web",
          recipient: "both",
        },
      },
    ],
  });
  expectNoPrivateValues(listed.details, PRIVATE);
  const detail = await read!.execute({ id: only().id }, ctx());
  expect(detail.details).toMatchObject({ source: { recipient: "both" } });
  expectNoPrivateValues(detail.details, PRIVATE);
});

it("an agent resume proves the Watch's own account again and reads no pull request or team, keeping the set", async () => {
  pulls = [{ number: 2, requests: [me("RR_2a")] }];
  teamIds = [];
  expect(await create({ recipient: "both" })).toBeUndefined();
  const { id } = only();
  // Settle the creation's match so the Watch may pause and resume freely.
  const owed = watchStore.get(id)!;
  watchStore.save(owed, {
    ...owed,
    progress: {
      ...owed.progress,
      delivery: { state: "delivered", atMs: Date.now() },
    },
  });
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
      cursor: { reviewRequests: [{ number: 2, requestIds: ["RR_2a"] }] },
    },
  });
});

it("an agent resume of a Watch restored with a damaged set is refused at proposal: no card and no read", async () => {
  pulls = [];
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  const progress = structuredClone(
    watchStore.get(id)!.progress,
  ) as unknown as Record<string, unknown>;
  progress.cursor = { reviewRequests: [{ number: 0, requestIds: ["RR_x"] }] };
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(JSON.stringify(progress), id);
  closeDb();
  const { version } = watchStore.get(id)!;
  calls = [];
  await expect(
    manage!.execute({ request: { operation: "resume", id, version } }, ctx()),
  ).rejects.toThrow("saved progress can't be read");
  expect(approvalsForSession(caller)).toEqual([]);
  expect(calls).toEqual([]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it("an edit changes only the settings: the recipient and set stay as created", async () => {
  pulls = [];
  expect(await create({ recipient: "teams" })).toBeUndefined();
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
      source: { recipient: "teams" },
      repositoryNodeId: REPO_ID,
    },
    progress: { cursor: { reviewRequests: [] } },
  });
});

/**
 * The card's stored record, replaced as another writer or a restore could:
 * the status stays executing (or pending), only the reviewed facts change.
 */
function replaceCard(
  card: ApprovalCard,
  edit: (stored: {
    settings: Record<string, unknown> & { source: Record<string, unknown> };
    binding: Record<string, unknown> & { source: Record<string, unknown> };
  }) => void,
) {
  const stored = approvalStore.get(card.id)!;
  const body = stored.card.body as unknown as {
    settings: Record<string, unknown> & { source: Record<string, unknown> };
  };
  edit({
    settings: body.settings,
    binding: stored.context.createBinding as Record<string, unknown> & {
      source: Record<string, unknown>;
    },
  });
  approvalStore.update(stored);
}

const CARD_REPLACEMENTS = [
  [
    "its recipient narrowed from both to Me on the card and its binding",
    (r: Parameters<Parameters<typeof replaceCard>[1]>[0]) => {
      r.settings.source.recipient = "me";
      r.binding.source.recipient = "me";
    },
  ],
  [
    "its private repository pin swapped",
    (r: Parameters<Parameters<typeof replaceCard>[1]>[0]) =>
      void (r.binding.repositoryNodeId = "R_kgDOSwappedRepository"),
  ],
] as const;

it.each(
  CUTS.flatMap(([stage, cut]) =>
    CARD_REPLACEMENTS.map(([name, edit]) => [name, stage, cut, edit] as const),
  ),
)(
  "an executing create whose card has %s during %s sends nothing more, writes nothing and wakes nothing",
  async (_name, _stage, cut, edit) => {
    const card = await propose({ ...TOOL_CREATE, recipient: "both" });
    calls = [];
    onPath = () => {
      if (calls.length === cut) replaceCard(card, edit);
    };
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toHaveLength(cut);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it("an auto-approved create whose card is replaced during the scan sends nothing more and writes nothing", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose({ ...TOOL_CREATE, recipient: "both" });
  calls = [];
  onPath = () => {
    if (calls.length === 2) replaceCard(card, CARD_REPLACEMENTS[0][1]);
  };
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)?.status).toBe("failed");
  expect(calls).toHaveLength(2);
  expect(watchStore.list()).toEqual([]);
  expect(wakes).toEqual([]);
});

/** A paused Me Watch with nothing owed, ready for a resume or edit card. */
async function pausedMeWatch(): Promise<string> {
  pulls = [];
  expect(await create({ recipient: "me" })).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  return id;
}

/**
 * Replace a Watch's stored definition with a structurally valid one, its
 * version, generation and revision left as they were.
 */
function replaceDefinition(
  id: string,
  edit: (definition: Record<string, unknown>) => void,
) {
  const definition = structuredClone(
    watchStore.get(id)!.definition,
  ) as unknown as Record<string, unknown>;
  edit(definition);
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(JSON.stringify(definition), id);
}

const DEFINITION_REPLACEMENTS: Array<
  [string, (definition: Record<string, unknown>) => void]
> = [
  [
    "repository",
    (d) => void ((d.source as Record<string, unknown>).repo = "acme/other"),
  ],
  [
    "recipient",
    (d) => void ((d.source as Record<string, unknown>).recipient = "teams"),
  ],
  ["repository pin", (d) => void (d.repositoryNodeId = "R_kgDOOtherPin")],
  [
    "prompt",
    (d) => void (d.reaction = { kind: "promptSession", prompt: "Other." }),
  ],
  [
    "account",
    (d) =>
      void (d.authority = {
        ...(d.authority as Record<string, unknown>),
        accountId: 43,
        login: "other",
      }),
  ],
];

it.each(DEFINITION_REPLACEMENTS)(
  "a resume card whose Watch's %s was replaced after the proposal is refused before any read",
  async (_name, edit) => {
    const id = await pausedMeWatch();
    const { version } = watchStore.get(id)!;
    const card = await propose({ operation: "resume", id, version });
    replaceDefinition(id, edit);
    closeDb();
    calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.get(id)!.state).toBe("paused");
    expect(wakes).toEqual([]);
  },
);

it.each(DEFINITION_REPLACEMENTS)(
  "a resume whose Watch's %s is replaced during its account proof is refused before any write",
  async (_name, edit) => {
    const id = await pausedMeWatch();
    const { version } = watchStore.get(id)!;
    const card = await propose({ operation: "resume", id, version });
    calls = [];
    onPath = (path) => {
      if (path === "/user") replaceDefinition(id, edit);
    };
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toEqual(["/user"]);
    expect(watchStore.get(id)!.state).toBe("paused");
    expect(wakes).toEqual([]);
  },
);

it("a resume whose card is replaced during its account proof is refused before any write", async () => {
  const id = await pausedMeWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  calls = [];
  onPath = (path) => {
    if (path !== "/user") return;
    const stored = approvalStore.get(card.id)!;
    (
      stored.card.body as unknown as { settings: { name: string } }
    ).settings.name = "Swapped";
    approvalStore.update(stored);
  };
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual(["/user"]);
  expect(watchStore.get(id)!.state).toBe("paused");
});

it.each(DEFINITION_REPLACEMENTS)(
  "an edit card whose Watch's %s was replaced after the proposal changes nothing",
  async (_name, edit) => {
    const id = await pausedMeWatch();
    const { version } = watchStore.get(id)!;
    const card = await propose({
      operation: "update",
      id,
      version,
      edit: { name: "Renamed" },
    });
    replaceDefinition(id, edit);
    closeDb();
    const replaced = watchStore.get(id)!;
    expect((await approve(card)).card.status).toBe("failed");
    expect(watchStore.get(id)!.version).toBe(version);
    expect(watchStore.get(id)!.definition).toEqual(replaced.definition);
  },
);

it.each<[string, (id: string) => void]>([
  ["restored unchanged", () => closeDb()],
  [
    "with its progress moved on by a check",
    (id) => {
      const current = watchStore.get(id)!;
      watchStore.save(current, {
        ...current,
        progress: { ...current.progress, lastCheckedAtMs: Date.now() + 1 },
      });
    },
  ],
  [
    "with its login renamed on GitHub",
    () => void (user = { id: 42, login: "Renamed" }),
  ],
])("control: a resume card for a Watch %s executes", async (_name, change) => {
  const id = await pausedMeWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  change(id);
  calls = [];
  expect((await approve(card)).card.status).toBe("executed");
  expect(calls).toEqual(["/user"]);
  expect(watchStore.get(id)!.state).toBe("active");
});

it("control: a paused Watch whose definition was replaced can still be removed", async () => {
  const id = await pausedMeWatch();
  const { version } = watchStore.get(id)!;
  replaceDefinition(id, DEFINITION_REPLACEMENTS[2]![1]);
  const card = await propose({ operation: "delete", id, version });
  expect((await approve(card)).card.status).toBe("executed");
  expect(watchStore.get(id)).toBeUndefined();
});

type StoredRecord = NonNullable<ReturnType<typeof approvalStore.get>>;

/**
 * Replace the stored record once, as its executing card is broadcast: after
 * the record was authorized and before execution reads it again.
 */
function onExecutingBroadcast(
  card: ApprovalCard,
  edit: (stored: StoredRecord) => void,
) {
  let done = false;
  setApprovalBroadcastForTests(
    (_sessionId, broadcast) => {
      if (done || broadcast.id !== card.id || broadcast.status !== "executing")
        return;
      done = true;
      const stored = approvalStore.get(card.id)!;
      edit(stored);
      approvalStore.update(stored);
    },
    () => {},
  );
}

const settingsOf = (stored: StoredRecord) =>
  (stored.card.body as unknown as { settings: Record<string, unknown> })
    .settings;

const BROADCAST_CREATE_REPLACEMENTS: Array<
  [string, (stored: StoredRecord) => void]
> = [
  ["its prompt", (s) => void (settingsOf(s).prompt = "Unapproved prompt.")],
  [
    "its private repository pin",
    (s) =>
      void ((
        s.context.createBinding as Record<string, unknown>
      ).repositoryNodeId = "R_kgDOSwappedAtBroadcast"),
  ],
];

it.each(
  BROADCAST_CREATE_REPLACEMENTS.flatMap(([name, edit]) => [
    [name, "clicked", edit] as const,
    [name, "session-granted", edit] as const,
  ]),
)(
  "%s replaced as the %s create's executing card is broadcast sends nothing, writes nothing and wakes nothing",
  async (_name, how, edit) => {
    if (how === "session-granted")
      grantApprovalForSession(caller, "watch:create");
    const card = await propose({ ...TOOL_CREATE, recipient: "both" });
    onExecutingBroadcast(card, edit);
    calls = [];
    if (how === "clicked") await approve(card);
    else await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)?.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

const OUTER_REPLACEMENTS: Array<[string, (stored: StoredRecord) => void]> = [
  ["caller session", (s) => void (s.card.sessionId = session())],
  [
    "approval kind",
    (s) => void ((s.card as unknown as { kind: string }).kind = "jiraMutation"),
  ],
];

it.each(OUTER_REPLACEMENTS)(
  "an executing create whose %s is replaced during the account read sends nothing more, writes nothing and wakes nothing",
  async (_name, edit) => {
    const card = await propose({ ...TOOL_CREATE, recipient: "both" });
    calls = [];
    onPath = () => {
      if (calls.length !== 1) return;
      const stored = approvalStore.get(card.id)!;
      edit(stored);
      approvalStore.update(stored);
    };
    await approve(card);
    expect(approvalForId(card.id)?.status).toBe("failed");
    expect(calls).toHaveLength(1);
    expect(watchStore.list()).toEqual([]);
    expect(wakes).toEqual([]);
  },
);

it.each(OUTER_REPLACEMENTS)(
  "a resume whose %s is replaced during its account proof is refused before any write",
  async (_name, edit) => {
    const id = await pausedMeWatch();
    const { version } = watchStore.get(id)!;
    const card = await propose({ operation: "resume", id, version });
    calls = [];
    onPath = (path) => {
      if (path !== "/user") return;
      const stored = approvalStore.get(card.id)!;
      edit(stored);
      approvalStore.update(stored);
    };
    await approve(card);
    expect(approvalForId(card.id)?.status).toBe("failed");
    expect(calls).toEqual(["/user"]);
    expect(watchStore.get(id)!.state).toBe("paused");
    expect(wakes).toEqual([]);
  },
);

it("an edit whose prompt is replaced as its executing card is broadcast changes nothing", async () => {
  const id = await pausedMeWatch();
  const before = watchStore.get(id)!;
  const card = await propose({
    operation: "update",
    id,
    version: before.version,
    edit: { name: "Renamed" },
  });
  onExecutingBroadcast(
    card,
    (s) => void (settingsOf(s).prompt = "Unapproved prompt."),
  );
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual([]);
  expect(watchStore.get(id)!.version).toBe(before.version);
  expect(watchStore.get(id)!.definition).toEqual(before.definition);
});

it("a resume whose card is replaced as it is broadcast executing is refused before any read", async () => {
  const id = await pausedMeWatch();
  const { version } = watchStore.get(id)!;
  const card = await propose({ operation: "resume", id, version });
  onExecutingBroadcast(card, (s) => void (settingsOf(s).name = "Swapped"));
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual([]);
  expect(watchStore.get(id)!.state).toBe("paused");
  expect(wakes).toEqual([]);
});

it("a pause card turned into a removal as it is broadcast executing removes nothing", async () => {
  pulls = [];
  expect(await create({ recipient: "me" })).toBeUndefined();
  const { id, version } = only();
  const card = await propose({ operation: "pause", id, version });
  onExecutingBroadcast(
    card,
    (s) =>
      void ((s.card.body as unknown as { operation: string }).operation =
        "delete"),
  );
  calls = [];
  expect((await approve(card)).card.status).toBe("failed");
  expect(calls).toEqual([]);
  expect(watchStore.get(id)).toMatchObject({ state: "active" });
});

it.each<[string, "clicked" | "session-granted"]>([
  ["clicked", "clicked"],
  ["session-granted", "session-granted"],
])(
  "control: a %s create whose executing card is broadcast unchanged executes",
  async (_name, how) => {
    if (how === "session-granted")
      grantApprovalForSession(caller, "watch:create");
    const card = await propose({ ...TOOL_CREATE, recipient: "both" });
    onExecutingBroadcast(card, () => {});
    calls = [];
    if (how === "clicked") await approve(card);
    else await runAutoApprovals(caller, false);
    expect(approvalForId(card.id)?.status).toBe("executed");
    expect(calls).toEqual(TEAM_EXECUTION);
    expect(only().definition.reaction).toEqual(
      expect.objectContaining({ prompt: TOOL_CREATE.prompt }),
    );
  },
);

it.each(["update", "resume"] as const)(
  "control: an agent %s whose executing card is broadcast unchanged executes",
  async (operation) => {
    const id = await pausedMeWatch();
    const { version } = watchStore.get(id)!;
    const card = await propose(
      operation === "update"
        ? { operation, id, version, edit: { name: "Renamed" } }
        : { operation, id, version },
    );
    onExecutingBroadcast(card, () => {});
    calls = [];
    expect((await approve(card)).card.status).toBe("executed");
    expect(calls).toEqual(operation === "resume" ? ["/user"] : []);
  },
);

/** A foreign definition field of 15,000 nested arrays, otherwise valid JSON. */
function deepForeignField(id: string): string {
  const stored = getDb()
    .prepare("SELECT definition_json FROM session_watches WHERE id = ?")
    .get(id) as { definition_json: string };
  const deep = "[".repeat(15_000) + "]".repeat(15_000);
  const damaged = `${stored.definition_json.slice(0, -1)},"foreign":${deep}}`;
  getDb()
    .prepare("UPDATE session_watches SET definition_json = ? WHERE id = ?")
    .run(damaged, id);
  return damaged;
}

const definitionJson = (id: string) =>
  (
    getDb()
      .prepare("SELECT definition_json FROM session_watches WHERE id = ?")
      .get(id) as { definition_json: string } | undefined
  )?.definition_json;

it.each(["pause", "delete"] as const)(
  "an agent %s of a Watch whose definition holds 15,000 nested arrays in a foreign field is proposed and executed without copying it or reading GitHub",
  async (operation) => {
    pulls = [];
    expect(await create({ recipient: "me" })).toBeUndefined();
    const { id, version } = only();
    const damaged = deepForeignField(id);
    calls = [];
    const card = await propose({ operation, id, version });
    expectNoPrivateValues(card.body, PRIVATE);
    expect(JSON.stringify(card.body)).not.toContain("foreign");
    expect(approvalStore.get(card.id)!.context).not.toHaveProperty(
      "reviewedDefinition",
    );
    expect((await approve(card)).card.status).toBe("executed");
    expect(calls).toEqual([]);
    if (operation === "pause") {
      expect(watchStore.get(id)?.state).toBe("paused");
      expect(definitionJson(id)).toBe(damaged);
    } else expect(watchStore.get(id)).toBeUndefined();
  },
);

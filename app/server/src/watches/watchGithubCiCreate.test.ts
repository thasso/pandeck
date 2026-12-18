/**
 * Creating a GitHub CI outcome Watch (`docs/watches.md`): a followed pull
 * request or one full commit, refused before any request when malformed or
 * mixed, by hand on the open session's own connection, and by an agent
 * through a card that pins the account, repository and pull request but
 * never the head or outcome. A stubbed GitHub REST API on the local PAT
 * route; no live GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubCiCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type { ApprovalCard, ServerMessage } from "@assistant/shared";
import type {
  GithubCiOutcome,
  GithubCiWatchCreate,
} from "@assistant/shared/watches";
import { Value } from "typebox/value";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubCiWatch, watchStore } from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { hub } from "../hub.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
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

const TOKEN = "fake-github-ci-create-0001";
const NODE = "PR_kwDOCiCreate7";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const A = "a1".repeat(20);
const B = "b2".repeat(20);
const [, manage] = watchTools;
/** What a summary, card or tool result must never show of the binding. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "repositoryId",
    "pullRequestNodeId",
  ],
  texts: [NODE, TOKEN, SENTINEL, "local-pat", '"accountId"', '"repositoryId"'],
  values: ["octo"],
  numbers: [4242],
};

const sessions: string[] = [];
let caller: string;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
let pr: { state: "open" | "closed" | "merged"; nodeId: string; head: string };
let repositoryId: number;
let outcomes: Map<string, GithubCiOutcome>;
let onPath: ((path: string) => void) | undefined;

const follow = {
  kind: "create",
  source: "githubCi",
  name: "  CI   watch ",
  repo: "acme/web",
  number: 7,
  event: "failed",
  start: "now",
  prompt: "Investigate the failure.",
  frequency: "once",
} as const;
const TOOL_CREATE = {
  operation: "create",
  source: "githubCi",
  name: "CI passes",
  repo: "acme/web",
  number: 7,
  event: "succeeded",
  start: "includeCurrent",
  prompt: "Prepare the merge for approval.",
  frequency: "once",
} as const;

function session() {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub CI session",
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

function runs(sha: string, outcome: GithubCiOutcome) {
  const run = (status: string, conclusion: string | null) => ({
    id: 1,
    head_sha: sha,
    status,
    conclusion,
    name: SENTINEL,
  });
  const list =
    outcome === "none"
      ? []
      : outcome === "pending"
        ? [run("queued", null)]
        : outcome === "failing"
          ? [run("completed", "timed_out"), run("in_progress", null)]
          : outcome === "failure"
            ? [run("completed", "failure")]
            : [run("completed", "neutral")];
  return { total_count: list.length, check_runs: list };
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  calls = [];
  user = { id: 42, login: "Octo" };
  pr = { state: "open", nodeId: NODE, head: A };
  repositoryId = 4242;
  outcomes = new Map([
    [A, "pending"],
    [B, "pending"],
  ]);
  onPath = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      onPath?.(path);
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === "/repos/acme/web/pulls/7")
        return Response.json({
          number: 7,
          node_id: pr.nodeId,
          state: pr.state === "open" ? "open" : "closed",
          merged: pr.state === "merged",
          merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
          title: SENTINEL,
          head: { sha: pr.head.toUpperCase() },
          base: { repo: { full_name: "acme/web" } },
        });
      const ci =
        /^\/repos\/acme\/web\/commits\/([0-9a-f]{40})\/(check-runs|status)$/.exec(
          path,
        );
      if (ci) {
        const sha = ci[1]!;
        const outcome = outcomes.get(sha) ?? "none";
        return Response.json(
          ci[2] === "check-runs"
            ? runs(sha, outcome)
            : {
                sha,
                state: "pending",
                total_count: 0,
                statuses: [],
                repository: {
                  id: repositoryId,
                  full_name: "acme/web",
                  name: SENTINEL,
                },
              },
        );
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
  command: Record<string, unknown> = {},
  requestId = "create",
) {
  await connection.handle({
    type: "changeWatch",
    requestId,
    command: { ...follow, sessionId: caller, ...command },
  });
  return sent.find(
    (msg) => msg.type === "error" && msg.requestId === requestId,
  );
}

const ctx = () => ({
  toolCallId: "github-ci-watch-call",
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
  if (!isGithubCiWatch(row)) throw new Error("Expected a GitHub CI Watch");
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

const pair = (sha: string) => [
  `/repos/acme/web/commits/${sha}/check-runs`,
  `/repos/acme/web/commits/${sha}/status`,
];

it("follows an open pull request: proves the account, head and CI, confirms the head, and starts from the observation", async () => {
  const before = Date.now();
  outcomes.set(A, "failing");
  expect(await create()).toBeUndefined();
  expect(calls).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    ...pair(A),
    "/repos/acme/web/pulls/7",
  ]);
  const row = only();
  expect(row.definition).toEqual({
    name: "CI watch",
    source: {
      kind: "githubCi",
      repo: "acme/web",
      number: 7,
      event: "failed",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Investigate the failure." },
    frequency: "once",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    repositoryId: 4242,
    pullRequestNodeId: NODE,
  });
  // Start from now: an outcome already showing never matches.
  expect(row.progress.cursor).toEqual({ sha: A, outcome: "failing" });
  expect(row.progress.lastMatch).toBeUndefined();
  expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
    before + GITHUB_WATCH_INTERVAL_MS,
  );
  expectNoPrivateValues(watchStore.summary(row.id), PRIVATE);
  expect(watchStore.summary(row.id)?.source).toEqual({
    kind: "githubCi",
    repo: "acme/web",
    number: 7,
  });
});

it.each([
  ["failed", "failure", true],
  ["failed", "pending", false],
  ["completed", "failing", false],
  ["completed", "success", true],
  ["succeeded", "failure", false],
  ["succeeded", "success", true],
] as const)(
  "includeCurrent for %s on %s owes a current match: %s",
  async (event, outcome, owed) => {
    outcomes.set(A, outcome);
    expect(await create({ event, start: "includeCurrent" })).toBeUndefined();
    const row = only();
    expect(row.progress.cursor).toEqual({ sha: A, outcome });
    if (!owed) {
      expect(row.progress.lastMatch).toBeUndefined();
      return;
    }
    expect(row.progress.delivery?.state).toBe("pending");
    expect(row.progress.lastMatch?.ci).toEqual({
      kind: "githubCi",
      repo: "acme/web",
      number: 7,
      sha: A,
      event,
      outcome,
      current: true,
    });
  },
);

it("pins one full commit, lowercased, and never reads a pull request", async () => {
  outcomes.set(A, "none");
  expect(
    await create({ number: undefined, sha: A.toUpperCase() }),
  ).toBeUndefined();
  expect(calls).toEqual(["/user", ...pair(A)]);
  const row = only();
  expect(row.definition.source).toEqual({
    kind: "githubCi",
    repo: "acme/web",
    sha: A,
    event: "failed",
    start: { kind: "now" },
  });
  expect(row.definition.pullRequestNodeId).toBeUndefined();
  expect(row.definition.repositoryId).toBe(4242);
  expect(row.progress.cursor).toEqual({ sha: A, outcome: "none" });
});

it("refuses malformed, mixed or private-field creates before any request", async () => {
  const msg = { type: "changeWatch", requestId: "r" };
  const base = { ...follow, sessionId: caller };
  const { number: _number, ...pinned } = base;
  for (const bad of [
    { ...base, sha: A },
    { ...pinned },
    { ...pinned, sha: A.slice(0, 12) },
    { ...pinned, sha: `${A}0` },
    { ...pinned, sha: "main" },
    { ...pinned, sha: `https://github.com/acme/web/commit/${A}` },
    { ...pinned, sha: `refs/tags/v1` },
    { ...base, repo: "https://github.com/acme/web" },
    { ...base, number: 0 },
    { ...base, number: "7" },
    { ...base, event: "merged" },
    { ...base, event: "passed" },
    { ...base, start: "afterRoot" },
    { ...base, repositoryId: 4242 },
    { ...base, pullRequestNodeId: NODE },
    { ...base, cursor: { sha: A, outcome: "success" } },
    { ...base, issueKey: "PA-7" },
  ])
    expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
      ok: false,
    });
  for (const good of [base, { ...pinned, sha: A }])
    expect(validateClientMessage({ ...msg, command: good })).toMatchObject({
      ok: true,
    });
  // The server refuses the same on its own, before reading GitHub.
  for (const bad of [
    { ...base, sha: A },
    { ...pinned },
    { ...pinned, sha: A.slice(0, 7) },
    { ...pinned, sha: "main" },
    { ...base, event: "merged" },
    { ...base, repo: "acme/.." },
  ])
    await expect(
      saveWatchCreate(bad as unknown as GithubCiWatchCreate, () => {}),
    ).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each([
  ["merged", "isn't open"],
  ["closed", "isn't open"],
] as const)(
  "refuses to follow a %s pull request without reading CI",
  async (state, text) => {
    pr.state = state;
    const error = await create();
    expect(error).toMatchObject({ message: expect.stringContaining(text) });
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it("refuses a create whose followed head moved during setup, and writes nothing", async () => {
  onPath = (path) => {
    if (path.endsWith("/status")) pr.head = B;
  };
  const error = await create();
  expect(error).toMatchObject({
    message: expect.stringContaining("head changed during setup"),
  });
  expect(calls).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    ...pair(A),
    "/repos/acme/web/pulls/7",
  ]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it("refuses tool requests with mixed or private fields before any request", async () => {
  const { number: _number, ...pinned } = TOOL_CREATE;
  for (const request of [
    { ...TOOL_CREATE, sha: A },
    pinned,
    { ...pinned, sha: A.slice(0, 10) },
    { ...TOOL_CREATE, event: "merged" },
    { ...TOOL_CREATE, repositoryId: 4242 },
    { ...TOOL_CREATE, pullRequestNodeId: NODE },
    { ...TOOL_CREATE, channelId: "C0123ABCD" },
  ])
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(approvalsForSession(caller)).toEqual([]);
});

it("an approval pins the account, repository and pull request but not the head: execution starts from the head it sees", async () => {
  outcomes.set(A, "failure");
  const card = await propose();
  expect(calls).toEqual([
    "/user",
    "/repos/acme/web/pulls/7",
    ...pair(A),
    "/repos/acme/web/pulls/7",
  ]);
  expect(card.body).toMatchObject({
    settings: {
      source: {
        kind: "githubCi",
        repo: "acme/web",
        number: 7,
        event: "succeeded",
      },
    },
  });
  // Neither the binding nor the head it saw: execution reads its own.
  expectNoPrivateValues(card.body, {
    ...PRIVATE,
    texts: [...PRIVATE.texts, A],
  });
  // Pushed and green between proposal and approval.
  pr.head = B;
  outcomes.set(B, "success");
  expect((await approve(card)).card.status).toBe("executed");
  const row = only();
  expect(row.progress.cursor).toEqual({ sha: B, outcome: "success" });
  expect(row.progress.lastMatch?.ci).toMatchObject({
    sha: B,
    outcome: "success",
    current: true,
  });
  expect(row.definition).toMatchObject({
    repositoryId: 4242,
    pullRequestNodeId: NODE,
  });
});

it("a pinned commit's card shows the full SHA and executes on it", async () => {
  const { number: _number, ...pinned } = TOOL_CREATE;
  outcomes.set(A, "success");
  const card = await propose({ ...pinned, sha: A.toUpperCase() });
  expect(calls).toEqual(["/user", ...pair(A)]);
  expect(card.body).toMatchObject({
    settings: { source: { kind: "githubCi", sha: A } },
  });
  expect((await approve(card)).card.status).toBe("executed");
  expect(only().definition.source.sha).toBe(A);
});

it.each([
  ["another account", () => void (user = { id: 43, login: "Octo" })],
  ["a replaced pull request", () => void (pr.nodeId = "PR_kwDOReplaced")],
  ["a replaced repository", () => void (repositoryId = 99)],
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

it("accepts the same numeric account under a new login at execution", async () => {
  const card = await propose();
  user = { id: 42, login: "Octo-Renamed" };
  expect((await approve(card)).card.status).toBe("executed");
  expect(only().definition.authority.login).toBe("octo-renamed");
});

it("a grant revoked while execution reads CI writes nothing", async () => {
  grantApprovalForSession(caller, "watch:create");
  const card = await propose();
  onPath = (path) => {
    if (path.endsWith("/check-runs"))
      revokeApprovalGrant(caller, "watch:create");
  };
  await runAutoApprovals(caller, false);
  expect(approvalForId(card.id)).toMatchObject({
    status: "failed",
    error: expect.stringContaining("revoked"),
  });
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each([
  [
    "missing its repository",
    (binding: Record<string, unknown>) => delete binding.repositoryId,
  ],
  [
    "with a malformed repository",
    (binding: Record<string, unknown>) => void (binding.repositoryId = "4242"),
  ],
  [
    "missing its pull request",
    (binding: Record<string, unknown>) => delete binding.pullRequestNodeId,
  ],
  [
    "with an emptied pull request",
    (binding: Record<string, unknown>) => void (binding.pullRequestNodeId = ""),
  ],
])("refuses a restored create %s before any request", async (_name, damage) => {
  const card = await propose();
  restore(card, damage);
  calls = [];
  const result = await approve(card);
  expect(result.card.status).toBe("failed");
  expect(calls).toEqual([]);
  expect(watchStore.forSession(caller)).toEqual([]);
});

it.each(
  (["follow", "pinned"] as const).flatMap((target) =>
    (
      [
        ["missing", (a: Record<string, unknown>) => delete a.login],
        ["empty", (a: Record<string, unknown>) => void (a.login = "")],
        ["numeric", (a: Record<string, unknown>) => void (a.login = 123)],
        [
          "unnormalized",
          (a: Record<string, unknown>) => void (a.login = "Octo"),
        ],
        ...(
          [
            ["a space", " "],
            ["slashed", "bad/login"],
            ["40 characters", "a".repeat(40)],
            ["newline-terminated", "octo\n"],
            ["non-ASCII", "éclair"],
          ] as const
        ).map(
          ([damage, login]) =>
            [
              `a login of ${damage}`,
              (a: Record<string, unknown>) => void (a.login = login),
            ] as const,
        ),
        ["unknown route", (a: Record<string, unknown>) => void (a.route = "x")],
        [
          "text account",
          (a: Record<string, unknown>) => void (a.accountId = "42"),
        ],
        [
          "zero account",
          (a: Record<string, unknown>) => void (a.accountId = 0),
        ],
        [
          "extra key",
          (a: Record<string, unknown>) => void (a.token = SENTINEL),
        ],
      ] as const
    ).map(([damage, edit]) => [target, damage, edit] as const),
  ),
)(
  "refuses a restored %s create whose account binding is %s before any request",
  async (target, _damage, edit) => {
    const { number: _number, ...pinned } = TOOL_CREATE;
    const card = await propose(
      target === "follow" ? TOOL_CREATE : { ...pinned, sha: A },
    );
    restore(card, (binding) =>
      edit(binding.authority as Record<string, unknown>),
    );
    calls = [];
    const result = await approve(card);
    expect(result.card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each(["follow", "pinned"] as const)(
  "a restored %s create without an account binding is refused before any request",
  async (target) => {
    const { number: _number, ...pinned } = TOOL_CREATE;
    const card = await propose(
      target === "follow" ? TOOL_CREATE : { ...pinned, sha: A },
    );
    restore(card, (binding) => void (binding.authority = []));
    calls = [];
    expect((await approve(card)).card.status).toBe("failed");
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  },
);

it.each(
  (["follow", "pinned"] as const).flatMap((target) =>
    (
      [
        ["digits and a hyphen", "octo-42"],
        ["39 characters", "a".repeat(39)],
      ] as const
    ).map(([shape, login]) => [target, shape, login] as const),
  ),
)(
  "a restored %s create whose stored login has %s executes for the same account",
  async (target, _shape, login) => {
    const { number: _number, ...pinned } = TOOL_CREATE;
    const card = await propose(
      target === "follow" ? TOOL_CREATE : { ...pinned, sha: A },
    );
    restore(card, (binding) => {
      (binding.authority as Record<string, unknown>).login = login;
    });
    expect((await approve(card)).card.status).toBe("executed");
    expect(only().definition.authority).toEqual({
      route: "local-pat",
      accountId: 42,
      login: "octo",
    });
  },
);

it("a restored pinned create executes for the same account under a new login", async () => {
  const { number: _number, ...pinned } = TOOL_CREATE;
  const card = await propose({ ...pinned, sha: A });
  restore(card, () => {});
  user = { id: 42, login: "Octo-Renamed" };
  expect((await approve(card)).card.status).toBe("executed");
  expect(only().definition.authority).toEqual({
    route: "local-pat",
    accountId: 42,
    login: "octo-renamed",
  });
});

it("the published watch_manage schema takes exactly one of number or sha, as the runtime does", async () => {
  const { number: _number, ...neither } = TOOL_CREATE;
  const cases = [
    [TOOL_CREATE, true],
    [{ ...neither, sha: A }, true],
    [{ ...neither, sha: A.toUpperCase() }, true],
    [{ ...TOOL_CREATE, sha: A }, false],
    [neither, false],
    [{ ...neither, sha: A.slice(0, 12) }, false],
    [{ ...TOOL_CREATE, number: 0 }, false],
    [{ ...TOOL_CREATE, repositoryId: 4242 }, false],
  ] as const;
  for (const [request, valid] of cases)
    expect([request, Value.Check(manage!.parameters, { request })]).toEqual([
      request,
      valid,
    ]);
  // The runtime agrees on the exclusive pair, before any request.
  for (const request of [{ ...TOOL_CREATE, sha: A }, neither])
    await expect(manage!.execute({ request }, ctx())).rejects.toThrow(
      "exactly one of number or sha",
    );
  expect(calls).toEqual([]);
});

it("a restored create keeps its pins: another repository ID is refused, the reviewed one executes", async () => {
  const replaced = await propose();
  restore(replaced, (binding) => void (binding.repositoryId = 99));
  expect((await approve(replaced)).card.status).toBe("failed");
  expect(watchStore.forSession(caller)).toEqual([]);
  const card = await propose();
  restore(card, () => {});
  expect((await approve(card)).card.status).toBe("executed");
  expect(only().definition.repositoryId).toBe(4242);
});

it("watch_read lists the target and event, never the account, repository ID or node ID", async () => {
  expect(await create({ number: undefined, sha: A })).toBeUndefined();
  const [read] = watchTools;
  const listed = await read!.execute({}, ctx());
  expect(listed.details).toMatchObject({
    watches: [
      {
        source: { kind: "githubCi", repo: "acme/web", sha: A, event: "failed" },
      },
    ],
  });
  const detail = await read!.execute({ id: only().id }, ctx());
  for (const out of [listed.details, detail.details])
    expectNoPrivateValues(out, PRIVATE);
});

it("pause and resume keep the cursor; an edit can't change the target", async () => {
  expect(await create()).toBeUndefined();
  const { id } = only();
  await changeWatch({ kind: "setPaused", id, paused: true }, () => false);
  await changeWatch({ kind: "setPaused", id, paused: false }, () => false);
  expect(only().progress.cursor).toEqual({ sha: A, outcome: "pending" });
  const msg = { type: "changeWatch", requestId: "e" };
  expect(
    validateClientMessage({
      ...msg,
      command: { kind: "update", id, version: 0, edit: { sha: B } },
    }),
  ).toMatchObject({ ok: false });
});

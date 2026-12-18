/**
 * **Watch the resulting build** (`docs/watches.md`): from this session's own
 * confirmed managed GitHub merge card, the open session's connection asks
 * GitHub once which commit landed and creates an ordinary first-failure CI
 * Watch pinned to it, a failure already showing included. Local evidence is
 * refused before any request; GitHub's answer must prove the approved pull
 * request merged with the approved head into the approved base; every send,
 * answer and the insert recheck the viewer, session and card. A stubbed
 * GitHub REST API on the local PAT route and a fake gateway link; no live
 * GitHub or credentials.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchMergedBuildCreate.test.ts
 */
import { randomUUID } from "node:crypto";
import type {
  ApprovalCard,
  ManagedPullRequestMergeApprovalBody,
  ServerMessage,
} from "@assistant/shared";
import type { GithubCiOutcome } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../connection.ts";
import { approvalStore } from "../db/approvalStore.ts";
import { getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { isGithubCiWatch, watchStore } from "../db/watchStore.ts";
import { resetGithubCheckObservationsForTests } from "../githubCheckObservations.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { hub } from "../hub.ts";
import {
  approvalsForSession,
  createApproval,
  setApprovalBroadcastForTests,
} from "../pendingApprovals.ts";
import {
  installRemoteGithub,
  type RemoteGithubHandle,
  type RemoteGithubResult,
} from "../remoteGithub.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { watchTools } from "../tools/watchTools.ts";
import { validateClientMessage } from "../validateClientMessage.ts";
import { GITHUB_WATCH_INTERVAL_MS } from "./watchGithubPolling.ts";

const TOKEN = "fake-github-merged-build-0001";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
/** The reviewed head H, the landed commit M and the base's later tip B. */
const H = "a1".repeat(20);
const M = "c3".repeat(20);
const B = "b2".repeat(20);
const NODE = "PR_kwDOMergedBuild7";
const REPO_ID = 4242;
const [, manage] = watchTools;
const PRIVATE = {
  keys: ["authority", "accountId", "login", "route", "repositoryId"],
  texts: [TOKEN, SENTINEL, NODE, "local-pat", '"accountId"', '"repositoryId"'],
  values: ["octo"],
  numbers: [REPO_ID],
};

const sessions: string[] = [];
let caller: string;
let viewing: string | undefined;
let connection: Connection;
let sent: ServerMessage[];
let calls: string[];
let user: { id: number; login: string };
/** GitHub's pull request answer: what the merge left. */
let pr: {
  state: "open" | "closed" | "merged";
  mergeCommit: string | null;
  head: string;
  baseRef: string;
  baseRepositoryId: number;
};
let statusRepositoryId: number;
let outcomes: Map<string, GithubCiOutcome>;
let override: ((path: string) => Response | undefined) | undefined;
let onPath: ((path: string) => void) | undefined;
let handle: RemoteGithubHandle | undefined;

function session() {
  const id = randomUUID();
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "Merge session",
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
          ? [run("completed", "failure"), run("in_progress", null)]
          : outcome === "failure"
            ? [run("completed", "failure")]
            : [run("completed", "success")];
  return { total_count: list.length, check_runs: list };
}

/** The pull request read's answer for the current `pr`. */
function pullBody() {
  return {
    number: 7,
    node_id: NODE,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.state === "merged",
    merged_at: pr.state === "merged" ? "2026-12-18T10:00:00Z" : null,
    merge_commit_sha: pr.mergeCommit,
    title: SENTINEL,
    head: { sha: pr.head.toUpperCase(), ref: SENTINEL },
    base: {
      ref: pr.baseRef,
      // The base's tip has moved on since: never the build to watch.
      sha: B,
      repo: { id: pr.baseRepositoryId, full_name: "acme/web" },
    },
  };
}

function ciBody(path: string): unknown {
  const ci =
    /^\/repos\/acme\/web\/commits\/([0-9a-f]{40})\/(check-runs|status)$/.exec(
      path,
    );
  if (!ci) return undefined;
  const sha = ci[1]!;
  return ci[2] === "check-runs"
    ? runs(sha, outcomes.get(sha) ?? "none")
    : {
        sha,
        state: "pending",
        total_count: 0,
        statuses: [],
        repository: {
          id: statusRepositoryId,
          full_name: "acme/web",
          name: SENTINEL,
        },
      };
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  calls = [];
  user = { id: 42, login: "Octo" };
  pr = {
    state: "merged",
    mergeCommit: M,
    head: H,
    baseRef: "main",
    baseRepositoryId: REPO_ID,
  };
  statusRepositoryId = REPO_ID;
  outcomes = new Map([
    [H, "failure"],
    [M, "pending"],
    [B, "failure"],
  ]);
  override = undefined;
  onPath = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      onPath?.(path);
      const custom = override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, bio: SENTINEL });
      if (path === "/repos/acme/web/pulls/7") return Response.json(pullBody());
      const ci = ciBody(path);
      if (ci) return Response.json(ci);
      return Response.json({ message: SENTINEL }, { status: 404 });
    }),
  );
  caller = session();
  viewing = caller;
  sent = [];
  connection = new Connection(socket(sent));
  vi.spyOn(connection, "viewingSessionId").mockImplementation(() => viewing);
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
  handle?.uninstall();
  handle = undefined;
  resetGithubCheckObservationsForTests();
  setApprovalBroadcastForTests(null);
  for (const id of sessions.splice(0)) {
    watchStore.removeForSession(id);
    sessionStore.remove(id);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const BODY: ManagedPullRequestMergeApprovalBody = {
  kind: "managedPullRequestMerge",
  provider: "github",
  repo: "acme/web",
  worktreeId: "wt-merged-build",
  number: 7,
  url: "https://github.com/acme/web/pull/7",
  title: "Fix the build",
  headBranch: "fix-build",
  baseBranch: "main",
  defaultBranch: "main",
  headSha: H,
  method: "squash",
  supportedMethods: ["merge", "squash", "rebase"],
  deleteRemoteBranch: true,
  checks: { state: "success", total: 2, finished: true },
  mergeable: true,
  draft: false,
};

/** A merge card in `owner`'s session, settled as an approved merge leaves it. */
function mergeCard({
  owner = caller,
  settled = { status: "executed", decision: "approved" },
  body = {},
}: {
  owner?: string;
  settled?: Partial<ApprovalCard>;
  body?: Partial<Record<keyof ManagedPullRequestMergeApprovalBody, unknown>>;
} = {}): string {
  const card = createApproval({
    sessionId: owner,
    kind: "managedPullRequestMerge",
    title: "Merge #7 into main",
    body: BODY,
  });
  approvalStore.update({
    card: {
      ...card,
      ...settled,
      body: {
        ...BODY,
        resultMerged: true,
        resultBranchDeleted: true,
        ...body,
      } as ManagedPullRequestMergeApprovalBody,
    },
    context: {},
  });
  return card.id;
}

/**
 * Damaged restored data: the row found by `card` holds a card whose own ID
 * is `id`. No writer produces this; only a restore or a hand edit could.
 */
function restoreAs(card: string, id: string) {
  getDb()
    .prepare(
      "UPDATE approvals SET card_json = json_set(card_json, '$.id', ?) WHERE id = ?",
    )
    .run(id, card);
  expect(approvalStore.get(card)?.card.id).toBe(id);
}

function command(approvalId: string, patch: Record<string, unknown> = {}) {
  return {
    kind: "create",
    sessionId: caller,
    source: "githubMergedBuild",
    approvalId,
    repo: "acme/web",
    number: 7,
    name: "  Build   after #7 ",
    prompt: "Investigate the failed build and report back here.",
    frequency: "once",
    ...patch,
  };
}

let request = 0;
/** One create through the socket; the error the connection answered, if any. */
async function create(approvalId: string, patch: Record<string, unknown> = {}) {
  const requestId = `create-${++request}`;
  await connection.handle({
    type: "changeWatch",
    requestId,
    command: command(approvalId, patch),
  } as never);
  const error = sent.find(
    (msg) => msg.type === "error" && msg.requestId === requestId,
  );
  return error && "message" in error ? error.message : undefined;
}

function only() {
  const rows = watchStore.forSession(caller);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  if (!isGithubCiWatch(row)) throw new Error("Expected a GitHub CI Watch");
  return row;
}

const pair = (sha: string) => [
  `/repos/acme/web/commits/${sha}/check-runs`,
  `/repos/acme/web/commits/${sha}/status`,
];
const CREATION = ["/user", "/repos/acme/web/pulls/7", ...pair(M)];

describe("a confirmed merge's build", () => {
  it("pins the landed commit, never the reviewed head or the base's tip, as an ordinary first-failure CI Watch", async () => {
    const before = Date.now();
    const expiresAtMs = before + 24 * 60 * 60_000;
    expect(await create(mergeCard(), { expiresAtMs })).toBeUndefined();
    // One account proof, one pull request read, one CI pair: nothing else.
    expect(calls).toEqual(CREATION);
    const row = only();
    expect(row.sessionId).toBe(caller);
    expect(row.definition).toEqual({
      name: "Build after #7",
      source: {
        kind: "githubCi",
        repo: "acme/web",
        sha: M,
        event: "failed",
        start: { kind: "includeCurrent" },
      },
      reaction: {
        kind: "promptSession",
        prompt: "Investigate the failed build and report back here.",
      },
      frequency: "once",
      expiresAtMs,
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      repositoryId: REPO_ID,
    });
    // No pull request, approval or branch dependency is kept.
    expect(JSON.stringify(row)).not.toMatch(
      /appr_|pullRequestNodeId|fix-build|"number"/,
    );
    expect(row.progress.cursor).toEqual({ sha: M, outcome: "pending" });
    expect(row.progress.lastMatch).toBeUndefined();
    expect(row.nextCheckAtMs).toBeGreaterThanOrEqual(
      before + GITHUB_WATCH_INTERVAL_MS,
    );
    const summary = watchStore.summary(row.id);
    expect(summary?.source).toEqual({
      kind: "githubCi",
      repo: "acme/web",
      sha: M,
    });
    expectNoPrivateValues(summary, PRIVATE);
    expectNoPrivateValues(watchStore.detail(row.id), PRIVATE);
  });

  it.each<[GithubCiOutcome, boolean]>([
    ["none", false],
    ["pending", false],
    ["success", false],
    ["failing", true],
    ["failure", true],
  ])(
    "on a build showing %s, owes a current match: %s",
    async (outcome, owed) => {
      outcomes.set(M, outcome);
      expect(await create(mergeCard())).toBeUndefined();
      const row = only();
      expect(row.progress.cursor).toEqual({ sha: M, outcome });
      if (!owed) {
        expect(row.progress.lastMatch).toBeUndefined();
        expect(row.progress.delivery).toBeUndefined();
        return;
      }
      expect(row.progress.delivery?.state).toBe("pending");
      expect(row.progress.lastMatch?.ci).toEqual({
        kind: "githubCi",
        repo: "acme/web",
        sha: M,
        event: "failed",
        outcome,
        current: true,
      });
      expect(watchStore.detail(row.id)!.history).toHaveLength(1);
    },
  );

  it.each([
    ["merge", "d4".repeat(20)],
    ["squash", "e5".repeat(20)],
    ["rebase", "f6".repeat(20)],
  ] as const)(
    "follows GitHub's landed commit after a %s, in any case, with head, result and base tip distinct",
    async (method, result) => {
      pr.mergeCommit = result.toUpperCase();
      outcomes.set(result, "failure");
      expect(await create(mergeCard({ body: { method } }))).toBeUndefined();
      expect(calls).toEqual([
        "/user",
        "/repos/acme/web/pulls/7",
        ...pair(result),
      ]);
      expect(new Set([H, result, B]).size).toBe(3);
      const row = only();
      expect(row.definition.source).toMatchObject({ sha: result });
      expect(row.progress.lastMatch?.ci).toMatchObject({
        sha: result,
        current: true,
      });
    },
  );

  it("takes an auto-approved merge and one whose follow-ups warned, without its worktree", async () => {
    // No worktree row exists for the card's worktree at all.
    const card = mergeCard({
      settled: {
        status: "executed",
        decision: "approved",
        autoApproved: true,
        error: "The outcome could not reach the agent.",
      },
      body: {
        resultWorktreeRemoved: false,
        resultFollowUpWarnings: ["The worktree couldn't be removed."],
      },
    });
    expect(await create(card)).toBeUndefined();
    expect(only().definition.source).toMatchObject({ sha: M });
  });

  it("lets separate deliberate submissions create separate Watches", async () => {
    const card = mergeCard();
    expect(await create(card)).toBeUndefined();
    expect(await create(card)).toBeUndefined();
    expect(watchStore.forSession(caller)).toHaveLength(2);
  });
});

describe("local evidence, refused before any request", () => {
  it.each<[string, () => string, Record<string, unknown>, RegExp]>([
    ["an unknown card", () => "appr_forged", {}, /no confirmed GitHub merge/],
    [
      "another session's card",
      () => mergeCard({ owner: session() }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a pending card",
      () =>
        mergeCard({
          settled: { status: "pending" },
          body: { resultMerged: undefined },
        }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a merge requested but not confirmed",
      () => mergeCard({ body: { resultMerged: undefined } }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a failed merge",
      () => mergeCard({ settled: { status: "failed", decision: "approved" } }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a rejected card",
      () =>
        mergeCard({ settled: { status: "rejected", decision: "rejected" } }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a Forgejo merge",
      () => mergeCard({ body: { provider: "forgejo" } }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a damaged head",
      () => mergeCard({ body: { headSha: H.slice(0, 12) } }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a placeholder head",
      () => mergeCard({ body: { headSha: "0".repeat(40) } }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a card restored under another ID",
      () => {
        const card = mergeCard();
        restoreAs(card, "appr_restored_other");
        return card;
      },
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "a base that isn't the default branch",
      () => mergeCard({ body: { baseBranch: "release" } }),
      {},
      /no confirmed GitHub merge/,
    ],
    [
      "another repository",
      () => mergeCard(),
      { repo: "acme/api" },
      /must be the merged one/,
    ],
    [
      "another number",
      () => mergeCard(),
      { number: 8 },
      /must be the merged one/,
    ],
    [
      "a past expiry",
      () => mergeCard(),
      { expiresAtMs: Date.now() - 1 },
      /expiry/,
    ],
    ["a blank name", () => mergeCard(), { name: "  " }, /name/],
    ["a blank prompt", () => mergeCard(), { prompt: " " }, /prompt/],
  ])("%s", async (_name, card, patch, message) => {
    expect(await create(card(), patch)).toMatch(message);
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("refuses off-view, before any request", async () => {
    const card = mergeCard();
    viewing = session();
    expect(await create(card)).toMatch(/Open the session/);
    viewing = undefined;
    expect(await create(card)).toMatch(/Open the session/);
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("the socket decoder takes exactly the settings, the card and its locator", () => {
    const msg = { type: "changeWatch", requestId: "r" };
    const good = command("appr_1", { expiresAtMs: 1 });
    expect(validateClientMessage({ ...msg, command: good })).toMatchObject({
      ok: true,
    });
    for (const bad of [
      { ...good, approvalId: undefined },
      { ...good, approvalId: "" },
      { ...good, approvalId: "   " },
      { ...good, approvalId: 7 },
      { ...good, approvalId: "a".repeat(201) },
      { ...good, repo: "https://github.com/acme/web" },
      { ...good, repo: undefined },
      { ...good, number: 0 },
      { ...good, number: "7" },
      { ...good, sha: M },
      { ...good, event: "failed" },
      { ...good, start: "includeCurrent" },
      { ...good, url: "https://github.com/acme/web/pull/7" },
      { ...good, headSha: H },
      { ...good, issueKey: "PA-7" },
      { ...good, postedComment: { approvalId: "appr_1", itemIndex: 0 } },
      { ...good, grant: true },
      { ...good, source: "githubMerged" },
      { ...good, prompt: "x".repeat(8001) },
    ])
      expect(validateClientMessage({ ...msg, command: bad })).toMatchObject({
        ok: false,
      });
  });

  it("is never an agent's create", async () => {
    const card = mergeCard();
    const ctx = {
      toolCallId: "merged-build-call",
      session: {
        sessionId: caller,
        harness: "pi" as const,
        agentType: "developer" as const,
      },
    };
    const before = approvalsForSession(caller).length;
    await expect(
      manage!.execute(
        {
          request: {
            operation: "create",
            source: "githubMergedBuild",
            approvalId: card,
            repo: "acme/web",
            number: 7,
            name: "Build",
            prompt: "Investigate.",
            frequency: "once",
          },
        },
        ctx,
      ),
    ).rejects.toThrow();
    expect(approvalsForSession(caller)).toHaveLength(before);
    expect(calls).toEqual([]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });
});

describe("GitHub's answer, proven before CI", () => {
  it.each<[string, () => void, RegExp]>([
    [
      "an open pull request with only a test merge",
      () => {
        pr.state = "open";
      },
      /isn't merged yet|doesn't show this pull request as merged/,
    ],
    [
      "a pull request closed without merging",
      () => {
        pr.state = "closed";
      },
      /doesn't show this pull request as merged/,
    ],
    [
      "a merge without its landed commit",
      () => {
        pr.mergeCommit = null;
      },
      /didn't name the commit/,
    ],
    [
      "an all-zero landed commit",
      () => {
        pr.mergeCommit = "0".repeat(40);
      },
      /didn't name the commit/,
    ],
    [
      "another head than the approved one",
      () => {
        pr.head = B;
      },
      /another head than the one approved/,
    ],
    [
      "another base branch",
      () => {
        pr.baseRef = "release";
      },
      /another base branch/,
    ],
    [
      "the base branch in another case",
      () => {
        pr.baseRef = "Main";
      },
      /another base branch/,
    ],
    [
      "a base repository without a usable ID",
      () => {
        pr.baseRepositoryId = 0;
      },
      /didn't name the commit/,
    ],
  ])("%s stops before CI and saves nothing", async (_name, change, message) => {
    change();
    expect(await create(mergeCard())).toMatch(message);
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("a malformed pull request answer stops before CI with a fixed text", async () => {
    override = (path) =>
      path === "/repos/acme/web/pulls/7"
        ? Response.json({ ...pullBody(), number: 8 })
        : undefined;
    const error = await create(mergeCard());
    expect(error).toMatch(/incomplete or inconsistent/);
    expect(error).not.toContain(SENTINEL);
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("CI evidence for another repository than the merged pull request's saves nothing", async () => {
    statusRepositoryId = REPO_ID + 1;
    expect(await create(mergeCard())).toMatch(/another repository/);
    expect(calls).toEqual(CREATION);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("partial CI evidence saves nothing", async () => {
    override = (path) =>
      path === pair(M)[0]
        ? Response.json({ total_count: 2, check_runs: [] })
        : undefined;
    expect(await create(mergeCard())).toMatch(/incomplete or inconsistent CI/);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it.each<[string, Response | (() => never), RegExp]>([
    [
      "a throttled pull request read",
      Response.json(
        { message: SENTINEL },
        {
          status: 429,
          headers: { "retry-after": "60", "x-ratelimit-remaining": "0" },
        },
      ),
      /rate limited/,
    ],
    [
      "a denied pull request read",
      Response.json({ message: SENTINEL }, { status: 403 }),
      /denied access/,
    ],
    [
      "a pull request GitHub can't find",
      Response.json({ message: SENTINEL }, { status: 404 }),
      /couldn't find the pull request/,
    ],
    [
      "a pull request read that never answers",
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      /Couldn't read GitHub|cancelled/,
    ],
  ])(
    "%s fails with a fixed text, is never retried and saves nothing",
    async (_name, answer, message) => {
      override = (path) =>
        path === "/repos/acme/web/pulls/7"
          ? typeof answer === "function"
            ? answer()
            : answer.clone()
          : undefined;
      const error = await create(mergeCard());
      expect(error).toMatch(message);
      expect(error).not.toContain(SENTINEL);
      expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
      expect(watchStore.forSession(caller)).toEqual([]);
    },
  );
});

describe("fences across every read", () => {
  it("a switch away before a request leaves keeps it unsent", async () => {
    const card = mergeCard();
    onPath = (path) => {
      if (path === "/user") viewing = session();
    };
    expect(await create(card)).toMatch(/Open this session again/);
    expect(calls).toEqual(["/user"]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it.each([
    ["the pull request read", "/repos/acme/web/pulls/7"],
    ["the CI read", pair(M)[1]!],
  ])("a disconnect during %s saves nothing", async (_name, at) => {
    const card = mergeCard();
    onPath = (path) => {
      if (path === at) viewing = undefined;
    };
    expect(await create(card)).toMatch(/Open this session again/);
    expect(calls).toEqual(CREATION.slice(0, CREATION.indexOf(at) + 1));
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("a disconnect between the two CI requests keeps the second unsent", async () => {
    const card = mergeCard();
    onPath = (path) => {
      if (path === pair(M)[0]) viewing = undefined;
    };
    expect(await create(card)).toMatch(/Open this session again/);
    expect(calls).toEqual(CREATION.slice(0, 3));
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("a switch during the pull request read is reported as such, before judging the answer", async () => {
    const card = mergeCard();
    pr.state = "open";
    onPath = (path) => {
      if (path === "/repos/acme/web/pulls/7") viewing = session();
    };
    expect(await create(card)).toMatch(/Open this session again/);
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
  });

  it.each<[string, (card: string) => void]>([
    [
      "failed",
      (card) => {
        const stored = approvalStore.get(card)!;
        approvalStore.update({
          ...stored,
          card: { ...stored.card, status: "failed" },
        });
      },
    ],
    [
      "moved to another session",
      (card) => {
        const stored = approvalStore.get(card)!;
        approvalStore.update({
          ...stored,
          card: { ...stored.card, sessionId: session() },
        });
      },
    ],
    ["restored under another ID", (card) => restoreAs(card, "appr_other")],
    [
      "given another head",
      (card) => {
        const stored = approvalStore.get(card)!;
        approvalStore.update({
          ...stored,
          card: {
            ...stored.card,
            body: { ...stored.card.body, headSha: B } as ApprovalCard["body"],
          },
        });
      },
    ],
  ])("a card %s during the reads saves nothing", async (_name, alter) => {
    const card = mergeCard();
    onPath = (path) => {
      if (path === pair(M)[0]) alter(card);
    };
    expect(await create(card)).toMatch(/no confirmed GitHub merge/);
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("an expiry passing during the reads saves nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const card = mergeCard();
    onPath = (path) => {
      if (path === pair(M)[1]) vi.setSystemTime(start + 120_000);
    };
    expect(await create(card, { expiresAtMs: start + 60_000 })).toMatch(
      /expiry has passed/,
    );
    expect(watchStore.forSession(caller)).toEqual([]);
  });

  it("GitHub turned off during the reads saves nothing", async () => {
    const card = mergeCard();
    onPath = (path) => {
      if (path === "/repos/acme/web/pulls/7")
        updateGithubSettings({ enabled: false });
    };
    expect(await create(card)).toMatch(
      /GitHub connection for this repository changed|Enable GitHub/,
    );
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7"]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });
});

describe("local storage, after GitHub answered", () => {
  const LIMIT = "Watch limit reached. Remove an existing Watch first.";

  it("at the session's Watch limit says so, not GitHub, and every refusal frees its slot", async () => {
    const card = mergeCard();
    for (let i = 0; i < 20; i++) expect(await create(card)).toBeUndefined();
    const before = watchStore.forSession(caller).map((row) => row.id);
    expect(before).toHaveLength(20);
    // More refusals than creation slots: a leaked slot would answer "Too many".
    for (let i = 0; i < 5; i++) {
      calls = [];
      expect(await create(card)).toBe(LIMIT);
      // No preflight: the reads run, and the store refuses the insert.
      expect(calls).toEqual(CREATION);
    }
    expect(watchStore.forSession(caller).map((row) => row.id)).toEqual(before);
    expect(watchStore.remove(before[0]!, caller)).toBe(true);
    expect(await create(card)).toBeUndefined();
    expect(watchStore.forSession(caller)).toHaveLength(20);
  });

  it("at the overall Watch limit says so, not GitHub", async () => {
    const card = mergeCard();
    expect(await create(card)).toBeUndefined();
    const row = only();
    const now = Date.now();
    // 199 more across other sessions, each under its own limit.
    for (let i = 0; i < 199; i++) {
      const owner = i % 19 === 0 ? session() : sessions.at(-1)!;
      watchStore.createGithub(
        owner,
        row.definition,
        row.progress.cursor,
        now,
        now + GITHUB_WATCH_INTERVAL_MS,
      );
    }
    expect(await create(card)).toBe(LIMIT);
    expect(watchStore.forSession(caller)).toHaveLength(1);
  });

  it("another local failure at the insert is the app's, never GitHub's, and keeps its text private", async () => {
    const card = mergeCard();
    vi.spyOn(watchStore, "createGithub").mockImplementation(() => {
      throw new Error(`SQLITE_IOERR ${SENTINEL} ${TOKEN}`);
    });
    const message = await create(card);
    expect(message).toBe("Couldn't save this Watch. Try again.");
    expect(calls).toEqual(CREATION);
    vi.mocked(watchStore.createGithub).mockRestore();
    expect(watchStore.forSession(caller)).toEqual([]);
    // The slot was freed: the next create runs.
    expect(await create(card)).toBeUndefined();
    expect(watchStore.forSession(caller)).toHaveLength(1);
  });
});

describe("through the gateway", () => {
  let edge: string[];
  let answer: (path: string) => RemoteGithubResult;
  const ok = (body: unknown, login = "octo"): RemoteGithubResult => ({
    ok: true,
    answer: { status: 200, headers: {}, body: JSON.stringify(body), login },
  });

  async function clientMode() {
    edge = [];
    answer = (path) => {
      if (path === "/user") return ok({ ...user, name: SENTINEL });
      if (path === "/repos/acme/web/pulls/7") return ok(pullBody());
      const ci = ciBody(path);
      return ci
        ? ok(ci)
        : {
            ok: true,
            answer: {
              status: 404,
              headers: {},
              body: JSON.stringify({ message: SENTINEL }),
              login: "octo",
            },
          };
    };
    let reads = 0;
    handle = installRemoteGithub(
      {
        async call(request) {
          if (request.path === "/user/installations") {
            reads += 1;
            return ok({
              installations: [
                {
                  id: 1,
                  account: { login: "acme" },
                  repository_selection: "all",
                },
              ],
            });
          }
          edge.push(request.path);
          return answer(request.path);
        },
      },
      { limits: { refreshMs: 1e9, disconnectedRefreshMs: 1e9 } },
    );
    handle.connected(true);
    await vi.waitFor(() => expect(reads).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  it("creates on the proven gateway lane", async () => {
    await clientMode();
    outcomes.set(M, "failure");
    expect(await create(mergeCard())).toBeUndefined();
    expect(edge).toEqual(CREATION);
    expect(calls).toEqual([]);
    expect(only().definition.authority).toEqual({
      route: "gateway-app",
      accountId: 42,
      login: "octo",
    });
  });

  it("a pull request answered under another login saves nothing and reads no CI", async () => {
    await clientMode();
    const base = answer;
    answer = (path) =>
      path === "/repos/acme/web/pulls/7"
        ? ok(pullBody(), "mallory")
        : base(path);
    expect(await create(mergeCard())).toMatch(/another account/);
    expect(edge).toEqual(["/user", "/repos/acme/web/pulls/7"]);
    expect(watchStore.forSession(caller)).toEqual([]);
  });
});

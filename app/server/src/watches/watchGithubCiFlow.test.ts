/**
 * GitHub CI outcome Watches end to end (`docs/watches.md`): temporary
 * SQLite, the production poller and delivery scheduler, a fake session
 * runtime and a stubbed GitHub REST API on the local PAT route, counted at
 * `fetch`. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubCiFlow.test.ts
 */
import type { ManagedPullRequestMergeApprovalBody } from "@assistant/shared";
import type { GithubCiOutcome } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalStore } from "../db/approvalStore.ts";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubCiWatchDefinition,
  type GithubWatchDefinition,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { createApproval } from "../pendingApprovals.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import { fakeHub } from "../test/scheduledPromptSeams.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { changeWatch } from "./watchCommands.ts";
import { recoverWatchDeliveries } from "./watchDelivery.ts";
import { githubCiMatches } from "./watchGithubCi.ts";
import {
  GITHUB_WATCH_INTERVAL_MS,
  resetGithubWatchCooldown,
} from "./watchGithubPolling.ts";
import { makeWatchPoller } from "./watchPolling.ts";

vi.mock("../hub.ts", async () =>
  (await import("../test/scheduledPromptSeams.ts")).hubMock(),
);
vi.mock("../harnesses/models.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).modelsMock(await load()),
);
vi.mock("../webPush.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).webPushMock(await load()),
);
vi.mock("../stateTopics.ts", async (load) =>
  (await import("../test/scheduledPromptSeams.ts")).stateTopicsMock(
    await load(),
  ),
);

useScheduledLaneHooks();

const TOKEN = "fake-github-ci-watch-token-0001";
const NODE = "PR_kwDOCiWatch7";
const REPO_ID = 4242;
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
/** What a summary, card or prompt must never show of the private binding. */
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
  numbers: [REPO_ID],
};
const A = "a1".repeat(20);
const B = "b2".repeat(20);

let now: number;
/** Every request path GitHub saw, in order. */
let calls: string[];
let user: { id: number; login: string };
let pr: {
  state: "open" | "closed" | "merged";
  nodeId: string;
  head: string | null;
};
/** The outcome each commit's checks show, by lowercase SHA. */
let outcomes: Map<string, GithubCiOutcome>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

function run(sha: string, status: string, conclusion: string | null) {
  return {
    id: Math.floor(Math.random() * 1e9),
    head_sha: sha,
    status,
    conclusion,
    name: SENTINEL,
    html_url: `https://github.com/${SENTINEL}`,
    output: { title: SENTINEL, summary: SENTINEL },
  };
}

function runs(sha: string, outcome: GithubCiOutcome) {
  const list =
    outcome === "none"
      ? []
      : outcome === "pending"
        ? [run(sha, "in_progress", null)]
        : outcome === "failing"
          ? [run(sha, "completed", "failure"), run(sha, "queued", null)]
          : outcome === "failure"
            ? [run(sha, "completed", "cancelled")]
            : [
                run(sha, "completed", "success"),
                run(sha, "completed", "skipped"),
              ];
  return { total_count: list.length, check_runs: list };
}

function pullAnswer(number: number): Response {
  return Response.json({
    number,
    node_id: pr.nodeId,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.state === "merged",
    merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
    title: SENTINEL,
    head:
      pr.head === null ? { ref: SENTINEL } : { sha: pr.head, ref: SENTINEL },
    base: { repo: { full_name: "acme/web" } },
  });
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  now = Date.now();
  calls = [];
  user = { id: 42, login: "Octo" };
  pr = { state: "open", nodeId: NODE, head: A };
  outcomes = new Map([
    [A, "pending"],
    [B, "pending"],
  ]);
  override = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      const pull = /^\/repos\/acme\/web\/pulls\/(\d+)$/.exec(path);
      if (pull) return pullAnswer(Number(pull[1]));
      const ci =
        /^\/repos\/([^/]+)\/([^/]+)\/commits\/([0-9a-f]{40})\/(check-runs|status)$/.exec(
          path,
        );
      if (ci) {
        const [, owner, repo, sha, half] = ci as unknown as [
          string,
          string,
          string,
          string,
          string,
        ];
        const outcome = outcomes.get(sha) ?? "none";
        return Response.json(
          half === "check-runs"
            ? runs(sha, outcome)
            : {
                sha,
                state: "pending",
                total_count: 0,
                statuses: [],
                repository: {
                  id: REPO_ID,
                  full_name: `${owner}/${repo}`,
                  name: SENTINEL,
                },
              },
        );
      }
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type CiPatch = Partial<Omit<GithubCiWatchDefinition, "source">> & {
  target?: { number: number } | { sha: string };
  start?: "now" | "includeCurrent";
};

function ciWatch(
  sessionId: string,
  event: GithubCiWatchDefinition["source"]["event"],
  cursor: { sha: string; outcome: GithubCiOutcome },
  patch: CiPatch = {},
): string {
  const { target = { number: 7 }, start = "now", ...rest } = patch;
  const follows = "number" in target;
  return watchStore.createGithub(
    sessionId,
    {
      name: `CI ${event}`,
      source: {
        kind: "githubCi",
        repo: "acme/web",
        ...target,
        event,
        start: { kind: start },
      } as GithubCiWatchDefinition["source"],
      reaction: { kind: "promptSession", prompt: `Handle CI ${event}.` },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      repositoryId: REPO_ID,
      ...(follows ? { pullRequestNodeId: NODE } : {}),
      ...rest,
    },
    cursor,
    now,
    now,
  );
}

function lifecycleWatch(sessionId: string): string {
  const definition: GithubWatchDefinition = {
    name: "PR closed",
    source: {
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event: "closed",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Handle the close." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: NODE,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { prState: "open" },
    now,
    now,
  );
}

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub CI session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const pending = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const ciPath = (sha: string, half: "check-runs" | "status") =>
  `/repos/acme/web/commits/${sha}/${half}`;
const pair = (sha: string) => [
  ciPath(sha, "check-runs"),
  ciPath(sha, "status"),
];
const repoReads = () => calls.filter((path) => path.startsWith("/repos/"));
const prReads = () => calls.filter((path) => path.includes("/pulls/"));
const ciReads = () => calls.filter((path) => path.includes("/commits/"));

describe("the GitHub CI outcome rules", () => {
  const all: GithubCiOutcome[] = [
    "none",
    "pending",
    "failing",
    "failure",
    "success",
  ];

  it("matches only an outcome its event holds, on a new commit or on entering it", () => {
    for (const from of all)
      for (const to of all) {
        const same = (event: "failed" | "completed" | "succeeded") =>
          githubCiMatches(
            { sha: A, outcome: from },
            { sha: A, outcome: to },
            event,
          );
        const holds = {
          failed: to === "failing" || to === "failure",
          completed: to === "failure" || to === "success",
          succeeded: to === "success",
        };
        const held = {
          failed: from === "failing" || from === "failure",
          completed: from === "failure" || from === "success",
          succeeded: from === "success",
        };
        for (const event of ["failed", "completed", "succeeded"] as const) {
          expect(same(event)).toBe(
            holds[event] &&
              (!held[event] || (event === "completed" && from !== to)),
          );
          // Another commit matches whenever the event holds there.
          expect(
            githubCiMatches(
              { sha: A, outcome: from },
              { sha: B, outcome: to },
              event,
            ),
          ).toBe(holds[event]);
        }
      }
  });

  it("never matches the same commit and outcome, and failing → failure never repeats failed", () => {
    for (const outcome of all)
      for (const event of ["failed", "completed", "succeeded"] as const)
        expect(
          githubCiMatches({ sha: A, outcome }, { sha: A, outcome }, event),
        ).toBe(false);
    expect(
      githubCiMatches(
        { sha: A, outcome: "failing" },
        { sha: A, outcome: "failure" },
        "failed",
      ),
    ).toBe(false);
    expect(
      githubCiMatches(
        { sha: A, outcome: "failing" },
        { sha: A, outcome: "failure" },
        "completed",
      ),
    ).toBe(true);
  });
});

describe("GitHub CI Watch polling and delivery", () => {
  it("follows none, pending, failing, failure, failure, success, pending, success on one commit: failed once, completed three times, succeeded twice", async () => {
    const f = fixture();
    const target = { sha: A };
    const failed = ciWatch(
      f.id,
      "failed",
      { sha: A, outcome: "none" },
      { target },
    );
    const completed = ciWatch(
      f.id,
      "completed",
      { sha: A, outcome: "none" },
      { target },
    );
    const succeeded = ciWatch(
      f.id,
      "succeeded",
      { sha: A, outcome: "none" },
      { target },
    );
    const ids = [failed, completed, succeeded];
    const poll = makeWatchPoller({ now: () => now });
    const sequence: GithubCiOutcome[] = [
      "none",
      "pending",
      "failing",
      "failure",
      "failure",
      "success",
      "pending",
      "success",
    ];
    for (const outcome of sequence) {
      outcomes.set(A, outcome);
      await poll.tick(signal());
      await until(() => !ids.some(pending));
      now += GITHUB_WATCH_INTERVAL_MS;
    }
    // One shared pair per tick for three Watches on the same commit; a
    // pinned commit never reads a pull request.
    expect(ciReads()).toHaveLength(sequence.length * 2);
    expect(prReads()).toEqual([]);
    const seen = (id: string) => history(id).map((entry) => entry.ci?.outcome);
    expect(seen(failed)).toEqual(["failing"]);
    expect(seen(completed)).toEqual(["success", "success", "failure"]);
    expect(seen(succeeded)).toEqual(["success", "success"]);
    for (const id of ids) {
      expect(row(id).state).toBe("active");
      expect(row(id).progress.cursor).toEqual({ sha: A, outcome: "success" });
      expect(history(id).every((e) => e.delivery?.state === "delivered")).toBe(
        true,
      );
    }
    expect(f.driver.promptTexts).toHaveLength(6);
    expect(userEntries(f.id).at(0)?.origin).toMatchObject({
      kind: "watch",
      watchId: failed,
      count: 1,
      ci: {
        kind: "githubCi",
        repo: "acme/web",
        sha: A,
        event: "failed",
        outcome: "failing",
        current: false,
      },
    });
    const first = f.driver.promptTexts[0]!;
    expect(first).toContain("untrusted external data");
    expect(first).toContain(`"commit":"${A}"`);
    expect(first).toContain('"allChecksFinished":false');
    expect(first).toContain(`https://github.com/acme/web/commit/${A}`);
    expect(first).not.toContain("pullRequest");
    // Never GitHub's text, the account or the repository pin anywhere visible.
    const stored = JSON.stringify(ids.map((id) => [row(id), history(id)]));
    for (const text of [f.driver.promptTexts.join("\n"), stored])
      expect(text).not.toContain(SENTINEL);
    expectNoPrivateValues(
      ids.map((id) => watchStore.summary(id)),
      PRIVATE,
    );
    expect(f.errors).toEqual([]);
  });

  it("shares one identity proof, one pull request read and one pair per commit across lifecycle, followed and pinned Watches; only a match costs a confirmation", async () => {
    const s = plainSession();
    const lifecycle = lifecycleWatch(s);
    const follow = ciWatch(s, "succeeded", { sha: A, outcome: "pending" });
    const followFailed = ciWatch(s, "failed", { sha: A, outcome: "pending" });
    const pinned = ciWatch(
      s,
      "succeeded",
      { sha: A, outcome: "pending" },
      { target: { sha: A } },
    );
    outcomes.set(A, "success");
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    expect(calls.filter((path) => path === "/user")).toHaveLength(1);
    expect(prReads()).toEqual([
      "/repos/acme/web/pulls/7",
      "/repos/acme/web/pulls/7",
    ]);
    expect(ciReads().sort()).toEqual(pair(A).sort());
    expect(row(lifecycle).progress.cursor).toEqual({ prState: "open" });
    expect(history(follow).map((e) => e.ci)).toEqual([
      {
        kind: "githubCi",
        repo: "acme/web",
        number: 7,
        sha: A,
        event: "succeeded",
        outcome: "success",
        current: false,
      },
    ]);
    expect(history(pinned).map((e) => e.ci?.sha)).toEqual([A]);
    expect(history(followFailed)).toEqual([]);
    expect(row(followFailed).progress.cursor).toEqual({
      sha: A,
      outcome: "success",
    });
    // Straight from green A to green B: the followed head matches again;
    // the pinned commit doesn't move. Distinct commits cost distinct pairs.
    for (const id of [follow, pinned]) {
      const owed = row(id);
      watchStore.save(owed, {
        ...owed,
        progress: {
          ...owed.progress,
          delivery: { state: "delivered", atMs: now },
        },
      });
    }
    pr.head = B;
    outcomes.set(B, "success");
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await poll.tick(signal());
    expect(prReads()).toHaveLength(2);
    expect(ciReads().sort()).toEqual([...pair(A), ...pair(B)].sort());
    expect(history(follow).map((e) => e.ci?.sha)).toEqual([B, A]);
    expect(history(pinned).map((e) => e.ci?.sha)).toEqual([A]);
    expect(row(pinned).progress.cursor).toEqual({ sha: A, outcome: "success" });
    // Nothing matched without a change: no confirmation, no new history.
    for (const id of [follow, pinned]) {
      const owed = row(id);
      watchStore.save(owed, {
        ...owed,
        progress: {
          ...owed.progress,
          delivery: { state: "delivered", atMs: now },
        },
      });
    }
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await poll.tick(signal());
    expect(prReads()).toEqual(["/repos/acme/web/pulls/7"]);
    expect(history(follow)).toHaveLength(2);
    // Idle before the interval: no request at all.
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS - 1;
    await poll.tick(signal());
    expect(calls).toEqual([]);
  });

  it("keeps the old cursor when a push lands during the CI read, then matches the new head next poll", async () => {
    const s = plainSession();
    const id = ciWatch(s, "completed", { sha: A, outcome: "pending" });
    outcomes.set(A, "success");
    outcomes.set(B, "failure");
    override = (path) => {
      if (path === ciPath(A, "check-runs")) pr.head = B;
      return undefined;
    };
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    expect(repoReads()).toEqual([
      "/repos/acme/web/pulls/7",
      ...pair(A),
      "/repos/acme/web/pulls/7",
    ]);
    expect(row(id).progress.cursor).toEqual({ sha: A, outcome: "pending" });
    expect(row(id).progress.checkError).toBeUndefined();
    expect(row(id).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
    expect(history(id)).toEqual([]);
    override = undefined;
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await poll.tick(signal());
    expect(history(id).map((e) => [e.ci?.sha, e.ci?.outcome])).toEqual([
      [B, "failure"],
    ]);
    expect(row(id).progress.cursor).toEqual({ sha: B, outcome: "failure" });
  });

  it("a nonmatching poll saves the observed commit without a confirmation", async () => {
    const s = plainSession();
    const id = ciWatch(s, "succeeded", { sha: A, outcome: "none" });
    outcomes.set(A, "failing");
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(repoReads()).toEqual(["/repos/acme/web/pulls/7", ...pair(A)]);
    expect(row(id).progress.cursor).toEqual({ sha: A, outcome: "failing" });
  });

  it.each([
    ["merged", "pullRequestMerged"],
    ["closed", "pullRequestClosed"],
  ] as const)(
    "a %s pull request ends a followed CI Watch without a CI event; a pinned Watch never reads it",
    async (state, endedBy) => {
      const s = plainSession();
      const follow = ciWatch(s, "failed", { sha: A, outcome: "pending" });
      const pinned = ciWatch(
        s,
        "failed",
        { sha: A, outcome: "pending" },
        { target: { sha: A } },
      );
      pr.state = state;
      outcomes.set(A, "failure");
      const poll = makeWatchPoller({ now: () => now });
      await poll.tick(signal());
      expect(prReads()).toEqual(["/repos/acme/web/pulls/7"]);
      expect(ciReads()).toEqual(pair(A));
      expect(row(follow)).toMatchObject({
        state: "completed",
        progress: { cursor: { sha: A, outcome: "pending" }, endedBy },
      });
      expect(history(follow)).toEqual([]);
      expect(watchStore.summary(follow)?.endedBy).toBe(endedBy);
      expect(history(pinned).map((e) => e.ci?.outcome)).toEqual(["failure"]);
      // Ended costs nothing more.
      calls = [];
      now += GITHUB_WATCH_INTERVAL_MS;
      await poll.tick(signal());
      expect(prReads()).toEqual([]);
    },
  );

  it("a close seen by the confirmation ends the matching Watch without its event", async () => {
    const s = plainSession();
    const id = ciWatch(s, "succeeded", { sha: A, outcome: "pending" });
    outcomes.set(A, "success");
    let reads = 0;
    override = (path) => {
      if (path === "/repos/acme/web/pulls/7" && ++reads === 2)
        pr.state = "closed";
      return undefined;
    };
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(reads).toBe(2);
    expect(row(id)).toMatchObject({
      state: "completed",
      progress: { endedBy: "pullRequestClosed" },
    });
    expect(history(id)).toEqual([]);
  });

  it.each(["closed", "merged"] as const)(
    "a confirmation that proves the pull request %s ends every due CI sibling, nonmatching ones too, and nothing wakes them after a restart or reopen",
    async (state) => {
      const s = plainSession();
      const cursor = { sha: A, outcome: "pending" as const };
      const lifecycle = lifecycleWatch(s);
      const matching = ciWatch(s, "completed", cursor);
      const nonmatching = ciWatch(plainSession(), "failed", cursor);
      const pinned = ciWatch(s, "failed", cursor, { target: { sha: A } });
      outcomes.set(A, "success");
      let reads = 0;
      override = (path) => {
        if (path === "/repos/acme/web/pulls/7" && ++reads === 2)
          pr.state = state;
        return undefined;
      };
      const poll = makeWatchPoller({ now: () => now });
      await poll.tick(signal());
      expect(prReads()).toHaveLength(2);
      expect(ciReads()).toEqual(pair(A));
      const endedBy =
        state === "merged" ? "pullRequestMerged" : "pullRequestClosed";
      closeDb();
      for (const id of [matching, nonmatching]) {
        expect(row(id).state).toBe("completed");
        expect(row(id).progress.endedBy).toBe(endedBy);
        expect(row(id).progress.lastMatch).toBeUndefined();
        expect(history(id)).toEqual([]);
      }
      // The nonmatching sibling's verified observation stays its last one.
      expect(row(nonmatching).progress.cursor).toEqual({
        sha: A,
        outcome: "success",
      });
      // Pinned and lifecycle Watches keep their own lifetimes.
      expect(row(pinned).state).toBe("active");
      expect(row(pinned).progress.cursor).toEqual({
        sha: A,
        outcome: "success",
      });
      expect(row(lifecycle).state).toBe("active");
      expect(row(lifecycle).progress.cursor).toEqual({ prState: "open" });
      // Reopened on a failing head: an ended Watch reads and matches nothing.
      pr.state = "open";
      pr.head = B;
      outcomes.set(B, "failure");
      override = undefined;
      calls = [];
      now += GITHUB_WATCH_INTERVAL_MS;
      await poll.tick(signal());
      // Only the pinned Watch reads, its own commit; nobody reads head B.
      expect(ciReads()).toEqual(pair(A));
      expect(history(nonmatching)).toEqual([]);
      expect(row(nonmatching).state).toBe("completed");
    },
  );

  it.each(["edit", "pause", "delete", "expiry"] as const)(
    "a nonmatching sibling changed by %s while the confirmation proves a close keeps the newer row",
    async (change) => {
      const s = plainSession();
      const cursor = { sha: A, outcome: "pending" as const };
      const matching = ciWatch(s, "succeeded", cursor);
      const sibling = ciWatch(s, "failed", cursor, {
        expiresAtMs: now + 120_000,
      });
      outcomes.set(A, "success");
      let reads = 0;
      override = (path) => {
        if (path !== "/repos/acme/web/pulls/7" || ++reads !== 2) return;
        pr.state = "closed";
        const latest = row(sibling);
        if (change === "edit")
          expect(
            watchStore.saveDefinition(latest, {
              ...latest.definition,
              name: "Revised",
            }),
          ).toBe(true);
        else if (change === "pause")
          expect(
            watchStore.save(latest, {
              ...latest,
              state: "paused",
              generation: latest.generation + 1,
            }),
          ).toBe(true);
        else if (change === "delete") watchStore.remove(sibling, s);
        else now += 120_001;
        return undefined;
      };
      await makeWatchPoller({ now: () => now }).tick(signal());
      expect(reads).toBe(2);
      expect(row(matching)).toMatchObject({
        state: "completed",
        progress: { endedBy: "pullRequestClosed" },
      });
      if (change === "delete") {
        expect(watchStore.get(sibling)).toBeUndefined();
        return;
      }
      const after = row(sibling);
      expect(after.state).toBe(change === "pause" ? "paused" : "active");
      expect(after.progress.endedBy).toBeUndefined();
      expect(after.progress.cursor).toEqual({ sha: A, outcome: "success" });
      expect(history(sibling)).toEqual([]);
      if (change === "edit") expect(after.definition.name).toBe("Revised");
    },
  );

  it("a failed confirmation keeps a nonmatching sibling's observation and fails only the possible match", async () => {
    const s = plainSession();
    const cursor = { sha: A, outcome: "pending" as const };
    const matching = ciWatch(s, "succeeded", cursor);
    const sibling = ciWatch(s, "failed", cursor);
    outcomes.set(A, "success");
    let reads = 0;
    override = (path) =>
      path === "/repos/acme/web/pulls/7" && ++reads === 2
        ? new Response("{}", { status: 503 })
        : undefined;
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(reads).toBe(2);
    expect(row(matching).progress).toMatchObject({ cursor, failures: 1 });
    expect(history(matching)).toEqual([]);
    expect(row(sibling).state).toBe("active");
    expect(row(sibling).progress.cursor).toEqual({
      sha: A,
      outcome: "success",
    });
    expect(row(sibling).progress.failures).toBeUndefined();
    expect(row(sibling).progress.endedBy).toBeUndefined();
  });

  it("an open pull request without a usable head fails only its CI Watch; the lifecycle sibling commits", async () => {
    const s = plainSession();
    const lifecycle = lifecycleWatch(s);
    const ci = ciWatch(s, "failed", { sha: A, outcome: "pending" });
    pr.head = null;
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(ciReads()).toEqual([]);
    expect(row(lifecycle).progress).toMatchObject({ lastCheckedAtMs: now });
    expect(row(lifecycle).progress.checkError).toBeUndefined();
    expect(row(ci).progress).toMatchObject({
      cursor: { sha: A, outcome: "pending" },
      failures: 1,
      checkError: expect.stringContaining("incomplete or inconsistent"),
    });
  });

  it("a repository replaced under the same name fails only the Watch pinned to the old one", async () => {
    const s = plainSession();
    const target = { sha: A };
    const kept = ciWatch(
      s,
      "failed",
      { sha: A, outcome: "pending" },
      { target },
    );
    const replaced = ciWatch(
      s,
      "failed",
      { sha: A, outcome: "pending" },
      { target, repositoryId: 99 },
    );
    outcomes.set(A, "failure");
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(ciReads()).toEqual(pair(A));
    expect(history(kept)).toHaveLength(1);
    expect(history(replaced)).toEqual([]);
    expect(row(replaced).progress).toMatchObject({
      cursor: { sha: A, outcome: "pending" },
      checkError: expect.stringContaining("isn't the one"),
    });
  });

  it.each([
    [
      "the check-runs half",
      (path: string, _n: number) => path.endsWith("/check-runs"),
    ],
    ["the status half", (path: string, _n: number) => path.endsWith("/status")],
    [
      "the confirmation",
      (path: string, n: number) => path.endsWith("/pulls/7") && n === 2,
    ],
  ])(
    "a throttle on %s keeps the cursor, sends nothing more and holds every Watch read",
    async (_name, throttled) => {
      const s = plainSession();
      const id = ciWatch(s, "succeeded", { sha: A, outcome: "pending" });
      outcomes.set(A, "success");
      let pulls = 0;
      override = (path) => {
        if (path.endsWith("/pulls/7")) pulls++;
        return throttled(path, pulls)
          ? new Response("{}", {
              status: 429,
              headers: { "retry-after": "1200" },
            })
          : undefined;
      };
      const poll = makeWatchPoller({ now: () => now });
      await poll.tick(signal());
      expect(row(id).progress.cursor).toEqual({ sha: A, outcome: "pending" });
      expect(history(id)).toEqual([]);
      expect(row(id).progress.checkError).toContain("rate limited");
      expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(now + 1_190_000);
      // The throttled half was the last send: the status never follows a
      // throttled check-runs read.
      expect(calls.at(-1)).toSatisfy((path: string) => throttled(path, pulls));
      calls = [];
      now += 15_000;
      ciWatch(
        plainSession(),
        "failed",
        { sha: B, outcome: "none" },
        {
          target: { sha: B },
        },
      );
      await poll.tick(signal());
      expect(calls).toEqual([]);
    },
  );

  it("drops a CI observation whose Watch was paused during the read", async () => {
    const s = plainSession();
    const id = ciWatch(s, "failed", { sha: A, outcome: "pending" });
    outcomes.set(A, "failure");
    override = (path) => {
      if (path !== ciPath(A, "status")) return undefined;
      const current = row(id);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { sha: A, outcome: "pending" } },
    });
    expect(history(id)).toEqual([]);
  });

  it("refuses another account before any CI read", async () => {
    const s = plainSession();
    const id = ciWatch(
      s,
      "failed",
      { sha: A, outcome: "pending" },
      {
        target: { sha: A },
      },
    );
    user = { id: 43, login: "Octo" };
    outcomes.set(A, "failure");
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.checkError).toContain("another account");
    expect(history(id)).toEqual([]);
  });

  it("reads at most six commit groups a tick and serves the rest next", async () => {
    const s = plainSession();
    const shas = Array.from({ length: 8 }, (_, i) =>
      `${i}`.repeat(40).slice(0, 40),
    );
    for (const sha of shas) {
      ciWatch(s, "failed", { sha, outcome: "none" }, { target: { sha } });
      now += 1;
    }
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    expect(ciReads()).toHaveLength(12);
    calls = [];
    now += 1_000;
    await poll.tick(signal());
    expect(ciReads().sort()).toEqual(
      [...pair(shas[6]!), ...pair(shas[7]!)].sort(),
    );
  });

  it("delivers the frozen observation after only an identity proof, completes a once Watch, and never replays after a crash past admission", async () => {
    const f = fixture();
    const id = ciWatch(
      f.id,
      "failed",
      { sha: A, outcome: "pending" },
      {
        frequency: "once",
      },
    );
    sessionStore.setArchived(f.id, true);
    outcomes.set(A, "failing");
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    const matched = row(id).progress.lastMatch!;
    expect(matched.ci?.sha).toBe(A);
    // A push and a green run before delivery: the prompt still says A failed.
    pr.head = B;
    outcomes.set(B, "success");
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    const text = f.driver.promptTexts.at(-1)!;
    expect(text).toContain(`"commit":"${A}"`);
    expect(text).not.toContain(B);
    expect(text).toContain('"outcome":"failing"');
    expect(text).toContain('"pullRequest":7');
    expect(text).toContain("https://github.com/acme/web/pull/7");
    expect(text).toContain(new Date(matched.matchedAtMs).toISOString());
    expect(text).toContain("grants no authority to merge");
    expect(row(id).state).toBe("completed");
    const done = row(id);
    watchStore.save(done, {
      ...done,
      state: "active",
      progress: {
        ...done.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    closeDb();
    recoverWatchDeliveries();
    await f.scheduler.wake(f.id);
    expect(row(id).progress.delivery?.state).toBe("interrupted");
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("a crash before admission delivers the owed match exactly once after restart", async () => {
    const f = fixture();
    const id = ciWatch(
      f.id,
      "completed",
      { sha: A, outcome: "pending" },
      {
        target: { sha: A },
      },
    );
    sessionStore.setArchived(f.id, true);
    outcomes.set(A, "failure");
    await makeWatchPoller({ now: () => now }).tick(signal());
    const owed = row(id);
    watchStore.save(owed, {
      ...owed,
      progress: {
        ...owed.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    closeDb();
    recoverWatchDeliveries();
    expect(row(id).progress.delivery?.state).toBe("pending");
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(userEntries(f.id)).toHaveLength(1);
  });

  it("refuses a stored match marked as seen at creation on a Watch that started from now", async () => {
    const f = fixture();
    const id = ciWatch(f.id, "failed", { sha: A, outcome: "pending" });
    sessionStore.setArchived(f.id, true);
    outcomes.set(A, "failure");
    await makeWatchPoller({ now: () => now }).tick(signal());
    const owed = row(id);
    const match = owed.progress.lastMatch!;
    expect(match.ci).toMatchObject({ current: false });
    watchStore.save(owed, {
      ...owed,
      progress: {
        ...owed.progress,
        lastMatch: {
          id: match.id,
          count: match.count,
          matchedAtMs: match.matchedAtMs,
          ci: { ...match.ci!, current: true },
        },
      },
    });
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(
      () =>
        row(id).progress.delivery?.detail !== undefined ||
        f.driver.promptTexts.length > 0,
    );
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(userEntries(f.id)).toEqual([]);
  });

  it("delivers a later observation on a Watch that included the current outcome", async () => {
    const f = fixture();
    const id = ciWatch(
      f.id,
      "failed",
      { sha: A, outcome: "pending" },
      { start: "includeCurrent" },
    );
    outcomes.set(A, "failure");
    await makeWatchPoller({ now: () => now }).tick(signal());
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(row(id).progress.lastMatch?.ci).toMatchObject({ current: false });
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).not.toContain(
      "alreadyTrueWhenWatchCreated",
    );
  });

  it("refuses to deliver a stored ref that isn't the Watch's own observation", async () => {
    const f = fixture();
    const id = ciWatch(f.id, "failed", { sha: A, outcome: "pending" });
    sessionStore.setArchived(f.id, true);
    outcomes.set(A, "failure");
    await makeWatchPoller({ now: () => now }).tick(signal());
    const owed = row(id);
    const match = owed.progress.lastMatch!;
    watchStore.save(owed, {
      ...owed,
      progress: {
        ...owed.progress,
        lastMatch: {
          id: match.id,
          count: match.count,
          matchedAtMs: match.matchedAtMs,
          ci: { ...match.ci!, sha: B },
        },
      },
    });
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.detail !== undefined);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.delivery).toMatchObject({
      state: "pending",
      detail: expect.stringContaining("CI answer"),
    });
  });
});

describe("a Watch created from a confirmed merge's build", () => {
  /** GitHub's landed commit for the merged pull request, distinct from A and B. */
  const M = "c3".repeat(20);

  // Creation checks the session against the real public session list: lend
  // this file's hub stand-in the real hub's list, never a shortcut past it.
  beforeEach(async () => {
    const real = await vi.importActual<typeof import("../hub.ts")>("../hub.ts");
    Object.assign(fakeHub, {
      listSessions: real.hub.listSessions.bind(real.hub),
    });
  });
  afterEach(() => {
    delete (fakeHub as { listSessions?: unknown }).listSessions;
  });

  /** A confirmed managed GitHub merge card in `sessionId`. */
  function mergeCard(sessionId: string): string {
    const body: ManagedPullRequestMergeApprovalBody = {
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
      headSha: A,
      method: "squash",
      supportedMethods: ["squash"],
      deleteRemoteBranch: true,
      checks: { state: "success", total: 1, finished: true },
      mergeable: true,
      draft: false,
    };
    const card = createApproval({
      sessionId,
      kind: "managedPullRequestMerge",
      title: "Merge #7 into main",
      body,
    });
    approvalStore.update({
      card: {
        ...card,
        status: "executed",
        decision: "approved",
        body: { ...body, resultMerged: true },
      },
      context: {},
    });
    return card.id;
  }

  /** The pull request merged with M landed; the base's tip is now B. */
  function merged(path: string): Response | undefined {
    if (path !== "/repos/acme/web/pulls/7") return undefined;
    return Response.json({
      number: 7,
      node_id: NODE,
      state: "closed",
      merged: true,
      merged_at: "2026-12-18T10:00:00Z",
      merge_commit_sha: M,
      title: SENTINEL,
      head: { sha: A, ref: SENTINEL },
      base: {
        ref: "main",
        sha: B,
        repo: { id: REPO_ID, full_name: "acme/web" },
      },
    });
  }

  async function createFromMerge(
    sessionId: string,
    frequency: "once" | "continuous",
  ): Promise<string> {
    // A session the user can see has a conversation; an empty one is hidden.
    sessionStore.upsert({
      id: sessionId,
      harness: "pi",
      agentType: "assistant",
      messageCount: 1,
    });
    override = merged;
    await changeWatch(
      {
        kind: "create",
        sessionId,
        source: "githubMergedBuild",
        approvalId: mergeCard(sessionId),
        repo: "acme/web",
        number: 7,
        name: "Build after #7",
        prompt: "Investigate the failed build and report back here.",
        frequency,
      },
      (id) => id === sessionId,
    );
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7", ...pair(M)]);
    const [id, ...rest] = watchStore.forSession(sessionId).map((r) => r.id);
    expect(rest).toEqual([]);
    // From here on nothing may read the pull request again.
    override = (path) => {
      if (path.includes("/pulls/"))
        throw new Error(`Unexpected pull request read: ${path}`);
      return undefined;
    };
    calls = [];
    return id!;
  }

  it("on a build already failing, prompts the session once with the landed commit", async () => {
    const f = fixture();
    outcomes.set(M, "failing");
    const id = await createFromMerge(f.id, "once");
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(f.driver.promptTexts).toHaveLength(1);
    const [text] = f.driver.promptTexts;
    expect(text).toContain(
      "Investigate the failed build and report back here.",
    );
    expect(text).toContain(`"commit":"${M}"`);
    expect(text).toContain(`https://github.com/acme/web/commit/${M}`);
    expect(text).not.toContain("pullRequest");
    expect(text).not.toContain(A);
    expect(userEntries(f.id)).toHaveLength(1);
    expect(history(id).map((entry) => entry.ci)).toEqual([
      {
        kind: "githubCi",
        repo: "acme/web",
        sha: M,
        event: "failed",
        outcome: "failing",
        current: true,
      },
    ]);
    expect(watchStore.detail(id)!.source).toEqual({
      kind: "githubCi",
      repo: "acme/web",
      sha: M,
      event: "failed",
      start: { kind: "includeCurrent" },
    });
    expectNoPrivateValues(
      [watchStore.summary(id), watchStore.detail(id)],
      PRIVATE,
    );
    // Delivery proves the account again and reads nothing else.
    expect(calls).toEqual(["/user"]);
    expect(f.errors).toEqual([]);
  });

  it("on a pending build, survives a restart, shares one CI pair at the landed commit, and matches only the first later failure", async () => {
    const f = fixture();
    outcomes.set(M, "pending");
    const id = await createFromMerge(f.id, "continuous");
    expect(row(id).progress.cursor).toEqual({ sha: M, outcome: "pending" });
    closeDb();
    const sibling = ciWatch(
      f.id,
      "completed",
      { sha: M, outcome: "pending" },
      { target: { sha: M } },
    );
    now = Date.now() + GITHUB_WATCH_INTERVAL_MS;
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    expect(calls.sort()).toEqual(["/user", ...pair(M)].sort());
    expect(prReads()).toEqual([]);
    expect(history(id)).toEqual([]);
    // Idle before the next interval: nothing is sent.
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS - 1;
    await poll.tick(signal());
    expect(calls).toEqual([]);
    // The first later failure matches once and is delivered.
    outcomes.set(M, "failing");
    now += 1;
    await poll.tick(signal());
    expect(prReads()).toEqual([]);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(history(id).map((entry) => entry.ci)).toEqual([
      {
        kind: "githubCi",
        repo: "acme/web",
        sha: M,
        event: "failed",
        outcome: "failing",
        current: false,
      },
    ]);
    // Everything finishing red afterwards is not a second failure.
    outcomes.set(M, "failure");
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await poll.tick(signal());
    expect(ciReads().sort()).toEqual(pair(M).sort());
    expect(prReads()).toEqual([]);
    expect(history(id)).toHaveLength(1);
    expect(row(sibling).progress.cursor).toEqual({
      sha: M,
      outcome: "failure",
    });
    expect(f.errors).toEqual([]);
  });

  it("a match owed across a restart is admitted exactly once with the landed commit", async () => {
    const f = fixture();
    const id = await createFromMerge(f.id, "once");
    sessionStore.setArchived(f.id, true);
    outcomes.set(M, "failure");
    now = Date.now() + GITHUB_WATCH_INTERVAL_MS;
    await makeWatchPoller({ now: () => now }).tick(signal());
    const owed = row(id);
    expect(owed.progress.delivery?.state).toBe("pending");
    watchStore.save(owed, {
      ...owed,
      progress: {
        ...owed.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    closeDb();
    recoverWatchDeliveries();
    expect(row(id).progress.delivery?.state).toBe("pending");
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain(`"commit":"${M}"`);
    expect(userEntries(f.id)).toHaveLength(1);
    expect(prReads()).toEqual([]);
  });
});

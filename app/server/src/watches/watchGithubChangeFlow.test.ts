/**
 * GitHub pull request head change and conflict Watches end to end
 * (`docs/watches.md`): temporary SQLite, the production poller and delivery
 * scheduler, a fake session runtime and a stubbed GitHub REST API on the
 * local PAT route, counted at `fetch`. No live GitHub, credentials or model
 * calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubChangeFlow.test.ts
 */
import { createHash } from "node:crypto";
import type {
  GithubCiOutcome,
  GithubPullRequestEventRef,
  WatchMatchBatch,
} from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubCiWatchDefinition,
  type GithubWatchCursor,
  type GithubWatchDefinition,
} from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { recoverWatchDeliveries } from "./watchDelivery.ts";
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

const TOKEN = "fake-github-change-watch-token-0001";
const NODE = "PR_kwDOChange7";
const REPO_ID = 4242;
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const BASE = "SENTINEL-BASE-BRANCH";
/** What a summary, card or prompt must never show of the private binding. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "repositoryId",
    "pullRequestNodeId",
    "baseKey",
  ],
  texts: [NODE, TOKEN, SENTINEL, "local-pat", '"accountId"'],
  values: ["octo"],
  numbers: [REPO_ID],
};
const A = "a1".repeat(20);
const B = "b2".repeat(20);
const C = "c3".repeat(20);
const keyOf = (ref: string) => createHash("sha256").update(ref).digest("hex");

let now: number;
/** Every request path GitHub saw, in order. */
let calls: string[];
let user: { id: number; login: string };
/** What GitHub answers for acme/web#7; `"absent"` leaves `mergeable` out. */
let pr: {
  state: "open" | "closed" | "merged";
  head: string | null;
  mergeable: boolean | null | "absent";
  baseRef: string;
  baseSha: string;
};
let outcomes: Map<string, GithubCiOutcome>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

function pullAnswer(): Response {
  return Response.json({
    number: 7,
    node_id: NODE,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.state === "merged",
    merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
    title: SENTINEL,
    body: SENTINEL,
    head:
      pr.head === null ? { ref: SENTINEL } : { sha: pr.head, ref: SENTINEL },
    base: {
      ref: pr.baseRef,
      sha: pr.baseSha,
      repo: { full_name: "acme/web" },
    },
    ...(pr.mergeable === "absent" ? {} : { mergeable: pr.mergeable }),
    mergeable_state: SENTINEL,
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
  pr = {
    state: "open",
    head: A,
    mergeable: true,
    baseRef: BASE,
    baseSha: "e".repeat(40),
  };
  outcomes = new Map();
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
      if (path === "/repos/acme/web/pulls/7") return pullAnswer();
      const ci =
        /^\/repos\/acme\/web\/commits\/([0-9a-f]{40})\/(check-runs|status)$/.exec(
          path,
        );
      if (ci) {
        const [, sha, half] = ci as unknown as [string, string, string];
        const outcome = outcomes.get(sha) ?? "pending";
        const run = (conclusion: string | null) => ({
          id: 1,
          head_sha: sha,
          status: conclusion === null ? "in_progress" : "completed",
          conclusion,
          name: SENTINEL,
        });
        return Response.json(
          half === "check-runs"
            ? {
                total_count: 1,
                check_runs: [
                  run(
                    outcome === "success"
                      ? "success"
                      : outcome === "failure"
                        ? "failure"
                        : null,
                  ),
                ],
              }
            : {
                sha,
                state: "pending",
                total_count: 0,
                statuses: [],
                repository: { id: REPO_ID, full_name: "acme/web" },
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

type Event = GithubWatchDefinition["source"]["event"];

function watch(
  sessionId: string,
  event: Event,
  cursor: GithubWatchCursor,
  patch: Partial<Omit<GithubWatchDefinition, "source">> = {},
): string {
  return watchStore.createGithub(
    sessionId,
    {
      name: `PR ${event}`,
      source: {
        kind: "githubPullRequestState",
        repo: "acme/web",
        number: 7,
        event,
        start: { kind: "now" },
      },
      reaction: { kind: "promptSession", prompt: `Handle the ${event} PR.` },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      pullRequestNodeId: NODE,
      ...patch,
    },
    cursor,
    now,
    now,
  );
}

const headWatch = (sessionId: string, head = A, patch = {}) =>
  watch(sessionId, "headChanged", { prState: "open", headSha: head }, patch);
const conflictWatch = (
  sessionId: string,
  conflict: GithubWatchCursor["conflict"] = { state: "clear" },
  patch = {},
) => watch(sessionId, "conflict", { prState: "open", conflict }, patch);

function ciWatch(sessionId: string): string {
  const definition: GithubCiWatchDefinition = {
    name: "CI succeeded",
    source: {
      kind: "githubCi",
      repo: "acme/web",
      number: 7,
      event: "succeeded",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "Handle CI." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    repositoryId: REPO_ID,
    pullRequestNodeId: NODE,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { sha: A, outcome: "pending" },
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
    title: "GitHub change session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const conflictOf = (id: string) =>
  (row(id).progress.cursor as GithubWatchCursor).conflict;
const pending = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const refs = (id: string) =>
  history(id)
    .map((entry) => entry.pullRequest)
    .reverse();
const prReads = () => calls.filter((path) => path.includes("/pulls/"));
const ciReads = () => calls.filter((path) => path.includes("/commits/"));

/** Settle an owed match as delivered without a session, as a user's would. */
function settle(id: string): void {
  const owed = row(id);
  watchStore.save(owed, {
    ...owed,
    progress: { ...owed.progress, delivery: { state: "delivered", atMs: now } },
  });
}

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

describe("head change Watches", () => {
  it("A, A, B, B, A on a continuous Watch prompts exactly A→B and B→A, each delivered once with both full SHAs", async () => {
    const f = fixture();
    const id = headWatch(f.id);
    const poll = makeWatchPoller({ now: () => now });
    for (const head of [A, A, B, B, A]) {
      pr.head = head;
      // A change to the base or mergeability alone is irrelevant.
      pr.baseSha = head.slice(0, 1).repeat(40);
      pr.mergeable = head === B ? false : true;
      await poll.tick(signal());
      await until(() => !pending(id));
      now += GITHUB_WATCH_INTERVAL_MS;
    }
    expect(prReads()).toHaveLength(5);
    // One proof per poll, and one per delivery, which reads nothing else.
    expect(calls.filter((path) => path === "/user")).toHaveLength(5 + 2);
    expect(ciReads()).toEqual([]);
    expect(refs(id)).toEqual([
      {
        kind: "githubPullRequestState",
        repo: "acme/web",
        number: 7,
        event: "headChanged",
        current: false,
        headSha: B,
        previousHeadSha: A,
      },
      {
        kind: "githubPullRequestState",
        repo: "acme/web",
        number: 7,
        event: "headChanged",
        current: false,
        headSha: A,
        previousHeadSha: B,
      },
    ]);
    expect(history(id).every((e) => e.delivery?.state === "delivered")).toBe(
      true,
    );
    expect(row(id).progress.cursor).toEqual({ prState: "open", headSha: A });
    expect(f.driver.promptTexts).toHaveLength(2);
    const first = f.driver.promptTexts[0]!;
    expect(first).toContain("untrusted external data");
    expect(first).toContain(`"previousHead":"${A}"`);
    expect(first).toContain(`"head":"${B}"`);
    expect(first).toContain(`https://github.com/acme/web/commit/${B}`);
    expect(first).toContain("https://github.com/acme/web/pull/7");
    expect(first).toContain("nothing about who pushed");
    expect(first).toContain("grants no authority to review, merge or change");
    expect(userEntries(f.id).at(0)?.origin).toMatchObject({
      kind: "watch",
      watchId: id,
      pullRequest: { event: "headChanged", headSha: B, previousHeadSha: A },
    });
    const stored = JSON.stringify([row(id), history(id)]);
    for (const text of [f.driver.promptTexts.join("\n"), stored]) {
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(BASE);
    }
    expectNoPrivateValues([watchStore.summary(id), history(id)], PRIVATE);
    expect(f.errors).toEqual([]);
  });

  it("an uppercase head of the same commit never matches", async () => {
    const s = plainSession();
    const id = headWatch(s);
    pr.head = A.toUpperCase();
    await tick();
    expect(history(id)).toEqual([]);
    expect(row(id).progress.cursor).toEqual({ prState: "open", headSha: A });
  });

  it("a failed read, then a missing head, keep the cursor; the next usable head still compares with A", async () => {
    const s = plainSession();
    const id = headWatch(s);
    override = (path) =>
      path.includes("/pulls/")
        ? Response.json({ message: SENTINEL }, { status: 500 })
        : undefined;
    await tick();
    expect(row(id).progress).toMatchObject({
      cursor: { prState: "open", headSha: A },
      failures: 1,
      checkError: expect.any(String),
    });
    override = undefined;
    pr.head = null;
    now = row(id).nextCheckAtMs;
    await tick();
    expect(row(id).progress).toMatchObject({
      cursor: { prState: "open", headSha: A },
      failures: 2,
      checkError:
        "GitHub returned an incomplete or inconsistent answer for this pull request.",
    });
    pr.head = B;
    now = row(id).nextCheckAtMs;
    await tick();
    expect(refs(id).map((ref) => [ref?.previousHeadSha, ref?.headSha])).toEqual(
      [[A, B]],
    );
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.checkError).toBeUndefined();
  });

  it("a pending match stays frozen: a later push neither replaces it nor reaches its prompt, and only an identity proof is read to deliver", async () => {
    const f = fixture();
    const id = headWatch(f.id, A, { frequency: "once" });
    sessionStore.setArchived(f.id, true);
    pr.head = B;
    await tick();
    const owed = row(id).progress.lastMatch!;
    expect(owed.pullRequest).toMatchObject({ headSha: B, previousHeadSha: A });
    // A push and a later due check while owed: no read, no replacement.
    pr.head = C;
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
    expect(row(id).progress.lastMatch).toEqual(owed);
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    const text = f.driver.promptTexts.at(-1)!;
    expect(text).toContain(`"head":"${B}"`);
    expect(text).not.toContain(C);
    expect(text).toContain(new Date(owed.matchedAtMs).toISOString());
    expect(row(id).state).toBe("completed");
  });

  it("a restart between checks keeps the saved head, and a crash before admission delivers exactly once", async () => {
    const f = fixture();
    const id = headWatch(f.id);
    await tick();
    closeDb();
    expect(row(id).progress.cursor).toEqual({ prState: "open", headSha: A });
    sessionStore.setArchived(f.id, true);
    pr.head = B;
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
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
});

describe("conflict Watches", () => {
  it("true, false, null, false, false, false, true, false, false on one head and base branch matches only the 5th and 9th check", async () => {
    const f = fixture();
    const id = conflictWatch(f.id);
    const poll = makeWatchPoller({ now: () => now });
    const matchedAt: number[] = [];
    const sequence = [
      true,
      false,
      null,
      false,
      false,
      false,
      true,
      false,
      false,
    ];
    for (const [i, mergeable] of sequence.entries()) {
      pr.mergeable = mergeable;
      // The base branch's tip moves every check; only its name counts.
      pr.baseSha = String(i).repeat(40);
      const before = history(id).length;
      await poll.tick(signal());
      await until(() => !pending(id));
      if (history(id).length > before) matchedAt.push(i + 1);
      now += GITHUB_WATCH_INTERVAL_MS;
    }
    expect(matchedAt).toEqual([5, 9]);
    expect(refs(id)).toEqual([
      {
        kind: "githubPullRequestState",
        repo: "acme/web",
        number: 7,
        event: "conflict",
        current: false,
        headSha: A,
      },
      {
        kind: "githubPullRequestState",
        repo: "acme/web",
        number: 7,
        event: "conflict",
        current: false,
        headSha: A,
      },
    ]);
    expect(prReads()).toHaveLength(sequence.length);
    expect(row(id).progress.cursor).toEqual({
      prState: "open",
      conflict: { state: "conflicting", headSha: A },
    });
    expect(f.driver.promptTexts).toHaveLength(2);
    const text = f.driver.promptTexts[0]!;
    expect(text).toContain(`"event":"conflict"`);
    expect(text).toContain(`"head":"${A}"`);
    expect(text).toContain("Two consecutive checks");
    expect(text).not.toContain(BASE);
    expect(text).not.toContain(keyOf(BASE));
    expectNoPrivateValues([watchStore.summary(id), history(id)], PRIVATE);
    expect(f.errors).toEqual([]);
  });

  it("a conflict already showing at creation stays silent until a check sees it clear, then two conflicting checks", async () => {
    const s = plainSession();
    const id = conflictWatch(s, { state: "conflicting" });
    for (const mergeable of [false, false, null, false]) {
      pr.mergeable = mergeable;
      await tick();
      now += GITHUB_WATCH_INTERVAL_MS;
    }
    expect(history(id)).toEqual([]);
    expect(row(id).progress.cursor).toEqual({
      prState: "open",
      conflict: { state: "conflicting" },
    });
    for (const mergeable of [true, false, false]) {
      pr.mergeable = mergeable;
      await tick();
      now += GITHUB_WATCH_INTERVAL_MS;
    }
    expect(refs(id).map((ref) => ref?.event)).toEqual(["conflict"]);
  });

  it.each([
    ["a push", (): void => void (pr.head = B), B],
    ["a retarget", (): void => void (pr.baseRef = "main"), A],
    [
      "a case-only retarget",
      (): void => void (pr.baseRef = BASE.toLowerCase()),
      A,
    ],
  ] as const)(
    "%s between two conflicting checks needs a further conflicting check on the new pair",
    async (_name, change, head) => {
      const s = plainSession();
      const id = conflictWatch(s);
      pr.mergeable = false;
      await tick();
      expect(conflictOf(id)).toEqual({
        state: "suspected",
        headSha: A,
        baseKey: keyOf(BASE),
      });
      change();
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(history(id)).toEqual([]);
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(refs(id).map((ref) => ref?.headSha)).toEqual([head]);
    },
  );

  it("a restart between two conflicting checks, and after a match, keeps the evidence", async () => {
    const s = plainSession();
    const id = conflictWatch(s);
    pr.mergeable = false;
    await tick();
    closeDb();
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(refs(id).map((ref) => ref?.event)).toEqual(["conflict"]);
    settle(id);
    closeDb();
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(history(id)).toHaveLength(1);
    expect(conflictOf(id)).toEqual({
      state: "conflicting",
      headSha: A,
    });
  });

  it("a failed read between two conflicting checks keeps the suspicion; unavailable evidence fails only this Watch", async () => {
    const s = plainSession();
    const id = conflictWatch(s);
    const head = headWatch(s);
    pr.mergeable = false;
    await tick();
    override = (path) =>
      path.includes("/pulls/")
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    now = row(id).nextCheckAtMs;
    await tick();
    override = undefined;
    pr.mergeable = "absent";
    pr.head = B;
    now = row(id).nextCheckAtMs;
    await tick();
    expect(row(id).progress).toMatchObject({
      cursor: {
        prState: "open",
        conflict: { state: "suspected", headSha: A, baseKey: keyOf(BASE) },
      },
      failures: 2,
      checkError:
        "GitHub's answer didn't show whether this pull request has a merge conflict.",
    });
    // The head Watch on the same answer still committed its change.
    expect(refs(head).map((ref) => ref?.headSha)).toEqual([B]);
    pr.mergeable = false;
    pr.head = A;
    now = row(id).nextCheckAtMs;
    await tick();
    expect(refs(id).map((ref) => ref?.headSha)).toEqual([A]);
  });

  it("a corrupt saved cursor fails the Watch with a fixed error instead of being read as a baseline", async () => {
    const s = plainSession();
    const ids = [
      conflictWatch(s, { state: "suspected" } as never),
      watch(s, "conflict", { prState: "open" }),
      watch(s, "headChanged", { prState: "open", headSha: A.toUpperCase() }),
      watch(s, "headChanged", { prState: "open" }),
    ];
    pr.mergeable = false;
    pr.head = B;
    await tick();
    for (const id of ids) {
      expect(history(id)).toEqual([]);
      expect(row(id).progress.checkError).toBe(
        "This Watch's saved progress can't be read. Create a new Watch.",
      );
    }
  });
});

describe("sharing, ending and delivery", () => {
  it("lifecycle, head, conflict and CI Watches across sessions share one proof and one pull request read; a CI confirmation is never a second conflict check", async () => {
    const one = plainSession();
    const two = plainSession();
    const lifecycle = watch(one, "closed", { prState: "open" });
    const head = headWatch(two);
    const conflict = conflictWatch(one);
    const ci = ciWatch(two);
    pr.mergeable = false;
    outcomes.set(A, "success");
    await tick();
    expect(calls.filter((path) => path === "/user")).toHaveLength(1);
    // The initial read, then the CI pair, then only CI's own confirmation.
    expect(calls).toEqual([
      "/user",
      "/repos/acme/web/pulls/7",
      `/repos/acme/web/commits/${A}/check-runs`,
      `/repos/acme/web/commits/${A}/status`,
      "/repos/acme/web/pulls/7",
    ]);
    expect(history(ci).map((entry) => entry.ci?.outcome)).toEqual(["success"]);
    expect(history(conflict)).toEqual([]);
    expect(conflictOf(conflict)?.state).toBe("suspected");
    expect(row(lifecycle).progress.cursor).toEqual({ prState: "open" });
    expect(history(head)).toEqual([]);
    settle(ci);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(prReads()).toEqual(["/repos/acme/web/pulls/7"]);
    expect(refs(conflict).map((ref) => ref?.event)).toEqual(["conflict"]);
    // Idle before the interval: no request at all.
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS - 1;
    await tick();
    expect(calls).toEqual([]);
  });

  it.each(["closed", "merged"] as const)(
    "a check proving the pull request %s ends both new Watches without a match; an owed match is still delivered",
    async (state) => {
      const f = fixture();
      const s = plainSession();
      const head = headWatch(s);
      const conflict = conflictWatch(s, {
        state: "suspected",
        headSha: A,
        baseKey: keyOf(BASE),
      });
      const owed = headWatch(f.id);
      sessionStore.setArchived(f.id, true);
      pr.head = B;
      await tick();
      expect(pending(owed)).toBe(true);
      settle(head);
      pr.state = state;
      pr.mergeable = "absent";
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      const endedBy =
        state === "merged" ? "pullRequestMerged" : "pullRequestClosed";
      for (const id of [head, conflict])
        expect(row(id)).toMatchObject({
          state: "completed",
          progress: { endedBy },
        });
      expect(history(conflict)).toEqual([]);
      expect(history(head)).toHaveLength(1);
      // The owed match is not replaced or ended; it delivers, then ends.
      expect(row(owed).state).toBe("active");
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => row(owed).progress.delivery?.state === "delivered");
      expect(f.driver.promptTexts.at(-1)).toContain(`"head":"${B}"`);
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(row(owed)).toMatchObject({
        state: "completed",
        progress: { endedBy },
      });
    },
  );

  it("a 404 fails both new Watches without ending them", async () => {
    const s = plainSession();
    const ids = [headWatch(s), conflictWatch(s)];
    override = (path) =>
      path.includes("/pulls/")
        ? Response.json({ message: SENTINEL }, { status: 404 })
        : undefined;
    await tick();
    for (const id of ids)
      expect(row(id)).toMatchObject({
        state: "active",
        progress: {
          failures: 1,
          checkError: expect.stringContaining("couldn't find"),
        },
      });
  });

  it.each(["edit", "pause", "delete", "expiry"] as const)(
    "a Watch changed by %s during the read keeps its newer row and no observation",
    async (change) => {
      const s = plainSession();
      const id = headWatch(s, A, { expiresAtMs: now + 60_000 });
      pr.head = B;
      override = (path) => {
        if (!path.includes("/pulls/")) return;
        const latest = row(id);
        if (change === "edit")
          watchStore.saveDefinition(latest, {
            ...latest.definition,
            name: "Revised",
          });
        else if (change === "pause")
          watchStore.save(latest, { ...latest, state: "paused" });
        else if (change === "delete") watchStore.remove(id, s);
        else now += 60_001;
        return undefined;
      };
      await tick();
      if (change === "delete")
        return expect(watchStore.get(id)).toBeUndefined();
      expect(history(id)).toEqual([]);
      expect(row(id).progress.cursor).toEqual({ prState: "open", headSha: A });
    },
  );

  it("a throttled read keeps the cursor and holds the next check", async () => {
    const s = plainSession();
    const id = conflictWatch(s, {
      state: "suspected",
      headSha: A,
      baseKey: keyOf(BASE),
    });
    pr.mergeable = false;
    override = (path) =>
      path.includes("/pulls/")
        ? Response.json(
            { message: "API rate limit exceeded" },
            { status: 429, headers: { "retry-after": "600" } },
          )
        : undefined;
    await tick();
    expect(history(id)).toEqual([]);
    expect(conflictOf(id)?.state).toBe("suspected");
    expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(now + 600_000);
  });

  it.each<[string, (ref: GithubPullRequestEventRef) => unknown]>([
    ["marked current", (ref) => ({ ...ref, current: true })],
    [
      "with the same before and after",
      (ref) => ({ ...ref, previousHeadSha: B }),
    ],
    ["at another head than the cursor", (ref) => ({ ...ref, headSha: C })],
    ["with an uppercase SHA", (ref) => ({ ...ref, headSha: B.toUpperCase() })],
    ["of another event", (ref) => ({ ...ref, event: "conflict" })],
    ["without its previous head", ({ previousHeadSha: _p, ...ref }) => ref],
  ])(
    "refuses to deliver a stored head change %s, before any read",
    async (_name, edit) => {
      const f = fixture();
      const id = headWatch(f.id);
      sessionStore.setArchived(f.id, true);
      pr.head = B;
      await tick();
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
            pullRequest: edit(match.pullRequest!) as GithubPullRequestEventRef,
          },
        },
      });
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => row(id).progress.delivery?.detail !== undefined);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(row(id).progress.delivery).toMatchObject({ state: "pending" });
    },
  );

  it("refuses to deliver a conflict the cursor never confirmed, before any read", async () => {
    const f = fixture();
    const id = conflictWatch(f.id, {
      state: "suspected",
      headSha: A,
      baseKey: keyOf(BASE),
    });
    sessionStore.setArchived(f.id, true);
    pr.mergeable = false;
    await tick();
    const owed = row(id);
    expect(owed.progress.lastMatch?.pullRequest?.event).toBe("conflict");
    watchStore.save(owed, {
      ...owed,
      progress: {
        ...owed.progress,
        cursor: {
          prState: "open",
          conflict: { state: "suspected", headSha: A, baseKey: keyOf(BASE) },
        },
      },
    });
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.detail !== undefined);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
  });
});

describe("saved data a check never wrote", () => {
  const PROGRESS =
    "This Watch's saved progress can't be read. Create a new Watch.";
  const corrupt: [string, unknown][] = [
    ["null", null],
    ["a string", "open"],
    ["no state", {}],
    ["a merged state", { prState: "merged" }],
  ];

  /** Overwrite a Watch's saved cursor as restored data might hold it. */
  function setCursor(id: string, cursor: unknown): void {
    const saved = row(id);
    expect(
      watchStore.save(saved, {
        ...saved,
        progress: { ...saved.progress, cursor: cursor as GithubWatchCursor },
      }),
    ).toBe(true);
  }

  it.each(corrupt)(
    "a head change and a conflict cursor saved as %s fail only their own Watches with the fixed error and normal backoff; the tick, their siblings and a merged lifecycle Watch go on",
    async (_name, cursor) => {
      const s = plainSession();
      const other = plainSession();
      const broken = [headWatch(s), conflictWatch(s)].map((id) => {
        setCursor(id, cursor);
        return { id, cursor };
      });
      const head = headWatch(other);
      const conflict = conflictWatch(other, {
        state: "suspected",
        headSha: B,
        baseKey: keyOf(BASE),
      });
      const lifecycle = watch(other, "closed", { prState: "open" });
      const merged = watch(other, "reopened", { prState: "merged" });
      const ci = ciWatch(other);
      pr.head = B;
      pr.mergeable = false;
      outcomes.set(B, "success");
      const checkedAt = now;
      await tick();
      expect(calls.filter((path) => path === "/user")).toHaveLength(1);
      expect(prReads()[0]).toBe("/repos/acme/web/pulls/7");
      for (const { id, cursor } of broken) {
        const saved = row(id);
        expect(saved.state).toBe("active");
        expect(saved.progress.cursor).toEqual(cursor);
        expect(saved.progress.checkError).toBe(PROGRESS);
        expect(saved.progress.failures).toBe(1);
        expect(saved.progress.endedBy).toBeUndefined();
        expect(saved.progress.lastMatch).toBeUndefined();
        expect(saved.nextCheckAtMs).toBe(checkedAt + GITHUB_WATCH_INTERVAL_MS);
        expect(history(id)).toEqual([]);
      }
      expect(refs(head)).toEqual([
        {
          kind: "githubPullRequestState",
          repo: "acme/web",
          number: 7,
          event: "headChanged",
          current: false,
          previousHeadSha: A,
          headSha: B,
        },
      ]);
      expect(refs(conflict).map((ref) => ref?.event)).toEqual(["conflict"]);
      expect(row(lifecycle).progress.cursor).toEqual({ prState: "open" });
      expect(row(lifecycle).progress.checkError).toBeUndefined();
      expect(row(merged)).toMatchObject({
        state: "completed",
        progress: { endedBy: "pullRequestMerged" },
      });
      expect(history(ci).map((entry) => entry.ci?.outcome)).toEqual([
        "success",
      ]);
      // The next failure backs off further; the cursor still isn't guessed.
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      for (const { id, cursor } of broken) {
        expect(row(id).progress.failures).toBe(2);
        expect(row(id).progress.cursor).toEqual(cursor);
        expect(row(id).nextCheckAtMs).toBe(now + 2 * GITHUB_WATCH_INTERVAL_MS);
      }
    },
  );

  it.each(["closed", "merged"] as const)(
    "a check proving the pull request %s still ends a head change or conflict Watch whose cursor is corrupt, without a match",
    async (state) => {
      const s = plainSession();
      const ids = corrupt.map(([, cursor], index) => {
        const id = index % 2 ? conflictWatch(s) : headWatch(s);
        setCursor(id, cursor);
        return id;
      });
      pr.state = state;
      await tick();
      for (const id of ids) {
        expect(row(id)).toMatchObject({
          state: "completed",
          progress: {
            endedBy:
              state === "merged" ? "pullRequestMerged" : "pullRequestClosed",
          },
        });
        expect(history(id)).toEqual([]);
      }
    },
  );

  it.each(corrupt)(
    "an owed head change whose cursor became %s is refused before any read, kept owed and never prompted",
    async (_name, cursor) => {
      const f = fixture();
      const id = headWatch(f.id);
      sessionStore.setArchived(f.id, true);
      pr.head = B;
      await tick();
      expect(pending(id)).toBe(true);
      setCursor(id, cursor);
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => row(id).progress.delivery?.detail !== undefined);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(row(id).state).toBe("active");
      expect(row(id).progress.delivery).toMatchObject({ state: "pending" });
      expect(row(id).progress.cursor).toEqual(cursor);
    },
  );

  const EXTRA = {
    baseKey: keyOf(BASE),
    baseRef: BASE,
    login: "octo",
  } as const;
  const LEAKS = { keys: Object.keys(EXTRA), texts: [BASE], values: ["octo"] };

  it.each(["headChanged", "conflict"] as const)(
    "a stored %s ref carrying extra fields is refused before any read, and no summary, history or origin shows them",
    async (event) => {
      const f = fixture();
      const id =
        event === "headChanged"
          ? headWatch(f.id)
          : conflictWatch(f.id, {
              state: "suspected",
              headSha: A,
              baseKey: keyOf(BASE),
            });
      sessionStore.setArchived(f.id, true);
      pr.head = event === "headChanged" ? B : A;
      pr.mergeable = false;
      await tick();
      const owed = row(id);
      const valid = owed.progress.lastMatch!.pullRequest!;
      expect(valid.event).toBe(event);
      watchStore.save(owed, {
        ...owed,
        progress: {
          ...owed.progress,
          lastMatch: {
            id: owed.progress.lastMatch!.id,
            count: owed.progress.lastMatch!.count,
            matchedAtMs: owed.progress.lastMatch!.matchedAtMs,
            pullRequest: { ...valid, ...EXTRA } as GithubPullRequestEventRef,
          },
        },
      });
      // Public projections show the ref's own fields, exactly
      // (`watch_read` in watchGithubCreate.test.ts).
      expect(watchStore.summary(id)?.lastMatch?.pullRequest).toEqual(valid);
      expect(history(id).map((entry) => entry.pullRequest)).toEqual([valid]);
      expectNoPrivateValues(
        [watchStore.summary(id), watchStore.list(), history(id)],
        LEAKS,
      );
      // ...but delivery checks what is stored, not that projection.
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => row(id).progress.delivery?.detail !== undefined);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
      expect(row(id).progress.delivery).toMatchObject({ state: "pending" });
      expect(row(id).progress.lastMatch?.id).toBe(owed.progress.lastMatch!.id);
    },
  );

  /**
   * A Watch with two real matches: the first delivered, the second owed
   * while its session is archived. The cursor has moved past the first, so
   * history isn't something today's cursor could vouch for.
   */
  async function twoMatches(event: "headChanged" | "conflict") {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id =
      event === "headChanged"
        ? headWatch(f.id)
        : conflictWatch(f.id, {
            state: "suspected",
            headSha: A,
            baseKey: keyOf(BASE),
          });
    const checks: [head: string, mergeable: boolean][] =
      event === "headChanged"
        ? [[B, false]]
        : [
            [B, true],
            [B, false],
            [B, false],
          ];
    pr.head = event === "headChanged" ? B : A;
    pr.mergeable = false;
    await tick();
    settle(id);
    for (const [head, mergeable] of checks) {
      now += GITHUB_WATCH_INTERVAL_MS;
      pr.head = event === "headChanged" ? C : head;
      pr.mergeable = mergeable;
      await tick();
    }
    expect(pending(id)).toBe(true);
    const [owedEntry, first] = history(id);
    expect(history(id)).toHaveLength(2);
    expect(first!.pullRequest).toMatchObject({
      event,
      headSha: event === "headChanged" ? B : A,
    });
    expect(owedEntry!.pullRequest).toMatchObject({
      event,
      headSha: event === "headChanged" ? C : B,
    });
    return { f, id, first: first!, owed: row(id).progress.lastMatch! };
  }

  const KEY = keyOf(BASE);
  const MALFORMED_LEAKS = {
    keys: [...Object.keys(EXTRA), "branch"],
    texts: [BASE, KEY, "private-sentinel"],
    values: ["octo"],
  };
  const withRef =
    (damage: (ref: GithubPullRequestEventRef) => unknown) =>
    (batch: WatchMatchBatch) => ({
      ...batch,
      pullRequest: damage(batch.pullRequest!),
    });
  const other = (event: string) =>
    event === "headChanged" ? "conflict" : "headChanged";
  const malformed: [string, (batch: WatchMatchBatch) => unknown][] = [
    [
      "an array event with private extras",
      withRef((ref) => ({
        ...ref,
        ...EXTRA,
        branch: BASE,
        event: [ref.event],
      })),
    ],
    [
      "a lifecycle event with private extras",
      withRef((ref) => ({ ...ref, ...EXTRA, branch: BASE, event: "closed" })),
    ],
    [
      "the other change event",
      withRef((ref) => ({
        ...ref,
        event: other(ref.event),
        previousHeadSha: C,
      })),
    ],
    [
      "a head object of private fields",
      withRef((ref) => ({ ...ref, headSha: { ...EXTRA, branch: BASE } })),
    ],
    [
      "the private base key as head",
      withRef((ref) => ({ ...ref, headSha: KEY })),
    ],
    [
      "the private base key as previous head",
      withRef((ref) => ({ ...ref, previousHeadSha: KEY })),
    ],
    [
      "a previous head object",
      withRef((ref) => ({ ...ref, previousHeadSha: { branch: BASE } })),
    ],
    [
      "a previous head equal to the head",
      withRef((ref) => ({ ...ref, previousHeadSha: ref.headSha })),
    ],
    [
      "an uppercase head",
      withRef((ref) => ({ ...ref, headSha: ref.headSha!.toUpperCase() })),
    ],
    ["no head", withRef((ref) => ({ ...ref, headSha: undefined }))],
    [
      "another repository",
      withRef((ref) => ({ ...ref, repo: "acme/private-sentinel" })),
    ],
    ["another number", withRef((ref) => ({ ...ref, number: 8 }))],
    ["another kind", withRef((ref) => ({ ...ref, kind: "githubCi" }))],
    ["a current ref", withRef((ref) => ({ ...ref, current: true }))],
    ["a string", withRef(() => BASE)],
    ["an array", withRef((ref) => [ref, { ...EXTRA }])],
    ["null", withRef(() => null)],
    [
      "another source's refs instead",
      ({ pullRequest: _, ...batch }) => ({
        ...batch,
        comments: [{ ...EXTRA, branch: BASE }],
      }),
    ],
  ];

  describe.each(["headChanged", "conflict"] as const)("a %s Watch", (event) => {
    it.each(malformed)(
      "omits an owed match restored with %s from every public read, keeps the rest, and still refuses it before any read",
      async (_, damage) => {
        const { f, id, first, owed } = await twoMatches(event);
        const saved = row(id);
        const restored = damage(owed) as WatchMatchBatch;
        expect(
          watchStore.save(saved, {
            ...saved,
            progress: { ...saved.progress, lastMatch: restored },
          }),
        ).toBe(true);
        const summary = watchStore.summary(id)!;
        expect(summary.lastMatch).toBeUndefined();
        // Still owed: the page keeps its pending state and edit guards.
        expect(summary.delivery).toMatchObject({ state: "pending" });
        expect(watchStore.list().find((item) => item.id === id)).toEqual(
          summary,
        );
        // The older, valid entry stays as it was, though the cursor moved on.
        expect(history(id)).toEqual([first]);
        expectNoPrivateValues(
          [summary, watchStore.list(), history(id)],
          MALFORMED_LEAKS,
        );
        // The stored evidence is untouched...
        expect(row(id).progress.lastMatch).toEqual(
          JSON.parse(JSON.stringify(restored)),
        );
        // ...and delivery still checks it, refusing before any read.
        calls = [];
        sessionStore.setArchived(f.id, false);
        await f.scheduler.wake(f.id);
        await until(() => row(id).progress.delivery?.detail !== undefined);
        expect(calls).toEqual([]);
        expect(f.driver.promptTexts).toEqual([]);
        expect(row(id).progress.delivery).toMatchObject({ state: "pending" });
        expect(row(id).progress.lastMatch).toEqual(
          JSON.parse(JSON.stringify(restored)),
        );
      },
    );

    it("shows a restored match carrying only extra fields as its own fields, beside the older entry", async () => {
      const { id, first, owed } = await twoMatches(event);
      const saved = row(id);
      expect(
        watchStore.save(saved, {
          ...saved,
          progress: {
            ...saved.progress,
            lastMatch: {
              ...owed,
              branch: BASE,
              pullRequest: { ...owed.pullRequest!, ...EXTRA },
            } as never,
          },
        }),
      ).toBe(true);
      expect(watchStore.summary(id)?.lastMatch).toEqual(owed);
      expect(history(id)).toEqual([
        { ...owed, delivery: row(id).progress.delivery },
        first,
      ]);
      expectNoPrivateValues(
        [watchStore.summary(id), watchStore.list(), history(id)],
        MALFORMED_LEAKS,
      );
    });
  });

  it("a lifecycle Watch never shows a change ref it could not have written, and keeps its own refs as they were", async () => {
    const s = plainSession();
    sessionStore.setArchived(s, true);
    const id = watch(s, "closed", { prState: "open" });
    pr.state = "closed";
    await tick();
    const owed = row(id).progress.lastMatch!;
    expect(owed.pullRequest).toMatchObject({ event: "closed" });
    expect(watchStore.summary(id)?.lastMatch).toEqual(owed);
    const saved = row(id);
    expect(
      watchStore.save(saved, {
        ...saved,
        progress: {
          ...saved.progress,
          lastMatch: {
            ...owed,
            pullRequest: {
              ...owed.pullRequest!,
              ...EXTRA,
              event: "headChanged",
              headSha: KEY,
              previousHeadSha: { branch: BASE },
            } as never,
          },
        },
      }),
    ).toBe(true);
    expect(watchStore.summary(id)?.lastMatch).toBeUndefined();
    expect(watchStore.summary(id)?.delivery).toMatchObject({
      state: "pending",
    });
    expect(history(id)).toEqual([]);
    expectNoPrivateValues(
      [watchStore.summary(id), watchStore.list(), history(id)],
      MALFORMED_LEAKS,
    );
  });

  it("valid head change, conflict and lifecycle refs keep their exact shape from summary to origin", async () => {
    const f = fixture();
    const head = headWatch(f.id, A, { frequency: "once" });
    const lifecycle = watch(f.id, "closed", { prState: "open" });
    sessionStore.setArchived(f.id, true);
    pr.head = B;
    await tick();
    const headRef = row(head).progress.lastMatch!.pullRequest!;
    expect(watchStore.summary(head)?.lastMatch?.pullRequest).toEqual(headRef);
    expect(Object.keys(headRef).sort()).toEqual(
      [
        "current",
        "event",
        "headSha",
        "kind",
        "number",
        "previousHeadSha",
        "repo",
      ].sort(),
    );
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(head).progress.delivery?.state === "delivered");
    expect(
      (userEntries(f.id).at(0)?.origin as { pullRequest?: unknown })
        ?.pullRequest,
    ).toEqual(headRef);
    // A lifecycle match: the shape it always had, no commit fields.
    pr.state = "closed";
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    const lifecycleRef = row(lifecycle).progress.lastMatch?.pullRequest;
    expect(lifecycleRef).toEqual({
      kind: "githubPullRequestState",
      repo: "acme/web",
      number: 7,
      event: "closed",
      current: false,
    });
    expect(watchStore.summary(lifecycle)?.lastMatch?.pullRequest).toEqual(
      lifecycleRef,
    );
    await f.scheduler.wake(f.id);
    await until(() => row(lifecycle).progress.delivery?.state === "delivered");
    expect(
      (userEntries(f.id).at(-1)?.origin as { pullRequest?: unknown })
        ?.pullRequest,
    ).toEqual(lifecycleRef);
  });
});

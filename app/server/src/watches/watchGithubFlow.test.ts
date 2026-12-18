/**
 * GitHub pull request lifecycle Watches end to end (`docs/watches.md`):
 * temporary SQLite, the production poller and delivery scheduler, a fake
 * session runtime and a stubbed GitHub REST API on the local PAT route. No
 * live GitHub, credentials or model calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import { watchStore, type GithubWatchDefinition } from "../db/watchStore.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { recoverWatchDeliveries } from "./watchDelivery.ts";
import {
  GITHUB_WATCH_INTERVAL_MS,
  githubWatchMatches,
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

const TOKEN = "fake-github-watch-token-0001";
const NODE = "PR_kwDOWatch7";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
type PrState = "open" | "closed" | "merged";

let now: number;
/** Every request path GitHub saw, in order. */
let calls: string[];
let user: { id: number; login: string };
/** `owner/repo#n`, lowercase, to the state GitHub reports. */
let pulls: Map<string, { state: PrState; nodeId: string }>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

function answer(owner: string, repo: string, number: number): Response {
  const pr = pulls.get(`${owner}/${repo}#${number}`.toLowerCase());
  if (!pr) return Response.json({ message: SENTINEL }, { status: 404 });
  return Response.json({
    number,
    node_id: pr.nodeId,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.state === "merged",
    merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
    title: SENTINEL,
    body: SENTINEL,
    base: { repo: { full_name: `${owner}/${repo}` } },
  });
}

function setPr(state: PrState, key = "acme/web#7", nodeId = NODE): void {
  pulls.set(key, { state, nodeId });
}

beforeEach(() => {
  getDb().exec(
    "DELETE FROM session_watch_history; DELETE FROM session_watches;",
  );
  resetGithubWatchCooldown();
  now = Date.now();
  calls = [];
  user = { id: 42, login: "Octo" };
  pulls = new Map();
  setPr("open");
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
      const match = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(path);
      if (match) return answer(match[1]!, match[2]!, Number(match[3]));
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function watch(
  sessionId: string,
  event: GithubWatchDefinition["source"]["event"],
  patch: Partial<GithubWatchDefinition> = {},
  prState: PrState = "open",
): string {
  const { source, ...rest } = patch;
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
        ...source,
      },
      reaction: { kind: "promptSession", prompt: `Handle the ${event} PR.` },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      pullRequestNodeId: NODE,
      ...rest,
    },
    { prState },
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
    title: "GitHub session",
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
const prReads = () => calls.filter((path) => path.startsWith("/repos/"));

describe("the GitHub pull request state rules", () => {
  it.each([
    ["open", "closed", "closed"],
    ["closed", "open", "reopened"],
    ["open", "merged", "merged"],
    ["closed", "merged", "merged"],
  ] as const)("%s → %s is only %s", (from, to, only) => {
    for (const event of ["merged", "closed", "reopened"] as const)
      expect(githubWatchMatches(from, to, event)).toBe(event === only);
  });

  it.each(["open", "closed", "merged"] as const)(
    "an unchanged %s never matches, and nothing leaves merged",
    (state) => {
      for (const event of ["merged", "closed", "reopened"] as const) {
        expect(githubWatchMatches(state, state, event)).toBe(false);
        expect(githubWatchMatches("merged", state, event)).toBe(false);
      }
    },
  );
});

describe("GitHub Watch polling and delivery", () => {
  it("follows open, closed, closed, open, closed, merged: two closes, one reopen, one merge, each delivered once", async () => {
    const f = fixture();
    const closed = watch(f.id, "closed");
    const reopened = watch(f.id, "reopened");
    const merged = watch(f.id, "merged");
    const ids = [closed, reopened, merged];
    const poll = makeWatchPoller({ now: () => now });
    for (const state of [
      "open",
      "closed",
      "closed",
      "open",
      "closed",
      "merged",
    ] as const) {
      setPr(state);
      await poll.tick(signal());
      await until(() => !ids.some(pending));
      now += GITHUB_WATCH_INTERVAL_MS;
    }
    // One shared pull request read per tick, never one per Watch.
    expect(prReads()).toHaveLength(6);
    const events = (id: string) =>
      history(id).map((entry) => entry.pullRequest?.event);
    expect(events(closed)).toEqual(["closed", "closed"]);
    expect(events(reopened)).toEqual(["reopened"]);
    expect(events(merged)).toEqual(["merged"]);
    for (const id of ids) {
      expect(row(id).state).toBe("completed");
      expect(history(id).every((e) => e.delivery?.state === "delivered")).toBe(
        true,
      );
    }
    // The merge ended the others without a match; the merged Watch delivered.
    expect(watchStore.summary(closed)?.endedBy).toBe("pullRequestMerged");
    expect(watchStore.summary(reopened)?.endedBy).toBe("pullRequestMerged");
    expect(watchStore.summary(merged)?.endedBy).toBeUndefined();
    expect(f.driver.promptTexts).toHaveLength(4);
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins.at(-1)).toMatchObject({
      kind: "watch",
      watchId: merged,
      count: 1,
      pullRequest: {
        kind: "githubPullRequestState",
        repo: "acme/web",
        number: 7,
        event: "merged",
        current: false,
      },
    });
    expect(f.driver.promptTexts.at(-1)).toContain("untrusted external data");
    expect(f.driver.promptTexts.at(-1)).toContain('"event":"merged"');
    // Never GitHub's own text, the node ID or the account, in chat or storage.
    const stored = JSON.stringify(ids.map((id) => [row(id), history(id)]));
    for (const text of [f.driver.promptTexts.join("\n"), stored])
      expect(text).not.toContain(SENTINEL);
    expect(JSON.stringify(ids.map((id) => watchStore.summary(id)))).not.toMatch(
      /PR_kwDO|octo|"accountId"|local-pat/i,
    );
    expect(f.errors).toEqual([]);
    // Ended Watches cost nothing more.
    const before = calls.length;
    now += GITHUB_WATCH_INTERVAL_MS;
    await poll.tick(signal());
    expect(calls).toHaveLength(before);
  });

  it("matches only merged when open goes straight to merged, and never a close", async () => {
    const f = fixture();
    const closed = watch(f.id, "closed", { frequency: "once" });
    const merged = watch(f.id, "merged", { frequency: "once" });
    setPr("merged");
    await makeWatchPoller({ now: () => now }).tick(signal());
    await until(() => !pending(merged));
    expect(history(closed)).toEqual([]);
    expect(row(closed)).toMatchObject({
      state: "completed",
      progress: { cursor: { prState: "merged" }, endedBy: "pullRequestMerged" },
    });
    expect(history(merged).map((e) => e.pullRequest?.event)).toEqual([
      "merged",
    ]);
    expect(row(merged).state).toBe("completed");
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("shares one identity read per tick and one pull request read per group, across sessions, events and case; nothing while idle", async () => {
    const a = plainSession();
    const b = plainSession();
    watch(a, "closed");
    watch(a, "merged");
    watch(b, "reopened");
    watch(b, "closed", { source: { repo: "ACME/Web" } as never });
    watch(b, "merged", {
      name: "upper",
      source: { repo: "Acme/web" } as never,
    });
    setPr("open", "acme/web#8", "PR_kwDOWatch8");
    setPr("open", "acme/api#7", "PR_kwDOApi7");
    watch(a, "closed", {
      source: { number: 8 } as never,
      pullRequestNodeId: "PR_kwDOWatch8",
    });
    watch(a, "closed", {
      source: { repo: "acme/api" } as never,
      pullRequestNodeId: "PR_kwDOApi7",
    });
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    expect(calls.filter((path) => path === "/user")).toHaveLength(1);
    expect(prReads().sort()).toEqual([
      "/repos/acme/api/pulls/7",
      "/repos/acme/web/pulls/7",
      "/repos/acme/web/pulls/8",
    ]);
    // Nothing is due before the interval: no request at all.
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS - 1;
    await poll.tick(signal());
    expect(calls).toEqual([]);
  });

  it("reads at most six groups a tick and serves the rest next, oldest first", async () => {
    const s = plainSession();
    const order: string[] = [];
    for (let n = 1; n <= 8; n++) {
      setPr("open", `acme/web#${n}`, `PR_kwDO${n}`);
      watch(s, "closed", {
        source: { number: n } as never,
        pullRequestNodeId: `PR_kwDO${n}`,
      });
      now += 1;
    }
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    order.push(...prReads());
    expect(order).toHaveLength(6);
    calls = [];
    now += 1_000;
    await poll.tick(signal());
    expect(prReads().sort()).toEqual([
      "/repos/acme/web/pulls/7",
      "/repos/acme/web/pulls/8",
    ]);
  });

  it("refuses another account without reading the pull request, then accepts the same account under a new login", async () => {
    const s = plainSession();
    const id = watch(s, "closed");
    user = { id: 43, login: "Octo" };
    setPr("closed");
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress).toMatchObject({
      cursor: { prState: "open" },
      failures: 1,
      checkError: expect.stringContaining("another account"),
    });
    expect(history(id)).toEqual([]);
    user = { id: 42, login: "Octo-Renamed" };
    now = row(id).nextCheckAtMs;
    await poll.tick(signal());
    expect(row(id).progress.cursor).toEqual({ prState: "closed" });
    expect(row(id).progress.checkError).toBeUndefined();
    expect(history(id)).toHaveLength(1);
  });

  it.each([
    [
      "a wrong base repository",
      () =>
        Response.json({
          number: 7,
          node_id: NODE,
          state: "closed",
          merged: false,
          merged_at: null,
          base: { repo: { full_name: "acme/other" } },
        }),
    ],
    [
      "a missing merge flag",
      () =>
        Response.json({
          number: 7,
          node_id: NODE,
          state: "closed",
          merged_at: null,
          base: { repo: { full_name: "acme/web" } },
        }),
    ],
    [
      "another pull request's node ID",
      () =>
        Response.json({
          number: 7,
          node_id: "PR_kwDOReplaced",
          state: "closed",
          merged: false,
          merged_at: null,
          base: { repo: { full_name: "acme/web" } },
        }),
    ],
    ["a 404", () => Response.json({ message: SENTINEL }, { status: 404 })],
  ])("keeps the cursor on %s and backs off", async (_name, reply) => {
    const s = plainSession();
    const id = watch(s, "closed");
    override = (path) => (path.startsWith("/repos/") ? reply() : undefined);
    await makeWatchPoller({ now: () => now }).tick(signal());
    const after = row(id);
    expect(after.progress.cursor).toEqual({ prState: "open" });
    expect(after.progress.failures).toBe(1);
    expect(after.progress.checkError).toBeTruthy();
    expect(after.progress.checkError).not.toContain(SENTINEL);
    expect(after.nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
    expect(history(id)).toEqual([]);
  });

  it("holds every automatic read, deliveries included, through a throttle's Retry-After", async () => {
    const f = fixture();
    const owed = watch(f.id, "closed");
    sessionStore.setArchived(f.id, true);
    setPr("closed");
    const poll = makeWatchPoller({ now: () => now });
    // First the owed Watch matches while its target is archived.
    await poll.tick(signal());
    expect(row(owed).progress.delivery?.state).toBe("pending");
    // The next read, for another Watch, is throttled.
    const throttled = watch(plainSession(), "closed");
    override = (path) =>
      path.startsWith("/repos/")
        ? new Response("{}", { status: 429, headers: { "retry-after": "600" } })
        : undefined;
    calls = [];
    await poll.tick(signal());
    expect(prReads()).toHaveLength(1);
    const limited = row(throttled);
    expect(limited.progress.checkError).toContain("rate limited");
    expect(limited.progress.cursor).toEqual({ prState: "open" });
    expect(limited.nextCheckAtMs).toBeGreaterThanOrEqual(Date.now() + 599_000);
    // During the cooldown: no poll and no delivery read of any kind.
    override = undefined;
    calls = [];
    const other = watch(plainSession(), "merged");
    sessionStore.setArchived(f.id, false);
    await poll.tick(signal());
    await f.scheduler.wake(f.id);
    await until(() => row(owed).progress.deliveryRetryAtMs !== undefined);
    expect(calls).toEqual([]);
    // Left due and untouched for after the cooldown.
    expect(row(other).nextCheckAtMs).toBe(now);
    expect(row(other).progress.failures).toBeUndefined();
    expect(row(owed).progress.delivery).toMatchObject({
      state: "pending",
      detail: expect.stringContaining("rate limited"),
    });
    expect(f.driver.promptTexts).toEqual([]);
  });

  it("keeps a reserve of the REST core budget: a low route sends no pull request read until its reset", async () => {
    updateGithubSettings({
      enabled: true,
      token: "fake-github-watch-token-low",
    });
    const s = plainSession();
    const id = watch(s, "closed");
    const resetSec = Math.floor(Date.now() / 1000) + 900;
    override = (path) =>
      path === "/user"
        ? Response.json(user, {
            headers: {
              "x-ratelimit-remaining": "120",
              "x-ratelimit-reset": String(resetSec),
            },
          })
        : undefined;
    setPr("closed");
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(calls).toEqual(["/user"]);
    const held = row(id);
    expect(held.nextCheckAtMs).toBe(resetSec * 1000);
    expect(held.progress.cursor).toEqual({ prState: "open" });
    // Unsent: a deadline, not a failure of this Watch.
    expect(held.progress.failures).toBeUndefined();
    expect(held.progress.checkError).toBeUndefined();
  });

  it("drops a read whose Watch was paused or edited in flight", async () => {
    const s = plainSession();
    const id = watch(s, "closed");
    setPr("closed");
    override = (path) => {
      if (!path.startsWith("/repos/")) return undefined;
      const current = row(id);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(prReads()).toHaveLength(1);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { prState: "open" } },
    });
    expect(row(id).progress.lastCheckedAtMs).toBe(now);
  });

  const throttle = () =>
    new Response("{}", { status: 429, headers: { "retry-after": "1200" } });
  /** A sibling on another pull request that nothing else would hold. */
  const sibling = () =>
    watch(
      plainSession(),
      "closed",
      {
        source: { number: 8 } as GithubWatchDefinition["source"],
        pullRequestNodeId: "PR_8",
      },
      "open",
    );
  const pauseRow = (id: string) => {
    const current = row(id);
    watchStore.save(current, {
      ...current,
      state: "paused",
      generation: current.generation + 1,
    });
  };

  it.each([
    ["paused", "/user"],
    ["paused", "/repos/"],
    ["renamed", "/repos/"],
    ["removed", "/user"],
    ["expired", "/repos/"],
  ] as const)(
    "keeps a real throttle when its Watch was %s while %s was in flight, never charging or reviving it",
    async (change, phase) => {
      const id = watch(plainSession(), "merged", {
        expiresAtMs: now + 10 * 60_000,
      });
      const before = row(id);
      override = (path) => {
        if (!path.startsWith(phase)) return undefined;
        if (change === "paused") pauseRow(id);
        if (change === "renamed")
          watchStore.saveDefinition(row(id), {
            ...row(id).definition,
            name: "Renamed",
          });
        if (change === "removed") watchStore.remove(id, before.sessionId);
        if (change === "expired") now = before.definition.expiresAtMs!;
        return throttle();
      };
      await makeWatchPoller({ now: () => now }).tick(signal());
      const after = watchStore.get(id);
      if (change === "removed") expect(after).toBeUndefined();
      else {
        // The user's change stands; only a live Watch's deadline moves.
        expect(after!.progress).toEqual(before.progress);
        expect(after!.state).toBe(change === "paused" ? "paused" : "active");
        if (change === "renamed")
          expect(after!.definition.name).toBe("Renamed");
        if (change === "expired")
          expect(after!.nextCheckAtMs).toBe(before.nextCheckAtMs);
        else
          expect(after!.nextCheckAtMs).toBeGreaterThanOrEqual(
            Date.now() + 1_190_000,
          );
      }
      // Every automatic read still waits for GitHub's deadline.
      override = undefined;
      calls = [];
      sibling();
      now += 15_000;
      await makeWatchPoller({ now: () => now }).tick(signal());
      expect(calls).toEqual([]);
    },
  );

  it("takes nothing from a failure that wasn't a throttle once its Watch changed", async () => {
    const id = watch(plainSession(), "merged");
    const before = row(id);
    override = (path) => {
      if (!path.startsWith("/repos/")) return undefined;
      pauseRow(id);
      return new Response("{}", { status: 500 });
    };
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(row(id).nextCheckAtMs).toBe(before.nextCheckAtMs);
    expect(row(id).progress).toEqual(before.progress);
    override = undefined;
    calls = [];
    sibling();
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(prReads()).toEqual(["/repos/acme/web/pulls/8"]);
  });

  it("keeps an edited Watch's throttle deadline across a restart", async () => {
    const id = watch(plainSession(), "merged");
    override = (path) => {
      if (!path.startsWith("/repos/")) return undefined;
      watchStore.saveDefinition(row(id), {
        ...row(id).definition,
        name: "New",
      });
      return throttle();
    };
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(row(id).definition.name).toBe("New");
    closeDb();
    resetGithubWatchCooldown();
    override = undefined;
    calls = [];
    now += 15_000;
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(calls).toEqual([]);
    // A deadline, not a stop: due again once it passes.
    now = row(id).nextCheckAtMs;
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(prReads()).toEqual(["/repos/acme/web/pulls/7"]);
  });

  it("keeps a delivery throttle on the same owed batch when its Watch was paused during the identity proof", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = watch(f.id, "closed");
    setPr("closed");
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(pending(id)).toBe(true);
    const batch = row(id).progress.lastMatch!.id;
    sessionStore.setArchived(f.id, false);
    override = (path) => {
      if (path !== "/user") throw new Error("Delivery read more than /user");
      pauseRow(id);
      return throttle();
    };
    await f.scheduler.wake(f.id);
    await until(() => (row(id).progress.deliveryRetryAtMs ?? 0) > now);
    expect(f.driver.promptTexts).toEqual([]);
    const held = row(id);
    expect(held.state).toBe("paused");
    expect(held.progress.lastMatch!.id).toBe(batch);
    expect(held.progress.delivery?.state).toBe("pending");
    expect(held.progress.deliveryRetryAtMs).toBeGreaterThanOrEqual(
      Date.now() + 1_190_000,
    );
    override = undefined;
    calls = [];
    sibling();
    now += 15_000;
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(calls).toEqual([]);
    // Restarted and resumed: the owed batch still waits for the deadline.
    closeDb();
    resetGithubWatchCooldown();
    const paused = row(id);
    watchStore.save(paused, {
      ...paused,
      state: "active",
      generation: paused.generation + 1,
    });
    expect(row(id).progress.deliveryRetryAtMs).toBe(
      held.progress.deliveryRetryAtMs,
    );
  });

  it("delivers the frozen observation after only an identity proof, and never replays after a crash past admission", async () => {
    const f = fixture();
    const id = watch(f.id, "closed", { frequency: "once" });
    sessionStore.setArchived(f.id, true);
    setPr("closed");
    const poll = makeWatchPoller({ now: () => now });
    await poll.tick(signal());
    const matched = row(id).progress.lastMatch!;
    // The pull request reopens before delivery: the prompt still says closed.
    setPr("open");
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    const text = f.driver.promptTexts.at(-1)!;
    expect(text).toContain('"event":"closed"');
    expect(text).toContain(new Date(matched.matchedAtMs).toISOString());
    expect(text).toContain("not the pull request's current state");
    expect(userEntries(f.id).at(-1)?.clientRequestId).toBe(
      `watch:${matched.id}`,
    );
    expect(row(id).state).toBe("completed");
    // Rebuild the crash point: admission appended, outcome not recorded.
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
    expect(row(id).state).toBe("completed");
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("does not deliver under another account and keeps the match owed", async () => {
    const f = fixture();
    const id = watch(f.id, "closed");
    sessionStore.setArchived(f.id, true);
    setPr("closed");
    await makeWatchPoller({ now: () => now }).tick(signal());
    user = { id: 99, login: "Mallory" };
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.detail !== undefined);
    expect(f.driver.promptTexts).toEqual([]);
    expect(row(id).progress.delivery).toMatchObject({
      state: "pending",
      detail: expect.stringContaining("another account"),
    });
    expect(row(id).progress.deliveryRetryAtMs).toBeGreaterThan(Date.now());
    expect(prReads()).toHaveLength(1);
  });

  it("completes a recovered merged Watch without reading GitHub", async () => {
    const s = plainSession();
    const id = watch(s, "closed", {}, "merged");
    await makeWatchPoller({ now: () => now }).tick(signal());
    expect(calls).toEqual([]);
    expect(row(id)).toMatchObject({
      state: "completed",
      progress: { endedBy: "pullRequestMerged" },
    });
  });

  it("reads nothing for a disabled integration and keeps the cursor", async () => {
    const s = plainSession();
    const id = watch(s, "closed");
    updateGithubSettings({ enabled: false });
    await makeWatchPoller({ now: () => now }).tick(signal());
    updateGithubSettings({ enabled: true });
    expect(calls).toEqual([]);
    expect(row(id).progress).toMatchObject({
      cursor: { prState: "open" },
      checkError: expect.stringContaining("Enable GitHub"),
    });
  });
});

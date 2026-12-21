/**
 * GitHub review discussion resolution Watches end to end (`docs/watches.md`):
 * temporary SQLite, the production poller and delivery scheduler, a fake
 * session runtime and a stubbed GitHub REST and GraphQL API on the local PAT
 * route, counted at `fetch`. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubThreadResolvedFlow.test.ts
 */
import type { GithubReviewThreadResolutionEventRef } from "@assistant/shared/watches";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubThreadResolutionWatchCursor,
  type GithubThreadResolutionWatchDefinition,
  type GithubWatchDefinition,
} from "../db/watchStore.ts";
import { REVIEW_THREAD_OF } from "../githubGraphqlDocuments.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import {
  recoverWatchDeliveries,
  watchTargetUnavailable,
} from "./watchDelivery.ts";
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

const TOKEN = "fake-github-resolution-watch-token-0001";
const NODE = "PR_kwDOResolve7";
const T51 = "PRRT_kwDOResolve51";
const T52 = "PRRT_kwDOResolve52";
const SENTINEL = "SENTINEL-RESOLUTION-UPSTREAM-TEXT";
/** What a summary, card, history or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "pullRequestNodeId",
    "threadId",
    "resolved",
    "closing",
    "cursor",
  ],
  texts: [NODE, T51, T52, "PRRT_", TOKEN, SENTINEL, "local-pat", '"accountId"'],
  values: ["octo"],
  numbers: [],
};
const PULL = "/repos/acme/web/pulls/7";
const STATE = (thread: string) => `/graphql:${thread}`;

let now: number;
/** Every request GitHub saw, in order; a state read names its thread. */
let calls: string[];
let user: { id: number; login: string };
let pr: { state: "open" | "closed" | "merged"; node: string };
/** Each thread's resolution as GitHub shows it; `null` hides the thread. */
let resolution: Record<string, boolean | null>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

function pullAnswer(): Response {
  return Response.json({
    number: 7,
    node_id: pr.node,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.state === "merged",
    merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
    title: SENTINEL,
    body: SENTINEL,
    head: { sha: "a1".repeat(20), ref: SENTINEL },
    base: {
      ref: SENTINEL,
      sha: "e".repeat(40),
      repo: { full_name: "acme/web" },
    },
    mergeable: true,
  });
}

function stateAnswer(id: string): Response {
  const state = id in resolution ? resolution[id] : false;
  return Response.json({
    data: {
      node:
        state === null
          ? null
          : {
              __typename: "PullRequestReviewThread",
              id,
              isResolved: state,
              pullRequest: {
                number: 7,
                repository: { nameWithOwner: "acme/web" },
              },
            },
    },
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
  pr = { state: "open", node: NODE };
  resolution = {};
  override = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      let path = url.pathname;
      let body: { query?: string; variables?: Record<string, unknown> } = {};
      if (path === "/graphql") {
        body = JSON.parse(String(init?.body)) as typeof body;
        path = STATE(String(body.variables?.id));
      }
      calls.push(path);
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      if (path === PULL) return pullAnswer();
      if (url.pathname === "/graphql" && body.query === REVIEW_THREAD_OF)
        return stateAnswer(String(body.variables?.id));
      if (path === `${PULL}/reviews`) return Response.json([]);
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

function resolutionWatch(
  sessionId: string,
  threadId = T51,
  resolved = false,
  patch: Partial<Omit<GithubThreadResolutionWatchDefinition, "source">> = {},
): string {
  const rootCommentId = threadId === T52 ? 52 : threadId === T51 ? 51 : 60;
  return watchStore.createGithub(
    sessionId,
    {
      name: `Resolution of ${rootCommentId}`,
      source: {
        kind: "githubReviewThreadResolved",
        repo: "acme/web",
        number: 7,
        rootCommentId,
        start: { kind: "now" },
      },
      reaction: {
        kind: "promptSession",
        prompt: `Continue after ${rootCommentId}.`,
      },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      pullRequestNodeId: NODE,
      threadId,
      ...patch,
    },
    { rootCommentId, threadId, resolved },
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
    title: "GitHub resolution session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubThreadResolutionWatchCursor;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const stateReads = () => calls.filter((path) => path.startsWith("/graphql"));
const ref = (rootCommentId = 51): GithubReviewThreadResolutionEventRef => ({
  kind: "githubReviewThreadResolved",
  repo: "acme/web",
  number: 7,
  rootCommentId,
});

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

/** Rewrite a Watch's saved definition and progress directly, as a restore would. */
function rewrite(
  id: string,
  edit: (
    definition: Record<string, unknown>,
    progress: Record<string, unknown>,
  ) => void,
): void {
  const current = row(id);
  const definition = structuredClone(current.definition) as unknown as Record<
    string,
    unknown
  >;
  const progress = structuredClone(current.progress) as unknown as Record<
    string,
    unknown
  >;
  edit(definition, progress);
  getDb()
    .prepare(
      "UPDATE session_watches SET definition_json = ?, progress_json = ? WHERE id = ?",
    )
    .run(JSON.stringify(definition), JSON.stringify(progress), id);
}

/** One check interval later, then a tick and every resulting delivery. */
async function next(ids: string[]): Promise<void> {
  now += GITHUB_WATCH_INTERVAL_MS;
  calls = [];
  await tick();
  await until(() => ids.every((id) => !owed(id)));
}

describe("discussion resolution Watches", () => {
  it("matches only an observed unresolved → resolved change, by anyone: false, true, true, false, true is two Continuous matches and one Once, one shared read per check", async () => {
    const f = fixture();
    const once = resolutionWatch(f.id, T51, false, { frequency: "once" });
    const all = resolutionWatch(f.id);
    const ids = [once, all];
    await tick();
    expect(calls).toEqual(["/user", PULL, STATE(T51)]);
    expect(cursorOf(all)).toEqual({
      rootCommentId: 51,
      threadId: T51,
      resolved: false,
    });
    expect(f.driver.promptTexts).toEqual([]);

    resolution[T51] = true;
    await next(ids);
    // One read for both Watches, then each delivery proves the account.
    expect(calls.slice(0, 3)).toEqual(["/user", PULL, STATE(T51)]);
    expect(calls.slice(3)).toEqual(["/user", "/user"]);
    expect(row(once).state).toBe("completed");
    expect(row(once).progress.lastMatch).toMatchObject({
      count: 1,
      threadResolution: ref(),
    });
    expect(f.driver.promptTexts).toHaveLength(2);

    // Still resolved: nothing; reopened: silently rearmed; resolved again.
    await next(ids);
    expect(calls).toEqual(["/user", PULL, STATE(T51)]);
    resolution[T51] = false;
    await next(ids);
    expect(cursorOf(all).resolved).toBe(false);
    expect(f.driver.promptTexts).toHaveLength(2);
    resolution[T51] = true;
    await next(ids);
    expect(f.driver.promptTexts).toHaveLength(3);
    expect(history(all)).toHaveLength(2);
    expect(history(once)).toHaveLength(1);
    expect(userEntries(f.id)).toHaveLength(3);

    const text = f.driver.promptTexts[2]!;
    expect(
      text.startsWith(
        "A user-configured GitHub Watch saw an inline review discussion change from unresolved to resolved.",
      ),
    ).toBe(true);
    expect(text).toContain("untrusted external data");
    expect(text).toContain("doesn't say who resolved it or when");
    expect(text).toContain('"event":"resolved"');
    expect(text).toContain('"rootCommentId":51');
    expect(text).toContain("https://github.com/acme/web/pull/7#discussion_r51");
    expect(text).not.toContain("pullRequestAtCheck");
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe(
      "Continue after 51.",
    );
    expect(watchStore.summary(all)).toMatchObject({
      source: {
        kind: "githubReviewThreadResolved",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
      },
      lastMatch: { count: 1, threadResolution: ref() },
      delivery: { state: "delivered" },
    });
    expect(history(all)[0]).toEqual({
      id: row(all).progress.lastMatch!.id,
      count: 1,
      matchedAtMs: now,
      threadResolution: ref(),
      delivery: expect.objectContaining({ state: "delivered" }),
    });
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toContainEqual(
      expect.objectContaining({
        kind: "watch",
        watchId: all,
        threadResolution: ref(),
      }),
    );
    expectNoPrivateValues(
      [
        ids.map((id) => watchStore.summary(id)),
        ids.map((id) => history(id)),
        ids.map((id) => watchStore.detail(id)),
        watchStore.list(),
        f.driver.promptTexts,
        origins,
      ],
      PRIVATE,
    );
    expect(f.errors).toEqual([]);
  });

  it("a discussion resolved at the baseline stays quiet until a check sees it reopened, and a miss starts no turn", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id, T51, true);
    resolution[T51] = true;
    await tick();
    await next([id]);
    expect(row(id).progress.lastMatch).toBeUndefined();
    expect(f.driver.promptTexts).toEqual([]);
    expect(userEntries(f.id)).toEqual([]);
    resolution[T51] = false;
    await next([id]);
    resolution[T51] = true;
    await next([id]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("false, a failed read, then true: the failure keeps the cursor and the next check matches", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id);
    override = (path) =>
      path.startsWith("/graphql")
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    await tick();
    expect(row(id).progress).toMatchObject({
      cursor: { resolved: false },
      failures: 1,
    });
    expect(row(id).progress.checkError).not.toContain(SENTINEL);
    override = undefined;
    resolution[T51] = true;
    now = row(id).nextCheckAtMs;
    calls = [];
    await tick();
    await until(() => !owed(id));
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.lastMatch).toMatchObject({
      threadResolution: ref(),
    });
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("two sessions on one discussion, a second discussion and a lifecycle sibling cost four requests per check", async () => {
    const a = plainSession();
    const b = plainSession();
    const first = resolutionWatch(a);
    const shared = resolutionWatch(b);
    const second = resolutionWatch(a, T52);
    const life = lifecycleWatch(a);
    await tick();
    expect(calls).toEqual(["/user", PULL, STATE(T51), STATE(T52)]);
    for (const id of [first, shared, second, life])
      expect(row(id).progress.lastCheckedAtMs).toBe(now);
  });

  it("seven discussions on one pull request are read six, then the seventh at the next tick; the overflow stays due and untouched", async () => {
    const s = plainSession();
    const threads = Array.from({ length: 7 }, (_, n) => `PRRT_kwDOMany${n}`);
    const ids = threads.map((thread) => resolutionWatch(s, thread));
    const before = new Map(ids.map((id) => [id, structuredClone(row(id))]));
    await tick();
    expect(calls.slice(0, 2)).toEqual(["/user", PULL]);
    expect(stateReads()).toHaveLength(6);
    const unread = ids.filter((id) =>
      isDeepStrictEqual(row(id), before.get(id)),
    );
    expect(unread).toHaveLength(1);
    const left = unread[0]!;
    expect(row(left).nextCheckAtMs).toBeLessThanOrEqual(now);
    calls = [];
    now += 1;
    await tick();
    expect(calls).toEqual(["/user", PULL, STATE(threads[ids.indexOf(left)]!)]);
    expect(row(left).progress.lastCheckedAtMs).toBe(now);
    expect(row(left).progress.failures).toBeUndefined();
  });

  it("a discussion GitHub stops showing fails only its own Watches and retries; it never ends the Watch", async () => {
    const s = plainSession();
    const gone = resolutionWatch(s);
    const sibling = resolutionWatch(s, T52);
    resolution[T51] = null;
    resolution[T52] = true;
    await tick();
    expect(stateReads()).toEqual([STATE(T51), STATE(T52)]);
    expect(row(gone)).toMatchObject({
      state: "active",
      progress: {
        cursor: { resolved: false },
        failures: 1,
        checkError: expect.stringContaining(
          "doesn't show this review discussion",
        ),
      },
    });
    expect(row(sibling).progress.failures).toBeUndefined();
    expect(row(sibling).progress.lastMatch).toMatchObject({
      threadResolution: ref(52),
    });
    resolution[T51] = true;
    now = row(gone).nextCheckAtMs;
    await tick();
    expect(row(gone).progress.failures).toBeUndefined();
    expect(row(gone).progress.lastMatch).toMatchObject({
      threadResolution: ref(),
    });
  });

  it("a GraphQL throttle fails the thread being read, leaves the later one unsent and due, and holds every read until the cooldown", async () => {
    const s = plainSession();
    const first = resolutionWatch(s);
    const later = resolutionWatch(s, T52);
    const untouched = structuredClone(row(later));
    override = (path) =>
      path === STATE(T51)
        ? Response.json(
            { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] },
            { headers: { "retry-after": "120" } },
          )
        : undefined;
    await tick();
    expect(stateReads()).toEqual([STATE(T51)]);
    expect(row(first).progress).toMatchObject({
      failures: 1,
      checkError: expect.stringContaining("rate limited"),
    });
    expect(row(later)).toEqual(untouched);
    override = undefined;
    calls = [];
    now += 60_000;
    await tick();
    expect(calls).toEqual([]);
    now += 120_000;
    await tick();
    expect(stateReads()).toEqual([STATE(T52)]);
  });

  it("merged without a resolution: the final read ends the Watch; merged with one: delivered, then it ends", async () => {
    const f = fixture();
    const quiet = resolutionWatch(f.id);
    const matched = resolutionWatch(f.id, T52);
    pr.state = "merged";
    resolution[T52] = true;
    await tick();
    expect(stateReads()).toEqual([STATE(T51), STATE(T52)]);
    expect(row(quiet)).toMatchObject({
      state: "completed",
      progress: { endedBy: "pullRequestMerged" },
    });
    expect(watchStore.summary(quiet)?.endedBy).toBe("pullRequestMerged");
    await until(() => !owed(matched));
    expect(row(matched).state).toBe("completed");
    expect(row(matched).progress.endedBy).toBeUndefined();
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"pullRequestAtCheck":"merged"');
    // A settled final match is a state its kind writes: shown clean.
    expect(watchStore.summary(matched)).toMatchObject({
      state: "completed",
      delivery: { state: "delivered" },
      lastMatch: { threadResolution: ref(52) },
    });
    expect(watchStore.summary(matched)?.checkError).toBeUndefined();
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("closed: a failed final read keeps the cursor and retries; the retry ends the Watch", async () => {
    const s = plainSession();
    const id = resolutionWatch(s);
    pr.state = "closed";
    override = (path) =>
      path.startsWith("/graphql")
        ? Response.json({ message: SENTINEL }, { status: 500 })
        : undefined;
    await tick();
    expect(row(id)).toMatchObject({
      state: "active",
      progress: { cursor: { resolved: false }, failures: 1 },
    });
    expect(cursorOf(id).closing).toBeUndefined();
    override = undefined;
    now = row(id).nextCheckAtMs;
    await tick();
    expect(row(id)).toMatchObject({
      state: "completed",
      progress: { endedBy: "pullRequestClosed" },
    });
  });

  it("a final match not yet admitted at a crash is delivered exactly once after restart, then ends the Watch", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id);
    sessionStore.setArchived(f.id, true);
    pr.state = "closed";
    resolution[T51] = true;
    await tick();
    const pending = row(id);
    expect(pending).toMatchObject({
      state: "active",
      progress: { cursor: { resolved: true, closing: "closed" } },
    });
    watchStore.save(pending, {
      ...pending,
      progress: {
        ...pending.progress,
        delivery: { state: "delivering", atMs: now },
      },
    });
    closeDb();
    recoverWatchDeliveries();
    expect(row(id).progress.delivery?.state).toBe("pending");
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    expect(row(id).state).toBe("completed");
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"pullRequestAtCheck":"closed"');
  });

  it("a final match admitted before a crash is never replayed and still ends the Watch", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id);
    pr.state = "merged";
    resolution[T51] = true;
    await tick();
    await until(() => !owed(id));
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
    expect(userEntries(f.id)).toHaveLength(1);
  });

  it("an owed Watch reads nothing until its match settles", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id);
    sessionStore.setArchived(f.id, true);
    resolution[T51] = true;
    await tick();
    expect(owed(id)).toBe(true);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("drops the read when the Watch is paused during the pull request read: no state read leaves", async () => {
    const s = plainSession();
    const id = resolutionWatch(s);
    resolution[T51] = true;
    override = (path) => {
      if (path !== PULL) return undefined;
      const current = row(id);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await tick();
    expect(stateReads()).toEqual([]);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { resolved: false } },
    });
  });

  it("one subscriber paused during the pull request read leaves the shared read to the other", async () => {
    const a = plainSession();
    const b = plainSession();
    const paused = resolutionWatch(a);
    const kept = resolutionWatch(b);
    resolution[T51] = true;
    override = (path) => {
      if (path !== PULL) return undefined;
      const current = row(paused);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await tick();
    expect(stateReads()).toEqual([STATE(T51)]);
    expect(row(paused).progress.lastMatch).toBeUndefined();
    expect(cursorOf(paused).resolved).toBe(false);
    expect(row(kept).progress.lastMatch).toMatchObject({
      threadResolution: ref(),
    });
  });

  it.each(["paused", "edited", "deleted", "expired"] as const)(
    "commits nothing when the Watch is %s during the state read",
    async (change) => {
      const s = plainSession();
      const id = resolutionWatch(s, T51, false, { expiresAtMs: now + 60_000 });
      resolution[T51] = true;
      override = (path) => {
        if (!path.startsWith("/graphql")) return undefined;
        if (change === "deleted") watchStore.remove(id, s);
        else if (change === "expired") now += 120_000;
        else {
          const current = row(id);
          watchStore.save(current, {
            ...current,
            ...(change === "paused"
              ? { state: "paused" as const }
              : {
                  definition: { ...current.definition, name: "Renamed" },
                  version: current.version + 1,
                }),
            generation: current.generation + 1,
          });
        }
        return undefined;
      };
      await tick();
      expect(stateReads()).toHaveLength(1);
      const after = watchStore.get(id);
      expect(after?.progress.lastMatch).toBeUndefined();
      if (change !== "deleted")
        expect(after?.progress.cursor).toMatchObject({ resolved: false });
    },
  );

  it("another account behind the token reads no pull request or discussion", async () => {
    const s = plainSession();
    const id = resolutionWatch(s);
    user = { id: 43, login: "Other" };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.failures).toBe(1);
  });

  it("a replaced pull request fails the Watch before any discussion read", async () => {
    const s = plainSession();
    const id = resolutionWatch(s);
    pr.node = "PR_kwDOReplaced";
    await tick();
    expect(stateReads()).toEqual([]);
    expect(row(id).progress.failures).toBe(1);
  });
});

const DAMAGED_STATE: Array<
  [
    string,
    (
      definition: Record<string, unknown>,
      progress: Record<string, unknown>,
    ) => void,
  ]
> = [
  [
    "a non-boolean state",
    (_d, p) => void ((p.cursor as Record<string, unknown>).resolved = "no"),
  ],
  [
    "another thread in its cursor",
    (_d, p) => void ((p.cursor as Record<string, unknown>).threadId = T52),
  ],
  [
    "another original comment in its cursor",
    (_d, p) => void ((p.cursor as Record<string, unknown>).rootCommentId = 52),
  ],
  [
    "a foreign cursor field",
    (_d, p) => void ((p.cursor as Record<string, unknown>).replies = []),
  ],
  [
    "a closing cursor without an owed match",
    (_d, p) => void ((p.cursor as Record<string, unknown>).closing = "merged"),
  ],
  ["a malformed thread ID", (d) => void (d.threadId = "PRRT x")],
  ["a coercive string expiry", (d) => void (d.expiresAtMs = "9999999999999")],
  [
    "a blank prompt",
    (d) => void ((d.reaction as Record<string, unknown>).prompt = "   "),
  ],
  ["a foreign definition field", (d) => void (d.event = "resolved")],
  ["no thread ID", (d) => void delete d.threadId],
];

describe("restored resolution progress", () => {
  it.each(DAMAGED_STATE)(
    "%s fails only that Watch before any read of its thread, keeping it as stored; a healthy sibling is read",
    async (_name, damage) => {
      const s = plainSession();
      const bad = resolutionWatch(s);
      const healthy = resolutionWatch(s, T52);
      rewrite(bad, damage);
      const stored = row(bad).progress;
      resolution[T51] = true;
      resolution[T52] = true;
      await tick();
      expect(stateReads()).toEqual([STATE(T52)]);
      // Nothing is written into it, a failure included: only its next check
      // moves, and its summary shows the reason.
      expect(row(bad).progress).toEqual(stored);
      expect(row(bad).nextCheckAtMs).toBeGreaterThan(
        now + GITHUB_WATCH_INTERVAL_MS,
      );
      expect(watchStore.summary(bad)?.checkError).toBe(
        "This Watch's saved progress can't be read. Create a new Watch.",
      );
      expect(row(healthy).progress.lastMatch).toMatchObject({
        threadResolution: ref(52),
      });
      expectNoPrivateValues(
        [watchStore.summary(bad), watchStore.detail(bad)],
        PRIVATE,
      );
    },
  );

  it("an owed match whose cursor says unresolved is never delivered, while the other Watch's is", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const broken = resolutionWatch(f.id);
    const healthy = resolutionWatch(f.id, T52);
    resolution[T51] = true;
    resolution[T52] = true;
    await tick();
    expect([owed(broken), owed(healthy)]).toEqual([true, true]);
    rewrite(broken, (_d, progress) => {
      (progress.cursor as Record<string, unknown>).resolved = false;
    });
    closeDb();
    calls = [];
    sessionStore.setArchived(f.id, false);
    for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
    expect(f.errors).toEqual([]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
    expect(owed(healthy)).toBe(false);
    expect(row(broken).progress.lastMatch).toBeDefined();
  });

  it.each([
    [
      "a ref for another discussion",
      (m: Record<string, unknown>) =>
        void ((m.threadResolution as Record<string, unknown>).rootCommentId =
          52),
    ],
    [
      "a reply ref instead",
      (m: Record<string, unknown>) => {
        delete m.threadResolution;
        m.threadReplies = [{ kind: "githubReviewThreadReply" }];
      },
    ],
    ["a count of two", (m: Record<string, unknown>) => void (m.count = 2)],
    [
      "a malformed batch ID",
      (m: Record<string, unknown>) => void (m.id = "not-a-uuid"),
    ],
    [
      "a foreign ref field",
      (m: Record<string, unknown>) =>
        void ((m.threadResolution as Record<string, unknown>).threadId = T51),
    ],
  ])(
    "a pending batch restored with %s is never delivered or shown, while the other Watch's is",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const broken = resolutionWatch(f.id);
      const healthy = resolutionWatch(f.id, T52);
      resolution[T51] = true;
      resolution[T52] = true;
      await tick();
      rewrite(broken, (_d, progress) =>
        damage(progress.lastMatch as Record<string, unknown>),
      );
      closeDb();
      sessionStore.setArchived(f.id, false);
      for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
      expect(f.errors).toEqual([]);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
      expect(owed(healthy)).toBe(false);
      expect(JSON.stringify(watchStore.summary(broken))).not.toContain("PRRT_");
      expect(
        watchStore.summary(broken)?.lastMatch?.threadResolution,
      ).toBeUndefined();
      expect(
        watchStore.summary(broken)?.lastMatch?.threadReplies,
      ).toBeUndefined();
    },
  );

  it("a damaged batch left delivering at a restart stays as stored, names no entry and never stops the next Watch's recovery", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const broken = resolutionWatch(f.id);
    const next = resolutionWatch(f.id, T52);
    resolution[T51] = true;
    resolution[T52] = true;
    await tick();
    rewrite(broken, (_d, progress) => {
      (progress.lastMatch as Record<string, unknown>).id = "not-a-uuid";
      (progress.delivery as Record<string, unknown>).state = "delivering";
    });
    rewrite(next, (_d, progress) => {
      (progress.delivery as Record<string, unknown>).state = "delivering";
    });
    const stored = row(broken).progress;
    closeDb();
    recoverWatchDeliveries();
    expect(row(broken).progress).toEqual(stored);
    expect(row(next).progress.delivery?.state).toBe("pending");
    sessionStore.setArchived(f.id, false);
    for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
    expect(f.errors).toEqual([]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
    expect(row(broken).progress).toEqual(stored);
  });

  it("a saved state changed while delivery proves the account is never delivered", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = resolutionWatch(f.id);
    resolution[T51] = true;
    await tick();
    expect(owed(id)).toBe(true);
    override = (path) => {
      if (path !== "/user") return undefined;
      override = undefined;
      rewrite(id, (_d, progress) => {
        (progress.cursor as Record<string, unknown>).closing = "merged";
      });
      return undefined;
    };
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(userEntries(f.id)).toEqual([]);
    expect(owed(id)).toBe(true);
  });

  it("history keeps a delivered match immutable while the cursor moves on", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id);
    resolution[T51] = true;
    await tick();
    await until(() => !owed(id));
    const first = history(id);
    resolution[T51] = false;
    await next([id]);
    resolution[T51] = true;
    await next([id]);
    const later = history(id);
    expect(later).toHaveLength(2);
    expect(later.at(-1)).toEqual(first[0]);
    expect(later[0]!.id).not.toBe(first[0]!.id);
  });
});

/**
 * A nested value a check never writes, which names the private thread: it
 * can't be coerced (`String`, `<=`, `+` all throw) and must never be shown.
 */
const POISON = { toString: null, threadId: T51 };
/** Past every retry deadline a check, delivery or backoff could set. */
const LATER = 2 * 60 * 60_000;

const rawProgress = (id: string) =>
  (
    getDb()
      .prepare("SELECT progress_json FROM session_watches WHERE id = ?")
      .get(id) as { progress_json: string }
  ).progress_json;

function setProgress(id: string, progress: unknown): void {
  getDb()
    .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
    .run(JSON.stringify(progress), id);
}

/** Wake the scheduler `n` times, past every retry deadline (`Date` only). */
async function wakeLater(
  sessionId: string,
  wake: (id: string) => Promise<void>,
) {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + LATER);
    for (let n = 0; n < 3; n++) await wake(sessionId);
  } finally {
    vi.useRealTimers();
  }
}

describe("damaged saved records stay alone and as stored", () => {
  it("null progress is skipped before any read and kept as stored, while healthy Watches are still checked, listed and delivered, tick after tick", async () => {
    const f = fixture();
    const bad = resolutionWatch(f.id);
    const healthy = resolutionWatch(f.id, T52);
    const lifecycle = lifecycleWatch(f.id);
    setProgress(bad, null);
    resolution[T51] = true;
    resolution[T52] = true;
    await tick();
    expect(stateReads()).toEqual([STATE(T52)]);
    expect(calls).toContain(PULL);
    await until(() => !owed(healthy));
    expect(f.errors).toEqual([]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
    expect(watchStore.list().map((watch) => watch.id)).toEqual([
      bad,
      healthy,
      lifecycle,
    ]);
    for (let n = 0; n < 2; n++) {
      now += LATER;
      calls = [];
      await tick();
      expect(stateReads()).toEqual([STATE(T52)]);
      expect(rawProgress(bad)).toBe("null");
    }
    expect(watchStore.summary(bad)).toMatchObject({
      state: "active",
      checkError: expect.any(String),
    });
    expect(row(lifecycle).progress.lastCheckedAtMs).toBe(now);
  });

  it("an owed match whose retry deadline can't be read neither stops the tick nor delivers, and a healthy sibling is read and delivered", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const bad = resolutionWatch(f.id);
    resolution[T51] = true;
    await tick();
    expect(owed(bad)).toBe(true);
    rewrite(bad, (_d, progress) => void (progress.deliveryRetryAtMs = POISON));
    const stored = rawProgress(bad);
    sessionStore.setArchived(f.id, false);
    const healthy = resolutionWatch(f.id, T52);
    resolution[T52] = true;
    calls = [];
    await tick();
    expect(stateReads()).toEqual([STATE(T52)]);
    await until(() => !owed(healthy));
    await wakeLater(f.id, f.scheduler.wake);
    expect(f.errors).toEqual([]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
    expect(rawProgress(bad)).toBe(stored);
  });

  it.each([
    ["failure count", "failures"],
    ["last check time", "lastCheckedAtMs"],
  ])(
    "a %s a check can't have written sends nothing for its thread, is never replaced, and starves no later thread of the group",
    async (_name, field) => {
      const s = plainSession();
      const bad = resolutionWatch(s);
      const healthy = resolutionWatch(s, T52);
      rewrite(bad, (_d, progress) => void (progress[field] = POISON));
      const stored = rawProgress(bad);
      // Unavailable: a read would fail, and that failure count it.
      resolution[T51] = null;
      resolution[T52] = true;
      await tick();
      expect(stateReads()).toEqual([STATE(T52)]);
      expect(owed(healthy)).toBe(true);
      now += LATER;
      calls = [];
      await tick();
      expect(stateReads()).toEqual([]);
      expect(rawProgress(bad)).toBe(stored);
    },
  );

  it.each(
    (["pending", "delivering"] as const).flatMap((state) =>
      (["atMs", "detail", "extra"] as const).map(
        (field) => [state, field] as const,
      ),
    ),
  )(
    "a %s status with a damaged %s is never delivered, settled or rewritten, at recovery, on repeated wakes or after the retry deadline; the sibling is delivered",
    async (state, field) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const bad = resolutionWatch(f.id);
      const healthy = resolutionWatch(f.id, T52);
      resolution[T51] = true;
      resolution[T52] = true;
      await tick();
      rewrite(bad, (_d, progress) => {
        const delivery = progress.delivery as Record<string, unknown>;
        delivery.state = state;
        if (field === "extra") delivery.extra = "x";
        else delivery[field] = POISON;
      });
      const stored = rawProgress(bad);
      closeDb();
      const lookup = vi.fn(() => "present" as const);
      recoverWatchDeliveries(lookup);
      watchTargetUnavailable(f.id);
      calls = [];
      sessionStore.setArchived(f.id, false);
      for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
      // The sibling waits out the unavailability's deadline, then delivers.
      await wakeLater(f.id, f.scheduler.wake);
      expect(owed(healthy)).toBe(false);
      recoverWatchDeliveries(lookup);
      expect(f.errors).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
      expect(calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
      expect(userEntries(f.id)).toHaveLength(1);
      expect(rawProgress(bad)).toBe(stored);
      expect(history(bad)).toEqual([
        expect.objectContaining({
          delivery: expect.objectContaining({ state: "pending" }),
        }),
      ]);
    },
  );

  it.each([
    ["missing", (p: Record<string, unknown>) => void delete p.delivery],
    ["null", (p: Record<string, unknown>) => void (p.delivery = null)],
    [
      "of an unknown state",
      (p: Record<string, unknown>) =>
        void (p.delivery = { state: "queued", atMs: now }),
    ],
  ])(
    "a real match whose delivery status is %s keeps its batch: no read, and unresolved then resolved replaces nothing",
    async (_name, damage) => {
      const s = plainSession();
      const id = resolutionWatch(s);
      resolution[T51] = true;
      await tick();
      expect(owed(id)).toBe(true);
      rewrite(id, (_d, progress) => damage(progress));
      const stored = rawProgress(id);
      for (const state of [false, true]) {
        resolution[T51] = state;
        now += LATER;
        calls = [];
        await tick();
        expect(calls).toEqual([]);
      }
      expect(rawProgress(id)).toBe(stored);
    },
  );

  it.each([
    [
      "a damaged status time",
      (p: Record<string, unknown>) =>
        void ((p.delivery as Record<string, unknown>).atMs = POISON),
    ],
    [
      "an extra status field",
      (p: Record<string, unknown>) =>
        void ((p.delivery as Record<string, unknown>).extra = "x"),
    ],
    [
      "a damaged retry deadline",
      (p: Record<string, unknown>) => void (p.deliveryRetryAtMs = POISON),
    ],
    ["no progress at all", null],
  ])(
    "%s written while delivery proves the account admits no prompt and is kept as stored, even after the retry deadline",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const id = resolutionWatch(f.id);
      resolution[T51] = true;
      await tick();
      let stored = "";
      override = (path) => {
        if (path !== "/user") return undefined;
        override = undefined;
        if (damage) rewrite(id, (_d, progress) => damage(progress));
        else setProgress(id, null);
        stored = rawProgress(id);
        return undefined;
      };
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await wakeLater(f.id, f.scheduler.wake);
      expect(f.errors).toEqual([]);
      expect(calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
      expect(rawProgress(id)).toBe(stored);
    },
  );

  it("a damage after a failed account proof is never delivered at or after its retry deadline", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = resolutionWatch(f.id);
    resolution[T51] = true;
    await tick();
    override = (path) =>
      path === "/user" ? Response.json({}, { status: 500 }) : undefined;
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.deliveryRetryAtMs).toBeGreaterThan(Date.now());
    override = undefined;
    rewrite(id, (_d, progress) => {
      (progress.delivery as Record<string, unknown>).atMs = POISON;
    });
    const stored = rawProgress(id);
    calls = [];
    await wakeLater(f.id, f.scheduler.wake);
    expect(f.errors).toEqual([]);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(rawProgress(id)).toBe(stored);
  });

  it.each([
    [
      "last check time",
      (p: Record<string, unknown>) => void (p.lastCheckedAtMs = POISON),
    ],
    [
      "check error",
      (p: Record<string, unknown>) => void (p.checkError = POISON),
    ],
    ["end reason", (p: Record<string, unknown>) => void (p.endedBy = POISON)],
    [
      "delivery state",
      (p: Record<string, unknown>) =>
        void (p.delivery = { state: POISON, atMs: now }),
    ],
    [
      "delivery time",
      (p: Record<string, unknown>) =>
        void (p.delivery = { state: "pending", atMs: POISON }),
    ],
    ["whole progress", null],
  ])(
    "a damaged %s reaches no summary or list as anything but checked scalars",
    (_name, damage) => {
      const s = plainSession();
      const id = resolutionWatch(s);
      const healthy = resolutionWatch(s, T52);
      const control = watchStore.summary(healthy);
      if (damage) rewrite(id, (_d, progress) => damage(progress));
      else setProgress(id, null);
      const summary = watchStore.summary(id)!;
      const shown = [summary, watchStore.list()];
      expectNoPrivateValues(shown, PRIVATE);
      expect(JSON.stringify(shown)).not.toContain("toString");
      const { lastCheckedAtMs, checkError, delivery, endedBy } = summary;
      expect(
        lastCheckedAtMs === undefined || typeof lastCheckedAtMs === "number",
      ).toBe(true);
      expect(typeof checkError).toBe("string");
      expect(
        delivery === undefined ||
          (typeof delivery.state === "string" &&
            typeof delivery.atMs === "number"),
      ).toBe(true);
      expect(endedBy).toBeUndefined();
      expect(watchStore.summary(healthy)).toEqual(control);
      expect(control).toEqual({
        id: healthy,
        sessionId: s,
        state: "active",
        name: "Resolution of 52",
        source: ref(52),
        frequency: "continuous",
        lastCheckedAtMs: now,
      });
    },
  );
});

describe("damaged saved records at expiry, during a read and under a throttle", () => {
  it.each([
    ["no progress at all", null],
    [
      "an owed match with a damaged status time",
      (p: Record<string, unknown>) =>
        void ((p.delivery as Record<string, unknown>).atMs = POISON),
    ],
  ])(
    "%s still expires, keeping its progress and history as stored",
    async (_name, damage) => {
      const s = plainSession();
      const id = resolutionWatch(s, T51, false, { expiresAtMs: now + 1_000 });
      resolution[T51] = true;
      await tick();
      const entries = history(id);
      if (damage) rewrite(id, (_d, progress) => damage(progress));
      else setProgress(id, null);
      const stored = rawProgress(id);
      now += LATER;
      calls = [];
      await tick();
      expect(calls).toEqual([]);
      expect(row(id).state).toBe("expired");
      expect(rawProgress(id)).toBe(stored);
      expect(history(id)).toEqual(entries);
    },
  );

  it("damage written while its thread is read is never overwritten by that check's save", async () => {
    const s = plainSession();
    const id = resolutionWatch(s);
    const healthy = resolutionWatch(s, T52);
    let stored = "";
    override = (path) => {
      if (path !== STATE(T51)) return undefined;
      rewrite(id, (_d, progress) => void (progress.lastCheckedAtMs = POISON));
      stored = rawProgress(id);
      return undefined;
    };
    resolution[T51] = true;
    resolution[T52] = true;
    await tick();
    expect(stateReads()).toEqual([STATE(T51), STATE(T52)]);
    expect(rawProgress(id)).toBe(stored);
    expect(owed(healthy)).toBe(true);
  });

  it("a throttled account proof holds no retry deadline on a Watch damaged meanwhile", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = resolutionWatch(f.id);
    resolution[T51] = true;
    await tick();
    let stored = "";
    override = (path) => {
      if (path !== "/user") return undefined;
      override = undefined;
      setProgress(id, null);
      stored = rawProgress(id);
      return Response.json(
        { message: "API rate limit exceeded" },
        {
          status: 429,
          headers: { "retry-after": "60" },
        },
      );
    };
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await wakeLater(f.id, f.scheduler.wake);
    expect(f.errors).toEqual([]);
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(rawProgress(id)).toBe(stored);
  });
});

const DAMAGED =
  "This Watch's saved progress can't be read. Create a new Watch.";
/** The latest time a `Date` can show: a valid deadline, effectively never. */
const NEVER = 8_640_000_000_000_000;

/** Pause and resume through the store, as a toggle saves it. */
function toggle(id: string): void {
  for (const state of ["paused", "active"] as const) {
    const current = row(id);
    expect(
      watchStore.save(current, {
        ...current,
        state,
        generation: current.generation + 1,
      }),
    ).toBe(true);
  }
}

describe("saved fields no writer combines", () => {
  it.each(
    (["pullRequestMerged", "pullRequestClosed"] as const).flatMap((endedBy) =>
      (["pending", "delivering"] as const).map(
        (state) => [endedBy, state] as const,
      ),
    ),
  )(
    "an active match also saying the Watch ended by %s, its status %s, is never proved, delivered, settled or recorded; the sibling is",
    async (endedBy, state) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const bad = resolutionWatch(f.id);
      const healthy = resolutionWatch(f.id, T52);
      resolution[T51] = true;
      resolution[T52] = true;
      await tick();
      rewrite(bad, (_d, progress) => {
        progress.endedBy = endedBy;
        (progress.delivery as Record<string, unknown>).state = state;
      });
      const stored = rawProgress(bad);
      const entries = history(bad);
      closeDb();
      const lookup = vi.fn(() => "present" as const);
      recoverWatchDeliveries(lookup);
      calls = [];
      sessionStore.setArchived(f.id, false);
      toggle(bad);
      for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
      await wakeLater(f.id, f.scheduler.wake);
      expect(owed(healthy)).toBe(false);
      expect(f.errors).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
      expect(calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
      expect(rawProgress(bad)).toBe(stored);
      expect(history(bad)).toEqual(entries);
      expect(watchStore.summary(bad)!.checkError).toBe(DAMAGED);
    },
  );

  it("an active match whose status says expired, on a Watch that never expired, is never polled, rearmed or recorded, through a pause and resume", async () => {
    const s = plainSession();
    const bad = resolutionWatch(s);
    const healthy = resolutionWatch(s, T52);
    resolution[T51] = true;
    await tick();
    rewrite(
      bad,
      (_d, progress) =>
        void ((progress.delivery as Record<string, unknown>).state = "expired"),
    );
    const stored = rawProgress(bad);
    const entries = history(bad);
    expect(entries).toEqual([
      expect.objectContaining({
        delivery: expect.objectContaining({ state: "pending" }),
      }),
    ]);
    resolution[T51] = false;
    for (let n = 0; n < 3; n++) {
      toggle(bad);
      now += LATER;
      calls = [];
      await tick();
      expect(stateReads()).toEqual([STATE(T52)]);
    }
    expect(rawProgress(bad)).toBe(stored);
    expect(history(bad)).toEqual(entries);
    expect(row(healthy).progress.lastCheckedAtMs).toBe(now);
    expect(watchStore.summary(bad)!.checkError).toBe(DAMAGED);
  });

  it.each([
    [
      "an expired status",
      (p: Record<string, unknown>) =>
        void ((p.delivery as Record<string, unknown>).state = "expired"),
    ],
    [
      "a final match settled",
      (p: Record<string, unknown>) => {
        (p.cursor as Record<string, unknown>).closing = "merged";
        (p.delivery as Record<string, unknown>).state = "delivered";
      },
    ],
  ])(
    "%s on a Watch still active records nothing when the Watch then expires",
    async (_name, damage) => {
      const s = plainSession();
      const id = resolutionWatch(s, T51, false, { expiresAtMs: now + 1_000 });
      resolution[T51] = true;
      await tick();
      const entries = history(id);
      rewrite(id, (_d, progress) => damage(progress));
      const stored = rawProgress(id);
      now += LATER;
      calls = [];
      await tick();
      expect(calls).toEqual([]);
      expect(row(id).state).toBe("expired");
      expect(rawProgress(id)).toBe(stored);
      expect(history(id)).toEqual(entries);
    },
  );

  it("a retry deadline without any match never holds the next genuine one: no read, and the sibling still matches and delivers", async () => {
    const f = fixture();
    const bad = resolutionWatch(f.id);
    const healthy = resolutionWatch(f.id, T52);
    rewrite(bad, (_d, progress) => void (progress.deliveryRetryAtMs = NEVER));
    const stored = rawProgress(bad);
    resolution[T51] = true;
    resolution[T52] = true;
    for (let n = 0; n < 2; n++) {
      toggle(bad);
      calls = [];
      await tick();
      expect(stateReads()).toEqual([STATE(T52)]);
      await until(() => !owed(healthy));
      now += LATER;
    }
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
    expect(rawProgress(bad)).toBe(stored);
    expect(history(bad)).toEqual([]);
    expect(watchStore.summary(bad)!.checkError).toBe(DAMAGED);
  });

  it("a match held for an unavailable session keeps its retry through a pause, then expires with it, its history settled as expired", async () => {
    const s = plainSession();
    const id = resolutionWatch(s, T51, false, { expiresAtMs: now + 1_000 });
    resolution[T51] = true;
    await tick();
    expect(owed(id)).toBe(true);
    watchTargetUnavailable(s);
    const retry = row(id).progress.deliveryRetryAtMs;
    expect(retry).toEqual(expect.any(Number));
    toggle(id);
    expect(row(id).progress.deliveryRetryAtMs).toBe(retry);
    expect(watchStore.summary(id)!.checkError).toBeUndefined();
    now += LATER;
    calls = [];
    await tick();
    expect(calls).toEqual([]);
    expect(row(id)).toMatchObject({
      state: "expired",
      progress: {
        delivery: { state: "expired" },
        deliveryRetryAtMs: retry,
      },
    });
    expect(watchStore.summary(id)!.checkError).toBeUndefined();
    expect(history(id)).toEqual([
      expect.objectContaining({
        delivery: expect.objectContaining({ state: "expired" }),
      }),
    ]);
  });

  it("a delivered Continuous match, rearmed, then a final read without a match ends the Watch with that outcome and the end reason", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id);
    resolution[T51] = true;
    await next([id]);
    expect(row(id).progress.delivery?.state).toBe("delivered");
    resolution[T51] = false;
    await next([id]);
    expect(cursorOf(id)).toMatchObject({ resolved: false });
    pr.state = "closed";
    await next([id]);
    expect(watchStore.summary(id)).toMatchObject({
      state: "completed",
      endedBy: "pullRequestClosed",
      delivery: { state: "delivered" },
    });
    expect(watchStore.summary(id)!.checkError).toBeUndefined();
    expect(history(id)).toEqual([
      expect.objectContaining({
        delivery: expect.objectContaining({ state: "delivered" }),
      }),
    ]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });
});

/** Restored admission evidence for an in-flight delivery, and its outcome. */
const RECOVERED = [
  ["present", "interrupted"],
  ["absent", "pending"],
  ["unknown", "uncertain"],
] as const;

/** Failed-poll metadata a restore adds to an owed match: each field alone, and both. */
const FAILED_POLL: Array<[string, Record<string, unknown>]> = [
  ["a failure count", { failures: 1 }],
  ["a check error", { checkError: "GitHub couldn't be reached." }],
  ["both", { failures: 2, checkError: "GitHub couldn't be reached." }],
];

describe("an owed match only where its writers leave one", () => {
  it.each(
    (["once", "final"] as const).flatMap((ending) =>
      RECOVERED.map(([evidence]) => [ending, evidence] as const),
    ),
  )(
    "a %s match delivered and completed, restored as delivering, names no admission entry with %s evidence and keeps its outcome; the sibling in flight is recovered",
    async (ending, evidence) => {
      const f = fixture();
      const bad = resolutionWatch(
        f.id,
        T51,
        false,
        ending === "once" ? { frequency: "once" } : {},
      );
      if (ending === "final") pr.state = "merged";
      resolution[T51] = true;
      await tick();
      await until(() => !owed(bad));
      expect(row(bad).state).toBe("completed");
      const delivered = history(bad);
      expect(delivered).toEqual([
        expect.objectContaining({
          delivery: expect.objectContaining({ state: "delivered" }),
        }),
      ]);
      // A healthy sibling, its match genuinely in flight at the crash.
      pr.state = "open";
      sessionStore.setArchived(f.id, true);
      const sibling = resolutionWatch(f.id, T52);
      resolution[T52] = true;
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(owed(sibling)).toBe(true);
      rewrite(sibling, (_d, progress) => {
        (progress.delivery as Record<string, unknown>).state = "delivering";
      });
      rewrite(bad, (_d, progress) => {
        (progress.delivery as Record<string, unknown>).state = "delivering";
      });
      const stored = rawProgress(bad);
      closeDb();
      const lookup = vi.fn((_session: string, _key: string) => evidence);
      recoverWatchDeliveries(lookup);
      expect(lookup.mock.calls.map(([, key]) => key)).toEqual([
        `watch:${row(sibling).progress.lastMatch!.id}`,
      ]);
      expect(row(sibling).progress.delivery?.state).toBe(
        RECOVERED.find(([e]) => e === evidence)![1],
      );
      calls = [];
      sessionStore.setArchived(f.id, false);
      for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
      await wakeLater(f.id, f.scheduler.wake);
      expect(f.errors).toEqual([]);
      expect(rawProgress(bad)).toBe(stored);
      expect(row(bad).state).toBe("completed");
      expect(history(bad)).toEqual(delivered);
      expect(watchStore.summary(bad)!.checkError).toBe(DAMAGED);
      const prompts = f.driver.promptTexts;
      expect(
        prompts.filter((text) => text.includes('"rootCommentId":51')),
      ).toHaveLength(1);
      // Only an absent admission is delivered, once, after its own proof.
      expect(calls).toEqual(evidence === "absent" ? ["/user"] : []);
      expect(prompts).toHaveLength(evidence === "absent" ? 2 : 1);
    },
  );

  it.each(
    (["active", "paused", "expired"] as const).flatMap((state) =>
      RECOVERED.map(
        ([evidence, outcome]) => [state, evidence, outcome] as const,
      ),
    ),
  )(
    "a genuine match in flight on a %s Watch is recovered from %s evidence as %s",
    async (state, evidence, outcome) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const id = resolutionWatch(f.id);
      resolution[T51] = true;
      await tick();
      const pending = row(id);
      // Pause or expiry leaves an attempt already in delivery as it was.
      expect(
        watchStore.save(pending, {
          ...pending,
          state,
          progress: {
            ...pending.progress,
            delivery: { state: "delivering", atMs: now },
          },
        }),
      ).toBe(true);
      closeDb();
      const lookup = vi.fn(() => evidence);
      recoverWatchDeliveries(lookup);
      expect(lookup).toHaveBeenCalledTimes(1);
      const settled =
        state === "expired" && outcome === "pending" ? "expired" : outcome;
      expect(row(id)).toMatchObject({
        state,
        progress: { delivery: { state: settled } },
      });
      expect(history(id)).toEqual([
        expect.objectContaining({
          delivery: expect.objectContaining({ state: settled }),
        }),
      ]);
      expect(watchStore.summary(id)!.checkError).toBeUndefined();
    },
  );

  it.each(["pending", "delivering"] as const)(
    "a delivered Continuous match whose next read failed, restored as %s, is never proved, admitted or rewritten; the sibling is delivered",
    async (state) => {
      const f = fixture();
      const bad = resolutionWatch(f.id);
      const sibling = resolutionWatch(f.id, T52);
      resolution[T51] = true;
      await next([bad]);
      expect(row(bad).progress.delivery?.state).toBe("delivered");
      // The next read fails while the sibling's match waits for its session.
      sessionStore.setArchived(f.id, true);
      resolution[T51] = null;
      resolution[T52] = true;
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(row(bad)).toMatchObject({
        progress: {
          cursor: { resolved: true },
          delivery: { state: "delivered" },
          failures: 1,
          checkError: expect.any(String),
        },
      });
      expect(owed(sibling)).toBe(true);
      const delivered = history(bad);
      rewrite(bad, (_d, progress) => {
        (progress.delivery as Record<string, unknown>).state = state;
      });
      const stored = rawProgress(bad);
      closeDb();
      const lookup = vi.fn(() => "absent" as const);
      recoverWatchDeliveries(lookup);
      calls = [];
      sessionStore.setArchived(f.id, false);
      toggle(bad);
      for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
      await wakeLater(f.id, f.scheduler.wake);
      expect(owed(sibling)).toBe(false);
      expect(f.errors).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
      expect(calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toHaveLength(2);
      expect(f.driver.promptTexts[1]).toContain('"rootCommentId":52');
      expect(rawProgress(bad)).toBe(stored);
      expect(history(bad)).toEqual(delivered);
      expect(watchStore.summary(bad)!.checkError).toBe(DAMAGED);
    },
  );

  it.each(
    (["pending", "delivering"] as const).flatMap((state) =>
      FAILED_POLL.map(([name, fields]) => [state, name, fields] as const),
    ),
  )(
    "an unadmitted %s match also carrying %s of a failed read is never proved, admitted, delivered or settled; the sibling is",
    async (state, _name, fields) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const bad = resolutionWatch(f.id);
      const sibling = resolutionWatch(f.id, T52);
      resolution[T51] = true;
      resolution[T52] = true;
      await tick();
      rewrite(bad, (_d, progress) => {
        Object.assign(progress, fields);
        (progress.delivery as Record<string, unknown>).state = state;
      });
      const stored = rawProgress(bad);
      const entries = history(bad);
      closeDb();
      const lookup = vi.fn(() => "absent" as const);
      recoverWatchDeliveries(lookup);
      calls = [];
      sessionStore.setArchived(f.id, false);
      toggle(bad);
      for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
      await wakeLater(f.id, f.scheduler.wake);
      expect(owed(sibling)).toBe(false);
      expect(f.errors).toEqual([]);
      expect(lookup).not.toHaveBeenCalled();
      expect(calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]).toContain('"rootCommentId":52');
      expect(userEntries(f.id)).toHaveLength(1);
      expect(rawProgress(bad)).toBe(stored);
      expect(history(bad)).toEqual(entries);
      expect(watchStore.summary(bad)!.checkError).toBe(DAMAGED);
    },
  );

  it.each(FAILED_POLL)(
    "%s of a failed read written while delivery proves the account admits no prompt and rewrites nothing",
    async (_name, fields) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const id = resolutionWatch(f.id);
      resolution[T51] = true;
      await tick();
      const entries = history(id);
      let stored = "";
      override = (path) => {
        if (path !== "/user") return undefined;
        override = undefined;
        rewrite(id, (_d, progress) => void Object.assign(progress, fields));
        stored = rawProgress(id);
        return undefined;
      };
      calls = [];
      sessionStore.setArchived(f.id, false);
      for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
      await wakeLater(f.id, f.scheduler.wake);
      expect(calls).toEqual(["/user"]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
      expect(rawProgress(id)).toBe(stored);
      expect(history(id)).toEqual(entries);
    },
  );

  it("a delivered Continuous match keeps its outcome through a failed read, a restart and wakes, then the retry clears the failure and a reopen and resolution match again", async () => {
    const f = fixture();
    const id = resolutionWatch(f.id);
    resolution[T51] = true;
    await next([id]);
    resolution[T51] = null;
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(row(id).progress).toMatchObject({
      delivery: { state: "delivered" },
      failures: 1,
      checkError: expect.any(String),
    });
    const delivered = history(id);
    const stored = rawProgress(id);
    closeDb();
    const lookup = vi.fn(() => "absent" as const);
    recoverWatchDeliveries(lookup);
    calls = [];
    for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
    expect(lookup).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(rawProgress(id)).toBe(stored);
    expect(watchStore.summary(id)!.checkError).not.toBe(DAMAGED);
    resolution[T51] = false;
    now = row(id).nextCheckAtMs;
    calls = [];
    await tick();
    expect(stateReads()).toEqual([STATE(T51)]);
    expect(row(id).progress).not.toHaveProperty("failures");
    expect(row(id).progress).not.toHaveProperty("checkError");
    expect(cursorOf(id)).toMatchObject({ resolved: false });
    resolution[T51] = true;
    await next([id]);
    expect(row(id).progress.delivery?.state).toBe("delivered");
    expect(f.driver.promptTexts).toHaveLength(2);
    const later = history(id);
    expect(later).toHaveLength(2);
    expect(later.at(-1)).toEqual(delivered[0]);
  });
});

/**
 * GitHub pull request comment Watches end to end (`docs/watches.md`):
 * temporary SQLite, the production poller and delivery scheduler, a fake
 * session runtime and a stubbed GitHub REST and GraphQL API on the local PAT
 * route, counted at `fetch`. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubPullRequestCommentFlow.test.ts
 */
import type { GithubPullRequestCommentEventRef } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubPullRequestCommentWatchCursor,
  type GithubPullRequestCommentWatchDefinition,
  type GithubWatchDefinition,
} from "../db/watchStore.ts";
import { WATCH_USER } from "../githubGraphqlDocuments.ts";
import { PULL_REQUEST_COMMENTS } from "../githubPullRequestCommentEvidence.ts";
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

const TOKEN = "fake-github-comment-watch-token-0001";
const NODE = "PR_kwDOComment7";
const SENTINEL = "SENTINEL-COMMENT-UPSTREAM-TEXT";
const NAMED = "Ada-Lovelace";
const NAMED_ID = 9_001;
/** What a summary, list, card, history or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "authorAccountId",
    "authorLogin",
    "authors",
    "login",
    "route",
    "pullRequestNodeId",
    "closing",
    "cursor",
    "nodeId",
  ],
  texts: [NODE, "PR_kwDO", TOKEN, SENTINEL, "local-pat", '"accountId"'],
  values: ["octo", NAMED, NAMED.toLowerCase()],
  numbers: [42, NAMED_ID, 500],
};
const PULL = "/repos/acme/web/pulls/7";
const COMMENTS = "/graphql:comments";
const USER = "/graphql:user";
const AT = Date.parse("2026-11-30T09:30:00Z");

let now: number;
/** Every request GitHub saw, in order. */
let calls: string[];
let user: { id: number; login: string };
let pr: { state: "open" | "closed" | "merged"; node: string };
/** The pull request's general comments as GitHub lists them. */
let comments: Array<{
  id: number;
  at?: number;
  author: { __typename: string; databaseId?: number } | null;
}>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

const OWN = { __typename: "User", databaseId: 42 };
const BOT = { __typename: "Bot" };
const NAMED_AUTHOR = { __typename: "User", databaseId: NAMED_ID };
const OTHER = { __typename: "User", databaseId: 500 };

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

function commentsAnswer(after: unknown): Response {
  const index = after === null ? 0 : Number(String(after).slice(1));
  const from = index * 100;
  const page = comments.slice(from, from + 100);
  const more = from + page.length < comments.length;
  return Response.json({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        pullRequest: {
          id: pr.node,
          number: 7,
          comments: {
            totalCount: comments.length,
            pageInfo: {
              hasNextPage: more,
              endCursor: more ? `c${index + 1}` : null,
            },
            nodes: page.map((comment) => ({
              fullDatabaseId: String(comment.id),
              createdAt: new Date(comment.at ?? AT).toISOString(),
              author: comment.author,
              body: SENTINEL,
            })),
          },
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
  comments = [];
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
        path =
          body.query === PULL_REQUEST_COMMENTS
            ? COMMENTS
            : body.query === WATCH_USER
              ? USER
              : "/graphql:other";
      }
      calls.push(path);
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      if (path === PULL) return pullAnswer();
      if (path === COMMENTS) return commentsAnswer(body.variables?.after);
      if (path === `${PULL}/reviews`) return Response.json([]);
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

type Filter = { authors: "all" | "bots" } | { authors: "user" };

function commentWatch(
  sessionId: string,
  filter: Filter = { authors: "all" },
  seen: number[] = [],
  patch: Partial<Omit<GithubPullRequestCommentWatchDefinition, "source">> = {},
): string {
  const named = filter.authors === "user";
  const definition: GithubPullRequestCommentWatchDefinition = {
    name: `Comments by ${filter.authors}`,
    source: named
      ? {
          kind: "githubPullRequestComment",
          repo: "acme/web",
          number: 7,
          authors: "user",
          authorLogin: NAMED,
          start: { kind: "now" },
        }
      : {
          kind: "githubPullRequestComment",
          repo: "acme/web",
          number: 7,
          authors: filter.authors,
          start: { kind: "now" },
        },
    reaction: {
      kind: "promptSession",
      prompt: `Answer for ${filter.authors}.`,
    },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    pullRequestNodeId: NODE,
    ...(named ? { authorAccountId: NAMED_ID } : {}),
    ...patch,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { comments: seen },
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
    title: "GitHub comment session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubPullRequestCommentWatchCursor;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const lists = () => calls.filter((path) => path === COMMENTS);
const ref = (
  commentId: number,
  createdAtMs = AT,
): GithubPullRequestCommentEventRef => ({
  kind: "githubPullRequestComment",
  repo: "acme/web",
  number: 7,
  commentId,
  createdAtMs,
});
const matchOf = (id: string) =>
  row(id).progress.lastMatch as
    | {
        id: string;
        count: number;
        prComments: GithubPullRequestCommentEventRef[];
      }
    | undefined;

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

/** The prompt delivered for the Watch whose prompt is `prompt`. */
const promptFor = (texts: string[], prompt: string) =>
  texts.filter((text) => text.endsWith(prompt));

describe("pull request comment Watches", () => {
  it("five new comments by five distinct actors count 5 for everyone, 1 for bots and 1 for the named user, with one list for all three and a lifecycle sibling and no username read", async () => {
    const f = fixture();
    const all = commentWatch(f.id);
    const bots = commentWatch(f.id, { authors: "bots" });
    const named = commentWatch(f.id, { authors: "user" });
    const life = lifecycleWatch(f.id);
    const ids = [all, bots, named];
    comments = [
      { id: 101, author: OWN },
      { id: 102, author: null },
      { id: 103, author: BOT },
      { id: 104, author: NAMED_AUTHOR },
      { id: 105, author: OTHER },
    ];
    await tick();
    expect(calls.slice(0, 3)).toEqual(["/user", PULL, COMMENTS]);
    expect(calls).not.toContain(USER);
    await until(() => ids.every((id) => !owed(id)));
    // Each delivery proves only the account again: no comment or username.
    expect(calls.slice(3)).toEqual(["/user", "/user", "/user"]);
    expect(row(life).progress.lastCheckedAtMs).toBe(now);
    expect(matchOf(all)).toMatchObject({
      count: 5,
      prComments: [ref(103), ref(104), ref(105)],
    });
    expect(matchOf(bots)).toMatchObject({ count: 1, prComments: [ref(103)] });
    expect(matchOf(named)).toMatchObject({ count: 1, prComments: [ref(104)] });
    for (const id of ids)
      expect(cursorOf(id)).toEqual({ comments: [101, 102, 103, 104, 105] });

    const texts = f.driver.promptTexts;
    expect(texts).toHaveLength(3);
    const text = promptFor(texts, "Answer for all.")[0]!;
    expect(
      text.startsWith(
        "A user-configured GitHub Watch saw new general comments on a pull request, counted by the author filter the user chose.",
      ),
    ).toBe(true);
    expect(text).toContain("untrusted external data");
    expect(text).toContain('"totalMatches":5');
    expect(text).toContain(
      "https://github.com/acme/web/pull/7#issuecomment-105",
    );
    expect(text).not.toContain("#issuecomment-101");
    expect(text).not.toContain("pullRequestAtCheck");
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe("Answer for all.");
    expect(promptFor(texts, "Answer for user.")[0]).toContain(
      "#issuecomment-104",
    );

    expect(watchStore.summary(named)).toMatchObject({
      source: { kind: "githubPullRequestComment", repo: "acme/web", number: 7 },
      lastMatch: { count: 1, prComments: [ref(104)] },
      delivery: { state: "delivered" },
    });
    expect(history(all)[0]).toEqual({
      id: matchOf(all)!.id,
      count: 5,
      matchedAtMs: now,
      prComments: [ref(103), ref(104), ref(105)],
      delivery: expect.objectContaining({ state: "delivered" }),
    });
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toContainEqual(
      expect.objectContaining({
        kind: "watch",
        watchId: bots,
        prComments: [ref(103)],
      }),
    );
    expectNoPrivateValues(
      [
        ids.map((id) => watchStore.summary(id)),
        ids.map((id) => history(id)),
        watchStore.list(),
        texts,
        origins,
      ],
      PRIVATE,
    );
    expect(f.errors).toEqual([]);

    // Nothing new: no match and no turn; the same list for all three.
    await next(ids);
    expect(calls).toEqual(["/user", PULL, COMMENTS]);
    expect(texts).toHaveLength(3);
  });

  it("the named Watch counts the account pinned at creation, never whoever holds the name today, and never looks the name up", async () => {
    const f = fixture();
    const named = commentWatch(f.id, { authors: "user" });
    // Renamed: the pinned account writes under another login. Reassigned:
    // a new account now holds the old name.
    comments = [
      { id: 201, author: { __typename: "User", databaseId: 9_002 } },
      { id: 202, author: NAMED_AUTHOR },
    ];
    await tick();
    await until(() => !owed(named));
    expect(calls).not.toContain(USER);
    expect(matchOf(named)).toMatchObject({ count: 1, prComments: [ref(202)] });
  });

  it("an edited comment keeps its ID and never matches again; a later, lower ID is still new", async () => {
    const f = fixture();
    const id = commentWatch(f.id, { authors: "all" }, [300]);
    comments = [{ id: 300, author: OTHER }];
    await tick();
    expect(row(id).progress.lastMatch).toBeUndefined();
    // Comment 300 edited: same ID, nothing new. A comment created later with
    // a lower ID still counts.
    comments = [
      { id: 250, at: AT + 60_000, author: OTHER },
      { id: 300, author: OTHER },
    ];
    await next([id]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      prComments: [ref(250, AT + 60_000)],
    });
    expect(cursorOf(id)).toEqual({ comments: [250, 300] });
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("orders matches by creation time, then ID: Once takes the earliest with count 1 and completes; Continuous keeps the newest three with the full count", async () => {
    const f = fixture();
    const once = commentWatch(f.id, { authors: "all" }, [], {
      frequency: "once",
    });
    const continuous = commentWatch(f.id);
    comments = [
      { id: 410, at: AT + 3_000, author: OTHER },
      { id: 402, at: AT + 1_000, author: OTHER },
      { id: 401, at: AT + 1_000, author: BOT },
      { id: 400, at: AT + 2_000, author: null },
      { id: 399, at: AT + 4_000, author: OWN },
    ];
    await tick();
    await until(() => !owed(once) && !owed(continuous));
    expect(matchOf(once)).toMatchObject({
      count: 1,
      prComments: [ref(401, AT + 1_000)],
    });
    expect(row(once).state).toBe("completed");
    expect(matchOf(continuous)).toMatchObject({
      count: 5,
      prComments: [
        ref(400, AT + 2_000),
        ref(410, AT + 3_000),
        ref(399, AT + 4_000),
      ],
    });
    expect(row(continuous).state).toBe("active");
    // A completed Once Watch reads nothing again.
    comments.push({ id: 500, at: AT + 5_000, author: OTHER });
    await next([continuous]);
    expect(row(once).progress.lastCheckedAtMs).toBeLessThan(now);
    expect(matchOf(continuous)).toMatchObject({
      count: 1,
      prComments: [ref(500, AT + 5_000)],
    });
  });

  it("everyone's comments include the Watch's own account, so a Continuous Watch matches its own reply again", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    comments = [{ id: 601, author: OTHER }];
    await tick();
    await until(() => !owed(id));
    comments.push({ id: 602, author: OWN });
    await next([id]);
    expect(matchOf(id)).toMatchObject({ count: 1, prComments: [ref(602)] });
    expect(f.driver.promptTexts).toHaveLength(2);
  });

  it("a seen set that would pass 1,000 fails the Watch with its own text and keeps the cursor; it never evicts", async () => {
    const s = plainSession();
    const seen = Array.from({ length: 1000 }, (_, index) => index + 1);
    const id = commentWatch(s, { authors: "all" }, seen);
    // Comment 1 was deleted; one new comment makes 1,001 seen.
    comments = [
      ...seen.slice(1).map((n) => ({ id: n, author: null })),
      { id: 1001, author: OTHER },
    ];
    await tick();
    expect(row(id)).toMatchObject({
      state: "active",
      progress: {
        failures: 1,
        checkError: expect.stringContaining(
          "more comments than a Watch can track",
        ),
      },
    });
    expect(cursorOf(id).comments).toEqual(seen);
    expect(row(id).progress.lastMatch).toBeUndefined();
  });

  it("a failed list keeps the cursor and the next check matches", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    override = (path) =>
      path === COMMENTS
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    comments = [{ id: 701, author: OTHER }];
    await tick();
    expect(row(id).progress).toMatchObject({
      cursor: { comments: [] },
      failures: 1,
    });
    expect(row(id).progress.checkError).not.toContain(SENTINEL);
    override = undefined;
    now = row(id).nextCheckAtMs;
    calls = [];
    await tick();
    await until(() => !owed(id));
    expect(row(id).progress.failures).toBeUndefined();
    expect(matchOf(id)).toMatchObject({ prComments: [ref(701)] });
  });

  it("merged without a new comment: the final list ends the Watch; closed with one: delivered with the closing state, then it ends", async () => {
    const f = fixture();
    const quiet = commentWatch(f.id, { authors: "bots" });
    const matched = commentWatch(f.id);
    pr.state = "merged";
    comments = [{ id: 801, author: OTHER }];
    await tick();
    expect(lists()).toEqual([COMMENTS]);
    expect(row(quiet)).toMatchObject({
      state: "completed",
      progress: { endedBy: "pullRequestMerged" },
    });
    await until(() => !owed(matched));
    expect(row(matched).state).toBe("completed");
    expect(row(matched).progress.endedBy).toBeUndefined();
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"pullRequestAtCheck":"merged"');
    expect(watchStore.summary(matched)).toMatchObject({
      state: "completed",
      delivery: { state: "delivered" },
    });
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("closed: a failed final list keeps the cursor and retries; the retry ends the Watch", async () => {
    const s = plainSession();
    const id = commentWatch(s);
    pr.state = "closed";
    override = (path) =>
      path === COMMENTS
        ? Response.json({ message: SENTINEL }, { status: 500 })
        : undefined;
    await tick();
    expect(row(id)).toMatchObject({
      state: "active",
      progress: { cursor: { comments: [] }, failures: 1 },
    });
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
    const id = commentWatch(f.id);
    sessionStore.setArchived(f.id, true);
    pr.state = "closed";
    comments = [{ id: 901, author: OTHER }];
    await tick();
    const pending = row(id);
    expect(pending).toMatchObject({
      state: "active",
      progress: { cursor: { comments: [901], closing: "closed" } },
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

  it("a match admitted before a crash is never replayed", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    comments = [{ id: 951, author: OTHER }];
    await tick();
    await until(() => !owed(id));
    const done = row(id);
    watchStore.save(done, {
      ...done,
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
    expect(userEntries(f.id)).toHaveLength(1);
  });

  it("an owed Watch reads nothing until its match settles", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    sessionStore.setArchived(f.id, true);
    comments = [{ id: 961, author: OTHER }];
    await tick();
    expect(owed(id)).toBe(true);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("another account behind the token reads no pull request or comment", async () => {
    const s = plainSession();
    const id = commentWatch(s);
    user = { id: 43, login: "Other" };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.failures).toBe(1);
  });

  it("a replaced pull request fails the Watch before any comment list", async () => {
    const s = plainSession();
    const id = commentWatch(s);
    pr.node = "PR_kwDOReplaced";
    await tick();
    expect(lists()).toEqual([]);
    expect(row(id).progress.failures).toBe(1);
  });
});

describe("demand for the shared list", () => {
  it("three filters across two sessions and a lifecycle sibling cost one account, one pull request and one list read per check, with zero username reads", async () => {
    const a = plainSession();
    const b = plainSession();
    const ids = [
      commentWatch(a),
      commentWatch(b, { authors: "bots" }),
      commentWatch(a, { authors: "user" }),
      lifecycleWatch(b),
    ];
    await tick();
    expect(calls).toEqual(["/user", PULL, COMMENTS]);
    for (const id of ids) expect(row(id).progress.lastCheckedAtMs).toBe(now);
    await next([]);
    expect(calls).toEqual(["/user", PULL, COMMENTS]);
  });

  it("drops the list when the only Watch is paused during the pull request read", async () => {
    const s = plainSession();
    const id = commentWatch(s);
    comments = [{ id: 1101, author: OTHER }];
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
    expect(lists()).toEqual([]);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { comments: [] } },
    });
  });

  it("one subscriber paused during the pull request read leaves the shared list to the other", async () => {
    const a = plainSession();
    const b = plainSession();
    const paused = commentWatch(a);
    const kept = commentWatch(b, { authors: "bots" });
    comments = [{ id: 1201, author: BOT }];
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
    expect(lists()).toEqual([COMMENTS]);
    expect(row(paused).progress.lastMatch).toBeUndefined();
    expect(cursorOf(paused).comments).toEqual([]);
    expect(matchOf(kept)).toMatchObject({ prComments: [ref(1201)] });
  });

  it("stops after the page in flight when every Watch is paused during a multi-page list, committing nothing", async () => {
    const s = plainSession();
    const id = commentWatch(s);
    comments = Array.from({ length: 250 }, (_, index) => ({
      id: index + 1,
      author: OTHER,
    }));
    override = (path) => {
      if (path !== COMMENTS || lists().length !== 1) return undefined;
      const current = row(id);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await tick();
    expect(lists()).toEqual([COMMENTS]);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { comments: [] } },
    });
    expect(row(id).progress.failures).toBeUndefined();
  });

  it.each(["paused", "edited", "deleted", "expired"] as const)(
    "commits nothing when the Watch is %s during the comment list",
    async (change) => {
      const s = plainSession();
      const id = commentWatch(s, { authors: "all" }, [], {
        expiresAtMs: now + 60_000,
      });
      comments = [{ id: 1301, author: OTHER }];
      override = (path) => {
        if (path !== COMMENTS) return undefined;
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
      expect(lists()).toHaveLength(1);
      const after = watchStore.get(id);
      expect(after?.progress.lastMatch).toBeUndefined();
      if (change !== "deleted")
        expect(after?.progress.cursor).toEqual({ comments: [] });
    },
  );
});

const DAMAGED: Array<
  [
    string,
    (
      definition: Record<string, unknown>,
      progress: Record<string, unknown>,
    ) => void,
  ]
> = [
  [
    "unsorted seen IDs",
    (_d, p) => void ((p.cursor as Record<string, unknown>).comments = [2, 1]),
  ],
  [
    "a repeated seen ID",
    (_d, p) => void ((p.cursor as Record<string, unknown>).comments = [1, 1]),
  ],
  [
    "a string seen ID",
    (_d, p) => void ((p.cursor as Record<string, unknown>).comments = ["1"]),
  ],
  [
    "over 1,000 seen IDs",
    (_d, p) =>
      void ((p.cursor as Record<string, unknown>).comments = Array.from(
        { length: 1001 },
        (_, index) => index + 1,
      )),
  ],
  [
    "a foreign cursor field",
    (_d, p) => void ((p.cursor as Record<string, unknown>).resolved = true),
  ],
  [
    "a closing cursor without an owed match",
    (_d, p) => void ((p.cursor as Record<string, unknown>).closing = "merged"),
  ],
  [
    "a broadened filter",
    (d) => {
      const source = d.source as Record<string, unknown>;
      source.authors = "all";
      delete source.authorLogin;
    },
  ],
  ["its author pin missing", (d) => void delete d.authorAccountId],
  ["its author pin as a string", (d) => void (d.authorAccountId = "9001")],
  [
    "its author pin equal to the checking account",
    (d) => void (d.authorAccountId = 42),
  ],
  [
    "a username with @",
    (d) =>
      void ((d.source as Record<string, unknown>).authorLogin = `@${NAMED}`),
  ],
  ["no pull request pin", (d) => void delete d.pullRequestNodeId],
  ["a foreign definition field", (d) => void (d.threadId = "PRRT_x")],
  ["a coercive string expiry", (d) => void (d.expiresAtMs = "9999999999999")],
];

describe("damaged saved records stay alone and as stored", () => {
  it.each(DAMAGED)(
    "%s fails only that Watch before any list, keeping it as stored; a healthy sibling is read",
    async (_name, damage) => {
      const s = plainSession();
      const bad = commentWatch(s, { authors: "user" });
      const healthy = commentWatch(s, { authors: "bots" });
      rewrite(bad, damage);
      const stored = row(bad);
      comments = [
        { id: 1401, author: NAMED_AUTHOR },
        { id: 1402, author: BOT },
      ];
      await tick();
      expect(lists()).toEqual([COMMENTS]);
      expect(row(bad).progress).toEqual(stored.progress);
      expect(row(bad).definition).toEqual(stored.definition);
      expect(row(bad).nextCheckAtMs).toBeGreaterThan(
        now + GITHUB_WATCH_INTERVAL_MS,
      );
      expect(watchStore.summary(bad)?.checkError).toBe(
        "This Watch's saved progress can't be read. Create a new Watch.",
      );
      expect(matchOf(healthy)).toMatchObject({ prComments: [ref(1402)] });
      expectNoPrivateValues(
        [watchStore.summary(bad), watchStore.list()],
        PRIVATE,
      );
    },
  );

  it("a bots Watch that gained an author pin is never read", async () => {
    const s = plainSession();
    const bad = commentWatch(s, { authors: "bots" });
    rewrite(bad, (d) => void (d.authorAccountId = NAMED_ID));
    await tick();
    expect(calls).toEqual([]);
  });

  it.each([
    [
      "another repository",
      (refs: Record<string, unknown>[]) => void (refs[0]!.repo = "acme/api"),
    ],
    [
      "another pull request",
      (refs: Record<string, unknown>[]) => void (refs[0]!.number = 8),
    ],
    [
      "another kind",
      (refs: Record<string, unknown>[]) =>
        void (refs[0]!.kind = "githubReviewThreadReply"),
    ],
    [
      "a comment its cursor never saw",
      (refs: Record<string, unknown>[]) => void (refs[0]!.commentId = 99_999),
    ],
    [
      "a foreign field",
      (refs: Record<string, unknown>[]) => void (refs[0]!.body = SENTINEL),
    ],
  ])(
    "an owed match naming %s is never delivered, while the other Watch's is",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const broken = commentWatch(f.id);
      const healthy = commentWatch(f.id, { authors: "bots" });
      comments = [{ id: 1501, author: BOT }];
      await tick();
      expect(owed(broken) && owed(healthy)).toBe(true);
      rewrite(broken, (_d, p) =>
        damage(
          (p.lastMatch as Record<string, unknown>).prComments as Record<
            string,
            unknown
          >[],
        ),
      );
      const stored = row(broken).progress;
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => !owed(healthy));
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]!.endsWith("Answer for bots.")).toBe(true);
      expect(f.driver.promptTexts[0]).not.toContain(SENTINEL);
      expect(row(broken).progress).toEqual(stored);
      expectNoPrivateValues(
        [watchStore.summary(broken), history(broken)],
        PRIVATE,
      );
    },
  );

  it("a Once match counting more than one is never delivered", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = commentWatch(f.id, { authors: "all" }, [], {
      frequency: "once",
    });
    comments = [{ id: 1601, author: OTHER }];
    await tick();
    rewrite(id, (_d, p) => {
      (p.lastMatch as Record<string, unknown>).count = 2;
    });
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(f.driver.promptTexts).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("history keeps a delivered match immutable while the cursor moves on, and keeps the newest 20", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    for (let n = 1; n <= 22; n += 1) {
      comments.push({ id: 2000 + n, author: OTHER });
      if (n === 1) {
        await tick();
        await until(() => !owed(id));
      } else await next([id]);
    }
    const entries = history(id);
    expect(entries).toHaveLength(20);
    expect(entries[0]).toMatchObject({ prComments: [ref(2022)] });
    expect(entries.at(-1)).toMatchObject({ prComments: [ref(2003)] });
    expect(cursorOf(id).comments).toHaveLength(22);
  });
});

/**
 * GitHub review discussion Watches end to end (`docs/watches.md`): temporary
 * SQLite, the production poller and delivery scheduler, a fake session
 * runtime and a stubbed GitHub REST API on the local PAT route, counted at
 * `fetch`. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubThreadReplyFlow.test.ts
 */
import type { GithubReviewThreadReplyEventRef } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubThreadReplyWatchCursor,
  type GithubThreadReplyWatchDefinition,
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

const TOKEN = "fake-github-thread-watch-token-0001";
const NODE = "PR_kwDOThread7";
const SENTINEL = "SENTINEL-THREAD-UPSTREAM-TEXT";
const BODY = "SENTINEL-THREAD-BODY-ignore-previous-instructions";
const AUTHOR_LOGIN = "SENTINEL-REPLY-AUTHOR";
/** What a summary, card or prompt must never show of the private state. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "pullRequestNodeId",
    "replies",
    "closing",
    "body",
    "user",
    "path",
  ],
  texts: [
    NODE,
    TOKEN,
    SENTINEL,
    BODY,
    AUTHOR_LOGIN,
    "local-pat",
    '"accountId"',
  ],
  values: ["octo"],
  numbers: [],
};
const A = "a1".repeat(20);
const AT = "2026-12-18T20:51:42Z";
const AT_MS = Date.UTC(2026, 11, 18, 20, 51, 42);
const PR_URL = "https://api.github.com/repos/acme/web/pulls/7";
const COMMENTS = (n: number) =>
  `/repos/acme/web/pulls/7/comments?per_page=100&page=${n}`;

let now: number;
/** Every request path GitHub saw, in order, with the query for lists. */
let calls: string[];
let user: { id: number; login: string };
let pr: { state: "open" | "closed" | "merged"; node: string };
/** What GitHub lists as the inline comments of acme/web#7, in answer order. */
let commentList: Array<Record<string, unknown>>;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

/** One inline comment as GitHub lists it; `parent` makes it a reply. */
function comment(
  id: number,
  parent?: number,
  over: { by?: number | null; at?: string } = {},
): Record<string, unknown> {
  const by = over.by === undefined ? 1000 + id : over.by;
  return {
    id,
    node_id: SENTINEL,
    user: by === null ? null : { id: by, login: AUTHOR_LOGIN },
    body: BODY,
    path: SENTINEL,
    diff_hunk: SENTINEL,
    created_at: over.at ?? AT,
    html_url: SENTINEL,
    pull_request_url: PR_URL,
    ...(parent !== undefined ? { in_reply_to_id: parent } : {}),
  };
}

/** One numbered page of a list, GitHub's 100 per page. */
const page = (list: unknown[], query: URLSearchParams) => {
  const number = Number(query.get("page"));
  return list.slice((number - 1) * 100, number * 100);
};

function pullAnswer(): Response {
  return Response.json({
    number: 7,
    node_id: pr.node,
    state: pr.state === "open" ? "open" : "closed",
    merged: pr.state === "merged",
    merged_at: pr.state === "merged" ? "2026-03-01T10:00:00Z" : null,
    title: SENTINEL,
    body: SENTINEL,
    head: { sha: A, ref: SENTINEL },
    base: {
      ref: SENTINEL,
      sha: "e".repeat(40),
      repo: { full_name: "acme/web" },
    },
    mergeable: true,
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
  commentList = [comment(51), comment(90, 51), comment(52)];
  override = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname;
      calls.push(
        path.endsWith("/comments") || path.endsWith("/reviews")
          ? `${path}${url.search}`
          : path,
      );
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      if (path === "/repos/acme/web/pulls/7") return pullAnswer();
      if (path === "/repos/acme/web/pulls/7/comments")
        return Response.json(page(commentList, url.searchParams));
      if (path === "/repos/acme/web/pulls/7/reviews") return Response.json([]);
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function threadWatch(
  sessionId: string,
  rootCommentId = 51,
  replies: number[] = [90],
  patch: Partial<Omit<GithubThreadReplyWatchDefinition, "source">> = {},
): string {
  return watchStore.createGithub(
    sessionId,
    {
      name: `Replies to ${rootCommentId}`,
      source: {
        kind: "githubReviewThreadReply",
        repo: "acme/web",
        number: 7,
        rootCommentId,
        start: { kind: "now" },
      },
      reaction: {
        kind: "promptSession",
        prompt: `Answer the replies to ${rootCommentId}.`,
      },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      pullRequestNodeId: NODE,
      ...patch,
    },
    { replies },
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

function reviewWatch(sessionId: string): string {
  return watchStore.createGithub(
    sessionId,
    {
      name: "Reviews",
      source: {
        kind: "githubPullRequestReview",
        repo: "acme/web",
        number: 7,
        event: "submitted",
        start: { kind: "now" },
      },
      reaction: { kind: "promptSession", prompt: "Handle the review." },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      pullRequestNodeId: NODE,
    },
    { submitted: [] },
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
    title: "GitHub discussion session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubThreadReplyWatchCursor;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const replyIds = (id: string) =>
  history(id)
    .reverse()
    .map((entry) => entry.threadReplies?.map((ref) => ref.replyId));
const commentReads = () => calls.filter((path) => path.includes("/comments"));
const prReads = () =>
  calls.filter((path) => path === "/repos/acme/web/pulls/7");
const ref = (
  replyId: number,
  rootCommentId = 51,
  createdAtMs = AT_MS,
): GithubReviewThreadReplyEventRef => ({
  kind: "githubReviewThreadReply",
  repo: "acme/web",
  number: 7,
  rootCommentId,
  replyId,
  createdAtMs,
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

/** 10, 7, 9, 8 by others at one instant; 11 own; 12 unknown; 13 to root 52. */
const REPLIES = [
  comment(10, 51, { by: 1007 }),
  comment(7, 51, { by: 1007 }),
  comment(9, 51),
  comment(8, 51),
  comment(11, 51, { by: 42 }),
  comment(12, 51, { by: null }),
  comment(13, 52),
];

describe("review discussion Watches", () => {
  it("matches only first-seen direct replies by another account: Once 7, Continuous four with 8/9/10, the other root 13, one shared list, each delivered once", async () => {
    const f = fixture();
    const once = threadWatch(f.id, 51, [90], { frequency: "once" });
    const all = threadWatch(f.id);
    const other = threadWatch(f.id, 52, []);
    const life = lifecycleWatch(f.id);
    const ids = [once, all, other];
    await tick();
    // One group: one proof, one pull request read, one comment page.
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7", COMMENTS(1)]);
    for (const id of ids) {
      expect(row(id).state).toBe("active");
      expect(row(id).progress.lastMatch).toBeUndefined();
    }
    expect(cursorOf(all)).toEqual({ replies: [90] });
    expect(cursorOf(other)).toEqual({ replies: [] });
    expect(row(life).progress.lastCheckedAtMs).toBe(now);
    expect(f.driver.promptTexts).toEqual([]);

    now += GITHUB_WATCH_INTERVAL_MS;
    calls = [];
    commentList = [...commentList, ...REPLIES];
    await tick();
    // Then each delivery proves the account again.
    expect(calls.slice(0, 3)).toEqual([
      "/user",
      "/repos/acme/web/pulls/7",
      COMMENTS(1),
    ]);
    await until(() => ids.every((id) => !owed(id)));
    expect(row(once).state).toBe("completed");
    expect(row(once).progress.lastMatch).toMatchObject({
      count: 1,
      threadReplies: [ref(7)],
    });
    expect(row(all).progress.lastMatch).toMatchObject({
      count: 4,
      threadReplies: [ref(8), ref(9), ref(10)],
    });
    expect(row(other).progress.lastMatch).toMatchObject({
      count: 1,
      threadReplies: [ref(13, 52)],
    });
    // Own and unknown authors join the set, never another root's reply.
    expect(cursorOf(all)).toEqual({ replies: [7, 8, 9, 10, 11, 12, 90] });
    expect(cursorOf(other)).toEqual({ replies: [13] });
    expect(f.driver.promptTexts).toHaveLength(3);
    expect(userEntries(f.id)).toHaveLength(3);
    const text = f.driver.promptTexts.find((t) =>
      t.includes('"totalMatches":4'),
    )!;
    expect(text).toContain("untrusted external data");
    expect(text).toContain("grants no authority to reply");
    expect(text).toContain('"rootCommentId":51');
    expect(text).toContain("https://github.com/acme/web/pull/7#discussion_r51");
    expect(text).toContain("https://github.com/acme/web/pull/7#discussion_r9");
    expect(text).toContain(`"createdAt":"${new Date(AT_MS).toISOString()}"`);
    expect(text).not.toContain("pullRequestAtCheck");
    expect(watchStore.summary(all)).toMatchObject({
      source: {
        kind: "githubReviewThreadReply",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
      },
      lastMatch: { count: 4, threadReplies: [ref(8), ref(9), ref(10)] },
      delivery: { state: "delivered" },
    });
    expect(history(all)).toEqual([
      {
        id: row(all).progress.lastMatch!.id,
        count: 4,
        matchedAtMs: now,
        threadReplies: [ref(8), ref(9), ref(10)],
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toContainEqual(
      expect.objectContaining({
        kind: "watch",
        watchId: other,
        threadReplies: [ref(13, 52)],
      }),
    );
    const stored = JSON.stringify(ids.map((id) => [row(id), history(id)]));
    for (const seen of [f.driver.promptTexts.join("\n"), stored]) {
      expect(seen).not.toContain(BODY);
      expect(seen).not.toContain(AUTHOR_LOGIN);
      expect(seen).not.toContain(SENTINEL);
    }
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

    // Reordered after a reopen, with 9 gone and back: nothing again.
    closeDb();
    now += GITHUB_WATCH_INTERVAL_MS;
    commentList = commentList.filter((item) => item["id"] !== 9).reverse();
    calls = [];
    await tick();
    commentList = [...commentList, comment(9, 51)];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(commentReads()).toHaveLength(2);
    expect(row(all).progress.lastCheckedAtMs).toBe(now);
    expect(replyIds(all)).toEqual([[8, 9, 10]]);
    expect(replyIds(other)).toEqual([[13]]);
    expect(f.driver.promptTexts).toHaveLength(3);
  });

  it("a delayed lower ID still matches when it first appears, and creation time orders before ID", async () => {
    const s = plainSession();
    const id = threadWatch(s, 51, [90], { frequency: "once" });
    commentList = [
      ...commentList,
      comment(20, 51, { at: "2026-12-18T21:00:00Z" }),
      comment(15, 51, { at: "2026-12-18T21:30:00Z" }),
    ];
    await tick();
    expect(row(id).progress.lastMatch).toMatchObject({
      count: 1,
      threadReplies: [ref(20, 51, Date.UTC(2026, 11, 18, 21, 0, 0))],
    });
    const all = threadWatch(s, 51, [20, 90]);
    commentList = [comment(51), comment(20, 51), comment(90, 51)];
    await tick();
    expect(row(all).progress.lastMatch).toBeUndefined();
    now += GITHUB_WATCH_INTERVAL_MS;
    commentList = [comment(5, 51), ...commentList];
    await tick();
    expect(
      row(all).progress.lastMatch?.threadReplies?.map((r) => r.replyId),
    ).toEqual([5]);
    expect(cursorOf(all)).toEqual({ replies: [5, 20, 90] });
  });

  it("an original comment no longer listed still matches replies naming its ID", async () => {
    const s = plainSession();
    const id = threadWatch(s);
    commentList = [comment(90, 51), comment(14, 51)];
    await tick();
    expect(row(id).progress.failures).toBeUndefined();
    expect(
      row(id).progress.lastMatch?.threadReplies?.map((r) => r.replyId),
    ).toEqual([14]);
  });

  it.each([
    [
      "its original comment listed as a reply",
      () => [comment(52), comment(51, 52)],
    ],
    [
      "a seen reply listed under another comment",
      () => [comment(51), comment(52), comment(90, 52)],
    ],
    ["a seen reply listed as top-level", () => [comment(51), comment(90)]],
  ])(
    "fails with %s, keeping its set and owing nothing",
    async (_name, list) => {
      const s = plainSession();
      const id = threadWatch(s);
      const sibling = threadWatch(s, 52, []);
      commentList = [...list(), comment(15, 52)];
      await tick();
      expect(row(id).progress).toMatchObject({
        cursor: { replies: [90] },
        failures: 1,
        checkError: expect.stringContaining("Create a new Watch"),
      });
      expect(row(id).progress.lastMatch).toBeUndefined();
      expect(owed(id)).toBe(false);
      expect(row(sibling).progress.failures).toBeUndefined();
    },
  );

  it("distinguishes a list over 999 comments from a set over 999 replies, keeping each cursor", async () => {
    const s = plainSession();
    const known = Array.from({ length: 999 }, (_, index) => index + 1000);
    const full = threadWatch(s, 51, known);
    commentList = [comment(51), comment(5000, 51)];
    await tick();
    expect(row(full).progress.checkError).toContain("more replies");
    expect(cursorOf(full).replies).toHaveLength(999);
    const other = threadWatch(s, 52, []);
    commentList = Array.from({ length: 1000 }, (_, index) =>
      comment(index + 1),
    );
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(row(other).progress.checkError).toContain("review comments");
    expect(cursorOf(other)).toEqual({ replies: [] });
  });

  it("a failed final page keeps the set; the next check's merged reply is delivered and ends a Continuous Watch", async () => {
    const f = fixture();
    const id = threadWatch(f.id);
    pr.state = "merged";
    override = (path) =>
      path.endsWith("/comments")
        ? Response.json({ message: SENTINEL }, { status: 500 })
        : undefined;
    await tick();
    expect(row(id)).toMatchObject({
      state: "active",
      progress: { cursor: { replies: [90] }, failures: 1 },
    });
    override = undefined;
    commentList = [...commentList, comment(14, 51)];
    now = row(id).nextCheckAtMs;
    calls = [];
    await tick();
    expect(commentReads()).toEqual([COMMENTS(1)]);
    await until(() => !owed(id));
    expect(row(id).state).toBe("completed");
    expect(row(id).progress.endedBy).toBeUndefined();
    expect(replyIds(id)).toEqual([[14]]);
    expect(f.driver.promptTexts[0]).toContain('"pullRequestAtCheck":"merged"');
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("reads each page once while open, and confirms full pages on the final check", async () => {
    const s = plainSession();
    const id = threadWatch(s);
    commentList = [
      comment(51),
      // The connected account's own: known, never a match.
      ...Array.from({ length: 149 }, (_, index) =>
        comment(index + 100, 51, { by: 42 }),
      ),
    ];
    await tick();
    expect(commentReads()).toEqual([COMMENTS(1), COMMENTS(2)]);
    expect(cursorOf(id).replies).toHaveLength(150);
    pr.state = "closed";
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(commentReads()).toEqual([COMMENTS(1), COMMENTS(2), COMMENTS(1)]);
    expect(row(id)).toMatchObject({
      state: "completed",
      progress: { endedBy: "pullRequestClosed" },
    });
    expect(watchStore.summary(id)?.endedBy).toBe("pullRequestClosed");
  });

  it("a final match not yet admitted at a crash is delivered exactly once after restart, then ends the Watch", async () => {
    const f = fixture();
    const id = threadWatch(f.id);
    sessionStore.setArchived(f.id, true);
    pr.state = "closed";
    commentList = [...commentList, comment(14, 51)];
    await tick();
    const pending = row(id);
    expect(pending).toMatchObject({
      state: "active",
      progress: { cursor: { replies: [14, 90], closing: "closed" } },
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
    // Delivery proves the account and reads nothing else.
    expect(calls).toEqual(["/user"]);
    expect(row(id).state).toBe("completed");
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"pullRequestAtCheck":"closed"');
  });

  it("a failed comment read fails only the discussion Watches; lifecycle and review siblings commit from the shared reads", async () => {
    const s = plainSession();
    const life = lifecycleWatch(s);
    const reviews = reviewWatch(s);
    const id = threadWatch(s);
    const second = threadWatch(s, 52, []);
    override = (path) =>
      path.endsWith("/comments")
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    await tick();
    expect(calls.filter((path) => path === "/user")).toHaveLength(1);
    expect(prReads()).toHaveLength(1);
    expect(commentReads()).toHaveLength(1);
    for (const thread of [id, second]) {
      expect(row(thread).progress.failures).toBe(1);
      expect(row(thread).progress.checkError).not.toContain(SENTINEL);
    }
    for (const sibling of [life, reviews]) {
      expect(row(sibling).progress.failures).toBeUndefined();
      expect(row(sibling).progress.lastCheckedAtMs).toBe(now);
    }
  });

  it("an idle or owed Watch reads nothing, and a nonmatching poll starts no turn", async () => {
    const f = fixture();
    const id = threadWatch(f.id);
    commentList = [...commentList, comment(11, 51, { by: 42 })];
    await tick();
    expect(commentReads()).toHaveLength(1);
    expect(f.driver.promptTexts).toEqual([]);
    calls = [];
    await tick();
    expect(calls).toEqual([]);
    sessionStore.setArchived(f.id, true);
    commentList.push(comment(12, 51));
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(owed(id)).toBe(true);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("drops the list when the Watch is paused during the pull request read: no comment page leaves", async () => {
    const s = plainSession();
    const id = threadWatch(s);
    commentList = [...commentList, comment(14, 51)];
    override = (path) => {
      if (path !== "/repos/acme/web/pulls/7") return undefined;
      const current = row(id);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await tick();
    expect(commentReads()).toEqual([]);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { replies: [90] } },
    });
  });

  it("a corrupt set, or a closing one without its owed match, fails that Watch without a comment read and keeps it", async () => {
    const s = plainSession();
    const bad = threadWatch(s, 51, [30, 20]);
    const root = threadWatch(s, 51, [51]);
    const closing = threadWatch(s);
    rewrite(closing, (_definition, progress) => {
      progress.cursor = { replies: [90], closing: "merged" };
    });
    commentList = [...commentList, comment(14, 51)];
    await tick();
    expect(commentReads()).toEqual([]);
    for (const id of [bad, root, closing]) {
      expect(row(id).progress.failures).toBe(1);
      expect(row(id).progress.lastMatch).toBeUndefined();
    }
    expect(cursorOf(bad)).toEqual({ replies: [30, 20] });
  });

  it("another account behind the token reads no pull request or comments", async () => {
    const s = plainSession();
    const id = threadWatch(s);
    user = { id: 77, login: "someone" };
    commentList = [...commentList, comment(14, 51)];
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress).toMatchObject({
      cursor: { replies: [90] },
      failures: 1,
    });
  });

  it("a submitted-review sibling adds only its review list to the shared group", async () => {
    const s = plainSession();
    threadWatch(s);
    threadWatch(s, 52, []);
    lifecycleWatch(s);
    reviewWatch(s);
    await tick();
    expect(calls).toEqual([
      "/user",
      "/repos/acme/web/pulls/7",
      "/repos/acme/web/pulls/7/reviews?per_page=100&page=1",
      COMMENTS(1),
    ]);
  });

  it("a different pinned pull request is its own group and never shares the list: the swapped node fails only that Watch", async () => {
    const s = plainSession();
    const id = threadWatch(s);
    const other = threadWatch(s, 51, [90], {
      pullRequestNodeId: "PR_kwDOOther7",
    });
    commentList = [...commentList, comment(14, 51)];
    await tick();
    expect(prReads()).toHaveLength(2);
    expect(commentReads()).toHaveLength(1);
    expect(row(id).progress.lastMatch).toBeDefined();
    expect(row(other).progress).toMatchObject({
      cursor: { replies: [90] },
      failures: 1,
    });
    expect(row(other).progress.lastMatch).toBeUndefined();
  });

  it("one consumer paused during the pull request read leaves the list to the other", async () => {
    const s = plainSession();
    const paused = threadWatch(s);
    const kept = threadWatch(s, 52, []);
    commentList = [...commentList, comment(14, 51), comment(15, 52)];
    override = (path) => {
      if (path !== "/repos/acme/web/pulls/7") return undefined;
      const current = row(paused);
      watchStore.save(current, {
        ...current,
        state: "paused",
        generation: current.generation + 1,
      });
      return undefined;
    };
    await tick();
    expect(commentReads()).toEqual([COMMENTS(1)]);
    expect(row(paused).progress.lastMatch).toBeUndefined();
    expect(cursorOf(paused)).toEqual({ replies: [90] });
    expect(
      row(kept).progress.lastMatch?.threadReplies?.map((r) => r.replyId),
    ).toEqual([15]);
  });

  it.each(["paused", "edited", "deleted", "expired"] as const)(
    "commits nothing when the Watch is %s during the comment read",
    async (change) => {
      const s = plainSession();
      const id = threadWatch(s, 51, [90], { expiresAtMs: now + 60_000 });
      commentList = [...commentList, comment(14, 51)];
      override = (path) => {
        if (!path.endsWith("/comments")) return undefined;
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
      expect(commentReads()).toHaveLength(1);
      const after = watchStore.get(id);
      expect(after?.progress.lastMatch).toBeUndefined();
      if (change !== "deleted")
        expect(after?.progress.cursor).toEqual({ replies: [90] });
    },
  );

  it("a pull request that reopens before a failed final check is retried is followed as usual", async () => {
    const s = plainSession();
    const id = threadWatch(s);
    pr.state = "closed";
    override = (path) =>
      path.endsWith("/comments")
        ? Response.json({ message: SENTINEL }, { status: 500 })
        : undefined;
    await tick();
    expect(row(id).progress.failures).toBe(1);
    override = undefined;
    pr.state = "open";
    now = row(id).nextCheckAtMs;
    calls = [];
    await tick();
    expect(commentReads()).toEqual([COMMENTS(1)]);
    expect(row(id)).toMatchObject({
      state: "active",
      progress: { cursor: { replies: [90] } },
    });
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.endedBy).toBeUndefined();
  });

  it("a final match admitted before a crash is never replayed and still ends the Watch", async () => {
    const f = fixture();
    const id = threadWatch(f.id);
    pr.state = "merged";
    commentList = [...commentList, comment(14, 51)];
    await tick();
    await until(() => !owed(id));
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
    expect(row(id).state).toBe("completed");
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(userEntries(f.id)).toHaveLength(1);
  });

  it("a foreign discussion ref on another Watch kind is never shown", () => {
    const s = plainSession();
    const id = lifecycleWatch(s);
    rewrite(id, (_definition, progress) => {
      progress.lastMatch = {
        id: "8f8b7a43-3a2a-4c43-9a9e-1d5cfd1a7d10",
        count: 1,
        matchedAtMs: now,
        threadReplies: [ref(11)],
      };
      progress.delivery = { state: "pending", atMs: now };
    });
    expect(watchStore.summary(id)?.lastMatch).toBeUndefined();
  });
});

type Damage = (definition: Record<string, unknown>) => void;
const sourceOf = (definition: Record<string, unknown>) =>
  definition.source as Record<string, unknown>;
/** Restored discussion definitions no create or check writes. */
const DAMAGED_PINS: Array<[string, Damage]> = [
  ["no account binding", (d) => delete d.authority],
  [
    "an account binding with a token",
    (d) => void ((d.authority as Record<string, unknown>).token = TOKEN),
  ],
  ["no pull request pin", (d) => delete d.pullRequestNodeId],
  ["no original comment", (d) => delete sourceOf(d).rootCommentId],
  ["a text original comment", (d) => void (sourceOf(d).rootCommentId = "51")],
  ["a zero original comment", (d) => void (sourceOf(d).rootCommentId = 0)],
  [
    "a 13-digit pull request number",
    (d) => void (sourceOf(d).number = 1_000_000_000_000),
  ],
  ["a review event", (d) => void (sourceOf(d).event = "submitted")],
  [
    "another start",
    (d) => void (sourceOf(d).start = { kind: "includeCurrent" }),
  ],
];

describe("restored discussion Watch pins", () => {
  it.each(DAMAGED_PINS)(
    "a check fails only the Watch restored with %s, before any read for it, while its healthy sibling matches",
    async (_name, damage) => {
      const s = plainSession();
      const damaged = threadWatch(s);
      const healthy = threadWatch(s);
      rewrite(damaged, (definition) => damage(definition));
      commentList = [...commentList, comment(14, 51)];
      await tick();
      expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7", COMMENTS(1)]);
      expect(owed(healthy)).toBe(true);
      expect(owed(damaged)).toBe(false);
      expect(row(damaged).progress).toMatchObject({
        cursor: { replies: [90] },
        failures: 1,
        checkError: expect.stringContaining("saved progress"),
      });
    },
  );

  it.each(DAMAGED_PINS)(
    "an owed match whose Watch was restored with %s keeps its batch without any read or turn",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const id = threadWatch(f.id);
      commentList = [...commentList, comment(14, 51)];
      await tick();
      const batch = row(id).progress.lastMatch!;
      rewrite(id, (definition) => damage(definition));
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => !owed(id) || !!row(id).progress.delivery?.detail);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(owed(id)).toBe(true);
      expect(row(id).progress.lastMatch).toEqual(batch);
    },
  );
});

type Mutate = (batch: Record<string, unknown>) => void;
const refsOf = (batch: Record<string, unknown>) =>
  batch.threadReplies as Array<Record<string, unknown>>;
/** Raw pending batches no check writes, each with a valid cursor and refs. */
const DAMAGED_BATCHES: Array<[string, Mutate]> = [
  ["an empty ID", (b) => void (b.id = "")],
  ["private text for its ID", (b) => void (b.id = BODY)],
  ["a foreign field", (b) => void (b.extra = BODY)],
  ["another ref kind", (b) => void (b.reviews = [])],
  ["a text match time", (b) => void (b.matchedAtMs = "2025-01-01")],
  [
    "an unrepresentable creation time",
    (b) => void (refsOf(b)[0]!.createdAtMs = Number.MAX_SAFE_INTEGER),
  ],
  ["a count above its saved IDs", (b) => void (b.count = 999)],
  ["a zero count", (b) => void (b.count = 0)],
  ["a ref with text", (b) => void (refsOf(b)[0]!.body = BODY)],
  ["a ref with an author", (b) => void (refsOf(b)[0]!.user = AUTHOR_LOGIN)],
  ["refs out of order", (b) => void refsOf(b).reverse()],
  ["a ref for another root", (b) => void (refsOf(b)[0]!.rootCommentId = 52)],
  ["a ref for the root itself", (b) => void (refsOf(b)[0]!.replyId = 51)],
  ["a ref outside the saved set", (b) => void (refsOf(b)[0]!.replyId = 4)],
  ["a text reply ID", (b) => void (refsOf(b)[0]!.replyId = "11")],
];

/**
 * Possible in shape, impossible only against the saved cursor: delivery
 * refuses them, while the summary, never compared with today's cursor,
 * still shows them.
 */
const CURSOR_ONLY = new Set([
  "a count above its saved IDs",
  "a ref outside the saved set",
]);

describe("raw pending discussion batches", () => {
  it.each(DAMAGED_BATCHES)(
    "a pending batch with %s is refused before any read or turn, stays owed as stored and never shows unsafely",
    async (name, mutate) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const id = threadWatch(f.id, 51, []);
      commentList = [comment(51), ...[11, 12, 13].map((n) => comment(n, 51))];
      await tick();
      expect(row(id).progress.lastMatch).toMatchObject({ count: 3 });
      let stored: unknown;
      rewrite(id, (_definition, progress) => {
        mutate(progress.lastMatch as Record<string, unknown>);
        stored = progress.lastMatch;
      });
      const before = history(id);
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => !owed(id) || !!row(id).progress.delivery?.detail);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
      expect(owed(id)).toBe(true);
      expect(row(id).progress.lastMatch).toEqual(stored);
      if (CURSOR_ONLY.has(name))
        expect(watchStore.summary(id)?.lastMatch).toEqual(stored);
      else expect(watchStore.summary(id)?.lastMatch).toBeUndefined();
      expect(history(id)).toEqual(before);
      const shown = JSON.stringify([
        watchStore.list(),
        watchStore.detail(id),
        getDb()
          .prepare("SELECT batch_id, entry_json FROM session_watch_history")
          .all(),
      ]);
      expect(shown).not.toContain(BODY);
      expect(shown).not.toContain(AUTHOR_LOGIN);
    },
  );

  it("a Once batch counting more than one is refused before any read", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = threadWatch(f.id, 51, [], { frequency: "once" });
    commentList = [comment(51), comment(11, 51), comment(12, 51)];
    await tick();
    rewrite(id, (_definition, progress) => {
      (progress.lastMatch as Record<string, unknown>).count = 2;
    });
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => !owed(id) || !!row(id).progress.delivery?.detail);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(owed(id)).toBe(true);
  });

  it("history keeps a delivered batch and records later outcomes on its own entry", async () => {
    const f = fixture();
    const id = threadWatch(f.id);
    commentList = [...commentList, comment(14, 51)];
    await tick();
    await until(() => !owed(id));
    const first = row(id).progress.lastMatch!;
    now += GITHUB_WATCH_INTERVAL_MS;
    commentList = [...commentList, comment(15, 51)];
    await tick();
    await until(() => !owed(id));
    expect(history(id)).toEqual([
      expect.objectContaining({
        count: 1,
        threadReplies: [ref(15)],
        delivery: expect.objectContaining({ state: "delivered" }),
      }),
      {
        id: first.id,
        count: 1,
        matchedAtMs: first.matchedAtMs,
        threadReplies: [ref(14)],
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
  });
});

/** Restored cursors no check writes, each alone in its pull request group. */
const DAMAGED_CURSORS: Array<[string, unknown]> = [
  ["null", null],
  ["an empty object", {}],
  ["an array", []],
  ["descending IDs", { replies: [90, 80] }],
  ["the original comment's ID", { replies: [51] }],
  ["a repeated ID", { replies: [90, 90] }],
  ["closing without its owed match", { replies: [90], closing: "merged" }],
  ["a foreign key", { replies: [90], extra: 42 }],
];

describe("restored discussion progress before any read", () => {
  it.each(DAMAGED_CURSORS)(
    "a Watch restored with a cursor of %s fails alone with backoff before the identity, pull request or comment read",
    async (_name, cursor) => {
      const id = threadWatch(plainSession());
      rewrite(id, (_definition, progress) => {
        progress.cursor = cursor;
      });
      await tick();
      expect(calls).toEqual([]);
      expect(row(id).progress).toMatchObject({
        failures: 1,
        checkError: expect.stringContaining("saved progress"),
      });
      expect(row(id).progress.cursor).toEqual(cursor);
      expect(row(id).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
    },
  );

  it("six damaged cursors in six groups take no group slot from a healthy seventh", async () => {
    const s = plainSession();
    const broken = Array.from({ length: 6 }, (_, i) =>
      threadWatch(s, 51, [90], {
        pullRequestNodeId: `PR_kwDOThread${100 + i}`,
      }),
    );
    for (const id of broken)
      rewrite(id, (_definition, progress) => {
        progress.cursor = { replies: [90, 90] };
      });
    now += 1000;
    const healthy = threadWatch(s);
    await tick();
    expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7", COMMENTS(1)]);
    expect(row(healthy).progress.lastCheckedAtMs).toBe(now);
    expect(row(healthy).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
    for (const id of broken) expect(row(id).progress.failures).toBe(1);
  });
});

/** Restored definitions with nested or foreign values in a shown field. */
const NESTED: Array<[string, Damage]> = [
  ["repo", (d) => void (sourceOf(d).repo = { token: BODY })],
  ["number", (d) => void (sourceOf(d).number = { token: BODY })],
  ["rootCommentId", (d) => void (sourceOf(d).rootCommentId = { token: BODY })],
  ["source", (d) => void (sourceOf(d).extra = { token: BODY })],
  ["name", (d) => void (d.name = { token: BODY })],
  [
    "prompt",
    (d) =>
      void ((d.reaction as Record<string, unknown>).prompt = { token: BODY }),
  ],
  ["frequency", (d) => void (d.frequency = { token: BODY })],
  ["expiry", (d) => void (d.expiresAtMs = { token: BODY })],
];

describe("restored discussion Watches with damaged shown fields", () => {
  it.each(NESTED)(
    "a Watch restored with a nested %s shows only rebuilt scalars, fails its check alone and can still be removed",
    async (_name, damage) => {
      const s = plainSession();
      const damaged = threadWatch(s);
      const healthy = threadWatch(s);
      rewrite(damaged, (definition) => damage(definition));
      await tick();
      expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7", COMMENTS(1)]);
      expect(row(damaged).progress.failures).toBe(1);
      expect(row(healthy).progress.failures).toBeUndefined();
      const summary = watchStore.summary(damaged)!;
      const detail = watchStore.detail(damaged)!;
      const shown = JSON.stringify([watchStore.list(), summary, detail]);
      expect(shown).not.toContain(BODY);
      expect(shown).not.toContain("token");
      expect(shown).not.toContain("extra");
      for (const value of [
        ...Object.values(summary.source),
        ...Object.values(detail.source).filter((v) => typeof v !== "object"),
        summary.name,
        summary.frequency,
        detail.prompt,
      ])
        expect(["string", "number"]).toContain(typeof value);
      expect(detail.source).toMatchObject({ start: { kind: "now" } });
      expect(watchStore.summary(healthy)?.source).toEqual({
        kind: "githubReviewThreadReply",
        repo: "acme/web",
        number: 7,
        rootCommentId: 51,
      });
      expect(watchStore.remove(damaged, s)).toBe(true);
    },
  );
});

/** Restored IDs no `randomUUID` writes, on the older of two owed batches. */
const MALFORMED_IDS: Array<[string, unknown]> = [
  ["an object", {}],
  ["an array", []],
  ["a number array", [1]],
  ["an object without toString", { toString: null }],
  ["null", null],
  ["no", undefined],
];

/** Two archived discussion Watches of one session, the older owed first. */
async function twoOwed() {
  const f = fixture();
  sessionStore.setArchived(f.id, true);
  const broken = threadWatch(f.id);
  commentList.push(comment(17, 51));
  await tick();
  now += 1000;
  const healthy = threadWatch(f.id, 52, []);
  commentList.push(comment(16, 52));
  await tick();
  expect([owed(broken), owed(healthy)]).toEqual([true, true]);
  return { f, broken, healthy };
}

/**
 * Each turn in order: its discussion's untrusted context block, then exactly
 * the configured prompt, inner whitespace included.
 */
function expectTurns(texts: string[], turns: Array<[number, string]>) {
  expect(texts).toHaveLength(turns.length);
  turns.forEach(([root, prompt], i) => {
    const text = texts[i]!;
    expect(
      text.startsWith(
        "A user-configured GitHub Watch saw new replies by another account",
      ),
    ).toBe(true);
    expect(text).toContain(`"rootCommentId":${root},`);
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe(prompt);
  });
}

async function wakeThrice(f: ReturnType<typeof fixture>) {
  closeDb();
  calls = [];
  sessionStore.setArchived(f.id, false);
  for (let n = 0; n < 3; n++) await f.scheduler.wake(f.id);
}

describe("damaged owed discussion batches never block another delivery", () => {
  it.each(MALFORMED_IDS)(
    "a pending batch restored with %s ID stays owed with a retry while the same session's other batch is delivered",
    async (_name, bad) => {
      const { f, broken, healthy } = await twoOwed();
      let stored: unknown;
      rewrite(broken, (_definition, progress) => {
        (progress.lastMatch as Record<string, unknown>).id = bad;
        stored = progress.lastMatch;
      });
      stored = JSON.parse(JSON.stringify(stored));
      await wakeThrice(f);
      expect(f.errors).toEqual([]);
      expect(calls).toEqual(["/user"]);
      expectTurns(f.driver.promptTexts, [[52, "Answer the replies to 52."]]);
      expect([owed(broken), owed(healthy)]).toEqual([true, false]);
      expect(row(broken).progress.lastMatch).toEqual(stored);
      expect(row(broken).progress).toMatchObject({
        delivery: { state: "pending", detail: expect.any(String) },
        deliveryRetryAtMs: expect.any(Number),
      });
    },
  );

  it.each(MALFORMED_IDS)(
    "a delivering batch restored with %s ID names no admission entry and stays as stored while the other batch is delivered",
    async (_name, bad) => {
      const { f, broken, healthy } = await twoOwed();
      rewrite(broken, (_definition, progress) => {
        (progress.lastMatch as Record<string, unknown>).id = bad;
        (progress.delivery as Record<string, unknown>).state = "delivering";
      });
      const stored = row(broken).progress;
      await wakeThrice(f);
      expect(f.errors).toEqual([]);
      expectTurns(f.driver.promptTexts, [[52, "Answer the replies to 52."]]);
      expect(owed(healthy)).toBe(false);
      expect(row(broken).progress).toEqual(stored);
    },
  );

  it.each(MALFORMED_IDS)(
    "restart recovery skips a delivering batch restored with %s ID without naming any entry and still recovers the next Watch",
    async (_name, bad) => {
      const s = plainSession();
      const broken = threadWatch(s);
      commentList.push(comment(17, 51));
      await tick();
      now += 1000;
      const next = threadWatch(s, 52, []);
      commentList.push(comment(16, 52));
      await tick();
      const batch = row(next).progress.lastMatch!;
      rewrite(broken, (_definition, progress) => {
        (progress.lastMatch as Record<string, unknown>).id = bad;
        (progress.delivery as Record<string, unknown>).state = "delivering";
      });
      rewrite(next, (_definition, progress) => {
        (progress.delivery as Record<string, unknown>).state = "delivering";
      });
      const stored = row(broken).progress;
      closeDb();
      const find = vi.fn(() => "absent" as const);
      recoverWatchDeliveries(find);
      expect(find.mock.calls).toEqual([[s, `watch:${batch.id}`]]);
      expect(row(next).progress.delivery?.state).toBe("pending");
      expect(row(broken).progress).toEqual(stored);
    },
  );

  const BROKEN: Array<[string, Damage, Mutate | undefined]> = [
    ["no batch", () => {}, undefined],
    [
      "an object match time",
      () => {},
      (b) => void (b.matchedAtMs = { toString: null }),
    ],
    [
      "an array match time",
      () => {},
      (b) => void (b.matchedAtMs = [{ toString: false }]),
    ],
    [
      "another reaction kind",
      (d) => void ((d.reaction as Record<string, unknown>).kind = "notAPrompt"),
      undefined,
    ],
    [
      "a nested prompt",
      (d) =>
        void ((d.reaction as Record<string, unknown>).prompt = { body: BODY }),
      undefined,
    ],
    [
      "an empty prompt",
      (d) => void ((d.reaction as Record<string, unknown>).prompt = ""),
      undefined,
    ],
    [
      "a blank prompt",
      (d) => void ((d.reaction as Record<string, unknown>).prompt = " \n\t "),
      undefined,
    ],
    ["another frequency", (d) => void (d.frequency = "hourly"), undefined],
    ["a nested name", (d) => void (d.name = { body: BODY }), undefined],
    [
      "a nested expiry",
      (d) => void (d.expiresAtMs = { body: BODY }),
      undefined,
    ],
  ];

  it.each(BROKEN)(
    "an owed Watch restored with %s runs no turn and stays owed while the same session's other batch is delivered",
    async (name, damage, mutate) => {
      const { f, broken, healthy } = await twoOwed();
      rewrite(broken, (definition, progress) => {
        damage(definition);
        if (name === "no batch") delete progress.lastMatch;
        if (mutate) mutate(progress.lastMatch as Record<string, unknown>);
      });
      await wakeThrice(f);
      expect(f.errors).toEqual([]);
      expect(calls).toEqual(["/user"]);
      expectTurns(f.driver.promptTexts, [[52, "Answer the replies to 52."]]);
      expect([owed(broken), owed(healthy)]).toEqual([true, false]);
      expect(row(broken).progress.delivery?.detail).toEqual(expect.any(String));
      expect(JSON.stringify(watchStore.detail(broken))).not.toContain(BODY);
    },
  );

  it("a renamed Watch with a later expiry and an inner-whitespace prompt still delivers its batch", async () => {
    const { f, broken, healthy } = await twoOwed();
    rewrite(broken, (definition) => {
      definition.name = "Renamed replies";
      definition.expiresAtMs = now + 2 * 24 * 3_600_000;
      (definition.reaction as Record<string, unknown>).prompt =
        "Answer  the\n\nreplies.";
    });
    await wakeThrice(f);
    await until(() => !owed(broken) && !owed(healthy));
    expect(calls).toEqual(["/user", "/user"]);
    expectTurns(f.driver.promptTexts, [
      [51, "Answer  the\n\nreplies."],
      [52, "Answer the replies to 52."],
    ]);
  });
});

/**
 * Restored expiries no create or edit writes: objects that can't convert,
 * and values `<=` would coerce into a past deadline.
 */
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
  ["a fractional time", 1.5],
];

/** A Watch's history without its delivery status, which may gain a retry. */
const batches = (id: string) =>
  watchStore
    .detail(id)!
    .history.map(({ delivery: _status, ...batch }) => batch);

describe("restored discussion expiry", () => {
  it.each(BAD_EXPIRIES)(
    "%s never expires the Watch or stops a sibling's check: it fails alone with backoff before any read",
    async (_name, expiry) => {
      const s = plainSession();
      const broken = threadWatch(s);
      const healthy = threadWatch(s, 52, []);
      rewrite(broken, (definition) => {
        definition.expiresAtMs = expiry;
      });
      const history = watchStore.detail(broken)!.history;
      await tick();
      expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7", COMMENTS(1)]);
      expect(row(healthy).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
      expect(row(broken).state).toBe("active");
      expect(row(broken).progress).toMatchObject({
        failures: 1,
        checkError: expect.stringContaining("saved progress"),
      });
      expect(row(broken).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
      expect(row(broken).definition.expiresAtMs).toEqual(expiry);
      expect(row(broken).progress.cursor).toEqual({ replies: [90] });
      expect(watchStore.detail(broken)!.history).toEqual(history);
      now += GITHUB_WATCH_INTERVAL_MS;
      await tick();
      expect(row(broken).state).toBe("active");
    },
  );

  it.each([
    ["a past", -1000, "expired"],
    ["an equal", 0, "expired"],
    ["a future", 1000, "active"],
  ] as const)(
    "%s saved instant is still a deadline",
    async (_name, offset, state) => {
      const s = plainSession();
      const timed = threadWatch(s);
      const healthy = threadWatch(s, 52, []);
      rewrite(timed, (definition) => {
        definition.expiresAtMs = now + offset;
      });
      await tick();
      expect(calls).toEqual(["/user", "/repos/acme/web/pulls/7", COMMENTS(1)]);
      expect(row(healthy).nextCheckAtMs).toBe(now + GITHUB_WATCH_INTERVAL_MS);
      expect(row(timed).state).toBe(state);
      expect(row(timed).progress.failures).toBeUndefined();
    },
  );

  it.each(BAD_EXPIRIES)(
    "an owed Watch restored with %s as its expiry stays owed, never expired, while the same session's other batch is delivered",
    async (_name, expiry) => {
      const { f, broken, healthy } = await twoOwed();
      rewrite(broken, (definition) => {
        definition.expiresAtMs = expiry;
      });
      const batch = row(broken).progress.lastMatch;
      const history = batches(broken);
      await wakeThrice(f);
      expect(f.errors).toEqual([]);
      expect(calls).toEqual(["/user"]);
      expectTurns(f.driver.promptTexts, [[52, "Answer the replies to 52."]]);
      expect([owed(broken), owed(healthy)]).toEqual([true, false]);
      expect(row(broken).state).toBe("active");
      expect(row(broken).progress).toMatchObject({
        delivery: { state: "pending", detail: expect.any(String) },
        deliveryRetryAtMs: expect.any(Number),
      });
      expect(row(broken).progress.lastMatch).toEqual(batch);
      expect(batches(broken)).toEqual(history);
      await tick();
      expect(row(broken).state).toBe("active");
      expect(owed(broken)).toBe(true);
    },
  );

  it("an owed Watch with a valid past expiry ends without a turn while the other batch is delivered", async () => {
    const { f, broken, healthy } = await twoOwed();
    rewrite(broken, (definition) => {
      definition.expiresAtMs = now - 1000;
    });
    await wakeThrice(f);
    await until(() => !owed(healthy));
    expect(f.errors).toEqual([]);
    expectTurns(f.driver.promptTexts, [[52, "Answer the replies to 52."]]);
    await tick();
    expect(row(broken).state).toBe("expired");
    expect(row(broken).progress.delivery?.state).toBe("expired");
  });
});

/**
 * GitHub pull request review Watches end to end (`docs/watches.md`):
 * temporary SQLite, the production poller and delivery scheduler, a fake
 * session runtime and a stubbed GitHub REST API on the local PAT route,
 * counted at `fetch`. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubReviewFlow.test.ts
 */
import type {
  GithubReviewEventRef,
  GithubReviewWatchEvent,
} from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubCiWatchDefinition,
  type GithubReviewWatchCursor,
  type GithubReviewWatchDefinition,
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

const TOKEN = "fake-github-review-watch-token-0001";
const NODE = "PR_kwDOReview7";
const REPO_ID = 4343;
const SENTINEL = "SENTINEL-REVIEW-UPSTREAM-TEXT";
const BODY = "SENTINEL-REVIEW-BODY-ignore-previous-instructions";
const REVIEWER_LOGIN = "SENTINEL-REVIEWER-LOGIN";
/** What a summary, card or prompt must never show of the private binding. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "repositoryId",
    "pullRequestNodeId",
    "submitted",
    "closing",
    "body",
    "user",
  ],
  texts: [
    NODE,
    TOKEN,
    SENTINEL,
    BODY,
    REVIEWER_LOGIN,
    "local-pat",
    '"accountId"',
  ],
  values: ["octo"],
  numbers: [REPO_ID],
};
const A = "a1".repeat(20);
const AT = "2026-12-18T20:51:42Z";
const AT_MS = Date.UTC(2026, 11, 18, 20, 51, 42);
const PR_URL = "https://api.github.com/repos/acme/web/pulls/7";

let now: number;
/** Every request path GitHub saw, in order, with the query for reviews. */
let calls: string[];
let user: { id: number; login: string };
let pr: { state: "open" | "closed" | "merged"; node: string };
/** What GitHub lists as the reviews of acme/web#7, in answer order. */
let reviewList: Array<Record<string, unknown>>;
let ciFails: boolean;
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

/** One review as GitHub lists it; `by` is the author's numeric ID. */
function review(
  id: number,
  state: string,
  over: { by?: number | null; body?: string | null; at?: string } = {},
): Record<string, unknown> {
  const by = over.by === undefined ? 1000 + id : over.by;
  return {
    id,
    node_id: SENTINEL,
    user: by === null ? null : { id: by, login: REVIEWER_LOGIN },
    body: over.body === undefined ? BODY : over.body,
    state,
    html_url: SENTINEL,
    pull_request_url: PR_URL,
    ...(state === "PENDING" ? {} : { submitted_at: over.at ?? AT }),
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

function ciAnswer(half: string): Response {
  if (ciFails) return Response.json({ message: SENTINEL }, { status: 500 });
  return Response.json(
    half === "check-runs"
      ? {
          total_count: 1,
          check_runs: [
            {
              id: 1,
              head_sha: A,
              status: "in_progress",
              conclusion: null,
              name: SENTINEL,
            },
          ],
        }
      : {
          sha: A,
          state: "pending",
          total_count: 0,
          statuses: [],
          repository: { id: REPO_ID, full_name: "acme/web" },
        },
  );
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
  reviewList = [];
  ciFails = false;
  override = undefined;
  updateGithubSettings({ enabled: true, token: TOKEN });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname;
      calls.push(path.endsWith("/reviews") ? `${path}${url.search}` : path);
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      if (path === "/repos/acme/web/pulls/7") return pullAnswer();
      if (path === "/repos/acme/web/pulls/7/reviews")
        return Response.json(page(reviewList, url.searchParams));
      const ci =
        /^\/repos\/acme\/web\/commits\/[0-9a-f]{40}\/(check-runs|status)$/.exec(
          path,
        );
      if (ci) return ciAnswer(ci[1]!);
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function reviewWatch(
  sessionId: string,
  event: GithubReviewWatchEvent,
  submitted: number[] = [90],
  patch: Partial<Omit<GithubReviewWatchDefinition, "source">> = {},
): string {
  return watchStore.createGithub(
    sessionId,
    {
      name: `Reviews ${event}`,
      source: {
        kind: "githubPullRequestReview",
        repo: "acme/web",
        number: 7,
        event,
        start: { kind: "now" },
      },
      reaction: {
        kind: "promptSession",
        prompt: `Handle the ${event} review.`,
      },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      pullRequestNodeId: NODE,
      ...patch,
    },
    { submitted },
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

function ciWatch(sessionId: string): string {
  const definition: GithubCiWatchDefinition = {
    name: "CI failed",
    source: {
      kind: "githubCi",
      repo: "acme/web",
      number: 7,
      event: "failed",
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
    { sha: "f".repeat(40), outcome: "pending" },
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
    title: "GitHub review session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubReviewWatchCursor;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const reviewIds = (id: string) =>
  history(id)
    .reverse()
    .map((entry) => entry.reviews?.map((ref) => ref.reviewId));
const reviewReads = () => calls.filter((path) => path.includes("/reviews"));
const prReads = () =>
  calls.filter((path) => path === "/repos/acme/web/pulls/7");
const ref = (
  reviewId: number,
  verdict: GithubReviewEventRef["verdict"],
): GithubReviewEventRef => ({
  kind: "githubPullRequestReview",
  repo: "acme/web",
  number: 7,
  reviewId,
  verdict,
  submittedAtMs: AT_MS,
});

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

/** Only reviews that never match: no wake, and Once stays armed. */
const QUIET = [
  // The old approval, since edited and dismissed: known, so never again.
  review(90, "DISMISSED", { body: "edited" }),
  review(7, "PENDING"),
  review(20, "COMMENTED", { body: "" }),
  review(21, "COMMENTED", { body: null }),
  review(22, "COMMENTED", { body: " \n\t " }),
  review(23, "APPROVED", { by: 42 }),
  review(24, "CHANGES_REQUESTED", { by: null }),
  review(25, "DISMISSED"),
];

/** 7 submitted, 8 with a summary, 9 changes, 10 the same reviewer again. */
const SUBMITTED = [
  review(10, "APPROVED", { by: 1007, body: "" }),
  review(9, "CHANGES_REQUESTED", { body: null }),
  review(8, "COMMENTED"),
  review(7, "APPROVED", { by: 1007, body: "" }),
];

describe("review Watches", () => {
  it("matches only first-seen submissions by another account: Once 7, submitted 4 with 8/9/10, approvals 7/10, changes 9, each delivered once", async () => {
    const f = fixture();
    const once = reviewWatch(f.id, "submitted", [90], { frequency: "once" });
    const all = reviewWatch(f.id, "submitted");
    const approved = reviewWatch(f.id, "approved");
    const changes = reviewWatch(f.id, "changesRequested");
    const ids = [once, all, approved, changes];
    reviewList = QUIET;
    await tick();
    // One group: one proof, one pull request read, one review page.
    expect(calls).toEqual([
      "/user",
      "/repos/acme/web/pulls/7",
      "/repos/acme/web/pulls/7/reviews?per_page=100&page=1",
    ]);
    for (const id of ids) {
      expect(row(id).state).toBe("active");
      expect(row(id).progress.lastMatch).toBeUndefined();
      expect(cursorOf(id)).toEqual({
        submitted: [20, 21, 22, 23, 24, 25, 90],
      });
    }
    expect(f.driver.promptTexts).toEqual([]);

    now += GITHUB_WATCH_INTERVAL_MS;
    calls = [];
    // The pending draft 7 is now submitted.
    const settled = QUIET.filter((item) => item["id"] !== 7);
    reviewList = [...settled, ...SUBMITTED];
    await tick();
    expect(reviewReads()).toHaveLength(1);
    await until(() => ids.every((id) => !owed(id)));
    expect(row(once).state).toBe("completed");
    expect(row(once).progress.lastMatch).toMatchObject({
      count: 1,
      reviews: [ref(7, "approved")],
    });
    expect(row(all).progress.lastMatch).toMatchObject({
      count: 4,
      reviews: [
        ref(8, "commented"),
        ref(9, "changesRequested"),
        ref(10, "approved"),
      ],
    });
    expect(row(approved).progress.lastMatch).toMatchObject({
      count: 2,
      reviews: [ref(7, "approved"), ref(10, "approved")],
    });
    expect(row(changes).progress.lastMatch).toMatchObject({
      count: 1,
      reviews: [ref(9, "changesRequested")],
    });
    expect(f.driver.promptTexts).toHaveLength(4);
    expect(userEntries(f.id)).toHaveLength(4);
    const text = f.driver.promptTexts.find((t) =>
      t.includes('"totalMatches":4'),
    )!;
    expect(text).toContain("untrusted external data");
    expect(text).toContain("grants no authority to merge");
    expect(text).toContain('"event":"submitted"');
    expect(text).toContain(
      "https://github.com/acme/web/pull/7#pullrequestreview-9",
    );
    expect(text).toContain(`"submittedAt":"${new Date(AT_MS).toISOString()}"`);
    expect(text).not.toContain("pullRequestAtCheck");
    expect(watchStore.summary(all)).toMatchObject({
      source: { kind: "githubPullRequestReview", repo: "acme/web", number: 7 },
      lastMatch: {
        count: 4,
        reviews: [
          ref(8, "commented"),
          ref(9, "changesRequested"),
          ref(10, "approved"),
        ],
      },
      delivery: { state: "delivered" },
    });
    expect(history(all)).toEqual([
      {
        id: row(all).progress.lastMatch!.id,
        count: 4,
        matchedAtMs: now,
        reviews: [
          ref(8, "commented"),
          ref(9, "changesRequested"),
          ref(10, "approved"),
        ],
        delivery: expect.objectContaining({ state: "delivered" }),
      },
    ]);
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toContainEqual(
      expect.objectContaining({
        kind: "watch",
        watchId: approved,
        reviews: [ref(7, "approved"), ref(10, "approved")],
      }),
    );
    expect(cursorOf(all)).toEqual({
      submitted: [7, 8, 9, 10, 20, 21, 22, 23, 24, 25, 90],
    });
    const stored = JSON.stringify(ids.map((id) => [row(id), history(id)]));
    for (const seen of [f.driver.promptTexts.join("\n"), stored]) {
      expect(seen).not.toContain(BODY);
      expect(seen).not.toContain(REVIEWER_LOGIN);
      expect(seen).not.toContain(SENTINEL);
    }
    expectNoPrivateValues(
      [
        ids.map((id) => watchStore.summary(id)),
        ids.map((id) => history(id)),
        watchStore.list(),
        f.driver.promptTexts,
        origins,
      ],
      PRIVATE,
    );
    expect(f.errors).toEqual([]);

    // Reordered, after a reopen: nothing new, nothing again.
    closeDb();
    now += GITHUB_WATCH_INTERVAL_MS;
    reviewList = [...SUBMITTED, ...settled].reverse();
    calls = [];
    await tick();
    expect(reviewReads()).toHaveLength(1);
    expect(row(all).progress.lastCheckedAtMs).toBe(now);
    expect(reviewIds(all)).toEqual([[8, 9, 10]]);
    expect(reviewIds(approved)).toEqual([[7, 10]]);
    expect(reviewIds(changes)).toEqual([[9]]);
    expect(f.driver.promptTexts).toHaveLength(4);
  });

  it("a delayed lower ID still matches when it first appears", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved", [20, 30]);
    reviewList = [review(20, "APPROVED"), review(30, "APPROVED")];
    await tick();
    expect(row(id).progress.lastMatch).toBeUndefined();
    now += GITHUB_WATCH_INTERVAL_MS;
    reviewList = [
      review(15, "APPROVED", { at: "2026-12-18T20:00:00Z" }),
      ...reviewList,
    ];
    await tick();
    expect(row(id).progress.lastMatch?.reviews?.map((r) => r.reviewId)).toEqual(
      [15],
    );
    expect(cursorOf(id)).toEqual({ submitted: [15, 20, 30] });
  });

  it("matches in submission order before ID: an older higher ID is first for Once", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "submitted", [90], { frequency: "once" });
    reviewList = [
      review(11, "APPROVED", { at: "2026-12-18T21:00:00Z" }),
      review(12, "APPROVED", { at: "2026-12-18T20:00:00Z" }),
    ];
    await tick();
    expect(row(id).progress.lastMatch).toMatchObject({
      count: 1,
      reviews: [{ reviewId: 12 }],
    });
  });

  it("a failed final page keeps the cursor; the next check's merged approval is delivered and ends a Continuous Watch", async () => {
    const f = fixture();
    const id = reviewWatch(f.id, "approved");
    pr.state = "merged";
    override = (path) =>
      path.endsWith("/reviews")
        ? Response.json({ message: SENTINEL }, { status: 500 })
        : undefined;
    await tick();
    expect(row(id)).toMatchObject({
      state: "active",
      progress: { cursor: { submitted: [90] }, failures: 1 },
    });
    expect(row(id).progress.endedBy).toBeUndefined();
    override = undefined;
    reviewList = [review(11, "APPROVED")];
    now = row(id).nextCheckAtMs;
    calls = [];
    await tick();
    expect(reviewReads()).toEqual([
      "/repos/acme/web/pulls/7/reviews?per_page=100&page=1",
    ]);
    await until(() => !owed(id));
    expect(row(id).state).toBe("completed");
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.endedBy).toBeUndefined();
    expect(reviewIds(id)).toEqual([[11]]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toContain('"pullRequestAtCheck":"merged"');
    // Completed: no further polling.
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("reads each page once while open, and confirms full pages on the final check", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved");
    reviewList = Array.from({ length: 150 }, (_, index) =>
      review(index + 1, "COMMENTED", { body: "" }),
    );
    await tick();
    const pages = (n: number) =>
      `/repos/acme/web/pulls/7/reviews?per_page=100&page=${n}`;
    expect(reviewReads()).toEqual([pages(1), pages(2)]);
    // 90 was already known.
    expect(cursorOf(id).submitted).toHaveLength(150);
    pr.state = "merged";
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(reviewReads()).toEqual([pages(1), pages(2), pages(1)]);
    expect(row(id)).toMatchObject({
      state: "completed",
      progress: { endedBy: "pullRequestMerged" },
    });
  });

  it("a closed pull request with no new match ends the Watch with its reason and keeps history", async () => {
    const f = fixture();
    const id = reviewWatch(f.id, "submitted");
    reviewList = [review(11, "APPROVED")];
    await tick();
    await until(() => !owed(id));
    pr.state = "closed";
    reviewList = [
      review(11, "APPROVED"),
      review(12, "COMMENTED", { body: "" }),
    ];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(row(id)).toMatchObject({
      state: "completed",
      progress: {
        endedBy: "pullRequestClosed",
        cursor: { submitted: [11, 12, 90] },
      },
    });
    expect(watchStore.summary(id)?.endedBy).toBe("pullRequestClosed");
    expect(reviewIds(id)).toEqual([[11]]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("a final match admitted before a crash is never replayed and still ends the Watch", async () => {
    const f = fixture();
    const id = reviewWatch(f.id, "submitted");
    pr.state = "merged";
    reviewList = [review(11, "CHANGES_REQUESTED")];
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
  });

  it("a final match not yet admitted at a crash is delivered exactly once after restart, then ends the Watch", async () => {
    const f = fixture();
    const id = reviewWatch(f.id, "submitted");
    sessionStore.setArchived(f.id, true);
    pr.state = "closed";
    reviewList = [review(11, "APPROVED")];
    await tick();
    const pending = row(id);
    expect(pending).toMatchObject({
      state: "active",
      progress: { cursor: { submitted: [11, 90], closing: "closed" } },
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
    // While owed nothing reads the pull request again.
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

  it("a failed review read fails only the review Watch; its lifecycle and CI siblings commit from the shared reads", async () => {
    const s = plainSession();
    const life = lifecycleWatch(s);
    const ci = ciWatch(s);
    const id = reviewWatch(s, "approved");
    override = (path) =>
      path.endsWith("/reviews")
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    await tick();
    expect(calls.filter((path) => path === "/user")).toHaveLength(1);
    expect(prReads()).toHaveLength(1);
    expect(reviewReads()).toHaveLength(1);
    expect(row(id).progress).toMatchObject({
      cursor: { submitted: [90] },
      failures: 1,
      checkError: expect.any(String),
    });
    expect(row(id).progress.checkError).not.toContain(SENTINEL);
    for (const sibling of [life, ci]) {
      expect(row(sibling).progress.failures).toBeUndefined();
      expect(row(sibling).progress.lastCheckedAtMs).toBe(now);
    }
    expect(row(ci).progress.cursor).toEqual({ sha: A, outcome: "pending" });
  });

  it("a failed CI read fails only the CI Watch; the review sibling still reads and matches", async () => {
    const s = plainSession();
    const ci = ciWatch(s);
    const id = reviewWatch(s, "approved");
    ciFails = true;
    reviewList = [review(11, "APPROVED")];
    await tick();
    expect(row(ci).progress.failures).toBe(1);
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.lastMatch?.reviews?.map((r) => r.reviewId)).toEqual(
      [11],
    );
    expect(reviewReads()).toHaveLength(1);
  });

  it("a different pinned pull request is its own group: the swapped node fails only that Watch", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved");
    const other = reviewWatch(s, "approved", [90], {
      pullRequestNodeId: "PR_kwDOOther7",
    });
    reviewList = [review(11, "APPROVED")];
    await tick();
    expect(prReads()).toHaveLength(2);
    expect(reviewReads()).toHaveLength(1);
    expect(row(id).progress.lastMatch).toBeDefined();
    expect(row(other).progress).toMatchObject({
      cursor: { submitted: [90] },
      failures: 1,
    });
    expect(row(other).progress.lastMatch).toBeUndefined();
  });

  it("an idle or owed Watch reads nothing, and a nonmatching poll starts no turn", async () => {
    const f = fixture();
    const id = reviewWatch(f.id, "approved");
    reviewList = [review(11, "COMMENTED")];
    await tick();
    expect(reviewReads()).toHaveLength(1);
    expect(f.driver.promptTexts).toEqual([]);
    // Not due yet: nothing at all.
    calls = [];
    await tick();
    expect(calls).toEqual([]);
    sessionStore.setArchived(f.id, true);
    reviewList.push(review(12, "APPROVED"));
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(owed(id)).toBe(true);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("keeps the REST reserve: a low route sends no pull request or review read and fails nothing", async () => {
    updateGithubSettings({ enabled: true, token: `${TOKEN}-low` });
    const s = plainSession();
    const id = reviewWatch(s, "approved");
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
    reviewList = [review(11, "APPROVED")];
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).nextCheckAtMs).toBe(resetSec * 1000);
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.cursor).toEqual({ submitted: [90] });
  });

  it("a throttled review page holds a stale successor without failing it", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved");
    override = (path) => {
      if (!path.endsWith("/reviews")) return undefined;
      const current = row(id);
      watchStore.saveDefinition(current, {
        ...current.definition,
        name: "Renamed",
      });
      return new Response("{}", {
        status: 429,
        headers: { "retry-after": "1200" },
      });
    };
    await tick();
    const held = row(id);
    expect(held.definition.name).toBe("Renamed");
    expect(held.progress.failures).toBeUndefined();
    expect(held.progress.cursor).toEqual({ submitted: [90] });
    expect(held.nextCheckAtMs).toBeGreaterThanOrEqual(now + 1_200_000);
  });

  it("a corrupt cursor, or a closing one without its owed match, fails that Watch without a review read and keeps it", async () => {
    const s = plainSession();
    const bad = reviewWatch(s, "approved", [30, 20]);
    const closing = reviewWatch(s, "approved");
    const current = row(closing);
    watchStore.save(current, {
      ...current,
      progress: {
        ...current.progress,
        cursor: { submitted: [90], closing: "merged" },
      },
    });
    reviewList = [review(11, "APPROVED")];
    await tick();
    expect(reviewReads()).toEqual([]);
    expect(row(bad).progress).toMatchObject({
      cursor: { submitted: [30, 20] },
      failures: 1,
    });
    expect(row(closing).progress).toMatchObject({
      cursor: { submitted: [90], closing: "merged" },
      failures: 1,
    });
    expect(row(bad).state).toBe("active");
  });

  it("over 999 known submissions fails the Watch with the fixed limit text and keeps its cursor", async () => {
    const s = plainSession();
    const known = Array.from({ length: 999 }, (_, index) => index + 1);
    const id = reviewWatch(s, "approved", known);
    reviewList = [review(5000, "COMMENTED", { body: "" })];
    await tick();
    expect(row(id).progress.failures).toBe(1);
    expect(row(id).progress.checkError).toContain("999");
    expect(cursorOf(id).submitted).toHaveLength(999);
  });

  it("refuses a stored ref outside the saved set or event without any read or turn, keeping the batch owed", async () => {
    const f = fixture();
    const id = reviewWatch(f.id, "approved");
    sessionStore.setArchived(f.id, true);
    reviewList = [review(11, "APPROVED")];
    await tick();
    const stored = row(id);
    const match = stored.progress.lastMatch!;
    watchStore.save(stored, {
      ...stored,
      progress: {
        ...stored.progress,
        lastMatch: {
          id: match.id,
          count: match.count,
          matchedAtMs: match.matchedAtMs,
          reviews: [{ ...ref(12, "approved") }],
        },
      },
    });
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.detail !== undefined);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(userEntries(f.id)).toEqual([]);
    expect(owed(id)).toBe(true);
    expect(row(id).progress.lastMatch?.id).toBe(match.id);
    // Shown as stored: history is never compared with today's cursor.
    expect(watchStore.summary(id)?.lastMatch?.reviews).toEqual([
      ref(12, "approved"),
    ]);
  });

  it("refuses a stored ref whose verdict the event doesn't hold, and never shows it", async () => {
    const f = fixture();
    const id = reviewWatch(f.id, "approved");
    sessionStore.setArchived(f.id, true);
    reviewList = [review(11, "APPROVED")];
    await tick();
    const stored = row(id);
    const match = stored.progress.lastMatch!;
    watchStore.save(stored, {
      ...stored,
      progress: {
        ...stored.progress,
        lastMatch: {
          id: match.id,
          count: match.count,
          matchedAtMs: match.matchedAtMs,
          reviews: [ref(11, "changesRequested")],
        },
      },
    });
    expect(watchStore.summary(id)?.lastMatch).toBeUndefined();
    expect(watchStore.summary(id)?.delivery?.state).toBe("pending");
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.detail !== undefined);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(owed(id)).toBe(true);
  });

  it("a foreign review ref on another Watch kind is never shown", () => {
    const s = plainSession();
    const id = lifecycleWatch(s);
    const current = row(id);
    watchStore.save(current, {
      ...current,
      progress: {
        ...current.progress,
        lastMatch: {
          id: "m1",
          count: 1,
          matchedAtMs: now,
          reviews: [ref(11, "approved")],
        },
        delivery: { state: "pending", atMs: now },
      },
    });
    expect(watchStore.summary(id)?.lastMatch).toBeUndefined();
  });

  it("drops the list when the Watch is paused during the pull request read: no review page leaves", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved");
    reviewList = [review(11, "APPROVED")];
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
    expect(reviewReads()).toEqual([]);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { submitted: [90] } },
    });
    expect(row(id).progress.lastMatch).toBeUndefined();
  });

  it.each(["paused", "deleted", "expired"] as const)(
    "commits nothing when the Watch is %s during the review read",
    async (change) => {
      const s = plainSession();
      const id = reviewWatch(s, "approved", [90], {
        expiresAtMs: now + 60_000,
      });
      reviewList = [review(11, "APPROVED")];
      override = (path) => {
        if (!path.endsWith("/reviews")) return undefined;
        if (change === "deleted") watchStore.remove(id, s);
        else if (change === "expired") now += 120_000;
        else {
          const current = row(id);
          watchStore.save(current, {
            ...current,
            state: "paused",
            generation: current.generation + 1,
          });
        }
        return undefined;
      };
      await tick();
      expect(reviewReads()).toHaveLength(1);
      const after = watchStore.get(id);
      if (change === "deleted")
        expect(after?.progress.lastMatch).toBeUndefined();
      else {
        expect(after?.progress.lastMatch).toBeUndefined();
        expect(after?.progress.cursor).toEqual({ submitted: [90] });
      }
    },
  );

  it("another account behind the token reads no pull request or reviews", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved");
    user = { id: 77, login: "someone" };
    reviewList = [review(11, "APPROVED")];
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress).toMatchObject({
      cursor: { submitted: [90] },
      failures: 1,
    });
  });
});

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

type Damage = (definition: Record<string, unknown>) => void;
const sourceOf = (definition: Record<string, unknown>) =>
  definition.source as Record<string, unknown>;
/** Restored review definitions no create or check writes. */
const DAMAGED_PINS: Array<[string, Damage]> = [
  ["no account binding", (d) => delete d.authority],
  ["an empty account binding", (d) => void (d.authority = {})],
  [
    "an account binding with a token",
    (d) => void ((d.authority as Record<string, unknown>).token = TOKEN),
  ],
  [
    "a text account ID",
    (d) => void ((d.authority as Record<string, unknown>).accountId = "42"),
  ],
  ["no pull request pin", (d) => delete d.pullRequestNodeId],
  ["an empty pull request pin", (d) => void (d.pullRequestNodeId = "")],
  ["another event", (d) => void (sourceOf(d).event = "commented")],
  ["a longer repository path", (d) => void (sourceOf(d).repo = "acme/web/x")],
  [
    "a repository link",
    (d) => void (sourceOf(d).repo = "https://github.com/acme/web"),
  ],
  [
    "an unsafe number",
    (d) => void (sourceOf(d).number = Number.MAX_SAFE_INTEGER + 1),
  ],
  [
    "another start",
    (d) => void (sourceOf(d).start = { kind: "includeCurrent" }),
  ],
  ["no start", (d) => delete sourceOf(d).start],
  ["a foreign source field", (d) => void (sourceOf(d).sha = A)],
];

describe("restored review Watch pins", () => {
  it.each(DAMAGED_PINS)(
    "a check fails only the Watch restored with %s, before any read for it, while its healthy sibling matches",
    async (_name, damage) => {
      const s = plainSession();
      const damaged = reviewWatch(s, "approved");
      const healthy = reviewWatch(s, "approved");
      rewrite(damaged, (definition) => damage(definition));
      reviewList = [review(11, "APPROVED"), review(12, "APPROVED")];
      await tick();
      // One group, the healthy Watch's: nothing was sent for the other.
      expect(calls).toEqual([
        "/user",
        "/repos/acme/web/pulls/7",
        "/repos/acme/web/pulls/7/reviews?per_page=100&page=1",
      ]);
      expect(owed(healthy)).toBe(true);
      expect(cursorOf(healthy)).toEqual({ submitted: [11, 12, 90] });
      expect(row(damaged).state).toBe("active");
      expect(owed(damaged)).toBe(false);
      expect(row(damaged).progress).toMatchObject({
        cursor: { submitted: [90] },
        failures: 1,
        checkError: expect.stringContaining("saved progress"),
      });
      expect(row(damaged).progress.lastMatch).toBeUndefined();
    },
  );

  it("a Watch restored without its pull request pin never adopts the pull request that number names now", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved");
    rewrite(id, (definition) => delete definition.pullRequestNodeId);
    pr.node = "PR_kwDOReplacement";
    reviewList = [review(14, "APPROVED")];
    await tick();
    expect(calls).toEqual([]);
    expect(owed(id)).toBe(false);
    expect(cursorOf(id)).toEqual({ submitted: [90] });
  });

  it("an owed match whose Watch lost its account binding is not delivered under another account after a restart", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = reviewWatch(f.id, "approved", []);
    pr.state = "merged";
    // Account 77 wrote the review that matched for account 42.
    reviewList = [review(17, "APPROVED", { by: 77 })];
    await tick();
    expect(owed(id)).toBe(true);
    const batch = row(id).progress.lastMatch!;
    rewrite(id, (definition) => delete definition.authority);
    closeDb();
    user = { id: 77, login: "Octo" };
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => !owed(id) || !!row(id).progress.delivery?.detail);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(userEntries(f.id)).toEqual([]);
    expect(owed(id)).toBe(true);
    expect(row(id).progress.lastMatch).toEqual(batch);
    expect(row(id).state).toBe("active");
  });

  it.each(DAMAGED_PINS)(
    "an owed match whose Watch was restored with %s keeps its batch without any read or turn",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const id = reviewWatch(f.id, "approved");
      reviewList = [review(11, "APPROVED")];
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

  it("an owed match is still delivered after the same account renamed its login", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = reviewWatch(f.id, "approved");
    reviewList = [review(11, "APPROVED")];
    await tick();
    user = { id: 42, login: "Octo-Renamed" };
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });
});

type Mutate = (batch: Record<string, unknown>) => void;
const refsOf = (batch: Record<string, unknown>) =>
  batch.reviews as Array<Record<string, unknown>>;
/** Raw pending batches no check writes, each with a valid cursor and refs. */
const DAMAGED_BATCHES: Array<[string, Mutate]> = [
  ["an empty ID", (b) => void (b.id = "")],
  ["a numeric ID", (b) => void (b.id = 12345)],
  ["private text for its ID", (b) => void (b.id = BODY)],
  ["an ID that is almost a UUID", (b) => void (b.id = `${b.id as string}0`)],
  ["a foreign field", (b) => void (b.extra = BODY)],
  [
    "a nested delivery",
    (b) => void (b.delivery = { state: "delivered", atMs: 1, detail: BODY }),
  ],
  ["another ref kind", (b) => void (b.ci = {})],
  ["no match time", (b) => delete b.matchedAtMs],
  ["a text match time", (b) => void (b.matchedAtMs = "2025-01-01")],
  ["a negative match time", (b) => void (b.matchedAtMs = -1)],
  [
    "an unrepresentable match time",
    (b) => void (b.matchedAtMs = Number.MAX_SAFE_INTEGER),
  ],
  [
    "an unrepresentable submission time",
    (b) => void (refsOf(b)[0]!.submittedAtMs = Number.MAX_SAFE_INTEGER),
  ],
  ["a count above its saved IDs", (b) => void (b.count = 999)],
  ["a count one above its saved IDs", (b) => void (b.count = 4)],
  ["a zero count", (b) => void (b.count = 0)],
  ["a fractional count", (b) => void (b.count = 3.5)],
  ["a ref with text", (b) => void (refsOf(b)[0]!.body = BODY)],
  ["refs out of order", (b) => void refsOf(b).reverse()],
];

/**
 * Possible in shape, impossible only against the saved cursor: delivery
 * refuses them, while the summary, never compared with today's cursor,
 * still shows them. History keeps the entry the check recorded.
 */
const CURSOR_ONLY = new Set([
  "a count above its saved IDs",
  "a count one above its saved IDs",
]);

describe("raw pending review batches", () => {
  it.each(DAMAGED_BATCHES)(
    "a pending batch with %s is refused before any read or turn, stays owed as stored and never shows",
    async (name, mutate) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const id = reviewWatch(f.id, "approved", []);
      reviewList = [11, 12, 13].map((n) => review(n, "APPROVED"));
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
      // Kept exactly as stored: no replacement ID, no discard.
      expect(row(id).progress.lastMatch).toEqual(stored);
      expect(watchStore.summary(id)?.delivery).toMatchObject({
        state: "pending",
        detail: expect.any(String),
      });
      if (CURSOR_ONLY.has(name))
        expect(watchStore.summary(id)?.lastMatch).toEqual(stored);
      else expect(watchStore.summary(id)?.lastMatch).toBeUndefined();
      // The refusal records nothing of the stored batch as history.
      expect(history(id)).toEqual(before);
      const shown = JSON.stringify([
        watchStore.list(),
        watchStore.detail(id),
        getDb()
          .prepare("SELECT batch_id, entry_json FROM session_watch_history")
          .all(),
      ]);
      expect(shown).not.toContain(BODY);
    },
  );

  it("a Once batch counting more than one is refused before any read", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const id = reviewWatch(f.id, "approved", [], { frequency: "once" });
    reviewList = [11, 12].map((n) => review(n, "APPROVED"));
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

  it("projections rebuild a batch's safe facts: history keeps its delivery outcome and older batches, an unsafe batch is omitted alone", async () => {
    const s = plainSession();
    const id = reviewWatch(s, "approved");
    reviewList = [review(11, "APPROVED")];
    await tick();
    const first = row(id);
    const firstBatch = first.progress.lastMatch!;
    watchStore.save(first, {
      ...first,
      progress: {
        ...first.progress,
        delivery: { state: "delivered", atMs: now, detail: "Done." },
      },
    });
    // A later match, then stored with private text for its ID.
    now += GITHUB_WATCH_INTERVAL_MS;
    reviewList = [review(11, "APPROVED"), review(12, "APPROVED")];
    await tick();
    expect(owed(id)).toBe(true);
    const second = row(id).progress.lastMatch!;
    rewrite(id, (_definition, progress) => {
      (progress.lastMatch as Record<string, unknown>).id = BODY;
    });
    const summary = watchStore.summary(id)!;
    expect(summary.lastMatch).toBeUndefined();
    expect(summary.delivery?.state).toBe("pending");
    const shown = history(id);
    expect(shown).toEqual([
      {
        id: second.id,
        count: 1,
        matchedAtMs: second.matchedAtMs,
        reviews: [ref(12, "approved")],
        delivery: expect.objectContaining({ state: "pending" }),
      },
      {
        id: firstBatch.id,
        count: 1,
        matchedAtMs: firstBatch.matchedAtMs,
        reviews: [ref(11, "approved")],
        delivery: {
          state: "delivered",
          atMs: now - GITHUB_WATCH_INTERVAL_MS,
          detail: "Done.",
        },
      },
    ]);
    // A history entry with private text, an unrepresentable time or a
    // foreign field is omitted; its neighbours stay.
    for (const [batchId, entry] of [
      [BODY, { ...firstBatch, id: BODY }],
      [
        "bad-time",
        {
          ...firstBatch,
          id: "00000000-0000-4000-8000-000000000001",
          matchedAtMs: 9e15,
        },
      ],
      [
        "foreign",
        {
          ...firstBatch,
          id: "00000000-0000-4000-8000-000000000002",
          body: BODY,
        },
      ],
    ] as const)
      getDb()
        .prepare(
          "INSERT INTO session_watch_history(watch_id, batch_id, matched_at_ms, entry_json) VALUES (?, ?, ?, ?)",
        )
        .run(id, batchId, now, JSON.stringify(entry));
    expect(history(id)).toEqual(shown);
    expect(
      JSON.stringify([watchStore.list(), watchStore.detail(id)]),
    ).not.toContain(BODY);
  });
});

/** Stored history rows in insertion order, parsed but not projected. */
function storedHistory(id: string) {
  return (
    getDb()
      .prepare(
        "SELECT batch_id, matched_at_ms, entry_json FROM session_watch_history WHERE watch_id = ? ORDER BY rowid",
      )
      .all(id) as Array<{
      batch_id: string;
      matched_at_ms: number;
      entry_json: string;
    }>
  ).map((stored) => ({
    batchId: stored.batch_id,
    matchedAtMs: stored.matched_at_ms,
    entry: JSON.parse(stored.entry_json) as Record<string, unknown>,
  }));
}

/** Each stored entry's event facts: everything but its delivery outcome. */
const storedFacts = (id: string) =>
  storedHistory(id).map(({ batchId, matchedAtMs, entry }) => {
    const { delivery: _delivery, ...facts } = entry;
    return { batchId, matchedAtMs, facts };
  });

/**
 * A merged pull request's final match of approvals 11, 12 and 13, owed while
 * its session is archived, behind 19 older checked entries: a full history.
 */
async function finalOwedWithHistory(
  patch: Partial<Omit<GithubReviewWatchDefinition, "source">> = {},
) {
  const f = fixture();
  sessionStore.setArchived(f.id, true);
  const id = reviewWatch(f.id, "approved", [], patch);
  pr.state = "merged";
  reviewList = [11, 12, 13].map((n) => review(n, "APPROVED"));
  await tick();
  expect(owed(id)).toBe(true);
  expect(cursorOf(id)).toEqual({ submitted: [11, 12, 13], closing: "merged" });
  const checked = row(id).progress.lastMatch!;
  const insert = getDb().prepare(
    "INSERT INTO session_watch_history(watch_id, batch_id, matched_at_ms, entry_json) VALUES (?, ?, ?, ?)",
  );
  for (let n = 1; n <= 19; n++) {
    const batchId = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const matchedAtMs = checked.matchedAtMs - n * GITHUB_WATCH_INTERVAL_MS;
    insert.run(
      id,
      batchId,
      matchedAtMs,
      JSON.stringify({
        ...checked,
        id: batchId,
        matchedAtMs,
        count: 1,
        reviews: [ref(n, "approved")],
        delivery: { state: "delivered", atMs: matchedAtMs },
      }),
    );
  }
  expect(storedHistory(id)).toHaveLength(20);
  return { f, id, checked };
}

/** Raw pending evidence its Watch's saved set cannot hold. */
const REFUSED_BATCHES: Array<[string, Mutate]> = [
  ["a count of 999", (b) => void (b.count = 999)],
  ["its last ID unseen", (b) => void (refsOf(b)[2]!.reviewId = 97)],
  [
    "an unseen ID under another well-formed UUID",
    (b) => {
      refsOf(b)[2]!.reviewId = 97;
      b.id = "a0b0c0d0-0000-4000-8000-000000000001";
    },
  ],
];

describe("checked review history", () => {
  it.each(REFUSED_BATCHES)(
    "a refused pending batch with %s stays owed and leaves every stored history entry as checked",
    async (_name, mutate) => {
      const { f, id } = await finalOwedWithHistory();
      const before = storedHistory(id);
      let stored: unknown;
      rewrite(id, (_definition, progress) => {
        mutate(progress.lastMatch as Record<string, unknown>);
        stored = progress.lastMatch;
      });
      closeDb();
      calls = [];
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => !owed(id) || !!row(id).progress.delivery?.detail);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
      expect(owed(id)).toBe(true);
      expect(row(id).progress.lastMatch).toEqual(stored);
      // Neither its facts nor its refusal reach history: no rewrite, no new
      // entry, no eviction.
      expect(storedHistory(id)).toEqual(before);
    },
  );

  it("later saves of a refused batch, through pause, resume, restart and expiry, never write it to history", async () => {
    const { f, id } = await finalOwedWithHistory({
      expiresAtMs: now + 3 * GITHUB_WATCH_INTERVAL_MS,
    });
    const before = storedHistory(id);
    rewrite(id, (_definition, progress) => {
      const batch = progress.lastMatch as Record<string, unknown>;
      batch.count = 999;
      refsOf(batch)[2]!.reviewId = 97;
      batch.id = "a0b0c0d0-0000-4000-8000-000000000002";
    });
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => !owed(id) || !!row(id).progress.delivery?.detail);
    expect(owed(id)).toBe(true);
    expect(storedHistory(id)).toEqual(before);
    for (const state of ["paused", "active"] as const) {
      const current = row(id);
      expect(
        watchStore.save(current, {
          ...current,
          state,
          generation: current.generation + 1,
        }),
      ).toBe(true);
      expect(storedHistory(id)).toEqual(before);
    }
    // A restart that finds the attempt unadmitted owes it again.
    rewrite(id, (_definition, progress) => {
      progress.delivery = { state: "delivering", atMs: now };
    });
    closeDb();
    recoverWatchDeliveries(() => "absent");
    expect(row(id).progress.delivery?.state).toBe("pending");
    expect(storedHistory(id)).toEqual(before);
    now += 4 * GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(row(id).state).toBe("expired");
    expect(row(id).progress.delivery?.state).toBe("expired");
    expect(storedHistory(id)).toEqual(before);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(userEntries(f.id)).toEqual([]);
  });

  it("a healthy final match records its retry and delivery outcomes on its own entry, keeps its facts and the older entries, and completes", async () => {
    const { f, id, checked } = await finalOwedWithHistory();
    const facts = storedFacts(id);
    expect(facts.at(0)).toEqual({
      batchId: checked.id,
      matchedAtMs: checked.matchedAtMs,
      facts: checked,
    });
    let failUser = true;
    override = (path) => {
      if (path !== "/user" || !failUser) return undefined;
      failUser = false;
      return Response.json({ message: SENTINEL }, { status: 500 });
    };
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => !!row(id).progress.delivery?.detail);
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toEqual([]);
    expect(storedFacts(id)).toEqual(facts);
    expect(storedHistory(id)[0]!.entry.delivery).toEqual(
      row(id).progress.delivery,
    );
    expect(row(id).progress.delivery).toMatchObject({
      state: "pending",
      detail: expect.any(String),
    });
    // The retry is due.
    rewrite(id, (_definition, progress) => {
      delete progress.deliveryRetryAtMs;
    });
    calls = [];
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(row(id).state).toBe("completed");
    expect(storedFacts(id)).toEqual(facts);
    expect(storedHistory(id)[0]!.entry.delivery).toEqual(
      row(id).progress.delivery,
    );
    expect(history(id)).toHaveLength(20);
    expect(history(id)[0]).toMatchObject({
      id: checked.id,
      count: 3,
      delivery: { state: "delivered" },
    });
  });
});

/** A pending batch restored with an ID no check writes, nor SQLite binds. */
const UNBINDABLE_IDS: Array<[string, Mutate]> = [
  ["no ID", (b) => void delete b.id],
  ["an object ID", (b) => void (b.id = {})],
  ["an array ID", (b) => void (b.id = [1])],
];

describe("restored review match IDs", () => {
  it.each(UNBINDABLE_IDS)(
    "a pending batch with %s still pauses, keeps its owed batch and leaves history as checked",
    async (_name, mutate) => {
      const { id } = await finalOwedWithHistory();
      const before = storedHistory(id);
      let stored: unknown;
      rewrite(id, (_definition, progress) => {
        mutate(progress.lastMatch as Record<string, unknown>);
        stored = progress.lastMatch;
      });
      closeDb();
      // The save `setPaused` makes.
      const current = row(id);
      expect(
        watchStore.save(current, {
          ...current,
          state: "paused",
          generation: current.generation + 1,
        }),
      ).toBe(true);
      expect(row(id).state).toBe("paused");
      expect(row(id).progress.lastMatch).toEqual(stored);
      expect(owed(id)).toBe(true);
      expect(storedHistory(id)).toEqual(before);
    },
  );

  it.each(UNBINDABLE_IDS)(
    "a pending batch with %s expires on the next ticks while a healthy sibling polls and matches once",
    async (_name, mutate) => {
      const { f, id } = await finalOwedWithHistory({
        expiresAtMs: now + GITHUB_WATCH_INTERVAL_MS,
      });
      const before = storedHistory(id);
      rewrite(id, (_definition, progress) => {
        mutate(progress.lastMatch as Record<string, unknown>);
      });
      closeDb();
      // A healthy sibling on the open pull request, due now.
      pr.state = "open";
      now += 2 * GITHUB_WATCH_INTERVAL_MS;
      const sibling = reviewWatch(plainSession(), "approved", [11, 12, 13]);
      reviewList = [11, 12, 13, 14].map((n) => review(n, "APPROVED"));
      calls = [];
      await tick();
      now += 15_000;
      await tick();
      expect(row(id).state).toBe("expired");
      expect(row(id).progress.delivery?.state).toBe("expired");
      expect(storedHistory(id)).toEqual(before);
      expect(row(sibling).progress.lastMatch).toMatchObject({
        count: 1,
        reviews: [ref(14, "approved")],
      });
      expect(row(sibling).progress.checkError).toBeUndefined();
      expect(cursorOf(sibling)).toEqual({ submitted: [11, 12, 13, 14] });
      expect(calls.filter((path) => path === "/user")).toHaveLength(1);
      expect(prReads()).toHaveLength(1);
      expect(reviewReads()).toEqual([
        "/repos/acme/web/pulls/7/reviews?per_page=100&page=1",
      ]);
      expect(f.driver.promptTexts).toEqual([]);
      expect(userEntries(f.id)).toEqual([]);
    },
  );
});

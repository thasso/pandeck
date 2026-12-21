/**
 * GitHub issue comment Watches end to end (`docs/watches.md`): temporary
 * SQLite, the production poller and delivery scheduler, a fake session
 * runtime and a stubbed GitHub REST and GraphQL API on the local PAT route,
 * counted at `fetch`. A check proves the account and reads the pinned
 * issue's complete comment list once for every comment Watch of it, an
 * issue close/reopen Watch of the same issue taking its state from the
 * list's first page. No live GitHub, credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubIssueCommentFlow.test.ts
 */
import type { GithubIssueCommentEventRef } from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubIssueCommentWatchCursor,
  type GithubIssueCommentWatchDefinition,
  type GithubIssueWatchDefinition,
} from "../db/watchStore.ts";
import { WATCH_USER } from "../githubGraphqlDocuments.ts";
import { GITHUB_ISSUE_COMMENTS } from "../githubIssueCommentEvidence.ts";
import { GITHUB_ISSUE_STATE } from "../githubIssueEvidence.ts";
import { updateGithubSettings } from "../githubSettings.ts";
import { hub } from "../hub.ts";
import { expectNoPrivateValues } from "../test/privateValues.ts";
import { userEntries } from "../test/scheduledOccurrenceReads.ts";
import {
  fixture,
  until,
  useScheduledLaneHooks,
} from "../test/scheduledPromptLane.ts";
import { changeWatch } from "./watchCommands.ts";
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

const TOKEN = "fake-github-issue-comment-token-0001";
const NODE = "I_kwDOIssueComment31";
const SENTINEL = "SENTINEL-ISSUE-COMMENT-UPSTREAM-TEXT";
const NUMBER = 31_337;
const NAMED = "Ada-Lovelace";
const NAMED_ID = 9_001;
const HOUR = 60 * 60_000;
const AT = Date.parse("2026-11-30T09:30:00Z");
const LIST = "/graphql:issueComments";
const ISSUE = "/graphql:issue";
const USER = "/graphql:user";
/** What a summary, list, history, origin or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "authorAccountId",
    "authorLogin",
    "authors",
    "login",
    "route",
    "issueNodeId",
    "issueCommentIds",
    "cursor",
    "nodeId",
  ],
  texts: [NODE, "I_kwDO", TOKEN, SENTINEL, "local-pat", '"accountId"'],
  values: ["octo", NAMED, NAMED.toLowerCase()],
  numbers: [42, NAMED_ID, 500],
};

/**
 * A detail may show the filter and the username as entered, as the pull
 * request comment Watch's does; nothing else private.
 */
const DETAIL_PRIVATE = {
  ...PRIVATE,
  keys: PRIVATE.keys.filter(
    (key) => key !== "authors" && key !== "authorLogin",
  ),
  values: ["octo"],
};

let now: number;
/** Every request GitHub saw, in order. */
let calls: string[];
let user: { id: number; login: string };
let issue: { node: string; state: "OPEN" | "CLOSED" };
/** The issue's comments as GitHub lists them. */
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

function issueNode(): Record<string, unknown> {
  return {
    __typename: "Issue",
    id: issue.node,
    number: NUMBER,
    state: issue.state,
    title: SENTINEL,
    repository: { nameWithOwner: "acme/web" },
  };
}

function listAnswer(after: unknown): Response {
  const index = after === null ? 0 : Number(String(after).slice(1));
  const from = index * 100;
  const page = comments.slice(from, from + 100);
  const more = from + page.length < comments.length;
  return Response.json({
    data: {
      repository: {
        nameWithOwner: "acme/web",
        issueOrPullRequest: {
          ...issueNode(),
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
  issue = { node: NODE, state: "OPEN" };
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
          body.query === GITHUB_ISSUE_COMMENTS
            ? LIST
            : body.query === GITHUB_ISSUE_STATE
              ? ISSUE
              : body.query === WATCH_USER
                ? USER
                : "/graphql:other";
      }
      calls.push(path);
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      if (path === LIST) return listAnswer(body.variables?.after ?? null);
      if (path === ISSUE)
        return Response.json({
          data: {
            repository: {
              nameWithOwner: "acme/web",
              issueOrPullRequest: issueNode(),
            },
          },
        });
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
  patch: Partial<Omit<GithubIssueCommentWatchDefinition, "source">> = {},
): string {
  const named = filter.authors === "user";
  const definition: GithubIssueCommentWatchDefinition = {
    name: `Issue comments by ${filter.authors}`,
    source: named
      ? {
          kind: "githubIssueComment",
          repo: "acme/web",
          number: NUMBER,
          authors: "user",
          authorLogin: NAMED,
          start: { kind: "now" },
        }
      : {
          kind: "githubIssueComment",
          repo: "acme/web",
          number: NUMBER,
          authors: filter.authors,
          start: { kind: "now" },
        },
    reaction: {
      kind: "promptSession",
      prompt: `Answer for ${filter.authors}.`,
    },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    issueNodeId: NODE,
    ...(named ? { authorAccountId: NAMED_ID } : {}),
    ...patch,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { issueCommentIds: seen },
    now,
    now,
  );
}

function stateWatch(
  sessionId: string,
  baseline: "open" | "closed" = "open",
  node = NODE,
): string {
  const definition: GithubIssueWatchDefinition = {
    name: "Issue closed",
    source: {
      kind: "githubIssueState",
      repo: "acme/web",
      number: NUMBER,
      event: "closed",
      start: { kind: "now" },
    },
    reaction: { kind: "promptSession", prompt: "React to closed." },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    issueNodeId: node,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    { issueState: baseline },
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
    title: "GitHub issue comment session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubIssueCommentWatchCursor;
const stateOf = (id: string) =>
  (row(id).progress.cursor as { issueState: string }).issueState;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const lists = () => calls.filter((path) => path === LIST);
const ref = (
  commentId: number,
  createdAtMs = AT,
): GithubIssueCommentEventRef => ({
  kind: "githubIssueComment",
  repo: "acme/web",
  number: NUMBER,
  commentId,
  createdAtMs,
});
const matchOf = (id: string) =>
  row(id).progress.lastMatch as
    | {
        id: string;
        count: number;
        issueComments: GithubIssueCommentEventRef[];
      }
    | undefined;
const throttle = () =>
  new Response("{}", { status: 429, headers: { "retry-after": "600" } });
const pause = (id: string) => {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
};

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

function rawRewrite(
  id: string,
  column: "definition_json" | "progress_json",
  text: string,
): void {
  getDb()
    .prepare(`UPDATE session_watches SET ${column} = ? WHERE id = ?`)
    .run(text, id);
}

const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);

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

const UNREADABLE_TEXT =
  "This Watch's saved progress can't be read. Create a new Watch.";

describe("issue comment Watches", () => {
  it("five new comments by five distinct actors count 5 for everyone, 1 for bots and 1 for the named user, with one list for all three and a state sibling, and no issue or username read", async () => {
    const f = fixture();
    const all = commentWatch(f.id);
    const bots = commentWatch(f.id, { authors: "bots" });
    const named = commentWatch(f.id, { authors: "user" });
    const state = stateWatch(f.id);
    const ids = [all, bots, named];
    comments = [
      { id: 101, author: OWN },
      { id: 102, author: null },
      { id: 103, author: BOT },
      { id: 104, author: NAMED_AUTHOR },
      { id: 105, author: OTHER },
    ];
    await tick();
    expect(calls.slice(0, 2)).toEqual(["/user", LIST]);
    expect(calls).not.toContain(ISSUE);
    expect(calls).not.toContain(USER);
    await until(() => ids.every((id) => !owed(id)));
    // Each delivery proves only the account again: no list, issue or name.
    expect(calls.slice(2)).toEqual(["/user", "/user", "/user"]);
    // The state sibling took its check from the list's first page.
    expect(row(state).progress.lastCheckedAtMs).toBe(now);
    expect(stateOf(state)).toBe("open");
    expect(matchOf(all)).toMatchObject({
      count: 5,
      issueComments: [ref(103), ref(104), ref(105)],
    });
    expect(matchOf(bots)).toMatchObject({
      count: 1,
      issueComments: [ref(103)],
    });
    expect(matchOf(named)).toMatchObject({
      count: 1,
      issueComments: [ref(104)],
    });
    for (const id of ids)
      expect(cursorOf(id)).toEqual({
        issueCommentIds: [101, 102, 103, 104, 105],
      });

    const texts = f.driver.promptTexts;
    expect(texts).toHaveLength(3);
    const text = promptFor(texts, "Answer for all.")[0]!;
    expect(
      text.startsWith(
        "A user-configured GitHub Watch saw new comments on an issue, counted by the author filter the user chose.",
      ),
    ).toBe(true);
    expect(text).toContain("untrusted external data");
    expect(text).toContain('"totalMatches":5');
    expect(text).toContain(
      `https://github.com/acme/web/issues/${NUMBER}#issuecomment-105`,
    );
    expect(text).not.toContain("/pull/");
    expect(text).not.toContain("#issuecomment-101");
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe("Answer for all.");
    expect(promptFor(texts, "Answer for user.")[0]).toContain(
      "#issuecomment-104",
    );

    expect(watchStore.summary(named)).toMatchObject({
      source: { kind: "githubIssueComment", repo: "acme/web", number: NUMBER },
      lastMatch: { count: 1, issueComments: [ref(104)] },
      delivery: { state: "delivered" },
    });
    expect(history(all)[0]).toEqual({
      id: matchOf(all)!.id,
      count: 5,
      matchedAtMs: now,
      issueComments: [ref(103), ref(104), ref(105)],
      delivery: expect.objectContaining({ state: "delivered" }),
    });
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toContainEqual(
      expect.objectContaining({
        kind: "watch",
        watchId: bots,
        issueComments: [ref(103)],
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

    // Nothing new: no match and no turn; the same one list for all four.
    await next(ids);
    expect(calls).toEqual(["/user", LIST]);
    expect(texts).toHaveLength(3);
  });

  it("a closed issue stays watched: closing and reopening with the same comments never match or end it, and a comment while closed does", async () => {
    const f = fixture();
    issue.state = "CLOSED";
    const id = commentWatch(f.id, { authors: "all" }, [1]);
    const state = stateWatch(f.id, "closed");
    comments = [{ id: 1, author: OTHER }];
    await tick();
    expect(row(id).progress.lastMatch).toBeUndefined();
    issue.state = "OPEN";
    await next([id]);
    issue.state = "CLOSED";
    await next([id, state]);
    expect(row(id)).toMatchObject({ state: "active" });
    expect(row(id).progress.lastMatch).toBeUndefined();
    // Only the close/reopen Watch saw the change.
    expect(row(state).progress.lastMatch).toBeDefined();
    comments.push({ id: 2, author: OTHER });
    await next([id, state]);
    expect(matchOf(id)).toMatchObject({ count: 1, issueComments: [ref(2)] });
    expect(row(id).state).toBe("active");
    expect(promptFor(f.driver.promptTexts, "Answer for all.")).toHaveLength(1);
  });

  it("the named Watch counts the account pinned at creation, never whoever holds the name today, and never looks the name up", async () => {
    const f = fixture();
    const named = commentWatch(f.id, { authors: "user" });
    comments = [
      { id: 201, author: { __typename: "User", databaseId: 9_002 } },
      { id: 202, author: NAMED_AUTHOR },
    ];
    await tick();
    await until(() => !owed(named));
    expect(calls).not.toContain(USER);
    expect(matchOf(named)).toMatchObject({
      count: 1,
      issueComments: [ref(202)],
    });
  });

  it("an edited or reappearing comment keeps its ID and never matches again; a later, lower ID is still new", async () => {
    const f = fixture();
    const id = commentWatch(f.id, { authors: "all" }, [300]);
    comments = [{ id: 300, author: OTHER }];
    await tick();
    expect(row(id).progress.lastMatch).toBeUndefined();
    // Removed, then back (or edited): still seen.
    comments = [];
    await next([id]);
    comments = [{ id: 300, author: OTHER, at: AT + 60_000 }];
    await next([id]);
    expect(row(id).progress.lastMatch).toBeUndefined();
    comments.push({ id: 299, author: OTHER, at: AT + 120_000 });
    await next([id]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      issueComments: [ref(299, AT + 120_000)],
    });
    expect(cursorOf(id).issueCommentIds).toEqual([299, 300]);
  });

  it("orders matches by creation time, then ID: Once takes the earliest with count 1 and completes; Continuous keeps the newest three with the full count", async () => {
    const f = fixture();
    const once = commentWatch(f.id, { authors: "all" }, [], {
      frequency: "once",
    });
    const continuous = commentWatch(f.id);
    comments = [
      { id: 405, author: OTHER, at: AT + 3 },
      { id: 401, author: OTHER, at: AT + 3 },
      { id: 409, author: OTHER, at: AT + 1 },
      { id: 402, author: OTHER, at: AT + 2 },
    ];
    await tick();
    await until(() => !owed(once) && !owed(continuous));
    expect(matchOf(once)).toMatchObject({
      count: 1,
      issueComments: [ref(409, AT + 1)],
    });
    expect(row(once).state).toBe("completed");
    expect(matchOf(continuous)).toMatchObject({
      count: 4,
      issueComments: [ref(402, AT + 2), ref(401, AT + 3), ref(405, AT + 3)],
    });
    await next([continuous]);
    expect(calls).toEqual(["/user", LIST]);
  });

  it("everyone's comments include the Watch's own account, so a Continuous Watch matches its own reply again", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    comments = [{ id: 601, author: OTHER }];
    await tick();
    await until(() => !owed(id));
    comments.push({ id: 602, author: OWN });
    await next([id]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      issueComments: [ref(602)],
    });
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
    expect(lists()).toHaveLength(10);
    expect(row(id)).toMatchObject({
      state: "active",
      progress: {
        failures: 1,
        checkError: expect.stringContaining("more comments than"),
      },
    });
    expect(cursorOf(id).issueCommentIds).toEqual(seen);
    expect(row(id).progress.lastMatch).toBeUndefined();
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

  it("a match not yet admitted at a crash is delivered exactly once after restart, proving only the account", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    sessionStore.setArchived(f.id, true);
    comments = [{ id: 901, author: OTHER }];
    await tick();
    const pending = row(id);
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
    expect(row(id).state).toBe("active");
    expect(f.driver.promptTexts).toHaveLength(1);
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

  it("another account behind the token reads no list", async () => {
    const s = plainSession();
    const id = commentWatch(s);
    user = { id: 43, login: "Other" };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.failures).toBe(1);
  });

  it("a replaced issue fails the comment Watch, keeps its cursor and matches nothing", async () => {
    const s = plainSession();
    const id = commentWatch(s);
    issue.node = "I_kwDOReplaced";
    comments = [{ id: 1, author: OTHER }];
    await tick();
    expect(row(id).progress).toMatchObject({
      failures: 1,
      cursor: { issueCommentIds: [] },
    });
    expect(row(id).progress.lastMatch).toBeUndefined();
  });
});

describe("demand shared between issue state and comment Watches", () => {
  it("each kind alone costs one account proof and one read; both share one list; another pin is read apart", async () => {
    const a = plainSession();
    const b = plainSession();
    const state = stateWatch(a);
    await tick();
    expect(calls).toEqual(["/user", ISSUE]);
    calls = [];
    const comment = commentWatch(b, { authors: "bots" });
    pause(state);
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual(["/user", LIST]);
    const resumed = row(state);
    watchStore.save(resumed, {
      ...resumed,
      state: "active",
      nextCheckAtMs: now + GITHUB_WATCH_INTERVAL_MS,
      generation: resumed.generation + 1,
    });
    await next([]);
    expect(calls).toEqual(["/user", LIST]);
    for (const id of [state, comment])
      expect(row(id).progress.lastCheckedAtMs).toBe(now);
    // Another pin on the same number is its own group.
    const other = stateWatch(a, "open", "I_kwDOAnotherPin");
    now += GITHUB_WATCH_INTERVAL_MS;
    calls = [];
    await tick();
    expect(calls.filter((path) => path === LIST)).toHaveLength(1);
    expect(calls.filter((path) => path === ISSUE)).toHaveLength(1);
    expect(row(other).progress.failures).toBe(1);
  });

  it("a list failing before it proves the issue fails only the comment Watch; the state Watch gets its own single read", async () => {
    const s = plainSession();
    const comment = commentWatch(s);
    const state = stateWatch(s);
    issue.state = "CLOSED";
    override = (path) =>
      path === LIST
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    comments = [{ id: 701, author: OTHER }];
    await tick();
    expect(calls).toEqual(["/user", LIST, ISSUE]);
    expect(row(comment).progress).toMatchObject({
      cursor: { issueCommentIds: [] },
      failures: 1,
    });
    expect(row(comment).progress.checkError).not.toContain(SENTINEL);
    expect(row(state).progress.failures).toBeUndefined();
    expect(stateOf(state)).toBe("closed");
    override = undefined;
    now = row(comment).nextCheckAtMs;
    calls = [];
    await tick();
    expect(row(comment).progress.failures).toBeUndefined();
    expect(matchOf(comment)).toMatchObject({ issueComments: [ref(701)] });
  });

  it("a later page failing keeps the state the first page proved, with no second state read", async () => {
    const s = plainSession();
    const comment = commentWatch(s);
    const state = stateWatch(s);
    issue.state = "CLOSED";
    comments = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1,
      author: OTHER,
    }));
    let pages = 0;
    override = (path) =>
      path === LIST && ++pages === 2
        ? Response.json({ message: SENTINEL }, { status: 502 })
        : undefined;
    await tick();
    expect(calls).toEqual(["/user", LIST, LIST]);
    expect(stateOf(state)).toBe("closed");
    expect(row(state).progress.lastMatch).toBeDefined();
    expect(row(comment).progress).toMatchObject({
      failures: 1,
      cursor: { issueCommentIds: [] },
    });
  });

  it("a throttled list holds the state read unsent without failing it", async () => {
    const s = plainSession();
    const comment = commentWatch(s);
    const state = stateWatch(s);
    const stored = row(state);
    override = (path) => (path === LIST ? throttle() : undefined);
    await tick();
    expect(calls).toEqual(["/user", LIST]);
    expect(row(state).progress).toEqual(stored.progress);
    expect(row(comment).progress.lastMatch).toBeUndefined();
  });

  it("a comment Watch paused during the account proof leaves the state Watch its own read, and no list leaves", async () => {
    const s = plainSession();
    const comment = commentWatch(s);
    const state = stateWatch(s);
    comments = [{ id: 1101, author: OTHER }];
    override = (path) => {
      if (path === "/user") pause(comment);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user", ISSUE]);
    expect(row(state).progress.lastCheckedAtMs).toBe(now);
    expect(row(comment)).toMatchObject({
      state: "paused",
      progress: { cursor: { issueCommentIds: [] } },
    });
  });

  it("stops after the page in flight when the comment Watch is paused during a multi-page list, committing nothing for it while the state sibling keeps its proven state", async () => {
    const s = plainSession();
    const comment = commentWatch(s);
    const state = stateWatch(s);
    issue.state = "CLOSED";
    comments = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1,
      author: OTHER,
    }));
    override = (path) => {
      if (path === LIST) pause(comment);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user", LIST]);
    expect(stateOf(state)).toBe("closed");
    expect(row(comment).progress).toMatchObject({
      cursor: { issueCommentIds: [] },
    });
    expect(row(comment).progress.failures).toBeUndefined();
    expect(row(comment).progress.lastMatch).toBeUndefined();
  });

  it("a comment Watch whose target is removed during the list writes nothing and sends no further page", async () => {
    const s = plainSession();
    const comment = commentWatch(s);
    const stored = row(comment);
    comments = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1,
      author: OTHER,
    }));
    override = (path) => {
      if (path === LIST) sessionStore.remove(s);
      return undefined;
    };
    await tick();
    expect(lists()).toHaveLength(1);
    const after = watchStore.get(comment);
    if (after) expect(after.progress).toEqual(stored.progress);
  });
});

/** Damage that keeps an issue comment Watch's kind readable. */
const DAMAGED: Array<
  [
    string,
    (
      definition: Record<string, unknown>,
      progress: Record<string, unknown>,
    ) => void,
  ]
> = [
  ["no issue pin", (d) => void delete d.issueNodeId],
  ["a malformed pin", (d) => void (d.issueNodeId = "not a node")],
  [
    "a bots filter with an author pin",
    (d) => void (d.authorAccountId = NAMED_ID),
  ],
  [
    "a named filter without its author pin",
    (d) => {
      (d.source as Record<string, unknown>).authors = "user";
      (d.source as Record<string, unknown>).authorLogin = NAMED;
    },
  ],
  [
    "an event field",
    (d) => void ((d.source as Record<string, unknown>).event = "closed"),
  ],
  [
    "an unsorted cursor",
    (_d, p) => void (p.cursor = { issueCommentIds: [3, 1] }),
  ],
  [
    "a cursor naming the state marker too",
    (_d, p) => void (p.cursor = { issueCommentIds: [], issueState: "open" }),
  ],
  [
    "a pull request comment cursor",
    (_d, p) => void (p.cursor = { comments: [] }),
  ],
];

describe("damaged saved records stay alone and as stored", () => {
  it.each(DAMAGED)(
    "%s defers only that Watch before any read, keeping it as stored; a healthy sibling is read",
    async (_name, damage) => {
      const s = plainSession();
      const bad = commentWatch(s, { authors: "bots" });
      const healthy = commentWatch(s);
      rewrite(bad, damage);
      const stored = rawOf(bad);
      comments = [{ id: 5, author: OTHER }];
      await tick();
      expect(lists()).toHaveLength(1);
      expect(rawOf(bad)).toEqual(stored);
      expect(row(bad).nextCheckAtMs).toBeGreaterThanOrEqual(now + HOUR);
      expect(watchStore.summary(bad)?.checkError).toBe(UNREADABLE_TEXT);
      expect(matchOf(healthy)).toMatchObject({ issueComments: [ref(5)] });
      expectNoPrivateValues(
        [watchStore.summary(bad), watchStore.list()],
        PRIVATE,
      );
      expectNoPrivateValues([watchStore.detail(bad)], DETAIL_PRIVATE);
    },
  );

  it.each<[string, (id: string) => void]>([
    ["a null source", (id) => rewrite(id, (d) => void (d.source = null))],
    [
      "the source kind of a pull request comment Watch",
      (id) =>
        rewrite(
          id,
          (d) =>
            void ((d.source as { kind: string }).kind =
              "githubPullRequestComment"),
        ),
    ],
    [
      "definition JSON that doesn't parse",
      (id) => rawRewrite(id, "definition_json", "{"),
    ],
  ])(
    "%s: it stays an unreadable issue comment Watch, deferred as stored while its peer is read",
    async (_name, damage) => {
      const bad = commentWatch(plainSession());
      const healthy = commentWatch(plainSession());
      damage(bad);
      const stored = rawOf(bad);
      comments = [{ id: 7, author: OTHER }];
      await tick();
      expect(lists()).toHaveLength(1);
      expect(matchOf(healthy)).toMatchObject({ issueComments: [ref(7)] });
      expect(rawOf(bad)).toEqual(stored);
      expect(row(bad).nextCheckAtMs).toBeGreaterThanOrEqual(now + HOUR);
      const summary = watchStore.summary(bad)!;
      expect(summary.checkError).toBe(UNREADABLE_TEXT);
      expect(summary.source.kind).toBe("githubIssueComment");
      expectNoPrivateValues([summary, watchStore.list()], PRIVATE);
      expectNoPrivateValues([watchStore.detail(bad)], DETAIL_PRIVATE);
    },
  );

  it("progress JSON that doesn't parse keeps the genuine locator and is never read", async () => {
    const bad = commentWatch(plainSession());
    rawRewrite(bad, "progress_json", "{");
    const stored = rawOf(bad);
    await tick();
    expect(lists()).toEqual([]);
    expect(rawOf(bad)).toEqual(stored);
    expect(watchStore.summary(bad)).toMatchObject({
      checkError: UNREADABLE_TEXT,
      source: { kind: "githubIssueComment", repo: "acme/web", number: NUMBER },
    });
  });

  it.each([
    [
      "a ref of another issue",
      (m: Record<string, unknown>) =>
        void ((m.issueComments as Array<Record<string, unknown>>)[0]!.number =
          NUMBER + 1),
    ],
    [
      "a pull request comment ref",
      (m: Record<string, unknown>) =>
        void ((m.issueComments as Array<Record<string, unknown>>)[0]!.kind =
          "githubPullRequestComment"),
    ],
    [
      "mixed refs",
      (m: Record<string, unknown>) => void (m.prComments = m.issueComments),
    ],
    [
      "a ref the cursor never saw",
      (m: Record<string, unknown>) =>
        void ((
          m.issueComments as Array<Record<string, unknown>>
        )[0]!.commentId = 77),
    ],
    [
      "a foreign field",
      (m: Record<string, unknown>) => void (m.body = SENTINEL),
    ],
  ])(
    "an owed match with %s is never delivered or settled, while the other Watch's is",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const broken = commentWatch(f.id);
      const healthy = commentWatch(f.id, { authors: "all" }, [], {
        frequency: "once",
      });
      comments = [{ id: 11, author: OTHER }];
      await tick();
      expect(owed(broken) && owed(healthy)).toBe(true);
      rewrite(broken, (_d, p) =>
        damage(p.lastMatch as Record<string, unknown>),
      );
      const stored = rawOf(broken);
      calls = [];
      closeDb();
      recoverWatchDeliveries();
      sessionStore.setArchived(f.id, false);
      await f.scheduler.wake(f.id);
      await until(() => !owed(healthy));
      expect(f.driver.promptTexts).toHaveLength(1);
      expect(f.driver.promptTexts[0]).not.toContain(SENTINEL);
      expect(rawOf(broken)).toEqual(stored);
      // A batch of the right shape still shows, as a pull request comment
      // Watch's does; only its delivery checks it against the cursor.
      if (_name !== "a ref the cursor never saw")
        expect(watchStore.summary(broken)?.lastMatch).toBeUndefined();
      // Its fixed reason shows instead, never the stored text.
      expect(watchStore.summary(broken)?.checkError).toMatch(/^GitHub /);
      expectNoPrivateValues(
        [watchStore.summary(broken), history(broken)],
        PRIVATE,
      );
      now += GITHUB_WATCH_INTERVAL_MS;
      calls = [];
      await tick();
      expect(lists()).toEqual([]);
    },
  );

  it("a damaged history entry is dropped from the detail while the valid ones and the next match stay", async () => {
    const f = fixture();
    const id = commentWatch(f.id);
    comments = [{ id: 21, author: OTHER }];
    await tick();
    await until(() => !owed(id));
    comments.push({ id: 22, author: OTHER });
    await next([id]);
    expect(history(id)).toHaveLength(2);
    const [newest] = history(id);
    getDb()
      .prepare(
        "UPDATE session_watch_history SET entry_json = ? WHERE watch_id = ? AND batch_id = ?",
      )
      .run(
        JSON.stringify({ count: 1, issueComments: [], prComments: [] }),
        id,
        newest!.id,
      );
    expect(history(id)).toHaveLength(1);
    comments.push({ id: 23, author: OTHER });
    await next([id]);
    expect(history(id).map((entry) => entry.issueComments)).toEqual([
      [ref(23)],
      [ref(21)],
    ]);
  });
});

describe("a damaged issue comment Watch under the user's own controls and state-only writes", () => {
  beforeEach(() => {
    // The user's session list as the hub shows it: every stored session.
    Object.assign(hub, {
      listSessions: ({ onlyIds }: { onlyIds?: Set<string> }) =>
        [...(onlyIds ?? [])].flatMap((id) => {
          const session = sessionStore.get(id);
          return session
            ? [{ id: session.id, agentType: session.agentType }]
            : [];
        }),
    });
  });
  afterEach(() => {
    delete (hub as { listSessions?: unknown }).listSessions;
  });

  const yes = () => true;
  const MANUAL_DAMAGE = [
    [
      "its private author pin missing",
      (id: string) => rewrite(id, (d) => void delete d.authorAccountId),
    ],
    [
      "a seen ID twice",
      (id: string) =>
        rewrite(
          id,
          (_d, p) =>
            void ((p.cursor as Record<string, unknown>).issueCommentIds = [
              11, 11,
            ]),
        ),
    ],
    ["an empty name", (id: string) => rewrite(id, (d) => void (d.name = ""))],
    [
      "an expiry that isn't a time",
      (id: string) => rewrite(id, (d) => void (d.expiresAtMs = "soon")),
    ],
    [
      "a failure count no check writes",
      (id: string) => rewrite(id, (_d, p) => void (p.failures = 99)),
    ],
    [
      "an issue state marker beside its own",
      (id: string) =>
        rewrite(
          id,
          (_d, p) =>
            void ((p.cursor as Record<string, unknown>).issueState = "open"),
        ),
    ],
    [
      "a seen ID past JSON's number range",
      (id: string) =>
        rawRewrite(
          id,
          "progress_json",
          '{"cursor":{"issueCommentIds":[1e400]}}',
        ),
    ],
    [
      "a definition that isn't JSON (a stand-in)",
      (id: string) => rawRewrite(id, "definition_json", "{"),
    ],
  ] as const;

  it.each(MANUAL_DAMAGE)(
    "with %s is neither renamed, given a new expiry nor resumed, and nothing is written; removal still works",
    async (_name, damage) => {
      const s = plainSession();
      const id = commentWatch(s, { authors: "user" }, [11]);
      // Control on the same visible session: the user's pause goes through.
      expect(
        await changeWatch({ kind: "setPaused", id, paused: true }, yes),
      ).toBeUndefined();
      damage(id);
      const stored = rawOf(id);
      const { version } = row(id);
      await expect(
        changeWatch(
          { kind: "update", id, version, edit: { name: "Fixed" } },
          yes,
        ),
      ).rejects.toThrow(UNREADABLE_TEXT);
      await expect(
        changeWatch(
          {
            kind: "update",
            id,
            version,
            edit: { expiresAtMs: now + 5 * HOUR },
          },
          yes,
        ),
      ).rejects.toThrow(UNREADABLE_TEXT);
      await expect(
        changeWatch({ kind: "setPaused", id, paused: false }, yes),
      ).rejects.toThrow(UNREADABLE_TEXT);
      expect(rawOf(id)).toEqual(stored);
      expect(row(id).state).toBe("paused");
      await changeWatch({ kind: "delete", id }, yes);
      expect(watchStore.get(id)).toBeUndefined();
    },
  );

  it("control: a healthy one on the same session is renamed, given a new expiry, paused and resumed", async () => {
    const s = plainSession();
    const id = commentWatch(s, { authors: "user" }, [11]);
    const before = row(id).version;
    expect(
      await changeWatch(
        {
          kind: "update",
          id,
          version: row(id).version,
          edit: { name: "Renamed" },
        },
        yes,
      ),
    ).toEqual({ version: before + 1 });
    expect(
      await changeWatch(
        {
          kind: "update",
          id,
          version: before + 1,
          edit: { expiresAtMs: now + 5 * HOUR },
        },
        yes,
      ),
    ).toEqual({ version: before + 2 });
    await changeWatch({ kind: "setPaused", id, paused: true }, yes);
    await changeWatch({ kind: "setPaused", id, paused: false }, yes);
    expect(row(id)).toMatchObject({
      state: "active",
      definition: { name: "Renamed", expiresAtMs: now + 5 * HOUR },
    });
  });

  it("owing a match, renaming away its damaged name is refused, so it is never delivered, while a healthy renamed one is delivered once", async () => {
    const f = fixture();
    sessionStore.setArchived(f.id, true);
    const broken = commentWatch(f.id);
    const healthy = commentWatch(f.id, { authors: "all" }, [], {
      frequency: "once",
      reaction: { kind: "promptSession", prompt: "Healthy answer." },
    });
    comments = [{ id: 11, author: OTHER }];
    await tick();
    expect(owed(broken) && owed(healthy)).toBe(true);
    rewrite(broken, (d) => void (d.name = ""));
    const stored = rawOf(broken);
    const healthyVersion = row(healthy).version;
    await expect(
      changeWatch(
        {
          kind: "update",
          id: broken,
          version: row(broken).version,
          edit: { name: "Fixed" },
        },
        yes,
      ),
    ).rejects.toThrow(UNREADABLE_TEXT);
    expect(
      await changeWatch(
        {
          kind: "update",
          id: healthy,
          version: healthyVersion,
          edit: { name: "Renamed" },
        },
        yes,
      ),
    ).toEqual({ version: healthyVersion + 1 });
    calls = [];
    sessionStore.setArchived(f.id, false);
    await f.scheduler.wake(f.id);
    await until(() => !owed(healthy));
    await f.scheduler.wake(f.id);
    expect(f.driver.promptTexts).toHaveLength(1);
    expect(f.driver.promptTexts[0]).toMatch(/Healthy answer\.$/);
    expect(calls).toEqual(["/user"]);
    expect(owed(broken)).toBe(true);
    expect(rawOf(broken)).toEqual(stored);
  });

  /** About 30 KB of arrays nested 15,000 deep around one 0. */
  const NESTED = `{"cursor":{"issueCommentIds":[${"[".repeat(15_000)}0${"]".repeat(15_000)}]}}`;

  it.each([
    [
      "a seen ID past JSON's number range",
      '{"cursor":{"issueCommentIds":[1e400]}}',
    ],
    ["seen IDs nested 15,000 arrays deep", NESTED],
  ])(
    "with %s keeps its stored progress through the one-hour deferral, a pause and expiry, while a healthy Watch's checks go on",
    async (_name, text) => {
      const f = fixture();
      const broken = commentWatch(f.id, { authors: "all" }, [], {
        expiresAtMs: now + 3 * HOUR,
      });
      const healthy = commentWatch(f.id);
      rawRewrite(broken, "progress_json", text);
      const stored = rawOf(broken);
      comments = [{ id: 31, author: OTHER }];
      await tick();
      expect(rawOf(broken)).toEqual(stored);
      expect(row(broken).nextCheckAtMs).toBeGreaterThan(
        now + GITHUB_WATCH_INTERVAL_MS,
      );
      await until(() => !owed(healthy));
      expect(cursorOf(healthy).issueCommentIds).toEqual([31]);
      await changeWatch({ kind: "setPaused", id: broken, paused: true }, yes);
      expect(row(broken).state).toBe("paused");
      expect(rawOf(broken)).toEqual(stored);
      now += 4 * HOUR;
      comments.push({ id: 32, author: OTHER });
      await tick();
      expect(row(broken).state).toBe("expired");
      expect(rawOf(broken)).toEqual(stored);
      await until(() => !owed(healthy));
      expect(cursorOf(healthy).issueCommentIds).toEqual([31, 32]);
    },
  );
});

describe("issue comment evidence under a conflicting kind only ever refuses", () => {
  beforeEach(() => {
    // The user's session list as the hub shows it: every stored session.
    Object.assign(hub, {
      listSessions: ({ onlyIds }: { onlyIds?: Set<string> }) =>
        [...(onlyIds ?? [])].flatMap((id) => {
          const session = sessionStore.get(id);
          return session
            ? [{ id: session.id, agentType: session.agentType }]
            : [];
        }),
    });
  });
  afterEach(() => {
    delete (hub as { listSessions?: unknown }).listSessions;
  });

  const yes = () => true;

  /**
   * Rewrite only the stored source kind, from the definition JSON in SQL:
   * never from a record, which may be a projected stand-in.
   */
  const kindAs = (kind: string) => (id: string) => {
    const { definition_json } = rawOf(id) as { definition_json: string };
    const definition = JSON.parse(definition_json) as {
      source: Record<string, unknown>;
    };
    definition.source.kind = kind;
    rawRewrite(id, "definition_json", JSON.stringify(definition));
  };
  /** Stored progress text with both cursor markers. */
  const both = (ids: string) =>
    `{"cursor":{"issueCommentIds":${ids},"issueState":"open"}}`;
  const historyRows = (id: string) =>
    (
      getDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM session_watch_history WHERE watch_id = ?",
        )
        .get(id) as { n: number }
    ).n;

  const CONFLICTING: Array<[string, (id: string) => void]> = [
    ["only its kind changed to an issue Watch's", kindAs("githubIssueState")],
    [
      "an issue Watch's kind and both cursor markers",
      (id) => {
        kindAs("githubIssueState")(id);
        rawRewrite(id, "progress_json", both("[11]"));
      },
    ],
    [
      "an issue Watch's kind and a seen set that isn't a list",
      (id) => {
        kindAs("githubIssueState")(id);
        rawRewrite(id, "progress_json", '{"cursor":{"issueCommentIds":"11"}}');
      },
    ],
    [
      "both cursor markers and a CI Watch's kind",
      (id) => {
        kindAs("githubCi")(id);
        rawRewrite(id, "progress_json", both("[11]"));
      },
    ],
    [
      "both cursor markers and a definition that isn't JSON",
      (id) => {
        rawRewrite(id, "definition_json", "{");
        rawRewrite(id, "progress_json", both("[11]"));
      },
    ],
  ];

  it.each(CONFLICTING)(
    "a bots comment Watch with %s is paused and removed, but neither renamed, given a new expiry nor resumed, nothing written; a healthy one on the same session is",
    async (_name, damage) => {
      const s = plainSession();
      const id = commentWatch(s, { authors: "bots" }, [11]);
      const healthy = commentWatch(s);
      damage(id);
      const stored = rawOf(id);
      calls = [];
      const before = row(id);
      expect(
        await changeWatch({ kind: "setPaused", id, paused: true }, yes),
      ).toBeUndefined();
      expect(row(id)).toMatchObject({
        state: "paused",
        generation: before.generation + 1,
      });
      expect(row(id).revision).toBeGreaterThan(before.revision);
      expect(rawOf(id)).toEqual(stored);
      const { version } = row(id);
      await expect(
        changeWatch(
          { kind: "update", id, version, edit: { name: "Fixed" } },
          yes,
        ),
      ).rejects.toThrow(UNREADABLE_TEXT);
      await expect(
        changeWatch(
          {
            kind: "update",
            id,
            version,
            edit: { expiresAtMs: now + 5 * HOUR },
          },
          yes,
        ),
      ).rejects.toThrow(UNREADABLE_TEXT);
      const paused = row(id);
      await expect(
        changeWatch({ kind: "setPaused", id, paused: false }, yes),
      ).rejects.toThrow(UNREADABLE_TEXT);
      expect(rawOf(id)).toEqual(stored);
      expect(row(id)).toMatchObject({
        state: "paused",
        revision: paused.revision,
        generation: paused.generation,
        version: paused.version,
      });
      // Control: the healthy one on the same session keeps every control.
      const healthyVersion = row(healthy).version;
      expect(
        await changeWatch(
          {
            kind: "update",
            id: healthy,
            version: healthyVersion,
            edit: { name: "Renamed" },
          },
          yes,
        ),
      ).toEqual({ version: healthyVersion + 1 });
      await changeWatch({ kind: "setPaused", id: healthy, paused: true }, yes);
      await changeWatch({ kind: "setPaused", id: healthy, paused: false }, yes);
      expect(row(healthy)).toMatchObject({
        state: "active",
        definition: { name: "Renamed" },
      });
      await changeWatch({ kind: "delete", id }, yes);
      expect(watchStore.get(id)).toBeUndefined();
      expect(calls).toEqual([]);
    },
  );

  it("control: an issue Watch known only by its own state marker and pin still pauses and resumes, as stored, while its edit is refused", async () => {
    const s = plainSession();
    const id = stateWatch(s);
    kindAs("githubCi")(id);
    const stored = rawOf(id);
    await changeWatch({ kind: "setPaused", id, paused: true }, yes);
    expect(row(id).state).toBe("paused");
    await expect(
      changeWatch(
        {
          kind: "update",
          id,
          version: row(id).version,
          edit: { name: "Fixed" },
        },
        yes,
      ),
    ).rejects.toThrow(UNREADABLE_TEXT);
    await changeWatch({ kind: "setPaused", id, paused: false }, yes);
    expect(row(id).state).toBe("active");
    expect(rawOf(id)).toEqual(stored);
  });

  /** About 30 KB of arrays nested 15,000 deep around one 0. */
  const DEEP = `[${"[".repeat(15_000)}0${"]".repeat(15_000)}]`;
  const asIssue = kindAs("githubIssueState");

  it.each<[string, (id: string) => void, string, boolean]>([
    [
      "an issue Watch's kind and a seen ID past JSON's number range",
      asIssue,
      '{"cursor":{"issueCommentIds":[1e400]}}',
      true,
    ],
    [
      "an issue Watch's kind, both markers and a seen ID past JSON's number range",
      asIssue,
      both("[1e400]"),
      true,
    ],
    [
      "an issue Watch's kind and seen IDs nested 15,000 arrays deep",
      asIssue,
      `{"cursor":{"issueCommentIds":${DEEP}}}`,
      true,
    ],
    [
      "an issue Watch's kind, both markers and seen IDs nested 15,000 arrays deep",
      asIssue,
      both(DEEP),
      true,
    ],
    [
      "a CI Watch's kind, both markers and seen IDs nested 15,000 arrays deep (a stand-in)",
      kindAs("githubCi"),
      both(DEEP),
      true,
    ],
    [
      "a definition that isn't JSON, both markers and seen IDs nested 15,000 arrays deep (a stand-in)",
      (id) => rawRewrite(id, "definition_json", "{"),
      both(DEEP),
      false,
    ],
  ])(
    "a comment Watch with %s keeps its stored progress through the one-hour deferral, a pause and expiry, while a healthy Watch's checks go on",
    async (_name, damageDefinition, progress, expires) => {
      const f = fixture();
      const broken = commentWatch(f.id, { authors: "all" }, [], {
        expiresAtMs: now + 3 * HOUR,
      });
      const healthy = commentWatch(f.id);
      damageDefinition(broken);
      rawRewrite(broken, "progress_json", progress);
      const stored = rawOf(broken);
      comments = [{ id: 31, author: OTHER }];
      await tick();
      expect(rawOf(broken)).toEqual(stored);
      expect(row(broken).nextCheckAtMs).toBeGreaterThan(
        now + GITHUB_WATCH_INTERVAL_MS,
      );
      await until(() => !owed(healthy));
      expect(cursorOf(healthy).issueCommentIds).toEqual([31]);
      const before = row(broken);
      await changeWatch({ kind: "setPaused", id: broken, paused: true }, yes);
      expect(row(broken)).toMatchObject({
        state: "paused",
        generation: before.generation + 1,
      });
      expect(row(broken).revision).toBeGreaterThan(before.revision);
      expect(rawOf(broken)).toEqual(stored);
      now += 4 * HOUR;
      comments.push({ id: 32, author: OTHER });
      await tick();
      expect(row(broken).state).toBe(expires ? "expired" : "paused");
      expect(rawOf(broken)).toEqual(stored);
      expect(historyRows(broken)).toBe(0);
      await until(() => !owed(healthy));
      expect(cursorOf(healthy).issueCommentIds).toEqual([31, 32]);
    },
  );
});

describe("a damaged history entry of a valid owed batch stays as stored and stops nothing", () => {
  /** 15,000 nested arrays: parseable, but too deep to serialize again. */
  const DEEP = `${"[".repeat(15_000)}0${"]".repeat(15_000)}`;
  const historyOf = (id: string) =>
    getDb()
      .prepare(
        "SELECT batch_id, matched_at_ms, entry_json FROM session_watch_history WHERE watch_id = ? ORDER BY rowid",
      )
      .all(id) as Array<{
      batch_id: string;
      matched_at_ms: number;
      entry_json: string;
    }>;
  /** Rewrite the Watch's one history entry as raw text, never serialized. */
  const damageHistory = (id: string, edit: (text: string) => string) => {
    const [entry] = historyOf(id);
    const text = edit(entry!.entry_json);
    expect(text).not.toBe(entry!.entry_json);
    getDb()
      .prepare(
        "UPDATE session_watch_history SET entry_json = ? WHERE watch_id = ? AND batch_id = ?",
      )
      .run(text, id, entry!.batch_id);
  };
  /** The entry's facts and outcome, parsed only where it is shallow. */
  const outcomeOf = (id: string) => {
    const [entry] = historyOf(id);
    const { delivery, ...facts } = JSON.parse(entry!.entry_json) as {
      delivery?: { state: string };
    };
    return { facts, state: delivery?.state };
  };
  const DAMAGE: Array<[string, (text: string) => string]> = [
    [
      "an extra fact nested 15,000 arrays deep",
      (text) => `${text.slice(0, -1)},"extra":${DEEP}}`,
    ],
    [
      "its reference's comment ID nested 15,000 arrays deep",
      (text) => text.replace('"commentId":901', `"commentId":${DEEP}`),
    ],
  ];

  it.each(DAMAGE)(
    "a pending match whose entry has %s expires, its entry untouched, and a healthy Watch due on the same tick is still checked",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const expiring = commentWatch(f.id, { authors: "all" }, [], {
        expiresAtMs: now + HOUR,
      });
      comments = [{ id: 901, author: OTHER }];
      await tick();
      expect(row(expiring).progress.delivery?.state).toBe("pending");
      const match = matchOf(expiring)!;
      const healthy = commentWatch(f.id, { authors: "all" }, [901]);
      damageHistory(expiring, damage);
      const stored = historyOf(expiring);
      closeDb();
      now += 2 * HOUR;
      comments.push({ id: 902, author: OTHER });
      calls = [];
      await tick();
      expect(row(expiring).state).toBe("expired");
      expect(row(expiring).progress.delivery?.state).toBe("expired");
      expect(matchOf(expiring)).toEqual(match);
      expect(historyOf(expiring)).toEqual(stored);
      expect(calls).toEqual(["/user", LIST]);
      expect(cursorOf(healthy).issueCommentIds).toEqual([901, 902]);
      expect(matchOf(healthy)?.issueComments).toEqual([ref(902)]);
      expect(row(healthy).progress.delivery?.state).toBe("pending");
    },
  );

  it.each<[string, ((text: string) => string) | undefined]>([
    ["an intact entry", undefined],
    [
      "only its outcome nested 15,000 arrays deep",
      (text) => text.replace(/"delivery":\{[^}]*\}/, `"delivery":${DEEP}`),
    ],
  ])(
    "control: a pending match with %s expires and its entry's outcome moves to expired, its facts kept",
    async (_name, damage) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const expiring = commentWatch(f.id, { authors: "all" }, [], {
        expiresAtMs: now + HOUR,
      });
      comments = [{ id: 901, author: OTHER }];
      await tick();
      const { facts } = outcomeOf(expiring);
      if (damage) damageHistory(expiring, damage);
      closeDb();
      now += 2 * HOUR;
      await tick();
      expect(row(expiring).state).toBe("expired");
      expect(outcomeOf(expiring)).toEqual({ facts, state: "expired" });
      expect(historyOf(expiring)).toHaveLength(1);
    },
  );

  it.each<["present" | "absent", string]>([
    ["present", "interrupted"],
    ["absent", "pending"],
  ])(
    "restart recovery with an admission %s settles a delivering batch whose entry has a deep reference, its entry untouched, and recovers the healthy batch after it",
    async (evidence, settled) => {
      const f = fixture();
      sessionStore.setArchived(f.id, true);
      const damaged = commentWatch(f.id);
      const healthy = commentWatch(f.id, { authors: "bots" });
      comments = [
        { id: 901, author: OTHER },
        { id: 902, author: BOT },
      ];
      await tick();
      for (const id of [damaged, healthy]) {
        const pending = row(id);
        watchStore.save(pending, {
          ...pending,
          progress: {
            ...pending.progress,
            delivery: { state: "delivering", atMs: now },
          },
        });
      }
      const healthyFacts = outcomeOf(healthy).facts;
      damageHistory(damaged, DAMAGE[1]![1]);
      const stored = historyOf(damaged);
      const match = matchOf(damaged);
      closeDb();
      recoverWatchDeliveries(() => evidence);
      expect(row(damaged).progress.delivery?.state).toBe(settled);
      expect(matchOf(damaged)).toEqual(match);
      expect(historyOf(damaged)).toEqual(stored);
      expect(row(healthy).progress.delivery?.state).toBe(settled);
      expect(outcomeOf(healthy)).toEqual({
        facts: healthyFacts,
        state: settled,
      });
    },
  );
});

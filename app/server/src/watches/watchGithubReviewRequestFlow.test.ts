/**
 * GitHub review request Watches end to end (`docs/watches.md`): temporary
 * SQLite, the production poller and delivery scheduler, a fake session
 * runtime and a stubbed GitHub REST and GraphQL API on the local PAT route,
 * counted at `fetch`. A check proves the account, scans the pinned
 * repository's open pull requests once for every review request Watch of
 * it and reads the account's teams once, only for a team choice. Delivery
 * proves the account again and reads nothing else. No live GitHub,
 * credentials or model calls.
 *   cd app/server && CI=1 pnpm exec vitest run src/watches/watchGithubReviewRequestFlow.test.ts
 */
import { randomUUID } from "node:crypto";
import type {
  GithubReviewRequestEventRef,
  GithubReviewRequestRecipient,
} from "@assistant/shared/watches";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../db/index.ts";
import { sessionStore } from "../db/sessionStore.ts";
import {
  watchStore,
  type GithubIssueCommentWatchDefinition,
  type GithubReviewRequestWatchCursor,
  type GithubReviewRequestWatchDefinition,
} from "../db/watchStore.ts";
import { GITHUB_ISSUE_COMMENTS } from "../githubIssueCommentEvidence.ts";
import {
  GITHUB_REVIEW_REQUESTS,
  GITHUB_REVIEW_REQUEST_REPOSITORY,
} from "../githubReviewRequestEvidence.ts";
import { updateGithubSettings } from "../githubSettings.ts";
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
import { WatchGithubError } from "./watchGithub.ts";
import { githubReviewRequestStep } from "./watchGithubReviewRequests.ts";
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

const TOKEN = "fake-github-review-request-token-0001";
const REPO_ID = "R_kgDOReviewRequestFlow";
const SENTINEL = "SENTINEL-REVIEW-REQUEST-UPSTREAM-TEXT";
const HOUR = 60 * 60_000;
const SCAN = "/graphql:reviewRequests";
const REPO = "/graphql:reviewRequestRepository";
const TEAMS = "/user/teams";
/** What a summary, list, history, origin or prompt must never show. */
const PRIVATE = {
  keys: [
    "authority",
    "accountId",
    "login",
    "route",
    "repositoryNodeId",
    "requestIds",
    "cursor",
    "nodeId",
  ],
  texts: [
    REPO_ID,
    "R_kgDO",
    "RR_",
    TOKEN,
    SENTINEL,
    "local-pat",
    '"accountId"',
  ],
  values: ["octo"],
  numbers: [42, 7],
};
const UNREADABLE_TEXT =
  "This Watch's saved progress can't be read. Create a new Watch.";

type Reviewer = { type: "User" | "Team"; id: number };
/** The scan document without Team fields, as a Me scan sends it. */
const DIRECT = GITHUB_REVIEW_REQUESTS.replace(" ... on Team{databaseId}", "");
/** The fixed reason a team choice fails with when GitHub hides team detail. */
const TEAM_DETAIL =
  "GitHub didn't show which teams this repository's review requests are for. Choose Me to watch only requests for you.";
/** GitHub's refusal of the Team field to a token without `read:org`. */
const TEAM_FIELDS_REFUSED = {
  errors: [
    {
      type: "INSUFFICIENT_SCOPES",
      message:
        "Your token has not been granted the required scopes to execute this query. The 'databaseId' field requires one of the following scopes: ['read:org', 'read:discussion'], but your token has only been granted the: ['repo'] scopes. Please modify your token's scopes at: https://github.com/settings/tokens.",
    },
  ],
};
let now: number;
/** Every request GitHub saw, in order, by path. */
let calls: string[];
let user: { id: number; login: string };
let repositoryId: string;
/** The repository's open pull requests and their pending requests. */
let pulls: Array<{ number: number; requests: Array<[string, Reviewer]> }>;
/** The account's visible teams. */
let teamIds: number[];
/** Every scan page sent, as `full:<after>` or `direct:<after>`. */
let docs: string[];
/** Whether GitHub refuses the Team fields of the full document's page. */
let teamFieldsRefused: (after: unknown) => boolean;
/** Whether a page without Team fields still names a Team's type. */
let teamTypes: boolean;
/** Request IDs GitHub answers with an explicit null reviewer. */
let hidden: Set<string>;
/** A token without Team access: the full document is refused, Teams are null. */
const withoutTeamAccess = () => {
  teamFieldsRefused = () => true;
  teamTypes = false;
};
let override:
  ((path: string) => Response | Promise<Response> | undefined) | undefined;
const signal = () => new AbortController().signal;

function scanAnswer(after: unknown, repo = "acme/web", full = true): Response {
  const index = after === null ? 0 : Number(/^c(\d+)$/.exec(String(after))![1]);
  const from = index * 100;
  const page = pulls.slice(from, from + 100);
  const more = from + page.length < pulls.length;
  return Response.json({
    data: {
      repository: {
        id: repo === "acme/web" ? repositoryId : "R_kgDOApi",
        nameWithOwner: repo,
        pullRequests: {
          totalCount: pulls.length,
          pageInfo: {
            hasNextPage: more,
            endCursor: more ? `c${index + 1}` : null,
          },
          nodes: page.map((pull) => ({
            id: `PR_${pull.number}`,
            number: pull.number,
            state: "OPEN",
            title: SENTINEL,
            reviewRequests: {
              totalCount: pull.requests.length,
              pageInfo: { hasNextPage: false },
              nodes: pull.requests.map(([id, reviewer]) => ({
                id,
                requestedReviewer: hidden.has(id)
                  ? null
                  : full || reviewer.type === "User"
                    ? { __typename: reviewer.type, databaseId: reviewer.id }
                    : teamTypes
                      ? { __typename: "Team" }
                      : null,
              })),
            },
          })),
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
  repositoryId = REPO_ID;
  pulls = [];
  teamIds = [7];
  docs = [];
  teamFieldsRefused = () => false;
  teamTypes = true;
  hidden = new Set();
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
        if (body.query === GITHUB_REVIEW_REQUESTS || body.query === DIRECT)
          docs.push(
            `${body.query === DIRECT ? "direct" : "full"}:${String(body.variables?.after ?? null)}`,
          );
        path =
          body.query === GITHUB_REVIEW_REQUESTS || body.query === DIRECT
            ? SCAN
            : body.query === GITHUB_REVIEW_REQUEST_REPOSITORY
              ? REPO
              : body.query === GITHUB_ISSUE_COMMENTS
                ? "/graphql:issueComments"
                : "/graphql:other";
      }
      calls.push(path);
      init?.signal?.throwIfAborted();
      const custom = await override?.(path);
      if (custom) return custom;
      if (path === "/user") return Response.json({ ...user, name: SENTINEL });
      if (path === SCAN && body.query === GITHUB_REVIEW_REQUESTS)
        if (teamFieldsRefused(body.variables?.after ?? null))
          return Response.json(TEAM_FIELDS_REFUSED);
      if (path === SCAN)
        return scanAnswer(
          body.variables?.after ?? null,
          `${String(body.variables?.owner)}/${String(body.variables?.name)}`,
          body.query === GITHUB_REVIEW_REQUESTS,
        );
      if (path === TEAMS)
        return Response.json(
          teamIds.map((id) => ({
            id,
            slug: SENTINEL,
            organization: { login: SENTINEL },
          })),
        );
      throw new Error(`Unexpected GitHub request: ${path}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetGithubWatchCooldown();
});

function requestWatch(
  sessionId: string,
  recipient: GithubReviewRequestRecipient = "me",
  cursor: GithubReviewRequestWatchCursor = { reviewRequests: [] },
  patch: Partial<GithubReviewRequestWatchDefinition> = {},
): string {
  const definition: GithubReviewRequestWatchDefinition = {
    name: `Review requests for ${recipient}`,
    source: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient,
      start: { kind: "includeCurrent" },
    },
    reaction: { kind: "promptSession", prompt: `Review for ${recipient}.` },
    frequency: "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    repositoryNodeId: REPO_ID,
    ...patch,
  };
  return watchStore.createGithub(sessionId, definition, cursor, now, now);
}

function plainSession(): string {
  const id = `s-${Math.random().toString(36).slice(2)}`;
  sessionStore.upsert({
    id,
    harness: "pi",
    agentType: "developer",
    title: "GitHub review request session",
    messageCount: 1,
  });
  return id;
}

const row = (id: string) => watchStore.get(id)!;
const cursorOf = (id: string) =>
  row(id).progress.cursor as GithubReviewRequestWatchCursor;
const owed = (id: string) => {
  const state = watchStore.get(id)?.progress.delivery?.state;
  return state === "pending" || state === "delivering";
};
const history = (id: string) => watchStore.detail(id)!.history;
const scans = () => calls.filter((path) => path === SCAN);
const ref = (
  recipient: GithubReviewRequestRecipient,
  numbers: number[],
  current = false,
): GithubReviewRequestEventRef => ({
  kind: "githubReviewRequest",
  repo: "acme/web",
  recipient,
  numbers,
  current,
});
const matchOf = (id: string) =>
  row(id).progress.lastMatch as
    | { id: string; count: number; reviewRequests: GithubReviewRequestEventRef }
    | undefined;
const me = (id: string): [string, Reviewer] => [id, { type: "User", id: 42 }];
const team = (id: string, teamId = 7): [string, Reviewer] => [
  id,
  { type: "Team", id: teamId },
];

async function tick(): Promise<void> {
  await makeWatchPoller({ now: () => now }).tick(signal());
}

/** One check interval later, then a tick and every resulting delivery. */
async function next(ids: string[]): Promise<void> {
  now += GITHUB_WATCH_INTERVAL_MS;
  calls = [];
  docs = [];
  await tick();
  await until(() => ids.every((id) => !owed(id)));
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

const rawOf = (id: string) =>
  getDb()
    .prepare(
      "SELECT definition_json, progress_json FROM session_watches WHERE id = ?",
    )
    .get(id);

/** The prompt delivered for the Watch whose prompt is `prompt`. */
const promptFor = (texts: string[], prompt: string) =>
  texts.filter((text) => text.endsWith(prompt));

/** The A2 oracle: viewer 42 on team 7. */
const ORACLE = () => [
  { number: 2, requests: [me("RR_2a")] },
  { number: 5, requests: [team("RR_5a")] },
  { number: 6, requests: [me("RR_6a"), team("RR_6b")] },
  {
    number: 9,
    requests: [
      ["RR_9a", { type: "User", id: 7 }] as [string, Reviewer],
      ["RR_9b", { type: "Team", id: 42 }] as [string, Reviewer],
    ],
  },
];

describe("review request Watches", () => {
  it("the recipient oracle: Me counts 2 and 6, My teams 5 and 6, both 2, 5 and 6, never 9; one scan and one team read serve all three, and delivery proves only the account", async () => {
    const f = fixture();
    const mine = requestWatch(f.id, "me");
    const teams = requestWatch(f.id, "teams");
    const both = requestWatch(f.id, "both");
    const ids = [mine, teams, both];
    pulls = ORACLE();
    await tick();
    expect(calls.slice(0, 3)).toEqual(["/user", SCAN, TEAMS]);
    await until(() => ids.every((id) => !owed(id)));
    expect(calls.slice(3)).toEqual(["/user", "/user", "/user"]);
    expect(matchOf(mine)).toMatchObject({
      count: 2,
      reviewRequests: ref("me", [2, 6]),
    });
    expect(matchOf(teams)).toMatchObject({
      count: 2,
      reviewRequests: ref("teams", [5, 6]),
    });
    expect(matchOf(both)).toMatchObject({
      count: 3,
      reviewRequests: ref("both", [2, 5, 6]),
    });
    expect(cursorOf(mine)).toEqual({
      reviewRequests: [
        { number: 2, requestIds: ["RR_2a"] },
        { number: 6, requestIds: ["RR_6a"] },
      ],
    });
    expect(cursorOf(both)).toEqual({
      reviewRequests: [
        { number: 2, requestIds: ["RR_2a"] },
        { number: 5, requestIds: ["RR_5a"] },
        { number: 6, requestIds: ["RR_6a", "RR_6b"] },
      ],
    });

    const texts = f.driver.promptTexts;
    expect(texts).toHaveLength(3);
    const text = promptFor(texts, "Review for both.")[0]!;
    expect(
      text.startsWith(
        "A user-configured GitHub Watch saw new review requests on open pull requests in one repository",
      ),
    ).toBe(true);
    expect(text).toContain("untrusted external data");
    expect(text).toContain('"totalMatches":3');
    expect(text).toContain('"recipient":"both"');
    // Every number once, compactly: no link per pull request.
    expect(text).toContain('"pullRequests":[2,5,6]');
    expect(text).not.toContain("/pull/");
    expect(text).not.toContain("alreadyPendingWhenWatchCreated");
    expect(text.slice(text.lastIndexOf("}\n\n") + 3)).toBe("Review for both.");
    expect(promptFor(texts, "Review for me.")[0]).toContain(
      '"pullRequests":[2,6]',
    );

    expect(watchStore.summary(teams)).toMatchObject({
      source: { kind: "githubReviewRequest", repo: "acme/web" },
      lastMatch: { count: 2, reviewRequests: ref("teams", [5, 6]) },
      delivery: { state: "delivered" },
    });
    expect(watchStore.summary(teams)!.source).toEqual({
      kind: "githubReviewRequest",
      repo: "acme/web",
    });
    expect(history(both)[0]).toEqual({
      id: matchOf(both)!.id,
      count: 3,
      matchedAtMs: now,
      reviewRequests: ref("both", [2, 5, 6]),
      delivery: expect.objectContaining({ state: "delivered" }),
    });
    const origins = userEntries(f.id).map((entry) => entry.origin);
    expect(origins).toContainEqual(
      expect.objectContaining({
        kind: "watch",
        watchId: mine,
        reviewRequests: ref("me", [2, 6]),
        count: 2,
      }),
    );
    expectNoPrivateValues(
      [
        ids.map((id) => watchStore.summary(id)),
        ids.map((id) => watchStore.detail(id)),
        watchStore.list(),
        texts,
        origins,
      ],
      PRIVATE,
    );
    expect(f.errors).toEqual([]);

    // Nothing new: no match and no turn; the same reads for all three.
    await next(ids);
    expect(calls).toEqual(["/user", SCAN, TEAMS]);
    expect(texts).toHaveLength(3);
  });

  it("Me alone never reads a team", async () => {
    const f = fixture();
    const id = requestWatch(f.id, "me");
    pulls = ORACLE();
    await tick();
    await until(() => !owed(id));
    expect(calls).toEqual(["/user", SCAN, "/user"]);
    await next([id]);
    expect(calls).toEqual(["/user", SCAN]);
  });

  it("a request still pending never repeats, a reorder changes nothing, a new ID on a counted pull request counts, a removed one counts again when a check sees it return, and closing removes silently", async () => {
    const f = fixture();
    pulls = [
      { number: 3, requests: [me("RR_3a")] },
      { number: 4, requests: [me("RR_4a")] },
    ];
    const id = requestWatch(f.id, "me", {
      reviewRequests: [
        { number: 3, requestIds: ["RR_3a"] },
        { number: 4, requestIds: ["RR_4a"] },
      ],
    });
    await tick();
    expect(matchOf(id)).toBeUndefined();
    pulls.reverse();
    await next([id]);
    expect(matchOf(id)).toBeUndefined();
    // Another request on pull request 3 for the same account.
    pulls = [
      { number: 3, requests: [me("RR_3a"), me("RR_3b")] },
      { number: 4, requests: [me("RR_4a")] },
    ];
    await next([id]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      reviewRequests: ref("me", [3]),
    });
    // Pull request 4 closes: it leaves the set without a match.
    pulls = [{ number: 3, requests: [me("RR_3a"), me("RR_3b")] }];
    const before = matchOf(id)!.id;
    await next([id]);
    expect(matchOf(id)!.id).toBe(before);
    expect(cursorOf(id)).toEqual({
      reviewRequests: [{ number: 3, requestIds: ["RR_3a", "RR_3b"] }],
    });
    // Its request seen gone, then back: it counts again.
    pulls = [
      { number: 3, requests: [me("RR_3a"), me("RR_3b")] },
      { number: 4, requests: [me("RR_4a")] },
    ];
    await next([id]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      reviewRequests: ref("me", [4]),
    });
    // An empty scan empties the set.
    pulls = [];
    await next([id]);
    expect(cursorOf(id)).toEqual({ reviewRequests: [] });
    expect(f.driver.promptTexts).toHaveLength(2);
  });

  it("a pull request reopened after a check saw it closed counts again, with the same request ID", async () => {
    const f = fixture();
    pulls = [{ number: 3, requests: [me("RR_3a")] }];
    const id = requestWatch(f.id, "me", {
      reviewRequests: [{ number: 3, requestIds: ["RR_3a"] }],
    });
    await tick();
    expect(matchOf(id)).toBeUndefined();
    pulls = [];
    await next([id]);
    expect(matchOf(id)).toBeUndefined();
    expect(cursorOf(id)).toEqual({ reviewRequests: [] });
    pulls = [{ number: 3, requests: [me("RR_3a")] }];
    await next([id]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      reviewRequests: ref("me", [3]),
    });
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("joining a team makes its standing request count; a failed team read in between neither clears nor rearms", async () => {
    const f = fixture();
    pulls = [{ number: 5, requests: [team("RR_5a", 8)] }];
    const id = requestWatch(f.id, "teams");
    await tick();
    expect(matchOf(id)).toBeUndefined();
    expect(cursorOf(id)).toEqual({ reviewRequests: [] });
    teamIds = [7, 8];
    override = (path) =>
      path === TEAMS ? new Response("{}", { status: 403 }) : undefined;
    await next([id]);
    expect(calls).toEqual(["/user", SCAN, TEAMS]);
    expect(matchOf(id)).toBeUndefined();
    expect(cursorOf(id)).toEqual({ reviewRequests: [] });
    override = undefined;
    await next([id]);
    expect(matchOf(id)).toMatchObject({
      count: 1,
      reviewRequests: ref("teams", [5]),
    });
    await next([id]);
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("Once takes the lowest-numbered pull request with count 1 and completes; Continuous takes every one", async () => {
    const f = fixture();
    const once = requestWatch(f.id, "me", undefined, { frequency: "once" });
    const continuous = requestWatch(f.id, "me");
    pulls = [
      { number: 8, requests: [me("RR_8a")] },
      { number: 3, requests: [me("RR_3a")] },
    ];
    await tick();
    await until(() => !owed(once) && !owed(continuous));
    expect(matchOf(once)).toMatchObject({
      count: 1,
      reviewRequests: ref("me", [3]),
    });
    expect(row(once).state).toBe("completed");
    expect(matchOf(continuous)).toMatchObject({
      count: 2,
      reviewRequests: ref("me", [3, 8]),
    });
  });

  it.each([
    [
      "denied",
      () => Response.json({ message: SENTINEL }, { status: 403 }),
      "didn't let the connected account list its teams",
    ],
    [
      "over 99 teams",
      () =>
        Response.json(Array.from({ length: 100 }, (_, i) => ({ id: 100 + i }))),
      "more teams than a Watch can check (at most 99)",
    ],
    [
      "malformed",
      () => Response.json({ teams: SENTINEL }),
      "didn't return a usable list of your teams",
    ],
  ])(
    "a team list %s fails My teams and both with Me guidance, while Me commits its match from the same scan",
    async (_name, answer, text) => {
      const s = plainSession();
      const mine = requestWatch(s, "me");
      const teams = requestWatch(s, "teams");
      const both = requestWatch(s, "both");
      pulls = ORACLE();
      override = (path) => (path === TEAMS ? answer() : undefined);
      await tick();
      expect(calls).toEqual(["/user", SCAN, TEAMS]);
      expect(matchOf(mine)).toMatchObject({
        reviewRequests: ref("me", [2, 6]),
      });
      for (const id of [teams, both]) {
        expect(row(id).progress).toMatchObject({
          failures: 1,
          checkError: expect.stringContaining(text),
        });
        expect(row(id).progress.checkError).toContain("Choose Me");
        expect(row(id).progress.checkError).not.toContain(SENTINEL);
        expect(cursorOf(id)).toEqual({ reviewRequests: [] });
        expect(row(id).progress.lastMatch).toBeUndefined();
      }
    },
  );

  it("a throttled team list holds the team Watches with the retry text, never Me guidance, while Me commits", async () => {
    const s = plainSession();
    const mine = requestWatch(s, "me");
    const teams = requestWatch(s, "teams");
    pulls = ORACLE();
    override = (path) =>
      path === TEAMS
        ? new Response("{}", { status: 429, headers: { "retry-after": "600" } })
        : undefined;
    await tick();
    expect(matchOf(mine)).toBeDefined();
    expect(row(teams).progress.checkError ?? "").not.toContain("Choose Me");
    expect(row(teams).progress.lastMatch).toBeUndefined();
    expect(row(teams).nextCheckAtMs).toBeGreaterThan(now);
  });

  it("a repository with more than 1,000 open pull requests fails every Watch of it with its size text on the first page, keeping the set", async () => {
    const s = plainSession();
    const id = requestWatch(s, "me", {
      reviewRequests: [{ number: 1, requestIds: ["RR_1"] }],
    });
    const teams = requestWatch(s, "teams");
    pulls = Array.from({ length: 1_001 }, (_, i) => ({
      number: i + 1,
      requests: i === 0 ? [me("RR_1")] : [],
    }));
    await tick();
    expect(scans()).toHaveLength(1);
    expect(calls).not.toContain(TEAMS);
    for (const watch of [id, teams])
      expect(row(watch).progress).toMatchObject({
        failures: 1,
        checkError: expect.stringContaining("more open pull requests"),
      });
    expect(cursorOf(id)).toEqual({
      reviewRequests: [{ number: 1, requestIds: ["RR_1"] }],
    });
  });

  it("an owed Watch reads nothing until its match settles", async () => {
    const f = fixture();
    const id = requestWatch(f.id);
    sessionStore.setArchived(f.id, true);
    pulls = [{ number: 2, requests: [me("RR_2a")] }];
    await tick();
    expect(owed(id)).toBe(true);
    calls = [];
    now += GITHUB_WATCH_INTERVAL_MS;
    await tick();
    expect(calls).toEqual([]);
  });

  it("a match not yet admitted at a crash is delivered exactly once after restart, proving only the account", async () => {
    const f = fixture();
    const id = requestWatch(f.id, "teams");
    sessionStore.setArchived(f.id, true);
    pulls = ORACLE();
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
    expect(f.driver.promptTexts).toHaveLength(1);
  });

  it("a match admitted before a crash is never replayed", async () => {
    const f = fixture();
    const id = requestWatch(f.id);
    pulls = [{ number: 2, requests: [me("RR_2a")] }];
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

  it("another account behind the token reads no scan", async () => {
    const id = requestWatch(plainSession(), "both");
    user = { id: 43, login: "Other" };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id).progress.failures).toBe(1);
  });

  it("a renamed login on the same account keeps working", async () => {
    const id = requestWatch(plainSession());
    user = { id: 42, login: "Octo-Renamed" };
    pulls = [{ number: 2, requests: [me("RR_2a")] }];
    await tick();
    expect(matchOf(id)).toMatchObject({ reviewRequests: ref("me", [2]) });
  });

  it("a replaced repository fails the Watch, keeps its set and matches nothing", async () => {
    const id = requestWatch(plainSession());
    repositoryId = "R_kgDOReplaced";
    pulls = [{ number: 2, requests: [me("RR_2a")] }];
    await tick();
    expect(row(id).progress).toMatchObject({
      failures: 1,
      cursor: { reviewRequests: [] },
    });
    expect(row(id).progress.lastMatch).toBeUndefined();
  });

  it("Watches of another repository pin are scanned apart", async () => {
    const s = plainSession();
    requestWatch(s, "me");
    requestWatch(s, "me", undefined, { repositoryNodeId: "R_kgDOOther" });
    await tick();
    expect(scans()).toHaveLength(2);
  });
});

const pause = (id: string) => {
  const current = row(id);
  watchStore.save(current, {
    ...current,
    state: "paused",
    generation: current.generation + 1,
  });
};

describe("demand at every send", () => {
  it("a lone Watch paused during the account proof sends no scan", async () => {
    const id = requestWatch(plainSession(), "both");
    override = (path) => {
      if (path === "/user") pause(id);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user"]);
    expect(row(id)).toMatchObject({
      state: "paused",
      progress: { cursor: { reviewRequests: [] } },
    });
    expect(row(id).progress.failures).toBeUndefined();
  });

  it("stops after the page in flight when its only Watch is paused during a multi-page scan, committing nothing", async () => {
    const id = requestWatch(plainSession());
    pulls = Array.from({ length: 150 }, (_, i) => ({
      number: i + 1,
      requests: [me(`RR_${i + 1}`)],
    }));
    override = (path) => {
      if (path === SCAN) pause(id);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user", SCAN]);
    expect(row(id).progress).toMatchObject({
      cursor: { reviewRequests: [] },
    });
    expect(row(id).progress.failures).toBeUndefined();
    expect(row(id).progress.lastMatch).toBeUndefined();
  });

  it("a team Watch paused during the scan reads no team, while Me commits from the same scan", async () => {
    const s = plainSession();
    const mine = requestWatch(s, "me");
    const teams = requestWatch(s, "teams");
    pulls = ORACLE();
    override = (path) => {
      if (path === SCAN) pause(teams);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user", SCAN]);
    expect(matchOf(mine)).toMatchObject({ reviewRequests: ref("me", [2, 6]) });
    expect(row(teams).progress.lastMatch).toBeUndefined();
    expect(row(teams).progress.failures).toBeUndefined();
  });

  it("a team Watch paused during the team read commits nothing and fails nothing; Me already committed", async () => {
    const s = plainSession();
    const mine = requestWatch(s, "me");
    const teams = requestWatch(s, "teams");
    pulls = ORACLE();
    override = (path) => {
      if (path === TEAMS) pause(teams);
      return undefined;
    };
    await tick();
    expect(calls).toEqual(["/user", SCAN, TEAMS]);
    expect(matchOf(mine)).toBeDefined();
    expect(row(teams).progress.lastMatch).toBeUndefined();
    expect(row(teams).progress.failures).toBeUndefined();
    expect(cursorOf(teams)).toEqual({ reviewRequests: [] });
  });

  it("a Watch whose target is removed during the scan writes nothing and sends no further page", async () => {
    const s = plainSession();
    const id = requestWatch(s, "teams");
    const stored = row(id);
    pulls = Array.from({ length: 150 }, (_, i) => ({
      number: i + 1,
      requests: [],
    }));
    override = (path) => {
      if (path === SCAN) sessionStore.remove(s);
      return undefined;
    };
    await tick();
    expect(scans()).toHaveLength(1);
    expect(calls).not.toContain(TEAMS);
    const after = watchStore.get(id);
    if (after) expect(after.progress).toEqual(stored.progress);
  });

  it("one team read serves team Watches of two repositories on the same account in one tick", async () => {
    const s = plainSession();
    const a = requestWatch(s, "teams");
    const b = requestWatch(s, "teams", undefined, {
      source: {
        kind: "githubReviewRequest",
        repo: "acme/api",
        recipient: "teams",
        start: { kind: "includeCurrent" },
      },
      repositoryNodeId: "R_kgDOApi",
    });
    await tick();
    expect(scans()).toHaveLength(2);
    expect(calls.filter((path) => path === TEAMS)).toHaveLength(1);
    for (const id of [a, b]) {
      expect(row(id).progress.lastCheckedAtMs).toBe(now);
      expect(row(id).progress.failures).toBeUndefined();
    }
  });

  it("a throttled delivery proof holds the match, reading nothing else", async () => {
    const f = fixture();
    const id = requestWatch(f.id);
    sessionStore.setArchived(f.id, true);
    pulls = [{ number: 2, requests: [me("RR_2a")] }];
    await tick();
    sessionStore.setArchived(f.id, false);
    calls = [];
    override = (path) =>
      path === "/user"
        ? new Response("{}", { status: 429, headers: { "retry-after": "600" } })
        : undefined;
    await f.scheduler.wake(f.id);
    await until(() => calls.length > 0);
    expect(calls.every((path) => path === "/user")).toBe(true);
    expect(owed(id)).toBe(true);
    expect(f.driver.promptTexts).toHaveLength(0);
  });
});

describe("the step's own limits", () => {
  const definition = (
    frequency: "once" | "continuous",
  ): GithubReviewRequestWatchDefinition => ({
    name: "Step",
    source: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "me",
      start: { kind: "includeCurrent" },
    },
    reaction: { kind: "promptSession", prompt: "Go." },
    frequency,
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    repositoryNodeId: REPO_ID,
  });

  it("more than 1,000 counted requests fail with their own text; exactly 1,000 pass", () => {
    const many = (count: number) =>
      Array.from({ length: Math.ceil(count / 2) }, (_, i) => ({
        number: i + 1,
        requestIds: [`RR_${i}a`, `RR_${i}b`].slice(
          0,
          Math.min(2, count - i * 2),
        ),
      }));
    expect(
      githubReviewRequestStep(
        definition("continuous"),
        { reviewRequests: [] },
        many(1_001),
      ),
    ).toEqual({ error: "reviewRequestTracked" });
    const ok = githubReviewRequestStep(
      definition("continuous"),
      { reviewRequests: [] },
      many(1_000),
    );
    expect("error" in ok).toBe(false);
    expect(ok).toMatchObject({ match: { count: 500 } });
  });

  it("several new requests on one pull request count it once; the creation step marks the match current", () => {
    const step = githubReviewRequestStep(
      definition("continuous"),
      { reviewRequests: [{ number: 4, requestIds: ["RR_a"] }] },
      [
        { number: 4, requestIds: ["RR_a", "RR_b", "RR_c"] },
        { number: 7, requestIds: ["RR_d"] },
      ],
      true,
    );
    expect(step).toMatchObject({
      match: { count: 2, reviewRequests: ref("me", [4, 7], true) },
    });
  });
});

describe("U8: hidden team detail", () => {
  const defs = (recipient: GithubReviewRequestRecipient) => ({
    source: {
      kind: "githubReviewRequest" as const,
      repo: "acme/web",
      recipient,
      start: { kind: "includeCurrent" as const },
    },
    frequency: "continuous" as const,
  });

  it("without Team access Me counts 2 and 6 from the team-free re-read of the same page; My teams and Both fail with the fixed reason, keep their sets and read no team; access back, they recover", async () => {
    const f = fixture();
    const mine = requestWatch(f.id, "me");
    const teams = requestWatch(f.id, "teams");
    const both = requestWatch(f.id, "both");
    const ids = [mine, teams, both];
    pulls = ORACLE();
    withoutTeamAccess();
    await tick();
    await until(() => ids.every((id) => !owed(id)));
    expect(docs).toEqual(["full:null", "direct:null"]);
    expect(calls.filter((path) => path !== "/user")).toEqual([SCAN, SCAN]);
    expect(matchOf(mine)).toMatchObject({
      count: 2,
      reviewRequests: ref("me", [2, 6]),
    });
    for (const id of [teams, both]) {
      expect(row(id).progress.checkError).toBe(TEAM_DETAIL);
      expect(row(id).progress.failures).toBe(1);
      expect(matchOf(id)).toBeUndefined();
      expect(cursorOf(id)).toEqual({ reviewRequests: [] });
    }
    expect(row(mine).progress.checkError).toBeUndefined();
    expect(f.driver.promptTexts).toHaveLength(1);
    expectNoPrivateValues(
      ids.map((id) => watchStore.summary(id)),
      PRIVATE,
    );

    teamFieldsRefused = () => false;
    teamTypes = true;
    const first = matchOf(mine)!.id;
    await next(ids);
    expect(docs).toEqual(["full:null"]);
    expect(calls).toEqual(["/user", SCAN, TEAMS, "/user", "/user"]);
    expect(matchOf(mine)!.id).toBe(first);
    expect(matchOf(teams)).toMatchObject({
      count: 2,
      reviewRequests: ref("teams", [5, 6]),
    });
    expect(matchOf(both)).toMatchObject({
      count: 3,
      reviewRequests: ref("both", [2, 5, 6]),
    });
    expect(row(teams).progress.checkError).toBeUndefined();
  });

  it("a refusal on a later page re-reads only that page without Team fields: one extra call, Me from every page, no team read", async () => {
    const s = plainSession();
    const mine = requestWatch(s, "me");
    const both = requestWatch(s, "both");
    pulls = Array.from({ length: 250 }, (_, i) => {
      const number = i + 1;
      return {
        number,
        requests:
          number === 2 || number === 150 || number === 220
            ? [me(`RR_${number}`)]
            : number === 5 || number === 160
              ? [team(`RR_${number}`)]
              : [],
      };
    });
    teamFieldsRefused = (after) => after === "c1";
    await tick();
    expect(docs).toEqual(["full:null", "full:c1", "direct:c1", "direct:c2"]);
    expect(calls).not.toContain(TEAMS);
    expect(matchOf(mine)).toMatchObject({
      reviewRequests: ref("me", [2, 150, 220]),
    });
    expect(row(both).progress.checkError).toBe(TEAM_DETAIL);
    expect(matchOf(both)).toBeUndefined();
  });

  it("with no Me Watch a refusal stops at once: no team-free re-read, no team read", async () => {
    const s = plainSession();
    const teams = requestWatch(s, "teams");
    pulls = ORACLE();
    withoutTeamAccess();
    await tick();
    expect(docs).toEqual(["full:null"]);
    expect(calls).toEqual(["/user", SCAN]);
    expect(row(teams).progress.checkError).toBe(TEAM_DETAIL);
  });

  it("a Me Watch alone reads only the team-free document, even with Team access", async () => {
    const s = plainSession();
    const mine = requestWatch(s, "me");
    pulls = ORACLE();
    await tick();
    expect(docs).toEqual(["direct:null"]);
    expect(matchOf(mine)).toMatchObject({ reviewRequests: ref("me", [2, 6]) });
  });

  it("a failed team-free re-read fails Me with its own reason; the team Watch keeps the team reason, failed once", async () => {
    const s = plainSession();
    const mine = requestWatch(s, "me");
    const teams = requestWatch(s, "teams");
    pulls = ORACLE();
    withoutTeamAccess();
    override = (path) =>
      path === SCAN && docs.at(-1)?.startsWith("direct:")
        ? new Response("{}", { status: 502 })
        : undefined;
    await tick();
    expect(docs).toEqual(["full:null", "direct:null"]);
    expect(row(mine).progress.checkError).toBe(
      new WatchGithubError("failed").message,
    );
    expect(row(teams).progress.checkError).toBe(TEAM_DETAIL);
    expect(row(teams).progress.failures).toBe(1);
  });

  it("a reviewer hidden on a page with Team fields fails the team choice and reads on without them; Me commits and no team is read", async () => {
    const s = plainSession();
    const mine = requestWatch(s, "me");
    const teams = requestWatch(s, "teams");
    pulls = Array.from({ length: 150 }, (_, i) => ({
      number: i + 1,
      requests:
        i + 1 === 2
          ? [me("RR_2")]
          : i + 1 === 9
            ? [team("RR_9")]
            : i + 1 === 120
              ? [me("RR_120")]
              : [],
    }));
    hidden = new Set(["RR_9"]);
    await tick();
    expect(docs).toEqual(["full:null", "direct:c1"]);
    expect(calls).not.toContain(TEAMS);
    expect(matchOf(mine)).toMatchObject({
      reviewRequests: ref("me", [2, 120]),
    });
    expect(row(teams).progress.checkError).toBe(TEAM_DETAIL);
    expect(cursorOf(teams)).toEqual({ reviewRequests: [] });
  });

  it("a counted request GitHub then hides stays counted, without a match, per Watch and through restarts; a second Watch counts it only once seen", async () => {
    const f = fixture();
    pulls = [{ number: 3, requests: [me("RR_X")] }];
    withoutTeamAccess();
    const a = requestWatch(f.id, "me");
    await tick();
    await until(() => !owed(a));
    expect(matchOf(a)).toMatchObject({ reviewRequests: ref("me", [3]) });
    const firstA = matchOf(a)!.id;

    hidden = new Set(["RR_X"]);
    await next([a]);
    expect(matchOf(a)!.id).toBe(firstA);
    expect(cursorOf(a)).toEqual({
      reviewRequests: [{ number: 3, requestIds: ["RR_X"] }],
    });
    const b = requestWatch(f.id, "me");
    // A fresh poller each tick: nothing survives in memory between checks.
    await next([a, b]);
    expect(cursorOf(a)).toEqual({
      reviewRequests: [{ number: 3, requestIds: ["RR_X"] }],
    });
    expect(cursorOf(b)).toEqual({ reviewRequests: [] });
    expect(matchOf(b)).toBeUndefined();

    hidden = new Set();
    await next([a, b]);
    expect(matchOf(a)!.id).toBe(firstA);
    expect(matchOf(b)).toMatchObject({ reviewRequests: ref("me", [3]) });
    expect(promptFor(f.driver.promptTexts, "Review for me.")).toHaveLength(2);

    // A new visible request beside the hidden one counts.
    hidden = new Set(["RR_X"]);
    pulls = [{ number: 3, requests: [me("RR_X"), me("RR_Y")] }];
    await next([a, b]);
    expect(matchOf(a)!.id).not.toBe(firstA);
    expect(matchOf(a)).toMatchObject({
      count: 1,
      reviewRequests: ref("me", [3]),
    });
    expect(cursorOf(a)).toEqual({
      reviewRequests: [{ number: 3, requestIds: ["RR_X", "RR_Y"] }],
    });

    // Seen gone, then back: it counts again.
    const beforeGone = matchOf(a)!.id;
    hidden = new Set();
    pulls = [{ number: 3, requests: [me("RR_Y")] }];
    await next([a, b]);
    expect(cursorOf(a)).toEqual({
      reviewRequests: [{ number: 3, requestIds: ["RR_Y"] }],
    });
    expect(matchOf(a)!.id).toBe(beforeGone);
    pulls = [{ number: 3, requests: [me("RR_X"), me("RR_Y")] }];
    await next([a, b]);
    expect(matchOf(a)!.id).not.toBe(beforeGone);
    expect(f.errors).toEqual([]);
  });

  it("a hidden request that moved to another pull request fails the Watch and keeps its set; a visible non-match clears it", async () => {
    const s = plainSession();
    const id = requestWatch(s, "me", {
      reviewRequests: [{ number: 3, requestIds: ["RR_X"] }],
    });
    pulls = [{ number: 4, requests: [me("RR_X")] }];
    hidden = new Set(["RR_X"]);
    await tick();
    expect(row(id).progress.checkError).toBe(
      new WatchGithubError("reviewRequestEvidence").message,
    );
    expect(cursorOf(id)).toEqual({
      reviewRequests: [{ number: 3, requestIds: ["RR_X"] }],
    });
    hidden = new Set();
    pulls = [{ number: 3, requests: [["RR_X", { type: "User", id: 7 }]] }];
    await next([id]);
    expect(cursorOf(id)).toEqual({ reviewRequests: [] });
    expect(matchOf(id)).toBeUndefined();
  });

  it("the step keeps only saved IDs hidden on the same pull request, sorted and unique, within the 1,000 cap; a relocation fails; creation starts empty", () => {
    const saved = {
      reviewRequests: [
        { number: 3, requestIds: ["RR_b", "RR_gone"] },
        { number: 8, requestIds: ["RR_h"] },
      ],
    };
    const hiddenIds = new Map([
      ["RR_b", 3],
      ["RR_h", 8],
      ["RR_new", 9],
    ]);
    const step = githubReviewRequestStep(
      defs("me"),
      saved,
      [{ number: 3, requestIds: ["RR_c", "RR_a"] }],
      false,
      hiddenIds,
    );
    expect(step).toEqual({
      cursor: {
        reviewRequests: [
          { number: 3, requestIds: ["RR_a", "RR_b", "RR_c"] },
          { number: 8, requestIds: ["RR_h"] },
        ],
      },
      match: {
        count: 1,
        reviewRequests: ref("me", [3]),
      },
    });
    expect(
      githubReviewRequestStep(defs("me"), saved, [], false, hiddenIds),
    ).toEqual({
      cursor: {
        reviewRequests: [
          { number: 3, requestIds: ["RR_b"] },
          { number: 8, requestIds: ["RR_h"] },
        ],
      },
    });
    expect(
      githubReviewRequestStep(
        defs("me"),
        saved,
        [],
        false,
        new Map([["RR_h", 9]]),
      ),
    ).toEqual({ error: "reviewRequestEvidence" });
    const retained = Array.from({ length: 999 }, (_, i) => `RR_${1000 + i}`);
    const full = { reviewRequests: [{ number: 1, requestIds: retained }] };
    const allHidden = new Map(retained.map((id) => [id, 1]));
    expect(
      githubReviewRequestStep(
        defs("me"),
        full,
        [{ number: 2, requestIds: ["RR_a"] }],
        false,
        allHidden,
      ),
    ).toMatchObject({ match: { count: 1 } });
    expect(
      githubReviewRequestStep(
        defs("me"),
        full,
        [{ number: 2, requestIds: ["RR_a", "RR_b"] }],
        false,
        allHidden,
      ),
    ).toEqual({ error: "reviewRequestTracked" });
    expect(
      githubReviewRequestStep(
        defs("me"),
        { reviewRequests: [] },
        [],
        true,
        hiddenIds,
      ),
    ).toEqual({ cursor: { reviewRequests: [] } });
  });
});

describe("damaged saved records stay alone and as stored", () => {
  it.each<
    [string, (d: Record<string, unknown>, p: Record<string, unknown>) => void]
  >([
    [
      "a cursor with a duplicate request ID",
      (_d, p) =>
        void (p.cursor = {
          reviewRequests: [
            { number: 1, requestIds: ["RR_x"] },
            { number: 2, requestIds: ["RR_x"] },
          ],
        }),
    ],
    [
      "a cursor out of order",
      (_d, p) =>
        void (p.cursor = {
          reviewRequests: [
            { number: 2, requestIds: ["RR_b"] },
            { number: 1, requestIds: ["RR_a"] },
          ],
        }),
    ],
    [
      "an unknown recipient",
      (d) =>
        void ((d.source as Record<string, unknown>).recipient = "everyone"),
    ],
    ["a missing repository pin", (d) => void delete d.repositoryNodeId],
  ])(
    "%s defers only that Watch before any read, keeping it as stored; a healthy sibling is read",
    async (_name, damage) => {
      const s = plainSession();
      const bad = requestWatch(s, "teams");
      const healthy = requestWatch(s, "me");
      rewrite(bad, damage);
      const stored = rawOf(bad);
      pulls = [{ number: 2, requests: [me("RR_2a")] }];
      await tick();
      expect(scans()).toHaveLength(1);
      // The healthy Me row needs no team read.
      expect(calls).not.toContain(TEAMS);
      expect(rawOf(bad)).toEqual(stored);
      expect(row(bad).nextCheckAtMs).toBeGreaterThanOrEqual(now + HOUR);
      expect(watchStore.summary(bad)?.checkError).toBe(UNREADABLE_TEXT);
      expect(watchStore.summary(bad)?.source.kind).toBe("githubReviewRequest");
      expect(matchOf(healthy)).toMatchObject({
        reviewRequests: ref("me", [2]),
      });
      expectNoPrivateValues(
        [watchStore.summary(bad), watchStore.detail(bad), watchStore.list()],
        PRIVATE,
      );
    },
  );

  it("progress JSON that doesn't parse keeps the genuine repository and is never read", async () => {
    const bad = requestWatch(plainSession());
    getDb()
      .prepare("UPDATE session_watches SET progress_json = ? WHERE id = ?")
      .run("{", bad);
    await tick();
    expect(calls).toEqual([]);
    expect(watchStore.summary(bad)).toMatchObject({
      source: { kind: "githubReviewRequest", repo: "acme/web" },
      checkError: UNREADABLE_TEXT,
    });
  });

  it("review request evidence on another kind's record only ever refuses: it is never read for or delivered", async () => {
    const s = plainSession();
    const definition: GithubIssueCommentWatchDefinition = {
      name: "Issue comments",
      source: {
        kind: "githubIssueComment",
        repo: "acme/web",
        number: 31,
        authors: "all",
        start: { kind: "now" },
      },
      reaction: { kind: "promptSession", prompt: "Answer." },
      frequency: "continuous",
      authority: { route: "local-pat", accountId: 42, login: "octo" },
      issueNodeId: "I_kwDOIssue31",
    };
    const id = watchStore.createGithub(
      s,
      definition,
      { issueCommentIds: [] },
      now,
      now,
    );
    rewrite(id, (_d, p) => {
      p.cursor = { reviewRequests: [] };
    });
    const stored = rawOf(id);
    await tick();
    expect(calls).toEqual([]);
    expect(rawOf(id)).toEqual(stored);
    expect(row(id).nextCheckAtMs).toBeGreaterThanOrEqual(now + HOUR);
  });

  it("an owed batch naming a pull request the set doesn't hold is never delivered or settled", async () => {
    const f = fixture();
    const id = requestWatch(f.id);
    sessionStore.setArchived(f.id, true);
    pulls = [{ number: 2, requests: [me("RR_2a")] }];
    await tick();
    expect(owed(id)).toBe(true);
    rewrite(id, (_d, p) => {
      (
        p.lastMatch as { reviewRequests: { numbers: number[] } }
      ).reviewRequests.numbers = [3];
    });
    const stored = rawOf(id);
    sessionStore.setArchived(f.id, false);
    calls = [];
    await f.scheduler.wake(f.id);
    expect(calls).toEqual([]);
    expect(f.driver.promptTexts).toHaveLength(0);
    expect(rawOf(id)).toEqual(stored);
  });
});

/**
 * A Watch as a create saves it: `held` is its set, one request each, and
 * `owedNumbers` the match owed beside it, written in the same instant.
 */
function owedWatch(
  sessionId: string,
  held: number[],
  owedNumbers: number[],
  options: { frequency?: "once" | "continuous"; current?: boolean } = {},
): string {
  const definition: GithubReviewRequestWatchDefinition = {
    name: "Owed review requests",
    source: {
      kind: "githubReviewRequest",
      repo: "acme/web",
      recipient: "me",
      start: { kind: "includeCurrent" },
    },
    reaction: { kind: "promptSession", prompt: "Review for me." },
    frequency: options.frequency ?? "continuous",
    authority: { route: "local-pat", accountId: 42, login: "octo" },
    repositoryNodeId: REPO_ID,
  };
  return watchStore.createGithub(
    sessionId,
    definition,
    {
      reviewRequests: held.map((number) => ({
        number,
        requestIds: [`RR_${number}a`],
      })),
    },
    now,
    now + GITHUB_WATCH_INTERVAL_MS,
    {
      id: randomUUID(),
      matchedAtMs: now,
      count: owedNumbers.length,
      reviewRequests: ref("me", owedNumbers, options.current ?? true),
    },
  );
}

describe("an owed match keeps the facts its writer saved", () => {
  const CONTRADICTIONS: Array<
    [string, () => [string, (p: Record<string, unknown>) => void]]
  > = [
    [
      "no check time",
      () => [
        owedWatch(plainSession(), [2, 6], [2, 6]),
        (p) => void delete p.lastCheckedAtMs,
      ],
    ],
    [
      "a check time other than its match time",
      () => [
        owedWatch(plainSession(), [2, 6], [2, 6]),
        (p) => void (p.lastCheckedAtMs = now - 1),
      ],
    ],
    [
      "a Continuous creation match missing a pull request its set holds",
      () => [
        owedWatch(plainSession(), [2, 6], [2, 6]),
        (p) => {
          const match = p.lastMatch as Record<string, unknown>;
          match.count = 1;
          (match.reviewRequests as { numbers: number[] }).numbers = [6];
        },
      ],
    ],
    [
      "a Once creation match that isn't its set's lowest pull request",
      () => [
        owedWatch(plainSession(), [2, 6], [2], { frequency: "once" }),
        (p) =>
          void (
            (p.lastMatch as Record<string, unknown>).reviewRequests as {
              numbers: number[];
            }
          ).numbers.splice(0, 1, 6),
      ],
    ],
  ];

  it.each(CONTRADICTIONS)(
    "%s is never delivered, recovered, settled, edited or shown as owed",
    async (_name, make) => {
      const f = fixture();
      const [created, contradict] = make();
      rewrite(created, (_d, p) => contradict(p));
      const pending = rawOf(created);
      const recorded = history(created);
      // Contradictory match evidence shows that kind's fixed text, in place
      // of the owed delivery's status too, as for an issue comment Watch.
      const evidence = new WatchGithubError("evidence").message;
      expect(watchStore.summary(created)).toMatchObject({
        checkError: evidence,
        delivery: { state: "pending", detail: evidence },
      });
      await expect(
        changeWatch(
          {
            kind: "update",
            id: created,
            version: row(created).version,
            edit: { name: "Renamed" },
          },
          () => true,
        ),
      ).rejects.toThrow();
      expect(rawOf(created)).toEqual(pending);
      // Moved into the fixture's session, whose runtime would deliver it.
      getDb()
        .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
        .run(f.id, created);
      calls = [];
      await f.scheduler.wake(f.id);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toHaveLength(0);
      expect(rawOf(created)).toEqual(pending);
      // The same contradiction caught mid-delivery by a crash.
      rewrite(created, (_d, p) => {
        p.delivery = { state: "delivering", atMs: now };
      });
      const delivering = rawOf(created);
      closeDb();
      recoverWatchDeliveries();
      await f.scheduler.wake(f.id);
      expect(calls).toEqual([]);
      expect(f.driver.promptTexts).toHaveLength(0);
      expect(rawOf(created)).toEqual(delivering);
      expect(history(created)).toEqual(recorded);
    },
  );

  it.each<[string, () => string]>([
    [
      "a later check's subset of its set",
      () => {
        const id = owedWatch(plainSession(), [2, 6], [6], { current: false });
        rewrite(id, (_d, p) => {
          (p.lastMatch as Record<string, unknown>).count = 1;
        });
        return id;
      },
    ],
    [
      "a Once creation match of its set's lowest pull request",
      () => owedWatch(plainSession(), [2, 6], [2], { frequency: "once" }),
    ],
    [
      "a match whose delivery was retried later",
      () => {
        // Matched a minute ago; its retry, half a minute ago, is due.
        now -= 60_000;
        const id = owedWatch(plainSession(), [2, 6], [2, 6]);
        rewrite(id, (_d, p) => {
          p.delivery = { state: "pending", atMs: now + 30_000 };
          p.deliveryRetryAtMs = now + 30_000;
        });
        return id;
      },
    ],
  ])("control: %s is delivered once", async (_name, make) => {
    const f = fixture();
    const id = make();
    getDb()
      .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
      .run(f.id, id);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(f.driver.promptTexts).toHaveLength(1);
  });
});

describe("a delivery is built only from the Watch it was chosen for", () => {
  it.each<[string, (d: Record<string, unknown>) => void]>([
    [
      "its account",
      (d) =>
        void (d.authority = {
          route: "local-pat",
          accountId: 43,
          login: "other",
        }),
    ],
    ["its repository pin", (d) => void (d.repositoryNodeId = "R_kgDOOther")],
    [
      "its prompt",
      (d) => void (d.reaction = { kind: "promptSession", prompt: "Other." }),
    ],
  ])(
    "%s replaced during the account proof, at the same generation and batch, prompts nothing from the proof that began before it",
    async (_name, replace) => {
      const f = fixture();
      const id = requestWatch(f.id);
      sessionStore.setArchived(f.id, true);
      pulls = [{ number: 2, requests: [me("RR_2a")] }];
      await tick();
      const { generation } = row(id);
      const batch = matchOf(id)!.id;
      sessionStore.setArchived(f.id, false);
      calls = [];
      let proofs = 0;
      override = (path) => {
        if (path !== "/user") return undefined;
        proofs += 1;
        if (proofs === 1) {
          rewrite(id, (d) => replace(d));
          return undefined;
        }
        // Any later attempt is held, so only the first proof could prompt.
        return new Response("{}", {
          status: 429,
          headers: { "retry-after": "600" },
        });
      };
      await f.scheduler.wake(f.id);
      await until(() => calls.length > 0);
      await f.scheduler.wake(f.id);
      expect(f.driver.promptTexts).toHaveLength(0);
      expect(row(id).generation).toBe(generation);
      expect(matchOf(id)!.id).toBe(batch);
      expect(row(id).progress.delivery?.state).toBe("pending");
    },
  );

  it("control: a login renamed on the same account delivers", async () => {
    const f = fixture();
    const id = requestWatch(f.id);
    sessionStore.setArchived(f.id, true);
    pulls = [{ number: 2, requests: [me("RR_2a")] }];
    await tick();
    sessionStore.setArchived(f.id, false);
    user = { id: 42, login: "Renamed" };
    calls = [];
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    expect(calls).toEqual(["/user"]);
  });
});

describe("the delivery context names every pull request once", () => {
  it("a 1,000 pull request match lists each number compactly, with no per-pull-request link, and its origin keeps them all", async () => {
    const f = fixture();
    const numbers = Array.from({ length: 1_000 }, (_, index) => index + 1);
    const id = owedWatch(plainSession(), numbers, numbers);
    getDb()
      .prepare("UPDATE session_watches SET session_id = ? WHERE id = ?")
      .run(f.id, id);
    await f.scheduler.wake(f.id);
    await until(() => row(id).progress.delivery?.state === "delivered");
    const [text] = f.driver.promptTexts;
    expect(text).toContain(`"pullRequests":[${numbers.join(",")}]`);
    expect(text).toContain('"totalMatches":1000');
    expect(text).toContain('"alreadyPendingWhenWatchCreated":true');
    expect(text).toContain('"repo":"acme/web"');
    expect(text).toContain('"recipient":"me"');
    expect(text).toContain("untrusted external data");
    expect(text).not.toContain("/pull/");
    expect(text!.endsWith("Review for me.")).toBe(true);
    const origin = userEntries(f.id).at(-1)!.origin as {
      reviewRequests: GithubReviewRequestEventRef;
      count: number;
    };
    expect(origin.reviewRequests.numbers).toEqual(numbers);
    expect(origin.count).toBe(1_000);
  });
});

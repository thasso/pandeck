/**
 * A GitHub token without `read:org` may read no field of a `Team` — and GitHub
 * refuses the WHOLE query that selects one. The open list, the rechecks and
 * the conversation must still answer, reporting team requests as unknown
 * (never "no team"), remember the refusal per token, and leave a token WITH
 * the scope reading exactly as before.
 */
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { GithubTokenConfig } from "./githubClient.ts";
import { getGithubToolConfig } from "./githubSettings.ts";
vi.mock("./githubSettings.ts", async (importActual) => ({
  ...(await importActual<typeof import("./githubSettings.ts")>()),
  getGithubToolConfig: vi.fn(),
}));
import {
  hostingProviderFor,
  resetGithubOpenPullAnnotationsForTests,
} from "./gitHosting.ts";
import { GithubGraphqlError, GithubHttpError } from "./githubClient.ts";
import { pullRequestProviderFailureReason } from "./gitHostingFailureReason.ts";

const ref = { owner: "acme", repo: "repo" };
const config: GithubTokenConfig = {
  token: "secret-token-value",
  apiBaseUrl: "https://api.github.com",
};
const originalFetch = globalThis.fetch;

function githubProvider(token = config) {
  vi.mocked(getGithubToolConfig).mockReturnValue(token);
  return hostingProviderFor({ service: "github", ...ref });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetGithubOpenPullAnnotationsForTests();
  vi.useRealTimers();
});

/** GitHub's refusal of one Team field, verbatim in shape. */
const refusal = (field: string) =>
  `Your token has not been granted the required scopes to execute this query. The '${field}' field requires one of the following scopes: ['read:org', 'read:discussion'], but your token has only been granted the: ['notifications', 'read:packages', 'repo', 'workflow'] scopes. Please modify your token's scopes at: https://github.com/settings/tokens.`;

const REFUSED = {
  errors: [
    { type: "INSUFFICIENT_SCOPES", message: refusal("slug") },
    { type: "INSUFFICIENT_SCOPES", message: refusal("combinedSlug") },
  ],
};

interface Call {
  path: string;
  query: string;
  token: string | null;
}

/**
 * Stub GitHub: `/user/teams` answers `acme/core`; GraphQL answers `graphql`
 * with the query, or GitHub's refusal when `refuseTeams` and the query
 * selects a Team field.
 */
function stubGithub(
  graphql: (query: string) => unknown,
  refuseTeams = true,
  /** `/user/teams`'s answer; `null` = it fails (403). */
  myTeams: Array<Record<string, unknown>> | null = [
    { slug: "core", organization: { login: "acme" } },
  ],
): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const path = new URL(String(input)).pathname;
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { query?: string })
        : {};
    const headers = new Headers(init?.headers);
    calls.push({
      path,
      query: body.query ?? "",
      token: headers.get("authorization"),
    });
    if (path === "/user/teams" && myTeams === null)
      return new Response("{}", { status: 403 });
    if (path.endsWith("/requested_reviewers"))
      return Response.json({ users: [], teams: [] });
    const answer =
      path === "/user/teams"
        ? myTeams
        : refuseTeams && /on Team/.test(body.query ?? "")
          ? REFUSED
          : graphql(body.query ?? "");
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

const graphqlCalls = (calls: Call[]) =>
  calls.filter((call) => call.path === "/graphql");

function pullNode(
  number: number,
  reviewers: Array<Record<string, unknown> | null>,
): Record<string, unknown> {
  return {
    number,
    title: `pull ${number}`,
    url: `https://github.com/acme/repo/pull/${number}`,
    headRefName: `feature-${number}`,
    headRefOid: String(number).repeat(40).slice(0, 40),
    baseRefName: "main",
    author: { login: "someone" },
    assignees: { nodes: [] },
    reviewRequests: {
      totalCount: reviewers.length,
      nodes: reviewers.map((requestedReviewer) => ({ requestedReviewer })),
    },
    latestOpinionatedReviews: { totalCount: 0, nodes: [] },
    viewerLatestReview: null,
    latestReviews: { totalCount: 0, nodes: [] },
    commits: { nodes: [] },
  };
}

/** #1 asks a team (unnamed without the scope), #2 asks you, #3 asks no one. */
function openList(teamsNamed: boolean) {
  return {
    data: {
      viewer: { login: "me" },
      repository: {
        pullRequests: {
          nodes: [
            pullNode(1, [
              teamsNamed
                ? {
                    __typename: "Team",
                    slug: "core",
                    combinedSlug: "acme/core",
                  }
                : // What GitHub really answers for a team request when
                  // the query selects no Team field: a null reviewer.
                  null,
            ]),
            pullNode(2, [{ __typename: "User", login: "me" }]),
            pullNode(3, []),
          ],
        },
      },
    },
  };
}

test("without read:org the open list still answers, team requests unknown", async () => {
  const calls = stubGithub(() => openList(false));
  const provider = githubProvider();

  const pulls = await provider.listOpenPullRequests();

  const queries = graphqlCalls(calls).map((call) => call.query);
  assert.equal(queries.length, 2);
  assert.match(queries[0]!, /on Team \{ slug combinedSlug \}/);
  assert.doesNotMatch(queries[1]!, /on Team/);
  assert.deepEqual(
    pulls?.map((pull) => [pull.number, pull.reviewRequested]),
    [
      [1, false],
      [2, true],
      [3, false],
    ],
  );
  // A team was asked but not named: unknown, NOT "none of yours".
  assert.equal("teamReviewRequests" in pulls![0]!, false);
  // No team request at all is still known to be none.
  assert.deepEqual(pulls![1]!.teamReviewRequests, []);
  assert.deepEqual(pulls![2]!.teamReviewRequests, []);
  assert.match(provider.openListLimitation!() ?? "", /read:org/);
});

test("the refusal is remembered per token, then asked again after an hour", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-01T00:00:00Z") });
  const calls = stubGithub(() => openList(false));
  await githubProvider().listOpenPullRequests();
  assert.equal(graphqlCalls(calls).length, 2);

  // Remembered: the next list asks the team-free query only.
  calls.length = 0;
  await githubProvider().listOpenPullRequests();
  assert.deepEqual(
    graphqlCalls(calls).map((call) => /on Team/.test(call.query)),
    [false],
  );

  // Another token is not this one: it asks with the Team fields.
  const other = { ...config, token: "other-token" };
  const otherCalls = stubGithub(() => openList(true), false);
  const pulls = await githubProvider(other).listOpenPullRequests();
  assert.deepEqual(
    graphqlCalls(otherCalls).map((call) => /on Team/.test(call.query)),
    [true],
  );
  assert.deepEqual(pulls![0]!.teamReviewRequests, ["core"]);
  assert.equal(githubProvider(other).openListLimitation!(), undefined);

  // An hour on, the first token (now granted the scope) is asked again.
  vi.setSystemTime(Date.parse("2026-12-01T01:00:01Z"));
  const healed = stubGithub(() => openList(true), false);
  const provider = githubProvider();
  assert.equal(provider.openListLimitation!(), undefined);
  const again = await provider.listOpenPullRequests();
  assert.deepEqual(
    graphqlCalls(healed).map((call) => /on Team/.test(call.query)),
    [true],
  );
  assert.deepEqual(again![0]!.teamReviewRequests, ["core"]);
});

test("with read:org the list reads teams in one query, as before", async () => {
  const calls = stubGithub(() => openList(true), false);
  const provider = githubProvider();

  const pulls = await provider.listOpenPullRequests();

  assert.equal(graphqlCalls(calls).length, 1);
  assert.deepEqual(pulls![0]!.teamReviewRequests, ["core"]);
  assert.equal(provider.openListLimitation!(), undefined);
});

test("rechecks without read:org answer from the team-free query", async () => {
  const calls = stubGithub((query) => ({
    data: {
      viewer: { login: "me" },
      repository: Object.fromEntries(
        [4, 5]
          .filter((number) => query.includes(`pr${number}:`))
          .map((number) => [
            `pr${number}`,
            {
              state: number === 4 ? "OPEN" : "MERGED",
              ...pullNode(number, [null]),
            },
          ]),
      ),
    },
  }));

  const answers = await githubProvider().readPullRequests!([4, 5]);

  assert.deepEqual(
    [...answers].map(([number, recheck]) => [number, recheck.state]),
    [
      [4, "open"],
      [5, "merged"],
    ],
  );
  assert.equal("teamReviewRequests" in answers.get(4)!.pull, false);
  // One refused batch, one team-free batch: no per-number fallback.
  assert.deepEqual(
    graphqlCalls(calls).map((call) => /on Team/.test(call.query)),
    [true, false],
  );
});

test("the conversation without read:org counts the teams it cannot name", async () => {
  const calls = stubGithub(() => ({
    data: {
      repository: {
        pullRequest: {
          body: "",
          reviewRequests: {
            nodes: [
              { requestedReviewer: { __typename: "User", login: "ada" } },
              { requestedReviewer: null },
              { requestedReviewer: { __typename: "Team" } },
            ],
          },
          comments: { totalCount: 0, nodes: [] },
          reviews: { totalCount: 0, nodes: [] },
          reviewThreads: { totalCount: 0, nodes: [] },
        },
      },
    },
  }));

  const conversation = await githubProvider().pullRequestConversation!(7);

  assert.deepEqual(conversation.requestedReviewers, {
    users: ["ada"],
    teams: [],
    unnamedReviewers: 2,
  });
  assert.equal(graphqlCalls(calls).length, 2);
});

test("a refusal mixed with another error is not retried without teams", async () => {
  const calls = stubGithub(
    () => ({
      errors: [
        { message: refusal("slug") },
        { message: "Something else went wrong" },
      ],
    }),
    false,
  );

  await assert.rejects(
    githubProvider().listOpenPullRequests(),
    GithubGraphqlError,
  );
  assert.equal(graphqlCalls(calls).length, 1);
});

test("without read:org, a user in no team is proven unasked and sees no note", async () => {
  stubGithub(() => openList(false), true, []);
  const provider = githubProvider();

  const pulls = await provider.listOpenPullRequests();

  assert.deepEqual(pulls![0]!.teamReviewRequests, []);
  assert.equal(provider.openListLimitation!(), undefined);
});

test("no team request is proven only by a complete, typed connection", async () => {
  // Membership unreadable, but a complete answer with no team needs none.
  stubGithub(() => openList(true), false, null);
  const unread = await githubProvider().listOpenPullRequests();
  assert.deepEqual(unread![1]!.teamReviewRequests, []);
  assert.equal("teamReviewRequests" in unread![0]!, false);

  // A partial page, or an untyped reviewer, proves nothing.
  resetGithubOpenPullAnnotationsForTests();
  const partial = pullNode(4, [{ __typename: "User", login: "ada" }]);
  (partial.reviewRequests as { totalCount: number }).totalCount = 101;
  const untyped = pullNode(5, []);
  (untyped.reviewRequests as { nodes: unknown[] }).nodes = [
    { requestedReviewer: null },
  ];
  (untyped.reviewRequests as { totalCount: number }).totalCount = 1;
  stubGithub(
    () => ({
      data: {
        viewer: { login: "me" },
        repository: { pullRequests: { nodes: [partial, untyped] } },
      },
    }),
    false,
  );
  const pulls = await githubProvider().listOpenPullRequests();
  assert.equal("teamReviewRequests" in pulls![0]!, false);
  assert.equal("teamReviewRequests" in pulls![1]!, false);
});

test("the note comes from the list's own answer, not the remembered refusal", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-12-01T00:00:00Z") });
  stubGithub(() => openList(false));
  const provider = githubProvider();
  await provider.listOpenPullRequests();
  assert.match(provider.openListLimitation!() ?? "", /read:org/);

  // The memory expires; until this provider lists again, its note still
  // describes the answer it served.
  vi.setSystemTime(Date.parse("2026-12-01T01:00:01Z"));
  assert.match(provider.openListLimitation!() ?? "", /read:org/);
  // A list whose answer hides no team carries no note, refusal or not.
  stubGithub(() => ({
    data: {
      viewer: { login: "me" },
      repository: { pullRequests: { nodes: [pullNode(3, [])] } },
    },
  }));
  await provider.listOpenPullRequests();
  assert.equal(provider.openListLimitation!(), undefined);
});

test("a refusal beside an error with no text, or past the bounds, is not retried", async () => {
  for (const errors of [
    [{ message: refusal("slug") }, { type: "SOMETHING_ELSE" }],
    Array.from({ length: 33 }, () => ({ message: refusal("slug") })),
  ]) {
    resetGithubOpenPullAnnotationsForTests();
    const calls = stubGithub(() => ({ errors }), false);
    await assert.rejects(
      githubProvider().listOpenPullRequests(),
      GithubGraphqlError,
    );
    assert.equal(graphqlCalls(calls).length, 1);
  }
});

/* ------------------------------ failure reasons ---------------------------- */

test("failure reasons are fixed sentences, never provider text", () => {
  const scope = new GithubGraphqlError(
    "GitHub GraphQL query failed: …",
    [
      `Your token has not been granted the required scopes to execute this query. The 'login' field requires one of the following scopes: ['read:org'], but your token has only been granted the: ['repo'] scopes.`,
    ],
    { complete: true },
  );
  assert.equal(
    pullRequestProviderFailureReason(scope),
    "The GitHub token lacks the read:org scope.",
  );
  assert.match(
    pullRequestProviderFailureReason(
      new GithubHttpError(401, "GitHub 401: Bad credentials"),
    ),
    /rejected the token/,
  );
  assert.match(
    pullRequestProviderFailureReason(
      new GithubHttpError(
        403,
        "GitHub 403",
        '{"message":"Resource protected by organization SAML enforcement."}',
      ),
    ),
    /single sign-on/,
  );
  assert.match(
    pullRequestProviderFailureReason(
      new GithubHttpError(403, "GitHub 403", undefined, undefined, true),
    ),
    /rate limit/,
  );
  // A scope that is not one of GitHub's is not echoed, however it looks.
  assert.equal(
    pullRequestProviderFailureReason(
      new GithubGraphqlError(
        "x",
        [
          "Your token has not been granted the required scopes to execute this query. The 'x' field requires one of the following scopes: ['secret:abc'], but",
        ],
        { complete: true },
      ),
    ),
    "The GitHub token lacks a scope this read needs.",
  );
  // An unrecognized failure names no upstream text, token or URL.
  const opaque = pullRequestProviderFailureReason(
    new Error("connect to secret-token-value@example failed"),
  );
  assert.equal(opaque, "The provider could not be read.");
  // A scope list that does not look like scope names is not echoed.
  assert.equal(
    pullRequestProviderFailureReason(
      new GithubGraphqlError("x", [
        "Your token has not been granted the required scopes to execute this query. The 'x' field requires one of the following scopes: ['<script>'], but",
      ]),
    ),
    "GitHub refused the pull request query.",
  );
});

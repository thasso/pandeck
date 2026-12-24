/**
 * `github.api`'s edge (Task-1448 plan v03 V1): the closed allowlist on
 * decoded segments with its query, body and GraphQL rules, and the call's
 * order, bounds, refusals and log lines, against the loopback GitHub fake
 * (`test/githubFake.ts`) and a stub vault. Every token, owner, repository,
 * branch and id here is fake; no token is shaped like a real GitHub one.
 */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { WorkerMethodError } from "../workerProtocol/connection.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import {
  DELETE_REF,
  MARK_READY,
  RESOLVE_REVIEW_THREAD,
  REVIEW_THREAD_OF,
  UNRESOLVE_REVIEW_THREAD,
  WATCH_USER,
} from "../githubGraphqlDocuments.ts";
import { REVIEW_THREAD_ORIGINALS } from "../githubThreadResolutionEvidence.ts";
import { PULL_REQUEST_COMMENTS } from "../githubPullRequestCommentEvidence.ts";
import { GITHUB_ISSUE_STATE } from "../githubIssueEvidence.ts";
import { GITHUB_ISSUE_COMMENTS } from "../githubIssueCommentEvidence.ts";
import {
  GITHUB_REVIEW_REQUESTS,
  GITHUB_REVIEW_REQUEST_REPOSITORY,
} from "../githubReviewRequestEvidence.ts";
import {
  githubJson,
  startGithubFake,
  type GithubFake,
  type GithubResponder,
} from "../test/githubFake.ts";
import {
  echoGrowth,
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "../test/credentialOracle.ts";
import {
  GITHUB_API_FAILURES,
  decodeGithubApiAnswer,
  decodeGithubApiRequest,
} from "./clientMethods.ts";
import {
  GITHUB_API_IDS,
  createGithubApi,
  matchGithubApi,
  type GithubApiLimits,
} from "./githubApi.ts";
import { encodeGithubPatRecord, githubPatKind } from "./githubPat.ts";
import { GATEWAY_REFUSAL_MARKER } from "./refusals.ts";
import { GATEWAY_VAULT_VERSION } from "./vaultMethods.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const TOKEN = "fake-user-token-0001";
const LOGIN = "fake-login";
const OWNER = "fake-owner";
const REPO = "fake-repo";
const BRANCH = "feature/fake-branch";
const OID = "0123456789abcdef0123456789abcdef01234567";
const UUID = "0a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d";
const NODE = "PR_fakeNode01";
const REPO_NODE = "R_fakeRepo01";
const SECRET_QUERY = "fake-query-text";
const THREAD = "PRRT_fakeThread01";
const LABEL = "fake-label";
const LOG_RE =
  /^github\.api: [a-zA-Z.]+ (\d{3}|[a-z_]+) \d+ms via (user|none)$/;

const view = (login = LOGIN, accessToken = TOKEN): IntegrationRecord => ({
  ok: true,
  credential: JSON.stringify({ kind: "github-oauth", login, accessToken }),
});

type Request = {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  ifNoneMatch?: string;
  tool?: string;
};

const payloadOf = (request: Request): Payload => ({ json: request });

/** The id `request` matches, `invalid` when its shape is refused. */
function idOf(request: Request): string | undefined {
  let decoded;
  try {
    decoded = decodeGithubApiRequest(payloadOf(request));
  } catch (err) {
    assert.ok(err instanceof WorkerMethodError);
    assert.equal(err.code, "invalid_params");
    return "invalid";
  }
  return matchGithubApi(decoded)?.id;
}

const repo = `/repos/${OWNER}/${REPO}`;
const gql = (query: string, variables: unknown = {}): Request => ({
  method: "POST",
  path: "/graphql",
  body: { query, variables },
});
const deleteRefInput = (update: Record<string, unknown> = {}) => ({
  input: {
    repositoryId: REPO_NODE,
    refUpdates: [
      {
        name: `refs/heads/${BRANCH}`,
        beforeOid: OID,
        afterOid: "0".repeat(40),
        force: true,
        ...update,
      },
    ],
  },
});

/** One request per allowlist id, each as gitHosting sends it. */
const ACCEPTED: [string, Request][] = [
  ["repo.get", { method: "GET", path: repo }],
  [
    "pulls.list",
    {
      method: "GET",
      path: `${repo}/pulls`,
      query: {
        state: "open",
        head: `${OWNER}:${BRANCH}`,
        per_page: "100",
        page: "20",
        sort: "created",
        direction: "desc",
      },
    },
  ],
  [
    "pulls.list",
    {
      method: "GET",
      path: `${repo}/pulls`,
      query: { state: "all", head: `${OWNER}:x`, sort: "updated" },
    },
  ],
  [
    "pulls.list",
    {
      method: "GET",
      path: `${repo}/pulls`,
      query: { state: "open", base: BRANCH, per_page: "10" },
    },
  ],
  [
    "pulls.create",
    {
      method: "POST",
      path: `${repo}/pulls`,
      body: { title: "t", body: "", head: BRANCH, base: "main", draft: true },
    },
  ],
  [
    "pulls.create",
    {
      method: "POST",
      path: `${repo}/pulls`,
      body: { title: "t", body: "b", head: BRANCH, base: "main" },
    },
  ],
  ["pulls.get", { method: "GET", path: `${repo}/pulls/12` }],
  [
    "pulls.update",
    { method: "PATCH", path: `${repo}/pulls/12`, body: { base: "main" } },
  ],
  [
    "pulls.update",
    { method: "PATCH", path: `${repo}/pulls/12`, body: { body: "text" } },
  ],
  [
    "pulls.update",
    { method: "PATCH", path: `${repo}/pulls/12`, body: { state: "closed" } },
  ],
  ...(["merge", "squash", "rebase"] as const).map(
    (merge_method): [string, Request] => [
      "pulls.merge",
      {
        method: "PUT",
        path: `${repo}/pulls/12/merge-async`,
        body: { merge_method, sha: OID, merge_action: "direct_merge" },
      },
    ],
  ),
  [
    "pulls.mergeStatus",
    { method: "GET", path: `${repo}/pulls/12/merge-async/${UUID}` },
  ],
  [
    "pulls.mergeStatus",
    {
      method: "GET",
      path: `${repo}/pulls/12/merge-async/${UUID.toUpperCase()}`,
    },
  ],
  [
    "pulls.reviewers",
    {
      method: "GET",
      path: `${repo}/pulls/12/requested_reviewers`,
      query: { per_page: "100", page: "10" },
    },
  ],
  [
    "pulls.reviews",
    {
      method: "GET",
      path: `${repo}/pulls/12/reviews`,
      query: { per_page: "100", page: "1" },
    },
  ],
  ["stacks.get", { method: "GET", path: `${repo}/stacks/3` }],
  [
    "checks.runs",
    {
      method: "GET",
      path: `${repo}/commits/${OID}/check-runs`,
      query: { per_page: "100" },
    },
  ],
  [
    "checks.status",
    {
      method: "GET",
      path: `${repo}/commits/${OID}/status`,
      query: { per_page: "100" },
    },
  ],
  [
    "refs.delete",
    {
      method: "DELETE",
      path: `${repo}/git/refs/heads/${BRANCH.split("/").map(encodeURIComponent).join("/")}`,
    },
  ],
  ["refs.delete", { method: "DELETE", path: `${repo}/git/refs/heads/a%2Bb` }],
  ["issues.get", { method: "GET", path: `${repo}/issues/7` }],
  [
    "issues.comment",
    { method: "POST", path: `${repo}/issues/7/comments`, body: { body: "c" } },
  ],
  [
    "user.teams",
    { method: "GET", path: "/user/teams", query: { per_page: "100" } },
  ],
  [
    "user.installations",
    {
      method: "GET",
      path: "/user/installations",
      query: { per_page: "100", page: "5" },
    },
  ],
  [
    "user.installationRepos",
    {
      method: "GET",
      path: "/user/installations/7001/repositories",
      query: { per_page: "100", page: "30" },
    },
  ],
  ...[
    "is:issue",
    "is:pr",
    "is:pull-request",
    "type:issue",
    "type:pr",
    "IS:PR",
  ].map((type): [string, Request] => [
    "search.issues",
    {
      method: "GET",
      path: "/search/issues",
      query: {
        q: `${SECRET_QUERY} repo:${OWNER}/${REPO} is:open ${type}`,
        sort: "updated",
        order: "desc",
        per_page: "10",
      },
    },
  ]),
  [
    "search.issues",
    {
      method: "GET",
      path: "/search/issues",
      query: { q: `is:pr ${"x".repeat(1018)}` },
    },
  ],
  [
    "graphql.query",
    gql(
      `query($owner: String!, $name: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { number reviewRequests(first: 100) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } } }
    }
  }
}`,
      { owner: OWNER, name: REPO },
    ),
  ],
  [
    "graphql.query",
    gql(
      `query($owner: String!, $name: String!, $b0: String!, $c0: GitObjectID!) { repository(owner: $owner, name: $name) { b0: pullRequests(headRefName: $b0, first: 20) { nodes { number } }
c0: object(oid: $c0) { ... on Commit { oid } } } }`,
      { owner: OWNER, name: REPO, b0: BRANCH, c0: OID },
    ),
  ],
  ["graphql.query", gql(`{ viewer { login } }`)],
  [
    "graphql.query",
    gql(`# mutation { deleteRepository }
query Named { r: repository(owner: "o", name: "n") { description(text: "mutation { x }") } }`),
  ],
  [
    "graphql.query",
    gql(
      `query { viewer { bio(x: """ a block "mutation" \\""" { organization } """) } }`,
    ),
  ],
  ["graphql.markReady", gql(MARK_READY, { id: NODE })],
  ["graphql.deleteRef", gql(DELETE_REF, deleteRefInput())],
  // Task-1450: Pandeck's GitHub write tools, as they send.
  ["user.get", { method: "GET", path: "/user" }],
  [
    "pulls.reviewCreate",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: {
        event: "COMMENT",
        body: "fake review",
        comments: [
          { path: "src/a.ts", line: 3, side: "RIGHT", body: "fake" },
          { path: "src/b.ts", line: 1, side: "LEFT", body: "fake" },
        ],
      },
    },
  ],
  [
    "pulls.reviewCreate",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: { event: "APPROVE" },
    },
  ],
  [
    "pulls.reviewCreate",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: {
        event: "REQUEST_CHANGES",
        body: "x",
        comments: Array.from({ length: 100 }, (_, i) => ({
          path: "a",
          line: i + 1,
          body: "c",
        })),
      },
    },
  ],
  [
    "pulls.commentReply",
    {
      method: "POST",
      path: `${repo}/pulls/12/comments/9001/replies`,
      body: { body: "fake reply" },
    },
  ],
  [
    "pulls.reviewersSet",
    {
      method: "POST",
      path: `${repo}/pulls/12/requested_reviewers`,
      body: { reviewers: ["fake-user"], team_reviewers: ["fake-team"] },
    },
  ],
  [
    "pulls.reviewersSet",
    {
      method: "DELETE",
      path: `${repo}/pulls/12/requested_reviewers`,
      body: { team_reviewers: ["fake-team"] },
    },
  ],
  [
    "pulls.reviewersSet",
    {
      method: "POST",
      path: `${repo}/pulls/12/requested_reviewers`,
      body: { reviewers: Array.from({ length: 100 }, (_, i) => `u${i}`) },
    },
  ],
  [
    "issues.assignees",
    {
      method: "POST",
      path: `${repo}/issues/12/assignees`,
      body: { assignees: ["fake-user"] },
    },
  ],
  [
    "issues.assignees",
    {
      method: "DELETE",
      path: `${repo}/issues/12/assignees`,
      body: { assignees: Array.from({ length: 10 }, (_, i) => `u${i}`) },
    },
  ],
  [
    "issues.create",
    {
      method: "POST",
      path: `${repo}/issues`,
      body: {
        title: "fake title",
        body: "",
        labels: [LABEL, "area/ui"],
        assignees: ["fake-user"],
      },
    },
  ],
  [
    "issues.create",
    {
      method: "POST",
      path: `${repo}/issues`,
      body: { title: "fake title", body: "fake body" },
    },
  ],
  [
    "issues.update",
    {
      method: "PATCH",
      path: `${repo}/issues/12`,
      body: {
        title: "t",
        body: "",
        state: "closed",
        state_reason: "not_planned",
      },
    },
  ],
  [
    "issues.update",
    { method: "PATCH", path: `${repo}/issues/12`, body: { state: "open" } },
  ],
  [
    "issues.update",
    { method: "PATCH", path: `${repo}/issues/12`, body: { title: "t" } },
  ],
  [
    "issues.labelsAdd",
    {
      method: "POST",
      path: `${repo}/issues/12/labels`,
      body: { labels: [LABEL, "area/ui"] },
    },
  ],
  [
    "issues.labelRemove",
    { method: "DELETE", path: `${repo}/issues/12/labels/${LABEL}` },
  ],
  [
    "issues.labelRemove",
    { method: "DELETE", path: `${repo}/issues/12/labels/area%2Fui` },
  ],
  [
    "issues.labelRemove",
    { method: "DELETE", path: `${repo}/issues/12/labels/with%20space` },
  ],
  [
    "issues.labelRemove",
    {
      method: "DELETE",
      path: `${repo}/issues/12/labels/${encodeURIComponent("ünïcode")}`,
    },
  ],
  [
    "issues.labelRemove",
    { method: "DELETE", path: `${repo}/issues/12/labels/100%25` },
  ],
  [
    "issues.labelRemove",
    {
      method: "DELETE",
      path: `${repo}/issues/12/labels/${"x".repeat(256)}`,
    },
  ],
  [
    "issues.labelRemove",
    { method: "DELETE", path: `${repo}/issues/12/labels/...` },
  ],
  [
    "repo.labels",
    { method: "GET", path: `${repo}/labels`, query: { per_page: "100" } },
  ],
  [
    "repo.labels",
    {
      method: "GET",
      path: `${repo}/labels`,
      query: { per_page: "100", page: "5" },
    },
  ],
  ["branches.get", { method: "GET", path: `${repo}/branches/${BRANCH}` }],
  ["actions.run", { method: "GET", path: `${repo}/actions/runs/9002` }],
  // The Watch's run read: the largest run ID it sends, twelve digits.
  ["actions.run", { method: "GET", path: `${repo}/actions/runs/999999999999` }],
  ["actions.job", { method: "GET", path: `${repo}/actions/jobs/9003` }],
  [
    "actions.rerun",
    { method: "POST", path: `${repo}/actions/runs/9002/rerun`, body: {} },
  ],
  [
    "actions.rerun",
    {
      method: "POST",
      path: `${repo}/actions/runs/9002/rerun-failed-jobs`,
      body: {},
    },
  ],
  [
    "actions.rerun",
    { method: "POST", path: `${repo}/actions/jobs/9003/rerun`, body: {} },
  ],
  ["graphql.reviewThread", gql(REVIEW_THREAD_OF, { id: THREAD })],
  // Resolution Watches: the original-comment lookup is an ordinary
  // repository read, as `githubReviewThreadOfOriginal` sends it.
  [
    "graphql.query",
    gql(REVIEW_THREAD_ORIGINALS, {
      owner: OWNER,
      name: REPO,
      number: 12,
      after: null,
    }),
  ],
  [
    "graphql.query",
    gql(REVIEW_THREAD_ORIGINALS, {
      owner: OWNER,
      name: REPO,
      number: 12,
      after: "Y3Vyc29yOnYyOpK5",
    }),
  ],
  ["graphql.resolveThread", gql(RESOLVE_REVIEW_THREAD, { threadId: THREAD })],
  [
    "graphql.unresolveThread",
    gql(UNRESOLVE_REVIEW_THREAD, { threadId: THREAD }),
  ],
  // Reply Watches: one pull request's inline review comments, as
  // `githubPullRequestReviewComments` sends them.
  [
    "pulls.reviewComments",
    {
      method: "GET",
      path: `${repo}/pulls/12/comments`,
      query: { per_page: "100", page: "1" },
    },
  ],
  [
    "pulls.reviewComments",
    {
      method: "GET",
      path: `${repo}/pulls/12/comments`,
      query: { page: "10", per_page: "1" },
    },
  ],
  // Comment Watches: the general comment pages are an ordinary repository
  // read, as `githubPullRequestComments` sends them; the username read is
  // the exact `WATCH_USER` document with one valid `login`, as
  // `githubUserAccountId` sends it.
  [
    "graphql.query",
    gql(PULL_REQUEST_COMMENTS, {
      owner: OWNER,
      name: REPO,
      number: 12,
      after: null,
    }),
  ],
  [
    "graphql.query",
    gql(PULL_REQUEST_COMMENTS, {
      owner: OWNER,
      name: REPO,
      number: 2_147_483_647,
      after: "Y3Vyc29yOnYyOpK5",
    }),
  ],
  ...["fake-login", "a", "0", "A1", "a_b", "Octo-Cat_9", "a".repeat(39)].map(
    (login): [string, Request] => [
      "graphql.watchUser",
      gql(WATCH_USER, { login }),
    ],
  ),
  // Workflow Watches: one workflow by its file name, as
  // `githubActionsWorkflow` sends it, and its run pages by the numeric
  // workflow ID, exactly 100 rows a page, pages 1 to 10, as
  // `githubActionsWorkflowRunsPage` sends them.
  ...[
    "deploy.yml",
    "ci.yaml",
    "_build-and-test.v2.yml",
    "-x.yml",
    "0.yaml",
    `${"a".repeat(91)}.yaml`,
  ].map((file): [string, Request] => [
    "actions.workflow",
    { method: "GET", path: `${repo}/actions/workflows/${file}` },
  ]),
  ...(
    [
      ["1", "1"],
      ["3160", "2"],
      ["999999999999", "10"],
    ] as const
  ).map(([id, page]): [string, Request] => [
    "actions.workflowRuns",
    {
      method: "GET",
      path: `${repo}/actions/workflows/${id}/runs`,
      query: { per_page: "100", page },
    },
  ]),
  [
    "actions.workflowRuns",
    {
      method: "GET",
      path: `${repo}/actions/workflows/7/runs`,
      query: { page: "5", per_page: "100" },
    },
  ],
  // Issue Watches: one issue's state is an ordinary repository read, as
  // `githubIssueState` sends it; no new id.
  ...[1, 26_242, 2_147_483_647].map((number): [string, Request] => [
    "graphql.query",
    gql(GITHUB_ISSUE_STATE, { owner: OWNER, name: REPO, number }),
  ]),
  // Issue comment Watches: one issue's comment pages are an ordinary
  // repository read, as `githubIssueComments` sends them; no new id.
  ...(
    [
      [1, null],
      [26_242, "Y3Vyc29yOnYyOpK5"],
      [2_147_483_647, "c".repeat(512)],
    ] as const
  ).map(([number, after]): [string, Request] => [
    "graphql.query",
    gql(GITHUB_ISSUE_COMMENTS, { owner: OWNER, name: REPO, number, after }),
  ]),
  // Review request Watches: the repository preview and the open pull
  // request scan pages are ordinary repository reads, as
  // `githubReviewRequestRepository` and `githubReviewRequests` send them;
  // team membership is the existing `user.teams` page. No new id.
  [
    "graphql.query",
    gql(GITHUB_REVIEW_REQUEST_REPOSITORY, { owner: OWNER, name: REPO }),
  ],
  ...[null, "Y3Vyc29yOnYyOpK5", "c".repeat(512)].flatMap(
    (after): [string, Request][] => [
      [
        "graphql.query",
        gql(GITHUB_REVIEW_REQUESTS, { owner: OWNER, name: REPO, after }),
      ],
      // A Me scan, and a team scan's re-read once GitHub refused its Team
      // fields, send the same document without them.
      [
        "graphql.query",
        gql(GITHUB_REVIEW_REQUESTS.replace(" ... on Team{databaseId}", ""), {
          owner: OWNER,
          name: REPO,
          after,
        }),
      ],
    ],
  ),
];

test("every allowlist entry accepts what gitHosting sends, and every id is covered", () => {
  for (const [id, request] of ACCEPTED)
    assert.equal(idOf(request), id, JSON.stringify(request));
  assert.deepEqual(
    [...new Set(ACCEPTED.map(([id]) => id))].sort(),
    [...GITHUB_API_IDS].sort(),
  );
  // PR5's 22, Task-1450's 17, the reply Watch's one, the comment Watch's
  // one and the workflow Watch's two, in that order.
  assert.equal(GITHUB_API_IDS.length, 43);
  assert.equal(new Set(GITHUB_API_IDS).size, 43);
  assert.equal(GITHUB_API_IDS[22], "user.get");
  assert.equal(GITHUB_API_IDS[38], "graphql.unresolveThread");
  assert.deepEqual(GITHUB_API_IDS.slice(39), [
    "pulls.reviewComments",
    "graphql.watchUser",
    "actions.workflow",
    "actions.workflowRuns",
  ]);
});

test("a label is one segment: an encoded `/` is data there and re-encoded as sent, and nowhere else", () => {
  const matched = (path: string, method = "DELETE") =>
    matchGithubApi(decodeGithubApiRequest(payloadOf({ method, path })));
  const label = `${repo}/issues/12/labels`;
  for (const [raw, sent] of [
    ["area%2Fui", "area%2Fui"],
    ["area%2fui", "area%2Fui"],
    ["with%20space", "with%20space"],
    ["%C3%BCn%C3%AFcode", "%C3%BCn%C3%AFcode"],
    ["100%25", "100%25"],
    // Characters a URL leaves raw are encoded as `encodeURIComponent` does.
    ["a:b", "a%3Ab"],
    ["%2F", "%2F"],
  ])
    assert.deepEqual(
      matched(`${label}/${raw}`),
      { id: "issues.labelRemove", path: `${label}/${sent}`, search: "" },
      raw,
    );
  // The encoded slash stays refused everywhere else, last segment included.
  for (const [method, path] of [
    ["DELETE", `${repo}/git/refs/heads/feat%2Fx`],
    ["GET", `${repo}/branches/feat%2Fx`],
    ["GET", `${repo}%2Fx`],
    ["POST", `/graphql%2F`],
    ["GET", `${repo}/labels%2Fx`],
    ["POST", `${label}%2Fx`],
    ["DELETE", `${repo}/issues/12%2F1/labels/${LABEL}`],
    ["DELETE", `/repos/${OWNER}%2Fx/${REPO}/issues/12/labels/${LABEL}`],
  ] as const)
    assert.equal(matched(path, method), undefined, `${method} ${path}`);
});

test("the matched path is re-encoded from its decoded segments, the query rebuilt", () => {
  const decoded = decodeGithubApiRequest(
    payloadOf({
      method: "DELETE",
      path: `${repo}/git/refs/heads/feat/a%2bb/%7Ex`,
    }),
  );
  // `~` is no ref character: refused.
  assert.equal(matchGithubApi(decoded), undefined);
  const ok = matchGithubApi(
    decodeGithubApiRequest(
      payloadOf({
        method: "DELETE",
        path: `${repo}/git/refs/heads/feat/a%2bb`,
      }),
    ),
  );
  assert.deepEqual(ok, {
    id: "refs.delete",
    path: `${repo}/git/refs/heads/feat/a%2Bb`,
    search: "",
  });
  const list = matchGithubApi(
    decodeGithubApiRequest(
      payloadOf({
        method: "GET",
        path: `${repo}/pulls`,
        query: { state: "open", head: `${OWNER}:${BRANCH}` },
      }),
    ),
  );
  assert.equal(
    list?.search,
    `state=open&head=${OWNER}%3Afeature%2Ffake-branch`,
  );
});

/** Requests near an entry that the allowlist refuses. */
const NEAR_MISSES: [string, Request][] = [
  // A review request Watch's team read has one page: no second one.
  [
    "a second page of teams",
    {
      method: "GET",
      path: "/user/teams",
      query: { per_page: "100", page: "2" },
    },
  ],
  [
    "more teams per page than allowed",
    { method: "GET", path: "/user/teams", query: { per_page: "101" } },
  ],
  // Paths.
  ["dot-dot owner", { method: "GET", path: "/repos/../r" }],
  ["dot owner", { method: "GET", path: "/repos/./r" }],
  ["encoded dot-dot", { method: "GET", path: "/repos/%2E%2E/r" }],
  ["encoded slash in owner", { method: "GET", path: "/repos/o%2Fx/r" }],
  [
    "encoded slash in a branch segment",
    { method: "DELETE", path: `${repo}/git/refs/heads/feat%2Fx` },
  ],
  [
    "lower-case encoded slash",
    { method: "DELETE", path: `${repo}/git/refs/heads/feat%2fx` },
  ],
  ["extra segment", { method: "GET", path: `${repo}/pulls/12/files` }],
  ["extra segment on repo", { method: "GET", path: `${repo}/x` }],
  ["missing segment", { method: "GET", path: "/repos/o" }],
  ["prefix only", { method: "GET", path: "/repos" }],
  ["empty segment", { method: "GET", path: `/repos/${OWNER}//${REPO}` }],
  ["trailing slash", { method: "GET", path: `${repo}/` }],
  ["bad escape", { method: "GET", path: "/repos/o%zz/r" }],
  ["root", { method: "GET", path: "/" }],
  ["other API", { method: "GET", path: "/user/emails" }],
  ["admin API", { method: "DELETE", path: repo }],
  ["wrong method", { method: "POST", path: `${repo}/pulls/12` }],
  ["owner too long", { method: "GET", path: `/repos/${"o".repeat(101)}/r` }],
  ["owner with space", { method: "GET", path: "/repos/o%20x/r" }],
  // Branch segments.
  ["branch ..", { method: "DELETE", path: `${repo}/git/refs/heads/a/../b` }],
  ["branch @{", { method: "DELETE", path: `${repo}/git/refs/heads/a@%7B1` }],
  ["branch leading -", { method: "DELETE", path: `${repo}/git/refs/heads/-x` }],
  ["branch .lock", { method: "DELETE", path: `${repo}/git/refs/heads/x.lock` }],
  ["branch none", { method: "DELETE", path: `${repo}/git/refs/heads` }],
  ["a tag", { method: "DELETE", path: `${repo}/git/refs/tags/v1` }],
  [
    "refs.delete with a body",
    {
      method: "DELETE",
      path: `${repo}/git/refs/heads/x`,
      body: {},
    },
  ],
  // Query keys and values.
  ["unknown query key", { method: "GET", path: repo, query: { x: "1" } }],
  [
    "state=closed",
    { method: "GET", path: `${repo}/pulls`, query: { state: "closed" } },
  ],
  [
    "per_page=101",
    { method: "GET", path: `${repo}/pulls`, query: { per_page: "101" } },
  ],
  [
    "per_page=0",
    { method: "GET", path: `${repo}/pulls`, query: { per_page: "0" } },
  ],
  [
    "per_page=010",
    { method: "GET", path: `${repo}/pulls`, query: { per_page: "010" } },
  ],
  [
    "page=21 on pulls.list",
    {
      method: "GET",
      path: `${repo}/pulls`,
      query: { page: "21" },
    },
  ],
  [
    "page=11 on reviews",
    {
      method: "GET",
      path: `${repo}/pulls/12/reviews`,
      query: { page: "11" },
    },
  ],
  [
    "page=11 on reviewers",
    {
      method: "GET",
      path: `${repo}/pulls/12/requested_reviewers`,
      query: { page: "11" },
    },
  ],
  [
    "page=31 on installationRepos",
    {
      method: "GET",
      path: "/user/installations/7001/repositories",
      query: { page: "31" },
    },
  ],
  [
    "page=6 on installations",
    {
      method: "GET",
      path: "/user/installations",
      query: { page: "6" },
    },
  ],
  [
    "non-decimal installation id",
    {
      method: "GET",
      path: "/user/installations/0x1b/repositories",
    },
  ],
  ["13-digit number", { method: "GET", path: `${repo}/pulls/1234567890123` }],
  ["non-decimal pull number", { method: "GET", path: `${repo}/pulls/1e3` }],
  [
    "head without owner",
    {
      method: "GET",
      path: `${repo}/pulls`,
      query: { head: BRANCH },
    },
  ],
  [
    "page on check-runs",
    {
      method: "GET",
      path: `${repo}/commits/${OID}/check-runs`,
      query: { page: "2" },
    },
  ],
  [
    "query on pulls.get",
    {
      method: "GET",
      path: `${repo}/pulls/12`,
      query: { per_page: "1" },
    },
  ],
  // Review comments: exactly GET with exactly `per_page` and `page`.
  ...(
    [
      ["POST", `${repo}/pulls/12/comments`, { per_page: "100", page: "1" }],
      ["PATCH", `${repo}/pulls/12/comments`, { per_page: "100", page: "1" }],
      ["DELETE", `${repo}/pulls/12/comments`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/pulls/12/comments`, {}],
      ["GET", `${repo}/pulls/12/comments`, { per_page: "100" }],
      ["GET", `${repo}/pulls/12/comments`, { page: "1" }],
      ["GET", `${repo}/pulls/12/comments`, { per_page: "101", page: "1" }],
      ["GET", `${repo}/pulls/12/comments`, { per_page: "0", page: "1" }],
      ["GET", `${repo}/pulls/12/comments`, { per_page: "100", page: "11" }],
      ["GET", `${repo}/pulls/12/comments`, { per_page: "100", page: "0" }],
      ["GET", `${repo}/pulls/12/comments`, { per_page: "100", page: "01" }],
      [
        "GET",
        `${repo}/pulls/12/comments`,
        { per_page: "100", page: "1", sort: "created" },
      ],
      [
        "GET",
        `${repo}/pulls/12/comments`,
        { per_page: "100", page: "1", since: "2026-01-01T00:00:00Z" },
      ],
      [
        "GET",
        `${repo}/pulls/12/comments`,
        { per_page: "100", page: "1", direction: "asc" },
      ],
      ["GET", `${repo}/pulls/12/comments/`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/pulls/12/comments/5`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/pulls/12/comment`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/pulls/12%2Fcomments`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/pulls/12/comments%2F`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/pulls/comments`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/pulls/1e3/comments`, { per_page: "100", page: "1" }],
      [
        "GET",
        `${repo}/pulls/1234567890123/comments`,
        { per_page: "100", page: "1" },
      ],
      ["GET", `${repo}/pulls/comments/5`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/issues/12/comments`, { per_page: "100", page: "1" }],
      ["GET", `${repo}/issues/comments`, { per_page: "100", page: "1" }],
    ] as const
  ).map(([method, path, query]): [string, Request] => [
    `review comments ${method} ${path}?${new URLSearchParams(query).toString()}`,
    { method, path, query },
  ]),
  [
    "review comments with a body",
    {
      method: "GET",
      path: `${repo}/pulls/12/comments`,
      query: { per_page: "100", page: "1" },
      body: {},
    },
  ],
  // Merge.
  [
    "numeric merge id",
    {
      method: "GET",
      path: `${repo}/pulls/12/merge-async/12345`,
    },
  ],
  [
    "non-uuid merge id",
    {
      method: "GET",
      path: `${repo}/pulls/12/merge-async/${UUID.replace(/-/g, "")}`,
    },
  ],
  ...(
    [
      ["merge_action merge_queue", { merge_action: "merge_queue" }],
      ["merge_action bypass_rules", { merge_action: "bypass_rules" }],
      ["merge_method fastforward", { merge_method: "fastforward" }],
      ["non-hex sha", { sha: "g".repeat(40) }],
      ["upper-case sha", { sha: OID.toUpperCase() }],
      ["merge without sha", { sha: undefined }],
      ["merge with an extra key", { commit_title: "x" }],
    ] as const
  ).map(([name, change]): [string, Request] => [
    name,
    {
      method: "PUT",
      path: `${repo}/pulls/12/merge-async`,
      body: {
        merge_method: "squash",
        sha: OID,
        merge_action: "direct_merge",
        ...change,
      },
    },
  ]),
  [
    "sync merge",
    {
      method: "PUT",
      path: `${repo}/pulls/12/merge`,
      body: { merge_method: "squash", sha: OID },
    },
  ],
  // Bodies.
  [
    "create with an extra key",
    {
      method: "POST",
      path: `${repo}/pulls`,
      body: { title: "t", head: "h", base: "b", maintainer_can_modify: true },
    },
  ],
  [
    "create with a non-string title",
    {
      method: "POST",
      path: `${repo}/pulls`,
      body: { title: 1, head: "h", base: "b" },
    },
  ],
  ["create without a body", { method: "POST", path: `${repo}/pulls` }],
  [
    "PATCH with two fields",
    {
      method: "PATCH",
      path: `${repo}/pulls/12`,
      body: { base: "main", body: "x" },
    },
  ],
  [
    "PATCH reopen",
    {
      method: "PATCH",
      path: `${repo}/pulls/12`,
      body: { state: "open" },
    },
  ],
  [
    "PATCH title",
    {
      method: "PATCH",
      path: `${repo}/pulls/12`,
      body: { title: "x" },
    },
  ],
  [
    "comment with an extra key",
    {
      method: "POST",
      path: `${repo}/issues/7/comments`,
      body: { body: "c", x: 1 },
    },
  ],
  ["GET with a body", { method: "GET", path: repo, body: {} }],
  [
    "ETag on a write",
    {
      method: "PATCH",
      path: `${repo}/pulls/12`,
      body: { body: "x" },
      ifNoneMatch: '"abc"',
    },
  ],
  // {oid}.
  [
    "branch as oid",
    {
      method: "GET",
      path: `${repo}/commits/main/check-runs`,
    },
  ],
  [
    "upper-case oid",
    {
      method: "GET",
      path: `${repo}/commits/${OID.toUpperCase()}/status`,
    },
  ],
  [
    "64-hex oid",
    {
      method: "GET",
      path: `${repo}/commits/${OID}${OID.slice(0, 24)}/status`,
    },
  ],
  // Search.
  [
    "untyped search",
    {
      method: "GET",
      path: "/search/issues",
      query: { q: `${SECRET_QUERY} repo:${OWNER}/${REPO}` },
    },
  ],
  [
    "is:issues",
    {
      method: "GET",
      path: "/search/issues",
      query: { q: `${SECRET_QUERY} is:issues` },
    },
  ],
  [
    "type qualifier glued",
    {
      method: "GET",
      path: "/search/issues",
      query: { q: `x-is:pr` },
    },
  ],
  [
    "q of 1,025 characters",
    {
      method: "GET",
      path: "/search/issues",
      query: { q: `is:pr ${"x".repeat(1019)}` },
    },
  ],
  [
    "search without q",
    {
      method: "GET",
      path: "/search/issues",
      query: { per_page: "10" },
    },
  ],
  [
    "search per_page=11",
    {
      method: "GET",
      path: "/search/issues",
      query: { q: "is:pr", per_page: "11" },
    },
  ],
  [
    "search sort=created",
    {
      method: "GET",
      path: "/search/issues",
      query: { q: "is:pr", sort: "created" },
    },
  ],
  [
    "search code",
    {
      method: "GET",
      path: "/search/code",
      query: { q: "is:pr" },
    },
  ],
  // GraphQL bodies.
  [
    "graphql with operationName",
    {
      method: "POST",
      path: "/graphql",
      body: {
        query: "{ viewer { login } }",
        variables: {},
        operationName: "x",
      },
    },
  ],
  [
    "graphql without variables",
    {
      method: "POST",
      path: "/graphql",
      body: { query: "{ viewer { login } }" },
    },
  ],
  [
    "graphql with a query string",
    {
      method: "POST",
      path: "/graphql",
      query: { x: "1" },
      body: { query: "{ viewer { login } }", variables: {} },
    },
  ],
  ["graphql GET", { method: "GET", path: "/graphql" }],
  // Task-1450's entries: only their shapes.
  [
    "user.get with a query",
    { method: "GET", path: "/user", query: { a: "1" } },
  ],
  ["PATCH user", { method: "PATCH", path: "/user", body: { name: "x" } }],
  ["user's repositories", { method: "GET", path: "/user/repos" }],
  [
    "review without an event (a pending draft)",
    { method: "POST", path: `${repo}/pulls/12/reviews`, body: { body: "x" } },
  ],
  [
    "review with event PENDING",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: { event: "PENDING" },
    },
  ],
  [
    "review with an extra key",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: { event: "COMMENT", commit_id: OID },
    },
  ],
  ...[
    { path: "a", line: 0, body: "c" },
    { path: "a", line: 1.5, body: "c" },
    { path: "a", line: "3", body: "c" },
    { path: "a", body: "c" },
    { line: 1, body: "c" },
    { path: "a", line: 1 },
    { path: "a", line: 1, side: "UP", body: "c" },
    { path: "a", line: 1, body: "c", start_line: 1 },
    "c",
  ].map((comment): [string, Request] => [
    `review comment ${JSON.stringify(comment)}`,
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: { event: "COMMENT", comments: [comment] },
    },
  ]),
  [
    "review with empty comments",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: { event: "COMMENT", comments: [] },
    },
  ],
  [
    "review with 101 comments",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews`,
      body: {
        event: "COMMENT",
        comments: Array.from({ length: 101 }, () => ({
          path: "a",
          line: 1,
          body: "c",
        })),
      },
    },
  ],
  [
    "submit a pending review",
    {
      method: "POST",
      path: `${repo}/pulls/12/reviews/5/events`,
      body: { event: "APPROVE" },
    },
  ],
  [
    "dismiss a review",
    {
      method: "PUT",
      path: `${repo}/pulls/12/reviews/5/dismissals`,
      body: { message: "x" },
    },
  ],
  [
    "reply with an extra key",
    {
      method: "POST",
      path: `${repo}/pulls/12/comments/9001/replies`,
      body: { body: "x", in_reply_to: 1 },
    },
  ],
  [
    "reply to a non-numeric comment",
    {
      method: "POST",
      path: `${repo}/pulls/12/comments/x/replies`,
      body: { body: "x" },
    },
  ],
  ...[
    {},
    { reviewers: [] },
    { reviewers: ["a"], team_reviewers: [] },
    { reviewers: ["org/team"] },
    { reviewers: ["a b"] },
    { reviewers: Array.from({ length: 101 }, (_, i) => `u${i}`) },
    { reviewers: ["a"], extra: ["b"] },
    { reviewers: "a" },
  ].map((body): [string, Request] => [
    `reviewers ${JSON.stringify(body).slice(0, 60)}`,
    { method: "POST", path: `${repo}/pulls/12/requested_reviewers`, body },
  ]),
  [
    "reviewers without a body",
    { method: "DELETE", path: `${repo}/pulls/12/requested_reviewers` },
  ],
  [
    "PUT reviewers",
    {
      method: "PUT",
      path: `${repo}/pulls/12/requested_reviewers`,
      body: { reviewers: ["a"] },
    },
  ],
  ...[
    {},
    { assignees: [] },
    { assignees: Array.from({ length: 11 }, (_, i) => `u${i}`) },
    { assignees: ["a"], extra: 1 },
    { assignees: [1] },
  ].map((body): [string, Request] => [
    `assignees ${JSON.stringify(body).slice(0, 60)}`,
    { method: "POST", path: `${repo}/issues/12/assignees`, body },
  ]),
  ...[
    { body: "no title" },
    { title: 1 },
    { title: "t", milestone: 1 },
    { title: "t", type: "Bug" },
    { title: "t", labels: Array.from({ length: 101 }, (_, i) => `l${i}`) },
    { title: "t", labels: [1] },
    { title: "t", assignees: Array.from({ length: 11 }, (_, i) => `u${i}`) },
    { title: "t", assignees: ["a/b"] },
  ].map((body): [string, Request] => [
    `issue create ${JSON.stringify(body).slice(0, 60)}`,
    { method: "POST", path: `${repo}/issues`, body },
  ]),
  ...[
    {},
    { state: "merged" },
    { state: "closed", state_reason: "duplicate" },
    { labels: ["a"] },
    { assignees: ["a"] },
    { milestone: 1 },
    { title: 1 },
  ].map((body): [string, Request] => [
    `issue update ${JSON.stringify(body)}`,
    { method: "PATCH", path: `${repo}/issues/12`, body },
  ]),
  ...[
    {},
    { labels: [] },
    { labels: Array.from({ length: 101 }, (_, i) => `l${i}`) },
    { labels: [1] },
    { labels: ["a"], extra: 1 },
  ].map((body): [string, Request] => [
    `labels add ${JSON.stringify(body).slice(0, 60)}`,
    { method: "POST", path: `${repo}/issues/12/labels`, body },
  ]),
  [
    "replace all labels",
    {
      method: "PUT",
      path: `${repo}/issues/12/labels`,
      body: { labels: ["a"] },
    },
  ],
  ["remove all labels", { method: "DELETE", path: `${repo}/issues/12/labels` }],
  [
    "create a repository label",
    { method: "POST", path: `${repo}/labels`, body: { name: "x" } },
  ],
  [
    "delete a repository label",
    { method: "DELETE", path: `${repo}/labels/${LABEL}` },
  ],
  ...[
    ".",
    "..",
    "%2E",
    "%2e%2E",
    ".%2E",
    "%00",
    "a%0Ab",
    "%1F",
    "%7F",
    "a%09b",
    "x".repeat(257),
    "%E0%A4%A",
  ].map((raw): [string, Request] => [
    `label ${raw.slice(0, 20)}`,
    { method: "DELETE", path: `${repo}/issues/12/labels/${raw}` },
  ]),
  [
    "label removal with an empty label",
    { method: "DELETE", path: `${repo}/issues/12/labels/` },
  ],
  [
    "a segment after the label",
    { method: "DELETE", path: `${repo}/issues/12/labels/area%2Fui/x` },
  ],
  [
    "a raw slash in the label",
    { method: "DELETE", path: `${repo}/issues/12/labels/area/ui` },
  ],
  [
    "label removal with a body",
    {
      method: "DELETE",
      path: `${repo}/issues/12/labels/${LABEL}`,
      body: {},
    },
  ],
  [
    "label removal with a query",
    {
      method: "DELETE",
      path: `${repo}/issues/12/labels/${LABEL}`,
      query: { name: "x" },
    },
  ],
  [
    "GET an issue's label",
    { method: "GET", path: `${repo}/issues/12/labels/${LABEL}` },
  ],
  [
    "repo.labels page=6",
    { method: "GET", path: `${repo}/labels`, query: { page: "6" } },
  ],
  [
    "repo.labels per_page=101",
    { method: "GET", path: `${repo}/labels`, query: { per_page: "101" } },
  ],
  [
    "repo.labels sort",
    { method: "GET", path: `${repo}/labels`, query: { sort: "name" } },
  ],
  ["branch ..", { method: "GET", path: `${repo}/branches/a/../b` }],
  ["branch none", { method: "GET", path: `${repo}/branches` }],
  [
    "branch protection",
    { method: "PUT", path: `${repo}/branches/main/protection`, body: {} },
  ],
  [
    "rename a branch",
    { method: "POST", path: `${repo}/branches/main/rename`, body: {} },
  ],
  ["non-numeric run", { method: "GET", path: `${repo}/actions/runs/x` }],
  [
    "thirteen-digit run",
    { method: "GET", path: `${repo}/actions/runs/1000000000000` },
  ],
  [
    "run with a query",
    {
      method: "GET",
      path: `${repo}/actions/runs/1`,
      query: { exclude_pull_requests: "true" },
    },
  ],
  ["run's jobs", { method: "GET", path: `${repo}/actions/runs/1/jobs` }],
  ["job logs", { method: "GET", path: `${repo}/actions/jobs/1/logs` }],
  ...[
    { body: { enable_debug_logging: true } },
    { body: [] },
    { body: null },
    {},
  ].map((extra): [string, Request] => [
    `rerun ${JSON.stringify(extra)}`,
    { method: "POST", path: `${repo}/actions/runs/1/rerun`, ...extra },
  ]),
  [
    "rerun with a query",
    {
      method: "POST",
      path: `${repo}/actions/runs/1/rerun`,
      query: { a: "1" },
      body: {},
    },
  ],
  [
    "rerun-failed-jobs on a job",
    {
      method: "POST",
      path: `${repo}/actions/jobs/1/rerun-failed-jobs`,
      body: {},
    },
  ],
  [
    "cancel a run",
    { method: "POST", path: `${repo}/actions/runs/1/cancel`, body: {} },
  ],
  ["delete a run", { method: "DELETE", path: `${repo}/actions/runs/1` }],
  [
    "dispatch a workflow",
    {
      method: "POST",
      path: `${repo}/actions/workflows/1/dispatches`,
      body: { ref: "main" },
    },
  ],
  // Workflow Watches: only one file by name and its numbered run pages.
  ...[
    ["the catalog", "actions/workflows"],
    ["a numeric workflow", "actions/workflows/3160"],
    ["a path", "actions/workflows/.github%2Fworkflows%2Fdeploy.yml"],
    ["a slash in the file", "actions/workflows/a%2Fdeploy.yml"],
    ["a dot file", "actions/workflows/.deploy.yml"],
    ["no extension", "actions/workflows/deploy"],
    ["another extension", "actions/workflows/deploy.json"],
    ["an upper-case extension", "actions/workflows/deploy.YML"],
    ["a space", "actions/workflows/de%20ploy.yml"],
    ["non-ASCII", "actions/workflows/d%C3%A9ploy.yml"],
    ["a 99-character file", `actions/workflows/${"a".repeat(91)}.yml.yml`],
    ["a file's runs", "actions/workflows/deploy.yml/runs"],
    ["a file's timing", "actions/workflows/deploy.yml/timing"],
    ["a workflow's timing", "actions/workflows/3160/timing"],
    ["a run list by workflow 0", "actions/workflows/0/runs"],
    ["a leading zero", "actions/workflows/03160/runs"],
    ["a 13-digit workflow", "actions/workflows/1000000000000/runs"],
    ["a run list past the workflow", "actions/workflows/1/runs/1"],
    ["the repository's run list", "actions/runs"],
  ].map(([name, path]): [string, Request] => [
    `workflow: ${name}`,
    {
      method: "GET",
      path: `${repo}/${path}`,
      ...(path!.endsWith("/runs")
        ? { query: { per_page: "100", page: "1" } }
        : {}),
    },
  ]),
  [
    "a workflow file with a query",
    {
      method: "GET",
      path: `${repo}/actions/workflows/deploy.yml`,
      query: { ref: "main" },
    },
  ],
  ...[
    {},
    { per_page: "100" },
    { page: "1" },
    { per_page: "100", page: "0" },
    { per_page: "100", page: "11" },
    { per_page: "100", page: "01" },
    { per_page: "99", page: "1" },
    { per_page: "1", page: "1" },
    { per_page: "100", page: "1", status: "completed" },
    { per_page: "100", page: "1", branch: "main" },
    { per_page: "100", page: "1", exclude_pull_requests: "true" },
  ].map((query): [string, Request] => [
    `workflow runs with ${JSON.stringify(query)}`,
    { method: "GET", path: `${repo}/actions/workflows/1/runs`, query },
  ]),
  ...(["POST", "PUT", "PATCH", "DELETE"] as const).flatMap(
    (method): [string, Request][] => [
      [
        `${method} a workflow file`,
        { method, path: `${repo}/actions/workflows/deploy.yml`, body: {} },
      ],
      [
        `${method} workflow runs`,
        {
          method,
          path: `${repo}/actions/workflows/1/runs`,
          query: { per_page: "100", page: "1" },
          body: {},
        },
      ],
    ],
  ),
  [
    "enable a workflow",
    { method: "PUT", path: `${repo}/actions/workflows/deploy.yml/enable` },
  ],
  // AC7: no contents write.
  [
    "a contents write",
    {
      method: "PUT",
      path: `${repo}/contents/README.md`,
      body: { message: "x", content: "eA==" },
    },
  ],
  [
    "a contents delete",
    {
      method: "DELETE",
      path: `${repo}/contents/README.md`,
      body: { message: "x", sha: OID },
    },
  ],
  // Comment Watches: the username document only as a plain POST to /graphql.
  [
    "WatchUser as a GET",
    {
      method: "GET",
      path: "/graphql",
      body: { query: WATCH_USER, variables: { login: "octo" } },
    },
  ],
  [
    "WatchUser with a query string",
    {
      method: "POST",
      path: "/graphql",
      query: { login: "octo" },
      body: { query: WATCH_USER, variables: { login: "octo" } },
    },
  ],
  [
    "WatchUser on another path",
    {
      method: "POST",
      path: "/graphql/",
      body: { query: WATCH_USER, variables: { login: "octo" } },
    },
  ],
  [
    "WatchUser on a REST path",
    {
      method: "POST",
      path: "/users/octo",
      body: { query: WATCH_USER, variables: { login: "octo" } },
    },
  ],
  [
    "WatchUser with an operation name",
    {
      method: "POST",
      path: "/graphql",
      body: {
        query: WATCH_USER,
        variables: { login: "octo" },
        operationName: null,
      },
    },
  ],
  ["WatchUser without a body", { method: "POST", path: "/graphql", query: {} }],
];

test("near misses are refused, each before any effect", () => {
  for (const [name, request] of NEAR_MISSES)
    assert.ok(
      [undefined, "invalid"].includes(idOf(request)),
      `${name} was accepted as ${idOf(request)}`,
    );
});

const REFUSED_GRAPHQL: [string, Request][] = [
  ["whitespace-changed MarkReady", gql(`${MARK_READY} `, { id: NODE })],
  [
    "MarkReady, other spacing",
    gql(MARK_READY.replace("{ pullRequest", "{pullRequest"), { id: NODE }),
  ],
  ["MarkReady with an extra variable", gql(MARK_READY, { id: NODE, x: 1 })],
  ["MarkReady with a non-string id", gql(MARK_READY, { id: 1 })],
  ["unknown mutation", gql(`mutation { deleteRepository(input: {}) { x } }`)],
  [
    "anonymous mutation in a query's clothes",
    gql(`mutation Q { viewer { login } }`),
  ],
  ["subscription", gql(`subscription { viewer { login } }`)],
  [
    "two operations",
    gql(`query A { viewer { login } } query B { viewer { login } }`),
  ],
  ["a query and a mutation", gql(`{ viewer { login } } mutation { x }`)],
  [
    "a fragment definition",
    gql(`query { viewer { ...F } } fragment F on User { login }`),
  ],
  ["root organization", gql(`{ organization(login: "o") { id } }`)],
  ["aliased x: organization", gql(`{ x: organization(login: "o") { id } }`)],
  ["aliased repository: node", gql(`{ repository: node(id: "x") { id } }`)],
  ["root node", gql(`{ node(id: "x") { id } }`)],
  ["root spread", gql(`{ ... on Query { organization(login: "o") { id } } }`)],
  ["root __typename", gql(`{ __typename }`)],
  ["a query wrapping mutation", gql(`query { mutation { x } }`)],
  ["an unterminated string", gql(`{ viewer { bio(x: "a) } }`)],
  ["an unbalanced brace", gql(`{ viewer { login }`)],
  ["junk after", gql(`{ viewer { login } } }`)],
  ["an unknown character", gql(`{ viewer { login } } %`)],
  [
    "65 variables",
    gql(
      `{ viewer { login } }`,
      Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`v${i}`, i])),
    ),
  ],
  [
    "a 64 KiB + 1 document",
    gql(`{ viewer { login } }${" ".repeat(64 * 1024 - 19)}`),
  ],
  ["array variables", gql(`{ viewer { login } }`, [])],
  // Task-1450: the thread documents match by exact text and variables only.
  ["ReviewThread, one more byte", gql(`${REVIEW_THREAD_OF} `, { id: THREAD })],
  [
    "ReviewThread, other spacing",
    gql(REVIEW_THREAD_OF.replace(/\s+/g, " "), { id: THREAD }),
  ],
  [
    "ReviewThread with an extra variable",
    gql(REVIEW_THREAD_OF, { id: THREAD, x: 1 }),
  ],
  ["ReviewThread with threadId", gql(REVIEW_THREAD_OF, { threadId: THREAD })],
  ["ReviewThread with a non-string id", gql(REVIEW_THREAD_OF, { id: 1 })],
  ["ReviewThread with a bad id", gql(REVIEW_THREAD_OF, { id: "a b" })],
  ["ReviewThread without variables", gql(REVIEW_THREAD_OF, {})],
  [
    "another node query",
    gql(`query($id: ID!) { node(id: $id) { id } }`, { id: THREAD }),
  ],
  [
    "a node query reading more of the thread",
    gql(
      REVIEW_THREAD_OF.replace(
        "id isResolved",
        "id isResolved comments(first: 100) { nodes { body } }",
      ),
      { id: THREAD },
    ),
  ],
  [
    "a node query on another type",
    gql(REVIEW_THREAD_OF.replace("PullRequestReviewThread", "Repository"), {
      id: THREAD,
    }),
  ],
  [
    "Resolve, one more byte",
    gql(`${RESOLVE_REVIEW_THREAD} `, { threadId: THREAD }),
  ],
  [
    "Resolve with an extra variable",
    gql(RESOLVE_REVIEW_THREAD, { threadId: THREAD, x: 1 }),
  ],
  ["Resolve with id", gql(RESOLVE_REVIEW_THREAD, { id: THREAD })],
  ["Unresolve with id", gql(UNRESOLVE_REVIEW_THREAD, { id: THREAD })],
  [
    "Unresolve with a non-string threadId",
    gql(UNRESOLVE_REVIEW_THREAD, { threadId: [THREAD] }),
  ],
  [
    "a resolve mutation selecting more",
    gql(
      RESOLVE_REVIEW_THREAD.replace(
        "{ id isResolved }",
        "{ id isResolved comments(first: 1) { nodes { body } } }",
      ),
      { threadId: THREAD },
    ),
  ],
  [
    "the review-comment mutation",
    gql(
      `mutation($threadId: ID!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $threadId, body: "x"}) { comment { id } } }`,
      { threadId: THREAD },
    ),
  ],
  // Comment Watches: the username document matches by exact text and one
  // valid `login` only; no other `user` read is forwarded.
  ["WatchUser, one more byte", gql(`${WATCH_USER} `, { login: "octo" })],
  ["WatchUser, one byte less", gql(WATCH_USER.slice(0, -1), { login: "octo" })],
  [
    "WatchUser, other spacing",
    gql(WATCH_USER.replace("{login databaseId}", "{ login databaseId }"), {
      login: "octo",
    }),
  ],
  [
    "WatchUser, other line ends",
    gql(WATCH_USER.replace("{user", "{\nuser"), { login: "octo" }),
  ],
  [
    "WatchUser selecting more",
    gql(WATCH_USER.replace("login databaseId", "login databaseId email"), {
      login: "octo",
    }),
  ],
  [
    "WatchUser selecting a profile field instead",
    gql(WATCH_USER.replace("databaseId", "name"), { login: "octo" }),
  ],
  [
    "WatchUser, aliased root",
    gql(WATCH_USER.replace("{user(", "{u:user("), { login: "octo" }),
  ],
  [
    "WatchUser, aliased field",
    gql(WATCH_USER.replace("databaseId}", "id:databaseId}"), {
      login: "octo",
    }),
  ],
  [
    "WatchUser, named operation",
    gql(WATCH_USER.replace("query(", "query U("), { login: "octo" }),
  ],
  [
    "WatchUser, a second root",
    gql(WATCH_USER.replace("databaseId}}", "databaseId} viewer{login}}"), {
      login: "octo",
    }),
  ],
  [
    "a user root with a literal login",
    gql(`{ user(login: "octo") { login } }`),
  ],
  [
    "a user root with the same variable, other spacing",
    gql(`query($login: String!) { user(login: $login) { login databaseId } }`, {
      login: "octo",
    }),
  ],
  [
    "aliased repository: user",
    gql(`{ repository: user(login: "octo") { login databaseId } }`),
  ],
  [
    "WatchUser with an extra variable",
    gql(WATCH_USER, { login: "octo", x: 1 }),
  ],
  ["WatchUser with name instead of login", gql(WATCH_USER, { name: "octo" })],
  ["WatchUser without variables", gql(WATCH_USER, {})],
  ["WatchUser with null variables", gql(WATCH_USER, null)],
  ["WatchUser with array variables", gql(WATCH_USER, ["octo"])],
  ["WatchUser with a numeric login", gql(WATCH_USER, { login: 1 })],
  ["WatchUser with a null login", gql(WATCH_USER, { login: null })],
  ["WatchUser with a list login", gql(WATCH_USER, { login: ["octo"] })],
  ...[
    "",
    "-octo",
    "octo-",
    "_octo",
    "octo_",
    "a".repeat(40),
    "oc to",
    " octo",
    "octo ",
    "octo\n",
    "@octo",
    "oc.to",
    "oc/to",
    "octo%20",
    "\u212Aelvin",
    "\uFF4F\uFF43\uFF54\uFF4F",
    "octo\u0000",
  ].map((login): [string, Request] => [
    `WatchUser with the login ${JSON.stringify(login)}`,
    gql(WATCH_USER, { login }),
  ]),
];

test("GraphQL: only exact shared mutations; queries read only repository and viewer", () => {
  for (const [name, request] of REFUSED_GRAPHQL)
    assert.equal(idOf(request), undefined, name);
  assert.equal(
    idOf(
      gql(
        `{ viewer { login } }`,
        Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`v${i}`, i])),
      ),
    ),
    "graphql.query",
  );
  assert.equal(
    idOf(gql(`{ viewer { login } }${" ".repeat(64 * 1024 - 20)}`)),
    "graphql.query",
  );
});

test("updateRefs only deletes one branch", () => {
  const refused: [string, unknown][] = [
    ["a non-zero afterOid", deleteRefInput({ afterOid: OID })],
    ["a tag", deleteRefInput({ name: "refs/tags/v1" })],
    ["a bare ref", deleteRefInput({ name: BRANCH })],
    ["an unsafe branch", deleteRefInput({ name: "refs/heads/a..b" })],
    ["no force", deleteRefInput({ force: false })],
    [
      "an upper-case beforeOid",
      deleteRefInput({ beforeOid: OID.toUpperCase() }),
    ],
    ["an extra key", deleteRefInput({ x: 1 })],
    [
      "two updates",
      {
        input: {
          repositoryId: REPO_NODE,
          refUpdates: [
            deleteRefInput().input.refUpdates[0],
            deleteRefInput({ name: "refs/heads/other" }).input.refUpdates[0],
          ],
        },
      },
    ],
    ["no updates", { input: { repositoryId: REPO_NODE, refUpdates: [] } }],
    [
      "an extra input key",
      { input: { ...deleteRefInput().input, clientMutationId: "x" } },
    ],
  ];
  for (const [name, variables] of refused)
    assert.equal(idOf(gql(DELETE_REF, variables)), undefined, name);
});

test("the request's shape: exact keys, methods, path form, ETag and caps", () => {
  const invalid: Request[] = [
    { method: "GET", path: repo, userId: "u2" } as Request,
    { method: "HEAD", path: repo },
    { method: "get", path: repo },
    { method: "GET", path: `https://api.github.com${repo}` },
    { method: "GET", path: `//api.github.com${repo}` },
    { method: "GET", path: `${repo}?per_page=1` },
    { method: "GET", path: `${repo}#x` },
    { method: "GET", path: "repos/o/r" },
    { method: "GET", path: `${repo}/pulls`, query: { per_page: 1 } as never },
    { method: "GET", path: `${repo}/pulls`, query: ["x"] as never },
    { method: "GET", path: repo, ifNoneMatch: "abc" },
    { method: "GET", path: repo, ifNoneMatch: `"${"a".repeat(255)}"` },
    {
      method: "POST",
      path: `${repo}/pulls`,
      body: { title: "x".repeat(1024 * 1024) },
    },
  ];
  for (const request of invalid)
    assert.equal(
      idOf(request),
      "invalid",
      JSON.stringify(request).slice(0, 200),
    );
  assert.throws(
    () =>
      decodeGithubApiRequest({
        json: { method: "GET", path: repo },
        text: { x: "" },
      }),
    WorkerMethodError,
  );
  assert.equal(
    idOf({ method: "GET", path: repo, ifNoneMatch: 'W/"abc"' }),
    "repo.get",
  );
});

// --- the call --------------------------------------------------------------

let fake: GithubFake;
beforeAll(async () => {
  fake = await startGithubFake();
});
afterAll(() => fake.close());
afterEach(() => fake.reset());

/** A vault that answers as told and counts its calls. */
function stubVault(
  answer: () => IntegrationRecord | Promise<IntegrationRecord> = view,
) {
  const calls: { userId: string; integration: string }[] = [];
  return {
    calls,
    port: {
      integrationGet: async (userId: string, integration: string) => {
        calls.push({ userId, integration });
        return await answer();
      },
    },
  };
}

function edge(
  vault = stubVault(),
  limits: Partial<GithubApiLimits> = {},
  toolOff: (userId: string, tool: string) => boolean = () => false,
): { api: ReturnType<typeof createGithubApi>; logs: string[] } {
  const logs: string[] = [];
  const api = createGithubApi({
    toolOff,
    vault: vault.port,
    log: (line) => logs.push(line),
    endpoint: fake.endpoint,
    limits,
  });
  return { api, logs };
}

const CLIENT = { id: "c_fake", userId: "u1" };

async function failure(
  promise: Promise<unknown>,
): Promise<{ code: string; message: string }> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof WorkerMethodError, String(err));
    return { code: err.code, message: err.message };
  }
  assert.fail("the call did not fail");
}

const answer: GithubResponder = (_seen, res) => {
  res.raw.writeHead(200, {
    "content-type": "application/json",
    etag: '"fake-etag"',
    link: '<https://api.github.com/x?page=2>; rel="next"',
    "x-ratelimit-remaining": "4999",
    "x-ratelimit-reset": "1700000000",
    "x-ratelimit-resource": "core",
    "x-oauth-scopes": "repo",
    "set-cookie": "a=b",
    location: "https://elsewhere.test/",
  });
  res.raw.end('{"ok":true}');
};

test("the call rebuilds the head from scratch with the user's token and answers five headers, body and login", async () => {
  fake.script.other = answer;
  fake.script.repo = answer;
  const vault = stubVault();
  const { api, logs } = edge(vault);
  const result = await api.call(
    payloadOf({
      method: "GET",
      path: `${repo}/pulls`,
      query: { state: "open", head: `${OWNER}:${BRANCH}` },
      ifNoneMatch: '"prior"',
    }),
    CLIENT,
    new AbortController().signal,
  );
  assert.deepEqual(result.json, {
    status: 200,
    headers: {
      etag: '"fake-etag"',
      link: '<https://api.github.com/x?page=2>; rel="next"',
      "x-ratelimit-remaining": "4999",
      "x-ratelimit-reset": "1700000000",
      "x-ratelimit-resource": "core",
    },
    body: '{"ok":true}',
    login: LOGIN,
  });
  assert.deepEqual(vault.calls, [{ userId: "u1", integration: "github" }]);
  assert.equal(fake.seen.length, 1);
  const seen = fake.seen[0]!;
  assert.equal(seen.servername, "api.github.com");
  assert.equal(seen.host, "api.github.com");
  assert.equal(
    seen.path,
    `${repo}/pulls?state=open&head=${OWNER}%3Afeature%2Ffake-branch`,
  );
  assert.equal(seen.bearer, TOKEN);
  assert.deepEqual(Object.keys(seen.headers).sort(), [
    "accept",
    "authorization",
    "connection",
    "host",
    "if-none-match",
    "user-agent",
    "x-github-api-version",
  ]);
  assert.equal(seen.headers["accept"], "application/vnd.github+json");
  assert.equal(seen.headers["x-github-api-version"], "2022-11-28");
  assert.equal(seen.headers["user-agent"], "pandeck-gateway");
  assert.equal(seen.headers["if-none-match"], '"prior"');
  assert.match(
    logs.join("\n"),
    /^github\.api: pulls\.list 200 \d+ms via user$/,
  );

  // A body goes as JSON with its type and length; GraphQL included.
  await api.call(
    payloadOf(gql(MARK_READY, { id: NODE })),
    CLIENT,
    new AbortController().signal,
  );
  const post = fake.seen[1]!;
  assert.equal(post.method, "POST");
  assert.equal(post.path, "/graphql");
  assert.deepEqual(JSON.parse(post.body), {
    query: MARK_READY,
    variables: { id: NODE },
  });
  assert.equal(post.headers["content-type"], "application/json");
  assert.equal(
    post.headers["content-length"],
    String(Buffer.byteLength(post.body)),
  );
  assert.equal(post.headers["if-none-match"], undefined);
  assert.equal(post.bearer, TOKEN);
});

test("each vault outcome maps to its code with its fixed text, and GitHub is never called", async () => {
  const cases: [
    string,
    () => IntegrationRecord | Promise<IntegrationRecord>,
    string,
  ][] = [
    ["absent", () => ({ ok: false, absent: true }), "github_not_connected"],
    ["rejected", () => ({ ok: false, rejected: true }), "github_reconnect"],
    ["locked", () => ({ ok: false, locked: true }), "vault_locked"],
    [
      "unavailable",
      () => ({ ok: false, unavailable: true }),
      "vault_unavailable",
    ],
    [
      "a rejection",
      () => Promise.reject(new Error(TOKEN)),
      "vault_unavailable",
    ],
    [
      "an Atlassian view",
      () => ({
        ok: true,
        credential: JSON.stringify({
          kind: "atlassian-oauth",
          accessToken: TOKEN,
        }),
      }),
      "vault_unavailable",
    ],
    ["not JSON", () => ({ ok: true, credential: "{" }), "vault_unavailable"],
    ["a bad login", () => view("bad login"), "vault_unavailable"],
    ["a bad token", () => view(LOGIN, "has space"), "vault_unavailable"],
  ];
  for (const [name, outcome, code] of cases) {
    const vault = stubVault(outcome);
    const { api, logs } = edge(vault);
    const refused = await failure(
      api.call(
        payloadOf({ method: "GET", path: repo }),
        CLIENT,
        new AbortController().signal,
      ),
    );
    assert.equal(refused.code, code, name);
    assert.equal(
      refused.message,
      GITHUB_API_FAILURES[code as keyof typeof GITHUB_API_FAILURES],
    );
    assert.equal(vault.calls.length, 1, name);
    assert.deepEqual(
      logs.map((line) => line.replace(/\d+ms via none$/, "")),
      [`github.api: repo.get ${code} `],
    );
  }
  assert.equal(fake.seen.length, 0);
});

test("a vault that never answers is bounded: vault_unavailable at vaultMs", async () => {
  const vault = stubVault(() => new Promise<IntegrationRecord>(() => {}));
  const { api } = edge(vault, { vaultMs: 100 });
  const started = Date.now();
  const refused = await failure(
    api.call(
      payloadOf({ method: "GET", path: repo }),
      CLIENT,
      new AbortController().signal,
    ),
  );
  assert.equal(refused.code, "vault_unavailable");
  assert.ok(Date.now() - started < 2_000);
  assert.equal(api.inFlight, 0);
  assert.equal(fake.seen.length, 0);
});

test("a redirect, a 304, a 401 and a 5xx are answers, passed on unchanged", async () => {
  const { api } = edge();
  for (const status of [301, 304, 401, 404, 422, 502]) {
    fake.reset();
    fake.script.repo = (_seen, res) => {
      res.raw.writeHead(status, {
        location: "https://api.github.com/repositories/1",
        "content-type": "application/json",
      });
      res.raw.end(status === 304 ? undefined : `{"message":"fake ${status}"}`);
    };
    const result = await api.call(
      payloadOf({ method: "GET", path: repo }),
      CLIENT,
      new AbortController().signal,
    );
    assert.deepEqual(result.json, {
      status,
      headers: {},
      body: status === 304 ? "" : `{"message":"fake ${status}"}`,
      login: LOGIN,
    });
    // No redirect followed.
    assert.equal(fake.seen.length, 1);
  }
});

test("an answer over the cap is github_too_large; one at the cap passes", async () => {
  const { api, logs } = edge(stubVault(), { maxAnswerBytes: 4096 });
  fake.script.repo = (_seen, res) => {
    res.raw.writeHead(200);
    res.raw.end("x".repeat(4096));
  };
  const ok = await api.call(
    payloadOf({ method: "GET", path: repo }),
    CLIENT,
    new AbortController().signal,
  );
  assert.equal((ok.json as { body: string }).body.length, 4096);
  fake.script.repo = (_seen, res) => {
    res.raw.writeHead(200);
    res.raw.end("x".repeat(4097));
  };
  const refused = await failure(
    api.call(
      payloadOf({ method: "GET", path: repo }),
      CLIENT,
      new AbortController().signal,
    ),
  );
  assert.equal(refused.code, "github_too_large");
  assert.match(
    logs.at(-1)!,
    /^github\.api: repo\.get github_too_large \d+ms via user$/,
  );
  assert.equal(api.inFlight, 0);
});

test("GitHub success and error echoes are scrubbed and matching allowlisted headers omitted", async () => {
  for (const status of [200, 422]) {
    const token = syntheticEchoSecret(`github user ${status}`);
    const forms = oracleForms({ accessToken: token });
    const { api } = edge(stubVault(() => view(LOGIN, token)));
    fake.script.repo = (_seen, res) => {
      res.raw.writeHead(status, {
        etag: forms[1]!,
        link: forms[2]!,
        "x-ratelimit-resource": token.slice(3, 19),
        "x-ratelimit-remaining": "3000",
      });
      res.raw.end(forms.join("~"));
    };
    const got = decodeGithubApiAnswer(
      await api.call(
        payloadOf({ method: "GET", path: `/repos/${OWNER}/${REPO}` }),
        CLIENT,
        new AbortController().signal,
      ),
    );
    assert.equal(got.status, status);
    assert.ok(Object.keys(got.headers).join() === "x-ratelimit-remaining");
    assert.ok(!hasEcho(got.body, token));
    assert.ok(got.body === forms.map(() => "[redacted]").join("~"));
  }
});

test("GitHub growth stays under the cap, and an unsafe scrub uses the fixed failure", async () => {
  const request = payloadOf({ method: "GET", path: `/repos/${OWNER}/${REPO}` });
  const c = new AbortController().signal;
  const { api } = edge(
    stubVault(() => view(LOGIN, "7")),
    { maxAnswerBytes: 100 },
  );
  fake.script.repo = (_seen, res) => res.raw.end(echoGrowth(100));
  const got = decodeGithubApiAnswer(await api.call(request, CLIENT, c));
  assert.equal(got.body.length, 100);
  assert.ok(!hasEcho(got.body, "7"));
  fake.script.repo = (_seen, res) => res.raw.end(echoGrowth(101));
  assert.equal(
    (await failure(api.call(request, CLIENT, c))).code,
    "github_too_large",
  );

  const token = "redact";
  const unsafe = edge(stubVault(() => view(LOGIN, token)));
  fake.script.repo = (_seen, res) => res.raw.end(token);
  const denied = await failure(unsafe.api.call(request, CLIENT, c));
  assert.equal(denied.code, "github_unreachable");
  assert.equal(denied.message, GITHUB_API_FAILURES.github_unreachable);
  assert.ok(unsafe.logs[0]?.includes("credential_echo"));
  assert.ok(!unsafe.logs.some((line) => hasEcho(line, token)));
});

test("the deadline ends a silent GitHub: github_unreachable, logged as timeout", async () => {
  const { api, logs } = edge(stubVault(), { deadlineMs: 150 });
  const held = fake.hold("repo");
  const refused = await failure(
    api.call(
      payloadOf({ method: "GET", path: repo }),
      CLIENT,
      new AbortController().signal,
    ),
  );
  held.release();
  assert.equal(refused.code, "github_unreachable");
  assert.match(logs.at(-1)!, /^github\.api: repo\.get timeout \d+ms via user$/);
  assert.equal(api.inFlight, 0);
});

test("a cancel aborts the request to GitHub and frees the slot", async () => {
  const { api, logs } = edge();
  const held = fake.hold("repo");
  const cancel = new AbortController();
  const call = failure(
    api.call(payloadOf({ method: "GET", path: repo }), CLIENT, cancel.signal),
  );
  await held.arrived;
  assert.equal(api.inFlight, 1);
  cancel.abort();
  const refused = await call;
  held.release();
  assert.equal(refused.code, "github_unreachable");
  assert.match(
    logs.at(-1)!,
    /^github\.api: repo\.get cancelled \d+ms via user$/,
  );
  assert.equal(api.inFlight, 0);

  // Cancelled while the vault answers: GitHub is never called.
  fake.reset();
  let answerVault!: (record: IntegrationRecord) => void;
  const slow = stubVault(
    () => new Promise<IntegrationRecord>((done) => (answerVault = done)),
  );
  const second = edge(slow);
  const early = new AbortController();
  const pending = failure(
    second.api.call(
      payloadOf({ method: "GET", path: repo }),
      CLIENT,
      early.signal,
    ),
  );
  await new Promise((done) => setImmediate(done));
  early.abort();
  answerVault(view());
  assert.equal((await pending).code, "github_unreachable");
  assert.equal(fake.seen.length, 0);
});

test("busy at the 9th call per client and the 33rd per edge, before the vault", async () => {
  const releases: (() => void)[] = [];
  const vault = stubVault(
    () =>
      new Promise<IntegrationRecord>((done) =>
        releases.push(() => done({ ok: false, absent: true })),
      ),
  );
  const { api } = edge(vault);
  const request = payloadOf({ method: "GET", path: repo });
  const signal = new AbortController().signal;
  const calls = Array.from({ length: 8 }, () =>
    failure(api.call(request, CLIENT, signal)),
  );
  await new Promise((done) => setImmediate(done));
  assert.equal(vault.calls.length, 8);
  const ninth = await failure(api.call(request, CLIENT, signal));
  assert.equal(ninth.code, "github_busy");
  assert.equal(ninth.message, GITHUB_API_FAILURES.github_busy);
  assert.equal(vault.calls.length, 8);
  // Other clients fill the edge to 32; the 33rd is busy.
  for (let c = 1; c < 4; c++)
    for (let i = 0; i < 8; i++)
      calls.push(
        failure(api.call(request, { id: `c_other${c}`, userId: "u1" }, signal)),
      );
  await new Promise((done) => setImmediate(done));
  assert.equal(api.inFlight, 32);
  const over = await failure(
    api.call(request, { id: "c_fifth", userId: "u1" }, signal),
  );
  assert.equal(over.code, "github_busy");
  assert.equal(vault.calls.length, 32);
  for (const release of releases) release();
  for (const call of calls)
    assert.equal((await call).code, "github_not_connected");
  assert.equal(api.inFlight, 0);
  // Free again: the next call reaches the vault.
  const again = failure(api.call(request, CLIENT, signal));
  await new Promise((done) => setImmediate(done));
  assert.equal(vault.calls.length, 33);
  releases.at(-1)!();
  assert.equal((await again).code, "github_not_connected");
});

test("every refusal costs 0 vault and 0 GitHub calls, is a typed failure without the marker, and logs only its id and code", async () => {
  const vault = stubVault();
  const { api, logs } = edge(vault);
  const refused = [...NEAR_MISSES, ...REFUSED_GRAPHQL].map(
    ([, request]) => request,
  );
  refused.push({ method: "GET", path: repo, userId: "u2" } as Request);
  for (const request of refused) {
    const outcome = await failure(
      api.call(payloadOf(request), CLIENT, new AbortController().signal),
    );
    assert.ok(
      ["github_not_allowed", "invalid_params"].includes(outcome.code),
      outcome.code,
    );
    if (outcome.code === "github_not_allowed")
      assert.equal(outcome.message, GITHUB_API_FAILURES.github_not_allowed);
    assert.ok(!outcome.message.includes(GATEWAY_REFUSAL_MARKER));
  }
  assert.equal(vault.calls.length, 0);
  assert.equal(fake.seen.length, 0);
  assert.equal(logs.length, refused.length);
  for (const line of logs)
    assert.match(
      line,
      /^github\.api: none (github_not_allowed|invalid_params) \d+ms via none$/,
    );
  for (const text of Object.values(GITHUB_API_FAILURES))
    assert.ok(!text.includes(GATEWAY_REFUSAL_MARKER));
});

test("Task-1551: a request tagged with a tool the user turned off is github_tool_off after the allowlist, at 0 vault and 0 GitHub calls", async () => {
  fake.script.other = answer;
  fake.script.repo = answer;
  const vault = stubVault();
  const asked: [string, string][] = [];
  const { api, logs } = edge(vault, {}, (userId, tool) => {
    asked.push([userId, tool]);
    return userId === "u1" && tool === "github_mutate_issue";
  });
  const signal = new AbortController().signal;
  const labelsAdd = {
    method: "POST",
    path: `${repo}/issues/12/labels`,
    body: { labels: [LABEL] },
  };
  const refused = await failure(
    api.call(
      payloadOf({ ...labelsAdd, tool: "github_mutate_issue" }),
      CLIENT,
      signal,
    ),
  );
  assert.deepEqual(refused, {
    code: "github_tool_off",
    message: "This tool is turned off for Pandeck on the gateway page.",
  });
  assert.equal(refused.message, GITHUB_API_FAILURES.github_tool_off);
  assert.ok(!refused.message.includes(GATEWAY_REFUSAL_MARKER));
  assert.deepEqual(asked, [["u1", "github_mutate_issue"]]);
  assert.equal(vault.calls.length, 0);
  assert.equal(fake.seen.length, 0);
  assert.equal(api.inFlight, 0);
  assert.match(
    logs.at(-1)!,
    /^github\.api: issues\.labelsAdd github_tool_off \d+ms via none$/,
  );

  // A disallowed request is refused by the allowlist first: the tag is not
  // consulted.
  const notAllowed = await failure(
    api.call(
      payloadOf({
        method: "GET",
        path: "/user/emails",
        tool: "github_mutate_issue",
      }),
      CLIENT,
      signal,
    ),
  );
  assert.equal(notAllowed.code, "github_not_allowed");
  assert.equal(asked.length, 1);

  // The same tool for another user, another tool, and no tag all go out.
  await api.call(
    payloadOf({ ...labelsAdd, tool: "github_mutate_issue" }),
    { id: "c_other", userId: "u2" },
    signal,
  );
  await api.call(
    payloadOf({ method: "GET", path: repo, tool: "github_get_ref_checks" }),
    CLIENT,
    signal,
  );
  await api.call(payloadOf(labelsAdd), CLIENT, signal);
  assert.equal(fake.seen.length, 3);
  assert.equal(vault.calls.length, 3);
  // The tag is attribution only: nothing of it reaches GitHub.
  for (const seen of fake.seen)
    assert.ok(!JSON.stringify(seen).includes("github_mutate_issue"));
  assert.deepEqual(asked.slice(1), [
    ["u2", "github_mutate_issue"],
    ["u1", "github_get_ref_checks"],
  ]);
});

test("Task-1551: `tool` decodes only as a Pandeck-hosted tool name; anything else is invalid_params before any effect", async () => {
  assert.deepEqual(
    decodeGithubApiRequest(
      payloadOf({ method: "GET", path: repo, tool: "github_get_ref_checks" }),
    ),
    { method: "GET", path: repo, query: {}, tool: "github_get_ref_checks" },
  );
  assert.equal(
    "tool" in decodeGithubApiRequest(payloadOf({ method: "GET", path: repo })),
    false,
  );
  const vault = stubVault();
  const { api } = edge(vault, {}, () => true);
  for (const tool of [
    "jira_get_issue",
    "github_list_notifications",
    "github_watch_pull_request_checks",
    "",
    7,
    null,
    ["github_mutate_issue"],
  ]) {
    const outcome = await failure(
      api.call(
        payloadOf({ method: "GET", path: repo, tool } as unknown as Request),
        CLIENT,
        new AbortController().signal,
      ),
    );
    assert.equal(outcome.code, "invalid_params", String(tool));
  }
  assert.equal(vault.calls.length, 0);
  assert.equal(fake.seen.length, 0);
});

test("F003: a type qualifier counts only outside quotes; unmatched or escaped quotes are refused", () => {
  const search = (q: string): Request => ({
    method: "GET",
    path: "/search/issues",
    query: { q },
  });
  const accepted = [
    `"crash report" is:pr`,
    `is:issue label:"good first issue"`,
    `"is:pr" type:issue`,
    `crash "a b"\tIS:PR`,
  ];
  for (const q of accepted) assert.equal(idOf(search(q)), "search.issues", q);
  const refused = [
    // Inside a quoted phrase.
    `"is:pr"`,
    `"crash is:pr report" repo:${OWNER}/${REPO}`,
    `label:"x is:issue"`,
    // Glued to a phrase: one word with it.
    `"crash"is:pr`,
    `is:pr"crash"`,
    // Unmatched.
    `is:pr "crash`,
    `crash" is:pr`,
    `"a" "b is:pr`,
    // Escaped: GitHub might read the phrase as still open.
    `"a \\" is:pr "b"`,
    `"x\\" is:pr`,
  ];
  for (const q of refused) assert.equal(idOf(search(q)), undefined, q);
});

test("F002: a `__proto__` query key, alone or beside an allowed one, is refused at 0 vault and 0 GitHub calls", async () => {
  const vault = stubVault();
  const { api, logs } = edge(vault);
  // The wire's JSON.parse makes `__proto__` an own key, as here.
  const queries = ['{"__proto__":"x"}', '{"per_page":"10","__proto__":"x"}'];
  for (const query of queries) {
    const payload: Payload = {
      json: JSON.parse(
        `{"method":"GET","path":"${repo}/pulls","query":${query}}`,
      ) as unknown,
    };
    assert.ok(Object.hasOwn(payload.json as object, "query"));
    const outcome = await failure(
      api.call(payload, CLIENT, new AbortController().signal),
    );
    assert.equal(outcome.code, "github_not_allowed", query);
    assert.equal(outcome.message, GITHUB_API_FAILURES.github_not_allowed);
    assert.ok(
      Object.keys(decodeGithubApiRequest(payload).query).includes("__proto__"),
    );
  }
  assert.equal(vault.calls.length, 0);
  assert.equal(fake.seen.length, 0);
  assert.deepEqual(
    logs.map((line) => line.replace(/\d+ms via none$/, "ms")),
    [
      "github.api: none github_not_allowed ms",
      "github.api: none github_not_allowed ms",
    ],
  );
});

test("log lines meet AC4 and hold no owner, repository, number, branch, id, query or token", async () => {
  fake.script.other = githubJson(200, { ok: true });
  fake.script.repo = githubJson(200, { ok: true });
  fake.script.user = githubJson(200, { login: LOGIN });
  const vault = stubVault();
  const { api, logs } = edge(vault);
  for (const [, request] of ACCEPTED)
    await api.call(payloadOf(request), CLIENT, new AbortController().signal);
  await failure(
    api.call(
      payloadOf(NEAR_MISSES[0]![1]),
      CLIENT,
      new AbortController().signal,
    ),
  );
  assert.equal(logs.length, ACCEPTED.length + 1);
  for (const line of logs) {
    assert.match(line, LOG_RE);
    for (const value of [
      OWNER,
      REPO,
      "fake-branch",
      OID,
      UUID,
      NODE,
      REPO_NODE,
      "7001",
      SECRET_QUERY,
      THREAD,
      LABEL,
      "area",
      "9001",
      "9002",
      "9003",
      TOKEN,
      LOGIN,
      CLIENT.id,
      CLIENT.userId,
    ])
      assert.ok(!line.includes(value), `${line} holds ${value}`);
  }
  assert.ok(logs.some((line) => line.startsWith("github.api: none ")));
  // Every request carried the user's token, and only it.
  assert.equal(fake.seen.length, ACCEPTED.length);
  for (const seen of fake.seen)
    assert.equal(seen.headers.authorization, `Bearer ${TOKEN}`);
});

test("Task-1450: DELETE bodies go with their type and length, a label's `/` arrives encoded, and each write carries the user's token", async () => {
  fake.script.other = githubJson(200, { ok: true });
  const vault = stubVault();
  const { api, logs } = edge(vault);
  const requests: Request[] = [
    {
      method: "DELETE",
      path: `${repo}/pulls/12/requested_reviewers`,
      body: { reviewers: ["fake-user"], team_reviewers: ["fake-team"] },
    },
    {
      method: "DELETE",
      path: `${repo}/issues/12/assignees`,
      body: { assignees: ["fake-user"] },
    },
    { method: "DELETE", path: `${repo}/issues/12/labels/area%2Fui` },
    {
      method: "DELETE",
      path: `${repo}/issues/12/labels/${encodeURIComponent("ünïcode 100%")}`,
    },
    gql(RESOLVE_REVIEW_THREAD, { threadId: THREAD }),
    { method: "POST", path: `${repo}/actions/runs/9002/rerun`, body: {} },
  ];
  for (const request of requests)
    await api.call(payloadOf(request), CLIENT, new AbortController().signal);
  assert.equal(fake.seen.length, requests.length);
  const [reviewers, assignees, slash, unicode, resolve, rerun] = fake.seen;
  for (const [seen, request] of [
    [reviewers!, requests[0]!],
    [assignees!, requests[1]!],
  ] as const) {
    assert.equal(seen.method, "DELETE");
    assert.equal(seen.path, request.path);
    assert.deepEqual(JSON.parse(seen.body), request.body);
    assert.equal(seen.headers["content-type"], "application/json");
    assert.equal(
      seen.headers["content-length"],
      String(Buffer.byteLength(seen.body)),
    );
  }
  assert.equal(slash!.path, `${repo}/issues/12/labels/area%2Fui`);
  assert.equal(
    unicode!.path,
    `${repo}/issues/12/labels/%C3%BCn%C3%AFcode%20100%25`,
  );
  for (const seen of [slash!, unicode!]) {
    assert.equal(seen.body, "");
    assert.equal(seen.headers["content-type"], undefined);
  }
  assert.deepEqual(JSON.parse(resolve!.body), {
    query: RESOLVE_REVIEW_THREAD,
    variables: { threadId: THREAD },
  });
  assert.equal(rerun!.body, "{}");
  for (const seen of fake.seen) assert.equal(seen.bearer, TOKEN);
  assert.equal(vault.calls.length, requests.length);
  assert.deepEqual(
    logs.map((line) => line.replace(/ \d+ms /, " ms ")),
    [
      "github.api: pulls.reviewersSet 200 ms via user",
      "github.api: issues.assignees 200 ms via user",
      "github.api: issues.labelRemove 200 ms via user",
      "github.api: issues.labelRemove 200 ms via user",
      "github.api: graphql.resolveThread 200 ms via user",
      "github.api: actions.rerun 200 ms via user",
    ],
  );
});

test("Task-1450: a new write id on the PAT route follows the identity table; a refusal sends nothing", async () => {
  // A classic token's shape, its prefix joined at run time.
  const pat = ["gh", "p_"].join("") + "FAKEPATAPIT1450SENTINEL".padEnd(40, "0");
  const me = { login: LOGIN, id: 101 };
  const connection = (githubUserId: number): IntegrationRecord => ({
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: LOGIN,
      githubUserId,
      accessToken: TOKEN,
    }),
  });
  const patRecord: IntegrationRecord = {
    ok: true,
    credential: encodeGithubPatRecord({
      login: me.login,
      githubUserId: me.id,
      tokenKind: githubPatKind(pat)!,
      token: pat,
      addedAt: 1_900_000_000_000,
    }),
  };
  const request: Request & { credential: "pat" } = {
    method: "POST",
    path: `${repo}/pulls/12/reviews`,
    body: { event: "APPROVE" },
    credential: "pat",
  };
  const cases: {
    name: string;
    pat: IntegrationRecord;
    github: IntegrationRecord;
    sent?: string;
    code?: string;
  }[] = [
    { name: "same id", pat: patRecord, github: connection(me.id), sent: pat },
    {
      name: "no connection",
      pat: patRecord,
      github: { ok: false, absent: true },
      sent: pat,
    },
    {
      name: "no token: the connection",
      pat: { ok: false, absent: true },
      github: connection(me.id),
      sent: TOKEN,
    },
    {
      name: "other id",
      pat: patRecord,
      github: connection(202),
      code: "github_pat_other_user",
    },
    {
      name: "rejected connection",
      pat: patRecord,
      github: { ok: false, rejected: true },
      code: "github_identity_unproven",
    },
  ];
  fake.script.other = githubJson(200, { ok: true });
  for (const row of cases) {
    fake.reset();
    fake.script.other = githubJson(200, { ok: true });
    const reads: string[] = [];
    const logs: string[] = [];
    const api = createGithubApi({
      toolOff: () => false,
      vault: {
        integrationGet: async (_userId: string, integration: string) => {
          reads.push(integration);
          return integration === "github-pat" ? row.pat : row.github;
        },
      },
      githubPersonalTokens: true,
      log: (line) => logs.push(line),
      endpoint: fake.endpoint,
    });
    const call = api.call(
      payloadOf(request),
      CLIENT,
      new AbortController().signal,
    );
    if (row.code) {
      assert.equal((await failure(call)).code, row.code, row.name);
      assert.equal(fake.seen.length, 0, row.name);
      assert.match(
        logs[0]!,
        new RegExp(
          `^github\\.api: pulls\\.reviewCreate ${row.code} \\d+ms via none$`,
        ),
        row.name,
      );
    } else {
      await call;
      assert.equal(fake.seen.length, 1, row.name);
      assert.equal(fake.seen[0]!.bearer, row.sent, row.name);
      assert.match(
        logs[0]!,
        new RegExp(
          `^github\\.api: pulls\\.reviewCreate 200 \\d+ms via ${row.sent === pat ? "pat" : "user"}$`,
        ),
        row.name,
      );
    }
    assert.deepEqual(reads, ["github-pat", "github"], row.name);
    for (const line of logs) assert.ok(!line.includes(pat), row.name);
  }
});

test("reply Watch: the review comment read reaches GitHub as sent on the user and the PAT route, its validator and Link passed on, logged only by id", async () => {
  const pat = ["gh", "p_"].join("") + "FAKEPATREVIEWCOMMENTS".padEnd(40, "0");
  const patRecord: IntegrationRecord = {
    ok: true,
    credential: encodeGithubPatRecord({
      login: LOGIN,
      githubUserId: 101,
      tokenKind: githubPatKind(pat)!,
      token: pat,
      addedAt: 1_900_000_000_000,
    }),
  };
  const connection: IntegrationRecord = {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: LOGIN,
      githubUserId: 101,
      accessToken: TOKEN,
    }),
  };
  // Twelve digits, the most a number segment takes: a short number such as 12
  // also matches the logged elapsed time (12ms, 112ms), this one only after
  // some 29 years, so its absence from the log proves the number unlogged.
  const pull = "918273645501";
  const request: Request = {
    method: "GET",
    path: `${repo}/pulls/${pull}/comments`,
    query: { per_page: "100", page: "2" },
    ifNoneMatch: '"prior"',
  };
  for (const credential of [undefined, "pat"] as const) {
    fake.reset();
    fake.script.other = answer;
    fake.script.repo = answer;
    const logs: string[] = [];
    const api = createGithubApi({
      toolOff: () => false,
      vault: {
        integrationGet: async (_userId: string, integration: string) =>
          integration === "github-pat" ? patRecord : connection,
      },
      githubPersonalTokens: true,
      log: (line) => logs.push(line),
      endpoint: fake.endpoint,
    });
    const result = await api.call(
      payloadOf({ ...request, ...(credential ? { credential } : {}) }),
      CLIENT,
      new AbortController().signal,
    );
    const json = result.json as { status: number; headers: object };
    assert.equal(json.status, 200);
    assert.deepEqual(json.headers, {
      etag: '"fake-etag"',
      link: '<https://api.github.com/x?page=2>; rel="next"',
      "x-ratelimit-remaining": "4999",
      "x-ratelimit-reset": "1700000000",
      "x-ratelimit-resource": "core",
    });
    assert.equal(fake.seen.length, 1);
    const seen = fake.seen[0]!;
    assert.equal(seen.method, "GET");
    assert.equal(
      seen.path,
      `${repo}/pulls/${pull}/comments?per_page=100&page=2`,
    );
    assert.equal(seen.headers["if-none-match"], '"prior"');
    assert.equal(seen.body, "");
    assert.equal(seen.bearer, credential ? pat : TOKEN);
    assert.deepEqual(logs.length, 1);
    assert.match(
      logs[0]!,
      new RegExp(
        `^github\\.api: pulls\\.reviewComments 200 \\d+ms via ${credential ? "pat" : "user"}$`,
      ),
    );
    for (const value of [OWNER, REPO, pull, TOKEN, pat, LOGIN])
      assert.ok(!logs[0]!.includes(value), value);
  }
});

test("comment Watch: the username read reaches GitHub byte for byte on the user and the PAT route, its answer passed on, logged only by id", async () => {
  const pat = ["gh", "p_"].join("") + "FAKEPATWATCHUSER".padEnd(40, "0");
  const patRecord: IntegrationRecord = {
    ok: true,
    credential: encodeGithubPatRecord({
      login: LOGIN,
      githubUserId: 101,
      tokenKind: githubPatKind(pat)!,
      token: pat,
      addedAt: 1_900_000_000_000,
    }),
  };
  const connection: IntegrationRecord = {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: LOGIN,
      githubUserId: 101,
      accessToken: TOKEN,
    }),
  };
  // A name no log line holds by chance, in either case.
  const watched = "Fake-Watched_Person9";
  const user = JSON.stringify({
    data: { user: { login: "fake-watched_person9", databaseId: 918_273_645 } },
  });
  const body = { query: WATCH_USER, variables: { login: watched } };
  for (const credential of [undefined, "pat"] as const) {
    fake.reset();
    fake.script.other = (_seen, res) => {
      res.raw.writeHead(200, {
        "content-type": "application/json",
        "x-ratelimit-remaining": "4998",
        "x-ratelimit-reset": "1700000000",
        "x-ratelimit-resource": "graphql",
      });
      res.raw.end(user);
    };
    const logs: string[] = [];
    const api = createGithubApi({
      toolOff: () => false,
      vault: {
        integrationGet: async (_userId: string, integration: string) =>
          integration === "github-pat" ? patRecord : connection,
      },
      githubPersonalTokens: true,
      log: (line) => logs.push(line),
      endpoint: fake.endpoint,
    });
    const result = await api.call(
      payloadOf({
        method: "POST",
        path: "/graphql",
        body,
        ...(credential ? { credential } : {}),
      }),
      CLIENT,
      new AbortController().signal,
    );
    assert.deepEqual(result.json, {
      status: 200,
      headers: {
        "x-ratelimit-remaining": "4998",
        "x-ratelimit-reset": "1700000000",
        "x-ratelimit-resource": "graphql",
      },
      body: user,
      login: LOGIN,
    });
    assert.equal(fake.seen.length, 1);
    const seen = fake.seen[0]!;
    assert.equal(seen.method, "POST");
    assert.equal(seen.path, "/graphql");
    assert.equal(seen.body, JSON.stringify(body));
    assert.equal(seen.bearer, credential ? pat : TOKEN);
    assert.equal(logs.length, 1);
    assert.match(
      logs[0]!,
      new RegExp(
        `^github\\.api: graphql\\.watchUser 200 \\d+ms via ${credential ? "pat" : "user"}$`,
      ),
    );
    for (const value of [
      watched,
      watched.toLowerCase(),
      "918273645",
      TOKEN,
      pat,
    ])
      assert.ok(!logs[0]!.includes(value), value);
  }
});

test("github.api needs no vault change of its own (V7); the current vault minor is 1.12 for the bound Coder record", () => {
  assert.equal(GATEWAY_VAULT_VERSION, "gateway-vault/1.12");
});

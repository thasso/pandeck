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
import { DELETE_REF, MARK_READY } from "../githubGraphqlDocuments.ts";
import {
  githubJson,
  startGithubFake,
  type GithubFake,
  type GithubResponder,
} from "../test/githubFake.ts";
import {
  GITHUB_API_FAILURES,
  decodeGithubApiRequest,
} from "./clientMethods.ts";
import {
  GITHUB_API_IDS,
  createGithubApi,
  matchGithubApi,
  type GithubApiLimits,
} from "./githubApi.ts";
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
];

test("every allowlist entry accepts what gitHosting sends, and every id is covered", () => {
  for (const [id, request] of ACCEPTED)
    assert.equal(idOf(request), id, JSON.stringify(request));
  assert.deepEqual(
    [...new Set(ACCEPTED.map(([id]) => id))].sort(),
    [...GITHUB_API_IDS].sort(),
  );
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
  ["other API", { method: "GET", path: "/user" }],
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
): { api: ReturnType<typeof createGithubApi>; logs: string[] } {
  const logs: string[] = [];
  const api = createGithubApi({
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

test("github.api needs no vault change of its own (V7): the vault protocol is gateway-vault/1.5, raised for the github-pat record (1.4, Task-1566) and Google (1.5, Task-1573)", () => {
  assert.equal(GATEWAY_VAULT_VERSION, "gateway-vault/1.5");
});

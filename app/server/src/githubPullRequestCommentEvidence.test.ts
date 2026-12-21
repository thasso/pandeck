/**
 * The general comment evidence of a GitHub pull request: the bounded, serial
 * list counts only once every page is read and consistent, keeps only IDs,
 * times and author kinds, and the username answer counts only for exactly
 * that login with a positive account ID. Synthetic answers only, in the
 * shapes the protocol receipts measured.
 */
import { expect, test } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "./gateway/clientMethods.ts";
import { matchGithubApi } from "./gateway/githubApi.ts";
import { WATCH_USER, WATCH_USER_LOGIN } from "./githubGraphqlDocuments.ts";
import {
  GithubCommentRefusal,
  PULL_REQUEST_COMMENTS,
  collectGithubPullRequestComments,
  githubCommentRefuse,
  githubUserAccountOf,
  type GithubPullRequestComment,
} from "./githubPullRequestCommentEvidence.ts";
import { githubGraphqlDataOr } from "./githubThreadResolutionEvidence.ts";

const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const TARGET = {
  owner: "acme",
  repo: "web",
  number: 7,
  nodeId: "PR_kwDOAbc123",
};
const CREATED = "2026-11-30T09:30:00Z";
const CREATED_MS = Date.UTC(2026, 10, 30, 9, 30);

/** Comment `i` (from 1): ID `4294967295 + i`, past 32 bits, by User `i`. */
const comment = (i: number, over: Record<string, unknown> = {}) => ({
  fullDatabaseId: String(4_294_967_295 + i),
  createdAt: CREATED,
  author: { __typename: "User", databaseId: i },
  ...over,
});

interface PageSpec {
  total?: unknown;
  nodes: unknown;
  hasNextPage: unknown;
  endCursor?: unknown;
  repo?: unknown;
  number?: unknown;
  id?: unknown;
}

const page = (spec: PageSpec): Record<string, unknown> => ({
  repository: {
    nameWithOwner: spec.repo ?? "Acme/Web",
    pullRequest: {
      id: spec.id ?? TARGET.nodeId,
      number: spec.number ?? TARGET.number,
      comments: {
        totalCount: spec.total,
        pageInfo: {
          hasNextPage: spec.hasNextPage,
          endCursor: spec.endCursor ?? null,
        },
        nodes: spec.nodes,
      },
    },
  },
});

/** A consistent list of `total` comments, 100 per page, cursors `c<page>`. */
function list(total: number): (after: string | null) => PageSpec {
  return (after) => {
    const index = after === null ? 0 : Number(after.slice(1));
    const from = index * 100;
    const count = Math.max(0, Math.min(100, total - from));
    const more = from + count < total;
    return {
      total,
      nodes: Array.from({ length: count }, (_, i) => comment(from + i + 1)),
      hasNextPage: more,
      endCursor: more ? `c${index + 1}` : null,
    };
  };
}

async function collect(
  pages: (after: string | null, read: number) => PageSpec,
): Promise<{
  result: GithubPullRequestComment[] | GithubCommentRefusal;
  afters: (string | null)[];
}> {
  const afters: (string | null)[] = [];
  try {
    const result = await collectGithubPullRequestComments(async (after) => {
      afters.push(after);
      return page(pages(after, afters.length));
    }, TARGET);
    return { result, afters };
  } catch (err) {
    expect(err).toBeInstanceOf(GithubCommentRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return { result: err as GithubCommentRefusal, afters };
  }
}

const kind = (result: GithubPullRequestComment[] | GithubCommentRefusal) =>
  Array.isArray(result) ? result.length : result.kind;

test.each([
  [0, 1, 0],
  [1, 1, 1],
  [100, 1, 100],
  [101, 2, 101],
  [1_000, 10, 1_000],
  [1_001, 1, "size"],
] as const)(
  "%i comments take %i reads (%s); the list ends where the total does and never reads an eleventh page",
  async (total, reads, expected) => {
    const { result, afters } = await collect(list(total));
    expect(kind(result)).toBe(expected);
    expect(afters).toHaveLength(reads);
    expect(afters[0]).toBe(null);
    expect(afters.slice(1)).toEqual(
      Array.from({ length: reads - 1 }, (_, i) => `c${i + 1}`),
    );
  },
);

test("each comment keeps only its numeric ID, creation time and author kind, in GitHub's order, IDs past 32 bits included", async () => {
  const nodes = [
    comment(1),
    comment(2, { author: { __typename: "Bot" } }),
    comment(3, { author: null }),
    comment(4, { author: { __typename: "User", databaseId: null } }),
    comment(5, { author: { __typename: "Mannequin" } }),
    comment(6, { author: { __typename: "Organization" } }),
    comment(7, {
      fullDatabaseId: "9007199254740991",
      createdAt: "2026-11-30T09:30:00.123456Z",
    }),
    comment(8, { fullDatabaseId: "1", createdAt: "1970-01-01T00:00:00Z" }),
  ];
  const { result } = await collect(() => ({
    total: nodes.length,
    nodes,
    hasNextPage: false,
  }));
  expect(result).toEqual([
    {
      id: 4_294_967_296,
      createdAt: CREATED_MS,
      author: { kind: "user", accountId: 1 },
    },
    { id: 4_294_967_297, createdAt: CREATED_MS, author: { kind: "bot" } },
    { id: 4_294_967_298, createdAt: CREATED_MS, author: { kind: "other" } },
    { id: 4_294_967_299, createdAt: CREATED_MS, author: { kind: "other" } },
    { id: 4_294_967_300, createdAt: CREATED_MS, author: { kind: "other" } },
    { id: 4_294_967_301, createdAt: CREATED_MS, author: { kind: "other" } },
    {
      id: Number.MAX_SAFE_INTEGER,
      createdAt: CREATED_MS + 123,
      author: { kind: "user", accountId: 7 },
    },
    { id: 1, createdAt: 0, author: { kind: "user", accountId: 8 } },
  ]);
});

test.each([
  ["a zero ID", { fullDatabaseId: "0" }],
  ["a leading zero", { fullDatabaseId: "0123" }],
  ["a sign", { fullDatabaseId: "+5" }],
  ["a negative ID", { fullDatabaseId: "-5" }],
  ["an exponent", { fullDatabaseId: "1e3" }],
  ["a fraction", { fullDatabaseId: "5.0" }],
  ["whitespace", { fullDatabaseId: " 5" }],
  ["an empty ID", { fullDatabaseId: "" }],
  ["a numeric ID", { fullDatabaseId: 5 }],
  ["a null ID", { fullDatabaseId: null }],
  ["no ID", { fullDatabaseId: undefined }],
  ["the first unsafe ID", { fullDatabaseId: "9007199254740992" }],
  ["an unsafe ID that rounds down", { fullDatabaseId: "9007199254740993" }],
  ["17 digits", { fullDatabaseId: "10000000000000000" }],
  ["a rolled-over date", { createdAt: "2026-02-29T09:30:00Z" }],
  ["a 24:00 time", { createdAt: "2026-11-30T24:00:00Z" }],
  ["an offset", { createdAt: "2026-11-30T09:30:00+01:00" }],
  ["a date before 1970", { createdAt: "1969-12-31T23:59:59Z" }],
  ["a date only", { createdAt: "2026-11-30" }],
  ["a numeric date", { createdAt: CREATED_MS }],
  ["no date", { createdAt: undefined }],
  ["no author", { author: undefined }],
  ["an author list", { author: [] }],
  ["an author text", { author: "ada" }],
  ["an author without a type", { author: { databaseId: 5 } }],
  ["an empty type", { author: { __typename: "" } }],
  ["a type that is no name", { author: { __typename: "1User" } }],
  ["a numeric type", { author: { __typename: 5 } }],
  ["a User without its ID field", { author: { __typename: "User" } }],
  ["a User ID of zero", { author: { __typename: "User", databaseId: 0 } }],
  ["a negative User ID", { author: { __typename: "User", databaseId: -1 } }],
  ["a fractional User ID", { author: { __typename: "User", databaseId: 1.5 } }],
  ["a text User ID", { author: { __typename: "User", databaseId: "5" } }],
  [
    "an unsafe User ID",
    { author: { __typename: "User", databaseId: 2 ** 53 } },
  ],
  ["a Bot with a User's ID", { author: { __typename: "Bot", databaseId: 5 } }],
  [
    "another actor with a User's ID",
    { author: { __typename: "Mannequin", databaseId: null } },
  ],
] as const)(
  "%s refuses the whole list, sending no later page",
  async (_name, over) => {
    // The bad comment on the first page of two.
    const { result, afters } = await collect((after) => {
      const spec = list(150)(after);
      if (after === null)
        (spec.nodes as unknown[])[42] = { ...comment(43), ...over };
      return spec;
    });
    expect(kind(result)).toBe("evidence");
    expect(afters).toEqual([null]);
  },
);

test("a missing author key is not a deleted account: only an explicit null is", async () => {
  const bare: Record<string, unknown> = comment(1);
  delete bare.author;
  const missing = await collect(() => ({
    total: 1,
    nodes: [bare],
    hasNextPage: false,
  }));
  expect(kind(missing.result)).toBe("evidence");
  const deleted = await collect(() => ({
    total: 1,
    nodes: [{ ...bare, author: null }],
    hasNextPage: false,
  }));
  expect(deleted.result).toEqual([
    { id: 4_294_967_296, createdAt: CREATED_MS, author: { kind: "other" } },
  ]);
});

test("pages that disagree, or that do not prove this pull request's list, refuse it with no later page", async () => {
  const cases: [string, (after: string | null) => PageSpec, number][] = [
    [
      "a changed total",
      (after) => (after === null ? list(150)(after) : list(160)(after)),
      2,
    ],
    [
      "a changed pull request node",
      (after) => ({
        ...list(150)(after),
        ...(after === null ? {} : { id: "PR_other" }),
      }),
      2,
    ],
    [
      "another pull request number",
      (after) => ({ ...list(150)(after), number: 8 }),
      1,
    ],
    ["a number as text", (after) => ({ ...list(150)(after), number: "7" }), 1],
    [
      "another repository",
      (after) => ({ ...list(50)(after), repo: "acme/api" }),
      1,
    ],
    ["no repository name", (after) => ({ ...list(50)(after), repo: 5 }), 1],
    [
      "a duplicate within a page",
      () => ({
        total: 2,
        nodes: [comment(1), comment(1)],
        hasNextPage: false,
      }),
      1,
    ],
    [
      "a duplicate across pages",
      (after) => {
        const spec = list(101)(after);
        return after === null ? spec : { ...spec, nodes: [comment(1)] };
      },
      2,
    ],
    [
      "a short page",
      (after) => {
        const spec = list(150)(after);
        return { ...spec, nodes: (spec.nodes as unknown[]).slice(1) };
      },
      1,
    ],
    [
      "a short last page",
      (after) => {
        const spec = list(150)(after);
        return after === null
          ? spec
          : { ...spec, nodes: (spec.nodes as unknown[]).slice(1) };
      },
      2,
    ],
    [
      "a page past the total",
      () => ({
        total: 1,
        nodes: [comment(1), comment(2)],
        hasNextPage: false,
      }),
      1,
    ],
    [
      "more than 100 on a page",
      () => ({
        total: 101,
        nodes: Array.from({ length: 101 }, (_, i) => comment(i + 1)),
        hasNextPage: false,
      }),
      1,
    ],
    [
      "no further page announced while some are left",
      (after) => ({ ...list(150)(after), hasNextPage: false }),
      1,
    ],
    [
      "a further page announced at the end",
      (after) => ({ ...list(100)(after), hasNextPage: true, endCursor: "c1" }),
      1,
    ],
    [
      "a further page as text",
      (after) => ({ ...list(150)(after), hasNextPage: "true" }),
      1,
    ],
    [
      "a missing cursor",
      (after) => ({ ...list(150)(after), endCursor: null }),
      1,
    ],
    ["a numeric cursor", (after) => ({ ...list(150)(after), endCursor: 1 }), 1],
    ["an empty cursor", (after) => ({ ...list(150)(after), endCursor: "" }), 1],
    [
      "a blank cursor",
      (after) => ({ ...list(150)(after), endCursor: "  \t" }),
      1,
    ],
    [
      "a cursor past 512 characters",
      (after) => ({ ...list(150)(after), endCursor: "c".repeat(513) }),
      1,
    ],
    [
      "a repeated cursor",
      (after) => ({
        ...list(250)(after),
        ...(after === null ? {} : { endCursor: "c1" }),
      }),
      2,
    ],
    [
      "a negative total",
      () => ({ total: -1, nodes: [], hasNextPage: false }),
      1,
    ],
    [
      "a fractional total",
      () => ({ total: 1.5, nodes: [comment(1)], hasNextPage: false }),
      1,
    ],
    ["a text total", () => ({ total: "1", nodes: [], hasNextPage: false }), 1],
    ["no total", () => ({ nodes: [], hasNextPage: false }), 1],
    ["no node list", () => ({ total: 0, nodes: null, hasNextPage: false }), 1],
    [
      "a comment that is no object",
      () => ({ total: 1, nodes: [SENTINEL], hasNextPage: false }),
      1,
    ],
  ];
  for (const [name, pages, reads] of cases) {
    const { result, afters } = await collect(pages);
    expect([name, kind(result), afters.length]).toEqual([
      name,
      "evidence",
      reads,
    ]);
  }
  // A cursor of exactly 512 characters, and repository case, still count.
  const long = "c".repeat(512);
  const { result } = await collect((after) => {
    const spec = list(101)(after === long ? "c1" : after);
    return {
      ...spec,
      repo: "ACME/WEB",
      ...(after === null ? { endCursor: long } : {}),
    };
  });
  expect(kind(result)).toBe(101);
});

test("a page that is not a list of comments at all refuses it", async () => {
  for (const data of [
    {},
    { repository: null },
    { repository: { nameWithOwner: "acme/web", pullRequest: null } },
    {
      repository: {
        nameWithOwner: "acme/web",
        pullRequest: { id: TARGET.nodeId, number: 7, comments: null },
      },
    },
    {
      repository: {
        nameWithOwner: "acme/web",
        pullRequest: {
          id: TARGET.nodeId,
          number: 7,
          comments: { totalCount: 0, nodes: [] },
        },
      },
    },
  ]) {
    const refusal = await collectGithubPullRequestComments(
      async () => data,
      TARGET,
    ).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(GithubCommentRefusal);
    expect((refusal as GithubCommentRefusal).kind).toBe("evidence");
  }
});

test("a failure of any page read reaches the caller unchanged and leaves every later page unsent", async () => {
  const gone = new Error("gone");
  for (const failAt of [1, 2, 3]) {
    let reads = 0;
    const result = await collectGithubPullRequestComments(async (after) => {
      reads += 1;
      if (reads === failAt) throw gone;
      return page(list(250)(after));
    }, TARGET).catch((err: unknown) => err);
    expect([failAt, result, reads]).toEqual([failAt, gone, failAt]);
  }
});

test("the GraphQL envelope: errors refuse a page even with data, a rate limit or an exhausted budget throttles with the answer's own deadline", () => {
  const data = page(list(1)(null));
  const refusal = (body: unknown, exhausted = false, retryAt?: number) => {
    try {
      githubGraphqlDataOr(body, exhausted, retryAt, githubCommentRefuse);
    } catch (err) {
      expect(err).toBeInstanceOf(GithubCommentRefusal);
      expect((err as Error).message).not.toContain(SENTINEL);
      const { kind: k, retryAt: at } = err as GithubCommentRefusal;
      return [k, at];
    }
    return "accepted";
  };
  expect(
    githubGraphqlDataOr({ data }, false, undefined, githubCommentRefuse),
  ).toBe(data);
  expect(refusal({ data, errors: [{ message: SENTINEL }] })).toEqual([
    "evidence",
    undefined,
  ]);
  expect(refusal({ data, errors: [] })).toEqual(["evidence", undefined]);
  expect(refusal({ errors: [{ type: "RATE_LIMITED" }] }, false, 5)).toEqual([
    "throttled",
    5,
  ]);
  expect(refusal({ errors: [{ message: "API rate limit exceeded" }] })).toEqual(
    ["throttled", undefined],
  );
  expect(refusal({ data, errors: [{ message: SENTINEL }] }, true, 9)).toEqual([
    "throttled",
    9,
  ]);
  for (const body of [null, SENTINEL, [], { data: null }, { data: [] }, {}])
    expect(refusal(body)).toEqual(["evidence", undefined]);
});

/* -------------------------------- username -------------------------------- */

const SELF = 501;
const account = (body: unknown, login = "Ada-Lovelace", exhausted = false) => {
  try {
    return githubUserAccountOf(body, exhausted, 7, login, SELF);
  } catch (err) {
    expect(err).toBeInstanceOf(GithubCommentRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    const refusal = err as GithubCommentRefusal;
    return refusal.kind === "throttled"
      ? [refusal.kind, refusal.retryAt]
      : refusal.kind;
  }
};
const user = (login: unknown, databaseId: unknown) => ({
  data: { user: { login, databaseId } },
});
const notFound = (over: Record<string, unknown> = {}) => ({
  type: "NOT_FOUND",
  path: ["user"],
  locations: [{ line: 1, column: 25 }],
  message: `Could not resolve to a User with the login of '${SENTINEL}'.`,
  ...over,
});

test("a username counts only as GitHub's own login for it, ignoring ASCII case, with a positive account ID", () => {
  expect(account(user("ada-lovelace", 9_001))).toBe(9_001);
  expect(account(user("Ada-Lovelace", 9_001))).toBe(9_001);
  expect(account(user("ADA-LOVELACE", 2 ** 40))).toBe(2 ** 40);
  expect(account(user("a_b", 3), "A_B")).toBe(3);
  for (const body of [
    user("ada-lovelac", 9_001),
    user("ada-lovelace-", 9_001),
    user("someone-else", 9_001),
    user("ada lovelace", 9_001),
    // The Kelvin sign folds to `k` in Unicode, never in ASCII.
    user("\u212Aelvin", 9_001),
    user(null, 9_001),
    user(5, 9_001),
    user("ada-lovelace", 0),
    user("ada-lovelace", -1),
    user("ada-lovelace", 1.5),
    user("ada-lovelace", "9001"),
    user("ada-lovelace", null),
    user("ada-lovelace", 2 ** 53),
    { data: { user: { login: "ada-lovelace" } } },
    { data: { user: [] } },
    { data: { user: "ada-lovelace" } },
    { data: {} },
    { data: { viewer: user("ada-lovelace", 9_001).data.user } },
    { data: null },
    {},
    null,
    SENTINEL,
  ])
    expect([body, account(body)]).toEqual([body, "evidence"]);
  // The asked name must be of the grammar too: no Unicode folding.
  expect(account(user("kelvin", 9_001), "\u212Aelvin")).toBe("evidence");
  expect(account(user("ada", 9_001), "ada ")).toBe("evidence");
});

test("GitHub naming no such user is noUser; the checking account itself is self; any other error is evidence, partial data included", () => {
  expect(account({ data: { user: null } })).toBe("noUser");
  expect(account({ data: { user: null }, errors: [notFound()] })).toBe(
    "noUser",
  );
  expect(
    account({ data: { user: null }, errors: [notFound(), notFound()] }),
  ).toBe("noUser");
  expect(account(user("ada-lovelace", SELF))).toBe("self");
  for (const body of [
    { errors: [notFound()] },
    { data: null, errors: [notFound()] },
    { data: { user: null, viewer: null }, errors: [notFound()] },
    { data: user("ada-lovelace", 9_001).data, errors: [notFound()] },
    { data: { user: null }, errors: [] },
    { data: { user: null }, errors: [notFound({ path: ["viewer"] })] },
    { data: { user: null }, errors: [notFound({ path: ["user", "login"] })] },
    { data: { user: null }, errors: [notFound({ path: "user" })] },
    { data: { user: null }, errors: [notFound({ type: "FORBIDDEN" })] },
    { data: { user: null }, errors: [notFound({ type: undefined })] },
    {
      data: { user: null },
      errors: [notFound(), { type: "FORBIDDEN", message: SENTINEL }],
    },
    { data: { user: null }, errors: [notFound(), null] },
    { data: { user: null }, errors: notFound() },
    { ...user("ada-lovelace", 9_001), errors: [{ message: SENTINEL }] },
  ])
    expect([body, account(body)]).toEqual([body, "evidence"]);
});

test("a username answer naming a rate limit or with an exhausted budget is throttled before anything else, the answer's deadline kept", () => {
  expect(account({ errors: [{ type: "RATE_LIMITED" }] })).toEqual([
    "throttled",
    7,
  ]);
  expect(
    account({
      data: { user: null },
      errors: [notFound(), { message: "API rate limit exceeded" }],
    }),
  ).toEqual(["throttled", 7]);
  expect(
    account(
      { data: { user: null }, errors: [notFound()] },
      "Ada-Lovelace",
      true,
    ),
  ).toEqual(["throttled", 7]);
  // An exhausted budget beside a whole answer is that answer.
  expect(account(user("ada-lovelace", 9_001), "Ada-Lovelace", true)).toBe(
    9_001,
  );
});

test("the documents: the list is a repository read selecting no text, link or login; the username read is its own exact document with one login", () => {
  const edgeId = (query: string, variables: Record<string, unknown>) =>
    matchGithubApi(
      decodeGithubApiRequest(
        encodeClientMessage({
          method: "POST",
          path: "/graphql",
          query: {},
          body: { query, variables },
        }),
      ),
    )?.id;
  expect(
    edgeId(PULL_REQUEST_COMMENTS, {
      owner: "acme",
      name: "web",
      number: 7,
      after: null,
    }),
  ).toBe("graphql.query");
  expect(PULL_REQUEST_COMMENTS).toMatch(
    /\bcomments\(first: 100, after: \$after\)/,
  );
  for (const field of ["body", "bodyText", "bodyHTML", "url", "login", "email"])
    expect(PULL_REQUEST_COMMENTS).not.toMatch(new RegExp(`\\b${field}\\b`));
  expect(WATCH_USER).toBe(
    "query($login:String!){user(login:$login){login databaseId}}",
  );
  expect(edgeId(WATCH_USER, { login: "Ada-Lovelace" })).toBe(
    "graphql.watchUser",
  );
  // The client's grammar is the edge's: what one admits, so does the other.
  for (const login of [
    "a",
    "a".repeat(39),
    "a".repeat(40),
    "a-b_c",
    "-a",
    "a_",
    "",
    "@a",
    "a b",
  ])
    expect([login, edgeId(WATCH_USER, { login })]).toEqual([
      login,
      WATCH_USER_LOGIN.test(login) ? "graphql.watchUser" : undefined,
    ]);
});

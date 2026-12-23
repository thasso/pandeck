/**
 * The review discussion evidence of a GitHub pull request: the bounded,
 * serial original-comment lookup trusts a mapping only once every page of
 * the list is read and consistent, and the state read counts only a literal
 * boolean of exactly the pinned thread. Synthetic answers only.
 */
import { expect, test } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "./gateway/clientMethods.ts";
import { matchGithubApi } from "./gateway/githubApi.ts";
import { REVIEW_THREAD_OF } from "./githubGraphqlDocuments.ts";
import {
  GithubThreadRefusal,
  REVIEW_THREAD_ORIGINALS,
  findGithubReviewThreadOfOriginal,
  githubGraphqlData,
  githubReviewThreadResolution,
  isGithubGraphqlNumber,
  isGithubThreadId,
} from "./githubThreadResolutionEvidence.ts";

const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const TARGET = {
  owner: "acme",
  repo: "web",
  number: 7,
  nodeId: "PR_kwDOAbc123",
};

/** Thread `i` (from 1): node `RT_<i>`, first comment `1000 + i`. */
const thread = (i: number, over: Record<string, unknown> = {}) => ({
  id: `RT_${i}`,
  comments: {
    nodes: [{ fullDatabaseId: String(1_000 + i), replyTo: null, ...over }],
  },
});

interface PageSpec {
  total?: number;
  nodes: unknown[];
  hasNextPage: boolean;
  endCursor?: unknown;
  repo?: string;
  number?: number;
  id?: string;
}

const page = (spec: PageSpec): Record<string, unknown> => ({
  repository: {
    nameWithOwner: spec.repo ?? "Acme/Web",
    pullRequest: {
      id: spec.id ?? TARGET.nodeId,
      number: spec.number ?? TARGET.number,
      reviewThreads: {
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

/** A consistent list of `total` threads, 100 per page, cursors `c<page>`. */
function list(total: number): (after: string | null) => PageSpec {
  return (after) => {
    const index = after === null ? 0 : Number(after.slice(1));
    const from = index * 100;
    const count = Math.max(0, Math.min(100, total - from));
    const more = from + count < total;
    return {
      total,
      nodes: Array.from({ length: count }, (_, i) => thread(from + i + 1)),
      hasNextPage: more,
      endCursor: more ? `c${index + 1}` : null,
    };
  };
}

async function lookup(
  pages: (after: string | null, read: number) => PageSpec,
  root: number,
): Promise<{
  result: string | GithubThreadRefusal;
  afters: (string | null)[];
}> {
  const afters: (string | null)[] = [];
  try {
    const result = await findGithubReviewThreadOfOriginal(
      async (after) => {
        afters.push(after);
        return page(pages(after, afters.length));
      },
      TARGET,
      root,
    );
    return { result, afters };
  } catch (err) {
    expect(err).toBeInstanceOf(GithubThreadRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return { result: err as GithubThreadRefusal, afters };
  }
}

const kind = (result: string | GithubThreadRefusal) =>
  typeof result === "string" ? result : result.kind;

test.each([
  [0, 1, "original"],
  [1, 1, "RT_1"],
  [100, 1, "RT_100"],
  [101, 2, "RT_101"],
  [1_000, 10, "RT_1000"],
  [1_001, 1, "size"],
] as const)(
  "%i threads take %i lookup reads (%s); the whole list is read before any mapping counts",
  async (total, reads, expected) => {
    const { result, afters } = await lookup(list(total), 1_000 + total);
    expect(kind(result)).toBe(expected);
    expect(afters).toHaveLength(reads);
    expect(afters[0]).toBe(null);
    expect(afters.slice(1)).toEqual(
      Array.from({ length: reads - 1 }, (_, i) => `c${i + 1}`),
    );
  },
);

test("an original on the first page still reads every later page; a reply or unlisted comment is not an original", async () => {
  const early = await lookup(list(250), 1_001);
  expect(early.result).toBe("RT_1");
  expect(early.afters).toEqual([null, "c1", "c2"]);
  // 1_251 is past the last original; a reply's ID is never listed.
  expect(kind((await lookup(list(250), 1_251)).result)).toBe("original");
});

test.each<[string, (after: string | null, read: number) => PageSpec, number]>([
  [
    "a later duplicate thread ID",
    (after, read) => {
      const spec = list(101)(after);
      return read === 2 ? { ...spec, nodes: [thread(1)] } : spec;
    },
    2,
  ],
  [
    "a later duplicate original",
    (after, read) => {
      const spec = list(101)(after);
      return read === 2
        ? {
            ...spec,
            nodes: [{ ...thread(101), comments: thread(1).comments }],
          }
        : spec;
    },
    2,
  ],
  [
    "a short page",
    (after) => {
      const spec = list(101)(after);
      return { ...spec, nodes: spec.nodes.slice(1) };
    },
    1,
  ],
  [
    "an extra entry past the total",
    (after, read) => {
      const spec = list(101)(after);
      return read === 2 ? { ...spec, nodes: [thread(101), thread(102)] } : spec;
    },
    2,
  ],
  [
    "an oversized page",
    () => ({
      total: 101,
      nodes: Array.from({ length: 101 }, (_, i) => thread(i + 1)),
      hasNextPage: false,
    }),
    1,
  ],
  [
    "a changed total",
    (after, read) => ({ ...list(201)(after), total: read === 2 ? 202 : 201 }),
    2,
  ],
  [
    "a continuation that contradicts the count",
    (after) => ({ ...list(101)(after), hasNextPage: false }),
    1,
  ],
  [
    "more pages claimed than the count allows",
    (after) => ({ ...list(100)(after), hasNextPage: true, endCursor: "c1" }),
    1,
  ],
  [
    "a cursor loop",
    (after) => ({
      ...list(301)(after),
      ...(after === "c1" ? { endCursor: "c1" } : {}),
    }),
    2,
  ],
  [
    "a missing cursor",
    (after) => ({ ...list(101)(after), endCursor: null }),
    1,
  ],
  ["an empty cursor", (after) => ({ ...list(101)(after), endCursor: "" }), 1],
  [
    "an oversized cursor",
    (after) => ({ ...list(101)(after), endCursor: "c".repeat(513) }),
    1,
  ],
  ["a non-integer total", (after) => ({ ...list(1)(after), total: 1.5 }), 1],
  [
    "a later page of another pull request number",
    (after, read) => ({ ...list(101)(after), number: read === 2 ? 8 : 7 }),
    2,
  ],
  [
    "a later page of another pull request node",
    (after, read) => ({
      ...list(101)(after),
      id: read === 2 ? "PR_other" : TARGET.nodeId,
    }),
    2,
  ],
  [
    "a page of another repository",
    (after) => ({ ...list(1)(after), repo: "acme/web2" }),
    1,
  ],
  [
    "a nested comment (a reply as a thread's first comment)",
    () => ({
      total: 1,
      nodes: [thread(1, { replyTo: { id: "C_parent" } })],
      hasNextPage: false,
    }),
    1,
  ],
  [
    "a first comment without an explicit replyTo",
    () => ({
      total: 1,
      nodes: [
        { id: "RT_1", comments: { nodes: [{ fullDatabaseId: "1001" }] } },
      ],
      hasNextPage: false,
    }),
    1,
  ],
  [
    "a thread with no first comment",
    () => ({
      total: 1,
      nodes: [{ id: "RT_1", comments: { nodes: [] } }],
      hasNextPage: false,
    }),
    1,
  ],
  [
    "a thread with two comments in the one-comment window",
    () => ({
      total: 1,
      nodes: [
        {
          id: "RT_1",
          comments: {
            nodes: [
              { fullDatabaseId: "1001", replyTo: null },
              { fullDatabaseId: "1002", replyTo: null },
            ],
          },
        },
      ],
      hasNextPage: false,
    }),
    1,
  ],
  [
    "an original ID above the safe integer range",
    () => ({
      total: 1,
      nodes: [thread(1, { fullDatabaseId: "9007199254740993" })],
      hasNextPage: false,
    }),
    1,
  ],
  [
    "a numeric original ID",
    () => ({
      total: 1,
      nodes: [thread(1, { fullDatabaseId: 1001 })],
      hasNextPage: false,
    }),
    1,
  ],
  [
    "a non-canonical original ID",
    () => ({
      total: 1,
      nodes: [thread(1, { fullDatabaseId: "01001" })],
      hasNextPage: false,
    }),
    1,
  ],
  [
    "a thread ID outside the node ID grammar",
    () => ({
      total: 1,
      nodes: [{ ...thread(1), id: `RT 1 ${SENTINEL}` }],
      hasNextPage: false,
    }),
    1,
  ],
])(
  "%s refuses the whole list as evidence, sending no later page",
  async (_name, pages, reads) => {
    const { result, afters } = await lookup(pages, 1_001);
    expect(kind(result)).toBe("evidence");
    expect(afters).toHaveLength(reads);
  },
);

test("an original ID above 32 bits maps exactly, by its decimal string", async () => {
  const { result } = await lookup(
    () => ({
      total: 2,
      nodes: [
        thread(1, { fullDatabaseId: "4294967296" }),
        thread(2, { fullDatabaseId: "4294967297" }),
      ],
      hasNextPage: false,
    }),
    4_294_967_297,
  );
  expect(result).toBe("RT_2");
});

test("a failing page read leaves every later page unsent and reaches the caller unchanged", async () => {
  const boom = new Error("boom");
  const afters: (string | null)[] = [];
  await expect(
    findGithubReviewThreadOfOriginal(
      async (after) => {
        afters.push(after);
        if (after !== null) throw boom;
        return page(list(301)(after));
      },
      TARGET,
      1_001,
    ),
  ).rejects.toBe(boom);
  expect(afters).toEqual([null, "c1"]);
});

/* ------------------------------ state answers ----------------------------- */

const node = (over: Record<string, unknown> = {}) => ({
  node: {
    __typename: "PullRequestReviewThread",
    id: "RT_1",
    isResolved: true,
    pullRequest: { number: 7, repository: { nameWithOwner: "ACME/web" } },
    ...over,
  },
});

test("only a literal boolean of exactly the pinned thread of the pull request counts", () => {
  expect(githubReviewThreadResolution(node(), TARGET, "RT_1")).toBe(true);
  expect(
    githubReviewThreadResolution(node({ isResolved: false }), TARGET, "RT_1"),
  ).toBe(false);
});

test.each<[string, Record<string, unknown>, string]>([
  ["a null node", { node: null }, "unavailable"],
  ["no node at all", {}, "evidence"],
  ["a null state", node({ isResolved: null }), "evidence"],
  ["a string state", node({ isResolved: "true" }), "evidence"],
  ["a missing state", node({ isResolved: undefined }), "evidence"],
  ["another type", node({ __typename: "PullRequest" }), "evidence"],
  ["another thread ID by case", node({ id: "rt_1" }), "evidence"],
  [
    "another pull request",
    node({
      pullRequest: { number: 8, repository: { nameWithOwner: "acme/web" } },
    }),
    "evidence",
  ],
  [
    "another repository",
    node({
      pullRequest: { number: 7, repository: { nameWithOwner: "acme/api" } },
    }),
    "evidence",
  ],
  ["a node that is not an object", { node: "RT_1" }, "evidence"],
])("%s is never a state (%s)", (_name, data, expected) => {
  try {
    githubReviewThreadResolution(data, TARGET, "RT_1");
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(GithubThreadRefusal);
    expect((err as GithubThreadRefusal).kind).toBe(expected);
  }
});

/* --------------------------------- envelope -------------------------------- */

const envelope = (
  body: unknown,
  exhausted = false,
  retryAt?: number,
): GithubThreadRefusal | Record<string, unknown> => {
  try {
    return githubGraphqlData(body, exhausted, retryAt);
  } catch (err) {
    expect(err).toBeInstanceOf(GithubThreadRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return err as GithubThreadRefusal;
  }
};

test("errors count for nothing, partial data included; rate-limit errors and exhausted answers are throttles, carrying the answer's own Retry-After", () => {
  expect(envelope({ data: { node: null } })).toEqual({ node: null });
  const rate = envelope(
    { errors: [{ type: "RATE_LIMITED", message: SENTINEL }] },
    false,
    1234,
  ) as GithubThreadRefusal;
  expect([rate.kind, rate.retryAt]).toEqual(["throttled", 1234]);
  expect(
    (
      envelope({
        errors: [{ message: "API rate limit exceeded for user ID 1." }],
      }) as GithubThreadRefusal
    ).kind,
  ).toBe("throttled");
  expect(
    (envelope({ errors: [{ message: SENTINEL }] }, true) as GithubThreadRefusal)
      .kind,
  ).toBe("throttled");
  for (const body of [
    { errors: [{ message: SENTINEL }], data: { node: node().node } },
    { errors: SENTINEL },
    { errors: [] },
    { errors: [null, 1] },
    { data: null },
    { data: [] },
    {},
    [],
    SENTINEL,
    null,
  ])
    expect((envelope(body) as GithubThreadRefusal).kind).toBe("evidence");
});

/* ------------------------------ the documents ----------------------------- */

/** What the edge decodes from the request a client sends. */
const gql = (query: string, variables: Record<string, unknown>) =>
  decodeGithubApiRequest(
    encodeClientMessage({
      method: "POST",
      path: "/graphql",
      query: {},
      body: { query, variables },
    }),
  );

test("the edge forwards the lookup as a repository read and the state read as its one thread document, with exactly their variables", () => {
  for (const after of [null, "Y3Vyc29yOnYyOpK5"])
    expect(
      matchGithubApi(
        gql(REVIEW_THREAD_ORIGINALS, {
          owner: "acme",
          name: "web",
          number: 7,
          after,
        }),
      )?.id,
    ).toBe("graphql.query");
  expect(matchGithubApi(gql(REVIEW_THREAD_OF, { id: "RT_1" }))?.id).toBe(
    "graphql.reviewThread",
  );
  expect(
    matchGithubApi(gql(REVIEW_THREAD_OF, { id: "RT_1", after: null })),
  ).toBeUndefined();
  // The lookup selects no text, author, URL or diff.
  expect(REVIEW_THREAD_ORIGINALS).not.toMatch(
    /\b(body|bodyText|author|login|url|path|diffHunk|rateLimit)\b/,
  );
});

test("argument grammars: GraphQL Int numbers and gateway node IDs only", () => {
  for (const ok of [1, 7, 2_147_483_647])
    expect(isGithubGraphqlNumber(ok)).toBe(true);
  for (const bad of [0, -1, 1.5, 2_147_483_648, Number.NaN, "7"])
    expect(isGithubGraphqlNumber(bad)).toBe(false);
  for (const ok of ["RT_1", "PRRT_kwDOAbc+/=-", "a".repeat(256)])
    expect(isGithubThreadId(ok)).toBe(true);
  for (const bad of ["", "RT 1", "RT_1\n", "a".repeat(257), 1, null])
    expect(isGithubThreadId(bad)).toBe(false);
});

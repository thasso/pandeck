/**
 * The comment evidence of one GitHub issue: every page proves that issue
 * (repository, number, literal type and state, pinned node) before its
 * comments count, the connection follows the pull request comment rules,
 * only the whole list counts, and the first page's proven state reaches the
 * caller once, before its comments are parsed and whatever later pages
 * bring. Synthetic answers only, in the shapes the protocol receipt measured.
 */
import { expect, test } from "vitest";
import {
  decodeGithubApiRequest,
  encodeClientMessage,
} from "./gateway/clientMethods.ts";
import { matchGithubApi } from "./gateway/githubApi.ts";
import {
  GITHUB_ISSUE_COMMENTS,
  GithubIssueCommentRefusal,
  collectGithubIssueComments,
  githubIssueCommentRefuse,
  type GithubIssueComment,
} from "./githubIssueCommentEvidence.ts";
import {
  GithubIssueRefusal,
  type GithubIssueObservation,
} from "./githubIssueEvidence.ts";
import { githubGraphqlDataOr } from "./githubThreadResolutionEvidence.ts";

const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const NODE = "I_kwDOAbc123_issue+/=-";
const TARGET = { owner: "acme", repo: "web", number: 26_242, nodeId: NODE };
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
  /** Replaces the whole issue node's fields. */
  issue?: Record<string, unknown>;
  repo?: unknown;
}

const page = (spec: PageSpec): Record<string, unknown> => ({
  repository: {
    nameWithOwner: spec.repo ?? "Acme/Web",
    issueOrPullRequest: {
      __typename: "Issue",
      id: NODE,
      number: TARGET.number,
      state: "OPEN",
      repository: { nameWithOwner: "ACME/web" },
      title: SENTINEL,
      comments: {
        totalCount: spec.total,
        pageInfo: {
          hasNextPage: spec.hasNextPage,
          endCursor: spec.endCursor ?? null,
        },
        nodes: spec.nodes,
      },
      ...spec.issue,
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

type Result =
  GithubIssueComment[] | GithubIssueCommentRefusal | GithubIssueRefusal;

/**
 * Collects with `pages`; `log` records each read (`read:<after>`) and each
 * observation (`observe:<state>`) in order.
 */
async function collect(
  pages: (after: string | null, read: number) => PageSpec,
): Promise<{
  result: Result;
  afters: (string | null)[];
  observed: GithubIssueObservation[];
  log: string[];
}> {
  const afters: (string | null)[] = [];
  const observed: GithubIssueObservation[] = [];
  const log: string[] = [];
  try {
    const result = await collectGithubIssueComments(
      async (after) => {
        afters.push(after);
        log.push(`read:${String(after)}`);
        return page(pages(after, afters.length));
      },
      TARGET,
      (issue) => {
        observed.push(issue);
        log.push(`observe:${issue.state}`);
      },
    );
    return { result, afters, observed, log };
  } catch (err) {
    expect(
      err instanceof GithubIssueCommentRefusal ||
        err instanceof GithubIssueRefusal,
    ).toBe(true);
    expect((err as Error).message).not.toContain(SENTINEL);
    return {
      result: err as GithubIssueCommentRefusal,
      afters,
      observed,
      log,
    };
  }
}

const kind = (result: Result) =>
  Array.isArray(result)
    ? result.length
    : `${result instanceof GithubIssueRefusal ? "issue" : "list"}:${result.kind}`;

const OPEN = { number: TARGET.number, nodeId: NODE, state: "open" };

test.each([
  [0, 1, 0],
  [1, 1, 1],
  [100, 1, 100],
  [101, 2, 101],
  [1_000, 10, 1_000],
  [1_001, 1, "list:size"],
] as const)(
  "%i comments take %i reads (%s); the first page's state is observed once either way",
  async (total, reads, expected) => {
    const { result, afters, observed } = await collect(list(total));
    expect(kind(result)).toBe(expected);
    expect(afters).toHaveLength(reads);
    expect(afters[0]).toBeNull();
    expect(afters.slice(1)).toEqual(
      Array.from({ length: reads - 1 }, (_, i) => `c${i + 1}`),
    );
    expect(observed).toEqual([OPEN]);
  },
);

test("each comment keeps only its numeric ID, creation time and author kind: an explicit null author, another actor and a User without an ID are unknown, only GitHub's Bot type is a bot", async () => {
  const nodes = [
    comment(1),
    comment(2, { author: { __typename: "Bot" } }),
    comment(3, { author: null }),
    comment(4, { author: { __typename: "User", databaseId: null } }),
    comment(5, { author: { __typename: "Mannequin" } }),
    comment(6, { author: { __typename: "Organization" } }),
    comment(7, { author: { __typename: "EnterpriseUserAccount" } }),
    comment(8, {
      fullDatabaseId: "9007199254740991",
      createdAt: "2026-11-30T09:30:00.123456Z",
    }),
    comment(9, { fullDatabaseId: "1", createdAt: "1970-01-01T00:00:00Z" }),
  ];
  const { result } = await collect(() => ({
    total: nodes.length,
    nodes,
    hasNextPage: false,
  }));
  const other = { kind: "other" };
  expect(result).toEqual([
    {
      id: 4_294_967_296,
      createdAt: CREATED_MS,
      author: { kind: "user", accountId: 1 },
    },
    { id: 4_294_967_297, createdAt: CREATED_MS, author: { kind: "bot" } },
    { id: 4_294_967_298, createdAt: CREATED_MS, author: other },
    { id: 4_294_967_299, createdAt: CREATED_MS, author: other },
    { id: 4_294_967_300, createdAt: CREATED_MS, author: other },
    { id: 4_294_967_301, createdAt: CREATED_MS, author: other },
    { id: 4_294_967_302, createdAt: CREATED_MS, author: other },
    {
      id: Number.MAX_SAFE_INTEGER,
      createdAt: CREATED_MS + 123,
      author: { kind: "user", accountId: 8 },
    },
    { id: 1, createdAt: 0, author: { kind: "user", accountId: 9 } },
  ]);
  expect(JSON.stringify(result)).not.toContain(SENTINEL);
});

test.each([
  ["a zero ID", { fullDatabaseId: "0" }],
  ["a leading zero", { fullDatabaseId: "0123" }],
  ["a sign", { fullDatabaseId: "+5" }],
  ["a negative ID", { fullDatabaseId: "-5" }],
  ["an exponent", { fullDatabaseId: "1e3" }],
  ["a fraction", { fullDatabaseId: "5.0" }],
  ["whitespace", { fullDatabaseId: " 5" }],
  ["a numeric ID", { fullDatabaseId: 5 }],
  ["no ID", { fullDatabaseId: undefined }],
  ["the first unsafe ID", { fullDatabaseId: "9007199254740992" }],
  ["17 digits", { fullDatabaseId: "10000000000000000" }],
  ["a rolled-over date", { createdAt: "2026-02-29T09:30:00Z" }],
  ["an offset", { createdAt: "2026-11-30T09:30:00+01:00" }],
  ["a date before 1970", { createdAt: "1969-12-31T23:59:59Z" }],
  ["no date", { createdAt: undefined }],
  ["no author", { author: undefined }],
  ["an author text", { author: "ada" }],
  ["an author without a type", { author: { databaseId: 5 } }],
  ["a type that is no name", { author: { __typename: "1User" } }],
  ["a User without its ID field", { author: { __typename: "User" } }],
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
  "%s refuses the whole list, sending no later page, and leaves the observed state",
  async (_name, over) => {
    const { result, afters, observed } = await collect((after) => {
      const spec = list(150)(after);
      if (after === null)
        (spec.nodes as unknown[])[42] = { ...comment(43), ...over };
      return spec;
    });
    expect(kind(result)).toBe("list:evidence");
    expect(afters).toEqual([null]);
    expect(observed).toEqual([OPEN]);
  },
);

test("the first page's state reaches the caller before its comments are parsed and before any later page is read; a later page's state may differ and is never observed", async () => {
  const states = ["CLOSED", "OPEN", "CLOSED"];
  const { result, log, observed } = await collect((after, read) => ({
    ...list(250)(after),
    issue: { state: states[read - 1] },
  }));
  expect(kind(result)).toBe(250);
  expect(log).toEqual(["read:null", "observe:closed", "read:c1", "read:c2"]);
  expect(observed).toEqual([{ ...OPEN, state: "closed" }]);

  // A first page whose comment connection is malformed still proved the
  // issue: its state is observed, the list is refused.
  for (const spec of [
    { total: -1, nodes: [], hasNextPage: false },
    { total: 1, nodes: "none", hasNextPage: false },
    { total: 1, nodes: [comment(1)], hasNextPage: "no" },
    { total: 2, nodes: [comment(1)], hasNextPage: false },
  ]) {
    const malformed = await collect(() => spec);
    expect(kind(malformed.result)).toBe("list:evidence");
    expect(malformed.observed).toEqual([OPEN]);
  }
  const missing = await collect(() => ({
    nodes: [],
    hasNextPage: false,
    issue: { comments: undefined },
  }));
  expect(kind(missing.result)).toBe("list:evidence");
  expect(missing.observed).toEqual([OPEN]);
});

test("a first page that does not prove exactly this issue observes nothing: a pull request is its own refusal, any other answer is issue evidence, another node is replaced", async () => {
  const cases: [string, PageSpec["issue"] | { repo: string }, string][] = [
    ["a pull request", { __typename: "PullRequest" }, "issue:pullRequest"],
    ["another type", { __typename: "Discussion" }, "issue:evidence"],
    ["another number", { number: TARGET.number + 1 }, "issue:evidence"],
    ["a text number", { number: String(TARGET.number) }, "issue:evidence"],
    ["a merged state", { state: "MERGED" }, "issue:evidence"],
    ["a lowercase state", { state: "open" }, "issue:evidence"],
    ["no state", { state: undefined }, "issue:evidence"],
    ["no node ID", { id: undefined }, "issue:evidence"],
    ["a malformed node ID", { id: "I kw" }, "issue:evidence"],
    [
      "a transferred issue",
      { repository: { nameWithOwner: "acme/api" } },
      "issue:evidence",
    ],
    ["another pinned node", { id: "I_kwDOother" }, "list:replaced"],
    ["another repository", { repo: "acme/api" }, "issue:evidence"],
  ];
  for (const [name, over, expected] of cases) {
    const { result, afters, observed } = await collect((after) => ({
      ...list(150)(after),
      ...(over && "repo" in over ? { repo: over.repo } : { issue: over ?? {} }),
    }));
    expect([name, kind(result)]).toEqual([name, expected]);
    expect([name, afters, observed]).toEqual([name, [null], []]);
  }
  // A Unicode letter that lowercases to ASCII never names the repository.
  const kelvin = await collectGithubIssueComments(
    async () =>
      page({
        ...list(1)(null),
        repo: "acme/wkeb",
        issue: { repository: { nameWithOwner: "acme/wkeb" } },
      }),
    { ...TARGET, repo: "w\u212Aeb" },
  ).catch((err: unknown) => err);
  expect(kelvin).toBeInstanceOf(GithubIssueRefusal);
  expect((kelvin as GithubIssueRefusal).kind).toBe("evidence");
});

test("every later page proves the same issue again: a pull request, another node, number or repository, or a missing issue refuses the list with no later page; the first state stays observed", async () => {
  const cases: [string, Partial<PageSpec>, string][] = [
    [
      "a pull request",
      { issue: { __typename: "PullRequest" } },
      "issue:pullRequest",
    ],
    ["another node", { issue: { id: "I_kwDOother" } }, "list:replaced"],
    ["another number", { issue: { number: 1 } }, "issue:evidence"],
    ["another repository", { repo: "acme/api" }, "issue:evidence"],
    ["no issue", { issue: { __typename: undefined } }, "issue:evidence"],
    ["an unknown state", { issue: { state: "UNKNOWN" } }, "issue:evidence"],
  ];
  for (const [name, over, expected] of cases) {
    const { result, afters, observed } = await collect((after) => ({
      ...list(250)(after),
      ...(after === "c1" ? over : {}),
    }));
    expect([name, kind(result)]).toEqual([name, expected]);
    expect([name, afters]).toEqual([name, [null, "c1"]]);
    expect(observed).toEqual([OPEN]);
  }
});

test("pages that disagree refuse the list with no later page: total, lengths, continuation, cursors and duplicate IDs follow the pull request comment rules", async () => {
  const cases: [string, (after: string | null) => PageSpec, number][] = [
    [
      "a changed total",
      (after) => (after === null ? list(150)(after) : list(160)(after)),
      2,
    ],
    [
      "a short first page",
      (after) => ({ ...list(150)(after), nodes: [comment(1)] }),
      1,
    ],
    [
      "a continuation past the total",
      (after) => ({ ...list(100)(after), hasNextPage: true, endCursor: "c1" }),
      1,
    ],
    [
      "no continuation before the total",
      (after) => ({ ...list(150)(after), hasNextPage: false }),
      1,
    ],
    [
      "a repeated cursor",
      (after) => ({ ...list(350)(after), endCursor: "c1" }),
      2,
    ],
    ["a blank cursor", (after) => ({ ...list(150)(after), endCursor: " " }), 1],
    [
      "a cursor over 512 characters",
      (after) => ({ ...list(150)(after), endCursor: "c".repeat(513) }),
      1,
    ],
    ["a numeric cursor", (after) => ({ ...list(150)(after), endCursor: 1 }), 1],
    [
      "a duplicate comment across pages",
      (after) => {
        const spec = list(150)(after);
        if (after !== null) (spec.nodes as unknown[])[0] = comment(1);
        return spec;
      },
      2,
    ],
    [
      "more than 100 on one page",
      () => ({
        total: 101,
        nodes: Array.from({ length: 101 }, (_, i) => comment(i + 1)),
        hasNextPage: false,
      }),
      1,
    ],
    ["a text total", (after) => ({ ...list(1)(after), total: "1" }), 1],
  ];
  for (const [name, pages, reads] of cases) {
    const { result, afters } = await collect(pages);
    expect([name, kind(result)]).toEqual([name, "list:evidence"]);
    expect([name, afters.length]).toEqual([name, reads]);
  }
  // A cursor of exactly 512 characters continues.
  const long = "c".repeat(512);
  const { result } = await collect((after) =>
    after === null ? { ...list(150)(after), endCursor: long } : list(150)("c1"),
  );
  expect(kind(result)).toBe(150);
});

test("a failure of any page read or a throw of the observer reaches the caller unchanged and leaves every later page unsent", async () => {
  const gone = new Error("gone");
  for (const failAt of [1, 2, 3]) {
    let reads = 0;
    const result = await collectGithubIssueComments(async (after) => {
      reads += 1;
      if (reads === failAt) throw gone;
      return page(list(250)(after));
    }, TARGET).catch((err: unknown) => err);
    expect([failAt, result, reads]).toEqual([failAt, gone, failAt]);
  }
  let reads = 0;
  const stop = new Error("stop");
  const result = await collectGithubIssueComments(
    async (after) => {
      reads += 1;
      return page(list(250)(after));
    },
    TARGET,
    () => {
      throw stop;
    },
  ).catch((err: unknown) => err);
  expect([result, reads]).toEqual([stop, 1]);
});

test("the GraphQL envelope: errors refuse a page even with data, a rate limit or an exhausted budget throttles with the answer's own deadline", () => {
  const data = page(list(1)(null));
  const refusal = (body: unknown, exhausted = false, retryAt?: number) => {
    try {
      githubGraphqlDataOr(body, exhausted, retryAt, githubIssueCommentRefuse);
    } catch (err) {
      expect(err).toBeInstanceOf(GithubIssueCommentRefusal);
      expect((err as Error).message).not.toContain(SENTINEL);
      const { kind: k, retryAt: at } = err as GithubIssueCommentRefusal;
      return [k, at];
    }
    return "accepted";
  };
  expect(
    githubGraphqlDataOr({ data }, false, undefined, githubIssueCommentRefuse),
  ).toBe(data);
  expect(refusal({ data, errors: [{ message: SENTINEL }] })).toEqual([
    "evidence",
    undefined,
  ]);
  expect(refusal({ errors: [{ type: "RATE_LIMITED" }] }, false, 5)).toEqual([
    "throttled",
    5,
  ]);
  expect(refusal({ data, errors: [{ message: SENTINEL }] }, true, 9)).toEqual([
    "throttled",
    9,
  ]);
  for (const body of [null, SENTINEL, [], { data: null }, {}])
    expect(refusal(body)).toEqual(["evidence", undefined]);
});

test("the document: one repository read by number and cursor, proving the issue and selecting no text, link, title or login; the edge forwards it as an ordinary read", () => {
  const edgeId = (variables: Record<string, unknown>) =>
    matchGithubApi(
      decodeGithubApiRequest(
        encodeClientMessage({
          method: "POST",
          path: "/graphql",
          query: {},
          body: { query: GITHUB_ISSUE_COMMENTS, variables },
        }),
      ),
    )?.id;
  for (const after of [null, "Y3Vyc29yOnYyOpK5"])
    expect(
      edgeId({ owner: "acme", name: "web", number: TARGET.number, after }),
    ).toBe("graphql.query");
  expect(GITHUB_ISSUE_COMMENTS).toMatch(
    /issueOrPullRequest\(number:\$number\)\{__typename \.\.\. on Issue\{id number state repository\{nameWithOwner\} comments\(first:100,after:\$after\)/,
  );
  for (const field of [
    "body",
    "bodyText",
    "bodyHTML",
    "title",
    "url",
    "login",
    "email",
    "timelineItems",
    "stateReason",
  ])
    expect(GITHUB_ISSUE_COMMENTS).not.toMatch(new RegExp(`\\b${field}\\b`));
});

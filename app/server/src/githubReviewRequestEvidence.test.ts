/**
 * A review request scan counts only as a whole: every page proves the
 * repository (and its pin) before the next is asked for, at most ten pages
 * of 100 open pull requests, each with its complete inline request list.
 * Team membership is one complete short page of distinct numeric IDs,
 * opaque to its holder. Users and Teams are told apart by type, never by a
 * shared number. Synthetic answers only.
 */
import { expect, test, vi } from "vitest";
import {
  GITHUB_REVIEW_REQUESTS,
  GithubReviewRequestRefusal,
  GithubTeamMembershipRefusal,
  collectGithubReviewRequests,
  githubReviewRequestMatches,
  githubReviewRequestRepositoryOf,
  githubTeamMembershipOf,
  type GithubReviewRequestScan,
  type GithubTeamMembership,
} from "./githubReviewRequestEvidence.ts";

const REPO_ID = "R_kgDOReviewReq01";
const SENTINEL = "SENTINEL-UPSTREAM-TEXT";
const target = { owner: "acme", repo: "web" };

type Node = Record<string, unknown>;

const user = (id: unknown): Node => ({ __typename: "User", databaseId: id });
const team = (id: unknown): Node => ({ __typename: "Team", databaseId: id });
const request = (id: string, reviewer: unknown): Node => ({
  id,
  requestedReviewer: reviewer,
});

function pull(number: number, requests: Node[] = [], over: Node = {}): Node {
  return {
    id: `PR_${number}`,
    number,
    state: "OPEN",
    title: SENTINEL,
    reviewRequests: {
      totalCount: requests.length,
      pageInfo: { hasNextPage: false },
      nodes: requests,
    },
    ...over,
  };
}

/**
 * A fake repository of `total` open pull requests numbered 1.., 100 per
 * page, each built by `make`; `edit` changes page `index`'s data before it
 * is served. Records every `after` it is asked with.
 */
function repository(
  total: number,
  make: (number: number) => Node = (number) => pull(number),
  edit: (data: Node, index: number) => void = () => {},
) {
  const asked: (string | null)[] = [];
  const readPage = async (after: string | null): Promise<Node> => {
    asked.push(after);
    const index = after === null ? 0 : Number(/^c(\d+)$/.exec(after)![1]);
    const from = index * 100;
    const count = Math.max(0, Math.min(100, total - from));
    const more = from + count < total;
    const data: Node = {
      repository: {
        id: REPO_ID,
        nameWithOwner: "acme/web",
        pullRequests: {
          totalCount: total,
          pageInfo: {
            hasNextPage: more,
            endCursor: more ? `c${index + 1}` : null,
          },
          nodes: Array.from({ length: count }, (_, i) => make(from + i + 1)),
        },
      },
    };
    edit(data, index);
    return data;
  };
  return { asked, readPage };
}

const connection = (data: Node) =>
  (data.repository as Node).pullRequests as Node & {
    pageInfo: Node;
    nodes: Node[];
  };

async function refusal(
  promise: Promise<unknown>,
): Promise<GithubReviewRequestRefusal> {
  const err = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(err).toBeInstanceOf(GithubReviewRequestRefusal);
  expect((err as Error).message).not.toContain(SENTINEL);
  return err as GithubReviewRequestRefusal;
}

/* --------------------------------- scan ---------------------------------- */

test("the scan document asks only ids, numbers, state and reviewer types: no title, author, body, URL, login or slug", () => {
  for (const field of [
    "title",
    "author",
    "body",
    "url",
    "login",
    "slug",
    "reviews",
    "search",
  ])
    expect(GITHUB_REVIEW_REQUESTS).not.toContain(field);
  // No `name` field of a team or user; `nameWithOwner` and `__typename` only.
  expect(GITHUB_REVIEW_REQUESTS).not.toMatch(/[{ ]name[ }]/);
  expect(GITHUB_REVIEW_REQUESTS).toContain(
    "pullRequests(states:[OPEN],first:100,after:$after,orderBy:{field:CREATED_AT,direction:ASC})",
  );
  expect(GITHUB_REVIEW_REQUESTS).toContain("reviewRequests(first:100)");
});

test("an empty repository is a whole, empty scan after one read", async () => {
  const repo = repository(0);
  expect(await collectGithubReviewRequests(repo.readPage, target)).toEqual({
    repositoryNodeId: REPO_ID,
    pulls: [],
  });
  expect(repo.asked).toEqual([null]);
});

test("A1: a draft on page two and the newest pull request are part of the scan; only ids, numbers and reviewers are kept", async () => {
  const repo = repository(150, (number) =>
    number === 120
      ? pull(number, [request("RR_draft", user(42))], { isDraft: true })
      : number === 150
        ? pull(number, [request("RR_new", team(7))])
        : pull(number),
  );
  const scan = await collectGithubReviewRequests(repo.readPage, target);
  expect(repo.asked).toEqual([null, "c1"]);
  expect(scan.pulls).toHaveLength(150);
  expect(scan.pulls[119]).toEqual({
    number: 120,
    requests: [{ id: "RR_draft", reviewer: { kind: "user", id: 42 } }],
  });
  expect(scan.pulls[149]).toEqual({
    number: 150,
    requests: [{ id: "RR_new", reviewer: { kind: "team", id: 7 } }],
  });
  expect(JSON.stringify(scan)).not.toContain(SENTINEL);
  expect(JSON.stringify(scan)).not.toContain("PR_");
});

test.each([
  [1, 1],
  [100, 1],
  [101, 2],
  [999, 10],
  [1_000, 10],
])(
  "%i open pull requests are read in exactly %i pages, never an eleventh",
  async (total, pages) => {
    const repo = repository(total);
    const scan = await collectGithubReviewRequests(repo.readPage, target);
    expect(scan.pulls.map((p) => p.number)).toEqual(
      Array.from({ length: total }, (_, i) => i + 1),
    );
    expect(repo.asked).toHaveLength(pages);
    expect(repo.asked.slice(1)).toEqual(
      Array.from({ length: pages - 1 }, (_, i) => `c${i + 1}`),
    );
  },
);

test("1,001 open pull requests are refused on the first page as pullLimit, nothing parsed and nothing more read", async () => {
  // The first page's nodes are garbage: the bound refuses before them.
  const repo = repository(1_001, () => ({ junk: true }));
  expect(
    (await refusal(collectGithubReviewRequests(repo.readPage, target))).kind,
  ).toBe("pullLimit");
  expect(repo.asked).toEqual([null]);
});

test("a total that grows past the bound on a later page refuses there, without another page", async () => {
  const repo = repository(200, undefined, (data, index) => {
    if (index === 1) connection(data).totalCount = 1_001;
  });
  expect(
    (await refusal(collectGithubReviewRequests(repo.readPage, target))).kind,
  ).toBe("pullLimit");
  expect(repo.asked).toEqual([null, "c1"]);
});

test("a pull request's inline list: 100 requests count, 101 are requestLimit, a next page or a short list is evidence", async () => {
  const hundred = Array.from({ length: 100 }, (_, i) =>
    request(`RR_${i}`, user(1_000 + i)),
  );
  const ok = repository(1, (number) => pull(number, hundred));
  expect(
    (await collectGithubReviewRequests(ok.readPage, target)).pulls[0]!.requests,
  ).toHaveLength(100);

  const cases: [string, Node, GithubReviewRequestRefusal["kind"]][] = [
    [
      "101 requests",
      {
        totalCount: 101,
        pageInfo: { hasNextPage: true },
        nodes: hundred,
      },
      "requestLimit",
    ],
    [
      "a next page within the bound",
      { totalCount: 100, pageInfo: { hasNextPage: true }, nodes: hundred },
      "evidence",
    ],
    [
      "a missing hasNextPage",
      { totalCount: 100, pageInfo: {}, nodes: hundred },
      "evidence",
    ],
    [
      "fewer nodes than the total",
      {
        totalCount: 100,
        pageInfo: { hasNextPage: false },
        nodes: hundred.slice(1),
      },
      "evidence",
    ],
    [
      "more nodes than the total",
      { totalCount: 99, pageInfo: { hasNextPage: false }, nodes: hundred },
      "evidence",
    ],
    [
      "a negative total",
      { totalCount: -1, pageInfo: { hasNextPage: false }, nodes: [] },
      "evidence",
    ],
    ["no list", null as unknown as Node, "evidence"],
  ];
  for (const [name, list, kind] of cases) {
    const repo = repository(150, (number) =>
      number === 50 ? pull(number, [], { reviewRequests: list }) : pull(number),
    );
    const err = await refusal(
      collectGithubReviewRequests(repo.readPage, target),
    );
    expect([name, err.kind]).toEqual([name, kind]);
    // Refused on the first page: the second is never asked for.
    expect(repo.asked).toEqual([null]);
  }
});

test("each contradictory, partial or malformed page refuses the whole scan with no later page", async () => {
  const cases: [
    string,
    (data: Node, index: number) => void,
    number,
    GithubReviewRequestRefusal["kind"],
  ][] = [
    [
      "a repeated cursor",
      (data, index) => {
        if (index === 1) connection(data).pageInfo.endCursor = "c1";
      },
      2,
      "evidence",
    ],
    [
      "a blank cursor",
      (data, index) => {
        if (index === 0) connection(data).pageInfo.endCursor = "  ";
      },
      1,
      "evidence",
    ],
    [
      "a cursor of 513 characters",
      (data, index) => {
        if (index === 0) connection(data).pageInfo.endCursor = "c".repeat(513);
      },
      1,
      "evidence",
    ],
    [
      "a changed total",
      (data, index) => {
        if (index === 1) connection(data).totalCount = 301;
      },
      2,
      "evidence",
    ],
    [
      "a short page",
      (data, index) => {
        if (index === 0) connection(data).nodes.pop();
      },
      1,
      "evidence",
    ],
    [
      "a page claiming no next page early",
      (data, index) => {
        if (index === 0) connection(data).pageInfo.hasNextPage = false;
      },
      1,
      "evidence",
    ],
    [
      "a last page claiming more",
      (data, index) => {
        if (index === 2) {
          connection(data).pageInfo.hasNextPage = true;
          connection(data).pageInfo.endCursor = "c3";
        }
      },
      3,
      "evidence",
    ],
    [
      "a pull request repeated across pages",
      (data, index) => {
        if (index === 1) connection(data).nodes[0] = pull(1);
      },
      2,
      "evidence",
    ],
    [
      "a pull request node ID repeated under another number",
      (data, index) => {
        if (index === 1)
          connection(data).nodes[0] = pull(101, [], { id: "PR_3" });
      },
      2,
      "evidence",
    ],
    [
      "a number repeated under another node ID",
      (data, index) => {
        if (index === 1)
          connection(data).nodes[0] = pull(3, [], { id: "PR_other" });
      },
      2,
      "evidence",
    ],
    [
      "a request node ID repeated on another pull request",
      (data, index) => {
        if (index === 0) {
          connection(data).nodes[0] = pull(1, [request("RR_1", user(1))]);
          connection(data).nodes[1] = pull(2, [request("RR_1", user(2))]);
        }
      },
      1,
      "evidence",
    ],
    [
      "a closed pull request",
      (data, index) => {
        if (index === 1)
          connection(data).nodes[5] = pull(106, [], { state: "CLOSED" });
      },
      2,
      "evidence",
    ],
    [
      "a merged pull request",
      (data, index) => {
        if (index === 0)
          connection(data).nodes[5] = pull(6, [], { state: "MERGED" });
      },
      1,
      "evidence",
    ],
    [
      "a number past GraphQL Int",
      (data, index) => {
        if (index === 0) connection(data).nodes[5] = pull(2_147_483_648);
      },
      1,
      "evidence",
    ],
    [
      "a number of zero",
      (data, index) => {
        if (index === 0) connection(data).nodes[5] = pull(0);
      },
      1,
      "evidence",
    ],
    [
      "a node ID outside the grammar",
      (data, index) => {
        if (index === 0)
          connection(data).nodes[5] = pull(6, [], { id: "PR 6" });
      },
      1,
      "evidence",
    ],
    [
      "another repository's name",
      (data, index) => {
        if (index === 1) (data.repository as Node).nameWithOwner = "acme/api";
      },
      2,
      "evidence",
    ],
    [
      "a repository node that changes between pages, without a pin",
      (data, index) => {
        if (index === 1) (data.repository as Node).id = "R_kgDOOther";
      },
      2,
      "evidence",
    ],
    [
      "a missing repository",
      (data, index) => {
        if (index === 0) data.repository = null;
      },
      1,
      "evidence",
    ],
    [
      "a repository node ID outside the grammar",
      (data, index) => {
        if (index === 0) (data.repository as Node).id = "";
      },
      1,
      "evidence",
    ],
    [
      "a missing page info",
      (data, index) => {
        if (index === 0) delete (connection(data) as Node).pageInfo;
      },
      1,
      "evidence",
    ],
  ];
  for (const [name, edit, reads, kind] of cases) {
    const repo = repository(300, undefined, edit);
    const err = await refusal(
      collectGithubReviewRequests(repo.readPage, target),
    );
    expect([name, err.kind, repo.asked.length]).toEqual([name, kind, reads]);
  }
});

test("the repository name matches ignoring ASCII case only", async () => {
  const upper = repository(1, undefined, (data) => {
    (data.repository as Node).nameWithOwner = "ACME/Web";
  });
  expect(
    (await collectGithubReviewRequests(upper.readPage, target)).pulls,
  ).toHaveLength(1);
  // The Kelvin sign lowercases to "k" outside ASCII: not the same name.
  const kelvin = repository(1, undefined, (data) => {
    (data.repository as Node).nameWithOwner = "acme/Kit";
  });
  expect(
    (
      await refusal(
        collectGithubReviewRequests(kelvin.readPage, {
          owner: "acme",
          repo: "kit",
        }),
      )
    ).kind,
  ).toBe("evidence");
});

test("a pin is proven on the first page before any continuation, and on every later page", async () => {
  const first = repository(300);
  expect(
    (
      await refusal(
        collectGithubReviewRequests(first.readPage, {
          ...target,
          repositoryNodeId: "R_kgDOPinned",
        }),
      )
    ).kind,
  ).toBe("repository");
  expect(first.asked).toEqual([null]);

  const later = repository(300, undefined, (data, index) => {
    if (index === 1) (data.repository as Node).id = "R_kgDOOther";
  });
  expect(
    (
      await refusal(
        collectGithubReviewRequests(later.readPage, {
          ...target,
          repositoryNodeId: REPO_ID,
        }),
      )
    ).kind,
  ).toBe("repository");
  expect(later.asked).toEqual([null, "c1"]);

  const same = repository(300);
  expect(
    (
      await collectGithubReviewRequests(same.readPage, {
        ...target,
        repositoryNodeId: REPO_ID,
      })
    ).repositoryNodeId,
  ).toBe(REPO_ID);
});

test("a failing page reaches the caller unchanged and no later page is read", async () => {
  const repo = repository(300);
  const boom = new Error("boom");
  const readPage = async (after: string | null) => {
    if (after === "c1") {
      repo.asked.push(after);
      throw boom;
    }
    return repo.readPage(after);
  };
  expect(
    await collectGithubReviewRequests(readPage, target).catch(
      (e: unknown) => e,
    ),
  ).toBe(boom);
  expect(repo.asked).toEqual([null, "c1"]);
});

test("reviewers: User and Team by type and positive numeric ID; Bot and Mannequin never match; anything missing or ambiguous refuses", async () => {
  const scanOf = (reviewer: unknown, key = true) =>
    collectGithubReviewRequests(
      repository(1, (number) =>
        pull(number, [key ? request("RR_1", reviewer) : { id: "RR_1" }]),
      ).readPage,
      target,
    );
  expect((await scanOf(user(7))).pulls[0]!.requests[0]!.reviewer).toEqual({
    kind: "user",
    id: 7,
  });
  expect((await scanOf(team(7))).pulls[0]!.requests[0]!.reviewer).toEqual({
    kind: "team",
    id: 7,
  });
  for (const type of ["Bot", "Mannequin"])
    expect(
      (await scanOf({ __typename: type })).pulls[0]!.requests[0]!.reviewer,
    ).toEqual({ kind: "other" });
  const refused: [string, unknown, boolean?][] = [
    ["missing reviewer", undefined, false],
    ["null reviewer", null],
    ["no type", { databaseId: 7 }],
    ["unknown type", { __typename: "Organization" }],
    ["malformed type", { __typename: "User!" }],
    ["Bot with an ID", { __typename: "Bot", databaseId: 7 }],
    ["Mannequin with an ID", { __typename: "Mannequin", databaseId: 7 }],
    ["User without an ID", { __typename: "User" }],
    ["User with a null ID", user(null)],
    ["User with ID 0", user(0)],
    ["User with a negative ID", user(-7)],
    ["User with a fractional ID", user(1.5)],
    ["User with a string ID", user("7")],
    ["User with an unsafe ID", user(2 ** 53)],
    ["Team without an ID", { __typename: "Team" }],
    ["Team with a null ID", team(null)],
  ];
  for (const [name, reviewer, key] of refused)
    expect([name, (await refusal(scanOf(reviewer, key))).kind]).toEqual([
      name,
      "evidence",
    ]);
  const badId = collectGithubReviewRequests(
    repository(1, (number) => pull(number, [request("RR 1", user(7))]))
      .readPage,
    target,
  );
  expect((await refusal(badId)).kind).toBe("evidence");
});

/* -------------------------------- preview -------------------------------- */

test("preview: exactly the repository, ignoring ASCII case, with a valid node ID; a pin only matches its node", () => {
  const data = (repository: unknown) => ({ repository });
  expect(
    githubReviewRequestRepositoryOf(
      data({ id: REPO_ID, nameWithOwner: "Acme/WEB", description: SENTINEL }),
      target,
    ),
  ).toBe(REPO_ID);
  for (const repository of [
    null,
    { id: REPO_ID },
    { id: REPO_ID, nameWithOwner: "acme/api" },
    { id: REPO_ID, nameWithOwner: "acme/web2" },
    { id: "", nameWithOwner: "acme/web" },
    { id: 7, nameWithOwner: "acme/web" },
    { id: "x".repeat(257), nameWithOwner: "acme/web" },
  ]) {
    let err: unknown;
    try {
      githubReviewRequestRepositoryOf(data(repository), target);
    } catch (error) {
      err = error;
    }
    expect(err).toBeInstanceOf(GithubReviewRequestRefusal);
    expect((err as GithubReviewRequestRefusal).kind).toBe("evidence");
  }
  expect(() =>
    githubReviewRequestRepositoryOf(
      data({ id: REPO_ID, nameWithOwner: "acme/web" }),
      { ...target, repositoryNodeId: "R_kgDOPinned" },
    ),
  ).toThrow(expect.objectContaining({ kind: "repository" }));
});

/* ------------------------------ membership ------------------------------- */

const teams = (count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => ({
    id: from + i,
    slug: `${SENTINEL}-${i}`,
    organization: { login: SENTINEL },
  }));

function membershipRefusal(
  status: number,
  data: unknown,
  linked = false,
): GithubTeamMembershipRefusal["kind"] {
  try {
    githubTeamMembershipOf(status, data, linked);
  } catch (err) {
    expect(err).toBeInstanceOf(GithubTeamMembershipRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return (err as GithubTeamMembershipRefusal).kind;
  }
  throw new Error("expected a refusal");
}

test("membership: zero rows are a whole, empty membership; 99 rows count; only the IDs are kept and nothing serializes", () => {
  const none = githubTeamMembershipOf(200, [], false);
  expect(none.has(1)).toBe(false);
  const many = githubTeamMembershipOf(200, teams(99, 10), false);
  expect([many.has(10), many.has(108), many.has(109), many.has(9)]).toEqual([
    true,
    true,
    false,
    false,
  ]);
  expect(JSON.stringify(many)).toBe("{}");
  expect(Object.keys(many)).toEqual([]);
});

test("membership: 100 rows or any next page is size; a bad status, shape or ID is evidence", () => {
  expect(membershipRefusal(200, teams(100))).toBe("size");
  expect(membershipRefusal(200, teams(101))).toBe("size");
  expect(membershipRefusal(200, teams(3), true)).toBe("size");
  expect(membershipRefusal(200, [], true)).toBe("size");
  expect(membershipRefusal(201, teams(3))).toBe("evidence");
  expect(membershipRefusal(200, { teams: teams(3) })).toBe("evidence");
  expect(membershipRefusal(200, null)).toBe("evidence");
  for (const bad of [0, -1, 1.5, "7", null, 2 ** 53, undefined])
    expect(membershipRefusal(200, [{ id: 1 }, { id: bad }])).toBe("evidence");
  expect(membershipRefusal(200, [{ id: 1 }, null])).toBe("evidence");
  expect(membershipRefusal(200, [{ id: 3 }, { id: 3 }])).toBe("evidence");
});

/* -------------------------------- matching ------------------------------- */

test("A2: viewer 42 on team 7 — Me 2,6; My teams 5,6; Both 2,5,6, once each; user 7 and team 42 never match, nor Bots or Mannequins", async () => {
  const scan: GithubReviewRequestScan = await collectGithubReviewRequests(
    repository(11, (number) =>
      number === 2
        ? pull(number, [request("RR_2", user(42))])
        : number === 5
          ? pull(number, [request("RR_5", team(7))])
          : number === 6
            ? pull(number, [
                request("RR_6u", user(42)),
                request("RR_6t", team(7)),
              ])
            : number === 9
              ? pull(number, [
                  request("RR_9u", user(7)),
                  request("RR_9t", team(42)),
                ])
              : number === 11
                ? pull(number, [
                    request("RR_11b", { __typename: "Bot" }),
                    request("RR_11m", { __typename: "Mannequin" }),
                  ])
                : pull(number),
    ).readPage,
    target,
  );
  const membership = githubTeamMembershipOf(200, [{ id: 7 }, { id: 8 }], false);
  expect(
    githubReviewRequestMatches(scan, { recipient: "me", accountId: 42 }),
  ).toEqual([
    { number: 2, requestIds: ["RR_2"] },
    { number: 6, requestIds: ["RR_6u"] },
  ]);
  expect(
    githubReviewRequestMatches(scan, {
      recipient: "teams",
      accountId: 42,
      membership,
    }),
  ).toEqual([
    { number: 5, requestIds: ["RR_5"] },
    { number: 6, requestIds: ["RR_6t"] },
  ]);
  expect(
    githubReviewRequestMatches(scan, {
      recipient: "both",
      accountId: 42,
      membership,
    }),
  ).toEqual([
    { number: 2, requestIds: ["RR_2"] },
    { number: 5, requestIds: ["RR_5"] },
    { number: 6, requestIds: ["RR_6t", "RR_6u"] },
  ]);
  // Nothing visible: My teams matches nothing, Both only the direct ones.
  const empty = githubTeamMembershipOf(200, [], false);
  expect(
    githubReviewRequestMatches(scan, {
      recipient: "teams",
      accountId: 42,
      membership: empty,
    }),
  ).toEqual([]);
});

test("matching orders by number, then request ID, whatever GitHub's order; a team choice needs a real membership and the viewer a numeric ID", () => {
  const scan: GithubReviewRequestScan = {
    repositoryNodeId: REPO_ID,
    pulls: [
      {
        number: 9,
        requests: [
          { id: "RR_b", reviewer: { kind: "user", id: 42 } },
          { id: "RR_a", reviewer: { kind: "user", id: 42 } },
        ],
      },
      {
        number: 3,
        requests: [{ id: "RR_c", reviewer: { kind: "user", id: 42 } }],
      },
    ],
  };
  expect(
    githubReviewRequestMatches(scan, { recipient: "me", accountId: 42 }),
  ).toEqual([
    { number: 3, requestIds: ["RR_c"] },
    { number: 9, requestIds: ["RR_a", "RR_b"] },
  ]);
  const forged = { has: () => true } as unknown as GithubTeamMembership;
  expect(() =>
    githubReviewRequestMatches(scan, {
      recipient: "both",
      accountId: 42,
      membership: forged,
    }),
  ).toThrow(TypeError);
  expect(() =>
    githubReviewRequestMatches(scan, {
      recipient: "teams",
      accountId: 42,
    } as never),
  ).toThrow(TypeError);
  expect(() =>
    githubReviewRequestMatches(scan, { recipient: "me", accountId: 0 }),
  ).toThrow(TypeError);
});

/* ------------------------- team detail unavailable ------------------------ */

/**
 * A fake repository answering both scan documents: `make` builds pull
 * request `number` for a page read with Team fields (`teams`) or without.
 * Records every `[after, teams]` it is asked with.
 */
function documents(
  total: number,
  make: (number: number, teams: boolean) => Node,
) {
  const asked: [string | null, unknown][] = [];
  const readPage = async (after: string | null, teams?: unknown) => {
    asked.push([after, teams]);
    const data = await repository(total, (number) =>
      make(number, teams === true),
    ).readPage(after);
    return data;
  };
  return { asked, readPage };
}

/** Whether a read resolved, and to what, or which refusal it threw. */
const outcome = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({
      error:
        error instanceof GithubReviewRequestRefusal
          ? error.kind
          : error instanceof Error
            ? error.message
            : String(error),
    }),
  );

const directOnly = () => ({
  teams: () => false,
  unavailable: () => {
    throw new Error("unavailable must not be called");
  },
});

test("U8: a Me scan reads every page without Team fields; an explicit null is an unidentified reviewer, a bare Team type a known non-user, a User still needs its ID", async () => {
  const repo = documents(150, (number, teams) =>
    teams
      ? pull(number, [request(`RR_${number}`, team(7))])
      : number === 2
        ? pull(number, [request("RR_2", user(42)), request("RR_2n", null)])
        : number === 120
          ? pull(number, [request("RR_draft", user(42))], { isDraft: true })
          : number === 5
            ? pull(number, [request("RR_5", { __typename: "Team" })])
            : pull(number),
  );
  const result = await outcome(
    collectGithubReviewRequests(repo.readPage, target, directOnly()),
  );
  expect(repo.asked).toEqual([
    [null, false],
    ["c1", false],
  ]);
  expect(result).toHaveProperty("value");
  const scan = (result as { value: GithubReviewRequestScan }).value;
  expect(scan.pulls[1]).toEqual({
    number: 2,
    requests: [
      { id: "RR_2", reviewer: { kind: "user", id: 42 } },
      { id: "RR_2n", reviewer: { kind: "hidden" } },
    ],
  });
  expect(scan.pulls[4]).toEqual({
    number: 5,
    requests: [{ id: "RR_5", reviewer: { kind: "other" } }],
  });
  expect(
    githubReviewRequestMatches(scan, { recipient: "me", accountId: 42 }),
  ).toEqual([
    { number: 2, requestIds: ["RR_2"] },
    { number: 120, requestIds: ["RR_draft"] },
  ]);
});

test("U8: without Team fields, null is the only unidentified reviewer; anything missing, malformed or contradicting the document still refuses", async () => {
  const scanOf = (reviewer: unknown, key = true) =>
    outcome(
      collectGithubReviewRequests(
        documents(1, (number) =>
          pull(number, [key ? request("RR_1", reviewer) : { id: "RR_1" }]),
        ).readPage,
        target,
        directOnly(),
      ),
    );
  const refused: [string, unknown, boolean?][] = [
    ["missing reviewer", undefined, false],
    ["no type", {}],
    ["no type with an ID", { databaseId: 7 }],
    ["unknown type", { __typename: "Organization" }],
    ["User without an ID", { __typename: "User" }],
    ["User with ID 0", user(0)],
    ["Team with an ID not asked for", team(7)],
    ["Team with a null ID", team(null)],
    ["Bot with an ID", { __typename: "Bot", databaseId: 7 }],
  ];
  for (const [name, reviewer, key] of refused)
    expect([name, await scanOf(reviewer, key)]).toEqual([
      name,
      { error: "evidence" },
    ]);
  expect(await scanOf(null)).toEqual({
    value: {
      repositoryNodeId: REPO_ID,
      pulls: [
        { number: 1, requests: [{ id: "RR_1", reviewer: { kind: "hidden" } }] },
      ],
    },
  });
});

test("U8: a team scan that meets a hidden reviewer keeps that page's direct evidence, reports once and reads on without Team fields; the scan never proves a team choice", async () => {
  const unavailable = vi.fn();
  const repo = documents(250, (number, teams) =>
    number === 2
      ? pull(number, [request("RR_2", user(42))])
      : number === 5 && teams
        ? pull(number, [request("RR_5", team(7))])
        : number === 9
          ? pull(number, [request("RR_9", null)])
          : number === 150 && !teams
            ? pull(number, [request("RR_150", { __typename: "Team" })])
            : number === 220
              ? pull(number, [request("RR_220", user(42))])
              : pull(number),
  );
  const result = await outcome(
    collectGithubReviewRequests(repo.readPage, target, {
      teams: () => true,
      unavailable,
    }),
  );
  expect(repo.asked).toEqual([
    [null, true],
    ["c1", false],
    ["c2", false],
  ]);
  expect(unavailable).toHaveBeenCalledTimes(1);
  const scan = (result as { value: GithubReviewRequestScan }).value;
  expect(scan.pulls[8]).toEqual({
    number: 9,
    requests: [{ id: "RR_9", reviewer: { kind: "hidden" } }],
  });
  expect(
    githubReviewRequestMatches(scan, { recipient: "me", accountId: 42 }),
  ).toEqual([
    { number: 2, requestIds: ["RR_2"] },
    { number: 220, requestIds: ["RR_220"] },
  ]);
  const membership = githubTeamMembershipOf(200, [{ id: 7 }], false);
  for (const recipient of ["teams", "both"] as const)
    expect(() =>
      githubReviewRequestMatches(scan, {
        recipient,
        accountId: 42,
        membership,
      }),
    ).toThrow(TypeError);
});

test("U8: a hidden reviewer's report may end the scan: its throw arrives unchanged and no later page is read", async () => {
  const stop = new Error("no Me demand left");
  const repo = documents(250, (number) =>
    number === 150 ? pull(number, [request("RR_150", null)]) : pull(number),
  );
  const result = await collectGithubReviewRequests(repo.readPage, target, {
    teams: () => true,
    unavailable: () => {
      throw stop;
    },
  }).catch((error: unknown) => error);
  expect(result).toBe(stop);
  expect(repo.asked).toEqual([
    [null, true],
    ["c1", true],
  ]);
});

test("U8: team demand gone between pages turns the rest direct without a report; direct-only evidence never proves a team choice, not even an empty scan", async () => {
  let teams = true;
  const repo = documents(250, (number, full) =>
    number === 5 && full
      ? pull(number, [request("RR_5", team(7))])
      : pull(number),
  );
  const readPage = async (after: string | null, full?: unknown) => {
    const data = await repo.readPage(after, full);
    teams = false;
    return data;
  };
  const unavailable = vi.fn();
  const scan = (
    (await outcome(
      collectGithubReviewRequests(readPage, target, {
        teams: () => teams,
        unavailable,
      }),
    )) as { value: GithubReviewRequestScan }
  ).value;
  expect(repo.asked).toEqual([
    [null, true],
    ["c1", false],
    ["c2", false],
  ]);
  expect(unavailable).not.toHaveBeenCalled();
  const membership = githubTeamMembershipOf(200, [{ id: 7 }], false);
  expect(() =>
    githubReviewRequestMatches(scan, {
      recipient: "teams",
      accountId: 42,
      membership,
    }),
  ).toThrow(TypeError);

  const empty = documents(0, () => pull(0));
  const nothing = (
    (await outcome(
      collectGithubReviewRequests(empty.readPage, target, directOnly()),
    )) as { value: GithubReviewRequestScan }
  ).value;
  expect(nothing).toEqual({ repositoryNodeId: REPO_ID, pulls: [] });
  for (const recipient of ["teams", "both"] as const)
    expect(() =>
      githubReviewRequestMatches(nothing, {
        recipient,
        accountId: 42,
        membership,
      }),
    ).toThrow(TypeError);
  // A whole scan with Team fields proves a team choice, even an empty one.
  const full = documents(0, () => pull(0));
  const proven = await collectGithubReviewRequests(full.readPage, target, {
    teams: () => true,
    unavailable,
  });
  expect(full.asked).toEqual([[null, true]]);
  expect(
    githubReviewRequestMatches(proven, {
      recipient: "teams",
      accountId: 42,
      membership,
    }),
  ).toEqual([]);
});

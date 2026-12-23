/**
 * A review comment list counts only when its pages prove the complete list of
 * exactly one pull request, under the review list's page rules: whole `200`
 * pages, every comment well formed and of that pull request, no ID twice, an
 * end the pages themselves establish and no contradictory reply chain. Each
 * comment keeps only its ID, parent ID, creation time and whether another
 * proven account wrote it. Synthetic pages only, shaped like GitHub's REST
 * answers (2022-11-28); no live reads.
 */
import { expect, test } from "vitest";
import {
  GithubReviewCommentRefusal,
  collectGithubReviewComments,
  type GithubReviewComment,
} from "./githubReviewCommentEvidence.ts";
import type { GithubReviewPage } from "./githubReviewEvidence.ts";

const SENTINEL = "SENTINEL-COMMENT-TEXT";
const API = "https://api.github.com";
const PULL_URL = `${API}/repos/acme/web/pulls/7`;
const ME = 42;
const CREATED = "2026-12-18T20:51:42Z";
const AT = Date.UTC(2026, 11, 18, 20, 51, 42);
const target = {
  apiBase: API,
  owner: "acme",
  repo: "web",
  number: 7,
  accountId: ME,
};

/** A comment as GitHub lists it; `parent` makes it a reply. */
function comment(
  id: number,
  parent?: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    node_id: SENTINEL,
    pull_request_review_id: 9000 + id,
    diff_hunk: SENTINEL,
    path: `src/${SENTINEL}.ts`,
    commit_id: "a".repeat(40),
    user: { id: 1000 + id, login: SENTINEL },
    body: SENTINEL,
    created_at: CREATED,
    updated_at: "2026-12-19T08:00:00Z",
    html_url: `https://github.com/acme/web/pull/7#discussion_r${id}`,
    pull_request_url: PULL_URL,
    author_association: SENTINEL,
    ...(parent !== undefined ? { in_reply_to_id: parent } : {}),
    ...over,
  };
}

/**
 * `count` comments from `from`: every third replies to the one before it,
 * always a top-level comment.
 */
const run = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => {
    const id = from + index;
    return comment(id, id % 3 === 0 ? id - 1 : undefined);
  });

/** Pages by number; each read is recorded. */
function pages(
  answers: Record<number, Partial<GithubReviewPage> & { data: unknown }>,
) {
  const reads: number[] = [];
  return {
    reads,
    read: async (page: number): Promise<GithubReviewPage> => {
      reads.push(page);
      const answer = answers[page];
      if (!answer) throw new Error(`unexpected page ${page}`);
      return { status: 200, advertisesNext: false, ...answer };
    },
  };
}

/** A list of `total` comments as GitHub pages it: a Link while more follow. */
function listing(total: number): Parameters<typeof pages>[0] {
  const answers: Parameters<typeof pages>[0] = {};
  for (let page = 1; page <= 11; page += 1) {
    const from = (page - 1) * 100;
    const count = Math.max(0, Math.min(100, total - from));
    answers[page] = {
      data: run(from + 1, count),
      advertisesNext: total > from + 100,
    };
  }
  return answers;
}

async function list(
  answers: Parameters<typeof pages>[0],
  confirm = false,
): Promise<{ comments: GithubReviewComment[]; reads: number[] }> {
  const source = pages(answers);
  const comments = await collectGithubReviewComments(source.read, target, {
    confirm,
  });
  return { comments, reads: source.reads };
}

async function refusal(
  answers: Parameters<typeof pages>[0],
  confirm = false,
): Promise<{ kind: string; reads: number[] }> {
  const source = pages(answers);
  try {
    await collectGithubReviewComments(source.read, target, { confirm });
  } catch (err) {
    expect(err).toBeInstanceOf(GithubReviewCommentRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return {
      kind: (err as GithubReviewCommentRefusal).kind,
      reads: source.reads,
    };
  }
  throw new Error("expected a GithubReviewCommentRefusal");
}

const one = (...values: Record<string, unknown>[]) => ({
  1: { data: values },
});

/* ------------------------------- projection ------------------------------- */

test("keeps only ID, parent ID, creation time and the other-account fact; no body, diff, path, identity or link", async () => {
  const big = 2 ** 40 + 3;
  const { comments, reads } = await list(
    one(
      comment(big),
      comment(51),
      comment(90, 51, { user: { id: ME, login: "OCTO" } }),
      comment(91, 51, { user: null }),
      comment(92, 51, { user: undefined }),
      comment(93, big, { created_at: "2024-02-29T23:59:59.5Z" }),
      // A reply whose original is not listed (deleted, say).
      comment(94, 7),
    ),
  );
  expect(reads).toEqual([1]);
  expect(comments).toEqual([
    { id: big, createdAt: AT, byOther: true },
    { id: 51, createdAt: AT, byOther: true },
    { id: 90, inReplyTo: 51, createdAt: AT, byOther: false },
    { id: 91, inReplyTo: 51, createdAt: AT, byOther: false },
    { id: 92, inReplyTo: 51, createdAt: AT, byOther: false },
    {
      id: 93,
      inReplyTo: big,
      createdAt: Date.UTC(2024, 1, 29, 23, 59, 59, 500),
      byOther: true,
    },
    { id: 94, inReplyTo: 7, createdAt: AT, byOther: true },
  ]);
  const text = JSON.stringify(comments);
  expect(text).not.toContain(SENTINEL);
  expect(text).not.toContain("github.com");
  expect(text).not.toContain("src/");
});

test("the public answer's shape: 29 comments, 11 originals and 18 replies to 10 of them, kept in GitHub's order", async () => {
  // Originals 1..11; replies 12..29 to originals 1..10, up to five each,
  // listed by creation as GitHub does, not grouped by thread.
  const replies: [number, number][] = [
    [12, 1],
    [13, 2],
    [14, 1],
    [15, 3],
    [16, 1],
    [17, 4],
    [18, 5],
    [19, 1],
    [20, 6],
    [21, 7],
    [22, 8],
    [23, 1],
    [24, 9],
    [25, 10],
    [26, 2],
    [27, 3],
    [28, 4],
    [29, 5],
  ];
  const data = [
    ...Array.from({ length: 11 }, (_, index) => comment(index + 1)),
    ...replies.map(([id, parent]) => comment(id, parent)),
  ];
  const { comments } = await list({ 1: { data } });
  expect(comments.map((c) => c.id)).toEqual(
    Array.from({ length: 29 }, (_, index) => index + 1),
  );
  expect(comments.filter((c) => c.inReplyTo === undefined)).toHaveLength(11);
  expect(new Set(comments.map((c) => c.inReplyTo)).size - 1).toBe(10);
  expect(comments.filter((c) => c.inReplyTo === 1)).toHaveLength(5);
  expect(await list({ 1: { data: [] } })).toEqual({
    comments: [],
    reads: [1],
  });
});

test("a reply on a later page may name an original on an earlier page", async () => {
  const { comments } = await list({
    1: { data: run(1, 100), advertisesNext: true },
    2: { data: [comment(101, 2), comment(102, 5)] },
  });
  expect(comments.slice(-2)).toEqual([
    { id: 101, inReplyTo: 2, createdAt: AT, byOther: true },
    { id: 102, inReplyTo: 5, createdAt: AT, byOther: true },
  ]);
});

test.each<[string, Record<string, unknown>]>([
  ["zero ID", comment(0)],
  ["negative ID", comment(-1)],
  ["fractional ID", comment(1.5)],
  ["string ID", { ...comment(1), id: "1" }],
  ["unsafe ID", comment(2 ** 53)],
  [
    "another pull request",
    comment(1, undefined, {
      pull_request_url: `${API}/repos/acme/web/pulls/8`,
    }),
  ],
  [
    "another repository",
    comment(1, undefined, {
      pull_request_url: `${API}/repos/acme/api/pulls/7`,
    }),
  ],
  [
    "another host",
    comment(1, undefined, {
      pull_request_url: "https://api.github.example/repos/acme/web/pulls/7",
    }),
  ],
  [
    "a trailing slash",
    comment(1, undefined, { pull_request_url: `${PULL_URL}/` }),
  ],
  [
    "an issue URL",
    comment(1, undefined, {
      pull_request_url: `${API}/repos/acme/web/issues/7`,
    }),
  ],
  [
    "no pull request URL",
    comment(1, undefined, { pull_request_url: undefined }),
  ],
  ["a null parent", comment(2, undefined, { in_reply_to_id: null })],
  ["a zero parent", comment(2, 0)],
  ["a string parent", comment(2, undefined, { in_reply_to_id: "1" })],
  ["an unsafe parent", comment(2, 2 ** 53)],
  ["itself as parent", comment(2, 2)],
  ["no creation time", comment(1, undefined, { created_at: undefined })],
  ["a null creation time", comment(1, undefined, { created_at: null })],
  [
    "an offset creation time",
    comment(1, undefined, { created_at: "2026-12-18T21:51:42+01:00" }),
  ],
  [
    "an impossible date",
    comment(1, undefined, { created_at: "2026-02-30T10:00:00Z" }),
  ],
  [
    "a pre-epoch time",
    comment(1, undefined, { created_at: "1969-12-31T23:59:59Z" }),
  ],
  ["a numeric time", comment(1, undefined, { created_at: AT })],
  ["an author without ID", comment(1, undefined, { user: { login: "ada" } })],
  ["a string author ID", comment(1, undefined, { user: { id: "7" } })],
  ["a zero author ID", comment(1, undefined, { user: { id: 0 } })],
  ["a string author", comment(1, undefined, { user: "ada" })],
  ["an array author", comment(1, undefined, { user: [7] })],
])("a comment with %s refuses the whole list", async (_name, bad) => {
  expect(await refusal(one(comment(99), bad))).toEqual({
    kind: "evidence",
    reads: [1],
  });
});

test.each<[string, Parameters<typeof pages>[0]]>([
  ["a partial answer", { 1: { status: 206, data: run(1, 3) } }],
  ["a non-200 answer", { 1: { status: 201, data: run(1, 3) } }],
  ["an object", { 1: { data: { comments: run(1, 3) } } }],
  ["null", { 1: { data: null } }],
  ["a non-object row", { 1: { data: [comment(1), 2] } }],
  ["101 rows", { 1: { data: run(1, 101) } }],
  [
    "an ID twice on a page",
    { 1: { data: [comment(1), comment(2), comment(1)] } },
  ],
  ["a reply to a listed reply", one(comment(1), comment(2, 1), comment(3, 2))],
  [
    "a reply to a later listed reply",
    one(comment(1), comment(3, 2), comment(2, 1)),
  ],
])("%s refuses the list", async (_name, answers) => {
  expect((await refusal(answers)).kind).toBe("evidence");
});

test("a reply to a listed reply on another page refuses the list", async () => {
  expect(
    await refusal({
      1: { data: run(1, 100), advertisesNext: true },
      2: { data: [comment(101, 3)] },
    }),
  ).toEqual({ kind: "evidence", reads: [1, 2] });
});

/* --------------------------------- paging --------------------------------- */

test.each([
  [99, [1]],
  [100, [1, 2]],
  [101, [1, 2]],
  [999, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
])("%i comments take reads %j", async (total, reads) => {
  const read = await list(listing(total));
  expect(read.reads).toEqual(reads);
  expect(read.comments).toHaveLength(total);
  expect(new Set(read.comments.map((c) => c.id)).size).toBe(total);
});

test("1000 comments refuse the list at a full tenth page, never asking for an eleventh", async () => {
  expect(await refusal(listing(1000))).toEqual({
    kind: "size",
    reads: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  });
  expect(await refusal(listing(1000), true)).toEqual({
    kind: "size",
    reads: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  });
});

test("confirmed, 999 comments take 19 reads, 101 take 3, 100 take 3 and 99 take 1", async () => {
  expect((await list(listing(999), true)).reads).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 1, 2, 3, 4, 5, 6, 7, 8, 9,
  ]);
  expect((await list(listing(101), true)).reads).toEqual([1, 2, 1]);
  expect((await list(listing(100), true)).reads).toEqual([1, 2, 1]);
  expect((await list(listing(99), true)).reads).toEqual([1]);
});

test("a full page always reads the next page, Link or not", async () => {
  const unlinked = await list({
    1: { data: run(1, 100) },
    2: { data: run(101, 1) },
  });
  expect([unlinked.comments.length, unlinked.reads]).toEqual([101, [1, 2]]);
});

test("a short page naming a next page, an empty page a full page named and an ID repeated across pages are refused", async () => {
  expect(
    await refusal({ 1: { data: run(1, 99), advertisesNext: true } }),
  ).toEqual({ kind: "evidence", reads: [1] });
  expect(
    await refusal({
      1: { data: run(1, 100), advertisesNext: true },
      2: { data: [] },
    }),
  ).toEqual({ kind: "evidence", reads: [1, 2] });
  expect(
    await refusal({
      1: { data: run(1, 100) },
      2: { data: [comment(100)] },
    }),
  ).toEqual({ kind: "evidence", reads: [1, 2] });
  expect(
    await refusal({
      1: { data: run(1, 100) },
      2: { status: 206, data: run(101, 1) },
    }),
  ).toEqual({ kind: "evidence", reads: [1, 2] });
});

/* ------------------------------ confirmation ------------------------------ */

/** Pages whose answers change between the first and the second read. */
function changing(
  first: Parameters<typeof pages>[0],
  second: Parameters<typeof pages>[0],
) {
  const reads: number[] = [];
  const asked = new Set<number>();
  return {
    reads,
    read: async (page: number): Promise<GithubReviewPage> => {
      reads.push(page);
      const answers = asked.has(page) ? second : first;
      asked.add(page);
      return { status: 200, advertisesNext: false, ...answers[page]! };
    },
  };
}

test.each<[string, Record<string, unknown>[]]>([
  ["a comment gone", [...run(2, 99), comment(200)]],
  ["the order changed", [...run(1, 100)].reverse()],
  ["a parent changed", [comment(1, 50), ...run(2, 99)]],
  [
    "a creation time changed",
    [
      comment(1, undefined, { created_at: "2026-12-18T20:51:43Z" }),
      ...run(2, 99),
    ],
  ],
  [
    "an author changed",
    [comment(1, undefined, { user: { id: ME } }), ...run(2, 99)],
  ],
])(
  "confirm refuses a full page whose second read shows %s",
  async (_name, again) => {
    const source = changing(
      { 1: { data: run(1, 100) }, 2: { data: run(101, 1) } },
      { 1: { data: again } },
    );
    await expect(
      collectGithubReviewComments(source.read, target, { confirm: true }),
    ).rejects.toMatchObject({ kind: "evidence" });
    expect(source.reads).toEqual([1, 2, 1]);
  },
);

test("confirm keeps a page whose second read changed only fields it does not keep", async () => {
  const source = changing(
    { 1: { data: run(1, 100) }, 2: { data: run(101, 1) } },
    {
      1: {
        data: run(1, 100).map((c) => ({
          ...c,
          body: "edited",
          updated_at: "2026-12-19T09:00:00Z",
          user: { ...(c.user as object), login: "renamed" },
        })),
      },
    },
  );
  const comments = await collectGithubReviewComments(source.read, target, {
    confirm: true,
  });
  expect([comments.length, source.reads]).toEqual([101, [1, 2, 1]]);
});

test("confirm refuses a full page that now names a next page its observed successor showed empty, with no further read", async () => {
  const source = changing(
    { 1: { data: run(1, 100) }, 2: { data: [] } },
    { 1: { data: run(1, 100), advertisesNext: true } },
  );
  await expect(
    collectGithubReviewComments(source.read, target, { confirm: true }),
  ).rejects.toMatchObject({ kind: "evidence" });
  expect(source.reads).toEqual([1, 2, 1]);
});

test("a read that fails stops the list: no later page is asked for", async () => {
  const reads: number[] = [];
  await expect(
    collectGithubReviewComments(
      async (page) => {
        reads.push(page);
        if (page === 2) throw new Error("network");
        return { status: 200, data: run(1, 100), advertisesNext: true };
      },
      target,
      { confirm: true },
    ),
  ).rejects.toThrow("network");
  expect(reads).toEqual([1, 2]);
});

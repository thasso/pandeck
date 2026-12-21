/**
 * A review list counts only when its pages prove the complete list of exactly
 * one pull request: whole `200` pages, every review well formed and of that
 * pull request, no ID twice, and an end the pages themselves establish. Each
 * review keeps only its ID, state, submission time, whether another proven
 * account made it and whether it has a written summary. Synthetic pages only.
 */
import { expect, test } from "vitest";
import {
  GithubReviewRefusal,
  collectGithubReviews,
  type GithubReview,
  type GithubReviewPage,
} from "./githubReviewEvidence.ts";

const SENTINEL = "SENTINEL-REVIEW-TEXT";
const API = "https://api.github.com";
const PULL_URL = `${API}/repos/acme/web/pulls/7`;
const ME = 42;
const target = {
  apiBase: API,
  owner: "acme",
  repo: "web",
  number: 7,
  accountId: ME,
};

function review(
  id: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    node_id: SENTINEL,
    user: { id: 1000 + id, login: SENTINEL },
    body: "",
    state: "COMMENTED",
    html_url: `https://github.com/acme/web/pull/7#pullrequestreview-${id}`,
    pull_request_url: PULL_URL,
    submitted_at: "2026-12-18T20:51:42Z",
    commit_id: "a".repeat(40),
    author_association: SENTINEL,
    ...over,
  };
}

const ids = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => review(from + index));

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

async function list(
  answers: Parameters<typeof pages>[0],
  confirm = false,
): Promise<{ reviews: GithubReview[]; reads: number[] }> {
  const source = pages(answers);
  const reviews = await collectGithubReviews(source.read, target, { confirm });
  return { reviews, reads: source.reads };
}

async function refusal(
  answers: Parameters<typeof pages>[0],
  confirm = false,
): Promise<{ kind: string; reads: number[] }> {
  const source = pages(answers);
  try {
    await collectGithubReviews(source.read, target, { confirm });
  } catch (err) {
    expect(err).toBeInstanceOf(GithubReviewRefusal);
    expect((err as Error).message).not.toContain(SENTINEL);
    return { kind: (err as GithubReviewRefusal).kind, reads: source.reads };
  }
  throw new Error("expected a GithubReviewRefusal");
}

const one = (value: Record<string, unknown>) => ({ 1: { data: [value] } });

/* ------------------------------- projection ------------------------------- */

test("keeps only ID, state, submission time, other-account and summary facts; no body, identity or link", async () => {
  const big = 2 ** 40 + 3;
  const { reviews, reads } = await list({
    1: {
      data: [
        review(big, { state: "APPROVED", body: null }),
        review(2, { state: "CHANGES_REQUESTED", body: SENTINEL }),
        review(3, { body: `  ${SENTINEL}  ` }),
        review(4, { body: " \n\t " }),
        review(5, { state: "DISMISSED", user: { id: ME, login: "OCTO" } }),
        review(6, { state: "PENDING", submitted_at: null }),
        review(7, { state: "PENDING", submitted_at: undefined }),
        review(8, { user: null, body: undefined }),
        review(9, { user: undefined, submitted_at: "2024-02-29T23:59:59.5Z" }),
      ],
    },
  });
  expect(reads).toEqual([1]);
  const at = Date.UTC(2026, 11, 18, 20, 51, 42);
  expect(reviews).toEqual([
    {
      id: big,
      state: "approved",
      submittedAt: at,
      byOther: true,
      summary: false,
    },
    {
      id: 2,
      state: "changesRequested",
      submittedAt: at,
      byOther: true,
      summary: true,
    },
    {
      id: 3,
      state: "commented",
      submittedAt: at,
      byOther: true,
      summary: true,
    },
    {
      id: 4,
      state: "commented",
      submittedAt: at,
      byOther: true,
      summary: false,
    },
    {
      id: 5,
      state: "dismissed",
      submittedAt: at,
      byOther: false,
      summary: false,
    },
    { id: 6, state: "pending", byOther: true, summary: false },
    { id: 7, state: "pending", byOther: true, summary: false },
    {
      id: 8,
      state: "commented",
      submittedAt: at,
      byOther: false,
      summary: false,
    },
    {
      id: 9,
      state: "commented",
      submittedAt: Date.UTC(2024, 1, 29, 23, 59, 59, 500),
      byOther: false,
      summary: false,
    },
  ]);
  expect(JSON.stringify(reviews)).not.toContain(SENTINEL);
  expect(JSON.stringify(reviews)).not.toContain("github.com");
});

test("ties in submission time and IDs out of order are kept as GitHub listed them", async () => {
  const { reviews } = await list({
    1: { data: [review(30), review(10), review(20)] },
  });
  expect(reviews.map((r) => r.id)).toEqual([30, 10, 20]);
  expect(new Set(reviews.map((r) => r.submittedAt)).size).toBe(1);
});

test.each<[string, Record<string, unknown>]>([
  ["a zero ID", review(0)],
  ["a negative ID", review(-1)],
  ["a fractional ID", review(1.5)],
  ["an ID past the safe range", review(2 ** 53)],
  ["a string ID", review(1, { id: "1" })],
  ["no ID", review(1, { id: undefined })],
  ["an unknown state", review(1, { state: "SUBMITTED" })],
  ["a lowercase state", review(1, { state: "approved" })],
  ["an inherited state name", review(1, { state: "toString" })],
  ["no state", review(1, { state: null })],
  ["a submitted review without a time", review(1, { submitted_at: null })],
  [
    "an approval without a time",
    review(1, { state: "APPROVED", submitted_at: undefined }),
  ],
  ["a pending review with a time", review(1, { state: "PENDING" })],
  [
    "a pending review with an empty time",
    review(1, { state: "PENDING", submitted_at: "" }),
  ],
  [
    "Feb 29 of a common year",
    review(1, { submitted_at: "2026-02-29T10:00:00Z" }),
  ],
  ["April 31", review(1, { submitted_at: "2026-04-31T10:00:00Z" })],
  ["hour 24", review(1, { submitted_at: "2026-12-18T24:00:00Z" })],
  ["a 60th second", review(1, { submitted_at: "2026-12-18T10:00:60Z" })],
  [
    "an offset instead of UTC",
    review(1, { submitted_at: "2026-12-18T10:00:00+01:00" }),
  ],
  ["a date only", review(1, { submitted_at: "2026-12-18" })],
  ["a numeric time", review(1, { submitted_at: 1_766_000_000_000 })],
  ["an author without an ID", review(1, { user: { login: "x" } })],
  ["an author ID of zero", review(1, { user: { id: 0 } })],
  ["a string author ID", review(1, { user: { id: "1001" } })],
  ["an author that is not an object", review(1, { user: "someone" })],
  ["an author that is an array", review(1, { user: [1001] })],
  ["a numeric body", review(1, { body: 5 })],
  ["an object body", review(1, { body: { text: "x" } })],
  ["a boolean body", review(1, { body: false })],
])("refuses a review with %s", async (_, value) => {
  expect(await refusal(one(value))).toEqual({ kind: "evidence", reads: [1] });
});

test.each([
  ["no pull request URL", undefined],
  ["a number", 7],
  ["another pull request", `${API}/repos/acme/web/pulls/8`],
  ["a leading zero", `${API}/repos/acme/web/pulls/07`],
  ["another repository", `${API}/repos/acme/api/pulls/7`],
  ["an alias of the repository", `${API}/repos/acme/web-renamed/pulls/7`],
  ["another owner", `${API}/repos/beta/web/pulls/7`],
  ["a foreign host", "https://api.github.com.evil.test/repos/acme/web/pulls/7"],
  ["userinfo", "https://api.github.com@evil.test/repos/acme/web/pulls/7"],
  [
    "userinfo before the host",
    "https://x@api.github.com/repos/acme/web/pulls/7",
  ],
  ["a port", "https://api.github.com:443/repos/acme/web/pulls/7"],
  ["plain HTTP", "http://api.github.com/repos/acme/web/pulls/7"],
  ["the web origin", "https://github.com/repos/acme/web/pulls/7"],
  ["an uppercase host", "https://API.GITHUB.COM/repos/acme/web/pulls/7"],
  ["a query", `${PULL_URL}?x=1`],
  ["a fragment", `${PULL_URL}#x`],
  ["a trailing slash", `${PULL_URL}/`],
  ["a deeper path", `${PULL_URL}/reviews`],
  ["an encoded slash", `${API}/repos/acme%2Fweb/pulls/7`],
  ["an encoded name", `${API}/repos/acme/w%65b/pulls/7`],
  ["a dot segment", `${API}/repos/acme/x/../web/pulls/7`],
  ["a doubled slash", `${API}/repos//acme/web/pulls/7`],
  ["a path prefix", `${API}/api/v3/repos/acme/web/pulls/7`],
])("refuses a review whose pull request URL has %s", async (_, url) => {
  expect(await refusal(one(review(1, { pull_request_url: url })))).toEqual({
    kind: "evidence",
    reads: [1],
  });
});

test("the owner and repository of the pull request URL may differ in case only", async () => {
  const { reviews } = await list(
    one(review(1, { pull_request_url: `${API}/repos/ACME/Web/pulls/7` })),
  );
  expect(reviews.map((r) => r.id)).toEqual([1]);
});

/* ---------------------------------- pages --------------------------------- */

test("an empty first page is an empty list; a short page without a next page ends it", async () => {
  expect(await list({ 1: { data: [] } })).toEqual({ reviews: [], reads: [1] });
  const short = await list({ 1: { data: ids(1, 99) } });
  expect([short.reviews.length, short.reads]).toEqual([99, [1]]);
});

test.each<[string, Parameters<typeof pages>[0]]>([
  ["a 206 page", { 1: { status: 206, data: [review(1)] } }],
  ["a 203 page", { 1: { status: 203, data: [review(1)] } }],
  ["a body that is no list", { 1: { data: { reviews: [review(1)] } } }],
  ["a null body", { 1: { data: null } }],
  ["more than 100 reviews", { 1: { data: ids(1, 101) } }],
  ["an ID twice on a page", { 1: { data: [review(1), review(1)] } }],
  [
    "a short page naming a next page",
    { 1: { data: ids(1, 3), advertisesNext: true } },
  ],
  [
    "an empty page naming a next page",
    { 1: { data: [], advertisesNext: true } },
  ],
])("refuses %s", async (_, answers) => {
  expect(await refusal(answers)).toEqual({ kind: "evidence", reads: [1] });
});

test("a full page always reads the next page, Link or not; exactly 100 then an empty page is 100", async () => {
  const { reviews, reads } = await list({
    1: { data: ids(1, 100) },
    2: { data: [] },
  });
  expect([reviews.length, reads]).toEqual([100, [1, 2]]);
  const linked = await list({
    1: { data: ids(1, 100), advertisesNext: true },
    2: { data: ids(101, 1) },
  });
  expect([linked.reviews.length, linked.reads]).toEqual([101, [1, 2]]);
});

test("an empty page a full page named, a later partial page and an ID repeated across pages are refused", async () => {
  expect(
    await refusal({
      1: { data: ids(1, 100), advertisesNext: true },
      2: { data: [] },
    }),
  ).toEqual({ kind: "evidence", reads: [1, 2] });
  expect(
    await refusal({
      1: { data: ids(1, 100) },
      2: { status: 206, data: ids(101, 1) },
    }),
  ).toEqual({ kind: "evidence", reads: [1, 2] });
  expect(
    await refusal({
      1: { data: ids(1, 100) },
      2: { data: [review(100), review(101)] },
    }),
  ).toEqual({ kind: "evidence", reads: [1, 2] });
});

test("999 reviews over ten pages are read; a full tenth page refuses the list without asking for an eleventh", async () => {
  const answers: Parameters<typeof pages>[0] = {};
  for (let page = 1; page <= 9; page += 1)
    answers[page] = {
      data: ids((page - 1) * 100 + 1, 100),
      advertisesNext: true,
    };
  answers[10] = { data: ids(901, 99) };
  const full = await list(answers);
  expect(full.reviews.length).toBe(999);
  expect(new Set(full.reviews.map((r) => r.id)).size).toBe(999);
  expect(full.reads).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  answers[10] = { data: ids(901, 100) };
  answers[11] = { data: [] };
  expect(await refusal(answers)).toEqual({
    kind: "size",
    reads: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  });
});

/* ------------------------------ confirmation ------------------------------ */

test("confirm reads each full page once more after the last: 2p - 1 reads; a one-page list and an unconfirmed list read each page once", async () => {
  const three = {
    1: { data: ids(1, 100) },
    2: { data: ids(101, 100) },
    3: { data: ids(201, 5) },
  };
  expect((await list(three, true)).reads).toEqual([1, 2, 3, 1, 2]);
  expect((await list(three, false)).reads).toEqual([1, 2, 3]);
  expect((await list({ 1: { data: ids(1, 7) } }, true)).reads).toEqual([1]);
  expect(
    (await list({ 1: { data: ids(1, 100) }, 2: { data: [] } }, true)).reads,
  ).toEqual([1, 2, 1]);
});

test("confirm refuses a list whose earlier pages moved or changed while it was read", async () => {
  const shifted = (second: unknown[]) => {
    let reads = 0;
    const answers: Parameters<typeof pages>[0] = {
      2: { data: ids(101, 3) },
    };
    Object.defineProperty(answers, 1, {
      enumerable: true,
      get: () => ({ data: (reads += 1) === 1 ? ids(1, 100) : second }),
    });
    return answers;
  };
  // A review removed before page 1: everything moved up by one.
  expect(await refusal(shifted([...ids(2, 99), review(101)]), true)).toEqual({
    kind: "evidence",
    reads: [1, 2, 1],
  });
  // The same IDs in another order.
  expect(await refusal(shifted([...ids(2, 99), review(1)]), true)).toEqual({
    kind: "evidence",
    reads: [1, 2, 1],
  });
  // A draft submitted meanwhile: same ID, another state.
  expect(
    await refusal(
      shifted([review(1, { state: "APPROVED" }), ...ids(2, 99)]),
      true,
    ),
  ).toEqual({ kind: "evidence", reads: [1, 2, 1] });
  // A summary added meanwhile.
  expect(
    await refusal(shifted([review(1, { body: "now" }), ...ids(2, 99)]), true),
  ).toEqual({ kind: "evidence", reads: [1, 2, 1] });
  // A partial answer to the second read.
  const partial: Parameters<typeof pages>[0] = { 2: { data: [] } };
  let reads = 0;
  Object.defineProperty(partial, 1, {
    enumerable: true,
    get: () =>
      (reads += 1) === 1
        ? { data: ids(1, 100) }
        : { status: 206, data: ids(1, 100) },
  });
  expect(await refusal(partial, true)).toEqual({
    kind: "evidence",
    reads: [1, 2, 1],
  });
  // Unchanged pages pass; the earlier pages' Links play no part.
  const same: Parameters<typeof pages>[0] = { 2: { data: ids(101, 3) } };
  let sameReads = 0;
  Object.defineProperty(same, 1, {
    enumerable: true,
    get: () => ({
      data: ids(1, 100),
      advertisesNext: (sameReads += 1) === 1,
    }),
  });
  expect((await list(same, true)).reviews.length).toBe(103);
});

/**
 * Pages 1..`full` full, then page `full + 1` holding `tail` reviews; each
 * full page's second read names a next page when `named` says so.
 */
function renamed(
  full: number,
  tail: number,
  named: (page: number) => boolean,
): Parameters<typeof pages>[0] {
  const answers: Parameters<typeof pages>[0] = {
    [full + 1]: { data: ids(full * 100 + 1, tail) },
  };
  for (let page = 1; page <= full; page += 1) {
    let reads = 0;
    Object.defineProperty(answers, page, {
      enumerable: true,
      get: () => ({
        data: ids((page - 1) * 100 + 1, 100),
        advertisesNext: (reads += 1) > 1 && named(page),
      }),
    });
  }
  return answers;
}

test("confirm refuses a full page that now names a next page its observed successor showed empty, with no further read", async () => {
  expect(
    await refusal(
      renamed(1, 0, () => true),
      true,
    ),
  ).toEqual({
    kind: "evidence",
    reads: [1, 2, 1],
  });
  // A later full page: page 1 rightly names page 2, page 2 now names an
  // empty page 3.
  expect(
    await refusal(
      renamed(2, 0, (page) => page === 2),
      true,
    ),
  ).toEqual({
    kind: "evidence",
    reads: [1, 2, 3, 1, 2],
  });
  expect(
    await refusal(
      renamed(9, 0, () => true),
      true,
    ),
  ).toEqual({
    kind: "evidence",
    reads: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  });
});

test("confirm keeps an exact multiple whose full pages name no empty successor, and a nonempty successor whatever its predecessor's Link", async () => {
  const exact = await list(
    renamed(2, 0, (page) => page === 1),
    true,
  );
  expect([exact.reviews.length, exact.reads]).toEqual([200, [1, 2, 3, 1, 2]]);
  const unnamed = await list(
    renamed(1, 0, () => false),
    true,
  );
  expect([unnamed.reviews.length, unnamed.reads]).toEqual([100, [1, 2, 1]]);
  const tail = await list(
    renamed(2, 1, () => true),
    true,
  );
  expect([tail.reviews.length, tail.reads]).toEqual([201, [1, 2, 3, 1, 2]]);
});

test("a read that fails stops the list: no later page is asked for", async () => {
  const failing = {
    reads: [] as number[],
    read: async (page: number): Promise<GithubReviewPage> => {
      failing.reads.push(page);
      if (page === 2) throw new Error("network");
      return { status: 200, data: ids(1, 100), advertisesNext: true };
    },
  };
  await expect(
    collectGithubReviews(failing.read, target, { confirm: true }),
  ).rejects.toThrow("network");
  expect(failing.reads).toEqual([1, 2]);
});

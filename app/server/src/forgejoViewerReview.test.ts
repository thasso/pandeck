import { strict as assert } from "node:assert";
import { afterEach, test } from "vitest";
import type { PullRequestInventoryItem } from "@assistant/shared";
import {
  bindForgejoViewerReviews,
  forgejoViewerReview,
  forgejoViewerReviews,
  forgetForgejoViewerReviews,
  readForgejoReviews,
  type ForgejoReviewPage,
  type ForgejoReviewRecord,
} from "./forgejoViewerReview.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const PRINCIPAL = "https://git.example#token";

afterEach(() => forgetForgejoViewerReviews());

let nextId = 1;
function review(
  state: string,
  at: number,
  patch: Partial<ForgejoReviewRecord> = {},
): ForgejoReviewRecord {
  return {
    id: nextId++,
    user: { login: "me" },
    state,
    submitted_at: new Date(at).toISOString(),
    commit_id: SHA_A,
    ...patch,
  };
}

const complete = (...reviews: ForgejoReviewRecord[]) =>
  forgejoViewerReview({ kind: "complete", reviews }, "me");

/* --------------------------------- parser ---------------------------------- */

test("each Forgejo state maps onto the shared verdicts", () => {
  const approved = complete(review("APPROVED", 1_000));
  assert.equal(approved.latest?.verdict, "approved");
  assert.equal(approved.standing?.verdict, "approved");

  const changes = complete(review("REQUEST_CHANGES", 1_000));
  assert.equal(changes.latest?.verdict, "changes-requested");
  assert.equal(changes.standing?.verdict, "changes-requested");

  const comment = complete(review("COMMENT", 1_000));
  assert.equal(comment.latest?.verdict, "commented");
  assert.equal(comment.standing, null);
  assert.equal(comment.incomplete, undefined);
});

test("a pending draft and a review request are never a review", () => {
  const evidence = complete(
    review("APPROVED", 1_000),
    review("PENDING", 5_000, { submitted_at: null }),
    review("REQUEST_REVIEW", 6_000),
  );
  assert.equal(evidence.latest?.verdict, "approved");
  assert.equal(evidence.latest?.submittedAt, 1_000);

  // Only a draft: proven no SUBMITTED review.
  const onlyDraft = complete(review("PENDING", 5_000));
  assert.equal(onlyDraft.latest, null);
  assert.equal(onlyDraft.standing, null);
});

test("a dismissed approval or change request stands as dismissed", () => {
  const evidence = complete(
    review("REQUEST_CHANGES", 1_000, { dismissed: true }),
  );
  assert.equal(evidence.latest?.verdict, "dismissed");
  assert.equal(evidence.standing?.verdict, "dismissed");
  // A stale flag (new commits since) changes no verdict.
  assert.equal(
    complete(review("APPROVED", 1_000, { stale: true })).standing?.verdict,
    "approved",
  );
});

test("a later comment keeps the standing objection", () => {
  const evidence = complete(
    review("REQUEST_CHANGES", 1_000, { commit_id: SHA_A }),
    review("COMMENT", 2_000, { commit_id: SHA_B }),
  );
  assert.equal(evidence.latest?.verdict, "commented");
  assert.equal(evidence.latest?.commitSha, SHA_B);
  assert.equal(evidence.standing?.verdict, "changes-requested");
  assert.equal(evidence.standing?.commitSha, SHA_A);
  // A later approval replaces it.
  assert.equal(
    complete(review("REQUEST_CHANGES", 1_000), review("APPROVED", 3_000))
      .standing?.verdict,
    "approved",
  );
});

test("the login matches case-insensitively and others' reviews never count", () => {
  const evidence = complete(
    review("APPROVED", 1_000, { user: { login: "Me" } }),
    review("REQUEST_CHANGES", 2_000, { user: { login: "alex" } }),
  );
  assert.equal(evidence.latest?.verdict, "approved");
  assert.equal(evidence.login, "me");
  assert.equal(complete(review("APPROVED", 1, { user: null })).latest, null);
});

test("the reviewed commit comes only from Forgejo's commit_id, lowercased", () => {
  const upper = complete(review("APPROVED", 1, { commit_id: "A".repeat(40) }));
  assert.equal(upper.latest?.commitSha, SHA_A);
  const sha256 = "C".repeat(64);
  assert.equal(
    complete(review("APPROVED", 1, { commit_id: sha256 })).latest?.commitSha,
    sha256.toLowerCase(),
  );
  for (const commit_id of [null, "", "abc", "z".repeat(40)]) {
    const evidence = complete(review("APPROVED", 1, { commit_id }));
    assert.equal(evidence.latest?.verdict, "approved");
    assert.equal("commitSha" in evidence.latest!, false);
  }
});

test("a review of yours in a state not known here leaves newer parts unknown", () => {
  const newest = complete(review("APPROVED", 1_000), review("WHATEVER", 2_000));
  assert.equal(newest.latest, undefined);
  assert.equal(newest.standing, undefined);
  assert.equal(newest.incomplete, "unreadable");

  // Older than both known parts: it cannot be either.
  const older = complete(review("WHATEVER", 500), review("APPROVED", 1_000));
  assert.equal(older.latest?.verdict, "approved");
  assert.equal(older.standing?.verdict, "approved");
  assert.equal(older.incomplete, undefined);

  // Between an objection and a later comment: the comment is still latest,
  // the standing decision is not known.
  const between = complete(
    review("REQUEST_CHANGES", 1_000),
    review("", 1_500),
    review("COMMENT", 2_000),
  );
  assert.equal(between.latest?.verdict, "commented");
  assert.equal(between.standing, undefined);
  assert.equal(between.incomplete, "unreadable");

  // No time at all: it may be the newest of everything.
  const timeless = complete(review("COMMENT", 1_000), {
    ...review("APPROVED", 1),
    submitted_at: null,
  });
  assert.equal(timeless.latest, undefined);
  assert.equal(timeless.standing, undefined);
});

test("a cut or failed read proves nothing, not even none", () => {
  assert.deepEqual(forgejoViewerReview({ kind: "truncated" }, "me"), {
    login: "me",
    incomplete: "truncated",
  });
  assert.deepEqual(forgejoViewerReview({ kind: "unreadable" }, "me"), {
    login: "me",
    incomplete: "unreadable",
  });
});

/* --------------------------------- paging ---------------------------------- */

/** Pages of `size` over `rows`, with `X-Total-Count` = `total`. */
function pages(
  rows: ForgejoReviewRecord[],
  size: number,
  options: { total?: number | null; principal?: string } = {},
) {
  const asked: number[] = [];
  const readPage = async (page: number): Promise<ForgejoReviewPage> => {
    asked.push(page);
    return {
      data: rows.slice((page - 1) * size, page * size),
      totalCount:
        options.total === undefined ? rows.length : (options.total ?? null),
      principal: options.principal ?? PRINCIPAL,
    };
  };
  return { asked, readPage };
}

const others = (count: number) =>
  Array.from({ length: count }, (_, at) =>
    review("APPROVED", at, { user: { login: `user${at}` } }),
  );

const anyPage = () => true;

test("paging to the end of the list proves you never reviewed", async () => {
  const { asked, readPage } = pages(others(60), 50);
  const read = await readForgejoReviews(readPage, {
    principal: PRINCIPAL,
    takePage: anyPage,
  });
  assert.equal(read.kind, "complete");
  assert.deepEqual(asked, [1, 2]);
  const evidence = forgejoViewerReview(read, "me");
  assert.equal(evidence.latest, null);
  assert.equal(evidence.standing, null);
  assert.equal(evidence.incomplete, undefined);
});

test("an instance capping the page size is still paged to its end", async () => {
  // Asked for 50, served 30: two pages of 30 hold the 60.
  const rows = [...others(59), review("APPROVED", 9_999)];
  const { asked, readPage } = pages(rows, 30);
  const read = await readForgejoReviews(readPage, {
    principal: PRINCIPAL,
    takePage: anyPage,
  });
  assert.deepEqual(asked, [1, 2]);
  assert.equal(forgejoViewerReview(read, "me").latest?.verdict, "approved");
});

test("a page short of rows the count includes reads one page more", async () => {
  // An older Forgejo counts other users' drafts, then leaves them out.
  const { asked, readPage } = pages(others(3), 50, { total: 4 });
  const read = await readForgejoReviews(readPage, {
    principal: PRINCIPAL,
    takePage: anyPage,
  });
  assert.deepEqual(asked, [1, 2]);
  assert.equal(read.kind, "complete");
});

test("a read cut by the page cap is unknown and truncated, even with your review on it", async () => {
  const { asked, readPage } = pages(
    [review("APPROVED", 1), ...others(299)],
    50,
  );
  const read = await readForgejoReviews(readPage, {
    principal: PRINCIPAL,
    takePage: (page) => page <= 4,
  });
  assert.deepEqual(asked, [1, 2, 3, 4]);
  assert.deepEqual(forgejoViewerReview(read, "me"), {
    login: "me",
    incomplete: "truncated",
  });
});

test("a list without X-Total-Count proves no end", async () => {
  const { readPage } = pages([], 50, { total: null });
  const read = await readForgejoReviews(readPage, {
    principal: PRINCIPAL,
    takePage: anyPage,
  });
  assert.deepEqual(read, { kind: "unreadable" });
});

test("a page answered as another account is a failure", async () => {
  const { readPage } = pages([], 50, { principal: "someone-else" });
  await assert.rejects(
    readForgejoReviews(readPage, { principal: PRINCIPAL, takePage: anyPage }),
  );
});

/* ---------------------------------- sweep ---------------------------------- */

function sweep(
  answer: (number: number, page: number) => ForgejoReviewPage | Error,
) {
  const asked: Array<[number, number]> = [];
  return {
    asked,
    options: {
      repository: "acme/app",
      login: "me",
      principal: PRINCIPAL,
      readPage: async (number: number, page: number) => {
        asked.push([number, page]);
        const result = answer(number, page);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

const onePage = (reviews: ForgejoReviewRecord[]): ForgejoReviewPage => ({
  data: reviews,
  totalCount: reviews.length,
  principal: PRINCIPAL,
});

test("a failed read is unknown and unreadable, never none", async () => {
  const { options } = sweep(() => new Error("HTTP 500"));
  const out = await forgejoViewerReviews([{ number: 7 }], options);
  assert.deepEqual(out.get(7), { login: "me", incomplete: "unreadable" });
});

test("an unchanged pull request is answered from memory; a change reads again", async () => {
  const { asked, options } = sweep(() => onePage([review("APPROVED", 1_000)]));
  const target = { number: 7, headSha: SHA_A, updatedAt: "t1" };
  await forgejoViewerReviews([target], options);
  const again = await forgejoViewerReviews([target], options);
  assert.equal(again.get(7)?.latest?.verdict, "approved");
  assert.equal(asked.length, 1);

  await forgejoViewerReviews([{ ...target, updatedAt: "t2" }], options);
  await forgejoViewerReviews([{ ...target, headSha: SHA_B }], options);
  assert.equal(asked.length, 3);

  forgetForgejoViewerReviews("ACME", "App");
  await forgejoViewerReviews([{ ...target, headSha: SHA_B }], options);
  assert.equal(asked.length, 4);
});

test("a failed read is not remembered", async () => {
  let fail = true;
  const { asked, options } = sweep(() =>
    fail ? new Error("down") : onePage([]),
  );
  const target = { number: 7, headSha: SHA_A, updatedAt: "t1" };
  await forgejoViewerReviews([target], options);
  fail = false;
  const out = await forgejoViewerReviews([target], options);
  assert.equal(out.get(7)?.latest, null);
  assert.equal(asked.length, 2);
});

test("the sweep's page budget cuts the rest to truncated, unremembered", async () => {
  // 80 pull requests with one page each: the budget of 75 cuts five.
  const { asked, options } = sweep(() => onePage([]));
  const targets = Array.from({ length: 80 }, (_, at) => ({
    number: at + 1,
    headSha: SHA_A,
    updatedAt: "t1",
  }));
  const out = await forgejoViewerReviews(targets, options);
  assert.equal(asked.length, 75);
  const cut = [...out.values()].filter(
    (evidence) => evidence.incomplete === "truncated",
  );
  assert.equal(cut.length, 5);
  assert.equal(out.size, 80);
  // The next sweep reads only what was cut.
  asked.length = 0;
  await forgejoViewerReviews(targets, options);
  assert.equal(asked.length, 5);
});

test("a read a write overtook is neither remembered nor served as current", async () => {
  let release: (page: ForgejoReviewPage) => void = () => {};
  let fresh = false;
  const asked: number[] = [];
  const options = {
    repository: "acme/app",
    login: "me",
    principal: PRINCIPAL,
    readPage: (number: number) => {
      asked.push(number);
      if (fresh) return Promise.resolve(onePage([review("APPROVED", 1_000)]));
      return new Promise<ForgejoReviewPage>((resolve) => (release = resolve));
    },
  };
  const target = { number: 7, headSha: SHA_A, updatedAt: "t1" };
  const pending = forgejoViewerReviews([target], options);
  // The write lands while the old answer is on its way.
  forgetForgejoViewerReviews("acme", "APP");
  release(onePage([]));
  assert.deepEqual((await pending).get(7), {
    login: "me",
    incomplete: "truncated",
  });
  // Same head and updated_at: the next sweep still asks again.
  fresh = true;
  const after = await forgejoViewerReviews([target], options);
  assert.equal(after.get(7)?.latest?.verdict, "approved");
  assert.deepEqual(asked, [7, 7]);
});

test("a write to another repository leaves a read in flight current", async () => {
  let release: (page: ForgejoReviewPage) => void = () => {};
  const options = {
    repository: "acme/app",
    login: "me",
    principal: PRINCIPAL,
    readPage: () =>
      new Promise<ForgejoReviewPage>((resolve) => (release = resolve)),
  };
  const pending = forgejoViewerReviews([{ number: 7 }], options);
  forgetForgejoViewerReviews("acme", "other");
  release(onePage([]));
  assert.equal((await pending).get(7)?.latest, null);
});

test("a read cut by the per-pull page cap is not remembered", async () => {
  // 150 reviews: an instance serving 30 a page cannot finish in four pages;
  // once it serves 50, the same pull request finishes in three.
  const rows = others(150);
  let size = 30;
  const { asked, options } = sweep((_number, page) => ({
    data: rows.slice((page - 1) * size, page * size),
    totalCount: rows.length,
    principal: PRINCIPAL,
  }));
  const target = { number: 7, headSha: SHA_A, updatedAt: "t1" };
  const first = await forgejoViewerReviews([target], options);
  assert.equal(first.get(7)?.incomplete, "truncated");
  assert.equal(asked.length, 4);
  size = 50;
  const second = await forgejoViewerReviews([target], options);
  assert.equal(second.get(7)?.incomplete, undefined);
  assert.equal(second.get(7)?.latest, null);
  assert.equal(asked.length, 7);
});

test("a pull request the per-pull cap cut is read after the others next time", async () => {
  const long = others(300);
  const { asked, options } = sweep((number, page) =>
    number === 1
      ? {
          data: long.slice((page - 1) * 50, page * 50),
          totalCount: long.length,
          principal: PRINCIPAL,
        }
      : onePage([]),
  );
  const targets = [1, 2, 3, 4, 5].map((number) => ({ number }));
  await forgejoViewerReviews(targets, options);
  assert.deepEqual(asked[0], [1, 1]);
  asked.length = 0;
  await forgejoViewerReviews(targets, options);
  assert.deepEqual(
    asked.slice(0, 4).map(([number]) => number),
    [2, 3, 4, 5],
  );
  assert.equal(asked.filter(([number]) => number === 1).length, 4);
});

/* --------------------------------- binding --------------------------------- */

function item(
  patch: Partial<PullRequestInventoryItem>,
): PullRequestInventoryItem {
  return {
    projectId: "p",
    provider: "forgejo",
    repositoryKey: "acme/app",
    repoWebUrl: "https://git.example/acme/app",
    number: 7,
    url: "https://git.example/acme/app/pulls/7",
    title: "T",
    headBranch: "f",
    baseBranch: "main",
    mine: false,
    reviewRequested: false,
    state: "open",
    sessionIds: [],
    taskIds: [],
    ...patch,
  };
}

test("evidence is served only while its login is the one proven now", () => {
  const evidence = complete(review("APPROVED", 1));
  const items = [item({ viewerReview: evidence })];

  const same = bindForgejoViewerReviews(items, () => "ME");
  assert.equal(same, items);

  for (const current of ["alex", null]) {
    const [bound] = bindForgejoViewerReviews(items, () => current);
    assert.equal("viewerReview" in bound!, false);
  }
  // Evidence naming nobody holds for nobody.
  const { login: _login, ...anonymous } = evidence;
  const [nameless] = bindForgejoViewerReviews(
    [item({ viewerReview: anonymous })],
    () => "me",
  );
  assert.equal("viewerReview" in nameless!, false);
  // GitHub's evidence is not this binder's.
  const github = [item({ provider: "github", viewerReview: evidence })];
  assert.equal(
    bindForgejoViewerReviews(github, () => null),
    github,
  );
});

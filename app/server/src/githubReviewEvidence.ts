/**
 * The complete review list of one GitHub pull request, proven from GitHub's
 * `GET /repos/{owner}/{repo}/pulls/{number}/reviews` pages and nothing else:
 * the reads live in `gitHosting.ts` (`githubPullRequestReviews`). A list
 * counts only when every page is a whole `200` answer for exactly this pull
 * request and the pages together prove where the list ends; anything
 * partial, contradictory or over the bound is refused, never truncated.
 * Each review keeps only its ID, state, submission time, whether another
 * proven account made it and whether it has a written summary: no body,
 * reviewer identity or link.
 */
import { githubTimestampMs } from "./githubPullRequestLifecycle.ts";

/** Reviews asked for per page: GitHub's maximum. */
export const GITHUB_REVIEW_PAGE_SIZE = 100;
/**
 * The last page read. A full last page refuses the list (`size`), so a list
 * holds at most 999 reviews, drafts included.
 */
const MAX_PAGES = 10;

/** A review's state; `pending` is an unsubmitted draft. */
type GithubReviewState =
  "pending" | "approved" | "changesRequested" | "commented" | "dismissed";

const STATES: Readonly<Record<string, GithubReviewState>> = {
  PENDING: "pending",
  APPROVED: "approved",
  CHANGES_REQUESTED: "changesRequested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
};

/** One review's proven facts. */
export interface GithubReview {
  /** GitHub's numeric review ID, a positive safe integer. */
  id: number;
  state: GithubReviewState;
  /** When it was submitted (epoch ms); absent exactly for `pending`. */
  submittedAt?: number;
  /**
   * Made by an account with a numeric ID other than the checking account's.
   * False for the checking account and for an unknown (missing) author.
   */
  byOther: boolean;
  /** Its written summary is nonblank. Never the text itself. */
  summary: boolean;
}

/**
 * Why a list was refused: `evidence` when an answer does not prove the
 * complete list, `account` when it was not made as the account the caller
 * proved, `size` when the list is longer than a check reads. Fixed texts;
 * never GitHub's.
 */
export class GithubReviewRefusal extends Error {
  constructor(readonly kind: "evidence" | "account" | "size") {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent review list."
        : kind === "account"
          ? "GitHub answered as another account than the one this check proved."
          : "GitHub lists more reviews on this pull request than a check reads.",
    );
    this.name = "GithubReviewRefusal";
  }
}

/** One page as read: the effective status, body and whether a next is named. */
export interface GithubReviewPage {
  status: number;
  data: unknown;
  /** The answer's `Link` names a next page in any form. */
  advertisesNext: boolean;
}

/** The pull request a list must belong to, and who is checking. */
export interface GithubReviewTarget {
  /** The configured API root without a trailing slash. */
  apiBase: string;
  owner: string;
  repo: string;
  number: number;
  /** The proven numeric ID of the checking account. */
  accountId: number;
}

const PULL_PATH =
  /^\/repos\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/pulls\/([1-9][0-9]{0,15})$/;

/**
 * `url` names exactly the target pull request under the configured API root:
 * the owner and repository may differ in case only; no other host, port,
 * userinfo, alias, encoding, query, fragment or trailing slash.
 */
function namesTarget(url: unknown, target: GithubReviewTarget): boolean {
  if (typeof url !== "string" || !url.startsWith(`${target.apiBase}/`))
    return false;
  const parts = PULL_PATH.exec(url.slice(target.apiBase.length));
  return (
    parts !== null &&
    parts[1]!.toLowerCase() === target.owner.toLowerCase() &&
    parts[2]!.toLowerCase() === target.repo.toLowerCase() &&
    Number(parts[3]) === target.number
  );
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function reviewOf(value: unknown, target: GithubReviewTarget): GithubReview {
  const refuse = () => new GithubReviewRefusal("evidence");
  const review = record(value);
  if (!review) throw refuse();
  const { id, state, user, body } = review;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof state !== "string" ||
    !Object.hasOwn(STATES, state) ||
    !namesTarget(review.pull_request_url, target)
  )
    throw refuse();
  const kind = STATES[state]!;
  const submitted = review.submitted_at;
  let submittedAt: number | undefined;
  if (kind === "pending") {
    if (submitted !== undefined && submitted !== null) throw refuse();
  } else {
    submittedAt =
      typeof submitted === "string" ? githubTimestampMs(submitted) : NaN;
    if (!Number.isFinite(submittedAt)) throw refuse();
  }
  let byOther = false;
  if (user !== undefined && user !== null) {
    const authorId = record(user)?.id;
    if (
      typeof authorId !== "number" ||
      !Number.isSafeInteger(authorId) ||
      authorId <= 0
    )
      throw refuse();
    byOther = authorId !== target.accountId;
  }
  if (body !== undefined && body !== null && typeof body !== "string")
    throw refuse();
  return {
    id,
    state: kind,
    ...(submittedAt !== undefined ? { submittedAt } : {}),
    byOther,
    summary: typeof body === "string" && body.trim() !== "",
  };
}

/**
 * One page's reviews: a whole `200` answer holding an array of at most
 * {@link GITHUB_REVIEW_PAGE_SIZE} reviews of `target`, no ID twice. Throws
 * {@link GithubReviewRefusal} `evidence` otherwise.
 */
function parseGithubReviewPage(
  page: GithubReviewPage,
  target: GithubReviewTarget,
): GithubReview[] {
  const { status, data } = page;
  if (
    status !== 200 ||
    !Array.isArray(data) ||
    data.length > GITHUB_REVIEW_PAGE_SIZE
  )
    throw new GithubReviewRefusal("evidence");
  const reviews = data.map((value) => reviewOf(value, target));
  if (new Set(reviews.map((review) => review.id)).size !== reviews.length)
    throw new GithubReviewRefusal("evidence");
  return reviews;
}

function samePage(a: GithubReview[], b: GithubReview[]): boolean {
  return (
    a.length === b.length &&
    a.every((review, index) => {
      const other = b[index]!;
      return (
        review.id === other.id &&
        review.state === other.state &&
        review.submittedAt === other.submittedAt &&
        review.byOther === other.byOther &&
        review.summary === other.summary
      );
    })
  );
}

/**
 * The complete list, read with `readPage` one numbered page at a time from 1,
 * never two at once. A short page that names no next page ends it; one that
 * names more, or an empty page a full one named, is inconsistent. A full page
 * always needs the next page, Link or not: an unchanged first page can gain a
 * tail. A full page {@link MAX_PAGES} refuses the list (`size`) without
 * asking for another. No ID may repeat across pages.
 *
 * With `confirm`, a list of more than one page reads each full page again
 * once, in order, after the last, and refuses the list (`evidence`) unless
 * each still holds the same reviews in the same order with the same facts,
 * and none now names a next page where the page read after it was empty:
 * at most `2p - 1` reads for `p` pages. That shows the pages did not shift
 * while read; it is no atomic snapshot.
 */
export async function collectGithubReviews(
  readPage: (page: number) => Promise<GithubReviewPage>,
  target: GithubReviewTarget,
  options: { confirm: boolean },
): Promise<GithubReview[]> {
  const pages: GithubReview[][] = [];
  const seen = new Set<number>();
  let named = false;
  for (let number = 1; ; number += 1) {
    const page = await readPage(number);
    const reviews = parseGithubReviewPage(page, target);
    if (named && reviews.length === 0)
      throw new GithubReviewRefusal("evidence");
    for (const { id } of reviews) {
      if (seen.has(id)) throw new GithubReviewRefusal("evidence");
      seen.add(id);
    }
    pages.push(reviews);
    if (reviews.length < GITHUB_REVIEW_PAGE_SIZE) {
      if (page.advertisesNext) throw new GithubReviewRefusal("evidence");
      break;
    }
    if (number === MAX_PAGES) throw new GithubReviewRefusal("size");
    named = page.advertisesNext;
  }
  if (options.confirm)
    for (let number = 1; number < pages.length; number += 1) {
      const page = await readPage(number);
      const again = parseGithubReviewPage(page, target);
      if (
        !samePage(again, pages[number - 1]!) ||
        (page.advertisesNext && pages[number]!.length === 0)
      )
        throw new GithubReviewRefusal("evidence");
    }
  return pages.flat();
}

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
 *
 * The page rules themselves (`collectGithubPages`) also prove a pull
 * request's review comments (`githubReviewCommentEvidence.ts`).
 */
import { githubTimestampMs } from "./githubPullRequestLifecycle.ts";

/** Entries asked for per page: GitHub's maximum. */
export const GITHUB_REVIEW_PAGE_SIZE = 100;
/**
 * The last page read. A full last page refuses the list (`size`), so a list
 * holds at most 999 entries (reviews, drafts included, or review comments).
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

/**
 * One page as read: the effective status, body and whether a next is named.
 * The same shape for every list `collectGithubPages` proves.
 */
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
export function namesGithubPullRequest(
  url: unknown,
  target: GithubReviewTarget,
): boolean {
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

/** `value` as a plain JSON object, or null for anything else. */
export function githubRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Whether `user`, an entry's author, is an account with a positive safe
 * numeric ID other than `accountId`: false for that account and for a
 * missing or null (unknown) author, null for a malformed present one.
 * Never by login.
 */
export function githubByOther(
  user: unknown,
  accountId: number,
): boolean | null {
  if (user === undefined || user === null) return false;
  const authorId = githubRecord(user)?.id;
  if (
    typeof authorId !== "number" ||
    !Number.isSafeInteger(authorId) ||
    authorId <= 0
  )
    return null;
  return authorId !== accountId;
}

function reviewOf(value: unknown, target: GithubReviewTarget): GithubReview {
  const refuse = () => new GithubReviewRefusal("evidence");
  const review = githubRecord(value);
  if (!review) throw refuse();
  const { id, state, user, body } = review;
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof state !== "string" ||
    !Object.hasOwn(STATES, state) ||
    !namesGithubPullRequest(review.pull_request_url, target)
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
  const byOther = githubByOther(user, target.accountId);
  if (byOther === null) throw refuse();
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

/** How {@link collectGithubPages} reads and compares one kind of entry. */
interface GithubPageRules<T extends { id: number }> {
  /** One entry's proven facts; throws the list's refusal otherwise. */
  entry(value: unknown): T;
  /** The same facts, for a confirming read. */
  same(a: T, b: T): boolean;
  /** The list's refusal of this kind, with its own fixed text. */
  refuse(kind: "evidence" | "size"): Error;
}

/**
 * One page's entries: a whole `200` answer holding an array of at most
 * {@link GITHUB_REVIEW_PAGE_SIZE} entries, no ID twice. Refuses (`evidence`)
 * otherwise.
 */
function parsePage<T extends { id: number }>(
  page: GithubReviewPage,
  rules: GithubPageRules<T>,
): T[] {
  const { status, data } = page;
  if (
    status !== 200 ||
    !Array.isArray(data) ||
    data.length > GITHUB_REVIEW_PAGE_SIZE
  )
    throw rules.refuse("evidence");
  const entries = data.map((value) => rules.entry(value));
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length)
    throw rules.refuse("evidence");
  return entries;
}

function samePage<T extends { id: number }>(
  a: T[],
  b: T[],
  rules: GithubPageRules<T>,
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => rules.same(entry, b[index]!))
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
 * each still holds the same entries in the same order with the same facts,
 * and none now names a next page where the page read after it was empty:
 * at most `2p - 1` reads for `p` pages. That shows the pages did not shift
 * while read; it is no atomic snapshot.
 */
export async function collectGithubPages<T extends { id: number }>(
  readPage: (page: number) => Promise<GithubReviewPage>,
  rules: GithubPageRules<T>,
  options: { confirm: boolean },
): Promise<T[]> {
  const pages: T[][] = [];
  const seen = new Set<number>();
  let named = false;
  for (let number = 1; ; number += 1) {
    const page = await readPage(number);
    const entries = parsePage(page, rules);
    if (named && entries.length === 0) throw rules.refuse("evidence");
    for (const { id } of entries) {
      if (seen.has(id)) throw rules.refuse("evidence");
      seen.add(id);
    }
    pages.push(entries);
    if (entries.length < GITHUB_REVIEW_PAGE_SIZE) {
      if (page.advertisesNext) throw rules.refuse("evidence");
      break;
    }
    if (number === MAX_PAGES) throw rules.refuse("size");
    named = page.advertisesNext;
  }
  if (options.confirm)
    for (let number = 1; number < pages.length; number += 1) {
      const page = await readPage(number);
      const again = parsePage(page, rules);
      if (
        !samePage(again, pages[number - 1]!, rules) ||
        (page.advertisesNext && pages[number]!.length === 0)
      )
        throw rules.refuse("evidence");
    }
  return pages.flat();
}

/**
 * The complete review list of `target` ({@link collectGithubPages}), each
 * review well formed and of exactly that pull request.
 */
export async function collectGithubReviews(
  readPage: (page: number) => Promise<GithubReviewPage>,
  target: GithubReviewTarget,
  options: { confirm: boolean },
): Promise<GithubReview[]> {
  return collectGithubPages(
    readPage,
    {
      entry: (value) => reviewOf(value, target),
      same: (review, other) =>
        review.id === other.id &&
        review.state === other.state &&
        review.submittedAt === other.submittedAt &&
        review.byOther === other.byOther &&
        review.summary === other.summary,
      refuse: (kind) => new GithubReviewRefusal(kind),
    },
    options,
  );
}

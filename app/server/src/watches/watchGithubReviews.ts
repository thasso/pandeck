/**
 * The match rule of a GitHub review Watch (`docs/watches.md`). Pure: a step
 * compares one complete review list (`githubReviewEvidence.ts`) with the
 * Watch's own saved set of submitted review IDs and returns the next set, a
 * match, or the fixed error that fails only this Watch. The checks of saved
 * cursors and refs here are the only way a check, a delivery or a summary
 * reads them. The reads and commits live in `watchGithubPolling.ts`,
 * `watchCommands.ts` and `watchDelivery.ts`.
 */
import {
  GITHUB_REVIEW_WATCH_EVENTS,
  githubReviewEventHolds,
  githubWatchRepo,
  isGithubWatchNumber,
  type GithubReviewEventRef,
  type GithubReviewVerdict,
  type GithubReviewWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchMatchBatch,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubReviewWatchCursor,
  GithubReviewWatchDefinition,
} from "../db/watchStore.ts";
import { isGithubNodeId } from "../githubPullRequestLifecycle.ts";
import type { GithubReview } from "../githubReviewEvidence.ts";
import {
  isWatchGithubBinding,
  type WatchGithubErrorKind,
} from "./watchGithub.ts";

/** The most submitted review IDs a Watch keeps: never evicted to fit. */
const MAX_SUBMITTED = 999;
/** The refs a Continuous batch keeps: its newest three. */
const BATCH_REFERENCES = 3;

const VERDICTS: readonly GithubReviewVerdict[] = [
  "approved",
  "changesRequested",
  "commented",
];

/** The latest instant a `Date` can hold, in ms. */
const MAX_DATE_MS = 8.64e15;
/** A batch ID as `randomUUID` writes it: a lowercase version 4 UUID. */
export const BATCH_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DELIVERY_STATES: ReadonlyArray<WatchDelivery["state"]> = [
  "pending",
  "delivering",
  "delivered",
  "interrupted",
  "failed",
  "uncertain",
  "expired",
];

/** A whole epoch-ms time a `Date` can show, never before 1970. */
export function savedMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_DATE_MS
  );
}

function reviewId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `value` has exactly these keys, `optional` ones aside. */
export function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value);
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

/**
 * A restored definition carries exactly the source a create writes (its
 * locator, event and start), a proven account binding and the pull
 * request's node ID. Checked before a Watch is grouped, read, delivered or
 * resumed: without its pins a read would be unbound, so a damaged Watch
 * fails alone and never adopts the account or pull request of today.
 */
export function savedReviewDefinition(
  definition: GithubReviewWatchDefinition,
): boolean {
  const { source, authority, pullRequestNodeId } = definition as unknown as {
    [key: string]: unknown;
  };
  const saved = record(source);
  const start = record(saved?.start);
  return (
    !!saved &&
    exactKeys(saved, ["kind", "repo", "number", "event", "start"]) &&
    saved.kind === "githubPullRequestReview" &&
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubWatchNumber(saved.number) &&
    GITHUB_REVIEW_WATCH_EVENTS.some((event) => event === saved.event) &&
    !!start &&
    exactKeys(start, ["kind"]) &&
    start.kind === "now" &&
    isWatchGithubBinding(authority) &&
    isGithubNodeId(pullRequestNodeId)
  );
}

/**
 * The saved cursor in exactly the shape a check writes: ascending unique
 * review IDs, at most 999, and a closing state only with its owed match.
 * Anything else is corrupt and never read as empty.
 */
export function savedReviewCursor(
  cursor: unknown,
): GithubReviewWatchCursor | undefined {
  const saved = record(cursor);
  if (!saved) return;
  const { submitted, closing, ...rest } = saved;
  if (
    Object.keys(rest).length > 0 ||
    !Array.isArray(submitted) ||
    submitted.length > MAX_SUBMITTED ||
    (closing !== undefined && closing !== "merged" && closing !== "closed")
  )
    return;
  const ids: number[] = [];
  for (const id of submitted as unknown[]) {
    if (!reviewId(id) || (ids.length > 0 && id <= ids.at(-1)!)) return;
    ids.push(id);
  }
  return closing === undefined
    ? { submitted: ids }
    : { submitted: ids, closing };
}

/** The verdict a review counts with, or undefined when it never matches. */
function verdictOf(review: GithubReview): GithubReviewVerdict | undefined {
  // Unknown authors and the connected account itself never count.
  if (!review.byOther) return;
  if (review.state === "approved" || review.state === "changesRequested")
    return review.state;
  // An inline-only review has no summary: it is a thread reply, not one.
  return review.state === "commented" && review.summary
    ? "commented"
    : undefined;
}

/** One step: the next cursor with an optional match, or this Watch's error. */
type ReviewStep =
  | {
      cursor: GithubReviewWatchCursor;
      match?: { reviews: GithubReviewEventRef[]; count: number };
    }
  | { error: WatchGithubErrorKind };

/**
 * Compare one complete review list with the saved cursor. Only a submitted
 * review no check of this Watch saw before can match, judged as it is now;
 * every newly seen submitted ID joins the cursor, matching or not, and none
 * leaves it. Matches go oldest first by submission time, then ID: Once keeps
 * the earliest, Continuous all of them as its count with the newest three as
 * refs. `closing` is the final check's merged or closed state: kept only
 * with a match, whose delivery then ends the Watch.
 */
export function githubReviewStep(
  source: GithubReviewWatchSource,
  frequency: WatchSummary["frequency"],
  saved: unknown,
  reviews: readonly GithubReview[],
  closing?: "merged" | "closed",
): ReviewStep {
  const cursor = savedReviewCursor(saved);
  // A check never runs with a final match still owed.
  if (!cursor || cursor.closing !== undefined) return { error: "progress" };
  const seen = new Set(cursor.submitted);
  const matched: Array<GithubReview & { submittedAt: number }> = [];
  for (const review of reviews) {
    const { submittedAt } = review;
    if (submittedAt === undefined || seen.has(review.id)) continue;
    seen.add(review.id);
    const verdict = verdictOf(review);
    if (verdict !== undefined && githubReviewEventHolds(source.event, verdict))
      matched.push({ ...review, submittedAt });
  }
  if (seen.size > MAX_SUBMITTED) return { error: "reviewLimit" };
  const submitted = [...seen].sort((a, b) => a - b);
  if (!matched.length) return { cursor: { submitted } };
  matched.sort((a, b) => a.submittedAt - b.submittedAt || a.id - b.id);
  const kept =
    frequency === "once"
      ? matched.slice(0, 1)
      : matched.slice(-BATCH_REFERENCES);
  return {
    cursor: closing ? { submitted, closing } : { submitted },
    match: {
      count: frequency === "once" ? 1 : matched.length,
      reviews: kept.map((review) => ({
        kind: source.kind,
        repo: source.repo,
        number: source.number,
        reviewId: review.id,
        verdict: verdictOf(review)!,
        submittedAtMs: review.submittedAt,
      })),
    },
  };
}

/** The submitted review IDs an execution baseline starts from. */
export function githubReviewBaseline(
  reviews: readonly GithubReview[],
): GithubReviewWatchCursor {
  return {
    submitted: reviews
      .filter((review) => review.submittedAt !== undefined)
      .map((review) => review.id)
      .sort((a, b) => a - b),
  };
}

/** A saved ref exactly as a check of this source writes it, rebuilt. */
function savedReviewRef(
  source: GithubReviewWatchSource,
  value: unknown,
): GithubReviewEventRef | undefined {
  const ref = record(value);
  if (!ref) return;
  const {
    kind,
    repo,
    number,
    reviewId: id,
    verdict,
    submittedAtMs,
    ...rest
  } = ref;
  const known = VERDICTS.find((item) => item === verdict);
  if (
    Object.keys(rest).length > 0 ||
    kind !== source.kind ||
    repo !== source.repo ||
    number !== source.number ||
    !reviewId(id) ||
    !known ||
    !githubReviewEventHolds(source.event, known) ||
    !savedMs(submittedAtMs)
  )
    return;
  return {
    kind: source.kind,
    repo: source.repo,
    number: source.number,
    reviewId: id,
    verdict: known,
    submittedAtMs,
  };
}

/**
 * A saved batch's review refs, rebuilt from checked facts: only `reviews`
 * among the ref kinds, one to three refs for this source and event, unique
 * and in match order, and a count that covers them (the newest three of a
 * larger count). Undefined for anything else. Never compared with today's
 * cursor or frequency: history outlives both.
 */
function savedReviewRefs(
  source: GithubReviewWatchSource,
  batch: Pick<
    WatchMatchBatch,
    "comments" | "replies" | "pullRequest" | "ci" | "reviews" | "count"
  >,
): GithubReviewEventRef[] | undefined {
  const { comments, replies, pullRequest, ci, reviews, count } = batch as {
    [key: string]: unknown;
  };
  if (
    comments !== undefined ||
    replies !== undefined ||
    pullRequest !== undefined ||
    ci !== undefined ||
    !Array.isArray(reviews) ||
    reviews.length < 1 ||
    reviews.length > BATCH_REFERENCES ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count > MAX_SUBMITTED ||
    reviews.length !== Math.min(count, BATCH_REFERENCES)
  )
    return;
  const refs: GithubReviewEventRef[] = [];
  for (const value of reviews as unknown[]) {
    const ref = savedReviewRef(source, value);
    const before = refs.at(-1);
    if (
      !ref ||
      refs.some((kept) => kept.reviewId === ref.reviewId) ||
      (before &&
        (before.submittedAtMs > ref.submittedAtMs ||
          (before.submittedAtMs === ref.submittedAtMs &&
            before.reviewId >= ref.reviewId)))
    )
      return;
    refs.push(ref);
  }
  return refs;
}

/** A history entry's delivery outcome, rebuilt, or undefined. */
export function savedDelivery(value: unknown): WatchDelivery | undefined {
  const delivery = record(value);
  if (!delivery || !exactKeys(delivery, ["state", "atMs"], ["detail"])) return;
  const state = DELIVERY_STATES.find((item) => item === delivery.state);
  const { atMs, detail } = delivery;
  if (!state || !savedMs(atMs)) return;
  if (detail === undefined) return { state, atMs };
  return typeof detail === "string" ? { state, atMs, detail } : undefined;
}

/**
 * A saved review batch exactly as a check writes it, rebuilt from its
 * checked facts: the keys `id`, `count`, `matchedAtMs` and `reviews` and no
 * other, a generated batch ID, a time a `Date` can show and refs as
 * {@link savedReviewRefs} takes them. A `pending` batch is the raw saved
 * match, owed or not, which has nothing else; a `history` entry may also carry its
 * delivery outcome, rebuilt, or dropped alone when malformed. Never compared
 * with today's cursor or frequency: delivery adds those checks, and history
 * outlives both.
 */
export function savedReviewBatch(
  source: GithubReviewWatchSource,
  value: unknown,
  kind: "pending" | "history",
): (WatchHistoryEntry & { reviews: GithubReviewEventRef[] }) | undefined {
  const batch = record(value);
  if (
    !batch ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "reviews"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  const reviews = savedReviewRefs(
    source,
    batch as Pick<WatchMatchBatch, "reviews" | "count">,
  );
  if (
    typeof id !== "string" ||
    !BATCH_ID.test(id) ||
    typeof count !== "number" ||
    !savedMs(matchedAtMs) ||
    !reviews
  )
    return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return { id, count, matchedAtMs, reviews, ...(delivery ? { delivery } : {}) };
}

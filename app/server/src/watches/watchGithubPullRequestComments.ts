/**
 * The match rule of a GitHub pull request comment Watch (`docs/watches.md`).
 * Pure: a step compares one complete list of a pull request's general
 * comments (`githubPullRequestCommentEvidence.ts`) with the Watch's own saved
 * set of every comment ID it has seen and returns the next set, a match, or
 * the fixed error that fails only this Watch. The checks of saved
 * definitions, cursors and batches here are the only way a check, a
 * delivery, an approval or a summary reads them. The reads and commits live
 * in `watchGithubPolling.ts`, `watchCommands.ts` and `watchDelivery.ts`.
 *
 * The author filter is explicit and never broadened: `all` counts every new
 * comment, the checking account's own and unknown authors included; `bots`
 * only actors GitHub classifies as a Bot; `user` only the account ID the
 * named username had at creation, whatever its login is today. Which actor
 * wrote a comment is used for the step and never kept.
 */
import {
  githubWatchRepo,
  isGithubThreadResolutionPullNumber,
  isGithubWatchLogin,
  isGithubWatchNumber,
  type GithubPullRequestCommentEventRef,
  type GithubPullRequestCommentWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubPullRequestCommentWatchCursor,
  GithubPullRequestCommentWatchDefinition,
  GithubPullRequestCommentWatchRecord,
} from "../db/watchStore.ts";
import type { GithubPullRequestComment } from "../githubPullRequestCommentEvidence.ts";
import { isGithubNodeId } from "../githubPullRequestLifecycle.ts";
import { isWatchDeliveryReason } from "./watchDeliveryReasons.ts";
import {
  isWatchGithubBinding,
  isWatchGithubText,
  WatchGithubError,
  type WatchGithubErrorKind,
} from "./watchGithub.ts";
import {
  BATCH_ID,
  exactKeys,
  record,
  savedDelivery,
  savedMs,
} from "./watchGithubReviews.ts";
import { savedSettings } from "./watchGithubThreadReplies.ts";

/** The most comment IDs a Watch keeps: never evicted to fit. */
const MAX_COMMENTS = 1_000;
/** The refs a Continuous batch keeps: its newest three. */
const BATCH_REFERENCES = 3;

const commentId = isGithubWatchNumber;

/**
 * An author filter's own fields, each only as a create writes it: `all` or
 * `bots` without a username, `user` with a valid one. Shared with an issue
 * comment Watch (`watchGithubIssueComments.ts`).
 */
export function savedCommentFilter(saved: Record<string, unknown>): boolean {
  return saved.authors === "user"
    ? isGithubWatchLogin(saved.authorLogin)
    : (saved.authors === "all" || saved.authors === "bots") &&
        !("authorLogin" in saved);
}

/** Its own locator and filter fields, each only as a create writes it. */
function savedLocator(source: unknown): boolean {
  const saved = record(source);
  if (!saved) return false;
  return (
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubThreadResolutionPullNumber(saved.number) &&
    savedCommentFilter(saved)
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (its pull request, author filter and start), a proven account binding,
 * the pull request's node ID, for `user` alone the named account's ID (never
 * the checking account's), and the settings a create or edit writes.
 * Checked before a Watch is grouped, read, delivered, approved or resumed:
 * without its pins a read would be unbound, and without its filter pin a
 * match would count another account, so a damaged Watch fails alone and
 * never adopts the account, pull request or author of today.
 */
function savedPullRequestCommentDefinition(
  definition: GithubPullRequestCommentWatchDefinition,
): boolean {
  const saved = record(definition);
  if (
    !saved ||
    !exactKeys(
      saved,
      [
        "name",
        "source",
        "reaction",
        "frequency",
        "authority",
        "pullRequestNodeId",
      ],
      ["expiresAtMs", "authorAccountId"],
    )
  )
    return false;
  const { source, authority, pullRequestNodeId, authorAccountId } = saved;
  const locator = record(source);
  const start = record(locator?.start);
  const named = locator?.authors === "user";
  return (
    !!locator &&
    exactKeys(
      locator,
      ["kind", "repo", "number", "authors", "start"],
      named ? ["authorLogin"] : [],
    ) &&
    locator.kind === "githubPullRequestComment" &&
    savedLocator(locator) &&
    !!start &&
    exactKeys(start, ["kind"]) &&
    start.kind === "now" &&
    isWatchGithubBinding(authority) &&
    isGithubNodeId(pullRequestNodeId) &&
    (named
      ? isGithubWatchNumber(authorAccountId) &&
        authorAccountId !== authority.accountId
      : authorAccountId === undefined) &&
    savedSettings(saved)
  );
}

/**
 * A saved set of seen comment IDs exactly as a check or create writes it:
 * ascending, unique, positive safe integers, at most 1,000. Anything else is
 * corrupt and never read as empty. Shared with an issue comment Watch.
 */
export function savedCommentIds(value: unknown): number[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_COMMENTS) return;
  const ids: number[] = [];
  for (const id of value as unknown[]) {
    if (!commentId(id) || (ids.length > 0 && id <= ids.at(-1)!)) return;
    ids.push(id);
  }
  return ids;
}

/**
 * The saved cursor in exactly the shape a check or create writes:
 * ascending unique comment IDs, at most 1,000, and a closing state only with
 * its owed match. Anything else is corrupt and never read as empty.
 */
export function savedPullRequestCommentCursor(
  cursor: unknown,
): GithubPullRequestCommentWatchCursor | undefined {
  const saved = record(cursor);
  if (!saved || !exactKeys(saved, ["comments"], ["closing"])) return;
  const { closing } = saved;
  const ids = savedCommentIds(saved.comments);
  if (
    !ids ||
    (closing !== undefined && closing !== "merged" && closing !== "closed")
  )
    return;
  return closing === undefined ? { comments: ids } : { comments: ids, closing };
}

/** One match of this kind, rebuilt exactly as a check writes it. */
type PullRequestCommentBatch = WatchHistoryEntry & {
  prComments: GithubPullRequestCommentEventRef[];
};

/**
 * A comment Watch's whole saved progress, each field rebuilt only as a
 * check, a delivery, an expiry or a toggle of this kind writes it.
 */
type PullRequestCommentProgress = {
  cursor: GithubPullRequestCommentWatchCursor;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: PullRequestCommentBatch;
  delivery?: WatchDelivery;
  endedBy?: "pullRequestMerged" | "pullRequestClosed";
  failures?: number;
  deliveryRetryAtMs?: number;
};

/** Every progress field this kind writes besides its cursor. */
const PROGRESS_FIELDS = [
  "lastCheckedAtMs",
  "checkError",
  "lastMatch",
  "delivery",
  "endedBy",
  "failures",
  "deliveryRetryAtMs",
] as const;
const ENDED_BY: ReadonlyArray<PullRequestCommentProgress["endedBy"]> = [
  "pullRequestMerged",
  "pullRequestClosed",
];

/**
 * The Watch states an owed match is saved in, as for a discussion resolution
 * Watch: a check writes it pending on an active Watch, a pause keeps it, a
 * delivery starts on an active one, and expiry turns a pending match expired
 * in the same write but leaves one already delivering to finish or recover.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GithubPullRequestCommentWatchRecord["state"]>
  >
> = {
  pending: ["active", "paused"],
  delivering: ["active", "paused", "expired"],
};

/** A failure count as a failed check writes it: 1 to 7. */
function savedFailures(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= 7
  );
}

/** A restored row as read, its progress not even known to be an object. */
type SavedPullRequestCommentRow = Pick<
  GithubPullRequestCommentWatchRecord,
  "state" | "definition"
> & { progress: unknown };

/**
 * A comment Watch's saved state, the one check every consumer of it runs
 * first: a check, the scheduler's maintenance, a delivery and its recovery,
 * an update or resume approval, a retry hold and history. Its definition
 * ({@link savedPullRequestCommentDefinition}), its cursor, and every other
 * progress field with exactly the type, range and known value this kind
 * writes. A match and its delivery status are written together. A match,
 * owed or settled, names only comments its cursor holds and counts no more
 * than the cursor holds, since the cursor that saw them never drops one. An
 * owed match counts one on a Once Watch, lives only on a Watch in a state
 * {@link OWED_ON} names and never with a failed check's count or reason. A
 * closing cursor exists only with its match, still owed or settled on the
 * Watch's end; an expired status only on the expired Watch; a retry deadline
 * only with a match owed or expired; an end reason only on the Watch a final
 * check completed without a match. `progress` for anything else, `evidence`
 * for a damaged or contradictory match. A damaged Watch is never read,
 * delivered, settled, edited by an agent or rewritten by any automatic
 * write. `batch` is the match still owed.
 */
export function savedPullRequestCommentState(row: SavedPullRequestCommentRow):
  | {
      cursor: GithubPullRequestCommentWatchCursor;
      batch?: PullRequestCommentBatch;
      progress: PullRequestCommentProgress;
    }
  | { error: "progress" | "evidence" } {
  const { definition } = row;
  if (!savedPullRequestCommentDefinition(definition))
    return { error: "progress" };
  const saved = record(row.progress);
  if (!saved || !exactKeys(saved, ["cursor"], PROGRESS_FIELDS))
    return { error: "progress" };
  const cursor = savedPullRequestCommentCursor(saved.cursor);
  const { lastCheckedAtMs, checkError, endedBy, failures, deliveryRetryAtMs } =
    saved;
  const known = ENDED_BY.find((value) => value === endedBy);
  if (
    !cursor ||
    (lastCheckedAtMs !== undefined && !savedMs(lastCheckedAtMs)) ||
    (checkError !== undefined && typeof checkError !== "string") ||
    (endedBy !== undefined && !known) ||
    (failures !== undefined && !savedFailures(failures)) ||
    (deliveryRetryAtMs !== undefined && !savedMs(deliveryRetryAtMs)) ||
    (saved.lastMatch === undefined) !== (saved.delivery === undefined)
  )
    return { error: "progress" };
  const progress: PullRequestCommentProgress = {
    cursor,
    ...(lastCheckedAtMs === undefined ? {} : { lastCheckedAtMs }),
    ...(checkError === undefined ? {} : { checkError: checkError as string }),
    ...(known === undefined ? {} : { endedBy: known }),
    ...(savedFailures(failures) ? { failures } : {}),
    ...(deliveryRetryAtMs === undefined ? {} : { deliveryRetryAtMs }),
  };
  if (saved.lastMatch === undefined)
    return cursor.closing === undefined &&
      deliveryRetryAtMs === undefined &&
      (known === undefined || row.state === "completed")
      ? { cursor, progress }
      : { error: "progress" };
  const delivery = savedDelivery(saved.delivery);
  if (!delivery) return { error: "progress" };
  const batch = savedPullRequestCommentBatch(
    definition,
    saved.lastMatch,
    "pending",
  );
  if (!batch) return { error: "evidence" };
  const owedOn =
    delivery.state === "pending" || delivery.state === "delivering"
      ? OWED_ON[delivery.state]
      : undefined;
  const owed = owedOn !== undefined;
  // A match, owed or settled, was written with the cursor that saw its
  // comments, and that cursor never drops one: it holds every kept ref and
  // at least as many comments as the match counted. Otherwise the next check
  // would count the same comments again.
  if (
    batch.count > cursor.comments.length ||
    batch.prComments.some((ref) => !cursor.comments.includes(ref.commentId))
  )
    return { error: "evidence" };
  // An owed Once match is exactly one comment. A settled one may count more:
  // the Watch was Continuous when it matched, and an edit changes only what
  // is owed next.
  if (owed && definition.frequency === "once" && batch.count !== 1)
    return { error: "evidence" };
  if (
    owed &&
    (!owedOn.includes(row.state) ||
      failures !== undefined ||
      checkError !== undefined)
  )
    return { error: "progress" };
  // A final match's delivery ends the Watch when it settles.
  if (
    cursor.closing !== undefined &&
    !owed &&
    row.state !== "completed" &&
    row.state !== "expired"
  )
    return { error: "progress" };
  if (delivery.state === "expired" && row.state !== "expired")
    return { error: "progress" };
  if (
    deliveryRetryAtMs !== undefined &&
    delivery.state !== "pending" &&
    delivery.state !== "expired"
  )
    return { error: "progress" };
  if (
    known !== undefined &&
    (row.state !== "completed" || owed || cursor.closing !== undefined)
  )
    return { error: "progress" };
  progress.lastMatch = batch;
  progress.delivery = delivery;
  return owed ? { cursor, batch, progress } : { cursor, progress };
}

/**
 * Whether a comment Watch's raw progress claims a match is owed, read
 * without trusting any of it: an owed Watch is never polled, even when its
 * claim is too damaged to deliver ({@link savedPullRequestCommentState}).
 */
export function pullRequestCommentClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * A check error as a comment Watch shows it: exactly a fixed
 * {@link WatchGithubError} text, the only thing a check of this kind writes,
 * whatever the Watch's username, account or pull request. Any other saved
 * text, which no writer of this kind produces (a restore, or a wording from
 * an older version), shows as the generic read failure, so a failed check
 * never looks healthy and restored text is never shown.
 */
function checkErrorText(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  return isWatchGithubText(value)
    ? value
    : new WatchGithubError("failed").message;
}

/**
 * A delivery status of a comment Watch, its detail kept only when it is
 * exactly a fixed reason a delivery writes (`watchDeliveryReasons.ts`) or a
 * fixed {@link WatchGithubError} text, otherwise dropped with the status
 * itself kept: the one boundary for the status a summary shows, an outcome
 * history records and a stored history entry projects.
 */
export function pullRequestCommentStatus(
  delivery: WatchDelivery,
): WatchDelivery {
  const { detail, ...status } = delivery;
  return isWatchGithubText(detail) || isWatchDeliveryReason(detail)
    ? { ...status, detail }
    : status;
}

/**
 * The progress a summary, list or `watch_read` shows for a comment Watch,
 * damaged or not: each field rebuilt from its own checked scalar or left
 * out, never a stored object. A damaged Watch shows the fixed reason its
 * checks and delivery refuse it with as its check error, and as the reason a
 * still owed match waits when that status is whole enough to show.
 */
export function publicPullRequestCommentProgress(
  row: SavedPullRequestCommentRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery" | "endedBy"
> {
  const state = savedPullRequestCommentState(row);
  const saved = record(row.progress);
  const damaged =
    "error" in state ? new WatchGithubError(state.error).message : undefined;
  const lastCheckedAtMs = saved?.lastCheckedAtMs;
  const checkError = damaged ?? checkErrorText(saved?.checkError);
  const lastMatch = savedPullRequestCommentBatch(
    row.definition,
    saved?.lastMatch,
    "pending",
  );
  const stored = savedDelivery(saved?.delivery);
  const owed = stored?.state === "pending" || stored?.state === "delivering";
  const detail =
    damaged && owed
      ? damaged
      : stored && pullRequestCommentStatus(stored).detail;
  const endedBy = ENDED_BY.find((value) => value === saved?.endedBy);
  return {
    ...(savedMs(lastCheckedAtMs) ? { lastCheckedAtMs } : {}),
    ...(checkError ? { checkError } : {}),
    ...(lastMatch ? { lastMatch } : {}),
    ...(stored
      ? {
          delivery: {
            state: stored.state,
            atMs: stored.atMs,
            ...(detail ? { detail } : {}),
          },
        }
      : {}),
    ...(endedBy ? { endedBy } : {}),
  };
}

/**
 * The source a detail, tool detail or approval card shows for a comment
 * Watch, rebuilt from scalars: each field only as a create writes it,
 * otherwise empty (`""` or `0`), which names and links nothing. A damaged
 * filter shows as a named user with no username, never as a broader one.
 * Never a stored object, a pin or a coerced value.
 */
export function publicPullRequestCommentSource(
  source: unknown,
): GithubPullRequestCommentWatchSource {
  const saved = record(source);
  const locator = {
    kind: "githubPullRequestComment" as const,
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    number: isGithubThreadResolutionPullNumber(saved?.number)
      ? saved.number
      : 0,
    start: { kind: "now" as const },
  };
  if (
    (saved?.authors === "all" || saved?.authors === "bots") &&
    !("authorLogin" in saved)
  )
    return { ...locator, authors: saved.authors };
  return {
    ...locator,
    authors: "user",
    authorLogin:
      saved?.authors === "user" && isGithubWatchLogin(saved.authorLogin)
        ? saved.authorLogin
        : "",
  };
}

/**
 * The locator summaries and lists show: the pull request alone, never the
 * filter or the username.
 */
export function publicPullRequestCommentLocator(source: unknown): {
  kind: "githubPullRequestComment";
  repo: string;
  number: number;
} {
  const { kind, repo, number } = publicPullRequestCommentSource(source);
  return { kind, repo, number };
}

/** One step: the next cursor with an optional match, or this Watch's error. */
type PullRequestCommentStep =
  | {
      cursor: GithubPullRequestCommentWatchCursor;
      match?: {
        prComments: GithubPullRequestCommentEventRef[];
        count: number;
      };
    }
  | { error: WatchGithubErrorKind };

/** A comment ref of either comment Watch kind, as a check writes it. */
type CommentRef<K extends string> = {
  kind: K;
  repo: string;
  number: number;
  commentId: number;
  createdAtMs: number;
};

/** What the shared comment rule reads of a comment Watch's definition. */
interface CommentRule<K extends string> {
  source: { kind: K; repo: string; number: number; authors: string };
  frequency: GithubPullRequestCommentWatchDefinition["frequency"];
  authorAccountId?: number;
}

/** Whether `comment` is one this Watch's filter counts. */
function counts(
  definition: Pick<CommentRule<string>, "source" | "authorAccountId">,
  comment: GithubPullRequestComment,
): boolean {
  const { authors } = definition.source;
  if (authors === "all") return true;
  if (authors === "bots") return comment.author.kind === "bot";
  return (
    comment.author.kind === "user" &&
    definition.authorAccountId !== undefined &&
    comment.author.accountId === definition.authorAccountId
  );
}

/**
 * Compare one complete comment list with the saved cursor. Only a comment
 * no creation or check of this Watch saw before can match, and only when its
 * filter counts it; every newly seen comment joins the cursor whoever wrote
 * it, and none leaves it, so an edit, a removal or a reappearance never
 * matches again. Matches go oldest first by creation time, then ID: Once
 * keeps the earliest, Continuous all of them as its count with the newest
 * three as refs. A set that would pass 1,000 fails this Watch with its
 * cursor kept, never evicted. `closing` is the final check's merged or
 * closed state: kept only with a match, whose delivery then ends the Watch.
 */
export function githubPullRequestCommentStep(
  definition: Pick<
    GithubPullRequestCommentWatchDefinition,
    "source" | "frequency" | "authorAccountId"
  >,
  saved: unknown,
  comments: readonly GithubPullRequestComment[],
  closing?: "merged" | "closed",
): PullRequestCommentStep {
  const cursor = savedPullRequestCommentCursor(saved);
  // A check never runs with a final match still owed.
  if (!cursor || cursor.closing !== undefined) return { error: "progress" };
  const step = githubCommentStep(definition, cursor.comments, comments);
  if (!step) return { error: "prCommentTracked" };
  if (!step.match) return { cursor: { comments: step.ids } };
  return {
    cursor: closing ? { comments: step.ids, closing } : { comments: step.ids },
    match: { count: step.match.count, prComments: step.match.refs },
  };
}

/**
 * The match rule both comment Watch kinds share (`docs/watches.md`): only a
 * comment no creation or check of this Watch saw before (`seen`) can match,
 * and only when its filter counts it; every newly seen comment joins the
 * set whoever wrote it, and none leaves it, so an edit, a removal or a
 * reappearance never matches again. Matches go oldest first by creation
 * time, then ID: Once keeps the earliest, Continuous all of them as its
 * count with the newest three as refs. The grown set, ascending, or
 * undefined when it would pass 1,000: never evicted to fit.
 */
export function githubCommentStep<K extends string>(
  definition: CommentRule<K>,
  seen: readonly number[],
  comments: readonly GithubPullRequestComment[],
):
  | { ids: number[]; match?: { count: number; refs: CommentRef<K>[] } }
  | undefined {
  const known = new Set(seen);
  const matched: GithubPullRequestComment[] = [];
  for (const comment of comments) {
    if (known.has(comment.id)) continue;
    known.add(comment.id);
    if (counts(definition, comment)) matched.push(comment);
  }
  if (known.size > MAX_COMMENTS) return undefined;
  const ids = [...known].sort((a, b) => a - b);
  if (!matched.length) return { ids };
  matched.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  const { frequency, source } = definition;
  const kept =
    frequency === "once"
      ? matched.slice(0, 1)
      : matched.slice(-BATCH_REFERENCES);
  return {
    ids,
    match: {
      count: frequency === "once" ? 1 : matched.length,
      refs: kept.map((comment) => ({
        kind: source.kind,
        repo: source.repo,
        number: source.number,
        commentId: comment.id,
        createdAtMs: comment.createdAt,
      })),
    },
  };
}

/**
 * Every comment ID a complete list shows, whoever wrote it, ascending: the
 * set an execution baseline starts from, so none of them ever matches.
 * Undefined above 1,000. Shared with an issue comment Watch.
 */
export function githubCommentBaselineIds(
  comments: readonly GithubPullRequestComment[],
): number[] | undefined {
  const ids = [...new Set(comments.map((comment) => comment.id))].sort(
    (a, b) => a - b,
  );
  return ids.length > MAX_COMMENTS ? undefined : ids;
}

/**
 * The cursor an execution baseline starts from: every comment the complete
 * list shows, whoever wrote it, so none of them ever matches.
 */
export function githubPullRequestCommentBaseline(
  comments: readonly GithubPullRequestComment[],
): GithubPullRequestCommentWatchCursor | undefined {
  const ids = githubCommentBaselineIds(comments);
  return ids && { comments: ids };
}

/** A saved ref exactly as a check of this source writes it, rebuilt. */
function savedCommentRef<K extends string>(
  source: { kind: K; repo: string; number: number },
  value: unknown,
): CommentRef<K> | undefined {
  const ref = record(value);
  if (
    !ref ||
    !exactKeys(ref, ["kind", "repo", "number", "commentId", "createdAtMs"]) ||
    ref.kind !== source.kind ||
    ref.repo !== source.repo ||
    ref.number !== source.number ||
    !commentId(ref.commentId) ||
    !savedMs(ref.createdAtMs)
  )
    return;
  return {
    kind: source.kind,
    repo: source.repo,
    number: source.number,
    commentId: ref.commentId,
    createdAtMs: ref.createdAtMs,
  };
}

/** A batch's count as a check writes it: 1 to 1,000. */
export function savedCommentCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_COMMENTS
  );
}

/**
 * A batch's refs exactly as a check of `source` writes them, rebuilt: as
 * many as the count's newest three, each of this locator with exactly its
 * own keys, unique and in match order (creation time, then ID). Shared with
 * an issue comment Watch.
 */
export function savedCommentRefs<K extends string>(
  source: { kind: K; repo: string; number: number },
  value: unknown,
  count: number,
): CommentRef<K>[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length !== Math.min(count, BATCH_REFERENCES)
  )
    return;
  const refs: CommentRef<K>[] = [];
  for (const item of value as unknown[]) {
    const ref = savedCommentRef(source, item);
    const before = refs.at(-1);
    if (
      !ref ||
      refs.some((kept) => kept.commentId === ref.commentId) ||
      (before &&
        (before.createdAtMs > ref.createdAtMs ||
          (before.createdAtMs === ref.createdAtMs &&
            before.commentId >= ref.commentId)))
    )
      return;
    refs.push(ref);
  }
  return refs;
}

/**
 * A saved comment batch exactly as a check writes it, rebuilt from its
 * checked facts: the keys `id`, `count`, `matchedAtMs` and `prComments` and
 * no other (so no other ref kind), a generated batch ID, a count of 1 to
 * 1,000, a time a `Date` can show, and one to three refs of this pull
 * request, unique and in match order, as many as the count's newest three.
 * A `pending` batch is the raw saved match, owed or not; a `history` entry
 * may also carry its delivery outcome, rebuilt with only a fixed detail
 * ({@link pullRequestCommentStatus}), or dropped alone when malformed.
 * Never compared with today's cursor or frequency: the saved state adds
 * those checks, and history outlives both.
 */
export function savedPullRequestCommentBatch(
  definition: Pick<
    GithubPullRequestCommentWatchDefinition,
    "source" | "pullRequestNodeId" | "authorAccountId"
  >,
  value: unknown,
  kind: "pending" | "history",
): PullRequestCommentBatch | undefined {
  const source = record(definition)?.source as
    GithubPullRequestCommentWatchSource | undefined;
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no comment: its refs would name nothing real.
    !savedLocator(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "prComments"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  if (
    typeof id !== "string" ||
    !BATCH_ID.test(id) ||
    !savedCommentCount(count) ||
    !savedMs(matchedAtMs)
  )
    return;
  const refs = savedCommentRefs(source!, batch.prComments, count);
  if (!refs) return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count,
    matchedAtMs,
    prComments: refs,
    ...(delivery ? { delivery: pullRequestCommentStatus(delivery) } : {}),
  };
}

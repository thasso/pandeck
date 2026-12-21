/**
 * The match rule of a GitHub issue comment Watch (`docs/watches.md`). Pure:
 * a step compares one complete list of an issue's comments
 * (`githubIssueCommentEvidence.ts`) with the Watch's own saved set of every
 * comment ID it has seen and returns the next set, a match, or the fixed
 * error that fails only this Watch. The checks of saved definitions,
 * cursors and batches here are the only way a check, a delivery, an
 * approval or a summary reads them. The reads and commits live in
 * `watchGithubPolling.ts`, `watchCommands.ts` and `watchDelivery.ts`.
 *
 * The author filter and the match rule are a pull request comment Watch's
 * (`watchGithubPullRequestComments.ts`), shared. Unlike it, an issue's
 * state never ends the Watch or makes a final check: a closed issue is
 * checked like an open one, and closing or reopening it never matches.
 */
import {
  githubWatchRepo,
  isGithubIssueWatchNumber,
  isGithubWatchLogin,
  isGithubWatchNumber,
  type GithubIssueCommentEventRef,
  type GithubIssueCommentWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubIssueCommentWatchCursor,
  GithubIssueCommentWatchDefinition,
  GithubIssueCommentWatchRecord,
} from "../db/watchStore.ts";
import type { GithubIssueComment } from "../githubIssueCommentEvidence.ts";
import { isGithubThreadId } from "../githubThreadResolutionEvidence.ts";
import {
  isWatchGithubBinding,
  isWatchGithubText,
  WatchGithubError,
} from "./watchGithub.ts";
import { issueStatus } from "./watchGithubIssueState.ts";
import {
  githubCommentBaselineIds,
  githubCommentStep,
  savedCommentCount,
  savedCommentFilter,
  savedCommentIds,
  savedCommentRefs,
} from "./watchGithubPullRequestComments.ts";
import {
  BATCH_ID,
  exactKeys,
  record,
  savedDelivery,
  savedMs,
} from "./watchGithubReviews.ts";
import { savedSettings } from "./watchGithubThreadReplies.ts";

/** Its own locator and filter fields, each only as a create writes it. */
function savedLocator(source: unknown): boolean {
  const saved = record(source);
  return (
    !!saved &&
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubIssueWatchNumber(saved.number) &&
    savedCommentFilter(saved)
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (its issue, author filter and start), a proven account binding, the
 * issue's node ID, for `user` alone the named account's ID (never the
 * checking account's), and the settings a create or edit writes. Checked
 * before a Watch is grouped, read, delivered, approved or resumed: without
 * its pins a read would be unbound, and without its filter pin a match
 * would count another account, so a damaged Watch fails alone and never
 * adopts the account, issue or author of today.
 */
function savedIssueCommentDefinition(definition: unknown): boolean {
  const saved = record(definition);
  if (
    !saved ||
    !exactKeys(
      saved,
      ["name", "source", "reaction", "frequency", "authority", "issueNodeId"],
      ["expiresAtMs", "authorAccountId"],
    )
  )
    return false;
  const { source, authority, issueNodeId, authorAccountId } = saved;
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
    locator.kind === "githubIssueComment" &&
    savedLocator(locator) &&
    !!start &&
    exactKeys(start, ["kind"]) &&
    start.kind === "now" &&
    isWatchGithubBinding(authority) &&
    isGithubThreadId(issueNodeId) &&
    (named
      ? isGithubWatchNumber(authorAccountId) &&
        authorAccountId !== authority.accountId
      : authorAccountId === undefined) &&
    savedSettings(saved)
  );
}

/**
 * The saved cursor in exactly the shape a check or create writes: its own
 * `issueCommentIds` marker with ascending unique comment IDs, at most 1,000.
 * Anything else, a pull request comment Watch's `comments` or an issue
 * Watch's `issueState` included, is corrupt and never read as empty.
 */
function savedIssueCommentCursor(
  cursor: unknown,
): GithubIssueCommentWatchCursor | undefined {
  const saved = record(cursor);
  if (!saved || !exactKeys(saved, ["issueCommentIds"])) return;
  const ids = savedCommentIds(saved.issueCommentIds);
  return ids && { issueCommentIds: ids };
}

/** One match of this kind, rebuilt exactly as a check writes it. */
type IssueCommentBatch = WatchHistoryEntry & {
  issueComments: GithubIssueCommentEventRef[];
};

/**
 * An issue comment Watch's whole saved progress, each field rebuilt only as
 * a create, a check, a delivery, an expiry or a toggle of this kind writes
 * it. It never ends by itself, so it has no end reason.
 */
type IssueCommentProgress = {
  cursor: GithubIssueCommentWatchCursor;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: IssueCommentBatch;
  delivery?: WatchDelivery;
  failures?: number;
  deliveryRetryAtMs?: number;
};

/** Every progress field this kind writes besides its cursor. */
const PROGRESS_FIELDS = [
  "lastCheckedAtMs",
  "checkError",
  "lastMatch",
  "delivery",
  "failures",
  "deliveryRetryAtMs",
] as const;

/**
 * The Watch states an owed match is saved in, as for an issue Watch: a
 * check writes it pending on an active Watch, a pause keeps it, a delivery
 * starts on an active one, and expiry turns a pending match expired in the
 * same write but leaves one already delivering to finish or recover.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GithubIssueCommentWatchRecord["state"]>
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
type SavedIssueCommentRow = Pick<
  GithubIssueCommentWatchRecord,
  "state" | "definition"
> & { progress: unknown };

/**
 * An issue comment Watch's saved state, the one check every consumer of it
 * runs first: a check, the scheduler's maintenance, a delivery and its
 * recovery, an update or resume approval, a retry hold and history. Its
 * definition ({@link savedIssueCommentDefinition}), its cursor, and every
 * other progress field with exactly the type, range and known value this
 * kind writes. A match and its delivery status are written together. A
 * match, owed or settled, names only comments its cursor holds and counts no
 * more than the cursor holds, since the cursor that saw them never drops
 * one. An owed match counts one on a Once Watch, lives only on a Watch in a
 * state {@link OWED_ON} names and never with a failed check's count or
 * reason; an expired status only on the expired Watch; a retry deadline only
 * with a match owed or expired. `progress` for anything else, `evidence` for
 * a damaged or contradictory match. A damaged Watch is never read,
 * delivered, settled, edited by an agent or rewritten by any automatic
 * write. `batch` is the match still owed.
 */
export function savedIssueCommentState(row: SavedIssueCommentRow):
  | {
      cursor: GithubIssueCommentWatchCursor;
      batch?: IssueCommentBatch;
      progress: IssueCommentProgress;
    }
  | { error: "progress" | "evidence" } {
  const { definition } = row;
  if (!savedIssueCommentDefinition(definition)) return { error: "progress" };
  const saved = record(row.progress);
  if (!saved || !exactKeys(saved, ["cursor"], PROGRESS_FIELDS))
    return { error: "progress" };
  const cursor = savedIssueCommentCursor(saved.cursor);
  const { lastCheckedAtMs, checkError, failures, deliveryRetryAtMs } = saved;
  if (
    !cursor ||
    (lastCheckedAtMs !== undefined && !savedMs(lastCheckedAtMs)) ||
    (checkError !== undefined && typeof checkError !== "string") ||
    (failures !== undefined && !savedFailures(failures)) ||
    (deliveryRetryAtMs !== undefined && !savedMs(deliveryRetryAtMs)) ||
    (saved.lastMatch === undefined) !== (saved.delivery === undefined)
  )
    return { error: "progress" };
  const progress: IssueCommentProgress = {
    cursor,
    ...(lastCheckedAtMs === undefined ? {} : { lastCheckedAtMs }),
    ...(checkError === undefined ? {} : { checkError: checkError as string }),
    ...(savedFailures(failures) ? { failures } : {}),
    ...(deliveryRetryAtMs === undefined ? {} : { deliveryRetryAtMs }),
  };
  if (saved.lastMatch === undefined)
    return deliveryRetryAtMs === undefined
      ? { cursor, progress }
      : { error: "progress" };
  const delivery = savedDelivery(saved.delivery);
  if (!delivery) return { error: "progress" };
  const batch = savedIssueCommentBatch(definition, saved.lastMatch, "pending");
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
    batch.count > cursor.issueCommentIds.length ||
    batch.issueComments.some(
      (ref) => !cursor.issueCommentIds.includes(ref.commentId),
    )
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
  if (delivery.state === "expired" && row.state !== "expired")
    return { error: "progress" };
  if (
    deliveryRetryAtMs !== undefined &&
    delivery.state !== "pending" &&
    delivery.state !== "expired"
  )
    return { error: "progress" };
  progress.lastMatch = batch;
  progress.delivery = delivery;
  return owed ? { cursor, batch, progress } : { cursor, progress };
}

/**
 * Whether an issue comment Watch's raw progress claims a match is owed, read
 * without trusting any of it: an owed Watch is never polled, even when its
 * claim is too damaged to deliver ({@link savedIssueCommentState}).
 */
export function issueCommentClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * A check error as an issue comment Watch shows it: exactly a fixed
 * {@link WatchGithubError} text, the only thing a check of this kind writes,
 * whatever the Watch's username, account or issue. Any other saved text
 * shows as the generic read failure, so a failed check never looks healthy
 * and restored text is never shown.
 */
function checkErrorText(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  return isWatchGithubText(value)
    ? value
    : new WatchGithubError("failed").message;
}

/**
 * The progress a summary, list or `watch_read` shows for an issue comment
 * Watch, damaged or not: each field rebuilt from its own checked scalar or
 * left out, never a stored object. A damaged Watch shows the fixed reason
 * its checks and delivery refuse it with as its check error, and as the
 * reason a still owed match waits when that status is whole enough to show.
 */
export function publicIssueCommentProgress(
  row: SavedIssueCommentRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery"
> {
  const state = savedIssueCommentState(row);
  const saved = record(row.progress);
  const damaged =
    "error" in state ? new WatchGithubError(state.error).message : undefined;
  const lastCheckedAtMs = saved?.lastCheckedAtMs;
  const checkError = damaged ?? checkErrorText(saved?.checkError);
  const lastMatch = savedIssueCommentBatch(
    row.definition,
    saved?.lastMatch,
    "pending",
  );
  const stored = savedDelivery(saved?.delivery);
  const owed = stored?.state === "pending" || stored?.state === "delivering";
  const detail =
    damaged && owed ? damaged : stored && issueStatus(stored).detail;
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
  };
}

/**
 * The source a detail, tool read or approval card shows for an issue comment
 * Watch, rebuilt from scalars: each field only as a create writes it,
 * otherwise empty (`""` or `0`), which names and links nothing. A damaged
 * filter shows as a named user with no username, never as a broader one.
 * Never a stored object, a pin or a coerced value.
 */
export function publicIssueCommentSource(
  source: unknown,
): GithubIssueCommentWatchSource {
  const saved = record(source);
  const locator = {
    kind: "githubIssueComment" as const,
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    number: isGithubIssueWatchNumber(saved?.number) ? saved.number : 0,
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
 * The locator summaries and lists show: the issue alone, never the filter
 * or the username.
 */
export function publicIssueCommentLocator(source: unknown): {
  kind: "githubIssueComment";
  repo: string;
  number: number;
} {
  const { kind, repo, number } = publicIssueCommentSource(source);
  return { kind, repo, number };
}

/** One step: the next cursor with an optional match, or this Watch's error. */
type IssueCommentStep =
  | {
      cursor: GithubIssueCommentWatchCursor;
      match?: { issueComments: GithubIssueCommentEventRef[]; count: number };
    }
  | { error: "progress" | "issueCommentTracked" };

/**
 * Compare one complete comment list with the saved cursor by the shared
 * comment rule (`githubCommentStep`): only a comment no creation or check of
 * this Watch saw before can match, and only when its filter counts it;
 * every newly seen comment joins the cursor and none leaves it. Whatever
 * state the issue is in. A set that would pass 1,000 fails this Watch with
 * its cursor kept, never evicted.
 */
export function githubIssueCommentStep(
  definition: Pick<
    GithubIssueCommentWatchDefinition,
    "source" | "frequency" | "authorAccountId"
  >,
  saved: unknown,
  comments: readonly GithubIssueComment[],
): IssueCommentStep {
  const cursor = savedIssueCommentCursor(saved);
  if (!cursor) return { error: "progress" };
  const step = githubCommentStep(definition, cursor.issueCommentIds, comments);
  if (!step) return { error: "issueCommentTracked" };
  return step.match
    ? {
        cursor: { issueCommentIds: step.ids },
        match: { count: step.match.count, issueComments: step.match.refs },
      }
    : { cursor: { issueCommentIds: step.ids } };
}

/**
 * The cursor an execution baseline starts from: every comment the complete
 * list shows, whoever wrote it, so none of them ever matches. Undefined
 * above 1,000.
 */
export function githubIssueCommentBaseline(
  comments: readonly GithubIssueComment[],
): GithubIssueCommentWatchCursor | undefined {
  const ids = githubCommentBaselineIds(comments);
  return ids && { issueCommentIds: ids };
}

/**
 * A saved issue comment batch exactly as a check writes it, rebuilt from its
 * checked facts: the keys `id`, `count`, `matchedAtMs` and `issueComments`
 * and no other (so no other ref kind), a generated batch ID, a count of 1
 * to 1,000, a time a `Date` can show, and one to three refs of this issue,
 * unique and in match order, as many as the count's newest three. A
 * `pending` batch is the raw saved match, owed or not; a `history` entry may
 * also carry its delivery outcome, rebuilt with only a fixed detail
 * ({@link issueStatus}), or dropped alone when malformed. Never compared
 * with today's cursor or frequency: the saved state adds those checks, and
 * history outlives both.
 */
export function savedIssueCommentBatch(
  definition: unknown,
  value: unknown,
  kind: "pending" | "history",
): IssueCommentBatch | undefined {
  const source = record(record(definition)?.source);
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no comment: its refs would name nothing real.
    !source ||
    source.kind !== "githubIssueComment" ||
    !savedLocator(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "issueComments"],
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
  const refs = savedCommentRefs(
    {
      kind: "githubIssueComment" as const,
      repo: source.repo as string,
      number: source.number as number,
    },
    batch.issueComments,
    count,
  );
  if (!refs) return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count,
    matchedAtMs,
    issueComments: refs,
    ...(delivery ? { delivery: issueStatus(delivery) } : {}),
  };
}

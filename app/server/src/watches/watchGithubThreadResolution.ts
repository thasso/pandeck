/**
 * The match rule of a GitHub review discussion resolution Watch
 * (`docs/watches.md`). Pure: a step compares one exact node read of the
 * Watch's pinned review thread (`githubThreadResolutionEvidence.ts`) with the
 * Watch's own saved observation and returns the next one, a match, or the
 * fixed error that fails only this Watch. Only an observed change from
 * unresolved to resolved matches; who resolved it, and when, is never known.
 * The checks of saved definitions, cursors and batches here are the only way
 * a check, a delivery, an approval or a summary reads them. The reads and
 * commits live in `watchGithubPolling.ts`, `watchCommands.ts` and
 * `watchDelivery.ts`.
 */
import {
  githubWatchRepo,
  isGithubThreadResolutionPullNumber,
  isGithubWatchNumber,
  type GithubReviewThreadResolutionEventRef,
  type GithubReviewThreadResolvedWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubThreadResolutionWatchCursor,
  GithubThreadResolutionWatchDefinition,
  GithubThreadResolutionWatchRecord,
} from "../db/watchStore.ts";
import { isGithubNodeId } from "../githubPullRequestLifecycle.ts";
import { isGithubThreadId } from "../githubThreadResolutionEvidence.ts";
import { isWatchGithubBinding, WatchGithubError } from "./watchGithub.ts";
import {
  BATCH_ID,
  exactKeys,
  record,
  savedDelivery,
  savedMs,
} from "./watchGithubReviews.ts";
import { savedSettings } from "./watchGithubThreadReplies.ts";

/** Its own locator fields, each only as a create writes it. */
function savedLocator(source: unknown): boolean {
  const saved = record(source);
  return (
    !!saved &&
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubThreadResolutionPullNumber(saved.number) &&
    isGithubWatchNumber(saved.rootCommentId)
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (its pull request, original comment and start), a proven account binding,
 * the pull request's node ID, the review thread's node ID and the settings a
 * create or edit writes. Checked before a Watch is grouped, read, delivered,
 * approved or resumed: without its pins a read would be unbound, and without
 * its settings a match has no prompt the user configured, so a damaged Watch
 * fails alone and never adopts the account, pull request or discussion of
 * today.
 */
function savedThreadResolutionDefinition(
  definition: GithubThreadResolutionWatchDefinition,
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
        "threadId",
      ],
      ["expiresAtMs"],
    )
  )
    return false;
  const { source, authority, pullRequestNodeId, threadId } = saved;
  const locator = record(source);
  const start = record(locator?.start);
  return (
    !!locator &&
    exactKeys(locator, ["kind", "repo", "number", "rootCommentId", "start"]) &&
    locator.kind === "githubReviewThreadResolved" &&
    savedLocator(locator) &&
    !!start &&
    exactKeys(start, ["kind"]) &&
    start.kind === "now" &&
    isWatchGithubBinding(authority) &&
    isGithubNodeId(pullRequestNodeId) &&
    isGithubThreadId(threadId) &&
    savedSettings(saved)
  );
}

/**
 * The saved cursor in exactly the shape a check or create writes: the
 * Watch's own original comment and thread pins, the last observed state as a
 * literal boolean, and a closing state only with its owed match. Anything
 * else is corrupt, never read as unresolved.
 */
export function savedThreadResolutionCursor(
  definition: Pick<
    GithubThreadResolutionWatchDefinition,
    "source" | "threadId"
  >,
  cursor: unknown,
): GithubThreadResolutionWatchCursor | undefined {
  const saved = record(cursor);
  if (
    !saved ||
    !exactKeys(saved, ["rootCommentId", "threadId", "resolved"], ["closing"])
  )
    return;
  const { rootCommentId, threadId, resolved, closing } = saved;
  if (
    !isGithubWatchNumber(rootCommentId) ||
    rootCommentId !== definition.source.rootCommentId ||
    !isGithubThreadId(threadId) ||
    threadId !== definition.threadId ||
    typeof resolved !== "boolean" ||
    (closing !== undefined && closing !== "merged" && closing !== "closed")
  )
    return;
  return {
    rootCommentId,
    threadId,
    resolved,
    ...(closing === undefined ? {} : { closing }),
  };
}

/** One match of this kind, rebuilt exactly as a check writes it. */
type ThreadResolutionBatch = WatchHistoryEntry & {
  threadResolution: GithubReviewThreadResolutionEventRef;
};

/**
 * A resolution Watch's whole saved progress, each field rebuilt only as a
 * check, a delivery, an expiry or a toggle of this kind writes it.
 */
type ThreadResolutionProgress = {
  cursor: GithubThreadResolutionWatchCursor;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: ThreadResolutionBatch;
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
const ENDED_BY: ReadonlyArray<ThreadResolutionProgress["endedBy"]> = [
  "pullRequestMerged",
  "pullRequestClosed",
];

/**
 * The Watch states an owed match is saved in. A check writes it pending on
 * an active Watch, a pause keeps it, and a delivery starts on an active one.
 * Expiry turns a pending match expired in the same write, but leaves an
 * attempt already delivering to finish or be recovered. A delivery
 * completes a Watch only when it settles, so nothing owed is ever completed.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GithubThreadResolutionWatchRecord["state"]>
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
type SavedThreadResolutionRow = Pick<
  GithubThreadResolutionWatchRecord,
  "state" | "definition"
> & { progress: unknown };

/**
 * A resolution Watch's saved state, the one check every consumer of it runs
 * first: a check, the scheduler's maintenance, a delivery and its recovery,
 * an update or resume approval, a retry hold and history. Its definition
 * ({@link savedThreadResolutionDefinition}), its cursor, and every other
 * progress field with exactly the type, range and known value this kind
 * writes (a whole time, a failure count 1–7, text, a known end), nothing
 * else. A match and its delivery status are written together: a status is
 * the full envelope a delivery writes, a match the batch a check writes,
 * owed only with the resolved observation it reports, and a closing cursor
 * only with its match, still owed or settled on the Watch's end. Fields
 * combine only as their writers combine them: an owed match only on a Watch
 * in a state {@link OWED_ON} names and never with a failed check's count or
 * reason, an expired status only on the expired Watch, a retry deadline
 * only with a match owed or expired, and an
 * end reason only on the Watch a final check completed without a match,
 * nothing owed or closing. Neither time nor frequency is inferred: a
 * settled match on a live Watch is normal. `progress`
 * for anything else, `evidence` for a damaged match or one owed without
 * that observation. A damaged Watch is never read, delivered, settled,
 * edited by an agent or rewritten by any automatic write (`docs/watches.md`).
 * `batch` is the match still owed.
 */
export function savedThreadResolutionState(row: SavedThreadResolutionRow):
  | {
      cursor: GithubThreadResolutionWatchCursor;
      batch?: ThreadResolutionBatch;
      progress: ThreadResolutionProgress;
    }
  | { error: "progress" | "evidence" } {
  const { definition } = row;
  if (!savedThreadResolutionDefinition(definition))
    return { error: "progress" };
  const saved = record(row.progress);
  if (!saved || !exactKeys(saved, ["cursor"], PROGRESS_FIELDS))
    return { error: "progress" };
  const cursor = savedThreadResolutionCursor(definition, saved.cursor);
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
  const progress: ThreadResolutionProgress = {
    cursor,
    ...(lastCheckedAtMs === undefined ? {} : { lastCheckedAtMs }),
    ...(checkError === undefined ? {} : { checkError: checkError as string }),
    ...(known === undefined ? {} : { endedBy: known }),
    ...(savedFailures(failures) ? { failures } : {}),
    ...(deliveryRetryAtMs === undefined ? {} : { deliveryRetryAtMs }),
  };
  // Without a match: no closing cursor, no retry deadline, and an end
  // reason only on the Watch that final check completed.
  if (saved.lastMatch === undefined)
    return cursor.closing === undefined &&
      deliveryRetryAtMs === undefined &&
      (known === undefined || row.state === "completed")
      ? { cursor, progress }
      : { error: "progress" };
  const delivery = savedDelivery(saved.delivery);
  if (!delivery) return { error: "progress" };
  const batch = savedThreadResolutionBatch(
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
  // An owed match was written with the resolved observation it reports.
  if (owed && !cursor.resolved) return { error: "evidence" };
  // Owed only on a Watch its writers leave owing it, never with a failed
  // check's count or reason: the check that matched cleared both, and none
  // runs until the match settles.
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
  // Only its expiry, in the same write, marks a match expired.
  if (delivery.state === "expired" && row.state !== "expired")
    return { error: "progress" };
  // A retry deadline is held only for a match owed, or kept as it expired.
  if (
    deliveryRetryAtMs !== undefined &&
    delivery.state !== "pending" &&
    delivery.state !== "expired"
  )
    return { error: "progress" };
  // Only a final check without a match ends a Watch with a reason: nothing
  // is owed or closing then.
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
 * Whether a resolution Watch's raw progress claims a match is owed, read
 * without trusting any of it: an owed Watch is never polled, even when its
 * claim is too damaged to deliver ({@link savedThreadResolutionState}).
 */
export function threadResolutionClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * Status text as a resolution Watch may show or record it: a non-empty
 * string naming neither of its private pins, the thread and pull request
 * node IDs, whatever else the definition holds. No writer puts a pin there.
 */
function statusText(
  definition: Pick<
    GithubThreadResolutionWatchDefinition,
    "threadId" | "pullRequestNodeId"
  >,
  value: unknown,
): string | undefined {
  const pins: unknown[] = [definition.threadId, definition.pullRequestNodeId];
  return typeof value === "string" &&
    value &&
    !pins.some((pin) => typeof pin === "string" && pin && value.includes(pin))
    ? value
    : undefined;
}

/**
 * A delivery status of a resolution Watch, its detail kept only as
 * {@link statusText}: the one boundary for the status a summary shows, an
 * outcome history records and a stored history entry projects.
 */
export function threadResolutionStatus(
  definition: Pick<
    GithubThreadResolutionWatchDefinition,
    "threadId" | "pullRequestNodeId"
  >,
  delivery: WatchDelivery,
): WatchDelivery {
  const { detail: stored, ...status } = delivery;
  const detail = statusText(definition, stored);
  return detail ? { ...status, detail } : status;
}

/**
 * The progress a summary, list or `watch_read` shows for a resolution
 * Watch, damaged or not: each field rebuilt from its own checked scalar
 * (a whole time, a known state or end, text that names no private pin) or
 * left out, never a stored object. A damaged Watch shows the fixed reason
 * its checks and delivery refuse it with as its check error, and as the
 * reason a still owed match waits when that status is whole enough to show.
 */
export function publicThreadResolutionProgress(
  row: SavedThreadResolutionRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery" | "endedBy"
> {
  const state = savedThreadResolutionState(row);
  const saved = record(row.progress);
  const text = (value: unknown) => statusText(row.definition, value);
  const damaged =
    "error" in state ? new WatchGithubError(state.error).message : undefined;
  const lastCheckedAtMs = saved?.lastCheckedAtMs;
  const checkError = damaged ?? text(saved?.checkError);
  const lastMatch = savedThreadResolutionBatch(
    row.definition,
    saved?.lastMatch,
    "pending",
  );
  const stored = savedDelivery(saved?.delivery);
  const owed = stored?.state === "pending" || stored?.state === "delivering";
  const detail = damaged && owed ? damaged : text(stored?.detail);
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
 * The source a summary, detail, tool read or card shows for a resolution
 * Watch, rebuilt from scalars: each locator field only as a create writes
 * it, otherwise empty (`""` or `0`), which names and links nothing. Never a
 * stored object, a pin, a foreign key or a coerced value.
 */
export function publicThreadResolutionSource(
  source: unknown,
): GithubReviewThreadResolvedWatchSource {
  const saved = record(source);
  return {
    kind: "githubReviewThreadResolved",
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    number: isGithubThreadResolutionPullNumber(saved?.number)
      ? saved.number
      : 0,
    rootCommentId: isGithubWatchNumber(saved?.rootCommentId)
      ? saved.rootCommentId
      : 0,
    start: { kind: "now" },
  };
}

/** That source without its start: the locator summaries and lists show. */
export function publicThreadResolutionLocator(
  source: unknown,
): Omit<GithubReviewThreadResolvedWatchSource, "start"> {
  const { start: _start, ...locator } = publicThreadResolutionSource(source);
  return locator;
}

/** One step: the next cursor with an optional match, or this Watch's error. */
type ThreadResolutionStep =
  | {
      cursor: GithubThreadResolutionWatchCursor;
      match?: {
        threadResolution: GithubReviewThreadResolutionEventRef;
        count: 1;
      };
    }
  | { error: "progress" };

/**
 * Compare one observed state with the saved one. Only unresolved then
 * resolved matches, whoever resolved it; resolved then unresolved rearms
 * silently, and an unchanged state never matches. Once and Continuous take
 * the same step: a Once Watch ends when its match settles. `closing` is the
 * final check's merged or closed state: kept only with a match, whose
 * delivery then ends the Watch.
 */
export function githubThreadResolutionStep(
  definition: GithubThreadResolutionWatchDefinition,
  saved: unknown,
  resolved: boolean,
  closing?: "merged" | "closed",
): ThreadResolutionStep {
  const cursor = savedThreadResolutionCursor(definition, saved);
  // A check never runs with a final match still owed.
  if (!cursor || cursor.closing !== undefined || typeof resolved !== "boolean")
    return { error: "progress" };
  const matched = !cursor.resolved && resolved;
  const next: GithubThreadResolutionWatchCursor = {
    rootCommentId: cursor.rootCommentId,
    threadId: cursor.threadId,
    resolved,
  };
  if (!matched) return { cursor: next };
  const { source } = definition;
  return {
    cursor: closing ? { ...next, closing } : next,
    match: {
      count: 1,
      threadResolution: {
        kind: source.kind,
        repo: source.repo,
        number: source.number,
        rootCommentId: source.rootCommentId,
      },
    },
  };
}

/** A saved ref exactly as a check of this source writes it, rebuilt. */
function savedThreadResolutionRef(
  source: GithubReviewThreadResolvedWatchSource,
  value: unknown,
): GithubReviewThreadResolutionEventRef | undefined {
  const ref = record(value);
  if (
    !ref ||
    !exactKeys(ref, ["kind", "repo", "number", "rootCommentId"]) ||
    ref.kind !== source.kind ||
    ref.repo !== source.repo ||
    ref.number !== source.number ||
    ref.rootCommentId !== source.rootCommentId
  )
    return;
  return {
    kind: source.kind,
    repo: source.repo,
    number: source.number,
    rootCommentId: source.rootCommentId,
  };
}

/**
 * A saved resolution batch exactly as a check writes it, rebuilt from its
 * checked facts: the keys `id`, `count`, `matchedAtMs` and
 * `threadResolution` and no other (so no other ref kind), a generated batch
 * ID, a count of exactly 1, an observation time a `Date` can show and this
 * discussion's ref. A `pending` batch is the raw saved match, owed or not; a
 * `history` entry may also carry its delivery outcome, rebuilt without text
 * naming a pin ({@link threadResolutionStatus}), or dropped alone when
 * malformed. Never compared with today's cursor or frequency:
 * delivery adds those checks, and history outlives both.
 */
export function savedThreadResolutionBatch(
  definition: Pick<
    GithubThreadResolutionWatchDefinition,
    "source" | "threadId" | "pullRequestNodeId"
  >,
  value: unknown,
  kind: "pending" | "history",
):
  | (WatchHistoryEntry & {
      threadResolution: GithubReviewThreadResolutionEventRef;
    })
  | undefined {
  const { source } = definition;
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no resolution: its ref would name nothing real.
    !savedLocator(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "threadResolution"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  const threadResolution = savedThreadResolutionRef(
    source,
    batch.threadResolution,
  );
  if (
    typeof id !== "string" ||
    !BATCH_ID.test(id) ||
    count !== 1 ||
    !savedMs(matchedAtMs) ||
    !threadResolution
  )
    return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count,
    matchedAtMs,
    threadResolution,
    ...(delivery
      ? { delivery: threadResolutionStatus(definition, delivery) }
      : {}),
  };
}

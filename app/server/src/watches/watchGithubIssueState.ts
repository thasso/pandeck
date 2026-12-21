/**
 * The match rule of a GitHub issue Watch (`docs/watches.md`). Pure: a step
 * compares one proven state of the Watch's pinned issue (`issue` in
 * `watchGithub.ts`) with the Watch's own saved observation and returns the
 * next one, a match, or the fixed error that fails only this Watch. Only an
 * observed change from open to closed matches `closed`, and from closed to
 * open `reopened`; who changed it, and when, is never known. An issue
 * already closed at creation matches only with an explicit `includeCurrent`.
 * The checks of saved definitions, cursors and batches here are the only way
 * a check, a delivery, an approval or a summary reads them. The reads and
 * commits live in `watchGithubPolling.ts`, `watchCommands.ts` and
 * `watchDelivery.ts`.
 */
import {
  githubIssueWatchStartAllowed,
  githubWatchRepo,
  isGithubIssueWatchNumber,
  type GithubIssueEventRef,
  type GithubIssueWatchEvent,
  type GithubIssueWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubIssueWatchCursor,
  GithubIssueWatchRecord,
} from "../db/watchStore.ts";
import { isGithubThreadId } from "../githubThreadResolutionEvidence.ts";
import { isWatchDeliveryReason } from "./watchDeliveryReasons.ts";
import {
  isWatchGithubBinding,
  isWatchGithubText,
  WatchGithubError,
} from "./watchGithub.ts";
import {
  BATCH_ID,
  exactKeys,
  record,
  savedDelivery,
  savedMs,
} from "./watchGithubReviews.ts";
import { savedSettings } from "./watchGithubThreadReplies.ts";

type IssueState = GithubIssueWatchCursor["issueState"];

function savedEvent(value: unknown): value is GithubIssueWatchEvent {
  return value === "closed" || value === "reopened";
}

/** Its own locator, event and start, each only as a create writes it. */
function savedLocator(source: unknown): source is GithubIssueWatchSource {
  const saved = record(source);
  const start = record(saved?.start);
  return (
    !!saved &&
    exactKeys(saved, ["kind", "repo", "number", "event", "start"]) &&
    saved.kind === "githubIssueState" &&
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubIssueWatchNumber(saved.number) &&
    savedEvent(saved.event) &&
    !!start &&
    exactKeys(start, ["kind"]) &&
    githubIssueWatchStartAllowed(saved.event, start.kind)
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (its issue, event and start), a proven account binding, the issue's node
 * ID and the settings a create or edit writes. Checked before a Watch is
 * grouped, read, delivered, approved or resumed: without its pins a read
 * would be unbound, so a damaged Watch fails alone and never adopts the
 * account or issue of today.
 */
function savedIssueDefinition(definition: unknown): boolean {
  const saved = record(definition);
  return (
    !!saved &&
    exactKeys(
      saved,
      ["name", "source", "reaction", "frequency", "authority", "issueNodeId"],
      ["expiresAtMs"],
    ) &&
    savedLocator(saved.source) &&
    isWatchGithubBinding(saved.authority) &&
    isGithubThreadId(saved.issueNodeId) &&
    savedSettings(saved)
  );
}

/**
 * The saved cursor in exactly the shape a check or create writes: the last
 * proven state, open or closed. Anything else is corrupt, never read as open.
 */
function savedIssueCursor(cursor: unknown): GithubIssueWatchCursor | undefined {
  const saved = record(cursor);
  if (
    !saved ||
    !exactKeys(saved, ["issueState"]) ||
    (saved.issueState !== "open" && saved.issueState !== "closed")
  )
    return;
  return { issueState: saved.issueState };
}

/** One match of this kind, rebuilt exactly as a check or create writes it. */
type IssueBatch = WatchHistoryEntry & { issue: GithubIssueEventRef };

/**
 * An issue Watch's whole saved progress, each field rebuilt only as a
 * create, a check, a delivery, an expiry or a toggle of this kind writes it.
 * It never ends by itself, so it has no end reason.
 */
type IssueProgress = {
  cursor: GithubIssueWatchCursor;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: IssueBatch;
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
 * The Watch states an owed match is saved in, as for a pull request comment
 * Watch: a create or check writes it pending on an active Watch, a pause
 * keeps it, a delivery starts on an active one, and expiry turns a pending
 * match expired in the same write but leaves one already delivering to
 * finish or recover.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GithubIssueWatchRecord["state"]>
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
type SavedIssueRow = Pick<GithubIssueWatchRecord, "state" | "definition"> & {
  progress: unknown;
};

/** The state a match of `event` was observed in. */
function matchedState(event: GithubIssueWatchEvent): IssueState {
  return event === "closed" ? "closed" : "open";
}

/**
 * An issue Watch's saved state, the one check every consumer of it runs
 * first: a check, the scheduler's maintenance, a delivery and its recovery,
 * an update or resume approval, a retry hold and history. Its definition
 * ({@link savedIssueDefinition}), its cursor, and every other progress field
 * with exactly the type, range and known value this kind writes. A match and
 * its delivery status are written together. An owed match was written with
 * the cursor of the state it reports (closed for `closed`, open for
 * `reopened`); a settled one may have moved on since. An owed match lives
 * only on a Watch in a state {@link OWED_ON} names and never with a failed
 * check's count or reason; an expired status only on the expired Watch; a
 * retry deadline only with a match owed or expired. `progress` for anything
 * else, `evidence` for a damaged or contradictory match. A damaged Watch is
 * never read, delivered, settled, edited by an agent or rewritten by any
 * automatic write. `batch` is the match still owed.
 */
export function savedIssueState(row: SavedIssueRow):
  | {
      cursor: GithubIssueWatchCursor;
      batch?: IssueBatch;
      progress: IssueProgress;
    }
  | { error: "progress" | "evidence" } {
  const { definition } = row;
  if (!savedIssueDefinition(definition)) return { error: "progress" };
  const saved = record(row.progress);
  if (!saved || !exactKeys(saved, ["cursor"], PROGRESS_FIELDS))
    return { error: "progress" };
  const cursor = savedIssueCursor(saved.cursor);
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
  const progress: IssueProgress = {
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
  const batch = savedIssueBatch(definition, saved.lastMatch, "pending");
  if (!batch) return { error: "evidence" };
  const owedOn =
    delivery.state === "pending" || delivery.state === "delivering"
      ? OWED_ON[delivery.state]
      : undefined;
  const owed = owedOn !== undefined;
  // An owed match was written with the state it reports, and no check runs
  // until it settles.
  if (owed && cursor.issueState !== matchedState(batch.issue.event))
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
 * Whether an issue Watch's raw progress claims a match is owed, read
 * without trusting any of it: an owed Watch is never polled, even when its
 * claim is too damaged to deliver ({@link savedIssueState}).
 */
export function issueClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * A check error as an issue Watch shows it: exactly a fixed
 * {@link WatchGithubError} text, the only thing a check of this kind writes.
 * Any other saved text shows as the generic read failure, so a failed check
 * never looks healthy and restored text is never shown.
 */
function checkErrorText(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  return isWatchGithubText(value)
    ? value
    : new WatchGithubError("failed").message;
}

/**
 * A delivery status of an issue Watch, its detail kept only when it is
 * exactly a fixed delivery reason (`watchDeliveryReasons.ts`) or a fixed
 * {@link WatchGithubError} text, otherwise dropped with the status itself
 * kept: the one boundary for the status a summary shows, an outcome history
 * records and a stored history entry projects.
 */
export function issueStatus(delivery: WatchDelivery): WatchDelivery {
  const { detail, ...status } = delivery;
  return isWatchGithubText(detail) || isWatchDeliveryReason(detail)
    ? { ...status, detail }
    : status;
}

/**
 * The progress a summary, list or `watch_read` shows for an issue Watch,
 * damaged or not: each field rebuilt from its own checked scalar or left
 * out, never a stored object. A damaged Watch shows the fixed reason its
 * checks and delivery refuse it with as its check error, and as the reason a
 * still owed match waits when that status is whole enough to show.
 */
export function publicIssueProgress(
  row: SavedIssueRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery"
> {
  const state = savedIssueState(row);
  const saved = record(row.progress);
  const damaged =
    "error" in state ? new WatchGithubError(state.error).message : undefined;
  const lastCheckedAtMs = saved?.lastCheckedAtMs;
  const checkError = damaged ?? checkErrorText(saved?.checkError);
  const lastMatch = savedIssueBatch(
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
 * The source a detail, tool read or approval card shows for an issue Watch,
 * rebuilt from scalars: each field only as a create writes it, otherwise
 * empty (`""` or `0`), which names and links nothing. A damaged event or
 * start shows as `closed` from now, never as an immediate match. Never a
 * stored object, a pin or a coerced value.
 */
export function publicIssueSource(source: unknown): GithubIssueWatchSource {
  const saved = record(source);
  const event = savedEvent(saved?.event) ? saved.event : "closed";
  const start = record(saved?.start)?.kind;
  return {
    kind: "githubIssueState",
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    number: isGithubIssueWatchNumber(saved?.number) ? saved.number : 0,
    event,
    start: {
      kind:
        start === "includeCurrent" && githubIssueWatchStartAllowed(event, start)
          ? "includeCurrent"
          : "now",
    },
  };
}

/** The locator summaries and lists show: the issue alone. */
export function publicIssueLocator(source: unknown): {
  kind: "githubIssueState";
  repo: string;
  number: number;
} {
  const { kind, repo, number } = publicIssueSource(source);
  return { kind, repo, number };
}

/** The ref of a match of this Watch's own issue and event. */
function issueRef(
  source: GithubIssueWatchSource,
  current: boolean,
): GithubIssueEventRef {
  return {
    kind: source.kind,
    repo: source.repo,
    number: source.number,
    event: source.event,
    current,
  };
}

/**
 * The match a create owes now, or undefined: only a `closed` Watch that
 * explicitly includes the current state, on an issue proven closed by the
 * create's own read. Every other baseline is silent.
 */
export function githubIssueCurrentMatch(
  source: GithubIssueWatchSource,
  observed: IssueState,
): { issue: GithubIssueEventRef; count: 1 } | undefined {
  if (
    source.event !== "closed" ||
    source.start.kind !== "includeCurrent" ||
    observed !== "closed"
  )
    return undefined;
  return { count: 1, issue: issueRef(source, true) };
}

/** One step: the next cursor with an optional match, or this Watch's error. */
type IssueStep =
  | {
      cursor: GithubIssueWatchCursor;
      match?: { issue: GithubIssueEventRef; count: 1 };
    }
  | { error: "progress" };

/**
 * Compare one proven state with the saved one. Only open then closed
 * matches `closed`, and closed then open `reopened`; the opposite change
 * rearms silently, and an unchanged state never matches. Once and
 * Continuous take the same step: a Once Watch ends when its match settles.
 */
export function githubIssueStep(
  source: GithubIssueWatchSource,
  saved: unknown,
  observed: IssueState,
): IssueStep {
  const cursor = savedIssueCursor(saved);
  if (!cursor || (observed !== "open" && observed !== "closed"))
    return { error: "progress" };
  const next: GithubIssueWatchCursor = { issueState: observed };
  const matched =
    cursor.issueState !== observed && observed === matchedState(source.event);
  return matched
    ? { cursor: next, match: { count: 1, issue: issueRef(source, false) } }
    : { cursor: next };
}

/** A saved ref exactly as a check or create of this source writes it. */
function savedIssueRef(
  source: GithubIssueWatchSource,
  value: unknown,
): GithubIssueEventRef | undefined {
  const ref = record(value);
  if (
    !ref ||
    !exactKeys(ref, ["kind", "repo", "number", "event", "current"]) ||
    ref.kind !== source.kind ||
    ref.repo !== source.repo ||
    ref.number !== source.number ||
    ref.event !== source.event ||
    typeof ref.current !== "boolean" ||
    // Only an explicit includeCurrent closed Watch matches at creation.
    (ref.current &&
      (source.event !== "closed" || source.start.kind !== "includeCurrent"))
  )
    return;
  return issueRef(source, ref.current);
}

/**
 * A saved issue batch exactly as a check or create writes it, rebuilt from
 * its checked facts: the keys `id`, `count`, `matchedAtMs` and `issue` and
 * no other (so no other ref kind), a generated batch ID, a count of exactly
 * 1, an observation time a `Date` can show and this Watch's own issue,
 * event and allowed start. A `pending` batch is the raw saved match, owed or
 * not; a `history` entry may also carry its delivery outcome, rebuilt with
 * only a fixed detail ({@link issueStatus}), or dropped alone when
 * malformed. Never compared with today's cursor: the saved state adds that
 * check, and history outlives it.
 */
export function savedIssueBatch(
  definition: unknown,
  value: unknown,
  kind: "pending" | "history",
): IssueBatch | undefined {
  const source = record(definition)?.source;
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no match: its ref would name nothing real.
    !savedLocator(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "issue"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  const issue = savedIssueRef(source, batch.issue);
  if (
    typeof id !== "string" ||
    !BATCH_ID.test(id) ||
    count !== 1 ||
    !savedMs(matchedAtMs) ||
    !issue
  )
    return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count,
    matchedAtMs,
    issue,
    ...(delivery ? { delivery: issueStatus(delivery) } : {}),
  };
}

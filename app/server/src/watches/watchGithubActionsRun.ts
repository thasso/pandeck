/**
 * The match rule of a GitHub Actions run Watch (`docs/watches.md`). Pure: a
 * step compares one proven read of the run (`githubActionsRunEvidence.ts`)
 * with the Watch's own saved cursor, the highest attempt a check proved, and
 * returns the next cursor and, once the run is seen completed, the one
 * match it owes. The checks of saved definitions, cursors and batches here
 * are the only way a check, a delivery, an approval or a summary reads
 * them. The reads and commits live in `watchGithubPolling.ts`,
 * `watchCommands.ts` and `watchDelivery.ts`.
 *
 * A Watch observes snapshots, not every attempt: a completed attempt that
 * was rerun between two checks is never seen, and a lower attempt than the
 * cursor holds is a stale answer, never a match. Always Once: the first
 * completion a check proves, whatever its conclusion, is owed exactly as
 * observed and never changes, even if a rerun starts before delivery.
 */
import {
  githubActionsRunMatchRef,
  githubWatchRepo,
  isGithubActionsRunAttempt,
  isGithubActionsRunId,
  type GithubActionsRunEventRef,
  type GithubActionsRunWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubActionsRunWatchCursor,
  GithubActionsRunWatchRecord,
} from "../db/watchStore.ts";
import {
  isGithubActionsRunPins,
  type GithubActionsRunEvidence,
  type GithubActionsRunPins,
} from "../githubActionsRunEvidence.ts";
import {
  isWatchGithubBinding,
  isWatchGithubText,
  WatchGithubError,
} from "./watchGithub.ts";
import { WATCH_DELIVERY_REASONS } from "./watchDeliveryReasons.ts";
import { issueStatus } from "./watchGithubIssueState.ts";
import {
  BATCH_ID,
  exactKeys,
  record,
  savedDelivery,
  savedMs,
} from "./watchGithubReviews.ts";
import {
  publicThreadReplySettings,
  savedSettings,
} from "./watchGithubThreadReplies.ts";

/** Its own source, exactly as a create writes it. */
function savedSource(source: unknown): boolean {
  const saved = record(source);
  return (
    !!saved &&
    exactKeys(saved, ["kind", "repo", "runId"]) &&
    saved.kind === "githubActionsRun" &&
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubActionsRunId(saved.runId)
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (repository and run ID), a proven account binding, the run's private pins
 * and the settings a create or edit writes, always Once. Checked before a
 * Watch is grouped, read, delivered, approved or resumed: without its pins
 * a read would be unbound, so a damaged Watch fails alone and never adopts
 * the account or run of today.
 */
function savedActionsRunDefinition(definition: unknown): boolean {
  const saved = record(definition);
  return (
    !!saved &&
    exactKeys(
      saved,
      ["name", "source", "reaction", "frequency", "authority", "actionsRunPin"],
      ["expiresAtMs"],
    ) &&
    savedSource(saved.source) &&
    isWatchGithubBinding(saved.authority) &&
    isGithubActionsRunPins(saved.actionsRunPin) &&
    savedSettings(saved) &&
    saved.frequency === "once"
  );
}

/**
 * The saved cursor in exactly the shape a check or create writes: its own
 * `actionsRun` marker holding one positive attempt. Anything else, another
 * kind's cursor included, is corrupt and never read as a fresh start.
 */
function savedActionsRunCursor(
  cursor: unknown,
): GithubActionsRunWatchCursor | undefined {
  const saved = record(cursor);
  const run = record(saved?.actionsRun);
  if (
    !saved ||
    !exactKeys(saved, ["actionsRun"]) ||
    !run ||
    !exactKeys(run, ["attempt"]) ||
    !isGithubActionsRunAttempt(run.attempt)
  )
    return;
  return { actionsRun: { attempt: run.attempt } };
}

/** One match of this kind, rebuilt exactly as a check writes it. */
type ActionsRunBatch = WatchHistoryEntry & {
  actionsRun: GithubActionsRunEventRef;
};

/** An Actions run Watch's whole saved progress, each field rebuilt. */
type ActionsRunProgress = {
  cursor: GithubActionsRunWatchCursor;
  actionsRunSessionId: string;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: ActionsRunBatch;
  delivery?: WatchDelivery;
  failures?: number;
  deliveryRetryAtMs?: number;
};

const PROGRESS_FIELDS = [
  "lastCheckedAtMs",
  "checkError",
  "lastMatch",
  "delivery",
  "failures",
  "deliveryRetryAtMs",
] as const;

/**
 * The Watch states an owed match is saved in, as for a review request
 * Watch: a check or create writes it pending on an active Watch, a pause
 * keeps it, a delivery starts on an active one, and expiry turns a pending
 * match expired in the same write but leaves one already delivering to
 * finish or recover.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GithubActionsRunWatchRecord["state"]>
  >
> = {
  pending: ["active", "paused"],
  delivering: ["active", "paused", "expired"],
};

/**
 * The reasons each delivery status of this kind is written with
 * (`deliveryState`): none while delivering or once delivered, recovery's or
 * the stopped turn's reason on an interrupted one, the failed turn's or
 * unverifiable admission's on those, and on a pending match (or one that
 * expired pending) none, a fixed GitHub text or the reason it waits for its
 * target, connection or turn.
 */
const DETAILS: Readonly<
  Record<WatchDelivery["state"], ReadonlyArray<string> | "pending">
> = {
  delivering: [],
  delivered: [],
  interrupted: [
    WATCH_DELIVERY_REASONS.interrupted,
    WATCH_DELIVERY_REASONS.turnStopped,
  ],
  failed: [WATCH_DELIVERY_REASONS.turnFailed],
  uncertain: [WATCH_DELIVERY_REASONS.uncertain],
  pending: "pending",
  expired: "pending",
};

function savedDetail(delivery: WatchDelivery): boolean {
  const { detail } = delivery;
  if (detail === undefined) return true;
  const allowed = DETAILS[delivery.state];
  return allowed === "pending"
    ? isWatchGithubText(detail) ||
        detail === WATCH_DELIVERY_REASONS.targetUnavailable ||
        detail === WATCH_DELIVERY_REASONS.githubConnection ||
        detail === WATCH_DELIVERY_REASONS.turnNotStarted
    : allowed.includes(detail);
}

function savedFailures(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= 7
  );
}

/** A restored row as read, its progress not even known to be an object. */
type SavedActionsRunRow = Pick<
  GithubActionsRunWatchRecord,
  "sessionId" | "state" | "definition"
> & { progress: unknown };

/**
 * An Actions run Watch's saved state, the one check every consumer of it
 * runs first: a check, the scheduler's maintenance, a delivery and its
 * recovery, an update or resume approval, a retry hold and history. Its
 * definition ({@link savedActionsRunDefinition}), its cursor and every other
 * progress field with exactly the type, range and known value this kind
 * writes: the session binding a create stamps, naming exactly the session
 * the row names, so a Watch moved to another session owes it nothing and is
 * never read, delivered or recovered there; every write saves a check time,
 * and a failed check saves its count and fixed reason together. A match and its delivery status are written
 * together, with the cursor at the match's own attempt and the status with
 * a reason its writers save ({@link DETAILS}), and nothing checks the run
 * again once a match exists: owed or settled, it was matched at exactly the
 * saved check time and has no failed check's count or reason. An owed one is
 * on a Watch in a state {@link OWED_ON} names. A settled one ended the Watch
 * (completed, or expired), and a completed Watch has a settled match. An
 * expired status lives only on the expired Watch, a retry deadline only
 * with a match owed or expired.
 * `progress` for anything else, `evidence` for a damaged or contradictory
 * match. A damaged Watch is never read, delivered, settled, edited by an
 * agent or rewritten by any automatic write. `batch` is the match still
 * owed.
 */
export function savedActionsRunState(row: SavedActionsRunRow):
  | {
      cursor: GithubActionsRunWatchCursor;
      batch?: ActionsRunBatch;
      progress: ActionsRunProgress;
    }
  | { error: "progress" } {
  const { definition } = row;
  if (!savedActionsRunDefinition(definition)) return { error: "progress" };
  const saved = record(row.progress);
  if (
    !saved ||
    !exactKeys(saved, ["cursor", "actionsRunSessionId"], PROGRESS_FIELDS) ||
    // Never derived from the row: a missing, malformed or other session's
    // binding is damage, not a fresh start.
    typeof saved.actionsRunSessionId !== "string" ||
    saved.actionsRunSessionId === "" ||
    saved.actionsRunSessionId !== row.sessionId
  )
    return { error: "progress" };
  const { actionsRunSessionId } = saved;
  const cursor = savedActionsRunCursor(saved.cursor);
  const { lastCheckedAtMs, checkError, failures, deliveryRetryAtMs } = saved;
  if (
    !cursor ||
    !savedMs(lastCheckedAtMs) ||
    (checkError !== undefined && !isWatchGithubText(checkError)) ||
    (failures !== undefined && !savedFailures(failures)) ||
    (failures === undefined) !== (checkError === undefined) ||
    (deliveryRetryAtMs !== undefined && !savedMs(deliveryRetryAtMs)) ||
    (saved.lastMatch === undefined) !== (saved.delivery === undefined)
  )
    return { error: "progress" };
  const progress: ActionsRunProgress = {
    cursor,
    actionsRunSessionId,
    lastCheckedAtMs,
    ...(checkError === undefined ? {} : { checkError: checkError as string }),
    ...(savedFailures(failures) ? { failures } : {}),
    ...(deliveryRetryAtMs === undefined ? {} : { deliveryRetryAtMs }),
  };
  if (saved.lastMatch === undefined)
    return deliveryRetryAtMs === undefined && row.state !== "completed"
      ? { cursor, progress }
      : { error: "progress" };
  const delivery = savedDelivery(saved.delivery);
  if (!delivery || !savedDetail(delivery)) return { error: "progress" };
  const batch = savedActionsRunBatch(definition, saved.lastMatch, "pending");
  // A damaged batch is saved state, never an answer from GitHub: it fails
  // with the fixed unreadable text and claims nothing about the run.
  if (!batch) return { error: "progress" };
  // The match is written with the cursor at its attempt and its check time,
  // and nothing checks the run again once it exists.
  if (
    batch.actionsRun.attempt !== cursor.actionsRun.attempt ||
    lastCheckedAtMs !== batch.matchedAtMs ||
    failures !== undefined ||
    checkError !== undefined
  )
    return { error: "progress" };
  const owedOn =
    delivery.state === "pending" || delivery.state === "delivering"
      ? OWED_ON[delivery.state]
      : undefined;
  const owed = owedOn !== undefined;
  if (owed) {
    if (!owedOn.includes(row.state)) return { error: "progress" };
  } else if (
    // A settled delivery ends a Once Watch; nothing checks it afterwards.
    row.state !== "completed" &&
    row.state !== "expired"
  )
    return { error: "progress" };
  if (delivery.state === "expired" && row.state !== "expired")
    return { error: "progress" };
  if (row.state === "completed" && (owed || delivery.state === "expired"))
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
 * Whether an Actions run Watch's raw progress claims a match is owed, read
 * without trusting any of it: an owed Watch is never polled, even when its
 * claim is too damaged to deliver ({@link savedActionsRunState}).
 */
export function actionsRunClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * The progress a summary, list or `watch_read` shows for an Actions run
 * Watch, damaged or not, never a stored object, a pin or the saved attempt.
 * A whole saved state ({@link savedActionsRunState}) shows its check time,
 * reason, match and status. A damaged one claims nothing current: no check
 * time, match or outcome, only the fixed reason its checks and delivery
 * refuse it with as its check error, and, while its status still claims a
 * match is owed, that status with the same reason, so the blocked match
 * stays visible.
 */
export function publicActionsRunProgress(
  row: SavedActionsRunRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery"
> {
  const state = savedActionsRunState(row);
  if ("error" in state) {
    const damaged = new WatchGithubError(state.error).message;
    const stored = savedDelivery(record(row.progress)?.delivery);
    const owed = stored?.state === "pending" || stored?.state === "delivering";
    return {
      checkError: damaged,
      ...(stored && owed
        ? {
            delivery: {
              state: stored.state,
              atMs: stored.atMs,
              detail: damaged,
            },
          }
        : {}),
    };
  }
  const { lastCheckedAtMs, checkError, lastMatch, delivery } = state.progress;
  const detail = delivery && issueStatus(delivery).detail;
  return {
    ...(lastCheckedAtMs === undefined ? {} : { lastCheckedAtMs }),
    ...(checkError === undefined ? {} : { checkError }),
    ...(lastMatch ? { lastMatch } : {}),
    ...(delivery
      ? {
          delivery: {
            state: delivery.state,
            atMs: delivery.atMs,
            ...(detail ? { detail } : {}),
          },
        }
      : {}),
  };
}

/**
 * The source a summary, detail, tool read or approval card shows for an
 * Actions run Watch, rebuilt from scalars: the repository and run ID each
 * only as a create writes it, otherwise `""` and `0`, which name and link
 * nothing. Never a stored object, a pin or a coerced value.
 */
export function publicActionsRunSource(
  source: unknown,
): GithubActionsRunWatchSource {
  const saved = record(source);
  return {
    kind: "githubActionsRun",
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    runId: isGithubActionsRunId(saved?.runId) ? saved.runId : 0,
  };
}

/**
 * The settings a summary, detail, tool read or card shows: the stored
 * scalars (`publicThreadReplySettings`), always Once whatever a restore
 * left, as no other setting exists for this kind.
 */
export function publicActionsRunSettings(
  definition: Parameters<typeof publicThreadReplySettings>[0],
): ReturnType<typeof publicThreadReplySettings> {
  return { ...publicThreadReplySettings(definition), frequency: "once" };
}

/**
 * A saved Actions run batch exactly as a check or create writes it, rebuilt
 * from its checked facts: the keys `id`, `count`, `matchedAtMs` and
 * `actionsRun` and no other (so no other ref kind), a generated batch ID, a
 * time a `Date` can show, and a ref of exactly this Watch's repository and
 * run as `githubActionsRunMatchRef` accepts it, count 1. A `pending` batch
 * is the raw saved match, owed or not; a `history` entry may also carry its
 * delivery outcome, rebuilt with only a fixed detail ({@link issueStatus}),
 * or dropped alone when malformed. Never compared with today's cursor: the
 * saved state adds that check, and history outlives it.
 */
export function savedActionsRunBatch(
  definition: unknown,
  value: unknown,
  kind: "pending" | "history",
): ActionsRunBatch | undefined {
  const source = record(record(definition)?.source);
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no run: its refs would name nothing real.
    !savedSource(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "actionsRun"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, matchedAtMs } = batch;
  if (typeof id !== "string" || !BATCH_ID.test(id) || !savedMs(matchedAtMs))
    return;
  const ref = githubActionsRunMatchRef(batch);
  if (!ref || ref.repo !== source!.repo || ref.runId !== source!.runId) return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count: 1,
    matchedAtMs,
    actionsRun: ref,
    ...(delivery ? { delivery: issueStatus(delivery) } : {}),
  };
}

/** The private pins a proven read names: exactly three IDs, a fresh object. */
export function githubActionsRunPinsOf(
  run: GithubActionsRunPins,
): GithubActionsRunPins {
  return {
    nodeId: run.nodeId,
    repositoryId: run.repositoryId,
    repositoryNodeId: run.repositoryNodeId,
  };
}

/** One step: the next cursor with an optional match, or this Watch's error. */
type ActionsRunStep =
  | {
      cursor: GithubActionsRunWatchCursor;
      match?: { actionsRun: GithubActionsRunEventRef; count: 1 };
    }
  | { error: "progress" };

/**
 * Compare one proven read of the run with the saved cursor (none at
 * creation). An attempt lower than the cursor's is a stale answer: the
 * cursor stays and nothing matches, even if that attempt completed. Any
 * other attempt becomes the cursor; a completed one is the match, with its
 * attempt and conclusion as read. `current` marks a creation's match.
 */
export function githubActionsRunStep(
  source: Pick<GithubActionsRunWatchSource, "repo" | "runId">,
  saved: unknown,
  run: GithubActionsRunEvidence,
  current = false,
): ActionsRunStep {
  const cursor = saved === undefined ? undefined : savedActionsRunCursor(saved);
  if (saved !== undefined && !cursor) return { error: "progress" };
  if (!isGithubActionsRunAttempt(run.attempt)) return { error: "progress" };
  if (cursor && run.attempt < cursor.actionsRun.attempt) return { cursor };
  const next: GithubActionsRunWatchCursor = {
    actionsRun: { attempt: run.attempt },
  };
  if (run.status !== "completed") return { cursor: next };
  return {
    cursor: next,
    match: {
      count: 1,
      actionsRun: {
        kind: "githubActionsRun",
        repo: source.repo,
        runId: source.runId,
        attempt: run.attempt,
        conclusion: run.conclusion,
        current,
      },
    },
  };
}

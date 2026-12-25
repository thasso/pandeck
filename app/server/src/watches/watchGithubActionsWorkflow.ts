/**
 * The saved state of a GitHub Actions workflow Watch (`docs/watches.md`).
 * Pure: the checks of saved definitions, cursors, owed evidence and batches
 * here are the only way a check, a delivery, an approval or a summary reads
 * them, and {@link githubActionsWorkflowObservation} turns one Watch's
 * judgement of a proven scan (`watchGithubActionsWorkflowScan.ts`) into
 * what a check or create writes. The reads and commits live in
 * `watchGithubPolling.ts`, `watchCommands.ts` and `watchDelivery.ts`.
 *
 * A match owes one check's matching completions. While it is owed the
 * Watch keeps them all, privately (`actionsWorkflowOwed`), beside the
 * cursor of that same check, so the count, the mode's selection and the
 * named runs stay checkable even for completions the cursor no longer
 * holds; nothing checks the workflow again until it settles, and settling
 * drops that evidence, never the cursor.
 */
import { isDeepStrictEqual } from "node:util";
import {
  GITHUB_ACTIONS_WORKFLOW_MATCHES_MAX,
  githubActionsWorkflowEventHolds,
  githubActionsWorkflowMatchRef,
  githubWatchRepo,
  isGithubActionsRunAttempt,
  isGithubActionsRunConclusion,
  isGithubActionsRunId,
  isGithubActionsRunNumber,
  isGithubActionsWorkflowEvent,
  isGithubActionsWorkflowFile,
  type GithubActionsWorkflowEvent,
  type GithubActionsWorkflowEventRef,
  type GithubActionsWorkflowWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubActionsWorkflowWatchCursor,
  GithubActionsWorkflowWatchRecord,
} from "../db/watchStore.ts";
import {
  GITHUB_WORKFLOW_MAX_PAGES,
  GITHUB_WORKFLOW_PAGE_SIZE,
  isGithubWorkflowPins,
  type GithubWorkflowPins,
} from "../githubActionsWorkflowEvidence.ts";
import {
  isWatchGithubBinding,
  isWatchGithubText,
  WatchGithubError,
} from "./watchGithub.ts";
import {
  isGithubWorkflowCursor,
  selectGithubWorkflowMatches,
  type GithubWorkflowCompletion,
  type GithubWorkflowCursor,
  type GithubWorkflowStep,
} from "./watchGithubActionsWorkflowScan.ts";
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
    exactKeys(saved, ["kind", "repo", "workflowFile", "event"]) &&
    saved.kind === "githubActionsWorkflow" &&
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubActionsWorkflowFile(saved.workflowFile) &&
    isGithubActionsWorkflowEvent(saved.event)
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (repository, file and event), a proven account binding, the repository's
 * and workflow's private pins and the settings a create or edit writes.
 * Checked before a Watch is grouped, read, delivered, approved or resumed:
 * without its pins a read would be unbound, so a damaged Watch fails alone
 * and never adopts the account or workflow of today.
 */
function savedActionsWorkflowDefinition(definition: unknown): boolean {
  const saved = record(definition);
  return (
    !!saved &&
    exactKeys(
      saved,
      [
        "name",
        "source",
        "reaction",
        "frequency",
        "authority",
        "actionsWorkflowPin",
      ],
      ["expiresAtMs"],
    ) &&
    savedSource(saved.source) &&
    isWatchGithubBinding(saved.authority) &&
    isGithubWorkflowPins(saved.actionsWorkflowPin) &&
    savedSettings(saved)
  );
}

/**
 * The saved cursor in exactly the shape a check or create writes: its own
 * `actionsWorkflow` marker holding a workflow cursor whose invariants hold
 * (`isGithubWorkflowCursor`). Anything else, another kind's cursor
 * included, is corrupt and never read as a fresh start.
 */
function savedActionsWorkflowCursor(
  cursor: unknown,
): GithubActionsWorkflowWatchCursor | undefined {
  const saved = record(cursor);
  if (
    !saved ||
    !exactKeys(saved, ["actionsWorkflow"]) ||
    !isGithubWorkflowCursor(saved.actionsWorkflow)
  )
    return;
  return { actionsWorkflow: saved.actionsWorkflow };
}

/**
 * The owed evidence in exactly the shape a check writes: one to 1,000
 * completions, each with exactly its own keys and a conclusion `event`
 * counts, in strictly descending run number with distinct run IDs.
 */
function savedOwed(
  value: unknown,
  event: GithubActionsWorkflowEvent,
): GithubWorkflowCompletion[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > GITHUB_ACTIONS_WORKFLOW_MATCHES_MAX
  )
    return;
  const owed: GithubWorkflowCompletion[] = [];
  const ids = new Set<number>();
  for (const item of value as unknown[]) {
    const saved = record(item);
    if (
      !saved ||
      !exactKeys(saved, ["runNumber", "runId", "attempt", "conclusion"])
    )
      return;
    const { runNumber, runId, attempt, conclusion } = saved;
    if (
      !isGithubActionsRunNumber(runNumber) ||
      !isGithubActionsRunId(runId) ||
      !isGithubActionsRunAttempt(attempt) ||
      !isGithubActionsRunConclusion(conclusion) ||
      !githubActionsWorkflowEventHolds(event, conclusion) ||
      ids.has(runId) ||
      (owed.length > 0 && owed.at(-1)!.runNumber <= runNumber)
    )
      return;
    ids.add(runId);
    owed.push({ runNumber, runId, attempt, conclusion });
  }
  return owed;
}

/**
 * Whether every owed completion agrees with the cursor of the check that
 * found it, as facts of that one scan: one the first page holds is that
 * run, completed at that very attempt and conclusion; any other lies below
 * a full first page and is no run the cursor still follows, by number or
 * ID, since a run the scan saw waiting can't also have completed in it.
 * The page, the followed runs and the off-page completions together are
 * at most the 1,000 distinct runs one scan reads; a completion on the page
 * counts once.
 */
function owedAgrees(
  owed: readonly GithubWorkflowCompletion[],
  cursor: GithubWorkflowCursor,
): boolean {
  const { page, tracked } = cursor;
  const lowest = page.at(-1)?.runNumber;
  const offPage = owed.filter(
    (match) => !page.some((item) => item.runId === match.runId),
  ).length;
  if (
    page.length + tracked.length + offPage >
    GITHUB_WORKFLOW_PAGE_SIZE * GITHUB_WORKFLOW_MAX_PAGES
  )
    return false;
  return owed.every((match) => {
    if (
      tracked.some(
        (mark) =>
          mark.runId === match.runId || mark.runNumber === match.runNumber,
      )
    )
      return false;
    const mark = page.find((item) => item.runId === match.runId);
    if (mark)
      return (
        mark.runNumber === match.runNumber &&
        mark.status === "completed" &&
        mark.attempt === match.attempt &&
        mark.conclusion === match.conclusion
      );
    return (
      page.length === GITHUB_WORKFLOW_PAGE_SIZE &&
      lowest !== undefined &&
      match.runNumber < lowest &&
      !page.some((item) => item.runNumber === match.runNumber)
    );
  });
}

/**
 * Whether a completed Once Watch's match is its last check's: nothing
 * checks after a Once match, so it names one run, counted once, at the
 * saved check time with no failed check beside it, and the cursor that
 * check saved agrees with that run as with owed evidence
 * ({@link owedAgrees}). Only for a completed Watch: a live one edited from
 * Continuous to Once keeps checking past its settled match.
 */
function onceMatchIsFinal(
  batch: ActionsWorkflowBatch,
  progress: ActionsWorkflowProgress,
  cursor: GithubWorkflowCursor,
): boolean {
  const { runs } = batch.actionsWorkflow;
  if (
    batch.count !== 1 ||
    runs.length !== 1 ||
    batch.matchedAtMs !== progress.lastCheckedAtMs ||
    progress.failures !== undefined ||
    progress.checkError !== undefined
  )
    return false;
  const { runNumber, runId, attempt, conclusion } = runs[0]!;
  return owedAgrees([{ runNumber, runId, attempt, conclusion }], cursor);
}

/** One match of this kind, rebuilt exactly as a check writes it. */
type ActionsWorkflowBatch = WatchHistoryEntry & {
  actionsWorkflow: GithubActionsWorkflowEventRef;
};

/** A workflow Watch's whole saved progress, each field rebuilt. */
type ActionsWorkflowProgress = {
  cursor: GithubActionsWorkflowWatchCursor;
  actionsWorkflowSessionId: string;
  lastCheckedAtMs: number;
  checkError?: string;
  lastMatch?: ActionsWorkflowBatch;
  delivery?: WatchDelivery;
  failures?: number;
  deliveryRetryAtMs?: number;
  actionsWorkflowOwed?: GithubWorkflowCompletion[];
};

const PROGRESS_FIELDS = [
  "checkError",
  "lastMatch",
  "delivery",
  "failures",
  "deliveryRetryAtMs",
  "actionsWorkflowOwed",
] as const;

/**
 * The Watch states an owed match is saved in, as for an Actions run
 * Watch: a check writes it pending on an active Watch, a pause keeps it, a
 * delivery starts on an active one, and expiry turns a pending match
 * expired in the same write but leaves one already delivering to finish or
 * recover.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GithubActionsWorkflowWatchRecord["state"]>
  >
> = {
  pending: ["active", "paused"],
  delivering: ["active", "paused", "expired"],
};

/**
 * The reasons each delivery status of this kind is written with, as for
 * an Actions run Watch (`deliveryState`).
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
type SavedActionsWorkflowRow = Pick<
  GithubActionsWorkflowWatchRecord,
  "sessionId" | "state" | "definition"
> & { progress: unknown };

/**
 * A workflow Watch's saved state, the one check every consumer of it runs
 * first: a check, the scheduler's maintenance, a delivery and its recovery,
 * an update or resume approval, a retry hold and history. Its definition
 * ({@link savedActionsWorkflowDefinition}), its cursor and every other
 * progress field with exactly the type, range and known value this kind
 * writes: the session binding a create stamps, naming exactly the session
 * the row names; a check time on every write; a failed check's count and
 * fixed reason together. A match and its delivery status are written
 * together. An owed one lives beside exactly the evidence of its check
 * ({@link savedOwed}), which the cursor of that check agrees with
 * ({@link owedAgrees}): it counts all of them, or one on a Once Watch, names
 * exactly the runs the mode selects from them, was matched at exactly the
 * saved check time, never with a failed check's count or reason, and only on
 * a Watch in a state {@link OWED_ON} names. A settled one carries no
 * evidence and is checked by its own facts alone: its runs may be long gone
 * from the cursor, and its Watch's frequency may have changed since. A
 * completed Watch was a Once Watch whose match settled, and nothing
 * checked after it ({@link onceMatchIsFinal}). An expired status
 * lives only on the expired Watch, a retry deadline only with a match owed
 * or expired. `progress` for anything else: a damaged Watch is never read,
 * delivered, settled, edited by an agent or rewritten by any automatic
 * write. `batch` is the match still owed, `owed` its evidence.
 */
export function savedActionsWorkflowState(row: SavedActionsWorkflowRow):
  | {
      cursor: GithubActionsWorkflowWatchCursor;
      batch?: ActionsWorkflowBatch;
      owed?: GithubWorkflowCompletion[];
      progress: ActionsWorkflowProgress;
    }
  | { error: "progress" } {
  const { definition } = row;
  if (!savedActionsWorkflowDefinition(definition)) return { error: "progress" };
  const saved = record(row.progress);
  if (
    !saved ||
    !exactKeys(
      saved,
      ["cursor", "actionsWorkflowSessionId", "lastCheckedAtMs"],
      PROGRESS_FIELDS,
    ) ||
    // Never derived from the row: a missing, malformed or other session's
    // binding is damage, not a fresh start.
    typeof saved.actionsWorkflowSessionId !== "string" ||
    saved.actionsWorkflowSessionId === "" ||
    saved.actionsWorkflowSessionId !== row.sessionId
  )
    return { error: "progress" };
  const { actionsWorkflowSessionId } = saved;
  const cursor = savedActionsWorkflowCursor(saved.cursor);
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
  const progress: ActionsWorkflowProgress = {
    cursor,
    actionsWorkflowSessionId,
    lastCheckedAtMs,
    ...(checkError === undefined ? {} : { checkError: checkError as string }),
    ...(savedFailures(failures) ? { failures } : {}),
    ...(deliveryRetryAtMs === undefined ? {} : { deliveryRetryAtMs }),
  };
  if (saved.lastMatch === undefined)
    return deliveryRetryAtMs === undefined &&
      saved.actionsWorkflowOwed === undefined &&
      row.state !== "completed"
      ? { cursor, progress }
      : { error: "progress" };
  const delivery = savedDelivery(saved.delivery);
  if (!delivery || !savedDetail(delivery)) return { error: "progress" };
  // A damaged batch is saved state, never an answer from GitHub: it fails
  // with the fixed unreadable text and claims nothing about the workflow.
  const batch = savedActionsWorkflowBatch(
    definition,
    saved.lastMatch,
    "pending",
  );
  if (!batch) return { error: "progress" };
  const owedOn =
    delivery.state === "pending" || delivery.state === "delivering"
      ? OWED_ON[delivery.state]
      : undefined;
  let owed: GithubWorkflowCompletion[] | undefined;
  if (owedOn) {
    const { event } = definition.source;
    owed = savedOwed(saved.actionsWorkflowOwed, event);
    if (
      !owed ||
      !owedOn.includes(row.state) ||
      failures !== undefined ||
      checkError !== undefined ||
      // Written in one instant with its check, and nothing checks again
      // while it is owed.
      lastCheckedAtMs !== batch.matchedAtMs ||
      !owedAgrees(owed, cursor.actionsWorkflow)
    )
      return { error: "progress" };
    // The count, mode and named runs are exactly what the mode selects from
    // the evidence: a pending frequency edit is refused meanwhile.
    const selection = selectGithubWorkflowMatches(owed, definition.frequency);
    if (
      !selection ||
      batch.count !== selection.count ||
      !isDeepStrictEqual(batch.actionsWorkflow.runs, selection.runs)
    )
      return { error: "progress" };
    progress.actionsWorkflowOwed = owed;
  } else {
    if (saved.actionsWorkflowOwed !== undefined) return { error: "progress" };
    // A settled delivery ends a Once Watch; a Continuous one goes on, and
    // may be edited to Once afterwards, so a live Watch of either frequency
    // may show one. Only a Once Watch completes, and never by expiry.
    if (
      row.state === "completed" &&
      (definition.frequency !== "once" ||
        delivery.state === "expired" ||
        !onceMatchIsFinal(batch, progress, cursor.actionsWorkflow))
    )
      return { error: "progress" };
  }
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
  return owed ? { cursor, batch, owed, progress } : { cursor, progress };
}

/**
 * Whether a workflow Watch's raw progress claims a match is owed, read
 * without trusting any of it: an owed Watch is never polled, even when its
 * claim is too damaged to deliver ({@link savedActionsWorkflowState}).
 */
export function actionsWorkflowClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * The progress a summary, list or `watch_read` shows for a workflow Watch,
 * damaged or not, never a stored object, a pin, the cursor or the owed
 * evidence. A whole saved state shows its check time, reason, match and
 * status. A damaged one claims nothing current: no check time, match or
 * outcome, only the fixed reason its checks and delivery refuse it with as
 * its check error, and, while its status still claims a match is owed, that
 * status with the same reason, so the blocked match stays visible.
 */
export function publicActionsWorkflowProgress(
  row: SavedActionsWorkflowRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery"
> {
  const state = savedActionsWorkflowState(row);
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
    lastCheckedAtMs,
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
 * The source a summary, detail, tool read or approval card shows for a
 * workflow Watch, rebuilt from scalars: the repository and file each only
 * as a create writes them, otherwise `""`, which names and links nothing;
 * a damaged event shows as `failures`, the narrower choice. Never a stored
 * object, a pin or a coerced value.
 */
export function publicActionsWorkflowSource(
  source: unknown,
): GithubActionsWorkflowWatchSource {
  const saved = record(source);
  return {
    kind: "githubActionsWorkflow",
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    workflowFile: isGithubActionsWorkflowFile(saved?.workflowFile)
      ? saved.workflowFile
      : "",
    event: isGithubActionsWorkflowEvent(saved?.event)
      ? saved.event
      : "failures",
  };
}

/** The settings a summary, detail, tool read or card shows: stored scalars. */
export function publicActionsWorkflowSettings(
  definition: Parameters<typeof publicThreadReplySettings>[0],
): ReturnType<typeof publicThreadReplySettings> {
  return publicThreadReplySettings(definition);
}

/**
 * A saved workflow batch exactly as a check writes it, rebuilt from its
 * checked facts: the keys `id`, `count`, `matchedAtMs` and
 * `actionsWorkflow` and no other (so no other ref kind), a generated batch
 * ID, a time a `Date` can show, and a ref of exactly this Watch's
 * repository, file and event as `githubActionsWorkflowMatchRef` accepts it.
 * A `pending` batch is the raw saved match, owed or not; a `history` entry
 * may also carry its delivery outcome, rebuilt with only a fixed detail
 * ({@link issueStatus}), or dropped alone when malformed. Never compared
 * with today's cursor or frequency: the saved state adds those checks for
 * an owed match, and history outlives both.
 */
export function savedActionsWorkflowBatch(
  definition: unknown,
  value: unknown,
  kind: "pending" | "history",
): ActionsWorkflowBatch | undefined {
  const source = record(record(definition)?.source);
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no run: its refs would name nothing real.
    !savedSource(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "actionsWorkflow"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  if (typeof id !== "string" || !BATCH_ID.test(id) || !savedMs(matchedAtMs))
    return;
  const ref = githubActionsWorkflowMatchRef(batch);
  if (
    !ref ||
    typeof count !== "number" ||
    ref.repo !== source!.repo ||
    ref.workflowFile !== source!.workflowFile ||
    ref.event !== source!.event
  )
    return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count,
    matchedAtMs,
    actionsWorkflow: ref,
    ...(delivery ? { delivery: issueStatus(delivery) } : {}),
  };
}

/** The private pins a proven scan names: exactly four IDs, a fresh object. */
export function githubWorkflowPinsOf(
  pins: GithubWorkflowPins,
): GithubWorkflowPins {
  return {
    repositoryId: pins.repositoryId,
    repositoryNodeId: pins.repositoryNodeId,
    workflowId: pins.workflowId,
    workflowNodeId: pins.workflowNodeId,
  };
}

/**
 * What a check writes for one Watch whose judgement of a scan advanced
 * (`advanceGithubWorkflowCursor`): the next cursor and, when the filter
 * matched any completion, the match its frequency owes
 * (`selectGithubWorkflowMatches`) with every matching completion as its
 * evidence, in descending run number. Completions the filter rejects were
 * consumed by the cursor alone.
 */
export function githubActionsWorkflowObservation(
  source: Pick<
    GithubActionsWorkflowWatchSource,
    "repo" | "workflowFile" | "event"
  >,
  frequency: WatchSummary["frequency"],
  step: Extract<GithubWorkflowStep, { kind: "advanced" }>,
): {
  cursor: GithubActionsWorkflowWatchCursor;
  match?: { actionsWorkflow: GithubActionsWorkflowEventRef; count: number };
  owed?: GithubWorkflowCompletion[];
} {
  const cursor = { actionsWorkflow: step.cursor };
  const selection = selectGithubWorkflowMatches(step.matches, frequency);
  if (!selection) return { cursor };
  const owed = [...step.matches]
    .sort((a, b) => b.runNumber - a.runNumber)
    .map((match) => ({ ...match }));
  return {
    cursor,
    match: {
      count: selection.count,
      actionsWorkflow: {
        kind: "githubActionsWorkflow",
        repo: source.repo,
        workflowFile: source.workflowFile,
        event: source.event,
        runs: selection.runs,
      },
    },
    owed,
  };
}

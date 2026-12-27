/**
 * The saved state of a Gmail thread reply Watch (`docs/watches.md`). Pure:
 * the checks of saved definitions, cursors, owed evidence and batches here
 * are the only way a check, a delivery, an approval or a summary reads them,
 * and {@link gmailObservation} turns one proven thread read into what a
 * check writes. The reads and commits live in `watchGmailPolling.ts`,
 * `watchCommands.ts` and `watchDelivery.ts`.
 *
 * The cursor is the union of every message ID the Watch has seen in its
 * thread, excluded and nonmatching ones included, at most
 * {@link GMAIL_WATCH_SEEN_MAX} over its life. A match owes one check's new
 * qualifying IDs; while it is owed the Watch keeps them privately
 * (`gmailOwed`) with the facts the match was made under, so a delivery can
 * prove the batch it offers is exactly the one the check wrote. Nothing
 * checks the thread again until it settles, and settling drops that
 * evidence, never the cursor.
 */
import {
  GMAIL_WATCH_SEEN_MAX,
  gmailThreadMatchRef,
  isGmailThreadId,
  type GmailThreadReplyEventRef,
  type GmailThreadReplyWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GmailThreadReplyWatchCursor,
  GmailThreadReplyWatchRecord,
  GmailWatchOwed,
} from "../db/watchStore.ts";
import {
  isGmailWatchBinding,
  isGmailWatchId,
  isGmailWatchSender,
  sameGmailWatchBinding,
  type GmailWatchBinding,
  type GmailWatchFailure,
  type GmailWatchMessage,
} from "../gmailWatchContract.ts";
import { GmailWatchError } from "../gmailWatchRead.ts";
import {
  isWatchDeliveryReason,
  WATCH_DELIVERY_REASONS,
} from "./watchDeliveryReasons.ts";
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

/** Fixed texts a Gmail Watch shows that no read failure carries. */
export const GMAIL_WATCH_TEXTS = {
  progress: "This Watch's saved progress can't be read. Create a new Watch.",
  overflow:
    "This thread has had more than 1,000 messages for this Watch. Create a new Watch to keep watching it.",
} as const;

/** Every read failure, listed so a new code can't be left out. */
const FAILURES: Record<GmailWatchFailure, true> = {
  disabled: true,
  not_allowed: true,
  not_connected: true,
  identity_changed: true,
  invalid: true,
  not_found: true,
  scope: true,
  rejected: true,
  busy: true,
  rate_limited: true,
  invalid_answer: true,
  too_large: true,
  timeout: true,
  cancelled: true,
  unsupported: true,
  unavailable: true,
};

const TEXTS: ReadonlySet<string> = new Set([
  ...Object.values(GMAIL_WATCH_TEXTS),
  ...(Object.keys(FAILURES) as GmailWatchFailure[]).map(
    (code) => new GmailWatchError(code).message,
  ),
]);

/** Whether `text` is one of the fixed texts a Gmail Watch writes. */
export function isGmailWatchText(text: unknown): text is string {
  return typeof text === "string" && TEXTS.has(text);
}

/** Its own source, exactly as a create writes it. */
function savedSource(source: unknown): source is GmailThreadReplyWatchSource {
  const saved = record(source);
  return (
    !!saved &&
    exactKeys(saved, ["kind", "threadId"], ["senderEmail"]) &&
    saved.kind === "gmailThreadReply" &&
    isGmailWatchId(saved.threadId) &&
    (saved.senderEmail === undefined || isGmailWatchSender(saved.senderEmail))
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (thread and optional sender), the private account binding a read proved
 * and the settings a create or edit writes. Without its binding a read
 * would be unbound, so a damaged Watch fails alone and never adopts the
 * account of today.
 */
function savedGmailDefinition(definition: unknown): boolean {
  const saved = record(definition);
  return (
    !!saved &&
    exactKeys(
      saved,
      ["name", "source", "reaction", "frequency", "authority"],
      ["expiresAtMs"],
    ) &&
    savedSource(saved.source) &&
    isGmailWatchBinding(saved.authority) &&
    savedSettings(saved)
  );
}

/** Strictly ascending valid IDs, one to {@link GMAIL_WATCH_SEEN_MAX} of them. */
function sortedIds(value: unknown): string[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > GMAIL_WATCH_SEEN_MAX
  )
    return;
  const ids: string[] = [];
  for (const id of value as unknown[]) {
    if (!isGmailWatchId(id) || (ids.length > 0 && ids.at(-1)! >= id)) return;
    ids.push(id);
  }
  return ids;
}

/**
 * The saved cursor in exactly the shape a check or create writes: its own
 * `gmailSeen` marker holding strictly ascending distinct IDs, at most
 * {@link GMAIL_WATCH_SEEN_MAX} and never none: a thread read without a
 * message is refused, so an empty set is a lost one, and the next check
 * would count every old message as new.
 */
function savedGmailCursor(
  cursor: unknown,
): GmailThreadReplyWatchCursor | undefined {
  const saved = record(cursor);
  if (!saved || !exactKeys(saved, ["gmailSeen"])) return;
  const ids = sortedIds(saved.gmailSeen);
  return ids ? { gmailSeen: ids } : undefined;
}

/** The count a match of `ids` owes at `frequency`. */
function gmailCount(
  ids: readonly string[],
  frequency: WatchSummary["frequency"],
): number {
  return frequency === "once" ? 1 : ids.length;
}

/**
 * The owed evidence in exactly the shape a check writes, agreeing with
 * every fact the match was made under: its batch, check time and count,
 * the new qualifying IDs (each in the cursor, and never all of it: the
 * baseline's were there before them), the thread, the filter, the
 * frequency, the account and the target session. A same-ID replacement of
 * any of them is damage.
 */
function savedOwed(
  value: unknown,
  row: SavedGmailRow,
  batch: GmailBatch,
  cursor: GmailThreadReplyWatchCursor,
): GmailWatchOwed | undefined {
  const saved = record(value);
  const definition = row.definition;
  if (
    !saved ||
    !exactKeys(
      saved,
      [
        "batchId",
        "matchedAtMs",
        "count",
        "ids",
        "threadId",
        "frequency",
        "binding",
        "sessionId",
      ],
      ["senderEmail"],
    )
  )
    return;
  const ids = sortedIds(saved.ids);
  const seen = new Set(cursor.gmailSeen);
  const { source, frequency, authority } = definition;
  if (
    !ids ||
    !ids.every((id) => seen.has(id)) ||
    seen.size <= ids.length ||
    saved.batchId !== batch.id ||
    saved.matchedAtMs !== batch.matchedAtMs ||
    saved.count !== batch.count ||
    saved.count !== gmailCount(ids, frequency) ||
    saved.threadId !== source.threadId ||
    saved.threadId !== batch.gmailThread.threadId ||
    saved.senderEmail !== source.senderEmail ||
    saved.frequency !== frequency ||
    !isGmailWatchBinding(saved.binding) ||
    !sameGmailWatchBinding(saved.binding, authority) ||
    saved.sessionId !== row.sessionId
  )
    return;
  return {
    batchId: batch.id,
    matchedAtMs: batch.matchedAtMs,
    count: batch.count,
    ids,
    threadId: source.threadId,
    ...(source.senderEmail === undefined
      ? {}
      : { senderEmail: source.senderEmail }),
    frequency,
    binding: { mode: authority.mode, digest: authority.digest },
    sessionId: row.sessionId,
  };
}

/** One match of this kind, rebuilt exactly as a check writes it. */
export type GmailBatch = WatchHistoryEntry & {
  gmailThread: GmailThreadReplyEventRef;
};

/** A Gmail Watch's whole saved progress, each field rebuilt. */
type GmailProgress = {
  cursor: GmailThreadReplyWatchCursor;
  gmailSessionId: string;
  lastCheckedAtMs: number;
  checkError?: string;
  lastMatch?: GmailBatch;
  delivery?: WatchDelivery;
  failures?: number;
  deliveryRetryAtMs?: number;
  gmailOwed?: GmailWatchOwed;
};

const PROGRESS_FIELDS = [
  "checkError",
  "lastMatch",
  "delivery",
  "failures",
  "deliveryRetryAtMs",
  "gmailOwed",
] as const;

/**
 * The Watch states an owed match is saved in: a check writes it pending on
 * an active Watch, a pause keeps it, a delivery starts on an active one,
 * and expiry turns a pending match expired in the same write but leaves one
 * already delivering to finish or recover.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GmailThreadReplyWatchRecord["state"]>
  >
> = {
  pending: ["active", "paused"],
  delivering: ["active", "paused", "expired"],
};

/** The reasons each delivery status of this kind is written with. */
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
    ? isGmailWatchText(detail) ||
        detail === WATCH_DELIVERY_REASONS.targetUnavailable ||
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

/** A delivery status with only a fixed detail, as history keeps it. */
export function gmailStatus(delivery: WatchDelivery): WatchDelivery {
  const { detail, ...status } = delivery;
  return isGmailWatchText(detail) || isWatchDeliveryReason(detail)
    ? { ...status, detail }
    : status;
}

/** A restored row as read, its progress not even known to be an object. */
type SavedGmailRow = Pick<
  GmailThreadReplyWatchRecord,
  "sessionId" | "state" | "definition"
> & { progress: unknown };

/**
 * A Gmail Watch's saved state, the one check every consumer of it runs
 * first: a check, the scheduler's maintenance, a delivery and its recovery,
 * an update or resume approval, a retry hold and history. Its definition
 * ({@link savedGmailDefinition}), its cursor and every other progress field
 * with exactly the type, range and known value this kind writes: the
 * session binding a create stamps, naming exactly the session the row
 * names; a check time on every write; a failed check's count and fixed
 * reason together. A match and its delivery status are written together.
 * An owed one lives beside exactly its evidence ({@link savedOwed}), was
 * matched at the saved check time with no failed check beside it, and only
 * on a Watch in a state {@link OWED_ON} names. A settled one carries no
 * evidence, but its messages were all new to a set that already held some,
 * so the cursor holds more than it counts. A completed Watch was a Once Watch whose match settled with
 * nothing checked after it. `progress` for anything else: a damaged Watch is
 * never read, delivered, settled, edited or rewritten by an automatic write.
 */
export function savedGmailState(row: SavedGmailRow):
  | {
      cursor: GmailThreadReplyWatchCursor;
      batch?: GmailBatch;
      owed?: GmailWatchOwed;
      progress: GmailProgress;
    }
  | { error: "progress" } {
  const { definition } = row;
  if (!savedGmailDefinition(definition)) return { error: "progress" };
  const saved = record(row.progress);
  if (
    !saved ||
    !exactKeys(
      saved,
      ["cursor", "gmailSessionId", "lastCheckedAtMs"],
      PROGRESS_FIELDS,
    ) ||
    // Never derived from the row: a missing, malformed or other session's
    // binding is damage, not a fresh start.
    typeof saved.gmailSessionId !== "string" ||
    saved.gmailSessionId === "" ||
    saved.gmailSessionId !== row.sessionId
  )
    return { error: "progress" };
  const { gmailSessionId } = saved;
  const cursor = savedGmailCursor(saved.cursor);
  const { lastCheckedAtMs, checkError, failures, deliveryRetryAtMs } = saved;
  if (
    !cursor ||
    !savedMs(lastCheckedAtMs) ||
    (checkError !== undefined && !isGmailWatchText(checkError)) ||
    (failures !== undefined && !savedFailures(failures)) ||
    (failures === undefined) !== (checkError === undefined) ||
    (deliveryRetryAtMs !== undefined && !savedMs(deliveryRetryAtMs)) ||
    (saved.lastMatch === undefined) !== (saved.delivery === undefined)
  )
    return { error: "progress" };
  const progress: GmailProgress = {
    cursor,
    gmailSessionId,
    lastCheckedAtMs,
    ...(checkError === undefined ? {} : { checkError: checkError as string }),
    ...(savedFailures(failures) ? { failures } : {}),
    ...(deliveryRetryAtMs === undefined ? {} : { deliveryRetryAtMs }),
  };
  if (saved.lastMatch === undefined)
    return deliveryRetryAtMs === undefined &&
      saved.gmailOwed === undefined &&
      row.state !== "completed"
      ? { cursor, progress }
      : { error: "progress" };
  const delivery = savedDelivery(saved.delivery);
  if (!delivery || !savedDetail(delivery)) return { error: "progress" };
  const batch = savedGmailBatch(definition, saved.lastMatch, "pending");
  if (!batch) return { error: "progress" };
  const owedOn =
    delivery.state === "pending" || delivery.state === "delivering"
      ? OWED_ON[delivery.state]
      : undefined;
  let owed: GmailWatchOwed | undefined;
  if (owedOn) {
    owed = savedOwed(saved.gmailOwed, row, batch, cursor);
    if (
      !owed ||
      !owedOn.includes(row.state) ||
      failures !== undefined ||
      checkError !== undefined ||
      // Written in one instant with its check, and nothing checks again
      // while it is owed.
      lastCheckedAtMs !== batch.matchedAtMs
    )
      return { error: "progress" };
    progress.gmailOwed = owed;
  } else {
    if (saved.gmailOwed !== undefined || cursor.gmailSeen.length <= batch.count)
      return { error: "progress" };
    // A settled delivery ends a Once Watch; a Continuous one goes on, and
    // may be edited to Once afterwards. Only a Once Watch completes, never
    // by expiry, and nothing checks after its match.
    if (
      row.state === "completed" &&
      (definition.frequency !== "once" ||
        delivery.state === "expired" ||
        batch.count !== 1 ||
        batch.matchedAtMs !== lastCheckedAtMs ||
        failures !== undefined)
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
 * Whether a Gmail Watch's raw progress claims a match is owed, read without
 * trusting any of it: an owed Watch is never polled, even when its claim is
 * too damaged to deliver ({@link savedGmailState}).
 */
export function gmailClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * The progress a summary, list or `watch_read` shows for a Gmail Watch,
 * damaged or not, never a stored object, the binding, the cursor or the
 * owed evidence. A damaged one claims nothing current: only the fixed
 * reason as its check error and, while its status still claims a match is
 * owed, that status with the same reason.
 */
export function publicGmailProgress(
  row: SavedGmailRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery"
> {
  const state = savedGmailState(row);
  if ("error" in state) {
    const damaged = GMAIL_WATCH_TEXTS.progress;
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
  const detail = delivery && gmailStatus(delivery).detail;
  return {
    lastCheckedAtMs,
    ...(checkError === undefined ? {} : { checkError }),
    ...(lastMatch
      ? {
          lastMatch: {
            id: lastMatch.id,
            count: lastMatch.count,
            matchedAtMs: lastMatch.matchedAtMs,
            gmailThread: { ...lastMatch.gmailThread },
          },
        }
      : {}),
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
 * The source a summary, detail, tool read or approval card shows: the
 * thread only as a create writes it, otherwise `""`, and the sender only
 * when it is a canonical address and `withSender` (an authorized detail or
 * exact approval settings). Never a stored object or a coerced value.
 */
export function publicGmailSource(
  source: unknown,
  withSender: boolean,
): GmailThreadReplyWatchSource {
  const saved = record(source);
  const sender = saved?.senderEmail;
  return {
    kind: "gmailThreadReply",
    threadId: isGmailThreadId(saved?.threadId) ? saved.threadId : "",
    ...(withSender && isGmailWatchSender(sender)
      ? { senderEmail: sender }
      : {}),
  };
}

/** The settings a summary, detail, tool read or card shows: stored scalars. */
export function publicGmailSettings(
  definition: Parameters<typeof publicThreadReplySettings>[0],
): ReturnType<typeof publicThreadReplySettings> {
  return publicThreadReplySettings(definition);
}

/**
 * A saved Gmail batch exactly as a check writes it: the keys `id`, `count`,
 * `matchedAtMs` and `gmailThread` and no other, a generated batch ID, a
 * time a `Date` can show, and a ref of exactly this Watch's thread as
 * `gmailThreadMatchRef` accepts it. A `history` entry may also carry its
 * delivery outcome, rebuilt with only a fixed detail ({@link gmailStatus}).
 */
export function savedGmailBatch(
  definition: unknown,
  value: unknown,
  kind: "pending" | "history",
): GmailBatch | undefined {
  const source = record(record(definition)?.source);
  const batch = record(value);
  if (
    !batch ||
    !savedSource(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "gmailThread"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  if (typeof id !== "string" || !BATCH_ID.test(id) || !savedMs(matchedAtMs))
    return;
  const ref = gmailThreadMatchRef(batch);
  if (!ref || typeof count !== "number" || ref.threadId !== source.threadId)
    return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count,
    matchedAtMs,
    gmailThread: ref,
    ...(delivery ? { delivery: gmailStatus(delivery) } : {}),
  };
}

/** A proven binding as a fresh object with exactly its two fields. */
export function gmailBindingOf(binding: GmailWatchBinding): GmailWatchBinding {
  return { mode: binding.mode, digest: binding.digest };
}

/**
 * The cursor a create writes from its silent baseline: every visible ID,
 * excluded ones included, ascending. `overflow` when the thread already
 * holds more than {@link GMAIL_WATCH_SEEN_MAX}. An answer without a message
 * is no thread read and never a baseline.
 */
export function gmailBaseline(
  messages: readonly GmailWatchMessage[],
): GmailThreadReplyWatchCursor | "overflow" {
  const ids = [...new Set(messages.map((message) => message.id))].sort();
  if (ids.length === 0) throw new GmailWatchError("invalid_answer");
  return ids.length > GMAIL_WATCH_SEEN_MAX ? "overflow" : { gmailSeen: ids };
}

/**
 * What a check writes for one Watch from one proven thread read: the union
 * of its cursor and every visible ID, and, when any ID it had not seen
 * qualifies, the new qualifying IDs ascending with the count `frequency`
 * owes. A message seen before never counts again, whatever its labels are
 * now; a removed one simply stays in the cursor. `overflow` when the union
 * would exceed {@link GMAIL_WATCH_SEEN_MAX}: nothing is written but the
 * failure, and the old cursor stays.
 */
export function gmailObservation(
  cursor: GmailThreadReplyWatchCursor,
  messages: readonly GmailWatchMessage[],
  frequency: WatchSummary["frequency"],
):
  | {
      cursor: GmailThreadReplyWatchCursor;
      match?: { ids: string[]; count: number };
    }
  | "overflow" {
  const seen = new Set(cursor.gmailSeen);
  const fresh = new Set<string>();
  const qualifying = new Set<string>();
  for (const message of messages) {
    if (seen.has(message.id)) continue;
    fresh.add(message.id);
    if (message.qualifies) qualifying.add(message.id);
  }
  if (seen.size + fresh.size > GMAIL_WATCH_SEEN_MAX) return "overflow";
  const next = { gmailSeen: [...seen, ...fresh].sort() };
  if (qualifying.size === 0) return { cursor: next };
  const ids = [...qualifying].sort();
  return { cursor: next, match: { ids, count: gmailCount(ids, frequency) } };
}

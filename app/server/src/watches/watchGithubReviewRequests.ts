/**
 * The match rule of a GitHub review request Watch (`docs/watches.md`). Pure:
 * a step compares the review requests that count for this Watch in one
 * whole scan of its repository's open pull requests
 * (`githubReviewRequestEvidence.ts`) with the Watch's own saved set of the
 * requests that counted at its last successful check, and returns the next
 * set, a match, or the fixed error that fails only this Watch. The checks of
 * saved definitions, cursors and batches here are the only way a check, a
 * delivery, an approval or a summary reads them. The reads and commits live
 * in `watchGithubPolling.ts`, `watchCommands.ts` and `watchDelivery.ts`.
 *
 * Unlike a comment Watch's ever-growing seen set, this set is replaced by
 * every whole scan, even an empty one: a request that stops counting
 * (cleared, answered, its pull request closed, a team left) leaves it
 * silently, and counts again if a later check sees it back. Nothing is
 * claimed about requests that come and go between two successful checks.
 */
import { isDeepStrictEqual } from "node:util";
import {
  GITHUB_REVIEW_REQUEST_NUMBERS_MAX,
  GITHUB_REVIEW_REQUEST_RECIPIENTS,
  githubReviewRequestMatchRef,
  githubWatchRepo,
  isGithubIssueWatchNumber,
  type GithubReviewRequestEventRef,
  type GithubReviewRequestRecipient,
  type GithubReviewRequestWatchSource,
  type WatchDelivery,
  type WatchHistoryEntry,
  type WatchSummary,
} from "@assistant/shared/watches";
import type {
  GithubReviewRequestWatchCursor,
  GithubReviewRequestWatchDefinition,
  GithubReviewRequestWatchRecord,
} from "../db/watchStore.ts";
import {
  githubReviewRequestMatches,
  type GithubReviewRequestScan,
  type GithubTeamMembership,
} from "../githubReviewRequestEvidence.ts";
import { isGithubThreadId } from "../githubThreadResolutionEvidence.ts";
import {
  isWatchGithubBinding,
  isWatchGithubText,
  WatchGithubError,
} from "./watchGithub.ts";
import { issueStatus } from "./watchGithubIssueState.ts";
import {
  BATCH_ID,
  exactKeys,
  record,
  savedDelivery,
  savedMs,
} from "./watchGithubReviews.ts";
import { savedSettings } from "./watchGithubThreadReplies.ts";

/** The most request IDs one Watch's set holds at once. */
const TRACKED_MAX = 1_000;

function savedRecipient(value: unknown): value is GithubReviewRequestRecipient {
  return GITHUB_REVIEW_REQUEST_RECIPIENTS.includes(
    value as GithubReviewRequestRecipient,
  );
}

/** Its own source, exactly as a create writes it. */
function savedSource(source: unknown): boolean {
  const saved = record(source);
  const start = record(saved?.start);
  return (
    !!saved &&
    exactKeys(saved, ["kind", "repo", "recipient", "start"]) &&
    saved.kind === "githubReviewRequest" &&
    githubWatchRepo(saved.repo) !== undefined &&
    savedRecipient(saved.recipient) &&
    !!start &&
    exactKeys(start, ["kind"]) &&
    start.kind === "includeCurrent"
  );
}

/**
 * A restored definition carries exactly what a create writes: the source
 * (repository, recipient and the one start), a proven account binding, the
 * repository's node ID and the settings a create or edit writes. Checked
 * before a Watch is grouped, read, delivered, approved or resumed: without
 * its pins a read would be unbound, so a damaged Watch fails alone and never
 * adopts the account or repository of today.
 */
function savedReviewRequestDefinition(definition: unknown): boolean {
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
        "repositoryNodeId",
      ],
      ["expiresAtMs"],
    ) &&
    savedSource(saved.source) &&
    isWatchGithubBinding(saved.authority) &&
    isGithubThreadId(saved.repositoryNodeId) &&
    savedSettings(saved)
  );
}

/** Code unit order, the order the provider sorts request IDs in. */
const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/**
 * The saved cursor in exactly the shape a check or create writes: its own
 * `reviewRequests` marker, pull requests strictly ascending by number, each
 * with one or more request node IDs strictly ascending, no ID twice in the
 * whole set and at most 1,000 in all. Anything else, another kind's cursor
 * included, is corrupt and never read as empty.
 */
function savedReviewRequestCursor(
  cursor: unknown,
): GithubReviewRequestWatchCursor | undefined {
  const saved = record(cursor);
  if (
    !saved ||
    !exactKeys(saved, ["reviewRequests"]) ||
    !Array.isArray(saved.reviewRequests)
  )
    return;
  const pulls: GithubReviewRequestWatchCursor["reviewRequests"] = [];
  const seen = new Set<string>();
  for (const value of saved.reviewRequests as unknown[]) {
    const pull = record(value);
    if (
      !pull ||
      !exactKeys(pull, ["number", "requestIds"]) ||
      !isGithubIssueWatchNumber(pull.number) ||
      (pulls.length > 0 && pulls.at(-1)!.number >= pull.number) ||
      !Array.isArray(pull.requestIds) ||
      pull.requestIds.length === 0
    )
      return;
    const ids: string[] = [];
    for (const id of pull.requestIds as unknown[]) {
      if (
        !isGithubThreadId(id) ||
        seen.has(id) ||
        (ids.length > 0 && byCodeUnit(ids.at(-1)!, id) >= 0)
      )
        return;
      seen.add(id);
      ids.push(id);
    }
    if (seen.size > TRACKED_MAX) return;
    pulls.push({ number: pull.number, requestIds: ids });
  }
  return { reviewRequests: pulls };
}

/** One match of this kind, rebuilt exactly as a check writes it. */
type ReviewRequestBatch = WatchHistoryEntry & {
  reviewRequests: GithubReviewRequestEventRef;
};

/**
 * A review request Watch's whole saved progress, each field rebuilt only as
 * a create, a check, a delivery, an expiry or a toggle of this kind writes
 * it. It never ends by itself, so it has no end reason.
 */
type ReviewRequestProgress = {
  cursor: GithubReviewRequestWatchCursor;
  lastCheckedAtMs?: number;
  checkError?: string;
  lastMatch?: ReviewRequestBatch;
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
 * The Watch states an owed match is saved in, as for an issue Watch: a
 * check or create writes it pending on an active Watch, a pause keeps it, a
 * delivery starts on an active one, and expiry turns a pending match expired
 * in the same write but leaves one already delivering to finish or recover.
 */
const OWED_ON: Readonly<
  Record<
    "pending" | "delivering",
    ReadonlyArray<GithubReviewRequestWatchRecord["state"]>
  >
> = {
  pending: ["active", "paused"],
  delivering: ["active", "paused", "expired"],
};

function savedFailures(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= 7
  );
}

/** A restored row as read, its progress not even known to be an object. */
type SavedReviewRequestRow = Pick<
  GithubReviewRequestWatchRecord,
  "state" | "definition"
> & { progress: unknown };

/**
 * A review request Watch's saved state, the one check every consumer of it
 * runs first: a check, the scheduler's maintenance, a delivery and its
 * recovery, an update or resume approval, a retry hold and history. Its
 * definition ({@link savedReviewRequestDefinition}), its cursor, and every
 * other progress field with exactly the type, range and known value this
 * kind writes. A match and its delivery status are written together. An
 * owed match was written with the cursor and the check time beside it, which
 * no check replaces while it is owed, so it names only pull requests that
 * cursor holds and was matched at exactly that check time; one marked
 * current was written at creation, from an empty set, so it names every pull
 * request the cursor holds, or on a Once Watch the lowest. A settled one is
 * checked by its own facts alone, as its requests may be long gone, and a
 * delivery's own times may move on a retry. An owed match counts one on a
 * Once Watch, lives only on a Watch in a
 * state {@link OWED_ON} names and never with a failed check's count or
 * reason; an expired status only on the expired Watch; a retry deadline only
 * with a match owed or expired. `progress` for anything else, `evidence`
 * for a damaged or contradictory match. A damaged Watch is never read,
 * delivered, settled, edited by an agent or rewritten by any automatic
 * write. `batch` is the match still owed.
 */
export function savedReviewRequestState(row: SavedReviewRequestRow):
  | {
      cursor: GithubReviewRequestWatchCursor;
      batch?: ReviewRequestBatch;
      progress: ReviewRequestProgress;
    }
  | { error: "progress" | "evidence" } {
  const { definition } = row;
  if (!savedReviewRequestDefinition(definition)) return { error: "progress" };
  const saved = record(row.progress);
  if (!saved || !exactKeys(saved, ["cursor"], PROGRESS_FIELDS))
    return { error: "progress" };
  const cursor = savedReviewRequestCursor(saved.cursor);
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
  const progress: ReviewRequestProgress = {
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
  const batch = savedReviewRequestBatch(definition, saved.lastMatch, "pending");
  if (!batch) return { error: "evidence" };
  const owedOn =
    delivery.state === "pending" || delivery.state === "delivering"
      ? OWED_ON[delivery.state]
      : undefined;
  const owed = owedOn !== undefined;
  if (owed) {
    const numbers = cursor.reviewRequests.map((pull) => pull.number);
    const held = new Set(numbers);
    const { current, numbers: owedNumbers } = batch.reviewRequests;
    if (
      owedNumbers.some((number) => !held.has(number)) ||
      (definition.frequency === "once" && batch.count !== 1) ||
      // Both writers save the match and its check time in one instant, and
      // nothing checks again while it is owed.
      lastCheckedAtMs !== batch.matchedAtMs ||
      // A creation's set started empty: every pull request it holds is new,
      // so its match names all of them, or a Once one the lowest.
      (current &&
        !isDeepStrictEqual(
          owedNumbers,
          definition.frequency === "once" ? numbers.slice(0, 1) : numbers,
        ))
    )
      return { error: "evidence" };
    if (
      !owedOn.includes(row.state) ||
      failures !== undefined ||
      checkError !== undefined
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
  return owed ? { cursor, batch, progress } : { cursor, progress };
}

/**
 * Whether a review request Watch's raw progress claims a match is owed,
 * read without trusting any of it: an owed Watch is never polled, even when
 * its claim is too damaged to deliver ({@link savedReviewRequestState}).
 */
export function reviewRequestClaimsOwed(progress: unknown): boolean {
  const state = record(record(progress)?.delivery)?.state;
  return state === "pending" || state === "delivering";
}

/**
 * A check error as this kind shows it: exactly a fixed
 * {@link WatchGithubError} text, else the generic read failure, so a failed
 * check never looks healthy and restored text is never shown.
 */
function checkErrorText(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  return isWatchGithubText(value)
    ? value
    : new WatchGithubError("failed").message;
}

/**
 * The progress a summary, list or `watch_read` shows for a review request
 * Watch, damaged or not: each field rebuilt from its own checked scalar or
 * left out, never a stored object, and never the saved request set. A
 * damaged Watch shows the fixed reason its checks and delivery refuse it
 * with as its check error, and as the reason a still owed match waits when
 * that status is whole enough to show.
 */
export function publicReviewRequestProgress(
  row: SavedReviewRequestRow,
): Pick<
  WatchSummary,
  "lastCheckedAtMs" | "checkError" | "lastMatch" | "delivery"
> {
  const state = savedReviewRequestState(row);
  const saved = record(row.progress);
  const damaged =
    "error" in state ? new WatchGithubError(state.error).message : undefined;
  const lastCheckedAtMs = saved?.lastCheckedAtMs;
  const checkError = damaged ?? checkErrorText(saved?.checkError);
  const lastMatch = savedReviewRequestBatch(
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
 * The source a detail, tool read or approval card shows for a review
 * request Watch, rebuilt from scalars: the repository only as a create
 * writes it, otherwise `""`, which names and links nothing. A damaged
 * recipient shows as `me`, the narrowest choice, never as a broader one.
 * Never a stored object, a pin or a coerced value.
 */
export function publicReviewRequestSource(
  source: unknown,
): GithubReviewRequestWatchSource {
  const saved = record(source);
  return {
    kind: "githubReviewRequest",
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    recipient: savedRecipient(saved?.recipient) ? saved.recipient : "me",
    start: { kind: "includeCurrent" },
  };
}

/** The locator summaries and lists show: the repository alone. */
export function publicReviewRequestLocator(source: unknown): {
  kind: "githubReviewRequest";
  repo: string;
} {
  const { kind, repo } = publicReviewRequestSource(source);
  return { kind, repo };
}

/**
 * A saved review request batch exactly as a check or create writes it,
 * rebuilt from its checked facts: the keys `id`, `count`, `matchedAtMs` and
 * `reviewRequests` and no other (so no other ref kind), a generated batch
 * ID, a time a `Date` can show, and a ref of exactly this Watch's
 * repository and recipient as `githubReviewRequestMatchRef` accepts it. A
 * `pending` batch is the raw saved match, owed or not; a `history` entry may
 * also carry its delivery outcome, rebuilt with only a fixed detail
 * ({@link issueStatus}), or dropped alone when malformed. Never compared
 * with today's cursor or frequency: the saved state adds those checks for
 * an owed match, and history outlives both.
 */
export function savedReviewRequestBatch(
  definition: unknown,
  value: unknown,
  kind: "pending" | "history",
): ReviewRequestBatch | undefined {
  const source = record(record(definition)?.source);
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no pull request: its refs would name nothing real.
    !savedSource(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "reviewRequests"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  if (typeof id !== "string" || !BATCH_ID.test(id) || !savedMs(matchedAtMs))
    return;
  const ref = githubReviewRequestMatchRef(batch);
  if (
    !ref ||
    ref.repo !== source!.repo ||
    ref.recipient !== source!.recipient ||
    count !== ref.numbers.length
  )
    return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count: ref.numbers.length,
    matchedAtMs,
    reviewRequests: ref,
    ...(delivery ? { delivery: issueStatus(delivery) } : {}),
  };
}

/**
 * The review requests of a whole scan that count for `recipient`, matched
 * by the proven account ID and, for a choice including teams, the proven
 * membership (`githubReviewRequestMatches`). A team choice without a
 * membership, or on a scan read without Team fields, throws; Me never
 * needs one.
 */
export function reviewRequestMatchesFor(
  scan: GithubReviewRequestScan,
  recipient: GithubReviewRequestRecipient,
  accountId: number,
  membership?: GithubTeamMembership,
): ReadonlyArray<{ number: number; requestIds: readonly string[] }> {
  if (recipient === "me")
    return githubReviewRequestMatches(scan, { recipient, accountId });
  if (!membership)
    throw new TypeError("A team review request choice needs its membership.");
  return githubReviewRequestMatches(scan, { recipient, accountId, membership });
}

/** One step: the next set with an optional match, or this Watch's error. */
type ReviewRequestStep =
  | {
      cursor: GithubReviewRequestWatchCursor;
      match?: { reviewRequests: GithubReviewRequestEventRef; count: number };
    }
  | { error: "progress" | "reviewRequestTracked" | "reviewRequestEvidence" };

/**
 * Compare the requests that count in one whole scan with the set the last
 * successful check (or the create) saved. A request ID that set lacks
 * matches, on whatever pull request, even beside another still pending;
 * several on one pull request make one. The whole scan replaces the set,
 * even when nothing counts now, so a request seen gone counts again when it
 * returns. A saved request the scan answered with a hidden reviewer
 * (`hidden`: its ID and pull request number) on the same pull request
 * stays in the set without counting; on another pull request it fails this
 * Watch (`reviewRequestEvidence`), set kept. A Continuous match names every
 * such pull request, ascending; a Once match the lowest. More than 1,000
 * request IDs in the next set, kept ones included, fail this Watch with
 * its set kept. `current` marks a creation's match.
 */
export function githubReviewRequestStep(
  definition: Pick<GithubReviewRequestWatchDefinition, "source" | "frequency">,
  saved: unknown,
  matches: ReadonlyArray<{ number: number; requestIds: readonly string[] }>,
  current = false,
  hidden: ReadonlyMap<string, number> = new Map(),
): ReviewRequestStep {
  const cursor = savedReviewRequestCursor(saved);
  if (!cursor) return { error: "progress" };
  const merged = new Map<number, Set<string>>();
  for (const pull of matches) merged.set(pull.number, new Set(pull.requestIds));
  for (const pull of cursor.reviewRequests)
    for (const id of pull.requestIds) {
      const at = hidden.get(id);
      if (at === undefined) continue;
      if (at !== pull.number) return { error: "reviewRequestEvidence" };
      const ids = merged.get(at) ?? new Set<string>();
      ids.add(id);
      merged.set(at, ids);
    }
  const tracked = [...merged.values()].reduce(
    (total, ids) => total + ids.size,
    0,
  );
  if (tracked > TRACKED_MAX) return { error: "reviewRequestTracked" };
  const before = new Set(
    cursor.reviewRequests.flatMap((pull) =>
      pull.requestIds.map((id) => `${pull.number}\u0000${id}`),
    ),
  );
  const next: GithubReviewRequestWatchCursor = {
    reviewRequests: [...merged]
      .map(([number, ids]) => ({
        number,
        requestIds: [...ids].sort(byCodeUnit),
      }))
      .sort((a, b) => a.number - b.number),
  };
  // Never save what the next read would refuse.
  if (!savedReviewRequestCursor(next)) return { error: "progress" };
  const numbers = next.reviewRequests
    .filter((pull) =>
      pull.requestIds.some((id) => !before.has(`${pull.number}\u0000${id}`)),
    )
    .map((pull) => pull.number);
  if (!numbers.length) return { cursor: next };
  const named = (
    definition.frequency === "once" ? numbers.slice(0, 1) : numbers
  ).slice(0, GITHUB_REVIEW_REQUEST_NUMBERS_MAX);
  const { source } = definition;
  return {
    cursor: next,
    match: {
      count: named.length,
      reviewRequests: {
        kind: "githubReviewRequest",
        repo: source.repo,
        recipient: source.recipient,
        numbers: named,
        current,
      },
    },
  };
}

/**
 * The match rule of a GitHub review discussion Watch (`docs/watches.md`).
 * Pure: a step compares one complete inline review comment list
 * (`githubReviewCommentEvidence.ts`) with the Watch's own saved set of
 * direct reply IDs to its original comment and returns the next set, a
 * match, or the fixed error that fails only this Watch. The checks of saved
 * cursors and refs here are the only way a check, a delivery or a summary
 * reads them. The reads and commits live in `watchGithubPolling.ts`,
 * `watchCommands.ts` and `watchDelivery.ts`.
 */
import {
  githubWatchRepo,
  isGithubThreadPullNumber,
  isGithubWatchNumber,
  type GithubReviewThreadReplyEventRef,
  type GithubReviewThreadReplyWatchSource,
  type WatchHistoryEntry,
  type WatchMatchBatch,
  type WatchSummary,
  watchHasPendingMatch,
} from "@assistant/shared/watches";
import type {
  GithubThreadReplyWatchCursor,
  GithubThreadReplyWatchDefinition,
  GithubThreadReplyWatchRecord,
} from "../db/watchStore.ts";
import { isGithubNodeId } from "../githubPullRequestLifecycle.ts";
import type { GithubReviewComment } from "../githubReviewCommentEvidence.ts";
import {
  isWatchGithubBinding,
  type WatchGithubErrorKind,
} from "./watchGithub.ts";
import {
  BATCH_ID,
  exactKeys,
  record,
  savedDelivery,
  savedMs,
} from "./watchGithubReviews.ts";

/** The most direct reply IDs a Watch keeps: never evicted to fit. */
const MAX_REPLIES = 999;
/** The refs a Continuous batch keeps: its newest three. */
const BATCH_REFERENCES = 3;

/** The longest name and prompt a create or edit accepts (`watchTools.ts`). */
const MAX_NAME = 120;
const MAX_PROMPT = 8000;

function commentId(value: unknown): value is number {
  return isGithubWatchNumber(value);
}

/** A saved name exactly as `cleanName` writes it. */
function savedName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_NAME &&
    value === value.replace(/\s+/g, " ").trim()
  );
}

/** A saved prompt exactly as `cleanPrompt` writes it: inner whitespace kept. */
function savedPrompt(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_PROMPT &&
    value === value.trim()
  );
}

function savedFrequency(value: unknown): value is WatchSummary["frequency"] {
  return value === "once" || value === "continuous";
}

/** Its own locator fields, each only as a create writes it. */
function savedLocator(source: unknown): boolean {
  const saved = record(source);
  return (
    !!saved &&
    githubWatchRepo(saved.repo) !== undefined &&
    isGithubThreadPullNumber(saved.number) &&
    commentId(saved.rootCommentId)
  );
}

/**
 * The settings a create or edit writes: a cleaned name, a prompt reaction
 * with a cleaned, usable prompt, a frequency and an optional whole expiry.
 * The expiry's bounds belong to the create or edit that set it, never here.
 * Shared with the discussion resolution Watch, which saves the same ones.
 */
export function savedSettings(definition: Record<string, unknown>): boolean {
  const { name, reaction, frequency, expiresAtMs } = definition;
  const saved = record(reaction);
  return (
    savedName(name) &&
    !!saved &&
    exactKeys(saved, ["kind", "prompt"]) &&
    saved.kind === "promptSession" &&
    savedPrompt(saved.prompt) &&
    savedFrequency(frequency) &&
    (expiresAtMs === undefined || savedMs(expiresAtMs))
  );
}

/**
 * A restored definition carries exactly the source a create writes (its
 * pull request, original comment and start), a proven account binding, the
 * pull request's node ID and the settings a create or edit writes. Checked
 * before a Watch is grouped, read, delivered or resumed: without its pins a
 * read would be unbound, and without its settings a match has no prompt the
 * user configured, so a damaged Watch fails alone and never adopts the
 * account or pull request of today.
 */
export function savedThreadReplyDefinition(
  definition: GithubThreadReplyWatchDefinition,
): boolean {
  const saved = record(definition);
  if (!saved) return false;
  const { source, authority, pullRequestNodeId } = saved;
  const locator = record(source);
  const start = record(locator?.start);
  return (
    !!locator &&
    exactKeys(locator, ["kind", "repo", "number", "rootCommentId", "start"]) &&
    locator.kind === "githubReviewThreadReply" &&
    savedLocator(locator) &&
    !!start &&
    exactKeys(start, ["kind"]) &&
    start.kind === "now" &&
    isWatchGithubBinding(authority) &&
    isGithubNodeId(pullRequestNodeId) &&
    savedSettings(saved)
  );
}

/**
 * A review discussion Watch's saved state as a check, a delivery or an agent
 * resume reads it, before any read, ordering, admission lookup or turn: its
 * definition ({@link savedThreadReplyDefinition}), its cursor, a closing
 * state only with an owed match, and an owed match's raw batch exactly as a
 * check wrote it, with a generated ID, a count its saved set can hold, each
 * reply in that set and a Once batch of one. `progress` for a damaged
 * definition, cursor or a missing batch, `evidence` for a damaged batch.
 */
export function savedThreadReplyState(row: GithubThreadReplyWatchRecord):
  | {
      cursor: GithubThreadReplyWatchCursor;
      batch?: WatchHistoryEntry & {
        threadReplies: GithubReviewThreadReplyEventRef[];
      };
    }
  | { error: "progress" | "evidence" } {
  const { definition } = row;
  if (!savedThreadReplyDefinition(definition)) return { error: "progress" };
  const progress = record(row.progress);
  const cursor = savedThreadReplyCursor(definition.source, progress?.cursor);
  if (!progress || !cursor) return { error: "progress" };
  const owed = watchHasPendingMatch(progress as Pick<WatchSummary, "delivery">);
  if (!owed)
    return cursor.closing === undefined ? { cursor } : { error: "progress" };
  if (progress.lastMatch === undefined) return { error: "progress" };
  const batch = savedThreadReplyBatch(
    definition.source,
    progress.lastMatch,
    "pending",
  );
  if (
    !batch ||
    (definition.frequency === "once" && batch.count !== 1) ||
    batch.count > cursor.replies.length ||
    batch.threadReplies.some((ref) => !cursor.replies.includes(ref.replyId))
  )
    return { error: "evidence" };
  return { cursor, batch };
}

/**
 * The source a summary, detail, tool read or card shows for a review
 * discussion Watch, rebuilt from scalars: each locator field only as a
 * create writes it, otherwise empty (`""` or `0`), which names and links
 * nothing. Never a stored object, a foreign key or a coerced value.
 */
export function publicThreadReplySource(
  source: unknown,
): GithubReviewThreadReplyWatchSource {
  const saved = record(source);
  return {
    kind: "githubReviewThreadReply",
    repo: githubWatchRepo(saved?.repo) ? (saved!.repo as string) : "",
    number: isGithubThreadPullNumber(saved?.number) ? saved.number : 0,
    rootCommentId: commentId(saved?.rootCommentId) ? saved.rootCommentId : 0,
    start: { kind: "now" },
  };
}

/** That source without its start: the locator summaries and lists show. */
export function publicThreadReplyLocator(
  source: unknown,
): Omit<GithubReviewThreadReplyWatchSource, "start"> {
  const { start: _start, ...locator } = publicThreadReplySource(source);
  return locator;
}

/**
 * The settings those surfaces show for a review discussion Watch, rebuilt
 * from scalars: a damaged name or prompt is empty, a damaged frequency reads
 * as Once and a damaged expiry is left out. Such a Watch never checks or
 * delivers ({@link savedThreadReplyDefinition}), and no card edits it.
 * A discussion resolution Watch's settings are shown the same way.
 */
export function publicThreadReplySettings(
  definition: Pick<
    GithubThreadReplyWatchDefinition,
    "name" | "reaction" | "frequency" | "expiresAtMs"
  >,
): {
  name: string;
  prompt: string;
  frequency: WatchSummary["frequency"];
  expiresAtMs?: number;
} {
  const saved = record(definition) ?? {};
  const { name, reaction, frequency, expiresAtMs } = saved;
  const prompt = record(reaction)?.prompt;
  return {
    name: typeof name === "string" ? name : "",
    prompt: typeof prompt === "string" ? prompt : "",
    frequency: savedFrequency(frequency) ? frequency : "once",
    ...(savedMs(expiresAtMs) ? { expiresAtMs } : {}),
  };
}

/**
 * The saved cursor in exactly the shape a check writes: ascending unique
 * direct reply IDs, at most 999, none the original comment's, and a closing
 * state only with its owed match. Anything else is corrupt and never read
 * as empty.
 */
export function savedThreadReplyCursor(
  source: Pick<GithubReviewThreadReplyWatchSource, "rootCommentId">,
  cursor: unknown,
): GithubThreadReplyWatchCursor | undefined {
  const saved = record(cursor);
  if (!saved) return;
  const { replies, closing, ...rest } = saved;
  if (
    Object.keys(rest).length > 0 ||
    !Array.isArray(replies) ||
    replies.length > MAX_REPLIES ||
    (closing !== undefined && closing !== "merged" && closing !== "closed")
  )
    return;
  const ids: number[] = [];
  for (const id of replies as unknown[]) {
    if (
      !commentId(id) ||
      id === source.rootCommentId ||
      (ids.length > 0 && id <= ids.at(-1)!)
    )
      return;
    ids.push(id);
  }
  return closing === undefined ? { replies: ids } : { replies: ids, closing };
}

/** One step: the next cursor with an optional match, or this Watch's error. */
type ThreadReplyStep =
  | {
      cursor: GithubThreadReplyWatchCursor;
      match?: {
        threadReplies: GithubReviewThreadReplyEventRef[];
        count: number;
      };
    }
  | { error: WatchGithubErrorKind };

/**
 * The list contradicts what this Watch knows about its discussion: the
 * original comment is visible as a reply now, or a reply it saw under it
 * is visible under another comment.
 */
function contradicts(
  rootCommentId: number,
  known: ReadonlySet<number>,
  comments: readonly GithubReviewComment[],
): boolean {
  for (const comment of comments) {
    if (comment.id === rootCommentId && comment.inReplyTo !== undefined)
      return true;
    if (known.has(comment.id) && comment.inReplyTo !== rootCommentId)
      return true;
  }
  return false;
}

/**
 * Compare one complete comment list with the saved cursor. Only a direct
 * reply to the original comment that no check of this Watch saw before can
 * match, and only when another account wrote it; every newly seen direct
 * reply joins the cursor, own and unknown authors included, and none leaves
 * it, so an edit, a removal or a reappearance never matches again. An
 * original comment no longer listed keeps matching explicit replies to its
 * ID. Matches go oldest first by creation time, then ID: Once keeps the
 * earliest, Continuous all of them as its count with the newest three as
 * refs. `closing` is the final check's merged or closed state: kept only
 * with a match, whose delivery then ends the Watch.
 */
export function githubThreadReplyStep(
  source: GithubReviewThreadReplyWatchSource,
  frequency: WatchSummary["frequency"],
  saved: unknown,
  comments: readonly GithubReviewComment[],
  closing?: "merged" | "closed",
): ThreadReplyStep {
  const cursor = savedThreadReplyCursor(source, saved);
  // A check never runs with a final match still owed.
  if (!cursor || cursor.closing !== undefined) return { error: "progress" };
  const root = source.rootCommentId;
  const seen = new Set(cursor.replies);
  if (contradicts(root, seen, comments)) return { error: "threadEvidence" };
  const matched: GithubReviewComment[] = [];
  for (const comment of comments) {
    if (comment.inReplyTo !== root || seen.has(comment.id)) continue;
    seen.add(comment.id);
    // Unknown authors and the connected account itself never count.
    if (comment.byOther) matched.push(comment);
  }
  if (seen.size > MAX_REPLIES) return { error: "replyLimit" };
  const replies = [...seen].sort((a, b) => a - b);
  if (!matched.length) return { cursor: { replies } };
  matched.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  const kept =
    frequency === "once"
      ? matched.slice(0, 1)
      : matched.slice(-BATCH_REFERENCES);
  return {
    cursor: closing ? { replies, closing } : { replies },
    match: {
      count: frequency === "once" ? 1 : matched.length,
      threadReplies: kept.map((comment) => ({
        kind: source.kind,
        repo: source.repo,
        number: source.number,
        rootCommentId: root,
        replyId: comment.id,
        createdAtMs: comment.createdAt,
      })),
    },
  };
}

/**
 * The direct replies an execution baseline starts from, or why the
 * discussion can't be watched: its original comment must be listed and
 * top-level. Never the parent of a supplied reply: a reply's ID refuses.
 */
export function githubThreadReplyBaseline(
  rootCommentId: number,
  comments: readonly GithubReviewComment[],
):
  | { cursor: GithubThreadReplyWatchCursor }
  | { error: "rootMissing" | "notRoot" | "replyLimit" } {
  const root = comments.find((comment) => comment.id === rootCommentId);
  if (!root) return { error: "rootMissing" };
  if (root.inReplyTo !== undefined) return { error: "notRoot" };
  const replies = comments
    .filter((comment) => comment.inReplyTo === rootCommentId)
    .map((comment) => comment.id)
    .sort((a, b) => a - b);
  if (replies.length > MAX_REPLIES) return { error: "replyLimit" };
  return { cursor: { replies } };
}

/** A saved ref exactly as a check of this source writes it, rebuilt. */
function savedThreadReplyRef(
  source: GithubReviewThreadReplyWatchSource,
  value: unknown,
): GithubReviewThreadReplyEventRef | undefined {
  const ref = record(value);
  if (!ref) return;
  const { kind, repo, number, rootCommentId, replyId, createdAtMs, ...rest } =
    ref;
  if (
    Object.keys(rest).length > 0 ||
    kind !== source.kind ||
    repo !== source.repo ||
    number !== source.number ||
    rootCommentId !== source.rootCommentId ||
    !commentId(replyId) ||
    replyId === source.rootCommentId ||
    !savedMs(createdAtMs)
  )
    return;
  return {
    kind: source.kind,
    repo: source.repo,
    number: source.number,
    rootCommentId: source.rootCommentId,
    replyId,
    createdAtMs,
  };
}

/**
 * A saved batch's reply refs, rebuilt from checked facts: only
 * `threadReplies` among the ref kinds, one to three refs for this
 * discussion, unique and in match order, and a count that covers them (the
 * newest three of a larger count). Undefined for anything else. Never
 * compared with today's cursor or frequency: history outlives both.
 */
function savedThreadReplyRefs(
  source: GithubReviewThreadReplyWatchSource,
  batch: Pick<
    WatchMatchBatch,
    | "comments"
    | "replies"
    | "pullRequest"
    | "ci"
    | "reviews"
    | "threadReplies"
    | "count"
  >,
): GithubReviewThreadReplyEventRef[] | undefined {
  const { comments, replies, pullRequest, ci, reviews, threadReplies, count } =
    batch as { [key: string]: unknown };
  if (
    comments !== undefined ||
    replies !== undefined ||
    pullRequest !== undefined ||
    ci !== undefined ||
    reviews !== undefined ||
    !Array.isArray(threadReplies) ||
    threadReplies.length < 1 ||
    threadReplies.length > BATCH_REFERENCES ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count > MAX_REPLIES ||
    threadReplies.length !== Math.min(count, BATCH_REFERENCES)
  )
    return;
  const refs: GithubReviewThreadReplyEventRef[] = [];
  for (const value of threadReplies as unknown[]) {
    const ref = savedThreadReplyRef(source, value);
    const before = refs.at(-1);
    if (
      !ref ||
      refs.some((kept) => kept.replyId === ref.replyId) ||
      (before &&
        (before.createdAtMs > ref.createdAtMs ||
          (before.createdAtMs === ref.createdAtMs &&
            before.replyId >= ref.replyId)))
    )
      return;
    refs.push(ref);
  }
  return refs;
}

/**
 * A saved reply batch exactly as a check writes it, rebuilt from its
 * checked facts: the keys `id`, `count`, `matchedAtMs` and `threadReplies`
 * and no other, a generated batch ID, a time a `Date` can show and refs as
 * {@link savedThreadReplyRefs} takes them. A `pending` batch is the raw
 * saved match, owed or not, which has nothing else; a `history` entry may
 * also carry its delivery outcome, rebuilt, or dropped alone when
 * malformed. Never compared with today's cursor or frequency: delivery adds
 * those checks, and history outlives both.
 */
export function savedThreadReplyBatch(
  source: GithubReviewThreadReplyWatchSource,
  value: unknown,
  kind: "pending" | "history",
):
  | (WatchHistoryEntry & { threadReplies: GithubReviewThreadReplyEventRef[] })
  | undefined {
  const batch = record(value);
  if (
    !batch ||
    // A damaged source shows no reply: its refs would name nothing real.
    !savedLocator(source) ||
    !exactKeys(
      batch,
      ["id", "count", "matchedAtMs", "threadReplies"],
      kind === "history" ? ["delivery"] : [],
    )
  )
    return;
  const { id, count, matchedAtMs } = batch;
  const threadReplies = savedThreadReplyRefs(
    source,
    batch as Pick<WatchMatchBatch, "threadReplies" | "count">,
  );
  if (
    typeof id !== "string" ||
    !BATCH_ID.test(id) ||
    typeof count !== "number" ||
    !savedMs(matchedAtMs) ||
    !threadReplies
  )
    return;
  const delivery =
    kind === "history" ? savedDelivery(batch.delivery) : undefined;
  return {
    id,
    count,
    matchedAtMs,
    threadReplies,
    ...(delivery ? { delivery } : {}),
  };
}

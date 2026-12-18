/**
 * The rules of the two open pull request change events of a GitHub pull
 * request Watch (`docs/watches.md`): a head change and a confirmed merge
 * conflict. Pure: each step takes the saved cursor and one proven open
 * observation from the Watch's scheduled pull request read and returns the
 * next cursor, a match, or the fixed error that fails only this Watch. The
 * reads and commits live in `watchGithubPolling.ts` and `watchCommands.ts`.
 */
import {
  githubWatchSha,
  type GithubPullRequestChangeEvent,
  type GithubPullRequestEventRef,
  type GithubPullRequestWatchSource,
} from "@assistant/shared/watches";
import type {
  GithubConflictCursor,
  GithubWatchCursor,
} from "../db/watchStore.ts";
import type { GithubPullRequestLifecycle } from "../githubPullRequestLifecycle.ts";
import type { WatchGithubErrorKind } from "./watchGithub.ts";

type ChangeSource = GithubPullRequestWatchSource & {
  event: GithubPullRequestChangeEvent;
};

/** One step: the next cursor with an optional match, or this Watch's error. */
type ChangeStep =
  | { cursor: GithubWatchCursor; match?: GithubPullRequestEventRef }
  | { error: WatchGithubErrorKind };

/** A saved full SHA exactly as a check writes it: 40 lowercase hex. */
function savedSha(value: unknown): value is string {
  return typeof value === "string" && githubWatchSha(value) === value;
}

const BASE_KEY = /^[0-9a-f]{64}$/;

/** A saved conflict cursor in exactly a shape a step writes, else undefined. */
function savedConflict(value: unknown): GithubConflictCursor | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { state, headSha, baseKey, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return;
  if (state === "clear" && headSha === undefined && baseKey === undefined)
    return { state };
  if (
    state === "suspected" &&
    savedSha(headSha) &&
    typeof baseKey === "string" &&
    BASE_KEY.test(baseKey)
  )
    return { state, headSha, baseKey };
  if (
    state === "conflicting" &&
    baseKey === undefined &&
    (headSha === undefined || savedSha(headSha))
  )
    return headSha === undefined ? { state } : { state, headSha };
  return undefined;
}

/**
 * The saved cursor of a change Watch, checked against its event: open, and
 * exactly the evidence that event keeps. A cursor any other way is corrupt
 * and never read as a default.
 */
function savedCursor(
  event: GithubPullRequestChangeEvent,
  cursor: unknown,
): GithubWatchCursor | undefined {
  if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return;
  const { prState, headSha, conflict, ...rest } = cursor as GithubWatchCursor;
  if (prState !== "open" || Object.keys(rest).length > 0) return;
  if (event === "headChanged")
    return conflict === undefined && savedSha(headSha)
      ? { prState, headSha }
      : undefined;
  const saved = headSha === undefined ? savedConflict(conflict) : undefined;
  return saved && { prState, conflict: saved };
}

/** The only fields a step writes into each change event's match. */
const REF_FIELDS: Record<GithubPullRequestChangeEvent, readonly string[]> = {
  headChanged: [
    "kind",
    "repo",
    "number",
    "event",
    "current",
    "headSha",
    "previousHeadSha",
  ],
  conflict: ["kind", "repo", "number", "event", "current", "headSha"],
};

/**
 * The cursor a change Watch starts from, proven at creation on an open pull
 * request: its head, or whether GitHub's test merge conflicts now. A
 * conflict already showing must clear before one can match. `computing`
 * when GitHub hasn't finished the test merge, `evidence` when the answer
 * lacks what the event needs.
 */
export function githubChangeBaseline(
  event: GithubPullRequestChangeEvent,
  pull: GithubPullRequestLifecycle,
): GithubWatchCursor | "computing" | "evidence" {
  if (pull.state !== "open" || pull.headSha === undefined) return "evidence";
  if (event === "headChanged")
    return { prState: "open", headSha: pull.headSha };
  if (!pull.mergeability) return "evidence";
  const { mergeable } = pull.mergeability;
  if (mergeable === null) return "computing";
  return {
    prState: "open",
    conflict: mergeable ? { state: "clear" } : { state: "conflicting" },
  };
}

function ref(
  source: ChangeSource,
  facts:
    | { event: "headChanged"; headSha: string; previousHeadSha: string }
    | { event: "conflict"; headSha: string },
): GithubPullRequestEventRef {
  return {
    kind: source.kind,
    repo: source.repo,
    number: source.number,
    current: false,
    ...facts,
  };
}

/**
 * One proven open observation applied to a change Watch's saved cursor.
 *
 * - `headChanged` matches whenever the head differs from the one the
 *   previous check proved, either way, and moves to it.
 * - `conflict`: no conflict arms the Watch and drops a first sighting; a
 *   first conflict while armed is only `suspected`; a second on a later
 *   check at the same head and base branch matches and disarms; another
 *   head or base branch starts a new suspicion; `null` (still computing)
 *   drops a suspicion and changes nothing else. Disarmed, only a check
 *   without a conflict arms it again.
 *
 * Evidence the event needs but the answer lacks is `evidence` (the head) or
 * `conflictEvidence`; a saved cursor not in a shape a step writes is
 * `progress`. Either keeps the cursor as it was.
 */
export function githubChangeStep(
  source: ChangeSource,
  cursor: unknown,
  pull: GithubPullRequestLifecycle & { state: "open" },
): ChangeStep {
  const saved = savedCursor(source.event, cursor);
  if (!saved) return { error: "progress" };
  const { headSha } = pull;
  if (headSha === undefined) return { error: "evidence" };
  if (source.event === "headChanged") {
    const previousHeadSha = saved.headSha!;
    if (previousHeadSha === headSha) return { cursor: saved };
    return {
      cursor: { prState: "open", headSha },
      match: ref(source, { event: "headChanged", headSha, previousHeadSha }),
    };
  }
  if (!pull.mergeability) return { error: "conflictEvidence" };
  const { mergeable, baseKey } = pull.mergeability;
  const conflict = saved.conflict!;
  const next = (state: GithubConflictCursor): ChangeStep => ({
    cursor: { prState: "open", conflict: state },
  });
  if (mergeable === true) return next({ state: "clear" });
  if (mergeable === null)
    return conflict.state === "suspected"
      ? next({ state: "clear" })
      : { cursor: saved };
  if (conflict.state === "conflicting") return { cursor: saved };
  if (
    conflict.state === "suspected" &&
    conflict.headSha === headSha &&
    conflict.baseKey === baseKey
  )
    return {
      cursor: { prState: "open", conflict: { state: "conflicting", headSha } },
      match: ref(source, { event: "conflict", headSha }),
    };
  return next({ state: "suspected", headSha, baseKey });
}

/**
 * Whether a stored match is exactly what a step of this Watch writes: only
 * its own fields, never current, its commits full lowercase SHAs, a head
 * change between two different heads ending at the saved head, a conflict
 * confirmed at the saved conflicting head. Anything else is refused before
 * any read, so nothing else reaches the turn or its origin.
 */
export function githubChangeRefValid(
  source: ChangeSource,
  cursor: unknown,
  match: GithubPullRequestEventRef,
): boolean {
  const saved = savedCursor(source.event, cursor);
  const fields = REF_FIELDS[source.event];
  if (
    !saved ||
    Object.keys(match).some((key) => !fields.includes(key)) ||
    source.start.kind !== "now" ||
    match.event !== source.event ||
    match.current !== false ||
    !savedSha(match.headSha)
  )
    return false;
  if (match.event === "headChanged")
    return (
      savedSha(match.previousHeadSha) &&
      match.previousHeadSha !== match.headSha &&
      saved.headSha === match.headSha
    );
  return (
    match.previousHeadSha === undefined &&
    saved.conflict?.state === "conflicting" &&
    saved.conflict.headSha === match.headSha
  );
}

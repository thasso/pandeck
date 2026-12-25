/**
 * What a workflow Watch takes from one proven scan of its runs
 * (`actionsWorkflow` in `watchGithub.ts`, `githubActionsWorkflowEvidence.ts`):
 * pure, bounded transitions over a private cursor, with no I/O, clock or
 * storage. The Watch's kind, persistence, grouping, delivery and approval
 * build on these (`docs/watches.md`); nothing here is shown.
 *
 * The cursor keeps the latest successful first page in list order (at most
 * 100 runs) plus the unfinished runs still followed outside it, at most
 * 1,000 runs in all, each by run number, run ID, node ID, latest attempt and
 * `waiting` or `completed` with its normalized conclusion. Its first entry
 * is the continuity anchor; an empty first page with nothing else is a
 * valid baseline of its own. There is no lifetime set of runs: GitHub may
 * replace or delete an attempt between checks, and this is not a lossless
 * audit stream.
 *
 * Each Watch judges a scan by its OWN minimum sufficient prefix: the fewest
 * pages, from page 1, that reach its anchor and every run it follows (or,
 * from an empty baseline, the list's end). Pages another Watch needed never
 * add a completion to, or refuse, a shorter prefix; a prefix that is not yet
 * sufficient asks for the next page, and one that cannot become sufficient
 * is a gap or the 1,000-run limit, never a partial result.
 */
import {
  isGithubActionsRunId,
  type GithubActionsRunConclusion,
} from "@assistant/shared/watches";
import {
  GITHUB_WORKFLOW_MAX_PAGES,
  GITHUB_WORKFLOW_PAGE_SIZE,
  type GithubWorkflowRun,
  type GithubWorkflowRunPrefix,
} from "../githubActionsWorkflowEvidence.ts";

/** Which completions a workflow Watch wants. */
export type GithubWorkflowFilter = "failures" | "completed";

/** How often a workflow Watch prompts: one match, or every check's batch. */
export type GithubWorkflowFrequency = "once" | "continuous";

/** At most this many runs in a cursor, first page and followed runs. */
const MAX_CURSOR_RUNS = GITHUB_WORKFLOW_PAGE_SIZE * GITHUB_WORKFLOW_MAX_PAGES;

/** At most this many examples in a continuous batch. */
const MAX_EXAMPLES = 3;

/**
 * One run the cursor remembers, at its latest observed attempt. A
 * `suppressed` waiting run is old work that returned to the first page
 * after deletions, below the anchor, never the anchor itself: it
 * establishes a silent baseline, is never followed off the first page, and
 * its finish is consumed without a match.
 */
type GithubWorkflowMark = {
  runNumber: number;
  runId: number;
  nodeId: string;
  attempt: number;
} & (
  | { status: "waiting"; suppressed?: true }
  | { status: "completed"; conclusion: GithubActionsRunConclusion }
);

/**
 * A workflow Watch's private position: `page`, the latest successful first
 * page in list order (at most 100, strictly descending run numbers), and
 * `tracked`, the unsuppressed waiting runs followed outside it, below the
 * page's last run, also descending. Distinct run IDs, node IDs and numbers
 * throughout, at most 1,000 runs. `tracked` is empty unless `page` is full.
 */
export interface GithubWorkflowCursor {
  page: readonly GithubWorkflowMark[];
  tracked: readonly GithubWorkflowMark[];
}

/**
 * One completion a check consumed: the run, the attempt that finished and
 * its normalized conclusion. Each run and attempt is consumed exactly once,
 * whether or not the Watch's filter matches it.
 */
export interface GithubWorkflowCompletion {
  runNumber: number;
  runId: number;
  attempt: number;
  conclusion: GithubActionsRunConclusion;
}

/**
 * What one scan means for one Watch:
 *
 * - `more`: its prefix is not yet sufficient and page `pages + 1` can still
 *   be read; read it, or stop without advancing.
 * - `error`: no partial result; keep the cursor. `workflowGap` when the
 *   anchor or a followed run is missing or new runs skip a number,
 *   `workflowLimit` when ten pages end before the proof,
 *   `workflowEvidence` when a run contradicts what the cursor holds.
 * - `advanced`: the next cursor from the first `pages` pages, every
 *   completion consumed (in list order) and those the filter matches.
 */
export type GithubWorkflowStep =
  | { kind: "more" }
  | {
      kind: "error";
      error: "workflowGap" | "workflowLimit" | "workflowEvidence";
    }
  | {
      kind: "advanced";
      pages: number;
      cursor: GithubWorkflowCursor;
      completions: GithubWorkflowCompletion[];
      matches: GithubWorkflowCompletion[];
    };

/** What a matching check owes: its count and the runs it names. */
export interface GithubWorkflowSelection {
  /** Once: 1. Continuous: every match of the check, 1 to 1,000. */
  count: number;
  /**
   * Once: the lowest matching run number alone. Continuous: up to three,
   * in descending run-number order; not a claim about finish order.
   */
  runs: GithubWorkflowCompletion[];
}

const isPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const NODE_ID = /^[\x21-\x7e]{1,256}$/;
const CONCLUSIONS: ReadonlySet<string> = new Set<GithubActionsRunConclusion>([
  "success",
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "other",
  "unavailable",
]);

function isMark(value: unknown): value is GithubWorkflowMark {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const {
    runNumber,
    runId,
    nodeId,
    attempt,
    status,
    suppressed,
    conclusion,
    ...rest
  } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length > 0 ||
    !isPositive(runNumber) ||
    !isGithubActionsRunId(runId) ||
    typeof nodeId !== "string" ||
    !NODE_ID.test(nodeId) ||
    !isPositive(attempt)
  )
    return false;
  const has = (key: string) => Object.hasOwn(value, key);
  if (status === "waiting")
    return !has("conclusion") && (!has("suppressed") || suppressed === true);
  return (
    status === "completed" &&
    !has("suppressed") &&
    typeof conclusion === "string" &&
    CONCLUSIONS.has(conclusion)
  );
}

/**
 * Whether `value` is exactly a {@link GithubWorkflowCursor} whose
 * invariants hold: only `page` and `tracked` arrays of well-formed marks,
 * each run ID one a run answer proves (`isGithubActionsRunId`), at most 100
 * on the page and 1,000 in all, strictly descending run numbers from the
 * page through `tracked`, distinct run IDs and node IDs, an unsuppressed
 * anchor, and `tracked` holding only unsuppressed waiting runs, beside a
 * full page. Only a row below a reached anchor is ever suppressed: a
 * suppressed anchor would withhold its own completion.
 */
export function isGithubWorkflowCursor(
  value: unknown,
): value is GithubWorkflowCursor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { page, tracked, ...rest } = value as Record<string, unknown>;
  if (
    Object.keys(rest).length > 0 ||
    !Array.isArray(page) ||
    !Array.isArray(tracked) ||
    page.length > GITHUB_WORKFLOW_PAGE_SIZE ||
    page.length + tracked.length > MAX_CURSOR_RUNS ||
    (tracked.length > 0 && page.length !== GITHUB_WORKFLOW_PAGE_SIZE)
  )
    return false;
  const all: unknown[] = [...page, ...tracked];
  if (!all.every(isMark)) return false;
  const anchor = page[0] as GithubWorkflowMark | undefined;
  if (anchor?.status === "waiting" && anchor.suppressed !== undefined)
    return false;
  if (
    !(tracked as GithubWorkflowMark[]).every(
      (mark) => mark.status === "waiting" && mark.suppressed === undefined,
    )
  )
    return false;
  const ids = new Set<number>();
  const nodes = new Set<string>();
  let previous = Infinity;
  for (const mark of all as GithubWorkflowMark[]) {
    if (
      mark.runNumber >= previous ||
      ids.has(mark.runId) ||
      nodes.has(mark.nodeId)
    )
      return false;
    ids.add(mark.runId);
    nodes.add(mark.nodeId);
    previous = mark.runNumber;
  }
  return true;
}

/** A row as the cursor remembers it; waiting rows unsuppressed. */
function markOf(
  run: GithubWorkflowRun,
  suppressed = false,
): GithubWorkflowMark {
  const identity = {
    runNumber: run.runNumber,
    runId: run.runId,
    nodeId: run.nodeId,
    attempt: run.attempt,
  };
  if (run.status === "completed")
    return { ...identity, status: "completed", conclusion: run.conclusion };
  return suppressed
    ? { ...identity, status: "waiting", suppressed: true }
    : { ...identity, status: "waiting" };
}

const completionOf = (
  run: GithubWorkflowRun & { status: "completed" },
): GithubWorkflowCompletion => ({
  runNumber: run.runNumber,
  runId: run.runId,
  attempt: run.attempt,
  conclusion: run.conclusion,
});

/** Whether a mark is still followed wherever it moves. */
const isFollowed = (mark: GithubWorkflowMark): boolean =>
  mark.status === "waiting" && mark.suppressed === undefined;

/**
 * Whether `conclusion` passes `filter`: only `failure`, `timed_out` and
 * `startup_failure` are failures; every completion, `other` and
 * `unavailable` included, passes `completed`. Neither stand-in is success.
 */
function matches(
  filter: GithubWorkflowFilter,
  conclusion: GithubActionsRunConclusion,
): boolean {
  return (
    filter === "completed" ||
    conclusion === "failure" ||
    conclusion === "timed_out" ||
    conclusion === "startup_failure"
  );
}

/**
 * A Watch's activation cursor from an execution-time scan's first page:
 * every run of page 1 kept in order, existing completed attempts consumed
 * without a match, every unfinished one followed. No completion, no match.
 * An empty first page is the empty baseline. Later pages of `prefix`, if
 * any, are not read.
 */
export function githubWorkflowBaseline(
  prefix: GithubWorkflowRunPrefix,
): GithubWorkflowCursor {
  return {
    page: prefix.runs
      .slice(0, GITHUB_WORKFLOW_PAGE_SIZE)
      .map((run) => markOf(run)),
    tracked: [],
  };
}

type Judgement =
  | { kind: "more" }
  | {
      kind: "error";
      error: "workflowGap" | "workflowLimit" | "workflowEvidence";
    }
  | { kind: "sufficient"; fresh: number };

/**
 * Judge `rows`, the runs of one candidate prefix, against `cursor`: `more`
 * while it is not yet sufficient and can grow, else an error, else
 * `sufficient` with how many leading rows are new. `ended`: the list ends
 * within `rows`; `capped`: it continues but no further page may be read.
 */
function judge(
  cursor: GithubWorkflowCursor,
  rows: readonly GithubWorkflowRun[],
  ended: boolean,
  capped: boolean,
): Judgement {
  const known = [...cursor.page, ...cursor.tracked];
  const byId = new Map(known.map((mark) => [mark.runId, mark]));
  const byNumber = new Map(known.map((mark) => [mark.runNumber, mark]));
  const byNode = new Map(known.map((mark) => [mark.nodeId, mark]));
  // A retained run must keep its identity and never go back: no lower
  // attempt, no completed attempt waiting again, no other conclusion.
  for (const row of rows) {
    const mark = byId.get(row.runId);
    if (
      (byNumber.get(row.runNumber) ?? mark) !== mark ||
      (byNode.get(row.nodeId) ?? mark) !== mark
    )
      return { kind: "error", error: "workflowEvidence" };
    if (!mark) continue;
    if (
      mark.runNumber !== row.runNumber ||
      mark.nodeId !== row.nodeId ||
      row.attempt < mark.attempt
    )
      return { kind: "error", error: "workflowEvidence" };
    if (
      row.attempt === mark.attempt &&
      mark.status === "completed" &&
      (row.status !== "completed" || row.conclusion !== mark.conclusion)
    )
      return { kind: "error", error: "workflowEvidence" };
  }
  const short = (): Judgement =>
    ended
      ? { kind: "error", error: "workflowGap" }
      : capped
        ? { kind: "error", error: "workflowLimit" }
        : { kind: "more" };
  // New runs carry consecutive numbers, down to the anchor when there is
  // one: a hole there could hide new work. Older history may have holes.
  const anchor = cursor.page[0];
  let fresh = 0;
  for (const row of rows) {
    if (anchor && row.runNumber <= anchor.runNumber) break;
    const previous = rows[fresh - 1];
    if (previous && previous.runNumber !== row.runNumber + 1)
      return { kind: "error", error: "workflowGap" };
    fresh += 1;
  }
  if (!anchor) return ended ? { kind: "sufficient", fresh } : short();
  const reached = rows[fresh];
  if (!reached) return short();
  if (
    reached.runId !== anchor.runId ||
    (fresh > 0 && rows[fresh - 1]!.runNumber !== anchor.runNumber + 1)
  )
    return { kind: "error", error: "workflowGap" };
  const found = new Set(rows.map((row) => row.runId));
  const lowest = rows.at(-1)!.runNumber;
  let missing = false;
  for (const mark of known) {
    if (!isFollowed(mark) || found.has(mark.runId)) continue;
    // Passed without it: it can only be missing.
    if (mark.runNumber > lowest) return { kind: "error", error: "workflowGap" };
    missing = true;
  }
  return missing ? short() : { kind: "sufficient", fresh };
}

/**
 * The cursor and completions of one sufficient prefix `rows`, whose first
 * `fresh` rows are new.
 */
function evaluate(
  cursor: GithubWorkflowCursor,
  rows: readonly GithubWorkflowRun[],
  fresh: number,
): { cursor: GithubWorkflowCursor; completions: GithubWorkflowCompletion[] } {
  const byId = new Map(
    [...cursor.page, ...cursor.tracked].map((mark) => [mark.runId, mark]),
  );
  const page: GithubWorkflowMark[] = [];
  const tracked: GithubWorkflowMark[] = [];
  const completions: GithubWorkflowCompletion[] = [];
  rows.forEach((row, at) => {
    const onPage = at < GITHUB_WORKFLOW_PAGE_SIZE;
    const mark = byId.get(row.runId);
    let next: GithubWorkflowMark | undefined;
    if (at < fresh) {
      // A new run: it may first appear completed, even on a catch-up page.
      if (row.status === "completed") completions.push(completionOf(row));
      next = markOf(row);
    } else if (mark) {
      const later = row.attempt > mark.attempt;
      if (!later) {
        // The same attempt: a waiting run that finished now completes,
        // matched only when it was followed.
        if (row.status === "completed" && mark.status === "waiting") {
          if (isFollowed(mark)) completions.push(completionOf(row));
          next = markOf(row);
        } else next = mark;
      } else if (isFollowed(mark) || onPage) {
        // A followed run's latest attempt, wherever it is; any other run's
        // retry only while it is still among the latest 100.
        if (row.status === "completed") completions.push(completionOf(row));
        next = markOf(row);
      }
      // Else a retry of a completed or suppressed run outside the first
      // page: no coverage, and it leaves the cursor.
    } else if (onPage) {
      // Old work back on the first page after deletions: a silent
      // baseline, never a completion; unfinished work stays suppressed.
      next = markOf(row, row.status === "waiting");
    }
    if (!next) return;
    if (onPage) page.push(next);
    else if (isFollowed(next)) tracked.push(next);
  });
  return { cursor: { page, tracked }, completions };
}

/**
 * Judge `prefix`, one scan's proven runs, for a Watch at `cursor` with
 * `filter` ({@link GithubWorkflowStep}). The Watch's minimum sufficient
 * prefix is found page by page from page 1; only its pages are read, so a
 * deeper page another Watch needed changes nothing here.
 *
 * Sufficient means: from an empty baseline, the list's end, every visible
 * run new; otherwise the exact anchor (every run ahead of it new, numbered
 * consecutively down to it) and every followed run. A run that first
 * appears completed matches at once; a new waiting run is followed. A
 * followed run's same attempt finishing, or any higher attempt, counts
 * wherever it is; a completed or suppressed run's higher attempt counts
 * only among the latest 100, and is followed if still waiting. An old run
 * not in the cursor that returns to the first page is a silent baseline.
 * Every completion is consumed once per run and attempt; `matches` are
 * those `filter` passes. A cursor that is not a
 * {@link isGithubWorkflowCursor} throws `TypeError`.
 */
export function advanceGithubWorkflowCursor(
  cursor: GithubWorkflowCursor,
  prefix: GithubWorkflowRunPrefix,
  filter: GithubWorkflowFilter,
): GithubWorkflowStep {
  if (!isGithubWorkflowCursor(cursor))
    throw new TypeError("not a workflow cursor");
  for (let pages = 1; pages <= prefix.pages; pages++) {
    const last = pages === prefix.pages;
    const rows = prefix.runs.slice(0, pages * GITHUB_WORKFLOW_PAGE_SIZE);
    const judged = judge(
      cursor,
      rows,
      last && prefix.end,
      last && !prefix.end && pages >= GITHUB_WORKFLOW_MAX_PAGES,
    );
    if (judged.kind === "more") continue;
    if (judged.kind === "error") return judged;
    const next = evaluate(cursor, rows, judged.fresh);
    return {
      kind: "advanced",
      pages,
      cursor: next.cursor,
      completions: next.completions,
      matches: next.completions.filter((completion) =>
        matches(filter, completion.conclusion),
      ),
    };
  }
  return { kind: "more" };
}

/**
 * What one check's `matches` owe under `frequency`, or undefined for none:
 * Once, the lowest matching run number alone with count 1; Continuous, every
 * match counted and up to three named in descending run-number order. A
 * fresh copy.
 */
export function selectGithubWorkflowMatches(
  matches: readonly GithubWorkflowCompletion[],
  frequency: GithubWorkflowFrequency,
): GithubWorkflowSelection | undefined {
  if (matches.length === 0) return undefined;
  const descending = [...matches]
    .sort((a, b) => b.runNumber - a.runNumber)
    .map((match) => ({ ...match }));
  return frequency === "once"
    ? { count: 1, runs: [descending.at(-1)!] }
    : { count: descending.length, runs: descending.slice(0, MAX_EXAMPLES) };
}

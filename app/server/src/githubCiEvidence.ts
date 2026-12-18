/**
 * One exact commit's CI outcome, proven from GitHub's two existing reads
 * (`githubCommitCiRead`): the Checks API's latest check runs and the legacy
 * combined status, one page each. The read itself lives in `gitHosting.ts`
 * (`githubCommitCiEvidence`). Only a complete, consistent pair for exactly
 * the commit and repository asked for counts; a missing, unknown, truncated
 * or contradictory answer is refused, never read as a default. Unlike the
 * ordinary summary (`githubRefChecks`), nothing here keeps names, output,
 * links or labels.
 */
import { isFailedGitCheckStatus } from "./gitCheckStatus.ts";

/**
 * The outcome of the rows visible at one commit:
 * - `none`: no check run and no status;
 * - `pending`: something still running, nothing failed;
 * - `failing`: something failed while something else still runs;
 * - `failure`: everything finished and something failed;
 * - `success`: at least one row, everything finished, nothing failed.
 */
type GithubCiOutcome = "none" | "pending" | "failing" | "failure" | "success";

/** The minimal projection kept from a proven pair: counts and outcome only. */
export interface GithubCiEvidence {
  /** The full commit, lowercase 40 hex. */
  sha: string;
  /** GitHub's numeric ID of the repository the combined status named. */
  repositoryId: number;
  outcome: GithubCiOutcome;
  /** Check runs counted, at most one page. */
  checkRuns: number;
  /** Legacy statuses counted, at most one page. */
  statuses: number;
}

/**
 * Why a CI answer was refused: `evidence` when it does not prove the outcome
 * at the commit asked for, `account` when it was not made as the account the
 * caller proved. Fixed texts; never GitHub's.
 */
export class GithubCiRefusal extends Error {
  constructor(readonly kind: "evidence" | "account") {
    super(
      kind === "evidence"
        ? "GitHub returned an incomplete or inconsistent CI answer."
        : "GitHub answered as another account than the one this check proved.",
    );
    this.name = "GithubCiRefusal";
  }
}

/** One page, as both reads request it (`per_page=100`). */
const PAGE = 100;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
/** A check run still running: no conclusion yet. */
const RUNNING_RUN = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);
/** Every conclusion GitHub documents for a completed check run. */
const RUN_CONCLUSIONS = new Set([
  "success",
  "skipped",
  "neutral",
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);
const STATUS_STATES = new Set(["success", "pending", "failure", "error"]);

type Row = "running" | "failed" | "passed";

/** One half of the pair as `githubRequest` answered it. */
export interface GithubCiHalf {
  data: unknown;
  /** The answer named a next page (`Link: rel="next"`). */
  hasNextPage: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** `items` when it is the whole list: an array of `total` rows, one page. */
function wholePage(
  half: GithubCiHalf,
  key: "check_runs" | "statuses",
): unknown[] | null {
  const body = record(half.data);
  const items = body?.[key];
  const total = body?.total_count;
  return !half.hasNextPage &&
    Array.isArray(items) &&
    typeof total === "number" &&
    Number.isSafeInteger(total) &&
    total >= 0 &&
    total <= PAGE &&
    total === items.length
    ? items
    : null;
}

function runRow(value: unknown, sha: string): Row | null {
  const run = record(value);
  if (!run || typeof run.head_sha !== "string") return null;
  if (run.head_sha.toLowerCase() !== sha) return null;
  const { status, conclusion } = run;
  if (typeof status === "string" && RUNNING_RUN.has(status))
    return conclusion === null ? "running" : null;
  if (
    status !== "completed" ||
    typeof conclusion !== "string" ||
    !RUN_CONCLUSIONS.has(conclusion)
  )
    return null;
  return isFailedGitCheckStatus(conclusion) ? "failed" : "passed";
}

/** The check runs' rows when that half proves them, else a refusal. */
function checkRunRows(half: GithubCiHalf, sha: string): Row[] {
  const runs = COMMIT_SHA.test(sha) ? wholePage(half, "check_runs") : null;
  const rows = runs?.map((run) => runRow(run, sha));
  if (!rows || rows.includes(null)) throw new GithubCiRefusal("evidence");
  return rows as Row[];
}

/**
 * Throws {@link GithubCiRefusal} `evidence` unless the check-runs half alone
 * could be part of a proof for `sha` ({@link parseGithubCiEvidence}), so a
 * reader can refuse it before asking for the status.
 */
export function assertGithubCheckRunsEvidence(
  checkRuns: GithubCiHalf,
  sha: string,
): void {
  checkRunRows(checkRuns, sha);
}

function statusRow(value: unknown): Row | null {
  const state = record(value)?.state;
  if (typeof state !== "string" || !STATUS_STATES.has(state)) return null;
  return state === "pending"
    ? "running"
    : isFailedGitCheckStatus(state)
      ? "failed"
      : "passed";
}

/**
 * Prove the pair is the CI of `expected.sha` (lowercase 40 hex) in
 * `expected.owner/repo` and read its outcome. Each half must be one whole
 * page: a nonnegative `total_count` of at most 100 that equals its array's
 * length, with no next page. Every check run's `head_sha` and the combined
 * status's `sha` must be the commit; the combined status must name the
 * repository (ignoring case) with a positive numeric ID. A run is either
 * still running (`queued`, `in_progress`, `waiting`, `requested`, `pending`)
 * with a null conclusion, or `completed` with a documented conclusion; a
 * status is `success`, `pending`, `failure` or `error`; and the combined
 * `state` must agree with its rows (failure if any failed or errored, else
 * pending if empty or any pending, else success). Failures follow
 * `gitCheckStatus.ts`; skipped and neutral count as finished non-failures.
 * Throws {@link GithubCiRefusal} `evidence` otherwise.
 */
export function parseGithubCiEvidence(
  checkRuns: GithubCiHalf,
  status: GithubCiHalf,
  expected: { owner: string; repo: string; sha: string },
): GithubCiEvidence {
  const refuse = () => new GithubCiRefusal("evidence");
  const { sha } = expected;
  const runRows = checkRunRows(checkRuns, sha);
  const statuses = wholePage(status, "statuses");
  const combined = record(status.data);
  const repository = record(combined?.repository);
  const repositoryId = repository?.id;
  const fullName = repository?.full_name;
  if (
    !statuses ||
    !combined ||
    typeof combined.sha !== "string" ||
    combined.sha.toLowerCase() !== sha ||
    typeof repositoryId !== "number" ||
    !Number.isSafeInteger(repositoryId) ||
    repositoryId <= 0 ||
    typeof fullName !== "string" ||
    fullName.toLowerCase() !==
      `${expected.owner}/${expected.repo}`.toLowerCase()
  )
    throw refuse();
  const statusRows = statuses.map(statusRow);
  if (statusRows.includes(null)) throw refuse();
  const combinedState = statusRows.includes("failed")
    ? "failure"
    : statusRows.length === 0 || statusRows.includes("running")
      ? "pending"
      : "success";
  if (combined.state !== combinedState) throw refuse();
  const rows = [...runRows, ...(statusRows as Row[])];
  const failed = rows.includes("failed");
  const running = rows.includes("running");
  const outcome: GithubCiOutcome =
    rows.length === 0
      ? "none"
      : failed
        ? running
          ? "failing"
          : "failure"
        : running
          ? "pending"
          : "success";
  return {
    sha,
    repositoryId,
    outcome,
    checkRuns: runRows.length,
    statuses: statuses.length,
  };
}

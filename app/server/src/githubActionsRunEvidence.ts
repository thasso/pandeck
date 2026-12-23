/**
 * One GitHub Actions workflow run's identity and completion, proven from
 * GitHub's `GET /repos/{owner}/{repo}/actions/runs/{run_id}` answer and
 * nothing else. The read itself lives in `gitHosting.ts`
 * (`githubActionsRun`). Every field identity and completion rest on must be
 * present and agree; a missing, malformed, contradictory or unknown answer is
 * refused, never read as a default. Nothing else of the answer is kept: no
 * workflow name, branch, commit, actor, title, link or other text.
 *
 * This module is the one owner of the run's conclusion mapping
 * ({@link GithubActionsRunConclusion}) and of what a pinned run is
 * ({@link GithubActionsRunPins}).
 */
import {
  GITHUB_ACTIONS_RUN_CONCLUSIONS,
  githubWatchRepo,
  isGithubActionsRunId,
  type GithubActionsRunConclusion,
} from "@assistant/shared/watches";

/**
 * Whether `value` is a run ID this read may ask for: a safe integer from 1
 * to 999,999,999,999, so its decimal text is canonical and within the
 * gateway's twelve digits. The bound is the Watch locator's, shared with
 * the client (`app/shared/watches.ts`).
 */
export { isGithubActionsRunId };

/** A node ID as this module keeps one: 1 to 256 printable non-space ASCII. */
const NODE_ID = /^[\x21-\x7e]{1,256}$/;

const isNodeId = (value: unknown): value is string =>
  typeof value === "string" && NODE_ID.test(value);

const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * Every completed conclusion GitHub documents, shown by its own label: the
 * shared label set ({@link GithubActionsRunConclusion}) without its two
 * fixed stand-ins. This module alone maps GitHub's tokens to those labels:
 * any later lowercase token (`^[a-z][a-z0-9_]{0,63}$`) is `other`, an
 * explicit null `unavailable`. Neither asserts success. A display policy,
 * not a claim that this list is complete.
 */
const KNOWN: ReadonlySet<string> = new Set(
  GITHUB_ACTIONS_RUN_CONCLUSIONS.filter(
    (label) => label !== "other" && label !== "unavailable",
  ),
);
const FUTURE_CONCLUSION = /^[a-z][a-z0-9_]{0,63}$/;

/** Statuses of a run that has not finished: its conclusion must be null. */
const WAITING_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "requested",
  "waiting",
  "pending",
]);

/**
 * The private identity of one run: its node ID and its repository's numeric
 * and node IDs. Kept beside the entered locator, never shown, and required
 * to match exactly on every later read ({@link isSameGithubActionsRun}).
 */
export interface GithubActionsRunPins {
  nodeId: string;
  repositoryId: number;
  repositoryNodeId: string;
}

/** Whether `value` is exactly a {@link GithubActionsRunPins}, nothing else. */
export function isGithubActionsRunPins(
  value: unknown,
): value is GithubActionsRunPins {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { nodeId, repositoryId, repositoryNodeId, ...rest } = value as Record<
    string,
    unknown
  >;
  return (
    Object.keys(rest).length === 0 &&
    isNodeId(nodeId) &&
    isPositiveId(repositoryId) &&
    isNodeId(repositoryNodeId)
  );
}

/**
 * The minimal projection kept from a proven answer. `attempt` is the
 * attempt the answer describes, the latest GitHub had then; `status` is
 * `waiting` while it runs, `completed` with its `conclusion` once finished.
 */
export type GithubActionsRunEvidence = GithubActionsRunPins & {
  runId: number;
  attempt: number;
} & (
    | { status: "waiting" }
    | { status: "completed"; conclusion: GithubActionsRunConclusion }
  );

/** Whether `run` is the run `pins` name: all three IDs, exactly. */
export function isSameGithubActionsRun(
  run: GithubActionsRunPins,
  pins: GithubActionsRunPins,
): boolean {
  return (
    run.nodeId === pins.nodeId &&
    run.repositoryId === pins.repositoryId &&
    run.repositoryNodeId === pins.repositoryNodeId
  );
}

/**
 * Why a run read was refused: `locator` before any send when the repository
 * or run ID is not one this read may ask for, `evidence` when the answer
 * does not prove the run asked for, `account` when it was not made as the
 * account the caller proved. Fixed texts; never GitHub's.
 */
export class GithubActionsRunRefusal extends Error {
  constructor(readonly kind: "locator" | "evidence" | "account") {
    super(
      kind === "locator"
        ? "The GitHub Actions run locator isn't valid."
        : kind === "evidence"
          ? "GitHub returned an incomplete or inconsistent workflow run answer."
          : "GitHub answered as another account than the one this check proved.",
    );
    this.name = "GithubActionsRunRefusal";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A completed run's conclusion as {@link GithubActionsRunConclusion}. */
function conclusionOf(value: unknown): GithubActionsRunConclusion | undefined {
  if (value === null) return "unavailable";
  if (typeof value !== "string") return undefined;
  if (KNOWN.has(value)) return value as GithubActionsRunConclusion;
  return FUTURE_CONCLUSION.test(value) ? "other" : undefined;
}

/**
 * Throws {@link GithubActionsRunRefusal} `locator` unless `owner/repo` is a
 * repository the Watch grammar accepts (`githubWatchRepo`) and `runId` a
 * valid run ID ({@link isGithubActionsRunId}).
 */
export function assertGithubActionsRunLocator(locator: {
  owner: string;
  repo: string;
  runId: number;
}): void {
  if (
    typeof locator.owner !== "string" ||
    typeof locator.repo !== "string" ||
    githubWatchRepo(`${locator.owner}/${locator.repo}`) === undefined ||
    !isGithubActionsRunId(locator.runId)
  )
    throw new GithubActionsRunRefusal("locator");
}

/**
 * Prove `data` is the run `expected` names and read its completion. The
 * answer must be an object whose numeric `id` is exactly the run ID, whose
 * `repository.full_name` passes the ASCII Watch repository grammar and then
 * equals `owner/repo` ignoring case, whose `repository.id` is a positive safe
 * integer, whose `repository.node_id` and own `node_id` are 1 to 256
 * printable non-space ASCII characters, whose `html_url` is exactly
 * `https://github.com/{full_name}/actions/runs/{id}` from the returned name,
 * and whose `run_attempt` is a positive safe integer. Only `repository`
 * counts, never a fork's `head_repository`; a returned URL is compared,
 * never followed. `status` decides completion and `conclusion` must be
 * present: a running status (`queued`, `in_progress`, `requested`,
 * `waiting`, `pending`) with a null conclusion is waiting; `completed` maps
 * its conclusion ({@link GithubActionsRunConclusion}). Anything else, a
 * running status with a conclusion included, throws
 * {@link GithubActionsRunRefusal} `evidence`; an invalid `expected` throws
 * `locator`. Unrelated fields are ignored.
 */
export function parseGithubActionsRun(
  data: unknown,
  expected: { owner: string; repo: string; runId: number },
): GithubActionsRunEvidence {
  assertGithubActionsRunLocator(expected);
  const refuse = () => new GithubActionsRunRefusal("evidence");
  const run = record(data);
  const repository = record(run?.repository);
  if (!run || !repository) throw refuse();
  const fullName = repository.full_name;
  const {
    id: runId,
    node_id: nodeId,
    html_url: htmlUrl,
    run_attempt: attempt,
  } = run;
  const { id: repositoryId, node_id: repositoryNodeId } = repository;
  // The returned name's ASCII grammar first: only then is case folding a
  // plain ASCII comparison.
  if (
    typeof fullName !== "string" ||
    githubWatchRepo(fullName) === undefined ||
    fullName.toLowerCase() !==
      `${expected.owner}/${expected.repo}`.toLowerCase() ||
    runId !== expected.runId ||
    !isPositiveId(repositoryId) ||
    !isNodeId(repositoryNodeId) ||
    !isNodeId(nodeId) ||
    htmlUrl !== `https://github.com/${fullName}/actions/runs/${runId}` ||
    !isPositiveId(attempt) ||
    !Object.hasOwn(run, "conclusion")
  )
    throw refuse();
  const identity = {
    runId: expected.runId,
    nodeId,
    repositoryId,
    repositoryNodeId,
    attempt,
  };
  const { status, conclusion } = run;
  if (typeof status === "string" && WAITING_STATUSES.has(status)) {
    if (conclusion !== null) throw refuse();
    return { ...identity, status: "waiting" };
  }
  if (status === "completed") {
    const label = conclusionOf(conclusion);
    if (label === undefined) throw refuse();
    return { ...identity, status: "completed", conclusion: label };
  }
  throw refuse();
}

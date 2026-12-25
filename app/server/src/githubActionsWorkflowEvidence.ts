/**
 * One GitHub Actions workflow's identity and its runs, proven from three
 * answers and nothing else: `GET /repos/{owner}/{repo}` for the repository's
 * numeric and node IDs, `GET /repos/{owner}/{repo}/actions/workflows/{file}`
 * for the workflow's, and pages of
 * `GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs` for its
 * runs. The reads live in `gitHosting.ts` (`githubWorkflowRepository`,
 * `githubActionsWorkflow`, `githubActionsWorkflowRunsPage`). Every field
 * identity, order and completion rest on must be present and agree; a
 * missing, malformed, contradictory or unknown answer is refused, never read
 * as a default or as an empty list. Nothing else of an answer is kept: no
 * workflow name, branch, commit, actor, title, link or other text.
 *
 * A run's identity and completion are `githubActionsRunEvidence.ts`'s
 * ({@link parseGithubActionsRun}): a list row is proven exactly as a single
 * run answer is, then held to this workflow and repository.
 */
import {
  githubWatchRepo,
  isGithubActionsRunId,
  isGithubActionsWorkflowFile,
  type GithubActionsRunConclusion,
} from "@assistant/shared/watches";
import { parseGithubActionsRun } from "./githubActionsRunEvidence.ts";

/** Rows on every page but the last; the only `per_page` this read sends. */
export const GITHUB_WORKFLOW_PAGE_SIZE = 100;
/** The deepest page one scan reads: at most 1,000 runs. */
export const GITHUB_WORKFLOW_MAX_PAGES = 10;

/**
 * Whether `value` is a workflow file name this read may ask for: exactly
 * the name a Watch takes (`isGithubActionsWorkflowFile`), one ASCII segment
 * ending `.yml` or `.yaml`, never a path, display name or URL. The gateway
 * holds its own copy (`gateway/githubApi.ts`), which it may not import.
 */
export function isGithubWorkflowFile(value: unknown): value is string {
  return isGithubActionsWorkflowFile(value);
}

/**
 * Whether `value` is a workflow ID this read may send: a safe integer from 1
 * to 999,999,999,999, so its decimal text is canonical and within the
 * gateway's twelve digits.
 */
function isGithubWorkflowId(value: unknown): value is number {
  return isGithubActionsRunId(value);
}

/** A node ID as this module keeps one: 1 to 256 printable non-space ASCII. */
const NODE_ID = /^[\x21-\x7e]{1,256}$/;

const isNodeId = (value: unknown): value is string =>
  typeof value === "string" && NODE_ID.test(value);

const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The repository's private identity: its numeric and node IDs. */
export interface GithubWorkflowRepository {
  repositoryId: number;
  repositoryNodeId: string;
}

/** The workflow's private identity: its numeric and node IDs. */
export interface GithubWorkflowIdentity {
  workflowId: number;
  workflowNodeId: string;
}

/**
 * Everything a later read of the same workflow must match exactly: the
 * repository's and the workflow's IDs. Kept beside the entered locator,
 * never shown.
 */
export type GithubWorkflowPins = GithubWorkflowRepository &
  GithubWorkflowIdentity;

/** Whether `value` is exactly a {@link GithubWorkflowPins}, nothing else. */
export function isGithubWorkflowPins(
  value: unknown,
): value is GithubWorkflowPins {
  const pins = record(value);
  if (!pins) return false;
  const {
    repositoryId,
    repositoryNodeId,
    workflowId,
    workflowNodeId,
    ...rest
  } = pins;
  return (
    Object.keys(rest).length === 0 &&
    isPositiveId(repositoryId) &&
    isNodeId(repositoryNodeId) &&
    isGithubWorkflowId(workflowId) &&
    isNodeId(workflowNodeId)
  );
}

/**
 * One run as a workflow list proves it: its workflow-scoped run number, run
 * ID and node ID, the attempt the row describes, and `waiting` or
 * `completed` with its normalized conclusion. Its repository was proven to
 * be the pinned one; it is not repeated here.
 */
export type GithubWorkflowRun = {
  runNumber: number;
  runId: number;
  nodeId: string;
  attempt: number;
} & (
  | { status: "waiting" }
  | { status: "completed"; conclusion: GithubActionsRunConclusion }
);

/**
 * Why a workflow read was refused: `locator` before any send when the
 * repository, file, workflow ID, page or pins are not ones this read may ask
 * for; `evidence` when an answer does not prove what was asked; `account`
 * when it was not made as the account the caller proved; `repository` when
 * a run or the repository read names another repository than the pinned
 * one; `replaced` when the file now names another workflow than the pinned
 * one. Fixed texts; never GitHub's.
 */
export class GithubWorkflowRefusal extends Error {
  constructor(
    readonly kind:
      "locator" | "evidence" | "account" | "repository" | "replaced",
  ) {
    super(
      kind === "locator"
        ? "The GitHub workflow locator isn't valid."
        : kind === "evidence"
          ? "GitHub returned an incomplete or inconsistent workflow answer."
          : kind === "account"
            ? "GitHub answered as another account than the one this check proved."
            : kind === "repository"
              ? "GitHub named another repository than the one this check pinned."
              : "The workflow file names another workflow than the one this check pinned.",
    );
    this.name = "GithubWorkflowRefusal";
  }
}

/** The repository and file a workflow read names, as entered. */
export interface GithubWorkflowLocator {
  owner: string;
  repo: string;
  file: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const refuse = () => new GithubWorkflowRefusal("evidence");

/**
 * Throws {@link GithubWorkflowRefusal} `locator` unless `owner/repo` passes
 * the Watch repository grammar (`githubWatchRepo`).
 */
export function assertGithubWorkflowRepository(locator: {
  owner: string;
  repo: string;
}): void {
  if (
    typeof locator.owner !== "string" ||
    typeof locator.repo !== "string" ||
    githubWatchRepo(`${locator.owner}/${locator.repo}`) === undefined
  )
    throw new GithubWorkflowRefusal("locator");
}

/**
 * Throws {@link GithubWorkflowRefusal} `locator` unless the repository
 * passes {@link assertGithubWorkflowRepository} and `file` is a workflow
 * file name ({@link isGithubWorkflowFile}).
 */
export function assertGithubWorkflowLocator(
  locator: GithubWorkflowLocator,
): void {
  assertGithubWorkflowRepository(locator);
  if (!isGithubWorkflowFile(locator.file))
    throw new GithubWorkflowRefusal("locator");
}

/** Whether `name` passes the repository grammar and is `owner/repo`, ASCII case aside. */
function namesRepository(
  name: unknown,
  locator: { owner: string; repo: string },
): boolean {
  // The ASCII grammar first: only then is case folding a plain comparison.
  return (
    typeof name === "string" &&
    githubWatchRepo(name) !== undefined &&
    name.toLowerCase() === `${locator.owner}/${locator.repo}`.toLowerCase()
  );
}

/**
 * Prove `data`, the repository answer, is `owner/repo` and read its IDs:
 * an object whose `full_name` passes the ASCII Watch repository grammar and
 * then equals `owner/repo` ignoring case, with a positive safe `id` and a
 * `node_id` of 1 to 256 printable non-space ASCII characters. Anything else
 * throws `evidence`. Unrelated fields are ignored.
 */
export function parseGithubWorkflowRepository(
  data: unknown,
  locator: { owner: string; repo: string },
): GithubWorkflowRepository {
  assertGithubWorkflowRepository(locator);
  const repository = record(data);
  if (
    !repository ||
    !namesRepository(repository.full_name, locator) ||
    !isPositiveId(repository.id) ||
    !isNodeId(repository.node_id)
  )
    throw refuse();
  return { repositoryId: repository.id, repositoryNodeId: repository.node_id };
}

/** A workflow's API URL: the repository's name, then its numeric ID. */
const WORKFLOW_URL =
  /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/actions\/workflows\/([1-9][0-9]{0,11})$/;

/**
 * Prove `data`, the workflow file answer, is the workflow at exactly
 * `.github/workflows/{file}` of `owner/repo` and read its IDs: an object
 * with a workflow ID ({@link isGithubWorkflowId}) as `id`, a `node_id` of
 * 1 to 256 printable non-space ASCII characters, `path` exactly
 * `.github/workflows/{file}` (case-sensitive) and `url` exactly
 * `https://api.github.com/repos/{owner}/{repo}/actions/workflows/{id}`,
 * whose repository passes the grammar and then names `owner/repo` ignoring
 * case. Its state, name, badge and web link are not read: a disabled
 * workflow is still this workflow, and its default branch never counts.
 * Anything else throws `evidence`.
 */
export function parseGithubWorkflow(
  data: unknown,
  locator: GithubWorkflowLocator,
): GithubWorkflowIdentity {
  assertGithubWorkflowLocator(locator);
  const workflow = record(data);
  if (!workflow) throw refuse();
  const { id, node_id: nodeId, path, url } = workflow;
  const parts = typeof url === "string" ? WORKFLOW_URL.exec(url) : null;
  if (
    !isGithubWorkflowId(id) ||
    !isNodeId(nodeId) ||
    path !== `.github/workflows/${locator.file}` ||
    !parts ||
    !namesRepository(`${parts[1]}/${parts[2]}`, locator) ||
    parts[3] !== String(id)
  )
    throw refuse();
  return { workflowId: id, workflowNodeId: nodeId };
}

/** What one run page must prove, beside its own page number. */
export interface GithubWorkflowRunsExpected extends GithubWorkflowLocator {
  pins: GithubWorkflowPins;
}

/**
 * One run page as proven: the page number, GitHub's `total_count`, its runs
 * in list order (strictly descending run numbers) and whether its `Link`
 * names the next page.
 */
export interface GithubWorkflowRunsPage {
  page: number;
  total: number;
  runs: GithubWorkflowRun[];
  next: boolean;
}

/** Whether `page` is a page this read may ask for: 1 to 10. */
export function isGithubWorkflowPage(page: unknown): page is number {
  return (
    typeof page === "number" &&
    Number.isSafeInteger(page) &&
    page >= 1 &&
    page <= GITHUB_WORKFLOW_MAX_PAGES
  );
}

/** One link-value as GitHub writes it: `<uri>; rel="name"`. */
const LINK_VALUE = /[ \t]*<([^<>\s]*)>[ \t]*;[ \t]*rel="([a-z]+)"[ \t]*/y;
const LINK_RELATIONS: ReadonlySet<string> = new Set([
  "next",
  "prev",
  "first",
  "last",
]);

/**
 * A `Link` header's relations by name, or undefined when it is not exactly
 * a comma-separated list of `<uri>; rel="name"` values, each one of
 * `next`, `prev`, `first` or `last`, none twice. Anything else, another
 * parameter, an unquoted or listed relation, an empty header included, is
 * malformed: never read as naming no next page.
 */
function linkRelations(header: string): Map<string, string> | undefined {
  const relations = new Map<string, string>();
  let at = 0;
  for (;;) {
    LINK_VALUE.lastIndex = at;
    const match = LINK_VALUE.exec(header);
    if (!match) return undefined;
    const [whole, uri, rel] = match as unknown as [string, string, string];
    if (!LINK_RELATIONS.has(rel) || relations.has(rel)) return undefined;
    relations.set(rel, uri);
    at += whole.length;
    if (at === header.length) return relations;
    if (header[at] !== ",") return undefined;
    at += 1;
  }
}

/**
 * A run page's URL as GitHub writes one in a `Link`: the literal API
 * origin, the repository by its numeric ID or its name, the workflow by its
 * numeric ID, and a query of exactly two plain `key=value` pairs. No
 * userinfo, port, fragment or percent escape can pass.
 */
const RUNS_PAGE_URL =
  /^https:\/\/api\.github\.com\/(?:repositories\/([1-9][0-9]{0,15})|repos\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}))\/actions\/workflows\/([1-9][0-9]{0,11})\/runs\?([a-z_]+=[0-9]+)&([a-z_]+=[0-9]+)$/;

/**
 * Whether `uri` names exactly page `page` of this workflow's runs: the
 * measured numeric repository form with the pinned repository ID, or the
 * named form whose repository passes the grammar and names `owner/repo`
 * ignoring case; the pinned workflow ID; and exactly `per_page=100` and
 * `page={page}` once each, in either order, all canonical decimals. Never
 * followed: the reader builds every URL it sends itself.
 */
function isRunsPageUrl(
  uri: string,
  expected: GithubWorkflowRunsExpected,
  page: number,
): boolean {
  const parts = RUNS_PAGE_URL.exec(uri);
  if (!parts) return false;
  const [, repositoryId, owner, repo, workflowId, first, second] =
    parts as unknown as [
      string,
      string | undefined,
      string | undefined,
      string | undefined,
      string,
      string,
      string,
    ];
  const repository =
    repositoryId !== undefined
      ? repositoryId === String(expected.pins.repositoryId)
      : namesRepository(`${owner}/${repo}`, expected);
  const query = [first, second].sort();
  return (
    repository &&
    workflowId === String(expected.pins.workflowId) &&
    query[0] === `page=${page}` &&
    query[1] === `per_page=${GITHUB_WORKFLOW_PAGE_SIZE}`
  );
}

/**
 * Prove one list row is a run of this workflow in the pinned repository:
 * its `id` a run ID, then the whole row as a single run answer
 * ({@link parseGithubActionsRun}: repository name, run node, web link,
 * attempt, status and conclusion), the repository's numeric and node IDs
 * the pinned ones (`repository` otherwise), `workflow_id` the pinned
 * workflow, `path` exactly `.github/workflows/{file}` and a positive safe
 * `run_number`. A fork's `head_repository` never counts.
 */
function parseRow(
  row: unknown,
  expected: GithubWorkflowRunsExpected,
): GithubWorkflowRun {
  const run = record(row);
  if (!run || !isGithubActionsRunId(run.id)) throw refuse();
  let proven;
  try {
    proven = parseGithubActionsRun(run, {
      owner: expected.owner,
      repo: expected.repo,
      runId: run.id,
    });
  } catch {
    throw refuse();
  }
  if (
    proven.repositoryId !== expected.pins.repositoryId ||
    proven.repositoryNodeId !== expected.pins.repositoryNodeId
  )
    throw new GithubWorkflowRefusal("repository");
  if (
    run.workflow_id !== expected.pins.workflowId ||
    run.path !== `.github/workflows/${expected.file}` ||
    !isPositiveId(run.run_number)
  )
    throw refuse();
  const identity = {
    runNumber: run.run_number,
    runId: proven.runId,
    nodeId: proven.nodeId,
    attempt: proven.attempt,
  };
  return proven.status === "completed"
    ? { ...identity, status: "completed", conclusion: proven.conclusion }
    : { ...identity, status: "waiting" };
}

/**
 * Prove page `page` of the workflow's runs from its body `data` and its
 * effective `Link` header `link` (null when none was sent). The body must
 * be an object with a safe nonnegative integer `total_count` and a
 * `workflow_runs` array of exactly the rows that total leaves for this
 * page: 100 on every page before the last, the remainder on the last, none
 * on an empty first page. Every row must prove itself (`parseRow`), even
 * one no Watch needs; run IDs, node IDs and run numbers must be unique and
 * run numbers strictly descending, never sorted into order. The `Link` must
 * be well formed and name a next page exactly when the total leaves rows
 * past this page. Every relation it supplies must name the one page of this
 * workflow ({@link isRunsPageUrl}) that the total and this page place it
 * on: `next` page `page + 1`; `prev` page `page - 1` and `first` page 1,
 * only past page 1; `last` the total's last page, only before it. Only
 * `next` is ever required; none is followed, and a page 11 it names is
 * checked, never read. An empty first page names none. Anything else
 * throws `evidence` (`repository` for a row of another repository);
 * `locator` for an invalid page or expectation.
 */
export function parseGithubWorkflowRunsPage(
  data: unknown,
  link: string | null,
  expected: GithubWorkflowRunsExpected,
  page: number,
): GithubWorkflowRunsPage {
  assertGithubWorkflowLocator(expected);
  if (!isGithubWorkflowPins(expected.pins) || !isGithubWorkflowPage(page))
    throw new GithubWorkflowRefusal("locator");
  const body = record(data);
  if (!body) throw refuse();
  const { total_count: total, workflow_runs: rows } = body;
  if (
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Array.isArray(rows)
  )
    throw refuse();
  const before = (page - 1) * GITHUB_WORKFLOW_PAGE_SIZE;
  const length = Math.max(
    0,
    Math.min(GITHUB_WORKFLOW_PAGE_SIZE, total - before),
  );
  if (rows.length !== length) throw refuse();
  const runs = rows.map((row) => parseRow(row, expected));
  assertDistinctDescending(runs);
  const relations =
    link === null ? new Map<string, string>() : linkRelations(link);
  if (!relations) throw refuse();
  const more = total > page * GITHUB_WORKFLOW_PAGE_SIZE;
  if (more !== relations.has("next")) throw refuse();
  const last = Math.max(1, Math.ceil(total / GITHUB_WORKFLOW_PAGE_SIZE));
  const targets: Record<string, number | undefined> = {
    next: page + 1,
    prev: page > 1 ? page - 1 : undefined,
    first: page > 1 ? 1 : undefined,
    last: page < last ? last : undefined,
  };
  for (const [rel, uri] of relations) {
    const target = targets[rel];
    if (target === undefined || !isRunsPageUrl(uri, expected, target))
      throw refuse();
  }
  return { page, total, runs, next: more };
}

/**
 * Throws `evidence` unless `runs` hold no run ID, node ID or run number
 * twice and run numbers strictly descend in list order.
 */
function assertDistinctDescending(runs: readonly GithubWorkflowRun[]): void {
  const ids = new Set<number>();
  const nodes = new Set<string>();
  let previous = Infinity;
  for (const run of runs) {
    if (
      ids.has(run.runId) ||
      nodes.has(run.nodeId) ||
      run.runNumber >= previous
    )
      throw refuse();
    ids.add(run.runId);
    nodes.add(run.nodeId);
    previous = run.runNumber;
  }
}

/**
 * The runs one scan has proven so far, from page 1 on with no page
 * skipped: GitHub's `total_count`, the number of pages read, every run of
 * those pages in list order, and whether the list ends within them (`end`;
 * otherwise a next page exists, past page ten one that is never read).
 */
export interface GithubWorkflowRunPrefix {
  total: number;
  pages: number;
  runs: readonly GithubWorkflowRun[];
  end: boolean;
}

/**
 * `prefix` with `page` appended: page 1 starts a scan, every later page
 * must be the next one of a prefix whose list has not ended, and carry the
 * same `total_count`. Across the boundary run IDs, node IDs and numbers stay
 * unique and numbers keep strictly descending, so a page that moved between
 * reads, repeating or skipping a row, is refused (`evidence`), never
 * retried within the scan or merged. A fresh prefix; `prefix` is unchanged
 * and still proven, whatever later pages bring.
 */
export function extendGithubWorkflowRunPrefix(
  prefix: GithubWorkflowRunPrefix | undefined,
  page: GithubWorkflowRunsPage,
): GithubWorkflowRunPrefix {
  if (!isGithubWorkflowPage(page.page)) throw refuse();
  if (prefix === undefined) {
    if (page.page !== 1) throw refuse();
  } else if (
    prefix.end ||
    page.page !== prefix.pages + 1 ||
    page.total !== prefix.total
  )
    throw refuse();
  const runs = [...(prefix?.runs ?? []), ...page.runs];
  assertDistinctDescending(runs);
  return {
    total: page.total,
    pages: page.page,
    runs,
    end: !page.next,
  };
}

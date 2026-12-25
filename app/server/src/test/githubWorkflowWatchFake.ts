/**
 * A stubbed GitHub REST API for workflow Watch tests (`docs/watches.md`):
 * the local PAT route's `/user`, one repository `acme/web`, its workflow
 * `deploy.yml` and that workflow's run list, served 100 to a page in
 * descending run number, with GitHub's `total_count` and `Link` header.
 * Every request is counted at `fetch` by path and query. Each answer also
 * carries upstream text (`WORKFLOW_SENTINEL`) a Watch must never keep or
 * show. Synthetic only: no live GitHub, no credentials.
 */
import { vi } from "vitest";

export const WORKFLOW_TOKEN = "fake-github-workflow-watch-token-0001";
export const WORKFLOW_SENTINEL = "SENTINEL-WORKFLOW-WATCH-UPSTREAM-TEXT";
export const WORKFLOW_FILE = "deploy.yml";
export const WORKFLOW_ID = 3160;
export const WORKFLOW_NODE = "W_kwDOWorkflowWatch";
export const WORKFLOW_REPO_NODE = "R_kgDOWorkflowWatch";
export const REPO_PATH = "/repos/acme/web";
export const WORKFLOW_PATH = `${REPO_PATH}/actions/workflows/${WORKFLOW_FILE}`;
const RUNS_PATH = `${REPO_PATH}/actions/workflows/${WORKFLOW_ID}/runs`;

/** The request for run page `page`, as counted. */
export const runsPage = (page: number) =>
  `${RUNS_PATH}?per_page=100&page=${page}`;

/** The reads a setup makes: account, repository, workflow and page 1. */
export const SETUP_READS = ["/user", REPO_PATH, WORKFLOW_PATH, runsPage(1)];

/** The private pins a proven workflow saves. */
export const WORKFLOW_PINS = {
  repositoryId: 41,
  repositoryNodeId: WORKFLOW_REPO_NODE,
  workflowId: WORKFLOW_ID,
  workflowNodeId: WORKFLOW_NODE,
};

/** Run `n`'s GitHub ID. */
export const runIdOf = (n: number) => 9_000_000_000 + n;

/** One run as GitHub currently lists it. */
export interface FakeWorkflowRun {
  status: string;
  conclusion: string | null;
  attempt: number;
}

export const waitingRun = (attempt = 1): FakeWorkflowRun => ({
  status: "in_progress",
  conclusion: null,
  attempt,
});

export const finishedRun = (
  conclusion: string | null,
  attempt = 1,
): FakeWorkflowRun => ({ status: "completed", conclusion, attempt });

/** The fake's mutable state; tests change it between checks. */
export interface FakeWorkflowGithub {
  /** Every request, by path and query, in order. */
  calls: string[];
  user: { id: number; login: string };
  /** The workflow's runs by run number; listed in descending order. */
  runs: Map<number, FakeWorkflowRun>;
  /** The workflow node ID GitHub answers with. */
  workflowNode: string;
  /** Runs before each answer; a returned response replaces it. */
  override:
    | ((path: string, page?: number) => Response | Promise<Response> | void)
    | undefined;
}

/** Runs `from` down to `to`, each as `make(n)` returns. */
export function runRange(
  from: number,
  to: number,
  make: (n: number) => FakeWorkflowRun = () => finishedRun("success"),
): Map<number, FakeWorkflowRun> {
  const runs = new Map<number, FakeWorkflowRun>();
  for (let n = from; n >= to; n--) runs.set(n, make(n));
  return runs;
}

function runRow(n: number, run: FakeWorkflowRun) {
  const id = runIdOf(n);
  return {
    id,
    node_id: `WFR_${n}`,
    name: WORKFLOW_SENTINEL,
    display_title: WORKFLOW_SENTINEL,
    head_branch: WORKFLOW_SENTINEL,
    run_number: n,
    run_attempt: run.attempt,
    status: run.status,
    conclusion: run.conclusion,
    workflow_id: WORKFLOW_ID,
    path: `.github/workflows/${WORKFLOW_FILE}`,
    html_url: `https://github.com/acme/web/actions/runs/${id}`,
    actor: { login: WORKFLOW_SENTINEL },
    repository: {
      id: 41,
      node_id: WORKFLOW_REPO_NODE,
      full_name: "acme/web",
    },
  };
}

function pageOf(github: FakeWorkflowGithub, page: number): Response {
  const numbers = [...github.runs.keys()].sort((a, b) => b - a);
  const rows = numbers
    .slice((page - 1) * 100, page * 100)
    .map((n) => runRow(n, github.runs.get(n)!));
  const headers: Record<string, string> =
    numbers.length > page * 100
      ? {
          link: `<https://api.github.com/repositories/41/actions/workflows/${WORKFLOW_ID}/runs?per_page=100&page=${page + 1}>; rel="next"`,
        }
      : {};
  return Response.json(
    { total_count: numbers.length, workflow_runs: rows },
    { headers },
  );
}

/**
 * Stub `fetch` with a fake workflow GitHub, returned for the test to change.
 * The caller first enables the GitHub integration on the local PAT route
 * with `WORKFLOW_TOKEN`: tests seed settings themselves, so this helper
 * writes none (`architecture.test.ts`).
 */
export function installWorkflowGithub(
  runs: Map<number, FakeWorkflowRun> = new Map(),
): FakeWorkflowGithub {
  const github: FakeWorkflowGithub = {
    calls: [],
    user: { id: 42, login: "Octo" },
    runs,
    workflowNode: WORKFLOW_NODE,
    override: undefined,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      github.calls.push(url.pathname + url.search);
      init?.signal?.throwIfAborted();
      const page =
        url.pathname === RUNS_PATH
          ? Number(url.searchParams.get("page"))
          : undefined;
      const custom = await github.override?.(url.pathname, page);
      if (custom) return custom;
      if (url.pathname === "/user")
        return Response.json({ ...github.user, name: WORKFLOW_SENTINEL });
      if (url.pathname === REPO_PATH)
        return Response.json({
          id: 41,
          node_id: WORKFLOW_REPO_NODE,
          full_name: "acme/web",
          description: WORKFLOW_SENTINEL,
        });
      if (url.pathname === WORKFLOW_PATH)
        return Response.json({
          id: WORKFLOW_ID,
          node_id: github.workflowNode,
          name: WORKFLOW_SENTINEL,
          path: `.github/workflows/${WORKFLOW_FILE}`,
          state: "active",
          url: `https://api.github.com/repos/acme/web/actions/workflows/${WORKFLOW_ID}`,
          html_url: `https://github.com/acme/web/blob/${WORKFLOW_SENTINEL}/.github/workflows/${WORKFLOW_FILE}`,
        });
      if (page !== undefined) return pageOf(github, page);
      return Response.json({ message: WORKFLOW_SENTINEL }, { status: 404 });
    }),
  );
  return github;
}

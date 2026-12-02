/**
 * The Actions reads' core (Task-1449; see `githubRead.ts`): runs, one run
 * with its jobs, and one job's bounded log.
 */
import {
  githubFetchRedirectedOffApi,
  GithubHttpError,
  githubRequest,
  type GithubResponse,
  type GithubTokenConfig,
} from "./githubClient.ts";
import {
  clamp,
  compactUser,
  dropNulls,
  githubRepoOf,
  type GithubReadDeps,
} from "./githubRead.ts";

/** Actions job conclusions that mean the job did not succeed. */
const FAILING_JOB_CONCLUSIONS = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
]);

/** A job log's byte ceiling. */
const JOB_LOG_CEILING = 5 * 1024 * 1024;

function repoBaseOf(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

export type GithubListActionsRunsParams = {
  repo: string;
  branch?: string;
  headSha?: string;
  event?: string;
  status?: string;
  created?: string;
  maxResults?: number;
};

export async function githubListActionsRuns(
  config: GithubTokenConfig,
  params: GithubListActionsRunsParams,
  deps: GithubReadDeps,
) {
  const { owner, repo } = githubRepoOf(params.repo, deps.defaultOwner);
  const maxResults = clamp(params.maxResults, 20, 1, 100);
  const res = await githubRequest<{
    total_count?: number;
    workflow_runs?: Record<string, any>[];
  }>(config, "GET", `${repoBaseOf(owner, repo)}/actions/runs`, {
    query: {
      branch: params.branch,
      head_sha: params.headSha,
      event: params.event,
      status: params.status,
      created: params.created,
      per_page: maxResults,
    },
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  });
  const runs = (res.data.workflow_runs ?? []).slice(0, maxResults).map((run) =>
    dropNulls({
      id: run.id ?? null,
      name: run.name ?? run.display_title ?? null,
      headBranch: run.head_branch ?? null,
      headSha:
        typeof run.head_sha === "string" ? run.head_sha.slice(0, 12) : null,
      event: run.event ?? null,
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
      runNumber: run.run_number ?? null,
      actor: compactUser(run.actor),
      url: run.html_url ?? null,
      createdAt: run.created_at ?? null,
      updatedAt: run.updated_at ?? null,
    }),
  );
  return {
    repo: `${owner}/${repo}`,
    totalCount: res.data.total_count ?? runs.length,
    returned: runs.length,
    maxResults,
    runs,
  };
}

export type GithubGetActionsRunParams = {
  repo: string;
  runId: number;
  includeJobs?: boolean;
  includeAnnotations?: boolean;
  maxJobs?: number;
};

export async function githubGetActionsRun(
  config: GithubTokenConfig,
  params: GithubGetActionsRunParams,
  deps: GithubReadDeps,
) {
  const { owner, repo } = githubRepoOf(params.repo, deps.defaultOwner);
  const runId = clamp(params.runId, 0, 1, Number.MAX_SAFE_INTEGER);
  const repoBase = repoBaseOf(owner, repo);
  const runRes = await githubRequest<Record<string, any>>(
    config,
    "GET",
    `${repoBase}/actions/runs/${runId}`,
    { ...(deps.signal !== undefined ? { signal: deps.signal } : {}) },
  );
  const run = runRes.data;

  let jobs: Array<Record<string, unknown>> | null = null;
  if (params.includeJobs !== false) {
    const maxJobs = clamp(params.maxJobs, 30, 1, 100);
    const { items } = await githubPaginateEnvelope<Record<string, any>>(
      config,
      `${repoBase}/actions/runs/${runId}/jobs`,
      "jobs",
      maxJobs,
      deps.signal,
    );
    jobs = [];
    for (const job of items.slice(0, maxJobs)) {
      const failed =
        job.conclusion && FAILING_JOB_CONCLUSIONS.has(job.conclusion);
      const annotations =
        params.includeAnnotations === true && failed
          ? await fetchJobAnnotations(config, repoBase, job.id, deps.signal)
          : null;
      jobs.push(
        dropNulls({
          id: job.id ?? null,
          name: job.name ?? null,
          status: job.status ?? null,
          conclusion: job.conclusion ?? null,
          startedAt: job.started_at ?? null,
          completedAt: job.completed_at ?? null,
          url: job.html_url ?? null,
          steps: Array.isArray(job.steps)
            ? job.steps.slice(0, 40).map((s: any) =>
                dropNulls({
                  name: s.name ?? null,
                  status: s.status ?? null,
                  conclusion: s.conclusion ?? null,
                  number: s.number ?? null,
                }),
              )
            : [],
          ...(annotations && annotations.length ? { annotations } : {}),
        }),
      );
    }
  }

  return {
    repo: `${owner}/${repo}`,
    run: dropNulls({
      id: run.id ?? runId,
      name: run.name ?? run.display_title ?? null,
      headBranch: run.head_branch ?? null,
      headSha:
        typeof run.head_sha === "string" ? run.head_sha.slice(0, 12) : null,
      event: run.event ?? null,
      status: run.status ?? null,
      conclusion: run.conclusion ?? null,
      runNumber: run.run_number ?? null,
      runAttempt: run.run_attempt ?? null,
      url: run.html_url ?? null,
      createdAt: run.created_at ?? null,
      updatedAt: run.updated_at ?? null,
      ...(jobs ? { jobs } : {}),
    }),
  };
}

/** Page a `{ total_count, <key>: [...] }` Actions envelope up to `maxItems`. */
async function githubPaginateEnvelope<T>(
  config: GithubTokenConfig,
  path: string,
  key: string,
  maxItems: number,
  signal?: AbortSignal,
): Promise<{ items: T[] }> {
  const items: T[] = [];
  let nextUrl: string | null = path;
  let query: Record<string, string | number | boolean | undefined> | undefined =
    { per_page: Math.min(100, maxItems) };
  while (nextUrl && items.length < maxItems) {
    const res: GithubResponse<Record<string, any>> = await githubRequest<
      Record<string, any>
    >(config, "GET", nextUrl, {
      ...(query !== undefined ? { query } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    query = undefined;
    const batch = Array.isArray(res.data[key]) ? (res.data[key] as T[]) : [];
    items.push(...batch);
    nextUrl = res.nextUrl;
    if (batch.length === 0) break;
  }
  return { items: items.slice(0, maxItems) };
}

/** Bounded error annotations for a failed Actions job (its id doubles as the check-run id). */
async function fetchJobAnnotations(
  config: GithubTokenConfig,
  repoBase: string,
  jobId: unknown,
  signal?: AbortSignal,
): Promise<Array<Record<string, unknown>> | null> {
  if (typeof jobId !== "number") return null;
  try {
    const res = await githubRequest<Record<string, any>[]>(
      config,
      "GET",
      `${repoBase}/check-runs/${jobId}/annotations`,
      { query: { per_page: 20 }, ...(signal !== undefined ? { signal } : {}) },
    );
    return (Array.isArray(res.data) ? res.data : []).slice(0, 20).map((a) =>
      dropNulls({
        path: a.path ?? null,
        startLine: typeof a.start_line === "number" ? a.start_line : null,
        level: a.annotation_level ?? null,
        title: a.title ?? null,
        message: typeof a.message === "string" ? a.message.slice(0, 500) : null,
      }),
    );
  } catch {
    return null;
  }
}

export type GithubGetActionsJobLogParams = {
  repo: string;
  jobId: number;
  maxChars?: number;
  fromEnd?: boolean;
};

export async function githubGetActionsJobLog(
  config: GithubTokenConfig,
  params: GithubGetActionsJobLogParams,
  deps: GithubReadDeps,
) {
  const { owner, repo } = githubRepoOf(params.repo, deps.defaultOwner);
  const jobId = clamp(params.jobId, 0, 1, Number.MAX_SAFE_INTEGER);
  const maxChars = clamp(params.maxChars, 20_000, 1, 100_000);
  const fromEnd = params.fromEnd !== false;
  const log = await fetchJobLog(config, owner, repo, jobId, deps.signal);
  // When the log was capped at the byte ceiling we only hold its beginning, so a
  // tail slice is not the true end — surface that instead of implying otherwise.
  const tailUnavailable = fromEnd && log.cappedAtCeiling;
  const text =
    tailUnavailable || !fromEnd
      ? log.text.slice(0, maxChars)
      : log.text.slice(Math.max(0, log.text.length - maxChars));
  return dropNulls({
    repo: `${owner}/${repo}`,
    jobId,
    returnedFrom: !fromEnd ? "start" : tailUnavailable ? "start" : "end",
    truncated: log.text.length > maxChars || log.cappedAtCeiling ? true : null,
    note: tailUnavailable
      ? "Log exceeds the fetch ceiling; returned the beginning instead of the tail. Read a specific failed step or raise maxChars."
      : null,
    log: text,
  });
}

/**
 * Fetch one job's log; bounded at a byte ceiling. The API answers with a
 * redirect to signed storage; the client keeps the token only within the
 * API's origin (`githubFetchRedirectedOffApi`, Task-1449).
 */
async function fetchJobLog(
  config: GithubTokenConfig,
  owner: string,
  repo: string,
  jobId: number,
  signal?: AbortSignal,
): Promise<{ text: string; cappedAtCeiling: boolean }> {
  const res = await githubFetchRedirectedOffApi(
    config,
    `${repoBaseOf(owner, repo)}/actions/jobs/${jobId}/logs`,
    signal,
  );
  if (!res.ok || !res.body)
    throw new GithubHttpError(
      res.status,
      `GitHub API returned HTTP ${res.status} fetching the job log.`,
    );
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cappedAtCeiling = false;
  while (total <= JOB_LOG_CEILING) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.length) {
      chunks.push(value);
      total += value.length;
    }
    if (total > JOB_LOG_CEILING) {
      cappedAtCeiling = true;
      break;
    }
  }
  try {
    await reader.cancel();
  } catch {
    /* already drained */
  }
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(
      Buffer.concat(chunks).subarray(0, JOB_LOG_CEILING),
    ),
    cappedAtCeiling,
  };
}

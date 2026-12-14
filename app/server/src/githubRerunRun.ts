import { githubRequest, type GithubApiConfig } from "./githubClient.ts";
import { GithubMutationError, githubWrite } from "./githubMutationErrors.ts";

export type GithubRerunInput = {
  owner: string;
  repo: string;
  runId: number;
  jobId?: number;
  failedOnly?: boolean;
};

type RerunPayload = {
  repo: string;
  runId: number;
  rerun: "job" | "all-jobs" | "failed-jobs";
  jobId?: number;
  previousConclusion: string | null;
  newAttempt: number | null;
  headBranch: string | null;
  url: string | null;
};

type PreparedRerun = { path: string; payload: RerunPayload };

function positiveId(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1)
    throw new GithubMutationError(`${what} must be a positive id.`);
  return Math.trunc(value);
}

/** Read the run and optional job, without starting a new attempt. */
export async function prepareRerun(
  config: GithubApiConfig,
  params: GithubRerunInput,
  signal?: AbortSignal,
): Promise<PreparedRerun> {
  const { owner, repo } = params;
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const runId = positiveId(params.runId, "runId");
  const jobId =
    params.jobId === undefined ? undefined : positiveId(params.jobId, "jobId");
  const options = signal !== undefined ? { signal } : {};
  const run = (
    await githubRequest<{
      status?: string;
      conclusion?: string | null;
      run_attempt?: number;
      head_branch?: string;
      html_url?: string;
    }>(config, "GET", `${repoPath}/actions/runs/${runId}`, options)
  ).data;
  if (run.status !== "completed")
    throw new GithubMutationError(
      `Run ${runId} is still ${run.status ?? "running"}; only a finished run can be re-run.`,
    );
  const scope =
    jobId !== undefined
      ? "job"
      : params.failedOnly === false
        ? "all-jobs"
        : "failed-jobs";
  if (jobId !== undefined) {
    // A job from another run would re-run THAT run while reporting this one.
    const job = (
      await githubRequest<{ run_id?: number; status?: string }>(
        config,
        "GET",
        `${repoPath}/actions/jobs/${jobId}`,
        options,
      )
    ).data;
    if (job.run_id !== runId)
      throw new GithubMutationError(
        `Job ${jobId} belongs to run ${job.run_id ?? "unknown"}, not run ${runId}.`,
      );
    if (job.status !== "completed")
      throw new GithubMutationError(
        `Job ${jobId} is still ${job.status ?? "running"}; only a finished job can be re-run.`,
      );
  }
  if (scope === "failed-jobs" && run.conclusion === "success")
    throw new GithubMutationError(
      `Run ${runId} succeeded, so it has no failed jobs to re-run; pass failedOnly: false to re-run every job.`,
    );
  const path =
    scope === "job"
      ? `${repoPath}/actions/jobs/${jobId}/rerun`
      : scope === "all-jobs"
        ? `${repoPath}/actions/runs/${runId}/rerun`
        : `${repoPath}/actions/runs/${runId}/rerun-failed-jobs`;
  return {
    path,
    payload: {
      repo: `${owner}/${repo}`,
      runId,
      rerun: scope,
      ...(jobId !== undefined ? { jobId } : {}),
      previousConclusion: run.conclusion ?? null,
      newAttempt:
        typeof run.run_attempt === "number" ? run.run_attempt + 1 : null,
      headBranch: run.head_branch ?? null,
      url: run.html_url ?? null,
    },
  };
}

/** Start exactly the previously validated rerun. No further reads. */
export async function applyRerun(
  config: GithubApiConfig,
  prepared: PreparedRerun,
  signal?: AbortSignal,
): Promise<RerunPayload> {
  await githubWrite(
    () =>
      githubRequest(config, "POST", prepared.path, {
        body: {},
        ...(signal !== undefined ? { signal } : {}),
      }),
    signal,
  );
  return prepared.payload;
}

import { GithubMutationError } from "../githubMutationErrors.ts";
import {
  applyRerun,
  prepareRerun,
  type GithubRerunInput,
} from "../githubRerunRun.ts";
import type { GithubToolDescriptor } from "./descriptor.ts";
import { runGithubWrite } from "./githubWriteCall.ts";
import {
  GITHUB_WRITE_DESCRIPTOR,
  githubIdentifier,
  githubNumber,
  githubWriteTarget,
  sentGithubWrite,
} from "./githubWriteProjection.ts";
import { vettedUrl } from "./writeResult.ts";

export const githubRerunActionsRunEdge: GithubToolDescriptor = {
  ...GITHUB_WRITE_DESCRIPTOR,
  name: "github_rerun_actions_run",
  description:
    "Re-run a finished GitHub Actions run: failed jobs (default, including dependent jobs), all jobs, or one job by jobId. Writes immediately when called; no approval card on /mcp. Enabled per user on the gateway page. Read why it failed and retry only if it can plausibly pass. Check the result with github_get_ref_checks or github_get_actions_run. A cancelled request already sent to GitHub may still apply.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "runId"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      runId: {
        type: "number",
        description: "Actions run id (from github_list_actions_runs).",
      },
      jobId: {
        type: "number",
        description:
          "Re-run only this job, plus dependent jobs. Overrides failedOnly.",
      },
      failedOnly: {
        type: "boolean",
        description:
          "true (default): re-run only failed/cancelled jobs. false: re-run every job.",
      },
    },
  },
  async execute(params, ctx) {
    const target = githubWriteTarget(params.repo as string);
    const fields = params as Omit<GithubRerunInput, "owner" | "repo">;
    const { credential, applied } = await runGithubWrite(
      ctx,
      target,
      (config) => ({
        prepare: (signal) =>
          prepareRerun(config, { ...fields, ...target }, signal),
        apply: (prepared, signal, stopBefore) => {
          const stop = stopBefore();
          if (stop) throw new GithubMutationError(stop);
          return applyRerun(config, prepared, signal);
        },
      }),
    );
    const repo = githubIdentifier(applied.repo, credential);
    const jobId = githubNumber(applied.jobId);
    return sentGithubWrite(
      {
        repo: repo ?? "[redacted]",
        runId: githubNumber(applied.runId) ?? null,
        rerun: applied.rerun,
        ...(jobId !== undefined ? { jobId } : {}),
        previousConclusion:
          githubIdentifier(applied.previousConclusion, credential) ?? null,
        newAttempt: githubNumber(applied.newAttempt) ?? null,
        headBranch:
          githubIdentifier(applied.headBranch, credential, 512) ?? null,
        url: vettedUrl(applied.url, repo, credential, "github.com") ?? null,
      },
      credential,
      (kept) => ({
        ...kept,
        previousConclusion: null,
        headBranch: null,
        url: null,
      }),
    );
  },
};

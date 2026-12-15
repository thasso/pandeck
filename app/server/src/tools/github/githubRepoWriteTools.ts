/*
 * Local GitHub repository tools. Actions reruns apply immediately; branch
 * deletes require approval of the tips read by the proposal.
 */
import { defineAgentTool } from "../../mcp/tool.ts";
import { githubWriteConfigFor } from "../../githubSettings.ts";
import {
  applyBranchDelete,
  MAX_DELETE_BRANCHES as MAX_BRANCHES,
  prepareBranchDelete,
} from "../../githubBranchDelete.ts";
import {
  applyRerun,
  prepareRerun,
  type GithubRerunInput,
} from "../../githubRerunRun.ts";
import {
  approvalCardReference,
  createApproval,
  registerApprovalExecutor,
} from "../../pendingApprovals.ts";
import { resolveRepo } from "./githubTools.ts";
import type { ApprovalCard } from "@assistant/shared";

type RerunParams = Omit<GithubRerunInput, "owner">;
type DeleteBranchParams = { repo: string; branches: string[] };

export const githubRerunActionsRunTool = defineAgentTool<RerunParams>({
  name: "github_rerun_actions_run",
  label: "GitHub: Re-run Actions",
  description:
    "Re-run a FINISHED GitHub Actions run: its failed jobs (default, dependents included), every job, or one job by jobId. Runs immediately, without an approval card. Re-run only after reading why it failed (github_get_actions_run / github_get_actions_job_log) and when a retry can plausibly pass — a flaky test or infrastructure failure, or after pushing nothing new; a new commit starts fresh runs on its own. Then wait on the result with github_watch_pull_request_checks or github_get_actions_run.",
  parameters: {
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
          "Re-run only this job (and jobs depending on it). Overrides failedOnly.",
      },
      failedOnly: {
        type: "boolean",
        description:
          "true (default): re-run only failed/cancelled jobs. false: re-run every job.",
      },
    },
  },
  async execute(params, ctx) {
    const { owner, repo } = resolveRepo(params.repo);
    const config = githubWriteConfigFor(
      owner,
      repo,
      "github_rerun_actions_run",
    );
    const prepared = await prepareRerun(
      config,
      { ...params, owner, repo },
      ctx.signal,
    );
    const payload = await applyRerun(config, prepared, ctx.signal);
    return {
      content: [{ type: "text", text: JSON.stringify(payload) }],
      details: payload,
    };
  },
});

export const githubDeleteBranchTool = defineAgentTool<DeleteBranchParams>({
  name: "github_delete_branch",
  label: "GitHub: Delete Remote Branches",
  description:
    "Prepare deleting branches on a GitHub repository for the user to approve. The default branch and protected branches are refused. The card lists open pull requests still using each branch: deleting a PR's head closes it, deleting its base closes it too. Approval deletes the commit each branch pointed at when proposed; a branch that moved since is left alone. For a managed worktree's own branch, worktree_remove handles cleanup. Never deletes until approved.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "branches"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      branches: {
        type: "array",
        items: { type: "string" },
        description: `Branch names without 'refs/heads/', at most ${MAX_BRANCHES}.`,
      },
    },
  },
  async execute(params, ctx) {
    const { owner, repo } = resolveRepo(params.repo);
    const config = githubWriteConfigFor(owner, repo, "github_delete_branch");
    const items = await prepareBranchDelete(
      config,
      owner,
      repo,
      params.branches,
      ctx.signal,
    );
    const pullCount = items.reduce(
      (sum, item) => sum + (item.openPullRequests?.length ?? 0),
      0,
    );
    const card = createApproval({
      sessionId: ctx.session.sessionId,
      kind: "githubBranchDelete",
      title:
        items.length === 1
          ? `Delete branch ${items[0]!.branch}`
          : `Delete ${items.length} branches`,
      summary: `${owner}/${repo}${pullCount ? ` · ${pullCount} open pull request(s) affected` : ""}`,
      sourceToolCallId: ctx.toolCallId,
      body: { kind: "githubBranchDelete", repo: `${owner}/${repo}`, items },
    });
    const pullNote = pullCount
      ? ` ${pullCount} open pull request(s) still use these branches and would be closed.`
      : "";
    return {
      content: [
        {
          type: "text",
          text: `Prepared deleting ${items.map((item) => item.branch).join(", ")} in ${owner}/${repo} pending your approval.${pullNote} Do not claim it succeeded until the approved result appears. ${approvalCardReference(card)}`,
        },
      ],
      terminate: true,
    };
  },
});

registerApprovalExecutor("githubBranchDelete", {
  async execute(card: ApprovalCard) {
    if (card.body.kind !== "githubBranchDelete")
      throw new Error("Mismatched approval body for githubBranchDelete.");
    const b = card.body;
    const [owner, repo] = b.repo.split("/");
    const config = githubWriteConfigFor(owner!, repo!, "github_delete_branch");
    const { resultSummary, resultUrl } = await applyBranchDelete(
      config,
      b.repo,
      b.items,
      {
        describeError: (error) =>
          error instanceof Error ? error.message : String(error),
      },
    );
    return { resultSummary, resultUrl };
  },
});

/** Coding-persona repository operations (catalog group `github-repo-writes`). */
export const githubRepoWriteTools = [
  githubRerunActionsRunTool,
  githubDeleteBranchTool,
];

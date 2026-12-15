import type { GithubBranchDeleteItem } from "@assistant/shared/githubMutation";
import {
  applyBranchDelete,
  MAX_DELETE_BRANCHES,
  MAX_LISTED_PULLS,
  prepareBranchDelete,
} from "../githubBranchDelete.ts";
import { GithubMutationError } from "../githubMutationErrors.ts";
import type { GithubToolDescriptor } from "./descriptor.ts";
import { runGithubWrite } from "./githubWriteCall.ts";
import {
  GITHUB_WRITE_DESCRIPTOR,
  githubIdentifier,
  githubNumber,
  githubWriteTarget,
  sentGithubWrite,
} from "./githubWriteProjection.ts";
import { projectText, vettedUrl } from "./writeResult.ts";

function checkOpenPullRequests(items: GithubBranchDeleteItem[]) {
  const affected = items.flatMap(({ branch, openPullRequests }) => {
    if (!openPullRequests?.length) return [];
    const roles = (["head", "base"] as const).flatMap((role) => {
      const pulls = openPullRequests.filter((pull) => pull.role === role);
      if (!pulls.length) return [];
      const names = pulls.slice(0, MAX_LISTED_PULLS).map(({ number }) => {
        const id = githubNumber(number);
        return id !== undefined ? `#${id} (${role})` : `unknown (${role})`;
      });
      return [
        names.join(", ") +
          (pulls.length >= MAX_LISTED_PULLS ? " (and possibly more)" : ""),
      ];
    });
    return [`${branch} is used by open pull request(s) ${roles.join(", ")}`];
  });
  if (affected.length)
    throw new GithubMutationError(
      `Not deleted: ${affected.join("; ")}. Pass closePullRequests: true to delete and close them.`,
    );
}

export const githubDeleteBranchEdge: GithubToolDescriptor = {
  ...GITHUB_WRITE_DESCRIPTOR,
  name: "github_delete_branch",
  description:
    "Delete remote GitHub branches at their checked tips. The default branch, protected branches, and branches that moved since preparation are not deleted. Refuses the whole call if an open pull request uses a branch as head or base, unless you explicitly pass closePullRequests: true to delete and close those pull requests. Writes immediately when called; no approval card on /mcp. Enabled per user on the gateway page. A cancelled request already sent to GitHub may still apply.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "branches"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      branches: {
        type: "array",
        items: { type: "string" },
        description: `Branch names without 'refs/heads/', at most ${MAX_DELETE_BRANCHES}.`,
      },
      closePullRequests: {
        type: "boolean",
        description:
          "Explicitly allow deletion even if it closes open pull requests using the branch.",
      },
    },
  },
  async execute(params, ctx) {
    const target = githubWriteTarget(params.repo as string);
    const repoName = `${target.owner}/${target.repo}`;
    const closePullRequests = params.closePullRequests === true;
    const { credential, applied } = await runGithubWrite(
      ctx,
      target,
      (config, describe) => ({
        prepare: async (signal) => {
          const items = await prepareBranchDelete(
            config,
            target.owner,
            target.repo,
            params.branches as string[],
            signal,
          );
          if (!closePullRequests) checkOpenPullRequests(items);
          return items;
        },
        apply: (items, signal, stopBefore) =>
          applyBranchDelete(
            config,
            repoName,
            items,
            { stopBefore, describeError: (error) => describe(error, signal) },
            signal,
          ),
      }),
    );
    const repo = githubIdentifier(repoName, credential);
    const branchName = (raw: string) =>
      githubIdentifier(raw, credential, 512) ?? "[redacted]";
    const url = vettedUrl(applied.resultUrl, repo, credential, "github.com");
    const closedPullRequests = closePullRequests
      ? applied.deleted.flatMap(({ branch, openPullRequests }) =>
          (openPullRequests ?? [])
            .slice(0, 2 * MAX_LISTED_PULLS)
            .flatMap(({ number, role }) => {
              const id = githubNumber(number);
              return id !== undefined
                ? [{ branch: branchName(branch), number: id, role }]
                : [];
            }),
        )
      : undefined;
    const failure = "GitHub refused the change.";
    return sentGithubWrite(
      {
        repo: repo ?? "[redacted]",
        deleted: applied.deleted.map(({ branch }) => branchName(branch)),
        failed: applied.failed.map(({ branch, error }) => ({
          branch: branchName(branch),
          error: projectText(error ?? failure, credential, 1_000, failure),
        })),
        ...(closedPullRequests !== undefined ? { closedPullRequests } : {}),
        ...(url !== undefined ? { url } : {}),
      },
      credential,
      (kept) => ({
        repo: kept.repo,
        deleted: kept.deleted,
        failed: kept.failed.map(({ branch }) => ({ branch, error: failure })),
      }),
    );
  },
};

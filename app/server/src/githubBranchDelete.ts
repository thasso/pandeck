import type { GithubBranchDeleteItem } from "@assistant/shared/githubMutation";
import {
  githubGraphql,
  githubRequest,
  type GithubApiConfig,
} from "./githubClient.ts";
import { DELETE_REF } from "./githubGraphqlDocuments.ts";
import {
  GithubMutationError,
  githubWrite,
  type GithubApplyHooks,
} from "./githubMutationErrors.ts";

export const MAX_DELETE_BRANCHES = 20;
export const MAX_LISTED_PULLS = 5;
const ZERO_OID = "0".repeat(40);

/**
 * Delete only the proposed commit. REST `DELETE /git/refs` cannot compare
 * the old tip, so a push between the last read and the deletion could lose
 * the new tip. `updateRefs` checks `beforeOid` atomically at GitHub.
 */
export async function githubDeleteBranchAt(
  config: GithubApiConfig,
  repositoryId: string,
  branch: string,
  expectedSha: string,
  signal?: AbortSignal,
): Promise<void> {
  await githubWrite(
    () =>
      githubGraphql(
        config,
        DELETE_REF,
        {
          input: {
            repositoryId,
            refUpdates: [
              {
                name: `refs/heads/${branch}`,
                beforeOid: expectedSha,
                afterOid: ZERO_OID,
                force: true,
              },
            ],
          },
        },
        signal,
      ),
    signal,
  );
}

function repoPathOf(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

/** Branch names keep their `/` separators as path segments. */
function branchPath(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

async function repositoryOf(
  config: GithubApiConfig,
  repoPath: string,
  signal?: AbortSignal,
): Promise<{ defaultBranch: string | null; nodeId: string | null }> {
  const res = await githubRequest<{
    default_branch?: string;
    node_id?: string;
  }>(config, "GET", repoPath, signal !== undefined ? { signal } : {});
  return {
    defaultBranch: res.data.default_branch ?? null,
    nodeId: res.data.node_id ?? null,
  };
}

async function deletableBranchTip(
  config: GithubApiConfig,
  repoPath: string,
  branch: string,
  defaultBranch: string | null,
  signal?: AbortSignal,
): Promise<string> {
  if (defaultBranch !== null && branch === defaultBranch)
    throw new GithubMutationError(
      `${branch} is the repository's default branch.`,
    );
  let data: { protected?: boolean; commit?: { sha?: string } };
  try {
    data = (
      await githubRequest<typeof data>(
        config,
        "GET",
        `${repoPath}/branches/${branchPath(branch)}`,
        signal !== undefined ? { signal } : {},
      )
    ).data;
  } catch (error) {
    if (!signal?.aborted && /HTTP 404/.test(String(error)))
      throw new GithubMutationError(`Branch ${branch} does not exist.`);
    throw error;
  }
  if (data.protected === true)
    throw new GithubMutationError(`${branch} is a protected branch.`);
  if (typeof data.commit?.sha !== "string")
    throw new GithubMutationError(
      `GitHub returned no commit for branch ${branch}.`,
    );
  return data.commit.sha;
}

async function openPullRequestsUsing(
  config: GithubApiConfig,
  repoPath: string,
  owner: string,
  branch: string,
  signal?: AbortSignal,
): Promise<NonNullable<GithubBranchDeleteItem["openPullRequests"]>> {
  const out: NonNullable<GithubBranchDeleteItem["openPullRequests"]> = [];
  for (const role of ["head", "base"] as const) {
    const res = await githubRequest<
      Array<{ number?: number; title?: string; html_url?: string }>
    >(config, "GET", `${repoPath}/pulls`, {
      query: {
        state: "open",
        per_page: MAX_LISTED_PULLS,
        [role]: role === "head" ? `${owner}:${branch}` : branch,
      },
      ...(signal !== undefined ? { signal } : {}),
    });
    for (const pull of res.data)
      if (typeof pull.number === "number")
        out.push({
          number: pull.number,
          title: pull.title ?? "",
          url: pull.html_url ?? "",
          role,
        });
  }
  return out;
}

/** Read the proposed tips and affected PRs. No branch is changed. */
export async function prepareBranchDelete(
  config: GithubApiConfig,
  owner: string,
  repo: string,
  names: readonly string[],
  signal?: AbortSignal,
): Promise<GithubBranchDeleteItem[]> {
  const branches = [
    ...new Set(
      (names ?? [])
        .map((name) =>
          String(name)
            .trim()
            .replace(/^refs\/heads\//, ""),
        )
        .filter(Boolean),
    ),
  ];
  if (!branches.length)
    throw new GithubMutationError("Name at least one branch.");
  if (branches.length > MAX_DELETE_BRANCHES)
    throw new GithubMutationError(
      `At most ${MAX_DELETE_BRANCHES} branches per proposal.`,
    );
  const repoPath = repoPathOf(owner, repo);
  const { defaultBranch } = await repositoryOf(config, repoPath, signal);
  const items: GithubBranchDeleteItem[] = [];
  for (const branch of branches) {
    const headSha = await deletableBranchTip(
      config,
      repoPath,
      branch,
      defaultBranch,
      signal,
    );
    const openPullRequests = await openPullRequestsUsing(
      config,
      repoPath,
      owner,
      branch,
      signal,
    );
    items.push({
      branch,
      headSha,
      ...(openPullRequests.length ? { openPullRequests } : {}),
    });
  }
  return items;
}

/** Every row failed; distinct from a refusal before the first row. */
export class GithubBranchDeleteAllFailed extends GithubMutationError {}

/** Recheck current policy and the tip for each row, and persist its result on the item. */
export async function applyBranchDelete(
  config: GithubApiConfig,
  repo: string,
  items: GithubBranchDeleteItem[],
  hooks: GithubApplyHooks,
  signal?: AbortSignal,
): Promise<{
  deleted: GithubBranchDeleteItem[];
  failed: GithubBranchDeleteItem[];
  resultSummary: string;
  resultUrl: string;
}> {
  const [owner, repoName] = repo.split("/");
  const repoPath = repoPathOf(owner!, repoName!);
  signal?.throwIfAborted();
  // Re-check now: protection or the default branch may have changed.
  const { defaultBranch, nodeId } = await repositoryOf(
    config,
    repoPath,
    signal,
  );
  if (!nodeId)
    throw new GithubMutationError(
      `GitHub returned no node id for ${repo}; nothing was deleted.`,
    );
  for (let index = 0; index < items.length; index++) {
    signal?.throwIfAborted();
    const stop = hooks.stopBefore?.();
    if (stop) {
      for (const item of items.slice(index)) item.error = stop;
      break;
    }
    const item = items[index]!;
    try {
      const tip = await deletableBranchTip(
        config,
        repoPath,
        item.branch,
        defaultBranch,
        signal,
      );
      if (tip !== item.headSha)
        throw new GithubMutationError(
          `${item.branch} moved to ${tip.slice(0, 12)} since the proposal (${item.headSha.slice(0, 12)}); not deleted.`,
        );
      // The read names a move in words; the atomic check stops one that
      // lands between that read and the write.
      await githubDeleteBranchAt(
        config,
        nodeId,
        item.branch,
        item.headSha,
        signal,
      );
      item.deleted = true;
      delete item.error;
    } catch (error) {
      if (signal?.aborted) throw error;
      item.error = hooks.describeError(error);
    }
  }
  const deleted = items.filter((item) => item.deleted);
  const failed = items.filter((item) => item.error);
  if (!deleted.length)
    throw new GithubBranchDeleteAllFailed(
      failed.map((item) => item.error).join("; "),
    );
  return {
    deleted,
    failed,
    resultSummary: [
      `Deleted ${deleted.map((item) => item.branch).join(", ")} in ${repo}`,
      ...failed.map((item) => `failed: ${item.error}`),
    ].join("; "),
    resultUrl: `https://github.com/${repo}/branches`,
  };
}

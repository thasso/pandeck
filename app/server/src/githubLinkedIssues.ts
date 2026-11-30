import { parseGithubIssueRef, type GithubLinkedIssue } from "@assistant/shared";
import { githubRequest, type GithubApiConfig } from "./githubClient.ts";

/** The config for one repository's reads, or null when none serves it. */
export type GithubConfigForRepo = (
  owner: string,
  repo: string,
) => GithubApiConfig | null;

/**
 * Live title/state for the GitHub issues linked to a Task, one conditional
 * REST read each (an unchanged issue answers `304` and costs no budget), each
 * with its repository's config (`githubConfigForRepo`: the gateway for a
 * covered repository in client mode). A ref GitHub will not answer — deleted,
 * private to another token — or that no config serves is simply left out, as
 * the Jira lookup does, so the row shows its bare ref.
 */
export async function resolveGithubLinkedIssues(
  configFor: GithubConfigForRepo,
  refs: string[],
  signal?: AbortSignal,
): Promise<GithubLinkedIssue[]> {
  const settled = await Promise.all(
    refs.map(async (ref): Promise<GithubLinkedIssue | null> => {
      const parts = parseGithubIssueRef(ref);
      if (!parts) return null;
      const config = configFor(parts.owner, parts.repo);
      if (!config) return null;
      try {
        const { data } = await githubRequest<{
          title?: string;
          state?: string;
          html_url?: string;
          pull_request?: { merged_at?: string | null };
        }>(
          config,
          "GET",
          `/repos/${encodeURIComponent(parts.owner)}/${encodeURIComponent(parts.repo)}/issues/${parts.number}`,
          signal !== undefined ? { signal } : {},
        );
        const isPullRequest = data.pull_request !== undefined;
        return {
          ref,
          title: data.title ?? "",
          state: data.pull_request?.merged_at
            ? "merged"
            : data.state === "closed"
              ? "closed"
              : "open",
          isPullRequest,
          url:
            data.html_url ??
            `https://github.com/${parts.owner}/${parts.repo}/issues/${parts.number}`,
        };
      } catch {
        return null;
      }
    }),
  );
  return settled.filter((issue): issue is GithubLinkedIssue => issue !== null);
}

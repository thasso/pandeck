/**
 * Pandeck's `lock` hook for the shared pull-request operations
 * (`githubPullRequestMutate.ts`): the hosted mutation lock that every managed
 * merge, close and retarget of the same pull request also holds. The operations
 * take it exactly where the approved tools always did: around a retarget and
 * around a whole close.
 */
import type { GitHostingProvider } from "../gitHosting.ts";
import { withHostedPullRequestMutation } from "../pullRequestMerge.ts";

export function hostedPullRequestLock(
  provider: GitHostingProvider,
  number: number,
) {
  return {
    lock: <T>(what: string, run: () => Promise<T>) =>
      withHostedPullRequestMutation(
        { providerKind: provider.kind, repoUrl: provider.repoWebUrl, number },
        what,
        run,
      ),
  };
}

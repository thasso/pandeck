import type { GithubTokenConfig } from "../githubClient.ts";
import { GithubBranchDeleteAllFailed } from "../githubBranchDelete.ts";
import type { GithubToolContext } from "./descriptor.ts";
import { githubWriteRoute, type GithubRoute } from "./github.ts";
import {
  GITHUB_APPLY_FAILURE,
  githubWriteFailure,
} from "./githubWriteFailure.ts";
import { runWrite, type WritePhases, type WriteProduct } from "./writeCall.ts";

type GithubWriteCredential = GithubRoute & { accessToken: string };
const NOTHING_WRITTEN = " Nothing was written to GitHub.";
const GITHUB_WRITE: WriteProduct<GithubTokenConfig, GithubWriteCredential> = {
  prepareTooLong:
    "Preparing the changes took too long; nothing was written to GitHub. Try again with a smaller change.",
  nothingWritten: NOTHING_WRITTEN,
  prepareRefusalFallback: `GitHub refused the change.${NOTHING_WRITTEN}`,
  allFailedFallback: "GitHub refused the change.",
  applyFailureFallback: GITHUB_APPLY_FAILURE,
  configOf: ({ config }) => config,
  describeError: (error, route, signals) =>
    githubWriteFailure(error, route, "prepare", signals),
  describeApplyError: (error, route, signals) =>
    githubWriteFailure(error, route, "apply", signals),
  isAllFailed: (error): error is GithubBranchDeleteAllFailed =>
    error instanceof GithubBranchDeleteAllFailed,
};

/** Route once, fence the read-only preparation, and map every apply failure. */
export function runGithubWrite<Prepared, Applied>(
  ctx: GithubToolContext,
  target: { owner: string; repo: string },
  phases: (
    config: GithubTokenConfig,
    describeApplyError: (error: unknown, signal: AbortSignal) => string,
  ) => WritePhases<Prepared, Applied>,
) {
  return runWrite(
    {
      signal: ctx.signal,
      deadlineAt: ctx.deadlineAt,
      credential: async () => {
        const route = await githubWriteRoute(ctx.github, ctx.signal, target);
        return { ...route, accessToken: route.config.token };
      },
    },
    GITHUB_WRITE,
    (config, route) =>
      phases(config, (error, signal) =>
        githubWriteFailure(error, route, "apply", [signal]),
      ),
  );
}

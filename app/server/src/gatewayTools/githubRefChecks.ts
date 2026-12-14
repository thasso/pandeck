/**
 * `github_get_ref_checks` on `/mcp` (Task-1551 B1): Pandeck hosts the tool of
 * this name itself, with wait and background modes, on `github.api`; this
 * `/mcp`-only form answers one current snapshot, never waits, and the
 * client link never sees it (`mcpOnly`). Its payload is Pandeck's
 * (`githubRefChecksPayload` in `githubRead.ts`) except that each check run's
 * output excerpt is capped, so a full first page fits the result bound.
 * Repository-scoped: the route preflights the repository (R1).
 */
import { githubRefChecks } from "../githubClient.ts";
import {
  githubRefChecksPayload,
  githubRefOf,
  githubRepoOf,
} from "../githubRead.ts";
import type { GithubToolDescriptor } from "./descriptor.ts";
import { runEdgeGithubRead } from "./githubEdgeRead.ts";

/** Each check run's output excerpt on `/mcp`, in UTF-16 units. */
export const REF_CHECKS_OUTPUT_CHARS = 1_000;

export const githubGetRefChecksEdge: GithubToolDescriptor = {
  name: "github_get_ref_checks",
  integration: "github",
  effect: "read",
  actionKey: "github:read",
  mcpOnly: true,
  description:
    "Aggregate CI for a branch/tag/SHA — 'is CI green on this branch?'. Checks API check-runs plus legacy commit statuses, with an overall state: failure if any check failed, pending while any is still running, success only when all passed. Read-only. One current snapshot: on this endpoint it does not wait for checks or run in the background; Pandeck's tool of the same name can. Each check run's output excerpt is cut at 1,000 characters (`outputTruncated`).",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["repo", "ref"],
    properties: {
      repo: { type: "string", description: "Repository as 'owner/repo'." },
      ref: { type: "string", description: "Branch name, tag, or commit SHA." },
    },
  },
  // 100 runs at the excerpt cap and 100 statuses, escape-heavy and long,
  // measure 907,383 (`githubRefChecks.test.ts`).
  maxResultChars: 1_000_000,
  execute: (params, ctx) => {
    const repo = params.repo as string;
    let ref = "";
    return runEdgeGithubRead(
      ctx,
      async (config) => {
        const { owner, repo: name } = githubRepoOf(repo);
        const summary = await githubRefChecks(
          config,
          owner,
          name,
          ref,
          ctx.signal,
        );
        return githubRefChecksPayload(`${owner}/${name}`, ref, summary, {
          outputChars: REF_CHECKS_OUTPUT_CHARS,
        });
      },
      {
        // The local tool's order: the repository, then the ref.
        check: () => {
          githubRepoOf(repo);
          ref = githubRefOf(params.ref as string);
        },
        repo,
      },
    );
  },
};

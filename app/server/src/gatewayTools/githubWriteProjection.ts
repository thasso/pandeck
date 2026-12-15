import { GithubReadRefusal, githubRepoOf } from "../githubRead.ts";
import { ToolError } from "./descriptor.ts";
import type { SecretHolder } from "./upstreamText.ts";
import { WRITE_DEADLINE_MS } from "./writeCall.ts";
import { RESULT_BUDGET, sentResult, vettedIdentifier } from "./writeResult.ts";

export const GITHUB_WRITE_DESCRIPTOR = {
  integration: "github",
  effect: "write",
  actionKey: "github:write",
  mcpOnly: true,
  deadlineMs: WRITE_DEADLINE_MS,
  maxResultChars: RESULT_BUDGET,
} as const;

export function githubWriteTarget(repo: string) {
  try {
    const target = githubRepoOf(repo);
    // These are URL path segments. In particular, never route a dot segment
    // (WHATWG URL collapses even the percent-encoded form).
    if (
      !/^[a-z0-9-]+$/i.test(target.owner) ||
      !/^[a-z0-9_.-]+$/i.test(target.repo) ||
      /^\.{1,2}$/.test(target.repo)
    )
      throw new ToolError(
        'Pass the repository as "owner/repo", e.g. acme/app.',
      );
    return target;
  } catch (error) {
    if (error instanceof GithubReadRefusal) throw new ToolError(error.message);
    throw error;
  }
}

export function githubIdentifier(
  raw: unknown,
  holder: SecretHolder,
  max = 256,
) {
  return vettedIdentifier(
    raw,
    holder,
    (text) =>
      text.length > 0 && text.length <= max && !/[\p{Cc}\p{Cs}]/u.test(text),
  );
}

export function githubNumber(
  raw: number | null | undefined,
): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : undefined;
}

export function sentGithubWrite<T>(
  kept: T,
  holder: SecretHolder,
  outcomesOf: (kept: T) => T,
): T {
  const withheld = "GitHub's write result could not be shown safely.";
  const result = sentResult(
    JSON.stringify(kept).length <= RESULT_BUDGET ? kept : outcomesOf(kept),
    holder,
    outcomesOf,
    withheld,
  );
  if (JSON.stringify(result).length > RESULT_BUDGET)
    throw new ToolError(withheld);
  return result;
}

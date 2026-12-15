/** W-FAIL: project a GitHub write's failure without its request diagnostic. */
import { GithubHttpError, GithubOriginRefusal } from "../githubClient.ts";
import {
  GithubMutationError,
  GithubWriteGraphqlError,
  GithubWriteHttpError,
} from "../githubMutationErrors.ts";
import {
  GITHUB_NOT_FOUND_PAT_UNAVAILABLE_TEXT,
  GITHUB_NOT_FOUND_TEXT,
  GITHUB_PAT_REJECTED_TEXT,
  GITHUB_REJECTED_TEXT,
  type GithubRoute,
} from "./github.ts";
import { vettedText } from "./upstreamText.ts";

export const GITHUB_APPLY_FAILURE =
  "The request to GitHub failed; the change may or may not have been applied.";
const REFUSED = "GitHub refused the change.";

export function githubWriteFailure(
  error: unknown,
  route: GithubRoute,
  phase: "prepare" | "apply",
  signals: readonly AbortSignal[] = [],
): string {
  if (
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      error.name === "AbortError") ||
    signals.some((signal) => signal.aborted)
  )
    throw error;
  const holder = { accessToken: route.config.token };
  if (error instanceof GithubMutationError)
    return vettedText(error.message, holder, { max: 1_000, fallback: REFUSED });
  if (error instanceof GithubHttpError) {
    const { status } = error;
    if (status === 401)
      return route.via === "pat"
        ? GITHUB_PAT_REJECTED_TEXT
        : GITHUB_REJECTED_TEXT;
    if (status === 403 || status === 429)
      return "GitHub refused the request: permission, SSO or rate limit.";
    if (error instanceof GithubWriteHttpError && status >= 400 && status < 500)
      return reasonsText(
        error.reasons,
        `GitHub refused the change (HTTP ${status})`,
      );
    if (status === 404)
      return route.patUnavailable
        ? GITHUB_NOT_FOUND_PAT_UNAVAILABLE_TEXT
        : GITHUB_NOT_FOUND_TEXT;
    return `GitHub answered HTTP ${status}.`;
  }
  if (error instanceof GithubWriteGraphqlError)
    return reasonsText(error.reasons, "GitHub refused the change");
  if (error instanceof GithubOriginRefusal) return error.message;
  return phase === "apply"
    ? GITHUB_APPLY_FAILURE
    : "The request to GitHub failed.";

  function reasonsText(reasons: readonly string[], prefix: string): string {
    const text = reasons.filter((reason) => reason.trim() !== "").join("; ");
    const fallback = `${prefix}.`;
    return text
      ? vettedText(`${prefix}: ${text}`, holder, { max: 500, fallback })
      : fallback;
  }
}

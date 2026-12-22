/**
 * Why a pull-request provider read failed, as one short sentence the user can
 * act on (the Pull Requests inventory shows it beside its failure note).
 *
 * Every text is fixed here: provider answers are only MATCHED, never passed
 * on, so neither a token nor an upstream message can reach the wire. The one
 * value read out of a provider answer is a scope name, which must look like
 * one (`githubTeamScope.ts`).
 */
import { ForgejoHttpError } from "./forgejoClient.ts";
import {
  GithubAccountUnproven,
  GithubGraphqlError,
  GithubHttpError,
  GithubPrincipalChanged,
} from "./githubClient.ts";
import { githubMissingScopes } from "./githubTeamScope.ts";
import { PullRequestStateUnknownError } from "./hostingRequests.ts";

const RATE_LIMITED =
  "GitHub's rate limit is used up; the next refresh retries.";

export function pullRequestProviderFailureReason(err: unknown): string {
  if (err instanceof PullRequestStateUnknownError)
    return "The provider reported a pull request state this app does not recognize.";
  const missing = githubMissingScopes(err);
  if (missing) {
    // One scope per refused field: the first GitHub names admits it.
    const scopes = [...new Set(missing.map((admits) => admits[0]!))];
    return `The GitHub token lacks the ${scopes.join(" and ")} scope${scopes.length > 1 ? "s" : ""}.`;
  }
  if (err instanceof GithubGraphqlError)
    return err.reasons.some((reason) => /rate limit/i.test(reason))
      ? RATE_LIMITED
      : "GitHub refused the pull request query.";
  if (err instanceof GithubHttpError) {
    if (err.status === 401)
      return "GitHub rejected the token; it may have expired or been revoked.";
    if (err.rateExhausted || err.rateLimitedRefusal || err.status === 429)
      return RATE_LIMITED;
    if (err.status === 403 && /SAML/.test(err.responseText ?? ""))
      return "The GitHub token is not authorized for this organization's single sign-on.";
    if (err.status === 403)
      return "GitHub refused the token access to this repository.";
    if (err.status === 404)
      return "GitHub cannot find this repository, or the token cannot see it.";
    if (err.status >= 500)
      return `GitHub is not answering (HTTP ${err.status}).`;
    return `GitHub answered HTTP ${err.status}.`;
  }
  if (
    err instanceof GithubPrincipalChanged ||
    err instanceof GithubAccountUnproven
  )
    return err.message;
  if (err instanceof ForgejoHttpError) {
    if (err.status === 401)
      return "Forgejo rejected the token; it may have expired or been revoked.";
    if (err.status === 403)
      return "Forgejo refused the token access to this repository.";
    if (err.status === 404)
      return "Forgejo cannot find this repository, or the token cannot see it.";
    return `Forgejo answered HTTP ${err.status}.`;
  }
  if (
    err instanceof Error &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  )
    return "The provider did not answer in time.";
  return "The provider could not be read.";
}

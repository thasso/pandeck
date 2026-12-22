/**
 * Why a pull-request provider read failed, as one short sentence the user can
 * act on (the Pull Requests inventory shows it beside its failure note), and
 * the line the server log gets for it.
 *
 * Every text is fixed here: provider answers are only MATCHED, never passed
 * on, so neither a token nor an upstream message (which a provider or a proxy
 * may echo a credential into) reaches the wire or the log. The one value
 * taken from a provider answer is a scope name, and only one of
 * {@link GITHUB_SCOPES}, GitHub's own literal scope names.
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

/** GitHub's classic token scopes; a refusal naming another is not echoed. */
const GITHUB_SCOPES = new Set([
  "repo",
  "repo:status",
  "repo_deployment",
  "public_repo",
  "repo:invite",
  "security_events",
  "workflow",
  "write:packages",
  "read:packages",
  "delete:packages",
  "admin:org",
  "write:org",
  "read:org",
  "manage_runners:org",
  "admin:public_key",
  "write:public_key",
  "read:public_key",
  "admin:repo_hook",
  "write:repo_hook",
  "read:repo_hook",
  "admin:org_hook",
  "gist",
  "notifications",
  "user",
  "read:user",
  "user:email",
  "user:follow",
  "delete_repo",
  "write:discussion",
  "read:discussion",
  "admin:enterprise",
  "manage_runners:enterprise",
  "manage_billing:enterprise",
  "read:enterprise",
  "audit_log",
  "read:audit_log",
  "codespace",
  "codespace:secrets",
  "copilot",
  "manage_billing:copilot",
  "project",
  "read:project",
  "admin:gpg_key",
  "write:gpg_key",
  "read:gpg_key",
  "admin:ssh_signing_key",
  "write:ssh_signing_key",
  "read:ssh_signing_key",
]);

const RATE_LIMITED =
  "GitHub's rate limit is used up; the next refresh retries.";

export function pullRequestProviderFailureReason(err: unknown): string {
  if (err instanceof PullRequestStateUnknownError)
    return "The provider reported a pull request state this app does not recognize.";
  const missing = githubMissingScopes(err);
  if (missing) {
    // One scope per refused field: the first GitHub names admits it.
    const scopes = [...new Set(missing.map((admits) => admits[0]!))];
    return scopes.every((scope) => GITHUB_SCOPES.has(scope))
      ? `The GitHub token lacks the ${scopes.join(" and ")} scope${scopes.length > 1 ? "s" : ""}.`
      : "The GitHub token lacks a scope this read needs.";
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

/**
 * The server log's line for a failed provider read: the user's sentence plus
 * the error's class and HTTP status, fixed texts only. Two failures with the
 * same line are the same cause for "log once per cause".
 */
export function pullRequestProviderFailureLog(err: unknown): string {
  const kind =
    err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name)
      ? err.name
      : "Error";
  const status =
    err instanceof GithubHttpError || err instanceof ForgejoHttpError
      ? ` ${err.status}`
      : "";
  return `${pullRequestProviderFailureReason(err)} (${kind}${status})`;
}

/**
 * The user's own GitHub token as the edge reads it (Task-1447, Task-1448):
 * the vault's cached access view of the user's GitHub record, from
 * `integrations.get {userId, "github"}`, and nothing else. Both the push route
 * (`gitPushRoute.ts`) and `github.api` (`githubApi.ts`) take it from here, so
 * they accept exactly the same view and read the same outcomes.
 *
 * The token is held in memory for one request and never logged; a caller
 * shows only the outcome's fixed word.
 */
import { isGithubLogin } from "./vaultMethods.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const ACCESS_TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;

/** Why the vault gave no usable GitHub view. */
export type GithubUserProblem =
  "not_connected" | "reconnect" | "vault_locked" | "vault_unavailable";

export type GithubUserToken =
  | { ok: true; login: string; accessToken: string }
  | { ok: false; problem: GithubUserProblem };

/**
 * The user's login and token from a `github-oauth` access view, else why
 * not: an absent record is `not_connected`, a rejected one `reconnect`, a
 * locked vault `vault_locked`, and anything else, a malformed view included,
 * `vault_unavailable`.
 */
export function githubUserToken(record: IntegrationRecord): GithubUserToken {
  if (!record.ok) {
    if ("absent" in record) return { ok: false, problem: "not_connected" };
    if ("rejected" in record) return { ok: false, problem: "reconnect" };
    if ("locked" in record) return { ok: false, problem: "vault_locked" };
    return { ok: false, problem: "vault_unavailable" };
  }
  let view: unknown;
  try {
    view = JSON.parse(record.credential);
  } catch {
    return { ok: false, problem: "vault_unavailable" };
  }
  const { kind, login, accessToken } = (view ?? {}) as Record<string, unknown>;
  return kind === "github-oauth" &&
    isGithubLogin(login) &&
    typeof accessToken === "string" &&
    ACCESS_TOKEN_RE.test(accessToken)
    ? { ok: true, login, accessToken }
    : { ok: false, problem: "vault_unavailable" };
}

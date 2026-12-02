/**
 * The vault's GitHub access view on the edge (Task-1449):
 * `{kind: "github-oauth", login, accessToken}`, decoded and checked whenever
 * a GitHub read runs and never stored here. The same rule as
 * `gateway/githubUserToken.ts` (the push route and `github.api`), which
 * `gatewayTools/` may not import; one test feeds both the same views.
 * Import-free.
 */

/** The decoded view; `accessToken` only ever goes to `api.github.com`. */
export interface GithubCredential {
  login: string;
  accessToken: string;
}

const GITHUB_KIND = "github-oauth";
/** As the vault checks a login (`gateway/vaultMethods.ts`). */
const LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
/** Printable ASCII without space, as `githubUserToken.ts` takes it. */
const ACCESS_TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;

/** The vault's answer, checked again; undefined on any failure. */
export function decodeGithubCredential(
  text: string,
): GithubCredential | undefined {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return undefined;
  const { kind, login, accessToken } = input as Record<string, unknown>;
  return kind === GITHUB_KIND &&
    typeof login === "string" &&
    LOGIN_RE.test(login) &&
    typeof accessToken === "string" &&
    ACCESS_TOKEN_RE.test(accessToken)
    ? { login, accessToken }
    : undefined;
}

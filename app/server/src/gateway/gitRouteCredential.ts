/**
 * The one credential the edge's git route sends to github.com for a
 * request, or the fixed refusal.
 *
 * A PAT-only edge reads P first and applies R0 against U for both services.
 * It never checks App coverage or asks for an installation token.
 *
 * Otherwise use rule G (Task-1567 plan v02 §1, §4):
 * - U, the user's GitHub connection, is read first for both services: absent
 *   → `not-connected` (never the PAT), rejected → `reconnect`, locked →
 *   `vault-locked`, anything else unusable → `vault-unavailable`. Its token
 *   is decoded as today (`githubUserToken`, which takes a pre-1.4 id-less
 *   view); its identity only when R0 must run.
 * - P, the `github-pat` record, is read only with the switch on; the PAT is
 *   a candidate only when it decodes `ok`.
 * - C′ (`githubCoverage.ts`) runs only for a candidate PAT.
 * - Push: the user's token, except C′ `uncovered` → R0 → the PAT. Never an
 *   installation token.
 * - Fetch: without a candidate PAT, or C′ `covered`, a read installation
 *   token for the one repository (vault `githubToken`); C′ `unknown` →
 *   `coverage-unknown`; C′ `uncovered` → R0 → the PAT.
 *
 * The vault calls take no abort signal: the caller's gate slot is held until
 * the vault answers or times out (as `gitCredentialFor`). Only C′'s own
 * sockets, the edge's, take `signal`. Nothing here logs; an authorization
 * value goes only to the caller.
 */
import { githubCoverage, type GithubCoverage } from "./githubCoverage.ts";
import {
  githubConnectionOf,
  githubPatIdentity,
  githubPatOf,
  type GithubPatRecord,
} from "./githubPat.ts";
import { githubUserToken, type GithubUserProblem } from "./githubUserToken.ts";
import type { GitPushRefusal, GitService } from "./gitPush.ts";
import type { IntegrationRecord, VaultPort } from "./vaultPort.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";

/** Which credential the route sent; the line shows this word only. */
export type GitRouteCredentialKind = "user" | "pat" | "installation";

export type GitRouteCredential =
  | { kind: GitRouteCredentialKind; authorization: string }
  | { refusal: GitPushRefusal };

export interface GitRouteCredentialDeps {
  vault: Pick<VaultPort, "integrationGet" | "githubToken">;
  /** The edge's `githubPersonalTokens` switch (Task-1566). */
  githubPersonalTokens: boolean;
  /** The PAT switch is on and the edge has no GitHub App preset. */
  githubPatOnly?: boolean | undefined;
  /** Rule C′; a test seam, `githubCoverage` against `githubApiEndpoint` by default. */
  coverage?:
    | ((
        accessToken: string,
        name: { owner: string; repo: string },
        signal: AbortSignal,
      ) => Promise<GithubCoverage>)
    | undefined;
  /** Where C′ connects for api.github.com (tests); TLS still checks the name. */
  githubApiEndpoint?: TokenEndpoint | undefined;
}

const USER_REFUSALS: Record<GithubUserProblem, GitPushRefusal> = {
  not_connected: "not-connected",
  reconnect: "reconnect",
  vault_locked: "vault-locked",
  vault_unavailable: "vault-unavailable",
};

const basic = (user: string, password: string): string =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

/** A vault read that never rejects. */
const read = (
  vault: GitRouteCredentialDeps["vault"],
  userId: string,
  integration: "github" | "github-pat",
): Promise<IntegrationRecord> =>
  vault
    .integrationGet(userId, integration)
    .catch((): IntegrationRecord => ({ ok: false, unavailable: true }));

function provenPat(
  pat: GithubPatRecord,
  connection: IntegrationRecord,
): GitRouteCredential {
  // R0: no connection, or the connection names the PAT's own account.
  switch (githubPatIdentity(githubConnectionOf(connection), pat.githubUserId)) {
    case "proven":
      return { kind: "pat", authorization: basic(pat.login, pat.token) };
    case "other_user":
      return { refusal: "pat-other-user" };
    case "unproven":
      return { refusal: "identity-unproven" };
    case "locked":
      return { refusal: "vault-locked" };
    case "unavailable":
      return { refusal: "vault-unavailable" };
  }
}

export async function resolveGitRouteCredential(
  deps: GitRouteCredentialDeps,
  userId: string,
  name: { owner: string; repo: string },
  service: GitService,
  signal: AbortSignal,
): Promise<GitRouteCredential> {
  if (deps.githubPatOnly) {
    const pat = githubPatOf(await read(deps.vault, userId, "github-pat"));
    switch (pat.kind) {
      case "absent":
        return { refusal: "pat-missing" };
      case "locked":
        return { refusal: "vault-locked" };
      case "unavailable":
        return { refusal: "vault-unavailable" };
      case "ok":
        return provenPat(pat.record, await read(deps.vault, userId, "github"));
    }
  }

  const connection = await read(deps.vault, userId, "github");
  const user = githubUserToken(connection);
  if (!user.ok) return { refusal: USER_REFUSALS[user.problem] };

  let pat: GithubPatRecord | undefined;
  if (deps.githubPersonalTokens) {
    const record = githubPatOf(await read(deps.vault, userId, "github-pat"));
    if (record.kind === "ok") pat = record.record;
  }
  const coverage: GithubCoverage | undefined = pat
    ? await (deps.coverage ?? defaultCoverage(deps))(
        user.accessToken,
        { owner: name.owner, repo: name.repo },
        signal,
      )
    : undefined;

  if (pat && coverage === "uncovered") return provenPat(pat, connection);

  if (service === "receive-pack")
    // Push: no PAT candidate, `covered` or `unknown`: today's user token.
    return {
      kind: "user",
      authorization: basic(user.login, user.accessToken),
    };

  // Fetch.
  if (coverage === "unknown") return { refusal: "coverage-unknown" };
  const token = await deps.vault
    .githubToken(userId, { owner: name.owner, repo: name.repo })
    .catch(() => ({ ok: false, unavailable: true }) as const);
  if (token.ok)
    return {
      kind: "installation",
      authorization: basic("x-access-token", token.token),
    };
  if ("denied" in token)
    return { refusal: coverage === "covered" ? "no-read" : "uncovered" };
  if ("absent" in token) return { refusal: "not-connected" };
  if ("rejected" in token) return { refusal: "reconnect" };
  if ("locked" in token) return { refusal: "vault-locked" };
  return { refusal: "vault-unavailable" };
}

function defaultCoverage(deps: GitRouteCredentialDeps) {
  return (
    accessToken: string,
    name: { owner: string; repo: string },
    signal: AbortSignal,
  ): Promise<GithubCoverage> =>
    githubCoverage(accessToken, name, {
      endpoint: deps.githubApiEndpoint,
      signal,
    });
}

/**
 * GitHub GraphQL reads that select requested-reviewer TEAMS, for a token that
 * may lack the `read:org` scope.
 *
 * Every field of a `Team` object — even `id` — needs `read:org` (or
 * `read:discussion`), and GitHub refuses the WHOLE query when one selected
 * field is out of scope: a classic token with only `repo` could not list a
 * single pull request. A refused read is asked again without the Team
 * selection. In that answer GitHub returns each team request as a NULL
 * `requestedReviewer`, with no `__typename` (verified live), so it cannot be
 * told apart from any other reviewer the token cannot see: never test for
 * `__typename === "Team"` there. Callers count those unnamed reviewers and
 * report team requests as unknown, never as "no team".
 *
 * The refusal is remembered per principal for {@link TEAM_FIELDS_REFUSED_MS},
 * so a token without the scope pays one refused query an hour rather than one
 * per read, and a token later granted the scope is asked again within the
 * hour without a restart.
 *
 * These are the Pull Requests inventory's reads. The review request Watch's
 * scan (`githubReviewRequests` in `gitHosting.ts`) shares only
 * {@link githubTeamFieldRefusal}: it never uses this cache or best-effort
 * answer, and fails a team choice instead of omitting teams.
 */
import {
  GithubGraphqlError,
  githubGraphql,
  githubPrincipal,
  type GithubApiConfig,
} from "./githubClient.ts";

const TEAM_FIELDS_REFUSED_MS = 60 * 60_000;

/** Principal -> when GitHub last refused its Team fields. */
const teamFieldsRefused = new Map<string, number>();

/**
 * GitHub's refusal of a field for a missing token scope, which names the
 * scopes that would admit it. Only that list is ever read out of the text.
 */
const SCOPE_REFUSAL =
  /has not been granted the required scopes[\s\S]*?requires one of the following scopes: \[([^\]]*)\]/;

/** The scopes one GitHub refusal names, each a bare scope name, or none. */
function refusedScopes(reason: string): string[] {
  const list = SCOPE_REFUSAL.exec(reason)?.[1];
  if (list === undefined) return [];
  return list
    .split(",")
    .map((scope) => scope.trim().replace(/^'|'$/g, ""))
    .filter((scope) => /^[a-z][a-z_:]{0,40}$/.test(scope));
}

/**
 * The scopes a GraphQL refusal says the token lacks, when EVERY error of the
 * answer is a missing-scope refusal: each refused field's admitting scopes,
 * deduplicated. `undefined` for any other failure, a mixed one, or one whose
 * errors were not all kept whole (`reasonsComplete`): an error the list lost
 * could be of another kind.
 */
export function githubMissingScopes(err: unknown): string[][] | undefined {
  if (!(err instanceof GithubGraphqlError) || !err.reasonsComplete)
    return undefined;
  const seen = new Map<string, string[]>();
  for (const reason of err.reasons) {
    const scopes = refusedScopes(reason);
    if (!scopes.length) return undefined;
    seen.set(scopes.join(","), scopes);
  }
  return [...seen.values()];
}

/**
 * Every refused field would be admitted by `read:org`: the Team fields.
 * Shared with the review request Watch scan, which reads it from its own
 * guarded answer (`gitHosting.ts`) and never through this module's cache.
 */
export function githubTeamFieldRefusal(err: unknown): boolean {
  const missing = githubMissingScopes(err);
  return (
    missing !== undefined &&
    missing.every((scopes) => scopes.includes("read:org"))
  );
}

/**
 * A stateless config shares one principal with every other stateless config,
 * whose tokens may differ: its refusal is not remembered for them.
 */
function remembers(config: GithubApiConfig): boolean {
  return !("token" in config) || !config.stateless;
}

/**
 * Whether GitHub refused this config's Team fields within the last hour, so
 * its reads leave them out (team review requests unknown).
 */
function githubTeamFieldsRefused(config: GithubApiConfig): boolean {
  if (!remembers(config)) return false;
  const principal = githubPrincipal(config);
  const at = teamFieldsRefused.get(principal);
  if (at === undefined) return false;
  if (Date.now() - at < TEAM_FIELDS_REFUSED_MS) return true;
  teamFieldsRefused.delete(principal);
  return false;
}

/**
 * One GraphQL read whose document selects Team fields when `query(true)` and
 * none when `query(false)`. `teams` says which document answered: false means
 * every team request came back as a NULL `requestedReviewer` without a
 * `__typename`, so team requests are unknown. Any failure other than the
 * Team-field scope refusal throws as from `githubGraphql`, and so does one of
 * the team-free document.
 */
export async function githubGraphqlWithTeams<T>(
  config: GithubApiConfig,
  query: (teams: boolean) => string,
  variables: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ data: T; teams: boolean }> {
  if (!githubTeamFieldsRefused(config)) {
    try {
      return {
        data: await githubGraphql<T>(config, query(true), variables, signal),
        teams: true,
      };
    } catch (err) {
      if (!githubTeamFieldRefusal(err)) throw err;
      // Remembered for whoever ANSWERED the refusal: through the gateway the
      // login can change between asking and answering, and another
      // account's refusal must not hide this one's teams.
      const principal = (err as GithubGraphqlError).principal;
      if (remembers(config) && principal !== undefined)
        teamFieldsRefused.set(principal, Date.now());
    }
  }
  return {
    data: await githubGraphql<T>(config, query(false), variables, signal),
    teams: false,
  };
}

/** The seam a test resets between cases. */
export function resetGithubTeamScopeForTests(): void {
  teamFieldsRefused.clear();
}

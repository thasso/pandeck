/**
 * The edge's GitHub credentials for one tool call (Task-1449, Task-1566
 * plan-v03 §3): the vault's GitHub access view and the user's personal
 * access token record, each decoded and checked when a read runs and never
 * stored here, and `githubRoute`, which picks exactly one of them per call.
 *
 * The view is `{kind: "github-oauth", login, githubUserId?, accessToken}`,
 * the same rule as `gateway/githubUserToken.ts`; the token record is
 * `{kind: "github-pat", v: 1, login, githubUserId, tokenKind, token,
 * addedAt}`, the same rule as `gateway/githubPat.ts`. `gatewayTools/` may
 * import neither; one test feeds both sides the same texts.
 *
 * Rule R (plan-v03 §3): the token is chosen only when its identity is
 * proven, the GitHub connection absent or naming the same GitHub user id
 * (R0, fails closed); a repository-scoped read asks GitHub once, with the
 * user token only, whether that token sees the repository (R1); every
 * request of the call uses the one routed credential (R2); unscoped reads
 * use the token when it is usable and proven (R3). A refused route sends
 * no token request, and one whose identity is unproven sends no request.
 */
import {
  GITHUB_API_BASE,
  githubRequest,
  type GithubTokenConfig,
} from "../githubClient.ts";
import { ToolError, abortError, raceAbort } from "./descriptor.ts";
import type { CredentialOutcome, CredentialSource } from "./toolCredential.ts";

/** The decoded view; `accessToken` only ever goes to `api.github.com`. */
export interface GithubCredential {
  login: string;
  /** The GitHub user id; a 1.4 vault's view carries it (Task-1566). */
  githubUserId?: number;
  accessToken: string;
}

const GITHUB_KIND = "github-oauth";
const GITHUB_PAT_KIND = "github-pat";
/** As the vault checks a login (`gateway/vaultMethods.ts`). */
const LOGIN_RE = /^[A-Za-z0-9-]{1,39}$/;
/** Printable ASCII without space, as `githubUserToken.ts` takes it. */
const ACCESS_TOKEN_RE = /^[\x21-\x7e]{1,4096}$/;
/** GitHub's two personal token shapes, as `gateway/githubPat.ts` has them. */
const CLASSIC_RE = /^ghp_[A-Za-z0-9]{36,251}$/;
const FINE_GRAINED_RE = /^github_pat_[A-Za-z0-9_]{22,240}$/;

function isGithubId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function objectOf(text: string): Record<string, unknown> | undefined {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined;
}

/**
 * The vault's answer, checked again; undefined on any failure. A
 * `githubUserId` that is not a GitHub id is left out, as
 * `githubUserToken.ts` ignores it: identity then stays unproven.
 */
export function decodeGithubCredential(
  text: string,
): GithubCredential | undefined {
  const input = objectOf(text);
  if (!input) return undefined;
  const { kind, login, githubUserId, accessToken } = input;
  return kind === GITHUB_KIND &&
    typeof login === "string" &&
    LOGIN_RE.test(login) &&
    typeof accessToken === "string" &&
    ACCESS_TOKEN_RE.test(accessToken)
    ? {
        login,
        ...(isGithubId(githubUserId) ? { githubUserId } : {}),
        accessToken,
      }
    : undefined;
}

/** The user's personal access token, decoded for one call. */
export interface GithubPat {
  login: string;
  githubUserId: number;
  token: string;
}

/** The edge's `github-pat` record, checked again; undefined on any failure. */
export function decodeGithubPat(text: string): GithubPat | undefined {
  const input = objectOf(text);
  if (!input) return undefined;
  const { kind, v, login, githubUserId, tokenKind, token, addedAt } = input;
  const shape =
    tokenKind === "classic"
      ? CLASSIC_RE
      : tokenKind === "fine-grained"
        ? FINE_GRAINED_RE
        : undefined;
  return kind === GITHUB_PAT_KIND &&
    v === 1 &&
    typeof login === "string" &&
    LOGIN_RE.test(login) &&
    isGithubId(githubUserId) &&
    shape !== undefined &&
    typeof token === "string" &&
    shape.test(token) &&
    typeof addedAt === "number" &&
    Number.isFinite(addedAt) &&
    addedAt > 0
    ? { login, githubUserId, token }
    : undefined;
}

/** The GitHub connection for one call (plan-v03 §3 "U"). */
type GithubUser =
  | { kind: "ok"; credential: GithubCredential }
  | { kind: "absent" }
  | { kind: "rejected" }
  | { kind: "locked" }
  /** No answer, or (with the token switch on) a view that does not decode. */
  | { kind: "unavailable" }
  /**
   * A view that does not decode with the switch off: PR6's own text. With
   * the switch on it reads as `unavailable` (plan-v03 §3 "U").
   */
  | { kind: "malformed" };

/** The personal access token for one call (plan-v03 §3 "P"). */
type GithubPatState =
  | { kind: "off" }
  /** No record, or a vault older than 1.4. */
  | { kind: "absent" }
  | { kind: "ok"; pat: GithubPat }
  | { kind: "locked" }
  /** No answer, or a record that does not decode. */
  | { kind: "unavailable" };

/** The route's log word (plan-v03 §3 "Log"). */
export type GithubRouteWord =
  "user" | "pat" | "none" | "other_user" | "unproven" | "pat_unavailable";

/**
 * A call's GitHub credentials (O1): each read from the vault at most once
 * per call; neither method rejects.
 */
export interface GithubAccess {
  user(): Promise<GithubUser>;
  pat(): Promise<GithubPatState>;
  coverage?: NonNullable<CredentialSource["githubCoverage"]>;
  /** Logs the call's one route line by its fixed word. */
  routed(word: GithubRouteWord): void;
}

/** `pending`'s outcome, or `unavailable` on a throw or the call's abort. */
async function settled(
  pending: Promise<CredentialOutcome>,
  signal: AbortSignal,
): Promise<CredentialOutcome> {
  try {
    return await raceAbort(pending, signal);
  } catch {
    return { ok: false, unavailable: true };
  }
}

export function githubAccessOf(
  source: CredentialSource,
  signal: AbortSignal,
  routed: (word: GithubRouteWord) => void,
): GithubAccess {
  let user: Promise<GithubUser> | undefined;
  let pat: Promise<GithubPatState> | undefined;
  const githubPat = source.githubPat?.bind(source);
  const coverage = source.githubCoverage?.bind(source);
  return {
    user: () =>
      (user ??= settled(source.credential("github", signal), signal).then(
        (outcome): GithubUser => {
          if (outcome.ok) {
            const credential = decodeGithubCredential(outcome.credential);
            if (credential) return { kind: "ok", credential };
            return githubPat ? { kind: "unavailable" } : { kind: "malformed" };
          }
          if ("absent" in outcome) return { kind: "absent" };
          if ("rejected" in outcome) return { kind: "rejected" };
          if ("locked" in outcome) return { kind: "locked" };
          return { kind: "unavailable" };
        },
      )),
    pat: () =>
      (pat ??= !githubPat
        ? Promise.resolve({ kind: "off" })
        : settled(githubPat(signal), signal).then((outcome): GithubPatState => {
            if (outcome.ok) {
              const decoded = decodeGithubPat(outcome.credential);
              return decoded
                ? { kind: "ok", pat: decoded }
                : { kind: "unavailable" };
            }
            if ("absent" in outcome) return { kind: "absent" };
            if ("locked" in outcome) return { kind: "locked" };
            return { kind: "unavailable" };
          })),
    ...(coverage ? { coverage } : {}),
    routed,
  };
}

// --- texts -----------------------------------------------------------------

/** PR6's credential texts, unchanged. */
const GITHUB_NOT_CONNECTED_TEXT =
  "GitHub is not connected for this user; connect it on the gateway's page.";
/**
 * GitHub's `rejected` text; the GitHub reads also answer it for a 401 under
 * the user token, a token GitHub no longer takes.
 */
export const GITHUB_REJECTED_TEXT =
  "GitHub rejected the credential; reconnect GitHub on the gateway's page.";
const GITHUB_INVALID_TEXT =
  "The stored GitHub credential is invalid; reconnect GitHub on the gateway's page.";
/** The shared vault texts (T4 when it is the token's record). */
const VAULT_LOCKED_TEXT = "The vault is locked.";
const VAULT_UNAVAILABLE_TEXT = "The vault did not answer; try again.";
/** T1: a 401 under the personal access token. */
export const GITHUB_PAT_REJECTED_TEXT =
  "GitHub rejected the personal access token; replace it on the gateway's page.";
/** T2: the token is another GitHub account's than the connection. */
const GITHUB_PAT_OTHER_USER_TEXT =
  "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway's page.";
/** T3: the connection cannot prove whose the token is. */
const GITHUB_IDENTITY_UNPROVEN_TEXT =
  "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway's page.";
/** T6: a 404, whichever credential asked. */
export const GITHUB_NOT_FOUND_TEXT =
  "GitHub found nothing there, or your GitHub credentials on the gateway cannot see it.";
/** T5: a 404 under the user token while the token's record is unusable. */
export const GITHUB_NOT_FOUND_PAT_UNAVAILABLE_TEXT =
  "GitHub found nothing there, or your GitHub connection cannot see it, and the personal access token on the gateway is unavailable right now.";
/** T-N1: a PAT-only read where the edge takes no personal access token. */
const GITHUB_PAT_OFF_TEXT =
  "Notifications need a personal access token on the gateway, and this gateway does not accept personal access tokens.";
/** T-N2: a PAT-only read and no personal access token stored. */
const GITHUB_PAT_ABSENT_TEXT =
  "Notifications need a classic personal access token with the notifications scope; add one on the gateway's page (GitHub does not let the GitHub App read notifications).";

// --- the route -------------------------------------------------------------

/** One call's credential, chosen once before its first content request. */
export interface GithubRoute {
  /** Stateless: the shared client keeps nothing of it (`githubClient.ts`). */
  config: GithubTokenConfig;
  /** The login of the credential used; `github_org_activity` reads as it. */
  login: string;
  via: "user" | "pat";
  /** The user token was routed because the token's record was unusable (T5). */
  patUnavailable?: true;
}

const routeOf = (
  token: string,
  login: string,
  via: "user" | "pat",
  patUnavailable = false,
): GithubRoute => ({
  config: { token, apiBaseUrl: GITHUB_API_BASE, stateless: true },
  login,
  via,
  ...(patUnavailable ? { patUnavailable: true as const } : {}),
});

/** The preflight's verdict; any other status throws for the caller's text. */
type Preflight = "visible" | "not_visible";

/**
 * R1's preflight: `GET /repos/{owner}/{repo}` with the user token only,
 * redirects followed only within the API's origin (stateless config). A 2xx
 * means the user token sees the repository; 404 or 401 that it does not.
 * Any other status or failure throws, and the caller answers its PR6 text.
 */
async function preflight(
  user: GithubCredential,
  target: { owner: string; repo: string },
  signal: AbortSignal,
): Promise<Preflight> {
  const response = await githubRequest<unknown>(
    routeOf(user.accessToken, user.login, "user").config,
    "GET",
    `/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}`,
    { signal, acceptStatuses: [401, 404] },
  );
  return response.status === 401 || response.status === 404
    ? "not_visible"
    : "visible";
}

/** The failure a route answers, its log word first. */
function refuse(
  access: GithubAccess,
  word: GithubRouteWord,
  text: string,
): never {
  access.routed(word);
  throw new ToolError(text);
}

/**
 * U's own failure text: locked, unavailable or (switch off, PR6) a view that
 * does not decode.
 */
function userFailureText(user: GithubUser): string | undefined {
  switch (user.kind) {
    case "locked":
      return VAULT_LOCKED_TEXT;
    case "unavailable":
      return VAULT_UNAVAILABLE_TEXT;
    case "malformed":
      return GITHUB_INVALID_TEXT;
    default:
      return undefined;
  }
}

/** T4 for the token's own record. */
const patUnavailableText = (pat: { kind: "locked" | "unavailable" }) =>
  pat.kind === "locked" ? VAULT_LOCKED_TEXT : VAULT_UNAVAILABLE_TEXT;

/**
 * Rule R for one call: the one credential every request of it uses, or a
 * fixed-text `ToolError`. `target` is the repository of a repository-scoped
 * read (R1); without it the read is unscoped (R3). Logs one route line.
 * The preflight's own failures are thrown as they are, for the read's
 * failure texts; an abort is thrown as one.
 */
export async function githubRoute(
  access: GithubAccess,
  signal: AbortSignal,
  target?: { owner: string; repo: string },
): Promise<GithubRoute> {
  const user = await access.user();
  if (signal.aborted) throw abortError();
  // U locked, unavailable or malformed: its own text, whatever P is.
  const failure = userFailureText(user);
  if (failure !== undefined) refuse(access, "none", failure);
  const pat = await access.pat();
  if (signal.aborted) throw abortError();

  if (user.kind === "absent") {
    if (pat.kind === "ok") {
      // Identity proven by absence: the token, no preflight.
      access.routed("pat");
      return routeOf(pat.pat.token, pat.pat.login, "pat");
    }
    if (pat.kind === "locked" || pat.kind === "unavailable")
      refuse(access, "pat_unavailable", patUnavailableText(pat));
    refuse(access, "none", GITHUB_NOT_CONNECTED_TEXT);
  }
  if (user.kind === "rejected") {
    if (pat.kind === "ok")
      refuse(access, "unproven", GITHUB_IDENTITY_UNPROVEN_TEXT);
    if (pat.kind === "locked" || pat.kind === "unavailable")
      refuse(access, "pat_unavailable", patUnavailableText(pat));
    refuse(access, "none", GITHUB_REJECTED_TEXT);
  }
  if (user.kind !== "ok") throw new Error("unreachable GitHub user outcome");
  const credential = user.credential;
  const asUser = (patUnavailable = false): GithubRoute => {
    access.routed("user");
    return routeOf(
      credential.accessToken,
      credential.login,
      "user",
      patUnavailable,
    );
  };

  if (pat.kind === "off" || pat.kind === "absent") return asUser();
  if (pat.kind === "locked" || pat.kind === "unavailable") {
    // PD11: never the user token for an unscoped read; a scoped read keeps
    // it, and its not-found text names the unusable token (T5).
    if (!target) refuse(access, "pat_unavailable", patUnavailableText(pat));
    return asUser(true);
  }
  // A view without an id cannot prove whose the token is: as malformed.
  if (credential.githubUserId === undefined)
    refuse(access, "none", VAULT_UNAVAILABLE_TEXT);
  const same = credential.githubUserId === pat.pat.githubUserId;
  const asPat = (): GithubRoute => {
    access.routed("pat");
    return routeOf(pat.pat.token, pat.pat.login, "pat");
  };
  if (!target) {
    if (!same) refuse(access, "other_user", GITHUB_PAT_OTHER_USER_TEXT);
    return asPat();
  }
  let seen: Preflight;
  try {
    seen = await preflight(credential, target, signal);
  } catch (err) {
    access.routed("none");
    throw err;
  }
  if (signal.aborted) throw abortError();
  if (seen === "visible") return asUser();
  if (!same) refuse(access, "other_user", GITHUB_PAT_OTHER_USER_TEXT);
  return asPat();
}

/**
 * Repository writes follow the push route. Only a C′ `uncovered` verdict
 * may offer a PAT when there is an App connection, and then only with R0.
 * Do not substitute the read preflight: an uncovered public repo is visible.
 */
export async function githubWriteRoute(
  access: GithubAccess,
  signal: AbortSignal,
  target: { owner: string; repo: string },
): Promise<GithubRoute> {
  const user = await access.user();
  if (signal.aborted) throw abortError();
  const failure = userFailureText(user);
  if (failure !== undefined) refuse(access, "none", failure);
  const pat = await access.pat();
  if (signal.aborted) throw abortError();
  if (user.kind === "absent" || user.kind === "rejected") {
    if (pat.kind === "ok") {
      if (user.kind === "rejected")
        refuse(access, "unproven", GITHUB_IDENTITY_UNPROVEN_TEXT);
      access.routed("pat");
      return routeOf(pat.pat.token, pat.pat.login, "pat");
    }
    if (pat.kind === "locked" || pat.kind === "unavailable")
      refuse(access, "pat_unavailable", patUnavailableText(pat));
    refuse(
      access,
      "none",
      user.kind === "rejected"
        ? GITHUB_REJECTED_TEXT
        : GITHUB_NOT_CONNECTED_TEXT,
    );
  }
  if (user.kind !== "ok") throw new Error("unreachable GitHub user outcome");
  const { accessToken, login, githubUserId } = user.credential;
  if (pat.kind === "ok" && access.coverage) {
    const coverage = await raceAbort(
      access.coverage(accessToken, target, signal),
      signal,
    );
    if (signal.aborted) throw abortError();
    if (coverage === "uncovered") {
      if (githubUserId === undefined)
        refuse(access, "none", VAULT_UNAVAILABLE_TEXT);
      if (githubUserId !== pat.pat.githubUserId)
        refuse(access, "other_user", GITHUB_PAT_OTHER_USER_TEXT);
      access.routed("pat");
      return routeOf(pat.pat.token, pat.pat.login, "pat");
    }
  }
  access.routed("user");
  return routeOf(
    accessToken,
    login,
    "user",
    pat.kind === "locked" || pat.kind === "unavailable",
  );
}

/**
 * Rule R for a read only the personal access token can do (Task-1551 B1:
 * GitHub refuses App tokens for notifications): R's unscoped branch, except
 * that it never routes the user token. U's own failures first, as R; then
 * no token (the edge's switch off, T-N1, or none stored, T-N2) or an
 * unusable record (T4) refuses; a usable token runs only when its identity
 * is proven (R0): the connection absent, or naming the same GitHub user id.
 * A refusal sends no request. Logs one route line.
 */
export async function githubPatRoute(
  access: GithubAccess,
  signal: AbortSignal,
): Promise<GithubRoute> {
  const user = await access.user();
  if (signal.aborted) throw abortError();
  const failure = userFailureText(user);
  if (failure !== undefined) refuse(access, "none", failure);
  const pat = await access.pat();
  if (signal.aborted) throw abortError();
  if (pat.kind === "off") refuse(access, "none", GITHUB_PAT_OFF_TEXT);
  if (pat.kind === "absent") refuse(access, "none", GITHUB_PAT_ABSENT_TEXT);
  if (pat.kind !== "ok")
    refuse(access, "pat_unavailable", patUnavailableText(pat));
  if (user.kind === "rejected")
    refuse(access, "unproven", GITHUB_IDENTITY_UNPROVEN_TEXT);
  if (user.kind === "ok") {
    // A view without an id cannot prove whose the token is: as malformed.
    if (user.credential.githubUserId === undefined)
      refuse(access, "none", VAULT_UNAVAILABLE_TEXT);
    if (user.credential.githubUserId !== pat.pat.githubUserId)
      refuse(access, "other_user", GITHUB_PAT_OTHER_USER_TEXT);
  }
  access.routed("pat");
  return routeOf(pat.pat.token, pat.pat.login, "pat");
}

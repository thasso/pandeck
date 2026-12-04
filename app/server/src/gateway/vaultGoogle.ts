/**
 * The vault's Google OAuth client for a user's offline grant (Task-1573,
 * Task-1458 plan v02 PR1). The code exchange and every refresh go only to
 * `POST https://oauth2.googleapis.com/token` as form bodies with the client in
 * the body; the identity check only to `GET
 * https://openidconnect.googleapis.com/v1/userinfo` with the new access token
 * as Bearer. All through `vaultHttps.ts`: fixed host, no redirect followed,
 * bounded.
 *
 * The two endpoints classify apart. The token endpoint (`classifyToken`):
 * 2xx with a JSON object is ok; HTTP 400 with `error: "invalid_grant"` is
 * `rejected` (the code or refresh token is dead: connect again); any other
 * 4xx is `clientRefused` (the OAuth client or the request is wrong: an
 * operator's problem); 3xx, 429, 5xx, network, deadline, oversize or an
 * unreadable body are `unreachable`. Userinfo (`classifyUserinfo`): 2xx with
 * a JSON object is ok; 401, 403 and any other 4xx are `rejected`; 3xx, 429,
 * 5xx, network, deadline, oversize or an unreadable body are `unreachable`.
 * Neither reads Google's error text beyond matching `invalid_grant`.
 *
 * Google does not rotate refresh tokens: a refresh may answer none (the
 * stored one stays) or, should it ever send one, a new one the caller stores.
 * The protocol is documented, first observed by the live smoke (owner
 * override F1), so every ok answer outside the documented shape fails closed
 * as `unusable`; an exchange without a refresh token is `noRefreshToken`.
 * Nothing here keeps a token across calls or logs anything; results hold
 * only fixed words, an HTTP status or an errno code, never Google's text.
 */
import type { OAuthClient } from "./integrationClients.ts";
import {
  isToken,
  vaultCall,
  type HttpAnswer,
  type VaultEndpoint,
} from "./vaultHttps.ts";
import {
  isGoogleEmail,
  isGoogleScope,
  isGoogleSubject,
} from "./vaultMethods.ts";

const TOKEN_HOST = "oauth2.googleapis.com";
const TOKEN_PATH = "/token";
const USERINFO_HOST = "openidconnect.googleapis.com";
const USERINFO_PATH = "/v1/userinfo";
/** A day: the longest access-token lifetime the vault believes of Google. */
const MAX_GOOGLE_EXPIRES_IN_S = 86_400;

/** Where to connect instead of Google's two hosts (tests): never the URL. */
export type GoogleEndpoint = VaultEndpoint;

/** A validated token answer; held in memory only. */
interface GoogleTokens {
  accessToken: string;
  expiresInS: number;
}

type Failure =
  | { kind: "rejected" }
  | { kind: "clientRefused" }
  | { kind: "unreachable"; code: string };

export type GoogleExchangeResult =
  | {
      kind: "ok";
      tokens: GoogleTokens & { refreshToken: string; scope: string };
    }
  | { kind: "noRefreshToken" }
  | { kind: "unusable" }
  | Failure;

/**
 * A refresh's tokens: `refreshToken` only when Google sent one, `scope` only
 * when it named the grant's scopes.
 */
export type GoogleRefreshResult =
  | {
      kind: "ok";
      tokens: GoogleTokens & {
        refreshToken: string | undefined;
        scope: string | undefined;
      };
    }
  | { kind: "unusable" }
  | Failure;

export type GoogleIdentityResult =
  | { kind: "ok"; subject: string; email: string }
  | { kind: "unusable" }
  | { kind: "rejected" }
  | { kind: "unreachable"; code: string };

type Classified<F> = { kind: "ok"; body: Record<string, unknown> } | F;

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The answer's JSON object, or undefined when it is none. */
function bodyOf(text: string): Record<string, unknown> | undefined {
  try {
    return objectOf(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function isExpiresIn(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= MAX_GOOGLE_EXPIRES_IN_S
  );
}

function isBearer(value: unknown): boolean {
  return typeof value === "string" && value.toLowerCase() === "bearer";
}

/** Absent, as Google might leave a token or field out: missing, null or "". */
function isAbsent(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** 3xx (never followed), 429, 5xx and anything outside 2xx-4xx. */
function isTransient(status: number): boolean {
  return (
    status === 429 ||
    status < 200 ||
    (status >= 300 && status < 400) ||
    status >= 500
  );
}

/** The token endpoint's ok body, or its classified failure (AC5, AC8). */
function classifyToken(answer: HttpAnswer): Classified<Failure> {
  if (answer.kind === "unreachable") return answer;
  const { status } = answer;
  if (isTransient(status)) return { kind: "unreachable", code: String(status) };
  if (status >= 400) {
    return status === 400 && bodyOf(answer.body)?.error === "invalid_grant"
      ? { kind: "rejected" }
      : { kind: "clientRefused" };
  }
  const body = bodyOf(answer.body);
  return body
    ? { kind: "ok", body }
    : { kind: "unreachable", code: "bad_response" };
}

/** Userinfo's ok body, or its classified failure (AC6). */
function classifyUserinfo(
  answer: HttpAnswer,
): Classified<{ kind: "rejected" } | { kind: "unreachable"; code: string }> {
  if (answer.kind === "unreachable") return answer;
  const { status } = answer;
  if (isTransient(status)) return { kind: "unreachable", code: String(status) };
  if (status >= 400) return { kind: "rejected" };
  const body = bodyOf(answer.body);
  return body
    ? { kind: "ok", body }
    : { kind: "unreachable", code: "bad_response" };
}

function postToken(
  fields: Record<string, string>,
  endpoint: GoogleEndpoint | undefined,
): Promise<HttpAnswer> {
  const body = new URLSearchParams(fields).toString();
  return vaultCall(
    TOKEN_HOST,
    {
      method: "POST",
      path: TOKEN_PATH,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": Buffer.byteLength(body),
      },
      body,
    },
    endpoint,
  );
}

/**
 * The authorization-code exchange. Ok needs a header-safe `access_token` and
 * `refresh_token`, `expires_in` a positive integer of at most a day,
 * `token_type` Bearer in any case and `scope` a bounded string.
 */
export async function exchangeGoogleCode(
  client: OAuthClient,
  grant: { code: string; redirectUri: string },
  endpoint: GoogleEndpoint | undefined,
): Promise<GoogleExchangeResult> {
  const answer = classifyToken(
    await postToken(
      {
        grant_type: "authorization_code",
        client_id: client.clientId,
        client_secret: client.clientSecret,
        code: grant.code,
        redirect_uri: grant.redirectUri,
      },
      endpoint,
    ),
  );
  if (answer.kind !== "ok") return answer;
  const {
    access_token: access,
    refresh_token: refresh,
    expires_in: expiresIn,
    token_type: tokenType,
    scope,
  } = answer.body;
  if (isAbsent(refresh)) return { kind: "noRefreshToken" };
  if (
    !isToken(access) ||
    !isToken(refresh) ||
    !isExpiresIn(expiresIn) ||
    !isBearer(tokenType) ||
    !isGoogleScope(scope)
  )
    return { kind: "unusable" };
  return {
    kind: "ok",
    tokens: {
      accessToken: access,
      refreshToken: refresh,
      expiresInS: expiresIn,
      scope,
    },
  };
}

/**
 * One refresh with the stored token. Ok needs `access_token` and
 * `expires_in` as the exchange does; a `refresh_token`, `scope` or
 * `token_type` that is present must be valid, else the answer is `unusable`.
 */
export async function refreshGoogle(
  client: OAuthClient,
  refreshToken: string,
  endpoint: GoogleEndpoint | undefined,
): Promise<GoogleRefreshResult> {
  const answer = classifyToken(
    await postToken(
      {
        grant_type: "refresh_token",
        client_id: client.clientId,
        client_secret: client.clientSecret,
        refresh_token: refreshToken,
      },
      endpoint,
    ),
  );
  if (answer.kind !== "ok") return answer;
  const {
    access_token: access,
    refresh_token: refresh,
    expires_in: expiresIn,
    token_type: tokenType,
    scope,
  } = answer.body;
  if (
    !isToken(access) ||
    !isExpiresIn(expiresIn) ||
    (!isAbsent(refresh) && !isToken(refresh)) ||
    (scope !== undefined && !isGoogleScope(scope)) ||
    (tokenType !== undefined && !isBearer(tokenType))
  )
    return { kind: "unusable" };
  return {
    kind: "ok",
    tokens: {
      accessToken: access,
      expiresInS: expiresIn,
      refreshToken: isToken(refresh) ? refresh : undefined,
      scope,
    },
  };
}

/**
 * Whose grant `accessToken` is, per userinfo: `sub` and a verified `email`.
 * `email_verified` must be the boolean `true`.
 */
export async function googleUserinfo(
  accessToken: string,
  endpoint: GoogleEndpoint | undefined,
): Promise<GoogleIdentityResult> {
  const answer = classifyUserinfo(
    await vaultCall(
      USERINFO_HOST,
      {
        method: "GET",
        path: USERINFO_PATH,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
      },
      endpoint,
    ),
  );
  if (answer.kind !== "ok") return answer;
  const { sub, email, email_verified: verified } = answer.body;
  return isGoogleSubject(sub) && isGoogleEmail(email) && verified === true
    ? { kind: "ok", subject: sub, email }
    : { kind: "unusable" };
}

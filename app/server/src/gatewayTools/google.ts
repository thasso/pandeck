/**
 * The vault's Google access view on the edge (Task-1574): `{kind:
 * "google-oauth", subject, email, scope, accessToken, expiresAt}`, decoded
 * and checked whenever the edge reads it and never stored here. Any other
 * `kind`, a Slack view included, is refused. The bounds are the vault's
 * (`gateway/vaultMethods.ts`), the token rule Slack's. Import-free.
 */

/** The decoded access view; `accessToken` only ever goes to Google's APIs. */
export interface GoogleAccessView {
  /** The account's OIDC subject: the per-user cache key, never shown. */
  subject: string;
  email: string;
  /** The granted scopes, space-separated. */
  scope: string;
  accessToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

const GOOGLE_KIND = "google-oauth";
const SUBJECT_RE = /^[\x21-\x7e]{1,255}$/;
const MAX_EMAIL_CHARS = 320;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/u;
const CONTROL_RE = /\p{Cc}/u;
const MAX_SCOPE_CHARS = 2_048;
const MAX_ACCESS_TOKEN_CHARS = 8_192;
/** Printable ASCII without space: what fits an `Authorization` header. */
const TOKEN_RE = /^[\x21-\x7e]+$/;

/** The vault's answer, checked again; undefined on any failure. */
export function decodeGoogleAccessView(
  text: string,
): GoogleAccessView | undefined {
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input))
    return undefined;
  const { kind, subject, email, scope, accessToken, expiresAt } =
    input as Record<string, unknown>;
  if (
    kind !== GOOGLE_KIND ||
    typeof subject !== "string" ||
    !SUBJECT_RE.test(subject) ||
    typeof email !== "string" ||
    email.length > MAX_EMAIL_CHARS ||
    !EMAIL_RE.test(email) ||
    CONTROL_RE.test(email) ||
    typeof scope !== "string" ||
    scope.length > MAX_SCOPE_CHARS ||
    typeof accessToken !== "string" ||
    accessToken.length > MAX_ACCESS_TOKEN_CHARS ||
    !TOKEN_RE.test(accessToken) ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt)
  )
    return undefined;
  return { subject, email, scope, accessToken, expiresAt };
}

/**
 * The view's expiry for the host's `google view` line: UTC to the second,
 * `YYYY-MM-DDTHH:MM:SSZ`, or `unknown` past `Date`'s range. Never secret.
 */
export function googleExpiryText(expiresAt: number): string {
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * The user's GitHub personal access token on the edge (Task-1566, plan v03
 * §1-§2): its shape, the `github-pat` record the edge writes and decodes
 * (the vault keeps it opaque), the one `GET /user` that names its owner, and
 * the identity proof rule (PD7).
 *
 * Identity is proven only when the user's GitHub connection is proven absent
 * (the vault answers `absent`), or answers an ok access view whose
 * `githubUserId` equals the token's. Every other outcome of the connection
 * read (`rejected`, a malformed view, `locked`, `unavailable`, a timeout) is
 * no proof, and a token without proof is neither stored nor used.
 *
 * The token is held in memory for one request and goes only to
 * `https://api.github.com/user`; nothing here logs, and a result holds fixed
 * words, a login and an id, never GitHub's text or the token.
 */
import https from "node:https";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import { isGithubLogin } from "./vaultMethods.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

/** GitHub's two personal token formats; never the App's or OAuth's. */
export type GithubPatKind = "classic" | "fine-grained";

/**
 * GitHub's documented shapes, checked before any network call (plan §2
 * step 1): only the classic and fine-grained prefixes; a user, OAuth,
 * installation or refresh token is no personal access token.
 */
const CLASSIC_RE = /^ghp_[A-Za-z0-9]{36,251}$/;
const FINE_GRAINED_RE = /^github_pat_[A-Za-z0-9_]{22,240}$/;

/** The token's kind when it has a personal access token's shape. */
export function githubPatKind(token: unknown): GithubPatKind | undefined {
  if (typeof token !== "string") return undefined;
  if (CLASSIC_RE.test(token)) return "classic";
  if (FINE_GRAINED_RE.test(token)) return "fine-grained";
  return undefined;
}

/** A GitHub numeric id: a positive safe integer. */
function isGithubId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** The `github-pat` record, written and read by the edge only. */
export interface GithubPatRecord {
  kind: "github-pat";
  v: 1;
  login: string;
  githubUserId: number;
  tokenKind: GithubPatKind;
  token: string;
  /** Epoch milliseconds. */
  addedAt: number;
}

export function encodeGithubPatRecord(
  record: Omit<GithubPatRecord, "kind" | "v">,
): string {
  const full: GithubPatRecord = { kind: "github-pat", v: 1, ...record };
  return JSON.stringify(full);
}

/** The record in `text`, checked again; undefined for anything else. */
export function decodeGithubPatRecord(
  text: string,
): GithubPatRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { kind, v, login, githubUserId, tokenKind, token, addedAt } =
    value as Record<string, unknown>;
  if (
    kind !== "github-pat" ||
    v !== 1 ||
    !isGithubLogin(login) ||
    !isGithubId(githubUserId) ||
    (tokenKind !== "classic" && tokenKind !== "fine-grained") ||
    githubPatKind(token) !== tokenKind ||
    typeof addedAt !== "number" ||
    !Number.isFinite(addedAt) ||
    addedAt <= 0
  )
    return undefined;
  return {
    kind,
    v,
    login,
    githubUserId,
    tokenKind,
    token: token as string,
    addedAt,
  };
}

/** The user's stored token as the vault answered its record. */
export type GithubPatRead =
  | { kind: "ok"; record: GithubPatRecord }
  | { kind: "absent" }
  | { kind: "locked" }
  /** The vault did not answer, or the record does not decode. */
  | { kind: "unavailable" };

export function githubPatOf(record: IntegrationRecord): GithubPatRead {
  if (!record.ok) {
    if ("absent" in record) return { kind: "absent" };
    if ("locked" in record) return { kind: "locked" };
    return { kind: "unavailable" };
  }
  const decoded = decodeGithubPatRecord(record.credential);
  return decoded ? { kind: "ok", record: decoded } : { kind: "unavailable" };
}

/**
 * The user's GitHub connection as identity evidence: its id when the view
 * is ok and carries one, else exactly what the vault said. A view without a
 * usable `githubUserId` (an older vault's, a corrupt one) is `malformed`.
 */
export type GithubConnection =
  | { kind: "ok"; login: string; githubUserId: number }
  | { kind: "absent" }
  | { kind: "rejected" }
  | { kind: "malformed" }
  | { kind: "locked" }
  | { kind: "unavailable" };

export function githubConnectionOf(
  record: IntegrationRecord,
): GithubConnection {
  if (!record.ok) {
    if ("absent" in record) return { kind: "absent" };
    if ("rejected" in record) return { kind: "rejected" };
    if ("locked" in record) return { kind: "locked" };
    return { kind: "unavailable" };
  }
  let view: unknown;
  try {
    view = JSON.parse(record.credential);
  } catch {
    return { kind: "malformed" };
  }
  if (typeof view !== "object" || view === null || Array.isArray(view))
    return { kind: "malformed" };
  const { kind, login, githubUserId } = view as Record<string, unknown>;
  return kind === "github-oauth" &&
    isGithubLogin(login) &&
    isGithubId(githubUserId)
    ? { kind: "ok", login, githubUserId }
    : { kind: "malformed" };
}

/**
 * The proof rule (PD7) for a token of `patUserId` against the connection:
 * `proven` when the connection is absent or ok with the same id;
 * `other_user` when it is ok with another id; `unproven` when it exists but
 * cannot name its id (rejected, malformed); `locked` and `unavailable` when
 * the vault could not say.
 */
export type GithubPatIdentity =
  "proven" | "other_user" | "unproven" | "locked" | "unavailable";

export function githubPatIdentity(
  connection: GithubConnection,
  patUserId: number,
): GithubPatIdentity {
  switch (connection.kind) {
    case "absent":
      return "proven";
    case "ok":
      return connection.githubUserId === patUserId ? "proven" : "other_user";
    case "rejected":
    case "malformed":
      return "unproven";
    case "locked":
      return "locked";
    case "unavailable":
      return "unavailable";
  }
}

/** What `GET /user` said about the token. */
export type GithubPatUser =
  | { kind: "ok"; login: string; githubUserId: number }
  /** GitHub answered 401: the token is not (or no longer) valid. */
  | { kind: "rejected" }
  /** Anything else: another status, no answer, a body of another shape. */
  | { kind: "unreachable" };

const API_HOST = "api.github.com";
const API_VERSION = "2022-11-28";
/** Connect to last byte. */
const USER_TIMEOUT_MS = 8_000;
/** A `/user` answer is small; anything larger is not one. */
const MAX_USER_BYTES = 64 * 1024;

/**
 * `GET https://api.github.com/user` with the token: its owner's login and
 * id. Fixed host and TLS name (`endpoint` moves only where to connect, for
 * tests), no redirect followed, 8 s, 64 KiB. Never rejects.
 */
export function githubPatUser(
  token: string,
  endpoint?: TokenEndpoint,
  signal?: AbortSignal,
): Promise<GithubPatUser> {
  return new Promise((resolve) => {
    let settled = false;
    const req = https.request({
      host: endpoint?.connect.host ?? API_HOST,
      port: endpoint?.connect.port ?? 443,
      servername: API_HOST,
      ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
      agent: false,
      method: "GET",
      path: "/user",
      headers: {
        Host: API_HOST,
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": "pandeck-gateway",
      },
    });
    const finish = (result: GithubPatUser): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      req.destroy();
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "unreachable" });
    const timer = setTimeout(onAbort, USER_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    req.on("error", onAbort);
    req.on("response", (response) => {
      const status = response.statusCode ?? 0;
      if (status !== 200) {
        response.resume();
        finish(status === 401 ? { kind: "rejected" } : { kind: "unreachable" });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_USER_BYTES) onAbort();
        else chunks.push(chunk);
      });
      response.on("error", onAbort);
      response.on("aborted", onAbort);
      response.on("end", () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return onAbort();
        }
        const { login, id } = (body ?? {}) as Record<string, unknown>;
        finish(
          isGithubLogin(login) && isGithubId(id)
            ? { kind: "ok", login, githubUserId: id }
            : { kind: "unreachable" },
        );
      });
    });
    req.end();
  });
}

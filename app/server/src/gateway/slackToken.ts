/**
 * The user's pasted Slack user token on the edge (Task-1620, plan v02): its
 * shape, the `slack-token` record the edge writes (the vault keeps it opaque,
 * token-only and sealed; the Slack tools decode it, `gatewayTools/slack.ts`),
 * and the one `POST https://slack.com/api/auth.test` that names the token's
 * user and workspace before it is stored.
 *
 * Only a non-rotating user token (`xoxp-`) is taken (ruling OD3): a rotating
 * one (`xoxe.`), a bot, client or cookie token never reaches the network. The
 * check classifies like the vault's OAuth client (`vaultSlack.ts`): HTTP
 * 3xx, 429, 5xx, a network failure, the deadline, an oversize answer, a body
 * that is no Slack answer and Slack's transient `ok: false` words are
 * `unreachable`; any other `ok: false` and any other 4xx are `rejected`; an
 * `ok: true` body without a valid team, user and https workspace URL is
 * `invalid`.
 *
 * The token is held in memory for one request and goes only to `slack.com`;
 * nothing here logs, and a result holds fixed words and Slack's ids, never
 * Slack's text or the token.
 */
import https from "node:https";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import {
  isSlackTeamId,
  isSlackTeamName,
  isSlackUserId,
  isSlackWorkspaceHost,
} from "./vaultMethods.ts";

/** A non-rotating Slack user token (ruling OD3). */
const TOKEN_RE = /^xoxp-[0-9A-Za-z-]{10,250}$/;
const SLACK_HOST = "slack.com";
const AUTH_TEST_PATH = "/api/auth.test";
const MAX_SCOPE_CHARS = 2_048;
/** Printable ASCII: what a scope list from a header may hold. */
const SCOPE_RE = /^[\x20-\x7e]*$/;
/** Slack's `error` words that mean "try again later", not "refused". */
const TRANSIENT_ERRORS: ReadonlySet<unknown> = new Set([
  "ratelimited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);
/** Connect to last byte; inside the edge's 15 s check deadline. */
const AUTH_TEST_TIMEOUT_MS = 10_000;
/** An `auth.test` answer is small; anything larger is not one. */
const MAX_AUTH_TEST_BYTES = 64 * 1024;

/** Whether `token` has a Slack user token's shape, checked before any call. */
export function isSlackUserToken(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

/** The `slack-token` record, written by the edge only. */
interface SlackTokenRecord {
  kind: "slack-user-token";
  v: 1;
  teamId: string;
  teamName?: string;
  workspaceHost: string;
  userId: string;
  /** The token's scopes as `auth.test` named them; empty when it did not. */
  scope: string;
  accessToken: string;
  /** Epoch milliseconds. */
  addedAt: number;
}

export function encodeSlackTokenRecord(
  record: Omit<SlackTokenRecord, "kind" | "v">,
): string {
  const full: SlackTokenRecord = {
    kind: "slack-user-token",
    v: 1,
    teamId: record.teamId,
    ...(record.teamName !== undefined ? { teamName: record.teamName } : {}),
    workspaceHost: record.workspaceHost,
    userId: record.userId,
    scope: record.scope,
    accessToken: record.accessToken,
    addedAt: record.addedAt,
  };
  return JSON.stringify(full);
}

/** What `auth.test` said about the token. */
export type SlackTokenIdentity =
  | {
      kind: "ok";
      teamId: string;
      teamName?: string;
      userId: string;
      workspaceHost: string;
      scope: string;
    }
  /** Slack refused the token: `ok: false` (not transient) or a 4xx. */
  | { kind: "rejected" }
  /** No usable answer: try again later. */
  | { kind: "unreachable" }
  /** The token's shape is wrong (nothing was sent), or Slack's answer named no valid identity. */
  | { kind: "invalid" };

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function workspaceHostOf(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.host : undefined;
  } catch {
    return undefined;
  }
}

function scopeOf(header: string | string[] | undefined): string {
  return typeof header === "string" &&
    header.length <= MAX_SCOPE_CHARS &&
    SCOPE_RE.test(header)
    ? header
    : "";
}

/** A `200` answer's body and scope header, classified. */
function identityOf(text: string, scopeHeader: string | string[] | undefined) {
  let body: Record<string, unknown> | undefined;
  try {
    body = objectOf(JSON.parse(text));
  } catch {
    body = undefined;
  }
  if (body?.ok === false)
    return TRANSIENT_ERRORS.has(body.error)
      ? ({ kind: "unreachable" } as const)
      : ({ kind: "rejected" } as const);
  if (body?.ok !== true) return { kind: "unreachable" } as const;
  const { team_id: teamId, user_id: userId, team } = body;
  const workspaceHost = workspaceHostOf(body.url);
  if (
    !isSlackTeamId(teamId) ||
    !isSlackUserId(userId) ||
    !isSlackWorkspaceHost(workspaceHost)
  )
    return { kind: "invalid" } as const;
  return {
    kind: "ok",
    teamId,
    ...(isSlackTeamName(team) ? { teamName: team } : {}),
    userId,
    workspaceHost,
    scope: scopeOf(scopeHeader),
  } as const;
}

/**
 * `POST https://slack.com/api/auth.test` with the token as Bearer: whose it
 * is, its workspace and its scopes. TLS name and `Host` always `slack.com`
 * (`endpoint` moves only where to connect, for tests), no redirect followed,
 * 10 s, 64 KiB. Never rejects.
 */
export function slackTokenIdentity(
  token: string,
  endpoint?: TokenEndpoint,
  signal?: AbortSignal,
): Promise<SlackTokenIdentity> {
  if (!isSlackUserToken(token)) return Promise.resolve({ kind: "invalid" });
  return new Promise((resolve) => {
    let settled = false;
    const req = https.request({
      host: endpoint?.connect.host ?? SLACK_HOST,
      port: endpoint?.connect.port ?? 443,
      servername: SLACK_HOST,
      ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
      agent: false,
      method: "POST",
      path: AUTH_TEST_PATH,
      headers: {
        Host: SLACK_HOST,
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": 0,
        "User-Agent": "pandeck-gateway",
      },
    });
    const finish = (result: SlackTokenIdentity): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      req.destroy();
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "unreachable" });
    const timer = setTimeout(onAbort, AUTH_TEST_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    req.on("error", onAbort);
    req.on("response", (response) => {
      const status = response.statusCode ?? 0;
      if (status !== 200) {
        response.resume();
        finish(
          status >= 400 && status < 500 && status !== 429
            ? { kind: "rejected" }
            : { kind: "unreachable" },
        );
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_AUTH_TEST_BYTES) onAbort();
        else chunks.push(chunk);
      });
      response.on("error", onAbort);
      response.on("aborted", onAbort);
      response.on("end", () =>
        finish(
          identityOf(
            Buffer.concat(chunks).toString("utf8"),
            response.headers["x-oauth-scopes"],
          ),
        ),
      );
    });
    req.end();
  });
}

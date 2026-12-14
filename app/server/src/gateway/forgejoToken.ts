/**
 * The user's Forgejo access token on the edge (Task-1607, plan v03): its
 * shape, the `forgejo` record the edge writes and decodes (the vault keeps it
 * opaque, token-only and sealed), and the one `GET <baseUrl>/api/v1/user`
 * that validates it against the pinned instance and names its owner.
 *
 * The token is held in memory for one request and goes only to the pinned
 * instance; nothing here logs, and a result holds fixed words, a login and
 * an id, never Forgejo's text or the token.
 */
import https from "node:https";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import {
  forgejoInstanceOf,
  normalizeForgejoInstance,
} from "../../../shared/forgejoInstance.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

/** 1-255 printable ASCII characters, no whitespace. */
const TOKEN_RE = /^[\x21-\x7e]{1,255}$/;
/** A Forgejo user name: letters, digits, `-`, `_` and `.`. */
const LOGIN_RE = /^[A-Za-z0-9._-]{1,255}$/;

/** Whether `token` has an access token's shape, checked before any request. */
export function isForgejoToken(token: unknown): token is string {
  return typeof token === "string" && TOKEN_RE.test(token);
}

export function isForgejoLogin(value: unknown): value is string {
  return typeof value === "string" && LOGIN_RE.test(value);
}

const isForgejoUserId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The `forgejo` record, written and read by the edge only. */
export interface ForgejoTokenRecord {
  kind: "forgejo-token";
  v: 1;
  /** The pinned instance it was validated against, normalized. */
  baseUrl: string;
  login: string;
  forgejoUserId: number;
  token: string;
  /** Epoch milliseconds. */
  addedAt: number;
}

export function encodeForgejoTokenRecord(
  record: Omit<ForgejoTokenRecord, "kind" | "v">,
): string {
  const full: ForgejoTokenRecord = { kind: "forgejo-token", v: 1, ...record };
  return JSON.stringify(full);
}

/** The record in `text`, checked again; undefined for anything else. */
export function decodeForgejoTokenRecord(
  text: string,
): ForgejoTokenRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { kind, v, baseUrl, login, forgejoUserId, token, addedAt, ...rest } =
    value as Record<string, unknown>;
  if (
    Object.keys(rest).length > 0 ||
    kind !== "forgejo-token" ||
    v !== 1 ||
    typeof baseUrl !== "string" ||
    normalizeForgejoInstance(baseUrl) !== baseUrl ||
    !isForgejoLogin(login) ||
    !isForgejoUserId(forgejoUserId) ||
    !isForgejoToken(token) ||
    typeof addedAt !== "number" ||
    !Number.isFinite(addedAt) ||
    addedAt <= 0
  )
    return undefined;
  return { kind, v, baseUrl, login, forgejoUserId, token, addedAt };
}

/** The user's stored token as the vault answered its record. */
export type ForgejoTokenRead =
  | { kind: "ok"; record: ForgejoTokenRecord }
  | { kind: "absent" }
  | { kind: "locked" }
  /** The vault did not answer. */
  | { kind: "unavailable" }
  /** The vault answered a record that does not decode. */
  | { kind: "malformed" };

export function forgejoTokenOf(record: IntegrationRecord): ForgejoTokenRead {
  if (!record.ok) {
    if ("absent" in record) return { kind: "absent" };
    if ("locked" in record) return { kind: "locked" };
    return { kind: "unavailable" };
  }
  const decoded = decodeForgejoTokenRecord(record.credential);
  return decoded ? { kind: "ok", record: decoded } : { kind: "malformed" };
}

/** What `GET /api/v1/user` said about the token. */
export type ForgejoTokenUser =
  | { kind: "ok"; login: string; forgejoUserId: number }
  /** The token's shape is wrong; nothing was sent. */
  | { kind: "invalid" }
  /** Forgejo answered 401: the token is not (or no longer) valid. */
  | { kind: "rejected" }
  /** Anything else: another status, no answer, a body of another shape. */
  | { kind: "unreachable" };

/** Connect to last byte. */
const USER_TIMEOUT_MS = 8_000;
/** A `/user` answer is small; anything larger is not one. */
const MAX_USER_BYTES = 64 * 1024;

/**
 * `GET <baseUrl>/api/v1/user` with the token: its owner's login and id. TLS
 * name and `Host` from the pinned base URL (`endpoint` moves only where to
 * connect, for tests), no redirect followed, 8 s, 64 KiB. Never rejects.
 */
export function forgejoTokenUser(
  baseUrl: string,
  token: string,
  endpoint?: TokenEndpoint,
  signal?: AbortSignal,
): Promise<ForgejoTokenUser> {
  const instance = forgejoInstanceOf(baseUrl);
  if (!instance || !isForgejoToken(token))
    return Promise.resolve({ kind: "invalid" });
  return new Promise((resolve) => {
    let settled = false;
    const { servername } = instance;
    const req = https.request({
      host: endpoint?.connect.host ?? instance.hostname,
      port: endpoint?.connect.port ?? instance.port,
      ...(servername !== undefined ? { servername } : {}),
      ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
      agent: false,
      method: "GET",
      path: `${instance.basePath}/api/v1/user`,
      headers: {
        Host: instance.host,
        Authorization: `token ${token}`,
        Accept: "application/json",
        "User-Agent": "pandeck-gateway",
      },
    });
    const finish = (result: ForgejoTokenUser): void => {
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
          isForgejoLogin(login) && isForgejoUserId(id)
            ? { kind: "ok", login, forgejoUserId: id }
            : { kind: "unreachable" },
        );
      });
    });
    req.end();
  });
}

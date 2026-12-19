import { forgejoInstanceOf } from "@assistant/shared/forgejoInstance";
import { isFailedGitCheckStatus } from "./gitCheckStatus.ts";

/**
 * Minimal hand-rolled Forgejo (Gitea-compatible API v1) client, mirroring
 * `githubClient.ts`. Forgejo is self-hosted, so the API root is derived from the
 * user-configured instance base URL (`<baseUrl>/api/v1`) rather than a fixed
 * host. Authenticates with a Forgejo access token via the Gitea `Authorization:
 * token …` header; without a token, public read endpoints may still work but
 * write endpoints (PR creation) fail with a clear message.
 *
 * Callers pass API-root-relative paths (e.g. `/user`, `/repos/{owner}/{repo}`).
 *
 * In gateway client mode (Task-1607) the config carries the gateway's
 * transport instead of a token (`remoteForgejo.ts`): every request goes out
 * as `forgejo.api`, the edge adds the user's token from its vault and sends
 * it only to its configured instance. This server then holds no Forgejo
 * token and never falls back to the local one.
 */
export type ForgejoApiConfig = ForgejoTokenConfig | ForgejoGatewayConfig;

interface ForgejoTokenConfig {
  /** Instance base URL, e.g. https://git.example.com (no trailing slash, no /api/v1). */
  baseUrl: string;
  /** Forgejo access token, or empty for anonymous public reads. */
  token: string;
}

/** Requests forwarded by the gateway (`forgejo.api`, gateway client 1.8). */
interface ForgejoGatewayConfig {
  /** The instance Settings → Forgejo names; the edge checks it is its own. */
  baseUrl: string;
  gateway: ForgejoGatewayTransport;
}

/** How the gateway reads Forgejo's body for this server. */
type ForgejoGatewayMode = "json" | "text" | "bytes";

/** One `forgejo.api` request (`gateway/clientMethods.ts` has the wire). */
export interface ForgejoGatewayRequest {
  /** The normalized instance this server expects; checked, never routed. */
  instance: string;
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Relative to `<baseUrl>/api/v1`, or in mode `bytes` to `<baseUrl>`. */
  path: string;
  /** Each key once; a repeated key has several values. */
  query: Record<string, string[]>;
  body?: unknown;
  mode: ForgejoGatewayMode;
  /** Exactly in mode `bytes`. */
  maxBytes?: number;
}

/** Forgejo's answer as the edge passes it on, under the token's owner. */
export interface ForgejoGatewayAnswer {
  status: number;
  totalCount: number | null;
  /** A 3xx's target, as Forgejo sent it; the edge follows none. */
  location: string | null;
  body: Buffer;
  /** A `bytes` body went past `maxBytes`. */
  truncated: boolean;
  /** The Forgejo login of the gateway's stored token. */
  login: string;
}

/**
 * The gateway's Forgejo forwarder. `send` throws an `Error` with a fixed
 * text when the gateway refuses or cannot answer; any Forgejo status is an
 * answer.
 */
export interface ForgejoGatewayTransport {
  /** The login of the gateway's latest answer; null before any. */
  readonly login: string | null;
  send(
    request: ForgejoGatewayRequest,
    signal?: AbortSignal,
  ): Promise<ForgejoGatewayAnswer>;
}

/** Whether requests carry a credential: a non-empty token, or the gateway's. */
export function hasForgejoCredential(config: ForgejoApiConfig): boolean {
  return "gateway" in config || Boolean(config.token);
}

/**
 * Who a config's requests are made as, for state keyed by it (the login and
 * team caches): the instance and token, or the normalized instance and
 * gateway login, so neither instances nor logins share an entry.
 */
export function forgejoPrincipal(config: ForgejoApiConfig): string {
  return "gateway" in config
    ? gatewayPrincipal(config.baseUrl, config.gateway.login)
    : `${normalizeForgejoBaseUrl(config.baseUrl)}#${config.token}`;
}

function gatewayPrincipal(baseUrl: string, login: string | null): string {
  return `gateway:${gatewayInstance(baseUrl).baseUrl}#${login?.toLowerCase() ?? ""}`;
}

/** The fixed text for a request the gateway would never forward. */
const OTHER_ORIGIN_TEXT =
  "The gateway forwards Forgejo requests only to the configured instance.";

const DEFAULT_TIMEOUT_MS = 15_000;

/** Normalize an instance base URL: trim, drop trailing slash, and strip a trailing /api/v1. */
export function normalizeForgejoBaseUrl(value: string): string {
  const trimmed = (value ?? "").trim().replace(/\/+$/, "");
  return trimmed.replace(/\/api\/v1$/i, "");
}

/**
 * A non-2xx answer, carrying the STATUS as data rather than only in its message.
 * Callers that must tell "the thing is not there" (404) from "the question could
 * not be asked" (401/500/timeout) — the merge path's branch-deletion check does
 * — cannot get that from prose without pattern-matching on wording.
 */
export class ForgejoHttpError extends Error {
  constructor(
    /** The status and request path, without any response body. */
    readonly summary: string,
    readonly status: number,
    detail: string,
  ) {
    super(detail ? `${summary}: ${detail}` : summary);
    this.name = "ForgejoHttpError";
  }
}

export interface ForgejoResponse<T> {
  data: T;
  status: number;
  /** Total item count reported by the `X-Total-Count` header, when present. */
  totalCount: number | null;
  /**
   * Who answered ({@link forgejoPrincipal}): through the gateway, the login
   * it answered under, which may differ from the one asked.
   */
  principal: string;
}

export async function forgejoRequest<T>(
  config: ForgejoApiConfig,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  options: {
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    /** Read the response as raw TEXT (Gitea's `.diff`/`.patch` endpoints) instead of JSON. */
    raw?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<ForgejoResponse<T>> {
  const base = normalizeForgejoBaseUrl(config.baseUrl);
  if (!base) {
    throw new Error(
      "Missing Forgejo base URL. Configure it in Settings → Forgejo.",
    );
  }
  if ("gateway" in config)
    return gatewayRequest<T>(config, base, method, path, options);
  const url = new URL(
    path.startsWith("http")
      ? path
      : `${base}/api/v1${path.startsWith("/") ? "" : "/"}${path}`,
  );
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = {
    Accept: options.raw ? "text/plain" : "application/json",
    "User-Agent": "personal-assistant",
  };
  if (config.token) headers.Authorization = `token ${config.token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";

  const res = await fetch(url, {
    method,
    headers,
    ...(!(options.body === undefined)
      ? { body: JSON.stringify(options.body) }
      : {}),
    signal: options.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new ForgejoHttpError(
      `Forgejo API returned HTTP ${res.status} for ${method} ${url.pathname}`,
      res.status,
      parseErrorMessage(text),
    );
  }
  const data = (options.raw ? text : text ? JSON.parse(text) : {}) as T;
  return {
    data,
    status: res.status,
    totalCount: numberOrNull(res.headers.get("x-total-count")),
    principal: forgejoPrincipal(config),
  };
}

/** The instance a gateway request names, or the fixed refusal. */
function gatewayInstance(base: string) {
  const instance = forgejoInstanceOf(base);
  if (!instance)
    throw new Error(
      "The gateway forwards Forgejo requests only to an https:// instance; check the base URL in Settings → Forgejo.",
    );
  return instance;
}

/**
 * `path` split into its path and query: an absolute URL only on the
 * instance under `prefix` (else the fixed refusal, nothing sent), a `?…`
 * suffix read with every repeated key kept.
 */
function splitGatewayPath(
  path: string,
  instanceUrl: { origin: string; prefix: string },
): { path: string; query: Record<string, string[]> } {
  let pathname: string;
  let search: string;
  if (/^https?:/i.test(path)) {
    let url: URL;
    try {
      url = new URL(path);
    } catch {
      throw new Error(OTHER_ORIGIN_TEXT);
    }
    if (
      url.origin !== instanceUrl.origin ||
      url.username !== "" ||
      url.password !== "" ||
      !url.pathname.startsWith(`${instanceUrl.prefix}/`)
    )
      throw new Error(OTHER_ORIGIN_TEXT);
    pathname = url.pathname.slice(instanceUrl.prefix.length);
    search = url.search;
  } else {
    const at = path.indexOf("?");
    const bare = at < 0 ? path : path.slice(0, at);
    pathname = bare.startsWith("/") ? bare : `/${bare}`;
    search = at < 0 ? "" : path.slice(at);
  }
  const query: Record<string, string[]> = {};
  for (const [key, value] of new URLSearchParams(search))
    (query[key] ??= []).push(value);
  return { path: pathname, query };
}

/**
 * The gateway's leg of {@link forgejoRequest}: the same request as
 * `forgejo.api`, its answer mapped exactly as the fetch leg maps a
 * `Response` (a non-2xx is a {@link ForgejoHttpError} with the same message
 * shape). The repository root's `contents/` is sent as `contents`, the only
 * spelling the edge's allowlist takes.
 */
async function gatewayRequest<T>(
  config: ForgejoGatewayConfig,
  base: string,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  rawPath: string,
  options: {
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    raw?: boolean;
    signal?: AbortSignal;
  },
): Promise<ForgejoResponse<T>> {
  const instance = gatewayInstance(base);
  const split = splitGatewayPath(rawPath, {
    origin: new URL(instance.baseUrl).origin,
    prefix: `${instance.basePath}/api/v1`,
  });
  const path = split.path.replace(/\/contents\/$/, "/contents");
  const query = split.query;
  // As `searchParams.set` in the fetch leg: an option replaces the path's.
  for (const [key, value] of Object.entries(options.query ?? {}))
    if (value !== undefined) query[key] = [String(value)];
  const answer = await config.gateway.send(
    {
      instance: instance.baseUrl,
      method,
      path,
      query,
      ...(options.body !== undefined ? { body: options.body } : {}),
      mode: options.raw ? "text" : "json",
    },
    options.signal,
  );
  const text = answer.body.toString("utf8");
  if (answer.status < 200 || answer.status >= 300) {
    throw new ForgejoHttpError(
      `Forgejo API returned HTTP ${answer.status} for ${method} ${instance.basePath}/api/v1${path}`,
      answer.status,
      parseErrorMessage(text),
    );
  }
  const data = (options.raw ? text : text ? JSON.parse(text) : {}) as T;
  return {
    data,
    status: answer.status,
    totalCount: answer.totalCount,
    principal: gatewayPrincipal(base, answer.login),
  };
}

/** How many on-instance redirects a gateway download follows. */
const DOWNLOAD_REDIRECTS = 1;

/**
 * A file's bytes from a contents answer's `download_url`, at most
 * `maxBytes` (the first `maxBytes` of a longer file). With a token config,
 * a plain fetch that sends the token only when the URL is on the instance,
 * so a redirect elsewhere never leaks it. Through the gateway (Task-1607
 * R3), mode `bytes` on the instance's raw route: an on-instance redirect is
 * asked again once, and a URL or redirect off the instance (LFS object
 * storage) is fetched here with no credential, as the token leg does.
 */
export async function forgejoDownloadBytes(
  config: ForgejoApiConfig,
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const base = normalizeForgejoBaseUrl(config.baseUrl);
  if (!("gateway" in config)) {
    const onInstance = Boolean(base) && url.startsWith(`${base}/`);
    return fetchBounded(
      url,
      maxBytes,
      onInstance && config.token
        ? { Authorization: `token ${config.token}` }
        : {},
      signal,
    );
  }
  const instance = gatewayInstance(base);
  const origin = new URL(instance.baseUrl).origin;
  let target = url;
  for (let hop = 0; ; hop += 1) {
    let split: { path: string; query: Record<string, string[]> };
    try {
      split = splitGatewayPath(target, { origin, prefix: instance.basePath });
    } catch {
      // Off the instance: nothing of the gateway's goes there.
      return fetchBounded(target, maxBytes, {}, signal);
    }
    const answer = await config.gateway.send(
      {
        instance: instance.baseUrl,
        method: "GET",
        path: split.path,
        query: split.query,
        mode: "bytes",
        maxBytes,
      },
      signal,
    );
    if (answer.status >= 200 && answer.status < 300)
      return answer.body.subarray(0, maxBytes);
    if (
      answer.status >= 300 &&
      answer.status < 400 &&
      answer.location !== null &&
      hop < DOWNLOAD_REDIRECTS
    ) {
      try {
        target = new URL(answer.location, target).href;
      } catch {
        break;
      }
      continue;
    }
    throw new Error(`Forgejo raw download failed with HTTP ${answer.status}.`);
  }
  throw new Error("Forgejo raw download failed with an unreadable redirect.");
}

/** Stream `url` up to `maxBytes`, following redirects as `fetch` does. */
async function fetchBounded(
  url: string,
  maxBytes: number,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<Buffer> {
  const res = await fetch(url, {
    ...(signal !== undefined ? { signal } : {}),
    headers,
  });
  if (!res.ok || !res.body)
    throw new Error(`Forgejo raw download failed with HTTP ${res.status}.`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total <= maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.length) {
      chunks.push(value);
      total += value.length;
    }
  }
  try {
    await reader.cancel();
  } catch {
    /* already drained */
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

let cachedLogin: { key: string; login: string; at: number } | null = null;

/**
 * How long a local token's `/user` login is reused without asking again. The
 * account behind an unchanged token can be renamed; Forgejo review rows then
 * name the new login, so evidence read against the old one would claim "you
 * have not reviewed". Shorter than the inventory's five-minute refresh, so
 * every build asks once (repositories in one build share the answer) and a
 * rename is seen by the next build.
 */
const LOGIN_FRESH_MS = 60_000;

/**
 * The login the config's requests are made as. Local-token logins are cached
 * per principal ({@link forgejoPrincipal}) for {@link LOGIN_FRESH_MS}. Gateway identity is probed on every
 * call because the token can change at the edge without notifying this server.
 * A list still costs one probe, not one per pull request. The authenticated
 * `/user` body is authoritative for this call: the vault record's login was
 * captured when the token was stored and may predate an account rename.
 * Gateway logins are not cached.
 * `null` when anonymous or unreachable — callers must degrade
 * rather than treating an unknown identity as "everything is mine".
 */
export async function resolveForgejoLogin(
  config: ForgejoApiConfig,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!hasForgejoCredential(config)) return null;
  try {
    const key = forgejoPrincipal(config);
    if (
      !("gateway" in config) &&
      cachedLogin?.key === key &&
      Date.now() - cachedLogin.at < LOGIN_FRESH_MS
    )
      return cachedLogin.login;
    const res = await forgejoRequest<{ login?: string }>(
      config,
      "GET",
      "/user",
      { ...(signal !== undefined ? { signal } : {}) },
    );
    const login = typeof res.data?.login === "string" ? res.data.login : null;
    if (!login) return null;
    if (!("gateway" in config)) cachedLogin = { key, login, at: Date.now() };
    proveLogin(res.principal, login);
    return login;
  } catch {
    return null;
  }
}

/** The `/user` login each principal last answered with, for {@link knownForgejoLogin}. */
const provenLogins = new Map<string, string>();
const PROVEN_LOGINS = 16;

function proveLogin(principal: string, login: string): void {
  provenLogins.delete(principal);
  provenLogins.set(principal, login);
  for (const oldest of provenLogins.keys()) {
    if (provenLogins.size <= PROVEN_LOGINS) break;
    provenLogins.delete(oldest);
  }
}

/**
 * The login proven for `config` so far, without asking: the authenticated
 * `/user` login {@link resolveForgejoLogin} last read under this very
 * principal — for a gateway config, under the login of the transport's latest
 * answer, so a token that changed hands at the edge proves nothing until it is
 * asked again. `null` while nothing proved it: after a restart, or once the
 * token changed.
 */
export function knownForgejoLogin(config: ForgejoApiConfig): string | null {
  if (!hasForgejoCredential(config)) return null;
  return provenLogins.get(forgejoPrincipal(config)) ?? null;
}

/** Page through a Gitea list endpoint (`?page=&limit=`) up to `maxItems`. */

export async function forgejoPaginate<T>(
  config: ForgejoApiConfig,
  path: string,
  options: {
    query?: Record<string, string | number | boolean | undefined>;
    maxItems: number;
    signal?: AbortSignal;
  },
): Promise<{ items: T[]; exhausted: boolean; totalCount: number | null }> {
  const limit = Math.min(50, options.maxItems);
  const items: T[] = [];
  let page = 1;
  let exhausted = false;
  // `X-Total-Count` from the FIRST page: it counts the whole result set, so a
  // later page cannot change it, and pages past the cap are never fetched.
  let totalCount: number | null = null;
  while (items.length < options.maxItems) {
    const res = await forgejoRequest<T[]>(config, "GET", path, {
      query: { ...options.query, page, limit },
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (page === 1) totalCount = res.totalCount;
    const batch = Array.isArray(res.data) ? res.data : [];
    items.push(...batch);
    if (batch.length < limit) {
      exhausted = true;
      break;
    }
    page += 1;
  }
  return { items: items.slice(0, options.maxItems), exhausted, totalCount };
}

/**
 * Aggregate CI state for a ref, shared by the `forgejo_get_ref_checks` tool and
 * the git-hosting provider — the twin of `githubClient.githubRefChecks`.
 *
 * Forgejo has no check-runs concept: Actions jobs report as ordinary commit
 * statuses, so ONE endpoint (the combined `/commits/{ref}/status`) is the whole
 * answer rather than GitHub's two halves.
 */
export interface ForgejoRefChecksSummary {
  /** Forgejo's own state vocabulary; `neutral` means the ref carries no status at all. */
  state: "success" | "failure" | "error" | "warning" | "pending" | "neutral";
  /** TRUE number of status contexts on the ref (see `truncated`). */
  total: number;
  /** Commit the statuses hang off, as Forgejo resolved `ref`. */
  sha: string | null;
  /** `total` exceeds the contexts actually read, so `state` covers only one page. */
  truncated: boolean;
  /** Absolute web URL of the first failing status, else of the first one. */
  url: string | null;
  statuses: Array<{
    context: string | null;
    state: string | null;
    url: string | null;
    description: string | null;
  }>;
}

/** Status contexts read in one combined-status request. */
const REF_STATUS_LIMIT = 100;

/**
 * Gitea's own rollup order (`CalcCommitStatus`): the worst state present wins,
 * so a green context never hides a red one next to it.
 */
const FORGEJO_STATE_PRECEDENCE = [
  "error",
  "failure",
  "warning",
  "pending",
  "success",
] as const;

interface ForgejoCombinedStatusPayload {
  state?: string;
  sha?: string;
  total_count?: number;
  statuses?: Array<{
    context?: string;
    status?: string;
    target_url?: string;
    description?: string;
  }> | null;
}

/**
 * Combined CI for a ref (a branch, tag, or SHA) as one summary.
 *
 * Two Forgejo quirks are absorbed here rather than at each call site:
 *
 *  - the body's `total_count` is the PAGE length, not the context count — asking
 *    with `limit=1` answers `total_count: 1` on a ref carrying five statuses,
 *    and the body `state` is likewise computed over that page. `X-Total-Count`
 *    is the true total, so it is what `total` reports, and `truncated` says
 *    outright when `state` was decided on less than all of it;
 *  - `target_url` on an Actions-generated status is instance-RELATIVE
 *    (`/owner/repo/actions/runs/…`), which is not a link anything outside the
 *    instance's own pages can follow, so it is resolved against the base URL.
 */
export async function forgejoRefChecks(
  config: ForgejoApiConfig,
  owner: string,
  repo: string,
  ref: string,
  signal?: AbortSignal,
): Promise<ForgejoRefChecksSummary> {
  const res = await forgejoRequest<ForgejoCombinedStatusPayload>(
    config,
    "GET",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/status`,
    {
      query: { limit: REF_STATUS_LIMIT },
      ...(signal !== undefined ? { signal } : {}),
    },
  );
  const combined = res.data ?? {};
  const statuses = (combined.statuses ?? []).map((status) => ({
    context: status.context ?? null,
    state: status.status ?? null,
    url: absoluteForgejoUrl(config.baseUrl, status.target_url),
    description: status.description ?? null,
  }));
  // The header counts the whole set; fall back to what we actually read when the
  // instance does not send it, which under-reports rather than inventing a total.
  const total = res.totalCount ?? statuses.length;
  const state =
    total === 0
      ? "neutral"
      : (FORGEJO_STATE_PRECEDENCE.find((candidate) =>
          statuses.some((status) => status.state === candidate),
        ) ?? "pending");
  const failing = statuses.find((status) =>
    isFailedGitCheckStatus(status.state),
  );
  return {
    state,
    total,
    sha: combined.sha ?? null,
    truncated: total > statuses.length,
    url: failing?.url ?? statuses[0]?.url ?? null,
    statuses,
  };
}

/** Resolve an instance-relative Forgejo URL (`/owner/repo/…`) against the base URL. */
export function absoluteForgejoUrl(
  baseUrl: string,
  value: string | undefined | null,
): string | null {
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  const base = normalizeForgejoBaseUrl(baseUrl);
  if (!base) return value;
  return `${base}${value.startsWith("/") ? "" : "/"}${value}`;
}

function parseErrorMessage(text: string): string {
  if (!text) return "";
  try {
    const payload = JSON.parse(text) as { message?: string };
    return payload?.message ?? text.slice(0, 300);
  } catch {
    return text.slice(0, 300);
  }
}

function numberOrNull(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

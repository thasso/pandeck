import {
  isFailedGitCheckStatus,
  isTerminalGitCheckStatus,
} from "./gitCheckStatus.ts";

/**
 * Minimal hand-rolled GitHub REST client (no Octokit), mirroring `jiraClient.ts`.
 * Authenticates with the user's classic PAT as a Bearer token and pins the REST
 * API version. Callers pass API-root-relative paths (e.g. `/notifications`) or
 * absolute `https://api.github.com/...` URLs.
 *
 * In client mode a repository the gateway's GitHub App installation covers
 * goes through the gateway instead (Task-1448, `remoteGithub.ts`): the config
 * carries a {@link GithubGatewayTransport}, this server holds no token, and
 * the edge adds the user's own one to an allowlisted request.
 */
export type GithubApiConfig = GithubTokenConfig | GithubGatewayConfig;

/** A token this server holds: the Settings PAT. */
export interface GithubTokenConfig {
  token: string;
  /** API root, e.g. https://api.github.com (fixed for github.com). */
  apiBaseUrl: string;
}

/** Requests forwarded by the gateway (`github.api`, gateway client 1.6). */
export interface GithubGatewayConfig {
  gateway: GithubGatewayTransport;
  /** Always {@link GITHUB_API_BASE}: the edge forwards only there. */
  apiBaseUrl: string;
}

/** One `github.api` request: a path relative to the API root. */
export interface GithubGatewayRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query: Record<string, string>;
  body?: unknown;
  ifNoneMatch?: string;
}

/** GitHub's answer as the edge passes it on, under the user's login. */
export interface GithubGatewayAnswer {
  status: number;
  /** Only etag, link and the x-ratelimit-* headers, lowercase. */
  headers: Readonly<Record<string, string>>;
  body: string;
  login: string;
}

/**
 * The gateway's GitHub forwarder. `send` throws an `Error` with a fixed text
 * when the gateway refuses or cannot answer; any GitHub status is an answer.
 */
export interface GithubGatewayTransport {
  /** The login of the gateway's latest answer; null before any. */
  readonly login: string | null;
  send(
    request: GithubGatewayRequest,
    signal?: AbortSignal,
  ): Promise<GithubGatewayAnswer>;
}

/**
 * Who a config's requests are made as, for the state keyed by it (ETag cache,
 * rate map, viewer teams): the token itself, or `gateway:<login>`, so two
 * logins never share an entry.
 */
export function githubPrincipal(config: GithubApiConfig): string {
  return "token" in config
    ? config.token
    : gatewayPrincipal(config.gateway.login);
}

function gatewayPrincipal(login: string | null): string {
  return `gateway:${login?.toLowerCase() ?? ""}`;
}

export const GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_ACCEPT = "application/vnd.github+json";
export const GITHUB_WEB_BASE = "https://github.com";
const GITHUB_API_VERSION = "2022-11-28";

export interface GithubResponse<T> {
  data: T;
  status: number;
  /** Parsed `Link` rel="next" URL when the response is paginated. */
  nextUrl: string | null;
  /** Requests remaining in the current rate-limit window, when reported. */
  rateRemaining: number | null;
  /** OAuth scopes reported for the token, when reported (classic PATs only). */
  scopes: string[] | null;
  /**
   * Who the answer was made as ({@link githubPrincipal}'s form): through the
   * gateway, the login it answered under, which may differ from the one asked.
   */
  principal: string;
}

/**
 * ETag cache for GETs. GitHub does not charge a conditional request answered
 * `304 Not Modified` against the REST budget, so every poll that repeats an
 * unchanged read (check watches, background loops) is free after the first.
 * Keyed by principal ({@link githubPrincipal}), Accept and full URL; bounded
 * by entries and body size.
 */
const CONDITIONAL_CACHE_MAX_ENTRIES = 256;
const CONDITIONAL_CACHE_MAX_BODY_CHARS = 256 * 1024;
const conditionalCache = new Map<string, CachedAnswer>();

/**
 * The core REST budget per principal, for callers that pace work. Only `core`
 * responses count: GraphQL and search draw from budgets of their own.
 */
const rateLimits = new Map<string, { remaining: number; resetAt: number }>();

/**
 * REST requests left for this token and when the window resets (epoch ms), as
 * of its most recent response; `null` before any response reported them.
 */
export function githubRateLimit(
  config: GithubApiConfig,
): { remaining: number; resetAt: number } | null {
  const entry = rateLimits.get(githubPrincipal(config));
  if (!entry) return null;
  // A window that has reset is a full budget again, not the stale remainder.
  return entry.resetAt <= Date.now() ? null : entry;
}

export async function githubRequest<T>(
  config: GithubApiConfig,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  options: {
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    accept?: string;
    signal?: AbortSignal;
    /**
     * Non-2xx statuses this caller handles itself: the response comes back
     * with its parsed body instead of throwing a truncated error. A merge
     * answering 409 with the id of the request already running is one.
     */
    acceptStatuses?: readonly number[];
  } = {},
): Promise<GithubResponse<T>> {
  if ("token" in config && !config.token) {
    throw new Error("Missing GitHub token. Configure it in Settings → GitHub.");
  }
  const base = config.apiBaseUrl.replace(/\/$/, "");
  const url = new URL(
    path.startsWith("http")
      ? path
      : `${base}${path.startsWith("/") ? "" : "/"}${path}`,
  );
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const accept = options.accept ?? DEFAULT_ACCEPT;
  const cacheKeyOf = (principal: string): string | null =>
    method === "GET" ? `${principal}\n${accept}\n${url.href}` : null;
  const sent =
    "token" in config
      ? await sendWithToken(config, method, url, accept, cacheKeyOf, options)
      : await sendThroughGateway(
          config,
          method,
          url,
          accept,
          cacheKeyOf,
          options,
        );
  const { status, header, principal } = sent;
  const ok = status >= 200 && status < 300;
  const cacheKey = cacheKeyOf(principal);
  const cached = sent.cached;
  const rateRemaining = numberOrNull(header("x-ratelimit-remaining"));
  const rateReset = numberOrNull(header("x-ratelimit-reset"));
  if (rateRemaining !== null && rateReset !== null)
    recordCoreRateLimit(
      principal,
      header("x-ratelimit-resource") ??
        (/^(\/api(\/v3)?)?\/(graphql|search)(\/|$)/.test(url.pathname)
          ? "other"
          : "core"),
      rateRemaining,
      rateReset * 1_000,
    );
  let text = sent.text;
  let link = header("link");
  let scopes = header("x-oauth-scopes");
  if (status === 304 && cached && cacheKey) {
    // Refresh recency so a hot poll is the last entry evicted.
    conditionalCache.delete(cacheKey);
    conditionalCache.set(cacheKey, cached);
    ({ text, link } = cached);
    scopes ??= cached.scopes;
  } else if (!ok && !options.acceptStatuses?.includes(status)) {
    throw new Error(
      `GitHub API returned HTTP ${status} for ${method} ${url.pathname}: ${text.slice(0, 400)}`,
    );
  } else if (cacheKey && ok) {
    const etag = header("etag");
    conditionalCache.delete(cacheKey);
    if (etag && text.length <= CONDITIONAL_CACHE_MAX_BODY_CHARS) {
      conditionalCache.set(cacheKey, { etag, text, link, scopes });
      if (conditionalCache.size > CONDITIONAL_CACHE_MAX_ENTRIES) {
        const oldest = conditionalCache.keys().next().value;
        if (oldest !== undefined) conditionalCache.delete(oldest);
      }
    }
  }
  const isRaw = accept.includes("raw") || accept.includes("diff");
  const data = (
    isRaw ? text : text ? parseBody(text, ok || status === 304) : {}
  ) as T;
  return {
    data,
    status: status === 304 ? 200 : status,
    nextUrl: parseNextLink(link),
    rateRemaining,
    scopes: parseScopes(scopes),
    principal,
  };
}

type CachedAnswer = {
  etag: string;
  text: string;
  link: string | null;
  scopes: string | null;
};

/** One sent request: its status, headers and body, and who it was made as. */
interface SentRequest {
  status: number;
  header(name: string): string | null;
  text: string;
  /** The principal the answer was made under, keying the cache and rate map. */
  principal: string;
  /** The cached entry whose ETag the request carried, if any. */
  cached: CachedAnswer | undefined;
}

type RequestOptions = { body?: unknown; signal?: AbortSignal };

async function sendWithToken(
  config: GithubTokenConfig,
  method: string,
  url: URL,
  accept: string,
  cacheKeyOf: (principal: string) => string | null,
  options: RequestOptions,
): Promise<SentRequest> {
  const cacheKey = cacheKeyOf(config.token);
  const cached = cacheKey ? conditionalCache.get(cacheKey) : undefined;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      Accept: accept,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": "personal-assistant",
      ...(cached ? { "If-None-Match": cached.etag } : {}),
      ...(options.body === undefined
        ? {}
        : { "Content-Type": "application/json" }),
    },
    ...(!(options.body === undefined)
      ? { body: JSON.stringify(options.body) }
      : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
  return {
    status: res.status,
    header: (name) => res.headers.get(name),
    text: await res.text(),
    principal: config.token,
    cached,
  };
}

/**
 * The gateway's leg: only `https://api.github.com` and the default Accept,
 * refused here otherwise, so the edge's allowlist sees exactly the request
 * this client means. A 304 made under another login than the cached entry's
 * is a miss, sent again without `If-None-Match`.
 */
async function sendThroughGateway(
  config: GithubGatewayConfig,
  method: GithubGatewayRequest["method"],
  url: URL,
  accept: string,
  cacheKeyOf: (principal: string) => string | null,
  options: RequestOptions,
): Promise<SentRequest> {
  if (url.origin !== GITHUB_API_BASE)
    throw new Error(
      "The gateway forwards GitHub requests only to https://api.github.com.",
    );
  if (accept !== DEFAULT_ACCEPT)
    throw new Error(
      "The gateway forwards GitHub requests only with the default Accept header.",
    );
  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(query, key))
      throw new Error(
        "The gateway forwards no GitHub request that repeats a query key.",
      );
    query[key] = value;
  }
  const request: GithubGatewayRequest = {
    method,
    path: url.pathname,
    query,
    ...(options.body !== undefined ? { body: options.body } : {}),
  };
  const asked = gatewayPrincipal(config.gateway.login);
  const cacheKey = cacheKeyOf(asked);
  let cached = cacheKey ? conditionalCache.get(cacheKey) : undefined;
  let answer = await config.gateway.send(
    cached ? { ...request, ifNoneMatch: cached.etag } : request,
    options.signal,
  );
  if (
    answer.status === 304 &&
    (!cached || gatewayPrincipal(answer.login) !== asked)
  ) {
    cached = undefined;
    answer = await config.gateway.send(request, options.signal);
  }
  const headers = answer.headers;
  return {
    status: answer.status,
    header: (name) =>
      Object.hasOwn(headers, name) ? (headers[name] ?? null) : null,
    text: answer.body,
    principal: gatewayPrincipal(answer.login),
    cached,
  };
}

/**
 * A success body that is not JSON is a broken response and throws; an
 * accepted error status's body is only context for its caller, so one that
 * is not JSON reads as empty rather than hiding the status behind a parse
 * error.
 */
function parseBody(text: string, ok: boolean): unknown {
  if (ok) return JSON.parse(text);
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/**
 * Responses to parallel requests land in completion order, not budget order,
 * so within one window the LOWEST remainder wins; a later window replaces it
 * and a late answer from an earlier one is ignored.
 */
function recordCoreRateLimit(
  principal: string,
  resource: string,
  remaining: number,
  resetAt: number,
): void {
  if (resource !== "core") return;
  const entry = rateLimits.get(principal);
  if (!entry || resetAt > entry.resetAt)
    rateLimits.set(principal, { remaining, resetAt });
  else if (resetAt === entry.resetAt && remaining < entry.remaining)
    entry.remaining = remaining;
}

let cachedLogin: { token: string; login: string } | null = null;

/**
 * Resolve (and cache per token) the authenticated user's login via `/user`.
 * A token config only: the gateway names its login on every answer.
 */
export async function resolveAuthenticatedLogin(
  config: GithubTokenConfig,
  signal?: AbortSignal,
): Promise<string | null> {
  if (cachedLogin && cachedLogin.token === config.token)
    return cachedLogin.login;
  try {
    const res = await githubRequest<{ login?: string }>(
      config,
      "GET",
      "/user",
      { ...(signal !== undefined ? { signal } : {}) },
    );
    const login = typeof res.data?.login === "string" ? res.data.login : null;
    if (login) cachedLogin = { token: config.token, login };
    return login;
  } catch {
    return null;
  }
}

/** How long {@link readIssueText} may take: it only enriches a card. */
const ISSUE_TEXT_TIMEOUT_MS = 8_000;

/**
 * An issue's current title and description, for an edit card to show what it
 * replaces. Bounded, and honoring the caller's cancellation; a THROW means it
 * could not be read.
 */
export async function readIssueText(
  config: GithubApiConfig,
  repo: { owner: string; repo: string },
  number: number,
  signal?: AbortSignal,
): Promise<{ title: string; body: string }> {
  const timeout = AbortSignal.timeout(ISSUE_TEXT_TIMEOUT_MS);
  const res = await githubRequest<{ title?: string; body?: string | null }>(
    config,
    "GET",
    `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}/issues/${number}`,
    { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
  );
  return { title: res.data?.title ?? "", body: res.data?.body ?? "" };
}

/**
 * One GraphQL query. Its cost is drawn from the SEPARATE GraphQL budget (points,
 * usually 1 per query) rather than the REST one, which is why the background
 * polling paths batch many per-row REST reads into one of these.
 *
 * A response carrying `errors` THROWS even when it also carries partial data:
 * the batched callers answer many rows at once, and a row assembled from a
 * half-answered query would read as a clean one.
 */
export async function githubGraphql<T>(
  config: GithubApiConfig,
  query: string,
  variables: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const res = await githubRequest<{
    data?: T;
    errors?: Array<{ message?: string }>;
  }>(config, "POST", "/graphql", {
    body: { query, variables },
    ...(signal !== undefined ? { signal } : {}),
  });
  if (Array.isArray(res.data.errors) && res.data.errors.length > 0)
    throw new Error(
      `GitHub GraphQL query failed: ${
        res.data.errors
          .map((item) => item?.message)
          .filter(Boolean)
          .join("; ") || "unspecified error"
      }`,
    );
  if (!res.data.data) throw new Error("GitHub GraphQL query returned no data.");
  return res.data.data;
}

/** Follow `Link` rel="next" pagination up to `maxItems` total items. */
export async function githubPaginate<T>(
  config: GithubApiConfig,
  path: string,
  options: {
    query?: Record<string, string | number | boolean | undefined>;
    maxItems: number;
    signal?: AbortSignal;
  } = { maxItems: 100 },
): Promise<{ items: T[]; pagesFetched: number; exhausted: boolean }> {
  const items: T[] = [];
  let nextUrl: string | null = path;
  let query: Record<string, string | number | boolean | undefined> | undefined =
    { per_page: Math.min(100, options.maxItems), ...options.query };
  let pagesFetched = 0;
  while (nextUrl && items.length < options.maxItems) {
    const res: GithubResponse<T[]> = await githubRequest<T[]>(
      config,
      "GET",
      nextUrl,
      {
        ...(query !== undefined ? { query } : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      },
    );
    query = undefined; // subsequent pages carry their params in the Link URL
    pagesFetched += 1;
    const batch = Array.isArray(res.data) ? res.data : [];
    items.push(...batch);
    nextUrl = res.nextUrl;
    if (batch.length === 0) break;
  }
  return {
    items: items.slice(0, options.maxItems),
    pagesFetched,
    exhausted: !nextUrl,
  };
}

/** Aggregate CI state for a ref, shared by the `github_get_ref_checks` tool and the git-hosting provider. */
export interface GithubRefChecksSummary {
  /** Resolved commit from the combined-status response, when available. */
  sha: string | null;
  state: "success" | "failure" | "pending" | "neutral";
  /** True total check-runs + legacy commit statuses reported by GitHub. */
  total: number;
  /** More checks/statuses exist than the bounded first pages contain. */
  truncated: boolean;
  /** A representative web URL (first failing item, else first item). */
  url: string | null;
  checkRuns: Array<{
    id: number | null;
    name: string | null;
    status: string | null;
    conclusion: string | null;
    url: string | null;
    app: string | null;
    appSlug: string | null;
    /** Bounded by the caller before it crosses a workflow payload boundary. */
    output: string | null;
  }>;
  statuses: Array<{
    context: string | null;
    state: string | null;
    url: string | null;
    description: string | null;
  }>;
}

/**
 * Aggregate the Checks API check-runs plus the legacy combined commit status for
 * `ref` (a branch, tag, or SHA) into one CI summary. One page each (per_page=100)
 * keeps it bounded; that covers the overwhelming majority of refs.
 */
/**
 * Combined CI for a ref, from BOTH the check-runs API and the legacy commit
 * statuses. Either endpoint failing throws: the two are halves of one answer,
 * and reporting the half that succeeded is how a provider outage came to look
 * like a green build.
 */
export async function githubRefChecks(
  config: GithubApiConfig,
  owner: string,
  repo: string,
  ref: string,
  signal?: AbortSignal,
): Promise<GithubRefChecksSummary> {
  const repoBase = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}`;
  const [checkRes, statusRes] = await Promise.all([
    githubRequest<{
      total_count?: number;
      check_runs?: Record<string, any>[];
    }>(config, "GET", `${repoBase}/check-runs`, {
      query: { per_page: 100 },
      ...(signal !== undefined ? { signal } : {}),
    }),
    // NOT caught. Substituting an empty status set here let check-runs report
    // `success` while the legacy commit statuses were simply unknown — a clean
    // answer assembled from half the evidence. Both endpoints must answer, or
    // the caller is told nothing and can omit the row.
    githubRequest<{
      sha?: string;
      total_count?: number;
      statuses?: Record<string, any>[];
    }>(config, "GET", `${repoBase}/status`, {
      query: { per_page: 100 },
      ...(signal !== undefined ? { signal } : {}),
    }),
  ]);

  const checkRuns = (checkRes.data.check_runs ?? []).map((run) => ({
    id: typeof run.id === "number" ? run.id : null,
    name: run.name ?? null,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    url: run.html_url ?? run.details_url ?? null,
    app: run.app?.name ?? null,
    appSlug: run.app?.slug ?? null,
    output:
      [run.output?.title, run.output?.summary, run.output?.text]
        .filter(
          (value): value is string =>
            typeof value === "string" && Boolean(value.trim()),
        )
        .join("\n") || null,
  }));
  const statuses = (statusRes.data.statuses ?? []).map((s) => ({
    context: s.context ?? null,
    state: s.state ?? null,
    url: s.target_url ?? null,
    description: s.description ?? null,
  }));

  const failing =
    checkRuns.some((run) => isFailedGitCheckStatus(run.conclusion)) ||
    statuses.some((status) => isFailedGitCheckStatus(status.state));
  const pending =
    checkRuns.some((run) => !isTerminalGitCheckStatus(run.status)) ||
    statuses.some((status) => !isTerminalGitCheckStatus(status.state));
  const total =
    (checkRes.data.total_count ?? checkRuns.length) +
    (statusRes.data.total_count ?? statuses.length);
  const truncated = total > checkRuns.length + statuses.length;
  const state: GithubRefChecksSummary["state"] =
    total === 0
      ? "neutral"
      : failing
        ? "failure"
        : pending
          ? "pending"
          : "success";
  const firstFailUrl =
    checkRuns.find((run) => isFailedGitCheckStatus(run.conclusion))?.url ||
    statuses.find((status) => isFailedGitCheckStatus(status.state))?.url;
  const url = firstFailUrl || checkRuns[0]?.url || statuses[0]?.url || null;

  return {
    sha: statusRes.data.sha ?? null,
    state,
    total,
    truncated,
    url,
    checkRuns,
    statuses,
  };
}

function parseNextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (match) return match[1] ?? null;
  }
  return null;
}

function parseScopes(header: string | null): string[] | null {
  if (header === null) return null;
  return header
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);
}

function numberOrNull(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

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
 * the edge adds the user's own one to an allowlisted request. Any other
 * repository, and an unscoped search, goes through the gateway with
 * `credential: "pat"` (gateway client 1.7, Task-1566): the edge sends the
 * personal access token stored there, when its owner is proven to be the
 * user's GitHub connection, else the user's own token or a refusal.
 */
export type GithubApiConfig = GithubTokenConfig | GithubGatewayConfig;

/** A token this server holds: the Settings PAT, or the edge's user token. */
export interface GithubTokenConfig {
  token: string;
  /** API root, e.g. https://api.github.com (fixed for github.com). */
  apiBaseUrl: string;
  /**
   * A token read for one call (the gateway edge's, Task-1449): no module
   * state reads or keeps anything keyed by it (no ETag, no rate entry, no
   * login), its principal is {@link STATELESS_PRINCIPAL}, it is sent only to
   * {@link GITHUB_API_BASE}, and a redirect is followed only within that
   * origin ({@link GithubOriginRefusal}).
   */
  stateless?: true;
}

/** Requests forwarded by the gateway (`github.api`, gateway client 1.6). */
export interface GithubGatewayConfig {
  gateway: GithubGatewayTransport;
  /** Always {@link GITHUB_API_BASE}: the edge forwards only there. */
  apiBaseUrl: string;
  /**
   * The gateway's personal access token config (1.7, Task-1566): its
   * transport sends every request with `credential: "pat"`, and its
   * principal is `gateway-pat:<login>`, never the user config's.
   */
  credential?: "pat";
}

/** One `github.api` request: a path relative to the API root. */
export interface GithubGatewayRequest {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query: Record<string, string>;
  body?: unknown;
  ifNoneMatch?: string;
  /** 1.7: the edge's personal access token route; only that config sets it. */
  credential?: "pat";
  /**
   * 1.13 (Task-1551): the Pandeck-hosted tool the request works for, so the
   * edge refuses it while that tool is off for Pandeck. Only a tagged config
   * (`githubToolConfig`) sets it; the link sends it to a 1.13 edge only.
   */
  tool?: string;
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
  /**
   * `beforeSend`, in-process only and never on the wire, runs synchronously
   * right before each call leaves (after the queue, before every busy
   * retry); a throw leaves that call unsent and rejects `send` with it.
   * `onAnswer`, in-process only too, runs synchronously with the login of
   * GitHub's answer the moment the transport records it as its latest login,
   * whatever the answer's status or body; it must not throw.
   */
  send(
    request: GithubGatewayRequest,
    signal?: AbortSignal,
    beforeSend?: () => void,
    onAnswer?: (login: string) => void,
  ): Promise<GithubGatewayAnswer>;
}

/**
 * Who a config's requests are made as, for the state keyed by it (ETag cache,
 * rate map, viewer teams): the token itself, or `gateway:<login>` (the
 * gateway's personal access token config: `gateway-pat:<login>`), so two
 * logins or two gateway credentials never share an entry.
 */
export function githubPrincipal(config: GithubApiConfig): string {
  if (!("token" in config))
    return gatewayPrincipal(config, config.gateway.login);
  return config.stateless ? STATELESS_PRINCIPAL : config.token;
}

/** The principal of every stateless config: never its token. */
const STATELESS_PRINCIPAL = "stateless";

/** Redirects a stateless request follows within the API's origin. */
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 307, 308]);

/**
 * GitHub answered outside the 2xx range (and the caller did not accept the
 * status). The message is the client's own, as before; callers that must
 * not pass GitHub's text on key their answer by {@link status} only.
 */
export class GithubHttpError extends Error {
  readonly status: number;
  /** Untrusted response text, held only for parsing. Never log or display it. */
  declare readonly responseText?: string;
  /**
   * When GitHub asked to be retried (epoch ms), from a valid future
   * `Retry-After` of at most about 24.8 days (the longest timer delay); the
   * gateway does not forward that header.
   */
  readonly retryAt: number | undefined;
  /**
   * The answer reported no rate budget left: an `x-ratelimit-remaining`
   * of whole-number zero, whatever its reset said; a blank or other value
   * is no evidence. Only `githubRequest` sets it.
   */
  readonly rateExhausted: boolean;
  /**
   * The caller's `rateLimitedRefusal` found the WHOLE answer rate limited,
   * before {@link responseText} was cut; only that decision is kept.
   */
  readonly rateLimitedRefusal: boolean;

  constructor(
    status: number,
    message: string,
    responseText?: string,
    retryAt?: number,
    rateExhausted = false,
    rateLimitedRefusal = false,
  ) {
    super(message);
    this.name = "GithubHttpError";
    this.status = status;
    this.retryAt = retryAt;
    this.rateExhausted = rateExhausted;
    this.rateLimitedRefusal = rateLimitedRefusal;
    if (responseText !== undefined)
      Object.defineProperty(this, "responseText", {
        value: responseText.slice(0, 16 * 1024),
      });
  }
}

/**
 * A GraphQL answer with `errors`, or without `data`. The message is the
 * client's own, as before, and carries GitHub's error texts; callers that
 * must not pass them on key their answer by the class only.
 */
const MAX_GRAPHQL_REASON_COUNT = 32;
const MAX_GRAPHQL_REASON_CHARS = 16 * 1024;

function boundedGraphqlReasons(reasons: readonly string[]): {
  bounded: string[];
  /** Every reason was kept, whole. */
  whole: boolean;
} {
  const bounded: string[] = [];
  let chars = 0;
  let whole = true;
  for (const reason of reasons) {
    if (!reason) {
      whole = false;
      continue;
    }
    if (bounded.length >= MAX_GRAPHQL_REASON_COUNT)
      return { bounded, whole: false };
    const remaining = MAX_GRAPHQL_REASON_CHARS - chars;
    if (remaining <= 0) return { bounded, whole: false };
    const retained = reason.slice(0, remaining);
    if (retained.length < reason.length) whole = false;
    bounded.push(retained);
    chars += retained.length;
  }
  return { bounded, whole };
}

export class GithubGraphqlError extends Error {
  /** Bounded untrusted upstream strings, separate from the legacy diagnostic message. */
  declare readonly reasons: readonly string[];
  /**
   * {@link reasons} holds EVERY error of the answer, whole: none lacked a
   * text message, none was cut by the bounds. Only then may a caller decide
   * from what all of them say. False unless the caller vouched for the list.
   */
  declare readonly reasonsComplete: boolean;
  /**
   * Who the refused answer was made as ({@link githubPrincipal}'s form), when
   * it was one: through the gateway, the login it answered under.
   */
  declare readonly principal: string | undefined;

  constructor(
    message: string,
    reasons: readonly string[] = [],
    answer: { complete?: boolean; principal?: string } = {},
  ) {
    super(message);
    this.name = "GithubGraphqlError";
    const { bounded, whole } = boundedGraphqlReasons(reasons);
    Object.defineProperty(this, "reasons", { value: bounded });
    Object.defineProperty(this, "reasonsComplete", {
      value: answer.complete === true && whole && bounded.length > 0,
    });
    Object.defineProperty(this, "principal", { value: answer.principal });
  }
}

/**
 * A request a stateless config, or a credential-free download, refuses to
 * send: a URL off the allowed origin, or a redirect it does not follow.
 * Fixed texts; never a URL.
 */
export class GithubOriginRefusal extends Error {
  readonly kind: "url" | "redirect";
  constructor(kind: "url" | "redirect") {
    super(
      kind === "url"
        ? "The GitHub client sends this token only to https://api.github.com."
        : "GitHub answered with a redirect that is not followed.",
    );
    this.name = "GithubOriginRefusal";
    this.kind = kind;
  }
}

/**
 * A bounded request's answer (`maxBodyBytes`) was larger than its bound: its
 * stream was cancelled, never read to the end, and nothing of it is kept.
 * Fixed text.
 */
export class GithubResponseTooLarge extends Error {
  constructor() {
    super("GitHub's answer is larger than this read accepts.");
    this.name = "GithubResponseTooLarge";
  }
}

/**
 * A guarded request's answer came back under another principal than the one
 * it was asked as: a revalidation (`304`) under another login, or any answer
 * its `answeredBy` refused. The request is not asked again. Fixed text.
 */
export class GithubPrincipalChanged extends Error {
  constructor() {
    super("GitHub answered as another account.");
    this.name = "GithubPrincipalChanged";
  }
}

/**
 * The longest `Retry-After` wait taken as a hint: the longest delay a timer
 * can hold (2^31 - 1 ms, about 24.8 days; Node fires a longer one at once).
 * That is far past any GitHub rate window, so a longer wait, such as one of
 * decades, is not a hint.
 */
const MAX_RETRY_AFTER_MS = 2 ** 31 - 1;
const HTTP_DATE =
  /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * A `Retry-After` value, whole seconds or an IMF-fixdate, as an epoch-ms
 * deadline after `now` and at most {@link MAX_RETRY_AFTER_MS} away, or
 * undefined.
 */
function retryAfterAt(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  let at = NaN;
  if (/^\d+$/.test(text)) at = now + Number(text) * 1_000;
  else if (HTTP_DATE.test(text)) {
    at = Date.parse(text);
    // `Date.parse` rolls an impossible date or time (31 April, 24:00) over;
    // only one that reads back the same, the weekday aside, is a date.
    if (new Date(at).toUTCString().slice(5) !== text.slice(5)) return undefined;
  }
  return Number.isFinite(at) && at > now && at - now <= MAX_RETRY_AFTER_MS
    ? at
    : undefined;
}

function gatewayPrincipal(
  config: GithubGatewayConfig,
  login: string | null,
): string {
  const prefix = config.credential === "pat" ? "gateway-pat" : "gateway";
  return `${prefix}:${login?.toLowerCase() ?? ""}`;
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
  /**
   * The `Link` names a next page in any form RFC 8288 allows (quoted or not,
   * after other parameters, in a relation list, any case), even where
   * {@link nextUrl} reads none. On a 304 the live `Link`, when sent,
   * replaces the cached one. For callers that must refuse a partial list.
   */
  nextLinked: boolean;
  /** Requests remaining in the current rate-limit window, when reported. */
  rateRemaining: number | null;
  /**
   * The answer reported no rate budget left, as
   * {@link GithubHttpError.rateExhausted} reads it; absent otherwise.
   */
  rateExhausted?: true;
  /**
   * When GitHub asked to be retried (epoch ms), from a valid future
   * `Retry-After` on any answer, a 200 included (`retryAfterAt`'s bounds);
   * absent when none was sent. The gateway does not forward that header.
   */
  retryAt?: number;
  /** OAuth scopes reported for the token, when reported (classic PATs only). */
  scopes: string[] | null;
  /**
   * Who the answer was made as ({@link githubPrincipal}'s form): through the
   * gateway, the login it answered under, which may differ from the one asked.
   */
  principal: string;
  /**
   * Only with `effectiveLink`: the whole `Link` header this answer counts
   * with, null when none: the live one, or on a revalidation the one the
   * client's cache serves with it ({@link nextLinked}'s rules), unparsed.
   */
  link?: string | null;
}

/**
 * ETag cache for GETs. GitHub does not charge a conditional request answered
 * `304 Not Modified` against the REST budget, so every poll that repeats an
 * unchanged read (check watches, background loops) is free after the first.
 * Keyed by principal ({@link githubPrincipal}), Accept and full URL; bounded
 * by entries and body size. Only `200` answers are kept; any other 2xx
 * replaces the entry and keeps nothing.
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
 * The GraphQL budget per principal, kept apart from the REST one: only
 * answers of the GraphQL endpoint whose `x-ratelimit-resource` is `graphql`
 * or absent, with whole-number headers. In process only, never for a
 * stateless config, and at most {@link GRAPHQL_RATE_LIMITS_MAX} principals:
 * an ended window goes first, then the least recently answered.
 */
const GRAPHQL_RATE_LIMITS_MAX = 32;
const graphqlRateLimits = new Map<
  string,
  { remaining: number; resetAt: number }
>();

/**
 * REST requests left for this token and when the window resets (epoch ms), as
 * of its most recent response; `null` before any response reported them.
 */
export function githubRateLimit(
  config: GithubApiConfig,
): { remaining: number; resetAt: number } | null {
  if (isStateless(config)) return null;
  const entry = rateLimits.get(githubPrincipal(config));
  if (!entry) return null;
  // A window that has reset is a full budget again, not the stale remainder.
  return entry.resetAt <= Date.now() ? null : entry;
}

/**
 * GraphQL points left for this config's principal and when the window resets
 * (epoch ms), as of its most recent GraphQL answer; `null` before any, for a
 * stateless config, and once the window has reset. Never the REST budget.
 */
export function githubGraphqlRateLimit(
  config: GithubApiConfig,
): { remaining: number; resetAt: number } | null {
  if (isStateless(config)) return null;
  const entry = graphqlRateLimits.get(githubPrincipal(config));
  if (!entry) return null;
  return entry.resetAt <= Date.now() ? null : { ...entry };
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
    /**
     * Opt-in and in-process: runs synchronously right before each actual
     * send (the local fetch; each gateway call after its queue wait and
     * before every busy retry). A throw leaves that send unsent and rejects
     * with it. A guarded gateway revalidation answered under another login
     * is not re-asked: it rejects with {@link GithubPrincipalChanged}; nor
     * is a guarded gateway `304` with no cached entry, which rejects as an
     * HTTP 304 error.
     */
    dispatchGuard?: () => void;
    /**
     * Opt-in and in-process: told each answer's principal synchronously as
     * it arrives, before its status, body or cache are looked at (through
     * the gateway, the moment the transport records the answer's login). It
     * returns whether the answer may count; on false the request rejects
     * with {@link GithubPrincipalChanged} and is not asked again. It may be
     * called more than once for one answer, so it must be idempotent.
     */
    answeredBy?: (principal: string) => boolean;
    /**
     * Opt-in: a token config follows no redirect, a stateless one included;
     * a `3xx` answer fails as its status. The gateway follows none anyway.
     */
    refuseRedirects?: true;
    /**
     * Opt-in: judges a refused answer's WHOLE text, synchronously and
     * before the error's diagnostic copy is cut, as rate limited or not.
     * Only the decision is kept ({@link GithubHttpError.rateLimitedRefusal});
     * the text is not retained any longer than without it.
     */
    rateLimitedRefusal?: (text: string) => boolean;
    /**
     * Opt-in: the response also carries its effective whole `Link` header
     * ({@link GithubResponse.link}), for a caller that validates every
     * relation itself.
     */
    effectiveLink?: true;
    /**
     * Opt-in: the most body bytes this caller accepts. A token config reads
     * the stream only that far and cancels it past the bound; a gateway
     * answer (already bounded at the edge) is measured as received. A larger
     * success answer rejects with {@link GithubResponseTooLarge} before the
     * cache sees it; a larger refused one still throws its
     * {@link GithubHttpError}, its status and rate evidence kept, without
     * its text. So does a refusal whose body could not be read, a body
     * read or a cancellation that rejected included; any other answer
     * whose body failed rejects as the read did, never a partial result.
     * Such a request is also bounded by its `signal` through its body and
     * its cleanup: a read still pending, or a cancellation still settling,
     * when it fires is left (the stream cancelled), and a success or
     * revalidation it overtakes rejects with its reason before it is
     * parsed or touches the cache. A refusal already received still throws
     * its {@link GithubHttpError}.
     */
    maxBodyBytes?: number;
  } = {},
): Promise<GithubResponse<T>> {
  if ("token" in config && !config.token) {
    throw new Error("Missing GitHub token. Configure it in Settings → GitHub.");
  }
  const stateless = isStateless(config);
  const base = config.apiBaseUrl.replace(/\/$/, "");
  if (stateless && base !== GITHUB_API_BASE)
    throw new GithubOriginRefusal("url");
  const url = new URL(
    path.startsWith("http")
      ? path
      : `${base}${path.startsWith("/") ? "" : "/"}${path}`,
  );
  if (stateless && url.origin !== GITHUB_API_BASE)
    throw new GithubOriginRefusal("url");
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const accept = options.accept ?? DEFAULT_ACCEPT;
  const cacheKeyOf = (principal: string): string | null =>
    method === "GET" && !stateless
      ? `${principal}\n${accept}\n${url.href}`
      : null;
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
  const current = cacheKey ? conditionalCache.get(cacheKey) : undefined;
  // Whether the entry is still the one this request saw when it was sent.
  // An answer that overlapped a newer one is stale: it may add a next page
  // to the newer entry, never clear one, and never stores a replaced or
  // evicted entry again. `overtaken`: proof that another answer took the
  // entry meanwhile. An answer under a principal other than the one asked
  // has no known entry from its send, so it proves nothing.
  const fresh = sent.seen !== null && current === sent.seen;
  const overtaken = !fresh && sent.seen !== null && current !== undefined;
  const rateRemaining = numberOrNull(header("x-ratelimit-remaining"));
  const rateExhausted = wholeOrNull(header("x-ratelimit-remaining")) === 0;
  if (!stateless)
    recordCoreRateLimit(
      principal,
      header("x-ratelimit-resource") ??
        (/^(\/api(\/v3)?)?\/(graphql|search)(\/|$)/.test(url.pathname)
          ? "other"
          : "core"),
      header("x-ratelimit-remaining"),
      header("x-ratelimit-reset"),
    );
  if (!stateless && GRAPHQL_PATH.test(url.pathname))
    recordGraphqlRateLimit(
      principal,
      header("x-ratelimit-resource"),
      header("x-ratelimit-remaining"),
      header("x-ratelimit-reset"),
    );
  if (options.answeredBy && !options.answeredBy(principal))
    throw new GithubPrincipalChanged();
  const refusal =
    !ok && status !== 304 && !options.acceptStatuses?.includes(status);
  if (sent.failure) {
    // A bounded body that could not be read whole: a refusal still counts
    // by its status and rate headers, never by its text.
    if (!refusal) throw sent.failure.error;
    throw new GithubHttpError(
      status,
      `GitHub API returned HTTP ${status} for ${method} ${url.pathname}; its body could not be read.`,
      undefined,
      retryAfterAt(header("retry-after"), Date.now()),
      rateExhausted,
    );
  }
  if (sent.oversize) {
    if (!refusal) throw new GithubResponseTooLarge();
    throw new GithubHttpError(
      status,
      `GitHub API returned HTTP ${status} for ${method} ${url.pathname}, over this read's size bound.`,
      undefined,
      retryAfterAt(header("retry-after"), Date.now()),
      rateExhausted,
    );
  }
  // A bounded request's signal fences everything below: an answer it
  // overtook is neither parsed nor cached. A refusal still throws below.
  if (options.maxBodyBytes !== undefined && !refusal)
    options.signal?.throwIfAborted();
  let text = sent.text;
  let link = header("link");
  let scopes = header("x-oauth-scopes");
  if (status === 304 && cached && cacheKey) {
    const overlapped =
      !fresh && current !== undefined && current.etag === cached.etag;
    // A 304 updates the stored headers it carries (RFC 9111): a live Link
    // replaces the cached one, here and for every later revalidation. If a
    // newer answer for the same entity updated it meanwhile, its headers
    // stand unless this one names a next page.
    const entry = overlapped
      ? linkNamesNext(link)
        ? { ...current, link }
        : current
      : link === null
        ? cached
        : { ...cached, link };
    // Refresh recency so a hot poll is the last entry evicted. An entry
    // replaced or evicted meanwhile answers this request alone.
    if (fresh || overlapped) {
      conditionalCache.delete(cacheKey);
      conditionalCache.set(cacheKey, entry);
    }
    const live = link;
    ({ text, link } = entry);
    // An `effectiveLink` caller judges a live Link as this answer's own,
    // even where an overlapping newer entry stands.
    if (options.effectiveLink && live !== null) link = live;
    scopes ??= entry.scopes;
  } else if (!ok && !options.acceptStatuses?.includes(status)) {
    throw new GithubHttpError(
      status,
      `GitHub API returned HTTP ${status} for ${method} ${url.pathname}: ${text.slice(0, 400)}`,
      text,
      retryAfterAt(header("retry-after"), Date.now()),
      rateExhausted,
      options.rateLimitedRefusal?.(text) === true,
    );
  } else if (
    cacheKey &&
    ok &&
    !fresh &&
    current !== undefined &&
    current.etag === header("etag") &&
    linkNamesNext(current.link) &&
    !linkNamesNext(link)
  ) {
    // An older full answer for an entity a newer answer named a next page
    // for: the entry stands, and this answer is paged too, unless its caller
    // judges its own Link (`effectiveLink`).
    if (!options.effectiveLink) link = current.link;
  } else if (cacheKey && ok && overtaken) {
    // An older full answer the entry was taken from meanwhile answers its
    // caller alone. Under the same ETag it may still add a next page.
    if (
      status === 200 &&
      current.etag === header("etag") &&
      linkNamesNext(link)
    ) {
      conditionalCache.delete(cacheKey);
      conditionalCache.set(cacheKey, { ...current, link });
    }
  } else if (cacheKey && ok) {
    const etag = header("etag");
    conditionalCache.delete(cacheKey);
    // Only a whole answer is kept: a 304 serves it back as a 200, so a
    // partial or other 2xx body must never be revalidated into one.
    if (
      status === 200 &&
      etag &&
      text.length <= CONDITIONAL_CACHE_MAX_BODY_CHARS
    ) {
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
  const retryAt = retryAfterAt(header("retry-after"), Date.now());
  return {
    data,
    status: status === 304 ? 200 : status,
    nextUrl: parseNextLink(link),
    nextLinked: linkNamesNext(link),
    rateRemaining,
    ...(rateExhausted ? { rateExhausted: true as const } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
    scopes: parseScopes(scopes),
    principal,
    ...(options.effectiveLink ? { link } : {}),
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
  /** The body was over `maxBodyBytes`: `text` is empty, the stream cancelled. */
  oversize?: true;
  /**
   * The `maxBodyBytes` body could not be read whole (a read or cancellation
   * failed, or the signal fired first): `text` is empty, the stream
   * cancelled, and this is why.
   */
  failure?: { error: unknown };
  /** The cached entry whose ETag the request carried, if any. */
  cached: CachedAnswer | undefined;
  /**
   * The entry under the answering principal's key when the answered request
   * was sent (undefined: none), or null when unknown because the request was
   * sent as another principal.
   */
  seen: CachedAnswer | undefined | null;
}

type RequestOptions = {
  body?: unknown;
  signal?: AbortSignal;
  dispatchGuard?: () => void;
  answeredBy?: (principal: string) => boolean;
  refuseRedirects?: true;
  maxBodyBytes?: number;
};

/**
 * `work`, or once `signal` fires first, a rejection with its reason. The
 * abort listener never outlives the race, and `work` settling later is
 * handled, never an unhandled rejection.
 */
function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error as Error);
      },
    );
  });
}

/**
 * `res`'s body as text, read at most `max` bytes far: a declared or actual
 * length past it cancels the stream and reads as oversize, with no text. A
 * read that fails, or that `signal` overtakes, cancels the stream and
 * rejects. A cancellation is waited for only until `signal` fires, and its
 * own failure is ignored: the stream is given up either way.
 */
async function boundedText(
  res: Response,
  max: number,
  signal: AbortSignal | undefined,
): Promise<{ text: string; oversize?: true }> {
  const cancel = (cancelling: Promise<void>) =>
    untilAborted(cancelling, signal).catch(() => undefined);
  const declared = res.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
    if (res.body) await cancel(res.body.cancel());
    return { text: "", oversize: true };
  }
  if (!res.body) return { text: "" };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await cancel(reader.cancel());
        return { text: "", oversize: true };
      }
      chunks.push(value);
    }
  } catch (error) {
    await cancel(reader.cancel(error));
    throw error;
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks)) };
}

async function sendWithToken(
  config: GithubTokenConfig,
  method: string,
  url: URL,
  accept: string,
  cacheKeyOf: (principal: string) => string | null,
  options: RequestOptions,
): Promise<SentRequest> {
  const principal = githubPrincipal(config);
  const cacheKey = cacheKeyOf(principal);
  const cached = cacheKey ? conditionalCache.get(cacheKey) : undefined;
  const send = (target: URL) =>
    fetch(target, {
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
      ...(config.stateless || options.refuseRedirects
        ? { redirect: "manual" as const }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  let current = url;
  options.dispatchGuard?.();
  let res = await send(current);
  // Stateless: a redirect is followed here, by code, and only within the
  // API's origin; the token never goes anywhere else (Task-1449). Each
  // `Location` resolves against the URL of the answer that carried it.
  for (
    let hops = 0;
    config.stateless &&
    !options.refuseRedirects &&
    REDIRECT_STATUSES.has(res.status);
  ) {
    const location = res.headers.get("location");
    await res.body?.cancel();
    const target = location !== null ? redirectTarget(location, current) : null;
    if (
      !target ||
      target.origin !== GITHUB_API_BASE ||
      method !== "GET" ||
      ++hops > MAX_REDIRECT_HOPS
    )
      throw new GithubOriginRefusal("redirect");
    current = target;
    res = await send(current);
  }
  let body: Pick<SentRequest, "text" | "oversize" | "failure">;
  if (options.maxBodyBytes === undefined) body = { text: await res.text() };
  else
    try {
      body = await boundedText(res, options.maxBodyBytes, options.signal);
    } catch (error) {
      // The status and headers arrived: `githubRequest` judges them.
      body = { text: "", failure: { error } };
    }
  return {
    status: res.status,
    header: (name) => res.headers.get(name),
    ...body,
    principal,
    cached,
    seen: cached,
  };
}

function isStateless(config: GithubApiConfig): boolean {
  return "token" in config && config.stateless === true;
}

/** A redirect's `Location` against the URL it answered; null if unparsable. */
function redirectTarget(location: string, base: URL): URL | null {
  try {
    return new URL(location, base);
  } catch {
    return null;
  }
}

/**
 * GET an API `path` whose answer is a redirect to pre-signed storage (a job
 * log), with no Accept, no ETag and no rate record. Redirects are followed by
 * code under `redirect: "manual"`: at most {@link MAX_REDIRECT_HOPS}, each to
 * an `https:` URL. A hop within the API request's own origin (a renamed or
 * transferred repository) keeps the token; the first hop to any other origin
 * drops it, and every later hop stays credential-free even back on the API
 * (Task-1449). A stateless config is held to {@link GITHUB_API_BASE} as in
 * {@link githubRequest}. Refusals never name a URL. The answer is returned
 * unread, whatever its status.
 */
export async function githubFetchRedirectedOffApi(
  config: GithubTokenConfig,
  path: string,
  signal?: AbortSignal,
): Promise<Response> {
  const base = config.apiBaseUrl.replace(/\/$/, "");
  if (config.stateless && base !== GITHUB_API_BASE)
    throw new GithubOriginRefusal("url");
  const url = new URL(`${base}${path}`);
  if (config.stateless && url.origin !== GITHUB_API_BASE)
    throw new GithubOriginRefusal("url");
  const apiOrigin = url.origin;
  let target: URL = url;
  let credentialed = true;
  for (let hops = 0; ; hops++) {
    const res: Response = await fetch(target, {
      headers: credentialed
        ? {
            Authorization: `Bearer ${config.token}`,
            "User-Agent": "personal-assistant",
            "X-GitHub-Api-Version": GITHUB_API_VERSION,
          }
        : { "User-Agent": "personal-assistant" },
      redirect: "manual",
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers.get("location");
    await res.body?.cancel();
    const next = location !== null ? redirectTarget(location, target) : null;
    if (!next || next.protocol !== "https:" || hops >= MAX_REDIRECT_HOPS)
      throw new GithubOriginRefusal("redirect");
    credentialed &&= next.origin === apiOrigin;
    target = next;
  }
}

/**
 * Fetch `url` with no credential and no header copied from anywhere, under
 * `redirect: "manual"`, following at most {@link MAX_REDIRECT_HOPS}
 * redirects by code; every URL it requests must be `https:`. For pre-signed
 * storage URLs: a job log's blob, a file's `download_url` (Task-1449). Logs
 * nothing, and its refusals never name a URL. A body of a redirect it
 * follows is discarded.
 */
export async function fetchRedirectedWithoutCredential(
  url: string,
  signal?: AbortSignal,
  hopsLeft: number = MAX_REDIRECT_HOPS,
): Promise<Response> {
  let target = redirectTarget(url, new URL(GITHUB_API_BASE));
  for (let hops = 0; ; hops++) {
    if (!target || target.protocol !== "https:")
      throw new GithubOriginRefusal("redirect");
    const res = await fetch(target, {
      headers: { "User-Agent": "personal-assistant" },
      redirect: "manual",
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers.get("location");
    await res.body?.cancel();
    if (location === null || hops >= hopsLeft)
      throw new GithubOriginRefusal("redirect");
    target = redirectTarget(location, target);
  }
}

/**
 * Whether any of this module's state (the ETag cache, the rate map, the
 * cached login) holds `text`: the custody tests' inspector for a stateless
 * token (Task-1449 V1b).
 */
export function githubClientStateHolds(text: string): boolean {
  for (const [key, entry] of conditionalCache)
    if (key.includes(text) || JSON.stringify(entry).includes(text)) return true;
  for (const key of rateLimits.keys()) if (key.includes(text)) return true;
  for (const key of graphqlRateLimits.keys())
    if (key.includes(text)) return true;
  return (
    cachedLogin !== null &&
    (cachedLogin.token.includes(text) || cachedLogin.login.includes(text))
  );
}

/**
 * The gateway's leg: only `https://api.github.com` and the default Accept,
 * refused here otherwise, so the edge's allowlist sees exactly the request
 * this client means. A 304 made under another login than the cached entry's
 * is a miss, sent again without `If-None-Match`, unless the request is
 * guarded: then it is never sent again, and a 304 with no cached entry at
 * all reaches the caller as one. An answer `answeredBy` refuses is never
 * sent again either.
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
  let asked = gatewayPrincipal(config, config.gateway.login);
  const cacheKey = cacheKeyOf(asked);
  let cached = cacheKey ? conditionalCache.get(cacheKey) : undefined;
  let seen = cached;
  const { answeredBy } = options;
  const onAnswer = answeredBy
    ? (login: string) => void answeredBy(gatewayPrincipal(config, login))
    : undefined;
  let answer = await config.gateway.send(
    cached ? { ...request, ifNoneMatch: cached.etag } : request,
    options.signal,
    options.dispatchGuard,
    onAnswer,
  );
  const refused =
    answeredBy !== undefined &&
    !answeredBy(gatewayPrincipal(config, answer.login));
  if (
    !refused &&
    answer.status === 304 &&
    (!cached || gatewayPrincipal(config, answer.login) !== asked)
  ) {
    if (cached && options.dispatchGuard) throw new GithubPrincipalChanged();
    cached = undefined;
    // Guarded: a 304 with nothing to validate is not asked again; it fails
    // as the 304 it is.
    if (!options.dispatchGuard) {
      asked = gatewayPrincipal(config, config.gateway.login);
      const key = cacheKeyOf(asked);
      seen = key ? conditionalCache.get(key) : undefined;
      answer = await config.gateway.send(
        request,
        options.signal,
        options.dispatchGuard,
        onAnswer,
      );
    }
  }
  const headers = answer.headers;
  const principal = gatewayPrincipal(config, answer.login);
  const oversize =
    options.maxBodyBytes !== undefined &&
    Buffer.byteLength(answer.body) > options.maxBodyBytes;
  return {
    status: answer.status,
    header: (name) =>
      Object.hasOwn(headers, name) ? (headers[name] ?? null) : null,
    ...(oversize
      ? { text: "", oversize: true as const }
      : { text: answer.body }),
    principal,
    cached,
    seen: principal === asked ? seen : null,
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
 * The latest reset a REST core window may name, in epoch seconds: the last
 * second of the year 9999. Any later value cannot be epoch seconds of a
 * calendar date, and every epoch-milliseconds timestamp since 1978 lies
 * beyond it, so a reset sent in the wrong unit is never trusted as seconds.
 * Unlike GraphQL's, a far but real deadline (`4102444800`) still counts.
 */
const MAX_CORE_RESET_SECONDS = 253_402_300_799;

/**
 * Responses to parallel requests land in completion order, not budget order,
 * so within one window the LOWEST remainder wins; a later window replaces it
 * and a late answer from an earlier one is ignored. Only a usable window
 * counts: a whole, non-negative decimal remainder and a reset in whole epoch
 * seconds that lies ahead and at most {@link MAX_CORE_RESET_SECONDS}. Any
 * other answer (a blank, fractional, signed or exponent remainder; a reset
 * that is malformed, ended, in milliseconds or unsafe) records nothing and
 * displaces no window; it is never clamped into a deadline.
 */
function recordCoreRateLimit(
  principal: string,
  resource: string,
  remainingHeader: string | null,
  resetHeader: string | null,
): void {
  if (resource !== "core") return;
  const remaining = wholeOrNull(remainingHeader);
  const reset = wholeOrNull(resetHeader);
  if (remaining === null || reset === null || reset > MAX_CORE_RESET_SECONDS)
    return;
  const resetAt = reset * 1_000;
  if (resetAt <= Date.now()) return;
  const entry = rateLimits.get(principal);
  if (!entry || resetAt > entry.resetAt)
    rateLimits.set(principal, { remaining, resetAt });
  else if (resetAt === entry.resetAt && remaining < entry.remaining)
    entry.remaining = remaining;
}

/** The GraphQL endpoint, at the API root or under a GHES `/api`. */
const GRAPHQL_PATH = /^(\/api)?\/graphql\/?$/;

/**
 * How far ahead a GraphQL window's reset may lie: the longest timer delay,
 * far beyond GitHub's hourly windows, as for `Retry-After`.
 */
const MAX_GRAPHQL_RESET_AHEAD_MS = MAX_RETRY_AFTER_MS;

/** A rate header's whole, non-negative number; null otherwise. */
function wholeOrNull(value: string | null): number | null {
  return value !== null && /^\d{1,15}$/.test(value.trim())
    ? Number(value.trim())
    : null;
}

/**
 * The GraphQL counterpart of {@link recordCoreRateLimit}, under the same
 * window rules: the lowest remainder per window, a later window replaces
 * it, a late answer from an earlier one is ignored. Only a usable window
 * counts: its reset, in epoch seconds, must lie ahead by at most
 * {@link MAX_GRAPHQL_RESET_AHEAD_MS} once in safe milliseconds. Any other
 * answer (a reset in milliseconds, an unsafe, ended or far one) records
 * nothing and evicts no one; it is never clamped into a deadline.
 */
function recordGraphqlRateLimit(
  principal: string,
  resource: string | null,
  remainingHeader: string | null,
  resetHeader: string | null,
): void {
  if (resource !== null && resource !== "graphql") return;
  const remaining = wholeOrNull(remainingHeader);
  const reset = wholeOrNull(resetHeader);
  if (remaining === null || reset === null) return;
  const now = Date.now();
  const resetAt = reset * 1_000;
  if (
    !Number.isSafeInteger(resetAt) ||
    resetAt <= now ||
    resetAt - now > MAX_GRAPHQL_RESET_AHEAD_MS
  )
    return;
  const entry = graphqlRateLimits.get(principal);
  if (entry && resetAt < entry.resetAt) return;
  const next =
    entry && resetAt === entry.resetAt
      ? { remaining: Math.min(remaining, entry.remaining), resetAt }
      : { remaining, resetAt };
  graphqlRateLimits.delete(principal);
  graphqlRateLimits.set(principal, next);
  if (graphqlRateLimits.size <= GRAPHQL_RATE_LIMITS_MAX) return;
  for (const [key, value] of graphqlRateLimits)
    if (value.resetAt <= now) graphqlRateLimits.delete(key);
  while (graphqlRateLimits.size > GRAPHQL_RATE_LIMITS_MAX) {
    const oldest = graphqlRateLimits.keys().next().value;
    if (oldest === undefined) break;
    graphqlRateLimits.delete(oldest);
  }
}

let cachedLogin: { token: string; login: string } | null = null;

/**
 * The login `config` is KNOWN to act as right now, without asking: a gateway
 * config's latest answer, or the login GitHub last named for this exact token.
 * Null when nothing has proven it yet (a fresh process, a new token, a
 * stateless config), so a caller binding evidence to "you" treats it as
 * unknown rather than trusting an older answer.
 */
export function knownGithubLogin(config: GithubApiConfig): string | null {
  if (!("token" in config)) return config.gateway.login;
  if (config.stateless || cachedLogin?.token !== config.token) return null;
  return cachedLogin.login;
}

/**
 * GitHub named `login` as the viewer of an answer made with `config` (a
 * GraphQL `viewer { login }`), so {@link resolveAuthenticatedLogin} and
 * {@link knownGithubLogin} need not ask `/user`. A gateway config records its
 * own login per answer, and a stateless one keeps nothing.
 */
export function rememberGithubLogin(
  config: GithubApiConfig,
  login: string,
): void {
  if (!("token" in config) || config.stateless || !login) return;
  cachedLogin = { token: config.token, login };
}

/**
 * Resolve the authenticated user's login via `/user`. A token config caches
 * it per token. A gateway config (Task-1450) asks the edge every time, never
 * cached, so a changed GitHub connection or personal access token is seen at
 * once: the login is the body's only when it equals, ignoring case, the login
 * the gateway answered under; else null, as for any failure.
 */
export async function resolveAuthenticatedLogin(
  config: GithubApiConfig,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!("token" in config)) return gatewayLogin(config, signal);
  if (!config.stateless && cachedLogin && cachedLogin.token === config.token)
    return cachedLogin.login;
  try {
    const res = await githubRequest<{ login?: string }>(
      config,
      "GET",
      "/user",
      { ...(signal !== undefined ? { signal } : {}) },
    );
    const login = typeof res.data?.login === "string" ? res.data.login : null;
    if (login && !config.stateless)
      cachedLogin = { token: config.token, login };
    return login;
  } catch {
    return null;
  }
}

/**
 * `GET /user` through the gateway, sent straight to the transport: no ETag,
 * so no 304 can answer from a cached body of another login. The status and
 * body are checked as {@link githubRequest} checks them.
 */
async function gatewayLogin(
  config: GithubGatewayConfig,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  try {
    const answer = await config.gateway.send(
      { method: "GET", path: "/user", query: {} },
      signal,
    );
    if (answer.status < 200 || answer.status >= 300) return null;
    const body = parseBody(answer.body, true) as { login?: unknown } | null;
    const login = body?.login;
    return typeof login === "string" &&
      login !== "" &&
      login.toLowerCase() === answer.login.toLowerCase()
      ? login
      : null;
  } catch {
    return null;
  }
}

/** A GitHub login as `/user` spells it. */
const GITHUB_LOGIN = /^[A-Za-z0-9-]{1,39}$/;

/** A GitHub account that answered `GET /user`: its numeric ID and login. */
interface GithubAccount {
  id: number;
  login: string;
}

/** `GET /user` answered without proving one account. Fixed text. */
export class GithubAccountUnproven extends Error {
  constructor() {
    super("GitHub didn't identify the connected account.");
    this.name = "GithubAccountUnproven";
  }
}

/**
 * The account `config` authenticates as, from a fresh `GET /user`, or a THROW:
 * a {@link GithubHttpError} (no body in its message) for a GitHub status, and
 * {@link GithubAccountUnproven} for a body that is not JSON or lacks a
 * positive safe integer `id` and a login. Nothing is cached. A redirect is
 * never followed: it fails as its status, with no second send. Through the
 * gateway the request goes straight to the transport, without `If-None-Match`,
 * so no 304 answers from another login's body, and the body's login must
 * equal, ignoring case, the login the gateway answered under. Its rate
 * headers are recorded, and a status error's
 * {@link GithubHttpError.rateExhausted} read, as {@link githubRequest} does
 * both. A stateless config is refused: it has no principal to bind.
 * `dispatchGuard` is {@link githubRequest}'s. An answer that arrives once
 * `signal` fired rejects with its reason.
 */
export async function readAuthenticatedAccount(
  config: GithubApiConfig,
  signal?: AbortSignal,
  dispatchGuard?: () => void,
): Promise<GithubAccount> {
  if (isStateless(config)) throw new GithubOriginRefusal("url");
  let body: unknown;
  if ("token" in config) {
    try {
      body = (
        await githubRequest<unknown>(config, "GET", "/user", {
          refuseRedirects: true,
          ...(signal !== undefined ? { signal } : {}),
          ...(dispatchGuard !== undefined ? { dispatchGuard } : {}),
        })
      ).data;
    } catch (err) {
      if (err instanceof SyntaxError) throw new GithubAccountUnproven();
      throw err;
    }
  } else {
    const answer = await config.gateway.send(
      { method: "GET", path: "/user", query: {} },
      signal,
      dispatchGuard,
    );
    const header = (name: string) =>
      Object.hasOwn(answer.headers, name)
        ? (answer.headers[name] ?? null)
        : null;
    recordCoreRateLimit(
      gatewayPrincipal(config, answer.login),
      header("x-ratelimit-resource") ?? "core",
      header("x-ratelimit-remaining"),
      header("x-ratelimit-reset"),
    );
    signal?.throwIfAborted();
    if (answer.status < 200 || answer.status >= 300)
      throw new GithubHttpError(
        answer.status,
        `GitHub API returned HTTP ${answer.status} for GET /user`,
        answer.body,
        undefined,
        wholeOrNull(header("x-ratelimit-remaining")) === 0,
      );
    try {
      body = JSON.parse(answer.body) as unknown;
    } catch {
      throw new GithubAccountUnproven();
    }
    const login = (body as { login?: unknown } | null)?.login;
    if (
      typeof login !== "string" ||
      login.toLowerCase() !== answer.login.toLowerCase()
    )
      throw new GithubAccountUnproven();
  }
  signal?.throwIfAborted();
  const { id, login } = (body ?? {}) as { id?: unknown; login?: unknown };
  if (
    typeof id !== "number" ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof login !== "string" ||
    !GITHUB_LOGIN.test(login)
  )
    throw new GithubAccountUnproven();
  return { id, login };
}

/**
 * Whether a response's `principal` ({@link GithubResponse}) is `config`'s own
 * when its account is `login`: the token config's token, or the gateway
 * config's route under exactly that login (ignoring case), never the
 * transport's latest login. A stateless config has no principal to match.
 */
export function githubAnswerIsFrom(
  config: GithubApiConfig,
  principal: string,
  login: string,
): boolean {
  if ("token" in config) return !config.stateless && principal === config.token;
  return principal === gatewayPrincipal(config, login);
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
 * The {@link GithubGraphqlError} of an answer's nonempty `errors` list: its
 * nonempty text messages as reasons, complete only when every error had
 * one. The one reading of an `errors` list for every GraphQL caller.
 */
export function githubGraphqlAnswerError(
  errors: readonly unknown[],
  principal?: string,
): GithubGraphqlError {
  const messages = errors.map((item) =>
    item && typeof item === "object" && "message" in item
      ? (item as { message?: unknown }).message
      : undefined,
  );
  const texts = messages.filter(
    (message): message is string =>
      typeof message === "string" && message.length > 0,
  );
  return new GithubGraphqlError(
    `GitHub GraphQL query failed: ${texts.join("; ") || "unspecified error"}`,
    texts,
    {
      complete: texts.length === errors.length,
      ...(principal !== undefined ? { principal } : {}),
    },
  );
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
    throw githubGraphqlAnswerError(res.data.errors, res.principal);
  if (!res.data.data)
    throw new GithubGraphqlError("GitHub GraphQL query returned no data.", [], {
      principal: res.principal,
    });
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
 * One of the two REST reads behind a commit's CI: `check-runs` (the Checks
 * API's latest runs, GitHub's default filter) or `status` (the legacy
 * combined status), one page of 100 each, never walked. The ONE place both
 * requests are built, for {@link githubRefChecks}'s summary and for the
 * guarded Watch evidence (`githubCommitCiEvidence` in `gitHosting.ts`), which
 * must see the raw answer before any projection. A failure throws as from
 * {@link githubRequest}.
 */
export function githubCommitCiRead(
  config: GithubApiConfig,
  owner: string,
  repo: string,
  ref: string,
  half: "check-runs" | "status",
  options: {
    signal?: AbortSignal;
    dispatchGuard?: () => void;
    answeredBy?: (principal: string) => boolean;
  } = {},
): Promise<GithubResponse<unknown>> {
  return githubRequest<unknown>(
    config,
    "GET",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(ref)}/${half}`,
    {
      query: { per_page: 100 },
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.dispatchGuard !== undefined
        ? { dispatchGuard: options.dispatchGuard }
        : {}),
      ...(options.answeredBy !== undefined
        ? { answeredBy: options.answeredBy }
        : {}),
    },
  );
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
  const options = signal !== undefined ? { signal } : {};
  const [checkRes, statusRes] = (await Promise.all([
    githubCommitCiRead(config, owner, repo, ref, "check-runs", options),
    // NOT caught. Substituting an empty status set here let check-runs report
    // `success` while the legacy commit statuses were simply unknown — a clean
    // answer assembled from half the evidence. Both endpoints must answer, or
    // the caller is told nothing and can omit the row.
    githubCommitCiRead(config, owner, repo, ref, "status", options),
  ])) as [
    GithubResponse<{
      total_count?: number;
      check_runs?: Record<string, any>[];
    }>,
    GithubResponse<{
      sha?: string;
      total_count?: number;
      statuses?: Record<string, any>[];
    }>,
  ];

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

/**
 * Whether a `Link` header names a `next` relation: the URIs are dropped, then
 * every `rel` parameter, quoted or not and in any case, is read as a
 * space-separated relation list. Only for refusing a partial answer; it
 * follows nothing.
 */
function linkNamesNext(header: string | null): boolean {
  if (header === null) return false;
  const params = header.replace(/<[^>]*>/g, "");
  for (const match of params.matchAll(
    /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,"]+))/gi,
  ))
    if (
      (match[1] ?? match[2] ?? "").toLowerCase().split(/\s+/).includes("next")
    )
      return true;
  return false;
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

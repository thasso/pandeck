/**
 * Client mode's GitHub through the gateway (Task-1448): the client link
 * (`gatewayClientLink.ts`) installs this port, and a repository the gateway's
 * GitHub App installation covers takes its requests through `github.api`
 * (gateway client 1.6), where the edge adds the user's own token to an
 * allowlisted request. This server holds no token for them.
 *
 * - **Transport.** Each call is bounded at 20 s and passes the caller's
 *   signal on as a cancel. A FIFO queue keeps at most 8 calls in flight and
 *   256 waiting; a waiting call leaves on its signal, and one past the queue
 *   is refused. A busy gateway is asked again up to 3 times.
 * - **Coverage.** A repository is covered when an installation the user's
 *   token reaches is `repository_selection: "all"` for its owner or lists it.
 *   Nothing is covered until the first complete read; reads run on every link
 *   connect and every 10 minutes. A complete read replaces the coverage; only
 *   GitHub not connected at the gateway (from any call), a 401 on the read or
 *   an edge without `github.api` clears it, and everything else keeps the
 *   last complete one, so a running flow never switches principal. While
 *   GitHub is not connected, reads run every 60 s. An installation removed
 *   between the two reads (a 404) keeps the coverage and earns exactly one
 *   immediate re-read.
 * - **Personal access token (1.7, Task-1566).** A second config,
 *   `githubGatewayPatConfig()`, sends every request with `credential:
 *   "pat"` on the same transport and queue, and keeps its own login, so its
 *   principal (`gateway-pat:<login>`) never mixes with the user config's.
 *   The client link says on every connect whether the edge speaks 1.7; an
 *   edge known to be older gets no such config, and the link never sends it
 *   the key. Before the first connect the version is unknown, the config
 *   exists, and its calls fail as the link is not connected; this server's
 *   own token never serves that work in client mode.
 *
 * Refusal texts are fixed here; the gateway's own text never shows.
 */
import {
  GITHUB_API_BASE,
  githubRequest,
  type GithubApiConfig,
  type GithubGatewayAnswer,
  type GithubGatewayConfig,
  type GithubGatewayRequest,
  type GithubResponse,
} from "./githubClient.ts";

/** What one `github.api` call settled with, as the link reads it. */
export type RemoteGithubResult =
  | { ok: true; answer: GithubGatewayAnswer }
  /**
   * The edge's failure code, `unknown_method` from an edge before 1.6,
   * `pat_unsupported` for a `credential: "pat"` request the link did not
   * send because the edge is older than 1.7, `gateway_unavailable` when the
   * link could not make the call or read its answer, or `aborted` once the
   * call's signal fired.
   */
  | { ok: false; code: string };

/** The client link's `github.api`; it never throws. */
export interface RemoteGithubLink {
  call(
    request: GithubGatewayRequest,
    signal: AbortSignal,
  ): Promise<RemoteGithubResult>;
}

/** One covered owner, as Settings names it. */
export interface GatewayCoverageEntry {
  owner: string;
  /** Every repository of the owner, or how many the installation selects. */
  repositories: "all" | number;
}

/** Bounds, overridable by tests. */
export interface RemoteGithubLimits {
  /** Bounds one call, its queue wait excluded. */
  callMs: number;
  inFlight: number;
  waiting: number;
  /** The waits before each repeat of a call the gateway found busy. */
  busyRetryMs: readonly number[];
  refreshMs: number;
  /** The read cadence while GitHub is not connected at the gateway. */
  disconnectedRefreshMs: number;
}

const LIMITS: RemoteGithubLimits = {
  callMs: 20_000,
  inFlight: 8,
  waiting: 256,
  busyRetryMs: [250, 500, 1_000],
  refreshMs: 10 * 60_000,
  disconnectedRefreshMs: 60_000,
};

const INSTALLATION_PAGES = 5;
const INSTALLATION_REPOSITORY_PAGES = 30;
const PAGE_SIZE = 100;

/** Why a call through the gateway failed, as this server says it. */
const FAILURES = {
  github_not_connected:
    "GitHub is not connected at the gateway; connect it on the gateway page.",
  github_reconnect:
    "The gateway's GitHub sign-in no longer works; connect GitHub again on the gateway page.",
  vault_locked: "The vault is locked.",
  vault_unavailable:
    "The gateway could not read its GitHub connection; try again.",
  github_not_allowed: "The gateway does not forward this GitHub request.",
  github_busy:
    "Too many GitHub requests through the gateway at once; try again.",
  github_unreachable: "The gateway could not reach GitHub; try again.",
  github_too_large: "GitHub's answer is too large for the gateway to forward.",
  github_pat_other_user:
    "The personal access token on the gateway belongs to another GitHub account than your GitHub connection; replace or remove it on the gateway page.",
  github_identity_unproven:
    "Your GitHub connection on the gateway needs to be connected again before its personal access token can be used; reconnect or remove GitHub on the gateway page.",
  github_tool_off: "This tool is turned off for Pandeck on the gateway page.",
  pat_unsupported:
    "The gateway does not forward GitHub requests with its personal access token; update the gateway.",
  unknown_method:
    "The gateway does not forward GitHub requests; update the gateway.",
  gateway_unavailable:
    "The credential gateway is unreachable; try again shortly.",
  queue_full:
    "Too many GitHub requests are waiting for the gateway; try again.",
  timeout: "The gateway did not answer the GitHub request in time; try again.",
  refused: "The gateway refused the GitHub request.",
} as const;
type GithubGatewayFailure = keyof typeof FAILURES;

/** A call through the gateway that failed, by code; its text is fixed here. */
class GithubGatewayError extends Error {
  constructor(readonly code: GithubGatewayFailure) {
    super(FAILURES[code]);
  }
}

/**
 * The gateway refused a request as outside its allowlist
 * (`github_not_allowed`). For a route Pandeck sends in the shape the current
 * allowlist admits, that means an edge older than the route.
 */
export function isGithubGatewayNotAllowed(err: unknown): boolean {
  return err instanceof GithubGatewayError && err.code === "github_not_allowed";
}

function failureOf(code: string): GithubGatewayFailure {
  return Object.hasOwn(FAILURES, code) && code !== "refused"
    ? (code as GithubGatewayFailure)
    : "refused";
}

/** Codes that mean GitHub is not connected at the gateway: they clear. */
const NOT_CONNECTED = new Set(["github_not_connected", "github_reconnect"]);

interface Coverage {
  allOwners: Set<string>;
  repos: Set<string>;
  entries: GatewayCoverageEntry[];
}

/** A coverage read's outcome. */
type ReadOutcome =
  | { kind: "complete"; coverage: Coverage }
  | { kind: "clear" }
  | { kind: "keep"; installationGone?: boolean };

interface Waiter {
  start(): void;
  fail(err: unknown): void;
}

interface Installed {
  link: RemoteGithubLink;
  limits: RemoteGithubLimits;
  log: (line: string) => void;
  onCoverageChanged: () => void;
  config: GithubGatewayConfig;
  login: string | null;
  /** The personal access token config (`credential: "pat"`). */
  patConfig: GithubGatewayConfig;
  patLogin: string | null;
  /**
   * Whether the edge of the latest connect speaks 1.7; undefined before the
   * first connect.
   */
  patSupported: boolean | undefined;
  coverage: Coverage | null;
  /** Cleared because GitHub is not connected at the gateway: 60 s reads. */
  disconnected: boolean;
  /** The edge has no `github.api`: no reads until the next connect. */
  outdated: boolean;
  active: number;
  waiting: Waiter[];
  timer: ReturnType<typeof setTimeout> | undefined;
  read: AbortController | undefined;
  /** Stops every call and read; aborted on uninstall. */
  stop: AbortController;
}

let installed: Installed | undefined;

/** Starts or restarts the port's reads; ends it on uninstall. */
export interface RemoteGithubHandle {
  /**
   * The link (re)connected: read the coverage now. `patSupported` says
   * whether this edge speaks gateway client 1.7 (`credential: "pat"`).
   */
  connected(patSupported: boolean): void;
  uninstall(): void;
}

/** Installs the client link's port; nothing is covered until a first read. */
export function installRemoteGithub(
  link: RemoteGithubLink,
  options: {
    log?: (line: string) => void;
    onCoverageChanged?: () => void;
    limits?: Partial<RemoteGithubLimits>;
  } = {},
): RemoteGithubHandle {
  installed?.stop.abort();
  const state: Installed = {
    link,
    limits: { ...LIMITS, ...options.limits },
    log: options.log ?? (() => {}),
    onCoverageChanged: options.onCoverageChanged ?? (() => {}),
    config: undefined as unknown as GithubGatewayConfig,
    login: null,
    patConfig: undefined as unknown as GithubGatewayConfig,
    patLogin: null,
    patSupported: undefined,
    coverage: null,
    disconnected: false,
    outdated: false,
    active: 0,
    waiting: [],
    timer: undefined,
    read: undefined,
    stop: new AbortController(),
  };
  state.config = {
    apiBaseUrl: GITHUB_API_BASE,
    gateway: {
      get login() {
        return state.login;
      },
      send: (request, signal, beforeSend, onAnswer) =>
        send(state, request, signal, beforeSend, onAnswer),
    },
  };
  state.patConfig = {
    apiBaseUrl: GITHUB_API_BASE,
    credential: "pat",
    gateway: {
      get login() {
        return state.patLogin;
      },
      send: (request, signal, beforeSend, onAnswer) =>
        send(
          state,
          { ...request, credential: "pat" },
          signal,
          beforeSend,
          onAnswer,
        ),
    },
  };
  installed = state;
  return {
    connected(patSupported) {
      if (installed !== state) return;
      state.outdated = false;
      state.patSupported = patSupported;
      startRead(state, false);
    },
    uninstall() {
      if (installed !== state) return;
      installed = undefined;
      clearTimeout(state.timer);
      state.timer = undefined;
      state.stop.abort();
      for (const waiter of state.waiting.splice(0))
        waiter.fail(new GithubGatewayError("gateway_unavailable"));
      if (state.coverage) {
        state.coverage = null;
        state.onCoverageChanged();
      }
    },
  };
}

/** The gateway's config for `owner/repo` when the coverage holds it. */
export function githubGatewayConfigFor(
  owner: string,
  repo: string,
): GithubGatewayConfig | null {
  const state = installed;
  if (!state?.coverage) return null;
  const lowerOwner = owner.toLowerCase();
  return state.coverage.allOwners.has(lowerOwner) ||
    state.coverage.repos.has(`${lowerOwner}/${repo.toLowerCase()}`)
    ? state.config
    : null;
}

/** The gateway's config when it covers anything, for unscoped reads. */
export function githubGatewayConfigIfCovering(): GithubGatewayConfig | null {
  const state = installed;
  return state?.coverage && state.coverage.entries.length > 0
    ? state.config
    : null;
}

/**
 * The gateway's personal access token config (1.7) for a repository the
 * coverage does not hold and for unscoped searches; null outside client
 * mode, and for an edge known to be older than 1.7 or without `github.api`.
 */
export function githubGatewayPatConfig(): GithubGatewayConfig | null {
  const state = installed;
  return state && state.patSupported !== false && !state.outdated
    ? state.patConfig
    : null;
}

/**
 * `config` working for the Pandeck-hosted tool `tool` (gateway client 1.13,
 * Task-1551): a gateway config's requests name the tool, so the edge
 * refuses them while it is off for Pandeck (`github_tool_off`); everything
 * else is the config's own (its login, base URL, credential route, so its
 * principal and every cache keyed by it). A token config is returned as is.
 * The name rides on each request through the queue and its retries; the
 * link drops it for an edge before 1.13.
 */
export function githubToolConfig<C extends GithubApiConfig>(
  config: C,
  tool: string,
): C {
  if (!("gateway" in config)) return config;
  const { gateway } = config;
  return {
    ...config,
    gateway: {
      get login() {
        return gateway.login;
      },
      send: (request, signal, beforeSend, onAnswer) =>
        gateway.send({ ...request, tool }, signal, beforeSend, onAnswer),
    },
  };
}

/** What Settings shows: null outside client mode, `[]` when nothing is covered. */
export function githubGatewayCoverage(): GatewayCoverageEntry[] | null {
  if (!installed) return null;
  return installed.coverage?.entries.map((entry) => ({ ...entry })) ?? [];
}

/* --------------------------------- transport -------------------------------- */

async function send(
  state: Installed,
  request: GithubGatewayRequest,
  signal: AbortSignal | undefined,
  beforeSend?: () => void,
  onAnswer?: (login: string) => void,
): Promise<GithubGatewayAnswer> {
  if (installed !== state) throw new GithubGatewayError("gateway_unavailable");
  const stopped = signal
    ? AbortSignal.any([signal, state.stop.signal])
    : state.stop.signal;
  await acquire(state, stopped);
  try {
    for (let attempt = 0; ; attempt += 1) {
      beforeSend?.();
      const result = await callOnce(state, request, stopped, signal);
      if (result.ok) {
        if (request.credential === "pat") state.patLogin = result.answer.login;
        else state.login = result.answer.login;
        // In the same step: no later guard can run before the caller knows
        // who answered, whatever another answer does to the latest login.
        onAnswer?.(result.answer.login);
        return result.answer;
      }
      const code = failureOf(result.code);
      const wait = state.limits.busyRetryMs[attempt];
      if (code === "github_busy" && wait !== undefined) {
        await delay(wait, stopped);
        continue;
      }
      failed(state, code);
      throw new GithubGatewayError(code);
    }
  } finally {
    release(state);
  }
}

/** One call, bounded; an abort reads as the caller's or as the timeout. */
async function callOnce(
  state: Installed,
  request: GithubGatewayRequest,
  stopped: AbortSignal,
  signal: AbortSignal | undefined,
): Promise<RemoteGithubResult> {
  const bound = AbortSignal.timeout(state.limits.callMs);
  const result = await state.link.call(
    request,
    AbortSignal.any([stopped, bound]),
  );
  if (result.ok || result.code !== "aborted") return result;
  if (signal?.aborted) throw abortError(signal);
  return {
    ok: false,
    code: state.stop.signal.aborted ? "gateway_unavailable" : "timeout",
  };
}

/**
 * A failed call's effect on the coverage, from any call. A clear voids the
 * read in flight: asked before it, that read's answer is stale, and must
 * neither restore the coverage nor reset the cadence.
 */
function failed(state: Installed, code: GithubGatewayFailure): void {
  if (installed !== state) return;
  if (NOT_CONNECTED.has(code)) {
    state.disconnected = true;
    voidRead(state);
    clearCoverage(state);
    schedule(state);
  } else if (code === "pat_unsupported") {
    // The link found this edge older than 1.7 (a connect raced the call).
    state.patSupported = false;
  } else if (code === "unknown_method") {
    state.outdated = true;
    voidRead(state);
    clearCoverage(state);
    clearTimeout(state.timer);
    state.timer = undefined;
  }
}

/** Aborts the read in flight; its completion then finds itself replaced. */
function voidRead(state: Installed): void {
  state.read?.abort();
  state.read = undefined;
}

function acquire(state: Installed, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (state.active < state.limits.inFlight) {
    state.active += 1;
    return Promise.resolve();
  }
  if (state.waiting.length >= state.limits.waiting)
    return Promise.reject(new GithubGatewayError("queue_full"));
  return new Promise<void>((resolve, reject) => {
    const leave = (): void => {
      const at = state.waiting.indexOf(waiter);
      if (at >= 0) state.waiting.splice(at, 1);
      reject(abortError(signal));
    };
    const waiter: Waiter = {
      start() {
        signal.removeEventListener("abort", leave);
        resolve();
      },
      fail(err) {
        signal.removeEventListener("abort", leave);
        reject(err);
      },
    };
    state.waiting.push(waiter);
    signal.addEventListener("abort", leave, { once: true });
  });
}

/** Hands the slot to the first waiting call, else frees it. */
function release(state: Installed): void {
  const next = state.waiting.shift();
  if (next) next.start();
  else state.active -= 1;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError(signal));
    const done = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", done);
      resolve();
    }, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("The GitHub request was cancelled.");
}

/* --------------------------------- coverage --------------------------------- */

/**
 * Starts a read, ending one still running: a connect makes the running one's
 * answer stale. `retry` marks the one immediate re-read after a removed
 * installation, which earns no other.
 */
function startRead(state: Installed, retry: boolean): void {
  if (installed !== state) return;
  clearTimeout(state.timer);
  state.timer = undefined;
  state.read?.abort();
  const controller = new AbortController();
  state.read = controller;
  const signal = AbortSignal.any([controller.signal, state.stop.signal]);
  void readCoverage(state.config, signal, state.log)
    // Every failed call keeps the coverage; one that clears has cleared it
    // already, as any call does (`failed`).
    .catch((): ReadOutcome => ({ kind: "keep" }))
    .then((outcome) => {
      if (state.read !== controller) return;
      state.read = undefined;
      if (installed !== state || signal.aborted) return;
      if (outcome.kind === "complete") {
        state.disconnected = false;
        replaceCoverage(state, outcome.coverage);
      } else if (outcome.kind === "clear") {
        state.disconnected = true;
        clearCoverage(state);
      }
      if (outcome.kind === "keep" && outcome.installationGone && !retry)
        startRead(state, true);
      else schedule(state);
    });
}

/** The next read: 60 s while GitHub is not connected, else 10 minutes. */
function schedule(state: Installed): void {
  clearTimeout(state.timer);
  state.timer = undefined;
  if (installed !== state || state.outdated) return;
  const ms = state.disconnected
    ? state.limits.disconnectedRefreshMs
    : state.limits.refreshMs;
  state.timer = setTimeout(() => startRead(state, false), ms);
  state.timer.unref();
}

function replaceCoverage(state: Installed, next: Coverage): void {
  const changed =
    JSON.stringify(state.coverage?.entries ?? null) !==
    JSON.stringify(next.entries);
  state.coverage = next;
  if (changed) state.onCoverageChanged();
}

function clearCoverage(state: Installed): void {
  if (!state.coverage) return;
  state.coverage = null;
  state.onCoverageChanged();
}

type Installation = {
  id: number;
  owner: string;
  all: boolean;
};

/**
 * One coverage read: the installations the user's token reaches, then each
 * selected one's repositories. Complete only when every page answered and
 * none was over its cap.
 */
async function readCoverage(
  config: GithubGatewayConfig,
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<ReadOutcome> {
  const installations: Installation[] = [];
  let next: string | null = "/user/installations";
  for (let page = 0; next; page += 1) {
    if (page === INSTALLATION_PAGES) {
      log("github coverage: more installations than the read covers");
      return { kind: "keep" };
    }
    const res: GithubResponse<unknown> = await githubRequest<unknown>(
      config,
      "GET",
      next,
      {
        ...(page === 0 ? { query: { per_page: PAGE_SIZE } } : {}),
        acceptStatuses: [401],
        signal,
      },
    );
    if (res.status === 401) return { kind: "clear" };
    const batch = installationsOf(res.data);
    if (!batch) return { kind: "keep" };
    installations.push(...batch);
    next = res.nextUrl;
  }
  const allOwners = new Set<string>();
  const repos = new Set<string>();
  const entries: GatewayCoverageEntry[] = [];
  for (const installation of installations) {
    if (installation.all) {
      allOwners.add(installation.owner.toLowerCase());
      entries.push({ owner: installation.owner, repositories: "all" });
      continue;
    }
    let count = 0;
    let page: string | null =
      `/user/installations/${installation.id}/repositories`;
    for (let index = 0; page; index += 1) {
      if (index === INSTALLATION_REPOSITORY_PAGES) {
        log(
          "github coverage: an installation selects more repositories than the read covers",
        );
        return { kind: "keep" };
      }
      const res: GithubResponse<unknown> = await githubRequest<unknown>(
        config,
        "GET",
        page,
        {
          ...(index === 0 ? { query: { per_page: PAGE_SIZE } } : {}),
          acceptStatuses: [401, 404],
          signal,
        },
      );
      if (res.status === 401) return { kind: "clear" };
      if (res.status === 404) return { kind: "keep", installationGone: true };
      const names = repositoriesOf(res.data);
      if (!names) return { kind: "keep" };
      for (const name of names) {
        if (repos.has(name)) continue;
        repos.add(name);
        count += 1;
      }
      page = res.nextUrl;
    }
    entries.push({ owner: installation.owner, repositories: count });
  }
  return { kind: "complete", coverage: { allOwners, repos, entries } };
}

const OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;
const FULL_NAME_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

/** `GET /user/installations`'s page, or undefined when it is malformed. */
function installationsOf(data: unknown): Installation[] | undefined {
  const list = (data as { installations?: unknown } | null)?.installations;
  if (!Array.isArray(list)) return undefined;
  const out: Installation[] = [];
  for (const item of list as Array<Record<string, unknown> | null>) {
    const id = item?.id;
    const owner = (item?.account as { login?: unknown } | undefined)?.login;
    const selection = item?.repository_selection;
    if (
      !Number.isSafeInteger(id) ||
      (id as number) <= 0 ||
      typeof owner !== "string" ||
      !OWNER_RE.test(owner) ||
      (selection !== "all" && selection !== "selected")
    )
      return undefined;
    out.push({ id: id as number, owner, all: selection === "all" });
  }
  return out;
}

/** A repositories page's lowercase `owner/repo` names, or undefined. */
function repositoriesOf(data: unknown): string[] | undefined {
  const list = (data as { repositories?: unknown } | null)?.repositories;
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  for (const item of list as Array<{ full_name?: unknown } | null>) {
    const name = item?.full_name;
    if (typeof name !== "string" || !FULL_NAME_RE.test(name)) return undefined;
    out.push(name.toLowerCase());
  }
  return out;
}

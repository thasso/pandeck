/**
 * Client mode's Forgejo through the gateway (Task-1607): the client link
 * (`gatewayClientLink.ts`) installs this port, and every Forgejo request this
 * server makes goes out as `forgejo.api` (gateway client 1.8), where the edge
 * adds the user's token from its vault and sends the request only to its
 * configured instance. This server holds no Forgejo token in client mode and
 * never falls back to the local one: without the link's answer a call fails
 * with a fixed text.
 *
 * - **Transport.** At most 8 calls in flight, of them at most 2 large ones
 *   (`contents.get` and byte downloads, as the edge's own pools), and 256
 *   waiting in order; a waiting call leaves on its signal, and one past the
 *   queue is refused. An ordinary call is bounded at 20 s, a large one at
 *   90 s (past the edge's 15 s and 60 s deadlines), the caller's signal
 *   passed on as a cancel. A busy gateway is asked again up to 3 times, for
 *   a `GET` only: no write is ever repeated.
 * - **Answers.** The link decodes each answer for at most this call's body
 *   bound: 16 MiB, 40 MiB for `contents.get`, `maxBytes` for a download.
 * - **Version.** The link says on every connect whether the edge speaks
 *   1.8; an older edge is never sent `forgejo.api`, and every call fails
 *   with "update the gateway".
 *
 * Refusal texts are fixed here; the gateway's own text never shows.
 */
import type {
  ForgejoGatewayAnswer,
  ForgejoGatewayRequest,
  ForgejoGatewayTransport,
} from "./forgejoClient.ts";

/** What one `forgejo.api` call settled with, as the link reads it. */
export type RemoteForgejoResult =
  | { ok: true; answer: ForgejoGatewayAnswer }
  /**
   * The edge's failure code, `unknown_method` from (or for) an edge before
   * 1.8, `gateway_unavailable` when the link could not make the call or
   * read its answer, or `aborted` once the call's signal fired.
   */
  | { ok: false; code: string };

/** The client link's `forgejo.api`; it never throws. */
export interface RemoteForgejoLink {
  call(
    request: ForgejoGatewayRequest,
    /** The most answer body bytes the link accepts for this call. */
    maxBodyBytes: number,
    signal: AbortSignal,
  ): Promise<RemoteForgejoResult>;
}

/** Bounds, overridable by tests. */
export interface RemoteForgejoLimits {
  /** Bounds an ordinary call, its queue wait excluded. */
  callMs: number;
  /** Bounds a large call (`contents.get`, a download). */
  largeCallMs: number;
  inFlight: number;
  largeInFlight: number;
  waiting: number;
  /** The waits before each repeat of a `GET` the gateway found busy. */
  busyRetryMs: readonly number[];
}

const MIB = 1024 * 1024;

const LIMITS: RemoteForgejoLimits = {
  callMs: 20_000,
  largeCallMs: 90_000,
  inFlight: 8,
  largeInFlight: 2,
  waiting: 256,
  busyRetryMs: [250, 500, 1_000],
};

/**
 * The edge's per-entry body bounds (`gateway/forgejoApi.ts`, which this
 * server may not import): an ordinary answer, and `contents.get`'s.
 */
const ORDINARY_BODY_BYTES = 16 * MIB;
const CONTENTS_BODY_BYTES = 40 * MIB;

/** Why a call through the gateway failed, as this server says it. */
const FAILURES = {
  invalid_params: "The gateway refused the Forgejo request as malformed.",
  forgejo_not_allowed: "The gateway does not forward this Forgejo request.",
  forgejo_not_configured:
    "The gateway has no Forgejo instance configured; ask its operator to set one.",
  forgejo_other_instance:
    "The gateway forwards Forgejo requests only to its configured instance, and Settings → Forgejo names another one.",
  forgejo_busy:
    "Too many Forgejo requests through the gateway at once; try again.",
  forgejo_not_connected:
    "Forgejo is not connected at the gateway; enter an access token on the gateway page.",
  forgejo_reconnect:
    "The gateway's Forgejo token no longer fits its instance; enter it again on the gateway page.",
  vault_locked: "The vault is locked.",
  vault_unavailable: "The gateway could not read its Forgejo token; try again.",
  forgejo_unreachable: "The gateway could not reach Forgejo; try again.",
  forgejo_too_large:
    "Forgejo's answer is too large for the gateway to forward.",
  unknown_method:
    "The gateway does not forward Forgejo requests; update the gateway.",
  gateway_unavailable:
    "The credential gateway is unreachable; try again shortly.",
  queue_full:
    "Too many Forgejo requests are waiting for the gateway; try again.",
  timeout: "The gateway did not answer the Forgejo request in time; try again.",
  refused: "The gateway refused the Forgejo request.",
} as const;
type ForgejoGatewayFailure = keyof typeof FAILURES;

/** A call through the gateway that failed, by code; its text is fixed here. */
export class ForgejoGatewayError extends Error {
  constructor(readonly code: ForgejoGatewayFailure) {
    super(FAILURES[code]);
    this.name = "ForgejoGatewayError";
  }
}

function failureOf(code: string): ForgejoGatewayFailure {
  return Object.hasOwn(FAILURES, code) && code !== "refused"
    ? (code as ForgejoGatewayFailure)
    : "refused";
}

/** A FIFO of calls waiting for a slot. */
interface Pool {
  active: number;
  limit: number;
  waiting: Waiter[];
}

interface Waiter {
  start(): void;
  fail(err: unknown): void;
}

interface Installed {
  link: RemoteForgejoLink;
  limits: RemoteForgejoLimits;
  transport: ForgejoGatewayTransport;
  login: string | null;
  /**
   * Whether the edge of the latest connect speaks 1.8; undefined before the
   * first connect.
   */
  supported: boolean | undefined;
  pool: Pool;
  largePool: Pool;
  /** Stops every call; aborted on uninstall. */
  stop: AbortController;
}

let installed: Installed | undefined;

/** Tells the port about each connect; ends it on uninstall. */
export interface RemoteForgejoHandle {
  /** The link (re)connected; `supported`: the edge speaks gateway client 1.8. */
  connected(supported: boolean): void;
  uninstall(): void;
}

/** Installs the client link's port: from now on Forgejo goes through it. */
export function installRemoteForgejo(
  link: RemoteForgejoLink,
  options: { limits?: Partial<RemoteForgejoLimits> } = {},
): RemoteForgejoHandle {
  installed?.stop.abort();
  const limits = { ...LIMITS, ...options.limits };
  const state: Installed = {
    link,
    limits,
    transport: undefined as unknown as ForgejoGatewayTransport,
    login: null,
    supported: undefined,
    pool: { active: 0, limit: limits.inFlight, waiting: [] },
    largePool: { active: 0, limit: limits.largeInFlight, waiting: [] },
    stop: new AbortController(),
  };
  state.transport = {
    get login() {
      return state.login;
    },
    send: (request, signal) => send(state, request, signal),
  };
  installed = state;
  return {
    connected(supported) {
      if (installed !== state) return;
      state.supported = supported;
    },
    uninstall() {
      if (installed !== state) return;
      installed = undefined;
      state.stop.abort();
      for (const pool of [state.pool, state.largePool])
        for (const waiter of pool.waiting.splice(0))
          waiter.fail(new ForgejoGatewayError("gateway_unavailable"));
    },
  };
}

/**
 * The gateway's Forgejo transport in client mode, else null. It exists from
 * install on, whatever the edge's version or the link's state, so client
 * mode never falls back to a local token.
 */
export function forgejoGatewayTransport(): ForgejoGatewayTransport | null {
  return installed?.transport ?? null;
}

/* --------------------------------- transport -------------------------------- */

/** `contents.get` and byte downloads: the edge's large entries. */
function isLarge(request: ForgejoGatewayRequest): boolean {
  return (
    request.mode === "bytes" ||
    (request.method === "GET" &&
      /^\/repos\/[^/]+\/[^/]+\/contents(?:\/|$)/.test(request.path))
  );
}

/** The most answer body this call may bring: the edge's entry bound. */
function maxBodyBytesOf(request: ForgejoGatewayRequest): number {
  if (request.mode === "bytes") return request.maxBytes ?? 0;
  return isLarge(request) ? CONTENTS_BODY_BYTES : ORDINARY_BODY_BYTES;
}

async function send(
  state: Installed,
  request: ForgejoGatewayRequest,
  signal: AbortSignal | undefined,
): Promise<ForgejoGatewayAnswer> {
  if (installed !== state) throw new ForgejoGatewayError("gateway_unavailable");
  if (state.supported === false)
    throw new ForgejoGatewayError("unknown_method");
  const stopped = signal
    ? AbortSignal.any([signal, state.stop.signal])
    : state.stop.signal;
  const large = isLarge(request);
  const pools = large ? [state.largePool, state.pool] : [state.pool];
  const held: Pool[] = [];
  try {
    for (const pool of pools) {
      await acquire(pool, state.limits.waiting, stopped);
      held.push(pool);
    }
    for (let attempt = 0; ; attempt += 1) {
      const result = await callOnce(state, request, large, stopped, signal);
      if (result.ok) {
        state.login = result.answer.login;
        return result.answer;
      }
      const code = failureOf(result.code);
      const wait = state.limits.busyRetryMs[attempt];
      if (
        code === "forgejo_busy" &&
        request.method === "GET" &&
        wait !== undefined
      ) {
        await delay(wait, stopped);
        continue;
      }
      // The link found this edge older than 1.8 (a connect raced the call).
      if (code === "unknown_method" && installed === state)
        state.supported = false;
      throw new ForgejoGatewayError(code);
    }
  } finally {
    for (const pool of held.reverse()) release(pool);
  }
}

/** One call, bounded; an abort reads as the caller's or as the timeout. */
async function callOnce(
  state: Installed,
  request: ForgejoGatewayRequest,
  large: boolean,
  stopped: AbortSignal,
  signal: AbortSignal | undefined,
): Promise<RemoteForgejoResult> {
  const bound = AbortSignal.timeout(
    large ? state.limits.largeCallMs : state.limits.callMs,
  );
  const result = await state.link.call(
    request,
    maxBodyBytesOf(request),
    AbortSignal.any([stopped, bound]),
  );
  if (result.ok || result.code !== "aborted") return result;
  if (signal?.aborted) throw abortError(signal);
  return {
    ok: false,
    code: state.stop.signal.aborted ? "gateway_unavailable" : "timeout",
  };
}

function acquire(
  pool: Pool,
  maxWaiting: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  if (pool.active < pool.limit) {
    pool.active += 1;
    return Promise.resolve();
  }
  if (pool.waiting.length >= maxWaiting)
    return Promise.reject(new ForgejoGatewayError("queue_full"));
  return new Promise<void>((resolve, reject) => {
    const leave = (): void => {
      const at = pool.waiting.indexOf(waiter);
      if (at >= 0) pool.waiting.splice(at, 1);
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
    pool.waiting.push(waiter);
    signal.addEventListener("abort", leave, { once: true });
  });
}

/** Hands the slot to the first waiting call, else frees it. */
function release(pool: Pool): void {
  const next = pool.waiting.shift();
  if (next) next.start();
  else pool.active -= 1;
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
    : new Error("The Forgejo request was cancelled.");
}

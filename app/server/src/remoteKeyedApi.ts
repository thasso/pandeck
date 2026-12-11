/**
 * Client mode's Context7 and Brave Search through the gateway (Task-1609):
 * the client link (`gatewayClientLink.ts`) installs this port, and from then
 * on `context7_resolve_library`, `context7_get_docs`, `web_search` and both
 * Settings Tests send their request as `keyed.api` (gateway client 1.11),
 * where the edge's tool host adds the user's key from its vault and calls
 * the service's fixed origin. This server never uses a local Context7 or
 * Brave key in client mode and never falls back to one: the port stays
 * installed whatever the edge's version or the link's state, and a call it
 * cannot make fails with a fixed text.
 *
 * - **Transport.** At most 8 calls in flight and 256 waiting in order; a
 *   waiting call leaves on its signal, and one past the queue is refused.
 *   A call is bounded at 40 s (past the edge's 30 s), its queue wait
 *   excluded, the caller's signal passed on as a cancel. Every route is a
 *   read, so a busy gateway is asked again after 250, 500 and 1000 ms.
 * - **Request.** The query is the one the local path puts in its URL,
 *   free-text values unchanged. The link refuses a request whose
 *   serialized form passes the edge's 1 MiB bound before sending it.
 * - **Version.** An edge before 1.11 is never sent `keyed.api`; every call
 *   then says to update the gateway.
 *
 * Failure texts are fixed here and name the upstream status at most; the
 * gateway's and the service's own text never shows.
 */

export type KeyedService = "context7" | "brave";
export type KeyedRoute = "libs.search" | "context" | "web.search";

export interface KeyedRequest {
  service: KeyedService;
  route: KeyedRoute;
  query: Record<string, string>;
}

export type KeyedAnswer =
  | { ok: true; body: string }
  /**
   * The edge's failure code, or the link's own: `keyed_unsupported` (an
   * edge before 1.11, nothing sent), `request_too_large` (past 1 MiB,
   * nothing sent), `gateway_unavailable` (no connection, or no answer the
   * link could read) or `cancelled` (the call's signal fired).
   */
  | { ok: false; code: string; status?: number };

/** The client link's side; `call` never throws. */
export interface KeyedPort {
  /** Whether a call can be sent now, and why not. */
  state(): "ready" | "keyed_unsupported" | "gateway_unavailable";
  call(request: KeyedRequest, signal: AbortSignal): Promise<KeyedAnswer>;
}

/** Bounds, overridable by tests. */
export interface KeyedLimits {
  callMs: number;
  inFlight: number;
  waiting: number;
  /** The waits before each repeat of a call the gateway found busy. */
  busyRetryMs: readonly number[];
}

const LIMITS: KeyedLimits = {
  callMs: 40_000,
  inFlight: 8,
  waiting: 256,
  busyRetryMs: [250, 500, 1_000],
};

const NAMES: Record<KeyedService, string> = {
  context7: "Context7",
  brave: "Brave Search",
};

/** The fixed text for a failure `code`, naming `service`. */
function textOf(service: KeyedService, code: string, status?: number): string {
  const name = NAMES[service];
  switch (code) {
    case "keyed_not_offered":
      return `This gateway does not offer ${name}; ask its operator to turn it on.`;
    case "key_not_connected":
      return `${name} is not connected at the gateway; add your API key on the gateway's page.`;
    case "key_rejected":
      return `${name} rejected the gateway's key; replace it on the gateway's page.`;
    case "upstream_http":
      return status === undefined
        ? `The ${name} request failed at the gateway.`
        : `${name} request failed (HTTP ${status}) at the gateway.`;
    case "keyed_busy":
      return `Too many ${name} requests through the gateway at once; try again.`;
    case "queue_full":
      return `Too many ${name} requests are waiting for the gateway; try again.`;
    case "timeout":
      return `The gateway did not answer the ${name} request in time; try again.`;
    case "cancelled":
      return `The ${name} request was cancelled.`;
    case "result_too_large":
      return `${name}'s answer is too large for the gateway to forward.`;
    case "request_too_large":
      return `The ${name} request is too large for the gateway (over 1 MiB).`;
    case "vault_locked":
      return "The gateway's vault is locked; ask its operator to unlock it.";
    case "vault_unavailable":
      return `The gateway could not read its ${name} key; try again.`;
    case "keyed_not_allowed":
      return `The gateway does not forward this ${name} request.`;
    case "keyed_unsupported":
    case "unknown_method":
      return `The gateway does not forward ${name} requests; update the gateway.`;
    case "tools_unavailable":
      return `The gateway runs no tool host, so it cannot forward ${name} requests; ask its operator.`;
    case "gateway_unavailable":
      return "The credential gateway is unreachable; try again shortly.";
    default:
      return `The ${name} request failed at the gateway.`;
  }
}

/** A call through the gateway that failed; its text is fixed here. */
export class KeyedGatewayError extends Error {
  constructor(
    readonly service: KeyedService,
    readonly code: string,
    status?: number,
  ) {
    super(textOf(service, code, status));
    this.name = "KeyedGatewayError";
  }
}

interface State {
  port: KeyedPort;
  limits: KeyedLimits;
  active: number;
  waiting: Array<() => void>;
  /** Stops every call; aborted on uninstall. */
  stop: AbortController;
}

let state: State | undefined;

/** Installs the client link's port; returns its uninstall. */
export function installRemoteKeyedApiPort(
  port: KeyedPort,
  limits: Partial<KeyedLimits> = {},
): () => void {
  state?.stop.abort();
  const next: State = {
    port,
    limits: { ...LIMITS, ...limits },
    active: 0,
    waiting: [],
    stop: new AbortController(),
  };
  state = next;
  return () => {
    if (state !== next) return;
    state = undefined;
    next.stop.abort();
  };
}

/**
 * The installed port: non-null in client mode from the link's start,
 * whatever the edge speaks, so callers never fall back to a local key.
 */
export function keyedGatewayPort(): KeyedPort | undefined {
  return state?.port;
}

/** Settles with `promise`, or rejects with `error()` once `signal` aborts. */
function race<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  error: () => Error,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(error());
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener("abort", stop, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Whether `signal` ended through a deadline rather than a cancel. */
function timedOut(signal: AbortSignal | undefined): boolean {
  const reason: unknown = signal?.reason;
  return reason instanceof Error && reason.name === "TimeoutError";
}

/**
 * One `service` request through the gateway: the answer body as text, as
 * the upstream sent it. Throws {@link KeyedGatewayError} with a fixed text
 * for anything else; a waiting or running call ends on `callerSignal`.
 */
export async function keyedGatewayCall(
  service: KeyedService,
  route: KeyedRoute,
  query: Record<string, string>,
  callerSignal?: AbortSignal,
): Promise<string> {
  const s = state;
  const fail = (code: string, status?: number) =>
    new KeyedGatewayError(service, code, status);
  if (!s) throw fail("gateway_unavailable");
  const ready = s.port.state();
  if (ready !== "ready") throw fail(ready);
  const releaseSlot = () => {
    const next = s.waiting.shift();
    if (next) next();
    else s.active--;
  };
  const queuedSignal = callerSignal
    ? AbortSignal.any([callerSignal, s.stop.signal])
    : s.stop.signal;
  const ended = () => fail(timedOut(callerSignal) ? "timeout" : "cancelled");
  if (s.active >= s.limits.inFlight) {
    if (s.waiting.length >= s.limits.waiting) throw fail("queue_full");
    let wake = () => {};
    try {
      await race(
        new Promise<void>((resolve) => {
          wake = resolve;
          s.waiting.push(wake);
        }),
        queuedSignal,
        ended,
      );
    } catch (err) {
      const i = s.waiting.indexOf(wake);
      if (i >= 0) s.waiting.splice(i, 1);
      else releaseSlot();
      throw err;
    }
  } else s.active++;
  const deadline = AbortSignal.timeout(s.limits.callMs);
  const signal = AbortSignal.any([queuedSignal, deadline]);
  const stopped = () =>
    fail(deadline.aborted || timedOut(callerSignal) ? "timeout" : "cancelled");
  try {
    if (signal.aborted) throw stopped();
    let answer: KeyedAnswer = { ok: false, code: "failed" };
    for (let attempt = 0; attempt <= s.limits.busyRetryMs.length; attempt++) {
      answer = await race(
        s.port.call({ service, route, query }, signal),
        signal,
        stopped,
      );
      if (
        answer.ok ||
        answer.code !== "keyed_busy" ||
        attempt >= s.limits.busyRetryMs.length
      )
        break;
      await race(
        new Promise<void>((resolve) =>
          setTimeout(resolve, s.limits.busyRetryMs[attempt]),
        ),
        signal,
        stopped,
      );
    }
    if (answer.ok) return answer.body;
    if (answer.code === "cancelled") throw stopped();
    throw fail(answer.code, answer.status);
  } finally {
    releaseSlot();
  }
}

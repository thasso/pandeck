/**
 * Client mode's Tempo through the gateway (Task-1608): the client link
 * (`gatewayClientLink.ts`) installs this port, and from then on every Tempo
 * call (the tools, the approved worklog card, the export and the Settings
 * Test) goes out as `tempo.api` (gateway client 1.12), where the edge's tool
 * host adds the user's Tempo API token from its vault and calls the fixed
 * `https://api.tempo.io/4`. This server never uses a local Tempo token or
 * OAuth refresh in client mode and never falls back to one: the port stays
 * installed whatever the edge's version or the link's state, and a call it
 * cannot make fails with a fixed text.
 *
 * - **Transport.** At most 8 calls in flight and 256 waiting in order; a
 *   waiting call leaves on its signal, and one past the queue is refused.
 *   A call is bounded at 40 s (past the edge's 30 s), its queue wait
 *   excluded, the caller's signal passed on as a cancel.
 * - **One request per call.** {@link tempoGatewayCall} sends exactly one
 *   `tempo.api` request and never repeats it, whatever comes back: reads
 *   are retried by the caller under the shared `httpRetry.ts` policy, and
 *   writes are never retried at all.
 * - **Request.** The link refuses a request whose serialized form passes
 *   the edge's 1 MiB bound before sending it.
 * - **Version.** An edge before 1.12 is never sent `tempo.api`; every call
 *   then says to update the gateway.
 *
 * Every Tempo status is an answer (`status`, `body`, `retryAfter`) for the
 * caller to judge; failure texts are fixed here, and the gateway's own text
 * never shows.
 */

export type TempoGatewayRoute =
  | "worklogs.list"
  | "worklogs.search"
  | "worklogs.create"
  | "worklogs.update"
  | "accounts.list";

export interface TempoGatewayRequest {
  route: TempoGatewayRoute;
  id?: string;
  query: Record<string, string>;
  body?: unknown;
}

export interface TempoStatusAnswer {
  status: number;
  body: string;
  retryAfter: string | null;
}

export type TempoGatewayAnswer =
  | ({ ok: true } & TempoStatusAnswer)
  /**
   * The edge's failure code, or the link's own: `tempo_unsupported` (an
   * edge before 1.12, nothing sent), `request_too_large` (past 1 MiB,
   * nothing sent), `gateway_unavailable` (no connection, or no answer the
   * link could read) or `cancelled` (the call's signal fired).
   */
  | { ok: false; code: string };

/** The client link's side; `call` never throws. */
export interface TempoPort {
  /** Whether a call can be sent now, and why not. */
  state(): "ready" | "tempo_unsupported" | "gateway_unavailable";
  call(
    request: TempoGatewayRequest,
    signal: AbortSignal,
  ): Promise<TempoGatewayAnswer>;
}

/** Bounds, overridable by tests. */
export interface TempoLimits {
  callMs: number;
  inFlight: number;
  waiting: number;
}

const LIMITS: TempoLimits = { callMs: 40_000, inFlight: 8, waiting: 256 };

/**
 * Codes a READ may be asked again for under the shared retry policy: the
 * request may not have reached Tempo, or Tempo may answer the next one.
 */
const TRANSIENT = new Set([
  "failed",
  "timeout",
  "tempo_busy",
  "gateway_unavailable",
]);

/** The fixed text for a failure `code`. */
function textOf(code: string): string {
  switch (code) {
    case "tempo_not_offered":
      return "This gateway does not offer Tempo; ask its operator to turn it on.";
    case "key_not_connected":
      return "Tempo is not connected at the gateway; add your Tempo API token on the gateway's page.";
    case "tempo_busy":
      return "Too many Tempo requests through the gateway at once; try again.";
    case "queue_full":
      return "Too many Tempo requests are waiting for the gateway; try again.";
    case "timeout":
      return "The gateway did not answer the Tempo request in time.";
    case "cancelled":
      return "The Tempo request was cancelled.";
    case "result_too_large":
      return "Tempo's answer is too large for the gateway to forward.";
    case "request_too_large":
      return "The Tempo request is too large for the gateway (over 1 MiB).";
    case "vault_locked":
      return "The gateway's vault is locked; ask its operator to unlock it.";
    case "vault_unavailable":
      return "The gateway could not read its Tempo API token; try again.";
    case "tempo_not_allowed":
      return "The gateway does not forward this Tempo request.";
    case "tempo_unsupported":
    case "unknown_method":
      return "The gateway does not forward Tempo requests; update the gateway.";
    case "tools_unavailable":
      return "The gateway runs no tool host, so it cannot forward Tempo requests; ask its operator.";
    case "gateway_unavailable":
      // No "try again": a write's answer may be what was lost.
      return "The credential gateway is unreachable or its answer was lost.";
    default:
      return "The Tempo request failed at the gateway.";
  }
}

/** The fixed remedy for Tempo's 401 to a call through the gateway. */
export const TEMPO_GATEWAY_REJECTED_TEXT =
  "Tempo rejected the gateway's API token; enter a new one on the gateway's page.";

/** A call through the gateway that failed; its text is fixed here. */
export class TempoGatewayError extends Error {
  /** Whether a read may be asked again (see {@link TRANSIENT}). */
  readonly transient: boolean;
  constructor(readonly code: string) {
    super(textOf(code));
    this.name = "TempoGatewayError";
    this.transient = TRANSIENT.has(code);
  }
}

interface State {
  port: TempoPort;
  limits: TempoLimits;
  active: number;
  waiting: Array<() => void>;
  /** Stops every call; aborted on uninstall. */
  stop: AbortController;
}

let state: State | undefined;

/** Installs the client link's port; returns its uninstall. */
export function installRemoteTempoPort(
  port: TempoPort,
  limits: Partial<TempoLimits> = {},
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
 * whatever the edge speaks, so callers never fall back to a local token.
 */
export function tempoGatewayPort(): TempoPort | undefined {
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
 * Exactly one `tempo.api` request: Tempo's status answer, whatever the
 * status. Throws {@link TempoGatewayError} with a fixed text for anything
 * else; a waiting or running call ends on `callerSignal`.
 */
export async function tempoGatewayCall(
  request: TempoGatewayRequest,
  callerSignal?: AbortSignal,
): Promise<TempoStatusAnswer> {
  const s = state;
  const fail = (code: string) => new TempoGatewayError(code);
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
    const answer = await race(s.port.call(request, signal), signal, stopped);
    if (answer.ok)
      return {
        status: answer.status,
        body: answer.body,
        retryAfter: answer.retryAfter,
      };
    if (answer.code === "cancelled") throw stopped();
    throw fail(answer.code);
  } finally {
    releaseSlot();
  }
}

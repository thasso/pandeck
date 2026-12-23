import type { CoderProposal } from "@assistant/shared/gatewayUi";
import {
  isCoderProposal,
  type CoderClientAnswer,
  type CoderClientRequest,
  type CoderOp,
} from "./coderWire.ts";
import type { Payload } from "./workerProtocol/codec.ts";
import {
  WorkerRequestNotSentError,
  type WorkerConnection,
} from "./workerProtocol/connection.ts";

type CoderCall<K extends CoderOp> =
  | { outcome: "answer"; answer: CoderClientAnswer<K> }
  | {
      outcome: "notSent";
      code:
        | "gateway_unavailable"
        | "coder_outdated"
        | "cancelled"
        | "invalid_params"
        | "request_too_large"
        | "coder_busy";
    }
  | { outcome: "timeout" | "cancelled" | "lost" | "undecodable" };

type ToolOp = Exclude<CoderOp, "apply">;

/** The entire tool-side capability; prepare can only read and build a proposal. */
export interface RemoteCoderRequests {
  call<K extends ToolOp>(
    request: CoderClientRequest<K>,
    signal?: AbortSignal,
  ): Promise<CoderCall<K>>;
}

/** Reserved for the approval executor. Gives no API for editing approved inputs. */
export interface RemoteCoderApproval {
  apply(proposal: CoderProposal): Promise<CoderCall<"apply">>;
}

const TOOL_OPS: Readonly<Record<ToolOp, true>> = {
  status: true,
  list: true,
  get: true,
  templates: true,
  versions: true,
  presets: true,
  form: true,
  config: true,
  start: true,
  extend: true,
  prepare: true,
};

// Read fences (15 s) plus one write (30 s) and the response margin.
const CALL_MS = 60_000;
const RETIRE_MS = 5_000;
const IN_FLIGHT = 8;

type Lane = "requests" | "approval";
function admits(request: CoderClientRequest, lane: Lane): boolean {
  return lane === "requests"
    ? Object.hasOwn(TOOL_OPS, request?.op)
    : request?.op === "apply" && isCoderProposal(request.proposal);
}

type CoderTransport = {
  supports(version: string | undefined): boolean;
  encode(request: CoderClientRequest): Payload | undefined;
  decode<K extends CoderOp>(
    request: CoderClientRequest<K>,
    payload: Payload,
  ): CoderClientAnswer<K> | undefined;
  send(
    peer: WorkerConnection,
    payload: Payload,
    signal: AbortSignal,
  ): Promise<Payload>;
};

/** No queue or replay. Every dispatched call belongs to the captured peer only. */
export function createRemoteCoderPorts(
  currentPeer: () => WorkerConnection | undefined,
  transport: CoderTransport,
  limits: { callMs?: number; retireMs?: number } = {},
): { requests: RemoteCoderRequests; approval: RemoteCoderApproval } {
  const active = new WeakMap<WorkerConnection, number>();

  async function send<K extends CoderOp>(
    input: CoderClientRequest<K>,
    lane: Lane,
    signal?: AbortSignal,
  ): Promise<CoderCall<K>> {
    const opened = currentPeer();
    if (!opened || opened.isEnded)
      return { outcome: "notSent", code: "gateway_unavailable" };
    if (!transport.supports(opened.peerVersion))
      return { outcome: "notSent", code: "coder_outdated" };
    const count = active.get(opened) ?? 0;
    if (count >= IN_FLIGHT) return { outcome: "notSent", code: "coder_busy" };
    let request: CoderClientRequest<K>;
    let payload: Payload | undefined;
    try {
      // Admit and match the actual snapshot sent, not an earlier read of the
      // input object or an editor's later values.
      request = structuredClone(input);
      if (!admits(request, lane))
        return { outcome: "notSent", code: "invalid_params" };
      payload = transport.encode(request);
    } catch {
      return { outcome: "notSent", code: "invalid_params" };
    }
    if (!payload) return { outcome: "notSent", code: "request_too_large" };
    if (signal?.aborted) return { outcome: "notSent", code: "cancelled" };

    active.set(opened, count + 1);
    const controller = new AbortController();
    let retire: ReturnType<typeof setTimeout> | undefined;
    let settle!: (result: CoderCall<K>) => void;
    const stopped = new Promise<CoderCall<K>>((resolve) => {
      settle = resolve;
    });
    const stop = (outcome: "timeout" | "cancelled") => {
      settle({ outcome });
      controller.abort();
      // A late answer isn't decoded. If it never retires, drop this peer,
      // not a replacement, to bound its retained request and cancel wait.
      retire ??= setTimeout(
        () => opened.end("a coder.api request did not retire"),
        limits.retireMs ?? RETIRE_MS,
      );
      retire.unref();
    };
    const cancel = () => stop("cancelled");
    const deadline = setTimeout(
      () => stop("timeout"),
      limits.callMs ?? CALL_MS,
    );
    deadline.unref();
    signal?.addEventListener("abort", cancel, { once: true });
    const answered = transport
      .send(opened, payload, controller.signal)
      .then<CoderCall<K>, CoderCall<K>>(
        (reply) => {
          if (!controller.signal.aborted) {
            const answer = transport.decode(request, reply);
            if (answer !== undefined) return { outcome: "answer", answer };
          }
          return { outcome: "undecodable" };
        },
        (err: unknown) =>
          err instanceof WorkerRequestNotSentError
            ? { outcome: "notSent", code: "cancelled" }
            : { outcome: "lost" },
      )
      .finally(() => {
        clearTimeout(retire);
        active.set(opened, (active.get(opened) ?? 1) - 1);
      });
    try {
      return await Promise.race([answered, stopped]);
    } catch {
      return { outcome: "undecodable" };
    } finally {
      signal?.removeEventListener("abort", cancel);
      clearTimeout(deadline);
    }
  }

  return {
    requests: { call: (request, signal) => send(request, "requests", signal) },
    approval: {
      apply: (proposal) => send({ op: "apply", proposal }, "approval"),
    },
  };
}

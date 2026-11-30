/**
 * The listening model server's connection lifecycle, for sockets the
 * sniffing listener hands on with `emit("connection")` (AC19, D16/D16a,
 * D22, D23).
 *
 * A connection's first message has its head and request clocks started at
 * the connection's accept, so a silent or slow connection holds nothing
 * past the configured bound (D35). After a hand-on both runtimes would
 * start them at the hand-on instead, which comes after the sniff has read
 * up to `SNIFF_BYTES`. So the relay passes the accept time to `watch`, and:
 *
 * - on Node, which tracks handed-on sockets itself once the server saw
 *   `listening`, the relay checks only the first message against that
 *   anchor; Node's own tracking does the rest (keep-alive included);
 * - on Bun, which applies `headersTimeout`, `requestTimeout` and
 *   `keepAliveTimeout` only to sockets its own listener accepted
 *   (`closeIdleConnections()` does reach handed-on ones), the relay
 *   enforces all three itself, for every message.
 *
 * It adds no value: each comes from the server's own configured properties,
 * checked as Node checks them.
 *
 * - The head and the request are measured from the accept for a
 *   connection's first message and from its first byte for a kept-alive
 *   connection's next one, every `connectionsCheckingInterval`. An unfinished head past
 *   `headersTimeout`, or a request not yet whole past `requestTimeout`, is
 *   destroyed, as the server's `clientError` does.
 * - A pipelined message that Bun's parser does not get yet (`modelPipeline.ts`
 *   holds it behind the previous response) is measured the same way from its
 *   arrival, which the gate reports, not from its release (D38).
 * - A kept-alive socket whose response finished is destroyed
 *   `keepAliveTimeout + keepAliveTimeoutBuffer` after the finish unless a
 *   next request's head has been parsed by then. A partial next head does
 *   not stop that deadline (D22): both runtimes keep it until a request is
 *   parsed.
 */
import type http from "node:http";
import type net from "node:net";
import type { MessageArrivals } from "./modelPipeline.ts";

/** Whether this runtime leaves handed-on sockets untracked (Bun). */
export const HANDED_ON_UNTRACKED = "bun" in process.versions;

interface Tracked {
  /**
   * Where the current message's clocks started (the accept, or a next
   * message's first byte); undefined while idle.
   */
  begin: number | undefined;
  headDone: boolean;
  request: http.IncomingMessage | undefined;
  finished: boolean;
  idle: NodeJS.Timeout | undefined;
  /** The pipeline gate's arrival times, on a gated (Bun) socket. */
  arrivals: MessageArrivals | undefined;
}

export interface ModelLifecycle {
  /**
   * Starts tracking a handed-on socket; call as it is handed on, with the
   * time the relay accepted it (`performance.now()`) and, on a gated socket,
   * when its messages arrived.
   */
  watch(
    socket: net.Socket,
    acceptedAt?: number,
    arrivals?: MessageArrivals,
  ): void;
  /** A CONNECT tunnel: no longer an HTTP connection of the server. */
  forget(socket: net.Socket): void;
  /** Stops the check and every keep-alive timer. */
  close(): void;
}

/** Numbers as the server holds them; 0 (or none) disables that check. */
const limit = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * `untracked`: the runtime tracks no handed-on socket (Bun), so the relay
 * runs every message's lifecycle; otherwise only the first message's
 * anchor, until that request is whole.
 */
export function createModelLifecycle(
  server: http.Server,
  untracked = HANDED_ON_UNTRACKED,
): ModelLifecycle {
  const tracked = new Map<net.Socket, Tracked>();
  const headersMs = limit(server.headersTimeout);
  const requestMs = limit(server.requestTimeout);
  const keepAliveMs = untracked ? limit(server.keepAliveTimeout) : 0;
  const bufferMs = limit(
    (server as { keepAliveTimeoutBuffer?: unknown }).keepAliveTimeoutBuffer,
  );
  const intervalMs =
    limit(
      (server as { connectionsCheckingInterval?: unknown })
        .connectionsCheckingInterval,
    ) || 30_000;

  const stop = (socket: net.Socket, state: Tracked): void => {
    clearTimeout(state.idle);
    tracked.delete(socket);
  };

  const idle = (socket: net.Socket, state: Tracked): void => {
    state.begin = undefined;
    state.headDone = false;
    state.request = undefined;
    state.finished = false;
    if (!keepAliveMs || socket.destroyed) return;
    clearTimeout(state.idle);
    // Cleared only by the next parsed request (`request` below): a partial
    // next head keeps it, as on both runtimes' listening path (D22).
    state.idle = setTimeout(() => {
      state.idle = undefined;
      socket.destroy();
    }, keepAliveMs + bufferMs);
    state.idle.unref();
  };

  // Before the server's own handler, which may finish at once.
  server.prependListener(
    "request",
    (req: http.IncomingMessage, res: http.ServerResponse) => {
      const socket = req.socket as net.Socket;
      const state = tracked.get(socket);
      if (!state) return;
      clearTimeout(state.idle);
      state.idle = undefined;
      state.begin ??= state.arrivals?.current() ?? performance.now();
      state.headDone = true;
      state.request = req;
      state.finished = false;
      // Node takes over once the first request is whole (`check`).
      if (!untracked) return;
      res.once("finish", () => {
        if (state.request !== req) return;
        state.finished = true;
        if (req.complete) idle(socket, state);
      });
    },
  );

  const expired = (age: number, headDone: boolean): boolean =>
    (!headDone && headersMs > 0 && age > headersMs) ||
    (requestMs > 0 && age > requestMs);

  const check = (): void => {
    const now = performance.now();
    for (const [socket, state] of tracked) {
      const { begin, request } = state;
      // A held message's clocks run while the previous response does (D38).
      const waiting = state.arrivals?.waiting();
      if (waiting && expired(now - waiting.at, waiting.headDone)) {
        socket.destroy();
        continue;
      }
      if (untracked && request?.complete && state.finished) {
        idle(socket, state);
        continue;
      }
      if (!untracked && request?.complete) {
        stop(socket, state);
        continue;
      }
      if (begin === undefined || request?.complete) continue;
      if (expired(now - begin, state.headDone)) socket.destroy();
    }
  };
  const timer =
    headersMs || requestMs ? setInterval(check, intervalMs) : undefined;
  timer?.unref();

  return {
    watch(socket, acceptedAt, arrivals) {
      if (!untracked && !timer) return;
      const state: Tracked = {
        begin: acceptedAt ?? performance.now(),
        headDone: false,
        request: undefined,
        finished: false,
        idle: undefined,
        arrivals: untracked ? arrivals : undefined,
      };
      tracked.set(socket, state);
      if (untracked)
        socket.on("data", () => {
          // A next message's first byte starts its clocks (its arrival, if
          // the gate held it); the keep-alive deadline stays armed until its
          // head is parsed.
          state.begin ??= state.arrivals?.current() ?? performance.now();
        });
      socket.once("close", () => stop(socket, state));
    },
    forget(socket) {
      const state = tracked.get(socket);
      if (state) stop(socket, state);
    },
    close() {
      clearInterval(timer);
      for (const state of tracked.values()) clearTimeout(state.idle);
      tracked.clear();
    },
  };
}

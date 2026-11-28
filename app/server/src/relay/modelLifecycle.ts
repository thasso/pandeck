/**
 * The listening model server's connection lifecycle, for sockets the
 * sniffing listener hands on with `emit("connection")` (AC19, D16/D16a).
 *
 * Node tracks such sockets once the server saw `listening`, so the relay
 * does nothing more there. Bun 1.4.2 applies `headersTimeout`,
 * `requestTimeout` and `keepAliveTimeout` only to sockets its own listener
 * accepted (measured; `closeIdleConnections()` does reach them), so on Bun
 * the relay enforces the same three itself. It adds no value: each comes
 * from the server's own configured properties, checked as Node checks them.
 *
 * - The head and the request are measured from the message's first byte
 *   (a fresh connection's: the hand-on), every `connectionsCheckingInterval`.
 *   An unfinished head past `headersTimeout`, or a request not yet whole past
 *   `requestTimeout`, is destroyed, as the server's `clientError` does.
 * - An idle kept-alive socket, its response finished and no next byte, is
 *   destroyed `keepAliveTimeout + keepAliveTimeoutBuffer` after the finish.
 */
import type http from "node:http";
import type net from "node:net";

/** Whether this runtime leaves handed-on sockets untracked (Bun). */
export const HANDED_ON_UNTRACKED = "bun" in process.versions;

interface Tracked {
  /** When the current message's first byte came; undefined while idle. */
  begin: number | undefined;
  headDone: boolean;
  request: http.IncomingMessage | undefined;
  finished: boolean;
  idle: NodeJS.Timeout | undefined;
}

export interface ModelLifecycle {
  /** Starts tracking a handed-on socket; call as it is handed on. */
  watch(socket: net.Socket): void;
  /** A CONNECT tunnel: no longer an HTTP connection of the server. */
  forget(socket: net.Socket): void;
  /** Stops the check and every keep-alive timer. */
  close(): void;
}

/** Numbers as the server holds them; 0 (or none) disables that check. */
const limit = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export function createModelLifecycle(server: http.Server): ModelLifecycle {
  const tracked = new Map<net.Socket, Tracked>();
  const headersMs = limit(server.headersTimeout);
  const requestMs = limit(server.requestTimeout);
  const keepAliveMs = limit(server.keepAliveTimeout);
  const bufferMs = limit(
    (server as { keepAliveTimeoutBuffer?: unknown }).keepAliveTimeoutBuffer,
  );
  const intervalMs =
    limit(
      (server as { connectionsCheckingInterval?: unknown })
        .connectionsCheckingInterval,
    ) || 30_000;

  const idle = (socket: net.Socket, state: Tracked): void => {
    state.begin = undefined;
    state.headDone = false;
    state.request = undefined;
    state.finished = false;
    if (!keepAliveMs || socket.destroyed) return;
    clearTimeout(state.idle);
    state.idle = setTimeout(() => {
      state.idle = undefined;
      if (state.begin === undefined) socket.destroy();
    }, keepAliveMs + bufferMs);
    state.idle.unref();
  };

  server.on(
    "request",
    (req: http.IncomingMessage, res: http.ServerResponse) => {
      const state = tracked.get(req.socket as net.Socket);
      if (!state) return;
      state.begin ??= performance.now();
      state.headDone = true;
      state.request = req;
      state.finished = false;
      res.once("finish", () => {
        if (state.request !== req) return;
        state.finished = true;
        if (req.complete) idle(req.socket as net.Socket, state);
      });
    },
  );

  const check = (): void => {
    const now = performance.now();
    for (const [socket, state] of tracked) {
      const { begin, request } = state;
      if (request?.complete && state.finished) {
        idle(socket, state);
        continue;
      }
      if (begin === undefined || request?.complete) continue;
      const age = now - begin;
      if (
        (!state.headDone && headersMs && age > headersMs) ||
        (requestMs && age > requestMs)
      )
        socket.destroy();
    }
  };
  const timer =
    headersMs || requestMs ? setInterval(check, intervalMs) : undefined;
  timer?.unref();

  return {
    watch(socket) {
      const state: Tracked = {
        begin: performance.now(),
        headDone: false,
        request: undefined,
        finished: false,
        idle: undefined,
      };
      tracked.set(socket, state);
      socket.on("data", () => {
        if (state.begin !== undefined) return;
        state.begin = performance.now();
        clearTimeout(state.idle);
        state.idle = undefined;
      });
      socket.once("close", () => {
        clearTimeout(state.idle);
        tracked.delete(socket);
      });
    },
    forget(socket) {
      const state = tracked.get(socket);
      if (!state) return;
      clearTimeout(state.idle);
      tracked.delete(socket);
    },
    close() {
      clearInterval(timer);
      for (const state of tracked.values()) clearTimeout(state.idle);
      tracked.clear();
    },
  };
}

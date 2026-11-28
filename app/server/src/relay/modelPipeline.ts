/**
 * Pipelined model requests on sockets handed on under Bun (AC19, D24).
 *
 * Bun 1.4.2 parses a handed-on socket with its JavaScript HTTP/1 fallback,
 * which gives every request a response bound to the socket at once. When a
 * request's head completes while the previous response is still running
 * (two requests in one read, or a second one before the first answer is
 * whole), binding the second response throws ("Socket already assigned")
 * and that request is lost. A natively listening server, Bun's or Node's,
 * answers each in order.
 *
 * So the relay hands Bun's parser one message at a time: it finds each
 * request's end from the raw bytes (`pushFraming.ts`'s head parser and body
 * trackers, observing only) and holds the bytes after it, with the socket
 * paused, until that request's response has finished. Nothing is changed,
 * answered or refused here. Whatever the gate cannot frame with certainty
 * (not `HTTP/1.1` origin-form, a framing the trackers refuse, `Upgrade`,
 * an `Expect` other than `100-continue`, a head over 16 KiB) turns it off
 * for the rest of that connection, and Bun's parser gets the bytes as it
 * did before, with its own answer or refusal.
 *
 * A held message's clocks start when it is released, not when it arrived;
 * it waits only for the previous response on that connection.
 */
import type http from "node:http";
import type net from "node:net";
import {
  bodyTracker,
  headerValues,
  parseRequestHead,
  requestFraming,
  type BodyTracker,
} from "./pushFraming.ts";

interface Gate {
  /** Messages handed to the parser whole, and responses finished. */
  completed: number;
  finished: number;
  /** The current message's partial head, or its body tracker. */
  head: Buffer | undefined;
  body: BodyTracker | undefined;
  held: Buffer[];
  endHeld: boolean;
  off: boolean;
  releasing: boolean;
}

export interface ModelPipeline {
  /** Gates a socket as it is handed on, before its data flows. */
  watch(socket: net.Socket): void;
}

const EMPTY = Buffer.alloc(0);

type Emit = (event: string | symbol, ...args: unknown[]) => boolean;

/** Whether a parsed head is one the gate can follow to its end. */
function followable(rawHeaders: readonly string[]): boolean {
  if (headerValues(rawHeaders, "upgrade").length) return false;
  return headerValues(rawHeaders, "expect").every(
    (value) => value.toLowerCase() === "100-continue",
  );
}

export function createModelPipeline(server: http.Server): ModelPipeline {
  const gates = new WeakMap<net.Socket, Gate>();

  // Before the server's own handler, which may finish at once.
  server.prependListener(
    "request",
    (req: http.IncomingMessage, res: http.ServerResponse) => {
      const socket = req.socket as net.Socket;
      const gate = gates.get(socket);
      if (!gate) return;
      res.once("finish", () => {
        gate.finished++;
        // After Bun's own finish handling (it detaches the response).
        if (gate.held.length || gate.endHeld)
          setImmediate(() => release(socket, gate));
      });
    },
  );

  /** The socket's own `emit`, for the bytes the gate lets through. */
  const emits = new WeakMap<net.Socket, Emit>();
  const deliver = (socket: net.Socket, bytes: Buffer): void => {
    if (bytes.length) emits.get(socket)!.call(socket, "data", bytes);
  };

  const hold = (socket: net.Socket, gate: Gate, bytes: Buffer): void => {
    gate.held.push(bytes);
    socket.pause();
  };

  /** Feeds raw bytes in order: delivers whole messages, holds the rest. */
  const feed = (socket: net.Socket, gate: Gate, chunk: Buffer): void => {
    let rest = chunk;
    while (rest.length) {
      if (gate.off) return deliver(socket, rest);
      if (gate.finished < gate.completed) return hold(socket, gate, rest);
      let bodyStart = 0;
      if (!gate.body) {
        const buf = gate.head ? Buffer.concat([gate.head, rest]) : rest;
        const parsed = parseRequestHead(buf);
        if (parsed.state === "partial") {
          gate.head = Buffer.from(buf);
          return deliver(socket, rest);
        }
        gate.head = undefined;
        const framing =
          parsed.state === "done" && followable(parsed.rawHeaders)
            ? requestFraming(parsed.method, parsed.rawHeaders)
            : undefined;
        if (parsed.state !== "done" || !framing) {
          gate.off = true;
          return deliver(socket, rest);
        }
        gate.body = bodyTracker(framing, { trailers: true });
        bodyStart = parsed.end - (buf.length - rest.length);
      }
      const end = gate.body.done ? 0 : gate.body.feed(rest.subarray(bodyStart));
      if (gate.body.error) {
        gate.off = true;
        return deliver(socket, rest);
      }
      if (end === -1) return deliver(socket, rest);
      const cut = bodyStart + end;
      gate.body = undefined;
      gate.completed++;
      deliver(socket, rest.subarray(0, cut));
      rest = rest.subarray(cut);
    }
  };

  const release = (socket: net.Socket, gate: Gate): void => {
    if (gate.releasing || socket.destroyed) return;
    gate.releasing = true;
    try {
      // Bytes arriving meanwhile join the held ones, behind them.
      while (gate.held.length && gate.finished >= gate.completed) {
        const held = Buffer.concat(gate.held);
        gate.held = [];
        feed(socket, gate, held);
        if (socket.destroyed) return;
      }
      if (gate.held.length) return;
      if (gate.endHeld) {
        gate.endHeld = false;
        emits.get(socket)!.call(socket, "end");
        return;
      }
      socket.resume();
    } finally {
      gate.releasing = false;
    }
  };

  return {
    watch(socket) {
      const gate: Gate = {
        completed: 0,
        finished: 0,
        head: undefined,
        body: undefined,
        held: [],
        endHeld: false,
        off: false,
        releasing: false,
      };
      gates.set(socket, gate);
      const emit = socket.emit as Emit;
      emits.set(socket, emit);
      // Only this socket's own events: the data Bun's parser reads, and an
      // end that must wait for held messages.
      socket.emit = function gated(
        this: net.Socket,
        event: string | symbol,
        ...args: unknown[]
      ): boolean {
        if (event === "data" && !gate.off) {
          const chunk = args[0];
          const bytes = Buffer.isBuffer(chunk)
            ? chunk
            : typeof chunk === "string"
              ? Buffer.from(chunk, "latin1")
              : EMPTY;
          if (gate.releasing || gate.held.length) hold(socket, gate, bytes);
          else feed(socket, gate, bytes);
          return true;
        }
        if (event === "end" && gate.held.length) {
          gate.endHeld = true;
          return true;
        }
        return emit.call(this, event, ...args);
      } as net.Socket["emit"];
    },
  };
}

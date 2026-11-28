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
 * paused, until that request's response has finished. A body is framed by
 * HTTP/1.1's own rules for every method, as Bun's parser frames it: the
 * push tunnel's refusal of a GET body is the tunnel's, not the model's
 * (F050). Followed messages pass unchanged.
 *
 * Bytes past a message the gate cannot follow may hold a second request,
 * and Bun's parser would bind its response at once and throw outside any
 * handler, ending the relay process (F050). So the gate never hands them on
 * blind. A `CONNECT` passes, with everything after it: Bun's parser leaves
 * the socket to the CONNECT handler (or destroys it), so no second response
 * can bind. Any other message it cannot frame (not `HTTP/1.1` origin-form,
 * a framing the trackers refuse, `Upgrade`, an `Expect` other than
 * `100-continue`, a head past 16 KiB or 100 lines) never reaches the parser
 * whole: the gate answers it with a bodiless `400` (`431` for the head
 * bound, `417` for the `Expect`) and `Connection: close`, at a message
 * boundary where no response of the connection is running, ends the
 * connection and drops what follows. A body the tracker refuses midway,
 * when that message's response may already be running, closes the
 * connection without an answer. Only that connection ends.
 *
 * A held message's clocks run from its arrival, as on a listening server
 * (D38): every byte is framed once more as it arrives, before any hold, so
 * `MessageArrivals` tells the lifecycle when each message started and
 * whether it had arrived whole. A message the gate cannot frame is not
 * reported.
 */
import type http from "node:http";
import type net from "node:net";
import {
  bodyTracker,
  headerValues,
  parseRequestHead,
  type BodyTracker,
  type Framing,
} from "./pushFraming.ts";

/** A message as it arrived, framed before any hold (D38). */
interface Arrival {
  at: number;
  headDone: boolean;
  done: boolean;
}

/** When a gated connection's messages arrived, for the lifecycle (D38). */
export interface MessageArrivals {
  /** When the message the parser gets now, or gets next, started arriving. */
  current(): number | undefined;
  /** The first message that has not arrived whole, and whether its head has. */
  waiting(): { at: number; headDone: boolean } | undefined;
}

interface Gate {
  /** Messages handed to the parser whole, and responses finished. */
  completed: number;
  finished: number;
  /** The current message's partial head, or its body tracker. */
  head: Buffer | undefined;
  body: BodyTracker | undefined;
  held: Buffer[];
  endHeld: boolean;
  /** After a CONNECT: every byte passes, the parser has left the socket. */
  off: boolean;
  /** Refused or closed (F050): no byte reaches the parser any more. */
  closed: boolean;
  releasing: boolean;
  /**
   * Messages not yet handed to the parser whole, oldest first, framed as
   * they arrived; `arriving` is the arrival framer's own head or body.
   */
  arrivals: Arrival[];
  arriving: { head: Buffer | undefined; body: BodyTracker | undefined };
  arrivingOff: boolean;
}

export interface ModelPipeline {
  /** Gates a socket as it is handed on, before its data flows. */
  watch(socket: net.Socket): MessageArrivals;
}

const EMPTY = Buffer.alloc(0);

type Emit = (event: string | symbol, ...args: unknown[]) => boolean;

const LENGTH_RE = /^[0-9]{1,15}$/;
const CONNECT_RE = /^CONNECT /;

/**
 * A model request body's framing by HTTP/1.1's rules for every method (RFC
 * 9112 §6.3), or undefined for more than one `Content-Length` or
 * `Transfer-Encoding`, both, a coding other than exactly `chunked`, or a
 * length that is not 1-15 digits. Unlike the push tunnel's
 * `requestFraming`, a GET may carry a body, as Bun's parser reads it.
 */
function modelFraming(
  rawHeaders: readonly string[],
): Exclude<Framing, { kind: "close" }> | undefined {
  const lengths = headerValues(rawHeaders, "content-length");
  const codings = headerValues(rawHeaders, "transfer-encoding");
  if (lengths.length > 1 || codings.length > 1) return undefined;
  if (lengths.length && codings.length) return undefined;
  if (codings.length)
    return codings[0]!.toLowerCase() === "chunked"
      ? { kind: "chunked" }
      : undefined;
  if (!lengths.length) return { kind: "length", length: 0 };
  return LENGTH_RE.test(lengths[0]!)
    ? { kind: "length", length: Number(lengths[0]) }
    : undefined;
}

/** What the gate does with a message's head (F050). */
type HeadVerdict =
  | { kind: "partial" }
  /** Followed: `end` is the offset of its first body byte. */
  | {
      kind: "framed";
      end: number;
      framing: Exclude<Framing, { kind: "close" }>;
    }
  /** A CONNECT: the parser leaves the socket, everything passes. */
  | { kind: "through" }
  /** Answered with this bodiless status and closed, never parsed whole. */
  | { kind: "refuse"; status: string };

const BAD = { kind: "refuse", status: "400 Bad Request" } as const;

/** The gate's verdict on the head at the start of `buf` (F050). */
export function modelHead(buf: Buffer): HeadVerdict {
  const parsed = parseRequestHead(buf);
  if (parsed.state === "partial") return { kind: "partial" };
  // Before the bounds: any CONNECT leaves the parser, as it always did.
  if (CONNECT_RE.test(buf.toString("latin1", 0, 8))) return { kind: "through" };
  if (parsed.state === "over")
    return { kind: "refuse", status: "431 Request Header Fields Too Large" };
  if (parsed.state === "bad") return BAD;
  const { rawHeaders } = parsed;
  if (headerValues(rawHeaders, "upgrade").length) return BAD;
  const expect = headerValues(rawHeaders, "expect");
  if (expect.some((value) => value.toLowerCase() !== "100-continue"))
    return { kind: "refuse", status: "417 Expectation Failed" };
  const framing = modelFraming(rawHeaders);
  return framing ? { kind: "framed", end: parsed.end, framing } : BAD;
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

  /**
   * Frames bytes as they arrive, by the same rules as `feed`, only to time
   * each message: nothing is delivered or held here. A message it cannot
   * frame is dropped from `arrivals`, and framing stops for the connection.
   */
  const arrive = (gate: Gate, chunk: Buffer, at: number): void => {
    const state = gate.arriving;
    let rest = chunk;
    while (rest.length && !gate.arrivingOff) {
      let message = gate.arrivals.at(-1);
      if (!message || message.done) {
        message = { at, headDone: false, done: false };
        gate.arrivals.push(message);
      }
      let bodyStart = 0;
      if (!state.body) {
        const buf = state.head ? Buffer.concat([state.head, rest]) : rest;
        const head = modelHead(buf);
        if (head.kind === "partial") {
          state.head = Buffer.from(buf);
          return;
        }
        state.head = undefined;
        if (head.kind !== "framed") return stopArriving(gate);
        message.headDone = true;
        state.body = bodyTracker(head.framing, { trailers: true });
        bodyStart = head.end - (buf.length - rest.length);
      }
      const end = state.body.done
        ? 0
        : state.body.feed(rest.subarray(bodyStart));
      if (state.body.error) return stopArriving(gate);
      if (end === -1) return;
      state.body = undefined;
      message.done = true;
      rest = rest.subarray(bodyStart + end);
    }
  };
  const stopArriving = (gate: Gate): void => {
    gate.arrivingOff = true;
    gate.arriving = { head: undefined, body: undefined };
    if (gate.arrivals.at(-1)?.done === false) gate.arrivals.pop();
  };

  /** The socket's own `emit`, for the bytes the gate lets through. */
  const emits = new WeakMap<net.Socket, Emit>();
  const deliver = (socket: net.Socket, bytes: Buffer): void => {
    if (bytes.length) emits.get(socket)!.call(socket, "data", bytes);
  };

  const hold = (socket: net.Socket, gate: Gate, bytes: Buffer): void => {
    gate.held.push(bytes);
    socket.pause();
  };

  /**
   * Ends the connection for good (F050): nothing more reaches the parser.
   * With `status`, at a message boundary where none of the connection's
   * responses runs (the head is the parser's at most in part), answers it
   * first; without, closes at once.
   */
  const shut = (socket: net.Socket, gate: Gate, status?: string): void => {
    const ended = gate.endHeld;
    gate.closed = true;
    gate.head = undefined;
    gate.body = undefined;
    gate.held = [];
    gate.endHeld = false;
    stopArriving(gate);
    if (status === undefined || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end(
      `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    // The client already ended (its end was held): close once it is out.
    if (ended) socket.once("finish", () => socket.destroy());
    // What the client still sends is dropped while it reads the answer.
    else socket.resume();
  };

  /** Feeds raw bytes in order: delivers whole messages, holds the rest. */
  const feed = (socket: net.Socket, gate: Gate, chunk: Buffer): void => {
    let rest = chunk;
    while (rest.length && !gate.closed) {
      if (gate.off) {
        stopArriving(gate);
        return deliver(socket, rest);
      }
      if (gate.finished < gate.completed) return hold(socket, gate, rest);
      let bodyStart = 0;
      if (!gate.body) {
        const buf = gate.head ? Buffer.concat([gate.head, rest]) : rest;
        const head = modelHead(buf);
        if (head.kind === "partial") {
          gate.head = Buffer.from(buf);
          return deliver(socket, rest);
        }
        gate.head = undefined;
        if (head.kind === "through") {
          gate.off = true;
          stopArriving(gate);
          return deliver(socket, rest);
        }
        if (head.kind === "refuse") return shut(socket, gate, head.status);
        gate.body = bodyTracker(head.framing, { trailers: true });
        bodyStart = head.end - (buf.length - rest.length);
      }
      const end = gate.body.done ? 0 : gate.body.feed(rest.subarray(bodyStart));
      // This message's response may already run: no answer into it.
      if (gate.body.error) return shut(socket, gate);
      if (end === -1) return deliver(socket, rest);
      const cut = bodyStart + end;
      gate.body = undefined;
      gate.completed++;
      deliver(socket, rest.subarray(0, cut));
      // After the parser saw it: its request read it as `current`.
      gate.arrivals.shift();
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
        closed: false,
        releasing: false,
        arrivals: [],
        arriving: { head: undefined, body: undefined },
        arrivingOff: false,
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
        if (gate.closed && (event === "data" || event === "end")) {
          // The client's end after a refusal: close once the answer is out.
          if (event === "end")
            if (socket.writableFinished) socket.destroy();
            else socket.once("finish", () => socket.destroy());
          return true;
        }
        if (event === "data" && !gate.off) {
          const chunk = args[0];
          const bytes = Buffer.isBuffer(chunk)
            ? chunk
            : typeof chunk === "string"
              ? Buffer.from(chunk, "latin1")
              : EMPTY;
          arrive(gate, bytes, performance.now());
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
      return {
        current: () => gate.arrivals[0]?.at,
        waiting() {
          const message = gate.arrivals.find((one) => !one.done);
          return message && { at: message.at, headDone: message.headDone };
        },
      };
    },
  };
}

/**
 * The relay's git push tunnel (Task-1447 M3; plan v04 §2.7-§2.8, v05 F13,
 * §5.2). git talks plain HTTP/1.1 to the relay's loopback listener; a
 * connection whose first request line starts `GET /github-git/` or
 * `POST /github-git/` comes here, every other one goes on to the model
 * server unchanged.
 *
 * Per push connection, one request (D-8):
 *
 * - The head, bounded at 16 KiB and 100 lines within 60 s of the
 *   connection, parsed by the relay's copy of the edge's rules
 *   (`pushFraming.ts`). Admission is the model path's (`open`), so the
 *   request gets one fresh `<boot>:<n>` rid and one record under a fixed
 *   shown path; overflow and closing reach this tunnel's own writer.
 * - A fresh mTLS connection to the edge's model port offering only ALPN
 *   `pandeck-push/1`, never the model path's pooled agent. The head goes on
 *   rebuilt: hop-by-hop fields (but the framing field) and every
 *   `x-pandeck-*` dropped, exactly one `x-pandeck-relay-id` added. Body
 *   bytes, framing included, go on as they are, both ways, through two
 *   counting pass-throughs; only the edge's status line is read, for the
 *   record. No tracker runs on this path.
 * - The edge's FIN ends git's side once its bytes are written, and git's FIN
 *   ends the edge's; every push socket is half-open capable. An edge lost
 *   after its answer started destroys git's socket.
 * - Relay-local answers (rule (a)): one marked `text/plain` write with
 *   `content-length` and `connection: close`, whole when its write
 *   completes; git's bytes are read and discarded meanwhile and until its
 *   request message ends (the relay's tracker copy, fed from the bytes after
 *   the head), it ends, or 2 s after whole; then FIN, and destroy 500 ms
 *   later. Once body bytes went to the edge the message end cannot be known,
 *   so that drain ends only by git's FIN or the 2 s.
 *
 * Nothing here logs a request string, header value or body byte.
 */
import type { EventEmitter } from "node:events";
import { STATUS_CODES, type IncomingMessage } from "node:http";
import type net from "node:net";
import { performance } from "node:perf_hooks";
import { Transform } from "node:stream";
import type tls from "node:tls";
import {
  GIT_PUSH_SHOWN_PATHS,
  gitPushShownPath,
  PUSH_ALPN,
} from "./gitPushPath.ts";
import {
  errorCode,
  HOP_BY_HOP,
  RELAY_REFUSAL_MARKER,
  type Lifetime,
  type ModelTraffic,
  type PushAnswer,
  type RequestView,
} from "./modelTraffic.ts";
import type { Observation } from "./observations.ts";
import {
  bodyTracker,
  parseRequestHead,
  parseResponseHead,
  requestFraming,
  type BodyTracker,
  type HeadParse,
  type RequestHead,
} from "./pushFraming.ts";

/** The request lines a push starts with; anything else is a model request. */
const PUSH_LINES = ["GET /github-git/", "POST /github-git/"] as const;
const SNIFF_BYTES = Math.max(...PUSH_LINES.map((line) => line.length));
const PIPE_HWM = 64 * 1024;
const DESTROY_AFTER_END_MS = 500;
const EMPTY: Buffer = Buffer.alloc(0);

/** The relay-local answers' statuses and fixed texts, after the marker. */
const LOCAL = {
  unreachable: [502, "the gateway could not be reached."],
  tooOld: [502, "the gateway is too old for git push."],
  badRequest: [400, "This route serves git push to github.com only."],
  pushConnection: [421, "push requests need their own connection; try again."],
} as const satisfies Record<string, readonly [number, string]>;

/** The tunnel's bounds; tests shorten them. */
export interface PushTunnelLimits {
  /** From the connection to the end of the push head (sniff included). */
  headMs: number;
  /** A relay-local answer's drain after whole (`EARLY_LINGER_MS`). */
  lingerMs: number;
}

const LIMITS: PushTunnelLimits = { headMs: 60_000, lingerMs: 2_000 };

/**
 * Routes by a connection's first bytes: `push` once they start a push request
 * line, `model` once they cannot, else undefined (read more). Never needs
 * more than `SNIFF_BYTES`.
 */
export function sniffPush(buf: Buffer): "push" | "model" | undefined {
  const text = buf.toString("latin1", 0, Math.min(buf.length, SNIFF_BYTES));
  let open = false;
  for (const line of PUSH_LINES)
    if (text.length >= line.length) {
      if (text.startsWith(line)) return "push";
    } else if (line.startsWith(text)) open = true;
  return open ? undefined : "model";
}

/** A relay-local answer, whole in one write: head and marked text. */
function localAnswer(status: number, text: string): Buffer {
  const body = `${RELAY_REFUSAL_MARKER} ${text}\n`;
  return Buffer.from(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    "utf8",
  );
}

/**
 * The head the edge gets: git's request line and fields as received, without
 * hop-by-hop fields (the framing field stays) or any `x-pandeck-*`, plus
 * exactly one relay id.
 */
function edgeHead(head: RequestHead, rid: string): Buffer {
  const lines = [`${head.method} ${head.target} HTTP/1.1`];
  for (let i = 0; i + 1 < head.rawHeaders.length; i += 2) {
    const name = head.rawHeaders[i]!;
    const lower = name.toLowerCase();
    if (lower.startsWith("x-pandeck-")) continue;
    if (HOP_BY_HOP.has(lower) && lower !== "transfer-encoding") continue;
    lines.push(`${name}: ${head.rawHeaders[i + 1]}`);
  }
  lines.push(`x-pandeck-relay-id: ${rid}`);
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

type Timers = (ms: number, fn: () => void) => NodeJS.Timeout;

/**
 * Rule (a) on `socket`: `bytes` whole in one write, then the drain until
 * `messageEnded()`, `peerEnded()` or `lingerMs` after whole, then FIN and
 * destroy `DESTROY_AFTER_END_MS` later. The caller reads and discards the
 * request meanwhile and reports its end.
 */
function answerWhole(
  socket: net.Socket,
  bytes: Buffer,
  after: Timers,
  lingerMs: number,
  state: { messageEnded: boolean; peerEnded: boolean },
): { readonly whole: boolean; ended(): void } {
  let whole = false;
  let finished = false;
  let linger: NodeJS.Timeout | undefined;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (linger) clearTimeout(linger);
    if (!socket.destroyed) socket.end();
    after(DESTROY_AFTER_END_MS, () => socket.destroy());
  };
  socket.write(bytes, (err) => {
    if (err) return;
    whole = true;
    if (state.messageEnded || state.peerEnded) finish();
    else linger = after(lingerMs, finish);
  });
  return {
    get whole() {
      return whole;
    },
    /** The request message or the peer's side ended. */
    ended() {
      if (whole) finish();
    },
  };
}

/** The model server as the sniff reads it: its own head deadline. */
type ModelServer = EventEmitter & { readonly headersTimeout?: number };

export interface PushTunnelDeps {
  traffic: Pick<ModelTraffic, "open">;
  /** The enrolled edge host, as records name it. */
  host: string;
  /**
   * A fresh mutual-TLS connection to the edge's model port offering only
   * `pandeck-push/1`, half-open capable, with no agent.
   */
  connectEdge(): tls.TLSSocket;
  limits?: Partial<PushTunnelLimits> | undefined;
}

export interface PushTunnel {
  /**
   * A new connection on the relay's loopback listener: its first bytes,
   * then this tunnel or `model` (`unshift`, `emit("connection")`, then
   * `resume()`, since the sniff paused it). Until its first bytes decide,
   * the connection is closed at the head deadline from the connection, or
   * at the model server's own `headersTimeout` from its first byte (from
   * the connection while it sent none), whichever comes first: an HTTP head
   * the listening model server would have closed (F041).
   */
  route(socket: net.Socket, model: ModelServer): void;
  /**
   * When a connection handed on to the model server sent its first byte
   * (`performance.now()`): where its first message's clocks start.
   */
  firstByteAt(socket: net.Socket): number | undefined;
  /**
   * A `/github-git/` request that reached the model server: a later request
   * on a model connection. The relay-local 421 `push-connection`.
   */
  refuseOnModel(req: IncomingMessage): void;
  /**
   * Whether `socket` got that 421: its later bytes are drain, never a
   * request (D-8), so nothing parsed from them may be acted on.
   */
  refused(socket: net.Socket): boolean;
  /**
   * Waits up to `ms` for every push connection to close, then destroys the
   * rest (the relay's stop).
   */
  drain(ms: number): Promise<void>;
}

type PushRecord = Pick<
  Observation,
  "status" | "outcome" | "reason" | "requestBytes" | "responseBytes"
>;

export function createPushTunnel(deps: PushTunnelDeps): PushTunnel {
  const limits: PushTunnelLimits = { ...LIMITS, ...deps.limits };
  const live = new Set<() => void>();
  let onIdle: (() => void) | undefined;
  const forget = (entry: () => void): void => {
    live.delete(entry);
    if (!live.size) onIdle?.();
  };

  /** Per-connection timers, all cleared when it settles. */
  const timerSet = (): { after: Timers; clear(): void } => {
    const timers = new Set<NodeJS.Timeout>();
    return {
      after(ms, fn) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          fn();
        }, ms);
        timers.add(timer);
        return timer;
      },
      clear() {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
      },
    };
  };

  const accept = (git: net.Socket, buffered: Buffer, startedAt: number) => {
    // §2.7: the relay keeps reading after its own FIN.
    git.allowHalfOpen = true;
    git.on("error", () => {});
    const { after, clear } = timerSet();
    let life: Lifetime | undefined;
    let edge: tls.TLSSocket | undefined;
    let edgeClosed = true;
    let edgeEnded = false;
    let edgeError: string | undefined;
    let responseStarted = false;
    let edgeStatus: number | null = null;
    /** Body bytes went toward the edge: the message end is unknowable. */
    let bodySent = false;
    /** The bytes after the head the tracker has not seen yet. */
    let pending = EMPTY;
    let tracker: BodyTracker | undefined;
    const drainState = { messageEnded: false, peerEnded: false };
    let local: ReturnType<typeof answerWhole> | undefined;
    let localStatus: number | undefined;
    /** Forwarded: git's side ended after the edge's last byte. */
    let forwardedWhole = false;
    let failure: string | undefined;
    let requestBytes = 0;
    let responseBytes = 0;
    let gitClosed = false;
    let settled = false;

    const record = (): PushRecord => {
      const whole = local ? local.whole : forwardedWhole;
      const reason = failure ?? (whole ? undefined : "client-closed");
      return {
        status: localStatus ?? edgeStatus,
        outcome: reason ? "failed" : local ? "refused" : "observed",
        ...(reason ? { reason } : {}),
        requestBytes,
        responseBytes,
      };
    };
    const destroyAll = (): void => {
      git.destroy();
      edge?.destroy();
    };
    const entry = (): void => destroyAll();
    live.add(entry);
    const settle = (): void => {
      if (settled || !gitClosed || !edgeClosed) return;
      settled = true;
      clear();
      life?.end(record());
      forget(entry);
    };
    /** At the relay's drain deadline: both go, recorded `relay-closing`. */
    const shutdown = (): void => {
      failure ??= "relay-closing";
      destroyAll();
      life?.end(record());
    };

    // --- the relay-local answer's drain --------------------------------
    const drainChunk = (chunk: Buffer): void => {
      requestBytes += chunk.length;
      if (!tracker || drainState.messageEnded) return;
      tracker.feed(chunk);
      if (tracker.error) tracker = undefined;
      else if (tracker.done) {
        drainState.messageEnded = true;
        local?.ended();
      }
    };
    const answerLocally = (status: number, text: string): number => {
      if (local || git.destroyed) return 0;
      localStatus = status;
      if (edge) {
        git.unpipe();
        edge.destroy();
      }
      // A bodiless request ended at its head; once body bytes went to the
      // edge unseen, its end can no longer be found.
      drainState.messageEnded = tracker?.done ?? false;
      if (bodySent && !drainState.messageEnded) tracker = undefined;
      const bytes = localAnswer(status, text);
      responseBytes += bytes.length;
      local = answerWhole(git, bytes, after, limits.lingerMs, drainState);
      const rest = pending;
      pending = EMPTY;
      if (rest.length) drainChunk(rest);
      git.on("data", drainChunk);
      git.resume();
      return bytes.length;
    };
    const pushAnswer: PushAnswer = {
      refuse: (status, text) => answerLocally(status, text),
    };

    git.once("end", () => {
      drainState.peerEnded = true;
      if (local) return local.ended();
      // A FIN inside the head: nothing to answer.
      if (!edge) git.destroy();
    });
    git.once("close", () => {
      gitClosed = true;
      edge?.destroy();
      settle();
    });

    // --- forwarding ----------------------------------------------------
    const requestPipe = new Transform({
      highWaterMark: PIPE_HWM,
      transform(chunk: Buffer, _encoding, callback) {
        bodySent = true;
        requestBytes += chunk.length;
        callback(null, chunk);
      },
    });
    let statusBuf: Buffer | undefined = EMPTY;
    /** Reads only the edge's final status line, a head of 64 KiB at most. */
    const observeStatus = (chunk: Buffer): void => {
      let buf: Buffer = Buffer.concat([statusBuf!, chunk]);
      for (;;) {
        const parsed = parseResponseHead(buf);
        if (parsed.state === "partial") {
          statusBuf = buf;
          return;
        }
        statusBuf = undefined;
        if (parsed.state !== "done") return;
        if (parsed.status >= 200) {
          edgeStatus = parsed.status;
          return;
        }
        buf = buf.subarray(parsed.end);
        statusBuf = EMPTY;
      }
    };
    const responsePipe = new Transform({
      highWaterMark: PIPE_HWM,
      transform(chunk: Buffer, _encoding, callback) {
        responseStarted = true;
        responseBytes += chunk.length;
        if (statusBuf) observeStatus(chunk);
        callback(null, chunk);
      },
    });
    responsePipe.once("end", () => {
      // An edge that ended without a byte is answered at its close.
      if (local || !responseStarted || git.destroyed) return;
      git.end(() => {
        forwardedWhole = true;
      });
      after(DESTROY_AFTER_END_MS, () => git.destroy());
    });

    const connect = (head: RequestHead, leftover: Buffer, rid: string) => {
      const up = deps.connectEdge();
      edge = up;
      edgeClosed = false;
      up.on("error", (err) => {
        edgeError ??= errorCode(err);
      });
      up.once("end", () => {
        edgeEnded = true;
      });
      up.once("close", () => {
        edgeClosed = true;
        if (!local && !git.destroyed) {
          if (!responseStarted) {
            failure ??= edgeError ?? "edge-unreachable";
            answerLocally(...LOCAL.unreachable);
          } else if (!edgeEnded) {
            // Lost after its answer started: git's side is cut, never ended.
            failure ??= edgeError ?? "edge-unreachable";
            git.destroy();
          }
        }
        settle();
      });
      up.once("secureConnect", () => {
        if (local || gitClosed) {
          up.destroy();
          return;
        }
        if (up.alpnProtocol !== PUSH_ALPN) {
          failure ??= "edge-unreachable";
          answerLocally(...LOCAL.tooOld);
          return;
        }
        up.write(Buffer.concat([edgeHead(head, rid), leftover]));
        if (leftover.length) {
          bodySent = true;
          requestBytes += leftover.length;
        }
        pending = EMPTY;
        git.pipe(requestPipe).pipe(up);
        up.pipe(responsePipe).pipe(git, { end: false });
      });
    };

    // --- the head ------------------------------------------------------
    const begin = (parsed: HeadParse<RequestHead>, rest: Buffer): void => {
      const head = parsed.state === "done" ? parsed : undefined;
      const method =
        head?.method ??
        (buffered.subarray(0, 4).toString() === "POST" ? "POST" : "GET");
      const path =
        (head && gitPushShownPath(head.target)) ?? GIT_PUSH_SHOWN_PATHS.other;
      const framing = head && requestFraming(head.method, head.rawHeaders);
      tracker = framing && bodyTracker(framing, { trailers: false });
      pending = rest;
      const view: RequestView = {
        method,
        rawHeaders: head?.rawHeaders ?? [],
        resume() {},
      };
      life = deps.traffic.open(
        view,
        pushAnswer,
        { host: deps.host, method, path },
        shutdown,
      );
      if (!life) return;
      if (!head || !framing) {
        answerLocally(...LOCAL.badRequest);
        return;
      }
      connect(head, rest, life.rid);
    };

    let buf = buffered;
    const headTimer = after(
      Math.max(0, limits.headMs - (performance.now() - startedAt)),
      () => git.destroy(),
    );
    const tryHead = (): boolean => {
      const parsed = parseRequestHead(buf);
      if (parsed.state === "partial") return false;
      git.off("data", onHead);
      git.pause();
      clearTimeout(headTimer);
      const rest = parsed.state === "done" ? buf.subarray(parsed.end) : EMPTY;
      buf = EMPTY;
      begin(parsed, rest);
      return true;
    };
    const onHead = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      tryHead();
    };
    git.on("data", onHead);
    tryHead();
  };

  const refusedSockets = new WeakSet<net.Socket>();
  const firstBytes = new WeakMap<net.Socket, number>();
  const refuseOnModel = (req: IncomingMessage): void => {
    const socket = req.socket;
    // First, so every path below leaves it marked.
    refusedSockets.add(socket);
    if (socket.destroyed || socket.writableEnded) {
      socket.destroy();
      return;
    }
    const { after, clear } = timerSet();
    const drainState = {
      messageEnded: req.complete,
      peerEnded: socket.readableEnded,
    };
    let local: ReturnType<typeof answerWhole> | undefined;
    let requestBytes = 0;
    let responseBytes = 0;
    let life: Lifetime | undefined;
    const entry = (): void => {
      socket.destroy();
    };
    live.add(entry);
    const record = (reason?: string): PushRecord => {
      const why = reason ?? (local?.whole ? undefined : "client-closed");
      return {
        status: LOCAL.pushConnection[0],
        outcome: why ? "failed" : "refused",
        ...(why ? { reason: why } : {}),
        requestBytes,
        responseBytes,
      };
    };
    const answer: PushAnswer = {
      refuse(status, text) {
        if (local) return 0;
        const bytes = localAnswer(status, text);
        responseBytes += bytes.length;
        local = answerWhole(socket, bytes, after, limits.lingerMs, drainState);
        req.on("data", (chunk: Buffer) => {
          requestBytes += chunk.length;
        });
        req.once("end", () => {
          drainState.messageEnded = true;
          local?.ended();
        });
        socket.once("end", () => {
          drainState.peerEnded = true;
          local?.ended();
        });
        req.resume();
        return bytes.length;
      },
    };
    socket.once("close", () => {
      clear();
      life?.end(record());
      forget(entry);
    });
    life = deps.traffic.open(
      req,
      answer,
      {
        host: deps.host,
        method: req.method ?? "GET",
        path: gitPushShownPath(req.url ?? "") ?? GIT_PUSH_SHOWN_PATHS.other,
      },
      () => {
        socket.destroy();
        life?.end(record("relay-closing"));
      },
    );
    if (life) answer.refuse(...LOCAL.pushConnection);
  };

  return {
    route(socket, model) {
      const startedAt = performance.now();
      const modelHeadMs =
        typeof model.headersTimeout === "number" && model.headersTimeout > 0
          ? model.headersTimeout
          : Infinity;
      let firstAt: number | undefined;
      let buf = EMPTY;
      const stop = (): void => {
        clearTimeout(timer);
        socket.off("data", onData);
        socket.off("end", onEnd);
        socket.off("error", onEnd);
      };
      const onEnd = (): void => {
        stop();
        socket.destroy();
      };
      /** The earlier of the head deadline and the model's, from now. */
      const deadline = (): number =>
        Math.max(
          0,
          Math.min(
            limits.headMs - (performance.now() - startedAt),
            modelHeadMs - (performance.now() - (firstAt ?? startedAt)),
          ),
        );
      const onData = (chunk: Buffer): void => {
        if (firstAt === undefined) {
          firstAt = performance.now();
          clearTimeout(timer);
          timer = setTimeout(onEnd, deadline());
        }
        buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
        const route = sniffPush(buf);
        if (!route) return;
        stop();
        if (route === "push") return accept(socket, buf, startedAt);
        firstBytes.set(socket, firstAt);
        socket.pause();
        socket.unshift(buf);
        model.emit("connection", socket);
        // A socket paused before the handoff stays paused (v05 §5.2).
        socket.resume();
      };
      let timer = setTimeout(onEnd, deadline());
      socket.on("data", onData);
      socket.on("end", onEnd);
      socket.on("error", onEnd);
    },
    firstByteAt: (socket) => firstBytes.get(socket),
    refuseOnModel,
    refused: (socket) => refusedSockets.has(socket),
    async drain(ms) {
      let timer: NodeJS.Timeout | undefined;
      if (live.size)
        await new Promise<void>((resolve) => {
          onIdle = resolve;
          timer = setTimeout(resolve, ms);
        });
      clearTimeout(timer);
      onIdle = undefined;
      for (const entry of [...live]) entry();
    },
  };
}

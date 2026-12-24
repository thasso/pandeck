/**
 * A file body's writer and its settlement (Task-1441 P7b Y1, Task-1714 DL6,
 * M2 fix1): the one stop logic both file answers share, kept free of V8-only
 * code so that Node and Bun load and test the same module.
 *
 * - **Writing.** The head, an optional prefix, the file in pieces of at most
 *   3 MiB input, then an optional suffix and an empty end. A spliced `/mcp`
 *   answer (`writeSplicedFile`) encodes each piece as base64; a
 *   `/mcp-transfer/` GET writes raw views of the bytes, never a copy.
 * - **Pacing** (fix1 F001): after every write, accepted or refused, a refused
 *   write waits for the response's `drain`, then, with the request's socket
 *   supplied and attached, for that socket's queue to be empty. A response
 *   may report `drain` and `finish` while its socket still holds the bytes
 *   (Bun's handed TLS sockets); the socket's queue is the transport's own
 *   count. At most one piece and its framing are queued at a time.
 * - **Ownership.** The caller says which: an `exclusive` writer (the GET)
 *   owns its socket to the end, and succeeds only at the response's `finish`
 *   with the socket's queue seen empty and live at or after it. A `reusable`
 *   writer (a splice on a keep-alive connection, fix1 F002) writes its suffix
 *   with a callback before an empty end, and needs that callback, any owed
 *   `drain` and freshly empty response and socket queues before it ends. Its
 *   `finish` then hands the connection on at once, in a listener that runs
 *   first: from there no timer, abort, wait or teardown of this writer
 *   touches the response or the socket, whatever a later response queues.
 * - **Stopping** (v03 Y1): the output timer, a response or socket `error`, a
 *   `close` before success, a failed write or the caller's abort stop the
 *   writer: no further piece, then teardown of what it owns (an exclusive
 *   writer's response and socket; a reusable writer's unfinished response,
 *   and the socket only while attached to it). With a socket supplied the
 *   loop then waits for the socket's actual `close`, and exits.
 * - **Settlement** (`createOutputHold`): what is registered runs once, when
 *   the response has emitted `finish` or `close` and no writer is still
 *   running, in either order.
 */

/** How long a file body may take once its head is written (Z3). */
export const MCP_FILE_OUTPUT_MS = 120_000;
/** Input bytes per piece: 3-aligned, so base64 pieces join (Y4). */
export const FILE_PIECE_BYTES = 3 * 1024 * 1024;
/**
 * How often a non-empty socket queue is read again when neither `drain` nor
 * a write callback has woken the writer (one timer at a time).
 */
export const SOCKET_RECHECK_MS = 10;

/** A write's completion, as `http.ServerResponse` reports it. */
type WriteCallback = (error?: Error | null) => void;

/** What the writer needs of an `http.ServerResponse`; a fake in tests. */
export interface BodyResponse {
  readonly destroyed: boolean;
  /** Bytes this response has queued, its socket's included where it says so. */
  readonly writableLength: number;
  /** The socket it is attached to: none before assignment or after release. */
  readonly socket?: unknown;
  writeHead(status: number, headers: Record<string, string | number>): unknown;
  write(chunk: string | Uint8Array, callback?: WriteCallback): boolean;
  end(): unknown;
  /** Sends the head alone; used only for a body with no byte at all. */
  flushHeaders?(): unknown;
  destroy(): unknown;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
  prependListener(event: string, listener: () => void): unknown;
}

/** What the writer needs of the request's socket; a fake in tests. */
export interface BodySocket {
  readonly destroyed: boolean;
  /** Whether `close` has been emitted. */
  readonly closed: boolean;
  /** Bytes accepted but not yet handed to the transport. */
  readonly writableLength: number;
  destroy(): unknown;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

/** The writer's steps, reported to a test seam (v04 W6 2). */
export type WriterEvent =
  "head" | "write-refused" | "waiting" | "drained" | "stopped" | "exited";

/**
 * How the writer ended: every byte written and its completion witnessed,
 * stopped by the output timer, or stopped by the response, the socket or
 * the caller.
 */
export type WriterExit = "finished" | "timeout" | "stopped";

export interface FileBody {
  status: number;
  /** The complete head, `content-length` included. */
  headers: Record<string, string | number>;
  bytes: Uint8Array;
  /** One piece's chunk; absent, a view of the bytes. */
  piece?: (source: Uint8Array, offset: number, length: number) => string;
  /** Written before the first piece, refused write included. */
  prefix?: string;
  /** Written after the last piece, before the empty end. */
  suffix?: string;
}

/**
 * `exclusive`: no other response can use the socket (a `/mcp-transfer/` GET).
 * `reusable`: a later response may follow on the same connection (a splice).
 */
type BodyOwnership = "exclusive" | "reusable";

export interface BodyWriterOptions {
  ownership: BodyOwnership;
  /**
   * The request's own socket (`req.socket`), captured before the head.
   * Without it only the response paces (fakes in tests).
   */
  socket?: BodySocket;
  /** The caller's abort, if it has one. */
  signal?: AbortSignal;
  outputMs?: number;
  probe?: (event: WriterEvent) => void;
}

/**
 * The reusable tail's write callback state. The callback is built outside
 * the writer so that, if the response keeps it after the writer exits, it
 * holds only this cell: `poke` is cleared at exit.
 */
interface TailWitness {
  flushed: boolean;
  failed: boolean;
  poke: (() => void) | undefined;
}

function tailCallback(witness: TailWitness): WriteCallback {
  return (error) => {
    if (error) witness.failed = true;
    else witness.flushed = true;
    witness.poke?.();
  };
}

/**
 * Writes `body` (Y1). Settles when the writer has stopped: after success,
 * or after a stop, once its pending wait has ended and, with a socket, the
 * socket has closed. It never rejects.
 */
export async function writeFileBody(
  res: BodyResponse,
  body: FileBody,
  options: BodyWriterOptions,
): Promise<WriterExit> {
  const probe = options.probe ?? (() => {});
  const signal = options.signal;
  const exclusive = options.ownership === "exclusive";
  let socket: BodySocket | undefined = options.socket;
  let source: Uint8Array | undefined = body.bytes;
  const size = source.byteLength;
  let exit: WriterExit | undefined;
  /** The response emitted `finish`. */
  let finished = false;
  /** The empty end was invoked. */
  let ending = false;
  /** A reusable tail was witnessed flushed before the end. */
  let tailFlushed = false;
  /** A reusable writer gave up the connection at `finish`. */
  let handedOff = false;
  /** The response emitted `drain` since the last write. */
  let drainSeen = false;
  let socketClosed = socket?.closed === true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let immediate: ReturnType<typeof setImmediate> | undefined;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  /** The one wait cell: whatever may change a condition wakes it. */
  let wake: (() => void) | undefined;
  const poke = (): void => {
    const resolve = wake;
    wake = undefined;
    resolve?.();
  };
  const witness: TailWitness = { flushed: false, failed: false, poke };
  const cancelRechecks = (): void => {
    if (immediate !== undefined) clearImmediate(immediate);
    if (recheck !== undefined) clearTimeout(recheck);
    immediate = undefined;
    recheck = undefined;
  };
  /** Whether the response is attached to the captured socket. */
  const attached = (): boolean => socket !== undefined && res.socket === socket;
  /** Whether the socket's queue paces this writer. */
  const gated = (): boolean =>
    socket !== undefined && (exclusive || attached());
  /** A live, empty socket queue; a destroyed socket stops the writer. */
  const socketEmpty = (): boolean => {
    if (!socket) return true;
    if (socket.destroyed) {
      halt("stopped");
      return false;
    }
    return socket.writableLength === 0;
  };
  const teardown = (): void => {
    if (exclusive) {
      if (!res.destroyed) res.destroy();
      if (socket && !socket.destroyed) socket.destroy();
      return;
    }
    // Only the unfinished response owns the connection; the socket only
    // while attached to it, never through the saved reference alone.
    if (finished) return;
    const owned = attached();
    if (!res.destroyed) res.destroy();
    if (owned && socket && !socket.destroyed) socket.destroy();
  };
  const halt = (why: Exclude<WriterExit, "finished">): void => {
    if (exit !== undefined) return;
    // 1-3: no further piece, teardown at once, the wait ended.
    exit = why;
    probe("stopped");
    clearTimeout(timer);
    cancelRechecks();
    teardown();
    poke();
  };
  const abort = (): void => halt("stopped");
  const unsubscribeSocket = (): void => {
    socket?.off("drain", onSocketHint);
    socket?.off("finish", onSocketHint);
    socket?.off("close", onSocketClose);
    socket?.off("error", abort);
  };
  /** Success: timer, abort, waits and teardown rights end here. */
  const succeed = (): void => {
    exit = "finished";
    handedOff = !exclusive;
    clearTimeout(timer);
    cancelRechecks();
    signal?.removeEventListener("abort", abort);
    unsubscribeSocket();
    poke();
  };
  const onFinish = (): void => {
    finished = true;
    if (exit !== undefined) return;
    if (!ending) return halt("stopped");
    if (exclusive) {
      if (socketEmpty()) succeed();
      else poke();
      return;
    }
    // The handoff (fix1 step 4): the tail was witnessed before the end, so
    // this response's bytes are out; a later response's are not ours.
    if (tailFlushed) succeed();
    else halt("stopped");
  };
  const onResClose = (): void => {
    // After `finish`, a response's normal close is not a socket close.
    if (!finished) halt("stopped");
  };
  const onDrain = (): void => {
    drainSeen = true;
    poke();
  };
  const onSocketHint = (): void => {
    // Read at once: a graceful end may follow in the same turn.
    if (exclusive && finished && exit === undefined && socketEmpty()) succeed();
    else poke();
  };
  const onSocketClose = (): void => {
    socketClosed = true;
    halt("stopped");
    poke();
  };
  /**
   * Waits until `ready` (or a stop). A positive socket queue that `watch`
   * says matters is read again on the next turn, then every
   * `SOCKET_RECHECK_MS`, one timer at a time.
   */
  const until = async (
    ready: () => boolean,
    watch: () => boolean,
  ): Promise<void> => {
    let turned = false;
    while (exit === undefined && !ready()) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (socket && !socket.destroyed && socket.writableLength > 0 && watch())
          if (!turned) {
            turned = true;
            immediate = setImmediate(poke);
          } else recheck = setTimeout(poke, SOCKET_RECHECK_MS);
      });
      cancelRechecks();
    }
  };
  /** After a write that does not end the body (fix1 step 2). */
  const pace = async (refused: boolean): Promise<void> => {
    if (refused) probe("waiting");
    await until(
      () => (!refused || drainSeen) && (!gated() || socketEmpty()),
      gated,
    );
    if (refused && exit === undefined) probe("drained");
  };
  res.prependListener("finish", onFinish);
  res.on("close", onResClose);
  res.on("error", abort);
  res.on("drain", onDrain);
  socket?.on("drain", onSocketHint);
  socket?.on("finish", onSocketHint);
  socket?.on("close", onSocketClose);
  socket?.on("error", abort);
  signal?.addEventListener("abort", abort);
  timer = setTimeout(
    () => halt("timeout"),
    options.outputMs ?? MCP_FILE_OUTPUT_MS,
  );
  try {
    try {
      if (signal?.aborted || res.destroyed || socket?.destroyed) abort();
      if (exit !== undefined) return exit;
      const prefix = body.prefix ?? "";
      const suffix = body.suffix ?? "";
      /** The reusable tail's callback rides the last write with bytes. */
      const carrier = exclusive
        ? "none"
        : suffix.length > 0
          ? "suffix"
          : size > 0
            ? "piece"
            : prefix.length > 0
              ? "prefix"
              : "none";
      let refusedLast = false;
      const write = (chunk: string | Uint8Array, last: boolean): boolean => {
        drainSeen = false;
        const accepted = last
          ? res.write(chunk, tailCallback(witness))
          : res.write(chunk);
        if (last) refusedLast = !accepted;
        return accepted;
      };
      res.writeHead(body.status, body.headers);
      probe("head");
      if (prefix.length > 0) {
        const last = carrier === "prefix";
        const accepted = write(prefix, last);
        if (!last) await pace(!accepted);
      }
      for (let offset = 0; offset < size && exit === undefined;) {
        const length = Math.min(FILE_PIECE_BYTES, size - offset);
        const chunk: string | Uint8Array = body.piece
          ? body.piece(source, offset, length)
          : source.subarray(offset, offset + length);
        offset += length;
        if (exit !== undefined) break;
        const last = carrier === "piece" && offset >= size;
        const accepted = write(chunk, last);
        if (!accepted) probe("write-refused");
        if (!last) await pace(!accepted);
      }
      if (exit === undefined && suffix.length > 0) {
        const last = carrier === "suffix";
        const accepted = write(suffix, last);
        if (!last) await pace(!accepted);
      }
      if (exit !== undefined) return exit;
      if (exclusive) {
        // Fix1 step 5: finish, then the live queue seen empty.
        ending = true;
        res.end();
        await until(
          () => finished && socketEmpty() && (succeed(), true),
          () => finished,
        );
        return exit ?? "finished";
      }
      // Fix1 step 3: the tail witnessed before the empty end.
      if (carrier === "none") {
        res.flushHeaders?.();
        witness.flushed = true;
      }
      if (refusedLast) probe("waiting");
      await until(() => {
        if (witness.failed) {
          halt("stopped");
          return true;
        }
        return (
          witness.flushed &&
          (!refusedLast || drainSeen) &&
          res.writableLength === 0 &&
          (socket === undefined || (attached() && socketEmpty()))
        );
      }, attached);
      if (exit !== undefined) return exit;
      if (refusedLast) probe("drained");
      // The same turn: nothing can queue between the witness and the end.
      tailFlushed = true;
      ending = true;
      res.end();
      await until(
        () => false,
        () => false,
      );
      return exit ?? "finished";
    } catch {
      // A thrown write, end or piece; after success nothing changes.
      halt("stopped");
      return exit ?? "stopped";
    } finally {
      // A discard joins the socket's actual close, not the destroy call.
      if (exit !== "finished" && !handedOff && socket)
        while (!socketClosed)
          await new Promise<void>((resolve) => (wake = resolve));
    }
  } finally {
    // 4: whatever ended it, the same cleanup.
    clearTimeout(timer);
    cancelRechecks();
    res.off("finish", onFinish);
    res.off("close", onResClose);
    res.off("error", abort);
    res.off("drain", onDrain);
    unsubscribeSocket();
    signal?.removeEventListener("abort", abort);
    witness.poke = undefined;
    wake = undefined;
    source = undefined;
    socket = undefined;
    probe("exited");
  }
}

/**
 * One response's output hold (Y1 step 5, v08 T3, v09 U6): what `onSettled`
 * registers runs once, when the response has emitted `finish` or `close` and
 * no writer is still running, whether a writer ran or not.
 */
export interface OutputHold {
  onSettled(fn: () => void): void;
  /** A writer starts; the answer is its exit. */
  writerStarted(): () => void;
}

export function createOutputHold(res: {
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}): OutputHold {
  let ended = false;
  let writers = 0;
  let settled = false;
  const pending: (() => void)[] = [];
  const check = (): void => {
    if (settled || !ended || writers > 0) return;
    settled = true;
    for (const fn of pending.splice(0)) fn();
  };
  const onEnd = (): void => {
    res.off("finish", onEnd);
    res.off("close", onEnd);
    ended = true;
    check();
  };
  res.once("finish", onEnd);
  res.once("close", onEnd);
  return {
    onSettled(fn) {
      if (settled) fn();
      else pending.push(fn);
    },
    writerStarted() {
      writers += 1;
      let exited = false;
      return () => {
        if (exited) return;
        exited = true;
        writers -= 1;
        check();
      };
    },
  };
}

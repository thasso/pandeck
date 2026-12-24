/**
 * A file body's writer and its settlement (Task-1441 P7b Y1, Task-1714 DL6):
 * the one stop logic both file answers share, kept free of V8-only code so
 * that Node and Bun load and test the same module.
 *
 * - **Writing.** The head, an optional prefix, the file in pieces of at most
 *   3 MiB input, then the end (with an optional suffix). A refused write
 *   waits for `drain`. A spliced `/mcp` answer (`writeSplicedFile`) encodes
 *   each piece as base64; a `/mcp-transfer/` GET writes raw views of the
 *   bytes, never a copy.
 * - **Stopping** (v03 Y1): the output timer, a response `error`, a `close`
 *   before `finish` or the caller's abort stop the writer: no further piece,
 *   `destroy()` at once, then the loop exits and drops the bytes.
 * - **Settlement** (`createOutputHold`): what is registered runs once, when
 *   the response has emitted `finish` or `close` and no writer is still
 *   running, in either order.
 */

/** How long a file body may take once its head is written (Z3). */
export const MCP_FILE_OUTPUT_MS = 120_000;
/** Input bytes per piece: 3-aligned, so base64 pieces join (Y4). */
export const FILE_PIECE_BYTES = 3 * 1024 * 1024;

/** What the writer needs of an `http.ServerResponse`; a fake in tests. */
export interface BodyResponse {
  readonly destroyed: boolean;
  writeHead(status: number, headers: Record<string, string | number>): unknown;
  write(chunk: string | Uint8Array): boolean;
  end(chunk?: string): unknown;
  destroy(): unknown;
  on(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

/** The writer's steps, reported to a test seam (v04 W6 2). */
export type WriterEvent =
  "head" | "write-refused" | "waiting" | "drained" | "stopped" | "exited";

/**
 * How the writer ended: every byte written and `finish` seen, stopped by the
 * output timer, or stopped by the response or the caller.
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
  /** Written with the end. */
  suffix?: string;
}

export interface BodyWriterOptions {
  /** The caller's abort, if it has one. */
  signal?: AbortSignal;
  outputMs?: number;
  probe?: (event: WriterEvent) => void;
}

/**
 * Writes `body` (Y1). Settles when the writer has stopped: after `finish`,
 * or after a stop, once its pending wait has ended. It never rejects.
 */
export async function writeFileBody(
  res: BodyResponse,
  body: FileBody,
  options: BodyWriterOptions,
): Promise<WriterExit> {
  const probe = options.probe ?? (() => {});
  const signal = options.signal;
  let source: Uint8Array | undefined = body.bytes;
  const size = source.byteLength;
  let exit: WriterExit | undefined;
  let finished = false;
  let stop: () => void = () => {};
  const stopping = new Promise<void>((resolve) => (stop = resolve));
  let onFinished: () => void = () => {};
  const finishing = new Promise<void>((resolve) => (onFinished = resolve));
  const halt = (why: Exclude<WriterExit, "finished">): void => {
    if (exit !== undefined) return;
    // 1-3: no further piece, the response destroyed at once, the wait ended.
    exit = why;
    probe("stopped");
    if (!res.destroyed) res.destroy();
    stop();
  };
  const abort = (): void => halt("stopped");
  const onFinish = (): void => {
    finished = true;
    onFinished();
  };
  const onClose = (): void => {
    if (!finished) abort();
  };
  res.on("finish", onFinish);
  res.on("close", onClose);
  res.on("error", abort);
  signal?.addEventListener("abort", abort);
  const timer = setTimeout(
    () => halt("timeout"),
    options.outputMs ?? MCP_FILE_OUTPUT_MS,
  );
  const drained = async (): Promise<void> => {
    probe("waiting");
    let onDrain: () => void = () => {};
    const draining = new Promise<void>((resolve) => (onDrain = resolve));
    res.on("drain", onDrain);
    try {
      await Promise.race([draining, stopping]);
    } finally {
      res.off("drain", onDrain);
    }
    if (exit === undefined) probe("drained");
  };
  try {
    if (signal?.aborted || res.destroyed) abort();
    if (exit !== undefined) return exit;
    res.writeHead(body.status, body.headers);
    probe("head");
    if (body.prefix !== undefined && !res.write(body.prefix)) await drained();
    for (let offset = 0; offset < size && exit === undefined;) {
      const length = Math.min(FILE_PIECE_BYTES, size - offset);
      const chunk: string | Uint8Array = body.piece
        ? body.piece(source, offset, length)
        : source.subarray(offset, offset + length);
      offset += length;
      if (exit !== undefined) break;
      if (!res.write(chunk)) {
        probe("write-refused");
        await drained();
      }
    }
    if (exit !== undefined) return exit;
    if (body.suffix !== undefined) res.end(body.suffix);
    else res.end();
    await Promise.race([finishing, stopping]);
    return exit ?? "finished";
  } finally {
    // 4: whatever ended it, the same cleanup.
    clearTimeout(timer);
    res.off("finish", onFinish);
    res.off("close", onClose);
    res.off("error", abort);
    signal?.removeEventListener("abort", abort);
    source = undefined;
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

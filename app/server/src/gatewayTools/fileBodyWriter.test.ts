/**
 * The shared file body writer and its settlement (Task-1714 DL6, AC5, AC6)
 * on a fake response with fake timers: raw pieces as views of at most 3 MiB,
 * `drain` waits, every stop (timer, `error`, early `close`, the caller's
 * abort) with `destroy()` and one exit, and the hold releasing only once the
 * writer has exited and the response has emitted `finish` or `close`, in
 * either order. Loads on Node and Bun: nothing here needs V8-only code.
 * Expected bytes come from the `i % 251` fixture.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import net, { type Socket } from "node:net";
import tls from "node:tls";
import { afterEach, test, vi } from "vitest";
import { modelConnection } from "../gateway/clientListener.ts";
import { edgeTlsFor } from "../gateway/x509.ts";
import {
  FILE_PIECE_BYTES,
  MCP_FILE_OUTPUT_MS,
  SOCKET_RECHECK_MS,
  createOutputHold,
  writeFileBody,
  type BodyWriterOptions,
  type FileBody,
  type WriterEvent,
  type WriterExit,
} from "./fileBodyWriter.ts";

afterEach(() => {
  // Spies first: one made under fake timers restores the fake `setTimeout`.
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const MiB = 1024 * 1024;
const fixture = (size: number) =>
  Uint8Array.from({ length: size }, (_v, i) => i % 251);

/**
 * A response whose `write` refuses when `blocked` and whose `destroy` only
 * records: the test decides when `close` follows.
 */
class FakeResponse extends EventEmitter {
  destroyed = false;
  blocked = false;
  destroys = 0;
  readonly writableLength = 0;
  chunks: (string | Uint8Array)[] = [];
  head:
    { status: number; headers: Record<string, string | number> } | undefined;
  ended = false;
  writeHead(status: number, headers: Record<string, string | number>) {
    this.head = { status, headers };
  }
  write(chunk: string | Uint8Array, callback?: () => void): boolean {
    this.chunks.push(chunk);
    if (callback) queueMicrotask(callback);
    return !this.blocked;
  }
  end(chunk?: string) {
    if (chunk !== undefined) this.chunks.push(chunk);
    this.ended = true;
  }
  destroy() {
    this.destroys += 1;
    this.destroyed = true;
  }
  /** The writer's and the hold's listeners. */
  listening(): number {
    return ["finish", "close", "error", "drain"].reduce(
      (sum, event) => sum + this.listenerCount(event),
      0,
    );
  }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A raw GET-style writer under a hold whose release is counted. */
function startRaw(
  res: FakeResponse,
  bytes: Uint8Array,
  options: { signal?: AbortSignal; outputMs?: number } = {},
) {
  const events: WriterEvent[] = [];
  const hold = createOutputHold(res);
  let released = 0;
  hold.onSettled(() => (released += 1));
  const exited = hold.writerStarted();
  let exit: WriterExit | undefined;
  const writing = writeFileBody(
    res,
    {
      status: 200,
      headers: { "content-length": bytes.byteLength },
      bytes,
    },
    {
      ...options,
      ownership: "exclusive",
      probe: (event) => events.push(event),
    },
  ).then((how) => {
    exit = how;
    exited();
  });
  return {
    events,
    writing,
    released: () => released,
    exit: () => exit,
  };
}

test("the output bound is 120 s and a piece is at most 3 MiB", () => {
  assert.equal(MCP_FILE_OUTPUT_MS, 120_000);
  assert.equal(FILE_PIECE_BYTES, 3 * MiB);
});

test("raw mode: pieces of at most 3 MiB are views of the source, then the end; the release waits for finish", async () => {
  const res = new FakeResponse();
  const bytes = fixture(7 * MiB + 5);
  const run = startRaw(res, bytes);
  await tick();
  assert.ok(res.ended);
  assert.deepEqual(res.head, {
    status: 200,
    headers: { "content-length": 7 * MiB + 5 },
  });
  assert.deepEqual(
    res.chunks.map((chunk) => chunk.length),
    [3 * MiB, 3 * MiB, MiB + 5],
  );
  for (const chunk of res.chunks) {
    assert.ok(chunk instanceof Uint8Array);
    // A view: the source's own buffer, never a copy.
    assert.equal(chunk.buffer, bytes.buffer);
  }
  assert.deepEqual(
    Buffer.concat(res.chunks as Uint8Array[]),
    Buffer.from(bytes),
  );
  assert.equal(run.released(), 0, "no release before finish");
  res.emit("finish");
  await run.writing;
  assert.equal(run.exit(), "finished");
  assert.equal(run.released(), 1);
  res.emit("close");
  assert.equal(run.released(), 1);
  assert.equal(res.destroys, 0);
  assert.deepEqual(run.events, ["head", "exited"]);
  assert.equal(res.listening(), 0);
});

test("raw mode waits for drain after each refused write and resumes piece by piece", async () => {
  const res = new FakeResponse();
  res.blocked = true;
  const bytes = fixture(7 * MiB);
  const run = startRaw(res, bytes);
  await tick();
  assert.equal(res.chunks.length, 1, "one piece, then the wait");
  for (let round = 0; round < 4 && !res.ended; round += 1) {
    res.emit("drain");
    await tick();
  }
  assert.ok(res.ended);
  assert.equal(
    run.events.filter((event) => event === "write-refused").length,
    3,
  );
  assert.deepEqual(
    Buffer.concat(res.chunks as Uint8Array[]),
    Buffer.from(bytes),
  );
  res.emit("finish");
  res.emit("close");
  await run.writing;
  assert.equal(run.exit(), "finished");
  assert.equal(run.released(), 1);
});

test("with no finish, the 120 s default fires at 120 s and not at 119.999 s: destroy, one exit, release at the later close", async () => {
  vi.useFakeTimers();
  const res = new FakeResponse();
  res.blocked = true;
  const run = startRaw(res, fixture(4 * MiB));
  await vi.advanceTimersByTimeAsync(0);
  assert.ok(run.events.includes("waiting"));
  const pieces = res.chunks.length;
  await vi.advanceTimersByTimeAsync(MCP_FILE_OUTPUT_MS - 1);
  assert.equal(res.destroys, 0, "alive at 119.999 s");
  assert.equal(run.exit(), undefined);
  await vi.advanceTimersByTimeAsync(1);
  assert.equal(res.destroys, 1, "destroyed at 120 s");
  await run.writing;
  assert.equal(run.exit(), "timeout");
  assert.equal(res.chunks.length, pieces, "no piece after the stop");
  assert.equal(vi.getTimerCount(), 0, "the output timer is cleared");
  assert.equal(run.released(), 0, "the writer exited; close has not come");
  res.emit("close");
  assert.equal(run.released(), 1);
  assert.deepEqual(
    run.events.filter((event) => event === "exited"),
    ["exited"],
  );
  assert.equal(res.listening(), 0);
});

test("an injected output bound cuts a stalled reader the same way", async () => {
  vi.useFakeTimers();
  const res = new FakeResponse();
  res.blocked = true;
  const run = startRaw(res, fixture(4 * MiB), { outputMs: 400 });
  await vi.advanceTimersByTimeAsync(399);
  assert.equal(res.destroys, 0);
  await vi.advanceTimersByTimeAsync(1);
  await run.writing;
  assert.equal(run.exit(), "timeout");
  assert.equal(res.destroys, 1);
  res.emit("close");
  assert.equal(run.released(), 1);
});

test("close while the writer awaits drain: the release comes at the writer's exit, never before", async () => {
  const res = new FakeResponse();
  res.blocked = true;
  const run = startRaw(res, fixture(7 * MiB));
  await tick();
  res.destroyed = true;
  res.emit("close");
  // Close is seen first; the hold still waits for the writer to exit.
  assert.equal(run.released(), 0);
  await run.writing;
  assert.equal(run.exit(), "stopped");
  assert.equal(res.destroys, 0, "already destroyed: no second destroy()");
  assert.equal(run.released(), 1);
  assert.equal(res.listening(), 0);
});

test("an error stops the writer with destroy() and one exit; the release waits for close", async () => {
  const res = new FakeResponse();
  res.blocked = true;
  const run = startRaw(res, fixture(7 * MiB));
  await tick();
  res.emit("error", new Error("socket"));
  res.emit("error", new Error("again"));
  await run.writing;
  assert.equal(run.exit(), "stopped");
  assert.equal(res.destroys, 1);
  assert.equal(run.released(), 0);
  res.emit("close");
  res.emit("close");
  assert.equal(run.released(), 1);
  assert.deepEqual(
    run.events.filter((event) => event === "stopped" || event === "exited"),
    ["stopped", "exited"],
  );
});

test("the caller's abort stops the writer; without a signal nothing else is needed", async () => {
  const res = new FakeResponse();
  res.blocked = true;
  const controller = new AbortController();
  const run = startRaw(res, fixture(7 * MiB), { signal: controller.signal });
  await tick();
  controller.abort();
  await run.writing;
  assert.equal(run.exit(), "stopped");
  assert.equal(res.destroys, 1);
  res.emit("close");
  assert.equal(run.released(), 1);
});

test("a response already destroyed writes nothing; the hold waits for close", async () => {
  const res = new FakeResponse();
  res.destroyed = true;
  const run = startRaw(res, fixture(10));
  await run.writing;
  assert.equal(run.exit(), "stopped");
  assert.equal(res.head, undefined);
  assert.equal(res.chunks.length, 0);
  assert.equal(run.released(), 0);
  res.emit("close");
  assert.equal(run.released(), 1);
});

test("a spliced body: the prefix, the encoded pieces and the suffix, in order", async () => {
  const res = new FakeResponse();
  const bytes = fixture(3 * MiB + 2);
  const writing = writeFileBody(
    res,
    {
      status: 200,
      headers: {},
      bytes,
      piece: (source, offset, length) =>
        Buffer.from(source.subarray(offset, offset + length)).toString("hex"),
      prefix: "<",
      suffix: ">",
    },
    { ownership: "reusable" },
  );
  await tick();
  assert.equal(res.chunks.join(""), `<${Buffer.from(bytes).toString("hex")}>`);
  res.emit("finish");
  assert.equal(await writing, "finished");
});

test("the hold without a writer settles once at finish or close; late registrations run at once", () => {
  for (const event of ["finish", "close"]) {
    const res = new FakeResponse();
    const hold = createOutputHold(res);
    let count = 0;
    hold.onSettled(() => (count += 1));
    res.emit(event);
    res.emit("finish");
    res.emit("close");
    assert.equal(count, 1);
    hold.onSettled(() => (count += 1));
    assert.equal(count, 2);
  }
});

// --- Fix1 (Task-1714 M2, F001/F002): response and socket, on synthetic events

/**
 * A socket whose queue the test controls: an attached response's write adds
 * its chunk to the queue and the wire; the test empties it, with or without
 * `drain`. `destroy` closes it as `closeMode` says.
 */
class QueueSocket extends EventEmitter {
  destroyed = false;
  closed = false;
  writableLength = 0;
  destroys = 0;
  maxQueued = 0;
  wire: (string | Uint8Array)[] = [];
  closeMode: "sync" | "later" | "manual" = "later";
  /** `setTimeout(ms)` calls, as `modelConnection` makes them. */
  idle: number[] = [];
  accept(chunk: string | Uint8Array) {
    this.wire.push(chunk);
    this.writableLength += chunk.length;
    this.maxQueued = Math.max(this.maxQueued, this.writableLength);
  }
  /** Empties the queue; with `drain` as Node emits it after a full queue. */
  flush(drain = true) {
    this.writableLength = 0;
    if (drain) this.emit("drain");
  }
  destroy() {
    this.destroys += 1;
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.closeMode === "sync") this.close();
    else if (this.closeMode === "later") process.nextTick(() => this.close());
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }
  setTimeout(ms: number) {
    this.idle.push(ms);
    return this;
  }
  listening(): number {
    return ["drain", "finish", "close", "error"].reduce(
      (sum, event) => sum + this.listenerCount(event),
      0,
    );
  }
}

/**
 * A response with its own queue until assigned, as Node's: attached, a
 * write goes to the socket; its length counts the socket's. Write callbacks
 * wait for the test. At `finish` it detaches after the writer's prepended
 * listener, as `http.Server`'s own `finish` listener does.
 */
class QueueResponse extends EventEmitter {
  destroyed = false;
  destroys = 0;
  ended = false;
  writableFinished = false;
  refuse = false;
  /** Emit `drain` on a microtask after a refused write (Bun's handed TLS). */
  drainAtOnce = false;
  /** Emit `finish` inside `end()` itself. */
  finishInEnd = false;
  throwOnWrite = false;
  head: number | undefined;
  own: (string | Uint8Array)[] = [];
  callbacks: ((error?: Error | null) => void)[] = [];
  constructor(public socket: QueueSocket | null) {
    super();
    this.on("finish", () => (this.socket = null));
  }
  get writableLength() {
    const own = this.own.reduce((sum, chunk) => sum + chunk.length, 0);
    return own + (this.socket?.writableLength ?? 0);
  }
  writeHead(status: number) {
    this.head = status;
  }
  write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void) {
    if (this.throwOnWrite) throw new Error("write");
    if (this.socket) this.socket.accept(chunk);
    else this.own.push(chunk);
    if (callback) this.callbacks.push(callback);
    if (this.refuse && this.drainAtOnce)
      queueMicrotask(() => this.emit("drain"));
    return !this.refuse;
  }
  assign(socket: QueueSocket) {
    this.socket = socket;
    for (const chunk of this.own.splice(0)) socket.accept(chunk);
  }
  /** Runs the pending write callbacks, in order. */
  flushed(error?: Error) {
    for (const callback of this.callbacks.splice(0)) callback(error);
  }
  end() {
    this.ended = true;
    if (this.finishInEnd) this.finish();
  }
  finish() {
    this.writableFinished = true;
    this.emit("finish");
  }
  destroy() {
    this.destroys += 1;
    this.destroyed = true;
  }
  listening(): number {
    // Its own detach listener is not the writer's.
    return (
      ["finish", "close", "error", "drain"].reduce(
        (sum, event) => sum + this.listenerCount(event),
        0,
      ) - 1
    );
  }
}

/** A writer on `res` under its own hold, its exit and release counted. */
function startQueued(
  res: QueueResponse,
  body: Partial<FileBody> & { bytes: Uint8Array },
  options: Omit<BodyWriterOptions, "probe">,
) {
  const events: WriterEvent[] = [];
  const hold = createOutputHold(res);
  let released = 0;
  let exits = 0;
  let exit: WriterExit | undefined;
  hold.onSettled(() => (released += 1));
  const exited = hold.writerStarted();
  const writing = writeFileBody(
    res,
    { status: 200, headers: {}, ...body },
    { ...options, probe: (event) => events.push(event) },
  ).then((how) => {
    exit = how;
    exits += 1;
    exited();
  });
  return {
    events,
    writing,
    released: () => released,
    exit: () => exit,
    exits: () => exits,
  };
}

/** The timer callback scheduled with `ms`, captured to call it stale. */
function deadlineSpy(ms: number) {
  const spy = vi.spyOn(globalThis, "setTimeout");
  return () => {
    const call = spy.mock.calls.find((args) => args[1] === ms);
    return call?.[0] as () => void;
  };
}

const turn = () => vi.advanceTimersByTimeAsync(0);
const joined = (chunks: (string | Uint8Array)[]) =>
  Buffer.concat(
    chunks.map((chunk) =>
      typeof chunk === "string" ? Buffer.from(chunk) : chunk,
    ),
  );

test("F001: true writes and at-once response drains still wait for the socket's empty queue; at most one piece is queued; exact bytes", async () => {
  vi.useFakeTimers();
  for (const refuse of [false, true]) {
    const socket = new QueueSocket();
    const res = new QueueResponse(socket);
    res.refuse = refuse;
    res.drainAtOnce = true;
    const bytes = fixture(10 * MiB);
    const run = startQueued(res, { bytes }, { ownership: "exclusive", socket });
    for (let round = 0; round < 6 && run.exit() === undefined; round += 1) {
      await turn();
      await vi.advanceTimersByTimeAsync(50);
      // Neither the response's answer nor its drain released another piece.
      assert.equal(socket.wire.length, Math.min(round + 1, 4));
      assert.ok(socket.writableLength > 0);
      // Every other round without `drain`: found by the recheck.
      socket.flush(round % 2 === 0);
      await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
      if (res.ended) {
        res.finish();
        break;
      }
    }
    await run.writing;
    assert.equal(run.exit(), "finished");
    assert.ok(socket.maxQueued <= FILE_PIECE_BYTES, String(socket.maxQueued));
    assert.deepEqual(joined(socket.wire), Buffer.from(bytes));
    assert.equal(socket.destroys + res.destroys, 0);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(socket.listening(), 0);
  }
});

test("F001: an emptied queue with no drain is found on the next turn or by one 10 ms recheck at a time; a spurious drain writes nothing", async () => {
  vi.useFakeTimers();
  const socket = new QueueSocket();
  const res = new QueueResponse(socket);
  const run = startQueued(
    res,
    { bytes: fixture(4 * MiB) },
    { ownership: "exclusive", socket },
  );
  await turn();
  assert.equal(socket.wire.length, 1);
  // The output timer and at most one recheck, never stacked.
  for (let i = 0; i < 5; i += 1) {
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
    assert.ok(vi.getTimerCount() <= 2, String(vi.getTimerCount()));
  }
  socket.emit("drain");
  await turn();
  assert.equal(socket.wire.length, 1, "a drain with a queue is only a hint");
  socket.flush(false);
  await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
  assert.equal(socket.wire.length, 2, "found by the recheck");
  socket.flush(false);
  await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
  assert.ok(res.ended);
  res.finish();
  await run.writing;
  assert.equal(run.exit(), "finished");
  assert.equal(vi.getTimerCount(), 0);
});

test("F001: an exclusive writer's finish with the socket still queued holds the exit and the release; the response's normal close changes nothing; the empty queue finishes it", async () => {
  vi.useFakeTimers();
  const socket = new QueueSocket();
  const res = new QueueResponse(socket);
  const run = startQueued(
    res,
    { bytes: fixture(2 * MiB) },
    { ownership: "exclusive", socket, outputMs: 300 },
  );
  await turn();
  socket.flush();
  await turn();
  assert.ok(res.ended);
  // Bun's handed TLS: `finish` while the socket still holds bytes.
  socket.writableLength = 1000;
  res.finish();
  res.emit("close");
  await vi.advanceTimersByTimeAsync(100);
  assert.equal(run.exit(), undefined);
  assert.equal(run.released(), 0, "the permit is held while queued");
  assert.equal(socket.destroys + res.destroys, 0);
  socket.flush();
  await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
  await run.writing;
  assert.equal(run.exit(), "finished");
  assert.equal(run.released(), 1);
  assert.equal(vi.getTimerCount(), 0);
});

for (const [bound, label] of [
  [300, "the injected 300 ms bound"],
  [MCP_FILE_OUTPUT_MS, "the 120 s default"],
] as const)
  test(`F001: a queue stalled after finish is cut at ${label}, not 1 ms before: response and socket destroyed, the exit and release join the socket's delayed close`, async () => {
    vi.useFakeTimers();
    const socket = new QueueSocket();
    socket.closeMode = "manual";
    const res = new QueueResponse(socket);
    const run = startQueued(
      res,
      { bytes: fixture(MiB) },
      {
        ownership: "exclusive",
        socket,
        ...(bound === 300 ? { outputMs: 300 } : {}),
      },
    );
    await turn();
    socket.flush();
    await turn();
    socket.writableLength = 4096;
    res.finish();
    await vi.advanceTimersByTimeAsync(bound - 1);
    assert.equal(socket.destroys + res.destroys, 0, "alive 1 ms before");
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(res.destroys, 1);
    assert.equal(socket.destroys, 1);
    await vi.advanceTimersByTimeAsync(1000);
    assert.equal(run.exits(), 0, "the writer waits for the actual close");
    assert.equal(run.released(), 0);
    socket.close();
    await run.writing;
    assert.equal(run.exit(), "timeout");
    assert.equal(run.released(), 1);
    assert.equal(vi.getTimerCount(), 0);
    assert.equal(socket.listening(), 0);
    assert.equal(res.listening(), 0);
  });

test("F001: a synchronous close inside destroy() and a delayed one are both joined; no release before the close", async () => {
  vi.useFakeTimers();
  for (const mode of ["sync", "later", "manual"] as const) {
    const socket = new QueueSocket();
    socket.closeMode = mode;
    const res = new QueueResponse(socket);
    const controller = new AbortController();
    const run = startQueued(
      res,
      { bytes: fixture(4 * MiB), prefix: "{", suffix: "}" },
      { ownership: "reusable", socket, signal: controller.signal },
    );
    await turn();
    controller.abort();
    await turn();
    assert.equal(socket.destroys, 1, mode);
    if (mode === "manual") {
      assert.equal(run.exits(), 0);
      socket.close();
    }
    await run.writing;
    assert.equal(run.exit(), "stopped");
    res.emit("close");
    assert.equal(run.released(), 1);
    assert.equal(socket.listening(), 0);
  }
});

test("F001: a thrown write, a socket error, a response error, the caller's abort and a failed tail callback each stop once, tear down and join the close", async () => {
  vi.useFakeTimers();
  const causes = ["throw", "socket error", "error", "abort", "callback"];
  for (const cause of causes) {
    const socket = new QueueSocket();
    const res = new QueueResponse(socket);
    const controller = new AbortController();
    const run = startQueued(
      res,
      { bytes: fixture(MiB), prefix: "{", suffix: "}" },
      { ownership: "reusable", socket, signal: controller.signal },
    );
    await turn();
    if (cause === "throw") {
      res.throwOnWrite = true;
      socket.flush();
    } else if (cause === "socket error") socket.emit("error", new Error("x"));
    else if (cause === "error") res.emit("error", new Error("x"));
    else if (cause === "abort") controller.abort();
    else {
      for (let i = 0; i < 3; i += 1) {
        socket.flush();
        await turn();
      }
      res.flushed(new Error("destroyed"));
    }
    await turn();
    await run.writing;
    assert.equal(run.exit(), "stopped", cause);
    assert.equal(run.exits(), 1);
    assert.equal(res.destroys, 1, cause);
    assert.equal(socket.destroys, 1, cause);
    assert.equal(res.ended, false);
    res.emit("close");
    res.emit("close");
    assert.equal(run.released(), 1);
    assert.deepEqual(
      run.events.filter((e) => e === "stopped" || e === "exited"),
      ["stopped", "exited"],
    );
  }
});

test("F001: duplicate finish, close and drain after success change nothing; no listener or timer is left, and a late write callback only reaches a cleared cell", async () => {
  vi.useFakeTimers();
  const socket = new QueueSocket();
  const res = new QueueResponse(socket);
  const run = startQueued(
    res,
    { bytes: fixture(MiB), prefix: "{", suffix: "}" },
    { ownership: "reusable", socket },
  );
  for (let i = 0; i < 3; i += 1) {
    socket.flush();
    await turn();
  }
  const late = res.callbacks[0]!;
  res.flushed();
  await turn();
  assert.ok(res.ended);
  res.finish();
  res.finish();
  res.emit("close");
  socket.emit("drain");
  await run.writing;
  assert.equal(run.exit(), "finished");
  assert.equal(run.exits(), 1);
  assert.equal(run.released(), 1);
  late();
  late(new Error("late"));
  assert.equal(run.exits(), 1);
  assert.equal(socket.destroys + res.destroys, 0);
  assert.equal(vi.getTimerCount(), 0);
  assert.equal(socket.listening(), 0);
  assert.equal(res.listening(), 0);
});

/**
 * F002: A, a reusable splice, and B, a later plain reply on the same
 * keep-alive socket. B is not assigned until A's `finish`, as HTTP/1.1
 * serializes responses; B queues in its own buffer until then.
 */
async function spliceUntilTail(outputMs = 4321) {
  const socket = new QueueSocket();
  const a = new QueueResponse(socket);
  const b = new QueueResponse(null);
  const controller = new AbortController();
  const stale = deadlineSpy(outputMs);
  const bytes = fixture(MiB + 1);
  const runA = startQueued(
    a,
    { bytes, prefix: '{"a":"', suffix: '"}', piece: hexPiece },
    { ownership: "reusable", socket, signal: controller.signal, outputMs },
  );
  for (let i = 0; i < 2; i += 1) {
    socket.flush();
    await turn();
  }
  // The suffix is written with its callback; A has not ended.
  assert.equal(socket.wire.at(-1), '"}');
  assert.equal(a.callbacks.length, 1);
  assert.equal(a.ended, false);
  // B's reply, queued on its unassigned response.
  const holdB = createOutputHold(b);
  let releasedB = 0;
  holdB.onSettled(() => (releasedB += 1));
  b.write("B-DATA");
  return {
    socket,
    a,
    b,
    controller,
    stale,
    bytes,
    runA,
    releasedB: () => releasedB,
  };
}

const hexPiece = (source: Uint8Array, offset: number, length: number) =>
  Buffer.from(source.subarray(offset, offset + length)).toString("hex");

test("F002: an early callback with the socket still queued, or an early zero with the callback pending, does not end A; B never reaches the socket first", async () => {
  vi.useFakeTimers();
  for (const order of ["callback first", "zero first"]) {
    const s = await spliceUntilTail();
    if (order === "callback first") s.a.flushed();
    else s.socket.flush();
    await vi.advanceTimersByTimeAsync(50);
    assert.equal(s.a.ended, false, order);
    assert.equal(s.runA.released(), 0);
    assert.ok(!s.socket.wire.includes("B-DATA"));
    if (order === "callback first") s.socket.flush();
    else s.a.flushed();
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
    assert.ok(s.a.ended, order);
  }
});

test("F002: the zero must be fresh after the callback: a zero seen before it does not count", async () => {
  vi.useFakeTimers();
  const s = await spliceUntilTail();
  s.socket.flush(true);
  await turn();
  assert.equal(s.a.ended, false);
  // The queue fills again before the callback (TLS framing, say).
  s.socket.writableLength = 10;
  s.a.flushed();
  await vi.advanceTimersByTimeAsync(50);
  assert.equal(s.a.ended, false);
  s.socket.flush();
  await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
  assert.ok(s.a.ended);
});

const HANDOFF_CASES = [
  "abort and stale deadline in a finish observer",
  "abort in a finish observer",
  "stale deadline in a finish observer",
  "past A's bound with B queued",
  "abort and stale deadline after A exits",
] as const;

for (const handoff of HANDOFF_CASES)
  test(`F002: at A's finish B's data reaches the socket before A's continuation; ${handoff}: A finishes and releases once, destroys nothing, and B delivers and releases on its own`, async () => {
    vi.useFakeTimers();
    const s = await spliceUntilTail();
    const deadline = s.stale();
    assert.equal(typeof deadline, "function");
    // A normal finish observer: B is assigned at once, so the socket's queue
    // is positive before A's continuation runs and never empties for A.
    s.a.on("finish", () => {
      s.b.assign(s.socket);
      if (handoff.includes("abort") && handoff.includes("observer"))
        s.controller.abort();
      if (handoff.includes("stale") && handoff.includes("observer")) deadline();
    });
    s.a.flushed();
    s.socket.flush();
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
    assert.ok(s.a.ended);
    s.a.finish();
    assert.equal(s.socket.writableLength, "B-DATA".length);
    if (handoff.startsWith("past")) await vi.advanceTimersByTimeAsync(10_000);
    await s.runA.writing;
    assert.equal(s.runA.exit(), "finished");
    assert.equal(s.runA.exits(), 1);
    assert.equal(s.runA.released(), 1, "released after exit, B still queued");
    if (handoff.includes("after A exits")) {
      s.controller.abort();
      deadline();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    assert.equal(s.socket.writableLength, "B-DATA".length);
    assert.equal(s.a.destroys + s.b.destroys + s.socket.destroys, 0);
    assert.equal(s.socket.listening(), 0, "A no longer listens to the socket");
    assert.equal(s.runA.released(), 1);
    // B: still held, then drained and delivered, then released alone.
    assert.equal(s.releasedB(), 0);
    s.socket.flush(true);
    s.b.end();
    s.b.finish();
    assert.equal(s.releasedB(), 1);
    assert.equal(
      joined(s.socket.wire).toString(),
      `{"a":"${Buffer.from(s.bytes).toString("hex")}"}B-DATA`,
    );
    assert.equal(vi.getTimerCount(), 0);
  });

test("F002: a finish emitted inside end() hands off in the writer's own listener, before any other finish observer", async () => {
  vi.useFakeTimers();
  const s = await spliceUntilTail();
  s.a.finishInEnd = true;
  const seen: (WriterExit | undefined)[] = [];
  s.a.on("finish", () => {
    s.b.assign(s.socket);
    s.controller.abort();
    seen.push(s.runA.exit());
  });
  s.a.flushed();
  s.socket.flush();
  await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
  await s.runA.writing;
  assert.equal(s.runA.exit(), "finished");
  assert.equal(s.a.destroys + s.socket.destroys, 0);
  assert.equal(s.runA.released(), 1);
});

test("F002: expired or aborted before the tail drains, there is no handoff: A's response and attached socket are destroyed and the hold waits for the discard's close", async () => {
  vi.useFakeTimers();
  for (const cause of ["timeout", "abort"] as const) {
    const s = await spliceUntilTail();
    s.socket.closeMode = "manual";
    s.a.flushed();
    if (cause === "timeout") await vi.advanceTimersByTimeAsync(4321);
    else s.controller.abort();
    await turn();
    assert.equal(s.a.destroys, 1, cause);
    assert.equal(s.socket.destroys, 1);
    assert.equal(s.a.ended, false);
    assert.equal(s.runA.exits(), 0, "joined to the actual close");
    s.socket.close();
    s.a.emit("close");
    await s.runA.writing;
    assert.equal(s.runA.exit(), cause === "timeout" ? "timeout" : "stopped");
    assert.equal(s.runA.released(), 1);
    assert.ok(!s.socket.wire.includes("B-DATA"));
  }
});

test("F002: a stalled empty end before finish is still A's: the bound destroys the attached response and socket", async () => {
  vi.useFakeTimers();
  const s = await spliceUntilTail();
  s.a.flushed();
  s.socket.flush();
  await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
  assert.ok(s.a.ended);
  await vi.advanceTimersByTimeAsync(4321);
  assert.equal(s.a.destroys, 1);
  assert.equal(s.socket.destroys, 1);
  await s.runA.writing;
  assert.equal(s.runA.exit(), "timeout");
});

test("F002: a writer on a response not yet assigned paces on its own drain and, stopped, cancels only its own response, never the preceding owner's socket", async () => {
  vi.useFakeTimers();
  const socket = new QueueSocket();
  socket.writableLength = 999; // the preceding response's bytes
  const b = new QueueResponse(null);
  b.refuse = true;
  const run = startQueued(
    b,
    { bytes: fixture(4 * MiB), prefix: "{", suffix: "}" },
    { ownership: "reusable", socket, outputMs: 300 },
  );
  await turn();
  b.emit("drain");
  await turn();
  assert.equal(b.own.length, 2, "paced by its own drain, not A's queue");
  await vi.advanceTimersByTimeAsync(300);
  assert.equal(b.destroys, 1);
  assert.equal(socket.destroys, 0);
  assert.equal(run.exits(), 0, "joined to the socket's close");
  socket.close();
  await run.writing;
  assert.equal(run.exit(), "timeout");
});

test("F002: a refused suffix owes a drain: callback and drain in either order", async () => {
  vi.useFakeTimers();
  for (const order of ["drain first", "callback first"]) {
    const s = await spliceUntilTail();
    // The suffix was accepted in the helper; refuse a fresh one here.
    s.socket.flush();
    await turn();
    s.a.flushed();
    await turn();
    assert.ok(s.a.ended);
    s.a.finish();
    await s.runA.writing;
    const socket = new QueueSocket();
    const a = new QueueResponse(socket);
    const run = startQueued(
      a,
      { bytes: new Uint8Array(0), prefix: "{", suffix: "}" },
      { ownership: "reusable", socket },
    );
    a.refuse = true;
    socket.flush();
    await turn();
    socket.flush();
    if (order === "drain first") a.emit("drain");
    else a.flushed();
    await turn();
    assert.equal(a.ended, false, order);
    if (order === "drain first") a.flushed();
    else a.emit("drain");
    await turn();
    assert.ok(a.ended, order);
    a.finish();
    await run.writing;
    assert.equal(run.exit(), "finished");
  }
});

test("F002: modelConnection counts A open through its tail; at A's finish the idle timers rearm only with no B open", async () => {
  vi.useFakeTimers();
  for (const withB of [false, true]) {
    const socket = new QueueSocket();
    const connection = modelConnection(socket as unknown as Socket, {
      headersMs: 5_000,
      requestMs: 5_000,
      idleMs: 1_000,
    });
    const requestOf = () => {
      const req = new EventEmitter();
      return req;
    };
    const a = new QueueResponse(socket);
    const reqA = requestOf();
    connection.request(reqA as never, a as never);
    reqA.emit("end");
    const run = startQueued(
      a,
      { bytes: fixture(MiB), prefix: "{", suffix: "}" },
      { ownership: "reusable", socket },
    );
    for (let i = 0; i < 2; i += 1) {
      socket.flush();
      await turn();
    }
    const b = new QueueResponse(null);
    if (withB) {
      const reqB = requestOf();
      connection.request(reqB as never, b as never);
      reqB.emit("end");
    }
    // Through A's tail wait no idle or header timer is armed.
    assert.equal(socket.idle.at(-1), 0);
    a.flushed();
    socket.flush();
    await vi.advanceTimersByTimeAsync(SOCKET_RECHECK_MS);
    assert.ok(a.ended);
    a.finish();
    await run.writing;
    assert.equal(run.exit(), "finished");
    if (withB) {
      assert.equal(socket.idle.at(-1), 0, "B open: nothing rearmed");
      b.assign(socket);
      b.end();
      b.finish();
    }
    assert.equal(socket.idle.at(-1), 1_000, "idle rearmed once none is open");
    assert.equal(socket.destroys, 0);
    socket.close();
  }
});

// --- Fix1 native check: one reusable splice on a real loopback socket -------
//
// One request per connection, no pipelining and no later request: a 20 MiB
// splice to a reader paused before the first byte, then resumed. Both
// listener shapes, on whichever runtime runs this file.

const SPLICE_TLS = edgeTlsFor(["127.0.0.1"], undefined);

async function spliceServer(handedTls: boolean) {
  const bytes = fixture(20 * MiB);
  const prefix = '{"a":"';
  const suffix = '"}';
  const state = {
    exit: undefined as WriterExit | undefined,
    released: 0,
    maxResponse: 0,
    maxSocket: 0,
    response: undefined as http.ServerResponse | undefined,
    socket: undefined as Socket | undefined,
    attached: false,
  };
  const server = http.createServer((req, res) => {
    state.response = res;
    state.socket = req.socket;
    state.attached = res.socket === req.socket;
    const hold = createOutputHold(res);
    hold.onSettled(() => (state.released += 1));
    const exited = hold.writerStarted();
    const sample = () => {
      state.maxResponse = Math.max(state.maxResponse, res.writableLength);
      state.maxSocket = Math.max(state.maxSocket, req.socket.writableLength);
    };
    void writeFileBody(
      res,
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length":
            prefix.length + 4 * Math.ceil(bytes.byteLength / 3) + suffix.length,
        },
        bytes,
        piece: (source, offset, length) =>
          Buffer.from(source.subarray(offset, offset + length)).toString(
            "base64",
          ),
        prefix,
        suffix,
      },
      { ownership: "reusable", socket: req.socket, probe: sample },
    ).then((how) => {
      state.exit = how;
      exited();
    });
  });
  let listener: net.Server = server;
  if (handedTls) {
    server.keepAliveTimeout = 0;
    server.headersTimeout = 0;
    server.requestTimeout = 0;
    listener = tls.createServer(
      { key: SPLICE_TLS.serverKeyPem, cert: SPLICE_TLS.serverCertPem },
      (socket) => server.emit("connection", socket),
    );
  }
  await new Promise<void>((resolve) =>
    listener.listen(0, "127.0.0.1", resolve),
  );
  const port = (listener.address() as net.AddressInfo).port;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      state.socket?.destroy();
      listener.close(() => resolve());
    });
  return { bytes, prefix, suffix, state, port, close };
}

for (const handedTls of [false, true])
  test(`native: a 20 MiB splice to a paused, then resumed reader on ${handedTls ? "a handed-TLS server" : "a listening server"}: bounded queues, exact bytes, the tail witnessed, the keep-alive socket handed on intact`, async () => {
    const s = await spliceServer(handedTls);
    try {
      const tcp = net.connect(s.port, "127.0.0.1");
      tcp.on("error", () => {});
      const client: net.Socket = handedTls
        ? tls.connect({
            socket: tcp,
            ca: SPLICE_TLS.caCertPem,
            checkServerIdentity: () => undefined,
          })
        : tcp;
      client.on("error", () => {});
      await new Promise((resolve) =>
        client.once(handedTls ? "secureConnect" : "connect", resolve),
      );
      client.pause();
      client.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
      for (let i = 0; i < 20; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        const res = s.state.response;
        if (!res || !s.state.socket) continue;
        s.state.maxResponse = Math.max(s.state.maxResponse, res.writableLength);
        s.state.maxSocket = Math.max(
          s.state.maxSocket,
          s.state.socket.writableLength,
        );
      }
      assert.equal(s.state.exit, undefined, "the paused reader holds it");
      assert.equal(s.state.released, 0);
      // One encoded piece (4 MiB) and framing, in each queue.
      assert.ok(
        s.state.maxResponse <= 4 * MiB + 64 * 1024,
        `${s.state.maxResponse}`,
      );
      assert.ok(
        s.state.maxSocket <= 4 * MiB + 64 * 1024,
        `${s.state.maxSocket}`,
      );
      const chunks: Buffer[] = [];
      client.on("data", (chunk: Buffer) => chunks.push(chunk));
      client.resume();
      const whole = () => {
        const text = Buffer.concat(chunks).toString("latin1");
        const end = text.indexOf("\r\n\r\n");
        if (end < 0) return undefined;
        const length = /content-length: *(\d+)/i.exec(text.slice(0, end));
        const body = text.slice(end + 4);
        return length && body.length >= Number(length[1]) ? body : undefined;
      };
      for (let i = 0; i < 1000 && whole() === undefined; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      const body = whole();
      assert.ok(body !== undefined, "the whole body arrived");
      assert.ok(body.startsWith(s.prefix) && body.endsWith(s.suffix));
      assert.deepEqual(
        Buffer.from(body.slice(s.prefix.length, -s.suffix.length), "base64"),
        Buffer.from(s.bytes),
      );
      for (let i = 0; i < 200 && s.state.released === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(s.state.exit, "finished");
      assert.equal(s.state.released, 1);
      assert.equal(s.state.attached, true);
      // Handed on: the writer tore nothing down on success.
      assert.equal(s.state.socket?.destroyed, false);
      client.destroy();
    } finally {
      await s.close();
    }
  }, 30_000);

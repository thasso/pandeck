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
import { afterEach, test, vi } from "vitest";
import {
  FILE_PIECE_BYTES,
  MCP_FILE_OUTPUT_MS,
  createOutputHold,
  writeFileBody,
  type WriterEvent,
  type WriterExit,
} from "./fileBodyWriter.ts";

afterEach(() => {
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
  chunks: (string | Uint8Array)[] = [];
  head:
    { status: number; headers: Record<string, string | number> } | undefined;
  ended = false;
  writeHead(status: number, headers: Record<string, string | number>) {
    this.head = { status, headers };
  }
  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(chunk);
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
    { ...options, probe: (event) => events.push(event) },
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
    {},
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

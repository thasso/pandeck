/**
 * Task-1447 M3, J-1: the raw push fixtures' writer waits race-free. The Short
 * self-test sends five 4 MiB bodies to a loopback sink that pauses 50 ms per
 * 256 KiB it reads, each within 3 s and byte for byte; the deterministic one
 * pins the helper itself against a fake writable whose `drain` comes on the
 * next `setImmediate`: attached in the caller's turn it proceeds at once, a
 * listener attached after a yield misses it and is still waiting at 100 ms.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { test } from "vitest";
import { connectRawClient, drained, writeRaceFree } from "./gitPushRaw.ts";

const MIB = 1024 * 1024;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("J-1 Short: five 4 MiB bodies reach a pausing sink within 3 s each, byte for byte", async () => {
  const received: Buffer[][] = [];
  const done: (() => void)[] = [];
  const sink = net.createServer((socket) => {
    const chunks: Buffer[] = [];
    received.push(chunks);
    let sincePause = 0;
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      sincePause += chunk.length;
      if (sincePause >= 256 * 1024) {
        sincePause = 0;
        socket.pause();
        setTimeout(() => socket.resume(), 50);
      }
    });
    socket.on("end", () => {
      socket.end();
      done.shift()?.();
    });
  });
  await new Promise<void>((resolve) =>
    sink.listen(0, "127.0.0.1", () => resolve()),
  );
  try {
    const { port } = sink.address() as net.AddressInfo;
    for (let n = 0; n < 5; n++) {
      const body = randomBytes(4 * MIB);
      const client = await connectRawClient(port);
      const ended = new Promise<void>((resolve) => done.push(resolve));
      const started = performance.now();
      await writeRaceFree(client.socket, body);
      client.socket.end();
      await ended;
      const took = performance.now() - started;
      assert.ok(took <= 3_000, `body ${n} took ${Math.round(took)} ms`);
      assert.equal(sha(Buffer.concat(received[n]!)), sha(body), `body ${n}`);
      await client.closed;
    }
  } finally {
    await new Promise<void>((resolve) => sink.close(() => resolve()));
  }
}, 30_000);

/** A writable that needs a drain and gets it on the next `setImmediate`. */
function needsDrain() {
  const fake = Object.assign(new EventEmitter(), { writableNeedDrain: true });
  setImmediate(() => {
    fake.writableNeedDrain = false;
    fake.emit("drain");
  });
  return fake;
}

test("J-1 deterministic: the race-free wait proceeds within one turn; a wait attached after a yield is still pending at 100 ms", async () => {
  const fake = needsDrain();
  let proceeded = false;
  void drained(fake).then(() => (proceeded = true));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.resolve();
  assert.equal(proceeded, true, "proceeds within one turn");

  const late = needsDrain();
  let lateDone = false;
  void (async () => {
    // Yields first, then listens: the drain already went.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => late.once("drain", resolve));
    lateDone = true;
  })();
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  assert.equal(lateDone, false, "the late listener missed the drain");
  assert.equal(late.listenerCount("drain"), 1);
  late.removeAllListeners();

  // Needing no drain, it resolves at once.
  let free = false;
  void drained(
    Object.assign(new EventEmitter(), { writableNeedDrain: false }),
  ).then(() => (free = true));
  await Promise.resolve();
  assert.equal(free, true);
});

/**
 * The relay-owned model lifecycle (D16a) under Node, on a server that never
 * listened and never saw `listening`: Node's own tracking is off, as Bun's
 * is for handed-on sockets, so only this module can close a socket. The
 * control (no lifecycle) shows each stall stays open without it.
 */
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { afterEach, test } from "vitest";
import { createModelLifecycle, type ModelLifecycle } from "./modelLifecycle.ts";

const TIMEOUTS = {
  headersTimeout: 300,
  requestTimeout: 900,
  keepAliveTimeout: 300,
  connectionsCheckingInterval: 50,
};
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

async function handOn(withLifecycle: boolean) {
  const model = http.createServer(TIMEOUTS, (req, res) => {
    req.resume();
    if (req.url === "/early") res.end("no");
    else req.on("end", () => res.end("answer"));
  });
  model.on("clientError", (_err, socket) => socket.destroy());
  let lifecycle: ModelLifecycle | undefined;
  if (withLifecycle) lifecycle = createModelLifecycle(model);
  model.on("connection", (socket: net.Socket) => {
    // Node arms keep-alive idle on the socket itself, tracked or not; Bun
    // does not for a handed-on socket. Faked off, as Bun has it.
    socket.setTimeout = () => socket;
    lifecycle?.watch(socket);
  });
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once("data", (first) => {
      socket.pause();
      socket.unshift(first);
      model.emit("connection", socket);
      socket.resume();
    });
  });
  await new Promise<void>((resolve) =>
    listener.listen(0, "127.0.0.1", () => resolve()),
  );
  cleanups.push(() => {
    lifecycle?.close();
    for (const socket of sockets) socket.destroy();
    listener.close();
  });
  const port = (listener.address() as net.AddressInfo).port;
  return () => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    let got = "";
    socket.on("data", (data: Buffer) => (got += data.toString("latin1")));
    cleanups.push(() => socket.destroy());
    return { socket, got: () => got };
  };
}

/** ms from now to the socket's close; null if still open after `ms`. */
const closedWithin = (socket: net.Socket, ms: number) => {
  const t0 = performance.now();
  return new Promise<number | null>((resolve) => {
    socket.once("close", () => resolve(performance.now() - t0));
    setTimeout(() => resolve(null), ms);
  });
};
const answered = async (got: () => string, text = "answer") => {
  const t0 = performance.now();
  while (!got().includes(text)) {
    if (performance.now() - t0 > 3_000) throw new Error("no answer");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

for (const withLifecycle of [true, false]) {
  const name = withLifecycle ? "the lifecycle" : "control, none";
  test(`modelLifecycle (${name}): a stalled head, fresh and kept-alive, at headersTimeout`, async () => {
    const dial = await handOn(withLifecycle);
    const fresh = dial();
    fresh.socket.write("GET /a HTTP/1.1\r\nHost: x\r\n");
    const freshMs = await closedWithin(fresh.socket, 1_200);
    const kept = dial();
    kept.socket.write("GET /a HTTP/1.1\r\nHost: x\r\n\r\n");
    await answered(kept.got, "answer");
    const before = kept.got().length;
    kept.socket.write("GET /b HTTP/1.1\r\nHost: x\r\n");
    const keptMs = await closedWithin(kept.socket, 1_200);
    if (!withLifecycle) {
      assert.equal(freshMs, null);
      assert.equal(keptMs, null);
      return;
    }
    for (const ms of [freshMs, keptMs]) {
      assert.ok(ms !== null && ms >= 280 && ms <= 300 + 50 + 150, String(ms));
    }
    assert.equal(fresh.got(), "", "closed with no answer, as clientError");
    assert.equal(kept.got().length, before);
  });

  test(`modelLifecycle (${name}): a stalled body, unanswered or answered early, at requestTimeout`, async () => {
    const dial = await handOn(withLifecycle);
    const held = dial();
    held.socket.write(
      "POST /held HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc",
    );
    const heldMs = await closedWithin(held.socket, 1_800);
    const early = dial();
    early.socket.write(
      "POST /early HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc",
    );
    const earlyMs = await closedWithin(early.socket, 1_800);
    if (!withLifecycle) {
      assert.equal(heldMs, null);
      assert.equal(earlyMs, null);
      return;
    }
    for (const ms of [heldMs, earlyMs])
      assert.ok(ms !== null && ms >= 880 && ms <= 900 + 50 + 150, String(ms));
    assert.equal(held.got(), "");
  });

  test(`modelLifecycle (${name}): an idle kept-alive socket at keepAliveTimeout plus its buffer; a moving one stays`, async () => {
    const dial = await handOn(withLifecycle);
    const idle = dial();
    idle.socket.write("GET /a HTTP/1.1\r\nHost: x\r\n\r\n");
    await answered(idle.got, "answer");
    const idleMs = await closedWithin(idle.socket, 2_000);
    if (!withLifecycle) {
      assert.equal(idleMs, null);
      return;
    }
    // Node's own default buffer: keepAliveTimeout + 1000 ms.
    assert.ok(
      idleMs !== null && idleMs >= 1_280 && idleMs <= 1_450,
      String(idleMs),
    );
    const moving = dial();
    for (let i = 1; i <= 4; i++) {
      moving.socket.write("GET /a HTTP/1.1\r\nHost: x\r\n\r\n");
      await answered(
        () => String(moving.got().split("answer").length > i),
        "true",
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    assert.equal(moving.socket.destroyed, false);
  });
}

test("modelLifecycle: a forgotten socket (a CONNECT tunnel) and close() leave sockets alone", async () => {
  const model = http.createServer(TIMEOUTS, () => {});
  const lifecycle = createModelLifecycle(model);
  const [a, b] = [new net.Socket(), new net.Socket()];
  lifecycle.watch(a);
  lifecycle.watch(b);
  lifecycle.forget(a);
  lifecycle.close();
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(a.destroyed, false);
  assert.equal(b.destroyed, false);
  a.destroy();
  b.destroy();
});

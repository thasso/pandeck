/**
 * The relay-owned model lifecycle (D16a, D22, F041) under Node.
 *
 * Its untracked mode, Bun's, runs on a server that never listened and never
 * saw `listening`: Node's own tracking is off, as Bun's is for handed-on
 * sockets, so only this module can close a socket. The control (no
 * lifecycle) shows each stall stays open without it. Its tracked mode,
 * Node's, runs beside Node's own tracking and only moves the first
 * message's clocks back to the connection's accept (D35).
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

interface HandOn {
  /** "untracked": Bun's mode; "tracked": Node's, after `listening`. */
  lifecycle?: "untracked" | "tracked" | "none";
  /** Node's own tracking on (`listening` emitted); off by default. */
  listening?: boolean;
  timeouts?: http.ServerOptions;
  /** How long the listener holds the first bytes before the hand-on. */
  holdMs?: number;
}

async function handOn(options: HandOn | boolean) {
  const opts: HandOn =
    typeof options === "boolean"
      ? { lifecycle: options ? "untracked" : "none" }
      : options;
  const model = http.createServer(opts.timeouts ?? TIMEOUTS, (req, res) => {
    req.resume();
    if (req.url === "/early") res.end("no");
    else req.on("end", () => res.end("answer"));
  });
  model.on("clientError", (_err, socket) => socket.destroy());
  if (opts.listening) model.emit("listening");
  let lifecycle: ModelLifecycle | undefined;
  if (opts.lifecycle && opts.lifecycle !== "none")
    lifecycle = createModelLifecycle(model, opts.lifecycle === "untracked");
  const accepted = new WeakMap<net.Socket, number>();
  model.on("connection", (socket: net.Socket) => {
    // Node arms keep-alive idle on the socket itself, tracked or not; Bun
    // does not for a handed-on socket. Faked off, as Bun has it.
    if (!opts.listening) socket.setTimeout = () => socket;
    lifecycle?.watch(socket, accepted.get(socket));
  });
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    accepted.set(socket, performance.now());
    socket.once("data", (first) => {
      socket.pause();
      const go = () => {
        socket.unshift(first);
        model.emit("connection", socket);
        socket.resume();
      };
      if (opts.holdMs) setTimeout(go, opts.holdMs);
      else go();
    });
  });
  await new Promise<void>((resolve) =>
    listener.listen(0, "127.0.0.1", () => resolve()),
  );
  cleanups.push(() => {
    lifecycle?.close();
    model.close();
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
  const lifecycle = createModelLifecycle(model, true);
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

for (const withLifecycle of [true, false]) {
  const name = withLifecycle ? "the lifecycle" : "control, none";
  test(`modelLifecycle (${name}): a partial next head keeps the keep-alive deadline from the finish (D22)`, async () => {
    // keepAlive + buffer (1300 ms) ends before headersTimeout (3000 ms).
    const dial = await handOn({
      lifecycle: withLifecycle ? "untracked" : "none",
      timeouts: { ...TIMEOUTS, headersTimeout: 3_000, requestTimeout: 5_000 },
    });
    const kept = dial();
    kept.socket.write("GET /a HTTP/1.1\r\nHost: x\r\n\r\n");
    await answered(kept.got, "answer");
    const finished = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 200));
    kept.socket.write("GET /b HTTP/1.1\r\nHost: x\r\n");
    const ms = await closedWithin(kept.socket, 2_500);
    if (!withLifecycle) {
      assert.equal(ms, null);
      return;
    }
    const fromFinish = performance.now() - finished;
    // Closed by keep-alive (finish + 1300), not headersTimeout (3200).
    assert.ok(ms !== null, "closed");
    assert.ok(
      fromFinish >= 1_280 && fromFinish <= 1_300 + 250,
      String(fromFinish),
    );
  });
}

test("modelLifecycle (the lifecycle): a next request parsed before the keep-alive deadline is not cut by it", async () => {
  const dial = await handOn({
    lifecycle: "untracked",
    timeouts: { ...TIMEOUTS, headersTimeout: 3_000, requestTimeout: 5_000 },
  });
  const kept = dial();
  kept.socket.write("GET /a HTTP/1.1\r\nHost: x\r\n\r\n");
  await answered(kept.got, "answer");
  await new Promise((resolve) => setTimeout(resolve, 200));
  // Its head is whole at once; its body stalls past keep-alive + buffer.
  kept.socket.write(
    "POST /b HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nab",
  );
  assert.equal(await closedWithin(kept.socket, 2_000), null);
  // requestTimeout (5000 ms from its first byte) still bounds it: a
  // kept-alive connection's next message starts its clocks there.
  const ms = await closedWithin(kept.socket, 4_000);
  assert.ok(ms !== null, "closed at requestTimeout");
});

for (const mode of ["untracked", "tracked", "none"] as const)
  for (const silentMs of [0, 500]) {
    const name =
      mode === "none"
        ? "control, Node's tracking only"
        : `the lifecycle, ${mode}`;
    const how = silentMs
      ? `silent ${silentMs} ms after connecting, then a stalled head and body`
      : "held 600 ms by the sniff before the hand-on";
    test(`modelLifecycle (${name}): a fresh connection's head and request clocks start at its accept, not its first byte or the hand-on: ${how} (F041, D35)`, async () => {
      const timeouts = {
        ...TIMEOUTS,
        headersTimeout: 1_000,
        requestTimeout: 1_500,
      };
      const dial = await handOn({
        lifecycle: mode,
        listening: mode !== "untracked",
        timeouts,
        holdMs: silentMs ? 0 : 600,
      });
      const head = dial();
      const body = dial();
      // From the connects: both at once.
      const closing = Promise.all([
        closedWithin(head.socket, 4_000),
        closedWithin(body.socket, 4_000),
      ]);
      if (silentMs) await new Promise((done) => setTimeout(done, silentMs));
      head.socket.write("GET /a HTTP/1.1\r\nHost: x\r\n");
      body.socket.write(
        "POST /held HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc",
      );
      const [headAt, bodyMs] = await closing;
      if (mode === "none") {
        // Node's own clocks start at the hand-on, 500 or 600 ms later.
        assert.ok(headAt !== null && headAt >= 1_450, String(headAt));
        assert.ok(bodyMs !== null && bodyMs >= 1_950, String(bodyMs));
        return;
      }
      assert.ok(
        headAt !== null && headAt >= 980 && headAt <= 1_000 + 50 + 200,
        String(headAt),
      );
      assert.ok(
        bodyMs !== null && bodyMs >= 1_480 && bodyMs <= 1_500 + 50 + 200,
        String(bodyMs),
      );
      assert.equal(head.got(), "");
      assert.equal(body.got(), "");
    });
  }

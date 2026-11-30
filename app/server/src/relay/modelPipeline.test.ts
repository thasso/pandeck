/**
 * The pipelining gate (D24) under Node. Node answers pipelined requests in
 * order by itself, so what these show is the gate's own contract: a request
 * reaches the server (`request`) only after the previous response finished,
 * every request is answered once and in order, a GET body is framed as any
 * other, and a message it cannot follow is answered and closed at its
 * boundary (or, mid-body, closed) without reaching the server (F050). The
 * control (no gate) shows Node emitting the second request while the first
 * response is still running, which is where Bun's handed-on parser throws.
 * These rows are the gate's contract only: that the packaged relay process
 * survives is `scripts/fixtures/bun-relay-model.ts`'s shipping-entry row.
 */
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { afterEach, test } from "vitest";
import { createModelLifecycle } from "./modelLifecycle.ts";
import { createModelPipeline, modelHead } from "./modelPipeline.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Seen {
  url: string;
  at: number;
  /** Whether an earlier response was still unfinished when it came. */
  overlapped: boolean;
  body: string;
}

/** D38's configured values: head 1000 ms, request 1500 ms, checked every 50. */
const D38_TIMEOUTS = {
  headersTimeout: 1_000,
  requestTimeout: 1_500,
  connectionsCheckingInterval: 50,
};

async function rig(options: {
  gate: boolean;
  answerMs?: number;
  /** The relay's own lifecycle, as on Bun; `arrivals: false` is the pre-D38 wiring. */
  lifecycle?: { arrivals: boolean };
}) {
  const seen: Seen[] = [];
  const finished: number[] = [];
  let running = 0;
  const model = http.createServer(
    options.lifecycle ? D38_TIMEOUTS : {},
    (req, res) => {
      const entry: Seen = {
        url: req.url ?? "",
        at: performance.now(),
        overlapped: running > 0,
        body: "",
      };
      seen.push(entry);
      running++;
      req.on("data", (chunk: Buffer) => (entry.body += chunk.toString()));
      req.on("end", () => {
        setTimeout(() => {
          res.end(`answer${req.url}|${entry.body}`);
        }, options.answerMs ?? 50);
      });
      res.on("finish", () => {
        running--;
        finished.push(performance.now());
      });
    },
  );
  model.on("clientError", (_err, socket) => socket.destroy());
  model.emit("listening");
  const pipeline = options.gate ? createModelPipeline(model) : undefined;
  const lifecycle = options.lifecycle
    ? createModelLifecycle(model, true)
    : undefined;
  if (lifecycle) cleanups.push(() => lifecycle.close());
  model.on("connection", (socket: net.Socket) => {
    const arrivals = pipeline?.watch(socket);
    lifecycle?.watch(
      socket,
      performance.now(),
      options.lifecycle?.arrivals ? arrivals : undefined,
    );
  });
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    // Node's parser reads a socket's handle directly unless another reader
    // took it; marked taken, it reads through `data` events, as Bun's
    // handed-on parser does, so the gate sees what the parser gets.
    (
      socket as unknown as { _handle: { _consumed?: boolean } }
    )._handle._consumed = true;
    // The sniff: the first bytes, then the hand-on.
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
    model.close();
    for (const socket of sockets) socket.destroy();
    listener.close();
  });
  const port = (listener.address() as net.AddressInfo).port;
  const dial = async () => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    let got = "";
    socket.on("data", (data: Buffer) => (got += data.toString("latin1")));
    let closedAt: number | undefined;
    socket.on("close", () => (closedAt = performance.now()));
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    cleanups.push(() => socket.destroy());
    return { socket, got: () => got, closedAt: () => closedAt };
  };
  return { seen, finished, dial };
}

const until = async (check: () => boolean, ms = 3_000) => {
  const t0 = performance.now();
  while (!check()) {
    if (performance.now() - t0 > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const answers = (got: string) => got.match(/answer[^\r\n]*?\|[a-z]*/g) ?? [];
const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;
const post = (path: string, body: string) =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
const chunked = (path: string, parts: string[]) =>
  `POST ${path} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${parts
    .map((part) => `${part.length.toString(16)}\r\n${part}\r\n`)
    .join("")}0\r\n\r\n`;

test("modelPipeline (control, no gate): Node emits a pipelined request while the previous response runs", async () => {
  const r = await rig({ gate: false });
  const c = await r.dial();
  c.socket.write(get("/1") + get("/2"));
  await until(() => answers(c.got()).length === 2);
  assert.equal(r.seen[1]!.overlapped, true);
});

test("modelPipeline: three requests in one write reach the server one at a time and are all answered in order", async () => {
  const r = await rig({ gate: true });
  const c = await r.dial();
  c.socket.write(get("/1") + post("/2", "abc") + chunked("/3", ["de", "f"]));
  await until(() => answers(c.got()).length === 3);
  assert.deepEqual(answers(c.got()), [
    "answer/1|",
    "answer/2|abc",
    "answer/3|def",
  ]);
  assert.deepEqual(
    r.seen.map((one) => one.overlapped),
    [false, false, false],
  );
  for (let i = 1; i < 3; i++) assert.ok(r.seen[i]!.at >= r.finished[i - 1]!);
});

test("modelPipeline: a pipeline split across the sniff boundary and in odd pieces is answered whole", async () => {
  const r = await rig({ gate: true });
  const c = await r.dial();
  const all = Buffer.from(
    get("/1") + post("/2", "hello") + chunked("/3", ["ab", "cd"]) + get("/4"),
  );
  // The sniff reads the first 3 bytes; the rest comes in 7-byte pieces.
  c.socket.write(all.subarray(0, 3));
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (let at = 3; at < all.length; at += 7) {
    c.socket.write(all.subarray(at, at + 7));
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  await until(() => answers(c.got()).length === 4);
  assert.deepEqual(answers(c.got()), [
    "answer/1|",
    "answer/2|hello",
    "answer/3|abcd",
    "answer/4|",
  ]);
  assert.ok(r.seen.every((one) => !one.overlapped));
});

test("modelPipeline: a second request sent before a slow first answer waits for it, then is answered", async () => {
  const r = await rig({ gate: true, answerMs: 300 });
  const c = await r.dial();
  c.socket.write(get("/1"));
  await until(() => r.seen.length === 1);
  c.socket.write(get("/2"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(r.seen.length, 1, "held behind the running response");
  await until(() => answers(c.got()).length === 2);
  assert.ok(r.seen[1]!.at >= r.finished[0]!);
});

test("modelPipeline: a pipeline followed by the client's FIN reaches the server whole before the end", async () => {
  const r = await rig({ gate: true, answerMs: 0 });
  const c = await r.dial();
  c.socket.end(get("/1") + get("/2") + get("/3"));
  // The end waits behind the held requests: all three reach the server.
  await until(() => r.seen.length === 3);
  assert.deepEqual(
    r.seen.map((one) => one.url),
    ["/1", "/2", "/3"],
  );
});

// --- F050: no second response binds behind a message the gate cannot follow -

const getBody = (path: string, body: string) =>
  `GET ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;

test("modelPipeline (F050): a GET with a body is framed like any other, so its pipeline is answered in order", async () => {
  const r = await rig({ gate: true });
  const c = await r.dial();
  c.socket.write(
    getBody("/1", "abc") +
      get("/2") +
      `GET /3 HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nde\r\n0\r\n\r\n`,
  );
  await until(() => answers(c.got()).length === 3);
  assert.deepEqual(answers(c.got()), [
    "answer/1|abc",
    "answer/2|",
    "answer/3|de",
  ]);
  assert.ok(r.seen.every((one) => !one.overlapped));
});

test("modelPipeline (F050): a GET-body pipeline split at the sniff, head and body boundaries behind a running answer is answered whole", async () => {
  const r = await rig({ gate: true, answerMs: 200 });
  const c = await r.dial();
  const all = getBody("/1", "abc") + getBody("/2", "xyz") + get("/3");
  const headEnd = all.indexOf("\r\n\r\n") + 4;
  // Sniff, mid-head, at the head's end, mid-body, at the body's end.
  const cuts = [3, 20, headEnd, headEnd + 1, headEnd + 3, all.length];
  let at = 0;
  for (const cut of cuts) {
    c.socket.write(all.slice(at, cut));
    at = cut;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  await until(() => answers(c.got()).length === 3);
  assert.deepEqual(answers(c.got()), [
    "answer/1|abc",
    "answer/2|xyz",
    "answer/3|",
  ]);
  assert.ok(r.seen.every((one) => !one.overlapped));
});

/**
 * What the gate cannot follow, each with an ordinary GET behind it in the
 * same write: the gate answers at the message boundary and closes, so the
 * server never sees the message or the one behind it.
 */
const REFUSED = [
  {
    name: "an HTTP/1.0 head",
    head: "GET /a HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\n\r\n",
    status: "400",
  },
  {
    name: "an absolute-form target",
    head: "GET http://x/a HTTP/1.1\r\nHost: x\r\n\r\n",
    status: "400",
  },
  {
    name: "two Content-Lengths",
    head: "POST /a HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\nab",
    status: "400",
  },
  {
    name: "a coding other than chunked",
    head: "GET /a HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: gzip\r\n\r\n",
    status: "400",
  },
  {
    name: "both framings",
    head: "GET /a HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
    status: "400",
  },
  {
    name: "an Upgrade",
    head: "GET /a HTTP/1.1\r\nHost: x\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n",
    status: "400",
  },
  {
    name: "an unusual Expect",
    head: "POST /a HTTP/1.1\r\nHost: x\r\nExpect: tea\r\nContent-Length: 1\r\n\r\na",
    status: "417",
  },
  {
    name: "a head past 16 KiB",
    head: `GET /a HTTP/1.1\r\nHost: x\r\nX-Big: ${"b".repeat(16 * 1024)}\r\n\r\n`,
    status: "431",
  },
  {
    name: "a head past 100 lines",
    head: `GET /a HTTP/1.1\r\n${"X-L: 1\r\n".repeat(101)}\r\n`,
    status: "431",
  },
] as const;

for (const row of REFUSED)
  test(`modelPipeline (F050): ${row.name} is answered ${row.status} and closed, never parsed, with nothing behind it`, async () => {
    const r = await rig({ gate: true });
    const c = await r.dial();
    c.socket.write(row.head + get("/behind"));
    await until(() => c.closedAt() !== undefined);
    assert.match(
      c.got(),
      new RegExp(
        `^HTTP/1\\.1 ${row.status} [^\\r]*\\r\\nConnection: close\\r\\nContent-Length: 0\\r\\n\\r\\n$`,
      ),
    );
    assert.equal(r.seen.length, 0);
  });

test("modelPipeline (F050): behind a running answer, an unframeable message is answered only after it, then closed", async () => {
  const r = await rig({ gate: true, answerMs: 200 });
  const c = await r.dial();
  c.socket.write(
    get("/1") + "GET /a HTTP/1.0\r\nHost: x\r\n\r\n" + get("/behind"),
  );
  await until(() => c.closedAt() !== undefined);
  // The first answer whole, then the refusal: never a refusal inside it.
  assert.match(c.got(), /answer\/1\|HTTP\/1\.1 400 Bad Request\r\n/);
  assert.deepEqual(
    r.seen.map((one) => one.url),
    ["/1"],
  );
});

test("modelPipeline (F050): with the client's FIN held behind a running answer, the refusal still follows that answer and the connection closes", async () => {
  const r = await rig({ gate: true, answerMs: 200 });
  const c = await r.dial();
  c.socket.end(get("/1") + "GET /a HTTP/1.0\r\nHost: x\r\n\r\n");
  await until(() => c.closedAt() !== undefined);
  assert.match(c.got(), /answer\/1\|HTTP\/1\.1 400 Bad Request\r\n/);
  assert.deepEqual(
    r.seen.map((one) => one.url),
    ["/1"],
  );
});

test("modelPipeline (F050): a body the tracker refuses midway closes the connection without an answer", async () => {
  const r = await rig({ gate: true, answerMs: 200 });
  const c = await r.dial();
  c.socket.write(
    "POST /1 HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nab\r\n",
  );
  await until(() => r.seen.length === 1);
  c.socket.write("zz\r\n" + get("/behind"));
  await until(() => c.closedAt() !== undefined);
  assert.equal(c.got(), "");
  assert.deepEqual(
    r.seen.map((one) => one.url),
    ["/1"],
  );
});

test("modelPipeline (F050): a CONNECT passes with everything after it, as before the gate", () => {
  const head = Buffer.from("CONNECT x:443 HTTP/1.1\r\nHost: x:443\r\n\r\n");
  assert.deepEqual(modelHead(head), { kind: "through" });
  assert.deepEqual(
    modelHead(Buffer.from("CONNECT /x HTTP/1.1\r\nHost: x\r\n\r\n")),
    { kind: "through" },
  );
  assert.deepEqual(modelHead(Buffer.from("CONNECT x:443 HTTP/1.1\r\n")), {
    kind: "partial",
  });
});

test("modelPipeline (F050): the model framing reads a body for every method and refuses only conflicting or malformed framing", () => {
  const framed = (head: string) => {
    const verdict = modelHead(Buffer.from(head));
    return verdict.kind === "framed" ? verdict.framing : verdict;
  };
  assert.deepEqual(framed("GET / HTTP/1.1\r\nContent-Length: 3\r\n\r\n"), {
    kind: "length",
    length: 3,
  });
  assert.deepEqual(
    framed("GET / HTTP/1.1\r\nTransfer-Encoding: Chunked\r\n\r\n"),
    { kind: "chunked" },
  );
  assert.deepEqual(framed("HEAD / HTTP/1.1\r\nContent-Length: 2\r\n\r\n"), {
    kind: "length",
    length: 2,
  });
  assert.deepEqual(framed("POST / HTTP/1.1\r\n\r\n"), {
    kind: "length",
    length: 0,
  });
  assert.deepEqual(
    framed(
      "POST / HTTP/1.1\r\nExpect: 100-continue\r\nContent-Length: 1\r\n\r\n",
    ),
    { kind: "length", length: 1 },
  );
  for (const bad of [
    "Content-Length: -1",
    "Content-Length: 1234567890123456",
    "Content-Length: 3, 3",
    "Transfer-Encoding: gzip, chunked",
  ])
    assert.deepEqual(framed(`GET / HTTP/1.1\r\n${bad}\r\n\r\n`), {
      kind: "refuse",
      status: "400 Bad Request",
    });
});

// --- D38: a held message's clocks run from its arrival -------------------

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The previous answer takes 1300 ms; the next message arrives 50 ms in and
 * stalls. Its head (1000 ms) or request (1500 ms) deadline counts from that
 * arrival, as on a listening server: the connection closes mid-answer, not
 * 1000 or 1500 ms after the release at 1300 ms (2300 / 2800 ms).
 */
const HELD = [
  {
    name: "a held partial head closes at headersTimeout from its arrival",
    next: "GET /2 HTTP/1.1\r\nHost: x\r\n",
    deadline: D38_TIMEOUTS.headersTimeout,
    answered: [],
  },
  {
    name: "a held head with a partial body closes at requestTimeout from its arrival",
    next: "POST /2 HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc",
    deadline: D38_TIMEOUTS.requestTimeout,
    // 1550 ms: the first answer (1300 ms) was whole before it.
    answered: ["answer/1|"],
  },
  {
    name: "behind a whole held request, a partial third head closes at headersTimeout from its own arrival",
    next: get("/2") + "GET /3 HTTP/1.1\r\nHost: x\r\n",
    deadline: D38_TIMEOUTS.headersTimeout,
    answered: [],
  },
] as const;

for (const row of HELD)
  test(`modelPipeline (D38, Bun lifecycle): ${row.name}`, async () => {
    const r = await rig({
      gate: true,
      answerMs: 1_300,
      lifecycle: { arrivals: true },
    });
    const c = await r.dial();
    c.socket.write(get("/1"));
    await sleep(50);
    const sent = performance.now();
    c.socket.write(row.next);
    await until(() => c.closedAt() !== undefined, 4_000);
    const ms = c.closedAt()! - sent;
    assert.ok(
      ms >= row.deadline - 20 && ms <= row.deadline + 250,
      `closed ${Math.round(ms)} ms after the held message arrived`,
    );
    // A head deadline falls mid-answer, as natively: the first answer is
    // lost with the connection.
    assert.deepEqual(answers(c.got()), row.answered);
  });

test("modelPipeline (D38 control, pre-D38 wiring): the held partial head's clock starts at its release instead", async () => {
  const r = await rig({
    gate: true,
    answerMs: 1_300,
    lifecycle: { arrivals: false },
  });
  const c = await r.dial();
  c.socket.write(get("/1"));
  await sleep(50);
  const sent = performance.now();
  c.socket.write(HELD[0].next);
  await until(() => c.closedAt() !== undefined, 4_000);
  const ms = c.closedAt()! - sent;
  assert.ok(
    ms > 1_300 + 1_000 - 100,
    `closed ${Math.round(ms)} ms after arrival`,
  );
  assert.deepEqual(answers(c.got()), ["answer/1|"]);
});

test("modelPipeline (D38): whole held requests keep no clock and are all answered in order", async () => {
  const r = await rig({
    gate: true,
    answerMs: 1_300,
    lifecycle: { arrivals: true },
  });
  const c = await r.dial();
  c.socket.write(get("/1"));
  await sleep(50);
  c.socket.write(get("/2") + post("/3", "abc"));
  await until(() => answers(c.got()).length === 3, 6_000);
  assert.deepEqual(answers(c.got()), [
    "answer/1|",
    "answer/2|",
    "answer/3|abc",
  ]);
  assert.equal(c.closedAt(), undefined);
});

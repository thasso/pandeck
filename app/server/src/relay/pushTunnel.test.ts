/**
 * Task-1447 M3, V3: the relay's sniffing listener and raw push tunnel
 * against a stand-in edge on loopback (mutual TLS from a throwaway CA, made
 * in memory). Connections offering `pandeck-push/1` reach a raw recorder the
 * test drives; every other connection reaches an HTTP server that takes the
 * relay's observation batches and answers model requests. This is not
 * real-edge evidence: the edge's own push route is `gitPushRoute.test.ts`.
 *
 * Covered: R-sniff (model requests, keep-alive, CONNECT, slow first lines,
 * the head deadline, close and startup), R-conn (a fresh ALPN connection per
 * push, the rebuilt head, raw bytes both ways), R-early (forwarded early
 * answers), R-local (every relay-local answer, its drain and its record),
 * R-path (fixed shown paths). R-model is `modelTraffic.test.ts`, unchanged.
 */
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import { RELAY_RID } from "../gateway/relayDedup.ts";
import { edgeTlsFor, issueClientCertificate } from "../gateway/x509.ts";
import {
  chunkedBody,
  connectRawClient,
  flood,
  splitResponse,
  until,
  writeRaceFree,
  type RawClient,
} from "../test/gitPushRaw.ts";
import { makeShortSocketDir } from "../test/shortSocketDir.ts";
import { PUSH_ALPN } from "./gitPushPath.ts";
import { sniffPush } from "./pushTunnel.ts";
import { loadInterceptCa, type InterceptCa } from "./interceptCa.ts";
import { RELAY_REFUSAL_MARKER } from "./modelTraffic.ts";
import type {
  Delivery,
  Observation,
  ObservationBatch,
} from "./observations.ts";
import { startRelay, type RelayOptions, type RunningRelay } from "./relay.ts";

/**
 * Task-1567 V6(2): a relay older than the route's upload-pack targets knew
 * only these shown paths (`gitPushPath.ts` at 4639178a). The switch puts
 * that table back for one test; everything else uses today's.
 */
const legacyShownPaths = vi.hoisted(() => ({ on: false }));
vi.mock("./gitPushPath.ts", async (importActual) => {
  const actual = await importActual<typeof import("./gitPushPath.ts")>();
  const legacy = (url: string): string | undefined => {
    if (!url.startsWith(actual.GIT_PUSH_PREFIX)) return undefined;
    const path = url.split("?")[0]!;
    if (path.endsWith("/info/refs"))
      return actual.GIT_PUSH_SHOWN_PATHS.infoRefs;
    if (path.endsWith("/git-receive-pack"))
      return actual.GIT_PUSH_SHOWN_PATHS.receivePack;
    return actual.GIT_PUSH_SHOWN_PATHS.other;
  };
  return {
    ...actual,
    gitPushShownPath: (url: string) =>
      legacyShownPaths.on ? legacy(url) : actual.gitPushShownPath(url),
  };
});

const CRLF2 = Buffer.from("\r\n\r\n");
const RECEIVE = "/github-git/o/r.git/git-receive-pack";
const INFO = "/github-git/o/r.git/info/refs?service=git-receive-pack";
/** The edge's accepted relay reasons (`gateway/relayObservations.ts`). */
const EDGE_REASON =
  /^(edge-unreachable|client-closed|relay-closing|reserved-path|transfer-coding|connect-port|connect-target|origin-form|upgrade|[A-Z][A-Z0-9_]{0,63})$/;
/**
 * Client-side stamps lag the relay's write callback by up to one turn of
 * this shared event loop, so a drain measured here may read a few ms short.
 */
const STAMP_SLACK_MS = 10;

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const tlsState = edgeTlsFor(["127.0.0.1", "localhost"], undefined);

const root = makeShortSocketDir();
let interceptCa: InterceptCa;
beforeAll(() => {
  interceptCa = loadInterceptCa(mkdtempSync(join(root, "ca-")));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

/** One push connection the stand-in edge accepted. */
interface EdgePush {
  readonly socket: tls.TLSSocket;
  readonly alpn: string | false;
  readonly authorized: boolean;
  bytes(): Buffer;
  readonly head: Promise<string>;
  body(): Buffer;
  bodyBytes(n: number): Promise<void>;
  readonly lastChunk: Promise<void>;
  send(bytes: Buffer | string): void;
  /** Ends the edge's side (FIN) and stamps it. */
  end(): void;
  lastWriteAt: number | undefined;
  endAt: number | undefined;
  readonly closed: Promise<void>;
}

interface ModelRequest {
  url: string;
  rawHeaders: string[];
  body: Buffer;
  res: http.ServerResponse;
}

const OK_ANSWER =
  "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ncontent-length: 4\r\nconnection: close\r\n\r\n0000";

/** Answers once the request message ended, as the edge's route would. */
async function answerAtEnd(push: EdgePush): Promise<void> {
  const head = await push.head;
  const length = /\r\ncontent-length: *(\d+)/i.exec(head);
  if (/\r\ntransfer-encoding: *chunked/i.test(head)) await push.lastChunk;
  else if (length) await push.bodyBytes(Number(length[1]));
  push.send(OK_ANSWER);
  push.end();
}

async function startEdge(alpn: boolean) {
  const pushes: EdgePush[] = [];
  const models: ModelRequest[] = [];
  const records: Delivery[] = [];
  const acks = new Map<string, number>();
  const sockets = new Set<net.Socket>();
  const state = {
    onPush: (push: EdgePush): void => void answerAtEnd(push),
    holdModels: false,
  };
  const modelServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", () => {});
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url === "/relay/observations") {
        const batch = JSON.parse(body.toString("utf8")) as ObservationBatch;
        records.push(
          ...batch.records.filter(
            (record) => record.d > (acks.get(batch.boot) ?? 0),
          ),
        );
        const ack = batch.records.at(-1)!.d;
        acks.set(batch.boot, ack);
        res.end(JSON.stringify({ ack }));
        return;
      }
      models.push({
        url: req.url ?? "",
        rawHeaders: req.rawHeaders,
        body,
        res,
      });
      if (state.holdModels) return;
      res.writeHead(201, {
        "content-type": "text/plain",
        "content-length": "6",
        "x-body-sha": sha(body),
      });
      res.end("answer");
    });
  });
  const accept = (socket: tls.TLSSocket): void => {
    const chunks: Buffer[] = [];
    let length = 0;
    let headEnd = -1;
    let headBuf = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    const waiters: { n: number; done: () => void }[] = [];
    let headDone!: (text: string) => void;
    let lastDone!: () => void;
    let closedDone!: () => void;
    const all = (): Buffer => Buffer.concat(chunks, length);
    const check = (): void => {
      if (headEnd < 0) return;
      for (const waiter of [...waiters])
        if (length - headEnd >= waiter.n) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.done();
        }
      if (length - headEnd >= 5 && tail.toString("latin1") === "0\r\n\r\n")
        lastDone();
    };
    const push: EdgePush = {
      socket,
      alpn: socket.alpnProtocol ?? false,
      authorized: socket.authorized,
      bytes: all,
      head: new Promise((resolve) => (headDone = resolve)),
      body: () => (headEnd < 0 ? Buffer.alloc(0) : all().subarray(headEnd)),
      bodyBytes: (n) =>
        new Promise<void>((done) => {
          waiters.push({ n, done });
          check();
        }),
      lastChunk: new Promise((resolve) => (lastDone = resolve)),
      send(bytes) {
        if (!socket.destroyed) socket.write(bytes);
        push.lastWriteAt = performance.now();
      },
      end() {
        socket.end();
        push.endAt = performance.now();
      },
      lastWriteAt: undefined,
      endAt: undefined,
      closed: new Promise((resolve) => (closedDone = resolve)),
    };
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      length += chunk.length;
      tail = Buffer.concat([tail, chunk]).subarray(-5);
      if (headEnd < 0) {
        const start = Math.max(0, headBuf.length - 3);
        headBuf = Buffer.concat([headBuf, chunk]);
        const at = headBuf.indexOf(CRLF2, start);
        if (at >= 0) {
          headEnd = at + CRLF2.length;
          headDone(headBuf.subarray(0, at).toString("latin1"));
          headBuf = Buffer.alloc(0);
        }
      }
      check();
    });
    socket.on("error", () => {});
    socket.once("close", () => closedDone());
    pushes.push(push);
    state.onPush(push);
  };
  let server: tls.Server | undefined;
  let port = 0;
  const listen = async (): Promise<void> => {
    const next = tls.createServer(
      {
        key: tlsState.serverKeyPem,
        cert: tlsState.serverCertPem,
        ca: tlsState.caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
        allowHalfOpen: true,
        // An edge from before the push route offers no ALPN at all.
        ...(alpn ? { ALPNProtocols: [PUSH_ALPN, "http/1.1"] } : {}),
      },
      (socket) => {
        if (socket.alpnProtocol === PUSH_ALPN) accept(socket);
        else modelServer.emit("connection", socket);
      },
    );
    next.on("tlsClientError", () => {});
    next.on("connection", (socket: net.Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      next.listen(port, "127.0.0.1", () => resolve()),
    );
    port = (next.address() as net.AddressInfo).port;
    server = next;
  };
  const stop = async (): Promise<void> => {
    for (const socket of sockets) socket.destroy();
    const current = server;
    server = undefined;
    if (current)
      await new Promise<void>((resolve) => current.close(() => resolve()));
  };
  await listen();
  return {
    get port() {
      return port;
    },
    pushes,
    models,
    records,
    state,
    stop,
    /** Listens again on the same port. */
    restart: listen,
  };
}

async function rig(
  options: { alpn?: boolean; relay?: Partial<RelayOptions> } = {},
) {
  const dir = mkdtempSync(join(root, "state-"));
  const edge = await startEdge(options.alpn ?? true);
  cleanup.push(() => edge.stop());
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const cert = issueClientCertificate(tlsState, "c_push", key.publicKey);
  const clientKeyPem = key.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();
  writeFileSync(join(dir, "client-key.pem"), clientKeyPem, { mode: 0o600 });
  writeFileSync(join(dir, "client-cert.pem"), cert.certificatePem);
  writeFileSync(join(dir, "gateway-ca.pem"), tlsState.caCertPem);
  writeFileSync(
    join(dir, "edge.json"),
    JSON.stringify({
      host: "127.0.0.1",
      clientId: "c_push",
      modelPort: edge.port,
      clientPort: 1,
    }),
  );
  const relayOptions: RelayOptions = {
    stateDir: dir,
    port: 0,
    socketPath: join(dir, "r.sock"),
    log: () => {},
    drainMs: 50,
    flushMs: 1_000,
    observations: { retryMs: 10, retryMaxMs: 20, responseMs: 250 },
    ...options.relay,
  };
  const relay = await startRelay(relayOptions);
  cleanup.push(() => relay.close());
  // Every boot first reports its restart.
  await until(() => edge.records.length >= 1);
  return {
    edge,
    relay,
    clientKeyPem,
    clientCertPem: cert.certificatePem,
    options: relayOptions,
    /** The push records the edge received. */
    pushRecords: (): Observation[] =>
      edge.records.filter(
        (record): record is Observation & { d: number } =>
          "rid" in record && record.path.startsWith("/github-git/"),
      ),
  };
}

function requestHead(
  method: string,
  path: string,
  fields: readonly string[] = [],
): Buffer {
  return Buffer.from(
    `${method} ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n${fields.map((field) => `${field}\r\n`).join("")}\r\n`,
    "latin1",
  );
}

/** Field values from a head's text, by lower-case name. */
function fieldValues(head: string, name: string): string[] {
  return head
    .split("\r\n")
    .slice(1)
    .filter((line) => line.slice(0, line.indexOf(":")).toLowerCase() === name)
    .map((line) => line.slice(line.indexOf(":") + 1).trim());
}

/** A relay-local answer: marked text/plain, its length, `connection: close`. */
function assertLocalAnswer(bytes: Buffer, status: number, text: string): void {
  const answer = splitResponse(bytes);
  assert.ok(answer, "a whole head");
  assert.equal(answer.status, status);
  assert.equal(answer.field("content-type"), "text/plain; charset=utf-8");
  assert.equal(answer.field("connection"), "close");
  assert.equal(Number(answer.field("content-length")), answer.body.length);
  assert.equal(
    answer.body.toString("utf8"),
    `${RELAY_REFUSAL_MARKER} ${text}\n`,
  );
}

/**
 * Rule (a) as git sees it: the answer whole, then a FIN (never a reset
 * before it), `lingerMs` after whole unless the message ended first.
 * Returns when whole and when ended.
 */
async function assertDrain(
  client: RawClient,
  answerBytes: number,
  linger: "linger" | "early",
): Promise<{ wholeAt: number; endAt: number }> {
  await until(() => client.endAt !== undefined || client.error !== undefined);
  assert.equal(client.received().length, answerBytes, "nothing but the answer");
  const wholeAt = client.receivedAt(answerBytes);
  assert.ok(wholeAt !== undefined, "whole");
  const endAt = client.endAt;
  assert.ok(endAt !== undefined, `a FIN, not ${client.error?.code}`);
  assert.ok(endAt >= wholeAt, "whole before FIN");
  assert.ok(
    !client.error || client.error.at >= endAt,
    "no reset before the FIN",
  );
  if (linger === "linger") {
    const drain = endAt - wholeAt;
    assert.ok(
      drain >= 2_000 - STAMP_SLACK_MS && drain <= 3_000,
      `drained ${Math.round(drain)} ms`,
    );
  }
  return { wholeAt, endAt };
}

/** Waits for a whole answer after `offset`; the bytes received by then. */
async function wholeAnswer(client: RawClient, offset = 0): Promise<number> {
  await until(() => {
    const answer = splitResponse(client.received().subarray(offset));
    return (
      answer !== undefined &&
      answer.body.length >= Number(answer.field("content-length") ?? 0)
    );
  });
  return client.received().length;
}

/** A push client that sent `head` and floods chunk frames after it. */
async function floodingPush(port: number, head: Buffer) {
  const client = await connectRawClient(port);
  client.socket.write(head);
  return { client, upload: flood(client.socket) };
}

const CHUNKED = ["Transfer-Encoding: chunked"];

// --- R-conn: a fresh ALPN connection per push, rebuilt head, raw bytes ---

test("R-conn: each push gets its own fresh mutual-TLS connection offering pandeck-push/1", async () => {
  const r = await rig();
  for (let n = 0; n < 3; n++) {
    const client = await connectRawClient(r.relay.port);
    client.socket.write(requestHead("GET", INFO));
    await client.closed;
    assert.equal(client.received().toString("latin1"), OK_ANSWER);
  }
  assert.equal(r.edge.pushes.length, 3);
  for (const push of r.edge.pushes) {
    assert.equal(push.alpn, PUSH_ALPN);
    assert.equal(push.authorized, true);
  }
  const rids = await Promise.all(
    r.edge.pushes.map(
      async (push) => fieldValues(await push.head, "x-pandeck-relay-id")[0],
    ),
  );
  assert.equal(new Set(rids).size, 3);
});

test("R-conn: the edge gets git's head rebuilt: hop-by-hop and caller x-pandeck fields gone, exactly one fresh relay id, the framing field kept", async () => {
  const r = await rig();
  const secret = randomBytes(18).toString("base64url");
  const body = randomBytes(1000);
  const client = await connectRawClient(r.relay.port);
  client.socket.write(
    Buffer.concat([
      requestHead("POST", RECEIVE, [
        `Authorization: Basic ${secret}`,
        "Content-Type: application/x-git-receive-pack-request",
        "Connection: keep-alive",
        "Keep-Alive: timeout=5",
        "Proxy-Connection: keep-alive",
        "TE: trailers",
        "X-Pandeck-Relay-Id: 0123456789abcdef0123456789abcdef:1",
        "x-pandeck-other: caller",
        "Accept: */*",
        "Transfer-Encoding: chunked",
      ]),
      chunkedBody(body, [333]),
    ]),
  );
  await client.closed;
  assert.equal(client.received().toString("latin1"), OK_ANSWER);
  const head = await r.edge.pushes[0]!.head;
  const [line] = head.split("\r\n");
  assert.equal(line, `POST ${RECEIVE} HTTP/1.1`);
  for (const name of ["connection", "keep-alive", "proxy-connection", "te"])
    assert.deepEqual(fieldValues(head, name), [], name);
  assert.deepEqual(fieldValues(head, "x-pandeck-other"), []);
  const rids = fieldValues(head, "x-pandeck-relay-id");
  assert.equal(rids.length, 1);
  assert.match(rids[0]!, RELAY_RID);
  assert.deepEqual(fieldValues(head, "authorization"), [`Basic ${secret}`]);
  assert.deepEqual(fieldValues(head, "transfer-encoding"), ["chunked"]);
  assert.deepEqual(fieldValues(head, "host"), ["127.0.0.1"]);
  assert.deepEqual(fieldValues(head, "accept"), ["*/*"]);
  await until(() => r.pushRecords().length === 1);
  const record = r.pushRecords()[0]!;
  assert.equal(record.rid, rids[0]);
  assert.equal(record.outcome, "observed");
  assert.equal(record.status, 200);
  assert.equal(record.clientCredential, "other");
  assert.ok(!JSON.stringify(r.edge.records).includes(secret));
});

test("R-conn: 3 MiB irregular chunked and CL requests and a 2 MiB chunked answer pass byte for byte", async () => {
  const r = await rig();
  const answerData = randomBytes(2 * 1024 * 1024);
  const answer = Buffer.concat([
    Buffer.from(
      "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n",
    ),
    chunkedBody(answerData, [1, 70_000, 13, 8_192, 250_001]),
  ]);
  r.edge.state.onPush = (push) =>
    void (async () => {
      const head = await push.head;
      const length = /\r\ncontent-length: *(\d+)/i.exec(head);
      if (length) await push.bodyBytes(Number(length[1]));
      else await push.lastChunk;
      await writeRaceFree(push.socket, answer, 100_003);
      push.end();
    })();
  const data = randomBytes(3 * 1024 * 1024);
  const chunked = chunkedBody(data, [1, 4093, 65_536, 17, 300_000, 2], true);
  for (const [fields, body] of [
    [CHUNKED, chunked],
    [[`Content-Length: ${data.length}`], data],
  ] as const) {
    const client = await connectRawClient(r.relay.port);
    await writeRaceFree(
      client.socket,
      Buffer.concat([requestHead("POST", RECEIVE, fields), body]),
      77_777,
    );
    await client.closed;
    const push = r.edge.pushes.at(-1)!;
    assert.equal(sha(push.body()), sha(body));
    assert.equal(sha(client.received()), sha(answer));
    assert.ok(client.error === undefined, client.error?.code);
  }
  await until(() => r.pushRecords().length === 2);
  for (const [n, record] of r.pushRecords().entries()) {
    assert.equal(record.outcome, "observed");
    assert.equal(record.status, 200);
    assert.equal(record.path, "/github-git/receive-pack");
    assert.equal(record.requestBytes, n === 0 ? chunked.length : data.length);
    assert.equal(record.responseBytes, answer.length);
  }
});

// --- R-early: the edge's early answers, forwarded --------------------------

for (const early of [
  {
    name: "a CL 413",
    fields: [`Content-Length: ${64 * 1024 * 1024}`],
    answer:
      "HTTP/1.1 413 Payload Too Large\r\ncontent-type: text/plain\r\ncontent-length: 9\r\nconnection: close\r\n\r\ntoo large",
    status: 413,
  },
  {
    name: "a chunked 403",
    fields: CHUNKED,
    answer:
      "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n4\r\nnope\r\n0\r\n\r\n",
    status: 403,
  },
])
  test(`R-early: ${early.name} while git uploads reaches git byte for byte; git's bytes go on until the edge's FIN, and only then does git get one`, async () => {
    const r = await rig();
    let atAnswer = 0;
    r.edge.state.onPush = (push) =>
      void (async () => {
        await push.head;
        await push.bodyBytes(256 * 1024);
        push.send(early.answer);
        atAnswer = push.body().length;
        await sleep(300);
        push.end();
      })();
    const { client, upload } = await floodingPush(
      r.relay.port,
      requestHead("POST", RECEIVE, early.fields),
    );
    const push = await until(() => r.edge.pushes.length === 1).then(
      () => r.edge.pushes[0]!,
    );
    await until(() => client.endAt !== undefined);
    const bytes = Buffer.from(early.answer, "latin1");
    assert.deepEqual(client.received(), bytes);
    const wholeAt = client.receivedAt(bytes.length)!;
    assert.ok(wholeAt - push.lastWriteAt! <= 1_000, "whole within 1 s");
    assert.ok(client.endAt! >= push.endAt!, "git's FIN follows the edge's");
    assert.ok(push.body().length > atAnswer, "git's bytes went on");
    assert.ok(client.error === undefined, client.error?.code);
    await upload.stop();
    await client.closed;
    await push.closed;
    await until(() => r.pushRecords().length === 1);
    const record = r.pushRecords()[0]!;
    assert.equal(record.status, early.status);
    assert.equal(record.outcome, "observed");
    assert.equal(record.responseBytes, bytes.length);
  });

// --- R-local: relay-local answers ------------------------------------------

test("R-local: an unreachable edge is a local 502 while git uploads, drained 2 s, recorded with the connect error", async () => {
  const r = await rig();
  await r.edge.stop();
  const { client, upload } = await floodingPush(
    r.relay.port,
    requestHead("POST", RECEIVE, CHUNKED),
  );
  const answerBytes = await wholeAnswer(client);
  await assertDrain(client, answerBytes, "linger");
  assertLocalAnswer(
    client.received(),
    502,
    "the gateway could not be reached.",
  );
  await upload.stop();
  await client.closed;
  await r.edge.restart();
  await until(() => r.pushRecords().length === 1);
  const record = r.pushRecords()[0]!;
  assert.equal(record.status, 502);
  assert.equal(record.outcome, "failed");
  assert.equal(record.reason, "ECONNREFUSED");
  assert.equal(record.path, "/github-git/receive-pack");
  assert.equal(record.responseBytes, answerBytes);
  assert.ok(record.requestBytes > 0);
});

test("R-local: an edge without the push ALPN is a local 502 'too old', drained 2 s", async () => {
  const r = await rig({ alpn: false });
  const { client, upload } = await floodingPush(
    r.relay.port,
    requestHead("POST", RECEIVE, CHUNKED),
  );
  const length = await wholeAnswer(client);
  await assertDrain(client, length, "linger");
  assertLocalAnswer(
    client.received(),
    502,
    "the gateway is too old for git push.",
  );
  await upload.stop();
  await client.closed;
  assert.equal(r.edge.pushes.length, 0);
  await until(() => r.pushRecords().length === 1);
  const record = r.pushRecords()[0]!;
  assert.equal(record.status, 502);
  assert.equal(record.outcome, "failed");
  assert.equal(record.reason, "edge-unreachable");
  assert.equal(record.responseBytes, length);
});

test("R-local: git's terminal chunk 500 ms into the drain ends it within 100 ms", async () => {
  const r = await rig({ alpn: false });
  const { client, upload } = await floodingPush(
    r.relay.port,
    requestHead("POST", RECEIVE, CHUNKED),
  );
  const length = await wholeAnswer(client);
  const wholeAt = client.receivedAt(length)!;
  await sleep(500 - (performance.now() - wholeAt));
  await upload.stop(true);
  const lastAt = performance.now();
  const { endAt } = await assertDrain(client, length, "early");
  assert.ok(endAt - lastAt <= 100, `FIN ${Math.round(endAt - lastAt)} ms on`);
  assertLocalAnswer(
    client.received(),
    502,
    "the gateway is too old for git push.",
  );
  await client.closed;
  await until(() => r.pushRecords().length === 1);
  assert.ok(r.pushRecords()[0]!.requestBytes > 0);
});

for (const framing of [
  {
    name: "chunked",
    fields: CHUNKED,
    // A size line split across the head's read and the later bytes.
    prefix: "5;e=1\r\nhel",
    later: ["lo\r\n1", "\r\nx\r\n0\r", "\n\r\n"],
  },
  {
    name: "CL",
    fields: ["Content-Length: 10"],
    prefix: "hello",
    later: ["wor", "ld"],
  },
])
  test(`R-local: a ${framing.name} message's end is tracked from the bytes read with the head through the later ones`, async () => {
    const r = await rig({ alpn: false });
    const client = await connectRawClient(r.relay.port);
    client.socket.write(
      Buffer.concat([
        requestHead("POST", RECEIVE, framing.fields),
        Buffer.from(framing.prefix),
      ]),
    );
    const length = await wholeAnswer(client);
    await sleep(200);
    assert.equal(client.endAt, undefined, "still draining");
    for (const piece of framing.later.slice(0, -1)) {
      client.socket.write(piece);
      await sleep(50);
    }
    assert.equal(client.endAt, undefined, "still draining");
    client.socket.write(framing.later.at(-1)!);
    const lastAt = performance.now();
    const { endAt } = await assertDrain(client, length, "early");
    assert.ok(endAt - lastAt <= 100, `FIN ${Math.round(endAt - lastAt)} ms on`);
    await client.closed;
  });

test("R-local: an over-bound head is a local 400 while git keeps sending, drained 2 s", async () => {
  const r = await rig();
  const { client, upload } = await floodingPush(
    r.relay.port,
    requestHead("POST", RECEIVE, [`X-Big: ${"a".repeat(17 * 1024)}`]),
  );
  const length = await wholeAnswer(client);
  await assertDrain(client, length, "linger");
  assertLocalAnswer(
    client.received(),
    400,
    "This route serves git push to github.com only.",
  );
  await upload.stop();
  await client.closed;
  assert.equal(r.edge.pushes.length, 0);
  await until(() => r.pushRecords().length === 1);
  const record = r.pushRecords()[0]!;
  assert.equal(record.status, 400);
  assert.equal(record.outcome, "refused");
  assert.equal(record.reason, undefined);
  assert.equal(record.path, "/github-git/other");
  assert.equal(record.responseBytes, length);
});

test("R-local: a push as a model connection's second request is a local 421, drained 2 s", async () => {
  const r = await rig();
  const client = await connectRawClient(r.relay.port);
  client.socket.write(requestHead("GET", "/v1/models"));
  await until(() => client.received().includes("answer"));
  const first = client.received().length;
  client.socket.write(requestHead("POST", RECEIVE, CHUNKED));
  const upload = flood(client.socket);
  const length = await wholeAnswer(client, first);
  await assertDrain(client, length, "linger");
  const answer = client.received().subarray(first);
  assertLocalAnswer(
    answer,
    421,
    "push requests need their own connection; try again.",
  );
  await upload.stop();
  await client.closed;
  assert.equal(r.edge.pushes.length, 0);
  assert.deepEqual(
    r.edge.models.map((model) => model.url),
    ["/v1/models"],
  );
  await until(() => r.pushRecords().length === 1);
  const record = r.pushRecords()[0]!;
  assert.equal(record.status, 421);
  assert.equal(record.outcome, "refused");
  assert.equal(record.path, "/github-git/receive-pack");
  assert.equal(record.responseBytes, answer.length);
});

/** A whole chunked push message: the 421's request ends with it. */
const WHOLE_PUSH = Buffer.concat([
  requestHead("POST", RECEIVE, CHUNKED),
  Buffer.from("4\r\n0000\r\n0\r\n\r\n", "latin1"),
]);

for (const later of [
  {
    name: "a GET pipelined in the same write",
    bytes: requestHead("GET", "/v1/models?pipelined=1"),
    delayed: false,
  },
  {
    name: "a POST pipelined in the same write",
    bytes: Buffer.concat([
      requestHead("POST", "/v1/messages?pipelined=1", ["Content-Length: 17"]),
      randomBytes(17),
    ]),
    delayed: false,
  },
  {
    name: "a GET sent after the 421 arrived",
    bytes: requestHead("GET", "/v1/models?later=1"),
    delayed: true,
  },
]) {
  test(`R-local: after a model connection's 421, ${later.name} is drain: it never reaches the edge, and the 421 stays whole before the FIN`, async () => {
    const r = await rig();
    const client = await connectRawClient(r.relay.port);
    client.socket.write(requestHead("GET", "/v1/models"));
    await until(() => client.received().includes("answer"));
    const first = client.received().length;
    let sentLater = !later.delayed;
    if (later.delayed) {
      // In the turn the 421 is whole, before its FIN can end this side.
      const onData = (): void => {
        const answer = splitResponse(client.received().subarray(first));
        const length = Number(answer?.field("content-length") ?? Infinity);
        if (!answer || answer.body.length < length) return;
        client.socket.off("data", onData);
        client.socket.write(later.bytes);
        sentLater = true;
      };
      client.socket.on("data", onData);
    }
    client.socket.write(
      later.delayed ? WHOLE_PUSH : Buffer.concat([WHOLE_PUSH, later.bytes]),
    );
    const length = await wholeAnswer(client, first);
    await assertDrain(client, length, "early");
    assert.ok(sentLater);
    assertLocalAnswer(
      client.received().subarray(first),
      421,
      "push requests need their own connection; try again.",
    );
    await client.closed;
    // A request dispatched from those bytes reaches the edge at once.
    await sleep(300);
    assert.deepEqual(
      r.edge.models.map((model) => model.url),
      ["/v1/models"],
    );
    assert.equal(r.edge.pushes.length, 0);
    await until(() => r.pushRecords().length === 1);
    assert.equal(r.pushRecords()[0]!.status, 421);
  });
}

for (const interception of [true, false])
  test(`R-local: after a model connection's 421, a pipelined CONNECT opens no tunnel${interception ? "" : ", interception off"}`, async () => {
    const r = await rig({ relay: interception ? { interceptCa } : {} });
    let tunnels = 0;
    const target = net.createServer((socket) => {
      tunnels++;
      socket.destroy();
    });
    await new Promise<void>((resolve) =>
      target.listen(0, "127.0.0.1", () => resolve()),
    );
    cleanup.push(
      () => new Promise<void>((resolve) => target.close(() => resolve())),
    );
    const authority = `127.0.0.1:${(target.address() as net.AddressInfo).port}`;
    const client = await connectRawClient(r.relay.port);
    client.socket.write(requestHead("GET", "/v1/models"));
    await until(() => client.received().includes("answer"));
    const first = client.received().length;
    client.socket.write(
      Buffer.concat([
        WHOLE_PUSH,
        Buffer.from(
          `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`,
          "latin1",
        ),
      ]),
    );
    const length = await wholeAnswer(client, first);
    await assertDrain(client, length, "early");
    assertLocalAnswer(
      client.received().subarray(first),
      421,
      "push requests need their own connection; try again.",
    );
    await client.closed;
    await sleep(300);
    assert.equal(tunnels, 0);
  });

test("R-sniff: two model requests pipelined in one write are both answered", async () => {
  const r = await rig();
  const client = await connectRawClient(r.relay.port);
  client.socket.write(
    Buffer.concat([
      requestHead("GET", "/v1/models?n=1"),
      requestHead("GET", "/v1/models?n=2"),
    ]),
  );
  await until(
    () => client.received().toString("latin1").split("answer").length > 2,
  );
  assert.equal(client.endAt, undefined);
  assert.deepEqual(
    r.edge.models.map((model) => model.url),
    ["/v1/models?n=1", "/v1/models?n=2"],
  );
  client.socket.destroy();
});

test("R-local: a push with the observation queue full is the marked local 503, drained 2 s, counted as overflow", async () => {
  const r = await rig({
    relay: { observations: { capacity: 5, retryMs: 10, responseMs: 100 } },
  });
  r.edge.state.holdModels = true;
  const held = Array.from({ length: 4 }, (_, n) =>
    fetch(`${r.relay.url}/held/${n}`).catch(() => undefined),
  );
  await until(() => r.edge.models.length === 4);
  const { client, upload } = await floodingPush(
    r.relay.port,
    requestHead("POST", RECEIVE, CHUNKED),
  );
  const length = await wholeAnswer(client);
  await assertDrain(client, length, "linger");
  assertLocalAnswer(
    client.received(),
    503,
    "the relay is too busy to report this request; retry shortly.",
  );
  await upload.stop();
  await client.closed;
  assert.equal(r.edge.pushes.length, 0);
  for (const model of r.edge.models) model.res.end();
  await Promise.all(held);
  await until(() =>
    r.edge.records.some(
      (record) => "note" in record && record.note === "overflow",
    ),
  );
  assert.equal(r.pushRecords().length, 0);
});

test("R-local: a push head finished while the relay closes is the marked local 503 relay-closing, drained 2 s", async () => {
  const r = await rig({ relay: { drainMs: 10_000 } });
  r.edge.state.holdModels = true;
  const held = fetch(`${r.relay.url}/held`).catch(() => undefined);
  await until(() => r.edge.models.length === 1);
  const client = await connectRawClient(r.relay.port);
  client.socket.write(`POST ${RECEIVE} HTTP/1.1\r\n`);
  await sleep(50);
  const closing = r.relay.close();
  client.socket.write("Host: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n");
  const upload = flood(client.socket);
  const length = await wholeAnswer(client);
  await assertDrain(client, length, "linger");
  assertLocalAnswer(
    client.received(),
    503,
    "the relay is restarting; retry shortly.",
  );
  await upload.stop();
  await client.closed;
  r.edge.models[0]!.res.end();
  await held;
  await closing;
  await until(() => r.pushRecords().length === 1);
  const record = r.pushRecords()[0]!;
  assert.equal(record.status, 503);
  assert.equal(record.reason, "relay-closing");
  assert.equal(record.responseBytes, length);
  assert.equal(r.edge.pushes.length, 0);
});

// --- R-path: fixed shown paths ----------------------------------------------

test("R-path: pushes are recorded under the edge's fixed shown paths with the edge's status, and every relay reason is one the edge accepts", async () => {
  const r = await rig();
  r.edge.state.onPush = (push) =>
    void (async () => {
      const head = await push.head;
      if (head.startsWith("GET")) {
        push.send(
          "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
        );
        push.end();
      } else void answerAtEnd(push);
    })();
  for (const [method, path, body] of [
    ["GET", INFO, ""],
    ["POST", `${RECEIVE}`, "0000"],
    ["POST", "/github-git/o/r.git/git-upload-pack", "0000"],
    ["POST", "/github-git/o/r.git/git-upload-archive", "0000"],
  ] as const) {
    const client = await connectRawClient(r.relay.port);
    client.socket.write(
      Buffer.concat([
        requestHead(
          method,
          path,
          body ? [`Content-Length: ${body.length}`] : [],
        ),
        Buffer.from(body),
      ]),
    );
    await client.closed;
  }
  await until(() => r.pushRecords().length === 4);
  assert.deepEqual(
    r
      .pushRecords()
      .map((record) => [record.method, record.path, record.status]),
    [
      ["GET", "/github-git/info-refs", 401],
      ["POST", "/github-git/receive-pack", 200],
      ["POST", "/github-git/upload-pack", 200],
      ["POST", "/github-git/other", 200],
    ],
  );
  for (const record of r.pushRecords()) {
    assert.equal(record.outcome, "observed");
    assert.equal(record.host, "127.0.0.1");
    if (record.reason) assert.match(record.reason, EDGE_REASON);
  }
  assert.ok(!JSON.stringify(r.edge.records).includes("o/r"));
});

// --- R-sniff: the shared listener --------------------------------------------

test("R-sniff: the sniff decides a push or a model request from at most 17 bytes, byte by byte", () => {
  const decide = (line: string): "push" | "model" | undefined => {
    for (let n = 1; n <= line.length; n++) {
      const route = sniffPush(Buffer.from(line.slice(0, n), "latin1"));
      if (route) {
        assert.ok(n <= 17, `${line} decided at ${n}`);
        return route;
      }
    }
    return undefined;
  };
  for (const line of [`GET ${RECEIVE} HTTP/1.1`, `POST ${INFO} HTTP/1.1`])
    assert.equal(decide(line), "push", line);
  for (const line of [
    "GET /v1/models HTTP/1.1",
    "POST /v1/messages HTTP/1.1",
    "GET /github-gitx HTTP/1.1",
    "get /github-git/o/r HTTP/1.1",
    "PUT /github-git/o/r HTTP/1.1",
    "CONNECT 127.0.0.1:443 HTTP/1.1",
    "\u0016\u0003\u0001",
    "GET  /github-git/ HTTP/1.1",
  ])
    assert.equal(decide(line), "model", JSON.stringify(line));
  assert.equal(sniffPush(Buffer.from("POST /github-git")), undefined);
  assert.equal(sniffPush(Buffer.alloc(0)), undefined);
});

async function exchange(
  relay: RunningRelay,
  path: string,
  body?: Buffer,
  chunked = false,
): Promise<{ status: number; body: string; sha: string | undefined }> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      `${relay.url}${path}`,
      {
        method: body ? "POST" : "GET",
        headers: body && !chunked ? { "content-length": body.length } : {},
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            body: text,
            sha: res.headers["x-body-sha"] as string | undefined,
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (body && chunked) {
      for (let at = 0; at < body.length; at += 65_536)
        req.write(body.subarray(at, at + 65_536));
      req.end();
    } else req.end(body);
  });
}

test("R-sniff: model GET and 1 MiB CL and chunked POSTs reach the model path unchanged", async () => {
  const r = await rig();
  assert.deepEqual(await exchange(r.relay, "/v1/models"), {
    status: 201,
    body: "answer",
    sha: sha(Buffer.alloc(0)),
  });
  const body = randomBytes(1024 * 1024);
  for (const chunked of [false, true]) {
    const answer = await exchange(r.relay, "/v1/messages", body, chunked);
    assert.equal(answer.status, 201);
    assert.equal(answer.sha, sha(body));
  }
  assert.equal(r.edge.pushes.length, 0);
});

test("R-sniff: a keep-alive model pair on one connection is answered within 1 s each", async () => {
  const r = await rig();
  const client = await connectRawClient(r.relay.port);
  for (let n = 1; n <= 2; n++) {
    const sent = performance.now();
    client.socket.write(requestHead("GET", `/v1/models?n=${n}`));
    await until(
      () => client.received().toString("latin1").split("answer").length > n,
      1_000,
    );
    assert.ok(performance.now() - sent < 1_000);
  }
  assert.equal(client.endAt, undefined);
  assert.deepEqual(
    r.edge.models.map((model) => model.url),
    ["/v1/models?n=1", "/v1/models?n=2"],
  );
  client.socket.destroy();
});

test("R-sniff: CONNECT to an IP literal still opens the blind tunnel through the shared listener", async () => {
  const r = await rig({ relay: { interceptCa } });
  const socket = net.connect(r.relay.port, "127.0.0.1");
  socket.on("error", () => {});
  const target = `127.0.0.1:${r.edge.port}`;
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  let buffer = Buffer.alloc(0);
  await new Promise<void>((resolve) => {
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!buffer.includes(CRLF2)) return;
      socket.off("data", onData);
      socket.pause();
      resolve();
    };
    socket.on("data", onData);
  });
  assert.match(buffer.toString("latin1"), /^HTTP\/1\.1 200 /);
  const secure = tls.connect({
    socket,
    host: "127.0.0.1",
    ca: [tlsState.caCertPem],
    key: r.clientKeyPem,
    cert: r.clientCertPem,
    servername: "",
  });
  secure.on("error", () => {});
  await once(secure, "secureConnect");
  assert.equal(secure.authorized, true);
  const chunks: Buffer[] = [];
  secure.on("data", (chunk: Buffer) => chunks.push(chunk));
  secure.write(
    "GET /tunnelled HTTP/1.1\r\nHost: as-sent.example\r\nconnection: close\r\n\r\n",
  );
  await once(secure, "close");
  const answer = splitResponse(Buffer.concat(chunks));
  assert.equal(answer?.status, 201);
  assert.equal(answer?.body.toString(), "answer");
  assert.equal(r.edge.models.at(-1)!.url, "/tunnelled");
});

test("R-sniff: slow first lines, a byte each 100 ms, still route to the model path and to the tunnel", async () => {
  const r = await rig();
  for (const [bytes, expect] of [
    [requestHead("GET", "/v1/models"), "answer"],
    [
      Buffer.concat([
        requestHead("POST", RECEIVE, ["Content-Length: 4"]),
        Buffer.from("0000"),
      ]),
      "0000",
    ],
  ] as const) {
    const client = await connectRawClient(r.relay.port);
    for (let at = 0; at < 17; at++) {
      client.socket.write(bytes.subarray(at, at + 1));
      await sleep(100);
    }
    client.socket.write(bytes.subarray(17));
    await until(() => client.received().includes(expect));
    client.socket.destroy();
  }
  assert.equal(r.edge.models.length, 1);
  assert.equal(r.edge.pushes.length, 1);
});

test("R-sniff: an unfinished first line or push head closes unanswered at the head deadline", async () => {
  const r = await rig({ relay: { pushLimits: { headMs: 300 } } });
  for (const partial of ["POS", `POST ${RECEIVE} HTTP/1.1\r\nHost: x\r\n`]) {
    const client = await connectRawClient(r.relay.port);
    const sent = performance.now();
    client.socket.write(partial);
    await client.closed;
    const took = client.closeAt! - sent;
    assert.equal(client.received().length, 0);
    assert.ok(took >= 300 - STAMP_SLACK_MS && took < 1_500, `${took} ms`);
  }
  assert.equal(r.edge.pushes.length, 0);
});

test("R-sniff: close() closes idle handed-on keep-alive connections without an error", async () => {
  const r = await rig();
  const client = await connectRawClient(r.relay.port);
  client.socket.write(requestHead("GET", "/v1/models"));
  await until(() => client.received().includes("answer"));
  const started = performance.now();
  await r.relay.close();
  await client.closed;
  assert.ok(performance.now() - started < 2_000);
  assert.equal(client.error, undefined);
});

// --- D16: Node's tracking of handed-on model connections ---

test("R-sniff: close() closes an idle handed-on model connection at once, while a held model request still drains", async () => {
  const r = await rig({ relay: { drainMs: 3_000 } });
  const idle = await connectRawClient(r.relay.port);
  idle.socket.write(requestHead("GET", "/v1/models"));
  await until(() => idle.received().includes("answer"));
  r.edge.state.holdModels = true;
  const busy = await connectRawClient(r.relay.port);
  busy.socket.write(requestHead("GET", "/v1/models?held=1"));
  await until(() => r.edge.models.length === 2);
  const started = performance.now();
  const closing = r.relay.close();
  try {
    // The drain is still waiting for `busy`, so only Node's
    // `closeIdleConnections` can close `idle` this early.
    await until(() => idle.closeAt !== undefined, 1_000);
    assert.ok(idle.closeAt! - started < 1_000);
    assert.equal(busy.closeAt, undefined);
    assert.equal(idle.error, undefined);
  } finally {
    const held = r.edge.models[1]!.res;
    held.writeHead(201, { "content-length": "6" });
    held.end("answer");
    await closing;
  }
});

/** Timeouts as Node's defaults would have them, shortened for the test. */
const SHORT_TIMEOUTS = { headersTimeout: 300, connectionsCheckingInterval: 50 };

test("R-sniff: a handed-on model head that stalls is closed at headersTimeout, on a new and on a kept-alive connection", async () => {
  const r = await rig({
    relay: { modelTimeouts: { ...SHORT_TIMEOUTS, requestTimeout: 60_000 } },
  });
  for (const keptAlive of [false, true]) {
    const client = await connectRawClient(r.relay.port);
    let before = 0;
    if (keptAlive) {
      client.socket.write(requestHead("GET", "/v1/models"));
      await until(() => client.received().includes("answer"));
      before = client.received().length;
    }
    const sent = performance.now();
    client.socket.write("GET /v1/models?stalled=1 HTTP/1.1\r\nHost: x\r\n");
    await until(() => client.closeAt !== undefined, 2_000);
    const took = client.closeAt! - sent;
    assert.ok(took >= 300 - STAMP_SLACK_MS && took < 1_500, `${took} ms`);
    assert.equal(client.received().length, before);
  }
  assert.ok(r.edge.models.every((model) => !model.url.includes("stalled")));
});

test("R-sniff: a handed-on model request whose body stalls is closed at requestTimeout", async () => {
  const r = await rig({
    relay: { modelTimeouts: { ...SHORT_TIMEOUTS, requestTimeout: 900 } },
  });
  const client = await connectRawClient(r.relay.port);
  const sent = performance.now();
  client.socket.write(
    Buffer.concat([
      requestHead("POST", "/v1/messages", ["Content-Length: 100"]),
      randomBytes(3),
    ]),
  );
  await until(() => client.closeAt !== undefined, 3_000);
  const took = client.closeAt! - sent;
  // The head was whole at once: headersTimeout (300 ms) no longer applies.
  assert.ok(took >= 900 - STAMP_SLACK_MS && took < 2_500, `${took} ms`);
  assert.equal(client.received().length, 0);
});

/**
 * F041, D35: the model server's deadlines run from the accept. A sniff that
 * waits on the first bytes, or a connection silent before them, moves none.
 */
const ANCHOR_TIMEOUTS = {
  headersTimeout: 1_000,
  requestTimeout: 1_500,
  connectionsCheckingInterval: 50,
};

test("R-sniff: a connection that sends nothing closes at the model server's headersTimeout from the accept (F041, D35)", async () => {
  const r = await rig({ relay: { modelTimeouts: ANCHOR_TIMEOUTS } });
  const client = await connectRawClient(r.relay.port);
  const connected = performance.now();
  await until(() => client.closeAt !== undefined, 3_000);
  const took = client.closeAt! - connected;
  assert.ok(took >= 1_000 - STAMP_SLACK_MS && took < 1_000 + 250, `${took} ms`);
  assert.equal(client.received().length, 0);
});

// Each stalls its head or body after a delay: the sniff holding an open
// prefix ("GET /" could still be a push line), or a connection silent after
// connecting, then a decided model prefix or an undecided one.
const DELAYS = [
  { how: "the sniff held its first bytes 600 ms", first: "/", silentMs: 0 },
  {
    how: "silent 600 ms after connecting, decided",
    first: "/v",
    silentMs: 600,
  },
  {
    how: "silent 600 ms after connecting, undecided",
    first: "/",
    silentMs: 600,
  },
];

for (const { how, first, silentMs } of DELAYS) {
  test(`R-sniff: a model head closes at headersTimeout from the accept, not its first byte or the hand-on: ${how} (F041, D35)`, async () => {
    const r = await rig({ relay: { modelTimeouts: ANCHOR_TIMEOUTS } });
    const client = await connectRawClient(r.relay.port);
    const connected = performance.now();
    if (silentMs) await sleep(silentMs);
    client.socket.write(`GET ${first}`);
    await sleep(600 - silentMs || 1);
    client.socket.write(
      `${"/v1/models".slice(first.length)} HTTP/1.1\r\nHost: x\r\n`,
    );
    await until(() => client.closeAt !== undefined, 3_000);
    const took = client.closeAt! - connected;
    assert.ok(
      took >= 1_000 - STAMP_SLACK_MS && took < 1_000 + 50 + 250,
      `${took} ms`,
    );
    assert.equal(client.received().length, 0);
    assert.equal(r.edge.models.length, 0);
  });

  test(`R-sniff: a model body closes at requestTimeout from the accept: ${how} (F041, D35)`, async () => {
    const r = await rig({ relay: { modelTimeouts: ANCHOR_TIMEOUTS } });
    const client = await connectRawClient(r.relay.port);
    const connected = performance.now();
    if (silentMs) await sleep(silentMs);
    client.socket.write(`POST ${first}`);
    await sleep(600 - silentMs || 1);
    client.socket.write(
      Buffer.concat([
        Buffer.from(
          `${"/v1/messages".slice(first.length)} HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n`,
        ),
        randomBytes(3),
      ]),
    );
    await until(() => client.closeAt !== undefined, 3_500);
    const took = client.closeAt! - connected;
    assert.ok(
      took >= 1_500 - STAMP_SLACK_MS && took < 1_500 + 50 + 250,
      `${took} ms`,
    );
    assert.equal(client.received().length, 0);
  });
}

test("R-sniff: a kept-alive model connection with a partial next head closes at keepAliveTimeout plus its buffer from the finish (D22)", async () => {
  const r = await rig({
    relay: {
      modelTimeouts: {
        headersTimeout: 5_000,
        requestTimeout: 10_000,
        keepAliveTimeout: 500,
        connectionsCheckingInterval: 50,
      },
    },
  });
  const client = await connectRawClient(r.relay.port);
  client.socket.write(requestHead("GET", "/v1/models"));
  await until(() => client.received().includes("answer"));
  const answered = performance.now();
  await sleep(200);
  client.socket.write("GET /v1/models?next=1 HTTP/1.1\r\nHost: x\r\n");
  await until(() => client.closeAt !== undefined, 4_000);
  const took = client.closeAt! - answered;
  // Node's default buffer is 1000 ms: 1500 ms, not headersTimeout's 5 s.
  assert.ok(took >= 1_500 - 50 && took < 1_500 + 300, `${took} ms`);
});

test("R-sniff: pipelined model requests, three in one write and across the sniff, are all answered in order (D24)", async () => {
  const r = await rig();
  for (const split of [0, 3]) {
    const client = await connectRawClient(r.relay.port);
    const all = Buffer.concat([
      requestHead("GET", `/v1/models?p=${split}a`),
      requestHead("GET", `/v1/models?p=${split}b`),
      requestHead("GET", `/v1/models?p=${split}c`),
    ]);
    if (split) {
      client.socket.write(all.subarray(0, split));
      await sleep(50);
      client.socket.write(all.subarray(split));
    } else client.socket.write(all);
    await until(
      () =>
        (
          client
            .received()
            .toString("latin1")
            .match(/answer/g) ?? []
        ).length === 3,
    );
    client.socket.destroy();
  }
  // Node forwards a pipeline's requests at once; each is forwarded once.
  assert.deepEqual(
    r.edge.models.map((model) => model.url.replace(/^.*p=/, "")).sort(),
    ["0a", "0b", "0c", "3a", "3b", "3c"],
  );
});

test("R-sniff: a taken port fails startup and leaves nothing listening", async () => {
  const r = await rig();
  const taken = net.createServer();
  await new Promise<void>((resolve) =>
    taken.listen(0, "127.0.0.1", () => resolve()),
  );
  cleanup.push(
    () => new Promise<void>((resolve) => taken.close(() => resolve())),
  );
  const port = (taken.address() as net.AddressInfo).port;
  await assert.rejects(
    startRelay({
      ...r.options,
      port,
      socketPath: join(r.options.stateDir, "taken.sock"),
    }),
    { code: "EADDRINUSE" },
  );
  // The first relay still serves.
  assert.equal((await exchange(r.relay, "/v1/models")).status, 201);
});

// --- Task-1567 V6(2): an old relay's shown paths still tunnel upload-pack ----

test("V6(2) skew: with an old relay's shown paths, upload-pack info/refs and POST still tunnel byte for byte both ways, recorded under info-refs and other", async () => {
  legacyShownPaths.on = true;
  try {
    const r = await rig();
    const advertisement = Buffer.from(
      "001e# service=git-upload-pack\n0000" + "0000",
    );
    const result = Buffer.from("0008NAK\n");
    const answers: Buffer[] = [];
    r.edge.state.onPush = (push) =>
      void (async () => {
        const head = await push.head;
        const get = head.startsWith("GET");
        if (!get) await push.bodyBytes(4);
        const body = get ? advertisement : result;
        const answer = Buffer.concat([
          Buffer.from(
            `HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-${get ? "advertisement" : "result"}\r\ncontent-length: ${body.length}\r\nconnection: close\r\n\r\n`,
          ),
          body,
        ]);
        answers.push(answer);
        push.send(answer);
        push.end();
      })();
    const requests: [string, string, string][] = [
      ["GET", "/github-git/o/r.git/info/refs?service=git-upload-pack", ""],
      ["POST", "/github-git/o/r.git/git-upload-pack", "0000"],
    ];
    const received: Buffer[] = [];
    for (const [method, path, body] of requests) {
      const client = await connectRawClient(r.relay.port);
      client.socket.write(
        Buffer.concat([
          requestHead(
            method,
            path,
            body
              ? [
                  `Content-Length: ${body.length}`,
                  "Content-Type: application/x-git-upload-pack-request",
                ]
              : [],
          ),
          Buffer.from(body),
        ]),
      );
      await client.closed;
      received.push(client.received());
    }
    assert.equal(r.edge.pushes.length, 2);
    for (const [n, push] of r.edge.pushes.entries()) {
      const [method, path, body] = requests[n]!;
      assert.equal(push.alpn, PUSH_ALPN);
      assert.ok((await push.head).startsWith(`${method} ${path} HTTP/1.1\r\n`));
      assert.equal(push.body().toString(), body);
      assert.equal(sha(received[n]!), sha(answers[n]!), `${method} answer`);
    }
    await until(() => r.pushRecords().length === 2);
    assert.deepEqual(
      r
        .pushRecords()
        .map((record) => [record.method, record.path, record.status]),
      [
        ["GET", "/github-git/info-refs", 200],
        ["POST", "/github-git/other", 200],
      ],
    );
    assert.ok(!JSON.stringify(r.edge.records).includes("o/r"));
  } finally {
    legacyShownPaths.on = false;
  }
});

/** Real-socket lifecycle regressions for Task-1430 F007-F009. */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, test, vi } from "vitest";
import { decodeGatewayUiRequests } from "../../../shared/gatewayUi.ts";
import { createCompatUpstream } from "./compatUpstream.ts";
import {
  COMPAT_ERROR_BODY_DEADLINE_MS,
  COMPAT_ERROR_BODY_MAX,
  COMPAT_REDACTED,
  compatErrorNotice,
  createForwarder,
  type GatewayStats,
} from "./forward.ts";
import { GATEWAY_REFUSAL_MARKER } from "./refusals.ts";
import {
  issueLeafCertificate,
  loadOrCreateCa,
} from "../packageProxy/certificateAuthority.ts";
import {
  echoGrowth,
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "../test/credentialOracle.ts";
import { LeaseTable } from "./leases.ts";
import { MachinePool } from "./machinePool.ts";
import { createRequestLog } from "./requestLog.ts";

const CLIENT = { id: "c1", label: "devbox", userId: "u1" };
const PATH = "/compat/v1/chat/completions";
const open: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (open.length) await open.pop()!();
});

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push(() => new Promise((resolve) => server.close(resolve)));
  if (server instanceof http.Server)
    open.push(() => server.closeAllConnections());
  return (server.address() as net.AddressInfo).port;
}

async function rig(
  upstream: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const upstreamPort = await listen(http.createServer(upstream));
  const compat = createCompatUpstream();
  assert.ok(
    compat.set("a", `http://127.0.0.1:${upstreamPort}/v1`, "fixture-key"),
  );
  const leases = new LeaseTable();
  const lease = leases.grant(
    { profileId: "a", provider: "openai-compatible" },
    { kind: "engine", owner: { workerId: "w1", clientId: CLIENT.id } },
  );
  const lines: string[] = [];
  const requests = createRequestLog({ log: (line) => lines.push(line) });
  const stats: GatewayStats = {
    forwarded: 0,
    refused: 0,
    clientClosed: 0,
    upstreamErrors: 0,
  };
  const agent = new https.Agent();
  const httpAgent = new http.Agent({ keepAlive: true });
  open.push(
    () => agent.destroy(),
    () => httpAgent.destroy(),
  );
  const forwarder = createForwarder({
    leases,
    log: (line) => lines.push(line),
    agent,
    httpAgent,
    upstreams: {},
    compat,
    compatCa: undefined,
    stats,
    vault: {
      credentialFor: () => Promise.resolve({ ok: false, locked: true }),
      upstream401: () => {},
    },
    clientOf: () => CLIENT.id,
    requests: { log: requests, accountName: () => "Account a" },
  });
  const answers: http.ServerResponse[] = [];
  const port = await listen(
    http.createServer((req, res) => {
      answers.push(res);
      forwarder.handleRequest(req, res, CLIENT);
    }),
  );
  return {
    port,
    lease,
    compat,
    answers,
    lines,
    stats,
    requests,
    entries: () => requests.since(CLIENT.userId, undefined, 0, 500).records,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

for (const abort of [false, true])
  test(`a pipelined forwarder refusal ${abort ? "fails on queued abort" : "retains its reason on finish"}`, async () => {
    const r = await rig((req, res) => {
      req.resume();
      res.writeHead(200);
      res.end(abort ? Buffer.alloc(32 * 1024 * 1024, 0x61) : "ok");
    });
    const socket = net.connect(r.port, "127.0.0.1");
    open.push(() => socket.destroy());
    socket.on("error", () => {});
    let received = false;
    socket.on("data", () => {
      received = true;
      if (abort) socket.pause();
    });
    socket.write(
      `POST ${PATH} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${r.lease.token}\r\nContent-Length: 0\r\n\r\n` +
        "POST /nowhere HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n",
    );
    await vi.waitFor(() => assert.equal(r.answers.length, 2));
    if (abort) {
      await vi.waitFor(() => assert.equal(received, true));
      assert.equal(r.answers[0]!.writableFinished, false);
      assert.equal(r.answers[1]!.writableFinished, false);
      assert.equal(r.answers[1]!.socket, null);
      assert.equal(r.entries().length, 0);
      socket.destroy();
    }
    await vi.waitFor(() => assert.equal(r.entries().length, 2));
    const forwarded = r
      .entries()
      .find((e) => e.path === "/v1/chat/completions")!;
    const refused = r.entries().find((e) => e.path === "/nowhere")!;
    assert.deepEqual(
      [forwarded.status, forwarded.outcome, forwarded.reason],
      abort ? [200, "failed", "client-closed"] : [200, "forwarded", undefined],
    );
    assert.deepEqual(
      [refused.status, refused.outcome, refused.reason],
      abort
        ? [null, "failed", "client-closed"]
        : [400, "refused", "unknown-prefix"],
    );
    assert.equal(forwarded.account, "Account a");
    assert.equal(refused.account, undefined);
    await settle();
    assert.equal(r.entries().length, 2);
    assert.equal(r.lines.length, 2);
    assert.ok(r.lines.every((line) => !line.includes(r.lease.token)));
  });

test("a completed marked 503 refusal keeps its reason and account", async () => {
  const r = await rig(() => assert.fail("a refusal must not reach upstream"));
  r.compat.clear("a");
  await new Promise<void>((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port: r.port,
      path: PATH,
      method: "POST",
      agent: false,
      headers: { authorization: `Bearer ${r.lease.token}` },
    });
    request.on("error", reject);
    request.on("response", (response) => {
      response.resume();
      response.on("end", resolve);
    });
    request.end();
  });
  await vi.waitFor(() => assert.equal(r.entries().length, 1));
  assert.equal(r.answers[0]!.writableFinished, true);
  const [entry] = r.entries();
  assert.deepEqual(
    [entry!.status, entry!.outcome, entry!.reason, entry!.account],
    [503, "refused", "compat-unset", "Account a"],
  );
  assert.equal(r.lines.length, 1);
  assert.ok(r.lines[0]!.includes(`lease=${r.lease.leaseId}`));
});

test("a synchronous send setup error still records its finished internal-error reply", async () => {
  const r = await rig(() =>
    assert.fail("invalid setup must not reach upstream"),
  );
  vi.spyOn(r.compat, "current").mockReturnValue({
    ...r.compat.current("a")!,
    port: -1,
  });
  let status: number | undefined;
  await new Promise<void>((resolve, reject) => {
    const request = http.request({
      host: "127.0.0.1",
      port: r.port,
      path: PATH,
      method: "POST",
      agent: false,
      headers: { authorization: `Bearer ${r.lease.token}` },
    });
    request.on("error", reject);
    request.on("response", (response) => {
      status = response.statusCode;
      response.resume();
      response.on("end", resolve);
    });
    request.end();
  });
  assert.equal(status, 500);
  await vi.waitFor(() => assert.equal(r.entries().length, 1));
  const [entry] = r.entries();
  assert.deepEqual(
    [entry!.status, entry!.outcome, entry!.reason, entry!.account],
    [500, "failed", "internal-error", "Account a"],
  );
  assert.equal(r.lines.length, 1);
});

for (const abort of [false, true])
  test(`an early response ${abort ? "does not hide a later upload abort" : "waits for the full upload without delaying the reply"}`, async () => {
    let upstreamBytes = 0;
    const r = await rig((req, res) => {
      req.on("data", (chunk: Buffer) => {
        upstreamBytes += chunk.length;
        if (!res.headersSent)
          res.writeHead(200, { "content-length": 2 }).end("ok");
      });
    });
    const agent = new http.Agent({ keepAlive: true });
    open.push(() => agent.destroy());
    let socket: net.Socket | undefined;
    const request = http.request({
      host: "127.0.0.1",
      port: r.port,
      path: PATH,
      method: "POST",
      agent,
      headers: {
        authorization: `Bearer ${r.lease.token}`,
        "content-length": 100,
      },
    });
    request.on("socket", (value) => (socket = value));
    request.on("error", () => {});
    const reply = new Promise<void>((resolve) =>
      request.on("response", (response) => {
        assert.equal(response.statusCode, 200);
        response.resume();
        response.on("end", resolve);
      }),
    );
    request.write(Buffer.alloc(5, 0x61));
    await reply;
    assert.equal(upstreamBytes, 5);
    await settle();
    assert.equal(r.entries().length, 0);
    if (abort) socket!.destroy();
    else request.end(Buffer.alloc(95, 0x62));
    await vi.waitFor(() => assert.equal(r.entries().length, 1));
    if (!abort) await vi.waitFor(() => assert.equal(upstreamBytes, 100));
    const [entry] = r.entries();
    assert.deepEqual(
      [entry!.status, entry!.outcome, entry!.reason, entry!.requestBytes],
      abort
        ? [200, "failed", "client-closed", 5]
        : [200, "forwarded", undefined, 100],
    );
    assert.ok(entry!.durationMs >= 40);
    await settle();
    assert.equal(r.entries().length, 1);
    assert.equal(r.lines.length, 1);
  });

test("an upstream that closes its reader after an early reply settles the unfinished upload", async () => {
  const r = await rig((req, res) => {
    req.once("data", () => {
      res
        .writeHead(200, { "content-length": 2, connection: "close" })
        .end("ok");
    });
  });
  const agent = new http.Agent({ keepAlive: true });
  open.push(() => agent.destroy());
  const request = http.request({
    host: "127.0.0.1",
    port: r.port,
    path: PATH,
    method: "POST",
    agent,
    headers: {
      authorization: `Bearer ${r.lease.token}`,
      "content-length": 100,
    },
  });
  open.push(() => request.destroy());
  request.on("error", () => {});
  request.on("response", (response) => response.on("error", () => {}).resume());
  request.write(Buffer.alloc(5, 0x61));
  await vi.waitFor(() => assert.equal(r.entries().length, 1));
  const [entry] = r.entries();
  assert.deepEqual(
    [entry!.status, entry!.outcome, entry!.reason, entry!.requestBytes],
    [200, "failed", "upstream-truncated", 5],
  );
  await settle();
  assert.equal(r.entries().length, 1);
  assert.equal(r.lines.length, 1);
});

test("an upstream answer arriving inside the deferred client-close window is ignored", async () => {
  let reply: http.ServerResponse | undefined;
  const r = await rig((req, res) => {
    req.resume();
    reply = res;
  });
  const request = http.request({
    host: "127.0.0.1",
    port: r.port,
    path: PATH,
    method: "POST",
    agent: false,
    headers: { authorization: `Bearer ${r.lease.token}` },
  });
  request.on("error", () => {});
  request.end();
  await vi.waitFor(() => assert.ok(reply));
  r.answers[0]!.once("close", () => reply!.writeHead(200).end("late"));
  request.destroy();
  await vi.waitFor(() => assert.equal(r.entries().length, 1));
  const [entry] = r.entries();
  assert.deepEqual(
    [entry!.status, entry!.outcome, entry!.reason],
    [null, "failed", "client-closed"],
  );
  assert.equal(r.stats.forwarded, 0);
  await settle();
  assert.equal(r.entries().length, 1);
  assert.equal(r.lines.length, 1);
});

test.each([200, 204, 304])(
  "F005 forwarded %i preserves suppressed-body and GET-sized response counts",
  async (status) => {
    const r = await rig((req, res) => {
      req.resume();
      res.writeHead(status);
      res.end("answer");
    });
    let bytes = 0;
    await new Promise<void>((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: r.port,
          path: PATH,
          method: "POST",
          agent: false,
          headers: { authorization: `Bearer ${r.lease.token}` },
        },
        (response) => {
          assert.equal(response.statusCode, status);
          response.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
          });
          response.on("end", resolve);
          response.on("error", reject);
        },
      );
      request.on("error", reject);
      request.end("input");
    });
    await vi.waitFor(() => assert.equal(r.entries().length, 1));
    const [entry] = r.entries();
    assert.equal(bytes, status === 200 ? 6 : 0);
    assert.equal(entry!.responseBytes, bytes);
    assert.equal(entry!.requestBytes, 5);
    assert.equal(entry!.status, status);
    assert.equal(entry!.outcome, "forwarded");
    assert.equal(r.lines.length, 1);
  },
);

test("a backwards wall clock cannot poison a producer page or hide later requests", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(2_000);
  const r = await rig((req, res) => {
    req.resume();
    req.once("end", () => {
      clock.mockReturnValue(1_000);
      res.end("ok");
    });
  });
  for (let i = 0; i < 2; i++) {
    clock.mockReturnValue(2_000 + i * 1_000);
    await new Promise<void>((resolve, reject) => {
      const request = http.request({
        host: "127.0.0.1",
        port: r.port,
        path: PATH,
        method: "POST",
        agent: false,
        headers: { authorization: `Bearer ${r.lease.token}` },
      });
      request.on("error", reject);
      request.on("response", (response) => {
        response.resume();
        response.on("end", resolve);
      });
      request.end("input");
    });
  }
  clock.mockRestore();
  await vi.waitFor(() => assert.equal(r.entries().length, 2));
  const entries = r.entries();
  assert.deepEqual(
    entries.map((e) => e.at),
    [2_000, 3_000],
  );
  assert.ok(
    entries.every(
      (e) => Number.isSafeInteger(e.durationMs) && e.durationMs >= 0,
    ),
  );
  const page = decodeGatewayUiRequests({
    epoch: r.requests.epoch,
    requests: entries,
  });
  assert.ok(page);
  assert.equal(page.requests.length, 2);
  const later = r.requests.since(
    CLIENT.userId,
    page.epoch,
    page.requests[0]!.seq,
    500,
  );
  assert.equal(
    decodeGatewayUiRequests({ epoch: later.epoch, requests: later.records })!
      .requests.length,
    1,
  );
});

for (const abort of [false, true])
  test(`a fresh machine hold lasts through a pending upload, released at the record (${abort ? "abort" : "completion"})`, async () => {
    const ca = await loadOrCreateCa();
    const leaf = issueLeafCertificate(ca, "api.anthropic.com");
    let upstreamBytes = 0;
    const upstream = https.createServer(
      { key: leaf.keyPem, cert: leaf.certPem },
      (req, res) => {
        req.on("data", (chunk: Buffer) => {
          upstreamBytes += chunk.length;
          if (!res.headersSent)
            res.writeHead(200, { "content-length": 2 }).end("ok");
        });
      },
    );
    const upstreamPort = await listen(upstream);
    open.push(() => upstream.closeAllConnections());
    const leases = new LeaseTable();
    const pool = new MachinePool({
      leases,
      accountRoutingOf: () => new Map([["a", { priority: 0 }]]),
      profile: (id) =>
        id === "a"
          ? {
              id: "a",
              provider: "claude",
              name: "Fixture a",
              enabled: true,
              tokenFile: "/nonexistent/a.json",
            }
          : undefined,
      needsLogin: () => [],
    });
    /** The fake vault's account credential, a fixture. */
    const ACCOUNT_TOKEN = "fixture-account";
    const lines: string[] = [];
    const requests = createRequestLog({ log: (line) => lines.push(line) });
    // As production's: a kept-alive upstream connection.
    const agent = new https.Agent({ keepAlive: true });
    open.push(() => agent.destroy());
    const forwarder = createForwarder({
      leases,
      log: (line) => lines.push(line),
      agent,
      httpAgent: new http.Agent(),
      upstreams: {
        "api.anthropic.com": {
          connect: { host: "127.0.0.1", port: upstreamPort },
          ca: ca.certPem,
        },
      },
      compat: createCompatUpstream(),
      compatCa: undefined,
      stats: { forwarded: 0, refused: 0, clientClosed: 0, upstreamErrors: 0 },
      vault: {
        credentialFor: () =>
          Promise.resolve({
            ok: true,
            headers: { authorization: `Bearer ${ACCOUNT_TOKEN}` },
            token: ACCOUNT_TOKEN,
          }),
        upstream401: () => {},
      },
      clientOf: () => CLIENT.id,
      machine: { pool, userOf: () => CLIENT.userId },
      requests: { log: requests, accountName: () => "Account a" },
    });
    const port = await listen(
      http.createServer((req, res) =>
        forwarder.handleRequest(req, res, CLIENT),
      ),
    );
    const entries = () =>
      requests.since(CLIENT.userId, undefined, 0, 500).records;
    const machineLease = () =>
      leases.records().find((record) => record.kind === "machine");
    const clientAgent = new http.Agent({ keepAlive: true });
    open.push(() => clientAgent.destroy());
    let socket: net.Socket | undefined;
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: "/anthropic/api/oauth/validate",
      method: "POST",
      agent: clientAgent,
      headers: { "content-length": 100 },
    });
    request.on("socket", (value) => (socket = value));
    request.on("error", () => {});
    const reply = new Promise<void>((resolve) =>
      request.on("response", (response) => {
        assert.equal(response.statusCode, 200);
        response.resume();
        response.on("end", resolve);
      }),
    );
    request.write(Buffer.alloc(5, 0x61));
    await reply;
    assert.equal(upstreamBytes, 5);
    await settle();
    assert.equal(
      entries().length,
      0,
      `the record waits for the upload: ${JSON.stringify(entries())}`,
    );
    // A sweep now keeps the held lease: nothing pins it, the hold does.
    pool.sweep();
    const held = machineLease();
    assert.ok(held && held.revoked === undefined);
    if (abort) socket!.destroy();
    else request.end(Buffer.alloc(95, 0x62));
    await vi.waitFor(() => assert.equal(entries().length, 1));
    assert.equal(entries()[0]!.listed, true);
    assert.equal(
      leases.isLive(held.leaseId),
      true,
      "a zero count revokes nothing",
    );
    pool.sweep();
    assert.equal(leases.isLive(held.leaseId), false);
    assert.deepEqual(pool.records(), []);
  });

// V1b (Task-1610 D9, r2 R5): `/compat` non-2xx bodies are collected bounded,
// scrubbed of the key, or withheld for the notice. The upstream is a raw
// socket the test drives step by step; the deadline is a manual timer seam.

const SCRUB_KEY = "sk-SENTINEL-forward-0123456789";

interface UpstreamConnection {
  head: string;
  socket: net.Socket;
  closed: Promise<void>;
  received: () => number;
}

async function scrubRig(
  options: { kind?: "engine" | "server"; key?: string; keyless?: boolean } = {},
) {
  const connections: UpstreamConnection[] = [];
  const waiters: Array<(connection: UpstreamConnection) => void> = [];
  const upstream = net.createServer((socket) => {
    socket.on("error", () => {});
    let head = "";
    let bytes = 0;
    const closed = new Promise<void>((resolve) =>
      socket.once("close", () => resolve()),
    );
    const onData = (chunk: Buffer): void => {
      bytes += chunk.length;
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      socket.off("data", onData);
      const connection = {
        head: head.slice(0, end),
        socket,
        closed,
        received: () => bytes,
      };
      connections.push(connection);
      waiters.shift()?.(connection);
    };
    socket.on("data", onData);
  });
  const upstreamPort = await listen(upstream);
  open.push(() => {
    for (const c of connections) c.socket.destroy();
  });
  const compat = createCompatUpstream();
  assert.ok(
    compat.set(
      "a",
      `http://127.0.0.1:${upstreamPort}/v1`,
      options.keyless ? undefined : (options.key ?? SCRUB_KEY),
    ),
  );
  const leases = new LeaseTable();
  const lease = leases.grant(
    { profileId: "a", provider: "openai-compatible" },
    options.kind === "server"
      ? { kind: "server", owner: { serverBootId: "b1", clientId: CLIENT.id } }
      : { kind: "engine", owner: { workerId: "w1", clientId: CLIENT.id } },
  );
  const lines: string[] = [];
  const requests = createRequestLog({ log: (line) => lines.push(line) });
  const stats: GatewayStats = {
    forwarded: 0,
    refused: 0,
    clientClosed: 0,
    upstreamErrors: 0,
  };
  const agent = new https.Agent();
  const httpAgent = new http.Agent({ keepAlive: true });
  open.push(
    () => agent.destroy(),
    () => httpAgent.destroy(),
  );
  const timers: Array<{ ms: number; fire: () => void; cancelled: boolean }> =
    [];
  const forwarder = createForwarder({
    leases,
    log: (line) => lines.push(line),
    agent,
    httpAgent,
    upstreams: {},
    compat,
    compatCa: undefined,
    stats,
    vault: {
      credentialFor: () => Promise.resolve({ ok: false, locked: true }),
      upstream401: () => {},
    },
    clientOf: () => CLIENT.id,
    requests: { log: requests, accountName: () => "Account a" },
    setTimer: (ms, fire) => {
      const timer = { ms, fire, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  const answers: http.ServerResponse[] = [];
  const port = await listen(
    http.createServer((req, res) => {
      answers.push(res);
      forwarder.handleRequest(req, res, CLIENT);
    }),
  );
  /** A client request; resolves with the whole answer. */
  const call = (headers: Record<string, string> = {}) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: PATH,
      method: "POST",
      agent: false,
      headers: {
        authorization: `Bearer ${lease.token}`,
        "content-length": "0",
        "accept-encoding": "gzip, br",
        ...headers,
      },
    });
    const answer = new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      rawHeaders: string[];
      body: Buffer;
      firstChunkAt: number;
    }>((resolve, reject) => {
      request.on("error", reject);
      request.on("response", (response) => {
        const chunks: Buffer[] = [];
        let firstChunkAt = 0;
        response.on("data", (chunk: Buffer) => {
          firstChunkAt ||= Date.now();
          chunks.push(chunk);
        });
        response.on("end", () =>
          resolve({
            status: response.statusCode!,
            headers: response.headers,
            rawHeaders: response.rawHeaders,
            body: Buffer.concat(chunks),
            firstChunkAt,
          }),
        );
        response.on("error", reject);
      });
    });
    answer.catch(() => {});
    request.end();
    return { request, answer };
  };
  const nextConnection = (): Promise<UpstreamConnection> =>
    new Promise((resolve) => waiters.push(resolve));
  return {
    port,
    lease,
    lines,
    stats,
    timers,
    answers,
    call,
    nextConnection,
    entries: () => requests.since(CLIENT.userId, undefined, 0, 500).records,
  };
}

const NOTICE_401 = compatErrorNotice(401);

test("V1b (a): a non-2xx body that never ends is withheld at the deadline; the upstream is destroyed", async () => {
  const r = await scrubRig();
  const { answer } = r.call();
  const up = await r.nextConnection();
  assert.match(up.head, /^accept-encoding: identity$/im);
  assert.ok(up.head.includes(`authorization: Bearer ${SCRUB_KEY}`));
  up.socket.write(
    "HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n",
  );
  await vi.waitFor(() => assert.equal(r.timers.length, 1));
  assert.equal(r.timers[0]!.ms, COMPAT_ERROR_BODY_DEADLINE_MS);
  r.timers[0]!.fire();
  await up.closed;
  const got = await answer;
  assert.equal(got.status, 401);
  assert.equal(got.body.toString(), NOTICE_401);
  assert.ok(!got.body.toString().includes(GATEWAY_REFUSAL_MARKER));
  assert.equal(got.headers["content-length"], String(got.body.length));
  await vi.waitFor(() => assert.equal(r.entries().length, 1));
  await settle();
  const [entry] = r.entries();
  assert.deepEqual([entry!.status, entry!.outcome], [401, "forwarded"]);
  assert.equal(r.entries().length, 1);
  assert.ok(r.timers[0]!.cancelled, "every exit clears the timer");
});

test("V1b (b): a body past 64 KiB is cut at the cap; no more upstream bytes are read", async () => {
  const r = await scrubRig();
  const { answer } = r.call();
  const up = await r.nextConnection();
  up.socket.write(
    "HTTP/1.1 429 Too Many Requests\r\ntransfer-encoding: chunked\r\n\r\n",
  );
  const piece = Buffer.alloc(8 * 1024, 0x61);
  const chunk = Buffer.concat([
    Buffer.from(`${piece.length.toString(16)}\r\n`),
    piece,
    Buffer.from("\r\n"),
  ]);
  let sent = 0;
  let stopped = false;
  void up.closed.then(() => (stopped = true));
  // Drips well past the cap; the destroy must come as soon as it is crossed.
  while (!stopped && sent < 2 * 1024 * 1024) {
    if (!up.socket.write(chunk)) break;
    sent += piece.length;
    if (sent > COMPAT_ERROR_BODY_MAX + 4 * piece.length)
      await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await up.closed;
  const got = await answer;
  assert.equal(got.status, 429);
  assert.equal(got.body.toString(), compatErrorNotice(429));
  assert.ok(sent < 1024 * 1024, `stopped reading after ${sent} bytes`);
  assert.ok(r.timers[0]!.cancelled);
  await vi.waitFor(() => assert.equal(r.entries().length, 1));
  assert.deepEqual(
    [r.entries()[0]!.status, r.entries()[0]!.outcome],
    [429, "forwarded"],
  );
});

for (const [label, header] of [
  [
    "a declared Content-Length over 64 KiB",
    `content-length: ${COMPAT_ERROR_BODY_MAX + 1}`,
  ],
  ["Content-Encoding: gzip", "content-encoding: gzip\r\ncontent-length: 20"],
] as const)
  test(`V1b (c): ${label} is withheld at its headers`, async () => {
    const r = await scrubRig();
    const { answer } = r.call();
    const up = await r.nextConnection();
    up.socket.write(`HTTP/1.1 401 Unauthorized\r\n${header}\r\n\r\n`);
    await up.closed;
    const got = await answer;
    assert.equal(got.status, 401);
    assert.equal(got.body.toString(), NOTICE_401);
    assert.equal(got.headers["content-encoding"], undefined);
    assert.equal(r.timers.length, 0, "withheld before any timer");
    await vi.waitFor(() => assert.equal(r.entries().length, 1));
    assert.equal(r.entries()[0]!.outcome, "forwarded");
  });

test("V1b (d): a client that closes during collection cancels the upstream and the timer; nothing is written", async () => {
  const r = await scrubRig();
  const { request } = r.call();
  const up = await r.nextConnection();
  up.socket.write(
    "HTTP/1.1 500 Internal Server Error\r\ntransfer-encoding: chunked\r\n\r\n3\r\nabc\r\n",
  );
  await vi.waitFor(() => assert.equal(r.timers.length, 1));
  request.destroy();
  await up.closed;
  await vi.waitFor(() => assert.equal(r.entries().length, 1));
  await settle();
  assert.ok(r.timers[0]!.cancelled);
  assert.equal(r.answers[0]!.headersSent, false);
  const [entry] = r.entries();
  assert.deepEqual(
    [entry!.outcome, entry!.reason],
    ["failed", "client-closed"],
  );
  assert.equal(r.entries().length, 1);
  // A late timer finds nothing to do.
  r.timers[0]!.fire();
  await settle();
  assert.equal(r.entries().length, 1);
});

test("V1b (d'): an upstream that dies mid-body sends the notice with its status", async () => {
  const r = await scrubRig();
  const { answer } = r.call();
  const up = await r.nextConnection();
  up.socket.write(
    "HTTP/1.1 401 Unauthorized\r\ncontent-length: 50\r\n\r\npartial",
  );
  await vi.waitFor(() => assert.equal(r.timers.length, 1));
  up.socket.destroy();
  const got = await answer;
  assert.equal(got.status, 401);
  assert.equal(got.body.toString(), NOTICE_401);
  assert.ok(r.timers[0]!.cancelled);
});

test("V1b (e): a paused client gets the whole scrubbed answer; done waits for it once", async () => {
  const r = await scrubRig();
  // A raw client: a pipelined 2xx stream it never reads holds the second
  // (error) answer back in the server's queue.
  const socket = net.connect(r.port, "127.0.0.1");
  open.push(() => socket.destroy());
  socket.on("error", () => {});
  socket.pause();
  const ask = `POST ${PATH} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${r.lease.token}\r\nContent-Length: 0\r\n\r\n`;
  socket.write(ask);
  const first = await r.nextConnection();
  first.socket.write(
    "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n",
  );
  const big = Buffer.alloc(64 * 1024, 0x62);
  const frame = Buffer.concat([
    Buffer.from(`${big.length.toString(16)}\r\n`),
    big,
    Buffer.from("\r\n"),
  ]);
  for (let i = 0; i < 128; i++) first.socket.write(frame);
  first.socket.end("0\r\n\r\n");
  socket.write(ask);
  const second = await r.nextConnection();
  const echoed = `{"error":{"message":"bad key ${SCRUB_KEY}"}}`;
  second.socket.end(
    `HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: ${echoed.length}\r\n\r\n${echoed}`,
  );
  await second.closed;
  await settle();
  // The error answer is collected and handed over, but not yet flushed.
  assert.equal(r.answers.length, 2);
  assert.equal(r.answers[1]!.writableFinished, false);
  assert.equal(r.entries().filter((e) => e.status === 401).length, 0);
  let text = "";
  socket.on("data", (chunk: Buffer) => (text += chunk.toString("latin1")));
  socket.resume();
  await vi.waitFor(() =>
    assert.equal(r.entries().filter((e) => e.status === 401).length, 1),
  );
  await vi.waitFor(() => assert.ok(text.includes("[redacted]")));
  assert.ok(!text.includes(SCRUB_KEY));
  await settle();
  const errors = r.entries().filter((e) => e.status === 401);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.outcome, "forwarded");
});

test("V1b (f): a 2xx answer still streams, the deadline never armed; a key-bearing header is dropped", async () => {
  const r = await scrubRig();
  const { answer } = r.call();
  const up = await r.nextConnection();
  up.socket.write(
    `HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nx-echo: Bearer ${SCRUB_KEY}\r\ntransfer-encoding: chunked\r\n\r\n6\r\ndata:1\r\n`,
  );
  await vi.waitFor(() => assert.ok(r.answers[0]?.headersSent));
  const streamedAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 30));
  up.socket.end("6\r\ndata:2\r\n0\r\n\r\n");
  const got = await answer;
  assert.equal(got.status, 200);
  assert.equal(got.body.toString(), "data:1data:2");
  assert.ok(
    got.firstChunkAt <= streamedAt + 25,
    "the first chunk came before the end",
  );
  assert.equal(got.headers["x-echo"], undefined);
  assert.equal(r.timers.length, 0);
});

for (const key of [SCRUB_KEY, "none"])
  test(`V1b (g): a configured ${key === "none" ? "placeholder-valued" : "ordinary"} key is scrubbed`, async () => {
    const r = await scrubRig({ key });
    const { answer } = r.call();
    const up = await r.nextConnection();
    const body = `{"error":{"message":"Incorrect API key provided: ${key}. Again ${key}","type":"invalid_request_error","code":"invalid_api_key"}}`;
    up.socket.write(
      `HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\nx-request-id: abc\r\nx-echo: ${key}\r\nset-cookie: s=1\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
    );
    const got = await answer;
    assert.equal(got.status, 401);
    const text = got.body.toString();
    assert.ok(!text.includes(key));
    assert.equal(text, body.split(key).join(COMPAT_REDACTED));
    assert.equal(got.headers["content-length"], String(got.body.length));
    assert.equal(got.headers["x-echo"], undefined);
    assert.equal(got.headers["set-cookie"], undefined);
    assert.equal(got.headers["x-request-id"], "abc");
    assert.equal(got.headers["content-type"], "application/json");
    assert.ok(r.timers[0]!.cancelled);
    await vi.waitFor(() => assert.equal(r.entries().length, 1));
    for (const line of r.lines) assert.ok(!line.includes(key));
  });

test("compatible errors scrub derived forms, body fragments and projected headers", async () => {
  const key = syntheticEchoSecret("compatible error");
  const r = await scrubRig({ key });
  const { answer } = r.call();
  const up = await r.nextConnection();
  const forms = oracleForms({ accessToken: key });
  const piece = forms[1]!.slice(12, 28);
  const body = [...forms, piece].join("~");
  up.socket.end(
    `HTTP/1.1 422 Unprocessable Content\r\ncontent-type: text/plain\r\nx-echo: ${piece}\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
  );
  const got = await answer;
  assert.equal(got.status, 422);
  assert.equal(got.headers["x-echo"] === undefined, true);
  assert.ok(!hasEcho(got.body, key));
  assert.ok(
    got.body.toString() === [...forms, piece].map(() => "[redacted]").join("~"),
  );
  assert.equal(got.headers["content-length"], String(got.body.length));
});

test("a compatible error may grow up to the exact scrub bound", async () => {
  const key = "7";
  const r = await scrubRig({ key });
  const { answer } = r.call();
  const up = await r.nextConnection();
  const body = echoGrowth(COMPAT_ERROR_BODY_MAX);
  up.socket.end(
    `HTTP/1.1 401 Unauthorized\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
  );
  const got = await answer;
  assert.equal(got.status, 401);
  assert.equal(got.body.length, COMPAT_ERROR_BODY_MAX);
  assert.ok(!hasEcho(got.body, key));
});

test("compatible credential echo failures keep the status and notice, with an operator-only log reason", async () => {
  for (const [key, body] of [
    ["redact", "an unsafe redact echo"],
    ["7", echoGrowth(COMPAT_ERROR_BODY_MAX + 1)],
  ] as const) {
    const r = await scrubRig({ key });
    const { answer } = r.call();
    const up = await r.nextConnection();
    up.socket.end(
      `HTTP/1.1 401 Unauthorized\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
    );
    const got = await answer;
    assert.equal(got.status, 401);
    assert.ok(got.body.toString() === compatErrorNotice(401));
    assert.ok(!got.body.includes(GATEWAY_REFUSAL_MARKER));
    await vi.waitFor(() =>
      assert.ok(r.lines.some((line) => line.includes("credential_echo"))),
    );
    assert.equal(r.entries().at(-1)?.reason, undefined);
    if (key === "redact")
      assert.ok(!r.lines.some((line) => hasEcho(line, key)));
  }
});

test("V1b: a keyless account's error body streams as it came; the placeholder is no secret", async () => {
  const r = await scrubRig({ keyless: true });
  const { answer } = r.call();
  const up = await r.nextConnection();
  up.socket.write("HTTP/1.1 404 Not Found\r\ncontent-length: 4\r\n\r\nnone");
  const got = await answer;
  assert.equal(got.status, 404);
  assert.equal(got.body.toString(), "none");
  assert.equal(r.timers.length, 0);
});

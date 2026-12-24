/**
 * `PUT /mcp-transfer/<id>` (Task-1470 PR1 D3, AC3/AC4) on a real HTTP
 * server: every redemption refusal, the body's end seal, the single winner,
 * the done socket, a connection that dies before the body ends, and log
 * hygiene; and `GET /mcp-transfer/<id>` for a download address (Task-1714
 * AC4-AC7): the redemption matrix, a 20 MiB GET, the single winner, a client
 * gone mid-body, the output bound and the done socket. The listener here is
 * a minimal stand-in for milestone 2's: it
 * dispatches the prefix (and `checkContinue`) to the handler and dispatches
 * nothing more on a socket a transfer used; `handedTls` gives it the model
 * port's shape. Every value is fake; digests are computed from the `i % 251`
 * fixtures.
 */
import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  modelConnection,
  type ModelConnection,
} from "../gateway/clientListener.ts";
import { edgeTlsFor } from "../gateway/x509.ts";
import type { TransferCaller } from "./descriptor.ts";
import { createFileBudget } from "./host.ts";
import {
  DOWNLOAD_TEXT,
  MCP_TRANSFER_PREFIX,
  TRANSFER_TEXT,
  createMcpTransfers,
  heldByTransfer,
  type TransferRoute,
} from "./mcpTransfers.ts";
import {
  TRANSFER_UNKNOWN,
  createUploadStore,
  type TransferOwner,
} from "./uploads.ts";

const MIB = 1024 * 1024;
const fixture = (size: number, seed = 0) =>
  Uint8Array.from({ length: size }, (_, i) => (i + seed) % 251);
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const open: { close(): unknown }[] = [];
declare module "vitest" {
  interface TaskMeta {
    /** Fix2's positive response-queue witness, in bytes (JSON reporter). */
    queueWitness?: Record<string, number | boolean | string>;
  }
}

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

const RELAY_ROUTE: TransferRoute["listener"] = {
  path: "relay",
  userId: "user-1",
  clientId: "client-1",
};

async function setup(
  options: {
    listener?: TransferRoute["listener"];
    caller?: TransferCaller;
    exposed?: TransferRoute["exposed"];
    admits?: () => boolean;
    /**
     * The model port's shape: TLS sockets handed to an HTTP server that never
     * listens (`clientListener.ts`), where Bun 1.4.2 fires no request event
     * when the connection dies mid-body.
     */
    handedTls?: boolean;
    /** Runs on each transfer request before the handler, as a deadline would. */
    onTransfer?: (req: http.IncomingMessage) => void;
    /** A download GET's body bound (Task-1714); the default is 120 s. */
    outputMs?: number;
    /**
     * With `handedTls`, the model port's own connection timers
     * (`modelConnection`) with this idle bound (F005).
     */
    modelIdleMs?: number;
  } = {},
) {
  const fileBudget = createFileBudget();
  const store = createUploadStore({ fileBudget });
  const lines: string[] = [];
  let clock = 1_000_000;
  const admitted: number[] = [];
  const others: string[] = [];
  const transfers = createMcpTransfers({
    store: store.transfers,
    admits: options.admits ?? (() => true),
    log: (line) => lines.push(line),
    now: () => clock,
    ...(options.outputMs === undefined ? {} : { outputMs: options.outputMs }),
  });
  const responses: http.ServerResponse[] = [];
  /** The first transfer's queues, read right after each write (fix2). */
  const writeWitness = { writes: 0, response: 0, socket: 0 };
  /** Each transfer request's own socket, and whether its response was attached to it. */
  const requestSockets: net.Socket[] = [];
  const attachedAtDispatch: boolean[] = [];
  /** How many `timeout` events the transfer responses emitted (F005). */
  const responseTimeouts = { count: 0 };
  const connections = new WeakMap<net.Socket, ModelConnection>();
  const route: TransferRoute = {
    listener: options.listener ?? RELAY_ROUTE,
    exposed: options.exposed ?? (() => () => true),
  };
  const dispatch = (req: http.IncomingMessage, res: http.ServerResponse) => {
    // The listeners' rule (AC4, requester ruling M1): nothing more is
    // dispatched on a socket a transfer used. While the transfer is active a
    // pipelined request is not dispatched; closed with the transfer. Once it
    // is done, the socket is destroyed at once.
    if (heldByTransfer(req)) return;
    connections.get(req.socket)?.request(req, res);
    if (req.url?.startsWith(MCP_TRANSFER_PREFIX)) {
      res.on("timeout", () => (responseTimeouts.count += 1));
      options.onTransfer?.(req);
      if (responses.length === 0) {
        const write = res.write.bind(res) as (...args: unknown[]) => boolean;
        (res as { write: unknown }).write = (...args: unknown[]) => {
          const accepted = write(...args);
          writeWitness.writes += 1;
          writeWitness.response = Math.max(
            writeWitness.response,
            res.writableLength,
          );
          writeWitness.socket = Math.max(
            writeWitness.socket,
            req.socket.writableLength,
          );
          return accepted;
        };
      }
      responses.push(res);
      requestSockets.push(req.socket);
      attachedAtDispatch.push(res.socket === req.socket);
      return transfers.handle(req, res, route, {
        admitLongBody: () => admitted.push(1),
      });
    }
    others.push(req.url ?? "");
    res.end("other");
  };
  const server = http.createServer(dispatch);
  server.on("checkContinue", dispatch);
  const sockets = new Set<net.Socket>();
  let listener: net.Server = server;
  if (options.handedTls) {
    // As the model port sets them: Bun ignores them as options.
    server.keepAliveTimeout = 0;
    server.headersTimeout = 0;
    server.requestTimeout = 0;
    listener = tls.createServer(
      { key: TEST_TLS.serverKeyPem, cert: TEST_TLS.serverCertPem },
      (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        if (options.modelIdleMs !== undefined)
          connections.set(
            socket,
            modelConnection(socket, {
              headersMs: 5_000,
              requestMs: 60_000,
              idleMs: options.modelIdleMs,
            }),
          );
        server.emit("connection", socket);
      },
    );
  }
  await new Promise<void>((resolve) =>
    listener.listen(0, "127.0.0.1", resolve),
  );
  open.push({
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        for (const socket of sockets) socket.destroy();
        listener.close(() => resolve());
      }),
  });
  const port = (listener.address() as net.AddressInfo).port;
  const caller: TransferCaller = options.caller ?? {
    userId: "user-1",
    binding: { path: "relay", clientId: "client-1" },
    origin: `http://127.0.0.1:${port}`,
  };
  /** A delivered begin; each file's path, secret and metadata. */
  const begin = (files: Uint8Array[]) => {
    const outcome = transfers.begin(
      files.map((bytes, i) => ({
        fileName: `f${i}.bin`,
        size: bytes.byteLength,
        sha256: sha(bytes),
      })),
      caller,
    );
    if (!outcome.ok) throw new Error(outcome.message);
    outcome.delivered(true);
    return outcome.answer.files.map((file) => ({
      ...file,
      path: new URL(file.put.url).pathname,
      secret: /'(pgt_[^']+)'/.exec(file.put.command)![1]!,
    }));
  };
  const owner: TransferOwner = {
    userId: caller.userId,
    binding: caller.binding,
  };
  const claimAll = (files: ReturnType<typeof begin>) =>
    store.transfers.claim(
      owner,
      files.map((file) => ({
        ref: file.sourceUploadRef,
        fileName: file.fileName,
        size: file.size,
        sha256: file.sha256,
      })),
    );
  return {
    port,
    handedTls: options.handedTls ?? false,
    responseTimeouts,
    fileBudget,
    store,
    transfers,
    lines,
    admitted,
    others,
    begin,
    claimAll,
    responses,
    requestSockets,
    attachedAtDispatch,
    writeWitness,
    caller,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/** One PUT through `http.request`, as curl would send it. */
function put(
  port: number,
  path: string,
  body: Uint8Array,
  headers: Record<string, string> = {},
  method = "PUT",
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: { "content-length": String(body.byteLength), ...headers },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(Buffer.from(body));
  });
}

/** Raw bytes on one socket; everything read until it closes. */
function raw(
  port: number,
  parts: (string | Uint8Array)[],
  options: { endAfter?: boolean; holdMs?: number } = {},
): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", () => {});
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
    socket.on("connect", () => {
      for (const part of parts) socket.write(part);
      if (options.endAfter) socket.end();
      if (options.holdMs !== undefined)
        setTimeout(() => socket.destroy(), options.holdMs);
    });
  });
}

const head = (
  path: string,
  secret: string,
  length: number,
  extra: string[] = [],
) =>
  [
    `PUT ${path} HTTP/1.1`,
    "Host: 127.0.0.1",
    `Authorization: Bearer ${secret}`,
    `Content-Length: ${length}`,
    ...extra,
    "",
    "",
  ].join("\r\n");

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
};

/** A server certificate for the handed-TLS listener; fake, made per run. */
const TEST_TLS = edgeTlsFor(["127.0.0.1"], undefined);

/**
 * One raw connection to `s`, TLS over a TCP socket of its own on a handed-TLS
 * listener, so a test can also reset it; everything read is kept.
 */
async function dial(s: { port: number; handedTls: boolean }) {
  const tcp = net.connect(s.port, "127.0.0.1");
  tcp.on("error", () => {});
  const socket = s.handedTls
    ? tls.connect({
        socket: tcp,
        ca: TEST_TLS.caCertPem,
        checkServerIdentity: () => undefined,
      })
    : tcp;
  socket.on("error", () => {});
  await new Promise((resolve) =>
    socket.once(s.handedTls ? "secureConnect" : "connect", resolve),
  );
  let text = "";
  socket.on("data", (chunk: Buffer) => (text += chunk.toString("latin1")));
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve()),
  );
  return { socket, tcp, text: () => text, closed };
}

describe("an admitted PUT", () => {
  test("seals the stream at the body's end; the claim gets exactly the bytes", async () => {
    const s = await setup();
    const bytes = fixture(3 * MIB + 5);
    const [file] = s.begin([bytes]);
    const reply = await put(s.port, file!.path, bytes, {
      authorization: `Bearer ${file!.secret}`,
    });
    expect(reply).toMatchObject({
      status: 200,
      text: TRANSFER_TEXT.received,
    });
    expect(reply.headers.connection).toBe("close");
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(s.admitted).toHaveLength(1);
    const claimed = s.claimAll([file!]);
    if (!claimed.ok) throw new Error(claimed.message);
    const got = await claimed.upload.stagedBytes({
      stagedAttachmentId: file!.sourceUploadRef,
      size: bytes.byteLength,
      sha256: sha(bytes),
    });
    expect(got.byteLength).toBe(bytes.byteLength);
    expect(sha(got)).toBe(sha(bytes));
    claimed.outputSettled();
    claimed.upload.executionSettled();
    expect(s.fileBudget.reserved).toBe(0);
    expect(s.transfers.addresses).toBe(0);
    expect(s.store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
    // Only outcome codes: no address id, secret or ref in any line.
    expect(s.lines).toEqual(["mcp-transfer relay sealed"]);
  });

  test("a replay after success is refused and changes nothing", async () => {
    const s = await setup();
    const bytes = fixture(100);
    const files = s.begin([bytes, fixture(10, 4)]);
    const auth = { authorization: `Bearer ${files[0]!.secret}` };
    expect((await put(s.port, files[0]!.path, bytes, auth)).status).toBe(200);
    const replay = await put(s.port, files[0]!.path, bytes, auth);
    expect(replay).toMatchObject({ status: 404, text: TRANSFER_TEXT.invalid });
    expect(s.lines).toEqual([
      "mcp-transfer relay received",
      "mcp-transfer relay taken",
    ]);
    // The other stream is still writable and seals the upload.
    expect(
      (
        await put(s.port, files[1]!.path, fixture(10, 4), {
          authorization: `Bearer ${files[1]!.secret}`,
        })
      ).status,
    ).toBe(200);
    expect(s.claimAll(files).ok).toBe(true);
  });

  test("two concurrent takes: one winner, the loser refused untouched", async () => {
    const s = await setup();
    const bytes = fixture(64 * 1024);
    const [file] = s.begin([bytes]);
    const header = head(file!.path, file!.secret, bytes.byteLength);
    // Both heads arrive before either body.
    const first = raw(s.port, [header], { holdMs: 1_000 });
    const second = raw(s.port, [header], { holdMs: 1_000 });
    const answers = await Promise.all([first, second]);
    const refused = answers.filter((text) => text.startsWith("HTTP/1.1 404"));
    expect(refused).toHaveLength(1);
    expect(s.admitted).toHaveLength(1);
    expect(s.lines).toContain("mcp-transfer relay taken");
  });

  test("a pipelined second request on the transfer's socket is never dispatched", async () => {
    const s = await setup();
    const bytes = fixture(1000);
    const [file] = s.begin([bytes]);
    const text = await raw(s.port, [
      Buffer.concat([
        Buffer.from(head(file!.path, file!.secret, bytes.byteLength)),
        Buffer.from(bytes),
        Buffer.from("GET /next HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
      ]),
    ]);
    expect(text.startsWith("HTTP/1.1 200")).toBe(true);
    expect(text.match(/HTTP\/1\.1 /g)).toHaveLength(1);
    expect(s.others).toEqual([]);
    expect(s.claimAll([file!]).ok).toBe(true);
  });

  test("a request parsed after a refused transfer's reply finds the socket done and is destroyed at once", async () => {
    const s = await setup();
    const bytes = fixture(100);
    const [file] = s.begin([bytes]);
    const started = performance.now();
    // A wrong secret: refused unread; Node then dumps the body and parses the
    // pipelined GET after the reply finished, on a done socket.
    const text = await raw(s.port, [
      Buffer.concat([
        Buffer.from(
          head(file!.path, "pgt_" + "B".repeat(43), bytes.byteLength),
        ),
        Buffer.from(bytes),
        Buffer.from("GET /next HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
      ]),
    ]);
    expect(text.startsWith("HTTP/1.1 404")).toBe(true);
    expect(text.match(/HTTP\/1\.1 /g)).toHaveLength(1);
    expect(s.others).toEqual([]);
    // Closed by the done rule, before the refusal's 1 s grace ran out.
    expect(performance.now() - started).toBeLessThan(900);
    // The address was not burned by the refusal.
    expect(
      (
        await put(s.port, file!.path, bytes, {
          authorization: `Bearer ${file!.secret}`,
        })
      ).status,
    ).toBe(200);
  });

  test("Expect: 100-continue gets its continue only after admission", async () => {
    const s = await setup();
    const bytes = fixture(2 * MIB);
    const [file] = s.begin([bytes]);
    const reply = await put(s.port, file!.path, bytes, {
      authorization: `Bearer ${file!.secret}`,
      expect: "100-continue",
    });
    expect(reply.status).toBe(200);
    const refused = await raw(s.port, [
      head(file!.path, "pgt_" + "A".repeat(43), 50 * MIB, [
        "Expect: 100-continue",
      ]),
    ]);
    expect(refused).not.toContain("100 Continue");
    expect(refused.startsWith("HTTP/1.1 404")).toBe(true);
  });
});

describe("a body that does not complete", () => {
  test("a short body discards the whole upload", async () => {
    const s = await setup();
    const files = [fixture(1000), fixture(10, 2)];
    const [file] = s.begin(files);
    await raw(
      s.port,
      [
        head(file!.path, file!.secret, 1000),
        Buffer.from(files[0]!.subarray(0, 600)),
      ],
      { endAfter: true },
    );
    await until(() => s.fileBudget.reserved === 0);
    expect(s.fileBudget.reserved).toBe(0);
    expect(s.transfers.addresses).toBe(0);
    expect(s.lines).toEqual(["mcp-transfer relay aborted"]);
  });

  test("a digest off by one byte is refused and discards the upload", async () => {
    const s = await setup();
    const bytes = fixture(5000);
    const [file] = s.begin([bytes]);
    const changed = bytes.slice();
    changed[4999] = (changed[4999]! + 1) % 256;
    const reply = await put(s.port, file!.path, changed, {
      authorization: `Bearer ${file!.secret}`,
    });
    expect(reply).toMatchObject({ status: 422, text: TRANSFER_TEXT.mismatch });
    expect(s.fileBudget.reserved).toBe(0);
    expect(s.transfers.addresses).toBe(0);
  });
});

describe.each([
  ["a listening server", false],
  ["a handed-TLS server, the model port's shape", true],
])(
  "on %s, the connection's end against the body's end (F007)",
  (_, handedTls) => {
    const SIZE = 64 * 1024;
    const bytes = fixture(SIZE);
    type Dialed = Awaited<ReturnType<typeof dial>>;
    const sleep = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));

    /** One begun file and an open connection to send it on. */
    async function opened(options: Parameters<typeof setup>[0] = {}) {
      const s = await setup({ ...options, handedTls });
      const [file] = s.begin([bytes]);
      const header = Buffer.from(head(file!.path, file!.secret, SIZE));
      return { s, file: file!, header, conn: await dial(s) };
    }

    /**
     * An upload whose body never verifiably ended: within about a second it is
     * gone with its address and reservation, and its ref is unknown.
     */
    async function expectDiscarded(
      s: Awaited<ReturnType<typeof setup>>,
      file: ReturnType<Awaited<ReturnType<typeof setup>>["begin"]>[number],
    ) {
      await vi.waitFor(
        () => {
          expect(s.store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
          expect(s.fileBudget.reserved).toBe(0);
        },
        { timeout: 1_000, interval: 20 },
      );
      expect(s.transfers.addresses).toBe(0);
      expect(s.lines).toEqual(["mcp-transfer relay aborted"]);
      const claimed = s.claimAll([file]);
      expect(claimed.ok).toBe(false);
      if (!claimed.ok) expect(claimed.message).toBe(TRANSFER_UNKNOWN);
      const again = await dial(s);
      again.socket.write(head(file.path, file.secret, SIZE));
      await again.closed;
      expect(again.text()).toMatch(/^HTTP\/1\.1 404 /);
    }

    /** A sealed upload: attached, it gives exactly the verified bytes. */
    async function expectSealed(
      s: Awaited<ReturnType<typeof setup>>,
      file: ReturnType<Awaited<ReturnType<typeof setup>>["begin"]>[number],
      conn?: Dialed,
    ) {
      expect(s.lines).toEqual(["mcp-transfer relay sealed"]);
      const claimed = s.claimAll([file]);
      if (!claimed.ok) throw new Error(claimed.message);
      // A late end of the transfer's connection changes nothing once attached.
      conn?.socket.destroy();
      await conn?.closed;
      const got = await claimed.upload.stagedBytes({
        stagedAttachmentId: file.sourceUploadRef,
        size: SIZE,
        sha256: sha(bytes),
      });
      expect(sha(got)).toBe(sha(bytes));
      // Released only when both holds have settled.
      claimed.outputSettled();
      expect(s.fileBudget.reserved).toBeGreaterThan(0);
      claimed.upload.executionSettled();
      expect(s.fileBudget.reserved).toBe(0);
      expect(s.store.transfers.held).toEqual({ uploads: 0, scopes: 0 });
    }

    const deaths: [string, (c: Dialed) => void, number][] = [
      ["a client destroy mid-body", (c) => c.socket.destroy(), SIZE / 2],
      ["a client reset mid-body", (c) => c.tcp.resetAndDestroy(), SIZE / 2],
      [
        "a client destroy after the take, before any body byte",
        (c) => c.socket.destroy(),
        0,
      ],
    ];
    test.each(deaths)(
      "%s discards the upload at once",
      async (_name, die, sent) => {
        const { s, file, header, conn } = await opened();
        conn.socket.write(Buffer.concat([header, bytes.subarray(0, sent)]));
        await vi.waitFor(() => expect(s.admitted).toHaveLength(1));
        await sleep(50);
        expect(s.lines).toEqual([]);
        die(conn);
        await conn.closed;
        expect(conn.text()).toBe("");
        await expectDiscarded(s, file);
      },
    );

    test("the server ending the connection mid-body, as a deadline does, discards the upload at once", async () => {
      const { s, file, header, conn } = await opened({
        onTransfer: (req) => setTimeout(() => req.socket.destroy(), 150),
      });
      conn.socket.write(Buffer.concat([header, bytes.subarray(0, SIZE / 2)]));
      await conn.closed;
      expect(conn.text()).toBe("");
      await expectDiscarded(s, file);
    });

    test("a request pipelined after the body: answered and sealed, or unanswered and discarded", async () => {
      const { s, file, header, conn } = await opened();
      conn.socket.write(
        Buffer.concat([
          header,
          Buffer.from(bytes),
          Buffer.from("GET /next HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
        ]),
      );
      await conn.closed;
      expect(s.others).toEqual([]);
      // Bun 1.4.2's unlistened parser drops the connection without a reply.
      if (conn.text() === "") await expectDiscarded(s, file);
      else {
        expect(conn.text().match(/HTTP\/1\.1 \d{3}/g)).toEqual([
          "HTTP/1.1 200",
        ]);
        await expectSealed(s, file);
      }
    });

    test("a destroy after the reply, or the body in three writes, seals the verified bytes", async () => {
      const replied = (conn: Dialed) =>
        vi.waitFor(() => expect(conn.text()).toMatch(/^HTTP\/1\.1 200 /));
      const whole = await opened();
      whole.conn.socket.write(Buffer.concat([whole.header, bytes]));
      await replied(whole.conn);
      await expectSealed(whole.s, whole.file, whole.conn);

      const split = await opened();
      split.conn.socket.write(split.header);
      for (const [from, to] of [
        [0, SIZE / 4],
        [SIZE / 4, SIZE / 2],
        [SIZE / 2, SIZE],
      ] as const) {
        await sleep(20);
        split.conn.socket.write(bytes.subarray(from, to));
      }
      await replied(split.conn);
      await expectSealed(split.s, split.file, split.conn);
    });

    test.each([
      ["a half-close", (c: Dialed) => c.socket.end()],
      ["a destroy", (c: Dialed) => c.socket.destroy()],
    ])(
      "the whole body then %s at once: sealed whole or discarded, never sealed short",
      async (_name, end) => {
        const { s, file, header, conn } = await opened();
        conn.socket.write(Buffer.concat([header, bytes]), () => end(conn));
        await conn.closed;
        await vi.waitFor(() => expect(s.lines).toHaveLength(1));
        if (s.lines[0] === "mcp-transfer relay sealed")
          await expectSealed(s, file);
        else await expectDiscarded(s, file);
      },
    );
  },
);

describe("refusals before the take: nothing read, nothing consumed", () => {
  test.each([
    [
      "a query",
      (path: string, secret: string) =>
        put(s0.port, `${path}?x=1`, fixture(10), auth(secret)),
      400,
      "query",
    ],
    [
      "GET",
      (path: string, secret: string) =>
        put(s0.port, path, new Uint8Array(0), auth(secret), "GET"),
      405,
      "method",
    ],
    [
      "an Origin",
      (path: string, secret: string) =>
        put(s0.port, path, fixture(10), {
          ...auth(secret),
          origin: "https://x.test",
        }),
      403,
      "origin",
    ],
    [
      "no Authorization",
      (path: string) => put(s0.port, path, fixture(10)),
      401,
      "authorization",
    ],
    [
      "a Basic Authorization",
      (path: string, secret: string) =>
        put(s0.port, path, fixture(10), { authorization: `Basic ${secret}` }),
      401,
      "authorization",
    ],
    [
      "two Authorization headers",
      (path: string, secret: string) =>
        raw(s0.port, [
          head(path, secret, 10, [`Authorization: Bearer ${secret}`]),
        ]).then((text) => ({ status: Number(text.slice(9, 12)) })),
      401,
      "authorization",
    ],
    [
      "an unknown id",
      (_path: string, secret: string) =>
        put(
          s0.port,
          `${MCP_TRANSFER_PREFIX}${"0".repeat(32)}`,
          fixture(10),
          auth(secret),
        ),
      404,
      "unknown",
    ],
    [
      "a wrong secret",
      (path: string) =>
        put(s0.port, path, fixture(10), auth(`pgt_${"B".repeat(43)}`)),
      404,
      "secret",
    ],
    [
      "a length other than the declared size",
      (path: string, secret: string) =>
        put(s0.port, path, fixture(11), auth(secret)),
      400,
      "length",
    ],
    [
      "a chunked body",
      (path: string, secret: string) =>
        raw(s0.port, [
          [
            `PUT ${path} HTTP/1.1`,
            "Host: 127.0.0.1",
            `Authorization: Bearer ${secret}`,
            "Transfer-Encoding: chunked",
            "",
            "a",
            "0123456789",
            "0",
            "",
            "",
          ].join("\r\n"),
        ]).then((text) => ({ status: Number(text.slice(9, 12)) })),
      400,
      "length",
    ],
  ])("%s", async (_label, send, status, word) => {
    s0 = await setup();
    const bytes = fixture(10);
    const [file] = s0.begin([bytes]);
    const reply = await send(file!.path, file!.secret);
    expect(reply.status).toBe(status);
    expect(s0.lines).toEqual([`mcp-transfer relay ${word}`]);
    expect(s0.admitted).toEqual([]);
    // The address still stands: the right request then succeeds.
    expect(
      (await put(s0.port, file!.path, bytes, auth(file!.secret))).status,
    ).toBe(200);
    for (const line of s0.lines) {
      expect(line).not.toContain(file!.secret);
      expect(line).not.toContain(file!.path.slice(MCP_TRANSFER_PREFIX.length));
    }
  });

  test("an expired address is refused", async () => {
    const s = await setup();
    const bytes = fixture(10);
    const [file] = s.begin([bytes]);
    s.advance(120_001);
    const reply = await put(s.port, file!.path, bytes, auth(file!.secret));
    expect(reply).toMatchObject({ status: 404, text: TRANSFER_TEXT.invalid });
    expect(s.lines).toEqual(["mcp-transfer relay unknown"]);
  });

  test.each([
    [
      "another relay client",
      { path: "relay", userId: "user-1", clientId: "client-2" } as const,
    ],
    [
      "another user on the same client id",
      { path: "relay", userId: "user-2", clientId: "client-1" } as const,
    ],
    ["the page, for a relay address", { path: "direct" } as const],
  ])("%s is refused as a binding mismatch", async (_label, listener) => {
    const s = await setup({ listener });
    const bytes = fixture(10);
    const [file] = s.begin([bytes]);
    const reply = await put(s.port, file!.path, bytes, auth(file!.secret));
    expect(reply).toMatchObject({ status: 404, text: TRANSFER_TEXT.invalid });
    expect(s.lines).toEqual(
      ["mcp-transfer relay binding"].map((line) =>
        listener.path === "direct" ? "mcp-transfer direct binding" : line,
      ),
    );
    expect(s.fileBudget.reserved).toBeGreaterThan(0);
  });

  test("a relay listener is refused for a direct address; the page accepts it", async () => {
    const direct: TransferCaller = {
      userId: "user-1",
      binding: { path: "direct", grantId: "g1" },
      origin: "https://gateway.test",
    };
    let s = await setup({ caller: direct });
    let [file] = s.begin([fixture(10)]);
    let path = new URL(file!.put.url).pathname;
    expect(
      (await put(s.port, path, fixture(10), auth(file!.secret))).status,
    ).toBe(404);
    const seen: TransferOwner[] = [];
    s = await setup({
      caller: direct,
      listener: { path: "direct" },
      exposed: (owner) => {
        seen.push(owner);
        return () => true;
      },
    });
    [file] = s.begin([fixture(10)]);
    path = new URL(file!.put.url).pathname;
    expect(file!.put.url.startsWith("https://gateway.test/mcp-transfer/")).toBe(
      true,
    );
    expect(
      (await put(s.port, path, fixture(10), auth(file!.secret))).status,
    ).toBe(200);
    // The grant comes from the address record, not the request.
    expect(seen).toEqual([
      { userId: "user-1", binding: { path: "direct", grantId: "g1" } },
    ]);
  });

  test("an upload tool no longer admitted, or a caller gone, is refused as off", async () => {
    let admitted = true;
    const s = await setup({ admits: () => admitted });
    const bytes = fixture(10);
    const [file] = s.begin([bytes]);
    admitted = false;
    const reply = await put(s.port, file!.path, bytes, auth(file!.secret));
    expect(reply).toMatchObject({ status: 403, text: TRANSFER_TEXT.off });
    const gone = await setup({ exposed: () => undefined });
    const [other] = gone.begin([bytes]);
    expect(
      (await put(gone.port, other!.path, bytes, auth(other!.secret))).status,
    ).toBe(403);
    expect(gone.lines).toEqual(["mcp-transfer relay off"]);
  });
});

let s0: Awaited<ReturnType<typeof setup>>;
const auth = (secret: string) => ({ authorization: `Bearer ${secret}` });

/** The tool a download address names; the route checks its exposure. */
const ORIGIN_TOOL = "confluence_download_attachment";

/**
 * A download address over `bytes` (Task-1714 DL2), issued as the host does:
 * under a real permit reservation whose address hold the test counts.
 * Delivered (`ready`) unless `deliver` is false.
 */
function offered(
  s: Awaited<ReturnType<typeof setup>>,
  bytes: Uint8Array,
  deliver = true,
) {
  const reserve = s.fileBudget.reserve(2 * bytes.byteLength + 2 * MIB);
  if (!reserve) throw new Error("the permit is busy");
  let releases = 0;
  const offer = s.transfers.offerDownload({
    caller: { ...s.caller, origin: s.caller.origin! },
    originTool: ORIGIN_TOOL,
    bytes,
    release: () => {
      releases += 1;
      reserve();
    },
  });
  if (deliver) offer.delivered(true);
  const { url, command } = offer.answer.download;
  return {
    offer,
    url,
    path: new URL(url).pathname,
    secret: /'(pgt_[^']+)'/.exec(command)![1]!,
    releases: () => releases,
  };
}

const getHead = (path: string, secret: string, extra: string[] = []) =>
  [
    `GET ${path} HTTP/1.1`,
    "Host: 127.0.0.1",
    `Authorization: Bearer ${secret}`,
    ...extra,
    "",
    "",
  ].join("\r\n");

interface Got {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** One HTTP/1.1 reply as received on a raw socket. */
function parsed(text: string): Got {
  const end = text.indexOf("\r\n\r\n");
  const lines = text.slice(0, end).split("\r\n");
  return {
    status: Number(lines[0]!.slice(9, 12)),
    headers: Object.fromEntries(
      lines.slice(1).map((line) => {
        const colon = line.indexOf(":");
        return [
          line.slice(0, colon).toLowerCase(),
          line.slice(colon + 1).trim(),
        ];
      }),
    ),
    body: Buffer.from(text.slice(end + 4), "latin1"),
  };
}

/**
 * Whether `text` holds one whole reply: its head and `content-length` body
 * bytes. Every transfer reply carries a length.
 */
function whole(text: string): boolean {
  const end = text.indexOf("\r\n\r\n");
  if (end < 0) return false;
  const length = /\r\ncontent-length: *(\d+)/i.exec(text.slice(0, end));
  return length !== null && text.length - end - 4 >= Number(length[1]);
}

/**
 * Reads `conn` as curl does: until the reply is whole (or the server closes
 * it), then closes it. Bun 1.4.2 leaves a handed model-port socket open after
 * a `connection: close` reply that finished; curl closes it itself.
 */
async function received(conn: Awaited<ReturnType<typeof dial>>): Promise<Got> {
  let closed = false;
  void conn.closed.then(() => (closed = true));
  await vi.waitFor(() => expect(closed || whole(conn.text())).toBe(true), {
    timeout: 10_000,
    interval: 5,
  });
  conn.socket.destroy();
  await conn.closed;
  return parsed(conn.text());
}

/** One request head (and optional raw tail) on its own connection. */
async function send(
  s: Awaited<ReturnType<typeof setup>>,
  head: string,
  tail: Uint8Array = new Uint8Array(0),
): Promise<Got> {
  const conn = await dial(s);
  conn.socket.write(Buffer.concat([Buffer.from(head), tail]));
  return received(conn);
}

const DOWNLOAD_HEADERS = (size: number) => ({
  "content-type": "application/octet-stream",
  "content-length": String(size),
  "content-disposition": "attachment",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  connection: "close",
  "x-accel-buffering": "no",
});

/** No line names the address: neither its secret nor its id (AC7). */
function expectQuietLogs(
  s: Awaited<ReturnType<typeof setup>>,
  d: { path: string; secret: string },
) {
  const id = d.path.slice(MCP_TRANSFER_PREFIX.length);
  expect(id).toMatch(/^[0-9a-f]{32}$/);
  for (const line of s.lines) {
    expect(line).not.toContain("pgt_");
    expect(line).not.toContain(d.secret);
    expect(line).not.toContain(id);
  }
}

/** The first transfer's queued output: its response's and its socket's. */
function queuedOf(s: Awaited<ReturnType<typeof setup>>) {
  return {
    response: s.responses[0]?.writableLength ?? 0,
    socket: s.requestSockets[0]?.writableLength ?? 0,
  };
}

/**
 * A GET whose reader is paused before any byte: once its output is
 * backpressured, the transfer is certainly mid-body (loopback would
 * otherwise finish 20 MiB before a test could react). The writer paces on
 * the response and the socket (fix1 F001): Bun's handed TLS response
 * drains at once while the socket holds the piece, so either queue counts.
 */
async function stalledGet(
  s: Awaited<ReturnType<typeof setup>>,
  d: { path: string; secret: string },
) {
  const conn = await dial(s);
  conn.socket.pause();
  conn.socket.write(getHead(d.path, d.secret));
  await vi.waitFor(
    () => {
      const queued = queuedOf(s);
      expect(queued.response + queued.socket).toBeGreaterThan(0);
    },
    { timeout: 2_000, interval: 5 },
  );
  return conn;
}

describe.each([
  ["a listening server", false],
  ["a handed-TLS server, the model port's shape", true],
])("a download GET on %s (Task-1714)", (_, handedTls) => {
  test("20 MiB: exact bytes and headers, no body-timer extension, the hold ended once; a replay changes nothing", async () => {
    const s = await setup({ handedTls });
    const SIZE = 20 * MIB;
    const d = offered(s, fixture(SIZE, 3));
    expect(s.fileBudget.reserved).toBe(2 * SIZE + 2 * MIB);
    const got = await send(s, getHead(d.path, d.secret));
    expect(got.status).toBe(200);
    expect(got.headers).toMatchObject(DOWNLOAD_HEADERS(SIZE));
    expect(got.body.byteLength).toBe(SIZE);
    // The oracle: a digest of an independently built fixture.
    const expected = createHash("sha256");
    for (let i = 0; i < SIZE; i += MIB)
      expected.update(
        Uint8Array.from({ length: Math.min(MIB, SIZE - i) }, (_, j) => {
          return (i + j + 3) % 251;
        }),
      );
    expect(sha(got.body)).toBe(expected.digest("hex"));
    await vi.waitFor(() => expect(d.releases()).toBe(1), { timeout: 1_000 });
    expect(s.fileBudget.reserved).toBe(0);
    expect(s.transfers.addresses).toBe(0);
    // A GET is complete at arrival: it never extends a body timer (DL6).
    expect(s.admitted).toEqual([]);
    expect(s.lines).toEqual(["mcp-transfer relay served"]);
    const replay = await send(s, getHead(d.path, d.secret));
    expect(replay.status).toBe(404);
    expect(replay.body.toString()).toBe(DOWNLOAD_TEXT.invalid);
    expect(d.releases()).toBe(1);
    expectQuietLogs(s, d);
  });

  test("a GET before the answer's flush is refused unchanged; once delivered, it is served", async () => {
    const s = await setup({ handedTls });
    const bytes = fixture(1000);
    const d = offered(s, bytes, false);
    const early = await send(s, getHead(d.path, d.secret));
    expect(early.status).toBe(404);
    expect(early.body.toString()).toBe(DOWNLOAD_TEXT.invalid);
    expect(s.transfers.addresses).toBe(1);
    expect(d.releases()).toBe(0);
    d.offer.delivered(true);
    const got = await send(s, getHead(d.path, d.secret));
    expect(got.status).toBe(200);
    expect(sha(got.body)).toBe(sha(bytes));
    expect(s.lines).toEqual([
      "mcp-transfer relay pending",
      "mcp-transfer relay served",
    ]);
  });

  test("a replay during an active GET is refused; the winner and its hold are untouched and it completes", async () => {
    const s = await setup({ handedTls });
    const SIZE = 12 * MIB;
    const bytes = fixture(SIZE, 1);
    const d = offered(s, bytes);
    const winner = await stalledGet(s, d);
    const loser = await send(s, getHead(d.path, d.secret));
    expect(loser.status).toBe(404);
    expect(loser.body.toString()).toBe(DOWNLOAD_TEXT.invalid);
    expect(d.releases()).toBe(0);
    expect(s.fileBudget.reserved).toBe(2 * SIZE + 2 * MIB);
    expect(s.transfers.addresses).toBe(1);
    winner.socket.resume();
    const got = await received(winner);
    expect(got.status).toBe(200);
    expect(sha(got.body)).toBe(sha(bytes));
    await vi.waitFor(() => expect(d.releases()).toBe(1), { timeout: 1_000 });
    expect(s.lines).toEqual([
      "mcp-transfer relay taken",
      "mcp-transfer relay served",
    ]);
  });

  test("the GET's response is attached to the request's own socket, which then paces it (fix1)", async () => {
    const s = await setup({ handedTls });
    const bytes = fixture(4 * MIB, 4);
    const d = offered(s, bytes);
    const got = await send(s, getHead(d.path, d.secret));
    expect(sha(got.body)).toBe(sha(bytes));
    expect(s.attachedAtDispatch).toEqual([true]);
    await vi.waitFor(() => expect(d.releases()).toBe(1), { timeout: 1_000 });
    expect(s.lines).toEqual(["mcp-transfer relay served"]);
  });

  test("two GETs at once: one winner with intact bytes, the other refused", async () => {
    const s = await setup({ handedTls });
    const bytes = fixture(4 * MIB, 2);
    const d = offered(s, bytes);
    const [a, b] = await Promise.all([dial(s), dial(s)]);
    a!.socket.write(getHead(d.path, d.secret));
    b!.socket.write(getHead(d.path, d.secret));
    const replies = await Promise.all([received(a!), received(b!)]);
    const won = replies.filter((reply) => reply.status === 200);
    expect(won).toHaveLength(1);
    expect(sha(won[0]!.body)).toBe(sha(bytes));
    expect(replies.filter((reply) => reply.status === 404)).toHaveLength(1);
    await vi.waitFor(() => expect(d.releases()).toBe(1), { timeout: 1_000 });
    expect(s.fileBudget.reserved).toBe(0);
  });

  test.each([
    ["destroy", (c: Awaited<ReturnType<typeof dial>>) => c.socket.destroy()],
    ["reset", (c: Awaited<ReturnType<typeof dial>>) => c.tcp.resetAndDestroy()],
  ])(
    "a client %s mid-body ends the address and its hold at once; a later GET is refused",
    async (_name, die) => {
      const s = await setup({ handedTls });
      const SIZE = 20 * MIB;
      const d = offered(s, fixture(SIZE));
      const conn = await stalledGet(s, d);
      expect(d.releases()).toBe(0);
      const started = performance.now();
      die(conn);
      await vi.waitFor(() => expect(d.releases()).toBe(1), {
        timeout: 1_000,
        interval: 10,
      });
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(s.fileBudget.reserved).toBe(0);
      expect(s.transfers.addresses).toBe(0);
      expect(s.lines).toEqual(["mcp-transfer relay interrupted"]);
      expect((await send(s, getHead(d.path, d.secret))).status).toBe(404);
      expect(d.releases()).toBe(1);
    },
  );

  test("a stalled reader is cut at the output bound and the hold ended", async () => {
    const s = await setup({ handedTls, outputMs: 300 });
    const d = offered(s, fixture(20 * MIB));
    const conn = await dial(s);
    conn.socket.pause();
    const started = performance.now();
    conn.socket.write(getHead(d.path, d.secret));
    await vi.waitFor(() => expect(d.releases()).toBe(1), {
      timeout: 2_000,
      interval: 10,
    });
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(s.lines).toEqual(["mcp-transfer relay timeout"]);
    expect(s.transfers.addresses).toBe(0);
    expect(s.fileBudget.reserved).toBe(0);
    conn.socket.destroy();
  });

  if (handedTls)
    test("F005: with the model port's own timers, idle is off while the GET is open: no response timeout, and the existing output bound cuts the stalled reader", async () => {
      const IDLE = 200;
      const s = await setup({ handedTls, outputMs: 1_000, modelIdleMs: IDLE });
      const d = offered(s, fixture(20 * MIB));
      const conn = await dial(s);
      conn.socket.pause();
      const started = performance.now();
      conn.socket.write(getHead(d.path, d.secret));
      await vi.waitFor(() => expect(d.releases()).toBe(1), {
        timeout: 4_000,
        interval: 10,
      });
      const elapsed = performance.now() - started;
      // Long past the idle bound, only the writer's own bound cut it.
      expect(elapsed).toBeGreaterThanOrEqual(1_000 - 50);
      expect(elapsed).toBeLessThan(3_000);
      expect(s.responseTimeouts.count).toBe(0);
      expect(s.lines).toEqual(["mcp-transfer relay timeout"]);
      expect(s.transfers.addresses).toBe(0);
      expect(s.fileBudget.reserved).toBe(0);
      conn.socket.destroy();
    });

  test("a paused reader keeps the queued output bounded, then gets every byte", async ({
    annotate,
    task,
  }) => {
    const s = await setup({ handedTls });
    const SIZE = 20 * MIB;
    const bytes = fixture(SIZE, 5);
    const d = offered(s, bytes);
    const conn = await stalledGet(s, d);
    let queued = 0;
    let socketQueued = 0;
    let combined = 0;
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      const now = queuedOf(s);
      queued = Math.max(queued, now.response);
      socketQueued = Math.max(socketQueued, now.socket);
      combined = Math.max(combined, now.response + now.socket);
    }
    const witness = {
      runtime: process.versions.bun
        ? `bun ${process.versions.bun}`
        : `node ${process.version}`,
      shape: handedTls ? "handed-tls" : "listening",
      writes: s.writeWitness.writes,
      writeResponse: s.writeWitness.response,
      writeSocket: s.writeWitness.socket,
      pausedResponse: queued,
      pausedSocket: socketQueued,
      pausedCombined: combined,
    };
    task.meta.queueWitness = witness;
    await annotate(JSON.stringify(witness), "queue-witness");
    // Fix2's positive witness, with no runtime branch: the response's own
    // count right after a write, and the queues while paused.
    expect(s.writeWitness.response, JSON.stringify(witness)).toBeGreaterThan(0);
    expect(combined, JSON.stringify(witness)).toBeGreaterThan(0);
    expect(s.writeWitness.response).toBeLessThanOrEqual(4 * MIB);
    expect(s.writeWitness.socket).toBeLessThanOrEqual(4 * MIB);
    // At most one 3 MiB piece past the stream's own buffer (AC5), in the
    // response and in the socket (fix1 F001).
    expect(queued).toBeLessThanOrEqual(4 * MIB);
    expect(socketQueued).toBeLessThanOrEqual(4 * MIB);
    expect(d.releases()).toBe(0);
    conn.socket.resume();
    const got = await received(conn);
    expect(got.body.byteLength).toBe(SIZE);
    expect(sha(got.body)).toBe(sha(bytes));
    await vi.waitFor(() => expect(d.releases()).toBe(1), { timeout: 1_000 });
  });

  test("a request pipelined after the GET is never dispatched", async () => {
    const s = await setup({ handedTls });
    const bytes = fixture(1000);
    const d = offered(s, bytes);
    const conn = await dial(s);
    conn.socket.write(
      getHead(d.path, d.secret) +
        "GET /next HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
    );
    const got = await received(conn);
    // Give a dispatch of the pipelined request time to show.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(s.others).toEqual([]);
    expect(conn.text().match(/HTTP\/1\.1 \d{3}/g)).toEqual(["HTTP/1.1 200"]);
    expect(sha(got.body)).toBe(sha(bytes));
    await vi.waitFor(() => expect(d.releases()).toBe(1), { timeout: 1_000 });
  });
});

describe("download refusals before the take (Task-1714 AC4): nothing consumed", () => {
  const secretOf = (d: { secret: string }) => d.secret;
  test.each([
    [
      "a query",
      (d: Offered) => getHead(`${d.path}?x=1`, secretOf(d)),
      400,
      DOWNLOAD_TEXT.request,
      "query",
    ],
    [
      "an Origin",
      (d: Offered) => getHead(d.path, d.secret, ["Origin: https://x.test"]),
      403,
      DOWNLOAD_TEXT.request,
      "origin",
    ],
    [
      "no Authorization",
      (d: Offered) => `GET ${d.path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
      401,
      DOWNLOAD_TEXT.request,
      "authorization",
    ],
    [
      "a Basic Authorization",
      (d: Offered) =>
        `GET ${d.path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Basic ${d.secret}\r\n\r\n`,
      401,
      DOWNLOAD_TEXT.request,
      "authorization",
    ],
    [
      "two Authorization headers",
      (d: Offered) =>
        getHead(d.path, d.secret, [`Authorization: Bearer ${d.secret}`]),
      401,
      DOWNLOAD_TEXT.request,
      "authorization",
    ],
    [
      "an unknown id",
      (d: Offered) =>
        getHead(`${MCP_TRANSFER_PREFIX}${"0".repeat(32)}`, d.secret),
      404,
      DOWNLOAD_TEXT.invalid,
      "unknown",
    ],
    [
      "a wrong secret",
      (d: Offered) => getHead(d.path, `pgt_${"B".repeat(43)}`),
      404,
      DOWNLOAD_TEXT.invalid,
      "secret",
    ],
    [
      "a PUT on the download",
      (d: Offered) => head(d.path, d.secret, 0),
      405,
      DOWNLOAD_TEXT.method,
      "method",
    ],
    [
      "a GET with a body",
      (d: Offered) => getHead(d.path, d.secret, ["Content-Length: 1"]) + "x",
      400,
      DOWNLOAD_TEXT.request,
      "length",
    ],
    [
      "a chunked GET",
      (d: Offered) =>
        getHead(d.path, d.secret, ["Transfer-Encoding: chunked"]) +
        "1\r\nx\r\n0\r\n\r\n",
      400,
      DOWNLOAD_TEXT.request,
      "length",
    ],
  ])("%s", async (_label, request, status, text, word) => {
    const s = await setup();
    const bytes = fixture(1000, 7);
    const d = offered(s, bytes);
    const reply = await send(s, request(d));
    expect(reply.status).toBe(status);
    expect(reply.body.toString()).toBe(text);
    expect(reply.headers.connection).toBe("close");
    if (word === "method") expect(reply.headers.allow).toBe("GET");
    expect(s.lines).toEqual([`mcp-transfer relay ${word}`]);
    expect(s.admitted).toEqual([]);
    expect(d.releases()).toBe(0);
    expect(s.transfers.addresses).toBe(1);
    // The address still stands: the right GET then gets the bytes.
    const got = await send(s, getHead(d.path, d.secret));
    expect(got.status).toBe(200);
    expect(sha(got.body)).toBe(sha(bytes));
    expectQuietLogs(s, d);
  });

  test("a GET on an upload address is 405 allowing PUT; the upload still works", async () => {
    const s = await setup();
    const bytes = fixture(10);
    const [file] = s.begin([bytes]);
    const reply = await send(s, getHead(file!.path, file!.secret));
    expect(reply.status).toBe(405);
    expect(reply.headers.allow).toBe("PUT");
    expect(reply.body.toString()).toBe(TRANSFER_TEXT.method);
    expect(
      (await put(s.port, file!.path, bytes, auth(file!.secret))).status,
    ).toBe(200);
  });

  test.each([
    [
      "another relay client",
      { path: "relay", userId: "user-1", clientId: "client-2" } as const,
    ],
    [
      "another user on the same client id",
      { path: "relay", userId: "user-2", clientId: "client-1" } as const,
    ],
    ["the page, for a relay address", { path: "direct" } as const],
  ])(
    "%s is refused as a binding mismatch, the address held",
    async (_label, listener) => {
      const s = await setup({ listener });
      const d = offered(s, fixture(10));
      const reply = await send(s, getHead(d.path, d.secret));
      expect(reply.status).toBe(404);
      expect(reply.body.toString()).toBe(DOWNLOAD_TEXT.invalid);
      expect(s.lines).toEqual([`mcp-transfer ${listener.path} binding`]);
      expect(s.transfers.addresses).toBe(1);
      expect(d.releases()).toBe(0);
    },
  );

  test("the origin tool switched off, or its caller gone, is refused as off; switched back on, it is served", async () => {
    let on = false;
    const seen: TransferOwner[] = [];
    const s = await setup({
      exposed: (owner) => {
        seen.push(owner);
        return (name) => on && name === ORIGIN_TOOL;
      },
    });
    const bytes = fixture(100);
    const d = offered(s, bytes);
    const off = await send(s, getHead(d.path, d.secret));
    expect(off.status).toBe(403);
    expect(off.body.toString()).toBe(DOWNLOAD_TEXT.off);
    expect(s.transfers.addresses).toBe(1);
    on = true;
    expect((await send(s, getHead(d.path, d.secret))).status).toBe(200);
    // The owner comes from the address record, not the request.
    expect(seen).toEqual([
      { userId: "user-1", binding: { path: "relay", clientId: "client-1" } },
      { userId: "user-1", binding: { path: "relay", clientId: "client-1" } },
    ]);
    const gone = await setup({ exposed: () => undefined });
    const g = offered(gone, fixture(10));
    expect((await send(gone, getHead(g.path, g.secret))).status).toBe(403);
    expect(gone.lines).toEqual(["mcp-transfer relay off"]);
  });

  test("an address past its 120 s window is refused", async () => {
    const s = await setup();
    const d = offered(s, fixture(10));
    s.advance(120_001);
    const reply = await send(s, getHead(d.path, d.secret));
    expect(reply.status).toBe(404);
    expect(reply.body.toString()).toBe(DOWNLOAD_TEXT.invalid);
    expect(s.lines).toEqual(["mcp-transfer relay unknown"]);
  });
});

type Offered = ReturnType<typeof offered>;

/**
 * `PUT /mcp-transfer/<id>` (Task-1470 PR1 D3, AC3/AC4) on a real HTTP
 * server: every redemption refusal, the body's end seal, the single winner,
 * the done socket, a connection that dies before the body ends, and log
 * hygiene. The listener here is a minimal stand-in for milestone 2's: it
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
import { edgeTlsFor } from "../gateway/x509.ts";
import type { TransferCaller } from "./descriptor.ts";
import { createFileBudget } from "./host.ts";
import {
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
  });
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
    if (req.url?.startsWith(MCP_TRANSFER_PREFIX)) {
      options.onTransfer?.(req);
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
    fileBudget,
    store,
    transfers,
    lines,
    admitted,
    others,
    begin,
    claimAll,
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

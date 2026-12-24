/**
 * The page listener's request bounds (Task-1470 U8, D11, AC10) and its
 * `/mcp-transfer/` dispatch (D2, AC4) on real clocks, over the real page
 * server with the real edge tools behind a fake grant port: headers within
 * the header bound, then each message's body within the body bound, an
 * early reply to an unfinished body closing the socket, direct `/mcp`'s
 * readable 413, only an admitted upload lifted to the backstop, socket
 * inactivity unchanged, and a request pipelined after an upload not
 * dispatched; closed with the transfer. Bounds are injected short; one case
 * runs the default 5 s body bound. Every value is fake; digests are computed
 * from the `i % 251` fixtures.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterEach, beforeAll, test, vi } from "vitest";
import { edgeTlsFor } from "../gateway/x509.ts";
import { encodeAtlassianCredential } from "../gatewayTools/atlassian.ts";
import type { McpFileSpec } from "../gatewayTools/descriptor.ts";
import {
  fixtureBytes,
  fixtureFileTool,
} from "../gatewayTools/fileFixtureTool.ts";
import { createFileBudget, createToolHost } from "../gatewayTools/host.ts";
import { createEdgeTools, type EdgeToolSet } from "../gatewayTools/index.ts";
import { createMcpHandler } from "../gatewayTools/mcp.ts";
import {
  closeRefusedTransfer,
  createMcpTransfers,
  heldByTransfer,
} from "../gatewayTools/mcpTransfers.ts";
import { createUploadStore } from "../gatewayTools/uploads.ts";
import {
  assertClosingExpectationRefusal,
  assertTransferExpectationGuard,
} from "../test/expectationRefusal.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  PUBLIC_ORIGIN,
  startFakeIssuer,
  type FakeIssuer,
} from "../test/gatewayUiIssuer.ts";
import type { GatewayWebAccounts } from "./accounts.ts";
import type { GatewayWebClients } from "./clients.ts";
import type { GatewayWebIntegrations } from "./integrations.ts";
import type { GatewayWebMcp } from "./mcpOAuth.ts";
import { startGatewayWeb } from "./server.ts";

const edgeTls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const TOKEN = "fake-access-token-1470";
const GRANT = { userId: "u1", grantId: "g1" };
/** Begin and one upload tool: what admits an upload address (D3 step 5). */
const EXPOSED = new Set(["gateway_upload_begin", "jira_mutate_issue"]);
const SHORT = { headers: 400, body: 400, request: 2_500, check: 100 };
const IDLE_MS = 1_500;

let issuer: FakeIssuer;
let distDir: string;
const open: { close(): Promise<void> | void }[] = [];

beforeAll(async () => {
  issuer = await startFakeIssuer({ now: () => Date.now() });
  distDir = mkdtempSync(join(tmpdir(), "gateway-dist-"));
  writeFileSync(
    join(distDir, "gateway.html"),
    "<!doctype html><title>g</title>",
  );
});

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

const fixture = (size: number) =>
  Buffer.from(Uint8Array.from({ length: size }, (_, i) => i % 251));
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * The page with `/mcp` on: the fake port authenticates `TOKEN` as `GRANT`
 * and hands `/mcp` and `/mcp-transfer/` to the real edge tools, as
 * `gatewayEdge.ts` does through the listener. `/mcp` with `x-test-slow`
 * answers after `slowMs` without reading the request instead.
 */
async function startPage(
  bounds: typeof SHORT | "default" = SHORT,
  options: {
    live?: () => boolean;
    /** Tools composed in the test (Task-1714), else the real edge tools. */
    tools?: (log: (line: string) => void) => PageTools;
    exposed?: ReadonlySet<string>;
    /** The fixture credential, for a file tool behind `/mcp`. */
    credential?: string;
    idleMs?: number;
  } = {},
) {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const tools: PageTools = options.tools?.(log) ?? createEdgeTools({ log });
  let served = 0;
  let transferred = 0;
  let admitted = 0;
  const exposedNames = options.exposed ?? EXPOSED;
  const exposed = (name: string) => exposedNames.has(name);
  const port: GatewayWebMcp = {
    scopes: () => [],
    create: () => "limit_reached",
    refresh: () => undefined,
    authenticate: (token) => (token === TOKEN ? GRANT : undefined),
    serve: (req: IncomingMessage, res: ServerResponse, grant) => {
      served += 1;
      const slow = req.headers["x-test-slow"];
      if (slow !== undefined) {
        setTimeout(() => res.end("slow answer"), Number(slow)).unref();
        return;
      }
      tools.handleMcp(req, res, {
        clientId: `grant ${grant.grantId}`,
        transferCaller: {
          userId: grant.userId,
          binding: { path: "direct", grantId: grant.grantId },
          origin: PUBLIC_ORIGIN,
        },
        exposed,
        credential: () =>
          Promise.resolve(
            options.credential === undefined
              ? { ok: false, absent: true }
              : { ok: true, credential: options.credential },
          ),
      });
    },
    transfer: (req, res, timing) => {
      transferred += 1;
      tools.handleTransfer(
        req,
        res,
        {
          listener: { path: "direct" },
          exposed: (owner) =>
            owner.binding.path === "direct" &&
            owner.binding.grantId === GRANT.grantId &&
            (options.live?.() ?? true)
              ? exposed
              : undefined,
        },
        {
          admitLongBody: () => {
            admitted += 1;
            timing.admitLongBody();
          },
        },
      );
    },
    heldByTransfer: (req) => tools.heldByTransfer(req),
    closeRefusedTransfer: (req, res) => tools.closeRefusedTransfer(req, res),
    list: () => [],
    setScopes: () => false,
    revoke: () => false,
  };
  const web = await startGatewayWeb({
    config: {
      port: 0,
      publicOrigin: PUBLIC_ORIGIN,
      certPem: edgeTls.serverCertPem,
      keyPem: edgeTls.serverKeyPem,
      distDir,
      oidc: {
        issuer: issuer.url,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_PW,
      },
      allow: { emailDomains: ["example.org"], emails: [], claims: {} },
      mcpOAuth: true,
    },
    users: {
      signIn: () => ({ userId: "u1", outcome: "existing" }),
      user: (id) => ({ id, label: "u", email: "u@example.org" }),
    },
    accounts: {} as GatewayWebAccounts,
    integrations: {} as GatewayWebIntegrations,
    clients: {} as GatewayWebClients,
    requests: { since: () => ({ epoch: "", requests: [] }) },
    mcp: port,
    log: (line) => lines.push(line),
    oidcTestOptions: { allowInsecureRequests: true },
    testIdleMs: { idle: options.idleMs ?? IDLE_MS, integration: 30_000 },
    ...(bounds === "default" ? {} : { testRequestMs: bounds }),
  });
  open.push(web);
  return {
    port: web.port,
    lines,
    served: () => served,
    transferred: () => transferred,
    /** `admitLongBody` calls: an admitted upload's, never a GET's. */
    admitted: () => admitted,
  };
}

/** What the page's port needs of the edge tools. */
type PageTools = Pick<
  EdgeToolSet,
  "handleMcp" | "handleTransfer" | "heldByTransfer" | "closeRefusedTransfer"
>;

/** One raw TLS connection: what it received, and when it closed. */
interface Raw {
  socket: tls.TLSSocket;
  started: number;
  received(): string;
  /** Milliseconds from connect to close. */
  closed: Promise<number>;
  /** Resolves once `pattern` has been received. */
  until(pattern: RegExp): Promise<string>;
}

async function connect(port: number): Promise<Raw> {
  const socket = tls.connect({
    host: "127.0.0.1",
    port,
    ca: edgeTls.caCertPem,
    servername: "localhost",
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  socket.on("error", () => {});
  const started = performance.now();
  let text = "";
  const waiters: (() => void)[] = [];
  socket.on("data", (chunk: Buffer) => {
    text += chunk.toString("latin1");
    for (const wake of waiters.splice(0)) wake();
  });
  const closed = new Promise<number>((resolve) =>
    socket.once("close", () => {
      resolve(performance.now() - started);
      for (const wake of waiters.splice(0)) wake();
    }),
  );
  open.push({ close: () => void socket.destroy() });
  return {
    socket,
    started,
    received: () => text,
    closed,
    until: (pattern) =>
      new Promise<string>((resolve, reject) => {
        const check = () => {
          if (pattern.test(text)) return resolve(text);
          if (socket.destroyed)
            return reject(new Error(`closed before ${pattern}: ${text}`));
          waiters.push(check);
        };
        check();
      }),
  };
}

const head = (lines: string[]) => `${lines.join("\r\n")}\r\n\r\n`;
const statusLines = (text: string) => text.match(/^HTTP\/1\.1 \d{3}/gm) ?? [];

/** A `tools/call` of `gateway_upload_begin` over the page's `/mcp`. */
async function begin(port: number, files: Buffer[]) {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "gateway_upload_begin",
      arguments: {
        files: files.map((bytes, i) => ({
          fileName: `f${i}.bin`,
          size: bytes.byteLength,
          sha256: sha(bytes),
        })),
      },
    },
  });
  const raw = await connect(port);
  raw.socket.write(
    head([
      "POST /mcp HTTP/1.1",
      "Host: gateway.test",
      `Authorization: Bearer ${TOKEN}`,
      "Content-Type: application/json",
      "Accept: application/json, text/event-stream",
      "MCP-Protocol-Version: 2025-06-18",
      `Content-Length: ${Buffer.byteLength(body)}`,
    ]) + body,
  );
  const text = await raw.until(/\r\n\r\n[\s\S]*\}\s*$/);
  raw.socket.destroy();
  const json = JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  assert.notEqual(json.result.isError, true, json.result.content[0]!.text);
  const answer = JSON.parse(json.result.content[0]!.text) as {
    files: { put: { url: string; command: string } }[];
  };
  return answer.files.map((file) => ({
    path: new URL(file.put.url).pathname,
    secret: /'(pgt_[^']+)'/.exec(file.put.command)![1]!,
  }));
}

const wrongSecret = (secret: string) =>
  `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;

test("wrong-secret fixture always differs for A and non-A suffixes", () => {
  for (const secret of ["pgt-fixtureA", "pgt-fixtureB"]) {
    const wrong = wrongSecret(secret);
    assert.notEqual(wrong, secret);
    assert.equal(wrong.slice(0, -1), secret.slice(0, -1));
  }
});

const putHead = (
  address: { path: string; secret: string },
  length: number | undefined,
  extra: string[] = [],
) =>
  head([
    `PUT ${address.path} HTTP/1.1`,
    "Host: gateway.test",
    `Authorization: Bearer ${address.secret}`,
    ...(length === undefined ? [] : [`Content-Length: ${length}`]),
    ...extra,
  ]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("fast headers then a slow POST body are cut at the body bound", async () => {
  const { port } = await startPage();
  const raw = await connect(port);
  raw.socket.write(
    head([
      "POST /api/logins/input HTTP/1.1",
      "Host: gateway.test",
      `Origin: ${PUBLIC_ORIGIN}`,
      "x-gateway-ui: 1",
      "Content-Length: 64",
    ]) + "{",
  );
  const sent = performance.now() - raw.started;
  const closed = (await raw.closed) - sent;
  assert.ok(closed >= SHORT.body - 50, `cut after ${closed} ms`);
  assert.ok(closed < SHORT.body + 600, `cut after ${closed} ms`);
  assert.deepEqual(statusLines(raw.received()), []);
});

test("slow headers are cut at the header bound", async () => {
  const { port } = await startPage();
  const raw = await connect(port);
  raw.socket.write("GET / HTTP/1.1\r\nHost: gateway.test\r\n");
  const closed = await raw.closed;
  assert.ok(closed < SHORT.headers + 600, `cut after ${closed} ms`);
});

test("an early refusal to a body still arriving says connection: close, then closes", async () => {
  const { port } = await startPage();
  const raw = await connect(port);
  // No `Origin`: the mutation gate refuses before reading the body.
  raw.socket.write(
    head([
      "POST /auth/logout HTTP/1.1",
      "Host: gateway.test",
      "Content-Length: 512",
    ]) + "x",
  );
  const text = await raw.until(/\r\n\r\n/);
  assert.match(text, /^HTTP\/1\.1 403/);
  assert.match(text, /\r\nconnection: close\r\n/i);
  const closed = await raw.closed;
  assert.ok(closed < SHORT.body, `closed after the reply, ${closed} ms`);
});

test("an early direct /mcp 413 is readable before the socket closes", async () => {
  const { port } = await startPage();
  const raw = await connect(port);
  raw.socket.write(
    head([
      "POST /mcp HTTP/1.1",
      "Host: gateway.test",
      `Authorization: Bearer ${TOKEN}`,
      "Content-Type: application/json",
      "Accept: application/json, text/event-stream",
      `Content-Length: ${2 * 1024 * 1024}`,
    ]),
  );
  // Past the 1 MiB cap, half the declared body still to come.
  raw.socket.write(Buffer.alloc(1024 * 1024 + 1, 0x20));
  const text = await raw.until(/The request is too large/);
  assert.match(text, /^HTTP\/1\.1 413/);
  assert.match(text, /\r\nconnection: close\r\n/i);
  await raw.closed;
});

test("/mcp, the token endpoint and a body-less GET with a long answer are not cut", async () => {
  const { port, served } = await startPage();
  // A body-less GET whose answer takes three body bounds, request unread.
  const get = await connect(port);
  get.socket.write(
    head([
      "GET /mcp HTTP/1.1",
      "Host: gateway.test",
      `Authorization: Bearer ${TOKEN}`,
      `x-test-slow: ${3 * SHORT.body}`,
    ]),
  );
  const answered = await get.until(/slow answer/);
  assert.match(answered, /^HTTP\/1\.1 200/);
  assert.doesNotMatch(answered, /connection: close/i);
  // A complete `/mcp` POST answered after the bound.
  const post = await connect(port);
  post.socket.write(
    head([
      "POST /mcp HTTP/1.1",
      "Host: gateway.test",
      `Authorization: Bearer ${TOKEN}`,
      `x-test-slow: ${2 * SHORT.body}`,
      "Content-Length: 2",
    ]) + "{}",
  );
  assert.match(await post.until(/slow answer/), /^HTTP\/1\.1 200/);
  assert.equal(served(), 2);
  // The token endpoint answers its refusal on a kept connection.
  const token = await connect(port);
  const form = "grant_type=nothing";
  token.socket.write(
    head([
      "POST /oauth/token HTTP/1.1",
      "Host: gateway.test",
      "Content-Type: application/x-www-form-urlencoded",
      `Content-Length: ${form.length}`,
    ]) + form,
  );
  const refused = await token.until(/invalid_client/);
  assert.match(refused, /^HTTP\/1\.1 401/);
  assert.doesNotMatch(refused, /connection: close/i);
  await sleep(SHORT.body + 200);
  assert.equal(token.socket.destroyed, false, "kept past the body bound");
});

test("a Content-Length: 0 GET with a long answer is not cut", async () => {
  const { port } = await startPage();
  const raw = await connect(port);
  raw.socket.write(
    head([
      "GET /mcp HTTP/1.1",
      "Host: gateway.test",
      `Authorization: Bearer ${TOKEN}`,
      "Content-Length: 0",
      `x-test-slow: ${3 * SHORT.body}`,
    ]),
  );
  const answered = await raw.until(/slow answer/);
  assert.match(answered, /^HTTP\/1\.1 200/);
  assert.doesNotMatch(answered, /connection: close/i);
});

test("two unread body-less GETs on one keep-alive socket are both answered, and it stays open", async () => {
  const { port, served } = await startPage();
  const raw = await connect(port);
  const get = head([
    "GET /mcp HTTP/1.1",
    "Host: gateway.test",
    `Authorization: Bearer ${TOKEN}`,
    "x-test-slow: 0",
  ]);
  raw.socket.write(get);
  await raw.until(/slow answer/);
  raw.socket.write(get);
  const text = await raw.until(/slow answer[\s\S]*slow answer/);
  // The second status line follows the first body with no line break.
  assert.deepEqual(text.match(/HTTP\/1\.1 \d{3}/g), [
    "HTTP/1.1 200",
    "HTTP/1.1 200",
  ]);
  assert.doesNotMatch(text, /connection: close/i);
  assert.equal(served(), 2);
  await sleep(SHORT.body + 200);
  assert.equal(raw.socket.destroyed, false, "kept past the body bound");
});

test("a chunked GET whose body never ends is cut at the body bound", async () => {
  const { port } = await startPage();
  const raw = await connect(port);
  // Transfer-Encoding makes a GET bodied: no final chunk ever comes.
  raw.socket.write(
    head([
      "GET /mcp HTTP/1.1",
      "Host: gateway.test",
      `Authorization: Bearer ${TOKEN}`,
      "Transfer-Encoding: chunked",
      `x-test-slow: ${3 * SHORT.body}`,
    ]) + "1\r\nx\r\n",
  );
  const sent = performance.now() - raw.started;
  const closed = (await raw.closed) - sent;
  assert.ok(closed >= SHORT.body - 50, `cut after ${closed} ms`);
  assert.ok(closed < SHORT.body + 600, `cut after ${closed} ms`);
  assert.deepEqual(statusLines(raw.received()), []);
});

test("each keep-alive message gets its own body timer", async () => {
  const { port } = await startPage();
  const raw = await connect(port);
  const logout = (length: number, body: string) =>
    head([
      "POST /auth/logout HTTP/1.1",
      "Host: gateway.test",
      `Origin: ${PUBLIC_ORIGIN}`,
      "x-gateway-ui: 1",
      `Content-Length: ${length}`,
    ]) + body;
  raw.socket.write(logout(2, "{}"));
  await raw.until(/^HTTP\/1\.1 \d{3}[\s\S]*\r\n\r\n/);
  // Well past the first message's bound, a second, unfinished.
  await sleep(SHORT.body + 300);
  assert.equal(raw.socket.destroyed, false);
  const second = performance.now() - raw.started;
  raw.socket.write(logout(64, "{"));
  const closed = (await raw.closed) - second;
  assert.ok(closed >= SHORT.body - 50, `second cut after ${closed} ms`);
  assert.ok(closed < SHORT.body + 600, `second cut after ${closed} ms`);
});

test("F010: the page's alternative expectation event honours the transfer socket guard", async () => {
  const servers = vi.spyOn(https, "createServer");
  const socket = new Socket();
  try {
    const { served, transferred } = await startPage();
    const page = servers.mock.results.at(-1)?.value as https.Server;
    assert.ok(page.listening);
    assertTransferExpectationGuard(page, socket, heldByTransfer);
    assert.equal(served(), 0);
    assert.equal(transferred(), 0);
  } finally {
    socket.destroy();
    servers.mockRestore();
  }
});

test.each(["ordinary", "transfer"])(
  "F010: the page refuses a complete %s request with an unsupported expectation",
  async (target) => {
    const { port, served, transferred } = await startPage("default");
    const body = Buffer.from("{}");
    const [address] = await begin(port, [body]);
    const calls = served();
    const refused = await connect(port);
    const expect = "Expect: unsupported";
    const headers =
      target === "transfer"
        ? putHead(address!, body.length, [expect])
        : head([
            "POST /mcp HTTP/1.1",
            "Host: gateway.test",
            `Authorization: Bearer ${TOKEN}`,
            `Content-Length: ${body.length}`,
            "x-test-slow: 0",
            expect,
          ]);
    refused.socket.write(Buffer.concat([Buffer.from(headers), body]));
    await assertClosingExpectationRefusal(refused.closed, refused.received);
    assert.equal(served(), calls);
    assert.equal(transferred(), 0);

    const accepted = await connect(port);
    accepted.socket.write(
      Buffer.concat([
        Buffer.from(putHead(address!, body.length, ["Expect: 100-continue"])),
        body,
      ]),
    );
    const text = await accepted.until(/HTTP\/1\.1 200[\s\S]*\r\n\r\n[\s\S]+/);
    assert.deepEqual(statusLines(text), ["HTTP/1.1 100", "HTTP/1.1 200"]);
    assert.equal(transferred(), 1);
  },
);

test("a refused upload closes without reading; the same command then succeeds", async () => {
  const { port, lines } = await startPage();
  const bytes = fixture(4096);
  const [address] = await begin(port, [bytes]);
  // Chunked framing after a valid secret: refused before the take.
  const chunked = await connect(port);
  chunked.socket.write(
    putHead(address!, undefined, [
      "Transfer-Encoding: chunked",
      "Expect: 100-continue",
    ]),
  );
  const refusedChunked = await chunked.until(/\r\n\r\n/);
  assert.match(refusedChunked, /^HTTP\/1\.1 400/);
  assert.doesNotMatch(refusedChunked, /100 Continue/);
  assert.match(refusedChunked, /\r\nconnection: close\r\n/i);
  // The refusal tells the agent the same command still works.
  await chunked.until(/The address still works/);
  await chunked.closed;
  // A Content-Length that is not the declared size: refused the same way.
  const short = await connect(port);
  short.socket.write(
    putHead(address!, 10) + bytes.subarray(0, 10).toString("latin1"),
  );
  assert.match(await short.until(/\r\n\r\n/), /^HTTP\/1\.1 400/);
  await short.closed;
  // A wrong secret with a body arriving: never read, closed.
  const wrong = await connect(port);
  wrong.socket.write(
    putHead(
      { ...address!, secret: wrongSecret(address!.secret) },
      bytes.length,
    ),
  );
  wrong.socket.write(bytes.subarray(0, 100));
  assert.match(await wrong.until(/\r\n\r\n/), /^HTTP\/1\.1 404/);
  await wrong.closed;
  // The address was not burned: the same command succeeds in its window.
  const ok = await connect(port);
  ok.socket.write(putHead(address!, bytes.length, ["Expect: 100-continue"]));
  await ok.until(/^HTTP\/1\.1 100 Continue\r\n\r\n/);
  ok.socket.write(bytes);
  const text = await ok.until(/HTTP\/1\.1 200[\s\S]*\r\n\r\n[\s\S]+/);
  assert.match(text, /\r\nconnection: close\r\n/i);
  await ok.closed;
  // Neither the secret nor the path's id reaches a line.
  const id = address!.path.split("/").pop()!;
  for (const line of lines) {
    assert.ok(!line.includes(address!.secret), line);
    assert.ok(!line.includes(id), line);
  }
});

test("an admitted slow upload outlives the body bound and is cut at the backstop", async () => {
  const { port } = await startPage();
  const bytes = fixture(64 * 1024);
  const [address] = await begin(port, [bytes]);
  const raw = await connect(port);
  raw.socket.write(putHead(address!, bytes.length));
  const sent = performance.now() - raw.started;
  // A byte every 200 ms keeps the socket active, never finishing.
  let offset = 0;
  const drip = setInterval(() => {
    if (!raw.socket.destroyed)
      raw.socket.write(bytes.subarray(offset, ++offset));
  }, 200);
  try {
    await sleep(3 * SHORT.body);
    assert.equal(raw.socket.destroyed, false, "alive past the body bound");
    const closed = (await raw.closed) - sent;
    assert.ok(closed >= SHORT.request - 300, `cut after ${closed} ms`);
    assert.ok(closed < SHORT.request + 1_000, `cut after ${closed} ms`);
  } finally {
    clearInterval(drip);
  }
});

test("socket inactivity still cuts an admitted upload that stalls", async () => {
  const { port } = await startPage();
  const bytes = fixture(8192);
  const [address] = await begin(port, [bytes]);
  const raw = await connect(port);
  raw.socket.write(putHead(address!, bytes.length));
  raw.socket.write(bytes.subarray(0, 100));
  const sent = performance.now() - raw.started;
  const closed = (await raw.closed) - sent;
  assert.ok(closed >= IDLE_MS - 300, `cut after ${closed} ms`);
  assert.ok(
    closed < SHORT.request,
    `cut after ${closed} ms, before the backstop`,
  );
});

test("a request pipelined after an upload is not dispatched; closed with the transfer", async () => {
  const { port, served } = await startPage();
  const bytes = fixture(2048);
  const [address] = await begin(port, [bytes]);
  const before = served();
  const raw = await connect(port);
  // One write: the upload, then `/mcp` asking for 100.
  raw.socket.write(
    Buffer.concat([
      Buffer.from(putHead(address!, bytes.length)),
      bytes,
      Buffer.from(
        head([
          "POST /mcp HTTP/1.1",
          "Host: gateway.test",
          `Authorization: Bearer ${TOKEN}`,
          "Expect: 100-continue",
          "Content-Length: 2",
        ]),
      ),
    ]),
  );
  await raw.closed;
  const text = raw.received();
  assert.deepEqual(statusLines(text), ["HTTP/1.1 200"]);
  assert.doesNotMatch(text, /100 Continue/);
  assert.equal(served(), before, "the pipelined /mcp never ran");
});

test("a transfer refused while the grant's upload exposure is gone takes nothing", async () => {
  let live = true;
  const { port } = await startPage(SHORT, { live: () => live });
  const bytes = fixture(1024);
  const [address] = await begin(port, [bytes]);
  live = false;
  const refused = await connect(port);
  refused.socket.write(putHead(address!, bytes.length));
  assert.match(await refused.until(/\r\n\r\n/), /^HTTP\/1\.1 403/);
  await refused.closed;
  live = true;
  const ok = await connect(port);
  ok.socket.write(
    Buffer.concat([Buffer.from(putHead(address!, bytes.length)), bytes]),
  );
  assert.match(await ok.until(/\r\n\r\n/), /^HTTP\/1\.1 200/);
});

test("the default body bound cuts a slow body after about 5 s", async () => {
  const { port } = await startPage("default");
  const raw = await connect(port);
  raw.socket.write(
    head([
      "POST /api/logins/input HTTP/1.1",
      "Host: gateway.test",
      `Origin: ${PUBLIC_ORIGIN}`,
      "x-gateway-ui: 1",
      "Content-Length: 64",
    ]) + "{",
  );
  const sent = performance.now() - raw.started;
  // Inactivity is 1.5 s here, so keep the socket active below the bound.
  const drip = setInterval(() => {
    if (!raw.socket.destroyed) raw.socket.write(" ");
  }, 500);
  try {
    const closed = (await raw.closed) - sent;
    assert.ok(closed >= 4_800, `cut after ${closed} ms`);
    assert.ok(closed < 6_500, `cut after ${closed} ms`);
  } finally {
    clearInterval(drip);
  }
}, 15_000);

// --- Task-1714: download GETs on the real page listener ---------------------

const DOWNLOAD_SIZE = 20 * 1024 * 1024;
/** The fixture's `/mcp` form, its limits above the 20 MiB answer. */
const DOWNLOAD_MCP: McpFileSpec = {
  description: "A test-only file tool on /mcp.",
  limitDescription: "Largest file.",
  defaultBytes: 32 * 1024 * 1024,
  maxBytes: 32 * 1024 * 1024,
  project: (json) => ({
    status: (json as { status?: unknown }).status ?? null,
  }),
  uri: () => "pandeck-gateway://fixture/F0FIXTURE",
};
const DOWNLOAD_EXPOSED = new Set(["fixture_file_read"]);
const FIXTURE_CREDENTIAL = encodeAtlassianCredential({
  site: "example.atlassian.net",
  email: "a@x.test",
  token: "fake-1",
});

/**
 * The page with the fixture file tool behind a host and the download
 * registry composed here, at the production inline threshold, over one
 * counting permit (no production extra-tools option).
 */
async function startDownloadPage(
  bounds: typeof SHORT | "default" = SHORT,
  idleMs = IDLE_MS,
  /** A passive look at each transfer request before it is handled (F005). */
  observe?: (req: IncomingMessage, res: ServerResponse) => void,
) {
  const inner = createFileBudget();
  const budget = {
    releases: 0,
    reserve(bytes: number) {
      const release = inner.reserve(bytes);
      return release
        ? () => {
            budget.releases += 1;
            release();
          }
        : undefined;
    },
    get reserved() {
      return inner.reserved;
    },
  };
  const parts: {
    host?: ReturnType<typeof createToolHost>;
    transfers?: ReturnType<typeof createMcpTransfers>;
  } = {};
  const page = await startPage(bounds, {
    exposed: DOWNLOAD_EXPOSED,
    credential: FIXTURE_CREDENTIAL,
    idleMs,
    tools: (log) => {
      const transfers = createMcpTransfers({
        store: createUploadStore({ fileBudget: budget }).transfers,
        admits: () => true,
        log,
      });
      const host = createToolHost(
        [
          fixtureFileTool({
            file: {
              limitParam: "maxDownloadBytes",
              defaultBytes: DOWNLOAD_MCP.defaultBytes,
              maxBytes: DOWNLOAD_MCP.maxBytes,
              mcp: DOWNLOAD_MCP,
            },
          }),
        ],
        { log, fileBudget: budget, downloads: transfers },
      );
      parts.host = host;
      parts.transfers = transfers;
      return {
        handleMcp: createMcpHandler(host, log),
        handleTransfer: (req, res, route, timing) => {
          observe?.(req, res);
          return transfers.handle(req, res, route, timing);
        },
        heldByTransfer,
        closeRefusedTransfer,
      };
    },
  });
  return { ...page, budget, host: parts.host!, transfers: parts.transfers! };
}

/** A `tools/call` of the fixture over the page's `/mcp`: its address. */
async function offerOverPage(port: number, size = DOWNLOAD_SIZE) {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "fixture_file_read", arguments: { id: "bin", size } },
  });
  const raw = await connect(port);
  raw.socket.write(
    head([
      "POST /mcp HTTP/1.1",
      "Host: gateway.test",
      `Authorization: Bearer ${TOKEN}`,
      "Content-Type: application/json",
      "Accept: application/json, text/event-stream",
      "MCP-Protocol-Version: 2025-06-18",
      `Content-Length: ${Buffer.byteLength(body)}`,
    ]) + body,
  );
  const text = await raw.until(/\r\n\r\n[\s\S]*\}\s*$/);
  raw.socket.destroy();
  const json = JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)) as {
    result: { content: { text: string }[]; isError?: boolean };
  };
  assert.notEqual(json.result.isError, true, json.result.content[0]!.text);
  assert.equal(json.result.content.length, 1, "an address, no file part");
  const answer = JSON.parse(json.result.content[0]!.text) as {
    transport: { size: number; sha256: string };
    download: { url: string; command: string };
  };
  assert.equal(answer.transport.size, size);
  return {
    path: new URL(answer.download.url).pathname,
    secret: /'(pgt_[^']+)'/.exec(answer.download.command)![1]!,
    sha256: answer.transport.sha256,
  };
}

const getHead = (
  address: { path: string; secret: string },
  extra: string[] = [],
) =>
  head([
    `GET ${address.path} HTTP/1.1`,
    "Host: gateway.test",
    `Authorization: Bearer ${address.secret}`,
    ...extra,
  ]);

/** The response's head and body bytes once `size` body bytes arrived. */
async function wholeBody(raw: Raw, size: number, ms = 20_000) {
  const end = performance.now() + ms;
  for (;;) {
    const text = raw.received();
    const at = text.indexOf("\r\n\r\n");
    if (at >= 0 && text.length - at - 4 >= size)
      return {
        head: text.slice(0, at),
        body: Buffer.from(text.slice(at + 4), "latin1"),
      };
    if (raw.socket.destroyed || performance.now() > end)
      throw new Error(`body incomplete: ${text.length} chars received`);
    await sleep(20);
  }
}

/** A GET whose reader pauses `pauseMs` mid-body, then reads it all. */
async function pausedGet(
  port: number,
  address: { path: string; secret: string },
  pauseMs: number,
) {
  const raw = await connect(port);
  raw.socket.write(getHead(address));
  await raw.until(/\r\n\r\n/);
  raw.socket.pause();
  await sleep(pauseMs);
  raw.socket.resume();
  return wholeBody(raw, DOWNLOAD_SIZE);
}

const expectServed = (
  got: { head: string; body: Buffer },
  address: { sha256: string },
) => {
  assert.match(got.head, /^HTTP\/1\.1 200 /);
  assert.match(got.head, /\r\ncontent-type: application\/octet-stream\r\n/i);
  assert.match(
    got.head,
    new RegExp(`\\r\\ncontent-length: ${DOWNLOAD_SIZE}\\r\\n`, "i"),
  );
  assert.match(got.head, /\r\nconnection: close\r\n/i);
  assert.equal(got.body.length, DOWNLOAD_SIZE);
  assert.equal(sha(got.body), address.sha256);
  assert.equal(sha(got.body), sha(fixtureBytes(DOWNLOAD_SIZE)));
};

test("Task-1714 AC8: a 20 MiB GET on the page whose reader pauses 1 s, past the 400 ms body bound, still arrives whole; no long body is admitted and the permit is released once", async () => {
  const page = await startDownloadPage();
  const address = await offerOverPage(page.port);
  const got = await pausedGet(page.port, address, 1_000);
  expectServed(got, address);
  await vi.waitFor(() => assert.equal(page.budget.releases, 1), {
    timeout: 2_000,
  });
  assert.equal(page.budget.reserved, 0);
  assert.equal(page.transfers.addresses, 0);
  assert.equal(page.admitted(), 0, "a GET admits no long body");
  assert.deepEqual(
    page.lines.filter((line) => line.startsWith("mcp-transfer")),
    ["mcp-transfer direct served"],
  );
  const id = address.path.slice("/mcp-transfer/".length);
  for (const line of page.lines) {
    assert.ok(!line.includes("pgt_"), line);
    assert.ok(!line.includes(id), line);
  }
}, 30_000);

test("Task-1714 AC8: with the default bounds and the production 10 s idle bound, a reader paused 6 s still gets the whole file", async () => {
  const page = await startDownloadPage("default", 10_000);
  const address = await offerOverPage(page.port);
  const got = await pausedGet(page.port, address, 6_000);
  expectServed(got, address);
  await vi.waitFor(() => assert.equal(page.budget.releases, 1), {
    timeout: 2_000,
  });
  assert.equal(page.admitted(), 0);
}, 40_000);

test("Task-1714 AC8: a reader stalled past the idle bound is cut, and the address and permit are released once", async () => {
  const page = await startDownloadPage();
  const address = await offerOverPage(page.port);
  const raw = await connect(page.port);
  raw.socket.write(getHead(address));
  await raw.until(/\r\n\r\n/);
  raw.socket.pause();
  const stalled = performance.now();
  // A paused client emits no `close` while its data is unread: the server
  // side is the oracle.
  await vi.waitFor(() => assert.equal(page.budget.releases, 1), {
    timeout: IDLE_MS + 5_000,
    interval: 20,
  });
  const cut = performance.now() - stalled;
  const state = JSON.stringify({ cut, lines: page.lines });
  // Cut by socket inactivity once the queues are full, not by the body bound.
  assert.ok(cut >= IDLE_MS - 100, state);
  assert.ok(cut < IDLE_MS + 3_000, state);
  assert.ok(raw.received().length < DOWNLOAD_SIZE, state);
  assert.equal(page.budget.reserved, 0);
  assert.equal(page.transfers.addresses, 0);
  assert.ok(
    !page.lines.includes("mcp-transfer direct served"),
    page.lines.join("\n"),
  );
}, 30_000);

/**
 * F005's passive record of one page GET: its response's `timeout` (read
 * before the writer's listener runs), the `destroy()` calls inside and after
 * that dispatch (the page's own timeout callback destroys the socket after
 * it), and the real `close` events. Every wrapper delegates.
 */
function observeGet() {
  const seen = {
    order: [] as string[],
    atTimeout: undefined as
      { attached: boolean; live: boolean; queued: number } | undefined,
    socket: undefined as { closed: boolean } | undefined,
  };
  const observe = (req: IncomingMessage, res: ServerResponse) => {
    const socket = req.socket;
    seen.socket = socket;
    let inTimeout = false;
    const emit = res.emit.bind(res) as (...args: unknown[]) => boolean;
    (res as { emit: unknown }).emit = (...args: unknown[]) => {
      if (args[0] !== "timeout") return emit(...args);
      seen.atTimeout ??= {
        attached: res.socket === socket,
        live: !socket.destroyed && !res.destroyed,
        queued: res.writableLength + socket.writableLength,
      };
      seen.order.push("response timeout");
      inTimeout = true;
      try {
        return emit(...args);
      } finally {
        inTimeout = false;
      }
    };
    const resDestroy = res.destroy.bind(res);
    (res as { destroy: unknown }).destroy = (error?: Error) => {
      seen.order.push(`response destroy${inTimeout ? " in timeout" : ""}`);
      return resDestroy(error);
    };
    const socketDestroy = socket.destroy.bind(socket);
    (socket as { destroy: unknown }).destroy = (error?: Error) => {
      seen.order.push(`socket destroy${inTimeout ? " in timeout" : ""}`);
      return socketDestroy(error);
    };
    res.on("close", () => seen.order.push("response close"));
    socket.on("close", () => seen.order.push("socket close"));
  };
  return { seen, observe };
}

test("Task-1714 F005: on the page a stalled reader's response timeout stops the writer before the page's timeout callback: response then socket destroyed while attached and queued, both real closes, the writer's exit and one release", async () => {
  const { seen, observe } = observeGet();
  const page = await startDownloadPage(SHORT, IDLE_MS, observe);
  const address = await offerOverPage(page.port);
  const raw = await connect(page.port);
  raw.socket.write(getHead(address));
  await raw.until(/\r\n\r\n/);
  raw.socket.pause();
  const stalled = performance.now();
  await vi.waitFor(() => assert.equal(page.budget.releases, 1), {
    timeout: IDLE_MS + 5_000,
    interval: 20,
  });
  const cut = performance.now() - stalled;
  const state = JSON.stringify({
    cut,
    order: seen.order,
    atTimeout: seen.atTimeout,
    socketClosed: seen.socket?.closed,
    lines: page.lines,
  });
  const at = (event: string) => seen.order.indexOf(event);
  // At the response's timeout: attached to its live socket, output queued.
  assert.equal(seen.atTimeout?.attached, true, state);
  assert.equal(seen.atTimeout?.live, true, state);
  assert.ok((seen.atTimeout?.queued ?? 0) > 0, state);
  // Within that dispatch the writer destroyed the response, then the
  // socket; the page's callback destroyed the socket again after it.
  assert.ok(at("response destroy in timeout") > at("response timeout"), state);
  assert.ok(
    at("socket destroy in timeout") > at("response destroy in timeout"),
    state,
  );
  assert.ok(at("socket destroy") > at("socket destroy in timeout"), state);
  // Both real closes; the settlement (the log word and the one release)
  // follows the writer's exit, which waits for the socket's own close.
  assert.ok(at("response close") > at("socket destroy in timeout"), state);
  assert.ok(at("socket close") > at("socket destroy in timeout"), state);
  assert.equal(seen.socket?.closed, true, state);
  assert.ok(cut >= IDLE_MS - 100, state);
  assert.ok(cut < IDLE_MS + 3_000, state);
  assert.equal(page.budget.releases, 1);
  assert.equal(page.budget.reserved, 0);
  assert.equal(page.transfers.addresses, 0);
  assert.deepEqual(
    page.lines.filter((line) => line.startsWith("mcp-transfer")),
    ["mcp-transfer direct interrupted"],
  );
}, 30_000);

test("Task-1714 AC4/AC8: on the page a GET with content-length: 1 and a GET on a pending address are refused before the take; each address is then served", async () => {
  const page = await startDownloadPage();
  // A body on a GET: refused, the address still redeemable.
  const address = await offerOverPage(page.port);
  const refused = await connect(page.port);
  refused.socket.write(getHead(address, ["Content-Length: 1"]));
  await refused.closed;
  assert.deepEqual(statusLines(refused.received()), ["HTTP/1.1 400"]);
  assert.equal(page.transfers.addresses, 1);
  const raw = await connect(page.port);
  raw.socket.write(getHead(address));
  expectServed(await wholeBody(raw, DOWNLOAD_SIZE), address);
  await vi.waitFor(() => assert.equal(page.budget.releases, 1), {
    timeout: 2_000,
  });
  // A pending address: its answer's delivery not yet reported.
  const settled: (() => void)[] = [];
  let report: ((flushed: boolean) => void) | undefined;
  const answer = await page.host.mcpCall(
    "fixture_file_read",
    { id: "bin", size: DOWNLOAD_SIZE },
    {
      clientId: `grant ${GRANT.grantId}`,
      exposed: (name) => DOWNLOAD_EXPOSED.has(name),
      credential: () =>
        Promise.resolve({ ok: true, credential: FIXTURE_CREDENTIAL }),
      onSettled: (fn) => settled.push(fn),
      onDelivered: (fn) => (report = fn),
      transferCaller: {
        userId: GRANT.userId,
        binding: { path: "direct", grantId: GRANT.grantId },
        origin: PUBLIC_ORIGIN,
      },
    },
  );
  assert.ok(answer.ok, JSON.stringify(answer));
  const json = JSON.parse(answer.text) as {
    transport: { sha256: string };
    download: { url: string; command: string };
  };
  const pending = {
    path: new URL(json.download.url).pathname,
    secret: /'(pgt_[^']+)'/.exec(json.download.command)![1]!,
    sha256: json.transport.sha256,
  };
  const early = await connect(page.port);
  early.socket.write(getHead(pending));
  await early.closed;
  assert.deepEqual(statusLines(early.received()), ["HTTP/1.1 404"]);
  assert.equal(page.transfers.addresses, 1, "unchanged");
  for (const fn of settled.splice(0)) fn();
  report!(true);
  const late = await connect(page.port);
  late.socket.write(getHead(pending));
  expectServed(await wholeBody(late, DOWNLOAD_SIZE), pending);
  await vi.waitFor(() => assert.equal(page.budget.releases, 2), {
    timeout: 2_000,
  });
  assert.equal(page.admitted(), 0);
}, 40_000);

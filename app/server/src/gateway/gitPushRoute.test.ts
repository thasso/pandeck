/**
 * Task-1447 M2, V1: the edge's raw git push handler (`gitPushRoute.ts`) on
 * real raw sockets. A TLS server built like the model port's push branch
 * hands each ALPN `pandeck-push/1` connection to `accept`; a github.com
 * stand-in on loopback records every byte it reads. Admission, relay ids
 * and observations are test doubles; tickets come from the real store.
 *
 * Tickets and the user's GitHub token are generated in memory per run and
 * never written anywhere. Timings are anchored at the route's own stamps.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import tls from "node:tls";
import { afterEach, beforeEach, test } from "vitest";
import {
  chunkedBody,
  connectPushClient,
  flood,
  splitResponse,
  startGithubStandIn,
  until,
  writeRaceFree,
  type GithubStandIn,
  type PushClient,
  type UpstreamConnection,
} from "../test/gitPushRaw.ts";
import type { RawObservation, TraceRequest } from "./forward.ts";
import { createPushTickets, gitPushRefusal } from "./gitPush.ts";
import {
  createGitPushRoute,
  PUSH_ALPN,
  type GitPushEvent,
  type GitPushLimits,
  type GitPushRoute,
  type PushAdmission,
} from "./gitPushRoute.ts";
import { GATEWAY_REFUSAL_MARKER } from "./refusals.ts";
import { edgeTlsFor } from "./x509.ts";
import type { IntegrationRecord } from "./vaultPort.ts";

const OWNER = "castlabs";
const REPO = "fake-repo";
const LOGIN = "octo-user";
const RECEIVE = `/github-git/${OWNER}/${REPO}.git/git-receive-pack`;
const INFO = `/github-git/${OWNER}/${REPO}.git/info/refs?service=git-receive-pack`;
const PACK_TYPE = "application/x-git-receive-pack-request";
const MIB = 1024 * 1024;
const CLIENT_A = { id: "c_a", userId: "u_a", label: "a" };
const CLIENT_B = { id: "c_b", userId: "u_b", label: "b" };
const edgeCerts = edgeTlsFor(["localhost"], undefined);
const githubCerts = edgeTlsFor(["github.com"], undefined);

interface Observed {
  view: TraceRequest;
  shown: string;
  status?: number;
  refused?: string;
  request: number;
  response: number;
  connectMs?: number;
  ended?: string;
}

interface Edge {
  port: number;
  route: GitPushRoute;
  events: GitPushEvent[];
  observed: Observed[];
  vaultCalls: { userId: string; signal: AbortSignal | undefined }[];
  /** The next vault answer; a function answers per call. */
  vault: {
    record:
      | IntegrationRecord
      | ((signal?: AbortSignal) => Promise<IntegrationRecord>);
  };
  admission: PushAdmission;
  duplicate: boolean;
  token: string;
  ticket(clientId?: string, repo?: string): string;
  stamp(name: GitPushEvent["name"], from?: number): number | undefined;
  close(): Promise<void>;
}

let upstream: GithubStandIn;
const edges: Edge[] = [];
const clients: PushClient[] = [];

beforeEach(async () => {
  upstream = await startGithubStandIn(githubCerts);
});
afterEach(async () => {
  for (const client of clients.splice(0)) client.socket.destroy();
  for (const edge of edges.splice(0)) await edge.close();
  await upstream.close();
});

const admitted = (client: typeof CLIENT_A): PushAdmission => ({
  client: { id: client.id, userId: client.userId },
  admitted: { ...client },
  registryUnavailable: false,
});

async function startEdge(limits: Partial<GitPushLimits> = {}): Promise<Edge> {
  const tickets = createPushTickets();
  const token = randomBytes(20).toString("hex");
  const events: GitPushEvent[] = [];
  const observed: Observed[] = [];
  const vaultCalls: Edge["vaultCalls"] = [];
  const edge = {
    events,
    observed,
    vaultCalls,
    vault: {
      record: {
        ok: true,
        credential: JSON.stringify({
          kind: "github-oauth",
          login: LOGIN,
          accessToken: token,
        }),
      },
    },
    admission: admitted(CLIENT_A),
    duplicate: false,
    token,
  } as Partial<Edge> as Edge;
  const route = createGitPushRoute({
    vault: {
      integrationGet: async (userId, _integration, options) => {
        vaultCalls.push({ userId, signal: options?.signal });
        const { record } = edge.vault;
        return typeof record === "function" ? record(options?.signal) : record;
      },
    },
    tickets,
    admit: () => edge.admission,
    duplicateRelayId: () => edge.duplicate,
    observe: (view, _admitted, shown): RawObservation => {
      const entry: Observed = { view, shown, request: 0, response: 0 };
      observed.push(entry);
      return {
        status: (code) => (entry.status = code),
        refuse: (reason) => (entry.refused = reason),
        countRequest: (n) => (entry.request += n),
        countResponse: (n) => (entry.response += n),
        upstreamConnectMs: (ms) => (entry.connectMs = ms),
        complete: () => (entry.ended ??= "complete"),
        failed: (reason) => (entry.ended ??= reason),
      };
    },
    githubEndpoint: upstream.endpoint,
    limits,
    debug: (event) => events.push(event),
  });
  const server = tls.createServer(
    {
      key: edgeCerts.serverKeyPem,
      cert: edgeCerts.serverCertPem,
      ALPNProtocols: [PUSH_ALPN, "http/1.1"],
    },
    (socket) => {
      if (socket.alpnProtocol === PUSH_ALPN) route.accept(socket);
      else socket.destroy();
    },
  );
  const sockets = new Set<tls.TLSSocket>();
  server.on("secureConnection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  Object.assign(edge, {
    port: (server.address() as { port: number }).port,
    route,
    ticket: (clientId = CLIENT_A.id, repo = REPO) =>
      tickets.mint(clientId, OWNER, repo).ticket,
    stamp: (name: GitPushEvent["name"], from = 0) =>
      events.find((event) => event.name === name && event.at >= from)?.at,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
  edges.push(edge);
  return edge;
}

async function connect(edge: Edge, alpn?: string[]): Promise<PushClient> {
  const client = await connectPushClient(edge.port, alpn);
  clients.push(client);
  return client;
}

const basic = (ticket: string): string =>
  `Basic ${Buffer.from(`pandeck-push:${ticket}`).toString("base64")}`;

/** A git POST head; `framing` is `chunked` or a Content-Length. */
function postHead(
  ticket: string | undefined,
  framing: "chunked" | number,
  extra: string[] = [],
): string {
  return [
    `POST ${RECEIVE} HTTP/1.1`,
    "Host: 127.0.0.1:9999",
    "User-Agent: git/2.47.0",
    `Content-Type: ${PACK_TYPE}`,
    "Accept: application/x-git-receive-pack-result",
    ...(ticket ? [`Authorization: ${basic(ticket)}`] : []),
    framing === "chunked"
      ? "Transfer-Encoding: chunked"
      : `Content-Length: ${framing}`,
    ...extra,
    "",
    "",
  ].join("\r\n");
}

function infoHead(ticket: string | undefined, extra: string[] = []): string {
  return [
    `GET ${INFO} HTTP/1.1`,
    "Host: 127.0.0.1:9999",
    ...(ticket ? [`Authorization: ${basic(ticket)}`] : []),
    ...extra,
    "",
    "",
  ].join("\r\n");
}

const sha = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

/** The answer once the client has it whole (its head and framed body). */
async function answer(client: PushClient, ms = 5_000) {
  await until(() => {
    if (client.closeAt !== undefined) return true;
    const parsed = splitResponse(client.received());
    if (!parsed) return false;
    const length = parsed.field("content-length");
    if (length !== undefined) return parsed.body.length >= Number(length);
    if (parsed.field("transfer-encoding") === "chunked")
      return parsed.body.subarray(-5).toString() === "0\r\n\r\n";
    return client.endAt !== undefined || client.closeAt !== undefined;
  }, ms);
  const parsed = splitResponse(client.received());
  assert.ok(parsed, "an answer");
  return parsed;
}

const marked = (code: Parameters<typeof gitPushRefusal>[0]) =>
  gitPushRefusal(code).body;

/** A GitHub-like answer: it reads the request to its end, then answers. */
function answerAfterBody(response: string | Buffer) {
  return (connection: UpstreamConnection): void => {
    void (async () => {
      const head = await connection.head;
      if (/^transfer-encoding: chunked$/im.test(head))
        await connection.lastChunk;
      else {
        const length = /^content-length: (\d+)$/im.exec(head)?.[1];
        if (length) await connection.bodyBytes(Number(length));
      }
      connection.send(response);
    })();
  };
}

const ADVERTISEMENT = Buffer.from(
  "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-advertisement\r\ncache-control: no-cache\r\nset-cookie: s=1\r\nx-github-request-id: 1\r\ncontent-length: 4\r\n\r\n0000",
);

// --- E-shape: head refusals ----------------------------------------------

test("E-shape: malformed heads and framing get 400 bad-request with no vault or upstream contact", async () => {
  const edge = await startEdge();
  const ticket = edge.ticket();
  const cases = [
    postHead(ticket, 3, ["Content-Length: 3"]),
    postHead(ticket, 3, ["Transfer-Encoding: chunked"]),
    postHead(ticket, "chunked").replace("chunked", "gzip, chunked"),
    postHead(ticket, 0, ["X-Fold: a", " b"]),
    postHead(ticket, 0, ["X-Nul: a\0b"]),
    postHead(ticket, 0).replace("HTTP/1.1", "HTTP/1.0"),
    infoHead(ticket, ["Content-Length: 4"]),
  ];
  for (const head of cases) {
    const client = await connect(edge);
    client.socket.write(head);
    const reply = await answer(client);
    assert.equal(reply.status, 400, head.split("\r\n")[0]);
    assert.equal(reply.body.toString(), marked("bad-request"));
    assert.equal(reply.field("connection"), "close");
  }
  // Past the head's bounds: closed with no answer, no record.
  const big = await connect(edge);
  big.socket.write(
    `GET ${INFO} HTTP/1.1\r\nX-Pad: ${"a".repeat(17 * 1024)}\r\n\r\n`,
  );
  await big.closed;
  assert.equal(big.received().length, 0);
  assert.equal(edge.vaultCalls.length, 0);
  assert.equal(upstream.connections.length, 0);
  assert.equal(edge.observed.length, cases.length);
  // A parsed target shows its fixed path; an unparsed head shows "other".
  const shown = edge.observed.map((entry) => entry.shown);
  assert.deepEqual(shown, [
    "/github-git/receive-pack",
    "/github-git/receive-pack",
    "/github-git/receive-pack",
    "/github-git/other",
    "/github-git/other",
    "/github-git/other",
    "/github-git/info-refs",
  ]);
  for (const entry of edge.observed) {
    assert.equal(entry.refused, "git-push-bad-request");
    assert.equal(entry.view.url, entry.shown);
  }
  assert.equal(edge.route.inFlight, 0);
});

test("E-shape: trailer fields and oversize chunk-size lines in the body get 400 and the upstream is cut", async () => {
  for (const tail of [
    "3\r\nabc\r\n0\r\nX-Trailer: 1\r\n\r\n",
    `3;${"x".repeat(4100)}\r\nabc\r\n0\r\n\r\n`,
    `${"0".repeat(16)}3\r\nabc\r\n0\r\n\r\n`,
  ]) {
    const edge = await startEdge();
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), "chunked") + tail);
    const reply = await answer(client);
    assert.equal(reply.status, 400);
    assert.equal(reply.body.toString(), marked("bad-request"));
    const up = upstream.connections.at(-1);
    if (up) await up.closed;
    await edge.close();
  }
});

// --- admission, ticket, auth --------------------------------------------

test("admission: a revoked client gets the forbidden refusal, an unavailable registry 503, a replayed relay id 400, each with the shown path", async () => {
  const edge = await startEdge();
  edge.admission = {
    client: undefined,
    admitted: { ...CLIENT_A },
    registryUnavailable: false,
  };
  let client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), 0));
  let reply = await answer(client);
  assert.equal(reply.status, 403);
  assert.match(reply.body.toString(), new RegExp(GATEWAY_REFUSAL_MARKER));
  assert.equal(edge.observed[0]!.refused, "forbidden");
  assert.equal(edge.observed[0]!.shown, "/github-git/receive-pack");
  assert.equal(edge.observed[0]!.view.url, "/github-git/receive-pack");

  edge.admission = {
    client: undefined,
    admitted: undefined,
    registryUnavailable: true,
  };
  client = await connect(edge);
  client.socket.write(infoHead(edge.ticket()));
  reply = await answer(client);
  assert.equal(reply.status, 503);
  assert.equal(edge.observed[1]!.refused, "registry-unavailable");
  assert.equal(edge.observed[1]!.shown, "/github-git/info-refs");

  edge.admission = admitted(CLIENT_A);
  edge.duplicate = true;
  client = await connect(edge);
  client.socket.write(infoHead(edge.ticket(), ["x-pandeck-relay-id: r"]));
  reply = await answer(client);
  assert.equal(reply.status, 400);
  assert.equal(edge.vaultCalls.length, 0);
  assert.equal(upstream.connections.length, 0);
});

test("E-ticket: no ticket, another client's, another repository's, or a garbled one get 401 with the Basic challenge and the marked body (D10)", async () => {
  const edge = await startEdge();
  const heads = [
    infoHead(undefined),
    infoHead(edge.ticket(CLIENT_B.id)),
    infoHead(edge.ticket(CLIENT_A.id, "other")),
    infoHead(`pdpt_${randomBytes(32).toString("base64url")}`),
    infoHead(undefined, ["Authorization: Bearer x"]),
  ];
  for (const head of heads) {
    const client = await connect(edge);
    client.socket.write(head);
    const reply = await answer(client);
    assert.equal(reply.status, 401);
    assert.equal(
      reply.field("www-authenticate"),
      'Basic realm="Pandeck gateway push"',
    );
    assert.equal(reply.field("content-type"), "text/plain; charset=utf-8");
    assert.equal(reply.body.toString(), marked("ticket"));
    assert.ok(reply.body.toString().startsWith(GATEWAY_REFUSAL_MARKER));
  }
  assert.equal(edge.vaultCalls.length, 0);
  // Client B's connection with client A's ticket: the admitted client wins.
  edge.admission = admitted(CLIENT_B);
  const client = await connect(edge);
  client.socket.write(infoHead(edge.ticket(CLIENT_A.id)));
  assert.equal((await answer(client)).status, 401);
});

test("E-auth: GitHub gets the validated path, the allowlist, the framing as received, the user's token and connection: close, nothing else", async () => {
  const edge = await startEdge();
  upstream.onConnection = answerAfterBody(
    "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ncontent-length: 4\r\n\r\n0000",
  );
  const client = await connect(edge);
  const body = chunkedBody(randomBytes(1000), [100, 7]);
  client.socket.write(
    postHead(edge.ticket(), "chunked", [
      "Origin-Like: no",
      "Cookie: c=1",
      "Proxy-Authorization: x",
      "X-Pandeck-Relay-Id: r1",
      "Git-Protocol: version=2",
      "Accept-Encoding: deflate, gzip",
    ]),
  );
  client.socket.write(body);
  const reply = await answer(client);
  assert.equal(reply.status, 200);
  const head = await upstream.connections[0]!.head;
  const lines = head.split("\r\n");
  assert.equal(
    lines[0],
    `POST /${OWNER}/${REPO}.git/git-receive-pack HTTP/1.1`,
  );
  const names = lines.slice(1).map((line) => line.split(":")[0]!.toLowerCase());
  assert.deepEqual(names.sort(), [
    "accept",
    "accept-encoding",
    "authorization",
    "connection",
    "content-type",
    "git-protocol",
    "host",
    "transfer-encoding",
    "user-agent",
  ]);
  assert.ok(lines.includes("host: github.com"));
  assert.ok(lines.includes("connection: close"));
  assert.ok(lines.includes("transfer-encoding: chunked"));
  assert.ok(
    lines.includes(
      `authorization: Basic ${Buffer.from(`${LOGIN}:${edge.token}`).toString("base64")}`,
    ),
  );
  assert.equal(edge.vaultCalls[0]!.userId, CLIENT_A.userId);
});

// --- E-map, E-vault -----------------------------------------------------

test("E-map: GitHub's info/refs refusals, a POST 401 or redirect, and a wrong advertisement become local refusals", async () => {
  const cases: [
    string,
    string,
    number,
    Parameters<typeof gitPushRefusal>[0],
  ][] = [
    [
      "GET",
      "HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno",
      403,
      "no-push",
    ],
    [
      "GET",
      "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n",
      404,
      "not-found",
    ],
    ["GET", "HTTP/1.1 500 Oops\r\ncontent-length: 0\r\n\r\n", 502, "upstream"],
    [
      "GET",
      "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 0\r\n\r\n",
      502,
      "upstream",
    ],
    [
      "GET",
      "HTTP/1.1 401 No\r\ncontent-length: 0\r\n\r\n",
      403,
      "github-refused",
    ],
    [
      "POST",
      "HTTP/1.1 401 No\r\nwww-authenticate: Basic\r\ncontent-length: 0\r\n\r\n",
      403,
      "github-refused",
    ],
    [
      "POST",
      "HTTP/1.1 301 Moved\r\nlocation: https://github.com/x/y\r\ncontent-length: 0\r\n\r\n",
      403,
      "moved",
    ],
  ];
  for (const [method, response, status, code] of cases) {
    const edge = await startEdge();
    upstream.onConnection = answerAfterBody(response);
    const client = await connect(edge);
    client.socket.write(
      method === "GET"
        ? infoHead(edge.ticket())
        : postHead(edge.ticket(), 4) + "0000",
    );
    const reply = await answer(client);
    assert.equal(reply.status, status, response.split("\r\n")[0]);
    assert.equal(reply.body.toString(), marked(code));
    assert.equal(reply.field("location"), undefined);
    assert.equal(reply.field("www-authenticate"), undefined);
    assert.equal(edge.observed[0]!.refused, `git-push-${code}`);
    await edge.close();
  }
});

test("E-map: an info/refs advertisement passes with only the allowlisted fields and connection: close", async () => {
  const edge = await startEdge();
  upstream.onConnection = answerAfterBody(ADVERTISEMENT);
  const client = await connect(edge);
  client.socket.write(infoHead(edge.ticket()));
  const reply = await answer(client);
  assert.equal(reply.status, 200);
  assert.deepEqual(
    reply.fields.map(([name]) => name),
    ["content-type", "cache-control", "content-length", "connection"],
  );
  assert.equal(reply.field("connection"), "close");
  assert.equal(reply.body.toString(), "0000");
  await client.closed;
  assert.equal(edge.observed[0]!.ended, "complete");
  assert.equal(edge.observed[0]!.status, 200);
  assert.ok(Number.isInteger(edge.observed[0]!.connectMs));
  assert.ok(
    edge.events.some(
      (event) =>
        event.name === "upstream-connect" &&
        Number.isInteger(event.upstreamConnectMs),
    ),
  );
});

test("E-vault: each vault refusal has its answer; a client gone during the vault wait aborts it and frees the slot", async () => {
  const cases: [
    IntegrationRecord,
    number,
    Parameters<typeof gitPushRefusal>[0],
  ][] = [
    [{ ok: false, absent: true }, 403, "not-connected"],
    [{ ok: false, rejected: true }, 403, "reconnect"],
    [{ ok: false, locked: true }, 503, "vault-locked"],
    [{ ok: false, unavailable: true }, 503, "vault-unavailable"],
    [{ ok: true, credential: "{}" }, 503, "vault-unavailable"],
  ];
  for (const [record, status, code] of cases) {
    const edge = await startEdge();
    edge.vault.record = record;
    const client = await connect(edge);
    client.socket.write(infoHead(edge.ticket()));
    const reply = await answer(client);
    assert.equal(reply.status, status);
    assert.equal(reply.body.toString(), marked(code));
    assert.equal(upstream.connections.length, 0);
    await edge.close();
  }
  const edge = await startEdge();
  let aborted = false;
  edge.vault.record = (signal) =>
    new Promise<IntegrationRecord>((resolve) =>
      signal?.addEventListener("abort", () => {
        aborted = true;
        resolve({ ok: false, unavailable: true });
      }),
    );
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  await until(() => edge.vaultCalls.length === 1 && edge.route.inFlight === 1);
  client.reset();
  await until(() => aborted && edge.route.inFlight === 0);
  assert.equal(upstream.connections.length, 0);
  assert.equal(edge.observed[0]!.ended, "client-closed");
});

// --- E-bytes ------------------------------------------------------------

test("E-bytes: a 3 MiB chunked body with irregular chunks and extensions, and a CL body, reach GitHub byte-identical", async () => {
  const data = randomBytes(3 * MIB);
  const body = chunkedBody(data, [1, 65_537, 4095, 300_001, 17], true);
  const result =
    "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ncontent-length: 4\r\n\r\n0000";
  for (const [head, raw] of [
    [postHead(undefined, "chunked"), body],
    [postHead(undefined, data.length), data],
  ] as const) {
    const edge = await startEdge();
    upstream.onConnection = answerAfterBody(result);
    const client = await connect(edge);
    const ticketed = head.replace(
      `Accept:`,
      `Authorization: ${basic(edge.ticket())}\r\nAccept:`,
    );
    client.socket.write(ticketed);
    await writeRaceFree(client.socket, raw, 50_000);
    const reply = await answer(client, 15_000);
    assert.equal(reply.status, 200);
    const up = upstream.connections.at(-1)!;
    assert.equal(sha(up.body()), sha(raw));
    assert.equal(edge.observed[0]!.request, data.length);
    await edge.close();
  }
});

test("E-bytes: chunked, CL and close-delimited answers come back byte-identical; a 204 is whole at its head whatever its framing fields (a 304 is 3xx, the moved refusal); 100 is dropped and 101 is 502", async () => {
  const data = randomBytes(2 * MIB);
  const chunkedAnswer = chunkedBody(data, [3, 65_536, 999, 128_000], true);
  const cases: [string, Buffer, boolean][] = [
    [
      "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ntransfer-encoding: chunked\r\n\r\n",
      chunkedAnswer,
      false,
    ],
    [`HTTP/1.1 200 OK\r\ncontent-length: ${data.length}\r\n\r\n`, data, false],
    ["HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\n\r\n", data, true],
  ];
  for (const [head, bodyBytes, close] of cases) {
    const edge = await startEdge();
    upstream.onConnection = (connection) => {
      void (async () => {
        await connection.bodyBytes(4);
        connection.send(head);
        await writeRaceFree(connection.socket, bodyBytes, 40_000);
        if (close) connection.socket.end();
      })();
    };
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), 4) + "0000");
    const reply = await answer(client, 15_000);
    assert.equal(reply.status, 200);
    assert.equal(sha(reply.body), sha(bodyBytes), head.split("\r\n")[1]);
    await client.closed;
    assert.equal(edge.observed[0]!.ended, "complete");
    assert.equal(
      edge.observed[0]!.response,
      close ? data.length : bodyBytes.length,
    );
    await edge.close();
  }
  for (const head of [
    "HTTP/1.1 204 No Content\r\ncontent-length: 10\r\n\r\n",
    "HTTP/1.1 204 No Content\r\ntransfer-encoding: chunked\r\n\r\n",
    "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n",
  ]) {
    const edge = await startEdge();
    upstream.onConnection = answerAfterBody(head);
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), 4) + "0000");
    const reply = await answer(client);
    assert.equal(reply.status, 204);
    assert.equal(reply.body.length, 0);
    assert.ok(!client.received().toString().includes("100 Continue"));
    await client.closed;
    assert.ok(edge.stamp("whole") !== undefined);
    await edge.close();
  }
  const edge = await startEdge();
  upstream.onConnection = answerAfterBody(
    "HTTP/1.1 101 Switching Protocols\r\nupgrade: x\r\n\r\n",
  );
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), 4) + "0000");
  const reply = await answer(client);
  assert.equal(reply.status, 502);
  assert.equal(reply.body.toString(), marked("upstream"));
});

test("Expect: 100-continue is answered by the edge once GitHub is connected and never forwarded; another Expect is 417", async () => {
  const edge = await startEdge();
  upstream.onConnection = answerAfterBody(
    "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
  );
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), 4, ["Expect: 100-continue"]));
  await until(() =>
    client.received().toString().startsWith("HTTP/1.1 100 Continue\r\n\r\n"),
  );
  await until(() => upstream.connections.length === 1);
  client.socket.write("0000");
  await until(() => client.received().toString().includes("HTTP/1.1 200"));
  assert.ok(!/expect/i.test(await upstream.connections[0]!.head));
  const other = await connect(edge);
  other.socket.write(
    postHead(edge.ticket(), 4, ["Expect: something"]) + "0000",
  );
  const reply = await answer(other);
  assert.equal(reply.status, 417);
  assert.equal(reply.body.toString(), marked("bad-request"));
});

// --- E-early (§2.7) -----------------------------------------------------

type Behaviour = "keeps" | "ended" | "stops" | "ends-in-drain";
interface EarlyCase {
  name: string;
  limits?: Partial<GitPushLimits>;
  prepare?: (edge: Edge) => void;
  ticket?: boolean;
  /** GitHub's early answer, or none for a local one. */
  upstream?: string;
  status: number;
  behaviours: Behaviour[];
}

const LINGER = 200;
const EARLY: EarlyCase[] = [
  {
    name: "ticket 401",
    ticket: false,
    status: 401,
    behaviours: ["keeps", "ended", "stops", "ends-in-drain"],
  },
  {
    name: "busy",
    limits: { perClient: 0 },
    status: 503,
    behaviours: ["keeps", "ended", "stops", "ends-in-drain"],
  },
  {
    name: "absent",
    prepare: (edge) => (edge.vault.record = { ok: false, absent: true }),
    status: 403,
    behaviours: ["keeps", "ended", "stops", "ends-in-drain"],
  },
  {
    name: "locked",
    prepare: (edge) => (edge.vault.record = { ok: false, locked: true }),
    status: 503,
    behaviours: ["keeps", "ended", "stops", "ends-in-drain"],
  },
  {
    name: "bad-request",
    prepare: (edge) => (edge.duplicate = true),
    status: 400,
    behaviours: ["keeps", "ended", "stops", "ends-in-drain"],
  },
  {
    name: "counted 413",
    limits: { maxBytes: MIB, graceMs: 50 },
    status: 413,
    behaviours: ["keeps", "stops", "ends-in-drain"],
  },
  {
    name: "chunked 403",
    upstream:
      "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\n\r\n6\r\nrule: \r\n7\r\nno push\r\n0\r\n\r\n",
    status: 403,
    behaviours: ["keeps", "stops", "ends-in-drain"],
  },
  {
    name: "CL 413",
    upstream:
      "HTTP/1.1 413 Too Large\r\ncontent-type: text/plain\r\ncontent-length: 8\r\n\r\ntoo big!",
    status: 413,
    behaviours: ["keeps", "stops", "ends-in-drain"],
  },
  {
    name: "chunked 413",
    upstream:
      "HTTP/1.1 413 Too Large\r\ntransfer-encoding: chunked\r\n\r\n3\r\nbig\r\n0\r\n\r\n",
    status: 413,
    behaviours: ["keeps", "stops", "ends-in-drain"],
  },
];

async function runEarly(c: EarlyCase, behaviour: Behaviour): Promise<void> {
  const edge = await startEdge({ lingerMs: LINGER, ...c.limits });
  c.prepare?.(edge);
  const base = upstream.connections.length;
  upstream.onConnection = (connection) => {
    if (!c.upstream) return;
    void connection.head.then(() => connection.send(c.upstream!));
  };
  const client = await connect(edge);
  const head = postHead(
    c.ticket === false ? undefined : edge.ticket(),
    "chunked",
  );
  const frame = `4000\r\n${"z".repeat(0x4000)}\r\n`;
  let flooding: ReturnType<typeof flood> | undefined;
  if (behaviour === "ended")
    client.socket.write(`${head}4\r\n0000\r\n0\r\n\r\n`);
  else if (behaviour === "stops") {
    // Past the cap for the 413, then silent mid-message.
    client.socket.write(head);
    if (c.name === "counted 413")
      await writeRaceFree(client.socket, Buffer.from(frame.repeat(80)));
    client.socket.write("100\r\nabc");
  } else {
    client.socket.write(head);
    flooding = flood(client.socket, 0x4000);
  }
  const reply = await answer(client);
  const whole = edge.stamp("whole");
  assert.ok(whole !== undefined, `${c.name}/${behaviour}: whole`);
  assert.equal(reply.status, c.status, `${c.name}/${behaviour}`);
  assert.equal(reply.field("connection"), "close");
  // Whole within 1 s of the decision: the cap stamp, the local answer, or
  // GitHub's last write.
  const anchor = c.upstream
    ? upstream.connections[base]!.lastWriteAt!
    : c.name === "counted 413"
      ? edge.stamp("cap")!
      : edge.stamp("answer")!;
  assert.ok(
    whole - anchor <= 1_000,
    `${c.name}/${behaviour}: whole ${whole - anchor}ms`,
  );
  if (c.upstream) {
    const sent = Buffer.from(c.upstream);
    assert.equal(
      sha(reply.body),
      sha(sent.subarray(sent.indexOf("\r\n\r\n") + 4)),
    );
  } else {
    assert.equal(reply.field("content-type"), "text/plain; charset=utf-8");
    assert.equal(Number(reply.field("content-length")), reply.body.length);
    assert.ok(reply.body.toString().startsWith(GATEWAY_REFUSAL_MARKER), c.name);
  }
  let terminalAt: number | undefined;
  if (behaviour === "ends-in-drain") {
    await new Promise((resolve) => setTimeout(resolve, 60));
    await flooding!.stop(true);
    terminalAt = performance.now();
  }
  await until(
    () => client.endAt !== undefined || client.closeAt !== undefined,
    4_000,
  );
  if (behaviour === "keeps") await flooding!.stop();
  const fin = client.endAt ?? client.closeAt!;
  const since = fin - whole;
  if (behaviour === "keeps" || behaviour === "stops")
    assert.ok(
      since >= LINGER - 5 && since <= LINGER + 500,
      `${c.name}/${behaviour}: FIN ${since}ms`,
    );
  else if (behaviour === "ended")
    assert.ok(since <= 100, `${c.name}/${behaviour}: FIN ${since}ms`);
  else
    assert.ok(
      fin - terminalAt! <= 100,
      `${c.name}/${behaviour}: FIN ${fin - terminalAt!}ms after the last-chunk`,
    );
  // No reset before whole.
  if (client.error)
    assert.ok(
      client.error.at >= whole,
      `${c.name}/${behaviour}: ${client.error.code} before whole`,
    );
  await client.closed;
  await until(() => edge.route.inFlight === 0);
  await edge.close();
}

for (const c of EARLY)
  test(`E-early: ${c.name} is whole before the drain, then FIN by the drain rule`, async () => {
    for (const behaviour of c.behaviours) await runEarly(c, behaviour);
  }, 30_000);

test("E-close (D-9): a close-delimited early 403 is whole at GitHub's EOF; git's FIN only after it; the upload keeps going without a reset", async () => {
  const edge = await startEdge({ lingerMs: 1_500 });
  let eofAt = 0;
  upstream.onConnection = (connection) => {
    void (async () => {
      await connection.bodyBytes(100);
      connection.send(
        "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nrefused by rule\n",
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      eofAt = performance.now();
      connection.socket.end();
    })();
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  await until(() => client.endAt !== undefined);
  assert.ok(client.endAt! >= eofAt, "FIN after GitHub's EOF");
  assert.ok((edge.stamp("fin") ?? 0) >= eofAt);
  const reply = splitResponse(client.received())!;
  assert.equal(reply.status, 403);
  assert.equal(reply.body.toString(), "refused by rule\n");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(client.error, undefined, "no reset while uploading after FIN");
  await flooding.stop();
  await client.closed;
  assert.ok(client.closeAt! - edge.stamp("whole")! <= 1_500 + 500 + 200);
  assert.equal(edge.observed[0]!.ended, "complete");
});

// --- E-trunc, E-epipe ---------------------------------------------------

test("E-trunc: a chunked or CL answer cut short destroys git's side, never ends it; failed upstream-truncated; slot released", async () => {
  for (const partial of [
    "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n10\r\nonly-part",
    "HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nshort",
  ]) {
    const edge = await startEdge();
    upstream.onConnection = (connection) => {
      void (async () => {
        await connection.bodyBytes(4);
        connection.send(partial);
        await new Promise((resolve) => setTimeout(resolve, 50));
        connection.kill();
      })();
    };
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), 4) + "0000");
    await client.closed;
    assert.ok(edge.stamp("destroy") !== undefined);
    assert.equal(edge.stamp("fin"), undefined, "never ended");
    assert.equal(edge.stamp("whole"), undefined);
    assert.equal(edge.observed[0]!.ended, "upstream-truncated");
    await until(() => edge.route.inFlight === 0);
    await edge.close();
  }
});

test("E-epipe: GitHub reads 1 MiB, answers 403 and resets: git gets the 403 or a 502; a reset with no answer is 502 within the grace + 1 s", async () => {
  const outcomes: number[] = [];
  for (let run = 0; run < 3; run++) {
    const edge = await startEdge();
    upstream.onConnection = (connection) => {
      void (async () => {
        await connection.bodyBytes(MIB);
        connection.send(
          "HTTP/1.1 403 Forbidden\r\ntransfer-encoding: chunked\r\n\r\n2\r\nno\r\n0\r\n\r\n",
        );
        connection.kill();
      })();
    };
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), "chunked"));
    const flooding = flood(client.socket, 0x4000);
    const reply = await answer(client);
    await flooding.stop();
    assert.ok([403, 502].includes(reply.status));
    if (reply.status === 403)
      assert.equal(reply.body.toString(), "2\r\nno\r\n0\r\n\r\n");
    outcomes.push(reply.status);
    await edge.close();
  }
  console.log(`E-epipe outcomes: ${outcomes.join(",")}`);
  const edge = await startEdge();
  upstream.onConnection = (connection) => {
    void connection.bodyBytes(64 * 1024).then(() => connection.kill());
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  const reply = await answer(client);
  await flooding.stop();
  assert.equal(reply.status, 502);
  const killed = upstream.connections.at(-1)!.destroyedAt!;
  assert.ok(edge.stamp("whole")! - killed <= 250 + 1_000);
});

// --- E-race (§2.5) ------------------------------------------------------

async function raceAt(delay: number | "stalled") {
  const edge = await startEdge({ maxBytes: MIB });
  upstream.onConnection = () => {};
  let fire: (() => void) | undefined;
  const capSeen = new Promise<void>((resolve) => (fire = resolve));
  const original = edge.events.push.bind(edge.events);
  edge.events.push = (...events: GitPushEvent[]) => {
    const n = original(...events);
    for (const event of events) {
      if (event.name !== "cap") continue;
      fire?.();
      if (delay === "stalled") {
        // The head becomes readable and the grace timer due in the same
        // loop turn: send now, then block past the grace.
        upstream.connections
          .at(-1)!
          .send("HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno");
        const until = performance.now() + 300;
        while (performance.now() < until);
      }
    }
    return n;
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  await capSeen;
  if (delay !== "stalled") {
    await new Promise((resolve) => setTimeout(resolve, delay));
    upstream.connections
      .at(-1)!
      .send("HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno");
  }
  const reply = await answer(client);
  await flooding.stop();
  // Payload counted upstream, and the raw bytes GitHub read.
  const payload = edge.observed[0]!.request;
  const raw = upstream.connections.at(-1)!.body().length;
  await edge.close();
  return { status: reply.status, payload, raw };
}

test("E-race: GitHub's 403 at 0, 100 and 240 ms after the cap crossing wins; a stalled loop still sees it; at 300 ms it is a local 413 within cap + 64 KiB", async () => {
  for (const delay of [0, 100, 240])
    assert.equal((await raceAt(delay)).status, 403, `${delay} ms`);
  assert.equal((await raceAt("stalled")).status, 403, "stalled loop");
  const late = await raceAt(300);
  assert.equal(late.status, 413);
  assert.ok(late.payload <= MIB + 64 * 1024, `payload ${late.payload}`);
  assert.ok(late.raw <= MIB + 128 * 1024, `raw ${late.raw}`);
}, 30_000);

test("E-race: GitHub answering before the cap while git floods is never a 413", async () => {
  const edge = await startEdge({ maxBytes: 2 * MIB });
  upstream.onConnection = (connection) => {
    void connection
      .bodyBytes(256 * 1024)
      .then(() =>
        connection.send(
          "HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno",
        ),
      );
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  const reply = await answer(client);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await flooding.stop();
  assert.equal(reply.status, 403);
  assert.equal(edge.stamp("cap"), undefined);
});

// --- E-conn, E-time, E-gate ---------------------------------------------

test("E-conn: a request pipelined after the message end is never forwarded; the connection ends after the answer", async () => {
  const edge = await startEdge();
  upstream.onConnection = answerAfterBody(
    "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
  );
  const client = await connect(edge);
  client.socket.write(
    postHead(edge.ticket(), 4) + "0000" + infoHead(edge.ticket()),
  );
  const reply = await answer(client);
  assert.equal(reply.field("connection"), "close");
  await client.closed;
  assert.equal(upstream.connections.length, 1);
  assert.equal(upstream.connections[0]!.body().toString(), "0000");
  assert.equal(edge.observed.length, 1);
});

test("E-time: head timeout closes unanswered; a moving upload is not cut; a stalled GitHub is 504; total and body deadlines are 504", async () => {
  let edge = await startEdge({ headMs: 200 });
  let client = await connect(edge);
  client.socket.write("POST /github-git/");
  await client.closed;
  assert.equal(client.received().length, 0);
  assert.equal(edge.observed.length, 0);
  await edge.close();

  // Moving for 5x the idle seam: answered normally.
  edge = await startEdge({ idleMs: 200 });
  upstream.onConnection = answerAfterBody(
    "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
  );
  client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  for (let i = 0; i < 20; i++) {
    client.socket.write("3\r\nabc\r\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  client.socket.write("0\r\n\r\n");
  assert.equal((await answer(client)).status, 200);
  await edge.close();

  // GitHub stops reading: no progress anywhere for the idle seam.
  edge = await startEdge({ idleMs: 200 });
  upstream.onConnection = (connection) => connection.socket.pause();
  client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  const reply = await answer(client, 10_000);
  await flooding.stop();
  assert.equal(reply.status, 504);
  assert.equal(reply.body.toString(), marked("timeout"));
  // A paused socket never reads the edge's FIN; let it.
  upstream.connections.at(-1)!.socket.resume();
  await upstream.connections.at(-1)!.closed;
  await client.closed;
  await edge.close();

  for (const limits of [{ totalMs: 300 }, { bodyMs: 300 }]) {
    edge = await startEdge(limits);
    upstream.onConnection = () => {};
    client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), "chunked") + "3\r\nabc\r\n");
    const timed = await answer(client);
    assert.equal(timed.status, 504, JSON.stringify(limits));
    await edge.close();
  }
}, 30_000);

test("E-gate: the slot is released only after both sockets close; mid-body loss cuts GitHub; after the body GitHub's answer is read to its end", async () => {
  const edge = await startEdge({ perClient: 1 });
  let release!: () => void;
  const answered = new Promise<void>((resolve) => (release = resolve));
  upstream.onConnection = (connection) => {
    void (async () => {
      await connection.lastChunk.catch(() => {});
      await answered;
      connection.send("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
      connection.socket.end();
    })();
  };
  // Mid-body: the client goes, GitHub is cut, the slot frees.
  let client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked") + "3\r\nabc\r\n");
  await until(() => upstream.connections.length === 1).catch(() => {
    throw new Error(
      `no upstream: ${client.received().toString()} ${JSON.stringify(edge.events.map((e) => e.name))}`,
    );
  });
  await upstream.connections[0]!.bodyBytes(8);
  assert.equal(edge.route.inFlight, 1);
  const busy = await connect(edge);
  busy.socket.write(infoHead(edge.ticket()));
  assert.equal((await answer(busy)).status, 503);
  client.socket.destroy();
  await upstream.connections[0]!.closed;
  await until(() => edge.route.inFlight === 0);

  // After the body: the slot holds until GitHub's answer has been read.
  client = await connect(edge);
  client.socket.write(
    postHead(edge.ticket(), "chunked") + "3\r\nabc\r\n0\r\n\r\n",
  );
  await until(() => upstream.connections.length === 2);
  await upstream.connections[1]!.lastChunk;
  client.socket.destroy();
  await client.closed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(edge.route.inFlight, 1, "held while GitHub answers");
  release();
  await upstream.connections[1]!.closed;
  await until(() => edge.route.inFlight === 0);
  const state = edge.route.connections();
  assert.equal(state.length, 0);
});

test("connections(): counts and socket states only, for J-3", async () => {
  const edge = await startEdge();
  upstream.onConnection = (connection) => connection.socket.pause();
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  await until(() => (edge.route.connections()[0]?.payload ?? 0) > 0);
  const [state] = edge.route.connections();
  assert.deepEqual(Object.keys(state!).sort(), [
    "client",
    "conn",
    "discarded",
    "payload",
    "upstream",
  ]);
  assert.deepEqual(Object.keys(state!.upstream!).sort(), [
    "bytesWritten",
    "writableLength",
    "writableNeedDrain",
  ]);
  await flooding.stop();
});

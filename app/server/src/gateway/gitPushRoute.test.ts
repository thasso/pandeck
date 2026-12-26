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
import { Readable, Transform, Writable } from "node:stream";
import { setImmediate as immediate } from "node:timers/promises";
import tls from "node:tls";
import { afterEach, beforeEach, test, vi } from "vitest";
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
import { manualTimers } from "../test/manualTimers.ts";
import type { RawObservation, TraceRequest } from "./forward.ts";
import { createPushTickets, gitPushRefusal } from "./gitPush.ts";
import {
  createGitPushRoute,
  progressSink,
  PUSH_ALPN,
  type GitPushEvent,
  type GitPushLimits,
  type GitPushRoute,
  type GitPushTimers,
  type PushAdmission,
} from "./gitPushRoute.ts";
import { createGitCredentialGate } from "./gitCredential.ts";
import type { GithubCoverage } from "./githubCoverage.ts";
import { encodeGithubPatRecord } from "./githubPat.ts";
import { GATEWAY_REFUSAL_MARKER } from "./refusals.ts";
import { edgeTlsFor } from "./x509.ts";
import type { GithubToken, IntegrationRecord } from "./vaultPort.ts";

const OWNER = "castlabs";
const REPO = "fake-repo";
const LOGIN = "octo-user";
const GITHUB_ID = 5150;
const INSTALLATION_TOKEN = "ghs_" + randomBytes(18).toString("hex");
const PAT_LOGIN = "octo-pat";
const PAT_TOKEN = "ghp_" + randomBytes(18).toString("hex");
const RECEIVE = `/github-git/${OWNER}/${REPO}.git/git-receive-pack`;
const INFO = `/github-git/${OWNER}/${REPO}.git/info/refs?service=git-receive-pack`;
const UPLOAD = `/github-git/${OWNER}/${REPO}.git/git-upload-pack`;
const UPLOAD_INFO = `/github-git/${OWNER}/${REPO}.git/info/refs?service=git-upload-pack`;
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
  credential?: string;
  ended?: string;
}

interface Edge {
  port: number;
  route: GitPushRoute;
  events: GitPushEvent[];
  onEvent?: (event: GitPushEvent) => void;
  observed: Observed[];
  vaultCalls: {
    method: "integrationGet" | "githubToken";
    integration?: string;
    userId: string;
    signal: AbortSignal | undefined;
  }[];
  /** The next vault answers; a function answers per call. */
  vault: {
    /** The user's `github` connection (U). */
    record:
      | IntegrationRecord
      | ((signal?: AbortSignal) => Promise<IntegrationRecord>);
    /** The `github-pat` record (P); absent by default. */
    pat: IntegrationRecord;
    /** `githubToken` (T); a read installation token by default. */
    token: GithubToken | (() => Promise<GithubToken>);
  };
  /** C′'s next answer, and every call's access token. */
  coverage: GithubCoverage;
  coverageCalls: string[];
  gate: ReturnType<typeof createGitCredentialGate>;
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

/**
 * `onAccept` sees each accepted push socket before the route does: a test
 * fake for how the socket completes its writes.
 */
async function startEdge(
  limits: Partial<GitPushLimits> = {},
  onAccept?: (socket: tls.TLSSocket) => void,
  tickets = createPushTickets(),
  githubPersonalTokens = false,
  timers?: GitPushTimers,
): Promise<Edge> {
  const token = randomBytes(20).toString("hex");
  const events: GitPushEvent[] = [];
  const observed: Observed[] = [];
  const vaultCalls: Edge["vaultCalls"] = [];
  const gate = createGitCredentialGate(8);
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
          githubUserId: GITHUB_ID,
          accessToken: token,
        }),
      },
      pat: { ok: false, absent: true },
      token: { ok: true, token: INSTALLATION_TOKEN, expiresAt: 1 },
    },
    coverage: "covered",
    coverageCalls: [],
    gate,
    admission: admitted(CLIENT_A),
    duplicate: false,
    token,
  } as Partial<Edge> as Edge;
  const route = createGitPushRoute({
    vault: {
      integrationGet: async (userId, integration, options) => {
        vaultCalls.push({
          method: "integrationGet",
          integration,
          userId,
          signal: options?.signal,
        });
        if (integration === "github-pat") return edge.vault.pat;
        const { record } = edge.vault;
        return typeof record === "function" ? record(options?.signal) : record;
      },
      githubToken: async (userId, _name, options) => {
        vaultCalls.push({
          method: "githubToken",
          userId,
          signal: options?.signal,
        });
        const answer = edge.vault.token;
        return typeof answer === "function" ? answer() : answer;
      },
    },
    gitCredentials: gate,
    githubPersonalTokens,
    coverage: async (accessToken) => {
      edge.coverageCalls.push(accessToken);
      return edge.coverage;
    },
    tickets,
    admit: () => edge.admission,
    relayIdRefused: () => edge.duplicate,
    observe: (view, _admitted, shown): RawObservation => {
      const entry: Observed = { view, shown, request: 0, response: 0 };
      observed.push(entry);
      return {
        status: (code) => (entry.status = code),
        refuse: (reason) => (entry.refused = reason),
        countRequest: (n) => (entry.request += n),
        countResponse: (n) => (entry.response += n),
        upstreamConnectMs: (ms) => (entry.connectMs = ms),
        credential: (kind) => (entry.credential = kind),
        complete: () => (entry.ended ??= "complete"),
        failed: (reason) => (entry.ended ??= reason),
      };
    },
    githubEndpoint: upstream.endpoint,
    limits,
    debug: (event) => {
      events.push(event);
      edge.onEvent?.(event);
    },
    timers,
  });
  const server = tls.createServer(
    {
      key: edgeCerts.serverKeyPem,
      cert: edgeCerts.serverCertPem,
      ALPNProtocols: [PUSH_ALPN, "http/1.1"],
    },
    (socket) => {
      if (socket.alpnProtocol !== PUSH_ALPN) {
        socket.destroy();
        return;
      }
      onAccept?.(socket);
      route.accept(socket);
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
  path = RECEIVE,
  type = PACK_TYPE,
): string {
  return [
    `POST ${path} HTTP/1.1`,
    "Host: 127.0.0.1:9999",
    "User-Agent: git/2.47.0",
    `Content-Type: ${type}`,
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

function infoHead(
  ticket: string | undefined,
  extra: string[] = [],
  path = INFO,
): string {
  return [
    `GET ${path} HTTP/1.1`,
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

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One chunked POST whose body (after the head) arrives in two reads split
 * at `at`; GitHub reads it and answers 200 at the last-chunk. What GitHub
 * read, and git's answer.
 */
async function splitPost(edge: Edge, body: string, at: number) {
  const before = upstream.connections.length;
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked") + body.slice(0, at));
  // An error in the first part may be answered before GitHub sees a head.
  await until(
    () =>
      upstream.connections.length > before ||
      splitResponse(client.received()) !== undefined,
    3_000,
  );
  const up =
    upstream.connections.length > before
      ? upstream.connections.at(-1)
      : undefined;
  if (up) await Promise.race([up.head, delay(500)]);
  // The route reads the first part on its own before the rest arrives.
  await delay(20);
  if (!client.socket.destroyed) client.socket.write(body.slice(at));
  const reply = await answer(client);
  if (up) await Promise.race([up.closed, delay(2_000)]);
  client.socket.destroy();
  await until(() => edge.route.inFlight === 0, 3_000);
  return { reply, upstreamBody: up ? up.body().toString("latin1") : "" };
}

test("E-shape (D12): framing units split across reads are validated before they go on; the offending unit, and a last-chunk before bad trailers, never reach GitHub; valid bodies at every split pass byte-identical", async () => {
  const edge = await startEdge();
  upstream.onConnection = answerAfterBody(
    "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ncontent-length: 0\r\n\r\n",
  );
  const prefix = "3\r\nabc\r\n";
  // [name, body, the validated bytes before the offending unit]. GitHub may
  // read any of it that ends on a unit boundary: after a data chunk's size
  // line, after any DATA byte, after the CRLF that ends a chunk's data.
  // Validated units in the same read as the error are dropped with it.
  const boundaries = new Set([0, 3, 4, 5, 6, 8, 11, 12, 13, 14]);
  const bad: [string, string, string][] = [
    ["trailer field", `${prefix}0\r\nX-Trailer: 1\r\n\r\n`, prefix],
    ["bare LF on the last-chunk", `${prefix}0\n\r\n`, prefix],
    [
      "last-chunk extension, then a trailer",
      `${prefix}0;e=1\r\nT: 1\r\n\r\n`,
      prefix,
    ],
    ["non-hex size line", `${prefix}zz\r\nabc\r\n0\r\n\r\n`, prefix],
    [
      "17 hex digits",
      `${prefix}${"0".repeat(16)}3\r\nabc\r\n0\r\n\r\n`,
      prefix,
    ],
    [
      "size line over 4 KiB",
      `${prefix}3;${"x".repeat(4100)}\r\nabc\r\n0\r\n\r\n`,
      prefix,
    ],
    ["data overrun", `${prefix}3\r\nabcX\r\n0\r\n\r\n`, `${prefix}3\r\nabc`],
    [
      "CR then no LF after data",
      `${prefix}3\r\nabc\rX0\r\n\r\n`,
      `${prefix}3\r\nabc`,
    ],
  ];
  let runs = 0;
  let wholePrefix = 0;
  for (const [name, body, validated] of bad) {
    const splits =
      body.length > 64
        ? [1, 8, 9, 10, 12, 100, 4000, 4100, 4106, 4108, body.length - 5]
        : Array.from({ length: body.length - 1 }, (_, i) => i + 1);
    for (const at of splits) {
      const { reply, upstreamBody } = await splitPost(edge, body, at);
      const where = `${name}, split at ${at}`;
      assert.equal(reply.status, 400, where);
      assert.equal(reply.body.toString(), marked("bad-request"), where);
      // Only validated units: no offending prefix, no last-chunk.
      assert.ok(
        validated.startsWith(upstreamBody) &&
          boundaries.has(upstreamBody.length),
        `${where}: GitHub read ${JSON.stringify(upstreamBody.slice(0, 40))}`,
      );
      if (upstreamBody === validated) wholePrefix++;
      runs++;
    }
  }
  const badRuns = runs;
  // Contrary cases: valid bodies, last-chunk extension included, at every
  // split reach GitHub byte-identical and get its answer.
  for (const body of [
    `${prefix}0\r\n\r\n`,
    `${prefix}a;ext=1\r\n0123456789\r\n0;e=1\r\n\r\n`,
  ]) {
    upstream.onConnection = (connection) => {
      void connection
        .bodyBytes(body.length)
        .then(() =>
          connection.send(
            "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-receive-pack-result\r\ncontent-length: 0\r\n\r\n",
          ),
        );
    };
    for (let at = 1; at < body.length; at++) {
      const { reply, upstreamBody } = await splitPost(edge, body, at);
      assert.equal(reply.status, 200, `valid, split at ${at}`);
      assert.equal(upstreamBody, body, `valid, split at ${at}`);
      runs++;
    }
  }
  assert.ok(runs > 150, `${runs} runs`);
  // Split after the validated units and before the bad one, they went on.
  assert.ok(wholePrefix > badRuns / 4, `${wholePrefix} of ${badRuns}`);
  await until(() => edge.route.inFlight === 0, 2_000);
}, 60_000);

test("E-shape (D12): bad request framing after GitHub's answer started never cuts it: whole with byte parity, recorded complete, then the drain's FIN; after a local answer it is cut", async () => {
  const edge = await startEdge({ lingerMs: 300 });
  const tail = "5\r\nhello\r\n0\r\n\r\n";
  let wrote!: () => void;
  const answerStarted = new Promise<void>((resolve) => (wrote = resolve));
  let finishAnswer!: () => void;
  const rest = new Promise<void>((resolve) => (finishAnswer = resolve));
  upstream.onConnection = (connection) => {
    void (async () => {
      await connection.bodyBytes(8);
      connection.send(
        "HTTP/1.1 403 Forbidden\r\ntransfer-encoding: chunked\r\n\r\n3\r\nno!\r\n",
      );
      wrote();
      await rest;
      connection.send(tail);
    })();
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked") + "3\r\nabc\r\n");
  await answerStarted;
  await until(() => client.received().includes("no!"), 3_000);
  client.socket.write("zz\r\nmore bytes git sends\r\n");
  await delay(50);
  finishAnswer();
  const reply = await answer(client);
  assert.equal(reply.status, 403);
  assert.equal(reply.body.toString(), `3\r\nno!\r\n${tail}`);
  await client.closed;
  assert.ok(client.endAt !== undefined, "FIN");
  assert.equal(client.error, undefined, "no reset");
  const whole = edge.stamp("whole")!;
  assert.ok(edge.stamp("fin", whole)! - whole >= 250, "FIN after the linger");
  assert.equal(edge.observed[0]!.status, 403);
  assert.equal(edge.observed[0]!.ended, "complete");
  await until(() => edge.route.inFlight === 0, 2_000);

  // A local answer already started (GitHub's POST 401, mapped): bad framing
  // after it cuts git's side, the refusal already whole.
  upstream.onConnection = (connection) => {
    void connection
      .bodyBytes(8)
      .then(() =>
        connection.send(
          "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n",
        ),
      );
  };
  const local = await connect(edge);
  local.socket.write(postHead(edge.ticket(), "chunked") + "3\r\nabc\r\n");
  const refused = await answer(local);
  assert.equal(refused.body.toString(), marked("github-refused"));
  local.socket.write("zz\r\n");
  await local.closed;
  const names = edge.events
    .filter((event) => event.conn === 2)
    .map((event) => event.name);
  assert.ok(names.includes("whole"), names.join(","));
  assert.ok(
    names.includes("destroy") && !names.includes("fin"),
    names.join(","),
  );
  assert.equal(edge.observed[1]!.refused, "git-push-github-refused");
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

test("E-ticket (D19): a ticket past its TTL on a stubbed clock and one evicted by the per-client count fail the same check and get the same 401, byte for byte", async () => {
  let clock = 0;
  const tickets = createPushTickets({
    now: () => clock,
    ttlMs: 1_000,
    perClient: 2,
  });
  const edge = await startEdge({}, undefined, tickets);
  upstream.onConnection = (connection) =>
    void connection.head.then(() => connection.send(ADVERTISEMENT));
  const refusal = async (ticket: string) => {
    const client = await connect(edge);
    client.socket.write(infoHead(ticket));
    const parsed = await answer(client);
    await client.closed;
    return { parsed, bytes: client.received() };
  };
  // Expired: still the only ticket, its TTL passed on the stubbed clock.
  const expiring = edge.ticket();
  clock = 999;
  const live = await refusal(expiring);
  assert.equal(live.parsed.status, 200, "valid just before its TTL");
  clock = 1_000;
  const expired = await refusal(expiring);
  // Evicted: two newer tickets of the same client, inside the TTL.
  const evicting = edge.ticket();
  edge.ticket();
  edge.ticket();
  const evicted = await refusal(evicting);
  for (const one of [expired, evicted]) {
    assert.equal(one.parsed.status, 401);
    assert.equal(one.parsed.body.toString(), marked("ticket"));
  }
  assert.deepEqual(expired.bytes, evicted.bytes);
  assert.equal(upstream.connections.length, 1, "only the valid one went on");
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

test("E-vault: each vault refusal has its answer; a client gone during the vault wait frees the route slot, while the gate slot holds until the vault answers", async () => {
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
  // Task-1567 V9: the vault read takes no signal (as `git.credential`'s);
  // its gate slot lasts until the vault answers, after the client is gone.
  const edge = await startEdge();
  const record = edge.vault.record as IntegrationRecord;
  let release!: () => void;
  edge.vault.record = (signal) => {
    assert.equal(signal, undefined, "no abort signal on a vault call");
    return new Promise<IntegrationRecord>(
      (resolve) => (release = () => resolve(record)),
    );
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  await until(() => edge.vaultCalls.length === 1 && edge.route.inFlight === 1);
  assert.equal(edge.gate.size, 1);
  client.reset();
  await until(() => edge.route.inFlight === 0);
  assert.equal(edge.observed[0]!.ended, "client-closed");
  await delay(50);
  assert.equal(edge.gate.size, 1, "the gate slot holds while the vault works");
  release();
  await until(() => edge.gate.size === 0);
  await delay(50);
  assert.equal(upstream.connections.length, 0);
  assert.ok(edge.vaultCalls.every((call) => call.signal === undefined));
});

test("V9: a full credential gate answers busy 503 without a vault call; the slots are the client's own", async () => {
  const edge = await startEdge();
  const held: (() => void)[] = [];
  const holding = Array.from({ length: 8 }, () =>
    edge.gate.run(
      CLIENT_A.id,
      () => new Promise<void>((resolve) => held.push(resolve)),
    ),
  );
  for (const [path, head] of [
    ["push", postHead(edge.ticket(), "chunked")],
    ["fetch", infoHead(edge.ticket(), [], UPLOAD_INFO)],
  ] as const) {
    const client = await connect(edge);
    client.socket.write(head);
    const reply = await answer(client);
    assert.equal(reply.status, 503, path);
    assert.equal(reply.body.toString(), marked("busy"), path);
  }
  assert.equal(edge.vaultCalls.length, 0);
  assert.equal(upstream.connections.length, 0);
  // Another client's slots are separate.
  edge.admission = admitted(CLIENT_B);
  upstream.onConnection = (connection) => connection.send(ADVERTISEMENT);
  const other = await connect(edge);
  other.socket.write(infoHead(edge.ticket(CLIENT_B.id)));
  assert.equal((await answer(other)).status, 200);
  for (const resolve of held) resolve();
  await Promise.all(holding);
  assert.equal(edge.gate.size, 0);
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

test("E-bytes: chunked, CL and close-delimited answers come back byte-identical; a 204, and a 304 on GET and POST (D13), are whole at their head whatever their framing fields; 100 is dropped and 101 is 502", async () => {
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
  // Bodiless: whole at the head, then FIN (the request has ended), never a
  // reset. A 304 is forwarded, not mapped to moved, on GET and POST (D13).
  const bodiless: [string, "get" | "post", number][] = [
    ["HTTP/1.1 204 No Content\r\ncontent-length: 10\r\n\r\n", "post", 204],
    [
      "HTTP/1.1 204 No Content\r\ntransfer-encoding: chunked\r\n\r\n",
      "post",
      204,
    ],
    [
      "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n",
      "post",
      204,
    ],
    [
      'HTTP/1.1 304 Not Modified\r\ncache-control: no-cache\r\netag: "x"\r\ncontent-length: 7\r\n\r\n',
      "get",
      304,
    ],
    [
      "HTTP/1.1 304 Not Modified\r\ncache-control: no-cache\r\nset-cookie: s=1\r\n\r\n",
      "post",
      304,
    ],
  ];
  for (const [head, op, status] of bodiless) {
    const edge = await startEdge();
    upstream.onConnection = answerAfterBody(head);
    const client = await connect(edge);
    client.socket.write(
      op === "get"
        ? infoHead(edge.ticket())
        : postHead(edge.ticket(), 4) + "0000",
    );
    const reply = await answer(client);
    assert.equal(reply.status, status, head.split("\r\n")[0]);
    assert.equal(reply.body.length, 0);
    assert.equal(reply.field("connection"), "close");
    assert.ok(!client.received().toString().includes("100 Continue"));
    if (status === 304) {
      assert.equal(reply.field("cache-control"), "no-cache");
      assert.equal(reply.field("etag"), undefined);
      assert.equal(reply.field("set-cookie"), undefined);
      assert.equal(edge.observed[0]!.refused, undefined);
    }
    await client.closed;
    const whole = edge.stamp("whole");
    assert.ok(whole !== undefined);
    assert.ok(client.endAt !== undefined, "FIN");
    assert.equal(client.error, undefined, "no reset");
    assert.equal(edge.observed[0]!.status, status);
    assert.equal(edge.observed[0]!.ended, "complete");
    await until(() => edge.route.inFlight === 0, 2_000);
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

test("E-close (D-9): a close-delimited early 403 is whole at GitHub's EOF; git's FIN only after it; the upload keeps going without a reset", async ({
  onTestFinished,
}) => {
  const lingerMs = 1_500;
  const timers = manualTimers();
  const edge = await startEdge(
    { lingerMs },
    undefined,
    undefined,
    false,
    timers,
  );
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
  onTestFinished(() => flooding.stop());
  await until(() => client.endAt !== undefined);
  assert.ok(client.endAt! >= eofAt, "FIN after GitHub's EOF");
  assert.ok((edge.stamp("fin") ?? 0) >= eofAt);
  const reply = splitResponse(client.received())!;
  assert.equal(reply.status, 403);
  assert.equal(reply.body.toString(), "refused by rule\n");
  // The client never ends its side (F027). Check the scheduled drain
  // deadlines from whole (D40, D41), while letting real socket I/O run.
  await until(() => edge.stamp("whole") !== undefined);
  const linger = timers.pending().filter(({ ms }) => ms === lingerMs);
  assert.equal(linger.length, 1, "one linger timer");
  assert.equal(linger[0]!.due, lingerMs, "linger deadline from whole");
  const yieldIO = async () => {
    await immediate();
    await delay(5);
    await immediate();
  };
  timers.advance(lingerMs - 1, []);
  await yieldIO();
  assert.equal(edge.stamp("destroy"), undefined);
  assert.equal(edge.stamp("release"), undefined);
  assert.equal(client.closeAt, undefined);
  // The flood hasn't been stopped and the socket still accepts writes.
  assert.ok(!client.socket.destroyed && !client.socket.writableEnded);
  assert.equal(edge.route.inFlight, 1);

  timers.advance(1, [linger[0]!.handle]);
  const end = timers.pending().filter(({ ms }) => ms === 500);
  assert.equal(end.length, 1, "one destroy timer armed by finish");
  assert.equal(end[0]!.due, lingerMs + 500);
  assert.equal(edge.stamp("destroy"), undefined);
  timers.advance(499, []);
  await yieldIO();
  assert.equal(edge.stamp("destroy"), undefined);
  timers.advance(1, [end[0]!.handle]);
  const destroyed = edge.stamp("destroy");
  assert.ok(destroyed !== undefined, "destroyed by the edge at the deadline");

  await client.closed;
  await flooding.stop();
  await until(() => edge.route.inFlight === 0);
  const released = edge.stamp("release");
  assert.ok(released !== undefined && released >= destroyed);
  assert.equal(edge.stamp("request-end"), undefined, "the request never ended");
  assert.ok(
    client.error === undefined || client.error.at >= destroyed,
    `no reset while uploading after FIN: ${client.error?.code}`,
  );
  assert.ok(client.closeAt! >= destroyed, "closed only by that destroy");
  assert.ok(client.endAt !== undefined && client.endAt <= destroyed);
  assert.equal(edge.observed[0]!.ended, "complete");
  assert.deepEqual(timers.pending(), [], "route timers cleared at settle");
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

test("E-epipe (D15): GitHub reads 1 MiB, answers 403 and resets: git gets the whole 403 or a 502 within the grace + 1 s of the reset, never a reset or a partial answer; each run's outcome is recorded", async ({
  annotate,
}) => {
  const ANSWER = "2\r\nno\r\n0\r\n\r\n";
  const outcomes: string[] = [];
  for (let run = 0; run < 3; run++) {
    const edge = await startEdge();
    upstream.onConnection = (connection) => {
      void (async () => {
        await connection.bodyBytes(MIB);
        connection.send(
          `HTTP/1.1 403 Forbidden\r\ntransfer-encoding: chunked\r\n\r\n${ANSWER}`,
        );
        connection.kill();
      })();
    };
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), "chunked"));
    const flooding = flood(client.socket, 0x4000);
    const reply = await answer(client);
    const wholeAt = client.receivedAt(client.received().length)!;
    await flooding.stop();
    const killed = upstream.connections.at(-1)!.destroyedAt!;
    // No reset reached git before its answer was whole.
    assert.ok(
      client.error === undefined || client.error.at >= wholeAt,
      `reset before the answer: ${client.error?.code}`,
    );
    if (reply.status === 403) {
      assert.equal(reply.body.toString(), ANSWER, "byte parity");
      assert.equal(edge.observed[0]!.ended, "complete");
      outcomes.push("403 whole, byte parity");
    } else {
      assert.equal(reply.status, 502);
      assert.equal(reply.body.toString(), marked("upstream"));
      const ms = edge.stamp("whole")! - killed;
      assert.ok(ms <= 250 + 1_000, `502 ${ms} ms after the reset`);
      outcomes.push(`502 ${Math.round(ms)} ms after the reset`);
    }
    await annotate(`E-epipe run ${run + 1}: ${outcomes.at(-1)}`);
    await edge.close();
  }
  const edge = await startEdge();
  upstream.onConnection = (connection) => {
    void connection.bodyBytes(64 * 1024).then(() => connection.kill());
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  const reply = await answer(client);
  const wholeAt = client.receivedAt(client.received().length)!;
  await flooding.stop();
  assert.equal(reply.status, 502);
  assert.equal(reply.body.toString(), marked("upstream"));
  assert.ok(client.error === undefined || client.error.at >= wholeAt);
  const ms = edge.stamp("whole")! - upstream.connections.at(-1)!.destroyedAt!;
  assert.ok(ms <= 250 + 1_000, `${ms} ms`);
  await annotate(
    `E-epipe reset without an answer: 502 ${Math.round(ms)} ms after the reset`,
  );
});

// --- E-race (§2.5) ------------------------------------------------------

const FORBIDDEN_2 = "HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno";

/**
 * GitHub's 403 `delay` ms after the cap crossing. `stalled` forces the
 * route's grace timer and GitHub's readable head into one loop turn (V1
 * E-race, F7): at the cap, a marker timer with the same delay is armed just
 * before the route's grace timer; in the next check phase the head is sent
 * and the loop is blocked past the grace. On resume both timers are due in
 * the timers phase, the head is read in the poll phase, and the route's
 * `setImmediate` re-check runs after it. `order` holds the route's stamps
 * and the markers, names only.
 */
async function raceAt(delay: number | "stalled") {
  const edge = await startEdge({ maxBytes: MIB });
  upstream.onConnection = () => {};
  const order: string[] = [];
  let capAt = 0;
  let unblockedAt = 0;
  let fire: (() => void) | undefined;
  const capSeen = new Promise<void>((resolve) => (fire = resolve));
  const original = edge.events.push.bind(edge.events);
  edge.events.push = (...events: GitPushEvent[]) => {
    const n = original(...events);
    for (const event of events) {
      order.push(event.name);
      if (event.name !== "cap") continue;
      capAt = event.at;
      fire?.();
      if (delay !== "stalled") continue;
      setTimeout(() => {
        order.push("marker-timer");
        setImmediate(() => order.push("marker-immediate"));
      }, 250);
      setImmediate(() => {
        upstream.connections.at(-1)!.send(FORBIDDEN_2);
        const until = performance.now() + 400;
        while (performance.now() < until);
        unblockedAt = performance.now();
        order.push("unblocked");
      });
    }
    return n;
  };
  const client = await connect(edge);
  client.socket.write(postHead(edge.ticket(), "chunked"));
  const flooding = flood(client.socket, 0x4000);
  await capSeen;
  if (delay !== "stalled") {
    await new Promise((resolve) => setTimeout(resolve, delay));
    upstream.connections.at(-1)!.send(FORBIDDEN_2);
  }
  const reply = await answer(client);
  await flooding.stop();
  // Payload counted upstream, and the raw bytes GitHub read.
  const payload = edge.observed[0]!.request;
  const raw = upstream.connections.at(-1)!.body().length;
  await edge.close();
  return {
    status: reply.status,
    payload,
    raw,
    order,
    blockedMs: unblockedAt - capAt,
  };
}

test("E-race: GitHub's 403 at 0, 100 and 240 ms after the cap crossing wins; with the grace timer due in the same turn as the head, the setImmediate re-check still sees it; at 300 ms it is a local 413 within cap + 64 KiB", async ({
  annotate,
}) => {
  for (const delay of [0, 100, 240])
    assert.equal((await raceAt(delay)).status, 403, `${delay} ms`);
  for (let run = 0; run < 3; run++) {
    const stalled = await raceAt("stalled");
    const at = (name: string) => stalled.order.indexOf(name);
    const shown = stalled.order
      .filter((name) =>
        [
          "cap",
          "unblocked",
          "marker-timer",
          "upstream-head",
          "answer",
          "marker-immediate",
        ].includes(name),
      )
      .join(" > ");
    await annotate(
      `E-race stalled run ${run + 1}: ${stalled.status}, blocked ${Math.round(stalled.blockedMs)} ms, ${shown}`,
    );
    assert.ok(stalled.blockedMs >= 250, "blocked past the grace");
    // The grace was due before the head was read, and the re-check after.
    assert.ok(
      at("marker-timer") >= 0 && at("marker-timer") < at("upstream-head"),
      shown,
    );
    assert.ok(at("upstream-head") < at("marker-immediate"), shown);
    assert.equal(stalled.status, 403, shown);
  }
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

/**
 * Holds the route's body writes to github.com (write → false, no drain)
 * until `release()`: GitHub's TLS writer falling behind git, made exact.
 * Only that connection is wrapped; its head goes on at once. `restore()`
 * puts `tls.connect` back.
 */
function holdGithubWrites() {
  const real = tls.connect;
  let holding = true;
  let up: tls.TLSSocket | undefined;
  const held: [Buffer, ((err?: Error | null) => void) | undefined][] = [];
  const spy = vi.spyOn(tls, "connect").mockImplementation(((
    ...args: Parameters<typeof tls.connect>
  ) => {
    const socket = real(...args);
    const options = args[0] as tls.ConnectionOptions | undefined;
    if (options?.servername !== "github.com") return socket;
    up = socket;
    const write = socket.write.bind(socket) as (
      chunk: Buffer,
      callback?: (err?: Error | null) => void,
    ) => boolean;
    let writes = 0;
    socket.write = ((
      chunk: Buffer,
      callback?: (err?: Error | null) => void,
    ) => {
      if (writes++ === 0 || !holding) return write(chunk, callback);
      held.push([chunk, callback]);
      return false;
    }) as typeof socket.write;
    return socket;
  }) as typeof tls.connect);
  return {
    release() {
      holding = false;
      for (const [chunk, callback] of held.splice(0))
        up?.write(chunk, callback);
      up?.emit("drain");
    },
    restore: () => spy.mockRestore(),
  };
}

test("E-race (Task-1563): client chunks already queued in the tracker when the cap is crossed never go on; GitHub holds a byte-exact prefix of git's request and git gets the local 413", async ({
  annotate,
  task,
}) => {
  const maxBytes = 96 * 1024;
  let edgeSide: tls.TLSSocket | undefined;
  let tracker: Transform | undefined;
  let ingressBytes = 0;
  let largestRead = 0;
  let queuedAtCap = 0;
  let largestReadAtCap = 0;
  const edge = await startEdge({ maxBytes }, (socket) => {
    edgeSide = socket;
    const pipe = socket.pipe.bind(socket);
    socket.pipe = (destination, options) => {
      assert.ok(destination instanceof Transform);
      tracker = destination;
      return pipe(destination, options);
    };
    socket.prependListener("data", (data: Buffer) => {
      if (!tracker) return;
      ingressBytes += data.length;
      largestRead = Math.max(largestRead, data.length);
    });
  });
  edge.onEvent = (event) => {
    if (event.name !== "cap") return;
    queuedAtCap = tracker!.writableLength;
    largestReadAtCap = largestRead;
  };
  upstream.onConnection = () => {};
  const hold = holdGithubWrites();
  try {
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), "chunked"));
    // Write the same 1000-byte chunk units. A write callback alone doesn't
    // imply a TLS read at the edge, so wait for actual ingress in both stages.
    const payload = randomBytes(256 * 1000);
    const units = Array.from({ length: 256 }, (_, i) =>
      Buffer.concat([
        Buffer.from("3e8\r\n"),
        payload.subarray(i * 1000, (i + 1) * 1000),
        Buffer.from("\r\n"),
      ]),
    );
    const unitBytes = units[0]!.length;
    let issued = 0;
    let stop = false;
    const writeNext = () =>
      new Promise<void>((done) =>
        client.socket.write(units[issued++]!, () => done()),
      );
    const deadline = performance.now() + 10_000;
    const beforeRelease = (check: () => boolean) =>
      until(check, deadline - performance.now());
    const admitNext = async () => {
      await writeNext();
      await beforeRelease(
        () =>
          ingressBytes === issued * unitBytes ||
          tracker?.writableNeedDrain === true,
      );
    };
    await beforeRelease(
      () => edge.stamp("upstream-connect") !== undefined && !!tracker,
    );
    assert.ok(edgeSide && tracker);

    // Pause ingress at the checkpoint: the real upstream is stalled and the
    // tracker's readable queue is full, but none of the cap-crossing units
    // have even been sent yet.
    for (let i = 0; i < 80; i++) await admitNext();
    assert.equal(ingressBytes, issued * unitBytes);
    assert.ok(tracker.readableLength >= tracker.readableHighWaterMark);
    edgeSide.pause();
    assert.equal(edgeSide.readableFlowing, false);
    const stalled = edge.route.connections()[0]!.payload;
    assert.equal(edge.stamp("cap"), undefined, "no cap while GitHub is held");
    assert.ok(stalled > 0 && stalled < maxBytes - 16 * 1024, `${stalled}`);

    // Now let the actual pipe pause its source when the tracker fills. The
    // full writable queue, not pending client writes, must span the cap.
    edgeSide.resume();
    while (!tracker.writableNeedDrain && issued < units.length)
      await admitNext();
    assert.equal(edgeSide.readableFlowing, false, "the tracker paused ingress");
    assert.equal(
      edge.stamp("cap"),
      undefined,
      "the queued data has not crossed yet",
    );
    const queuedBeforeRelease = tracker.writableLength;
    const trackedBeforeRelease = edge.route.connections()[0]!.payload;
    const queuedPayload =
      Math.floor((queuedBeforeRelease - largestRead) / unitBytes) * 1000;
    assert.ok(
      trackedBeforeRelease + queuedPayload > maxBytes,
      "unprocessed tracker bytes span the cap",
    );

    hold.release();
    const writing = (async () => {
      while (
        issued < units.length &&
        !stop &&
        !client.socket.destroyed &&
        !client.socket.writableEnded
      )
        await writeNext();
    })();
    const reply = await answer(client);
    stop = true;
    assert.equal(reply.status, 413);
    assert.equal(reply.body.toString(), marked("too-large"));
    assert.ok(edge.stamp("cap") !== undefined);
    assert.ok(
      queuedAtCap > largestReadAtCap,
      "other bytes were still in the tracker at the crossing",
    );
    assert.equal(edge.stamp("upstream-head"), undefined);
    const github = upstream.connections.at(-1)!;
    await github.closed;
    const got = github.body();
    const sent = Buffer.concat(units.slice(0, issued));
    let same = 0;
    while (same < got.length && got[same] === sent[same]) same++;
    assert.equal(
      same,
      got.length,
      `GitHub's ${got.length} body bytes leave git's request at ${same}`,
    );
    assert.ok(edge.observed[0]!.request <= maxBytes);
    await writing;
    task.meta.queueWitness = {
      stalled,
      trackedBeforeRelease,
      queuedBeforeRelease,
      queuedAtCap,
      largestReadAtCap,
      upstreamBodyBytes: got.length,
    };
    await annotate(
      JSON.stringify(task.meta.queueWitness),
      "Git cap queue witness",
    );
  } finally {
    hold.restore();
  }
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

/**
 * One message and the client's FIN right after its last byte (D17). `held`:
 * the whole request in one write while the vault answers 100 ms later, so
 * it waits after the head. `queued`: 2 MiB, FIN once written, while GitHub
 * reads nothing for 300 ms, so the tail waits behind the upstream. `cut`
 * sends all but the last byte, a genuinely incomplete message.
 */
async function finAfterBody(
  framing: "chunked" | "length",
  how: "held" | "queued",
  cut: boolean,
) {
  const edge = await startEdge();
  const record = edge.vault.record as IntegrationRecord;
  if (how === "held")
    edge.vault.record = async () => {
      await delay(100);
      return record;
    };
  const payload = randomBytes(how === "held" ? 4096 : 2 * MIB);
  const body =
    framing === "chunked"
      ? chunkedBody(payload, [64 * 1024 - 7, 5000, 1])
      : payload;
  upstream.onConnection = (connection) => {
    if (how === "queued") {
      connection.socket.pause();
      setTimeout(() => connection.socket.resume(), 300);
    }
    answerAfterBody("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok")(
      connection,
    );
  };
  const client = await connect(edge);
  const head = postHead(
    edge.ticket(),
    framing === "chunked" ? "chunked" : body.length,
  );
  const sent = cut ? body.subarray(0, -1) : body;
  await new Promise<void>((resolve) =>
    client.socket.write(Buffer.concat([Buffer.from(head), sent]), () =>
      resolve(),
    ),
  );
  client.socket.end();
  await client.closed;
  await until(() => edge.route.inFlight === 0);
  return { edge, client, payload, body, sent };
}

for (const framing of ["chunked", "length"] as const)
  for (const how of ["held", "queued"] as const) {
    test(`E-gate (D17): a whole ${framing} message with the client's FIN at once, ${how}, is answered, and GitHub gets every byte`, async () => {
      const { edge, client, body } = await finAfterBody(framing, how, false);
      const parsed = splitResponse(client.received());
      assert.ok(
        parsed,
        `an answer: ${JSON.stringify(edge.events.map((e) => e.name))}`,
      );
      assert.equal(parsed.status, 200);
      assert.equal(parsed.body.toString(), "ok");
      assert.equal(upstream.connections.length, 1);
      assert.equal(sha(upstream.connections[0]!.body()), sha(body));
      assert.equal(edge.observed[0]!.ended, "complete");
      assert.equal(edge.stamp("destroy"), undefined, "never cut");
      assert.ok(edge.stamp("request-end") !== undefined);
    });
    test(`E-gate (D17 control): a ${framing} message one byte short with the client's FIN, ${how}, is cut: no answer, GitHub never gets its end`, async () => {
      const { edge, client, sent } = await finAfterBody(framing, how, true);
      assert.equal(client.received().length, 0);
      assert.equal(edge.observed[0]!.ended, "client-closed");
      assert.equal(edge.stamp("request-end"), undefined);
      if (how === "held") {
        // Decided at the FIN, as before: no GitHub contact at all.
        assert.equal(upstream.connections.length, 0);
        return;
      }
      const got = upstream.connections[0]!.body();
      assert.ok(got.length <= sent.length);
      if (framing === "chunked")
        assert.notEqual(got.subarray(-5).toString(), "0\r\n\r\n");
    });
  }

// --- write callbacks: F006 (answer origin), F002 (progress) -------------

/**
 * A fake for a client write that completes asynchronously: the bytes go
 * out at once, the caller's write callback fires `ms` later.
 */
function deferWriteCallbacks(ms: number) {
  return (socket: tls.TLSSocket): void => {
    const write = socket.write.bind(socket) as (...args: unknown[]) => boolean;
    socket.write = ((data: unknown, a?: unknown, b?: unknown) => {
      const callback = [a, b].find((x) => typeof x === "function") as
        ((err?: Error | null) => void) | undefined;
      if (!callback) return write(data, a, b);
      const later = (err?: Error | null) => setTimeout(() => callback(err), ms);
      return typeof a === "function"
        ? write(data, later)
        : write(data, a, later);
    }) as typeof socket.write;
  };
}

test("F006: with client write callbacks landing after GitHub's close, a mapped local refusal still ends complete with a FIN, as does a pre-head 400; a forwarded answer cut short is still upstream-truncated", async () => {
  const mapped: [string, "get" | "post", string, string][] = [
    [
      "GET 403",
      "get",
      "HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno",
      "no-push",
    ],
    [
      "POST 401",
      "post",
      "HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n",
      "github-refused",
    ],
    [
      "POST 302",
      "post",
      "HTTP/1.1 302 Found\r\nlocation: x\r\ncontent-length: 0\r\n\r\n",
      "moved",
    ],
    [
      "GET 200, wrong type",
      "get",
      "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 0\r\n\r\n",
      "upstream",
    ],
  ];
  for (const [name, op, response, code] of mapped) {
    const edge = await startEdge({}, deferWriteCallbacks(30));
    upstream.onConnection = answerAfterBody(response);
    const client = await connect(edge);
    client.socket.write(
      op === "get"
        ? infoHead(edge.ticket())
        : postHead(edge.ticket(), "chunked") + "0\r\n\r\n",
    );
    const reply = await answer(client);
    assert.equal(
      reply.body.toString(),
      marked(code as Parameters<typeof marked>[0]),
      name,
    );
    await client.closed;
    const names = edge.events.map((event) => event.name);
    assert.equal(edge.observed[0]!.refused, `git-push-${code}`, name);
    assert.equal(
      edge.observed[0]!.ended,
      "complete",
      `${name}: ${names.join(">")}`,
    );
    assert.ok(client.endAt !== undefined, `${name}: FIN`);
    assert.equal(client.error, undefined, `${name}: no reset`);
    assert.ok(names.indexOf("fin") > names.indexOf("whole"), names.join(">"));
    const destroy = names.indexOf("destroy");
    assert.ok(destroy < 0 || destroy > names.indexOf("fin"), names.join(">"));
    await until(() => edge.route.inFlight === 0, 2_000);
    await edge.close();
  }
  // Pre-head local answer: GitHub connected, no head yet, bad framing.
  {
    const edge = await startEdge({}, deferWriteCallbacks(30));
    upstream.onConnection = () => {};
    const before = upstream.connections.length;
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), "chunked") + "3\r\nabc\r\n");
    await until(() => upstream.connections.length > before, 3_000);
    await upstream.connections.at(-1)!.bodyBytes(8);
    client.socket.write("zz\r\n");
    const reply = await answer(client);
    assert.equal(reply.status, 400);
    await client.closed;
    assert.equal(edge.observed[0]!.ended, "complete");
    assert.ok(client.endAt !== undefined, "pre-head 400: FIN");
    await edge.close();
  }
  // Forwarded and cut short: truncated, git's side destroyed, never ended.
  {
    const edge = await startEdge({}, deferWriteCallbacks(30));
    upstream.onConnection = (connection) => {
      void connection.lastChunk.then(() => {
        connection.send(
          "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n10\r\nonly a part",
        );
        setTimeout(() => connection.kill(), 50);
      });
    };
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), "chunked") + "0\r\n\r\n");
    await client.closed;
    const names = edge.events.map((event) => event.name);
    assert.equal(edge.observed[0]!.ended, "upstream-truncated");
    assert.ok(
      !names.includes("fin") && names.includes("destroy"),
      names.join(">"),
    );
    await until(() => edge.route.inFlight === 0, 2_000);
    await edge.close();
  }
});

/**
 * GitHub answers `response` once the request is in, then (after 1 ms)
 * resets the TCP connection or closes it (TLS close and FIN).
 */
function answerThen(response: string, how: "reset" | "close") {
  return (connection: UpstreamConnection): void => {
    void (async () => {
      const head = await connection.head;
      const length = /^content-length: (\d+)$/im.exec(head)?.[1];
      if (length) await connection.bodyBytes(Number(length));
      connection.send(response);
      setTimeout(
        () => (how === "reset" ? connection.reset() : connection.kill()),
        1,
      );
    })();
  };
}

test("F011: a forwarded bodiless answer (304 GET, 304 POST, 204 POST) whose client write callback lands after GitHub's reset is complete: whole, then FIN, never destroyed; a framed answer whole before the reset too; one cut short, or a close-delimited one reset, stays upstream-truncated", async () => {
  type Run = [
    name: string,
    op: "get" | "post",
    response: string,
    how: "reset" | "close",
    deferMs: number,
  ];
  const head304 =
    'HTTP/1.1 304 Not Modified\r\ncache-control: no-cache\r\netag: "x"\r\n\r\n';
  const head204 = "HTTP/1.1 204 No Content\r\n\r\n";
  const complete: Run[] = [
    ["304 GET, reset, deferred", "get", head304, "reset", 30],
    ["304 POST, reset, deferred", "post", head304, "reset", 30],
    ["204 POST, reset, deferred", "post", head204, "reset", 30],
    // Controls: an immediate callback, and GitHub's FIN.
    ["304 GET, reset, immediate", "get", head304, "reset", 0],
    ["204 POST, reset, immediate", "post", head204, "reset", 0],
    ["304 POST, FIN, deferred", "post", head304, "close", 30],
    ["204 POST, FIN, deferred", "post", head204, "close", 30],
    // Siblings: framed answers whose last bytes arrived before the reset.
    [
      "chunked 403 POST, reset, deferred",
      "post",
      "HTTP/1.1 403 Forbidden\r\ntransfer-encoding: chunked\r\n\r\n2\r\nno\r\n0\r\n\r\n",
      "reset",
      30,
    ],
    [
      "CL 403 POST, reset, deferred",
      "post",
      "HTTP/1.1 403 Forbidden\r\ncontent-length: 2\r\n\r\nno",
      "reset",
      30,
    ],
  ];
  for (const [name, op, response, how, deferMs] of complete) {
    const edge = await startEdge(
      {},
      deferMs ? deferWriteCallbacks(deferMs) : undefined,
    );
    upstream.onConnection = answerThen(response, how);
    const client = await connect(edge);
    client.socket.write(
      op === "get"
        ? infoHead(edge.ticket())
        : postHead(edge.ticket(), 4) + "0000",
    );
    const reply = await answer(client);
    await client.closed;
    const names = edge.events.map((event) => event.name).join(">");
    const status = Number(response.slice(9, 12));
    assert.equal(reply.status, status, name);
    const body = response.slice(response.indexOf("\r\n\r\n") + 4);
    assert.equal(reply.body.toString(), body, `${name}: byte parity`);
    const record = edge.observed[0]!;
    assert.equal(record.ended, "complete", `${name}: ${names}`);
    assert.equal(record.status, status, name);
    assert.equal(record.refused, undefined, name);
    assert.equal(record.response, body.length, `${name}: response bytes`);
    assert.equal(record.request, op === "post" ? 4 : 0, `${name}: request`);
    assert.ok(client.endAt !== undefined, `${name}: FIN`);
    assert.equal(client.error, undefined, `${name}: no reset`);
    const at = (event: string) => names.split(">").indexOf(event);
    assert.ok(at("whole") >= 0 && at("fin") > at("whole"), `${name}: ${names}`);
    assert.ok(at("destroy") < 0 || at("destroy") > at("fin"), names);
    // A deferred reset lands before the head's write callback: no EOF.
    if (how === "reset" && deferMs)
      assert.ok(at("upstream-eof") < 0, `${name}: RST, not FIN: ${names}`);
    await until(() => edge.route.inFlight === 0, 2_000);
    await edge.close();
  }
  // Genuinely cut short, with the same deferral (receive-pack answers are
  // forwarded): a CL answer missing bytes, and a close-delimited one, whose
  // end only GitHub's EOF could prove.
  const cut: [string, string][] = [
    ["CL 200 short", "HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nabc"],
    ["close-delimited 403", "HTTP/1.1 403 Forbidden\r\n\r\nno"],
  ];
  for (const [name, response] of cut) {
    const edge = await startEdge({}, deferWriteCallbacks(30));
    upstream.onConnection = answerThen(response, "reset");
    const client = await connect(edge);
    client.socket.write(postHead(edge.ticket(), 4) + "0000");
    // Cut at once, not left to the idle timer.
    await until(() => edge.observed[0]?.ended !== undefined, 3_000);
    assert.equal(edge.observed[0]!.ended, "upstream-truncated", name);
    await client.closed;
    const names = edge.events.map((event) => event.name);
    assert.ok(
      !names.includes("fin") && !names.includes("whole"),
      `${name}: ${names.join(">")}`,
    );
    assert.ok(names.includes("destroy"), name);
    await until(() => edge.route.inFlight === 0, 2_000);
    await edge.close();
  }
});

test("progressSink: each completed socket write reports progress without a drain; the socket's own flow control holds and the sink keeps no byte", async () => {
  const completions: (() => void)[] = [];
  const socket = new Writable({
    highWaterMark: 4 * 1024,
    write(_chunk, _encoding, callback) {
      completions.push(() => callback());
    },
  });
  let drains = 0;
  socket.on("drain", () => drains++);
  let written = 0;
  const sink = progressSink(socket, () => written++);
  const source = new Readable({ read() {} });
  for (let i = 0; i < 16; i++) source.push(Buffer.alloc(1024, i));
  source.push(null);
  source.pipe(sink);
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  await tick();
  let completed = 0;
  while (completions.length) {
    assert.ok(socket.writableLength <= 5 * 1024, `${socket.writableLength}`);
    // At most the chunk the socket already holds, its callback waiting for
    // the socket's drain; nothing queued in the sink itself.
    assert.ok(sink.writableLength <= 1024, `${sink.writableLength}`);
    completions.shift()!();
    completed++;
    assert.equal(written, completed, "one progress per completed write");
    await tick();
  }
  assert.equal(completed, 16);
  assert.ok(drains < written / 2, `${drains} drains, ${written} writes`);
});

/**
 * A fake for a slow reader on the client socket: each write the socket
 * hands down completes `ms` later (never, if undefined). The socket's own
 * queue, `drain` and flow control are unchanged. It stamps each completion
 * and each `drain`, so a test can show the timing it relies on.
 */
function slowCompletions(ms: number | undefined) {
  const stamps = { completions: [] as number[], drains: [] as number[] };
  const fake = (socket: tls.TLSSocket): void => {
    const later =
      (callback: (err?: Error | null) => void) => (err?: Error | null) => {
        if (ms === undefined) return;
        setTimeout(() => {
          stamps.completions.push(performance.now());
          callback(err);
        }, ms);
      };
    const write = socket._write.bind(socket);
    const writev = socket._writev!.bind(socket);
    socket._write = (chunk, encoding, callback) =>
      write(chunk, encoding, later(callback));
    socket._writev = (chunks, callback) => writev(chunks, later(callback));
    socket.on("drain", () => stamps.drains.push(performance.now()));
  };
  return { fake, stamps };
}

/** The longest gap between `from`, the stamps and `to`. */
function longestGap(from: number, stamps: number[], to: number): number {
  const points = [from, ...stamps.filter((at) => at > from && at < to), to];
  let longest = 0;
  for (let i = 1; i < points.length; i++)
    longest = Math.max(longest, points[i]! - points[i - 1]!);
  return longest;
}

test("E-time (F002): an answer whose client writes complete slower than the idle bound per drain, but faster per write, is not cut; with no write completing it is", async () => {
  const idleMs = 450;
  const data = randomBytes(256 * 1024);
  const body = chunkedBody(data, [1000]);
  const respond = (connection: UpstreamConnection) => {
    void connection.bodyBytes(4).then(async () => {
      connection.send("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n");
      // One small TLS record per write, so the edge queues many per drain.
      await writeRaceFree(connection.socket, body, 1024);
    });
  };
  // Each write completes 300 ms after it goes down: the first of a queue
  // alone, the rest together, then the drain; drains are about 600 ms
  // apart, and GitHub's bytes are read only after one.
  const slow = slowCompletions(300);
  const moving = await startEdge({ idleMs }, slow.fake);
  upstream.onConnection = respond;
  let client = await connect(moving);
  client.socket.write(postHead(moving.ticket(), 4) + "0000");
  const reply = await answer(client, 30_000);
  assert.equal(sha(reply.body), sha(body), "byte parity");
  // The edge's own last write callback comes 300 ms after the bytes.
  await client.closed;
  assert.equal(moving.observed[0]!.ended, "complete");
  const started = moving.stamp("answer")!;
  const whole = moving.stamp("whole")!;
  const { completions, drains } = slow.stamps;
  const drainGap = longestGap(started, drains, whole);
  const writeGap = longestGap(started, completions, whole);
  // The timing this relies on: drains alone would leave the idle bound
  // passing mid-answer; write callbacks keep it moving.
  assert.ok(drainGap > idleMs, `longest drain gap ${Math.round(drainGap)} ms`);
  assert.ok(writeGap < idleMs, `longest write gap ${Math.round(writeGap)} ms`);
  assert.ok(
    whole - started > 2 * idleMs,
    `took ${Math.round(whole - started)} ms`,
  );
  await moving.close();

  // Truly idle: nothing completes, so no write callback, drain or read.
  const idle = await startEdge({ idleMs }, slowCompletions(undefined).fake);
  upstream.onConnection = respond;
  client = await connect(idle);
  client.socket.write(postHead(idle.ticket(), 4) + "0000");
  await until(() => idle.observed[0]?.ended !== undefined, 10_000);
  assert.equal(idle.observed[0]!.ended, "timeout");
  const cut = idle.stamp("destroy")! - idle.stamp("answer")!;
  assert.ok(cut >= idleMs - 20, `cut after ${Math.round(cut)} ms`);
}, 40_000);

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

// --- Task-1567 V3: fetch and the per-request credential -------------------

const UPLOAD_ADVERTISEMENT = Buffer.from(
  "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-advertisement\r\ncontent-length: 4\r\n\r\n0000",
);
const UPLOAD_TYPE = "application/x-git-upload-pack-request";
const userAuthorization = (edge: Edge) =>
  `Basic ${Buffer.from(`${LOGIN}:${edge.token}`).toString("base64")}`;
const PAT_AUTHORIZATION = `Basic ${Buffer.from(`${PAT_LOGIN}:${PAT_TOKEN}`).toString("base64")}`;
const INSTALLATION_AUTHORIZATION = `Basic ${Buffer.from(`x-access-token:${INSTALLATION_TOKEN}`).toString("base64")}`;
const patRecord = (githubUserId = GITHUB_ID): IntegrationRecord => ({
  ok: true,
  credential: encodeGithubPatRecord({
    login: PAT_LOGIN,
    githubUserId,
    tokenKind: "classic",
    token: PAT_TOKEN,
    addedAt: 1,
  }),
});
/** Every secret a log line or refusal must never hold. */
const secretsOf = (edge: Edge) => [
  edge.token,
  PAT_TOKEN,
  INSTALLATION_TOKEN,
  Buffer.from(`${LOGIN}:${edge.token}`).toString("base64"),
  Buffer.from(`${PAT_LOGIN}:${PAT_TOKEN}`).toString("base64"),
  Buffer.from(`x-access-token:${INSTALLATION_TOKEN}`).toString("base64"),
];

/** One request through the route; GitHub answers `response` when asked. */
async function through(
  edge: Edge,
  head: string,
  response: Buffer | string = ADVERTISEMENT,
  body?: Buffer,
) {
  upstream.onConnection = answerAfterBody(response);
  const before = upstream.connections.length;
  const client = await connect(edge);
  client.socket.write(body ? Buffer.concat([Buffer.from(head), body]) : head);
  const reply = await answer(client);
  const opened = upstream.connections.slice(before);
  const authorization =
    opened.length === 1
      ? /^authorization: (.*)$/im.exec(await opened[0]!.head)?.[1]
      : undefined;
  return { reply, opened: opened.length, authorization };
}

test("V3: uncovered push and fetch carry the proven PAT; GitHub sees only that credential", async () => {
  const edge = await startEdge({}, undefined, undefined, true);
  edge.vault.pat = patRecord();
  edge.coverage = "uncovered";
  for (const [what, head, response] of [
    ["push info/refs", infoHead(edge.ticket()), ADVERTISEMENT],
    [
      "fetch info/refs",
      infoHead(edge.ticket(), [], UPLOAD_INFO),
      UPLOAD_ADVERTISEMENT,
    ],
  ] as const) {
    const run = await through(edge, head, response);
    assert.equal(run.reply.status, 200, what);
    assert.equal(run.authorization, PAT_AUTHORIZATION, what);
  }
  const pack = Buffer.from("0000");
  const run = await through(
    edge,
    postHead(edge.ticket(), pack.length, [], UPLOAD, UPLOAD_TYPE),
    "HTTP/1.1 200 OK\r\ncontent-type: application/x-git-upload-pack-result\r\ncontent-length: 4\r\n\r\n0008",
    pack,
  );
  assert.equal(run.reply.status, 200);
  assert.equal(run.authorization, PAT_AUTHORIZATION);
  assert.ok(upstream.connections.length >= 3);
  const firstPath = /^(\S+) (\S+)/.exec(
    await upstream.connections.at(-1)!.head,
  )!;
  assert.deepEqual(
    [firstPath[1], firstPath[2]],
    ["POST", `/${OWNER}/${REPO}.git/git-upload-pack`],
  );
  assert.deepEqual(
    edge.observed.map((one) => one.credential),
    ["pat", "pat", "pat"],
  );
  assert.deepEqual(edge.coverageCalls, [edge.token, edge.token, edge.token]);
  assert.equal(
    edge.vaultCalls.filter((call) => call.method === "githubToken").length,
    0,
  );
});

test("V3: a covered push uses the user's token, a covered fetch a read installation token (switch on or off); never an installation token for push", async () => {
  for (const switchOn of [true, false]) {
    const edge = await startEdge({}, undefined, undefined, switchOn);
    edge.vault.pat = patRecord();
    edge.coverage = "covered";
    const push = await through(edge, infoHead(edge.ticket()));
    assert.equal(push.authorization, userAuthorization(edge));
    const fetch = await through(
      edge,
      infoHead(edge.ticket(), [], UPLOAD_INFO),
      UPLOAD_ADVERTISEMENT,
    );
    assert.equal(fetch.reply.status, 200);
    assert.equal(fetch.authorization, INSTALLATION_AUTHORIZATION);
    assert.deepEqual(
      edge.observed.map((one) => one.credential),
      ["user", "installation"],
    );
    assert.equal(
      edge.vaultCalls.filter((call) => call.method === "githubToken").length,
      1,
      "githubToken only for the fetch",
    );
    if (!switchOn) {
      assert.equal(edge.coverageCalls.length, 0, "switch off: no C′");
      assert.equal(
        edge.vaultCalls.filter((call) => call.integration === "github-pat")
          .length,
        0,
        "switch off: no PAT read",
      );
    }
    await edge.close();
  }
});

test("V3: C′ unknown and an unproven PAT refuse before any upstream connection; an unknown push uses the user's token", async () => {
  const cases: [
    string,
    (edge: Edge) => void,
    "push" | "fetch",
    Parameters<typeof gitPushRefusal>[0] | "user",
  ][] = [
    [
      "fetch, unknown",
      (edge) => (edge.coverage = "unknown"),
      "fetch",
      "coverage-unknown",
    ],
    ["push, unknown", (edge) => (edge.coverage = "unknown"), "push", "user"],
    [
      "push, another account",
      (edge) => {
        edge.coverage = "uncovered";
        edge.vault.pat = patRecord(GITHUB_ID + 1);
      },
      "push",
      "pat-other-user",
    ],
    [
      "fetch, id-less legacy U",
      (edge) => {
        edge.coverage = "uncovered";
        edge.vault.record = {
          ok: true,
          credential: JSON.stringify({
            kind: "github-oauth",
            login: LOGIN,
            accessToken: edge.token,
          }),
        };
      },
      "fetch",
      "identity-unproven",
    ],
    [
      "push, U absent with an uncovered PAT",
      (edge) => {
        edge.coverage = "uncovered";
        edge.vault.record = { ok: false, absent: true };
      },
      "push",
      "not-connected",
    ],
  ];
  for (const [what, prepare, service, expected] of cases) {
    const edge = await startEdge({}, undefined, undefined, true);
    edge.vault.pat = patRecord();
    prepare(edge);
    const run = await through(
      edge,
      service === "push"
        ? infoHead(edge.ticket())
        : infoHead(edge.ticket(), [], UPLOAD_INFO),
    );
    if (expected === "user") {
      assert.equal(run.authorization, userAuthorization(edge), what);
    } else {
      assert.equal(run.reply.status, gitPushRefusal(expected).status, what);
      assert.equal(run.reply.body.toString(), marked(expected), what);
      assert.equal(run.opened, 0, `${what}: no upstream`);
      assert.equal(edge.observed[0]!.refused, `git-push-${expected}`, what);
      assert.equal(edge.observed[0]!.credential, undefined, what);
    }
    await edge.close();
  }
});

test("V3: the switch off with an uncovered fetch is `uncovered`, reading neither the PAT nor C′", async () => {
  const edge = await startEdge();
  edge.vault.pat = patRecord();
  edge.vault.token = { ok: false, denied: true };
  const run = await through(edge, infoHead(edge.ticket(), [], UPLOAD_INFO));
  assert.equal(run.reply.status, 404);
  assert.equal(run.reply.body.toString(), marked("uncovered"));
  assert.equal(run.opened, 0);
  assert.equal(edge.coverageCalls.length, 0);
  assert.deepEqual(
    edge.vaultCalls.map((call) => call.integration ?? call.method),
    ["github", "githubToken"],
  );
});

test("V3: GitHub's 401, 403 and 404 map per credential and per service", async () => {
  const status = (code: number) =>
    `HTTP/1.1 ${code} X\r\ncontent-type: text/plain\r\ncontent-length: 4\r\n\r\nnope`;
  const rows: [
    string,
    "user" | "pat" | "installation",
    "push" | "fetch",
    number,
    Parameters<typeof gitPushRefusal>[0],
  ][] = [
    ["user 401", "user", "push", 401, "github-refused"],
    ["user 403 push", "user", "push", 403, "no-push"],
    ["user 404 push", "user", "push", 404, "not-found"],
    ["pat 401 push", "pat", "push", 401, "pat-rejected"],
    ["pat 401 fetch", "pat", "fetch", 401, "pat-rejected"],
    ["pat 403 push", "pat", "push", 403, "no-push"],
    ["pat 403 fetch", "pat", "fetch", 403, "no-read"],
    ["pat 404 fetch", "pat", "fetch", 404, "not-found"],
    ["installation 401", "installation", "fetch", 401, "upstream"],
    ["installation 403", "installation", "fetch", 403, "upstream"],
    ["installation 404", "installation", "fetch", 404, "not-found"],
  ];
  for (const [what, credential, service, code, expected] of rows) {
    const edge = await startEdge({}, undefined, undefined, true);
    if (credential === "pat") {
      edge.vault.pat = patRecord();
      edge.coverage = "uncovered";
    }
    const run = await through(
      edge,
      service === "push"
        ? infoHead(edge.ticket())
        : infoHead(edge.ticket(), [], UPLOAD_INFO),
      status(code),
    );
    assert.equal(run.opened, 1, what);
    assert.equal(edge.observed[0]!.credential, credential, what);
    assert.equal(run.reply.status, gitPushRefusal(expected).status, what);
    assert.equal(run.reply.body.toString(), marked(expected), what);
    for (const secret of secretsOf(edge))
      assert.ok(!run.reply.body.toString().includes(secret), what);
    await edge.close();
  }
});

test("V3: an upload-pack POST needs its own request type; an upload-pack info/refs needs the upload-pack advertisement", async () => {
  const edge = await startEdge();
  const wrong = await through(
    edge,
    postHead(edge.ticket(), 4, [], UPLOAD, PACK_TYPE),
    undefined,
    Buffer.from("0000"),
  );
  assert.equal(wrong.reply.status, 415);
  assert.equal(wrong.opened, 0);
  // GitHub's 200 with the receive-pack type on a fetch is no advertisement.
  const mismatched = await through(
    edge,
    infoHead(edge.ticket(), [], UPLOAD_INFO),
    ADVERTISEMENT,
  );
  assert.equal(mismatched.reply.body.toString(), marked("upstream"));
  // And the reverse for a push.
  const reverse = await through(
    edge,
    infoHead(edge.ticket()),
    UPLOAD_ADVERTISEMENT,
  );
  assert.equal(reverse.reply.body.toString(), marked("upstream"));
});

test("V3: no event, observation or refusal holds a credential", async () => {
  const edge = await startEdge({}, undefined, undefined, true);
  edge.vault.pat = patRecord();
  edge.coverage = "uncovered";
  await through(edge, infoHead(edge.ticket()));
  edge.coverage = "covered";
  await through(
    edge,
    infoHead(edge.ticket(), [], UPLOAD_INFO),
    UPLOAD_ADVERTISEMENT,
  );
  edge.coverage = "unknown";
  await through(edge, infoHead(edge.ticket(), [], UPLOAD_INFO));
  const seen = JSON.stringify({ events: edge.events, observed: edge.observed });
  for (const secret of secretsOf(edge)) assert.ok(!seen.includes(secret));
  assert.deepEqual(
    edge.observed.map((one) => one.credential ?? "none"),
    ["pat", "installation", "none"],
  );
});

test("V3 (F002): GitHub's 401, 403 and 404 on a POST map per credential and per service; the user token's POST answers still pass through", async () => {
  const body = "upstream says no";
  const status = (code: number) =>
    `HTTP/1.1 ${code} X\r\ncontent-type: text/plain\r\ncontent-length: ${body.length}\r\n\r\n${body}`;
  const rows: [
    string,
    "user" | "pat" | "installation",
    "push" | "fetch",
    number,
    Parameters<typeof gitPushRefusal>[0] | "forwarded",
  ][] = [
    // The PAT (plan v02 §4): no POST exemption.
    ["pat 401 push POST", "pat", "push", 401, "pat-rejected"],
    ["pat 401 fetch POST", "pat", "fetch", 401, "pat-rejected"],
    ["pat 403 push POST", "pat", "push", 403, "no-push"],
    ["pat 403 fetch POST", "pat", "fetch", 403, "no-read"],
    ["pat 404 push POST", "pat", "push", 404, "not-found"],
    ["pat 404 fetch POST", "pat", "fetch", 404, "not-found"],
    // The installation token: 401/403 are the gateway's own trouble; its
    // 404 POST keeps today's pass-through.
    ["installation 401 POST", "installation", "fetch", 401, "upstream"],
    ["installation 403 POST", "installation", "fetch", 403, "upstream"],
    ["installation 404 POST", "installation", "fetch", 404, "forwarded"],
    // The user's token: today's mapping, unchanged (only 401 is refused).
    ["user 401 push POST", "user", "push", 401, "github-refused"],
    ["user 403 push POST", "user", "push", 403, "forwarded"],
    ["user 404 push POST", "user", "push", 404, "forwarded"],
  ];
  for (const [what, credential, service, code, expected] of rows) {
    const edge = await startEdge({}, undefined, undefined, true);
    if (credential === "pat") {
      edge.vault.pat = patRecord();
      edge.coverage = "uncovered";
    }
    const pack = Buffer.from("0000");
    const run = await through(
      edge,
      service === "push"
        ? postHead(edge.ticket(), pack.length)
        : postHead(edge.ticket(), pack.length, [], UPLOAD, UPLOAD_TYPE),
      status(code),
      pack,
    );
    assert.equal(run.opened, 1, what);
    assert.equal(edge.observed[0]!.credential, credential, what);
    const text = run.reply.body.toString();
    if (expected === "forwarded") {
      assert.equal(run.reply.status, code, what);
      assert.equal(text, body, what);
      assert.equal(edge.observed[0]!.refused, undefined, what);
    } else {
      // A fixed refusal: the gateway's own status and body, never GitHub's.
      assert.equal(run.reply.status, gitPushRefusal(expected).status, what);
      assert.equal(text, marked(expected), what);
      assert.ok(!text.includes(body), what);
      assert.equal(edge.observed[0]!.refused, `git-push-${expected}`, what);
    }
    for (const secret of secretsOf(edge))
      assert.ok(!text.includes(secret), what);
    const seen = JSON.stringify({
      events: edge.events,
      observed: edge.observed,
    });
    for (const secret of secretsOf(edge))
      assert.ok(!seen.includes(secret), `${what}: events and observation`);
    await edge.close();
  }
});

/**
 * `tempo.api` on the tool host (Task-1608 AC3, AC3b): the closed allowlist on
 * the fixed origin, the token only in a header built here, exactly one
 * upstream attempt on every route whatever happens, every Tempo status an
 * answer, the received and exact serialized bounds, slots owned until the
 * caller's settle, cancel and the deadline. Over a loopback HTTPS stand-in
 * presenting `api.tempo.io`'s name. Every token is fake; none reaches an
 * answer or a log line.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type net from "node:net";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  TEMPO_API_ANSWER_MAX,
  TEMPO_API_MAX_BODY_BYTES,
  decodeTempoApiAnswer,
} from "../gateway/clientMethods.ts";
import {
  echoGrowth,
  hasEcho,
  oracleForms,
  syntheticEchoSecret,
} from "../test/credentialOracle.ts";
import {
  issueLeafCertificate,
  loadOrCreateCa,
} from "../packageProxy/certificateAuthority.ts";
import {
  createTempoApi,
  TEMPO_MAX_ANSWER_BYTES,
  TEMPO_MAX_BODY_BYTES,
  type TempoApiAnswer,
  type TempoApiCaller,
  type TempoApiEndpoint,
  type TempoApiRequest,
} from "./tempoApi.ts";

const FAKE_TOKEN = "fake-tempo-api-token-sentinel";
const RECORD = JSON.stringify({
  token: FAKE_TOKEN,
  addedAt: 1_900_000_000_000,
});
const BODY_MARKER = "UPSTREAM-BODY-MARKER";
const MiB = 1024 * 1024;

interface Seen {
  method: string;
  url: string;
  host: string | undefined;
  servername: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

/** What the stand-in does with one request; the default answers 200 `{}`. */
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const fake = {
  seen: [] as Seen[],
  handler: undefined as Handler | undefined,
  /** Sockets the stand-in saw close, counted. */
  closed: 0,
  endpoint: undefined as unknown as TempoApiEndpoint,
  close: async () => {},
};

beforeAll(async () => {
  const ca = await loadOrCreateCa();
  const leaf = issueLeafCertificate(ca, "api.tempo.io");
  const sockets = new Set<net.Socket>();
  const server = https.createServer(
    { key: leaf.keyPem, cert: leaf.certPem },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        fake.seen.push({
          method: req.method ?? "",
          url: req.url ?? "",
          host: req.headers.host,
          servername: (req.socket as unknown as { servername?: string })
            .servername,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (fake.handler) return fake.handler(req, res);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    },
  );
  server.on("secureConnection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      fake.closed++;
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as net.AddressInfo).port;
  fake.endpoint = { connect: { host: "127.0.0.1", port }, ca: ca.certPem };
  fake.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
}, 60_000);

const lines: string[] = [];
const answers: string[] = [];

afterEach(() => {
  fake.seen.length = 0;
  fake.handler = undefined;
});
afterAll(async () => {
  await fake.close();
});

function api(deadlineMs?: number) {
  const call = createTempoApi((line) => lines.push(line), {
    endpoint: fake.endpoint,
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
  });
  return async (
    request: TempoApiRequest,
    caller: TempoApiCaller,
  ): Promise<TempoApiAnswer> => {
    const answer = await call(request, caller);
    answers.push(JSON.stringify(answer).slice(0, 4096));
    return answer;
  };
}

function caller(
  outcome: Awaited<ReturnType<TempoApiCaller["key"]>> = {
    ok: true,
    credential: RECORD,
  },
  clientId = "client",
): TempoApiCaller & { key: ReturnType<typeof vi.fn> } {
  return { clientId, key: vi.fn(async () => outcome) };
}

const list: TempoApiRequest = {
  route: "worklogs.list",
  query: { from: "2026-11-01", to: "2026-11-30", offset: "0", limit: "1000" },
};
it("scrubs Tempo echoes on 200 and 401 and drops a fragment-bearing Retry-After", async () => {
  for (const status of [200, 401]) {
    const piece = "A1B2C3D4E5F6G7H8";
    const token = piece + syntheticEchoSecret(`tempo ${status}`);
    const forms = oracleForms({ accessToken: token });
    fake.handler = (_, res) => {
      res.writeHead(status, { "Retry-After": piece });
      res.end(forms.join("~"));
    };
    const got = decodeTempoApiAnswer({
      json: await api()(
        list,
        caller({ ok: true, credential: JSON.stringify({ token, addedAt: 1 }) }),
      ),
    });
    expect(got.ok).toBe(true);
    if (!got.ok) return;
    expect(got.status).toBe(status);
    expect(got.retryAfter === null).toBe(true);
    expect(hasEcho(got.body, token)).toBe(false);
    expect(got.body === forms.map(() => "[redacted]").join("~")).toBe(true);
  }
});

it("uses the real Tempo decoder cap after growth and fails closed on an unsafe marker", async () => {
  const call = api();
  const c = caller({
    ok: true,
    credential: JSON.stringify({ token: "7", addedAt: 1 }),
  });
  fake.handler = (_, res) => res.end(echoGrowth(TEMPO_API_MAX_BODY_BYTES));
  const got = decodeTempoApiAnswer({ json: await call(list, c) });
  expect(got.ok).toBe(true);
  if (got.ok) {
    expect(got.body.length).toBe(TEMPO_API_MAX_BODY_BYTES);
    expect(hasEcho(got.body, "7")).toBe(false);
  }
  fake.handler = (_, res) => res.end(echoGrowth(TEMPO_API_MAX_BODY_BYTES + 1));
  const large = await call(list, c);
  expect(!large.ok && large.code).toBe("result_too_large");
  const token = "redact";
  fake.handler = (_, res) => res.end(token);
  const failure = await call(
    list,
    caller({ ok: true, credential: JSON.stringify({ token, addedAt: 1 }) }),
  );
  expect(!failure.ok && failure.code).toBe("failed");
  expect(lines.at(-1)?.includes("credential_echo")).toBe(true);
  expect(hasEcho(lines.at(-1) ?? "", token)).toBe(false);
}, 30_000);

const search: TempoApiRequest = {
  route: "worklogs.search",
  query: { offset: "1000", limit: "1000" },
  body: { from: "2026-11-01", to: "2026-11-30", issueIds: [10001] },
};
const worklog = {
  issueId: 10001,
  timeSpentSeconds: 3600,
  startDate: "2026-12-01",
  startTime: "09:00:00",
  description: `fake description ${BODY_MARKER}`,
  authorAccountId: "fake-account-id",
  attributes: [{ key: "_Account_", value: "FAKE" }],
};
const create: TempoApiRequest = {
  route: "worklogs.create",
  query: {},
  body: worklog,
};
const update: TempoApiRequest = {
  route: "worklogs.update",
  id: "424242",
  query: {},
  body: worklog,
};
const accounts: TempoApiRequest = {
  route: "accounts.list",
  query: { offset: "0", limit: "100" },
};
const ROUTES = [list, search, create, update, accounts];

it("forwards each allowlisted route to the fixed origin, built here, with the Bearer token", async () => {
  const expected = [
    [
      "GET",
      "/4/worklogs?from=2026-11-01&to=2026-11-30&offset=0&limit=1000",
      undefined,
    ],
    ["POST", "/4/worklogs/search?offset=1000&limit=1000", search.body],
    ["POST", "/4/worklogs", worklog],
    ["PUT", "/4/worklogs/424242", worklog],
    ["GET", "/4/accounts?offset=0&limit=100", undefined],
  ] as const;
  const forward = api();
  for (const [i, request] of ROUTES.entries()) {
    fake.seen.length = 0;
    const c = caller();
    expect(await forward(request, c)).toEqual({
      ok: true,
      status: 200,
      body: "{}",
      retryAfter: null,
    });
    expect(c.key).toHaveBeenCalledTimes(1);
    expect(fake.seen).toHaveLength(1);
    const seen = fake.seen[0]!;
    const [method, url, body] = expected[i]!;
    expect(seen.method).toBe(method);
    expect(seen.url).toBe(url);
    expect(seen.host).toBe("api.tempo.io");
    expect(seen.servername).toBe("api.tempo.io");
    expect(seen.headers.authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(seen.headers.accept).toBe("application/json");
    expect(seen.headers["user-agent"]).toBe("pandeck-gateway");
    if (body === undefined) {
      expect(seen.body).toBe("");
      expect(seen.headers["content-type"]).toBeUndefined();
    } else {
      expect(JSON.parse(seen.body)).toEqual(body);
      expect(seen.headers["content-type"]).toBe("application/json");
    }
  }
});

it("admits every request Pandeck's Tempo callers build (call-site checklist)", async () => {
  const forward = api();
  for (const request of [
    // fetchWorklogsPage, unfiltered: GET /worklogs?offset&limit&from&to.
    {
      route: "worklogs.list",
      query: {
        offset: "3000",
        limit: "1000",
        from: "2026-11-01",
        to: "2026-11-30",
      },
    },
    // fetchWorklogsPage, filtered: POST /worklogs/search?offset&limit.
    {
      route: "worklogs.search",
      query: { offset: "0", limit: "1000" },
      body: { from: "2026-11-01", to: "2026-11-30", projectIds: [10000] },
    },
    // executeMutationItem: POST /worklogs and PUT /worklogs/{worklogId}.
    { route: "worklogs.create", query: {}, body: worklog },
    { route: "worklogs.update", id: "1", query: {}, body: worklog },
    { route: "worklogs.update", id: "999999999999", query: {}, body: worklog },
    // fetchTempoAccounts: GET /accounts?offset&limit=100.
    { route: "accounts.list", query: { offset: "100", limit: "100" } },
    // testTempoSettings and the page's probe: GET /worklogs?from&to&limit=1.
    {
      route: "worklogs.list",
      query: { from: "2026-12-12", to: "2026-12-12", limit: "1" },
    },
  ] satisfies TempoApiRequest[])
    expect((await forward(request, caller())).ok).toBe(true);
  expect(fake.seen).toHaveLength(7);
});

it("refuses unknown routes, ids, query keys or values and misplaced bodies before the vault or the network", async () => {
  const forward = api();
  const c = caller();
  const refused: TempoApiRequest[] = [
    // Rejected route ids.
    { ...list, route: "worklogs.delete" },
    { ...list, route: "worklogs.get" },
    { ...list, route: "accounts.get" },
    { ...list, route: "__proto__" },
    { ...list, route: "constructor" },
    { ...list, route: "worklogs.list " },
    { ...list, route: "WORKLOGS.LIST" },
    { ...list, route: "/worklogs" },
    // Invalid update ids, and an id where none belongs.
    { ...update, id: "abc" },
    { ...update, id: "1/../accounts" },
    { ...update, id: "1%2F2" },
    { ...update, id: "-1" },
    { ...update, id: "1.5" },
    { ...update, id: " 1" },
    { ...update, id: "1".repeat(13) },
    { route: "worklogs.update", query: {}, body: worklog },
    { ...list, id: "1" },
    { ...create, id: "1" },
    // Query keys and values outside the route's rules.
    { ...list, query: { ...list.query, extra: "x" } },
    { ...list, query: { ...list.query, worker: "fake" } },
    { ...list, query: { from: "2026-11-01" } },
    { ...list, query: { ...list.query, from: "2026-11-1" } },
    { ...list, query: { ...list.query, to: "2026-11-30T00:00" } },
    { ...list, query: { ...list.query, limit: "12345678" } },
    { ...list, query: { ...list.query, offset: "-1" } },
    { ...list, query: { ...list.query, limit: "1e3" } },
    { ...list, query: { ...list.query, limit: "" } },
    { ...accounts, query: { ...accounts.query, from: "2026-11-01" } },
    { ...create, query: { limit: "1" } },
    // A body only, and always, where the route takes one, as an object.
    { ...list, body: {} },
    { ...accounts, body: {} },
    { route: "worklogs.create", query: {} },
    { ...create, body: [worklog] },
    { ...create, body: null },
    { ...create, body: "text" },
    { ...search, body: 1 },
  ];
  for (const request of refused)
    expect(await forward(request, c), JSON.stringify(request)).toEqual({
      ok: false,
      code: "tempo_not_allowed",
    });
  expect(c.key).not.toHaveBeenCalled();
  expect(fake.seen).toHaveLength(0);
  expect(lines.at(-1)).toMatch(/^tempo\.api: none tempo_not_allowed 0ms$/);
});

it("answers every Tempo status with its body and a short Retry-After; a 302 is not followed", async () => {
  const forward = api();
  for (const [status, headers, body, retryAfter] of [
    [302, { location: "https://elsewhere.example/4/worklogs" }, "", null],
    [400, {}, `{"errors":[{"message":"${BODY_MARKER}"}]}`, null],
    [401, {}, "", null],
    [403, {}, "{}", null],
    [404, {}, "not found", null],
    [429, { "retry-after": "30" }, "{}", "30"],
    [
      503,
      { "retry-after": "Fri, 11 Dec 2026 10:00:00 GMT" },
      "",
      "Fri, 11 Dec 2026 10:00:00 GMT",
    ],
    [503, { "retry-after": "1".repeat(33) }, "", null],
    [503, { "retry-after": "30;x" }, "", null],
  ] as const) {
    fake.seen.length = 0;
    fake.handler = (_req, res) => {
      res.writeHead(status, headers);
      res.end(body);
    };
    expect(await forward(create, caller())).toEqual({
      ok: true,
      status,
      body,
      retryAfter,
    });
    expect(fake.seen).toHaveLength(1);
  }
});

it("makes exactly one upstream attempt on every route, writes included, against 503 and a reset connection", async () => {
  const forward = api();
  for (const request of ROUTES) {
    fake.seen.length = 0;
    fake.handler = (_req, res) => {
      res.writeHead(503, { "retry-after": "1" });
      res.end("busy");
    };
    expect(await forward(request, caller())).toEqual({
      ok: true,
      status: 503,
      body: "busy",
      retryAfter: "1",
    });
    expect(fake.seen, request.route).toHaveLength(1);

    fake.seen.length = 0;
    fake.handler = (req) => req.socket.destroy();
    expect(await forward(request, caller())).toEqual({
      ok: false,
      code: "failed",
    });
    expect(fake.seen, request.route).toHaveLength(1);

    // An answer lost mid-body: the head arrived, then the connection reset.
    fake.seen.length = 0;
    fake.handler = (req, res) => {
      res.writeHead(200, { "content-length": "1000" });
      res.write('{"results":[');
      setTimeout(() => req.socket.destroy(), 20);
    };
    expect(await forward(request, caller())).toEqual({
      ok: false,
      code: "failed",
    });
    expect(fake.seen, request.route).toHaveLength(1);
  }
});

it("answers result_too_large past the 16 MiB received bound, and when the exact serialized answer passes 56 MiB", async () => {
  expect(TEMPO_MAX_BODY_BYTES).toBe(TEMPO_API_MAX_BODY_BYTES);
  expect(TEMPO_MAX_ANSWER_BYTES).toBe(TEMPO_API_ANSWER_MAX);
  expect(TEMPO_MAX_ANSWER_BYTES).toBe(56 * MiB);
  const forward = api();

  // Exactly the received bound is answered.
  const full = Buffer.alloc(16 * MiB, "a");
  fake.handler = (_req, res) => {
    res.writeHead(200);
    res.end(full);
  };
  const answer = await forward(list, caller());
  expect(answer.ok && answer.body.length).toBe(16 * MiB);

  // Invalid UTF-8 is replaced with three-byte U+FFFD sequences. The raw
  // response fits, but the decoded body must still respect the client bound.
  const invalidUtf8 = Buffer.alloc(6 * MiB, 0xff);
  fake.handler = (_req, res) => {
    res.writeHead(200);
    res.end(invalidUtf8);
  };
  expect(await forward(list, caller())).toEqual({
    ok: false,
    code: "result_too_large",
  });

  // One byte more is not.
  const over = Buffer.alloc(16 * MiB + 1, "a");
  fake.handler = (_req, res) => {
    res.writeHead(200);
    res.end(over);
  };
  expect(await forward(list, caller())).toEqual({
    ok: false,
    code: "result_too_large",
  });

  // 10 MiB of control characters, under the received bound, serialize to
  // six bytes each: 60 MiB, past the ceiling, so nothing is answered.
  const escaping = Buffer.alloc(10 * MiB, 0x01);
  fake.handler = (_req, res) => {
    res.writeHead(200);
    res.end(escaping);
  };
  expect(
    Buffer.byteLength(JSON.stringify({ body: escaping.toString("utf8") })),
  ).toBeGreaterThan(TEMPO_API_ANSWER_MAX);
  expect(await forward(list, caller())).toEqual({
    ok: false,
    code: "result_too_large",
  });
}, 60_000);

it("maps absent, rejected, malformed, locked and unavailable records to fixed codes without a request", async () => {
  const forward = api();
  for (const [outcome, code] of [
    [{ ok: false, absent: true }, "key_not_connected"],
    [{ ok: false, rejected: true }, "key_not_connected"],
    [{ ok: true, credential: "not json" }, "key_not_connected"],
    [
      { ok: true, credential: JSON.stringify({ token: FAKE_TOKEN }) },
      "key_not_connected",
    ],
    [
      {
        ok: true,
        credential: JSON.stringify({ token: "a b", addedAt: 1 }),
      },
      "key_not_connected",
    ],
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
  ] as const)
    expect(await forward(list, caller(outcome))).toEqual({ ok: false, code });
  expect(fake.seen).toHaveLength(0);
});

it("holds a slot per call until its settle runs: the 9th of one client is tempo_busy, another client is not", async () => {
  const forward = api();
  const settles: (() => void)[] = [];
  const deferring = (clientId = "client"): TempoApiCaller => ({
    ...caller(undefined, clientId),
    onSettled: (fn) => settles.push(fn),
  });
  for (let i = 0; i < 8; i++)
    expect((await forward(list, deferring())).ok).toBe(true);
  expect(fake.seen).toHaveLength(8);
  expect(await forward(list, deferring())).toEqual({
    ok: false,
    code: "tempo_busy",
  });
  expect(fake.seen).toHaveLength(8);
  expect((await forward(list, deferring("other"))).ok).toBe(true);
  settles[0]!();
  // A settle runs once: a second run frees nothing more.
  settles[0]!();
  expect((await forward(list, deferring())).ok).toBe(true);
  expect(await forward(list, deferring())).toEqual({
    ok: false,
    code: "tempo_busy",
  });
  for (const settle of settles) settle();
  expect((await forward(list, caller())).ok).toBe(true);
});

it("a cancel mid-response closes the upstream request, answers cancelled and frees the slot only through the settle", async () => {
  const forward = api();
  let arrived!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  fake.handler = (_req, res) => {
    res.writeHead(200, { "content-length": "1000" });
    res.write('{"results":[');
    arrived();
  };
  const settles: (() => void)[] = [];
  const cancel = new AbortController();
  const closedBefore = fake.closed;
  const pending = forward(create, {
    ...caller(),
    signal: cancel.signal,
    onSettled: (fn) => settles.push(fn),
  });
  await reached;
  cancel.abort();
  expect(await pending).toEqual({ ok: false, code: "cancelled" });
  await vi.waitFor(() => expect(fake.closed).toBeGreaterThan(closedBefore));
  expect(fake.seen).toHaveLength(1);
  expect(lines.at(-1)).toMatch(
    /^tempo\.api: worklogs\.create cancelled \d+ms$/,
  );

  // Its slot is still held: seven more fit, the eighth does not.
  fake.handler = undefined;
  const held: (() => void)[] = [];
  const deferring = (): TempoApiCaller => ({
    ...caller(),
    onSettled: (fn) => held.push(fn),
  });
  for (let i = 0; i < 7; i++)
    expect((await forward(list, deferring())).ok).toBe(true);
  expect(await forward(list, deferring())).toEqual({
    ok: false,
    code: "tempo_busy",
  });
  settles[0]!();
  expect((await forward(list, deferring())).ok).toBe(true);
  for (const settle of held) settle();
});

it("a cancel before the record arrives answers cancelled with no request", async () => {
  const forward = api();
  const cancel = new AbortController();
  const pending = forward(list, {
    clientId: "client",
    signal: cancel.signal,
    key: () => new Promise(() => {}),
  });
  cancel.abort();
  expect(await pending).toEqual({ ok: false, code: "cancelled" });
  expect(fake.seen).toHaveLength(0);
});

it("the deadline runs to the last byte: a stalled body answers timeout after one request", async () => {
  const forward = api(300);
  fake.handler = (_req, res) => {
    res.writeHead(200, { "content-length": "1000" });
    res.write("{");
  };
  expect(await forward(create, caller())).toEqual({
    ok: false,
    code: "timeout",
  });
  expect(fake.seen).toHaveLength(1);
});

it("logs the route id, the status or code and the time only; no token, value, id or body reaches a log line or answer", () => {
  expect(lines.length).toBeGreaterThan(20);
  for (const line of lines) {
    expect(line).toMatch(
      /^tempo\.api: (none|worklogs\.(list|search|create|update)|accounts\.list) (\d{3}|[a-z_]+) \d+ms$/,
    );
    for (const secret of [
      FAKE_TOKEN,
      BODY_MARKER,
      "2026-11-01",
      "424242",
      "fake-account-id",
    ])
      expect(line).not.toContain(secret);
  }
  for (const answer of answers) expect(answer).not.toContain(FAKE_TOKEN);
});

/**
 * The relay's git credential helper (Task-1446 plan v03 §4, V3) against a
 * fake edge on the real `WorkerConnection` with the gateway client protocol,
 * so failures arrive exactly as in production (a `text:message` stream, then
 * the response), and against a raw scripted server for every frame the
 * helper must refuse. Every value is fake; no test leaves the machine.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  CLIENT_METHODS,
  GATEWAY_CLIENT_PROTOCOL,
  GATEWAY_CLIENT_VERSION,
  GITHUB_API_PAT_MINOR,
  GIT_CREDENTIAL_FAILURES,
  TOOLS_CHANGED_MINOR,
  gatewayClientSpeaks,
} from "../gateway/clientMethods.ts";
import {
  createPushTickets,
  GIT_PUSH_PREFIX as EDGE_GIT_PUSH_PREFIX,
  PUSH_TICKET_RE as EDGE_PUSH_TICKET_RE,
  pushTicketFor,
} from "../gateway/gitPush.ts";
import type { Payload } from "../workerProtocol/codec.ts";
import {
  UNKNOWN_METHOD,
  WorkerConnection,
  WorkerMethodError,
  type ConnectionLimits,
  type MethodHandler,
} from "../workerProtocol/connection.ts";
import { socketEndpoint } from "../workerProtocol/unixSocketTransport.ts";
import { endChildInput } from "../test/childInput.ts";
import {
  GIT_CREDENTIAL_CLIENT_VERSION,
  GIT_CREDENTIAL_LINES,
  GIT_CREDENTIAL_METHOD,
  GIT_PUSH_TICKET_LINES,
  GIT_PUSH_TICKET_METHOD,
  PUSH_TICKET_RE,
  runGitCredential,
  type GitCredentialRun,
} from "./gitCredential.ts";
import { GIT_PUSH_PREFIX } from "./gitPushPath.ts";

let dir: string;
let sockets = 0;
const closers: (() => Promise<void>)[] = [];
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "relay-gitcred-"));
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const LIMITS: ConnectionLimits = {
  maxMessageBytes: 2 * 1024 * 1024,
  maxBufferedBytes: 4 * 1024 * 1024,
  maxPartialMessages: 8,
  maxServing: 256,
};
const TOKEN = "fake-install-token-1";
const FUTURE = () => Date.now() + 3_600_000;
const GET =
  "protocol=https\nhost=github.com\npath=fake-owner/fake-repo.git\nusername=x\n\n";
const GENERIC = /^pandeck relay: no git credential from the gateway/;
const SENTINEL = "SENTINEL-EDGE-MESSAGE";

function listen(onSocket: (socket: net.Socket) => void) {
  const path = join(dir, `s${++sockets}.sock`);
  const server = net.createServer(onSocket);
  const counted = { path, connections: 0 };
  server.on("connection", () => (counted.connections += 1));
  closers.push(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
      }),
  );
  return new Promise<typeof counted>((ready) =>
    server.listen(path, () => ready(counted)),
  );
}

/** A fake edge serving `method` (`git.credential`) with `handler`, if any. */
async function fakeEdge(
  handler?: (
    payload: Payload,
    connection: WorkerConnection,
  ) => Promise<Payload>,
  limits: ConnectionLimits = LIMITS,
  methodName: string = CLIENT_METHODS.gitCredential,
) {
  const requests: Payload[] = [];
  const hellos: { workerId: string; version: string }[] = [];
  const open: WorkerConnection[] = [];
  const edge = await listen((socket) => {
    const holder: { connection?: WorkerConnection } = {};
    const method: MethodHandler = (payload) => {
      requests.push(payload);
      return handler!(payload, holder.connection!);
    };
    holder.connection = new WorkerConnection(socketEndpoint(socket), {
      protocol: GATEWAY_CLIENT_PROTOCOL,
      handshake: {
        role: "server",
        admit: (hello) => {
          hellos.push(hello);
          return undefined;
        },
      },
      handlers: handler ? { [methodName]: method } : {},
      limits,
    });
    open.push(holder.connection);
  });
  closers.push(async () => {
    for (const connection of open) connection.end("test done");
  });
  return {
    ...edge,
    requests,
    hellos,
    get connections() {
      return edge.connections;
    },
  };
}

const okAnswer = (expiresAt = FUTURE()): Promise<Payload> =>
  Promise.resolve({ json: { token: TOKEN, expiresAt } });

function sink() {
  let text = "";
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      text += chunk.toString("utf8");
      done();
    },
  });
  return { stream, text: () => text };
}

async function helper(
  socketPath: string,
  input: string = GET,
  extra: Partial<GitCredentialRun> = {},
) {
  const stdin = new PassThrough();
  stdin.end(input);
  const stdout = sink();
  const stderr = sink();
  const code = await runGitCredential({
    operation: "get",
    socketPath,
    stdin,
    stdout: stdout.stream,
    stderr: stderr.stream,
    ...extra,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

const refusedWith = (
  result: { code: number; stdout: string; stderr: string },
  line: string | RegExp,
): void => {
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "quit=1\n");
  if (typeof line === "string") assert.equal(result.stderr, `${line}\n`);
  else assert.match(result.stderr, line);
  assert.equal(result.stderr.split("\n").length, 2, "one stderr line");
};

test("ok: exactly the three lines, the expiry in whole seconds, nothing on stderr", async () => {
  const expiresAt = FUTURE() + 999;
  const edge = await fakeEdge(() => okAnswer(expiresAt));
  const result = await helper(edge.path);
  assert.deepEqual(result, {
    code: 0,
    stdout: `username=x-access-token\npassword=${TOKEN}\npassword_expiry_utc=${Math.floor(expiresAt / 1000)}\n`,
    stderr: "",
  });
});

test("the request: hello as git-credential at 1.10, then exactly {host, path, access: read} with no stream", async () => {
  const edge = await fakeEdge(() => okAnswer());
  await helper(edge.path);
  assert.equal(edge.hellos.length, 1);
  assert.equal(edge.hellos[0]!.version, "gateway-client/1.10");
  assert.equal(edge.hellos[0]!.workerId, "git-credential");
  assert.equal(edge.requests.length, 1);
  const [request] = edge.requests;
  assert.deepEqual(request!.json, {
    host: "github.com",
    path: "fake-owner/fake-repo.git",
    access: "read",
  });
  assert.deepEqual(Object.keys(request!.text ?? {}), []);
  assert.deepEqual(Object.keys(request!.bytes ?? {}), []);
});

for (const code of [
  "git_not_connected",
  "git_reconnect",
  "git_denied",
  "vault_locked",
  "vault_unavailable",
  "invalid_params",
] as const)
  test(`a ${code} failure, its message stream read and discarded: quit=1 and the relay's own line`, async () => {
    const edge = await fakeEdge(() => {
      throw new WorkerMethodError(code, `${SENTINEL} for ${code}`);
    });
    const result = await helper(edge.path);
    refusedWith(result, GIT_CREDENTIAL_LINES[code]);
    assert.ok(!result.stdout.includes(SENTINEL));
    assert.ok(!result.stderr.includes(SENTINEL));
    assert.equal(edge.connections, 1, "no retry");
  });

test("a long failure message under the 16 KiB cap is discarded; one over it is a protocol error", async () => {
  const under = await fakeEdge(() => {
    throw new WorkerMethodError("git_denied", SENTINEL + "x".repeat(6000));
  });
  const first = await helper(under.path);
  refusedWith(first, GIT_CREDENTIAL_LINES.git_denied);
  assert.ok(!first.stderr.includes(SENTINEL));
  const over = await fakeEdge(() => {
    throw new WorkerMethodError("git_denied", SENTINEL + "x".repeat(9000));
  });
  const second = await helper(over.path);
  refusedWith(second, GENERIC);
  assert.ok(!second.stderr.includes(SENTINEL));
});

test("an edge without the method answers unknown_method: the too-old line", async () => {
  const edge = await fakeEdge();
  refusedWith(await helper(edge.path), GIT_CREDENTIAL_LINES.unknown_method);
  assert.equal(UNKNOWN_METHOD, "unknown_method");
});

test("an edge at its serving limit answers busy: the busy line, no retry", async () => {
  const edge = await fakeEdge(() => okAnswer(), { ...LIMITS, maxServing: 0 });
  refusedWith(await helper(edge.path), GIT_CREDENTIAL_LINES.busy);
  assert.equal(edge.connections, 1);
});

test("git_busy twice, then ok: three connections, two jittered waits", async () => {
  let calls = 0;
  const edge = await fakeEdge(() => {
    calls += 1;
    if (calls <= 2) throw new WorkerMethodError("git_busy", SENTINEL);
    return okAnswer();
  });
  const waits: number[] = [];
  const result = await helper(edge.path, GET, {
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  assert.match(result.stdout, /^username=x-access-token\npassword=/);
  assert.equal(edge.connections, 3);
  assert.equal(waits.length, 2);
  assert.ok(waits[0]! >= 250 && waits[0]! <= 375, String(waits[0]));
  assert.ok(waits[1]! >= 500 && waits[1]! <= 750, String(waits[1]));
});

test("four git_busy answers in a row: quit=1 with the busy line after four connections", async () => {
  const edge = await fakeEdge(() => {
    throw new WorkerMethodError("git_busy", SENTINEL);
  });
  const waits: number[] = [];
  const result = await helper(edge.path, GET, {
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  refusedWith(result, GIT_CREDENTIAL_LINES.git_busy);
  assert.equal(edge.connections, 4);
  assert.equal(waits.length, 3);
  assert.ok(waits[2]! >= 1000 && waits[2]! <= 1500, String(waits[2]));
});

test("a deadline shorter than the backoff refuses before the next attempt", async () => {
  const edge = await fakeEdge(() => {
    throw new WorkerMethodError("git_busy", SENTINEL);
  });
  const waits: number[] = [];
  const result = await helper(edge.path, GET, {
    deadlineMs: 200,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  refusedWith(result, GIT_CREDENTIAL_LINES.git_busy);
  assert.equal(edge.connections, 1);
  assert.equal(waits.length, 0);
});

test("input that is not an https GitHub request with a path, or over 64 KiB, never opens the socket", async () => {
  const edge = await fakeEdge(() => okAnswer());
  for (const [input, line] of [
    [
      GET.replace("https", "http"),
      /serves only GitHub over https and the gateway's push route$/m,
    ],
    [GET.replace("github.com", "gitlab.com"), /serves only GitHub/],
    [
      "protocol=https\nhost=github.com\n\n",
      /set credential\.useHttpPath = true/,
    ],
    [`protocol=https\nhost=github.com\nx=${"a".repeat(70 * 1024)}`, GENERIC],
  ] as const)
    refusedWith(await helper(edge.path, input), line);
  assert.equal(edge.connections, 0);
});

test("store, erase and any other operation print nothing, exit 0 and never open the socket", async () => {
  const edge = await fakeEdge(() => okAnswer());
  for (const operation of ["store", "erase", "foo"]) {
    const result = await helper(
      edge.path,
      `${GET.trimEnd()}\npassword=${TOKEN}\n\n`,
      { operation },
    );
    assert.deepEqual(result, { code: 0, stdout: "", stderr: "" }, operation);
  }
  assert.equal(edge.connections, 0);
});

test("an edge request racing in before the response is skipped unanswered; a 512 KiB one too; over 4 MiB is refused", async () => {
  const small = await fakeEdge(async (_payload, connection) => {
    void connection
      .request(CLIENT_METHODS.accountsChanged, { json: { accounts: [] } })
      .catch(() => {});
    void connection
      .request(CLIENT_METHODS.accountsChanged, {
        json: { pad: "x".repeat(512 * 1024) },
      })
      .catch(() => {});
    return okAnswer();
  });
  assert.match((await helper(small.path)).stdout, /^username=x-access-token\n/);

  const flood = await fakeEdge(async (_payload, connection) => {
    for (let i = 0; i < 5; i++)
      void connection
        .request(CLIENT_METHODS.accountsChanged, {
          json: { pad: "x".repeat(900 * 1024) },
        })
        .catch(() => {});
    return okAnswer();
  });
  refusedWith(await helper(flood.path), GENERIC);
});

test("the relay's constants are clientMethods.ts's, and its lines are its own", () => {
  // The helper answers no edge → client request, so it stays at 1.10: from
  // 1.11 (Task-1551) the edge would push `tools.changed` to it. 1.10 is the
  // last minor before the current one and covers the methods it calls.
  assert.equal(GIT_CREDENTIAL_CLIENT_VERSION, "gateway-client/1.10");
  assert.ok(GATEWAY_CLIENT_PROTOCOL.compatible(GIT_CREDENTIAL_CLIENT_VERSION));
  assert.ok(
    gatewayClientSpeaks(GIT_CREDENTIAL_CLIENT_VERSION, GITHUB_API_PAT_MINOR),
  );
  assert.ok(
    !gatewayClientSpeaks(GIT_CREDENTIAL_CLIENT_VERSION, TOOLS_CHANGED_MINOR),
  );
  assert.equal(GATEWAY_CLIENT_VERSION, "gateway-client/1.11");
  assert.equal(GIT_CREDENTIAL_METHOD, CLIENT_METHODS.gitCredential);
  for (const code of Object.keys(GIT_CREDENTIAL_FAILURES))
    assert.ok(Object.hasOwn(GIT_CREDENTIAL_LINES, code), code);
  for (const code of ["invalid_params", UNKNOWN_METHOD, "busy"])
    assert.ok(Object.hasOwn(GIT_CREDENTIAL_LINES, code), code);
  const edgeTexts = Object.values(GIT_CREDENTIAL_FAILURES) as string[];
  for (const line of [
    ...Object.values(GIT_CREDENTIAL_LINES),
    ...Object.values(GIT_PUSH_TICKET_LINES),
  ]) {
    assert.ok(!edgeTexts.includes(line), line);
    for (const text of edgeTexts) assert.ok(!line.includes(text), line);
    assert.ok(!line.includes("github.com"), line);
  }
});

test("Task-1447: the relay's push copies are gitPush.ts's and clientMethods.ts's", () => {
  assert.equal(GIT_PUSH_TICKET_METHOD, CLIENT_METHODS.gitPushTicket);
  assert.equal(PUSH_TICKET_RE.source, EDGE_PUSH_TICKET_RE.source);
  assert.equal(PUSH_TICKET_RE.flags, EDGE_PUSH_TICKET_RE.flags);
  assert.equal(GIT_PUSH_PREFIX, EDGE_GIT_PUSH_PREFIX);
  // A ticket the edge mints has the shape the relay accepts.
  const minted = createPushTickets().mint("c", "castlabs", "x").ticket;
  assert.match(minted, PUSH_TICKET_RE);
});

// --- the push branch (Task-1447) ------------------------------------------

const PUSH_GET =
  "protocol=http\nhost=127.0.0.1:4321\npath=github-git/castlabs/fake-repo.git\n\n";
/** A fake ticket in the edge's shape, made fresh in memory, never stored. */
const freshTicket = (): string =>
  `pdpt_${randomBytes(32).toString("base64url")}`;

test("push: the ticket, as git.pushTicket {host: github.com, path} at 1.6, printed as exactly the three lines", async () => {
  const ticket = freshTicket();
  const expiresAt = FUTURE() + 999;
  const edge = await fakeEdge(
    () => Promise.resolve({ json: { ticket, expiresAt } }),
    LIMITS,
    CLIENT_METHODS.gitPushTicket,
  );
  const result = await helper(edge.path, PUSH_GET);
  assert.deepEqual(result, {
    code: 0,
    stdout: `username=pandeck-push\npassword=${ticket}\npassword_expiry_utc=${Math.floor(expiresAt / 1000)}\n`,
    stderr: "",
  });
  assert.equal(edge.hellos[0]!.version, "gateway-client/1.10");
  assert.equal(edge.requests.length, 1);
  assert.deepEqual(edge.requests[0]!.json, {
    host: "github.com",
    path: "castlabs/fake-repo.git",
  });
  assert.deepEqual(Object.keys(edge.requests[0]!.text ?? {}), []);
  assert.deepEqual(Object.keys(edge.requests[0]!.bytes ?? {}), []);
});

test("push: against the edge's own pushTicketFor, the printed ticket is valid for this client and repository only", async () => {
  const tickets = createPushTickets();
  const edge = await fakeEdge(
    (payload) =>
      Promise.resolve(pushTicketFor(tickets, "c_one", payload.json as never)),
    LIMITS,
    CLIENT_METHODS.gitPushTicket,
  );
  const result = await helper(
    edge.path,
    "protocol=http\nhost=127.0.0.1:1\npath=github-git/CastLabs/Fake-Repo\n\n",
  );
  const ticket = /^password=(.*)$/m.exec(result.stdout)?.[1] ?? "";
  assert.match(result.stdout, /^username=pandeck-push\n/);
  assert.equal(tickets.check("c_one", "castlabs", "fake-repo", ticket), true);
  assert.equal(tickets.check("c_two", "castlabs", "fake-repo", ticket), false);
  assert.equal(tickets.check("c_one", "castlabs", "other", ticket), false);
});

test("push: input that is not the loopback route with an owner/repo path never opens the socket", async () => {
  const edge = await fakeEdge(
    () =>
      Promise.resolve({ json: { ticket: freshTicket(), expiresAt: FUTURE() } }),
    LIMITS,
    CLIENT_METHODS.gitPushTicket,
  );
  const NOT = /serves only GitHub over https and the gateway's push route$/m;
  for (const [input, line] of [
    [PUSH_GET.replace("127.0.0.1:4321", "127.0.0.1"), NOT],
    [PUSH_GET.replace("127.0.0.1:4321", "localhost:4321"), NOT],
    [PUSH_GET.replace("127.0.0.1:4321", "127.0.0.1:0"), NOT],
    [PUSH_GET.replace("127.0.0.1:4321", "127.0.0.1:123456"), NOT],
    [PUSH_GET.replace("127.0.0.1:4321", "[::1]:4321"), NOT],
    [PUSH_GET.replace("127.0.0.1:4321", "github.com"), NOT],
    [PUSH_GET.replace("protocol=http", "protocol=https"), NOT],
    [
      PUSH_GET.replace(
        "github-git/castlabs/fake-repo.git",
        "github-git/castlabs",
      ),
      NOT,
    ],
    [PUSH_GET.replace("fake-repo.git", "fake-repo.git/info"), NOT],
    [PUSH_GET.replace("github-git/", "other/"), NOT],
    [PUSH_GET.replace("github-git/castlabs", "github-git/"), NOT],
    [
      "protocol=http\nhost=127.0.0.1:4321\n\n",
      /set credential\.useHttpPath = true/,
    ],
  ] as const)
    refusedWith(await helper(edge.path, input), line);
  assert.equal(edge.connections, 0);
});

test("push: store and erase of a ticket print nothing and never open the socket", async () => {
  const edge = await fakeEdge(
    () =>
      Promise.resolve({ json: { ticket: freshTicket(), expiresAt: FUTURE() } }),
    LIMITS,
    CLIENT_METHODS.gitPushTicket,
  );
  for (const operation of ["store", "erase"]) {
    const result = await helper(
      edge.path,
      `${PUSH_GET.trimEnd()}\nusername=pandeck-push\npassword=${freshTicket()}\n\n`,
      { operation },
    );
    assert.deepEqual(result, { code: 0, stdout: "", stderr: "" }, operation);
  }
  assert.equal(edge.connections, 0);
});

test("push: an old edge (unknown_method) is too old for git push; invalid_params is the push line; busy and git_busy are not retried", async () => {
  const old = await fakeEdge(() => okAnswer());
  refusedWith(
    await helper(old.path, PUSH_GET),
    GIT_PUSH_TICKET_LINES.unknown_method,
  );
  for (const [code, line] of [
    ["invalid_params", GIT_PUSH_TICKET_LINES.invalid_params],
    ["git_busy", GIT_CREDENTIAL_LINES.git_busy],
    ["some_new_code", GENERIC],
  ] as const) {
    const edge = await fakeEdge(
      () => {
        throw new WorkerMethodError(code, SENTINEL);
      },
      LIMITS,
      CLIENT_METHODS.gitPushTicket,
    );
    const result = await helper(edge.path, PUSH_GET, {
      sleep: () => Promise.reject(new Error("no retry on the push branch")),
    });
    refusedWith(result, line);
    assert.ok(!result.stderr.includes(SENTINEL));
    assert.equal(edge.connections, 1, code);
  }
  const full = await fakeEdge(
    () => okAnswer(),
    { ...LIMITS, maxServing: 0 },
    CLIENT_METHODS.gitPushTicket,
  );
  refusedWith(await helper(full.path, PUSH_GET), GIT_CREDENTIAL_LINES.busy);
});

test("push: an answer that is not exactly a ticket in the edge's shape and a future expiry is refused; a read token is never a ticket, nor a ticket a read token", async () => {
  const bad: [string, Record<string, unknown>][] = [
    ["a read token", { token: TOKEN, expiresAt: FUTURE() }],
    [
      "a ticket one character short",
      { ticket: freshTicket().slice(0, -1), expiresAt: FUTURE() },
    ],
    [
      "a ticket with another prefix",
      { ticket: freshTicket().replace("pdpt_", "pdxt_"), expiresAt: FUTURE() },
    ],
    [
      "a ticket with a newline",
      { ticket: `${freshTicket().slice(0, -1)}\n`, expiresAt: FUTURE() },
    ],
    ["a past expiry", { ticket: freshTicket(), expiresAt: Date.now() - 1000 }],
    ["an extra member", { ticket: freshTicket(), expiresAt: FUTURE(), x: 1 }],
  ];
  for (const [name, json] of bad) {
    const edge = await fakeEdge(
      () => Promise.resolve({ json }),
      LIMITS,
      CLIENT_METHODS.gitPushTicket,
    );
    const result = await helper(edge.path, PUSH_GET);
    refusedWith(result, GENERIC);
    assert.ok(!result.stdout.includes("password="), name);
  }
  const reads = await fakeEdge(() =>
    Promise.resolve({ json: { ticket: freshTicket(), expiresAt: FUTURE() } }),
  );
  refusedWith(await helper(reads.path), GENERIC);
});

// --- raw frames -----------------------------------------------------------

function rawFrame(header: object, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(head.length, 0);
  prefix.writeUInt32BE(payload.length, 4);
  return Buffer.concat([prefix, head, payload]);
}
const json = (value: unknown): Buffer =>
  Buffer.from(JSON.stringify(value), "utf8");
const WELCOME = rawFrame({ type: "welcome", version: GATEWAY_CLIENT_VERSION });
const success = (payload: Buffer, head: object = {}) =>
  rawFrame(
    { type: "response", id: 1, text: [], bytes: [], chunks: 0, ...head },
    payload,
  );
const message = (stream: string, seq: number, bytes = Buffer.from("x\0")) =>
  rawFrame({ type: "data", of: "response", id: 1, stream, seq }, bytes);
const failure = (chunks: number, text: string[] = ["message"]) =>
  rawFrame(
    {
      type: "response",
      id: 1,
      failure: "git_denied",
      text,
      bytes: [],
      chunks,
    },
    json(null),
  );

/** A server that welcomes, then answers the request with `frames`. */
async function rawEdge(
  frames: Buffer[],
  handshake: Buffer | undefined = WELCOME,
) {
  return listen((socket) => {
    let seen = 0;
    socket.on("error", () => {});
    socket.on("data", () => {
      seen += 1;
      if (seen === 1 && handshake) socket.write(handshake);
      if (seen === 2) for (const part of frames) socket.write(part);
    });
  });
}

test("a hand-written correct answer passes (the raw harness's control)", async () => {
  const edge = await rawEdge([
    success(json({ token: TOKEN, expiresAt: FUTURE() })),
  ]);
  assert.match((await helper(edge.path)).stdout, /^username=x-access-token\n/);
  const failed = await rawEdge([
    message("text:message", 0, Buffer.from(SENTINEL, "utf16le")),
    failure(1),
  ]);
  refusedWith(await helper(failed.path), GIT_CREDENTIAL_LINES.git_denied);
});

const PROTOCOL_REFUSALS: [
  string,
  () => Buffer[] | "silent" | "refused" | "garbage",
][] = [
  [
    "a token with a newline",
    () => [success(json({ token: "a\nusername=evil", expiresAt: FUTURE() }))],
  ],
  ["an empty token", () => [success(json({ token: "", expiresAt: FUTURE() }))]],
  [
    "a past expiresAt",
    () => [success(json({ token: TOKEN, expiresAt: Date.now() - 1000 }))],
  ],
  [
    "an extra member",
    () => [success(json({ token: TOKEN, expiresAt: FUTURE(), x: 1 }))],
  ],
  [
    "a success with text",
    () => [
      success(json({ token: TOKEN, expiresAt: FUTURE() }), {
        text: ["message"],
      }),
    ],
  ],
  [
    "a success with bytes",
    () => [
      success(json({ token: TOKEN, expiresAt: FUTURE() }), { bytes: ["x"] }),
    ],
  ],
  [
    "a success after a message frame",
    () => [
      message("text:message", 0),
      success(json({ token: TOKEN, expiresAt: FUTURE() }), { chunks: 1 }),
    ],
  ],
  ["a failure with a bytes stream", () => [message("bytes:x", 0), failure(1)]],
  ["a failure with a body stream", () => [message("body", 0), failure(1)]],
  ["a chunks mismatch", () => [message("text:message", 0), failure(2)]],
  [
    "an oversize header",
    () => {
      const prefix = Buffer.alloc(8);
      prefix.writeUInt32BE(70 * 1024, 0);
      return [prefix, Buffer.alloc(70 * 1024, 0x20)];
    },
  ],
  [
    "a 17 KiB success payload",
    () => [
      success(
        Buffer.concat([
          json({ token: TOKEN, expiresAt: FUTURE() }),
          Buffer.alloc(17 * 1024, 0x20),
        ]),
      ),
    ],
  ],
  ["garbage", () => "garbage"],
  ["a refused handshake", () => "refused"],
  ["a silent server", () => "silent"],
];

for (const [name, script] of PROTOCOL_REFUSALS)
  test(`protocol refusal: ${name} → quit=1 with the generic line`, async () => {
    const plan = script();
    const edge =
      plan === "silent"
        ? await rawEdge([], undefined)
        : plan === "refused"
          ? await rawEdge(
              [],
              rawFrame({
                type: "refused",
                version: GATEWAY_CLIENT_VERSION,
                reason: SENTINEL,
              }),
            )
          : plan === "garbage"
            ? await rawEdge(
                [],
                Buffer.from("\xff\xff\xff\xffnot frames at all"),
              )
            : await rawEdge(plan);
    const result = await helper(edge.path, GET, { deadlineMs: 300 });
    refusedWith(result, GENERIC);
    assert.ok(!result.stdout.includes("password="));
    assert.ok(!result.stderr.includes(SENTINEL));
  });

test("a missing socket, or one the helper may not open, is refused with the generic line", async () => {
  refusedWith(await helper(join(dir, "absent.sock")), GENERIC);
  if (process.getuid?.() === 0) return; // root opens a mode 000 socket
  const edge = await rawEdge([
    success(json({ token: TOKEN, expiresAt: FUTURE() })),
  ]);
  chmodSync(edge.path, 0o000);
  refusedWith(await helper(edge.path), GENERIC);
});

test("spawned: main.ts git-credential --socket <s> get prints the three lines and exits 0 (stdout drains)", async () => {
  const edge = await fakeEdge(() => okAnswer());
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      resolve("src", "relay/main.ts"),
      "git-credential",
      "--socket",
      edge.path,
      "get",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const stdinError = endChildInput(child.stdin, GET);
  const code = await new Promise<number | null>((done) =>
    child.on("close", done),
  );
  assert.equal(stdinError(), undefined);
  assert.equal(code, 0, stderr);
  assert.match(
    stdout,
    new RegExp(
      `^username=x-access-token\\npassword=${TOKEN}\\npassword_expiry_utc=\\d+\\n$`,
    ),
  );
  assert.equal(stderr, "");
}, 30_000);

test("spawned, F009: git closed the helper's stdout before the answer; the helper still exits 0 with no unhandled error", async () => {
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      resolve("src", "relay/main.ts"),
      "git-credential",
      "--socket",
      join(tmpdir(), "no-such-relay.sock"),
      "get",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  // Git's end of the helper's stdout is gone before the helper writes.
  child.stdout.destroy();
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  // No path: the helper refuses at once, writing quit=1 to the closed pipe.
  const stdinError = endChildInput(
    child.stdin,
    "protocol=https\nhost=github.com\n\n",
  );
  const code = await new Promise<number | null>((done) =>
    child.on("close", done),
  );
  assert.equal(stdinError(), undefined);
  assert.equal(code, 0, stderr);
  // Only the relay's own line: no EPIPE, no stack trace.
  assert.match(
    stderr,
    /^pandeck relay: git sent no repository path; set credential\.useHttpPath = true\n$/,
  );
}, 30_000);

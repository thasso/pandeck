/**
 * The raw git push transport under the packaged Bun (Task-1447 plan v04/v05
 * V7, delivery instructions v05 J-1 to J-4). `scripts/bun-git-push-check.mjs`
 * bundles THIS file with the production bundler and plugins and runs the
 * result with the pinned Bun, so the relay (sniffing listener, push tunnel),
 * the edge (`startGateway`'s client listener, ALPN `pandeck-push/1`,
 * `createGitPushRoute`) and the credential helper below are production code,
 * bundled as `relay.js` and `gateway-edge.js` are.
 *
 * One bundle, five roles, each its own Bun process:
 *
 * - `main <dir> <mode>`: the orchestrator. It starts the others, samples
 *   their RSS from outside (`/proc/<pid>/status`, every 20 ms), mints push
 *   tickets through the production helper on the relay's socket in memory
 *   only, drives raw clients and real git, and checks. Modes: `gate` (one
 *   V7 run: the J-1 Full self-test, then every check), `selftest` (J-1 Full
 *   only), `regression` (the J-1 regression proof), `quick` (a shakedown
 *   with small counts; never a gate result).
 * - `fake`: a raw TLS stand-in for github.com's receive-pack, its leaf issued
 *   by a throwaway CA (Bun rejects a self-signed leaf as its own anchor). It
 *   parses HTTP itself, hashes each request's raw bytes after the head
 *   (framing included) and its de-chunked payload, records whether it ended,
 *   and behaves by the repository name (below). It also serves J-1's
 *   pausing sink.
 * - `edge`: `startGateway` with an in-process vault whose GitHub user was
 *   connected through an in-process OAuth stand-in; the model port's ALPN
 *   branch takes the push, which reaches the fake through the
 *   `githubGitEndpoint` seam (TLS name `github.com`, the fake's CA).
 * - `relay`: the production `startRelay`, enrolled to that edge. The role
 *   wraps `tls.connect` only to stamp each push connection's connect and
 *   handshake and to read its socket counts (J-3); nothing is changed.
 * - `git-credential <socket> <op>`: git's credential helper, the production
 *   `runGitCredential`, reached through a `#!/bin/sh` shim that holds the
 *   socket path and nothing else.
 *
 * No ticket or token is ever in a file, argv, environment value or printed
 * line: tickets cross only memory and git's credential exchange, and the
 * user's token appears only as a sha256 compared between the edge and the
 * fake. Children talk JSON lines on stdin and stdout. Everything is local
 * and fake. Output is counts, booleans, hashes of fake bytes and timings.
 *
 * Fake repositories (`castlabs/<name>`): `sink` answers 200 after the body;
 * `hold` parks it until `release`; `gha` reads 1 MiB, answers a chunked 403
 * in two chunks and the last chunk, and keeps reading; `ghb` the same, then
 * stops reading; `ghc` a Content-Length 413 with a body, reading on; `ctl`
 * reads everything and never answers (the cap control); `e403c` a chunked
 * 403 after 1 MiB (real git); `e403close` (D-9) a close-delimited 403 after
 * 1 MiB, then its FIN, reading on; `trunc-rp` cuts its answer after the
 * body, `trunc-early` at the head (F001); `probe401` parks git's probe POST
 * until `release`. Every GET `info/refs` gets an empty repository's
 * advertisement, every probe POST (length 4) a bodiless 200.
 */
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  createCipheriv,
  createHash,
  randomBytes,
  type Hash,
} from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import net from "node:net";
import { loadavg } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import tls from "node:tls";
import { startGateway } from "../../app/server/src/gateway/gateway.ts";
import type {
  GitPushEvent,
  GitPushLimits,
} from "../../app/server/src/gateway/gitPushRoute.ts";
import { GATEWAY_REFUSAL_MARKER } from "../../app/server/src/gateway/refusals.ts";
import { edgeTlsFor } from "../../app/server/src/gateway/x509.ts";
import { runGitCredential } from "../../app/server/src/relay/gitCredential.ts";
import { enrollRelay, startRelay } from "../../app/server/src/relay/relay.ts";

const SUCCESS = "bun-git-push: all checks passed";
const OWNER = "castlabs";
const LOGIN = "fake-user";
const MIB = 1024 * 1024;
const RSS_LIMIT = 64 * MIB;
const GIT_BOUND_MS = 15_000;
const LINGER_MS = 2_000;
/** The cap the GitHub-first and local early cases run under (S2). */
const EARLY_CAP = 8 * MIB;
const STALL_MS = 10_000;
/** The route's cap grace (`gitPushRoute.ts`), recorded with the control. */
const CAP_GRACE_MS = 250;
const RECEIVE_PACK_RESULT = "application/x-git-receive-pack-result";
const ADVERTISEMENT_TYPE = "application/x-git-receive-pack-advertisement";
/** One pkt-line: four hex digits of the whole length, then the payload. */
const pkt = (payload: string) =>
  `${(Buffer.byteLength(payload) + 4).toString(16).padStart(4, "0")}${payload}`;
const EMPTY_ADVERTISEMENT =
  pkt("# service=git-receive-pack\n") +
  "0000" +
  pkt(
    `${"0".repeat(40)} capabilities^{}\0report-status delete-refs side-band-64k quiet ofs-delta\n`,
  ) +
  "0000";
const PUSH_ALPN = "pandeck-push/1";

/** Epoch milliseconds, comparable across this run's processes. */
const now = () => performance.timeOrigin + performance.now();
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const sha = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("hex");

/** Counts per run sizes; `quick` is a shakedown, never a gate result. */
interface Sizes {
  selftestBodies: number;
  streams: number;
  streamBytes: number;
  warm: number;
  ghEach: number;
  controls: number;
}
const SIZES: Record<string, Sizes> = {
  gate: {
    selftestBodies: 50,
    streams: 3,
    streamBytes: 512 * MIB,
    warm: 100,
    ghEach: 4,
    controls: 2,
  },
  quick: {
    selftestBodies: 3,
    streams: 1,
    streamBytes: 64 * MIB,
    warm: 5,
    ghEach: 1,
    controls: 1,
  },
};

// --- the control channel ----------------------------------------------------

type Message = Record<string, unknown>;

/** A child's side: commands in on stdin, replies and events out on stdout. */
function serveControl(
  handlers: Record<string, (message: Message) => Promise<Message> | Message>,
): (event: Message) => void {
  const emit = (event: Message) =>
    process.stdout.write(`${JSON.stringify(event)}\n`);
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    const handler = handlers[message.cmd as string];
    void Promise.resolve(handler ? handler(message) : { error: "unknown" })
      .then((reply) => emit({ ...reply, id: message.id }))
      .catch((error: unknown) =>
        emit({ id: message.id, error: String(error) }),
      );
  });
  return emit;
}

/** The orchestrator's handle on one child. */
class Child {
  readonly events: (Message & { at: number })[] = [];
  private next = 0;
  private waiting = new Map<number, (reply: Message) => void>();
  private exited: Promise<number | null>;
  constructor(
    readonly name: string,
    readonly process: ChildProcess,
  ) {
    createInterface({ input: process.stdout! }).on("line", (line) => {
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch {
        return;
      }
      if (typeof message.id === "number") {
        this.waiting.get(message.id)?.(message);
        this.waiting.delete(message.id);
      } else this.events.push({ ...message, at: now() });
    });
    this.exited = new Promise((done) => process.on("exit", done));
  }
  get pid(): number {
    return this.process.pid!;
  }
  ask(cmd: string, extra: Message = {}, ms = 60_000): Promise<Message> {
    const id = ++this.next;
    return new Promise((done, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${this.name}: no answer to ${cmd}`)),
        ms,
      );
      this.waiting.set(id, (reply) => {
        clearTimeout(timer);
        if (reply.error)
          reject(new Error(`${this.name} ${cmd}: ${String(reply.error)}`));
        else done(reply);
      });
      this.process.stdin!.write(`${JSON.stringify({ ...extra, cmd, id })}\n`);
    });
  }
  async event(ev: string, ms = 30_000): Promise<Message & { at: number }> {
    const deadline = now() + ms;
    for (;;) {
      const found = this.events.find((one) => one.ev === ev);
      if (found) return found;
      if (now() > deadline) throw new Error(`${this.name}: no ${ev} event`);
      await delay(10);
    }
  }
  async stop(): Promise<void> {
    if (this.process.exitCode === null && this.process.signalCode === null) {
      try {
        await this.ask("exit", {}, 10_000);
      } catch {
        this.process.kill("SIGKILL");
      }
    }
    const code = await Promise.race([
      this.exited,
      delay(10_000).then(() => "late"),
    ]);
    if (code === "late") {
      this.process.kill("SIGKILL");
      throw new Error(`${this.name} did not exit`);
    }
  }
}

function startChild(name: string, args: string[], dir: string): Child {
  const child = spawn(process.execPath, [process.argv[1]!, ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir },
    stdio: ["pipe", "pipe", "inherit"],
  });
  return new Child(name, child);
}

// --- race-free writing (plan v05 §3 item 1b) ----------------------------------

/**
 * Resolves once `socket` may be written again. Called in the same turn as
 * the `false` write, so a `drain` emitted during any later yield is never
 * missed; returns at once when the socket no longer needs a drain.
 */
function drained(socket: net.Socket): Promise<void> {
  if (!socket.writableNeedDrain || socket.destroyed) return Promise.resolve();
  return new Promise((done) => {
    const finish = () => {
      socket.off("drain", finish);
      socket.off("close", finish);
      done();
    };
    socket.on("drain", finish);
    socket.on("close", finish);
  });
}

/** Seeded bytes: AES-256-CTR's keystream for a fixed key, 64 KiB at a time. */
function seeded(seed: string) {
  const cipher = createCipheriv(
    "aes-256-ctr",
    createHash("sha256").update(seed).digest(),
    Buffer.alloc(16),
  );
  const zeros = Buffer.alloc(64 * 1024);
  return () => cipher.update(zeros);
}

interface Upload {
  /** sha256 of every byte after the head, framing included, and of the payload. */
  rawSha: string;
  payloadSha: string;
  rawBytes: number;
  payload: number;
  /** Whether a `drain` listener is attached now (J-3). */
  waitingDrain: boolean;
}

/**
 * Writes a chunked body of `bytes` seeded bytes in 64 KiB chunks, race-free,
 * hashing exactly what it wrote. `stop` ends it early (no last chunk);
 * `last` false leaves the last chunk off.
 */
async function writeChunked(
  socket: net.Socket,
  bytes: number,
  seed: string,
  progress: Upload,
  options: { stop?: () => boolean; last?: boolean } = {},
): Promise<void> {
  const raw = createHash("sha256");
  const payload = createHash("sha256");
  const next = seeded(seed);
  const put = (part: Buffer): boolean => {
    raw.update(part);
    progress.rawBytes += part.length;
    return socket.write(part);
  };
  let left = bytes;
  while (left > 0) {
    if (socket.destroyed || socket.writableEnded || options.stop?.()) break;
    const data = next().subarray(0, Math.min(64 * 1024, left));
    left -= data.length;
    payload.update(data);
    progress.payload += data.length;
    const ok = put(
      Buffer.concat([
        Buffer.from(`${data.length.toString(16)}\r\n`),
        data,
        Buffer.from("\r\n"),
      ]),
    );
    if (!ok) {
      progress.waitingDrain = true;
      await drained(socket);
      progress.waitingDrain = false;
    }
  }
  if (left === 0 && options.last !== false && !socket.destroyed)
    put(Buffer.from("0\r\n\r\n"));
  progress.rawSha = raw.digest("hex");
  progress.payloadSha = payload.digest("hex");
}

// --- role: fake github.com receive-pack and J-1's sink ----------------------

interface FakeRecord {
  n: number;
  method: string;
  repo: string;
  te: string;
  contentLength: number | undefined;
  rawBytes: number;
  rawSha: string;
  payload: number;
  payloadSha: string;
  complete: boolean;
  headAt: number;
  endAt: number | undefined;
  closedAt: number | undefined;
  /** The fake's own destroy (J-4) and FIN stamps. */
  destroyAt: number | undefined;
  finAt: number | undefined;
  /** The answer it wrote: its bytes after the head, sha256, and last write. */
  answerStatus: number | undefined;
  answerBodySha: string | undefined;
  answerFirstAt: number | undefined;
  answerLastAt: number | undefined;
  authSha: string;
  ticketSeen: boolean;
}

async function roleFake(): Promise<void> {
  const material = edgeTlsFor(["github.com"], undefined);
  const records: FakeRecord[] = [];
  const held: (() => void)[] = [];
  const sockets = new Set<net.Socket>();
  let emit: (event: Message) => void = () => {};

  const server = tls.createServer(
    {
      key: material.serverKeyPem,
      cert: material.serverCertPem,
      allowHalfOpen: true,
    },
    (socket) => serve(socket),
  );

  function serve(socket: tls.TLSSocket): void {
    sockets.add(socket);
    socket.on("error", () => {});
    let buffer: Buffer = Buffer.alloc(0);
    let record: FakeRecord | undefined;
    let raw: Hash | undefined;
    let payload: Hash | undefined;
    let mode: "head" | "length" | "size" | "data" | "crlf" | "trailer" = "head";
    let left = 0;
    /** After an early answer: read on, never answer again. */
    let answered = false;
    socket.on("end", () => {
      if (record && !record.complete) record.closedAt ??= now();
    });
    socket.on("close", () => {
      sockets.delete(socket);
      if (record && !record.complete) {
        record.closedAt ??= now();
        record.rawSha = raw!.digest("hex");
        record.payloadSha = payload!.digest("hex");
      }
    });

    const write = (r: FakeRecord, head: string, body: string) => {
      r.answerStatus = Number(head.split(" ")[1]);
      r.answerBodySha = sha(body);
      r.answerFirstAt = now();
      socket.write(head + body);
      r.answerLastAt = now();
    };
    const plain = (r: FakeRecord, status: number, type: string, body: string) =>
      write(
        r,
        `HTTP/1.1 ${status} X\r\ncontent-type: ${type}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n`,
        body,
      );
    const chunk = (text: string) =>
      `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
    const early = (r: FakeRecord, kind: string) => {
      answered = true;
      if (kind === "gha" || kind === "ghb" || kind === "e403c") {
        const body =
          chunk("fake refusal: ") + chunk("pushes closed\n") + "0\r\n\r\n";
        write(
          r,
          "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\n\r\n",
          body,
        );
        if (kind === "ghb") socket.pause();
      } else if (kind === "ghc") {
        plain(r, 413, "text/plain", "fake: the push is too large\n");
      } else if (kind === "e403close") {
        write(
          r,
          "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\n",
          "fake close-delimited refusal\n",
        );
        r.finAt = now();
        socket.end();
      }
    };
    const truncate = (r: FakeRecord) => {
      answered = true;
      write(
        r,
        `HTTP/1.1 200 OK\r\ncontent-type: ${RECEIVE_PACK_RESULT}\r\ncontent-length: 1000\r\n\r\n`,
        "0000partial",
      );
      setTimeout(() => {
        r.destroyAt = now();
        socket.destroy();
      }, 50);
    };
    const onHead = (r: FakeRecord) => {
      if (r.method === "GET" || r.contentLength === 4) return;
      if (r.repo === "trunc-early") truncate(r);
    };
    const onPayload = (r: FakeRecord) => {
      if (answered || r.payload < MIB) return;
      if (["gha", "ghb", "ghc", "e403c", "e403close"].includes(r.repo))
        early(r, r.repo);
    };
    const onEnd = (r: FakeRecord) => {
      if (answered) return;
      if (r.method === "GET")
        return plain(r, 200, ADVERTISEMENT_TYPE, EMPTY_ADVERTISEMENT);
      if (r.contentLength === 4) {
        if (r.repo === "probe401") {
          emit({ ev: "probe" });
          held.push(() => plain(r, 200, RECEIVE_PACK_RESULT, ""));
          return;
        }
        return plain(r, 200, RECEIVE_PACK_RESULT, "");
      }
      if (r.repo === "ctl") return;
      if (r.repo === "trunc-rp") return truncate(r);
      if (r.repo === "hold") {
        held.push(() => plain(r, 200, RECEIVE_PACK_RESULT, "0000"));
        return;
      }
      plain(r, 200, RECEIVE_PACK_RESULT, "0000");
    };
    /** Consumes `n` bytes after the head into the raw hash. */
    const take = (n: number): Buffer => {
      const part = buffer.subarray(0, n);
      buffer = buffer.subarray(n);
      raw!.update(part);
      record!.rawBytes += part.length;
      return part;
    };
    const body = (part: Buffer) => {
      const r = record!;
      r.payload += part.length;
      payload!.update(part);
      onPayload(r);
    };
    const endBody = () => {
      const r = record!;
      r.complete = true;
      r.endAt = now();
      r.rawSha = raw!.digest("hex");
      r.payloadSha = payload!.digest("hex");
      mode = "head";
      record = undefined;
      onEnd(r);
    };

    socket.on("data", (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      for (;;) {
        if (mode === "head") {
          if (record) return;
          const end = buffer.indexOf("\r\n\r\n");
          if (end < 0) return;
          const lines = buffer
            .subarray(0, end)
            .toString("latin1")
            .split("\r\n");
          buffer = buffer.subarray(end + 4);
          const [method = "", target = ""] = lines[0]!.split(" ");
          const headers = new Map<string, string>();
          for (const line of lines.slice(1)) {
            const colon = line.indexOf(":");
            headers.set(
              line.slice(0, colon).trim().toLowerCase(),
              line.slice(colon + 1).trim(),
            );
          }
          const match =
            /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-receive-pack)/.exec(
              target,
            );
          const length = headers.get("content-length");
          const r: FakeRecord = {
            n: records.length + 1,
            method,
            repo: match?.[1] === OWNER ? match[2]! : "?",
            te: headers.get("transfer-encoding") ?? "",
            contentLength: length === undefined ? undefined : Number(length),
            rawBytes: 0,
            rawSha: "",
            payload: 0,
            payloadSha: "",
            complete: false,
            headAt: now(),
            endAt: undefined,
            closedAt: undefined,
            destroyAt: undefined,
            finAt: undefined,
            answerStatus: undefined,
            answerBodySha: undefined,
            answerFirstAt: undefined,
            answerLastAt: undefined,
            authSha: sha(headers.get("authorization") ?? ""),
            ticketSeen: lines.some((line) => line.includes("pdpt_")),
          };
          records.push(r);
          record = r;
          raw = createHash("sha256");
          payload = createHash("sha256");
          onHead(r);
          if (/chunked/i.test(r.te)) mode = "size";
          else if (r.contentLength) {
            mode = "length";
            left = r.contentLength;
          } else {
            endBody();
            continue;
          }
          continue;
        }
        if (!record) return;
        if (mode === "length") {
          if (!buffer.length) return;
          const part = take(Math.min(left, buffer.length));
          left -= part.length;
          body(part);
          if (!left) endBody();
          continue;
        }
        if (mode === "size") {
          const line = buffer.indexOf("\r\n");
          if (line < 0) return;
          left = parseInt(buffer.subarray(0, line).toString("latin1"), 16);
          take(line + 2);
          mode = left ? "data" : "trailer";
          continue;
        }
        if (mode === "data") {
          if (!buffer.length) return;
          const part = take(Math.min(left, buffer.length));
          left -= part.length;
          body(part);
          if (!left) mode = "crlf";
          continue;
        }
        if (mode === "crlf") {
          if (buffer.length < 2) return;
          take(2);
          mode = "size";
          continue;
        }
        if (mode === "trailer") {
          const end = buffer.indexOf("\r\n");
          if (end < 0) return;
          take(end + 2);
          if (end === 0) endBody();
          continue;
        }
        return;
      }
    });
  }

  /** J-1's sink: reads `quantumBytes`, pauses `pauseMs`, repeats; hashes all. */
  const sinks = new Set<net.Server>();
  const startSink = async (quantumBytes: number, pauseMs: number) => {
    const sink = net.createServer((socket) => {
      const hash = createHash("sha256");
      let total = 0;
      let quantum = 0;
      socket.on("error", () => {});
      socket.on("data", (data: Buffer) => {
        hash.update(data);
        total += data.length;
        quantum += data.length;
        emit({ ev: "sink", total });
        if (quantum >= quantumBytes) {
          quantum = 0;
          socket.pause();
          setTimeout(() => socket.resume(), pauseMs);
        }
      });
      socket.on("end", () => {
        socket.end(`${hash.digest("hex")} ${total}\n`);
      });
    });
    sinks.add(sink);
    await new Promise<void>((done) => sink.listen(0, "127.0.0.1", done));
    return (sink.address() as net.AddressInfo).port;
  };

  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  emit = serveControl({
    records: (message) => ({
      records: records.slice((message.from as number | undefined) ?? 0),
    }),
    count: () => ({ n: records.length }),
    totals: () => ({
      bytes: records.reduce((sum, one) => sum + one.rawBytes, 0),
    }),
    release: () => {
      const count = held.length;
      for (const one of held.splice(0)) one();
      return { count };
    },
    sink: async (message) => ({
      port: await startSink(
        message.quantum as number,
        message.pauseMs as number,
      ),
    }),
    exit: async () => {
      for (const socket of sockets) socket.destroy();
      for (const sink of sinks) sink.close();
      await new Promise<void>((done) => server.close(() => done()));
      setTimeout(() => process.exit(0), 10);
      return {};
    },
  });
  emit({
    ev: "ready",
    port: (server.address() as net.AddressInfo).port,
    ca: material.caCertPem,
  });
}

// --- role: edge -------------------------------------------------------------

/**
 * github.com's OAuth exchange and api.github.com's `/user`, enough for the
 * in-process vault's connect; the token it issues is this process's alone.
 */
async function oauthStandIn(accessToken: string) {
  const material = edgeTlsFor(["github.com", "api.github.com"], undefined);
  const server = https.createServer(
    { key: material.serverKeyPem, cert: material.serverCertPem },
    (req, res) => {
      req.resume();
      req.on("end", () => {
        const path = (req.url ?? "").split("?")[0];
        res.setHeader("content-type", "application/json");
        if (path === "/login/oauth/access_token") {
          res.end(
            JSON.stringify({
              access_token: accessToken,
              token_type: "bearer",
              scope: "",
              expires_in: 28_800,
              refresh_token: `fake-gh-refresh-${randomBytes(8).toString("hex")}`,
              refresh_token_expires_in: 15_638_400,
            }),
          );
          return;
        }
        if (path === "/user") {
          res.end(JSON.stringify({ login: LOGIN, id: 501 }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as net.AddressInfo).port;
  return {
    endpoint: {
      connect: { host: "127.0.0.1", port },
      ca: material.caCertPem,
    },
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

async function roleEdge(dir: string): Promise<void> {
  let close: (() => Promise<void>) | undefined;
  let route: { inFlight: number; connections(): unknown[] } | undefined;
  /** Debug stamps: names, counts and times, never request text. */
  const events: (GitPushEvent & { epoch: number })[] = [];
  const lines: { at: number; line: string }[] = [];
  const emit = serveControl({
    start: async (message) => {
      const accessToken = `fake-gh-user-access-${randomBytes(12).toString("hex")}`;
      const oauth = await oauthStandIn(accessToken);
      const stateDir = mkdtempSync(join(dir, "edge-"));
      const fake = message.fake as { port: number; ca: string };
      const gateway = await startGateway({
        stateDir,
        clients: {},
        log: (line) => lines.push({ at: now(), line }),
        integrationClients: {
          github: {
            appId: 4242,
            clientId: "fake-github-client-id",
            clientSecret: "fake-github-client-secret",
            sign: () => Buffer.alloc(0),
          },
        },
        githubEndpoint: oauth.endpoint,
        githubGitEndpoint: {
          connect: { host: "127.0.0.1", port: fake.port },
          ca: fake.ca,
        },
        gitPushLimits: message.limits as Partial<GitPushLimits>,
        gitPushDebug: (event) =>
          events.push({ ...event, epoch: performance.timeOrigin + event.at }),
      });
      const clients = gateway.clients!;
      clients.registry.addUser("u1");
      const connected = await clients.userOperations.connectGithub("u1", {
        code: "fake-github-auth-code",
        redirectUri: "https://gateway.example.test/auth/github/callback",
      });
      assert.equal(connected.login, LOGIN);
      for (const relayDir of message.relayDirs as string[])
        await enrollRelay({
          stateDir: relayDir,
          host: "127.0.0.1",
          enrollPort: clients.enrollPort,
          caPem: clients.caPem,
          code: clients.registry.createCode("u1", "devbox"),
        });
      route = clients.gitPush;
      close = async () => {
        await gateway.close();
        await oauth.close();
      };
      return {
        authSha: sha(
          `Basic ${Buffer.from(`${LOGIN}:${accessToken}`).toString("base64")}`,
        ),
        stateDir,
      };
    },
    inFlight: () => ({ n: route?.inFlight ?? -1 }),
    connections: () => ({ connections: route?.connections() ?? [] }),
    events: (message) => ({
      events: events.filter((one) => one.epoch >= (message.since as number)),
    }),
    lines: (message) => ({
      lines: lines
        .filter((one) => one.at >= (message.since as number))
        .map((one) => one.line),
    }),
    allLines: () => ({ lines: lines.map((one) => one.line) }),
    exit: async () => {
      await close?.();
      setTimeout(() => process.exit(0), 10);
      return {};
    },
  });
  emit({ ev: "ready" });
}

// --- role: relay ------------------------------------------------------------

interface EdgeConnection {
  socket: tls.TLSSocket;
  startAt: number;
  secureMs: number | undefined;
  firstByteAt: number | undefined;
}

async function roleRelay(): Promise<void> {
  /**
   * Every connection the relay opens offering the push ALPN: its connect to
   * `secureConnect` time (D-8's cost) and, live, its socket counts (J-3).
   * Observation only: the call and its socket are the relay's own.
   */
  const pushConnections: EdgeConnection[] = [];
  const connect = tls.connect.bind(tls);
  (tls as { connect: typeof tls.connect }).connect = ((
    ...args: Parameters<typeof tls.connect>
  ) => {
    const socket = connect(...args);
    const options = args.find(
      (one): one is tls.ConnectionOptions =>
        typeof one === "object" && one !== null,
    );
    const alpn = options?.ALPNProtocols;
    if (Array.isArray(alpn) && alpn.includes(PUSH_ALPN)) {
      const one: EdgeConnection = {
        socket,
        startAt: now(),
        secureMs: undefined,
        firstByteAt: undefined,
      };
      pushConnections.push(one);
      socket.once("secureConnect", () => {
        one.secureMs = now() - one.startAt;
      });
      socket.once("data", () => {
        one.firstByteAt = now();
      });
    }
    return socket;
  }) as typeof tls.connect;

  let close: (() => Promise<void>) | undefined;
  const lines: { at: number; line: string }[] = [];
  const emit = serveControl({
    start: async (message) => {
      const relay = await startRelay({
        stateDir: message.stateDir as string,
        port: 0,
        socketPath: message.socketPath as string,
        log: (line) => lines.push({ at: now(), line }),
        ...(message.observations
          ? { observations: message.observations as { capacity: number } }
          : {}),
        ...(message.modelTimeouts
          ? {
              modelTimeouts: message.modelTimeouts as {
                headersTimeout: number;
                requestTimeout: number;
                connectionsCheckingInterval: number;
              },
            }
          : {}),
      });
      close = () => relay.close();
      return { port: relay.port };
    },
    connections: (message) => ({
      connections: pushConnections
        .filter((one) => one.startAt >= (message.since as number))
        .map((one) => ({
          startAt: one.startAt,
          secureMs: one.secureMs,
          firstByteAt: one.firstByteAt,
        })),
    }),
    /** J-3: the live edge-side tunnel sockets' counts. */
    sockets: () => ({
      sockets: pushConnections
        .filter((one) => !one.socket.destroyed)
        .map((one) => ({
          localPort: one.socket.localPort,
          writableNeedDrain: one.socket.writableNeedDrain,
          writableLength: one.socket.writableLength,
          bytesWritten: one.socket.bytesWritten,
        })),
    }),
    allLines: () => ({ lines: lines.map((one) => one.line) }),
    close: async () => {
      const started = now();
      await close?.();
      close = undefined;
      return { ms: now() - started };
    },
    exit: async () => {
      await close?.();
      setTimeout(() => process.exit(0), 10);
      return {};
    },
  });
  emit({ ev: "ready" });
}

// --- role: git's credential helper ------------------------------------------

async function roleGitCredential(socketPath: string, operation: string) {
  const code = await runGitCredential({
    operation,
    socketPath,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });
  process.exitCode = code;
}

// --- main: out-of-process RSS -----------------------------------------------

/** VmRSS of `pid` in bytes, read from outside the process. */
function rssOf(pid: number): number {
  const text = readFileSync(`/proc/${pid}/status`, "utf8");
  const kb = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(text)?.[1] ?? "0");
  return kb * 1024;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : 0;
};
const p95 = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length
    ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!
    : 0;
};

/**
 * Samples `children`'s RSS every 20 ms: a 1 s idle median first, then the
 * peak until `stop`, reported as peak minus idle per process.
 */
async function rssWindow(children: Child[]) {
  const idle: Record<string, number[]> = {};
  for (const child of children) idle[child.name] = [];
  const idleEnd = now() + 1_000;
  while (now() < idleEnd) {
    for (const child of children) idle[child.name]!.push(rssOf(child.pid));
    await delay(20);
  }
  const base: Record<string, number> = {};
  const peak: Record<string, number> = {};
  for (const child of children) {
    base[child.name] = median(idle[child.name]!);
    peak[child.name] = base[child.name]!;
  }
  const timer = setInterval(() => {
    for (const child of children)
      try {
        peak[child.name] = Math.max(peak[child.name]!, rssOf(child.pid));
      } catch {
        // exited
      }
  }, 20);
  return {
    stop(): Record<string, number> {
      clearInterval(timer);
      const over: Record<string, number> = {};
      for (const child of children)
        over[child.name] = peak[child.name]! - base[child.name]!;
      return over;
    },
  };
}

// --- main: the stack --------------------------------------------------------

interface Stack {
  edge: Child;
  relay: Child;
  relayPort: number;
  socketPath: string;
  authSha: string;
  edgeStateDir: string;
  relayDir: string;
}

const report: Record<string, unknown> = {};
/** Bound checks that failed; the run finishes for evidence, then fails. */
const failures: string[] = [];
const tickets: string[] = [];
const note = (name: string, value: unknown) => {
  report[name] = value;
};
const check = (ok: boolean, what: string) => {
  if (!ok) failures.push(what);
};

/** A push ticket from the relay's helper, in memory; tracked for hygiene. */
async function ticketFor(s: Stack, repo: string): Promise<string> {
  let stdout = "";
  let stderr = "";
  const sink = (append: (text: string) => void) =>
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        append(chunk.toString());
        done();
      },
    });
  const code = await runGitCredential({
    operation: "get",
    socketPath: s.socketPath,
    stdin: Readable.from([
      `protocol=http\nhost=127.0.0.1:${s.relayPort}\npath=github-git/${OWNER}/${repo}.git\n\n`,
    ]),
    stdout: sink((text) => (stdout += text)),
    stderr: sink((text) => (stderr += text)),
  });
  assert.equal(code, 0, "the helper answered");
  assert.equal(stderr, "");
  const ticket = /^password=(pdpt_[A-Za-z0-9_-]{43})$/m.exec(stdout)?.[1];
  assert.ok(ticket, "a ticket");
  tickets.push(ticket);
  return ticket;
}

const basic = (ticket: string) =>
  `Basic ${Buffer.from(`pandeck-push:${ticket}`).toString("base64")}`;

/** One push request's head, chunked or with `length`. */
function pushHead(
  s: Stack,
  repo: string,
  ticket: string,
  length?: number,
): string {
  return (
    `POST /github-git/${OWNER}/${repo}.git/git-receive-pack HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${s.relayPort}\r\n` +
    `Authorization: ${basic(ticket)}\r\n` +
    "Content-Type: application/x-git-receive-pack-request\r\n" +
    `Accept: ${RECEIVE_PACK_RESULT}\r\n` +
    (length === undefined
      ? "Transfer-Encoding: chunked\r\n"
      : `Content-Length: ${length}\r\n`) +
    "\r\n"
  );
}

/** An answer's status, fields and body (de-chunked if chunked), and whether whole. */
function answerOf(bytes: Buffer) {
  const end = bytes.indexOf("\r\n\r\n");
  if (end < 0) return undefined;
  const head = bytes.subarray(0, end).toString("latin1");
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
  const field = (name: string) =>
    new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head)?.[1]?.trim();
  const rest = bytes.subarray(end + 4);
  const length = field("content-length");
  if (length !== undefined)
    return {
      status,
      head,
      raw: rest.subarray(0, Number(length)),
      body: rest.subarray(0, Number(length)),
      whole: rest.length >= Number(length),
      framing: "length" as const,
    };
  if (/chunked/i.test(field("transfer-encoding") ?? "")) {
    const parts: Buffer[] = [];
    let at = 0;
    let whole = false;
    for (;;) {
      const line = rest.indexOf("\r\n", at);
      if (line < 0) break;
      const size = parseInt(rest.subarray(at, line).toString("latin1"), 16);
      if (Number.isNaN(size)) break;
      if (size === 0) {
        whole = rest.indexOf("\r\n\r\n", line - 1) >= 0;
        at = line + 4;
        break;
      }
      if (rest.length < line + 2 + size + 2) break;
      parts.push(rest.subarray(line + 2, line + 2 + size));
      at = line + 2 + size + 2;
    }
    return {
      status,
      head,
      raw: rest.subarray(0, at),
      body: Buffer.concat(parts),
      whole,
      framing: "chunked" as const,
    };
  }
  return {
    status,
    head,
    raw: rest,
    body: rest,
    whole: false,
    framing: "close" as const,
  };
}

interface RawResult {
  status: number;
  /** The answer's bytes after the head as received, and de-chunked. */
  raw: Buffer;
  body: Buffer;
  framing: string;
  whole: boolean;
  /** Epoch ms: the request's start, first answer byte, last answer byte, FIN, close. */
  startAt: number;
  firstAt: number | undefined;
  wholeAt: number | undefined;
  finAt: number | undefined;
  closeAt: number | undefined;
  /** When the upload stopped (written its last byte, or stopped by us). */
  uploadStopAt: number | undefined;
  error: string | undefined;
  upload: Upload;
  /** Payload written when the first answer byte came. */
  sentAtAnswer: number;
}

/**
 * One raw push through the relay: a race-free chunked body of `bytes`
 * (seeded), kept flowing until the relay ends our side (a flood) when
 * `flood`. Resolves at the socket's close, or rejects past `ms`.
 */
async function rawPush(
  s: Stack,
  repo: string,
  ticket: string,
  bytes: number,
  options: {
    seed?: string;
    flood?: boolean;
    abortAfter?: number;
    ms?: number;
    onStall?: (upload: Upload, socket: net.Socket) => Promise<void>;
  } = {},
): Promise<RawResult> {
  const socket = net.connect({
    port: s.relayPort,
    host: "127.0.0.1",
    allowHalfOpen: true,
  });
  const upload: Upload = {
    rawSha: "",
    payloadSha: "",
    rawBytes: 0,
    payload: 0,
    waitingDrain: false,
  };
  const result: RawResult = {
    status: 0,
    raw: Buffer.alloc(0),
    body: Buffer.alloc(0),
    framing: "",
    whole: false,
    startAt: now(),
    firstAt: undefined,
    wholeAt: undefined,
    finAt: undefined,
    closeAt: undefined,
    uploadStopAt: undefined,
    error: undefined,
    upload,
    sentAtAnswer: -1,
  };
  const chunks: Buffer[] = [];
  socket.on("data", (data: Buffer) => {
    chunks.push(data);
    result.firstAt ??= now();
    if (result.sentAtAnswer < 0) result.sentAtAnswer = upload.payload;
    if (result.wholeAt === undefined && answerOf(Buffer.concat(chunks))?.whole)
      result.wholeAt = now();
  });
  socket.on("end", () => {
    result.finAt = now();
    socket.end();
  });
  socket.on("error", (err: NodeJS.ErrnoException) => {
    result.error ??= err.code ?? "ERR";
  });
  const closed = new Promise<void>((done) =>
    socket.once("close", () => {
      result.closeAt = now();
      done();
    }),
  );
  await new Promise<void>((done, reject) => {
    socket.once("connect", done);
    socket.once("error", reject);
  });
  socket.write(pushHead(s, repo, ticket));
  const stopped = () => result.finAt !== undefined || socket.destroyed;
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  if (options.onStall) {
    let last = -1;
    let quietSince = now();
    let reported = false;
    stallTimer = setInterval(() => {
      const moved = socket.bytesWritten + chunks.length;
      if (moved !== last) {
        last = moved;
        quietSince = now();
      } else if (!reported && now() - quietSince >= STALL_MS) {
        reported = true;
        void options.onStall!(upload, socket);
      }
    }, 250);
  }
  const writing = writeChunked(socket, bytes, options.seed ?? "push", upload, {
    stop: () =>
      stopped() ||
      (options.abortAfter !== undefined &&
        upload.payload >= options.abortAfter),
  }).then(() => {
    result.uploadStopAt = now();
    if (options.abortAfter !== undefined && !socket.destroyed) socket.destroy();
  });
  const bound = options.ms ?? 120_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all([writing, closed]),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          socket.destroy();
          reject(new Error(`push ${repo} ran past ${bound} ms`));
        }, bound);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    clearInterval(stallTimer);
  }
  const answer = answerOf(Buffer.concat(chunks));
  if (answer) {
    result.status = answer.status;
    result.raw = answer.raw;
    result.body = answer.body;
    result.framing = answer.framing;
    result.whole =
      answer.whole ||
      (answer.framing === "close" && result.finAt !== undefined);
  }
  return result;
}

async function records(fake: Child, from = 0): Promise<FakeRecord[]> {
  return (await fake.ask("records", { from })).records as FakeRecord[];
}

async function fakeCount(fake: Child): Promise<number> {
  return (await fake.ask("count")).n as number;
}

async function waitFor(
  predicate: () => Promise<boolean>,
  ms: number,
): Promise<boolean> {
  const deadline = now() + ms;
  for (;;) {
    if (await predicate()) return true;
    if (now() > deadline) return false;
    await delay(20);
  }
}

/** ms until the edge holds no push slot, or -1 past `ms`. */
async function slotsFree(s: Stack, ms: number): Promise<number> {
  const started = now();
  const ok = await waitFor(
    async () => ((await s.edge.ask("inFlight")).n as number) === 0,
    ms,
  );
  return ok ? Math.round(now() - started) : -1;
}

/** Namespace-local `ss -tin` queues: ports and queue sizes only (J-3). */
async function ssQueues(): Promise<
  { local: string; peer: string; recvQ: number; sendQ: number }[]
> {
  const text = await new Promise<string>((done) =>
    execFile("ss", ["-tn", "state", "established"], (err, stdout) =>
      done(err ? "" : stdout),
    ),
  );
  return text
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((cols) => cols.length >= 4)
    .map((cols) => ({
      recvQ: Number(cols[0]),
      sendQ: Number(cols[1]),
      local: cols[2]!.replace(/^.*:/, ":"),
      peer: cols[3]!.replace(/^.*:/, ":"),
    }));
}

/**
 * J-3's discriminator on a stall: counts only, at the client, the relay's
 * edge-side tunnel socket and the edge's upstream socket, with kernel
 * queues. "Bun lost drain" is any of them needing a drain with bytes
 * queued while its kernel Send-Q and the peer's Recv-Q are 0.
 */
async function discriminate(
  s: Stack,
  upload: Upload,
  socket: net.Socket,
): Promise<Message> {
  const queues = await ssQueues();
  const relaySockets = (await s.relay.ask("sockets")).sockets as {
    localPort: number;
    writableNeedDrain: boolean;
    writableLength: number;
    bytesWritten: number;
  }[];
  const edgeConnections = (await s.edge.ask("connections"))
    .connections as Message[];
  const queueOf = (port: number | undefined) =>
    queues.filter((one) => one.local === `:${port}` || one.peer === `:${port}`);
  const lost = (
    state: { writableNeedDrain: boolean; writableLength: number },
    port?: number,
  ) => {
    if (!state.writableNeedDrain || state.writableLength <= 0) return false;
    const rows = queueOf(port);
    return (
      rows.length > 0 && rows.every((one) => one.sendQ === 0 && one.recvQ === 0)
    );
  };
  const client = {
    writableNeedDrain: socket.writableNeedDrain,
    writableLength: socket.writableLength,
    bytesWritten: socket.bytesWritten,
    drainListener: upload.waitingDrain,
  };
  const verdict =
    lost(client, socket.localPort) ||
    relaySockets.some((one) => lost(one, one.localPort)) ||
    edgeConnections.some((one) => {
      const up = one.upstream as
        { writableNeedDrain: boolean; writableLength: number } | undefined;
      return (
        up !== undefined &&
        up.writableNeedDrain &&
        up.writableLength > 0 &&
        queues.every((q) => q.sendQ === 0 && q.recvQ === 0)
      );
    });
  return {
    client,
    relaySockets,
    edgeConnections,
    queues: queues.map((one) => ({
      local: one.local,
      peer: one.peer,
      recvQ: one.recvQ,
      sendQ: one.sendQ,
    })),
    lag: await eventLoopLag(),
    bunLostDrain: verdict,
  };
}

async function eventLoopLag(): Promise<number> {
  const started = now();
  await delay(0);
  return Math.round(now() - started);
}

// --- J-1: the writer self-test and its regression proof ----------------------

/**
 * J-1 Full: `bodies` chunked bodies of `size`, each over a fresh
 * connection to the fake's pausing sink (`pauseMs` per `quantum` read),
 * written race-free; raw sha256 parity and ≤ `boundMs` each.
 */
async function selftest(
  fake: Child,
  options: {
    bodies: number;
    size: number;
    quantum: number;
    pauseMs: number;
    boundMs: number;
    writer: "race-free" | "old-rawPost";
    noProgressMs?: number;
  },
) {
  const { port } = (await fake.ask("sink", {
    quantum: options.quantum,
    pauseMs: options.pauseMs,
  })) as { port: number };
  const times: number[] = [];
  let failed = 0;
  let stalled = 0;
  for (let i = 0; i < options.bodies; i++) {
    const socket = net.connect({
      port,
      host: "127.0.0.1",
      allowHalfOpen: true,
    });
    await new Promise<void>((done) => socket.once("connect", done));
    let answer = "";
    socket.on("data", (data: Buffer) => (answer += data.toString()));
    const closed = new Promise<void>((done) => socket.once("close", done));
    socket.on("error", () => {});
    const started = now();
    const upload: Upload = {
      rawSha: "",
      payloadSha: "",
      rawBytes: 0,
      payload: 0,
      waitingDrain: false,
    };
    let lastProgress = now();
    let lastBytes = 0;
    const watch = setInterval(() => {
      if (socket.bytesWritten !== lastBytes) {
        lastBytes = socket.bytesWritten;
        lastProgress = now();
      }
    }, 50);
    const writing =
      options.writer === "race-free"
        ? writeChunked(socket, options.size, `self-${i}`, upload)
        : oldRawPost(socket, options.size, `self-${i}`, upload);
    const noProgress = options.noProgressMs ?? Number.POSITIVE_INFINITY;
    const outcome = await Promise.race([
      writing.then(() => "written"),
      (async () => {
        for (;;) {
          await delay(100);
          if (now() - lastProgress >= noProgress) return "stalled";
          if (now() - started > options.boundMs * 4) return "late";
        }
      })(),
    ]);
    clearInterval(watch);
    if (outcome !== "written") {
      stalled += 1;
      socket.destroy();
      await closed;
      if (options.writer === "old-rawPost") break;
      continue;
    }
    socket.end();
    await closed;
    const ms = now() - started;
    times.push(ms);
    const [digest, total] = answer.trim().split(" ");
    if (
      digest !== upload.rawSha ||
      Number(total) !== upload.rawBytes ||
      ms > options.boundMs
    )
      failed += 1;
  }
  return {
    bodies: options.bodies,
    completed: times.length,
    failed,
    stalled,
    maxMs: Math.round(Math.max(0, ...times)),
    medianMs: Math.round(median(times)),
  };
}

/**
 * The checkpoint's `rawPost` shape (d6cd49a6 `scripts/fixtures/
 * bun-git-push.ts:994-1012`): the `drain` listener is attached only after
 * a `setImmediate` yield. For the J-1 regression proof only.
 */
async function oldRawPost(
  socket: net.Socket,
  bytes: number,
  seed: string,
  upload: Upload,
): Promise<void> {
  const raw = createHash("sha256");
  const next = seeded(seed);
  let left = bytes;
  let closed = false;
  socket.once("close", () => (closed = true));
  while (left > 0 && !closed && !socket.destroyed) {
    const data = next().subarray(0, Math.min(64 * 1024, left));
    left -= data.length;
    const part = Buffer.concat([
      Buffer.from(`${data.length.toString(16)}\r\n`),
      data,
      Buffer.from("\r\n"),
    ]);
    raw.update(part);
    upload.rawBytes += part.length;
    const ok = socket.write(part);
    await new Promise<void>((done) => setImmediate(done));
    if (!ok && !closed && !socket.destroyed)
      await new Promise<void>((done) => {
        const finish = () => {
          socket.off("drain", finish);
          socket.off("close", finish);
          done();
        };
        socket.once("drain", finish);
        socket.once("close", finish);
      });
  }
  const last = Buffer.from("0\r\n\r\n");
  raw.update(last);
  upload.rawBytes += last.length;
  socket.write(last);
  upload.rawSha = raw.digest("hex");
}

// --- the phases ---------------------------------------------------------------

/** 512 MiB chunked through relay → edge → fake: raw and payload parity, RSS. */
async function phaseStreaming(s: Stack, fake: Child, sizes: Sizes) {
  const runs: Message[] = [];
  for (let i = 0; i < sizes.streams; i++) {
    const ticket = await ticketFor(s, "sink");
    const from = await fakeCount(fake);
    const window = await rssWindow([s.relay, s.edge]);
    const result = await rawPush(s, "sink", ticket, sizes.streamBytes, {
      seed: `stream-${i}`,
      ms: 300_000,
    });
    const over = window.stop();
    const got = (await records(fake, from)).filter(
      (one) => one.method === "POST",
    );
    const record = got[0];
    const ok =
      result.status === 200 &&
      record?.complete === true &&
      record.rawSha === result.upload.rawSha &&
      record.payloadSha === result.upload.payloadSha &&
      record.payload === sizes.streamBytes;
    check(ok, `stream ${i}: parity or status (${result.status})`);
    check(
      (over.relay ?? 0) <= RSS_LIMIT,
      `stream ${i}: relay RSS over idle ${over.relay}`,
    );
    check(
      (over.edge ?? 0) <= RSS_LIMIT,
      `stream ${i}: edge RSS over idle ${over.edge}`,
    );
    runs.push({
      ms: Math.round(now() - result.startAt),
      rawParity: record?.rawSha === result.upload.rawSha,
      payloadParity: record?.payloadSha === result.upload.payloadSha,
      framing: record?.te,
      rssOverIdleMiB: {
        relay: +((over.relay ?? 0) / MIB).toFixed(1),
        edge: +((over.edge ?? 0) / MIB).toFixed(1),
      },
    });
  }
  note("streaming", runs);
}

/** The model path through the same relay listener (AC19, sniff resume, 421). */
async function modelControl(s: Stack): Promise<Message> {
  const socket = net.connect({ port: s.relayPort, host: "127.0.0.1" });
  socket.on("error", () => {});
  await new Promise<void>((done) => socket.once("connect", done));
  let text = "";
  socket.on("data", (data: Buffer) => (text += data.toString("latin1")));
  // Not anchored: a body without a final newline runs into the next head.
  const heads = () =>
    [...text.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1]));
  const request = (path: string) =>
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${s.relayPort}\r\nConnection: keep-alive\r\n\r\n`;
  const started = now();
  socket.write(request("/v1/models"));
  const first = await waitFor(async () => heads().length >= 1, 1_000);
  const firstMs = now() - started;
  // A second request on the handed-on keep-alive connection (sniff resume).
  const again = now();
  socket.write(request("/v1/models"));
  const second = await waitFor(async () => heads().length >= 2, 1_000);
  const secondMs = now() - again;
  // A push URL on that model connection: the raw 421, whole, then FIN.
  socket.write(
    `POST /github-git/${OWNER}/sink.git/git-receive-pack HTTP/1.1\r\nHost: 127.0.0.1:${s.relayPort}\r\nContent-Length: 0\r\n\r\n`,
  );
  const refused = await waitFor(async () => heads().includes(421), 3_000);
  socket.destroy();
  // CONNECT without interception: closed as at base, never a push.
  const connect = net.connect({ port: s.relayPort, host: "127.0.0.1" });
  connect.on("error", () => {});
  await new Promise<void>((done) => connect.once("connect", done));
  let connectAnswer = "";
  connect.on(
    "data",
    (data: Buffer) => (connectAnswer += data.toString("latin1")),
  );
  connect.write(
    "CONNECT api.example.test:443 HTTP/1.1\r\nHost: api.example.test:443\r\n\r\n",
  );
  const connectClosed = await new Promise<boolean>((done) => {
    connect.once("close", () => done(true));
    setTimeout(() => done(false), 3_000);
  });
  connect.destroy();
  const result = {
    pairServed: first && second,
    firstMs: Math.round(firstMs),
    secondMs: Math.round(secondMs),
    statuses: heads(),
    /** The first answer's field names and `connection` (no values else). */
    firstFields: (text.split("\r\n\r\n")[0] ?? "")
      .split("\r\n")
      .slice(1)
      .map((line) => (/^connection:/i.test(line) ? line : line.split(":")[0]!)),
    raw421: refused,
    connectClosed,
    connectPush: /github-git/.test(connectAnswer),
  };
  check(
    first && second && firstMs <= 1_000 && secondMs <= 1_000,
    "model keep-alive pair not served within 1 s",
  );
  check(refused, "no raw 421 for a push URL on a model connection");
  check(connectClosed && !result.connectPush, "CONNECT not closed as at base");
  return result;
}

/** 100 warm 32 MiB pushes, each ≤ 5 s, 0 stalls (F011, J-2, J-3). */
async function phaseWarm(s: Stack, fake: Child, sizes: Sizes) {
  const times: number[] = [];
  const loads: number[] = [];
  const stalls: Message[] = [];
  const models: Message[] = [];
  let parity = 0;
  const window = await rssWindow([s.relay, s.edge]);
  for (let i = 0; i < sizes.warm; i++) {
    loads.push(loadavg()[0]!);
    const ticket = await ticketFor(s, "sink");
    const from = await fakeCount(fake);
    let stall: Message | undefined;
    const result = await rawPush(s, "sink", ticket, 32 * MIB, {
      seed: `warm-${i}`,
      ms: 60_000,
      onStall: async (upload, socket) => {
        stall = { iteration: i, ...(await discriminate(s, upload, socket)) };
        socket.destroy();
      },
    });
    const ms = now() - result.startAt;
    times.push(ms);
    const record = (await records(fake, from)).find(
      (one) => one.method === "POST",
    );
    if (record?.complete && record.rawSha === result.upload.rawSha) parity += 1;
    if (stall) {
      stalls.push(stall);
      console.error(`bun-git-push: stall ${JSON.stringify(stall)}`);
    }
    check(result.status === 200, `warm ${i}: status ${result.status}`);
    check(ms <= 5_000, `warm ${i}: ${Math.round(ms)} ms`);
    if (i % 25 === 12 || (sizes.warm < 13 && i === sizes.warm - 1))
      models.push(await modelControl(s));
  }
  loads.push(loadavg()[0]!);
  const over = window.stop();
  check(stalls.length === 0, `warm: ${stalls.length} stalls`);
  check(parity === sizes.warm, `warm: raw parity ${parity}/${sizes.warm}`);
  check(
    (over.relay ?? 0) <= RSS_LIMIT && (over.edge ?? 0) <= RSS_LIMIT,
    "warm: RSS over idle",
  );
  note("warm", {
    n: sizes.warm,
    maxMs: Math.round(Math.max(...times)),
    medianMs: Math.round(median(times)),
    p95Ms: Math.round(p95(times)),
    rawParity: parity,
    stalls,
    bunLostDrain: stalls.some((one) => one.bunLostDrain === true),
    load1Min: +Math.min(...loads).toFixed(2),
    load1Max: +Math.max(...loads).toFixed(2),
    rssOverIdleMiB: {
      relay: +((over.relay ?? 0) / MIB).toFixed(1),
      edge: +((over.edge ?? 0) / MIB).toFixed(1),
    },
    model: models,
  });
}

/** A client close mid-body: the fake sees an incomplete body ≤ 2 s; slots free. */
async function phaseAbort(s: Stack, fake: Child) {
  const ticket = await ticketFor(s, "sink");
  const from = await fakeCount(fake);
  const result = await rawPush(s, "sink", ticket, 64 * MIB, {
    seed: "abort",
    abortAfter: 8 * MIB,
    ms: 30_000,
  });
  const cut = result.uploadStopAt ?? now();
  const seen = await waitFor(async () => {
    const got = (await records(fake, from)).find(
      (one) => one.method === "POST",
    );
    return got !== undefined && !got.complete && got.closedAt !== undefined;
  }, 2_000);
  const free = await slotsFree(s, 3_000);
  const got = (await records(fake, from)).find((one) => one.method === "POST");
  check(seen, "abort: the fake did not see complete=false within 2 s");
  check(free >= 0, "abort: slots not released");
  note("abort", {
    completeFalse: got?.complete === false,
    fakeClosedMs: got?.closedAt ? Math.round(got.closedAt - cut) : -1,
    slotsFreeMs: free,
  });
}

/** The fake's record for the first push POST since `from`. */
async function pushRecord(
  fake: Child,
  from: number,
): Promise<FakeRecord | undefined> {
  return (await records(fake, from)).find(
    (one) => one.method === "POST" && one.contentLength !== 4,
  );
}

/**
 * GitHub first (S2 a-c) under a flood with the cap at 8 MiB: GitHub's answer,
 * never a local 413; byte-identical; whole ≤ 1 s after the fake's last write;
 * no reset before whole; FIN no earlier than min(whole + 2 s, the request's
 * end) and no later than whole + 3 s. Then the cap control (d).
 */
async function phaseGithubFirst(s: Stack, fake: Child, sizes: Sizes) {
  const rows: Message[] = [];
  for (const mode of ["gha", "ghb", "ghc"])
    for (let i = 0; i < sizes.ghEach; i++) {
      const ticket = await ticketFor(s, mode);
      const from = await fakeCount(fake);
      const since = now();
      const result = await rawPush(s, mode, ticket, 64 * MIB, {
        seed: `${mode}-${i}`,
        ms: 30_000,
      });
      const record = await pushRecord(fake, from);
      // The edge's read of the request's last body byte, when it came.
      const requestEnd = (
        (await s.edge.ask("events", { since })).events as (GitPushEvent & {
          epoch: number;
        })[]
      ).find((one) => one.name === "request-end")?.epoch;
      const finFloor = Math.min(
        (result.wholeAt ?? Infinity) + LINGER_MS,
        requestEnd ?? Infinity,
      );
      const identical = record?.answerBodySha === sha(result.raw);
      const wholeAfterMs =
        result.wholeAt !== undefined && record?.answerLastAt !== undefined
          ? result.wholeAt - record.answerLastAt
          : Number.POSITIVE_INFINITY;
      const finAfterWhole =
        result.finAt !== undefined && result.wholeAt !== undefined
          ? result.finAt - result.wholeAt
          : Number.POSITIVE_INFINITY;
      const ok =
        result.status === record?.answerStatus &&
        result.status !== 0 &&
        identical &&
        result.whole &&
        wholeAfterMs <= 1_000 &&
        finAfterWhole >= 0 &&
        finAfterWhole <= 3_000 &&
        // Cross-process stamps: 50 ms for the two clocks and the hop.
        (result.finAt ?? 0) >= finFloor - 50 &&
        (result.error === undefined ||
          (result.closeAt ?? 0) >= (result.wholeAt ?? Infinity));
      check(
        ok,
        `github-first ${mode} #${i}: ${result.status} identical=${identical} whole=${Math.round(wholeAfterMs)} fin=${Math.round(finAfterWhole)} floor=${Math.round((result.finAt ?? 0) - finFloor)} err=${result.error}`,
      );
      check(
        !(result.status === 413 && record?.answerStatus !== 413),
        `github-first ${mode}: a local 413`,
      );
      rows.push({
        mode,
        status: result.status,
        identical,
        wholeAfterFakeMs: Math.round(wholeAfterMs),
        finAfterWholeMs: Math.round(finAfterWhole),
        finAfterFloorMs: Math.round((result.finAt ?? 0) - finFloor),
        requestEnded: requestEnd !== undefined,
        error: result.error ?? null,
      });
    }
  const controls: Message[] = [];
  for (let i = 0; i < sizes.controls; i++) {
    const ticket = await ticketFor(s, "ctl");
    const since = now();
    const from = await fakeCount(fake);
    const result = await rawPush(s, "ctl", ticket, 64 * MIB, {
      seed: `ctl-${i}`,
      ms: 30_000,
    });
    const events = (await s.edge.ask("events", { since }))
      .events as (GitPushEvent & { epoch: number })[];
    const cap = events.find((one) => one.name === "cap");
    const record = await pushRecord(fake, from);
    const wholeAfterCap =
      cap && result.wholeAt !== undefined
        ? result.wholeAt - cap.epoch
        : Number.POSITIVE_INFINITY;
    const ok =
      result.status === 413 &&
      result.body.toString("utf8").startsWith(GATEWAY_REFUSAL_MARKER) &&
      wholeAfterCap <= 1_000 &&
      (record?.payload ?? Infinity) <= EARLY_CAP + MIB;
    check(
      ok,
      `cap control #${i}: ${result.status} whole=${Math.round(wholeAfterCap)} counted=${record?.payload}`,
    );
    controls.push({
      status: result.status,
      wholeAfterCapMs: Math.round(wholeAfterCap),
      countedPayloadMiB: +((record?.payload ?? 0) / MIB).toFixed(2),
      capGraceMs: CAP_GRACE_MS,
    });
  }
  note("githubFirst", rows);
  note("capControl", controls);
}

/**
 * Local early answers while the client floods: whole ≤ 1 s, the upload
 * stops ≤ `lingerMs` + 1 s after whole, FIN after whole, no reset before
 * whole; the hop's logged answer against the client's receipt (I-4).
 */
async function localEarly(
  name: string,
  s: Stack,
  push: () => Promise<RawResult>,
  status: number,
): Promise<Message> {
  const since = now();
  const result = await push();
  const events = (await s.edge.ask("events", { since }))
    .events as (GitPushEvent & { epoch: number })[];
  const edgeWhole = events.find((one) => one.name === "whole");
  const relayConns = (await s.relay.ask("connections", { since }))
    .connections as EdgeConnection[];
  const relayFirst = relayConns
    .map((one) => one.firstByteAt)
    .find((one) => one !== undefined);
  const answerToWhole =
    result.wholeAt !== undefined && result.firstAt !== undefined
      ? result.wholeAt - result.firstAt
      : Infinity;
  const stopAfterWhole =
    result.uploadStopAt !== undefined && result.wholeAt !== undefined
      ? result.uploadStopAt - result.wholeAt
      : Infinity;
  const ok =
    result.status === status &&
    result.body.toString("utf8").startsWith(GATEWAY_REFUSAL_MARKER) &&
    result.whole &&
    answerToWhole <= 1_000 &&
    stopAfterWhole <= LINGER_MS + 1_000 &&
    (result.finAt ?? Infinity) >= (result.wholeAt ?? Infinity) &&
    (result.error === undefined ||
      (result.closeAt ?? 0) >= (result.wholeAt ?? Infinity));
  check(
    ok,
    `local ${name}: ${result.status} whole=${Math.round(answerToWhole)} stop=${Math.round(stopAfterWhole)} err=${result.error}`,
  );
  return {
    name,
    status: result.status,
    answerToWholeMs: Math.round(answerToWhole),
    uploadStopAfterWholeMs: Math.round(stopAfterWhole),
    finAfterWholeMs:
      result.finAt !== undefined && result.wholeAt !== undefined
        ? Math.round(result.finAt - result.wholeAt)
        : null,
    edgeWholeToClientMs:
      edgeWhole && result.wholeAt !== undefined
        ? Math.round(result.wholeAt - edgeWhole.epoch)
        : null,
    relayReceiptToClientMs:
      relayFirst !== undefined && result.firstAt !== undefined
        ? Math.round(result.firstAt - relayFirst)
        : null,
    error: result.error ?? null,
  };
}

async function phaseLocalEarly(s: Stack, overflow: Stack, fake: Child) {
  const rows: Message[] = [];
  // The ticket 401 on the main POST: git's ticket dropped by the store's
  // per-client count (32 fresh tickets), as an expired one fails the check.
  const stale = await ticketFor(s, "sink");
  for (let i = 0; i < 32; i++) await ticketFor(s, "sink");
  rows.push(
    await localEarly(
      "ticket401",
      s,
      () => rawPush(s, "sink", stale, 64 * MIB, { seed: "t401", ms: 30_000 }),
      401,
    ),
  );
  // The counted 413 (cap 8 MiB on this stack).
  const capTicket = await ticketFor(s, "ctl");
  rows.push(
    await localEarly(
      "count413",
      s,
      () =>
        rawPush(s, "ctl", capTicket, 64 * MIB, { seed: "c413", ms: 30_000 }),
      413,
    ),
  );
  // Busy: four held pushes hold the client's slots; the fifth is 503.
  const held: Promise<RawResult>[] = [];
  for (let i = 0; i < 4; i++) {
    const t = await ticketFor(s, "hold");
    held.push(rawPush(s, "hold", t, MIB, { seed: `hold-${i}`, ms: 60_000 }));
  }
  await waitFor(
    async () => ((await s.edge.ask("inFlight")).n as number) >= 4,
    10_000,
  );
  const busyTicket = await ticketFor(s, "sink");
  rows.push(
    await localEarly(
      "busy503",
      s,
      () =>
        rawPush(s, "sink", busyTicket, 64 * MIB, { seed: "busy", ms: 30_000 }),
      503,
    ),
  );
  await fake.ask("release");
  await Promise.all(held);
  // Relay overflow: a relay whose observation queue has capacity 2, one
  // slot held by its boot note until acked; once a push passes, a held push
  // takes the other, so the next is the relay's own 503.
  const passed = await waitFor(async () => {
    const t = await ticketFor(overflow, "sink");
    return (
      (
        await rawPush(overflow, "sink", t, MIB, {
          seed: "ovf-warm",
          ms: 10_000,
        })
      ).status === 200
    );
  }, 10_000);
  check(passed, "relay overflow: the warm-up push never passed");
  const t1 = await ticketFor(overflow, "hold");
  const occupying = rawPush(overflow, "hold", t1, MIB, {
    seed: "ovf-hold",
    ms: 60_000,
  });
  await waitFor(
    async () => ((await overflow.edge.ask("inFlight")).n as number) >= 1,
    10_000,
  );
  const t2 = await ticketFor(overflow, "sink");
  rows.push(
    await localEarly(
      "relayOverflow503",
      overflow,
      () =>
        rawPush(overflow, "sink", t2, 64 * MIB, { seed: "ovf", ms: 30_000 }),
      503,
    ),
  );
  await fake.ask("release");
  await occupying;
  note("localEarly", rows);
}

// --- real git -----------------------------------------------------------------

const RESET_TEXT =
  /Connection reset|Recv failure|Empty reply|broken pipe|transfer closed/i;

function gitRun(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[],
): Promise<{ code: number; stderr: string; ms: number; killed: boolean }> {
  const started = now();
  return new Promise((done) => {
    execFile(
      "git",
      args,
      { cwd, env, timeout: GIT_BOUND_MS + 5_000, killSignal: "SIGKILL" },
      (err, _stdout, stderr) => {
        const failure = err as
          (Error & { code?: unknown; killed?: boolean }) | null;
        done({
          code: failure
            ? typeof failure.code === "number"
              ? failure.code
              : -1
            : 0,
          stderr,
          ms: Math.round(now() - started),
          killed: failure?.killed === true,
        });
      },
    );
  });
}

async function phaseGit(s: Stack, cap1: Stack, fake: Child, work: string) {
  const gitDir = mkdtempSync(join(work, "git-"));
  for (const sub of ["home", "xdg"]) mkdirSync(join(gitDir, sub));
  const shimFor = (stack: Stack) => {
    const shim = join(gitDir, `helper-${stack.relayPort}.sh`);
    writeFileSync(
      shim,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(process.argv[1]!)} git-credential ${JSON.stringify(stack.socketPath)} "$1"\n`,
    );
    chmodSync(shim, 0o700);
    return shim;
  };
  const configFor = (stack: Stack) => {
    const file = join(gitDir, `config-${stack.relayPort}`);
    writeFileSync(
      file,
      [
        `[credential "http://127.0.0.1:${stack.relayPort}"]`,
        "\thelper =",
        `\thelper = "!${shimFor(stack)}"`,
        "\tuseHttpPath = true",
        `[url "http://127.0.0.1:${stack.relayPort}/github-git/castlabs/"]`,
        "\tpushInsteadOf = https://github.com/castlabs/",
        "[user]",
        "\temail = test@example.org",
        "\tname = Test",
        "",
      ].join("\n"),
    );
    return file;
  };
  const envFor = (stack: Stack): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH,
    HOME: join(gitDir, "home"),
    XDG_CONFIG_HOME: join(gitDir, "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: configFor(stack),
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file:http",
  });
  const repo = join(gitDir, "repo");
  const env = envFor(s);
  const ok = async (args: string[]) => {
    const result = await gitRun(gitDir, env, args);
    assert.equal(result.code, 0, `git ${args[0]}: ${result.stderr}`);
  };
  await ok(["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "blob.bin"), randomBytes(3 * MIB));
  await ok(["-C", repo, "add", "blob.bin"]);
  await ok(["-C", repo, "commit", "-q", "-m", "blob"]);
  const rows: Message[] = [];
  const push = async (
    name: string,
    stack: Stack,
    repoName: string,
    expect: RegExp,
    during?: () => Promise<void>,
  ) => {
    const before = await fakeCount(fake);
    const running = gitRun(repo, envFor(stack), [
      "push",
      `https://github.com/${OWNER}/${repoName}.git`,
      "HEAD:refs/heads/v7",
    ]);
    let duringError: string | undefined;
    if (during)
      await during().catch((error: unknown) => {
        duringError = String(error);
      });
    const result = await running;
    const free = await slotsFree(stack, LINGER_MS + 3_000);
    const ok =
      result.code !== 0 &&
      !result.killed &&
      result.ms <= GIT_BOUND_MS &&
      expect.test(result.stderr) &&
      !RESET_TEXT.test(result.stderr) &&
      free >= 0 &&
      duringError === undefined;
    check(
      ok,
      `git ${name}: code ${result.code} ${result.ms} ms killed=${result.killed} slots=${free} stderr-match=${expect.test(result.stderr)} reset=${RESET_TEXT.test(result.stderr)}`,
    );
    const got = await records(fake, before);
    rows.push({
      name,
      ms: result.ms,
      code: result.code,
      slotsFreeMs: free,
      fakeRequests: got.map(
        (one) =>
          `${one.method} ${one.contentLength ?? one.te} ${one.answerStatus ?? "-"}`,
      ),
      // git's own lines; it never prints a credential, and a ticket shape
      // would fail hygiene, so such a line is dropped, not shown.
      stderr: result.stderr
        .split("\n")
        .filter((line) => line && !line.includes("pdpt_")),
      duringError: duringError ?? null,
    });
  };
  await push("413", cap1, "sink", /HTTP 413/);
  await push("401", s, "probe401", /HTTP 401/, async () => {
    await fake.event("probe", GIT_BOUND_MS);
    fake.events.splice(
      fake.events.findIndex((one) => one.ev === "probe"),
      1,
    );
    // git's ticket is the oldest of this client's: 32 fresh ones drop it.
    for (let i = 0; i < 32; i++) await ticketFor(s, "probe401");
    await fake.ask("release");
  });
  await push("early403-chunked", s, "e403c", /HTTP 403/);
  await push("D9-close403", s, "e403close", /HTTP 403/);
  await push("trunc-rp", s, "trunc-rp", /./);
  await push("trunc-early", s, "trunc-early", /./);
  note("git", rows);
}

// --- D16: the handed-on model sockets' protections on the bundled relay -------

async function phaseD16(stack: Stack): Promise<void> {
  const host = `Host: 127.0.0.1:${stack.relayPort}\r\n`;
  /** Writes `bytes` (after a whole kept-alive answer when `keptAlive`). */
  const probe = async (bytes: string, keptAlive: boolean, ms: number) => {
    const socket = net.connect({ port: stack.relayPort, host: "127.0.0.1" });
    socket.on("error", () => {});
    await new Promise<void>((done) => socket.once("connect", done));
    let text = "";
    socket.on("data", (data: Buffer) => (text += data.toString("latin1")));
    if (keptAlive) {
      socket.write(`GET /v1/models HTTP/1.1\r\n${host}\r\n`);
      await waitFor(async () => /HTTP\/1\.1 \d{3}/.test(text), 2_000);
      await delay(50);
    }
    const before = text.length;
    const started = now();
    socket.write(bytes);
    const closedMs = await new Promise<number | null>((done) => {
      socket.once("close", () => done(Math.round(now() - started)));
      setTimeout(() => done(null), ms);
    });
    socket.destroy();
    const later = text.slice(before);
    return {
      closedMs,
      /** What came back after the probe's bytes: a status, or nothing. */
      answered: /HTTP\/1\.1 (\d{3})/.exec(later)?.[1] ?? null,
    };
  };
  const runs = async (bytes: string, keptAlive: boolean, ms: number) => {
    const out = [];
    for (let i = 0; i < 3; i++) out.push(await probe(bytes, keptAlive, ms));
    return out;
  };
  // headersTimeout 300 ms, requestTimeout 900 ms, checked every 50 ms.
  const stalledHead = `GET /v1/models?stalled=1 HTTP/1.1\r\n${host}`;
  const headers = await runs(stalledHead, false, 2_000);
  const headersKept = await runs(stalledHead, true, 2_000);
  const request = await runs(
    `POST /v1/messages HTTP/1.1\r\n${host}Content-Length: 100\r\n\r\nabc`,
    false,
    2_500,
  );
  // close() ends an idle handed-on keep-alive connection.
  const c = net.connect({ port: stack.relayPort, host: "127.0.0.1" });
  c.on("error", () => {});
  await new Promise<void>((done) => c.once("connect", done));
  c.write(`GET /v1/models HTTP/1.1\r\n${host}\r\n`);
  await new Promise((done) => c.once("data", done));
  const idleClosed = new Promise<number | null>((done) => {
    const started = now();
    c.once("close", () => done(Math.round(now() - started)));
    setTimeout(() => done(null), 3_000);
  });
  const closeMs = (await stack.relay.ask("close")).ms as number;
  const idleMs = await idleClosed;
  c.destroy();
  const closedAll = (rows: { closedMs: number | null }[]) =>
    rows.every((one) => one.closedMs !== null);
  // The edge answers this request at once (404); Node's requestTimeout
  // still closes the connection whose body never completes.
  check(
    closedAll(headers),
    "D16: headersTimeout did not close a handed-on socket",
  );
  check(
    closedAll(headersKept),
    "D16: headersTimeout did not close a kept-alive handed-on socket",
  );
  check(
    closedAll(request),
    "D16: requestTimeout did not close a handed-on request whose body stalled",
  );
  check(idleMs !== null, "D16: close() did not close an idle handed-on socket");
  note("d16", {
    headersTimeout: headers,
    headersTimeoutKeptAlive: headersKept,
    requestTimeout: request,
    closeIdleClosedMs: idleMs,
    relayCloseMs: Math.round(closeMs),
  });
}

// --- connection cost (D-8, recorded) -------------------------------------------

async function connectionCost(s: Stack, since: number) {
  const relay = (
    (await s.relay.ask("connections", { since }))
      .connections as EdgeConnection[]
  )
    .map((one) => one.secureMs)
    .filter((one): one is number => typeof one === "number");
  const edge = (
    (await s.edge.ask("events", { since })).events as GitPushEvent[]
  )
    .map((one) => one.upstreamConnectMs)
    .filter((one): one is number => typeof one === "number");
  return {
    relayToEdge: {
      n: relay.length,
      medianMs: +median(relay).toFixed(1),
      p95Ms: +p95(relay).toFixed(1),
    },
    edgeToFake: { n: edge.length, medianMs: median(edge), p95Ms: p95(edge) },
    /** A git push is four requests: three reach the fake (v05 §2). */
    perPushMedianMs: +(median(relay) * 4 + median(edge) * 3).toFixed(1),
    perPushP95Ms: +(p95(relay) * 4 + p95(edge) * 3).toFixed(1),
  };
}

// --- hygiene -------------------------------------------------------------------

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, {
    withFileTypes: true,
    recursive: true,
  }))
    if (entry.isFile()) out.push(join(entry.parentPath, entry.name));
  return out;
}

async function hygiene(s: Stack, work: string): Promise<void> {
  const lines = [
    ...((await s.edge.ask("allLines")).lines as string[]),
    ...((await s.relay.ask("allLines")).lines as string[]),
  ];
  for (const line of lines) {
    check(!line.includes("pdpt_"), "a log line holds a ticket shape");
    check(
      !tickets.some((one) => line.includes(one)),
      "a log line holds a ticket",
    );
  }
  for (const file of filesUnder(work)) {
    if (file.endsWith(".pem") || file.endsWith(".key")) continue;
    let text = "";
    try {
      text = readFileSync(file, "latin1");
    } catch {
      continue;
    }
    check(
      !text.includes("pdpt_"),
      `a file holds a ticket shape: ${file.slice(work.length)}`,
    );
  }
}

// --- main -----------------------------------------------------------------------

async function main(dir: string, mode: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(dir, "run-"));
  chmodSync(work, 0o700);
  const children: Child[] = [];
  const spawnRole = async (role: string, name = role) => {
    const child = startChild(name, [role, work], work);
    children.push(child);
    await child.event("ready");
    return child;
  };
  const started = now();
  try {
    const fake = await spawnRole("fake");
    const ready = await fake.event("ready");
    const fakeAt = { port: ready.port as number, ca: ready.ca as string };
    note("runtime", { bun: process.versions.bun, mode });

    if (mode === "regression") {
      // J-1 regression proof: the old shape against the Full sink, then
      // the bounded variants; stop at the first demonstrated failure.
      const variants = [
        { quantum: MIB, pauseMs: 50, size: 32 * MIB },
        { quantum: 256 * 1024, pauseMs: 50, size: 8 * MIB },
        { quantum: 64 * 1024, pauseMs: 20, size: 4 * MIB },
      ];
      const results: Message[] = [];
      for (const variant of variants) {
        const result = await selftest(fake, {
          bodies: 50,
          ...variant,
          boundMs: 5_000,
          writer: "old-rawPost",
          noProgressMs: 2_000,
        });
        results.push({ ...variant, ...result });
        if (result.stalled > 0) break;
      }
      note("regression", results);
      const shown = results.some((one) => (one.stalled as number) > 0);
      note("regressionShown", shown);
      await fake.stop();
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }

    const sizes = SIZES[mode === "quick" ? "quick" : "gate"]!;
    // J-1 Full: before every series; a failure is a harness defect.
    const self = await selftest(fake, {
      bodies: sizes.selftestBodies,
      size: 32 * MIB,
      quantum: MIB,
      pauseMs: 50,
      boundMs: 5_000,
      writer: "race-free",
    });
    note("selftest", self);
    if (self.failed || self.stalled || self.completed !== self.bodies)
      throw new Error(
        `J-1 Full self-test failed (harness defect): ${JSON.stringify(self)}`,
      );
    if (mode === "selftest") {
      await fake.stop();
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }

    const stack = async (
      name: string,
      limits: Partial<GitPushLimits>,
      relayOptions: Message = {},
    ): Promise<Stack> => {
      const relayDir = mkdtempSync(join(work, `relay-${name}-`));
      const edge = await spawnRole("edge", `edge-${name}`);
      const startedEdge = await edge.ask("start", {
        fake: fakeAt,
        limits,
        relayDirs: [relayDir],
      });
      const relay = await spawnRole("relay", `relay-${name}`);
      const socketPath = join(relayDir, "relay.sock");
      const { port } = await relay.ask("start", {
        stateDir: relayDir,
        socketPath,
        ...relayOptions,
      });
      return {
        edge: Object.assign(edge, { name: "edge" }) as Child,
        relay: Object.assign(relay, { name: "relay" }) as Child,
        relayPort: port as number,
        socketPath,
        authSha: startedEdge.authSha as string,
        edgeStateDir: startedEdge.stateDir as string,
        relayDir,
      };
    };
    const stop = async (s: Stack) => {
      await s.relay.stop();
      await s.edge.stop();
    };

    // Production limits: streaming, warm series with the model control,
    // abort, connection cost.
    const a = await stack("a", {});
    const costSince = now();
    await phaseStreaming(a, fake, sizes);
    await phaseWarm(a, fake, sizes);
    await phaseAbort(a, fake);
    note("connectionCost", await connectionCost(a, costSince));
    await hygiene(a, work);
    await stop(a);

    // The 8 MiB cap: GitHub first, the cap control, local early answers.
    const b = await stack("b", { maxBytes: EARLY_CAP });
    const ovf = await stack(
      "ovf",
      { maxBytes: EARLY_CAP },
      { observations: { capacity: 2 } },
    );
    await phaseGithubFirst(b, fake, sizes);
    await phaseLocalEarly(b, ovf, fake);
    await hygiene(b, work);
    await stop(ovf);

    // Real git: 413 at a 1 MiB cap, then 401, chunked 403, D-9, truncations.
    const c = await stack("c", { maxBytes: MIB });
    await phaseGit(b, c, fake, work);
    await hygiene(c, work);
    await stop(c);
    await stop(b);

    // D16 on a relay whose model timeouts are short (seam), checked every 50 ms.
    const d = await stack(
      "d",
      {},
      {
        modelTimeouts: {
          headersTimeout: 300,
          requestTimeout: 900,
          connectionsCheckingInterval: 50,
        },
      },
    );
    await phaseD16(d);
    await stop(d);

    await fake.stop();
    if (failures.length) throw new Error(failures.join("; "));
    note("durationS", Math.round((now() - started) / 1000));
    console.log(`report ${JSON.stringify(report)}`);
    console.log(SUCCESS);
  } catch (error) {
    note("durationS", Math.round((now() - started) / 1000));
    note("failures", failures);
    console.log(`report ${JSON.stringify(report)}`);
    throw error;
  } finally {
    for (const child of children)
      if (child.process.exitCode === null) child.process.kill("SIGKILL");
    rmSync(work, { recursive: true, force: true });
  }
}

// --- dispatch --------------------------------------------------------------------

const [role, ...rest] = process.argv.slice(2);
switch (role) {
  case "fake":
    await roleFake();
    break;
  case "edge":
    await roleEdge(rest[0]!);
    break;
  case "relay":
    await roleRelay();
    break;
  case "git-credential":
    await roleGitCredential(rest[0]!, rest[1]!);
    break;
  case "main":
    await main(rest[0]!, rest[1] ?? "gate");
    break;
  default:
    console.error("bun-git-push: unknown role");
    process.exit(2);
}

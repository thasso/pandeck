/**
 * The raw git push transport under the packaged Bun (Task-1447 plan v04/v05
 * V7, delivery instructions v05 J-1 to J-4). `scripts/bun-git-push-check.mjs`
 * bundles THIS file with the production bundler and plugins and runs the
 * result with the pinned Bun, so the relay (sniffing listener, push tunnel),
 * the edge (`startGateway`'s client listener, ALPN `pandeck-push/1`,
 * `createGitPushRoute`) and the credential helper below are production code,
 * bundled as `relay.js` and `gateway-edge.js` are.
 *
 * One bundle, six roles, each its own Bun process:
 *
 * - `main <dir> <mode>`: the orchestrator. It starts the others, samples
 *   their RSS from outside (`/proc/<pid>/status`, every 20 ms), mints push
 *   tickets through the production helper on the relay's socket in memory
 *   only, drives raw clients and real git, and checks. Modes: `gate` (one
 *   V7 run: the J-1 Full self-test, then every check), `selftest` (J-1 Full
 *   only), `regression` (the J-1 regression proof), `quick` (a shakedown
 *   with small counts; never a gate result), `model` (the handed-on model
 *   rows only), `soak` (D51: the J-1 Full self-test, then 500 consecutive
 *   warm pushes on one stack and the fitted slope; a separate gate, not a
 *   V7 run) and `stamp` (D52: the D16 keep-alive row repeated under
 *   different polling intervals, proving its start stamp ignores them).
 *   Task-1567 V7 adds the fetch row, before the model rows of `gate` and
 *   `quick`, and `fetch` (that row alone at gate sizes; a shakedown, never
 *   a gate result). Task-1567 V5 adds the PAT row after it, and `pat` (that
 *   row alone; a shakedown, never a gate result).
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
 * - `vault` (Task-1567 V5, stack `p` only): the production
 *   `startVaultServer` in its own process, sealing (one software recipient,
 *   unlocked over its control socket), linked to that stack's edge as
 *   production links them. Every other stack's vault is in the edge's
 *   process and does not seal, so it refuses a PAT (PD10).
 * - `git-credential <socket> <op>`: git's credential helper, the production
 *   `runGitCredential`, reached through a `#!/bin/sh` shim that holds the
 *   socket path and nothing else.
 *
 * No ticket or token is ever in a file, argv, environment value or printed
 * line: tickets cross only memory and git's credential exchange, and the
 * user's token appears only as a sha256 compared between the edge and the
 * fake. The one exception is the vault's own integration records, by
 * contract: the refresh token and, on stack `p`, the PAT in the plaintext
 * `accounts/` record (a tmpfs in production) and in its `sealed/` form.
 * Children talk JSON lines on stdin and stdout. Everything is local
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
 *
 * Upload-pack (Task-1567 V7): `up-chunked` and `up-length` answer a POST
 * with the row's 512 MiB of seeded bytes in that framing, written
 * race-free with its progress and drain waits stamped; `clone` is a real
 * bare repository served by `git http-backend`; anything else is a 404.
 * `noapp-pat` (V5) is a real bare repository served by `git http-backend`
 * for fetch and push alike.
 */
// D28/D34: first, before any other module's top-level code, the measured
// roles run the production allocator guard (`bun-git-push-allocator.ts`).
import "./bun-git-push-allocator.ts";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import {
  createCipheriv,
  createHash,
  generateKeyPairSync,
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
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { loadavg } from "node:os";
import { join, relative } from "node:path";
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
import {
  recipientOf,
  writeRecipients,
} from "../../app/server/src/gateway/sealedStore.ts";
import { askVaultControl } from "../../app/server/src/gateway/vaultControl.ts";
import { startVaultServer } from "../../app/server/src/gateway/vaultServer.ts";
import {
  edgeTlsFor,
  selfSignedIdentity,
} from "../../app/server/src/gateway/x509.ts";
import { runGitCredential } from "../../app/server/src/relay/gitCredential.ts";
import { loadInterceptCa } from "../../app/server/src/relay/interceptCa.ts";
import { pushAnswerOrigins } from "../../app/server/src/test/pushAnswerOrigin.ts";
import { enrollRelay, startRelay } from "../../app/server/src/relay/relay.ts";
import { phaseRelayModel, phaseShippingRelay } from "./bun-relay-model.ts";
const SUCCESS = "bun-git-push: all checks passed";
const OWNER = "castlabs";
const LOGIN = "fake-user";
const MIB = 1024 * 1024;
/** D18/D29: the unloaded bound and every 512 MiB stream's, in every run. */
const RSS_LIMIT = 64 * MIB;
/** D29: a loaded run's ceiling for every window but the 512 MiB streams. */
const RSS_LOADED_LIMIT = 80 * MIB;
/** D29: the lowest 1-minute load over the warm series that makes a run loaded. */
const LOADED_AT = 8;
/** D51: the quiescent residual is read this long after a warm series. */
const QUIESCENT_MS = 10_000;
/** D51: the soak's consecutive warm 32 MiB pushes on one stack. */
const SOAK_PUSHES = 500;
/** D51: the pushes the soak's line is fit over, 1-based and inclusive. */
const SOAK_FIT = [101, 500] as const;
/** D51: the fitted slope's limit, in bytes per push (0.02 MiB). */
const SOAK_SLOPE_LIMIT = 0.02 * MIB;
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
  /** Task-1567 V7: each upload-pack answer's size and its reader's pace. */
  answerBytes: number;
  answerStallMs: number;
  answerPauseMs: number;
}
const SIZES: Record<string, Sizes> = {
  gate: {
    selftestBodies: 50,
    streams: 3,
    streamBytes: 512 * MIB,
    warm: 100,
    ghEach: 4,
    controls: 2,
    answerBytes: 512 * MIB,
    answerStallMs: 10_000,
    answerPauseMs: 100,
  },
  quick: {
    selftestBodies: 3,
    streams: 1,
    streamBytes: 64 * MIB,
    warm: 5,
    ghEach: 1,
    controls: 1,
    answerBytes: 64 * MIB,
    answerStallMs: 4_000,
    answerPauseMs: 20,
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

/**
 * D34: the harness never sets an allocator variable or the guard's marker
 * for a role, so a role's setting can only come from its own guard. Names
 * only in the error, never a value.
 */
function assertNoAllocatorEnv(env: NodeJS.ProcessEnv): void {
  const set = Object.keys(env).filter(
    (name) =>
      name.startsWith("MIMALLOC_") || name === "PANDECK_ALLOCATOR_REEXEC",
  );
  if (set.length)
    throw new Error(`the harness set ${set.join(", ")} for a role (D34)`);
}

function startChild(name: string, args: string[], dir: string): Child {
  const env = { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir };
  assertNoAllocatorEnv(env);
  const child = spawn(process.execPath, [process.argv[1]!, ...args], {
    cwd: dir,
    env,
    stdio: ["pipe", "pipe", "inherit"],
  });
  return new Child(name, child);
}

/** A run whose measured role lacked the setting: neither pass nor fail. */
class InvalidRun extends Error {}
const INVALID = "bun-git-push: invalid run";
/** The guard's effect, as each measured role reported it (D34). */
const allocator: { role: string; purgeDelay0: boolean | null }[] = [];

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
  /** `write()` calls that returned false: the writer met backpressure. */
  falseWrites?: number;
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
      progress.falseWrites = (progress.falseWrites ?? 0) + 1;
      progress.waitingDrain = true;
      await drained(socket);
      progress.waitingDrain = false;
    } else {
      // Read while writing (F019): a peer that drains at full speed never
      // returns false, and the answer must still be seen mid-upload.
      await new Promise<void>((done) => setImmediate(done));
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
  /** Task-1567: which git service, and the fields git's fetch sends. */
  service: "receive-pack" | "upload-pack" | "?";
  path: string;
  query: string;
  contentType: string;
  contentEncoding: string;
  gitProtocol: string;
}

/** Task-1567 V7: the 512 MiB upload-pack answers, by repository. */
const BIG_ANSWERS: Record<string, "chunked" | "length"> = {
  "up-chunked": "chunked",
  "up-length": "length",
};
const UPLOAD_PACK_RESULT = "application/x-git-upload-pack-result";
/** The real repository the fetch row clones (`git http-backend`). */
const CLONE_REPO = "clone";
/**
 * Task-1567 V5, the PAT row: a real repository off the App (the stand-in's
 * user-token check answers 404, so C′ says `uncovered` and the route sends
 * the PAT), served by `git http-backend` for fetch and push alike; and one
 * whose user-token check answers 403 (C′ `unknown`: refused, never sent).
 */
const PAT_REPO = "noapp-pat";
const FORBIDDEN_REPO = "forbid";
/** The repositories `git http-backend` serves, once `configure` names a root. */
const BACKEND_REPOS = new Set([CLONE_REPO, PAT_REPO]);

async function roleFake(): Promise<void> {
  const material = edgeTlsFor(["github.com"], undefined);
  const records: FakeRecord[] = [];
  const held: (() => void)[] = [];
  const sockets = new Set<net.Socket>();
  let emit: (event: Message) => void = () => {};
  /** Task-1567 V7, set by `configure`: the big answers' size, the clone root. */
  let answerBytes = 0;
  let cloneRoot = "";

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
    /** The clone repository's request bodies, for `git http-backend`. */
    const collected = new Map<FakeRecord, Buffer[]>();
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
    /**
     * Task-1567 V7: a 512 MiB upload-pack answer of seeded bytes, written
     * race-free (a `false` write waits for `drain`), hashed as written, its
     * progress per MiB and every drain wait of 1 s or more stamped.
     */
    const bigAnswer = async (r: FakeRecord, framing: "chunked" | "length") => {
      const raw = createHash("sha256");
      const payloadHash = createHash("sha256");
      const next = seeded(`v7-${r.repo}`);
      let rawBytes = 0;
      let payloadBytes = 0;
      let falseWrites = 0;
      let drainWaitMs = 0;
      let longestDrainMs = 0;
      const longWaits: { from: number; ms: number; raw: number }[] = [];
      const progress: [number, number][] = [];
      let nextMark = MIB;
      const startAt = now();
      r.answerStatus = 200;
      r.answerFirstAt = startAt;
      socket.write(
        `HTTP/1.1 200 OK\r\ncontent-type: ${UPLOAD_PACK_RESULT}\r\n` +
          (framing === "chunked"
            ? "transfer-encoding: chunked\r\n"
            : `content-length: ${answerBytes}\r\n`) +
          "cache-control: no-cache\r\n\r\n",
      );
      const put = async (part: Buffer) => {
        raw.update(part);
        rawBytes += part.length;
        const ok = socket.write(part);
        if (rawBytes >= nextMark) {
          progress.push([now(), rawBytes]);
          nextMark += MIB;
        }
        if (!ok) {
          falseWrites += 1;
          const from = now();
          await drained(socket);
          const ms = now() - from;
          drainWaitMs += ms;
          longestDrainMs = Math.max(longestDrainMs, ms);
          if (ms >= 1_000) longWaits.push({ from, ms, raw: rawBytes });
        }
      };
      let left = answerBytes;
      while (left > 0 && !socket.destroyed) {
        const data = next().subarray(0, Math.min(64 * 1024, left));
        left -= data.length;
        payloadHash.update(data);
        payloadBytes += data.length;
        await put(
          framing === "chunked"
            ? Buffer.concat([
                Buffer.from(`${data.length.toString(16)}\r\n`),
                data,
                Buffer.from("\r\n"),
              ])
            : Buffer.from(data),
        );
      }
      if (left === 0 && framing === "chunked" && !socket.destroyed)
        await put(Buffer.from("0\r\n\r\n"));
      const lastWriteAt = now();
      r.answerLastAt = lastWriteAt;
      const rawSha = raw.digest("hex");
      r.answerBodySha = rawSha;
      if (!socket.destroyed) socket.end();
      emit({
        ev: "answered",
        n: r.n,
        repo: r.repo,
        framing,
        complete: left === 0,
        rawBytes,
        payloadBytes,
        rawSha,
        payloadSha: payloadHash.digest("hex"),
        falseWrites,
        drainWaitMs: Math.round(drainWaitMs),
        longestDrainMs: Math.round(longestDrainMs),
        longWaits,
        progress,
        startAt,
        lastWriteAt,
      });
    };
    /**
     * Task-1567 V7: the clone repository through `git http-backend` (v0 and
     * v2, a gzip request body), its CGI answer sent with a length.
     */
    const backend = (r: FakeRecord, body: Buffer) => {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? "",
        HOME: process.cwd(),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_PROJECT_ROOT: cloneRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: r.method,
        PATH_INFO: r.path,
        QUERY_STRING: r.query,
        CONTENT_TYPE: r.contentType,
        ...(r.method === "POST" ? { CONTENT_LENGTH: String(body.length) } : {}),
        ...(r.contentEncoding
          ? { HTTP_CONTENT_ENCODING: r.contentEncoding }
          : {}),
        ...(r.gitProtocol ? { GIT_PROTOCOL: r.gitProtocol } : {}),
      };
      const child = spawn("git", ["http-backend"], {
        env,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const out: Buffer[] = [];
      child.stdout.on("data", (data: Buffer) => out.push(data));
      child.stdin.on("error", () => {});
      child.stdin.end(body);
      child.on("close", () => {
        const all = Buffer.concat(out);
        let end = all.indexOf("\r\n\r\n");
        let skip = 4;
        if (end < 0) {
          end = all.indexOf("\n\n");
          skip = 2;
        }
        const head = end < 0 ? "" : all.subarray(0, end).toString("latin1");
        const field = (name: string) =>
          new RegExp(`^${name}:\\s*(.*?)\\s*$`, "im").exec(head)?.[1];
        const status = Number(/^(\d{3})/.exec(field("status") ?? "200")?.[1]);
        const answer = end < 0 ? Buffer.alloc(0) : all.subarray(end + skip);
        r.answerStatus = status;
        r.answerBodySha = sha(answer);
        r.answerFirstAt = now();
        socket.write(
          `HTTP/1.1 ${status} X\r\ncontent-type: ${field("content-type") ?? "text/plain"}\r\ncache-control: no-cache\r\ncontent-length: ${answer.length}\r\n\r\n`,
        );
        socket.write(answer);
        r.answerLastAt = now();
      });
    };
    const uploadPack = (r: FakeRecord) => {
      const framing = BIG_ANSWERS[r.repo];
      if (framing && r.method === "POST" && answerBytes > 0)
        return void bigAnswer(r, framing);
      if (BACKEND_REPOS.has(r.repo) && cloneRoot !== "")
        return backend(r, Buffer.concat(collected.get(r) ?? []));
      plain(r, 404, "text/plain", "fake: no such repository\n");
    };
    const onEnd = (r: FakeRecord) => {
      if (answered) return;
      // Task-1567 V5: the PAT row's push lands in a real repository.
      if (r.service === "receive-pack" && r.repo === PAT_REPO && cloneRoot) {
        backend(r, Buffer.concat(collected.get(r) ?? []));
        collected.delete(r);
        return;
      }
      if (r.service === "upload-pack") {
        uploadPack(r);
        collected.delete(r);
        return;
      }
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
      const keep = collected.get(r);
      if (keep && r.payload <= 16 * MIB) keep.push(Buffer.from(part));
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
            /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-receive-pack|git-upload-pack)/.exec(
              target,
            );
          const [path = "", query = ""] = target.split("?");
          const service =
            match?.[3] === "git-upload-pack" ||
            (match?.[3] === "info/refs" &&
              /service=git-upload-pack/.test(query))
              ? "upload-pack"
              : match
                ? "receive-pack"
                : "?";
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
            service,
            path,
            query,
            contentType: headers.get("content-type") ?? "",
            contentEncoding: headers.get("content-encoding") ?? "",
            gitProtocol: headers.get("git-protocol") ?? "",
          };
          records.push(r);
          if (
            (r.service === "upload-pack" && BACKEND_REPOS.has(r.repo)) ||
            (r.service === "receive-pack" && r.repo === PAT_REPO)
          )
            collected.set(r, []);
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

  /**
   * J-1's sink: pauses `pauseMs` for every whole `quantumBytes` read, however
   * the runtime batches its reads (one event of k quanta pauses k × `pauseMs`);
   * hashes all and answers `<sha256> <total> <pauses> <pausedMs>` at the
   * client's FIN, `pausedMs` being the pauses' measured length.
   */
  const sinks = new Set<net.Server>();
  const startSink = async (quantumBytes: number, pauseMs: number) => {
    // Half-open: it answers after its last pause, past the client's FIN.
    const sink = net.createServer({ allowHalfOpen: true }, (socket) => {
      const hash = createHash("sha256");
      let total = 0;
      let quantum = 0;
      let pauses = 0;
      let pausedMs = 0;
      /** The running pause: Bun 1.4.2 emits `end` on a paused socket. */
      let pausing: Promise<void> = Promise.resolve();
      socket.on("error", () => {});
      socket.on("data", (data: Buffer) => {
        hash.update(data);
        total += data.length;
        quantum += data.length;
        emit({ ev: "sink", total });
        const due = Math.floor(quantum / quantumBytes);
        if (due > 0) {
          quantum -= due * quantumBytes;
          pauses += due;
          socket.pause();
          const pausedAt = now();
          const pause = new Promise<void>((done) =>
            setTimeout(() => {
              pausedMs += now() - pausedAt;
              socket.resume();
              done();
            }, due * pauseMs),
          );
          pausing = Promise.all([pausing, pause]).then(() => {});
        }
      });
      socket.on("end", () => {
        // Answer only once the last pause is over, as Node's paused socket
        // would: an answer inside it let a body beat the pacing floor.
        void pausing.then(() =>
          socket.end(
            `${hash.digest("hex")} ${total} ${pauses} ${pausedMs.toFixed(1)}\n`,
          ),
        );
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
    /** Task-1567 V7: the big answers' size and the clone repository's root. */
    configure: (message) => {
      answerBytes = message.answerBytes as number;
      cloneRoot = message.cloneRoot as string;
      return {};
    },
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
 * Task-1567 V7: also the vault's read mint for a fetch (the repository as
 * the user's token sees it, its installation, and `access_tokens` naming
 * exactly that repository with read permissions), answering
 * `installationToken`; `counts` are the mints and repository checks.
 * Task-1567 V5: `GET /user` answers the user's token and `pat` only (the
 * PAT check), and the user's token sees `PAT_REPO` as GitHub shows an App
 * user token a repository off the App (404) and `FORBIDDEN_REPO` as 403.
 */
async function oauthStandIn(
  accessToken: string,
  refreshToken: string,
  installationToken: string,
  pat: string,
) {
  const material = edgeTlsFor(["github.com", "api.github.com"], undefined);
  const counts = {
    repoChecks: 0,
    installations: 0,
    mints: 0,
    revokes: 0,
    userByToken: 0,
    userByPat: 0,
    userRefused: 0,
    repoHidden: 0,
    repoForbidden: 0,
  };
  const ids = new Map<string, number>();
  const idOf = (repo: string) => {
    if (!ids.has(repo)) ids.set(repo, 9_300 + ids.size);
    return ids.get(repo)!;
  };
  const INSTALLATION = 77;
  const server = https.createServer(
    { key: material.serverKeyPem, cert: material.serverCertPem },
    (req, res) => {
      const parts: Buffer[] = [];
      req.on("data", (part: Buffer) => parts.push(part));
      req.on("end", () => {
        const path = (req.url ?? "").split("?")[0] ?? "";
        const bearer = req.headers.authorization ?? "";
        res.setHeader("content-type", "application/json");
        const repo = /^\/repos\/castlabs\/([^/]+)(\/installation)?$/.exec(path);
        if (req.method === "GET" && repo && !repo[2]) {
          counts.repoChecks += 1;
          if (bearer !== `Bearer ${accessToken}`) {
            res.statusCode = 401;
            res.end("{}");
            return;
          }
          if (repo[1] === PAT_REPO) {
            counts.repoHidden += 1;
            res.statusCode = 404;
            res.end('{"message":"Not Found"}');
            return;
          }
          if (repo[1] === FORBIDDEN_REPO) {
            counts.repoForbidden += 1;
            res.statusCode = 403;
            res.end('{"message":"Resource not accessible by integration"}');
            return;
          }
          res.end(
            JSON.stringify({
              id: idOf(repo[1]!),
              full_name: `${OWNER}/${repo[1]!}`,
              private: true,
              permissions: { pull: true, push: true },
            }),
          );
          return;
        }
        if (req.method === "GET" && repo?.[2]) {
          counts.installations += 1;
          res.end(JSON.stringify({ id: INSTALLATION }));
          return;
        }
        if (
          req.method === "POST" &&
          path === `/app/installations/${INSTALLATION}/access_tokens`
        ) {
          counts.mints += 1;
          const asked = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
            repository_ids?: number[];
          };
          const rid = asked.repository_ids?.[0];
          const name = [...ids].find(([, id]) => id === rid)?.[0];
          if (asked.repository_ids?.length !== 1 || name === undefined) {
            res.statusCode = 422;
            res.end("{}");
            return;
          }
          res.statusCode = 201;
          res.end(
            JSON.stringify({
              token: installationToken,
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              permissions: { contents: "read", metadata: "read" },
              repositories: [{ id: rid, full_name: `${OWNER}/${name}` }],
            }),
          );
          return;
        }
        if (req.method === "DELETE" && path === "/installation/token") {
          counts.revokes += 1;
          res.statusCode = 204;
          res.end();
          return;
        }
        if (path === "/login/oauth/access_token") {
          res.end(
            JSON.stringify({
              access_token: accessToken,
              token_type: "bearer",
              scope: "",
              expires_in: 28_800,
              refresh_token: refreshToken,
              refresh_token_expires_in: 15_638_400,
            }),
          );
          return;
        }
        if (path === "/user") {
          if (bearer === `Bearer ${accessToken}`) counts.userByToken += 1;
          else if (bearer === `Bearer ${pat}`) counts.userByPat += 1;
          else {
            counts.userRefused += 1;
            res.statusCode = 401;
            res.end("{}");
            return;
          }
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
    counts,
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
  /**
   * Every credential this edge holds, generated here in memory (F029) and
   * never sent to the orchestrator: `privacy` answers counts only (F030).
   */
  const secrets = {
    accessToken: randomBytes(20).toString("hex"),
    refreshToken: randomBytes(20).toString("hex"),
    clientSecret: randomBytes(20).toString("hex"),
    code: randomBytes(10).toString("hex"),
    /** Task-1567 V7: the read installation token the stand-in mints. */
    installationToken: `ghs_${randomBytes(18).toString("hex")}`,
    /**
     * Task-1567 V5: the user's personal access token (classic shape), put
     * through the page's operation into the sealing vault of stack `p`.
     */
    pat: `ghp_${randomBytes(18).toString("hex")}`,
  };
  /**
   * Stack `p` only (`prepare`): the stand-in, started before the vault
   * process that reaches it, and this edge's half of the vault link (its
   * key never leaves this process; the certificate is public).
   */
  let prepared:
    | {
        oauth: Awaited<ReturnType<typeof oauthStandIn>>;
        link: { keyPem: string; certPem: string };
      }
    | undefined;
  const newStandIn = () =>
    oauthStandIn(
      secrets.accessToken,
      secrets.refreshToken,
      secrets.installationToken,
      secrets.pat,
    );
  /** Stack `p`: the sealing vault's state dir, for the privacy scan. */
  let vaultStateDir = "";
  let standIn: { repoChecks: number; mints: number } | undefined;
  let edgeStateDir = "";
  let requests:
    | {
        since(...args: [string, undefined, number, number]): {
          records: unknown[];
        };
      }
    | undefined;
  const emit = serveControl({
    /** Task-1567 V5, stack `p`: the stand-in and the link identity first. */
    prepare: async () => {
      prepared = {
        oauth: await newStandIn(),
        link: selfSignedIdentity("pandeck-gateway-edge", "client"),
      };
      return {
        github: prepared.oauth.endpoint,
        certPem: prepared.link.certPem,
      };
    },
    start: async (message) => {
      const { accessToken } = secrets;
      const oauth = prepared?.oauth ?? (await newStandIn());
      standIn = oauth.counts;
      const stateDir = mkdtempSync(join(dir, "edge-"));
      edgeStateDir = stateDir;
      const fake = message.fake as { port: number; ca: string };
      /**
       * Stack `p`: the vault in its own sealing process, linked as
       * production links it; the page's `githubPersonalTokens` switch on;
       * the PAT check and C′ reach the stand-in through the seam.
       */
      const remote = message.vault as
        { port: number; certPem: string; stateDir: string } | undefined;
      if (remote && !prepared) throw new Error("stack p: start before prepare");
      vaultStateDir = remote?.stateDir ?? "";
      /**
       * The unsealed control (`unsealedPat`): this edge's in-process vault,
       * which does not seal, with the switch on; its PAT put must be
       * refused `vault_unsealed` (PD10) and the PAT reach no file.
       */
      const unsealedPat = message.unsealedPat === true;
      const personal = remote !== undefined || unsealedPat;
      const gateway = await startGateway({
        stateDir,
        clients: personal ? { githubPersonalTokens: true } : {},
        log: (line) => lines.push({ at: now(), line }),
        ...(remote && prepared
          ? {
              vault: {
                host: "127.0.0.1",
                port: remote.port,
                tls: {
                  keyPem: prepared.link.keyPem,
                  certPem: prepared.link.certPem,
                  peerCertPem: remote.certPem,
                },
              },
              githubApiEndpoint: oauth.endpoint,
            }
          : {
              integrationClients: {
                github: {
                  appId: 4242,
                  clientId: "fake-github-client-id",
                  clientSecret: secrets.clientSecret,
                  sign: () => Buffer.alloc(0),
                },
              },
              githubEndpoint: oauth.endpoint,
              ...(unsealedPat ? { githubApiEndpoint: oauth.endpoint } : {}),
            }),
        githubGitEndpoint: {
          connect: { host: "127.0.0.1", port: fake.port },
          ca: fake.ca,
        },
        gitPushLimits: message.limits as Partial<GitPushLimits>,
        gitPushDebug: (event) =>
          events.push({ ...event, epoch: performance.timeOrigin + event.at }),
      });
      const clients = gateway.clients!;
      requests = gateway.requests;
      clients.registry.addUser("u1");
      const connectOnce = () =>
        clients.userOperations.connectGithub("u1", {
          code: secrets.code,
          redirectUri: "https://gateway.example.test/auth/github/callback",
        });
      let connected: Awaited<ReturnType<typeof connectOnce>> | undefined;
      // A remote vault answers once its link is up (`vault_unavailable` before).
      for (let i = 0; !connected; i++)
        try {
          connected = await connectOnce();
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          if (!remote || code !== "vault_unavailable" || i >= 200) throw error;
          await delay(25);
        }
      assert.equal(connected.login, LOGIN);
      /** Stack `p`: the PAT, its identity proven, stored sealed (PD7, PD10). */
      let pat: Message = {};
      if (remote) {
        const set = await clients.userOperations.setGithubPat(
          "u1",
          secrets.pat,
        );
        assert.equal(set.configured, true);
        assert.equal(set.login, LOGIN);
        assert.ok(!JSON.stringify(set).includes(secrets.pat));
        pat = {
          patSha: sha(
            `Basic ${Buffer.from(`${LOGIN}:${secrets.pat}`).toString("base64")}`,
          ),
          patKind: set.tokenKind,
        };
      }
      if (unsealedPat)
        pat = {
          patRefusal: await clients.userOperations
            .setGithubPat("u1", secrets.pat)
            .then(
              () => "stored",
              (error: unknown) =>
                String((error as { code?: unknown }).code ?? "unknown"),
            ),
        };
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
        installSha: sha(
          `Basic ${Buffer.from(`x-access-token:${secrets.installationToken}`).toString("base64")}`,
        ),
        stateDir,
        ...pat,
      };
    },
    inFlight: () => ({ n: route?.inFlight ?? -1 }),
    /** Task-1567 V7: the stand-in's counts (numbers only). */
    standIn: () => ({ ...standIn }),
    /** F023: the model requests the edge recorded since `since` (epoch ms). */
    modelRequests: (message) => ({
      records: (
        (requests?.since("u1", undefined, 0, 500).records ?? []) as {
          at: number;
          host: string;
          method: string;
          path: string;
        }[]
      )
        .filter((one) => one.at >= (message.since as number))
        .map((one) => ({ host: one.host, method: one.method, path: one.path })),
    }),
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
    /**
     * F030: this edge's own credentials, their `Basic` header and base64
     * forms, and any `Basic ` prefix, over its log lines, the relay lines
     * handed in and every file under `work`. Counts only. The one exception
     * is the vault's own integration record (`accounts/int-…/
     * integration.json` in this edge's state dir), which stores the refresh
     * token by contract; it is still scanned for everything else.
     *
     * Task-1567 V5: the PAT, its `Basic` header and base64 forms too, and
     * `texts` (git's output, the vault's lines, the stand-in's records) as
     * lines. On stack `p` the records are the sealing vault's: its plaintext
     * `accounts/int-…/integration.json` (a tmpfs in production) may hold the
     * refresh token and the PAT, and nothing else; its `sealed/` files hold
     * neither. `patHeld` counts the records the PAT was found in: the scan
     * reads the very file the PAT went to (nonvacuous).
     */
    privacy: (message) => {
      const basicValue = Buffer.from(
        `${LOGIN}:${secrets.accessToken}`,
      ).toString("base64");
      // Task-1567 (V5): the read installation token, as sent and encoded.
      const installBasic = Buffer.from(
        `x-access-token:${secrets.installationToken}`,
      ).toString("base64");
      const patBasic = Buffer.from(`${LOGIN}:${secrets.pat}`).toString(
        "base64",
      );
      const all = [
        secrets.accessToken,
        secrets.refreshToken,
        secrets.clientSecret,
        secrets.code,
        basicValue,
        Buffer.from(secrets.accessToken).toString("base64"),
        `Basic ${basicValue}`,
        secrets.installationToken,
        installBasic,
        Buffer.from(secrets.installationToken).toString("base64"),
        secrets.pat,
        patBasic,
        `Basic ${patBasic}`,
        Buffer.from(secrets.pat).toString("base64"),
      ];
      // What a plaintext vault record may hold by contract: the refresh
      // token, and on stack `p` the PAT (its own record).
      const allowed = vaultStateDir
        ? [secrets.refreshToken, secrets.pat]
        : [secrets.refreshToken];
      const inRecord = all.filter((one) => !allowed.includes(one));
      const hits = (text: string, needles: string[]) =>
        needles.some((one) => text.includes(one));
      const relayLines = message.relayLines as string[];
      const texts = (message.texts as string[] | undefined) ?? [];
      const scanned = [...lines.map((one) => one.line), ...relayLines];
      const lineHits = scanned.filter((line) => hits(line, all)).length;
      const basicLines = scanned.filter((line) =>
        line.includes("Basic "),
      ).length;
      const textHits = texts.filter((text) => hits(text, all)).length;
      let files = 0;
      let fileHits = 0;
      let exempt = 0;
      let patHeld = 0;
      let sealedFiles = 0;
      // The plaintext records: the in-process vault's (this edge's state
      // dir), or on stack `p` the sealing vault's, never both.
      const recordRoot = vaultStateDir || edgeStateDir;
      const accounts = join(recordRoot, "accounts");
      const isRecord = (file: string) => {
        if (recordRoot === "" || !file.startsWith(`${accounts}/`)) return false;
        const parts = file.slice(accounts.length + 1).split("/");
        return (
          parts.length === 2 &&
          parts[0]!.startsWith("int-") &&
          parts[1] === "integration.json"
        );
      };
      for (const file of filesUnder(message.work as string)) {
        let text = "";
        try {
          text = readFileSync(file, "latin1");
        } catch {
          continue;
        }
        files += 1;
        if (vaultStateDir && file.startsWith(join(vaultStateDir, "sealed/")))
          sealedFiles += 1;
        const own = isRecord(file);
        if (own) exempt += 1;
        if (own && text.includes(secrets.pat)) patHeld += 1;
        if (hits(text, own ? inRecord : all)) fileHits += 1;
      }
      // Nonvacuous: the same matcher finds the Basic form in a line made here.
      const control =
        hits(`authorization: Basic ${basicValue}`, all) &&
        hits(`x ${secrets.refreshToken} x`, all) &&
        hits(`authorization: Basic ${installBasic}`, all) &&
        hits(`authorization: Basic ${patBasic}`, all) &&
        hits(`x ${secrets.pat} x`, all);
      return {
        needles: all.length,
        lines: scanned.length,
        lineHits,
        basicLines,
        texts: texts.length,
        textHits,
        files,
        fileHits,
        exempt,
        patHeld,
        sealedFiles,
        control,
      };
    },
    exit: async () => {
      await close?.();
      setTimeout(() => process.exit(0), 10);
      return {};
    },
  });
  // Only whether the guard's setting is in effect (D34).
  emit({ ev: "ready", purgeDelay0: process.env.MIMALLOC_PURGE_DELAY === "0" });
}

// --- role: vault (Task-1567 V5) ---------------------------------------------

/**
 * Stack `p`'s vault: the production `startVaultServer` (the code `vault.js`
 * runs, unchanged) in its own process, SEALING: one software recipient is
 * written before it starts and it is unlocked over its control socket, so
 * it admits a PAT put, which an unsealed vault refuses (PD10). It holds the
 * App's OAuth client, whose secret is generated here and never sent, and
 * reaches the edge's stand-in for GitHub. Its link key stays here; only its
 * certificate is answered. `privacy` scans the handed lines and every file
 * under `work` for that secret: counts only.
 */
async function roleVault(work: string): Promise<void> {
  const lines: string[] = [];
  const clientSecret = randomBytes(20).toString("hex");
  let close: (() => Promise<void>) | undefined;
  const emit = serveControl({
    start: async (message) => {
      const stateDir = mkdtempSync(join(work, "vault-p-"));
      const { publicKey, privateKey } = generateKeyPairSync("ec", {
        namedCurve: "prime256v1",
      });
      const privateKeyFile = join(stateDir, "software-key.pem");
      writeFileSync(
        privateKeyFile,
        privateKey.export({ type: "pkcs8", format: "pem" }) as string,
        { mode: 0o600 },
      );
      writeRecipients(stateDir, [
        recipientOf(
          publicKey.export({ type: "spki", format: "pem" }) as string,
          { privateKeyFile },
        ),
      ]);
      // Relative to this role's directory, `work`: a socket path is bounded
      // (108 bytes) and the scratch path is long.
      const controlSocket = relative(
        process.cwd(),
        join(stateDir, "control.sock"),
      );
      const identity = selfSignedIdentity("pandeck-gateway-vault", "server", [
        "localhost",
        "127.0.0.1",
      ]);
      const vault = await startVaultServer({
        stateDir,
        port: 0,
        tls: {
          keyPem: identity.keyPem,
          certPem: identity.certPem,
          peerCertPem: message.edgeCertPem as string,
        },
        controlSocket,
        log: (line) => lines.push(line),
        integrationClients: {
          github: {
            appId: 4242,
            clientId: "fake-github-client-id",
            clientSecret,
            sign: () => Buffer.alloc(0),
          },
        },
        githubEndpoint: message.github as {
          connect: { host: string; port: number };
          ca: string;
        },
      });
      close = () => vault.close();
      const unlocked = await askVaultControl(controlSocket, {
        method: "unlock",
        pin: "unused",
      });
      return {
        port: vault.port,
        certPem: identity.certPem,
        stateDir,
        unlocked: unlocked.ok === true,
      };
    },
    allLines: () => ({ lines }),
    privacy: (message) => {
      const hits = (text: string) => text.includes(clientSecret);
      const scanned = message.lines as string[];
      let files = 0;
      let fileHits = 0;
      for (const file of filesUnder(message.work as string)) {
        let text = "";
        try {
          text = readFileSync(file, "latin1");
        } catch {
          continue;
        }
        files += 1;
        if (hits(text)) fileHits += 1;
      }
      return {
        lines: scanned.length,
        lineHits: scanned.filter(hits).length,
        files,
        fileHits,
        control: hits(`client_secret=${clientSecret}&x`),
      };
    },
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
  /** Until it closes (D30). */
  socket: tls.TLSSocket | undefined;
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
      // D30: the observer keeps its counts, never the closed socket, so the
      // measured relay holds no socket the fixture added.
      socket.once("close", () => {
        one.socket = undefined;
      });
    }
    return socket;
  }) as typeof tls.connect;

  let close: (() => Promise<void>) | undefined;
  let referenceServer: http.Server | undefined;
  const lines: { at: number; line: string }[] = [];
  const emit = serveControl({
    start: async (message) => {
      // F023: production's `--intercept-ca-cert` shape, a CA of its own.
      const interceptCa = message.intercept
        ? loadInterceptCa(mkdtempSync(join(message.stateDir as string, "ica-")))
        : undefined;
      const relay = await startRelay({
        stateDir: message.stateDir as string,
        port: 0,
        ...(interceptCa ? { interceptCa } : {}),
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
                keepAliveTimeout?: number;
                connectionsCheckingInterval: number;
              },
            }
          : {}),
      });
      close = () => relay.close();
      return { port: relay.port, interceptCaPem: interceptCa?.certPem };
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
      sockets: pushConnections.flatMap(({ socket }) =>
        socket && !socket.destroyed
          ? [
              {
                localPort: socket.localPort,
                writableNeedDrain: socket.writableNeedDrain,
                writableLength: socket.writableLength,
                bytesWritten: socket.bytesWritten,
              },
            ]
          : [],
      ),
    }),
    allLines: () => ({ lines: lines.map((one) => one.line) }),
    /**
     * F032's reference: a natively LISTENING http.Server in this same
     * runtime, with the timeouts given and the relay's own `clientError`
     * destroy, answering as the edge does behind the relay: a GET at once,
     * a POST at once (400, the edge's unknown-prefix refusal status since
     * #405) before its body is whole.
     */
    reference: async (message) => {
      const server = http.createServer(
        message.modelTimeouts as http.ServerOptions,
        (req, res) => {
          req.resume();
          const body = req.method === "GET" ? "answer" : "no";
          res.writeHead(req.method === "GET" ? 200 : 400, {
            "content-length": String(body.length),
          });
          res.end(body);
        },
      );
      server.on("clientError", (_err, socket) => socket.destroy());
      await new Promise<void>((done) =>
        server.listen(0, "127.0.0.1", () => done()),
      );
      referenceServer = server;
      const closeRelay = close;
      close = async () => {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
        await closeRelay?.();
      };
      return { port: (server.address() as net.AddressInfo).port };
    },
    /** F032: the reference's own `closeIdleConnections()`, for parity. */
    referenceCloseIdle: () => {
      referenceServer?.closeIdleConnections();
      return {};
    },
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
  // Only whether the guard's setting is in effect (D34).
  emit({ ev: "ready", purgeDelay0: process.env.MIMALLOC_PURGE_DELAY === "0" });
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
 * One RSS baseline per process for a whole run (F024, D18): a 1 s idle
 * median taken once, after startup and before the first stream, then
 * sampled every 20 ms until `final`. Every stream, the warm series and the
 * early cases measure their peak against that same baseline; it is never
 * re-taken between them, so growth across them counts.
 */
async function rssBaseline(children: Child[]) {
  const idle: Record<string, number[]> = {};
  for (const child of children) idle[child.name] = [];
  const idleEnd = now() + 1_000;
  while (now() < idleEnd) {
    for (const child of children) idle[child.name]!.push(rssOf(child.pid));
    await delay(20);
  }
  const base: Record<string, number> = {};
  const peak: Record<string, number> = {};
  const last: Record<string, number> = {};
  const segments = new Set<Record<string, number>>();
  const lows = new Set<Record<string, number>>();
  for (const child of children) {
    base[child.name] = median(idle[child.name]!);
    peak[child.name] = last[child.name] = base[child.name]!;
  }
  const sample = () => {
    for (const child of children)
      try {
        const rss = rssOf(child.pid);
        last[child.name] = rss;
        peak[child.name] = Math.max(peak[child.name]!, rss);
        for (const segment of segments)
          segment[child.name] = Math.max(segment[child.name] ?? 0, rss);
        // A zombie's missing VmRSS reads as 0: no minimum from it.
        if (rss > 0)
          for (const low of lows)
            low[child.name] = Math.min(low[child.name] ?? Infinity, rss);
      } catch {
        // exited
      }
  };
  const timer = setInterval(sample, 20);
  const over = (values: Record<string, number>) => {
    const out: Record<string, number> = {};
    for (const child of children)
      out[child.name] =
        Math.max(values[child.name] ?? base[child.name]!, base[child.name]!) -
        base[child.name]!;
    return out;
  };
  return {
    baseline: { ...base },
    /** A stretch of work: its peak over the one baseline. */
    segment() {
      const segment: Record<string, number> = {};
      segments.add(segment);
      return {
        stop(): Record<string, number> {
          sample();
          segments.delete(segment);
          return over(segment);
        },
      };
    },
    /**
     * A stretch of work's minimum RSS per process, in bytes (D51: the soak's per-push minima). Sampled
     * at its start and end as well as every 20 ms, so a short stretch has
     * readings; a process with none (it exited) is absent from the result.
     */
    low() {
      const low: Record<string, number> = {};
      lows.add(low);
      sample();
      return {
        stop(): Record<string, number> {
          sample();
          lows.delete(low);
          return { ...low };
        },
      };
    },
    /**
     * Each process's RSS now over its baseline, in bytes (D51's quiescent residual),
     * read fresh; a process that cannot be read is absent from the result.
     */
    residual(): Record<string, number> {
      const out: Record<string, number> = {};
      for (const child of children)
        try {
          const rss = rssOf(child.pid);
          // A zombie has no VmRSS line, which reads as 0.
          if (rss > 0) out[child.name] = rss - base[child.name]!;
        } catch {
          // exited: absent, which the residual check fails
        }
      return out;
    },
    /** The run's peak over the baseline and its final residual, per process. */
    final(): {
      baselineMiB: Record<string, number>;
      peakOverMiB: Record<string, number>;
      residualMiB: Record<string, number>;
      peakOver: Record<string, number>;
    } {
      sample();
      clearInterval(timer);
      const peakOver = over(peak);
      const mib = (values: Record<string, number>) =>
        Object.fromEntries(
          Object.entries(values).map(([k, v]) => [k, +(v / MIB).toFixed(1)]),
        );
      const residual: Record<string, number> = {};
      for (const child of children)
        residual[child.name] = last[child.name]! - base[child.name]!;
      return {
        baselineMiB: mib(base),
        peakOverMiB: mib(peakOver),
        residualMiB: mib(residual),
        peakOver,
      };
    },
  };
}
type RssBaseline = Awaited<ReturnType<typeof rssBaseline>>;

const mibOf = (values: Record<string, number>) =>
  Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, +(v / MIB).toFixed(1)]),
  );

/**
 * D29: the run's load class, from the warm series' lowest 1-minute load
 * (set once, by `phaseWarm`). Until then, and for every 512 MiB stream,
 * the bound is 64 MiB.
 */
let loadClass: { loaded: boolean; lowestLoad: number } | undefined;
const rssBounds: Message[] = [];

/** The bound for a window (D29), recorded with the class it came from. */
function rssBound(window: string, streaming = false): number {
  const bound = !streaming && loadClass?.loaded ? RSS_LOADED_LIMIT : RSS_LIMIT;
  rssBounds.push({
    window,
    loadClass: loadClass
      ? loadClass.loaded
        ? "loaded"
        : "unloaded"
      : "before-warm",
    boundMiB: bound / MIB,
  });
  return bound;
}

/**
 * D51, the quiescent residual after a warm series (every V7 run and the
 * soak), per process: read `QUIESCENT_MS` after the series with no traffic,
 * it is at most 64 MiB over the process's fixed startup baseline. A
 * missing reading fails. D31's per-run window comparison is gone (D51):
 * growth is judged once per head, by the soak's fitted slope.
 */
function residualCheck(
  residual: Record<string, number>,
  procs: readonly string[],
): { failures: string[]; byProcess: Message } {
  const failures: string[] = [];
  const byProcess: Message = {};
  for (const proc of procs) {
    const left = residual[proc];
    const ok = left !== undefined && Number.isFinite(left);
    byProcess[proc] = { residualMiB: ok ? +(left / MIB).toFixed(1) : null };
    if (!ok)
      failures.push(`residual: ${proc} has no quiescent residual reading`);
    else if (left > RSS_LIMIT)
      failures.push(
        `residual: ${proc} quiescent residual ${(left / MIB).toFixed(1)} MiB over idle (limit ${RSS_LIMIT / MIB} MiB)`,
      );
  }
  return { failures, byProcess };
}

/**
 * Ordinary least squares of `y` on `x`: the slope and its standard error
 * (`sqrt(SSR / (n - 2) / Sxx)`), in `y`'s units per unit of `x`.
 */
function leastSquares(points: readonly { x: number; y: number }[]): {
  slope: number;
  stdErr: number;
  n: number;
} {
  const n = points.length;
  assert.ok(n >= 3, "a fit needs three points");
  const xMean = points.reduce((sum, p) => sum + p.x, 0) / n;
  const yMean = points.reduce((sum, p) => sum + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const p of points) {
    sxx += (p.x - xMean) ** 2;
    sxy += (p.x - xMean) * (p.y - yMean);
  }
  const slope = sxy / sxx;
  const intercept = yMean - slope * xMean;
  let ssr = 0;
  for (const p of points) ssr += (p.y - (intercept + slope * p.x)) ** 2;
  return { slope, stdErr: Math.sqrt(ssr / (n - 2) / sxx), n };
}

/**
 * D51, the soak's verdict per process: `perPush[i]` is push i+1's minimum
 * RSS (the lowest reading from that push's ticket to its end), and the
 * least-squares line over pushes `SOAK_FIT` (all 400 of them, none
 * missing) may rise at most `SOAK_SLOPE_LIMIT` per push. A series of any
 * other length, or a push without a reading, fails. No retry, no other
 * window: one definition.
 */
function soakVerdict(
  perPush: Record<string, number>[],
  procs: readonly string[],
): { failures: string[]; byProcess: Message } {
  const failures: string[] = [];
  const byProcess: Message = {};
  const [from, to] = SOAK_FIT;
  if (perPush.length !== SOAK_PUSHES)
    failures.push(
      `soak: ${perPush.length} pushes recorded, not ${SOAK_PUSHES}`,
    );
  for (const proc of procs) {
    const points: { x: number; y: number }[] = [];
    for (let x = from; x <= to; x++) {
      const y = perPush[x - 1]?.[proc];
      if (typeof y === "number" && Number.isFinite(y) && y > 0)
        points.push({ x, y });
    }
    if (points.length !== to - from + 1) {
      failures.push(
        `soak: ${proc} has ${points.length} of ${to - from + 1} pushes with an RSS reading`,
      );
      byProcess[proc] = { samples: points.length, slopeMiBPerPush: null };
      continue;
    }
    const fit = leastSquares(points);
    byProcess[proc] = {
      samples: fit.n,
      slopeMiBPerPush: +(fit.slope / MIB).toFixed(5),
      stdErrMiBPerPush: +(fit.stdErr / MIB).toFixed(5),
    };
    if (!(fit.slope <= SOAK_SLOPE_LIMIT))
      failures.push(
        `soak: ${proc} min RSS rises ${(fit.slope / MIB).toFixed(5)} MiB per push over pushes ${from}-${to} (limit ${SOAK_SLOPE_LIMIT / MIB})`,
      );
  }
  return { failures, byProcess };
}

/** The D51 checks themselves, on inputs whose verdicts are known. */
function memoryChecksSelfCheck(): void {
  const procs = ["relay", "edge"];
  // The residual: the limit passes, a byte over fails, missing fails.
  const flat = { relay: 10 * MIB, edge: 10 * MIB };
  const residualFailures = (values: Record<string, number>) =>
    residualCheck(values, procs).failures.length;
  assert.equal(residualFailures(flat), 0);
  assert.equal(residualFailures({ ...flat, edge: RSS_LIMIT }), 0);
  assert.equal(residualFailures({ ...flat, edge: RSS_LIMIT + 1 }), 1);
  assert.equal(residualFailures({ relay: flat.relay }), 1, "no residual");
  assert.equal(residualFailures({ ...flat, edge: Number.NaN }), 1);
  // The fit: a worked example (slope 0.7, SSR 2.3, Sxx 5) and exact lines.
  const worked = leastSquares([2, 4, 5, 4].map((y, i) => ({ x: i + 1, y })));
  assert.ok(Math.abs(worked.slope - 0.7) < 1e-12, "worked slope");
  assert.ok(Math.abs(worked.stdErr - Math.sqrt(0.23)) < 1e-12, "worked error");
  const line = leastSquares(
    Array.from({ length: 400 }, (_, i) => ({
      x: 101 + i,
      y: 90 * MIB + 3 * (101 + i),
    })),
  );
  assert.ok(Math.abs(line.slope - 3) < 1e-6 && line.stdErr < 1e-3);
  // The soak: per push i+1, `fn(i + 1)` bytes for the relay, flat edge.
  const soak = (fn: (push: number) => number, n = SOAK_PUSHES) =>
    Array.from({ length: n }, (_, i) => ({
      relay: fn(i + 1),
      edge: 80 * MIB,
    }));
  const soakFailures = (perPush: Record<string, number>[]) =>
    soakVerdict(perPush, procs).failures.length;
  assert.equal(soakFailures(soak(() => 90 * MIB)), 0, "flat passes");
  assert.equal(
    soakFailures(soak((x) => 90 * MIB + 0.99 * SOAK_SLOPE_LIMIT * x)),
    0,
    "just under the limit passes",
  );
  assert.equal(
    soakFailures(soak((x) => 90 * MIB + 1.01 * SOAK_SLOPE_LIMIT * x)),
    1,
    "just over the limit fails",
  );
  // Noise of ±8 MiB from push to push, flat underneath, passes; the
  // pushes before the fit window do not count, however they move.
  assert.equal(soakFailures(soak((x) => 90 * MIB + (x % 2 ? 8 : -8) * MIB)), 0);
  assert.equal(
    soakFailures(soak((x) => (x <= 100 ? 40 * MIB + x * MIB : 90 * MIB))),
    0,
    "the first 100 pushes are outside the fit",
  );
  // 499 pushes: the length, and push 500 missing for both processes.
  assert.equal(soakFailures(soak(() => 90 * MIB, SOAK_PUSHES - 1)), 3);
  const gap = soak(() => 90 * MIB);
  delete (gap[250] as Partial<Record<string, number>>).edge;
  assert.equal(soakFailures(gap), 1, "a push without a reading fails");
  const verdict = soakVerdict(
    soak(() => 90 * MIB),
    procs,
  );
  assert.deepEqual(verdict.byProcess.relay, {
    samples: 400,
    slopeMiBPerPush: 0,
    stdErrMiBPerPush: 0,
  });
}

/**
 * Ends a stack's one-baseline window (D18, F043): each process's peak over
 * its own pre-traffic baseline, within the window's D29 bound.
 */
function rssFinal(name: string, s: Stack): void {
  const final = s.rss!.final();
  const bound = rssBound(`rss-${name}`);
  for (const [proc, over] of Object.entries(final.peakOver))
    check(
      over <= bound,
      `rss ${name}: ${proc} peak ${(over / MIB).toFixed(1)} MiB over its run baseline (bound ${bound / MIB} MiB)`,
    );
  note(`rss-${name}`, {
    baselineMiB: final.baselineMiB,
    peakOverMiB: final.peakOverMiB,
    residualMiB: final.residualMiB,
    boundMiB: bound / MIB,
  });
}

// --- main: the stack --------------------------------------------------------

interface Stack {
  edge: Child;
  relay: Child;
  relayPort: number;
  socketPath: string;
  authSha: string;
  /** Task-1567 V7: sha256 of the `Basic` form of the edge's read installation token. */
  installSha: string;
  edgeStateDir: string;
  relayDir: string;
  /** The fake's listening port: the edge upstream's peer (J-3). */
  fakePort: number;
  /** Set once per stack before its first stream (F024). */
  rss?: RssBaseline;
  /** The relay's interception CA certificate, when it intercepts (F023). */
  interceptCaPem?: string;
  /** Task-1567 V5, stack `p`: the sealing vault's process. */
  vault?: Child;
  /** Stack `p`: sha256 of the `Basic` form of the user's PAT. */
  patSha?: string;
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
  /** The upload was still open (not stopped) when the first answer byte came. */
  uploadOpenAtAnswer: boolean | undefined;
}

/** A flood's length: never reached; it ends at the relay's FIN. */
const FLOOD_BYTES = 64 * 1024 * MIB;

/**
 * One raw push through the relay: a race-free chunked body of `bytes`
 * (seeded). With `flood` it never sends its last chunk and keeps writing
 * until the relay ends our side (S2). Resolves at the socket's close, or
 * rejects past `ms`.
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
    /**
     * The fake's received-byte count for this push (F031): a stall needs
     * STALL_MS with neither the client's nor the fake's count moving.
     */
    fakeProgress?: () => Promise<number>;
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
    uploadOpenAtAnswer: undefined,
  };
  const chunks: Buffer[] = [];
  socket.on("data", (data: Buffer) => {
    chunks.push(data);
    result.firstAt ??= now();
    result.uploadOpenAtAnswer ??= result.uploadStopAt === undefined;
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
    let last = "";
    let quietSince = now();
    let reported = false;
    let polling = false;
    stallTimer = setInterval(() => {
      if (polling || reported) return;
      polling = true;
      void (async () => {
        const atFake = options.fakeProgress
          ? await options.fakeProgress().catch(() => -1)
          : 0;
        const moved = `${socket.bytesWritten}/${chunks.length}/${atFake}`;
        if (moved !== last) {
          last = moved;
          quietSince = now();
        } else if (!reported && now() - quietSince >= STALL_MS) {
          reported = true;
          await options.onStall!(upload, socket);
        }
      })().finally(() => (polling = false));
    }, 250);
  }
  const writing = writeChunked(
    socket,
    options.flood ? FLOOD_BYTES : bytes,
    options.seed ?? "push",
    upload,
    {
      stop: () =>
        stopped() ||
        (options.abortAfter !== undefined &&
          upload.payload >= options.abortAfter),
      last: !options.flood,
    },
  ).then(() => {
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

/** Polls `predicate` every `everyMs` until it holds or `ms` has passed. */
async function waitFor(
  predicate: () => Promise<boolean>,
  ms: number,
  everyMs = 20,
): Promise<boolean> {
  const deadline = now() + ms;
  for (;;) {
    if (await predicate()) return true;
    if (now() > deadline) return false;
    await delay(everyMs);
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

type QueueRow = { local: string; peer: string; recvQ: number; sendQ: number };

/** Namespace-local `ss -tin` queues: ports and queue sizes only (J-3). */
async function ssQueues(): Promise<QueueRow[]> {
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

type DrainState = { writableNeedDrain: boolean; writableLength: number };

/**
 * J-3's verdict, per socket (F022): a socket "lost drain" when it needs a
 * drain with bytes queued while ITS OWN kernel rows (local or peer port
 * equal to its port) exist and all show Send-Q and Recv-Q 0. The edge's
 * upstream is matched by the fake's listening port (its peer), as the edge
 * reports no local port; with more than one live upstream those rows are
 * shared and the verdict for them is withheld (`ambiguous`), never guessed.
 */
function classifyStall(input: {
  client: DrainState & { port: number | undefined };
  relaySockets: (DrainState & { localPort: number })[];
  upstreams: DrainState[];
  fakePort: number;
  queues: QueueRow[];
}): { lost: string[]; ambiguous: boolean } {
  const rowsOf = (port: number | undefined) =>
    port === undefined
      ? []
      : input.queues.filter(
          (one) => one.local === `:${port}` || one.peer === `:${port}`,
        );
  const lost = (state: DrainState, rows: QueueRow[]) =>
    state.writableNeedDrain &&
    state.writableLength > 0 &&
    rows.length > 0 &&
    rows.every((one) => one.sendQ === 0 && one.recvQ === 0);
  const found: string[] = [];
  if (lost(input.client, rowsOf(input.client.port))) found.push("client");
  input.relaySockets.forEach((one, i) => {
    if (lost(one, rowsOf(one.localPort))) found.push(`relay${i}`);
  });
  const ambiguous = input.upstreams.length > 1;
  if (!ambiguous)
    input.upstreams.forEach((one, i) => {
      if (lost(one, rowsOf(input.fakePort))) found.push(`upstream${i}`);
    });
  return { lost: found, ambiguous };
}

/**
 * The classifier's own positive and negative cases (F022), synthetic rows
 * only; a wrong verdict is a harness defect. Case "unrelatedBusy" is the
 * one the old namespace-wide check got wrong (a busy unrelated socket hid a
 * lost upstream drain).
 */
function classifyStallSelfCheck(): Message {
  const need = { writableNeedDrain: true, writableLength: 4096 };
  const calm = { writableNeedDrain: false, writableLength: 0 };
  const row = (local: number, peer: number, sendQ = 0, recvQ = 0) => ({
    local: `:${local}`,
    peer: `:${peer}`,
    sendQ,
    recvQ,
  });
  const base = {
    client: { ...calm, port: 5001 },
    relaySockets: [],
    fakePort: 7000,
  };
  const cases: {
    name: string;
    input: Parameters<typeof classifyStall>[0];
    want: string[];
  }[] = [
    {
      name: "upstreamLost",
      input: {
        ...base,
        upstreams: [need],
        queues: [row(6001, 7000), row(7000, 6001)],
      },
      want: ["upstream0"],
    },
    {
      name: "unrelatedBusy",
      input: {
        ...base,
        upstreams: [need],
        queues: [row(6001, 7000), row(7000, 6001), row(5001, 4000, 900_000)],
      },
      want: ["upstream0"],
    },
    {
      name: "upstreamKernelFull",
      input: {
        ...base,
        upstreams: [need],
        queues: [row(6001, 7000, 2_500_000), row(7000, 6001, 0, 6_000_000)],
      },
      want: [],
    },
    {
      name: "upstreamNoDrainNeeded",
      input: {
        ...base,
        upstreams: [calm],
        queues: [row(6001, 7000), row(7000, 6001)],
      },
      want: [],
    },
    {
      name: "noRows",
      input: { ...base, upstreams: [need], queues: [] },
      want: [],
    },
    {
      name: "clientLostRelayFull",
      input: {
        client: { ...need, port: 5001 },
        relaySockets: [{ ...need, localPort: 5500 }],
        upstreams: [],
        fakePort: 7000,
        queues: [row(5001, 4000), row(4000, 5001), row(5500, 443, 300_000)],
      },
      want: ["client"],
    },
  ];
  const results = cases.map((one) => {
    const got = classifyStall(one.input).lost;
    return {
      name: one.name,
      want: one.want,
      got,
      ok: JSON.stringify(got) === JSON.stringify(one.want),
    };
  });
  return { cases: results, ok: results.every((one) => one.ok) };
}

/**
 * J-3's discriminator on a stall: counts only, at the client, the relay's
 * edge-side tunnel sockets and the edge's upstream socket, with their own
 * kernel queue rows (`classifyStall`).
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
  const client = {
    writableNeedDrain: socket.writableNeedDrain,
    writableLength: socket.writableLength,
    bytesWritten: socket.bytesWritten,
    drainListener: upload.waitingDrain,
  };
  const upstreams = edgeConnections
    .map((one) => one.upstream as DrainState | undefined)
    .filter((one): one is DrainState => one !== undefined);
  const verdict = classifyStall({
    client: { ...client, port: socket.localPort },
    relaySockets,
    upstreams,
    fakePort: s.fakePort,
    queues,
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
    lostAt: verdict.lost,
    upstreamAmbiguous: verdict.ambiguous,
    bunLostDrain: verdict.lost.length > 0,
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
 * written race-free; raw sha256 parity and ≤ `boundMs` each. Each body must
 * also meet the pacing floor (F018): the sink paused exactly
 * ⌊raw bytes / quantum⌋ times, its measured pauses add up to that many
 * `pauseMs`, and the body took no less; one below it means the sink did
 * not pace, a harness defect.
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
  let belowFloor = 0;
  let falseWrites = 0;
  let floorMs = 0;
  let minPausedMs = Number.POSITIVE_INFINITY;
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
      falseWrites: 0,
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
    const [digest, total, pauses, paused] = answer.trim().split(" ");
    const due = Math.floor(upload.rawBytes / options.quantum);
    floorMs = due * options.pauseMs;
    // The sink paced: every due quantum paused, the measured pauses add up
    // to the floor, and the body (answered only after the last pause) took
    // no less; a timer never fires early by more than its clock's rounding.
    const pausedMs = Number(paused);
    minPausedMs = Math.min(minPausedMs, pausedMs);
    if (
      Number(pauses) !== due ||
      !(pausedMs + 2 >= floorMs) ||
      ms + 2 < floorMs
    )
      belowFloor += 1;
    falseWrites += upload.falseWrites ?? 0;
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
    floorMs,
    minPausedMs: Number.isFinite(minPausedMs) ? +minPausedMs.toFixed(1) : null,
    belowFloor,
    falseWrites,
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
    if (!ok) upload.falseWrites = (upload.falseWrites ?? 0) + 1;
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
    const window = s.rss!.segment();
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
    const bound = rssBound(`stream-${i}`, true);
    check(
      (over.relay ?? 0) <= bound,
      `stream ${i}: relay RSS over the run baseline ${over.relay}`,
    );
    check(
      (over.edge ?? 0) <= bound,
      `stream ${i}: edge RSS over the run baseline ${over.edge}`,
    );
    runs.push({
      ms: Math.round(now() - result.startAt),
      rawParity: record?.rawSha === result.upload.rawSha,
      payloadParity: record?.payloadSha === result.upload.payloadSha,
      framing: record?.te,
      rssOverBaselineMiB: {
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
  const connected = s.interceptCaPem
    ? await interceptedRequest(s, s.interceptCaPem)
    : undefined;
  // CONNECT without interception: closed as at base, never a push.
  let connectClosed: boolean | undefined;
  let connectAnswer = "";
  if (!s.interceptCaPem) {
    const connect = net.connect({ port: s.relayPort, host: "127.0.0.1" });
    connect.on("error", () => {});
    await new Promise<void>((done) => connect.once("connect", done));
    connect.on(
      "data",
      (data: Buffer) => (connectAnswer += data.toString("latin1")),
    );
    connect.write(
      "CONNECT api.example.test:443 HTTP/1.1\r\nHost: api.example.test:443\r\n\r\n",
    );
    connectClosed = await new Promise<boolean>((done) => {
      connect.once("close", () => done(true));
      setTimeout(() => done(false), 3_000);
    });
    connect.destroy();
  }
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
    ...(connected ? { intercepted: connected } : { connectClosed }),
    connectPush: /github-git/.test(connectAnswer),
  };
  check(
    first && second && firstMs <= 1_000 && secondMs <= 1_000,
    "model keep-alive pair not served within 1 s",
  );
  check(refused, "no raw 421 for a push URL on a model connection");
  if (connected)
    check(
      connected.tunnel === 200 &&
        connected.authorized &&
        connected.status > 0 &&
        connected.byEdge,
      `CONNECT through the interception CA not answered by the edge: ${JSON.stringify(connected)}`,
    );
  else
    check(
      connectClosed === true && !result.connectPush,
      "CONNECT not closed as at base",
    );
  return result;
}

/**
 * F023: a CONNECT to an intercepted host through the sniffing listener, TLS
 * to the relay's interception CA, then one request in the tunnel, read to
 * close. Routed means the edge's request log holds that GET; a status is
 * recorded, and whether the body carries the shared refusal marker.
 */
async function interceptedRequest(
  s: Stack,
  caPem: string,
): Promise<{
  tunnel: number;
  authorized: boolean;
  status: number;
  byEdge: boolean;
  refusalMarker: boolean;
  edgeRecords: Message[];
  ms: number;
}> {
  const started = now();
  const since = Date.now() - 1;
  const socket = net.connect({ port: s.relayPort, host: "127.0.0.1" });
  socket.on("error", () => {});
  const out = {
    tunnel: 0,
    authorized: false,
    status: 0,
    byEdge: false,
    refusalMarker: false,
    edgeRecords: [] as Message[],
    ms: 0,
  };
  try {
    await new Promise<void>((done) => socket.once("connect", done));
    socket.write(
      "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n",
    );
    out.tunnel = await new Promise<number>((done) => {
      let head = Buffer.alloc(0);
      const onData = (data: Buffer) => {
        head = Buffer.concat([head, data]);
        if (head.indexOf("\r\n\r\n") === -1) return;
        socket.removeListener("data", onData);
        socket.pause();
        done(
          Number(/^HTTP\/1\.1 (\d{3})/.exec(head.toString("latin1"))?.[1] ?? 0),
        );
      };
      socket.on("data", onData);
      socket.once("close", () => done(0));
      setTimeout(() => done(0), 3_000);
    });
    if (out.tunnel !== 200) return out;
    const secure = tls.connect({
      socket,
      servername: "api.anthropic.com",
      ca: [caPem],
    });
    secure.on("error", () => {});
    const chunks: Buffer[] = [];
    secure.on("data", (data: Buffer) => chunks.push(data));
    const closed = new Promise<void>((done) => {
      secure.once("close", () => done());
      setTimeout(done, 5_000);
    });
    await new Promise<void>((done) => {
      secure.once("secureConnect", done);
      secure.once("close", done);
    });
    out.authorized = secure.authorized;
    secure.write(
      "GET /v1/models HTTP/1.1\r\nHost: api.anthropic.com\r\nConnection: close\r\n\r\n",
    );
    await closed;
    secure.destroy();
    const text = Buffer.concat(chunks).toString("latin1");
    out.status = Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0);
    // The relay and the edge share one marker text, so "answered by the
    // edge" is read from the edge's own request log, not from the body.
    out.refusalMarker = text.includes(GATEWAY_REFUSAL_MARKER);
    out.edgeRecords = (await s.edge.ask("modelRequests", { since }))
      .records as Message[];
    out.byEdge = out.edgeRecords.some(
      (one) => one.method === "GET" && String(one.path).endsWith("/v1/models"),
    );
    return out;
  } finally {
    socket.destroy();
    out.ms = Math.round(now() - started);
  }
}

/**
 * `n` consecutive warm 32 MiB pushes on `s`, each ≤ 5 s with 0 stalls
 * (F011, J-2, J-3) and raw parity, with each push's minimum RSS per
 * process (D51) and the lowest and highest 1-minute load. `modelAt(i)`
 * runs the model control after push i (0-based), inside its window.
 */
async function warmPushes(
  s: Stack,
  fake: Child,
  n: number,
  label: string,
  modelAt: (i: number) => boolean,
) {
  const times: number[] = [];
  const loads: number[] = [];
  const stalls: Message[] = [];
  const models: Message[] = [];
  let parity = 0;
  /** Each push's minimum RSS per process, push 1 first. */
  const perPush: Record<string, number>[] = [];
  const window = s.rss!.segment();
  for (let i = 0; i < n; i++) {
    const pushLow = s.rss!.low();
    loads.push(loadavg()[0]!);
    const ticket = await ticketFor(s, "sink");
    const from = await fakeCount(fake);
    let stall: Message | undefined;
    const result = await rawPush(s, "sink", ticket, 32 * MIB, {
      seed: `${label}-${i}`,
      ms: 60_000,
      onStall: async (upload, socket) => {
        stall = { iteration: i, ...(await discriminate(s, upload, socket)) };
        socket.destroy();
      },
      fakeProgress: async () =>
        (await records(fake, from)).reduce(
          (sum, one) => sum + one.rawBytes + 1,
          0,
        ),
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
    check(result.status === 200, `${label} ${i}: status ${result.status}`);
    check(ms <= 5_000, `${label} ${i}: ${Math.round(ms)} ms`);
    if (modelAt(i)) models.push(await modelControl(s));
    perPush.push(pushLow.stop());
  }
  loads.push(loadavg()[0]!);
  const over = window.stop();
  check(stalls.length === 0, `${label}: ${stalls.length} stalls`);
  check(parity === n, `${label}: raw parity ${parity}/${n}`);
  return { times, loads, stalls, models, parity, perPush, over };
}

/** Each push's minimum per process in MiB, recorded (no bound). */
const perPushMiB = (perPush: Record<string, number>[]) =>
  Object.fromEntries(
    ["relay", "edge"].map((proc) => [
      proc,
      perPush.map((one) =>
        one[proc] === undefined ? null : +(one[proc]! / MIB).toFixed(1),
      ),
    ]),
  );

/** D29: a series' load class, from its lowest 1-minute load. */
function classifyLoad(loads: number[]) {
  const lowestLoad = Math.min(...loads);
  loadClass = { loaded: lowestLoad >= LOADED_AT, lowestLoad };
  return {
    class: loadClass.loaded ? "loaded" : "unloaded",
    lowestLoad: +lowestLoad.toFixed(2),
    loadedAt: LOADED_AT,
  };
}

/**
 * 100 warm 32 MiB pushes with the model control every 25, then D51's
 * quiescent residual (D31's window comparison is removed).
 */
async function phaseWarm(s: Stack, fake: Child, sizes: Sizes) {
  const series = await warmPushes(
    s,
    fake,
    sizes.warm,
    "warm",
    (i) => i % 25 === 12 || (sizes.warm < 13 && i === sizes.warm - 1),
  );
  // D51: quiet for 10 s, then each process's residual over idle.
  await delay(QUIESCENT_MS);
  const residual = residualCheck(s.rss!.residual(), ["relay", "edge"]);
  for (const failure of residual.failures) check(false, failure);
  note("residual", {
    residualAfterMs: QUIESCENT_MS,
    residualLimitMiB: RSS_LIMIT / MIB,
    byProcess: residual.byProcess,
    perPushMinMiB: perPushMiB(series.perPush),
  });
  // D29: classified by the lowest reading during the series.
  note("loadClass", classifyLoad(series.loads));
  const bound = rssBound("warm");
  const { times, loads, over } = series;
  check(
    (over.relay ?? 0) <= bound && (over.edge ?? 0) <= bound,
    `warm: RSS over the run baseline (bound ${bound / MIB} MiB)`,
  );
  note("warm", {
    n: sizes.warm,
    maxMs: Math.round(Math.max(...times)),
    medianMs: Math.round(median(times)),
    p95Ms: Math.round(p95(times)),
    rawParity: series.parity,
    stalls: series.stalls,
    bunLostDrain: series.stalls.some((one) => one.bunLostDrain === true),
    load1Min: +Math.min(...loads).toFixed(2),
    load1Max: +Math.max(...loads).toFixed(2),
    rssOverBaselineMiB: {
      relay: +((over.relay ?? 0) / MIB).toFixed(1),
      edge: +((over.edge ?? 0) / MIB).toFixed(1),
    },
    model: series.models,
  });
}

/**
 * D51's soak, once per head: on the one long-lived stack `s`, 500
 * consecutive warm 32 MiB pushes (no model control between them), then
 * per process the least-squares slope of the per-push minima over pushes
 * 101-500 (≤ 0.02 MiB per push), the series' peak over the fixed startup
 * baseline within D29's bound for the soak's own load class, and the
 * residual 10 s after the series ≤ 64 MiB over that baseline.
 */
async function phaseSoak(s: Stack, fake: Child) {
  const series = await warmPushes(s, fake, SOAK_PUSHES, "soak", () => false);
  await delay(QUIESCENT_MS);
  const residual = residualCheck(s.rss!.residual(), ["relay", "edge"]);
  for (const failure of residual.failures) check(false, failure);
  const load = classifyLoad(series.loads);
  const bound = rssBound("soak");
  const verdict = soakVerdict(series.perPush, ["relay", "edge"]);
  for (const failure of verdict.failures) check(false, failure);
  const byProcess: Message = {};
  for (const proc of ["relay", "edge"]) {
    const peak = series.over[proc];
    check(
      peak !== undefined && peak <= bound,
      `soak: ${proc} peak ${peak === undefined ? "missing" : `${(peak / MIB).toFixed(1)} MiB`} over its startup baseline (bound ${bound / MIB} MiB)`,
    );
    byProcess[proc] = {
      ...(verdict.byProcess[proc] as Message),
      peakOverMiB: peak === undefined ? null : +(peak / MIB).toFixed(1),
      ...(residual.byProcess[proc] as Message),
    };
  }
  note("soak", {
    pushes: SOAK_PUSHES,
    fit: SOAK_FIT,
    slopeLimitMiBPerPush: SOAK_SLOPE_LIMIT / MIB,
    loadClass: load,
    peakBoundMiB: bound / MIB,
    residualAfterMs: QUIESCENT_MS,
    residualLimitMiB: RSS_LIMIT / MIB,
    baselineMiB: mibOf(s.rss!.baseline),
    byProcess,
    rawParity: series.parity,
    stalls: series.stalls,
    maxMs: Math.round(Math.max(...series.times)),
    medianMs: Math.round(median(series.times)),
    p95Ms: Math.round(p95(series.times)),
    load1Min: +Math.min(...series.loads).toFixed(2),
    load1Max: +Math.max(...series.loads).toFixed(2),
    perPushMinMiB: perPushMiB(series.perPush),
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
        flood: true,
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
      // Under the flood the request never ends (F019): the answer comes
      // mid-upload and the FIN by the 2 s drain, never at a request end.
      const ok =
        result.status === record?.answerStatus &&
        result.status !== 0 &&
        identical &&
        result.whole &&
        result.uploadOpenAtAnswer === true &&
        requestEnd === undefined &&
        record?.complete !== true &&
        wholeAfterMs <= 1_000 &&
        finAfterWhole >= 0 &&
        finAfterWhole <= 3_000 &&
        // Cross-process stamps: 50 ms for the two clocks and the hop.
        (result.finAt ?? 0) >= finFloor - 50 &&
        (result.error === undefined ||
          (result.closeAt ?? 0) >= (result.wholeAt ?? Infinity));
      check(
        ok,
        `github-first ${mode} #${i}: ${result.status} identical=${identical} whole=${Math.round(wholeAfterMs)} fin=${Math.round(finAfterWhole)} floor=${Math.round((result.finAt ?? 0) - finFloor)} openAtAnswer=${result.uploadOpenAtAnswer} requestEnded=${requestEnd !== undefined} err=${result.error}`,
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
        uploadOpenAtAnswer: result.uploadOpenAtAnswer ?? null,
        payloadAtAnswerMiB: +(result.sentAtAnswer / MIB).toFixed(2),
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
 * Local early answers while the client floods (never its last chunk):
 * the answer comes while the upload is open, whole ≤ 1 s after the local
 * decision (F020), the FIN by the 2 s drain (never at once into the upload),
 * the upload stopped by that FIN, no reset before whole; the edge-whole and
 * relay-receipt hops to the client ≤ 1 s (I-4). The decision is the edge's
 * `answer` stamp; a relay-local one (`relay`) has no edge stamp, so the
 * request's start, never later than the decision, bounds it.
 */
async function localEarly(
  name: string,
  s: Stack,
  push: () => Promise<RawResult>,
  status: number,
  decidedBy: "edge" | "relay" = "edge",
): Promise<Message> {
  const since = now();
  const result = await push();
  const events = (await s.edge.ask("events", { since }))
    .events as (GitPushEvent & { epoch: number })[];
  const edgeWhole = events.find((one) => one.name === "whole");
  const edgeAnswer = events.find((one) => one.name === "answer");
  // Cross-process stamps: 50 ms for the two clocks and the hop.
  const decisionAt =
    decidedBy === "edge" ? (edgeAnswer?.epoch ?? Infinity) : result.startAt;
  const slack = decidedBy === "edge" ? 50 : 0;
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
  const wholeAfterDecision =
    result.wholeAt !== undefined ? result.wholeAt - decisionAt : Infinity;
  const finAfterWhole =
    result.finAt !== undefined && result.wholeAt !== undefined
      ? result.finAt - result.wholeAt
      : Infinity;
  const edgeToClient =
    edgeWhole && result.wholeAt !== undefined
      ? result.wholeAt - edgeWhole.epoch
      : undefined;
  const relayToClient =
    relayFirst !== undefined && result.firstAt !== undefined
      ? result.firstAt - relayFirst
      : undefined;
  const ok =
    result.status === status &&
    result.body.toString("utf8").startsWith(GATEWAY_REFUSAL_MARKER) &&
    result.whole &&
    result.uploadOpenAtAnswer === true &&
    wholeAfterDecision <= 1_000 + slack &&
    answerToWhole <= 1_000 &&
    finAfterWhole >= LINGER_MS - 50 &&
    finAfterWhole <= LINGER_MS + 1_000 &&
    stopAfterWhole <= LINGER_MS + 1_000 &&
    (decidedBy === "relay" || edgeToClient !== undefined) &&
    (edgeToClient ?? 0) <= 1_000 + slack &&
    (relayToClient ?? 0) <= 1_000 + 50 &&
    (result.error === undefined ||
      (result.closeAt ?? 0) >= (result.wholeAt ?? Infinity));
  check(
    ok,
    `local ${name}: ${result.status} afterDecision=${Math.round(wholeAfterDecision)} whole=${Math.round(answerToWhole)} fin=${Math.round(finAfterWhole)} stop=${Math.round(stopAfterWhole)} openAtAnswer=${result.uploadOpenAtAnswer} edgeToClient=${edgeToClient === undefined ? "-" : Math.round(edgeToClient)} relayToClient=${relayToClient === undefined ? "-" : Math.round(relayToClient)} err=${result.error}`,
  );
  return {
    name,
    status: result.status,
    decidedBy,
    wholeAfterDecisionMs: Math.round(wholeAfterDecision),
    uploadOpenAtAnswer: result.uploadOpenAtAnswer ?? null,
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
      () =>
        rawPush(s, "sink", stale, 64 * MIB, {
          seed: "t401",
          flood: true,
          ms: 30_000,
        }),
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
        rawPush(s, "ctl", capTicket, 64 * MIB, {
          seed: "c413",
          flood: true,
          ms: 30_000,
        }),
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
        rawPush(s, "sink", busyTicket, 64 * MIB, {
          seed: "busy",
          flood: true,
          ms: 30_000,
        }),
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
        rawPush(overflow, "sink", t2, 64 * MIB, {
          seed: "ovf",
          flood: true,
          ms: 30_000,
        }),
      503,
      "relay",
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
    const since = now();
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
    // F042, D37: the status git reported and which hop produced it.
    const statuses = [...result.stderr.matchAll(/HTTP (\d{3})/g)];
    const gitStatus = statuses.length > 0 ? Number(statuses.at(-1)![1]) : null;
    const origin =
      gitStatus === null
        ? null
        : pushAnswerOrigins(
            [gitStatus],
            (await stack.edge.ask("events", { since }))
              .events as GitPushEvent[],
          )[0]!;
    const ok =
      result.code !== 0 &&
      (name !== "413" || origin === "edge") &&
      !result.killed &&
      result.ms <= GIT_BOUND_MS &&
      expect.test(result.stderr) &&
      !RESET_TEXT.test(result.stderr) &&
      free >= 0 &&
      duringError === undefined;
    check(
      ok,
      `git ${name}: code ${result.code} ${result.ms} ms killed=${result.killed} slots=${free} stderr-match=${expect.test(result.stderr)} reset=${RESET_TEXT.test(result.stderr)} status=${gitStatus} origin=${origin}`,
    );
    const got = await records(fake, before);
    rows.push({
      name,
      ms: result.ms,
      code: result.code,
      gitStatus,
      origin,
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

/** D16's seam values for stack d; test-only, never production values. */
const D16_TIMEOUTS = {
  headersTimeout: 300,
  requestTimeout: 900,
  keepAliveTimeout: 500,
  connectionsCheckingInterval: 50,
};
/**
 * F032 tolerances: a row passes when the relay's handed-on socket and the
 * native-listening reference both close inside the row's window (its
 * deadline, up to one check interval plus 250 ms of scheduling late) and
 * within 150 ms of each other, with no bytes after the stall (the relay's
 * `clientError` destroys; the reference does the same).
 */
const D16_LATE_MS = D16_TIMEOUTS.connectionsCheckingInterval + 250;
const D16_PAIR_MS = 150;

/** Whether `promise` settles within `ms`; the timer is cleared either way. */
async function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((done) => {
        timer = setTimeout(() => done(false), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * D52: a D16 probe connection stamped by its own socket events. Every
 * listener attaches before `connect`, so no event comes before it:
 * `answerAt` is the `data` event that completed the first whole answer
 * (its arrival as this socket sees it), `answerEnd` the offset after that
 * answer's last byte, `closeAt` the `close` event. Nothing here polls, so
 * no polling interval reaches a stamp.
 */
function stampedConnection(port: number) {
  const socket = net.connect({ port, host: "127.0.0.1" });
  const seen: {
    text: string;
    answerAt: number | undefined;
    answerEnd: number | undefined;
    closeAt: number | undefined;
    error: string | null;
  } = {
    text: "",
    answerAt: undefined,
    answerEnd: undefined,
    closeAt: undefined,
    error: null,
  };
  let answered: () => void = () => {};
  const answer = new Promise<void>((done) => (answered = done));
  socket.on("error", (err: NodeJS.ErrnoException) => {
    seen.error = err.code ?? "error";
  });
  socket.on("data", (data: Buffer) => {
    const at = now();
    seen.text += data.toString("latin1");
    if (seen.answerAt !== undefined) return;
    const first = answerOf(Buffer.from(seen.text, "latin1"));
    if (!first?.whole) return;
    seen.answerAt = at;
    seen.answerEnd =
      Buffer.byteLength(first.head, "latin1") + 4 + first.raw.length;
    answered();
  });
  const closed = new Promise<void>((done) =>
    socket.once("close", () => {
      seen.closeAt = now();
      done();
    }),
  );
  const connected = Promise.race([
    new Promise<void>((done) => socket.once("connect", done)),
    closed,
  ]);
  return { socket, seen, connected, answer, closed };
}

/**
 * Waits up to 2 s for a stamped connection's first whole answer and
 * returns when the wait noticed it. By default the wait is the answer's
 * own event; `pollMs` makes it poll instead, as the probe did before D52
 * (every 20 ms), which only `phaseStamp` asks for. Either way the start
 * stamp is `seen.answerAt`, never this return value.
 */
async function noticeAnswer(
  c: ReturnType<typeof stampedConnection>,
  pollMs?: number,
): Promise<number | undefined> {
  if (pollMs === undefined) await settlesWithin(c.answer, 2_000);
  else await waitFor(async () => c.seen.answerAt !== undefined, 2_000, pollMs);
  return c.seen.answerAt === undefined ? undefined : now();
}

/**
 * One D16 row on `port`: writes `bytes` (after one whole kept-alive answer
 * when `keptAlive`; nothing at all for the idle kept-alive row) and times
 * its close from its start: the write, or with no `bytes` the kept-alive
 * answer's arrival event (D52); no start, no close time. `bytesAfter`
 * counts every byte after the kept-alive answer's last byte, or all of
 * them on a fresh connection; `answered` is the first status line among
 * them (the early 404's own head included). With `pollMs` (D52's proof only) the
 * answer is noticed by polling instead of on its event; the start stamp
 * is the event either way.
 */
async function d16Probe(
  port: number,
  bytes: string | undefined,
  keptAlive: boolean,
  ms: number,
  pollMs?: number,
) {
  const host = `Host: 127.0.0.1:${port}\r\n`;
  const c = stampedConnection(port);
  await c.connected;
  let from = 0;
  let noticedAt: number | undefined;
  if (keptAlive) {
    c.socket.write(`GET /v1/models HTTP/1.1\r\n${host}\r\n`);
    noticedAt = await noticeAnswer(c, pollMs);
    from = c.seen.answerEnd ?? c.seen.text.length;
  }
  let started: number | undefined;
  if (bytes !== undefined) {
    started = now();
    c.socket.write(bytes.replace("{host}", host));
  } else started = c.seen.answerAt;
  if (started !== undefined)
    await settlesWithin(c.closed, started + ms - now());
  c.socket.destroy();
  const { closeAt, answerAt } = c.seen;
  const closedMs =
    started !== undefined && closeAt !== undefined && closeAt - started <= ms
      ? Math.round(closeAt - started)
      : null;
  const later = c.seen.text.slice(from);
  return {
    closedMs,
    answered: /HTTP\/1\.1 (\d{3})/.exec(later)?.[1] ?? null,
    bytesAfter: later.length,
    // Kept-alive rows: how late the wait noticed the answer, and the close
    // time the old poll-noticed stamp would have given (recorded only).
    noticedLagMs:
      noticedAt === undefined || answerAt === undefined
        ? null
        : Math.round(noticedAt - answerAt),
    polledStampMs:
      noticedAt === undefined || closeAt === undefined
        ? null
        : Math.round(closeAt - noticedAt),
  };
}

/** The D16 window for a row with `deadline`: 20 ms early to the late allowance. */
const d16InWindow = (closedMs: number | null, deadline: number) =>
  closedMs !== null &&
  closedMs >= deadline - 20 &&
  closedMs <= deadline + D16_LATE_MS;

async function phaseD16(stack: Stack, fake: Child): Promise<void> {
  const reference = (
    await stack.relay.ask("reference", { modelTimeouts: D16_TIMEOUTS })
  ).port as number;
  const probe = d16Probe;
  const rows: {
    name: string;
    bytes: string | undefined;
    keptAlive: boolean;
    deadline: number;
    answer: string | null;
  }[] = [
    {
      name: "headersTimeout",
      bytes: "GET /v1/models?stalled=1 HTTP/1.1\r\n{host}",
      keptAlive: false,
      deadline: D16_TIMEOUTS.headersTimeout,
      answer: null,
    },
    {
      name: "headersTimeoutKeptAlive",
      bytes: "GET /v1/models?stalled=2 HTTP/1.1\r\n{host}",
      keptAlive: true,
      deadline: D16_TIMEOUTS.headersTimeout,
      answer: null,
    },
    {
      // The edge (and the reference) answer this POST at once; the body
      // never completes, so requestTimeout still ends the connection.
      name: "requestTimeoutAfterEarlyAnswer",
      bytes:
        "POST /v1/messages HTTP/1.1\r\n{host}Content-Length: 100\r\n\r\nabc",
      keptAlive: false,
      deadline: D16_TIMEOUTS.requestTimeout,
      // Exactly the native reference's early answer (F032): the edge's
      // unknown-prefix 400 (refusals.ts, #405), as the relay hands it on.
      answer: "400",
    },
    {
      name: "keepAliveTimeout",
      bytes: undefined,
      keptAlive: true,
      // Node's and Bun's own buffer: keepAliveTimeout + 1000 ms.
      deadline: D16_TIMEOUTS.keepAliveTimeout + 1_000,
      answer: null,
    },
  ];
  const results: Message[] = [];
  for (const row of rows) {
    const window = row.deadline + D16_LATE_MS + 1_000;
    const relay = [];
    const native = [];
    for (let i = 0; i < 3; i++) {
      relay.push(
        await probe(stack.relayPort, row.bytes, row.keptAlive, window),
      );
      native.push(await probe(reference, row.bytes, row.keptAlive, window));
    }
    const inWindow = (one: { closedMs: number | null }) =>
      d16InWindow(one.closedMs, row.deadline);
    const answerOk = (one: { answered: string | null; bytesAfter: number }) =>
      row.answer === null ? one.bytesAfter === 0 : one.answered === row.answer;
    const nativeMedian = median(native.map((one) => one.closedMs ?? Infinity));
    const ok =
      native.every((one) => inWindow(one) && answerOk(one)) &&
      relay.every(
        (one) =>
          inWindow(one) &&
          answerOk(one) &&
          Math.abs(one.closedMs! - nativeMedian) <= D16_PAIR_MS,
      );
    check(
      ok,
      `D16: ${row.name} on the handed-on relay socket is not at native parity: ${JSON.stringify({ relay, native })}`,
    );
    results.push({
      name: row.name,
      windowMs: [row.deadline - 20, row.deadline + D16_LATE_MS],
      relay,
      native,
      ok,
    });
  }
  /**
   * closeIdleConnections ends an idle kept-alive connection at once (F032):
   * asked right after a whole answer, it must close within
   * `CLOSE_IDLE_MS` of the ask, long before the keep-alive deadline
   * (keepAliveTimeout + 1000 ms after the answer) could. The native
   * reference's own `closeIdleConnections()` is measured the same way.
   */
  const CLOSE_IDLE_MS = 300;
  const idleThenClose = async (
    port: number,
    ask: () => Promise<unknown>,
  ): Promise<{
    closedMs: number | null;
    afterAnswerMs: number | null;
    error: string | null;
  }> => {
    // D52: the answer's and the close's own events stamp both times.
    const c = stampedConnection(port);
    await c.connected;
    c.socket.write(
      `GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`,
    );
    await noticeAnswer(c);
    const asked = now();
    await ask();
    await settlesWithin(c.closed, asked + 3_000 - now());
    c.socket.destroy();
    const { closeAt, answerAt, error } = c.seen;
    return {
      closedMs: closeAt === undefined ? null : Math.round(closeAt - asked),
      afterAnswerMs:
        closeAt === undefined || answerAt === undefined
          ? null
          : Math.round(closeAt - answerAt),
      error,
    };
  };
  const keepAliveDeadline = D16_TIMEOUTS.keepAliveTimeout + 1_000;
  const closeIdleOk = (one: {
    closedMs: number | null;
    afterAnswerMs: number | null;
    error: string | null;
  }) =>
    one.closedMs !== null &&
    one.closedMs <= CLOSE_IDLE_MS &&
    one.afterAnswerMs !== null &&
    one.afterAnswerMs < keepAliveDeadline - 500 &&
    one.error === null;
  const nativeIdle = await idleThenClose(reference, () =>
    stack.relay.ask("referenceCloseIdle"),
  );
  // A held push keeps the relay's stop draining (5 s), so its backstop
  // destroy cannot be what closes the idle socket in time.
  const heldTicket = await ticketFor(stack, "hold");
  const heldPush = rawPush(stack, "hold", heldTicket, MIB, {
    seed: "d16-hold",
    ms: 60_000,
  });
  await waitFor(
    async () => ((await stack.edge.ask("inFlight")).n as number) >= 1,
    10_000,
  );
  let closing: Promise<Message> | undefined;
  const relayIdle = await idleThenClose(stack.relayPort, async () => {
    closing = stack.relay.ask("close");
  });
  await fake.ask("release");
  await heldPush.catch(() => undefined);
  const closeMs = ((await closing!).ms as number) ?? 0;
  check(
    closeIdleOk(nativeIdle) && closeIdleOk(relayIdle),
    `D16: closeIdleConnections did not end an idle handed-on socket at native parity: ${JSON.stringify({ relay: relayIdle, native: nativeIdle })}`,
  );
  note("d16", {
    provenance: {
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : "node",
      reference:
        "natively listening http.Server, same process role and runtime as the relay, same timeouts, clientError destroy",
      timeouts: D16_TIMEOUTS,
      lateMs: D16_LATE_MS,
      pairMs: D16_PAIR_MS,
      // D52: stamped by the probe socket's own events, never by a poll.
      start:
        "the write; for the idle keepAliveTimeout row the answer's arrival data event",
      close: "the probe socket's close event",
    },
    rows: results,
    closeIdle: {
      boundMs: CLOSE_IDLE_MS,
      keepAliveDeadlineMs: keepAliveDeadline,
      relay: relayIdle,
      native: nativeIdle,
    },
    relayCloseMs: Math.round(closeMs),
  });
}

/** D52's proof: how the keep-alive row's answer is noticed (undefined: its event). */
const STAMP_POLLS: (number | undefined)[] = [undefined, 20, 200];
/** D52's proof: samples per side and way of noticing. */
const STAMP_REPEATS = 3;
/**
 * D52's proof: how far apart the medians of one side's close times may be
 * across the ways of noticing. It is the 20 ms early tolerance, a tenth of
 * the 200 ms poll, so a stamp that still followed the poll would show.
 */
const STAMP_SPREAD_MS = 20;

/**
 * D52's repeated probe (mode `stamp`): D16's keep-alive row on the relay
 * and the native reference, `STAMP_REPEATS` times per side for each entry
 * of `STAMP_POLLS`: the answer noticed on its event, or by polling every
 * 20 ms (the old probe's interval) or every 200 ms. The start stamp is the
 * answer's arrival event in all of them, so per side the close times'
 * medians stay within `STAMP_SPREAD_MS`, and every sample stays in D16's
 * window with no byte after the answer. The positive control: polling at
 * 200 ms noticed the answer a median of at least 100 ms late, and the old
 * poll-noticed stamp is recorded beside each sample, so the proof did
 * exercise a lag the new stamp does not see.
 */
async function phaseStamp(stack: Stack): Promise<void> {
  const reference = (
    await stack.relay.ask("reference", { modelTimeouts: D16_TIMEOUTS })
  ).port as number;
  const deadline = D16_TIMEOUTS.keepAliveTimeout + 1_000;
  const window = deadline + D16_LATE_MS + 1_000;
  const sides: Message = {};
  for (const [side, port] of [
    ["relay", stack.relayPort],
    ["native", reference],
  ] as const) {
    const byPoll: Message[] = [];
    for (const pollMs of STAMP_POLLS) {
      const samples = [];
      for (let i = 0; i < STAMP_REPEATS; i++)
        samples.push(await d16Probe(port, undefined, true, window, pollMs));
      const closed = samples.map((one) => one.closedMs ?? Infinity);
      byPoll.push({
        noticed: pollMs === undefined ? "event" : `poll ${pollMs} ms`,
        closedMs: samples.map((one) => one.closedMs),
        medianClosedMs: median(closed),
        bytesAfter: samples.map((one) => one.bytesAfter),
        noticedLagMs: samples.map((one) => one.noticedLagMs),
        polledStampMs: samples.map((one) => one.polledStampMs),
      });
      for (const one of samples)
        check(
          d16InWindow(one.closedMs, deadline) && one.bytesAfter === 0,
          `D52: ${side} keep-alive sample outside D16's window or with bytes after the answer: ${JSON.stringify(one)}`,
        );
    }
    const medians = byPoll.map((one) => one.medianClosedMs as number);
    const spread = Math.max(...medians) - Math.min(...medians);
    check(
      Number.isFinite(spread) && spread <= STAMP_SPREAD_MS,
      `D52: ${side} keep-alive close time moves with the polling interval (median spread ${spread} ms, limit ${STAMP_SPREAD_MS})`,
    );
    const slowest = byPoll.at(-1)!;
    const lag = median(
      (slowest.noticedLagMs as (number | null)[]).map((one) => one ?? -1),
    );
    check(
      lag >= 100,
      `D52: ${side} polling every ${String(STAMP_POLLS.at(-1))} ms noticed the answer only ${lag} ms late; the proof exercised no lag`,
    );
    sides[side] = { byPoll, medianSpreadMs: spread, slowPollLagMs: lag };
  }
  note("stamp", {
    row: "keepAliveTimeout",
    start: "the answer's arrival: the probe socket's own data event",
    windowMs: [deadline - 20, deadline + D16_LATE_MS],
    repeats: STAMP_REPEATS,
    spreadLimitMs: STAMP_SPREAD_MS,
    sides,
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

// --- Task-1567 V7: the fetch row (upload-pack through edge and relay) -------------

/** Streaming de-chunker: payload bytes out, `whole` at the last chunk's CRLF. */
function dechunker() {
  let state: "size" | "data" | "crlf" | "trailer" | "done" = "size";
  let line = "";
  let left = 0;
  const out = { whole: false, error: false };
  return {
    out,
    feed(data: Buffer, onPayload: (part: Buffer) => void): void {
      let at = 0;
      while (at < data.length && state !== "done" && !out.error) {
        if (state === "size" || state === "trailer") {
          const nl = data.indexOf(0x0a, at);
          const end = nl < 0 ? data.length : nl + 1;
          line += data.subarray(at, end).toString("latin1");
          at = end;
          if (nl < 0) break;
          const text = line.replace(/\r?\n$/, "");
          line = "";
          if (state === "trailer") {
            if (text === "") {
              state = "done";
              out.whole = true;
            }
            continue;
          }
          const size = parseInt(text.split(";")[0]!, 16);
          if (Number.isNaN(size)) {
            out.error = true;
            break;
          }
          if (size === 0) state = "trailer";
          else {
            left = size;
            state = "data";
          }
        } else if (state === "data") {
          const take = Math.min(left, data.length - at);
          onPayload(data.subarray(at, at + take));
          at += take;
          left -= take;
          if (!left) state = "crlf";
        } else {
          // The CRLF after a chunk, possibly split across reads.
          line += data.subarray(at, at + 1).toString("latin1");
          at += 1;
          if (line.length === 2) {
            if (line !== "\r\n") out.error = true;
            line = "";
            state = "size";
          }
        }
      }
    },
  };
}

interface FetchRead {
  status: number;
  head: string;
  rawSha: string;
  payloadSha: string;
  rawBytes: number;
  payloadBytes: number;
  whole: boolean;
  framing: string;
  startAt: number;
  headAt: number | undefined;
  wholeAt: number | undefined;
  closeAt: number | undefined;
  stall: { from: number; to: number } | undefined;
  pauses: number;
  pausedMs: number;
  /** [epoch ms, raw answer bytes consumed] at every read. */
  timeline: [number, number][];
  error: string | undefined;
}

/**
 * One upload-pack POST through the relay with a ticket (a protocol v2
 * `command=fetch` request), its answer read slowly: a full stall of
 * `stallMs` once the head is in, then `pauseMs` per whole MiB consumed (the
 * sink's pacing rule). Ends when the answer is whole (then closes), at
 * close, or rejects past `ms`.
 */
function slowFetch(
  s: Stack,
  repo: string,
  ticket: string,
  pacing: { stallMs: number; pauseMs: number },
  ms: number,
): Promise<FetchRead> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port: s.relayPort, host: "127.0.0.1" });
    const raw = createHash("sha256");
    const payload = createHash("sha256");
    const chunked = dechunker();
    const r: FetchRead = {
      status: 0,
      head: "",
      rawSha: "",
      payloadSha: "",
      rawBytes: 0,
      payloadBytes: 0,
      whole: false,
      framing: "",
      startAt: now(),
      headAt: undefined,
      wholeAt: undefined,
      closeAt: undefined,
      stall: undefined,
      pauses: 0,
      pausedMs: 0,
      timeline: [],
      error: undefined,
    };
    let headBuf = Buffer.alloc(0);
    let length: number | undefined;
    let quantum = 0;
    let settled = false;
    const timer = setTimeout(() => {
      socket.destroy();
      finish(new Error(`${repo}: no end within ${ms} ms`));
    }, ms);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      r.rawSha = raw.digest("hex");
      r.payloadSha = payload.digest("hex");
      if (error) reject(error);
      else resolve(r);
    };
    const body = (data: Buffer) => {
      raw.update(data);
      r.rawBytes += data.length;
      r.timeline.push([now(), r.rawBytes]);
      if (r.framing === "chunked")
        chunked.feed(data, (part) => {
          payload.update(part);
          r.payloadBytes += part.length;
        });
      else {
        payload.update(data);
        r.payloadBytes += data.length;
      }
      if (chunked.out.error) r.error = "bad chunk framing";
      const whole =
        r.framing === "chunked"
          ? chunked.out.whole
          : length !== undefined && r.payloadBytes >= length;
      if (whole && !r.whole) {
        r.whole = true;
        r.wholeAt = now();
        socket.end();
        return;
      }
      quantum += data.length;
      const due = Math.floor(quantum / MIB);
      if (due > 0 && r.stall) {
        quantum -= due * MIB;
        r.pauses += due;
        socket.pause();
        const from = now();
        setTimeout(() => {
          r.pausedMs += now() - from;
          socket.resume();
        }, due * pacing.pauseMs);
      }
    };
    socket.on("data", (data: Buffer) => {
      if (r.headAt !== undefined) return body(data);
      headBuf = Buffer.concat([headBuf, data]);
      const end = headBuf.indexOf("\r\n\r\n");
      if (end < 0) return;
      r.headAt = now();
      r.head = headBuf.subarray(0, end).toString("latin1");
      r.status = Number(/^HTTP\/1\.1 (\d{3})/.exec(r.head)?.[1] ?? 0);
      const field = (name: string) =>
        new RegExp(`^${name}:\\s*(.*)$`, "im").exec(r.head)?.[1]?.trim();
      const cl = field("content-length");
      if (/chunked/i.test(field("transfer-encoding") ?? ""))
        r.framing = "chunked";
      else if (cl !== undefined) {
        r.framing = "length";
        length = Number(cl);
      } else r.framing = "close";
      const rest = headBuf.subarray(end + 4);
      headBuf = Buffer.alloc(0);
      if (rest.length) body(rest);
      // The full stall, once, right after the head.
      if (pacing.stallMs > 0 && !r.whole) {
        const from = now();
        socket.pause();
        setTimeout(() => {
          r.stall = { from, to: now() };
          socket.resume();
        }, pacing.stallMs);
      } else r.stall = { from: now(), to: now() };
    });
    socket.on("error", (err) => {
      r.error ??= err.message;
    });
    socket.on("close", () => {
      r.closeAt = now();
      finish();
    });
    const request = pkt("command=fetch\n") + "0001" + pkt("done\n") + "0000";
    socket.write(
      `POST /github-git/${OWNER}/${repo}.git/git-upload-pack HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${s.relayPort}\r\n` +
        `Authorization: ${basic(ticket)}\r\n` +
        "Content-Type: application/x-git-upload-pack-request\r\n" +
        `Accept: ${UPLOAD_PACK_RESULT}\r\n` +
        "Git-Protocol: version=2\r\n" +
        `Content-Length: ${Buffer.byteLength(request)}\r\n` +
        "\r\n" +
        request,
    );
  });
}

/** git with its stdout, for the fetch row's real clone. */
function gitOut(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(
      "git",
      args,
      { cwd, env, timeout: GIT_BOUND_MS + 5_000, killSignal: "SIGKILL" },
      (err, stdout, stderr) => {
        const failure = err as (Error & { code?: unknown }) | null;
        done({
          code: failure
            ? typeof failure.code === "number"
              ? failure.code
              : -1
            : 0,
          stdout: stdout.trim(),
          stderr,
        });
      },
    );
  });
}

const mibOne = (bytes: number) => +(bytes / MIB).toFixed(1);

/**
 * Real git through stack `s`'s route: its own home, the production helper
 * behind a shim holding only the socket path, nothing else configured.
 */
function routeGit(s: Stack, gitDir: string) {
  for (const sub of ["home", "xdg"]) mkdirSync(join(gitDir, sub));
  const shim = join(gitDir, "helper.sh");
  writeFileSync(
    shim,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(process.argv[1]!)} git-credential ${JSON.stringify(s.socketPath)} "$1"\n`,
  );
  chmodSync(shim, 0o700);
  const config = join(gitDir, "config");
  writeFileSync(
    config,
    [
      `[credential "http://127.0.0.1:${s.relayPort}"]`,
      "\thelper =",
      `\thelper = "!${shim}"`,
      "\tuseHttpPath = true",
      "[user]",
      "\temail = test@example.org",
      "\tname = Test",
      "",
    ].join("\n"),
  );
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(gitDir, "home"),
    XDG_CONFIG_HOME: join(gitDir, "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: config,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file:http",
  };
  const ok = async (cwd: string, args: string[]) => {
    const result = await gitOut(cwd, env, args);
    assert.equal(result.code, 0, `git ${args[0]}: ${result.stderr}`);
    return result.stdout;
  };
  return { env, ok };
}

/**
 * Task-1567 V7, the fetch row on its own stack `f` (production limits, the
 * switch off, so every fetch carries the vault's read installation token):
 *
 * 1. A real small `git clone` (protocol v2) and a protocol v0 fetch of a
 *    new commit through the route, against `git http-backend` behind the
 *    stand-in.
 * 2. Two 512 MiB upload-pack answers (chunked, then Content-Length), each
 *    read by a slow client: byte parity (raw and payload sha256), the
 *    reader at its pacing floor, backpressure (a `false` write, a drain wait
 *    over the stall, no progress over its second half, the stand-in never
 *    more than 64 MiB ahead), and edge and relay within 64 MiB of their
 *    idle baseline in the stream's window.
 * 3. The stack's peak, and its residual `QUIESCENT_MS` after the streams,
 *    within 64 MiB of that baseline, whatever the load class (strict).
 * 4. The stand-in saw only the installation token's `Basic` form, never a
 *    ticket; every edge line that chose a credential chose `installation`.
 */
async function phaseFetch(s: Stack, fake: Child, work: string, sizes: Sizes) {
  const since = now();
  const fromRecord = await fakeCount(fake);
  // The real repository: two commits with 1 MiB of seeded data each.
  const gitDir = mkdtempSync(join(work, "fetch-git-"));
  const { env, ok } = routeGit(s, gitDir);
  const root = join(work, "upstream");
  const bare = join(root, OWNER, `${CLONE_REPO}.git`);
  mkdirSync(join(root, OWNER), { recursive: true });
  await ok(work, ["init", "-q", "--bare", "-b", "main", bare]);
  const seed = join(gitDir, "seed");
  await ok(gitDir, ["init", "-q", "-b", "main", seed]);
  const next = seeded("v7-clone");
  const commit = async (name: string) => {
    writeFileSync(
      join(seed, name),
      Buffer.concat(Array.from({ length: 16 }, () => next())),
    );
    await ok(seed, ["add", name]);
    await ok(seed, ["commit", "-q", "-m", name]);
    await ok(seed, ["push", "-q", bare, "HEAD:refs/heads/main"]);
    return ok(seed, ["rev-parse", "HEAD"]);
  };
  const first = await commit("one.bin");
  await fake.ask("configure", {
    answerBytes: sizes.answerBytes,
    cloneRoot: root,
  });

  const route = `http://127.0.0.1:${s.relayPort}/github-git/${OWNER}/${CLONE_REPO}.git`;
  const dest = join(gitDir, "clone");
  const cloneStart = now();
  const cloned = await gitOut(gitDir, env, ["clone", "-q", route, dest]);
  const cloneMs = Math.round(now() - cloneStart);
  check(
    cloned.code === 0,
    `fetch: the real clone failed (code ${cloned.code}): ${cloned.stderr
      .split("\n")
      .filter((line) => line && !line.includes("pdpt_"))
      .join(" | ")}`,
  );
  const cloneHead =
    cloned.code === 0 ? await ok(dest, ["rev-parse", "HEAD"]) : "";
  check(cloneHead === first, "fetch: the clone's HEAD is not the repository's");
  // A commit the clone lacks, fetched with protocol v0.
  const second = await commit("two.bin");
  const fetched =
    cloned.code === 0
      ? await gitOut(dest, env, [
          "-c",
          "protocol.version=0",
          "fetch",
          "-q",
          "origin",
        ])
      : { code: -1, stdout: "", stderr: "" };
  check(
    fetched.code === 0,
    `fetch: the v0 fetch failed (code ${fetched.code})`,
  );
  const fetchedHead =
    fetched.code === 0 ? await ok(dest, ["rev-parse", "origin/main"]) : "";
  check(fetchedHead === second, "fetch: the v0 fetch did not bring the commit");
  const cloneRecords = (await records(fake, fromRecord)).filter(
    (one) => one.repo === CLONE_REPO,
  );
  const authed = cloneRecords.filter((one) => one.authSha !== sha(""));
  const posts = authed.filter((one) => one.method === "POST");
  check(
    authed.length >= 4 && posts.length >= 2,
    `fetch: the clone and fetch reached the stand-in ${authed.length} times (${posts.length} POST)`,
  );
  check(
    cloneRecords.every((one) => one.service === "upload-pack"),
    "fetch: a clone request was not upload-pack",
  );
  check(
    authed.every((one) => one.authSha === s.installSha),
    "fetch: a clone request carried another credential than the installation token",
  );
  check(
    cloneRecords.every((one) => !one.ticketSeen),
    "fetch: a ticket reached the stand-in",
  );
  check(
    authed.some((one) => one.gitProtocol === "version=2") &&
      authed.some((one) => !one.gitProtocol.includes("version=2")),
    "fetch: the clone and fetch did not use protocol v2 and v0",
  );
  const clone = {
    cloneMs,
    cloneCode: cloned.code,
    fetchCode: fetched.code,
    headMatches: cloneHead === first,
    fetchedMatches: fetchedHead === second,
    requests: cloneRecords.map(
      (one) =>
        `${one.method} ${one.path.split("/").pop()} ${one.gitProtocol || "-"} ${one.contentEncoding || "-"} ${one.answerStatus ?? "-"} ${one.authSha === s.installSha ? "installation" : one.authSha === sha("") ? "none" : "other"}`,
    ),
  };

  // The 512 MiB answers.
  const answered = async (repo: string, from: number) => {
    const deadline = now() + 60_000;
    for (;;) {
      const hit = fake.events.find(
        (one, i) => i >= from && one.ev === "answered" && one.repo === repo,
      );
      if (hit) return hit;
      if (now() > deadline)
        throw new Error(`fake: no answered event for ${repo}`);
      await delay(20);
    }
  };
  const pacing = { stallMs: sizes.answerStallMs, pauseMs: sizes.answerPauseMs };
  const streams: Message[] = [];
  for (const [repo, framing] of Object.entries(BIG_ANSWERS)) {
    const ticket = await ticketFor(s, repo);
    const fromEvent = fake.events.length;
    const fromRecords = await fakeCount(fake);
    const window = s.rss!.segment();
    const startAt = now();
    const result = await slowFetch(s, repo, ticket, pacing, 900_000);
    const over = window.stop();
    const durationMs = Math.round(now() - startAt);
    const a = await answered(repo, fromEvent);
    const request = (await records(fake, fromRecords)).find(
      (one) => one.repo === repo,
    );
    const timeline = result.timeline;
    const consumedAt = (t: number) => {
      let lo = 0;
      let hi = timeline.length - 1;
      let best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (timeline[mid]![0] <= t) {
          best = timeline[mid]![1];
          lo = mid + 1;
        } else hi = mid - 1;
      }
      return best;
    };
    const progress = a.progress as [number, number][];
    let maxLead = 0;
    for (const [t, written] of progress)
      maxLead = Math.max(maxLead, written - consumedAt(t));
    const writtenBy = (t: number) =>
      progress.reduce((m, [at, w]) => (at <= t ? Math.max(m, w) : m), 0);
    const stall = result.stall;
    const plateau =
      stall !== undefined &&
      writtenBy(stall.from + pacing.stallMs / 2) === writtenBy(stall.to);
    const longWaits = a.longWaits as { from: number; ms: number }[];
    const stallWait = stall
      ? longWaits.find(
          (one) => one.from < stall.to && one.from + one.ms > stall.from,
        )
      : undefined;
    const parity =
      result.status === 200 &&
      result.whole &&
      a.complete === true &&
      result.rawSha === a.rawSha &&
      result.payloadSha === a.payloadSha &&
      result.payloadBytes === sizes.answerBytes &&
      result.rawBytes === a.rawBytes;
    const name = `fetch ${repo}`;
    check(
      parity,
      `${name}: status/whole/sha256 parity (status ${result.status}, whole ${result.whole}, client ${result.payloadBytes} B, stand-in ${String(a.payloadBytes)} B)`,
    );
    check(result.framing === framing, `${name}: framing ${result.framing}`);
    check(
      new RegExp(`^content-type:\\s*${UPLOAD_PACK_RESULT}\\s*$`, "im").test(
        result.head,
      ),
      `${name}: the upload-pack content-type did not arrive`,
    );
    check(result.error === undefined, `${name}: client error ${result.error}`);
    check(
      request?.authSha === s.installSha && request.ticketSeen === false,
      `${name}: the stand-in did not see the installation token alone`,
    );
    check(
      result.pausedMs >= result.pauses * pacing.pauseMs * 0.95 &&
        durationMs >= result.pauses * pacing.pauseMs + pacing.stallMs,
      `${name}: the reader was not at its pacing floor`,
    );
    check(
      (a.falseWrites as number) > 0,
      `${name}: the stand-in never met backpressure`,
    );
    check(plateau, `${name}: the stand-in kept writing through the stall`);
    check(
      stallWait !== undefined && stallWait.ms >= pacing.stallMs / 2,
      `${name}: no stand-in drain wait covering the stall`,
    );
    check(
      maxLead <= RSS_LIMIT,
      `${name}: the stand-in ran ${mibOne(maxLead)} MiB ahead of the reader (bound 64)`,
    );
    for (const proc of ["edge", "relay"])
      check(
        (over[proc] ?? Infinity) <= RSS_LIMIT,
        `${name}: ${proc} ${mibOne(over[proc] ?? Number.NaN)} MiB over its idle baseline (bound 64)`,
      );
    rssBound(`fetch-${repo}`, true);
    streams.push({
      repo,
      framing: result.framing,
      status: result.status,
      whole: result.whole,
      payloadBytes: result.payloadBytes,
      rawParity: result.rawSha === a.rawSha,
      payloadParity: result.payloadSha === a.payloadSha,
      durationMs,
      slowReader: {
        stallMs: pacing.stallMs,
        pauseMsPerMiB: pacing.pauseMs,
        pauses: result.pauses,
        pausedMs: Math.round(result.pausedMs),
      },
      backpressure: {
        falseWrites: a.falseWrites,
        drainWaitMs: a.drainWaitMs,
        longestDrainMs: a.longestDrainMs,
        waitDuringStallMs: stallWait ? Math.round(stallWait.ms) : null,
        plateau,
        maxLeadMiB: mibOne(maxLead),
      },
      windowOverBaselineMiB: mibOf(over),
    });
  }

  const inFlight = (await s.edge.ask("inFlight")).n;
  check(
    inFlight === 0,
    `fetch: the edge has ${String(inFlight)} requests in flight`,
  );
  const standIn = await s.edge.ask("standIn");
  check(
    (standIn.mints as number) >= 1,
    "fetch: the vault never minted a read installation token",
  );
  // The edge's lines for this row: every one that chose a credential chose
  // the installation token, and was forwarded.
  const lines = (
    (await s.edge.ask("lines", { since })).lines as string[]
  ).filter((line) => /credential=/.test(line) && !/credential=none/.test(line));
  check(
    lines.length >= posts.length + Object.keys(BIG_ANSWERS).length,
    `fetch: ${lines.length} edge lines chose a credential`,
  );
  check(
    lines.every(
      (line) =>
        line.includes("credential=installation") &&
        line.includes("outcome=forwarded"),
    ),
    "fetch: an edge line chose another credential, or was not forwarded",
  );

  // Quiescent residual and the stack's peak, both strictly within 64 MiB.
  await delay(QUIESCENT_MS);
  const residual = residualCheck(s.rss!.residual(), ["relay", "edge"]);
  for (const failure of residual.failures) check(false, `fetch ${failure}`);
  const final = s.rss!.final();
  for (const [proc, over] of Object.entries(final.peakOver))
    check(
      over <= RSS_LIMIT,
      `rss f: ${proc} peak ${mibOne(over)} MiB over its run baseline (bound 64, strict)`,
    );
  note("fetch", {
    clone,
    streams,
    standIn,
    edgeLines: lines.length,
    rss: {
      baselineMiB: final.baselineMiB,
      peakOverMiB: final.peakOverMiB,
      residualAfterMs: QUIESCENT_MS,
      residual: residual.byProcess,
      boundMiB: RSS_LIMIT / MIB,
    },
  });
}

/** An edge line's chosen credential word, or none (git's ticketless ask). */
const chosenCredentials = (lines: string[]) =>
  lines.filter(
    (line) => /credential=/.test(line) && !/credential=none/.test(line),
  );

/**
 * Task-1567 V5, the PAT row on its own stack `p`: the vault in its own
 * SEALING process (production `startVaultServer`, unchanged), linked to the
 * edge as production links it; the switch on; the user's PAT stored through
 * the page's operation (identity proven, sealed). Real git, through relay
 * and edge to `git http-backend` behind the stand-in:
 *
 * 1. `PAT_REPO`, off the App (C′ `uncovered`): a clone (protocol v2) and a
 *    push that lands. Every request the stand-in sees carries the PAT's
 *    `Basic` form and no ticket; every edge line that chose a credential
 *    chose `pat` and was forwarded.
 * 2. `CLONE_REPO`, covered: a clone with the read installation token, the
 *    PAT stored but not sent.
 * 3. `FORBIDDEN_REPO`, its user-token check 403 (C′ `unknown`): the fixed
 *    coverage refusal; nothing reaches the stand-in's git side.
 *
 * Returns git's output, for the hygiene scan.
 */
async function phasePat(
  s: Stack,
  fake: Child,
  work: string,
): Promise<string[]> {
  const fromRecord = await fakeCount(fake);
  const gitDir = mkdtempSync(join(work, "pat-git-"));
  const { env, ok } = routeGit(s, gitDir);
  const texts: string[] = [];
  const run = async (cwd: string, args: string[]) => {
    const result = await gitOut(cwd, env, args);
    texts.push(result.stdout, result.stderr);
    return result;
  };
  const shown = (text: string) =>
    text
      .split("\n")
      .filter((line) => line && !line.includes("pdpt_"))
      .join(" | ");
  const root = join(work, "upstream-pat");
  mkdirSync(join(root, OWNER), { recursive: true });
  const bare = (repo: string) => join(root, OWNER, `${repo}.git`);
  for (const repo of [PAT_REPO, CLONE_REPO])
    await ok(work, ["init", "-q", "--bare", "-b", "main", bare(repo)]);
  await ok(work, [
    "--git-dir",
    bare(PAT_REPO),
    "config",
    "http.receivepack",
    "true",
  ]);
  const seed = join(gitDir, "seed");
  await ok(gitDir, ["init", "-q", "-b", "main", seed]);
  writeFileSync(join(seed, "one.txt"), "one\n");
  await ok(seed, ["add", "one.txt"]);
  await ok(seed, ["commit", "-q", "-m", "one"]);
  for (const repo of [PAT_REPO, CLONE_REPO])
    await ok(seed, ["push", "-q", bare(repo), "HEAD:refs/heads/main"]);
  const first = await ok(seed, ["rev-parse", "HEAD"]);
  await fake.ask("configure", { answerBytes: 0, cloneRoot: root });
  const route = (repo: string) =>
    `http://127.0.0.1:${s.relayPort}/github-git/${OWNER}/${repo}.git`;

  // 1. The PAT: a clone and a push, the repository off the App.
  const patSince = now();
  const dest = join(gitDir, "pat-clone");
  const cloned = await run(gitDir, ["clone", "-q", route(PAT_REPO), dest]);
  check(
    cloned.code === 0,
    `pat: the clone failed (code ${cloned.code}): ${shown(cloned.stderr)}`,
  );
  const cloneHead =
    cloned.code === 0 ? await ok(dest, ["rev-parse", "HEAD"]) : "";
  check(cloneHead === first, "pat: the clone's HEAD is not the repository's");
  let pushed = { code: -1, stdout: "", stderr: "" };
  let pushedHead = "";
  let landed = "";
  if (cloned.code === 0) {
    writeFileSync(join(dest, "two.txt"), "two\n");
    await ok(dest, ["add", "two.txt"]);
    await ok(dest, ["commit", "-q", "-m", "two"]);
    pushedHead = await ok(dest, ["rev-parse", "HEAD"]);
    pushed = await run(dest, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    landed = await ok(work, ["--git-dir", bare(PAT_REPO), "rev-parse", "main"]);
  }
  check(
    pushed.code === 0,
    `pat: the push failed (code ${pushed.code}): ${shown(pushed.stderr)}`,
  );
  check(
    landed !== "" && landed === pushedHead,
    "pat: the push did not land upstream",
  );
  const patLines = chosenCredentials(
    (await s.edge.ask("lines", { since: patSince })).lines as string[],
  );

  // 2. A covered repository: the installation token, the PAT not sent.
  const coveredSince = now();
  const coveredDest = join(gitDir, "covered-clone");
  const covered = await run(gitDir, [
    "clone",
    "-q",
    route(CLONE_REPO),
    coveredDest,
  ]);
  check(
    covered.code === 0,
    `pat: the covered clone failed (code ${covered.code}): ${shown(covered.stderr)}`,
  );
  const coveredLines = chosenCredentials(
    (await s.edge.ask("lines", { since: coveredSince })).lines as string[],
  );

  // 3. C′ `unknown`: the fixed refusal, nothing sent upstream.
  const refusedSince = now();
  const refused = await run(gitDir, ["ls-remote", route(FORBIDDEN_REPO)]);
  check(refused.code !== 0, "pat: the coverage-unknown fetch succeeded");
  check(
    refused.stderr.includes(
      "could not check whether its GitHub App covers this repository",
    ),
    `pat: the coverage-unknown fetch lacked its fixed line: ${shown(refused.stderr)}`,
  );
  const refusedLines = (
    (await s.edge.ask("lines", { since: refusedSince })).lines as string[]
  ).filter((line) => /credential=/.test(line));

  const seen = await records(fake, fromRecord);
  const authed = (repo: string) =>
    seen.filter((one) => one.repo === repo && one.authSha !== sha(""));
  const patSeen = authed(PAT_REPO);
  const coveredSeen = authed(CLONE_REPO);
  check(
    patSeen.some((one) => one.service === "upload-pack") &&
      patSeen.some(
        (one) => one.service === "receive-pack" && one.method === "POST",
      ),
    `pat: the stand-in saw ${patSeen.length} PAT requests, not both services`,
  );
  check(
    patSeen.every((one) => one.authSha === s.patSha),
    "pat: a request off the App carried another credential than the PAT",
  );
  check(
    coveredSeen.length >= 2 &&
      coveredSeen.every((one) => one.authSha === s.installSha),
    "pat: the covered clone carried another credential than the installation token",
  );
  check(
    seen.every((one) => one.authSha !== s.patSha || one.repo === PAT_REPO),
    "pat: the PAT reached the stand-in for a covered repository",
  );
  check(
    !seen.some((one) => one.repo === FORBIDDEN_REPO),
    "pat: the refused fetch reached the stand-in",
  );
  check(
    seen.every((one) => !one.ticketSeen),
    "pat: a ticket reached the stand-in",
  );
  check(
    patLines.length >= patSeen.length &&
      patLines.every(
        (line) =>
          line.includes("credential=pat") && line.includes("outcome=forwarded"),
      ),
    `pat: ${patLines.length} edge lines for the PAT repository, not all pat and forwarded`,
  );
  check(
    coveredLines.length >= coveredSeen.length &&
      coveredLines.every(
        (line) =>
          line.includes("credential=installation") &&
          line.includes("outcome=forwarded"),
      ),
    "pat: a covered clone's edge line chose another credential than installation",
  );
  check(
    refusedLines.length >= 1 &&
      refusedLines.every((line) => /credential=none/.test(line)),
    "pat: the refused fetch's edge line chose a credential",
  );
  const inFlight = (await s.edge.ask("inFlight")).n;
  check(
    inFlight === 0,
    `pat: the edge has ${String(inFlight)} requests in flight`,
  );
  const standIn = await s.edge.ask("standIn");
  check(standIn.userByPat === 1, "pat: the PAT check did not run once");
  check(standIn.userRefused === 0, "pat: the stand-in refused a /user");
  check(
    (standIn.repoHidden as number) >= 1 &&
      (standIn.repoForbidden as number) >= 1,
    "pat: C′ did not ask about both test repositories",
  );
  check(
    (standIn.mints as number) >= 1,
    "pat: the covered clone minted nothing",
  );
  note("pat", {
    cloneCode: cloned.code,
    pushCode: pushed.code,
    headMatches: cloneHead === first,
    landed: landed !== "" && landed === pushedHead,
    coveredCode: covered.code,
    refusedCode: refused.code,
    requests: seen.map(
      (one) =>
        `${one.repo} ${one.method} ${one.path.split("/").pop()} ${one.service} ${one.answerStatus ?? "-"} ${one.authSha === s.patSha ? "pat" : one.authSha === s.installSha ? "installation" : one.authSha === sha("") ? "none" : "other"}`,
    ),
    edgeLines: {
      pat: patLines.length,
      covered: coveredLines.length,
      refused: refusedLines.length,
    },
    standIn,
  });
  texts.push(JSON.stringify(seen));
  return texts;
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

/**
 * Task-1567 V5: on stack `p`, `texts` is git's output, and the sealing
 * vault's lines join the relay's (scanned as lines, `Basic ` included); its
 * plaintext records are the github and github-pat ones, the PAT found in one
 * of them only, and its `sealed/` files are scanned like any other file. The
 * vault scans the same lines, texts and files for its own client secret.
 */
async function hygiene(
  s: Stack,
  work: string,
  texts: string[] = [],
): Promise<void> {
  const vaultLines = s.vault
    ? ((await s.vault.ask("allLines")).lines as string[])
    : [];
  const relayLines = [
    ...((await s.relay.ask("allLines")).lines as string[]),
    ...vaultLines,
  ];
  const lines = [
    ...((await s.edge.ask("allLines")).lines as string[]),
    ...relayLines,
  ];
  // F030: the user token, its Basic forms, the refresh token, the OAuth
  // client secret and code, scanned inside the edge that holds them.
  const privacy = await s.edge.ask("privacy", { relayLines, work, texts });
  check(privacy.control === true, "privacy scan control did not match");
  check(
    privacy.textHits === 0,
    `privacy: ${String(privacy.textHits)} git outputs or records hold a credential`,
  );
  check(
    privacy.lineHits === 0,
    `privacy: ${String(privacy.lineHits)} log lines hold a credential`,
  );
  check(
    privacy.basicLines === 0,
    `privacy: ${String(privacy.basicLines)} log lines hold "Basic "`,
  );
  check(
    privacy.fileHits === 0,
    `privacy: ${String(privacy.fileHits)} files hold a credential`,
  );
  const records = s.vault ? 2 : 1;
  check(
    privacy.exempt === records,
    `privacy: ${String(privacy.exempt)} integration records, not ${records}`,
  );
  if (s.vault) {
    check(
      privacy.patHeld === 1,
      `privacy: the PAT is in ${String(privacy.patHeld)} plaintext vault records, not 1`,
    );
    check(
      (privacy.sealedFiles as number) >= 2,
      `privacy: ${String(privacy.sealedFiles)} sealed files, not the two records'`,
    );
    const vault = await s.vault.ask("privacy", {
      lines: [...lines, ...texts],
      work,
    });
    check(vault.control === true, "vault privacy scan control did not match");
    check(
      vault.lineHits === 0 && vault.fileHits === 0,
      `vault privacy: ${String(vault.lineHits)} lines, ${String(vault.fileHits)} files hold its client secret`,
    );
    privacy.vault = vault;
  }
  const scans = (report.privacy as Message[] | undefined) ?? [];
  scans.push({ ...privacy });
  note("privacy", scans);
  for (const line of [...lines, ...texts]) {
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

async function main(
  dir: string,
  mode: string,
  relayEntry: string | undefined,
): Promise<void> {
  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(dir, "run-"));
  chmodSync(work, 0o700);
  const children: Child[] = [];
  const spawnRole = async (role: string, name = role) => {
    const child = startChild(name, [role, work], work);
    children.push(child);
    const ready = await child.event("ready");
    if (role === "edge" || role === "relay") {
      const purgeDelay0 =
        typeof ready.purgeDelay0 === "boolean" ? ready.purgeDelay0 : null;
      allocator.push({ role: name, purgeDelay0 });
      if (purgeDelay0 !== true)
        throw new InvalidRun(
          `${name} ran without MIMALLOC_PURGE_DELAY=0 (purgeDelay0 ${String(purgeDelay0)})`,
        );
    }
    return child;
  };
  // The D34 check itself: a role environment carrying either is refused.
  for (const poisoned of [
    { MIMALLOC_PURGE_DELAY: "0" },
    { PANDECK_ALLOCATOR_REEXEC: "1" },
  ])
    assert.throws(() => assertNoAllocatorEnv(poisoned), /D34/);
  memoryChecksSelfCheck();
  const started = now();
  try {
    const fake = await spawnRole("fake");
    const ready = await fake.event("ready");
    const fakeAt = { port: ready.port as number, ca: ready.ca as string };
    note("runtime", { bun: process.versions.bun, mode });
    // D39: the handed-on model sockets on this very bundle; alone in
    // `model` mode, last in every other run.
    const relayModel = async () => {
      if (!relayEntry) throw new Error("no shipping relay.js entry given");
      const rows = [
        ...(await phaseRelayModel(work)),
        // F050: the shipping entry, its own process, nothing added.
        ...(await phaseShippingRelay(work, relayEntry)),
      ];
      note("relayModel", rows);
      for (const row of rows)
        check(
          row.ok,
          `D39: ${row.row} on the bundled relay: ${JSON.stringify(row)}`,
        );
    };
    const stack = async (
      name: string,
      limits: Partial<GitPushLimits>,
      relayOptions: Message = {},
      sealingVault = false,
    ): Promise<Stack> => {
      const relayDir = mkdtempSync(join(work, `relay-${name}-`));
      const edge = await spawnRole("edge", `edge-${name}`);
      // Task-1567 V5: the vault in its own sealing process, which reaches
      // the edge's stand-in; certificates cross here, keys never.
      let vault: Child | undefined;
      let remote: Message | undefined;
      if (sealingVault) {
        const prepared = await edge.ask("prepare");
        vault = await spawnRole("vault", `vault-${name}`);
        const started = await vault.ask("start", {
          github: prepared.github,
          edgeCertPem: prepared.certPem,
        });
        if (started.unlocked !== true)
          throw new Error(`vault-${name} did not unlock`);
        remote = {
          port: started.port,
          certPem: started.certPem,
          stateDir: started.stateDir,
        };
      }
      const startedEdge = await edge.ask("start", {
        fake: fakeAt,
        limits,
        relayDirs: [relayDir],
        ...(remote ? { vault: remote } : {}),
      });
      const relay = await spawnRole("relay", `relay-${name}`);
      const socketPath = join(relayDir, "relay.sock");
      const { port, interceptCaPem } = await relay.ask("start", {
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
        installSha: startedEdge.installSha as string,
        edgeStateDir: startedEdge.stateDir as string,
        relayDir,
        fakePort: fakeAt.port,
        ...(typeof interceptCaPem === "string" ? { interceptCaPem } : {}),
        ...(vault
          ? {
              vault: Object.assign(vault, { name: "vault" }) as Child,
              patSha: startedEdge.patSha as string,
            }
          : {}),
      };
    };
    const stop = async (s: Stack) => {
      await s.relay.stop();
      await s.edge.stop();
      await s.vault?.stop();
    };

    if (mode === "stamp") {
      // D52's repeated probe on stack d's seam timeouts; no push series.
      const d = await stack("d", {}, { modelTimeouts: D16_TIMEOUTS });
      await phaseStamp(d);
      await stop(d);
      await fake.stop();
      note("allocator", allocator);
      if (failures.length) throw new Error(failures.join("; "));
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }
    if (mode === "model") {
      await relayModel();
      await fake.stop();
      if (failures.length) throw new Error(failures.join("; "));
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }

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
        // A variant whose sink did not pace proves nothing (F018).
        if (result.belowFloor > 0)
          throw new Error(
            `J-1 regression variant below its pacing floor (harness defect): ${JSON.stringify({ ...variant, ...result })}`,
          );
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
    // Task-1567 V7: the fetch row on its own stack, closing every V7 run;
    // alone (gate sizes) in `fetch` mode, a shakedown and never a gate result.
    const fetchRow = async () => {
      const f = await stack("f", {});
      f.rss = await rssBaseline([f.relay, f.edge]);
      await phaseFetch(f, fake, work, sizes);
      await hygiene(f, work);
      await stop(f);
    };
    // Task-1567 V5: the PAT row on its own stack with a sealing vault
    // process; after the fetch row in every V7 run, before the model rows
    // (D39); alone in `pat` mode, a shakedown and never a gate result.
    const patRow = async () => {
      // The control first: the in-process vault, which does not seal,
      // refuses the PAT, and the PAT reaches no file.
      const unsealed = await spawnRole("edge", "edge-pu");
      const control = await unsealed.ask("start", {
        fake: fakeAt,
        limits: {},
        relayDirs: [],
        unsealedPat: true,
      });
      check(
        control.patRefusal === "vault_unsealed",
        `pat: the unsealed vault answered the PAT put ${String(control.patRefusal)}`,
      );
      const scan = await unsealed.ask("privacy", { relayLines: [], work });
      check(
        scan.control === true &&
          scan.lineHits === 0 &&
          scan.fileHits === 0 &&
          scan.patHeld === 0 &&
          scan.exempt === 1,
        `pat: the unsealed control's scan: ${JSON.stringify(scan)}`,
      );
      const standIn = await unsealed.ask("standIn");
      check(
        standIn.userByPat === 1,
        "pat: the unsealed control's PAT check did not run",
      );
      note("patUnsealed", { refusal: control.patRefusal, scan, standIn });
      await unsealed.stop();
      const p = await stack("p", {}, {}, true);
      const texts = await phasePat(p, fake, work);
      await hygiene(p, work, texts);
      await stop(p);
    };
    if (mode === "pat") {
      await patRow();
      await fake.stop();
      note("allocator", allocator);
      if (failures.length) throw new Error(failures.join("; "));
      note("durationS", Math.round((now() - started) / 1000));
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }
    if (mode === "fetch") {
      await fetchRow();
      note("rssBounds", rssBounds);
      await fake.stop();
      note("allocator", allocator);
      if (failures.length) throw new Error(failures.join("; "));
      note("durationS", Math.round((now() - started) / 1000));
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }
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
    const classifier = classifyStallSelfCheck();
    note("stallClassifier", classifier);
    if (!classifier.ok)
      throw new Error(
        `J-3 stall classifier self-check failed (harness defect): ${JSON.stringify(classifier)}`,
      );
    if (
      self.failed ||
      self.stalled ||
      self.belowFloor ||
      self.falseWrites === 0 ||
      self.completed !== self.bodies
    )
      throw new Error(
        `J-1 Full self-test failed (harness defect): ${JSON.stringify(self)}`,
      );
    if (mode === "selftest") {
      await fake.stop();
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }

    if (mode === "soak") {
      // D51: one long-lived stack, configured as stack a, its startup
      // baseline fixed before its first push and kept to its end.
      const soak = await stack("soak", {}, { intercept: true });
      soak.rss = await rssBaseline([soak.relay, soak.edge]);
      await phaseSoak(soak, fake);
      rssFinal("soak", soak);
      await hygiene(soak, work);
      await stop(soak);
      note("rssBounds", rssBounds);
      await fake.stop();
      note("allocator", allocator);
      if (failures.length) throw new Error(failures.join("; "));
      note("durationS", Math.round((now() - started) / 1000));
      console.log(`report ${JSON.stringify(report)}`);
      console.log(SUCCESS);
      return;
    }

    // Production limits: streaming, warm series with the model control,
    // abort, connection cost.
    const a = await stack("a", {}, { intercept: true });
    const costSince = now();
    a.rss = await rssBaseline([a.relay, a.edge]);
    await phaseStreaming(a, fake, sizes);
    await phaseWarm(a, fake, sizes);
    await phaseAbort(a, fake);
    rssFinal("a", a);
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
    b.rss = await rssBaseline([b.relay, b.edge]);
    ovf.rss = await rssBaseline([ovf.relay, ovf.edge]);
    // Per-phase peaks against the same one baseline (recorded, not bounds).
    const ghSegment = b.rss!.segment();
    await phaseGithubFirst(b, fake, sizes);
    const ghOver = ghSegment.stop();
    const earlySegment = b.rss!.segment();
    await phaseLocalEarly(b, ovf, fake);
    const earlyOver = earlySegment.stop();
    note("rss-b-phases", {
      githubFirstPeakOverMiB: mibOf(ghOver),
      localEarlyPeakOverMiB: mibOf(earlyOver),
    });
    // The relay without interception: CONNECT closed as at base (F023).
    note("modelControlPlain", await modelControl(b));
    // The overflow stack's last use was the local early cases.
    rssFinal("ovf", ovf);
    await hygiene(b, work);
    await stop(ovf);

    // Real git: 413 at a 1 MiB cap, then 401, chunked 403, D-9, truncations.
    // Stack c's own baseline before its first traffic; b's window stays
    // open through its real-git cases (F043).
    const c = await stack("c", { maxBytes: MIB });
    c.rss = await rssBaseline([c.relay, c.edge]);
    await phaseGit(b, c, fake, work);
    rssFinal("b", b);
    rssFinal("c", c);
    await hygiene(c, work);
    await stop(c);
    await stop(b);

    // D16 on a relay whose model timeouts are short (seam), checked every 50 ms.
    const d = await stack("d", {}, { modelTimeouts: D16_TIMEOUTS });
    d.rss = await rssBaseline([d.relay, d.edge]);
    await phaseD16(d, fake);
    rssFinal("d", d);
    await stop(d);
    await fetchRow();
    await patRow();
    note("rssBounds", rssBounds);
    await relayModel();

    await fake.stop();
    note("allocator", allocator);
    if (failures.length) throw new Error(failures.join("; "));
    note("durationS", Math.round((now() - started) / 1000));
    console.log(`report ${JSON.stringify(report)}`);
    console.log(SUCCESS);
  } catch (error) {
    note("allocator", allocator);
    note("durationS", Math.round((now() - started) / 1000));
    note("failures", failures);
    if (error instanceof InvalidRun) {
      // Neither pass nor fail (D34): the caller ends the series.
      note("invalid", error.message);
      console.log(`report ${JSON.stringify(report)}`);
      console.log(INVALID);
      process.exitCode = 3;
      return;
    }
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
  case "vault":
    await roleVault(rest[0]!);
    break;
  case "git-credential":
    await roleGitCredential(rest[0]!, rest[1]!);
    break;
  case "main":
    await main(rest[0]!, rest[1] ?? "gate", rest[2]);
    break;
  default:
    console.error("bun-git-push: unknown role");
    process.exit(2);
}

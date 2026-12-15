/**
 * The edge's raw git push handler (Task-1447): a model-port connection that
 * negotiated ALPN `pandeck-push/1` comes here instead of the HTTP parser,
 * carrying exactly one request (D-8).
 *
 * Per connection: the head (16 KiB, 100 lines, 60 s), admission rechecked
 * against the registry, then the authorisation order of `gitPush.ts` (head
 * refusals, origin, shape, content type, ticket, slot, declared size, the
 * user's GitHub view from the vault). The request then goes to github.com
 * over fresh TLS with only the user's token, its head rebuilt from
 * allowlisted fields and its body bytes passed on unchanged, framing
 * included. GitHub's answer comes back the same way, its head rebuilt.
 *
 * Flow control is the pipes' own: `client → request tracker → upstream`
 * and `upstream → response tracker → client`, through pass-through
 * Transforms of at most 64 KiB, each ending in a `progressSink` that hands
 * every chunk to the socket with a write callback. The trackers parse
 * framing to count and to find each message's end; they never copy or log
 * body bytes, and hold back only request framing not yet validated.
 *
 * The answer rule (plan v04 §2.7): every answer is whole on the wire before
 * the drain; only `end()` and `destroy()` wait for the drain, which reads
 * and discards the client's bytes until its request message ends, it ends
 * or closes, or `lingerMs` passes. GitHub's answer wins over the local cap
 * when it arrives within `CAP_GRACE_MS` and one more I/O turn.
 *
 * Nothing here logs or writes a file: the observation writes the one line
 * and record, with the fixed shown path only.
 */
import { STATUS_CODES } from "node:http";
import { Transform, Writable } from "node:stream";
import tls from "node:tls";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import type {
  AdmittedClient,
  RawObservation,
  TraceRequest,
} from "./forward.ts";
import {
  GIT_PUSH_SHOWN_PATHS,
  gitPushRefusal,
  gitPushShownPath,
  parseGitPushTarget,
  type GitPushRefusal,
  type GitPushTarget,
  type GitService,
  type PushTickets,
} from "./gitPush.ts";
import {
  bodyTracker,
  headerValues,
  parseRequestHead,
  parseResponseHead,
  requestFraming,
  responseFraming,
  type BodyTracker,
  type Framing,
  type RequestHead,
} from "./gitPushFraming.ts";
import { WorkerMethodError } from "../workerProtocol/connection.ts";
import type { GithubCoverage } from "./githubCoverage.ts";
import {
  resolveGitRouteCredential,
  type GitRouteCredential,
  type GitRouteCredentialKind,
} from "./gitRouteCredential.ts";
import { refusalResponse } from "./refusals.ts";
import type { VaultPort } from "./vaultPort.ts";

/** The ALPN protocol that routes a model-port connection here. */
export const PUSH_ALPN = "pandeck-push/1";
/** GitHub's answer wins over the local cap within this, plus one I/O turn. */
const CAP_GRACE_MS = 250;
const DESTROY_AFTER_END_MS = 500;
const MAX_INTERIM = 4;
const PIPE_HWM = 64 * 1024;

const GITHUB_HOST = "github.com";
/** Each service's POST content type and info/refs answer type, exactly. */
const REQUEST_TYPES = {
  "receive-pack": "application/x-git-receive-pack-request",
  "upload-pack": "application/x-git-upload-pack-request",
} as const;
const ADVERTISEMENT_TYPES = {
  "receive-pack": "application/x-git-receive-pack-advertisement",
  "upload-pack": "application/x-git-upload-pack-advertisement",
} as const;
const BASIC_RE = /^Basic ([A-Za-z0-9+/]{1,1024}={0,2})$/;
const TICKET_CHALLENGE = 'Basic realm="Pandeck gateway push"';
const EMPTY: Buffer = Buffer.alloc(0);

/** git's request fields github.com gets, besides the framing field. */
const REQUEST_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "content-type",
  "content-encoding",
  "user-agent",
  "git-protocol",
]);
/** github.com's response fields git gets, besides the framing field. */
const RESPONSE_HEADERS = new Set([
  "content-type",
  "content-encoding",
  "cache-control",
  "expires",
  "pragma",
]);

/** The route's bounds; tests shorten them. */
export interface GitPushLimits {
  /** One request body's payload bytes. */
  maxBytes: number;
  /** Push connections holding a slot per client, and per edge. */
  perClient: number;
  perEdge: number;
  /** The head's deadline from accept; the body's from head to message end. */
  headMs: number;
  bodyMs: number;
  /** Without progress in either direction on either socket. */
  idleMs: number;
  /** From accept. */
  totalMs: number;
  /** The drain bound after an answer is whole. */
  lingerMs: number;
  /** The cap grace (`CAP_GRACE_MS`); tests use it as a seam. */
  graceMs: number;
}

const LIMITS: GitPushLimits = {
  maxBytes: 512 * 1024 * 1024,
  perClient: 4,
  perEdge: 16,
  headMs: 60_000,
  bodyMs: 300_000,
  idleMs: 120_000,
  totalMs: 900_000,
  lingerMs: 2_000,
  graceMs: CAP_GRACE_MS,
};

/** The registry's view of the connection's client, read per request. */
export interface PushAdmission {
  client: { id: string; userId: string } | undefined;
  admitted: AdmittedClient | undefined;
  registryUnavailable: boolean;
}

type GitPushEventName =
  | "accept"
  | "head"
  | "answer"
  | "cap"
  | "upstream-connect"
  | "upstream-head"
  | "upstream-eof"
  | "request-end"
  | "whole"
  | "fin"
  | "destroy"
  | "release";

/** A debug stamp: names, counts and times only, never request text. */
export interface GitPushEvent {
  conn: number;
  name: GitPushEventName;
  /** `performance.now()`. */
  at: number;
  /** On `upstream-connect`: TCP connect start to `secureConnect`. */
  upstreamConnectMs?: number;
  /** On `answer`: the status the edge answered with, local or GitHub's. */
  status?: number;
}

interface SocketState {
  writableNeedDrain: boolean;
  writableLength: number;
  bytesWritten: number;
}

/** A live push connection's counts, for stall diagnosis (J-3). */
interface GitPushConnectionState {
  conn: number;
  client: SocketState;
  upstream: SocketState | undefined;
  /** Request payload counted so far, and client bytes discarded. */
  payload: number;
  discarded: number;
}

export interface GitPushRoute {
  /** Takes over an admitted model-port socket that negotiated the ALPN. */
  accept(socket: tls.TLSSocket): void;
  /** Push connections holding a slot, all clients. */
  readonly inFlight: number;
  /** Counts only, per live connection. */
  connections(): GitPushConnectionState[];
}

export interface GitPushTimers {
  /** Returns an opaque handle other than undefined. */
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const nodeTimers: GitPushTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface GitPushRouteDeps {
  vault: Pick<VaultPort, "integrationGet" | "githubToken">;
  /** The edge's `githubPersonalTokens` switch (Task-1566). */
  githubPersonalTokens?: boolean | undefined;
  /** The PAT switch is on and the edge has no GitHub App preset. */
  githubPatOnly?: boolean | undefined;
  /** Where rule C′ connects for api.github.com (tests). */
  githubApiEndpoint?: TokenEndpoint | undefined;
  /** Test seam: rule C′ (`githubCoverage.ts`). */
  coverage?:
    | ((
        accessToken: string,
        name: { owner: string; repo: string },
        signal: AbortSignal,
      ) => Promise<GithubCoverage>)
    | undefined;
  /**
   * The per-client gate `git.credential` uses (P-8, Task-1567 F5): the
   * credential work runs inside it, its slot held until the vault answers or
   * times out; over the limit it throws `git_busy` before any vault call.
   */
  gitCredentials: {
    run<T>(clientId: string, work: () => Promise<T>): Promise<T>;
  };
  tickets: PushTickets;
  admit(socket: tls.TLSSocket): PushAdmission;
  /**
   * Reserves the request's relay id (D14): true when the push is refused,
   * for anything but exactly one well-formed id not seen before.
   */
  relayIdRefused(
    rawHeaders: readonly string[],
    admitted: AdmittedClient | undefined,
  ): boolean;
  observe(
    view: TraceRequest,
    admitted: AdmittedClient | undefined,
    shownPath: string,
  ): RawObservation;
  /** Test seam: where to connect for github.com; TLS still checks the name. */
  githubEndpoint?: TokenEndpoint | undefined;
  limits?: Partial<GitPushLimits> | undefined;
  /** Test seam: stamps, numbers only. */
  debug?: ((event: GitPushEvent) => void) | undefined;
  /** Tests only: drive route deadlines without faking socket I/O. */
  timers?: GitPushTimers | undefined;
}

/** The password of a single `Basic` field, else undefined; never logged. */
function basicPassword(values: readonly string[]): string | undefined {
  const encoded = values.length === 1 ? BASIC_RE.exec(values[0]!)?.[1] : "";
  if (!encoded) return undefined;
  const text = Buffer.from(encoded, "base64").toString("utf8");
  const colon = text.indexOf(":");
  return colon < 0 ? undefined : text.slice(colon + 1);
}

/** The refusal GitHub's final status maps to, or undefined to pass it on. */
function upstreamRefusal(
  target: GitPushTarget,
  credential: GitRouteCredentialKind,
  status: number,
  rawHeaders: readonly string[],
): GitPushRefusal | undefined {
  // Per credential (Task-1567 §4): a 401 under the PAT names the PAT; under
  // an installation token a 401 or 403 is the gateway's own trouble, and a
  // retry gets a fresh credential decision.
  if (status === 401)
    return credential === "pat"
      ? "pat-rejected"
      : credential === "installation"
        ? "upstream"
        : "github-refused";
  if (status === 403 && credential === "installation") return "upstream";
  // Under the PAT, a 403 or 404 on any request (a POST included) is the
  // fixed refusal; the user's token keeps today's POST pass-through.
  if (credential === "pat" && (status === 403 || status === 404))
    return refusalOf(target.service, status);
  // 304 is no redirect: forwarded bodiless on GET and POST (D13).
  if (status === 304) return undefined;
  if (status >= 300 && status < 400) return "moved";
  if (target.op !== "info-refs") return undefined;
  if (status === 200) {
    const types = headerValues(rawHeaders, "content-type");
    return types.length === 1 &&
      types[0]!.split(";")[0]!.trim().toLowerCase() ===
        ADVERTISEMENT_TYPES[target.service]
      ? undefined
      : "upstream";
  }
  if (status === 403 || status === 404)
    return refusalOf(target.service, status);
  return "upstream";
}

/** GitHub's 403 or 404, as the service's fixed refusal. */
function refusalOf(service: GitService, status: 403 | 404): GitPushRefusal {
  if (status === 404) return "not-found";
  return service === "receive-pack" ? "no-push" : "no-read";
}

/** The framing field as received, for a rebuilt head. */
function framingLines(rawHeaders: readonly string[]): string[] {
  const lines: string[] = [];
  for (const name of ["transfer-encoding", "content-length"])
    for (const value of headerValues(rawHeaders, name))
      lines.push(`${name}: ${value}`);
  return lines;
}

function allowed(
  rawHeaders: readonly string[],
  names: ReadonlySet<string>,
): string[] {
  const lines: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase();
    if (names.has(name)) lines.push(`${name}: ${rawHeaders[i + 1]}`);
  }
  return lines;
}

/** The head github.com gets: validated names, allowlist, framing, token. */
function upstreamRequestHead(
  target: GitPushTarget,
  head: RequestHead,
  authorization: string,
): Buffer {
  const path =
    target.op === "info-refs"
      ? `/${target.owner}/${target.repo}.git/info/refs?service=git-${target.service}`
      : `/${target.owner}/${target.repo}.git/git-${target.service}`;
  const lines = [
    `${target.op === "info-refs" ? "GET" : "POST"} ${path} HTTP/1.1`,
    `host: ${GITHUB_HOST}`,
    ...allowed(head.rawHeaders, REQUEST_HEADERS),
    ...framingLines(head.rawHeaders),
    `authorization: ${authorization}`,
    "connection: close",
  ];
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

function statusLine(status: number): string {
  return `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}`;
}

/** The head git gets for GitHub's answer. */
function forwardedHead(status: number, rawHeaders: readonly string[]): Buffer {
  const lines = [
    statusLine(status),
    ...allowed(rawHeaders, RESPONSE_HEADERS),
    ...framingLines(rawHeaders),
    "connection: close",
  ];
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1");
}

/** A local answer, whole in one write (§2.7a). */
function localAnswer(
  status: number,
  contentType: string,
  body: string,
  extra: readonly string[] = [],
): Buffer {
  const lines = [
    statusLine(status),
    `content-type: ${contentType}`,
    `content-length: ${Buffer.byteLength(body)}`,
    ...extra,
    "connection: close",
  ];
  return Buffer.from(`${lines.join("\r\n")}\r\n\r\n${body}`, "utf8");
}

/**
 * A pipe's destination for `socket`: each chunk goes to the socket with its
 * own write callback, which reports progress (§2.6: a write callback on
 * either socket resets the idle timer, not only a `drain`). Flow control is
 * still the socket's: when its write answers false, the next chunk waits
 * for its `drain`. With a high-water mark of 0 the sink itself holds no
 * byte the socket has not taken. Once the socket is gone, chunks are
 * dropped.
 */
export function progressSink(
  socket: NodeJS.WritableStream & {
    readonly destroyed: boolean;
    readonly writableEnded: boolean;
  },
  onWritten: () => void,
): Writable {
  return new Writable({
    highWaterMark: 0,
    write(chunk: Buffer, _encoding, callback) {
      if (socket.destroyed || socket.writableEnded) return callback();
      const ok = socket.write(chunk, (err) => {
        if (!err) onWritten();
      });
      if (ok) return callback();
      const go = (): void => {
        socket.off("drain", go);
        socket.off("close", go);
        callback();
      };
      socket.on("drain", go);
      socket.on("close", go);
    },
  });
}

function socketState(socket: tls.TLSSocket): SocketState {
  return {
    writableNeedDrain: socket.writableNeedDrain,
    writableLength: socket.writableLength,
    bytesWritten: socket.bytesWritten,
  };
}

export function createGitPushRoute(deps: GitPushRouteDeps): GitPushRoute {
  const limits: GitPushLimits = { ...LIMITS, ...deps.limits };
  const clock = deps.timers ?? nodeTimers;
  const held = new Map<string, number>();
  let total = 0;
  let seq = 0;
  const live = new Map<number, () => GitPushConnectionState>();

  /** A slot for the client, or undefined when it or the edge is full. */
  const takeSlot = (clientId: string): (() => void) | undefined => {
    const mine = held.get(clientId) ?? 0;
    if (mine >= limits.perClient || total >= limits.perEdge) return undefined;
    held.set(clientId, mine + 1);
    total += 1;
    return () => {
      total -= 1;
      const left = (held.get(clientId) ?? 1) - 1;
      if (left > 0) held.set(clientId, left);
      else held.delete(clientId);
    };
  };

  const accept = (socket: tls.TLSSocket): void => {
    const conn = ++seq;
    const stamp = (
      name: GitPushEventName,
      extra: { upstreamConnectMs?: number; status?: number } = {},
    ): void => deps.debug?.({ conn, name, at: performance.now(), ...extra });
    stamp("accept");
    // §2.7: the edge keeps reading after its own FIN.
    socket.allowHalfOpen = true;
    socket.on("error", () => {});

    const timers = new Set<unknown>();
    const after = (ms: number, fn: () => void): unknown => {
      const timer = clock.setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
      return timer;
    };
    const cancel = (timer: unknown): void => {
      if (timer !== undefined) {
        clock.clearTimeout(timer);
        timers.delete(timer);
      }
    };

    let obs: RawObservation | undefined;
    let framing: Framing | undefined;
    let body: BodyTracker | undefined;
    let leftover = EMPTY;
    /**
     * Request framing bytes not yet validated (`body.pending`), held back
     * from GitHub until their unit completes (D12): at most `MAX_PENDING`,
     * never DATA.
     */
    let held = EMPTY;
    /** Client bytes go upstream (else they are discarded). */
    let forwarding = false;
    /** The client socket is piped into the request tracker. */
    let reading = false;
    let capArmed = true;
    let capPaused = false;
    let requestEnded = false;
    let clientEnded = false;
    let clientClosed = false;
    /** An answer started: a local one, or GitHub's head went out. */
    let answered = false;
    /** The answer is GitHub's, forwarded (else local, or none yet). */
    let forwarded = false;
    let whole = false;
    let finished = false;
    let finSent = false;
    /** Our own destroy, not the client's: the record says `aborted`. */
    let destroyedHere: string | undefined;
    let upstream: tls.TLSSocket | undefined;
    let upstreamClosed = true;
    let upstreamHead = false;
    let upstreamEnded = false;
    /**
     * The answer's end is known: its last bytes went to git's socket
     * (`writeWhole`), or the tracker saw a framed answer's end. A reset
     * after this never truncates it (F006, F011).
     */
    let answerDone = false;
    let lostPending = false;
    let headSeen = false;
    let release: (() => void) | undefined;
    let released = false;
    let discarded = 0;
    /** The credential this request's upstream carries, once resolved. */
    let credential: GitRouteCredentialKind | undefined;
    let lastProgress = performance.now();
    let bodyTimer: unknown;
    let drainTimer: unknown;
    const abort = new AbortController();
    const progress = (): void => {
      lastProgress = performance.now();
    };

    live.set(conn, () => ({
      conn,
      client: socketState(socket),
      upstream: upstream && socketState(upstream),
      payload: body?.payload ?? 0,
      discarded,
    }));

    const settle = (): void => {
      if (!clientClosed || !upstreamClosed || released) return;
      released = true;
      for (const timer of timers) clock.clearTimeout(timer);
      timers.clear();
      live.delete(conn);
      release?.();
      release = undefined;
      stamp("release");
    };
    const destroyUpstream = (): void => {
      if (upstream && !upstream.destroyed) upstream.destroy();
    };
    const destroyAll = (reason: string): void => {
      if (!socket.destroyed) {
        destroyedHere ??= reason;
        stamp("destroy");
        socket.destroy();
      }
      destroyUpstream();
    };

    // --- request bytes ------------------------------------------------
    /**
     * One client chunk through the tracker: the parts that go upstream, in
     * order. Bytes after the message end, and every byte while not
     * forwarding, are discarded (counted, never sent). Framing bytes not yet
     * validated stay `held` until their unit completes, so an offending
     * unit, or the last-chunk before bad trailers, never reaches GitHub,
     * however the bytes arrive (D12).
     */
    const takeRequest = (chunk: Buffer): Buffer[] => {
      progress();
      if (!body || body.done || body.error) {
        discarded += chunk.length;
        return [];
      }
      const before = body.payload;
      const end = body.feed(chunk);
      if (body.error) {
        discarded += held.length + chunk.length;
        held = EMPTY;
        requestFailed();
        return [];
      }
      if (end >= 0) queueMicrotask(requestEnd);
      const part = end >= 0 ? chunk.subarray(0, end) : chunk;
      discarded += chunk.length - part.length;
      if (!forwarding) {
        discarded += held.length + part.length;
        held = EMPTY;
        return [];
      }
      if (capArmed && body.payload > limits.maxBytes) {
        discarded += held.length + part.length;
        held = EMPTY;
        capCrossed();
        return [];
      }
      obs?.countRequest(body.payload - before);
      // Only framing is ever pending, and once a unit completes in this
      // chunk everything held before it is validated with it.
      const pending = body.pending;
      if (pending >= held.length + part.length) {
        held = Buffer.concat([held, part]);
        return [];
      }
      const out = held.length ? [held] : [];
      const cut = part.length - pending;
      if (cut > 0) out.push(part.subarray(0, cut));
      held = pending ? Buffer.from(part.subarray(cut)) : EMPTY;
      return out;
    };
    const clientSink = progressSink(socket, progress);
    let upstreamSink: Writable | undefined;
    const requestPipe = new Transform({
      highWaterMark: PIPE_HWM,
      transform(chunk: Buffer, _encoding, callback) {
        for (const part of takeRequest(chunk)) this.push(part);
        callback();
      },
      // The client's EOF, after the tracker has had every byte before it.
      flush(callback) {
        callback();
        // After `requestEnd`'s microtask, queued by the last chunk.
        queueMicrotask(clientDone);
      },
    });
    requestPipe.on("error", () => destroyAll("aborted"));
    /** Reads the client into the tracker, from the bytes after the head. */
    const startReading = (): void => {
      if (reading || socket.destroyed) return;
      reading = true;
      if (leftover.length) requestPipe.write(leftover);
      leftover = EMPTY;
      // A client already gone: its bytes were all in `leftover`.
      if (clientEnded) requestPipe.end();
      else socket.pipe(requestPipe);
    };
    /**
     * The client's FIN, once every byte it sent before it is tracked (D17):
     * a message the tracker never saw end was cut mid-body. A whole one
     * follows the after-body rules, however far the tracker lagged.
     */
    const clientDone = (): void => {
      if (!requestEnded && !answered) destroyAll("client-closed");
    };
    /** Whether `leftover` alone completes the message, judged on a copy. */
    const leftoverCompletes = (): boolean => {
      if (!framing) return false;
      const probe = bodyTracker(framing, { trailers: false });
      return probe.done || (probe.feed(leftover) >= 0 && !probe.error);
    };
    /**
     * No client byte goes upstream from here: chunks already transformed
     * for it are dropped, and those still queued in the tracker are
     * discarded as it reads them. What GitHub got stays a byte-exact
     * prefix of git's request.
     */
    const stopUpstream = (): void => {
      if (!forwarding) return;
      forwarding = false;
      if (upstreamSink) requestPipe.unpipe(upstreamSink);
      requestPipe.resume();
    };
    /** Client bytes stop going upstream; the tracker keeps counting. */
    const stopForwarding = (): void => {
      capArmed = false;
      stopUpstream();
      if (capPaused) {
        capPaused = false;
        socket.pipe(requestPipe);
      }
    };
    const requestEnd = (): void => {
      if (requestEnded) return;
      requestEnded = true;
      cancel(bodyTimer);
      stamp("request-end");
      if (whole) finish();
    };
    /**
     * Bad chunked framing (D12): 400 before any answer. GitHub's answer,
     * once started, wins: its request was already cut at its head, so the
     * rest of git's body is only discarded and the drain runs by its rules
     * (no request end; git's FIN or the linger). A local answer already
     * started is cut.
     */
    const requestFailed = (): void => {
      if (forwarded) return;
      if (answered) return destroyAll("bad-request");
      destroyUpstream();
      refuse("bad-request");
    };

    // --- the cap (§2.5) -----------------------------------------------
    /**
     * The crossing chunk is the first one GitHub never gets, and so is
     * every later one, those the tracker already queued included (a gap
     * there is bad framing GitHub would answer). git waits paused for the
     * grace: GitHub's own answer within it wins, else the local 413.
     */
    const capCrossed = (): void => {
      capArmed = false;
      stamp("cap");
      stopUpstream();
      socket.unpipe(requestPipe);
      socket.pause();
      capPaused = true;
      after(limits.graceMs, () =>
        setImmediate(() => {
          if (upstreamHead || answered) return;
          destroyUpstream();
          refuse("too-large");
        }),
      );
    };

    // --- answers ------------------------------------------------------
    const finish = (): void => {
      if (finished) return;
      finished = true;
      cancel(drainTimer);
      if (!finSent) {
        finSent = true;
        stamp("fin");
        socket.end();
      }
      // Both sides ended closes it by itself; else 500 ms after the FIN.
      after(DESTROY_AFTER_END_MS, () => destroyAll("drained"));
    };
    const onWhole = (): void => {
      if (whole) return;
      whole = true;
      stamp("whole");
      obs?.complete();
      destroyUpstream();
      if (requestEnded || clientEnded) return finish();
      drainTimer = after(limits.lingerMs, finish);
    };
    /**
     * The answer's last bytes. From here it is done: whole once they are
     * written, and never truncated by GitHub's reset, however late the
     * write callback lands (F006, F011).
     */
    const writeWhole = (bytes: Buffer): void => {
      answerDone = true;
      if (socket.destroyed) return;
      socket.write(bytes, (err) => {
        if (!err) onWhole();
      });
    };
    const answerLocally = (
      status: number,
      contentType: string,
      text: string,
      extra: readonly string[] = [],
    ): void => {
      if (answered) return;
      answered = true;
      stamp("answer", { status });
      abort.abort();
      destroyUpstream();
      stopForwarding();
      startReading();
      obs?.status(status);
      obs?.countResponse(Buffer.byteLength(text));
      writeWhole(localAnswer(status, contentType, text, extra));
    };
    const refuse = (code: GitPushRefusal, status?: number): void => {
      if (answered) return;
      obs?.refuse(`git-push-${code}`);
      const refusal = gitPushRefusal(code);
      answerLocally(
        status ?? refusal.status,
        "text/plain; charset=utf-8",
        refusal.body,
        code === "ticket" ? [`www-authenticate: ${TICKET_CHALLENGE}`] : [],
      );
    };
    /** Timers: 504 before any answer, else both sockets go. */
    const timedOut = (): void => {
      if (whole) return destroyAll("drained");
      if (!answered) {
        destroyUpstream();
        return refuse("timeout");
      }
      obs?.failed("timeout");
      destroyAll("timeout");
    };
    const armProgress = (ms: number): void => {
      after(ms, () => {
        const idle = performance.now() - lastProgress;
        if (idle >= limits.idleMs) timedOut();
        else armProgress(limits.idleMs - idle);
      });
    };

    // --- GitHub's answer ----------------------------------------------
    /**
     * GitHub's answer cut short: git's side is destroyed, never ended. An
     * answer whose last bytes are written (`answerDone`: a local one, a
     * bodiless forwarded one, or a framed one's last chunk) is not cut short
     * (F006, F011).
     */
    const truncated = (): void => {
      if (whole || answerDone || !forwarded) return;
      obs?.failed("upstream-truncated");
      destroyAll("upstream-truncated");
    };
    const forwardAnswer = (
      up: tls.TLSSocket,
      status: number,
      rawHeaders: readonly string[],
      framing: Framing,
      rest: Buffer,
    ): void => {
      answered = true;
      forwarded = true;
      stamp("answer", { status });
      obs?.status(status);
      const head = forwardedHead(status, rawHeaders);
      const tracker = bodyTracker(framing, { trailers: true });
      if (tracker.done) return writeWhole(head);
      socket.write(head, (err) => {
        if (!err) progress();
      });
      let done = false;
      const responsePipe = new Transform({
        highWaterMark: PIPE_HWM,
        transform(chunk: Buffer, _encoding, callback) {
          if (done) return callback();
          progress();
          const end = tracker.feed(chunk);
          if (tracker.error) {
            done = true;
            callback();
            return truncated();
          }
          if (end < 0) {
            obs?.countResponse(chunk.length);
            return callback(null, chunk);
          }
          done = true;
          answerDone = true;
          const last = chunk.subarray(0, end);
          obs?.countResponse(last.length);
          callback();
          // Everything before `last` is written once the pipe drains.
          up.unpipe(responsePipe);
          responsePipe.once("end", () => writeWhole(last));
          responsePipe.end();
        },
        flush(callback) {
          if (!done) {
            done = true;
            // Close-delimited: GitHub's EOF ends the answer, and git's FIN
            // is its framing (§2.7c); the drain follows.
            if (framing.kind === "close")
              responsePipe.once("end", () => {
                if (socket.destroyed) return;
                finSent = true;
                stamp("fin");
                socket.end(() => onWhole());
              });
            else truncated();
          }
          callback();
        },
      });
      responsePipe.on("error", () => truncated());
      if (rest.length) responsePipe.write(rest);
      responsePipe.pipe(clientSink, { end: false });
      up.pipe(responsePipe);
    };
    const onUpstreamHead = (
      up: tls.TLSSocket,
      target: GitPushTarget,
      status: number,
      rawHeaders: readonly string[],
      rest: Buffer,
    ): void => {
      upstreamHead = true;
      stamp("upstream-head");
      // GitHub's head first: client bytes stop going on (§2.5).
      stopForwarding();
      if (answered || clientClosed) {
        // Read to its end, discarded, so the slot outlives it (E-gate).
        if (clientClosed && !answered) up.on("data", () => {});
        else destroyUpstream();
        up.resume();
        return;
      }
      const refusal = upstreamRefusal(
        target,
        credential ?? "user",
        status,
        rawHeaders,
      );
      const framing = responseFraming(status, rawHeaders);
      if (refusal || !framing) {
        destroyUpstream();
        return refuse(refusal ?? "upstream");
      }
      forwardAnswer(up, status, rawHeaders, framing, rest);
    };
    /** The upstream errored or closed before its final head. */
    const upstreamLost = (): void => {
      if (upstreamHead || lostPending) return;
      lostPending = true;
      stopForwarding();
      after(limits.graceMs, () =>
        setImmediate(() => {
          if (!upstreamHead && !answered) refuse("upstream");
        }),
      );
    };

    const connect = (
      target: GitPushTarget,
      head: RequestHead,
      authorization: string,
      expectContinue: boolean,
    ): void => {
      const endpoint = deps.githubEndpoint;
      const started = performance.now();
      upstreamClosed = false;
      // `allowHalfOpen` reaches the socket, though the types omit it.
      const options: tls.ConnectionOptions & { allowHalfOpen: boolean } = {
        host: endpoint?.connect.host ?? GITHUB_HOST,
        port: endpoint?.connect.port ?? 443,
        servername: GITHUB_HOST,
        ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
        ALPNProtocols: ["http/1.1"],
        allowHalfOpen: true,
      };
      const up = tls.connect(options);
      upstream = up;
      up.on("error", () => upstreamLost());
      up.on("drain", progress);
      up.once("end", () => {
        upstreamEnded = true;
        stamp("upstream-eof");
        // Nothing goes to GitHub after its head, and nothing comes after
        // its EOF: the half-open socket goes once the pipe has its end
        // (else a gone client's slot, or an EOF before the head, would
        // wait for a timer).
        setImmediate(destroyUpstream);
      });
      up.once("close", () => {
        upstreamClosed = true;
        // Reset mid-answer, with no EOF for the tracker to see (F001).
        if (forwarded && !answerDone && !upstreamEnded) truncated();
        upstreamLost();
        settle();
      });
      up.once("secureConnect", () => {
        const upstreamConnectMs = Math.round(performance.now() - started);
        obs?.upstreamConnectMs(upstreamConnectMs);
        stamp("upstream-connect", { upstreamConnectMs });
        if (answered || clientClosed) return destroyUpstream();
        up.write(upstreamRequestHead(target, head, authorization), (err) => {
          if (!err) progress();
        });
        let buf = EMPTY;
        let interim = 0;
        const onData = (chunk: Buffer): void => {
          progress();
          buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
          for (;;) {
            const parsed = parseResponseHead(buf);
            if (parsed.state === "partial") return;
            if (parsed.state !== "done") {
              up.off("data", onData);
              destroyUpstream();
              return refuse("upstream");
            }
            if (parsed.status < 200) {
              if (parsed.status === 101 || ++interim > MAX_INTERIM) {
                up.off("data", onData);
                destroyUpstream();
                return refuse("upstream");
              }
              buf = buf.subarray(parsed.end);
              continue;
            }
            up.off("data", onData);
            up.pause();
            const rest = buf.subarray(parsed.end);
            buf = EMPTY;
            return onUpstreamHead(
              up,
              target,
              parsed.status,
              parsed.rawHeaders,
              rest,
            );
          }
        };
        up.on("data", onData);
        if (expectContinue) socket.write("HTTP/1.1 100 Continue\r\n\r\n");
        forwarding = !requestEnded;
        upstreamSink = progressSink(up, progress);
        requestPipe.pipe(upstreamSink, { end: false });
        startReading();
      });
    };

    // --- the request --------------------------------------------------
    const begin = (head: RequestHead | undefined): void => {
      stamp("head");
      const admission = deps.admit(socket);
      const rawHeaders = head?.rawHeaders ?? [];
      const shown =
        gitPushShownPath(head?.target ?? "") ?? GIT_PUSH_SHOWN_PATHS.other;
      const badRelayId =
        head !== undefined &&
        deps.relayIdRefused(rawHeaders, admission.admitted);
      obs = deps.observe(
        {
          url: shown,
          method: head?.method ?? "-",
          rawHeaders,
          headers: {
            authorization: headerValues(rawHeaders, "authorization")[0],
          },
          socket,
        },
        admission.admitted,
        shown,
      );
      framing = head && requestFraming(head.method, rawHeaders);
      body = framing && bodyTracker(framing, { trailers: false });
      requestEnded = body?.done ?? false;
      if (!requestEnded) bodyTimer = after(limits.bodyMs, timedOut);
      armProgress(limits.idleMs);
      if (badRelayId) return refuse("bad-request");
      if (admission.registryUnavailable) {
        obs.refuse("registry-unavailable");
        return answerLocally(
          503,
          "application/json",
          JSON.stringify({ error: "client registry unavailable" }),
        );
      }
      const client = admission.client;
      if (!client) {
        obs.refuse("forbidden");
        const { status, body: text } = refusalResponse(
          { case: "forbidden" },
          "claude",
        );
        return answerLocally(status, "application/json", text);
      }
      if (!head || !framing) return refuse("bad-request");
      const expect = headerValues(rawHeaders, "expect");
      if (
        expect.length > 1 ||
        (expect[0] ?? "100-continue").toLowerCase() !== "100-continue"
      )
        return refuse("bad-request", 417);
      if (headerValues(rawHeaders, "origin").length) return refuse("origin");
      const target = parseGitPushTarget(head.method, head.target);
      if ("refusal" in target) return refuse("not-push", target.status);
      const types = headerValues(rawHeaders, "content-type");
      if (
        target.op !== "info-refs" &&
        (types.length !== 1 || types[0] !== REQUEST_TYPES[target.service])
      )
        return refuse("content-type");
      const ticket = basicPassword(headerValues(rawHeaders, "authorization"));
      if (
        ticket === undefined ||
        !deps.tickets.check(client.id, target.owner, target.repo, ticket)
      )
        return refuse("ticket");
      release = takeSlot(client.id);
      if (!release) return refuse("busy");
      if (framing.kind === "length" && framing.length > limits.maxBytes)
        return refuse("too-large");
      // Rule G inside the client's `git.credential` gate (F5): its vault
      // calls take no signal, so the slot lasts until the vault answers or
      // times out, also when this client has gone; only C′'s own sockets
      // end with the connection. Over the gate's limit: `busy`.
      void deps.gitCredentials
        .run(client.id, () =>
          resolveGitRouteCredential(
            {
              vault: deps.vault,
              githubPersonalTokens: deps.githubPersonalTokens === true,
              githubPatOnly: deps.githubPatOnly,
              coverage: deps.coverage,
              githubApiEndpoint: deps.githubApiEndpoint,
            },
            client.userId,
            target,
            target.service,
            abort.signal,
          ),
        )
        .catch((err: unknown): GitRouteCredential =>
          err instanceof WorkerMethodError && err.code === "git_busy"
            ? { refusal: "busy" }
            : { refusal: "vault-unavailable" },
        )
        .then((result) => {
          if (answered || clientClosed) return;
          if ("refusal" in result) return refuse(result.refusal);
          credential = result.kind;
          obs?.credential(result.kind);
          connect(target, head, result.authorization, expect.length === 1);
        });
    };

    socket.on("drain", progress);
    socket.once("end", () => {
      clientEnded = true;
      if (whole) return finish();
      // A FIN before the head: nothing to finish.
      if (!headSeen) return destroyAll("client-closed");
      if (requestEnded || answered) return;
      // Mid-body only if the bytes sent before the FIN do not end the
      // message (D17). Reading: the pipe ends the tracker after them, and
      // `flush` decides. Not yet: they are all in `leftover`.
      if (!reading && !leftoverCompletes()) destroyAll("client-closed");
    });
    socket.once("close", () => {
      clientClosed = true;
      abort.abort();
      if (obs && !whole) obs.failed(destroyedHere ?? "client-closed");
      if (upstream && !upstreamClosed && !requestEnded) destroyUpstream();
      settle();
    });
    after(limits.totalMs, timedOut);

    // --- the head -----------------------------------------------------
    let buf = EMPTY;
    const headTimer = after(limits.headMs, () => destroyAll("head"));
    const onHead = (chunk: Buffer): void => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const parsed = parseRequestHead(buf);
      if (parsed.state === "partial") return;
      headSeen = true;
      socket.off("data", onHead);
      socket.pause();
      cancel(headTimer);
      if (parsed.state === "over") return destroyAll("head");
      leftover = parsed.state === "done" ? buf.subarray(parsed.end) : EMPTY;
      buf = EMPTY;
      begin(parsed.state === "done" ? parsed : undefined);
    };
    socket.on("data", onHead);
  };

  return {
    accept,
    get inFlight() {
      return total;
    },
    connections() {
      return [...live.values()].map((state) => state());
    },
  };
}

/**
 * The model listener's request handling (`docs/workers.md` "Credentials").
 *
 * Order: route by prefix, then the lease, then the route's allowlist and the
 * lease's provider, then the credential, then the upstream. The credential
 * comes from the vault (`vaultPort.ts`): a token about to expire is renewed
 * first, a dead or absent login gets U7's needs-login refusal, and an
 * upstream 401 may force one renewal while it passes through. A provider route
 * refuses a lease of an OpenAI-compatible profile. `/compat` instead takes
 * only an engine or server lease of an OpenAI-compatible profile, then one
 * snapshot of the endpoint pushed for that lease's own profile (503 without
 * one), then its allowlist, and sends that profile's pushed key over http or
 * https as the push says; it reads no token file. The profile comes from the
 * lease alone, so a lease for one account never reaches another's key. A
 * request keeps its snapshot, so a push meanwhile never mixes an origin with
 * another's key. An edge-owned compatible account (Task-1610) has no push:
 * on a client's port each new request refreshes its pair, fenced, from the
 * profile and vault (`compatFill`), then checks the lease again; a server
 * lease may also list `GET <basePath>/models`. Bytes pass through
 * unchanged both ways: compressed bodies are never decoded, and SSE streams as
 * it arrives. Both directions use `pipe`, so a client that stops reading holds
 * the upstream back instead of growing this process's memory. Only the
 * credential headers are replaced, and `set-cookie` never reaches the engine.
 *
 * One bounded exception, `/compat` non-2xx answers only (Task-1610 D9): the
 * edge asks the endpoint for `identity` encoding, and holds an error answer's
 * head back while it collects the body, at most `COMPAT_ERROR_BODY_MAX`
 * bytes and `COMPAT_ERROR_BODY_DEADLINE_MS` from its headers. On errors,
 * credential forms and their 16-byte pieces are scrubbed from the body and
 * cause matching headers to be dropped. A compressed, oversized, unfinished,
 * too-slow or unsafe body is withheld. The client gets {@link compatErrorNotice},
 * which keeps the upstream status and is no gateway refusal. An exceeded read
 * bound destroys the upstream, never drains it; a client that closes meanwhile
 * cancels the upstream and timer. Success bodies still stream unchanged, with
 * the existing literal key check on header values.
 *
 * On a client's model port, a bearer that is not lease-shaped, or none, takes
 * the machine path (Task-1424, `machinePool.ts`): only a loopback `Host` and no
 * `Origin`; on the token routes (`/anthropic`, `/anthropic-mcp`) then the
 * method floor, the canonical-path rule, the deny floor and the mode
 * (`machinePaths.ts`, Task-1430 PR3), on `/chatgpt` its engine route only.
 * The client's pool then picks the account and its machine lease: pinned for
 * a model run or a request with a session key, else a fresh selection that
 * holds its lease until the request's record is written. After the
 * credential wait the selection must still hold (client active, lease live,
 * a pinned one's pin unchanged, profile usable); it is re-selected once, and
 * a second change is refused. The upstream's status and raw headers on a
 * model-run request (`isModelRun`, bound to the route), from any lease kind,
 * feed the pool's benches; a failure there is logged and never reaches the
 * response. A token-route machine request's record is marked `listed` and
 * `pathKey` at admission, whatever ends it.
 *
 * A log line names the provider, method, pathname (no query), lease id, outcome
 * and duration, then the outcome's class and `via=gateway`; on a client's port
 * also the lease kind and the client id. No line holds a credential, lease
 * token, session key, query or body. On a client's port the same request also
 * becomes one record in the request log (`requestLog.ts`), which writes the
 * line. Each body passes one counting Transform (`req → count → upstream`,
 * `upstream → count → res`) that reads only a chunk's length; backpressure
 * crosses it as any pipe's, and an error or close on either side destroys
 * every link. From admission the request's own `close` listener owns its
 * end: a client that closes during the credential wait is recorded failed at
 * once, and what settles later neither answers nor contacts the upstream. A
 * client that closes before its answer ended is failed, its status kept.
 */
import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { Transform, type Duplex } from "node:stream";
import {
  CREDENTIAL_ECHO,
  CREDENTIAL_REDACTED,
  credentialForms,
  credentialMatcher,
} from "../credentialEcho.ts";
import type { CompatTarget, CompatUpstream } from "./compatUpstream.ts";
import {
  isLeaseShaped,
  type LeaseCheck,
  type LeaseOwnership,
  type LeaseTable,
  type LoginBinding,
} from "./leases.ts";
import {
  isModelRun,
  pinKeyOf,
  type MachinePool,
  type MachineSelection,
} from "./machinePool.ts";
import {
  classifyMachinePath,
  isTokenRoute,
  machinePathVerdict,
  type MachinePathMode,
} from "./machinePaths.ts";
import {
  classifyClientCredential,
  hasClientCookie,
} from "./requestCredential.ts";
import type { RequestEntry, RequestLog, RequestOutcome } from "./requestLog.ts";
import {
  refusalResponse,
  type Refusal,
  type RefusalShape,
  type UpstreamLabel,
} from "./refusals.ts";
import {
  isAllowed,
  isCompatAllowed,
  routeFor,
  type Route,
  type UpstreamHost,
} from "./upstreams.ts";
import type { VaultCredential, VaultPort } from "./vaultPort.ts";

/**
 * Where to connect for an upstream instead of its logical host (tests),
 * keyed by that host: TLS still verifies the logical name against `ca`.
 */
export type UpstreamOverrides = Partial<
  Record<
    UpstreamHost,
    { connect: { host: string; port: number }; ca?: string | string[] }
  >
>;

export interface GatewayStats {
  forwarded: number;
  refused: number;
  clientClosed: number;
  upstreamErrors: number;
}

interface ForwarderDeps {
  leases: LeaseTable;
  log: (line: string) => void;
  agent: https.Agent;
  /** For a plain-HTTP compatible endpoint. */
  httpAgent: http.Agent;
  upstreams: UpstreamOverrides;
  compat: CompatUpstream;
  /** Test seam: the CA an https compatible endpoint is checked against. */
  compatCa: string | string[] | undefined;
  stats: GatewayStats;
  vault: Pick<VaultPort, "credentialFor" | "upstream401">;
  /**
   * The enrolled client a request came from, on the edge's mutual-TLS port;
   * absent on the loopback listener. A lease is spent only by its own client,
   * and a client's lease only on that port.
   */
  clientOf?: (req: TraceRequest) => string | undefined;
  /**
   * The machine path, on a client's port only: non-lease requests are served
   * from the client's user's pool.
   */
  machine?: MachineAccess | undefined;
  /** Model-run evidence from any lease kind, for the pool's benches. */
  observe?: MachinePool["observe"] | undefined;
  /** On a client's port: where each admitted request's record goes. */
  requests?: RequestRecorder | undefined;
  /** The machine kind's mode on the token routes; permissive when absent. */
  machinePaths?: MachinePathMode | undefined;
  /**
   * On a client's port: validates and refreshes an edge-owned compatible
   * pair for each new request, including warm pairs. `locked` and
   * `unavailable` are the vault's state (`compatAccounts.ts`).
   */
  compatFill?:
    | ((
        profileId: string,
      ) => Promise<"filled" | "locked" | "unavailable" | "absent">)
    | undefined;
  /**
   * Test seam: arms a timer and answers its cancel; `setTimeout` by
   * default. Only `/compat`'s error-body deadline uses it.
   */
  setTimer?: ((ms: number, fire: () => void) => () => void) | undefined;
}

/** A `/compat` error body is collected only up to this many bytes. */
export const COMPAT_ERROR_BODY_MAX = 64 * 1024;
/** A `/compat` error body must end this long after its headers. */
export const COMPAT_ERROR_BODY_DEADLINE_MS = 10_000;
/** What replaces the key in a collected `/compat` error body. */
export const COMPAT_REDACTED = CREDENTIAL_REDACTED;

/**
 * The answer a withheld `/compat` error body becomes: the upstream's status,
 * an OpenAI-shaped error and no `GATEWAY_REFUSAL_MARKER`, so a client
 * classifies it by its status exactly as the body it replaces.
 */
export function compatErrorNotice(status: number): string {
  return JSON.stringify({
    error: {
      message: `The OpenAI-compatible endpoint answered ${status}; its body was withheld because it was compressed, over 64 KiB, unfinished or too slow.`,
      type: "upstream_error",
      code: null,
    },
  });
}

function defaultTimer(ms: number, fire: () => void): () => void {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
}

function keepHeaders(
  raw: readonly string[],
  keep: (name: string, value: string) => boolean,
): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2)
    if (keep(raw[i]!, raw[i + 1]!)) out.push(raw[i]!, raw[i + 1]!);
  return out;
}

/** The request log and the registry name of an account, for records. */
interface RequestRecorder {
  log: Pick<RequestLog, "record">;
  accountName: (profileId: string) => string | undefined;
}

/**
 * The client a request came from, as the client listener admitted it at the
 * request's start: a revocation while it waits does not lose its record.
 */
export interface AdmittedClient {
  id: string;
  label: string;
  userId: string;
  rid?: string;
  /** Fixed diagnostic for a supplied invalid id or a lossy-floor live id. */
  ridDiagnostic?: "invalid" | "below-floor";
}

/** A request the client listener answers itself, being observed. */
export interface LocalAnswer {
  /** Marks the answer a local refusal, `reason` a fixed code. */
  refuse(reason: string): void;
}

/**
 * What a request's trace reads of it, and nothing more: the git push route
 * (`gitPushRoute.ts`) supplies these from its raw head.
 */
export interface TraceRequest {
  url?: string | undefined;
  method?: string | undefined;
  rawHeaders: string[];
  headers: { authorization?: string | undefined };
  socket: http.IncomingMessage["socket"];
}

/**
 * A raw push request being observed (`observeRaw`): one line and record,
 * written once, at `complete` (the answer is whole) or `failed`.
 */
export interface RawObservation {
  /** The status git was sent. */
  status(code: number): void;
  /** Marks the answer a local refusal, `reason` a fixed code. */
  refuse(reason: string): void;
  /** Request payload forwarded upstream; drained bytes are not counted. */
  countRequest(bytes: number): void;
  /** Response bytes after the head, as sent to git. */
  countResponse(bytes: number): void;
  /** Shown on the line only, never recorded. */
  upstreamConnectMs(ms: number): void;
  /**
   * The credential class the upstream got (Task-1567), shown on the line
   * only, never recorded: a fixed word, never a value.
   */
  credential(kind: "user" | "pat" | "installation"): void;
  complete(): void;
  /** Closed before whole, with a fixed reason. */
  failed(reason: string): void;
}

/** A body chunk's length as `write` and `end` take it, else 0. */
function chunkBytes(chunk: unknown, encoding: unknown): number {
  if (typeof chunk === "string")
    return Buffer.byteLength(
      chunk,
      typeof encoding === "string" && Buffer.isEncoding(encoding)
        ? encoding
        : "utf8",
    );
  return chunk instanceof Uint8Array ? chunk.byteLength : 0;
}

/** HTTP suppresses body chunks for HEAD and these response statuses. */
function hasResponseBody(res: http.ServerResponse): boolean {
  return (
    res.req.method !== "HEAD" &&
    res.statusCode >= 200 &&
    res.statusCode !== 204 &&
    res.statusCode !== 304
  );
}

/**
 * Counts the body bytes a local handler writes to `res`, excluding chunks
 * HTTP suppresses. Both `write` and `end` pass every call on unchanged.
 */
function countAnswer(res: http.ServerResponse, add: (n: number) => void): void {
  const { write, end } = res;
  res.write = ((...args: unknown[]) => {
    if (hasResponseBody(res)) add(chunkBytes(args[0], args[1]));
    return Reflect.apply(write, res, args) as boolean;
  }) as typeof res.write;
  res.end = ((...args: unknown[]) => {
    if (hasResponseBody(res)) add(chunkBytes(args[0], args[1]));
    return Reflect.apply(end, res, args) as http.ServerResponse;
  }) as typeof res.end;
}

/**
 * A pass-through link that adds each chunk's length and keeps nothing: its
 * buffer is a Transform's, so a slow reader still holds the writer back.
 */
function byteCounter(add: (n: number) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      add(chunk.length);
      callback(null, chunk);
    },
  });
}

/**
 * Counts the body bytes read from `req`, by whichever reader: its `emit`
 * reads each `data` chunk's length and passes every event on unchanged, so
 * the stream's mode and its reader's flow stay as they were.
 */
function countRead(req: http.IncomingMessage, add: (n: number) => void): void {
  const { emit } = req;
  req.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event === "data") add(chunkBytes(args[0], undefined));
    return Reflect.apply(emit, req, [event, ...args]) as boolean;
  }) as typeof req.emit;
}

/** A queued pipelined response can have headers but no socket to send them. */
function sentStatus(res: http.ServerResponse): number | null {
  return res.headersSent && (res.socket !== null || res.writableFinished)
    ? res.statusCode
    : null;
}

/** Fixed reasons for the statuses a local answer is known to send. */
const LOCAL_REASONS: Readonly<Record<number, string>> = {
  400: "bad-request",
  405: "method-not-allowed",
  413: "too-large",
  500: "internal-error",
  504: "timeout",
};

/** A local answer sent in full, classed by its status. */
function answerEnding(status: number): Ending {
  if (status < 400)
    return { text: String(status), outcome: "forwarded", status };
  const refused = status < 500;
  const reason =
    LOCAL_REASONS[status] ?? (refused ? "client-error" : "server-error");
  return {
    text: `${refused ? "refused" : "failed"} ${reason} ${status}`,
    outcome: refused ? "refused" : "failed",
    status,
    reason,
  };
}

/**
 * How the client listener refuses a CONNECT: the method floor's, or its own
 * admission refusals (`registry-unavailable` as its ordinary requests get).
 */
export type ConnectRefusal =
  | Extract<Refusal, { case: "denied" | "forbidden" }>
  | { case: "registry-unavailable" };

/**
 * A CONNECT target as a record may show it: query and fragment cut first,
 * so a `@` in either is never taken for userinfo, then, in authority form
 * only, the userinfo through the last `@`. In origin form `@` is pathname text.
 */
function shownConnectTarget(url: string): string {
  const target = url.split(/[?#]/)[0] ?? "";
  if (target.startsWith("/")) return target;
  return target.slice(target.lastIndexOf("@") + 1);
}

/** What the machine path needs from the client listener. */
export interface MachineAccess {
  pool: Pick<MachinePool, "select" | "selectFresh" | "isCurrent" | "observe">;
  /**
   * The user of the request's client while that client is active with its
   * certificate, else undefined; throws when the registry cannot be read.
   */
  userOf: (req: http.IncomingMessage) => string | undefined;
}

/** How a request ended, for its log line and its record. */
interface Ending {
  /** The line's outcome as before: `200`, `refused forbidden 403`, … */
  text: string;
  outcome: RequestOutcome;
  /** What the client was answered, or null when it got no status. */
  status: number | null;
  /** A fixed code, never request or upstream text. */
  reason?: string;
}

/**
 * One request's bookkeeping. `end` takes effect once, whichever path ends
 * the request first; the counters only grow until then.
 */
interface Trace {
  /** The machine path's; otherwise the held lease's kind. */
  kind?: LeaseOwnership["kind"];
  /**
   * Marks `profileId` the account the request spends, once it is the
   * client's own: its registry label is read now, so a profile renamed or
   * removed while the request streams does not change the record. A
   * re-selection calls it again; the last call names the account.
   */
  spend(profileId: string): void;
  /** The lease the request holds, once known: a client-close line names it. */
  leaseId?: string;
  /** The logical upstream host; `""` before one is known. */
  host: string;
  /** The status sent to the client, once its headers are written. */
  status?: number;
  /** Request body bytes read from the client toward the upstream. */
  requestBytes: number;
  /** Response body bytes sent to the client, a local refusal's included. */
  responseBytes: number;
  /** Whether `end` already took effect. */
  readonly ended: boolean;
  /** Appended to the line only, never to the record: fixed fields. */
  lineExtra?: string;
  /** Holds a completed answer until its forwarded upload has finished. */
  waitForUpload(): () => void;
  /** A completed answer, pending the upload if one is still in flight. */
  answered(ending: Ending, leaseId?: string): void;
  /** A terminal failure, or an answer whose whole lifecycle is settled. */
  end(ending: Ending, leaseId?: string): void;
  /**
   * Runs `fn` once `end` has written the record and line, or now if it has:
   * the request's terminal end, an upload still in flight included.
   */
  onEnd(fn: () => void): void;
}

/** Where a request goes once it is allowed, credential included. */
interface Destination {
  secure: boolean;
  /** Where to connect, and the TLS options; no method, path or headers. */
  options: https.RequestOptions;
  /** The `Host` header: the logical host, never the connect address. */
  host: string;
  /** Request headers replaced, besides `host` and the credential's. */
  replaced: readonly string[];
  credentialHeaders: Record<string, string>;
  label: UpstreamLabel;
  /**
   * Called with the upstream's status and raw headers (repeats kept) once
   * its headers arrive. A throw is logged, never answered.
   */
  onResponse?: (status: number, rawHeaders: readonly string[]) => void;
  /**
   * `/compat` only: the key a non-2xx body is scrubbed of, and no header
   * holding it is forwarded (D9).
   */
  scrub?: { secret: string };
}

const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];
const LOGGED_PATH_CHARS = 80;
const LOGGED_CLIENT_CHARS = 120;
/** Distinct clients logged; later ones are not, so the set stays bounded. */
const MAX_LOGGED_CLIENTS = 256;

/** `headers` without hop-by-hop, `proxy-*`, `Connection`-listed and `drop` names. */
function forwardable(
  headers: http.IncomingHttpHeaders,
  drop: readonly string[],
): http.OutgoingHttpHeaders {
  const listed = String(headers.connection ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase());
  const dropped = new Set([...HOP_BY_HOP, ...listed, ...drop]);
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers))
    if (
      value !== undefined &&
      !dropped.has(name) &&
      !name.startsWith("proxy-") &&
      !name.startsWith("x-pandeck-")
    )
      out[name] = value;
  return out;
}

/**
 * A response's raw header fields, in order and with every repeat, without
 * the names `forwardable` drops: a harness reads a provider's answer
 * unchanged, a repeated `retry-after` included.
 */
function forwardableRaw(
  rawHeaders: readonly string[],
  drop: readonly string[],
): string[] {
  const listed: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2)
    if (rawHeaders[i]!.toLowerCase() === "connection")
      for (const name of rawHeaders[i + 1]!.split(","))
        listed.push(name.trim().toLowerCase());
  const dropped = new Set([...HOP_BY_HOP, ...listed, ...drop]);
  const out: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase();
    if (!dropped.has(name) && !name.startsWith("proxy-"))
      out.push(rawHeaders[i]!, rawHeaders[i + 1]!);
  }
  return out;
}

/** A loopback `Host`: exactly these names, any case, an optional port. */
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

/**
 * Whether a machine request came from a local tool, read from the raw
 * headers so a repeat is seen: no `Origin` at all (a browser page sends one)
 * and exactly one `Host` naming loopback, so a DNS-rebound name is refused.
 */
function isLoopbackOnly(rawHeaders: readonly string[]): boolean {
  let hosts = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase();
    if (name === "origin") return false;
    if (name !== "host") continue;
    hosts += 1;
    if (!LOOPBACK_HOST_RE.test(rawHeaders[i + 1]!)) return false;
  }
  return hosts === 1;
}

function bearerOf(header: string | undefined): string | undefined {
  return header ? /^Bearer +(\S+)$/i.exec(header)?.[1] : undefined;
}

const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** A Node error code for the log and refusal text, never an error message. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && CODE_RE.test(code)
    ? code
    : "connection failed";
}

function quoted(text: string, max: number): string {
  return JSON.stringify(text.slice(0, max));
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join(", ") : (value ?? "");
}

/** Codex and the compatible endpoint both take the OpenAI error shape. */
function shapeOf(route: Route | undefined): RefusalShape {
  return !route || route.upstream.provider === "claude" ? "claude" : "codex";
}

function refusalCase(refusal: Refusal): string {
  switch (refusal.case) {
    case "revoked-lease":
      return `revoked-lease (${refusal.reason})`;
    case "credential":
      return `credential (${refusal.problem})`;
    case "needs-login":
      return "needs-login";
    case "unreachable":
      return `unreachable (${refusal.reason})`;
    case "denied":
      return `denied:${refusal.id}`;
    default:
      return refusal.case;
  }
}

/** The fixed path every line and record shows for an `/mcp` upload address. */
export const TRANSFER_SHOWN_PATH = "/mcp-transfer";

/** Whether `url` is an `/mcp` upload address's target (Task-1470 D2). */
export function isTransferTarget(url: string): boolean {
  return url.startsWith(`${TRANSFER_SHOWN_PATH}/`);
}

/**
 * `path` with every upload address id cut to `/mcp-transfer` (AC11), in any
 * shape a caller sent: an id is a capability's handle, never logged.
 */
function maskTransferPath(path: string): string {
  return path.replace(/\/mcp-transfer\/[^?#]*/g, TRANSFER_SHOWN_PATH);
}

export function createForwarder(deps: ForwarderDeps): {
  /** `admitted`: on a client's port, the client the listener admitted. */
  handleRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    admitted?: AdmittedClient,
  ) => void;
  handleUpgrade: (req: http.IncomingMessage, socket: Duplex) => void;
  refuseConnect: (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    admitted: AdmittedClient | undefined,
    refusal: ConnectRefusal,
  ) => void;
  observeLocal: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    admitted?: AdmittedClient,
    /** The fixed path shown instead of the target (`gitPush.ts`). */
    shownPath?: string,
  ) => LocalAnswer;
  observeRaw: (
    req: TraceRequest,
    admitted: AdmittedClient | undefined,
    shownPath: string,
  ) => RawObservation;
} {
  const { leases, log, agent, httpAgent, compat, stats } = deps;
  const loggedClients = new Set<string>();

  /**
   * Logs the first request of each distinct client, bounded and quoted.
   * Loopback only: on a client's port these headers are the client's own
   * text, and its request is identified by its record (Task-1430).
   */
  function noteClient(headers: http.IncomingHttpHeaders): void {
    const userAgent = headerText(headers["user-agent"]);
    const originator = headerText(headers.originator);
    const key = `${userAgent}\n${originator}`;
    if (loggedClients.has(key) || loggedClients.size >= MAX_LOGGED_CLIENTS)
      return;
    loggedClients.add(key);
    log(
      `client user-agent=${quoted(userAgent, LOGGED_CLIENT_CHARS)} originator=${quoted(originator, LOGGED_CLIENT_CHARS)}`,
    );
  }

  /**
   * One line per request, and on a client's port one record, written once
   * whichever path ends it. On a client's port the line names the lease kind
   * (the held lease's unless the machine path set it) and the client. What
   * the record needs of the request is read here, at its start: the
   * admitted client, the credential's class, whether a cookie came and the
   * session key's hash prefix, never a value.
   */
  function startTrace(
    req: TraceRequest,
    route: Route | undefined,
    admitted: AdmittedClient | undefined,
    /** The path to show instead, already without query, fragment or userinfo. */
    shownPath?: string,
  ): Trace {
    const started = Date.now();
    const elapsedStart = performance.now();
    const url = req.url ?? "";
    // When no MCP route is resolved, keep its fixed refusal identity only.
    // This does not create a route or trust the caller's Host.
    const mcpPath =
      !route && /^\/anthropic-mcp(?:\/|\?|$)/.test(url)
        ? url.slice("/anthropic-mcp".length).split("?")[0] || "/"
        : undefined;
    // Display only. Routing, policy and marking keep the full raw target.
    const pathname = maskTransferPath(
      (shownPath ?? route?.pathname ?? mcpPath ?? url).split(/[?#]/)[0] ?? "",
    );
    const clientId = deps.clientOf?.(req);
    const { requests } = deps;
    const recording = requests && admitted;
    const credential = recording
      ? {
          clientCredential: classifyClientCredential(req.rawHeaders),
          clientCookie: hasClientCookie(req.rawHeaders),
        }
      : undefined;
    const session =
      recording && route?.upstream.kind === "provider"
        ? pinKeyOf(route.upstream.provider, req.rawHeaders)?.slice(0, 12)
        : undefined;
    // A token-route machine request is marked now, before any refusal; the
    // local answers' targets are routed here only to classify them.
    const marked =
      recording && deps.machine ? (route ?? routeFor(url)) : undefined;
    const marking =
      isTokenRoute(marked) &&
      !isLeaseShaped(bearerOf(req.headers.authorization))
        ? classifyMachinePath(marked, req.method)
        : undefined;
    const ends: (() => void)[] = [];
    let ended = false;
    let waitingForUpload = false;
    let answer: { ending: Ending; leaseId: string | undefined } | undefined;
    let account: string | undefined;
    const trace: Trace = {
      host:
        route?.upstream.kind === "provider"
          ? route.upstream.host
          : mcpPath !== undefined
            ? "mcp-proxy.anthropic.com"
            : "",
      requestBytes: 0,
      responseBytes: 0,
      get ended() {
        return ended;
      },
      spend(profileId) {
        if (!requests || !admitted || ended) return;
        try {
          account = requests.accountName(profileId);
        } catch (err) {
          account = undefined;
          log(`request account lookup failed (${errorCode(err)})`);
        }
      },
      waitForUpload() {
        waitingForUpload = true;
        return () => {
          waitingForUpload = false;
          if (answer) trace.end(answer.ending, answer.leaseId);
        };
      },
      answered(ending, leaseId = trace.leaseId) {
        if (ended) return;
        if (waitingForUpload) answer = { ending, leaseId };
        else trace.end(ending, leaseId);
      },
      onEnd(fn) {
        if (ended) contained("request end", fn);
        else ends.push(fn);
      },
      end(ending, leaseId = trace.leaseId) {
        if (ended) return;
        ended = true;
        answer = undefined;
        try {
          write(ending, leaseId);
        } finally {
          for (const fn of ends.splice(0)) contained("request end", fn);
        }
      },
    };
    /** The request's one line and, when recorded, its record. */
    const write = (ending: Ending, leaseId: string | undefined): void => {
      const durationMs = Math.max(
        0,
        Math.round(performance.now() - elapsedStart),
      );
      const lease = leaseId ? ` lease=${leaseId}` : "";
      const leaseKind =
        trace.kind ??
        (leaseId === undefined ? undefined : leases.kindOf(leaseId));
      const client = deps.clientOf
        ? ` kind=${leaseKind ?? "-"} client=${clientId ?? "-"}`
        : "";
      const rid = admitted?.ridDiagnostic
        ? ` rid=${admitted.ridDiagnostic}${admitted.rid ? ` relay-id=${admitted.rid}` : ""}`
        : admitted?.rid
          ? ` rid=${admitted.rid}`
          : "";
      const line = `${route?.upstream.provider ?? "-"} ${req.method} ${quoted(pathname, LOGGED_PATH_CHARS)}${client}${lease} ${ending.text} ${durationMs}ms outcome=${ending.outcome} via=gateway${rid}${trace.lineExtra ?? ""}`;
      if (!requests || !admitted || !credential) return log(line);
      const entry: RequestEntry = {
        userId: admitted.userId,
        client: { id: admitted.id, label: admitted.label },
        via: "gateway",
        ...(admitted.rid ? { rid: admitted.rid } : {}),
        at: started,
        host: trace.host,
        method: req.method ?? "",
        path: pathname,
        status: ending.status,
        outcome: ending.outcome,
        ...(ending.reason === undefined ? {} : { reason: ending.reason }),
        ...(marking ?? {}),
        ...(account === undefined ? {} : { account }),
        ...(session === undefined ? {} : { session }),
        ...credential,
        requestBytes: trace.requestBytes,
        responseBytes: trace.responseBytes,
        durationMs,
      };
      try {
        requests.log.record(entry, line);
      } catch (err) {
        log(line);
        log(`request record failed (${errorCode(err)})`);
      }
    };
    return trace;
  }

  /**
   * Ends a request whose client closed before its answer was complete: failed,
   * with the status already sent if any. A no-op once the request ended.
   */
  function clientClosed(res: http.ServerResponse, trace: Trace): void {
    if (trace.ended) return;
    stats.clientClosed += 1;
    trace.end({
      text: "client closed",
      outcome: "failed",
      status: sentStatus(res),
      reason: "client-closed",
    });
    if (!res.destroyed) res.destroy();
  }

  /**
   * Whether the request is over before this step: its client closed (recorded
   * now if its `close` has not run yet) or another path ended it. A step that
   * finds it over writes nothing and contacts no upstream.
   */
  function gone(res: http.ServerResponse, trace: Trace): boolean {
    if (res.destroyed) clientClosed(res, trace);
    return trace.ended;
  }

  /** The ending of a local refusal: its case, an upgrade's as `upgrade`. */
  function refusalEnding(refusal: Refusal, status: number): Ending {
    const text = `refused ${refusalCase(refusal)} ${status}`;
    if (refusal.case === "unreachable")
      return {
        text,
        outcome: "failed",
        status,
        reason: CODE_RE.test(refusal.reason) ? refusal.reason : "unreachable",
      };
    return {
      text,
      outcome: "refused",
      status,
      reason:
        refusal.case === "websocket"
          ? "upgrade"
          : refusal.case === "denied"
            ? `denied:${refusal.id}`
            : refusal.case,
    };
  }

  function refuse(
    res: http.ServerResponse,
    shape: RefusalShape,
    refusal: Refusal,
    trace: Trace,
    leaseId?: string,
  ): void {
    if (gone(res, trace)) return;
    stats.refused += 1;
    if (leaseId !== undefined) trace.leaseId = leaseId;
    const { status, body, retryAfter } = refusalResponse(refusal, shape);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      ...(retryAfter === undefined
        ? {}
        : { "retry-after": String(retryAfter) }),
    });
    trace.status = status;
    if (hasResponseBody(res)) trace.responseBytes += Buffer.byteLength(body);
    res.once("finish", () =>
      trace.answered(refusalEnding(refusal, status), leaseId),
    );
    res.end(body);
  }

  /** Runs response bookkeeping; a throw is logged, never answered. */
  function contained(what: string, run: () => void): void {
    try {
      run();
    } catch (err) {
      log(`${what} failed (${errorCode(err)})`);
    }
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: Route | undefined,
    trace: Trace,
  ): Promise<void> {
    if (!route) return refuse(res, "claude", { case: "unknown-prefix" }, trace);
    const shape = shapeOf(route);
    const bearer = bearerOf(req.headers.authorization);
    const clientId = deps.clientOf?.(req);
    // A client's request without a lease-shaped bearer is its machine's.
    if (deps.machine && clientId !== undefined && !isLeaseShaped(bearer))
      // Its kind is on the trace, so the caller's internal-error line keeps it.
      return serveMachine(req, res, route, clientId, deps.machine, trace);
    const refuseLease = (lease: Extract<LeaseCheck, { ok: false }>): void =>
      lease.refusal === "revoked"
        ? refuse(
            res,
            shape,
            { case: "revoked-lease", reason: lease.reason },
            trace,
            lease.leaseId,
          )
        : refuse(res, shape, { case: "unknown-lease" }, trace);
    const lease = leases.verify(bearer);
    if (!lease.ok) return refuseLease(lease);
    const { leaseId, binding } = lease;
    trace.leaseId = leaseId;
    if (leases.clientOf(leaseId) !== clientId)
      return refuse(res, shape, { case: "forbidden" }, trace, leaseId);
    // Only the client's own lease names its account in the record.
    trace.spend(binding.profileId);
    const { upstream } = route;
    if (upstream.kind === "compat") {
      // An engine or server lease of an OpenAI-compatible profile, never a
      // Codex or Claude lease of either kind.
      const kind = leases.kindOf(leaseId);
      if (
        (kind !== "engine" && kind !== "server") ||
        binding.provider !== "openai-compatible"
      )
        return refuse(res, shape, { case: "forbidden" }, trace, leaseId);
      let target = compat.current(binding.profileId);
      if (deps.compatFill) {
        // The client port revalidates even a warm pair against the vault.
        // Self-hosted pushed pairs have no compatFill and stay synchronous.
        const filled = await deps.compatFill(binding.profileId);
        if (gone(res, trace)) return;
        const still = leases.verify(bearer);
        if (!still.ok) return refuseLease(still);
        // A failed refresh must never fall back to a previously cached key.
        target =
          filled === "filled" ? compat.current(binding.profileId) : undefined;
        if (filled === "locked")
          return refuse(res, shape, { case: "vault-locked" }, trace, leaseId);
        if (filled === "unavailable")
          return refuse(
            res,
            shape,
            { case: "vault-unavailable" },
            trace,
            leaseId,
          );
      }
      if (!target)
        return refuse(res, shape, { case: "compat-unset" }, trace, leaseId);
      trace.host = target.host;
      if (!isCompatAllowed(route, req.method, target.basePath, kind))
        return refuse(res, shape, { case: "forbidden" }, trace, leaseId);
      return send(
        req,
        res,
        route,
        compatDestination(target),
        shape,
        trace,
        leaseId,
      );
    }
    if (
      binding.provider === "openai-compatible" ||
      binding.provider !== upstream.provider ||
      !isAllowed(route, req.method, leases.kindOf(leaseId))
    )
      return refuse(res, shape, { case: "forbidden" }, trace, leaseId);
    // A renewal may come first; a dead login is refused without upstream.
    const credential = await deps.vault.credentialFor(binding);
    // A client gone while it waited was recorded then; nothing more is sent.
    if (gone(res, trace)) return;
    // A revocation that arrived while it waited takes effect now.
    const still = leases.verify(bearer);
    if (!still.ok) return refuseLease(still);
    if (!credential.ok)
      return refuse(res, shape, credentialRefusal(credential), trace, leaseId);
    send(
      req,
      res,
      route,
      providerDestination(req, route, upstream, binding, credential),
      shape,
      trace,
      leaseId,
    );
  }

  /**
   * A machine request: loopback only, the token routes' rules or `/chatgpt`'s
   * engine route, then the pool's pick, its credential and the final
   * validation. A selection that changed while the credential was read is
   * re-selected once; a second change is refused `machine-retry`, with no
   * third credential read. A fresh selection's hold ends with the trace: a
   * re-selection holds the new lease before it lets the old one go.
   */
  async function serveMachine(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: Route,
    clientId: string,
    machine: MachineAccess,
    trace: Trace,
  ): Promise<void> {
    const shape = shapeOf(route);
    // Every line of a machine request names its kind, an internal error's too.
    trace.kind = "machine";
    if (!isLoopbackOnly(req.rawHeaders))
      return refuse(res, shape, { case: "machine-origin" }, trace);
    const { upstream } = route;
    // Never `/compat`; the token routes by their rules, else the engine route.
    if (upstream.kind !== "provider")
      return refuse(res, shape, { case: "forbidden" }, trace);
    const token = isTokenRoute(route);
    if (token) {
      const refusal = machinePathVerdict(
        route,
        req.method,
        deps.machinePaths ?? "permissive",
      );
      if (refusal) return refuse(res, shape, refusal, trace);
    } else if (!isAllowed(route, req.method, "machine"))
      return refuse(res, shape, { case: "forbidden" }, trace);
    const { provider } = upstream;
    const label = provider === "claude" ? "Claude" : "OpenAI";
    const pin = {
      clientId,
      provider,
      keyHash: pinKeyOf(provider, req.rawHeaders),
    };
    // S4: what no session continues and no model run is pins nothing.
    const fresh =
      token &&
      pin.keyHash === null &&
      !isModelRun(upstream.prefix, req.method, route.pathname);
    let release: (() => void) | undefined;
    if (fresh) trace.onEnd(() => release?.());
    for (let attempt = 0; ; attempt += 1) {
      const userId = machine.userOf(req);
      if (userId === undefined)
        return refuse(res, shape, { case: "forbidden" }, trace);
      let outcome;
      if (fresh) {
        outcome = machine.pool.selectFresh(userId, pin);
        if (outcome.ok) {
          const previous = release;
          release = outcome.release;
          previous?.();
        }
      } else outcome = machine.pool.select(userId, pin);
      if (!outcome.ok)
        return refuse(
          res,
          shape,
          outcome.refusal === "machine-pool-empty"
            ? { case: "machine-pool-empty", provider: label }
            : {
                case: "machine-session-limited",
                provider: label,
                retryAfterSeconds: outcome.retryAfterSeconds,
              },
          trace,
        );
      const { selection } = outcome;
      const { leaseId, binding } = selection;
      trace.leaseId = leaseId;
      trace.spend(binding.profileId);
      const credential = await deps.vault.credentialFor(binding);
      if (gone(res, trace)) return;
      // The final validation: what changed while it waited takes effect now.
      if (machine.userOf(req) !== userId)
        return refuse(res, shape, { case: "forbidden" }, trace, leaseId);
      // A dead login is a changed selection, never the vault's 401 here.
      const current =
        machine.pool.isCurrent(selection) &&
        (credential.ok ||
          "locked" in credential ||
          credential.refusal.case !== "needs-login");
      if (!current) {
        if (attempt === 0) continue;
        return refuse(res, shape, { case: "machine-retry" }, trace, leaseId);
      }
      if (!credential.ok)
        return refuse(
          res,
          shape,
          credentialRefusal(credential),
          trace,
          leaseId,
        );
      return send(
        req,
        res,
        route,
        providerDestination(
          req,
          route,
          upstream,
          binding,
          credential,
          selection,
        ),
        shape,
        trace,
        leaseId,
      );
    }
  }

  /** A failed credential read's refusal; a locked vault is no verdict. */
  function credentialRefusal(
    credential: Extract<VaultCredential, { ok: false }>,
  ): Refusal {
    return "locked" in credential
      ? { case: "vault-locked" }
      : credential.refusal;
  }

  /**
   * A provider upstream with the profile's credential. The upstream's answer
   * on a model-run route is the pool's evidence; a 401 is the vault's.
   */
  function providerDestination(
    req: http.IncomingMessage,
    route: Route,
    upstream: Extract<Route["upstream"], { kind: "provider" }>,
    binding: LoginBinding,
    credential: Extract<VaultCredential, { ok: true }>,
    selection?: MachineSelection,
  ): Destination {
    const override = deps.upstreams[upstream.host];
    const evidence = isModelRun(upstream.prefix, req.method, route.pathname)
      ? { provider: upstream.provider, profileId: binding.profileId, selection }
      : undefined;
    // A remote MCP server may answer 401 itself: that is no verdict on the
    // account's token, so it forces no renewal (D-PR3-4).
    const renewsOn401 = upstream.host !== "mcp-proxy.anthropic.com";
    return {
      secure: true,
      options: {
        host: override?.connect.host ?? upstream.host,
        port: override?.connect.port ?? 443,
        servername: upstream.host,
        agent,
        ...(override?.ca ? { ca: override.ca } : {}),
      },
      host: upstream.host,
      replaced:
        upstream.provider === "openai-codex" ? ["chatgpt-account-id"] : [],
      credentialHeaders: credential.headers,
      label: upstream.label,
      onResponse: (status, rawHeaders) => {
        // The 401 passes through unchanged; renewal may force one (once).
        if (status === 401 && renewsOn401)
          contained("upstream 401 report", () =>
            deps.vault.upstream401(binding, credential.token),
          );
        const { observe } = deps;
        if (evidence && observe)
          contained("machine pool evidence", () =>
            observe(evidence, status, rawHeaders),
          );
      },
    };
  }

  /** The pushed endpoint as the snapshot names it, with the pushed key. */
  function compatDestination(target: CompatTarget): Destination {
    const secure = target.protocol === "https";
    return {
      secure,
      options: {
        host: target.hostname,
        port: target.port,
        agent: secure ? agent : httpAgent,
        ...(secure && target.servername !== undefined
          ? { servername: target.servername }
          : {}),
        ...(secure && deps.compatCa ? { ca: deps.compatCa } : {}),
      },
      host: target.host,
      replaced: ["accept-encoding"],
      credentialHeaders: {
        authorization: `Bearer ${target.apiKey}`,
        // Error bodies arrive plain, so D9 can scrub them.
        "accept-encoding": "identity",
      },
      label: "the OpenAI-compatible endpoint",
      ...(target.apiKeyConfigured ? { scrub: { secret: target.apiKey } } : {}),
    };
  }

  function send(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: Route,
    destination: Destination,
    shape: RefusalShape,
    trace: Trace,
    leaseId: string,
  ): void {
    if (gone(res, trace)) return;
    forward(
      req,
      res,
      route,
      destination,
      trace,
      (ending) =>
        ending.outcome === "forwarded"
          ? trace.answered(ending, leaseId)
          : trace.end(ending, leaseId),
      (refusal) => refuse(res, shape, refusal, trace, leaseId),
    );
  }

  function forward(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: Route,
    destination: Destination,
    trace: Trace,
    done: (ending: Ending) => void,
    refuseLocally: (refusal: Refusal) => void,
  ): void {
    const { options } = destination;
    let ended: "client" | "upstream" | undefined;
    // A held `/compat` error answer: its upstream's close settles it.
    let holding = false;
    // Each body passes one counting link; every link below is torn down with
    // the request, whichever side ends it.
    const countIn = byteCounter((n) => (trace.requestBytes += n));
    const countOut = byteCounter((n) => (trace.responseBytes += n));

    const upstreamReq = (destination.secure ? https : http).request({
      ...options,
      method: req.method,
      path: route.path,
      headers: {
        ...forwardable(req.headers, [
          "host",
          "authorization",
          "x-api-key",
          ...destination.replaced,
        ]),
        host: destination.host,
        ...destination.credentialHeaders,
      },
    });

    // Construction can throw before there is an upload lifetime to wait for.
    const uploaded = trace.waitForUpload();

    /** The upstream failed after headers: the engine sees a truncated stream. */
    const failAfterHeaders = (err?: unknown): void => {
      if (ended || trace.ended) return;
      ended = "upstream";
      stats.upstreamErrors += 1;
      countIn.destroy();
      countOut.destroy();
      res.destroy();
      const code = errorCode(err);
      done({
        text: `upstream error after headers (${code})`,
        outcome: "failed",
        status: sentStatus(res),
        reason: CODE_RE.test(code) ? code : "upstream-truncated",
      });
    };

    upstreamReq.on("response", (upstreamRes) => {
      if (ended || trace.ended || res.destroyed) {
        ended = "client";
        upstreamRes.destroy();
        cancel();
        clientClosed(res, trace);
        return;
      }
      // An abort surfaces as `close` before `complete`; the error adds nothing.
      upstreamRes.on("error", () => {});
      const status = upstreamRes.statusCode ?? 502;
      const { scrub } = destination;
      const collect = scrub !== undefined && (status < 200 || status > 299);
      if (!collect)
        upstreamRes.on("close", () => {
          if (!upstreamRes.complete) failAfterHeaders();
        });
      stats.forwarded += 1;
      const { onResponse } = destination;
      if (onResponse)
        contained("response bookkeeping", () =>
          onResponse(status, upstreamRes.rawHeaders),
        );
      if (collect) return collectError(upstreamRes, status, scrub.secret);
      const headers = forwardableRaw(upstreamRes.rawHeaders, ["set-cookie"]);
      res.writeHead(
        status,
        scrub
          ? keepHeaders(headers, (_, value) => !value.includes(scrub.secret))
          : headers,
      );
      trace.status = status;
      res.on("finish", () =>
        done({ text: String(status), outcome: "forwarded", status }),
      );
      countOut.on("error", (err) => failAfterHeaders(err));
      upstreamRes.pipe(countOut).pipe(res);
    });

    /**
     * D9: a `/compat` error answer, held back until its body is whole and
     * scrubbed, or withheld for the notice. Every exit clears the timer;
     * a breach destroys the upstream, never drains it; a client gone meanwhile
     * gets nothing, and its own close listeners record it.
     */
    const collectError = (
      upstreamRes: http.IncomingMessage,
      status: number,
      secret: string,
    ): void => {
      holding = true;
      trace.status = status;
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      let cancelTimer: (() => void) | undefined;
      const clientGone = (): boolean =>
        ended === "client" || trace.ended || res.destroyed;
      const answer = (
        body: Buffer,
        rawHeaders: string[],
        credentialEcho = false,
      ): void => {
        res.on("finish", () =>
          done({
            text: credentialEcho
              ? `${status} ${CREDENTIAL_ECHO}`
              : String(status),
            outcome: "forwarded",
            status,
            ...(credentialEcho ? { reason: CREDENTIAL_ECHO } : {}),
          }),
        );
        trace.responseBytes += body.length;
        res.writeHead(status, [
          ...rawHeaders,
          "content-length",
          String(body.length),
        ]);
        res.end(body);
      };
      const settle = (how: "scrubbed" | "withheld" | "dropped"): void => {
        if (settled) return;
        settled = true;
        cancelTimer?.();
        cancelTimer = undefined;
        upstreamRes.off("data", onData);
        const body = how === "scrubbed" ? Buffer.concat(chunks) : undefined;
        chunks.length = 0;
        // Before the destroy: its close must not answer a second time.
        if (how !== "scrubbed") upstreamRes.destroy();
        if (how === "dropped" || clientGone()) return;
        if (body) {
          const matcher = credentialMatcher(credentialForms(secret));
          const scrubbed = matcher.scrub(body, COMPAT_ERROR_BODY_MAX);
          if ("body" in scrubbed)
            return answer(
              scrubbed.body,
              keepHeaders(
                forwardableRaw(upstreamRes.rawHeaders, [
                  "set-cookie",
                  "content-length",
                  "content-encoding",
                ]),
                (name, value) => !matcher.holds(name) && !matcher.holds(value),
              ),
            );
        }
        answer(
          Buffer.from(compatErrorNotice(status)),
          ["content-type", "application/json"],
          body !== undefined,
        );
      };
      const onData = (chunk: Buffer): void => {
        size += chunk.length;
        if (size > COMPAT_ERROR_BODY_MAX) return settle("withheld");
        chunks.push(chunk);
      };
      const encoding = String(
        upstreamRes.headers["content-encoding"] ?? "identity",
      )
        .trim()
        .toLowerCase();
      const declared = Number(upstreamRes.headers["content-length"] ?? 0);
      if (
        (encoding !== "identity" && encoding !== "") ||
        declared > COMPAT_ERROR_BODY_MAX
      )
        return settle("withheld");
      cancelTimer = (deps.setTimer ?? defaultTimer)(
        COMPAT_ERROR_BODY_DEADLINE_MS,
        () => settle("withheld"),
      );
      upstreamRes.on("data", onData);
      upstreamRes.once("end", () => settle("scrubbed"));
      upstreamRes.once("close", () => {
        if (settled) return;
        // A client that closed cancelled the upstream; otherwise the peer
        // died mid-body, and its status still reaches the client.
        settle(clientGone() ? "dropped" : "withheld");
      });
    };

    // Node can detach an early finished response before the incomplete
    // IncomingMessage gets a close event. Its socket still owns that upload.
    const uploadClosed = (): void => {
      if (!upstreamReq.writableFinished && !trace.ended) {
        cancel();
        clientClosed(res, trace);
      }
    };
    req.socket.once("close", uploadClosed);
    upstreamReq.once("finish", () => {
      req.socket.off("close", uploadClosed);
      uploaded();
    });
    upstreamReq.once("close", () => {
      req.socket.off("close", uploadClosed);
      // A peer that stops reading before upload finish cannot receive more
      // bytes. Settle this failed lifetime even if its answer already finished.
      if (!upstreamReq.writableFinished && !ended && !trace.ended)
        failAfterHeaders();
    });
    upstreamReq.on("error", (err) => {
      if (ended || trace.ended || holding) return;
      if (res.headersSent) return failAfterHeaders(err);
      ended = "upstream";
      stats.upstreamErrors += 1;
      req.unpipe(countIn);
      countIn.destroy();
      uploaded();
      refuseLocally({
        case: "unreachable",
        upstream: destination.label,
        reason: errorCode(err),
      });
    });

    // A client that closes before its answer ended (an engine may stop
    // reading early): the request's own close listener records it failed;
    // here every link toward and from the upstream is cancelled, and no
    // upstream error is logged.
    const cancel = (): void => {
      upstreamReq.destroy();
      countIn.destroy();
      countOut.destroy();
    };
    res.on("close", () => {
      setTimeout(() => {
        if (ended || res.writableFinished) return;
        ended = "client";
        cancel();
      }, 10);
    });
    res.on("error", cancel);
    req.on("error", () => {
      cancel();
      clientClosed(res, trace);
    });
    req.on("close", () => {
      if (!req.complete) {
        cancel();
        clientClosed(res, trace);
      }
    });
    countIn.on("error", () => upstreamReq.destroy());
    req.pipe(countIn).pipe(upstreamReq);
  }

  return {
    handleRequest(req, res, admitted) {
      if (!admitted) noteClient(req.headers);
      const route = routeFor(req.url ?? "");
      const trace = startTrace(req, route, admitted);
      // The request's end belongs to this trace from admission on: a client
      // that closes during any wait is recorded at once, and whatever settles
      // later finds it ended. An answer handed over in full is not a close.
      res.once("close", () => {
        setTimeout(() => {
          if (trace.ended) return;
          // Its finish handler owns a completed answer, including one still
          // waiting for upload completion. Close must not publish it early.
          if (!res.writableFinished) clientClosed(res, trace);
        }, 10);
      });
      handle(req, res, route, trace).catch((err: unknown) => {
        if (gone(res, trace)) return;
        const sent = res.headersSent;
        const ending: Ending = {
          text: `internal error (${errorCode(err)})`,
          outcome: "failed",
          status: sent ? sentStatus(res) : 500,
          reason: "internal-error",
        };
        if (sent) {
          trace.end(ending);
          res.destroy();
        } else {
          trace.status = 500;
          res.once("finish", () => trace.answered(ending));
          res.writeHead(500).end();
        }
      });
    },

    // WebSocket is refused without contacting upstream: engines use SSE.
    handleUpgrade(req, socket) {
      noteClient(req.headers);
      const route = routeFor(req.url ?? "");
      const trace = startTrace(req, route, undefined);
      stats.refused += 1;
      const refusal: Refusal = { case: "websocket" };
      const { status, body } = refusalResponse(refusal, shapeOf(route));
      socket.on("error", () => socket.destroy());
      trace.status = status;
      trace.responseBytes += Buffer.byteLength(body);
      socket.once("finish", () => trace.end(refusalEnding(refusal, status)));
      socket.once("close", () => {
        if (!socket.writableFinished)
          trace.end({
            text: "client closed",
            outcome: "failed",
            status: null,
            reason: "client-closed",
          });
      });
      socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
    },

    /**
     * A CONNECT on a client's model port, refused whatever its bearer: a
     * marked 403 (or the listener's 503) written raw, then the socket ends.
     * One line and, with `admitted`, one record, at `finish`, or at `close`
     * when the answer was not written in full. The route and the machine
     * kind come from the raw target before anything is cut for display: an
     * origin-form target on a token route shows its host and pathname and
     * is marked for a machine bearer; anything else shows host `""` and the
     * target without query, fragment or userinfo. Nothing is read from the
     * socket.
     */
    refuseConnect(req, socket, head, admitted, refusal) {
      const url = req.url ?? "";
      const routed = url.startsWith("/") ? routeFor(url) : undefined;
      const route = isTokenRoute(routed) ? routed : undefined;
      const trace = startTrace(
        req,
        route,
        admitted,
        route ? undefined : shownConnectTarget(url),
      );
      trace.requestBytes = head.length;
      stats.refused += 1;
      const { status, body, ending } =
        refusal.case === "registry-unavailable"
          ? {
              status: 503,
              body: JSON.stringify({ error: "client registry unavailable" }),
              ending: {
                text: "refused registry-unavailable 503",
                outcome: "refused" as const,
                status: 503,
                reason: "registry-unavailable",
              },
            }
          : (() => {
              const answer = refusalResponse(refusal, "claude");
              return {
                ...answer,
                ending: refusalEnding(refusal, answer.status),
              };
            })();
      socket.on("error", () => socket.destroy());
      trace.status = status;
      trace.responseBytes += Buffer.byteLength(body);
      socket.once("finish", () => trace.end(ending));
      socket.once("close", () => {
        if (!socket.writableFinished)
          trace.end({
            text: "client closed",
            outcome: "failed",
            status: null,
            reason: "client-closed",
          });
      });
      socket.end(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
      );
    },

    /**
     * A client-port request the listener answers itself (`/mcp`, its own
     * refusals): one line and, with `admitted`, one record, written once
     * when the answer closes. Nothing is read from the request but its
     * method, path and credential class. Both byte counts are lengths only:
     * `requestBytes` from the request's `data` events, whoever reads them
     * (its `emit` is wrapped, so no listener changes how the handler reads),
     * `responseBytes` from the handler's `write` and `end`.
     *
     * An answer completed at `finish` is classed by its status: below 400
     * forwarded, 4xx refused, 5xx failed, each with a fixed reason. An
     * answer closed before completion, even after `end`, is failed, its
     * status null before headers: `aborted` when the handler destroyed it,
     * else `client-closed`. A completed gate's `refuse` wins over its status.
     */
    observeLocal(req, res, admitted, shownPath) {
      const trace = startTrace(req, undefined, admitted, shownPath);
      let refused: string | undefined;
      let destroyedHere = false;
      // A gate refuses before the body is read: what Node discards after
      // its answer is not the request's.
      countRead(req, (n) => {
        if (refused === undefined) trace.requestBytes += n;
      });
      countAnswer(res, (n) => (trace.responseBytes += n));
      const { destroy } = res;
      // The handler's own teardown while its client is still connected; a
      // destroy after the client went away is that client's close.
      res.destroy = ((...args: unknown[]) => {
        if (!req.socket.destroyed) destroyedHere = true;
        return Reflect.apply(destroy, res, args) as http.ServerResponse;
      }) as typeof res.destroy;
      const finish = (): void => {
        if (trace.ended) return;
        const status = res.headersSent ? res.statusCode : null;
        if (status !== null) trace.status = status;
        if (refused !== undefined)
          return trace.end({
            text: `refused ${refused} ${status ?? "-"}`,
            outcome: "refused",
            status,
            reason: refused,
          });
        if (status === null) return;
        trace.end(answerEnding(status));
      };
      res.once("finish", finish);
      // Allow an already-scheduled finish to run before the failure fallback.
      // Close alone never proves completion, regardless of the reply's status.
      res.once("close", () => {
        setTimeout(() => {
          if (trace.ended) return;
          const status = sentStatus(res);
          if (status !== null) trace.status = status;
          const reason = destroyedHere ? "aborted" : "client-closed";
          trace.end({
            text: reason === "aborted" ? "aborted" : "client closed",
            outcome: "failed",
            status,
            reason,
          });
        }, 10);
      });
      return {
        refuse(reason) {
          refused = reason;
        },
      };
    },

    /**
     * A git push connection the raw handler answers (`gitPushRoute.ts`):
     * classed as `observeLocal`'s answers are, its refusal's code winning,
     * and failed when it closed before whole. The line carries
     * `upstreamConnectMs`, -1 until an upstream connected, and the
     * credential class, `none` until one was chosen.
     */
    observeRaw(req, admitted, shownPath) {
      const trace = startTrace(req, undefined, admitted, shownPath);
      let connectMs = -1;
      let credential = "none";
      const extra = () => {
        trace.lineExtra = ` upstreamConnectMs=${connectMs} credential=${credential}`;
      };
      extra();
      let refused: string | undefined;
      let status: number | null = null;
      return {
        status(code) {
          status = code;
          trace.status = code;
        },
        refuse(reason) {
          refused = reason;
        },
        countRequest(bytes) {
          trace.requestBytes += bytes;
        },
        countResponse(bytes) {
          trace.responseBytes += bytes;
        },
        upstreamConnectMs(ms) {
          connectMs = ms;
          extra();
        },
        credential(kind) {
          credential = kind;
          extra();
        },
        complete() {
          if (refused === undefined)
            return trace.end(answerEnding(status ?? 500));
          trace.end({
            text: `refused ${refused} ${status ?? "-"}`,
            outcome: "refused",
            status,
            reason: refused,
          });
        },
        failed(reason) {
          trace.end({
            text: reason === "client-closed" ? "client closed" : reason,
            outcome: "failed",
            status,
            reason,
          });
        },
      };
    },
  };
}

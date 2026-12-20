/**
 * The edge's tool host (Task-1397): lists the registered tools and runs one
 * call for one client. MCP (`mcp.ts`) is one adapter over it; gateway client
 * 1.x's `tools.*` (`gateway/clientListener.ts`, Task-1398) is the other.
 *
 * A client connection never runs a write in one call (Task-1463 P6a):
 * `callForClient`, which only `clientListener.ts` uses, refuses a write tool
 * with `TWO_PHASE_ONLY` before any credential read, and the write tools run
 * there as `prepare` and `apply` (`twoPhase.ts`; Atlassian's writes and,
 * Task-1576, Google's Gmail archive, each phase with its integration's
 * credential). `/mcp` has its own entry,
 * `mcpCall`, which runs a write in one call. No request argument chooses the
 * path. `prepare` and `apply` never throw;
 * their log lines carry the registry's tool name, never request content.
 *
 * `call` never throws and settles by its deadline (the tool's own, else the
 * host's, 30 s by default) or the caller's abort, whatever an await inside the
 * tool ignores. It answers the tool's JSON or a fixed failure: only
 * `ToolError` text passes, every other error's message is dropped unread and
 * unlogged. A write tool's timeout, cancel, failure and oversized result say
 * that changes may have been applied (Task-1463); a read tool's texts stay as
 * they were.
 *
 * A file-capable tool (Task-1441 P7a, `file` on its descriptor) runs only
 * through `run`'s file path, for a caller with `onSettled`. On `/mcp`
 * (Task-1441 P7b) it runs only when it declares `file.mcp`, and that spec,
 * not `file`, sets its limit, cap and reservation; its answer's JSON is the
 * descriptor's `/mcp` projection. A call holds the
 * edge's one file permit (`FileBudget`) from before the credential read
 * until both its execution and its answer's output have settled, never on a
 * timer; a second call meanwhile answers `FILE_BUSY` and sends nothing. The
 * answer carries the bytes with their size and SHA-256.
 *
 * A client-mode upload (Task-1441 P8a) shares that permit: the upload store
 * (`uploads.ts`) reserves from the same `FileBudget`, so a download and an
 * upload never overlap and the second answers the transfer-neutral busy text.
 * `prepare` takes the declared sources only as a host option, and `apply`
 * consumes the connection's sealed upload synchronously before its timer is
 * armed, which then runs to the upload deadline.
 *
 * The user's tool exposure policy (Task-1551) reaches the host only as the
 * caller's `exposed` predicate, for the caller's channel. The listings drop
 * what it turns off, and every entry (`call`, `callForClient`, `prepare`,
 * `apply`, `mcpCall`) refuses such a tool right after the registry lookup,
 * before arguments, file permits, uploads and any credential read, with
 * `PANDECK_TOOL_OFF` or `MCP_TOOL_OFF`, logged as `off`. An apply refused
 * so says `effects: "none"`. A `clientOnly` tool (Pandeck's card previews,
 * not an agent tool) is outside the policy: the client link always lists and
 * runs it, whatever `exposed` says, and `clientOnlyNames` keeps it off the
 * policy's catalog. An `mcpOnly` tool (Task-1551 B1, the `/mcp` form of a
 * tool Pandeck hosts itself) is the reverse: the client link neither lists
 * it nor knows its name, whatever `exposed` says, so `call`,
 * `callForClient`, `prepare` and `apply` answer "No such tool." before the
 * policy, the phase rule and any credential read.
 */
import { createHash } from "node:crypto";
import {
  CardResult,
  FileResult,
  ToolError,
  abortError,
  raceAbort,
  type AtlassianToolDescriptor,
  type FileSpec,
  type GoogleToolDescriptor,
  type ObjectSchema,
  type ToolContext,
  type ToolDescriptor,
  type TwoPhaseTool,
} from "./descriptor.ts";
import { githubAccessOf } from "./github.ts";
import { googleExpiryText, type GoogleAccessView } from "./google.ts";
import {
  atlassianCredentialFor,
  googleCredentialFor,
  slackCredentialFor,
  type CredentialSource,
} from "./toolCredential.ts";
import { checkArguments } from "./schema.ts";
import {
  uploadApplyDeadlineMs,
  type AttachedUpload,
  type UploadEntry,
  type UploadScope,
} from "./uploads.ts";
import {
  ITEMS_INVALID,
  PREPARE_DEADLINE_MS,
  TWO_PHASE_ONLY,
  applyAnswerWithinCap,
  createWriteLedger,
  prepareAnswerWithinCap,
  type ApplyAnswer,
  type ApplyRequest,
  type PrepareAnswer,
} from "./twoPhase.ts";

import { createJiraApi } from "./jiraApi.ts";
import { createSlackWatchApi } from "./slackWatchApi.ts";
import { createKeyedApi } from "./keyedApi.ts";
import { createTempoApi } from "./tempoApi.ts";

const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_MAX_RESULT_CHARS = 60_000;
// Match the app-tool capture cap without importing app MCP runtime into the edge.
const TOOL_CARD_PAYLOAD_MAX_BYTES = 262_144;

export interface ToolCaller extends CredentialSource {
  /** The calling client, from the registry; only logged. */
  clientId: string;
  /**
   * Whether the user's tool exposure policy (Task-1551) offers `name` on
   * this caller's channel; the gateway supplies it and the host refuses an
   * unexposed tool before any credential read.
   */
  exposed(name: string): boolean;
  /** Aborts when the caller goes away. */
  signal?: AbortSignal;
  /** Passed by the client listener only after version gating. */
  cardPayload?: true;
  /**
   * Registers `fn` to run once this call's answer has left the edge or can
   * no longer be written (Task-1441 P7a, H1): the connection's
   * `MethodContext.onSettled`. A file-capable tool runs only for a caller
   * that has it.
   */
  onSettled?: (fn: () => void) => void;
}

export type ToolFailureCode =
  | "unknown_tool"
  | "invalid_params"
  | "tool_error"
  | "result_too_large"
  | "timeout"
  | "cancelled"
  | "failed";

/** A file answer's file: what the wire's JSON names, and the bytes. */
interface AnswerFile {
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  bytes: Uint8Array;
}

/** A `/mcp` file answer's file: also its part's resource URI (P7b). */
interface McpAnswerFile extends AnswerFile {
  uri: string;
}

type ToolAnswer<F extends AnswerFile = AnswerFile> =
  | { ok: true; text: string; file?: F; cardPayload?: string }
  | { ok: false; code: ToolFailureCode; message: string };

/** Which entry runs a call: `/mcp`'s, or a client connection's (v09 U1). */
type Route = "mcp" | "client";

/** A tool that runs in two phases on a client connection, per integration. */
type TwoPhaseDescriptor =
  | (AtlassianToolDescriptor & { phases: TwoPhaseTool })
  | (GoogleToolDescriptor & { phases: TwoPhaseTool<GoogleAccessView> });

/** One run's answer, with a `/mcp` file answer's URI beside it. */
interface Ran {
  answer: ToolAnswer;
  uri?: string;
  /** A published card's `journal`, logged after the outcome line. */
  note?: string;
}

interface ListedTool {
  name: string;
  description: string;
  inputSchema: ObjectSchema;
  effect: "read" | "write";
  actionKey: string;
  /** Run as `tools.prepare` and `tools.apply` on a client connection. */
  twoPhase?: true;
  /**
   * File-capable: its limit argument, default and cap (Task-1441 P7a); never
   * its `/mcp` form, which stays off the gateway client's wire.
   */
  file?: Pick<FileSpec, "limitParam" | "defaultBytes" | "maxBytes">;
}

/** A tool as `/mcp` lists it: a file tool with its `/mcp` texts (P7b). */
type McpListedTool = Pick<
  ListedTool,
  "name" | "description" | "inputSchema" | "effect"
>;

export interface ToolHost {
  slackWatch: ReturnType<typeof createSlackWatchApi>;
  /**
   * `keyed.api` (Task-1609): Context7 and Brave Search, fixed routes. Like
   * `tempo.api` and `jira.api` no tool, so outside the tool exposure policy
   * (Task-1551 D2): its caller carries only the service's key, no `exposed`.
   */
  keyedApi(
    request: import("./keyedApi.ts").KeyedApiRequest,
    caller: import("./keyedApi.ts").KeyedApiCaller,
  ): Promise<import("./keyedApi.ts").KeyedApiAnswer>;
  /** `tempo.api` (Task-1608): the fixed Tempo origin, allowlisted routes. */
  tempoApi(
    request: import("./tempoApi.ts").TempoApiRequest,
    caller: import("./tempoApi.ts").TempoApiCaller,
  ): Promise<import("./tempoApi.ts").TempoApiAnswer>;
  /**
   * `jira.api`, Pandeck's non-agent Jira reads: no tool, so outside the tool
   * exposure policy (Task-1551 D2). Its caller carries no `exposed`, and it
   * is always admitted.
   */
  jiraApi(
    request: import("./jiraApi.ts").JiraApiRequest,
    caller: Omit<ToolCaller, "exposed">,
  ): Promise<import("./jiraApi.ts").JiraApiAnswer>;
  /**
   * The gateway client's listing: every registered tool `exposed` offers,
   * and every `clientOnly` one whatever it says; never an `mcpOnly` one.
   */
  list(exposed: (name: string) => boolean): ListedTool[];
  /**
   * `/mcp`'s listing: the tools `mcpVisible` admits (P7b, v07 R2) and
   * `exposed` offers (Task-1551).
   */
  mcpList(exposed: (name: string) => boolean): McpListedTool[];
  /** The names `/mcp` admits, whatever any policy says. */
  mcpNames(): string[];
  /** The `clientOnly` names: outside the tool exposure policy (Task-1551). */
  clientOnlyNames(): string[];
  /**
   * `/mcp`'s one call, a write included (v09 U1). A file tool runs under its
   * `file.mcp` spec; one without it is "No such tool.".
   */
  mcpCall(
    name: string,
    args: unknown,
    caller: ToolCaller,
  ): Promise<ToolAnswer<McpAnswerFile>>;
  /**
   * The client route's unrestricted call, a write included: what
   * `callForClient` runs once it has refused writes, and the host tests' call.
   */
  call(name: string, args: unknown, caller: ToolCaller): Promise<ToolAnswer>;
  /** A client's `tools.call`: a write tool is refused, unread and unsent. */
  callForClient(
    name: string,
    args: unknown,
    caller: ToolCaller,
  ): Promise<ToolAnswer>;
  prepare(
    name: string,
    args: unknown,
    caller: ToolCaller,
    options?: PrepareOptions,
  ): Promise<PrepareAnswer>;
  apply(
    name: string,
    request: ApplyRequest,
    caller: ToolCaller,
    options?: ApplyOptions,
  ): Promise<ApplyAnswer>;
}

/** `prepare`'s host option: the upload sources a client declared (v09 P1(b)). */
interface PrepareOptions {
  uploads?: readonly UploadEntry[];
}

/**
 * `apply`'s host option: the connection's upload this apply names (v09
 * P1(c), v10 S1). It needs `caller.onSettled`, which carries the output hold.
 */
interface ApplyOptions {
  upload?: { id: string; scope: UploadScope };
}

export const NO_SUCH_TOOL = "No such tool.";
/** A tool the user turned off for the caller's channel (Task-1551). */
const PANDECK_TOOL_OFF =
  "This tool is turned off for Pandeck on the gateway page.";
const MCP_TOOL_OFF = "This tool is turned off for /mcp on the gateway page.";
const PREPARE_TIMEOUT =
  "Preparing the changes took too long; nothing was written. Send fewer items.";
const PREPARE_CANCELLED = "The call was cancelled; nothing was written.";
const prepareFailed = (tool: ToolDescriptor) =>
  `${tool.name} could not prepare the changes; nothing was written.`;

export interface ToolHostOptions {
  deadlineMs?: number;
  log?: (line: string) => void;
  /** The edge process's file budget; one per host unless given. */
  fileBudget?: FileBudget;
}

/** The edge's file memory: one live reservation at most (OD-7a1). */
const FILE_MEMORY_BUDGET = 210 * 1024 * 1024;
const FILE_RESERVE_OVERHEAD = 2 * 1024 * 1024;
/** How long after a timeout or cancel an unsettled file call is logged. */
const FILE_NOT_SETTLED_LOG_MS = 30_000;
/** Longest file name and MIME type a file answer carries (G4). */
const FILE_NAME_MAX_CHARS = 1024;
const FILE_MIME_MAX_CHARS = 1024;

/** Transfer-neutral: an upload holds the same permit (Task-1441 P8a, v10 S3). */
export const FILE_BUSY =
  "The gateway is already transferring a file; try again when it finishes. Nothing was downloaded.";
/** P7A-R2: a file call whose answer's departure nobody reports. */
const FILE_NEEDS_OUTPUT =
  "This tool can only be called over a gateway client connection.";
const fileTooLarge = (spec: FileSpec, limit: number) =>
  `The file is larger than the ${limit}-byte limit; nothing was saved. Raise ${spec.limitParam} (at most ${spec.maxBytes}) to fetch it.`;

/**
 * The edge process's file permit (Task-1441 P7a, G7): one reservation at a
 * time, never queued. `reserve` answers the release, callable once, or
 * nothing when a reservation is held or `bytes` does not fit.
 */
export interface FileBudget {
  reserve(bytes: number): (() => void) | undefined;
  /** Bytes reserved now; a counter, not memory. */
  readonly reserved: number;
}

export function createFileBudget(capacity = FILE_MEMORY_BUDGET): FileBudget {
  let reserved = 0;
  return {
    reserve(bytes) {
      if (reserved > 0 || bytes > capacity) return undefined;
      reserved = bytes;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reserved = 0;
      };
    },
    get reserved() {
      return reserved;
    },
  };
}

/** The local tools' `clamp`: non-finite → `fallback`, else truncated. */
function clampTrunc(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** A file call's effective limit E from its arguments (H3). */
export function effectiveFileLimit(
  spec: FileSpec,
  params: Record<string, unknown>,
): number {
  return Math.min(
    spec.maxBytes,
    clampTrunc(params[spec.limitParam], spec.defaultBytes, 1, spec.maxBytes),
  );
}

/**
 * Whether `/mcp` lists and runs `tool` (P7b, v07 R2): every tool without
 * `file`, and a file tool only with `file.mcp`; never a client-only tool.
 */
function mcpVisible(
  tool: Pick<ToolDescriptor, "file" | "clientOnly">,
): boolean {
  return !tool.clientOnly && (!tool.file || tool.file.mcp !== undefined);
}

/** The spec a file tool's call runs under on `route` (v09 U1). */
function specOn(spec: FileSpec, route: Route): FileSpec | undefined {
  if (route === "client") return spec;
  if (!spec.mcp) return undefined;
  return {
    limitParam: spec.limitParam,
    defaultBytes: spec.mcp.defaultBytes,
    maxBytes: spec.mcp.maxBytes,
  };
}

/** `schema` with its limit argument described as on `/mcp` (AC1). */
function withLimitDescription(
  schema: ObjectSchema,
  limitParam: string,
  description: string,
): ObjectSchema {
  const property = schema.properties[limitParam];
  if (!property) return schema;
  return {
    ...schema,
    properties: {
      ...schema.properties,
      [limitParam]: { ...property, description },
    },
  };
}

/** Refuses at construction a `file` the file path cannot run (J3). */
function checkFileSpec(tool: ToolDescriptor): void {
  const spec = tool.file;
  if (!spec) return;
  const fail = (why: string) => {
    throw new Error(`file tool ${tool.name}: ${why}`);
  };
  if (tool.effect !== "read") fail("a file tool is a read");
  if (tool.integration === "atlassian" && tool.phases)
    fail("a file tool has no phases");
  if (!Number.isSafeInteger(spec.maxBytes) || spec.maxBytes < 1)
    fail("maxBytes is a positive integer");
  if (
    !Number.isSafeInteger(spec.defaultBytes) ||
    spec.defaultBytes < 1 ||
    spec.defaultBytes > spec.maxBytes
  )
    fail("defaultBytes is within [1, maxBytes]");
  const limitParam = tool.inputSchema.properties[spec.limitParam];
  if (limitParam?.type !== "number" && limitParam?.type !== "integer")
    fail("limitParam names a number argument");
  const mcp = spec.mcp;
  if (!mcp) return;
  if (typeof mcp.description !== "string" || mcp.description === "")
    fail("mcp.description is a non-empty string");
  if (typeof mcp.limitDescription !== "string" || mcp.limitDescription === "")
    fail("mcp.limitDescription is a non-empty string");
  if (
    !Number.isSafeInteger(mcp.maxBytes) ||
    mcp.maxBytes < 1 ||
    mcp.maxBytes > spec.maxBytes
  )
    fail("mcp.maxBytes is within [1, maxBytes]");
  if (
    !Number.isSafeInteger(mcp.defaultBytes) ||
    mcp.defaultBytes < 1 ||
    mcp.defaultBytes > mcp.maxBytes
  )
    fail("mcp.defaultBytes is within [1, mcp.maxBytes]");
  if (typeof mcp.project !== "function" || typeof mcp.uri !== "function")
    fail("mcp has project and uri");
}

/**
 * Refuses at construction an `mcpOnly` tool the client link would otherwise
 * need: one also `clientOnly`, file-capable or two-phase.
 */
function checkMcpOnly(tool: ToolDescriptor): void {
  if (!tool.mcpOnly) return;
  const fail = (why: string) => {
    throw new Error(`mcp-only tool ${tool.name}: ${why}`);
  };
  if (tool.clientOnly) fail("an mcp-only tool is not client-only");
  if (tool.file) fail("an mcp-only tool has no file");
  if ("phases" in tool && tool.phases) fail("an mcp-only tool has no phases");
}

/** The deadline one call of `tool` runs under. */
export function effectiveDeadlineMs(
  tool: Pick<ToolDescriptor, "deadlineMs">,
  hostDeadlineMs?: number,
): number {
  return tool.deadlineMs ?? hostDeadlineMs ?? DEFAULT_DEADLINE_MS;
}

/** The longest deadline any call of these tools can run under. */
export function longestDeadlineMs(
  tools: readonly Pick<ToolDescriptor, "deadlineMs">[],
  hostDeadlineMs?: number,
): number {
  return Math.max(
    hostDeadlineMs ?? DEFAULT_DEADLINE_MS,
    ...tools.map((tool) => effectiveDeadlineMs(tool, hostDeadlineMs)),
  );
}

/**
 * The longest deadline a `/mcp` call can run under: over the tools `/mcp`
 * lists (P7b, v09 U2), so a file tool counts only with `file.mcp`.
 */
export function mcpDeadlineMs(
  tools: readonly Pick<ToolDescriptor, "deadlineMs" | "file">[],
  hostDeadlineMs?: number,
): number {
  return longestDeadlineMs(tools.filter(mcpVisible), hostDeadlineMs);
}

/** A failure's fixed text, by the tool's effect. */
function failureText(
  tool: ToolDescriptor,
  code: "timeout" | "cancelled" | "failed" | "result_too_large",
): string {
  if (tool.effect === "write")
    switch (code) {
      case "timeout":
        return "The tool timed out; some changes may have been applied, so check before retrying.";
      case "cancelled":
        return "The call was cancelled; some changes may have been applied, so check before retrying.";
      case "failed":
        return `${tool.name} failed; some changes may have been applied, so check before retrying.`;
      case "result_too_large":
        return "The tool's result is too large; the changes may have been applied, so check before retrying.";
    }
  switch (code) {
    case "timeout":
      return "The tool timed out.";
    case "cancelled":
      return "The call was cancelled.";
    case "failed":
      return `${tool.name} failed.`;
    case "result_too_large":
      return "The tool's result is too large.";
  }
}

export function createToolHost(
  tools: readonly ToolDescriptor[],
  options: ToolHostOptions = {},
): ToolHost {
  const log = options.log ?? ((line: string) => console.log(`[tools] ${line}`));
  for (const tool of tools) {
    checkFileSpec(tool);
    checkMcpOnly(tool);
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  /**
   * The client link's lookup: an `mcpOnly` tool is unknown there, before
   * the policy, the phase rule and any credential read.
   */
  const clientTool = (name: string): ToolDescriptor | undefined => {
    const tool = byName.get(name);
    return tool?.mcpOnly ? undefined : tool;
  };
  const fileBudget = options.fileBudget ?? createFileBudget();

  /**
   * One call on `route` (v09 U1). On `/mcp` a file tool without `file.mcp`
   * is unknown, before its reservation and any vault read; with it, the
   * `/mcp` spec sets E, the reservation and the over-limit text.
   */
  const run = async (
    tool: ToolDescriptor,
    args: unknown,
    caller: ToolCaller,
    route: Route,
  ): Promise<Ran> => {
    const spec = tool.file ? specOn(tool.file, route) : undefined;
    if ((route === "mcp" && !mcpVisible(tool)) || (tool.file && !spec))
      return {
        answer: { ok: false, code: "unknown_tool", message: NO_SUCH_TOOL },
      };
    const checked = checkArguments(tool.inputSchema, args);
    if (!checked.ok)
      return {
        answer: {
          ok: false,
          code: "invalid_params",
          message: checked.message,
        },
      };
    let file: FilePermit | undefined;
    if (spec) {
      // P7A-R2: without the output seam the permit could never be released.
      if (!caller.onSettled)
        return {
          answer: { ok: false, code: "failed", message: FILE_NEEDS_OUTPUT },
        };
      const limit = effectiveFileLimit(spec, checked.params);
      // Before the credential read, so before any upstream request.
      const release = fileBudget.reserve(2 * limit + FILE_RESERVE_OVERHEAD);
      if (!release)
        return {
          answer: { ok: false, code: "tool_error", message: FILE_BUSY },
        };
      file = filePermit(tool, caller, spec, route, limit, release);
    }
    const cardPayload = route === "client" && caller.cardPayload === true;
    const ran = await runCall(tool, checked.params, caller, file, cardPayload);
    file?.answered(ran.answer);
    return ran;
  };

  /**
   * A file call's permit and its two holds (H1): released exactly once, when
   * the execution and the answer's output have both settled.
   */
  interface FilePermit {
    /** The spec in effect on the call's route (v09 U1). */
    spec: FileSpec;
    route: Route;
    limit: number;
    /** The tool's own execution promise: the execution hold. */
    executing(pending: Promise<unknown>): void;
    answered(answer: ToolAnswer): void;
  }

  const filePermit = (
    tool: ToolDescriptor,
    caller: ToolCaller,
    spec: FileSpec,
    route: Route,
    limit: number,
    release: () => void,
  ): FilePermit => {
    let execution = false;
    let output = false;
    let stuck: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      if (!execution || !output) return;
      clearTimeout(stuck);
      release();
    };
    caller.onSettled!(() => {
      output = true;
      settle();
    });
    return {
      spec,
      route,
      limit,
      executing(pending) {
        const done = () => {
          execution = true;
          settle();
        };
        pending.then(done, done);
      },
      answered(answer) {
        if (execution || answer.ok) return;
        if (answer.code !== "timeout" && answer.code !== "cancelled") return;
        stuck = setTimeout(() => {
          if (!execution)
            log(
              `file call not settled after abort: ${tool.name} client ${caller.clientId}`,
            );
        }, FILE_NOT_SETTLED_LOG_MS);
        stuck.unref?.();
      },
    };
  };

  /**
   * A result's answer: plain JSON, opt-in card data or a file. On `/mcp`
   * a file answer's JSON is the descriptor's projection, and its URI is
   * returned beside it (P7b, v02 Z4).
   */
  const answerOf = (
    tool: ToolDescriptor,
    result: unknown,
    file: FilePermit | undefined,
    withCard: boolean,
  ): Ran => {
    const maxChars = tool.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
    const tooLarge: Ran = {
      answer: {
        ok: false,
        code: "result_too_large",
        message: failureText(tool, "result_too_large"),
      },
    };
    if (result instanceof CardResult) {
      const text = JSON.stringify(result.json ?? null);
      if (text.length > maxChars) return tooLarge;
      if (!withCard) return { answer: { ok: true, text } };
      if (
        Buffer.byteLength(result.cardPayload, "utf8") >
        TOOL_CARD_PAYLOAD_MAX_BYTES
      )
        return tooLarge;
      return {
        answer: { ok: true, text, cardPayload: result.cardPayload },
        ...(result.journal === undefined ? {} : { note: result.journal }),
      };
    }
    if (!(result instanceof FileResult)) {
      const text = JSON.stringify(result ?? null);
      return text.length > maxChars ? tooLarge : { answer: { ok: true, text } };
    }
    const failed: Ran = {
      answer: {
        ok: false,
        code: "failed",
        message: failureText(tool, "failed"),
      },
    };
    // Only a descriptor that declares `file` may answer one (H3).
    if (!file || !tool.file) return failed;
    const { name, mimeType, bytes } = result.file;
    if (
      !(bytes instanceof Uint8Array) ||
      typeof name !== "string" ||
      name.length < 1 ||
      name.length > FILE_NAME_MAX_CHARS ||
      typeof mimeType !== "string" ||
      mimeType.length > FILE_MIME_MAX_CHARS
    )
      return failed;
    if (bytes.byteLength > file.limit)
      return {
        answer: {
          ok: false,
          code: "tool_error",
          message: fileTooLarge(file.spec, file.limit),
        },
      };
    const mcp = file.route === "mcp" ? tool.file.mcp : undefined;
    let json: unknown = result.json ?? null;
    let uri: string | undefined;
    if (mcp) {
      try {
        json = mcp.project(result.json);
        uri = mcp.uri(result.json);
      } catch {
        return failed;
      }
      if (typeof uri !== "string") return failed;
    }
    const text = JSON.stringify(json);
    if (text.length > maxChars) return tooLarge;
    return {
      answer: {
        ok: true,
        text,
        file: {
          name,
          mimeType,
          size: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes,
        },
      },
      ...(uri === undefined ? {} : { uri }),
    };
  };

  const runCall = async (
    tool: ToolDescriptor,
    params: Record<string, unknown>,
    caller: ToolCaller,
    file: FilePermit | undefined,
    cardPayload: boolean,
  ): Promise<Ran> => {
    const deadline = new AbortController();
    const deadlineMs = effectiveDeadlineMs(tool, options.deadlineMs);
    const deadlineAt = Date.now() + deadlineMs;
    const timer = setTimeout(() => deadline.abort(), deadlineMs);
    const signal = caller.signal
      ? AbortSignal.any([caller.signal, deadline.signal])
      : deadline.signal;
    // The spec in effect sets both (v09 U1), so the tool's text names its cap.
    const fileLimit: Pick<
      ToolContext<unknown>,
      "maxFileBytes" | "maxFileCap"
    > = file
      ? { maxFileBytes: file.limit, maxFileCap: file.spec.maxBytes }
      : {};
    const context = {
      signal,
      deadlineAt,
      ...fileLimit,
      ...(cardPayload ? { cardPayload: true as const } : {}),
    };
    try {
      const executing = Promise.resolve().then(() => {
        if (signal.aborted) throw abortError();
        // Narrowed per integration: each execute gets its own credential.
        switch (tool.integration) {
          case "atlassian":
            return tool.execute(params, {
              ...context,
              credential: () => atlassianCredentialFor(caller, signal),
            });
          case "slack":
            return tool.execute(params, {
              ...context,
              credential: () => slackCredentialFor(caller, signal),
            });
          case "github":
            return tool.execute(params, {
              ...context,
              github: githubAccessOf(caller, signal, (word) =>
                log(
                  `github route ${tool.name} client ${caller.clientId} ${word}`,
                ),
              ),
            });
          case "google":
            return tool.execute(params, {
              ...context,
              credential: googleViewFor(tool, caller, signal),
            });
          default: {
            const never: never = tool;
            return never;
          }
        }
      });
      // H1: the execution hold is the tool's own promise, not the race.
      file?.executing(executing);
      return answerOf(
        tool,
        await raceAbort(executing, signal),
        file,
        cardPayload,
      );
    } catch (err) {
      // By which signal aborted, never by error text.
      if (deadline.signal.aborted)
        return {
          answer: {
            ok: false,
            code: "timeout",
            message: failureText(tool, "timeout"),
          },
        };
      if (signal.aborted)
        return {
          answer: {
            ok: false,
            code: "cancelled",
            message: failureText(tool, "cancelled"),
          },
        };
      if (err instanceof ToolError)
        return {
          answer: { ok: false, code: "tool_error", message: err.message },
        };
      return {
        answer: {
          ok: false,
          code: "failed",
          message: failureText(tool, "failed"),
        },
      };
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * A Google call's credential: the view, logged once it decodes and before
   * any Google request. The expiry is the vault's refresh evidence, never a
   * secret.
   */
  const googleViewFor =
    (
      tool: GoogleToolDescriptor,
      caller: ToolCaller,
      signal: AbortSignal,
    ): (() => Promise<GoogleAccessView>) =>
    async () => {
      const view = await googleCredentialFor(caller, signal);
      log(
        `google view ${tool.name} client ${caller.clientId} expires ${googleExpiryText(view.expiresAt)}`,
      );
      return view;
    };

  /** The two-phase tool named `name`, from the registry. */
  const twoPhaseTool = (name: string): TwoPhaseDescriptor | undefined => {
    const tool = clientTool(name);
    return (tool?.integration === "atlassian" ||
      tool?.integration === "google") &&
      tool.phases
      ? (tool as TwoPhaseDescriptor)
      : undefined;
  };

  const runPrepare = async (
    tool: TwoPhaseDescriptor,
    args: unknown,
    caller: ToolCaller,
    uploads: readonly UploadEntry[] | undefined,
  ): Promise<PrepareAnswer> => {
    const checked = checkArguments(tool.inputSchema, args);
    if (!checked.ok)
      return { ok: false, code: "invalid_params", message: checked.message };
    const deadline = new AbortController();
    const deadlineAt = Date.now() + PREPARE_DEADLINE_MS;
    const timer = setTimeout(() => deadline.abort(), PREPARE_DEADLINE_MS);
    const signal = caller.signal
      ? AbortSignal.any([caller.signal, deadline.signal])
      : deadline.signal;
    try {
      const proposal = await raceAbort(
        Promise.resolve().then(() => {
          if (signal.aborted) throw abortError();
          const context = {
            signal,
            deadlineAt,
            ...(uploads
              ? {
                  uploads: new Map(
                    uploads.map((entry) => [entry.stagedAttachmentId, entry]),
                  ),
                }
              : {}),
          };
          return tool.integration === "google"
            ? tool.phases.prepare(checked.params, {
                ...context,
                credential: googleViewFor(tool, caller, signal),
              })
            : tool.phases.prepare(checked.params, {
                ...context,
                credential: () => atlassianCredentialFor(caller, signal),
              });
        }),
        signal,
      );
      return prepareAnswerWithinCap({ ok: true, ...proposal });
    } catch (err) {
      if (deadline.signal.aborted)
        return { ok: false, code: "timeout", message: PREPARE_TIMEOUT };
      if (signal.aborted)
        return { ok: false, code: "cancelled", message: PREPARE_CANCELLED };
      if (err instanceof ToolError)
        return { ok: false, code: err.code, message: err.message };
      return { ok: false, code: "failed", message: prepareFailed(tool) };
    } finally {
      clearTimeout(timer);
    }
  };

  const runApply = async (
    tool: TwoPhaseDescriptor,
    request: ApplyRequest,
    caller: ToolCaller,
    upload?: AttachedUpload,
  ): Promise<ApplyAnswer> => {
    // The request signal is the deadline's alone; the caller's only stops.
    const ledger = createWriteLedger();
    const deadline = new AbortController();
    // An upload's deadline grows with its bytes (v08 N1), fixed here, at
    // admission, before the timer is armed.
    const baseMs = effectiveDeadlineMs(tool, options.deadlineMs);
    const deadlineMs = upload
      ? uploadApplyDeadlineMs(upload.work, baseMs)
      : baseMs;
    const deadlineAt = Date.now() + deadlineMs;
    const timer = setTimeout(() => deadline.abort(), deadlineMs);
    const { signal } = deadline;
    try {
      const executing = Promise.resolve().then(() => {
        if (signal.aborted) throw abortError();
        const context = {
          signal,
          deadlineAt,
          cancel: caller.signal ?? new AbortController().signal,
          ledger,
          ...(upload ? { upload } : {}),
        };
        return tool.integration === "google"
          ? tool.phases.apply(request, {
              ...context,
              credential: googleViewFor(tool, caller, signal),
            })
          : tool.phases.apply(request, {
              ...context,
              credential: () => atlassianCredentialFor(caller, signal),
            });
      });
      // The execution hold: the tool's own promise, not the race below,
      // which a deadline settles while a request may still be running.
      if (upload) {
        const settled = () => upload.executionSettled();
        executing.then(settled, settled);
      }
      return await raceAbort(executing, signal);
    } catch (err) {
      // Whatever ended the call, the ledger says what may have been written
      // and, once the apply began, what the working copy shows (AC14).
      if (signal.aborted)
        return ledger.failed({
          ok: false,
          code: "timeout",
          message: failureText(tool, "timeout"),
        });
      if (err instanceof ToolError)
        return ledger.failed({
          ok: false,
          code: err.code,
          message: err.message,
        });
      return ledger.failed({
        ok: false,
        code: "failed",
        message: failureText(tool, "failed"),
      });
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * v09 P1(c) steps 2-3, synchronous: no await may come between this and
   * `runApply` arming its timer. Without the output seam nothing could
   * release the upload, so it is refused unconsumed (P4); otherwise the
   * scope's `consume` attaches it or discards it, and its output hold is
   * registered at once either way.
   */
  const consumeUpload = (
    applyOptions: ApplyOptions | undefined,
    request: ApplyRequest,
    caller: ToolCaller,
  ): { upload?: AttachedUpload } | { refused: ApplyAnswer } => {
    const named = applyOptions?.upload;
    if (!named) return {};
    const refused = (message: string) => ({
      refused: {
        ok: false as const,
        code: "invalid_params" as const,
        message,
        effects: "none" as const,
      },
    });
    if (!caller.onSettled) return refused(ITEMS_INVALID);
    const consumed = named.scope.consume(named.id, request.items);
    caller.onSettled(consumed.outputSettled);
    return consumed.ok
      ? { upload: consumed.upload }
      : refused(consumed.message);
  };

  const logged = (
    name: string | undefined,
    phase: string,
    caller: ToolCaller,
    started: number,
    answer: { ok: boolean; code?: string },
  ) =>
    log(
      `tool ${name ?? "(unknown)"}${phase} client ${caller.clientId} ${answer.ok ? "ok" : answer.code} ${Date.now() - started}ms`,
    );

  /**
   * The policy's refusal on `route` (Task-1551): a fixed text, built and
   * logged here, never by the gateway; nothing was read or sent.
   */
  const offAnswer = (route: Route) => ({
    ok: false as const,
    code: "tool_error" as const,
    message: route === "mcp" ? MCP_TOOL_OFF : PANDECK_TOOL_OFF,
  });
  const loggedOff = (
    tool: ToolDescriptor,
    phase: string,
    caller: ToolCaller,
    started: number,
  ) => logged(tool.name, phase, caller, started, { ok: false, code: "off" });

  /** Whether the caller's policy turns `tool` off; never a client-only one. */
  const off = (tool: ToolDescriptor, caller: ToolCaller): boolean =>
    !tool.clientOnly && !caller.exposed(tool.name);

  /** One call on `route`, logged; never throws. */
  const callOn = async (
    name: string,
    args: unknown,
    caller: ToolCaller,
    route: Route,
  ): Promise<Ran> => {
    const started = Date.now();
    const tool = route === "client" ? clientTool(name) : byName.get(name);
    // On `/mcp` a file tool without `file.mcp` stays unknown (`run`).
    if (tool && (route === "client" || mcpVisible(tool)) && off(tool, caller)) {
      loggedOff(tool, "", caller, started);
      return { answer: offAnswer(route) };
    }
    const ran: Ran = tool
      ? await run(tool, args, caller, route).catch((): Ran => ({
          answer: {
            ok: false,
            code: "failed",
            message: failureText(tool, "failed"),
          },
        }))
      : { answer: { ok: false, code: "unknown_tool", message: NO_SUCH_TOOL } };
    // The tool name only from the registry: a request's string is not logged.
    logged(tool?.name, "", caller, started, ran.answer);
    if (ran.note !== undefined) log(ran.note);
    return ran;
  };

  const call: ToolHost["call"] = async (name, args, caller) =>
    (await callOn(name, args, caller, "client")).answer;

  // `/mcp`'s listing, fixed at construction: the descriptors never change.
  const mcpListed = tools.filter(mcpVisible).map((tool) => {
    const mcp = tool.file?.mcp;
    return {
      name: tool.name,
      description: mcp ? mcp.description : tool.description,
      inputSchema:
        tool.file && mcp
          ? withLimitDescription(
              tool.inputSchema,
              tool.file.limitParam,
              mcp.limitDescription,
            )
          : tool.inputSchema,
      effect: tool.effect,
    };
  });

  return {
    jiraApi: createJiraApi(log),
    slackWatch: createSlackWatchApi(log),
    keyedApi: createKeyedApi(log),
    tempoApi: createTempoApi(log),
    list: (exposed) =>
      tools
        .filter(
          (tool) => !tool.mcpOnly && (tool.clientOnly || exposed(tool.name)),
        )
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          effect: tool.effect,
          actionKey: tool.actionKey,
          ...((tool.integration === "atlassian" ||
            tool.integration === "google") &&
          tool.phases
            ? { twoPhase: true as const }
            : {}),
          ...(tool.file
            ? {
                file: {
                  limitParam: tool.file.limitParam,
                  defaultBytes: tool.file.defaultBytes,
                  maxBytes: tool.file.maxBytes,
                },
              }
            : {}),
        })),
    mcpList: (exposed) => mcpListed.filter((tool) => exposed(tool.name)),
    mcpNames: () => mcpListed.map((tool) => tool.name),
    clientOnlyNames: () =>
      tools.filter((tool) => tool.clientOnly).map((tool) => tool.name),
    async mcpCall(name, args, caller) {
      const { answer, uri } = await callOn(name, args, caller, "mcp");
      if (!answer.ok) return answer;
      if (!answer.file) return { ok: true, text: answer.text };
      // A file answer on this route always has its URI (`answerOf`).
      if (uri === undefined) {
        const tool = byName.get(name);
        return {
          ok: false,
          code: "failed",
          message: tool ? failureText(tool, "failed") : NO_SUCH_TOOL,
        };
      }
      return { ok: true, text: answer.text, file: { ...answer.file, uri } };
    },
    call,
    async callForClient(name, args, caller) {
      const tool = clientTool(name);
      // An off write is refused as off (`callOn`), before its phase rule.
      if (tool?.effect !== "write" || off(tool, caller))
        return call(name, args, caller);
      const answer: ToolAnswer = {
        ok: false,
        code: "invalid_params",
        message: TWO_PHASE_ONLY,
      };
      logged(tool.name, "", caller, Date.now(), answer);
      return answer;
    },
    async prepare(name, args, caller, prepareOptions) {
      const started = Date.now();
      const tool = twoPhaseTool(name);
      if (tool && off(tool, caller)) {
        loggedOff(tool, " prepare", caller, started);
        return offAnswer("client");
      }
      const answer: PrepareAnswer = tool
        ? await runPrepare(tool, args, caller, prepareOptions?.uploads).catch(
            (): PrepareAnswer => ({
              ok: false,
              code: "failed",
              message: prepareFailed(tool),
            }),
          )
        : { ok: false, code: "unknown_tool", message: NO_SUCH_TOOL };
      logged(tool?.name, " prepare", caller, started, answer);
      return answer;
    },
    async apply(name, request, caller, applyOptions) {
      const started = Date.now();
      // An unknown name never consumes the upload (v09 P1(c) step 1), nor
      // does an off one (Task-1551): nothing is read, consumed or sent.
      const tool = twoPhaseTool(name);
      if (tool && off(tool, caller)) {
        loggedOff(tool, " apply", caller, started);
        return { ...offAnswer("client"), effects: "none" };
      }
      const consumed = tool ? consumeUpload(applyOptions, request, caller) : {};
      const ran: ApplyAnswer = !tool
        ? {
            ok: false,
            code: "unknown_tool",
            message: NO_SUCH_TOOL,
            effects: "none",
          }
        : "refused" in consumed
          ? consumed.refused
          : await runApply(tool, request, caller, consumed.upload).catch(
              (): ApplyAnswer => ({
                ok: false,
                code: "failed",
                message: failureText(tool, "failed"),
                effects: "possible",
              }),
            );
      const answer = applyAnswerWithinCap(ran, () =>
        log(`tool ${tool?.name ?? "(unknown)"} apply result over its cap`),
      );
      logged(tool?.name, " apply", caller, started, answer);
      return answer;
    },
  };
}

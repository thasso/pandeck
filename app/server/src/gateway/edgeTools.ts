/**
 * What the edge takes from its tools (Task-1397, ADR-0005): the MCP handler
 * behind the `/mcp` gate, the tool host gateway client 1.x's `tools.*` call
 * (Task-1398; `tools.prepare` and `tools.apply` in 1.1, Task-1463 P6a;
 * file answers in 1.2, Task-1441 P7a; uploads in 1.3, Task-1441 P8a), and
 * the integrations' credential checks. The edge's entry
 * injects them (`gatewayTools/index.ts`); `gateway/` holds no tool code or
 * package. The gateway hands tools typed credential outcomes and never
 * builds a tool error; the user's tool exposure policy (Task-1551) reaches
 * the host only as the caller's `exposed` predicate. Types only
 * (`workerBoundary.test.ts`).
 */
import type http from "node:http";
import type {
  GmailWatchAnswer,
  GmailWatchRequest,
} from "../gmailWatchContract.ts";
import type {
  SlackWatchRequest,
  SlackWatchAnswer,
} from "../slackWatchContract.ts";

/** One vault read of a user's integration credential, for one call. */
export type CredentialOutcome =
  | { ok: true; credential: string }
  | { ok: false; absent: true }
  | { ok: false; rejected: true }
  | { ok: false; locked: true }
  | { ok: false; unavailable: true };

/** Which connection an `/mcp` upload belongs to (Task-1470 D3, D6). */
type TransferBinding =
  { path: "relay"; clientId: string } | { path: "direct"; grantId: string };

/** The gateway user and connection of an `/mcp` upload address. */
interface TransferOwner {
  userId: string;
  binding: TransferBinding;
}

/**
 * An admitted `/mcp` request's transfer identity (Task-1470 D4): `origin`
 * is where its addresses live: the relay's loopback origin from its
 * validated port header, or the page's public origin. A relay too old to
 * name its port leaves it out.
 */
interface TransferCaller extends TransferOwner {
  origin?: string;
}

/** The listener a `/mcp-transfer/` request arrived on (Task-1470 D2). */
interface TransferRoute {
  listener:
    { path: "relay"; userId: string; clientId: string } | { path: "direct" };
  /**
   * The owner's `/mcp` exposure, read now: the relay client's policy, or
   * the direct grant's liveness, switch and scopes; undefined when that
   * caller no longer stands.
   */
  exposed(owner: TransferOwner): ((name: string) => boolean) | undefined;
}

/** The listener's body bound: only an admitted transfer may extend it. */
export interface TransferTiming {
  admitLongBody(): void;
}

interface McpCaller {
  clientId: string;
  /** Present on every admitted `/mcp` request (Task-1470). */
  transferCaller?: TransferCaller;
  /**
   * Whether the user's tool exposure policy (Task-1551) offers `name` on
   * the caller's channel. The gateway only supplies it from its store; the
   * host lists and refuses by it.
   */
  exposed(name: string): boolean;
  /**
   * Asks the vault on every call and keeps nothing; never rejects. Slack's
   * is the pasted token's `slack-token` record where the page config's
   * `slack.userTokens` switch is on (Task-1620), else the OAuth record.
   */
  credential(
    integration: "atlassian" | "slack" | "github" | "google",
    signal: AbortSignal,
  ): Promise<CredentialOutcome>;
  /**
   * The user's GitHub personal access token record (Task-1566), asked of the
   * vault on every call; never rejects. Given only when the edge's
   * `githubPersonalTokens` switch is on.
   */
  githubPat?(signal: AbortSignal): Promise<CredentialOutcome>;
  /** Rule C′, present only with the same switch as the PAT record. */
  githubCoverage?(
    accessToken: string,
    target: { owner: string; repo: string },
    signal: AbortSignal,
  ): Promise<"covered" | "uncovered" | "unknown">;
}

type ToolCaller = McpCaller & {
  /** A client that supports card payloads explicitly asked for one. */
  cardPayload?: true;
  /** Aborts when the client cancels the call or its connection ends. */
  signal?: AbortSignal;
  /**
   * Runs `fn` once the call's answer has left the edge or can no longer be
   * written (Task-1441 P7a, H1); a file tool runs only with it.
   */
  onSettled?: (fn: () => void) => void;
};

/**
 * A `keyed.api` request (Task-1609): one GET to a fixed Context7 or Brave
 * Search route; the host admits `route` and the `query` key names.
 */
export interface KeyedApiRequest {
  service: "context7" | "brave";
  route: string;
  query: Record<string, string>;
}
export type KeyedApiAnswer =
  { ok: true; body: string } | { ok: false; code: string; status?: number };

/**
 * A `keyed.api` caller: the calling client, its cancel and settlement, and
 * the one record it may read, the requested service's key, given only when
 * the edge's switch for that service is on.
 */
interface KeyedCaller {
  clientId: string;
  signal?: AbortSignal;
  onSettled?: (fn: () => void) => void;
  /** The service's key record, asked of the vault once; never rejects. */
  key(signal: AbortSignal): Promise<CredentialOutcome>;
}

/**
 * A `tempo.api` request (Task-1608): one call to an allowlisted Tempo route
 * at the fixed origin; the host admits `route`, `id`, the `query` keys and
 * values and whether a `body` belongs, and builds the URL itself.
 */
export interface TempoApiRequest {
  route: string;
  id?: string;
  query: Record<string, string>;
  body?: unknown;
}
/** Every Tempo status is an answer; a local failure is a fixed code. */
export type TempoApiAnswer =
  | { ok: true; status: number; body: string; retryAfter: string | null }
  | { ok: false; code: string };

/** One tool as the host lists it. */
interface ListedTool {
  name: string;
  description: string;
  inputSchema: object;
  effect: "read" | "write";
  actionKey: string;
  /** Runs as `tools.prepare` and `tools.apply` on a client connection. */
  twoPhase?: true;
  /** File-capable (Task-1441 P7a): its limit argument, default and cap. */
  file?: { limitParam: string; defaultBytes: number; maxBytes: number };
}

export type ToolFailureCode =
  | "unknown_tool"
  | "invalid_params"
  | "tool_error"
  | "result_too_large"
  | "timeout"
  | "cancelled"
  | "failed";

type ToolFailure = { ok: false; code: ToolFailureCode; message: string };

/**
 * The host's answer to one call; it never throws. A file tool's answer may
 * carry one file with its size and SHA-256 (Task-1441 P7a).
 */
export type ToolAnswer =
  | {
      ok: true;
      text: string;
      cardPayload?: string;
      file?: {
        name: string;
        mimeType: string;
        size: number;
        sha256: string;
        bytes: Uint8Array;
      };
    }
  | ToolFailure;

/** Whether any write request left the edge. */
export type Effects = "none" | "possible";

/** `tools.prepare`'s answer: the proposal for the credential's site. */
export type PrepareAnswer =
  | { ok: true; site: string; items: unknown[]; warnings: string[] }
  | ToolFailure;

/** `tools.apply`'s request: the approved items, for the site they were prepared for. */
export interface ApplyRequest {
  site: string;
  items: unknown[];
}

/**
 * `tools.apply`'s answer: one result record per item, or a failure; one
 * after the apply started keeps the records its working copy shows.
 */
export type ApplyAnswer =
  | { ok: true; results: object[]; effects: Effects; trimmed?: true }
  | (ToolFailure & {
      effects: Effects;
      itemEffects?: Effects[];
      results?: object[];
      trimmed?: true;
    });

/** One upload source a client's `tools.prepare` declared (1.3). */
interface UploadMeta {
  stagedAttachmentId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  source: string;
}

type UploadRefusal = { ok: false; code: "tool_error"; message: string };

/**
 * One client connection's view of the edge's upload store (Task-1441 P8a):
 * opaque, made once per connection, never named on the wire. `consume` is
 * the host's; the listener only passes the scope on.
 */
export interface UploadScope {
  open(request: {
    streams: { stagedAttachmentId: string; size: number; sha256: string }[];
    work: number;
  }): { ok: true; uploadId: string } | UploadRefusal;
  put(
    request: { uploadId: string; stagedAttachmentId: string; offset: number },
    chunk: Uint8Array | readonly Uint8Array[],
  ):
    | { ok: true; received: number; streamComplete: boolean; sealed: boolean }
    | UploadRefusal;
  release(uploadId: string): { ok: true } | UploadRefusal;
  /** An undecodable request: the named unattached upload is discarded. */
  invalid(uploadId?: string): UploadRefusal;
  /** The connection ended. */
  end(): void;
  consume(
    uploadId: string,
    items: readonly unknown[],
    uploadItem: (item: unknown) => boolean,
  ): unknown;
}

export type IntegrationCheck =
  | { ok: true; displayName?: string; accountId?: string }
  | { ok: false; problem: "rejected" | "unreachable" | "failed" };

export interface EdgeTools {
  handleMcp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    caller: McpCaller,
  ): void;
  /**
   * `/mcp-transfer/<id>` (Task-1470 D2): the address's redemption and body.
   * Synchronous up to its first await: it marks the socket first.
   */
  handleTransfer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    route: TransferRoute,
    timing: TransferTiming,
  ): void;
  /**
   * Every listener's first step for a request or `checkContinue` (AC4):
   * true when a transfer used the socket, so the request is not dispatched;
   * closed with the transfer (destroyed at once once the transfer is done).
   */
  heldByTransfer(req: http.IncomingMessage): boolean;
  /**
   * For a transfer target the listener refuses before `handleTransfer`
   * (relay id, registry, admission), called before its refusal, which says
   * `connection: close`: the socket is marked as a transfer's and ends
   * shortly after the reply, body unread (AC4, D11).
   */
  closeRefusedTransfer(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void;
  /** The host `/mcp` runs on, for gateway client 1.x's `tools.*`; never throws. */
  host: {
    /** 1.20: server-only thread reads, subject to the user's Slack thread exposure. */
    slackWatch(
      request: SlackWatchRequest,
      caller: Pick<
        ToolCaller,
        "clientId" | "signal" | "onSettled" | "exposed"
      > & {
        pastedToken: boolean;
        credential(signal: AbortSignal): Promise<CredentialOutcome>;
      },
    ): Promise<SlackWatchAnswer>;
    /** 1.24: server-only Gmail thread metadata, subject to the user's Gmail read exposure. */
    gmailWatch(
      request: GmailWatchRequest,
      caller: Pick<
        ToolCaller,
        "clientId" | "signal" | "onSettled" | "exposed"
      > & {
        credential(signal: AbortSignal): Promise<CredentialOutcome>;
      },
    ): Promise<GmailWatchAnswer>;
    /** `keyed.api` (Task-1609): never throws; refusals are answers. */
    keyedApi(
      request: KeyedApiRequest,
      caller: KeyedCaller,
    ): Promise<KeyedApiAnswer>;
    /**
     * `tempo.api` (Task-1608): never throws; one upstream attempt, refusals
     * are answers. `caller.key` reads only the `tempo` record.
     */
    tempoApi(
      request: TempoApiRequest,
      caller: KeyedCaller,
    ): Promise<TempoApiAnswer>;
    /**
     * `jira.api` (Task-1399): no tool, so outside the tool exposure policy
     * (Task-1551) and always admitted; its caller carries no `exposed`.
     */
    jiraApi(
      request: {
        site: string;
        method: "GET" | "POST";
        path: string;
        query?: Record<string, string | string[]>;
        body?: unknown;
      },
      caller: Omit<ToolCaller, "exposed">,
    ): Promise<
      { ok: true; body: string } | { ok: false; code: string; status?: number }
    >;
    /** Every tool `exposed` offers, and every client-only one. */
    list(exposed: (name: string) => boolean): ListedTool[];
    /**
     * `/mcp`'s listing for `exposed`; the policy's catalog reads it whole,
     * `/mcp`-only tools included (Task-1551 B1).
     */
    mcpList(
      exposed: (name: string) => boolean,
    ): { name: string; effect: "read" | "write" }[];
    /** The client-only names, outside any policy (Task-1551). */
    clientOnlyNames(): string[];
    /** A client's `tools.call`: a write tool is refused before any read. */
    callForClient(
      name: string,
      args: unknown,
      caller: ToolCaller,
    ): Promise<ToolAnswer>;
    /** `uploads`: the sources a 1.3 prepare declared, never an argument. */
    prepare(
      name: string,
      args: unknown,
      caller: ToolCaller,
      options?: { uploads?: readonly UploadMeta[] },
    ): Promise<PrepareAnswer>;
    /**
     * `upload`: the connection's upload a 1.3 apply names, consumed by the
     * host; it needs `caller.onSettled`.
     */
    apply(
      name: string,
      request: ApplyRequest,
      caller: ToolCaller,
      options?: { upload?: { id: string; scope: UploadScope } },
    ): Promise<ApplyAnswer>;
  };
  /** The upload store (1.3); absent, the upload methods are unavailable. */
  uploads?: { scope(userId: string): UploadScope };
  integrations: {
    atlassian: {
      /** The checked credential as the opaque text the vault stores. */
      parse(
        input: unknown,
      ):
        | { ok: true; credential: string; site: string; email: string }
        | { ok: false };
      /** Asks Atlassian whether the stored credential works. */
      check(credential: string, signal: AbortSignal): Promise<IntegrationCheck>;
      /**
       * The kind and site of a stored credential, and the email of an API
       * token; never a token.
       */
      describe(
        credential: string,
      ): { site: string; email?: string; kind: "token" | "oauth" } | undefined;
    };
    slack: {
      /**
       * The workspace's name of the vault's Slack access view (Task-1453),
       * undefined when the view does not decode; never a token.
       */
      describe(credential: string): { teamName?: string } | undefined;
    };
  };
}

/**
 * The gateway page's model discovery for an edge-owned OpenAI-compatible
 * account (Task-1617, `docs/workers.md` "Credentials"): the edge reads the
 * account's key as a fill does, calls `GET <baseUrl>/models` once and saves a
 * clean, valid list for the revision it read, so the user's clients get it
 * through the save's `accounts.changed` push.
 *
 * - The collector. One request, `agent: false`, no redirect followed,
 *   `accept-encoding: identity`, one total deadline started before lookup,
 *   a response-byte cap (2xx and non-2xx apart) past which the socket is
 *   destroyed, never drained; an abort destroys it too. It never rejects
 *   and logs nothing.
 * - One outcome precedence (`classify`): abort, then the raw credential
 *   check over every byte collected (a prefix at a cap, deadline or error
 *   too), then transfer faults, then the status, then the list, then the
 *   final credential check over the mapped models. A credential echo
 *   refuses the whole discovery; nothing is ever scrubbed. A keyless
 *   account skips both checks and sends no `Authorization`.
 * - Classification reads the phase and `err.code` only, never a message,
 *   status text or body; a destroy the collector caused itself is
 *   classified by its own recorded reason, not by the reset it surfaces as.
 * - The operation. One discovery per user at a time. Abort checkpoints
 *   before the key read, before the request, inside it, and before the
 *   save; a save once queued is not cancelled and lands at most once. It
 *   never populates a forwarding pair.
 *
 * Every refusal is a fixed code; no URL, status, body or key reaches an
 * answer or a log.
 */
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { modelsFromApiAnswer } from "../../../shared/openAiCompatibleModels.ts";
import type { OpenAiCompatibleThinkingFormat } from "../../../shared/openAiCompatibleValidation.ts";
import { credentialForms, credentialMatcher } from "../credentialEcho.ts";
import { compatSaveRefusal } from "./clientMethods.ts";
import type { CompatAccounts } from "./compatAccounts.ts";
import { parseCompatModels, type CompatModel } from "./compatEndpoint.ts";
import type { CompatTarget } from "./compatUpstream.ts";

/** One total budget, from before lookup to the last byte. */
const DISCOVERY_DEADLINE_MS = 15_000;
/** A 2xx answer's bytes, at most: a cap on bytes, not on memory. */
const MAX_DISCOVERY_BODY_BYTES = 4 * 1024 * 1024;
/** A non-2xx answer's bytes, at most, as `/compat`'s error collector. */
const MAX_DISCOVERY_ERROR_BYTES = 64 * 1024;

/** Test seams; never on the wire. */
export interface CompatDiscoveryLimits {
  deadlineMs?: number;
  maxBodyBytes?: number;
  maxErrorBytes?: number;
  /** The request's `lookup`, to fail or stall name resolution. */
  lookup?: LookupFunction;
}

export interface CollectOptions extends CompatDiscoveryLimits {
  signal: AbortSignal;
  thinkingFormat: OpenAiCompatibleThinkingFormat;
  /** The CA an https endpoint is checked against; the system's without. */
  compatCa?: string | string[] | undefined;
}

/** What one collection found. */
export type CollectOutcome =
  | { kind: "models"; list: CompatModel[] }
  | { kind: "cancelled" }
  | {
      kind:
        | "credential_echo"
        | "failed"
        | "timeout"
        | "unreachable"
        | "tls"
        | "rejected"
        | "not_found"
        | "invalid_models";
    };

/** The page's discovery codes, beyond the save's own. */
type CompatDiscoveryCode =
  | "compat_unreachable"
  | "compat_tls"
  | "compat_rejected"
  | "compat_not_found"
  | "compat_failed"
  | "compat_timeout"
  | "compat_invalid_models"
  | "compat_credential_echo"
  | "compat_key_missing";

/** Every fixed code a discovery refuses with. */
export type CompatDiscoveryRefusalCode =
  | CompatDiscoveryCode
  | "unknown_account"
  | "compat_invalid_url"
  | "compat_stale"
  | "integration_busy"
  | "vault_locked"
  | "vault_unavailable";

export class CompatDiscoveryRefusal extends Error {
  constructor(readonly code: CompatDiscoveryRefusalCode) {
    super(code);
  }
}

/** The caller aborted before the save was queued; no refusal, no answer. */
export class CompatDiscoveryCancelled extends Error {
  constructor() {
    super("cancelled");
  }
}

const COLLECT_CODES: Record<
  Exclude<CollectOutcome["kind"], "models" | "cancelled">,
  CompatDiscoveryCode
> = {
  credential_echo: "compat_credential_echo",
  failed: "compat_failed",
  timeout: "compat_timeout",
  unreachable: "compat_unreachable",
  tls: "compat_tls",
  rejected: "compat_rejected",
  not_found: "compat_not_found",
  invalid_models: "compat_invalid_models",
};

/** The save's codes a discovery answers as its own. */
const SAVE_CODES: ReadonlySet<string> = new Set<CompatDiscoveryRefusalCode>([
  "unknown_account",
  "compat_invalid_url",
  "compat_stale",
  "integration_busy",
  "vault_locked",
  "vault_unavailable",
]);

/** A certificate or handshake failure, by `err.code` alone. */
const TLS_CODE =
  /^(CERT_|UNABLE_TO_|ERR_TLS_|ERR_SSL_)|_CERT_|^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|EPROTO)$/;

/** Why the collector destroyed the request itself. */
type OwnReason = "deadline" | "abort" | "cap" | "encoding";

/**
 * One `GET <basePath>/models` to `target`, bounded, classified by one
 * precedence. Never rejects; logs nothing.
 */
export function collectModels(
  target: CompatTarget,
  options: CollectOptions,
): Promise<CollectOutcome> {
  const maxBody = options.maxBodyBytes ?? MAX_DISCOVERY_BODY_BYTES;
  const maxError = options.maxErrorBytes ?? MAX_DISCOVERY_ERROR_BYTES;
  return new Promise((resolve) => {
    let settled = false;
    let reason: OwnReason | undefined;
    let connected = false;
    let responded = false;
    let complete = false;
    let status = 0;
    /** An error event: before a response, its code; after one, any. */
    let failure: { afterResponse: boolean; code: string } | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    let req: http.ClientRequest | undefined;

    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
      req?.destroy();
      resolve(classify());
    };
    /** Records the collector's own reason before it destroys anything. */
    const stop = (own: OwnReason): void => {
      if (settled) return;
      reason = own;
      settle();
    };
    const onAbort = (): void => stop("abort");

    const classify = (): CollectOutcome => {
      // 1. The caller left: nothing is checked or saved.
      if (reason === "abort") return { kind: "cancelled" };
      const matcher = target.apiKeyConfigured
        ? credentialMatcher(credentialForms(target.apiKey))
        : undefined;
      // 2. Raw stage, over every byte collected, whatever ended collection.
      const text = Buffer.concat(chunks, size).toString("utf8");
      if (matcher?.holds(text)) return { kind: "credential_echo" };
      // 3. Transfer faults.
      if (reason === "encoding" || reason === "cap") return { kind: "failed" };
      if (reason === "deadline")
        return { kind: connected ? "timeout" : "unreachable" };
      if (failure)
        return failure.afterResponse
          ? { kind: "failed" }
          : { kind: TLS_CODE.test(failure.code) ? "tls" : "unreachable" };
      if (!complete) return { kind: "failed" };
      // 4. The status of a complete answer.
      if (status === 401 || status === 403) return { kind: "rejected" };
      if (status === 404 || status === 405) return { kind: "not_found" };
      if (status < 200 || status > 299) return { kind: "failed" };
      // 5. The list. A malformed answer is no list here: the page never
      // replaces stored models with nothing because of one.
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        return { kind: "failed" };
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        !Array.isArray((parsed as { data?: unknown }).data)
      )
        return { kind: "failed" };
      const reasoning = options.thinkingFormat !== "none";
      const list = parseCompatModels(
        modelsFromApiAnswer(parsed).map((model) => ({ ...model, reasoning })),
      );
      if (!list) return { kind: "invalid_models" };
      // 6. Final stage, over what would be stored.
      if (
        matcher &&
        (list.some((model) =>
          [model.id, model.name, model.ownedBy, model.status].some(
            (value) => value !== undefined && matcher.holds(value),
          ),
        ) ||
          matcher.holds(JSON.stringify(list)))
      )
        return { kind: "credential_echo" };
      return { kind: "models", list };
    };

    // The one budget starts before the request exists, so before lookup.
    const timer = setTimeout(
      () => stop("deadline"),
      options.deadlineMs ?? DISCOVERY_DEADLINE_MS,
    );
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (options.signal.aborted) return onAbort();

    const secure = target.protocol === "https";
    req = (secure ? https : http).request({
      host: target.hostname,
      port: target.port,
      ...(secure && target.servername !== undefined
        ? { servername: target.servername }
        : {}),
      ...(secure && options.compatCa ? { ca: options.compatCa } : {}),
      agent: false,
      ...(options.lookup ? { lookup: options.lookup } : {}),
      method: "GET",
      path: `${target.basePath}/models`,
      headers: {
        Host: target.host,
        Accept: "application/json",
        "Accept-Encoding": "identity",
        "User-Agent": "pandeck-gateway",
        // By whether a key is configured, never by its value.
        ...(target.apiKeyConfigured
          ? { Authorization: `Bearer ${target.apiKey}` }
          : {}),
      },
    });
    req.on("socket", (socket) => {
      socket.once(secure ? "secureConnect" : "connect", () => {
        connected = true;
      });
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      failure ??= {
        afterResponse: responded,
        code: typeof err.code === "string" ? err.code : "",
      };
      settle();
    });
    req.on("close", () => {
      // A request that ended without an answer or an error event; after an
      // answer, its own events decide.
      if (responded) return;
      failure ??= { afterResponse: false, code: "" };
      settle();
    });
    req.on("response", (res) => {
      responded = true;
      status = res.statusCode ?? 0;
      const encoding = res.headers["content-encoding"];
      if (
        encoding !== undefined &&
        encoding.trim().toLowerCase() !== "identity"
      )
        return stop("encoding");
      const cap = status >= 200 && status <= 299 ? maxBody : maxError;
      const declared = res.headers["content-length"];
      if (declared !== undefined && Number(declared) > cap) return stop("cap");
      // A checked collector: a running count, destroyed past the cap.
      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        const room = cap - size;
        if (chunk.length > room) {
          if (room > 0) {
            chunks.push(chunk.subarray(0, room));
            size = cap;
          }
          return stop("cap");
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      res.on("end", () => {
        complete = true;
        settle();
      });
      const broken = (): void => {
        if (complete) return;
        failure ??= { afterResponse: true, code: "" };
        settle();
      };
      res.on("aborted", broken);
      res.on("error", broken);
      res.on("close", broken);
    });
    req.end();
  });
}

export interface CompatDiscoveryDeps {
  accounts: Pick<CompatAccounts, "discoveryTarget" | "save">;
  compatCa?: string | string[] | undefined;
  limits?: CompatDiscoveryLimits | undefined;
  /** Test seam: the collector. */
  collect?: typeof collectModels;
}

export interface CompatDiscovery {
  /**
   * Discovers the user's account's models and saves them for the revision
   * read; answers their count. Throws `CompatDiscoveryRefusal` or, after an
   * abort before the save was queued, `CompatDiscoveryCancelled`.
   */
  discover(
    userId: string,
    accountId: string,
    signal: AbortSignal,
  ): Promise<number>;
}

export function createCompatDiscovery(
  deps: CompatDiscoveryDeps,
): CompatDiscovery {
  const collect = deps.collect ?? collectModels;
  /** Users with a discovery running, until its save (if any) settles. */
  const running = new Set<string>();
  return {
    async discover(userId, accountId, signal) {
      if (running.has(userId))
        throw new CompatDiscoveryRefusal("integration_busy");
      running.add(userId);
      try {
        if (signal.aborted) throw new CompatDiscoveryCancelled();
        const read = await deps.accounts.discoveryTarget(userId, accountId);
        if (read.kind === "refused")
          throw new CompatDiscoveryRefusal(read.code);
        if (signal.aborted) throw new CompatDiscoveryCancelled();
        const outcome = await collect(read.target, {
          ...deps.limits,
          signal,
          compatCa: deps.compatCa,
          thinkingFormat: read.thinkingFormat,
        });
        if (outcome.kind === "cancelled") throw new CompatDiscoveryCancelled();
        if (outcome.kind !== "models")
          throw new CompatDiscoveryRefusal(COLLECT_CODES[outcome.kind]);
        if (signal.aborted) throw new CompatDiscoveryCancelled();
        // Queued from here on: not cancelled, lands at most once.
        try {
          await deps.accounts.save(userId, {
            accountId,
            models: { forRevision: read.revision, list: outcome.list },
          });
        } catch (err) {
          const code = compatSaveRefusal(err);
          if (code !== undefined && SAVE_CODES.has(code))
            throw new CompatDiscoveryRefusal(
              code as CompatDiscoveryRefusalCode,
            );
          throw err;
        }
        return outcome.list.length;
      } finally {
        running.delete(userId);
      }
    },
  };
}

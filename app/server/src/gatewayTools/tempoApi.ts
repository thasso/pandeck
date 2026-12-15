/**
 * `tempo.api` on the edge's tool host (Task-1608): Pandeck's own Tempo calls
 * (its Tempo tools, the approved worklog card, exports and the Settings
 * Test), forwarded with the user's Tempo API token from the vault. A closed
 * allowlist names the only routes; the URL is built here from the route and
 * a digits-only id, so no caller path reaches it, and the token goes only to
 * `https://api.tempo.io/4` in a header built here.
 *
 * Exactly one upstream attempt per call, never repeated: retrying is
 * Pandeck's decision, and a write repeated here could book a worklog twice.
 * No redirect is followed. Every Tempo status is an answer, with Tempo's
 * body (at most 16 MiB as received) and a short `Retry-After`; the exact
 * serialized answer is checked against 56 MiB before it is returned for
 * enqueueing. A slot is held until the caller's `onSettled`. Failures are
 * fixed codes with no upstream text; a log line holds the route id, the
 * status or code and the time only, never a token, a value or a body.
 *
 * Structurally `gateway/edgeTools.ts`'s `TempoApiRequest`; nothing here
 * imports `gateway/`. The bounds copy `clientMethods.ts`'s `TEMPO_API_*`
 * (pinned by `tempoApi.test.ts`).
 */
import https from "node:https";
import {
  CREDENTIAL_ECHO,
  credentialForms,
  credentialMatcher,
} from "../credentialEcho.ts";
import { raceAbort } from "./descriptor.ts";
import { keyOf } from "./keyedApi.ts";
import type { CredentialOutcome } from "./toolCredential.ts";

export interface TempoApiRequest {
  route: string;
  id?: string;
  query: Record<string, string>;
  body?: unknown;
}
export type TempoApiAnswer =
  | { ok: true; status: number; body: string; retryAfter: string | null }
  | { ok: false; code: string };

export interface TempoApiCaller {
  clientId: string;
  signal?: AbortSignal;
  onSettled?: (fn: () => void) => void;
  /** The user's `tempo` record; never rejects. */
  key(signal: AbortSignal): Promise<CredentialOutcome>;
}

/** Test seam: where to connect; TLS name and `Host` stay `api.tempo.io`. */
export interface TempoApiEndpoint {
  connect: { host: string; port: number };
  ca?: string;
}

const TEMPO_HOST = "api.tempo.io";
const TEMPO_BASE_PATH = "/4";
/** `clientMethods.ts`'s `TEMPO_API_MAX_BODY_BYTES`. */
export const TEMPO_MAX_BODY_BYTES = 16 * 1024 * 1024;
/** `clientMethods.ts`'s `TEMPO_API_ANSWER_MAX`. */
export const TEMPO_MAX_ANSWER_BYTES = 56 * 1024 * 1024;
const SLOTS_PER_CLIENT = 8;
const DEADLINE_MS = 30_000;
const RETRY_AFTER_RE = /^[0-9A-Za-z ,:]{1,32}$/;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /^\d{1,7}$/;
const ID = /^\d{1,12}$/;

interface Route {
  method: "GET" | "POST" | "PUT";
  /** Under `/4`; with `id`, the id is appended. */
  path: string;
  id: boolean;
  /** Whether the route takes a JSON object body (and needs one). */
  body: boolean;
  /** Query keys that must be present, each with its value rule. */
  required: Readonly<Record<string, RegExp>>;
  /** Query keys that may be present, each with its value rule. */
  optional: Readonly<Record<string, RegExp>>;
}

const PAGE = { offset: NUMBER, limit: NUMBER } as const;

/** The closed allowlist; the ids appear in log lines. */
const ROUTES: Readonly<Record<string, Route>> = {
  "worklogs.list": {
    method: "GET",
    path: "/worklogs",
    id: false,
    body: false,
    required: { from: DATE, to: DATE },
    optional: PAGE,
  },
  "worklogs.search": {
    method: "POST",
    path: "/worklogs/search",
    id: false,
    body: true,
    required: {},
    optional: PAGE,
  },
  "worklogs.create": {
    method: "POST",
    path: "/worklogs",
    id: false,
    body: true,
    required: {},
    optional: {},
  },
  "worklogs.update": {
    method: "PUT",
    path: "/worklogs/",
    id: true,
    body: true,
    required: {},
    optional: {},
  },
  "accounts.list": {
    method: "GET",
    path: "/accounts",
    id: false,
    body: false,
    required: {},
    optional: PAGE,
  },
};

interface Admitted {
  name: string;
  method: Route["method"];
  /** The request target: path and query, built here. */
  target: string;
  body?: Buffer;
}

const isObject = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The call `request` names when everything in it fits; else undefined. */
function admit(request: TempoApiRequest): Admitted | undefined {
  if (!Object.hasOwn(ROUTES, request.route)) return undefined;
  const route = ROUTES[request.route]!;
  if (route.id ? !ID.test(request.id ?? "") : request.id !== undefined)
    return undefined;
  const hasBody = Object.hasOwn(request, "body");
  if (route.body ? !isObject(request.body) : hasBody) return undefined;
  const rules = { ...route.required, ...route.optional };
  for (const [k, v] of Object.entries(request.query))
    if (!Object.hasOwn(rules, k) || !rules[k]!.test(v)) return undefined;
  if (Object.keys(route.required).some((k) => !Object.hasOwn(request.query, k)))
    return undefined;
  // The route's own key order, so a request target is one string per call.
  const search = new URLSearchParams();
  for (const k of Object.keys(rules))
    if (Object.hasOwn(request.query, k)) search.append(k, request.query[k]!);
  const path = `${TEMPO_BASE_PATH}${route.path}${route.id ? request.id! : ""}`;
  const query = search.toString();
  return {
    name: request.route,
    method: route.method,
    target: query ? `${path}?${query}` : path,
    ...(route.body
      ? { body: Buffer.from(JSON.stringify(request.body), "utf8") }
      : {}),
  };
}

type Upstream =
  | { status: number; body: Buffer; retryAfter: string | null }
  | { code: "result_too_large" | "failed" | "aborted" };

/** One request to the fixed origin; settles once, whatever happens. */
function send(
  call: Admitted,
  token: string,
  signal: AbortSignal,
  endpoint: TempoApiEndpoint | undefined,
): Promise<Upstream> {
  return new Promise((resolve) => {
    let settled = false;
    const req = https.request({
      host: endpoint?.connect.host ?? TEMPO_HOST,
      port: endpoint?.connect.port ?? 443,
      servername: TEMPO_HOST,
      ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
      agent: false,
      method: call.method,
      path: call.target,
      headers: {
        Host: TEMPO_HOST,
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "pandeck-gateway",
        ...(call.body
          ? {
              "Content-Type": "application/json",
              "Content-Length": call.body.length,
            }
          : {}),
      },
    });
    const finish = (outcome: Upstream): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      req.destroy();
      resolve(outcome);
    };
    const onAbort = (): void => finish({ code: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    req.on("error", () => finish({ code: "failed" }));
    req.on("response", (response) => {
      const status = response.statusCode ?? 0;
      if (status < 100 || status > 599) return finish({ code: "failed" });
      const retry = response.headers["retry-after"];
      const retryAfter =
        typeof retry === "string" && RETRY_AFTER_RE.test(retry) ? retry : null;
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        // Past the bound the read stops: nothing more is buffered.
        if (size > TEMPO_MAX_BODY_BYTES)
          return finish({ code: "result_too_large" });
        chunks.push(chunk);
      });
      response.on("aborted", () => finish({ code: "failed" }));
      response.on("error", () => finish({ code: "failed" }));
      response.on("end", () =>
        finish({ status, body: Buffer.concat(chunks), retryAfter }),
      );
    });
    req.end(call.body);
  });
}

export function createTempoApi(
  log: (line: string) => void,
  options: { endpoint?: TempoApiEndpoint; deadlineMs?: number } = {},
) {
  const slots = new Map<string, number>();
  return async (
    request: TempoApiRequest,
    caller: TempoApiCaller,
  ): Promise<TempoApiAnswer> => {
    const start = Date.now();
    const call = admit(request);
    if (!call) {
      log("tempo.api: none tempo_not_allowed 0ms");
      return { ok: false, code: "tempo_not_allowed" };
    }
    const active = slots.get(caller.clientId) ?? 0;
    if (active >= SLOTS_PER_CLIENT) {
      log(`tempo.api: ${call.name} tempo_busy 0ms`);
      return { ok: false, code: "tempo_busy" };
    }
    slots.set(caller.clientId, active + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const n = (slots.get(caller.clientId) ?? 1) - 1;
      if (n) slots.set(caller.clientId, n);
      else slots.delete(caller.clientId);
    };
    // The answer, whatever it is, owns the slot until it settles.
    caller.onSettled?.(release);
    const deadline = AbortSignal.timeout(options.deadlineMs ?? DEADLINE_MS);
    const signal = caller.signal
      ? AbortSignal.any([deadline, caller.signal])
      : deadline;
    const ended = (): TempoApiAnswer =>
      caller.signal?.aborted
        ? { ok: false, code: "cancelled" }
        : deadline.aborted
          ? { ok: false, code: "timeout" }
          : { ok: false, code: "failed" };
    let answer: TempoApiAnswer = { ok: false, code: "failed" };
    let credentialEcho = false;
    try {
      const outcome = await raceAbort(caller.key(signal), signal);
      const token = outcome.ok ? keyOf(outcome.credential) : undefined;
      if (!outcome.ok && "locked" in outcome)
        answer = { ok: false, code: "vault_locked" };
      else if (!outcome.ok && "unavailable" in outcome)
        answer = { ok: false, code: "vault_unavailable" };
      else if (token === undefined)
        answer = { ok: false, code: "key_not_connected" };
      else {
        const upstream = await send(call, token, signal, options.endpoint);
        if ("code" in upstream)
          answer =
            upstream.code === "aborted"
              ? ended()
              : { ok: false, code: upstream.code };
        else {
          const matcher = credentialMatcher(credentialForms(token));
          const scrubbed = matcher.scrubText(
            upstream.body,
            TEMPO_MAX_BODY_BYTES,
          );
          if (scrubbed.kind === "unsafe") {
            credentialEcho = true;
            answer = { ok: false, code: "failed" };
          } else if (scrubbed.kind === "too_large") {
            credentialEcho = scrubbed.credentialEcho;
            answer = { ok: false, code: "result_too_large" };
          } else {
            const ok = {
              ok: true as const,
              status: upstream.status,
              body: scrubbed.body,
              retryAfter:
                upstream.retryAfter !== null &&
                !matcher.holds(upstream.retryAfter)
                  ? upstream.retryAfter
                  : null,
            };
            // Never an answer that could end the client's connection: the
            // exact bytes it takes once serialized, escapes included.
            if (
              Buffer.byteLength(JSON.stringify(ok)) > TEMPO_MAX_ANSWER_BYTES
            ) {
              credentialEcho = scrubbed.kind === "scrubbed";
              answer = { ok: false, code: "result_too_large" };
            } else answer = ok;
          }
        }
      }
    } catch {
      answer = ended();
    } finally {
      if (!caller.onSettled) release();
    }
    log(
      `tempo.api: ${call.name} ${credentialEcho ? CREDENTIAL_ECHO : answer.ok ? answer.status : answer.code} ${
        Date.now() - start
      }ms`,
    );
    return answer;
  };
}

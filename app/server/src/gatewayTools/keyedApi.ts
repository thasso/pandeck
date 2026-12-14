/**
 * `keyed.api` on the edge's tool host (Task-1609): Pandeck's Context7 tools,
 * `web_search` and their Settings Tests, forwarded with the user's key from
 * the vault. A fixed route table names the only origins and query keys; the
 * free-text values are forwarded unchanged. The key goes only to its route's
 * fixed origin, in a header built here; no redirect is followed; the answer
 * body is read under a running 4 MiB bound. A permit is held until the
 * caller's `onSettled`. Failures are fixed codes with no upstream text; a log
 * line holds service, route, code and time only, never a key or a value.
 *
 * Structurally `gateway/edgeTools.ts`'s `KeyedApiRequest`; nothing here
 * imports `gateway/`.
 */
import {
  CREDENTIAL_ECHO,
  credentialForms,
  credentialMatcher,
} from "../credentialEcho.ts";
import { raceAbort } from "./descriptor.ts";
import type { CredentialOutcome } from "./toolCredential.ts";

export interface KeyedApiRequest {
  service: "context7" | "brave";
  route: string;
  query: Record<string, string>;
}
export type KeyedApiAnswer =
  { ok: true; body: string } | { ok: false; code: string; status?: number };

export interface KeyedApiCaller {
  clientId: string;
  signal?: AbortSignal;
  onSettled?: (fn: () => void) => void;
  /** The requested service's key record; never rejects. */
  key(signal: AbortSignal): Promise<CredentialOutcome>;
}

interface Route {
  url: string;
  /** Query keys that must be present. */
  required: readonly string[];
  /** Query keys that may be present. */
  optional: readonly string[];
  /** The values the tools always fix, by key. */
  fixed: Readonly<Record<string, RegExp>>;
  headers(key: string): Record<string, string>;
}

const context7Headers = (key: string): Record<string, string> => ({
  Accept: "application/json",
  Authorization: `Bearer ${key}`,
  "User-Agent": "pandeck-gateway",
});
const braveHeaders = (key: string): Record<string, string> => ({
  Accept: "application/json",
  "Accept-Encoding": "gzip",
  "X-Subscription-Token": key,
  "User-Agent": "pandeck-gateway",
});

/** `service/route` to its fixed origin and admitted query keys. */
const ROUTES: Readonly<Record<string, Route>> = {
  "context7/libs.search": {
    url: "https://context7.com/api/v2/libs/search",
    required: ["libraryName"],
    optional: ["query"],
    fixed: {},
    headers: context7Headers,
  },
  "context7/context": {
    url: "https://context7.com/api/v2/context",
    required: ["libraryId", "query"],
    optional: ["type"],
    fixed: { type: /^json$/ },
    headers: context7Headers,
  },
  "brave/web.search": {
    url: "https://api.search.brave.com/res/v1/web/search",
    required: ["q"],
    optional: ["count"],
    fixed: { count: /^(10|[1-9])$/ },
    headers: braveHeaders,
  },
};

const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const SLOTS_PER_CLIENT = 8;

/** The route `request` names when its query fits it; else undefined. */
function admit(request: KeyedApiRequest): Route | undefined {
  const route = Object.hasOwn(ROUTES, `${request.service}/${request.route}`)
    ? ROUTES[`${request.service}/${request.route}`]
    : undefined;
  if (!route) return undefined;
  const keys = Object.keys(request.query);
  if (
    keys.some((k) => !route.required.includes(k) && !route.optional.includes(k))
  )
    return undefined;
  if (route.required.some((k) => !Object.hasOwn(request.query, k)))
    return undefined;
  for (const [k, rule] of Object.entries(route.fixed))
    if (Object.hasOwn(request.query, k) && !rule.test(request.query[k]!))
      return undefined;
  return route;
}

/**
 * The record's key, as the edge wrote it (`{token, addedAt}`); `tempo.api`
 * reads its record the same way.
 */
export function keyOf(text: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const { token, addedAt, ...rest } = value as Record<string, unknown>;
  return Object.keys(rest).length === 0 &&
    typeof token === "string" &&
    /^[\x21-\x7e]{1,512}$/.test(token) &&
    typeof addedAt === "number"
    ? token
    : undefined;
}

/** The body as received, or undefined once it passes `MAX_ANSWER_BYTES`. */
async function boundedBody(res: Response): Promise<Buffer | undefined> {
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function createKeyedApi(
  log: (line: string) => void,
  deadlineMs = 30_000,
) {
  const slots = new Map<string, number>();
  return async (
    request: KeyedApiRequest,
    caller: KeyedApiCaller,
  ): Promise<KeyedApiAnswer> => {
    const start = Date.now();
    const route = admit(request);
    if (!route) {
      log(`keyed.api: ${request.service} unknown keyed_not_allowed 0ms`);
      return { ok: false, code: "keyed_not_allowed" };
    }
    const name = `${request.service}/${request.route}`;
    const active = slots.get(caller.clientId) ?? 0;
    if (active >= SLOTS_PER_CLIENT) {
      log(`keyed.api: ${name} keyed_busy 0ms`);
      return { ok: false, code: "keyed_busy" };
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
    caller.onSettled?.(release);
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = caller.signal
      ? AbortSignal.any([deadline, caller.signal])
      : deadline;
    let answer: KeyedApiAnswer = { ok: false, code: "failed" };
    let credentialEcho = false;
    try {
      const outcome = await raceAbort(caller.key(signal), signal);
      if (!outcome.ok) {
        answer = {
          ok: false,
          code:
            "absent" in outcome
              ? "key_not_connected"
              : "rejected" in outcome
                ? "key_rejected"
                : "locked" in outcome
                  ? "vault_locked"
                  : "vault_unavailable",
        };
      } else {
        const key = keyOf(outcome.credential);
        if (key === undefined) {
          answer = { ok: false, code: "key_not_connected" };
        } else {
          const url = new URL(route.url);
          for (const [k, v] of Object.entries(request.query))
            url.searchParams.append(k, v);
          const res = await fetch(url, {
            method: "GET",
            headers: route.headers(key),
            redirect: "error",
            signal,
          });
          if (res.status >= 200 && res.status < 300) {
            const bytes = await boundedBody(res);
            if (bytes === undefined)
              answer = { ok: false, code: "result_too_large" };
            else {
              const scrubbed = credentialMatcher(
                credentialForms(key),
              ).scrubText(bytes, MAX_ANSWER_BYTES);
              if ("body" in scrubbed)
                answer = { ok: true, body: scrubbed.body };
              else {
                credentialEcho =
                  scrubbed.kind === "unsafe" || scrubbed.credentialEcho;
                answer = {
                  ok: false,
                  code:
                    scrubbed.kind === "unsafe" ? "failed" : "result_too_large",
                };
              }
            }
          } else {
            await res.body?.cancel().catch(() => {});
            answer =
              res.status === 401 || res.status === 403
                ? { ok: false, code: "key_rejected" }
                : res.status >= 300 && res.status < 400
                  ? { ok: false, code: "failed" }
                  : { ok: false, code: "upstream_http", status: res.status };
          }
        }
      }
    } catch {
      answer = caller.signal?.aborted
        ? { ok: false, code: "cancelled" }
        : deadline.aborted
          ? { ok: false, code: "timeout" }
          : { ok: false, code: "failed" };
    } finally {
      if (!caller.onSettled) release();
    }
    log(
      `keyed.api: ${name} ${credentialEcho ? CREDENTIAL_ECHO : answer.ok ? 200 : answer.code}${
        !answer.ok && answer.status !== undefined ? ` ${answer.status}` : ""
      } ${Date.now() - start}ms`,
    );
    return answer;
  };
}

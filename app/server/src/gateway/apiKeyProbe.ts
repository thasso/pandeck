/**
 * The one request that validates a Context7 or Brave Search API key on the
 * edge (Task-1609), as Pandeck's local Settings Test does: Context7's
 * `GET https://context7.com/api/v2/libs/search?libraryName=react` with
 * `Authorization: Bearer`, Brave's `GET
 * https://api.search.brave.com/res/v1/web/search?q=test&count=1` with
 * `X-Subscription-Token`. A Tempo API token (Task-1608): `GET
 * https://api.tempo.io/4/worklogs?from=2000-01-01&to=2000-01-01&limit=1` with
 * `Authorization: Bearer`, a fixed past day so the path never changes.
 * Fixed origins only; `endpoint` moves only where to
 * connect, for tests (TLS name and `Host` stay the origin's).
 *
 * The key is held in memory for this request; nothing here logs, and an
 * outcome is a fixed word, never upstream text or the key.
 */
import https from "node:https";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import { isApiKey, type KeyedService } from "./apiKeyRecord.ts";

/** What the probe found. */
export type ApiKeyProbe =
  /** A 2xx answer. */
  | { kind: "ok" }
  /** The key's shape is wrong; nothing was sent. */
  | { kind: "invalid" }
  /** 401 or 403: the service refuses the key. */
  | { kind: "rejected" }
  /** Anything else: another status (a redirect too), no answer, a timeout. */
  | { kind: "unreachable" };

const PROBES: Record<
  KeyedService,
  { host: string; path: string; headers(key: string): Record<string, string> }
> = {
  context7: {
    host: "context7.com",
    path: "/api/v2/libs/search?libraryName=react",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
  brave: {
    host: "api.search.brave.com",
    path: "/res/v1/web/search?q=test&count=1",
    headers: (key) => ({ "X-Subscription-Token": key }),
  },
  tempo: {
    host: "api.tempo.io",
    path: "/4/worklogs?from=2000-01-01&to=2000-01-01&limit=1",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
  },
};

/** Connect to answer head, as the local Test's 15 s. */
const PROBE_TIMEOUT_MS = 15_000;

/**
 * One fixed `GET` with `key` to `service`'s origin: no redirect followed (a
 * 3xx is unreachable), the answer's body never read. Never rejects.
 */
export function probeApiKey(
  service: KeyedService,
  key: string,
  endpoint?: TokenEndpoint,
  signal?: AbortSignal,
): Promise<ApiKeyProbe> {
  if (!isApiKey(key)) return Promise.resolve({ kind: "invalid" });
  const probe = PROBES[service];
  return new Promise((resolve) => {
    let settled = false;
    const req = https.request({
      host: endpoint?.connect.host ?? probe.host,
      port: endpoint?.connect.port ?? 443,
      servername: probe.host,
      ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
      agent: false,
      method: "GET",
      path: probe.path,
      headers: {
        Host: probe.host,
        Accept: "application/json",
        "User-Agent": "pandeck-gateway",
        ...probe.headers(key),
      },
    });
    const finish = (result: ApiKeyProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      req.destroy();
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: "unreachable" });
    const timer = setTimeout(onAbort, PROBE_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    req.on("error", onAbort);
    req.on("response", (response) => {
      const status = response.statusCode ?? 0;
      finish(
        status >= 200 && status < 300
          ? { kind: "ok" }
          : status === 401 || status === 403
            ? { kind: "rejected" }
            : { kind: "unreachable" },
      );
    });
    req.end();
  });
}

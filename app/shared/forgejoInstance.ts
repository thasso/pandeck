/**
 * The Forgejo instance a gateway forwards to (Task-1607, plan v03 D-B): one
 * `https://` base URL, pinned in the gateway page's config
 * (`forgejo.baseUrl`). The edge sends a user's Forgejo token only there; a
 * `forgejo.api` request names the instance Pandeck expects, which must
 * normalize to the same text before any slot, vault read or upstream
 * request, and never picks where a request goes. One rule for the page
 * config, the edge and Pandeck; it imports nothing, so the gateway may load
 * it.
 *
 * Normalization: an `https://` URL in printable ASCII with no userinfo,
 * query or fragment; scheme and host lowercased and the default port
 * dropped (as `URL` does); trailing `/` and one trailing `/api/v1` removed;
 * the rest of the path kept, so `https://host/forgejo` is another instance
 * than `https://host`.
 */

const INSTANCE_MAX = 2048;

/** Where a pinned instance is reached. */
export interface ForgejoInstance {
  /** The normalized base URL, `https://host[:port][/path]`. */
  baseUrl: string;
  /** The host name to connect to; IPv6 without brackets. */
  hostname: string;
  port: number;
  /** The `Host` header: `host` or `host:port`. */
  host: string;
  /** The TLS server name; absent for an IP literal. */
  servername?: string;
  /** The base path, `""` or `/path` with no trailing `/`. */
  basePath: string;
}

/** The instance `value` names, normalized; undefined for anything else. */
export function forgejoInstanceOf(value: unknown): ForgejoInstance | undefined {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > INSTANCE_MAX ||
    // Printable ASCII only: no whitespace the parser would quietly trim.
    !/^[\x21-\x7e]+$/.test(value) ||
    value.includes("?") ||
    value.includes("#")
  )
    return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hostname === ""
  )
    return undefined;
  const path = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/i, "")
    .replace(/\/+$/, "");
  if (path.split("/").some((segment, i) => i > 0 && segment === ""))
    return undefined;
  const ipv6 = url.hostname.startsWith("[");
  const hostname = ipv6 ? url.hostname.slice(1, -1) : url.hostname;
  const ip = ipv6 || /^[0-9]+(?:\.[0-9]+){3}$/.test(hostname);
  return {
    baseUrl: `https://${url.host}${path}`,
    hostname,
    port: url.port === "" ? 443 : Number(url.port),
    host: url.host,
    ...(ip ? {} : { servername: hostname }),
    basePath: path,
  };
}

/** The normalized base URL, or undefined when `value` is no instance. */
export function normalizeForgejoInstance(value: unknown): string | undefined {
  return forgejoInstanceOf(value)?.baseUrl;
}

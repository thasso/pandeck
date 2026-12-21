import https from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import type { TokenEndpoint } from "./claudeRenewal.ts";

export function coderOrigin(value: string): URL | undefined {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.origin === value && url.port !== "0"
    ? url
    : undefined;
}

/** A bounded JSON reply or a fixed failure. No redirect, retry, or error body. */
type WireAnswer =
  | { kind: "ok"; body: unknown }
  | { kind: "status"; status: number }
  | { kind: "unexpected" }
  | { kind: "unavailable"; handshake: boolean };

type RequestOptions = {
  origin: URL;
  token: string;
  path: string;
  endpoint?: TokenEndpoint | undefined;
  signal: AbortSignal;
  maxBytes: number;
};

/** Only call with paths built by the Coder integration, not caller paths. */
export function coderJson(options: RequestOptions & { body?: string }) {
  return requestCoder({
    ...options,
    method: options.body === undefined ? "GET" : "POST",
    success: 200,
    empty: false,
  });
}

/** Node HTTPS sends once on a fresh socket. The caller maps the result to effects. */
export function coderWrite(
  options: RequestOptions & { body: string; method: "POST" | "PUT" },
) {
  const empty = options.method === "PUT";
  return requestCoder({ ...options, success: empty ? 200 : 201, empty });
}

function requestCoder({
  origin,
  token,
  path,
  body,
  endpoint,
  signal,
  maxBytes,
  method,
  success,
  empty,
}: RequestOptions & {
  body?: string;
  method: string;
  success: number;
  empty: boolean;
}): Promise<WireAnswer> {
  let handshake = false;
  if (signal.aborted)
    return Promise.resolve({ kind: "unavailable", handshake });
  const hostname = origin.hostname.replace(/^\[|\]$/g, "");
  return new Promise<WireAnswer>((resolve) => {
    const request = https.request({
      host: endpoint?.connect.host ?? hostname,
      port: endpoint?.connect.port ?? (origin.port || 443),
      servername: isIP(hostname) ? "" : hostname,
      checkServerIdentity: (_hostname, cert) =>
        checkServerIdentity(hostname, cert),
      rejectUnauthorized: true,
      ...(endpoint?.ca ? { ca: endpoint.ca } : {}),
      agent: false,
      method,
      path,
      headers: {
        Host: origin.host,
        "Coder-Session-Token": token,
        Accept: "application/json",
        "User-Agent": "pandeck-gateway",
        ...(body !== undefined
          ? {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
            }
          : {}),
      },
    });
    let settled = false;
    function finish(answer: WireAnswer): void {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", unavailable);
      request.destroy();
      resolve(answer);
    }
    function unavailable(): void {
      finish({ kind: "unavailable", handshake });
    }
    signal.addEventListener("abort", unavailable, { once: true });
    request.on("error", unavailable);
    request.on("socket", (socket) => {
      socket.once("secureConnect", () => {
        handshake = true;
      });
    });
    request.on("response", (response) => {
      handshake = true;
      response.on("error", unavailable);
      response.on("aborted", unavailable);
      const status = response.statusCode ?? 0;
      if (status !== success) return finish({ kind: "status", status });
      if (empty) return finish({ kind: "ok", body: undefined });
      if (Number(response.headers["content-length"]) > maxBytes)
        return finish({ kind: "unexpected" });
      let size = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > maxBytes) finish({ kind: "unexpected" });
        else chunks.push(chunk);
      });
      response.on("end", () => {
        if (settled) return;
        try {
          finish({
            kind: "ok",
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
          });
        } catch {
          finish({ kind: "unexpected" });
        }
      });
    });
    try {
      if (signal.aborted) unavailable();
      else request.end(body);
    } catch {
      unavailable();
    }
  }).catch(() => ({ kind: "unavailable", handshake }));
}

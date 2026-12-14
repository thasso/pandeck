/**
 * A loopback stand-in for a self-hosted Forgejo instance (Task-1607): one
 * HTTPS server presenting a CA-issued certificate for the given host,
 * reached through a connect override (`endpoint`), so the TLS name and
 * `Host` stay the instance's and are recorded per request. It imports
 * nothing from `gateway/` (`workerBoundary.test.ts`).
 *
 * By default it answers `GET …/api/v1/user` for `FORGEJO_FAKE_TOKEN` with
 * `FORGEJO_FAKE_USER` (401 for any other token) and every other request 200
 * `{"ok":true}`. A test scripts answers with `respond`; `hold` parks the next
 * request until released, and records whether its client went away.
 *
 * Every token, login and id here is fake.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type net from "node:net";
import {
  issueLeafCertificate,
  loadOrCreateCa,
} from "../packageProxy/certificateAuthority.ts";

export const FORGEJO_FAKE_HOST = "git.example.test";
export const FORGEJO_FAKE_TOKEN = "fake-forgejo-token-0001";
export const FORGEJO_FAKE_USER = { login: "fake-forgejo-user", id: 7 };

export interface SeenForgejoRequest {
  method: string;
  /** The request target as sent: path and query. */
  url: string;
  host: string | undefined;
  /** TLS server name the client asked for. */
  servername: string | undefined;
  authorization: string | undefined;
  accept: string | undefined;
  contentType: string | undefined;
  body: string;
}

export type ForgejoResponder = (
  request: SeenForgejoRequest,
  res: ServerResponse,
) => void;

export interface ForgejoFake {
  endpoint: { connect: { host: string; port: number }; ca: string };
  seen: SeenForgejoRequest[];
  /** Answers every later request with `responder` until `reset`. */
  respond(responder: ForgejoResponder): void;
  /** Parks the next request; `closed` once its client went away. */
  hold(): {
    arrived: Promise<void>;
    closed: Promise<void>;
    release(): void;
  };
  reset(): void;
  close(): Promise<void>;
}

/** A JSON answer with `status`. */
export function forgejoJson(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): ForgejoResponder {
  return (_request, res) => {
    const text = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(text),
      ...headers,
    });
    res.end(text);
  };
}

/** `bytes` as the body, in 1 MiB writes. */
export function forgejoBytes(
  status: number,
  bytes: Buffer,
  headers: Record<string, string> = {},
): ForgejoResponder {
  return (_request, res) => {
    res.writeHead(status, {
      "content-type": "application/octet-stream",
      "content-length": bytes.length,
      ...headers,
    });
    const step = 1024 * 1024;
    let at = 0;
    const write = (): void => {
      while (at < bytes.length) {
        const chunk = bytes.subarray(at, at + step);
        at += chunk.length;
        if (!res.write(chunk)) {
          res.once("drain", write);
          return;
        }
      }
      res.end();
    };
    res.on("error", () => {});
    write();
  };
}

const defaultResponder: ForgejoResponder = (request, res) => {
  if (request.method === "GET" && request.url.endsWith("/api/v1/user")) {
    if (request.authorization === `token ${FORGEJO_FAKE_TOKEN}`)
      return forgejoJson(200, { ...FORGEJO_FAKE_USER, email: "" })(
        request,
        res,
      );
    return forgejoJson(401, { message: "token is required" })(request, res);
  }
  forgejoJson(200, { ok: true })(request, res);
};

export async function startForgejoFake(
  host = FORGEJO_FAKE_HOST,
): Promise<ForgejoFake> {
  const ca = await loadOrCreateCa();
  const leaf = issueLeafCertificate(ca, host);
  const seen: SeenForgejoRequest[] = [];
  let responder: ForgejoResponder = defaultResponder;
  const holds: Array<{
    arrived: () => void;
    closed: () => void;
    wait: Promise<void>;
  }> = [];
  const sockets = new Set<net.Socket>();
  const server = https.createServer(
    { key: leaf.keyPem, cert: leaf.certPem },
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const request: SeenForgejoRequest = {
          method: req.method ?? "",
          url: req.url ?? "",
          host: req.headers.host,
          servername: (req.socket as unknown as { servername?: string })
            .servername,
          authorization: req.headers.authorization,
          accept: req.headers.accept,
          contentType: req.headers["content-type"],
          body: Buffer.concat(chunks).toString("utf8"),
        };
        seen.push(request);
        const hold = holds.shift();
        if (hold) {
          res.on("close", hold.closed);
          hold.arrived();
          void hold.wait.then(() => {
            if (!res.destroyed) responder(request, res);
          });
          return;
        }
        responder(request, res);
      });
    },
  );
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as net.AddressInfo).port;
  return {
    endpoint: { connect: { host: "127.0.0.1", port }, ca: ca.certPem },
    seen,
    respond(next) {
      responder = next;
    },
    hold() {
      let arrived!: () => void;
      let closed!: () => void;
      let release!: () => void;
      const hold = {
        arrived: new Promise<void>((resolve) => (arrived = resolve)),
        closed: new Promise<void>((resolve) => (closed = resolve)),
        wait: new Promise<void>((resolve) => (release = resolve)),
      };
      holds.push({ arrived, closed, wait: hold.wait });
      return { arrived: hold.arrived, closed: hold.closed, release };
    },
    reset() {
      seen.length = 0;
      holds.length = 0;
      responder = defaultResponder;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

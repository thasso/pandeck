/** Loopback HTTPS with a fixture CA in Vitest's disposable data directory. */
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import type { TLSSocket } from "node:tls";
import {
  issueLeafCertificate,
  loadOrCreateCa,
} from "../packageProxy/certificateAuthority.ts";

export const CODER_HOST = "coder.example.test";
export const CODER_ORIGIN = `https://${CODER_HOST}:8443`;
export const CODER_CANARY = "SECRET-CANARY";
export const CODER_TOKEN = "fixture-coder-session-token";
export const CODER_OWNER = "11111111-1111-4111-8111-111111111111";
export const CODER_OTHER = "22222222-2222-4222-8222-222222222222";

interface SeenRequest {
  method: string;
  path: string;
  host: string | undefined;
  servername: string | undefined;
  token: string | string[] | undefined;
  authorization: string | undefined;
  body: string;
}

type Responder = (request: SeenRequest, res: ServerResponse) => void;

export function coderReply(status: number, body: unknown): Responder {
  return (_request, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
}

export async function startCoderFake() {
  const ca = await loadOrCreateCa();
  const leaf = issueLeafCertificate(ca, CODER_HOST);
  const seen: SeenRequest[] = [];
  const sockets = new Set<Duplex>();
  const fallback: Responder = (request, res) => {
    const answer =
      request.method === "GET" && request.path === "/api/v2/users/me";
    if (!answer)
      return coderReply(404, { message: CODER_CANARY })(request, res);
    if (request.token !== CODER_TOKEN)
      return coderReply(401, { message: CODER_CANARY })(request, res);
    coderReply(200, {
      id: CODER_OWNER,
      username: "fixture-owner",
      email: CODER_CANARY,
    })(request, res);
  };
  let responder = fallback;
  const server = https.createServer(
    { cert: leaf.certPem, key: leaf.keyPem },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (part: Buffer) => chunks.push(part));
      req.on("end", () => {
        const request: SeenRequest = {
          method: req.method ?? "",
          path: req.url ?? "",
          host: req.headers.host,
          servername: (req.socket as TLSSocket & { servername?: string })
            .servername,
          token: req.headers["coder-session-token"],
          authorization: req.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        seen.push(request);
        responder(request, res);
      });
    },
  );
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No fake Coder port");
  let closed: Promise<unknown> | undefined;
  function stopAccepting() {
    if (closed) return;
    closed = once(server, "close");
    server.close();
  }
  return {
    endpoint: {
      connect: { host: "127.0.0.1", port: address.port },
      ca: ca.certPem,
    },
    seen,
    respond(next: Responder) {
      responder = next;
    },
    reset() {
      seen.length = 0;
      responder = fallback;
    },
    stopAccepting,
    async close() {
      stopAccepting();
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

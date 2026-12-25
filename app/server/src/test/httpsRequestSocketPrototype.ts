import { once } from "node:events";
import https from "node:https";
import type { AddressInfo, Socket } from "node:net";

interface TlsMaterial {
  serverKeyPem: string;
  serverCertPem: string;
  caCertPem: string;
}

/** The prototype that owns the actual listening HTTPS request socket. */
export async function httpsRequestSocketPrototype(
  tls: TlsMaterial,
): Promise<Socket> {
  // Bun supplies its own setTimeout on this prototype. Spying on net.Socket
  // (or sampling an outbound TLS socket) can miss every watchdog call.
  let prototype: Socket | undefined;
  const server = https.createServer(
    { key: tls.serverKeyPem, cert: tls.serverCertPem },
    (req, res) => {
      prototype = Object.getPrototypeOf(req.socket) as Socket;
      res.end();
    },
  );
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => {
      https
        .get(
          { host: "127.0.0.1", port, ca: tls.caCertPem, agent: false },
          (res) => {
            res.on("error", reject);
            res.on("end", resolve);
            res.resume();
          },
        )
        .on("error", reject);
    });
    if (!prototype)
      throw new Error("HTTPS prototype probe did not see a request");
    return prototype;
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

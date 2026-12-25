import { once } from "node:events";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import tls from "node:tls";

/** Handed Bun HTTP requests can miss the abort/close of their actual socket. */
export function onIncompleteRequestClose(
  req: IncomingMessage,
  cut: () => void,
): void {
  const socket = req.socket;
  let settled = false;
  const clear = () => {
    settled = true;
    req.off("end", clear);
    req.off("aborted", closed);
    req.off("close", closed);
    socket.off("close", closed);
  };
  const closed = () => {
    // Node can emit the request abort inside the socket's close dispatch.
    // Removing a listener already in that dispatch does not cancel its call.
    if (settled) return;
    clear();
    if (!req.complete) cut();
  };
  req.once("end", clear);
  req.once("aborted", closed);
  req.once("close", closed);
  socket.once("close", closed);
}

/** A real TLS listener that gives its decrypted sockets to an HTTP parser. */
export async function listenHandedHttps(
  parser: Server,
  options: tls.TlsOptions,
  hooks: {
    connection?: (socket: Socket) => void;
    secureConnection?: (socket: tls.TLSSocket) => void;
  } = {},
) {
  const sockets = new Set<Socket>();
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  };
  const listener = tls.createServer(options, (socket) => {
    track(socket);
    hooks.secureConnection?.(socket);
    parser.emit("connection", socket);
  });
  listener.on("connection", (socket: Socket) => {
    track(socket);
    hooks.connection?.(socket);
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = (listener.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        listener.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        parser.close();
      }),
  };
}

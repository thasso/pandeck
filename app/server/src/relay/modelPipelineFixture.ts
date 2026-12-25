import http from "node:http";
import net from "node:net";
import { createModelLifecycle } from "./modelLifecycle.ts";
import { createModelPipeline } from "./modelPipeline.ts";

const cleanups: (() => void)[] = [];
export function closePipelineFixture(): void {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

interface Seen {
  url: string;
  at: number;
  /** Whether an earlier response was still unfinished when it came. */
  overlapped: boolean;
  body: string;
}

/** D38's configured values: head 1000 ms, request 1500 ms, checked every 50. */
export const D38_TIMEOUTS = {
  headersTimeout: 1_000,
  requestTimeout: 1_500,
  connectionsCheckingInterval: 50,
};

export async function rig(options: {
  gate: boolean;
  answerMs?: number;
  /** The relay's own lifecycle, as on Bun; `arrivals: false` is the pre-D38 wiring. */
  lifecycle?: { arrivals: boolean };
}) {
  const seen: Seen[] = [];
  const finished: number[] = [];
  let running = 0;
  const model = http.createServer(
    options.lifecycle ? D38_TIMEOUTS : {},
    (req, res) => {
      const entry: Seen = {
        url: req.url ?? "",
        at: performance.now(),
        overlapped: running > 0,
        body: "",
      };
      seen.push(entry);
      running++;
      req.on("data", (chunk: Buffer) => (entry.body += chunk.toString()));
      req.on("end", () => {
        setTimeout(() => {
          res.end(`answer${req.url}|${entry.body}`);
        }, options.answerMs ?? 50);
      });
      res.on("finish", () => {
        running--;
        finished.push(performance.now());
      });
    },
  );
  model.on("clientError", (_err, socket) => socket.destroy());
  model.emit("listening");
  const pipeline = options.gate ? createModelPipeline(model) : undefined;
  const lifecycle = options.lifecycle
    ? createModelLifecycle(model, true)
    : undefined;
  if (lifecycle) cleanups.push(() => lifecycle.close());
  model.on("connection", (socket: net.Socket) => {
    const arrivals = pipeline?.watch(socket);
    lifecycle?.watch(
      socket,
      performance.now(),
      options.lifecycle?.arrivals ? arrivals : undefined,
    );
  });
  const sockets = new Set<net.Socket>();
  const listener = net.createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    // Node's parser reads a socket's handle directly unless another reader
    // took it; marked taken, it reads through `data` events, as Bun's
    // handed-on parser does, so the gate sees what the parser gets.
    (
      socket as unknown as { _handle: { _consumed?: boolean } }
    )._handle._consumed = true;
    // The sniff: the first bytes, then the hand-on.
    socket.once("data", (first) => {
      socket.pause();
      socket.unshift(first);
      model.emit("connection", socket);
      socket.resume();
    });
  });
  await new Promise<void>((resolve) =>
    listener.listen(0, "127.0.0.1", () => resolve()),
  );
  cleanups.push(() => {
    model.close();
    for (const socket of sockets) socket.destroy();
    listener.close();
  });
  const port = (listener.address() as net.AddressInfo).port;
  const dial = async () => {
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    let got = "";
    socket.on("data", (data: Buffer) => (got += data.toString("latin1")));
    let closedAt: number | undefined;
    socket.on("close", () => (closedAt = performance.now()));
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    cleanups.push(() => socket.destroy());
    return { socket, got: () => got, closedAt: () => closedAt };
  };
  return { seen, finished, dial };
}

export const until = async (check: () => boolean, ms = 3_000) => {
  const t0 = performance.now();
  while (!check()) {
    if (performance.now() - t0 > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
export const answers = (got: string) =>
  got.match(/answer[^\r\n]*?\|[a-z]*/g) ?? [];
export const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;

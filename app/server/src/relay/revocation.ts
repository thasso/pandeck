/** Only admission on a fresh enrolled TLS socket can stop the relay. */
import tls from "node:tls";
import { headerValues, parseResponseHead } from "./pushFraming.ts";

const PROBE_MS = 3_000;
const MIN_INTERVAL_MS = 2_000;
const MAX_REPLY = 1024;
const REVOKED = "client_revoked";
const MODEL_BODY = Buffer.from(`{"error":"${REVOKED}"}`);
// An admission-only dialer speaks the original gateway-client major. It
// never sends a method and closes as soon as the first frame is decided.
const HELLO_HEADER = Buffer.from(
  JSON.stringify({
    type: "hello",
    version: "gateway-client/1.0",
    workerId: "relay-admission",
  }),
);
const HELLO = Buffer.alloc(8 + HELLO_HEADER.length);
HELLO.writeUInt32BE(HELLO_HEADER.length);
HELLO_HEADER.copy(HELLO, 8);

type Admission = "revoked" | "admitted" | "inconclusive";
/** undefined means the answer is not complete yet. */
function modelAdmission(bytes: Buffer): Admission | undefined {
  const head = parseResponseHead(bytes);
  if (head.state === "partial") return undefined;
  if (head.state !== "done" || head.status !== 403) return "inconclusive";
  const field = (name: string, value: string): boolean => {
    const values = headerValues(head.rawHeaders, name);
    return values.length === 1 && values[0] === value;
  };
  if (
    !field("content-type", "application/json") ||
    !field("content-length", String(MODEL_BODY.length)) ||
    headerValues(head.rawHeaders, "transfer-encoding").length > 0
  )
    return "inconclusive";
  const body = bytes.subarray(head.end);
  if (body.length < MODEL_BODY.length) return undefined;
  return body.equals(MODEL_BODY) ? "revoked" : "inconclusive";
}

function clientAdmission(bytes: Buffer): Admission | undefined {
  if (bytes.length < 8) return undefined;
  const size = bytes.readUInt32BE(0);
  if (!size || size > MAX_REPLY - 8 || bytes.readUInt32BE(4) !== 0)
    return "inconclusive";
  if (bytes.length < 8 + size) return undefined;
  try {
    const head = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(8, 8 + size),
      ),
    ) as {
      type?: unknown;
      reason?: unknown;
      version?: unknown;
    } | null;
    if (
      typeof head?.version !== "string" ||
      !/^gateway-client\/1\.(0|[1-9]\d{0,8})$/.test(head.version)
    )
      return "inconclusive";
    if (head.type === "welcome") return "admitted";
    if (head.type === "refused" && head.reason === REVOKED) return "revoked";
    return "inconclusive";
  } catch {
    return "inconclusive";
  }
}

function admissionReader(read: (bytes: Buffer) => Admission | undefined) {
  let bytes = Buffer.alloc(0);
  return (chunk: Buffer): Admission | undefined => {
    if (chunk.length + bytes.length > MAX_REPLY) return "inconclusive";
    bytes = Buffer.concat([bytes, chunk]);
    return read(bytes);
  };
}

function probe(
  options: tls.ConnectionOptions,
  port: number,
  kind: "model" | "client",
  stop: AbortSignal,
): Promise<Admission> {
  return new Promise((resolve) => {
    if (stop.aborted) return resolve("inconclusive");
    let socket: tls.TLSSocket;
    try {
      // Do not inherit a process-wide TLS verification override.
      socket = tls.connect({ ...options, port, rejectUnauthorized: true });
    } catch {
      return resolve("inconclusive");
    }
    let done = false;
    const read = admissionReader(
      kind === "client" ? clientAdmission : modelAdmission,
    );
    const finish = (answer: Admission): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop.removeEventListener("abort", cancel);
      socket.destroy();
      resolve(answer);
    };
    const cancel = (): void => finish("inconclusive");
    const timer = setTimeout(cancel, PROBE_MS);
    timer.unref();
    stop.addEventListener("abort", cancel, { once: true });
    socket.on("error", cancel);
    socket.on("close", cancel);
    socket.on("end", cancel);
    socket.once("secureConnect", () => {
      if (!socket.authorized) return cancel();
      if (kind === "client") socket.write(HELLO);
      // On the model port send no HTTP at all. A provider cannot answer a
      // request that the edge never received, even with an identical 403.
    });
    socket.on("data", (chunk: Buffer) => {
      if (done) return;
      if (!socket.authorized) return cancel();
      const answer = read(chunk);
      if (answer !== undefined) finish(answer);
    });
  });
}

/**
 * Startup checks the client port first. An application 403 or transport
 * close can prompt a check of both ports, but does not prove revocation.
 * At most one check runs at a time, plus one coalesced recheck.
 */
export function watchRevocation(
  tlsOptions: tls.ConnectionOptions,
  ports: { modelPort: number; clientPort: number },
  revoked: () => void,
) {
  let stopped = false;
  let active: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checkBoth = false;
  let nextAt = 0;
  const close = (): void => {
    stopped = true;
    clearTimeout(timer);
    active?.abort();
  };
  const decide = (answer: Admission): void => {
    if (answer !== "revoked" || stopped) return;
    close();
    revoked();
  };
  const schedule = (): void => {
    if (stopped || timer || active) return;
    timer = setTimeout(
      () => {
        timer = undefined;
        const run = new AbortController();
        active = run;
        const both = checkBoth;
        checkBoth = false;
        nextAt = performance.now() + MIN_INTERVAL_MS;
        const model = () =>
          probe(tlsOptions, ports.modelPort, "model", run.signal).then(decide);
        const client = probe(
          tlsOptions,
          ports.clientPort,
          "client",
          run.signal,
        );
        // Healthy startup doesn't open a request-free model connection. If
        // the client port can't decide admission, the model port still can.
        const checks = both
          ? Promise.all([model(), client.then(decide)])
          : client.then((answer) =>
              answer === "inconclusive" ? model() : decide(answer),
            );
        void checks.then(() => {
          active = undefined;
          if (checkBoth) schedule();
        });
      },
      Math.max(0, nextAt - performance.now()),
    );
    timer.unref();
  };
  const check = (): void => {
    checkBoth = true;
    schedule();
  };
  /** Inspect only the bounded first frame. The pipe still owns flow control. */
  const observeClient = (socket: tls.TLSSocket): void => {
    const read = admissionReader(clientAdmission);
    const first = (chunk: Buffer): void => {
      const answer =
        !stopped && socket.authorized ? read(chunk) : "inconclusive";
      if (answer === undefined) return;
      socket.off("data", first);
      decide(answer);
    };
    // Record a refusal before the local client can close on receiving it.
    socket.prependListener("data", first);
  };
  return { start: schedule, check, close, observeClient };
}

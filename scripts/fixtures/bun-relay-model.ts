/**
 * The relay's handed-on model sockets under the packaged runtime (D39):
 * F044 pipelining, F041 accept-anchored first-message clocks (D35), F017-G2
 * keep-alive through a partial next head (D22), D38 held-message clocks
 * from arrival, and F050's rows on the shipping `relay.js run` entry
 * (`phaseShippingRelay`). `bun-git-push.ts` runs it in its own bundle (the
 * V7 build), in `model` mode alone and in every `quick` and `gate` run.
 *
 * The relay is the production `startRelay`, sniff, lifecycle and pipeline
 * gate included, in this process; only the edge is a stand-in: an mTLS
 * HTTP server answering every model request with `answer<path>`, after
 * 2500 ms for a path holding `slow25`, 300 ms for `slow`, else at once. Its
 * CA and keys are generated here per run, live only in this process and
 * the run's own directory, and are never printed.
 *
 * Windows are the configured deadline, from its anchor (the client's
 * connect, or the held message's write), to the deadline plus one check
 * interval and 250 ms of scheduling, as the D16 rows; a close before the
 * deadline less 20 ms fails. Rows report times and counts only.
 */
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import tls from "node:tls";
import {
  edgeTlsFor,
  issueClientCertificate,
} from "../../app/server/src/gateway/x509.ts";
import { startRelay } from "../../app/server/src/relay/relay.ts";

interface Timeouts {
  headersTimeout: number;
  requestTimeout: number;
  keepAliveTimeout: number;
  connectionsCheckingInterval: number;
}

/** The R1 probe's configured values (D38: 2000 / 3000, checked every 50). */
const ANCHOR: Timeouts = {
  headersTimeout: 2_000,
  requestTimeout: 3_000,
  keepAliveTimeout: 5_000,
  connectionsCheckingInterval: 50,
};
/** G2: keep-alive (500 + Bun's 1000 buffer) ends before the head's 5000. */
const KEPT_ALIVE: Timeouts = {
  headersTimeout: 5_000,
  requestTimeout: 20_000,
  keepAliveTimeout: 500,
  connectionsCheckingInterval: 50,
};
const LATE_MS = 250;
const EARLY_MS = 20;

export interface ModelRow {
  row: string;
  ok: boolean;
  [field: string]: unknown;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const delayOf = (url = "") =>
  url.includes("slow25") ? 2_500 : url.includes("slow") ? 300 : 0;
const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`;

/** The stand-in edge: mTLS, answering each model request by its path. */
async function standInEdge(dir: string) {
  const state = edgeTlsFor(["127.0.0.1", "localhost"], undefined);
  const model = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      setTimeout(() => {
        const body = req.url?.startsWith("/relay/observations")
          ? JSON.stringify({ ack: 0 })
          : `answer${req.url}`;
        res.writeHead(200, {
          "content-length": String(Buffer.byteLength(body)),
        });
        res.end(body);
      }, delayOf(req.url));
    });
  });
  model.emit("listening");
  const edge = tls.createServer(
    {
      key: state.serverKeyPem,
      cert: state.serverCertPem,
      ca: state.caCertPem,
      requestCert: true,
      rejectUnauthorized: true,
      ALPNProtocols: ["http/1.1"],
    },
    (socket) => model.emit("connection", socket),
  );
  edge.on("tlsClientError", () => {});
  await new Promise<void>((resolve) =>
    edge.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (edge.address() as net.AddressInfo).port;
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const cert = issueClientCertificate(state, "c_model", key.publicKey);
  writeFileSync(
    join(dir, "client-key.pem"),
    key.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    { mode: 0o600 },
  );
  writeFileSync(join(dir, "client-cert.pem"), cert.certificatePem);
  writeFileSync(join(dir, "gateway-ca.pem"), state.caCertPem);
  writeFileSync(
    join(dir, "edge.json"),
    JSON.stringify({
      host: "127.0.0.1",
      clientId: "c_model",
      modelPort: port,
      clientPort: 1,
    }),
  );
  return {
    close: () =>
      new Promise<void>((resolve) => {
        model.closeAllConnections();
        edge.close(() => resolve());
      }),
  };
}

function dial(port: number) {
  const socket = net.connect(port, "127.0.0.1");
  socket.on("error", () => {});
  let got = "";
  /**
   * D52: when each answer arrived, stamped by the `data` event that
   * completed its `answer/<name>` body, never by the polling wait below.
   */
  const answerAt: number[] = [];
  socket.on("data", (data: Buffer) => {
    const at = performance.now();
    got += data.toString("latin1");
    const count = (got.match(/answer\/[a-z0-9]+/g) ?? []).length;
    while (answerAt.length < count) answerAt.push(at);
  });
  let closedAt: number | undefined;
  socket.on("close", () => (closedAt = performance.now()));
  const connected = new Promise<number>((resolve) =>
    socket.once("connect", () => resolve(performance.now())),
  );
  return {
    socket,
    connected,
    answerAt,
    text: () => got,
    answers: () => got.match(/answer\/[a-z0-9]+/g) ?? [],
    async closed(from: number, ms: number): Promise<number | null> {
      const until = performance.now() + ms;
      while (closedAt === undefined && performance.now() < until)
        await sleep(5);
      return closedAt === undefined ? null : Math.round(closedAt - from);
    },
    async answered(count: number, ms: number): Promise<string[]> {
      const until = performance.now() + ms;
      while ((got.match(/answer\//g) ?? []).length < count)
        if (performance.now() > until) break;
        else await sleep(5);
      return got.match(/answer\/[a-z0-9]+/g) ?? [];
    },
  };
}

const within = (ms: number | null, deadline: number, interval: number) =>
  ms !== null &&
  ms >= deadline - EARLY_MS &&
  ms <= deadline + interval + LATE_MS;

/** Runs every row on two fresh relays; returns the rows, each with `ok`. */
export async function phaseRelayModel(work: string): Promise<ModelRow[]> {
  const dir = mkdtempSync(join(work, "relay-model-"));
  const edge = await standInEdge(dir);
  const rows: ModelRow[] = [];
  let n = 0;
  const relayWith = (modelTimeouts: Timeouts) =>
    startRelay({
      stateDir: dir,
      port: 0,
      socketPath: join(dir, `r${n++}.sock`),
      log: () => {},
      drainMs: 50,
      flushMs: 1_000,
      observations: { retryMs: 10, retryMaxMs: 20, responseMs: 250 },
      modelTimeouts,
    });
  try {
    const relay = await relayWith(ANCHOR);
    const interval = ANCHOR.connectionsCheckingInterval;
    /** F041 (D35): the first message's clocks run from the accept. */
    const anchored = async (
      row: string,
      deadline: number,
      script: (d: ReturnType<typeof dial>) => Promise<void>,
    ) => {
      const d = dial(relay.port);
      const t0 = await d.connected;
      await script(d);
      const closedMs = await d.closed(t0, deadline + 2_000);
      d.socket.destroy();
      rows.push({
        row,
        anchor: "accept",
        deadline,
        closedMs,
        ok: within(closedMs, deadline, interval),
      });
    };
    const partialHead = "GET /v1/models HTTP/1.1\r\nHost: x\r\n";
    const partialBody =
      "POST /v1/messages HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc";
    await anchored("F041-no-bytes", ANCHOR.headersTimeout, async () => {});
    await anchored(
      "F041-delayed-first-byte-partial-head",
      ANCHOR.headersTimeout,
      async (d) => {
        await sleep(1_500);
        d.socket.write(partialHead);
      },
    );
    await anchored(
      "F041-delayed-first-byte-partial-body",
      ANCHOR.requestTimeout,
      async (d) => {
        await sleep(1_500);
        d.socket.write(partialBody);
      },
    );
    await anchored(
      "F041-prefix-hold-partial-head",
      ANCHOR.headersTimeout,
      async (d) => {
        d.socket.write("POST /");
        await sleep(1_500);
        d.socket.write("v1/models HTTP/1.1\r\nHost: x\r\n");
      },
    );
    await anchored(
      "F041-delayed-prefix-hold-partial-head",
      ANCHOR.headersTimeout,
      async (d) => {
        await sleep(1_000);
        d.socket.write("POST /");
        await sleep(500);
        d.socket.write("v1/models HTTP/1.1\r\nHost: x\r\n");
      },
    );

    /** D38: a held message's clocks run from its arrival (its write). */
    const held = async (
      row: string,
      next: string,
      deadline: number,
      answers: string[],
    ) => {
      const d = dial(relay.port);
      await d.connected;
      d.socket.write(get("/slow25a"));
      await sleep(50);
      const sent = performance.now();
      d.socket.write(next);
      const closedMs = await d.closed(sent, deadline + 3_000);
      d.socket.destroy();
      rows.push({
        row,
        anchor: "arrival",
        deadline,
        closedMs,
        answers: d.answers(),
        ok:
          within(closedMs, deadline, interval) &&
          d.answers().join() === answers.join(),
      });
    };
    // 2000 ms from arrival is mid-answer (2500): lost, as natively.
    await held("D38-held-partial-head", partialHead, ANCHOR.headersTimeout, []);
    // 3000 ms from arrival is after the first answer (2500).
    await held("D38-held-partial-body", partialBody, ANCHOR.requestTimeout, [
      "answer/slow25a",
    ]);
    {
      const d = dial(relay.port);
      await d.connected;
      d.socket.write(get("/slow25a"));
      await sleep(50);
      d.socket.write(get("/b"));
      const got = await d.answered(2, 5_000);
      const closedMs = await d.closed(performance.now(), 200);
      d.socket.destroy();
      rows.push({
        row: "D38-control-whole-held",
        answers: got,
        closedMs,
        ok: got.join() === "answer/slow25a,answer/b" && closedMs === null,
      });
    }

    /** F044 (D24): every pipelined request answered, in order. */
    const pipelined = async (
      row: string,
      want: string[],
      script: (d: ReturnType<typeof dial>) => Promise<void>,
    ) => {
      const d = dial(relay.port);
      await d.connected;
      await script(d);
      const got = await d.answered(want.length, 4_000);
      d.socket.destroy();
      rows.push({ row, answers: got, ok: got.join() === want.join() });
    };
    await pipelined(
      "F044-two-one-write",
      ["answer/pa", "answer/pb"],
      async (d) => {
        d.socket.write(get("/pa") + get("/pb"));
      },
    );
    await pipelined(
      "F044-three-one-write",
      ["answer/qa", "answer/qb", "answer/qc"],
      async (d) => {
        d.socket.write(get("/qa") + get("/qb") + get("/qc"));
      },
    );
    await pipelined(
      "F044-three-across-sniff",
      ["answer/sa", "answer/sb", "answer/sc"],
      async (d) => {
        const all = get("/sa") + get("/sb") + get("/sc");
        d.socket.write(all.slice(0, 3));
        await sleep(30);
        d.socket.write(all.slice(3));
      },
    );
    await pipelined(
      "F044-second-during-slow-answer",
      ["answer/slowa", "answer/b"],
      async (d) => {
        d.socket.write(get("/slowa"));
        await sleep(50);
        d.socket.write(get("/b"));
      },
    );
    await relay.close();

    /** F017-G2 (D22): a partial next head keeps the keep-alive deadline. */
    const keptAlive = await relayWith(KEPT_ALIVE);
    {
      const d = dial(keptAlive.port);
      await d.connected;
      d.socket.write(get("/ka"));
      await d.answered(1, 3_000);
      // D52: the keep-alive clock's start is the answer's arrival event;
      // no answer, no start, and the row fails.
      const finished = d.answerAt[0];
      await sleep(200);
      d.socket.write("GET /v1/models HTTP/1.1\r\nHost: x\r\n");
      const deadline = KEPT_ALIVE.keepAliveTimeout + 1_000;
      const closedMs =
        finished === undefined
          ? null
          : await d.closed(finished, deadline + 3_000);
      d.socket.destroy();
      rows.push({
        row: "G2-kept-alive-partial-head",
        anchor: "answer",
        deadline,
        closedMs,
        ok: within(closedMs, deadline, KEPT_ALIVE.connectionsCheckingInterval),
      });
    }
    await keptAlive.close();
  } finally {
    await edge.close();
  }
  return rows;
}

/** Unanswered heads the shipping rows send, each with a GET behind it. */
const SHIPPING_REFUSED = [
  {
    row: "F050-shipping-http10-pipeline",
    head: "GET /ha HTTP/1.0\r\nHost: x\r\nConnection: keep-alive\r\n\r\n",
    status: "400",
  },
  {
    row: "F050-shipping-expect-pipeline",
    head: "POST /ea HTTP/1.1\r\nHost: x\r\nExpect: tea\r\nContent-Length: 1\r\n\r\na",
    status: "417",
  },
  {
    row: "F050-shipping-upgrade-pipeline",
    head: "GET /ua HTTP/1.1\r\nHost: x\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n",
    status: "400",
  },
  {
    row: "F050-shipping-refused-framing-pipeline",
    head: "GET /ra HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: gzip\r\n\r\n",
    status: "400",
  },
  {
    row: "F050-shipping-101-lines-pipeline",
    head: `GET /la HTTP/1.1\r\n${"X-L: 1\r\n".repeat(101)}\r\n`,
    status: "431",
  },
  {
    row: "F050-shipping-17KiB-head-pipeline",
    head: `GET /ka HTTP/1.1\r\nHost: x\r\nX-Big: ${"b".repeat(17 * 1024)}\r\n\r\n`,
    status: "431",
  },
] as const;

/** One shipping `relay.js run` child and what its output said. */
async function shippingRelay(dir: string, entry: string, name: string) {
  const socketPath = join(dir, `${name}.sock`);
  const child = spawn(
    process.execPath,
    [entry, "run", "--state-dir", dir, "--port", "0", "--socket", socketPath],
    {
      cwd: dir,
      env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let exit: { code: number | null; signal: string | null } | undefined;
  const exited = new Promise<void>((resolve) =>
    child.once("exit", (code, signal) => {
      exit = { code, signal };
      resolve();
    }),
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const alive = () => exit === undefined;
  let port: number | undefined;
  for (const until = performance.now() + 15_000; alive(); await sleep(10)) {
    const match = /model on 127\.0\.0\.1:(\d+)/.exec(output);
    if (match) {
      port = Number(match[1]);
      break;
    }
    if (performance.now() > until) break;
  }
  return {
    port,
    socketPath,
    exited,
    alive,
    exit: () => exit,
    assigned: () => (output.match(/ERR_HTTP_SOCKET_ASSIGNED/g) ?? []).length,
    async stop() {
      if (alive()) child.kill("SIGTERM");
      await Promise.race([exited, sleep(5_000)]);
      if (alive()) {
        child.kill("SIGKILL");
        await exited;
      }
    },
  };
}

/**
 * F050 on the shipping entry: the `relay.js` the package ships, bundled by
 * the check script with the package's own call, run as `relay.js run` in a
 * child of its own with nothing added (no exception handler, its own
 * allocator guard) against the stand-in edge. Before F050's correction, a GET
 * with a body and a GET behind it in one write ended that process with
 * "Socket already assigned". One child takes the control, F050's own input
 * coalesced and split behind a running answer, then a fresh connection and
 * its client-protocol socket; every sibling class gets a child of its own,
 * then one fresh request on it. Every row requires its child still running.
 * Counts and statuses only: the output is never printed, only searched for
 * that error's code.
 */
export async function phaseShippingRelay(
  work: string,
  entry: string,
): Promise<ModelRow[]> {
  const dir = mkdtempSync(join(work, "relay-shipping-"));
  const edge = await standInEdge(dir);
  const rows: ModelRow[] = [];
  const children: Awaited<ReturnType<typeof shippingRelay>>[] = [];
  const start = async (name: string) => {
    const relay = await shippingRelay(dir, entry, name);
    children.push(relay);
    if (relay.port === undefined)
      rows.push({ row: `${name}-ready`, exit: relay.exit(), ok: false });
    return relay;
  };

  /** One connection's exchange; the row holds only if the child lives. */
  const exchange = async (
    relay: Awaited<ReturnType<typeof shippingRelay>>,
    row: string,
    want: string[],
    script: (d: ReturnType<typeof dial>) => Promise<void>,
    status?: string,
  ) => {
    const d = dial(relay.port!);
    await Promise.race([d.connected, relay.exited]);
    if (relay.alive()) await script(d);
    const got = await d.answered(want.length, 4_000);
    const closedMs = status
      ? await d.closed(performance.now(), 2_000)
      : undefined;
    const statusLine = /^HTTP\/1\.1 (\d{3})/.exec(d.text())?.[1] ?? null;
    d.socket.destroy();
    // Long enough for an exception from those bytes to end the child.
    await Promise.race([sleep(300), relay.exited]);
    rows.push({
      row,
      answers: got,
      ...(status ? { statusLine, closed: closedMs !== null } : {}),
      alive: relay.alive(),
      assigned: relay.assigned(),
      exit: relay.exit(),
      ok:
        relay.alive() &&
        relay.assigned() === 0 &&
        got.join() === want.join() &&
        (!status || (statusLine === status && closedMs !== null)),
    });
  };
  const write = (bytes: string) => (d: ReturnType<typeof dial>) =>
    Promise.resolve(void d.socket.write(bytes));

  try {
    const main = await start("F050-shipping");
    if (main.port !== undefined) {
      await exchange(
        main,
        "F050-shipping-control",
        ["answer/ca", "answer/cb"],
        write(get("/ca") + get("/cb")),
      );
      // F050 itself: answered in order, as by a listening server.
      await exchange(
        main,
        "F050-shipping-get-body-pipeline",
        ["answer/ga", "answer/gb"],
        write(
          "GET /ga HTTP/1.1\r\nHost: x\r\nContent-Length: 3\r\n\r\nabc" +
            get("/gb"),
        ),
      );
      await exchange(
        main,
        "F050-shipping-get-body-split-behind-slow",
        ["answer/slowa", "answer/gd", "answer/ge"],
        async (d) => {
          d.socket.write(get("/slowa"));
          await sleep(50);
          const all =
            "GET /gd HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n" +
            get("/ge");
          const headEnd = all.indexOf("\r\n\r\n") + 4;
          let from = 0;
          for (const cut of [20, headEnd, headEnd + 4, all.length]) {
            d.socket.write(all.slice(from, cut));
            from = cut;
            await sleep(15);
          }
        },
      );
      await exchange(
        main,
        "F050-shipping-fresh-connection",
        ["answer/fresh"],
        write(get("/fresh")),
      );
      const control = net.connect(main.socketPath);
      const opened = await Promise.race([
        new Promise<boolean>((resolve) => {
          control.once("connect", () => resolve(true));
          control.once("error", () => resolve(false));
        }),
        sleep(2_000).then(() => false),
      ]);
      control.destroy();
      rows.push({
        row: "F050-shipping-client-protocol-socket",
        opened,
        alive: main.alive(),
        ok: opened && main.alive(),
      });
    }

    /** A sibling class on a child of its own, then a fresh request on it. */
    const sibling = async (
      row: string,
      script: (d: ReturnType<typeof dial>) => Promise<void>,
      status?: string,
    ) => {
      const relay = await start(row);
      if (relay.port === undefined) return;
      await exchange(relay, row, [], script, status);
      await exchange(
        relay,
        `${row}-then-fresh`,
        ["answer/after"],
        write(get("/after")),
      );
      await relay.stop();
    };
    for (const one of SHIPPING_REFUSED)
      await sibling(one.row, write(one.head + get("/behind")), one.status);
    // A head with bare line feeds, then a GET in a later write.
    await sibling("F050-shipping-bare-lf-split", async (d) => {
      d.socket.write("GET /bl HTTP/1.1\nHost: x\n\n");
      await sleep(50);
      d.socket.write(get("/behind"));
    });
    // Mid-body: closed without an answer.
    await sibling("F050-shipping-bad-chunk-size", async (d) => {
      d.socket.write(
        "POST /bc HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n" +
          get("/behind"),
      );
      await d.closed(performance.now(), 2_000);
    });
  } finally {
    for (const relay of children) await relay.stop();
    await edge.close();
    rmSync(dir, { recursive: true, force: true });
  }
  return rows;
}

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { afterEach, test, vi } from "vitest";
import { startGateway } from "./gateway/gateway.ts";
import type { EdgeTls } from "./gateway/x509.ts";
import { startGatewayClientLink } from "./gatewayClientLink.ts";
import { enrollRelay, startRelay } from "./relay/relay.ts";
import { encodeControlFrame } from "./workerProtocol/codec.ts";
import { GATEWAY_CLIENT_VERSION } from "./gateway/clientMethods.ts";

const LINE = "this client was revoked on the gateway; re-enroll";
const open: Array<() => unknown> = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function listen(server: net.Server, where: number | string = 0) {
  open.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (typeof where === "number") server.listen(where, "127.0.0.1", resolve);
    else server.listen(where, resolve);
  });
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pd-revoke-"));
  open.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function usePorts(
  stateDir: string,
  ports: { modelPort?: number; clientPort?: number },
): void {
  const metadata = join(stateDir, "edge.json");
  writeFileSync(
    metadata,
    JSON.stringify({ ...JSON.parse(readFileSync(metadata, "utf8")), ...ports }),
  );
}

async function enrolled() {
  const gatewayDir = tempDir();
  const gateway = await startGateway({
    stateDir: gatewayDir,
    clients: {},
    log: () => {},
  });
  open.push(() => gateway.close());
  const edge = gateway.clients!;
  edge.registry.addUser("user");
  const stateDir = tempDir();
  const clientId = await enrollRelay({
    stateDir,
    host: "127.0.0.1",
    enrollPort: edge.enrollPort,
    caPem: edge.caPem,
    code: edge.registry.createCode("user", "machine"),
  });
  return {
    edge,
    clientId,
    gatewayDir,
    stateDir,
    socketPath: join(stateDir, "client.sock"),
  };
}

function relayCli(stateDir: string, socketPath: string) {
  const child = spawn(
    process.execPath,
    [
      ...(process.versions.bun ? [] : ["--import", "tsx"]),
      new URL("./relay/main.ts", import.meta.url).pathname,
      "run",
      "--state-dir",
      stateDir,
      "--port",
      "0",
      "--socket",
      socketPath,
    ],
    {
      env: { ...process.env, MIMALLOC_PURGE_DELAY: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  let status: number | null | undefined;
  child.stdout.on("data", (bytes: Buffer) => (output += bytes.toString()));
  child.stderr.on("data", (bytes: Buffer) => (output += bytes.toString()));
  const done = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      status = code;
      resolve(code);
    });
  });
  open.push(async () => {
    if (status === undefined) child.kill("SIGKILL");
    await done;
  });
  return { child, done, output: () => output, status: () => status };
}

async function waitForModelPort(
  run: ReturnType<typeof relayCli>,
): Promise<number> {
  let port = 0;
  await vi.waitFor(
    () => {
      const match = /model on 127\.0\.0\.1:(\d+)/.exec(run.output());
      assert.ok(match, run.output());
      port = Number(match[1]);
    },
    { timeout: 10_000 },
  );
  return port;
}

function reply(
  port: number,
  path: string,
): Promise<{ status: number | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: "127.0.0.1", port, path, agent: false },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
  });
}

for (const unavailable of ["clientPort", "modelPort"] as const) {
  test(`relay run exits 3 at startup when only the other port confirms revocation (${unavailable} resets)`, async () => {
    const { edge, clientId, stateDir, socketPath } = await enrolled();
    assert.equal(edge.registry.revoke(clientId), true);
    const reset = await listen(net.createServer((socket) => socket.destroy()));
    usePorts(stateDir, { [unavailable]: reset });

    const run = relayCli(stateDir, socketPath);
    assert.equal(await run.done, 3, run.output());
    assert.equal(run.output().split(LINE).length - 1, 1);
    assert.equal(existsSync(socketPath), false);
    assert.equal(
      readFileSync(`${socketPath}.revoked`, "utf8"),
      "client_revoked\n",
    );
    assert.equal(statSync(`${socketPath}.revoked`).mode & 0o777, 0o600);

    // This backend missed the original refusal and the entire lifetime of the relay.
    const link = startGatewayClientLink({
      socketPath,
      relayPort: 0,
      log: () => {},
    });
    open.push(() => link.close());
    assert.equal(await link.ready, false);
    assert.equal(link.connectionState(), "revoked");
  });
}

for (const failedStart of [false, true]) {
  test(`Pandeck recovers after re-enrollment ${failedStart ? "and a failed relay start" : "during overlapping startup"}`, async () => {
    const { edge, clientId, stateDir, socketPath } = await enrolled();
    const marker = `${socketPath}.revoked`;
    const log: string[] = [];
    const options = {
      stateDir,
      socketPath,
      port: 0,
      flushMs: 0,
      log: () => {},
    };
    assert.equal(edge.registry.revoke(clientId), true);
    const old = await startRelay(options);
    open.push(() => old.close());
    await old.revoked;
    await old.close();
    assert.equal(existsSync(marker), true);

    const replacement = await enrollRelay({
      stateDir,
      host: "127.0.0.1",
      enrollPort: edge.enrollPort,
      caPem: edge.caPem,
      code: edge.registry.createCode("user", "machine"),
    });
    assert.notEqual(replacement, clientId);
    // In the overlap case the relay start has begun but has not finished binding.
    const starting = failedStart ? undefined : startRelay(options);
    const link = startGatewayClientLink({
      socketPath,
      relayPort: 0,
      log: (line) => log.push(line),
    });
    open.push(() => link.close());
    assert.equal(await link.ready, false);
    assert.equal(link.connectionState(), "revoked");
    if (failedStart) {
      const port = await listen(net.createServer());
      await assert.rejects(startRelay({ ...options, port }), {
        code: "EADDRINUSE",
      });
      // A failed start must not clear the last relay's result or restart dials.
      await sleep(2_200);
      assert.equal(existsSync(marker), true);
      assert.equal(link.connectionState(), "revoked");
      assert.deepEqual(log, [LINE]);
    }

    const relay = await (starting ?? startRelay(options));
    open.push(() => relay.close());
    assert.equal(existsSync(marker), false);
    await vi.waitFor(() => assert.equal(link.connectionState(), "connected"), {
      timeout: 6_000,
    });
    assert.equal(await link.ready, true);
    assert.ok(log.includes(`ready as client ${replacement} of user user`));
  });
}

test("attached Pandeck and relay learn revocation after the existing link closes; neither keeps dialing", async () => {
  const { edge, clientId, stateDir, socketPath } = await enrolled();
  const run = relayCli(stateDir, socketPath);
  const link = startGatewayClientLink({
    socketPath,
    relayPort: await waitForModelPort(run),
    log: () => {},
  });
  open.push(() => link.close());
  assert.equal(await link.ready, true);
  assert.equal(link.connectionState(), "connected");

  assert.equal(edge.registry.revoke(clientId), true);
  await vi.waitFor(() => assert.equal(link.connectionState(), "revoked"), {
    timeout: 5_000,
  });
  assert.equal(await run.done, 3, run.output());
  assert.equal(run.output().split(LINE).length - 1, 1);
  // Even with a dial target there is no reconnect after terminal evidence.
  let dials = 0;
  await listen(
    net.createServer((socket) => {
      dials++;
      socket.destroy();
    }),
    socketPath,
  );
  await sleep(2_200);
  assert.equal(link.connectionState(), "revoked");
  assert.equal(dials, 0);
});

test("a verified refusal on the relay's client bridge does not depend on a second successful probe", async () => {
  const { gatewayDir, stateDir, socketPath } = await enrolled();
  const { serverKeyPem, serverCertPem, caCertPem } = JSON.parse(
    readFileSync(join(gatewayDir, "edge-tls.json"), "utf8"),
  ) as EdgeTls;
  const refusal = encodeControlFrame({
    type: "refused",
    version: GATEWAY_CLIENT_VERSION,
    reason: "client_revoked",
  });
  let hellos = 0;
  const clientPort = await listen(
    tls.createServer(
      {
        key: serverKeyPem,
        cert: serverCertPem,
        ca: caCertPem,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (socket) => {
        socket.on("error", () => {});
        socket.once("data", () => {
          switch (++hellos) {
            case 1:
              socket.end(
                encodeControlFrame({
                  type: "welcome",
                  version: GATEWAY_CLIENT_VERSION,
                }),
              );
              break;
            case 2:
              socket.end(refusal);
              break;
            default:
              socket.destroy();
          }
        });
      },
    ),
  );
  const modelPort = await listen(
    net.createServer((socket) => socket.destroy()),
  );
  usePorts(stateDir, { modelPort, clientPort });
  const relay = await startRelay({
    stateDir,
    socketPath,
    port: 0,
    flushMs: 0,
    log: () => {},
  });
  open.push(() => relay.close());
  await vi.waitFor(() => assert.equal(hellos, 1));

  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const local = net.connect(socketPath);
    open.push(() => local.destroy());
    local.on("error", reject);
    const chunks: Buffer[] = [];
    local.on("data", (chunk: Buffer) => chunks.push(chunk));
    local.on("end", () => resolve(Buffer.concat(chunks)));
    local.once("connect", () =>
      local.write(
        encodeControlFrame({
          type: "hello",
          version: GATEWAY_CLIENT_VERSION,
          workerId: "test",
        }),
      ),
    );
  });
  assert.deepEqual(bytes, refusal);
  await relay.revoked;
  assert.equal(hellos, 2);
});

test("client mode without a status file accepts the existing refused frame, not arbitrary refused text", async () => {
  const dir = tempDir();
  const socketPath = join(dir, "client.sock");
  // Even a symlink to exact status text must not replace a real refusal.
  const elsewhere = join(dir, "elsewhere");
  writeFileSync(elsewhere, "client_revoked\n", { mode: 0o600 });
  symlinkSync(elsewhere, `${socketPath}.revoked`);
  let dials = 0;
  await listen(
    net.createServer((socket) => {
      dials++;
      socket.once("data", () =>
        socket.end(
          encodeControlFrame({
            type: "refused",
            version: GATEWAY_CLIENT_VERSION,
            reason: dials === 1 ? "not client_revoked" : "client_revoked",
          }),
        ),
      );
    }),
    socketPath,
  );
  const link = startGatewayClientLink({
    socketPath,
    relayPort: 0,
    log: () => {},
  });
  open.push(() => link.close());
  assert.equal(await link.ready, false);
  assert.equal(link.connectionState(), "revoked");
  assert.equal(dials, 2);
});

test("an ordinary edge restart reconnects Pandeck without marking the client revoked", async () => {
  const { edge, gatewayDir, stateDir, socketPath } = await enrolled();
  const relay = await startRelay({
    stateDir,
    socketPath,
    port: 0,
    flushMs: 0,
    log: () => {},
  });
  open.push(() => relay.close());
  const link = startGatewayClientLink({
    socketPath,
    relayPort: relay.port,
    log: () => {},
  });
  open.push(() => link.close());
  assert.equal(await link.ready, true);

  await edge.close();
  await vi.waitFor(() => assert.equal(link.connectionState(), "connecting"));
  assert.equal((await reply(relay.port, "/mcp")).status, 502);
  const restarted = await startGateway({
    stateDir: gatewayDir,
    clients: { modelPort: edge.modelPort, clientPort: edge.clientPort },
    log: () => {},
  });
  open.push(() => restarted.close());
  await vi.waitFor(() => assert.equal(link.connectionState(), "connected"), {
    timeout: 5_000,
  });
  assert.equal(existsSync(`${socketPath}.revoked`), false);
});

test("relay run stays up on gateway resets and missing answers; local 502 does not make exit status 3", async () => {
  const { stateDir, socketPath } = await enrolled();
  const reset = await listen(net.createServer((socket) => socket.destroy()));
  const held = new Set<net.Socket>();
  const silent = await listen(
    net.createServer((socket) => {
      held.add(socket);
      socket.on("close", () => held.delete(socket));
      socket.on("error", () => {});
      socket.resume();
    }),
  );
  open.push(() => {
    for (const socket of held) socket.destroy();
  });
  usePorts(stateDir, { modelPort: reset, clientPort: silent });
  // A new run clears the old status instead of treating it as fresh proof.
  writeFileSync(`${socketPath}.revoked`, "client_revoked\n", { mode: 0o600 });
  const run = relayCli(stateDir, socketPath);
  const port = await waitForModelPort(run);
  assert.equal((await reply(port, "/mcp")).status, 502);
  await sleep(3_200); // The client's silent TLS probe has passed its 3 s deadline.
  assert.equal((await reply(port, "/mcp")).status, 502);
  assert.equal(run.status(), undefined, run.output());
  assert.equal(existsSync(`${socketPath}.revoked`), false);
  assert.doesNotMatch(run.output(), /re-enroll/);
  run.child.kill("SIGTERM");
  assert.equal(await run.done, 0, run.output());
});

const EXACT_BODY = '{"error":"client_revoked"}';
function jsonReply(code: number, body: string): string {
  return `HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`;
}

/** An mTLS test edge can send an identical application 403 without refusing admission. */
async function applicationForbidden() {
  const { gatewayDir, stateDir, socketPath } = await enrolled();
  const { serverKeyPem, serverCertPem, caCertPem } = JSON.parse(
    readFileSync(join(gatewayDir, "edge-tls.json"), "utf8"),
  ) as EdgeTls;
  let rejectPath: string | undefined;
  let confirm = false;
  let appRefusals = 0;
  let admissionChecks = 0;
  let reports = 0;
  const model = tls.createServer(
    {
      key: serverKeyPem,
      cert: serverCertPem,
      ca: caCertPem,
      requestCert: true,
      rejectUnauthorized: true,
      ALPNProtocols: ["pandeck-push/1", "http/1.1"],
    },
    (socket) => {
      const timer = setTimeout(() => {
        admissionChecks++;
        socket.end(
          confirm && appRefusals
            ? jsonReply(403, EXACT_BODY)
            : jsonReply(502, "{}"),
        );
      }, 200);
      socket.on("error", () => {});
      socket.once("close", () => clearTimeout(timer));
      let head = "";
      socket.on("data", (bytes: Buffer) => {
        if (socket.writableEnded) return;
        head += bytes.toString("latin1");
        if (!head.includes("\r\n\r\n")) return;
        clearTimeout(timer);
        const path = head.split(" ")[1];
        if (path === "/relay/observations") reports++;
        if (path === rejectPath) {
          appRefusals++;
          socket.end(jsonReply(403, EXACT_BODY));
        } else
          socket.end(
            jsonReply(path === "/relay/observations" ? 400 : 200, "{}"),
          );
      });
    },
  );
  model.on("tlsClientError", (_err, socket) => socket.destroy());
  usePorts(stateDir, {
    modelPort: await listen(model),
    clientPort: await listen(net.createServer((socket) => socket.destroy())),
  });
  const lines: string[] = [];
  const relay = await startRelay({
    stateDir,
    socketPath,
    port: 0,
    flushMs: 0,
    log: (line) => lines.push(line),
  });
  open.push(() => relay.close());
  // The verification at boot and the restart observation must finish before
  // any channel is allowed to see the explicit admission refusal.
  await vi.waitFor(() => assert.equal(admissionChecks, 1));
  await vi.waitFor(() => assert.equal(reports, 1));
  return {
    relay,
    lines,
    admissionChecks: () => admissionChecks,
    forbid(path: string | undefined, prove = false) {
      rejectPath = path;
      confirm = prove;
    },
  };
}

for (const path of [
  "/mcp",
  "/github-git/test/repo.git/info/refs",
  "/relay/observations",
]) {
  test(`a 403 on ${path} prompts fresh admission verification without swallowing the request's reply`, async () => {
    const { relay, forbid, lines } = await applicationForbidden();
    forbid(path, true);
    const answer = await reply(relay.port, path);
    if (path !== "/relay/observations") {
      assert.deepEqual(answer, { status: 403, text: EXACT_BODY });
    }
    // /relay/observations is blocked locally. Its fallback is sent by the
    // reporting transport, which receives the upstream 403 for this case.
    await relay.revoked;
    assert.equal(lines.filter((line) => line === LINE).length, 1);
  });
}

test("even an exact provider-shaped 403 body over authenticated model TLS is not revocation evidence", async () => {
  const { relay, forbid, lines, admissionChecks } =
    await applicationForbidden();
  forbid("/mcp");
  assert.deepEqual(await reply(relay.port, "/mcp"), {
    status: 403,
    text: EXACT_BODY,
  });
  await vi.waitFor(() => assert.equal(admissionChecks(), 2), {
    timeout: 5_000,
  });
  forbid(undefined);
  assert.equal((await reply(relay.port, "/mcp")).status, 200);
  assert.equal(lines.includes(LINE), false);
  assert.equal(existsSync(`${relay.socketPath}.revoked`), false);
});

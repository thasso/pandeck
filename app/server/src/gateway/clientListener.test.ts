/**
 * The edge's client listener (`clientListener.ts`, plan Task-1384): enrollment
 * with one-time codes, mutual TLS on the model and client ports with the
 * client checked per connection and per request, and leases scoped to their
 * client. Fake upstreams and fake token files under the test's `DATA_DIR`.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  X509Certificate,
} from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdir,
  mkdtemp,
  readFile,
  rmdir,
  writeFile,
  unlink,
  rename,
} from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { deferred } from "../test/deferred.ts";
import {
  CLAUDE_PATH,
  modelRequest as loopbackRequest,
  startFakeUpstreams,
  writeTokenFiles,
  type FakeUpstreams,
} from "../test/gatewayFixtures.ts";
import {
  encodeControlFrame,
  FrameDecoder,
  type Frame,
} from "../workerProtocol/codec.ts";
import {
  WorkerConnection,
  WorkerRequestError,
  type MethodHandler,
} from "../workerProtocol/connection.ts";
import { createCompatUpstream } from "./compatUpstream.ts";
import {
  APPLY_ANSWER_MAX_BYTES,
  CLIENT_METHODS,
  CLIENT_REVOKED,
  GATEWAY_CLIENT_PROTOCOL,
  FileAnswerRefusal,
  PREPARE_ANSWER_MAX_BYTES,
  decodeAccounts,
  decodeApplyAnswer,
  decodeCoderClientAnswer,
  decodeFileAnswer,
  decodeIntegrationStatus,
  decodePrepareAnswer,
  decodeScheduleWakeAttendedAnswer,
  decodeScheduleWakeProbe,
  decodeScheduleWakeReleaseAnswer,
  decodeScheduleWakeSetAnswer,
  decodeSettingsEventsFrame,
  decodeSettingsItemsAnswer,
  decodeSettingsSubscribeAnswer,
  decodeSettingsWriteAnswer,
  decodeSlackWatchAnswer,
  encodeClientMessage,
  encodeSettingsWriteRequest,
  type ClientCompatAccount,
  type ClientLoginAccount,
} from "./clientMethods.ts";
import { encodeAtlassianCredential } from "../gatewayTools/atlassian.ts";
import { createEdgeTools } from "../gatewayTools/index.ts";
import {
  ITEMS_INVALID,
  PROPOSAL_TOO_LARGE,
  RESULT_TOO_LARGE,
  STOPPED,
  TWO_PHASE_ONLY,
  applyAnswerWithinCap,
  prepareAnswerWithinCap,
  type ApplyAnswer,
} from "../gatewayTools/twoPhase.ts";
import type { JiraIssueMutationItemDisplay } from "@assistant/shared/jiraMutation";
import { checkJiraIssueItems } from "../jiraMutationCheck.ts";
import { checkJiraResult, mergeJiraResult } from "../jiraMutationResult.ts";
import { stubJiraFetch, type SeenJiraRequest } from "../test/jiraEdgeFetch.ts";
import { fakeJiraAnswer, isWrite } from "../test/jiraMutateFetch.ts";
import { decodeLeaseGranted, decodeLeaseRevoked } from "./controlMethods.ts";
import { startGateway, type RunningGateway } from "./gateway.ts";
import { socketEndpoint } from "../workerProtocol/unixSocketTransport.ts";
import { edgeTlsFor, issueClientCertificate, type EdgeTls } from "./x509.ts";
import { ClientRegistry } from "./clientRegistry.ts";
import {
  modelConnection,
  startClientListener,
  type ClientListenerOptions,
  type ModelDeadlines,
} from "./clientListener.ts";
import { gitPushRefusal } from "./gitPush.ts";
import { PUSH_ALPN, type GitPushEvent } from "./gitPushRoute.ts";
import { LeaseTable } from "./leases.ts";
import { UserOperationRefusal } from "./userOperations.ts";
import { ProfileRegistry } from "./profiles.ts";
import { openGatewayState } from "./state.ts";
import { EMPTY_COMPAT_ENDPOINT } from "./compatEndpoint.ts";
import type {
  GithubToken,
  IntegrationConnect,
  IntegrationRecord,
  IntegrationWrite,
  LoginDrivers,
  VaultPort,
} from "./vaultPort.ts";
import type { EdgeTools, IntegrationCheck, ToolAnswer } from "./edgeTools.ts";
import {
  FILE_BUSY,
  createFileBudget,
  createToolHost,
  type FileBudget,
} from "../gatewayTools/host.ts";
import {
  fixtureBytes,
  fixtureFileText,
  fixtureFileTool,
} from "../gatewayTools/fileFixtureTool.ts";
import {
  ToolError,
  type AtlassianToolDescriptor,
} from "../gatewayTools/descriptor.ts";
import { startGithubFake, type GithubFake } from "../test/githubFake.ts";
import {
  CODER_ORIGIN,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "../test/coderFake.ts";
import {
  ACTIVE,
  BUILDS,
  EXTEND,
  NEW_BUILD,
  PATH,
  SOURCE,
  WS,
  diagnostic,
  form,
  parameter,
  queued,
  serveCoderWrites,
  uuid,
  workspace,
} from "../test/coderWriteFixture.ts";
import { encodeCoderTokenRecord } from "./coderToken.ts";
import type { CoderClientRequest, CoderOp } from "../coderWire.ts";
import { forgejoJson, startForgejoFake } from "../test/forgejoFake.ts";
import { fakeSlackWatchCredential } from "../test/slackWatchFixture.ts";
import { encodeApiKeyRecord } from "./apiKeyRecord.ts";
import { encodeForgejoTokenRecord } from "./forgejoToken.ts";
import type { GithubApiLimits } from "./githubApi.ts";
import { encodeGithubPatRecord, githubPatKind } from "./githubPat.ts";
import {
  UPLOAD_BUSY,
  UPLOAD_EXPIRED,
  UPLOAD_INVALID,
  createUploadStore,
} from "../gatewayTools/uploads.ts";
type LoginDriverEvents = Parameters<NonNullable<LoginDrivers["claude"]>>[1];

/** What the helpers need: a gateway, or a listener started on its own. */
type Edge = Pick<RunningGateway, "clients">;

interface Identity {
  clientId: string;
  key: string;
  cert: string;
}

let upstreams: FakeUpstreams;
let claudeFile: string;
let clock = Date.now();
const open: { close(): unknown }[] = [];
const stateDirs = new WeakMap<RunningGateway, string>();

beforeAll(async () => {
  upstreams = await startFakeUpstreams();
  ({ claudeFile } = await writeTokenFiles());
});

afterEach(async () => {
  while (open.length) await open.pop()!.close();
  upstreams.reset();
  clock = Date.now();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(() => upstreams.close());

async function gatewayWithClients(
  loginDrivers?: LoginDrivers,
  logs?: string[],
  extra: { modelDeadlines?: ModelDeadlines; upstreams?: FakeUpstreams } = {},
): Promise<RunningGateway> {
  const stateDir = await mkdtemp(join(DATA_DIR, "client-listener-"));
  const gateway = await startGateway({
    stateDir,
    ...(loginDrivers ? { loginDrivers } : {}),
    ...(extra.modelDeadlines ? { modelDeadlines: extra.modelDeadlines } : {}),
    upstreams: (extra.upstreams ?? upstreams).overrides,
    now: () => clock,
    log: (line) => logs?.push(line),
    clients: {},
  });
  open.push(gateway);
  stateDirs.set(gateway, stateDir);
  const clients = gateway.clients!;
  clients.registry.addUser("u1");
  clients.registry.addUser("u2");
  clients.putAccount({
    id: "claude-a",
    provider: "claude",
    name: "Claude A",
    enabled: true,
    tokenFile: claudeFile,
    userId: "u1",
  });
  return gateway;
}

function postEnroll(
  gateway: Edge,
  body: object,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body);
    const request = https.request(
      {
        host: "127.0.0.1",
        port: gateway.clients!.enrollPort,
        ca: gateway.clients!.caPem,
        method: "POST",
        path: "/enroll",
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
              string,
              unknown
            >,
          }),
        );
      },
    );
    request.on("error", reject);
    request.end(text);
  });
}

function newKey() {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    key: pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    publicKeyPem: pair.publicKey.export({
      type: "spki",
      format: "pem",
    }) as string,
  };
}

async function enroll(
  gateway: Edge,
  userId = "u1",
  label = "test",
): Promise<Identity> {
  const code = gateway.clients!.registry.createCode(userId, label);
  const { key, publicKeyPem } = newKey();
  const { status, json } = await postEnroll(gateway, { code, publicKeyPem });
  assert.equal(status, 200);
  return {
    clientId: json.clientId as string,
    key,
    cert: json.certificatePem as string,
  };
}

function modelRequest(
  gateway: RunningGateway,
  identity: Partial<Identity> | undefined,
  token: string,
  agent: https.Agent | false = false,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: "127.0.0.1",
        port: gateway.clients!.modelPort,
        ca: gateway.clients!.caPem,
        ...(identity?.key ? { key: identity.key, cert: identity.cert } : {}),
        agent,
        method: "POST",
        path: CLAUDE_PATH,
        headers: { authorization: `Bearer ${token}` },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end('{"model":"fixture"}');
  });
}

async function dialClient(
  gateway: Edge,
  identity: Identity,
  pushes?: string[],
  payloads?: { method: string; json: unknown }[],
  protocol = GATEWAY_CLIENT_PROTOCOL,
  probe?: MethodHandler,
): Promise<WorkerConnection> {
  const socket = tls.connect({
    host: "127.0.0.1",
    port: gateway.clients!.clientPort,
    ca: gateway.clients!.caPem,
    key: identity.key,
    cert: identity.cert,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  const connection = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "test-client" },
    protocol,
    handlers: {
      ...Object.fromEntries(
        [
          CLIENT_METHODS.accountsChanged,
          CLIENT_METHODS.loginEvent,
          CLIENT_METHODS.toolsChanged,
          CLIENT_METHODS.settingsEvents,
        ].map((method) => [
          method,
          (payload: { json?: unknown }) => {
            pushes?.push(method);
            payloads?.push({ method, json: payload.json });
            return Promise.resolve(encodeClientMessage({}));
          },
        ]),
      ),
      ...(probe ? { [CLIENT_METHODS.scheduleWakeProbe]: probe } : {}),
    },
  });
  open.push({ close: () => connection.end("test done") });
  return connection;
}

async function grant(
  connection: WorkerConnection,
  accountId = "claude-a",
): Promise<{ leaseId: string; token: string }> {
  return decodeLeaseGranted(
    await connection.request(
      CLIENT_METHODS.grant,
      encodeClientMessage({ accountId, workerId: "local" }),
    ),
  );
}

/**
 * Shortens one port's TLS handshake timeout to 1 s, so a real-socket
 * exercise needs no ten-second wait; the production value stays covered by
 * the bounds test. The listener creates the model port's TLS server first,
 * then the client port's.
 */
function shortenHandshake(port: "model" | "client"): void {
  const createServer = tls.createServer;
  const target = port === "model" ? 0 : 1;
  let calls = 0;
  vi.spyOn(tls, "createServer").mockImplementation((options, listener) =>
    createServer(
      calls++ === target ? { ...options, handshakeTimeout: 1_000 } : options,
      listener,
    ),
  );
}

test("an enrollment code is used once, expires, and yields a certificate of the CA", async () => {
  const gateway = await gatewayWithClients();
  const registry = gateway.clients!.registry;
  const code = registry.createCode("u1", "devbox");
  const first = await postEnroll(gateway, {
    code,
    publicKeyPem: newKey().publicKeyPem,
  });
  assert.equal(first.status, 200);
  const cert = new X509Certificate(first.json.certificatePem as string);
  const ca = new X509Certificate(gateway.clients!.caPem);
  assert.ok(cert.checkIssued(ca) && cert.verify(ca.publicKey));
  assert.match(first.json.clientId as string, /^c_[A-Za-z0-9_-]{16}$/);
  assert.equal(cert.subject, `CN=${first.json.clientId as string}`);
  assert.equal(first.json.modelPort, gateway.clients!.modelPort);

  const again = await postEnroll(gateway, {
    code,
    publicKeyPem: newKey().publicKeyPem,
  });
  assert.equal(again.status, 403);

  const late = registry.createCode("u1", "late");
  clock += 16 * 60_000;
  const expired = await postEnroll(gateway, {
    code: late,
    publicKeyPem: newKey().publicKeyPem,
  });
  assert.equal(expired.status, 403);
  assert.equal(registry.clients().length, 1);
});

const REVOCATION_PROBES = {
  modelPort: Buffer.from("GET /mcp HTTP/1.1\r\nHost: localhost\r\n\r\n"),
  clientPort: encodeControlFrame({
    type: "hello",
    version: GATEWAY_CLIENT_PROTOCOL.version,
    workerId: "test-client",
  }),
};

/** All bytes up to close, with a bound even if the gateway never answers. */
async function probeRefusal(
  gateway: Edge,
  port: keyof typeof REVOCATION_PROBES,
  options: Pick<tls.ConnectionOptions, "key" | "cert"> = {},
) {
  const socket = tls.connect({
    host: "127.0.0.1",
    port: gateway.clients![port],
    ca: gateway.clients!.caPem,
    ...options,
  });
  const chunks: Buffer[] = [];
  socket.on("error", () => {});
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.once("secureConnect", () => socket.write(REVOCATION_PROBES[port]));
  try {
    await within(
      new Promise<void>((resolve) => socket.once("close", resolve)),
      5_000,
      `${port} refusal`,
    );
    return Buffer.concat(chunks);
  } finally {
    socket.destroy();
  }
}

test("a revoked certificate gets an explicit refusal and close on new model and client sockets", async () => {
  const gateway = await gatewayWithClients();
  const identity = await enroll(gateway);
  assert.equal(gateway.clients!.registry.revoke(identity.clientId), true);

  // The actual HTTPS client sees the fixed JSON, independent of path or token.
  const response = await modelRequest(gateway, identity, "unused");
  assert.equal(response.status, 403);
  assert.deepEqual(JSON.parse(response.text), { error: "client_revoked" });

  const bytes = await probeRefusal(gateway, "clientPort", identity);
  const frames: Frame[] = [];
  const decoder = new FrameDecoder();
  decoder.push(bytes, (frame) => frames.push(frame));
  decoder.finish();
  assert.deepEqual(frames, [
    {
      type: "refused",
      version: GATEWAY_CLIENT_PROTOCOL.version,
      reason: "client_revoked",
    },
  ]);
  assert.equal(upstreams.anthropic.length, 0);
  assert.deepEqual(gateway.leases.records(), []);
});

test("only a TLS-verified exact revoked entry gets any refusal bytes on either port", async () => {
  const gateway = await gatewayWithClients();
  const registry = gateway.clients!.registry;
  const edgeTls = JSON.parse(
    await readFile(join(stateDirs.get(gateway)!, "edge-tls.json"), "utf8"),
  ) as EdgeTls;
  const identity = await enroll(gateway);
  assert.equal(registry.revoke(identity.clientId), true);

  const issue = (issuer: EdgeTls, id: string, keys = newKey()) => {
    const { certificatePem: cert, fingerprint } = issueClientCertificate(
      issuer,
      id,
      createPublicKey(keys.publicKeyPem),
    );
    return { key: keys.key, cert, fingerprint };
  };
  // Even an exact revoked record cannot replace certificate verification.
  const foreign = issue(edgeTlsFor(["localhost"], undefined), "foreign");
  const old = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.now() - 826 * 86_400_000);
  const expired = issue(edgeTls, "expired");
  old.mockRestore();
  assert.ok(Date.parse(new X509Certificate(expired.cert).validTo) < Date.now());
  for (const [id, { fingerprint }] of [
    ["foreign", foreign],
    ["expired", expired],
  ] as const) {
    const code = registry.createCode("u1", id);
    assert.ok(
      registry.redeem(code, ({ userId, label }) => ({
        id,
        userId,
        label,
        fingerprint,
        createdAt: clock,
      })),
    );
    assert.equal(registry.revoke(id), true);
  }

  const pending = newKey();
  const approval = registry.startRequest({
    publicKeyPem: pending.publicKeyPem,
    mcpTokenHash: "a".repeat(64),
    name: "pending",
    kind: "devbox",
    from: "127.0.0.1",
  });
  assert.ok(approval.ok);
  assert.equal(registry.decide(approval.userCode, "u1", true), "approved");
  // Approval didn't create an enrolled client. Even with a cert that verifies
  // for the approved key, the peer has no matching record before it collects.
  const notEnrolled = issue(edgeTls, "pending", pending);
  const cases = [
    ["missing certificate", {}],
    ["foreign CA, exact revoked fingerprint", foreign],
    ["expired local certificate, exact revoked fingerprint", expired],
    ["malformed identity (empty CN)", issue(edgeTls, "")],
    ["unknown client id", issue(edgeTls, "unknown")],
    [
      "revoked CN, wrong local certificate fingerprint",
      issue(edgeTls, identity.clientId),
    ],
    ["approved but not yet enrolled", notEnrolled],
  ] as const;
  for (const [name, options] of cases) {
    for (const port of ["modelPort", "clientPort"] as const)
      assert.equal(
        (await probeRefusal(gateway, port, options)).length,
        0,
        `${port}: ${name}`,
      );
  }

  // An unreadable registry supplies no revocation evidence, even for the
  // exact previously enrolled certificate.
  await writeFile(
    join(stateDirs.get(gateway)!, "clients.json"),
    "corrupt json",
  );
  for (const port of ["modelPort", "clientPort"] as const)
    assert.equal((await probeRefusal(gateway, port, identity)).length, 0, port);
});

test("revocation still refuses requests on already attached model and client connections", async () => {
  // Leave the sockets attached so the per-request checks, not the periodic
  // revocation sweep, see the registry change first.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const gateway = await gatewayWithClients();
  const a = await enroll(gateway);
  const connection = await dialClient(gateway, a);
  const { token } = await grant(connection);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  open.push({ close: () => agent.destroy() });
  assert.equal((await modelRequest(gateway, a, token, agent)).status, 200);

  assert.equal(gateway.clients!.registry.revoke(a.clientId), true);
  const model = await modelRequest(gateway, a, token, agent);
  assert.equal(model.status, 403);
  assert.notDeepEqual(JSON.parse(model.text), { error: CLIENT_REVOKED });
  await assert.rejects(
    connection.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})),
    (err: unknown) =>
      err instanceof WorkerRequestError && err.code === CLIENT_REVOKED,
  );
  assert.equal(upstreams.anthropic.length, 1);
});

test("leases are scoped to their client", async () => {
  const gateway = await gatewayWithClients();
  const a = await dialClient(gateway, await enroll(gateway));
  const bIdentity = await enroll(gateway);
  const b = await dialClient(gateway, bIdentity);
  const other = await dialClient(gateway, await enroll(gateway, "u2"));

  assert.deepEqual(
    decodeAccounts(
      await a.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})),
    ).map((account) => account.id),
    ["claude-a"],
  );
  // Another user's client sees none and cannot lease it.
  assert.deepEqual(
    decodeAccounts(
      await other.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})),
    ),
    [],
  );
  await assert.rejects(grant(other), (err: unknown) => {
    return err instanceof WorkerRequestError && err.code === "unknown_account";
  });

  const lease = await grant(a);
  await assert.rejects(
    b.request(
      CLIENT_METHODS.bindSession,
      encodeClientMessage({ leaseId: lease.leaseId, sessionId: "s1" }),
    ),
    (err: unknown) =>
      err instanceof WorkerRequestError && err.code === "unknown_lease",
  );
  assert.equal(
    decodeLeaseRevoked(
      await b.request(
        CLIENT_METHODS.revoke,
        encodeClientMessage({
          leaseId: lease.leaseId,
          reason: "session-ended",
        }),
      ),
    ),
    false,
  );
  // B's certificate cannot spend A's lease; the gateway's loopback neither.
  assert.equal(
    (await modelRequest(gateway, bIdentity, lease.token)).status,
    403,
  );
  assert.equal(
    (await loopbackRequest(gateway.port, CLAUDE_PATH, lease.token)).status,
    403,
  );
  assert.equal(upstreams.anthropic.length, 0);
  // B's reconcile of the same Worker id leaves A's lease alone.
  await b.request(
    CLIENT_METHODS.reconcileWorker,
    encodeClientMessage({ workerId: "local", live: [] }),
  );
  assert.equal(gateway.leases.records()[0]!.revoked, undefined);
});

test("enrollment limits attempts per source and sets listener connection and timeout bounds", async () => {
  const httpsServers = vi.spyOn(https, "createServer");
  const tlsServers = vi.spyOn(tls, "createServer");
  const httpServers = vi.spyOn(http, "createServer");
  const gateway = await gatewayWithClients();
  // The model and client ports are TLS servers, the enrollment port HTTPS.
  assert.equal(tlsServers.mock.calls.length, 2);
  assert.equal(httpsServers.mock.calls.length, 1);
  for (const call of [...httpsServers.mock.calls, ...tlsServers.mock.calls]) {
    assert.equal((call[0] as tls.TlsOptions).handshakeTimeout, 10_000);
  }
  for (const result of [
    ...httpsServers.mock.results,
    ...tlsServers.mock.results,
  ]) {
    assert.equal((result.value as tls.Server).maxConnections, 64);
  }
  // The model port's deadlines are the former Node HTTPS defaults, and its
  // HTTP parser sets no socket timeout of its own.
  assert.deepEqual(gateway.clients!.modelDeadlines, {
    headersMs: 60_000,
    requestMs: 300_000,
    idleMs: 5_000,
  });
  // The parser is the one HTTP server that never listens.
  const unlistened = httpServers.mock.results
    .map((result) => result.value as http.Server)
    .filter((server) => !server.listening);
  assert.equal(unlistened.length, 1);
  const modelHttp = unlistened[0]!;
  assert.equal(modelHttp.keepAliveTimeout, 0);
  assert.equal(modelHttp.headersTimeout, 0);
  assert.equal(modelHttp.requestTimeout, 0);
  assert.equal(modelHttp.timeout, 0);
  const enrollment = httpsServers.mock.results.at(-1)!.value as https.Server;
  assert.equal(enrollment.headersTimeout, 5_000);
  assert.equal(enrollment.requestTimeout, 10_000);
  assert.equal(enrollment.timeout, 10_000);
  for (let i = 0; i < 30; i++)
    assert.equal((await postEnroll(gateway, {})).status, 400);
  assert.equal((await postEnroll(gateway, {})).status, 429);
  clock += 60_001;
  assert.equal((await postEnroll(gateway, {})).status, 400);
});

test("registry read and write failures refuse the request without ending the gateway", async () => {
  const logs: string[] = [];
  const gateway = await gatewayWithClients(undefined, logs);
  const identity = await enroll(gateway);
  const connection = await dialClient(gateway, identity);
  const { token } = await grant(connection);
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  open.push({ close: () => agent.destroy() });
  assert.equal(
    (await modelRequest(gateway, identity, token, agent)).status,
    200,
  );
  const path = join(stateDirs.get(gateway)!, "clients.json");
  const saved = await readFile(path, "utf8");
  await writeFile(path, "corrupt json");
  assert.equal(
    (
      await postEnroll(gateway, {
        code: "unknown",
        publicKeyPem: newKey().publicKeyPem,
      })
    ).status,
    503,
  );
  assert.equal(
    (await modelRequest(gateway, identity, token, agent)).status,
    503,
  );
  await assert.rejects(
    connection.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})),
  );
  await assert.rejects(modelRequest(gateway, identity, token));
  const newConnection = await dialClient(gateway, identity);
  await assert.rejects(
    newConnection.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})),
  );
  await writeFile(path, saved);
  const code = gateway.clients!.registry.createCode("u1", "busy");
  await writeFile(`${path}.lock`, "a writer holds the lock");
  logs.length = 0;
  const body = { code, publicKeyPem: newKey().publicKeyPem };
  assert.equal((await postEnroll(gateway, body)).status, 503);
  assert.equal((await postEnroll(gateway, body)).status, 503);
  assert.equal(logs.filter((line) => line.includes(`${path}.lock`)).length, 1);
  assert.match(
    logs[0]!,
    /Check that the writer PID.*no longer running before removing the lock/,
  );
  assert.equal(
    logs.filter((line) => line.includes("enrollment failed")).length,
    0,
  );
  await unlink(`${path}.lock`);
  assert.equal((await postEnroll(gateway, body)).status, 200);
});

function fakeLogin() {
  let events!: LoginDriverEvents;
  let directory = "";
  let cancelCount = 0;
  let complete!: () => void;
  const done = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const drivers: LoginDrivers = {
    claude: (dir, next) => {
      directory = dir;
      events = next;
      // Settle before gateway close, even if a test fails before completeLogin.
      open.push({ close: () => complete() });
      // Deliberately ignores cancellation. Even a late successful driver must
      // never ingest a credential for a revoked client.
      return {
        input() {},
        cancel() {
          cancelCount++;
        },
        done,
      };
    },
  };
  return {
    drivers,
    complete: () => complete(),
    events: () => events,
    directory: () => directory,
    cancels: () => cancelCount,
  };
}

async function startLogin(connection: WorkerConnection) {
  const payload = await connection.request(
    CLIENT_METHODS.loginStart,
    encodeClientMessage({ kind: "claude" }),
  );
  return payload.json as { loginId: string; accountId: string };
}

async function completeLogin(run: ReturnType<typeof fakeLogin>) {
  await writeFile(
    join(run.directory(), ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "fixture",
        expiresAt: Date.now() + 3_600_000,
      },
    }),
  );
  run.complete();
}

test("revocation blocks every push, closes all client connections, cancels logins and revokes leases", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const identity = await enroll(gateway);
  const pushes: string[] = [];
  const connection = await dialClient(gateway, identity, pushes);
  const second = await dialClient(gateway, identity, pushes);
  await second.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  const other = await dialClient(gateway, await enroll(gateway, "u2"));
  const { leaseId } = await grant(connection);
  const login = await startLogin(connection);
  // A reply on each stream drains all pre-revocation pushes already queued
  // on it. The assertions below concern only events emitted after revoke.
  await Promise.all(
    [connection, second].map((client) =>
      client.request(CLIENT_METHODS.hello, encodeClientMessage({})),
    ),
  );
  assert.ok(pushes.includes(CLIENT_METHODS.loginEvent));
  pushes.length = 0;
  gateway.clients!.registry.revoke(identity.clientId);
  run.events().output("must not push");
  run.events().url("https://fake.invalid/login");
  run.events().code("fake-device-code");
  gateway.clients!.accountsChanged();
  await Promise.all([connection.ended, second.ended]);
  assert.deepEqual(pushes, []);
  assert.equal(run.cancels(), 1);
  assert.ok(
    gateway.leases.records().find((lease) => lease.leaseId === leaseId)!
      .revoked,
  );
  await completeLogin(run);
  await vi.waitFor(() =>
    assert.ok(
      !gateway.clients!.registry.accountsOf("u1").includes(login.accountId),
    ),
  );
  assert.equal(other.isEnded, false);
  await other.request(CLIENT_METHODS.listAccounts, encodeClientMessage({}));
});

test("event revocation followed by the registry poll cancels an unsettled login once", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const identity = await enroll(gateway);
  const connection = await dialClient(gateway, identity);
  const login = await startLogin(connection);

  gateway.clients!.registry.revoke(identity.clientId);
  run.events().output("must not push");
  await connection.ended;
  assert.equal(run.cancels(), 1, "the event route cancelled the driver");
  await vi.advanceTimersByTimeAsync(250);
  assert.equal(run.cancels(), 1, "the registry poll must not ask again");

  await completeLogin(run);
  await vi.waitFor(() =>
    assert.ok(
      !gateway.clients!.registry.accountsOf("u1").includes(login.accountId),
    ),
  );
});

test("the timer notices an admin process revocation without a call or push, including a disconnected login", async () => {
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const identity = await enroll(gateway);
  const connection = await dialClient(gateway, identity);
  const passive = await dialClient(gateway, identity);
  await passive.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  const { leaseId } = await grant(connection);
  const login = await startLogin(connection);
  connection.end("disconnected before revocation");
  const moduleUrl = new URL("./clientRegistry.ts", import.meta.url).href;
  await promisify(execFile)(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    `import { ClientRegistry } from ${JSON.stringify(moduleUrl)}; new ClientRegistry(${JSON.stringify(stateDirs.get(gateway))}).revoke(${JSON.stringify(identity.clientId)});`,
  ]);
  await vi.waitFor(
    () => {
      assert.equal(passive.isEnded, true);
      assert.equal(run.cancels(), 1);
      assert.ok(
        gateway.leases.records().find((lease) => lease.leaseId === leaseId)!
          .revoked,
      );
    },
    { timeout: 2_000 },
  );
  await completeLogin(run);
  await vi.waitFor(() =>
    assert.ok(
      !gateway.clients!.registry.accountsOf("u1").includes(login.accountId),
    ),
  );
});

test("silent TLS peers release the client port's slots after handshake timeout", async () => {
  shortenHandshake("client");
  const gateway = await gatewayWithClients();
  const identity = await enroll(gateway);
  const peers = Array.from({ length: 64 }, () =>
    net.connect(gateway.clients!.clientPort, "127.0.0.1"),
  );
  const closed = peers.map(
    (peer) =>
      new Promise<void>((resolve) => peer.once("close", () => resolve())),
  );
  for (const peer of peers) {
    peer.on("error", () => {});
    open.push({ close: () => peer.destroy() });
  }
  await Promise.all(
    peers.map(
      (peer) =>
        new Promise<void>((resolve, reject) => {
          peer.once("connect", resolve);
          peer.once("error", reject);
        }),
    ),
  );
  assert.equal(peers.filter((peer) => !peer.destroyed).length, 64);
  await Promise.all(closed);
  const client = await dialClient(gateway, identity);
  await client.request(CLIENT_METHODS.hello, encodeClientMessage({}));
});

test("failed revocation checks preserve all clients and warn once per read-failure episode", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const run = fakeLogin();
  const logs: string[] = [];
  const gateway = await gatewayWithClients(run.drivers, logs);
  gateway.clients!.putAccount({
    id: "claude-b",
    provider: "claude",
    name: "B",
    enabled: true,
    tokenFile: claudeFile,
    userId: "u2",
  });
  const aIdentity = await enroll(gateway);
  const bIdentity = await enroll(gateway, "u2");
  const a = await dialClient(gateway, aIdentity);
  const b = await dialClient(gateway, bIdentity);
  const aLease = await grant(a);
  const bLease = await grant(b, "claude-b");
  const login = await startLogin(a);
  await Promise.all(
    [a, b].map((client) =>
      client.request(CLIENT_METHODS.hello, encodeClientMessage({})),
    ),
  );
  const before = gateway.leases.records();
  const path = join(stateDirs.get(gateway)!, "clients.json");
  const good = await readFile(path, "utf8");
  logs.length = 0;
  const warnings = () =>
    logs.filter(
      (line) =>
        line ===
        "client revocation check deferred: client registry unavailable",
    );
  const failures = [
    () => writeFile(path, "temporarily invalid JSON"),
    () => unlink(path),
    () => rename(path, `${path}.backup`),
  ];
  for (const [episode, failRead] of failures.entries()) {
    await failRead();
    await vi.advanceTimersByTimeAsync(1_000);
    assert.deepEqual(gateway.leases.records(), before);
    assert.equal(a.isEnded, false);
    assert.equal(b.isEnded, false);
    assert.equal(run.cancels(), 0);
    assert.equal(warnings().length, episode + 1);
    await writeFile(path, good);
    await vi.advanceTimersByTimeAsync(250);
  }
  await a.request(CLIENT_METHODS.listAccounts, encodeClientMessage({}));
  await b.request(CLIENT_METHODS.listAccounts, encodeClientMessage({}));
  assert.equal(
    (await modelRequest(gateway, aIdentity, aLease.token)).status,
    200,
  );
  assert.equal(
    (await modelRequest(gateway, bIdentity, bLease.token)).status,
    200,
  );
  // A successful read can still find a real revocation and limit its effects
  // to that client. Its running login is cancelled only at that point.
  gateway.clients!.registry.revoke(aIdentity.clientId);
  await vi.advanceTimersByTimeAsync(250);
  await a.ended;
  assert.equal(run.cancels(), 1);
  assert.ok(
    gateway.leases.records().find((lease) => lease.leaseId === aLease.leaseId)!
      .revoked,
  );
  assert.equal(
    gateway.leases.records().find((lease) => lease.leaseId === bLease.leaseId)!
      .revoked,
    undefined,
  );
  assert.equal(b.isEnded, false);
  await completeLogin(run);
  await vi.waitFor(() =>
    assert.ok(
      !gateway.clients!.registry.accountsOf("u1").includes(login.accountId),
    ),
  );
  // A successfully read empty list is authoritative, unlike a missing file.
  const state = JSON.parse(await readFile(path, "utf8")) as Record<
    string,
    unknown
  >;
  await writeFile(path, JSON.stringify({ ...state, clients: [] }));
  await vi.advanceTimersByTimeAsync(250);
  await b.ended;
  assert.ok(
    gateway.leases.records().find((lease) => lease.leaseId === bLease.leaseId)!
      .revoked,
  );
});

test("a login finishing before the revocation timer cannot ingest its credential", async () => {
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const identity = await enroll(gateway);
  const connection = await dialClient(gateway, identity);
  const login = await startLogin(connection);
  new ClientRegistry(stateDirs.get(gateway)!).revoke(identity.clientId);
  await completeLogin(run);
  await vi.waitFor(() =>
    assert.ok(
      !gateway.clients!.registry.accountsOf("u1").includes(login.accountId),
    ),
  );
  const tokenFile = join(
    stateDirs.get(gateway)!,
    "accounts",
    login.accountId,
    ".credentials.json",
  );
  await assert.rejects(readFile(tokenFile), { code: "ENOENT" });
});

test("the page's operations reach clients: a take-over ends the client's login as superseded, a removal pushes accounts.changed", async () => {
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const identity = await enroll(gateway);
  const payloads: { method: string; json: unknown }[] = [];
  const connection = await dialClient(gateway, identity, undefined, payloads);
  const started = (
    await connection.request(
      CLIENT_METHODS.loginStart,
      encodeClientMessage({ kind: "claude", accountId: "claude-a" }),
    )
  ).json as { loginId: string };
  const operations = gateway.clients!.userOperations;
  const session = {
    kind: "session" as const,
    id: "s1",
    userId: "u1",
    active: () => true,
  };
  const taken = operations.startLogin(session, {
    kind: "claude",
    accountId: "claude-a",
  });
  assert.notEqual(taken.loginId, started.loginId);
  await vi.waitFor(() =>
    assert.ok(
      payloads.some(
        (p) =>
          p.method === CLIENT_METHODS.loginEvent &&
          JSON.stringify(p.json) ===
            JSON.stringify({
              loginId: started.loginId,
              accountId: "claude-a",
              event: {
                type: "state",
                state: "cancelled",
                error: "This login was started again elsewhere.",
              },
            }),
      ),
    ),
  );
  // The session's events never go to the client.
  assert.ok(
    !payloads.some((p) => JSON.stringify(p.json).includes(taken.loginId)),
  );
  // Another user's session cannot remove it; its own user can.
  assert.throws(
    () => operations.removeAccount("u2", "claude-a"),
    (err: unknown) =>
      err instanceof Error && "code" in err && err.code === "unknown_account",
  );
  payloads.length = 0;
  operations.removeAccount("u1", "claude-a");
  await vi.waitFor(() =>
    assert.ok(
      payloads.some((p) => p.method === CLIENT_METHODS.accountsChanged),
    ),
  );
  assert.deepEqual(operations.accounts("u1"), []);
  run.complete();
});

test("logins.clear scopes Clear to the certificate's user and reports loginRunning only to 1.17 peers", async () => {
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const identity = await enroll(gateway);
  const modernPushes: { method: string; json: unknown }[] = [];
  const oldPushes: typeof modernPushes = [];
  const modern = await dialClient(gateway, identity, undefined, modernPushes);
  const old = await dialClient(gateway, identity, undefined, oldPushes, {
    ...GATEWAY_CLIENT_PROTOCOL,
    version: "gateway-client/1.16",
  });
  const other = await dialClient(gateway, await enroll(gateway, "u2"));
  const list = async (client: WorkerConnection) =>
    (await client.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})))
      .json;
  const lastPush = (pushes: typeof modernPushes) =>
    pushes
      .filter(({ method }) => method === CLIENT_METHODS.accountsChanged)
      .at(-1)?.json;
  const clear = (client: WorkerConnection, json: object) =>
    client.request(CLIENT_METHODS.loginClear, encodeClientMessage(json));
  const accountId = "claude-a";
  const account = {
    id: accountId,
    provider: "claude",
    name: "Claude A",
    enabled: true,
    needsLogin: false,
  };
  // A 1.18 peer also reads the account's Enterprise and Priority.
  const listed = (loginRunning: boolean) => ({
    accounts: [{ ...account, loginRunning, enterprise: false, priority: 0 }],
  });
  assert.deepEqual(await list(modern), listed(false));
  assert.deepEqual(await list(old), { accounts: [account] });

  const ops = gateway.clients!.userOperations;
  const session = {
    kind: "session" as const,
    id: "s1",
    userId: "u1",
    active: () => true,
  };
  const { loginId } = ops.startLogin(session, { kind: "claude", accountId });
  try {
    assert.deepEqual(await list(modern), listed(true));
    assert.deepEqual(lastPush(modernPushes), listed(true));
    assert.deepEqual(await list(other), { accounts: [] });
    assert.deepEqual(await list(old), { accounts: [account] });
    // Account metadata pushes still go to old peers even while a login runs.
    gateway.clients!.accountsChanged();
    await list(old);
    assert.deepEqual(lastPush(oldPushes), { accounts: [account] });

    await assert.rejects(clear(other, { accountId }), {
      code: "unknown_account",
    });
    await assert.rejects(clear(modern, { accountId, userId: "u1" }), {
      code: "invalid_params",
    });
    await assert.rejects(clear(modern, { accountId, extra: true }), {
      code: "invalid_params",
    });
    assert.equal(run.cancels(), 0);
    assert.deepEqual(await list(modern), listed(true));

    assert.deepEqual((await clear(modern, { accountId })).json, {});
    assert.equal(run.cancels(), 1);
    assert.deepEqual(await list(modern), listed(false));
    assert.deepEqual(lastPush(modernPushes), listed(false));
    assert.deepEqual(await list(old), { accounts: [account] });
  } finally {
    run.complete();
  }
  await vi.waitFor(() =>
    assert.equal(ops.readLogin(session, loginId, 0).state, "cancelled"),
  );
});

test("accounts.update validates the whole patch, persists partial edits, and scopes account pushes to each certificate's user", async () => {
  const gateway = await gatewayWithClients();
  const clients = gateway.clients!;
  const endpoint = { ...EMPTY_COMPAT_ENDPOINT, revision: 7 };
  clients.putAccount({
    userId: "u1",
    id: "openai-compatible-a",
    provider: "openai-compatible",
    name: "Compatible",
    enabled: true,
    endpoint,
  });
  clients.putAccount({
    userId: "u2",
    id: "claude-b",
    provider: "claude",
    tokenFile: claudeFile,
    name: "Other user's account",
    enabled: true,
  });
  const ownPushes: { method: string; json: unknown }[] = [];
  const otherPushes: typeof ownPushes = [];
  const identity = await enroll(gateway);
  const own = await dialClient(gateway, identity);
  const ownSecond = await dialClient(gateway, identity, undefined, ownPushes);
  const other = await dialClient(
    gateway,
    await enroll(gateway, "u2"),
    undefined,
    otherPushes,
  );
  const list = async (client: WorkerConnection) =>
    decodeAccounts(
      await client.request(
        CLIENT_METHODS.listAccounts,
        encodeClientMessage({}),
      ),
    );
  const update = (client: WorkerConnection, json: object) =>
    client.request(CLIENT_METHODS.updateAccount, encodeClientMessage(json));
  const [before] = await list(own);
  const otherBefore = await list(other);
  await list(ownSecond);
  for (const [client, patch, code] of [
    [
      own,
      { accountId: "claude-a", userId: "u1", enabled: false },
      "invalid_params",
    ],
    [
      own,
      { accountId: "claude-a", name: " \t ", enabled: false },
      "invalid_params",
    ],
    [other, { accountId: "claude-a", enabled: false }, "unknown_account"],
    [
      other,
      { accountId: "openai-compatible-a", enabled: false },
      "unknown_account",
    ],
    [own, { accountId: "claude-missing", enabled: false }, "unknown_account"],
  ] as const)
    await assert.rejects(update(client, patch), { code });
  assert.deepEqual((await list(own))[0], before);
  assert.deepEqual(await list(other), otherBefore);
  assert.deepEqual(ownPushes, []);
  assert.deepEqual(otherPushes, []);

  const pick = () =>
    clients.machinePool.select("u1", {
      clientId: identity.clientId,
      provider: "claude",
      keyHash: null,
    });
  assert.ok(pick().ok, "the account was eligible while enabled");
  assert.deepEqual(
    (await update(own, { accountId: "claude-a", name: "  a   b " })).json,
    {},
  );
  assert.deepEqual(
    (await list(own)).find((p) => p.id === "claude-a"),
    { ...before, name: "a b" },
  );
  await update(own, { accountId: "claude-a", enabled: false });
  assert.deepEqual(pick(), { ok: false, refusal: "machine-pool-empty" });
  await update(own, {
    accountId: "openai-compatible-a",
    name: "x".repeat(81),
    enabled: false,
  });
  const final = await list(own);
  assert.deepEqual(
    final.find((p) => p.id === "claude-a"),
    { ...before, name: "a b", enabled: false },
  );
  assert.deepEqual(
    final.find((p) => p.id === "openai-compatible-a"),
    {
      id: "openai-compatible-a",
      provider: "openai-compatible",
      name: "x".repeat(80),
      enabled: false,
      needsLogin: false,
      endpoint,
      enterprise: false,
      priority: 0,
    },
  );
  assert.deepEqual(await list(ownSecond), final);
  assert.deepEqual(await list(other), otherBefore);
  assert.deepEqual(ownPushes.at(-1), {
    method: CLIENT_METHODS.accountsChanged,
    json: { accounts: final },
  });
  assert.equal(otherPushes.length, 3);
  for (const push of otherPushes)
    assert.deepEqual(push, {
      method: CLIENT_METHODS.accountsChanged,
      json: { accounts: otherBefore },
    });
  const saved = openGatewayState(stateDirs.get(gateway)!, () => {}).profiles;
  assert.deepEqual(
    saved.find((p) => p.id === "claude-a"),
    {
      id: "claude-a",
      provider: "claude",
      name: "a b",
      enabled: false,
      tokenFile: claudeFile,
    },
  );
  assert.deepEqual(
    saved.find((p) => p.id === "openai-compatible-a"),
    {
      id: "openai-compatible-a",
      provider: "openai-compatible",
      name: "x".repeat(80),
      enabled: false,
      endpoint,
    },
  );
});

test("accounts.update that fails to persist sends no push; list sees the edit but restart would load the saved value", async () => {
  const gateway = await gatewayWithClients();
  const dir = stateDirs.get(gateway)!;
  const file = join(dir, "profiles.json");
  const backup = join(dir, "profiles-before-update.json");
  const pushes: string[] = [];
  const client = await dialClient(gateway, await enroll(gateway), pushes);
  await rename(file, backup);
  await mkdir(file);
  try {
    await assert.rejects(
      client.request(
        CLIENT_METHODS.updateAccount,
        encodeClientMessage({
          accountId: "claude-a",
          name: "Unsaved",
          enabled: false,
        }),
      ),
      { code: "state_write_failed" },
    );
  } finally {
    await rmdir(file);
    await rename(backup, file);
  }
  const [listed] = decodeAccounts(
    await client.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})),
  );
  assert.equal(listed?.name, "Unsaved");
  assert.equal(listed?.enabled, false);
  assert.deepEqual(pushes, []);
  const restored = new ProfileRegistry();
  restored.restore(openGatewayState(dir, () => {}).profiles);
  assert.equal(restored.get("claude-a")?.name, "Claude A");
  assert.equal(restored.get("claude-a")?.enabled, true);
});

// --- Enterprise and Priority (Task-1645, gateway-client 1.18) --------------

const routingOf = (gateway: RunningGateway, userId: string, id: string) =>
  gateway.clients!.registry.accountRoutingOf(userId).get(id);

const listAccounts = async (client: WorkerConnection) =>
  decodeAccounts(
    await client.request(CLIENT_METHODS.listAccounts, encodeClientMessage({})),
  );

const updateAccount = (client: WorkerConnection, json: object) =>
  client.request(CLIENT_METHODS.updateAccount, encodeClientMessage(json));

test("1.18 accounts.update sets Enterprise and Priority for every 1.18 client of the user, never another user's, and 1.17 peers read neither", async () => {
  const gateway = await gatewayWithClients();
  const clients = gateway.clients!;
  const endpoint = { ...EMPTY_COMPAT_ENDPOINT, revision: 3 };
  clients.putAccount({
    userId: "u1",
    id: "openai-compatible-a",
    provider: "openai-compatible",
    name: "Compatible",
    enabled: true,
    endpoint,
  });
  clients.putAccount({
    userId: "u2",
    id: "claude-b",
    provider: "claude",
    tokenFile: claudeFile,
    name: "Other user's account",
    enabled: true,
  });
  const identity = await enroll(gateway);
  const secondPushes: { method: string; json: unknown }[] = [];
  const oldPushes: typeof secondPushes = [];
  const otherPushes: typeof secondPushes = [];
  const own = await dialClient(gateway, identity);
  const second = await dialClient(gateway, identity, undefined, secondPushes);
  const old = await dialClient(gateway, identity, undefined, oldPushes, {
    ...GATEWAY_CLIENT_PROTOCOL,
    version: "gateway-client/1.17",
  });
  const other = await dialClient(
    gateway,
    await enroll(gateway, "u2"),
    undefined,
    otherPushes,
  );
  const lastPush = (pushes: typeof secondPushes) =>
    pushes
      .filter(({ method }) => method === CLIENT_METHODS.accountsChanged)
      .at(-1)?.json as { accounts: Record<string, unknown>[] } | undefined;
  const claudeA = {
    id: "claude-a",
    provider: "claude",
    name: "Claude A",
    enabled: true,
    needsLogin: false,
    loginRunning: false,
  };
  const compatA = {
    id: "openai-compatible-a",
    provider: "openai-compatible",
    name: "Compatible",
    enabled: true,
    needsLogin: false,
    endpoint,
  };
  const otherList = [
    {
      id: "claude-b",
      provider: "claude",
      name: "Other user's account",
      enabled: true,
      needsLogin: false,
      loginRunning: false,
      enterprise: false,
      priority: 0,
    },
  ];
  // Before any edit, a 1.18 peer reads the defaults; 1.17 reads neither key.
  assert.deepEqual(await listAccounts(own), [
    { ...claudeA, enterprise: false, priority: 0 },
    { ...compatA, enterprise: false, priority: 0 },
  ]);
  assert.deepEqual(await listAccounts(old), [claudeA, compatA]);
  assert.deepEqual(await listAccounts(other), otherList);

  // A malformed value changes nothing; another user's account is unknown.
  for (const [client, patch, code] of [
    [own, { accountId: "claude-a", enterprise: "yes" }, "invalid_params"],
    [own, { accountId: "claude-a", priority: 1.5 }, "invalid_params"],
    [
      own,
      { accountId: "claude-a", priority: 2, userId: "u1" },
      "invalid_params",
    ],
    [other, { accountId: "claude-a", enterprise: true }, "unknown_account"],
    [own, { accountId: "claude-b", priority: 9 }, "unknown_account"],
  ] as const)
    await assert.rejects(updateAccount(client, patch), { code });
  assert.deepEqual(routingOf(gateway, "u1", "claude-a"), {
    enterprise: false,
    priority: 0,
  });
  assert.deepEqual(routingOf(gateway, "u2", "claude-b"), {
    enterprise: false,
    priority: 0,
  });

  assert.deepEqual(
    (
      await updateAccount(own, {
        accountId: "claude-a",
        enterprise: true,
        priority: 5,
      })
    ).json,
    {},
  );
  await updateAccount(own, { accountId: "openai-compatible-a", priority: -2 });
  const edited = [
    { ...claudeA, enterprise: true, priority: 5 },
    { ...compatA, enterprise: false, priority: -2 },
  ];
  assert.deepEqual(await listAccounts(own), edited);
  assert.deepEqual(await listAccounts(second), edited);
  assert.deepEqual(lastPush(secondPushes), { accounts: edited });
  // The 1.17 connection of the same user is pushed a list without either key.
  await listAccounts(old);
  const oldPush = lastPush(oldPushes)!;
  for (const account of oldPush.accounts) {
    assert.equal(Object.hasOwn(account, "enterprise"), false);
    assert.equal(Object.hasOwn(account, "priority"), false);
  }
  assert.deepEqual(
    (await listAccounts(old)).map((account) => Object.keys(account).sort()),
    [
      ["enabled", "id", "loginRunning", "name", "needsLogin", "provider"],
      ["enabled", "endpoint", "id", "name", "needsLogin", "provider"],
    ],
  );

  // A later rename and toggle keep both values.
  await updateAccount(own, { accountId: "claude-a", name: "Renamed" });
  await updateAccount(own, { accountId: "claude-a", enabled: false });
  assert.deepEqual((await listAccounts(second))[0], {
    ...claudeA,
    name: "Renamed",
    enabled: false,
    enterprise: true,
    priority: 5,
  });
  await updateAccount(own, { accountId: "claude-a", enterprise: false });
  assert.deepEqual(routingOf(gateway, "u1", "claude-a"), {
    enterprise: false,
    priority: 5,
  });

  // The other user's lists and pushes never hold u1's accounts or values;
  // its unchanged-list notifications continue as before.
  assert.deepEqual(await listAccounts(other), otherList);
  assert.ok(otherPushes.length > 0);
  for (const push of otherPushes)
    assert.deepEqual(push, {
      method: CLIENT_METHODS.accountsChanged,
      json: { accounts: otherList },
    });
});

test("1.18 values survive a compat save and an existing account's re-login, including an edit while the login runs", async () => {
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const clients = gateway.clients!;
  clients.putAccount({
    userId: "u1",
    id: "openai-compatible-a",
    provider: "openai-compatible",
    name: "Compatible",
    enabled: true,
    endpoint: { ...EMPTY_COMPAT_ENDPOINT, revision: 1 },
  });
  const payloads: { method: string; json: unknown }[] = [];
  const own = await dialClient(
    gateway,
    await enroll(gateway),
    undefined,
    payloads,
  );

  // A compat save publishes through the real putAccount and registry.
  await updateAccount(own, {
    accountId: "openai-compatible-a",
    enterprise: true,
    priority: 4,
  });
  const saved = await own.request(
    CLIENT_METHODS.compatSave,
    encodeClientMessage({
      accountId: "openai-compatible-a",
      baseUrl: "https://llm.example.test/v1",
    }),
  );
  assert.deepEqual(saved.json, { accountId: "openai-compatible-a" });
  const compat = (await listAccounts(own)).find(
    (account) => account.id === "openai-compatible-a",
  ) as ClientCompatAccount;
  assert.equal(compat.endpoint.baseUrl, "https://llm.example.test/v1");
  assert.equal(compat.enterprise, true);
  assert.equal(compat.priority, 4);
  assert.deepEqual(routingOf(gateway, "u1", "openai-compatible-a"), {
    enterprise: true,
    priority: 4,
  });

  // An existing account's re-login republishes it when it succeeds.
  await updateAccount(own, {
    accountId: "claude-a",
    enterprise: true,
    priority: 2,
  });
  const started = (
    await own.request(
      CLIENT_METHODS.loginStart,
      encodeClientMessage({ kind: "claude", accountId: "claude-a" }),
    )
  ).json as { loginId: string; accountId: string };
  assert.equal(started.accountId, "claude-a");
  // The edit made while the driver runs is the one that stays.
  await updateAccount(own, {
    accountId: "claude-a",
    enterprise: false,
    priority: 7,
  });
  await completeLogin(run);
  await vi.waitFor(() =>
    assert.ok(
      payloads.some(({ method, json }) => {
        const event = json as {
          loginId?: string;
          event?: { type?: string; state?: string };
        };
        return (
          method === CLIENT_METHODS.loginEvent &&
          event.loginId === started.loginId &&
          event.event?.type === "state" &&
          event.event.state === "ready"
        );
      }),
    ),
  );
  assert.deepEqual(routingOf(gateway, "u1", "claude-a"), {
    enterprise: false,
    priority: 7,
  });
  const relisted = (await listAccounts(own)).find(
    (account) => account.id === "claude-a",
  );
  assert.equal(relisted?.enterprise, false);
  assert.equal(relisted?.priority, 7);
  assert.equal((relisted as ClientLoginAccount).loginRunning, false);
});

test("1.18 values go with the account on client, page and first-login removal; the same id published again starts at the defaults", async () => {
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const clients = gateway.clients!;
  const own = await dialClient(gateway, await enroll(gateway));
  const republish = (id: string) =>
    clients.putAccount({
      userId: "u1",
      id,
      provider: "claude",
      name: "Again",
      enabled: true,
      tokenFile: claudeFile,
    });
  const ownerRecord = async (id: string) =>
    (
      JSON.parse(
        await readFile(join(stateDirs.get(gateway)!, "clients.json"), "utf8"),
      ) as { accounts: { profileId: string }[] }
    ).accounts.find((account) => account.profileId === id);
  const assertFresh = async (id: string) => {
    assert.equal(await ownerRecord(id), undefined);
    republish(id);
    assert.deepEqual(routingOf(gateway, "u1", id), {
      enterprise: false,
      priority: 0,
    });
    const listed = (await listAccounts(own)).find((a) => a.id === id);
    assert.equal(listed?.enterprise, false);
    assert.equal(listed?.priority, 0);
  };

  // Client removal.
  await updateAccount(own, {
    accountId: "claude-a",
    enterprise: true,
    priority: 3,
  });
  assert.ok(await ownerRecord("claude-a"));
  await own.request(
    CLIENT_METHODS.removeAccount,
    encodeClientMessage({ accountId: "claude-a" }),
  );
  await assertFresh("claude-a");

  // The gateway page's removal.
  await updateAccount(own, {
    accountId: "claude-a",
    enterprise: true,
    priority: 3,
  });
  clients.userOperations.removeAccount("u1", "claude-a");
  await assertFresh("claude-a");

  // A new account's first login that ends other than ready, with values set
  // while it ran.
  const login = await startLogin(own);
  await updateAccount(own, {
    accountId: login.accountId,
    enterprise: true,
    priority: 6,
  });
  assert.deepEqual(routingOf(gateway, "u1", login.accountId), {
    enterprise: true,
    priority: 6,
  });
  await own.request(
    CLIENT_METHODS.loginClear,
    encodeClientMessage({ accountId: login.accountId }),
  );
  run.complete();
  await vi.waitFor(() =>
    assert.equal(clients.registry.ownerOf(login.accountId), undefined),
  );
  await assertFresh(login.accountId);
});

test("1.18 values survive an edge restart on the same state directory", async () => {
  const gateway = await gatewayWithClients();
  const stateDir = stateDirs.get(gateway)!;
  const identity = await enroll(gateway);
  const own = await dialClient(gateway, identity);
  await updateAccount(own, {
    accountId: "claude-a",
    enterprise: true,
    priority: -1,
  });
  open.splice(open.indexOf(gateway), 1);
  await gateway.close();
  const restarted = await startGateway({
    stateDir,
    upstreams: upstreams.overrides,
    now: () => clock,
    log: () => {},
    clients: {},
  });
  open.push(restarted);
  assert.deepEqual(
    restarted.clients!.registry.accountRoutingOf("u1").get("claude-a"),
    {
      enterprise: true,
      priority: -1,
    },
  );
  const [listed] = await listAccounts(await dialClient(restarted, identity));
  assert.equal(listed?.enterprise, true);
  assert.equal(listed?.priority, -1);
});

test("1.18 accounts.update whose registry write fails answers the generic failure, sends no push and keeps the stored values", async () => {
  const gateway = await gatewayWithClients();
  const path = join(stateDirs.get(gateway)!, "clients.json");
  const pushes: string[] = [];
  const identity = await enroll(gateway);
  const own = await dialClient(gateway, identity);
  const watcher = await dialClient(gateway, identity, pushes);
  await updateAccount(own, {
    accountId: "claude-a",
    enterprise: true,
    priority: 2,
  });
  await listAccounts(watcher);
  pushes.length = 0;
  // Authentication and ownership read the file; only the write takes the lock.
  await writeFile(`${path}.lock`, "a writer holds the lock");
  try {
    await assert.rejects(
      updateAccount(own, { accountId: "claude-a", priority: 9 }),
      { code: "failed" },
    );
  } finally {
    await unlink(`${path}.lock`);
  }
  assert.deepEqual(routingOf(gateway, "u1", "claude-a"), {
    enterprise: true,
    priority: 2,
  });
  const [listed] = await listAccounts(watcher);
  assert.equal(listed?.priority, 2);
  assert.deepEqual(pushes, []);
});

test("Task-1647: the machine pool reads Priority per selection, never re-pins a serving session, and treats Enterprise as ordinary", async () => {
  const gateway = await gatewayWithClients();
  const clients = gateway.clients!;
  clients.putAccount({
    id: "claude-b",
    provider: "claude",
    name: "Claude B",
    enabled: true,
    tokenFile: claudeFile,
    userId: "u1",
  });
  const identity = await enroll(gateway);
  const own = await dialClient(gateway, identity);
  const pick = (session: string) => {
    const outcome = clients.machinePool.select("u1", {
      clientId: identity.clientId,
      provider: "claude",
      keyHash: session.repeat(64),
    });
    assert.ok(outcome.ok, `refused: ${JSON.stringify(outcome)}`);
    return outcome.selection.binding.profileId;
  };
  // No stored values: Priority 0 everywhere, so id order.
  assert.equal(pick("x"), "claude-a");
  // Enterprise is no preference.
  await updateAccount(own, { accountId: "claude-b", enterprise: true });
  assert.equal(pick("y"), "claude-a");
  // Priority reaches the pool without a restart; Enterprise is no filter.
  await updateAccount(own, { accountId: "claude-b", priority: 5 });
  assert.deepEqual(routingOf(gateway, "u1", "claude-b"), {
    enterprise: true,
    priority: 5,
  });
  assert.equal(pick("x"), "claude-a", "a serving pin stays");
  assert.equal(pick("z"), "claude-b");
});

// --- tools and integrations (Task-1397) -----------------------------------

const NO_SUCH_TOOL = {
  ok: false,
  code: "unknown_tool",
  message: "No such tool.",
} as const;
const NO_HOST: EdgeTools["host"] = {
  jiraApi: () => Promise.reject(new Error("unused")),
  slackWatch: () => Promise.reject(new Error("unused")),
  gmailWatch: () => Promise.reject(new Error("unused")),
  keyedApi: () => Promise.reject(new Error("unused")),
  tempoApi: () => Promise.reject(new Error("unused")),
  list: () => [],
  mcpList: () => [],
  clientOnlyNames: () => [],
  callForClient: () => Promise.resolve(NO_SUCH_TOOL),
  prepare: () => Promise.resolve(NO_SUCH_TOOL),
  apply: () => Promise.resolve({ ...NO_SUCH_TOOL, effects: "none" }),
};

/**
 * Fake tools: `check` answers as told, given the deadline the edge passed;
 * the MCP handler answers 200 "mcp".
 */
function fakeTools(
  check: (signal: AbortSignal) => Promise<IntegrationCheck>,
  host: Partial<EdgeTools["host"]> = {},
): EdgeTools {
  return {
    handleTransfer: () => {},
    heldByTransfer: () => false,
    closeRefusedTransfer: () => {},
    handleMcp: (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("mcp");
    },
    host: { ...NO_HOST, ...host },
    integrations: {
      atlassian: {
        parse: (input) => {
          const { site, email, token } = input as Record<string, string>;
          return site === "x.atlassian.net"
            ? {
                ok: true,
                credential: JSON.stringify({ site, email, token }),
                site,
                email: email ?? "",
              }
            : { ok: false };
        },
        check: (_credential, signal) => check(signal),
        describe: (credential) => {
          try {
            const { site, email, accessToken } = JSON.parse(
              credential,
            ) as Record<string, string>;
            return accessToken !== undefined
              ? { site: site!, kind: "oauth" }
              : { site: site!, email: email!, kind: "token" };
          } catch {
            return undefined;
          }
        },
      },
      slack: { describe: () => undefined },
    },
  };
}

function mcpRequest(
  gateway: Edge,
  identity: Identity,
  headers: Record<string, string>,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        host: "127.0.0.1",
        port: gateway.clients!.modelPort,
        ca: gateway.clients!.caPem,
        key: identity.key,
        cert: identity.cert,
        agent: false,
        method: "POST",
        path: "/mcp",
        headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    request.on("error", reject);
    request.end("{}");
  });
}

test("without tools /mcp is an unknown path and the integration methods refuse", async () => {
  const gateway = await gatewayWithClients();
  const identity = await enroll(gateway);
  const token = gateway.clients!.registry.setMcpToken(identity.clientId);
  const answer = await mcpRequest(gateway, identity, {
    authorization: `Bearer ${token}`,
  });
  assert.equal(answer.status, 400);
  const connection = await dialClient(gateway, identity);
  await assert.rejects(
    connection.request(
      CLIENT_METHODS.integrationStatus,
      encodeClientMessage({ integration: "atlassian" }),
    ),
    (err: unknown) =>
      err instanceof WorkerRequestError && err.code === "tools_unavailable",
  );
  for (const method of [CLIENT_METHODS.toolsList, CLIENT_METHODS.toolsCall])
    await assert.rejects(
      connection.request(method, encodeClientMessage({ name: "a_tool" })),
      (err: unknown) =>
        err instanceof WorkerRequestError && err.code === "tools_unavailable",
    );
});

test("the /mcp gate: a malformed stored hash refuses 401 without a throw; a valid token reaches the tools", async () => {
  const stateDir = await mkdtemp(join(DATA_DIR, "client-listener-"));
  const lines: string[] = [];
  const gateway = await startGateway({
    stateDir,
    upstreams: upstreams.overrides,
    log: (line) => lines.push(line),
    clients: {},
    tools: fakeTools(() => Promise.resolve({ ok: true })),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("u1");
  const identity = await enroll(gateway);
  const token = gateway.clients!.registry.setMcpToken(identity.clientId);
  assert.equal(
    (await mcpRequest(gateway, identity, { authorization: `Bearer ${token}` }))
      .text,
    "mcp",
  );
  const file = join(stateDir, "clients.json");
  const state = JSON.parse(await readFile(file, "utf8")) as {
    clients: { mcpTokenHash?: string }[];
  };
  state.clients[0]!.mcpTokenHash = "not-a-hash";
  await writeFile(file, JSON.stringify(state));
  const refused = await mcpRequest(gateway, identity, {
    authorization: `Bearer ${token}`,
  });
  assert.equal(refused.status, 401);
  assert.deepEqual(JSON.parse(refused.text), { error: "mcp token required" });
  assert.ok(!lines.join("\n").includes(token));
});

test("async client methods: a coded rejection answers its code, a foreign one answers failed without its text", async () => {
  const stateDir = await mkdtemp(join(DATA_DIR, "client-listener-"));
  const lines: string[] = [];
  let check: () => Promise<IntegrationCheck> = () =>
    Promise.reject(new Error("SENTINEL-check"));
  const gateway = await startGateway({
    stateDir,
    upstreams: upstreams.overrides,
    log: (line) => lines.push(line),
    clients: {},
    tools: fakeTools(() => check()),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("u1");
  const identity = await enroll(gateway);
  const connection = await dialClient(gateway, identity);
  const set = () =>
    connection.request(
      CLIENT_METHODS.integrationSet,
      encodeClientMessage({
        integration: "atlassian",
        site: "x.atlassian.net",
        email: "a@x.test",
        token: "FAKE-SET-TOKEN",
      }),
    );
  const code = (err: unknown) =>
    err instanceof WorkerRequestError ? err.code : undefined;
  assert.equal(await set().catch(code), "failed");
  assert.ok(!lines.join("\n").includes("SENTINEL"));
  assert.ok(
    lines.includes(`client ${identity.clientId} integrations.set: failed`),
  );

  check = () => Promise.resolve({ ok: false, problem: "rejected" });
  assert.equal(await set().catch(code), "integration_rejected");
  assert.ok(
    lines.includes(
      `client ${identity.clientId} integrations.set: integration_rejected`,
    ),
  );

  // The vault cannot write: unavailable, with nothing kept.
  check = () => Promise.resolve({ ok: true });
  await writeFile(join(stateDir, "accounts"), "not a directory");
  assert.equal(await set().catch(code), "vault_unavailable");
  await unlink(join(stateDir, "accounts"));
  const answer = await set();
  assert.deepEqual(answer.json, {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x.test",
  });
  for (const line of lines) assert.ok(!line.includes("FAKE-SET-TOKEN"), line);
});

// --- integrations.* replies, failures and deadline (Task-1405 T2a) --------
//
// Written against the handlers before their move into `userOperations.ts`:
// the replies, codes, texts and the check's deadline must not change.

/** The access view a stub-stored OAuth record answers; synthetic. */
const FAKE_T3_ACCESS = "FAKE-T3-ACCESS";

/** A vault that answers as told and records whose credential it touched. */
function stubVault() {
  const stored = new Map<string, string>();
  const calls: string[] = [];
  const stub = {
    stored,
    calls,
    putAnswer: undefined as IntegrationWrite | undefined,
    clearAnswer: undefined as IntegrationWrite | undefined,
    getAnswer: undefined as IntegrationRecord | undefined,
    getDelayMs: 0,
    connectAnswer: undefined as IntegrationConnect<"atlassian"> | undefined,
    /** Holds every connect until the test calls the release it pushes. */
    connectHeld: false,
    connectReleases: [] as (() => void)[],
    connectRequests: [] as unknown[],
    /** `githubToken` calls as `${userId} ${owner}/${repo}`, with signals. */
    githubCalls: [] as { call: string; signal: AbortSignal | undefined }[],
    githubAnswer: undefined as GithubToken | undefined,
    /** Holds every `githubToken` until the test calls a pushed release. */
    githubHeld: false,
    githubReleases: [] as (() => void)[],
    port: {
      githubToken: async (
        userId: string,
        request: { owner: string; repo: string },
        options?: { signal?: AbortSignal },
      ): Promise<GithubToken> => {
        stub.githubCalls.push({
          call: `${userId} ${request.owner}/${request.repo}`,
          signal: options?.signal,
        });
        if (stub.githubHeld)
          await new Promise<void>((resolve) => {
            stub.githubReleases.push(resolve);
            // As `remoteVault`: an abort answers unavailable at once.
            options?.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        if (options?.signal?.aborted) return { ok: false, unavailable: true };
        return (
          stub.githubAnswer ?? {
            ok: true,
            token: "fake-install-token",
            expiresAt: 4_102_444_800_000,
          }
        );
      },
      login: () => undefined,
      newTokenFile: () => {
        throw new Error("no token files here");
      },
      discardCredential: () => {},
      integrationPut: (userId: string, _integration: string, text: string) => {
        calls.push(`put ${userId}`);
        if (stub.putAnswer) return Promise.resolve(stub.putAnswer);
        stored.set(userId, text);
        return Promise.resolve({ ok: true } as IntegrationWrite);
      },
      integrationClear: (userId: string) => {
        calls.push(`clear ${userId}`);
        if (stub.clearAnswer) return Promise.resolve(stub.clearAnswer);
        stored.delete(userId);
        return Promise.resolve({ ok: true } as IntegrationWrite);
      },
      integrationGet: async (userId: string): Promise<IntegrationRecord> => {
        calls.push(`get ${userId}`);
        if (stub.getDelayMs)
          await new Promise((resolve) => setTimeout(resolve, stub.getDelayMs));
        if (stub.getAnswer) return stub.getAnswer;
        const credential = stored.get(userId);
        return credential === undefined
          ? { ok: false, absent: true }
          : { ok: true, credential };
      },
      // Answers as the Atlassian connect only; the port's type is generic.
      integrationConnect: (async (
        userId: string,
        _integration: string,
        request: unknown,
      ): Promise<IntegrationConnect<"atlassian">> => {
        calls.push(`connect ${userId}`);
        stub.connectRequests.push(request);
        if (stub.connectHeld)
          await new Promise<void>((resolve) =>
            stub.connectReleases.push(resolve),
          );
        if (stub.connectAnswer) return stub.connectAnswer;
        // The vault stores the record; a get answers its access view.
        stored.set(
          userId,
          JSON.stringify({
            kind: "atlassian-oauth",
            site: "x.atlassian.net",
            accessToken: FAKE_T3_ACCESS,
          }),
        );
        return { ok: true, site: "x.atlassian.net", cloudId: "FAKE-CLOUD" };
      }) as VaultPort["integrationConnect"],
    },
  };
  return stub;
}

/** The client listener alone, over a stub vault. */
async function listenerWith(
  vault: ReturnType<typeof stubVault>,
  tools: EdgeTools | undefined,
  integrationCheckMs?: number,
  options: ClientListenerOptions = {},
  fileOutputMs?: number,
  logs?: string[],
  endpoints?: Partial<
    Pick<
      Parameters<typeof startClientListener>[0],
      | "forgejoApiEndpoint"
      | "apiKeyEndpoints"
      | "coderEndpoint"
      | "coderDeadline"
      | "scheduleWakeTimer"
      | "now"
      | "stateDir"
    >
  >,
): Promise<Edge> {
  const clients = await startClientListener(
    {
      stateDir:
        endpoints?.stateDir ??
        (await mkdtemp(join(DATA_DIR, "client-listener-"))),
      leases: new LeaseTable(),
      profiles: new ProfileRegistry(),
      compat: createCompatUpstream(),
      needsLogin: () => [],
      forwarder: () => ({
        handleRequest: (_req, res) => res.end(),
        observeLocal: () => ({ refuse: () => {} }),
        observeRaw: () => {
          throw new Error("no push route in this test");
        },
        refuseConnect: (_req, socket) => socket.destroy(),
      }),
      log: (line) => logs?.push(line),
      vault: vault.port,
      tools,
      ...(integrationCheckMs !== undefined ? { integrationCheckMs } : {}),
      ...(fileOutputMs !== undefined ? { fileOutputMs } : {}),
      ...endpoints,
    },
    options,
  );
  open.push(clients);
  if (!endpoints?.stateDir) {
    clients.registry.addUser("u1");
    clients.registry.addUser("u2");
  }
  return { clients };
}

const WAKE_DUE = 1_900_000_000_000;
const WAKE_LEAD = 300_000;
const WAKE_BOOT = "12".repeat(16);
const WAKE_LABEL = "fixture-owner/old-box";
const WAKE_LOOKUP = `/api/v2/users/${CODER_OWNER}/workspace/old-box?include_deleted=false`;

async function wakeListener() {
  const fake = await startCoderFake();
  open.push(fake);
  const vault = stubVault();
  vault.stored.set(
    "u1",
    encodeCoderTokenRecord({
      deploymentUrl: CODER_ORIGIN,
      coderUserId: CODER_OWNER,
      username: "fixture-owner",
      token: CODER_TOKEN,
      addedAt: 1,
    }),
  );
  const row = workspace();
  row.latest_build.status = "stopped";
  row.latest_build.transition = "stop";
  const logs: string[] = [];
  const stateDir = await mkdtemp(join(DATA_DIR, "schedule-listener-"));
  let now = WAKE_DUE - WAKE_LEAD - 10;
  let wake: (() => void) | undefined;
  const deadlines: { ms: number; at: number; controller: AbortController }[] =
    [];
  const replyTo = {
    get: (send: () => void, _res: http.ServerResponse) => send(),
    post: (send: () => void, _res: http.ServerResponse) => send(),
  };
  fake.respond((request, res) => {
    const reply = (status: number, body: unknown) =>
      coderReply(status, body)(request, res);
    if (request.path === WAKE_LOOKUP) return reply(200, row);
    if (request.path === PATH && request.method === "GET")
      return replyTo.get(() => reply(200, row), res);
    if (request.path === BUILDS && request.method === "POST") {
      const { transition } = JSON.parse(request.body) as { transition: string };
      const build = {
        ...queued(transition),
        ...(transition === "stop" ? { id: uuid(30) } : {}),
      };
      return replyTo.post(() => reply(201, build), res);
    }
    reply(404, {});
  });
  const reopen = () =>
    listenerWith(
      vault,
      undefined,
      undefined,
      { coderDeploymentUrl: CODER_ORIGIN },
      undefined,
      logs,
      {
        stateDir,
        coderEndpoint: fake.endpoint,
        now: () => now,
        coderDeadline(ms) {
          const controller = new AbortController();
          deadlines.push({ ms, at: now + ms, controller });
          return controller.signal;
        },
        scheduleWakeTimer(callback) {
          wake = callback;
          return () => {
            if (wake === callback) wake = undefined;
          };
        },
      },
    );
  const edge = await reopen();
  edge.clients!.registry.addUser("u1");
  edge.clients!.registry.addUser("u2");
  const identity = await enroll(edge, "u1", WAKE_LABEL);
  function advance(ms: number) {
    now += ms;
    for (const limit of deadlines)
      if (limit.at <= now) limit.controller.abort();
  }
  return {
    edge,
    identity,
    reopen,
    stateDir,
    row,
    logs,
    deadlines,
    advance,
    replyTo,
    fake,
    posts: () =>
      fake.seen
        .filter((item) => item.method === "POST")
        .map(({ path, body }) => [path, JSON.parse(body) as unknown]),
    dial: (probe?: MethodHandler) =>
      dialClient(
        edge,
        identity,
        undefined,
        undefined,
        GATEWAY_CLIENT_PROTOCOL,
        probe,
      ),
    fire() {
      assert.ok(wake);
      advance(Math.max(0, WAKE_DUE - WAKE_LEAD - now));
      wake();
    },
    done: (status: string) =>
      waitFor(() => logs.includes(`scheduleWake: wake ${status}`)),
  };
}

const sendWakeSet = async (
  client: WorkerConnection,
  dueAtMs: number | null,
  bootId = WAKE_BOOT,
) =>
  decodeScheduleWakeSetAnswer(
    await client.request(
      CLIENT_METHODS.scheduleWakeSet,
      encodeClientMessage({ dueAtMs, bootId }),
    ),
  );
const sendWakeRelease = async (client: WorkerConnection, bootId = WAKE_BOOT) =>
  decodeScheduleWakeReleaseAnswer(
    await client.request(
      CLIENT_METHODS.scheduleWakeRelease,
      encodeClientMessage({ buildId: NEW_BUILD, bootId }),
    ),
  );
const readyClient = (peer: WorkerConnection) =>
  peer.request(CLIENT_METHODS.hello, encodeClientMessage({}));

test("Schedule wake requires 1.23 and releases only to the same TLS client and first eligible boot", async () => {
  // Exercise the attached request check before the sweep can close the socket.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await wakeListener();
  const old = await dialClient(f.edge, f.identity, undefined, undefined, {
    ...GATEWAY_CLIENT_PROTOCOL,
    version: "gateway-client/1.22",
  });
  await readyClient(old);
  await assert.rejects(sendWakeSet(old, WAKE_DUE), {
    code: "schedule_wake_outdated",
  });
  await assert.rejects(sendWakeRelease(old), {
    code: "schedule_wake_outdated",
  });
  await assert.rejects(
    old.request(
      CLIENT_METHODS.scheduleWakeAttended,
      encodeClientMessage({ bootId: WAKE_BOOT }),
    ),
    { code: "schedule_wake_outdated" },
  );
  assert.deepEqual(f.fake.seen, []);
  old.end("test: old client off");
  const publisher = await f.dial();
  assert.deepEqual(await sendWakeSet(publisher, WAKE_DUE), {
    stored: true,
    support: "available",
  });
  publisher.end("test: workspace off");
  await waitFor(() =>
    f.logs.some((line) =>
      line.includes(`${f.identity.clientId} scheduleWake.set: ok`),
    ),
  );
  f.replyTo.get = (send) => setImmediate(send);
  f.fire();
  await f.done("queued");
  f.advance(1);
  f.row.latest_build = { ...queued("start"), status: "running" };
  const booted = await f.dial();
  for (const user of ["u1", "u2"]) {
    const wrong = await dialClient(
      f.edge,
      await enroll(f.edge, user, WAKE_LABEL),
    );
    assert.deepEqual(await sendWakeRelease(wrong), { refused: "not_owner" });
    assert.deepEqual(
      decodeScheduleWakeAttendedAnswer(
        await wrong.request(
          CLIENT_METHODS.scheduleWakeAttended,
          encodeClientMessage({ bootId: WAKE_BOOT }),
        ),
      ),
      { applied: false },
    );
  }
  assert.deepEqual(await sendWakeRelease(booted), {
    refused: "not_releasable",
  });
  assert.deepEqual((await sendWakeSet(booted, null)).scheduledStart, {
    buildId: NEW_BUILD,
    dueAtMs: WAKE_DUE,
    attended: false,
  });
  const wrongBoot = "34".repeat(16);
  assert.equal(
    (await sendWakeSet(booted, null, wrongBoot)).scheduledStart,
    undefined,
  );
  assert.deepEqual(await sendWakeRelease(booted, wrongBoot), {
    refused: "not_releasable",
  });
  assert.deepEqual(await sendWakeRelease(booted), { released: true });
  assert.deepEqual(await sendWakeRelease(booted), { refused: "used" });
  assert.deepEqual(f.posts(), [
    [BUILDS, { transition: "start", template_version_id: SOURCE }],
    [BUILDS, { transition: "stop" }],
  ]);
  f.edge.clients!.registry.revoke(f.identity.clientId);
  await assert.rejects(sendWakeSet(booted, WAKE_DUE), { code: CLIENT_REVOKED });
});

test("Schedule wake persistence fence reports the failed marker only to its TLS client", async () => {
  // Exercise the attached request check before the sweep can close the socket.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await wakeListener();
  const owner = await f.dial();
  const others = await Promise.all(
    ["u1", "u2"].map(async (user) =>
      dialClient(f.edge, await enroll(f.edge, user, WAKE_LABEL)),
    ),
  );
  assert.deepEqual(await sendWakeSet(owner, WAKE_DUE), {
    stored: true,
    support: "available",
  });
  const file = join(f.stateDir, "schedule-wakes.json");
  const persisted = await readFile(file, "utf8");
  const reads = f.fake.seen.length;
  await mkdir(`${file}.tmp`);
  f.fire();
  assert.ok(f.logs.includes("scheduleWake: state_write"));
  // Removing the obstacle doesn't lift the in-process fence.
  await rmdir(`${file}.tmp`);
  const unavailable = {
    stored: false,
    support: "unavailable",
    reason: "state_write",
  };
  assert.deepEqual(await sendWakeSet(owner, WAKE_DUE), {
    ...unavailable,
    lastWake: { dueAtMs: WAKE_DUE, outcome: "failed", code: "state_write" },
  });
  for (const other of others)
    assert.deepEqual(await sendWakeSet(other, null), unavailable);
  await assert.rejects(
    owner.request(
      CLIENT_METHODS.scheduleWakeAttended,
      encodeClientMessage({ bootId: WAKE_BOOT }),
    ),
    { code: "state_write_failed" },
  );
  assert.deepEqual(await sendWakeRelease(owner), { refused: "failed" });
  assert.equal(f.fake.seen.length, reads);
  assert.deepEqual(f.posts(), []);
  assert.equal(await readFile(file, "utf8"), persisted);
  f.edge.clients!.registry.revoke(f.identity.clientId);
  await assert.rejects(sendWakeSet(owner, WAKE_DUE), { code: CLIENT_REVOKED });
});

test("Schedule wake N1: a silent socket times out but a newer connection for that client fences the POST", async () => {
  const f = await wakeListener();
  const probing = deferred<void>();
  const old = await f.dial(async (payload, signal) => {
    decodeScheduleWakeProbe(payload);
    probing.resolve();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return encodeClientMessage({});
  });
  await sendWakeSet(old, WAKE_DUE);
  f.fire();
  await probing.promise;
  const recent = await f.dial();
  await readyClient(recent);
  f.advance(10_000);
  await old.ended;
  await f.done("client_online");
  assert.equal(recent.isEnded, false);
  await readyClient(recent);
  assert.deepEqual(f.posts(), []);
  assert.deepEqual((await sendWakeSet(recent, null)).lastWake, {
    dueAtMs: WAKE_DUE,
    outcome: "failed",
    code: "client_online",
    workspaceStatus: "stopped",
  });
});

test("Schedule wake treats a valid unknown-method response as online", async () => {
  const f = await wakeListener();
  const old = await f.dial();
  await sendWakeSet(old, WAKE_DUE);
  f.fire();
  await f.done("client_online");
  assert.deepEqual(f.posts(), []);
  assert.equal(old.isEnded, false);
});

test("Schedule wake N2: six seconds of reads plus one shared ten-second probe dispatch once; write deadline is separate", async () => {
  const f = await wakeListener();
  const probes: string[] = [];
  const silent =
    (id: string): MethodHandler =>
    async (payload, signal) => {
      decodeScheduleWakeProbe(payload);
      probes.push(id);
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return encodeClientMessage({});
    };
  const first = await f.dial(silent("first"));
  const second = await f.dial(silent("second"));
  const unrelated = await dialClient(
    f.edge,
    await enroll(f.edge, "u1", WAKE_LABEL),
  );
  await readyClient(unrelated);
  await readyClient(second);
  await sendWakeSet(first, WAKE_DUE);
  const get = deferred<() => void>();
  const post = deferred<() => void>();
  f.replyTo.get = get.resolve;
  f.replyTo.post = post.resolve;
  f.deadlines.length = 0;
  f.fire();
  const finishGet = await get.promise;
  assert.deepEqual(
    f.deadlines.map(({ ms }) => ms),
    [25_000],
  );
  f.advance(6_000);
  finishGet();
  await waitFor(() => probes.length === 2);
  assert.deepEqual(new Set(probes), new Set(["first", "second"]));
  assert.deepEqual(
    f.deadlines.map(({ ms }) => ms),
    [25_000, 10_000],
  );
  assert.deepEqual(
    (
      await first.request(
        CLIENT_METHODS.coderApi,
        encodeClientMessage({ op: "start", workspaceId: WS }),
      )
    ).json,
    { ok: false, code: "coder_busy", effects: "none" },
  );
  f.advance(9_999);
  assert.deepEqual(f.posts(), []);
  f.advance(1);
  const finishPost = await post.promise;
  assert.deepEqual(f.posts(), [
    [BUILDS, { transition: "start", template_version_id: SOURCE }],
  ]);
  assert.deepEqual(
    f.deadlines.map(({ ms }) => ms),
    [25_000, 10_000, 30_000],
  );
  await Promise.all([first.ended, second.ended]);
  await readyClient(unrelated);
  f.advance(10_000);
  assert.equal(f.deadlines[0]!.controller.signal.aborted, true);
  assert.equal(f.deadlines[2]!.controller.signal.aborted, false);
  finishPost();
  await f.done("queued");
});

test("Schedule wake N2: real pre-write and public read abort signals close held HTTPS reads", async () => {
  const f = await wakeListener();
  const publisher = await f.dial();
  await sendWakeSet(publisher, WAKE_DUE);
  for (const ms of [15_000, 25_000]) {
    f.deadlines.length = 0;
    const accepted = deferred<void>();
    const closed = deferred<void>();
    f.replyTo.get = (_send, res) => {
      res.once("close", () => closed.resolve());
      accepted.resolve();
    };
    if (ms === 15_000) {
      const request = publisher.request(
        CLIENT_METHODS.coderApi,
        encodeClientMessage({ op: "get", workspaceId: WS }),
      );
      await accepted.promise;
      assert.deepEqual(
        f.deadlines.map((limit) => limit.ms),
        [ms],
      );
      f.advance(ms);
      await closed.promise;
      assert.deepEqual((await request).json, {
        ok: false,
        code: "coder_unavailable",
      });
    } else {
      // The lead is now past, as after an edge outage. The held workspace
      // read itself must abort, without reaching the probe or a POST.
      f.fire();
      await accepted.promise;
      assert.deepEqual(
        f.deadlines.map((limit) => limit.ms),
        [ms],
      );
      f.advance(ms);
      await closed.promise;
      await f.done("coder_unavailable");
      assert.deepEqual(f.posts(), []);
    }
  }
});

test("Schedule wake N2: pre-write expiry during a probe still sends no POST", async () => {
  const f = await wakeListener();
  const probing = deferred<void>();
  const peer = await f.dial(async (_payload, signal) => {
    probing.resolve();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    return encodeClientMessage({});
  });
  await sendWakeSet(peer, WAKE_DUE);
  const get = deferred<() => void>();
  f.replyTo.get = get.resolve;
  f.deadlines.length = 0;
  f.fire();
  const finishGet = await get.promise;
  f.advance(20_000);
  finishGet();
  await probing.promise;
  f.advance(5_000);
  await peer.ended;
  await f.done("coder_unavailable");
  assert.deepEqual(
    f.deadlines.map(({ ms, controller }) => [ms, controller.signal.aborted]),
    [
      [25_000, true],
      [10_000, false],
    ],
  );
  assert.deepEqual(f.posts(), []);
});

test("Schedule wake startup prunes only after a successful registry read and keeps the attempt mark", async () => {
  const f = await wakeListener();
  const publisher = await f.dial();
  await sendWakeSet(publisher, WAKE_DUE);
  // The valid unknown-method response is a completed attempt with no write.
  f.fire();
  await f.done("client_online");
  const wakesPath = join(f.stateDir, "schedule-wakes.json");
  const registryPath = join(f.stateDir, "clients.json");
  const original = await readFile(wakesPath, "utf8");
  await f.edge.clients!.close();
  await rename(registryPath, `${registryPath}.kept`);
  const withoutRegistry = await f.reopen();
  assert.ok(
    f.logs.includes(
      "client revocation check deferred: client registry unavailable",
    ),
  );
  assert.equal(await readFile(wakesPath, "utf8"), original);
  await withoutRegistry.clients!.close();
  await rename(`${registryPath}.kept`, registryPath);
  f.edge.clients!.registry.revoke(f.identity.clientId);
  await f.reopen();
  assert.deepEqual(JSON.parse(await readFile(wakesPath, "utf8")), {
    version: 1,
    clients: {},
    attempts: { [WS]: WAKE_DUE },
  });
  assert.deepEqual(f.posts(), []);
});

test("coder.api is minor-gated and bound to the registry user, not the payload or tool host", async () => {
  const fake = await startCoderFake();
  open.push(fake);
  const state = serveCoderWrites(fake);
  const vault = stubVault();
  vault.stored.set(
    "u1",
    encodeCoderTokenRecord({
      deploymentUrl: CODER_ORIGIN,
      coderUserId: CODER_OWNER,
      username: "fixture-owner",
      token: CODER_TOKEN,
      addedAt: 1,
    }),
  );
  const logs: string[] = [];
  const edge = await listenerWith(
    vault,
    createEdgeTools({ log: () => {} }),
    undefined,
    { coderDeploymentUrl: CODER_ORIGIN },
    undefined,
    logs,
    { coderEndpoint: fake.endpoint },
  );
  const identity = await enroll(edge);
  const owner = await dialClient(edge, identity);
  const other = await dialClient(edge, await enroll(edge, "u2"));
  const old = await dialClient(edge, identity, undefined, undefined, {
    ...GATEWAY_CLIENT_PROTOCOL,
    version: "gateway-client/1.21",
  });
  const raw = async (client: WorkerConnection, input: object) =>
    (await client.request(CLIENT_METHODS.coderApi, encodeClientMessage(input)))
      .json;
  const call = async <K extends CoderOp>(input: CoderClientRequest<K>) => {
    const reply = await owner.request(
      CLIENT_METHODS.coderApi,
      encodeClientMessage(input),
    );
    const answer = decodeCoderClientAnswer(input, reply);
    assert.ok(answer, `unusable reply for ${input.op}`);
    assert.doesNotMatch(
      JSON.stringify(answer),
      /SECRET-CANARY|fixture-coder-session-token/,
    );
    return answer;
  };
  await assert.rejects(raw(old, { op: "status" }), { code: "coder_outdated" });
  await assert.rejects(
    owner.request(CLIENT_METHODS.coderApi, {
      json: { op: "status" },
      text: { body: "unused" },
    }),
    { code: "invalid_params" },
  );
  for (const input of [
    { op: "get", workspaceId: WS, userId: "u1" },
    { op: "get", workspaceId: WS, deploymentUrl: CODER_ORIGIN },
    { op: "start", workspaceId: WS, versionId: ACTIVE },
    { op: "extend", workspaceId: WS, hours: 0 },
    { op: "apply", proposal: { v: 1 }, expectedName: "old-box" },
    { op: "request", path: PATH },
  ])
    assert.equal(
      ((await raw(other, input)) as { code?: string }).code,
      "invalid_params",
    );
  assert.deepEqual(vault.calls, []);
  assert.deepEqual(fake.seen, []);
  assert.deepEqual(await raw(other, { op: "get", workspaceId: WS }), {
    ok: false,
    code: "coder_not_connected",
  });
  assert.deepEqual(vault.calls, ["get u2"]);
  assert.deepEqual(fake.seen, []);
  assert.deepEqual(await call({ op: "status" }), {
    ok: true,
    op: "status",
    status: { configured: true, username: "fixture-owner" },
  });
  assert.equal((await call({ op: "get", workspaceId: WS })).ok, true);
  const config = await call({ op: "config", workspaceId: WS });
  assert.ok(config.ok);
  assert.equal(config.parameters.find((p) => p.name === "disk")?.value, "100");
  const evaluate = state.evaluate;
  state.evaluate = () =>
    form(parameter("disk", "SECRET-CANARY", { diagnostics: [diagnostic] }));
  const formError = await call({ op: "form", versionId: ACTIVE });
  assert.ok(
    !formError.ok &&
      formError.code === "coder_form_error" &&
      "parameters" in formError,
  );
  assert.equal(formError.parameters[0]?.name, "disk");
  assert.equal(formError.parameters[0]?.value, undefined);
  assert.deepEqual(formError.diagnostics, [
    { severity: "error", parameter: "disk", code: "fixture.error" },
  ]);
  state.evaluate = evaluate;

  const writes = () =>
    fake.seen.filter((item) => item.path === BUILDS || item.path === EXTEND);
  const configure = {
    op: "prepare",
    operation: "configure",
    workspaceId: WS,
    changes: { disk: "120" },
  } as const;
  const proposed = await call(configure);
  assert.ok(proposed.ok);
  state.evaluate = (version, inputs) =>
    version === ACTIVE && inputs.disk === "120"
      ? form(parameter("disk", "SECRET-CANARY", { diagnostics: [diagnostic] }))
      : evaluate(version, inputs);
  const refusal = { ok: false, code: "coder_form_error", effects: "none" };
  const requests = [
    configure,
    { op: "apply", proposal: proposed.proposal },
  ] as const;
  const replies = await Promise.all(
    requests.map((input) =>
      owner.request(CLIENT_METHODS.coderApi, encodeClientMessage(input)),
    ),
  );
  assert.deepEqual(
    replies.map((reply) => reply.json),
    [refusal, refusal],
  );
  assert.deepEqual(
    requests.map((input, i) => decodeCoderClientAnswer(input, replies[i]!)),
    [refusal, refusal],
  );
  assert.deepEqual(writes(), []);
  state.evaluate = evaluate;

  const prepared = await call({
    op: "prepare",
    operation: "delete",
    workspaceId: WS,
  });
  assert.ok(prepared.ok);
  assert.deepEqual(writes(), []);
  assert.deepEqual(
    await raw(owner, {
      op: "apply",
      proposal: prepared.proposal,
      expectedName: "old-box",
    }),
    { ok: false, code: "invalid_params", effects: "none" },
  );
  const listed = await owner.request(
    CLIENT_METHODS.toolsList,
    encodeClientMessage({}),
  );
  assert.doesNotMatch(
    JSON.stringify(listed.json),
    /coder_workspace|coder\.api/,
  );
  const tool = await owner.request(
    CLIENT_METHODS.toolsCall,
    encodeClientMessage({
      name: "coder_workspace_manage",
      args: { operation: "delete", workspaceId: WS },
    }),
  );
  assert.equal((tool.json as { ok?: boolean }).ok, false);
  assert.deepEqual(writes(), []);
  const applied = await call({ op: "apply", proposal: prepared.proposal });
  assert.ok(applied.ok);
  assert.equal(applied.outcome, "queued");
  assert.equal(applied.build.transition, "delete");
  assert.equal(
    (await call({ op: "extend", workspaceId: WS, hours: 1 })).ok,
    true,
  );
  state.row.latest_build.status = "stopped";
  state.row.latest_build.transition = "stop";
  assert.equal((await call({ op: "start", workspaceId: WS })).ok, true);
  assert.deepEqual(
    writes().map(({ path, body }) => [path, JSON.parse(body)]),
    [
      [BUILDS, { transition: "delete" }],
      [EXTEND, { deadline: "2099-01-01T02:00:00.123Z" }],
      [BUILDS, { transition: "start", template_version_id: SOURCE }],
    ],
  );
  let accepted!: () => void;
  let closed!: () => void;
  const acceptedWrite = new Promise<void>((resolve) => {
    accepted = resolve;
  });
  const writeClosed = new Promise<void>((resolve) => {
    closed = resolve;
  });
  state.onWrite = (_request, res) => {
    res.once("close", closed);
    accepted();
  };
  const controller = new AbortController();
  const cancelled = owner.request(
    CLIENT_METHODS.coderApi,
    encodeClientMessage({ op: "start", workspaceId: WS }),
    controller.signal,
  );
  await within(acceptedWrite, 2_000, "Coder received one request");
  controller.abort();
  await within(writeClosed, 2_000, "client cancel closed Coder's response");
  assert.deepEqual((await cancelled).json, {
    ok: false,
    code: "coder_unavailable",
    effects: "possible",
  });
  assert.ok(vault.calls.slice(1).every((entry) => entry === "get u1"));
  assert.doesNotMatch(
    logs.join("\n"),
    /SECRET-CANARY|fixture-coder-session-token|old-box/,
  );
  assert.equal(edge.clients!.registry.revoke(identity.clientId), true);
  const reads = vault.calls.length;
  await assert.rejects(raw(owner, { op: "start", workspaceId: WS }));
  assert.equal(vault.calls.length, reads);
  assert.equal(writes().length, 4);
});

const SET = {
  integration: "atlassian",
  site: "x.atlassian.net",
  email: "a@x.test",
  token: "FAKE-T2A-TOKEN",
  userId: "u2",
};

/** A refused call's code and text, as the client sees them. */
function failureOf(err: unknown): { code: string; text: string } {
  if (!(err instanceof WorkerRequestError)) throw err;
  return { code: err.code, text: err.message };
}

async function integrationCall(
  connection: WorkerConnection,
  method: string,
  json: object,
  signal?: AbortSignal,
): Promise<unknown> {
  return (await connection.request(method, encodeClientMessage(json), signal))
    .json;
}

test("T2a integrations.set: the exact answer, and each failure's code and fixed text", async () => {
  const vault = stubVault();
  let check: () => Promise<IntegrationCheck> = () =>
    Promise.resolve({ ok: true, displayName: "A User", accountId: "acc-1" });
  const edge = await listenerWith(
    vault,
    fakeTools(() => check()),
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const set = (json: object = SET) =>
    integrationCall(connection, CLIENT_METHODS.integrationSet, json);

  // A `userId` in the payload is ignored: the credential is u1's.
  assert.deepEqual(await set(), {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x.test",
    displayName: "A User",
    accountId: "acc-1",
  });
  assert.deepEqual(vault.calls, ["put u1"]);
  assert.ok(vault.stored.get("u1")?.includes("FAKE-T2A-TOKEN"));

  const refused = (json?: object) =>
    set(json).then(() => "answered", failureOf);
  assert.deepEqual(await refused({ ...SET, site: "x.example" }), {
    code: "integration_invalid",
    text: "The site, email or API token is not valid.",
  });
  check = () => Promise.resolve({ ok: false, problem: "rejected" });
  assert.deepEqual(await refused(), {
    code: "integration_rejected",
    text: "Atlassian rejected the email and API token.",
  });
  for (const problem of ["unreachable", "failed"] as const) {
    check = () => Promise.resolve({ ok: false, problem });
    assert.deepEqual(await refused(), {
      code: "integration_unreachable",
      text: "Atlassian could not check the credential.",
    });
  }
  check = () => Promise.resolve({ ok: true });
  vault.putAnswer = { ok: false, locked: true };
  assert.deepEqual(await refused(), {
    code: "vault_locked",
    text: "The vault is locked.",
  });
  vault.putAnswer = { ok: false, unavailable: true };
  assert.deepEqual(await refused(), {
    code: "vault_unavailable",
    text: "The vault did not answer; check the Jira status.",
  });
  // Without displayName and accountId from the check, neither is answered.
  vault.putAnswer = undefined;
  assert.deepEqual(await set(), {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x.test",
  });
});

test("T2a without tools, set, clear and status refuse tools_unavailable with its text", async () => {
  const vault = stubVault();
  const edge = await listenerWith(vault, undefined);
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  for (const [method, json] of [
    [CLIENT_METHODS.integrationSet, SET],
    [CLIENT_METHODS.integrationClear, { integration: "atlassian" }],
    [CLIENT_METHODS.integrationStatus, { integration: "atlassian" }],
    [
      CLIENT_METHODS.integrationStatus,
      { integration: "atlassian", check: true },
    ],
  ] as const)
    assert.deepEqual(
      await integrationCall(connection, method, json).then(
        () => "answered",
        failureOf,
      ),
      { code: "tools_unavailable", text: "This gateway runs no tools." },
    );
  // The tools are looked up before the vault is asked.
  assert.deepEqual(vault.calls, []);
});

test("T2a integrations.clear answers {} for the client's user; a locked vault refuses", async () => {
  const vault = stubVault();
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  vault.stored.set("u1", JSON.stringify({ site: "x", email: "e" }));
  vault.stored.set("u2", JSON.stringify({ site: "y", email: "f" }));
  const clear = () =>
    integrationCall(connection, CLIENT_METHODS.integrationClear, {
      integration: "atlassian",
      userId: "u2",
    });
  assert.deepEqual(await clear(), {});
  assert.deepEqual(vault.calls, ["clear u1"]);
  assert.deepEqual([...vault.stored.keys()], ["u2"]);
  vault.clearAnswer = { ok: false, locked: true };
  assert.deepEqual(await clear().then(() => "answered", failureOf), {
    code: "vault_locked",
    text: "The vault is locked.",
  });
  vault.clearAnswer = { ok: false, unavailable: true };
  assert.deepEqual(await clear().then(() => "answered", failureOf), {
    code: "vault_unavailable",
    text: "The vault did not answer; check the Jira status.",
  });
});

test("T2a integrations.status without check: each vault outcome's answer, and no check", async () => {
  const vault = stubVault();
  let checks = 0;
  const edge = await listenerWith(
    vault,
    fakeTools(() => {
      checks += 1;
      return Promise.resolve({ ok: true });
    }),
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const status = () =>
    integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "atlassian",
      userId: "u2",
    });
  vault.stored.set(
    "u2",
    JSON.stringify({ site: "y.atlassian.net", email: "b@y" }),
  );
  assert.deepEqual(await status(), { connected: false, connectWith: "token" });
  vault.getAnswer = { ok: false, locked: true };
  assert.deepEqual(await status(), {
    connected: false,
    connectWith: "token",
    problem: "vault_locked",
  });
  vault.getAnswer = { ok: false, unavailable: true };
  assert.deepEqual(await status(), {
    connected: false,
    connectWith: "token",
    problem: "vault_unavailable",
  });
  vault.getAnswer = { ok: true, credential: "not a credential" };
  assert.deepEqual(await status(), {
    connected: false,
    problem: "invalid",
    connectWith: "token",
  });
  vault.getAnswer = undefined;
  vault.stored.set(
    "u1",
    JSON.stringify({ site: "x.atlassian.net", email: "a@x", token: "T" }),
  );
  assert.deepEqual(await status(), {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x",
  });
  assert.equal(checks, 0);
  assert.ok(vault.calls.every((call) => call === "get u1"));
});

test("T2a integrations.status with check: a failed check is an answer, not a refusal", async () => {
  const vault = stubVault();
  let check: () => Promise<IntegrationCheck> = () =>
    Promise.resolve({ ok: true, displayName: "A User", accountId: "acc-1" });
  const edge = await listenerWith(
    vault,
    fakeTools(() => check()),
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  vault.stored.set(
    "u1",
    JSON.stringify({ site: "x.atlassian.net", email: "a@x", token: "T" }),
  );
  const status = () =>
    integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "atlassian",
      check: true,
    });
  assert.deepEqual(await status(), {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x",
    displayName: "A User",
    accountId: "acc-1",
  });
  for (const problem of ["rejected", "unreachable", "failed"] as const) {
    check = () => Promise.resolve({ ok: false, problem });
    assert.deepEqual(await status(), {
      connected: false,
      kind: "token",
      connectWith: "token",
      site: "x.atlassian.net",
      email: "a@x",
      problem,
    });
  }
});

// --- 1.14: integrations.status for GitHub, Slack and Google (Task-1631, Task-1464)

const STATUS_TOKEN_SENTINEL = "FAKE-T1631-STATUS-TOKEN-SENTINEL";

test("1.14 integrations.status github: the PAT's login and problem, never the token, its kind or when it was added", async () => {
  const vault = stubVault();
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
    undefined,
    {
      githubPersonalTokens: true,
    },
  );
  const ops = edge.clients!.userOperations;
  const checks: boolean[] = [];
  let answer: unknown = { configured: false };
  ops.githubPatStatus = (_userId, { check }) => {
    checks.push(check);
    return Promise.resolve(
      answer as Awaited<ReturnType<typeof ops.githubPatStatus>>,
    );
  };
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const status = (check?: boolean) =>
    integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "github",
      ...(check !== undefined ? { check } : {}),
    });
  assert.deepEqual(await status(), { pat: { configured: false } });
  answer = {
    configured: true,
    login: "acme-dev",
    tokenKind: "classic",
    addedAt: 1_900_000_000_000,
    token: STATUS_TOKEN_SENTINEL,
  };
  const connected = await status();
  assert.deepEqual(connected, { pat: { configured: true, login: "acme-dev" } });
  // A check whose token GitHub refuses (`userOperationsGithubPat.test.ts`
  // drives the loopback 401) is the problem, the login kept.
  answer = { ...(answer as object), problem: "rejected" };
  const rejected = await status(true);
  assert.deepEqual(rejected, {
    pat: { configured: true, login: "acme-dev", problem: "rejected" },
  });
  assert.deepEqual(checks, [false, false, true]);
  for (const json of [connected, rejected].map((a) => JSON.stringify(a))) {
    assert.ok(!json.includes(STATUS_TOKEN_SENTINEL));
    assert.ok(!json.includes("tokenKind"));
    assert.ok(!json.includes("addedAt"));
    assert.ok(!json.includes("classic"));
  }
});

test("1.14 integrations.status github: with the switch off the answer is pat null, with no vault read", async () => {
  const vault = stubVault();
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "github",
      check: true,
    }),
    { pat: null },
  );
  assert.deepEqual(vault.calls, []);
});

test("1.14 integrations.status github: another refusal stays a refusal", async () => {
  const vault = stubVault();
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
    undefined,
    {
      githubPersonalTokens: true,
    },
  );
  edge.clients!.userOperations.githubPatStatus = () =>
    Promise.reject(new UserOperationRefusal("vault_locked"));
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const refused = await integrationCall(
    connection,
    CLIENT_METHODS.integrationStatus,
    { integration: "github" },
  ).then(
    () => assert.fail("answered"),
    (err: unknown) => failureOf(err),
  );
  assert.equal(refused.code, "vault_locked");
});

function slackTools(): EdgeTools {
  const tools = fakeTools(() => Promise.resolve({ ok: true }));
  tools.integrations.slack = {
    ...tools.integrations.slack,
    describe: (credential: string) => {
      const { teamName } = JSON.parse(credential) as { teamName?: string };
      return teamName !== undefined ? { teamName } : {};
    },
  } as EdgeTools["integrations"]["slack"];
  return tools;
}

test("1.14 integrations.status slack: the workspace's name or not connected with why, never the token", async () => {
  const vault = stubVault();
  const edge = await listenerWith(vault, slackTools());
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const status = () =>
    integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "slack",
    });
  assert.deepEqual(await status(), { connected: false });
  vault.stored.set(
    "u1",
    JSON.stringify({ teamName: "Acme", token: STATUS_TOKEN_SENTINEL }),
  );
  const named = await status();
  assert.deepEqual(named, { connected: true, teamName: "Acme" });
  assert.ok(!JSON.stringify(named).includes(STATUS_TOKEN_SENTINEL));
  vault.stored.set("u1", JSON.stringify({ token: STATUS_TOKEN_SENTINEL }));
  assert.deepEqual(await status(), { connected: true });
  vault.getAnswer = { ok: false, locked: true };
  assert.deepEqual(await status(), {
    connected: false,
    problem: "vault_locked",
  });
});

test("1.14 integrations.status slack without tools is refused tools_unavailable", async () => {
  const edge = await listenerWith(stubVault(), undefined);
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const refused = await integrationCall(
    connection,
    CLIENT_METHODS.integrationStatus,
    { integration: "slack" },
  ).then(
    () => assert.fail("answered"),
    (err: unknown) => failureOf(err),
  );
  assert.equal(refused.code, "tools_unavailable");
});

test("1.14 integrations.status google: the account's email, never the scope or token", async () => {
  const vault = stubVault();
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const status = () =>
    integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "google",
    });
  assert.deepEqual(await status(), { connected: false });
  vault.stored.set(
    "u1",
    JSON.stringify({
      kind: "google-oauth",
      email: "dev@example.test",
      scope: "openid https://www.googleapis.com/auth/gmail.readonly",
      accessToken: STATUS_TOKEN_SENTINEL,
    }),
  );
  const connected = await status();
  assert.deepEqual(connected, { connected: true, email: "dev@example.test" });
  const json = JSON.stringify(connected);
  assert.ok(!json.includes("scope"));
  assert.ok(!json.includes("gmail"));
  assert.ok(!json.includes(STATUS_TOKEN_SENTINEL));
  vault.getAnswer = { ok: false, unavailable: true };
  assert.deepEqual(await status(), {
    connected: false,
    problem: "vault_unavailable",
  });
});

// --- 1.15: Forgejo, Context7 and Brave status (Task-1632) ------------------

const STATUS_BODY_SENTINEL = "FAKE-T1632-UPSTREAM-BODY-SENTINEL";

function gatewayCredentialStatus(
  connection: WorkerConnection,
  integration: string,
  check?: boolean,
) {
  return integrationCall(connection, CLIENT_METHODS.integrationStatus, {
    integration,
    ...(check !== undefined ? { check } : {}),
    userId: "u2", // The record is always the authenticated client's user.
  });
}

test("1.15 Forgejo status uses the canonical hello instance and never returns token data", async () => {
  const vault = stubVault();
  const fake = await startForgejoFake();
  open.push(fake);
  const logs: string[] = [];
  const edge = await listenerWith(
    vault,
    undefined,
    undefined,
    { forgejoBaseUrl: "https://Git.Example.test/" },
    undefined,
    logs,
    { forgejoApiEndpoint: fake.endpoint },
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const hello = await integrationCall(connection, CLIENT_METHODS.hello, {});
  assert.deepEqual(hello, {
    clientId: edge.clients!.registry.clients()[0]!.id,
    userId: "u1",
    forgejoInstance: "https://git.example.test",
  });
  const status = (check?: boolean) =>
    gatewayCredentialStatus(connection, "forgejo", check);
  assert.deepEqual(await status(), { token: { configured: false } });
  const record = {
    baseUrl: "https://git.example.test",
    login: "alice",
    forgejoUserId: 7,
    token: STATUS_TOKEN_SENTINEL,
    addedAt: 1_900_000_000_000,
  };
  vault.stored.set("u1", encodeForgejoTokenRecord(record));
  const connected = await status();
  assert.deepEqual(connected, { token: { configured: true, login: "alice" } });
  assert.equal(fake.seen.length, 0);
  fake.respond(forgejoJson(401, { message: STATUS_BODY_SENTINEL }));
  const rejected = await status(true);
  assert.deepEqual(rejected, {
    token: { configured: true, login: "alice", problem: "rejected" },
  });
  assert.deepEqual(
    fake.seen.map(({ url, host }) => [url, host]),
    [["/api/v1/user", "git.example.test"]],
  );
  vault.stored.set(
    "u1",
    encodeForgejoTokenRecord({
      ...record,
      baseUrl: "https://other.example.test",
    }),
  );
  const reconnect = await status(true);
  assert.deepEqual(reconnect, {
    token: { configured: true, login: "alice", problem: "reconnect" },
  });
  assert.equal(
    fake.seen.length,
    1,
    "a token for another instance is never probed",
  );
  vault.getAnswer = { ok: false, locked: true };
  const refusal = await status(true).then(
    () => assert.fail("answered"),
    failureOf,
  );
  assert.equal(refusal.code, "vault_locked");
  const answers = JSON.stringify([connected, rejected, reconnect, refusal]);
  assert.doesNotMatch(answers, /addedAt|baseUrl/);
  for (const text of [answers, ...logs]) {
    assert.ok(!text.includes(STATUS_TOKEN_SENTINEL));
    assert.ok(!text.includes(STATUS_BODY_SENTINEL));
  }
  assert.deepEqual(
    vault.calls,
    Array.from({ length: 5 }, () => "get u1"),
  );
});

test("1.15 hello and status name no Forgejo instance, and startup refuses an invalid instance", async () => {
  const vault = stubVault();
  const edge = await listenerWith(vault, undefined);
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const hello = await integrationCall(connection, CLIENT_METHODS.hello, {});
  assert.equal((hello as { forgejoInstance: unknown }).forgejoInstance, null);
  assert.deepEqual(await gatewayCredentialStatus(connection, "forgejo", true), {
    token: null,
  });
  await assert.rejects(
    listenerWith(vault, undefined, undefined, { forgejoBaseUrl: "http://x" }),
    {
      message: "forgejo.baseUrl is not an https:// instance URL",
    },
  );
  assert.deepEqual(vault.calls, []);
});

test.each([
  ["context7", "context7.com", "/api/v2/libs/search?libraryName=react"],
  ["brave", "api.search.brave.com", "/res/v1/web/search?q=test&count=1"],
] as const)(
  "1.15 %s status distinguishes stored, absent, rejected and unreachable",
  async (service, host, path) => {
    const fake = await startForgejoFake(host);
    open.push(fake);
    const vault = stubVault();
    const logs: string[] = [];
    const edge = await listenerWith(
      vault,
      undefined,
      undefined,
      { keyedServices: { context7: true, brave: true, tempo: false } },
      undefined,
      logs,
      { apiKeyEndpoints: { [service]: fake.endpoint } },
    );
    const connection = await dialClient(edge, await enroll(edge, "u1"));
    const status = (check?: boolean) =>
      gatewayCredentialStatus(connection, service, check);
    assert.deepEqual(await status(), { key: { configured: false } });
    vault.stored.set(
      "u1",
      encodeApiKeyRecord({
        token: STATUS_TOKEN_SENTINEL,
        addedAt: 1_900_000_000_000,
      }),
    );
    const connected = await status();
    assert.deepEqual(connected, { key: { configured: true } });
    assert.equal(fake.seen.length, 0);
    fake.respond(forgejoJson(401, { message: STATUS_BODY_SENTINEL }));
    const rejected = await status(true);
    assert.deepEqual(rejected, {
      key: { configured: true, problem: "rejected" },
    });
    fake.respond(forgejoJson(502, { message: STATUS_BODY_SENTINEL }));
    const refusal = await status(true).then(
      () => assert.fail("answered"),
      failureOf,
    );
    assert.equal(refusal.code, "integration_unreachable");
    assert.deepEqual(
      fake.seen.map(({ url }) => url),
      [path, path],
    );
    const answers = JSON.stringify([connected, rejected, refusal]);
    assert.ok(!answers.includes("addedAt"));
    for (const text of [answers, ...logs]) {
      assert.ok(!text.includes(STATUS_TOKEN_SENTINEL));
      assert.ok(!text.includes(STATUS_BODY_SENTINEL));
    }
  },
);

test("1.15 keyed status returns null only for an off service and does not offer Tempo", async () => {
  const vault = stubVault();
  const edge = await listenerWith(vault, undefined, undefined, {
    keyedServices: { context7: false, brave: false, tempo: true },
  });
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  for (const service of ["context7", "brave"])
    assert.deepEqual(await gatewayCredentialStatus(connection, service, true), {
      key: null,
    });
  const tempo = await gatewayCredentialStatus(connection, "tempo").then(
    () => assert.fail("answered"),
    failureOf,
  );
  assert.equal(tempo.code, "invalid_params");
  assert.deepEqual(vault.calls, []);
});

test("T2a beside: a second write while one runs answers integration_busy with its text; a cancelled set still frees the slot", async () => {
  const vault = stubVault();
  const { tools, settles } = heldChecks();
  const edge = await listenerWith(vault, tools);
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const controller = new AbortController();
  const pending = integrationCall(
    connection,
    CLIENT_METHODS.integrationSet,
    SET,
    controller.signal,
  );
  await vi.waitFor(() => assert.equal(settles.length, 1));
  const busy = {
    code: "integration_busy",
    text: "Another change to this credential is still running. Try again.",
  };
  for (const [method, json] of [
    [CLIENT_METHODS.integrationSet, SET],
    [CLIENT_METHODS.integrationClear, { integration: "atlassian" }],
  ] as const)
    assert.deepEqual(
      await integrationCall(connection, method, json).then(
        () => "answered",
        failureOf,
      ),
      busy,
    );
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "atlassian",
    }),
    { connected: false, connectWith: "token" },
  );
  // The client's cancel changes nothing; the set ends, then frees the slot.
  controller.abort();
  settles[0]!({ ok: true });
  assert.deepEqual(await pending, {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x.test",
  });
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationClear, {
      integration: "atlassian",
    }),
    {},
  );
});

/**
 * A check that answers ok after `ms` unless its deadline aborts first, then
 * unreachable, as the real one does; records whether its signal was already
 * aborted when it began.
 */
function timedCheck(ms: number, entries: boolean[]) {
  return (signal: AbortSignal): Promise<IntegrationCheck> => {
    entries.push(signal.aborted);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true }), ms);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve({ ok: false, problem: "unreachable" });
      });
    });
  };
}

test("T2a each check's deadline starts at the check, after the vault read", async () => {
  const vault = stubVault();
  const entries: boolean[] = [];
  let checkMs = 100;
  const edge = await listenerWith(
    vault,
    fakeTools((signal) => timedCheck(checkMs, entries)(signal)),
    200,
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  vault.stored.set(
    "u1",
    JSON.stringify({ site: "x.atlassian.net", email: "a@x", token: "T" }),
  );
  vault.getDelayMs = 300;
  const status = (check: boolean) =>
    integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "atlassian",
      check,
    });

  // A 300 ms read, then a 100 ms check under a 200 ms deadline: connected.
  assert.deepEqual(await status(true), {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x",
  });
  assert.deepEqual(entries, [false]);
  // The same slow read unchecked never reaches a check.
  assert.deepEqual(await status(false), {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x",
  });
  assert.equal(entries.length, 1);

  // A set's 100 ms check under the 200 ms deadline succeeds.
  vault.getDelayMs = 0;
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationSet, SET),
    {
      connected: true,
      kind: "token",
      connectWith: "token",
      site: "x.atlassian.net",
      email: "a@x.test",
    },
  );
  // A check longer than the deadline is cut: the deadline is in force.
  checkMs = 400;
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationSet, SET).then(
      () => "answered",
      failureOf,
    ),
    {
      code: "integration_unreachable",
      text: "Atlassian could not check the credential.",
    },
  );
  assert.deepEqual(entries, [false, false, false]);
});

test("T2a a client's cancel during a set's check does not change its outcome", async () => {
  const vault = stubVault();
  const signals: AbortSignal[] = [];
  let release = (): void => {};
  const edge = await listenerWith(
    vault,
    fakeTools((signal) => {
      signals.push(signal);
      return new Promise((resolve) => {
        release = () => resolve({ ok: true });
      });
    }),
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const controller = new AbortController();
  const pending = integrationCall(
    connection,
    CLIENT_METHODS.integrationSet,
    SET,
    controller.signal,
  );
  await vi.waitFor(() => assert.equal(signals.length, 1));
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(signals[0]!.aborted, false);
  release();
  assert.deepEqual(await pending, {
    connected: true,
    kind: "token",
    connectWith: "token",
    site: "x.atlassian.net",
    email: "a@x.test",
  });
  assert.deepEqual(vault.calls, ["put u1"]);
});

// --- the seam's client operations (Task-1405 T3) --------------------------

test("T3 the seam's client operations: another user's client is unknown; a revoke takes effect at once", async () => {
  const run = fakeLogin();
  const gateway = await gatewayWithClients(run.drivers);
  const ops = gateway.clients!.userOperations;
  const identity = await enroll(gateway, "u1");
  const connection = await dialClient(gateway, identity);
  const { leaseId } = await grant(connection);
  await startLogin(connection);
  const refusal = (call: () => unknown) =>
    assert.throws(
      call,
      (err: unknown) =>
        err instanceof UserOperationRefusal && err.code === "unknown_client",
    );

  // u2 cannot touch u1's client, which stays active and unchanged.
  refusal(() => ops.revokeClient("u2", identity.clientId));
  refusal(() => ops.mintMcpToken("u2", identity.clientId));
  refusal(() => ops.revokeMcpToken("u2", identity.clientId));
  assert.deepEqual(ops.clients("u2"), []);
  assert.deepEqual(
    ops.clients("u1").map((client) => client.id),
    [identity.clientId],
  );
  assert.equal(connection.isEnded, false);

  // Synchronously after the call, before any poll tick: lease and login gone.
  ops.revokeClient("u1", identity.clientId);
  assert.ok(
    gateway.leases.records().find((lease) => lease.leaseId === leaseId)!
      .revoked,
  );
  assert.equal(run.cancels(), 1);
  await connection.ended;
  assert.deepEqual(ops.clients("u1"), []);
  refusal(() => ops.mintMcpToken("u1", identity.clientId));
  refusal(() => ops.revokeClient("u1", identity.clientId));
  // The fake driver ignores its cancel; end it so the gateway can close.
  run.complete();
});

test("T3 setAtlassian stores under the given user only", async () => {
  const vault = stubVault();
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
  );
  const ops = edge.clients!.userOperations;
  assert.deepEqual(
    await ops.setAtlassian("u2", {
      site: "x.atlassian.net",
      email: "b@x.test",
      token: "FAKE-T3",
    }),
    {
      connected: true,
      kind: "token",
      connectWith: "token",
      site: "x.atlassian.net",
      email: "b@x.test",
    },
  );
  assert.deepEqual(vault.calls, ["put u2"]);
  assert.deepEqual([...vault.stored.keys()], ["u2"]);
  assert.deepEqual(await ops.atlassianStatus("u1", { check: false }), {
    connected: false,
    connectWith: "token",
  });
});

// --- one Atlassian write per user (Task-1405, rv-1405-c01 C2) -------------

const CREDENTIAL = { site: "x.atlassian.net", email: "a@x", token: "T" };

/** Checks held until the test settles them, each with its own answer. */
function heldChecks() {
  const settles: ((answer: IntegrationCheck) => void)[] = [];
  const tools = fakeTools(
    () => new Promise<IntegrationCheck>((resolve) => settles.push(resolve)),
  );
  return { tools, settles };
}

const isBusy = (err: unknown) =>
  err instanceof UserOperationRefusal && err.code === "integration_busy";

test("while a set runs, another set or a clear of that user is refused busy at once and changes nothing; status answers", async () => {
  const vault = stubVault();
  const { tools, settles } = heldChecks();
  const ops = (await listenerWith(vault, tools)).clients!.userOperations;
  const held = ops.setAtlassian("u1", CREDENTIAL);
  await vi.waitFor(() => assert.equal(settles.length, 1));
  await assert.rejects(
    ops.setAtlassian("u1", { ...CREDENTIAL, email: "late@x" }),
    isBusy,
  );
  await assert.rejects(ops.clearAtlassian("u1"), isBusy);
  // A malformed set is refused for what it is, without the slot.
  await assert.rejects(
    ops.setAtlassian("u1", { ...CREDENTIAL, site: "x.example" }),
    (err: unknown) =>
      err instanceof UserOperationRefusal && err.code === "integration_invalid",
  );
  assert.equal(settles.length, 1);
  assert.deepEqual(await ops.atlassianStatus("u1", { check: false }), {
    connected: false,
    connectWith: "token",
  });
  // Another user is not held.
  const other = ops.setAtlassian("u2", CREDENTIAL);
  await vi.waitFor(() => assert.equal(settles.length, 2));
  settles[1]!({ ok: true });
  await other;
  settles[0]!({ ok: true });
  await held;
  assert.deepEqual(vault.calls, ["get u1", "put u2", "put u1"]);
  assert.ok(vault.stored.get("u1")?.includes("a@x"));
});

test("the slot is free again after a success, a refusal, a failed write and a deadline", async () => {
  const vault = stubVault();
  const { tools, settles } = heldChecks();
  const ops = (await listenerWith(vault, tools)).clients!.userOperations;
  let used = 0;
  /** Settles the next held check with `answer`; the call's outcome. */
  const settleNext = async (
    run: Promise<unknown>,
    answer: IntegrationCheck,
  ): Promise<unknown> => {
    await vi.waitFor(() => assert.ok(settles.length > used));
    settles[used++]!(answer);
    return run.then(
      () => "ok",
      (err: unknown) =>
        err instanceof UserOperationRefusal ? err.code : "thrown",
    );
  };
  assert.equal(
    await settleNext(ops.setAtlassian("u1", CREDENTIAL), { ok: true }),
    "ok",
  );
  assert.equal(
    await settleNext(ops.setAtlassian("u1", CREDENTIAL), {
      ok: false,
      problem: "rejected",
    }),
    "integration_rejected",
  );
  vault.putAnswer = { ok: false, locked: true };
  assert.equal(
    await settleNext(ops.setAtlassian("u1", CREDENTIAL), { ok: true }),
    "vault_locked",
  );
  vault.putAnswer = undefined;
  vault.clearAnswer = { ok: false, unavailable: true };
  await assert.rejects(
    ops.clearAtlassian("u1"),
    (err: unknown) =>
      err instanceof UserOperationRefusal && err.code === "vault_unavailable",
  );
  vault.clearAnswer = undefined;
  await ops.clearAtlassian("u1");
  assert.deepEqual(await ops.atlassianStatus("u1", { check: false }), {
    connected: false,
    connectWith: "token",
  });

  // A check cut by its deadline frees the slot too.
  const timed = stubVault();
  const entries: boolean[] = [];
  const timedOps = (
    await listenerWith(
      timed,
      fakeTools((signal) => timedCheck(400, entries)(signal)),
      100,
    )
  ).clients!.userOperations;
  await assert.rejects(
    timedOps.setAtlassian("u1", CREDENTIAL),
    (err: unknown) =>
      err instanceof UserOperationRefusal &&
      err.code === "integration_unreachable",
  );
  assert.deepEqual(entries, [false]);
  await timedOps.clearAtlassian("u1");
  assert.deepEqual(timed.calls, ["clear u1"]);
});

// --- tools.list and tools.call (Task-1398) ---------------------------------

const STUB_LISTING = [
  {
    name: "stub_read",
    description: "A stub tool.",
    inputSchema: {
      type: "object" as const,
      properties: {},
      additionalProperties: false as const,
    },
    effect: "read" as const,
    actionKey: "jira:read",
  },
];

interface HostCall {
  name: string;
  args: unknown;
  clientId: string;
  signal: AbortSignal | undefined;
}

async function gatewayWithHost(
  call: (
    caller: Parameters<EdgeTools["host"]["callForClient"]>[2],
  ) => Promise<ToolAnswer>,
  calls: HostCall[],
): Promise<RunningGateway> {
  const gateway = await startGateway({
    stateDir: await mkdtemp(join(DATA_DIR, "client-listener-")),
    upstreams: upstreams.overrides,
    clients: {},
    tools: fakeTools(() => Promise.resolve({ ok: true }), {
      list: () => STUB_LISTING,
      callForClient: (name, args, caller) => {
        calls.push({
          name,
          args,
          clientId: caller.clientId,
          signal: caller.signal,
        });
        return call(caller);
      },
    }),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("u1");
  gateway.clients!.registry.addUser("u2");
  return gateway;
}

test("tools.list answers the host's listing; tools.call runs it with the registry's user", async () => {
  const calls: HostCall[] = [];
  let answer: ToolAnswer = { ok: false, code: "tool_error", message: "Nope." };
  const gateway = await gatewayWithHost(async (caller) => {
    // The credential the host reads names whose it is.
    const outcome = await caller.credential("atlassian", caller.signal!);
    return outcome.ok
      ? { ok: true, text: JSON.parse(outcome.credential).email as string }
      : answer;
  }, calls);
  const identity = await enroll(gateway, "u1");
  const connection = await dialClient(gateway, identity);
  assert.deepEqual(
    (
      await connection.request(
        CLIENT_METHODS.toolsList,
        encodeClientMessage({}),
      )
    ).json,
    // A 1.13 client also learns the Pandeck-hosted tools that are off: none.
    { tools: STUB_LISTING, localToolsOff: [] },
  );

  // Nothing stored: the tool's own failure is the answer, not a failed call.
  const call = (json: object) =>
    connection.request(CLIENT_METHODS.toolsCall, encodeClientMessage(json));
  assert.deepEqual((await call({ name: "stub_read" })).json, answer);
  assert.deepEqual(calls[0]!.args, {});
  assert.equal(calls[0]!.clientId, identity.clientId);

  await connection.request(
    CLIENT_METHODS.integrationSet,
    encodeClientMessage({
      integration: "atlassian",
      site: "x.atlassian.net",
      email: "u1@x.test",
      token: "FAKE-TOOL-TOKEN",
    }),
  );
  // A `userId` in the payload is ignored: the credential is u1's.
  answer = { ok: false, code: "failed", message: "unused" };
  assert.deepEqual(
    (await call({ name: "stub_read", args: { a: 1 }, userId: "u2" })).json,
    { ok: true, text: "u1@x.test" },
  );
  assert.deepEqual(calls[1]!.args, { a: 1 });
});

test("tools.call passes card opt-in only from a 1.21 client that asked", async () => {
  const calls: HostCall[] = [];
  const requested: (true | undefined)[] = [];
  const gateway = await gatewayWithHost(async (caller) => {
    requested.push(caller.cardPayload);
    return {
      ok: true,
      text: "{}",
      ...(caller.cardPayload ? { cardPayload: '{"events":[]}' } : {}),
    };
  }, calls);
  const identity = await enroll(gateway);
  for (const version of ["gateway-client/1.20", "gateway-client/1.21"]) {
    const connection = await dialClient(
      gateway,
      identity,
      undefined,
      undefined,
      { ...GATEWAY_CLIENT_PROTOCOL, version },
    );
    for (const flag of [undefined, true]) {
      const answer = await connection.request(
        CLIENT_METHODS.toolsCall,
        encodeClientMessage({
          name: "stub_read",
          ...(flag ? { cardPayload: flag } : {}),
        }),
      );
      if (flag && version.endsWith(".21"))
        assert.deepEqual(answer.json, {
          ok: true,
          text: "{}",
          cardPayload: '{"events":[]}',
        });
      else assert.deepEqual(answer.json, { ok: true, text: "{}" });
    }
    connection.end("test done");
  }
  assert.deepEqual(requested, [undefined, undefined, undefined, true]);
  assert.deepEqual(
    calls.map(({ args }) => args),
    [{}, {}, {}, {}],
  );
});

test("tools.call refuses a malformed name or arguments before the host", async () => {
  const calls: HostCall[] = [];
  const gateway = await gatewayWithHost(
    () => Promise.resolve({ ok: true, text: "{}" }),
    calls,
  );
  const connection = await dialClient(gateway, await enroll(gateway));
  for (const json of [
    {},
    { name: "Bad-Name" },
    { name: "x".repeat(65) },
    { name: "stub_read", args: [1] },
    { name: "stub_read", args: "x" },
    { name: "stub_read", args: null },
  ])
    await assert.rejects(
      connection.request(CLIENT_METHODS.toolsCall, encodeClientMessage(json)),
      (err: unknown) =>
        err instanceof WorkerRequestError && err.code === "invalid_params",
    );
  assert.equal(calls.length, 0);
});

test("a client's cancel and its connection's end abort the host's call", async () => {
  const calls: HostCall[] = [];
  const gateway = await gatewayWithHost(
    (caller) =>
      new Promise<ToolAnswer>((resolve) =>
        caller.signal!.addEventListener("abort", () =>
          resolve({
            ok: false,
            code: "cancelled",
            message: "The call was cancelled.",
          }),
        ),
      ),
    calls,
  );
  const identity = await enroll(gateway);
  const connection = await dialClient(gateway, identity);
  const controller = new AbortController();
  const pending = connection.request(
    CLIENT_METHODS.toolsCall,
    encodeClientMessage({ name: "stub_read" }),
    controller.signal,
  );
  await vi.waitFor(() => assert.equal(calls.length, 1));
  controller.abort();
  // The cancel frame reaches the host, whose answer still settles the call.
  assert.deepEqual((await pending).json, {
    ok: false,
    code: "cancelled",
    message: "The call was cancelled.",
  });
  assert.ok(calls[0]!.signal!.aborted);

  const second = await dialClient(gateway, identity);
  void second
    .request(
      CLIENT_METHODS.toolsCall,
      encodeClientMessage({ name: "stub_read" }),
    )
    .catch(() => {});
  await vi.waitFor(() => assert.equal(calls.length, 2));
  second.end("test over");
  await vi.waitFor(() => assert.ok(calls[1]!.signal!.aborted));
});

// --- model-port deadlines (plan Task-1401 §0, §9 M1-M6, M3b) -------------

/** Test bounds: every expiry happens well inside a 5 s outer deadline. */
const SHORT: ModelDeadlines = { headersMs: 500, requestMs: 1_500, idleMs: 500 };

/** Rejects unless `promise` settles within `ms`. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what}: not within ${ms} ms`)),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

interface RawModel {
  socket: tls.TLSSocket;
  /** Everything the edge sent, as text. */
  received: () => string;
  /** Resolves on the client socket's `close`, with `Date.now()` then. */
  closed: Promise<number>;
  /** Resolves once `received()` satisfies `done`, within `ms`. */
  until: (done: (text: string) => boolean, ms: number) => Promise<void>;
}

/** An enrolled client's raw mutual-TLS connection to the model port. */
async function dialModel(
  gateway: RunningGateway,
  identity: Identity,
): Promise<RawModel> {
  const socket = tls.connect({
    host: "127.0.0.1",
    port: gateway.clients!.modelPort,
    ca: gateway.clients!.caPem,
    key: identity.key,
    cert: identity.cert,
  });
  open.push({ close: () => socket.destroy() });
  socket.on("error", () => {});
  let text = "";
  const waiters = new Set<() => void>();
  socket.on("data", (chunk: Buffer) => {
    text += chunk.toString("latin1");
    for (const waiter of waiters) waiter();
  });
  const closed = new Promise<number>((resolve) =>
    socket.once("close", () => resolve(Date.now())),
  );
  await within(
    new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    }),
    5_000,
    "model-port handshake",
  );
  return {
    socket,
    received: () => text,
    closed,
    until: (done, ms) =>
      within(
        new Promise<void>((resolve) => {
          const check = (): void => {
            if (!done(text)) return;
            waiters.delete(check);
            resolve();
          };
          waiters.add(check);
          check();
        }),
        ms,
        "model-port response",
      ),
  };
}

/** A forwarded Claude request's head, for `body` or a declared length. */
function requestHead(token: string, length: number): string {
  return (
    `POST ${CLAUDE_PATH} HTTP/1.1\r\nhost: edge\r\n` +
    `authorization: Bearer ${token}\r\ncontent-type: application/json\r\n` +
    `content-length: ${length}\r\n\r\n`
  );
}

function fullRequest(token: string, body: string): string {
  return requestHead(token, Buffer.byteLength(body)) + body;
}

/** A Claude upstream that records request starts and aborts. */
async function observedUpstream(
  claude: (seen: { body: Buffer }, res: http.ServerResponse) => void,
): Promise<{
  upstream: FakeUpstreams;
  started: () => number;
  aborted: () => number;
}> {
  let started = 0;
  let aborted = 0;
  const upstream = await startFakeUpstreams({
    claude,
    claudeStarted: (req) => {
      started++;
      req.once("close", () => {
        if (!req.complete) aborted++;
      });
    },
  });
  open.push(upstream);
  return { upstream, started: () => started, aborted: () => aborted };
}

/** Writes `chunks` `gapMs` apart, then ends: a long, quiet model stream. */
function quietStream(chunks: string[], gapMs: number) {
  return (res: http.ServerResponse): void => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    let next = 0;
    const timer = setInterval(() => {
      if (res.destroyed) return clearInterval(timer);
      res.write(chunks[next]!);
      if (++next === chunks.length) {
        clearInterval(timer);
        res.end();
      }
    }, gapMs);
  };
}

/** A client, its lease token and the gateway, with test or production bounds. */
async function deadlineSetup(
  upstream: FakeUpstreams,
  bounds: ModelDeadlines | "production" = SHORT,
) {
  const gateway = await gatewayWithClients(undefined, undefined, {
    upstreams: upstream,
    ...(bounds === "production" ? {} : { modelDeadlines: bounds }),
  });
  if (bounds === "production")
    assert.equal(gateway.clients!.modelDeadlines.requestMs, 300_000);
  const identity = await enroll(gateway);
  const { token } = await grant(await dialClient(gateway, identity));
  return { gateway, identity, token };
}

/** The chunked body's end, after the last chunk. */
const CHUNKED_END = "\r\n0\r\n\r\n";
const STREAM = [
  "data: one\n\n",
  "data: two\n\n",
  "data: three\n\n",
  "data: four\n\n",
];

test("M1 stalled headers: a request line and a header, then nothing, is closed at the headers bound", async () => {
  const { upstream, started } = await observedUpstream(() => {});
  const { gateway, identity } = await deadlineSetup(upstream);
  const model = await dialModel(gateway, identity);
  const from = Date.now();
  model.socket.write(`POST ${CLAUDE_PATH} HTTP/1.1\r\nhost: edge\r\n`);
  const at = await within(model.closed, 5_000, "stalled headers close");
  assert.ok(
    at - from <= SHORT.headersMs + 1_000,
    `closed after ${at - from} ms`,
  );
  assert.equal(started(), 0);
  assert.equal(model.received(), "");
});

test("M1 stalled headers: one header byte every 100 ms is closed at the headers bound", async () => {
  const { upstream, started } = await observedUpstream(() => {});
  const { gateway, identity } = await deadlineSetup(upstream);
  const model = await dialModel(gateway, identity);
  const from = Date.now();
  model.socket.write(`POST ${CLAUDE_PATH} HTTP/1.1\r\n`);
  // Bytes keep arriving faster than the idle bound; only the headers timer
  // can end this.
  const header = "x-slow: " + "a".repeat(200);
  let sent = 0;
  const drip = setInterval(() => {
    if (model.socket.destroyed) return clearInterval(drip);
    model.socket.write(header[sent++ % header.length]!);
  }, 100);
  open.push({ close: () => clearInterval(drip) });
  const at = await within(model.closed, 5_000, "dripped headers close");
  clearInterval(drip);
  assert.ok(at - from >= SHORT.headersMs - 50, `closed after ${at - from} ms`);
  assert.ok(
    at - from <= SHORT.headersMs + 1_000,
    `closed after ${at - from} ms`,
  );
  assert.equal(started(), 0);
});

test("M2 stalled body: a dripped body is closed at the request bound and the upstream request is aborted", async () => {
  const { upstream, started, aborted } = await observedUpstream((_seen, res) =>
    res.end('{"ok":true}'),
  );
  const { gateway, identity, token } = await deadlineSetup(upstream);
  const model = await dialModel(gateway, identity);
  const from = Date.now();
  model.socket.write(requestHead(token, 1_000) + '{"model":"');
  const drip = setInterval(() => {
    if (model.socket.destroyed) return clearInterval(drip);
    model.socket.write("x");
  }, 100);
  open.push({ close: () => clearInterval(drip) });
  const at = await within(model.closed, 5_000, "stalled body close");
  clearInterval(drip);
  assert.ok(at - from >= SHORT.requestMs - 50, `closed after ${at - from} ms`);
  assert.ok(
    at - from <= SHORT.requestMs + 1_000,
    `closed after ${at - from} ms`,
  );
  await within(
    (async () => {
      while (aborted() === 0) await new Promise((r) => setTimeout(r, 20));
    })(),
    2_000,
    "upstream abort",
  );
  assert.equal(started(), 1);
  assert.equal(aborted(), 1);
  assert.equal(upstream.anthropic.length, 0);
  assert.doesNotMatch(model.received(), /HTTP\/1\.1 2\d\d/);
});

/** Asserts `text`, from `from` on, holds every `STREAM` chunk in order. */
function assertWholeStream(text: string, from: number): void {
  let at = from;
  for (const chunk of STREAM) {
    const found = text.indexOf(chunk, at);
    assert.ok(found > at, `missing ${JSON.stringify(chunk)}`);
    at = found;
  }
  assert.ok(text.endsWith(CHUNKED_END), "the stream ended");
}

test("M3 keep-alive: a short answer, then a long, quiet stream on the same connection, then another request; nothing is cut", async () => {
  const { upstream } = await observedUpstream((seen, res) =>
    seen.body.toString() === "long"
      ? quietStream(STREAM, 700)(res)
      : res.end('{"ok":true}'),
  );
  const { gateway, identity, token } = await deadlineSetup(upstream);
  const model = await dialModel(gateway, identity);
  model.socket.write(fullRequest(token, "short"));
  await model.until((text) => text.endsWith('{"ok":true}'), 5_000);
  // Each 700 ms gap outlasts the headers and idle bounds; the whole stream
  // (2.8 s) outlasts the request bound.
  const from = model.received().length;
  model.socket.write(fullRequest(token, "long"));
  await model.until((text) => text.endsWith(CHUNKED_END), 5_000);
  assertWholeStream(model.received(), from);
  // The same connection is still open and serves the next request.
  model.socket.write(fullRequest(token, "short"));
  await model.until(
    (text) => text.match(/HTTP\/1\.1 200 /g)?.length === 3,
    5_000,
  );
  await model.until((text) => text.endsWith('{"ok":true}'), 5_000);
  assert.equal(model.socket.destroyed, false);
  assert.equal(upstream.anthropic.length, 3);
});

/** Two complete requests in one write, before any response. */
async function pipelined() {
  const tlsServers = vi.spyOn(tls, "createServer");
  const { upstream } = await observedUpstream((seen, res) =>
    seen.body.toString() === "long"
      ? quietStream(STREAM, 700)(res)
      : res.end('{"ok":true}'),
  );
  return { tlsServers, upstream };
}

test.skipIf(Boolean(process.versions.bun))(
  "M3b pipelined (Node): a short first response does not let a long, quiet second stream be cut",
  async () => {
    const { upstream } = await pipelined();
    const { gateway, identity, token } = await deadlineSetup(upstream);
    const model = await dialModel(gateway, identity);
    model.socket.write(
      fullRequest(token, "short") + fullRequest(token, "long"),
    );
    await model.until((text) => text.endsWith(CHUNKED_END), 5_000);
    const text = model.received();
    const short = text.indexOf('{"ok":true}');
    const second = text.indexOf("HTTP/1.1 200 ", short);
    assert.ok(text.startsWith("HTTP/1.1 200 ") && short > 0 && second > short);
    assertWholeStream(text, second);
    assert.equal(model.socket.destroyed, false);
    assert.equal(upstream.anthropic.length, 2);
  },
);

test.runIf(Boolean(process.versions.bun))(
  "M3b pipelined (Bun 1.4.2 runtime-difference pin): the runtime's parser closes a pipelined connection at once; our deadlines play no part",
  async () => {
    // Bun 1.4.2's `http.Server`, handed a socket by `emit("connection")`,
    // destroys the connection when a request arrives before the previous
    // response finished (docs/deployment.md "Bun runtime differences"). The
    // relay never pipelines. If a later Bun serves both answers, this pin
    // fails: run the Node assertions of M3b under Bun instead.
    const { tlsServers, upstream } = await pipelined();
    // Long bounds: any close before them is the runtime's, not ours.
    const bounds = { headersMs: 3_000, requestMs: 3_000, idleMs: 3_000 };
    const { gateway, identity, token } = await deadlineSetup(upstream, bounds);
    const model = await dialModel(gateway, identity);
    const from = Date.now();
    model.socket.write(
      fullRequest(token, "short") + fullRequest(token, "long"),
    );
    const at = await within(model.closed, 2_000, "the runtime's close");
    assert.ok(at - from < bounds.headersMs, `closed after ${at - from} ms`);
    // The long stream was never served, so nothing of it was cut.
    assert.doesNotMatch(model.received(), /data: /);
    // The edge's side of the connection is gone too: nothing is left open.
    const modelServer = tlsServers.mock.results[0]!.value as tls.Server;
    await within(
      (async () => {
        for (;;) {
          const count = await new Promise<number>((resolve, reject) =>
            modelServer.getConnections((err, n) =>
              err ? reject(err) : resolve(n),
            ),
          );
          if (count === 0) return;
          await new Promise((r) => setTimeout(r, 20));
        }
      })(),
      2_000,
      "the edge's connection to close",
    );
  },
);

test("M4 keep-alive idle: after a response, a silent connection is closed at the idle bound, not before", async () => {
  const { upstream } = await observedUpstream((_seen, res) =>
    res.end('{"ok":true}'),
  );
  const { gateway, identity, token } = await deadlineSetup(upstream);
  const model = await dialModel(gateway, identity);
  model.socket.write(fullRequest(token, "short"));
  await model.until((text) => text.endsWith('{"ok":true}'), 5_000);
  const from = Date.now();
  const at = await within(model.closed, 5_000, "idle close");
  assert.ok(at - from >= SHORT.idleMs - 100, `closed after ${at - from} ms`);
  assert.ok(at - from <= SHORT.idleMs + 1_000, `closed after ${at - from} ms`);
});

test("M5 silent TLS peers release the model port's slots after handshake timeout", async () => {
  shortenHandshake("model");
  const gateway = await gatewayWithClients();
  const identity = await enroll(gateway);
  const connection = await dialClient(gateway, identity);
  const { token } = await grant(connection);
  const peers = Array.from({ length: 64 }, () =>
    net.connect(gateway.clients!.modelPort, "127.0.0.1"),
  );
  const closed = peers.map(
    (peer) =>
      new Promise<void>((resolve) => peer.once("close", () => resolve())),
  );
  for (const peer of peers) {
    peer.on("error", () => {});
    open.push({ close: () => peer.destroy() });
  }
  await within(
    Promise.all(
      peers.map(
        (peer) =>
          new Promise<void>((resolve, reject) => {
            peer.once("connect", resolve);
            peer.once("error", reject);
          }),
      ),
    ),
    5_000,
    "silent peers connect",
  );
  const from = Date.now();
  await within(Promise.all(closed), 1_000 + 1_000, "silent peers close");
  assert.ok(Date.now() - from <= 2_000);
  assert.equal((await modelRequest(gateway, identity, token)).status, 200);
});

test("M6 close after stalls: close() ends stalled, silent, idle and streaming connections promptly", async () => {
  let streaming: http.ServerResponse | undefined;
  const { upstream, started } = await observedUpstream((seen, res) => {
    if (seen.body.toString() !== "stream") {
      res.end('{"ok":true}');
      return;
    }
    // A stream that never ends by itself.
    streaming = res;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(STREAM[0]);
  });
  // Production bounds: no deadline fires during this test.
  const { gateway, identity, token } = await deadlineSetup(
    upstream,
    "production",
  );
  const stalledHeaders = await dialModel(gateway, identity);
  stalledHeaders.socket.write(`POST ${CLAUDE_PATH} HTTP/1.1\r\nhost: edge\r\n`);
  const stalledBody = await dialModel(gateway, identity);
  stalledBody.socket.write(requestHead(token, 1_000) + '{"model":"');
  const idle = await dialModel(gateway, identity);
  idle.socket.write(fullRequest(token, "short"));
  await idle.until((text) => text.endsWith('{"ok":true}'), 5_000);
  const stream = await dialModel(gateway, identity);
  stream.socket.write(fullRequest(token, "stream"));
  await stream.until((text) => text.includes(STREAM[0]!), 5_000);
  const silent = net.connect(gateway.clients!.modelPort, "127.0.0.1");
  silent.on("error", () => {});
  open.push({ close: () => silent.destroy() });
  const silentClosed = new Promise<void>((resolve) =>
    silent.once("close", () => resolve()),
  );
  await new Promise<void>((resolve) => silent.once("connect", resolve));
  // The stalled body's upstream request is in flight.
  await within(
    (async () => {
      while (started() < 3) await new Promise((r) => setTimeout(r, 20));
    })(),
    2_000,
    "upstream requests start",
  );
  assert.ok(streaming && !streaming.writableEnded);

  const from = Date.now();
  await within(gateway.clients!.close(), 2_000, "close()");
  assert.ok(Date.now() - from <= 2_000);
  await within(
    Promise.all([
      stalledHeaders.closed,
      stalledBody.closed,
      idle.closed,
      stream.closed,
      silentClosed,
    ]),
    2_000,
    "client sockets close",
  );
});

// The same state machine on fake emitters and fake timers: what real sockets
// cannot order deterministically (pipelined requests whose bodies and
// responses end in any order), on any runtime.

class FakeSocket extends EventEmitter {
  destroyed = false;
  destroys = 0;
  /** Every `setTimeout` value, in order; the last one is in force. */
  idle: number[] = [];
  destroy(): this {
    this.destroys++;
    this.destroyed = true;
    return this;
  }
  setTimeout(ms: number): this {
    this.idle.push(ms);
    return this;
  }
}

function fakeConnection() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const socket = new FakeSocket();
  const connection = modelConnection(socket as unknown as net.Socket, SHORT);
  const request = () => {
    const req = new EventEmitter();
    const res = new EventEmitter();
    connection.request(
      req as unknown as http.IncomingMessage,
      res as unknown as http.ServerResponse,
    );
    return { req, res };
  };
  return { socket, request };
}

test("model deadlines: awaiting a request arms the headers timer and the idle timeout, a request disarms both", () => {
  const { socket } = fakeConnection();
  assert.deepEqual(socket.idle, [SHORT.idleMs]);
  socket.emit("timeout");
  assert.equal(socket.destroys, 1);

  const fresh = fakeConnection();
  vi.advanceTimersByTime(SHORT.headersMs - 1);
  assert.equal(fresh.socket.destroys, 0);
  vi.advanceTimersByTime(1);
  assert.equal(fresh.socket.destroys, 1);

  const busy = fakeConnection();
  vi.advanceTimersByTime(SHORT.headersMs - 1);
  const { req } = busy.request();
  assert.deepEqual(busy.socket.idle, [SHORT.idleMs, 0]);
  req.emit("end");
  vi.advanceTimersByTime(SHORT.requestMs * 10);
  // The response never ends: nothing bounds it.
  assert.equal(busy.socket.destroys, 0);
});

test("model deadlines: each request's body timer is its own, cleared only by its own end or close", () => {
  // The second request's body stalls; the first's end must not clear it.
  const a = fakeConnection();
  const first = a.request();
  vi.advanceTimersByTime(100);
  a.request();
  first.req.emit("end");
  first.req.emit("close");
  vi.advanceTimersByTime(SHORT.requestMs - 1);
  assert.equal(a.socket.destroys, 0);
  vi.advanceTimersByTime(1);
  assert.equal(a.socket.destroys, 1);

  // The first stalls; the second's end must not clear it, and a response
  // finishing does not count as the body.
  const b = fakeConnection();
  const stalled = b.request();
  vi.advanceTimersByTime(100);
  const second = b.request();
  second.req.emit("end");
  stalled.res.emit("finish");
  vi.advanceTimersByTime(SHORT.requestMs - 101);
  assert.equal(b.socket.destroys, 0);
  vi.advanceTimersByTime(1);
  assert.equal(b.socket.destroys, 1);
});

test("model deadlines: the connection awaits a request again only when its last open response ends", () => {
  const { socket, request } = fakeConnection();
  const short = request();
  const long = request();
  short.req.emit("end");
  long.req.emit("end");
  // The short response ends (finish, then close: counted once) while the
  // long one still streams: no timer may run.
  short.res.emit("finish");
  short.res.emit("close");
  assert.deepEqual(socket.idle, [SHORT.idleMs, 0, 0]);
  vi.advanceTimersByTime(SHORT.requestMs * 10);
  assert.equal(socket.destroys, 0);
  // The last response ends: awaiting again, headers timer and idle timeout.
  long.res.emit("finish");
  assert.deepEqual(socket.idle, [SHORT.idleMs, 0, 0, SHORT.idleMs]);
  vi.advanceTimersByTime(SHORT.headersMs - 1);
  assert.equal(socket.destroys, 0);
  vi.advanceTimersByTime(1);
  assert.equal(socket.destroys, 1);
});

test("model deadlines: no response's end re-arms while another request is open, in any order", () => {
  const { socket, request } = fakeConnection();
  const one = request();
  one.req.emit("end");
  one.res.emit("finish");
  // Count zero: awaiting again, then a request ends that.
  assert.deepEqual(socket.idle, [SHORT.idleMs, 0, SHORT.idleMs]);
  const two = request();
  const three = request();
  two.req.emit("end");
  three.req.emit("end");
  // The later request's response ends first, then the earlier one's closes.
  three.res.emit("finish");
  vi.advanceTimersByTime(SHORT.requestMs * 10);
  assert.equal(socket.destroys, 0);
  two.res.emit("close");
  assert.deepEqual(socket.idle, [
    SHORT.idleMs,
    0,
    SHORT.idleMs,
    0,
    0,
    SHORT.idleMs,
  ]);
  // A late duplicate end changes nothing: one arm, as counted.
  three.res.emit("close");
  two.res.emit("finish");
  assert.equal(socket.idle.length, 6);
  vi.advanceTimersByTime(SHORT.headersMs);
  assert.equal(socket.destroys, 1);
});

test("model deadlines: the socket's close clears every timer", () => {
  const { socket, request } = fakeConnection();
  request();
  request();
  socket.emit("close");
  vi.advanceTimersByTime(SHORT.requestMs * 10);
  assert.equal(socket.destroys, 0);
  assert.equal(vi.getTimerCount(), 0);
});

// --- Sign in with Atlassian: connect and the D2 refusal (Task-1411 PR2) ----

const CONNECT = {
  code: "FAKE-T1411-CODE",
  redirectUri: "https://gateway.test/auth/atlassian/callback",
  site: "x.atlassian.net",
};

test("connectAtlassian hands the code to the vault only and answers the new OAuth record's status", async () => {
  const vault = stubVault();
  const ops = (
    await listenerWith(
      vault,
      fakeTools(() => Promise.resolve({ ok: true })),
      undefined,
      { atlassianSignIn: true },
    )
  ).clients!.userOperations;
  assert.deepEqual(await ops.connectAtlassian("u1", CONNECT), {
    connected: true,
    kind: "oauth",
    site: "x.atlassian.net",
    connectWith: "oauth",
  });
  // Only the vault's connect ran: no put, no check, no get.
  assert.deepEqual(vault.calls, ["connect u1"]);
  assert.deepEqual(vault.connectRequests, [CONNECT]);
  // Without a site preset none is passed on.
  const { site: _site, ...noSite } = CONNECT;
  await ops.connectAtlassian("u2", noSite);
  assert.deepEqual(vault.connectRequests[1], noSite);
  assert.deepEqual(await ops.atlassianStatus("u1", { check: false }), {
    connected: true,
    kind: "oauth",
    site: "x.atlassian.net",
    connectWith: "oauth",
  });
});

test("connectAtlassian maps every vault outcome to its fixed refusal code", async () => {
  const vault = stubVault();
  const ops = (
    await listenerWith(
      vault,
      fakeTools(() => Promise.resolve({ ok: true })),
    )
  ).clients!.userOperations;
  const cases: [IntegrationConnect<"atlassian">, string][] = [
    [{ ok: false, rejected: true }, "integration_rejected"],
    [{ ok: false, unreachable: true }, "integration_unreachable"],
    [{ ok: false, site: "missing" }, "integration_site_missing"],
    [{ ok: false, site: "ambiguous" }, "integration_site_ambiguous"],
    [{ ok: false, notConfigured: true }, "integration_not_configured"],
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
  ];
  for (const [answer, code] of cases) {
    vault.connectAnswer = answer;
    await assert.rejects(
      ops.connectAtlassian("u1", CONNECT),
      (err: unknown) =>
        err instanceof UserOperationRefusal && err.code === code,
      code,
    );
  }
  assert.ok(vault.calls.every((call) => call === "connect u1"));
  assert.equal(vault.stored.size, 0);
});

test("a connect shares the per-user slot with set and clear; without tools it refuses tools_unavailable", async () => {
  const vault = stubVault();
  const { tools, settles } = heldChecks();
  const ops = (await listenerWith(vault, tools)).clients!.userOperations;
  // A held set makes a connect busy, and the vault sees no connect.
  const held = ops.setAtlassian("u1", CREDENTIAL);
  await vi.waitFor(() => assert.equal(settles.length, 1));
  await assert.rejects(ops.connectAtlassian("u1", CONNECT), isBusy);
  assert.ok(!vault.calls.some((call) => call.startsWith("connect")));
  settles[0]!({ ok: true });
  await held;
  // A held connect makes a set and a clear busy.
  vault.connectHeld = true;
  const connecting = ops.connectAtlassian("u1", CONNECT);
  await vi.waitFor(() => assert.equal(vault.connectReleases.length, 1));
  await assert.rejects(ops.clearAtlassian("u1"), isBusy);
  await assert.rejects(ops.setAtlassian("u1", CREDENTIAL), isBusy);
  vault.connectReleases[0]!();
  assert.equal((await connecting).kind, "oauth");
  assert.deepEqual(vault.calls, ["put u1", "connect u1"]);

  const bare = stubVault();
  const noTools = (await listenerWith(bare, undefined)).clients!.userOperations;
  await assert.rejects(
    noTools.connectAtlassian("u1", CONNECT),
    (err: unknown) =>
      err instanceof UserOperationRefusal && err.code === "tools_unavailable",
  );
  assert.deepEqual(bare.calls, []);
});

test("D2: with atlassianSignIn, integrations.set is refused with its code and text before any check or write; a stored token record keeps working", async () => {
  const vault = stubVault();
  let checks = 0;
  let toolCredential: string | undefined;
  const edge = await listenerWith(
    vault,
    fakeTools(
      () => {
        checks += 1;
        return Promise.resolve({ ok: true });
      },
      {
        list: () => [],
        callForClient: async (_name, _args, caller) => {
          const outcome = await caller.credential("atlassian", caller.signal!);
          toolCredential = outcome.ok ? outcome.credential : undefined;
          return { ok: true, text: "ran" };
        },
      },
    ),
    undefined,
    { atlassianSignIn: true },
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationSet, SET).then(
      () => "answered",
      failureOf,
    ),
    {
      code: "integration_sign_in_required",
      text: "This gateway connects Jira only with Sign in with Atlassian on its page.",
    },
  );
  // Even a malformed set gets the same refusal: nothing is parsed.
  await assert.rejects(
    edge.clients!.userOperations.setAtlassian("u1", { site: "x.example" }),
    (err: unknown) =>
      err instanceof UserOperationRefusal &&
      err.code === "integration_sign_in_required",
  );
  assert.equal(checks, 0);
  assert.deepEqual(vault.calls, []);

  // An API token stored before keeps being read, described and used.
  const token = JSON.stringify({
    site: "x.atlassian.net",
    email: "a@x",
    token: "FAKE-D2-TOKEN",
  });
  vault.stored.set("u1", token);
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "atlassian",
    }),
    {
      connected: true,
      kind: "token",
      site: "x.atlassian.net",
      email: "a@x",
      connectWith: "oauth",
    },
  );
  assert.deepEqual(
    (
      await connection.request(
        CLIENT_METHODS.toolsCall,
        encodeClientMessage({ name: "stub_read" }),
      )
    ).json,
    { ok: true, text: "ran" },
  );
  assert.equal(toolCredential, token);
  // Clear stays: the record goes.
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationClear, {
      integration: "atlassian",
    }),
    {},
  );
  assert.equal(vault.stored.has("u1"), false);
  // A refused OAuth refresh is an OAuth record's problem.
  vault.getAnswer = { ok: false, rejected: true };
  assert.deepEqual(
    await integrationCall(connection, CLIENT_METHODS.integrationStatus, {
      integration: "atlassian",
    }),
    {
      connected: false,
      kind: "oauth",
      problem: "rejected",
      connectWith: "oauth",
    },
  );
});

test("the client decodes kind and connectWith, drops unknown ones, and accepts an older edge's answer without them", () => {
  const decode = (json: object) =>
    decodeIntegrationStatus(encodeClientMessage(json));
  assert.deepEqual(
    decode({
      connected: true,
      kind: "oauth",
      site: "x.atlassian.net",
      connectWith: "oauth",
    }),
    {
      connected: true,
      kind: "oauth",
      connectWith: "oauth",
      site: "x.atlassian.net",
    },
  );
  assert.deepEqual(
    decode({ connected: false, kind: "saml", connectWith: "magic" }),
    { connected: false },
  );
  assert.deepEqual(
    decode({ connected: true, site: "x.atlassian.net", email: "a@x" }),
    { connected: true, site: "x.atlassian.net", email: "a@x" },
  );
});

// --- two-phase tools over gateway client 1.1 (Task-1463 P6a) --------------

const TWO_PHASE_SITE = "acme.atlassian.net";
const TWO_PHASE_CREDENTIAL = encodeAtlassianCredential({
  site: TWO_PHASE_SITE,
  email: "me@x.test",
  token: "FAKE-P6A-TOKEN-0123456789",
});
const TWO_PHASE_TOOLS = [
  "confluence_mutate_page",
  "google_drive_upload",
  "google_gmail_archive",
  "jira_mutate_issue",
];

/** The real edge tools over a stub vault holding u1's Atlassian credential. */
async function twoPhaseEdge() {
  const vault = stubVault();
  vault.stored.set("u1", TWO_PHASE_CREDENTIAL);
  const edge = await listenerWith(vault, createEdgeTools({ log: () => {} }));
  return { vault, edge, identity: await enroll(edge) };
}

test("P6a: a 1.0 and a 1.1 client's tools.call of a two-phase tool is refused before any vault read or request", async () => {
  const { vault, edge, identity } = await twoPhaseEdge();
  const seen = stubJiraFetch();
  try {
    for (const version of ["gateway-client/1.0", "gateway-client/1.1"]) {
      const connection = await dialClient(
        edge,
        identity,
        undefined,
        undefined,
        {
          ...GATEWAY_CLIENT_PROTOCOL,
          version,
        },
      );
      const listing = (
        await connection.request(
          CLIENT_METHODS.toolsList,
          encodeClientMessage({}),
        )
      ).json as { tools: { name: string; twoPhase?: true }[] };
      assert.deepEqual(
        listing.tools
          .filter((tool) => tool.twoPhase)
          .map((tool) => tool.name)
          .sort(),
        TWO_PHASE_TOOLS,
      );
      for (const name of TWO_PHASE_TOOLS)
        assert.deepEqual(
          (
            await connection.request(
              CLIENT_METHODS.toolsCall,
              encodeClientMessage({
                name,
                args: { items: [{ issue: "STAR-1", summary: "x" }] },
              }),
            )
          ).json,
          { ok: false, code: "invalid_params", message: TWO_PHASE_ONLY },
          `${version} ${name}`,
        );
    }
  } finally {
    vi.unstubAllGlobals();
  }
  assert.deepEqual(vault.calls, []);
  assert.deepEqual(seen, []);
});

test("P6a end to end: prepare and apply over a 1.1 connection against a fake Atlassian; a cancel during apply stops the next item, never a running request", async () => {
  const { vault, edge, identity } = await twoPhaseEdge();
  const connection = await dialClient(edge, identity);
  const request = (method: string, json: object, signal?: AbortSignal) =>
    connection.request(method, encodeClientMessage(json), signal);

  stubJiraFetch((seen) => fakeJiraAnswer(seen));
  let proposal;
  try {
    proposal = decodePrepareAnswer(
      await request(CLIENT_METHODS.toolsPrepare, {
        name: "jira_mutate_issue",
        args: {
          items: [
            {
              issue: "STAR-1",
              summary: "Linked summary",
              linkChanges: [
                {
                  op: "add",
                  type: "Blocks",
                  direction: "outward",
                  issue: "STAR-2",
                },
              ],
            },
            { operation: "comment", issue: "STAR-1", commentBody: "Hi" },
          ],
        },
      }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
  assert.ok(proposal.ok, "prepared");
  assert.equal(proposal.site, TWO_PHASE_SITE);
  assert.ok(checkJiraIssueItems(proposal.items), "the closed check passes");
  const sent: JiraIssueMutationItemDisplay[] = proposal.items;

  const cancel = new AbortController();
  const seen = stubJiraFetch(async (upstream: SeenJiraRequest) => {
    if (
      upstream.method === "POST" &&
      upstream.path === "/rest/api/3/issueLink"
    ) {
      cancel.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return fakeJiraAnswer(upstream);
  });
  let answer;
  try {
    answer = decodeApplyAnswer(
      await request(
        CLIENT_METHODS.toolsApply,
        { name: "jira_mutate_issue", site: proposal.site, items: sent },
        cancel.signal,
      ),
    );
  } finally {
    vi.unstubAllGlobals();
  }
  const writes = seen.filter(isWrite);
  assert.deepEqual(
    writes.map((upstream) => `${upstream.method} ${upstream.path}`),
    ["POST /rest/api/3/issueLink", "PUT /rest/api/3/issue/STAR-1"],
  );
  for (const upstream of writes) assert.equal(upstream.signal?.aborted, false);
  assert.ok(answer.ok, "applied");
  assert.equal(answer.effects, "possible");
  assert.equal(answer.results.length, 2);

  // The client's half: each record passes its contract and merges into the card.
  const card = structuredClone(sent);
  answer.results.forEach((record, index) => {
    assert.ok(checkJiraResult(record, sent[index]!, TWO_PHASE_SITE));
    mergeJiraResult(card[index]!, record, false);
  });
  assert.equal(card[0]!.error, undefined);
  assert.deepEqual(answer.results[1], { effects: "none", error: STOPPED });
  assert.equal(card[1]!.error, STOPPED);
  assert.deepEqual(vault.calls, ["get u1", "get u1"]);
});

/**
 * Near-cap answers (P6-F3): text of one kind sized to exactly `bytes` UTF-8
 * bytes of the answer's JSON, padded with ASCII.
 */
function sized<T>(base: (text: string) => T, unit: string, bytes: number): T {
  const empty = Buffer.byteLength(JSON.stringify(base("")));
  const per = Buffer.byteLength(JSON.stringify(unit)) - 2;
  const room = bytes - empty;
  const count = Math.floor(room / per);
  const answer = base(unit.repeat(count) + "a".repeat(room - count * per));
  assert.equal(Buffer.byteLength(JSON.stringify(answer)), bytes);
  return answer;
}

const NEAR_CAP_UNITS: Record<string, string> = {
  "3-byte UTF-8": "\u20ac",
  "4-byte UTF-8": "\u{1f600}",
  quote: '"',
  backslash: "\\",
  "lone surrogate": "\ud800",
};

test("P6a near-cap answers travel the codec and the client decoder unchanged; one byte over, the edge's guard answers the fixed failure and the client refuses a hand-built one", async () => {
  const applyOf = (text: string) => ({
    ok: true as const,
    results: [{ effects: "possible" as const, error: text }],
    effects: "possible" as const,
  });
  const prepareOf = (text: string) => ({
    ok: true as const,
    site: TWO_PHASE_SITE,
    items: [{ clientId: "jira_0", summary: text }],
    warnings: [],
  });
  let next: { apply: object; prepare: object; guarded: boolean } | undefined;
  const edge = await listenerWith(
    stubVault(),
    fakeTools(() => Promise.resolve({ ok: true }), {
      apply: () => {
        const answer = next!.apply as Parameters<
          typeof applyAnswerWithinCap
        >[0];
        return Promise.resolve(
          next!.guarded ? applyAnswerWithinCap(answer, () => {}) : answer,
        );
      },
      prepare: () => {
        const answer = next!.prepare as Parameters<
          typeof prepareAnswerWithinCap
        >[0];
        return Promise.resolve(
          next!.guarded ? prepareAnswerWithinCap(answer) : answer,
        );
      },
    }),
  );
  const connection = await dialClient(edge, await enroll(edge));
  const both = async () => ({
    apply: await connection.request(
      CLIENT_METHODS.toolsApply,
      encodeClientMessage({ name: "stub_write", site: "a", items: [] }),
    ),
    prepare: await connection.request(
      CLIENT_METHODS.toolsPrepare,
      encodeClientMessage({ name: "stub_write" }),
    ),
  });

  for (const [kind, unit] of Object.entries(NEAR_CAP_UNITS)) {
    for (const delta of [-1, 0]) {
      next = {
        apply: sized(applyOf, unit, APPLY_ANSWER_MAX_BYTES + delta),
        prepare: sized(prepareOf, unit, PREPARE_ANSWER_MAX_BYTES + delta),
        guarded: true,
      };
      const got = await both();
      assert.deepEqual(decodeApplyAnswer(got.apply), next.apply, kind);
      assert.deepEqual(decodePrepareAnswer(got.prepare), next.prepare, kind);
    }
    next = {
      apply: sized(applyOf, unit, APPLY_ANSWER_MAX_BYTES + 1),
      prepare: sized(prepareOf, unit, PREPARE_ANSWER_MAX_BYTES + 1),
      guarded: true,
    };
    let got = await both();
    assert.deepEqual(
      decodeApplyAnswer(got.apply),
      {
        ok: false,
        code: "failed",
        message: RESULT_TOO_LARGE,
        effects: "possible",
        itemEffects: ["possible"],
      },
      kind,
    );
    assert.deepEqual(
      decodePrepareAnswer(got.prepare),
      { ok: false, code: "tool_error", message: PROPOSAL_TOO_LARGE },
      kind,
    );
    next.guarded = false;
    got = await both();
    assert.throws(() => decodeApplyAnswer(got.apply), /over its size/, kind);
    assert.throws(
      () => decodePrepareAnswer(got.prepare),
      /over its size/,
      kind,
    );
  }
});

// --- file answers over gateway client 1.2 (Task-1441 P7a) ----------------

const FILE_CREDENTIAL = encodeAtlassianCredential({
  site: "acme.atlassian.net",
  email: "me@x.test",
  token: "FAKE-P7A-TOKEN-0123456789",
});

/** A budget that counts what it was asked and released. */
function countingFileBudget(): FileBudget & {
  asked: number[];
  releases: number;
} {
  const inner = createFileBudget();
  const budget = {
    asked: [] as number[],
    releases: 0,
    reserve(bytes: number) {
      budget.asked.push(bytes);
      const release = inner.reserve(bytes);
      return release
        ? () => {
            budget.releases += 1;
            release();
          }
        : undefined;
    },
    get reserved() {
      return inner.reserved;
    },
  };
  return budget;
}

/**
 * The listener with the real host running the fixture file tool, over a
 * stub vault holding u1's credential; two enrolled clients of u1.
 */
async function fileEdge(
  options: {
    fileOutputMs?: number;
    tool?: Parameters<typeof fixtureFileTool>[0];
    extra?: AtlassianToolDescriptor[];
  } = {},
) {
  const vault = stubVault();
  vault.stored.set("u1", FILE_CREDENTIAL);
  const budget = countingFileBudget();
  const tool = fixtureFileTool(options.tool);
  const lines: string[] = [];
  // One budget for downloads and uploads, as `createEdgeTools` wires it.
  const tools: EdgeTools = {
    ...createEdgeTools({ log: () => {} }),
    host: createToolHost([tool, ...(options.extra ?? [])], {
      log: (line) => lines.push(line),
      fileBudget: budget,
    }),
    uploads: createUploadStore({ fileBudget: budget }),
  };
  const edge = await listenerWith(
    vault,
    tools,
    undefined,
    {},
    options.fileOutputMs,
  );
  return {
    vault,
    budget,
    tool,
    lines,
    edge,
    a: await enroll(edge),
    b: await enroll(edge),
    reads: () => vault.calls.filter((call) => call === "get u1").length,
  };
}

const callFile = (connection: WorkerConnection, args: object) =>
  connection.request(
    CLIENT_METHODS.toolsCall,
    encodeClientMessage({ name: "fixture_file_read", args }),
  );

async function waitFor(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("P7a: tools.list carries the file tool's limits; a file answer reaches the client with its bytes (J1, H3 c1)", async () => {
  const { edge, a, budget, reads } = await fileEdge();
  const connection = await dialClient(edge, a);
  const listing = (
    await connection.request(CLIENT_METHODS.toolsList, encodeClientMessage({}))
  ).json as { tools: { name: string; file?: object }[] };
  assert.deepEqual(listing.tools[0]?.file, {
    limitParam: "maxDownloadBytes",
    defaultBytes: 10 * 1024 * 1024,
    maxBytes: 20 * 1024 * 1024,
  });
  const payload = await callFile(connection, { id: "bin", size: 1234 });
  assert.deepEqual(Object.keys(payload.bytes ?? {}), ["file"]);
  const decoded = decodeFileAnswer(payload, { maxBytes: 10 * 1024 * 1024 });
  assert.equal(decoded.kind, "file");
  assert.ok(decoded.kind === "file");
  assert.deepEqual(JSON.parse(decoded.text), fixtureFileText(1234));
  assert.ok(Buffer.from(decoded.bytes).equals(Buffer.from(fixtureBytes(1234))));
  assert.equal(decoded.file.name, "fixture.bin");
  assert.equal(reads(), 1);
  // The permit was reserved through callForClient's file path, then freed.
  assert.deepEqual(budget.asked, [2 * 10 * 1024 * 1024 + 2 * 1024 * 1024]);
  await waitFor(() => budget.releases === 1);
});

test("P7a: inline content and download_limit_reached round-trip as plain answers with no stream (H3 c2)", async () => {
  const { edge, a, budget } = await fileEdge();
  const connection = await dialClient(edge, a);
  for (const id of ["inline", "limit"]) {
    const payload = await callFile(connection, { id });
    assert.deepEqual(Object.keys(payload.bytes ?? {}), []);
    const decoded = decodeFileAnswer(payload, { maxBytes: 10 * 1024 * 1024 });
    assert.equal(decoded.kind, "plain");
    await waitFor(() => budget.reserved === 0);
  }
});

test("P7a: maxDownloadBytes drives the fixture's limit; maxBytes does not, and the client refuses over its own E (H3 c3)", async () => {
  const { edge, a, budget } = await fileEdge();
  const connection = await dialClient(edge, a);
  const over = await callFile(connection, {
    id: "bin",
    size: 8,
    maxDownloadBytes: 4,
    maxBytes: 100,
  });
  assert.deepEqual(over.json, {
    ok: false,
    code: "tool_error",
    message:
      "The file is larger than the 4-byte limit; nothing was saved. Raise maxDownloadBytes (at most 20971520) to fetch it.",
  });
  assert.deepEqual(Object.keys(over.bytes ?? {}), []);
  await waitFor(() => budget.reserved === 0);
  const within = await callFile(connection, {
    id: "bin",
    size: 8,
    maxDownloadBytes: 8,
    maxBytes: 1,
  });
  assert.equal(decodeFileAnswer(within, { maxBytes: 8 }).kind, "file");
  // A client whose own E is smaller refuses it, valid digest and all.
  assert.throws(
    () => decodeFileAnswer(within, { maxBytes: 7 }),
    (err: unknown) =>
      err instanceof FileAnswerRefusal && err.reason === "unexpected",
  );
});

test("P7a: a second client's file call while one runs is FILE_BUSY with no vault read; the permit frees after the first answer left", async () => {
  const { edge, a, b, budget, tool, reads } = await fileEdge();
  const first = await dialClient(edge, a);
  const second = await dialClient(edge, b);
  const pending = callFile(first, { id: "hold" });
  await waitFor(() => tool.started === 1);
  const readsBefore = reads();
  assert.deepEqual((await callFile(second, { id: "bin" })).json, {
    ok: false,
    code: "tool_error",
    message: FILE_BUSY,
  });
  assert.equal(reads(), readsBefore, "nothing read or sent for the busy call");
  tool.release();
  assert.equal(decodeFileAnswer(await pending, { maxBytes: 5 }).kind, "file");
  await waitFor(() => budget.reserved === 0);
  assert.equal(budget.releases, 1);
  assert.equal(
    decodeFileAnswer(await callFile(second, { id: "bin" }), { maxBytes: 5 })
      .kind,
    "file",
  );
});

test("P7a: a revoked client's file call never reaches the host and takes no permit (J1)", async () => {
  const { edge, a, budget, reads } = await fileEdge();
  const connection = await dialClient(edge, a);
  edge.clients!.registry.revoke(a.clientId);
  // Refused `client_revoked`, or the connection already ended: either way
  // before the body runs.
  await assert.rejects(callFile(connection, { id: "bin" }));
  assert.deepEqual(budget.asked, []);
  assert.equal(reads(), 0);
});

test("P7a: a client message over 2 MiB ends that client's connection only; a 1 MiB one is served (G4)", async () => {
  const { edge, a, b } = await fileEdge();
  const big = await dialClient(edge, a);
  const other = await dialClient(edge, b);
  // About 1 MiB of approved items, as a P6 proposal's apply carries.
  const items = [{ text: "x".repeat(1024 * 1024) }];
  const served = await big.request(
    CLIENT_METHODS.toolsApply,
    encodeClientMessage({ name: "nope", site: "acme.atlassian.net", items }),
  );
  assert.equal((served.json as { code?: string }).code, "unknown_tool");
  const oversized = big.request(
    CLIENT_METHODS.toolsCall,
    encodeClientMessage({
      name: "fixture_file_read",
      args: { id: "x".repeat(2 * 1024 * 1024 + 1) },
    }),
  );
  await assert.rejects(oversized);
  await big.ended;
  assert.equal(other.isEnded, false);
  const listing = await other.request(
    CLIENT_METHODS.toolsList,
    encodeClientMessage({}),
  );
  assert.ok(Array.isArray((listing.json as { tools: unknown[] }).tools));
});

test("P7a: a client that stops reading a file answer is ended after the drain bound; only then is the permit freed, and only its connection ends (H1 t1, t4)", async () => {
  const MiB = 1024 * 1024;
  const { edge, a, b, budget, tool, reads } = await fileEdge({
    fileOutputMs: 300,
    tool: {
      file: {
        limitParam: "maxDownloadBytes",
        defaultBytes: 64 * MiB,
        maxBytes: 100 * MiB,
      },
    },
  });
  // A raw client whose socket the test pauses.
  const socket = tls.connect({
    host: "127.0.0.1",
    port: edge.clients!.clientPort,
    ca: edge.clients!.caPem,
    key: a.key,
    cert: a.cert,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  const stalled = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "stalled-client" },
    protocol: GATEWAY_CLIENT_PROTOCOL,
  });
  open.push({ close: () => stalled.end("test done") });
  const other = await dialClient(edge, b);
  await stalled.request(CLIENT_METHODS.toolsList, encodeClientMessage({}));
  socket.pause();
  const pending = callFile(stalled, { id: "bin", size: 64 * MiB }).catch(
    () => "ended",
  );
  await waitFor(() => tool.started === 1);
  // The answer is written but cannot drain: the permit stays held.
  const readsBefore = reads();
  assert.deepEqual((await callFile(other, { id: "bin" })).json, {
    ok: false,
    code: "tool_error",
    message: FILE_BUSY,
  });
  assert.equal(reads(), readsBefore);
  assert.equal(budget.releases, 0);
  // The drain bound ends the stalled connection; its socket closes, the
  // pending writes settle, and the permit is released exactly once.
  await waitFor(() => budget.releases === 1, 10_000);
  assert.equal(budget.reserved, 0);
  socket.resume();
  assert.equal(await pending, "ended");
  assert.equal(other.isEnded, false);
  assert.equal(
    decodeFileAnswer(await callFile(other, { id: "bin" }), {
      maxBytes: 64 * MiB,
    }).kind,
    "file",
  );
  await waitFor(() => budget.releases === 2);
});

test("P7a: a file call's failure answer and its cancel reply to a client that stops reading are bounded too; the permit is freed within the drain bound (F001)", async () => {
  const MiB = 1024 * 1024;
  const DRAIN_MS = 300;
  const FILL = 48;
  let fills = 0;
  let executing = 0;
  // A plain tool whose answers fill the stalled client's socket buffers
  // (tcp_rmem may reach 32 MiB), so the file call's answer queues behind
  // them on the edge.
  const { file: _plain, ...plainBase } = fixtureFileTool();
  const filler: AtlassianToolDescriptor = {
    ...plainBase,
    name: "fixture_fill",
    maxResultChars: 2 * MiB,
    execute() {
      fills += 1;
      return Promise.resolve({ content: "x".repeat(1.5 * MiB) });
    },
  };
  const { edge, a, b, budget } = await fileEdge({
    fileOutputMs: DRAIN_MS,
    extra: [filler],
    tool: {
      async execute(params, ctx) {
        await ctx.credential();
        executing += 1;
        if (params.id === "fail") throw new ToolError("Fixture refused.");
        // `wait` stops on its cancel.
        return new Promise((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        });
      },
    },
  });
  const other = await dialClient(edge, b);
  for (const answer of ["fail", "cancel"] as const) {
    const releases = budget.releases;
    const started = executing;
    const socket = tls.connect({
      host: "127.0.0.1",
      port: edge.clients!.clientPort,
      ca: edge.clients!.caPem,
      key: a.key,
      cert: a.cert,
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    });
    const stalled = new WorkerConnection(socketEndpoint(socket), {
      handshake: { role: "worker", workerId: "stalled-client" },
      protocol: GATEWAY_CLIENT_PROTOCOL,
    });
    open.push({ close: () => stalled.end("test done") });
    await stalled.request(CLIENT_METHODS.toolsList, encodeClientMessage({}));
    socket.pause();
    fills = 0;
    for (let i = 0; i < FILL; i += 1)
      void stalled
        .request(
          CLIENT_METHODS.toolsCall,
          encodeClientMessage({ name: "fixture_fill", args: { id: "f" } }),
        )
        .catch(() => undefined);
    await waitFor(() => fills === FILL, 10_000);
    const cancel = new AbortController();
    const pending = stalled
      .request(
        CLIENT_METHODS.toolsCall,
        encodeClientMessage({
          name: "fixture_file_read",
          args: { id: answer === "fail" ? "fail" : "wait" },
        }),
        cancel.signal,
      )
      .catch(() => "ended");
    await waitFor(() => executing === started + 1);
    if (answer === "cancel") cancel.abort();
    // The answer is written behind the unread fill; the permit is held.
    const written = Date.now();
    assert.equal(budget.releases, releases, answer);
    assert.notEqual(budget.reserved, 0, answer);
    // The drain bound ends the stalled connection and frees the permit.
    await waitFor(() => budget.releases === releases + 1, 10 * DRAIN_MS);
    assert.ok(Date.now() - written < 10 * DRAIN_MS, answer);
    assert.equal(budget.reserved, 0, answer);
    socket.resume();
    assert.equal(await pending, "ended", answer);
    assert.equal(other.isEnded, false, answer);
    // Another client's download is not busy.
    const free = (await callFile(other, { id: "fail" })).json as {
      message?: string;
    };
    assert.equal(free.message, "Fixture refused.", answer);
    await waitFor(() => budget.releases === releases + 2);
  }
});

// --- P8a (Task-1441): uploads over a client connection ---

const UPLOAD_SOURCE = new TextEncoder().encode("UPLOAD-SENTINEL-bytes");
const UPLOAD_STAGE = "STAGE-SENTINEL-1";
const uploadSha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const UPLOAD_ITEMS = [
  {
    operation: "uploadAttachment",
    attachment: {
      fileName: "NAME-SENTINEL.png",
      source: "/SOURCE-SENTINEL/chart.png",
      stagedAttachmentId: UPLOAD_STAGE,
      size: UPLOAD_SOURCE.byteLength,
      sha256: uploadSha(UPLOAD_SOURCE),
    },
  },
];

/** A two-phase fixture whose apply waits for `release()` when told to. */
function fixtureWriteTool() {
  const waiting: (() => void)[] = [];
  const tool = {
    started: 0,
    hold: false,
    release: () => waiting.splice(0).forEach((resolve) => resolve()),
    descriptor: {
      name: "fixture_write",
      description: "A two-phase fixture.",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      effect: "write",
      actionKey: "fixture:write",
      integration: "atlassian",
      // Its own upload predicate (Task-1713): the host consumes an upload
      // only for the items the write says upload.
      uploadItem: (item: unknown) =>
        (item as { operation?: unknown }).operation === "uploadAttachment",
      execute: () => Promise.reject(new Error("not on /mcp")),
      phases: {
        prepare: () =>
          Promise.resolve({
            site: "acme.atlassian.net",
            items: [],
            warnings: [],
          }),
        apply: async (): Promise<ApplyAnswer> => {
          tool.started += 1;
          if (tool.hold)
            await new Promise<void>((resolve) => waiting.push(resolve));
          return {
            ok: true as const,
            results: [{ effects: "possible" }],
            effects: "possible" as const,
          };
        },
      },
    } satisfies AtlassianToolDescriptor,
  };
  return tool;
}

async function openUpload(connection: WorkerConnection): Promise<string> {
  const opened = (
    await connection.request(
      CLIENT_METHODS.uploadsOpen,
      encodeClientMessage({
        streams: [
          {
            stagedAttachmentId: UPLOAD_STAGE,
            size: UPLOAD_SOURCE.byteLength,
            sha256: uploadSha(UPLOAD_SOURCE),
          },
        ],
        work: UPLOAD_SOURCE.byteLength,
      }),
    )
  ).json as { ok: boolean; uploadId?: string; message?: string };
  assert.equal(opened.ok, true, opened.message);
  const put = await connection.request(CLIENT_METHODS.uploadsPut, {
    json: {
      uploadId: opened.uploadId,
      stagedAttachmentId: UPLOAD_STAGE,
      offset: 0,
    },
    bytes: { chunk: UPLOAD_SOURCE },
  });
  assert.deepEqual(put.json, {
    ok: true,
    received: UPLOAD_SOURCE.byteLength,
    streamComplete: true,
    sealed: true,
  });
  return opened.uploadId!;
}

const applyUpload = (connection: WorkerConnection, uploadId?: string) =>
  connection.request(
    CLIENT_METHODS.toolsApply,
    encodeClientMessage({
      name: "fixture_write",
      site: "acme.atlassian.net",
      items: UPLOAD_ITEMS,
      ...(uploadId === undefined ? {} : { uploadId }),
    }),
  );

test("P8a: one permit for both directions (S2): an upload makes a download FILE_BUSY and an open UPLOAD_BUSY until its apply's answer left", async () => {
  const write = fixtureWriteTool();
  write.hold = true;
  const { edge, a, b, budget, reads, lines } = await fileEdge({
    extra: [write.descriptor],
  });
  const first = await dialClient(edge, a);
  const second = await dialClient(edge, b);
  const uploadId = await openUpload(first);
  const busy = async () => {
    const readsBefore = reads();
    assert.deepEqual((await callFile(second, { id: "bin" })).json, {
      ok: false,
      code: "tool_error",
      message: FILE_BUSY,
    });
    assert.deepEqual(
      (
        await second.request(
          CLIENT_METHODS.uploadsOpen,
          encodeClientMessage({
            streams: [
              { stagedAttachmentId: "x", size: 1, sha256: "a".repeat(64) },
            ],
            work: 1,
          }),
        )
      ).json,
      { ok: false, code: "tool_error", message: UPLOAD_BUSY },
    );
    assert.equal(reads(), readsBefore, "nothing read for a busy call");
  };
  // Sealed and unattached.
  await busy();
  // Attached and executing.
  const applied = applyUpload(first, uploadId);
  await waitFor(() => write.started === 1);
  await busy();
  write.release();
  assert.deepEqual((await applied).json, {
    ok: true,
    results: [{ effects: "possible" }],
    effects: "possible",
  });
  await waitFor(() => budget.reserved === 0);
  assert.equal(budget.releases, 1);
  assert.equal(
    decodeFileAnswer(await callFile(second, { id: "bin" }), { maxBytes: 5 })
      .kind,
    "file",
  );
  // The same id again: consumed once, refused with nothing run.
  assert.deepEqual((await applyUpload(first, uploadId)).json, {
    ok: false,
    code: "invalid_params",
    message: ITEMS_INVALID,
    effects: "none",
  });
  assert.equal(write.started, 1);
  // No log line names the upload, its source, name or stream.
  for (const line of lines) assert.doesNotMatch(line, /upl-|SENTINEL/, line);
});

test("P8a: the connection's end discards its unattached upload; another connection never sees it", async () => {
  const { edge, a, b, budget } = await fileEdge();
  const first = await dialClient(edge, a);
  const second = await dialClient(edge, b);
  const uploadId = await openUpload(first);
  // A foreign connection's release and apply touch nothing.
  assert.deepEqual(
    (
      await second.request(
        CLIENT_METHODS.uploadsRelease,
        encodeClientMessage({ uploadId }),
      )
    ).json,
    { ok: true },
  );
  assert.notEqual(budget.reserved, 0);
  first.end("test");
  await waitFor(() => budget.reserved === 0);
  assert.equal(budget.releases, 1);
});

test("P8a ruling 1: a foreign connection's put and apply naming the upload are refused and leave the owner's upload and the budget untouched", async () => {
  const write = fixtureWriteTool();
  const { edge, a, b, budget } = await fileEdge({ extra: [write.descriptor] });
  const owner = await dialClient(edge, a);
  const foreign = await dialClient(edge, b);
  const uploadId = await openUpload(owner);
  const reserved = budget.reserved;
  assert.notEqual(reserved, 0);

  assert.deepEqual(
    (
      await foreign.request(CLIENT_METHODS.uploadsPut, {
        json: { uploadId, stagedAttachmentId: UPLOAD_STAGE, offset: 0 },
        bytes: { chunk: UPLOAD_SOURCE },
      })
    ).json,
    { ok: false, code: "tool_error", message: UPLOAD_EXPIRED },
  );
  assert.deepEqual((await applyUpload(foreign, uploadId)).json, {
    ok: false,
    code: "invalid_params",
    message: ITEMS_INVALID,
    effects: "none",
  });
  assert.equal(write.started, 0, "the foreign apply ran nothing");
  assert.equal(budget.reserved, reserved);
  assert.equal(budget.releases, 0);

  // The owner's sealed upload is intact: its apply consumes it.
  assert.deepEqual((await applyUpload(owner, uploadId)).json, {
    ok: true,
    results: [{ effects: "possible" }],
    effects: "possible",
  });
  assert.equal(write.started, 1);
  await waitFor(() => budget.reserved === 0);
  assert.equal(budget.releases, 1);
});

test("P8a: malformed upload requests answer the store's fixed text; without a store the methods are unavailable", async () => {
  const { edge, a, budget } = await fileEdge();
  const connection = await dialClient(edge, a);
  const uploadId = await openUpload(connection);
  // A malformed open discards nothing it cannot name.
  assert.deepEqual(
    (
      await connection.request(
        CLIENT_METHODS.uploadsOpen,
        encodeClientMessage({ streams: [], work: 0 }),
      )
    ).json,
    { ok: false, code: "tool_error", message: UPLOAD_INVALID },
  );
  assert.notEqual(budget.reserved, 0);
  // A malformed put naming the upload discards it.
  assert.deepEqual(
    (
      await connection.request(CLIENT_METHODS.uploadsPut, {
        json: { uploadId, stagedAttachmentId: UPLOAD_STAGE, offset: -1 },
        bytes: { chunk: UPLOAD_SOURCE },
      })
    ).json,
    { ok: false, code: "tool_error", message: UPLOAD_INVALID },
  );
  assert.equal(budget.reserved, 0);

  const vault = stubVault();
  const bare = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
  );
  const plain = await dialClient(bare, await enroll(bare));
  for (const [method, payload] of [
    [CLIENT_METHODS.uploadsOpen, encodeClientMessage({})],
    [CLIENT_METHODS.uploadsRelease, encodeClientMessage({ uploadId })],
    [
      CLIENT_METHODS.toolsApply,
      encodeClientMessage({
        name: "fixture_write",
        site: "acme.atlassian.net",
        items: [],
        uploadId,
      }),
    ],
  ] as const)
    assert.equal(
      failureOf(await plain.request(method, payload).catch((err) => err)).code,
      "tools_unavailable",
      method,
    );
});

test("P8a: declared sources reach the host's prepare option; only an apply naming an upload registers an output hold", async () => {
  const seen: { uploads?: unknown; upload?: unknown; onSettled: boolean }[] =
    [];
  const tools: EdgeTools = {
    ...fakeTools(() => Promise.resolve({ ok: true }), {
      prepare: (_name, _args, caller, options) => {
        seen.push({ uploads: options?.uploads, onSettled: !!caller.onSettled });
        return Promise.resolve({ ok: false, code: "tool_error", message: "x" });
      },
      apply: (_name, _request, caller, options) => {
        seen.push({
          upload: options?.upload?.id,
          onSettled: !!caller.onSettled,
        });
        return Promise.resolve({
          ok: false,
          code: "tool_error",
          message: "x",
          effects: "none",
        });
      },
    }),
    uploads: createUploadStore({ fileBudget: createFileBudget() }),
  };
  const edge = await listenerWith(stubVault(), tools);
  const connection = await dialClient(edge, await enroll(edge));
  const meta = {
    stagedAttachmentId: UPLOAD_STAGE,
    name: "chart.png",
    mimeType: "image/png",
    size: 3,
    sha256: "a".repeat(64),
    source: "chart.png",
  };
  await connection.request(
    CLIENT_METHODS.toolsPrepare,
    encodeClientMessage({ name: "fixture_write", args: {}, uploads: [meta] }),
  );
  await connection.request(
    CLIENT_METHODS.toolsPrepare,
    encodeClientMessage({ name: "fixture_write", args: {} }),
  );
  const uploadId = `upl-${"0".repeat(32)}`;
  await applyUpload(connection, uploadId);
  await applyUpload(connection);
  assert.deepEqual(seen, [
    { uploads: [meta], onSettled: false },
    { uploads: undefined, onSettled: false },
    { upload: uploadId, onSettled: true },
    { upload: undefined, onSettled: false },
  ]);
});

test("P8a S1: an upload apply whose answer cannot drain ends the connection at the bound and frees the permit once", async () => {
  const MiB = 1024 * 1024;
  const DRAIN_MS = 300;
  const FILL = 48;
  let fills = 0;
  const { file: _plain, ...plainBase } = fixtureFileTool();
  const filler: AtlassianToolDescriptor = {
    ...plainBase,
    name: "fixture_fill",
    maxResultChars: 2 * MiB,
    execute() {
      fills += 1;
      return Promise.resolve({ content: "x".repeat(1.5 * MiB) });
    },
  };
  const write = fixtureWriteTool();
  const { edge, a, b, budget } = await fileEdge({
    fileOutputMs: DRAIN_MS,
    extra: [filler, write.descriptor],
  });
  const other = await dialClient(edge, b);
  const socket = tls.connect({
    host: "127.0.0.1",
    port: edge.clients!.clientPort,
    ca: edge.clients!.caPem,
    key: a.key,
    cert: a.cert,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  const stalled = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "stalled-client" },
    protocol: GATEWAY_CLIENT_PROTOCOL,
  });
  open.push({ close: () => stalled.end("test done") });
  const uploadId = await openUpload(stalled);
  socket.pause();
  for (let i = 0; i < FILL; i += 1)
    void stalled
      .request(
        CLIENT_METHODS.toolsCall,
        encodeClientMessage({ name: "fixture_fill", args: { id: "f" } }),
      )
      .catch(() => undefined);
  await waitFor(() => fills === FILL, 10_000);
  const pending = applyUpload(stalled, uploadId).catch(() => "ended");
  await waitFor(() => write.started === 1);
  // The answer queues behind the unread fill: the permit stays held.
  const written = Date.now();
  assert.equal(budget.releases, 0);
  assert.notEqual(budget.reserved, 0);
  await waitFor(() => budget.releases === 1, 10 * DRAIN_MS);
  assert.ok(Date.now() - written < 10 * DRAIN_MS);
  assert.equal(budget.reserved, 0);
  socket.resume();
  assert.equal(await pending, "ended");
  assert.equal(other.isEnded, false);
  assert.equal(budget.releases, 1);
});

// --- git.credential (gateway-client 1.4, Task-1446) -------------------------

test("git.credential asks the vault for the client's registry user only; the edge logs the method and code, never the request", async () => {
  const vault = stubVault();
  const logs: string[] = [];
  const edge = await listenerWith(
    vault,
    undefined,
    undefined,
    {},
    undefined,
    logs,
  );
  const identity = await enroll(edge, "u1");
  const connection = await dialClient(edge, identity);
  const other = await dialClient(edge, await enroll(edge, "u2"));
  const ask = (json: object, via = connection) =>
    via.request(CLIENT_METHODS.gitCredential, encodeClientMessage(json));
  const request = {
    host: "github.com",
    path: "fake-owner/fake-repo.git",
    access: "read",
  };

  assert.deepEqual((await ask(request)).json, {
    token: "fake-install-token",
    expiresAt: 4_102_444_800_000,
  });
  assert.deepEqual((await ask(request, other)).json, {
    token: "fake-install-token",
    expiresAt: 4_102_444_800_000,
  });
  assert.deepEqual(
    vault.githubCalls.map((entry) => entry.call),
    ["u1 fake-owner/fake-repo", "u2 fake-owner/fake-repo"],
  );
  // A user named in the request is refused, never used.
  assert.equal(
    failureOf(await ask({ ...request, userId: "u2" }).catch((e) => e)).code,
    "invalid_params",
  );
  vault.githubAnswer = { ok: false, denied: true };
  assert.deepEqual(failureOf(await ask(request).catch((e) => e)), {
    code: "git_denied",
    text: "No read access to this repository, or the gateway's GitHub App is not installed on it.",
  });
  assert.equal(vault.githubCalls.length, 3);

  // The ninth call in flight for one client is busy, before the vault.
  vault.githubAnswer = undefined;
  vault.githubHeld = true;
  const held = Array.from({ length: 8 }, () => ask(request));
  await vi.waitFor(() => assert.equal(vault.githubCalls.length, 11));
  assert.equal(failureOf(await ask(request).catch((e) => e)).code, "git_busy");
  assert.equal(vault.githubCalls.length, 11);
  for (const release of vault.githubReleases.splice(0)) release();
  await Promise.all(held);

  const ours = logs.filter((line) => line.includes("git.credential"));
  assert.ok(ours.length > 0);
  for (const line of ours)
    assert.match(
      line,
      /^client c_[A-Za-z0-9_-]+ git\.credential: (ok|git_denied|git_busy|invalid_params)$/,
    );
  for (const line of logs)
    assert.doesNotMatch(line, /fake-owner|fake-repo|fake-install|github\.com/);
});

// --- git.pushTicket (gateway-client 1.5, Task-1447) -------------------------

test("git.pushTicket mints a ticket for the calling client with no vault call; the edge logs the method and code, never the request or ticket", async () => {
  const vault = stubVault();
  const logs: string[] = [];
  const edge = await listenerWith(
    vault,
    undefined,
    undefined,
    {},
    undefined,
    logs,
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const other = await dialClient(edge, await enroll(edge, "u2"));
  const ask = (json: object, via = connection) =>
    via.request(CLIENT_METHODS.gitPushTicket, encodeClientMessage(json));
  const request = { host: "github.com", path: "fake-owner/fake-repo.git" };

  const before = Date.now();
  const mine = (await ask(request)).json as Record<string, unknown>;
  const theirs = (await ask(request, other)).json as Record<string, unknown>;
  assert.deepEqual(Object.keys(mine).sort(), ["expiresAt", "ticket"]);
  assert.match(String(mine.ticket), /^pdpt_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(mine.ticket, theirs.ticket);
  const expiresAt = mine.expiresAt as number;
  assert.ok(expiresAt >= before + 600_000 && expiresAt <= Date.now() + 600_000);
  // Bad values, a user or an access member are refused before any mint.
  for (const json of [
    { ...request, host: "gitlab.com" },
    { ...request, path: "fake-owner/fake-repo/x" },
    { ...request, access: "write" },
    { ...request, userId: "u2" },
  ])
    assert.equal(
      failureOf(await ask(json).catch((e) => e)).code,
      "invalid_params",
      JSON.stringify(json),
    );
  // No vault call of any kind: the route adds the user's token later.
  assert.deepEqual(vault.calls, []);
  assert.equal(vault.githubCalls.length, 0);

  const ours = logs.filter((line) => line.includes("git.pushTicket"));
  assert.ok(ours.length > 0);
  for (const line of ours)
    assert.match(
      line,
      /^client c_[A-Za-z0-9_-]+ git\.pushTicket: (ok|invalid_params)$/,
    );
  for (const line of logs) {
    assert.doesNotMatch(line, /fake-owner|fake-repo|pdpt_|github\.com/);
    assert.ok(!line.includes(String(mine.ticket)));
  }
});

test("git.credential: a call whose connection ended keeps its slot until the vault answers (F006)", async () => {
  const vault = stubVault();
  vault.githubHeld = true;
  const edge = await listenerWith(vault, undefined);
  const identity = await enroll(edge, "u1");
  const ending = await dialClient(edge, identity);
  const staying = await dialClient(edge, identity);
  const ask = (via: WorkerConnection) =>
    via.request(
      CLIENT_METHODS.gitCredential,
      encodeClientMessage({
        host: "github.com",
        path: "fake-owner/fake-repo",
        access: "read",
      }),
    );
  void ask(ending).catch(() => {});
  await vi.waitFor(() => assert.equal(vault.githubCalls.length, 1));
  const held = Array.from({ length: 7 }, () => ask(staying));
  await vi.waitFor(() => assert.equal(vault.githubCalls.length, 8));
  assert.ok(
    vault.githubCalls.every((entry) => entry.signal === undefined),
    "no abort signal reaches the vault",
  );

  // The first call's connection ends while its vault call runs. For half a
  // second, every further call from the same client is still busy and never
  // reaches the vault: the ended call holds its slot. (Before F006 the end
  // aborted the vault call and freed the slot at once.)
  ending.end("test over");
  for (const until = Date.now() + 500; Date.now() < until;) {
    // A call that got a slot would wait on the held vault: 1 s says so.
    const answer: unknown = await Promise.race([
      ask(staying).catch((e: unknown) => e),
      new Promise((resolve) => setTimeout(() => resolve("held"), 1_000)),
    ]);
    assert.notEqual(answer, "held", "a call got the ended call's slot");
    assert.equal(failureOf(answer).code, "git_busy");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(vault.githubCalls.length, 8);

  // Once the vault answers the ended call, its slot frees: the next call
  // reaches the vault.
  vault.githubReleases.shift()!();
  vault.githubHeld = false;
  await vi.waitFor(async () =>
    assert.deepEqual((await ask(staying).catch((e) => e)).json, {
      token: "fake-install-token",
      expiresAt: 4_102_444_800_000,
    }),
  );
  assert.equal(vault.githubCalls.length, 9);
  for (const release of vault.githubReleases.splice(0)) release();
  await Promise.all(held);
});

// --- git push ALPN on the model port (Task-1447 M2, V2 L-alpn) --------------

const PUSH_INFO =
  "GET /github-git/fake-owner/fake-repo.git/info/refs?service=git-receive-pack HTTP/1.1\r\nhost: edge\r\n\r\n";
/** A fresh well-formed relay id field, as the relay sends on every push. */
const relayId = (): string =>
  `x-pandeck-relay-id: ${randomBytes(16).toString("hex")}:1`;
/** A push head with these fields after the host. */
const pushInfo = (...fields: string[]): string =>
  PUSH_INFO.replace("\r\n\r\n", ["", ...fields, "", ""].join("\r\n"));

/** A raw mutual-TLS model-port connection offering `alpn` (none if empty). */
async function dialAlpn(
  gateway: Edge,
  identity: Identity,
  alpn: string[],
): Promise<{
  socket: tls.TLSSocket;
  text: () => string;
  closed: Promise<void>;
}> {
  const socket = tls.connect({
    host: "127.0.0.1",
    port: gateway.clients!.modelPort,
    ca: gateway.clients!.caPem,
    key: identity.key,
    cert: identity.cert,
    ...(alpn.length ? { ALPNProtocols: alpn } : {}),
  });
  open.push({ close: () => socket.destroy() });
  let text = "";
  socket.on("data", (chunk: Buffer) => (text += chunk.toString("latin1")));
  const closed = new Promise<void>((resolve) =>
    socket.once("close", () => resolve()),
  );
  await within(
    new Promise<void>((resolve, reject) => {
      socket.once("secureConnect", resolve);
      socket.once("error", reject);
    }),
    5_000,
    "model-port handshake",
  );
  socket.on("error", () => {});
  return { socket, text: () => text, closed };
}

const pushPaths = (logs: string[]) =>
  logs.filter((line) => line.includes(" via=gateway"));

test("L-alpn: pandeck-push/1 reaches the push route; no ALPN and http/1.1 keep serving /v1 on a kept-alive connection; the client port offers no ALPN", async () => {
  const logs: string[] = [];
  const gateway = await gatewayWithClients(undefined, logs);
  const identity = await enroll(gateway);
  const { token } = await grant(await dialClient(gateway, identity));

  const push = await dialAlpn(gateway, identity, [PUSH_ALPN]);
  assert.equal(push.socket.alpnProtocol, PUSH_ALPN);
  push.socket.write(pushInfo(relayId()));
  await push.closed;
  const answer = push.text();
  assert.match(answer, /^HTTP\/1\.1 401 /);
  assert.match(
    answer,
    /\r\nwww-authenticate: Basic realm="Pandeck gateway push"\r\n/,
  );
  assert.match(answer, /\r\nconnection: close\r\n/);

  for (const alpn of [[], ["http/1.1"]]) {
    const model = await dialAlpn(gateway, identity, alpn);
    assert.equal(model.socket.alpnProtocol, alpn.length ? "http/1.1" : false);
    model.socket.write(fullRequest(token, '{"model":"fixture"}'));
    await vi.waitFor(() => assert.match(model.text(), /^HTTP\/1\.1 200 /));
    const first = model.text().length;
    model.socket.write(fullRequest(token, '{"model":"fixture"}'));
    await vi.waitFor(() =>
      assert.match(model.text().slice(first), /^HTTP\/1\.1 200 /),
    );
    assert.ok(!model.socket.destroyed, "kept alive");
  }

  // The client port: no ALPN offered, so a client asking gets none.
  const client = tls.connect({
    host: "127.0.0.1",
    port: gateway.clients!.clientPort,
    ca: gateway.clients!.caPem,
    key: identity.key,
    cert: identity.cert,
    ALPNProtocols: [PUSH_ALPN, "http/1.1"],
  });
  open.push({ close: () => client.destroy() });
  await new Promise<void>((resolve, reject) => {
    client.once("secureConnect", resolve);
    client.once("error", reject);
  });
  assert.equal(client.alpnProtocol, false);

  const lines = pushPaths(logs);
  assert.ok(lines.some((line) => line.includes("/github-git/info-refs")));
  for (const line of logs) assert.doesNotMatch(line, /fake-owner|fake-repo/);
});

test("L-alpn: an h2-only client either fails the handshake or gets no protocol and is served as HTTP/1.1, never pushed; the outcome is recorded", async ({
  annotate,
}) => {
  const gateway = await gatewayWithClients();
  const identity = await enroll(gateway);
  const { token } = await grant(await dialClient(gateway, identity));
  const outcome = await dialAlpn(gateway, identity, ["h2"]).then(
    (model) => model,
    (err: NodeJS.ErrnoException) => err,
  );
  if (outcome instanceof Error) {
    const code = String(outcome.code ?? outcome.message);
    await annotate(
      `h2-only outcome (Node ${process.version}): handshake failed, ${code}`,
    );
    assert.match(code, /ALPN|NO_APPLICATION_PROTOCOL|alert/i);
    return;
  }
  await annotate(
    `h2-only outcome (Node ${process.version}): connected, alpnProtocol ${String(outcome.socket.alpnProtocol)}, served as HTTP/1.1`,
  );
  assert.equal(outcome.socket.alpnProtocol, false);
  outcome.socket.write(fullRequest(token, '{"model":"fixture"}'));
  await vi.waitFor(() => assert.match(outcome.text(), /^HTTP\/1\.1 200 /));
});

test("L-alpn: /github-git/ over the HTTP parser is not-push with only the fixed path shown", async () => {
  const logs: string[] = [];
  const gateway = await gatewayWithClients(undefined, logs);
  const identity = await enroll(gateway);
  const model = await dialAlpn(gateway, identity, ["http/1.1"]);
  model.socket.write(PUSH_INFO);
  await vi.waitFor(() => assert.match(model.text(), /^HTTP\/1\.1 403 /));
  assert.match(model.text(), /serves git fetch and push for github\.com only/);
  const lines = pushPaths(logs);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /GET "?\/github-git\/info-refs"? /);
  for (const line of logs)
    assert.doesNotMatch(line, /fake-owner|fake-repo|service=/);
});

test("L-alpn: a client revoked elsewhere after the push handshake gets forbidden at its head with the fixed path; this edge's revoke cuts it", async () => {
  const logs: string[] = [];
  const gateway = await gatewayWithClients(undefined, logs);
  const identity = await enroll(gateway);
  const admittedPush = async (client: Identity) => {
    const connections = () => gateway.clients!.gitPush.connections();
    const before = new Set(connections().map((entry) => entry.conn));
    const push = await dialAlpn(gateway, client, [PUSH_ALPN]);
    // Client secureConnect can precede server admission. Wait for the real
    // push route to own this socket, not for a runtime-specific session event.
    await vi.waitFor(
      () => assert.ok(connections().some((entry) => !before.has(entry.conn))),
      {
        timeout: 2_000,
      },
    );
    return push;
  };
  // This edge's own revoke destroys the open push connection at once.
  const cut = await admittedPush(await enroll(gateway, "u2"));
  const other = [...gateway.clients!.registry.clients()].find(
    (client) => client.userId === "u2",
  )!;
  gateway.clients!.registry.revoke(other.id);
  await cut.closed;
  assert.equal(cut.text(), "");
  // Revoked by another registry instance (the admin CLI) between the
  // handshake and the head: the head's admission recheck refuses it.
  const push = await admittedPush(identity);
  new ClientRegistry(stateDirs.get(gateway)!).revoke(identity.clientId);
  push.socket.write(pushInfo(relayId()));
  await push.closed;
  assert.match(push.text(), /^HTTP\/1\.1 403 /);
  assert.match(push.text(), /\r\nconnection: close\r\n/);
  const lines = pushPaths(logs);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /GET "?\/github-git\/info-refs"? .*outcome=refused/);
  for (const line of logs) assert.doesNotMatch(line, /fake-owner|fake-repo/);
});

test("L-alpn: a pre-revoked client gets an explicit refusal without sending a push head", async () => {
  const logs: string[] = [];
  const gateway = await gatewayWithClients(undefined, logs);
  const identity = await enroll(gateway);
  assert.equal(gateway.clients!.registry.revoke(identity.clientId), true);

  const late = await dialAlpn(gateway, identity, [PUSH_ALPN]);
  assert.equal(late.socket.alpnProtocol, PUSH_ALPN);
  await within(late.closed, 5_000, "revoked push connection closed");
  const body = '{"error":"client_revoked"}';
  assert.equal(
    late.text(),
    "HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\n" +
      `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
  assert.deepEqual(pushPaths(logs), []);
});

/**
 * A real client listener with a real push ticket for `u1`: `push` sends an
 * info-refs push head with these fields and returns the whole reply; each
 * refusal records the shown path, reason and rid diagnostic. `model` sends
 * an ordinary model request; `handled` records each the forwarder got.
 * GitHub is a local TCP listener that counts every connection, and the
 * route's debug stamps are kept.
 */
async function pushListener(relayDedupIntervals?: number) {
  const vault = stubVault();
  const logs: string[] = [];
  const refused: string[] = [];
  const handled: string[] = [];
  const events: GitPushEvent[] = [];
  let upstreamConnections = 0;
  const github = net.createServer((socket) => {
    upstreamConnections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
  open.push({ close: () => github.close() });
  const githubPort = (github.address() as net.AddressInfo).port;
  const clients = await startClientListener({
    stateDir: await mkdtemp(join(DATA_DIR, "client-listener-")),
    leases: new LeaseTable(),
    profiles: new ProfileRegistry(),
    compat: createCompatUpstream(),
    needsLogin: () => [],
    forwarder: () => ({
      handleRequest: (_req, res, admitted) => {
        handled.push(`rid=${admitted.ridDiagnostic ?? "-"}`);
        res.end();
      },
      observeLocal: () => ({ refuse: () => {} }),
      observeRaw: (_view, admitted, shown) => ({
        status: () => {},
        refuse: (reason) =>
          refused.push(
            `${shown} ${reason} rid=${admitted?.ridDiagnostic ?? "-"}`,
          ),
        countRequest: () => {},
        countResponse: () => {},
        upstreamConnectMs: () => {},
        credential: () => {},
        complete: () => {},
        failed: () => {},
      }),
      refuseConnect: (_req, socket) => socket.destroy(),
    }),
    log: (line) => logs.push(line),
    vault: vault.port,
    tools: undefined,
    relayDedupIntervals,
    githubGitEndpoint: { connect: { host: "127.0.0.1", port: githubPort } },
    gitPushDebug: (event) => events.push(event),
  });
  open.push(clients);
  clients.registry.addUser("u1");
  const edge: Edge = { clients };
  const identity = await enroll(edge, "u1");
  const connection = await dialClient(edge, identity);
  const { ticket } = (
    await connection.request(
      CLIENT_METHODS.gitPushTicket,
      encodeClientMessage({
        host: "github.com",
        path: "fake-owner/fake-repo.git",
      }),
    )
  ).json as { ticket: string };
  const authorization = `authorization: Basic ${Buffer.from(`pandeck-push:${ticket}`).toString("base64")}`;
  const push = async (...fields: string[]): Promise<string> => {
    const socket = await dialAlpn(edge, identity, [PUSH_ALPN]);
    socket.socket.write(pushInfo(authorization, ...fields));
    await socket.closed;
    return socket.text();
  };
  const model = async (...fields: string[]): Promise<string> => {
    const socket = await dialAlpn(edge, identity, ["http/1.1"]);
    socket.socket.write(
      ["GET /v1/models HTTP/1.1", "host: edge", "connection: close"]
        .concat(fields, "", "")
        .join("\r\n"),
    );
    await socket.closed;
    return socket.text();
  };
  return {
    push,
    model,
    vault,
    logs,
    refused,
    handled,
    upstream: () => ({
      connections: upstreamConnections,
      stamps: events.filter((event) => event.name.startsWith("upstream"))
        .length,
    }),
  };
}

test("L-alpn (D14): a push needs exactly one well-formed fresh relay id; missing, two, malformed or replayed get the marked 400 before any vault call or GitHub, under the fixed path", async () => {
  const { push, vault, logs, refused, upstream } = await pushListener();
  const fresh = relayId();
  const cases: [string, string[]][] = [
    ["missing", []],
    ["two", [relayId(), relayId()]],
    ["malformed", ["x-pandeck-relay-id: not-a-relay-id"]],
    [
      "zero sequence",
      [`x-pandeck-relay-id: ${randomBytes(16).toString("hex")}:0`],
    ],
  ];
  for (const [name, fields] of cases) {
    const text = await push(...fields);
    assert.match(text, /^HTTP\/1\.1 400 /, name);
    assert.ok(text.endsWith(gitPushRefusal("bad-request").body), name);
    assert.deepEqual(vault.calls, [], name);
  }
  // The same request with one fresh id passes to the vault (absent here).
  assert.doesNotMatch(await push(fresh), /^HTTP\/1\.1 400 /);
  assert.deepEqual(vault.calls, ["get u1"]);
  // Replayed: refused before the vault.
  const replay = await push(fresh);
  assert.match(replay, /^HTTP\/1\.1 400 /);
  assert.deepEqual(vault.calls, ["get u1"]);
  assert.deepEqual(refused, [
    "/github-git/info-refs git-push-bad-request rid=-",
    ...Array(3).fill("/github-git/info-refs git-push-bad-request rid=invalid"),
    "/github-git/info-refs git-push-not-connected rid=-",
    "/github-git/info-refs git-push-bad-request rid=-",
  ]);
  assert.deepEqual(upstream(), { connections: 0, stamps: 0 }, "no GitHub");
  for (const line of logs)
    assert.doesNotMatch(line, /fake-owner|fake-repo|pdpt_/, line);
});

test("L-alpn (D14): a push id below the dedup floor counts as a replay: the marked 400 before any vault call or GitHub, with the rid=below-floor diagnostic; a model request below the floor is still accepted", async () => {
  // One interval of capacity: ids 2 then 4 leave two intervals, so the
  // oldest is compacted away and the floor rises to 2.
  const { push, model, vault, refused, handled, upstream } =
    await pushListener(1);
  const boot = randomBytes(16).toString("hex");
  const rid = (n: number) => `x-pandeck-relay-id: ${boot}:${n}`;
  for (const n of [2, 4])
    assert.doesNotMatch(await push(rid(n)), /^HTTP\/1\.1 400 /, `id ${n}`);
  assert.deepEqual(vault.calls, ["get u1", "get u1"]);
  // 1 was never seen, but lies below the floor: its freshness is unknown.
  const text = await push(rid(1));
  assert.match(text, /^HTTP\/1\.1 400 /);
  assert.ok(text.endsWith(gitPushRefusal("bad-request").body));
  assert.deepEqual(vault.calls, ["get u1", "get u1"], "no vault call");
  assert.equal(
    refused.at(-1),
    "/github-git/info-refs git-push-bad-request rid=below-floor",
  );
  assert.deepEqual(upstream(), { connections: 0, stamps: 0 }, "no GitHub");
  // The model path keeps its rule: below the floor is accepted (with the
  // diagnostic), only a replay is refused.
  assert.match(await model(rid(1)), /^HTTP\/1\.1 200 /);
  assert.deepEqual(handled, ["rid=below-floor"]);
  assert.doesNotMatch(await model(rid(4)), /^HTTP\/1\.1 200 /);
  assert.deepEqual(handled, ["rid=below-floor"], "a replay is refused");
  assert.deepEqual(vault.calls, ["get u1", "get u1"]);
  // Control: with a credential, a fresh id does reach the counting GitHub.
  vault.getAnswer = {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: "fake-login",
      accessToken: randomBytes(20).toString("hex"),
    }),
  };
  await push(rid(5));
  assert.equal(upstream().connections, 1, "the probe sees a connect");
});

// --- github.api (gateway-client 1.6, Task-1448) ----------------------------

/** The fixture user token; fake and shaped like no real GitHub token. */
const GITHUB_API_TOKEN = "fake-user-token-0001";

/** The client listener alone, its `github.api` aimed at the loopback fake. */
async function githubApiListener(
  vault: ReturnType<typeof stubVault>,
  fake: GithubFake,
  logs: string[],
  limits?: Partial<GithubApiLimits>,
  options: { githubPersonalTokens?: boolean } = {},
): Promise<Edge> {
  const clients = await startClientListener(
    {
      stateDir: await mkdtemp(join(DATA_DIR, "client-listener-")),
      leases: new LeaseTable(),
      profiles: new ProfileRegistry(),
      compat: createCompatUpstream(),
      needsLogin: () => [],
      forwarder: () => ({
        handleRequest: (_req, res) => res.end(),
        observeLocal: () => ({ refuse: () => {} }),
        observeRaw: () => {
          throw new Error("no push route in this test");
        },
        refuseConnect: (_req, socket) => socket.destroy(),
      }),
      log: (line) => logs.push(line),
      vault: vault.port,
      githubApiEndpoint: fake.endpoint,
      ...(limits ? { githubApiLimits: limits } : {}),
    },
    options,
  );
  open.push(clients);
  clients.registry.addUser("u1");
  clients.registry.addUser("u2");
  return { clients };
}

test("github.api over the client port: the registry user's own token on every request, never github.token, never in an answer", async () => {
  const fake = await startGithubFake();
  open.push(fake);
  fake.script.repo = (_seen, res) => {
    res.raw.writeHead(200, { etag: '"fake-etag"' });
    res.raw.end('{"full_name":"fake-owner/fake-repo"}');
  };
  fake.script.other = (_seen, res) => {
    res.raw.writeHead(200, { "content-type": "application/json" });
    res.raw.end('{"data":{"viewer":{"login":"fake-login"}}}');
  };
  const vault = stubVault();
  vault.getAnswer = {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: "fake-login",
      accessToken: GITHUB_API_TOKEN,
    }),
  };
  const logs: string[] = [];
  const edge = await githubApiListener(vault, fake, logs);
  const connection = await dialClient(edge, await enroll(edge, "u2"));
  const call = (json: object, signal?: AbortSignal) =>
    connection.request(
      CLIENT_METHODS.githubApi,
      encodeClientMessage(json),
      signal,
    );

  const answers: unknown[] = [];
  answers.push(
    (await call({ method: "GET", path: "/repos/fake-owner/fake-repo" })).json,
  );
  assert.deepEqual(answers[0], {
    status: 200,
    headers: { etag: '"fake-etag"' },
    body: '{"full_name":"fake-owner/fake-repo"}',
    login: "fake-login",
  });
  answers.push(
    (
      await call({
        method: "POST",
        path: "/graphql",
        body: { query: "{ viewer { login } }", variables: {} },
      })
    ).json,
  );
  // The registry's user, never one the payload names: such a payload is
  // refused before the vault is asked.
  assert.deepEqual(vault.calls, ["get u2", "get u2"]);
  assert.equal(
    failureOf(
      await call({
        method: "GET",
        path: "/repos/fake-owner/fake-repo",
        userId: "u1",
      }).catch((e: unknown) => e),
    ).code,
    "invalid_params",
  );
  // A request off the allowlist: its code and fixed text, no vault call.
  assert.deepEqual(
    failureOf(
      await call({ method: "GET", path: "/user/emails" }).catch(
        (e: unknown) => e,
      ),
    ),
    {
      code: "github_not_allowed",
      text: "The gateway does not forward this GitHub request.",
    },
  );
  assert.deepEqual(vault.calls, ["get u2", "get u2"]);

  // Every request GitHub saw carried the user's token, by its own head.
  assert.equal(fake.seen.length, 2);
  for (const seen of fake.seen) {
    assert.equal(seen.servername, "api.github.com");
    assert.equal(seen.headers.authorization, `Bearer ${GITHUB_API_TOKEN}`);
    assert.equal(seen.headers["user-agent"], "pandeck-gateway");
  }
  // No installation token anywhere on this path.
  assert.equal(vault.githubCalls.length, 0);
  // The token is in no answer and no log line.
  assert.equal(JSON.stringify(answers).split(GITHUB_API_TOKEN).length - 1, 0);
  for (const line of logs) {
    assert.ok(!line.includes(GITHUB_API_TOKEN), line);
    assert.doesNotMatch(line, /fake-owner|fake-repo|fake-login/);
  }
  // One line per call, `github.api`'s own and without the client or user;
  // the wrapper adds none for it.
  const ours = logs.filter((line) => line.includes("github.api"));
  assert.equal(ours.length, 4);
  for (const line of ours)
    assert.match(
      line,
      /^github\.api: [a-zA-Z.]+ (\d{3}|[a-z_]+) \d+ms via (user|none)$/,
    );

  // A cancel over the wire aborts the request to GitHub.
  const held = fake.hold("repo");
  const cancel = new AbortController();
  const pending = call(
    { method: "GET", path: "/repos/fake-owner/fake-repo" },
    cancel.signal,
  ).catch((e: unknown) => e);
  await held.arrived;
  cancel.abort();
  assert.equal(failureOf(await pending).code, "github_unreachable");
  held.release();
  await vi.waitFor(() =>
    assert.match(
      logs.at(-1)!,
      /^github\.api: repo\.get cancelled \d+ms via user$/,
    ),
  );
});

test("slack.watch uses the registry user's view and the Pandeck thread policy, and refuses pre-1.20 peers", async () => {
  const vault = stubVault();
  const token = fakeSlackWatchCredential("listener");
  vault.stored.set(
    "u1",
    JSON.stringify({
      kind: "slack-oauth",
      expiresAt: 4_102_444_800_000,
      workspaceHost: "example.slack.com",
      teamId: "T123",
      userId: "U123",
      scope: "channels:history",
      accessToken: token,
    }),
  );
  const edge = await listenerWith(vault, createEdgeTools({ log: () => {} }));
  const identity = await enroll(edge);
  const old = await dialClient(edge, identity, undefined, undefined, {
    ...GATEWAY_CLIENT_PROTOCOL,
    version: "gateway-client/1.19",
  });
  const method = CLIENT_METHODS.slackWatch;
  const identify = () => encodeClientMessage({ kind: "identity" });
  assert.deepEqual((await old.request(method, identify())).json, {
    ok: false,
    code: "unsupported",
  });
  assert.deepEqual(vault.calls, []);
  old.end("old peer checked");
  const client = await dialClient(edge, identity);
  const root = "1717426730.000001";
  const binding = { teamId: "T123", userId: "U123", source: "gateway-oauth" };
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ ok: true, messages: [{ type: "message", ts: root }] }),
  );
  vi.stubGlobal("fetch", fetch);
  try {
    assert.deepEqual((await client.request(method, identify())).json, {
      ok: true,
      result: { kind: "identity", binding },
    });
    const request = {
      kind: "root",
      binding,
      thread: { channelId: "C123", threadTs: root },
    };
    await assert.rejects(
      client.request(
        method,
        encodeClientMessage({ ...request, path: "/api/other" }),
      ),
      { code: "invalid_params" },
    );
    assert.deepEqual(
      (await client.request(method, encodeClientMessage(request))).json,
      { ok: true, result: { kind: "root" } },
    );
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(
      new Headers(fetch.mock.calls[0]?.[1].headers).get("authorization"),
      `Bearer ${token}`,
    );
    assert.deepEqual(vault.calls, ["get u1", "get u1", "get u1"]);
    const policy = edge.clients!.toolExposure;
    assert.ok(!policy.rows("u1").some((row) => row.name === method));
    assert.deepEqual(policy.set("u1", "slack_thread_read", "pandeck", false), {
      ok: true,
    });
    assert.deepEqual(
      (await client.request(method, encodeClientMessage(request))).json,
      { ok: false, code: "not_allowed" },
    );
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(vault.calls.length, 3);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("gmail.watch reads the registry user's Google view under the Pandeck Gmail read policy, and refuses pre-1.24 peers", async () => {
  const vault = stubVault();
  const token = ["FAKE", "GMAIL", "LISTENER", "ACCESS", "SENTINEL"].join("-");
  const subject = "FAKE-GMAIL-LISTENER-SUB-SENTINEL";
  const canary = "PRIVATE-CANARY-listener-5";
  vault.stored.set(
    "u1",
    JSON.stringify({
      kind: "google-oauth",
      subject,
      email: "display@example.test",
      scope: "openid https://www.googleapis.com/auth/gmail.modify",
      accessToken: token,
      expiresAt: 4_102_444_800_000,
    }),
  );
  const integrations: string[] = [];
  const get = vault.port.integrationGet;
  vault.port.integrationGet = (async (userId: string, integration: string) => {
    integrations.push(integration);
    return get(userId);
  }) as typeof get;
  const logs: string[] = [];
  const edge = await listenerWith(
    vault,
    createEdgeTools({ log: (line) => logs.push(line) }),
  );
  const identity = await enroll(edge);
  const old = await dialClient(edge, identity, undefined, undefined, {
    ...GATEWAY_CLIENT_PROTOCOL,
    version: "gateway-client/1.23",
  });
  const method = CLIENT_METHODS.gmailWatch;
  const identify = () => encodeClientMessage({ kind: "identity" });
  assert.deepEqual((await old.request(method, identify())).json, {
    ok: false,
    code: "unsupported",
  });
  assert.deepEqual(vault.calls, []);
  old.end("old peer checked");
  const client = await dialClient(edge, identity);
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({
      id: "18c0ffee",
      snippet: canary,
      messages: [
        {
          id: "m1",
          payload: {
            headers: [
              { name: "From", value: `"${canary}" <boss@example.com>` },
            ],
          },
        },
        { id: "m2", labelIds: ["DRAFT"] },
      ],
    }),
  );
  vi.stubGlobal("fetch", fetch);
  try {
    const first = (await client.request(method, identify())).json as {
      ok: true;
      result: { kind: "identity"; binding: { mode: string; digest: string } };
    };
    assert.equal(first.ok, true);
    assert.equal(first.result.binding.mode, "gateway");
    assert.match(first.result.binding.digest, /^[0-9a-f]{64}$/);
    const { binding } = first.result;
    const request = {
      kind: "thread",
      binding,
      threadId: "18c0ffee",
      sender: "boss@example.com",
    };
    for (const extra of [
      { path: "/gmail/v1/users/me/messages" },
      { url: "https://gmail.googleapis.com/" },
      { scope: "https://mail.google.com/" },
      { query: { format: "full" } },
    ])
      await assert.rejects(
        client.request(method, encodeClientMessage({ ...request, ...extra })),
        { code: "invalid_params" },
      );
    const answer = (await client.request(method, encodeClientMessage(request)))
      .json;
    assert.deepEqual(answer, {
      ok: true,
      result: {
        ...request,
        messages: [
          { id: "m1", qualifies: true },
          { id: "m2", qualifies: false },
        ],
      },
    });
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(
      fetch.mock.calls[0]?.[0],
      "https://gmail.googleapis.com/gmail/v1/users/me/threads/18c0ffee?format=metadata&metadataHeaders=From",
    );
    assert.equal(
      new Headers(fetch.mock.calls[0]?.[1].headers).get("authorization"),
      `Bearer ${token}`,
    );
    assert.deepEqual(vault.calls, ["get u1", "get u1", "get u1"]);
    assert.deepEqual(integrations, ["google", "google", "google"]);
    const policy = edge.clients!.toolExposure;
    assert.ok(!policy.rows("u1").some((row) => row.name === method));
    assert.deepEqual(policy.set("u1", "google_gmail_read", "pandeck", false), {
      ok: true,
    });
    assert.deepEqual(
      (await client.request(method, encodeClientMessage(request))).json,
      { ok: false, code: "not_allowed" },
    );
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal(vault.calls.length, 3);
    const visible = JSON.stringify([answer, logs]);
    for (const secret of [canary, token, subject, "display@example.test"])
      assert.ok(!visible.includes(secret), "private value leaked");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("slack.watch carries a fresh cursor with zero new replies through the gateway answer codec", async () => {
  const vault = stubVault();
  const binding = { teamId: "T123", userId: "U123", source: "gateway-oauth" };
  vault.stored.set(
    "u1",
    JSON.stringify({
      kind: "slack-oauth",
      expiresAt: 4_102_444_800_000,
      workspaceHost: "example.slack.com",
      teamId: binding.teamId,
      userId: binding.userId,
      scope: "channels:history",
      accessToken: fakeSlackWatchCredential("page-listener"),
    }),
  );
  const edge = await listenerWith(vault, createEdgeTools({ log: () => {} }));
  const client = await dialClient(edge, await enroll(edge));
  const root = "1717426730.000001";
  const after = "1717426730.000002";
  const through = "1717426730.000003";
  const row = { type: "message", thread_ts: root, user: "U456" };
  const fetch = vi
    .fn<(_url: string, _init: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        messages: [{ ...row, ts: after }],
        has_more: true,
        response_metadata: { next_cursor: "p2=" },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        messages: [{ ...row, ts: through }],
        has_more: true,
        response_metadata: { next_cursor: "p3=" },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ ok: true, messages: [], has_more: true }),
    );
  vi.stubGlobal("fetch", fetch);
  const page = async (cursor?: string) =>
    decodeSlackWatchAnswer(
      await client.request(
        CLIENT_METHODS.slackWatch,
        encodeClientMessage({
          kind: "page",
          binding,
          thread: { channelId: "C123", threadTs: root },
          window: { after, through },
          ...(cursor ? { cursor } : {}),
        }),
      ),
    );
  try {
    const first = await page();
    assert.deepEqual(first, {
      ok: true,
      result: { kind: "page", replies: [], nextCursor: "p2=" },
    });
    assert.ok(first.ok && first.result.kind === "page");
    const second = await page(first.result.nextCursor);
    assert.deepEqual(second, {
      ok: true,
      result: {
        kind: "page",
        replies: [
          { ts: through, userId: "U456", kind: "reply", edited: false },
        ],
        nextCursor: "p3=",
      },
    });
    assert.ok(second.ok && second.result.kind === "page");
    assert.deepEqual(await page(second.result.nextCursor), {
      ok: false,
      code: "invalid_answer",
    });
    const args = {
      channel: "C123",
      ts: root,
      oldest: after,
      latest: through,
      inclusive: "true",
      limit: "15",
    };
    assert.deepEqual(
      fetch.mock.calls.map(([url, init]) => [
        url,
        Object.fromEntries(init.body as URLSearchParams),
      ]),
      [
        ["https://slack.com/api/conversations.replies", args],
        [
          "https://slack.com/api/conversations.replies",
          { ...args, cursor: "p2=" },
        ],
        [
          "https://slack.com/api/conversations.replies",
          { ...args, cursor: "p3=" },
        ],
      ],
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test("jira.api holds answer ownership until a paused peer hits the drain bound", async () => {
  let held = 0;
  let releases = 0;
  const body = JSON.stringify({ blob: "a".repeat(4 * 1024 * 1024 - 20) });
  const edge = await listenerWith(
    stubVault(),
    fakeTools(async () => ({ ok: true }), {
      jiraApi: async (_request, caller) => {
        held++;
        caller.onSettled!(() => {
          held--;
          releases++;
        });
        return { ok: true, body };
      },
    }),
    undefined,
    {},
    500,
  );
  const a = await enroll(edge, "u1");
  const socket = tls.connect({
    host: "127.0.0.1",
    port: edge.clients!.clientPort,
    ca: edge.clients!.caPem,
    key: a.key,
    cert: a.cert,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  const stalled = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "jira-stalled" },
    protocol: GATEWAY_CLIENT_PROTOCOL,
  });
  open.push({ close: () => stalled.end("test done") });
  await stalled.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  socket.pause();
  const pending = stalled
    .request(
      CLIENT_METHODS.jiraApi,
      encodeClientMessage({
        site: "a.atlassian.net",
        method: "GET",
        path: "/rest/api/3/myself",
      }),
    )
    .catch(() => "ended");
  await waitFor(() => held === 1);
  assert.equal(releases, 0);
  await waitFor(() => releases === 1, 10000);
  assert.equal(held, 0);
  socket.resume();
  await waitFor(() => stalled.isEnded);
  assert.equal(await pending, "ended");
});

test("F001: a github.api answer holds its slot until it drains; a client that stops reading cannot pile answers up and is ended after the drain bound", async () => {
  const MiB = 1024 * 1024;
  const DRAIN_MS = 500;
  const fake = await startGithubFake();
  open.push(fake);
  // Each answer is larger than loopback's socket buffers, so it cannot
  // flush while the client does not read.
  const big = JSON.stringify({ blob: "a".repeat(8 * MiB) });
  fake.script.repo = (_seen, res) => {
    res.raw.writeHead(200, { "content-type": "application/json" });
    res.raw.end(big);
  };
  const vault = stubVault();
  vault.getAnswer = {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: "fake-login",
      accessToken: GITHUB_API_TOKEN,
    }),
  };
  const logs: string[] = [];
  const edge = await githubApiListener(vault, fake, logs, {
    perClient: 2,
    perEdge: 2,
    drainMs: DRAIN_MS,
  });
  const a = await enroll(edge, "u1");
  const socket = tls.connect({
    host: "127.0.0.1",
    port: edge.clients!.clientPort,
    ca: edge.clients!.caPem,
    key: a.key,
    cert: a.cert,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  const stalled = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "stalled-client" },
    protocol: GATEWAY_CLIENT_PROTOCOL,
  });
  open.push({ close: () => stalled.end("test done") });
  const other = await dialClient(edge, await enroll(edge, "u2"));
  await stalled.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  socket.pause();
  const repo = encodeClientMessage({
    method: "GET",
    path: "/repos/fake-owner/fake-repo",
  });
  const call = (connection: WorkerConnection) =>
    connection
      .request(CLIENT_METHODS.githubApi, repo)
      .then(() => "answered" as const)
      .catch((e: unknown) =>
        e instanceof WorkerRequestError ? e.code : "ended",
      );
  const pending = [call(stalled), call(stalled)];
  await waitFor(() => fake.seen.length === 2);
  await waitFor(
    () =>
      logs.filter((line) => /^github\.api: repo\.get 200 /.test(line))
        .length === 2,
  );
  // Both answers are written but cannot drain: their slots stay held, so a
  // further call from the stalled client, and one from another client on
  // this edge, are refused without reaching GitHub.
  pending.push(call(stalled));
  await waitFor(
    () => logs.filter((line) => line.includes("github_busy")).length === 1,
  );
  assert.equal(await call(other), "github_busy");
  assert.equal(fake.seen.length, 2);
  // The drain bound ends the stalled connection, which discards its
  // answers and frees their slots: only then is the other client served.
  const before = Date.now();
  let served = await call(other);
  while (served !== "answered" && Date.now() - before < 10_000) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    served = await call(other);
  }
  assert.equal(served, "answered");
  assert.ok(Date.now() - before >= DRAIN_MS / 2);
  socket.resume();
  await waitFor(() => stalled.isEnded);
  assert.deepEqual(await Promise.all(pending), ["ended", "ended", "ended"]);
  assert.equal(fake.seen.length, 3);
});

test("a gateway-client 1.6 peer still connects to a 1.15 edge and is served", async () => {
  const fake = await startGithubFake();
  open.push(fake);
  const vault = stubVault();
  const edge = await githubApiListener(vault, fake, []);
  const connection = await dialClient(
    edge,
    await enroll(edge, "u1"),
    undefined,
    undefined,
    {
      ...GATEWAY_CLIENT_PROTOCOL,
      version: "gateway-client/1.6",
    },
  );
  const hello = (
    await connection.request(CLIENT_METHODS.hello, encodeClientMessage({}))
  ).json as { clientId: string; userId: string };
  assert.equal(hello.userId, "u1");
  assert.match(hello.clientId, /^c_/);
  assert.equal(GATEWAY_CLIENT_PROTOCOL.version, "gateway-client/1.24");
  assert.equal(fake.seen.length, 0);
});

// --- keyed.api and its switches (Task-1609 AC8) ---------------------------

const KEYED_FAKE_KEY = "fake-keyed-listener-key-sentinel";

/** A vault recording each read by user and integration, every record stored. */
function keyedVault(): {
  vault: ReturnType<typeof stubVault>;
  reads: string[];
} {
  const vault = stubVault();
  const reads: string[] = [];
  vault.port.integrationGet = (
    userId: string,
    integration?: string,
  ): Promise<IntegrationRecord> => {
    reads.push(`${userId} ${integration}`);
    return Promise.resolve({
      ok: true,
      credential: JSON.stringify({
        token: KEYED_FAKE_KEY,
        addedAt: 1_900_000_000_000,
      }),
    });
  };
  return { vault, reads };
}

test("keyed.api: a switched-off service answers keyed_not_offered before any vault read or host call; a switched-on one reads only its own record", async () => {
  const { vault, reads } = keyedVault();
  const hosted: unknown[] = [];
  const keys: string[] = [];
  const tools = fakeTools(() => Promise.resolve({ ok: true }), {
    keyedApi: async (request, caller) => {
      hosted.push(request);
      const outcome = await caller.key(new AbortController().signal);
      keys.push(outcome.ok ? outcome.credential : "none");
      return { ok: true, body: '{"web":{}}' };
    },
  });
  const edge = await listenerWith(vault, tools, undefined, {
    keyedServices: { context7: false, brave: true, tempo: false },
  });
  const connection = await dialClient(edge, await enroll(edge, "u2"));
  const call = async (json: object) =>
    (
      await connection.request(
        CLIENT_METHODS.keyedApi,
        encodeClientMessage(json),
      )
    ).json;
  assert.deepEqual(
    await call({
      service: "context7",
      route: "libs.search",
      query: { libraryName: "react" },
    }),
    { ok: false, code: "keyed_not_offered" },
  );
  assert.deepEqual(reads, [], "the stored context7 record is never read");
  assert.deepEqual(hosted, []);
  const brave = {
    service: "brave",
    route: "web.search",
    query: { q: "two\nlines\tand a tab", count: "3" },
  };
  assert.deepEqual(await call(brave), { ok: true, body: '{"web":{}}' });
  assert.deepEqual(hosted, [brave], "free text reaches the host unchanged");
  assert.deepEqual(reads, ["u2 brave"]);
  assert.equal(keys.length, 1);
});

test("keyed.api: both switches absent is off; a malformed or oversize request is invalid_params naming 1 MiB; no tool host is tools_unavailable", async () => {
  const { vault, reads } = keyedVault();
  const off = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true })),
  );
  const connection = await dialClient(off, await enroll(off, "u1"));
  for (const service of ["context7", "brave"])
    assert.deepEqual(
      (
        await connection.request(
          CLIENT_METHODS.keyedApi,
          encodeClientMessage({ service, route: "x", query: {} }),
        )
      ).json,
      { ok: false, code: "keyed_not_offered" },
    );
  const invalid = await connection
    .request(
      CLIENT_METHODS.keyedApi,
      encodeClientMessage({ service: "context7", route: "x", query: { a: 1 } }),
    )
    .catch((e: unknown) => e);
  assert.equal(failureOf(invalid).code, "invalid_params");
  const oversize = await connection
    .request(
      CLIENT_METHODS.keyedApi,
      encodeClientMessage({
        service: "context7",
        route: "context",
        query: { query: "a".repeat(1024 * 1024) },
      }),
    )
    .catch((e: unknown) => e);
  assert.equal(failureOf(oversize).code, "invalid_params");
  assert.match(failureOf(oversize).text, /1 MiB/);
  assert.deepEqual(reads, []);

  const noHost = await listenerWith(vault, undefined, undefined, {
    keyedServices: { context7: true, brave: true, tempo: false },
  });
  const bare = await dialClient(noHost, await enroll(noHost, "u1"));
  const refused = await bare
    .request(
      CLIENT_METHODS.keyedApi,
      encodeClientMessage({
        service: "context7",
        route: "libs.search",
        query: { libraryName: "react" },
      }),
    )
    .catch((e: unknown) => e);
  assert.equal(failureOf(refused).code, "tools_unavailable");
  assert.deepEqual(reads, []);
});

// --- tempo.api and its switch (Task-1608 AC3, AC3b) ------------------------

const TEMPO_LIST = {
  route: "worklogs.list",
  query: { from: "2026-11-01", to: "2026-11-30", offset: "0", limit: "1000" },
};

test("tempo.api: switched off answers tempo_not_offered before any vault read or host call; on, the caller reads only the user's tempo record", async () => {
  const { vault, reads } = keyedVault();
  const hosted: unknown[] = [];
  const keys: string[] = [];
  const tools = fakeTools(() => Promise.resolve({ ok: true }), {
    keyedApi: () => Promise.reject(new Error("keyed.api must not run")),
    tempoApi: async (request, caller) => {
      hosted.push(request);
      const outcome = await caller.key(new AbortController().signal);
      keys.push(outcome.ok ? outcome.credential : "none");
      return {
        ok: true,
        status: 200,
        body: '{"results":[]}',
        retryAfter: null,
      };
    },
  });
  const call = async (
    connection: Awaited<ReturnType<typeof dialClient>>,
    json: object,
  ) =>
    (
      await connection.request(
        CLIENT_METHODS.tempoApi,
        encodeClientMessage(json),
      )
    ).json;

  // Every other keyed switch on, tempo off; then no switches at all.
  const off = await listenerWith(vault, tools, undefined, {
    keyedServices: { context7: true, brave: true, tempo: false },
  });
  const offClient = await dialClient(off, await enroll(off, "u2"));
  assert.deepEqual(await call(offClient, TEMPO_LIST), {
    ok: false,
    code: "tempo_not_offered",
  });
  const none = await listenerWith(vault, tools);
  const noneClient = await dialClient(none, await enroll(none, "u2"));
  assert.deepEqual(await call(noneClient, TEMPO_LIST), {
    ok: false,
    code: "tempo_not_offered",
  });
  assert.deepEqual(reads, [], "the stored tempo record is never read");
  assert.deepEqual(hosted, []);

  const on = await listenerWith(vault, tools, undefined, {
    keyedServices: { context7: false, brave: false, tempo: true },
  });
  const onClient = await dialClient(on, await enroll(on, "u2"));
  const update = {
    route: "worklogs.update",
    id: "424242",
    query: {},
    body: { issueId: 10001, description: "two\nlines" },
  };
  assert.deepEqual(await call(onClient, TEMPO_LIST), {
    ok: true,
    status: 200,
    body: '{"results":[]}',
    retryAfter: null,
  });
  assert.deepEqual((await call(onClient, update)) as object, {
    ok: true,
    status: 200,
    body: '{"results":[]}',
    retryAfter: null,
  });
  assert.deepEqual(hosted, [TEMPO_LIST, update], "reaches the host as sent");
  assert.deepEqual(reads, ["u2 tempo", "u2 tempo"]);
  assert.equal(keys.length, 2);
});

test("tempo.api: a request with a method or path member, a non-string id or query value is invalid_params, an oversize one names 1 MiB; keyed.api refuses service tempo; nothing reads the vault", async () => {
  const { vault, reads } = keyedVault();
  const hosted: unknown[] = [];
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true }), {
      keyedApi: async (request) => {
        hosted.push(request);
        return { ok: true, body: "{}" };
      },
      tempoApi: async (request) => {
        hosted.push(request);
        return { ok: false, code: "failed" };
      },
    }),
    undefined,
    { keyedServices: { context7: true, brave: true, tempo: true } },
  );
  const connection = await dialClient(edge, await enroll(edge, "u1"));
  const refused = (method: string, json: object) =>
    connection
      .request(method, encodeClientMessage(json))
      .then(() => assert.fail("answered"))
      .catch((e: unknown) => failureOf(e));
  for (const json of [
    { ...TEMPO_LIST, method: "DELETE" },
    { ...TEMPO_LIST, path: "/worklogs/1/../accounts" },
    { ...TEMPO_LIST, id: 1 },
    { ...TEMPO_LIST, query: { limit: 1000 } },
    { query: {} },
  ])
    assert.equal(
      (await refused(CLIENT_METHODS.tempoApi, json)).code,
      "invalid_params",
    );
  const oversize = await refused(CLIENT_METHODS.tempoApi, {
    route: "worklogs.create",
    query: {},
    body: { description: "a".repeat(1024 * 1024) },
  });
  assert.equal(oversize.code, "invalid_params");
  assert.match(oversize.text, /1 MiB/);
  assert.equal(
    (
      await refused(CLIENT_METHODS.keyedApi, {
        service: "tempo",
        route: "worklogs.list",
        query: TEMPO_LIST.query,
      })
    ).code,
    "invalid_params",
  );
  assert.deepEqual(reads, []);
  assert.deepEqual(hosted, []);

  const noHost = await listenerWith(vault, undefined, undefined, {
    keyedServices: { context7: false, brave: false, tempo: true },
  });
  const bare = await dialClient(noHost, await enroll(noHost, "u1"));
  const failure = await bare
    .request(CLIENT_METHODS.tempoApi, encodeClientMessage(TEMPO_LIST))
    .catch((e: unknown) => e);
  assert.equal(failureOf(failure).code, "tools_unavailable");
  assert.deepEqual(reads, []);
});

test("tempo.api holds answer ownership until a paused peer hits the drain bound, then the peer is ended", async () => {
  let held = 0;
  let releases = 0;
  const body = JSON.stringify({ blob: "a".repeat(4 * 1024 * 1024 - 20) });
  const edge = await listenerWith(
    stubVault(),
    fakeTools(async () => ({ ok: true }), {
      tempoApi: async (_request, caller) => {
        held++;
        caller.onSettled!(() => {
          held--;
          releases++;
        });
        return { ok: true, status: 200, body, retryAfter: null };
      },
    }),
    undefined,
    { keyedServices: { context7: false, brave: false, tempo: true } },
    500,
  );
  const a = await enroll(edge, "u1");
  const socket = tls.connect({
    host: "127.0.0.1",
    port: edge.clients!.clientPort,
    ca: edge.clients!.caPem,
    key: a.key,
    cert: a.cert,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("secureConnect", resolve);
    socket.once("error", reject);
  });
  const stalled = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "tempo-stalled" },
    protocol: GATEWAY_CLIENT_PROTOCOL,
  });
  open.push({ close: () => stalled.end("test done") });
  await stalled.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  socket.pause();
  const pending = stalled
    .request(CLIENT_METHODS.tempoApi, encodeClientMessage(TEMPO_LIST))
    .catch(() => "ended");
  await waitFor(() => held === 1);
  assert.equal(releases, 0, "the answer owns its slot while it cannot drain");
  await waitFor(() => releases === 1, 10000);
  assert.equal(held, 0);
  socket.resume();
  await waitFor(() => stalled.isEnded);
  assert.equal(await pending, "ended");
});

// --- the githubPersonalTokens switch (Task-1566 M2, V3f, V4) ----------------

/** A classic token's shape, its prefix joined at run time; fake. */
const SWITCH_PAT =
  ["gh", "p_"].join("") + "FAKEPATLISTENERSENTINEL".padEnd(40, "0");
const SWITCH_USER_TOKEN = "FAKE-USER-TOKEN-LISTENER-SENTINEL";

/** A vault answering u1's connection and token record apart. */
function switchVault(): {
  vault: ReturnType<typeof stubVault>;
  reads: string[];
} {
  const vault = stubVault();
  const reads: string[] = [];
  vault.port.integrationGet = (
    userId: string,
    integration?: string,
  ): Promise<IntegrationRecord> => {
    reads.push(`${userId} ${integration}`);
    return Promise.resolve(
      integration === "github-pat"
        ? {
            ok: true,
            credential: encodeGithubPatRecord({
              login: "acme-dev",
              githubUserId: 101,
              tokenKind: githubPatKind(SWITCH_PAT)!,
              token: SWITCH_PAT,
              addedAt: 1_900_000_000_000,
            }),
          }
        : {
            ok: true,
            credential: JSON.stringify({
              kind: "github-oauth",
              login: "acme-dev",
              githubUserId: 101,
              accessToken: SWITCH_USER_TOKEN,
            }),
          },
    );
  };
  return { vault, reads };
}

test.each([true, false])(
  "githubPersonalTokens %s: tools.call and /mcp get the token read exactly when on, for the registry's user",
  async (on) => {
    const { vault, reads } = switchVault();
    const callers: string[] = [];
    const record = async (
      route: string,
      caller: { githubPat?: (signal: AbortSignal) => Promise<unknown> },
    ) => {
      callers.push(`${route} ${caller.githubPat ? "pat" : "none"}`);
      await caller.githubPat?.(new AbortController().signal);
    };
    const tools = fakeTools(() => Promise.resolve({ ok: true }), {
      callForClient: async (_name, _args, caller) => {
        await record("tools", caller);
        return { ok: true, text: "ok" };
      },
    });
    tools.handleMcp = (_req, res, caller) => {
      void record("mcp", caller).then(() => res.end("mcp"));
    };
    const edge = await listenerWith(vault, tools, undefined, {
      githubPersonalTokens: on,
    });
    const identity = await enroll(edge, "u2");
    const connection = await dialClient(edge, identity);
    await connection.request(
      CLIENT_METHODS.toolsCall,
      encodeClientMessage({ name: "stub_read" }),
    );
    const token = edge.clients!.registry.setMcpToken(identity.clientId);
    assert.equal(
      (await mcpRequest(edge, identity, { authorization: `Bearer ${token}` }))
        .text,
      "mcp",
    );
    const word = on ? "pat" : "none";
    assert.deepEqual(callers, [`tools ${word}`, `mcp ${word}`]);
    // Read for the registry's user; never with the switch off.
    assert.deepEqual(reads, on ? ["u2 github-pat", "u2 github-pat"] : []);
  },
);

test.each([true, false])(
  'githubPersonalTokens %s: github.api\'s credential "pat" sends the token only when on',
  async (on) => {
    const fake = await startGithubFake();
    open.push(fake);
    fake.script.repo = (_seen, res) => {
      res.raw.writeHead(200, { "content-type": "application/json" });
      res.raw.end("{}");
    };
    const { vault, reads } = switchVault();
    const logs: string[] = [];
    const edge = await githubApiListener(vault, fake, logs, undefined, {
      githubPersonalTokens: on,
    });
    const connection = await dialClient(edge, await enroll(edge, "u2"));
    const answer = (
      await connection.request(
        CLIENT_METHODS.githubApi,
        encodeClientMessage({
          method: "GET",
          path: "/repos/acme/app",
          credential: "pat",
        }),
      )
    ).json as { login: string };
    assert.equal(answer.login, "acme-dev");
    assert.equal(fake.seen.length, 1);
    assert.equal(fake.seen[0]!.bearer, on ? SWITCH_PAT : SWITCH_USER_TOKEN);
    assert.deepEqual(
      reads,
      on ? ["u2 github-pat", "u2 github"] : ["u2 github"],
    );
    const line = logs.filter((l) => l.startsWith("github.api: "));
    assert.equal(line.length, 1);
    assert.match(line[0]!, new RegExp(`via ${on ? "pat" : "user"}$`));
    for (const text of [...logs, JSON.stringify(answer)]) {
      assert.ok(!text.includes(SWITCH_PAT));
      assert.ok(!text.includes(SWITCH_USER_TOKEN));
    }
  },
);

// --- the slack.userTokens switch (Task-1620, plan v02 AC5) -----------------

test.each([true, false])(
  "slackUserTokens %s: tools.call and /mcp read Slack's credential from exactly one record, never both",
  async (on) => {
    const vault = stubVault();
    const reads: string[] = [];
    vault.port.integrationGet = (
      userId: string,
      integration?: string,
    ): Promise<IntegrationRecord> => {
      reads.push(`${userId} ${integration}`);
      return Promise.resolve({ ok: false, absent: true });
    };
    const read = (caller: {
      credential: (
        integration: "slack" | "atlassian",
        signal: AbortSignal,
      ) => Promise<unknown>;
    }) => caller.credential("slack", new AbortController().signal);
    const tools = fakeTools(() => Promise.resolve({ ok: true }), {
      callForClient: async (_name, _args, caller) => {
        await read(caller);
        return { ok: true, text: "ok" };
      },
    });
    tools.handleMcp = (_req, res, caller) => {
      void read(caller).then(() => res.end("mcp"));
    };
    const edge = await listenerWith(vault, tools, undefined, {
      slackUserTokens: on,
    });
    const identity = await enroll(edge, "u2");
    const connection = await dialClient(edge, identity);
    await connection.request(
      CLIENT_METHODS.toolsCall,
      encodeClientMessage({ name: "stub_read" }),
    );
    const token = edge.clients!.registry.setMcpToken(identity.clientId);
    assert.equal(
      (await mcpRequest(edge, identity, { authorization: `Bearer ${token}` }))
        .text,
      "mcp",
    );
    // Read for the registry's user; no fallback to the other record.
    const record = on ? "slack-token" : "slack";
    assert.deepEqual(reads, [`u2 ${record}`, `u2 ${record}`]);
  },
);

// --- the tool exposure policy (Task-1551 V3, V4, V5, V8) -------------------

const POLICY_LISTING = [
  { ...STUB_LISTING[0]!, name: "stub_read" },
  { ...STUB_LISTING[0]!, name: "stub_write", effect: "write" as const },
];
const GATEWAY_CLIENT_1_12 = {
  ...GATEWAY_CLIENT_PROTOCOL,
  version: "gateway-client/1.12",
};

test("tool exposure: the listener hands the host each user's predicate per channel, and builds no tool answer", async () => {
  const seen: string[] = [];
  const host: Partial<EdgeTools["host"]> = {
    list: (exposed) => POLICY_LISTING.filter((tool) => exposed(tool.name)),
    mcpList: () => POLICY_LISTING,
    clientOnlyNames: () => [],
    // The host's answer whatever the predicate says: refusing is the host's.
    callForClient: (name, _args, caller) => {
      seen.push(`call ${caller.clientId} ${name} ${caller.exposed(name)}`);
      return Promise.resolve({ ok: true, text: "host answer" });
    },
    prepare: (name, _args, caller) => {
      seen.push(`prepare ${caller.clientId} ${name} ${caller.exposed(name)}`);
      return Promise.resolve({ ok: true, site: "s", items: [], warnings: [] });
    },
    apply: (name, _request, caller) => {
      seen.push(`apply ${caller.clientId} ${name} ${caller.exposed(name)}`);
      return Promise.resolve({ ok: true, results: [], effects: "none" });
    },
  };
  const tools = fakeTools(() => Promise.resolve({ ok: true }), host);
  tools.handleMcp = (_req, res, caller) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        read: caller.exposed("stub_read"),
        write: caller.exposed("stub_write"),
      }),
    );
  };
  const gateway = await startGateway({
    stateDir: await mkdtemp(join(DATA_DIR, "client-listener-")),
    upstreams: upstreams.overrides,
    clients: {},
    tools,
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("u1");
  gateway.clients!.registry.addUser("u2");
  const policy = gateway.clients!.toolExposure;
  assert.deepEqual(policy.set("u1", "stub_read", "pandeck", false), {
    ok: true,
  });
  assert.deepEqual(policy.set("u1", "stub_write", "mcp", true), { ok: true });

  const a = await enroll(gateway, "u1");
  const b = await enroll(gateway, "u2");
  const linkA = await dialClient(gateway, a);
  const linkB = await dialClient(gateway, b);
  const request = async (
    link: WorkerConnection,
    method: string,
    json: object,
  ) => (await link.request(method, encodeClientMessage(json))).json;
  assert.deepEqual(await request(linkA, CLIENT_METHODS.toolsList, {}), {
    tools: [POLICY_LISTING[1]],
    localToolsOff: [],
  });
  assert.deepEqual(await request(linkB, CLIENT_METHODS.toolsList, {}), {
    tools: POLICY_LISTING,
    localToolsOff: [],
  });
  for (const link of [linkA, linkB])
    assert.deepEqual(
      await request(link, CLIENT_METHODS.toolsCall, { name: "stub_read" }),
      { ok: true, text: "host answer" },
    );
  await request(linkA, CLIENT_METHODS.toolsPrepare, { name: "stub_read" });
  await request(linkA, CLIENT_METHODS.toolsApply, {
    name: "stub_read",
    site: "s",
    items: [],
  });
  assert.deepEqual(seen, [
    `call ${a.clientId} stub_read false`,
    `call ${b.clientId} stub_read true`,
    `prepare ${a.clientId} stub_read false`,
    `apply ${a.clientId} stub_read false`,
  ]);

  // `/mcp` gets the same user's `mcp` channel: A turned the write on there,
  // B has the default (a write not grandfathered is off).
  const mcp = async (identity: Identity) => {
    const token = gateway.clients!.registry.setMcpToken(identity.clientId);
    return JSON.parse(
      (
        await mcpRequest(gateway, identity, {
          authorization: `Bearer ${token}`,
        })
      ).text,
    ) as unknown;
  };
  assert.deepEqual(await mcp(a), { read: true, write: true });
  assert.deepEqual(await mcp(b), { read: true, write: false });
});

test("Task-1551 D2: jira.api is no tool, so it has no row and still answers with every agent tool off on both channels", async () => {
  const listing = [
    ...POLICY_LISTING,
    { ...STUB_LISTING[0]!, name: "jira_get_issue" },
  ];
  const callers: object[] = [];
  const host: Partial<EdgeTools["host"]> = {
    list: (exposed) => listing.filter((tool) => exposed(tool.name)),
    mcpList: () => listing,
    clientOnlyNames: () => [],
    jiraApi: (_request, caller) => {
      callers.push(caller);
      return Promise.resolve({ ok: true, body: '{"accountId":"user"}' });
    },
  };
  const gateway = await startGateway({
    stateDir: await mkdtemp(join(DATA_DIR, "client-listener-")),
    upstreams: upstreams.overrides,
    clients: {},
    tools: fakeTools(() => Promise.resolve({ ok: true }), host),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("u1");
  const policy = gateway.clients!.toolExposure;
  for (const name of ["jira.api", "jira_api"])
    for (const channel of ["pandeck", "mcp"] as const)
      assert.deepEqual(policy.set("u1", name, channel, false), {
        ok: false,
        code: "unknown_tool",
      });
  const names = policy.rows("u1").map((row) => row.name);
  assert.ok(names.includes("jira_get_issue"));
  assert.ok(!names.some((name) => /^jira[._]api$/.test(name)));
  for (const row of policy.rows("u1"))
    for (const channel of ["pandeck", "mcp"] as const)
      if (row[channel].available)
        assert.deepEqual(policy.set("u1", row.name, channel, false), {
          ok: true,
        });

  const link = await dialClient(gateway, await enroll(gateway, "u1"));
  const listed = (
    await link.request(CLIENT_METHODS.toolsList, encodeClientMessage({}))
  ).json as { tools: unknown[] };
  assert.deepEqual(listed.tools, []);
  assert.deepEqual(
    (
      await link.request(
        CLIENT_METHODS.jiraApi,
        encodeClientMessage({
          site: "a.atlassian.net",
          method: "GET",
          path: "/rest/api/3/myself",
        }),
      )
    ).json,
    { ok: true, body: '{"accountId":"user"}' },
  );
  // The host gets no policy predicate for it, so nothing can refuse it.
  assert.equal(callers.length, 1);
  assert.equal("exposed" in callers[0]!, false);
});

test("Task-1551 D2: keyed.api and tempo.api (Context7, Brave Search, Tempo) are no tools, so they have no row and still answer with every agent tool off on both channels", async () => {
  const { vault } = keyedVault();
  const listing = [
    ...POLICY_LISTING,
    { ...STUB_LISTING[0]!, name: "jira_get_issue" },
  ];
  const callers: object[] = [];
  const host: Partial<EdgeTools["host"]> = {
    list: (exposed) => listing.filter((tool) => exposed(tool.name)),
    mcpList: () => listing,
    clientOnlyNames: () => [],
    keyedApi: (_request, caller) => {
      callers.push(caller);
      return Promise.resolve({ ok: true, body: '{"results":[]}' });
    },
    tempoApi: (_request, caller) => {
      callers.push(caller);
      return Promise.resolve({
        ok: true,
        status: 200,
        body: '{"results":[]}',
        retryAfter: null,
      });
    },
  };
  const edge = await listenerWith(
    vault,
    fakeTools(() => Promise.resolve({ ok: true }), host),
    undefined,
    { keyedServices: { context7: true, brave: true, tempo: true } },
  );
  const policy = edge.clients!.toolExposure;
  for (const name of ["keyed.api", "keyed_api", "tempo.api", "tempo_api"])
    for (const channel of ["pandeck", "mcp"] as const)
      assert.deepEqual(policy.set("u2", name, channel, false), {
        ok: false,
        code: "unknown_tool",
      });
  const names = policy.rows("u2").map((row) => row.name);
  assert.ok(names.includes("jira_get_issue"));
  assert.ok(!names.some((name) => /^(keyed|tempo)[._]api$/.test(name)));
  for (const row of policy.rows("u2"))
    for (const channel of ["pandeck", "mcp"] as const)
      if (row[channel].available)
        assert.deepEqual(policy.set("u2", row.name, channel, false), {
          ok: true,
        });

  const link = await dialClient(edge, await enroll(edge, "u2"));
  const listed = (
    await link.request(CLIENT_METHODS.toolsList, encodeClientMessage({}))
  ).json as { tools: unknown[] };
  assert.deepEqual(listed.tools, []);
  for (const service of ["context7", "brave"])
    assert.deepEqual(
      (
        await link.request(
          CLIENT_METHODS.keyedApi,
          encodeClientMessage({ service, route: "r", query: {} }),
        )
      ).json,
      { ok: true, body: '{"results":[]}' },
    );
  assert.deepEqual(
    (
      await link.request(
        CLIENT_METHODS.tempoApi,
        encodeClientMessage(TEMPO_LIST),
      )
    ).json,
    { ok: true, status: 200, body: '{"results":[]}', retryAfter: null },
  );
  // Their callers carry no policy predicate, so nothing can refuse them.
  assert.equal(callers.length, 3);
  for (const caller of callers) assert.equal("exposed" in caller, false);
});

test("tool exposure: localToolsOff and tools.changed reach only a 1.13 connection of that user; the handshake's version is logged", async () => {
  const lines: string[] = [];
  const gateway = await startGateway({
    stateDir: await mkdtemp(join(DATA_DIR, "client-listener-")),
    upstreams: upstreams.overrides,
    log: (line) => lines.push(line),
    clients: {},
    tools: fakeTools(() => Promise.resolve({ ok: true })),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("u1");
  gateway.clients!.registry.addUser("u2");
  const clients = gateway.clients!;
  clients.toolExposure.set("u1", "github_mutate_issue", "pandeck", false);
  clients.toolExposure.set("u1", "github_get_ref_checks", "pandeck", false);

  const links = new Map<string, { link: WorkerConnection; pushes: string[] }>();
  const ids = new Map<string, string>();
  for (const [name, userId, protocol] of [
    ["a112", "u1", GATEWAY_CLIENT_1_12],
    ["a113", "u1", GATEWAY_CLIENT_PROTOCOL],
    ["b112", "u2", GATEWAY_CLIENT_1_12],
    ["b113", "u2", GATEWAY_CLIENT_PROTOCOL],
  ] as const) {
    const identity = await enroll(gateway, userId);
    ids.set(name, identity.clientId);
    const pushes: string[] = [];
    const link = await dialClient(
      gateway,
      identity,
      pushes,
      undefined,
      protocol,
    );
    await link.request(CLIENT_METHODS.hello, encodeClientMessage({}));
    links.set(name, { link, pushes });
  }
  const list = async (name: string) =>
    (
      await links
        .get(name)!
        .link.request(CLIENT_METHODS.toolsList, encodeClientMessage({}))
    ).json;
  assert.deepEqual(await list("a113"), {
    tools: [],
    localToolsOff: ["github_get_ref_checks", "github_mutate_issue"],
  });
  assert.deepEqual(await list("a112"), { tools: [] });
  assert.deepEqual(await list("b113"), { tools: [], localToolsOff: [] });
  assert.deepEqual(await list("b112"), { tools: [] });

  clients.toolsChanged("u1");
  // A request after the push: its answer follows the push on the socket.
  for (const { link } of links.values())
    await link.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  const changed = (name: string) =>
    links
      .get(name)!
      .pushes.filter((method) => method === CLIENT_METHODS.toolsChanged);
  assert.deepEqual(changed("a113"), ["tools.changed"]);
  assert.deepEqual(changed("a112"), []);
  assert.deepEqual(changed("b113"), []);
  assert.deepEqual(changed("b112"), []);

  clients.toolsChanged("u2");
  for (const { link } of links.values())
    await link.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  assert.deepEqual(changed("a113"), ["tools.changed"]);
  assert.deepEqual(changed("b113"), ["tools.changed"]);
  assert.deepEqual(changed("b112"), []);

  for (const name of ["a112", "b112"])
    assert.ok(
      lines.includes(`client ${ids.get(name)} speaks gateway-client/1.12`),
    );
  for (const name of ["a113", "b113"])
    assert.ok(
      lines.includes(
        `client ${ids.get(name)} speaks ${GATEWAY_CLIENT_PROTOCOL.version}`,
      ),
    );
  assert.ok(!lines.some((line) => line.includes("tools.changed: failed")));
});

test("tool exposure: a github.api tagged with a tool turned off is github_tool_off before the vault; untagged 1.12 calls go out as before", async () => {
  const fake = await startGithubFake();
  open.push(fake);
  fake.script.repo = (_seen, res) => {
    res.raw.writeHead(200, { etag: '"fake-etag"' });
    res.raw.end('{"full_name":"fake-owner/fake-repo"}');
  };
  const vault = stubVault();
  vault.getAnswer = {
    ok: true,
    credential: JSON.stringify({
      kind: "github-oauth",
      login: "fake-login",
      accessToken: GITHUB_API_TOKEN,
    }),
  };
  const logs: string[] = [];
  const edge = await githubApiListener(vault, fake, logs);
  edge.clients!.toolExposure.set(
    "u1",
    "github_get_ref_checks",
    "pandeck",
    false,
  );
  const identity = await enroll(edge, "u1");
  const link111 = await dialClient(edge, identity);
  const link110 = await dialClient(
    edge,
    identity,
    undefined,
    undefined,
    GATEWAY_CLIENT_1_12,
  );
  const repoGet = { method: "GET", path: "/repos/fake-owner/fake-repo" };
  await assert.rejects(
    link111.request(
      CLIENT_METHODS.githubApi,
      encodeClientMessage({ ...repoGet, tool: "github_get_ref_checks" }),
    ),
    (err: unknown) =>
      err instanceof WorkerRequestError &&
      err.code === "github_tool_off" &&
      err.message ===
        "This tool is turned off for Pandeck on the gateway page.",
  );
  assert.deepEqual(vault.calls, []);
  assert.equal(fake.seen.length, 0);
  assert.ok(
    logs.some((line) =>
      /^github\.api: repo\.get github_tool_off \d+ms via none$/.test(line),
    ),
  );
  // The configuration-not-a-boundary gap: an untagged call is not refused.
  for (const link of [link110, link111])
    assert.equal(
      (
        (
          await link.request(
            CLIENT_METHODS.githubApi,
            encodeClientMessage(repoGet),
          )
        ).json as { status: number }
      ).status,
      200,
    );
  assert.equal(fake.seen.length, 2);
});

// --- settings profiles (Task-1652 PR1 AC3-AC10, AC18) -----------------------

const SETTINGS_MARKER = "settings-value-marker-5e1a";
const GATEWAY_CLIENT_1_18 = {
  ...GATEWAY_CLIENT_PROTOCOL,
  version: "gateway-client/1.18",
};

interface SettingsLink {
  link: WorkerConnection;
  payloads: { method: string; json: unknown }[];
}

async function settingsLink(
  gateway: Edge,
  userId: string,
  protocol = GATEWAY_CLIENT_PROTOCOL,
): Promise<SettingsLink> {
  const payloads: { method: string; json: unknown }[] = [];
  const link = await dialClient(
    gateway,
    await enroll(gateway, userId),
    undefined,
    payloads,
    protocol,
  );
  // Answered only once the edge holds the connection and its version.
  await link.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  return { link, payloads };
}

const settingsFrames = ({ payloads }: SettingsLink) =>
  payloads
    .filter(({ method }) => method === CLIENT_METHODS.settingsEvents)
    .map(({ json }) => json);

/** A request after a push: its answer follows the push on the socket. */
async function flushPushes(links: SettingsLink[]): Promise<void> {
  for (const { link } of links)
    await link.request(CLIENT_METHODS.hello, encodeClientMessage({}));
}

async function settingsRequest(
  link: WorkerConnection,
  method: string,
  body: object,
): Promise<unknown> {
  return (await link.request(method, encodeClientMessage(body))).json;
}

async function settingsRefusal(
  link: WorkerConnection,
  method: string,
  body: object,
): Promise<{ code: string; message: string }> {
  try {
    await link.request(method, encodeClientMessage(body));
  } catch (err) {
    assert.ok(err instanceof WorkerRequestError);
    return { code: err.code, message: err.message };
  }
  assert.fail("the request was answered");
}

test("settings: pushes carry exactly the touched events to every 1.19 connection of the writer's user, and to nobody else", async () => {
  const lines: string[] = [];
  const gateway = await gatewayWithClients(undefined, lines);
  const writer = await settingsLink(gateway, "u1");
  const peer = await settingsLink(gateway, "u1");
  const older = await settingsLink(gateway, "u1", GATEWAY_CLIENT_1_18);
  const other = await settingsLink(gateway, "u2");
  const all = [writer, peer, older, other];

  const empty = decodeSettingsSubscribeAnswer(
    { json: await settingsRequest(writer.link, "settings.subscribe", {}) },
    false,
  );
  assert.deepEqual(empty.events, []);
  assert.equal(empty.seq, 0);
  assert.deepEqual(
    await settingsRefusal(writer.link, "settings.write", {
      events: [{ kind: "upsert", id: "ui.theme", value: SETTINGS_MARKER }],
    }),
    {
      code: "not_initialized",
      message: "The settings profile is not initialized yet.",
    },
  );

  const initialized = await settingsRequest(writer.link, "settings.write", {
    events: [
      { kind: "upsert", id: "ui.theme", value: `dark-${SETTINGS_MARKER}` },
      { kind: "upsert", id: "memory.enabled", value: true },
    ],
    mode: "initialize",
  });
  // No collection on a write: only the touched ids' revisions.
  assert.deepEqual(initialized, {
    revisions: [
      { id: "@profile", revision: 1 },
      { id: "ui.theme", revision: 1 },
      { id: "memory.enabled", revision: 1 },
    ],
  });
  await flushPushes(all);
  const first = {
    namespace: empty.namespace,
    seq: 1,
    events: [
      {
        kind: "upsert",
        id: "@profile",
        revision: 1,
        value: { initialized: true },
      },
      {
        kind: "upsert",
        id: "ui.theme",
        revision: 1,
        value: `dark-${SETTINGS_MARKER}`,
      },
      { kind: "upsert", id: "memory.enabled", revision: 1, value: true },
    ],
  };
  assert.deepEqual(settingsFrames(writer), [first]);
  assert.deepEqual(settingsFrames(peer), [first]);
  assert.deepEqual(settingsFrames(older), []);
  assert.deepEqual(settingsFrames(other), []);
  assert.deepEqual(
    decodeSettingsEventsFrame({ json: settingsFrames(peer)[0] }),
    first,
  );

  // An equal value touches nothing, answers no revision and pushes nothing.
  assert.deepEqual(
    await settingsRequest(writer.link, "settings.write", {
      events: [{ kind: "upsert", id: "memory.enabled", value: true }],
    }),
    { revisions: [] },
  );
  assert.equal(
    (
      await settingsRefusal(writer.link, "settings.write", {
        events: [],
        mode: "initialize",
      })
    ).code,
    "already_initialized",
  );
  // A push carries only the touched id, with the next seq.
  assert.deepEqual(
    await settingsRequest(peer.link, "settings.write", {
      events: [
        { kind: "delete", id: "memory.enabled" },
        { kind: "upsert", id: "ui.theme", value: `dark-${SETTINGS_MARKER}` },
      ],
    }),
    { revisions: [{ id: "memory.enabled", revision: 2 }] },
  );
  await flushPushes(all);
  const second = {
    namespace: empty.namespace,
    seq: 2,
    events: [{ kind: "delete", id: "memory.enabled", revision: 2 }],
  };
  assert.deepEqual(settingsFrames(writer), [first, second]);
  assert.deepEqual(settingsFrames(peer), [first, second]);
  assert.deepEqual(settingsFrames(older), []);
  assert.deepEqual(settingsFrames(other), []);

  // u2 writes: only u2's 1.19 connection hears, with u2's own seq.
  await settingsRequest(other.link, "settings.write", {
    events: [],
    mode: "initialize",
  });
  await flushPushes(all);
  assert.equal(settingsFrames(writer).length, 2);
  assert.deepEqual(
    (settingsFrames(other) as { seq: number }[]).map(({ seq }) => seq),
    [1],
  );
  assert.ok(!lines.some((line) => line.includes("settings.events: failed")));
  for (const line of lines) assert.ok(!line.includes(SETTINGS_MARKER), line);
});

test("settings: a box decodes the store's mode answers at their real bounds (Task-1652 PR3 AC7)", async () => {
  const gateway = await gatewayWithClients();
  const writer = await settingsLink(gateway, "u1");
  const paths = Array.from({ length: 512 }, (_, i) => `seed.leaf${i}`);
  const write = async (
    upserts: { id: string; value: unknown }[],
    mode: "initialize" | "replace",
  ) =>
    decodeSettingsWriteAnswer(
      await writer.link.request(
        CLIENT_METHODS.settingsWrite,
        encodeSettingsWriteRequest(upserts, mode),
      ),
    );

  // Initialize with 512 events: 513 revisions, `@profile` included.
  const initialized = await write(
    paths.map((id, i) => ({ id, value: i })),
    "initialize",
  );
  assert.equal(initialized.revisions.length, 513);
  assert.deepEqual(initialized.revisions[0], { id: "@profile", revision: 1 });

  // 512 paths replaced by one other: 512 deletes and one upsert, 513 ids.
  const replaced = await write([{ id: "other.leaf", value: 1 }], "replace");
  assert.equal(replaced.revisions.length, 513);
  assert.deepEqual(
    new Set(replaced.revisions.map(({ id }) => id)),
    new Set(["other.leaf", ...paths]),
  );
  assert.ok(replaced.revisions.every(({ revision }) => revision === 2));
  const snapshot = (await settingsRequest(
    writer.link,
    CLIENT_METHODS.settingsSubscribe,
    {},
  )) as { events: { id: string }[] };
  assert.deepEqual(snapshot.events.map(({ id }) => id).sort(), [
    "@profile",
    "other.leaf",
  ]);
});

test("settings: subscribe answers a snapshot or a digest with the namespace and seq; items answers the ids that exist", async () => {
  const gateway = await gatewayWithClients();
  const a = await settingsLink(gateway, "u1");
  const b = await settingsLink(gateway, "u2");
  await settingsRequest(a.link, "settings.write", {
    events: [{ kind: "upsert", id: "ui.theme", value: "dark" }],
    mode: "initialize",
  });
  await settingsRequest(a.link, "settings.write", {
    events: [{ kind: "upsert", id: "models.default", value: { id: "m" } }],
  });
  const snapshotJson = await settingsRequest(a.link, "settings.subscribe", {});
  assert.deepEqual(Object.keys(snapshotJson as object).sort(), [
    "events",
    "namespace",
    "seq",
  ]);
  const snapshot = decodeSettingsSubscribeAnswer({ json: snapshotJson }, false);
  assert.equal(snapshot.seq, 2);
  assert.deepEqual(snapshot.events, [
    {
      kind: "upsert",
      id: "@profile",
      revision: 1,
      value: { initialized: true },
    },
    { kind: "upsert", id: "ui.theme", revision: 1, value: "dark" },
    { kind: "upsert", id: "models.default", revision: 2, value: { id: "m" } },
  ]);
  const digest = decodeSettingsSubscribeAnswer(
    {
      json: await settingsRequest(a.link, "settings.subscribe", {
        digest: true,
      }),
    },
    true,
  );
  assert.deepEqual(digest, {
    namespace: snapshot.namespace,
    seq: 2,
    entries: [
      { id: "@profile", revision: 1 },
      { id: "ui.theme", revision: 1 },
      { id: "models.default", revision: 2 },
    ],
  });
  const itemsJson = await settingsRequest(a.link, "settings.items", {
    ids: ["models.default", "no.such", "@profile"],
  });
  assert.deepEqual(Object.keys(itemsJson as object).sort(), [
    "events",
    "namespace",
  ]);
  assert.deepEqual(decodeSettingsItemsAnswer({ json: itemsJson }), {
    namespace: snapshot.namespace,
    events: [snapshot.events[2], snapshot.events[0]],
  });
  // Another user: the same namespace, none of u1's ids, its own seq.
  assert.deepEqual(
    decodeSettingsSubscribeAnswer(
      { json: await settingsRequest(b.link, "settings.subscribe", {}) },
      false,
    ),
    { namespace: snapshot.namespace, seq: 0, events: [] },
  );
  assert.deepEqual(
    await settingsRequest(b.link, "settings.items", {
      ids: ["ui.theme", "@profile"],
    }),
    { namespace: snapshot.namespace, events: [] },
  );
  // The payload's user is never read: an extra key is refused.
  assert.equal(
    (
      await settingsRefusal(b.link, "settings.items", {
        ids: ["ui.theme"],
        userId: "u1",
      })
    ).code,
    "invalid_params",
  );
});

test.each([
  ["empty", [] as { kind: string; id: string; value: unknown }[]],
  [
    "with entries",
    [
      { kind: "upsert", id: "ui.theme", value: "dark" },
      { kind: "upsert", id: "tools.google", value: { enabled: true } },
    ],
  ],
])(
  "settings: a peer subscribed while uninitialized learns of an %s initialize without reconnecting",
  async (_name, entries) => {
    const gateway = await gatewayWithClients();
    const a = await settingsLink(gateway, "u1");
    const b = await settingsLink(gateway, "u1");
    for (const { link } of [a, b])
      assert.deepEqual(
        (
          (await settingsRequest(link, "settings.subscribe", {})) as {
            events: unknown[];
          }
        ).events,
        [],
      );
    await settingsRequest(a.link, "settings.write", {
      events: entries,
      mode: "initialize",
    });
    await flushPushes([a, b]);
    const frames = settingsFrames(b) as { seq: number; events: unknown[] }[];
    assert.equal(frames.length, 1);
    assert.equal(frames[0]!.seq, 1);
    assert.deepEqual(frames[0]!.events, [
      {
        kind: "upsert",
        id: "@profile",
        revision: 1,
        value: { initialized: true },
      },
      ...entries.map((entry) => ({ ...entry, revision: 1 })),
    ]);
  },
);

test("settings: an unreadable store answers settings_unavailable to every method and stays untouched; a failed write is STATE_WRITE_FAILED and pushes nothing; bounds refuse", async () => {
  const lines: string[] = [];
  const stateDir = await mkdtemp(join(DATA_DIR, "client-listener-"));
  const corrupt = JSON.stringify({
    v: 1,
    storeId: "0123456789abcdef0123456789abcdef",
    users: [
      {
        userId: "u1",
        profile: "default",
        revision: 1,
        entries: [{ id: "bad path", revision: 1, value: SETTINGS_MARKER }],
      },
    ],
  });
  await writeFile(join(stateDir, "settingsProfiles.json"), corrupt);
  const broken = await startGateway({
    stateDir,
    upstreams: upstreams.overrides,
    log: (line) => lines.push(line),
    clients: {},
  });
  open.push(broken);
  broken.clients!.registry.addUser("u1");
  const a = await settingsLink(broken, "u1");
  for (const [method, body] of [
    ["settings.subscribe", {}],
    ["settings.subscribe", { digest: true }],
    ["settings.items", { ids: ["ui.theme"] }],
    ["settings.write", { events: [], mode: "initialize" }],
    ["settings.write", { events: [], mode: "replace" }],
  ] as const)
    assert.deepEqual(await settingsRefusal(a.link, method, body), {
      code: "settings_unavailable",
      message: "The gateway cannot read its settings profiles.",
    });
  assert.equal(
    await readFile(join(stateDir, "settingsProfiles.json"), "utf8"),
    corrupt,
  );
  assert.equal(
    lines.filter((line) => line.startsWith("settingsProfiles.json")).length,
    1,
  );

  const gateway = await gatewayWithClients(undefined, lines);
  const writer = await settingsLink(gateway, "u1");
  const peer = await settingsLink(gateway, "u1");
  await settingsRequest(writer.link, "settings.write", {
    events: [],
    mode: "initialize",
  });
  const big = "x".repeat(64 * 1024 - 1);
  assert.equal(
    (
      await settingsRefusal(writer.link, "settings.write", {
        events: [{ kind: "upsert", id: "ui.theme", value: big }],
      })
    ).code,
    "settings_too_large",
  );
  assert.equal(
    (
      await settingsRefusal(writer.link, "settings.write", {
        events: [
          {
            kind: "upsert",
            id: "@profile",
            value: { initialized: true },
          },
        ],
      })
    ).code,
    "invalid_params",
  );
  // The private writer's temp path, taken by a directory.
  const dir = stateDirs.get(gateway)!;
  await mkdir(join(dir, "settingsProfiles.json.tmp"));
  assert.deepEqual(
    await settingsRefusal(writer.link, "settings.write", {
      events: [{ kind: "upsert", id: "ui.theme", value: SETTINGS_MARKER }],
    }),
    {
      code: "state_write_failed",
      message: "The gateway could not write settingsProfiles.json.",
    },
  );
  await flushPushes([writer, peer]);
  // Only the initialize's frame: no push for the refusals or the failure.
  assert.equal(settingsFrames(writer).length, 1);
  assert.equal(settingsFrames(peer).length, 1);
  assert.equal(
    (
      decodeSettingsSubscribeAnswer(
        {
          json: await settingsRequest(peer.link, "settings.subscribe", {}),
        },
        false,
      ).events as unknown[]
    ).length,
    1,
  );
  for (const line of lines) assert.ok(!line.includes(SETTINGS_MARKER), line);
});

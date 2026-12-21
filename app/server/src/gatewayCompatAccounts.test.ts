/**
 * Task-1610 V3, V5, V7 and V1c's client path, end to end: a client-mode
 * Pandeck (`gatewayClientLink.ts`) through an enrolled relay to the gateway
 * edge, whose vault holds an OpenAI-compatible account's key, and on to a
 * fake compatible endpoint on loopback. Temp `HOME`, fake keys only.
 *
 * Task-1617 V-S3: the gateway page's adapter (`webAccounts`) over the same
 * edge reaches that client the same way: one `accounts.changed` per save or
 * removal, with the endpoint and never the key.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, test, vi } from "vitest";
import type { VaultPort } from "./gateway/vaultPort.ts";
import type { Payload } from "./workerProtocol/codec.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-compat-home-"));
process.env.HOME = home;

const profiles = await import("./credentialProfiles.ts");
const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const { startGateway } = await import("./gateway/gateway.ts");
const { enrollRelay, startRelay } = await import("./relay/relay.ts");
const { DATA_DIR } = await import("./config.ts");
const { WorkerConnection, WorkerRequestError } =
  await import("./workerProtocol/connection.ts");
const { dialUnixSocket, socketEndpoint } =
  await import("./workerProtocol/unixSocketTransport.ts");
const { CLIENT_METHODS, GATEWAY_CLIENT_PROTOCOL, encodeClientMessage } =
  await import("./gateway/clientMethods.ts");
const { encodeControlDone } = await import("./gateway/controlMethods.ts");
const { GATEWAY_REFUSAL_MARKER } = await import("./gateway/refusals.ts");
const remoteCompat = await import("./remoteCompatAccounts.ts");
const { deleteRemoteAccount } = await import("./remoteLogins.ts");
const { openAiCompatibleEndpointPath, readOpenAiCompatibleEndpoint } =
  await import("./openAiCompatibleAccounts.ts");
const { compatProviderFeed } = await import("./piSdk/compatProviderFeed.ts");
const { OneShotError, runOneShot } = await import("./harnesses/oneShot.ts");
const { runFailureFacts } = await import("./providerErrors.ts");
const { errorText } = await import("./errors.ts");
const { startFakeCompatEndpoint } = await import("./test/gatewayFixtures.ts");
const { webAccounts } = await import("./gatewayEdge.ts");
type CompatSeen = import("./test/gatewayFixtures.ts").CompatSeen;

const SENTINEL = "sk-SENTINEL-1610-aaaaaaaaaaaaaaaa";
const SENTINEL_2 = "sk-SENTINEL-1610-bbbbbbbbbbbbbbbb";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** How the fake endpoint answers next; `ok` is its normal behaviour. */
type Mode =
  | "ok"
  | "chat-401-gzip"
  | "chat-429-echo"
  | "chat-400-echo"
  | "models-401-echo";

function failingEndpoint(basePath = "/v1") {
  const state = { mode: "ok" as Mode };
  const respond = (seen: CompatSeen) => {
    const key = seen.authorization?.replace(/^Bearer /, "") ?? "";
    const chat = seen.method === "POST";
    switch (state.mode) {
      case "chat-401-gzip":
        return chat
          ? {
              status: 401,
              headers: {
                "content-type": "application/json",
                "content-encoding": "gzip",
              },
              body: gzipSync(
                JSON.stringify({
                  error: {
                    message: `Incorrect API key provided: ${key}`,
                    type: "invalid_request_error",
                    code: "invalid_api_key",
                  },
                }),
              ),
            }
          : undefined;
      case "chat-429-echo":
        return chat
          ? {
              status: 429,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                error: {
                  message: `Rate limit reached for key ${key}`,
                  type: "rate_limit_error",
                  code: "rate_limit_exceeded",
                },
              }),
            }
          : undefined;
      case "chat-400-echo":
        return chat
          ? {
              status: 400,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                error: { message: `bad request for ${key}` },
              }),
            }
          : undefined;
      case "models-401-echo":
        return chat
          ? undefined
          : {
              status: 401,
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                error: { message: `no such key ${key}` },
              }),
            };
      default:
        return undefined;
    }
  };
  return { state, respond, basePath };
}

/** Every file under `dir` whose bytes contain `needle`. */
function filesHolding(dir: string, needle: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (path: string): void => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      const stat = statSync(child);
      if (stat.isDirectory()) walk(child);
      else if (readFileSync(child).includes(needle)) found.push(child);
    }
  };
  walk(dir);
  return found;
}

function relayRequest(
  port: number,
  method: string,
  path: string,
  token: string,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "accept-encoding": "gzip",
        },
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
    request.end(
      method === "POST" ? '{"model":"fixture","messages":[]}' : undefined,
    );
  });
}

/** A held vault call, by method and integration. */
interface VaultHold {
  method: "integrationGet" | "integrationPut";
  arrived: Promise<void>;
  release(): void;
}

function holdingVault() {
  let pending:
    | { method: VaultHold["method"]; arrive: () => void; gate: Promise<void> }
    | undefined;
  const wrap = (vault: VaultPort): VaultPort => {
    const held =
      <A extends unknown[], R>(
        method: VaultHold["method"],
        call: (...args: A) => Promise<R>,
      ) =>
      async (...args: A): Promise<R> => {
        if (pending?.method === method && args[1] === "openai-compatible") {
          const { arrive, gate } = pending;
          pending = undefined;
          arrive();
          await gate;
        }
        return call(...args);
      };
    return Object.assign(Object.create(vault) as VaultPort, {
      integrationGet: held("integrationGet", vault.integrationGet.bind(vault)),
      integrationPut: held("integrationPut", vault.integrationPut.bind(vault)),
    });
  };
  return {
    wrap,
    hold(method: VaultHold["method"]): VaultHold {
      let arrive!: () => void;
      let release!: () => void;
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      pending = { method, arrive, gate };
      return { method, arrived, release };
    },
  };
}

async function startClientMode(options: {
  /** A restart keeps the edge's ports: the relay's enrollment names them. */
  ports?: { modelPort: number; clientPort: number; enrollPort: number };
  stateDir?: string;
  relayDir?: string;
  vault?: ReturnType<typeof holdingVault>;
  enroll?: boolean;
}) {
  const lines: string[] = [];
  mkdirSync(DATA_DIR, { recursive: true });
  const stateDir = options.stateDir ?? mkdtempSync(join(DATA_DIR, "edge-"));
  const gateway = await startGateway({
    stateDir,
    upstreams: {},
    log: (line) => lines.push(line),
    clients: { ...options.ports },
    ...(options.vault ? { wrapVault: options.vault.wrap } : {}),
  });
  const edge = gateway.clients!;
  const relayDir = options.relayDir ?? mkdtempSync(join(tmpdir(), "relay-"));
  if (options.enroll !== false) {
    edge.registry.addUser("thasso");
    await enrollRelay({
      stateDir: relayDir,
      host: "127.0.0.1",
      enrollPort: edge.enrollPort,
      caPem: edge.caPem,
      code: edge.registry.createCode("thasso", "devbox"),
    });
  }
  const relay = await startRelay({
    stateDir: relayDir,
    port: 0,
    socketPath: join(relayDir, "relay.sock"),
    log: () => {},
  });
  const linkLines: string[] = [];
  const link = startGatewayClientLink({
    socketPath: relay.socketPath,
    relayPort: relay.port,
    log: (line) => linkLines.push(line),
  });
  assert.equal(await link.ready, true);
  return { gateway, edge, relay, link, lines, linkLines, stateDir, relayDir };
}

/** A raw client connection on the relay's socket, speaking `version`. */
async function rawClient(socketPath: string, version: string) {
  const pushes: unknown[] = [];
  const connection = new WorkerConnection(await dialUnixSocket(socketPath), {
    handshake: { role: "worker", workerId: "raw-client" },
    protocol: { ...GATEWAY_CLIENT_PROTOCOL, version },
    handlers: {
      [CLIENT_METHODS.accountsChanged]: (payload: Payload) => {
        pushes.push(payload.json);
        return Promise.resolve(encodeControlDone());
      },
      [CLIENT_METHODS.loginEvent]: () => Promise.resolve(encodeControlDone()),
    },
  });
  await connection.request(CLIENT_METHODS.hello, encodeClientMessage({}));
  const list = async (): Promise<Array<{ id: string; provider: string }>> =>
    (
      (
        await connection.request(
          CLIENT_METHODS.listAccounts,
          encodeClientMessage({}),
        )
      ).json as { accounts: Array<{ id: string; provider: string }> }
    ).accounts;
  return { connection, pushes, list, close: () => connection.end("test done") };
}

interface Verdict {
  status: number | undefined;
  kind: string;
  loginDeath: boolean;
  needsLogin: boolean;
  marker: boolean;
}

function verdictOf({
  message,
  info,
}: Awaited<ReturnType<typeof oneShotError>>): Verdict {
  const facts = runFailureFacts(info);
  return {
    status: info.statusCode,
    kind: info.kind,
    loginDeath: facts.loginDeath === true,
    needsLogin: facts.gatewayNeedsLogin === true,
    marker: message.includes(GATEWAY_REFUSAL_MARKER),
  };
}

async function oneShotError(profileId: string) {
  try {
    await runOneShot({
      model: { provider: profileId, modelId: "fixture" },
      credentialProfileId: profileId,
      thinkingLevel: "off",
      systemPrompt: "Fixture",
      prompt: "Fixture prompt",
      timeoutMs: 30_000,
      timeoutMessage: "The fixture timed out.",
    });
  } catch (err) {
    assert.ok(err instanceof OneShotError, errorText(err));
    assert.ok(
      err.providerError,
      "the one-shot should retain its provider classification",
    );
    return { message: err.message, info: err.providerError };
  }
  assert.fail("the one-shot should have failed");
}

/** The same failing answers, sent straight to pi without the gateway. */
const direct = new Map<Mode, Verdict>();

test("V1c baseline: the direct path's verdicts for a 401 (gzip) and a 429 echoing the key", async () => {
  const fake = failingEndpoint();
  const endpoint = await startFakeCompatEndpoint(["fixture"], "direct answer", {
    respond: fake.respond,
  });
  open.push(endpoint);
  const profile = profiles.createCredentialProfile({
    provider: "openai-compatible",
    name: "Direct",
  });
  try {
    profiles.patchOpenAiCompatibleEndpoint(profile.id, {
      baseUrl: endpoint.baseUrl,
      apiKey: SENTINEL,
    });
    assert.equal(
      (await profiles.testOpenAiCompatibleProfile(profile.id)).status.ok,
      true,
    );
    for (const mode of ["chat-401-gzip", "chat-429-echo"] as const) {
      fake.state.mode = mode;
      const verdict = verdictOf(await oneShotError(profile.id));
      assert.equal(verdict.marker, false);
      direct.set(mode, verdict);
    }
    assert.equal(direct.get("chat-401-gzip")!.status, 401);
    assert.equal(direct.get("chat-429-echo")!.status, 429);
  } finally {
    profiles.deleteCredentialProfile(profile.id);
  }
});

test("V3/V5/V7: create, edit, discover, run, scrub and remove a gateway-held compatible account from client mode", async () => {
  const fake = failingEndpoint();
  const endpoint = await startFakeCompatEndpoint(
    ["fixture", "other"],
    "compat answer",
    {
      respond: fake.respond,
    },
  );
  open.push(endpoint);
  const c = await startClientMode({});
  open.push(c.gateway, c.relay, c.link);
  const raw17 = await rawClient(c.relay.socketPath, "gateway-client/1.7");
  const raw19 = await rawClient(c.relay.socketPath, "gateway-client/1.9");
  open.push(raw17, raw19);

  // (a) Create, then set the key: the mirror says only that one is set.
  const id = await remoteCompat.createRemoteCompatAccount("Gateway compat");
  let summary = profiles.credentialProfileSummaryById(id)!;
  assert.equal(summary.provider, "openai-compatible");
  assert.equal(summary.status, "disconnected");
  assert.equal(summary.endpoint?.baseUrl, "");
  await remoteCompat.patchRemoteCompatEndpoint(id, {
    baseUrl: `${endpoint.baseUrl}/`,
    apiKey: SENTINEL,
    thinkingFormat: "openai",
  });
  summary = profiles.credentialProfileSummaryById(id)!;
  assert.equal(summary.endpoint?.baseUrl, endpoint.baseUrl);
  assert.equal(summary.endpoint?.apiKeyConfigured, true);
  assert.equal(summary.endpoint?.thinkingFormat, "openai");
  // V5: nothing local holds the endpoint or the key.
  assert.equal(existsSync(openAiCompatibleEndpointPath(id)), false);
  assert.equal(readOpenAiCompatibleEndpoint(id).apiKey, undefined);
  assert.throws(() =>
    profiles.patchOpenAiCompatibleEndpoint(id, { thinkingFormat: "none" }),
  );

  // (b) A 1.7 peer never sees the account; a 1.9 peer is told of it.
  assert.ok(!(await raw17.list()).some((a) => a.id === id));
  assert.ok((await raw19.list()).some((a) => a.id === id));
  await vi.waitFor(() =>
    assert.ok(raw19.pushes.some((p) => JSON.stringify(p).includes(id))),
  );
  assert.ok(raw17.pushes.every((p) => !JSON.stringify(p).includes(id)));
  for (const push of [...raw17.pushes, ...raw19.pushes])
    assert.ok(!JSON.stringify(push).includes(SENTINEL));

  // (e) Discovery on a fresh account with no models, through the relay.
  let status = await remoteCompat.testRemoteCompatEndpoint(id);
  assert.equal(status.ok, true, status.message);
  assert.deepEqual(
    status.models.map((m) => m.id),
    ["fixture", "other"],
  );
  assert.deepEqual(
    profiles
      .credentialProfileSummaryById(id)!
      .endpoint!.models.map((m) => m.id),
    ["fixture", "other"],
  );
  assert.equal(profiles.credentialProfileSummaryById(id)!.status, "ready");
  // (d) The server lease's GET reached the endpoint with the key.
  const discovery = endpoint.seen.filter((s) => s.method === "GET");
  assert.equal(discovery.length, 1);
  assert.equal(discovery[0]!.authorization, `Bearer ${SENTINEL}`);
  assert.equal(discovery[0]!.acceptEncoding, "identity");
  // V5: the feed engines follow answers the mirrored config, keyless.
  const fed = compatProviderFeed.current(id);
  assert.equal(fed?.baseUrl, endpoint.baseUrl);
  assert.deepEqual(
    fed?.models?.map((m) => m.id),
    ["fixture", "other"],
  );
  assert.ok(!JSON.stringify(fed).includes(SENTINEL));

  // (c, V7) A one-shot runs through the gateway port with a lease.
  const result = await runOneShot({
    model: { provider: id, modelId: "fixture" },
    credentialProfileId: id,
    thinkingLevel: "off",
    systemPrompt: "Fixture",
    prompt: "Fixture prompt",
    timeoutMs: 20_000,
    timeoutMessage: "The fixture timed out.",
  });
  assert.equal(result.text, "compat answer");
  const chats = endpoint.seen.filter((s) => s.method === "POST");
  assert.equal(chats.length, 1);
  assert.equal(chats[0]!.url, "/v1/chat/completions");
  assert.equal(chats[0]!.authorization, `Bearer ${SENTINEL}`);
  assert.equal(chats[0]!.acceptEncoding, "identity");
  assert.ok(c.gateway.stats.forwarded >= 2);

  // (c, d) An engine lease streams chat completions but may not list models.
  const engine = await c.link.grantEngineLease({
    workerId: undefined,
    profileId: id,
  });
  const streamed = await relayRequest(
    c.relay.port,
    "POST",
    "/compat/v1/chat/completions",
    engine.token,
  );
  assert.equal(streamed.status, 200);
  assert.match(streamed.text, /compat answer/);
  const seenBefore = endpoint.seen.length;
  const listing = await relayRequest(
    c.relay.port,
    "GET",
    "/compat/v1/models",
    engine.token,
  );
  assert.equal(listing.status, 403);
  assert.equal(endpoint.seen.length, seenBefore);

  // (i) A 400 echoing the key reaches the client redacted, status kept.
  fake.state.mode = "chat-400-echo";
  const bad = await relayRequest(
    c.relay.port,
    "POST",
    "/compat/v1/chat/completions",
    engine.token,
  );
  assert.equal(bad.status, 400);
  assert.ok(bad.text.includes("[redacted]"));
  assert.ok(!bad.text.includes(SENTINEL));

  // A configured literal `none` is still keyed, including after vault fill.
  await remoteCompat.patchRemoteCompatEndpoint(id, { apiKey: "none" });
  const collision = await relayRequest(
    c.relay.port,
    "POST",
    "/compat/v1/chat/completions",
    engine.token,
  );
  assert.equal(collision.status, 400);
  assert.ok(collision.text.includes("[redacted]"));
  assert.ok(!collision.text.includes("none"));
  await remoteCompat.patchRemoteCompatEndpoint(id, { apiKey: SENTINEL });

  // V1c, client path: the same failures classify as the direct path's.
  for (const mode of ["chat-401-gzip", "chat-429-echo"] as const) {
    fake.state.mode = mode;
    const error = await oneShotError(id);
    const { message } = error;
    assert.ok(!message.includes(SENTINEL), message);
    const verdict = verdictOf(error);
    assert.ok(!error.info.rawMessage.includes(SENTINEL));
    assert.deepEqual(verdict, direct.get(mode), `${mode}: ${message}`);
  }

  // (h) Discovery's 401 echoing the key: no key in the status or the logs.
  fake.state.mode = "models-401-echo";
  status = await remoteCompat.testRemoteCompatEndpoint(id);
  assert.equal(status.ok, false);
  assert.match(status.message, /401/);
  assert.ok(status.message.includes("[redacted]"), status.message);
  assert.ok(!status.message.includes(SENTINEL));
  fake.state.mode = "ok";

  // (e) A URL edit clears the models; discovery finds them again.
  await remoteCompat.patchRemoteCompatEndpoint(id, {
    baseUrl: `${new URL(endpoint.baseUrl).origin}/v2`,
  });
  assert.deepEqual(
    profiles.credentialProfileSummaryById(id)!.endpoint!.models,
    [],
  );
  assert.equal(
    profiles.credentialProfileSummaryById(id)!.endpoint!.apiKeyConfigured,
    true,
    "the same origin keeps its key",
  );
  // The fake serves only /v1; back to it, then discover again.
  await remoteCompat.patchRemoteCompatEndpoint(id, {
    baseUrl: endpoint.baseUrl,
  });
  status = await remoteCompat.testRemoteCompatEndpoint(id);
  assert.equal(status.ok, true, status.message);

  // (f) Removal: the mirror drops it, the old lease reaches nothing.
  await deleteRemoteAccount(id);
  assert.equal(profiles.credentialProfileById(id), undefined);
  const seenAtRemoval = endpoint.seen.length;
  const after = await relayRequest(
    c.relay.port,
    "POST",
    "/compat/v1/chat/completions",
    engine.token,
  );
  assert.equal(after.status, 401);
  assert.equal(endpoint.seen.length, seenAtRemoval);
  await assert.rejects(
    raw19.connection.request(
      CLIENT_METHODS.clientLease,
      encodeClientMessage({ accountId: id }),
    ),
    (err: unknown) =>
      err instanceof WorkerRequestError && err.code === "unknown_account",
  );

  // (a, h) No log line, mirror or local file holds the key; the vault's
  // record is its only home on the gateway.
  for (const line of [...c.lines, ...c.linkLines])
    assert.ok(!line.includes(SENTINEL), line);
  assert.deepEqual(
    filesHolding(home, SENTINEL).filter((f) => !f.startsWith(c.stateDir)),
    [],
  );
});

test("V3 (g, k): a restart serves the stored key without a new save; another user's client cannot grant", async () => {
  const endpoint = await startFakeCompatEndpoint(["fixture"], "after restart");
  open.push(endpoint);
  const first = await startClientMode({});
  let firstOpen = true;
  open.push({
    close: async () => {
      if (!firstOpen) return;
      await first.link.close();
      await first.relay.close();
      await first.gateway.close();
    },
  });
  const id = await remoteCompat.createRemoteCompatAccount("Persistent");
  await remoteCompat.patchRemoteCompatEndpoint(id, {
    baseUrl: `${endpoint.baseUrl}/ / /`,
    apiKey: SENTINEL,
  });
  assert.equal(
    profiles.credentialProfileSummaryById(id)?.endpoint?.baseUrl,
    endpoint.baseUrl,
  );
  // The gateway's state holds no key: only its vault's record does.
  const stateFiles = filesHolding(first.stateDir, SENTINEL);
  assert.equal(stateFiles.length, 1, stateFiles.join("\n"));
  assert.match(stateFiles[0]!, /integration\.json$/);
  assert.equal(statSync(stateFiles[0]!).mode & 0o777, 0o600);
  firstOpen = false;
  await first.link.close();
  await first.relay.close();
  await first.gateway.close();

  const again = await startClientMode({
    ports: {
      modelPort: first.edge.modelPort,
      clientPort: first.edge.clientPort,
      enrollPort: first.edge.enrollPort,
    },
    stateDir: first.stateDir,
    relayDir: first.relayDir,
    enroll: false,
  });
  open.push(again.gateway, again.relay, again.link);
  await vi.waitFor(() => assert.ok(profiles.credentialProfileById(id)));
  const engine = await again.link.grantEngineLease({
    workerId: undefined,
    profileId: id,
  });
  const served = await relayRequest(
    again.relay.port,
    "POST",
    "/compat/v1/chat/completions",
    engine.token,
  );
  assert.equal(served.status, 200);
  assert.match(served.text, /after restart/);
  assert.equal(endpoint.seen.at(-1)!.authorization, `Bearer ${SENTINEL}`);

  // (k) Another user's enrolled client cannot grant on the account.
  again.edge.registry.addUser("other");
  const otherDir = mkdtempSync(join(tmpdir(), "relay-other-"));
  await enrollRelay({
    stateDir: otherDir,
    host: "127.0.0.1",
    enrollPort: again.edge.enrollPort,
    caPem: again.edge.caPem,
    code: again.edge.registry.createCode("other", "elsewhere"),
  });
  const otherRelay = await startRelay({
    stateDir: otherDir,
    port: 0,
    socketPath: join(otherDir, "relay.sock"),
    log: () => {},
  });
  open.push(otherRelay);
  const other = await rawClient(otherRelay.socketPath, "gateway-client/1.9");
  open.push(other);
  assert.ok(!(await other.list()).some((a) => a.id === id));
  for (const method of [CLIENT_METHODS.clientLease, CLIENT_METHODS.compatSave])
    await assert.rejects(
      other.connection.request(
        method,
        encodeClientMessage({
          accountId: id,
          ...(method === CLIENT_METHODS.compatSave
            ? { thinkingFormat: "openai" }
            : {}),
        }),
      ),
      (err: unknown) =>
        err instanceof WorkerRequestError && err.code === "unknown_account",
    );
  await deleteRemoteAccount(id);
});

test("V3 (j): a key rotation during a held fill read is never overwritten by the old key", async () => {
  const endpoint = await startFakeCompatEndpoint(["fixture"], "rotated");
  open.push(endpoint);
  const vault = holdingVault();
  const c = await startClientMode({ vault });
  open.push(c.gateway, c.relay, c.link);
  const id = await remoteCompat.createRemoteCompatAccount("Rotating");
  await remoteCompat.patchRemoteCompatEndpoint(id, {
    baseUrl: endpoint.baseUrl,
    apiKey: SENTINEL,
  });
  const engine = await c.link.grantEngineLease({
    workerId: undefined,
    profileId: id,
  });
  const hold = vault.hold("integrationGet");
  const racing = relayRequest(
    c.relay.port,
    "POST",
    "/compat/v1/chat/completions",
    engine.token,
  );
  await hold.arrived;
  await remoteCompat.patchRemoteCompatEndpoint(id, { apiKey: SENTINEL_2 });
  hold.release();
  const raced = await racing;
  // The fill that raced published nothing: the old key never went out.
  assert.equal(raced.status, 503);
  assert.ok(
    endpoint.seen.every((s) => s.authorization !== `Bearer ${SENTINEL}`),
  );
  const next = await relayRequest(
    c.relay.port,
    "POST",
    "/compat/v1/chat/completions",
    engine.token,
  );
  assert.equal(next.status, 200);
  assert.equal(endpoint.seen.at(-1)!.authorization, `Bearer ${SENTINEL_2}`);
  await deleteRemoteAccount(id);
});

test("V3 (l), R3 through the listener: a removal while an edit's vault put is held is never undone", async () => {
  const endpoint = await startFakeCompatEndpoint(["fixture"], "never");
  open.push(endpoint);
  const vault = holdingVault();
  const c = await startClientMode({ vault });
  open.push(c.gateway, c.relay, c.link);
  const raw19 = await rawClient(c.relay.socketPath, "gateway-client/1.9");
  open.push(raw19);
  const id = await remoteCompat.createRemoteCompatAccount("Doomed");
  const hold = vault.hold("integrationPut");
  const saving = remoteCompat.patchRemoteCompatEndpoint(id, {
    baseUrl: endpoint.baseUrl,
    apiKey: SENTINEL,
  });
  saving.catch(() => {});
  await hold.arrived;
  await deleteRemoteAccount(id);
  assert.equal(profiles.credentialProfileById(id), undefined);
  const pushesAtRemoval = raw19.pushes.length;
  hold.release();
  await assert.rejects(
    saving,
    (err: unknown) =>
      err instanceof remoteCompat.RemoteCompatRefusal &&
      err.code === "unknown_account",
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(profiles.credentialProfileById(id), undefined);
  assert.ok(!(await raw19.list()).some((a) => a.id === id));
  for (const push of raw19.pushes.slice(pushesAtRemoval))
    assert.ok(
      !JSON.stringify(push).includes(id),
      "no push after removal lists it",
    );
  await assert.rejects(
    raw19.connection.request(
      CLIENT_METHODS.clientLease,
      encodeClientMessage({ accountId: id }),
    ),
    (err: unknown) =>
      err instanceof WorkerRequestError && err.code === "unknown_account",
  );
  await assert.rejects(
    c.link.grantEngineLease({ workerId: undefined, profileId: id }),
  );
  // The lane's cleanup pruned the key the held put wrote.
  await vi.waitFor(() =>
    assert.deepEqual(filesHolding(c.stateDir, SENTINEL), []),
  );
  assert.equal(endpoint.seen.length, 0);
});

test("V3 (b): a 1.8 link against a 1.7 edge refuses a save without sending it", async () => {
  const net = await import("node:net");
  const dir = mkdtempSync(join(tmpdir(), "stub-17-"));
  const socketPath = join(dir, "edge.sock");
  const saves: unknown[] = [];
  const connections: InstanceType<typeof WorkerConnection>[] = [];
  const server = net.createServer((socket) => {
    connections.push(
      new WorkerConnection(socketEndpoint(socket), {
        protocol: { ...GATEWAY_CLIENT_PROTOCOL, version: "gateway-client/1.7" },
        handshake: { role: "server", admit: () => undefined },
        handlers: {
          [CLIENT_METHODS.hello]: () =>
            Promise.resolve(
              encodeClientMessage({ clientId: "c-stub", userId: "u-stub" }),
            ),
          [CLIENT_METHODS.listAccounts]: () =>
            Promise.resolve(encodeClientMessage({ accounts: [] })),
          [CLIENT_METHODS.reconcileWorker]: () =>
            Promise.resolve(encodeClientMessage({ revoked: [] })),
          [CLIENT_METHODS.compatSave]: (payload: Payload) => {
            saves.push(payload.json);
            return Promise.resolve(
              encodeClientMessage({
                accountId: "openai-compatible-000000000000",
              }),
            );
          },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  open.push({
    close: async () => {
      for (const connection of connections) connection.end("stub closed");
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  });
  const link = startGatewayClientLink({
    socketPath,
    relayPort: 9,
    log: () => {},
  });
  open.push(link);
  assert.equal(await link.ready, true);
  await assert.rejects(remoteCompat.createRemoteCompatAccount("Old edge"), {
    message: remoteCompat.COMPAT_UNSUPPORTED_TEXT,
  });
  assert.deepEqual(saves, []);
});

test("F003: discovery and server runs share one server lease, including concurrent first use", async () => {
  const endpoint = await startFakeCompatEndpoint(["fixture"], "server reply");
  const r = await startClientMode({});
  open.push(endpoint, r.gateway, r.relay, r.link);
  const id = await remoteCompat.createRemoteCompatAccount("Shared lease");
  await assert.rejects(r.link.serverAccess("openai-compatible-missing"));
  await assert.rejects(r.link.serverAccess("openai-compatible-missing"));
  await remoteCompat.patchRemoteCompatEndpoint(id, {
    baseUrl: endpoint.baseUrl,
    apiKey: SENTINEL,
  });
  const { serverGatewayAccess } = await import("./gatewayLink.ts");
  const [discovery, access] = await Promise.all([
    remoteCompat.testRemoteCompatEndpoint(id),
    serverGatewayAccess(id),
  ]);
  assert.equal(discovery.ok, true);
  assert.ok(access);
  const chat = () =>
    relayRequest(
      r.relay.port,
      "POST",
      "/compat/v1/chat/completions",
      access.leaseToken,
    );
  assert.equal((await chat()).status, 200);
  assert.equal((await remoteCompat.testRemoteCompatEndpoint(id)).ok, true);
  assert.equal((await serverGatewayAccess(id))?.leaseToken, access.leaseToken);
  assert.equal((await chat()).status, 200);
  assert.equal(
    r.gateway.leases
      .records()
      .filter((l) => l.profileId === id && l.kind === "server" && !l.revoked)
      .length,
    1,
  );
  await deleteRemoteAccount(id);
  await assert.rejects(r.link.serverAccess(id));
  await r.link.close();
  await assert.rejects(r.link.serverAccess(id));
});

test("Task-1617 V-S3: a page save, edit and removal reach a 1.9 peer and client mode as one accounts.changed each, never the key", async () => {
  const endpoint = await startFakeCompatEndpoint(["fixture"], "never");
  open.push(endpoint);
  const c = await startClientMode({});
  open.push(c.gateway, c.relay, c.link);
  const raw19 = await rawClient(c.relay.socketPath, "gateway-client/1.9");
  open.push(raw19);
  const page = webAccounts(c.edge.userOperations);
  /** The pushes since `from` that name `id`, once no more arrive. */
  const settledPushes = async (from: number, id: string) => {
    await vi.waitFor(() =>
      assert.ok(
        raw19.pushes.slice(from).some((p) => JSON.stringify(p).includes(id)),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    return raw19.pushes.slice(from) as Array<{
      accounts: Array<{ id: string; endpoint?: Record<string, unknown> }>;
    }>;
  };

  // A page create with a key: one push carrying the endpoint, not the key.
  let from = raw19.pushes.length;
  const { accountId: id } = await page.saveCompat("thasso", {
    name: "Page LLM",
    baseUrl: `${endpoint.baseUrl}/`,
    apiKey: SENTINEL,
    thinkingFormat: "qwen",
  });
  let pushes = await settledPushes(from, id);
  assert.equal(pushes.length, 1);
  assert.deepEqual(pushes[0]!.accounts.find((a) => a.id === id)?.endpoint, {
    baseUrl: endpoint.baseUrl,
    apiKeyConfigured: true,
    thinkingFormat: "qwen",
    models: [],
    revision: 1,
  });
  // Client mode mirrors it as if Pandeck's Settings had made it.
  await vi.waitFor(() =>
    assert.equal(
      profiles.credentialProfileSummaryById(id)?.endpoint?.baseUrl,
      endpoint.baseUrl,
    ),
  );
  const summary = profiles.credentialProfileSummaryById(id)!;
  assert.equal(summary.provider, "openai-compatible");
  assert.equal(summary.name, "Page LLM");
  assert.equal(summary.endpoint?.apiKeyConfigured, true);
  // PR1's interim step: the client's Test discovers the page-made account's
  // models with the key the page stored.
  const status = await remoteCompat.testRemoteCompatEndpoint(id);
  assert.equal(status.ok, true, status.message);
  assert.deepEqual(
    status.models.map((m) => m.id),
    ["fixture"],
  );
  const discovery = endpoint.seen.filter((s) => s.method === "GET");
  assert.equal(discovery.length, 1);
  assert.equal(discovery[0]!.authorization, `Bearer ${SENTINEL}`);

  // A page edit: one push with the new thinking control.
  from = raw19.pushes.length;
  const revision = c.edge.userOperations
    .compatAccounts("thasso")
    .find((a) => a.id === id)!.endpoint.revision;
  assert.deepEqual(
    await page.saveCompat("thasso", { accountId: id, thinkingFormat: "none" }),
    { accountId: id },
  );
  pushes = await settledPushes(from, id);
  assert.equal(pushes.length, 1);
  const edited = pushes[0]!.accounts.find((a) => a.id === id)?.endpoint;
  assert.equal(edited?.thinkingFormat, "none");
  assert.equal(edited?.apiKeyConfigured, true);
  assert.equal(edited?.revision, revision + 1);
  await vi.waitFor(() =>
    assert.equal(
      profiles.credentialProfileSummaryById(id)?.endpoint?.thinkingFormat,
      "none",
    ),
  );

  // A page removal: one push without it; client mode forgets it.
  from = raw19.pushes.length;
  page.remove("thasso", id);
  await vi.waitFor(() => assert.ok(raw19.pushes.length > from));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(raw19.pushes.length, from + 1);
  assert.ok(!JSON.stringify(raw19.pushes[from]).includes(id));
  await vi.waitFor(() =>
    assert.equal(profiles.credentialProfileById(id), undefined),
  );
  assert.ok(!(await raw19.list()).some((a) => a.id === id));

  for (const push of raw19.pushes)
    assert.ok(!JSON.stringify(push).includes(SENTINEL), "a push held the key");
  for (const line of [...c.lines, ...c.linkLines])
    assert.ok(!line.includes(SENTINEL), "a log line held the key");
});

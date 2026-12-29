/**
 * Client mode end to end (plan Task-1384): the server's remote link
 * (`gatewayClientLink.ts`) through an enrolled relay (`relay/relay.ts`) to the
 * gateway edge's mutual-TLS ports (`gateway/clientListener.ts`), and on to
 * fake Anthropic and ChatGPT upstreams. The gateway's accounts are mirrored
 * into the credential profile registry; a model response streams through
 * relay and edge before the upstream has finished it. Fake token files and a
 * temp `HOME`; every value is fake.
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, test, vi } from "vitest";
import type { EdgeTools } from "./gateway/edgeTools.ts";
import type { RemoteCoderApproval } from "./remoteCoder.ts";
import { BUILD, WS } from "./test/coderWriteFixture.ts";
import { CODER_ORIGIN, CODER_OWNER } from "./test/coderFake.ts";
import { deferred } from "./test/deferred.ts";
import { createScheduleWakePublisher } from "./schedules/scheduleWakePublisher.ts";

const home = mkdtempSync(join(tmpdir(), "gateway-client-home-"));
process.env.HOME = home;

const profiles = await import("./credentialProfiles.ts");
const { GatewayUnavailableError } = await import("./gatewayLink.ts");
const { startGatewayClientLink } = await import("./gatewayClientLink.ts");
const { startGateway } = await import("./gateway/gateway.ts");
const { enrollRelay, startRelay } = await import("./relay/relay.ts");
const { DATA_DIR } = await import("./config.ts");
const remoteTools = await import("./remoteTools.ts");
const { settingSource, settingsResolutionActive } =
  await import("./gatewaySettingsResolution.ts");
const { subscribeIntegrationToolChanges } =
  await import("./integrationToolChanges.ts");
const { updateJiraSettings } = await import("./jiraSettings.ts");
const { updateSlackSettings } = await import("./slackSettings.ts");
const forgejoSettings = await import("./forgejoSettings.ts");
const { WorkerConnection, WorkerMethodError } =
  await import("./workerProtocol/connection.ts");
const transport = await import("./workerProtocol/unixSocketTransport.ts");
const { socketEndpoint } = transport;
const { createInProcessTransport } =
  await import("./workerProtocol/inProcessTransport.ts");
const { FrameDecoder } = await import("./workerProtocol/codec.ts");
const { CLIENT_METHODS, GATEWAY_CLIENT_PROTOCOL, encodeClientMessage } =
  await import("./gateway/clientMethods.ts");
const {
  CLAUDE_ACCESS,
  CLAUDE_PATH,
  CODEX_ACCESS,
  CODEX_PATH,
  fakeCodexStream,
  modelRequest,
  startFakeUpstreams,
  writeTokenFiles,
} = await import("./test/gatewayFixtures.ts");

const open: { close(): unknown }[] = [];

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

/** Posts through the relay; resolves at the first body bytes. */
function streamingRequest(
  port: number,
  path: string,
  token: string,
): Promise<{ status: number; first: string; rest: Promise<string> }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        agent: false,
        headers: { authorization: `Bearer ${token}` },
      },
      (response) => {
        const chunks: Buffer[] = [];
        const rest = new Promise<string>((done) =>
          response.on("end", () =>
            done(Buffer.concat(chunks).toString("utf8")),
          ),
        );
        response.once("data", (chunk: Buffer) => {
          resolve({
            status: response.statusCode ?? 0,
            first: chunk.toString("utf8"),
            rest,
          });
          response.on("data", (more: Buffer) => chunks.push(more));
        });
      },
    );
    request.on("error", reject);
    request.end('{"model":"fixture"}');
  });
}

test("a server in client mode streams model responses through relay and edge", async () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const upstreams = await startFakeUpstreams({
    // Half a stream, then the rest only once the client has the first half.
    claude: (_seen, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      void released.then(() => res.end("event: message_stop\ndata: {}\n\n"));
    },
    codex: fakeCodexStream("hello from codex"),
  });
  open.push(upstreams);
  const { claudeFile, codexFile } = await writeTokenFiles();

  const gatewayDir = mkdtempSync(join(DATA_DIR, "edge-"));
  const gateway = await startGateway({
    stateDir: gatewayDir,
    upstreams: upstreams.overrides,
    log: () => {},
    clients: {},
  });
  open.push(gateway);
  const edge = gateway.clients!;
  edge.registry.addUser("thasso");
  edge.putAccount({
    id: "claude-gw",
    provider: "claude",
    name: "Claude (gateway)",
    enabled: true,
    tokenFile: claudeFile,
    userId: "thasso",
  });
  edge.putAccount({
    id: "codex-gw",
    provider: "openai-codex",
    name: "Codex (gateway)",
    enabled: true,
    tokenFile: codexFile,
    userId: "thasso",
  });

  // The relay enrolls with a one-time code, then serves loopback and socket.
  const relayDir = mkdtempSync(join(tmpdir(), "relay-"));
  open.push({
    close: () => rmSync(relayDir, { recursive: true, force: true }),
  });
  await enrollRelay({
    stateDir: relayDir,
    host: "127.0.0.1",
    enrollPort: edge.enrollPort,
    caPem: edge.caPem,
    code: edge.registry.createCode("thasso", "devbox"),
  });
  const relay = await startRelay({
    stateDir: relayDir,
    port: 0,
    socketPath: join(relayDir, "relay.sock"),
    log: () => {},
  });
  open.push(relay);
  assert.equal(statSync(relay.socketPath).mode & 0o777, 0o600);

  const lines: string[] = [];
  const link = startGatewayClientLink({
    socketPath: relay.socketPath,
    relayPort: relay.port,
    log: (line) => lines.push(line),
  });
  open.push(link);
  assert.equal(await link.ready, true);
  assert.equal(link.baseUrl, relay.url);

  // The gateway's accounts are the server's, metadata only.
  assert.deepEqual(
    profiles.listCredentialProfiles().map((p) => [p.id, p.provider, p.status]),
    [
      ["claude-gw", "claude", "ready"],
      ["codex-gw", "openai-codex", "ready"],
    ],
  );
  assert.throws(() =>
    profiles.createCredentialProfile({ name: "local", provider: "claude" }),
  );

  // Claude: the first event arrives while the upstream still holds the rest.
  const claude = await link.grantEngineLease({
    workerId: undefined,
    profileId: "claude-gw",
  });
  const streamed = await streamingRequest(
    relay.port,
    CLAUDE_PATH,
    claude.token,
  );
  assert.equal(streamed.status, 200);
  assert.match(streamed.first, /message_start/);
  release();
  assert.match(await streamed.rest, /message_stop/);
  assert.equal(
    upstreams.anthropic[0]!.headers.authorization,
    `Bearer ${CLAUDE_ACCESS}`,
  );

  // Codex, on the server's own client lease.
  const access = await link.serverAccess("codex-gw");
  assert.equal(access.baseUrl, relay.url);
  const codex = await modelRequest(relay.port, CODEX_PATH, access.leaseToken);
  assert.equal(codex.status, 200);
  assert.match(codex.text, /hello from codex/);
  assert.equal(
    upstreams.chatgpt[0]!.headers.authorization,
    `Bearer ${CODEX_ACCESS}`,
  );

  // A removed account leaves the mirror, and a grant for it fails with U7.
  edge.removeAccount("codex-gw");
  await vi.waitFor(() =>
    assert.deepEqual(
      profiles.credentialProfilesOfKind("openai-codex").map((p) => p.id),
      [],
    ),
  );
  await assert.rejects(
    link.grantEngineLease({ workerId: undefined, profileId: "codex-gw" }),
    GatewayUnavailableError,
  );
  // Its client lease was revoked with it.
  assert.equal(
    (await modelRequest(relay.port, CODEX_PATH, access.leaseToken)).status,
    401,
  );
  assert.ok(lines.some((line) => line.startsWith("ready as client")));
});

test("after every connect the link reads the gateway's Jira status and announces the section", async () => {
  const { createEdgeTools } = await import("./gatewayTools/index.ts");
  const { onSettingsChanged } = await import("./settingsService.ts");
  const { getJiraSettings, updateJiraSettings } =
    await import("./jiraSettings.ts");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ displayName: "Fake" }))),
  );
  open.push({ close: () => vi.unstubAllGlobals() });

  const gatewayDir = mkdtempSync(join(DATA_DIR, "edge-"));
  const gateway = await startGateway({
    stateDir: gatewayDir,
    log: () => {},
    clients: {},
    tools: createEdgeTools({ log: () => {} }),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("thasso");
  const relayDir = mkdtempSync(join(tmpdir(), "relay-"));
  open.push({
    close: () => rmSync(relayDir, { recursive: true, force: true }),
  });
  await enrollRelay({
    stateDir: relayDir,
    host: "127.0.0.1",
    enrollPort: gateway.clients!.enrollPort,
    caPem: gateway.clients!.caPem,
    code: gateway.clients!.registry.createCode("thasso", "devbox"),
  });
  const relayOptions = {
    stateDir: relayDir,
    port: 0,
    socketPath: join(relayDir, "relay.sock"),
    log: () => {},
  };
  let relay = await startRelay(relayOptions);

  // Announcements naming sections. An initialize of the gateway's settings
  // profile and the activation after it also announce state-only changes
  // with none (Task-1652 PR3 AC3), which run no effect.
  const heard: string[][] = [];
  open.push({
    close: onSettingsChanged((change) => {
      if (change.sections.length > 0) heard.push(change.sections);
    }),
  });
  const announced = async (count: number) => {
    for (let i = 0; i < 400 && heard.length < count; i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(heard.length, count);
  };

  const link = startGatewayClientLink({
    socketPath: relay.socketPath,
    relayPort: relay.port,
    log: () => {},
  });
  open.push(link);
  assert.equal(await link.ready, true);
  await announced(1);
  assert.deepEqual(heard[0], ["jira"]);
  assert.equal(getJiraSettings().credentialStore, "gateway");
  assert.equal(getJiraSettings().atlassianTokenConfigured, false);

  // The token goes to the gateway; Pandeck's own file never sees it.
  const site = getJiraSettings().jiraHost;
  await updateJiraSettings({
    atlassianEmail: "me@example.com",
    atlassianToken: "fake-link-token",
  });
  assert.equal(getJiraSettings().atlassianTokenConfigured, true);

  // A reconnect reads the status again: a restarted server shows it too.
  await relay.close();
  relay = await startRelay(relayOptions);
  open.push(relay);
  await announced(2);
  assert.deepEqual(heard[1], ["jira"]);
  assert.deepEqual(
    {
      email: getJiraSettings().atlassianEmail,
      configured: getJiraSettings().atlassianTokenConfigured,
      site,
    },
    { email: "me@example.com", configured: true, site },
  );
});

test("a write while the gateway runs another for the user: integration_busy reaches Settings as its own text", async () => {
  const { updateJiraSettings } = await import("./jiraSettings.ts");
  // Fake Atlassian tools whose checks the test releases.
  const releases: (() => void)[] = [];
  const tools: EdgeTools = {
    handleTransfer: () => {},
    heldByTransfer: () => false,
    closeRefusedTransfer: () => {},
    handleMcp: (_req, res) => {
      res.writeHead(404);
      res.end();
    },
    host: {
      jiraApi: () => Promise.reject(new Error("unused")),
      slackWatch: () => Promise.reject(new Error("unused")),
      gmailWatch: () => Promise.reject(new Error("unused")),
      keyedApi: () => Promise.reject(new Error("unused")),
      tempoApi: () => Promise.reject(new Error("unused")),
      list: () => [],
      mcpList: () => [],
      clientOnlyNames: () => [],
      callForClient: () => Promise.reject(new Error("unused")),
      prepare: () => Promise.reject(new Error("unused")),
      apply: () => Promise.reject(new Error("unused")),
    },
    integrations: {
      atlassian: {
        parse: (input) => {
          const { site, email, token } = input as Record<string, unknown>;
          return typeof site === "string" &&
            typeof email === "string" &&
            typeof token === "string"
            ? {
                ok: true,
                credential: JSON.stringify({ site, email, token }),
                site,
                email,
              }
            : { ok: false };
        },
        check: () =>
          new Promise((resolve) => releases.push(() => resolve({ ok: true }))),
        describe: (credential) => {
          const { site, email } = JSON.parse(credential) as Record<
            string,
            string
          >;
          return site && email ? { site, email, kind: "token" } : undefined;
        },
      },
      slack: { describe: () => undefined },
    },
  };
  const gateway = await startGateway({
    stateDir: mkdtempSync(join(DATA_DIR, "edge-")),
    log: () => {},
    clients: {},
    tools,
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("thasso");
  const relayDir = mkdtempSync(join(tmpdir(), "relay-"));
  open.push({
    close: () => rmSync(relayDir, { recursive: true, force: true }),
  });
  await enrollRelay({
    stateDir: relayDir,
    host: "127.0.0.1",
    enrollPort: gateway.clients!.enrollPort,
    caPem: gateway.clients!.caPem,
    code: gateway.clients!.registry.createCode("thasso", "devbox"),
  });
  const relay = await startRelay({
    stateDir: relayDir,
    port: 0,
    socketPath: join(relayDir, "relay.sock"),
    log: () => {},
  });
  open.push(relay);
  const link = startGatewayClientLink({
    socketPath: relay.socketPath,
    relayPort: relay.port,
    log: () => {},
  });
  open.push(link);
  assert.equal(await link.ready, true);

  // The gateway page's set for the same user is still checking.
  const held = gateway.clients!.userOperations.setAtlassian("thasso", {
    site: "x.atlassian.net",
    email: "page@example.com",
    token: "fake-page-token",
  });
  await vi.waitFor(() => assert.equal(releases.length, 1));
  await assert.rejects(
    updateJiraSettings({
      atlassianEmail: "me@example.com",
      atlassianToken: "fake-busy-token",
    }),
    /^Error: Jira: another change to this credential is still running; try again\.$/,
  );
  releases[0]!();
  await held;
});

// --- the gateway's tools (Task-1398) ---------------------------------------

test("the link lists the edge's tools before it is ready, and calls them through relay and edge", async () => {
  const { createEdgeTools } = await import("./gatewayTools/index.ts");
  const gateway = await startGateway({
    stateDir: mkdtempSync(join(DATA_DIR, "edge-")),
    log: () => {},
    clients: {},
    tools: createEdgeTools({ log: () => {} }),
  });
  open.push(gateway);
  gateway.clients!.registry.addUser("thasso");
  const relayDir = mkdtempSync(join(tmpdir(), "relay-"));
  open.push({
    close: () => rmSync(relayDir, { recursive: true, force: true }),
  });
  await enrollRelay({
    stateDir: relayDir,
    host: "127.0.0.1",
    enrollPort: gateway.clients!.enrollPort,
    caPem: gateway.clients!.caPem,
    code: gateway.clients!.registry.createCode("thasso", "devbox"),
  });
  const relayOptions = {
    stateDir: relayDir,
    port: 0,
    socketPath: join(relayDir, "relay.sock"),
    log: () => {},
  };
  let relay = await startRelay(relayOptions);
  // On before the link starts: the gateway's settings profile is initialized
  // with these (Task-1652 PR3 AC6), and the box then follows it. A module's
  // own writer does not change a shared value the box follows.
  await updateJiraSettings({ enabled: true });
  updateSlackSettings({ enabled: true });
  open.push({ close: () => updateSlackSettings({ enabled: false }) });
  let changes = 0;
  open.push({ close: subscribeIntegrationToolChanges(() => changes++) });

  const link = startGatewayClientLink({
    socketPath: relay.socketPath,
    relayPort: relay.port,
    log: () => {},
  });
  open.push(link);
  assert.equal(await link.ready, true);
  // Listed before `ready`: the real descriptor.
  const [listed] = remoteTools.knownRemoteTools("jira");
  assert.equal(listed?.name, "jira_get_issue");
  assert.equal(listed.actionKey, "jira:read");
  assert.deepEqual(listed.inputSchema.required, ["issue"]);
  assert.ok(changes >= 1);
  // The box follows this gateway's profile, seeded with both: gate on.
  await vi.waitFor(
    () => {
      assert.equal(settingsResolutionActive(), true);
      assert.deepEqual(settingSource("jira.enabled"), { source: "gateway" });
      assert.deepEqual(settingSource("slack.enabled"), { source: "gateway" });
    },
    { timeout: 8_000 },
  );
  assert.equal(remoteTools.remoteToolGate("jira"), true);

  // The edge answers with the user's own (absent) credential: its fixed text.
  const port = remoteTools.remoteToolPort()!;
  assert.deepEqual(
    await port.call(
      "jira_get_issue",
      { issue: "OPS-1" },
      new AbortController().signal,
    ),
    {
      ok: false,
      code: "tool_error",
      message:
        "Jira is not connected for this user; connect it in Pandeck's Settings.",
    },
  );

  // The edge's four Slack reads (Task-1455) and its file read (Task-1614),
  // in its listing order.
  assert.deepEqual(
    remoteTools.knownRemoteTools("slack").map((tool) => tool.name),
    [
      "slack_search",
      "slack_conversation_read",
      "slack_thread_read",
      "slack_unread",
      "slack_file_read",
    ],
  );
  assert.equal(remoteTools.remoteToolGate("slack"), true);
  const { connectSlackWatch } = await import("./watches/watchSlack.ts");
  // The initial settings mirror can invalidate a read before it settles.
  await vi.waitFor(() =>
    assert.rejects(connectSlackWatch(), { code: "not_connected" }),
  );
  assert.deepEqual(
    await port.call(
      "slack_search",
      { query: "x" },
      new AbortController().signal,
    ),
    {
      ok: false,
      code: "tool_error",
      message:
        "Slack is not connected for this user; connect it on the gateway's page.",
    },
  );

  // A lost connection turns the gate off; the redial lists again.
  const before = changes;
  await relay.close();
  await vi.waitFor(() =>
    assert.equal(remoteTools.remoteToolGate("jira"), false),
  );
  assert.ok(changes > before);
  await assert.rejects(
    port.call("jira_get_issue", {}, new AbortController().signal),
    (err: unknown) =>
      err instanceof remoteTools.RemoteToolRefusal &&
      err.code === "gateway_unavailable",
  );
  relay = await startRelay(relayOptions);
  open.push(relay);
  await vi.waitFor(
    () => assert.equal(remoteTools.remoteToolGate("jira"), true),
    { timeout: 8_000 },
  );
});

type StubHandler = (
  payload: { json?: unknown },
  signal: AbortSignal,
) => Promise<{ json?: unknown }>;

/**
 * A stub edge on a Unix socket: hello, accounts and reconcile, plus
 * `handlers`; its handshake names `version` (default: this side's).
 */
async function stubEdge(
  handlers: Record<string, StubHandler>,
  version?: string,
): Promise<{
  socketPath: string;
  connections: InstanceType<typeof WorkerConnection>[];
}> {
  const dir = mkdtempSync(join(tmpdir(), "stub-edge-"));
  const socketPath = join(dir, "edge.sock");
  const connections: InstanceType<typeof WorkerConnection>[] = [];
  const server = net.createServer((socket) => {
    connections.push(
      new WorkerConnection(socketEndpoint(socket), {
        protocol: version
          ? { ...GATEWAY_CLIENT_PROTOCOL, version }
          : GATEWAY_CLIENT_PROTOCOL,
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
          ...handlers,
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
  return { socketPath, connections };
}

test("Schedule wake over the published 1.23 link uses strict probe, attendance and set codecs", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wake-link-"));
  open.push({ close: () => rmSync(dataDir, { recursive: true, force: true }) });
  const file = join(dataDir, "schedule-wake-attendance.json");
  const next = 1_900_000_000_000;
  const messages: [string, unknown][] = [];
  const firstAttended = deferred<void>();
  let attendOk = false;
  let latest:
    | Parameters<
        Parameters<typeof createScheduleWakePublisher>[0]["publish"]
      >[0]
    | undefined;
  let due = next;
  let touch = () => {};
  let failSet = false;
  let setAnswer: object = {
    support: "unavailable",
    reason: "state_write",
    stored: false,
    lastWake: { dueAtMs: next, outcome: "failed", code: "state_write" },
  };
  const stub = await stubEdge({
    [CLIENT_METHODS.scheduleWakeAttended]: async ({ json }) => {
      messages.push(["attended", json]);
      if (!attendOk) {
        firstAttended.resolve();
        return { json: { applied: false, extra: true } };
      }
      return { json: { applied: false } };
    },
    [CLIENT_METHODS.scheduleWakeSet]: async ({ json }) => {
      messages.push(["set", json]);
      if (failSet)
        throw new WorkerMethodError(
          "state_write_failed",
          "unexpected fixture text",
        );
      return { json: setAnswer };
    },
  });
  const wake = createScheduleWakePublisher({
    enabled: true,
    clientMode: true,
    dataDir,
    store: {
      paused: () => false,
      earliestDueAtMs: () => due,
      onWrite: (listener) => {
        touch = listener;
        return () => {};
      },
    },
    onSettingsChange: () => () => {},
    publish: (view) => {
      latest = view;
    },
    log: () => {},
  })!;
  open.push({ close: wake.stop });
  wake.noteDeliberateInteraction();
  const link = startGatewayClientLink({
    socketPath: stub.socketPath,
    relayPort: 1,
    scheduleWake: wake.link,
    log: () => {},
  });
  open.push(link);
  assert.equal(await link.ready, true);
  await firstAttended.promise;
  const peer = stub.connections[0]!;
  await peer.request(CLIENT_METHODS.scheduleWakeProbe, encodeClientMessage({}));
  await assert.rejects(
    peer.request(
      CLIENT_METHODS.scheduleWakeProbe,
      encodeClientMessage({ extra: true }),
    ),
    { code: "invalid_params" },
  );
  assert.deepEqual(
    messages.map(([method]) => method),
    ["attended"],
  );
  assert.equal(readFileSync(file, "utf8").trim(), "true");
  wake.start();
  await vi.waitFor(() =>
    assert.deepEqual(latest?.status, {
      state: "unavailable",
      reason: "state_write",
      remembered: false,
      lastWake: { dueAtMs: next, outcome: "failed", code: "state_write" },
    }),
  );
  const bootId = latest?.bootId;
  assert.match(bootId ?? "", /^[a-f0-9]{32}$/);
  assert.deepEqual(messages, [
    ["attended", { bootId }],
    ["set", { dueAtMs: next, bootId }],
  ]);
  expect(latest?.connection?.scheduledStart).toBeUndefined();

  attendOk = true;
  peer.end("fake relay disconnected");
  await vi.waitFor(() => assert.equal(messages.length, 4), { timeout: 5000 });
  assert.deepEqual(messages.slice(2), messages.slice(0, 2));
  assert.equal(readFileSync(file, "utf8").trim(), "false");
  assert.equal(latest?.attendedThisBoot, true);

  const lastWake = {
    dueAtMs: next,
    outcome: "failed",
    code: "client_online",
    workspaceStatus: "stopped",
  };
  for (const reason of [
    "not_configured",
    "not_connected",
    "reconnect",
    "vault_unavailable",
    "not_bound",
    "conflict",
    "rebind_needed",
  ]) {
    const remembered = reason === "vault_unavailable";
    setAnswer = {
      support: "unavailable",
      reason,
      stored: remembered,
      lastWake,
    };
    due++;
    touch();
    await vi.waitFor(() =>
      assert.deepEqual(latest?.status, {
        state: "unavailable",
        reason,
        remembered,
        lastWake,
      }),
    );
  }
  const scheduledStart = { buildId: BUILD, dueAtMs: next, attended: true };
  setAnswer = {
    support: "available",
    stored: true,
    scheduledStart,
    lastWake: { dueAtMs: next, outcome: "started" },
  };
  due++;
  touch();
  await vi.waitFor(() =>
    assert.deepEqual(latest?.status, { state: "available" }),
  );
  assert.deepEqual(latest?.connection?.scheduledStart, scheduledStart);

  failSet = true;
  due++;
  touch();
  await vi.waitFor(() =>
    assert.deepEqual(latest?.status, {
      state: "unavailable",
      reason: "state_write",
      remembered: false,
    }),
  );
  assert.equal(latest?.connection?.scheduledStart, undefined);
});

test("Schedule wake never sends set or pending attendance to a 1.22 gateway", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "wake-old-"));
  open.push({ close: () => rmSync(dataDir, { recursive: true, force: true }) });
  const handler = vi.fn<StubHandler>().mockResolvedValue({});
  const old = await stubEdge(
    {
      [CLIENT_METHODS.scheduleWakeSet]: handler,
      [CLIENT_METHODS.scheduleWakeAttended]: handler,
      [CLIENT_METHODS.scheduleWakeRelease]: handler,
    },
    "gateway-client/1.22",
  );
  const publish =
    vi.fn<Parameters<typeof createScheduleWakePublisher>[0]["publish"]>();
  const wake = createScheduleWakePublisher({
    enabled: true,
    clientMode: true,
    dataDir,
    store: {
      paused: () => false,
      earliestDueAtMs: () => undefined,
      onWrite: () => () => {},
    },
    onSettingsChange: () => () => {},
    publish,
    log: () => {},
  })!;
  open.push({ close: wake.stop });
  wake.noteDeliberateInteraction();
  wake.start();
  const link = startGatewayClientLink({
    socketPath: old.socketPath,
    relayPort: 1,
    scheduleWake: wake.link,
    log: () => {},
  });
  open.push(link);
  assert.equal(await link.ready, true);
  assert.deepEqual(publish.mock.lastCall?.[0].status, {
    state: "unavailable",
    reason: "old_gateway",
    remembered: false,
  });
  assert.equal(handler.mock.calls.length, 0);
  assert.equal(
    readFileSync(join(dataDir, "schedule-wake-attendance.json"), "utf8").trim(),
    "true",
  );
});

test.each(["valid", "malformed", "timeout", "drain"] as const)(
  "Schedule release respects current receipt and connection and handles a %s response path",
  async (scenario) => {
    const dataDir = mkdtempSync(join(tmpdir(), "wake-release-link-"));
    open.push({
      close: () => rmSync(dataDir, { recursive: true, force: true }),
    });
    const started = deferred<void>();
    const cancelled = deferred<void>();
    const lateAnswer = deferred<void>();
    const dueAtMs = 1_800_000_000_000;
    const receipt = { buildId: BUILD, dueAtMs, attended: false };
    const onRelease = vi
      .fn<StubHandler>()
      .mockImplementation(async (_payload, signal) => {
        signal.addEventListener("abort", () => cancelled.resolve(), {
          once: true,
        });
        started.resolve();
        if (scenario === "timeout" || scenario === "drain")
          await lateAnswer.promise;
        return {
          json:
            scenario === "malformed"
              ? { released: true, extra: true }
              : { released: true },
        };
      });
    const stub = await stubEdge({
      [CLIENT_METHODS.scheduleWakeSet]: async () => ({
        json: {
          stored: true,
          support: "available",
          scheduledStart: receipt,
        },
      }),
      [CLIENT_METHODS.scheduleWakeRelease]: onRelease,
    });
    let nextDue = dueAtMs;
    let touch = () => {};
    const publish =
      vi.fn<Parameters<typeof createScheduleWakePublisher>[0]["publish"]>();
    const wake = createScheduleWakePublisher({
      enabled: true,
      clientMode: true,
      dataDir,
      store: {
        paused: () => false,
        earliestDueAtMs: () => nextDue,
        onWrite(listener) {
          touch = listener;
          return () => {};
        },
      },
      onSettingsChange: () => () => {},
      publish,
      log: () => {},
    })!;
    open.push({ close: wake.stop });
    const link = startGatewayClientLink({
      socketPath: stub.socketPath,
      relayPort: 1,
      scheduleWake: wake.link,
      log: () => {},
    });
    open.push(link);
    wake.start();
    assert.equal(await link.ready, true);
    const snapshot = () => publish.mock.lastCall?.[0];
    await vi.waitFor(() =>
      assert.deepEqual(snapshot()?.connection?.scheduledStart, receipt),
    );
    const first = snapshot()!.connection!;
    assert.ok(first.scheduledStart);
    nextDue++;
    touch();
    assert.equal(await first.release(), false); // stale even though the socket stays open
    await vi.waitFor(() =>
      assert.deepEqual(snapshot()?.connection?.scheduledStart, receipt),
    );
    assert.equal(first.generation, snapshot()?.connection?.generation);
    if (scenario === "valid") {
      stub.connections[0]!.end("synthetic reconnect");
      await vi.waitFor(() => assert.equal(snapshot()?.connection, undefined));
      assert.equal(await first.release(), false);
      await vi.waitFor(
        () => assert.deepEqual(snapshot()?.connection?.scheduledStart, receipt),
        { timeout: 5000 },
      );
      assert.notEqual(snapshot()?.connection?.generation, first.generation);
    }
    const current = snapshot()!.connection!;
    assert.ok(current.scheduledStart);
    assert.equal(onRelease.mock.calls.length, 0);

    if (scenario === "timeout")
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const answer = current.release();
      await started.promise;
      if (scenario === "timeout") vi.advanceTimersByTime(50_000);
      if (scenario === "drain") wake.stop();
      assert.equal(await answer, scenario === "valid");
      if (scenario === "timeout" || scenario === "drain")
        await cancelled.promise;
      assert.equal(onRelease.mock.calls.length, 1);
      assert.deepEqual(onRelease.mock.lastCall?.[0].json, {
        buildId: BUILD,
        bootId: snapshot()?.bootId,
      });
    } finally {
      lateAnswer.resolve();
      vi.useRealTimers();
    }
  },
  10_000,
);

test("Coder ports follow the live link and never replay a lost apply on reconnect", async () => {
  const seen: unknown[] = [];
  const old = await stubEdge(
    {
      [CLIENT_METHODS.coderApi]: async (request) => {
        seen.push(request.json);
        return {};
      },
    },
    "gateway-client/1.21",
  );
  const oldLink = linkTo(old.socketPath);
  assert.equal(await oldLink.ready, true);
  assert.deepEqual(await oldLink.coder!.call({ op: "status" }), {
    outcome: "notSent",
    code: "coder_outdated",
  });
  assert.equal(seen.length, 0);
  await oldLink.close();
  let cut = () => {};
  const current = await stubEdge({
    [CLIENT_METHODS.coderApi]: async (request) => {
      seen.push(request.json);
      if ((request.json as { op: string }).op === "apply") cut();
      return {
        json: { ok: true, op: "status", status: { configured: false } },
      };
    },
  });
  let approval: RemoteCoderApproval | undefined;
  const link = startGatewayClientLink({
    socketPath: current.socketPath,
    relayPort: 1,
    log: () => {},
    installCoderApproval: (port) => {
      approval = port;
    },
  });
  open.push(link);
  const requests = link.coder!;
  assert.ok(approval);
  assert.ok(!("apply" in requests) && !("coderApproval" in link));
  assert.deepEqual(await requests.call({ op: "status" }), {
    outcome: "notSent",
    code: "gateway_unavailable",
  });
  assert.equal(await link.ready, true);
  assert.deepEqual(await requests.call({ op: "status" }), {
    outcome: "answer",
    answer: { ok: true, op: "status", status: { configured: false } },
  });
  cut = () => current.connections[0]!.end("fixture lost its reply");
  const proposal = {
    v: 1,
    operation: "delete",
    impact: "delete",
    deploymentUrl: CODER_ORIGIN,
    coderUserId: CODER_OWNER,
    coderUsername: "fixture-owner",
    workspaceId: WS,
    workspaceName: "old-box",
    latestBuildId: BUILD,
    status: "stopped",
    templateName: "fixture",
  } as const;
  assert.deepEqual(await approval.apply(proposal), { outcome: "lost" });
  assert.deepEqual(await approval.apply(proposal), {
    outcome: "notSent",
    code: "gateway_unavailable",
  });
  await vi.waitFor(() => assert.equal(link.connectionState(), "connected"), {
    timeout: 6_000,
  });
  assert.equal(current.connections.length, 2);
  assert.deepEqual(seen, [{ op: "status" }, { op: "apply", proposal }]);
  assert.equal((await requests.call({ op: "status" })).outcome, "answer");
  await link.close();
  assert.deepEqual(await approval.apply(proposal), {
    outcome: "notSent",
    code: "gateway_unavailable",
  });
  assert.deepEqual(seen, [
    { op: "status" },
    { op: "apply", proposal },
    { op: "status" },
  ]);
});

const STUB_TOOL = {
  name: "jira_stub_read",
  description: "A stub read tool.",
  inputSchema: { type: "object", properties: {} },
  effect: "read",
  actionKey: "jira:read",
};

function linkTo(socketPath: string) {
  const link = startGatewayClientLink({
    socketPath,
    relayPort: 1,
    log: () => {},
  });
  open.push(link);
  return link;
}

test.each([
  { operation: "initial list", listFirst: true },
  { operation: "Clear", listFirst: true },
  { operation: "metadata update", listFirst: true },
  { operation: "metadata update", listFirst: false },
  { operation: "delete", listFirst: true },
  { operation: "first login", listFirst: true },
  { operation: "compatible save", listFirst: true },
])(
  "applies coalesced account snapshots in wire order ($operation, list first: $listFirst)",
  async ({ operation, listFirst }) => {
    const { clearUnfinishedProfileLogin } = await import("./loginHolds.ts");
    const { createRemoteAccount, deleteRemoteAccount } =
      await import("./remoteLogins.ts");
    const { createRemoteCompatAccount } =
      await import("./remoteCompatAccounts.ts");
    const [client, edge] = createInProcessTransport();
    const dial = vi
      .spyOn(transport, "dialUnixSocket")
      .mockResolvedValue(client);
    open.push({ close: () => dial.mockRestore() });

    const account =
      operation === "compatible save"
        ? {
            id: "openai-compatible-ordered",
            provider: "openai-compatible",
            name: "Compatible",
            enabled: true,
            needsLogin: false,
            endpoint: {
              baseUrl: "",
              apiKeyConfigured: false,
              thinkingFormat: "none",
              models: [],
              revision: 1,
            },
          }
        : {
            id: "claude-ordered",
            provider: "claude",
            name: "First login",
            enabled: true,
            needsLogin: true,
            ...(listFirst ? { loginRunning: true } : {}),
          };
    const afterList = {
      ...account,
      name: "From list",
      ...(listFirst && account.provider === "claude"
        ? { loginRunning: false }
        : {}),
    };
    const finalAccounts = listFirst
      ? []
      : [{ ...account, name: "Earlier push" }];
    const loginId = "ordered-login";
    const batchOrder: string[] = [];
    let batch: Uint8Array[] | undefined;
    let listed = 0;
    let writes = 0;
    let pushed: Promise<unknown> | undefined;
    const peer = new WorkerConnection(
      {
        ...edge,
        write(bytes, onFlushed) {
          if (!batch) return edge.write(bytes, onFlushed);
          assert.equal(onFlushed, undefined);
          batch.push(bytes);
        },
      },
      {
        protocol: listFirst
          ? GATEWAY_CLIENT_PROTOCOL
          : { ...GATEWAY_CLIENT_PROTOCOL, version: "gateway-client/1.16" },
        handshake: { role: "server", admit: () => undefined },
        handlers: {
          [CLIENT_METHODS.hello]: async () =>
            encodeClientMessage({ clientId: "c-fixture", userId: "u-fixture" }),
          [CLIENT_METHODS.reconcileWorker]: async () =>
            encodeClientMessage({ revoked: [] }),
          [CLIENT_METHODS.listAccounts]: async () => {
            listed++;
            if (listed === 1 && operation !== "initial list") {
              return encodeClientMessage({
                accounts:
                  operation === "first login" || operation === "compatible save"
                    ? []
                    : [account],
              });
            }
            batch = [];
            const push = () => {
              pushed = peer.request(
                CLIENT_METHODS.accountsChanged,
                encodeClientMessage({ accounts: finalAccounts }),
              );
            };
            if (listFirst) queueMicrotask(() => queueMicrotask(push));
            else push();
            // Flush the actual WorkerConnection response and push as one read,
            // without relying on a socket to coalesce separate small writes.
            setImmediate(() => {
              const bytes = Buffer.concat(batch!);
              batch = undefined;
              new FrameDecoder().push(bytes, (frame) => {
                if (
                  frame.type === "request" &&
                  frame.method === CLIENT_METHODS.accountsChanged
                )
                  batchOrder.push("push");
                if (frame.type === "response") batchOrder.push("list");
              });
              edge.write(bytes);
            });
            return encodeClientMessage({ accounts: [afterList] });
          },
          ...Object.fromEntries(
            [
              CLIENT_METHODS.loginClear,
              CLIENT_METHODS.updateAccount,
              CLIENT_METHODS.removeAccount,
              CLIENT_METHODS.compatSave,
              CLIENT_METHODS.loginStart,
            ].map((method) => [
              method,
              async () => {
                writes++;
                if (method === CLIENT_METHODS.loginStart) {
                  // Finish the local run too; the link queues this event until the start answers.
                  void peer.request(
                    CLIENT_METHODS.loginEvent,
                    encodeClientMessage({
                      loginId,
                      accountId: account.id,
                      event: { type: "state", state: "cancelled" },
                    }),
                  );
                  return encodeClientMessage({
                    loginId,
                    accountId: account.id,
                  });
                }
                return encodeClientMessage(
                  method === CLIENT_METHODS.compatSave
                    ? { accountId: account.id }
                    : {},
                );
              },
            ]),
          ),
        },
      },
    );
    open.push({ close: () => peer.end("fixture done") });
    const link = linkTo("in-memory");
    assert.equal(await link.ready, true);

    if (operation === "Clear") {
      assert.equal(
        profiles.credentialProfileSummaryById(account.id)?.gatewayLoginRunning,
        true,
      );
      await clearUnfinishedProfileLogin(account.id);
    } else if (operation === "metadata update") {
      await profiles.patchSettingsCredentialProfile(account.id, {
        name: "From list",
      });
    } else if (operation === "delete") {
      await deleteRemoteAccount(account.id);
    } else if (operation === "first login") {
      assert.equal(
        await createRemoteAccount("claude", account.name),
        account.id,
      );
    } else if (operation === "compatible save") {
      assert.equal(await createRemoteCompatAccount(account.name), account.id);
    }
    await pushed;
    assert.deepEqual(
      batchOrder,
      listFirst ? ["list", "push"] : ["push", "list"],
    );
    assert.equal(listed, operation === "initial list" ? 1 : 2);
    assert.equal(writes, operation === "initial list" ? 0 : 1);
    assert.equal(
      profiles.credentialProfileSummaryById(account.id)?.name,
      listFirst ? undefined : "From list",
    );
  },
);

test("the real edge listing gives client mode exactly the three Confluence reads, the download and the two writes (Task-1463 P6b, Task-1441 P7a)", async () => {
  // The edge's own listing, as its `tools.list` answers it (Task-1439 P2).
  const { createEdgeTools } = await import("./gatewayTools/index.ts");
  const { host } = createEdgeTools({ log: () => {} });
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: host.list(() => true) })),
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  assert.deepEqual(
    remoteTools
      .knownRemoteTools("confluence")
      .map((tool) => [tool.name, tool.actionKey]),
    [
      ["confluence_search", "confluence:read"],
      ["confluence_get_page", "confluence:read"],
      ["confluence_lookup", "confluence:read"],
      ["confluence_download_attachment", "confluence:read"],
      ["confluence_mutate_page", "confluence:write"],
    ],
  );
  // The file tool keeps the edge's limits, which FILE_TOOLS admits.
  const download = remoteTools
    .knownRemoteTools("confluence")
    .find((tool) => tool.name === "confluence_download_attachment");
  assert.deepEqual(download && "file" in download && download.file, {
    limitParam: "maxBytes",
    defaultBytes: 50 * 1024 * 1024,
    maxBytes: 100 * 1024 * 1024,
  });
  assert.deepEqual(
    remoteTools
      .knownRemoteTools("jira")
      .filter((tool) => tool.effect === "write"),
    [
      {
        name: "jira_mutate_issue",
        effect: "write",
        actionKey: "jira:write",
        product: "jira",
        kind: "jiraIssue",
        twoPhase: true,
      },
    ],
  );
});

test("a held listing holds `ready`; an edge without tools is ready with none", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: async () => {
      await held;
      return encodeClientMessage({ tools: [STUB_TOOL] });
    },
  });
  const link = linkTo(edge.socketPath);
  let ready = false;
  void link.ready.then(() => (ready = true));
  await vi.waitFor(() => assert.equal(edge.connections.length, 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(ready, false);
  assert.equal(remoteTools.remoteToolsConnected(), false);
  release();
  assert.equal(await link.ready, true);
  assert.deepEqual(
    remoteTools.knownRemoteTools("jira").map((tool) => tool.name),
    ["jira_stub_read"],
  );
  await link.close();

  const bare = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.reject(
        new WorkerMethodError(
          "tools_unavailable",
          "This gateway runs no tools.",
        ),
      ),
  });
  const second = linkTo(bare.socketPath);
  assert.equal(await second.ready, true);
  assert.deepEqual(remoteTools.knownRemoteTools("jira"), []);
  assert.equal(remoteTools.remoteToolsConnected(), true);
  // The first listing, though empty, lets a pi open go on.
  await remoteTools.remoteToolsReady(10);
});

test("a dial that ends after its listing's answer, or a closing link, publishes nothing", async () => {
  const lines: string[] = [];
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [STUB_TOOL] })),
  });
  // The answer arrives, then the connection ends before the link goes on.
  const request = WorkerConnection.prototype.request;
  let ended = 0;
  const spy = vi
    .spyOn(WorkerConnection.prototype, "request")
    .mockImplementation(async function (
      this: InstanceType<typeof WorkerConnection>,
      method,
      payload,
      signal,
    ) {
      const answer = await request.call(this, method, payload, signal);
      if (method === CLIENT_METHODS.toolsList && ended++ === 0)
        this.end("ended after the listing");
      return answer;
    });
  open.push({ close: () => spy.mockRestore() });
  const link = startGatewayClientLink({
    socketPath: edge.socketPath,
    relayPort: 1,
    log: (line) => lines.push(line),
  });
  open.push(link);
  await vi.waitFor(() => assert.equal(ended, 1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(link.connectionState(), "connecting");
  assert.equal(remoteTools.remoteToolsConnected(), false);
  assert.deepEqual(remoteTools.knownRemoteTools("jira"), []);
  assert.ok(lines.includes("connection ended: ended after the listing"));
  // The redial publishes.
  assert.equal(await link.ready, true);
  assert.equal(ended, 2);
  assert.equal(remoteTools.remoteToolsConnected(), true);
  await link.close();
  spy.mockRestore();

  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let listed = false;
  const slow = await stubEdge({
    [CLIENT_METHODS.toolsList]: async () => {
      await held;
      listed = true;
      return encodeClientMessage({ tools: [STUB_TOOL] });
    },
  });
  const closing = linkTo(slow.socketPath);
  await vi.waitFor(() => assert.equal(slow.connections.length, 1));
  await closing.close();
  release();
  await vi.waitFor(() => assert.ok(listed));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(remoteTools.remoteToolsConnected(), false);
  assert.equal(remoteTools.remoteToolPort(), undefined);
});

test("a gateway tool call: the edge's answer, a caller's cancel, and the 40 s bound", async () => {
  const seen: AbortSignal[] = [];
  let answerLate!: () => void;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [STUB_TOOL] })),
    [CLIENT_METHODS.toolsCall]: (payload, signal) => {
      const { args } = payload.json as { args: { mode?: string } };
      if (args.mode === "big")
        return Promise.resolve(
          encodeClientMessage({ ok: true, text: "x".repeat(60_000) }),
        );
      seen.push(signal);
      // Never answers on its own; the cancel or the test settles it.
      return new Promise((resolve) => {
        answerLate = () =>
          resolve(encodeClientMessage({ ok: true, text: "late" }));
        if (args.mode === "cancellable")
          signal.addEventListener("abort", () =>
            resolve(
              encodeClientMessage({
                ok: false,
                code: "cancelled",
                message: "The call was cancelled.",
              }),
            ),
          );
      });
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  const port = remoteTools.remoteToolPort()!;

  // The maximum answer arrives intact.
  const big = await port.call(
    "jira_stub_read",
    { mode: "big" },
    new AbortController().signal,
  );
  assert.ok(big.ok && big.text.length === 60_000);

  // The caller's abort settles the call and cancels the edge's handler.
  const caller = new AbortController();
  const cancelled = port.call(
    "jira_stub_read",
    { mode: "cancellable" },
    caller.signal,
  );
  await vi.waitFor(() => assert.equal(seen.length, 1));
  caller.abort();
  assert.deepEqual(await cancelled, {
    ok: false,
    code: "cancelled",
    message: "",
  });
  await vi.waitFor(() => assert.ok(seen[0]!.aborted));

  // A silent edge: the call settles at 40 s and sends a cancel.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  const silent = port.call(
    "jira_stub_read",
    { mode: "silent" },
    new AbortController().signal,
  );
  // Not `vi.waitFor`: it would advance the faked clock while it polls.
  while (seen.length < 2) await new Promise((resolve) => setImmediate(resolve));
  let settled = false;
  void silent.then(() => (settled = true));
  await vi.advanceTimersByTimeAsync(39_999);
  assert.equal(settled, false);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(await silent, { ok: false, code: "timeout", message: "" });
  await vi.waitFor(() => assert.ok(seen[1]!.aborted));
  vi.useRealTimers();
  // Its late answer is dropped unread; the link goes on.
  answerLate();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(remoteTools.remoteToolsConnected(), true);
  assert.ok(
    (
      await port.call(
        "jira_stub_read",
        { mode: "big" },
        new AbortController().signal,
      )
    ).ok,
  );
});

test.each([
  ["google_calendar_list_events", "jira_stub_read"],
  ["google_gmail_thread_preview", "google_drive_preview"],
])(
  "%s uses the extended deadline, with %s unchanged",
  async (longRead, ordinaryRead) => {
    const calls: { name: string; signal: AbortSignal; answer: () => void }[] =
      [];
    const names = [longRead, "google_meet_list_records", ordinaryRead];
    const edge = await stubEdge({
      [CLIENT_METHODS.toolsList]: () =>
        Promise.resolve(
          encodeClientMessage({
            tools: names.map((name) => ({ ...STUB_TOOL, name })),
          }),
        ),
      [CLIENT_METHODS.toolsCall]: (payload, signal) =>
        new Promise((resolve) => {
          const name = (payload.json as { name: string }).name;
          calls.push({
            name,
            signal,
            answer: () =>
              resolve(
                encodeClientMessage({ ok: true, text: `answer:${name}` }),
              ),
          });
          signal.addEventListener("abort", () =>
            resolve(encodeClientMessage({ ok: true, text: "late" })),
          );
        }),
    });
    const link = linkTo(edge.socketPath);
    assert.equal(await link.ready, true);
    const port = remoteTools.remoteToolPort()!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    open.push({ close: () => vi.useRealTimers() });

    for (const name of names.slice(0, 2)) {
      const result = port.call(name, {}, new AbortController().signal);
      while (calls.length < names.indexOf(name) + 1)
        await new Promise((resolve) => setImmediate(resolve));
      let settled = false;
      void result.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(40_000);
      assert.equal(settled, false, `${name} must survive the old 40 s bound`);
      calls.at(-1)!.answer();
      assert.deepEqual(await result, { ok: true, text: `answer:${name}` });
    }

    const timed = port.call(longRead, {}, new AbortController().signal);
    while (calls.length < 3)
      await new Promise((resolve) => setImmediate(resolve));
    let timedSettled = false;
    void timed.then(() => (timedSettled = true));
    await vi.advanceTimersByTimeAsync(129_999);
    assert.equal(timedSettled, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(await timed, { ok: false, code: "timeout", message: "" });
    assert.equal(calls[2]!.signal.aborted, true);
    calls[2]!.answer();
    await Promise.resolve();
    assert.equal(timedSettled, true);
    assert.equal(remoteTools.remoteToolsConnected(), true);

    const ordinary = port.call(ordinaryRead, {}, new AbortController().signal);
    while (calls.length < 4)
      await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(39_999);
    assert.equal(calls[3]!.signal.aborted, false);
    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(await ordinary, {
      ok: false,
      code: "timeout",
      message: "",
    });
    assert.equal(calls[3]!.signal.aborted, true);

    const caller = new AbortController();
    const cancelled = port.call(longRead, {}, caller.signal);
    while (calls.length < 5)
      await new Promise((resolve) => setImmediate(resolve));
    caller.abort();
    assert.deepEqual(await cancelled, {
      ok: false,
      code: "cancelled",
      message: "",
    });
    while (!calls[4]!.signal.aborted)
      await new Promise((resolve) => setImmediate(resolve));
  },
);

test("a malformed listing fails that connect: its dial ends and the redial publishes", async () => {
  let lists = 0;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(
        encodeClientMessage(
          lists++ === 0 ? { tools: "not a list" } : { tools: [STUB_TOOL] },
        ),
      ),
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  assert.equal(lists, 2);
  await vi.waitFor(() => assert.ok(edge.connections[0]!.isEnded));
  assert.equal(edge.connections[1]!.isEnded, false);
  assert.equal(remoteTools.remoteToolsConnected(), true);
});

test("a gateway write's prepare: the edge's answer and refusal, an undecodable answer, an error answer, a caller's cancel and the 40 s bound (Task-1463 P6b)", async () => {
  const seen: AbortSignal[] = [];
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [STUB_TOOL] })),
    [CLIENT_METHODS.toolsPrepare]: (payload, signal) => {
      const { name, args } = payload.json as {
        name: string;
        args: { mode?: string };
      };
      assert.equal(name, "jira_mutate_issue");
      switch (args.mode) {
        case "ok":
          return Promise.resolve(
            encodeClientMessage({
              ok: true,
              site: "acme.atlassian.net",
              items: [{ issueKey: "OPS-1" }],
              warnings: ["w"],
            }),
          );
        case "refused":
          return Promise.resolve(
            encodeClientMessage({
              ok: false,
              code: "tool_error",
              message: "Refused. Nothing was written.",
            }),
          );
        case "malformed":
          return Promise.resolve(
            encodeClientMessage({ ok: true, site: 7, items: [], warnings: [] }),
          );
        case "unavailable":
          return Promise.reject(
            new WorkerMethodError("tools_unavailable", "no tools"),
          );
        case "invalid":
          return Promise.reject(new WorkerMethodError("invalid_params", "bad"));
        default:
          seen.push(signal);
          return new Promise(() => {});
      }
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  const port = remoteTools.remoteToolPort()!;
  const prepare = (mode: string, signal = new AbortController().signal) =>
    port.prepare("jira_mutate_issue", { mode }, signal);

  assert.deepEqual(await prepare("ok"), {
    ok: true,
    site: "acme.atlassian.net",
    items: [{ issueKey: "OPS-1" }],
    warnings: ["w"],
  });
  assert.deepEqual(await prepare("refused"), {
    ok: false,
    code: "tool_error",
    message: "Refused. Nothing was written.",
  });
  // A decoder refusal is told apart from a transport failure.
  await assert.rejects(prepare("malformed"), (err: unknown) => {
    assert.ok(err instanceof remoteTools.RemoteToolRefusal);
    assert.equal(err.code, "undecodable");
    return true;
  });
  await assert.rejects(prepare("unavailable"), (err: unknown) => {
    assert.ok(err instanceof remoteTools.RemoteToolRefusal);
    assert.equal(err.code, "tools_unavailable");
    return true;
  });
  await assert.rejects(prepare("invalid"), (err: unknown) => {
    assert.ok(err instanceof remoteTools.RemoteToolRefusal);
    assert.equal(err.code, "gateway_unavailable");
    return true;
  });

  const caller = new AbortController();
  const cancelled = prepare("hang", caller.signal);
  await vi.waitFor(() => assert.equal(seen.length, 1));
  caller.abort();
  assert.deepEqual(await cancelled, {
    ok: false,
    code: "cancelled",
    message: "",
  });
  await vi.waitFor(() => assert.ok(seen[0]!.aborted));

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  const silent = prepare("hang");
  while (seen.length < 2) await new Promise((resolve) => setImmediate(resolve));
  let settled = false;
  void silent.then(() => (settled = true));
  await vi.advanceTimersByTimeAsync(39_999);
  assert.equal(settled, false);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(await silent, { ok: false, code: "timeout", message: "" });
  await vi.waitFor(() => assert.ok(seen[1]!.aborted));
  vi.useRealTimers();
});

test("a gateway write's apply: an answer, an undecodable answer, an error answer and a lost connection may have written; not sent only without a connection (Task-1463 P6b, D2)", async () => {
  const applied: { name: string; site: string; items: unknown[] }[] = [];
  let edgeRef!: Awaited<ReturnType<typeof stubEdge>>;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [STUB_TOOL] })),
    [CLIENT_METHODS.toolsApply]: (payload) => {
      const request = payload.json as {
        name: string;
        site: string;
        items: { mode: string }[];
      };
      applied.push(request);
      switch (request.items[0]!.mode) {
        case "ok":
          return Promise.resolve(
            encodeClientMessage({
              ok: true,
              results: [{ effects: "possible" }],
              effects: "possible",
            }),
          );
        case "failed":
          return Promise.resolve(
            encodeClientMessage({
              ok: false,
              code: "tool_error",
              message: "Site changed.",
              effects: "none",
            }),
          );
        case "malformed":
          // A root `none` beside a `possible` record is undecodable.
          return Promise.resolve(
            encodeClientMessage({
              ok: true,
              results: [{ effects: "possible" }],
              effects: "none",
            }),
          );
        case "error":
          return Promise.reject(new WorkerMethodError("invalid_params", "bad"));
        case "drop":
          edgeRef.connections.at(-1)!.end("dropped mid-apply");
          return new Promise(() => {});
      }
      return new Promise(() => {});
    },
  });
  edgeRef = edge;
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  const port = remoteTools.remoteToolPort()!;
  const apply = (mode: string) =>
    port.apply("jira_mutate_issue", "acme.atlassian.net", [{ mode }]);

  assert.deepEqual(await apply("ok"), {
    outcome: "answer",
    answer: {
      ok: true,
      results: [{ effects: "possible" }],
      effects: "possible",
    },
  });
  assert.deepEqual(applied[0], {
    name: "jira_mutate_issue",
    site: "acme.atlassian.net",
    items: [{ mode: "ok" }],
  });
  // A decoded failed answer is the edge's certificate, passed through whole:
  // its `effects` decides what the executor may claim (D6(i), M2).
  assert.deepEqual(await apply("failed"), {
    outcome: "answer",
    answer: {
      ok: false,
      code: "tool_error",
      message: "Site changed.",
      effects: "none",
    },
  });
  assert.deepEqual(await apply("malformed"), { outcome: "undecodable" });
  // An error answer (a `WorkerRequestError` frame, D2) instead of an apply
  // answer is lost: it may have written.
  assert.deepEqual(await apply("error"), { outcome: "lost" });
  // The connection ends after the request left: it may have written.
  assert.deepEqual(await apply("drop"), { outcome: "lost" });
  // No published connection: the edge provably never saw it.
  await vi.waitFor(() =>
    assert.equal(remoteTools.remoteToolsConnected(), false),
  );
  const before = applied.length;
  assert.deepEqual(await apply("ok"), { outcome: "notSent" });
  assert.equal(applied.length, before);
});

test("a gateway write's apply is bounded at 55 s without a caller signal; it sends a cancel and drops the late answer (Task-1463 P6b)", async () => {
  const seen: AbortSignal[] = [];
  let answerLate!: () => void;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [STUB_TOOL] })),
    [CLIENT_METHODS.toolsApply]: (_payload, signal) => {
      seen.push(signal);
      return new Promise((resolve) => {
        answerLate = () =>
          resolve(
            encodeClientMessage({
              ok: true,
              results: [{}],
              effects: "possible",
            }),
          );
      });
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  const port = remoteTools.remoteToolPort()!;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  const silent = port.apply("jira_mutate_issue", "acme.atlassian.net", [{}]);
  while (seen.length < 1) await new Promise((resolve) => setImmediate(resolve));
  let settled = false;
  void silent.then(() => (settled = true));
  await vi.advanceTimersByTimeAsync(54_999);
  assert.equal(settled, false);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(await silent, { outcome: "timeout" });
  await vi.waitFor(() => assert.ok(seen[0]!.aborted));
  vi.useRealTimers();
  answerLate();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(remoteTools.remoteToolsConnected(), true);
});

test("a gateway card whose apply times out fails MAY_HAVE_WRITTEN; a late answer, valid in every other way, changes neither the card nor its broadcasts (Task-1463 P6b)", async () => {
  await import("./tools/jira/jiraTools.ts");
  const { sessionStore } = await import("./db/sessionStore.ts");
  const approvals = await import("./pendingApprovals.ts");
  const { checkJiraResult } = await import("./jiraMutationResult.ts");
  const { createEdgeTools } = await import("./gatewayTools/index.ts");
  const { host } = createEdgeTools({ log: () => {} });
  const item = {
    clientId: "item-1",
    issueKey: "OPS-1",
    operation: "comment" as const,
    commentBody: "Hi",
    fieldChanges: [],
  };
  // The answer the edge gives too late: it would pass every client check.
  const lateRecord = { effects: "possible" as const, resultIssueKey: "OPS-1" };
  assert.ok(checkJiraResult(lateRecord, item, "acme.atlassian.net"));
  let applies = 0;
  let answerLate!: () => void;
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: host.list(() => true) })),
    [CLIENT_METHODS.toolsApply]: () => {
      applies++;
      return new Promise((resolve) => {
        answerLate = () =>
          resolve(
            encodeClientMessage({
              ok: true,
              effects: "possible",
              results: [lateRecord],
            }),
          );
      });
    },
  });
  await updateJiraSettings({ enabled: true });
  open.push({ close: () => updateJiraSettings({ enabled: false }) });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);

  const sessionId = "late-apply-session";
  sessionStore.upsert({
    id: sessionId,
    harness: "pi",
    agentType: "assistant",
    title: sessionId,
  });
  let broadcasts = 0;
  approvals.setApprovalBroadcastForTests(() => broadcasts++);
  open.push({ close: () => approvals.setApprovalBroadcastForTests(null) });
  const card = approvals.createApproval({
    sessionId,
    kind: "jiraIssue",
    title: "Comment on OPS-1",
    body: {
      kind: "jiraIssue",
      jiraHost: "acme.atlassian.net",
      items: [structuredClone(item)],
    },
    context: { via: "gateway" },
  });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  const decided = approvals.resolveApproval(card.id, "approved");
  while (applies < 1) await new Promise((resolve) => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(55_000);
  const { card: failed } = await decided;
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /^The gateway did not confirm the result\./);
  const atFailure = structuredClone(approvals.approvalForId(card.id)!);
  const broadcastsAtFailure = broadcasts;
  vi.useRealTimers();

  answerLate();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(approvals.approvalForId(card.id), atFailure);
  assert.equal(broadcasts, broadcastsAtFailure);
  assert.equal(remoteTools.remoteToolsConnected(), true);
});

test("an upload's apply timer is the edge's deadline plus 10 s, at most 155 s (Task-1441 P8a, AC9)", async () => {
  const { uploadApplyCallMs } = await import("./gatewayClientLink.ts");
  const { uploadApplyDeadlineMs } = await import("./gatewayTools/uploads.ts");
  const MIB = 1024 * 1024;
  const table = [
    [1, 46_000, 56_000],
    [MIB, 46_000, 56_000],
    [MIB + 1, 47_000, 57_000],
    [50 * MIB, 95_000, 105_000],
    [100 * MIB, 145_000, 155_000],
  ];
  for (const [work, edge, pandeck] of table) {
    assert.equal(uploadApplyDeadlineMs(work!), edge, `edge at ${work}`);
    assert.equal(uploadApplyCallMs(work!), pandeck, `Pandeck at ${work}`);
    assert.equal(
      uploadApplyCallMs(work!),
      uploadApplyDeadlineMs(work!) + 10_000,
    );
  }
});

test("an upload's apply carries its uploadId and is bounded by the upload timer, not 55 s (Task-1441 P8a, AC9)", async () => {
  const payloads: unknown[] = [];
  const seen: AbortSignal[] = [];
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [STUB_TOOL] })),
    [CLIENT_METHODS.toolsApply]: (payload, signal) => {
      payloads.push(payload.json);
      seen.push(signal);
      return new Promise(() => {});
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  const port = remoteTools.remoteToolPort()!;

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  const uploadId = `upl-${"a".repeat(32)}`;
  const silent = port.apply(
    "confluence_mutate_page",
    "acme.atlassian.net",
    [{}],
    {
      uploadId,
      work: 100 * 1024 * 1024,
    },
  );
  while (seen.length < 1) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(payloads, [
    {
      name: "confluence_mutate_page",
      site: "acme.atlassian.net",
      items: [{}],
      uploadId,
    },
  ]);
  let settled = false;
  void silent.then(() => (settled = true));
  await vi.advanceTimersByTimeAsync(154_999);
  assert.equal(settled, false);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(await silent, { outcome: "timeout" });
  await vi.waitFor(() => assert.ok(seen[0]!.aborted));
});

test("the upload methods: exact requests, the chunk as the one bytes stream, refusals as text, a bad answer and the 30 s bound (Task-1441 P8a)", async () => {
  const requests: { method: string; json: unknown; bytes: string[] }[] = [];
  const uploadId = `upl-${"b".repeat(32)}`;
  let putAnswer: () => Promise<{ json?: unknown }> = () =>
    Promise.resolve(
      encodeClientMessage({
        ok: true,
        received: 3,
        streamComplete: true,
        sealed: true,
      }),
    );
  let openAnswer: () => Promise<{ json?: unknown }> = () =>
    Promise.resolve(encodeClientMessage({ ok: true, uploadId }));
  const record =
    (method: string, answer: () => Promise<{ json?: unknown }>): StubHandler =>
    (payload) => {
      const bytes = (payload as { bytes?: Record<string, Uint8Array> }).bytes;
      requests.push({
        method,
        json: payload.json,
        bytes: Object.entries(bytes ?? {}).map(
          ([name, value]) => `${name}:${Buffer.from(value).toString()}`,
        ),
      });
      return answer();
    };
  const released: unknown[] = [];
  const edge = await stubEdge({
    [CLIENT_METHODS.toolsList]: () =>
      Promise.resolve(encodeClientMessage({ tools: [STUB_TOOL] })),
    [CLIENT_METHODS.uploadsOpen]: record("open", () => openAnswer()),
    [CLIENT_METHODS.uploadsPut]: record("put", () => putAnswer()),
    [CLIENT_METHODS.uploadsRelease]: (payload) => {
      released.push(payload.json);
      return Promise.resolve(encodeClientMessage({ ok: true }));
    },
  });
  const link = linkTo(edge.socketPath);
  assert.equal(await link.ready, true);
  const { uploads } = remoteTools.remoteToolPort()!;
  const stream = {
    stagedAttachmentId: "p8a-0123456789abcdef",
    size: 3,
    sha256: "c".repeat(64),
  };

  assert.deepEqual(await uploads.open([stream], 6), { ok: true, uploadId });
  assert.deepEqual(
    await uploads.put(
      uploadId,
      stream.stagedAttachmentId,
      0,
      Buffer.from("abc"),
    ),
    { ok: true, received: 3, streamComplete: true, sealed: true },
  );
  uploads.release(uploadId);
  await vi.waitFor(() => assert.deepEqual(released, [{ uploadId }]));
  assert.deepEqual(requests, [
    { method: "open", json: { streams: [stream], work: 6 }, bytes: [] },
    {
      method: "put",
      json: {
        uploadId,
        stagedAttachmentId: stream.stagedAttachmentId,
        offset: 0,
      },
      bytes: ["chunk:abc"],
    },
  ]);

  // The edge's fixed refusal is text; anything else is undecodable.
  const BUSY =
    "The gateway is already transferring a file; try again when it finishes. Nothing was uploaded.";
  openAnswer = () =>
    Promise.resolve(
      encodeClientMessage({ ok: false, code: "tool_error", message: BUSY }),
    );
  assert.deepEqual(await uploads.open([stream], 3), {
    ok: false,
    message: BUSY,
  });
  putAnswer = () =>
    Promise.resolve(
      encodeClientMessage({
        ok: true,
        received: 3,
        streamComplete: false,
        sealed: true,
      }),
    );
  await assert.rejects(
    uploads.put(uploadId, stream.stagedAttachmentId, 0, Buffer.from("abc")),
    (err: unknown) => err instanceof remoteTools.RemoteToolRefusal,
  );

  // A put the edge never answers fails at 30 s.
  let heard = 0;
  putAnswer = () => {
    heard += 1;
    return new Promise(() => {});
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  open.push({ close: () => vi.useRealTimers() });
  const silent = uploads.put(
    uploadId,
    stream.stagedAttachmentId,
    0,
    Buffer.from("abc"),
  );
  let failed = false;
  silent.catch(() => (failed = true));
  while (heard < 1) await new Promise((resolve) => setImmediate(resolve));
  await vi.advanceTimersByTimeAsync(29_999);
  assert.equal(failed, false);
  await vi.advanceTimersByTimeAsync(1);
  await assert.rejects(silent);
});

test("forgejo.api: sent to a 1.8 edge with its bytes intact; never to a 1.7 edge, whose calls say to update the gateway (Task-1607)", async () => {
  const { forgejoGatewayTransport } = await import("./remoteForgejo.ts");
  const { forgejoRequest, forgejoDownloadBytes } =
    await import("./forgejoClient.ts");
  const { encodeForgejoApiAnswer } = await import("./gateway/clientMethods.ts");
  const bytes = Buffer.from([0x00, 0xff, 0xc3, 0x28, 0x0a, 0x00]);
  for (const version of ["gateway-client/1.8", "gateway-client/1.7"]) {
    const seen: Array<Record<string, unknown>> = [];
    const edge = await stubEdge(
      {
        [CLIENT_METHODS.forgejoApi]: (payload) => {
          const request = payload.json as Record<string, unknown>;
          seen.push(request);
          return Promise.resolve(
            encodeForgejoApiAnswer({
              status: 200,
              totalCount: 3,
              location: null,
              body:
                request.mode === "bytes"
                  ? bytes
                  : Buffer.from(JSON.stringify([{ id: 1 }])),
              truncated: false,
              login: "fake-forgejo-user",
            }),
          );
        },
      },
      version,
    );
    const link = linkTo(edge.socketPath);
    assert.equal(await link.ready, true);
    const gateway = forgejoGatewayTransport();
    assert.ok(gateway);
    const config = { baseUrl: "https://git.example.test", gateway };
    if (version.endsWith("1.8")) {
      const res = await forgejoRequest(config, "GET", "/repos/a/b/pulls", {
        query: { state: "open" },
      });
      assert.deepEqual(res.data, [{ id: 1 }]);
      assert.equal(res.totalCount, 3);
      assert.deepEqual(seen.at(-1), {
        instance: "https://git.example.test",
        method: "GET",
        path: "/repos/a/b/pulls",
        query: { state: ["open"] },
        mode: "json",
      });
      const got = await forgejoDownloadBytes(
        config,
        "https://git.example.test/a/b/raw/branch/main/x.bin",
        1024,
      );
      assert.deepEqual([...got], [...bytes]);
      assert.equal(gateway.login, "fake-forgejo-user");
    } else {
      await assert.rejects(
        forgejoRequest(config, "GET", "/repos/a/b/pulls"),
        /does not forward Forgejo requests; update the gateway/,
      );
      assert.equal(seen.length, 0);
    }
    await link.close();
    open.splice(open.indexOf(link), 1);
    // Closing the link (shutdown) uninstalls its transport.
    assert.equal(forgejoGatewayTransport(), null);
  }
});

test("keyed.api: sent to a 1.11 edge with free text intact, refused past 1 MiB before sending; never to a 1.10 edge, whose calls say to update the gateway (Task-1609)", async () => {
  const { keyedGatewayCall, keyedGatewayPort } =
    await import("./remoteKeyedApi.ts");
  for (const version of ["gateway-client/1.11", "gateway-client/1.10"]) {
    const seen: Array<Record<string, unknown>> = [];
    const edge = await stubEdge(
      {
        [CLIENT_METHODS.keyedApi]: (payload) => {
          seen.push(payload.json as Record<string, unknown>);
          return Promise.resolve(
            encodeClientMessage({ ok: true, body: '{"results":[]}' }),
          );
        },
      },
      version,
    );
    const link = linkTo(edge.socketPath);
    assert.equal(await link.ready, true);
    // Installed whatever the edge speaks: client mode never falls back.
    assert.ok(keyedGatewayPort());
    const query = { libraryId: "/a/b", query: "one\ntwo\tthree", type: "json" };
    if (version.endsWith("1.11")) {
      assert.equal(
        await keyedGatewayCall("context7", "context", query),
        '{"results":[]}',
      );
      assert.deepEqual(seen, [
        { service: "context7", route: "context", query },
      ]);
      const big = { q: "a".repeat(1024 * 1024) };
      await assert.rejects(
        keyedGatewayCall("brave", "web.search", big),
        /The Brave Search request is too large for the gateway \(over 1 MiB\)\./,
      );
      assert.equal(seen.length, 1);
    } else {
      await assert.rejects(
        keyedGatewayCall("context7", "context", query),
        /does not forward Context7 requests; update the gateway/,
      );
      assert.equal(seen.length, 0);
    }
    await link.close();
    open.splice(open.indexOf(link), 1);
    // Closing the link (shutdown) uninstalls its port.
    assert.equal(keyedGatewayPort(), undefined);
  }
});

test("gmail.watch: sent to a 1.24 edge through the closed codec; a 1.23 edge is unsupported and gets nothing; closing uninstalls", async () => {
  const { gmailWatchPort } = await import("./watches/gmailWatchPort.ts");
  const binding = { mode: "gateway", digest: "c3".repeat(32) } as const;
  const request = {
    kind: "thread" as const,
    binding,
    threadId: "18c0ffee",
    sender: "boss@example.com",
  };
  for (const version of ["gateway-client/1.24", "gateway-client/1.23"]) {
    const seen: unknown[] = [];
    const answers: object[] = [
      {
        ok: true,
        result: { ...request, messages: [{ id: "m1", qualifies: true }] },
      },
      {
        ok: true,
        result: {
          ...request,
          messages: [{ id: "m1", qualifies: true, from: "x" }],
        },
      },
      { ok: false, code: "rate_limited", retryAfterSeconds: 9 },
    ];
    const edge = await stubEdge(
      {
        [CLIENT_METHODS.gmailWatch]: (payload) => {
          seen.push(payload.json);
          return Promise.resolve(encodeClientMessage(answers.shift() ?? {}));
        },
      },
      version,
    );
    const link = linkTo(edge.socketPath);
    assert.equal(await link.ready, true);
    const port = gmailWatchPort();
    assert.ok(port);
    const peer = port.peer();
    const signal = new AbortController().signal;
    if (version.endsWith("1.24")) {
      assert.ok(peer && peer !== "unsupported");
      assert.deepEqual(await port.call(peer, request, signal), {
        ok: true,
        result: { ...request, messages: [{ id: "m1", qualifies: true }] },
      });
      // An answer outside the closed codec never reaches the caller.
      assert.deepEqual(await port.call(peer, request, signal), {
        ok: false,
        code: "unavailable",
      });
      assert.deepEqual(await port.call(peer, request, signal), {
        ok: false,
        code: "rate_limited",
        retryAfterSeconds: 9,
      });
      // Another connection object is not this peer.
      assert.deepEqual(await port.call({}, request, signal), {
        ok: false,
        code: "unavailable",
      });
      assert.deepEqual(seen, [request, request, request]);
    } else {
      assert.equal(peer, "unsupported");
      assert.equal(seen.length, 0);
    }
    await link.close();
    open.splice(open.indexOf(link), 1);
    assert.equal(gmailWatchPort(), undefined);
  }
});

test("tempo.api: sent to a 1.12 or later edge as exactly one request with its status answered, refused past 1 MiB before sending; never to a 1.11 edge, whose calls say to update the gateway (Task-1608 AC4)", async () => {
  const { tempoGatewayCall, tempoGatewayPort } =
    await import("./remoteTempo.ts");
  for (const version of [
    "gateway-client/1.12",
    "gateway-client/1.13",
    "gateway-client/1.11",
    "gateway-client/1.9",
  ]) {
    const seen: Array<Record<string, unknown>> = [];
    let answer: object = {
      ok: true,
      status: 200,
      body: '{"results":[]}',
      retryAfter: null,
    };
    const edge = await stubEdge(
      {
        [CLIENT_METHODS.tempoApi]: (payload) => {
          seen.push(payload.json as Record<string, unknown>);
          return Promise.resolve(encodeClientMessage(answer));
        },
      },
      version,
    );
    const link = linkTo(edge.socketPath);
    assert.equal(await link.ready, true);
    // Installed whatever the edge speaks: client mode never falls back.
    assert.ok(tempoGatewayPort());
    const list = {
      route: "worklogs.list" as const,
      query: {
        from: "2026-11-01",
        to: "2026-11-30",
        offset: "0",
        limit: "1000",
      },
    };
    const minor = Number(version.split(".")[1]);
    if (minor >= 12) {
      assert.deepEqual(await tempoGatewayCall(list), {
        status: 200,
        body: '{"results":[]}',
        retryAfter: null,
      });
      assert.deepEqual(seen, [list]);
      // A 503 to a write is an answer, sent once and not repeated.
      answer = { ok: true, status: 503, body: "busy", retryAfter: "5" };
      const create = {
        route: "worklogs.create" as const,
        query: {},
        body: { issueId: 10001, timeSpentSeconds: 3600 },
      };
      assert.deepEqual(await tempoGatewayCall(create), {
        status: 503,
        body: "busy",
        retryAfter: "5",
      });
      // The edge's busy code is a fixed text, also after exactly one send.
      answer = { ok: false, code: "tempo_busy" };
      await assert.rejects(
        tempoGatewayCall(create),
        /Too many Tempo requests through the gateway at once; try again\./,
      );
      assert.equal(seen.length, 3);
      const big = {
        route: "worklogs.create" as const,
        query: {},
        body: { description: "a".repeat(1024 * 1024) },
      };
      await assert.rejects(
        tempoGatewayCall(big),
        /The Tempo request is too large for the gateway \(over 1 MiB\)\./,
      );
      assert.equal(seen.length, 3);
    } else {
      await assert.rejects(
        tempoGatewayCall(list),
        /The gateway does not forward Tempo requests; update the gateway\./,
      );
      assert.equal(seen.length, 0);
    }
    await link.close();
    open.splice(open.indexOf(link), 1);
    // Closing the link (shutdown) uninstalls its port.
    assert.equal(tempoGatewayPort(), undefined);
  }
});

test("github.api with credential pat: sent to a 1.7 edge; never to a 1.6 edge, whose link gets no PAT config (Task-1566 V5)", async () => {
  const { githubGatewayPatConfig } = await import("./remoteGithub.ts");
  const { githubRequest } = await import("./githubClient.ts");
  const { encodeGithubApiAnswer } = await import("./gateway/clientMethods.ts");
  for (const version of ["gateway-client/1.7", "gateway-client/1.6"]) {
    const seen: Array<{ path: unknown; credential: unknown }> = [];
    const edge = await stubEdge(
      {
        [CLIENT_METHODS.githubApi]: (payload) => {
          const request = payload.json as Record<string, unknown>;
          seen.push({ path: request.path, credential: request.credential });
          return Promise.resolve(
            encodeGithubApiAnswer({
              status: 200,
              headers: {},
              body:
                request.path === "/user/installations"
                  ? JSON.stringify({ installations: [] })
                  : "{}",
              login: "octo-user",
            }),
          );
        },
      },
      version,
    );
    const link = linkTo(edge.socketPath);
    // Before the first connect the edge's version is unknown.
    const early = githubGatewayPatConfig();
    assert.ok(early);
    assert.equal(await link.ready, true);
    await vi.waitFor(() =>
      assert.ok(seen.some((r) => r.path === "/user/installations")),
    );
    if (version.endsWith("1.7")) {
      const pat = githubGatewayPatConfig();
      assert.ok(pat);
      await githubRequest(pat, "GET", "/repos/gamma/web");
      assert.deepEqual(seen.at(-1), {
        path: "/repos/gamma/web",
        credential: "pat",
      });
    } else {
      assert.equal(githubGatewayPatConfig(), null);
      // A config taken before the connect is refused by the link itself.
      await assert.rejects(
        githubRequest(early, "GET", "/repos/gamma/web"),
        /does not forward GitHub requests with its personal access token/,
      );
      assert.ok(!seen.some((r) => r.path === "/repos/gamma/web"));
    }
    assert.ok(
      seen.every((r) => r.credential === undefined || version.endsWith("1.7")),
    );
    await link.close();
    open.splice(open.indexOf(link), 1);
  }
});

// --- 1.14: the gateway's status for Settings (Task-1631, Task-1464) ----------

const STATUS_SENTINEL = "FAKE-T1631-EDGE-TEXT-SENTINEL";

test("integrations.status for GitHub, Slack and Google: sent to a 1.14 edge; an older edge gets no request and answers outdated (Task-1631 AC5)", async () => {
  const { remoteGatewayStatusPort } = await import("./remoteIntegrations.ts");
  for (const version of [
    "gateway-client/1.14",
    "gateway-client/1.13",
    "gateway-client/1.6",
  ]) {
    const seen: unknown[] = [];
    const edge = await stubEdge(
      {
        [CLIENT_METHODS.integrationStatus]: (payload) => {
          const { integration } = payload.json as { integration: string };
          // The link reads Atlassian's status after every connect.
          if (integration === "atlassian")
            return Promise.resolve(
              encodeClientMessage({ connected: false, connectWith: "token" }),
            );
          seen.push(payload.json);
          return Promise.resolve(
            encodeClientMessage(
              integration === "github"
                ? { pat: { configured: true, login: "acme-dev" } }
                : integration === "slack"
                  ? { connected: true, teamName: "Acme" }
                  : { connected: true, email: "dev@example.test" },
            ),
          );
        },
      },
      version,
    );
    const link = linkTo(edge.socketPath);
    assert.equal(await link.ready, true);
    const port = remoteGatewayStatusPort()!;
    const answers = [
      await port.githubPat(true),
      await port.slack(),
      await port.google(),
    ];
    if (version.endsWith("1.14")) {
      assert.deepEqual(answers, [
        { state: "connected", login: "acme-dev" },
        { state: "connected", teamName: "Acme" },
        { state: "connected", email: "dev@example.test" },
      ]);
      assert.deepEqual(seen, [
        { integration: "github", check: true },
        { integration: "slack", check: false },
        { integration: "google", check: false },
      ]);
    } else {
      // 1.7 added the PAT route: a 1.13 edge still routes GitHub work through
      // its token, a 1.6 edge does not.
      assert.deepEqual(answers, [
        { state: "outdated", patRoute: version.endsWith("1.13") },
        { state: "outdated" },
        { state: "outdated" },
      ]);
      assert.deepEqual(seen, []);
    }
    await link.close();
    open.splice(open.indexOf(link), 1);
    assert.equal(remoteGatewayStatusPort(), undefined);
  }
});

test("integrations.status: each refusal is a closed reason and a malformed answer gateway_unavailable; the edge's text never passes (Task-1631 AC6)", async () => {
  const { remoteGatewayStatusPort } = await import("./remoteIntegrations.ts");
  let answer: () => Promise<{ json?: unknown }> = () =>
    Promise.resolve(encodeClientMessage({}));
  const edge = await stubEdge({
    [CLIENT_METHODS.integrationStatus]: () => answer(),
  });
  const logs: string[] = [];
  const link = startGatewayClientLink({
    socketPath: edge.socketPath,
    relayPort: 1,
    log: (line) => logs.push(line),
  });
  open.push(link);
  assert.equal(await link.ready, true);
  const port = remoteGatewayStatusPort()!;
  const results: unknown[] = [];
  for (const [code, reason] of [
    ["vault_locked", "vault_locked"],
    ["vault_unavailable", "vault_unavailable"],
    ["integration_unreachable", "unreachable"],
    ["integration_busy", "busy"],
    ["tools_unavailable", "not_served"],
    ["integration_rejected", "gateway_unavailable"],
    ["invalid_params", "gateway_unavailable"],
  ] as const) {
    answer = () => Promise.reject(new WorkerMethodError(code, STATUS_SENTINEL));
    const unavailable = { state: "unavailable", reason };
    for (const result of [
      await port.githubPat(false),
      await port.slack(),
      await port.google(),
      await port.forgejo(true),
      await port.apiKey("context7", true),
      await port.apiKey("brave", true),
    ]) {
      results.push(result);
      assert.deepEqual(result, unavailable, code);
    }
  }
  for (const json of [
    { pat: { configured: true, login: "a".repeat(40) } },
    { pat: { configured: true, login: "acme", problem: STATUS_SENTINEL } },
    { connected: true, teamName: STATUS_SENTINEL.repeat(20) },
  ]) {
    answer = () => Promise.resolve(encodeClientMessage(json));
    const result =
      "pat" in json ? await port.githubPat(true) : await port.slack();
    results.push(result);
    assert.deepEqual(result, {
      state: "unavailable",
      reason: "gateway_unavailable",
    });
  }
  // A record the vault could not read is a reason, not a connection problem;
  // invalid and rejected are the connection's.
  answer = () =>
    Promise.resolve(
      encodeClientMessage({ connected: false, problem: "vault_locked" }),
    );
  assert.deepEqual(await port.slack(), {
    state: "unavailable",
    reason: "vault_locked",
  });
  answer = () =>
    Promise.resolve(
      encodeClientMessage({ connected: false, problem: "rejected" }),
    );
  assert.deepEqual(await port.google(), {
    state: "problem",
    problem: "rejected",
  });
  // The Settings status built from it carries none of the edge's text.
  answer = () =>
    Promise.reject(new WorkerMethodError("vault_locked", STATUS_SENTINEL));
  updateSlackSettings({ enabled: true });
  const { testSlackSettings } = await import("./slackSettings.ts");
  const status = await testSlackSettings();
  assert.deepEqual(status.gateway, {
    state: "unavailable",
    reason: "vault_locked",
  });
  results.push(status);
  for (const text of [...results.map((r) => JSON.stringify(r)), ...logs])
    assert.ok(!text.includes(STATUS_SENTINEL), text);
});

// --- 1.15: instance hello and the three credential checks (Task-1632) -------

function forgejoHello(instance: unknown): StubHandler {
  return async () =>
    encodeClientMessage({
      clientId: "c-stub",
      userId: "u-stub",
      forgejoInstance: instance,
    });
}

test("hello uses the gateway's minor and never reads an old or malformed instance", async () => {
  const { remoteGatewayStatusPort } = await import("./remoteIntegrations.ts");
  const remember = vi.spyOn(forgejoSettings, "rememberGatewayForgejoInstance");
  const forget = vi.spyOn(forgejoSettings, "forgetGatewayForgejoInstance");
  forgejoSettings.updateForgejoSettings({
    enabled: true,
    baseUrl: "https://old.test",
  });
  try {
    for (const [version, instance, expected, source] of [
      ["1.15", "https://g.test", "https://g.test", "gateway"],
      ["1.15", "http://malformed.test", "https://g.test", "gateway"],
      ["1.14", "https://ignored.test", "https://old.test", "local"],
      ["1.15", null, "", "gateway"],
    ] as const) {
      remember.mockClear();
      forget.mockClear();
      const seen: unknown[] = [];
      const logs: string[] = [];
      const edge = await stubEdge(
        {
          [CLIENT_METHODS.hello]: forgejoHello(instance),
          [CLIENT_METHODS.integrationStatus]: async (payload) => {
            const { integration } = payload.json as { integration: string };
            if (integration === "atlassian")
              return encodeClientMessage({ connected: false });
            seen.push(payload.json);
            return encodeClientMessage(
              integration === "forgejo"
                ? { token: { configured: true, login: "alice" } }
                : { key: { configured: true } },
            );
          },
        },
        `gateway-client/${version}`,
      );
      const link = startGatewayClientLink({
        socketPath: edge.socketPath,
        relayPort: 1,
        log: (msg) => logs.push(msg),
      });
      open.push(link);
      assert.equal(await link.ready, true);
      assert.equal(forgejoSettings.getForgejoBaseUrl(), expected);
      assert.equal(forgejoSettings.getForgejoSettings().baseUrlFrom, source);
      const port = remoteGatewayStatusPort()!;
      const results = [
        await port.forgejo(true),
        await port.apiKey("context7", true),
        await port.apiKey("brave", true),
      ];
      if (version === "1.14") {
        assert.deepEqual(forget.mock.calls, [[]]);
        assert.deepEqual(remember.mock.calls, []);
        assert.deepEqual(seen, []);
        assert.deepEqual(
          results,
          Array.from({ length: 3 }, () => ({ state: "outdated" })),
        );
      } else {
        if (instance === "http://malformed.test") {
          assert.deepEqual(remember.mock.calls, []);
          assert.ok(
            logs.some((msg) =>
              msg.includes("did not name a valid Forgejo instance"),
            ),
          );
          assert.ok(logs.every((msg) => !msg.includes("malformed.test")));
        } else {
          assert.deepEqual(remember.mock.calls, [[instance ?? ""]]);
        }
        assert.deepEqual(forget.mock.calls, []);
        assert.deepEqual(
          seen,
          ["forgejo", "context7", "brave"].map((integration) => ({
            integration,
            check: true,
          })),
        );
        assert.deepEqual(results, [
          { state: "connected", login: "alice" },
          { state: "connected" },
          { state: "connected" },
        ]);
      }
      await link.close();
      open.splice(open.indexOf(link), 1);
    }
  } finally {
    remember.mockRestore();
    forget.mockRestore();
    forgejoSettings.forgetGatewayForgejoInstance();
  }
});

test("Forgejo and keyed malformed answers and refusals become closed Settings status", async () => {
  const { remoteGatewayStatusPort } = await import("./remoteIntegrations.ts");
  const { testContext7Settings, updateContext7Settings } =
    await import("./context7Settings.ts");
  const { testBraveSettings, updateBraveSettings } =
    await import("./braveSettings.ts");
  let answer: StubHandler = async () => ({});
  const edge = await stubEdge({
    [CLIENT_METHODS.hello]: forgejoHello(null),
    [CLIENT_METHODS.integrationStatus]: (payload, signal) => {
      const { integration } = payload.json as { integration: string };
      if (integration === "atlassian")
        return Promise.resolve(encodeClientMessage({ connected: false }));
      return answer(payload, signal);
    },
  });
  const logs: string[] = [];
  const link = startGatewayClientLink({
    socketPath: edge.socketPath,
    relayPort: 1,
    log: (msg) => logs.push(msg),
  });
  open.push(link);
  assert.equal(await link.ready, true);
  const port = remoteGatewayStatusPort()!;
  const unavailable = { state: "unavailable", reason: "gateway_unavailable" };
  for (const token of [
    { configured: true, login: `${STATUS_SENTINEL} invalid` },
    { configured: true, problem: STATUS_SENTINEL },
    STATUS_SENTINEL,
  ]) {
    answer = async () => encodeClientMessage({ token });
    assert.deepEqual(await port.forgejo(true), unavailable);
  }
  for (const service of ["context7", "brave"] as const) {
    answer = async () => encodeClientMessage({});
    assert.deepEqual(await port.apiKey(service, true), unavailable);
    answer = async () =>
      encodeClientMessage({
        key: { configured: true, problem: STATUS_SENTINEL },
      });
    assert.deepEqual(await port.apiKey(service, true), unavailable);
  }
  answer = async () => {
    throw new WorkerMethodError(STATUS_SENTINEL, STATUS_SENTINEL);
  };
  assert.deepEqual(await port.forgejo(true), unavailable);
  answer = async () => {
    throw new WorkerMethodError("vault_locked", STATUS_SENTINEL);
  };
  forgejoSettings.updateForgejoSettings({ enabled: true });
  updateContext7Settings({ enabled: true });
  updateBraveSettings({ enabled: true });
  for (const result of [
    await forgejoSettings.testForgejoSettings(),
    await testContext7Settings(),
    await testBraveSettings(),
  ]) {
    const { checkedAt, ...status } = result;
    assert.equal(typeof checkedAt, "number");
    assert.deepEqual(status, {
      ok: false,
      message: "Could not check your gateway.",
      gateway: { state: "unavailable", reason: "vault_locked" },
    });
  }
  assert.ok(logs.every((msg) => !msg.includes(STATUS_SENTINEL)));
  forgejoSettings.forgetGatewayForgejoInstance();
});

test("a failed instance cache write retries on the next identical hello and survives reload", async () => {
  forgejoSettings.forgetGatewayForgejoInstance();
  forgejoSettings.updateForgejoSettings({
    enabled: true,
    baseUrl: "https://old.test",
    token: "forgejo-local-fixture",
  });
  const path = join(DATA_DIR, "settings", "forgejo.json");
  const blocked = `${path}.tmp`;
  mkdirSync(blocked);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const edge = await stubEdge({
    [CLIENT_METHODS.hello]: forgejoHello("https://g.test"),
  });
  const link = linkTo(edge.socketPath);
  try {
    assert.equal(await link.ready, true);
    assert.equal(forgejoSettings.getForgejoBaseUrl(), "https://g.test");
    assert.equal(
      Object.hasOwn(JSON.parse(readFileSync(path, "utf8")), "gatewayBaseUrl"),
      false,
    );
    assert.deepEqual(warning.mock.calls, [
      ["[forgejo-settings] could not save the remembered gateway instance"],
    ]);
    rmSync(blocked, { recursive: true });
    edge.connections[0]!.end("force the next hello");
    await vi.waitFor(
      () => {
        assert.equal(
          JSON.parse(readFileSync(path, "utf8")).gatewayBaseUrl,
          "https://g.test",
        );
      },
      { timeout: 8_000 },
    );
    assert.equal(edge.connections.length, 2);
    await link.close();
    open.splice(open.indexOf(link), 1);
    await vi.dynamicImportSettled();
    vi.resetModules();
    const reloaded = await import("./forgejoSettings.ts");
    const { installRemoteForgejo } = await import("./remoteForgejo.ts");
    assert.equal(reloaded.getForgejoBaseUrl(), "https://old.test");
    const gateway = installRemoteForgejo({
      call: () => Promise.reject(new Error("unreachable")),
    });
    try {
      assert.equal(reloaded.getForgejoBaseUrl(), "https://g.test");
      assert.equal(reloaded.getForgejoSettings().baseUrlFrom, "gateway");
      assert.equal(reloaded.getForgejoSettings().tokenConfigured, true);
    } finally {
      gateway.uninstall();
    }
  } finally {
    warning.mockRestore();
    rmSync(blocked, { force: true, recursive: true });
  }
});

/**
 * The vault as its own process (plan Task-1394): an edge with a remote vault
 * over `gateway-vault/1.0` on loopback mutual TLS, both in this process,
 * against fake upstreams. Token files live only in the vault's state
 * directory. Every value is fake.
 */
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import { X509Certificate, generateKeyPairSync } from "node:crypto";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  CLAUDE_ACCESS,
  CLAUDE_PATH,
  CODEX_ACCESS,
  CODEX_ACCOUNT,
  CODEX_PATH,
  fakeClaudeStream,
  fakeCodexStream,
  modelRequest,
  startFakeUpstreams,
  type FakeUpstreams,
} from "../test/gatewayFixtures.ts";
import { makeShortSocketDir } from "../test/shortSocketDir.ts";
import { encodeControlFrame, encodeMessage } from "../workerProtocol/codec.ts";
import {
  WorkerConnection,
  WorkerRequestError,
} from "../workerProtocol/connection.ts";
import { socketEndpoint } from "../workerProtocol/unixSocketTransport.ts";
import { startGateway, type RunningGateway } from "./gateway.ts";
import type { LeaseProvider } from "./leases.ts";
import { loginChildDriver } from "./loginChild.ts";
import { refusalText } from "./refusals.ts";
import { openRecord, parseSealedRecord, softwareEcdh } from "./sealedRecord.ts";
import { recipientOf, sealExisting, writeRecipients } from "./sealedStore.ts";
import { askVaultControl } from "./vaultControl.ts";
import { createRemoteVault, type RemoteVault } from "./remoteVault.ts";
import {
  createLoginManager,
  type LoginActor,
  type LoginEvent,
} from "./logins.ts";
import type { GatewayProfile, LoginProfile } from "./profiles.ts";
import { EMPTY_COMPAT_ENDPOINT } from "./compatEndpoint.ts";
import {
  GATEWAY_VAULT_PROTOCOL,
  GATEWAY_VAULT_VERSION,
  LOGIN_CREDENTIAL_FILE,
  VAULT_METHODS,
  isPinnedPeer,
} from "./vaultMethods.ts";
import type { CodexRenewPort } from "./renewal.ts";
import type { LoginDrivers, LoginRun } from "./vaultPort.ts";
import { startVaultServer, type RunningVaultServer } from "./vaultServer.ts";
import {
  edgeTlsFor,
  issueClientCertificate,
  selfSignedIdentity,
  type PinnedIdentity,
} from "./x509.ts";

const root = makeShortSocketDir();
let upstreams: FakeUpstreams;
let vaultId: PinnedIdentity;
let edgeId: PinnedIdentity;
let vaultTrust: Pick<tls.ConnectionOptions, "ca" | "checkServerIdentity">;
let clientCa: string;
const open: { close(): unknown }[] = [];

beforeAll(async () => {
  upstreams = await startFakeUpstreams({
    claude: fakeClaudeStream("hi"),
    codex: fakeCodexStream("hello"),
  });
  // Use real CA verification for raw connections instead of trusting a
  // self-signed leaf as its own CA. The regular vault link still pins leaves.
  const issuer = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
  vaultId = { keyPem: issuer.serverKeyPem, certPem: issuer.serverCertPem };
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  edgeId = {
    keyPem: key.privateKey.export({ format: "pem", type: "pkcs8" }) as string,
    certPem: issueClientCertificate(
      issuer,
      "pandeck-gateway-edge",
      key.publicKey,
    ).certificatePem,
  };
  clientCa = issuer.caCertPem;
  const vaultPin = new X509Certificate(vaultId.certPem).fingerprint256;
  vaultTrust = {
    ca: issuer.caCertPem,
    checkServerIdentity: (host, peer) =>
      tls.checkServerIdentity(host, peer) ??
      (peer.fingerprint256 === vaultPin
        ? undefined
        : new Error("unexpected fixture vault certificate")),
  };
});

afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

afterAll(async () => {
  await upstreams.close();
  rmSync(root, { recursive: true, force: true });
});

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const expires = () => Date.now() + 3_600_000;

/** A token file of `kind` for `accountId` in the vault's accounts. */
function writeAccountFile(
  vaultDir: string,
  kind: LeaseProvider,
  accountId: string,
): string {
  const file = join(
    vaultDir,
    "accounts",
    accountId,
    LOGIN_CREDENTIAL_FILE[kind],
  );
  mkdirSync(join(vaultDir, "accounts", accountId), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      kind === "claude"
        ? {
            claudeAiOauth: { accessToken: CLAUDE_ACCESS, expiresAt: expires() },
          }
        : {
            "openai-codex": {
              type: "oauth",
              access: CODEX_ACCESS,
              accountId: CODEX_ACCOUNT,
              expires: expires(),
            },
          },
    ),
  );
  return file;
}

interface Vault extends RunningVaultServer {
  dir: string;
  lines: string[];
}

async function vault(
  options: {
    dir?: string;
    port?: number;
    peer?: PinnedIdentity;
    self?: PinnedIdentity;
    drivers?: LoginDrivers;
    loginTimeoutMs?: number;
    loginSettleGraceMs?: number;
    controlSocket?: string;
    renewCodex?: CodexRenewPort;
  } = {},
): Promise<Vault> {
  const dir = options.dir ?? mkdtempSync(join(root, "vault-"));
  const lines: string[] = [];
  const self = options.self ?? vaultId;
  const running = await startVaultServer({
    stateDir: dir,
    port: options.port ?? 0,
    tls: {
      keyPem: self.keyPem,
      certPem: self.certPem,
      peerCertPem: (options.peer ?? edgeId).certPem,
    },
    ...(options.drivers ? { loginDrivers: options.drivers } : {}),
    ...(options.loginTimeoutMs
      ? { loginTimeoutMs: options.loginTimeoutMs }
      : {}),
    ...(options.loginSettleGraceMs
      ? { loginSettleGraceMs: options.loginSettleGraceMs }
      : {}),
    ...(options.controlSocket ? { controlSocket: options.controlSocket } : {}),
    ...(options.renewCodex ? { renewCodex: options.renewCodex } : {}),
    log: (line) => lines.push(line),
  });
  open.push(running);
  return Object.assign(running, { dir, lines });
}

const linkTls = (
  self: PinnedIdentity = edgeId,
  peer: PinnedIdentity = vaultId,
) => ({
  keyPem: self.keyPem,
  certPem: self.certPem,
  peerCertPem: peer.certPem,
});

async function edge(
  vaultPort: number,
): Promise<RunningGateway & { lines: string[] }> {
  const lines: string[] = [];
  const gw = await startGateway({
    stateDir: mkdtempSync(join(root, "edge-")),
    upstreams: upstreams.overrides,
    clients: {},
    vault: { host: "127.0.0.1", port: vaultPort, tls: linkTls() },
    log: (line) => lines.push(line),
  });
  open.push(gw);
  gw.clients!.registry.addUser("u1");
  return Object.assign(gw, { lines });
}

/** Registers a login account on the edge and grants it a lease. */
function account(
  gw: RunningGateway,
  id: string,
  provider: LeaseProvider,
  tokenFile: string,
): string {
  gw.clients!.putAccount({
    id,
    provider,
    name: id,
    enabled: true,
    tokenFile,
    userId: "u1",
  });
  return gw.leases.grant(
    { profileId: id, provider, tokenFile },
    { kind: "engine", owner: { workerId: "w1" } },
  ).token;
}

const linkUp = (gw: { lines: string[] }) => () =>
  gw.lines.some((line) => line.startsWith("vault link up"));

test("an edge with a remote vault forwards Claude and Codex requests", async () => {
  const v = await vault();
  const claudeFile = writeAccountFile(v.dir, "claude", "claude-a");
  const codexFile = writeAccountFile(v.dir, "openai-codex", "codex-a");
  const gw = await edge(v.port);
  await until(linkUp(gw), "the vault link");
  const claudeToken = account(gw, "claude-a", "claude", claudeFile);
  const codexToken = account(gw, "codex-a", "openai-codex", codexFile);

  const claude = await modelRequest(gw.port, CLAUDE_PATH, claudeToken);
  assert.equal(claude.status, 200);
  assert.equal(
    upstreams.anthropic.at(-1)?.headers.authorization,
    `Bearer ${CLAUDE_ACCESS}`,
  );
  const codex = await modelRequest(gw.port, CODEX_PATH, codexToken);
  assert.equal(codex.status, 200);
  const seen = upstreams.chatgpt.at(-1)!.headers;
  assert.equal(seen.authorization, `Bearer ${CODEX_ACCESS}`);
  assert.equal(seen["chatgpt-account-id"], CODEX_ACCOUNT);

  // The vault mirrored both inputs and saved them.
  const saved = JSON.parse(
    readFileSync(join(v.dir, "vault-inputs.json"), "utf8"),
  ) as { profiles: { id: string }[]; liveLeases: string[] };
  assert.deepEqual(saved.profiles.map((p) => p.id).sort(), [
    "claude-a",
    "codex-a",
  ]);
  assert.deepEqual(saved.liveLeases.sort(), ["claude-a", "codex-a"]);
  for (const line of [...gw.lines, ...v.lines]) {
    assert.ok(!line.includes(CLAUDE_ACCESS), line);
    assert.ok(!line.includes(CODEX_ACCESS), line);
  }
});

test("login metadata updates refresh the remote vault's profiles without sending compatible metadata", async () => {
  const v = await vault();
  const tokenFile = writeAccountFile(v.dir, "claude", "claude-a");
  const gw = await edge(v.port);
  await until(linkUp(gw), "the vault link");
  const clients = gw.clients!;
  account(gw, "claude-a", "claude", tokenFile);
  clients.putAccount({
    userId: "u1",
    id: "openai-compatible-a",
    provider: "openai-compatible",
    name: "Compatible",
    enabled: true,
    endpoint: EMPTY_COMPAT_ENDPOINT,
  });
  clients.userOperations.updateAccount("u1", "openai-compatible-a", {
    name: "Updated compatible",
  });
  clients.userOperations.updateAccount("u1", "claude-a", {
    name: "Updated login",
    enabled: false,
  });
  const file = join(v.dir, "vault-inputs.json");
  const profiles = (): GatewayProfile[] =>
    existsSync(file)
      ? (
          JSON.parse(readFileSync(file, "utf8")) as {
            profiles: GatewayProfile[];
          }
        ).profiles
      : [];
  await until(
    () => profiles().some((p) => p.name === "Updated login"),
    "updated login in vault inputs",
  );
  assert.deepEqual(profiles(), [
    {
      id: "claude-a",
      provider: "claude",
      name: "Updated login",
      enabled: false,
      tokenFile,
    },
  ]);
  // The vault logs discarded profiles, so a filter on the vault's side alone
  // would not pass this assertion.
  assert.ok(!v.lines.some((line) => line.startsWith("inputs:")));
});

test("1424 AC13: a machine lease reaches the remote vault's live leases, and leaves them on revoke", async () => {
  const v = await vault();
  const claudeFile = writeAccountFile(v.dir, "claude", "claude-a");
  const gw = await edge(v.port);
  await until(linkUp(gw), "the vault link");
  gw.clients!.putAccount({
    id: "claude-a",
    provider: "claude",
    name: "claude-a",
    enabled: true,
    tokenFile: claudeFile,
    userId: "u1",
  });
  const liveLeases = (): string[] =>
    (
      JSON.parse(readFileSync(join(v.dir, "vault-inputs.json"), "utf8")) as {
        liveLeases: string[];
      }
    ).liveLeases;
  const selected = gw.clients!.machinePool.select("u1", {
    clientId: "c_machine",
    provider: "claude",
    keyHash: null,
  });
  assert.ok(selected.ok);
  assert.equal(gw.leases.kindOf(selected.selection.leaseId), "machine");
  await until(
    () => liveLeases().includes("claude-a"),
    "the machine lease in the vault's inputs",
  );
  gw.leases.revokeWhere(
    (record) => record.owner.clientId === "c_machine",
    "session-ended",
  );
  await until(
    () => !liveLeases().includes("claude-a"),
    "the revoked machine lease out of the vault's inputs",
  );
});

test("link down answers the marked vault-unavailable refusal; a restarted vault serves again", async () => {
  const v = await vault();
  const claudeFile = writeAccountFile(v.dir, "claude", "claude-a");
  const gw = await edge(v.port);
  await until(linkUp(gw), "the vault link");
  const token = account(gw, "claude-a", "claude", claudeFile);
  assert.equal((await modelRequest(gw.port, CLAUDE_PATH, token)).status, 200);

  await v.close();
  open.splice(open.indexOf(v), 1);
  await until(
    () => gw.lines.some((line) => line.startsWith("vault link ended")),
    "the link to end",
  );
  const before = upstreams.anthropic.length;
  const down = await modelRequest(gw.port, CLAUDE_PATH, token);
  assert.equal(down.status, 503);
  assert.match(down.text, /Pandeck gateway:/);
  assert.ok(
    down.text.includes(refusalText({ case: "vault-unavailable" })),
    down.text,
  );
  assert.equal(upstreams.anthropic.length, before);

  // The restarted vault keeps the mirrored inputs; the edge redials.
  const again = await vault({ dir: v.dir, port: v.port });
  await until(
    () => again.lines.includes("edge connected"),
    "the edge to reconnect",
  );
  await until(
    () =>
      gw.lines.filter((line) => line.startsWith("vault link up")).length === 2,
    "the link up again",
  );
  assert.equal((await modelRequest(gw.port, CLAUDE_PATH, token)).status, 200);
});

test("the vault refuses a binding outside its accounts directory", async () => {
  const v = await vault();
  const gw = await edge(v.port);
  await until(linkUp(gw), "the vault link");
  // A valid credential, but not the vault's to keep.
  const outside = join(
    mkdtempSync(join(root, "outside-")),
    ".credentials.json",
  );
  writeFileSync(
    outside,
    JSON.stringify({
      claudeAiOauth: { accessToken: CLAUDE_ACCESS, expiresAt: expires() },
    }),
  );
  const token = account(gw, "claude-x", "claude", outside);
  const before = upstreams.anthropic.length;
  const refused = await modelRequest(gw.port, CLAUDE_PATH, token);
  assert.equal(refused.status, 403);
  assert.ok(refused.text.includes(refusalText({ case: "forbidden" })));
  assert.equal(upstreams.anthropic.length, before);
  await until(
    () => v.lines.some((line) => line.includes("profiles not kept")),
    "the vault to drop the profile",
  );
});

test("the link's pin: exactly the pinned certificate, inside its dates, else refused", () => {
  const cert = new X509Certificate(edgeId.certPem);
  const peer = (presented: object) => ({
    getPeerCertificate: () => presented as tls.PeerCertificate,
  });
  const pinned = {
    fingerprint256: cert.fingerprint256,
    valid_from: cert.validFrom,
    valid_to: cert.validTo,
  };
  const now = Date.now();
  assert.equal(isPinnedPeer(peer(pinned), cert.fingerprint256, now), true);
  // No certificate, another one, expired, not yet valid.
  assert.equal(isPinnedPeer(peer({}), cert.fingerprint256, now), false);
  assert.equal(
    isPinnedPeer(
      peer({ ...pinned, fingerprint256: "AA:BB" }),
      cert.fingerprint256,
      now,
    ),
    false,
  );
  assert.equal(
    isPinnedPeer(
      peer(pinned),
      cert.fingerprint256,
      Date.parse(cert.validTo) + 1000,
    ),
    false,
  );
  assert.equal(
    isPinnedPeer(
      peer(pinned),
      cert.fingerprint256,
      Date.parse(cert.validFrom) - 1000,
    ),
    false,
  );
});

test("an unpinned client or server certificate is refused", async () => {
  // Self-signed with the same subject as the pinned one: only the pin differs.
  const stranger = selfSignedIdentity("pandeck-gateway-edge", "client");
  const v = await vault();
  const deps = {
    profiles: () => [],
    liveLeases: () => [],
    report: () => {},
    log: () => {},
  };
  // The edge's certificate is not the one the vault pins.
  const unpinnedClient = createRemoteVault(
    { host: "127.0.0.1", port: v.port, tls: linkTls(stranger) },
    deps,
  );
  open.push(unpinnedClient);
  // The vault's certificate is not the one the edge pins.
  const otherVault = selfSignedIdentity("pandeck-gateway-vault", "server", [
    "127.0.0.1",
  ]);
  const unpinnedServer = createRemoteVault(
    { host: "127.0.0.1", port: v.port, tls: linkTls(edgeId, otherVault) },
    deps,
  );
  open.push(unpinnedServer);
  await until(
    () => v.lines.some((line) => line.startsWith("edge connection refused")),
    "the vault to refuse",
  );
  await delay(300);
  assert.equal(unpinnedClient.connected(), false);
  assert.equal(unpinnedServer.connected(), false);
  assert.ok(!v.lines.includes("edge connected"));
  const credential = await unpinnedServer.credentialFor({
    profileId: "claude-a",
    provider: "claude",
    tokenFile: join(v.dir, "accounts", "claude-a", ".credentials.json"),
  });
  assert.deepEqual(credential, {
    ok: false,
    refusal: { case: "vault-unavailable" },
  });
  // No client certificate at all: the pin refuses it before any frame.
  const unpinned = () =>
    v.lines.filter((line) => line.endsWith("unpinned certificate")).length;
  const before = unpinned();
  const bare = tls.connect({
    host: "127.0.0.1",
    port: v.port,
    ...vaultTrust,
  });
  bare.on("error", () => {});
  let received = 0;
  bare.on("data", (chunk: Buffer) => (received += chunk.length));
  await new Promise((resolve) => bare.once("close", resolve));
  assert.equal(unpinned(), before + 1);
  assert.equal(received, 0, "the vault answered an unpinned peer");
  assert.ok(!v.lines.includes("edge connected"));
});

test("a login runs on the vault through the link: events, input, cancel, withdraw", async () => {
  const cancelled: string[] = [];
  /** Settles a driver from the test, as the user's approval would. */
  const finishers = new Map<string, (token: string) => void>();
  const fakeClaude: NonNullable<LoginDrivers["claude"]> = (dir, events) => {
    let settle!: { resolve: () => void; reject: (err: Error) => void };
    const done = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject };
    });
    const finish = (token: string) => {
      writeFileSync(
        join(dir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: { accessToken: token, expiresAt: expires() },
        }),
      );
      settle.resolve();
    };
    finishers.set(dir, finish);
    events.output("Paste code: ");
    events.url("https://claude.example/oauth");
    return {
      input: (text) => finish(`claude-${text}`),
      // Records the cancel but finishes anyway: only withdrawal stops it.
      cancel: () => cancelled.push(dir),
      done,
    };
  };
  const v = await vault({ drivers: { claude: fakeClaude } });
  const accounts = new Map<string, string>();
  const remote: RemoteVault = createRemoteVault(
    { host: "127.0.0.1", port: v.port, tls: linkTls() },
    {
      profiles: () =>
        [...accounts].map(([id, tokenFile]) => ({
          id,
          provider: "claude" as const,
          name: id,
          enabled: true,
          tokenFile,
        })),
      liveLeases: () => [],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  await until(remote.connected, "the vault link");
  assert.equal(
    remote.login(
      {
        kind: "openai-codex",
        accountId: "x",
        tokenFile: "/x",
        commit: () => true,
      },
      { output() {}, url() {}, code() {} },
    ),
    undefined,
  );

  const start = (accountId: string) => {
    const tokenFile = remote.newTokenFile("claude", accountId);
    accounts.set(accountId, tokenFile);
    remote.inputsChanged();
    const seen: string[] = [];
    const run = remote.login(
      { kind: "claude", accountId, tokenFile, commit: () => true },
      {
        output: (text) => seen.push(`output:${text}`),
        url: (url) => seen.push(`url:${url}`),
        code: (code) => seen.push(`code:${code}`),
      },
    ) as LoginRun;
    assert.ok(run);
    return { run, seen, tokenFile };
  };

  // Events and input: the credential lands in the vault's token file.
  const a = start("claude-a");
  await until(() => a.seen.length === 2, "the login's events");
  assert.deepEqual(a.seen, [
    "output:Paste code: ",
    "url:https://claude.example/oauth",
  ]);
  assert.ok(a.tokenFile.startsWith(join(v.dir, "accounts")));
  a.run.input("abc");
  await a.run.done;
  assert.match(readFileSync(a.tokenFile, "utf8"), /claude-abc/);

  // Cancel withdraws: a driver that finishes anyway commits nothing.
  const b = start("claude-b");
  await until(() => b.seen.length === 2, "the second login's events");
  b.run.cancel();
  await until(() => cancelled.length === 1, "the cancel to reach the driver");
  finishers.get(cancelled[0]!)!("late");
  await assert.rejects(b.run.done, /cancelled/);
  assert.equal(existsSync(b.tokenFile), false);
});

// --- review fixes (C1-C5) ---------------------------------------------------

const SENTINEL = "access_token=sentinel-c3";

/** A raw TLS socket with the pinned edge certificate, past the handshake. */
async function rawEdge(port: number): Promise<tls.TLSSocket> {
  const socket = tls.connect({
    host: "127.0.0.1",
    port,
    key: edgeId.keyPem,
    cert: edgeId.certPem,
    ...vaultTrust,
  });
  socket.on("error", () => {});
  socket.resume();
  await new Promise((resolve) => socket.once("secureConnect", resolve));
  socket.write(
    encodeControlFrame({
      type: "hello",
      workerId: "raw",
      version: GATEWAY_VAULT_VERSION,
    }),
  );
  return socket;
}

const closed = (socket: net.Socket) =>
  new Promise<void>((resolve) => {
    if (socket.destroyed) resolve();
    else socket.once("close", () => resolve());
  });

/**
 * One fake Claude driver per test: input finishes the login. With
 * `holdCancel`, a cancel settles nothing until `release()`, after which every
 * cancel settles at once.
 */
function claudeDriver({ holdCancel = false }: { holdCancel?: boolean } = {}) {
  const cancelled: string[] = [];
  const held: (() => void)[] = [];
  let holding = holdCancel;
  const driver: NonNullable<LoginDrivers["claude"]> = (dir, events) => {
    let resolveDone!: () => void;
    let rejectDone!: (err: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    events.output("Paste code: ");
    return {
      input: (text) => {
        writeFileSync(
          join(dir, ".credentials.json"),
          JSON.stringify({
            claudeAiOauth: {
              accessToken: `claude-${text}`,
              expiresAt: expires(),
            },
          }),
        );
        resolveDone();
      },
      cancel: () => {
        cancelled.push(dir);
        const stop = () => rejectDone(new Error(`stopped ${SENTINEL}`));
        if (holding) held.push(stop);
        else stop();
      },
      done,
    };
  };
  const release = () => {
    holding = false;
    for (const stop of held.splice(0)) stop();
  };
  return { driver, cancelled, release };
}

/** A remote vault whose registry holds every account a login is started for. */
async function loginLink(v: Vault) {
  const accounts = new Map<string, string>();
  const remote = createRemoteVault(
    { host: "127.0.0.1", port: v.port, tls: linkTls() },
    {
      profiles: () =>
        [...accounts].map(([id, tokenFile]) => ({
          id,
          provider: "claude" as const,
          name: id,
          enabled: true,
          tokenFile,
        })),
      liveLeases: () => [],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  await until(remote.connected, "the vault link");
  const start = (accountId: string, commit: () => boolean = () => true) => {
    const tokenFile = remote.newTokenFile("claude", accountId);
    accounts.set(accountId, tokenFile);
    remote.inputsChanged();
    const run = remote.login(
      { kind: "claude", accountId, tokenFile, commit },
      { output() {}, url() {}, code() {} },
    )!;
    assert.ok(run);
    run.done.catch(() => {});
    return { run, tokenFile };
  };
  return { remote, start };
}

test("C1: the vault ends a link that streams a message over its bounds", async () => {
  const v = await vault();
  const socket = await rawEdge(v.port);
  // One request's data frames, 3 MiB in all, never completed.
  const frames = encodeMessage(
    "request",
    1,
    { method: "vault.hello" },
    { json: "x".repeat(3 * 1024 * 1024) },
  );
  for (const frame of frames.slice(0, -1)) socket.write(frame);
  await closed(socket);
  await until(
    () => v.lines.includes("edge disconnected (protocol)"),
    "the vault to end the link",
  );
  // Only that connection: an edge still connects and forwards.
  const claudeFile = writeAccountFile(v.dir, "claude", "claude-a");
  const gw = await edge(v.port);
  await until(linkUp(gw), "the vault link");
  const token = account(gw, "claude-a", "claude", claudeFile);
  assert.equal((await modelRequest(gw.port, CLAUDE_PATH, token)).status, 200);
});

test("C3: no peer text from a malformed frame or unknown method reaches logs or replies", async () => {
  const v = await vault();
  // A frame whose type is peer text.
  const socket = await rawEdge(v.port);
  const head = Buffer.from(JSON.stringify({ type: `SECRET?${SENTINEL}` }));
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(head.length, 0);
  prefix.writeUInt32BE(0, 4);
  await delay(50);
  socket.write(Buffer.concat([prefix, head]));
  await closed(socket);
  await until(
    () => v.lines.includes("edge disconnected (protocol)"),
    "the vault to end the link",
  );

  // An unknown method: the reply is fixed.
  const tlsSocket = tls.connect({
    host: "127.0.0.1",
    port: v.port,
    key: edgeId.keyPem,
    cert: edgeId.certPem,
    ...vaultTrust,
  });
  await new Promise((resolve) => tlsSocket.once("secureConnect", resolve));
  const connection = new WorkerConnection(socketEndpoint(tlsSocket), {
    handshake: { role: "worker", workerId: "raw" },
    protocol: GATEWAY_VAULT_PROTOCOL,
  });
  open.push({ close: () => connection.end("test done") });
  await assert.rejects(
    connection.request(`SECRET.${SENTINEL}`, { json: {} }),
    (err: unknown) =>
      err instanceof WorkerRequestError &&
      err.code === "unknown_method" &&
      !err.message.includes(SENTINEL),
  );
  for (const line of v.lines) assert.ok(!line.includes(SENTINEL), line);
});

test("C2: the vault installs a login's credential only on the edge's commit", async () => {
  const { driver } = claudeDriver();
  const v = await vault({ drivers: { claude: driver } });
  const { start } = await loginLink(v);
  const refused = start("claude-a", () => false);
  await delay(50);
  refused.run.input("abc");
  await assert.rejects(refused.run.done, /cancelled/);
  assert.equal(existsSync(refused.tokenFile), false);

  const committed = start("claude-b", () => true);
  await delay(50);
  committed.run.input("def");
  await committed.run.done;
  assert.match(readFileSync(committed.tokenFile, "utf8"), /claude-def/);
});

test("a remote cancel whose vault driver throws still refuses the credential commit", async () => {
  let settle!: () => void;
  const done = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let complete!: () => void;
  let cancelCalls = 0;
  const v = await vault({
    drivers: {
      claude(dir) {
        complete = () => {
          writeFileSync(
            join(dir, LOGIN_CREDENTIAL_FILE.claude),
            JSON.stringify({
              claudeAiOauth: {
                accessToken: CLAUDE_ACCESS,
                expiresAt: expires(),
              },
            }),
          );
          settle();
        };
        return {
          input() {},
          cancel() {
            if (++cancelCalls === 1) throw new Error("fixture cancel failed");
          },
          done,
        };
      },
    },
  });
  const { start } = await loginLink(v);
  // Settle without a credential on assertion failure, before either close.
  open.push({ close: settle });
  let commitAsks = 0;
  const login = start("claude-cancel-failed", () => {
    commitAsks++;
    return true;
  });
  login.run.cancel();
  await until(
    () => v.lines.includes(`${VAULT_METHODS.loginCancel}: failed`),
    "the vault's failed cancel request",
  );
  assert.equal(cancelCalls, 1);
  complete();
  await assert.rejects(login.run.done, { message: "The login was cancelled." });
  assert.throws(() => readFileSync(login.tokenFile), { code: "ENOENT" });
  assert.equal(commitAsks, 0, "the vault must refuse without asking the edge");
});

test("a login child's credential stays in its directory: ingested, the directory removed, never on the pipe", async () => {
  // The real child side (`loginChildEntry.ts`) over a fake driver, its stdout
  // copied to a file so the test can read what crossed the pipe.
  const pipeLog = join(root, `pipe-${Date.now()}.log`);
  const entry = join(root, `login-entry-${Date.now()}.ts`);
  writeFileSync(
    entry,
    `import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runLoginChild } from ${JSON.stringify(resolve("src/loginChildEntry.ts"))};
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string, ...rest: never[]) => {
  appendFileSync(${JSON.stringify(pipeLog)}, String(chunk));
  return write(chunk, ...rest);
}) as typeof process.stdout.write;
runLoginChild((configDir, events) => {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  events.output("Paste code: ");
  events.url("https://claude.example/oauth");
  return {
    input: (text) => {
      writeFileSync(
        join(configDir, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: { accessToken: "claude-" + text, expiresAt: ${expires()} },
        }),
      );
      finish();
    },
    cancel: () => {},
    done,
  };
});
`,
  );
  const v = await vault({
    drivers: {
      claude: loginChildDriver(
        { file: process.execPath, args: ["--import", "tsx", entry] },
        { log: () => {} },
      ),
    },
  });
  const { start } = await loginLink(v);
  const login = start("claude-child");
  await until(
    () => existsSync(pipeLog) && readFileSync(pipeLog, "utf8").includes("url"),
    "the child's events",
  );
  login.run.input("fake-child-code-1387");
  await login.run.done;
  assert.match(
    readFileSync(login.tokenFile, "utf8"),
    /claude-fake-child-code-1387/,
  );
  assert.deepEqual(readdirSync(join(v.dir, "login-tmp")), []);
  const pipe = readFileSync(pipeLog, "utf8");
  assert.match(pipe, /"type":"done","ok":true/);
  assert.equal(pipe.includes("fake-child-code-1387"), false);
}, 60_000);

test("C4: the vault runs one login per account, at most four, each with a deadline", async () => {
  const { driver, cancelled } = claudeDriver();
  const v = await vault({ drivers: { claude: driver }, loginTimeoutMs: 500 });
  const { start } = await loginLink(v);
  const first = start("claude-a");
  const again = start("claude-a");
  await assert.rejects(again.run.done, /cannot run that login/);
  const more = ["claude-b", "claude-c", "claude-d"].map((id) => start(id));
  const fifth = start("claude-e");
  await assert.rejects(fifth.run.done, /cannot run that login/);
  // The deadline cancels the four, withdrawn: none commits.
  for (const login of [first, ...more])
    await assert.rejects(login.run.done, /cancelled/);
  assert.equal(cancelled.length, 4);
  for (const line of v.lines) assert.ok(!line.includes(SENTINEL), line);
});

// --- take-over over the real link (Task-1402 B2, R1) ------------------------

const WAIT_MS = 400;

const linkActor = (
  kind: LoginActor["kind"],
  id: string,
  userId = "u1",
): LoginActor => ({ kind, id, userId, active: () => true });

/**
 * The edge's login manager over a real remote vault, and the vault's own
 * record of which account's driver started and settled, in order.
 */
async function managedLink(
  v: Vault,
  release: () => void,
  { uncertainHoldMs }: { uncertainHoldMs?: number } = {},
) {
  const profiles = new Map<string, LoginProfile>();
  const owners = new Map<string, string>();
  const removed: string[] = [];
  const events: { loginId: string; event: LoginEvent }[] = [];
  const remote = createRemoteVault(
    { host: "127.0.0.1", port: v.port, tls: linkTls() },
    {
      profiles: () => [...profiles.values()],
      liveLeases: () => [],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  await until(remote.connected, "the vault link");
  const manager = createLoginManager({
    vault: remote,
    profiles: { get: (id) => profiles.get(id) },
    ownerOf: (id) => owners.get(id),
    putAccount: ({ userId, ...profile }) => {
      profiles.set(profile.id, profile);
      owners.set(profile.id, userId);
      remote.inputsChanged();
    },
    removeAccount: (id) => {
      profiles.delete(id);
      owners.delete(id);
      removed.push(id);
      remote.inputsChanged();
    },
    send: (_actor, loginId, _accountId, event) =>
      events.push({ loginId, event }),
    log: () => {},
    successorWaitMs: WAIT_MS,
    ...(uncertainHoldMs !== undefined ? { uncertainHoldMs } : {}),
  });
  open.push({ close: () => manager.close() });
  // Released first, so nothing closes on a held driver.
  open.push({ close: release });
  /** The vault's start and end lines for the account, in order. */
  const vaultRecord = (accountId: string) =>
    v.lines
      .filter((line) => line.includes(`(account ${accountId}): `))
      .map((line) => (line.endsWith(": started") ? "start" : "end"));
  const lastState = (loginId: string) =>
    events
      .filter((e) => e.loginId === loginId && e.event.type === "state")
      .at(-1)?.event;
  return { remote, manager, removed, vaultRecord, lastState };
}

for (const [from, to] of [
  ["client", "session"],
  ["session", "client"],
] as const)
  test(`R1.1: a take-over ${from} -> ${to} waits for the old driver's end on the vault, then logs in`, async () => {
    const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
    const v = await vault({ drivers: { claude: driver } });
    const { manager, vaultRecord, lastState } = await managedLink(v, release);
    const old = manager.start(linkActor(from, "a"), { kind: "claude" });
    await until(() => vaultRecord(old.accountId).length === 1, "the old start");
    const next = manager.start(linkActor(to, "b"), {
      kind: "claude",
      accountId: old.accountId,
    });
    // A client gets the text; a session reads the reason from its view.
    assert.deepEqual(lastState(old.loginId), {
      type: "state",
      state: "cancelled",
      ...(from === "client"
        ? { error: "This login was started again elsewhere." }
        : {}),
    });
    assert.equal(
      manager.read(linkActor(from, "a"), old.loginId, 0).reason,
      "superseded",
    );
    await until(() => cancelled.length === 1, "the old driver's cancel");
    await delay(100);
    assert.deepEqual(vaultRecord(old.accountId), ["start"]);
    release();
    await until(
      () => vaultRecord(old.accountId).length === 3,
      "the successor's start",
    );
    assert.deepEqual(vaultRecord(old.accountId), ["start", "end", "start"]);
    manager.input(linkActor(to, "b"), next.loginId, "successor-code");
    await until(
      () => lastState(next.loginId)?.type === "state",
      "the successor's end",
    );
    await until(
      () => (lastState(next.loginId) as { state: string }).state === "ready",
      "the successor ready",
    );
    const tokenFile = join(
      v.dir,
      "accounts",
      old.accountId,
      ".credentials.json",
    );
    assert.match(readFileSync(tokenFile, "utf8"), /claude-successor-code/);
  });

test("R1.1: the taken-over driver cannot commit: its credential is never moved in", async () => {
  const runs: { input(text: string): void }[] = [];
  const { driver } = claudeDriver();
  const v = await vault({
    drivers: {
      claude: (dir, events) => {
        const run = driver(dir, events);
        runs.push(run);
        return run;
      },
    },
  });
  // The old driver ignores its cancel and finishes anyway.
  const { manager, vaultRecord, lastState } = await managedLink(v, () => {});
  const old = manager.start(linkActor("client", "a"), { kind: "claude" });
  await until(() => runs.length === 1, "the old driver");
  const next = manager.start(linkActor("session", "b"), {
    kind: "claude",
    accountId: old.accountId,
  });
  runs[0]!.input("old-code");
  await until(() => runs.length === 2, "the successor's driver");
  const tokenFile = join(v.dir, "accounts", old.accountId, ".credentials.json");
  assert.equal(existsSync(tokenFile), false);
  assert.deepEqual(vaultRecord(old.accountId), ["start", "end", "start"]);
  manager.input(linkActor("session", "b"), next.loginId, "new-code");
  await until(
    () => (lastState(next.loginId) as { state?: string }).state === "ready",
    "the successor ready",
  );
  assert.match(readFileSync(tokenFile, "utf8"), /claude-new-code/);
});

test("R1.2/R1.3: a successor times out unstarted; a retry owns the account and logs in after the release", async () => {
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { manager, removed, vaultRecord } = await managedLink(v, release);
  const session = linkActor("session", "b");
  const old = manager.start(linkActor("client", "a"), { kind: "claude" });
  await until(() => vaultRecord(old.accountId).length === 1, "the old start");
  const timedOut = manager.start(session, {
    kind: "claude",
    accountId: old.accountId,
  });
  await delay(WAIT_MS + 100);
  const view = manager.read(session, timedOut.loginId, 0);
  assert.equal(view.state, "error");
  assert.equal(view.reason, "unavailable");
  assert.deepEqual(vaultRecord(old.accountId), ["start"]);
  assert.deepEqual([...manager.pendingAccounts()], [old.accountId]);
  const retry = manager.start(session, {
    kind: "claude",
    accountId: old.accountId,
  });
  await until(() => cancelled.length === 1, "the old driver's cancel");
  release();
  await until(
    () => vaultRecord(old.accountId).length === 3,
    "the retry's start",
  );
  assert.deepEqual(removed, []);
  manager.input(session, retry.loginId, "retry-code");
  await until(
    () => manager.read(session, retry.loginId, 0).state === "ready",
    "the retry ready",
  );
  assert.deepEqual(removed, []);
  assert.deepEqual(vaultRecord(old.accountId), [
    "start",
    "end",
    "start",
    "end",
  ]);
});

test("R1.2: a timed-out successor never starts later; its new account goes once, after the release", async () => {
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { manager, removed, vaultRecord } = await managedLink(v, release);
  const old = manager.start(linkActor("client", "a"), { kind: "claude" });
  await until(() => vaultRecord(old.accountId).length === 1, "the old start");
  manager.start(linkActor("session", "b"), {
    kind: "claude",
    accountId: old.accountId,
  });
  await delay(WAIT_MS + 100);
  await until(() => cancelled.length === 1, "the old driver's cancel");
  release();
  await until(() => removed.length === 1, "the cleanup");
  await delay(100);
  assert.deepEqual(removed, [old.accountId]);
  assert.deepEqual(vaultRecord(old.accountId), ["start", "end"]);
});

test("R1.4/R1.7: a cancelled waiting successor and a removal during a wait start nothing; each cleans up once", async () => {
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { manager, removed, vaultRecord } = await managedLink(v, release);
  const session = linkActor("session", "b");
  const first = manager.start(linkActor("client", "a"), { kind: "claude" });
  const second = manager.start(linkActor("client", "a"), { kind: "claude" });
  await until(
    () =>
      vaultRecord(first.accountId).length === 1 &&
      vaultRecord(second.accountId).length === 1,
    "both starts",
  );
  const waiting = manager.start(session, {
    kind: "claude",
    accountId: first.accountId,
  });
  manager.cancel(session, waiting.loginId);
  assert.equal(manager.read(session, waiting.loginId, 0).state, "cancelled");
  manager.start(session, { kind: "claude", accountId: second.accountId });
  manager.forget(second.accountId);
  // The cancels cross the link before the drivers are let go.
  await until(() => cancelled.length === 2, "both cancels on the vault");
  release();
  await until(() => removed.length === 1, "the cleanup");
  await delay(100);
  // The cancelled successor's account goes once; the forgotten one is the
  // caller's to remove, never the manager's.
  assert.deepEqual(removed, [first.accountId]);
  assert.deepEqual(vaultRecord(first.accountId), ["start", "end"]);
  assert.deepEqual(vaultRecord(second.accountId), ["start", "end"]);
});

test("R1.5: the vault refuses the successor (four others running): it ends unavailable; its new account goes once", async () => {
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { remote, manager, removed, vaultRecord } = await managedLink(
    v,
    release,
  );
  const session = linkActor("session", "b");
  const old = manager.start(linkActor("client", "a"), { kind: "claude" });
  // Three more on the vault, past the edge's own bounds.
  const raw = (id: string) => {
    const run = remote.login(
      {
        kind: "claude",
        accountId: id,
        tokenFile: remote.newTokenFile("claude", id),
        commit: () => false,
      },
      { output() {}, url() {}, code() {} },
    );
    assert.ok(run, "the link is up");
    run.done.catch(() => {});
  };
  for (const id of ["claude-r1", "claude-r2", "claude-r3"]) raw(id);
  await until(
    () => v.lines.filter((line) => line.endsWith(": started")).length === 4,
    "four on the vault",
  );
  const next = manager.start(session, {
    kind: "claude",
    accountId: old.accountId,
  });
  // A fourth other takes the old driver's place on the vault as it ends,
  // before the successor's start can reach it.
  const push = v.lines.push.bind(v.lines);
  let filled = false;
  v.lines.push = (...lines: string[]) => {
    const n = push(...lines);
    if (
      !filled &&
      lines.some(
        (l) =>
          l.includes(`(account ${old.accountId}): `) &&
          !l.endsWith(": started"),
      )
    ) {
      filled = true;
      raw("claude-r4");
    }
    return n;
  };
  await until(() => cancelled.length === 1, "the old driver's cancel");
  release();
  await until(
    () => manager.read(session, next.loginId, 0).state !== "running",
    "the successor's end",
  );
  const view = manager.read(session, next.loginId, 0);
  assert.equal(view.state, "error");
  assert.equal(view.reason, "unavailable");
  await until(() => removed.length === 1, "the cleanup");
  assert.deepEqual(removed, [old.accountId]);
  assert.deepEqual(vaultRecord(old.accountId), ["start", "end"]);
});

test("R1.6: the same actor's second start answers the same login over the link", async () => {
  const { driver, release } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { manager, vaultRecord } = await managedLink(v, release);
  const client = linkActor("client", "a");
  const first = manager.start(client, { kind: "claude" });
  const again = manager.start(client, {
    kind: "claude",
    accountId: first.accountId,
  });
  assert.equal(again.loginId, first.loginId);
  await delay(100);
  assert.deepEqual(vaultRecord(first.accountId), ["start"]);
});

// --- review rv-1402-b2-code-01 (C1, C2) ----------------------------------

/**
 * Runs `hook` in the gap the reviewer found: on `method`'s request, after
 * (`after`) or before it is sent. Only timing is intercepted.
 */
function interceptRequest(
  method: string,
  hook: () => void | Promise<void>,
  { after }: { after: boolean },
): () => void {
  const original = WorkerConnection.prototype.request;
  let fired = false;
  WorkerConnection.prototype.request = function (
    this: WorkerConnection,
    ...args: Parameters<WorkerConnection["request"]>
  ) {
    if (args[0] === method && !fired && !after) {
      fired = true;
      void hook();
    }
    const sent = original.apply(this, args);
    if (args[0] !== method || fired || !after) return sent;
    fired = true;
    return sent.then(async (answer) => {
      await hook();
      return answer;
    });
  };
  const restore = () => {
    WorkerConnection.prototype.request = original;
  };
  open.push({ close: restore });
  return restore;
}

test("C1: a take-over after the edge granted the commit leaves the old login's outcome standing", async () => {
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { manager, removed, lastState, vaultRecord } = await managedLink(
    v,
    release,
  );
  const a = linkActor("client", "a");
  const b = linkActor("session", "b");
  const old = manager.start(a, { kind: "claude" });
  await until(() => vaultRecord(old.accountId).length === 1, "old driver");
  let successor: { loginId: string } | undefined;
  // The edge answered the commit; the vault has not installed yet.
  interceptRequest(
    VAULT_METHODS.loginCommit,
    () => {
      successor = manager.start(b, {
        kind: "claude",
        accountId: old.accountId,
      });
    },
    { after: true },
  );
  manager.input(a, old.loginId, "committed-code");
  await until(
    () => successor !== undefined && vaultRecord(old.accountId).length === 3,
    "the successor's driver after the old one settled",
  );
  const tokenFile = join(v.dir, "accounts", old.accountId, ".credentials.json");
  // What happened is what the old dialog shows: it logged in.
  assert.deepEqual(lastState(old.loginId), { type: "state", state: "ready" });
  assert.match(readFileSync(tokenFile, "utf8"), /claude-committed-code/);
  assert.deepEqual(vaultRecord(old.accountId), ["start", "end", "start"]);
  assert.equal(cancelled.length, 0, "the committing driver was not cancelled");
  // The successor is a re-login of a saved account: its cancel keeps it.
  manager.cancel(b, successor!.loginId);
  await until(() => cancelled.length === 1, "the successor's cancel");
  release();
  await until(
    () => manager.read(b, successor!.loginId, 0).state === "cancelled",
    "the successor's end",
  );
  await delay(100);
  assert.deepEqual(removed, []);
  assert.ok(existsSync(tokenFile));
});

test("C1: a take-over after the vault saved but before its answer arrived keeps the saved account", async () => {
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { manager, removed, lastState, vaultRecord } = await managedLink(
    v,
    release,
  );
  const a = linkActor("client", "a");
  const b = linkActor("session", "b");
  const old = manager.start(a, { kind: "claude" });
  await until(() => vaultRecord(old.accountId).length === 1, "old driver");
  const tokenFile = join(v.dir, "accounts", old.accountId, ".credentials.json");
  let successor: { loginId: string } | undefined;
  let savedFirst = false;
  // The file is saved; the completion has not reached the edge.
  interceptRequest(
    VAULT_METHODS.loginDone,
    () => {
      savedFirst = existsSync(tokenFile);
      successor = manager.start(b, {
        kind: "claude",
        accountId: old.accountId,
      });
    },
    { after: false },
  );
  manager.input(a, old.loginId, "saved-code");
  await until(
    () => successor !== undefined && vaultRecord(old.accountId).length === 3,
    "the successor's driver",
  );
  assert.equal(savedFirst, true);
  assert.deepEqual(lastState(old.loginId), { type: "state", state: "ready" });
  manager.cancel(b, successor!.loginId);
  await until(() => cancelled.length === 1, "the successor's cancel");
  release();
  await until(
    () => manager.read(b, successor!.loginId, 0).state === "cancelled",
    "the successor's end",
  );
  await delay(100);
  assert.deepEqual(removed, []);
  assert.match(readFileSync(tokenFile, "utf8"), /claude-saved-code/);
});

test("C2: a lost vault link keeps the drivers' slots and cleanup until the hold passes, then frees them", async () => {
  const HOLD_MS = 1_500;
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({ drivers: { claude: driver } });
  const { manager, remote, removed, vaultRecord } = await managedLink(
    v,
    release,
    { uncertainHoldMs: HOLD_MS },
  );
  const a = linkActor("session", "a");
  const first = manager.start(a, { kind: "claude" });
  const second = manager.start(a, { kind: "claude" });
  await until(
    () =>
      vaultRecord(first.accountId).length === 1 &&
      vaultRecord(second.accountId).length === 1,
    "two held drivers",
  );
  // A second authenticated link replaces the first: the edge's link breaks
  // while both drivers still run on the vault.
  const replacement = await rawEdge(v.port);
  open.push({ close: () => replacement.destroy() });
  await until(() => cancelled.length >= 2, "the vault withdrew both");
  const lost = Date.now();
  await until(remote.connected, "the reconnect");
  // Ended for their actor, but their slots are held and nothing is removed.
  assert.equal(manager.read(a, first.loginId, 0).state, "error");
  assert.equal(manager.read(a, first.loginId, 0).reason, "unavailable");
  assert.throws(
    () => manager.start(a, { kind: "claude" }),
    (err: unknown) =>
      err instanceof Error && "code" in err && err.code === "login_unavailable",
  );
  assert.deepEqual(removed, []);
  assert.equal(v.lines.filter((line) => line.endsWith(": started")).length, 2);
  // After the hold every reservation is released, and the new accounts the
  // lost logins owned are removed once.
  await until(() => removed.length === 2, "the release after the hold");
  assert.ok(Date.now() - lost >= HOLD_MS - 100);
  assert.deepEqual(
    [...removed].sort(),
    [first.accountId, second.accountId].sort(),
  );
  const third = manager.start(a, { kind: "claude" });
  await until(() => vaultRecord(third.accountId).length === 1, "a new driver");
});

// --- review rv-1402-b2-res-01 (C5, C2) --------------------------------------

test("C5: removing an account while its granted commit installs leaves neither the token nor its sealed record", async () => {
  const { driver, release } = claudeDriver({ holdCancel: true });
  const { dir, controlSocket } = await sealedVaultDir();
  const v = await vault({ dir, controlSocket, drivers: { claude: driver } });
  assert.deepEqual(
    await askVaultControl(controlSocket, { method: "unlock", pin: "unused" }),
    { ok: true, opened: 1, unopened: 0 },
  );
  const { manager, remote, vaultRecord } = await managedLink(v, release);
  const a = linkActor("client", "a");
  const old = manager.start(a, { kind: "claude" });
  await until(() => vaultRecord(old.accountId).length === 1, "the driver");
  const tokenFile = join(dir, "accounts", old.accountId, ".credentials.json");
  const recordDir = join(dir, "sealed", old.accountId);
  let discard: Promise<unknown> | undefined;
  // The edge granted the commit, and the removal's discard reaches the
  // vault before that answer does: the vault must not discard first and
  // then install.
  interceptRequest(
    VAULT_METHODS.loginCommit,
    async () => {
      manager.forget(old.accountId);
      discard = Promise.resolve(remote.discardCredential(old.accountId));
      await delay(300);
    },
    { after: true },
  );
  manager.input(a, old.loginId, "removed-code");
  await until(
    () =>
      discard !== undefined &&
      manager.read(a, old.loginId, 0).state === "cancelled",
    "the forgotten login's end",
  );
  await discard;
  await until(() => !existsSync(tokenFile), "the discard after the install");
  await delay(200);
  assert.equal(existsSync(tokenFile), false, "the token came back");
  assert.equal(existsSync(recordDir), false, "the sealed record came back");
  // The vault's sweep finds nothing to seal again either.
  await v.renewDue();
  assert.equal(existsSync(recordDir), false);
});

test("C2: past its deadline and grace a run reports done even if its driver never settles", async () => {
  const GRACE_MS = 300;
  const { driver, release, cancelled } = claudeDriver({ holdCancel: true });
  const v = await vault({
    drivers: { claude: driver },
    loginTimeoutMs: 100,
    loginSettleGraceMs: GRACE_MS,
  });
  const { start } = await loginLink(v);
  open.push({ close: release });
  const began = Date.now();
  const stuck = start("claude-stuck");
  // The driver ignores the deadline's cancel; the vault reports anyway.
  await assert.rejects(stuck.run.done, /cancelled/);
  assert.ok(Date.now() - began >= 100 + GRACE_MS - 50);
  assert.equal(cancelled.length, 1);
  assert.ok(v.lines.some((line) => line.endsWith(": abandoned")));
  // Its admission is free again: the same account may start.
  const again = start("claude-stuck");
  await until(
    () => v.lines.filter((line) => line.endsWith(": started")).length === 2,
    "the second start",
  );
  again.run.cancel();
  release();
});

test("C5: dial, TLS and hello have deadlines; close stops a dial in flight", async () => {
  // A TCP peer that never speaks TLS.
  const silent = net.createServer((socket) => socket.on("error", () => {}));
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  open.push({
    close: () => new Promise<void>((resolve) => silent.close(() => resolve())),
  });
  let accepted = 0;
  silent.on("connection", (socket) => {
    accepted += 1;
    open.push({ close: () => socket.destroy() });
  });
  const lines: string[] = [];
  const deps = {
    profiles: () => [],
    liveLeases: () => [],
    report: () => {},
    log: (line: string) => lines.push(line),
    connectTimeoutMs: 150,
  };
  const stalled = createRemoteVault(
    {
      host: "127.0.0.1",
      port: (silent.address() as net.AddressInfo).port,
      tls: linkTls(),
    },
    deps,
  );
  await until(
    () => lines.filter((l) => l === "vault unreachable: ETIMEDOUT").length >= 2,
    "two timed-out dials",
  );
  stalled.close();
  const after = accepted;
  await delay(1_500);
  assert.equal(accepted, after, "no dial after close");

  // A vault that completes TLS and the handshake but never answers hello.
  const edgePin = new X509Certificate(edgeId.certPem).fingerprint256;
  const mute = tls.createServer(
    {
      key: vaultId.keyPem,
      cert: vaultId.certPem,
      ca: clientCa,
      requestCert: true,
      rejectUnauthorized: true,
    },
    (socket) => {
      if (!isPinnedPeer(socket, edgePin)) {
        socket.destroy();
        return;
      }
      const connection = new WorkerConnection(socketEndpoint(socket), {
        protocol: GATEWAY_VAULT_PROTOCOL,
        handshake: { role: "server", admit: () => undefined },
        handlers: { "vault.hello": () => new Promise(() => {}) },
      });
      open.push({ close: () => connection.end("test done") });
    },
  );
  await new Promise<void>((resolve) => mute.listen(0, "127.0.0.1", resolve));
  open.push({
    close: () => new Promise<void>((resolve) => mute.close(() => resolve())),
  });
  lines.length = 0;
  const hung = createRemoteVault(
    {
      host: "127.0.0.1",
      port: (mute.address() as net.AddressInfo).port,
      tls: linkTls(),
    },
    deps,
  );
  open.push(hung);
  await until(
    () => lines.includes("vault unreachable: ETIMEDOUT"),
    "the hello deadline",
  );
  assert.equal(hung.connected(), false);
});

test("C1: empty data frames with a new stream name each count against the bounds", async () => {
  const v = await vault();
  const socket = await rawEdge(v.port);
  // Zero-byte frames, each naming a new stream, never completed.
  for (let seq = 0; seq < 40_000 && !socket.destroyed; seq++) {
    const head = Buffer.from(
      JSON.stringify({
        type: "data",
        of: "request",
        id: 1,
        stream: `text:s${seq}`,
        seq,
      }),
    );
    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(head.length, 0);
    prefix.writeUInt32BE(0, 4);
    socket.write(Buffer.concat([prefix, head]));
  }
  await closed(socket);
  await until(
    () => v.lines.includes("edge disconnected (protocol)"),
    "the vault to end the link",
  );
});

test("a sealing vault starts locked: the edge refuses 503 vault locked, nothing needs a login, logins are refused; unlocked it serves", async () => {
  const dir = mkdtempSync(join(root, "sealed-vault-"));
  const claudeFile = writeAccountFile(dir, "claude", "claude-a");
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const privateKeyFile = join(dir, "software-key.pem");
  writeFileSync(
    privateKeyFile,
    privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  );
  writeRecipients(dir, [
    recipientOf(publicKey.export({ type: "spki", format: "pem" }) as string, {
      privateKeyFile,
    }),
  ]);
  assert.deepEqual(await sealExisting(dir), { sealed: 1 });
  assert.equal(existsSync(claudeFile), false);

  const controlSocket = join(dir, "control.sock");
  const v = await vault({
    dir,
    controlSocket,
    drivers: {
      claude: () => ({
        input: () => {},
        cancel: () => {},
        done: Promise.resolve(),
      }),
    },
  });
  // A bare link: no needs-login report, and a login is refused.
  const reports: [string, boolean][] = [];
  const remote = createRemoteVault(
    { host: "127.0.0.1", port: v.port, tls: linkTls() },
    {
      profiles: () => [
        {
          id: "claude-a",
          provider: "claude",
          name: "claude-a",
          enabled: true,
          tokenFile: claudeFile,
        },
      ],
      liveLeases: () => ["claude-a"],
      report: (id, needs) => reports.push([id, needs]),
      log: () => {},
    },
  );
  open.push(remote);
  await until(remote.connected, "the vault link");
  await v.renewDue();
  assert.deepEqual(remote.needsLogin(), []);
  const run = remote.login(
    {
      kind: "claude",
      accountId: "claude-b",
      tokenFile: remote.newTokenFile("claude", "claude-b"),
      commit: () => true,
    },
    { output() {}, url() {}, code() {} },
  );
  await assert.rejects(run!.done);
  assert.deepEqual(reports, []);
  remote.close();
  open.splice(open.indexOf(remote), 1);

  const gw = await edge(v.port);
  await until(linkUp(gw), "the vault link");
  assert.ok(
    gw.lines.some((line) => line.endsWith("(vault locked)")),
    gw.lines.join("\n"),
  );
  const token = account(gw, "claude-a", "claude", claudeFile);
  const before = upstreams.anthropic.length;
  const refused = await modelRequest(gw.port, CLAUDE_PATH, token);
  assert.equal(refused.status, 503);
  assert.ok(
    refused.text.includes(refusalText({ case: "vault-locked" })),
    refused.text,
  );
  assert.equal(upstreams.anthropic.length, before);

  // Unlocked: the record opens into accounts/ and the edge serves again.
  assert.deepEqual(
    await askVaultControl(controlSocket, { method: "unlock", pin: "unused" }),
    { ok: true, opened: 1, unopened: 0 },
  );
  assert.equal(existsSync(claudeFile), true);
  assert.equal((await modelRequest(gw.port, CLAUDE_PATH, token)).status, 200);
  for (const line of [...gw.lines, ...v.lines])
    assert.ok(!line.includes(CLAUDE_ACCESS), line);
});

// --- the stop (Task-1387 review C1, C2) -----------------------------------

/** Synthetic; not a real credential. */
const RENEWED_ACCESS = "fake-stop-renewed-access";

/** A vault dir with a software recipient and `claude-a`'s record sealed. */
async function sealedVaultDir(): Promise<{
  dir: string;
  claudeFile: string;
  controlSocket: string;
  privateKeyFile: string;
}> {
  const dir = mkdtempSync(join(root, "sealed-stop-"));
  const claudeFile = writeAccountFile(dir, "claude", "claude-a");
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const privateKeyFile = join(dir, "software-key.pem");
  writeFileSync(
    privateKeyFile,
    privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  );
  writeRecipients(dir, [
    recipientOf(publicKey.export({ type: "spki", format: "pem" }) as string, {
      privateKeyFile,
    }),
  ]);
  assert.deepEqual(await sealExisting(dir), { sealed: 1 });
  return {
    dir,
    claudeFile,
    controlSocket: join(dir, "control.sock"),
    privateKeyFile,
  };
}

async function settledWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    delay(ms).then(() => false),
  ]);
}

test.each(["unsealed", "sealed"] as const)(
  "a %s vault removes leftover login directories at startup",
  async (kind) => {
    const dir =
      kind === "sealed"
        ? (await sealedVaultDir()).dir
        : mkdtempSync(join(root, "unsealed-start-"));
    const tempRoots = [join(dir, "login-tmp")];
    if (kind === "sealed") tempRoots.push(join(dir, "accounts", ".login-tmp"));
    for (const tempRoot of tempRoots) {
      const leftover = join(tempRoot, "claude-leftover");
      mkdirSync(leftover, { recursive: true });
      writeFileSync(join(leftover, ".credentials.json"), "fake-login-leftover");
    }
    const keep =
      kind === "sealed"
        ? join(dir, "sealed", "claude-a", ".credentials.json.sealed")
        : writeAccountFile(dir, "claude", "keep");
    const before = readFileSync(keep);

    await vault({ dir });
    for (const tempRoot of tempRoots)
      assert.equal(existsSync(tempRoot), false, tempRoot);
    assert.deepEqual(readFileSync(keep), before);
  },
);

test("C1: a stop admits nothing from its first moment, and an open control connection does not hold it", async () => {
  const { dir, controlSocket } = await sealedVaultDir();
  let portCalls = 0;
  let driverStarts = 0;
  const v = await vault({
    dir,
    controlSocket,
    renewCodex: async () => {
      portCalls += 1;
      return { ok: true };
    },
    drivers: {
      claude: (configDir) => {
        driverStarts += 1;
        writeFileSync(
          join(configDir, ".credentials.json"),
          JSON.stringify({
            claudeAiOauth: { accessToken: CLAUDE_ACCESS, expiresAt: expires() },
          }),
        );
        return { input: () => {}, cancel: () => {}, done: Promise.resolve() };
      },
    },
  });
  open.splice(open.indexOf(v), 1);
  assert.deepEqual(
    await askVaultControl(controlSocket, { method: "unlock", pin: "unused" }),
    { ok: true, opened: 1, unopened: 0 },
  );
  // A Codex account due for renewal, leased.
  const codexFile = join(v.dir, "accounts", "codex-a", "auth.json");
  mkdirSync(join(v.dir, "accounts", "codex-a"), { recursive: true });
  writeFileSync(
    codexFile,
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: CODEX_ACCESS,
        accountId: CODEX_ACCOUNT,
        expires: Date.now() + 60_000,
      },
    }),
  );
  const accounts = new Map<string, string>([["codex-a", codexFile]]);
  const remote = createRemoteVault(
    { host: "127.0.0.1", port: v.port, tls: linkTls() },
    {
      profiles: () =>
        [...accounts].map(([id, tokenFile]) => ({
          id,
          provider: id.startsWith("codex") ? "openai-codex" : "claude",
          name: id,
          enabled: true,
          tokenFile,
        })),
      liveLeases: () => ["codex-a"],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  await until(remote.connected, "the vault link");
  const start = (accountId: string) => {
    const tokenFile = remote.newTokenFile("claude", accountId);
    accounts.set(accountId, tokenFile);
    remote.inputsChanged();
    const run = remote.login(
      { kind: "claude", accountId, tokenFile, commit: () => true },
      { output() {}, url() {}, code() {} },
    )!;
    run.done.catch(() => {});
    return { run, tokenFile };
  };
  // The vault takes both inputs before the stop.
  await delay(100);
  // An idle control connection, held open across the stop.
  const held = net.connect(controlSocket);
  held.on("error", () => {});
  await new Promise((resolve) => held.once("connect", resolve));
  const heldClosed = new Promise((resolve) => held.once("close", resolve));

  const closing = v.close();
  // Asked once the stop began: no login runs, no renewal reaches the port.
  const late = start("claude-late");
  await assert.rejects(late.run.done);
  await v.renewDue();
  assert.equal(await settledWithin(closing, 10_000), true, "the stop hung");
  await closing;
  await heldClosed;
  assert.equal(driverStarts, 0);
  assert.equal(portCalls, 0);
  assert.equal(existsSync(late.tokenFile), false);
});

test("C2: a seal that keeps failing at stop rejects the stop, naming the account; one that recovers seals the new credential", async () => {
  // The record cannot be written, or the plaintext, its account directory
  // or the accounts directory cannot be read.
  for (const [fault, recovers] of [
    ["record", false],
    ["record", true],
    ["plaintext", false],
    ["plaintext", true],
    ["account", false],
    ["account", true],
    ["accounts", false],
    ["accounts", true],
  ] as const) {
    const { dir, claudeFile, controlSocket, privateKeyFile } =
      await sealedVaultDir();
    const v = await vault({ dir, controlSocket });
    open.splice(open.indexOf(v), 1);
    assert.deepEqual(
      await askVaultControl(controlSocket, { method: "unlock", pin: "unused" }),
      { ok: true, opened: 1, unopened: 0 },
    );
    // A renewal wrote the file and its seal failed: the record is stale.
    const renewed = JSON.stringify({
      claudeAiOauth: {
        accessToken: RENEWED_ACCESS,
        expiresAt: expires(),
      },
    });
    writeFileSync(claudeFile, renewed);
    const recordDir = join(dir, "sealed", "claude-a");
    const faults: Record<typeof fault, [string, number, number]> = {
      record: [recordDir, 0o500, 0o700],
      plaintext: [claudeFile, 0o000, 0o600],
      account: [join(dir, "accounts", "claude-a"), 0o000, 0o700],
      accounts: [join(dir, "accounts"), 0o000, 0o700],
    };
    const [faulty, broken, healthy] = faults[fault];
    chmodSync(faulty, broken);
    try {
      const closing = v.close();
      if (recovers) {
        await until(
          () => v.lines.some((line) => line.includes("failed at stop")),
          "a failed seal",
        );
        chmodSync(faulty, healthy);
        await closing;
        const record = parseSealedRecord(
          JSON.parse(
            readFileSync(join(recordDir, ".credentials.json.sealed"), "utf8"),
          ),
        );
        assert.ok(record);
        const opened = await openRecord(
          record,
          "claude-a",
          ".credentials.json",
          (_kid, epk) =>
            softwareEcdh(readFileSync(privateKeyFile, "utf8"), epk),
        );
        assert.equal(opened?.toString("utf8"), renewed);
      } else {
        await assert.rejects(closing, {
          message:
            fault === "accounts"
              ? "not sealed at stop: the accounts could not be read"
              : "not sealed at stop: claude-a",
        });
        for (const line of v.lines)
          assert.ok(!line.includes(RENEWED_ACCESS), line);
      }
    } finally {
      chmodSync(faulty, healthy);
    }
  }
});

test("C3: a connection accepted before a stop neither attaches nor is served after it, and the stop needs no peer", async () => {
  const v = await vault();
  open.splice(open.indexOf(v), 1);
  // Both accepted before the stop: one never starts TLS, one finishes the
  // pinned handshake only after the stop began.
  const raw = (): Promise<net.Socket> =>
    new Promise((resolve) => {
      const socket = net.connect(v.port, "127.0.0.1", () => resolve(socket));
      socket.on("error", () => {});
    });
  const idle = await raw();
  const late = await raw();
  await delay(50);
  const idleClosed = new Promise((resolve) => idle.once("close", resolve));
  const closing = v.close();
  const upgraded = tls.connect({
    socket: late,
    key: edgeId.keyPem,
    cert: edgeId.certPem,
    ...vaultTrust,
  });
  let answered = 0;
  upgraded.on("data", (chunk: Buffer) => (answered += chunk.length));
  upgraded.on("error", () => {});
  upgraded.once("secureConnect", () =>
    upgraded.write(
      encodeControlFrame({
        type: "hello",
        workerId: "late",
        version: GATEWAY_VAULT_VERSION,
      }),
    ),
  );
  assert.equal(await settledWithin(closing, 10_000), true, "the stop hung");
  await closing;
  await idleClosed;
  await new Promise((resolve) =>
    upgraded.destroyed ? resolve(undefined) : upgraded.once("close", resolve),
  );
  assert.equal(answered, 0, "the vault served a connection after its stop");
  assert.ok(!v.lines.includes("edge connected"));
});

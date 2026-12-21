/**
 * Users' integration credentials in the vault (Task-1397): `integrations.*`
 * over `gateway-vault/1.2` to a vault process in this one, sealed to a
 * software recipient, locked after a restart, swept and resealed like token
 * files, and every remote call bounded. Atlassian OAuth records (Task-1411):
 * connect, refresh and stop over the real link against a loopback Atlassian
 * fake, sealed, with nothing lost to an edge timeout, a stop or a failed
 * seal. Slack OAuth records (Task-1452): the same over the link against a
 * loopback Slack fake, the 1.2 wire's refusals and answer decoding, and both
 * integrations side by side. GitHub OAuth records (Task-1444): connect,
 * refresh with rotation, clear and the 1.3 wire's refusals against a loopback
 * GitHub fake, and both skew directions against a `gateway-vault/1.2` peer.
 * GitHub personal access tokens (`github-pat`, Task-1566, V1): put, get and
 * clear verbatim and sealed, refused by a vault that does not seal, apart
 * from the GitHub connection's record, and never asked of a 1.3 vault (O2).
 * Google OAuth records (Task-1573): connect with the subject, refresh
 * without rotation, rejected, clear, the 1.5 wire's refusals and answer
 * decoding against a loopback Google fake, and an older vault answering
 * unavailable. Every value is fake; a token with a real prefix is built at
 * run time.
 */
import assert from "node:assert/strict";
import { X509Certificate, generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import {
  FAKE_CLIENT,
  FAKE_CLOUD_ID,
  FAKE_CODE,
  FAKE_REDIRECT,
  FAKE_SITE,
  jsonResponder,
  startAtlassianFake,
  type AtlassianFake,
} from "../test/atlassianFake.ts";
import {
  FAKE_GITHUB_CODE,
  FAKE_GITHUB_OTHER,
  FAKE_GITHUB_REDIRECT,
  FAKE_GITHUB_USER,
  fakeGithubApp,
  githubJson,
  startGithubFake,
  type GithubFake,
} from "../test/githubFake.ts";
import {
  FAKE_SLACK_CLIENT,
  FAKE_SLACK_CODE,
  FAKE_SLACK_REDIRECT,
  FAKE_SLACK_SCOPE,
  FAKE_TEAM_ID,
  FAKE_TEAM_NAME,
  FAKE_USER_ID,
  FAKE_WORKSPACE_HOST,
  slackJson,
  startSlackFake,
  type SlackFake,
} from "../test/slackFake.ts";
import {
  FAKE_GOOGLE_CLIENT,
  FAKE_GOOGLE_CODE,
  FAKE_GOOGLE_EMAIL,
  FAKE_GOOGLE_REDIRECT,
  FAKE_GOOGLE_SCOPE,
  FAKE_GOOGLE_SUB,
  googleJson,
  startGoogleOAuthFake,
  type GoogleOAuthFake,
} from "../test/googleOAuthFake.ts";
import { makeShortSocketDir } from "../test/shortSocketDir.ts";
import {
  WorkerConnection,
  WorkerMethodError,
  WorkerRequestError,
  type ConnectionProtocol,
} from "../workerProtocol/connection.ts";
import { socketEndpoint } from "../workerProtocol/unixSocketTransport.ts";
import { createRemoteVault, type RemoteVault } from "./remoteVault.ts";
import { recipientOf, writeRecipients } from "./sealedStore.ts";
import { askVaultControl } from "./vaultControl.ts";
import { createVaultIntegrations } from "./vaultIntegrations.ts";
import {
  GATEWAY_VAULT_PROTOCOL,
  GATEWAY_VAULT_VERSION,
  INTEGRATION_FILE,
  MAX_COMPAT_CREDENTIAL,
  MAX_INTEGRATION_CREDENTIAL,
  VAULT_INVALID_PARAMS,
  VAULT_LIMITS,
  VAULT_METHODS,
  integrationDirId,
  isPinnedPeer,
  vaultBody,
  vaultMessage,
} from "./vaultMethods.ts";
import type { Integration } from "./vaultPort.ts";
import {
  startVaultServer,
  type RunningVaultServer,
  type VaultServerOptions,
} from "./vaultServer.ts";
import { selfSignedIdentity } from "./x509.ts";

const root = makeShortSocketDir();
const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
  "localhost",
  "127.0.0.1",
]);
const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
const open: { close(): unknown }[] = [];
const CREDENTIAL = JSON.stringify({
  site: "acme.atlassian.net",
  email: "me@x.test",
  token: "FAKE-INT-TOKEN",
});

/**
 * The Atlassian (Task-1411) and Slack (Task-1452) fakes for the OAuth
 * records' tests.
 */
let atl: AtlassianFake;
let atlToken: AtlassianFake["token"];
let slack: SlackFake;
let github: GithubFake;
let google: GoogleOAuthFake;
beforeAll(async () => {
  atl = await startAtlassianFake();
  atlToken = atl.token;
  slack = await startSlackFake();
  github = await startGithubFake();
  google = await startGoogleOAuthFake();
});
afterEach(async () => {
  while (open.length) await open.pop()!.close();
  atl.token = atlToken;
  atl.expiresInS = 3600;
  slack.reset();
  github.reset();
  google.reset();
});
afterAll(async () => {
  await atl.close();
  await slack.close();
  await github.close();
  await google.close();
  rmSync(root, { recursive: true, force: true });
});

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(25);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A vault directory with one software recipient. */
function sealingDir(): { dir: string; addRecipient(): void } {
  const dir = mkdtempSync(join(root, "vault-"));
  const keys: ReturnType<typeof recipientOf>[] = [];
  const addRecipient = (): void => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const privateKeyFile = join(dir, `software-key-${keys.length}.pem`);
    writeFileSync(
      privateKeyFile,
      privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    );
    keys.push(
      recipientOf(publicKey.export({ type: "spki", format: "pem" }) as string, {
        privateKeyFile,
      }),
    );
    writeRecipients(dir, [keys.at(-1)!]);
  };
  addRecipient();
  return { dir, addRecipient };
}

async function vault(
  dir: string,
  extra: Partial<VaultServerOptions> = {},
): Promise<RunningVaultServer & { lines: string[]; control: string }> {
  const lines: string[] = [];
  const control = join(dir, "control.sock");
  const running = await startVaultServer({
    stateDir: dir,
    port: 0,
    tls: {
      keyPem: vaultId.keyPem,
      certPem: vaultId.certPem,
      peerCertPem: edgeId.certPem,
    },
    controlSocket: control,
    log: (line) => lines.push(line),
    ...extra,
  });
  open.push(running);
  return Object.assign(running, { lines, control });
}

async function link(
  port: number,
  integrationTimeoutMs?: number,
): Promise<RemoteVault> {
  const remote = createRemoteVault(
    {
      host: "127.0.0.1",
      port,
      tls: {
        keyPem: edgeId.keyPem,
        certPem: edgeId.certPem,
        peerCertPem: vaultId.certPem,
      },
      ...(integrationTimeoutMs !== undefined ? { integrationTimeoutMs } : {}),
    },
    {
      profiles: () => [],
      liveLeases: () => [],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  await until(remote.connected, "the vault link");
  return remote;
}

const unlock = (control: string) =>
  askVaultControl(control, { method: "unlock", pin: "unused" });

test("a sealing vault keeps the record sealed on disk, locked after a restart, opened with the logins", async () => {
  const { dir } = sealingDir();
  const first = await vault(dir);
  const remote = await link(first.port);
  assert.deepEqual(await remote.integrationPut("u1", "atlassian", CREDENTIAL), {
    ok: false,
    locked: true,
  });
  assert.deepEqual(await remote.integrationGet("u1", "atlassian"), {
    ok: false,
    locked: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "atlassian"), {
    ok: false,
    locked: true,
  });
  assert.deepEqual(await unlock(first.control), {
    ok: true,
    opened: 0,
    unopened: 0,
  });

  assert.deepEqual(await remote.integrationPut("u1", "atlassian", CREDENTIAL), {
    ok: true,
  });
  const dirId = integrationDirId("u1", "atlassian");
  assert.match(dirId, /^int-[0-9a-f]{40}$/);
  const record = join(dir, "sealed", dirId, `${INTEGRATION_FILE}.sealed`);
  assert.ok(existsSync(record));
  assert.doesNotMatch(readFileSync(record, "utf8"), /FAKE-INT-TOKEN/);
  assert.ok(existsSync(join(dir, "accounts", dirId, INTEGRATION_FILE)));
  // No user id on the disk.
  assert.ok(!readdirSync(join(dir, "sealed")).some((name) => name === "u1"));
  assert.deepEqual(await remote.integrationGet("u1", "atlassian"), {
    ok: true,
    credential: CREDENTIAL,
  });
  assert.deepEqual(await remote.integrationGet("u2", "atlassian"), {
    ok: false,
    absent: true,
  });

  // A restart: the plaintext (tmpfs in production) is gone and it is locked.
  remote.close();
  await first.close();
  open.length = 0;
  rmSync(join(dir, "accounts"), { recursive: true, force: true });
  const second = await vault(dir);
  const again = await link(second.port);
  assert.deepEqual(await again.integrationGet("u1", "atlassian"), {
    ok: false,
    locked: true,
  });
  assert.deepEqual(await unlock(second.control), {
    ok: true,
    opened: 1,
    unopened: 0,
  });
  assert.deepEqual(await again.integrationGet("u1", "atlassian"), {
    ok: true,
    credential: CREDENTIAL,
  });
  for (const line of [...first.lines, ...second.lines])
    assert.doesNotMatch(
      line,
      /FAKE-INT-TOKEN|(?<![A-Za-z0-9])u1(?![A-Za-z0-9])/,
    );
});

test("a record moved to another user's directory does not open", async () => {
  const { dir } = sealingDir();
  const first = await vault(dir);
  const remote = await link(first.port);
  await unlock(first.control);
  await remote.integrationPut("u1", "atlassian", CREDENTIAL);
  remote.close();
  await first.close();
  open.length = 0;
  const from = join(dir, "sealed", integrationDirId("u1", "atlassian"));
  const to = join(dir, "sealed", integrationDirId("u2", "atlassian"));
  renameSync(from, to);
  rmSync(join(dir, "accounts"), { recursive: true, force: true });
  const second = await vault(dir);
  const again = await link(second.port);
  assert.deepEqual(await unlock(second.control), {
    ok: true,
    opened: 0,
    unopened: 1,
  });
  assert.deepEqual(await again.integrationGet("u2", "atlassian"), {
    ok: false,
    absent: true,
  });
});

test("clear deletes record and plaintext; nothing comes back after a restart", async () => {
  const { dir } = sealingDir();
  const first = await vault(dir);
  const remote = await link(first.port);
  await unlock(first.control);
  await remote.integrationPut("u1", "atlassian", CREDENTIAL);
  const dirId = integrationDirId("u1", "atlassian");
  const plaintext = join(dir, "accounts", dirId, INTEGRATION_FILE);
  const record = join(dir, "sealed", dirId, `${INTEGRATION_FILE}.sealed`);
  assert.deepEqual(await remote.integrationClear("u1", "atlassian"), {
    ok: true,
  });
  assert.equal(existsSync(record), false);
  assert.equal(existsSync(plaintext), false);
  remote.close();
  await first.close();
  open.length = 0;
  const second = await vault(dir);
  const again = await link(second.port);
  await unlock(second.control);
  assert.deepEqual(await again.integrationGet("u1", "atlassian"), {
    ok: false,
    absent: true,
  });
});

test("a resealed record opens with the new recipient after a restart", async () => {
  const { dir, addRecipient } = sealingDir();
  const first = await vault(dir);
  const remote = await link(first.port);
  await unlock(first.control);
  await remote.integrationPut("u1", "atlassian", CREDENTIAL);
  addRecipient();
  await askVaultControl(first.control, { method: "reseal" });
  remote.close();
  await first.close();
  open.length = 0;
  rmSync(join(dir, "accounts"), { recursive: true, force: true });
  const second = await vault(dir);
  const again = await link(second.port);
  assert.deepEqual(await unlock(second.control), {
    ok: true,
    opened: 1,
    unopened: 0,
  });
  assert.deepEqual(await again.integrationGet("u1", "atlassian"), {
    ok: true,
    credential: CREDENTIAL,
  });
});

test("the vault refuses a profile whose token file is an integration record", async () => {
  const { dir } = sealingDir();
  rmSync(join(dir, "vault-recipients.json"));
  const v = await vault(dir);
  const dirId = integrationDirId("u1", "atlassian");
  const remote = createRemoteVault(
    {
      host: "127.0.0.1",
      port: v.port,
      tls: {
        keyPem: edgeId.keyPem,
        certPem: edgeId.certPem,
        peerCertPem: vaultId.certPem,
      },
    },
    {
      profiles: () => [
        {
          id: "claude-x",
          provider: "claude",
          name: "x",
          enabled: true,
          tokenFile: join(dir, "accounts", dirId, INTEGRATION_FILE),
        },
      ],
      liveLeases: () => [],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  await until(remote.connected, "the vault link");
  await until(
    () => v.lines.some((line) => line.includes("1 profiles not kept")),
    "the refused profile",
  );
});

/** A vault that answers hello and holds every integration reply. */
async function holdingVault(connectAnswers: unknown[] = []): Promise<{
  port: number;
  held: number;
  release(): void;
}> {
  const releases: (() => void)[] = [];
  const state = { held: 0 };
  const pinned = new X509Certificate(edgeId.certPem).fingerprint256;
  const server = tls.createServer(
    {
      key: vaultId.keyPem,
      cert: vaultId.certPem,
      ca: edgeId.certPem,
      requestCert: true,
      // Match the real vault link: Bun rejects a self-signed CA anchor.
      rejectUnauthorized: false,
    },
    (socket) => {
      if (!isPinnedPeer(socket, pinned)) {
        socket.destroy();
        return;
      }
      const hold = () =>
        new Promise<ReturnType<typeof vaultMessage>>((resolve) => {
          state.held++;
          releases.push(() =>
            resolve(
              vaultMessage({
                record: { ok: true, credential: CREDENTIAL },
              }),
            ),
          );
        });
      const connection = new WorkerConnection(socketEndpoint(socket), {
        protocol: GATEWAY_VAULT_PROTOCOL,
        handshake: { role: "server", admit: () => undefined },
        limits: VAULT_LIMITS,
        handlers: {
          [VAULT_METHODS.hello]: () =>
            Promise.resolve(
              vaultMessage({
                version: GATEWAY_VAULT_VERSION,
                needsLogin: [],
                locked: false,
                accountsDir: "/nowhere",
                loginKinds: [],
              }),
            ),
          [VAULT_METHODS.profiles]: () => Promise.resolve(vaultMessage({})),
          [VAULT_METHODS.liveLeases]: () => Promise.resolve(vaultMessage({})),
          [VAULT_METHODS.integrationGet]: hold,
          [VAULT_METHODS.integrationPut]: hold,
          [VAULT_METHODS.integrationClear]: hold,
          // Scripted answers, in order (Task-1452's decoding).
          [VAULT_METHODS.integrationConnect]: () =>
            Promise.resolve(vaultMessage({ connect: connectAnswers.shift() })),
        },
      });
      open.push({ close: () => connection.end("test done") });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({ close: () => new Promise((done) => server.close(done)) });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : 0,
    get held() {
      return state.held;
    },
    release: () => {
      for (const release of releases.splice(0)) release();
    },
  };
}

test("the holding vault refuses an unpinned client before its protocol handshake", async () => {
  const held = await holdingVault();
  const stranger = selfSignedIdentity("pandeck-gateway-edge", "client");
  const lines: string[] = [];
  const remote = createRemoteVault(
    {
      host: "127.0.0.1",
      port: held.port,
      tls: {
        keyPem: stranger.keyPem,
        certPem: stranger.certPem,
        peerCertPem: vaultId.certPem,
      },
    },
    {
      profiles: () => [],
      liveLeases: () => [],
      report: () => {},
      log: (line) => lines.push(line),
    },
  );
  open.push(remote);
  await until(
    () => lines.some((line) => line.startsWith("vault unreachable:")),
    "the unpinned link refusal",
  );
  assert.equal(remote.connected(), false);
  assert.equal(
    lines.some((line) => line.startsWith("vault link up")),
    false,
  );
  assert.equal(held.held, 0);
});

test("bounded remote calls: a held reply answers unavailable on schedule, an aborted read at once, a late reply changes nothing", async () => {
  const held = await holdingVault();
  const remote = await link(held.port, 60);
  const started = Date.now();
  assert.deepEqual(await remote.integrationGet("u1", "atlassian"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await remote.integrationPut("u1", "atlassian", CREDENTIAL), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "atlassian"), {
    ok: false,
    unavailable: true,
  });
  assert.ok(Date.now() - started < 2_000, "each answered near its deadline");
  const aborted = new AbortController();
  aborted.abort();
  const sent = held.held;
  assert.deepEqual(
    await remote.integrationGet("u1", "atlassian", { signal: aborted.signal }),
    { ok: false, unavailable: true },
  );
  assert.equal(held.held, sent, "an aborted read sends no request");
  const pending = new AbortController();
  const read = remote.integrationGet("u1", "atlassian", {
    signal: pending.signal,
  });
  pending.abort();
  assert.deepEqual(await read, { ok: false, unavailable: true });
  held.release();
  await delay(50);
  remote.close();
  assert.deepEqual(await remote.integrationGet("u1", "atlassian"), {
    ok: false,
    unavailable: true,
  });
});

test("a remote Atlassian get still accepts an answer after 25 seconds", async () => {
  const held = await holdingVault();
  const remote = await link(held.port);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const reading = remote.integrationGet("u1", "atlassian");
    await until(() => held.held === 1, "the vault get");
    await vi.advanceTimersByTimeAsync(25_000);
    held.release();
    assert.equal((await reading).ok, true);
  } finally {
    held.release();
    vi.useRealTimers();
  }
});

// --- Atlassian OAuth records (Task-1411) -----------------------------------

const DIR_ID = integrationDirId("u1", "atlassian");
const plaintextOf = (dir: string): string =>
  join(dir, "accounts", DIR_ID, INTEGRATION_FILE);
const sealedOf = (dir: string): string =>
  join(dir, "sealed", DIR_ID, `${INTEGRATION_FILE}.sealed`);
const storedRefresh = (dir: string): unknown =>
  (
    JSON.parse(readFileSync(plaintextOf(dir), "utf8")) as Record<
      string,
      unknown
    >
  ).refreshToken;
const refreshesSent = (): string[] =>
  atl
    .on("token")
    .map((request) => JSON.parse(request.body) as Record<string, string>)
    .filter((body) => body.grant_type === "refresh_token")
    .map((body) => body.refresh_token!);
const connectU1 = (remote: RemoteVault) =>
  remote.integrationConnect("u1", "atlassian", {
    code: FAKE_CODE,
    redirectUri: FAKE_REDIRECT,
  });
const accessOf = (
  record: Awaited<ReturnType<RemoteVault["integrationGet"]>>,
) => {
  assert.equal(record.ok, true, JSON.stringify(record));
  return (
    JSON.parse((record as { credential: string }).credential) as {
      accessToken: string;
    }
  ).accessToken;
};
/** Every file under `accounts/` with its content. */
const accountsSnapshot = (dir: string): string =>
  JSON.stringify(
    readdirSync(join(dir, "accounts"), { recursive: true })
      .map(String)
      .sort()
      .map((name) => {
        try {
          return [name, readFileSync(join(dir, "accounts", name), "utf8")];
        } catch {
          return [name, "(directory)"];
        }
      }),
  );
const noSecretsIn = (lines: string[]): void => {
  for (const line of lines)
    assert.doesNotMatch(
      line,
      /fake-atl-|fake-atlassian-|(?<![A-Za-z0-9])u1(?![A-Za-z0-9])/,
      line,
    );
};

async function oauthVault(dir: string) {
  return vault(dir, {
    integrationClients: { atlassian: FAKE_CLIENT },
    atlassianEndpoint: atl.endpoint,
  });
}

/** A restart on `dir` (tmpfs plaintext gone), unlocked, linked. */
async function restarted(dir: string) {
  rmSync(join(dir, "accounts"), { recursive: true, force: true });
  const v = await oauthVault(dir);
  const remote = await link(v.port);
  assert.deepEqual(await unlock(v.control), {
    ok: true,
    opened: 1,
    unopened: 0,
  });
  return { v, remote };
}

test("connect over the link: a sealed record without the access token; access views, rejected and the record cap", async () => {
  const { dir } = sealingDir();
  const v = await oauthVault(dir);
  const remote = await link(v.port);
  assert.deepEqual(await connectU1(remote), { ok: false, locked: true });
  await unlock(v.control);
  atl.expiresInS = 60;
  const answer = await connectU1(remote);
  assert.deepEqual(answer, {
    ok: true,
    site: FAKE_SITE,
    cloudId: FAKE_CLOUD_ID,
  });
  assert.ok(existsSync(sealedOf(dir)));
  assert.doesNotMatch(readFileSync(sealedOf(dir), "utf8"), /fake-atl-/);
  assert.doesNotMatch(
    readFileSync(plaintextOf(dir), "utf8"),
    /fake-atl-access/,
  );
  assert.equal(storedRefresh(dir), atl.issuedRefresh.at(-1));
  // Due within the margin: the get refreshes, and the view crosses the link.
  const record = await remote.integrationGet("u1", "atlassian");
  assert.match(accessOf(record), /^fake-atl-access-\d+$/);
  assert.doesNotMatch(JSON.stringify(record), /fake-atl-refresh/);
  atl.token = jsonResponder(400, { error: "invalid_grant" });
  assert.deepEqual(await remote.integrationGet("u1", "atlassian"), {
    ok: false,
    rejected: true,
  });
  // A malformed connect is refused before the vault runs it.
  assert.deepEqual(
    await remote.integrationConnect("u1", "atlassian", {
      code: FAKE_CODE,
      redirectUri: "http://plain.example.test/callback",
    }),
    { ok: false, unavailable: true },
  );
  // A code over 8,192 characters is refused before the vault runs it; one of
  // 8,192 (Atlassian's grows with the scopes) reaches the exchange.
  assert.deepEqual(
    await remote.integrationConnect("u1", "atlassian", {
      code: "x".repeat(8_193),
      redirectUri: FAKE_REDIRECT,
    }),
    { ok: false, unavailable: true },
  );
  assert.deepEqual(
    await remote.integrationConnect("u1", "atlassian", {
      code: "x".repeat(8_192),
      redirectUri: FAKE_REDIRECT,
    }),
    { ok: false, rejected: true },
  );
  // The record cap is 16 KiB.
  assert.deepEqual(
    await remote.integrationPut(
      "u2",
      "atlassian",
      "x".repeat(MAX_INTEGRATION_CREDENTIAL),
    ),
    { ok: true },
  );
  assert.deepEqual(
    await remote.integrationPut(
      "u2",
      "atlassian",
      "x".repeat(MAX_INTEGRATION_CREDENTIAL + 1),
    ),
    { ok: false, unavailable: true },
  );
  assert.equal(MAX_INTEGRATION_CREDENTIAL, 16_384);
  noSecretsIn(v.lines);
});

for (const route of ["token", "resources"] as const)
  test(`a stop during a connect held at ${route === "token" ? "the code exchange" : "the site list"} waits, then the record is written and sealed before the flush`, async () => {
    const { dir } = sealingDir();
    const v = await oauthVault(dir);
    const remote = await link(v.port);
    await unlock(v.control);
    atl.expiresInS = 60;
    const held = atl.hold(route);
    const connecting = connectU1(remote);
    await held.arrived;
    let closed = false;
    const closing = v.close().then(() => (closed = true));
    await delay(150);
    assert.equal(closed, false, "the stop waits for the running connect");
    held.release();
    await closing;
    await connecting;
    const issued = atl.issuedRefresh.at(-1);
    assert.equal(storedRefresh(dir), issued);
    assert.ok(existsSync(sealedOf(dir)));
    const after = accountsSnapshot(dir);
    await delay(100);
    assert.equal(
      accountsSnapshot(dir),
      after,
      "nothing written after the stop",
    );
    remote.close();
    // The sealed record holds the exchanged token: the restart refreshes it.
    const again = await restarted(dir);
    accessOf(await again.remote.integrationGet("u1", "atlassian"));
    assert.equal(refreshesSent().at(-1), issued);
    noSecretsIn([...v.lines, ...again.v.lines]);
  });

test("a stop during a held refresh waits; the rotation is on disk and sealed, a queued clear refused", async () => {
  const { dir } = sealingDir();
  const v = await oauthVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  atl.expiresInS = 60;
  await connectU1(remote);
  const held = atl.hold("token");
  const reading = remote.integrationGet("u1", "atlassian");
  await held.arrived;
  const clearing = remote.integrationClear("u1", "atlassian");
  await delay(50);
  let closed = false;
  const closing = v.close().then(() => (closed = true));
  await delay(150);
  assert.equal(closed, false, "the stop waits for the running refresh");
  held.release();
  await closing;
  await reading;
  assert.deepEqual(await clearing, { ok: false, unavailable: true });
  const rotated = atl.issuedRefresh.at(-1);
  assert.equal(storedRefresh(dir), rotated, "the clear never ran");
  const after = accountsSnapshot(dir);
  await delay(100);
  assert.equal(accountsSnapshot(dir), after);
  remote.close();
  const again = await restarted(dir);
  accessOf(await again.remote.integrationGet("u1", "atlassian"));
  assert.equal(refreshesSent().at(-1), rotated);
  noSecretsIn([...v.lines, ...again.v.lines]);
});

// The same two stop cases for GitHub (Task-1444 AC8), plus `github.token`
// at close; the GitHub helpers are with the GitHub tests below.
for (const route of ["token", "user"] as const)
  test(`GitHub: a stop during a connect held at ${route === "token" ? "the code exchange" : "the identity check"} waits, then the record is written and sealed before the flush`, async () => {
    const { dir } = sealingDir();
    const v = await githubVault(dir);
    const remote = await link(v.port);
    await unlock(v.control);
    const held = github.hold(route);
    const connecting = connectGithubU1(remote);
    await held.arrived;
    let closed = false;
    const closing = v.close().then(() => (closed = true));
    await delay(150);
    assert.equal(closed, false, "the stop waits for the running connect");
    held.release();
    await closing;
    await connecting;
    const issued = github.issuedRefresh.at(-1);
    assert.equal(githubStored(dir).refreshToken, issued);
    assert.ok(existsSync(githubSealedOf(dir)));
    const after = accountsSnapshot(dir);
    await delay(100);
    assert.equal(
      accountsSnapshot(dir),
      after,
      "nothing written after the stop",
    );
    remote.close();
    const again = await githubRestarted(dir);
    assert.equal((await again.remote.integrationGet("u1", "github")).ok, true);
    assert.equal(githubRefreshesSent().at(-1), issued);
    noGithubSecretsIn([...v.lines, ...again.v.lines]);
  });

test("GitHub: a stop during a held refresh waits; the rotation is on disk and sealed, a queued clear refused", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  github.expiresInS = 60;
  await connectGithubU1(remote);
  const held = github.hold("token");
  const reading = remote.integrationGet("u1", "github");
  await held.arrived;
  const clearing = remote.integrationClear("u1", "github");
  await delay(50);
  let closed = false;
  const closing = v.close().then(() => (closed = true));
  await delay(150);
  assert.equal(closed, false, "the stop waits for the running refresh");
  held.release();
  await closing;
  await reading;
  assert.deepEqual(await clearing, { ok: false, unavailable: true });
  const rotated = github.issuedRefresh.at(-1);
  assert.equal(githubStored(dir).refreshToken, rotated, "the clear never ran");
  const after = accountsSnapshot(dir);
  await delay(100);
  assert.equal(accountsSnapshot(dir), after);
  remote.close();
  const again = await githubRestarted(dir);
  assert.equal((await again.remote.integrationGet("u1", "github")).ok, true);
  assert.equal(githubRefreshesSent().at(-1), rotated);
  noGithubSecretsIn([...v.lines, ...again.v.lines]);
});

test("GitHub: a mint held across a stop is cut and its token dropped; github.token after the stop calls nobody", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  await connectGithubU1(remote);
  github.addRepository("fake-owner/fake-repo", 9001, [FAKE_GITHUB_USER.login]);
  const held = github.hold("mint");
  const asking = remote.githubToken("u1", GITHUB_REPO);
  await held.arrived;
  const after = accountsSnapshot(dir);
  // The mint is not waited for: the stop ends while GitHub still holds it.
  await v.close();
  assert.deepEqual(await asking, { ok: false, unavailable: true });
  held.release();
  await delay(100);
  assert.equal(github.on("revoke").length, 0, "dropped, not revoked");
  assert.equal(accountsSnapshot(dir), after, "nothing written");
  const seen = github.seen.length;
  assert.deepEqual(await remote.githubToken("u1", GITHUB_REPO), {
    ok: false,
    unavailable: true,
  });
  // The vault's own integrations, closed, answer unavailable unasked.
  const closed = createVaultIntegrations({
    stateDir: dir,
    clients: { github: fakeGithubApp().client },
    githubEndpoint: github.endpoint,
  });
  await closed.close();
  assert.deepEqual(await closed.githubToken("u1", GITHUB_REPO), {
    ok: false,
    unavailable: true,
  });
  assert.equal(github.seen.length, seen, "nobody called after the stop");
  noGithubSecretsIn(v.lines);
});

test.each(["timeout", "abort", "disconnect"] as const)(
  "an edge %s during refresh leaves one flight for later callers and seals the rotation",
  async (mode) => {
    const { dir } = sealingDir();
    const v = await oauthVault(dir);
    const first = await link(v.port);
    await unlock(v.control);
    atl.expiresInS = 60;
    await connectU1(first);
    first.close();
    const remote = await link(v.port, mode === "timeout" ? 300 : undefined);
    atl.expiresInS = 3600;
    const sealed = readFileSync(sealedOf(dir), "utf8");
    const sent = refreshesSent().length;
    const held = atl.hold("token");
    const caller = new AbortController();
    try {
      const reading = remote.integrationGet("u1", "atlassian", {
        signal: caller.signal,
      });
      await held.arrived;
      if (mode === "abort") caller.abort();
      if (mode === "disconnect") remote.close();
      assert.deepEqual(await reading, { ok: false, unavailable: true });
      const joined = (
        mode === "disconnect" ? await link(v.port) : remote
      ).integrationGet("u1", "atlassian");
      held.release();
      accessOf(await joined);
      assert.equal(refreshesSent().length, sent + 1);
      assert.equal(storedRefresh(dir), atl.issuedRefresh.at(-1));
      assert.notEqual(readFileSync(sealedOf(dir), "utf8"), sealed);
      noSecretsIn(v.lines);
    } finally {
      held.release();
    }
  },
);

test("a timed-out Atlassian grant can recover and seal via one immediate reuse", async () => {
  const { dir } = sealingDir();
  const v = await vault(dir, {
    integrationClients: { atlassian: FAKE_CLIENT },
    atlassianEndpoint: { ...atl.endpoint, timeoutMs: 250 },
  });
  const remote = await link(v.port);
  await unlock(v.control);
  atl.expiresInS = 60;
  assert.equal((await connectU1(remote)).ok, true);
  const stored = storedRefresh(dir);
  const sealed = readFileSync(sealedOf(dir), "utf8");
  const sent = refreshesSent().length;
  const issued = atl.issuedRefresh.length;
  let attempts = 0;
  atl.expiresInS = 3600;
  atl.token = (request, res) => {
    // The provider rotates on both attempts, but the first answer is lost.
    atlToken(request, ++attempts === 1 ? { ...res, status: () => {} } : res);
  };
  accessOf(await remote.integrationGet("u1", "atlassian"));
  assert.deepEqual(refreshesSent().slice(sent), [stored, stored]);
  assert.equal(atl.issuedRefresh.length, issued + 2);
  assert.equal(storedRefresh(dir), atl.issuedRefresh.at(-1));
  assert.notEqual(readFileSync(sealedOf(dir), "utf8"), sealed);
  noSecretsIn(v.lines);
});

test("a failed seal after a refresh still answers; the record is sealed later and the rotation survives a restart", async () => {
  const { dir } = sealingDir();
  const v = await oauthVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  atl.expiresInS = 60;
  await connectU1(remote);
  // The record's sealed directory refuses the write once.
  chmodSync(join(dir, "sealed", DIR_ID), 0o500);
  let rotated: string | undefined;
  try {
    accessOf(await remote.integrationGet("u1", "atlassian"));
    rotated = atl.issuedRefresh.at(-1);
    assert.equal(storedRefresh(dir), rotated);
  } finally {
    chmodSync(join(dir, "sealed", DIR_ID), 0o700);
  }
  const failures = v.lines.filter((line) => line.includes("sealing"));
  assert.deepEqual(failures, [
    `sealing account ${DIR_ID} failed; the sweep retries`,
  ]);
  // The stop's flush seals what drifted and reports nothing unsealed.
  remote.close();
  await v.close();
  const again = await restarted(dir);
  accessOf(await again.remote.integrationGet("u1", "atlassian"));
  assert.equal(refreshesSent().at(-1), rotated);
  noSecretsIn([...v.lines, ...again.v.lines]);
});

// --- Slack OAuth records (Task-1452) ---------------------------------------

const SLACK_DIR_ID = integrationDirId("u1", "slack");
const slackPlaintextOf = (dir: string, dirId = SLACK_DIR_ID): string =>
  join(dir, "accounts", dirId, INTEGRATION_FILE);
const slackSealedOf = (dir: string): string =>
  join(dir, "sealed", SLACK_DIR_ID, `${INTEGRATION_FILE}.sealed`);
const slackStored = (dir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(slackPlaintextOf(dir), "utf8")) as Record<
    string,
    unknown
  >;
const connectSlackU1 = (remote: RemoteVault, team?: string) =>
  remote.integrationConnect("u1", "slack", {
    code: FAKE_SLACK_CODE,
    redirectUri: FAKE_SLACK_REDIRECT,
    ...(team !== undefined ? { team } : {}),
  });
const noSlackSecretsIn = (lines: string[]): void => {
  for (const line of lines)
    assert.doesNotMatch(
      line,
      /fake-slack-|fake-atl-|fake-atlassian-|(?<![A-Za-z0-9])u1(?![A-Za-z0-9])|UFAKE|TFAKE/,
      line,
    );
};

async function bothVault(dir: string) {
  return vault(dir, {
    integrationClients: { atlassian: FAKE_CLIENT, slack: FAKE_SLACK_CLIENT },
    atlassianEndpoint: atl.endpoint,
    slackEndpoint: slack.endpoint,
  });
}

/**
 * A bare `gateway-vault` client on the pinned link: sends any body, answers
 * the reply's body or `refused` for a request error.
 */
async function rawLink(
  port: number,
  protocol: ConnectionProtocol = GATEWAY_VAULT_PROTOCOL,
): Promise<(method: string, json: unknown) => Promise<unknown>> {
  const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const dialed = tls.connect({
      host: "127.0.0.1",
      port,
      key: edgeId.keyPem,
      cert: edgeId.certPem,
      ca: vaultId.certPem,
      rejectUnauthorized: false,
    });
    dialed.once("secureConnect", () => resolve(dialed));
    dialed.once("error", reject);
  });
  const connection = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "pandeck-gateway-edge" },
    protocol,
    handlers: {
      [VAULT_METHODS.report]: () => Promise.resolve(vaultMessage({})),
    },
    limits: VAULT_LIMITS,
  });
  open.push({ close: () => connection.end("test done") });
  await connection.request(VAULT_METHODS.hello, vaultMessage({}));
  return (method, json) =>
    connection.request(method, vaultMessage(json)).then(
      (payload) => vaultBody(payload),
      () => "refused",
    );
}

test("Slack over the link: connect seals a record without the access token; get rotates, rejected, clear deletes", async () => {
  const { dir } = sealingDir();
  const v = await bothVault(dir);
  const remote = await link(v.port);
  assert.deepEqual(await connectSlackU1(remote), { ok: false, locked: true });
  assert.equal(slack.seen.length, 0, "a locked vault calls nobody");
  await unlock(v.control);
  slack.expiresInS = 60;
  assert.deepEqual(await connectSlackU1(remote, FAKE_TEAM_ID), {
    ok: true,
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
  });
  assert.ok(existsSync(slackSealedOf(dir)));
  assert.doesNotMatch(readFileSync(slackSealedOf(dir), "utf8"), /fake-slack-/);
  const plaintext = readFileSync(slackPlaintextOf(dir), "utf8");
  assert.doesNotMatch(plaintext, /fake-slack-access/);
  assert.doesNotMatch(plaintext, /accessToken/);
  const exchanged = slack.issuedRefresh.at(-1);
  assert.deepEqual(slackStored(dir), {
    kind: "slack-oauth",
    v: 1,
    teamId: FAKE_TEAM_ID,
    teamName: FAKE_TEAM_NAME,
    workspaceHost: FAKE_WORKSPACE_HOST,
    userId: FAKE_USER_ID,
    refreshToken: exchanged,
    scope: FAKE_SLACK_SCOPE,
  });
  // Due within the margin: the get rotates, and the view crosses the link.
  const record = await remote.integrationGet("u1", "slack");
  assert.equal(record.ok, true, JSON.stringify(record));
  const view = JSON.parse((record as { credential: string }).credential) as {
    accessToken: string;
  };
  assert.deepEqual(Object.keys(view), [
    "kind",
    "teamId",
    "teamName",
    "workspaceHost",
    "userId",
    "scope",
    "accessToken",
    "expiresAt",
  ]);
  assert.equal(view.accessToken, slack.issuedAccess.at(-1));
  assert.doesNotMatch(JSON.stringify(record), /fake-slack-refresh/);
  assert.deepEqual(slack.refreshesSent(), [exchanged]);
  assert.equal(slackStored(dir).refreshToken, slack.issuedRefresh.at(-1));
  slack.access = slackJson(200, { ok: false, error: "invalid_refresh_token" });
  assert.deepEqual(await remote.integrationGet("u1", "slack"), {
    ok: false,
    rejected: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "slack"), { ok: true });
  assert.equal(existsSync(slackPlaintextOf(dir)), false);
  assert.equal(existsSync(slackSealedOf(dir)), false);
  assert.deepEqual(await remote.integrationGet("u1", "slack"), {
    ok: false,
    absent: true,
  });
  noSlackSecretsIn(v.lines);
});

test("Slack over the link: a team mismatch stores nothing; a put, a site with Slack and a team with Atlassian are refused before any effect", async () => {
  const { dir } = sealingDir();
  const v = await bothVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  const before = accountsSnapshot(dir);
  assert.deepEqual(await connectSlackU1(remote, "TOTHER0001"), {
    ok: false,
    team: "mismatch",
  });
  assert.equal(slack.on("authTest").length, 0);
  // Only a connect writes a Slack record.
  assert.deepEqual(await remote.integrationPut("u1", "slack", CREDENTIAL), {
    ok: false,
    unavailable: true,
  });
  const raw = await rawLink(v.port);
  const connect = {
    userId: "u1",
    code: FAKE_SLACK_CODE,
    redirectUri: FAKE_SLACK_REDIRECT,
  };
  const sent = slack.seen.length + atl.seen.length;
  for (const body of [
    { ...connect, integration: "slack", site: FAKE_SITE },
    { ...connect, integration: "atlassian", team: FAKE_TEAM_ID },
    { ...connect, integration: "slack", team: "not-a-team" },
    { ...connect, integration: "slack", team: 7 },
    // GitHub's connect takes neither preset; an unknown provider is refused.
    { ...connect, integration: "github", team: FAKE_TEAM_ID },
    { ...connect, integration: "github", site: FAKE_SITE },
    { ...connect, integration: "gitlab" },
  ])
    assert.equal(
      await raw(VAULT_METHODS.integrationConnect, body),
      "refused",
      JSON.stringify(body),
    );
  assert.equal(
    await raw(VAULT_METHODS.integrationPut, {
      userId: "u1",
      integration: "slack",
      credential: CREDENTIAL,
    }),
    "refused",
  );
  assert.equal(slack.seen.length + atl.seen.length, sent, "nobody called");
  assert.equal(accountsSnapshot(dir), before, "nothing written");
  noSlackSecretsIn(v.lines);
});

test("connect answers decode per integration; any other shape is unavailable", async () => {
  const name = "n".repeat(256);
  const answers: [Integration, unknown, unknown][] = [
    [
      "slack",
      { ok: true, teamId: FAKE_TEAM_ID },
      { ok: true, teamId: FAKE_TEAM_ID },
    ],
    [
      "slack",
      { ok: true, teamId: FAKE_TEAM_ID, teamName: name },
      { ok: true, teamId: FAKE_TEAM_ID, teamName: name },
    ],
    ["slack", { ok: false, team: "mismatch" }, { ok: false, team: "mismatch" }],
    ["slack", { ok: false, rejected: true }, { ok: false, rejected: true }],
    [
      "slack",
      { ok: false, unreachable: true },
      { ok: false, unreachable: true },
    ],
    [
      "slack",
      { ok: false, notConfigured: true },
      { ok: false, notConfigured: true },
    ],
    ["slack", { ok: false, locked: true }, { ok: false, locked: true }],
    ["slack", { ok: true, teamId: "tfake" }, { ok: false, unavailable: true }],
    [
      "slack",
      { ok: true, teamId: FAKE_TEAM_ID, teamName: "" },
      { ok: false, unavailable: true },
    ],
    [
      "slack",
      { ok: true, teamId: FAKE_TEAM_ID, teamName: `${name}n` },
      { ok: false, unavailable: true },
    ],
    [
      "slack",
      { ok: true, teamId: FAKE_TEAM_ID, teamName: 1 },
      { ok: false, unavailable: true },
    ],
    [
      "slack",
      { ok: true, site: FAKE_SITE, cloudId: FAKE_CLOUD_ID },
      { ok: false, unavailable: true },
    ],
    ["slack", { ok: false, site: "missing" }, { ok: false, unavailable: true }],
    ["slack", { ok: false, team: "other" }, { ok: false, unavailable: true }],
    ["slack", "ok", { ok: false, unavailable: true }],
    [
      "atlassian",
      { ok: true, teamId: FAKE_TEAM_ID },
      { ok: false, unavailable: true },
    ],
    [
      "atlassian",
      { ok: false, team: "mismatch" },
      { ok: false, unavailable: true },
    ],
    [
      "atlassian",
      { ok: true, site: FAKE_SITE, cloudId: FAKE_CLOUD_ID },
      { ok: true, site: FAKE_SITE, cloudId: FAKE_CLOUD_ID },
    ],
    [
      "atlassian",
      { ok: false, site: "ambiguous" },
      { ok: false, site: "ambiguous" },
    ],
  ];
  const held = await holdingVault(answers.map(([, answer]) => answer));
  const remote = await link(held.port);
  for (const [integration, answer, decoded] of answers) {
    const request = { code: FAKE_CODE, redirectUri: FAKE_REDIRECT };
    assert.deepEqual(
      integration === "slack"
        ? await remote.integrationConnect("u1", "slack", request)
        : await remote.integrationConnect("u1", "atlassian", request),
      decoded,
      JSON.stringify(answer),
    );
  }
});

test("Slack: an edge-side timeout during a held refresh answers unavailable; the vault still stores and serves the rotation", async () => {
  const { dir } = sealingDir();
  const v = await bothVault(dir);
  const first = await link(v.port);
  await unlock(v.control);
  slack.expiresInS = 60;
  await connectSlackU1(first);
  first.close();
  const remote = await link(v.port, 300);
  slack.expiresInS = 43_200;
  const held = slack.hold("access");
  const reading = remote.integrationGet("u1", "slack");
  await held.arrived;
  assert.deepEqual(await reading, { ok: false, unavailable: true });
  held.release();
  const rotated = (): boolean =>
    slackStored(dir).refreshToken === slack.issuedRefresh.at(-1);
  await until(rotated, "the rotated record");
  assert.ok(existsSync(slackSealedOf(dir)));
  const sent = slack.refreshesSent().length;
  // Cached by the finished refresh: no second refresh.
  const record = await remote.integrationGet("u1", "slack");
  assert.equal(record.ok, true, JSON.stringify(record));
  assert.equal(slack.refreshesSent().length, sent);
  noSlackSecretsIn(v.lines);
});

test("Atlassian and Slack side by side over the link: separate records and refreshes; clearing one leaves the other", async () => {
  const { dir } = sealingDir();
  const v = await bothVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  atl.expiresInS = 60;
  slack.expiresInS = 60;
  const [atlassian, slackAnswer] = await Promise.all([
    connectU1(remote),
    connectSlackU1(remote),
  ]);
  assert.equal(atlassian.ok, true, JSON.stringify(atlassian));
  assert.equal(slackAnswer.ok, true, JSON.stringify(slackAnswer));
  assert.notEqual(DIR_ID, SLACK_DIR_ID);
  assert.equal(storedRefresh(dir), atl.issuedRefresh.at(-1));
  assert.equal(slackStored(dir).refreshToken, slack.issuedRefresh.at(-1));
  const atlBefore = refreshesSent().length;
  const [a, s] = await Promise.all([
    remote.integrationGet("u1", "atlassian"),
    remote.integrationGet("u1", "slack"),
  ]);
  assert.match(accessOf(a), /^fake-atl-access-\d+$/);
  assert.equal(accessOf(s), slack.issuedAccess.at(-1));
  assert.equal(refreshesSent().length, atlBefore + 1);
  assert.equal(slack.refreshesSent().length, 1);
  assert.deepEqual(await remote.integrationClear("u1", "slack"), { ok: true });
  assert.deepEqual(await remote.integrationGet("u1", "slack"), {
    ok: false,
    absent: true,
  });
  accessOf(await remote.integrationGet("u1", "atlassian"));
  assert.ok(existsSync(sealedOf(dir)));
  noSlackSecretsIn(v.lines);
});

// --- GitHub OAuth records (Task-1444) --------------------------------------

const GH_DIR_ID = integrationDirId("u1", "github");
const githubPlaintextOf = (dir: string): string =>
  join(dir, "accounts", GH_DIR_ID, INTEGRATION_FILE);
const githubSealedOf = (dir: string): string =>
  join(dir, "sealed", GH_DIR_ID, `${INTEGRATION_FILE}.sealed`);
const githubStored = (dir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(githubPlaintextOf(dir), "utf8")) as Record<
    string,
    unknown
  >;
const githubRefreshesSent = (): string[] =>
  github
    .on("token")
    .filter((request) => request.form.grant_type === "refresh_token")
    .map((request) => request.form.refresh_token ?? "");
const connectGithubU1 = (remote: RemoteVault, code = FAKE_GITHUB_CODE) =>
  remote.integrationConnect("u1", "github", {
    code,
    redirectUri: FAKE_GITHUB_REDIRECT,
  });
const noGithubSecretsIn = (lines: string[]): void => {
  for (const line of lines)
    assert.doesNotMatch(
      line,
      /fake-gh-|fake-github-|fake-user|fake-other|(?<![A-Za-z0-9])u1(?![A-Za-z0-9])|BEGIN|PRIVATE|eyJ/,
      line,
    );
};

async function githubVault(
  dir: string,
  extra: Partial<VaultServerOptions> = {},
) {
  return vault(dir, {
    integrationClients: {
      atlassian: FAKE_CLIENT,
      slack: FAKE_SLACK_CLIENT,
      github: fakeGithubApp().client,
    },
    atlassianEndpoint: atl.endpoint,
    slackEndpoint: slack.endpoint,
    githubEndpoint: github.endpoint,
    ...extra,
  });
}

/** A restart on `dir` (tmpfs plaintext gone), unlocked, linked. */
async function githubRestarted(dir: string) {
  rmSync(join(dir, "accounts"), { recursive: true, force: true });
  const v = await githubVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  return { v, remote };
}

const GITHUB_REPO = { owner: "fake-owner", repo: "fake-repo" };

// --- Google OAuth records (Task-1573) --------------------------------------

const GOOGLE_DIR_ID = integrationDirId("u1", "google");
const googlePlaintextOf = (dir: string): string =>
  join(dir, "accounts", GOOGLE_DIR_ID, INTEGRATION_FILE);
const googleSealedOf = (dir: string): string =>
  join(dir, "sealed", GOOGLE_DIR_ID, `${INTEGRATION_FILE}.sealed`);
const googleStored = (dir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(googlePlaintextOf(dir), "utf8")) as Record<
    string,
    unknown
  >;
const connectGoogleU1 = (remote: RemoteVault, subject?: string) =>
  remote.integrationConnect("u1", "google", {
    code: FAKE_GOOGLE_CODE,
    redirectUri: FAKE_GOOGLE_REDIRECT,
    ...(subject !== undefined ? { subject } : {}),
  });
const noGoogleSecretsIn = (lines: string[]): void => {
  for (const line of lines)
    assert.doesNotMatch(
      line,
      /SENTINEL|FAKE-|@|example\.test|invalid_grant|invalid_client|(?<![A-Za-z0-9])u1(?![A-Za-z0-9])/,
      line,
    );
};

async function googleVault(dir: string) {
  return vault(dir, {
    integrationClients: {
      atlassian: FAKE_CLIENT,
      slack: FAKE_SLACK_CLIENT,
      google: FAKE_GOOGLE_CLIENT,
    },
    atlassianEndpoint: atl.endpoint,
    slackEndpoint: slack.endpoint,
    googleEndpoint: google.endpoint,
  });
}

/**
 * A bare `gateway-vault` client on the pinned link that answers each
 * request's body, or the request error's code.
 */
async function rawCodeLink(
  port: number,
): Promise<(method: string, json: unknown) => Promise<unknown>> {
  const socket = await new Promise<tls.TLSSocket>((resolve, reject) => {
    const dialed = tls.connect({
      host: "127.0.0.1",
      port,
      key: edgeId.keyPem,
      cert: edgeId.certPem,
      ca: vaultId.certPem,
      rejectUnauthorized: false,
    });
    dialed.once("secureConnect", () => resolve(dialed));
    dialed.once("error", reject);
  });
  const connection = new WorkerConnection(socketEndpoint(socket), {
    handshake: { role: "worker", workerId: "pandeck-gateway-edge" },
    protocol: GATEWAY_VAULT_PROTOCOL,
    handlers: {
      [VAULT_METHODS.report]: () => Promise.resolve(vaultMessage({})),
    },
    limits: VAULT_LIMITS,
  });
  open.push({ close: () => connection.end("test done") });
  await connection.request(VAULT_METHODS.hello, vaultMessage({}));
  return (method, json) =>
    connection.request(method, vaultMessage(json)).then(
      (payload) => vaultBody(payload),
      (err: unknown) =>
        err instanceof WorkerRequestError ? err.code : "no request error",
    );
}

test("Google over the link: connect seals a record without the access token; get refreshes keeping the refresh token; rejected keeps the record; clear deletes", async () => {
  const { dir } = sealingDir();
  const v = await googleVault(dir);
  const remote = await link(v.port);
  assert.deepEqual(await connectGoogleU1(remote, FAKE_GOOGLE_SUB), {
    ok: false,
    locked: true,
  });
  assert.equal(google.seen.length, 0, "a locked vault calls nobody");
  await unlock(v.control);
  google.expiresInS = 60;
  assert.deepEqual(await connectGoogleU1(remote, FAKE_GOOGLE_SUB), {
    ok: true,
    email: FAKE_GOOGLE_EMAIL,
    scope: FAKE_GOOGLE_SCOPE,
  });
  assert.ok(existsSync(googleSealedOf(dir)));
  assert.doesNotMatch(readFileSync(googleSealedOf(dir), "utf8"), /SENTINEL/);
  const exchanged = google.issuedRefresh.at(-1);
  assert.deepEqual(googleStored(dir), {
    kind: "google-oauth",
    v: 1,
    subject: FAKE_GOOGLE_SUB,
    email: FAKE_GOOGLE_EMAIL,
    refreshToken: exchanged,
    scope: FAKE_GOOGLE_SCOPE,
  });
  assert.doesNotMatch(
    readFileSync(googlePlaintextOf(dir), "utf8"),
    /ACCESS|accessToken/,
  );
  // Due within the margin: the get refreshes, and the view crosses the link.
  google.expiresInS = 3599;
  const record = await remote.integrationGet("u1", "google");
  assert.equal(record.ok, true, JSON.stringify(record));
  const view = JSON.parse((record as { credential: string }).credential) as {
    accessToken: string;
  };
  assert.deepEqual(Object.keys(view), [
    "kind",
    "subject",
    "email",
    "scope",
    "accessToken",
    "expiresAt",
  ]);
  assert.equal(view.accessToken, google.issuedAccess.at(-1));
  assert.doesNotMatch(JSON.stringify(record), /REFRESH/);
  assert.deepEqual(google.refreshesSent(), [exchanged]);
  assert.equal(googleStored(dir).refreshToken, exchanged, "no rotation");
  assert.ok(existsSync(googleSealedOf(dir)));
  // Expired again, then Google says the grant is dead: rejected, kept.
  google.token = googleJson(400, { error: "invalid_grant" });
  const restarted = await googleVault(dir);
  await unlock(restarted.control);
  const second = await link(restarted.port);
  assert.deepEqual(await second.integrationGet("u1", "google"), {
    ok: false,
    rejected: true,
  });
  assert.ok(existsSync(googlePlaintextOf(dir)), "kept until connect or clear");
  assert.deepEqual(await second.integrationClear("u1", "google"), { ok: true });
  assert.equal(existsSync(googlePlaintextOf(dir)), false);
  assert.equal(existsSync(googleSealedOf(dir)), false);
  assert.deepEqual(await second.integrationGet("u1", "google"), {
    ok: false,
    absent: true,
  });
  noGoogleSecretsIn([...v.lines, ...restarted.lines]);
});

test("Google over the link: another account stores nothing; malformed connect params and a put are invalid_params before any effect", async () => {
  const { dir } = sealingDir();
  const v = await googleVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  assert.deepEqual(
    await connectGoogleU1(remote, "FAKE-GOOGLE-SUB-SENTINEL-OTHER"),
    { ok: false, account: "mismatch" },
  );
  assert.equal(existsSync(googlePlaintextOf(dir)), false);
  assert.deepEqual(await remote.integrationPut("u1", "google", CREDENTIAL), {
    ok: false,
    unavailable: true,
  });
  // One edge at a time: the remote's redial would replace the raw link.
  remote.close();
  const raw = await rawCodeLink(v.port);
  const connect = {
    userId: "u1",
    integration: "google",
    code: FAKE_GOOGLE_CODE,
    redirectUri: FAKE_GOOGLE_REDIRECT,
  };
  google.reset();
  const called = slack.seen.length + atl.seen.length;
  for (const body of [
    { ...connect, subject: "" },
    { ...connect, subject: 7 },
    { ...connect, subject: "has space" },
    { ...connect, subject: "s".repeat(256) },
    { ...connect, subject: null },
    // Each preset only with its own integration.
    { ...connect, site: FAKE_SITE },
    { ...connect, team: FAKE_TEAM_ID },
    { ...connect, integration: "slack", subject: FAKE_GOOGLE_SUB },
    { ...connect, integration: "atlassian", subject: FAKE_GOOGLE_SUB },
    { ...connect, integration: "github", subject: FAKE_GOOGLE_SUB },
    { ...connect, code: undefined },
    { ...connect, code: "has space" },
    {
      ...connect,
      redirectUri: "http://gateway.example.test/auth/google/callback",
    },
    { ...connect, userId: "not a user" },
  ])
    assert.equal(
      await raw(VAULT_METHODS.integrationConnect, body),
      VAULT_INVALID_PARAMS,
      JSON.stringify(body),
    );
  assert.equal(
    await raw(VAULT_METHODS.integrationPut, {
      userId: "u1",
      integration: "google",
      credential: CREDENTIAL,
    }),
    VAULT_INVALID_PARAMS,
  );
  assert.equal(google.seen.length, 0, "Google never called");
  assert.equal(slack.seen.length + atl.seen.length, called);
  assert.equal(existsSync(join(dir, "accounts", GOOGLE_DIR_ID)), false);
  // A well-formed one still connects on the same link.
  assert.deepEqual(
    await raw(VAULT_METHODS.integrationConnect, {
      ...connect,
      subject: FAKE_GOOGLE_SUB,
    }),
    {
      connect: { ok: true, email: FAKE_GOOGLE_EMAIL, scope: FAKE_GOOGLE_SCOPE },
    },
  );
  noGoogleSecretsIn(v.lines);
});

test("a Google connect without the vault's Google client answers notConfigured and calls nobody", async () => {
  const { dir } = sealingDir();
  const v = await bothVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  assert.deepEqual(await connectGoogleU1(remote, FAKE_GOOGLE_SUB), {
    ok: false,
    notConfigured: true,
  });
  assert.equal(google.seen.length, 0);
});

test("Google connect answers decode: an address and scopes, a mismatch or a shared failure; any other shape is unavailable", async () => {
  const answers: [unknown, unknown][] = [
    [
      { ok: true, email: FAKE_GOOGLE_EMAIL, scope: FAKE_GOOGLE_SCOPE },
      { ok: true, email: FAKE_GOOGLE_EMAIL, scope: FAKE_GOOGLE_SCOPE },
    ],
    [
      { ok: true, email: FAKE_GOOGLE_EMAIL, scope: "" },
      { ok: true, email: FAKE_GOOGLE_EMAIL, scope: "" },
    ],
    [
      { ok: false, account: "mismatch" },
      { ok: false, account: "mismatch" },
    ],
    [
      { ok: false, rejected: true },
      { ok: false, rejected: true },
    ],
    [
      { ok: false, unreachable: true },
      { ok: false, unreachable: true },
    ],
    [
      { ok: false, notConfigured: true },
      { ok: false, notConfigured: true },
    ],
    [
      { ok: false, locked: true },
      { ok: false, locked: true },
    ],
    [
      { ok: true, email: "no-at-sign", scope: FAKE_GOOGLE_SCOPE },
      { ok: false, unavailable: true },
    ],
    [
      { ok: true, email: FAKE_GOOGLE_EMAIL },
      { ok: false, unavailable: true },
    ],
    [
      { ok: true, email: FAKE_GOOGLE_EMAIL, scope: "s".repeat(2049) },
      { ok: false, unavailable: true },
    ],
    [
      { ok: true, scope: FAKE_GOOGLE_SCOPE },
      { ok: false, unavailable: true },
    ],
    [
      { ok: false, account: "other" },
      { ok: false, unavailable: true },
    ],
    [
      { ok: false, team: "mismatch" },
      { ok: false, unavailable: true },
    ],
    [
      { ok: true, login: "fake-user" },
      { ok: false, unavailable: true },
    ],
    ["ok", { ok: false, unavailable: true }],
  ];
  const held = await holdingVault(answers.map(([answer]) => answer));
  const remote = await link(held.port);
  for (const [answer, decoded] of answers)
    assert.deepEqual(
      await connectGoogleU1(remote, FAKE_GOOGLE_SUB),
      decoded,
      JSON.stringify(answer),
    );
});

test("a 1.5 edge links to an older vault: Google answers unavailable, never absent; the link stays up", async () => {
  const old = await vault12();
  const remote = await link(old.port);
  assert.deepEqual(await remote.integrationGet("u1", "google"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "google"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await connectGoogleU1(remote, FAKE_GOOGLE_SUB), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await remote.integrationGet("u1", "slack"), {
    ok: true,
    credential: '{"which":"slack"}',
  });
  assert.ok(remote.connected(), "the link stays up");
});

test("github.token over the link: locked, then a proven read token; invalid is never sent; denied and absent cross", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  github.addRepository("fake-owner/fake-repo", 9001, [FAKE_GITHUB_USER.login]);
  assert.deepEqual(await remote.githubToken("u1", GITHUB_REPO), {
    ok: false,
    locked: true,
  });
  assert.equal(github.seen.length, 0, "a locked vault calls nobody");
  await unlock(v.control);
  await connectGithubU1(remote);
  const answer = await remote.githubToken("u1", GITHUB_REPO);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal((answer as { token: string }).token, github.minted.at(-1));
  assert.ok((answer as { expiresAt: number }).expiresAt > Date.now());
  assert.equal(
    github.on("mint")[0]?.body,
    JSON.stringify({
      repository_ids: [9001],
      permissions: { contents: "read", metadata: "read" },
    }),
  );
  const seen = github.seen.length;
  for (const request of [
    { ...GITHUB_REPO, access: "write" },
    { ...GITHUB_REPO, access: "read" },
    { owner: "fake-owner", repo: ".." },
  ])
    assert.deepEqual(
      await remote.githubToken("u1", request as typeof GITHUB_REPO),
      { ok: false, invalid: true },
    );
  assert.equal(github.seen.length, seen, "never sent");
  assert.deepEqual(
    await remote.githubToken("u1", { owner: "fake-owner", repo: "gone" }),
    { ok: false, denied: true },
  );
  assert.deepEqual(await remote.githubToken("u2", GITHUB_REPO), {
    ok: false,
    absent: true,
  });
  noGithubSecretsIn(v.lines);
});

test("github.token: the edge answers unavailable at its bound while the vault still holds the call", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port, 300);
  await unlock(v.control);
  await connectGithubU1(remote);
  github.addRepository("fake-owner/fake-repo", 9001, [FAKE_GITHUB_USER.login]);
  const held = github.hold("repo");
  const started = Date.now();
  const asking = remote.githubToken("u1", GITHUB_REPO);
  await held.arrived;
  assert.deepEqual(await asking, { ok: false, unavailable: true });
  assert.ok(Date.now() - started < 2_000);
  held.release();
  noGithubSecretsIn(v.lines);
});

test("GitHub over the link: connect seals a record without the access token; the view crosses; rejected keeps the record; clear deletes", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  assert.deepEqual(await connectGithubU1(remote), { ok: false, locked: true });
  assert.equal(github.seen.length, 0, "a locked vault calls nobody");
  await unlock(v.control);
  assert.deepEqual(await connectGithubU1(remote), {
    ok: true,
    login: FAKE_GITHUB_USER.login,
  });
  assert.equal(github.on("user").length, 1);
  assert.ok(existsSync(githubSealedOf(dir)));
  assert.doesNotMatch(readFileSync(githubSealedOf(dir), "utf8"), /fake-gh-/);
  const plaintext = readFileSync(githubPlaintextOf(dir), "utf8");
  assert.doesNotMatch(plaintext, /fake-gh-user-access|accessToken/);
  const stored = githubStored(dir);
  assert.deepEqual(
    { ...stored, refreshExpiresAt: typeof stored.refreshExpiresAt },
    {
      kind: "github-oauth",
      v: 1,
      login: FAKE_GITHUB_USER.login,
      githubUserId: FAKE_GITHUB_USER.id,
      refreshToken: github.issuedRefresh.at(-1),
      refreshExpiresAt: "number",
    },
  );
  assert.ok(
    Math.abs(
      (stored.refreshExpiresAt as number) - (Date.now() + 15_638_400_000),
    ) < 60_000,
  );
  // Fresh from the connect: the view crosses the link without a refresh.
  const record = await remote.integrationGet("u1", "github");
  assert.equal(record.ok, true, JSON.stringify(record));
  const view = JSON.parse((record as { credential: string }).credential) as {
    accessToken: string;
  };
  // 1.4 (Task-1566): the view names the GitHub user id, the identity
  // evidence for a personal access token.
  assert.deepEqual(Object.keys(view), [
    "kind",
    "login",
    "githubUserId",
    "accessToken",
    "expiresAt",
  ]);
  assert.equal(
    (view as unknown as { githubUserId: number }).githubUserId,
    FAKE_GITHUB_USER.id,
  );
  assert.equal(view.accessToken, github.issuedAccess.at(-1));
  assert.doesNotMatch(JSON.stringify(record), /fake-gh-refresh/);
  assert.deepEqual(githubRefreshesSent(), []);
  // A put for GitHub is refused: only a connect writes its record.
  assert.deepEqual(await remote.integrationPut("u1", "github", CREDENTIAL), {
    ok: false,
    unavailable: true,
  });
  assert.equal(githubStored(dir).refreshToken, github.issuedRefresh.at(-1));
  // A refused code stores nothing over the record.
  assert.deepEqual(await connectGithubU1(remote, "fake-wrong-code"), {
    ok: false,
    rejected: true,
  });
  assert.equal(githubStored(dir).login, FAKE_GITHUB_USER.login);
  assert.deepEqual(await remote.integrationClear("u1", "github"), { ok: true });
  assert.equal(existsSync(githubPlaintextOf(dir)), false);
  assert.equal(existsSync(githubSealedOf(dir)), false);
  assert.deepEqual(await remote.integrationGet("u1", "github"), {
    ok: false,
    absent: true,
  });
  noGithubSecretsIn(v.lines);
});

test("GitHub: the first get after a restart refreshes once for two readers; the rotation is stored and sealed; a reused token is rejected and the record kept", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  await connectGithubU1(remote);
  const exchanged = github.issuedRefresh.at(-1)!;
  remote.close();
  await v.close();
  open.length = 0;
  const again = await githubRestarted(dir);
  const [a, b] = await Promise.all([
    again.remote.integrationGet("u1", "github"),
    again.remote.integrationGet("u1", "github"),
  ]);
  assert.deepEqual(a, b);
  assert.equal(a.ok, true);
  assert.deepEqual(githubRefreshesSent(), [exchanged], "one refresh");
  const rotated = github.issuedRefresh.at(-1)!;
  assert.notEqual(rotated, exchanged);
  assert.equal(githubStored(dir).refreshToken, rotated);
  assert.doesNotMatch(readFileSync(githubSealedOf(dir), "utf8"), /fake-gh-/);
  // S1a a9-old-refresh: the spent token is refused; the record stays.
  github.expiresInS = 60;
  writeFileSync(
    githubPlaintextOf(dir),
    JSON.stringify({ ...githubStored(dir), refreshToken: exchanged }),
  );
  again.remote.close();
  await again.v.close();
  open.length = 0;
  const third = await githubRestarted(dir);
  assert.deepEqual(await third.remote.integrationGet("u1", "github"), {
    ok: false,
    rejected: true,
  });
  assert.equal(githubStored(dir).refreshToken, exchanged, "record kept");
  noGithubSecretsIn([...v.lines, ...again.v.lines, ...third.v.lines]);
});

test("GitHub: a refresh that times out answers unavailable; the next get sends the same stored token", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  github.expiresInS = 60;
  await connectGithubU1(remote);
  const stored = githubStored(dir).refreshToken;
  github.endpoint.timeoutMs = 200;
  github.script.token = () => {};
  assert.deepEqual(await remote.integrationGet("u1", "github"), {
    ok: false,
    unavailable: true,
  });
  delete github.script.token;
  delete github.endpoint.timeoutMs;
  assert.equal((await remote.integrationGet("u1", "github")).ok, true);
  assert.deepEqual(githubRefreshesSent(), [stored, stored]);
  assert.equal(githubStored(dir).refreshToken, github.issuedRefresh.at(-1));
  noGithubSecretsIn(v.lines);
});

test("GitHub: the wire refuses a put, a site or team preset and an unknown provider before any effect; the identity is the new one after a reconnect", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  await unlock(v.control);
  const raw = await rawLink(v.port);
  const before = accountsSnapshot(dir);
  const connect = {
    userId: "u1",
    code: FAKE_GITHUB_CODE,
    redirectUri: FAKE_GITHUB_REDIRECT,
  };
  for (const [method, body] of [
    [
      VAULT_METHODS.integrationConnect,
      { ...connect, integration: "github", team: FAKE_TEAM_ID },
    ],
    [
      VAULT_METHODS.integrationConnect,
      { ...connect, integration: "github", site: FAKE_SITE },
    ],
    [VAULT_METHODS.integrationConnect, { ...connect, integration: "gitlab" }],
    [VAULT_METHODS.integrationGet, { userId: "u1", integration: "gitlab" }],
    [
      VAULT_METHODS.integrationPut,
      { userId: "u1", integration: "github", credential: CREDENTIAL },
    ],
    [
      VAULT_METHODS.githubToken,
      { userId: "u1", ...GITHUB_REPO, access: "write" },
    ],
    [
      VAULT_METHODS.githubToken,
      { userId: "u1", ...GITHUB_REPO, access: "read" },
    ],
    [VAULT_METHODS.githubToken, { userId: "u1", ...GITHUB_REPO, ref: "main" }],
    [VAULT_METHODS.githubToken, { userId: "u1", owner: "a b", repo: "x" }],
    [VAULT_METHODS.githubToken, { userId: "u1", owner: "x", repo: ".." }],
    [VAULT_METHODS.githubToken, { ...GITHUB_REPO }],
  ] as const)
    assert.equal(await raw(method, body), "refused", JSON.stringify(body));
  assert.equal(github.seen.length, 0, "nobody called");
  assert.equal(accountsSnapshot(dir), before, "nothing written");
  // The edge's link replaces the raw one.
  const remote = await link(v.port);
  assert.deepEqual(await connectGithubU1(remote), {
    ok: true,
    login: FAKE_GITHUB_USER.login,
  });
  github.identity = FAKE_GITHUB_OTHER;
  assert.deepEqual(await connectGithubU1(remote), {
    ok: true,
    login: FAKE_GITHUB_OTHER.login,
  });
  assert.equal(githubStored(dir).githubUserId, FAKE_GITHUB_OTHER.id);
  // An identity answer GitHub would never give stores nothing.
  github.script.user = githubJson(200, { login: "has space", id: 1 });
  assert.deepEqual(await connectGithubU1(remote), {
    ok: false,
    rejected: true,
  });
  assert.equal(githubStored(dir).githubUserId, FAKE_GITHUB_OTHER.id);
  noGithubSecretsIn(v.lines);
});

test("GitHub connect answers decode: a login, or a shared failure; any other shape is unavailable", async () => {
  const answers: [unknown, unknown][] = [
    [
      { ok: true, login: "fake-user" },
      { ok: true, login: "fake-user" },
    ],
    [
      { ok: false, rejected: true },
      { ok: false, rejected: true },
    ],
    [
      { ok: false, unreachable: true },
      { ok: false, unreachable: true },
    ],
    [
      { ok: false, notConfigured: true },
      { ok: false, notConfigured: true },
    ],
    [
      { ok: false, locked: true },
      { ok: false, locked: true },
    ],
    [
      { ok: true, login: "has space" },
      { ok: false, unavailable: true },
    ],
    [
      { ok: true, login: 1 },
      { ok: false, unavailable: true },
    ],
    [
      { ok: true, teamId: FAKE_TEAM_ID },
      { ok: false, unavailable: true },
    ],
    [
      { ok: false, team: "mismatch" },
      { ok: false, unavailable: true },
    ],
    ["ok", { ok: false, unavailable: true }],
  ];
  const held = await holdingVault(answers.map(([answer]) => answer));
  const remote = await link(held.port);
  for (const [answer, decoded] of answers)
    assert.deepEqual(
      await connectGithubU1(remote),
      decoded,
      JSON.stringify(answer),
    );
});

// --- github-pat (Task-1566, plan v03 §1, V1) --------------------------------

/** A fake personal access token: its prefix joined at run time. */
const FAKE_PAT =
  ["gh", "p_"].join("") + "FAKEVAULTT1566SENTINEL".padEnd(40, "0");
/** The edge's record, opaque to the vault. */
const PAT_RECORD = JSON.stringify({
  kind: "github-pat",
  v: 1,
  login: FAKE_GITHUB_USER.login,
  githubUserId: FAKE_GITHUB_USER.id,
  tokenKind: "classic",
  token: FAKE_PAT,
  addedAt: 1_900_000_000_000,
});
const PAT_DIR_ID = integrationDirId("u1", "github-pat");
const patPlaintextOf = (dir: string): string =>
  join(dir, "accounts", PAT_DIR_ID, INTEGRATION_FILE);
const patSealedOf = (dir: string): string =>
  join(dir, "sealed", PAT_DIR_ID, `${INTEGRATION_FILE}.sealed`);

test("github-pat over the link: locked until unlock; put, get and clear verbatim, sealed; apart from the GitHub connection", async () => {
  assert.equal(GATEWAY_VAULT_VERSION, "gateway-vault/1.12");
  assert.notEqual(PAT_DIR_ID, GH_DIR_ID);
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  // Locked: every operation says so and nothing is written.
  assert.deepEqual(
    await remote.integrationPut("u1", "github-pat", PAT_RECORD),
    {
      ok: false,
      locked: true,
    },
  );
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: false,
    locked: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "github-pat"), {
    ok: false,
    locked: true,
  });
  assert.equal(existsSync(patSealedOf(dir)), false);
  await unlock(v.control);

  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "github-pat", PAT_RECORD),
    {
      ok: true,
    },
  );
  // Sealed at once; the plaintext only under accounts/ (tmpfs).
  assert.ok(existsSync(patSealedOf(dir)));
  assert.ok(!readFileSync(patSealedOf(dir), "utf8").includes(FAKE_PAT));
  assert.equal(readFileSync(patPlaintextOf(dir), "utf8"), PAT_RECORD);
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: true,
    credential: PAT_RECORD,
  });
  // Never refreshed, never sent anywhere.
  assert.equal(github.seen.length, 0);

  // The connection beside it: clearing either leaves the other.
  assert.deepEqual(await connectGithubU1(remote), {
    ok: true,
    login: FAKE_GITHUB_USER.login,
  });
  assert.deepEqual(await remote.integrationClear("u1", "github"), { ok: true });
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: true,
    credential: PAT_RECORD,
  });
  assert.deepEqual(await connectGithubU1(remote), {
    ok: true,
    login: FAKE_GITHUB_USER.login,
  });
  assert.deepEqual(await remote.integrationClear("u1", "github-pat"), {
    ok: true,
  });
  assert.equal(existsSync(patSealedOf(dir)), false);
  assert.equal(existsSync(patPlaintextOf(dir)), false);
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: false,
    absent: true,
  });
  const connection = await remote.integrationGet("u1", "github");
  assert.equal(connection.ok, true);

  // A restart: the token comes back only sealed, opened by unlock.
  assert.deepEqual(
    await remote.integrationPut("u1", "github-pat", PAT_RECORD),
    {
      ok: true,
    },
  );
  remote.close();
  await v.close();
  open.length = 0;
  const { v: again, remote: relinked } = await githubRestarted(dir);
  assert.deepEqual(await relinked.integrationGet("u1", "github-pat"), {
    ok: true,
    credential: PAT_RECORD,
  });
  for (const line of [...v.lines, ...again.lines])
    assert.ok(!line.includes(FAKE_PAT), line);
});

test("github-pat: a vault that does not seal refuses the put and writes nothing (PD10)", async () => {
  // No recipients: this vault keeps Atlassian API tokens in the clear, but
  // never a personal access token.
  const dir = mkdtempSync(join(root, "vault-plain-"));
  const v = await vault(dir);
  const remote = await link(v.port);
  assert.deepEqual(
    await remote.integrationPut("u1", "github-pat", PAT_RECORD),
    {
      ok: false,
      unsealed: true,
    },
  );
  assert.equal(existsSync(join(dir, "accounts", PAT_DIR_ID)), false);
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(await remote.integrationPut("u1", "atlassian", CREDENTIAL), {
    ok: true,
  });

  // The in-process vault's integrations (no `written` hook) refuse it too.
  const inProcess = createVaultIntegrations({ stateDir: dir });
  assert.deepEqual(
    await inProcess.integrationPut("u2", "github-pat", PAT_RECORD),
    { ok: false, unsealed: true },
  );
  assert.equal(
    existsSync(join(dir, "accounts", integrationDirId("u2", "github-pat"))),
    false,
  );
  await inProcess.close();
  for (const line of v.lines) assert.ok(!line.includes(FAKE_PAT), line);
});

test("github-pat on the wire: an oversize, empty or OAuth-shaped put and a connect are refused before any effect", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  await unlock(v.control);
  const raw = await rawLink(v.port);
  const before = accountsSnapshot(dir);
  for (const [method, body] of [
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "github-pat",
        credential: "x".repeat(MAX_INTEGRATION_CREDENTIAL + 1),
      },
    ],
    [
      VAULT_METHODS.integrationPut,
      { userId: "u1", integration: "github-pat", credential: "" },
    ],
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "github-pat",
        credential: JSON.stringify({ kind: "github-oauth", v: 1 }),
      },
    ],
    [
      VAULT_METHODS.integrationConnect,
      {
        userId: "u1",
        integration: "github-pat",
        code: FAKE_GITHUB_CODE,
        redirectUri: FAKE_GITHUB_REDIRECT,
      },
    ],
  ] as const)
    assert.equal(
      await raw(method, body),
      "refused",
      JSON.stringify(body).slice(0, 80),
    );
  assert.equal(accountsSnapshot(dir), before, "nothing written");
  assert.equal(github.seen.length, 0, "nobody called");
});

// --- forgejo (Task-1607, plan v03 AC2): a second token-only record ---------

const FAKE_FORGEJO_TOKEN = "fake-forgejo-token-vault-sentinel";
const FORGEJO_RECORD = JSON.stringify({
  kind: "forgejo-token",
  v: 1,
  baseUrl: "https://git.example.test",
  login: "fake-forgejo-user",
  forgejoUserId: 7,
  token: FAKE_FORGEJO_TOKEN,
  addedAt: 1_900_000_000_000,
});
const FORGEJO_DIR_ID = integrationDirId("u1", "forgejo");

test("forgejo over the link: locked until unlock; put, get and clear verbatim, sealed; apart from github-pat", async () => {
  assert.notEqual(FORGEJO_DIR_ID, PAT_DIR_ID);
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  assert.deepEqual(
    await remote.integrationPut("u1", "forgejo", FORGEJO_RECORD),
    { ok: false, locked: true },
  );
  await unlock(v.control);
  assert.deepEqual(await remote.integrationGet("u1", "forgejo"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "forgejo", FORGEJO_RECORD),
    { ok: true },
  );
  const sealed = join(
    dir,
    "sealed",
    FORGEJO_DIR_ID,
    `${INTEGRATION_FILE}.sealed`,
  );
  assert.ok(existsSync(sealed));
  assert.ok(!readFileSync(sealed, "utf8").includes(FAKE_FORGEJO_TOKEN));
  assert.equal(
    readFileSync(
      join(dir, "accounts", FORGEJO_DIR_ID, INTEGRATION_FILE),
      "utf8",
    ),
    FORGEJO_RECORD,
  );
  assert.deepEqual(await remote.integrationGet("u1", "forgejo"), {
    ok: true,
    credential: FORGEJO_RECORD,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "github-pat", PAT_RECORD),
    { ok: true },
  );
  assert.deepEqual(await remote.integrationClear("u1", "forgejo"), {
    ok: true,
  });
  assert.equal(existsSync(sealed), false);
  assert.deepEqual(await remote.integrationGet("u1", "forgejo"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: true,
    credential: PAT_RECORD,
  });
  assert.equal(github.seen.length, 0);
  for (const line of v.lines)
    assert.ok(!line.includes(FAKE_FORGEJO_TOKEN), line);
});

test("forgejo: a vault that does not seal refuses the put and writes nothing (PD10)", async () => {
  const dir = mkdtempSync(join(root, "vault-plain-"));
  const v = await vault(dir);
  const remote = await link(v.port);
  assert.deepEqual(
    await remote.integrationPut("u1", "forgejo", FORGEJO_RECORD),
    { ok: false, unsealed: true },
  );
  assert.equal(existsSync(join(dir, "accounts", FORGEJO_DIR_ID)), false);
  const inProcess = createVaultIntegrations({ stateDir: dir });
  assert.deepEqual(
    await inProcess.integrationPut("u2", "forgejo", FORGEJO_RECORD),
    { ok: false, unsealed: true },
  );
  await inProcess.close();
  for (const line of v.lines)
    assert.ok(!line.includes(FAKE_FORGEJO_TOKEN), line);
});

test("forgejo on the wire: an oversize, empty or OAuth-shaped put and a connect are refused before any effect", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  await unlock(v.control);
  const raw = await rawLink(v.port);
  const before = accountsSnapshot(dir);
  for (const [method, body] of [
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "forgejo",
        credential: "x".repeat(MAX_INTEGRATION_CREDENTIAL + 1),
      },
    ],
    [
      VAULT_METHODS.integrationPut,
      { userId: "u1", integration: "forgejo", credential: "" },
    ],
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "forgejo",
        credential: JSON.stringify({ kind: "github-oauth", v: 1 }),
      },
    ],
    [
      VAULT_METHODS.integrationConnect,
      {
        userId: "u1",
        integration: "forgejo",
        code: FAKE_GITHUB_CODE,
        redirectUri: FAKE_GITHUB_REDIRECT,
      },
    ],
  ] as const)
    assert.equal(
      await raw(method, body),
      "refused",
      JSON.stringify(body).slice(0, 80),
    );
  assert.equal(accountsSnapshot(dir), before, "nothing written");
});

test("a 1.6 edge links to a 1.5 vault: no forgejo request is sent; get answers absent, put and clear unavailable; github-pat still asked", async () => {
  const old = await vault12(
    {
      version: "gateway-vault/1.5",
      compatible: GATEWAY_VAULT_PROTOCOL.compatible,
    },
    ["atlassian", "slack", "github", "github-pat", "google"],
  );
  const remote = await link(old.port);
  assert.deepEqual(await remote.integrationGet("u1", "forgejo"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "forgejo", FORGEJO_RECORD),
    { ok: false, unavailable: true },
  );
  assert.deepEqual(await remote.integrationClear("u1", "forgejo"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(old.asked, [], "nothing reached the old vault");
  await remote.integrationGet("u1", "github-pat");
  assert.deepEqual(old.asked, [`${VAULT_METHODS.integrationGet} github-pat`]);
  assert.ok(remote.connected(), "the link stays up");
});

// --- context7 and brave (Task-1609 AC3) and tempo (Task-1608 AC2): more ----
// token-only records

for (const kind of ["context7", "brave", "tempo"] as const) {
  const fakeKey = `fake-${kind}-key-vault-sentinel`;
  const record = JSON.stringify({ token: fakeKey, addedAt: 1_900_000_000_000 });
  const dirId = integrationDirId("u1", kind);

  test(`${kind} over the link: locked until unlock; put, get and clear verbatim, sealed; apart from forgejo`, async () => {
    assert.notEqual(dirId, FORGEJO_DIR_ID);
    const { dir } = sealingDir();
    const v = await githubVault(dir);
    const remote = await link(v.port);
    assert.deepEqual(await remote.integrationPut("u1", kind, record), {
      ok: false,
      locked: true,
    });
    await unlock(v.control);
    assert.deepEqual(await remote.integrationGet("u1", kind), {
      ok: false,
      absent: true,
    });
    assert.deepEqual(await remote.integrationPut("u1", kind, record), {
      ok: true,
    });
    const sealed = join(dir, "sealed", dirId, `${INTEGRATION_FILE}.sealed`);
    assert.ok(existsSync(sealed));
    assert.ok(!readFileSync(sealed, "utf8").includes(fakeKey));
    assert.deepEqual(await remote.integrationGet("u1", kind), {
      ok: true,
      credential: record,
    });
    assert.deepEqual(
      await remote.integrationPut("u1", "forgejo", FORGEJO_RECORD),
      { ok: true },
    );
    assert.deepEqual(await remote.integrationClear("u1", kind), { ok: true });
    assert.equal(existsSync(sealed), false);
    assert.deepEqual(await remote.integrationGet("u1", kind), {
      ok: false,
      absent: true,
    });
    assert.deepEqual(await remote.integrationGet("u1", "forgejo"), {
      ok: true,
      credential: FORGEJO_RECORD,
    });
    for (const line of v.lines) assert.ok(!line.includes(fakeKey), line);
  });

  test(`${kind}: a vault that does not seal refuses the put and writes nothing`, async () => {
    const dir = mkdtempSync(join(root, "vault-plain-"));
    const v = await vault(dir);
    const remote = await link(v.port);
    assert.deepEqual(await remote.integrationPut("u1", kind, record), {
      ok: false,
      unsealed: true,
    });
    assert.equal(existsSync(join(dir, "accounts", dirId)), false);
    const inProcess = createVaultIntegrations({ stateDir: dir });
    assert.deepEqual(await inProcess.integrationPut("u2", kind, record), {
      ok: false,
      unsealed: true,
    });
    await inProcess.close();
    for (const line of v.lines) assert.ok(!line.includes(fakeKey), line);
  });

  test(`${kind} on the wire: an oversize, empty or OAuth-shaped put and a connect are refused before any effect`, async () => {
    const { dir } = sealingDir();
    const v = await githubVault(dir);
    await unlock(v.control);
    const raw = await rawLink(v.port);
    const before = accountsSnapshot(dir);
    for (const [method, body] of [
      [
        VAULT_METHODS.integrationPut,
        {
          userId: "u1",
          integration: kind,
          credential: "x".repeat(MAX_INTEGRATION_CREDENTIAL + 1),
        },
      ],
      [
        VAULT_METHODS.integrationPut,
        { userId: "u1", integration: kind, credential: "" },
      ],
      [
        VAULT_METHODS.integrationPut,
        {
          userId: "u1",
          integration: kind,
          credential: JSON.stringify({ kind: "github-oauth", v: 1 }),
        },
      ],
      [
        VAULT_METHODS.integrationConnect,
        {
          userId: "u1",
          integration: kind,
          code: FAKE_GITHUB_CODE,
          redirectUri: FAKE_GITHUB_REDIRECT,
        },
      ],
    ] as const)
      assert.equal(
        await raw(method, body),
        "refused",
        JSON.stringify(body).slice(0, 80),
      );
    assert.equal(accountsSnapshot(dir), before, "nothing written");
  });

  test(`an edge links to a 1.8 vault: no ${kind} request is sent; get answers absent, put and clear unavailable; forgejo still asked`, async () => {
    const old = await vault12(
      {
        version: "gateway-vault/1.8",
        compatible: GATEWAY_VAULT_PROTOCOL.compatible,
      },
      [
        "atlassian",
        "slack",
        "github",
        "github-pat",
        "google",
        "forgejo",
        "openai-compatible",
      ],
    );
    const remote = await link(old.port);
    assert.deepEqual(await remote.integrationGet("u1", kind), {
      ok: false,
      absent: true,
    });
    assert.deepEqual(await remote.integrationPut("u1", kind, record), {
      ok: false,
      unavailable: true,
    });
    assert.deepEqual(await remote.integrationClear("u1", kind), {
      ok: false,
      unavailable: true,
    });
    assert.deepEqual(old.asked, [], "nothing reached the old vault");
    await remote.integrationGet("u1", "forgejo");
    assert.deepEqual(old.asked, [`${VAULT_METHODS.integrationGet} forgejo`]);
    assert.ok(remote.connected(), "the link stays up");
  });
}

// --- slack-token (Task-1620, plan v02 AC3/AC8): the pasted Slack token -----

/** A fake user token: the `xoxp-` prefix, short fake segments. */
const FAKE_SLACK_USER_TOKEN = "xoxp-t1620-vault-0001";
/** The edge's record, opaque to the vault. */
const SLACK_TOKEN_RECORD = JSON.stringify({
  kind: "slack-user-token",
  v: 1,
  teamId: "TFAKE0001",
  teamName: "Fake Workspace",
  workspaceHost: "fake-workspace.slack.com",
  userId: "UFAKE0001",
  scope: "",
  accessToken: FAKE_SLACK_USER_TOKEN,
  addedAt: 1_900_000_000_000,
});
const SLACK_TOKEN_DIR_ID = integrationDirId("u1", "slack-token");

test("slack-token over the link: locked until unlock; put, get and clear verbatim, sealed; apart from the Slack OAuth record", async () => {
  assert.notEqual(SLACK_TOKEN_DIR_ID, integrationDirId("u1", "slack"));
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  const remote = await link(v.port);
  assert.deepEqual(
    await remote.integrationPut("u1", "slack-token", SLACK_TOKEN_RECORD),
    { ok: false, locked: true },
  );
  await unlock(v.control);
  assert.deepEqual(await remote.integrationGet("u1", "slack-token"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "slack-token", SLACK_TOKEN_RECORD),
    { ok: true },
  );
  const sealed = join(
    dir,
    "sealed",
    SLACK_TOKEN_DIR_ID,
    `${INTEGRATION_FILE}.sealed`,
  );
  assert.ok(existsSync(sealed));
  assert.ok(!readFileSync(sealed, "utf8").includes(FAKE_SLACK_USER_TOKEN));
  assert.equal(
    readFileSync(
      join(dir, "accounts", SLACK_TOKEN_DIR_ID, INTEGRATION_FILE),
      "utf8",
    ),
    SLACK_TOKEN_RECORD,
  );
  // Answered verbatim, never refreshed: the vault makes no Slack call.
  assert.deepEqual(await remote.integrationGet("u1", "slack-token"), {
    ok: true,
    credential: SLACK_TOKEN_RECORD,
  });
  // The Slack OAuth record is another record.
  assert.deepEqual(await remote.integrationGet("u1", "slack"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "slack-token"), {
    ok: true,
  });
  assert.equal(existsSync(sealed), false);
  assert.deepEqual(await remote.integrationGet("u1", "slack-token"), {
    ok: false,
    absent: true,
  });
  for (const line of v.lines)
    assert.ok(!line.includes(FAKE_SLACK_USER_TOKEN), "no token in a log line");
});

test("slack-token: a vault that does not seal refuses the put and writes nothing (OD1, PD10)", async () => {
  const dir = mkdtempSync(join(root, "vault-plain-"));
  const v = await vault(dir);
  const remote = await link(v.port);
  assert.deepEqual(
    await remote.integrationPut("u1", "slack-token", SLACK_TOKEN_RECORD),
    { ok: false, unsealed: true },
  );
  assert.equal(existsSync(join(dir, "accounts", SLACK_TOKEN_DIR_ID)), false);
  const inProcess = createVaultIntegrations({ stateDir: dir });
  assert.deepEqual(
    await inProcess.integrationPut("u2", "slack-token", SLACK_TOKEN_RECORD),
    { ok: false, unsealed: true },
  );
  assert.equal(
    existsSync(join(dir, "accounts", integrationDirId("u2", "slack-token"))),
    false,
  );
  await inProcess.close();
  for (const line of v.lines)
    assert.ok(!line.includes(FAKE_SLACK_USER_TOKEN), "no token in a log line");
});

test("slack-token: a text claiming the Slack OAuth kind is refused on put and malformed on get", async () => {
  const dir = mkdtempSync(join(root, "vault-slack-token-"));
  const inProcess = createVaultIntegrations({
    stateDir: dir,
    written: () => {},
  });
  const oauthShaped = JSON.stringify({
    kind: "slack-oauth",
    v: 1,
    teamId: "TFAKE0001",
    workspaceHost: "fake-workspace.slack.com",
    userId: "UFAKE0001",
    refreshToken: "fake-slack-refresh-planted",
    scope: "",
  });
  assert.deepEqual(
    await inProcess.integrationPut("u1", "slack-token", oauthShaped),
    { ok: false, unavailable: true },
  );
  assert.equal(existsSync(join(dir, "accounts", SLACK_TOKEN_DIR_ID)), false);
  mkdirSync(join(dir, "accounts", SLACK_TOKEN_DIR_ID), { recursive: true });
  writeFileSync(
    join(dir, "accounts", SLACK_TOKEN_DIR_ID, INTEGRATION_FILE),
    oauthShaped,
  );
  assert.deepEqual(await inProcess.integrationGet("u1", "slack-token"), {
    ok: false,
    unavailable: true,
  });
  // The edge's own record is taken and answered verbatim.
  assert.deepEqual(
    await inProcess.integrationPut("u1", "slack-token", SLACK_TOKEN_RECORD),
    { ok: true },
  );
  assert.deepEqual(await inProcess.integrationGet("u1", "slack-token"), {
    ok: true,
    credential: SLACK_TOKEN_RECORD,
  });
  await inProcess.close();
});

test("slack-token on the wire: an oversize, empty or OAuth-shaped put and a connect are refused before any effect", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  await unlock(v.control);
  const raw = await rawLink(v.port);
  const before = accountsSnapshot(dir);
  for (const [method, body] of [
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "slack-token",
        credential: "x".repeat(MAX_INTEGRATION_CREDENTIAL + 1),
      },
    ],
    [
      VAULT_METHODS.integrationPut,
      { userId: "u1", integration: "slack-token", credential: "" },
    ],
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "slack-token",
        credential: JSON.stringify({ kind: "slack-oauth", v: 1 }),
      },
    ],
    [
      VAULT_METHODS.integrationConnect,
      {
        userId: "u1",
        integration: "slack-token",
        code: FAKE_GITHUB_CODE,
        redirectUri: FAKE_GITHUB_REDIRECT,
      },
    ],
  ] as const)
    assert.equal(
      await raw(method, body),
      "refused",
      JSON.stringify(body).slice(0, 80),
    );
  assert.equal(accountsSnapshot(dir), before, "nothing written");
});

test("a 1.10 edge links to a 1.9 vault: no slack-token request is sent; get answers absent, put and clear unavailable; the Slack OAuth and context7 records still asked", async () => {
  const old = await vault12(
    {
      version: "gateway-vault/1.9",
      compatible: GATEWAY_VAULT_PROTOCOL.compatible,
    },
    [
      "atlassian",
      "slack",
      "github",
      "github-pat",
      "google",
      "forgejo",
      "openai-compatible",
      "context7",
      "brave",
    ],
  );
  const remote = await link(old.port);
  assert.deepEqual(await remote.integrationGet("u1", "slack-token"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "slack-token", SLACK_TOKEN_RECORD),
    { ok: false, unavailable: true },
  );
  assert.deepEqual(await remote.integrationClear("u1", "slack-token"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(old.asked, [], "nothing reached the old vault");
  await remote.integrationGet("u1", "slack");
  assert.deepEqual(old.asked, [`${VAULT_METHODS.integrationGet} slack`]);
  await remote.integrationGet("u1", "context7");
  assert.deepEqual(old.asked, [
    `${VAULT_METHODS.integrationGet} slack`,
    `${VAULT_METHODS.integrationGet} context7`,
  ]);
  assert.ok(remote.connected(), "the link stays up");
});

test("against a 1.10 vault no tempo request is sent; get answers absent, puts and clears unavailable; older integrations still asked", async () => {
  const old = await vault12(
    {
      version: "gateway-vault/1.10",
      compatible: GATEWAY_VAULT_PROTOCOL.compatible,
    },
    [
      "atlassian",
      "slack",
      "github",
      "github-pat",
      "google",
      "forgejo",
      "openai-compatible",
      "context7",
      "brave",
      "slack-token",
    ],
  );
  const remote = await link(old.port);
  const record = JSON.stringify({
    token: "fake-tempo-skew-sentinel",
    addedAt: 1_900_000_000_000,
  });
  assert.deepEqual(await remote.integrationGet("u1", "tempo"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(await remote.integrationPut("u1", "tempo", record), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "tempo"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(old.asked, [], "nothing reached the old vault");
  await remote.integrationGet("u1", "slack-token");
  await remote.integrationGet("u1", "context7");
  assert.deepEqual(old.asked, [
    `${VAULT_METHODS.integrationGet} slack-token`,
    `${VAULT_METHODS.integrationGet} context7`,
  ]);
  assert.ok(remote.connected(), "the link stays up");
});

const CODER_RECORD_FIXTURE = JSON.stringify({
  kind: "coder-token",
  v: 1,
  deploymentUrl: "https://coder.example.test",
  coderUserId: "11111111-1111-4111-8111-111111111111",
  username: "fixture-owner",
  token: "fake-coder-vault-sentinel",
  addedAt: 1_900_000_000_000,
});

test("F003 token-only and compatible records cannot dispatch an OAuth connect on the vault wire", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  await unlock(v.control);
  const raw = await rawCodeLink(v.port);
  const before = accountsSnapshot(dir);
  const sent = atl.seen.length + github.seen.length + slack.seen.length;
  for (const integration of [
    "github-pat",
    "forgejo",
    "context7",
    "brave",
    "tempo",
    "slack-token",
    "openai-compatible",
    "coder",
  ]) {
    assert.equal(
      await raw(VAULT_METHODS.integrationConnect, {
        userId: "u1",
        integration,
        code: FAKE_CODE,
        redirectUri: FAKE_REDIRECT,
      }),
      VAULT_INVALID_PARAMS,
      integration,
    );
    assert.equal(
      atl.seen.length + github.seen.length + slack.seen.length,
      sent,
      "no exchange",
    );
    assert.equal(accountsSnapshot(dir), before, "no record written");
  }
});

test("Coder records require a sealing vault, stay per user and clear the sealed copy", async () => {
  const plainDir = mkdtempSync(join(root, "vault-plain-"));
  const plainVault = await vault(plainDir);
  const plain = await link(plainVault.port);
  assert.deepEqual(
    await plain.integrationPut("u1", "coder", CODER_RECORD_FIXTURE),
    { ok: false, unsealed: true },
  );
  const recordId = integrationDirId("u1", "coder");
  assert.equal(existsSync(join(plainDir, "accounts", recordId)), false);

  const { dir } = sealingDir();
  const sealedVault = await githubVault(dir);
  const remote = await link(sealedVault.port);
  assert.deepEqual(
    await remote.integrationPut("u1", "coder", CODER_RECORD_FIXTURE),
    { ok: false, locked: true },
  );
  await unlock(sealedVault.control);
  assert.deepEqual(
    await remote.integrationPut("u1", "coder", CODER_RECORD_FIXTURE),
    { ok: true },
  );
  const path = join(dir, "sealed", recordId, `${INTEGRATION_FILE}.sealed`);
  assert.ok(existsSync(path));
  assert.ok(!readFileSync(path, "utf8").includes("fake-coder-vault-sentinel"));
  assert.deepEqual(await remote.integrationGet("u1", "coder"), {
    ok: true,
    credential: CODER_RECORD_FIXTURE,
  });
  assert.deepEqual(await remote.integrationGet("u2", "coder"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "coder"), { ok: true });
  assert.equal(existsSync(path), false);
  assert.deepEqual(await remote.integrationGet("u1", "coder"), {
    ok: false,
    absent: true,
  });
  for (const line of [...plainVault.lines, ...sealedVault.lines])
    assert.ok(!line.includes("fake-coder-vault-sentinel"));
});

test("a 1.12 edge does not ask a 1.11 vault about Coder records", async () => {
  assert.equal(GATEWAY_VAULT_VERSION, "gateway-vault/1.12");
  const old = await vault12(
    {
      version: "gateway-vault/1.11",
      compatible: GATEWAY_VAULT_PROTOCOL.compatible,
    },
    ["tempo"],
  );
  const remote = await link(old.port);
  assert.deepEqual(await remote.integrationGet("u1", "coder"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "coder", CODER_RECORD_FIXTURE),
    { ok: false, unavailable: true },
  );
  assert.deepEqual(await remote.integrationClear("u1", "coder"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(old.asked, []);
  await remote.integrationGet("u1", "tempo");
  assert.deepEqual(old.asked, [`${VAULT_METHODS.integrationGet} tempo`]);
  assert.ok(remote.connected());
});

// --- version skew: gateway-vault/1.3 is additive (Task-1444 AC7, F14) ------

const VAULT_1_2: ConnectionProtocol = {
  version: "gateway-vault/1.2",
  compatible: GATEWAY_VAULT_PROTOCOL.compatible,
};

/**
 * A vault that speaks `gateway-vault/1.2`: its method table and integrations
 * are 1.2's, so a GitHub integration is refused as invalid and `github.token`
 * is an unknown method. It answers each Atlassian and Slack get with a record.
 */
async function vault12(
  protocol: ConnectionProtocol = VAULT_1_2,
  integrations: readonly string[] = ["atlassian", "slack"],
): Promise<{ port: number; asked: string[] }> {
  const asked: string[] = [];
  const pinned = new X509Certificate(edgeId.certPem).fingerprint256;
  const integration = (body: Record<string, unknown>): string => {
    const { integration } = body;
    if (typeof integration !== "string" || !integrations.includes(integration))
      throw new WorkerMethodError("invalid_params", "Invalid integration.");
    return integration;
  };
  const server = tls.createServer(
    {
      key: vaultId.keyPem,
      cert: vaultId.certPem,
      ca: edgeId.certPem,
      requestCert: true,
      rejectUnauthorized: false,
    },
    (socket) => {
      if (!isPinnedPeer(socket, pinned)) {
        socket.destroy();
        return;
      }
      const handle =
        (method: string, answer: (which: string) => unknown) =>
        (payload: ReturnType<typeof vaultMessage>) => {
          const body = vaultBody(payload);
          asked.push(`${method} ${String(body.integration)}`);
          return Promise.resolve(vaultMessage(answer(integration(body))));
        };
      const connection = new WorkerConnection(socketEndpoint(socket), {
        protocol,
        handshake: { role: "server", admit: () => undefined },
        limits: VAULT_LIMITS,
        handlers: {
          [VAULT_METHODS.hello]: () =>
            Promise.resolve(
              vaultMessage({
                version: protocol.version,
                needsLogin: [],
                locked: false,
                accountsDir: "/nowhere",
                loginKinds: [],
              }),
            ),
          [VAULT_METHODS.profiles]: () => Promise.resolve(vaultMessage({})),
          [VAULT_METHODS.liveLeases]: () => Promise.resolve(vaultMessage({})),
          [VAULT_METHODS.integrationGet]: handle(
            VAULT_METHODS.integrationGet,
            (which) => ({
              record: { ok: true, credential: `{"which":"${which}"}` },
            }),
          ),
          [VAULT_METHODS.integrationPut]: handle(
            VAULT_METHODS.integrationPut,
            () => ({}),
          ),
          [VAULT_METHODS.integrationClear]: handle(
            VAULT_METHODS.integrationClear,
            () => ({}),
          ),
          [VAULT_METHODS.integrationConnect]: handle(
            VAULT_METHODS.integrationConnect,
            () => ({ connect: { ok: false, rejected: true } }),
          ),
        },
      });
      open.push({ close: () => connection.end("test done") });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  open.push({ close: () => new Promise((done) => server.close(done)) });
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : 0,
    asked,
  };
}

test("a 1.3 edge links to a 1.2 vault: GitHub answers unavailable, never absent; Atlassian and Slack work on the same link", async () => {
  const old = await vault12();
  const remote = await link(old.port);
  assert.ok(remote.connected());
  assert.deepEqual(await remote.integrationGet("u1", "github"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await remote.integrationClear("u1", "github"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await connectGithubU1(remote), {
    ok: false,
    unavailable: true,
  });
  // `github.token` is an unknown method there: unavailable as well.
  assert.deepEqual(await remote.githubToken("u1", GITHUB_REPO), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(await remote.integrationGet("u1", "atlassian"), {
    ok: true,
    credential: '{"which":"atlassian"}',
  });
  assert.deepEqual(await remote.integrationGet("u1", "slack"), {
    ok: true,
    credential: '{"which":"slack"}',
  });
  assert.equal(old.asked.length, 5, "each reached the old vault");
  assert.ok(remote.connected(), "the link stays up");
});

test("a 1.2 edge links to a 1.3 vault: its Atlassian and Slack operations work", async () => {
  const { dir } = sealingDir();
  const v = await githubVault(dir);
  await unlock(v.control);
  const raw = await rawLink(v.port, VAULT_1_2);
  assert.deepEqual(
    await raw(VAULT_METHODS.integrationPut, {
      userId: "u1",
      integration: "atlassian",
      credential: CREDENTIAL,
    }),
    {},
  );
  assert.deepEqual(
    await raw(VAULT_METHODS.integrationGet, {
      userId: "u1",
      integration: "atlassian",
    }),
    { record: { ok: true, credential: CREDENTIAL } },
  );
  assert.deepEqual(
    await raw(VAULT_METHODS.integrationConnect, {
      userId: "u1",
      integration: "slack",
      code: FAKE_SLACK_CODE,
      redirectUri: FAKE_SLACK_REDIRECT,
    }),
    { connect: { ok: true, teamId: FAKE_TEAM_ID, teamName: FAKE_TEAM_NAME } },
  );
  const slackRecord = (await raw(VAULT_METHODS.integrationGet, {
    userId: "u1",
    integration: "slack",
  })) as { record: { ok: boolean } };
  assert.equal(slackRecord.record.ok, true);
  assert.equal(github.seen.length, 0, "an old edge sends no GitHub request");
});

test("a 1.4 edge links to a 1.3 vault (O2): no github-pat request is sent; get answers absent, put and clear unavailable; GitHub still works", async () => {
  const old = await vault12(
    {
      version: "gateway-vault/1.3",
      compatible: GATEWAY_VAULT_PROTOCOL.compatible,
    },
    ["atlassian", "slack", "github"],
  );
  const remote = await link(old.port);
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "github-pat", PAT_RECORD),
    {
      ok: false,
      unavailable: true,
    },
  );
  assert.deepEqual(await remote.integrationClear("u1", "github-pat"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(old.asked, [], "nothing reached the old vault");
  // The connection's record is 1.3's and still answers.
  assert.deepEqual(await remote.integrationGet("u1", "github"), {
    ok: true,
    credential: '{"which":"github"}',
  });
  assert.deepEqual(old.asked, [`${VAULT_METHODS.integrationGet} github`]);
  assert.ok(remote.connected(), "the link stays up");
});

test("without a link the edge cannot tell the vault's version: github-pat answers unavailable, never absent", async () => {
  // A port nothing listens on: the remote vault never links.
  const probe = tls.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise((done) => probe.close(done));
  const remote = createRemoteVault(
    {
      host: "127.0.0.1",
      port,
      tls: {
        keyPem: edgeId.keyPem,
        certPem: edgeId.certPem,
        peerCertPem: vaultId.certPem,
      },
    },
    {
      profiles: () => [],
      liveLeases: () => [],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  assert.equal(remote.connected(), false);
  assert.deepEqual(await remote.integrationGet("u1", "github-pat"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "github-pat", PAT_RECORD),
    {
      ok: false,
      unavailable: true,
    },
  );
});

// --- openai-compatible (gateway-vault/1.7, Task-1610 V4) -------------------

const COMPAT_DIR_ID = integrationDirId("u1", "openai-compatible");
const COMPAT_KEY = "sk-SENTINEL-vault-0123456789";
const compatRecord = (pad = 0): string =>
  JSON.stringify({
    kind: "openai-compatible-keys",
    v: 1,
    keys: {
      "openai-compatible-0123456789ab": {
        origin: "https://llm.example.test",
        apiKey: COMPAT_KEY,
      },
    },
    ...(pad > 0 ? { pad: "p".repeat(pad) } : {}),
  });

test("openai-compatible over the link: sealed on a vault with recipients; put, get and clear verbatim; its own larger bound", async () => {
  const { dir } = sealingDir();
  const v = await vault(dir);
  const remote = await link(v.port);
  await unlock(v.control);
  assert.deepEqual(await remote.integrationGet("u1", "openai-compatible"), {
    ok: false,
    absent: true,
  });
  // Larger than any other record may be, within its own bound.
  const big = compatRecord(MAX_INTEGRATION_CREDENTIAL * 4);
  assert.ok(big.length > MAX_INTEGRATION_CREDENTIAL);
  assert.ok(big.length <= MAX_COMPAT_CREDENTIAL);
  assert.deepEqual(
    await remote.integrationPut("u1", "openai-compatible", big),
    {
      ok: true,
    },
  );
  const sealed = join(
    dir,
    "sealed",
    COMPAT_DIR_ID,
    `${INTEGRATION_FILE}.sealed`,
  );
  assert.ok(existsSync(sealed));
  assert.ok(!readFileSync(sealed, "utf8").includes(COMPAT_KEY));
  assert.deepEqual(await remote.integrationGet("u1", "openai-compatible"), {
    ok: true,
    credential: big,
  });
  assert.deepEqual(await remote.integrationClear("u1", "openai-compatible"), {
    ok: true,
  });
  assert.equal(existsSync(sealed), false);
  assert.equal(
    existsSync(join(dir, "accounts", COMPAT_DIR_ID, INTEGRATION_FILE)),
    false,
  );
  for (const line of v.lines) assert.ok(!line.includes(COMPAT_KEY), line);

  // On the wire: over its bound, empty, OAuth-shaped or a connect: refused.
  const raw = await rawLink(v.port);
  const before = accountsSnapshot(dir);
  for (const [method, body] of [
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "openai-compatible",
        credential: "x".repeat(MAX_COMPAT_CREDENTIAL + 1),
      },
    ],
    [
      VAULT_METHODS.integrationPut,
      { userId: "u1", integration: "openai-compatible", credential: "" },
    ],
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "openai-compatible",
        credential: JSON.stringify({ kind: "atlassian-oauth", v: 1 }),
      },
    ],
    [
      VAULT_METHODS.integrationConnect,
      {
        userId: "u1",
        integration: "openai-compatible",
        code: FAKE_CODE,
        redirectUri: FAKE_REDIRECT,
      },
    ],
    // Every other record keeps its 16 KiB bound.
    [
      VAULT_METHODS.integrationPut,
      {
        userId: "u1",
        integration: "atlassian",
        credential: "x".repeat(MAX_INTEGRATION_CREDENTIAL + 1),
      },
    ],
  ] as const)
    assert.equal(
      await raw(method, body),
      "refused",
      JSON.stringify(body).slice(0, 80),
    );
  assert.equal(accountsSnapshot(dir), before, "nothing written");
});

test("openai-compatible on a vault without recipients: a 0600 integration.json (ruling Q2)", async () => {
  const dir = mkdtempSync(join(root, "vault-plain-compat-"));
  const v = await vault(dir);
  const remote = await link(v.port);
  assert.deepEqual(
    await remote.integrationPut("u1", "openai-compatible", compatRecord()),
    { ok: true },
  );
  const plaintext = join(dir, "accounts", COMPAT_DIR_ID, INTEGRATION_FILE);
  assert.equal(readFileSync(plaintext, "utf8"), compatRecord());
  assert.equal(statSync(plaintext).mode & 0o777, 0o600);
  // The in-process vault keeps it the same way.
  const inProcess = createVaultIntegrations({ stateDir: dir });
  assert.deepEqual(
    await inProcess.integrationPut("u2", "openai-compatible", compatRecord()),
    { ok: true },
  );
  assert.deepEqual(await inProcess.integrationGet("u2", "openai-compatible"), {
    ok: true,
    credential: compatRecord(),
  });
  await inProcess.close();
});

test("a 1.7 edge links to a 1.5 vault: no openai-compatible request is sent; get absent, put and clear unavailable", async () => {
  const old = await vault12(
    {
      version: "gateway-vault/1.5",
      compatible: GATEWAY_VAULT_PROTOCOL.compatible,
    },
    ["atlassian", "slack", "github", "github-pat", "google"],
  );
  const remote = await link(old.port);
  assert.deepEqual(await remote.integrationGet("u1", "openai-compatible"), {
    ok: false,
    absent: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "openai-compatible", compatRecord()),
    { ok: false, unavailable: true },
  );
  assert.deepEqual(await remote.integrationClear("u1", "openai-compatible"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(old.asked, [], "nothing reached the old vault");
  assert.ok(remote.connected());
});

test("before the vault link's handshake an openai-compatible get is unavailable, never absent", async () => {
  const probe = tls.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise((done) => probe.close(done));
  const remote = createRemoteVault(
    {
      host: "127.0.0.1",
      port,
      tls: {
        keyPem: edgeId.keyPem,
        certPem: edgeId.certPem,
        peerCertPem: vaultId.certPem,
      },
    },
    {
      profiles: () => [],
      liveLeases: () => [],
      report: () => {},
      log: () => {},
    },
  );
  open.push(remote);
  assert.equal(remote.connected(), false);
  // Absent here would let a save replace the user's other keys.
  assert.deepEqual(await remote.integrationGet("u1", "openai-compatible"), {
    ok: false,
    unavailable: true,
  });
  assert.deepEqual(
    await remote.integrationPut("u1", "openai-compatible", compatRecord()),
    { ok: false, unavailable: true },
  );
});

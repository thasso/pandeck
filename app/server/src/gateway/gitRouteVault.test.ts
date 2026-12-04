/**
 * Task-1567 V9 (and the id-less V3 rows) through the real remote vault
 * client: `createRemoteVault` linked over pinned TLS to a scripted vault
 * that holds or answers each call, with the same per-client
 * `createGitCredentialGate(8)` the edge shares with `git.credential`. The
 * route's vault calls take no signal, so a caller that is gone keeps its
 * gate slot until the vault answers or the link's bound ends it.
 */
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import tls from "node:tls";
import { afterEach, test } from "vitest";
import { until } from "../test/gitPushRaw.ts";
import {
  WorkerConnection,
  WorkerMethodError,
} from "../workerProtocol/connection.ts";
import { socketEndpoint } from "../workerProtocol/unixSocketTransport.ts";
import { createGitCredentialGate } from "./gitCredential.ts";
import type { GithubCoverage } from "./githubCoverage.ts";
import { encodeGithubPatRecord } from "./githubPat.ts";
import {
  resolveGitRouteCredential,
  type GitRouteCredential,
} from "./gitRouteCredential.ts";
import { createRemoteVault, type RemoteVault } from "./remoteVault.ts";
import {
  GATEWAY_VAULT_PROTOCOL,
  GATEWAY_VAULT_VERSION,
  VAULT_LIMITS,
  VAULT_METHODS,
  isPinnedPeer,
  vaultBody,
  vaultMessage,
} from "./vaultMethods.ts";
import { selfSignedIdentity } from "./x509.ts";

const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
  "localhost",
  "127.0.0.1",
]);
const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
const open: { close(): unknown }[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.close();
});

const NAME = { owner: "acme", repo: "widget" };
const ACCESS = "ghu_" + "u".repeat(36);
const PAT = "ghp_" + "p".repeat(36);
const INSTALLATION = "ghs_" + "i".repeat(36);
const GITHUB_ID = 77;

const connectionView = (withId: boolean) =>
  JSON.stringify({
    kind: "github-oauth",
    login: "octo",
    accessToken: ACCESS,
    expiresAt: Date.now() + 3_600_000,
    ...(withId ? { githubUserId: GITHUB_ID } : {}),
  });
const PAT_VIEW = encodeGithubPatRecord({
  login: "octo",
  githubUserId: GITHUB_ID,
  tokenKind: "classic",
  token: PAT,
  addedAt: 1,
});

/**
 * A scripted vault: `github` reads are held until `release` when `hold` is
 * set; `github-pat` and `github.token` answer at once.
 */
async function scriptedVault(script: {
  hold: boolean;
  connectionWithId?: boolean;
  /** `error`: an old vault (< 1.4) that does not know `github-pat`. */
  pat?: boolean | "error";
}) {
  const releases: (() => void)[] = [];
  const state = { held: 0, tokenCalls: 0, patReads: 0 };
  const record = (credential: string) =>
    vaultMessage({ record: { ok: true, credential } });
  const pinned = new X509Certificate(edgeId.certPem).fingerprint256;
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
          [VAULT_METHODS.integrationGet]: (payload) => {
            if (vaultBody(payload).integration === "github-pat") {
              state.patReads++;
              if (script.pat === "error")
                return Promise.reject(
                  new WorkerMethodError("bad_request", "unknown integration"),
                );
              return Promise.resolve(
                script.pat
                  ? record(PAT_VIEW)
                  : vaultMessage({ record: { ok: false, absent: true } }),
              );
            }
            const answer = record(
              connectionView(script.connectionWithId ?? true),
            );
            if (!script.hold) return Promise.resolve(answer);
            state.held++;
            return new Promise((resolve) =>
              releases.push(() => resolve(answer)),
            );
          },
          [VAULT_METHODS.githubToken]: () => {
            state.tokenCalls++;
            return Promise.resolve(
              vaultMessage({
                token: {
                  ok: true,
                  token: INSTALLATION,
                  expiresAt: Date.now() + 3_600_000,
                },
              }),
            );
          },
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
    state,
    release: () => {
      for (const release of releases.splice(0)) release();
    },
  };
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
  await until(() => remote.connected(), 5_000);
  return remote;
}

const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

test("V9: eight held vault reads fill a client's gate; the ninth is git_busy before the vault; a gone caller keeps its slot until the vault answers", async () => {
  const vault = await scriptedVault({ hold: true, pat: true });
  const remote = await link(vault.port);
  const gate = createGitCredentialGate(8);
  const coverage = (): Promise<GithubCoverage> => Promise.resolve("covered");
  const callers: AbortController[] = [];
  const ask = (clientId: string): Promise<GitRouteCredential> => {
    const caller = new AbortController();
    callers.push(caller);
    return gate.run(clientId, () =>
      resolveGitRouteCredential(
        { vault: remote, githubPersonalTokens: true, coverage },
        "user-1",
        NAME,
        "upload-pack",
        caller.signal,
      ),
    );
  };
  const first = Array.from({ length: 8 }, () => ask("client-a"));
  await until(() => vault.state.held === 8, 5_000);
  await assert.rejects(
    ask("client-a"),
    (error: unknown) =>
      error instanceof WorkerMethodError && error.code === "git_busy",
  );
  assert.equal(vault.state.held, 8, "the ninth never reached the vault");
  // Another client has its own slots.
  const other = ask("client-b");
  await until(() => vault.state.held === 9, 5_000);

  // Every caller goes away (a client disconnect): nothing is cancelled.
  for (const caller of callers) caller.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(gate.size, 2, "both clients still hold their slots");
  assert.equal(vault.state.patReads, 0, "U is still being read");

  vault.release();
  const answers = await Promise.all([...first, other]);
  for (const answer of answers)
    assert.deepEqual(answer, {
      kind: "installation",
      authorization: basic("x-access-token", INSTALLATION),
    });
  assert.equal(gate.size, 0);
  assert.equal(vault.state.tokenCalls, 9);
});

test("V9: a vault that never answers frees the slot at the link's bound, as vault-unavailable", async () => {
  const vault = await scriptedVault({ hold: true });
  const remote = await link(vault.port, 300);
  const gate = createGitCredentialGate(8);
  const started = Date.now();
  const answer = await gate.run("client-a", () =>
    resolveGitRouteCredential(
      { vault: remote, githubPersonalTokens: true },
      "user-1",
      NAME,
      "receive-pack",
      AbortSignal.abort(),
    ),
  );
  assert.deepEqual(answer, { refusal: "vault-unavailable" });
  assert.ok(Date.now() - started >= 250, "held until the bound");
  assert.equal(gate.size, 0);
  vault.release();
});

test("V3 through the real link: an id-less legacy connection pushes with its own token, but never proves a PAT", async () => {
  const vault = await scriptedVault({
    hold: false,
    connectionWithId: false,
    pat: true,
  });
  const remote = await link(vault.port);
  const resolve = (coverage: GithubCoverage) =>
    resolveGitRouteCredential(
      {
        vault: remote,
        githubPersonalTokens: true,
        coverage: () => Promise.resolve(coverage),
      },
      "user-1",
      NAME,
      "receive-pack",
      new AbortController().signal,
    );
  assert.deepEqual(await resolve("covered"), {
    kind: "user",
    authorization: basic("octo", ACCESS),
  });
  assert.deepEqual(await resolve("unknown"), {
    kind: "user",
    authorization: basic("octo", ACCESS),
  });
  assert.deepEqual(await resolve("uncovered"), {
    refusal: "identity-unproven",
  });
  assert.equal(vault.state.tokenCalls, 0, "no installation token for a push");
});

test("V6(3) through the real link: an id-less legacy connection with the switch on and no PAT (an old vault's absent or unknown answer) pushes with its own token; C′ is never asked", async () => {
  for (const pat of [false, "error"] as const) {
    const vault = await scriptedVault({
      hold: false,
      connectionWithId: false,
      pat,
    });
    const remote = await link(vault.port);
    let coverageCalls = 0;
    const resolve = (service: "receive-pack" | "upload-pack") =>
      resolveGitRouteCredential(
        {
          vault: remote,
          githubPersonalTokens: true,
          coverage: () => {
            coverageCalls++;
            return Promise.resolve("uncovered");
          },
        },
        "user-1",
        NAME,
        service,
        new AbortController().signal,
      );
    const what = `P ${String(pat)}`;
    assert.deepEqual(
      await resolve("receive-pack"),
      { kind: "user", authorization: basic("octo", ACCESS) },
      what,
    );
    // A fetch with no PAT is the read installation token (T), as today.
    assert.deepEqual(
      await resolve("upload-pack"),
      {
        kind: "installation",
        authorization: basic("x-access-token", INSTALLATION),
      },
      what,
    );
    assert.equal(coverageCalls, 0, `${what}: no C′ without a PAT`);
    assert.equal(vault.state.patReads, 2, `${what}: P read once per request`);
    assert.equal(vault.state.tokenCalls, 1, `${what}: T only for the fetch`);
  }
});

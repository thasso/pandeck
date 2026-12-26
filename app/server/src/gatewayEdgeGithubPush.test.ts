/**
 * git push through the gateway end to end (Task-1447 plan v02 V4): real git,
 * with the documented castlabs-only push config (§6) in a temp global file,
 * pushes `https://github.com/castlabs/<r>.git` to an enrolled relay's
 * loopback listener; the relay carries it over mutual TLS to `startEdge`'s
 * push route, which reads the user's GitHub view from the real vault server,
 * run in this process behind its mutual-TLS link (not a separate process),
 * and pushes to the loopback GitHub fake, whose receive-pack runs the real
 * `git receive-pack` on a bare repository.
 *
 * The push ticket reaches git only through git's in-memory credential
 * exchange: the helper is a `#!/bin/sh` shim holding the relay socket's path
 * and nothing else, running the production `relay/main.ts git-credential`,
 * which ignores `store` and `erase`. No ticket or token is in a file, URL,
 * argv or environment value. git runs with no system config, no prompt,
 * a temp `HOME` and only `file` and `http`, so a URL that missed its rewrite
 * fails instead of reaching github.com. Every value is fake.
 *
 * V5 drives Pandeck's delivery path (`runPushWorkflow`, the hosting resolvers
 * and the tag tool) on the same fixture through this process's environment.
 * Its https reads go to the fake on its own port by `insteadOf` and curl's
 * resolve entry, with every proxy and foreign CA variable removed, so no
 * request leaves the machine.
 *
 * It drives git against loopback fakes, so it runs through `pnpm
 * test:loopback` while developed (docs/child-processes.md#test-environment);
 * `test/setup.ts` already drops proxy, token, askpass and CA variables.
 *
 * Each case builds its own fixture and shares nothing; `afterEach` checks the
 * case's lines and state for secrets before it closes the fixture.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import { setImmediate as immediate } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { GIT_PUSH_SHOWN_PATHS, gitPushRefusal } from "./gateway/gitPush.ts";
import type {
  GitPushEvent,
  GitPushLimits,
  GitPushTimers,
} from "./gateway/gitPushRoute.ts";
import {
  canonicalGithubPushUrl,
  hostingProviderForRepo,
} from "./gitHosting.ts";
import { getGithubConfigIfAvailable } from "./githubSettings.ts";
import { resolvePushLinks } from "./pushLinks.ts";
import { resolvePushTarget, runPushWorkflow } from "./pushWorkflow.ts";
import { publishApprovedTag } from "./tools/workshop/gitTagTools.ts";
import { resolveManagedHosting } from "./tools/workshop/managedDeliveryTargets.ts";
import { DEFAULT_WORKER_SIDE } from "./workers/placement.ts";
import { GATEWAY_REFUSAL_MARKER } from "./gateway/refusals.ts";
import { edgeVaultLinkFile } from "./gateway/vaultMethods.ts";
import { recipientOf, writeRecipients } from "./gateway/sealedStore.ts";
import { askVaultControl } from "./gateway/vaultControl.ts";
import { startVaultServer } from "./gateway/vaultServer.ts";
import { edgeTlsFor, selfSignedIdentity } from "./gateway/x509.ts";
import { startEdge } from "./gatewayEdge.ts";
import { runGitCredential } from "./relay/gitCredential.ts";
import { enrollRelay, startRelay } from "./relay/relay.ts";
import { manualTimers } from "./test/manualTimers.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  PUBLIC_ORIGIN,
  startFakeIssuer,
} from "./test/gatewayUiIssuer.ts";
import {
  FAKE_GITHUB_CLIENT,
  FAKE_GITHUB_CODE,
  FAKE_GITHUB_OTHER,
  FAKE_GITHUB_USER,
  fakeGithubApp,
  startGithubFake,
  type GithubFake,
  type SeenGithubRequest,
} from "./test/githubFake.ts";
import {
  chunkedBody,
  connectPushClient,
  connectRawClient,
  flood,
  splitResponse,
  until,
  writeRaceFree,
} from "./test/gitPushRaw.ts";
import {
  pushAnswerOrigins,
  type PushAnswerOrigin,
} from "./test/pushAnswerOrigin.ts";
import { makeShortSocketDir } from "./test/shortSocketDir.ts";

// V5's providers read a configured GitHub; the real settings stay untouched.
vi.mock("./githubSettings.ts", async (importActual) => {
  const actual = await importActual<typeof import("./githubSettings.ts")>();
  const getGithubConfigIfAvailable = vi.fn(actual.getGithubConfigIfAvailable);
  return {
    ...actual,
    getGithubConfigIfAvailable,
    // No `github.api` coverage here: a repository's config is the PAT's, read
    // through the mock (the real one calls the module's own getter).
    githubConfigForRepo: () => getGithubConfigIfAvailable(),
  };
});

const EDGE_ISSUER = "https://issuer.test";
const MUTATION = { origin: PUBLIC_ORIGIN, "x-gateway-ui": "1" };
const OWNER = "castlabs";
/** Placeholder names only; no live repository is named here. */
const REPO = "fake-push";
const REPO_RO = "fake-push-ro";
const REPO_NOAPP = "fake-push-noapp";
const REPO_OTHER = "fake-push-other";
const LOGIN = FAKE_GITHUB_USER.login;
/** The hard wall-clock bound on a refused push (plan AC17). */
const GIT_BOUND_MS = 15_000;
/** The push route's drain bound after a whole answer (`lingerMs`). */
const LINGER_MS = 2_000;
/** The ticket store's per-client count (`gitPush.ts`). */
const TICKETS_PER_CLIENT = 32;
const TICKET_RE = /pdpt_[A-Za-z0-9_-]{43}/g;

const edgeTls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const agent = new https.Agent({ ca: edgeTls.caCertPem, keepAlive: true });
const RELAY_MAIN = resolve("src", "relay/main.ts");
const TSX = import.meta.resolve("tsx");
let distDir: string;
let gitSkip: string | undefined;

type Fixture = Awaited<ReturnType<typeof setUp>>;
const open: { close(): unknown }[] = [];
let current: Fixture | undefined;
beforeAll(async () => {
  distDir = mkdtempSync(join(tmpdir(), "gateway-dist-"));
  writeFileSync(
    join(distDir, "gateway.html"),
    "<!doctype html><title>g</title>",
  );
  const version = await new Promise<string>((done) =>
    execFile("git", ["--version"], (err, stdout) => done(err ? "" : stdout)),
  );
  const [, major, minor] = /(\d+)\.(\d+)/.exec(version) ?? [];
  if (!major || Number(major) < 2 || (major === "2" && Number(minor) < 32))
    gitSkip = `git missing or too old: ${version.trim()}`;
});

afterEach(async () => {
  try {
    if (current) assertRedacted(current);
  } finally {
    current = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.mocked(getGithubConfigIfAvailable).mockReset();
    while (open.length) await open.pop()!.close();
  }
});

afterAll(() => {
  agent.destroy();
  rmSync(distDir, { recursive: true, force: true });
});

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));

function filesUnder(dir: string): { path: string; text: string }[] {
  const files: { path: string; text: string }[] = [];
  for (const entry of readdirSync(dir, {
    withFileTypes: true,
    recursive: true,
  }))
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      files.push({ path, text: readFileSync(path, "latin1") });
    }
  return files;
}

/** The request framing a head declares, as the fake records it. */
const framingOf = (head: string) =>
  /^transfer-encoding:\s*chunked/im.test(head)
    ? "chunked"
    : /^content-length:/im.test(head)
      ? "length"
      : "none";

/** An HTTP response head's status. */
const statusOf = (head: string) =>
  Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);

const sha256 = (value: Buffer) =>
  createHash("sha256").update(value).digest("hex");

// --- the recording hop ----------------------------------------------------

/** One HTTP message read back from a hop's raw bytes. */
interface Message {
  head: string;
  /** De-chunked. */
  body: Buffer;
  /** The bytes after the head as they were on the wire, framing included. */
  raw: Buffer;
}

/**
 * The HTTP messages in `raw`, bodies de-chunked; a response with neither
 * length nor chunking runs to the end. Enough for git's and the relay's
 * framing; never used on a live connection.
 */
function parseMessages(raw: Buffer, responses: boolean): Message[] {
  const out: Message[] = [];
  let at = 0;
  while (at < raw.length) {
    const end = raw.indexOf("\r\n\r\n", at);
    if (end < 0) break;
    const head = raw.subarray(at, end).toString("latin1");
    at = end + 4;
    const field = (name: string) =>
      new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head)?.[1]?.trim();
    const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
    const start = at;
    const rawTo = () => raw.subarray(start, at);
    if (responses && (status === 204 || status === 304 || status < 200)) {
      out.push({ head, body: Buffer.alloc(0), raw: Buffer.alloc(0) });
      continue;
    }
    if (/chunked/i.test(field("transfer-encoding") ?? "")) {
      const parts: Buffer[] = [];
      for (;;) {
        const line = raw.indexOf("\r\n", at);
        if (line < 0) {
          at = raw.length;
          break;
        }
        const size = parseInt(raw.subarray(at, line).toString("latin1"), 16);
        at = line + 2;
        if (!size) {
          at = raw.indexOf("\r\n", at) + 2;
          break;
        }
        parts.push(raw.subarray(at, at + size));
        at += size + 2;
      }
      out.push({ head, body: Buffer.concat(parts), raw: rawTo() });
      continue;
    }
    const length = field("content-length");
    if (length !== undefined) {
      at += Number(length);
      out.push({ head, body: raw.subarray(start, at), raw: rawTo() });
      continue;
    }
    if (responses) at = raw.length;
    out.push({ head, body: rawTo(), raw: rawTo() });
  }
  return out;
}

/**
 * A TCP hop in front of the relay's port that keeps every byte both ways, in
 * memory only, for the body oracle (F4). With `holdClientEnd`, git's FIN and
 * close never reach the relay. The upload tail also waits for the relay's
 * FIN, so the early answer arrives while the edge's upload is still open.
 */
async function startHop(
  target: number,
  options: {
    holdClientEnd?: boolean;
    shapeUpload?: (relay: net.Socket) => Transform;
  } = {},
) {
  const exchanges: {
    up: Buffer[];
    down: Buffer[];
    tailWaitedForFin: boolean;
  }[] = [];
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const exchange = {
      up: [] as Buffer[],
      down: [] as Buffer[],
      tailWaitedForFin: false,
    };
    exchanges.push(exchange);
    const relay = net.connect({
      port: target,
      host: "127.0.0.1",
      allowHalfOpen: true,
    });
    client.on("data", (chunk: Buffer) => exchange.up.push(chunk));
    relay.on("data", (chunk: Buffer) => exchange.down.push(chunk));
    if (options.holdClientEnd) {
      // Let the fake read its first MiB and answer, but never let the whole
      // pack reach the edge before its answer. Backpressure holds the tail.
      let prefixLeft = (3 * 1024 * 1024) / 2;
      const tail = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          if (relay.destroyed) return done();
          if (relay.readableEnded) return done(null, chunk);
          const prefix = Math.min(prefixLeft, chunk.length);
          prefixLeft -= prefix;
          if (prefix === chunk.length) return done(null, chunk);
          if (prefix) this.push(chunk.subarray(0, prefix));
          const fail = () => {
            relay.off("end", release);
            done();
          };
          const release = () => {
            relay.off("close", fail);
            exchange.tailWaitedForFin = true;
            done(null, chunk.subarray(prefix));
          };
          relay.once("end", release);
          relay.once("close", fail);
        },
      });
      client.pipe(tail).pipe(relay, { end: false });
    } else if (options.shapeUpload) {
      client.pipe(options.shapeUpload(relay)).pipe(relay);
    } else client.pipe(relay);
    relay.pipe(client);
    client.on("error", () => {
      if (!options.holdClientEnd) relay.destroy();
    });
    relay.on("error", () => client.destroy());
    client.on("close", () => {
      if (!options.holdClientEnd) relay.destroy();
    });
    relay.on("close", () => client.destroy());
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  open.push({
    close: () =>
      new Promise<void>((done) => {
        server.close(() => done());
      }),
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    requests: () =>
      exchanges.flatMap((one) => parseMessages(Buffer.concat(one.up), false)),
    responses: () =>
      exchanges.flatMap((one) => parseMessages(Buffer.concat(one.down), true)),
    raw: () =>
      Buffer.concat(exchanges.flatMap((one) => [...one.up, ...one.down])),
    /** One entry per connection: what git sent and what it received. */
    exchanges: () =>
      exchanges.map((one) => ({
        up: Buffer.concat(one.up),
        down: Buffer.concat(one.down),
        tailWaitedForFin: one.tailWaitedForFin,
      })),
  };
}

// --- the fixture ----------------------------------------------------------

/**
 * A GitHub fake with a pushable, a pull-only and an uninstalled castlabs
 * repository; a vault holding the App's client and that fake; an edge whose
 * push route reaches the fake; a browser signed in to its page with GitHub
 * connected; and a relay enrolled for that user. `limits` is the push
 * route's seam; its debug stamps are kept.
 */
async function setUp(
  options: {
    limits?: Partial<GitPushLimits>;
    timers?: GitPushTimers;
    onPushEvent?: (event: GitPushEvent) => void;
    /** The page's `githubPersonalTokens` switch (Task-1567 V4). */
    personalTokens?: boolean;
    /** No GitHub App on either the page or the vault (Task-1612 V3). */
    noApp?: boolean;
    /**
     * Leave the `githubApiEndpoint` seam unset, as production does: the
     * edge's api.github.com reads then dial their default.
     */
    defaultApiEndpoint?: boolean;
  } = {},
) {
  const fake: GithubFake = await startGithubFake();
  open.push({ close: () => fake.close() });
  fake.addRepository(`${OWNER}/${REPO}`, 9_101, [LOGIN], [LOGIN]);
  fake.addRepository(`${OWNER}/${REPO_OTHER}`, 9_102, [LOGIN], [LOGIN]);
  fake.addRepository(`${OWNER}/${REPO_RO}`, 9_103, [LOGIN], []);
  fake.addRepository(`${OWNER}/${REPO_NOAPP}`, 9_104, [LOGIN], [LOGIN]);
  fake.repositories.get(`${OWNER}/${REPO_NOAPP}`)!.noApp = true;

  const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
    "localhost",
    "127.0.0.1",
  ]);
  const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
  mkdirSync(DATA_DIR, { recursive: true });
  const vaultStateDir = mkdtempSync(join(DATA_DIR, "gateway-push-vault-"));
  open.push({
    close: () => rmSync(vaultStateDir, { recursive: true, force: true }),
  });
  if (options.personalTokens) {
    // A personal access token is stored only by a sealing vault (PD10): one
    // software recipient, unlocked below before anything is connected.
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const privateKeyFile = join(vaultStateDir, "software-key.pem");
    writeFileSync(
      privateKeyFile,
      privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      { mode: 0o600 },
    );
    writeRecipients(vaultStateDir, [
      recipientOf(publicKey.export({ type: "spki", format: "pem" }) as string, {
        privateKeyFile,
      }),
    ]);
  }
  const controlDir = makeShortSocketDir();
  open.push({
    close: () => rmSync(controlDir, { recursive: true, force: true }),
  });
  const controlSocket = join(controlDir, "control.sock");
  const vaultLines: string[] = [];
  const vault = await startVaultServer({
    stateDir: vaultStateDir,
    port: 0,
    tls: {
      keyPem: vaultId.keyPem,
      certPem: vaultId.certPem,
      peerCertPem: edgeId.certPem,
    },
    controlSocket,
    log: (line) => vaultLines.push(line),
    ...(options.noApp
      ? {}
      : { integrationClients: { github: fakeGithubApp().client } }),
    githubEndpoint: fake.endpoint,
  });
  open.push(vault);
  if (options.personalTokens)
    assert.equal(
      (
        await askVaultControl(controlSocket, {
          method: "unlock",
          pin: "unused",
        })
      ).ok,
      true,
    );

  const issuer = await startFakeIssuer({
    advertised: EDGE_ISSUER,
    now: () => Date.now(),
  });
  open.push({ close: () => issuer.close() });
  const dir = mkdtempSync(join(DATA_DIR, "gateway-push-edge-"));
  open.push({ close: () => rmSync(dir, { recursive: true, force: true }) });
  writeFileSync(join(dir, "cert.pem"), edgeTls.serverCertPem);
  writeFileSync(join(dir, "key.pem"), edgeTls.serverKeyPem, { mode: 0o600 });
  const uiConfig = join(dir, "ui.json");
  writeFileSync(
    uiConfig,
    JSON.stringify({
      port: 0,
      publicOrigin: PUBLIC_ORIGIN,
      certFile: join(dir, "cert.pem"),
      keyFile: join(dir, "key.pem"),
      distDir,
      oidc: {
        issuer: EDGE_ISSUER,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_PW,
      },
      allow: { emailDomains: ["example.org"] },
      ...(options.noApp
        ? {}
        : { github: { clientId: FAKE_GITHUB_CLIENT.clientId } }),
      ...(options.personalTokens ? { githubPersonalTokens: true } : {}),
    }),
    { mode: 0o600 },
  );
  const edgeStateDir = join(dir, "state");
  mkdirSync(edgeStateDir, { mode: 0o700 });
  edgeVaultLinkFile(edgeStateDir).write({
    v: 1,
    keyPem: edgeId.keyPem,
    certPem: edgeId.certPem,
    vaultCertPem: vaultId.certPem,
  });
  const edgeLines: string[] = [];
  /** The push route's debug stamps: names, counts and times only. */
  const pushEvents: GitPushEvent[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    edgeLines.push(args.map(String).join(" "));
  });
  const edge = await startEdge(
    {
      stateDir: edgeStateDir,
      port: 0,
      modelPort: 0,
      clientPort: 0,
      enrollPort: 0,
      uiConfig,
      vault: { host: "127.0.0.1", port: vault.port },
    },
    {
      log: (line) => edgeLines.push(line),
      oidcTestOptions: {
        fetch: (url, init) =>
          fetch(url.replace(EDGE_ISSUER, issuer.listening), init),
      },
      githubGitEndpoint: fake.endpoint,
      // Rule C′, `github.api` and the PAT check reach the fake, never GitHub.
      ...(options.defaultApiEndpoint
        ? {}
        : { githubApiEndpoint: fake.endpoint }),
      ...(options.limits ? { gitPushLimits: options.limits } : {}),
      gitPushDebug: (event) => {
        pushEvents.push(event);
        options.onPushEvent?.(event);
      },
      ...(options.timers ? { gitPushTimers: options.timers } : {}),
    },
  );
  open.push(edge);
  const uiPort = edge.uiPort!;

  const request = (
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string },
  ) =>
    new Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }>((done, reject) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port: uiPort,
          path,
          method: init.method ?? "GET",
          headers: {
            ...init.headers,
            ...(init.body === undefined
              ? {}
              : { "content-length": String(Buffer.byteLength(init.body)) }),
          },
          agent,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () =>
            done({ status: res.statusCode ?? 0, headers: res.headers, body }),
          );
        },
      );
      req.on("error", reject);
      req.end(init.body);
    });
  const cookieValue = (
    answer: { headers: http.IncomingHttpHeaders },
    name: string,
  ) =>
    (answer.headers["set-cookie"] ?? [])
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .split(";")[0];
  const login = await request("/auth/login", {});
  const provider = new URL(login.headers.location!);
  const signedIn = await request(
    `/auth/callback?${new URLSearchParams({
      code: issuer.authorize(provider),
      state: provider.searchParams.get("state")!,
    })}`,
    {
      headers: {
        cookie: `__Host-pgw_signin=${cookieValue(login, "__Host-pgw_signin")!}`,
      },
    },
  );
  const session = `__Host-pgw_session=${cookieValue(signedIn, "__Host-pgw_session")!}`;
  const post = (path: string, body: unknown = {}) =>
    request(path, {
      method: "POST",
      headers: {
        ...MUTATION,
        cookie: session,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  for (let i = 0; i < 200; i++) {
    const status = await request("/api/integrations/github", {
      headers: { cookie: session },
    });
    if (!status.body.includes("vault_unavailable")) break;
    await delay(25);
  }
  const connect = async () => {
    const started = await post("/api/integrations/github/connect");
    assert.equal(started.status, 200);
    const authorize = new URL(
      (JSON.parse(started.body) as { authorizeUrl: string }).authorizeUrl,
    );
    const back = await request(
      `/auth/github/callback?${new URLSearchParams({
        code: FAKE_GITHUB_CODE,
        state: authorize.searchParams.get("state")!,
      })}`,
      {
        headers: {
          cookie: `${session}; __Host-pgw_github=${cookieValue(started, "__Host-pgw_github")!}`,
        },
      },
    );
    assert.equal(back.status, 303);
  };
  const clear = async () =>
    (await post("/api/integrations/github/clear")).status;
  /** The page's personal access token set (Task-1566), with the switch on. */
  const setPat = (token: string) =>
    post("/api/integrations/github-pat/set", { token });
  const clearPat = async () =>
    (await post("/api/integrations/github-pat/clear")).status;
  if (!options.noApp) await connect();

  const clients = edge.gateway.clients!;
  const relayLines: string[] = [];
  const relayDirs: string[] = [];
  const enroll = async () => {
    const relayDir = makeShortSocketDir();
    open.push({
      close: () => rmSync(relayDir, { recursive: true, force: true }),
    });
    relayDirs.push(relayDir);
    const user = clients.registry.users().find((one) => one.oidc);
    assert.ok(user, "the sign-in made a registry user");
    await enrollRelay({
      stateDir: relayDir,
      host: "127.0.0.1",
      enrollPort: clients.enrollPort,
      caPem: clients.caPem,
      code: clients.registry.createCode(user.id, "devbox"),
    });
    const relay = await startRelay({
      stateDir: relayDir,
      port: 0,
      socketPath: join(relayDir, "relay.sock"),
      log: (line) => relayLines.push(line),
    });
    open.push(relay);
    return relay;
  };
  const relay = await enroll();

  // git's side: a private dir with HOME, the global config and the shim.
  const gitDir = mkdtempSync(join(tmpdir(), "git-push-e2e-"));
  chmodSync(gitDir, 0o700);
  open.push({ close: () => rmSync(gitDir, { recursive: true, force: true }) });
  for (const sub of ["home", "xdg"]) mkdirSync(join(gitDir, sub));
  const shim = join(gitDir, "push-helper.sh");
  writeFileSync(
    shim,
    `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(join(gitDir, "helper-calls"))}\nexec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(TSX)} ${JSON.stringify(RELAY_MAIN)} git-credential --socket ${JSON.stringify(relay.socketPath)} "$@"\n`,
  );
  chmodSync(shim, 0o700);
  /**
   * F008's fixture-only shim: PR3's unchanged read helper takes
   * `host=github.com` only, and the fake listens on its own port, so the
   * shim drops that port from git's request before the helper reads it.
   */
  const readShim = join(gitDir, "read-helper.sh");
  writeFileSync(
    readShim,
    `#!/bin/sh\nprintf 'read %s\\n' "$1" >> ${JSON.stringify(join(gitDir, "helper-calls"))}\nsed 's/^host=github\\.com:[0-9]*$/host=github.com/' | exec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(TSX)} ${JSON.stringify(RELAY_MAIN)} git-credential --socket ${JSON.stringify(relay.socketPath)} "$@"\n`,
  );
  chmodSync(readShim, 0o700);
  const globalConfig = join(gitDir, "gitconfig");
  /** §6's push blocks for the listener on `port`; `helper` false drops it. */
  // The fake's public CA, for the read path V5 points at it.
  const caFile = join(gitDir, "github-ca.pem");
  writeFileSync(caFile, fake.endpoint.ca);
  /**
   * §6's blocks; with `readPort`, also every https://github.com/ read sent to
   * the fake on that port (V5's tag lookups), never to github.com.
   */
  const configure = (
    port: number,
    helper = true,
    readPort?: number,
    readHelper = false,
    /** Task-1567 §6: the namespace `insteadOf` lines for this login. */
    namespace?: string,
  ) => {
    const text = [
      // F008: PR3's read block, before the push block as the docs place it,
      // on the fake's read port through the normalising shim.
      ...(readPort && readHelper
        ? [
            `[credential "https://github.com:${readPort}"]`,
            "\thelper =",
            `\thelper = "!${readShim}"`,
            "\tuseHttpPath = true",
          ]
        : []),
      ...(helper
        ? [
            `[credential "http://127.0.0.1:${port}"]`,
            "\thelper =",
            `\thelper = "!${shim}"`,
            "\tuseHttpPath = true",
          ]
        : []),
      `[url "http://127.0.0.1:${port}/github-git/castlabs/"]`,
      "\tpushInsteadOf = https://github.com/castlabs/",
      "\tpushInsteadOf = git@github.com:castlabs/",
      "\tpushInsteadOf = ssh://git@github.com/castlabs/",
      ...(namespace
        ? [
            `[url "http://127.0.0.1:${port}/github-git/${namespace}/"]`,
            `\tinsteadOf = https://github.com/${namespace}/`,
            `\tinsteadOf = git@github.com:${namespace}/`,
            `\tinsteadOf = ssh://git@github.com/${namespace}/`,
          ]
        : []),
      ...(readPort
        ? [
            `[url "https://github.com:${readPort}/"]`,
            "\tinsteadOf = https://github.com/",
            "[http]",
            `\tcurloptResolve = github.com:${readPort}:127.0.0.1`,
            `\tsslCAInfo = ${caFile}`,
          ]
        : []),
      // The redaction scan reads every file in the fixture repos after the
      // test. Don't let a background git job add or remove a maintenance lock.
      "[maintenance]",
      "\tauto = false",
      "[gc]",
      "\tauto = 0",
      "[user]",
      "\temail = test@example.org",
      "\tname = Test",
      "",
    ].join("\n");
    writeFileSync(globalConfig, text);
  };
  configure(relay.port);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(gitDir, "home"),
    XDG_CONFIG_HOME: join(gitDir, "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file:http",
    // The real Git helper can run on Bun inside this scanned fixture HOME.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
  const git = (cwd: string, args: string[]) => gitRun(cwd, env, args);
  const gitOk = async (cwd: string, args: string[]) => {
    const result = await git(cwd, args);
    assert.equal(result.code, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  // A clone of a local seed, its remote then set to the GitHub URL.
  const seed = join(gitDir, "seed");
  await gitOk(gitDir, ["init", "-q", "-b", "main", seed]);
  writeFileSync(join(seed, "README"), "seed\n");
  await gitOk(seed, ["add", "README"]);
  await gitOk(seed, ["commit", "-q", "-m", "seed"]);
  let clones = 0;
  const clone = async (repo = REPO) => {
    clones += 1;
    const path = join(gitDir, `clone-${clones}`);
    await gitOk(gitDir, ["clone", "-q", seed, path]);
    await gitOk(path, [
      "remote",
      "set-url",
      "origin",
      `https://github.com/${OWNER}/${repo}.git`,
    ]);
    return path;
  };
  const commit = async (
    cwd: string,
    name: string,
    content: Buffer | string,
  ) => {
    writeFileSync(join(cwd, name), content);
    await gitOk(cwd, ["add", name]);
    await gitOk(cwd, ["commit", "-q", "-m", name]);
    return gitOk(cwd, ["rev-parse", "HEAD"]);
  };
  /** A ref of the fake's bare repository, or "" when it has none. */
  const bareRef = async (ref: string, repo = REPO) => {
    const result = await git(gitDir, [
      "--git-dir",
      fake.bareDir(`${OWNER}/${repo}`),
      "rev-parse",
      "--verify",
      "-q",
      ref,
    ]);
    return result.code === 0 ? result.stdout.trim() : "";
  };
  /** git's credential exchange for `path`, in process, on `socketPath`. */
  const helperGet = async (port: number, path: string, socketPath: string) => {
    let stdout = "";
    const code = await runGitCredential({
      operation: "get",
      socketPath,
      stdin: Readable.from([
        `protocol=http\nhost=127.0.0.1:${port}\npath=${path}\n\n`,
      ]),
      stdout: new Writable({
        write(chunk: Buffer, _encoding, done) {
          stdout += chunk.toString();
          done();
        },
      }),
      stderr: new Writable({ write: (_c, _e, done) => done() }),
      deadlineMs: 30_000,
    });
    assert.equal(code, 0);
    const ticket = /^password=(.*)$/m.exec(stdout)?.[1];
    assert.ok(ticket, "the helper answered a ticket");
    tickets.push(ticket);
    return ticket;
  };
  const tickets: string[] = [];
  /** The push helper's operations git asked for, in order (names only). */
  const helperCalls = (): string[] => {
    try {
      return readFileSync(join(gitDir, "helper-calls"), "utf8")
        .split("\n")
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const fixture = {
    helperCalls,
    shim,
    readShim,
    caFile,
    fake,
    edge,
    relay,
    edgeLines,
    vaultLines,
    relayLines,
    relayDirs,
    edgeStateDir,
    vaultStateDir,
    gitDir,
    globalConfig,
    env,
    tickets,
    enroll,
    clear,
    connect,
    setPat,
    clearPat,
    configure,
    git,
    gitOk,
    clone,
    commit,
    bareRef,
    helperGet,
    pushEvents,
    inFlight: () => clients.gitPush.inFlight,
  };
  current = fixture;
  return fixture;
}

/**
 * Runs git with `env` under the hard bound, killing it past the bound.
 */
function gitRun(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[],
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
  killed: boolean;
}> {
  const started = performance.now();
  return new Promise((done) => {
    execFile(
      "git",
      args,
      { cwd, env, timeout: GIT_BOUND_MS, killSignal: "SIGKILL" },
      (err, stdout, stderr) => {
        const failure = err as
          (Error & { code?: unknown; killed?: boolean }) | null;
        done({
          code: failure
            ? typeof failure.code === "number"
              ? failure.code
              : -1
            : 0,
          stdout,
          stderr,
          ms: Math.round(performance.now() - started),
          killed: failure?.killed === true,
        });
      },
    );
  });
}

/**
 * P2 over one case: no user token, ticket or `pdpt_` in git's config, the
 * clones, HOME, the relay and edge state or any line; no owner or repository
 * in a line or the edge's stored observations.
 */
function assertRedacted(f: Fixture): void {
  const secrets = [
    ...f.fake.issuedAccess,
    ...f.fake.issuedRefresh,
    ...f.fake.minted,
    ...f.fake.issuedPats,
    ...f.tickets,
  ];
  for (const line of [...f.edgeLines, ...f.vaultLines, ...f.relayLines]) {
    for (const value of [...secrets, "pdpt_", "Basic ", REPO])
      assert.ok(!line.includes(value), `a log line leaked: ${line}`);
    assert.ok(!line.includes(`${OWNER}/`), `a line named the owner: ${line}`);
  }
  // The vault keeps the refresh grant by contract; nothing else does.
  for (const dir of [f.gitDir, f.edgeStateDir, f.vaultStateDir, ...f.relayDirs])
    for (const file of filesUnder(dir)) {
      const vaultFile = dir === f.vaultStateDir;
      for (const value of vaultFile
        ? [...f.fake.issuedAccess, ...f.tickets]
        : secrets)
        assert.ok(!file.text.includes(value), `a file leaked: ${file.path}`);
      assert.ok(!file.text.includes("pdpt_"), `a ticket shape: ${file.path}`);
    }
  for (const file of [
    ...filesUnder(f.edgeStateDir),
    ...f.relayDirs.flatMap(filesUnder),
  ])
    assert.ok(!file.text.includes(REPO), `state named the repo: ${file.path}`);
}

/** The fake's receive-pack POSTs. */
const receivePacks = (fake: GithubFake): SeenGithubRequest[] =>
  fake.on("gitReceivePack");

// --- the cases --------------------------------------------------------------

test("P1/P2: git push through relay, edge and the user's token lands the commit; the body is byte-identical and nothing holds a secret", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const hop = await startHop(f.relay.port);
  f.configure(hop.port);
  const clone = await f.clone();
  const oid = await f.commit(clone, "one.txt", "one\n");
  await f.gitOk(clone, ["push", "-q", "origin", "HEAD:refs/heads/t1"]);
  // (b) the bare repository accepted the oid.
  assert.equal(await f.bareRef("refs/heads/t1"), oid);
  // (a) git's de-chunked body at the relay's port equals what GitHub got.
  const sent = hop
    .requests()
    .filter((one) =>
      one.head.startsWith(
        `POST /github-git/${OWNER}/${REPO}.git/git-receive-pack `,
      ),
    );
  const got = receivePacks(f.fake).filter((one) => one.complete);
  assert.equal(sent.length, 1);
  assert.equal(got.length, 1);
  assert.equal(sha256(sent[0]!.body), got[0]!.bodySha256);
  // AC6: the raw bytes after the head, framing included, are the same at
  // the relay's ingress and at GitHub's, and so is the framing.
  assert.equal(sha256(sent[0]!.raw), got[0]!.rawBodySha256);
  assert.equal(got[0]!.framing, framingOf(sent[0]!.head));
  // Only GitHub saw the user's Basic, as <login>:<issued user token>.
  assert.equal(got[0]!.basic?.login, LOGIN);
  assert.equal(got[0]!.basic?.password, f.fake.issuedAccess.at(-1));
  for (const one of f.fake.on("gitInfoRefs"))
    assert.equal(one.basic?.password, f.fake.issuedAccess.at(-1));
  // git's own credential was the ticket, which never reached GitHub.
  const raw = hop.raw().toString("latin1");
  const basics = [...raw.matchAll(/authorization: Basic (\S+)/gi)].map((m) =>
    Buffer.from(m[1]!, "base64").toString("utf8"),
  );
  assert.ok(basics.length >= 1);
  for (const value of basics) {
    assert.match(value, /^pandeck-push:pdpt_[A-Za-z0-9_-]{43}$/);
    f.tickets.push(value.slice("pandeck-push:".length));
  }
  for (const one of [...f.fake.seen]) {
    const headers = JSON.stringify(one.headers);
    for (const ticket of f.tickets) assert.ok(!headers.includes(ticket));
    assert.ok(!headers.includes("pdpt_"));
  }
  // P2's file and line scan runs in afterEach over this case; the ticket and
  // git's credential cache paths are never written.
  assert.ok(!filesUnder(f.gitDir).some((file) => TICKET_RE.test(file.text)));
  const config = readFileSync(f.globalConfig, "utf8");
  assert.ok(!config.includes("pdpt_") && !config.includes("password"));

  // A 3 MiB push: git's chunked main POST, its framing unchanged end to end.
  const big = await f.commit(clone, "blob.bin", randomBytes(3 * 1024 * 1024));
  await f.gitOk(clone, ["push", "-q", "origin", "HEAD:refs/heads/t3"]);
  assert.equal(await f.bareRef("refs/heads/t3"), big);
  const mainPost = hop
    .requests()
    .filter(
      (one) =>
        one.head.startsWith(`POST /github-git/${OWNER}/${REPO}.git/`) &&
        framingOf(one.head) === "chunked",
    );
  const gotMain = receivePacks(f.fake).filter(
    (one) => one.complete && one.framing === "chunked",
  );
  assert.equal(mainPost.length, 1);
  assert.equal(gotMain.length, 1);
  assert.equal(sha256(mainPost[0]!.raw), gotMain[0]!.rawBodySha256);
  assert.equal(mainPost[0]!.raw.length, gotMain[0]!.rawBodyLength);
  assert.equal(sha256(mainPost[0]!.body), gotMain[0]!.bodySha256);
  for (const value of [
    ...hop
      .raw()
      .toString("latin1")
      .matchAll(/authorization: Basic (\S+)/gi),
  ])
    f.tickets.push(
      Buffer.from(value[1]!, "base64")
        .toString("utf8")
        .slice("pandeck-push:".length),
    );
}, 60_000);

test("D10: the edge's ticket 401 keeps its Basic challenge with its fixed marker text; real git asks the helper and retries with the ticket", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const hop = await startHop(f.relay.port);
  f.configure(hop.port);
  const clone = await f.clone();
  const oid = await f.commit(clone, "one.txt", "one\n");
  await f.gitOk(clone, ["push", "-q", "origin", "HEAD:refs/heads/t1"]);
  assert.equal(await f.bareRef("refs/heads/t1"), oid);
  const [first, second] = hop.exchanges();
  // git's first info/refs carries no credential; the edge answers it.
  assert.doesNotMatch(first!.up.toString("latin1"), /^authorization:/im);
  const challenge = splitResponse(first!.down)!;
  assert.equal(challenge.status, 401);
  assert.match(challenge.field("www-authenticate") ?? "", /^Basic /);
  assert.match(challenge.field("content-type") ?? "", /^text\/plain/);
  assert.equal(
    Number(challenge.field("content-length")),
    challenge.body.length,
  );
  assert.ok(challenge.body.toString("utf8").includes(GATEWAY_REFUSAL_MARKER));
  // git asked the helper once, retried with the ticket and was served.
  assert.match(second!.up.toString("latin1"), /^authorization: Basic /im);
  assert.equal(splitResponse(second!.down)!.status, 200);
  assert.deepEqual(
    f.helperCalls().filter((call) => call === "get"),
    ["get"],
  );
  assert.equal(f.fake.on("gitInfoRefs").length, 1);
  for (const value of [
    ...hop
      .raw()
      .toString("latin1")
      .matchAll(/authorization: Basic (\S+)/gi),
  ])
    f.tickets.push(
      Buffer.from(value[1]!, "base64")
        .toString("utf8")
        .slice("pandeck-push:".length),
    );
}, 60_000);

test("P3: no helper block fails without a prompt and GitHub sees nothing; another client's ticket and another repository's ticket are 401", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  f.configure(f.relay.port, false);
  const clone = await f.clone();
  await f.commit(clone, "one.txt", "one\n");
  const result = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t1"]);
  assert.notEqual(result.code, 0);
  assert.equal(result.killed, false);
  assert.match(result.stderr, /401|Authentication failed|could not read/i);
  assert.equal(f.fake.on("gitInfoRefs").length, 0);
  assert.equal(receivePacks(f.fake).length, 0);

  const path = `github-git/${OWNER}/${REPO}.git`;
  const infoRefs = (ticket: string) =>
    new Promise<number>((done, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: f.relay.port,
          path: `/${path}/info/refs?service=git-receive-pack`,
          headers: {
            authorization: `Basic ${Buffer.from(`pandeck-push:${ticket}`).toString("base64")}`,
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => done(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
  // Control: this client's ticket for this repository is forwarded.
  const own = await f.helperGet(f.relay.port, path, f.relay.socketPath);
  assert.equal(await infoRefs(own), 200);
  const other = await f.enroll();
  const foreign = await f.helperGet(f.relay.port, path, other.socketPath);
  assert.equal(await infoRefs(foreign), 401);
  const otherRepo = await f.helperGet(
    f.relay.port,
    `github-git/${OWNER}/${REPO_OTHER}.git`,
    f.relay.socketPath,
  );
  assert.equal(await infoRefs(otherRepo), 401);
  assert.equal(f.fake.on("gitInfoRefs").length, 1);
}, 60_000);

test("P4/P5: a pull-only repository and an uninstalled one give git the gateway's fixed lines", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  for (const [repo, text] of [
    [REPO_RO, `${GATEWAY_REFUSAL_MARKER} No push access`],
    [
      REPO_NOAPP,
      `${GATEWAY_REFUSAL_MARKER} Repository not found through the gateway`,
    ],
  ] as const) {
    const clone = await f.clone(repo);
    await f.commit(clone, "one.txt", "one\n");
    const result = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t1"]);
    assert.notEqual(result.code, 0, repo);
    assert.equal(result.killed, false);
    assert.ok(result.stderr.includes(text), `${repo}: ${result.stderr}`);
    assert.equal(await f.bareRef("refs/heads/t1", repo), "");
  }
  assert.equal(receivePacks(f.fake).length, 0);
}, 60_000);

test("P6: disconnected, git gets the not-connected line; after a reconnect the push succeeds", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  assert.equal(await f.clear(), 204);
  const clone = await f.clone();
  const oid = await f.commit(clone, "one.txt", "one\n");
  const refused = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t1"]);
  assert.notEqual(refused.code, 0);
  assert.match(
    refused.stderr,
    new RegExp(`${GATEWAY_REFUSAL_MARKER} GitHub is not connected`),
  );
  assert.equal(f.fake.on("gitInfoRefs").length, 0);
  await f.connect();
  await f.gitOk(clone, ["push", "-q", "origin", "HEAD:refs/heads/t1"]);
  assert.equal(await f.bareRef("refs/heads/t1"), oid);
}, 60_000);

test("P7: four pushes held at GitHub make the fifth 503 within the bound; it succeeds once they finish", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const parked: (() => void)[] = [];
  f.fake.script.gitReceivePack = (seen, res) =>
    parked.push(() => f.fake.asGithub("gitReceivePack")(seen, res));
  const clones = [];
  for (let i = 0; i < 5; i++) {
    const clone = await f.clone();
    await f.commit(clone, `b${i}.txt`, `${i}\n`);
    clones.push(clone);
  }
  const held = clones
    .slice(0, 4)
    .map((clone, i) =>
      f.git(clone, ["push", "-q", "origin", `HEAD:refs/heads/b${i}`]),
    );
  await vi.waitFor(() => assert.equal(parked.length, 4), { timeout: 20_000 });
  assert.equal(f.inFlight(), 4);
  const fifth = await f.git(clones[4]!, [
    "push",
    "origin",
    "HEAD:refs/heads/b4",
  ]);
  assert.equal(fifth.killed, false, "the busy push ran past the bound");
  assert.notEqual(fifth.code, 0);
  assert.ok(fifth.ms < GIT_BOUND_MS);
  assert.match(fifth.stderr, /503/);
  assert.match(fifth.stderr, /Too many pushes/);
  delete f.fake.script.gitReceivePack;
  for (const release of parked.splice(0)) release();
  for (const result of await Promise.all(held))
    assert.equal(result.code, 0, result.stderr);
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), { timeout: 2_000 });
  await f.gitOk(clones[4]!, ["push", "-q", "origin", "HEAD:refs/heads/b4"]);
  for (let i = 0; i < 5; i++) assert.ok(await f.bareRef(`refs/heads/b${i}`));
}, 90_000);

/** One pkt-line, and one side-band packet on `band`. */
const pkt = (text: string) =>
  `${(Buffer.byteLength(text) + 4).toString(16).padStart(4, "0")}${text}`;
const band = (n: number, text: string) =>
  `${(Buffer.byteLength(text) + 5).toString(16).padStart(4, "0")}${String.fromCharCode(n)}${text}`;

test("P8: GitHub's ruleset refusal reaches git untouched, its body byte-identical", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const hop = await startHop(f.relay.port);
  f.configure(hop.port);
  let answered: Buffer | undefined;
  f.fake.script.gitReceivePack = (seen, res) => {
    const caps = (seen.bodyBytes ?? Buffer.alloc(0))
      .toString("latin1")
      .split("\0")[1];
    const report =
      pkt("unpack ok\n") + pkt("ng refs/heads/t1 protected\n") + "0000";
    const remote =
      "error: GH013: Repository rule violations found for refs/heads/t1.\n";
    const text = caps?.includes("side-band-64k")
      ? band(2, remote) + band(1, report) + "0000"
      : report;
    answered = Buffer.from(text, "latin1");
    res.raw.writeHead(200, {
      "content-type": "application/x-git-receive-pack-result",
      "content-length": answered.length,
    });
    res.raw.end(answered);
  };
  const clone = await f.clone();
  await f.commit(clone, "one.txt", "one\n");
  const result = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t1"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /\[remote rejected\].*\(protected\)/);
  assert.match(
    result.stderr,
    /remote: error: GH013: Repository rule violations/,
  );
  assert.equal(await f.bareRef("refs/heads/t1"), "");
  const answers = hop
    .responses()
    .filter((one) => one.head.includes("x-git-receive-pack-result"));
  assert.equal(answers.length, 1);
  assert.equal(sha256(answers[0]!.body), sha256(answered!));
}, 60_000);

test("P9: --force-with-lease and --delete go through the route; ref policy stays GitHub's", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const clone = await f.clone();
  const first = await f.commit(clone, "one.txt", "one\n");
  await f.gitOk(clone, ["push", "-q", "origin", "HEAD:refs/heads/t1"]);
  await f.gitOk(clone, ["reset", "-q", "--hard", "HEAD~1"]);
  const second = await f.commit(clone, "two.txt", "two\n");
  await f.gitOk(clone, [
    "push",
    "-q",
    `--force-with-lease=refs/heads/t1:${first}`,
    "origin",
    "HEAD:refs/heads/t1",
  ]);
  assert.equal(await f.bareRef("refs/heads/t1"), second);
  await f.gitOk(clone, ["push", "-q", "--delete", "origin", "t1"]);
  assert.equal(await f.bareRef("refs/heads/t1"), "");
}, 60_000);

test("P10: other owners' push URLs are not rewritten", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const clone = await f.clone();
  for (const url of [
    `https://github.com/other/${REPO}.git`,
    `git@github.com:other/${REPO}.git`,
    `https://github.com/Castlabs/${REPO}.git`,
  ]) {
    await f.gitOk(clone, ["remote", "set-url", "origin", url]);
    assert.equal(
      await f.gitOk(clone, ["remote", "get-url", "--push", "origin"]),
      url,
    );
  }
  await f.gitOk(clone, [
    "remote",
    "set-url",
    "origin",
    `git@github.com:${OWNER}/${REPO}.git`,
  ]);
  assert.equal(
    await f.gitOk(clone, ["remote", "get-url", "--push", "origin"]),
    `http://127.0.0.1:${f.relay.port}/github-git/${OWNER}/${REPO}.git`,
  );
  assert.equal(
    f.fake.seen.filter((one) => one.route.startsWith("git")).length,
    0,
  );
}, 30_000);

/** git output naming a reset instead of the status (I-1). */
const RESET = /Connection reset|Recv failure|Empty reply|SSL_read|broken pipe/i;

test("P11: an early counted 413 reaches real git as HTTP 413 within the hard 15 s bound; no ref, no complete body, slots free", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp({ limits: { maxBytes: 1024 * 1024 } });
  const hop = await startHop(f.relay.port);
  f.configure(hop.port);
  const clone = await f.clone();
  // 3 MiB that do not compress: a probe POST, then a chunked upload.
  await f.commit(clone, "blob.bin", randomBytes(3 * 1024 * 1024));
  const result = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t2"]);
  // F042, D37: each answer's origin, attached to every failure below; the
  // 413 git must see is the edge's own.
  const { text: origin, origins } = responseOrigin(hop, f.pushEvents);
  assert.equal(result.killed, false, `git ran past ${GIT_BOUND_MS} ms`);
  assert.notEqual(result.code, 0);
  assert.ok(result.ms < GIT_BOUND_MS, `${result.ms} ms`);
  assert.match(result.stderr, /HTTP 413/, origin);
  assert.doesNotMatch(result.stderr, RESET);
  assertWholeAtGit(hop.exchanges().at(-1)!.down, 413, "too-large", origin);
  assert.equal(origins.at(-1), "edge", origin);
  assert.equal(await f.bareRef("refs/heads/t2"), "");
  assert.ok(
    !receivePacks(f.fake).some(
      (one) => one.complete && (one.bodyBytes?.length ?? 0) > 1024,
    ),
    "GitHub never got a complete pack",
  );
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), {
    timeout: LINGER_MS + 1_000,
  });
}, 60_000);

test("P12: a ticket dropped after the probe POST gives the main POST an early 401; git exits with HTTP 401 within the bound and no ref changes", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const hop = await startHop(f.relay.port);
  f.configure(hop.port);
  const path = `github-git/${OWNER}/${REPO}.git`;
  let evicted = false;
  f.fake.script.gitReceivePack = (seen, res) => {
    // git's probe POST is its four-byte flush. Before it is answered, this
    // client mints the store's per-client count of fresh tickets, so git's
    // own (the oldest) is dropped and the main POST's check fails, as for an
    // expired one: the edge has no clock seam, and both fail the same check.
    if (seen.bodyBytes?.toString("latin1") !== "0000" || evicted)
      return f.fake.asGithub("gitReceivePack")(seen, res);
    void (async () => {
      for (let i = 0; i < TICKETS_PER_CLIENT; i++)
        await f.helperGet(hop.port, path, f.relay.socketPath);
      evicted = true;
      f.fake.asGithub("gitReceivePack")(seen, res);
    })();
  };
  const clone = await f.clone();
  await f.commit(clone, "blob.bin", randomBytes(3 * 1024 * 1024));
  const result = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t2"]);
  assert.equal(result.killed, false, `git ran past ${GIT_BOUND_MS} ms`);
  assert.notEqual(result.code, 0);
  assert.ok(result.ms < GIT_BOUND_MS, `${result.ms} ms`);
  assert.match(result.stderr, /HTTP 401/);
  assert.doesNotMatch(result.stderr, RESET);
  assert.ok(evicted, "the probe POST reached GitHub");
  assert.equal(await f.bareRef("refs/heads/t2"), "");
  assert.ok(
    !receivePacks(f.fake).some(
      (one) => one.headers["transfer-encoding"] !== undefined,
    ),
    "GitHub saw no main POST",
  );
  // The main POST was answered by the edge's ticket 401, whole at git: its
  // whole marked body came through the hop git reads from.
  const answers = hop.responses().map((one) => statusOf(one.head));
  assert.equal(answers.at(-1), 401);
  assertWholeAtGit(hop.exchanges().at(-1)!.down, 401, "ticket");
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), {
    timeout: LINGER_MS + 1_000,
  });
  // D19a: a fresh push from the same clone, no step in between, asks the
  // helper for a new ticket and lands the ref. (Eviction and expiry fail the
  // same `tickets.check`, gitPush.ts, into the same `refuse("ticket")`,
  // gitPushRoute.ts; the stubbed-clock TTL case is gitPushRoute.test.ts's
  // E-ticket D19 test.)
  const gets = f.helperCalls().filter((call) => call === "get").length;
  const again = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t2"]);
  assert.equal(again.code, 0, again.stderr);
  assert.ok(again.ms < GIT_BOUND_MS, `${again.ms} ms`);
  assert.ok(
    f.helperCalls().filter((call) => call === "get").length > gets,
    "a new ticket from the helper",
  );
  assert.equal(
    await f.bareRef("refs/heads/t2"),
    (await f.gitOk(clone, ["rev-parse", "HEAD"])).trim(),
  );
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), {
    timeout: LINGER_MS + 1_000,
  });
}, 90_000);

/**
 * An early local answer as git received it through the hop: `status`, a
 * Content-Length head whose every body byte arrived, and exactly the
 * refusal's fixed marked text (F025).
 */
function assertWholeAtGit(
  down: Buffer,
  status: number,
  code: Parameters<typeof gitPushRefusal>[0],
  why = "",
): void {
  const answer = splitResponse(down);
  assert.ok(answer, `an answer at git ${why}`);
  assert.equal(answer.status, status, why);
  const length = Number(answer.field("content-length"));
  assert.equal(
    answer.body.length,
    length,
    `every body byte reached git ${why}`,
  );
  assert.equal(answer.body.toString("utf8"), gitPushRefusal(code).body, why);
}

/** The refusals a push answer may be; their fixed texts, never a request's. */
const KNOWN_REFUSALS = [
  "bad-request",
  "too-large",
  "ticket",
  "busy",
  "upstream",
] as const;

/**
 * Where git's answers came from (F042, D37). Per hop connection: each
 * request's method and the up byte count, each answer's status, its origin
 * (`edge`, `relay` or `fake`, from `pushAnswerOrigins`), Content-Length,
 * body byte count and the known refusal whose fixed text the body is (the
 * relay's local 400 has the gateway's `bad-request` text, so the text alone
 * does not name the origin). Per edge push connection: the route's stamp
 * names, in order. Methods, counts, codes and names only: the up bytes hold
 * the ticket, and no request target, header or body is shown.
 */
function responseOrigin(
  hop: { exchanges(): { up: Buffer; down: Buffer }[] },
  events: readonly GitPushEvent[],
): { text: string; origins: PushAnswerOrigin[] } {
  const statuses = hop
    .exchanges()
    .flatMap((one) =>
      parseMessages(one.down, true).map((message) => statusOf(message.head)),
    );
  const origins = pushAnswerOrigins(statuses, events);
  let next = 0;
  const exchanges = hop.exchanges().map((one) => ({
    methods: parseMessages(one.up, false).map(
      (message) => /^[A-Z]+/.exec(message.head)?.[0] ?? "?",
    ),
    upBytes: one.up.length,
    downBytes: one.down.length,
    answers: parseMessages(one.down, true).map((message) => {
      const length = /^content-length:\s*(\d+)/im.exec(message.head)?.[1];
      const text = message.body.toString("utf8");
      return {
        status: statusOf(message.head),
        origin: origins[next++],
        contentLength: length === undefined ? null : Number(length),
        bodyBytes: message.body.length,
        refusal:
          KNOWN_REFUSALS.find((code) => gitPushRefusal(code).body === text) ??
          (text.startsWith(GATEWAY_REFUSAL_MARKER) ? "other-marked" : "none"),
      };
    }),
  }));
  const edge = new Map<number, string[]>();
  for (const event of events)
    edge.set(event.conn, [...(edge.get(event.conn) ?? []), event.name]);
  return {
    text: JSON.stringify({
      exchanges,
      edge: [...edge].map(([conn, names]) => ({ conn, names })),
    }),
    origins,
  };
}

/**
 * GitHub's early 403 on git's chunked main POST, once 1 MiB of it arrived:
 * chunked, or (D-9) close-delimited, a head with neither length nor
 * chunking, its text, then the fake's FIN. The fake keeps reading. Returns
 * the answer's bytes after the head and when the fake wrote, and ended.
 */
function answerEarly(f: Fixture, kind: "chunked" | "close") {
  const text = `fake ${kind} refusal: pushes are closed\n`;
  const body =
    kind === "chunked"
      ? `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n0\r\n\r\n`
      : text;
  const head =
    kind === "chunked"
      ? "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ntransfer-encoding: chunked\r\n\r\n"
      : "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\n";
  const stamps = {
    body: Buffer.from(body, "latin1"),
    writtenAt: undefined as number | undefined,
    endedAt: undefined as number | undefined,
    read: 0,
    request: undefined as http.IncomingMessage | undefined,
  };
  f.fake.early.gitReceivePack = (req) => {
    // The probe POST takes GitHub's ordinary answer.
    if (!/chunked/i.test(String(req.headers["transfer-encoding"] ?? "")))
      return false;
    stamps.request = req;
    req.on("data", (chunk: Buffer) => {
      stamps.read += chunk.length;
      if (stamps.writtenAt !== undefined || stamps.read < 1024 * 1024) return;
      req.socket.write(head + body);
      stamps.writtenAt = performance.now();
      if (kind === "close") {
        req.socket.end();
        stamps.endedAt = performance.now();
      }
    });
    return true;
  };
  return stamps;
}

/** Hold actual Git payload on the Git side of the relay, before edge ingress. */
function holdP13Upload() {
  const prefixBytes = 1.5 * 1024 * 1024;
  let pending:
    { sentPayload: number; heldPayload: number; release(): void } | undefined;
  return {
    prefixBytes,
    shape(relay: net.Socket) {
      let head = Buffer.alloc(0);
      let stage: Buffer[] = [];
      let staged = 0;
      let main: boolean | undefined;
      return new Transform({
        transform(chunk: Buffer, _encoding, done) {
          if (main === undefined) {
            head = Buffer.concat([head, chunk]);
            const end = head.indexOf("\r\n\r\n");
            if (end < 0 && head.length <= 16 * 1024) return done();
            const headers = head.toString("latin1", 0, end);
            main =
              end >= 0 &&
              headers.startsWith(
                `POST /github-git/${OWNER}/${REPO}.git/git-receive-pack `,
              ) &&
              framingOf(headers) === "chunked";
            const initial = head;
            head = Buffer.alloc(0);
            if (!main) return done(null, initial);
            head = initial.subarray(0, end + 4);
            this.push(head); // Pass the head before collecting body bytes.
            chunk = initial.subarray(end + 4);
          }
          if (!main) return done(null, chunk);
          stage.push(chunk);
          staged += chunk.length;
          // Have a real tail in hand before sending enough to trip the 1 MiB
          // trigger. A gate on the next data event could miss the race again.
          if (staged < prefixBytes + 16 * 1024) return done();
          const bytes = Buffer.concat(stage, staged);
          stage = [];
          main = false;
          const prefix = bytes.subarray(0, prefixBytes);
          const held = bytes.subarray(prefixBytes);
          const payload = (body: Buffer) =>
            parseMessages(Buffer.concat([head, body]), false)[0]?.body.length ??
            0;
          const sentPayload = payload(prefix);
          const heldPayload = payload(bytes) - sentPayload;
          head = Buffer.alloc(0);
          const discard = () => {
            pending = undefined;
            done();
          };
          pending = {
            sentPayload,
            heldPayload,
            release() {
              relay.off("close", discard);
              // Let the real edge handler stop forwarding before the tail arrives.
              queueMicrotask(() => done(null, held));
            },
          };
          relay.once("close", discard);
          this.push(prefix);
        },
      });
    },
    releaseAtHead() {
      const tail = pending;
      if (!tail) return;
      pending = undefined;
      tail.release();
      return { sentPayload: tail.sentPayload, heldPayload: tail.heldPayload };
    },
  };
}

const P13_PARTIAL =
  "P13 origin request must still be incomplete at the edge's 403 head";

async function checkP13(reportComplete = (actual: boolean) => actual) {
  const upload = holdP13Upload();
  let early: ReturnType<typeof answerEarly>;
  let atHead:
    | {
        event: GitPushEvent;
        read: number;
        sentPayload: number;
        heldPayload: number;
        complete: boolean;
      }
    | undefined;
  const f = await setUp({
    onPushEvent(event) {
      // The raw edge parser stamps this synchronously after parsing the
      // upstream's final head, before it stops forwarding the upload.
      if (
        event.name !== "upstream-head" ||
        early?.writtenAt === undefined ||
        !early.request
      )
        return;
      const bytes = upload.releaseAtHead();
      if (!bytes) return;
      atHead = {
        event,
        read: early.read,
        ...bytes,
        complete: reportComplete(early.request.complete),
      };
    },
  });
  const hop = await startHop(f.relay.port, { shapeUpload: upload.shape });
  f.configure(hop.port);
  early = answerEarly(f, "chunked");
  const clone = await f.clone();
  await f.commit(clone, "blob.bin", randomBytes(3 * 1024 * 1024));
  const result = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t2"]);
  assert.equal(result.killed, false, `git ran past ${GIT_BOUND_MS} ms`);
  assert.notEqual(result.code, 0);
  assert.ok(result.ms < GIT_BOUND_MS, `${result.ms} ms`);
  assert.match(result.stderr, /HTTP 403/);
  assert.doesNotMatch(result.stderr, RESET);
  assert.ok(early.writtenAt !== undefined, "the fake answered early");
  const answer = splitResponse(hop.exchanges().at(-1)!.down)!;
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body, early.body);
  assert.equal(await f.bareRef("refs/heads/t2"), "");
  assert.ok(atHead, "the edge read the final head with a Git upload tail held");
  const { event } = atHead;
  const push = f.pushEvents.filter((one) => one.conn === event.conn);
  assert.equal(push.find((one) => one.name === "answer")?.status, 403);
  assert.ok(
    !push
      .slice(0, push.indexOf(event))
      .some((one) => one.name === "request-end"),
    "the edge did not finish reading the upload before its 403 head",
  );
  assert.ok(atHead.heldPayload > 0, "actual payload was held at the hop");
  assert.ok(atHead.read >= 1024 * 1024, "the origin reached the 1 MiB trigger");
  assert.ok(
    atHead.read <= atHead.sentPayload,
    "held bytes could not reach the origin",
  );
  const chunked = hop
    .requests()
    .filter((one) => framingOf(one.head) === "chunked");
  assert.equal(chunked.length, 1, "the hop saw the main Git upload");
  const main = chunked[0]!;
  assert.ok(
    atHead.read < main.body.length,
    "the origin read strictly less than Git sent",
  );
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), {
    timeout: LINGER_MS + 1_000,
  });
  const received = receivePacks(f.fake).find(
    (one) => one.framing === "chunked",
  );
  assert.ok(received, "the fake recorded the main chunked push");
  assert.ok(!atHead.complete, P13_PARTIAL);
  assert.ok(
    !receivePacks(f.fake).some(
      (one) => one.complete && one.framing === "chunked",
    ),
  );
  assert.equal(
    received.rawBodyComplete,
    false,
    "the upload was cut on the wire",
  );
  assert.ok(
    (received.bodyBytes?.length ?? 0) >= 1024 * 1024,
    "the fake read through the early answer trigger",
  );
  const length = received.rawBodyLength;
  assert.ok(
    length !== undefined && length <= upload.prefixBytes,
    "no part of the withheld tail reached the origin",
  );
  assert.equal(received.rawBodySha256, sha256(main.raw.subarray(0, length)));
  assert.equal(
    early.request?.complete,
    false,
    "the origin parser marked a cut upload complete",
  );
  const { gateway } = f.edge;
  const user = gateway.clients!.registry.users().find((one) => one.oidc);
  assert.ok(user);
  const record = gateway.requests
    ?.since(user.id, undefined, 0, 500)
    .records.findLast(
      (one) =>
        one.method === "POST" && one.path === GIT_PUSH_SHOWN_PATHS.receivePack,
    );
  assert.ok(record, "the edge logged the main receive-pack request");
  assert.equal(record.status, 403);
  assert.notEqual(
    record.outcome,
    "forwarded",
    "the edge marked a cut upload forwarded",
  );
}

test("P13: GitHub's early chunked 403 on a 3 MiB push reaches real git whole within 15 s, byte-identical after the head; no ref", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  await checkP13();
}, 60_000);

test("The P13 upload witness rejects a forced complete body at the edge's 403 head", async () => {
  let actualComplete: boolean | undefined;
  await assert.rejects(
    checkP13((complete) => {
      actualComplete = complete;
      return true;
    }),
    { code: "ERR_ASSERTION", message: P13_PARTIAL },
  );
  assert.equal(
    actualComplete,
    false,
    "the real edge callback saw an incomplete request before the control changed it",
  );
}, 60_000);

test("P14 (D-9): a close-delimited early 403 reaches real git byte-identical, no reset, within 15 s; the edge's FIN follows GitHub's EOF; the connection is destroyed by the drain bound, not by git's close", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  // git's own FIN and close stop at the hop (F027), so neither ends the
  // relay's side: only a drain bound can end the edge connection.
  const hop = await startHop(f.relay.port, { holdClientEnd: true });
  f.configure(hop.port);
  const early = answerEarly(f, "close");
  const clone = await f.clone();
  await f.commit(clone, "blob.bin", randomBytes(3 * 1024 * 1024));
  const result = await f.git(clone, ["push", "origin", "HEAD:refs/heads/t2"]);
  assert.equal(result.killed, false, `git ran past ${GIT_BOUND_MS} ms`);
  assert.notEqual(result.code, 0);
  assert.ok(result.ms < GIT_BOUND_MS, `${result.ms} ms`);
  assert.match(result.stderr, /HTTP 403/);
  assert.doesNotMatch(result.stderr, RESET);
  assert.doesNotMatch(result.stderr, /transfer closed/i);
  assert.ok(early.endedAt !== undefined, "the fake answered and ended");
  const main = hop.exchanges().at(-1)!;
  assert.ok(
    main.tailWaitedForFin,
    "upload tail was held until the relay's FIN",
  );
  const answer = splitResponse(main.down)!;
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body, early.body);
  assert.equal(await f.bareRef("refs/heads/t2"), "");
  // The main POST's connection: its FIN to the relay only after GitHub's
  // EOF, and it is destroyed within the drain bound of its whole answer.
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), {
    timeout: LINGER_MS + 1_000,
  });
  const conn = Math.max(
    ...f.pushEvents
      .filter((one) => one.name === "upstream-eof")
      .map((one) => one.conn),
  );
  const at = (name: GitPushEvent["name"]) =>
    f.pushEvents.find((one) => one.conn === conn && one.name === name)?.at;
  const eof = at("upstream-eof");
  const fin = at("fin");
  const whole = at("whole");
  const destroyed = at("destroy");
  const released = at("release");
  assert.ok(eof !== undefined && fin !== undefined, "eof and fin stamped");
  assert.ok(fin >= eof, `FIN ${fin} before GitHub's EOF ${eof}`);
  assert.ok(whole !== undefined && released !== undefined);
  assert.ok(whole >= fin, "the FIN is the close-delimited answer's framing");
  // With git's close withheld, the first drain bound to fire ends it: the
  // relay destroys git's side, and with it the edge's, 500 ms after the
  // edge's FIN (pushTunnel.ts DESTROY_AFTER_END_MS), ahead of the edge's own
  // close-delimited drain (2 s, then 500 ms; gitPushRoute.test.ts E-close
  // proves that one). Never an eventual close: within the bound, not after.
  assert.equal(destroyed, undefined, "ended by the relay's bound first");
  assert.ok(
    released - fin >= 500 - 20 && released - fin <= 500 + 250,
    `released ${Math.round(released - fin)} ms after the FIN`,
  );
}, 60_000);

test("P14-edge (D21, F027): straight to the edge over the relay's mTLS and pandeck-push/1, a client that never ends or closes gets the whole close-delimited 403 and is destroyed by the edge's own drain bound, 500 ms after it; the slot frees", async () => {
  const timers = manualTimers();
  const f = await setUp({ timers });
  const early = answerEarly(f, "close");
  const path = `github-git/${OWNER}/${REPO}.git`;
  const ticket = await f.helperGet(f.relay.port, path, f.relay.socketPath);
  // The enrolled relay's own identity, read back from its state directory:
  // the edge admits this connection exactly as it admits the relay's.
  const relayDir = f.relayDirs[0]!;
  const edgeAt = JSON.parse(
    readFileSync(join(relayDir, "edge.json"), "utf8"),
  ) as { host: string; modelPort: number };
  const client = await connectPushClient(edgeAt.modelPort, undefined, {
    key: readFileSync(join(relayDir, "client-key.pem"), "utf8"),
    cert: readFileSync(join(relayDir, "client-cert.pem"), "utf8"),
    ca: readFileSync(join(relayDir, "gateway-ca.pem"), "utf8"),
    host: edgeAt.host,
    servername: "",
  });
  assert.equal(client.alpn, "pandeck-push/1");
  const auth = Buffer.from(`pandeck-push:${ticket}`).toString("base64");
  client.socket.write(
    `POST /${path}/git-receive-pack HTTP/1.1\r\nHost: ${edgeAt.host}:${edgeAt.modelPort}\r\n` +
      `Authorization: Basic ${auth}\r\n` +
      "Content-Type: application/x-git-receive-pack-request\r\n" +
      "Transfer-Encoding: chunked\r\n" +
      `x-pandeck-relay-id: ${randomBytes(16).toString("hex")}:1\r\n\r\n`,
  );
  // It uploads until the edge destroys it: it never ends its side, and the
  // edge's FIN does not end it (the flood holds it open).
  const flooding = flood(client.socket);
  open.push({
    close: () => {
      client.socket.destroy();
      return flooding.stop();
    },
  });
  await until(() =>
    f.pushEvents.some((event) => event.name === "upstream-eof"),
  );
  const conn = Math.max(
    ...f.pushEvents
      .filter((one) => one.name === "upstream-eof")
      .map((one) => one.conn),
  );
  const at = (name: GitPushEvent["name"]) =>
    f.pushEvents.find((one) => one.conn === conn && one.name === name)?.at;
  await until(() => at("whole") !== undefined);
  // D21, D40, D41: whole arms the linger. Drive only the two drain
  // timers, giving the real sockets I/O turns before each deadline.
  const linger = timers.pending().filter(({ ms }) => ms === LINGER_MS);
  assert.equal(linger.length, 1, "one linger timer");
  assert.equal(linger[0]!.due, LINGER_MS, "linger deadline from whole");
  const yieldIO = async () => {
    await immediate();
    await delay(5);
    await immediate();
  };
  timers.advance(LINGER_MS - 1, []);
  await yieldIO();
  assert.equal(at("destroy"), undefined);
  assert.equal(at("release"), undefined);
  assert.equal(client.closeAt, undefined);
  // The flood hasn't been stopped and the socket still accepts writes.
  assert.ok(!client.socket.destroyed && !client.socket.writableEnded);
  assert.equal(f.inFlight(), 1);
  await until(() => client.endAt !== undefined);

  timers.advance(1, [linger[0]!.handle]);
  const end = timers.pending().filter(({ ms }) => ms === 500);
  assert.equal(end.length, 1, "one destroy timer armed by finish");
  assert.equal(end[0]!.due, LINGER_MS + 500);
  assert.equal(at("destroy"), undefined);
  timers.advance(499, []);
  await yieldIO();
  assert.equal(at("destroy"), undefined);
  timers.advance(1, [end[0]!.handle]);
  const destroyed = at("destroy");
  assert.ok(destroyed !== undefined, "destroyed by the edge at the deadline");

  await client.closed;
  await flooding.stop();
  assert.ok(early.endedAt !== undefined, "the fake answered and ended");
  const reply = splitResponse(client.received());
  assert.ok(reply, "an answer");
  assert.equal(reply.status, 403);
  assert.deepEqual(reply.body, early.body);
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), {
    timeout: LINGER_MS + 1_000,
  });
  const fin = at("fin");
  const whole = at("whole");
  const released = at("release");
  assert.ok(fin !== undefined && whole !== undefined, "fin and whole stamped");
  assert.equal(at("request-end"), undefined, "the request never ended");
  assert.ok(released !== undefined && released >= destroyed);
  const wholeAfterFin = whole - fin;
  assert.ok(
    wholeAfterFin <= 5,
    `whole ${wholeAfterFin.toFixed(2)} ms after the FIN`,
  );
  assert.ok(client.closeAt! >= destroyed, "the client closed only then");
  assert.ok(client.endAt !== undefined && client.endAt <= destroyed);
  assert.ok(
    client.error === undefined || client.error.at >= destroyed,
    `no reset before the edge's destroy: ${client.error?.code}`,
  );
  assert.deepEqual(timers.pending(), [], "route timers cleared at settle");
}, 30_000);

/** One pkt-line's bytes. */
const pktBytes = (text: string) => Buffer.from(pkt(text), "latin1");

test("D12: at a real receive-pack, a whole valid pack behind a malformed chunk line (400), with no last chunk before git's FIN (502) or one byte short of its Content-Length (502) applies no ref; the same body whole lands its ref, also with git's FIN right after it (D17)", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const hop = await startHop(f.relay.port);
  f.configure(hop.port);
  // git's own 3 MiB push, recorded at the relay's ingress, gives a real
  // pack; its commands are rewritten for another, empty repository.
  const clone = await f.clone();
  const oid = await f.commit(clone, "blob.bin", randomBytes(3 * 1024 * 1024));
  await f.gitOk(clone, ["push", "-q", "origin", "HEAD:refs/heads/t1"]);
  const recorded = hop
    .requests()
    .filter((one) => framingOf(one.head) === "chunked")
    .at(-1)!.body;
  for (const value of hop
    .raw()
    .toString("latin1")
    .matchAll(/authorization: Basic (\S+)/gi))
    f.tickets.push(
      Buffer.from(value[1]!, "base64")
        .toString("utf8")
        .slice("pandeck-push:".length),
    );
  const pack = recorded.subarray(recorded.indexOf("PACK"));
  const bodyFor = (ref: string) =>
    Buffer.concat([
      pktBytes(`${"0".repeat(40)} ${oid} refs/heads/${ref}\0report-status\n`),
      Buffer.from("0000"),
      pack,
    ]);
  f.fake.streamReceivePack = true;
  const path = `github-git/${OWNER}/${REPO_OTHER}.git`;
  const ticket = await f.helperGet(f.relay.port, path, f.relay.socketPath);
  const auth = Buffer.from(`pandeck-push:${ticket}`).toString("base64");
  const head = (framing: string) =>
    Buffer.from(
      `POST /${path}/git-receive-pack HTTP/1.1\r\nHost: 127.0.0.1:${f.relay.port}\r\n` +
        `Authorization: Basic ${auth}\r\n` +
        "Content-Type: application/x-git-receive-pack-request\r\n" +
        `Accept: application/x-git-receive-pack-result\r\n${framing}\r\n\r\n`,
      "latin1",
    );
  const chunked = (bytes: Buffer) => chunkedBody(bytes, [64 * 1024]);
  const noLast = (framed: Buffer) => framed.subarray(0, framed.length - 5);
  /**
   * Sends one request; `finish` ends or destroys git's side, or, as git
   * does, waits for the answer and ends only after the relay's FIN.
   */
  const send = async (
    bytes: Buffer,
    finish: "end" | "destroy" | "answer",
  ): Promise<{ status: number | undefined; text: string; ms: number }> => {
    const started = performance.now();
    const exits = f.fake.receivePackExits.length;
    const client = await connectRawClient(f.relay.port);
    await writeRaceFree(client.socket, bytes);
    if (finish === "end") client.socket.end();
    else if (finish === "destroy") client.socket.destroy();
    await until(() => f.fake.receivePackExits.length > exits, GIT_BOUND_MS);
    await client.closed;
    const answer = splitResponse(client.received());
    return {
      status: answer?.status,
      text: answer?.body.toString("utf8") ?? "",
      ms: performance.now() - started,
    };
  };
  const cases: {
    ref: string;
    bytes: Buffer;
    status: number;
    bad?: number;
  }[] = [];
  // Every case carries the whole valid pack, so only the gateway's framing
  // decision keeps receive-pack from applying it (the fake never ends its
  // input for a cut request).
  // (a) a malformed chunk-size line where the last chunk belongs.
  const a = bodyFor("d12a");
  const aBody = noLast(chunked(a));
  cases.push({
    ref: "d12a",
    bytes: Buffer.concat([
      head("Transfer-Encoding: chunked"),
      aBody,
      Buffer.from("zz\r\n0\r\n\r\n"),
    ]),
    status: 400,
    bad: aBody.length,
  });
  // (b) git's FIN after every chunk but the last.
  const b = bodyFor("d12b");
  cases.push({
    ref: "d12b",
    bytes: Buffer.concat([
      head("Transfer-Encoding: chunked"),
      noLast(chunked(b)),
    ]),
    status: 502,
  });
  // (c) a Content-Length one byte over the whole body, then git's FIN.
  const c = bodyFor("d12c");
  cases.push({
    ref: "d12c",
    bytes: Buffer.concat([head(`Content-Length: ${c.length + 1}`), c]),
    status: 502,
  });
  for (const one of cases) {
    // As git does for (a): wait for the answer. (b, c) FIN at once.
    const outcome = await send(
      one.bytes,
      one.status === 400 ? "answer" : "end",
    );
    assert.ok(
      outcome.ms < GIT_BOUND_MS,
      `${one.ref}: ${Math.round(outcome.ms)} ms`,
    );
    // The edge's 400 for the bad line before any answer (D12); the relay's
    // 502 once the edge dropped a message that never ended. Never GitHub's.
    assert.equal(outcome.status, one.status, one.ref);
    assert.ok(outcome.text.includes(GATEWAY_REFUSAL_MARKER), one.ref);
    const seen = receivePacks(f.fake).at(-1)!;
    assert.equal(seen.complete, false, one.ref);
    assert.equal(seen.rawBodyComplete, false, one.ref);
    if (one.bad !== undefined)
      assert.ok(
        (seen.rawBodyLength ?? 0) <= one.bad,
        `${one.ref}: the bad line went upstream`,
      );
    // receive-pack was killed at the cut, never given an end of input.
    assert.notEqual(f.fake.receivePackExits.at(-1), 0, one.ref);
    assert.equal(
      await f.bareRef(`refs/heads/${one.ref}`, REPO_OTHER),
      "",
      one.ref,
    );
  }
  // The oracle works: the same body whole lands its ref, waiting for the
  // answer as git does, and with git's FIN right after its last byte (D17).
  for (const [ref, finish] of [
    ["d12w", "answer"],
    ["d12f", "end"],
  ] as const) {
    const whole = await send(
      Buffer.concat([
        head("Transfer-Encoding: chunked"),
        chunked(bodyFor(ref)),
      ]),
      finish,
    );
    assert.equal(whole.status, 200, ref);
    assert.equal(f.fake.receivePackExits.at(-1), 0, ref);
    assert.equal(await f.bareRef(`refs/heads/${ref}`, REPO_OTHER), oid, ref);
  }
  await vi.waitFor(() => assert.equal(f.inFlight(), 0), {
    timeout: LINGER_MS + 1_000,
  });
}, 90_000);

test("F008: private reads take only a scoped read token from PR3's helper, through the read block placed before the push block; without it a read and the tag tool's lookup fail", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  f.fake.privateReads = true;
  const readPort = f.fake.endpoint.connect.port;
  const readUrl = `https://github.com/${OWNER}/${REPO}.git`;
  useFixtureGit(f);
  /** git with https allowed, for the read path to the fake's port. */
  const readGit = (cwd: string, args: string[]) =>
    gitRun(cwd, { ...f.env, GIT_ALLOW_PROTOCOL: "file:http:https" }, args);
  // Without the read block: unauthenticated upload-pack is 401, git fails.
  f.configure(f.relay.port, true, readPort, false);
  const clone = await f.clone();
  const head = await f.commit(clone, "one.txt", "one\n");
  await f.gitOk(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  const bare = await readGit(clone, ["ls-remote", readUrl]);
  assert.notEqual(bare.code, 0);
  assert.equal(bare.killed, false);
  const refusedReads = f.fake.on("gitUploadInfoRefs");
  assert.ok(refusedReads.length >= 1);
  for (const one of refusedReads) assert.equal(one.basic, undefined);
  const approvedTarget = {
    remote: "origin",
    branch: "main",
    pushUrlFingerprint: sha256(Buffer.from(readUrl)),
  };
  await assert.rejects(
    publishApprovedTag({
      side: DEFAULT_WORKER_SIDE,
      repoPath: clone,
      tag: "f008-tag",
      expectedHead: head,
      approvedTarget,
    }),
    /could not read Username|Authentication failed|401/,
  );
  assert.equal(await f.bareRef("refs/tags/f008-tag"), "");

  // With it: the urlmatch picks the read helper for the read URL and the push
  // helper for the route, each its own block's.
  f.configure(f.relay.port, true, readPort, true);
  const helperFor = (url: string) =>
    f.gitOk(clone, ["config", "--get-urlmatch", "credential.helper", url]);
  assert.equal(
    await helperFor(`https://github.com:${readPort}/${OWNER}/${REPO}.git`),
    `!${f.readShim}`,
  );
  assert.equal(
    await helperFor(
      `http://127.0.0.1:${f.relay.port}/github-git/${OWNER}/${REPO}.git`,
    ),
    `!${f.shim}`,
  );
  const lines = (
    await f.gitOk(clone, [
      "config",
      "--get-regexp",
      "^credential\\..*\\.helper$",
    ])
  ).split("\n");
  assert.match(
    lines[0]!,
    new RegExp(`^credential\\.https://github\\.com:${readPort}\\.helper\\s*$`),
  );
  assert.match(
    lines[2]!,
    new RegExp(
      `^credential\\.http://127\\.0\\.0\\.1:${f.relay.port}\\.helper\\s*$`,
    ),
  );
  const before = f.fake.seen.length;
  const listed = await readGit(clone, ["ls-remote", readUrl]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(`^${head}\\s+refs/heads/main$`, "m"));
  const reads = f.fake.seen
    .slice(before)
    .filter(
      (one) =>
        one.route === "gitUploadInfoRefs" || one.route === "gitUploadPack",
    );
  const served = reads.filter((one) => one.basic !== undefined);
  assert.ok(served.length >= 1);
  for (const one of served) {
    assert.equal(one.basic!.login, "x-access-token");
    assert.ok(
      f.fake.minted.includes(one.basic!.password),
      "a scoped read token",
    );
    assert.ok(!f.fake.issuedAccess.includes(one.basic!.password));
    assert.ok(!one.basic!.password.startsWith("pdpt_"));
  }
  // The read helper was asked; the push route saw none of it.
  assert.ok(f.helperCalls().includes("read get"));
  const published = await publishApprovedTag({
    side: DEFAULT_WORKER_SIDE,
    repoPath: clone,
    tag: "f008-tag",
    expectedHead: head,
    approvedTarget,
  });
  assert.equal(published.status, "published");
  assert.equal(await f.bareRef("refs/tags/f008-tag"), head);
}, 90_000);

/**
 * V5: the Pandeck delivery path. Its git children, through the git broker,
 * inherit this process's environment, so the case points that at the
 * fixture's git config; those children's argv is production's.
 */
function useFixtureGit(f: Fixture): void {
  for (const [key, value] of Object.entries(f.env))
    if (value !== undefined) vi.stubEnv(key, value);
  // The read path to the fake is https; every https://github.com/ goes there,
  // never through a proxy or another CA this process may carry.
  vi.stubEnv("GIT_ALLOW_PROTOCOL", "file:http:https");
  // Fail closed (D20): with https allowed, every https://github.com/ URL,
  // a push whose pushInsteadOf regressed included, is rewritten to the
  // fake's loopback port and resolved to 127.0.0.1, never to github.com.
  const readPort = f.fake.endpoint.connect.port;
  f.configure(f.relay.port, true, readPort);
  const config = readFileSync(f.env.GIT_CONFIG_GLOBAL!, "utf8");
  assert.ok(
    config.includes(`[url "https://github.com:${readPort}/"]`) &&
      config.includes("\tinsteadOf = https://github.com/") &&
      config.includes(`curloptResolve = github.com:${readPort}:127.0.0.1`),
    "V5's https is pinned to loopback",
  );
  // A GitHub config whose API is a closed local port: providers resolve, and
  // a pull-request lookup fails at once instead of leaving the machine. Its
  // token is generated here, in memory only.
  const apiBaseUrl = "http://127.0.0.1:9";
  vi.mocked(getGithubConfigIfAvailable).mockReturnValue({
    token: randomBytes(16).toString("hex"),
    apiBaseUrl,
  });
}

test("V5: runPushWorkflow pushes through the route, sets the upstream, fast-forwards and shows the gateway's refusal", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  useFixtureGit(f);
  const side = DEFAULT_WORKER_SIDE;
  const clone = await f.clone();
  // A new branch, so the first push has an upstream to set.
  await f.gitOk(clone, ["switch", "-q", "-c", "v5"]);
  const first = await f.commit(clone, "one.txt", "one\n");
  const pushed = await runPushWorkflow({
    side,
    cwd: clone,
    expectedBranch: "v5",
    expectedHead: first,
    requireClean: true,
  });
  assert.equal(pushed.status, "pushed", pushed.error ?? pushed.output);
  assert.equal(pushed.setUpstream, true);
  assert.equal(await f.bareRef("refs/heads/v5"), first);
  assert.equal(
    await f.gitOk(clone, ["rev-parse", "--abbrev-ref", "v5@{upstream}"]),
    "origin/v5",
  );
  const second = await f.commit(clone, "two.txt", "two\n");
  const again = await runPushWorkflow({
    side,
    cwd: clone,
    expectedBranch: "v5",
    expectedHead: second,
    requireClean: true,
  });
  assert.equal(again.status, "pushed", again.error ?? again.output);
  assert.equal(again.setUpstream, false);
  assert.equal(await f.bareRef("refs/heads/v5"), second);
  for (const one of receivePacks(f.fake))
    assert.equal(one.basic?.password, f.fake.issuedAccess.at(-1));

  const readOnly = await f.clone(REPO_RO);
  const head = await f.commit(readOnly, "one.txt", "one\n");
  const refused = await runPushWorkflow({
    side,
    cwd: readOnly,
    expectedBranch: "main",
    expectedHead: head,
    requireClean: true,
  });
  assert.equal(refused.status, "failed");
  assert.ok(
    `${refused.error ?? ""}${refused.output}`.includes(
      `${GATEWAY_REFUSAL_MARKER} No push access`,
    ),
    `${refused.error ?? ""} ${refused.output}`,
  );
  assert.equal(await f.bareRef("refs/heads/main", REPO_RO), "");
}, 60_000);

test("V5/F1: with §6 active the resolvers name github.com/castlabs/<repo>, and the tag tool binds the canonical URL, pushes through the route and reads through the read path", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp();
  const readPort = f.fake.endpoint.connect.port;
  f.configure(f.relay.port, true, readPort);
  useFixtureGit(f);
  const side = DEFAULT_WORKER_SIDE;
  const clone = await f.clone();
  const head = await f.commit(clone, "one.txt", "one\n");
  const routeUrl = `http://127.0.0.1:${f.relay.port}/github-git/${OWNER}/${REPO}.git`;
  assert.equal(
    await f.gitOk(clone, ["remote", "get-url", "--push", "origin"]),
    routeUrl,
  );
  const pushed = await runPushWorkflow({
    side,
    cwd: clone,
    expectedBranch: "main",
    expectedHead: head,
    requireClean: true,
  });
  assert.equal(pushed.status, "pushed", pushed.error ?? pushed.output);

  const repository = { host: "github.com", owner: OWNER, repo: REPO };
  const provider = await hostingProviderForRepo(side, clone, "origin");
  assert.equal(provider?.kind, "github");
  assert.equal(provider?.repoWebUrl, `https://github.com/${OWNER}/${REPO}`);
  const target = await resolvePushTarget(side, clone, "main");
  const managed = await resolveManagedHosting(target);
  assert.deepEqual(
    {
      host: managed?.repository.host,
      owner: managed?.repository.owner,
      repo: managed?.repository.repo,
    },
    repository,
  );
  const links = await resolvePushLinks(side, pushed, { timeoutMs: 2_000 });
  assert.equal(
    links?.branchUrl,
    `https://github.com/${OWNER}/${REPO}/tree/main`,
  );

  // The tag tool: the approval binds the canonical https URL, not the port.
  const canonical = `https://github.com/${OWNER}/${REPO}.git`;
  assert.equal(canonicalGithubPushUrl(routeUrl), canonical);
  const approvedTarget = {
    remote: "origin",
    branch: "main",
    pushUrlFingerprint: sha256(Buffer.from(canonical)),
  };
  const receivesBefore = receivePacks(f.fake).length;
  const published = await publishApprovedTag({
    side,
    repoPath: clone,
    tag: "v5-tag",
    expectedHead: head,
    approvedTarget,
  });
  assert.equal(published.status, "published");
  assert.equal(await f.bareRef("refs/tags/v5-tag"), head);
  // The tag went through the route with the user's Basic.
  const tagPush = receivePacks(f.fake).slice(receivesBefore);
  assert.equal(tagPush.filter((one) => one.complete).length, 1);
  for (const one of tagPush) {
    assert.equal(one.basic?.login, LOGIN);
    assert.equal(one.basic?.password, f.fake.issuedAccess.at(-1));
  }
  // Its lookups took the read path straight to github.com, never the route:
  // no ticket and no user token there.
  const reads = [
    ...f.fake.on("gitUploadInfoRefs"),
    ...f.fake.on("gitUploadPack"),
  ];
  assert.ok(reads.length >= 2, `read requests: ${reads.length}`);
  for (const one of reads) {
    assert.equal(one.host, `github.com:${readPort}`);
    assert.ok(!JSON.stringify(one.headers).includes("pdpt_"));
    assert.notEqual(one.basic?.password, f.fake.issuedAccess.at(-1));
  }

  // The same approval holds on another relay port: a hop in front of the
  // relay changes the push URL's port, never the fingerprint.
  const hop = await startHop(f.relay.port);
  f.configure(hop.port, true, readPort);
  assert.notEqual(
    await f.gitOk(clone, ["remote", "get-url", "--push", "origin"]),
    routeUrl,
  );
  const again = await publishApprovedTag({
    side,
    repoPath: clone,
    tag: "v5-tag",
    expectedHead: head,
    approvedTarget,
  });
  assert.equal(again.status, "already-published");
}, 60_000);

// --- Task-1567 V4: fetch and the PAT through the real route ------------------

/** A repository under the user's own namespace, off the App (§6 block). */
const MINE_NOAPP = "fake-mine-noapp";

/**
 * The switch on, the App user token's repository view, and a personal
 * access token of the connection's own account stored through the page
 * (its identity proven, PD7). `castlabs/fake-push-noapp` and the user's
 * `fake-mine-noapp` are private and off the App.
 */
async function patSetUp() {
  const f = await setUp({ personalTokens: true });
  f.fake.appUserRepoView = true;
  f.fake.addRepository(`${LOGIN}/${MINE_NOAPP}`, 9_201, [LOGIN], [LOGIN]);
  f.fake.repositories.get(`${LOGIN}/${MINE_NOAPP}`)!.noApp = true;
  const pat = f.fake.addPat(FAKE_GITHUB_USER);
  const set = await f.setPat(pat);
  assert.equal(set.status, 200, set.body);
  assert.ok(!set.body.includes(pat));
  f.fake.seen.length = 0;
  return f;
}

/** The explicit route URL of one repository (§6, per-repository form). */
const routeUrl = (f: Fixture, owner: string, repo: string) =>
  `http://127.0.0.1:${f.relay.port}/github-git/${owner}/${repo}.git`;

/** Commits `name` in `writer` and puts it on the fake's bare `ref`. */
async function landOnFake(
  f: Fixture,
  writer: string,
  fullName: string,
  name: string,
  ref = "refs/heads/main",
) {
  const sha = await f.commit(writer, name, `${name}\n`);
  await f.gitOk(writer, [
    "push",
    "-q",
    f.fake.bareDir(fullName),
    `HEAD:${ref}`,
  ]);
  return sha;
}

/** The fake's read requests from index `from` on. */
const readsFrom = (f: Fixture, from: number) =>
  f.fake.seen
    .slice(from)
    .filter(
      (one) =>
        one.route === "gitUploadInfoRefs" || one.route === "gitUploadPack",
    );

/** A git request body as git meant it (gzip decoded). */
const gitText = (one: SeenGithubRequest) =>
  (one.headers["content-encoding"] === "gzip"
    ? gunzipSync(one.bodyBytes ?? Buffer.alloc(0))
    : (one.bodyBytes ?? Buffer.alloc(0))
  ).toString("latin1");

test("Task-1612 V3: without a GitHub App, real git clones, fetches and pushes with the page's PAT until it is cleared", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await setUp({ personalTokens: true, noApp: true });
  const pat = f.fake.addPat(FAKE_GITHUB_USER);
  const set = await f.setPat(pat);
  assert.equal(set.status, 200);
  assert.ok(!set.body.includes(pat), "page set response omits the PAT");
  const fullName = `${OWNER}/${REPO_NOAPP}`;
  const writer = await f.clone(REPO_NOAPP);
  const first = await landOnFake(f, writer, fullName, "first.txt");
  const dest = join(f.gitDir, "pat-only-clone");

  const assertReads = (from: number) => {
    const reads = readsFrom(f, from);
    assert.ok(reads.some((one) => one.route === "gitUploadInfoRefs"));
    assert.ok(reads.some((one) => one.route === "gitUploadPack"));
    for (const one of reads) {
      assert.equal(one.credential, "pat");
      assert.equal(one.basic?.login, LOGIN);
    }
  };
  const beforeClone = f.fake.seen.length;
  await f.gitOk(f.gitDir, [
    "clone",
    "-q",
    routeUrl(f, OWNER, REPO_NOAPP),
    dest,
  ]);
  assert.equal(await f.gitOk(dest, ["rev-parse", "HEAD"]), first);
  assertReads(beforeClone);

  const beforeFetch = f.fake.seen.length;
  const next = await landOnFake(f, writer, fullName, "next.txt");
  await f.gitOk(dest, ["fetch", "-q", "origin"]);
  assert.equal(await f.gitOk(dest, ["rev-parse", "origin/main"]), next);
  assertReads(beforeFetch);

  const pushed = await f.commit(dest, "pushed.txt", "from the PAT-only edge\n");
  await f.gitOk(dest, ["push", "-q", "origin", "HEAD:refs/heads/pat-only"]);
  assert.equal(await f.bareRef("refs/heads/pat-only", REPO_NOAPP), pushed);
  for (const route of ["gitReceivePack", "gitInfoRefs"] as const) {
    const requests = f.fake.on(route);
    assert.ok(requests.length >= 1, route);
    for (const one of requests) {
      assert.equal(one.credential, "pat");
      assert.equal(one.basic?.login, LOGIN);
    }
  }
  assert.equal(f.fake.on("mint").length, 0);
  assert.equal(f.fake.on("repo").length, 0, "no coverage check");

  assert.equal(await f.clearPat(), 204);
  const beforeRefusal = f.fake.seen.length;
  const refused = await f.git(dest, ["fetch", "origin"]);
  assert.notEqual(refused.code, 0);
  assert.ok(
    refused.stderr.includes(
      `${GATEWAY_REFUSAL_MARKER} No GitHub personal access token is stored on the gateway; add one on the gateway page.`,
    ),
    "git receives the fixed pat-missing text",
  );
  assert.equal(
    f.fake.seen.length,
    beforeRefusal,
    "the refused fetch never reached GitHub",
  );
  assert.ok(f.edgeLines.some((line) => /credential=pat/.test(line)));
  assert.ok(
    f.edgeLines.some((line) =>
      line.includes("refused git-push-pat-missing 403"),
    ),
  );
  const encoded = Buffer.from(`${LOGIN}:${pat}`).toString("base64");
  assert.ok(
    !f.edgeLines.some((line) => line.includes(pat) || line.includes(encoded)),
    "edge logs omit the PAT and its Basic credential",
  );
}, 90_000);

test("V4a/b: a private repository off the App clones and fetches through the route with the proven PAT (protocol v2 and v0, a gzip request); a pushed branch lands under the PAT's login; no installation token is ever used", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await patSetUp();
  const fullName = `${OWNER}/${REPO_NOAPP}`;
  const writer = await f.clone(REPO_NOAPP);
  const first = await landOnFake(f, writer, fullName, "a.txt");
  const dest = join(f.gitDir, "noapp-clone");
  await f.gitOk(f.gitDir, [
    "clone",
    "-q",
    routeUrl(f, OWNER, REPO_NOAPP),
    dest,
  ]);
  assert.equal(await f.gitOk(dest, ["rev-parse", "HEAD"]), first);

  for (const version of [2, 0] as const) {
    const from = f.fake.seen.length;
    const next = await landOnFake(f, writer, fullName, `v${version}.txt`);
    await f.gitOk(dest, [
      "-c",
      `protocol.version=${version}`,
      "fetch",
      "-q",
      "origin",
    ]);
    // The object the clone lacked arrived.
    await f.gitOk(dest, ["cat-file", "-e", `${next}^{commit}`]);
    assert.equal(await f.gitOk(dest, ["rev-parse", "origin/main"]), next);
    const reads = readsFrom(f, from);
    const posts = reads.filter((one) => one.route === "gitUploadPack");
    assert.ok(posts.length >= 1, `v${version}: an upload-pack POST`);
    for (const one of reads) {
      assert.equal(one.credential, "pat", `v${version}`);
      assert.equal(one.basic?.login, LOGIN, `v${version}`);
      const protocol = String(one.headers["git-protocol"] ?? "");
      if (version === 2) assert.equal(protocol, "version=2");
      else assert.ok(!protocol.includes("version=2"), protocol);
    }
    const commands = posts.map(gitText).join("\n");
    if (version === 2) {
      assert.match(commands, /command=ls-refs/);
      assert.match(commands, /command=fetch/);
    } else assert.doesNotMatch(commands, /command=/);
  }

  // O1: a request over git's gzip threshold (forty wants) goes gzip-encoded
  // and is answered.
  const from = f.fake.seen.length;
  for (let i = 0; i < 40; i++) {
    await f.gitOk(writer, ["commit", "-q", "--allow-empty", "-m", `b${i}`]);
    await f.gitOk(writer, [
      "push",
      "-q",
      f.fake.bareDir(fullName),
      `HEAD:refs/heads/b${i}`,
    ]);
  }
  await f.gitOk(dest, ["fetch", "-q", "origin"]);
  const branches = await f.gitOk(dest, [
    "for-each-ref",
    "--format=%(refname)",
    "refs/remotes/origin/b*",
  ]);
  assert.equal(branches.split("\n").length, 40);
  const gzipped = readsFrom(f, from).filter(
    (one) =>
      one.route === "gitUploadPack" &&
      one.headers["content-encoding"] === "gzip",
  );
  assert.ok(gzipped.length >= 1, "a gzip-encoded upload-pack request");
  for (const one of gzipped) assert.equal(one.credential, "pat");

  // V4b: a new branch pushed through the route lands, under the PAT's login.
  const pushed = await f.commit(dest, "pat.txt", "pat\n");
  await f.gitOk(dest, ["push", "-q", "origin", "HEAD:refs/heads/pat-branch"]);
  assert.equal(await f.bareRef("refs/heads/pat-branch", REPO_NOAPP), pushed);
  const pushes = f.fake.on("gitReceivePack");
  assert.ok(pushes.length >= 1);
  for (const one of [...pushes, ...f.fake.on("gitInfoRefs")]) {
    assert.equal(one.credential, "pat");
    assert.equal(one.basic?.login, LOGIN);
  }

  // Never an installation token for a repository off the App: no mint, no
  // installation-token git request.
  assert.equal(f.fake.on("mint").length, 0);
  assert.equal(f.fake.byCredential("installation").length, 0);
  // C′ read with the user's token only: a step-1 404 each time.
  for (const one of f.fake.on("repo")) assert.equal(one.credential, "user");
  // Every line that chose a credential chose the PAT (`none` is git's
  // first, ticketless request, answered by the ticket challenge).
  const routeLines = f.edgeLines.filter(
    (line) => /credential=/.test(line) && !/credential=none/.test(line),
  );
  assert.ok(routeLines.length >= 1);
  for (const line of routeLines) assert.match(line, /credential=pat/);
}, 180_000);

test("V4a (§6): the user's own namespace block clones and pushes a private repository off the App by its github.com URL, in https and scp form", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await patSetUp();
  f.configure(f.relay.port, true, undefined, false, LOGIN);
  const fullName = `${LOGIN}/${MINE_NOAPP}`;
  const writer = await f.clone(REPO);
  const head = await landOnFake(f, writer, fullName, "mine.txt");
  for (const [form, url] of [
    ["https", `https://github.com/${LOGIN}/${MINE_NOAPP}.git`],
    ["scp", `git@github.com:${LOGIN}/${MINE_NOAPP}.git`],
  ] as const) {
    const dest = join(f.gitDir, `mine-${form}`);
    await f.gitOk(f.gitDir, ["clone", "-q", url, dest]);
    assert.equal(await f.gitOk(dest, ["rev-parse", "HEAD"]), head, form);
    const pushed = await f.commit(dest, `${form}.txt`, `${form}\n`);
    await f.gitOk(dest, ["push", "-q", "origin", `HEAD:refs/heads/${form}`]);
    const ref = await f.git(f.gitDir, [
      "--git-dir",
      f.fake.bareDir(fullName),
      "rev-parse",
      `refs/heads/${form}`,
    ]);
    assert.equal(ref.stdout.trim(), pushed, form);
  }
  const git = f.fake.seen.filter((one) => one.route.startsWith("git"));
  assert.ok(git.length >= 4);
  for (const one of git) assert.equal(one.credential, "pat", one.route);
}, 120_000);

test("V4c: a covered repository on the route fetches with a read installation token and pushes with the user's token; the direct read helper is unchanged; no PAT request", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await patSetUp();
  const fullName = `${OWNER}/${REPO}`;
  const writer = await f.clone(REPO);
  const head = await landOnFake(f, writer, fullName, "c.txt");
  // Route fetch by the explicit route URL.
  const dest = join(f.gitDir, "covered-clone");
  await f.gitOk(f.gitDir, ["clone", "-q", routeUrl(f, OWNER, REPO), dest]);
  assert.equal(await f.gitOk(dest, ["rev-parse", "HEAD"]), head);
  const reads = readsFrom(f, 0);
  assert.ok(reads.length >= 2);
  for (const one of reads) {
    assert.equal(one.credential, "installation");
    assert.equal(one.basic?.login, "x-access-token");
  }
  assert.ok(f.fake.on("mint").length >= 1);
  // Route push (castlabs `pushInsteadOf`) with the user's token.
  const pushed = await f.commit(writer, "push.txt", "push\n");
  await f.gitOk(writer, ["push", "-q", "origin", "HEAD:refs/heads/covered"]);
  assert.equal(await f.bareRef("refs/heads/covered"), pushed);
  const pushes = [...f.fake.on("gitInfoRefs"), ...f.fake.on("gitReceivePack")];
  assert.ok(pushes.length >= 2);
  for (const one of pushes) {
    assert.equal(one.credential, "user");
    assert.equal(one.basic?.login, LOGIN);
  }
  // The direct https read through PR3's helper: a scoped read token at
  // github.com itself, the helper's own path.
  f.fake.privateReads = true;
  const readPort = f.fake.endpoint.connect.port;
  f.configure(f.relay.port, true, readPort, true);
  const from = f.fake.seen.length;
  const listed = await gitRun(
    writer,
    { ...f.env, GIT_ALLOW_PROTOCOL: "file:http:https" },
    ["ls-remote", `https://github.com/${OWNER}/${REPO}.git`],
  );
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(f.helperCalls().includes("read get"));
  const direct = readsFrom(f, from).filter((one) => one.basic !== undefined);
  assert.ok(direct.length >= 1);
  for (const one of direct) assert.equal(one.credential, "installation");
  assert.equal(f.fake.byCredential("pat").length, 0);
  const routeLines = f.edgeLines.filter((line) => /credential=/.test(line));
  assert.ok(
    routeLines.some((line) => line.includes("credential=installation")),
  );
  assert.ok(routeLines.some((line) => line.includes("credential=user")));
  assert.ok(!routeLines.some((line) => line.includes("credential=pat")));
}, 120_000);

test("V4d (F2): an installed repository whose user-token repository check answers 403: a route fetch is coverage-unknown, a push uses the user's token; GitHub sees no PAT", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await patSetUp();
  f.fake.forbiddenRepoChecks.add(`${OWNER}/${REPO}`.toLowerCase());
  const writer = await f.clone(REPO);
  await landOnFake(f, writer, `${OWNER}/${REPO}`, "d.txt");
  const fetched = await f.git(f.gitDir, [
    "ls-remote",
    routeUrl(f, OWNER, REPO),
  ]);
  assert.notEqual(fetched.code, 0);
  assert.equal(fetched.killed, false);
  assert.ok(
    fetched.stderr.includes(
      `${GATEWAY_REFUSAL_MARKER} The gateway could not check whether its GitHub App covers this repository`,
    ),
    fetched.stderr,
  );
  assert.equal(readsFrom(f, 0).length, 0, "no upstream read");
  const pushed = await f.commit(writer, "d2.txt", "d2\n");
  await f.gitOk(writer, ["push", "-q", "origin", "HEAD:refs/heads/d"]);
  assert.equal(await f.bareRef("refs/heads/d"), pushed);
  for (const one of f.fake.on("gitReceivePack"))
    assert.equal(one.credential, "user");
  assert.ok(f.fake.on("repo").length >= 2, "C′ asked for each request");
  assert.equal(f.fake.byCredential("pat").length, 0);
  assert.equal(f.fake.on("mint").length, 0);
}, 90_000);

test("V4e: a PAT of another account than the connection gets the fixed T2 line, and with the connection cleared the not-connected line; GitHub sees no PAT", async (ctx) => {
  if (gitSkip) return ctx.skip(gitSkip);
  const f = await patSetUp();
  // The connection moves to another account; the stored PAT stays.
  f.fake.identity = FAKE_GITHUB_OTHER;
  await f.connect();
  f.fake.repositories
    .get(`${OWNER}/${REPO_NOAPP}`)!
    .pullers.add(FAKE_GITHUB_OTHER.login);
  const writer = await f.clone(REPO_NOAPP);
  await f.commit(writer, "e.txt", "e\n");
  const cases: [string, string[], string][] = [
    [
      "push",
      ["push", "origin", "HEAD:refs/heads/e"],
      `${GATEWAY_REFUSAL_MARKER} The personal access token on the gateway belongs to another GitHub account`,
    ],
    [
      "fetch",
      ["ls-remote", routeUrl(f, OWNER, REPO_NOAPP)],
      `${GATEWAY_REFUSAL_MARKER} The personal access token on the gateway belongs to another GitHub account`,
    ],
  ];
  for (const [what, args, text] of cases) {
    const result = await f.git(writer, args);
    assert.notEqual(result.code, 0, what);
    assert.ok(result.stderr.includes(text), `${what}: ${result.stderr}`);
  }
  assert.equal(await f.bareRef("refs/heads/e", REPO_NOAPP), "");
  // The connection cleared, the PAT still stored.
  assert.equal(await f.clear(), 204);
  for (const args of [
    ["push", "origin", "HEAD:refs/heads/e"],
    ["ls-remote", routeUrl(f, OWNER, REPO_NOAPP)],
  ]) {
    const result = await f.git(writer, args);
    assert.notEqual(result.code, 0);
    assert.ok(
      result.stderr.includes(
        `${GATEWAY_REFUSAL_MARKER} GitHub is not connected at the gateway`,
      ),
      result.stderr,
    );
  }
  assert.equal(f.fake.byCredential("pat").length, 0);
  assert.equal(
    f.fake.seen.filter((one) => one.route.startsWith("git")).length,
    0,
    "no git request reached GitHub",
  );
}, 90_000);

test("V4 seam: without `githubApiEndpoint`, the edge's PAT check dials api.github.com:443, its production default", async () => {
  const f = await setUp({ personalTokens: true, defaultApiEndpoint: true });
  const pat = f.fake.addPat(FAKE_GITHUB_USER);
  // From here, every dial for the TLS name api.github.com is recorded, and
  // one to the host api.github.com is failed here: nothing leaves the
  // machine. Anything else (the page, the vault's fake) is real.
  const dialed: { host: unknown; port: unknown; ca: boolean }[] = [];
  const real = https.request.bind(https);
  vi.spyOn(https, "request").mockImplementation(((...args: unknown[]) => {
    const options = args[0] as https.RequestOptions;
    if (typeof options === "object" && options.servername === "api.github.com")
      dialed.push({ host: options.host, port: options.port, ca: !!options.ca });
    if (typeof options !== "object" || options.host !== "api.github.com")
      return (real as (...all: unknown[]) => http.ClientRequest)(...args);
    // A request that never dials and fails at once.
    const req = Object.assign(new EventEmitter(), {
      end: () => setImmediate(() => req.emit("error", new Error("caught"))),
      destroy: () => {},
    });
    return req as unknown as http.ClientRequest;
  }) as typeof https.request);
  const set = await f.setPat(pat);
  assert.notEqual(set.status, 200, set.body);
  assert.ok(!set.body.includes(pat));
  assert.deepEqual(dialed, [{ host: "api.github.com", port: 443, ca: false }]);
  // The fake was never asked for the PAT.
  assert.equal(f.fake.byCredential("pat").length, 0);
});

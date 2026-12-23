/**
 * "Sign in with Atlassian" end to end (Task-1411 PR2, AC11): a vault process
 * holding the Atlassian OAuth client and talking to the loopback Atlassian
 * fake, and `startEdge` linked to it with a UI config naming only
 * `atlassian.clientId`. A signed-in browser starts the connect, comes back
 * through the callback with the code, and the vault exchanges it with the
 * same redirect URI the authorize URL named. The page then refuses a new API
 * token, and the state, code, client secret and refresh tokens reach no edge
 * answer or log line beyond the state's own authorize URL. Every value is
 * fake.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import type http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  afterAll,
  afterEach,
  beforeAll,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { DATA_DIR } from "./config.ts";
import { recipientOf, writeRecipients } from "./gateway/sealedStore.ts";
import { askVaultControl } from "./gateway/vaultControl.ts";
import {
  edgeVaultLinkFile,
  INTEGRATION_FILE,
  integrationDirId,
} from "./gateway/vaultMethods.ts";
import { startVaultServer } from "./gateway/vaultServer.ts";
import { edgeTlsFor, selfSignedIdentity } from "./gateway/x509.ts";
import { startEdge } from "./gatewayEdge.ts";
import {
  FAKE_CLIENT,
  FAKE_CODE,
  FAKE_SITE,
  jsonResponder,
  startAtlassianFake,
} from "./test/atlassianFake.ts";
import {
  CLIENT_ID,
  CLIENT_PW,
  PUBLIC_ORIGIN,
  startFakeIssuer,
  type FakeIssuer,
} from "./test/gatewayUiIssuer.ts";
import { manualSocketWatchdogs } from "./test/manualSocketWatchdogs.ts";

const EDGE_ISSUER = "https://issuer.test";
const CALLBACK = `${PUBLIC_ORIGIN}/auth/atlassian/callback`;
const MUTATION = { origin: PUBLIC_ORIGIN, "x-gateway-ui": "1" };

const edgeTls = edgeTlsFor(["localhost", "127.0.0.1"], undefined);
const agent = new https.Agent({ ca: edgeTls.caCertPem, keepAlive: true });
const open: { close(): unknown }[] = [];
let distDir: string;

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

beforeAll(() => {
  distDir = mkdtempSync(join(tmpdir(), "gateway-dist-"));
  writeFileSync(
    join(distDir, "gateway.html"),
    "<!doctype html><title>g</title>",
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (open.length) await open.pop()!.close();
});

afterAll(() => {
  agent.destroy();
  rmSync(distDir, { recursive: true, force: true });
});

async function startBrowser(topology: "local" | "remote" | "sealed") {
  // Atlassian and the vault holding the client.
  const atl = await startAtlassianFake();
  open.push({ close: () => atl.close() });
  const vaultId = selfSignedIdentity("pandeck-gateway-vault", "server", [
    "localhost",
    "127.0.0.1",
  ]);
  const edgeId = selfSignedIdentity("pandeck-gateway-edge", "client");
  mkdirSync(DATA_DIR, { recursive: true });
  const vaultDir = mkdtempSync(join(DATA_DIR, "gateway-signin-vault-"));
  const controlSocket = join(vaultDir, "control.sock");
  const sealed = topology === "sealed";
  if (sealed) {
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
    });
    const privateKeyFile = join(vaultDir, "recipient.pem");
    writeFileSync(
      privateKeyFile,
      privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600 },
    );
    writeRecipients(vaultDir, [
      recipientOf(publicKey.export({ type: "spki", format: "pem" }) as string, {
        privateKeyFile,
      }),
    ]);
  }
  const vault =
    topology === "local"
      ? undefined
      : await startVaultServer({
          stateDir: vaultDir,
          port: 0,
          tls: {
            keyPem: vaultId.keyPem,
            certPem: vaultId.certPem,
            peerCertPem: edgeId.certPem,
          },
          controlSocket,
          log: () => {},
          integrationClients: { atlassian: FAKE_CLIENT },
          atlassianEndpoint: atl.endpoint,
        });
  if (vault) open.push(vault);
  if (sealed) {
    assert.deepEqual(
      await askVaultControl(controlSocket, { method: "unlock", pin: "unused" }),
      { ok: true, opened: 0, unopened: 0 },
    );
  }

  // Without a link the edge hosts the vault and opens its own OAuth client.
  const issuer: FakeIssuer = await startFakeIssuer({
    advertised: EDGE_ISSUER,
    now: () => Date.now(),
  });
  open.push({ close: () => issuer.close() });
  const dir = mkdtempSync(join(DATA_DIR, "gateway-signin-edge-"));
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
      atlassian: vault ? { clientId: FAKE_CLIENT.clientId } : FAKE_CLIENT,
    }),
    { mode: 0o600 },
  );
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  if (vault)
    edgeVaultLinkFile(stateDir).write({
      v: 1,
      keyPem: edgeId.keyPem,
      certPem: edgeId.certPem,
      vaultCertPem: vaultId.certPem,
    });
  // Every line the edge writes, its own and the console's.
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  const edge = await startEdge(
    {
      stateDir,
      port: 0,
      modelPort: 0,
      clientPort: 0,
      enrollPort: 0,
      uiConfig,
      ...(vault ? { vault: { host: "127.0.0.1", port: vault.port } } : {}),
    },
    {
      atlassianEndpoint: atl.endpoint,
      log: (line) => lines.push(line),
      oidcTestOptions: {
        fetch: (url, init) =>
          fetch(url.replace(EDGE_ISSUER, issuer.listening), init),
      },
    },
  );
  open.push(edge);
  const port = edge.uiPort!;

  // Every answer the edge gives the browser.
  const answers: Answer[] = [];
  const request = (
    path: string,
    options: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
    } = {},
  ): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port,
          path,
          method: options.method ?? "GET",
          headers: {
            ...options.headers,
            ...(options.body === undefined
              ? {}
              : { "content-length": String(Buffer.byteLength(options.body)) }),
          },
          agent,
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => {
            const answer = {
              status: res.statusCode ?? 0,
              headers: res.headers,
              body,
            };
            answers.push(answer);
            resolve(answer);
          });
        },
      );
      req.on("error", reject);
      req.end(options.body);
    });
  const cookieValue = (answer: Answer, name: string) =>
    (answer.headers["set-cookie"] ?? [])
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .split(";")[0];

  // Sign in to the page.
  const login = await request("/auth/login");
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
  const status = async () => {
    const answer = await request("/api/integrations/atlassian", {
      headers: { cookie: session },
    });
    assert.equal(answer.status, 200);
    return JSON.parse(answer.body) as Record<string, unknown>;
  };
  // The vault link comes up after the edge starts.
  let before: Record<string, unknown> = {};
  for (let i = 0; i < 200; i++) {
    before = await status();
    if (before.problem !== "vault_unavailable") break;
    await delay(25);
  }
  assert.deepEqual(before, { connected: false, connectWith: "oauth" });

  const startConnect = async () => {
    const started = await request("/api/integrations/atlassian/connect", {
      method: "POST",
      headers: {
        ...MUTATION,
        cookie: session,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(started.status, 200);
    const authorize = new URL(
      (JSON.parse(started.body) as { authorizeUrl: string }).authorizeUrl,
    );
    const state = authorize.searchParams.get("state")!;
    const pending = `__Host-pgw_atlassian=${cookieValue(started, "__Host-pgw_atlassian")!}`;
    const callback = () =>
      request(
        `/auth/atlassian/callback?${new URLSearchParams({ code: FAKE_CODE, state })}`,
        { headers: { cookie: `${session}; ${pending}` } },
      );
    return { started, authorize, state, callback };
  };
  const user = edge.gateway.clients!.registry.users()[0]!;
  const recordId = integrationDirId(user.id, "atlassian");
  const record = join(
    vault ? vaultDir : stateDir,
    "accounts",
    recordId,
    INTEGRATION_FILE,
  );
  const seal = sealed
    ? join(vaultDir, "sealed", recordId, `${INTEGRATION_FILE}.sealed`)
    : undefined;
  return {
    atl,
    answers,
    lines,
    port,
    request,
    session,
    status,
    startConnect,
    record,
    seal,
  };
}

test("AC11: sign in, connect through the callback, and the vault stores the OAuth record; nothing secret reaches an edge answer or line", async () => {
  const { atl, answers, lines, request, session, status, startConnect } =
    await startBrowser("remote");
  const { started, authorize, state, callback } = await startConnect();
  assert.equal(authorize.searchParams.get("client_id"), FAKE_CLIENT.clientId);
  assert.equal(authorize.searchParams.get("redirect_uri"), CALLBACK);
  assert.match(authorize.searchParams.get("scope")!, /\boffline_access\b/);
  // Every get refreshes from here (the token expires within the margin).
  atl.expiresInS = 60;
  const back = await callback();
  assert.equal(back.status, 303);
  assert.equal(back.headers.location, "/");

  // The vault exchanged the code with the authorize URL's redirect URI.
  const exchanges = atl
    .on("token")
    .map((seen) => JSON.parse(seen.body) as Record<string, string>)
    .filter((body) => body.grant_type === "authorization_code");
  assert.equal(exchanges.length, 1);
  assert.equal(exchanges[0]!.code, FAKE_CODE);
  assert.equal(
    exchanges[0]!.redirect_uri,
    authorize.searchParams.get("redirect_uri"),
  );

  assert.deepEqual(await status(), {
    connected: true,
    kind: "oauth",
    site: FAKE_SITE,
    connectWith: "oauth",
  });
  // D2: a new API token is refused on this gateway's page.
  const set = await request("/api/integrations/atlassian/set", {
    method: "POST",
    headers: {
      ...MUTATION,
      cookie: session,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      site: FAKE_SITE,
      email: "person@example.org",
      token: "FAKE-API-TOKEN-REFUSED",
    }),
  });
  assert.equal(set.status, 409);
  assert.deepEqual(JSON.parse(set.body), {
    error: "integration_sign_in_required",
  });
  // A refused refresh: the OAuth record's problem, on the page too.
  atl.token = jsonResponder(400, { error: "invalid_grant" });
  assert.deepEqual(await status(), {
    connected: false,
    kind: "oauth",
    problem: "rejected",
    connectWith: "oauth",
  });

  // The state is in exactly one edge answer, its start's authorize URL.
  const carrying = answers.filter(
    (answer) =>
      answer.body.includes(state) ||
      JSON.stringify(answer.headers).includes(state),
  );
  assert.deepEqual(carrying, [started]);
  assert.ok(!JSON.stringify(started.headers).includes(state));
  for (const line of lines) assert.ok(!line.includes(state), line);
  // The code, the client secret and every refresh token: nowhere at all.
  assert.ok(atl.issuedRefresh.length >= 2, "the fake issued refresh tokens");
  const seen = [
    ...answers.map((answer) => answer.body + JSON.stringify(answer.headers)),
    ...lines,
  ].join("\n");
  for (const secret of [
    FAKE_CODE,
    FAKE_CLIENT.clientSecret,
    "FAKE-API-TOKEN-REFUSED",
    ...atl.issuedRefresh,
  ])
    assert.ok(!seen.includes(secret), "an edge answer or line leaked");
});

test.each(["local", "sealed"] as const)(
  "Task-1668: a %s vault clears the Atlassian record after Remove stops waiting",
  async (topology) => {
    const { atl, port, request, session, status, startConnect, record, seal } =
      await startBrowser(topology);
    atl.expiresInS = 60;
    assert.equal(
      (await (await startConnect()).callback()).headers.location,
      "/",
    );
    const clear = () =>
      request("/api/integrations/atlassian/clear", {
        method: "POST",
        headers: { ...MUTATION, cookie: session },
      });
    const refresh = atl.hold("token");
    const watchdog = manualSocketWatchdogs(port, 30_000);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reading = status();
      void reading.catch(() => {});
      await refresh.arrived;
      const clearing = clear();
      void clearing.catch(() => {});
      await watchdog.armed(30_000);
      // Give the page every tick before the watchdog. Then deliver the socket
      // timeout if it is still armed, without expiring the held 30 s grant.
      await vi.advanceTimersByTimeAsync(29_999);
      watchdog.advance(30_000);
      const answer = await clearing;
      assert.equal(answer.status, 503);
      assert.deepEqual(JSON.parse(answer.body), { error: "vault_unavailable" });
      assert.deepEqual(watchdog.fired, [], "the page beat the socket watchdog");
      assert.ok(existsSync(record), "the refresh still holds the record lane");
      if (seal) assert.ok(existsSync(seal));
      if (topology === "local") {
        const competing = await clear();
        assert.equal(competing.status, 409);
        assert.deepEqual(JSON.parse(competing.body), {
          error: "integration_busy",
        });
      }

      // Watch the directories that survive clear. Arm before releasing the
      // grant so a fast clear cannot race the observer.
      const paths = seal ? [record, seal] : [record];
      const removed = new Promise<void>((resolve, reject) => {
        const check = () => {
          if (paths.every((path) => !existsSync(path))) resolve();
        };
        for (const path of paths) {
          const watcher = watch(
            dirname(dirname(path)),
            { persistent: false },
            check,
          );
          watcher.on("error", reject);
          onTestFinished(() => watcher.close());
        }
        check();
      });
      refresh.release();
      await Promise.all([reading, removed]);
      assert.ok(!existsSync(record), "the queued clear removed the record");
      if (seal)
        assert.ok(!existsSync(seal), "the queued clear removed the seal");
      assert.deepEqual(await status(), {
        connected: false,
        connectWith: "oauth",
      });
      assert.equal((await clear()).status, 204);
    } finally {
      refresh.release();
      vi.useRealTimers();
    }
  },
);

test.each(["local", "sealed"] as const)(
  "F001: a %s vault outlives the page's status and callback waits",
  async (topology) => {
    const { atl, status, startConnect, record, seal } =
      await startBrowser(topology);
    atl.expiresInS = 60;
    assert.equal(
      (await (await startConnect()).callback()).headers.location,
      "/",
    );
    const reconnect = await startConnect();
    const readRecords = () => [
      readFileSync(record),
      ...(seal ? [readFileSync(seal)] : []),
    ];
    const before = readRecords();
    atl.expiresInS = 3600;

    const first = atl.hold("token");
    let releaseRetry = () => {};
    let releaseExchange = () => {};
    let onCallbackWaiting!: () => void;
    const callbackWaiting = new Promise<void>((resolve) => {
      onCallbackWaiting = resolve;
    });
    // Drive JS deadlines with a virtual clock. Shorten only the routes' real
    // socket watchdogs so the old in-process path fails with an actual reset.
    const setTimeout = net.Socket.prototype.setTimeout;
    vi.spyOn(net.Socket.prototype, "setTimeout").mockImplementation(function (
      this: net.Socket,
      ms: number,
      listener?: () => void,
    ) {
      if (ms === 50_000) onCallbackWaiting();
      const realMs = ms === 40_000 ? 1500 : ms === 50_000 ? 2000 : ms;
      return setTimeout.call(this, realMs, listener) as net.Socket;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reading = status();
      void reading.catch(() => {});
      await first.arrived;
      const returning = reconnect.callback();
      const responses = Promise.allSettled([reading, returning] as const);
      await callbackWaiting;

      const retry = atl.hold("token");
      releaseRetry = retry.release;
      await vi.advanceTimersByTimeAsync(30_000);
      await retry.arrived;
      first.release();
      // Status answers at 35 s; the callback gets until 45 s. The retry stays held.
      await vi.advanceTimersByTimeAsync(5_000);
      await reading.catch(() => {});
      await vi.advanceTimersByTimeAsync(10_000);
      const [statusResult, callbackResult] = await responses;
      if (
        statusResult.status === "rejected" ||
        callbackResult.status === "rejected"
      ) {
        const reason = (result: typeof statusResult | typeof callbackResult) =>
          result.status === "fulfilled"
            ? "answered"
            : (result.reason as NodeJS.ErrnoException).code;
        assert.fail(
          `page status: ${reason(statusResult)}; callback: ${reason(callbackResult)}`,
        );
      }
      assert.deepEqual(statusResult.value, {
        connected: false,
        connectWith: "oauth",
        problem: "vault_unavailable",
      });
      assert.equal(callbackResult.value.status, 303);
      assert.equal(
        callbackResult.value.headers.location,
        "/?atlassian=vault_unavailable",
      );
      assert.ok(
        readRecords().every((value, i) => value.equals(before[i]!)),
        "the held grant has not written yet",
      );
      if (topology === "local") {
        const competing = await (await startConnect()).callback();
        assert.equal(competing.headers.location, "/?atlassian=busy");
      }

      // The late refresh still rotates before the queued connect runs.
      const exchange = atl.hold("token");
      releaseExchange = exchange.release;
      retry.release();
      await exchange.arrived;
      const afterRefresh = readRecords();
      assert.ok(
        afterRefresh.every((value, i) => !value.equals(before[i]!)),
        "the late refresh was persisted",
      );
      exchange.release();
      for (
        let i = 0;
        i < 100 && readRecords()[0]!.equals(afterRefresh[0]!);
        i++
      )
        await delay(10);
      assert.ok(
        readRecords().every((value, i) => !value.equals(afterRefresh[i]!)),
        "the late connect was persisted",
      );
      assert.deepEqual(await status(), {
        connected: true,
        kind: "oauth",
        site: FAKE_SITE,
        connectWith: "oauth",
      });
    } finally {
      first.release();
      releaseRetry();
      releaseExchange();
      vi.useRealTimers();
    }
  },
);

/**
 * The user's Context7 and Brave Search API keys (Task-1609 AC1, AC2) and
 * Tempo API token (Task-1608 AC1) on the edge: a set validates the key with one request to the service's fixed
 * origin and stores the sealed record of that service's name; a refused or
 * unreachable key stores nothing, and a wrong shape never reaches the
 * network; a status reads the record without sending it, a check sends it
 * once; clear removes it; with the service's switch off every operation
 * refuses before any vault call. Over a stub vault and three loopback HTTPS
 * stand-ins presenting the fixed origins' names. Every key is fake; none
 * reaches an answer or a log line.
 */
import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import type net from "node:net";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  issueLeafCertificate,
  loadOrCreateCa,
} from "../packageProxy/certificateAuthority.ts";
import { decodeApiKeyRecord, type KeyedService } from "./apiKeyRecord.ts";
import {
  createUserOperations,
  UserOperationRefusal,
  type UserOperations,
} from "./userOperations.ts";
import type {
  Integration,
  IntegrationRecord,
  IntegrationWrite,
  VaultPort,
} from "./vaultPort.ts";

const NOW = 1_900_000_000_000;
const GOOD_KEY = "fake-keyed-good-key-0001";
const BAD_KEY = "fake-keyed-bad-key-0002";
const FORBIDDEN_KEY = "fake-keyed-forbidden-key-0003";

interface Seen {
  url: string;
  host: string | undefined;
  servername: string | undefined;
  authorization: string | undefined;
  subscription: string | undefined;
}

interface Fake {
  endpoint: { connect: { host: string; port: number }; ca: string };
  seen: Seen[];
  status?: number;
  close(): Promise<void>;
}

async function startFake(host: string): Promise<Fake> {
  const ca = await loadOrCreateCa();
  const leaf = issueLeafCertificate(ca, host);
  const sockets = new Set<net.Socket>();
  const fake = { seen: [] as Seen[] } as Fake;
  const server = https.createServer(
    { key: leaf.keyPem, cert: leaf.certPem },
    (req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      const authorization = req.headers.authorization;
      const subscription = req.headers["x-subscription-token"] as
        string | undefined;
      fake.seen.push({
        url: req.url ?? "",
        host: req.headers.host,
        servername: (req.socket as unknown as { servername?: string })
          .servername,
        authorization,
        subscription,
      });
      const key = authorization?.replace(/^Bearer /, "") ?? subscription;
      const status =
        fake.status ??
        (key === GOOD_KEY ? 200 : key === FORBIDDEN_KEY ? 403 : 401);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(`{"marker":"UPSTREAM-TEXT-MARKER"}`);
    },
  );
  server.on("connection", (socket: net.Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as net.AddressInfo).port;
  fake.endpoint = { connect: { host: "127.0.0.1", port }, ca: ca.certPem };
  fake.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    });
  return fake;
}

const fakes = {} as Record<KeyedService, Fake>;
beforeAll(async () => {
  fakes.context7 = await startFake("context7.com");
  fakes.brave = await startFake("api.search.brave.com");
  fakes.tempo = await startFake("api.tempo.io");
}, 60_000);
afterEach(() => {
  for (const fake of Object.values(fakes)) {
    fake.seen.length = 0;
    delete fake.status;
  }
});
afterAll(async () => {
  for (const fake of Object.values(fakes)) await fake.close();
});

type Vault = Pick<
  VaultPort,
  | "login"
  | "newTokenFile"
  | "discardCredential"
  | "integrationPut"
  | "integrationGet"
  | "integrationClear"
  | "integrationConnect"
>;

function stubVault(stored: IntegrationRecord = { ok: false, absent: true }) {
  const calls: string[] = [];
  const puts: { integration: Integration; credential: string }[] = [];
  const stub = {
    calls,
    puts,
    stored,
    putAnswer: { ok: true } as IntegrationWrite,
  };
  const vault: Vault = {
    login: () => undefined,
    newTokenFile: () => "",
    discardCredential: () => {},
    integrationPut: async (userId, integration, credential) => {
      calls.push(`put ${integration} ${userId}`);
      puts.push({ integration, credential });
      return stub.putAnswer;
    },
    integrationGet: async (userId, integration) => {
      calls.push(`get ${integration} ${userId}`);
      return stub.stored;
    },
    integrationClear: async (userId, integration) => {
      calls.push(`clear ${integration} ${userId}`);
      return { ok: true };
    },
    integrationConnect: async () => {
      throw new Error("unused");
    },
  };
  return { stub, vault };
}

const lines: string[] = [];
const outputs: string[] = [];

function operations(
  vault: Vault,
  /** `null`: no switches at all (off). */
  keyedServices: {
    context7: boolean;
    brave: boolean;
    tempo: boolean;
  } | null = {
    context7: true,
    brave: true,
    tempo: true,
  },
  endpoints: Partial<
    Record<
      KeyedService,
      Fake["endpoint"] | { connect: { host: string; port: number } }
    >
  > = {
    context7: fakes.context7.endpoint,
    brave: fakes.brave.endpoint,
    tempo: fakes.tempo.endpoint,
  },
): UserOperations {
  return createUserOperations({
    vault,
    atlassianSignIn: false,
    githubPersonalTokens: false,
    ...(keyedServices ? { keyedServices } : {}),
    apiKeyEndpoints: endpoints,
    now: () => NOW,
    integrations: () => undefined,
    checkSignal: () => AbortSignal.timeout(5_000),
    registry: {
      clients: () => [],
      createCode: () => "",
      revoke: () => {},
      setMcpToken: () => {},
      clearMcpToken: () => {},
      enrollmentRequest: () => undefined,
      decide: () => undefined,
    } as never,
    clientRevoked: () => {},
    profiles: { get: () => undefined },
    ownerOf: () => undefined,
    accountsOf: () => [],
    needsLogin: () => [],
    putAccount: () => {},
    removeAccount: () => {},
    send: () => {},
    log: (line: string) => lines.push(line),
  } as never) as UserOperations;
}

async function answered<T>(run: Promise<T>): Promise<T> {
  const value = await run;
  outputs.push(JSON.stringify(value) ?? "");
  return value;
}

async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (err) {
    assert.ok(err instanceof UserOperationRefusal, String(err));
    outputs.push(err.message);
    return err.code;
  }
  assert.fail("the operation answered");
}

const storedKey = (token = GOOD_KEY): IntegrationRecord => ({
  ok: true,
  credential: JSON.stringify({ token, addedAt: NOW - 1 }),
});

const PROBES: Record<
  KeyedService,
  { host: string; url: string; header: "authorization" | "subscription" }
> = {
  context7: {
    host: "context7.com",
    url: "/api/v2/libs/search?libraryName=react",
    header: "authorization",
  },
  brave: {
    host: "api.search.brave.com",
    url: "/res/v1/web/search?q=test&count=1",
    header: "subscription",
  },
  tempo: {
    host: "api.tempo.io",
    url: "/4/worklogs?from=2000-01-01&to=2000-01-01&limit=1",
    header: "authorization",
  },
};

for (const service of ["context7", "brave", "tempo"] as const) {
  const probe = PROBES[service];
  const fake = (): Fake => fakes[service];

  test(`${service}: a set validates the key once at the fixed origin, then puts the sealed record`, async () => {
    const { stub, vault } = stubVault();
    const ops = operations(vault);
    assert.deepEqual(await answered(ops.setApiKey(service, "u1", GOOD_KEY)), {
      configured: true,
      addedAt: NOW,
    });
    assert.equal(fake().seen.length, 1);
    const [seen] = fake().seen;
    assert.equal(seen!.url, probe.url);
    assert.equal(seen!.host, probe.host);
    assert.equal(seen!.servername, probe.host);
    if (probe.header === "authorization") {
      assert.equal(seen!.authorization, `Bearer ${GOOD_KEY}`);
      assert.equal(seen!.subscription, undefined);
    } else {
      assert.equal(seen!.subscription, GOOD_KEY);
      assert.equal(seen!.authorization, undefined);
    }
    for (const other of ["context7", "brave", "tempo"] as const)
      if (other !== service) assert.equal(fakes[other].seen.length, 0);
    assert.deepEqual(stub.calls, [`put ${service} u1`]);
    assert.deepEqual(decodeApiKeyRecord(stub.puts[0]!.credential), {
      token: GOOD_KEY,
      addedAt: NOW,
    });
  });

  test(`${service}: a refused key (401 or 403) is integration_rejected, nothing put`, async () => {
    const { stub, vault } = stubVault();
    const ops = operations(vault);
    for (const key of [BAD_KEY, FORBIDDEN_KEY])
      assert.equal(
        await refusal(ops.setApiKey(service, "u1", key)),
        "integration_rejected",
      );
    assert.equal(fake().seen.length, 2);
    assert.deepEqual(stub.calls, []);
  });

  test(`${service}: another status or no answer is integration_unreachable, nothing put`, async () => {
    const { stub, vault } = stubVault();
    const ops = operations(vault);
    fake().status = 302;
    assert.equal(
      await refusal(ops.setApiKey(service, "u1", GOOD_KEY)),
      "integration_unreachable",
    );
    fake().status = 500;
    assert.equal(
      await refusal(ops.setApiKey(service, "u1", GOOD_KEY)),
      "integration_unreachable",
    );
    const closed = operations(
      vault,
      { context7: true, brave: true, tempo: true },
      {
        [service]: { connect: { host: "127.0.0.1", port: 1 } },
      },
    );
    assert.equal(
      await refusal(closed.setApiKey(service, "u1", GOOD_KEY)),
      "integration_unreachable",
    );
    assert.deepEqual(stub.calls, []);
  });

  test(`${service}: a malformed key is integration_invalid before any request`, async () => {
    const { stub, vault } = stubVault();
    const ops = operations(vault);
    for (const key of ["", "a b", "a\nb", "\u0000", "k".repeat(513), 5, null])
      assert.equal(
        await refusal(ops.setApiKey(service, "u1", key)),
        "integration_invalid",
      );
    assert.equal(fake().seen.length, 0);
    assert.deepEqual(stub.calls, []);
  });

  test(`${service}: a vault without recipients answers vault_unsealed`, async () => {
    const { stub, vault } = stubVault();
    stub.putAnswer = { ok: false, unsealed: true };
    assert.equal(
      await refusal(operations(vault).setApiKey(service, "u1", GOOD_KEY)),
      "vault_unsealed",
    );
  });

  test(`${service}: status reads the record without sending it; a check sends it once`, async () => {
    const { stub, vault } = stubVault();
    const ops = operations(vault);
    assert.deepEqual(
      await answered(ops.apiKeyStatus(service, "u1", { check: false })),
      { configured: false },
    );
    stub.stored = storedKey();
    assert.deepEqual(
      await answered(ops.apiKeyStatus(service, "u1", { check: false })),
      { configured: true, addedAt: NOW - 1 },
    );
    assert.equal(fake().seen.length, 0);
    assert.deepEqual(
      await answered(ops.apiKeyStatus(service, "u1", { check: true })),
      { configured: true, addedAt: NOW - 1 },
    );
    assert.equal(fake().seen.length, 1);
    stub.stored = storedKey(BAD_KEY);
    assert.deepEqual(
      await answered(ops.apiKeyStatus(service, "u1", { check: true })),
      { configured: true, addedAt: NOW - 1, problem: "rejected" },
    );
    stub.stored = { ok: true, credential: "not a record" };
    assert.deepEqual(
      await answered(ops.apiKeyStatus(service, "u1", { check: true })),
      { configured: true, problem: "reconnect" },
    );
    assert.equal(fake().seen.length, 2, "an undecodable record is never sent");
    stub.stored = { ok: false, locked: true };
    assert.equal(
      await refusal(ops.apiKeyStatus(service, "u1", { check: false })),
      "vault_locked",
    );
    stub.stored = { ok: false, unavailable: true };
    assert.equal(
      await refusal(ops.apiKeyStatus(service, "u1", { check: false })),
      "vault_unavailable",
    );
    stub.stored = storedKey();
    fake().status = 503;
    assert.equal(
      await refusal(ops.apiKeyStatus(service, "u1", { check: true })),
      "integration_unreachable",
    );
  });

  test(`${service}: clear removes the record`, async () => {
    const { stub, vault } = stubVault(storedKey());
    await operations(vault).clearApiKey(service, "u1");
    assert.deepEqual(stub.calls, [`clear ${service} u1`]);
  });

  test(`${service}: with its switch off every operation refuses before any vault call or request`, async () => {
    const { stub, vault } = stubVault(storedKey());
    const ops = operations(vault, {
      context7: service !== "context7",
      brave: service !== "brave",
      tempo: service !== "tempo",
    });
    for (const run of [
      () => ops.apiKeyStatus(service, "u1", { check: false }),
      () => ops.apiKeyStatus(service, "u1", { check: true }),
      () => ops.setApiKey(service, "u1", GOOD_KEY),
      () => ops.clearApiKey(service, "u1"),
    ])
      assert.equal(await refusal(run()), "integration_not_configured");
    assert.deepEqual(stub.calls, []);
    assert.equal(fake().seen.length, 0);
    // Absent switches are off as well.
    const none = operations(vault, null);
    assert.equal(
      await refusal(none.apiKeyStatus(service, "u1", { check: false })),
      "integration_not_configured",
    );
    assert.deepEqual(stub.calls, []);
  });
}

test("one set, check or clear per user and service at a time; the other service is another slot", async () => {
  const { vault } = stubVault(storedKey());
  const ops = operations(vault);
  const first = ops.setApiKey("context7", "u1", GOOD_KEY);
  assert.equal(
    await refusal(ops.clearApiKey("context7", "u1")),
    "integration_busy",
  );
  await ops.clearApiKey("brave", "u1");
  await first;
});

test("no key reaches an answer, a refusal or a log line", () => {
  for (const text of [...outputs, ...lines])
    for (const key of [GOOD_KEY, BAD_KEY, FORBIDDEN_KEY]) {
      assert.ok(!text.includes(key), text);
      assert.ok(!text.includes("UPSTREAM-TEXT-MARKER"), text);
    }
  assert.ok(outputs.length > 0);
});

/**
 * The user's Forgejo token on the edge (Task-1607 plan v03, AC1): a set
 * proves the token with `GET /user` on the configured instance and stores
 * the sealed `forgejo` record; a refused or malformed token stores nothing,
 * and a wrong shape never reaches the network; a status reads the record
 * without sending it, a check sends it only to the configured instance;
 * a record for another instance reads as `reconnect` and is never sent;
 * clear removes it; without an instance every operation refuses before any
 * vault call. Over a stub vault and a loopback Forgejo
 * (`test/forgejoFake.ts`). Every token is fake; none reaches an answer or a
 * log line.
 */
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
  FORGEJO_FAKE_HOST,
  FORGEJO_FAKE_TOKEN,
  FORGEJO_FAKE_USER,
  forgejoJson,
  startForgejoFake,
  type ForgejoFake,
} from "../test/forgejoFake.ts";
import { encodeForgejoTokenRecord, forgejoTokenOf } from "./forgejoToken.ts";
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

const INSTANCE = `https://${FORGEJO_FAKE_HOST}`;
const NOW = 1_900_000_000_000;
const OTHER_TOKEN = "fake-forgejo-token-9999";

let fake: ForgejoFake;
beforeAll(async () => {
  fake = await startForgejoFake();
}, 60_000);
afterEach(() => fake.reset());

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

function operations(vault: Vault, instance: string | null = INSTANCE) {
  return createUserOperations({
    vault,
    atlassianSignIn: false,
    forgejoBaseUrl: instance ?? undefined,
    forgejoEndpoint: fake.endpoint,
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

const stored = (
  fields: Partial<{ baseUrl: string; token: string }> = {},
): IntegrationRecord => ({
  ok: true,
  credential: encodeForgejoTokenRecord({
    baseUrl: fields.baseUrl ?? INSTANCE,
    login: FORGEJO_FAKE_USER.login,
    forgejoUserId: FORGEJO_FAKE_USER.id,
    token: fields.token ?? FORGEJO_FAKE_TOKEN,
    addedAt: NOW - 1_000,
  }),
});

afterAll(async () => {
  await fake.close();
  // No token in any answer, refusal or log line.
  for (const text of [...outputs, ...lines]) {
    assert.ok(!text.includes(FORGEJO_FAKE_TOKEN), text);
    assert.ok(!text.includes(OTHER_TOKEN), text);
  }
});

test("set proves the token on the instance and stores the sealed record", async () => {
  const { stub, vault } = stubVault();
  const status = await answered(
    operations(vault).setForgejoToken("u1", FORGEJO_FAKE_TOKEN),
  );
  assert.deepEqual(status, {
    baseUrl: INSTANCE,
    configured: true,
    login: FORGEJO_FAKE_USER.login,
    addedAt: NOW,
  });
  assert.deepEqual(
    fake.seen.map((r) => [r.method, r.url, r.host, r.authorization]),
    [["GET", "/api/v1/user", FORGEJO_FAKE_HOST, `token ${FORGEJO_FAKE_TOKEN}`]],
  );
  assert.deepEqual(stub.calls, ["put forgejo u1"]);
  const [put] = stub.puts;
  const read = forgejoTokenOf({ ok: true, credential: put?.credential ?? "" });
  assert.equal(read.kind, "ok");
  assert.deepEqual(read.kind === "ok" && read.record, {
    kind: "forgejo-token",
    v: 1,
    baseUrl: INSTANCE,
    login: FORGEJO_FAKE_USER.login,
    forgejoUserId: FORGEJO_FAKE_USER.id,
    token: FORGEJO_FAKE_TOKEN,
    addedAt: NOW,
  });
});

test("a token Forgejo refuses is integration_rejected and stores nothing", async () => {
  const { stub, vault } = stubVault();
  assert.equal(
    await refusal(operations(vault).setForgejoToken("u1", OTHER_TOKEN)),
    "integration_rejected",
  );
  assert.equal(fake.seen.length, 1);
  assert.deepEqual(stub.calls, []);
});

test("an unreadable /user or Forgejo down is integration_unreachable, nothing stored", async () => {
  const { stub, vault } = stubVault();
  for (const responder of [
    forgejoJson(200, { login: "" }),
    forgejoJson(502, { message: "bad gateway" }),
  ]) {
    fake.reset();
    fake.respond(responder);
    assert.equal(
      await refusal(
        operations(vault).setForgejoToken("u1", FORGEJO_FAKE_TOKEN),
      ),
      "integration_unreachable",
    );
  }
  assert.deepEqual(stub.calls, []);
});

test("a token of the wrong shape never reaches the network", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault);
  for (const token of ["", "has space", "x".repeat(301), 42, null])
    assert.equal(
      await refusal(ops.setForgejoToken("u1", token)),
      "integration_invalid",
    );
  assert.equal(fake.seen.length, 0);
  assert.deepEqual(stub.calls, []);
});

test("F004: page Check accepts a renamed account without rewriting the sealed token record", async () => {
  const { stub, vault } = stubVault(stored());
  fake.respond(
    forgejoJson(200, { ...FORGEJO_FAKE_USER, login: "renamed-user" }),
  );
  const status = await answered(
    operations(vault).forgejoStatus("u1", { check: true }),
  );
  assert.deepEqual(status, {
    baseUrl: INSTANCE,
    configured: true,
    login: FORGEJO_FAKE_USER.login,
    addedAt: NOW - 1_000,
  });
  assert.equal(stub.puts.length, 0);
  assert.equal(fake.seen.length, 1);
});

test("status reads the record and sends nothing; a check sends it to the instance", async () => {
  const { vault } = stubVault(stored());
  const ops = operations(vault);
  const expected = {
    baseUrl: INSTANCE,
    configured: true,
    login: FORGEJO_FAKE_USER.login,
    addedAt: NOW - 1_000,
  };
  assert.deepEqual(
    await answered(ops.forgejoStatus("u1", { check: false })),
    expected,
  );
  assert.equal(fake.seen.length, 0);
  assert.deepEqual(
    await answered(ops.forgejoStatus("u1", { check: true })),
    expected,
  );
  assert.deepEqual(
    fake.seen.map((r) => r.url),
    ["/api/v1/user"],
  );
});

test("a check Forgejo refuses reads as rejected", async () => {
  const { vault } = stubVault(stored({ token: OTHER_TOKEN }));
  const status = await answered(
    operations(vault).forgejoStatus("u1", { check: true }),
  );
  assert.equal(status.configured && status.problem, "rejected");
});

test("a record for another instance reads as reconnect and is never sent", async () => {
  const { vault } = stubVault(stored({ baseUrl: "https://old.example.test" }));
  const status = await answered(
    operations(vault).forgejoStatus("u1", { check: true }),
  );
  assert.equal(status.configured && status.problem, "reconnect");
  assert.equal(fake.seen.length, 0);
});

test("a malformed record reads as reconnect; none reads as not configured", async () => {
  const malformed = stubVault({ ok: true, credential: "{" });
  const status = await answered(
    operations(malformed.vault).forgejoStatus("u1", { check: false }),
  );
  assert.deepEqual(status, {
    baseUrl: INSTANCE,
    configured: true,
    problem: "reconnect",
  });
  const none = stubVault();
  assert.deepEqual(
    await answered(
      operations(none.vault).forgejoStatus("u1", { check: false }),
    ),
    { baseUrl: INSTANCE, configured: false },
  );
});

test("a locked vault is vault_locked", async () => {
  const { vault } = stubVault({ ok: false, locked: true });
  assert.equal(
    await refusal(operations(vault).forgejoStatus("u1", { check: false })),
    "vault_locked",
  );
});

test("clear removes the record", async () => {
  const { stub, vault } = stubVault(stored());
  await operations(vault).clearForgejoToken("u1");
  assert.deepEqual(stub.calls, ["clear forgejo u1"]);
  assert.equal(fake.seen.length, 0);
});

test("without an instance every operation refuses before any vault call", async () => {
  const { stub, vault } = stubVault(stored());
  const ops = operations(vault, null);
  for (const run of [
    () => ops.forgejoStatus("u1", { check: true }),
    () => ops.setForgejoToken("u1", FORGEJO_FAKE_TOKEN),
    () => ops.clearForgejoToken("u1"),
  ])
    assert.equal(await refusal(run()), "integration_not_configured");
  assert.deepEqual(stub.calls, []);
  assert.equal(fake.seen.length, 0);
});

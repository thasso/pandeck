import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, test, vi } from "vitest";
import {
  CODER_CANARY,
  CODER_ORIGIN,
  CODER_OTHER,
  CODER_OWNER,
  CODER_TOKEN,
  coderReply,
  startCoderFake,
} from "../test/coderFake.ts";
import { createUserOperations } from "./userOperations.ts";
import type { IntegrationWrite } from "./vaultPort.ts";

let fake: Awaited<ReturnType<typeof startCoderFake>>;
beforeAll(async () => {
  fake = await startCoderFake();
});
afterEach(() => fake.reset());
afterAll(() => fake.close());

const NOW = 1_900_000_000_000;

function fixture(deploymentUrl: string | null = CODER_ORIGIN) {
  const stored = new Map<string, string>();
  const calls: string[] = [];
  const lines: string[] = [];
  let putAnswer: IntegrationWrite = { ok: true };
  const operations = createUserOperations({
    vault: {
      login: () => undefined,
      newTokenFile: () => "",
      discardCredential: () => {},
      integrationPut: async (id, name, credential) => {
        calls.push(`put ${name} ${id}`);
        if (putAnswer.ok) stored.set(id, credential);
        return putAnswer;
      },
      integrationGet: async (id, name) => {
        calls.push(`get ${name} ${id}`);
        const credential = stored.get(id);
        return credential === undefined
          ? { ok: false, absent: true }
          : { ok: true, credential };
      },
      integrationClear: async (id, name) => {
        calls.push(`clear ${name} ${id}`);
        stored.delete(id);
        return { ok: true };
      },
      integrationConnect: () => {
        throw new Error("not an OAuth record");
      },
    },
    atlassianSignIn: false,
    githubPersonalTokens: false,
    slackUserTokens: false,
    integrations: () => undefined,
    checkSignal: () => AbortSignal.timeout(5_000),
    coderDeploymentUrl: deploymentUrl ?? undefined,
    coderEndpoint: fake.endpoint,
    now: () => NOW,
    registry: {
      clients: () => [],
      createCode: vi.fn(),
      revoke: vi.fn(),
      setMcpToken: vi.fn(),
      clearMcpToken: vi.fn(),
      enrollmentRequest: vi.fn(),
      decide: vi.fn(),
      user: vi.fn(),
    },
    clientRevoked: vi.fn(),
    profiles: { get: vi.fn() },
    ownerOf: vi.fn(),
    accountsOf: () => [],
    needsLogin: () => [],
    putAccount: vi.fn(),
    removeAccount: vi.fn(),
    compat: { invalidate: vi.fn(), generation: vi.fn(), setIf: vi.fn() },
    send: vi.fn(),
    log: (line) => lines.push(line),
  });
  return {
    operations,
    calls,
    lines,
    stored,
    refusePut(answer: IntegrationWrite) {
      putAnswer = answer;
    },
  };
}

test("set proves Coder identity, saves a record for that gateway user, and status and clear hide all credential fields", async () => {
  const { operations, calls, stored, lines } = fixture();
  const set = await operations.setCoderToken("signed-in-user", CODER_TOKEN);
  assert.deepEqual(set, { configured: true, username: "fixture-owner" });
  assert.deepEqual(JSON.parse(stored.get("signed-in-user") ?? "null"), {
    kind: "coder-token",
    v: 1,
    deploymentUrl: CODER_ORIGIN,
    coderUserId: CODER_OWNER,
    username: "fixture-owner",
    token: CODER_TOKEN,
    addedAt: NOW,
  });
  const noToken = await operations.coderStatus("second-user", { check: true });
  assert.deepEqual(noToken, { configured: false });
  const status = await operations.coderStatus("signed-in-user", {
    check: false,
  });
  assert.deepEqual(status, set);
  assert.equal(fake.seen.length, 1, "status does not send anything to Coder");
  assert.deepEqual(
    await operations.coderStatus("signed-in-user", { check: true }),
    status,
  );
  assert.equal(fake.seen.length, 2);
  await operations.clearCoderToken("signed-in-user");
  assert.deepEqual(
    await operations.coderStatus("signed-in-user", { check: false }),
    noToken,
  );
  assert.deepEqual(calls, [
    "put coder signed-in-user",
    "get coder second-user",
    "get coder signed-in-user",
    "get coder signed-in-user",
    "clear coder signed-in-user",
    "get coder signed-in-user",
  ]);
  const visible = JSON.stringify({ set, status, noToken, lines });
  for (const secret of [
    CODER_TOKEN,
    CODER_CANARY,
    CODER_ORIGIN,
    CODER_OWNER,
    String(NOW),
  ])
    assert.ok(!visible.includes(secret));
});

test("bad, forbidden and rejected tokens save nothing; a plain vault's refusal is preserved", async () => {
  const { operations, calls, refusePut, stored } = fixture();
  await assert.rejects(operations.setCoderToken("user", "valid\n"), {
    code: "integration_invalid",
  });
  assert.deepEqual(fake.seen, []);
  await assert.rejects(
    operations.setCoderToken("user", "rejected-fixture-token"),
    { code: "integration_rejected" },
  );
  fake.respond(coderReply(403, { message: CODER_CANARY }));
  await assert.rejects(operations.setCoderToken("user", CODER_TOKEN), {
    code: "coder_forbidden",
  });
  assert.deepEqual(calls, []);
  fake.reset();
  refusePut({ ok: false, unsealed: true });
  await assert.rejects(operations.setCoderToken("user", CODER_TOKEN), {
    code: "vault_unsealed",
  });
  assert.equal(stored.size, 0);
});

test("check fails closed on identity or deployment mismatch without rebinding the record", async () => {
  const { operations, stored } = fixture();
  await operations.setCoderToken("user", CODER_TOKEN);
  const previous = stored.get("user")!;
  fake.respond(
    coderReply(200, { id: CODER_OTHER, username: "second-coder-user" }),
  );
  assert.deepEqual(await operations.coderStatus("user", { check: true }), {
    configured: true,
    problem: "reconnect",
  });
  assert.equal(stored.get("user"), previous);
  stored.set(
    "user",
    previous.replace(CODER_ORIGIN, "https://different.example.test"),
  );
  assert.deepEqual(await operations.coderStatus("user", { check: true }), {
    configured: true,
    problem: "reconnect",
  });
  assert.equal(fake.seen.length, 2, "cross-deployment token was not sent");
  await operations.clearCoderToken("user");
  assert.equal(stored.has("user"), false);
});

test("check and clear cannot race a set for the same gateway user", async () => {
  const { operations } = fixture();
  const set = operations.setCoderToken("user", CODER_TOKEN);
  await Promise.all([
    assert.rejects(operations.clearCoderToken("user"), {
      code: "integration_busy",
    }),
    assert.rejects(operations.coderStatus("user", { check: true }), {
      code: "integration_busy",
    }),
  ]);
  await set;
  await operations.clearCoderToken("user");
  assert.deepEqual(await operations.coderStatus("user", { check: false }), {
    configured: false,
  });
});

test("without the workspace preset, no operation reaches the vault or network", async () => {
  const { operations, calls } = fixture(null);
  for (const result of [
    operations.coderStatus("user", { check: true }),
    operations.setCoderToken("user", CODER_TOKEN),
    operations.clearCoderToken("user"),
  ])
    await assert.rejects(result, { code: "coder_not_configured" });
  assert.deepEqual(calls, []);
  assert.deepEqual(fake.seen, []);
});

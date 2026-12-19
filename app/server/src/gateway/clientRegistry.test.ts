import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, test } from "vitest";
import {
  ClientRegistry,
  ClientRegistryLockedError,
  ENROLLMENT_CODE_TTL_MS,
  EnrollmentLimitError,
  clientListLine,
  mcpTokenMatches,
  newClientId,
} from "./clientRegistry.ts";

const directories: string[] = [];
const run = promisify(execFile);
const moduleUrl = new URL("./clientRegistry.ts", import.meta.url).href;
const cli = fileURLToPath(new URL("./adminMain.ts", import.meta.url));
const admin = (dir: string, ...args: string[]) =>
  run(process.execPath, ["--import", "tsx", cli, "--state-dir", dir, ...args]);

function stateDir() {
  const dir = mkdtempSync(join(tmpdir(), "client-registry-"));
  directories.push(dir);
  return dir;
}

function fixture() {
  const dir = stateDir();
  const registry = new ClientRegistry(dir);
  registry.addUser("u");
  return { dir, registry, path: join(dir, "clients.json") };
}
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

test("a first start without a registry file remains valid", () => {
  const dir = mkdtempSync(join(tmpdir(), "client-registry-new-"));
  directories.push(dir);
  const registry = new ClientRegistry(dir);
  assert.deepEqual(registry.clients(), []);
  assert.deepEqual(registry.clients(), []);
  assert.equal(existsSync(join(dir, "clients.json")), false);
  registry.addUser("u");
  assert.ok(registry.user("u"));
});

test("a previously observed registry must not become empty when its file disappears", () => {
  const { dir, registry, path } = fixture();
  const contents = readFileSync(path, "utf8");
  // The writer has seen its own successful creation even before another read.
  unlinkSync(path);
  assert.throws(() => registry.clients(), /registry.*missing/i);
  assert.throws(() => registry.addUser("other"), /registry.*missing/i);
  assert.equal(existsSync(path), false);
  writeFileSync(path, contents);
  const reader = new ClientRegistry(dir);
  assert.deepEqual(reader.clients(), []);
  unlinkSync(path);
  assert.throws(() => reader.clients(), /registry.*missing/i);
  writeFileSync(path, contents);
  assert.ok(reader.user("u"));
});

test.each(
  [
    ["user", "claim", "u", "--email", "u@example.test"],
    ["enroll-code", "--user", "u", "--label", "box"],
    ["clients", "revoke", "c0"],
    ["clients", "mcp-token", "c0"],
    ["clients", "mcp-token-revoke", "c0"],
  ].map((args) => [args.join(" "), args] as const),
)(
  "admin %s refuses a missing clients.json without writing",
  async (_command, args) => {
    const dir = stateDir();
    const path = join(dir, "clients.json");
    await assert.rejects(admin(dir, ...args), (err: unknown) => {
      const failure = err as { code: number; stdout: string; stderr: string };
      assert.deepEqual(readdirSync(dir), []);
      assert.equal(failure.code, 1);
      assert.equal(failure.stdout, "");
      assert.match(failure.stderr, /registry.*missing/i);
      assert.ok(failure.stderr.includes(path));
      return true;
    });
  },
  10_000,
);

test("admin user add creates the registry and enroll-code issues a code for that user", async () => {
  const dir = stateDir();
  const before = await admin(dir, "user", "list");
  assert.equal(before.stdout, "");
  assert.deepEqual(readdirSync(dir), []);

  const added = await admin(dir, "user", "add", "u", "--label", "User");
  assert.equal(added.stdout, "user u added\n");
  const registry = new ClientRegistry(dir);
  assert.deepEqual(registry.user("u"), { id: "u", label: "User" });
  await assert.rejects(
    admin(dir, "enroll-code", "--user", "missing", "--label", "box"),
    /No user missing/,
  );
  const { stdout } = await admin(
    dir,
    "enroll-code",
    "--user",
    "u",
    "--label",
    "box",
  );
  const code = stdout.trim();
  assert.match(code, /^[A-Za-z0-9_-]{24}$/);
  assert.ok(!readFileSync(join(dir, "clients.json"), "utf8").includes(code));
  redeemAs(registry, code, "c0");
  assert.equal(registry.active("c0", "fp-c0")?.label, "box");
}, 10_000);

test("admin revoke writes for a real revocation, never for a missing or already revoked client", async () => {
  const { dir, registry, path } = fixture();
  const snapshot = () => {
    const { ino, mtimeMs } = statSync(path);
    return { ino, mtimeMs, text: readFileSync(path, "utf8") };
  };
  seedActive(registry, "u", 2);
  const active = snapshot();
  assert.equal(
    (await admin(dir, "clients", "revoke", "unknown")).stdout,
    "no change\n",
  );
  assert.deepEqual(snapshot(), active);

  assert.equal(
    (await admin(dir, "clients", "revoke", "u-0")).stdout,
    "client u-0 revoked\n",
  );
  assert.equal(registry.active("u-0", "fp-u-0"), undefined);
  assert.ok(registry.active("u-1", "fp-u-1"));
  const revoked = snapshot();
  assert.notEqual(revoked.ino, active.ino);
  assert.equal(
    (await admin(dir, "clients", "revoke", "u-0")).stdout,
    "no change\n",
  );
  assert.deepEqual(snapshot(), revoked);
}, 10_000);

test("runtime mutations refuse and log the loss of a registry once per episode", () => {
  const dir = stateDir();
  const path = join(dir, "clients.json");
  const logs: string[] = [];
  const registry = new ClientRegistry(dir, Date.now, (line) => logs.push(line));
  const identity = {
    issuer: "https://issuer.example",
    subject: "s",
    email: "p@example.test",
  };
  const start = {
    publicKeyPem: "synthetic key",
    mcpTokenHash: "a".repeat(64),
    name: "box",
    kind: "devbox" as const,
    from: "10.0.0.1",
  };
  const neverIssue = () => assert.fail("must not enroll a client");
  registry.addUser("u");
  seedActive(registry, "u", 1);
  const code = registry.createCode("u", "box");
  const request = registry.startRequest(start);
  assert.ok(request.ok);
  const contents = readFileSync(path, "utf8");
  const mutations = {
    addUser: () => registry.addUser("other"),
    claimUser: () => registry.claimUser("u", identity.email, 60_000),
    signIn: () => registry.signIn(identity),
    createCode: () => registry.createCode("u", "box", LIMITS),
    redeem: () => registry.redeem(code, neverIssue),
    startRequest: () => registry.startRequest(start),
    decide: () => registry.decide(request.userCode, "u", true, LIMITS),
    approveAutomatically: () =>
      registry.approveAutomatically(
        request.requestId,
        {
          ...identity,
          tokenHash: "b".repeat(64),
          notAfter: Date.now() + 60_000,
        },
        LIMITS,
      ),
    collect: () => registry.collect(request.requestId, neverIssue),
    revoke: () => registry.revoke("u-0"),
    setMcpToken: () => registry.setMcpToken("u-0"),
    clearMcpToken: () => registry.clearMcpToken("u-0"),
    setAccountOwner: () => registry.setAccountOwner("account", "u"),
    removeAccount: () => registry.removeAccount("account"),
  };
  const missing = (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.match(err.message, /registry.*missing/i);
    assert.ok(err.message.includes(path));
    return true;
  };
  unlinkSync(path);
  for (const [name, mutate] of Object.entries(mutations)) {
    assert.throws(mutate, missing, name);
    assert.deepEqual(readdirSync(dir), [], name);
  }
  assert.deepEqual(logs, [`Gateway client registry file is missing: ${path}`]);

  writeFileSync(path, contents, { mode: 0o600 });
  assert.ok(registry.active("u-0", "fp-u-0"));
  unlinkSync(path);
  assert.throws(mutations.startRequest, missing);
  assert.deepEqual(logs, [logs[0], logs[0]]);
});

test("an admin preflight does not authorize a write if the locked reload finds the file missing", () => {
  const { dir, path } = fixture();
  const lock = `${path}.lock`;
  writeFileSync(lock, "2147483647\n");
  const adminRegistry = new ClientRegistry(dir, Date.now, undefined, () => {
    unlinkSync(path);
    unlinkSync(lock);
  });
  adminRegistry.requireExisting();
  assert.throws(() => adminRegistry.revoke("unknown"), /registry.*missing/i);
  assert.deepEqual(readdirSync(dir), []);
});

test("a first sign-in and a first approval request can each initialize the runtime registry", () => {
  const signInDir = stateDir();
  const users = new ClientRegistry(signInDir);
  const identity = {
    issuer: "https://issuer.example",
    subject: "s",
    email: "p@example.test",
  };
  const signedIn = users.signIn(identity);
  assert.equal(signedIn.outcome, "created");
  assert.deepEqual(new ClientRegistry(signInDir).user(signedIn.userId)?.oidc, {
    issuer: identity.issuer,
    subject: identity.subject,
  });

  const enrollDir = stateDir();
  const request = new ClientRegistry(enrollDir).startRequest({
    publicKeyPem: "synthetic key",
    mcpTokenHash: "a".repeat(64),
    name: "box",
    kind: "devbox",
    from: "10.0.0.1",
  });
  assert.ok(request.ok);
  assert.equal(
    new ClientRegistry(enrollDir).enrollmentRequest(request.userCode)?.name,
    "box",
  );
});

test("unknown and expired codes write nothing, not even a lock file", () => {
  const { dir, registry, path } = fixture();
  const expired = registry.createCode("u", "expired");
  const contents = readFileSync(path, "utf8");
  const before = statSync(path);
  // A read-only miss must work even while a writer holds the lock.
  writeFileSync(`${path}.lock`, "another writer");
  const register = () => {
    throw new Error("must not register");
  };
  assert.equal(registry.redeem("unknown", register), undefined);
  assert.equal(
    new ClientRegistry(dir, () => Date.now() + 16 * 60_000).redeem(
      expired,
      register,
    ),
    undefined,
  );
  assert.equal(readFileSync(path, "utf8"), contents);
  assert.equal(statSync(path).ino, before.ino);
  assert.equal(statSync(path).mtimeMs, before.mtimeMs);
  assert.equal(readFileSync(`${path}.lock`, "utf8"), "another writer");
});

test("separate processes preserve revocations and additions under concurrent writes", async () => {
  const { dir, registry } = fixture();
  for (let i = 0; i < 40; i++) {
    const code = registry.createCode("u", "seed");
    registry.redeem(code, () => ({
      id: `c${i}`,
      userId: "u",
      label: "seed",
      fingerprint: `fp${i}`,
      createdAt: 1,
    }));
  }
  const codes = Array.from({ length: 20 }, () =>
    registry.createCode("u", "new client"),
  );
  const redemption = run(process.execPath, [
    "--import",
    "tsx",
    "--input-type=module",
    "--eval",
    `import { ClientRegistry } from ${JSON.stringify(moduleUrl)};
     const r = new ClientRegistry(${JSON.stringify(dir)});
     for (const [i, code] of ${JSON.stringify(codes)}.entries()) {
       const client = r.redeem(code, () => ({ id: 'new' + i, userId: 'u', label: 'new', fingerprint: 'new' + i, createdAt: 1 }));
       if (!client) throw new Error('redemption lost');
     }`,
  ]);
  await Promise.all([
    redemption,
    ...[0, 1].map((worker) =>
      run(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { ClientRegistry } from ${JSON.stringify(moduleUrl)};
     const r = new ClientRegistry(${JSON.stringify(dir)});
     for (let i = ${worker}; i < 40; i += 2) {
       if (!r.revoke('c' + i)) throw new Error('revocation lost');
       r.addUser('u' + i);
       r.setAccountOwner('p' + i, 'u');
     }`,
      ]),
    ),
  ]);
  assert.equal(registry.clients().length, 60);
  assert.equal(
    registry.clients().filter((client) => client.revokedAt !== undefined)
      .length,
    40,
  );
  assert.equal(registry.accountsOf("u").length, 40);
  for (let i = 0; i < 40; i++) assert.ok(registry.user(`u${i}`));
}, 10_000);

test("admin mutations fail loudly on a stale lock and never report success", async () => {
  const { dir, registry, path } = fixture();
  const code = registry.createCode("u", "seed");
  registry.redeem(code, () => ({
    id: "c0",
    userId: "u",
    label: "seed",
    fingerprint: "fp0",
    createdAt: 1,
  }));
  const lock = `${path}.lock`;
  writeFileSync(lock, "2147483647\n");
  await Promise.all(
    [
      ["clients", "revoke", "c0"],
      ["user", "add", "other"],
      ["enroll-code", "--user", "u", "--label", "test"],
    ].map((args) =>
      assert.rejects(admin(dir, ...args), (err: unknown) => {
        const failure = err as Error & {
          code: number;
          stdout: string;
          stderr: string;
        };
        assert.equal(failure.code, 1);
        assert.equal(failure.stdout, "");
        assert.ok(failure.stderr.includes(lock));
        assert.match(
          failure.stderr,
          /Check that the writer PID.*no longer running before removing the lock/,
        );
        return true;
      }),
    ),
  );
  assert.ok(registry.active("c0", "fp0"));
}, 10_000);

test("a new client id never starts with '-', even when its random part does", () => {
  // 0xf8 opens with the six bits 111110, base64url's '-'.
  const random = (size: number) => Buffer.alloc(size, 0xf8);
  assert.ok(random(12).toString("base64url").startsWith("-"));
  const id = newClientId(random);
  assert.equal(id, `c_${random(12).toString("base64url")}`);
  assert.match(id, /^c_[A-Za-z0-9_-]{16}$/);
  assert.match(newClientId(), /^c_[A-Za-z0-9_-]{16}$/);
});

test("the admin CLI takes an earlier client id starting with '-' after '--'", async () => {
  const { dir, registry } = fixture();
  const id = "-3xYlegacyId0000";
  registry.redeem(registry.createCode("u", "old"), () => ({
    id,
    userId: "u",
    label: "old",
    fingerprint: "fp0",
    createdAt: 1,
  }));
  await assert.rejects(admin(dir, "clients", "revoke", id), (err: unknown) => {
    assert.match((err as { stderr: string }).stderr, /after '--'/);
    return true;
  });
  assert.ok(registry.active(id, "fp0"));

  const minted = await admin(dir, "clients", "mcp-token", "--", id);
  assert.match(minted.stdout, /^pgmcp_/);
  assert.equal(
    mcpTokenMatches(registry.active(id, "fp0")!, minted.stdout.trim()),
    true,
  );
  assert.equal(
    (await admin(dir, "clients", "mcp-token-revoke", "--", id)).stdout,
    `client ${id} MCP token revoked\n`,
  );
  assert.equal(
    (await admin(dir, "clients", "revoke", "--", id)).stdout,
    `client ${id} revoked\n`,
  );
  assert.equal(registry.active(id, "fp0"), undefined);
}, 10_000);

test("failed writes release their lock and corrupt data is not overwritten", () => {
  const { registry, path } = fixture();
  writeFileSync(path, "broken JSON");
  assert.throws(() => registry.addUser("other"), /Failed to read/);
  assert.equal(readFileSync(path, "utf8"), "broken JSON");
  writeFileSync(
    path,
    JSON.stringify({ v: 1, users: [], clients: [], codes: [], accounts: [] }),
  );
  registry.addUser("repaired");
  assert.ok(registry.user("repaired"));
});

test("an MCP token is minted once, kept only as its hash, replaced, cleared and refused for a revoked client", () => {
  const { registry, path } = fixture();
  const client = registry.redeem(
    registry.createCode("u", "box"),
    (pending) => ({
      id: "c1",
      userId: pending.userId,
      label: pending.label,
      fingerprint: "fp",
      createdAt: 1,
    }),
  )!;
  assert.equal(clientListLine(client), "c1\tuser=u\tactive\tmcp=no\tbox");
  const token = registry.setMcpToken("c1");
  assert.match(token, /^pgmcp_[A-Za-z0-9_-]{43}$/);
  assert.ok(!readFileSync(path, "utf8").includes(token));
  const stored = registry.clients()[0]!;
  assert.match(stored.mcpTokenHash!, /^[0-9a-f]{64}$/);
  assert.equal(mcpTokenMatches(stored, token), true);
  assert.equal(mcpTokenMatches(stored, `${token}x`), false);
  assert.equal(clientListLine(stored), "c1\tuser=u\tactive\tmcp=yes\tbox");

  const next = registry.setMcpToken("c1");
  assert.equal(mcpTokenMatches(registry.clients()[0]!, token), false);
  assert.equal(mcpTokenMatches(registry.clients()[0]!, next), true);
  // A stored hash that is not 64 hex characters counts as none.
  assert.equal(
    mcpTokenMatches({ ...stored, mcpTokenHash: "zz" }, token),
    false,
  );

  assert.equal(registry.clearMcpToken("c1"), true);
  assert.equal(registry.clearMcpToken("c1"), false);
  assert.equal(registry.clients()[0]!.mcpTokenHash, undefined);
  assert.throws(() => registry.setMcpToken("nope"), /No active client nope/);
  registry.revoke("c1");
  assert.throws(() => registry.setMcpToken("c1"), /No active client c1/);
});

test("a v1 file without identities or claims loads, and new fields round-trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "client-registry-v1-"));
  directories.push(dir);
  const path = join(dir, "clients.json");
  writeFileSync(
    path,
    JSON.stringify({
      v: 1,
      users: [{ id: "thasso", label: "Thasso" }],
      clients: [],
      codes: [],
      accounts: [],
    }),
    { mode: 0o600 },
  );
  const registry = new ClientRegistry(dir);
  assert.deepEqual(registry.users(), [{ id: "thasso", label: "Thasso" }]);
  registry.claimUser("thasso", "Person@Example.org", 60_000);
  assert.deepEqual(
    registry.signIn({
      issuer: "https://issuer.example",
      subject: "s1",
      email: "person@example.org",
    }),
    { userId: "thasso", outcome: "bound" },
  );
  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(stored.v, 1);
  assert.deepEqual(stored.claims, []);
  assert.deepEqual(stored.users, [
    {
      id: "thasso",
      label: "Thasso",
      oidc: { issuer: "https://issuer.example", subject: "s1" },
      email: "person@example.org",
    },
  ]);
  assert.deepEqual(new ClientRegistry(dir).user("thasso"), stored.users[0]);
});

test("claims expire and are pruned on the next write", () => {
  let clock = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), "client-registry-claims-"));
  directories.push(dir);
  const registry = new ClientRegistry(dir, () => clock);
  registry.addUser("a");
  registry.addUser("b");
  registry.claimUser("a", "a@example.org", 60_000);
  registry.claimUser("b", "b@example.org", 120_000);
  const claims = () =>
    JSON.parse(readFileSync(join(dir, "clients.json"), "utf8")).claims;
  assert.equal(claims().length, 2);
  clock += 90_000;
  registry.addUser("c");
  assert.deepEqual(
    claims().map((c: { userId: string }) => c.userId),
    ["b"],
  );
  // The expired one binds nothing: a new user instead.
  const answer = registry.signIn({
    issuer: "https://issuer.example",
    subject: "s",
    email: "a@example.org",
  });
  assert.equal(answer.outcome, "created");
  assert.match(answer.userId, /^u_[A-Za-z0-9_-]{16}$/);
  assert.throws(
    () => registry.claimUser("nobody", "x@example.org", 1),
    /No user/,
  );
  assert.throws(() => registry.claimUser("b", "not-an-email", 1), /email/);
});

test("signIn writes under the registry lock, and only when something changed", () => {
  const { registry, path } = fixture();
  const identity = {
    issuer: "https://issuer.example",
    subject: "s1",
    email: "p@example.org",
  };
  writeFileSync(`${path}.lock`, "2147483647\n");
  assert.throws(() => registry.signIn(identity), ClientRegistryLockedError);
  assert.equal(registry.users().length, 1);
  unlinkSync(`${path}.lock`);
  const created = registry.signIn(identity);
  assert.equal(created.outcome, "created");
  const before = statSync(path).mtimeMs;
  const written = readFileSync(path, "utf8");
  assert.deepEqual(registry.signIn(identity), {
    userId: created.userId,
    outcome: "existing",
  });
  assert.equal(readFileSync(path, "utf8"), written);
  assert.equal(statSync(path).mtimeMs, before);
});

// --- enrollment limits (Task-1405 T1) --------------------------------------

const LIMITS = { maxPendingCodes: 4, maxClients: 16 };

/** A registry over its own file, on a clock the test moves. */
function limitFixture() {
  const { dir, path } = fixture();
  let clock = Date.now();
  const registry = new ClientRegistry(dir, () => clock);
  registry.addUser("v");
  return {
    dir,
    path,
    registry,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

/** Enrolls `count` active clients for `userId`, through unbounded codes. */
function seedActive(
  registry: ClientRegistry,
  userId: string,
  count: number,
  prefix = userId,
): void {
  for (let i = 0; i < count; i++)
    redeemAs(registry, registry.createCode(userId, "seed"), `${prefix}-${i}`);
}

function redeemAs(registry: ClientRegistry, code: string, id: string): void {
  const client = registry.redeem(code, (pending) => ({
    id,
    userId: pending.userId,
    label: pending.label,
    fingerprint: `fp-${id}`,
    createdAt: 1,
  }));
  assert.ok(client, `redeem ${id}`);
}

const pendingOf = (path: string, userId: string, now = Date.now()): number =>
  (
    JSON.parse(readFileSync(path, "utf8")) as {
      codes: { userId: string; expiresAt: number }[];
    }
  ).codes.filter((code) => code.userId === userId && code.expiresAt > now)
    .length;

test("T1 page limits: at most 4 unexpired codes; a refusal writes nothing", () => {
  const { registry, path } = limitFixture();
  for (let i = 0; i < 4; i++) registry.createCode("u", `c${i}`, LIMITS);
  const before = readFileSync(path, "utf8");
  assert.throws(
    () => registry.createCode("u", "fifth", LIMITS),
    EnrollmentLimitError,
  );
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(existsSync(`${path}.lock`), false);
});

test("T1 page limits: pending codes reserve client places up to 16", () => {
  const { registry } = limitFixture();
  seedActive(registry, "u", 13);
  const codes = [0, 1, 2].map((i) => registry.createCode("u", `n${i}`, LIMITS));
  assert.throws(
    () => registry.createCode("u", "over", LIMITS),
    EnrollmentLimitError,
  );
  codes.forEach((code, i) => redeemAs(registry, code, `n${i}`));
  const active = registry
    .clients()
    .filter((c) => c.userId === "u" && c.revokedAt === undefined);
  assert.equal(active.length, 16);
  assert.throws(
    () => registry.createCode("u", "over", LIMITS),
    EnrollmentLimitError,
  );
});

test("T1 page limits: at 15 active clients one code, then redeemed to 16", () => {
  const { registry } = limitFixture();
  seedActive(registry, "u", 15);
  const code = registry.createCode("u", "last", LIMITS);
  assert.throws(
    () => registry.createCode("u", "over", LIMITS),
    EnrollmentLimitError,
  );
  redeemAs(registry, code, "last");
  assert.equal(
    registry.clients().filter((c) => c.revokedAt === undefined).length,
    16,
  );
});

test("T1 page limits: expired codes, revoked clients and other users do not count", () => {
  const { registry, advance } = limitFixture();
  for (let i = 0; i < 4; i++) registry.createCode("u", `c${i}`, LIMITS);
  advance(ENROLLMENT_CODE_TTL_MS + 1);
  for (let i = 0; i < 4; i++) registry.createCode("u", `d${i}`, LIMITS);

  const other = limitFixture();
  seedActive(other.registry, "u", 16);
  other.registry.revoke("u-0");
  other.registry.revoke("u-1");
  // v's clients and codes are v's own.
  seedActive(other.registry, "v", 16);
  for (let i = 0; i < 4; i++) other.registry.createCode("v", `v${i}`);
  other.registry.createCode("u", "one", LIMITS);
  other.registry.createCode("u", "two", LIMITS);
  assert.throws(
    () => other.registry.createCode("u", "three", LIMITS),
    EnrollmentLimitError,
  );
});

test("T1 without limits, as the admin CLI issues, codes are unbounded", () => {
  const { registry } = limitFixture();
  seedActive(registry, "u", 16);
  for (let i = 0; i < 20; i++) registry.createCode("u", `cli${i}`);
});

test("T1 page limits hold across competing processes: the count is taken under the lock", async () => {
  const { dir, registry, path } = limitFixture();
  seedActive(registry, "u", 13);
  const outcomes = await Promise.all(
    [0, 1, 2, 3].map(async () => {
      const { stdout } = await run(process.execPath, [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { ClientRegistry, EnrollmentLimitError } from ${JSON.stringify(moduleUrl)};
     const r = new ClientRegistry(${JSON.stringify(dir)});
     let made = 0, refused = 0;
     for (let i = 0; i < 3; i++) {
       try { r.createCode('u', 'race', ${JSON.stringify(LIMITS)}); made++; }
       catch (err) { if (!(err instanceof EnrollmentLimitError)) throw err; refused++; }
     }
     console.log(JSON.stringify({ made, refused }));`,
      ]);
      return JSON.parse(stdout) as { made: number; refused: number };
    }),
  );
  assert.equal(
    outcomes.reduce((sum, outcome) => sum + outcome.made, 0),
    3,
  );
  assert.equal(
    outcomes.reduce((sum, outcome) => sum + outcome.refused, 0),
    9,
  );
  assert.equal(pendingOf(path, "u"), 3);
}, 20_000);

test("Task-1645: an account's Enterprise and Priority stay with its owner, normalized, and go with the account", () => {
  const { path, registry } = fixture();
  registry.addUser("v");
  const stored = () =>
    (
      JSON.parse(readFileSync(path, "utf8")) as {
        accounts: Record<string, unknown>[];
      }
    ).accounts;
  registry.setAccountOwner("a", "u");
  registry.setAccountOwner("b", "u", { enterprise: true, priority: 5 });
  registry.setAccountOwner("c", "u", { enterprise: false, priority: 0 });
  // Defaults are not stored.
  assert.deepEqual(stored(), [
    { profileId: "a", userId: "u" },
    { profileId: "b", userId: "u", enterprise: true, priority: 5 },
    { profileId: "c", userId: "u" },
  ]);
  assert.deepEqual(
    [...registry.accountRoutingOf("u")],
    [
      ["a", { enterprise: false, priority: 0 }],
      ["b", { enterprise: true, priority: 5 }],
      ["c", { enterprise: false, priority: 0 }],
    ],
  );
  assert.deepEqual([...registry.accountRoutingOf("v")], []);

  // The same owner keeps them, and a partial patch changes only its fields;
  // the touched entry moves to the end, as before.
  registry.setAccountOwner("b", "u");
  registry.setAccountOwner("b", "u", { priority: -2 });
  assert.deepEqual(registry.accountsOf("u"), ["a", "c", "b"]);
  assert.deepEqual(registry.accountRoutingOf("u").get("b"), {
    enterprise: true,
    priority: -2,
  });
  registry.setAccountOwner("b", "u", { enterprise: false });
  assert.deepEqual(stored().at(-1), {
    profileId: "b",
    userId: "u",
    priority: -2,
  });

  // Another owner starts at the defaults.
  registry.setAccountOwner("b", "u", { enterprise: true });
  registry.setAccountOwner("b", "v");
  assert.deepEqual(stored().at(-1), { profileId: "b", userId: "v" });
  assert.deepEqual(registry.accountRoutingOf("v").get("b"), {
    enterprise: false,
    priority: 0,
  });
  assert.equal(registry.accountRoutingOf("u").has("b"), false);

  // Removal takes them along; the same id published again starts fresh.
  registry.setAccountOwner("a", "u", { enterprise: true, priority: 3 });
  registry.removeAccount("a");
  assert.equal(registry.ownerOf("a"), undefined);
  assert.equal(
    stored().some((account) => account.profileId === "a"),
    false,
  );
  registry.setAccountOwner("a", "u");
  assert.deepEqual(registry.accountRoutingOf("u").get("a"), {
    enterprise: false,
    priority: 0,
  });
});

test("Task-1645: a file without routing values, or with malformed ones, reads as the defaults, never as Enterprise", () => {
  const { path, registry } = fixture();
  registry.setAccountOwner("a", "u");
  const file = JSON.parse(readFileSync(path, "utf8")) as {
    accounts: Record<string, unknown>[];
  };
  file.accounts = [
    { profileId: "old", userId: "u" },
    { profileId: "text", userId: "u", enterprise: "true", priority: "9" },
    { profileId: "one", userId: "u", enterprise: 1, priority: 1.5 },
    { profileId: "huge", userId: "u", enterprise: null, priority: 2 ** 53 },
    { profileId: "ok", userId: "u", enterprise: true, priority: -4 },
  ];
  writeFileSync(path, JSON.stringify(file));
  assert.deepEqual(
    [...registry.accountRoutingOf("u")],
    [
      ["old", { enterprise: false, priority: 0 }],
      ["text", { enterprise: false, priority: 0 }],
      ["one", { enterprise: false, priority: 0 }],
      ["huge", { enterprise: false, priority: 0 }],
      ["ok", { enterprise: true, priority: -4 }],
    ],
  );
  // A write for the same owner stores the normalized values.
  registry.setAccountOwner("one", "u");
  const after = JSON.parse(readFileSync(path, "utf8")) as {
    accounts: Record<string, unknown>[];
  };
  assert.deepEqual(after.accounts.at(-1), { profileId: "one", userId: "u" });
});

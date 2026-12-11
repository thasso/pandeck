/**
 * The Google user operations behind "Connect Google" (Task-1573): the status
 * maps every vault get outcome and keeps only the account's email and
 * granted scope from the access view; a connect maps every vault outcome to
 * a fixed code, one at a time with clear, and binds the record to the
 * registry user's Google subject: read from the registry, only for a user
 * signed in with Google, and never taken from the request (AC6, edge half).
 * Over a stub vault and registry; every value is fake.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "vitest";
import { createCompatUpstream } from "./compatUpstream.ts";
import type { GatewayUser } from "./clientRegistry.ts";
import {
  createUserOperations,
  UserOperationRefusal,
  type UserOperations,
} from "./userOperations.ts";
import type {
  IntegrationConnect,
  IntegrationRecord,
  IntegrationWrite,
  VaultPort,
} from "./vaultPort.ts";

const CONNECT = {
  code: ["FAKE", "T1573", "CODE"].join("-"),
  redirectUri: "https://gateway.test/auth/google/callback",
};
/** A fake access token the view carries; must never leave the operation. */
const VIEW_SENTINEL = ["fake", "t1573", "view", "sentinel"].join("-");
const EMAIL = "fake.user@example.test";
const SCOPE =
  "openid email https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/calendar.readonly";
const GOOGLE_ISSUER = "https://accounts.google.com";
const GOOGLE_SUB = "FAKE-T1573-SUB-1";

const view = (fields: Record<string, unknown>): string =>
  JSON.stringify({
    kind: "google-oauth",
    subject: GOOGLE_SUB,
    email: EMAIL,
    scope: SCOPE,
    accessToken: VIEW_SENTINEL,
    expiresAt: 1_900_000_000_000,
    ...fields,
  });

type UserOpsVault = Pick<
  VaultPort,
  | "login"
  | "newTokenFile"
  | "discardCredential"
  | "integrationPut"
  | "integrationGet"
  | "integrationClear"
  | "integrationConnect"
>;

/** A vault answering as told; a connect can be held. */
function stubVault() {
  const calls: string[] = [];
  const requests: unknown[] = [];
  const releases: (() => void)[] = [];
  const stub = {
    calls,
    requests,
    releases,
    getAnswer: { ok: false, absent: true } as IntegrationRecord,
    connectAnswer: {
      ok: true,
      email: EMAIL,
      scope: SCOPE,
    } as IntegrationConnect<"google">,
    clearAnswer: { ok: true } as IntegrationWrite,
    held: false,
  };
  const vault: UserOpsVault = {
    login: () => undefined,
    newTokenFile: () => "",
    discardCredential: () => {},
    integrationPut: () => Promise.resolve({ ok: true }),
    integrationGet: (userId, integration, options) => {
      calls.push(`get ${integration} ${userId}`);
      requests.push(options);
      return Promise.resolve(stub.getAnswer);
    },
    integrationClear: (userId, integration) => {
      calls.push(`clear ${integration} ${userId}`);
      return Promise.resolve(stub.clearAnswer);
    },
    integrationConnect: async (userId, integration, request) => {
      calls.push(`connect ${integration} ${userId}`);
      requests.push(request);
      if (stub.held)
        await new Promise<void>((resolve) => releases.push(resolve));
      return stub.connectAnswer as never;
    },
  };
  return { stub, vault };
}

const open: UserOperations[] = [];
const lines: string[] = [];

/** The registry's users by id; `user` may be told to throw. */
function stubUsers() {
  const users = new Map<string, GatewayUser>();
  const reads: string[] = [];
  return {
    users,
    reads,
    failing: false,
    user(id: string): GatewayUser | undefined {
      reads.push(id);
      if (this.failing) throw new Error("registry unavailable");
      return users.get(id);
    },
  };
}

function operations(vault: UserOpsVault, users = stubUsers()): UserOperations {
  const ops = createUserOperations({
    vault,
    compat: createCompatUpstream(),
    atlassianSignIn: false,
    githubPersonalTokens: false,
    slackUserTokens: false,
    // Google's operations need no edge tools.
    integrations: () => undefined,
    checkSignal: () => new AbortController().signal,
    registry: {
      clients: () => [],
      createCode: () => "",
      revoke: () => {},
      setMcpToken: () => {},
      clearMcpToken: () => {},
      enrollmentRequest: () => undefined,
      decide: () => undefined,
      user: (id: string) => users.user(id),
    } as never,
    clientRevoked: () => {},
    profiles: { get: () => undefined },
    ownerOf: () => undefined,
    accountsOf: () => [],
    needsLogin: () => [],
    putAccount: () => {},
    removeAccount: () => {},
    send: () => {},
    log: (line) => lines.push(line),
  });
  open.push(ops);
  return ops;
}

const refused =
  (code: string) =>
  (err: unknown): boolean =>
    err instanceof UserOperationRefusal && err.code === code;

/** Lets held calls reach the stub. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  while (open.length) open.pop()!.close();
  // No operation here logs, and none could log a token or an email.
  assert.deepEqual(lines, []);
  lines.length = 0;
});

test("googleStatus maps every get outcome and keeps only the email and scope", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault);

  assert.deepEqual(await ops.googleStatus("u1"), { connected: false });
  assert.deepEqual(stub.calls, ["get google u1"]);
  // A plain get: no check, no other option.
  assert.deepEqual(stub.requests, [{}]);

  const cases: [IntegrationRecord, unknown][] = [
    [
      { ok: false, rejected: true },
      { connected: false, problem: "rejected" },
    ],
    [
      { ok: false, locked: true },
      { connected: false, problem: "vault_locked" },
    ],
    [
      { ok: false, unavailable: true },
      { connected: false, problem: "vault_unavailable" },
    ],
    [
      { ok: true, credential: view({ kind: "github-oauth" }) },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: "not json" },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: JSON.stringify([view({})]) },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: "null" },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: view({ email: "no-at-sign" }) },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: view({ email: "fake\u0007@example.test" }) },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: view({ email: 7 }) },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: view({ scope: "x".repeat(2049) }) },
      { connected: false, problem: "invalid" },
    ],
    [
      { ok: true, credential: view({ scope: ["openid"] }) },
      { connected: false, problem: "invalid" },
    ],
  ];
  for (const [answer, expected] of cases) {
    stub.getAnswer = answer;
    assert.deepEqual(
      await ops.googleStatus("u1"),
      expected,
      JSON.stringify(answer),
    );
  }

  stub.getAnswer = { ok: true, credential: view({}) };
  const status = await ops.googleStatus("u1");
  assert.deepEqual(status, { connected: true, email: EMAIL, scope: SCOPE });
  assert.deepEqual(Object.keys(status).sort(), ["connected", "email", "scope"]);
  assert.ok(!JSON.stringify(status).includes(VIEW_SENTINEL));
  assert.ok(!JSON.stringify(status).includes(GOOGLE_SUB));
});

test("connectGoogle binds the record to the registry user's Google subject, and only for Google's issuer", async () => {
  const { stub, vault } = stubVault();
  const users = stubUsers();
  users.users.set("u1", {
    id: "u1",
    label: "One",
    oidc: { issuer: GOOGLE_ISSUER, subject: GOOGLE_SUB },
    email: EMAIL,
  });
  users.users.set("u2", {
    id: "u2",
    label: "Two",
    oidc: { issuer: "https://idp.example.test", subject: GOOGLE_SUB },
  });
  users.users.set("u3", { id: "u3", label: "Three" });
  const ops = operations(vault, users);

  assert.deepEqual(await ops.connectGoogle("u1", CONNECT), {
    connected: true,
    email: EMAIL,
    scope: SCOPE,
  });
  // A user signed in with Google: its subject goes with the code.
  assert.deepEqual(stub.requests.at(-1), { ...CONNECT, subject: GOOGLE_SUB });
  assert.deepEqual(users.reads, ["u1"]);

  // Another issuer's subject is not a Google account: none is sent, even
  // when it happens to look like one.
  await ops.connectGoogle("u2", CONNECT);
  assert.deepEqual(stub.requests.at(-1), CONNECT);
  // A user without an OIDC identity, and an unknown user: none either.
  await ops.connectGoogle("u3", CONNECT);
  assert.deepEqual(stub.requests.at(-1), CONNECT);
  await ops.connectGoogle("u9", CONNECT);
  assert.deepEqual(stub.requests.at(-1), CONNECT);
  assert.deepEqual(stub.calls, [
    "connect google u1",
    "connect google u2",
    "connect google u3",
    "connect google u9",
  ]);
});

test("a request cannot supply the subject: a smuggled one is dropped, the registry's wins", async () => {
  const { stub, vault } = stubVault();
  const users = stubUsers();
  users.users.set("u1", {
    id: "u1",
    label: "One",
    oidc: { issuer: GOOGLE_ISSUER, subject: GOOGLE_SUB },
  });
  users.users.set("u2", { id: "u2", label: "Two" });
  const ops = operations(vault, users);
  const smuggled = { ...CONNECT, subject: "FAKE-T1573-OTHER-SUB" };

  await ops.connectGoogle("u1", smuggled);
  assert.deepEqual(stub.requests.at(-1), { ...CONNECT, subject: GOOGLE_SUB });
  // Without a Google identity the smuggled subject is not sent either, so
  // a page could never make the vault check an account of its choosing.
  await ops.connectGoogle("u2", smuggled);
  assert.deepEqual(stub.requests.at(-1), CONNECT);
});

test("a registry that cannot be read refuses the connect before the vault sees a code", async () => {
  const { stub, vault } = stubVault();
  const users = stubUsers();
  users.failing = true;
  const ops = operations(vault, users);
  await assert.rejects(ops.connectGoogle("u1", CONNECT), /registry/);
  assert.deepEqual(stub.calls, []);
  // The slot was freed.
  users.failing = false;
  await ops.connectGoogle("u1", CONNECT);
  assert.deepEqual(stub.calls, ["connect google u1"]);
});

test("connectGoogle maps every failure to a fixed code", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault);
  const failures: [IntegrationConnect<"google">, string][] = [
    [{ ok: false, rejected: true }, "integration_rejected"],
    [{ ok: false, unreachable: true }, "integration_unreachable"],
    [{ ok: false, account: "mismatch" }, "integration_account_mismatch"],
    [{ ok: false, notConfigured: true }, "integration_not_configured"],
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
  ];
  for (const [answer, code] of failures) {
    stub.connectAnswer = answer;
    await assert.rejects(ops.connectGoogle("u1", CONNECT), refused(code));
  }
});

test("clearGoogle deletes the record and maps a failed write", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault);
  await ops.clearGoogle("u1");
  assert.deepEqual(stub.calls, ["clear google u1"]);
  stub.clearAnswer = { ok: false, locked: true };
  await assert.rejects(ops.clearGoogle("u1"), refused("vault_locked"));
  stub.clearAnswer = { ok: false, unavailable: true };
  await assert.rejects(ops.clearGoogle("u1"), refused("vault_unavailable"));
});

test("a second Google connect or clear during a connect is refused busy; another user and GitHub are not", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault);
  stub.held = true;
  const first = ops.connectGoogle("u1", CONNECT);
  await settle();
  await assert.rejects(
    ops.connectGoogle("u1", CONNECT),
    refused("integration_busy"),
  );
  await assert.rejects(ops.clearGoogle("u1"), refused("integration_busy"));
  stub.held = false;
  // Another user's slot, and the user's GitHub record, are their own.
  await ops.clearGoogle("u2");
  await ops.clearGithub("u1");
  stub.releases.shift()!();
  await first;
  await ops.clearGoogle("u1");
  assert.deepEqual(stub.calls, [
    "connect google u1",
    "clear google u2",
    "clear github u1",
    "clear google u1",
  ]);
});

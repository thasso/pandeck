/**
 * The user's GitHub personal access token on the edge (Task-1566, plan v03
 * §1-§2, V2): the switch refuses everything with no vault or GitHub call;
 * the shape check runs before the network; `GET /user` names the owner; the
 * identity proof rule (PD7) decides a set by every outcome of the
 * connection's read, and the status by every later change of either record;
 * a check, set or clear runs one at a time with the user's GitHub writes.
 *
 * Over a stub vault and a loopback `api.github.com` (a CA-issued certificate
 * for the real name). Every token is fake and built at run time from parts,
 * so no file holds a literal with a real prefix; none ever appears in an
 * answer, a refusal or a log line.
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
import { createCompatUpstream } from "./compatUpstream.ts";
import type { TokenEndpoint } from "./claudeRenewal.ts";
import {
  decodeGithubPatRecord,
  encodeGithubPatRecord,
  githubPatKind,
} from "./githubPat.ts";
import {
  createUserOperations,
  UserOperationRefusal,
  type UserOperations,
} from "./userOperations.ts";
import type {
  Integration,
  IntegrationConnect,
  IntegrationRecord,
  IntegrationWrite,
  VaultPort,
} from "./vaultPort.ts";

/** A classic token: its prefix joined at run time, its body fake. */
const classic = (tag: string): string =>
  ["gh", "p_"].join("") + `FAKE${tag}T1566SENTINEL`.padEnd(40, "0");
/** A fine-grained token, the same way. */
const fineGrained = (tag: string): string =>
  ["github", "_pat_"].join("") + `FAKE_${tag}_T1566_SENTINEL`;

const MINE = classic("MINE");
const MINE_FINE = fineGrained("MINE");
const OTHERS = classic("OTHER");
const DEAD = classic("DEAD");
const BROKEN = classic("BROKEN");
const HELD = classic("HELD");
const ALL_TOKENS = [MINE, MINE_FINE, OTHERS, DEAD, BROKEN, HELD];

const ME = { login: "acme-dev", id: 101 };
const SOMEONE = { login: "acme-other", id: 202 };
const NOW = 1_900_000_000_000;
const VIEW_SENTINEL = "FAKE-T1566-VIEW-SENTINEL";

/** What the loopback `GET /user` answers for each token. */
const USERS = new Map<string, { status: number; body?: unknown }>();

interface SeenUser {
  host: string | undefined;
  servername: string | undefined;
  authorization: string | undefined;
}

let server: https.Server;
let endpoint: TokenEndpoint;
const seen: SeenUser[] = [];
const holds: (() => void)[] = [];
let holdNext = false;

beforeAll(async () => {
  const ca = await loadOrCreateCa();
  const leaf = issueLeafCertificate(ca, "api.github.com");
  server = https.createServer(
    { key: leaf.keyPem, cert: leaf.certPem },
    (req: IncomingMessage, res: ServerResponse) => {
      seen.push({
        host: req.headers.host,
        servername: (req.socket as { servername?: string }).servername,
        authorization: req.headers.authorization,
      });
      const answer = async () => {
        if (holdNext) {
          holdNext = false;
          await new Promise<void>((resolve) => holds.push(resolve));
        }
        const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
        const user = req.url === "/user" ? USERS.get(token) : undefined;
        if (!user) {
          res.writeHead(401).end('{"message":"Bad credentials"}');
          return;
        }
        res
          .writeHead(user.status, { "content-type": "application/json" })
          .end(JSON.stringify(user.body ?? {}));
      };
      void answer();
    },
  );
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  endpoint = {
    connect: {
      host: "127.0.0.1",
      port: (server.address() as net.AddressInfo).port,
    },
    ca: ca.certPem,
  };
  USERS.set(MINE, { status: 200, body: { login: ME.login, id: ME.id } });
  USERS.set(MINE_FINE, { status: 200, body: { login: ME.login, id: ME.id } });
  USERS.set(OTHERS, {
    status: 200,
    body: { login: SOMEONE.login, id: SOMEONE.id },
  });
  USERS.set(BROKEN, { status: 500 });
  USERS.set(HELD, { status: 200, body: { login: ME.login, id: ME.id } });
  // DEAD is unknown: 401.
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** The connection's access view as the 1.4 vault answers it. */
const githubView = (
  fields: Record<string, unknown> = {},
): IntegrationRecord => ({
  ok: true,
  credential: JSON.stringify({
    kind: "github-oauth",
    login: ME.login,
    githubUserId: ME.id,
    accessToken: VIEW_SENTINEL,
    expiresAt: NOW + 3_600_000,
    ...fields,
  }),
});

/** A stored PAT record of `token` for `user`. */
const patRecord = (
  token: string,
  user: { login: string; id: number } = ME,
): IntegrationRecord => ({
  ok: true,
  credential: encodeGithubPatRecord({
    login: user.login,
    githubUserId: user.id,
    tokenKind: githubPatKind(token)!,
    token,
    addedAt: NOW - 1_000,
  }),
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

/** A vault answering as told, each call recorded by name. */
function stubVault() {
  const calls: string[] = [];
  const puts: { integration: Integration; credential: string }[] = [];
  const stub = {
    calls,
    puts,
    github: { ok: false, absent: true } as IntegrationRecord | "throw",
    pat: { ok: false, absent: true } as IntegrationRecord | "throw",
    putAnswer: { ok: true } as IntegrationWrite,
    clearAnswer: { ok: true } as IntegrationWrite,
  };
  const vault: UserOpsVault = {
    login: () => undefined,
    newTokenFile: () => "",
    discardCredential: () => {},
    integrationPut: async (userId, integration, credential) => {
      calls.push(`put ${integration} ${userId}`);
      puts.push({ integration, credential });
      return stub.putAnswer;
    },
    integrationGet: async (userId, integration, options) => {
      calls.push(`get ${integration} ${userId}`);
      assert.deepEqual(options, {});
      const answer = integration === "github-pat" ? stub.pat : stub.github;
      if (answer === "throw") throw new Error("fake vault failure");
      return answer;
    },
    integrationClear: async (userId, integration) => {
      calls.push(`clear ${integration} ${userId}`);
      return stub.clearAnswer;
    },
    integrationConnect: async (userId, integration) => {
      calls.push(`connect ${integration} ${userId}`);
      return {
        ok: true,
        login: ME.login,
      } satisfies IntegrationConnect<"github"> as never;
    },
  };
  return { stub, vault };
}

const open: UserOperations[] = [];
const lines: string[] = [];
/** Every answer and refusal, to check no token reached any. */
const outputs: string[] = [];

function operations(
  vault: UserOpsVault,
  githubPersonalTokens = true,
): UserOperations {
  const ops = createUserOperations({
    compat: createCompatUpstream(),
    vault,
    atlassianSignIn: false,
    githubPersonalTokens,
    slackUserTokens: false,
    githubEndpoint: endpoint,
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
    log: (line) => lines.push(line),
  });
  open.push(ops);
  return ops;
}

/** The answer, recorded. */
async function answered<T>(run: Promise<T>): Promise<T> {
  const value = await run;
  outputs.push(JSON.stringify(value) ?? "");
  return value;
}

/** The refusal's code, recorded; fails when `run` does not refuse. */
async function refusal(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (err) {
    assert.ok(err instanceof UserOperationRefusal, String(err));
    outputs.push(err.code, err.message, err.stack ?? "");
    return err.code;
  }
  assert.fail("expected a refusal");
}

afterEach(() => {
  while (open.length) open.pop()!.close();
  // Nothing here logs; none could log a token.
  assert.deepEqual(lines, []);
  for (const output of outputs)
    for (const token of ALL_TOKENS)
      assert.ok(!output.includes(token), "an answer or refusal held a token");
  outputs.length = 0;
  seen.length = 0;
});

test("the switch off: every token operation is refused with no vault or GitHub call", async () => {
  const { stub, vault } = stubVault();
  stub.github = githubView();
  stub.pat = patRecord(OTHERS, SOMEONE);
  const ops = operations(vault, false);

  for (const run of [
    ops.githubPatStatus("u1", { check: false }),
    ops.githubPatStatus("u1", { check: true }),
    ops.setGithubPat("u1", MINE),
    ops.setGithubPat("u1", "not a token"),
    ops.clearGithubPat("u1"),
  ])
    assert.equal(await refusal(run), "integration_not_configured");
  assert.deepEqual(stub.calls, []);
  assert.equal(seen.length, 0);

  // The connection's status reads no token record and shows no token
  // problem: off, a stored record of another account is invisible.
  assert.deepEqual(await answered(ops.githubStatus("u1")), {
    connected: true,
    login: ME.login,
  });
  assert.deepEqual(stub.calls, ["get github u1"]);
});

test("a token of the wrong shape is refused before any network or vault call", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault);
  const wrong: unknown[] = [
    undefined,
    null,
    42,
    { token: MINE },
    "",
    "not a token",
    // GitHub's other token kinds are no personal access tokens.
    ["gh", "u_"].join("") + "FAKEUSERT1566SENTINEL".padEnd(40, "0"),
    ["gh", "o_"].join("") + "FAKEOAUTHT1566SENTINEL".padEnd(40, "0"),
    ["gh", "s_"].join("") + "FAKEINSTT1566SENTINEL".padEnd(40, "0"),
    // Too short, a stray character, surrounding space, a line break.
    ["gh", "p_"].join("") + "FAKESHORT",
    `${MINE}!`,
    ` ${MINE}`,
    `${MINE}\n`,
    ["github", "_pat_"].join("") + "FAKE-T1566-SENTINEL-WITH-DASHES",
  ];
  for (const token of wrong)
    assert.equal(
      await refusal(ops.setGithubPat("u1", token)),
      "integration_invalid",
    );
  assert.deepEqual(stub.calls, []);
  assert.equal(seen.length, 0);
});

test("a set by every outcome of the connection's read (PD7): stored only with its identity proven", async () => {
  const cases: [
    label: string,
    github: IntegrationRecord | "throw",
    /** `stored`, or the refusal's code. */
    outcome: string,
  ][] = [
    ["no connection", { ok: false, absent: true }, "stored"],
    ["the connection of the same id", githubView(), "stored"],
    [
      "the same id under a renamed login",
      githubView({ login: "acme-renamed" }),
      "stored",
    ],
    [
      "the connection of another id",
      githubView({ githubUserId: SOMEONE.id }),
      "github_pat_other_user",
    ],
    [
      "a connection GitHub refused to refresh",
      { ok: false, rejected: true },
      "github_identity_unproven",
    ],
    [
      "a view without githubUserId (a 1.3 vault's)",
      githubView({ githubUserId: undefined }),
      "github_identity_unproven",
    ],
    [
      "a view with a non-numeric id",
      githubView({ githubUserId: "101" }),
      "github_identity_unproven",
    ],
    [
      "a view of another kind",
      githubView({ kind: "slack-oauth" }),
      "github_identity_unproven",
    ],
    [
      "a view that is not JSON",
      { ok: true, credential: "not json" },
      "github_identity_unproven",
    ],
    // F005: the same id, but a view no user call takes.
    [
      "a view of the same id without an access token",
      githubView({ accessToken: undefined }),
      "github_identity_unproven",
    ],
    [
      "a view of the same id with an invalid access token",
      githubView({ accessToken: `${VIEW_SENTINEL} with spaces` }),
      "github_identity_unproven",
    ],
    ["a locked vault", { ok: false, locked: true }, "vault_locked"],
    [
      "an unavailable vault",
      { ok: false, unavailable: true },
      "vault_unavailable",
    ],
    ["a vault call that fails", "throw", "vault_unavailable"],
  ];
  for (const [label, github, outcome] of cases) {
    const { stub, vault } = stubVault();
    stub.github = github;
    const ops = operations(vault);
    if (outcome === "stored") {
      assert.deepEqual(
        await answered(ops.setGithubPat("u1", MINE)),
        {
          configured: true,
          login: ME.login,
          tokenKind: "classic",
          addedAt: NOW,
        },
        label,
      );
      assert.deepEqual(
        stub.calls,
        ["get github u1", "put github-pat u1"],
        label,
      );
      assert.deepEqual(
        decodeGithubPatRecord(stub.puts[0]!.credential),
        {
          kind: "github-pat",
          v: 1,
          login: ME.login,
          githubUserId: ME.id,
          tokenKind: "classic",
          token: MINE,
          addedAt: NOW,
        },
        label,
      );
    } else {
      assert.equal(await refusal(ops.setGithubPat("u1", MINE)), outcome, label);
      // Refused: nothing is written.
      assert.deepEqual(stub.calls, ["get github u1"], label);
    }
    // One GET /user per set, to api.github.com by its own name.
    assert.equal(seen.length, 1, label);
    assert.deepEqual(
      seen[0],
      {
        host: "api.github.com",
        servername: "api.github.com",
        authorization: `Bearer ${MINE}`,
      },
      label,
    );
    seen.length = 0;
  }
});

test("a set by GitHub's answer and the vault's write: a refused token is never stored", async () => {
  const cases: [token: string, outcome: string][] = [
    [DEAD, "integration_rejected"],
    [BROKEN, "integration_unreachable"],
  ];
  for (const [token, outcome] of cases) {
    const { stub, vault } = stubVault();
    const ops = operations(vault);
    assert.equal(await refusal(ops.setGithubPat("u1", token)), outcome);
    // GitHub said no: the connection is not even read.
    assert.deepEqual(stub.calls, []);
  }

  // A /user answer of another shape is no owner.
  for (const body of [
    { login: ME.login },
    { id: ME.id },
    { login: "a b", id: 1 },
    [],
  ]) {
    USERS.set(HELD, { status: 200, body });
    const { stub, vault } = stubVault();
    assert.equal(
      await refusal(operations(vault).setGithubPat("u1", HELD)),
      "integration_unreachable",
    );
    assert.deepEqual(stub.calls, []);
  }
  USERS.set(HELD, { status: 200, body: { login: ME.login, id: ME.id } });

  const writes: [IntegrationWrite, string][] = [
    [{ ok: false, locked: true }, "vault_locked"],
    // PD10: a vault that does not seal keeps no token, and says so.
    [{ ok: false, unsealed: true }, "vault_unsealed"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
  ];
  for (const [write, outcome] of writes) {
    const { stub, vault } = stubVault();
    stub.putAnswer = write;
    assert.equal(
      await refusal(operations(vault).setGithubPat("u1", MINE)),
      outcome,
    );
  }

  // A fine-grained token is the same, with its own kind.
  const { stub, vault } = stubVault();
  assert.deepEqual(
    await answered(operations(vault).setGithubPat("u1", MINE_FINE)),
    {
      configured: true,
      login: ME.login,
      tokenKind: "fine-grained",
      addedAt: NOW,
    },
  );
  assert.equal(
    decodeGithubPatRecord(stub.puts[0]!.credential)?.token,
    MINE_FINE,
  );
});

test("the status through the token's lifecycle: every later change of either record", async () => {
  const stored = {
    configured: true,
    login: ME.login,
    tokenKind: "classic",
    addedAt: NOW - 1_000,
  };
  const cases: [
    label: string,
    pat: IntegrationRecord | "throw",
    github: IntegrationRecord | "throw",
    outcome: object | string,
  ][] = [
    [
      "nothing stored",
      { ok: false, absent: true },
      githubView(),
      { configured: false },
    ],
    [
      "stored, no connection",
      patRecord(MINE),
      { ok: false, absent: true },
      stored,
    ],
    ["stored, the same id connected", patRecord(MINE), githubView(), stored],
    [
      "the connection now another account",
      patRecord(MINE),
      githubView({ githubUserId: SOMEONE.id, login: SOMEONE.login }),
      { ...stored, problem: "other_user" },
    ],
    [
      "the connection needs reconnecting",
      patRecord(MINE),
      { ok: false, rejected: true },
      { ...stored, problem: "identity_unproven" },
    ],
    [
      "the connection's view names no id",
      patRecord(MINE),
      githubView({ githubUserId: undefined }),
      { ...stored, problem: "identity_unproven" },
    ],
    [
      "the connection's view has no access token (F005)",
      patRecord(MINE),
      githubView({ accessToken: undefined }),
      { ...stored, problem: "identity_unproven" },
    ],
    [
      "the connection unreadable: locked",
      patRecord(MINE),
      { ok: false, locked: true },
      "vault_locked",
    ],
    [
      "the connection unreadable: unavailable",
      patRecord(MINE),
      { ok: false, unavailable: true },
      "vault_unavailable",
    ],
    [
      "the connection's read fails",
      patRecord(MINE),
      "throw",
      "vault_unavailable",
    ],
    [
      "the token locked",
      { ok: false, locked: true },
      githubView(),
      "vault_locked",
    ],
    [
      "the token unavailable",
      { ok: false, unavailable: true },
      githubView(),
      "vault_unavailable",
    ],
    [
      "the token's record corrupt",
      { ok: true, credential: '{"kind":"github-pat"}' },
      githubView(),
      "vault_unavailable",
    ],
    ["the token's read fails", "throw", githubView(), "vault_unavailable"],
  ];
  for (const [label, pat, github, outcome] of cases) {
    const { stub, vault } = stubVault();
    stub.pat = pat;
    stub.github = github;
    const ops = operations(vault);
    const run = ops.githubPatStatus("u1", { check: false });
    if (typeof outcome === "string")
      assert.equal(await refusal(run), outcome, label);
    else assert.deepEqual(await answered(run), outcome, label);
  }
  // A plain status never asks GitHub.
  assert.equal(seen.length, 0);
});

test("a check proves the connection's identity first, then asks GitHub once: rejected, another owner, unreachable", async () => {
  const stored = {
    configured: true,
    login: ME.login,
    tokenKind: "classic",
    addedAt: NOW - 1_000,
  };
  const cases: [
    label: string,
    pat: IntegrationRecord,
    github: IntegrationRecord | "throw",
    outcome: object | string,
    /** GET /user requests with the stored token: none unless proven. */
    requests: 0 | 1,
  ][] = [
    ["GitHub accepts it", patRecord(MINE), githubView(), stored, 1],
    [
      "GitHub accepts it, no connection",
      patRecord(MINE),
      { ok: false, absent: true },
      stored,
      1,
    ],
    [
      "GitHub refuses it",
      patRecord(DEAD),
      githubView(),
      { ...stored, problem: "rejected" },
      1,
    ],
    [
      "it now belongs to another account",
      patRecord(OTHERS),
      githubView(),
      { ...stored, problem: "other_user" },
      1,
    ],
    [
      "GitHub unreachable",
      patRecord(BROKEN),
      githubView(),
      "integration_unreachable",
      1,
    ],
    // F001: an unproven identity sends the stored token nowhere.
    [
      "the connection is another account",
      patRecord(MINE),
      githubView({ githubUserId: SOMEONE.id }),
      { ...stored, problem: "other_user" },
      0,
    ],
    [
      "the connection needs reconnecting",
      patRecord(MINE),
      { ok: false, rejected: true },
      { ...stored, problem: "identity_unproven" },
      0,
    ],
    [
      "the connection's view is malformed",
      patRecord(MINE),
      { ok: true, credential: "{" },
      { ...stored, problem: "identity_unproven" },
      0,
    ],
    [
      "the connection's view has no id",
      patRecord(MINE),
      githubView({ githubUserId: undefined }),
      { ...stored, problem: "identity_unproven" },
      0,
    ],
    [
      "the connection's view has no access token (F005)",
      patRecord(MINE),
      githubView({ accessToken: undefined }),
      { ...stored, problem: "identity_unproven" },
      0,
    ],
    [
      "the connection locked",
      patRecord(MINE),
      { ok: false, locked: true },
      "vault_locked",
      0,
    ],
    [
      "the connection unavailable",
      patRecord(MINE),
      { ok: false, unavailable: true },
      "vault_unavailable",
      0,
    ],
    [
      "the connection's read fails",
      patRecord(MINE),
      "throw",
      "vault_unavailable",
      0,
    ],
  ];
  for (const [label, pat, github, outcome, requests] of cases) {
    const { stub, vault } = stubVault();
    stub.pat = pat;
    stub.github = github;
    const run = operations(vault).githubPatStatus("u1", { check: true });
    if (typeof outcome === "string")
      assert.equal(await refusal(run), outcome, label);
    else assert.deepEqual(await answered(run), outcome, label);
    assert.equal(seen.length, requests, label);
    seen.length = 0;
    // A check never writes.
    assert.ok(!stub.calls.some((call) => call.startsWith("put")), label);
  }
});

test("clear removes only the token record; the connection's clear never touches it", async () => {
  const { stub, vault } = stubVault();
  const ops = operations(vault);
  await ops.clearGithubPat("u1");
  assert.deepEqual(stub.calls, ["clear github-pat u1"]);
  stub.calls.length = 0;
  await ops.clearGithub("u1");
  assert.deepEqual(stub.calls, ["clear github u1"]);

  for (const [write, code] of [
    [{ ok: false, locked: true }, "vault_locked"],
    [{ ok: false, unavailable: true }, "vault_unavailable"],
  ] as const) {
    stub.clearAnswer = write;
    assert.equal(await refusal(ops.clearGithubPat("u1")), code);
  }
});

test("the connection's status and connect show a stored token of another account", async () => {
  const { stub, vault } = stubVault();
  stub.github = githubView();
  const ops = operations(vault);

  assert.deepEqual(await answered(ops.githubStatus("u1")), {
    connected: true,
    login: ME.login,
  });
  stub.pat = patRecord(MINE);
  assert.deepEqual(await answered(ops.githubStatus("u1")), {
    connected: true,
    login: ME.login,
  });
  stub.pat = patRecord(OTHERS, SOMEONE);
  assert.deepEqual(await answered(ops.githubStatus("u1")), {
    connected: true,
    login: ME.login,
    patProblem: "other_user",
  });
  // An unreadable token record says nothing here; its own status does.
  stub.pat = { ok: false, locked: true };
  assert.deepEqual(await answered(ops.githubStatus("u1")), {
    connected: true,
    login: ME.login,
  });

  stub.pat = patRecord(OTHERS, SOMEONE);
  assert.deepEqual(
    await answered(
      ops.connectGithub("u1", {
        code: "FAKE-T1566-CODE",
        redirectUri: "https://gateway.example.test/auth/github/callback",
      }),
    ),
    { connected: true, login: ME.login, patProblem: "other_user" },
  );
});

test("a set, check or clear runs one at a time with the user's GitHub writes", async () => {
  const { stub, vault } = stubVault();
  stub.pat = patRecord(MINE);
  const ops = operations(vault);

  holdNext = true;
  const first = ops.setGithubPat("u1", HELD);
  while (holds.length === 0) await new Promise((r) => setTimeout(r, 5));
  for (const run of [
    ops.setGithubPat("u1", MINE),
    ops.githubPatStatus("u1", { check: true }),
    ops.clearGithubPat("u1"),
    ops.clearGithub("u1"),
  ])
    assert.equal(await refusal(run), "integration_busy");
  // Reads are never refused, and another user is another slot.
  assert.equal(
    (await answered(ops.githubPatStatus("u1", { check: false }))).configured,
    true,
  );
  assert.deepEqual(await answered(ops.setGithubPat("u2", MINE)), {
    configured: true,
    login: ME.login,
    tokenKind: "classic",
    addedAt: NOW,
  });
  holds.shift()!();
  assert.equal((await answered(first)).configured, true);
  // Done: the lane is free again.
  await ops.clearGithubPat("u1");
});

test("the record codec checks everything it reads", () => {
  const good = JSON.parse(
    encodeGithubPatRecord({
      login: ME.login,
      githubUserId: ME.id,
      tokenKind: "classic",
      token: MINE,
      addedAt: NOW,
    }),
  ) as Record<string, unknown>;
  assert.ok(decodeGithubPatRecord(JSON.stringify(good)));
  for (const change of [
    { kind: "github-oauth" },
    { v: 2 },
    { login: "a b" },
    { githubUserId: 0 },
    { githubUserId: "101" },
    { tokenKind: "fine-grained" },
    { token: "not a token" },
    { addedAt: -1 },
    { addedAt: "now" },
  ])
    assert.equal(
      decodeGithubPatRecord(JSON.stringify({ ...good, ...change })),
      undefined,
      JSON.stringify(Object.keys(change)),
    );
  assert.equal(decodeGithubPatRecord("not json"), undefined);
  assert.equal(decodeGithubPatRecord("[]"), undefined);
});

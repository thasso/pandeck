/**
 * Task-1567 V3 (unit): rule G, every row of plan v02 §1 against a scripted
 * vault and a scripted C′. Expected values are the plan's, not the code's:
 * push never takes an installation token; the PAT only on C′ `uncovered`
 * with R0 proven; `unknown` never the PAT; the switch off reads neither the
 * PAT record nor C′; vault calls take no abort signal.
 */
import assert from "node:assert/strict";
import { test } from "vitest";
import type { GithubCoverage } from "./githubCoverage.ts";
import { encodeGithubPatRecord } from "./githubPat.ts";
import {
  resolveGitRouteCredential,
  type GitRouteCredential,
} from "./gitRouteCredential.ts";
import type { GitService } from "./gitPush.ts";
import type {
  GithubToken,
  Integration,
  IntegrationRecord,
} from "./vaultPort.ts";

const USER_ID = "user-1";
const NAME = { owner: "acme", repo: "widget" };
const ACCESS = "ghu_" + "u".repeat(36);
const PAT = "ghp_" + "p".repeat(36);
const INSTALLATION = "ghs_" + "i".repeat(36);
const GITHUB_ID = 1001;

const basic = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

const connection = (githubUserId?: number): IntegrationRecord => ({
  ok: true,
  credential: JSON.stringify({
    kind: "github-oauth",
    login: "octo",
    accessToken: ACCESS,
    expiresAt: Date.now() + 3_600_000,
    ...(githubUserId === undefined ? {} : { githubUserId }),
  }),
});
const patRecord = (githubUserId = GITHUB_ID): IntegrationRecord => ({
  ok: true,
  credential: encodeGithubPatRecord({
    login: "octo-pat",
    githubUserId,
    tokenKind: "classic",
    token: PAT,
    addedAt: 1,
  }),
});

interface Script {
  github?: IntegrationRecord | "throw";
  pat?: IntegrationRecord | "throw";
  token?: GithubToken | "throw";
  coverage?: GithubCoverage;
  switchOn?: boolean;
  githubPatOnly?: boolean;
}

async function resolve(service: GitService, script: Script = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const coverageCalls: unknown[][] = [];
  const signal = new AbortController().signal;
  const answer = <T>(value: T | "throw" | undefined, fallback: T) =>
    value === "throw"
      ? Promise.reject(new Error("vault gone"))
      : Promise.resolve(value ?? fallback);
  const result: GitRouteCredential = await resolveGitRouteCredential(
    {
      vault: {
        integrationGet: (...args: [string, Integration, unknown?]) => {
          calls.push({ method: "integrationGet", args });
          return args[1] === "github"
            ? answer(script.github, connection(GITHUB_ID))
            : answer(script.pat, { ok: false, absent: true } as const);
        },
        githubToken: (...args: [string, unknown, unknown?]) => {
          calls.push({ method: "githubToken", args });
          return answer<GithubToken>(script.token, {
            ok: true,
            token: INSTALLATION,
            expiresAt: Date.now() + 3_600_000,
          });
        },
      },
      githubPersonalTokens: script.switchOn ?? true,
      githubPatOnly: script.githubPatOnly,
      coverage: (...args) => {
        coverageCalls.push(args);
        return Promise.resolve(script.coverage ?? "covered");
      },
    },
    USER_ID,
    NAME,
    service,
    signal,
  );
  const reads = (integration: Integration) =>
    calls.filter(
      (one) => one.method === "integrationGet" && one.args[1] === integration,
    ).length;
  return {
    result,
    calls,
    coverageCalls,
    signal,
    patReads: reads("github-pat"),
    tokenCalls: calls.filter((one) => one.method === "githubToken").length,
  };
}

const USER = { kind: "user", authorization: basic("octo", ACCESS) };
const PAT_CREDENTIAL = {
  kind: "pat",
  authorization: basic("octo-pat", PAT),
};
const INSTALLATION_CREDENTIAL = {
  kind: "installation",
  authorization: basic("x-access-token", INSTALLATION),
};

test("U unusable refuses before anything else, for push and fetch", async () => {
  for (const service of ["receive-pack", "upload-pack"] as const)
    for (const [github, refusal] of [
      [{ ok: false, absent: true }, "not-connected"],
      [{ ok: false, rejected: true }, "reconnect"],
      [{ ok: false, locked: true }, "vault-locked"],
      [{ ok: false, unavailable: true }, "vault-unavailable"],
      [{ ok: true, credential: "{}" }, "vault-unavailable"],
      ["throw", "vault-unavailable"],
    ] as const) {
      // A stored, matching PAT and an uncovered repository change nothing:
      // U absent is never the PAT.
      const run = await resolve(service, {
        github,
        pat: patRecord(),
        coverage: "uncovered",
      });
      assert.deepEqual(run.result, { refusal }, `${service} ${refusal}`);
      assert.equal(run.patReads, 0);
      assert.equal(run.coverageCalls.length, 0);
      assert.equal(run.tokenCalls, 0);
    }
});

test("Task-1612 V1: a PAT-only edge checks R0 for both services without App credentials or coverage", async () => {
  for (const service of ["receive-pack", "upload-pack"] as const)
    for (const [label, github, expected] of [
      ["absent", { ok: false, absent: true }, PAT_CREDENTIAL],
      ["same account", connection(GITHUB_ID), PAT_CREDENTIAL],
      [
        "other account",
        connection(GITHUB_ID + 1),
        { refusal: "pat-other-user" },
      ],
      [
        "rejected",
        { ok: false, rejected: true },
        { refusal: "identity-unproven" },
      ],
      [
        "malformed",
        { ok: true, credential: "{}" },
        { refusal: "identity-unproven" },
      ],
      ["locked", { ok: false, locked: true }, { refusal: "vault-locked" }],
      [
        "unavailable",
        { ok: false, unavailable: true },
        { refusal: "vault-unavailable" },
      ],
      ["throw", "throw", { refusal: "vault-unavailable" }],
    ] as const) {
      const run = await resolve(service, {
        githubPatOnly: true,
        github,
        pat: patRecord(),
      });
      assert.deepEqual(run.result, expected, `${service} U ${label}`);
      assert.deepEqual(
        run.calls.map((one) => [one.method, ...one.args]),
        [
          ["integrationGet", USER_ID, "github-pat"],
          ["integrationGet", USER_ID, "github"],
        ],
      );
      assert.equal(run.tokenCalls, 0);
      assert.equal(run.coverageCalls.length, 0);
    }
});

test("Task-1612 V1: unusable P refuses before U on a PAT-only edge", async () => {
  for (const service of ["receive-pack", "upload-pack"] as const)
    for (const [label, pat, refusal] of [
      ["absent", { ok: false, absent: true }, "pat-missing"],
      ["locked", { ok: false, locked: true }, "vault-locked"],
      ["unavailable", { ok: false, unavailable: true }, "vault-unavailable"],
      ["undecodable", { ok: true, credential: "{}" }, "vault-unavailable"],
      ["throw", "throw", "vault-unavailable"],
    ] as const) {
      const run = await resolve(service, { githubPatOnly: true, pat });
      assert.deepEqual(run.result, { refusal }, `${service} P ${label}`);
      assert.deepEqual(
        run.calls.map((one) => [one.method, ...one.args]),
        [["integrationGet", USER_ID, "github-pat"]],
      );
      assert.equal(run.tokenCalls, 0);
      assert.equal(run.coverageCalls.length, 0);
    }
});

test("push: the user's token unless C′ says uncovered and R0 proves the PAT; never an installation token", async () => {
  const rows: [string, Script, unknown][] = [
    [
      "switch off",
      { switchOn: false, pat: patRecord(), coverage: "uncovered" },
      USER,
    ],
    ["no PAT", { coverage: "uncovered" }, USER],
    [
      "PAT locked",
      { pat: { ok: false, locked: true }, coverage: "uncovered" },
      USER,
    ],
    [
      "PAT unavailable",
      { pat: { ok: false, unavailable: true }, coverage: "uncovered" },
      USER,
    ],
    [
      "PAT undecodable",
      { pat: { ok: true, credential: "{}" }, coverage: "uncovered" },
      USER,
    ],
    ["PAT read throws", { pat: "throw", coverage: "uncovered" }, USER],
    ["covered", { pat: patRecord(), coverage: "covered" }, USER],
    ["unknown", { pat: patRecord(), coverage: "unknown" }, USER],
    [
      "uncovered, proven",
      { pat: patRecord(), coverage: "uncovered" },
      PAT_CREDENTIAL,
    ],
    [
      "uncovered, another account",
      { pat: patRecord(GITHUB_ID + 1), coverage: "uncovered" },
      { refusal: "pat-other-user" },
    ],
    [
      "uncovered, id-less legacy U",
      { github: connection(), pat: patRecord(), coverage: "uncovered" },
      { refusal: "identity-unproven" },
    ],
    // A legacy id-less U still pushes with its own token when no proof is needed.
    [
      "covered, id-less legacy U",
      { github: connection(), pat: patRecord(), coverage: "covered" },
      USER,
    ],
    ["no PAT, id-less legacy U", { github: connection() }, USER],
  ];
  for (const [what, script, expected] of rows) {
    const run = await resolve("receive-pack", script);
    assert.deepEqual(run.result, expected, what);
    assert.equal(run.tokenCalls, 0, `${what}: no installation token`);
    if (!("kind" in run.result) || run.result.kind !== "pat")
      assert.ok(
        !JSON.stringify(run.result).includes(
          Buffer.from(PAT).toString("base64").slice(0, 20),
        ) && !JSON.stringify(run.result).includes(PAT),
        `${what}: no PAT in a non-PAT result`,
      );
  }
});

test("fetch: a read installation token when covered or without a PAT; the PAT only when uncovered and proven", async () => {
  const rows: [string, Script, unknown, number][] = [
    // [what, script, result, githubToken calls]
    [
      "switch off, covered",
      { switchOn: false, pat: patRecord() },
      INSTALLATION_CREDENTIAL,
      1,
    ],
    [
      "switch off, not granted",
      { switchOn: false, pat: patRecord(), token: { ok: false, denied: true } },
      { refusal: "uncovered" },
      1,
    ],
    ["no PAT", {}, INSTALLATION_CREDENTIAL, 1],
    [
      "no PAT, not granted",
      { token: { ok: false, denied: true } },
      { refusal: "uncovered" },
      1,
    ],
    [
      "covered",
      { pat: patRecord(), coverage: "covered" },
      INSTALLATION_CREDENTIAL,
      1,
    ],
    [
      "covered, not granted",
      {
        pat: patRecord(),
        coverage: "covered",
        token: { ok: false, denied: true },
      },
      { refusal: "no-read" },
      1,
    ],
    [
      "unknown",
      { pat: patRecord(), coverage: "unknown" },
      { refusal: "coverage-unknown" },
      0,
    ],
    [
      "uncovered, proven",
      { pat: patRecord(), coverage: "uncovered" },
      PAT_CREDENTIAL,
      0,
    ],
    [
      "uncovered, another account",
      { pat: patRecord(GITHUB_ID + 1), coverage: "uncovered" },
      { refusal: "pat-other-user" },
      0,
    ],
    [
      "uncovered, id-less legacy U",
      { github: connection(), pat: patRecord(), coverage: "uncovered" },
      { refusal: "identity-unproven" },
      0,
    ],
    [
      "token absent",
      { token: { ok: false, absent: true } },
      { refusal: "not-connected" },
      1,
    ],
    [
      "token rejected",
      { token: { ok: false, rejected: true } },
      { refusal: "reconnect" },
      1,
    ],
    [
      "token locked",
      { token: { ok: false, locked: true } },
      { refusal: "vault-locked" },
      1,
    ],
    [
      "token invalid",
      { token: { ok: false, invalid: true } },
      { refusal: "vault-unavailable" },
      1,
    ],
    [
      "token unavailable",
      { token: { ok: false, unavailable: true } },
      { refusal: "vault-unavailable" },
      1,
    ],
    ["token throws", { token: "throw" }, { refusal: "vault-unavailable" }, 1],
  ];
  for (const [what, script, expected, tokenCalls] of rows) {
    const run = await resolve("upload-pack", script);
    assert.deepEqual(run.result, expected, what);
    assert.equal(run.tokenCalls, tokenCalls, `${what}: githubToken calls`);
    if (!("kind" in run.result) || run.result.kind !== "pat")
      assert.ok(
        !JSON.stringify(run.result).includes(PAT),
        `${what}: no PAT in a non-PAT result`,
      );
  }
});

test("the switch off reads neither the PAT record nor C′; C′ runs only for a decoded PAT", async () => {
  for (const service of ["receive-pack", "upload-pack"] as const) {
    const off = await resolve(service, {
      switchOn: false,
      pat: patRecord(),
      coverage: "uncovered",
    });
    assert.equal(off.patReads, 0, `${service}: no github-pat read`);
    assert.equal(off.coverageCalls.length, 0, `${service}: no C′`);
    for (const pat of [
      { ok: false, absent: true },
      { ok: false, locked: true },
      { ok: true, credential: "not a record" },
    ] as const) {
      const on = await resolve(service, { pat, coverage: "uncovered" });
      assert.equal(on.patReads, 1);
      assert.equal(on.coverageCalls.length, 0, `${service}: no C′ without P`);
    }
  }
});

test("C′ gets the user's token, the name and the caller's signal; the vault calls get no signal", async () => {
  const run = await resolve("upload-pack", {
    pat: patRecord(),
    coverage: "covered",
  });
  assert.deepEqual(run.coverageCalls, [[ACCESS, NAME, run.signal]]);
  assert.deepEqual(
    run.calls.map((one) => [one.method, ...one.args]),
    [
      ["integrationGet", USER_ID, "github"],
      ["integrationGet", USER_ID, "github-pat"],
      ["githubToken", USER_ID, NAME],
    ],
  );
});

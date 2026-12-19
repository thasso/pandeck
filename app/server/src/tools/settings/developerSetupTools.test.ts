import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, test, vi } from "vitest";
import {
  GITHUB_CLASSIC_PAT_SCOPES,
  GITHUB_CLASSIC_PAT_URL,
} from "@assistant/shared/settingsRegistry";
import { setGatewayClientMode } from "../../gatewayStatus.ts";
import {
  installRemoteGatewayStatusPort,
  type RemoteGatewayStatusPort,
} from "../../remoteIntegrations.ts";
import { GATEWAY_STATUS_WAIT_MS } from "./gatewaySetupStatus.ts";
import { GitCommandError, type GitResult } from "../../gitExec.ts";
import { developerSetupTools } from "./developerSetupTools.ts";

type GitAnswer = GitResult | Error;
const answers = new Map<string, GitAnswer>();
const calls: Array<{ args: string[]; cwd: string }> = [];
/** Run the real git on the real Worker instead of the scripted answers. */
const git = vi.hoisted(() => ({ real: false, globalFile: "" }));

vi.mock("../../gitExec.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../gitExec.ts")>();
  return {
    ...actual,
    checkoutGitOn: (side: Parameters<typeof actual.checkoutGitOn>[0]) =>
      git.real
        ? actual.checkoutGitOn(side)
        : {
            gitReadOnlyOptionalExit: async (args: string[], cwd: string) => {
              calls.push({ args, cwd });
              if (git.globalFile) {
                const result = spawnSync("git", args, {
                  cwd,
                  encoding: "utf8",
                  env: {
                    ...process.env,
                    GIT_CONFIG_NOSYSTEM: "1",
                    GIT_CONFIG_GLOBAL: git.globalFile,
                  },
                });
                if (result.error) throw result.error;
                return { stdout: result.stdout, code: result.status ?? -1 };
              }
              const answer = answers.get(args.join(" "));
              if (!answer) throw new Error(`unexpected git ${args.join(" ")}`);
              if (answer instanceof Error) throw answer;
              return answer;
            },
          },
  };
});

// The session's directory, real on the Worker: a spawn ENOENT there means
// git is missing, not the directory.
const sessionDir = mkdtempSync(join(tmpdir(), "git-setup-read-"));
const missingDir = join(sessionDir, "gone");
afterAll(() => rmSync(sessionDir, { recursive: true, force: true }));

const ctxIn = (cwd: string) =>
  ({ toolCallId: "call-1", session: { sessionId: "s-pa", cwd } }) as never;
const ctx = ctxIn(sessionDir);
const tool = (name: string) =>
  developerSetupTools.find((t) => t.name === name)!;
const gitSetupRead = (cwd = sessionDir) =>
  tool("git_setup_read").execute({}, ctxIn(cwd));

const ok = (stdout: string): GitResult => ({ stdout, stderr: "", code: 0 });
const unset: GitResult = { stdout: "", stderr: "", code: 1 };
const VERSION = "--version";
const NAME = "config --global --includes --get user.name";
const EMAIL = "config --global --includes --get user.email";

beforeEach(() => {
  answers.clear();
  calls.length = 0;
  git.real = false;
  git.globalFile = "";
});

describe("git_setup_read", () => {
  test("reports the version and a complete global identity", async () => {
    answers.set(VERSION, ok("git version 2.54.0\n"));
    answers.set(NAME, ok("Ada Lovelace\n"));
    answers.set(EMAIL, ok("ada@example.com\n"));
    const result = await gitSetupRead();
    assert.deepEqual(result.details, {
      git: "installed",
      version: "git version 2.54.0",
      globalIdentity: {
        configured: true,
        name: "Ada Lovelace",
        email: "ada@example.com",
      },
    });
    // Runs in the session's directory, and only ever reads.
    assert.ok(calls.every((call) => call.cwd === sessionDir));
    assert.ok(
      calls.every(
        (call) =>
          call.args[0] === "--version" ||
          (call.args[0] === "config" && call.args.includes("--get")),
      ),
    );
  });

  test("reads real global includes without substituting repository identity", async () => {
    const dir = mkdtempSync(join(sessionDir, "included-"));
    const native = join(dir, "native.gitconfig");
    const overlay = join(dir, "overlay.gitconfig");
    writeFileSync(
      native,
      "[user]\nname = Included Author\nemail = included@example.invalid\n",
    );
    writeFileSync(overlay, `[include]\npath = ${native}\n`);
    git.globalFile = overlay;
    const setup = spawnSync("git", ["init", dir]);
    assert.equal(setup.status, 0);
    for (const [key, value] of [
      ["user.name", "Repository Author"],
      ["user.email", "repository@example.invalid"],
    ] as const) {
      assert.equal(
        spawnSync("git", ["-C", dir, "config", key, value]).status,
        0,
      );
    }
    const oldRead = spawnSync(
      "git",
      ["config", "--global", "--get", "user.name"],
      {
        cwd: dir,
        env: { ...process.env, GIT_CONFIG_GLOBAL: overlay },
      },
    );
    assert.equal(oldRead.status, 1, "old lookup misses included identity");
    const result = await gitSetupRead(dir);
    assert.deepEqual(
      (result.details as { globalIdentity: unknown }).globalIdentity,
      {
        configured: true,
        name: "Included Author",
        email: "included@example.invalid",
      },
    );
  });

  test("names what is missing from the identity", async () => {
    answers.set(VERSION, ok("git version 2.54.0\n"));
    answers.set(NAME, ok("Ada Lovelace\n"));
    answers.set(EMAIL, unset);
    const result = await gitSetupRead();
    assert.deepEqual(
      (result.details as { globalIdentity: unknown }).globalIdentity,
      { configured: false, name: "Ada Lovelace" },
    );

    answers.set(NAME, unset);
    const neither = await gitSetupRead();
    assert.deepEqual(
      (neither.details as { globalIdentity: unknown }).globalIdentity,
      { configured: false },
    );
  });

  test("says Git is not installed when there is no git to run", async () => {
    answers.set(
      VERSION,
      new GitCommandError(
        "git --version failed: spawn git ENOENT",
        { stdout: "", stderr: "", code: -1 },
        "execution",
      ),
    );
    const result = await gitSetupRead();
    assert.equal((result.details as { git: string }).git, "not_installed");
    assert.equal(calls.length, 1, "no identity read without git");

    // The same ENOENT with no session directory proves nothing about git.
    await assert.rejects(
      gitSetupRead(missingDir),
      /Could not check Git \(its working directory .*gone is missing or unreadable\)/,
    );
  });

  test("an installed git in a missing directory is never reported as not installed", async () => {
    git.real = true;
    // Node answers a spawn in a missing cwd with `spawn git ENOENT` too.
    await assert.rejects(
      gitSetupRead(missingDir),
      /Could not check Git \(its working directory/,
    );
    const found = await gitSetupRead(sessionDir);
    assert.equal((found.details as { git: string }).git, "installed");
  });

  test("a check that could not run fails instead of guessing", async () => {
    answers.set(
      VERSION,
      new GitCommandError(
        "git --version failed: Worker connection ended",
        { stdout: "", stderr: "", code: -1 },
        "execution",
      ),
    );
    await assert.rejects(gitSetupRead(), /Could not check Git.*Do not assume/);

    answers.set(VERSION, { stdout: "", stderr: "boom", code: 128 });
    await assert.rejects(gitSetupRead(), /Could not check Git/);
  });

  test("an unreadable identity fails, naming the installed version", async () => {
    answers.set(VERSION, ok("git version 2.54.0\n"));
    answers.set(NAME, { stdout: "", stderr: "bad config", code: 3 });
    answers.set(EMAIL, unset);
    await assert.rejects(
      gitSetupRead(),
      /Git is installed \(git version 2\.54\.0\), but its global identity could not be read/,
    );
  });
});

describe("github_pat_setup_link", () => {
  const link = (username: unknown) =>
    tool("github_pat_setup_link").execute({ username } as never, ctx);

  test("returns the shared classic token link and scopes", async () => {
    const result = await link("  Octo-Cat  ");
    assert.deepEqual(result.details, {
      url: GITHUB_CLASSIC_PAT_URL,
      username: "Octo-Cat",
      scopes: GITHUB_CLASSIC_PAT_SCOPES,
      note: (result.details as { note: string }).note,
    });
    const url = new URL(GITHUB_CLASSIC_PAT_URL);
    assert.equal(url.origin, "https://github.com");
    assert.equal(url.pathname, "/settings/tokens/new");
    assert.equal(
      url.searchParams.get("scopes"),
      "repo,workflow,read:packages,notifications",
    );
    // A classic token belongs to the signed-in account: nothing selects one.
    assert.equal(url.search.includes("Octo"), false);
  });

  test("refuses anything that is not a GitHub username", async () => {
    for (const bad of [
      "",
      "-octo",
      "octo-",
      "oc--to",
      "octo cat",
      "octo&scopes=admin:org",
      "a".repeat(40),
      42,
    ])
      await assert.rejects(link(bad), /not a GitHub username/, String(bad));
    await link("a".repeat(39));
    await link("o");
  });

  test("without a username asks for one", async () => {
    const result = await link(undefined);
    assert.equal((result.details as { gateway: boolean }).gateway, false);
  });

  test("on a gateway client points to the gateway's page, never a token", async () => {
    let origin: string | undefined;
    setGatewayClientMode(() => origin);
    const unknown = (await link(undefined)).details as {
      gateway: boolean;
      page: string | null;
      gatewayPat: unknown;
      note: string;
    };
    assert.equal(unknown.gateway, true);
    assert.equal(unknown.page, null);
    assert.match(unknown.note, /does not know/);
    // No status port: the gateway's state is unavailable, never guessed.
    assert.deepEqual(unknown.gatewayPat, {
      state: "unavailable",
      reason: "gateway_unavailable",
    });
    origin = "https://gateway.example";
    const checks: boolean[] = [];
    const uninstall = installRemoteGatewayStatusPort({
      githubPat: (check) => {
        checks.push(check);
        return Promise.resolve({ state: "connected", login: "octo" });
      },
    } as RemoteGatewayStatusPort);
    try {
      const named = (await link("octo")).details as typeof unknown;
      assert.equal(named.page, "https://gateway.example");
      // The tool returns the gateway's own answer: the settings test cannot.
      assert.deepEqual(named.gatewayPat, { state: "connected", login: "octo" });
      assert.deepEqual(checks, [true]);
      assert.match(named.note, /do not request github\.token/);
      assert.match(named.note, /cannot confirm the gateway/);
      assert.match(named.note, /github\.gatewayCoverage/);
      assert.equal("url" in named, false);
    } finally {
      uninstall();
    }
  });

  test("a gateway that offers no GitHub says so instead of a page link", async () => {
    setGatewayClientMode(
      () => "https://gateway.example",
      () => ["jira"],
    );
    const answer = (await link(undefined)).details as {
      offered: boolean;
      note: string;
    };
    assert.equal(answer.offered, false);
    assert.match(answer.note, /offers no GitHub/);
    setGatewayClientMode(
      () => "https://gateway.example",
      () => ["github"],
    );
    const offered = (await link(undefined)).details as { page: string };
    assert.equal(offered.page, "https://gateway.example");
  });

  test("a gateway that does not answer is unavailable, not a wait", async () => {
    vi.useFakeTimers();
    setGatewayClientMode(() => undefined);
    const uninstall = installRemoteGatewayStatusPort({
      githubPat: () => new Promise(() => {}),
    } as unknown as RemoteGatewayStatusPort);
    try {
      const pending = link(undefined);
      await vi.advanceTimersByTimeAsync(GATEWAY_STATUS_WAIT_MS);
      const answer = (await pending).details as { gatewayPat: unknown };
      assert.deepEqual(answer.gatewayPat, {
        state: "unavailable",
        reason: "gateway_unavailable",
      });
    } finally {
      uninstall();
      vi.useRealTimers();
    }
  });
});

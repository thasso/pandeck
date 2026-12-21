import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertSandboxRoot, sandboxEnvironment } from "./dev-sandbox.mjs";

test("only an absent, empty or marked folder may become a sandbox", () => {
  const root = mkdtempSync(join(tmpdir(), "dev-sandbox-"));
  try {
    assertSandboxRoot(join(root, "absent"));
    assertSandboxRoot(root);
    writeFileSync(join(root, "keep.txt"), "user data");
    assert.throws(() => assertSandboxRoot(root), /not created by dev:sandbox/);
    writeFileSync(join(root, ".pandeck-sandbox"), "");
    assertSandboxRoot(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the environment rejects shell credentials and lives under the sandbox", () => {
  const env = sandboxEnvironment("/sandbox", 8890, {
    PATH: "/bin",
    HOME: "/home/me",
    GITHUB_TOKEN: "secret",
    ASSISTANT_TOKEN: "secret",
    NODE_ENV: "production",
    ASSISTANT_BACKGROUND_FETCH: "1",
    ASSISTANT_BACKGROUND_PR_SYNC: "private-value",
  });
  assert.equal(env.PATH, "/bin");
  assert.equal(env.HOME, "/sandbox/home");
  assert.equal(env.DATA_DIR, "/sandbox/data");
  assert.equal(env.ASSISTANT_CWD, "/sandbox/work");
  assert.equal(env.ASSISTANT_HOST, "127.0.0.1");
  assert.doesNotMatch(JSON.stringify(env), /secret|production|\/home\/me/);
  assert.equal(env.ASSISTANT_BACKGROUND_FETCH, undefined);
  assert.equal(env.ASSISTANT_BACKGROUND_PR_SYNC, undefined);
  for (const [key, value] of Object.entries(env))
    if (key.startsWith("XDG_")) assert.match(value, /^\/sandbox\/home\//);
});

test("explicit PR sync choices reach the dev supervisor", () => {
  for (const flag of ["0", "1"])
    assert.equal(
      sandboxEnvironment("/sandbox", 8890, {
        ASSISTANT_BACKGROUND_PR_SYNC: flag,
      }).ASSISTANT_BACKGROUND_PR_SYNC,
      flag,
    );
});

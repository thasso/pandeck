import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** A failed ungated child must fail its test body, never the Vitest worker. */
export async function requireUngatedControl(
  entry: URL,
  options: { args?: readonly string[]; timeout?: number } = {},
): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), "model-pipeline-control-"));
  try {
    const home = join(scratch, "home");
    const witness = join(scratch, "requests.json");
    await mkdir(home);
    const runtimeArgs = process.versions.bun
      ? ["--no-install", "--no-env-file"]
      : ["--import", import.meta.resolve("tsx")];
    const { stdout, stderr } = await exec(
      process.execPath,
      [
        ...runtimeArgs,
        "--unhandled-rejections=strict",
        fileURLToPath(entry),
        witness,
        ...(options.args ?? []),
      ],
      {
        cwd: scratch,
        env: {
          HOME: home,
          TMPDIR: scratch,
          XDG_CACHE_HOME: join(home, ".cache"),
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        },
        timeout: options.timeout ?? 10_000,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
      },
    );
    assert.equal(stderr, "", "ungated control child stderr");
    assert.equal(
      stdout,
      "ungated requests written\nungated assertions passed\n",
    );
    // Stdout alone cannot prove the request handler ran. Check its actual
    // observations, written only after the original assertions passed.
    assert.deepEqual(JSON.parse(await readFile(witness, "utf8")), [
      ["/1", false],
      ["/2", true],
    ]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
